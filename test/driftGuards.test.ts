import { describe, expect, it } from 'vitest';
import { parseRelease } from '../src/openclaw/releaseLabel.mjs';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { EMBED_MODEL_PATH, EMBED_PLUGIN_DIR } from '../src/openclaw/configWriter.js';
import { readPage } from '../scripts/page-source.mjs';
import { runInNewContext } from 'node:vm';
import { HANDLE_MAX, handleText } from '../src/store/store.js';

/**
 * Cross-file drift guards (audit 2026-09-02). Each pair here is two files that
 * MUST agree but share no import edge — the classic silent-drift shape: one
 * side changes, nothing fails, and the symptom surfaces weeks later in
 * production. These tests are the missing import edge.
 */

const read = (p: string) => readFileSync(p, 'utf8');

describe('embed paths: configWriter ↔ Dockerfile.runtime', () => {
  // configWriter points every agent's memorySearch at these image paths. If the
  // Dockerfile moves or renames them (a model bump changes the FILENAME), the
  // config silently points at nothing and semantic memory search dies quietly.
  it('the Dockerfile bakes exactly the paths configWriter references', () => {
    const df = read('docker/Dockerfile.runtime');
    expect(df).toContain(EMBED_PLUGIN_DIR);
    expect(df).toContain(EMBED_MODEL_PATH);
    // The env the image exports for discovery must name the same paths.
    expect(df).toMatch(new RegExp(`HATCHABOT_EMBED_PLUGIN=${EMBED_PLUGIN_DIR}`));
    expect(df).toMatch(new RegExp(`HATCHABOT_EMBED_MODEL=${EMBED_MODEL_PATH}`));
  });
});

describe('OPENCLAW_VERSION: Dockerfile ARG ↔ build script default', () => {
  // A bare `docker build` must produce the same version the build script ships;
  // the Dockerfile's own comment demands this and nothing enforced it.
  it('defaults match', () => {
    const df = /ARG OPENCLAW_VERSION=(\S+)/.exec(read('docker/Dockerfile.runtime'));
    expect(df?.[1]).toBeTruthy();
    const sh = read('scripts/build-runtime-image.sh');
    expect(sh).toContain("DEFAULT_OPENCLAW=\"$(sed -n 's/^ARG OPENCLAW_VERSION=//p' docker/Dockerfile.runtime");
    expect(sh).toContain('build-release "${OPENCLAW_VERSION:-}" "$DEFAULT_OPENCLAW"');
  });
  it.each(['scripts/setup-host.sh', 'scripts/upgrade.sh'])('%s fetches an installed release only when the shared ordering puts it behind the default', file => {
    const decision = read(file).split('|| HAVE=""').at(-1)!.split('keeping the existing :latest')[0];
    expect(decision).toContain('[ "$(node scripts/runtime-pins.mjs version-behind "$HAVE" "$WANT")" = older ]');
    expect(decision).not.toContain('sort -V');
  });
  it('the gate can find the bundle’s private Node before its first release lookup', () => {
    const bundle = read('scripts/build-bundle.sh');
    const privateNode = /cp "\$\(command -v node\)" (\S+)\/node/.exec(bundle)?.[1];
    expect(privateNode).toBeTruthy();
    const gate = read('scripts/candidate-gate.sh').split('node "$ROOT/scripts/runtime-pins.mjs"')[0];
    expect(gate).toContain('PATH="$ROOT/' + privateNode + ':$PATH"');
  });
  // The Slack/Discord plugins are published in step with OpenClaw and import
  // from it; a pin from an older line fails to load (v2.77.0–.2 built 2026.9.6
  // against 2026.7.1 and the image workflow failed on both arches). The CI
  // workflow resolves the pin from npm; this is the offline floor.
  it('the channel plugin pin is from the same OpenClaw line, and CI passes one', () => {
    for (const dfText of [read('docker/Dockerfile.runtime'), 'ARG OPENCLAW_VERSION=v2026.9.8\nARG CHANNEL_PLUGIN_VERSION=2026.9.7']) {
      const oc = parseRelease(/^ARG OPENCLAW_VERSION=(\S+)/m.exec(dfText)?.[1]);
      const plugin = /^ARG CHANNEL_PLUGIN_VERSION=(\d+)\.(\d+)\./m.exec(dfText);
      expect(oc?.patch).toBeDefined();
      expect(plugin?.slice(1)).toEqual([oc!.year, oc!.month]);
    }
    // The build moved to the reusable workflow both the release and a candidate call (2026-10-10).
    const wf = read('.github/workflows/runtime-image-build.yml');
    expect(wf).toContain('runtime-pins.mjs plugin');
    expect(wf).toContain('CHANNEL_PLUGIN_VERSION=${{ steps.ver.outputs.channel }}');
  });
});

