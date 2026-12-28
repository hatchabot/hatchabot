/**
 * An agent's SQLite databases in a backup set (HB-2134): its conversations are
 * in one, and it goes on writing while its volume is archived. tar read a file
 * that SQLite was folding its write-ahead log into, and the copy was part old
 * and part new: a damaged database, in a set that said complete.
 *
 * The real scripts/backup-volumes.sh in a sandbox (temp HOME, a PATH of
 * shims): docker is a shim that runs the script's own command on a temp
 * folder, with this machine's Node as the image's. The agent is a second
 * process that writes to a real database with OpenClaw's settings (WAL).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { fixtureBin, fixtureToolPath, readerHome, scriptEnv, shellWord } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';
import { readSetStatus } from '../src/orchestrator/backups/backupFiles.js';

const dirs: string[] = [];
const children: Array<ReturnType<typeof spawn>> = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const VOL = 'hatchabot-kitchen-1-vol', OTHER = 'hatchabot-garden-2-vol';
const TALKS = '.openclaw/agents/kitchen/agent/openclaw-agent.sqlite';
const HELPER = readFileSync('scripts/volume-databases.cjs', 'utf8');
const MODULES = join(dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json')), '..');
const EXCLUDES = ['--anchored', '--exclude=./.openclaw/cache/control-ui-assets', '--exclude=./.openclaw/tmp', '--exclude=./.npm', '--exclude=./.cache/pip'];

/** An install with one agent, on this machine or on a runner, and its volume, a folder; and another agent here. */
function install({ runner = false, other = false } = {}) {
  const root = readerHome('hb-livedb-');
  dirs.push(root);
  const home = join(root, 'home'), repo = join(root, 'install'), backups = join(root, 'backups'), volume = join(root, 'vols', VOL);
  for (const d of [home, join(repo, 'scripts'), join(repo, 'data'), volume]) mkdirSync(d, { recursive: true });
  for (const f of ['backup-volumes.sh', 'backup-owner.sh', 'service-env.sh', 'volume-databases.cjs']) writeFileSync(join(repo, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o755 });
  writeFileSync(join(repo, '.' + 'env'), 'HATCHABOT_SECRET_KEY=not-a-real-key\n');
  const registry = new Database(join(repo, 'data', 'hatchabot.sqlite'));
  registry.exec("CREATE TABLE hosts (id TEXT, settings TEXT); CREATE TABLE agents (id TEXT, state TEXT, runtime_ref TEXT, host_id TEXT)");
  registry.prepare('INSERT INTO hosts VALUES (?, ?)').run('laptop', JSON.stringify({ dockerHost: 'ssh://laptop.test' }));
  registry.prepare("INSERT INTO agents VALUES ('a1', 'RUNNING', 'docker://hatchabot-kitchen-1', ?)").run(runner ? 'laptop' : 'local');
  if (other) {
    registry.exec("INSERT INTO agents VALUES ('a2', 'RUNNING', 'docker://hatchabot-garden-2', 'local')");
    mkdirSync(join(root, 'vols', OTHER));
  }
  registry.close();
  const bin = fixtureBin(root, dirs);
  const path = fixtureToolPath(bin, ['awk', 'bash', 'basename', 'cat', 'chmod', 'chown', 'cut', 'date', 'dirname', 'env', 'find', 'grep', 'gzip', 'head', 'id', 'ls', 'mkdir',
    'mktemp', 'mv', 'node', 'rm', 'rmdir', 'sed', 'seq', 'sh', 'sleep', 'sort', 'tar', 'touch', 'tr', 'true', 'uname', 'wc', 'timeout']);
  writeFileSync(join(bin, 'docker'), `#!/usr/bin/env bash
here=${shellWord(root)}
echo "$*" >> "$here/docker.log"
if [ "$1" = -H ]; then shift 2; far=1; fi
case "$1 $2" in
  "volume ls") printf '%s\\n' ${[...(runner ? [] : [VOL]), ...(other ? [OTHER] : [])].join(' ')}; exit 0 ;;
  "volume inspect") echo ${VOL}; exit 0 ;;
  "container inspect") [ -f "$here/no-container" ] || echo sha256:made-up; exit 0 ;;
  "image inspect") exit 0 ;;
  "info --format") echo '[name=seccomp name=cgroupns]'; exit 0 ;;
  "run "*) ;;
  *) exit 0 ;;
esac
# An image with no Node, or with one from before node:sqlite.
node=node; if [ -f "$here/no-node" ]; then node=no-such-node; fi
if [ -f "$here/old-node" ]; then export NODE_OPTIONS=--no-experimental-sqlite; fi
touch "$here/copying"
out=""; vol=""
for a in "$@"; do case "$a" in *:/out) out="\${a%%:/out}" ;; *:/data:ro|*:/vol:ro) vol="\${a%%:*}" ;; esac; done
n=$(( $(cat "$here/tries-$vol" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$here/tries-$vol"
# As timeout ends it, once its hour is up.
if [ -f "$here/hangs" ]; then exit 124; fi
# The second try waits for the agent to finish what it was writing.
if [ "$n" = 2 ] && [ -f "$here/finishes" ]; then while [ ! -f "$here/finished" ]; do sleep 0.05; done; fi
if [ -n "$far" ]; then
  # The runner's half: the image's own command, or alpine's tar. /vol is the folder.
  while [ "$1" != sh ] && [ "$1" != tar ]; do shift; done
  args=(); for a in "$@"; do [ "$a" != /vol ] || a="$here/vols/$vol"; args+=("\${a/#exec node /exec $node }"); done
  exec "\${args[@]}"
fi
cmd="\${@: -1}"; cmd="\${cmd/ node --/" $node --"}"; cmd="\${cmd//\\/out\\//$out/}"; cmd="\${cmd//-C \\/data /-C $here/vols/$vol }"
exec bash -c "$cmd"
`, { mode: 0o755 });
  const env = scriptEnv(home, path, { TMPDIR: root, HATCHABOT_BACKUP_DIR: backups, HATCHABOT_PREFIX: 'hatchabot', NODE_PATH: MODULES, NODE_V8_COVERAGE: '' });
  const backUp = async () => {
    const c = spawn('bash', [join(repo, 'scripts', 'backup-volumes.sh')], { env });
    let out = '';
    c.stdout.on('data', d => { out += d; });
    c.stderr.on('data', d => { out += d; });
    const status = await new Promise(resolve => c.on('close', resolve));
    const today = readdirSync(backups).filter(d => /^20\d\d-/.test(d)).sort().pop()!;
    const set = join(backups, today), archive = join(set, `${VOL}.tgz`);
    return { status, out, set, archive, record: JSON.parse(readFileSync(join(set, 'backup-status.json'), 'utf8')) };
  };
  const flag = (name: string) => writeFileSync(join(root, name), '');
  return { root, volume, backups, backUp, flag, tries: () => Number(readFileSync(join(root, `tries-${VOL}`), 'utf8')) };
}
type Install = ReturnType<typeof install>;

