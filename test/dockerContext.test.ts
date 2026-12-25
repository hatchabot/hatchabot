import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindLiveSettings, serviceEnvironment, withServiceSettings } from '../src/config/liveSettings.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { CONTEXT_RECORD_MAX, CURRENT_CONTEXT_ARGS, contextRecordPath, pinDockerContext, readContextRecord, serviceContextEnv, uncheckedContextWords, unusableContextWords } from '../src/providers/dockerContext.js';
import { readPinned, type DaemonKind } from '../src/providers/daemonKind.js';
import { pathEntry } from './helpers/scriptEnv.js';

/**
 * The start's pin of the docker CLI's context (HB-1724), on its own: what it
 * asks, what it pins, what it leaves, and the record it keeps for the
 * commands and the nightly backup (HB-1728), which they read back. A shim is
 * the client, on a PATH of its own; the start's own runs are in
 * test/start.test.ts.
 */
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'hb-docker-context-')); dirs.push(d); return d; };

/** A docker client that says `said` (and exits `code`) to whatever it is asked; `asked`: each argv. */
function client(said: string, code = 0) {
  const dir = tmp();
  const log = join(dir, 'asked');
  writeFileSync(join(dir, 'docker'), `#!/bin/sh\necho "$*" >> '${log}'\nprintf '%s' '${said}'\n[ ${code} = 0 ] || echo 'fixture: context "gone" not found' >&2\nexit ${code}\n`, { mode: 0o700 });
  return { dir, env: { PATH: pathEntry(dir), HOME: dir }, asked: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}
const log = () => ({ info: vi.fn(), warn: vi.fn() });

/**
 * A docker client whose contexts are `default` and `names`, as `context
 * inspect` reads them, with a name or without (the current one: the file
 * `current`, which `use` writes; none yet is a current context the config
 * names and the client does not have).
 */
function contexts(names: string[]) {
  const dir = tmp();
  const current = join(dir, 'current'), log = join(dir, 'asked'), have = join(dir, 'have'), hang = join(dir, 'hang-named');
  writeFileSync(have, ` default ${names.join(' ')} `);
  // The client's words for a context it does not have: CLI 23 on, unless the file `words` says how an older one puts it.
  const words = join(dir, 'words');
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
echo "$*" >> '${log}'
[ "$1 $2" = 'context inspect' ] || exit 0
shift 4
if [ $# -eq 0 ]; then
  [ -f '${current}' ] || { echo 'context "gone": context not found: fixture' >&2; exit 1; }
  read -r name < '${current}'
else
  name=$1
  # A named ask that never answers (a starved boot), while the file says so.
  if [ -f '${hang}' ]; then trap '' TERM; exec /bin/sleep 30; fi
fi
# Builtins only: the client's PATH is its own folder.
read -r have < '${have}'
case " $have " in *" $name "*) echo "$name" ;; *)
  if [ -f '${words}' ]; then read -r words < '${words}'; printf "$words\\n" "$name" >&2; else echo "context \\"$name\\": context not found: fixture" >&2; fi
  exit 1 ;; esac
`, { mode: 0o700 });
  return {
    dir, env: { PATH: pathEntry(dir), HOME: dir } as NodeJS.ProcessEnv,
    use: (name: string) => writeFileSync(current, `${name}\n`),
    /** The client has these contexts (and `default`) from now on. */
    has: (...more: string[]) => writeFileSync(have, ` default ${more.join(' ')} `),
    /** A named ask hangs (true) or answers again (false). */
    hangNamed: (on: boolean) => (on ? writeFileSync(hang, '') : rmSync(hang, { force: true })),
    /** How the client says it has no context named %s (a printf format). */
    saysMissing: (format: string) => writeFileSync(words, format),
    asked: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
  };
}

it('pins the current context by name for every child of the start, hands the local provider its copy, and writes it down beside the database (HB-1724, HB-1728)', async () => {
  const docker = client('desktop-linux\n');
  const said = log();
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  expect(record).toBe(join(docker.dir, 'fixture.sqlite.docker-context'));
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(docker.env, said, { record });
    expect(pin.env).toEqual({ ...docker.env, DOCKER_CONTEXT: 'desktop-linux' });
    expect(pin.context()).toBe('desktop-linux');
    expect(serviceEnvironment().DOCKER_CONTEXT).toBe('desktop-linux');
    // Pinned: held, and asked no more.
    expect(await pin.pin()).toBe('held');
  });
  expect(docker.env).not.toHaveProperty('DOCKER_CONTEXT');
  // Read from the client's config: a command that asks no daemon.
  expect(docker.asked()).toEqual([CURRENT_CONTEXT_ARGS.join(' ')]);
  expect(said.info).toHaveBeenCalledWith({ context: 'desktop-linux' }, 'docker.context_pinned');
  // Its first line is the name, as the commands and the backup read it; nothing half-written is left.
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('desktop-linux');
  expect(readdirSync(docker.dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  // The service's user's alone.
  expect(statSync(record).mode & 0o777).toBe(0o600);
  // Another start begins with nothing pinned.
  await withServiceSettings(async () => expect(serviceEnvironment().DOCKER_CONTEXT).toBeUndefined());
});

it.each([
  ['DOCKER_HOST', { DOCKER_HOST: 'unix:///fixture/engine.sock' }, undefined],
  ['DOCKER_CONTEXT', { DOCKER_CONTEXT: 'fixture-engine' }, 'fixture-engine'],
  ['DOCKER_CONTEXT with DOCKER_HOST', { DOCKER_CONTEXT: 'fixture-engine', DOCKER_HOST: 'unix:///fixture/engine.sock' }, undefined],
  ['DOCKER_CONTEXT that is no context name', { DOCKER_CONTEXT: '--host=tcp://fixture.invalid' }, undefined],
] as const)('leaves a set %s alone and asks nothing; a context it names is written down as the record, so a later start without it stays there, anything else takes an earlier start\'s away (HB-1724, HB-1728, HB-1732 review)', async (_, set, written) => {
  const docker = client('default\n');
  const env = { ...docker.env, ...set };
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  writeFileSync(record, 'desktop-linux\n');
  const said = log();
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(env, said, { record });
    expect(pin.env).toEqual(env);
    expect(pin.context()).toBeUndefined();
    // Held all the same: the settings name the daemon.
    expect(await pin.pin()).toBe('held');
    expect(serviceEnvironment().DOCKER_CONTEXT).toBe(process.env.DOCKER_CONTEXT);
  });
  expect(docker.asked()).toEqual([]);
  if (written) expect(readFileSync(record, 'utf8').split('\n')[0]).toBe(written);
  else expect(existsSync(record)).toBe(false);
  expect(said.warn).not.toHaveBeenCalled();
});

it.each([
  ['a current context that does not exist', () => client('', 1), 'context "gone" not found'],
  ['an answer that names no context', () => client('Usage: docker context inspect\n'), 'named no context'],
  ['a client that cannot run', () => ({ dir: tmp(), env: { PATH: '/nonexistent-fixture', HOME: tmpdir() } }), 'ENOENT'],
])('pins nothing, says why, and writes nothing down, for %s (HB-1724, HB-1728)', async (_, made, why) => {
  const docker = made();
  const said = log();
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  let state: string | undefined;
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(docker.env, said, { record });
    expect(pin.env).toEqual(docker.env);
    expect(serviceEnvironment().DOCKER_CONTEXT).toBe(process.env.DOCKER_CONTEXT);
    // Asked again: the client's own refusal, or nothing learnt when it cannot be run (HB-1728 review 2).
    state = await pin.pin();
  });
  expect(said.warn).toHaveBeenCalledExactlyOnceWith({ error: expect.stringContaining(why) }, 'docker.context_unpinned');
  expect(said.info).not.toHaveBeenCalled();
  expect(existsSync(record)).toBe(false);
  expect(state).toBe(why === 'ENOENT' ? 'unknown' : 'refused');
});

it('a restart stays on the context its last start wrote down while the client has it: not the current one, and both names are said when they differ (HB-1732)', async () => {
  const docker = contexts(['desktop-linux']);
  // Docker Desktop opened on this Linux machine since the last start, and made its context the current one.
  docker.use('desktop-linux');
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  writeFileSync(record, 'default\n# made by the last start\n', { mode: 0o600 });
  const said = log();
  let inStart!: () => string | undefined;
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(docker.env, said, { record });
    expect(pin.context()).toBe('default');
    expect(pin.env).toEqual({ ...docker.env, DOCKER_CONTEXT: 'default' });
    expect(serviceEnvironment().DOCKER_CONTEXT).toBe('default');
    expect(await pin.pin()).toBe('held');
    inStart = bindLiveSettings(() => serviceEnvironment().DOCKER_CONTEXT);
  });
  expect(inStart()).toBe('default');
  // The record's context asked for by name, then the current one for the log: the client's config only.
  expect(docker.asked()).toEqual(['context inspect --format {{.Name}} default', CURRENT_CONTEXT_ARGS.join(' ')]);
  expect(said.info).toHaveBeenCalledExactlyOnceWith({ context: 'default', recorded: true }, 'docker.context_pinned');
  expect(said.warn).toHaveBeenCalledExactlyOnceWith({ context: 'default', current: 'desktop-linux' }, 'docker.context_kept');
  // The record is left as it was: it names the context pinned.
  expect(readFileSync(record, 'utf8')).toBe('default\n# made by the last start\n');
  // The start says where it stays, not where the agents are: it has not looked (hatchabot doctor does, HB-1732 review).
  expect(eventLabel('docker.context_kept', { context: 'default', current: 'desktop-linux' })).toBe('Hatchabot stays on the Docker context "default" its last start wrote down, while the docker CLI\'s current context is "desktop-linux": to move Hatchabot there, set DOCKER_CONTEXT=desktop-linux in .env and restart it (its agents\' containers and volumes stay where they were made; hatchabot doctor says whether volumes by their names are on "default")');
  expect(eventLabel('docker.context_pinned', { context: 'default', recorded: true })).toBe('every docker call goes to the Docker context "default", the one its last start wrote down; its commands and the nightly backup go there too, and later starts stay on it until DOCKER_CONTEXT in .env names another');
  // The same context current: nothing more to say.
  docker.use('default');
  const quiet = log();
  await withServiceSettings(async () => expect((await pinDockerContext(docker.env, quiet, { record })).context()).toBe('default'));
  expect(quiet.warn).not.toHaveBeenCalled();
});

it('a record naming a context the client says it lacks now is said, and this run is on the current one: the record is kept, so the next start goes back once the context is (a Docker app not started yet, such as Colima) (HB-1732 review)', async () => {
  const docker = contexts(['desktop-linux']);
  docker.use('desktop-linux');
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  writeFileSync(record, 'colima\n# made by the last start\n');
  const said = log();
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(docker.env, said, { record });
    expect(pin.context()).toBe('desktop-linux');
    expect(serviceEnvironment().DOCKER_CONTEXT).toBe('desktop-linux');
    expect(await pin.pin()).toBe('held');
  });
  const error = 'context "colima": context not found: fixture';
  expect(said.warn).toHaveBeenCalledExactlyOnceWith({ record, context: 'colima', error }, 'docker.context_recorded_missing');
  expect(said.info).toHaveBeenCalledExactlyOnceWith({ context: 'desktop-linux' }, 'docker.context_pinned');
  // Left as it was, for a later start.
  expect(readFileSync(record, 'utf8')).toBe('colima\n# made by the last start\n');
  expect(eventLabel('docker.context_recorded_missing', { record, context: 'colima', error })).toBe('the Docker context "colima" its last start wrote down is not in the docker client now (context "colima": context not found: fixture): this run goes to the docker CLI\'s current context instead, and the record is kept, so this run goes back to "colima" once the client has it again and a read on the current one does not answer, and a later start goes back to it; if it is gone for good, set DOCKER_CONTEXT=<the context to use> in .env and restart Hatchabot');
  // Colima started: the next start finds its context again, and stays there.
  docker.has('desktop-linux', 'colima');
  const back = log();
  await withServiceSettings(async () => expect((await pinDockerContext(docker.env, back, { record })).context()).toBe('colima'));
  expect(back.info).toHaveBeenCalledExactlyOnceWith({ context: 'colima', recorded: true }, 'docker.context_pinned');
  expect(back.warn).toHaveBeenCalledExactlyOnceWith({ context: 'colima', current: 'desktop-linux' }, 'docker.context_kept');
  // Gone for good instead: the move made by hand, DOCKER_CONTEXT in .env, is written down, and a later start without it stays there.
  docker.has('desktop-linux');
  await withServiceSettings(() => pinDockerContext({ ...docker.env, DOCKER_CONTEXT: 'desktop-linux' }, log(), { record }));
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('desktop-linux');
  docker.use('default');
  const later = log();
  await withServiceSettings(async () => expect((await pinDockerContext(docker.env, later, { record })).context()).toBe('desktop-linux'));
  expect(later.info).toHaveBeenCalledExactlyOnceWith({ context: 'desktop-linux', recorded: true }, 'docker.context_pinned');
});

it.each([
  ['docker CLI 23 on', 'context "%s": context not found: fixture'],
  ['a client that says it not found', 'context "%s" not found'],
  ['docker CLI 20.10 (Debian 12\'s docker.io)', 'context "%s" does not exist'],
])('a recorded context the client says it lacks, in its own words (%s), moves this run to the current one and keeps the record (HB-1732 review)', async (_, format) => {
  const docker = contexts(['desktop-linux']);
  docker.use('desktop-linux');
  docker.saysMissing(format);
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  writeFileSync(record, 'fixture-removed\n');
  const said = log();
  await withServiceSettings(async () => expect((await pinDockerContext(docker.env, said, { record })).context()).toBe('desktop-linux'));
  const error = format.replace('%s', 'fixture-removed');
  expect(said.warn).toHaveBeenCalledExactlyOnceWith({ record, context: 'fixture-removed', error }, 'docker.context_recorded_missing');
  expect(readFileSync(record, 'utf8')).toBe('fixture-removed\n');
  // The commands, by the same rule: off the record, said, and the record named as one the client lacks.
  const db = join(docker.dir, 'fixture.sqlite');
  expect(serviceContextEnv(docker.env, db)).toEqual({ env: docker.env, unusable: { context: 'fixture-removed', why: error, record, gone: true } });
});

it('a record that is no context name is never handed to the client: said, and the current context is pinned and written down in its place (HB-1732)', async () => {
  const docker = contexts(['desktop-linux']);
  docker.use('desktop-linux');
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  writeFileSync(record, '--host=tcp://fixture.invalid\n');
  const odd = log();
  await withServiceSettings(async () => expect((await pinDockerContext(docker.env, odd, { record })).context()).toBe('desktop-linux'));
  expect(odd.warn).toHaveBeenCalledExactlyOnceWith({ record, context: '--host=tcp://fixture.invalid', error: 'not a docker context name' }, 'docker.context_record_unusable');
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('desktop-linux');
  expect(eventLabel('docker.context_record_unusable', { record, context: '--host=tcp://fixture.invalid', error: 'not a docker context name' })).toBe('the record of the Docker context its last start wrote down names "--host=tcp://fixture.invalid", which cannot be used (not a docker context name): this start goes to the docker CLI\'s current context instead, and writes it down in its place');
  expect(docker.asked().filter((l) => l.includes('fixture.invalid'))).toEqual([]);
});

it('a record\'s context pinned unconfirmed (its ask killed on a starved boot) is asked once more after a read on it does not answer: gone now, this run moves to the current one and reads there; never after a read that answered (HB-1732 review)', async () => {
  const docker = contexts(['desktop-linux']);
  docker.use('desktop-linux');
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  // The record names a context removed since; the boot is too slow for the client to say so.
  writeFileSync(record, 'fixture-removed\n');
  docker.hangNamed(true);
  const said = log();
  const reads: Array<string | undefined> = [];
  const unanswered: DaemonKind = { rootless: false, desktop: false, unanswered: 'context "fixture-removed": context not found' };
  const answered: DaemonKind = { rootless: false, desktop: false };
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(docker.env, said, { record, timeoutMs: 300 });
    expect(pin.context()).toBe('fixture-removed');
    docker.hangNamed(false);
    // Each read is made on the context the settings name then: the first on the record's, which fails.
    const read = async () => { const on = serviceEnvironment().DOCKER_CONTEXT; reads.push(on); return on === 'fixture-removed' ? unanswered : answered; };
    expect(await readPinned(pin.pin, read)).toEqual(answered);
    expect(pin.context()).toBe('desktop-linux');
    // Once only, and nothing more after an answer.
    expect(await readPinned(pin.pin, read)).toEqual(answered);
  });
  expect(reads).toEqual(['fixture-removed', 'desktop-linux', 'desktop-linux']);
  expect(said.warn).toHaveBeenCalledExactlyOnceWith({ record, context: 'fixture-removed', error: 'context "fixture-removed": context not found: fixture', late: true }, 'docker.context_recorded_missing');
  expect(said.info).toHaveBeenLastCalledWith({ context: 'desktop-linux', late: true }, 'docker.context_pinned');
  expect(eventLabel('docker.context_recorded_missing', { record, context: 'fixture-removed', error: 'x', late: true })).toContain('the calls move to the docker CLI\'s current context instead');
  // The record is kept, as at a start.
  expect(readFileSync(record, 'utf8')).toBe('fixture-removed\n');
  // A record's context the client confirms after all stays, read again or not.
  const kept = contexts([]);
  const keptRecord = contextRecordPath(join(kept.dir, 'fixture.sqlite'));
  writeFileSync(keptRecord, 'default\n');
  kept.hangNamed(true);
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(kept.env, log(), { record: keptRecord, timeoutMs: 300 });
    kept.hangNamed(false);
    expect(await readPinned(pin.pin, async () => unanswered)).toEqual(unanswered);
    expect(pin.context()).toBe('default');
    // Asked once more, not again.
    expect(await readPinned(pin.pin, async () => unanswered)).toEqual(unanswered);
  });
  expect(kept.asked().filter((a) => a === 'context inspect --format {{.Name}} default')).toHaveLength(2);
}, 15_000);

it('a record\'s context the client is too slow to confirm at the start and again at the first read\'s recheck is asked once more at the next read that does not answer: gone by then, this run moves (HB-1732 review 2)', async () => {
  const docker = contexts(['desktop-linux']);
  docker.use('desktop-linux');
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  writeFileSync(record, 'fixture-removed\n');
  docker.hangNamed(true);
  const reads: Array<string | undefined> = [];
  const unanswered: DaemonKind = { rootless: false, desktop: false, unanswered: 'context "fixture-removed": context not found' };
  const answered: DaemonKind = { rootless: false, desktop: false };
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(docker.env, log(), { record, timeoutMs: 300 });
    const read = async () => { const on = serviceEnvironment().DOCKER_CONTEXT; reads.push(on); return on === 'fixture-removed' ? unanswered : answered; };
    // The first read's recheck is killed too: the calls stay where they are.
    expect(await readPinned(pin.pin, read)).toEqual(unanswered);
    expect(pin.context()).toBe('fixture-removed');
    // The client answers again: the next read that does not answer asks once more, and the calls move.
    docker.hangNamed(false);
    expect(await readPinned(pin.pin, read)).toEqual(answered);
    expect(pin.context()).toBe('desktop-linux');
  });
  expect(reads).toEqual(['fixture-removed', 'fixture-removed', 'desktop-linux']);
  expect(docker.asked().filter((a) => a === 'context inspect --format {{.Name}} fixture-removed')).toHaveLength(3);
}, 15_000);

it('a run moved off its record\'s missing context (Colima not started yet) asks for it again after a read on the one it took does not answer: back, the calls go there and the read is made there; never after a read that answered (HB-1732 review 2)', async () => {
  const docker = contexts(['desktop-linux']);
  docker.use('desktop-linux');
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  writeFileSync(record, 'colima\n');
  const said = log();
  const reads: Array<string | undefined> = [];
  const down: DaemonKind = { rootless: false, desktop: false, unanswered: 'Cannot connect to the Docker daemon' };
  const up: DaemonKind = { rootless: false, desktop: false };
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(docker.env, said, { record });
    expect(pin.context()).toBe('desktop-linux');
    // Colima's daemon answers; the one this run took does not.
    const read = async () => { const on = serviceEnvironment().DOCKER_CONTEXT; reads.push(on); return on === 'colima' ? up : down; };
    // Not back yet: asked, still missing, the calls stay.
    expect(await readPinned(pin.pin, read)).toEqual(down);
    expect(pin.context()).toBe('desktop-linux');
    // Colima started, and its context with it: the next read that does not answer moves the calls there.
    docker.has('desktop-linux', 'colima');
    expect(await readPinned(pin.pin, read)).toEqual(up);
    expect(pin.context()).toBe('colima');
    expect(serviceEnvironment().DOCKER_CONTEXT).toBe('colima');
    // Held there from then on.
    expect(await readPinned(pin.pin, read)).toEqual(up);
  });
  expect(reads).toEqual(['desktop-linux', 'desktop-linux', 'colima', 'colima']);
  expect(said.info).toHaveBeenLastCalledWith({ context: 'colima', recorded: true, late: true }, 'docker.context_pinned');
  expect(docker.asked().filter((a) => a === 'context inspect --format {{.Name}} colima')).toHaveLength(3);
  expect(readFileSync(record, 'utf8')).toBe('colima\n');
  // A run whose Docker answers stays on it, the record's context back or not: the daemon judged is the one the calls go to.
  const answering = contexts(['desktop-linux']);
  answering.use('desktop-linux');
  const answeringRecord = contextRecordPath(join(answering.dir, 'fixture.sqlite'));
  writeFileSync(answeringRecord, 'colima\n');
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(answering.env, log(), { record: answeringRecord });
    answering.has('desktop-linux', 'colima');
    expect(await readPinned(pin.pin, async () => up)).toEqual(up);
    expect(pin.context()).toBe('desktop-linux');
  });
  expect(answering.asked().filter((a) => a === 'context inspect --format {{.Name}} colima')).toHaveLength(1);
});

it.each([
  ['killed at the time limit', () => { const d = tmp(); writeFileSync(join(d, 'docker'), "#!/bin/sh\ntrap '' TERM\nexec /bin/sleep 30\n", { mode: 0o700 }); return { dir: d, env: { PATH: pathEntry(d), HOME: d } }; }, 'did not answer in 0.3 s'],
  ['a client that cannot run', () => ({ dir: tmp(), env: { PATH: '/nonexistent-fixture', HOME: tmpdir() } }), 'ENOENT'],
  ['an error that is not its word that the context is gone', () => client('', 1), 'fixture: context "gone" not found'],
  ['an answer that is not the name', () => client('Usage: docker context inspect\n'), 'named another context'],
])('a client that does not say it lacks the recorded context (%s) is held to it all the same: never the current one in its place (HB-1732)', async (_, made, why) => {
  const docker = made();
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  writeFileSync(record, 'default\n');
  const said = log();
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(docker.env, said, { record, timeoutMs: 300 });
    expect(pin.context()).toBe('default');
    expect(serviceEnvironment().DOCKER_CONTEXT).toBe('default');
    expect(await pin.pin()).toBe('held');
  });
  expect(said.info).toHaveBeenCalledExactlyOnceWith({ context: 'default', recorded: true, unchecked: expect.stringContaining(why) }, 'docker.context_pinned');
  expect(said.warn).not.toHaveBeenCalled();
  expect(readFileSync(record, 'utf8')).toBe('default\n');
}, 15_000);

it('a start that pinned nothing pins once the client names a context, into its own settings whoever asks, says so once, and holds it from then on (HB-1728)', async () => {
  const docker = contexts(['desktop-linux']);
  const said = log();
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  let pin!: Awaited<ReturnType<typeof pinDockerContext>>;
  let inStart!: () => string | undefined;
  await withServiceSettings(async () => {
    pin = await pinDockerContext(docker.env, said, { record });
    // What a child of the start would be given, whenever it is started.
    inStart = bindLiveSettings(() => serviceEnvironment().DOCKER_CONTEXT);
    expect(pin.context()).toBeUndefined();
    // Asked again while the client still names none: refused by the client itself, and not said again.
    expect(await pin.pin()).toBe('refused');
  });
  expect(said.warn).toHaveBeenCalledOnce();
  expect(inStart()).toBe(process.env.DOCKER_CONTEXT);
  docker.use('default');
  // Asked from outside the start's settings (as a request or a timer of another), and twice at once: one try.
  const [a, b] = await Promise.all([pin.pin(), pin.pin()]);
  expect([a, b]).toEqual(['held', 'held']);
  expect(pin.context()).toBe('default');
  expect(docker.asked().filter((l) => l === CURRENT_CONTEXT_ARGS.join(' '))).toHaveLength(3);
  expect(inStart()).toBe('default');
  expect(serviceEnvironment().DOCKER_CONTEXT).toBe(process.env.DOCKER_CONTEXT);
  expect(pin.env.DOCKER_CONTEXT).toBe('default');
  expect(said.info).toHaveBeenCalledExactlyOnceWith({ context: 'default', late: true }, 'docker.context_pinned');
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('default');
  // Switched later: the pin holds, and the client is not asked again.
  docker.use('desktop-linux');
  expect(await pin.pin()).toBe('held');
  expect(pin.context()).toBe('default');
  expect(inStart()).toBe('default');
  expect(docker.asked()).toHaveLength(3);
});

it('a start that pinned nothing, its record\'s context missing and the client naming no current one, looks for the record\'s first at each later ask: back, it is pinned there, not on a context made current meanwhile; the missing record is said once (HB-1734)', async () => {
  const docker = contexts(['desktop-linux']);
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  writeFileSync(record, 'colima\n# made by the last start\n');
  const said = log();
  let pin!: Awaited<ReturnType<typeof pinDockerContext>>;
  await withServiceSettings(async () => {
    pin = await pinDockerContext(docker.env, said, { record });
    expect(pin.context()).toBeUndefined();
    // Asked again, around a read, while neither is there: the client's own refusal.
    expect(await pin.pin()).toBe('refused');
  });
  const error = 'context "colima": context not found: fixture';
  expect(said.warn.mock.calls.filter(([, e]) => e === 'docker.context_recorded_missing')).toEqual([[{ record, context: 'colima', error }, 'docker.context_recorded_missing']]);
  // Colima started, and Docker Desktop made its context current meanwhile: the record's is the one pinned.
  docker.has('desktop-linux', 'colima');
  docker.use('desktop-linux');
  expect(await pin.pin()).toBe('held');
  expect(pin.context()).toBe('colima');
  expect(pin.env.DOCKER_CONTEXT).toBe('colima');
  expect(said.info).toHaveBeenCalledExactlyOnceWith({ context: 'colima', recorded: true, late: true }, 'docker.context_pinned');
  expect(said.warn).toHaveBeenCalledWith({ context: 'colima', current: 'desktop-linux' }, 'docker.context_kept');
  // The record as it was: no other context written over it.
  expect(readFileSync(record, 'utf8')).toBe('colima\n# made by the last start\n');
  // A read on it that does not answer later is not a reason to look for a missing one: none is.
  expect(await pin.pin({ unanswered: 'made-up: no answer' })).toBe('held');
  expect(pin.context()).toBe('colima');
});

it('a client that does not answer is killed at the time limit, even one that ignores SIGTERM, and nothing is pinned: a hung client never holds the boot (HB-1724)', async () => {
  const dir = tmp();
  // Ignored across exec: only SIGKILL ends it.
  writeFileSync(join(dir, 'docker'), "#!/bin/sh\ntrap '' TERM\nexec /bin/sleep 30\n", { mode: 0o700 });
  const env = { PATH: pathEntry(dir), HOME: dir };
  const said = log();
  // The test's own time limit is what a client left running would cross.
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(env, said, { timeoutMs: 300 });
    expect(pin.context()).toBeUndefined();
    // Killed: nothing learnt of the client, which is not a refusal of its own (HB-1728 review 2).
    expect(await pin.pin()).toBe('unknown');
    expect(serviceEnvironment().DOCKER_CONTEXT).toBe(process.env.DOCKER_CONTEXT);
  });
  expect(said.warn).toHaveBeenCalledWith({ error: 'docker context inspect did not answer in 0.3 s' }, 'docker.context_unpinned');
}, 15_000);

it('a command takes the context the service pinned, unless DOCKER_HOST or DOCKER_CONTEXT is set; with no record it is left as it is (HB-1728)', () => {
  const docker = contexts(['desktop-linux']);
  docker.use('desktop-linux');
  const db = join(docker.dir, 'fixture.sqlite');
  expect(serviceContextEnv(docker.env, db)).toEqual({ env: docker.env });
  writeFileSync(contextRecordPath(db), 'default\n# a note\n');
  expect(serviceContextEnv(docker.env, db)).toEqual({ env: { ...docker.env, DOCKER_CONTEXT: 'default' }, context: 'default' });
  expect(docker.asked()).toEqual(['context inspect --format {{.Name}} default']);
  for (const set of [{ DOCKER_HOST: 'unix:///fixture/other.sock' }, { DOCKER_CONTEXT: 'desktop-linux' }]) {
    const env = { ...docker.env, ...set };
    expect(serviceContextEnv(env, db)).toEqual({ env });
  }
  // Blank is not set, as the service reads it.
  expect(serviceContextEnv({ ...docker.env, DOCKER_CONTEXT: ' ' }, db).context).toBe('default');
});

it('a record naming a context the client says it lacks leaves the command on the current one, as a start of the service does, and says why and what a restart does (HB-1728, HB-1732 review)', () => {
  const docker = contexts([]);
  const db = join(docker.dir, 'fixture.sqlite');
  const record = contextRecordPath(db);
  writeFileSync(record, 'desktop-linux\n');
  const r = serviceContextEnv(docker.env, db);
  expect(r).toEqual({ env: docker.env, unusable: { context: 'desktop-linux', why: 'context "desktop-linux": context not found: fixture', record, gone: true } });
  expect(unusableContextWords(r.unusable!)).toBe(`The docker context "desktop-linux" Hatchabot's service runs its agents on (${record}) is not in the docker client now (context "desktop-linux": context not found: fixture): this goes to the docker CLI's current context instead, as a start of the service does while it is missing; the record is kept, for when it is back. If it is gone for good, set DOCKER_CONTEXT=<the context to use> in .env, then restart Hatchabot.`);
  // A first line that is no name is never handed to the client.
  writeFileSync(record, '--host=tcp://fixture.invalid\n');
  const odd = serviceContextEnv(docker.env, db);
  expect(odd).toEqual({ env: docker.env, unusable: { context: '--host=tcp://fixture.invalid', why: 'not a docker context name', record } });
  expect(unusableContextWords(odd.unusable!)).toBe(`The record of the docker context Hatchabot's service runs its agents on (${record}) names "--host=tcp://fixture.invalid", which is no docker context name: this goes to the docker CLI's current context instead, as the service's next start does, which writes down the context it pins in its place. Or set DOCKER_CONTEXT in .env.`);
  expect(docker.asked()).toEqual(['context inspect --format {{.Name}} desktop-linux']);
});