describe('claude-opus-5 must stay banished from offered model lists', () => {
  // The claude-cli (Max) runtime has no catalog entry for it: it once became a
  // fleet default and every conversation broke on compaction. The server list
  // was fixed; the web copy resurrected it (found by audit). Pin both.
  it('web and e2e never offer it', () => {
    const web = readPage('web/index.html');
    const models = /const CLAUDE_MODELS = \[([\s\S]*?)\]/.exec(web)?.[1] ?? '';
    expect(models).not.toContain('claude-opus-5');
    expect(read('scripts/e2e.ts')).not.toContain('claude-opus-5');
  });

  it('web offers every curated model the server would stock', () => {
    // CURATED_ANTHROPIC_MODELS in the AI sources service is the server-side
    // source of truth; the web fallback list must at least cover it.
    const routes = read('src/orchestrator/sources/aiSources.ts');
    const curated = [...(/CURATED_ANTHROPIC_MODELS = \[([\s\S]*?)\]/.exec(routes)?.[1] ?? '')
      .matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(curated.length).toBeGreaterThan(2);
    const webModels = /const CLAUDE_MODELS = \[([\s\S]*?)\]/.exec(readPage('web/index.html'))?.[1] ?? '';
    for (const m of curated) expect(webModels).toContain(`'${m}'`);
  });
});

describe('mgmt SETUP_FIELD json-schema ↔ TemplateParamSchema zod (audit 2026-09-03)', () => {
  // multichoice was hand-added to both sides; nothing linked them. The broker
  // re-validates with the zod schema, so drift here means the model is offered
  // shapes the broker then rejects (or worse, never offered valid ones).
  it('type enums and bounds agree', async () => {
    const { MANIFEST } = await import('../src/mgmt/tools.js');
    const { TemplateParamSchema } = await import('../src/domain/templateParams.js');
    const createTool = MANIFEST.find((t) => t.name === 'create_agent')!;
    const field = (createTool.input_schema.properties as any).fields.items;
    const zodShape = (TemplateParamSchema as any).def.schema?.shape ?? (TemplateParamSchema as any).shape;
    const zodTypes = (zodShape.type as any).options ?? (zodShape.type as any).def.values;
    expect([...field.properties.type.enum].sort()).toEqual([...zodTypes].sort());
    const zodTargets = (zodShape.target as any).options ?? (zodShape.target as any).def.values;
    expect([...field.properties.target.enum].sort()).toEqual([...zodTargets].sort());
    expect(field.properties.label.maxLength).toBe(64);
    expect(field.properties.help.maxLength).toBe(200);
    expect(field.properties.default.maxLength).toBe(2000);
    expect(field.properties.options.maxItems).toBe(12);
  });
});

describe('AUTHORING_TOOLS ↔ manifest (audit 2026-09-03)', () => {
  it('every authoring tool exists in the manifest and is mutate-tier', async () => {
    const { AUTHORING_TOOLS } = await import('../src/mgmt/broker.js');
    const { toolDef } = await import('../src/mgmt/tools.js');
    for (const name of AUTHORING_TOOLS) {
      const def = toolDef(name);
      expect(def, `${name} missing from manifest`).toBeTruthy();
      expect(def!.tier).toBe('mutate');
    }
  });
});

describe('fleet search key: provision injection ↔ web hint', () => {
  it('the injected env name and the UI hint agree on BRAVE_API_KEY', async () => {
    const prov = read('src/orchestrator/provisioning/runtimeSpec.ts');
    expect(prov).toContain("BRAVE_API_KEY: searchKey");
    expect(readPage('web/index.html')).toContain('BRAVE_API_KEY');
  });
});

describe('base image carries the OCR stack (silent-fail class)', () => {
  // Image-only PDF pages silently drop without local OCR — one agent
  // lost 7 pages of vendor approvals to exactly this. Base, not derived:
  // every agent gets handed PDFs eventually.
  it('the Dockerfile installs the PDF/OCR packages', () => {
    const df = read('docker/Dockerfile.runtime');
    for (const pkg of ['poppler-utils', 'qpdf', 'tesseract-ocr', 'ocrmypdf']) {
      expect(df).toContain(pkg);
    }
  });

  it('the Dockerfile installs the PDF-creation packages (pandoc + weasyprint)', () => {
    const df = read('docker/Dockerfile.runtime');
    for (const pkg of ['pandoc', 'weasyprint', 'fonts-liberation']) {
      expect(df).toContain(pkg);
    }
  });
});

describe('the hatchabot CLI runs from any directory', () => {
  // The bin was `#!/usr/bin/env -S npx tsx`, which resolves tsx against the
  // CURRENT directory: the first `hatchabot ls` run from $HOME on a fresh
  // install stopped to ask "Need to install the following packages: tsx".
  // The wrapper runs the tsx installed beside the CLI instead.
  it('bin points at the wrapper, and the wrapper resolves tsx from the checkout', async () => {
    const pkg = JSON.parse(read('package.json')) as { bin: Record<string, string> };
    expect(pkg.bin.hatchabot).toBe('bin/hatchabot.mjs');
    const wrapper = read('bin/hatchabot.mjs');
    expect(wrapper).toContain("join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs')");
    expect(wrapper.startsWith('#!/usr/bin/env node\n')).toBe(true); // not `env -S npx tsx`
  });
});

describe('dependencies are installed once, by one code path', () => {
  // setup-host.sh ran `npm ci` (which deletes node_modules, and with it the
  // stamp restart.sh writes), so the restart that follows an install
  // reinstalled everything again: "added 154 packages" on a machine that had
  // just installed them. One helper owns the decision now.
  it('no script runs npm ci directly except the helper', () => {
    for (const f of ['scripts/restart.sh', 'scripts/setup-host.sh', 'install.sh']) {
      expect(read(f), `${f} should call scripts/ensure-deps.sh`).not.toMatch(/^\s*npm ci/m);
    }
    expect(read('scripts/ensure-deps.sh')).toMatch(/npm ci/);
  });

  it('both callers use the helper', () => {
    expect(read('scripts/restart.sh')).toContain('./scripts/ensure-deps.sh');
    expect(read('scripts/setup-host.sh')).toContain('./scripts/ensure-deps.sh');
  });
});

describe('operator scripts name what blocks them', () => {
  // Twice in one day a script refused to proceed and did not say which file was
  // at fault: the installer silently left a checkout on an old release, and the
  // deploy guard refused over a stray note saved into the prod directory.
  it('the deploy guard and the installer both print the offending paths', () => {
    const deploy = read('scripts/deploy-release.sh');
    expect(deploy).toContain('status --porcelain | sed');
    expect(deploy).toMatch(/untracked file/i);
    expect(read('install.sh')).toContain('These files differ from the release');
  });
});

describe('a changed app icon actually reaches browsers', () => {
  // Chrome stores favicons separately from the HTTP cache and the service
  // worker, and re-reads one when its URL changes rather than when its bytes
  // do — a renamed install kept the old icon in the tab for days. The ?v= on
  // the link and the SW cache name have to move together.
  it('the icon href carries a version and the SW caches that exact URL', () => {
    const html = readPage('web/index.html');
    const sw = read('web/sw.js');
    const version = /href="\/icons\/icon-192\.png\?v=(\d+)"/.exec(html)?.[1];
    expect(version, 'icon link must carry ?v=').toBeTruthy();
    // The service worker is cache-first on the shell, so it must hold the same
    // URL the page asks for — otherwise it caches a copy nothing requests.
    expect(sw).toContain(`/icons/icon-192.png?v=${version}`);
    expect(sw).toMatch(/hatchabot-shell-v\d+/);
  });
});

describe('action buttons never refuse in silence (UI audit 2026-09-17)', () => {
  // Driving all 283 controls in a headless browser turned up a class, not a
  // one-off: bulk-action buttons that `return` when nothing is selected, with
  // no message. To the person clicking, that is a broken button.
  it('the bulk-action handlers say why they refused', () => {
    const web = readPage('web/index.html');
    const handlers = [
      'faApply', 'moveAgentsApply', 'runMigrate', 'bringInSelected',
      'attachConnection', 'applyModelToSelected',
    ];
    for (const name of handlers) {
      const start = web.search(new RegExp(`(async )?function ${name}\\(`));
      expect(start, `${name} not found`).toBeGreaterThan(0);
      const body = web.slice(start, start + 700);
      // Every early return in the guard block must carry a toast.
      const bareReturns = [...body.matchAll(/if \([^)]*\) \{? ?return;/g)]
        .filter((m) => !/toast|renderV2|\$\(/.test(body.slice(Math.max(0, m.index! - 90), m.index! + 12)));
      expect(bareReturns.map((m) => m[0]), `${name} refuses silently`).toEqual([]);
    }
  });
});

describe('the CLI keeps up with the app', () => {
  // Two ways the command line drifts from the product: a vendor or auth mode
  // the app supports but the docs/CLI never mention, and a saved token used
  // against a server it was never minted for.
  it('documents all three auth modes and all three API vendors', () => {
    const readme = read('README.md');
    expect(readme).toMatch(/`accounts` \(what the installer writes\), `password` \(the fallback when unset\) or `identity`/);
    for (const vendor of ['Anthropic', 'OpenAI', 'Gemini']) {
      expect(readme, `README should name ${vendor} as an API-key vendor`).toContain(vendor);
    }
  });

  it('never sends a saved token to a server it was not minted for', () => {
    const cli = read('src/cli.ts');
    expect(cli).toContain('preferPassword');
    expect(cli).toMatch(/saved access token was minted for/);
  });

  it('surfaces rate-limit state in `hatchabot sources`', () => {
    const cli = read('src/cli.ts');
    expect(cli).toContain("'/v1/ai-profiles/usage'");
    expect(cli).toMatch(/RATE-LIMITED since/);
  });
});

describe('icon palette: agentIcons.ts ↔ the v2 home screen', () => {
  // The page shows a stable colour for an agent with none stored by hashing its
  // name into the same palette the server uses. Two copies of the list, no
  // import edge: if they drift, an icon's colour changes the moment the server
  // stores one.
  it('the page carries the same palette, in the same order', async () => {
    const { ICON_PALETTE } = await import('../src/orchestrator/homeScreen/agentIcons.js');
    const html = readPage('web/index.html');
    const m = html.match(/const V2_PALETTE = \[([^\]]+)\]/);
    expect(m).toBeTruthy();
    const page = [...m![1]!.matchAll(/'(#[0-9a-f]{6})'/gi)].map((x) => x[1]);
    expect(page).toEqual([...ICON_PALETTE]);
  });
});

describe('console session: the page ↔ configWriter agent ids', () => {
  // Every container also holds OpenClaw's unused default agent "main"; the
  // console's bare address opens that one, which looks like total amnesia. The
  // page must open `agent:<slug>:main` — the session Telegram DMs use — which
  // relies on OpenClaw's agent id being the slug, as configWriter adds it.
  it('openGateway opens the agent’s own session, keyed by slug', () => {
    const html = readPage('web/index.html');
    expect(html).toMatch(/\/console-ui\/chat\?session=\$\{session\}/);
    expect(html).toContain('`agent:${slug}:main`');
    expect(read('src/openclaw/configWriter.ts')).toMatch(/'agents',\s*'add'/);
  });
});

describe('every event the code records has plain words', () => {
  // The Setup log and the Checks → Logs view print eventLabel(); an event
  // without one shows its raw name (`migrate.pool_retire_failed`). The
  // 2026-09-25 review found 115 of 163 like that. Walk src for the names.
  it('eventLabels.ts covers each name passed to trace()/log()/recordEvent()', () => {
    const files: string[] = [];
    const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p); } };
    walk('src');
    // `log?.(…)` too: written `\blog\??\(`, it read only `log(` and `log?(`,
    // and 35 names went by unlabelled.
    const re = /(?:trace\([^()]*\)|\blog|recordEvent|\.event|logEvent|emit)(?:\?\.)?\(\s*'([a-z][a-z0-9_]*\.[a-z0-9_.]+)'/g;
    const missing = new Set<string>();
    for (const f of files) for (const m of readFileSync(f, 'utf8').matchAll(re)) if (eventLabel(m[1]!) === m[1]) missing.add(m[1]!);
    expect([...missing].sort()).toEqual([]);
  });
});

