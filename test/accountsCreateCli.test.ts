import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { cpSync, existsSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { registerInstallSignIn } from '../src/api/routes.js';
import { _resetLoginThrottle } from '../src/api/signIn/auth.js';
import { Store } from '../src/store/store.js';
import { fixtureBin, fixtureLauncher, readerHome, scriptEnv, systemTool } from './helpers/scriptEnv.js';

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
    writeFileSync(join(dir, '.env'), 'HATCHABOT_PUBLIC_URL=https://box.example.com\n');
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

  const cli = (...args: string[]) => runCli(['accounts', ...args]);

  function runCli(args: string[], preloads: string[] = []) {
    const launch = fixtureLauncher(dir, dir, path);
    const r = launch(process.execPath, ['--import', 'tsx', ...preloads, 'src/cli.ts', ...args], {
      cwd: dir, encoding: 'utf8', timeout: 20_000,
      env: scriptEnv(dir, path, { TMPDIR: dir, HATCHABOT_DB: db, HATCHABOT_AUTH: 'accounts', HATCHABOT_TAILSCALE_BIN: join(path, 'no-tailscale') }),
    });
    if (r.error) throw r.error;
    return { code: r.status, out: r.stdout, err: r.stderr };
  }

  it('reports an unresolved macOS export without printing its second assignment in either command (HB-1892)', () => {
    const password = 'made-up-second-assignment';
    writeFileSync(join(dir, '.env'), `export HATCHABOT_PUBLIC_URL=https://box.example.com HATCHABOT_PASSWORD=${password}\n`);
    // Load the native tooling on the host platform, then exercise the CLI's default reader selection.
    writeFileSync(join(dir, 'darwin.mjs'), "await import('./src/doctor.ts'); Object.defineProperty(process, 'platform', { value: 'darwin' });");
    for (const args of [['accounts', 'create', 'owner', '--host-owner'], ['doctor', '--url', 'fixture-invalid-url']]) {
      const result = runCli(args, ['--import', './darwin.mjs']);
      const output = result.out + result.err;
      expect(output).not.toContain(password);
      expect(output).not.toContain('HATCHABOT_PASSWORD=');
      expect(output).not.toContain('export HATCHABOT_PUBLIC_URL=');
      expect(output).toMatch(/unresolved HATCHABOT_PUBLIC_URL.*line 1/i);
      expect(result.code).toBe(1);
    }
    expect(new Store(connection).countLocalAccounts()).toBe(0);
  });

  it('makes the owner first, with a link and a CLI token that work', async () => {
    expect(cli('create', 'member').err).toMatch(/Create the owner first/);
    const made = cli('create', 'owner@example.com', '--host-owner', '--cli-token', '--json');
    expect(made.code).toBe(0);
    const j = JSON.parse(made.out);
    expect(j).toMatchObject({ username: 'owner@example.com', hostOwner: true, authMode: 'accounts' });
    expect(j.claimUrl).toMatch(/^https:\/\/box\.example\.com\/\?claim=[\w-]{16,}$/);
    expect(j.claimUrlNote).toBeUndefined();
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

  it.each([
    ['0.0.0.0', 'http://localhost:9137', false],
    ['::', 'https://localhost:9137', true],
    ['box.example.org', 'http://box.example.org:9137', false],
    ['192.0.2.8', 'http://192.0.2.8:9137', true],
    ['fd00::5', 'https://[fd00::5]:9137', false],
  ] as const)('prints a local-only claim link for %s (HB-1891)', (bind, origin, json) => {
    const lines = [`HATCHABOT_BIND=${bind}`, 'PORT=9137'];
    if (origin.startsWith('https:')) {
      const cert = join(dir, 'server.crt'), key = join(dir, 'server.key');
      const config = join(dir, 'openssl.cnf');
      const san = bind === '::' ? 'DNS:localhost' : `IP:${bind}`;
      writeFileSync(config, `[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=${san}\n`);
      const pair = fixtureLauncher(dir, dir, path)(systemTool('openssl'), ['req', '-x509', '-newkey', 'rsa:2048',
        '-nodes', '-days', '1', '-config', config, '-subj', '/CN=fixture', '-out', cert, '-keyout', key],
      { cwd: dir, env: scriptEnv(dir, path), encoding: 'utf8' });
      expect(pair.status, pair.stderr).toBe(0);
      lines.push(`HATCHABOT_TLS_CERT=${cert}`, `HATCHABOT_TLS_KEY=${key}`);
    }
    writeFileSync(join(dir, '.env'), lines.join('\n') + '\n');
    const made = cli('create', 'owner', '--host-owner', ...(json ? ['--json'] : []));
    expect(made.code, made.err).toBe(0);
    const result = json ? JSON.parse(made.out) : undefined;
    const link = new URL(json ? result.claimUrl : made.out.match(/https?:\/\/\S+\?claim=[\w-]+/)![0]);
    expect(link.origin).toBe(origin);
    expect(link.searchParams.get('claim')).toBeTruthy();
    expect(json ? result.claimUrlNote : made.out).toMatch(/opens only on this machine.*set HATCHABOT_PUBLIC_URL for a link to share/i);
  });

  it('asks for a browser address before creating an account on a scoped IPv6 listener', () => {
    writeFileSync(join(dir, '.env'), 'HATCHABOT_BIND=fe80::5%fixture0\nPORT=9137\n');
    const made = cli('create', 'owner', '--host-owner');
    expect(made.code).toBe(1);
    expect(made.err).toContain('Set HATCHABOT_PUBLIC_URL');
    expect(made.out + made.err).not.toMatch(/%25fixture0|\?claim=/);
    expect(new Store(connection).countLocalAccounts()).toBe(0);
  });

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

  it('a password reset here signs its person in at once, on a running Hatchabot and on one started later (HB-2179)', async () => {
    _resetLoginThrottle();
    const store = new Store(connection);
    for (const username of ['robin', 'kim', 'avery']) {
      store.insertLocalAccount({ id: `acct-${username}`, username, pwHash: '00'.repeat(32), pwSalt: 'forgotten', hostOwner: username === 'robin', createdAt: new Date().toISOString() } as never);
    }
    const start = (f: FastifyInstance) => registerInstallSignIn(f, { secret: Buffer.alloc(32, 9), mode: 'accounts', store: new Store(connection) });
    const login = async (f: FastifyInstance, username: string, password: string, from: string) =>
      (await f.inject({ method: 'POST', url: '/v1/login', remoteAddress: from, payload: { username, password } })).statusCode;
    await start(app);
    const later = Fastify();
    try {
      for (const username of ['robin', 'kim']) {
        for (let i = 0; i < 10; i++) expect(await login(app, username, `guess ${i}`, `192.0.2.${username.length}`)).toBe(401);
        expect(await login(app, username, 'guess', '192.0.2.40')).toBe(429);
        expect(cli('reset-password', username, 'a new long password').code).toBe(0);
      }
      for (let i = 0; i < 10; i++) expect(await login(app, 'avery', `guess ${i}`, '192.0.2.50')).toBe(401);
      expect(await login(app, 'robin', 'a new long password', '192.0.2.41')).toBe(200); // was 429 for up to a day
      await app.close();
      _resetLoginThrottle();
      await start(later);
      expect(await login(later, 'kim', 'a new long password', '192.0.2.41')).toBe(200);
      // A lock it read back at its start ends with a reset made while it runs, too.
      expect(await login(later, 'avery', 'guess', '192.0.2.51')).toBe(429);
      expect(cli('reset-password', 'avery', 'a new long password').code).toBe(0);
      expect(await login(later, 'avery', 'a new long password', '192.0.2.41')).toBe(200);
    } finally { await later.close(); _resetLoginThrottle(); }
  }, 90_000);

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
