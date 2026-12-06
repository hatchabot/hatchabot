import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { registerAuth } from '../src/api/signIn/auth.js';
import { registerRoutes } from '../src/api/routes.js';
import { firstAccountAdoption } from '../src/api/signIn/firstAccount.js';
import { adminAccounts } from '../src/api/safeguards.js';
import type { IdentityVerifier } from '../src/api/signIn/identity.js';
import type { SecretStore } from '../src/secrets/secretStore.js';

/**
 * Who owns this machine has one answer (HB-1686): src/store/machineOwner.ts.
 * It was worked out in nine places, three ways (whom the row for the machine
 * belongs to; the flag on a local account; either). They agreed on an
 * ordinary install and parted in two states, where an account managed the
 * people here and was refused every machine route.
 *
 * Here an install is started as src/index.ts starts one, in each state it
 * can be in, and each place is asked about each account: they give one
 * answer. And no file outside the answer's own reads the facts it is made of.
 */
class MemSecrets implements SecretStore {
  map = new Map<string, string>();
  async put(r: string, v: string) { this.map.set(r, v); }
  async get(r: string) { const v = this.map.get(r); if (v === undefined) throw new Error('missing'); return v; }
  async delete(r: string) { this.map.delete(r); }
}

type Mode = 'password' | 'accounts' | 'identity';
const LOCAL = 'host-local-default';
const OWNER_EMAIL = 'owner@example.com';
const log = { warn() {}, error() {} };
const open: FastifyInstance[] = [];
afterEach(async () => { for (const app of open.splice(0)) await app.close(); delete process.env.HATCHABOT_LOCAL_ACCOUNTS; });

/** An install started as src/index.ts starts one: the row for this machine, the sign-in, the routes. */
async function install(mode: Mode, opts: { store?: Store; localAccounts?: boolean } = {}) {
  const store = opts.store ?? new Store(new Database(':memory:'));
  if (!store.getHost(LOCAL)) {
    store.insertHost({ id: LOCAL, ownerId: store.installOwner(mode, 'dev-owner', OWNER_EMAIL), kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: new Date().toISOString() });
  }
  if (opts.localAccounts) process.env.HATCHABOT_LOCAL_ACCOUNTS = '1';
  const app = Fastify();
  open.push(app);
  const adopt = firstAccountAdoption(store, log, Date.now, mode === 'identity' ? { identityOwner: () => store.identityInstallOwner(OWNER_EMAIL) } : {});
  await registerAuth(app, {
    store, secret: Buffer.alloc(32, 7), mode,
    cliTokenOwner: (t) => store.ownerForCliToken(t), cliTokenScope: (t) => store.cliTokenScope(t),
    // A made-up Google: the token is the person's name.
    verifier: { verify: async (t: string) => ({ sub: t, email: `${t}@example.com`, emailVerified: true, expMs: Date.now() + 600_000 }) } as unknown as IdentityVerifier,
    onAuthenticated: (p) => {
      if (p.ownerId !== 'dev-owner') store.recordAccount(p.ownerId, p.email);
      adopt(p);
    },
  });
  await registerRoutes(app, {
    store, secrets: new MemSecrets(), providers: new Map([['mock', new MockProvider()]]),
    channel: { pool: { availableCount: () => 0 }, release: async () => {} } as any,
    authMode: mode,
  });
  /** Signed in with Google: the session cookie. */
  const google = async (name: string): Promise<Record<string, string>> => {
    const r = await app.inject({ method: 'POST', url: '/v1/session', payload: { idToken: name } });
    expect(r.statusCode, r.body).toBe(200);
    return { cookie: r.cookies.map((c) => `${c.name}=${c.value}`).join('; ') };
  };
  /** A local account, by a command-line token of its own. */
  const token = (id: string): Record<string, string> => ({ authorization: `Bearer ${store.createCliToken(id, 'test').token}` });
  const member = (id: string, hostOwner = false): string => {
    store.insertLocalAccount({ id, username: id.replace('acct-', ''), pwHash: 'x', pwSalt: 'y', hostOwner, disabled: false, createdAt: new Date().toISOString() } as never);
    return id;
  };
  /**
   * Every place that decides it, asked about one account. `undefined`: this
   * place does not exist here (the accounts' routes, with no local accounts).
   */
  const ask = async (id: string, headers: Record<string, string>) => {
    const get = (url: string) => app.inject({ url, headers });
    const account = await get('/v1/account');
    const backups = await get('/v1/backups');
    const roster = await get('/v1/local-accounts');
    const mine = await get('/v1/local-accounts/me');
    expect(account.statusCode, account.body).toBe(200);
    return {
      // What the page is told, and what a machine route answers (ownsLocalHost: 77 routes).
      page: (account.json() as { hostOwner: boolean }).hostOwner,
      machineRoute: backups.statusCode !== 403,
      // Who manages the accounts, and what an account is told of itself.
      accounts: roster.statusCode === 404 ? undefined : roster.statusCode === 200,
      ownAccount: mine.statusCode === 200 ? (mine.json() as { hostOwner: boolean }).hostOwner : undefined,
      // Who must hold a second factor at the public address; the same list, as `hatchabot doctor` reads it.
      ownerRights: mode === 'password' ? undefined : app.publicAccess!.hasOwnerRights(id),
      doctor: mode === 'password' ? undefined : adminAccounts(store.rawDb(), mode).some((a) => a.id === id),
    };
  };
  /** One answer: every place that exists here says `owner`. */
  const expectOwner = async (id: string, headers: Record<string, string>, owner: boolean, what: string) => {
    const said = await ask(id, headers);
    const want = Object.fromEntries(Object.entries(said).map(([place, a]) => [place, a === undefined ? undefined : owner]));
    expect(said, what).toEqual(want);
    expect(store.isMachineOwner(id), what).toBe(owner);
  };
  return { store, app, google, token, member, expectOwner };
}