describe('the installer and upgrade never close a pipe early', () => {
  // `… | head -1` under `set -o pipefail`: head exits after one line, the
  // writer gets SIGPIPE, the pipeline is 141 and `set -e` kills the script —
  // silently, on a re-run with a few hundred tags (2026-09-25). sed -n 1p reads to the end.
  it('no `| head -N` in any shell script (hbt channels died the same way, 2026-09-25; `head -c` reads the whole small answer and is fine)', () => {
    const files = ['install.sh', ...readdirSync('scripts').filter((f) => f.endsWith('.sh')).map((f) => `scripts/${f}`)];
    for (const f of files) {
      expect(read(f).match(/\|\s*head\s+(-n\s*)?-?\d+\b/g) ?? [], f).toEqual([]);
    }
  });
  // An upgrade brings the release's default runtime image along; before
  // 2026-09-25 a machine kept the image its install had first built.
  it('upgrade fetches the default runtime image when the machine lacks it', () => {
    const src = read('scripts/upgrade.sh');
    expect(src).toContain("sed -n 's/^ARG OPENCLAW_VERSION=//p' docker/Dockerfile.runtime");
    expect(src).toContain('org.agentclaw.openclaw-version');
    expect(src).toContain('./scripts/build-runtime-image.sh || echo');
  });
});