it.each([
  ['killed at the time limit', () => { const d = tmp(); writeFileSync(join(d, 'docker'), "#!/bin/sh\ntrap '' TERM\nexec /bin/sleep 30\n", { mode: 0o700 }); return { dir: d, env: { PATH: pathEntry(d), HOME: d } }; }, 'did not answer in 0.3 s'],
  ['a client that cannot run', () => ({ dir: tmp(), env: { PATH: '/nonexistent-fixture', HOME: tmpdir() } }), 'ENOENT'],
  ['an error that is not its word that the context is gone', () => client('', 1), 'fixture: context "gone" not found'],
  ['an answer that is not the name', () => client('Usage: docker context inspect\n'), 'docker context inspect answered'],
])('a command whose client does not say it lacks the recorded context (%s) goes to it all the same, as the service does, and says so (HB-1732 review)', (_, made, why) => {
  const docker = made();
  const db = join(docker.dir, 'fixture.sqlite');
  const record = contextRecordPath(db);
  writeFileSync(record, 'default\n');
  const r = serviceContextEnv(docker.env, db, 'docker', 300);
  expect(r).toEqual({ env: { ...docker.env, DOCKER_CONTEXT: 'default' }, context: 'default', unchecked: { why: expect.stringContaining(why), record } });
  expect(uncheckedContextWords('default', r.unchecked!)).toBe(`The docker client did not confirm the docker context "default" Hatchabot's service runs its agents on (${record}) (${r.unchecked!.why}): this goes to it all the same, as the service does.`);
}, 15_000);