function database(volume: string, name: string, fill: (db: InstanceType<typeof Database>) => void = () => {}) {
  const file = join(volume, name);
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE events(id INTEGER PRIMARY KEY, session INTEGER, body TEXT); CREATE INDEX by_session ON events(session, id)');
  db.prepare('INSERT INTO events(session, body) VALUES (1, ?)').run('Good morning');
  fill(db);
  db.close();
  return file;
}
/** `mb` MB of made-up messages. */
const messages = (mb: number) => (db: InstanceType<typeof Database>) => {
  const put = db.prepare('INSERT INTO events(session, body) VALUES (?, ?)');
  db.transaction(() => { for (let i = 0; i < mb * 256; i++) put.run(i % 40, randomBytes(3000).toString('base64')); })();
};

/** The agent, a process of its own with `file` open: it runs `code` (with db, put, seen(name) and tell(name)), then stays. */
async function agentAtWork(w: Install, file: string, code: string) {
  const c = spawn(process.execPath, ['-e', `
    const Database = require('better-sqlite3'), fs = require('node:fs'), { randomBytes } = require('node:crypto');
    const db = new Database(${JSON.stringify(file)});
    const here = ${JSON.stringify(w.root)} + '/', seen = name => fs.existsSync(here + name), tell = name => fs.writeFileSync(here + name, '');
    const when = (name, then) => { const t = setInterval(() => { if (seen(name)) { clearInterval(t); then(); } }, 5); };
    const put = db.prepare('INSERT INTO events(session, body) VALUES (?, ?)');
    ${code}
    setInterval(() => db.open, 1000); // named, or it is collected, and closed
    tell('agent-up');
  `], { env: { PATH: '/usr/bin:/bin', NODE_PATH: MODULES }, stdio: ['ignore', 'inherit', 'inherit'] });
  children.push(c);
  await until('the agent to be at work', () => existsSync(join(w.root, 'agent-up')));
}
/** Six photos sent to it, a tenth of a second apart, from the moment its volume is being copied. */
const PHOTOS = `
  db.pragma('wal_autocheckpoint = 1000'); db.pragma('synchronous = NORMAL');
  put.run(1, 'a first word'); // its log is open, as a running agent's is
  when('copying', () => { let n = 0; const t = setInterval(() => { put.run(n % 40, randomBytes(900_000).toString('base64')); if (++n === 6) clearInterval(t); }, 100); });`;
