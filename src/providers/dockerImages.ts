import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redactConsoleIdentities } from '../domain/consoleIdentityShape.js';
import { imageRepository } from '../domain/imageRepository.js';
import { overlapsConsoleStorage } from '../domain/sharePaths.js';
import { CONTROL_UI_INVENTORY_SCRIPT, IMAGE_CONTROL_UI } from './controlUiInventory.js';
import { type DockerClient, IO_TIMEOUT_MS } from './dockerClient.js';
import {
  IMAGE_FACTS_FORMAT, ProviderError, parseChannelsLabel, parseEmbedEngineLabel, parseImageFacts,
  parsePluginInstallLabel, parsePluginsLabel, runConfigId, type EmbedEngine, type ExecResult,
  type ImageBuilds, type ImageFacts, type ImagesInUse, type ImageTagInfo, type RuntimeInfo,
} from './provider.js';
import { publishedRuntimeImage, type PublishedImage } from './releaseManifest.js';

// A registry's host and port may begin it (`registry.example:5000/runtime:x`):
// refused, a fleet whose default is in such a registry could run no agent (HB-1357).
export const IMAGE_REF_RE = /^(?:[a-z0-9][a-z0-9.-]*:[0-9]{1,5}\/)?[a-z0-9][a-z0-9._\/-]*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?$/;
/**
 * Whether `ref` is an image to run or to copy from: a name, or one pinned by
 * its digest, as HATCHABOT_IMAGE may be: refused, a fleet on such a pin could
 * make or rebuild no agent (HB-2129). What is tagged, built or removed is a
 * name (IMAGE_REF_RE).
 */
export const imageToRunOk = (ref: string): boolean => IMAGE_REF_RE.test(ref.replace(/@sha256:[0-9a-f]{64}$/, ''));

/**
 * The end of one `image inspect` line in listImageTags: `|<layers as JSON>|<config
 * as JSON>`, its labels in the config. JSON keeps a label's own new lines out
 * of the listing; a line whose end is not that (a label with a `|` of its own
 * before it, a daemon that printed something else) says nothing, so its image
 * is matched by nothing. How it runs, from the config (HB-1330): runConfigId.
 */
function builtFrom(line: string): { buildInputs?: string; derived?: string; recipe?: string; layers?: string[]; config?: string } {
  const m = /\|(\[[^\]|]*\]|null)\|(\{.*\}|null)$/.exec(line);
  if (!m) return {};
  try {
    const layers: unknown = JSON.parse(m[1]!);
    const config: unknown = JSON.parse(m[2]!);
    const labels: unknown = config && typeof config === 'object' ? (config as Record<string, unknown>).Labels : undefined;
    const runs = runConfigId(config);
    const label = (k: string) => {
      const v = labels && typeof labels === 'object' ? (labels as Record<string, unknown>)[k] : undefined;
      return typeof v === 'string' && v ? v : undefined;
    };
    return {
      buildInputs: label('org.hatchabot.build-inputs'),
      derived: label('org.hatchabot.derived'),
      recipe: label('org.hatchabot.recipe'),
      layers: Array.isArray(layers) && layers.length && layers.every((x) => typeof x === 'string' && /^sha256:[a-f0-9]{64}$/.test(x)) ? layers as string[] : undefined,
      ...(runs ? { config: runs } : {}),
    };
  } catch {
    return {};
  }
}

/** Docker's words for an image that is not there, from `image inspect`. */
const NO_SUCH_IMAGE = /no such image/i;

interface ImageOptions {
  publishedImage?: (version: string) => Promise<PublishedImage>;
  containerName: (ref: string) => string;
  runInventory: (args: (flags: string[]) => string[]) => Promise<ExecResult>;
  beginCopy: () => { name: string; flags: string[]; done: () => void };
}

export class DockerImages implements ImageBuilds {
  constructor(
    private readonly client: DockerClient,
    private readonly image: string,
    private readonly options: ImageOptions,
  ) {}

  /**
   * Pre-rename daemons (this host or a runner loaded by `docker save|load`)
   * hold the image as agentclaw-runtime:<tag>; make the new name exist there
   * by tagging — a pointer, no rebuild. Only for the default repo name.
   */
  async ensureRuntimeTag(image: string): Promise<void> {
    if (!image.startsWith('hatchabot-runtime:')) return;
    const found = await this.#inspectRuntimeTag(image, ['--format', '{{.Id}}']);
    if (found.tag !== image && found.result.code === 0) await this.client.run(['tag', found.tag, image]);
  }

