import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { Store } from '../src/store/store.js';
import { registerInstallSignIn } from '../src/api/routes.js';
import { routesWorld } from './helpers/routesWorld.js';

/** Command-line tokens: what a scoped one opens, and the shape of a request for a new one. */

describe('a rehost-scoped token', () => {
  it.each([true, false])('opens the move routes and nothing else with a supplied resolver (%s)', async supplied => {
    let reads = 0;
    const db = new Database(':memory:', { verbose(sql) {
      if (typeof sql === 'string' && /^SELECT\b[\s\S]*\bFROM\s+cli_tokens\b/i.test(sql.trim())) reads++;
    } });
    const store = new Store(db);
    const resolve = vi.spyOn(store.accounts, 'resolveCliToken');
    const f = Fastify();
    await registerInstallSignIn(f, { secret: Buffer.alloc(32, 9), mode: 'accounts', store,
      ...(supplied && { cliToken: store.resolveCliToken.bind(store) }) });
    f.get('/v1/agents', async () => []);
    f.post('/v1/agents/preflight', async () => ({ ok: true }));
    f.get('/v1/cli-tokens', async () => []);
    f.post('/v1/agents', async () => ({}));
    store.insertLocalAccount({ id: 'acct-1', username: 'robin', pwHash: 'x', pwSalt: 'y', hostOwner: true, disabled: false, createdAt: 'now' } as never);
    const scoped = store.createCliToken('dev-owner', 'peer', 90, 'rehost').token;
    store.adoptLocalOwnerData('acct-1');
    const full = store.createCliToken('acct-1', 'cli').token;
    const as = (token: string, method: 'GET' | 'POST', url: string) => f.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: method === 'POST' ? {} : undefined });
    reads = 0;
    expect((await as(scoped, 'GET', '/v1/agents')).statusCode).toBe(200);
    expect(reads).toBe(1);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(scoped);
    expect(resolve.mock.results[0]?.value).toEqual({ owner: 'acct-1', scope: 'rehost' });
    expect((await as(scoped, 'POST', '/v1/agents/preflight')).statusCode).toBe(200);
    expect((await as(scoped, 'GET', '/v1/cli-tokens')).statusCode).toBe(401);  // no reading the owner's tokens
    expect((await as(scoped, 'POST', '/v1/agents')).statusCode).toBe(401);     // no creating agents
    expect((await as(full, 'GET', '/v1/cli-tokens')).statusCode).toBe(200);    // a full token is unchanged
    expect(store.listCliTokens('acct-1').map((t) => t.scope).sort()).toEqual(['rehost', undefined]);
    await f.close();
    db.close();
  });
});

// From the 2026-10-23 full audit (docs/audit-2026-10-23.md): one test per fix.

const OWNER = 'user-owner';

const H = { 'x-hatchabot-owner': OWNER };

describe('a body of the wrong shape answers 400, not 500 (routes-a #3)', () => {

  it('CLI tokens: each field in its own words, label first; a body that is not an object is refused too (HB-0814)', async () => {
    const w = await routesWorld();
    const post = (payload: unknown) => w.f.inject({ method: 'POST', url: '/v1/cli-tokens', headers: H, payload: payload as never });
    expect((await post({ label: null })).json()).toEqual({ error: 'label: a string of up to 64 characters.' });
    expect((await post({ label: 7, scope: 'all' })).json()).toEqual({ error: 'label: a string of up to 64 characters.' });
    expect((await post({ scope: 'all' })).json()).toEqual({ error: "scope must be 'rehost' or absent" });
    expect((await post({ scope: null })).json()).toEqual({ error: "scope must be 'rehost' or absent" });
    // Was a token with the default label; a 400 now, and nothing is made.
    const list = await post([1]);
    expect(list.statusCode).toBe(400);
    expect((await w.f.inject({ method: 'GET', url: '/v1/cli-tokens', headers: H })).json()).toEqual([]);
    // No body, or {}: a token labelled CLI, as before.
    const made = await w.f.inject({ method: 'POST', url: '/v1/cli-tokens', headers: H });
    expect(made.statusCode).toBe(201);
    expect((await w.f.inject({ method: 'GET', url: '/v1/cli-tokens', headers: H })).json()).toMatchObject([{ label: 'CLI' }]);
  });
});