it('a record that cannot be written takes the previous start\'s away with it, so a later start and the commands do not go back to another context, and says so (HB-1728 review)', async () => {
  const docker = contexts(['desktop-linux']);
  const said = log();
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  // The previous start wrote down Docker Engine's; this one is moved by hand (DOCKER_CONTEXT in .env) and cannot write (a full disk: here its temporary file cannot be made).
  writeFileSync(record, 'default\n');
  mkdirSync(join(`${record}.${process.pid}.tmp`, 'in-the-way'), { recursive: true });
  await withServiceSettings(() => pinDockerContext({ ...docker.env, DOCKER_CONTEXT: 'desktop-linux' }, said, { record }));
  expect(existsSync(record)).toBe(false);
  expect(said.warn).toHaveBeenCalledExactlyOnceWith({ record, error: expect.any(String) }, 'docker.context_unrecorded');
});

it('a previous record that cannot be removed either is said, with the context it names; the start goes on (HB-1728 review)', async () => {
  const docker = client('desktop-linux\n');
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  // A folder at the record's path: the rename over it fails, and so does its removal.
  mkdirSync(join(record, 'in-the-way'), { recursive: true });
  const said = log();
  await withServiceSettings(async () => expect((await pinDockerContext(docker.env, said, { record })).context()).toBe('desktop-linux'));
  // Not a record to prefer (HB-1732): said, then the write and the removal that failed.
  expect(said.warn).toHaveBeenCalledTimes(2);
  expect(said.warn).toHaveBeenCalledWith({ record, error: 'not a regular file' }, 'docker.context_record_unusable');
  expect(said.warn).toHaveBeenLastCalledWith({ record, error: expect.any(String), removeError: expect.any(String) }, 'docker.context_unrecorded');
  // What the events list says, for each way it can go.
  expect(eventLabel('docker.context_unrecorded', { record, error: 'ENOSPC: no space left on device' })).toBe("the Docker context could not be written down for Hatchabot's commands and the nightly backup (ENOSPC: no space left on device): its commands and the nightly backup follow the docker CLI's current context, or DOCKER_CONTEXT in .env");
  expect(eventLabel('docker.context_unrecorded', { record, error: 'ENOSPC: no space left on device', removeError: 'EACCES: permission denied', kept: 'default' })).toBe(`the Docker context could not be written down for Hatchabot's commands and the nightly backup (ENOSPC: no space left on device), and the record an earlier start left (${record}) could not be removed (EACCES: permission denied): its commands and the nightly backup go to the context "default" it names, which may not be the service's, until it is removed by hand or DOCKER_CONTEXT is set in .env`);
  expect(eventLabel('docker.context_unrecorded', { record, removeError: 'EACCES: permission denied' })).toBe(`Hatchabot pinned no Docker context, and the record an earlier start left (${record}) could not be removed (EACCES: permission denied): its commands and the nightly backup go to what it names, which may not be the service's, until it is removed by hand or DOCKER_CONTEXT is set in .env`);
});