// HB-1973: each script that carries the service's Docker daemon settings
// (drops this shell's, takes .env's) lists them; DOCKER_TLS, which turns TLS
// on, was left out of all but upgrade.sh's, so a TLS daemon .env names was
// asked without it, and this shell's leaked in.
describe('the service\'s Docker daemon settings: every list is upgrade.sh\'s', () => {
  // Any list of them in code: two or more as words side by side in a script
  // (`DOCKER_HOST DOCKER_CONTEXT …`), two or more quoted in a row in TS or JS
  // (`'DOCKER_HOST', 'DOCKER_CONTEXT', …`), and any env_named call that names
  // one (a first install read `env_named DOCKER_HOST` alone; review of HB-1973).
  const NAME = '(?:DOCKER_(?:HOST|CONTEXT|TLS_VERIFY|TLS|CERT_PATH|CONFIG))';
  const words = new RegExp(`(?<![\\w$\\{])${NAME}(?:[ \\t]+${NAME})+(?!\\w)`, 'g');
  const quoted = new RegExp(`(['"\`])${NAME}\\1(?:\\s*,\\s*(['"\`])${NAME}\\2)+`, 'g');
  const lists = (text: string) => text.split('\n').flatMap((line, i) => {
    if (/^\s*(#|\/\/|\*|\/\*)/.test(line)) return [];
    const found = [...(line.match(words) ?? []), ...(line.match(quoted) ?? [])];
    if (/\benv_named\b[^;|&]*\bDOCKER_/.test(line)) found.push(line);
    return found.map((l) => ({ line: i + 1, names: [...new Set(l.match(/DOCKER_[A-Z_]+/g))].sort() }));
  });
  it('finds a list that names only some of them, and an env_named call that reads one alone', () => {
    expect(lists('X="DOCKER_HOST DOCKER_CONTEXT"').map((l) => l.names)).toEqual([['DOCKER_CONTEXT', 'DOCKER_HOST']]);
    expect(lists("const d = ['DOCKER_HOST', 'DOCKER_TLS'];").map((l) => l.names)).toEqual([['DOCKER_HOST', 'DOCKER_TLS']]);
    expect(lists('  cd "$T"; env_named DOCKER_HOST; cd -').map((l) => l.names)).toEqual([['DOCKER_HOST']]);
    expect(lists('if [ -z "${DOCKER_HOST:-}${DOCKER_CONTEXT:-}" ]; then\n# DOCKER_HOST DOCKER_CONTEXT')).toEqual([]);
  });
  it('each list in code (scripts, install.sh, bin/, src/) names the same settings as upgrade.sh\'s DAEMON_SETTINGS', () => {
    const want = /^DAEMON_SETTINGS="([^"]+)"$/m.exec(read('scripts/upgrade.sh'))?.[1]?.split(' ').sort();
    expect(want).toContain('DOCKER_TLS');
    const files = ['install.sh', ...readdirSync('scripts').filter((f) => /\.(sh|mjs|cjs|js|ts)$/.test(f)).map((f) => `scripts/${f}`),
      ...readdirSync('bin').map((f) => `bin/${f}`),
      ...(readdirSync('src', { recursive: true }) as string[]).filter((f) => /\.(ts|mjs|js|cjs)$/.test(f)).map((f) => `src/${f}`)];
    const seen: string[] = [];
    for (const f of files) {
      if (!statSync(f).isFile()) continue;
      for (const l of lists(read(f))) {
        seen.push(f);
        expect(l.names, `${f}:${l.line}`).toEqual(want);
      }
    }
    for (const f of ['scripts/upgrade.sh', 'scripts/setup-host.sh', 'scripts/candidate-gate.sh', 'scripts/migrate-rename-host.sh', 'scripts/with-docker.sh', 'scripts/uninstall.sh', 'src/cli.ts']) {
      expect(seen, f).toContain(f);
    }
  });
});

