import { channelMediaLimitKey, configKeys, memoryKeyPrefix, needsPortHeal, supportsModelPolicy, supportsSessionMemoryHook, supportsTalkAgentDefault } from './compatibility.js';
export { memoryKeyPrefix, moveCrossesDown, needsPortHeal, supportsModelPolicy as hasModelPolicy } from './compatibility.js';
import { BROWSER_CDP_URL, BROWSER_PROFILE } from '../providers/browserContainer.js';
import { filesMb, FILES_MB_DEFAULT } from '../domain/filesLimit.js';
import type { GroupAccess } from '../domain/types.js';
import { WORKSPACE_DIR_TEMPLATE, type OpenClawConfigPatch } from '../providers/provider.js';
export { WORKSPACE_DIR_TEMPLATE } from '../providers/provider.js';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve as resolvePath } from 'node:path';
import { consoleGatewayAuth, consoleGatewayRoles, NO_PROXY_YET } from './consoleIdentity.js';
import { CURATED_SKILLS, selectedCuratedSkills } from './skills.js';

/** A skipIf test: is there a route binding of this agent to channel:account? */
const hasBinding = (agentId: string, channel: string, accountId: string): string =>
  `(c.bindings || []).some((b) => b && b.agentId === ${JSON.stringify(agentId)} && b.match && b.match.channel === ${JSON.stringify(channel)} && String(b.match.accountId || "").toLowerCase() === ${JSON.stringify(accountId.toLowerCase())})`;

/**
 * openclaw.json is volatile — its schema moves between releases, and a
 * user's own file already carries a dozen keys we have no business owning. So we do
 * NOT template the whole file. Instead we emit the smallest possible set of
 * `openclaw` CLI commands touching only the paths Hatchabot is responsible for:
 *
 *   openclaw agents add …                 — agent + workspace + model + binding
 *   channels.telegram.accounts.<id>       — bot token + DM policy
 *   agents.defaults.models.<model>        — switchable models (/model picker);
 *                                           claude-cli runtime for subscription auth
 *   agents.defaults.modelPolicy.allow     — the same list, on 2026.9+ (supportsModelPolicy)
 *   auth.profiles                         — oauth profile for subscription auth
 *   gateway.mode / gateway.auth           — headless gateway inside the runtime
 *
 * Everything else in the file stays exactly as OpenClaw's own defaults leave
 * it. If the schema shifts under us, the blast radius is these paths, not the
 * entire config.
 *
 * Syntax verified against openclaw@2026.6.11:
 *   - `agents add [name] --non-interactive --workspace <dir> --model <id>
 *      --bind channel:accountId`
 *   - `config set <dot.path> <json5-or-raw-value>`
 *   - dmPolicy is a string ("pairing" | "allowlist" | "open") with a sibling
 *     allowFrom array — NOT a nested object.
 *   - Anthropic-via-subscription = model "anthropic/<id>" with
 *     agents.defaults.models["anthropic/<id>"].agentRuntime.id = "claude-cli"
 *     plus auth profile {provider: "claude-cli", mode: "oauth"}.
 */

export interface ConfigCommand {
  /** Argv for the `openclaw` CLI, minus the leading binary name. */
  argv: string[];
  /** Piped to the command's stdin (e.g. `models auth paste-token`). */
  stdin?: string;
  /**
   * Verbatim shell line to run INSTEAD of the openclaw invocation — the
   * escape hatch for state the CLI has no verb for. Must be a static string
   * (no interpolated values).
   */
  rawShell?: string;
  /** True when the value is a secret and must be redacted in logs. */
  sensitive?: boolean;
  /**
   * Cosmetic: a failure must not fail the provision. The script runs under
   * `set -euo pipefail`, so without this a naming hiccup would abort a
   * rebuild and cost the owner their agent over a label.
   */
  optional?: boolean;
  /** Fixed, secret-free name for an optional raw-shell step. */
  name?: string;
  /** Config condition that must hold after the step, including when it was skipped. */
  verify?: string;
  /**
   * Skip the command when this JavaScript expression, run against the
   * parsed openclaw.json as `c`, is true: the thing is already so.
   * `configUnreadable` distinguishes a failed read from an empty object. On 2026.9
   * each `openclaw` start costs 4–8 s (plugin loading), and most seed steps
   * re-do what an existing volume already has — a rebuild spent ~50 s on
   * them (2026-09-28). Static text only, like rawShell.
   */
  skipIf?: string;
  /**
   * Run once per value: skipped when the file holds `value`, and `value` is
   * written there after the command succeeds (the token paste, keyed by the
   * token's hash, so a new token is always pasted).
   */
  marker?: { file: string; value: string };
}

/** One agent as an OpenClaw config names it (both shapes carry these). */
export interface OpenclawConfigAgent { id?: string; workspace?: string; agentDir?: string }

/**
 * The agents an OpenClaw config holds, whichever shape it has: `agents.list`
 * (up to 2026.7) or keyed `agents.entries` (2026.8+, whose entries carry no id —
 * the key is the id). Reading only `list` made discover, adopt and cron import
 * see nothing on a newer host OpenClaw (review, 2026-09-29).
 */
export function openclawConfigAgents(cfg: { agents?: unknown } | undefined): OpenclawConfigAgent[] {
  const a = cfg?.agents as { list?: unknown; entries?: unknown } | undefined;
  if (!a || typeof a !== 'object') return [];
  if (Array.isArray(a.list)) return a.list.filter((x): x is OpenclawConfigAgent => !!x && typeof x === 'object');
  if (a.entries && typeof a.entries === 'object') {
    return Object.entries(a.entries as Record<string, unknown>)
      .filter(([, e]) => !!e && typeof e === 'object')
      .map(([id, e]) => ({ ...(e as OpenclawConfigAgent), id }));
  }
  return [];
}

/**
 * A path from a host OpenClaw config as OpenClaw reads it: `~` and `~/…` are
 * the user's home. path.resolve alone took `~/workspace` as a folder named
 * `~` under the server's checkout, so discovery called the real workspace
 * missing and offered the wrong path for adoption (#175).
 */
export function openclawUserPath(p: string, home = homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return resolvePath(home, p.slice(2));
  return resolvePath(p);
}

/**
 * Baked-image paths for local memory embeddings (docker/Dockerfile.runtime,
 * mirrored by the HATCHABOT_EMBED_* env). The plugin (with node-llama-cpp's
 * native addon) and the GGUF model live in the image, OUTSIDE /home/node, so
 * every agent shares one copy. Each agent's volume keeps only a tiny `--link`
 * registry pointer — no per-volume 71MB plugin, no per-volume 314MB model.
 * These MUST match the Dockerfile; a mismatch degrades semantic recall to FTS.
 */
export const EMBED_PLUGIN_DIR = '/opt/agentclaw/llama-cpp/llama-cpp-provider';

export const EMBED_MODEL_PATH = '/opt/agentclaw/models/embeddinggemma-300m-qat-Q8_0.gguf';

/**
 * An agent's switchable models, as the build writes them and a live change
 * writes them again (HB-0666, HB-0668): `agents.defaults.models`, which the
 * /model picker lists, each model on the claude-cli runtime under a
 * machine-login subscription (without it a model is listed but unusable);
 * and, on a runtime with a model policy, `agents.defaults.modelPolicy.allow`
 * set to the same list, without which the models a source gained after the
 * agent's upgrade could not be picked. `--replace`: these paths are
 * Hatchabot's (the source is the truth), and without it OpenClaw refuses a
 * set that would drop entries, e.g. re-seeding an imported volume whose old
 * install had more models. Primary first, deduped.
 */
export function switchableModelCommands(o: {
  provider: string;
  model?: string;
  models?: string[];
  claudeCliRuntime: boolean;
  openclawVersion?: string;
}): ConfigCommand[] {
  const all = [...new Set([o.model, ...(o.models ?? [])].filter((m): m is string => !!m))].map((m) => `${o.provider}/${m}`);
  if (!all.length) return [];
  const entry = o.claudeCliRuntime ? { agentRuntime: { id: 'claude-cli' } } : {};
  const cmds: ConfigCommand[] = [
    { argv: ['config', 'set', 'agents.defaults.models', JSON.stringify(Object.fromEntries(all.map((m) => [m, entry]))), '--replace'] },
  ];
  if (supportsModelPolicy(o.openclawVersion)) {
    cmds.push({ argv: ['config', 'set', 'agents.defaults.modelPolicy.allow', JSON.stringify(all), '--replace'] });
  }
  return cmds;
}
/**
 * Every OpenClaw plugin an agent's working depends on, and where Hatchabot
 * expects it to come from. OpenClaw has moved plugins out of its own bundle
 * twice (DuckDuckGo and the chat plugins in 2026.8; in 2026.9 it stopped
 * installing Brave by itself, and new agents searched through a provider that
 * refused them for weeks, HB-1597). The candidate gate holds a new runtime
 * image to this list on a running agent (scripts/candidate-gate.sh, HB-1601),
 * and test/configWriter.test.ts holds the list to what this file writes.
 *
 *  - `bundled`: part of OpenClaw itself; Hatchabot only configures it.
 *  - `baked`: not in OpenClaw's bundle; the runtime image carries it under
 *    /opt/hatchabot/plugins and the seed installs or links it.
 *  - `engine`: the image's own memory engine (absent on an engine-free image,
 *    whose agents use the machine's shared service).
 *
 * `loaded`: `always` — on every agent, so the gate's own agent must have it
 * loaded; `key` — on an agent built with a Brave key; `set` — only when the
 * agent's settings ask for it, so the gate checks that it is there to load.
 */