const firstAccount = async (w: Awaited<ReturnType<typeof install>>): Promise<string> => {
  const made = await w.app.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username: 'robin', password: 'a long made-up phrase 71' } });
  expect(made.statusCode, made.body).toBe(201);
  return (made.json() as { id: string }).id;
};

describe('who owns this machine: one answer, in each state of an install', () => {
  it('one shared password: the one caller', async () => {
    const w = await install('password');
    await w.expectOwner('dev-owner', {}, true, 'the one caller');
    // Nobody signs in as themselves, so nobody is asked for a second factor.
    expect(adminAccounts(w.store.rawDb(), 'password')).toEqual([]);
  });

  it('accounts: account #1, and nobody else', async () => {
    const w = await install('accounts');
    const one = await firstAccount(w);
    await w.expectOwner(one, w.token(one), true, 'account #1');
    const sam = w.member('acct-sam');
    await w.expectOwner(sam, w.token(sam), false, 'a second account');
    expect(w.store.machineOwners()).toEqual([one]);
  });

  it('accounts: an owner whose hand-over left the row for the machine behind is the owner all the same', async () => {
    // `hatchabot accounts create --host-owner` makes the account, then takes the old owner's rows in a second step.
    const w = await install('accounts');
    const pat = w.member('acct-pat', true);
    expect(w.store.localHostOwnerId()).toBe('dev-owner');
    await w.expectOwner(pat, w.token(pat), true, 'the owner, before the row is theirs');
    const sam = w.member('acct-sam');
    await w.expectOwner(sam, w.token(sam), false, 'a second account');
  });

  it('Google sign-in: nobody until the owner has signed in, then the owner', async () => {
    const w = await install('identity');
    const sam = await w.google('sam');
    await w.expectOwner('user-sam', sam, false, 'someone else, first to sign in');
    const owner = await w.google('owner');
    await w.expectOwner('user-owner', owner, true, 'the owner');
    await w.expectOwner('user-sam', sam, false, 'someone else, after');
  });

  it('Google sign-in with local accounts: the Google owner, and a local account made as an owner', async () => {
    const w = await install('identity', { localAccounts: true });
    const owner = await w.google('owner');
    await w.expectOwner('user-owner', owner, true, 'the Google owner');
    const sam = w.member('acct-sam');
    await w.expectOwner(sam, w.token(sam), false, 'a local account');
    // `hatchabot accounts create <name> --host-owner` asks only whether a local account has the flag: it
    // managed the accounts, held owner rights, and every machine route refused it.
    const pat = w.member('acct-pat', true);
    w.store.adoptLocalOwnerData(pat);
    await w.expectOwner(pat, w.token(pat), true, 'a local account made with --host-owner');
    await w.expectOwner('user-owner', owner, true, 'the Google owner, after that');
    await w.expectOwner(sam, w.token(sam), false, 'the local account, after that');
    // The row's owner first: the one a notice goes to.
    expect(w.store.machineOwners()).toEqual(['user-owner', pat]);
    // An owner's account is not removed, whichever way it is one; anyone else's is.
    const roster = (await w.app.inject({ url: '/v1/local-accounts', headers: owner })).json() as Array<{ id: string; hostOwner: boolean }>;
    expect(roster.map((a) => [a.id, a.hostOwner]).sort()).toEqual([[pat, true], [sam, false]]);
    expect((await w.app.inject({ method: 'DELETE', url: `/v1/local-accounts/${pat}`, headers: owner })).statusCode).toBe(400);
    expect((await w.app.inject({ method: 'DELETE', url: `/v1/local-accounts/${sam}`, headers: owner })).statusCode).toBe(200);
  });

  it('accounts, on a database a Google account had set up: account #1 owns the machine it was made on', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: LOCAL, ownerId: 'user-owner', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'then' });
    store.recordAccount('user-owner', OWNER_EMAIL);
    const old = { authorization: `Bearer ${store.createCliToken('user-owner', 'from before').token}` };
    const w = await install('accounts', { store });
    // Made on the machine itself (or with its setup code): it managed the accounts and no machine route answered it.
    const one = await firstAccount(w);
    await w.expectOwner(one, w.token(one), true, 'account #1');
    // The Google account can no longer sign in, nor can a token of its own from before. It is still
    // named an owner, and what it made stays its own, out of reach: HB-1693.
    expect((await w.app.inject({ url: '/v1/account', headers: old })).statusCode).toBe(401);
    expect(w.store.machineOwners()).toEqual(['user-owner', one]);
  });
});