// HB-1427: a bot hand-over's read after its last unanswered post waits out the
// server's bound on one post (its look at the bot's poll, then its token check
// with Telegram), so the CLI and the web app wait at least that, and the same.
describe('a bot hand-over waits out the server\'s bound on a post', () => {
  it('the CLI\'s wait covers the poll and the token check, and the web app\'s is the same', async () => {
    const { HANDOVER_POST_BOUND_MS } = await import('../src/cli.js');
    const { POLL_STATE_DEADLINE_MS } = await import('../src/orchestrator/transfer/adopt.js');
    const { VERIFY_DEADLINE_MS } = await import('../src/channels/telegramManual.js');
    expect(HANDOVER_POST_BOUND_MS).toBeGreaterThan(POLL_STATE_DEADLINE_MS + VERIFY_DEADLINE_MS);
    const web = /const HANDOVER_POST_BOUND_MS = (\d+);/.exec(readFileSync('web/app/create.js', 'utf8'));
    expect(Number(web?.[1])).toBe(HANDOVER_POST_BOUND_MS);
  });

  it("a source's limit of models is the service's in its routes, and the editor's is the same (HB-1341)", async () => {
    const { SOURCE_MODELS_MAX } = await import('../src/orchestrator/sources/aiSources.js');
    // Every list of models the create and edit routes take is capped by it, not by a number of their own.
    const caps = [...readFileSync('src/api/usage/aiSourceRoutes.ts', 'utf8').matchAll(/models: z\.array\(z\.string\(\)\.min\(1\)\)\.max\(([^)]+)\)/g)].map((m) => m[1]);
    expect(caps.length).toBeGreaterThanOrEqual(5);
    expect(new Set(caps)).toEqual(new Set(['SOURCE_MODELS_MAX']));
    const web = /const MAX_SOURCE_MODELS = (\d+);/.exec(readFileSync('web/app/sources.js', 'utf8'));
    expect(Number(web?.[1])).toBe(SOURCE_MODELS_MAX);
  });
});

