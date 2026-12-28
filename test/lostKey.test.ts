import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import Database from 'better-sqlite3';
import { copyRuntimePins } from './helpers/runtimePinsFixture.js';
import { installFixtureDoctor } from './helpers/doctorRepair.js';
import { fixtureBin, scriptEnv } from './helpers/scriptEnv.js';
import { start } from '../src/index.js';
import { ownerMark } from '../src/orchestrator/backups/backupFiles.js';
import { lostKey, lostKeySteps } from '../src/orchestrator/backups/lostKey.js';
import { LocalSecretStore } from '../src/secrets/localSecretStore.js';
import { Store } from '../src/store/store.js';

vi.setConfig({ testTimeout: 90_000 });

/**
 * HB-2190. The key in .env is all that reads the credentials in the database.
 * With .env or its key line gone, the doctor, the service's start and the
 * setup scripts told people to make a new one, which lost all of them, while
 * last night's backup set held the right key. Here a person does what each
 * now prints, to the letter, on a made-up install in a sandbox.
 */
const STORED = 'made-up-bot-credential';
/** A port nothing listens on: the doctor here never asks this machine's own Hatchabot. */
const NOWHERE = 'http://127.0.0.1:9';
const dirs: string[] = [];
/** All that was printed on each install made here, and its key: whatever a test is about, no part of the key may be in it. */
const printed: Array<{ said: string[]; key: string }> = [];
afterEach(() => {
  vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const { said, key } of printed.splice(0)) for (const out of said) for (let i = 0; i + 8 <= key.length; i++) expect(out).not.toContain(key.slice(i, i + 8));
});