/** Half-way through a long write, the pages it has done already in the file and no journal to undo them: any copy made now is damaged. */
const HALF_WRITTEN = `
  db.pragma('journal_mode = MEMORY'); db.pragma('cache_size = 5');
  db.exec('BEGIN EXCLUSIVE; DELETE FROM events WHERE id % 3 = 0');
  for (let i = 0; i < 400; i++) put.run(i % 7, 'x'.repeat(3000));
  when('copying', () => { fs.rmSync(here + 'copying'); when('copying', () => { if (seen('finishes')) { db.exec('COMMIT'); db.close(); tell('finished'); } }); });`;

/** What a restore of the archive gives the agent: its database as SQLite finds it there. */
function restored(w: Install, archive: string, name = TALKS) {
  const to = join(w.root, `restored-${readdirSync(w.root).length}`);
  mkdirSync(to);
  execFileSync('tar', ['xzf', archive, '-C', to]);
  const beside = readdirSync(dirname(join(to, name))).filter(f => f !== name.split('/').pop());
  const db = new Database(join(to, name));
  const tries = (what: () => unknown) => { try { return what(); } catch (err) { return (err as Error).message; } };
  try {
    return {
      check: (db.pragma('integrity_check(4)') as Array<{ integrity_check: string }>).map(r => r.integrity_check).join('\n'),
      // The agent goes on in its conversations: reads them, and writes the next message.
      reads: tries(() => { for (const row of db.prepare('SELECT body FROM events ORDER BY id').iterate()) void row; return 'every message'; }),
      writes: tries(() => { for (let s = 0; s < 40; s++) db.prepare('INSERT INTO events(session, body) VALUES (?, ?)').run(s, 'Good night'); return 'the next message'; }),
      beside,
    };
  } finally { db.close(); }
}
const WHOLE = { check: 'ok', reads: 'every message', writes: 'the next message', beside: [] };