describe('a handle as typed: the page\'s copy ↔ the server\'s (HB-1439 review)', () => {
  // The page asks again for a handle the server would refuse (askHandle), and
  // sends it as the server reads it: the two must agree, or the page sends one
  // the server refuses, or asks again for one it would take.
  it('handleTyped reads every handle as handleText does, and HANDLE_MAX is the same', () => {
    const page = read('web/app/panels.js');
    const piece = (re: RegExp) => { const m = re.exec(page); expect(m, String(re)).toBeTruthy(); return m![0]; };
    const web = runInNewContext(`${piece(/^const HANDLE_LINK = .*;$/m)}\n${piece(/^const HANDLE_MAX = .*;$/m)}\n${piece(/^function handleTyped\(v\) \{[\s\S]*?^\}$/m)}\n({ handleTyped, HANDLE_MAX })`, {});
    expect(web.HANDLE_MAX).toBe(HANDLE_MAX);
    for (const v of ['', '  ', '@', '@@', ' @ @Maria_K ', '@ @ @x', '@ @ @', 'https://t.me/@ @x', 'maria_k', 'maria_k/', 't.me/', 'T.ME/Maria_K', 'https://t.me/@', 'https://www.t.me/maria_k/',
      'http://telegram.me/maria_k?start=x', 'telegram.me/@maria_k#top', '@t.me/maria_k', 't.me/t.me/maria_k', 'Maria K', '42', 'maria.t.me/x']) {
      expect(web.handleTyped(v), JSON.stringify(v)).toBe(handleText(v));
    }
  });
});

const src = (p: string) => readFileSync(p, 'utf8');

