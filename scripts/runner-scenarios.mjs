#!/usr/bin/env node
/**
 * Real moves between this machine and a runner, end to end, against a live
 * install (not part of `npm test`: it creates agents, copies images and takes
 * many minutes). Each scenario is checked the way a person would notice it:
 * the agent runs, on the OpenClaw it should, and a memory note written before
 * the move is still found by MEANING afterwards (`openclaw memory search` with
 * a query that shares no words with the note, so only embeddings can find
 * it). No AI turns are used.
 *
 *   node scripts/runner-scenarios.mjs --runner "<name or id>" [--keep] [--no-image]
 *                                     [--old-image <an image on the runner older than 2026.8>]
 * *
 * Phase A runs only while the runner's image is older than 2026.8 (the
 * cases a laptop left on an old image meets): a current agent may not move
 * there, and an old agent moves here and is migrated. Then the runner gets
 * this machine's image (Install image), unless --no-image. Phase B: an old
 * agent rebuilt in place on the runner, a current agent moved there and back,
 * each machine's door holding only its own agents' keys, and a plain rebuild
 * that does not re-index.
 *
 * --old-image runs phase A on a runner already on the current image: for
 * those few minutes the runner's default (hatchabot-runtime:latest) points at
 * the old image, and it is pointed back as soon as A1 is done (always: on a
 * failure, Ctrl-C or a kill too; the command to do it by hand is printed
 * first). Running containers are not affected by a tag moving, but a real
 * agent created or rebuilt on that runner meanwhile would get the old image:
 * run it when nobody is doing that. A phase that cannot run prints SKIP, and
 * live.mjs records the run as a skip, not a pass.
 *
 * Install image is checked in every run (design S91 §3.6, HB-2032), on the
 * name Install publishes: this machine's default as the install answers it
 * (GET /v1/runtime/images `default`, what HATCHABOT_IMAGE names), never
 * `hatchabot-runtime:latest` by itself. I0, always, changes no name an agent
 * uses: this machine's image under that name, named by its id under a
 * scratch name (`hatchabot-runtime-check:<uuid>`), is saved and loaded onto
 * the runner as Install copies it, read there and removed from both; the
 * copy must be the image read here, with the same id when both machines have
 * Docker's classic image store (printed, not asserted, when either has the
 * containerd snapshotter). I, Install image through the app, runs when the
 * runner is behind (phase B needs it; that Install changes what its agents
 * are rebuilt onto), and on a current runner only when the runner's image
 * under that very name is this machine's image by id, or the same build by
 * its labels (OpenClaw, extra packages, build inputs, user; on another CPU
 * the published image of that OpenClaw with the same extra packages, run as
 * node), which it says; otherwise it prints Skipped I and installs nothing
 * (never SKIP: live.mjs would record the whole run as a skip, HB-2124).
 * --no-image skips I, not I0. The summary's "Install image check:" line
 * says what was checked, and live.mjs records it in docs/live-test-runs.md
 * (a pass without it is not one). --install-image is accepted and changes
 * nothing (the checks run in every run).
 *
 * It touches only agents it creates ("zz runner test …"), and deletes them at
 * the end unless --keep. Reads HATCHABOT_URL / HATCHABOT_TOKEN from the
 * environment (as `hatchabot` does: ~/.config/hatchabot/env).
 */
import { BASE, requireRoom } from './live-lib.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };

const TOKEN = process.env.HATCHABOT_TOKEN || '';
const PREFIX = 'zz runner test';

// ---- the API -----------------------------------------------------------------
async function api(path, { method = 'GET', body, raw } = {}) {
  const headers = { authorization: `Bearer ${TOKEN}` };
  let payload;
  if (raw) { headers['content-type'] = 'application/octet-stream'; payload = raw; }
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(30 * 60_000) });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { text }; }
  return { status: res.status, json };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/** Until the agent settles in `want` (not busy); FAILED or the deadline throws. */
async function settle(id, want = 'RUNNING', minutes = 20) {
  const deadline = Date.now() + minutes * 60_000;
  let last;
  while (Date.now() < deadline) {
    const r = await api(`/v1/agents/${id}`);
    last = r.json;
    if (last.state === want && !last.busy) return last;
    if (last.state === 'FAILED') throw new Error(`FAILED: ${last.stateReason ?? 'no reason'}`);
    await sleep(5000);
  }
  throw new Error(`still ${last?.state}${last?.busy ? ' (busy)' : ''} after ${minutes} min`);
}