it('the record is read only from a regular file of at most a few KB: a FIFO, a link or a large file there is said, never waited on or read whole (HB-1728 review)', () => {
  const docker = contexts(['desktop-linux']);
  const db = join(docker.dir, 'fixture.sqlite');
  const record = contextRecordPath(db);
  execFileSync('mkfifo', [record]);
  // A FIFO with no writer: an open that waited would hold this test until its time limit.
  expect(readContextRecord(record)).toEqual({ unreadable: 'not a regular file' });
  expect(serviceContextEnv(docker.env, db)).toEqual({ env: docker.env, unusable: { context: '', why: 'not a regular file', record } });
  expect(unusableContextWords({ context: '', why: 'not a regular file', record })).toBe(`The record of the docker context Hatchabot's service runs its agents on (${record}) cannot be read (not a regular file): this goes to the docker CLI's current context instead, as the service's next start does, which writes down the context it pins in its place. Or set DOCKER_CONTEXT in .env.`);
  rmSync(record);
  const target = join(docker.dir, 'elsewhere');
  writeFileSync(target, 'default\n');
  symlinkSync(target, record);
  expect(readContextRecord(record)).toEqual({ unreadable: 'not a regular file' });
  rmSync(record);
  writeFileSync(record, `default\n${'#'.repeat(CONTEXT_RECORD_MAX)}\n`);
  expect(readContextRecord(record)).toEqual({ unreadable: `larger than ${CONTEXT_RECORD_MAX} bytes` });
  // Nothing was handed to the client.
  expect(docker.asked()).toEqual([]);
  writeFileSync(record, 'default\n');
  expect(readContextRecord(record)).toEqual({ named: 'default' });
}, 15_000);