export const RELIED_PLUGINS: readonly { id: string; from: 'bundled' | 'baked' | 'engine'; loaded: 'always' | 'key' | 'set'; for: string }[] = [
  { id: 'duckduckgo', from: 'baked', loaded: 'always', for: 'web search without a key' },
  { id: 'brave', from: 'baked', loaded: 'key', for: 'web search with a Brave key' },
  { id: 'slack', from: 'baked', loaded: 'set', for: 'Slack' },
  { id: 'discord', from: 'baked', loaded: 'set', for: 'Discord' },
  { id: 'llama-cpp', from: 'engine', loaded: 'set', for: "memory search on the image's own engine" },
  { id: 'memory-core', from: 'bundled', loaded: 'always', for: 'memory search' },
  { id: 'active-memory', from: 'bundled', loaded: 'always', for: 'recalling its memory before each reply' },
  { id: 'telegram', from: 'bundled', loaded: 'set', for: 'Telegram' },
  { id: 'anthropic', from: 'bundled', loaded: 'set', for: 'Claude models' },
  { id: 'ollama', from: 'bundled', loaded: 'set', for: 'local models' },
  { id: 'browser', from: 'bundled', loaded: 'set', for: "the agent's own browser" },
  { id: 'talk-voice', from: 'bundled', loaded: 'set', for: 'voice in the console' },
  { id: 'code-mode-quickjs', from: 'bundled', loaded: 'set', for: 'Code Mode (skills and Practice)' },
];

/** Where the image keeps a baked non-channel plugin (label org.hatchabot.plugins). */
export const bakedPluginDir = (id: string, pkg: string) => `/opt/hatchabot/plugins/${id}/node_modules/${pkg}`;
export const DUCKDUCKGO_PLUGIN_DIR = bakedPluginDir('duckduckgo', '@openclaw/duckduckgo-plugin');

/** Where the image keeps a baked messaging plugin (docker/Dockerfile.runtime). */
export const channelPluginDir = (kind: 'slack' | 'discord') => `/opt/hatchabot/plugins/${kind}/node_modules/@openclaw/${kind}`;
/** The one account key Hatchabot uses for Slack and Discord in OpenClaw's config. */
export const CHANNEL_ACCOUNT = 'hatchabot';

/**
 * Collapse consecutive plain `config set` commands into one `--batch-json`
 * invocation. Each `openclaw` start costs ~600ms inside the runtime, and a
 * seed issues a dozen of them — batching turns ~7.5s of process startup into
 * one call. Order is preserved, and anything that is not a plain set (agents
 * add, paste-token, the heal script) breaks the run, so semantics are
 * unchanged.
 */
/**
 * The single-set form hands OpenClaw a string it parses as JSON5; batch
 * mode takes `value` literally, so an object must be passed as an object or
 * it lands in the config as a string ("expected record, received string").
 * Encode strings supplied by the patch with JSON.stringify at the set site:
 * a token of digits and a model named 'false' must survive either form.
 */
function asValue(raw: string): unknown {
  // JSON.parse IS the discriminator, matching the single-set form's JSON5
  // parse-with-string-fallback: '{"a":1}' → object, 'true' → boolean,
  // '["*"]' → array, but 'local'/'loopback'/'none' stay strings.
  try {
    return JSON.parse(raw.trim());
  } catch {
    return raw;
  }
}

export function batchConfigCommands(cmds: ConfigCommand[]): ConfigCommand[] {
  const out: ConfigCommand[] = [];
  let run: Array<{ path: string; value: unknown; raw: string }> = [];
  let sensitive = false;

  const flush = () => {
    if (run.length === 0) return;
    if (run.length === 1) {
      // A single set uses the plain form, which wants the original string —
      // OpenClaw parses it as JSON5 itself.
      const only = run[0]!;
      out.push({ argv: ['config', 'set', only.path, only.raw, '--replace'], sensitive });
    } else {
      out.push({
        argv: [
          'config',
          'set',
          '--batch-json',
          JSON.stringify(run.map(({ path, value }) => ({ path, value }))),
          '--replace',
        ],
        sensitive,
      });
    }
    run = [];
    sensitive = false;
  };

  for (const c of cmds) {
    const plainSet =
      !c.rawShell &&
      !c.stdin &&
      !c.skipIf &&
      c.argv[0] === 'config' &&
      c.argv[1] === 'set' &&
      typeof c.argv[2] === 'string' &&
      typeof c.argv[3] === 'string' &&
      c.argv[2] !== '--batch-json';
    if (plainSet) {
      run.push({ path: c.argv[2]!, value: asValue(c.argv[3]!), raw: c.argv[3]! });
      sensitive ||= !!c.sensitive;
      continue;
    }
    flush();
    out.push(c);
  }
  flush();
  return out;
}

/**
 * The Telegram groups an agent answers in, from the owner's setting and
 * whether anybody is let in yet: for a build, and for every later change of
 * who is let in (members.ts, GROUPS_FOLLOW_JS). Written by a build alone, an
 * agent whose first person was let in after it answered in no group, and one
 * whose last person was removed answered everybody in the group it was bound
 * to, both until some later rebuild (HB-2140).
 *
 * The people answered in a group are those on the account's `allowFrom`,
 * never everyone in it (the rule Discord's and Slack's rooms have had;
 * Telegram's room was `open` until 2026-09-25), and only an @mention wakes it.
 *  - `members`, the default: any group. It needs the "*" entry: under
 *    `allowlist` OpenClaw reads an EMPTY map as "no group is allowed"
 *    (resolveChannelGroupPolicy), so no group ever got an answer while the
 *    app said "any group — people you admitted" (2026-09-30).
 *  - `room`: the one chat the owner bound, so the accident blast radius is
 *    the one room they picked.
 *  - Nobody let in: none, whatever the setting. A group named by its id has
 *    no other limit while `allowFrom` is empty: OpenClaw answers all of it.
 */
export function telegramGroups(access: GroupAccess | undefined, somebody: boolean): { groupPolicy: 'allowlist' | 'disabled'; groups: Record<string, object> } {
  const mode = access?.mode ?? 'members';
  if (somebody && mode === 'members') return { groupPolicy: 'allowlist', groups: { '*': { requireMention: true } } };
  if (somebody && mode === 'room' && access?.roomId) return { groupPolicy: 'allowlist', groups: { [access.roomId]: { groupPolicy: 'allowlist', requireMention: true } } };
  return { groupPolicy: 'disabled', groups: {} };
}

/**
 * Forget whom OpenClaw's own pairing let in on this volume, at every build.
 * The build has just written everyone Hatchabot lists into the config; a door
 * that takes pairing requests lets the approved ones in as well, and an
 * approval outlives a removal made while its bot was another one or parked.
 * So somebody the app no longer listed was answered after an Unarchive, or on
 * a bot changed back, with nothing in the app to show it (HB-2138). Anyone
 * forgotten here who is not listed knocks like a stranger.
 * Only the apps Hatchabot writes. 2026.7 keeps the approvals in files, 2026.9
 * in its state database (a 2026.7 one has a table of the same name with other
 * columns, or none: nothing to forget there). Failing fails the build.
 */
const FORGET_APPROVALS = `node -e '${[
  'const fs=require("fs");const home="/home/node/.openclaw";const dir=home+"/credentials";',
  'if(fs.existsSync(dir))for(const f of fs.readdirSync(dir))if(/^(telegram|discord|slack)-.*allowFrom[.]json$/.test(f))fs.unlinkSync(dir+"/"+f);',
  'const file=home+"/state/openclaw.sqlite";',
  'if(fs.existsSync(file)){const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(file);db.exec("PRAGMA busy_timeout=5000");let q;',
  'try{q=db.prepare("delete from channel_pairing_allow_entries where channel_key in (?,?,?)")}catch(e){if(!/no such (table|column)/i.test(String(e&&e.message)))throw e}',
  'if(q)q.run("telegram","discord","slack")}',
].join('')}'`;