  async #inspectRuntimeTag(image: string, format: string[]) {
    const inspect = (tag: string) => this.client.run(['image', 'inspect', ...format, tag]);
    const result = await inspect(image);
    if (result.code === 0 || !image.startsWith('hatchabot-runtime:')) return { tag: image, result };
    const tag = image.replace(/^hatchabot-runtime:/, 'agentclaw-runtime:');
    return { tag, result: await inspect(tag) };
  }

  async currentImageInfo(image?: string): Promise<RuntimeInfo> {
    const { result: res } = await this.#inspectRuntimeTag(image ?? this.image, [
      '-f',
      `{{.Id}}|{{ index .Config.Labels "org.agentclaw.openclaw-version" }}|{{ index .Config.Labels "org.hatchabot.channels" }}|{{ index .Config.Labels "org.hatchabot.embed-engine" }}|{{ index .Config.Labels "org.hatchabot.plugins" }}|{{ index .Config.Labels "org.hatchabot.plugin-install" }}|{{ index .Config.Labels "org.hatchabot.build-inputs" }}|{{.Os}}/{{.Architecture}}`,
    ]);
    if (res.code !== 0) return {};
    const fields = res.stdout.trim().split('|');
    const [imageId, openclawVersion, channels, engine, plugins, install, buildInputs] = fields;
    // A separator inside a label makes the reading ambiguous for promotion.
    const platform = fields.length === 8 ? fields[7] : undefined;
    return { imageId, platform, buildInputs: buildInputs || undefined, openclawVersion: openclawVersion || undefined, channels: parseChannelsLabel(channels), embedEngine: parseEmbedEngineLabel(engine), plugins: parsePluginsLabel(plugins), pluginInstall: parsePluginInstallLabel(install) };
  }

  async listImageTags(): Promise<ImageTagInfo[]> {
    // Its repository, a default pinned by digest too (review of HB-1182).
    const repo = imageRepository(this.image);
    const res = await this.client.run(['images', '--format', '{{.Repository}}:{{.Tag}}|{{.ID}}|{{.CreatedAt}}|{{.Size}}', repo]);
    // Unread is not "none" or "nothing extra": a move rebuilt a derived image
    // from a listing that failed without the packages and plugins its base
    // has (HB-0973). Callers that can do without catch this.
    if (res.code !== 0) throw new ProviderError(`images failed: ${res.stderr.slice(0, 300)}`, "Couldn't ask Docker for its images.");
    const tags: ImageTagInfo[] = res.stdout.split('\n').filter(Boolean).map((l) => {
      const [tag, imageId, createdAt, size] = l.split('|');
      return { tag: tag!, imageId: imageId!, createdAt: createdAt?.slice(0, 19), size };
    }).filter((t) => !t.tag.endsWith(':<none>'));
    // What's inside: the OpenClaw version label, one inspect for all distinct ids.
    const ids = [...new Set(tags.map((t) => t.imageId))];
    if (ids.length) {
      // Its layers and its whole config last, as JSON (HB-0986): what it was
      // built from (its labels), whether it is the same image as another by
      // its files, and how it runs (HB-1330).
      const ins = await this.client.run(['image', 'inspect', '--format', '{{.Id}}|{{ index .Config.Labels "org.agentclaw.openclaw-version" }}|{{ index .Config.Labels "org.hatchabot.channels" }}|{{ index .Config.Labels "org.hatchabot.extra-packages" }}|{{ index .Config.Labels "org.hatchabot.embed-engine" }}|{{ index .Config.Labels "org.hatchabot.plugins" }}|{{json .RootFS.Layers}}|{{json .Config}}', ...ids]);
      // Labels that could not be read are not "no labels" either. One image
      // removed since the listing is only gone: the others still print.
      if (ins.code !== 0 && !/no such image/i.test(ins.stderr)) throw new ProviderError(`image inspect failed: ${ins.stderr.slice(0, 300)}`, "Couldn't ask Docker for its images.");
      const ver = new Map<string, string>();
      const chans = new Map<string, string[]>();
      const extras = new Map<string, string[]>();
      const engines = new Map<string, EmbedEngine>();
      const plugs = new Map<string, string[]>();
      const built = new Map<string, { buildInputs?: string; derived?: string; recipe?: string; layers?: string[]; config?: string }>();
      const printed = new Map<string, string>();
      for (const l of ins.stdout.split('\n')) {
        const [id, v, c, x, e, pl] = l.split('|');
        if (!id) continue;
        const key = id.replace(/^sha256:/, '').slice(0, 12);
        printed.set(key, id);
        if (v) ver.set(key, v);
        chans.set(key, parseChannelsLabel(c));
        extras.set(key, String(x ?? '').split(/[\s,]+/).filter((p) => /^[a-z0-9][a-z0-9+.-]*$/.test(p)));
        // No label is not "baked": an image from before it says nothing (HB-1347).
        if (e && e !== '<no value>') engines.set(key, parseEmbedEngineLabel(e));
        plugs.set(key, parsePluginsLabel(pl));
        built.set(key, builtFrom(l));
      }
      for (const t of tags) { t.fullImageId = printed.get(t.imageId); t.openclawVersion = ver.get(t.imageId); t.channels = chans.get(t.imageId); t.extraPackages = extras.get(t.imageId); t.embedEngine = engines.get(t.imageId); t.plugins = plugs.get(t.imageId); Object.assign(t, built.get(t.imageId)); }
      // An image removed since the listing is not listed: kept, with nothing
      // read of it, it read as an image with no packages, plugins or engine
      // (HB-1161).
      if (ins.code !== 0) return tags.filter((t) => printed.has(t.imageId));
    }
    return tags;
  }

  async tagImage(from: string, to: string): Promise<void> {
    for (const ref of [from, to]) if (!IMAGE_REF_RE.test(ref)) throw new ProviderError(`bad image ref ${ref}`, 'That image name is not valid.');
    await this.client.must(['tag', from, to], `Couldn't tag ${from} as ${to}.`);
  }

  async inspectImage(ref: string): Promise<ImageFacts> {
    if (!IMAGE_REF_RE.test(ref)) throw new ProviderError(`bad image ref ${ref}`, 'That image name is not valid.');
    const res = await this.client.run(['image', 'inspect', '--format', IMAGE_FACTS_FORMAT, ref]);
    if (res.code !== 0) throw new ProviderError(`image inspect failed: ${res.stderr.slice(0, 300)}`, `Docker could not say what ${ref} is: ${res.stderr.trim().slice(0, 200) || `it exited ${res.code}`}`);
    const facts = parseImageFacts(res.stdout);
    if (!facts) throw new ProviderError(`image inspect answered ${res.stdout.slice(0, 200)}`, `Docker's answer about ${ref} could not be read.`);
    return facts;
  }

  async imageHistory(ref: string): Promise<{ step: string; size: string }[]> {
    if (!IMAGE_REF_RE.test(ref)) throw new ProviderError(`bad image ref ${ref}`, 'That image name is not valid.');
    const res = await this.client.run(['history', '--no-trunc', '--format', '{{.Size}}\t{{.CreatedBy}}', ref]);
    if (res.code !== 0) return [];
    return res.stdout.split('\n').filter(Boolean).map((l) => {
      const i = l.indexOf('\t');
      const size = l.slice(0, i); let step = l.slice(i + 1);
      // Strip the shell/buildkit noise so a step reads like the Dockerfile line it came from.
      step = step.replace(/^\/bin\/sh -c #\(nop\)\s*/, '').replace(/^\/bin\/sh -c /, 'RUN ').replace(/^RUN \|\d+ (?:[A-Z_]+=\S+ )*/, 'RUN ').replace(/\s*# buildkit$/, '').trim();
      return { step, size };
    }).filter((h) => h.step && !/^(LABEL|ARG|ENV|WORKDIR|SHELL|STOPSIGNAL|EXPOSE|VOLUME|MAINTAINER)\b/i.test(h.step) || /openclaw|apt|pip|npm|COPY|ADD/i.test(h.step));
  }

  async removeImageTag(ref: string): Promise<void> {
    if (!IMAGE_REF_RE.test(ref)) throw new ProviderError(`bad image ref ${ref}`, 'That image name is not valid.');
    const res = await this.client.run(['rmi', ref]);
    if (res.code !== 0) {
      const inUse = /conflict|being used|is using/i.test(res.stderr);
      throw new ProviderError(`rmi failed: ${res.stderr.slice(0, 300)}`, inUse ? 'A container (possibly stopped or archived) still runs on that image — it cannot be removed until they are rebuilt or deleted.' : "Couldn't remove that image tag.");
    }
  }

  async imagesInUse(): Promise<ImagesInUse> {
    const shortId = (id: string) => id.replace(/^sha256:/, '').slice(0, 12);
    const images = await this.client.run(['images', '--format', '{{.ID}}|{{.Repository}}:{{.Tag}}']);
    if (images.code !== 0) throw new ProviderError(`images failed: ${images.stderr.slice(0, 300)}`, "Couldn't ask Docker for its images.");
    const tags = images.stdout.split('\n').filter((l) => l && !l.endsWith(':<none>')).map((l) => {
      const [imageId, tag] = l.split('|');
      return { tag: tag!, imageId: shortId(imageId!) };
    });
    const ps = await this.client.run(['ps', '-aq', '--no-trunc']);
    if (ps.code !== 0) throw new ProviderError(`ps failed: ${ps.stderr.slice(0, 300)}`, "Couldn't ask Docker for its containers.");
    const ids = ps.stdout.split('\n').filter(Boolean);
    if (!ids.length) return { containers: [], tags };
    // By exact image id: `ps --filter ancestor=` can also name containers of images built on top.
    const res = await this.client.run(['inspect', '--format', '{{.Name}}|{{.Image}}|{{.State.Status}}', ...ids]);
    // One removed since `ps` is not a failure: the others still print.
    if (res.code !== 0 && !/no such/i.test(res.stderr)) throw new ProviderError(`inspect failed: ${res.stderr.slice(0, 300)}`, "Couldn't ask Docker for its containers.");
    const containers = res.stdout.split('\n').filter(Boolean).map((l) => {
      const [name, imageId, state] = l.split('|');
      return { name: name!.replace(/^\//, ''), imageId: shortId(imageId!), state: state! };
    });
    return { containers, tags };
  }

  async ensureBaseImage(tag: string): Promise<boolean> {
    if (!IMAGE_REF_RE.test(tag)) return false;
    if ((await this.client.run(['image', 'inspect', '--format', '{{.Id}}', tag])).code === 0) return true;
    // Only a plain version tag has a published twin (release builds push
    // <registry>:<openclaw version>, multi-arch). Anything else is local-only.
    // The version is the tag after the repository, which may name a registry with a port (HB-1357 review).
    const m = /^(\d{4}\.\d+\.\d+(?:-\d+)?)$/.exec(tag.slice(imageRepository(tag).length + 1));
    if (!m) return false;
    // The image this release vouches for (#47, 2026-10-10): by the digest in
    // its manifest, and only for the OpenClaw it names; a release made before
    // manifests pulls by tag (legacy).
    const found = await (this.options.publishedImage ?? publishedRuntimeImage)(m[1]!);
    if ('problem' in found) return false;
    const published = found.ref;
    const pull = await this.client.run(['pull', '--quiet', published], IO_TIMEOUT_MS);
    if (pull.code !== 0) return false;
    if (found.pinned) {
      // The digest's image must also say, by its label, the OpenClaw the manifest names.
      const label = await this.client.run(['image', 'inspect', '--format', '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}', published]);
      if (label.code !== 0 || label.stdout.trim() !== m[1]) return false;
    }
    return (await this.client.run(['tag', published, tag])).code === 0;
  }

  async pullIfMissing(image = this.image, onPull?: (image: string) => void): Promise<{ image: string; pulled: boolean; problem?: string; unanswered?: boolean }> {
    // A name Docker could not run is refused by provision(), in its words.
    if (!imageToRunOk(image)) return { image, pulled: false };
    const { result: found } = await this.#inspectRuntimeTag(image, ['--format', '{{.Id}}']);
    // Only Docker's own "not here": one that did not answer says nothing about its images.
    if (found.code === 0 || !NO_SUCH_IMAGE.test(found.stderr)) return { image, pulled: false };
    onPull?.(image);
    const pull = await this.client.run(['pull', '--quiet', image], IO_TIMEOUT_MS);
    if (pull.code === 0) return { image, pulled: true };
    // Its machine dropped off during the pull, or the registry said no.
    if (pull.unreachable || (await this.client.run(['version', '--format', '{{.Server.Version}}'])).code !== 0) return { image, pulled: false, problem: 'its Docker stopped answering during the pull', unanswered: true };
    const said = redactConsoleIdentities(pull.stderr).trim().split('\n').at(-1)!.slice(0, 300);
    return { image, pulled: false, problem: (pull.timedOut ? `it was not done after ${Math.round(IO_TIMEOUT_MS / 60_000)} minutes` : said) || `docker pull exited ${pull.code}` };
  }

  async buildImage(tag: string, dockerfile: string, labels: Record<string, string>): Promise<{ ok: boolean; error?: string }> {
    if (!IMAGE_REF_RE.test(tag)) return { ok: false, error: 'That image name is not valid.' };
    const dir = await mkdtemp(join(tmpdir(), 'hatchabot-recipe-'));
    try {
      await writeFile(join(dir, 'Dockerfile'), dockerfile, 'utf8');
      const labelArgs = Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
      // The context is one Dockerfile, so it streams to a remote daemon as easily as a local one.
      const res = await this.client.run(['build', '-t', tag, ...labelArgs, dir], 30 * 60_000);
      return res.code === 0 ? { ok: true } : { ok: false, error: (res.stderr || res.stdout).trim().slice(-800) || `docker build exited ${res.code}` };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async checkConsoleMounts(runtimeRefs: string[], database: string, cacheDir: string): Promise<void> {
    // Include stopped containers: their existing binds take effect again at
    // start. The generation label also finds containers absent from the registry.
    const known = new Set(runtimeRefs.map(this.options.containerName));
    const list = await this.client.must(['ps', '-a', '--format', '{{.Names}}|{{.Label "hatchabot.gen"}}'], 'Cannot check existing console mounts.');
    const agents = list.stdout.trim().split('\n').map(line => line.split('|'))
      .filter(([name, gen]) => name && (gen || known.has(name))).map(([name]) => name!);
    if (!agents.length) return;
    const inspected = await this.client.must(['container', 'inspect', '--format', '{{json .Mounts}}', ...agents], 'Cannot check existing console mounts.');
    const rows = inspected.stdout.trim().split('\n');
    if (rows.length !== agents.length) throw new Error('Incomplete console mount inspection.');
    for (const row of rows) {
      for (const m of JSON.parse(row)) {
        if (m.Type === 'bind' && m.RW !== false && overlapsConsoleStorage(m.Source, database, cacheDir)) {
          throw new Error('An existing writable agent mount covers the database or console files.');
        }
      }
    }
  }

  async copyControlUi(imageId: string, dest: string): Promise<string> {
    if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('An immutable console image ID is required.');
    const inventory = await this.options.runInventory(flags => [
      'run', '--rm', ...flags, '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--workdir', IMAGE_CONTROL_UI, '--entrypoint', '/usr/local/bin/node',
      imageId, '-e', CONTROL_UI_INVENTORY_SCRIPT,
    ]);
    if (inventory.code !== 0 || !(await this.copyFromImage(imageId, IMAGE_CONTROL_UI, dest))) {
      throw new Error('Could not read the console from the pinned image on the agent’s machine.');
    }
    return inventory.stdout;
  }

  async copyFromImage(image: string, srcPath: string, destPath: string): Promise<boolean> {
    if (!imageToRunOk(image)) return false;
    // Named and labelled as every one-shot is (#oneShot): one this process
    // left (it ended after the create, or the removal below failed) was a
    // 'created' container nothing could find, pinning an old runtime image
    // for good (HB-1027). The sweep takes it now, as it takes the others.
    const { name, flags, done } = this.options.beginCopy();
    try {
      const made = await this.client.run(['create', ...flags, ...(/^sha256:[a-f0-9]{64}$/.test(image) ? ['--pull=never'] : []), image]);
      if (made.code !== 0) return false;
      try {
        const cp = await this.client.run(['cp', `${name}:${srcPath}`, destPath], IO_TIMEOUT_MS);
        return cp.code === 0;
      } finally {
        await this.client.run(['rm', '-f', name]);
      }
    } finally { done(); }
  }
}