describe("an agent's conversations are whole in a set taken while it writes (HB-2134)", () => {
  it.each([['on this machine', false], ['on a runner', true]])('%s, given six photos during the copy; so is a database of its own in its workspace', async (_, runner) => {
    const w = install({ runner });
    const file = database(w.volume, TALKS, messages(40));
    database(w.volume, '.openclaw/workspace/recipes [old].db', messages(1));
    await agentAtWork(w, file, PHOTOS);
    const ran = await w.backUp();
    expect(ran.status, ran.out).toBe(0);
    expect(readSetStatus(ran.set)).toMatchObject({ complete: true, failedVolumes: [], captured: [VOL] });
    expect(ran.record, ran.out).toMatchObject({ liveDatabases: [], damaged: [] });
    expect(w.tries()).toBe(1);
    expect(restored(w, ran.archive)).toEqual(WHOLE);
    expect(restored(w, ran.archive, '.openclaw/workspace/recipes [old].db')).toEqual(WHOLE);
  }, 60_000);

  it('a volume with no database is the archive it was before, byte for byte', async () => {
    const w = install();
    for (const [name, text] of [['.openclaw/openclaw.json', '{}'], ['.openclaw/agents/kitchen/sessions/s1.jsonl', '{"role":"user"}\n'], ['.openclaw/tmp/scratch', 'x'], ['.npm/cached', 'x'],
      ['.openclaw/workspace/not-one.sqlite', 'only its name'.padEnd(512)], ['.openclaw/workspace/projects/.npm/kept', 'x']] as const) {
      mkdirSync(dirname(join(w.volume, name)), { recursive: true });
      writeFileSync(join(w.volume, name), text);
    }
    const ran = await w.backUp();
    expect(ran.status, ran.out).toBe(0);
    execFileSync('tar', ['czf', join(w.root, 'before.tgz'), ...EXCLUDES, '-C', w.volume, '.']);
    expect(readFileSync(ran.archive).equals(readFileSync(join(w.root, 'before.tgz')))).toBe(true);
    expect(ran.record, ran.out).toMatchObject({ state: 'complete', captured: [VOL], liveDatabases: [] });
  });
});

describe('a database that cannot be snapshotted is copied as before, and the record says so', () => {
  it.each([['has no Node', 'no-node'], ["has a Node from before SQLite's snapshots", 'old-node']])('when the image %s', async (_, flag) => {
    const w = install();
    database(w.volume, TALKS);
    w.flag(flag);
    const ran = await w.backUp();
    expect(ran.status, ran.out).toBe(0);
    expect(ran.record, ran.out).toMatchObject({ state: 'complete', failed: 0, captured: [VOL], liveDatabases: [VOL], damaged: [] });
    expect(restored(w, ran.archive)).toMatchObject({ check: 'ok', reads: 'every message' });
  });

  it('on a runner where the agent has no container, or whose image cannot', async () => {
    for (const flag of ['no-container', 'no-node']) {
      const w = install({ runner: true });
      database(w.volume, TALKS);
      w.flag(flag);
      const ran = await w.backUp();
      expect(ran.status, ran.out).toBe(0);
      expect(readFileSync(join(w.root, 'docker.log'), 'utf8')).toMatch(/-v hatchabot-kitchen-1-vol:\/vol:ro alpine tar cz --exclude=\S+/);
      expect(ran.record, ran.out).toMatchObject({ state: 'complete', captured: [VOL], liveDatabases: [VOL] });
      expect(restored(w, ran.archive)).toMatchObject({ check: 'ok' });
    }
  });

  it('but not on a runner whose Docker hung for the hour it had: the run goes on, not for another hour', async () => {
    const w = install({ runner: true });
    database(w.volume, TALKS);
    w.flag('hangs');
    const ran = await w.backUp();
    expect([ran.status, w.tries()], ran.out).toEqual([1, 1]);
    expect(ran.out).toContain(`${VOL} on laptop.test failed (exit 124) — not in this set`);
    expect(ran.record, ran.out).toMatchObject({ state: 'incomplete', failedVolumes: [VOL], captured: [] });
  });

  it('when another program holds it locked, and there is one it could not have read anyway', async () => {
    const w = install();
    const file = database(w.volume, TALKS);
    // Not a database but for its first bytes: the agent's own, and no fault of the backup.
    mkdirSync(join(w.volume, '.openclaw/workspace'), { recursive: true });
    writeFileSync(join(w.volume, '.openclaw/workspace/broken.db'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4080, 7)]));
    await agentAtWork(w, file, "db.pragma('locking_mode = EXCLUSIVE'); put.run(1, 'mine alone');");
    const ran = await w.backUp();
    expect(ran.status, ran.out).toBe(0);
    expect(ran.record, ran.out).toMatchObject({ state: 'complete', captured: [VOL], liveDatabases: [VOL], damaged: [] });
    expect(ran.out).toContain(`copied as the agent had it open, not as a snapshot: ./${TALKS}: database is locked`);
    expect(ran.out).toContain('this database is damaged in the agent itself: ./.openclaw/workspace/broken.db: ');
    expect(restored(w, ran.archive)).toMatchObject({ check: 'ok', reads: 'every message' });
  }, 30_000);

  it('when the disk has no room for a copy beside the archive', () => {
    const w = install();
    database(w.volume, TALKS);
    const at = join(w.root, 'a.tgz');
    const run = spawnSync(process.execPath, ['--no-warnings', '-e', `require('node:fs').statfsSync = () => ({ bavail: 1000, bsize: 4096 });${HELPER}`, 'archive', at, ...EXCLUDES, '-C', w.volume, '.'], { encoding: 'utf8', env: { TMPDIR: w.root } });
    expect({ status: run.status, said: run.stderr }).toEqual({ status: 0, said: `@db live ./${TALKS}: too little room for a copy\n@db done\n` });
    expect(restored(w, at)).toMatchObject({ check: 'ok' });
  });
});

