import { expect, it, describe, onTestFinished, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { batchConfigCommands, seedInvocation, switchableModelCommands } from '../src/openclaw/configWriter.js';
import { renderSeedScript } from '../src/openclaw/seedScript.js';
import { matchingShellOperations } from '../src/providers/mockShellOperations.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { cronStoreReadShell } from '../src/orchestrator/schedules/crons.js';
import { recentReadShell } from '../src/orchestrator/conversation/recent.js';
import { imageAvailabilityShell } from '../src/orchestrator/skills/imageGenerationStatus.js';
import { historyScript, turnScript, WEB_CHAT_SCOPES } from '../src/orchestrator/conversation/webChat.js';
import { writeFileInAgent, workspacePath } from '../src/orchestrator/files/snapshots.js';
import { installRelease } from '../src/orchestrator/apps/apps.js';
import { statShell, duShell } from '../src/orchestrator/files/agentFiles.js';
import { skillFileScript } from '../src/orchestrator/skills/skillFiles.js';
import { testGmail } from '../src/orchestrator/google/googleConnections.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { ProviderError, VolumeGoneError, type RuntimeProvider, type ProvisionSpec } from '../src/providers/provider.js';
import { writeDockerStandIn } from './helpers/dockerStandIn.js';
import { pathEntry, scriptEnv } from './helpers/scriptEnv.js';

const spec: ProvisionSpec = {
  renderSeedScript,
  agentId: 'a0000001', slug: 'kitchen',
  workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {},
};

// A real home-layout archive. Let tar read the exported member by name so
// compression metadata and entry order can change across an import/export.
const note = './.openclaw/note.txt';
function archive(contents: string): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'hb-note-'));
  try {
    mkdirSync(join(dir, '.openclaw'));
    writeFileSync(join(dir, note), contents);
    return execFileSync('tar', ['cz', '-C', dir, '.'], { env: scriptEnv(dir, '/usr/bin:/bin') });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readArchive(data: Buffer, args: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'hb-archive-'));
  try {
    return execFileSync('tar', args, { cwd: dir, input: data, encoding: 'utf8', env: scriptEnv(dir, '/usr/bin:/bin') });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function exportedNote(data: Buffer): string { return readArchive(data, ['-xzOf', '-', note]); }

const shellFailure = 'exit 23';
const stdinBody = "printf 'stdin arrived'";

interface Fixture {
  provider: RuntimeProvider;
  setAwake(awake: boolean): void;
  loseVolume(ref: string): void;
  /**
   * A container named `name` with this runtime's volume mounted: one of this
   * install's labelled one-shots, or not Hatchabot's (a copy made by hand);
   * running and read-write unless `how` says otherwise.
   */
  mountOn(ref: string, name: string, oneShot?: boolean, how?: { state?: string; readOnly?: boolean }): void;
}

function docker() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-contract-'));
  const volumes = join(dir, 'volumes');
  mkdirSync(volumes);
  const callerEnv = process.env;
  process.env = scriptEnv(dir, pathEntry(dir) + ':/usr/bin:/bin');
  onTestFinished(() => { process.env = callerEnv; rmSync(dir, { recursive: true, force: true }); });
  // As in localDockerProvider.test.ts's importer, run the adapter's restore
  // script against a real directory. Translate its container paths into this
  // fixture and leave ownership with the user who created the temporary files.
  const bin = writeDockerStandIn(dir, {
    // The persistent agent containers have no one-shot label. This fixture
    // runs its one-shots to completion before it asks for a listing.
    ps: `case " $* " in *" --filter label=hatchabot.oneshot="*) exit 0 ;; esac`,
    commands: `
V="${volumes}"
[ -z "\${CONTRACT_CALLER_VALUE:-}" ] || { echo "caller environment reached Docker" >&2; exit 1; }
last="\${!#}"
missing() { echo "No such $1: $2" >&2; exit 1; }
[ ! -f "$V/offline" ] || { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }
case "$1" in
  run)
    case " $* " in
      *" -i "*":/vol alpine sh -c "*)
        mkdir -p "$V/$vol" || exit 1
        cd "$HOME" || exit 1
        body=\${last//\\/tmp\\/s./.\\/s.}
        body=\${body//\\/vol/.\\/volumes\\/$vol}
        body=\${body/chown -R 1000:1000/true}
        exec sh -c "$body" ;;
      *":/vol:ro alpine "*)
        while [ "$1" != alpine ]; do shift; done
        shift
        [ "$1" = tar ] || exit 1
        args=()
        for arg in "$@"; do
          [ "$arg" != /vol ] || arg="$V/$vol"
          args+=("$arg")
        done
        exec "\${args[@]}" ;;
    esac ;;
  create)
    [ ! -f "$C/$name" ] || { echo 'container name already in use' >&2; exit 1; }
    printf 'created|%s|true\\n' "$vol" > "$C/$name"; exit 0 ;;
  start|stop)
    [ -f "$C/$last" ] || missing container "$last"
    phase=running; [ "$1" = stop ] && phase=exited
    echo "$phase|$(field 2 "$C/$last")|true" > "$C/$last"; exit 0 ;;
  inspect)
    [ "$2" = -f ] && [ -f "$C/$last" ] || missing container "$last"
    echo "$(field 1 "$C/$last") ||"; exit 0 ;;
  exec)
    shift
    stdin=false
    if [ "$1" = -i ]; then stdin=true; shift; fi
    [ -f "$C/$1" ] || missing container "$1"
    [ "$(field 1 "$C/$1")" = running ] || { echo 'container is not running' >&2; exit 1; }
    shift
    if [ "$stdin" = true ] && [ "$*" = 'bash -s' ]; then exec bash -s; fi
    case "$*" in
      'openclaw health') exit 0 ;;
      'openclaw cron list') [ "$#" = 3 ] && [ "$2" = cron ] || exit 1; echo '{"jobs":[]}'; exit 0 ;;
      'bash -c true'|'bash -c exit 23') exec "$@" ;;
    esac
    echo 'unknown command' >&2; exit 1 ;;
  rm) [ -f "$C/$last" ] || missing container "$last" ;;
  volume)
    case "$2" in
      create) mkdir -p "$V/$last" ;;
      inspect) [ -d "$V/$last" ] || missing volume "$last" ;;
      rm) [ -d "$V/$last" ] || missing volume "$last"; rm -rf -- "$V/$last" ;;
      ls) for d in "$V"/*/; do [ -d "$d" ] && basename "$d"; done ;;
    esac
    exit 0 ;;
esac`,
  });
  const volumeDir = (ref: string) => join(volumes, ref.slice('docker://'.length) + '-vol');
  return {
    provider: new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest' }),
    restoredNote: (ref: string) => readFileSync(join(volumeDir(ref), note), 'utf8'),
    loseVolume: (ref: string) => rmSync(volumeDir(ref), { recursive: true }),
    setAwake: (awake: boolean) => awake ? rmSync(join(volumes, 'offline'), { force: true }) : writeFileSync(join(volumes, 'offline'), ''),
    mountOn: (ref: string, name: string, oneShot = false, how: { state?: string; readOnly?: boolean } = {}) =>
      writeFileSync(join(dir, 'containers', name), `${how.state ?? 'running'}|${ref.slice('docker://'.length)}-vol|${how.readOnly ? 'false' : 'true'}|${oneShot ? 'hatchabot' : ''}\n`),
  };
}