describe('deploy and upgrade', () => {
  it('deploy-release keeps node_modules.prev until the new release is serving', () => {
    const s = src('scripts/deploy-release.sh');
    const lines = s.split('\n');
    const removals = lines.map((l, i) => (/rm -rf node_modules\.prev/.test(l) && !/restore_deps|\[ -d node_modules \]/.test(l) ? i : -1)).filter((i) => i >= 0);
    const serving = lines.findIndex((l) => /Serving \$WANT/.test(l));
    // A stale leftover is removed before the working one goes aside (and before the
    // `.from` record is written, HB-0266); after that, only on the serving line.
    const aside = lines.findIndex((l) => /mv node_modules node_modules\.prev/.test(l));
    expect(aside).toBeGreaterThan(-1);
    expect(removals.filter((i) => i > aside)).toEqual([serving]);
  });
  it('deploy-release and upgrade.sh take the same mkdir lock (flock and mkdir did not exclude each other)', () => {
    const d = src('scripts/deploy-release.sh'), u = src('scripts/upgrade.sh');
    expect(d).not.toMatch(/^[^#]*\bflock\b/m); // no flock command (a comment may name it)
    // In the user's own state folder since 2026-10-09 (a /tmp name anyone on a shared host could take first).
    const locks = (s: string) => s.match(/LOCKS="\$\{XDG_STATE_HOME:-\$HOME\/\.local\/state\}\/hatchabot"/);
    expect(locks(d)).toBeTruthy(); expect(locks(u)).toBeTruthy();
    const lockOf = (s: string) => s.match(/LOCK(?:_PATH)?="\$LOCKS\/upgrade-\$\(printf %s "\$(\w+)" \| cksum \| cut -d' ' -f1\)\.lock\.d"/);
    expect(lockOf(d)?.[1]).toBe('PWD');
    expect(lockOf(u)?.[1]).toBe('DIR'); // DIR="$PWD" after its cd
    expect(u).toMatch(/DIR="\$PWD"/);
    // And judge a leftover the same way: by its holder, cleared under the same second lock (#226).
    // And tell the disk the same way (HB-0470): a full disk is 5 from either, never the release's.
    // Every helper the two share (eighth review: all of them, the messages
    // too; deploy-release.sh names its tree DIR and its tag TARGET, and REDO
    // what a person runs, so they can be the same text) is one file,
    // scripts/upgrade-helpers.sh, which both read (HB-0636): defined there, and
    // in neither script, so there is no copy to drift.
    const l = src('scripts/upgrade-helpers.sh');
    const names = ['machine_short', 'free_mb', 'disk_words', 'proc_start', 'proc_start_utc', 'started_as', 'lock_left_over', 'checkout_recorded', 'take_lock', 'lock_short', 'lock_in_way',
      'disk_short', 'run_step', 'put_rec', 'said_kind', 'said_path', 'step_tee', 'step_tail', 'new_step_log', 'own_place', 'step_short', 'change_failed',
      'link_end', 'put_line', 'put_dir', 'put_failed', 'deps_holder_gone', 'deps_take', 'deps_lock', 'deps_unlock', 'older_release', 'left_ran', 'unmark_rolled_back', 'kept_tries', 'kept_record',
      // And the ones a run cut off part-way is put back with (HB-1483).
      'git_running_here', 'clear_own_index_lock', 'save_other_edits', 'repair_tree', 'restore_deps', 'repair_failed'];
    const defined = (t: string, name: string) => new RegExp(`^\\s*${name}\\(\\) \\{`, 'm').test(t);
    for (const name of names) {
      expect(defined(l, name), `${name} in upgrade-helpers.sh`).toBe(true);
      for (const [f, t] of [['upgrade.sh', u], ['deploy-release.sh', d]]) expect(defined(t!, name), `${name} is defined in ${f} again`).toBe(false);
    }
    // The rollback's note and .env as the service reads it are scripts/service-env.sh's, which both read
    // with the helpers, and restart.sh too, under an upgrade whose upgrade.sh may be older (HB-0840, HB-1634).
    const svc = src('scripts/service-env.sh');
    for (const name of ['mark_rolled_back', 'rolled_back_note', 'systemd_major', 'env_named', 'service_port']) {
      expect(defined(svc, name), `${name} in service-env.sh`).toBe(true);
      for (const [f, t] of [['upgrade.sh', u], ['deploy-release.sh', d], ['upgrade-helpers.sh', l], ['restart.sh', src('scripts/restart.sh')]]) expect(defined(t!, name), `${name} is defined in ${f} again`).toBe(false);
    }
    // follow-latest.sh reads git's words with a copy of the same disk_words (fifteenth review).
    const disk = (s: string) => { const at = s.indexOf('disk_words() {'); expect(at).toBeGreaterThan(-1); return s.slice(at, s.indexOf('\n}\n', at)); };
    expect(disk(src('scripts/follow-latest.sh'))).toBe(disk(l));
    // The timers tell a record kept for a release put back from one an upgrade cut off left with a copy of kept_record (review of HB-1456).
    const kept = (t: string) => { const at = t.indexOf('kept_record() {'); expect(at).toBeGreaterThan(-1); return t.slice(at, t.indexOf('\n', at)); };
    for (const f of ['scripts/follow-channel.sh', 'scripts/follow-latest.sh']) expect(kept(src(f)), f).toBe(kept(l));
    for (const s of [d, u]) expect(s).toContain('mkdir "$LOCK_PATH.clearing"');
    // The dependencies' lock, ensure-deps.sh's, by the same name and holder line (review of HB-1212).
    const deps = (s: string) => s.match(/^DEPS_LOCK=.*$/m)?.[0];
    expect(deps(d)).toBe(deps(u));
    // Keyed on the physical path, links resolved, in each (HB-1377).
    expect(deps(u)).toBe('DEPS_LOCK="$LOCKS/deps-$(printf %s "$(pwd -P)" | cksum | cut -d\' \' -f1).lock.d"');
    expect(deps(src('scripts/ensure-deps.sh'))).toBe(deps(u));
    // And, through a link, the lock releases before 2.193.0 key on the path as given, in each (review of HB-1377).
    const old = (s: string) => s.match(/^DEPS_LOCK_OLD=.*\n.*$/m)?.[0];
    expect(old(u)).toBe('DEPS_LOCK_OLD="$LOCKS/deps-$(printf %s "$DIR" | cksum | cut -d\' \' -f1).lock.d"\n[ "$DEPS_LOCK_OLD" != "$DEPS_LOCK" ] || DEPS_LOCK_OLD=""');
    expect(old(d)).toBe(old(u));
    expect(old(src('scripts/ensure-deps.sh'))).toBe(old(u)!.replace('"$DIR"', '"$PWD"'));
    // A lock with no holder is a leftover once a minute old, in ensure-deps.sh and the helpers alike (HB-1377).
    const unowned = (t: string) => t.match(/^ {2}if \[ -z "\$owner" \]; then .*"\$1".*$/m)?.[0];
    expect(unowned(l)).toBe('  if [ -z "$owner" ]; then [ -n "$(find "$1" -maxdepth 0 -mmin +1 2>/dev/null)" ]; return; fi');
    expect(unowned(src('scripts/ensure-deps.sh'))).toBe(unowned(l));
    // How long each waits for the lock: the same in all three, half an hour unless a test says (HB-1382).
    const wait = (t: string) => t.match(/^DEPS_WAIT=.*\n(?:.*\n){2}esac$/m)?.[0];
    expect(wait(u)).toBe('DEPS_WAIT="${HATCHABOT_DEPS_WAIT_SECS:-1800}"\ncase "$DEPS_WAIT" in\n  \'\'|*[!0-9]*) DEPS_WAIT=1800 ;;\nesac');
    expect(wait(src('scripts/deploy-release.sh'))).toBe(wait(u));
    expect(wait(src('scripts/ensure-deps.sh'))).toBe(wait(u));
  });
  it('upgrade.sh installs through ensure-deps (it writes the stamp restart.sh checks)', () => {
    expect(src('scripts/upgrade.sh')).toMatch(/INSTALL="\$\{HATCHABOT_INSTALL_CMD:-\.\/scripts\/ensure-deps\.sh --quiet\}"/);
  });
  it('the image build never expands a possibly-empty array bare (bash 3.2 under set -u)', () => {
    const s = src('scripts/build-runtime-image.sh');
    expect(s).not.toMatch(/^\s*"\$\{[A-Z_]+_ARG\[@\]\}"/m);
  });
  it('the unit files quote the install path in ExecStart', () => {
    const install = '/opt/fixture install';
    const launcher = `${install}/scripts/with-docker.sh`;
    for (const [unit, args] of [
      ['hatchabot.service', [launcher, 'node', '--import', './node_modules/tsx/dist/loader.mjs', 'src/index.ts']],
      ['hatchabot-backup.service', [launcher, `${install}/scripts/backup-volumes.sh`]],
    ] as const) {
      const line = src(`deploy/${unit}`).match(/^ExecStart=(.+)$/m)![1]!.replaceAll('__HATCHABOT_DIR__', install);
      // The templates use plain words and whole double-quoted arguments.
      const argv = Array.from(line.matchAll(/"([^"]*)"|(\S+)/g), ([, quoted, bare]) => quoted ?? bare);
      expect(argv, unit).toEqual(args);
    }
  });
  it('the installer reads a Mac install out of its launchd plist too', () => {
    expect(src('install.sh')).toMatch(/Library\/LaunchAgents\/\$p\.plist/);
  });
});