export function buildConfigCommands(patch: OpenClawConfigPatch): ConfigCommand[] {
  const cmds: ConfigCommand[] = [];
  const workspaceDir = WORKSPACE_DIR_TEMPLATE.replace('{slug}', patch.agentId);

  // Gateway must run headless inside the runtime. With a gatewayToken the
  // gateway binds 0.0.0.0 behind token auth so the host can publish its port
  // (the per-agent Control UI debug button). Without one: loopback-only + no
  // auth, which is fine because nothing else lives in the container's netns.
  // Web search: the stock DuckDuckGo provider is disabled by default, so the
  // web_search tool tells every agent "search is not available" and answers
  // quietly degrade to model knowledge. DDG is free and keyless — enable it
  // for every agent. (Owners wanting better results can enable Brave with a
  // BRAVE_API_KEY via the agent's Environment tab; a keyed provider outranks
  // the DDG fallback in OpenClaw's auto-detection.) Naturally re-runnable.
  // FIRST in the list: the `config set` runs below batch into one invocation
  // only while they stay consecutive.
  // On the shared engine the image-baked plugin must not be LINKED any more:
  // the link (plugins.load.paths + the llama-cpp entry) survives on the
  // volume from when the agent was baked, and OpenClaw refuses the whole
  // config when a linked path is missing — which it is on an engine-free
  // image (found live, To Do Agent on the first -lite image, 2026-09-24). So
  // it is edited out of the JSON before any `openclaw` command runs, because
  // the CLI itself will not start on such a config. Harmless when the path
  // exists: a shared agent never loads that plugin.
  const baked = new Set(patch.bakedPlugins ?? []);
  const port = needsPortHeal(patch.openclawVersion);
  // Order matters, and every JSON edit comes before the first `openclaw`
  // command, because the CLI refuses to start on a config it cannot validate:
  //  1. the 2026.8+ heal (below) — keys 2026.9 no longer accepts;
  //  2. the shared-engine unlink — a linked path that is not on this image;
  //  3. doctor's own safe migrations (2026.8+): state database, agents.entries,
  //     device identity — the CLI refuses every command until they have run;
  //  4. a registry refresh after the unlink, so `doctor --post-upgrade` stops
  //     looking for the plugin that is gone.
  if (port) {
    // The baked web-search plugin is put on the load path here too, so doctor
    // finds it and does not go to npm for it (the seed one-shot may have no
    // network).
    cmds.push({
      argv: [],
      rawShell: `[ -f /home/node/.openclaw/openclaw.json ] && node -e 'const fs=require("fs");const f="/home/node/.openclaw/openclaw.json";const c=JSON.parse(fs.readFileSync(f,"utf8"));let n=0;if(c.meta&&"lastTouchedAt" in c.meta){delete c.meta.lastTouchedAt;n++}if(c.agents&&c.agents.defaults&&"memorySearch" in c.agents.defaults){delete c.agents.defaults.memorySearch;n++}c.agents=c.agents||{};if(c.agents.ownership!=="explicit"){c.agents.ownership="explicit";n++}${patch.pluginInstall === 'npm' ? `c.plugins=c.plugins||{};c.plugins.load=c.plugins.load||{};if(Array.isArray(c.plugins.load.paths)){const k=c.plugins.load.paths.filter(x=>x.indexOf("/opt/hatchabot/plugins/slack/")!==0&&x.indexOf("/opt/hatchabot/plugins/discord/")!==0);if(k.length!==c.plugins.load.paths.length){c.plugins.load.paths=k;n++}}` : ''}${baked.has('duckduckgo') ? `c.plugins=c.plugins||{};c.plugins.load=c.plugins.load||{};c.plugins.load.paths=Array.isArray(c.plugins.load.paths)?c.plugins.load.paths:[];if(!c.plugins.load.paths.includes("${DUCKDUCKGO_PLUGIN_DIR}")){c.plugins.load.paths.push("${DUCKDUCKGO_PLUGIN_DIR}");n++}` : ''}if(n)fs.writeFileSync(f,JSON.stringify(c,null,2));' || true`,
    });
  }
  if (patch.embed) {
    cmds.push({
      argv: [],
      rawShell: `[ -f /home/node/.openclaw/openclaw.json ] && node -e 'const fs=require("fs");const f="/home/node/.openclaw/openclaw.json";const c=JSON.parse(fs.readFileSync(f,"utf8"));const p=c.plugins||{};let n=0;if(p.load&&Array.isArray(p.load.paths)){const k=p.load.paths.filter(x=>x!=="${EMBED_PLUGIN_DIR}");if(k.length!==p.load.paths.length){p.load.paths=k;n++}}if(p.entries&&p.entries["llama-cpp"]){delete p.entries["llama-cpp"];n++}if(n)fs.writeFileSync(f,JSON.stringify(c,null,2));' || true`,
    });
  }
  // Twice: on the first 2026.9.6 candidate the first pass refused its
  // shared-auth-store step ("resolve the reported migration failure before
  // retrying") and the second pass then migrated everything (agent database
  // v1 → v23, shared auth, audit log, workspace state). Idempotent.
  // Its migrations belong to a version: run when the volume has not been
  // doctored by THIS OpenClaw yet (a new volume, an image change), then
  // remembered — two 8-second runs on every rebuild before (2026-09-28).
  const ver = (patch.openclawVersion ?? 'unknown').replace(/[^A-Za-z0-9._-]/g, '');
  if (port) {
    for (let i = 0; i < 2; i++) {
      cmds.push({ argv: ['doctor', '--fix', '--non-interactive'], optional: true, ...(i === 1 ? { marker: { file: '/home/node/.openclaw/.hb-doctor', value: ver } } : { skipIf: `(() => { try { return require("fs").readFileSync("/home/node/.openclaw/.hb-doctor", "utf8") === ${JSON.stringify(ver)}; } catch { return false; } })()` }) });
    }
  }
  if (patch.embed) {
    // Once per volume, after the unlink: nothing of the plugin comes back.
    cmds.push({ argv: ['plugins', 'registry', '--refresh'], optional: true, skipIf: `require("fs").existsSync("/home/node/.openclaw/.hb-llama-unlinked")` });
    // The install record outlives the link and the registry refresh: on
    // 2026.9 `plugins list` then errors "install incomplete" for a plugin
    // that is not there (To Do Agent, 2026-09-24). Uninstall removes just
    // that record; nothing of the plugin is on the volume.
    // Done either way: "not installed" is a refusal, and the record is gone.
    cmds.push({ argv: [], rawShell: `if [ ! -f /home/node/.openclaw/.hb-llama-unlinked ]; then openclaw plugins uninstall llama-cpp --force >/dev/null 2>&1 || true; touch /home/node/.openclaw/.hb-llama-unlinked 2>/dev/null || true; fi` });
  }
  // `plugins install --link` on 2026.8+ refuses a local path until its three
  // "I mean it" options are given (2026.7 asked nothing for a link); the
  // Dockerfile reads them from `--help`, the writer knows them by version.
  const link = (dir: string): ConfigCommand => ({
    argv: ['plugins', 'install', '--link', dir, ...(port ? ['--force', '--accept-capabilities', '--acknowledge-install-policy-warning'] : [])],
    skipIf: `((c.plugins && c.plugins.load && c.plugins.load.paths) || []).includes(${JSON.stringify(dir)}) || Object.values((c.plugins && c.plugins.installs) || {}).some((i) => i && i.sourcePath === ${JSON.stringify(dir)})`,
  });
  /** `plugins enable <id>`, skipped when it is already enabled. */
  const enable = (id: string): ConfigCommand => ({ argv: ['plugins', 'enable', id], skipIf: `!!(c.plugins && c.plugins.entries && c.plugins.entries[${JSON.stringify(id)}] && c.plugins.entries[${JSON.stringify(id)}].enabled === true)` });
  // 2026.8+ (image label plugin-install=npm): a channel plugin is installed
  // into the volume as the official npm package, offline from the cache the
  // image carries, so OpenClaw's trust model accepts it ("trusted-official";
  // a linked path is refused anything keyed — one agent's Discord,
  // 2026-09-24). The version is the one baked beside the cache. Static text:
  // nothing of the agent's goes into the line. "Already installed" is a
  // refusal, not a failure; a real failure surfaces at `plugins enable`.
  const npmMode = patch.pluginInstall === 'npm';
  if (npmMode) {
    cmds.push({
      argv: [],
      // A missing cache must not end the seed here (`set -e` acts on the
      // last command of an && list): the install that needs it fails at its
      // own, named step instead.
      rawShell: `rm -rf /tmp/hb-npm-cache; cp -r /opt/hatchabot/npm-cache /tmp/hb-npm-cache 2>/dev/null || true; export npm_config_cache=/tmp/hb-npm-cache npm_config_offline=true npm_config_fetch_retries=0 npm_config_logs_dir=/tmp/hb-npm-logs`,
    });
  }
  // The Brave search plugin, from the image's cache. A volume made on 2026.7
  // has a copy OpenClaw installed by itself when it saw a Brave key; it drifts
  // on 2026.9 ("plugin version_drift", the gate on 2026-09-24), and is moved
  // to the baked version here. Static text.
  // Only when the installed copy is not that version already: it was a forced
  // reinstall (a cold CLI start and an npm install) on every rebuild of 36
  // agents (review, 2026-09-29). Same always-exit-0 probe as channelPlugin.
  // A volume made on 2026.9 has none: nothing there installs it (the seed has
  // no network and none of the agent's environment, so doctor never sees the
  // key, and the gateway, which does, installs nothing), and an agent with a
  // Brave key searched through whatever other provider OpenClaw picked, which
  // failed (15 of 59 agents, HB-1597). So an agent that has a key
  // (`needsBrave`, never the key itself) gets it installed when it has none,
  // whatever .hb-doctor says, and a rebuild repairs one that lacks it. That
  // install is not optional: one that does not leave the baked version on the
  // volume ends the seed, said by name, rather than a search that fails later.
  if (npmMode && baked.has('brave')) {
    const bakedVersion = `node -p 'require("/opt/hatchabot/plugins/brave/node_modules/@openclaw/brave-plugin/package.json").version'`;
    const installedVersion = `node -e 'const fs=require("fs");const d="/home/node/.openclaw/npm/projects";let v="";try{for(const n of fs.readdirSync(d).sort()){if(!n.startsWith("openclaw-brave-plugin-"))continue;try{v=JSON.parse(fs.readFileSync(d+"/"+n+"/node_modules/@openclaw/brave-plugin/package.json","utf8")).version||""}catch{}}}catch{}process.stdout.write(v)'`;
    const install = `openclaw plugins install "@openclaw/brave-plugin@$V" --force --accept-capabilities --acknowledge-install-policy-warning --pin 2>&1 | tail -1`;
    cmds.push(patch.needsBrave
      ? {
        argv: [],
        rawShell: `V=$(${bakedVersion}) && H=$(${installedVersion}) && if [ "$H" != "$V" ]; then ${install} || true; H=$(${installedVersion}); if [ "$H" != "$V" ]; then echo "The Brave search plugin ($V) could not be installed from this image's cache, so this agent's web search would not use its Brave key. Rebuild it again; if it fails the same way, the runtime image's Brave package or npm cache is damaged: build the image again." >&2; false; fi; fi`,
      }
      : {
        argv: [],
        name: 'Brave plugin upgrade', optional: true,
        rawShell: `if ls /home/node/.openclaw/npm/projects/openclaw-brave-plugin-* >/dev/null 2>&1; then V=$(${bakedVersion}) && H=$(${installedVersion}) && if [ "$H" != "$V" ]; then ${install}; fi; fi`,
      });
  }
  const channelPlugin = (kind: 'slack' | 'discord'): ConfigCommand => npmMode
    ? {
      argv: [],
      name: `${kind} plugin install`, optional: true,
      // Installed once; reinstalled (--force) only when the image's baked
      // version moved, so a rebuild onto a newer image does not keep an old
      // copy (28th audit). The probe for the installed version is one node
      // process that always exits 0: its first form piped `cat` of a glob
      // into node, and on a volume that had never had the plugin the glob
      // matched nothing, `cat` failed, `pipefail` made the assignment fail
      // and `set -e` ended the seed there — every FIRST Discord attach on a
      // 2026.9 agent failed, with a stale stderr line as the only clue (To
      // Do Agent, 2026-09-25). A rebuild after a hand install passed, since
      // the probe then found a file.
      rawShell: `V=$(node -p 'require("/opt/hatchabot/plugins/${kind}/node_modules/@openclaw/${kind}/package.json").version') && H=$(node -e 'const fs=require("fs");const d="/home/node/.openclaw/npm/projects";let v="";try{for(const n of fs.readdirSync(d).sort()){if(!n.startsWith("openclaw-${kind}-"))continue;try{v=JSON.parse(fs.readFileSync(d+"/"+n+"/node_modules/@openclaw/${kind}/package.json","utf8")).version||""}catch{}}}catch{}process.stdout.write(v)') && if [ "$H" != "$V" ]; then openclaw plugins install "@openclaw/${kind}@$V" --force --accept-capabilities --acknowledge-install-policy-warning --pin 2>&1 | tail -1; fi`,
    }
    : link(channelPluginDir(kind));
  // 2026.8+ images bake the DuckDuckGo plugin (no longer bundled with
  // OpenClaw); link it like a channel plugin, then enable as always.
  if (baked.has('duckduckgo')) cmds.push(link(DUCKDUCKGO_PLUGIN_DIR));
  cmds.push(enable('duckduckgo'));
  // OpenClaw's auto-detection skips a keyless provider, so DuckDuckGo works only
  // when named (HB-0392). Left alone if set by hand. Not plain `config set`s, so
  // they keep their skipIf; here they split no batch, since enable above is not one.
  if (!patch.ops) {
    const named = 'c.tools && c.tools.web && c.tools.web.search && c.tools.web.search.provider';
    cmds.push(patch.searchProvider
      ? { argv: [], rawShell: 'openclaw config set tools.web.search.provider duckduckgo >/dev/null', skipIf: `!!(${named})` }
      : { argv: ['config', 'unset', 'tools.web.search.provider'], skipIf: `(${named}) !== "duckduckgo"` });
  }

  // Local memory embeddings from the image-baked GGUF provider. `--link` points
  // the agent's registry at the plugin in the IMAGE (no 71MB volume copy); the
  // model is a single image file every agent's modelPath references (set below).
  // Both are idempotent — safe to re-run on every rebuild. Absent the plugin,
  // memorySearch.provider=local has no `local` provider and semantic recall is
  // silently dead (the fleet-wide gap this closes). `--link` + `enable` are not
  // `config set`, so they break the batch run — harmless, they just run alone.
  if (!patch.embed) {
    cmds.push(link(EMBED_PLUGIN_DIR));
    cmds.push(enable('llama-cpp'));
  }

  // Back from the console with identities (an older image, or the switch
  // turned off): named roles would refuse the owner's browser its device
  // token. Only when there are some, and BEFORE the run of sets below so it
  // does not split their one batched CLI start in two.
  // A left-over trusted proxy is worse: its connections without a forwarded
  // address are refused outright ("proxy_attribution_required"), which is
  // every request of a token console.
  if (patch.gatewayToken && !patch.console) {
    cmds.push({
      argv: ['config', 'patch', '--stdin'],
      stdin: JSON.stringify({ gateway: { roles: null, trustedProxies: null } }),
      skipIf: '!(c.gateway && (c.gateway.roles || c.gateway.trustedProxies))',
      optional: true,
    });
  }
  // Checkpoint the outgoing session with the bundled hook's defaults (15 messages,
  // timestamp filename). Keep the guarded step before the batch of plain sets.
  if (supportsSessionMemoryHook(patch.openclawVersion)) {
    // A first named entry turns open discovery into an allowlist, so a master
    // switch the owner turned on with no named entries (open discovery, or
    // hook packs they installed) is theirs to manage: leave it. Named entries
    // are already an allowlist, and this one joins it.
    const includedHooks = '[c, c.hooks, c.hooks?.internal, c.hooks?.internal?.entries, c.hooks?.internal?.installs].some(v => v && Object.hasOwn(v, "$include"))';
    // OpenClaw reads JSON5 and resolves the include. Ask for the parent so a
    // missing entry and an unreadable file have distinct outcomes. Only the
    // policy category leaves the pipe, never the owner's configuration.
    const classify = `const fs=require("fs"), h=JSON.parse(fs.readFileSync(0,"utf8")).internal ?? {};
      const entries=h.entries ?? {};
      console.log(Object.hasOwn(entries,"session-memory") ? "managed" : h.enabled===false ? "off" :
        h.enabled===true && !Object.keys(entries).length ? "open" : "absent")`.replace(/\n\s*/g, ' ');
    cmds.push({
      argv: [],
      rawShell: `hb_checkpoint_policy=; if [ -f /home/node/.openclaw/openclaw.json ]; then hb_checkpoint_policy=$(openclaw config get hooks --json 2>/dev/null | node -e ${shellQuote(classify)} 2>/dev/null) || hb_checkpoint_policy=unreadable; fi`,
      skipIf: `(() => {
        if (configUnreadable) {
          try {
            const runtime = require("node:module").createRequire("/usr/local/lib/node_modules/openclaw/package.json");
            c = runtime("json5").parse(require("fs").readFileSync("/home/node/.openclaw/openclaw.json","utf8"));
          } catch { return false; }
        }
        return !(${includedHooks});
      })()`.replace(/\n\s*/g, ' '),
    });
    for (const [policy, advice] of [
      ['off', 'internal hooks are disabled. Review the hooks you want to run, enable hooks.internal.enabled, and include session-memory alongside any already selected entries.'],
      ['open', 'internal hook discovery is open. Check session-memory with openclaw hooks list and keep discovery open to preserve the other hooks.'],
      ['unreadable', 'OpenClaw could not read the hook policy. Check the config and its include paths before changing hook selection.'],
      ['absent', 'to enable it, set hooks.internal.entries.session-memory.enabled to true alongside the existing entries.'],
    ]) {
      cmds.push({ argv: [], optional: true, name: 'checkpoint in included hooks: ' + advice,
        rawShell: `[ "\${hb_checkpoint_policy:-}" != ${policy} ]` });
    }
    cmds.push({
      argv: ['config', 'set', 'hooks.internal.entries.session-memory', '{"enabled":true}'],
      skipIf: `(() => {
        if (configUnreadable) return true;
        const h = c.hooks?.internal;
        if (${includedHooks}) return true;
        if (h?.enabled === false || Object.hasOwn(h?.entries ?? {}, "session-memory")) return true;
        return h?.enabled === true && !Object.keys(h.entries ?? {}).length;
      })()`.replace(/\n\s*/g, ' '),
    });
  }
  cmds.push({ argv: ['config', 'set', 'gateway.mode', 'local'] });
  // OpenClaw's own recurring heartbeat (hourly on a token login) runs as its
  // default "main" agent against ~/.openclaw/workspace — not this agent, and
  // a legacy layout on 2026.9 it fails on every hour ("Legacy workspace setup
  // state requires migration", every 2026.9 agent, 2026-09-25). Working, it
  // would be a model call an hour per agent on the shared plan for nothing;
  // Hatchabot's Schedule tab is the recurring-task surface. Off. Event
  // wakes (a backgrounded command finishing) are unaffected.
  if (port) cmds.push({ argv: ['config', 'set', 'agents.defaults.heartbeat.every', '0m'] });

  // Web search is MANDATORY for every agent (Chris, 2026-09-04): always on.
  // The keyless DuckDuckGo plugin (enabled below) is the baseline; a
  // BRAVE_API_KEY env var (fleet search key or per-agent) upgrades the
  // provider — OpenClaw auto-detects from the keys it finds. NOTE the live
  // fleet ran with this UNSET (= enabled by default); an earlier draft wrote
  // `false` for keyless agents, which would have disabled search fleet-wide
  // on the next rebuild — caught before any rebuild ran.
  cmds.push({ argv: ['config', 'set', 'tools.web.search.enabled', patch.ops ? 'false' : 'true'] });
  // Memory search: OpenClaw's default points at OpenAI embeddings, which no
  // Hatchabot agent has a key for — so semantic recall over MEMORY.md was
  // silently dead fleet-wide (doctor flagged it once the lint sweep landed).
  // Two engines: the bundled local model (no key, no network at query time),
  // or — when the agent is switched to it — the machine's shared service,
  // keyed per agent and reached over the docker network.
  if (patch.embed) {
    // The machine's shared embedding service (src/embedder): OpenClaw's
    // openai-compatible provider, pointed at the door with this agent's own
    // key. The baked plugin's link was removed above; the image can drop
    // the engine (label embed-engine=none).
    const k = memoryKeyPrefix(patch.openclawVersion);
    cmds.push({ argv: ['config', 'set', `${k}.provider`, 'openai-compatible'] });
    cmds.push({ argv: ['config', 'set', `${k}.model`, JSON.stringify(patch.embed.model)] });
    cmds.push({ argv: ['config', 'set', `${k}.remote.baseUrl`, JSON.stringify(patch.embed.baseUrl)] });
    cmds.push({ argv: ['config', 'set', `${k}.remote.apiKey`, JSON.stringify(patch.embed.token)], sensitive: true });
  } else {
    cmds.push({ argv: ['config', 'set', 'agents.defaults.memorySearch.provider', 'local'] });
    // Point at the image-baked model, not the plugin's default `hf:` URI — the URI
    // would download 314MB to the volume on first index. Absolute path = shared,
    // offline, deterministic. Batches with the provider set above.
    cmds.push({
      argv: ['config', 'set', 'agents.defaults.memorySearch.local.modelPath', EMBED_MODEL_PATH],
    });
  }

  // Session continuity (Chris, 2026-09-06 — a Cross Country conversation was
  // abruptly forgotten). OpenClaw's default idle reset rolled a conversation
  // to a blank session after an overnight gap, mid-task. Two convergent
  // changes, written unconditionally:
  //
  // 1. A 30-day idle window (was ~a day) so a normal multi-hour/overnight gap
  //    RESUMES the thread instead of resetting it — the continuous-session
  //    behavior we confirmed live (an actively-used agent ran one session for
  //    weeks). A genuinely abandoned thread still eventually rolls (cost).
  cmds.push({ argv: ['config', 'set', 'session.reset', JSON.stringify({ mode: 'idle', idleMinutes: 43200 })] });
  // 2. active-memory: a bundled plugin that runs a bounded memory-recall
  //    sub-agent BEFORE each reply, so a fresh session immediately surfaces
  //    the relevant standing facts from MEMORY.md — a reset (or a brand-new
  //    thread) stops being a blank slate. Scoped to THIS agent and to direct
  //    chats; recall model inherits the session's own model. Owner opted into
  //    the per-turn token cost for the quality. Combined with the AGENTS.md
  //    memory-hygiene habit (workspace.ts), the abrupt-forget class is closed.
  cmds.push({
    argv: ['config', 'set', 'plugins.entries.active-memory', JSON.stringify({
      enabled: true,
      config: {
        enabled: true,
        agents: [patch.agentId],
        allowedChatTypes: ['direct'],
        queryMode: 'recent',
        promptStyle: 'balanced',
        timeoutMs: 15000,
        maxSummaryChars: 300,
        persistTranscripts: false,
        logging: false,
      },
    })],
  });

  if (patch.gatewayToken && patch.console) {
    // The console with identities (consoleIdentity.ts): Hatchabot's console
    // proxy names the person, named roles decide what they see. Three plain
    // sets, so they ride the batch below — no extra CLI start on a rebuild —
    // and the batch validates them together (trusted-proxy with no
    // trustedProxies, or next to a token, is refused). `gateway.auth` is
    // written whole: the token must go (OpenClaw will not start trusted-proxy
    // next to one), and the same secret becomes the loopback-only password
    // the `openclaw` CLI and Hatchabot's own clients use.
    const c = patch.console;
    cmds.push({ argv: ['config', 'set', 'gateway.trustedProxies', JSON.stringify(c.trustedProxies.length ? c.trustedProxies : [NO_PROXY_YET])] });
    cmds.push({ argv: ['config', 'set', 'gateway.roles', JSON.stringify(consoleGatewayRoles(patch.agentId))] });
    cmds.push({
      argv: ['config', 'set', 'gateway.auth', JSON.stringify(consoleGatewayAuth({
        password: patch.gatewayToken,
        trustedProxies: c.trustedProxies,
        allowUsers: c.guestIdentities,
        ownerIdentity: c.ownerIdentity,
        slug: patch.agentId,
      }))],
      sensitive: true,
    });
    cmds.push({ argv: ['config', 'set', 'gateway.bind', 'auto'] });
    // Same reason as below: the page's origin is whatever the owner browses from.
    cmds.push({ argv: ['config', 'set', 'gateway.controlUi.allowedOrigins', '["*"]'] });
  } else if (patch.gatewayToken) {
    cmds.push({ argv: ['config', 'set', 'gateway.auth.mode', 'token'] });
    cmds.push({
      argv: ['config', 'set', 'gateway.auth.token', JSON.stringify(patch.gatewayToken)],
      sensitive: true,
    });
    cmds.push({ argv: ['config', 'set', 'gateway.bind', 'auto'] });
    // The Control UI additionally allowlists browser origins, but the page's
    // origin depends on how the owner reaches the box (localhost, tailnet
    // name, LAN IP) — unknowable at seed time. "*" disables that check; the
    // per-agent token remains the actual gate, and a drive-by page without
    // it still can't connect. (OpenClaw's security audit flags this — known.)
    cmds.push({
      argv: ['config', 'set', 'gateway.controlUi.allowedOrigins', '["*"]'],
    });
  } else {
    cmds.push({ argv: ['config', 'set', 'gateway.auth.mode', 'none'] });
    cmds.push({ argv: ['config', 'set', 'gateway.bind', 'loopback'] });
  }

  // Model refs are `<provider>/<model>`. A local server is its own provider,
  // so the prefix — and everything downstream — follows it.
  const provider = patch.provider ?? 'anthropic';
  const prefixedModel = patch.model ? `${provider}/${patch.model}` : undefined;

  if (provider === 'ollama') {
    // Drop any Anthropic auth profile a previous config left behind. Same
    // lesson as the import fix: a stale profile the gateway might prefer is
    // exactly how "configured correctly but fails at runtime" happens.
    cmds.push({ argv: ['config', 'set', 'auth.profiles', '{}', '--replace'] });
    // OpenClaw talks to Ollama over its OpenAI-compatible endpoint. baseUrl
    // must be reachable FROM THE CONTAINER: the host's loopback is not.
    cmds.push({
      argv: [
        'config',
        'set',
        'models.providers.ollama',
        JSON.stringify({
          baseUrl: patch.baseUrl ?? 'http://172.17.0.1:11434/v1',
          apiKey: 'ollama-local', // required by the OpenAI shape; unused locally
          api: 'openai-completions',
        }),
        '--replace',
      ],
    });
  } else {
    // Moving OFF a local profile must not leave the old server configured —
    // the same "stale config the gateway might prefer" class we keep hitting.
    cmds.push({ argv: ['config', 'set', 'models.providers.ollama', '{}', '--replace'] });
  }

  // Runtime-wide default model. Without it, OpenClaw's OWN default agent
  // "main" (which the Control UI lands on) falls back to the factory default
  // (openai/gpt-*) and fails with missing-provider-auth.
  if (prefixedModel) {
    cmds.push({ argv: ['config', 'set', 'agents.defaults.model.primary', prefixedModel] });
  }
  if (provider === 'anthropic' && patch.authMode === 'oauth-claude-cli' && patch.setupToken) {
    // Subscription via a `claude setup-token` token (macOS hosts — the login
    // lives in the Keychain, so there is no ~/.claude to mount). The gateway
    // ignores ambient env for auth; the token must live in ITS auth store.
    // The explicit auth.profiles set drops any imported claude-cli profile,
    // which the gateway would otherwise prefer and fail on. The paste-token
    // command itself is appended AFTER `agents add` below: auth stores are
    // per-agent, and without --agent the token lands in agent "main" while
    // turns run as the bound agent (verified on 2026.7.1-2).
    cmds.push({
      argv: [
        'config',
        'set',
        'auth.profiles',
        JSON.stringify({ 'anthropic:manual': { provider: 'anthropic', mode: 'token' } }),
        '--replace',
      ],
    });
  } else if (provider === 'anthropic' && patch.authMode === 'oauth-claude-cli') {
    // Subscription path: OpenClaw drives the Claude Code CLI, which reads the
    // OAuth credential from the mounted ~/.claude. --replace for the same
    // reason as the token branch: an imported volume may carry the OTHER auth
    // mode's profile, and this installation's mode wins.
    cmds.push({
      argv: [
        'config',
        'set',
        'auth.profiles',
        JSON.stringify({ 'anthropic:claude-cli': { provider: 'claude-cli', mode: 'oauth' } }),
        '--replace',
      ],
    });
  }

  // The switchable models, and on 2026.9+ the allowlist the picker offers
  // from (HB-0666). Only the Anthropic machine-login subscription rides the
  // claude-cli runtime; a setup token, an API key or a local model is served
  // by its provider directly.
  cmds.push(...switchableModelCommands({
    provider,
    model: patch.model,
    models: patch.models,
    claudeCliRuntime: provider === 'anthropic' && patch.authMode === 'oauth-claude-cli' && !patch.setupToken,
    openclawVersion: patch.openclawVersion,
  }));

  // Event-triggered tasks: convergent like richMessages — an explicit opt-in
  // writes true, everything else re-asserts false on every provision/rebuild.
  cmds.push({ argv: ['config', 'set', configKeys.cronTriggers, patch.cronTriggers === true ? 'true' : 'false'] });
  // Only explicit library choices are managed. Keep legacy enablement, custom
  // files and each entry's credentials untouched; never replace skills.entries.
  if (!patch.ops && patch.curatedSkills !== undefined) {
    const selected = new Set(selectedCuratedSkills(patch.curatedSkills));
    for (const skill of CURATED_SKILLS) {
      cmds.push({ argv: ['config', 'set', `skills.entries.${skill.id}.enabled`, selected.has(skill.id) ? 'true' : 'false'] });
    }
  }
  // Its own browser (src/orchestrator/console/browser.ts): an attach-only profile at
  // the Chromium in its network namespace. Without one the tool is OFF — the
  // image carries no browser, and a tool that cannot work only costs the model
  // tokens and failed attempts (2026-10-08). Convergent: re-asserted every build.
  if (patch.browser === true) {
    cmds.push({ argv: ['config', 'set', 'browser.enabled', 'true'] });
    cmds.push({ argv: ['config', 'set', `browser.profiles.${BROWSER_PROFILE}`, JSON.stringify({ cdpUrl: BROWSER_CDP_URL, attachOnly: true })] });
    cmds.push({ argv: ['config', 'set', 'browser.defaultProfile', BROWSER_PROFILE] });
    // What a web page can make of it, held to the least (HB-0674), each
    // checked on 2026.7.1 and 2026.9.8 (2026-11-11):
    //  - no script evaluation: OpenClaw's default is ON, and it lets the
    //    model run any JavaScript in a page it was told to by that page;
    //  - idle tabs closed: every open tab holds memory in a 1 GB browser
    //    (eleven pages: the whole of it, measured).
    // NOT browser.ssrfPolicy: unset, OpenClaw refuses private addresses (the
    // LAN, loopback, a redirect to one). Written, even as
    // dangerouslyAllowPrivateNetwork=false, 2026.9.8 turns strict and refuses
    // every address with a hostname ("requires an IP-literal URL"): no site
    // would open.
    cmds.push({ argv: ['config', 'set', 'browser.evaluateEnabled', 'false'] });
    cmds.push({ argv: ['config', 'set', 'browser.tabCleanup.enabled', 'true'] });
  } else {
    cmds.push({ argv: ['config', 'set', 'browser.enabled', 'false'] });
  }
  // Its time zone (timezone.ts): unset, OpenClaw falls back to the container's UTC.
  if (patch.userTimezone) cmds.push({ argv: ['config', 'set', configKeys.timeZone, JSON.stringify(patch.userTimezone)] });

  // The management agent: only Hatchabot's tools (an HTTP MCP server, reached
  // with its propose-only key), its memory, and its own workspace files. No
  // shell, web, browser, nodes, schedules, sub-sessions or gateway config.
  // Re-asserted on every provision; the network jail and the key's scope hold
  // even if this is changed from the console (docs/ops-agent-design.md).
  if (patch.ops) {
    cmds.push({ argv: ['config', 'set', 'tools.allow', JSON.stringify(OPS_TOOLS_ALLOW)] });
    cmds.push({ argv: ['config', 'set', 'tools.deny', JSON.stringify(OPS_TOOLS_DENY)] });
    // The same entry `openclaw mcp set hatchabot …` writes (checked on
    // 2026.7.1 and 2026.9.6), as a config set so it travels in the seed's
    // private batch file: `mcp set` could only carry the key on its command
    // line (2026-09-30). It also joins the batch — one CLI start fewer.
    cmds.push({
      argv: ['config', 'set', 'mcp.servers.hatchabot', JSON.stringify({
        url: patch.ops.mcpUrl, transport: 'streamable-http', headers: { Authorization: `Bearer ${patch.ops.token}` },
      })],
      sensitive: true, // carries the key
    });
  }

  if (patch.telegram) {
    const { accountId, botToken, dmPolicy, allowFrom, groupAccess, richMessages } = patch.telegram;
    cmds.push({ argv: ['config', 'set', 'channels.telegram.enabled', 'true'] });
    // Rich formatting — written UNCONDITIONALLY (convergent, same rule as
    // groupPolicy below): OpenClaw's own unset default is plain text, and
    // Hatchabot's managed default is ON; only an explicit per-agent opt-out
    // writes false. Missing from the patch (older caller) also lands true.
    cmds.push({ argv: ['config', 'set', 'channels.telegram.richMessages', richMessages === false ? 'false' : 'true'] });
    if (patch.telegram.proxy) cmds.push({ argv: ['config', 'set', 'channels.telegram.proxy', JSON.stringify(patch.telegram.proxy)], sensitive: true });
    // One JSON set for the whole account object keeps the command count down
    // and matches the shape observed in a live 2026.6.11 config.
    const account: Record<string, unknown> = {
      enabled: true,
      botToken,
      dmPolicy,
    };
    // Seed allowFrom in pairing mode too: on a rebuilt/imported volume the
    // known members must not land back in pairing-pending. (Was previously
    // allowlist-only — members silently dropped on rebuild.)
    if (allowFrom?.length || dmPolicy === 'allowlist') account.allowFrom = allowFrom ?? [];
    // The WHOLE accounts object, replaced — never one key merged in. The
    // config lives on the volume, so the bot this agent had before a swap
    // (or before it was archived) stayed in it under its own username, and
    // after the rebuild both this agent and the bot's next agent polled it
    // (the same fault the no-bot branch below closed for detach, 2026-09-25).
    cmds.push({
      argv: ['config', 'set', 'channels.telegram.accounts', JSON.stringify({ [accountId]: account }), '--replace'],
      sensitive: true,
    });

    // Group-chat access — written UNCONDITIONALLY (audit 2026-09-04): with an
    // if-guard, clearing the setting back to default skipped the write and a
    // stale open-room entry survived on the durable volume forever — a silent
    // hole the UI claimed was closed.
    const { groupPolicy, groups } = telegramGroups(groupAccess, !!allowFrom?.length);
    cmds.push({ argv: ['config', 'set', 'channels.telegram.groupPolicy', groupPolicy] });
    cmds.push({ argv: ['config', 'set', channelMediaLimitKey('telegram'), String(filesMb('telegram', patch.filesMaxMb))] });
    cmds.push({ argv: ['config', 'set', 'channels.telegram.groups', JSON.stringify(groups), '--replace'] });
  } else {
    // No bot: turn Telegram OFF and empty its accounts, every build. The
    // config lives on the volume, so a bot this agent USED to have stayed in
    // it after the bot was moved to another agent — both containers then
    // polled the same bot and fought over its messages (a bot moved between
    // two agents, 2026-09-24). Same convergent removal as
    // Slack and Discord below.
    cmds.push({ argv: ['config', 'set', 'channels.telegram.enabled', 'false'] });
    cmds.push({ argv: ['config', 'set', 'channels.telegram.accounts', '{}'] });
  }

  // Slack and Discord (docs/channels-slack-discord-design.md). Only for
  // plugins the image carries: on any other image this writes nothing.
  //  - Present: link the baked plugin, then write the channel whole.
  //    `accounts` is replaced as one object, so no stale account survives.
  //  - Absent: turn it off and empty its accounts, so a removed channel's
  //    token does not live on in the volume's config. Two small writes, not
  //    one big one: OpenClaw refuses a write that halves the config's size.
  const plugins = new Set(patch.channelPlugins ?? []);
  if (plugins.has('slack')) {
    if (patch.slack) {
      const sl = patch.slack;
      cmds.push(channelPlugin('slack'));
      cmds.push(enable('slack'));
      cmds.push({ argv: ['config', 'set', 'channels.slack.enabled', 'true'] });
      cmds.push({ argv: ['config', 'set', 'channels.slack.mode', 'socket'] });
      cmds.push({ argv: ['config', 'set', channelMediaLimitKey('slack'), String(filesMb('slack', patch.filesMaxMb))] });
      // A room with nobody admitted yet is written CLOSED: OpenClaw reads a
      // room entry without `users` as "everyone in it", so the whole
      // workspace could have driven the agent until its owner linked
      // (2026-09-25). The app refuses room mode until someone is linked;
      // this is the belt to that brace.
      const slackRooms = sl.allowFrom.length === 0 ? []
        : sl.rooms.mode === 'room' ? [sl.rooms.roomId]
        : sl.rooms.mode === 'members' ? (sl.servers ?? []).filter((c) => /^[CG][A-Z0-9]{8,}$/.test(c))
        : [];
      cmds.push({ argv: ['config', 'set', 'channels.slack.groupPolicy', slackRooms.length ? 'allowlist' : 'disabled'] });
      // Rooms by ID only (names never match under allowlist), members only, @mention.
      const rooms = Object.fromEntries(slackRooms.map((c) => [c, { enabled: true, requireMention: true, users: sl.allowFrom }]));
      cmds.push({ argv: ['config', 'set', 'channels.slack.channels', JSON.stringify(rooms)] });
      cmds.push({
        argv: ['config', 'set', 'channels.slack.accounts', JSON.stringify({
          [CHANNEL_ACCOUNT]: { enabled: true, botToken: sl.botToken, appToken: sl.appToken, dmPolicy: sl.dmPolicy ?? 'pairing', allowFrom: sl.allowFrom },
        })],
        sensitive: true,
      });
    } else {
      cmds.push({ argv: ['config', 'set', 'channels.slack.enabled', 'false'] });
      cmds.push({ argv: ['config', 'set', 'channels.slack.accounts', '{}'] });
    }
  }
  if (plugins.has('discord')) {
    if (patch.discord) {
      const dc = patch.discord;
      cmds.push(channelPlugin('discord'));
      cmds.push(enable('discord'));
      cmds.push({ argv: ['config', 'set', 'channels.discord.enabled', 'true'] });
      cmds.push({ argv: ['config', 'set', channelMediaLimitKey('discord'), String(filesMb('discord', patch.filesMaxMb))] });
      // The rooms it answers in, each for admitted people only (see the Slack
      // note above): one by id, or every server it is in ('members' — the
      // same answer Telegram's default gives, which on Discord has to be
      // spelled out per server since a guild entry is what admits a room).
      const roomIds = dc.allowFrom.length === 0 ? []
        : dc.rooms.mode === 'room' ? [dc.rooms.roomId]
        : dc.rooms.mode === 'members' ? (dc.servers ?? []).filter((g) => /^\d{17,20}$/.test(g))
        : [];
      cmds.push({ argv: ['config', 'set', 'channels.discord.groupPolicy', roomIds.length ? 'allowlist' : 'disabled'] });
      const guilds = Object.fromEntries(roomIds.map((g) => [g, { requireMention: true, ignoreOtherMentions: true, users: dc.allowFrom }]));
      cmds.push({ argv: ['config', 'set', 'channels.discord.guilds', JSON.stringify(guilds)] });
      // Discord's websocket ignores HTTPS_PROXY; it has its own setting.
      if (dc.proxy) cmds.push({ argv: ['config', 'set', 'channels.discord.proxy', JSON.stringify(dc.proxy)], sensitive: true });
      cmds.push({
        argv: ['config', 'set', 'channels.discord.accounts', JSON.stringify({
          [CHANNEL_ACCOUNT]: { enabled: true, token: dc.token, applicationId: dc.applicationId, dmPolicy: dc.dmPolicy ?? 'pairing', allowFrom: dc.allowFrom },
        })],
        sensitive: true,
      });
    } else {
      cmds.push({ argv: ['config', 'set', 'channels.discord.enabled', 'false'] });
      cmds.push({ argv: ['config', 'set', 'channels.discord.accounts', '{}'] });
    }
  }

  // Last: `agents add` scaffolds the workspace, sets the agent's model, and
  // writes the route binding in one go.
  const add = [
    'agents',
    'add',
    patch.agentId,
    '--non-interactive',
    '--workspace',
    workspaceDir,
  ];
  // Deliberately NO --model: a per-agent model would be a frozen copy that
  // survives migration and defeats profile edits. Agents follow the
  // re-applied agents.defaults.model.primary — one source of truth.
  if (patch.telegram) add.push('--bind', `telegram:${patch.telegram.accountId}`);

  cmds.push({ argv: add });
  // Talk's catalog has no session key: an old internal "main" alongside
  // this agent otherwise leaves its owner ambiguous. Set only an absent
  // owner, after the agent exists. Preserve authored ownership and every
  // provider/voice setting; credentials remain an explicit setup choice.
  // A stdin patch stays outside batching, which must retain this skipIf.
  if (supportsTalkAgentDefault(patch.openclawVersion)) {
    cmds.push({
      argv: ['config', 'patch', '--stdin'],
      stdin: JSON.stringify({ talk: { agentId: patch.agentId } }),
      skipIf: '!!(c.talk && Object.hasOwn(c.talk, "agentId"))',
    });
  }
  // Telegram too: a bot changed or added after the first build had no route
  // (only `agents add` carried --bind), so its chats went to OpenClaw's
  // default "main" agent (night review, 2026-09-28). Optional: a verb that
  // refuses an existing binding must not fail every rebuild.
  // And the route to a bot it no longer has goes: `channels.telegram.accounts`
  // is replaced whole above, but the binding to the old account stayed, and
  // the channel then reported "not configured: unknown accountId" beside a
  // current bot that worked (1 of 34 Telegram agents, HB-1608). Edited in the
  // file, as the heals above are: `agents unbind` needs the old account's
  // name, which only the file knows. Only this agent's telegram bindings, and
  // never the current bot's. Both names are checked before they go into the line.
  const BINDING_NAME = /^[A-Za-z0-9_-]{1,64}$/;
  if (BINDING_NAME.test(patch.agentId) && (!patch.telegram || BINDING_NAME.test(patch.telegram.accountId))) {
    const current = patch.telegram ? patch.telegram.accountId.toLowerCase() : '';
    const stale = `b&&b.agentId==="${patch.agentId}"&&b.match&&b.match.channel==="telegram"&&String(b.match.accountId||"").toLowerCase()!=="${current}"`;
    cmds.push({
      argv: [],
      rawShell: `[ -f /home/node/.openclaw/openclaw.json ] && node -e 'const fs=require("fs");const f="/home/node/.openclaw/openclaw.json";const c=JSON.parse(fs.readFileSync(f,"utf8"));if(Array.isArray(c.bindings)){const k=c.bindings.filter((b)=>!(${stale}));if(k.length!==c.bindings.length){c.bindings=k;fs.writeFileSync(f,JSON.stringify(c,null,2));}}' || true`,
      skipIf: `!(c.bindings || []).some((b) => ${stale})`,
    });
  }
  if (patch.telegram) {
    const binding = hasBinding(patch.agentId, 'telegram', patch.telegram.accountId);
    cmds.push({ argv: ['agents', 'bind', '--agent', patch.agentId, '--bind', `telegram:${patch.telegram.accountId}`], optional: true, skipIf: binding, verify: binding });
  }
  cmds.push({ argv: [], rawShell: FORGET_APPROVALS });
  // The owner is the owner: written every build (a plain set, so it rides the
  // batch that runs anyway), so OpenClaw's pairing never promotes the first
  // member approved (2026-09-29).
  if (patch.commandOwners) {
    cmds.push({ argv: ['config', 'set', configKeys.commandOwners, JSON.stringify(patch.commandOwners)] });
  }
  // Route Slack and Discord to this agent on EVERY build: `agents add` runs
  // only on a fresh volume, so a channel added later would otherwise have no
  // binding. Both verbs are idempotent (checked on 2026.7.1-2).
  for (const kind of ['slack', 'discord'] as const) {
    if (!plugins.has(kind)) continue;
    const present = kind === 'slack' ? !!patch.slack : !!patch.discord;
    cmds.push({
      argv: ['agents', present ? 'bind' : 'unbind', '--agent', patch.agentId, '--bind', `${kind}:${CHANNEL_ACCOUNT}`],
      optional: !present,
      ...(present ? { verify: hasBinding(patch.agentId, kind, CHANNEL_ACCOUNT) } : {}),
      // Already bound (or already not): nothing to do.
      skipIf: present ? hasBinding(patch.agentId, kind, CHANNEL_ACCOUNT) : `!(${hasBinding(patch.agentId, kind, CHANNEL_ACCOUNT)})`,
    });
  }
  // Name it what the owner calls it. `agents add` takes only the id (the
  // slug), so the Control UI labelled every agent "stock-watcher" rather than
  // "Stock Watcher". Cosmetic, so a failure here must not fail a provision.
  if (patch.displayName) {
    cmds.push({
      argv: ['agents', 'set-identity', '--agent', patch.agentId, '--name', patch.displayName], optional: true,
      skipIf: `(() => { const e = (c.agents && c.agents.entries && c.agents.entries[${JSON.stringify(patch.agentId)}]) || ((c.agents && Array.isArray(c.agents.list)) ? c.agents.list.find((a) => a && a.id === ${JSON.stringify(patch.agentId)}) : undefined); return !!(e && e.identity && e.identity.name === ${JSON.stringify(patch.displayName)}); })()`,
    });
  }

  // Heal volumes seeded before this rule (and imported ones): strip any
  // frozen per-agent model so the default actually governs.
  cmds.push({
    argv: [],
    rawShell: `[ -f /home/node/.openclaw/openclaw.json ] && node -e 'const fs=require("fs");const f="/home/node/.openclaw/openclaw.json";const c=JSON.parse(fs.readFileSync(f,"utf8"));let n=0;const r=c.agents||{};const list=Array.isArray(r.list)?r.list:(r.entries&&typeof r.entries==="object"?Object.values(r.entries):[]);for(const a of list){if(a&&a.model){delete a.model;n++}}if(n)fs.writeFileSync(f,JSON.stringify(c,null,2));' || true`,
  });

  if (provider === 'anthropic' && patch.authMode === 'oauth-claude-cli' && patch.setupToken) {
    // Pasted once per token (and again each half-year, well inside its
    // 365-day expiry): two 5-second pastes on every rebuild before. The
    // marker holds a hash, never the token (2026-09-28).
    const now = new Date();
    cmds.push({ argv: [], rawShell: 'rm -f /home/node/.openclaw/.hb-no-token' });
    const tokenMark = `${createHash('sha256').update(patch.setupToken).digest('hex').slice(0, 32)}:${now.getUTCFullYear()}${now.getUTCMonth() < 6 ? 'a' : 'b'}`;
    cmds.push({
      argv: [
        'models', 'auth', '--agent', patch.agentId,
        'paste-token', '--provider', 'anthropic', '--expires-in', '365d',
      ],
      stdin: patch.setupToken,
      sensitive: true,
      marker: { file: `/home/node/.openclaw/.hb-tok-${patch.agentId.replace(/[^A-Za-z0-9._-]/g, '')}`, value: tokenMark },
    });
    // Also into the default agent "main"'s store — the Control UI lands
    // there, and auth stores are per-agent. 2026.9 refuses to guess the
    // owner once more than one agent is configured ("Pass --agent <id>").
    cmds.push({
      argv: ['models', 'auth', ...(port ? ['--agent', 'main'] : []), 'paste-token', '--provider', 'anthropic', '--expires-in', '365d'],
      stdin: patch.setupToken,
      sensitive: true,
      marker: { file: '/home/node/.openclaw/.hb-tok-main', value: tokenMark },
    });
  } else {
    // Not on a setup-token source (any more): the token a previous build
    // pasted stays in the agent's auth store — readable from its shell,
    // carried by downloads, and possibly still preferred over the new key —
    // after a switch to an API key or an un-shared source (night review,
    // 2026-09-28). Logged out for the agent and "main", and dropped from
    // auth.profiles. Optional: an older CLI without `logout`, or nothing to
    // remove, must not fail a build.
    // Once: skipped while nothing names the token (a marker, and no profile
    // in the config) — two 5-second logouts on every rebuild otherwise.
    const slug = patch.agentId.replace(/[^A-Za-z0-9._-]/g, '');
    cmds.push({
      argv: [],
      name: 'old sign-in token removal', optional: true,
      rawShell: `if [ ! -f /home/node/.openclaw/.hb-no-token ] || grep -qs '"anthropic:manual"' /home/node/.openclaw/openclaw.json; then __hb_logout=0; openclaw models auth --agent ${slug} logout anthropic:manual --yes >/dev/null 2>&1 || __hb_logout=$?; openclaw models auth --agent main logout anthropic:manual --yes >/dev/null 2>&1 || __hb_logout=$?; if [ "$__hb_logout" = 0 ]; then touch /home/node/.openclaw/.hb-no-token 2>/dev/null || true; else false; fi; fi`,
    });
    cmds.push({
      argv: [],
      rawShell: `rm -f /home/node/.openclaw/.hb-tok-*; [ -f /home/node/.openclaw/openclaw.json ] && node -e 'const fs=require("fs");const f="/home/node/.openclaw/openclaw.json";const c=JSON.parse(fs.readFileSync(f,"utf8"));const p=c.auth&&c.auth.profiles;if(p&&p["anthropic:manual"]){delete p["anthropic:manual"];fs.writeFileSync(f,JSON.stringify(c,null,2));}' || true`,
    });
  }

  return cmds;
}