function mock(): Fixture {
  const provider = new MockProvider();
  provider.execResponses.set('sh ' + shellFailure, { code: 23, stdout: '', stderr: '' });
  provider.execResponses.set('stdin ' + stdinBody, { code: 0, stdout: 'stdin arrived', stderr: '' });
  return {
    provider, setAwake: (awake) => { provider.awake = awake; },
    loseVolume: (ref) => { provider.goneVolumes.add(ref); },
    // Hatchabot's own one-shots are not listed: the mock lists only the others.
    mountOn: (ref, name, oneShot = false, how = {}) => { if (!oneShot) provider.othersOn.set(ref, [...(provider.othersOn.get(ref) ?? []), { name, ...how }]); },
  };
}

it('runs the Docker shim with only the sandbox environment', async () => {
  vi.stubEnv('CONTRACT_CALLER_VALUE', 'inherited');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const { provider } = docker();
  expect(await provider.status(provider.runtimeRefFor(spec))).toEqual({ phase: 'absent' });
});

it('validates the tar inside a readable gzip before clearing the Docker volume', async () => {
  const { provider, restoredNote } = docker();
  const ref = provider.runtimeRefFor(spec);
  const saved = archive('previous contents');
  await provider.importState(ref, saved);
  expect(restoredNote(ref)).toBe('previous contents');
  // Keep one full header with a bad checksum and no later header to recover to.
  const damagedHeader = gunzipSync(saved).subarray(0, 512);
  damagedHeader.write('000000\0 ', 148, 'ascii');
  await expect(provider.importState(ref, gzipSync(damagedHeader))).rejects.toBeInstanceOf(ProviderError);
  expect(restoredNote(ref)).toBe('previous contents');
  expect(exportedNote(await provider.exportState(ref))).toBe('previous contents');
});