// ---- the machines ------------------------------------------------------------
let hosts = [];
const conn = (hostId) => {
  const h = hosts.find((x) => x.id === hostId);
  return h && h.kind !== 'local' && h.settings?.dockerHost ? ['-H', h.settings.dockerHost] : [];
};
function docker(hostId, argv, timeoutMs = 10 * 60_000) {
  const r = spawnSync('docker', [...conn(hostId), ...argv], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}
function inAgent(agent, argv, timeoutMs) {
  const name = String(agent.runtimeRef || '').replace(/^docker:\/\//, '');
  return docker(agent.hostId, ['exec', name, ...argv], timeoutMs);
}
/** An Install's stage (src/orchestrator/machines/imageInstalls.ts INSTALL_STAGE). */
const STAGE = /-check:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const stagesOn = (hostId) => docker(hostId, ['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']).out.split('\n').map((n) => n.trim()).filter((n) => STAGE.test(n));
/** A machine's image store: the containerd snapshotter, or Docker's classic one. */
const imageStore = (hostId) => (/io\.containerd\.snapshotter/.test(docker(hostId, ['info', '--format', '{{json .DriverStatus}}']).out) ? 'containerd' : 'classic');
/** What Install compares of an image: its id, CPU, OpenClaw, extra packages, build inputs and user. */
function imageFacts(hostId, ref) {
  const r = docker(hostId, ['image', 'inspect', '--format', '{{.Id}}|{{.Os}}/{{.Architecture}}|{{ index .Config.Labels "org.agentclaw.openclaw-version" }}|{{ index .Config.Labels "org.hatchabot.extra-packages" }}|{{ index .Config.Labels "org.hatchabot.build-inputs" }}|{{.Config.User}}', ref]);
  const [id, platform, version, extras, inputs, user] = r.code === 0 ? r.out.trim().split('|') : [];
  return { id, platform, version, extras: extras === '<no value>' ? '' : extras ?? '', inputs: inputs === '<no value>' ? '' : inputs ?? '', user };
}
/**
 * The name Install image publishes: this machine's default, as the install
 * answers it (GET /v1/runtime/images `default`: HATCHABOT_IMAGE, with a tag),
 * read once at the start.
 */
let defaultName;
const short = (id) => String(id ?? '?').replace(/^sha256:/, '').slice(0, 12);
/** The CPU a machine's Docker runs, as Install asks it (dockerImages.ts daemonPlatform). */
function daemonPlatform(hostId) {
  const r = docker(hostId, ['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}']);
  const p = r.out.trim();
  return r.code === 0 && /^[a-z0-9]+\/[a-z0-9]+$/.test(p) ? p : undefined;
}
/**
 * Whether the runner's default is the build Install would put there: on the
 * same CPU, this machine's image (its OpenClaw, extra packages, user and
 * build inputs); on another, the published image of that OpenClaw with the
 * same extra packages, run as node (what Install pulls and builds there).
 */
function sameBuild(here, there, cpu) {
  if (!here.version || !there.platform || there.platform !== cpu) return false;
  if (here.platform !== cpu) return there.version === here.version && there.extras === here.extras && there.user === 'node';
  return ['version', 'extras', 'inputs', 'user'].every((k) => here[k] === there[k]);
}
const described = (img) => (img.id ? `${short(img.id)}: OpenClaw ${img.version || 'unknown'}, extra packages "${img.extras}", ${img.platform}` : 'none');
/** What the run checked of Install image, for the summary and the row live.mjs records in docs/live-test-runs.md. */
const installNotes = [];
/** The scratch name of the copy check, until it is removed on both machines (at its end, or on Ctrl-C). */
let scratch;
function dropScratch() {
  if (!scratch) return;
  for (const hostId of scratch.hosts) docker(hostId, ['rmi', scratch.name]);
  scratch = undefined;
}
const versionOf = (agent) => (/(\d{4}\.\d+\.\d+(?:-\d+)?)/.exec(inAgent(agent, ['openclaw', '--version'], 120_000).out) || [])[1];
const below2026_8 = (v) => { const m = /^(\d+)\.(\d+)/.exec(v || ''); return !!m && (Number(m[1]) < 2026 || (Number(m[1]) === 2026 && Number(m[2]) < 8)); };

// ---- memory notes: written before, found by meaning after ----------------------
// Made-up facts; each query shares no word with its note.
const NOTES = {
  1: { text: 'Marguerite paints watercolours of herons every Sunday morning.', query: 'which bird does the artist depict on weekends' },
  2: { text: 'The allotment shed key hangs behind the blue enamel teapot.', query: 'where is the garden hut opened from' },
  3: { text: 'Our quarterly bonfire night moved from November to late March.', query: 'when is the fire celebration held now' },
};
async function writeNote(agent, n) {
  const dir = `.openclaw/agents/${agent.slug}/agent/memory`;
  inAgent(agent, ['mkdir', '-p', `/home/node/${dir}`], 60_000); // a new agent has no memory/ folder yet
  const r = await api(`/v1/agents/${agent.id}/fs/file?path=${encodeURIComponent(dir)}&name=zz-test-note-${n}.md&overwrite=1`, { method: 'PUT', raw: Buffer.from(`# Test note\n\n${NOTES[n].text}\n`) });
  if (r.status !== 200) throw new Error(`note upload: ${r.status} ${JSON.stringify(r.json)}`);
}
/** The note is found by a query with none of its words, and the engine says ready. */
function recalls(agent, n) {
  inAgent(agent, ['openclaw', 'memory', 'index', '--agent', agent.slug], 10 * 60_000);
  const s = inAgent(agent, ['openclaw', 'memory', 'search', '--agent', agent.slug, '--json', '--max-results', '5', '--query', NOTES[n].query], 180_000);
  const found = s.out.includes(`zz-test-note-${n}`);
  const st = inAgent(agent, ['openclaw', 'memory', 'status', '--deep', '--agent', agent.slug], 180_000);
  const ready = /embeddings:\s*ready/i.test(st.out);
  return { ok: found && ready, found, ready, detail: found && ready ? '' : `${s.out.slice(-300)} | ${st.out.slice(-300)}` };
}
const keysOn = (hostId) => {
  if (!conn(hostId).length) {
    try { return Object.values(JSON.parse(readFileSync(join(homedir(), 'hatchabot-data', 'embed', 'keys.json'), 'utf8'))); } catch { return []; }
  }
  const vol = docker(hostId, ['volume', 'ls', '--format', '{{.Name}}']).out.split('\n').find((v) => v.endsWith('-embed-keys'));
  if (!vol) return [];
  const r = docker(hostId, ['run', '--rm', '--network', 'none', '--user', '0', '-v', `${vol}:/v:ro`, '--entrypoint', 'cat', 'hatchabot-runtime:latest', '/v/keys.json']);
  try { return Object.values(JSON.parse(r.out)); } catch { return []; }
};

// ---- results -------------------------------------------------------------------
const results = [];
const skippedPhases = [];
function skipPhase(phase, reason) {
  skippedPhases.push(phase);
  log(`SKIP phase ${phase}: ${reason}`);
}

async function scenario(name, fn) {
  log(`▶ ${name}`);
  const t0 = Date.now();
  try {
    const checks = await fn();
    const bad = checks.filter(([, ok]) => !ok);
    results.push({ name, ok: !bad.length, secs: Math.round((Date.now() - t0) / 1000), checks });
    for (const [what, ok, detail] of checks) log(`   ${ok ? '✓' : '✗'} ${what}${!ok && detail ? ` — ${String(detail).slice(0, 400)}` : ''}`);
  } catch (err) {
    results.push({ name, ok: false, secs: Math.round((Date.now() - t0) / 1000), checks: [[String(err.message || err), false]] });
    log(`   ✗ ${err.message || err}`);
  }
}

async function create(name, hostId) {
  const profiles = (await api('/v1/ai-profiles')).json;
  const profile = profiles.find((p) => p.defaultSource) ?? profiles[0];
  const r = await api('/v1/agents', { method: 'POST', body: { name, aiProfileId: profile.id, hostId, telegram: false } });
  if (r.status >= 300) throw new Error(`create ${name}: ${r.status} ${JSON.stringify(r.json)}`);
  made.push(r.json.id);
  return settle(r.json.id, 'RUNNING', 25);
}
/**
 * A move answers 202 { operation } and goes on on the server (v2.156.0): follow
 * it to its end. 200 when it moved; the operation's outcome otherwise. A
 * refusal (409, 400) is still the answer itself.
 */
const move = async (id, hostId) => {
  const r = await api(`/v1/agents/${id}/move-host`, { method: 'POST', body: { hostId } });
  if (r.status !== 202 || !r.json.operation?.id) return r;
  let op = r.json.operation;
  for (let i = 0; i < 360 && ['queued', 'running', 'interrupted'].includes(op.status); i++) {
    await sleep(5000);
    op = (await api(`/v1/operations/${op.id}`)).json;
  }
  return { status: op.status === 'succeeded' ? 200 : 500, json: { ...op, error: op.status === 'succeeded' ? undefined : `${op.status}: ${op.outcome ?? ''}` } };
};
const rebuild = (id) => api(`/v1/agents/${id}/rebuild`, { method: 'POST', body: {} });
const eventsOf = async (id) => (await api(`/v1/agents/${id}/events?limit=200`)).json;

// ---- the run -------------------------------------------------------------------
const made = [];
/** The runner's default image to point back at, while --old-image borrows the tag. */
let restoreLatest;
function pointBack() {
  if (!restoreLatest) return;
  const r = docker(restoreLatest.hostId, ['tag', restoreLatest.id, 'hatchabot-runtime:latest']);
  log(`${r.code === 0 ? '' : '✗ '}the runner's default image pointed back at ${restoreLatest.id.slice(7, 19)}${r.code === 0 ? '' : `: ${r.out.slice(-200)}`}`);
  if (r.code === 0) restoreLatest = undefined;
}
// Ctrl-C, a closed terminal or a kill skipped the `finally` below and left
// the runner's default on the old image: any real agent created or rebuilt
// there after that got 2026.7 (review, 2026-10-09). The tag is pointed back
// before the run stops. (A per-agent pin can't stand in for the moved tag:
// phase A checks what the runner's DEFAULT does — a current agent may not
// move onto it, and a new agent there gets it.)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    log(`${sig}: stopping`);
    pointBack();
    dropScratch();
    if (made.length) log(`test agents left behind (delete them before the next run): ${made.map((id) => id.slice(0, 8)).join(', ')}`);
    process.exit(130);
  });
}
/**
 * `docker save <name> | gzip | docker <conn> load`, as Install copies
 * (src/providers/imageCopy.ts), in this process (no shell): whether both
 * exited 0, and the last of what they said.
 */
