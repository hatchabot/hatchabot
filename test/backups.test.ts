import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { DROP_CHAT_ACCOUNTS_SCRIPT, RESTORED_ACCESS_SCRIPT, setDmPolicy } from '../src/orchestrator/members/members.js';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, statSync, lstatSync, readdirSync, symlinkSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  agentArchiveName,
  BackupBusyError,
  listBackups,
  pruneBackup,
  restoreAgentFromBackup,
  restoreSafetyDir,
  RestoreError,
} from '../src/orchestrator/backups/backupFiles.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import { removeQueuedNow, syncConnections } from '../src/orchestrator/google/googleConnections.js';
import { MemSecrets } from './support/world.js';
import { quietOperations } from './helpers/quietOperations.js';
import { answerCommand } from './helpers/answerCommand.js';
import { asReadOnlyMount } from './helpers/readOnlyMount.js';

const base = mkdtempSync(join(tmpdir(), 'acl-bk-'));

function makeSet(date: string, files: Record<string, string>) {
  const dir = join(base, date);
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
}

// A complete set, an incomplete one (no key), and noise that must be ignored.
makeSet('2026-08-20', {
  'hatchabot.sqlite': 'db',
  'secret-key.env': 'k',
  'hatchabot-kitchen.tgz': 'aa',
  'hatchabot-butler.tgz': 'bbbb',
});
makeSet('2026-08-22', { 'hatchabot.sqlite': 'db', 'hatchabot-kitchen.tgz': 'cc' });
mkdirSync(join(base, 'not-a-date'), { recursive: true });
writeFileSync(join(base, 'stray.txt'), 'x');

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('listBackups', () => {
  it('lists only date-named sets, newest first, with sizes and presence flags', () => {
    const sets = listBackups(base);
    expect(sets.map((s) => s.date)).toEqual(['2026-08-22', '2026-08-20']);

    const complete = sets[1]!;
    expect(complete.hasDb).toBe(true);
    expect(complete.hasKey).toBe(true);
    // prefix stripped, sorted by name
    expect(complete.volumes.map((v) => v.name)).toEqual(['butler', 'kitchen']);
    expect(complete.volumes.find((v) => v.name === 'butler')!.sizeBytes).toBe(4);
    // size sums every file in the set (db + key + both tarballs)
    expect(complete.sizeBytes).toBe('db'.length + 'k'.length + 'aa'.length + 'bbbb'.length);

    // the incomplete set is flagged: registry present, key missing
    const partial = sets[0]!;
    expect(partial.hasDb).toBe(true);
    expect(partial.hasKey).toBe(false);
  });

  it('returns [] for a missing base dir', () => {
    expect(listBackups(join(base, 'nope'))).toEqual([]);
  });
});