it('recreating a lost mock volume forgets both the snapshot and its workspaces', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  // tar may pad an empty archive to a full 10 KiB record.
  const saved = gzipSync(Buffer.alloc(10240));
  await provider.importState(runtimeRef, saved);
  await provider.importWorkspace(runtimeRef, spec.slug, Buffer.from('old workspace'));
  provider.goneVolumes.add(runtimeRef);
  await expect(provider.exportState(runtimeRef)).rejects.toBeInstanceOf(VolumeGoneError);
  await provider.provision(spec);
  expect(provider.stateStore.has(runtimeRef)).toBe(false);
  expect(gunzipSync(await provider.exportState(runtimeRef)).every((byte) => byte === 0)).toBe(true);
  expect(provider.workspaceStore.has(runtimeRef + ':' + spec.slug)).toBe(false);
});

it('a damaged mock snapshot leaves the previously imported bytes intact', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  const saved = await provider.exportState(runtimeRef);
  await provider.importState(runtimeRef, saved);
  await expect(provider.importState(runtimeRef, saved.subarray(0, -8))).rejects.toBeInstanceOf(ProviderError);
  expect(await provider.exportState(runtimeRef)).toEqual(saved);
});

it('stages exactly the generated model map and matching allowlist on a stopped volume', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  for (const claudeCliRuntime of [false, true]) {
    const cmds = switchableModelCommands({ provider: 'cloud', model: 'day', models: ['night'], claudeCliRuntime, openclawVersion: '2026.9.8' });
    const batch = seedInvocation(batchConfigCommands(cmds)[0]!) + ' >/dev/null';
    for (const suffix of ['', " && openclaw models set 'cloud/day' >/dev/null"]) {
      expect((await provider.execShellOnVolume(runtimeRef, batch + suffix)).code).toBe(0);
    }
    for (const invalid of [
      batch.replace('agents.defaults.models', 'other'), batch.replace('modelPolicy.allow', 'other'),
      batch.replace('cloud/night', 'cloud/dusk'), batch.replace('["cloud/day","cloud/night"]', '{}'),
      batch + " && openclaw models set 'cloud/night' >/dev/null",
    ]) expect((await provider.execShellOnVolume(runtimeRef, invalid)).code).toBe(1);
  }

  const quoted = switchableModelCommands({ provider: 'openai', model: "day's@v2", claudeCliRuntime: false, openclawVersion: '2026.9.8' });
  const list = seedInvocation(batchConfigCommands(quoted)[0]!);
  const set = String.raw`openclaw models set 'openai/day'\''s@v2' >/dev/null`;
  expect((await provider.execShellOnVolume(runtimeRef, list + " >/dev/null && openclaw models set 'openai/days@v2' >/dev/null")).code).toBe(1);
  for (const script of [`${list} >/dev/null && ${set}`, set]) {
    expect((await provider.execShellOnVolume(runtimeRef, script)).code).toBe(0);
  }
  expect((await provider.execShellOnVolume(runtimeRef, "openclaw models set 'unqualified' >/dev/null")).code).toBe(1);
});

it('keeps a named answer local to its operation and rejects a modified recording', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  await provider.start(runtimeRef);
  const cron = cronStoreReadShell(spec.slug);
  const chat = historyScript(spec.slug, 'agent:kitchen:web:0000000000000001');
  const expected = { code: 7, stdout: '', stderr: 'store unavailable' };
  provider.shellAnswers.set('readCronStore', expected);
  expect(matchingShellOperations(cron, 'container')).toEqual(['readCronStore']);
  expect(matchingShellOperations(cron, 'volume')).toEqual([]);
  for (const scope of ['container', 'volume'] as const) {
    expect(matchingShellOperations(chat, scope)).toEqual(['webChatHistory']);
  }
  expect(await provider.execShell(runtimeRef, cron)).toEqual(expected);
  expect((await provider.execShellOnVolume(runtimeRef, chat)).stdout).toBe('{"messages":[]}');
  for (const changed of [cron + ' && true', chat + ' && true', chat.replace("CAP='100'", "CAP='@'"), 'node -e "$(echo eA== | base64 -d)"']) {
    expect(await provider.execShell(runtimeRef, changed)).toMatchObject({ code: 1, stderr: expect.stringContaining('Unknown') });
    expect(await provider.execShellOnVolume(runtimeRef, changed)).toMatchObject({ code: 1, stderr: expect.stringContaining('Unknown') });
  }
});