describe('the facts that answer is made of are read in one place', () => {
  // The flag on a local account, and whom the row for this machine belongs to.
  const FACTS = /\.hostOwner\b|host_owner|localHostOwnerId\(|owner_id FROM hosts WHERE kind = 'local'|kind === 'local'\)\?\.ownerId/;
  const MAY_READ: Record<string, string> = {
    'src/store/machineOwner.ts': 'the answer',
    'src/store/store.ts': 'the rows themselves, and the hand-over that makes an owner (installOwner, adoptLocalOwnerData, mayTakeOverInstall)',
    'src/orchestrator/accounts/familyAccounts.ts': 'knows the account its own switch made and never finished, by what that switch wrote',
    'src/cli.ts': '`accounts create --host-owner` makes the one local account that carries the flag: it asks whether one does already',
  };
  // A machine row's owner held against someone. Of a runner that is who added it; of this machine it
  // is the question itself, written the long way (`local.ownerId === ownerId`, a line under the find).
  const ROW = /\b(?:localHost|local|host|h)\??\.ownerId\s*[!=]==|[!=]==\s*(?:localHost|local|host|h)\??\.ownerId\b/;
  const MAY_COMPARE: Record<string, string> = {
    'src/store/store.ts': 'ownsHost: a runner is whose added it, and this machine asks the answer',
    'src/api/data/transferRoutes.ts': 'where an agent may be placed: a runner of one\'s own, or this machine, which is everyone\'s',
    'src/orchestrator/lifecycle/agentRecords.ts': 'where an agent may be placed, the same',
    'src/orchestrator/memorySearch/memorySearch.ts': 'a runner\'s memory search service; this machine\'s asks its caller (ownsLocal)',
    'src/orchestrator/console/browser.ts': 'two machines held against each other, not against a caller',
  };
  const files = (dir: string): string[] => readdirSync(resolve(dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
  const having = (what: RegExp): string[] => files('src').filter((f) => what.test(readFileSync(resolve(f), 'utf8'))).sort();

  // A file named here and not allowed decides who owns the machine on its own:
  // it asks Store.isMachineOwner, Store.machineOwners or Store.ownsHost instead.
  it('no other file of src/ reads the flag or the row\'s owner', () => {
    expect(having(FACTS)).toEqual(Object.keys(MAY_READ).sort());
  });
  it('no other file of src/ holds a machine row\'s owner against a caller', () => {
    expect(having(ROW)).toEqual(Object.keys(MAY_COMPARE).sort());
  });

  it('the check sees each way it was written', () => {
    for (const line of [
      'if (me) return me.hostOwner && !me.disabled ? me : undefined;',
      'const hostOwner = store.localHostOwnerId();',
      "const hostOwner = store.listHosts(me).find((h) => h.kind === 'local')?.ownerId;",
      'db.prepare(`SELECT id, username FROM local_accounts WHERE host_owner = 1 AND disabled = 0`)',
      "db.prepare(`SELECT owner_id FROM hosts WHERE kind = 'local'`)",
    ]) expect(FACTS.test(line), line).toBe(true);
    for (const line of [
      'return !!local && local.ownerId === ownerId;',
      "if (store.listHosts(pid).some((h) => h.kind === 'local' && h.ownerId === pid)) return { id: pid };",
      'if (localHost && localHost.ownerId !== ownerIdOf(req)) {',
      "const hostLocal = host.kind === 'local' && host.ownerId === opts.ownerId;",
    ]) expect(ROW.test(line), line).toBe(true);
    // What a route answers with, an account being made, an agent's owner: none is a read of either.
    for (const line of ['hostOwner: ownsLocalHost(req),', 'hostOwner: true, disabled: false,', "const hostLocal = host.kind === 'local' && store.isMachineOwner(opts.ownerId);", 'const mine = agent.ownerId === ownerId;']) {
      expect(FACTS.test(line) || ROW.test(line), line).toBe(false);
    }
  });
});
