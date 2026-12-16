import Fastify from 'fastify';
import { registerInstallSignIn } from '../src/api/routes.js';
import { expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { holdInstanceLock } from '../src/store/instanceLock.js';
import { SCHEMA_STEPS } from '../src/store/schemaVersion.js';
import { Store } from '../src/store/store.js';
import { scriptEnv } from './helpers/scriptEnv.js';

it.each(['text', 'json'])('CLI host-owner creation refuses the service lock, then issues a working replacement (%s)', async format => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-offline-adoption-'));
  const house = join(dir, 'house.sqlite');
  const db = new Database(house);
  const lock = holdInstanceLock(house, 0);
  try {
    const store = new Store(db, SCHEMA_STEPS.slice(0, -1), { instanceLock: lock });
    const shared = store.createCliToken('dev-owner', 'old terminal');
    const second = store.createCliToken('dev-owner', 'other terminal');
    const expired = store.createCliToken('dev-owner', 'expired terminal');
    db.prepare("UPDATE cli_tokens SET expires_at = '2000-01-01' WHERE id = ?").run(expired.id);
    db.exec(`CREATE TRIGGER mint_after_handover BEFORE INSERT ON cli_tokens
      WHEN NEW.owner_id != 'dev-owner' AND (
        EXISTS (SELECT 1 FROM cli_tokens WHERE owner_id = 'dev-owner' AND agent_id IS NULL)
        OR EXISTS (SELECT 1 FROM hosts WHERE owner_id = 'dev-owner'))
      BEGIN SELECT RAISE(ABORT, 'replacement requires completed adoption'); END`);
    store.insertHost({ id: 'local', ownerId: 'dev-owner', kind: 'local', provider: 'mock', name: 'Garden', settings: {}, createdAt: 'now' });
    // cli.ts locates the install via its own source path. Give it an empty
    // install and HOME, even when the developer's checkout has local settings.
    cpSync(resolve('src'), join(dir, 'src'), { recursive: true });
    cpSync(resolve('package.json'), join(dir, 'package.json'));
    symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'dir');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const create = () => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'accounts', 'create', 'garden', '--host-owner', '--cli-token', ...(format === 'json' ? ['--json'] : [])], {
      cwd: dir, encoding: 'utf8', timeout: 20_000,
      env: scriptEnv(dir, bin, { HATCHABOT_DB: house, HATCHABOT_AUTH: 'accounts' }),
    });
    const version = db.pragma('user_version', { simple: true });
    const busy = create();
    if (busy.error) throw busy.error;
    expect(db.pragma('user_version', { simple: true })).toBe(version);
    expect(busy.status, busy.stderr).toBe(1);
    expect(busy.stderr).toContain('hatchabot accounts create USERNAME --host-owner');
    expect(busy.stderr).toContain(process.platform === 'darwin' ? 'launchctl unload' : 'systemctl --user stop hatchabot');
    expect(busy.stderr).toContain(process.platform === 'darwin' ? 'launchctl load' : 'systemctl --user start hatchabot');
    expect(store.countLocalAccounts()).toBe(0);
    expect(store.localHostOwnerId()).toBe('dev-owner');
    lock.release();
    const offline = create();
    if (offline.error) throw offline.error;
    expect(offline.status, offline.stderr).toBe(0);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_STEPS.length);
    const id = store.localAccountByUsername('garden')!.id;
    expect(store.localHostOwnerId()).toBe(id);
    const json = format === 'json' ? JSON.parse(offline.stdout) : undefined;
    const cliToken = json?.cliToken ?? /CLI token \(expires [^)]+\):\n  (\S+)/.exec(offline.stdout)?.[1];
    expect(typeof cliToken).toBe('string');
    const app = Fastify();
    try {
      // Reopen as the server does, with its own serving lease.
      const serving = new Store(db);
      await registerInstallSignIn(app, { mode: 'accounts', secret: Buffer.alloc(32, 2), store: serving,
        cliToken: t => serving.resolveCliToken(t) });
      const me = (token: string) => app.inject({ url: '/v1/local-accounts/me', headers: { authorization: `Bearer ${token}` } });
      expect((await me(shared.token)).statusCode).toBe(401);
      expect((await me(second.token)).statusCode).toBe(401);
      const replacement = await me(cliToken);
      expect(replacement.statusCode).toBe(200);
      expect(replacement.json().id).toBe(id);
    } finally { await app.close(); }
    const notice = /3 shared-owner CLI tokens ended.*Settings/;
    if (json) {
      expect(json).toMatchObject({ id, revokedCliTokens: 3, adoptionNotice: expect.stringMatching(notice) });
      expect(new URL(json.claimUrl).searchParams.get('claim')).toBeTruthy();
    } else {
      expect(offline.stdout).toMatch(notice);
    }
  } finally { db.close(); lock.release(); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