it('matches variable inputs and refuses edits to embedded programs', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  await provider.start(runtimeRef);
  for (const slug of ['kitchen', 'garden']) {
    for (const [name, shell] of [
      ['recentMessages', recentReadShell(slug, [`agent:${slug}:main`])],
      ['probeImageGeneration', imageAvailabilityShell(slug, 5000)],
    ] as const) {
      const answer = { code: 0, stdout: name, stderr: '' };
      provider.shellAnswers.set(name, answer);
      expect(matchingShellOperations(shell, 'container')).toEqual([name]);
      expect(matchingShellOperations(shell, 'volume')).toEqual([]);
      expect(await provider.execShell(runtimeRef, shell)).toEqual(answer);
      expect((await provider.execShell(runtimeRef, shell)).code).toBe(0);
      const changed = shell.replace(/[A-Za-z0-9+/=]{100,}/, (body) => 'AAAA' + body.slice(4));
      expect((await provider.execShell(runtimeRef, changed)).code).not.toBe(0);
    }
  }
});

it('records only the registered executable and arguments for an app release test', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  await provider.start(runtimeRef);
  const deps = { runtimeRef, provider, facts: { slug: spec.slug, name: 'Kitchen', timezone: 'UTC' } };
  const install = (test: string[], env: Record<string, string> = { DEMO_HOME: "{data_dir}/team's folder" }) => installRelease(deps, {
    sha: 'abcdef123456'.repeat(3), tar: Buffer.alloc(0),
    manifest: { app: 'demoapp', name: 'Demo', tasks: [], test, env },
  });
  provider.shellAnswers.set('testAppRelease', { code: 0, stdout: 'unit tests passed', stderr: '' });
  expect((await install(['python3', '-m', 'unittest'])).test).toEqual({ ok: true, output: 'unit tests passed' });
  const unitTest = provider.execLog.find(call => call[1]?.includes("'unittest' 2>&1"))![1]!;
  provider.execLog.length = 0;
  const customPath = { PATH: '{data_dir}' }; // the empty staging folder
  await expect(install(['python3', '-m', 'unittest'], customPath)).rejects.toMatchObject({
    test: { ok: false, output: expect.stringContaining('Unknown shell operation') },
  });
  expect(provider.execLog.some(call => call[1]?.includes('ln -sfn releases/'))).toBe(false);
  const customTest = provider.execLog.find(call => call[1]?.includes("'unittest' 2>&1"))![1]!;
  provider.execResponses.set('sh ' + customTest, { code: 0, stdout: 'explicit test result', stderr: '' });
  expect((await install(['python3', '-m', 'unittest'], customPath)).test).toEqual({ ok: true, output: 'explicit test result' });

  const duplicateEnv = unitTest.replace(' && env ', " && env DEMO_HOME='duplicate' ");
  expect((await provider.execShell(runtimeRef, duplicateEnv)).code).toBe(1);
  for (const unknown of [['false'], ['missing-command'], ['python3', '-m', 'other']]) {
    await expect(install(unknown)).rejects.toMatchObject({ test: { ok: false, output: expect.stringContaining('Unknown shell operation') } });
  }
});

it.each(['settings.prev', 'settings.none'])('switches a staged app config named %s', async (file) => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  await provider.start(runtimeRef);
  await installRelease({ runtimeRef, provider, facts: { slug: spec.slug, name: 'Kitchen', timezone: 'UTC' } }, {
    sha: 'abcdef123456'.repeat(3), tar: Buffer.alloc(0),
    manifest: { app: 'demoapp', name: 'Demo', tasks: [], config: { file, fields: [] } },
  });
  const script = provider.execLog.find(call => call[1]?.includes('ln -sfn releases/'))![1]!;
  expect(matchingShellOperations(script, 'container')).toEqual(['appSwitchConfig']);
  for (const suffix of ['', '.prev', '.none']) {
    const staged = `/staging/abcdef123456/${file}${suffix}'`;
    expect(script).toContain(staged);
    expect((await provider.execShell(runtimeRef, script.replace(staged, staged.replace(file, 'other')))).code).toBe(1);
  }
});