export const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The shell text that runs one command in the seed, keeping secrets off every
 * command line. A process's arguments are readable by any local user (/proc
 * has no hidepid on a stock host), and the one-shot's processes are host
 * processes: `config set --batch-json '<bot token…>'` put keys in reach of
 * `ps` for the seconds a rebuild ran (2026-09-30). So a secret travels only
 * through shell builtins (printf, redirection — no process of their own):
 *  - stdin commands (paste-token) are piped from printf, as before;
 *  - a sensitive `config set` — batched or single — is written to a private
 *    unlinked regular file in the container and read with
 *    `--batch-file`, which on 2026.9 must be a regular file (/dev/stdin is
 *    refused). Closing the writer releases the file, including on SIGKILL.
 * Same CLI starts as before: nothing here adds an `openclaw` run.
 */
export function seedInvocation(cmd: ConfigCommand): string {
  if (cmd.rawShell) return cmd.rawShell;
  const invoke = (argv: string[]) => `openclaw ${argv.map(shellQuote).join(' ')}`;
  if (cmd.stdin) return `printf %s ${shellQuote(cmd.stdin)} | ${invoke(cmd.argv)}`;
  const entries = cmd.sensitive ? sensitiveSetEntries(cmd.argv) : undefined;
  if (!entries) return invoke(cmd.argv);
  return privateConfigBatch(entries);
}