it('a temporary file left at the write\'s name, even a link, is replaced, never written through (HB-1728 review)', async () => {
  const docker = client('default\n');
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  const elsewhere = join(docker.dir, 'not-the-record');
  writeFileSync(elsewhere, 'untouched\n');
  symlinkSync(elsewhere, `${record}.${process.pid}.tmp`);
  const said = log();
  await withServiceSettings(() => pinDockerContext(docker.env, said, { record }));
  expect(readFileSync(elsewhere, 'utf8')).toBe('untouched\n');
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('default');
  expect(said.warn).not.toHaveBeenCalled();
});

/**
 * A docker client whose current context is `name` (a context asked by name
 * is named back), and whose Docker lists the volumes in the file `volumes`,
 * one a line, or does not answer while the file `down` is there (HB-1733).
 * Each ask is logged with the DOCKER_CONTEXT it was made with.
 */
function volumesClient(name: string) {
  const dir = tmp();
  const asked = join(dir, 'asked'), vols = join(dir, 'volumes'), down = join(dir, 'down'), hang = join(dir, 'hang-current');
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
echo "$DOCKER_CONTEXT|$*" >> '${asked}'
# The ask for the current context never answers (a starved boot) while the file says so.
if [ "$1 $2" = 'context inspect' ] && [ -z "$5" ] && [ -f '${hang}' ]; then trap '' TERM; exec /bin/sleep 30; fi
if [ "$1 $2" = 'context inspect' ]; then echo "\${5:-${name}}"; exit 0; fi
if [ "$1 $2" = 'volume ls' ]; then
  [ ! -f '${down}' ] || { echo 'Cannot connect to the Docker daemon at unix:///fixture.sock. Is the docker daemon running?' >&2; exit 1; }
  [ ! -f '${vols}' ] || { while read -r v; do echo "$v"; done < '${vols}'; }
fi
exit 0
`, { mode: 0o700 });
  return {
    dir, env: { PATH: pathEntry(dir), HOME: dir } as NodeJS.ProcessEnv,
    volumes: (...names: string[]) => writeFileSync(vols, names.map((n) => `${n}\n`).join('')),
    down: () => writeFileSync(down, ''),
    /** The ask for the current context hangs (true) or answers again (false). */
    hangCurrent: (on: boolean) => (on ? writeFileSync(hang, '') : rmSync(hang, { force: true })),
    asked: () => (existsSync(asked) ? readFileSync(asked, 'utf8').split('\n').filter(Boolean) : []),
  };
}
const AGENT_VOLUMES = ['hatchabot-kitchen-1-vol', 'hatchabot-garden-2-vol'];

it('a first start whose Docker answers with none of the agents the database names writes no record: the context is pinned for this run only, and said (HB-1733)', async () => {
  const docker = volumesClient('desktop-linux');
  docker.volumes('hatchabot-other-9-vol');
  const said = log();
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(docker.env, said, { record, agentVolumes: () => AGENT_VOLUMES });
    expect(pin.context()).toBe('desktop-linux');
    expect(serviceEnvironment().DOCKER_CONTEXT).toBe('desktop-linux');
  });
  expect(existsSync(record)).toBe(false);
  expect(said.warn).toHaveBeenCalledExactlyOnceWith({ record, context: 'desktop-linux', agents: 2 }, 'docker.context_record_withheld');
  expect(eventLabel('docker.context_record_withheld', { context: 'desktop-linux', agents: 2 })).toBe('the Docker on the context "desktop-linux" this start went to has none of the 2 agents of this machine the database names, neither container nor volume, so it is not written down: this run goes there, and the next start looks again. Hatchabot holds the agents until their Docker is the one it runs on: set DOCKER_CONTEXT=<the context that has them> in .env and restart Hatchabot (hatchabot doctor helps find it)');
  // Its volumes were asked of the Docker pinned, by its context.
  expect(docker.asked()).toEqual(['|context inspect --format {{.Name}}', 'desktop-linux|volume ls --format {{.Name}}']);
});

it.each([
  ['one of the agents\' volumes is there', (d: ReturnType<typeof volumesClient>) => d.volumes('hatchabot-garden-2-vol'), AGENT_VOLUMES, true],
  ['the database names no agent here', (d: ReturnType<typeof volumesClient>) => d.volumes(), [], false],
  ['Docker does not answer (nothing says the agents are elsewhere)', (d: ReturnType<typeof volumesClient>) => d.down(), AGENT_VOLUMES, true],
] as const)('a first start writes its record as before when %s (HB-1733)', async (_what, set, volumes, asks) => {
  const docker = volumesClient('default');
  set(docker);
  const said = log();
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  await withServiceSettings(() => pinDockerContext(docker.env, said, { record, agentVolumes: () => [...volumes] }));
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('default');
  expect(said.warn).not.toHaveBeenCalled();
  expect(docker.asked().some((a) => a.endsWith('|volume ls --format {{.Name}}'))).toBe(asks);
});

it('a record already there is not judged by the agents\' volumes: the start keeps to it, and DOCKER_CONTEXT set is written down as before (HB-1733)', async () => {
  const docker = volumesClient('desktop-linux');
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  writeFileSync(record, 'default\n', { mode: 0o600 });
  const said = log();
  await withServiceSettings(() => pinDockerContext(docker.env, said, { record, agentVolumes: () => AGENT_VOLUMES }));
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('default');
  expect(docker.asked().filter((a) => a.includes('volume'))).toEqual([]);
  // The owner's move, by name in .env: written down whatever is there.
  rmSync(record);
  await withServiceSettings(() => pinDockerContext({ ...docker.env, DOCKER_CONTEXT: 'desktop-linux' }, said, { record, agentVolumes: () => AGENT_VOLUMES }));
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('desktop-linux');
  expect(docker.asked().filter((a) => a.includes('volume'))).toEqual([]);
  expect(said.warn.mock.calls.map((c) => c[1])).toEqual(['docker.context_kept']);
});

it.each([
  ['none of the agents\' volumes', [] as string[], false],
  ['one of them', ['hatchabot-garden-2-vol'], true],
] as const)('a late pin (the first ask killed at the start\'s time limit) on a Docker with %s is judged as a first start\'s is (HB-1733 review 1 #2)', async (_what, there, written) => {
  const docker = volumesClient('desktop-linux');
  docker.volumes(...there);
  docker.hangCurrent(true);
  const said = log();
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  await withServiceSettings(async () => {
    const pin = await pinDockerContext(docker.env, said, { record, agentVolumes: () => AGENT_VOLUMES, timeoutMs: 300 });
    expect(pin.context()).toBeUndefined();
    docker.hangCurrent(false);
    // The next read of the daemon pins it late.
    expect(await pin.pin()).toBe('held');
    expect(pin.context()).toBe('desktop-linux');
  });
  expect(said.warn.mock.calls.map((c) => c[1])).toEqual(written ? ['docker.context_unpinned'] : ['docker.context_unpinned', 'docker.context_record_withheld']);
  if (written) expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('desktop-linux');
  else {
    expect(existsSync(record)).toBe(false);
    expect(said.warn).toHaveBeenLastCalledWith({ record, context: 'desktop-linux', agents: 2, late: true }, 'docker.context_record_withheld');
  }
});

it('a record there that the start could not use is replaced as before, not judged by the agents\' volumes (HB-1733 review 1 #2)', async () => {
  const docker = volumesClient('desktop-linux');
  const record = contextRecordPath(join(docker.dir, 'fixture.sqlite'));
  writeFileSync(record, '../not a context\n', { mode: 0o600 });
  const said = log();
  await withServiceSettings(() => pinDockerContext(docker.env, said, { record, agentVolumes: () => AGENT_VOLUMES }));
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('desktop-linux');
  expect(said.warn.mock.calls.map((c) => c[1])).toEqual(['docker.context_record_unusable']);
  expect(docker.asked().filter((a) => a.includes('volume'))).toEqual([]);
});