it('requires one staging path, suffix and destination throughout a snapshot write', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  await provider.start(runtimeRef);
  const dest = workspacePath(spec.slug, 'SOUL.md');
  for (const [data, guard] of [
    ['YQ==', undefined], ['YQ==', { sha256: 'a'.repeat(64) }],
    [Buffer.alloc(100_000).toString('base64'), { sha256: 'a'.repeat(64) }],
  ] as const) {
    for (const onVolume of [true, false]) {
      expect((await writeFileInAgent(provider, runtimeRef, dest, data, { onVolume }, guard)).code).toBe(0);
      const script = provider.execLog.at(-1)![1]!;
      const run = (s: string) => onVolume ? provider.execShellOnVolume(runtimeRef, s) : provider.execShell(runtimeRef, s);
      expect(matchingShellOperations(script, onVolume ? 'volume' : 'container')).toEqual(['writeSnapshot']);
      const rename = /mv -fT -- (\S+) "([^"]+)"/;
      expect(rename.exec(script)?.[2]).toBe(dest);
      expect((await run(script.replace(rename, 'mv -fT -- $1 "' + workspacePath(spec.slug, 'MEMORY.md') + '"'))).code).toBe(1);
      if (script.startsWith('set -e; echo') || !guard) {
        expect((await run(script.replace(/\.tmp-([a-f0-9])/, (_, digit) => '.tmp-' + (digit === 'a' ? 'b' : 'a')))).code).toBe(1);
      }
    }
  }
});

it('selects independent stat and directory size replies on the same volume', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  provider.shellAnswers.set('statHomeEntry', { code: 0, stdout: 'regular file\t5', stderr: '' });
  provider.shellAnswers.set('measureHomeDirectory', { code: 0, stdout: '8192', stderr: '' });
  expect((await provider.execShellOnVolume(runtimeRef, statShell("team's note"))).stdout).toBe('regular file\t5');
  expect((await provider.execShellOnVolume(runtimeRef, duShell('notes'))).stdout).toBe('8192');
});

it('selects the skill file action inside its encoded request on both transports', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  await provider.start(runtimeRef);
  const cases = [
    ['read', 'readSkillFile'], ['replace', 'replaceSkillFile'], ['update', 'updateSkillFile'], ['rollback', 'rollbackSkillFile'],
  ] as const;
  for (const [action, name] of cases) provider.shellAnswers.set(name, { code: 0, stdout: action, stderr: '' });
  for (const [action, name] of cases) {
    const script = skillFileScript({ runtimeRef, slug: spec.slug }, 'gog', action, action === 'read' ? undefined : '1'.repeat(64));
    for (const scope of ['container', 'volume'] as const) expect(matchingShellOperations(script, scope)).toEqual([name]);
    expect((await provider.execShell(runtimeRef, script)).stdout).toBe(action);
    expect((await provider.execShellOnVolume(runtimeRef, script)).stdout).toBe(action);
    const malformed = script.replace(/node - '[^']+'/, "node - 'e30='");
    expect((await provider.execShell(runtimeRef, malformed)).code).toBe(1);
  }
});

it('records the web chat request and options once when its exact reply wins', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  await provider.start(runtimeRef);
  const req = { agentId: spec.slug, sessionKey: 'web:0000000000000001', message: 'Hello', rights: 'member', timeoutMs: 5000 } as const;
  const script = turnScript(req);
  const exact = { code: 2, stdout: '', stderr: 'turn unavailable' };
  provider.execResponses.set('stdin ' + script, exact);
  const opts = { secret: true, timeoutMs: 5100 };
  expect(await provider.execShell(runtimeRef, script, opts)).toEqual(exact);
  expect(provider.webChatTurns).toEqual([{ ...req, scopes: WEB_CHAT_SCOPES.member }]);
  expect(provider.webChatTurnOpts).toEqual([opts]);
});

it.each(['sh', 'stdin', 'sh-volume'] as const)('confines an exact %s reply to its shell transport despite blanket replies', async transport => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  await provider.start(runtimeRef);
  const ok = { code: 0, stdout: 'blanket', stderr: '' };
  for (const key of ['sh', 'sh-volume']) provider.execResponses.set(key, ok);
  const script = 'fixture-command';
  const calls = {
    sh: () => provider.execShell(runtimeRef, script),
    stdin: () => provider.execShell(runtimeRef, script, { secret: true }),
    'sh-volume': () => provider.execShellOnVolume(runtimeRef, script),
  };
  const unknown = { code: 1, stderr: expect.stringContaining('Unknown') };
  for (const call of Object.values(calls)) expect(await call()).toMatchObject(unknown);
  const exact = { code: 0, stdout: 'exact', stderr: '' };
  provider.execResponses.set(transport + ' ' + script, exact);
  for (const [name, call] of Object.entries(calls)) {
    if (name === transport) expect(await call()).toEqual(exact);
    else expect(await call()).toMatchObject(unknown);
  }
  expect(await provider.exec(runtimeRef, [transport, script])).toMatchObject(unknown);
});