/** Keep the file open in this Bash subshell. OpenClaw can reopen its procfs path
 * even if its launcher respawns. Unlink before writing the first secret byte. */
export function privateConfigBatch(entries: string): string {
  return [
    '( umask 077',
    'export PATH=/usr/local/bin:/usr/bin:/bin TMPDIR=/tmp',
    'unset NODE_OPTIONS NODE_PATH',
    '__hb_dir=$(/usr/bin/mktemp -d /tmp/hb-config.XXXXXXXX)',
    'exec 3<>"$__hb_dir/batch"',
    '/usr/bin/rm -- "$__hb_dir/batch"',
    '/usr/bin/rmdir -- "$__hb_dir"',
    `builtin printf %s ${shellQuote(entries)} >&3`,
    '/usr/local/bin/node /usr/local/bin/openclaw config set --batch-file "/proc/$BASHPID/fd/3" --replace 3>&-; exit $? )',
  ].join(' && ');
}

/** A sensitive `config set` as batch-file JSON; undefined for anything else. */
function sensitiveSetEntries(argv: string[]): string | undefined {
  if (argv[0] !== 'config' || argv[1] !== 'set') return undefined;
  if (argv[2] === '--batch-json') return typeof argv[3] === 'string' ? argv[3] : undefined;
  const [path, raw, ...flags] = argv.slice(2);
  // Only the plain form: flags other than --replace would change its meaning.
  if (typeof path !== 'string' || typeof raw !== 'string' || path.startsWith('-') || flags.some((f) => f !== '--replace')) return undefined;
  return JSON.stringify([{ path, value: asValue(raw) }]);
}

