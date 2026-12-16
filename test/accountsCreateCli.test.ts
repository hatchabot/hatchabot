import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { cpSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { registerInstallSignIn } from '../src/api/routes.js';
import { Store } from '../src/store/store.js';
import { fixtureBin, fixtureLauncher, readerHome, scriptEnv } from './helpers/scriptEnv.js';

/**
 * `hatchabot accounts create`: the owner made from a terminal (S1 — a
 * machine set up by a program has no browser). Opening the database is the
 * credential, as for reset-password; the person chooses their password on a
 * one-time link, and as the owner gets a recovery code right then.
 */

describe('accounts CLI', () => {
  let dir: string, db: string, path: string;
  const aliases: string[] = [];
  let app: FastifyInstance, connection: Database.Database;

  beforeEach(() => {
    dir = readerHome('hb-acct-');
    db = join(dir, 'hatchabot.sqlite');
    cpSync(resolve('src'), join(dir, 'src'), { recursive: true });
    cpSync(resolve('package.json'), join(dir, 'package.json'));
    symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'dir');
    connection = new Database(db);
    app = Fastify();
    path = fixtureBin(dir, aliases);
  });
  afterEach(async () => {
    try { await app.close(); } finally {
      connection.close();
      for (const root of [dir, ...aliases.splice(0)]) rmSync(root, { recursive: true, force: true });
    }
  });

  function cli(...args: string[]) {
    const launch = fixtureLauncher(dir, dir, path);
    const r = launch(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'accounts', ...args], {
      cwd: dir, encoding: 'utf8', timeout: 20_000,
      env: scriptEnv(dir, path, { TMPDIR: dir, HATCHABOT_DB: db, HATCHABOT_PUBLIC_URL: 'https://box.example.com', HATCHABOT_AUTH: 'accounts' }),
    });
    if (r.error) throw r.error;
    return { code: r.status, out: r.stdout, err: r.stderr };
  }

  it('makes the owner first, with a link and a CLI token that work', async () => {
    expect(cli('create', 'member').err).toMatch(/Create the owner first/);
    const made = cli('create', 'owner@example.com', '--host-owner', '--cli-token', '--json');
    expect(made.code).toBe(0);
    const j = JSON.parse(made.out);
    expect(j).toMatchObject({ username: 'owner@example.com', hostOwner: true, authMode: 'accounts' });
    expect(j.claimUrl).toMatch(/^https:\/\/box\.example\.com\/\?claim=[\w-]{16,}$/);
    expect(j.cliToken).toMatch(/^hatchabot_/);
    // One day unless asked: it is for finishing the setup.
    expect(Date.parse(j.cliTokenExpiresAt) - Date.now()).toBeLessThan(25 * 3600_000);

    expect(cli('create', 'second', '--host-owner').err).toMatch(/already has its owner/);

    // The server side: the link is the owner's first visit, and yields a recovery code.
    const store = new Store(connection);
    await registerInstallSignIn(app, { secret: Buffer.alloc(32, 9), mode: 'accounts', store, cliToken: (t) => store.resolveCliToken(t) });
    app.get('/v1/whoami', async () => ({ ok: true }));
    const code = new URL(j.claimUrl).searchParams.get('claim')!;
    expect((await app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'owner@example.com', password: '' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/v1/local-accounts/claim?code=${code}` })).json()).toMatchObject({ owner: true, reset: false });
    const claimed = await app.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code, password: 'chosen-by-the-owner' } });
    expect(claimed.statusCode).toBe(200);
    expect(claimed.json().recoveryCode).toMatch(/^[A-Z0-9-]{20,}$/);
    // The token authenticates as the owner.
    expect((await app.inject({ method: 'GET', url: '/v1/whoami', headers: { authorization: `Bearer ${j.cliToken}` } })).statusCode).toBe(200);
  }, 60_000);

  it('a member made afterwards claims without a recovery code (the owner can reset them)', async () => {
    expect(cli('create', 'owner', '--host-owner').code).toBe(0);
    const store = new Store(connection);
    await registerInstallSignIn(app, { secret: Buffer.alloc(32, 9), mode: 'accounts', store });

    // This sign-in mount is live. Only host-owner creation needs to adopt the installation.
    const refused = cli('create', 'another-owner', '--host-owner');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('hatchabot accounts create USERNAME --host-owner');
    expect(store.countLocalAccounts()).toBe(1);
    const made = cli('create', 'member');
    expect(made.code, made.err).toBe(0);
    const code = made.out.match(/claim=([\w-]+)/)![1]!;
    expect((await app.inject({ method: 'GET', url: `/v1/local-accounts/claim?code=${code}` })).json().owner).toBe(false);
    const claimed = await app.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code, password: 'chosen-by-member' } });
    expect(claimed.statusCode).toBe(200);
    expect(claimed.json().recoveryCode).toBeUndefined();
  }, 60_000);

  it('revokes the account\'s CLI tokens (not rehost ones), so a token from a stolen session dies with the reset', () => {
    const store = new Store(connection);
    store.insertLocalAccount({ id: 'acct-1', username: 'sam', pwHash: 'x', pwSalt: 'y', hostOwner: true, createdAt: new Date().toISOString() } as never);
    const plain = store.createCliToken('acct-1', 'laptop');
    const rehost = store.createCliToken('acct-1', 'peer', 90, 'rehost');
    const coverage = join(dir, 'parent-coverage');
    vi.stubEnv('NODE_V8_COVERAGE', coverage);
    let reset;
    try { reset = cli('reset-password', 'sam', 'a-new-long-password-1'); }
    finally { vi.unstubAllEnvs(); }
    expect(existsSync(coverage)).toBe(false); // Node otherwise copies it even into an explicit env.
    expect(reset.code, reset.out + reset.err).toBe(0);
    expect(reset.out).toMatch(/1 CLI token was revoked/);
    expect(store.ownerForCliToken(plain.token)).toBeUndefined();
    expect(store.ownerForCliToken(rehost.token)).toBe('acct-1');
  }, 60_000);
});