it('refuses a Gmail inbox probe whose executable path changed', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  await provider.start(runtimeRef);
  provider.shellAnswers.set('checkGmailInbox', { code: 0, stdout: '{"label":{"messagesTotal":7}}', stderr: '' });
  const store = { listAgentConnections: () => [], getConnection: () => undefined };
  expect(await testGmail({ store, provider }, { id: spec.agentId, runtimeRef }, 'demo@example.org')).toMatchObject({ messages: 7 });
  const inbox = provider.execLog.at(-1)![1]!;
  for (const changed of [inbox.replace('~/.local', '~/xlocal'), inbox.replace('demo@example.org', 'missing-mailbox')]) {
    expect((await provider.execShell(runtimeRef, changed)).code).toBe(1);
  }
});

it('records a refused mock shell call at the provider boundary', async () => {
  const provider = new MockProvider();
  const { runtimeRef } = await provider.provision(spec);
  expect((await provider.execShell(runtimeRef, 'true')).code).not.toBe(0);
  expect(provider.execLog).toEqual([['sh', 'true']]);
});

describe.each([['MockProvider', mock], ['LocalDockerProvider on the Docker stand-in', docker]] as const)('%s', (_name, fixture) => {
  it('provisions a stopped runtime at its predicted ref, starts it, and tolerates a repeated stop', async () => {
    const { provider } = fixture();
    const ref = provider.runtimeRefFor(spec);
    expect(await provider.status(ref)).toEqual({ phase: 'absent' });
    expect(await provider.provision(spec)).toMatchObject({ runtimeRef: ref });
    expect(await provider.status(ref)).toEqual({ phase: 'stopped' });
    await provider.start(ref);
    expect(await provider.status(ref)).toEqual({ phase: 'running', healthy: true });
    await provider.stop(ref);
    expect(await provider.status(ref)).toEqual({ phase: 'stopped' });
    await provider.stop(ref);
    expect(await provider.status(ref)).toEqual({ phase: 'stopped' });
  });

  it('makes an agent on an image pinned by its digest, and refuses a name that is no image before it makes anything (HB-2129)', async () => {
    const { provider } = fixture();
    const digest = `@sha256:${'a'.repeat(64)}`;
    for (const image of [digest, `runtime${digest.slice(0, -1)}`, `runtime${digest}:latest`, `runtime${digest}\n`, '-v', '']) {
      await expect(provider.provision({ ...spec, image }), image).rejects.toThrow(/bad image ref/);
    }
    expect(await provider.status(provider.runtimeRefFor(spec))).toEqual({ phase: 'absent' });
    const { runtimeRef } = await provider.provision({ ...spec, image: `registry.example/family/runtime${digest}` });
    await provider.start(runtimeRef);
    expect(await provider.status(runtimeRef)).toEqual({ phase: 'running', healthy: true });
  });

  it('replaces the running container at its stored ref and retains that volume', async () => {
    const { provider } = fixture();
    const { runtimeRef } = await provider.provision(spec);
    await provider.importState(runtimeRef, archive('before rebuild'));
    await provider.start(runtimeRef);
    const rebuilt = { ...spec, agentId: 'a0000002', slug: 'garden', previousRef: runtimeRef };
    const predicted = provider.runtimeRefFor(rebuilt);
    expect(predicted).not.toBe(runtimeRef);
    expect(await provider.provision(rebuilt)).toEqual({ runtimeRef });
    expect(await provider.status(runtimeRef)).toEqual({ phase: 'stopped' });
    expect(await provider.status(predicted)).toEqual({ phase: 'absent' });
    expect(exportedNote(await provider.exportState(runtimeRef))).toBe('before rebuild');
    await expect(provider.exportState(predicted)).rejects.toBeInstanceOf(VolumeGoneError);
  });

  it('recreates a lost volume without resurrecting its old files', async () => {
    const { provider, loseVolume } = fixture();
    const { runtimeRef } = await provider.provision(spec);
    await provider.importState(runtimeRef, archive('old home'));
    await provider.destroy(runtimeRef);
    expect(exportedNote(await provider.exportState(runtimeRef))).toBe('old home');
    loseVolume(runtimeRef);
    await expect(provider.exportState(runtimeRef)).rejects.toBeInstanceOf(VolumeGoneError);
    await provider.provision(spec);
    expect(readArchive(await provider.exportState(runtimeRef), ['-tzf', '-']).split('\n')).not.toContain(note);
  });

  it('names the runtimes whose volume is there, container or none, from one listing, and throws while Docker does not answer (HB-1733)', async () => {
    const { provider, setAwake, loseVolume } = fixture();
    const { runtimeRef } = await provider.provision(spec);
    const other = provider.runtimeRefFor({ ...spec, agentId: 'a0000002', slug: 'garden' });
    expect(await provider.volumesThere([runtimeRef, other])).toEqual(new Set([runtimeRef]));
    await provider.destroy(runtimeRef);
    expect(await provider.volumesThere([runtimeRef, other])).toEqual(new Set([runtimeRef]));
    await provider.importState(other, archive('restored before its container'));
    expect(await provider.volumesThere([runtimeRef, other])).toEqual(new Set([runtimeRef, other]));
    loseVolume(runtimeRef);
    expect(await provider.volumesThere([runtimeRef, other])).toEqual(new Set([other]));
    expect(await provider.status(runtimeRef)).toEqual({ phase: 'absent' });
    setAwake(false);
    await expect(provider.volumesThere([other])).rejects.toBeInstanceOf(ProviderError);
    setAwake(true);
    expect(await provider.volumesThere([])).toEqual(new Set());
  });

  it('names the containers that have a runtime\'s volume mounted and are not Hatchabot\'s own (a copy made by hand), not its own container or this install\'s one-shots, and throws while Docker does not answer (HB-1743)', async () => {
    const { provider, setAwake, mountOn } = fixture();
    const { runtimeRef } = await provider.provision(spec);
    const other = provider.runtimeRefFor({ ...spec, agentId: 'a0000002', slug: 'garden' });
    expect(await provider.othersOnVolume(runtimeRef)).toEqual([]);
    mountOn(runtimeRef, 'hatchabot-io-made-up', true);
    expect(await provider.othersOnVolume(runtimeRef)).toEqual([]);
    mountOn(runtimeRef, 'made-up-copy');
    mountOn(other, 'made-up-other-copy');
    expect(await provider.othersOnVolume(runtimeRef)).toEqual(['made-up-copy']);
    setAwake(false);
    await expect(provider.othersOnVolume(runtimeRef)).rejects.toBeInstanceOf(ProviderError);
  });

  it('names only containers that can still write into the volume: not an exited one or a read-only mount, but one made and not started, which docker cp writes into (S14 review 1 #2)', async () => {
    const { provider, mountOn } = fixture();
    const { runtimeRef } = await provider.provision(spec);
    mountOn(runtimeRef, 'made-up-ended-copy', false, { state: 'exited' });
    mountOn(runtimeRef, 'made-up-dead-copy', false, { state: 'dead' });
    mountOn(runtimeRef, 'made-up-backup-reader', false, { readOnly: true });
    expect(await provider.othersOnVolume(runtimeRef)).toEqual([]);
    mountOn(runtimeRef, 'made-up-made-copy', false, { state: 'created' });
    mountOn(runtimeRef, 'made-up-paused-copy', false, { state: 'paused' });
    expect((await provider.othersOnVolume(runtimeRef)).sort()).toEqual(['made-up-made-copy', 'made-up-paused-copy']);
  });

  it('reports unknown offline and preserves a failed purge for retry', async () => {
    const { provider, setAwake } = fixture();
    const { runtimeRef } = await provider.provision(spec);
    const data = archive('retained memory');
    await provider.importState(runtimeRef, data);
    await provider.start(runtimeRef);
    setAwake(false);
    expect(await provider.status(runtimeRef)).toEqual({ phase: 'unknown' });
    await expect(provider.destroy(runtimeRef)).rejects.toBeInstanceOf(ProviderError);
    await expect(provider.destroy(runtimeRef, { purge: true })).rejects.toBeInstanceOf(ProviderError);
    setAwake(true);
    expect(await provider.status(runtimeRef)).toMatchObject({ phase: 'running' });
    expect(exportedNote(await provider.exportState(runtimeRef))).toBe('retained memory');
    await provider.destroy(runtimeRef, { purge: true });
    await expect(provider.exportState(runtimeRef)).rejects.toBeInstanceOf(VolumeGoneError);
  });

  it('executes on a running container and returns an error for an unknown OpenClaw command', async () => {
    const { provider } = fixture();
    const { runtimeRef } = await provider.provision(spec);
    await provider.start(runtimeRef);
    expect((await provider.exec(runtimeRef, ['health'])).code).toBe(0);
    expect((await provider.execShell(runtimeRef, 'true')).code).toBe(0);
    expect(await provider.exec(runtimeRef, ['cron', 'list'])).toMatchObject({ code: 0, stdout: expect.stringMatching(/"jobs":\[\]/) });
    expect((await provider.execShell(runtimeRef, shellFailure)).code).toBe(23);
    expect(await provider.execShell(runtimeRef, stdinBody, { secret: true })).toMatchObject({ code: 0, stdout: 'stdin arrived' });
    for (const argv of [['invented-command'], ['cron', 'invented-command']]) {
      const error = await provider.exec(runtimeRef, argv);
      expect(error.code).not.toBe(0);
      expect(error.stderr).toBeTruthy();
    }
  });

  it('refuses unrecorded shell scripts through argv and stdin', async () => {
    const { provider } = fixture();
    const { runtimeRef } = await provider.provision(spec);
    await provider.start(runtimeRef);
    for (const secret of [false, true]) {
      const result = await provider.execShell(runtimeRef, 'missing-test-command /tmp/hatchabot-webchat-example', { secret });
      expect(result.code).not.toBe(0);
      expect(result.stderr).toBeTruthy();
    }
  });

  it('refuses container commands while stopped and after removal', async () => {
    const { provider } = fixture();
    const { runtimeRef } = await provider.provision(spec);
    for (const remove of [false, true]) {
      if (remove) await provider.destroy(runtimeRef);
      const refusal = { code: 1, stderr: expect.stringMatching(remove ? /no such container/i : /not running/i) };
      expect(await provider.exec(runtimeRef, ['cron', 'list'])).toMatchObject(refusal);
      expect(await provider.execShell(runtimeRef, shellFailure)).toMatchObject(refusal);
      expect(await provider.execShell(runtimeRef, stdinBody, { secret: true })).toMatchObject(refusal);
      expect((await provider.execShell(runtimeRef, 'true')).code).not.toBe(0);
    }
    await expect(provider.start(runtimeRef)).rejects.toBeInstanceOf(ProviderError);
    await expect(provider.stop(runtimeRef)).rejects.toBeInstanceOf(ProviderError);
  });

  it('can restore a volume before the container exists and purge that volume on its own', async () => {
    const { provider } = fixture();
    const ref = provider.runtimeRefFor(spec);
    const bytes = archive('restored home');
    await expect(provider.exportState(ref)).rejects.toBeInstanceOf(VolumeGoneError);
    await provider.importState(ref, bytes);
    expect(await provider.status(ref)).toEqual({ phase: 'absent' });
    expect(exportedNote(await provider.exportState(ref))).toBe('restored home');
    await expect(provider.importState(ref, bytes.subarray(0, -8))).rejects.toBeInstanceOf(ProviderError);
    expect(exportedNote(await provider.exportState(ref))).toBe('restored home');
    await provider.destroy(ref, { purge: true });
    await expect(provider.exportState(ref)).rejects.toBeInstanceOf(VolumeGoneError);
  });

  it('removes a container twice, retains the volume bytes, and can purge twice', async () => {
    const { provider } = fixture();
    const { runtimeRef } = await provider.provision(spec);
    const { runtimeRef: other } = await provider.provision({ ...spec, agentId: 'a0000002', slug: 'garden' });
    expect(other).not.toBe(runtimeRef);
    const bytes = archive('first home');
    await provider.importState(other, archive('other home'));
    await provider.start(other);
    async function checkOther() {
      expect(await provider.status(other)).toEqual({ phase: 'running', healthy: true });
      expect(exportedNote(await provider.exportState(other))).toBe('other home');
    }
    await provider.importState(runtimeRef, bytes);
    await provider.start(runtimeRef);
    await provider.stop(runtimeRef);
    expect(await provider.status(runtimeRef)).toEqual({ phase: 'stopped' });
    await checkOther();
    await provider.stop(runtimeRef);
    expect(await provider.status(runtimeRef)).toEqual({ phase: 'stopped' });
    await checkOther();
    await provider.destroy(runtimeRef);
    expect(await provider.status(runtimeRef)).toEqual({ phase: 'absent' });
    await checkOther();
    await provider.destroy(runtimeRef);
    expect(await provider.status(runtimeRef)).toEqual({ phase: 'absent' });
    expect(exportedNote(await provider.exportState(runtimeRef))).toBe('first home');
    expect((await provider.execShellOnVolume(runtimeRef, 'true', { readOnly: true })).code).toBe(0);
    await provider.destroy(runtimeRef, { purge: true });
    await expect(provider.exportState(runtimeRef)).rejects.toBeInstanceOf(VolumeGoneError);
    await checkOther();
    await provider.destroy(runtimeRef, { purge: true });
    await checkOther();
    expect(await provider.execShellOnVolume(runtimeRef, 'true')).toMatchObject({ volumeMissing: true });
    await expect(provider.exportState(runtimeRef)).rejects.toBeInstanceOf(VolumeGoneError);
    await provider.provision(spec);
    expect(readArchive(await provider.exportState(runtimeRef), ['-tzf', '-']).split('\n')).not.toContain(note);
  });
});