describe('a copy that came out damaged', () => {
  it('is taken once more, and is whole then', async () => {
    const w = install();
    const file = database(w.volume, TALKS, messages(2));
    w.flag('finishes');
    await agentAtWork(w, file, HALF_WRITTEN);
    const ran = await w.backUp();
    expect(ran.status, ran.out).toBe(0);
    expect(w.tries()).toBe(2);
    expect(ran.record, ran.out).toMatchObject({ state: 'complete', captured: [VOL], damaged: [] });
    expect(restored(w, ran.archive)).toMatchObject({ check: 'ok', reads: 'every message' });
  }, 60_000);

  it('twice is in the set and named as not whole; the older whole one is kept, and the rest pruned as ever', async () => {
    const w = install({ other: true });
    // Past their days: one more that is not whole, the newest whole copy, and one nothing needs.
    for (const [day, damaged] of [['2020-01-03', true], ['2020-01-02', false], ['2020-01-01', false]] as const) {
      const set = join(w.backups, day);
      mkdirSync(set, { recursive: true });
      writeFileSync(join(set, `${VOL}.tgz`), 'an older copy');
      writeFileSync(join(set, 'backup-status.json'), JSON.stringify({ state: damaged ? 'incomplete' : 'complete', captured: damaged ? [] : [VOL], damaged: damaged ? [VOL] : [] }));
      utimesSync(set, new Date(day), new Date(day));
    }
    const file = database(w.volume, TALKS, messages(2));
    await agentAtWork(w, file, HALF_WRITTEN);
    database(w.volume, '.openclaw/workspace/recipes.db');
    const ran = await w.backUp();
    expect(ran.status, ran.out).toBe(1);
    expect(w.tries()).toBe(2);
    expect(ran.out).toContain(`${VOL}: a database in it came out damaged twice, so this copy is not whole: ./${TALKS}: `);
    expect(readSetStatus(ran.set)).toMatchObject({ complete: false, failedVolumes: [VOL], damaged: [VOL], captured: [OTHER] });
    expect(readdirSync(w.backups).sort()).toEqual(['2020-01-02', ran.set.split('/').pop()]);
    // All else it holds is there.
    expect(restored(w, ran.archive, '.openclaw/workspace/recipes.db')).toEqual(WHOLE);
  }, 60_000);
});

it('a link put in place of a database, to a file outside the volume, is not followed', () => {
  const w = install();
  const outside = database(w.root, 'registry.sqlite');
  symlinkSync(outside, join(w.volume, 'mine.sqlite'));
  const ask = (work: string) => spawnSync(process.execPath, ['--no-warnings', '-e', HELPER, work], {
    encoding: 'utf8', input: JSON.stringify([{ name: 'mine.sqlite', from: join(w.volume, 'mine.sqlite'), to: join(w.root, 'copy'), size: 4096 }]),
  }).stdout;
  expect(ask('snapshots')).toBe('["mine.sqlite",{"failed":"it was replaced"}]\n');
  expect(existsSync(join(w.root, 'copy'))).toBe(false);
});