const keyOf = (value: string) => LocalSecretStore.keyFromEnv({ HATCHABOT_SECRET_KEY: value });
const day = (ago: number) => { const d = new Date(Date.now() - ago * 86_400_000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** The database of a working install, with one credential stored under `key`; none for `undefined`. */
async function database(file: string, key: string | undefined) {
  mkdirSync(join(file, '..'), { recursive: true });
  const handle = new Database(file), store = new Store(handle);
  if (key) await new LocalSecretStore(store.rawDb(), keyOf(key)).put('made-up-bot', STORED);
  handle.close();
}
/** A backup set as backup-volumes.sh leaves it, with `key` as its saved one. */
function backupSet(folder: string, ago: number, key: string, db?: string) {
  const dir = join(folder, day(ago));
  mkdirSync(dir, { recursive: true });
  if (db) copyFileSync(db, join(dir, 'hatchabot.sqlite'));
  writeFileSync(join(dir, 'secret-key.env'), `HATCHABOT_SECRET_KEY="${key}"\n`);
  writeFileSync(join(dir, '.backup-owner'), ownerMark(key)!);
  const at = new Date(Date.now() - ago * 86_400_000).toISOString();
  writeFileSync(join(dir, 'backup-status.json'), JSON.stringify({ state: 'complete', startedAt: at, finishedAt: at, captured: [] }));
  return dir;
}

/** An install with the real doctor and setup scripts, the steps around them as shims that note they ran. */
async function install(o: { stored?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hb lost-key-')); dirs.push(root); // a space, as a person's folder may have
  const app = join(root, 'hatchabot'), home = join(root, 'home'), key = randomBytes(32).toString('hex');
  for (const d of [join(app, 'scripts'), join(app, 'docker'), join(app, 'data'), home]) mkdirSync(d, { recursive: true });
  const bin = fixtureBin(root, dirs);
  installFixtureDoctor(app, bin);
  copyRuntimePins(app);
  for (const s of ['setup-host.sh', 'service-env.sh', 'env-sync.ts', 'lost-key.ts']) copyFileSync(join('scripts', s), join(app, 'scripts', s));
  writeFileSync(join(app, 'docker', 'Dockerfile.runtime'), 'ARG OPENCLAW_VERSION=2026.9.8\n');
  const shim = (dir: string, name: string, body: string) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  for (const s of ['ensure-deps.sh', 'link-cli.sh', 'launchd-plist.sh', 'first-run-link.sh', 'build-runtime-image.sh', 'install-service.sh', 'upgrade-step.sh', 'restart.sh']) shim(join(app, 'scripts'), s, `echo ${s} >> ran.log`);
  shim(bin, 'docker', 'case "$1 $2" in "image inspect") case "$*" in *--format*) echo 2026.9.8 ;; esac ;; esac\nexit 0');
  for (const s of ['systemctl', 'tailscale', 'journalctl']) shim(bin, s, 'exit 1');
  shim(bin, 'uname', 'echo Linux');
  symlinkSync(process.execPath, join(bin, 'node'));
  const db = join(app, 'data', 'hatchabot.sqlite'), backups = join(home, 'hatchabot-backups'), envFile = join(app, '.env');
  await database(db, o.stored === false ? undefined : key);

  const said: string[] = []; printed.push({ said, key });
  /** Typed in the person's home, not in the install's folder: what is printed works from anywhere. */
  const run = (command: string, extra: Record<string, string> = {}) => {
    const r = spawnSync('bash', ['-c', command], { cwd: home, encoding: 'utf8', input: '', timeout: 60_000, env: scriptEnv(home, `${bin}:/usr/bin:/bin`, { HATCHABOT_TAILSCALE_BIN: join(bin, 'no-tailscale'), ...extra }) });
    if (r.error) throw r.error;
    said.push(r.stdout + r.stderr);
    expect(existsSync(join(home, '.env'))).toBe(false);
    return r;
  };
  const script = (name: string, extra?: Record<string, string>) => run(`'${join(app, 'scripts', name)}'`, extra);
  /** `hatchabot doctor`'s own lines, as it prints them (--json has the same ones). */
  const doctor = () => (JSON.parse(run(`hatchabot doctor --json --url ${NOWHERE}`).stdout) as { lines: Array<{ level: string; text: string; fix?: string }> }).lines;
  /** What the service, started on the .env there now, reads of the credential. */
  const credential = async () => {
    const handle = new Database(db);
    try { return await new LocalSecretStore(handle, LocalSecretStore.keyFromEnv(parseEnv(readFileSync(envFile, 'utf8')) as NodeJS.ProcessEnv)).get('made-up-bot').catch((e: Error) => e.message); }
    finally { handle.close(); }
  };
  const ran = () => (existsSync(join(app, 'ran.log')) ? readFileSync(join(app, 'ran.log'), 'utf8').split('\n').filter(Boolean) : []);
  return { app, key, db, backups, envFile, run, script, doctor, credential, ran, said };
}
/** The commands a text says to run, as a person copies them: the whole of a line. The last is the way on. */
const commandsIn = (text: string) => [...text.matchAll(/:\n +(cd .+)$/gm)].map((m) => m[1]!);
const commandIn = (text: string) => commandsIn(text).at(-1)!;
const aboutKey = (lines: Array<{ text: string }>) => lines.filter((l) => /\.env|SECRET_KEY|credential/.test(l.text) && !/PUBLIC_URL|password/i.test(l.text));

describe('the key is gone, the database is not, and a backup set has the key: what each text says to run brings it back', () => {
  it('.env is gone: the doctor', async () => {
    const h = await install();
    const set = backupSet(h.backups, 1, h.key, h.db);
    const line = h.doctor().find((l) => l.text.startsWith('.env is missing'))!;
    expect(line).toMatchObject({ level: 'fail', text: expect.stringContaining('holds stored credentials (1: bot tokens, AI keys, sign-ins)') });
    expect(line.fix).toContain(join(set, 'secret-key.env'));
    const r = h.run(commandIn(line.fix!));
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(await h.credential()).toBe(STORED);
    // One key line in force, and it is a whole .env: how people sign in, too.
    expect(readFileSync(h.envFile, 'utf8').match(/^HATCHABOT_SECRET_KEY=/gm)).toHaveLength(1);
    expect(parseEnv(readFileSync(h.envFile, 'utf8')).HATCHABOT_AUTH).toBe('accounts');
    expect(aboutKey(h.doctor())).toEqual([]);
  });

  it('only its line is gone, from a file with no end to its last line: the doctor', async () => {
    const h = await install();
    backupSet(h.backups, 1, h.key, h.db);
    writeFileSync(h.envFile, 'HATCHABOT_AUTH=accounts\nPORT=9', { mode: 0o600 });
    const line = h.doctor().find((l) => l.text.startsWith('.env has no HATCHABOT_SECRET_KEY'))!;
    expect(line.level).toBe('fail');
    expect(h.run(commandIn(line.fix!)).status).toBe(0);
    expect(await h.credential()).toBe(STORED);
    expect(parseEnv(readFileSync(h.envFile, 'utf8')).PORT).toBe('9');
    expect(h.ran()).toEqual(['restart.sh']);
    expect(aboutKey(h.doctor())).toEqual([]);
  });

  it('a new key was made meanwhile, as the doctor said to before: it says so now, and the old one comes back over it', async () => {
    const h = await install();
    backupSet(h.backups, 1, h.key, h.db);
    writeFileSync(h.envFile, `HATCHABOT_AUTH=accounts\nHATCHABOT_SECRET_KEY=${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
    const line = h.doctor().find((l) => l.text.startsWith(".env's HATCHABOT_SECRET_KEY reads none of them"))!;
    expect(line.level).toBe('fail');
    expect(h.run(commandIn(line.fix!)).status).toBe(0);
    expect(await h.credential()).toBe(STORED);
    expect(aboutKey(h.doctor())).toEqual([]);
  });

  it('setup-host.sh, unattended: stops before it writes anything, and its own words bring it back', async () => {
    const h = await install();
    backupSet(h.backups, 1, h.key, h.db);
    const r = h.script('setup-host.sh', { HATCHABOT_YES: '1' });
    expect(r.status).not.toBe(0);
    expect(existsSync(h.envFile)).toBe(false);
    expect(h.ran()).toEqual(['ensure-deps.sh']);
    const again = h.run(commandIn(r.stderr));
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(await h.credential()).toBe(STORED);
  });

  it('install-service.sh: the same words, and no "any passphrase"', async () => {
    const h = await install();
    backupSet(h.backups, 1, h.key, h.db);
    copyFileSync('scripts/install-service.sh', join(h.app, 'scripts', 'install-service.sh'));
    const r = h.script('install-service.sh');
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).not.toContain('passphrase');
    expect(h.run(commandIn(r.stderr).replace('./scripts/setup-host.sh', 'true')).status).toBe(0); // it is a command
    expect(r.stderr).toContain('secret-key.env');
  });

  it("the service's start: its message names the set, alone in the log", async () => {
    const h = await install();
    const set = backupSet(h.backups, 1, h.key, h.db);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeFileSync(h.envFile, 'HATCHABOT_AUTH=accounts\n', { mode: 0o600 });
    const failed = await start({ env: { HATCHABOT_BACKUP_DIR: h.backups, HATCHABOT_ENV_FILE: h.envFile, HATCHABOT_DB: h.db, HATCHABOT_AUTH: 'accounts' } as NodeJS.ProcessEnv }).then(() => undefined, (e: Error) => e);
    expect(failed?.message).toContain(join(set, 'secret-key.env'));
    expect(log.mock.calls).toEqual([[failed!.message]]);
    h.said.push(failed!.message);
  });
});

describe('no backup set has the key', () => {
  it("another install's newer set in the same folder is not it; what is lost is said, and a new key is made only on purpose", async () => {
    const h = await install();
    backupSet(h.backups, 0, randomBytes(32).toString('hex'), h.db);
    const r = h.script('setup-host.sh');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`No backup set in ${h.backups} has that key`);
    expect(r.stderr).toContain('every bot token, AI key and sign-in has to be entered again');
    expect(existsSync(h.envFile)).toBe(false);
    const go = h.run(commandIn(r.stderr));
    expect(go.status, go.stdout + go.stderr).toBe(0);
    expect(parseEnv(readFileSync(h.envFile, 'utf8')).HATCHABOT_SECRET_KEY).toMatch(/^[0-9a-f]{64}$/);
  });

  it('it turns up on another disk: setup is given that file, as it says, and the sign-in is set up with it', async () => {
    const h = await install();
    const r = h.script('setup-host.sh');
    const set = backupSet(join(h.backups, '..', 'usb disk'), 0, h.key, h.db);
    const go = h.run(commandsIn(r.stderr)[0]!.replace('<that file>', `'${join(set, 'secret-key.env')}'`));
    expect(go.status, go.stdout + go.stderr).toBe(0);
    expect(await h.credential()).toBe(STORED);
    expect(parseEnv(readFileSync(h.envFile, 'utf8')).HATCHABOT_AUTH).toBe('accounts');
  });

  it('with a .env there, the doctor says the same, and its command makes one', async () => {
    const h = await install();
    writeFileSync(h.envFile, 'PORT=9', { mode: 0o600 });
    const line = h.doctor().find((l) => l.text.startsWith('.env has no HATCHABOT_SECRET_KEY'))!;
    expect(line.fix).toContain('has to be entered again');
    expect(h.run(commandIn(line.fix!)).status).toBe(0);
    expect(parseEnv(readFileSync(h.envFile, 'utf8'))).toMatchObject({ PORT: '9', HATCHABOT_SECRET_KEY: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('with another key there already, the doctor asks for no newer one: what is left is to enter them again', async () => {
    const h = await install();
    writeFileSync(h.envFile, `HATCHABOT_AUTH=accounts\nHATCHABOT_SECRET_KEY=${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
    const line = h.doctor().find((l) => l.text.startsWith(".env's HATCHABOT_SECRET_KEY reads none of them"))!;
    expect(line.fix).toContain('has to be entered again, with the key that is there now');
    expect(line.fix).not.toMatch(/urandom|NEW_KEY/);
  });

  it('a key given that is not theirs (another set\'s) is a new key too: stopped', async () => {
    const h = await install();
    const r = h.script('setup-host.sh', { HATCHABOT_SETUP_ENV: `HATCHABOT_SECRET_KEY=${'cd'.repeat(32)}` });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('The key given is not the one');
    expect(existsSync(h.envFile)).toBe(false);
  });
});

describe('nothing is stopped that loses nothing', () => {
  it.each([
    ['a fresh install, though other backup sets are here', async (h: Awaited<ReturnType<typeof install>>) => { rmSync(h.db); }],
    ['a database with nothing stored yet', async () => {}],
  ])('%s: setup-host.sh goes on with a key of its own, and the doctor asks for nothing more', async (_what, make) => {
    const h = await install({ stored: false });
    backupSet(h.backups, 1, randomBytes(32).toString('hex'));
    await make(h);
    expect(h.doctor().find((l) => l.text.startsWith('.env is missing'))!.fix).toBe('./scripts/setup-host.sh writes it (secret key, password, port)');
    const r = h.script('setup-host.sh', { HATCHABOT_YES: '1' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(parseEnv(readFileSync(h.envFile, 'utf8')).HATCHABOT_SECRET_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(h.doctor().some((l) => /backup set of/.test(l.text))).toBe(false);
  });

  it('an install kept by uninstall.sh without --purge, set up again: its .env and key stay', async () => {
    const h = await install();
    writeFileSync(h.envFile, `HATCHABOT_AUTH=accounts\nHATCHABOT_SECRET_KEY=${h.key}\n`, { mode: 0o600 });
    const r = h.script('setup-host.sh', { HATCHABOT_YES: '1' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(await h.credential()).toBe(STORED);
    expect(aboutKey(h.doctor())).toEqual([]);
  });
});

it('the error of anything else that has no key (scripts/pool-add.ts) names the old key first, and a new one for a new install only', () => {
  expect(() => LocalSecretStore.keyFromEnv({})).toThrow(/needs the key they were stored with .*secret-key\.env.*For a new install/s);
});

it('a database that cannot be read, or is locked, is "cannot tell", never "nothing stored": the setup stops, and the doctor does not blame a key that is there', async () => {
  const h = await install();
  const held = new Database(h.db);
  held.pragma('journal_mode = DELETE'); held.pragma('locking_mode = EXCLUSIVE'); held.exec('BEGIN EXCLUSIVE');
  try {
    expect(await lostKey(h.db, h.backups)).toMatchObject({ unread: expect.stringMatching(/locked/) });
  } finally { held.exec('ROLLBACK'); held.close(); }
  writeFileSync(h.db, 'made-up: not a database at all, '.repeat(40));
  const r = h.script('setup-host.sh');
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain('cannot be told whether it holds stored credentials');
  expect(existsSync(h.envFile)).toBe(false);
  writeFileSync(h.envFile, `HATCHABOT_AUTH=accounts\nHATCHABOT_SECRET_KEY=${h.key}\n`, { mode: 0o600 });
  expect(aboutKey(h.doctor())).toEqual([]);
});

it('the key that reads the most is the one named, not the newest that reads one credential stored since', async () => {
  const h = await install();
  const since = randomBytes(32).toString('hex'), handle = new Database(h.db);
  await new LocalSecretStore(handle, keyOf(h.key)).put('made-up-ai', 'made-up-ai-credential');
  await new LocalSecretStore(handle, keyOf(since)).put('made-up-later', 'made-up-later-credential');
  handle.close();
  const old = backupSet(h.backups, 3, h.key, h.db);
  backupSet(h.backups, 1, since, h.db);
  const lost = (await lostKey(h.db, h.backups))!;
  expect(lost).toMatchObject({ stored: 3, set: { date: day(3), file: join(old, 'secret-key.env') } });
  h.said.push(lostKeySteps(lost, 'no-line'));
});

it('the database is gone and last night\'s set beside it has it: the doctor says to restore it, not that it appears on first start', async () => {
  const h = await install();
  backupSet(h.backups, 1, h.key, h.db);
  writeFileSync(h.envFile, `HATCHABOT_AUTH=accounts\nHATCHABOT_SECRET_KEY=${h.key}\n`, { mode: 0o600 });
  rmSync(h.db);
  const line = h.doctor().find((l) => l.text.startsWith('No database at'))!;
  expect(line.text).toContain(`the backup set of ${day(1)}`);
  expect(line.fix).toContain('Restoring from backup');
  // .env gone with it: whose set that is cannot be told, so it is a hint.
  rmSync(h.envFile);
  expect(h.doctor().find((l) => l.text.startsWith('Database not created yet'))!.fix).toContain(`has a set of ${day(1)}`);
});