/** Renders the commands for logging, with secrets masked. */
export function describeConfigCommands(cmds: ConfigCommand[]): string[] {
  return cmds.map((c) => {
    if (c.rawShell) return `sh: ${c.rawShell}`;
    // stdin-fed secrets never appear in argv — mask the pipe, not the args.
    if (c.stdin) return `<redacted> | openclaw ${c.argv.join(' ')}`;
    if (!c.sensitive) return `openclaw ${c.argv.join(' ')}`;
    // A batch carries its values INSIDE the JSON payload, so masking the last
    // argument (as the single-set form does) would leave secrets in the log.
    const batchAt = c.argv.indexOf('--batch-json');
    if (batchAt !== -1) {
      const argv = [...c.argv];
      argv[batchAt + 1] = '<redacted>';
      return `openclaw ${argv.join(' ')}`;
    }
    // Redact the VALUE slot, not the last argument: `config set <path> <value>`
    // may be followed by flags (e.g. --replace), and masking argv.at(-1) then
    // hid the flag while leaving the secret in plain sight.
    const setAt = c.argv.indexOf('set');
    const valueAt = setAt !== -1 && c.argv.length > setAt + 2 ? setAt + 2 : c.argv.length - 1;
    const argv = [...c.argv];
    argv[valueAt] = '<redacted>';
    return `openclaw ${argv.join(' ')}`;
  });
}

export const OPS_TOOLS_ALLOW = ['bundle-mcp', 'group:memory', 'read', 'write', 'edit'];
/** The default file ceilings per app (machineDefaults.ts has the live values: the machine's setting and the agent's override). */
export const OUTBOUND_MEDIA_MB = FILES_MB_DEFAULT;

export const OPS_TOOLS_DENY = ['group:runtime', 'group:web', 'group:ui', 'group:nodes', 'group:automation', 'group:sessions', 'gateway'];