function copyByPipe(name, connArgs, timeoutMs = 3 * 3600_000) {
  return new Promise((resolve) => {
    let said = '';
    const note = (c) => { said = (said + String(c)).slice(-2000); };
    const save = spawn('docker', ['save', name], { stdio: ['ignore', 'pipe', 'pipe'] });
    const load = spawn('docker', [...connArgs, 'load'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const gzip = createGzip({ level: 1 });
    for (const out of [save.stderr, load.stdout, load.stderr]) out.on('data', note);
    for (const pipe of [gzip, load.stdin]) pipe.on('error', (e) => note(` ${e.message}`));
    save.stdout.pipe(gzip).pipe(load.stdin);
    const codes = {};
    const timer = setTimeout(() => { note(' stopped: too slow'); save.kill(); load.kill(); }, timeoutMs);
    const ended = (who) => (code) => {
      if (who in codes) return;
      codes[who] = code ?? -1;
      if ('save' in codes && 'load' in codes) { clearTimeout(timer); resolve({ ok: codes.save === 0 && codes.load === 0, said }); }
    };
    save.on('error', (e) => { note(` ${e.message}`); ended('save')(-1); gzip.end(); });
    load.on('error', (e) => { note(` ${e.message}`); ended('load')(-1); });
    save.on('close', ended('save'));
    load.on('close', ended('load'));
  });
}

/**
 * I0: this machine's image under the name Install publishes (`name`), named by its id under a scratch name
 * (`hatchabot-runtime-check:<uuid>`, a stage's shape), saved and loaded onto
 * the runner as Install copies it (docker save | gzip | docker -H … load),
 * read there, then removed from both. No name an agent uses is written. The
 * copy must be the image read here; between two classic image stores it
 * keeps its id (asserted); a containerd store on either side may give it an
 * id of its own (printed, not asserted). Each side's store is recorded.
 */
async function scratchCopy(local, runner, name = defaultName) {
  await scenario(`I0 a copy of this machine's image to ${runner.name} under a scratch name, by its id (no name an agent uses changes)`, async () => {
    const here = imageFacts(local.id, name);
    if (!here.id) return [[`this machine has no ${name}`, false]];
    const stores = { here: imageStore(local.id), there: imageStore(runner.id) };
    const cpu = daemonPlatform(runner.id);
    if (!cpu) return [[`${runner.name}'s Docker did not say which CPU it runs (docker version)`, false]];
    if (cpu !== here.platform) {
      installNotes.push(`copy check not run: the image is ${here.platform}, the runner ${cpu}`);
      return [[`nothing to copy: this machine's image is built for ${here.platform} and ${runner.name} runs ${cpu}, so Install pulls the published image there (checked in I when it runs)`, true]];
    }
    const scratchName = `hatchabot-runtime-check:${randomUUID()}`;
    scratch = { name: scratchName, hosts: [local.id, runner.id] };
    const checks = [];
    try {
      const tagged = docker(local.id, ['tag', here.id, scratchName]);
      if (tagged.code !== 0) return [[`naming the image ${scratchName} here: ${tagged.out.slice(-200)}`, false]];
      const t0 = Date.now();
      const copied = await copyByPipe(scratchName, conn(runner.id));
      const there = imageFacts(runner.id, scratchName);
      const classic = stores.here === 'classic' && stores.there === 'classic';
      const sameId = !!there.id && there.id === here.id;
      installNotes.push(`copy check from a ${stores.here} store to a ${stores.there} store, ids ${sameId ? 'the same' : 'not the same'}${classic ? ' (asserted)' : ' (not asserted)'}`);
      checks.push(
        [`${name} copied in ${Math.round((Date.now() - t0) / 60_000)} min`, copied.ok && !!there.id, copied.said.slice(-300)],
        [`the copy is the image read here: OpenClaw ${there.version}, extra packages "${there.extras}", user ${there.user}, built from the same inputs, for ${there.platform}`,
          !!there.id && sameBuild(here, there, cpu), JSON.stringify({ here, there })],
        classic
          ? [`the same image id on both (two classic stores): ${short(here.id)}`, sameId, `this machine ${here.id}, ${runner.name} ${there.id ?? 'none'}`]
          : [`image ids ${sameId ? 'the same' : 'not the same'}: ${short(here.id)} here, ${short(there.id)} on ${runner.name} (this machine ${stores.here}, ${runner.name} ${stores.there}: a containerd store may give a copy its own id, so not asserted)`, true],
      );
    } finally { dropScratch(); }
    const left = [local, runner].filter((h) => stagesOn(h.id).includes(scratchName)).map((h) => h.name);
    checks.push(['the scratch name is gone from both machines', !left.length, `${scratchName} on ${left.join(', ')}`]);
    return checks;
  });
}

/**
 * I: Install image through the app, followed to its end (`why`: the runner
 * behind, or how its image under `name` was this machine's already); the
 * runner's `name` must then be the image read here (`here`), built for the CPU the
 * runner's Docker runs, with no stage left on either machine. Between two
 * classic stores a copy keeps its id (asserted); a pull, or a containerd
 * store, does not (printed).
 */
async function installImage(local, runner, here, why, name = defaultName) {
  await scenario(`I  ${runner.name} gets this machine's image (Install image)`, async () => {
    const stagedBefore = { here: stagesOn(local.id), there: stagesOn(runner.id) };
    // The copy runs on the server; it is followed, not waited on (a request held
    // open for many minutes is dropped while the copy goes on).
    const r = await api(`/v1/hosts/${runner.id}/install-image`, { method: 'POST', body: {} });
    if (r.status !== 202) return [[`install: ${r.status} ${r.json.error ?? ''}`, false]];
    let j = r.json, lastLog = 0;
    while (!j.done) {
      await sleep(10_000);
      j = (await api(`/v1/hosts/${runner.id}/install-image`)).json;
      if (Date.now() - lastLog > 60_000) { lastLog = Date.now(); log(`   copying… ${(j.bytes / 1e9).toFixed(2)}${j.total ? ` of ${(j.total / 1e9).toFixed(2)}` : ''} GB`); }
    }
    const mins = Math.round((Date.parse(j.finishedAt) - Date.parse(j.startedAt)) / 60_000);
    const p = (await api(`/v1/hosts/${runner.id}/ping`)).json;
    // By the image's id (HB-2032): the runner's default is the image read here, and no stage is left.
    const there = imageFacts(runner.id, name);
    const cpu = daemonPlatform(runner.id);
    const left = { here: stagesOn(local.id).filter((n) => !stagedBefore.here.includes(n)), there: stagesOn(runner.id).filter((n) => !stagedBefore.there.includes(n)) };
    const stores = { here: imageStore(local.id), there: imageStore(runner.id) };
    const sameId = !!here.id && here.id === there.id;
    const asserted = !j.pulled && stores.here === 'classic' && stores.there === 'classic';
    installNotes.push(`Install image of ${name} (${why}) ${j.ok ? (j.pulled ? 'pulled there' : 'copied') : 'failed'} from a ${stores.here} store to a ${stores.there} store, ids ${sameId ? 'the same' : 'not the same'}${asserted ? ' (asserted)' : ' (not asserted)'}`);
    const same = (k) => here[k] === there[k];
    return [
      [`copied in ${mins} min${j.ok ? '' : `: ${j.error}`}`, !!j.ok],
      [`runner now on ${p.imageVersion}`, p.imageVersion === p.currentVersion],
      [`${runner.name}'s ${name} is the image read here: OpenClaw ${there.version}, extra packages "${there.extras}", user ${there.user}${j.pulled ? ' (the published image, pulled)' : ', built from the same inputs'}`,
        !!here.version && same('version') && same('extras') && (j.pulled ? there.user === 'node' : same('user') && same('inputs')),
        JSON.stringify({ here, there })],
      // Pulled or copied, the image must be built for the CPU the runner's Docker runs.
      [`${runner.name}'s ${name} is built for ${there.platform ?? 'a CPU docker did not say'}, and its Docker runs ${cpu ?? 'a CPU docker did not say'}`, !!there.platform && there.platform === cpu],
      ['no stage left on this machine', !left.here.length, left.here.join(', ')],
      [`no stage left on ${runner.name}`, !left.there.length, left.there.join(', ')],
      asserted
        ? [`the same image id on both (a copy between two classic stores): ${short(here.id)}`, sameId, `this machine ${here.id}, ${runner.name} ${there.id ?? 'none'}`]
        : [`image ids ${sameId ? 'the same' : 'not the same'}: ${short(here.id)} here, ${short(there.id)} on ${runner.name} (${j.pulled ? 'pulled there' : `this machine ${stores.here}, ${runner.name} ${stores.there}`}: not asserted)`, true],
    ];
  });
}

async function main() {
  if (!TOKEN) throw new Error('No HATCHABOT_TOKEN (see ~/.config/hatchabot/env).');
  hosts = (await api('/v1/hosts')).json;
  // The name Install publishes, as the install answers it: never this machine's settings file.
  defaultName = (await api('/v1/runtime/images')).json?.default;
  if (typeof defaultName !== 'string' || !defaultName) throw new Error('The install did not say its default image name (GET /v1/runtime/images).');
  const local = hosts.find((h) => h.kind === 'local');
  const want = opt('runner');
  const runner = hosts.find((h) => h.kind !== 'local' && (h.id === want || h.name === want)) ?? (want ? undefined : hosts.find((h) => h.kind !== 'local'));
  if (!local || !runner) throw new Error(`No runner ${want ?? ''} (hosts: ${hosts.map((h) => h.name).join(', ')})`);
  const existing = (await api('/v1/agents')).json.filter((a) => a.name?.startsWith(PREFIX));
  if (existing.length) throw new Error(`An existing agent uses this scenario’s name prefix: ${existing.map((a) => a.name).join(', ')}. Check its identity before running this scenario.`);
  // Phase A makes 3 agents at once: say so before making any, not half-way
  // through (its later checks then failed for that reason only, 2026-10-09).
  await requireRoom(3);
  let ping = (await api(`/v1/hosts/${runner.id}/ping`)).json;
  if (!ping.reachable) throw new Error(`${runner.name} is not answering: ${ping.error ?? ''}`);
  const old = opt('old-image');
  const borrowing = !!old && !(ping.hasImage && below2026_8(ping.imageVersion));
  if (borrowing) {
    const cur = docker(runner.id, ['image', 'inspect', 'hatchabot-runtime:latest', '--format', '{{.Id}}']);
    const oldId = docker(runner.id, ['image', 'inspect', old, '--format', '{{.Id}}']);
    if (cur.code !== 0 || oldId.code !== 0) throw new Error(`--old-image: ${cur.code ? 'the runner has no default image' : `the runner has no ${old}`}`);
    restoreLatest = { hostId: runner.id, id: cur.out.trim() };
    docker(runner.id, ['tag', old, 'hatchabot-runtime:latest']);
    log(`for phase A, ${runner.name}'s default image points at ${old} (it will be pointed back after A1; ` +
      `if this run is killed outright: docker ${conn(runner.id).join(' ')} tag ${restoreLatest.id} hatchabot-runtime:latest)`);
    ping = (await api(`/v1/hosts/${runner.id}/ping`)).json;
  }
  log(`${runner.name}: ${ping.hasImage ? `OpenClaw ${ping.imageVersion} (this machine: ${ping.currentVersion})` : 'no runtime image (hatchabot-runtime:latest)'}`);

  const T = {};
  // ---- Phase A: the runner on an image older than 2026.8 ----------------------
  if (ping.hasImage && below2026_8(ping.imageVersion)) {
    await scenario('A0 set up: two agents on the runner\'s old image, one here', async () => {
      T.old1 = await create(`${PREFIX} old one`, runner.id);
      T.old2 = await create(`${PREFIX} old two`, runner.id);
      T.cur = await create(`${PREFIX} current`, local.id);
      await writeNote(T.old1, 1); await writeNote(T.old2, 2); await writeNote(T.cur, 3);
      const r1 = recalls(T.old1, 1), r3 = recalls(T.cur, 3);
      return [
        [`old one runs ${versionOf(T.old1)} on ${runner.name}`, below2026_8(versionOf(T.old1))],
        ['old one recalls its note (its own engine)', r1.ok, r1.detail],
        [`current runs ${versionOf(T.cur)} here`, !below2026_8(versionOf(T.cur))],
        ['current recalls its note (this machine\'s service)', r3.ok, r3.detail],
      ];
    });
    await scenario('A1 a current agent may not move onto the old image (it could not read its data)', async () => {
      const r = await move(T.cur.id, runner.id);
      const after = await settle(T.cur.id, 'RUNNING', 5);
      return [
        [`refused: ${r.status} ${r.json.error ?? ''}`, r.status === 409 && /cannot read its data/.test(r.json.error ?? '')],
        ['still here, running', after.hostId === local.id],
      ];
    });
    // Nothing after A1 needs the runner's default on the old image: the
    // shorter it is borrowed, the fewer real agents can meet it.
    pointBack();
    await scenario('A2 an old agent moves here: migrated to this machine\'s OpenClaw, memory kept and searchable', async () => {
      const r = await move(T.old1.id, local.id);
      if (r.status !== 200) return [[`move: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`, false]];
      T.old1 = await settle(T.old1.id, 'RUNNING', 30);
      const v = versionOf(T.old1), rc = recalls(T.old1, 1);
      return [
        ['now here', T.old1.hostId === local.id],
        [`runs ${v}`, v === ping.currentVersion],
        ['recalls the note written on the runner', rc.ok, rc.detail],
        ['this machine\'s door holds its key', keysOn(local.id).includes(T.old1.id)],
      ];
    });
  } else {
    skipPhase('A', `${runner.name} is not on an image older than 2026.8 (give --old-image <a pre-2026.8 image on it>)`);
  }

  // ---- the runner gets this machine's image -----------------------------------
  if (borrowing) pointBack();
  const behind = !ping.hasImage || ping.imageVersion !== ping.currentVersion;
  // The copy by the image's id under a name of its own, by hand, on real
  // Docker (design S91 §3.6, HB-2032), in every run: it changes no name an agent uses.
  await scratchCopy(local, runner);
  const hereImg = imageFacts(local.id, defaultName);
  if (flag('no-image')) installNotes.push('Install image not run (--no-image)');
  else if (!borrowing && behind) {
    // The runner is behind: phase B needs this machine's image there.
    await installImage(local, runner, hereImg, 'the runner behind');
  } else if (defaultName.includes('@')) {
    installNotes.push('Install image not run: the default is named by its digest');
    log(`Skipped I: this machine's default is named by its digest (${defaultName}), which Install image refuses (a runner pulls it from its registry). Nothing was installed.`);
  } else {
    // Installed only when the runner's image under the name Install publishes
    // is this machine's already, by id or as the same build by its labels:
    // the publication then changes nothing that agents there which follow
    // the default are rebuilt onto (review of HB-2032).
    const runnerImg = imageFacts(runner.id, defaultName);
    const how = runnerImg.id && runnerImg.id === hereImg.id ? 'the same image, by id'
      : sameBuild(hereImg, runnerImg, daemonPlatform(runner.id)) ? 'the same build, by its labels' : undefined;
    if (how) {
      log(`   ${runner.name}'s ${defaultName} is this machine's image (${how}): Install image changes nothing its agents are rebuilt onto`);
      await installImage(local, runner, hereImg, how);
    } else {
      installNotes.push(`Install image not run: the runner's ${defaultName} is another build`);
      log(`Skipped I: ${runner.name}'s ${defaultName} (${described(runnerImg)}) is not this machine's image (${described(hereImg)}), by id or as the same build by its labels, and installing it would change what the agents there that follow their default are rebuilt onto. ` +
        'Nothing was installed. The copy check (I0) changed no name; check Install itself once the two match, or Install image from the app when that change is wanted.');
    }
  }

  // ---- Phase B: the runner on the current image -------------------------------
  const now = (await api(`/v1/hosts/${runner.id}/ping`)).json;
  if (!now.hasImage || now.imageVersion !== now.currentVersion) {
    skipPhase('B', `${runner.name} is on ${now.imageVersion ?? 'no image'}, this machine on ${now.currentVersion}${flag('no-image') ? ' (--no-image)' : ''}`);
    return;
  }
  if (T.old2) {
    await scenario('B1 an old agent rebuilt in place on the runner (the path a runner agent takes to the new OpenClaw)', async () => {
      const r = await rebuild(T.old2.id);
      if (r.status >= 300) return [[`rebuild: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`, false]];
      await sleep(5000);
      T.old2 = await settle(T.old2.id, 'RUNNING', 30);
      const v = versionOf(T.old2), rc = recalls(T.old2, 2);
      const svc = (await api(`/v1/embedder?host=${runner.id}`)).json;
      return [
        [`runs ${v}`, !below2026_8(v)],
        [`the runner's memory search is ${svc.enabled ? 'on' : 'off'}, engine ${svc.embedder}, door ${svc.door}`, svc.enabled && svc.embedder === 'running' && svc.door === 'running'],
        ['recalls its note through the runner\'s own service', rc.ok, rc.detail],
        ['the runner\'s door holds its key', keysOn(runner.id).includes(T.old2.id)],
        ['this machine\'s door does not', !keysOn(local.id).includes(T.old2.id)],
      ];
    });
  }
  if (!T.cur) { T.cur = await create(`${PREFIX} current`, local.id); await writeNote(T.cur, 3); }
  const reindexes = async (id) => JSON.stringify(await eventsOf(id)).split('"memory.reindex"').length - 1;
  await scenario('B2 a current agent moves to the runner: built on the runner\'s service, re-indexed there', async () => {
    const before = await reindexes(T.cur.id);
    const r = await move(T.cur.id, runner.id);
    if (r.status !== 200) return [[`move: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`, false]];
    T.cur = await settle(T.cur.id, 'RUNNING', 30);
    const rc = recalls(T.cur, 3);
    const reindexed = (await reindexes(T.cur.id)) > before;
    return [
      ['now on the runner', T.cur.hostId === runner.id],
      ['recalls its note there', rc.ok, rc.detail],
      ['re-indexed on the move', reindexed],
      ['the runner\'s door holds its key', keysOn(runner.id).includes(T.cur.id)],
      ['this machine\'s door forgot it', !keysOn(local.id).includes(T.cur.id)],
    ];
  });
  await scenario('B3 and back here: this machine\'s service again, the runner forgets it', async () => {
    const r = await move(T.cur.id, local.id);
    if (r.status !== 200) return [[`move: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`, false]];
    T.cur = await settle(T.cur.id, 'RUNNING', 30);
    const rc = recalls(T.cur, 3);
    return [
      ['back here', T.cur.hostId === local.id],
      ['recalls its note', rc.ok, rc.detail],
      ['this machine\'s door holds its key', keysOn(local.id).includes(T.cur.id)],
      ['the runner\'s door forgot it', !keysOn(runner.id).includes(T.cur.id)],
    ];
  });
  if (T.old2) {
    await scenario('B4 a plain rebuild on the runner keeps its index (no re-index)', async () => {
      const before = await reindexes(T.old2.id);
      const r = await rebuild(T.old2.id);
      if (r.status >= 300) return [[`rebuild: ${r.status}`, false]];
      await sleep(5000);
      T.old2 = await settle(T.old2.id, 'RUNNING', 20);
      const after = await reindexes(T.old2.id);
      const rc = recalls(T.old2, 2);
      return [['no re-index', after === before], ['still recalls its note', rc.ok, rc.detail]];
    });
  }
  const dry = spawnSync('hbt', ['rebuild', '--outdated', '--dry-run'], { encoding: 'utf8' });
  log(`outdated agents now: ${(dry.stdout || dry.stderr).trim().split('\n').join(' | ')}`);
}

main()
  .catch((err) => { results.push({ name: 'run', ok: false, checks: [[String(err.message || err), false]] }); log(`✗ ${err.message || err}`); })
  .finally(async () => {
    pointBack();
    if (!flag('keep')) {
      for (const id of made) {
        const r = await api(`/v1/agents/${id}`, { method: 'DELETE' }).catch((e) => ({ status: String(e) }));
        log(`cleanup: deleted ${id.slice(0, 8)} (${r.status})`);
      }
    }
    console.log('\nSummary');
    for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.secs !== undefined ? `  (${r.secs}s)` : ''}`);
    // The ledger reads the output tail. A long later phase can displace the original SKIP.
    for (const phase of skippedPhases) console.log(`  SKIP  phase ${phase}`);
    // What Install image was checked on, for the row live.mjs records.
    if (installNotes.length) console.log(`Install image check: ${installNotes.join('; ')}`);
    // Nothing ran is not a pass: [].every() is true, and a run that skipped
    // both phases was recorded as one (review, 2026-10-09).
    // The copy check (I0) runs in every run: a run of it alone tested neither phase.
    const phaseRan = results.some((r) => /^[AB]\d /.test(r.name));
    if (!phaseRan) console.log('  FAIL  nothing was tested (both phases skipped)');
    const passed = phaseRan && results.every((r) => r.ok);
    if (passed && !skippedPhases.length) console.log('Runner phases A and B passed');
    process.exitCode = passed ? 0 : 1;
  });