describe('pruneBackup', () => {
  it('deletes one dated set and reports it', () => {
    expect(existsSync(join(base, '2026-08-20'))).toBe(true);
    expect(pruneBackup('2026-08-20', base)).toBe(true);
    expect(existsSync(join(base, '2026-08-20'))).toBe(false);
    // gone → false, not an error
    expect(pruneBackup('2026-08-20', base)).toBe(false);
  });

  it('refuses anything that is not a YYYY-MM-DD name — no path traversal', () => {
    expect(() => pruneBackup('../base', base)).toThrow();
    expect(() => pruneBackup('..', base)).toThrow();
    expect(() => pruneBackup('2026-08-22/../../etc', base)).toThrow();
    expect(() => pruneBackup('not-a-date', base)).toThrow();
    // the real set is untouched by any of the above
    expect(existsSync(join(base, '2026-08-22'))).toBe(true);
  });

  it('refuses a set a run is still writing, and keeps its lock (#139)', () => {
    makeSet('2026-08-24', { 'hatchabot.sqlite': 'db', 'backup-status.json': JSON.stringify({ state: 'running', startedAt: new Date().toISOString() }) });
    mkdirSync(join(base, '2026-08-24', '.backup-lock'));
    writeFileSync(join(base, '2026-08-24', '.backup-lock', 'pid'), String(process.pid)); // a live pid
    expect(() => pruneBackup('2026-08-24', base)).toThrow(BackupBusyError);
    expect(readFileSync(join(base, '2026-08-24', '.backup-lock', 'pid'), 'utf8')).toBe(String(process.pid));
    expect(existsSync(join(base, '2026-08-24', 'hatchabot.sqlite'))).toBe(true);
  });

  it('refuses a dated link to a folder elsewhere, and writes nothing there (HB-0328)', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'hb-bk-elsewhere-'));
    try {
      writeFileSync(join(elsewhere, 'hatchabot-kitchen-1-vol.tgz'), 'saved');
      symlinkSync(elsewhere, join(base, '2026-08-26'));
      expect(() => pruneBackup('2026-08-26', base)).toThrow(/is a link to a folder elsewhere/);
      expect(() => pruneBackup('2026-08-26', base)).not.toThrow(BackupBusyError);
      expect(readdirSync(elsewhere)).toEqual(['hatchabot-kitchen-1-vol.tgz']);
      expect(lstatSync(join(base, '2026-08-26')).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(join(base, '2026-08-26'), { force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('deletes a set whose run was killed (its lock names a pid that is gone)', () => {
    makeSet('2026-08-25', { 'hatchabot.sqlite': 'db' });
    mkdirSync(join(base, '2026-08-25', '.backup-lock'));
    writeFileSync(join(base, '2026-08-25', '.backup-lock', 'pid'), '2147483646');
    expect(pruneBackup('2026-08-25', base)).toBe(true);
    expect(existsSync(join(base, '2026-08-25'))).toBe(false);
    expect(listBackups(base).map((s) => s.date)).not.toContain('2026-08-25');
  });
});

describe('agentArchiveName', () => {
  it('mirrors the nightly tarball name for a docker runtimeRef', () => {
    // container = hatchabot-kitchen-9221b8b8, volume = <container>-vol
    expect(agentArchiveName('docker://hatchabot-kitchen-9221b8b8')).toBe(
      'hatchabot-kitchen-9221b8b8-vol.tgz',
    );
  });
});

describe('restoreAgentFromBackup', () => {
  const rbase = mkdtempSync(join(tmpdir(), 'acl-rst-'));
  const prev = process.env.HATCHABOT_BACKUP_DIR;
  process.env.HATCHABOT_BACKUP_DIR = rbase;

  afterAll(() => {
    if (prev === undefined) delete process.env.HATCHABOT_BACKUP_DIR;
    else process.env.HATCHABOT_BACKUP_DIR = prev;
    rmSync(rbase, { recursive: true, force: true });
  });

  async function runningAgent() {
    const store = new Store(new Database(':memory:'));
    const provider = new MockProvider();
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: 'x', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} });
    store.setAgentRuntimeRef('a1', runtimeRef);
    await provider.start(runtimeRef);
    store.setAgentState('a1', 'RUNNING');
    provider.stateStore.set(runtimeRef, Buffer.from('current-memory'));
    return { store, provider, runtimeRef };
  }

  it('masks a refused stop in the restore journal and reply while the runtime is still running', async () => {
    const { store, provider, runtimeRef } = await runningAgent();
    mkdirSync(join(rbase, '2026-08-20'), { recursive: true });
    writeFileSync(join(rbase, '2026-08-20', agentArchiveName(runtimeRef)), 'backed-up-memory');
    const identity = ['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    const docker = join(rbase, 'docker-stop');
    const stderr = identity + ' volume busy'.padEnd(2000 - identity.length + 'guest-'.length, '.');
    writeFileSync(docker, `#!/bin/sh\nif [ "$1" = stop ]; then printf '%s' '${stderr}' >&2; exit 1; fi\n`, { mode: 0o755 });
    const local = new LocalDockerProvider({ docker, volumeEvent: () => {} });
    provider.stop = () => local.stop('docker://garden');
    const log = vi.fn();
    const work = restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider, log }, 'a1', '2026-08-20');
    await expect(work).rejects.toThrow(/still running: docker stop failed: <redacted> volume busy/);
    expect(log).toHaveBeenCalledWith('restore.not_stopped', { agentId: 'a1', phase: 'running',
      error: expect.stringContaining('docker stop failed: <redacted> volume busy') });
  });

  it.each([['ps', 160, 'restore.volume_busy'], ['volume', 300, 'restore.safety_capture_failed']] as const)(
    'masks the failed Docker %s check in the restore journal and reply', async (command, limit, event) => {
      const { store, provider, runtimeRef } = await runningAgent();
      mkdirSync(join(rbase, '2026-08-20'), { recursive: true });
      writeFileSync(join(rbase, '2026-08-20', agentArchiveName(runtimeRef)), 'backed-up-memory');
      const digits = 'd'.repeat(24);
      const reason = 'volume offline '.padEnd(limit - 30, '.');
      const stderr = reason + ['guest-' + digits, 'hatchabot.invalid'].join('@');
      const docker = join(rbase, 'docker-check');
      writeFileSync(docker, `#!/bin/sh\nif [ "$1" = ${command} ]; then printf '%s' '${stderr}' >&2; exit 1; fi\n`, { mode: 0o755 });
      const local = new LocalDockerProvider({ docker, volumeEvent: () => {}, reapRetryMs: 1 });
      provider.oneShots = local;
      provider.exportStateToFile = (_ref, file) => local.exportStateToFile('docker://garden', file);
      const log = vi.fn();
      const err = await restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider, log },
        'a1', '2026-08-20').catch(e => e);
      expect(err).toBeInstanceOf(RestoreError);
      expect(err.userMessage).toContain(command === 'ps' ? reason + '<redacted>' : 'current state could not be copied');
      expect(err.userMessage).not.toContain(digits);
      expect(log).toHaveBeenCalledWith(event, expect.objectContaining({
        [command === 'ps' ? 'detail' : 'error']: expect.stringContaining(reason + '<redacted>'),
      }));
    });

  it('overwrites the whole volume from the set and restarts a running agent', async () => {
    const { store, provider, runtimeRef } = await runningAgent();
    mkdirSync(join(rbase, '2026-08-20'), { recursive: true });
    writeFileSync(join(rbase, '2026-08-20', agentArchiveName(runtimeRef)), 'backed-up-memory');

    const r = await restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider }, 'a1', '2026-08-20');
    expect(r).toEqual({ date: '2026-08-20', running: true });
    // the volume now holds the backup, and the agent is running again
    expect(provider.stateStore.get(runtimeRef)!.toString()).toBe('backed-up-memory');
    expect(store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('keeps who may use it and its bot as they are now, removes people again, and says what that undid (review #5, 2026-09-29)', async () => {
    const { store, provider, runtimeRef } = await runningAgent();
    store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'NewBot', secretRef: 'chan/a1', deepLink: 'x', createdAt: 'now' } as never);
    store.insertMembership({ id: 'm2', agentId: 'a1', userId: 'u-sam', role: 'member', displayName: 'Sam', channelUserId: '4242', status: 'active' } as never);
    store.revokeMembership('a1', 'u-sam');
    mkdirSync(join(rbase, '2026-08-22'), { recursive: true });
    writeFileSync(join(rbase, '2026-08-22', agentArchiveName(runtimeRef)), 'that-night');
    // What the restored volume holds: Sam still approved, and the bot it had then.
    provider.execResponses.set('sh-volume', { code: 0, stdout: JSON.stringify({ ids: ['4242'], telegramAccounts: ['OldBot'] }), stderr: '' });
    const reapplied: string[] = [];
    const r = await restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider, reapply: async (ref) => { reapplied.push(ref); } }, 'a1', '2026-08-22');
    expect(reapplied).toEqual([runtimeRef]);
    expect(r.undone).toEqual([
      "That night's copy still let Sam in; they stay removed.",
      'It used a different Telegram bot that night; it keeps the one it has now.',
    ]);
    const scrub = provider.execLog.filter(([k, sc]) => k === 'sh-volume' && (sc ?? '').includes('channel_pairing_allow_entries where channel_key'));
    expect(scrub.length).toBe(1);
    expect(scrub[0]![1]).toContain('"id":"4242"');
    expect(provider.stateStore.get(runtimeRef)!.toString()).toBe('that-night'); // memory and files are the backup's
  });

  it('says who that night\'s copy let in from OpenClaw 2026.9\'s pairing database too, on a volume mounted read-only (HB-2105)', async () => {
    const { store, provider, runtimeRef } = await runningAgent();
    store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'NewBot', secretRef: 'chan/a1', deepLink: 'x', createdAt: 'now' } as never);
    store.insertMembership({ id: 'm2', agentId: 'a1', userId: 'u-sam', role: 'member', displayName: 'Sam', channelUserId: '4242', status: 'active' } as never);
    store.revokeMembership('a1', 'u-sam');
    mkdirSync(join(rbase, '2026-08-22'), { recursive: true });
    writeFileSync(join(rbase, '2026-08-22', agentArchiveName(runtimeRef)), 'that-night');
    // The restored volume: the agent stopped cleanly that night, so its database is WAL with no -wal beside it.
    const home = mkdtempSync(join(tmpdir(), 'hb-restored-'));
    try {
      mkdirSync(join(home, '.openclaw/state'), { recursive: true });
      const db = new Database(join(home, '.openclaw/state/openclaw.sqlite'));
      db.pragma('journal_mode = WAL');
      db.exec("CREATE TABLE channel_pairing_allow_entries (channel_key TEXT, account_id TEXT, entry TEXT); INSERT INTO channel_pairing_allow_entries VALUES ('telegram', 'newbot', '4242')");
      db.close();
      const seen = asReadOnlyMount(home, () => spawnSync('bash', ['-c', RESTORED_ACCESS_SCRIPT.replaceAll('/home/node/', `${home}/`)], { encoding: 'utf8' }));
      expect(seen, seen.stderr).toMatchObject({ status: 0 });
      answerCommand(provider, 'sh-volume ' + RESTORED_ACCESS_SCRIPT, seen.stdout);
      const r = await restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider, reapply: async () => {} }, 'a1', '2026-08-22');
      expect(r.undone).toEqual(["That night's copy still let Sam in; they stay removed."]);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('removes people again in the agent\'s turn at its chat apps\' config: a door write asked for meanwhile lands after it (HB-1554)', async () => {
    const { store, provider, runtimeRef } = await runningAgent();
    store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'NewBot', secretRef: 'chan/a1', deepLink: 'x', createdAt: 'now' } as never);
    store.insertMembership({ id: 'm2', agentId: 'a1', userId: 'u-sam', role: 'member', displayName: 'Sam', channelUserId: '4242', status: 'active' } as never);
    store.revokeMembership('a1', 'u-sam');
    mkdirSync(join(rbase, '2026-08-23'), { recursive: true });
    writeFileSync(join(rbase, '2026-08-23', agentArchiveName(runtimeRef)), 'that-night');
    let entered!: () => void, release!: () => void;
    const reached = new Promise<void>((r) => { entered = r; });
    const held = new Promise<void>((r) => { release = r; });
    const landed: string[] = [];
    const onVolume = provider.execShellOnVolume.bind(provider);
    provider.execShellOnVolume = async (ref, script, o) => {
      if (script.includes('const drop = ')) { entered(); await held; landed.push('scrub'); return { code: 0, stdout: '', stderr: '' }; }
      if (script.includes('t.policy')) { landed.push('door'); return { code: 0, stdout: 'set\n', stderr: '' }; }
      return onVolume(ref, script, o);
    };
    const restoring = restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider, reapply: async () => {} }, 'a1', '2026-08-23');
    await reached;
    // A knock window opens the door while Sam is being removed again.
    const door = setDmPolicy({ store, provider }, { agentId: 'a1', runtimeRef, kind: 'telegram', accountId: 'NewBot', policy: 'pairing' });
    await new Promise((r) => setTimeout(r, 20));
    // Was: written meanwhile, from a config read before the scrub landed.
    expect(landed).toEqual([]);
    release();
    await restoring;
    await door;
    expect(landed).toEqual(['scrub', 'door']);
  });

  it('when a full re-apply cannot run, still drops the old bot and says the rest waits for a rebuild', async () => {
    const { store, provider, runtimeRef } = await runningAgent();
    mkdirSync(join(rbase, '2026-08-24'), { recursive: true });
    writeFileSync(join(rbase, '2026-08-24', agentArchiveName(runtimeRef)), 'that-night');
    const started: string[] = [];
    const r = await restoreAgentFromBackup({
      store, operations: quietOperations(store), provider, reapply: async () => { throw new Error('its AI source is gone'); }, afterStart: (id) => { started.push(id); },
    }, 'a1', '2026-08-24');
    expect(r.undone?.at(-1)).toMatch(/its AI source is gone.*Slack and Discord off.*Google accounts are matched.*follows at its next rebuild/s);
    expect(provider.execLog.some(([k, sc]) => k === 'sh-volume' && (sc ?? '').includes('delete tg.accounts[k]'))).toBe(true);
    // That night's Slack and Discord tokens are turned off too (B023)…
    expect(provider.execLog.some(([k, sc]) => k === 'sh-volume' && sc === DROP_CHAT_ACCOUNTS_SCRIPT)).toBe(true);
    // …and what a Start runs (Google accounts matched to today's) ran once it was up.
    expect(started).toEqual(['a1']);
    expect(provider.stateStore.get(runtimeRef)!.toString()).toBe('that-night');
  });

  describe('a Google account deleted since that night stays off it, though another owner\'s grant of it keeps its token alive (HB-1085)', () => {
    const SAM = 'sam@example.com';
    /** A running agent whose volume is its gog keyring alone: gog lists and removes what the volume holds. */
    async function withKeyring() {
      const w = await runningAgent();
      const { store, provider, runtimeRef } = w;
      const keyring = () => (JSON.parse(provider.stateStore.get(runtimeRef)!.toString()) as { gog: string[] }).gog;
      const put = (gog: string[]) => provider.stateStore.set(runtimeRef, Buffer.from(JSON.stringify({ gog })));
      const exec = provider.execShell.bind(provider);
      provider.execShell = async (ref, script, o) => {
        if (script.startsWith('gog auth list')) return { code: 0, stdout: JSON.stringify({ accounts: keyring().map((email) => ({ email })) }), stderr: '' };
        const rm = /gog auth remove --force -- "([^"]+)"/.exec(script);
        if (rm) { put(keyring().filter((e) => e !== rm[1])); return { code: 0, stdout: '', stderr: '' }; }
        return exec(ref, script, o);
      };
      // Its volume, the agent stopped: the same gog, run by the agent's own image (HB-1207).
      // `misreports`: gog answers for a store that is not the agent's, as it did with no GOG_HOME
      // (it said the account was deleted and listed none, and the agent's store kept it).
      const onVolume = { fails: false, misreports: false, images: [] as Array<string | undefined>, ran: [] as string[] };
      const volumeExec = provider.execShellOnVolume.bind(provider);
      /** What its volume held each time "no send" was put on it, stopped: gog keeps that switch there too, beside its accounts (HB-2116). */
      const switchedOff: string[][] = [];
      provider.execShellOnVolume = async (ref, script, o?: { readOnly?: boolean; image?: string }) => {
        const off = [...script.matchAll(/~\/\.local\/bin\/gog config no-send set "([^"]+)"/g)].map((m) => m[1]!);
        if (off.length) { switchedOff.push(keyring()); provider.stateStore.set(ref, Buffer.from(JSON.stringify({ gog: keyring(), noSend: off }))); }
        const removes = [...script.matchAll(/~\/\.local\/bin\/gog auth remove --force -- "([^"]+)"/g)].map((m) => m[1]!);
        if (!removes.length) return volumeExec(ref, script, o);
        onVolume.ran.push(script);
        onVolume.images.push(o?.image);
        // gog reads the agent's store only with the agent's GOG_HOME, set before it runs.
        if (!script.startsWith("export GOG_HOME='/home/node/.openclaw/connections/gog'\n")) return { code: 1, stdout: '', stderr: 'not the agent\'s gog store: GOG_HOME is not set' };
        if (onVolume.fails) return { code: 1, stdout: '', stderr: 'Unable to find image' };
        if (!onVolume.misreports) put(keyring().filter((e) => !removes.includes(e)));
        return { code: 0, stdout: `--- hatchabot: gog auth list ---\n${JSON.stringify({ accounts: onVolume.misreports ? [] : keyring().map((email) => ({ email })) })}`, stderr: '' };
      };
      /** What its volume held, and what was still queued to come off, each time it was started. */
      const atStart: string[][] = [];
      const queuedAtStart: string[][] = [];
      const start = provider.start.bind(provider);
      provider.start = async (ref) => { atStart.push(keyring()); queuedAtStart.push(store.connectionRemovals('a1')); return start(ref); };
      put([SAM]);
      const deps = { store, secrets: new MemSecrets(), provider };
      // Its owner's connection of the account, attached; another owner here holds the same account.
      store.insertConnection({ id: 'c1', ownerId: 'o', kind: 'google', email: SAM, services: ['gmail'], secretRef: 'connection/c1' });
      store.insertConnection({ id: 'c2', ownerId: 'o-two', kind: 'google', email: SAM, services: ['gmail'], secretRef: 'connection/c2' });
      store.attachConnection('a1', 'c1', false);
      /** The owner deletes it, as the vault does: the removal recorded, taken off and verified, the row gone. */
      const deleteIt = async () => {
        store.addConnectionRemoval('a1', SAM);
        store.detachConnection('a1', 'c1');
        expect(await removeQueuedNow(deps, store.getAgent('a1')!, SAM)).toBe(true);
        store.deleteConnection('c1');
        expect(keyring()).toEqual([]);
        expect(store.connectionRemovals('a1')).toEqual([]);
      };
      /**
       * Restore `date`: once up, the sync a Start runs (the app's afterStart). Its archive
       * written now unless `madeAt` says when (a set copied here has today's times), and
       * its run's start recorded when `runStarted` says.
       */
      const restore = async (date: string, gog: string[], o: { madeAt?: Date; runStarted?: Date } = {}) => {
        mkdirSync(join(rbase, date), { recursive: true });
        const file = join(rbase, date, agentArchiveName(runtimeRef));
        writeFileSync(file, JSON.stringify({ gog }));
        if (o.madeAt) utimesSync(file, o.madeAt, o.madeAt);
        if (o.runStarted) writeFileSync(join(rbase, date, 'backup-status.json'), JSON.stringify({ state: 'complete', startedAt: o.runStarted.toISOString() }));
        let synced: Promise<void> | undefined;
        await restoreAgentFromBackup({ store, operations: quietOperations(store), provider, afterStart: (id) => { synced = syncConnections(deps, id, runtimeRef); } }, 'a1', date);
        await synced;
      };
      return { ...w, keyring, deleteIt, restore, onVolume, atStart, queuedAtStart, switchedOff };
    }

    it('it is off its volume before the agent starts again, not at the sync once it is up (HB-1207)', async () => {
      const w = await withKeyring();
      w.store.setAgentImage('a1', 'ghcr.io/hatchabot/runtime:2026.11.1-1');
      await w.deleteIt();
      await w.restore('2026-08-26', [SAM]);
      expect(w.atStart).toEqual([[]]);
      expect(w.onVolume.images).toEqual(['ghcr.io/hatchabot/runtime:2026.11.1-1']);
      // Only early: still queued when it starts, and the start's sync confirms it.
      expect(w.queuedAtStart).toEqual([[SAM]]);
      // A volume with no keyring of Hatchabot's cannot tell: nothing is run there.
      expect(w.onVolume.ran[0]!.split('\n')[1]).toMatch(/^if \[ ! -f "\$GOG_HOME\/keyring_password" \]; then echo '[^']+' >&2; exit 3; fi$/);
      expect(w.keyring()).toEqual([]);
      expect(w.store.connectionRemovals('a1')).toEqual([]);
    });

    it('one attached with "no send" has it on its volume before the agent starts again, whatever that night\'s copy held (HB-2116)', async () => {
      const w = await withKeyring();
      w.store.setAgentImage('a1', 'ghcr.io/hatchabot/runtime:2026.11.1-1');
      w.store.attachConnection('a1', 'c1', true);
      w.store.markNoSend('a1', 'c1', new Date().toISOString());
      const known = () => w.store.listAgentConnections('a1')[0]!.noSendInPlace;
      const noSend: Array<{ script: string; image?: string; knownThen: boolean; starts: number }> = [];
      const onVolume = w.provider.execShellOnVolume.bind(w.provider);
      const mode = { fails: false };
      w.provider.execShellOnVolume = async (ref, script, o?: { readOnly?: boolean; image?: string }) => {
        if (!script.includes('gog config no-send set')) return onVolume(ref, script, o);
        noSend.push({ script, image: o?.image, knownThen: known(), starts: w.atStart.length });
        return mode.fails ? { code: 1, stdout: '', stderr: 'Unable to find image' } : onVolume(ref, script, o);
      };
      await w.restore('2026-08-26', [SAM]);
      expect(noSend).toMatchObject([{ image: 'ghcr.io/hatchabot/runtime:2026.11.1-1', knownThen: false, starts: 0 }]);
      expect(noSend[0]!.script.split('\n').slice(0, 3)).toEqual([
        "export GOG_HOME='/home/node/.openclaw/connections/gog'",
        `[ -f "$GOG_HOME/keyring_password" ] || { echo 'NO ACCOUNTS'; exit 0; }`,
        `{ ~/.local/bin/gog config no-send set "${SAM}" || gog config no-send set "${SAM}"; } >/dev/null && echo "NO SEND 0" || echo "NOT TAKEN 0"`,
      ]);
      expect(known()).toBe(true);
      // Not taken there: no longer said to be in place, and the start's sync is what brings it.
      mode.fails = true;
      const running = w.provider.execShell.bind(w.provider), atSync: string[] = [];
      w.provider.execShell = async (ref, script, o) => { if (script.includes('no-send set')) atSync.push(script); return script.includes('no-send set') ? { code: 1, stdout: '', stderr: 'no' } : running(ref, script, o); };
      await w.restore('2026-08-27', [SAM]);
      expect(known()).toBe(false);
      expect(atSync.length).toBeGreaterThan(0);
    });

    it('one attached with "no send" before it was ever put in place: a restore that is undone leaves it on the volume put back, not only on that night\'s (HB-2116)', async () => {
      const w = await withKeyring();
      const { store, provider, runtimeRef } = w;
      store.attachConnection('a1', 'c1', true);
      failRestoreSetting(provider, 'keepTelegramAccount', 'no space left on device');
      mkdirSync(join(rbase, '2026-08-26'), { recursive: true });
      writeFileSync(join(rbase, '2026-08-26', agentArchiveName(runtimeRef)), JSON.stringify({ gog: [SAM, 'that-night@example.com'] }));
      const err = await restoreAgentFromBackup({ store, operations: quietOperations(store), provider, afterStart: () => {}, reapply: async () => { throw new Error('its AI source is gone'); } }, 'a1', '2026-08-26').catch((e) => e);
      expect(err.userMessage).toMatch(/left as it was/);
      expect(w.switchedOff).toEqual([[SAM, 'that-night@example.com'], [SAM]]);
      expect(JSON.parse(provider.stateStore.get(runtimeRef)!.toString())).toEqual({ gog: [SAM], noSend: [SAM] });
      expect(store.listAgentConnections('a1')[0]!.noSendInPlace).toBe(true);
    });

    it("a volume step that says it is off, but answered for a store not the agent's: still queued at the start, and the sync takes it off (HB-1207 review)", async () => {
      const w = await withKeyring();
      w.onVolume.misreports = true;
      await w.deleteIt();
      await w.restore('2026-08-26', [SAM]);
      expect(w.onVolume.ran).toHaveLength(1);
      expect(w.atStart).toEqual([[SAM]]);
      expect(w.queuedAtStart).toEqual([[SAM]]);
      expect(w.keyring()).toEqual([]);
      expect(w.store.connectionRemovals('a1')).toEqual([]);
    });

    it('one its volume does not confirm off stays queued, and the sync once it is up takes it off (HB-1207)', async () => {
      const w = await withKeyring();
      w.onVolume.fails = true;
      await w.deleteIt();
      await w.restore('2026-08-26', [SAM]);
      expect(w.onVolume.ran).toHaveLength(1);
      expect(w.atStart).toEqual([[SAM]]);
      expect(w.keyring()).toEqual([]);
      expect(w.store.connectionRemovals('a1')).toEqual([]);
    });

    it('one attached to it again since is not taken off its volume (HB-1207)', async () => {
      const w = await withKeyring();
      await w.deleteIt();
      w.store.insertConnection({ id: 'c3', ownerId: 'o', kind: 'google', email: SAM, services: ['gmail'], secretRef: 'connection/c3' });
      w.store.attachConnection('a1', 'c3', false);
      w.store.addConnectionRemoval('a1', SAM);
      await w.restore('2026-08-26', [SAM]);
      expect(w.onVolume.ran).toEqual([]);
      expect(w.atStart).toEqual([[SAM]]);
    });

    it('a copy from before it was deleted: the account is taken off again when it starts', async () => {
      const w = await withKeyring();
      await w.deleteIt();
      await w.restore('2026-08-26', [SAM]);
      expect(w.keyring()).toEqual([]);
      expect(w.store.connectionRemovals('a1')).toEqual([]); // taken off, and verified
    });

    it('a copy made that day, after it was deleted that morning, holds what the agent connected itself between: it stays (review of HB-1085)', async () => {
      const w = await withKeyring();
      await w.deleteIt();
      // Taken off at ten; the agent signed in to it itself at eleven; the night's copy made at noon.
      w.store.noteConnectionRemoved('a1', SAM, new Date(2026, 7, 26, 10, 0).toISOString());
      await w.restore('2026-08-26', [SAM], { madeAt: new Date(2026, 7, 26, 12, 0) });
      expect(w.keyring()).toEqual([SAM]);
    });

    it('a copy made that day, before it was deleted: taken off again, counted from when its run began, not when the file was last written (review of HB-1085)', async () => {
      for (const [removed, runStarted] of [[13, undefined], [11, 10]] as const) {
        const w = await withKeyring();
        await w.deleteIt();
        // The run began at ten (when said); the archive was written to the end by noon; taken off at `removed`.
        w.store.noteConnectionRemoved('a1', SAM, new Date(2026, 7, 26, removed, 0).toISOString());
        await w.restore('2026-08-26', [SAM], { madeAt: new Date(2026, 7, 26, 12, 0), ...(runStarted ? { runStarted: new Date(2026, 7, 26, runStarted, 0) } : {}) });
        expect(w.keyring(), `taken off at ${removed}`).toEqual([]);
      }
    });

    it('a copy made after it was deleted holds what the agent connected itself: it stays', async () => {
      const w = await withKeyring();
      await w.deleteIt();
      // Dated tomorrow: made after the removal, so the account in it is the agent's own.
      const t = new Date(Date.now() + 86_400_000);
      const date = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
      await w.restore(date, [SAM]);
      expect(w.keyring()).toEqual([SAM]);
    });
  });

  it("the fallback's Slack and Discord script empties both channels' accounts and turns them off (B023)", () => {
    const home = mkdtempSync(join(tmpdir(), 'acl-chat-'));
    try {
      const cfgPath = join(home, 'openclaw.json');
      writeFileSync(cfgPath, JSON.stringify({
        channels: {
          telegram: { enabled: true, accounts: { kitchenbot: { botToken: 'not-a-token' } } },
          slack: { enabled: true, accounts: { default: { botToken: 'not-a-slack-token', appToken: 'not-an-app-token' } } },
          discord: { enabled: true, accounts: { default: { token: 'not-a-discord-token' } } },
        },
      }));
      // The script's own body, pointed at the temp file instead of the volume's.
      const body = DROP_CHAT_ACCOUNTS_SCRIPT.replace(/^node -e '/, '').replace(/'$/, '').replace('/home/node/.openclaw/openclaw.json', cfgPath);
      execFileSync(process.execPath, ['-e', body], { env: { HOME: home, PATH: '' } });
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      expect(cfg.channels.slack).toEqual({ enabled: false, accounts: {} });
      expect(cfg.channels.discord).toEqual({ enabled: false, accounts: {} });
      expect(cfg.channels.telegram.accounts.kitchenbot).toBeDefined(); // the Telegram script's job, not this one's
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  function failRestoreSetting(provider: MockProvider, operation: 'keepTelegramAccount' | 'disableRestoredChannels' | 'scrubAllowlist', stderr: string) {
    provider.shellAnswers.set(operation, { code: 1, stdout: '', stderr });
  }

  it('puts the agent back as it was when even that cannot be done', async () => {
    const { store, provider, runtimeRef } = await runningAgent();
    mkdirSync(join(rbase, '2026-08-23'), { recursive: true });
    writeFileSync(join(rbase, '2026-08-23', agentArchiveName(runtimeRef)), 'that-night');
    const identity = ['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    failRestoreSetting(provider, 'keepTelegramAccount', identity + ' permission denied');
    await expect(restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider, reapply: async () => { throw new Error('no build'); } }, 'a1', '2026-08-23'))
      .rejects.toMatchObject({ userMessage: expect.stringMatching(/<redacted> permission denied.*left as it was/) });
    expect(provider.stateStore.get(runtimeRef)!.toString()).toBe('current-memory');
    expect(store.getAgent('a1')!.state).toBe('RUNNING');
  });

  /** importState that writes part of what it was given, then fails — a disk
   *  failing mid-extract. Calls `failFrom`..`failTo` (1-based) fail. */
  function tornImports(provider: MockProvider, runtimeRef: string, failFrom: number, failTo = Infinity) {
    let calls = 0;
    provider.importState = async (ref: string, data: Buffer) => {
      calls += 1;
      if (calls < failFrom || calls > failTo) { provider.stateStore.set(ref, data); return; }
      provider.stateStore.set(runtimeRef, Buffer.concat([data.subarray(0, 4), Buffer.from('<torn>')]));
      throw new Error(`simulated disk failure #${calls}`);
    };
  }

  it('import fails and the rollback works: restarted and left as it was (issue #12)', async () => {
    const { store, provider, runtimeRef } = await runningAgent();
    mkdirSync(join(rbase, '2026-08-25'), { recursive: true });
    writeFileSync(join(rbase, '2026-08-25', agentArchiveName(runtimeRef)), 'that-night');
    tornImports(provider, runtimeRef, 1, 1); // the restore tears; the rollback lands
    const err = await restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider }, 'a1', '2026-08-25').catch((e) => e);
    expect(err).toBeInstanceOf(RestoreError);
    expect(err.userMessage).toBe('Restore failed — the agent was left as it was.');
    expect(provider.stateStore.get(runtimeRef)!.toString()).toBe('current-memory');
    expect(store.getAgent('a1')!.state).toBe('RUNNING');
    expect((await provider.status(runtimeRef)).phase).toBe('running');
    expect(existsSync(restoreSafetyDir())).toBe(false); // nothing to keep
  });

  it('import AND rollback fail: stays stopped and failed, names both failures, keeps the copy (issue #12)', async () => {
    const { store, provider, runtimeRef } = await runningAgent();
    mkdirSync(join(rbase, '2026-08-26'), { recursive: true });
    writeFileSync(join(rbase, '2026-08-26', agentArchiveName(runtimeRef)), 'that-night');
    tornImports(provider, runtimeRef, 1);
    const err = await restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider }, 'a1', '2026-08-26').catch((e) => e);
    expect(err).toBeInstanceOf(RestoreError);
    expect(err.userMessage).not.toMatch(/left as it was/);
    expect(err.userMessage).toContain('simulated disk failure #1');
    expect(err.userMessage).toContain('simulated disk failure #2');
    expect(err.userMessage).toMatch(/could not be put back/);
    const kept = /kept at (\S+\.tgz)/.exec(err.userMessage)?.[1];
    expect(kept && kept.startsWith(join(rbase, 'restore-safety'))).toBe(true);
    expect(readFileSync(kept!, 'utf8')).toBe('current-memory'); // how it was before the restore
    expect(statSync(kept!).mode & 0o777).toBe(0o600);
    // Not booted on the torn volume, and the record says why.
    expect((await provider.status(runtimeRef)).phase).toBe('stopped');
    const a = store.getAgent('a1')!;
    expect(a.state).toBe('FAILED');
    expect(a.stateReason).toContain(kept!);
    // The safety copy is not one of the dated sets.
    expect(listBackups().map((b) => b.date)).not.toContain('restore-safety');

    // Restoring a backup again is the way back, and leaves it for Retry.
    provider.importState = async (ref, data) => { provider.stateStore.set(ref, data); };
    const r = await restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider }, 'a1', '2026-08-26');
    expect(r.running).toBe(false);
    expect(provider.stateStore.get(runtimeRef)!.toString()).toBe('that-night');
    expect(store.getAgent('a1')!.state).toBe('FAILED');
    expect(store.getAgent('a1')!.stateReason).toMatch(/Restored from the 2026-08-26 backup — tap Retry/);
    expect(existsSync(kept!)).toBe(true); // never deleted for them
  });

  it.each([
    ['keepTelegramAccount', 'dropping the old bot failed'],
    ['disableRestoredChannels', 'turning off Slack and Discord failed'],
    ['scrubAllowlist', 'removing people again failed'],
  ] as const)('settings re-apply (%s) AND rollback fail: stays stopped and failed, keeps the copy (issue #12)', async (operation, reason) => {
    const { store, provider, runtimeRef } = await runningAgent();
    mkdirSync(join(rbase, '2026-08-27'), { recursive: true });
    writeFileSync(join(rbase, '2026-08-27', agentArchiveName(runtimeRef)), 'that-night');
    tornImports(provider, runtimeRef, 2); // the restore lands; the rollback tears
    const identity = ['owner-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    if (operation === 'scrubAllowlist') {
      store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'KitchenBot', secretRef: 'chan/a1', deepLink: 'x', createdAt: 'now' });
      store.insertMembership({ id: 'm2', agentId: 'a1', userId: 'user-garden', role: 'user', channelUserId: '4242', status: 'active' });
      store.revokeMembership('a1', 'user-garden');
    }
    failRestoreSetting(provider, operation, identity + ' permission denied'.padEnd(180, '.'));
    // A re-apply that started the container before failing.
    const reapply = async (ref: string) => { await provider.start(ref); throw new Error('no build'); };
    const err = await restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider, reapply }, 'a1', '2026-08-27').catch((e) => e);
    expect(err).toBeInstanceOf(RestoreError);
    expect(err.userMessage).not.toMatch(/left as it was/);
    expect(err.userMessage).toContain(reason + ': <redacted> permission denied');
    expect(err.userMessage).toContain('simulated disk failure #2');
    const kept = /kept at (\S+\.tgz)/.exec(err.userMessage)?.[1];
    expect(readFileSync(kept!, 'utf8')).toBe('current-memory');
    expect((await provider.status(runtimeRef)).phase).toBe('stopped');
    expect(store.getAgent('a1')!.state).toBe('FAILED');
  });

  it('refuses when the set has no tarball for this agent, leaving it untouched', async () => {
    const { store, provider, runtimeRef } = await runningAgent();
    mkdirSync(join(rbase, '2026-08-21'), { recursive: true }); // empty set
    await expect(restoreAgentFromBackup({ afterStart: () => {}, store, operations: quietOperations(store), provider }, 'a1', '2026-08-21')).rejects.toBeInstanceOf(
      RestoreError,
    );
    expect(provider.stateStore.get(runtimeRef)!.toString()).toBe('current-memory');
    expect(store.getAgent('a1')!.state).toBe('RUNNING');
  });
});
