import { provisionRunning } from './helpers/provisionRunning.js';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { Store } from '../src/store/store.js';
import { MockProvider, importsTook } from '../src/providers/mockProvider.js';
import { testWorld } from './helpers/testWorld.js';
import type { ExecResult, RuntimeProvider } from '../src/providers/provider.js';
import { OAuthStateJar, gogAccounts, googleAuthUrl, materializeConnection, parseOAuthClient, syncConnections, GOOGLE_CLIENT_REF } from '../src/orchestrator/google/googleConnections.js';
import { stripManagedSections } from '../src/orchestrator/transfer/template.js';
import { syncDataSourceDocs } from '../src/orchestrator/files/agentsMd.js';
import { urlIs } from './helpers/urlHost.js';
import { makeWorld, seedRunningAgent, as } from './support/world.js';
import { until } from './helpers/until.js';
import { agentsMdSyncAnswer, isAgentsMdSyncRead } from './helpers/agentsMdReads.js';

/** The browser-binding cookie the start route set (night review, 2026-09-28). */
const nonceOf = (res: { cookies: Array<{ name: string; value: string }> }) => res.cookies.find((c) => c.name === 'hb_oauth')?.value ?? '';

/**
 * Platform-managed Google connections: the control plane owns the OAuth
 * round-trip and materializes attached accounts into agent containers via
 * `gog auth import`. Google itself is mocked at the fetch seam.
 */

const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };

const googleMock = (opts: { email?: string; refresh?: string; scope?: string } = {}) => {
  const calls: Array<{ url: string; body?: string }> = [];
  const fetchImpl = (async (url: any, init?: any) => {
    const u = String(url);
    calls.push({ url: u, body: init?.body ? String(init.body) : undefined });
    if (urlIs(u, 'oauth2.googleapis.com', '/token')) {
      return new Response(JSON.stringify({ access_token: 'at-1', refresh_token: opts.refresh ?? 'rt-secret-1', ...(opts.scope !== undefined ? { scope: opts.scope } : {}) }), { headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('userinfo')) {
      return new Response(JSON.stringify({ email: opts.email ?? 'chris@example.com' }), { headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
};

async function world(oauthFetch?: typeof fetch) {
  const { store, secrets, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Mailer', slug: 'mailer', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
  const { runtimeRef } = await provisionRunning(provider, {
    agentId: 'a1', slug: 'mailer',
    workspace: { files: {}, configPatch: { agentId: 'mailer', authMode: 'api-key' } }, env: {},
  } as any);
  store.setAgentRuntimeRef('a1', runtimeRef);
  store.setAgentState('a1', 'RUNNING');
  await register({
    channel: { pool: { availableCount: () => 0 }, release: async () => {} } as any,
    oauthFetch,
  });
  return { store, f, provider, secrets };
}

const configureClient = (f: any) =>
  f.inject({ method: 'PUT', url: '/v1/google-oauth/client', headers: H, payload: { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'FAKE-FIXTURE-VALUE' } });

describe('unit pieces', () => {
  it('auth URL always re-prompts consent (refresh token depends on it) and carries the scopes', () => {
    const u = new URL(googleAuthUrl('cid', 'https://x/cb', 'st', ['gmail', 'calendar']));
    expect(u.searchParams.get('prompt')).toBe('consent');
    expect(u.searchParams.get('access_type')).toBe('offline');
    expect(u.searchParams.get('scope')).toContain('https://mail.google.com/');
    expect(u.searchParams.get('scope')).toContain('auth/calendar');
    expect(u.searchParams.get('state')).toBe('st');
  });

  it('state tokens are single-use and owner-bound', () => {
    const jar = new OAuthStateJar();
    const s = jar.issue('me', ['gmail']);
    expect(jar.consume(s)).toEqual({ ownerId: 'me', services: ['gmail'] });
    expect(jar.consume(s)).toBeNull(); // spent
    expect(jar.consume('made-up')).toBeNull();
  });

  it('parseOAuthClient refuses junk', () => {
    expect(parseOAuthClient('{"clientId":"a","clientSecret":"b"}')).toEqual({ clientId: 'a', clientSecret: 'b' });
    expect(parseOAuthClient('not json')).toBeNull();
    expect(parseOAuthClient('{"clientId":""}')).toBeNull();
  });
});

describe('OAuth client setup', () => {
  it('host-owner gated writes; status readable by anyone, secret never echoed', async () => {
    const { f } = await world();
    const stranger = await f.inject({ method: 'PUT', url: '/v1/google-oauth/client', headers: { 'x-hatchabot-owner': 'someone-else' }, payload: { clientId: 'fake-cid.apps.example', clientSecret: 'FAKE-FIXTURE-VAL2' } });
    expect(stranger.statusCode).toBe(403);
    expect((await configureClient(f)).statusCode).toBe(200);
    const status = await f.inject({ method: 'GET', url: '/v1/google-oauth/client', headers: { 'x-hatchabot-owner': 'someone-else' } });
    expect(status.json()).toMatchObject({ configured: true, clientId: 'cid.apps.googleusercontent.com' });
    expect(status.body).not.toContain('FAKE-FIXTURE-VALUE');
    expect(status.json().redirectUri).toMatch(/\/v1\/connections\/google\/callback$/);
  });
});

describe('replacing or removing the OAuth client', () => {
  const OTHER = { clientId: 'other-cid.apps.googleusercontent.com', clientSecret: 'FAKE-FIXTURE-OTHER' };
  async function connected() {
    const { fetchImpl } = googleMock();
    const w = await world(fetchImpl);
    await configureClient(w.f);
    const start = await w.f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: {} });
    const state = new URL(start.json().url).searchParams.get('state')!;
    await w.f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${state}`, headers: H, cookies: { hb_oauth: nonceOf(start) } });
    return { ...w, connId: w.store.listConnections(OWNER)[0]!.id };
  }
  const put = (f: any, payload: object) => f.inject({ method: 'PUT', url: '/v1/google-oauth/client', headers: H, payload });

  it('a different client ID is refused while connections from the old one exist, naming how many (B058)', async () => {
    const w = await connected();
    expect(w.store.getConnection(w.connId)!.clientId).toBe('cid.apps.googleusercontent.com');
    const res = await put(w.f, OTHER);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'google_client_change', reconnect: 1 });
    expect(JSON.parse(await w.secrets.get('google-oauth/client')).clientId).toBe('cid.apps.googleusercontent.com');
    // A new secret for the same client keeps working without a question.
    expect((await put(w.f, { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'FAKE-FIXTURE-ROTATED' })).statusCode).toBe(200);
  });

  it('confirmed, the old connections show as needing a reconnect and are not imported with the new client (B058)', async () => {
    const w = await connected();
    w.store.attachConnection('a1', w.connId, false);
    const res = await put(w.f, { ...OTHER, confirm: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().reconnect).toBe(1);
    const list = (await w.f.inject({ method: 'GET', url: '/v1/connections', headers: H })).json().connections;
    expect(list[0]).toMatchObject({ needsReconnect: true });
    expect(list[0].clientId).toBeUndefined();
    const ref = w.store.getAgent('a1')!.runtimeRef!;
    const r = await materializeConnection({ store: w.store, secrets: w.secrets, provider: w.provider }, { id: 'a1', slug: 'mailer', runtimeRef: ref }, w.connId);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/connect it again/);
  });

  describe('a new secret for the same client reaches the agents holding its accounts (HB-0427)', () => {
    const CID = 'cid.apps.googleusercontent.com';
    /** Imported after the consent and before the new secret, as a working agent's was. */
    const imported = async (w: { store: Store; connId: string }) => {
      w.store.markConnectionMaterialized('a1', w.connId, w.store.getConnection(w.connId)!.createdAt);
      await new Promise((r) => setTimeout(r, 3));
    };
    const attachment = async (f: any) => (await f.inject({ method: 'GET', url: '/v1/connections', headers: H })).json().connections[0].attachedTo[0];
    const pushed = (w: { provider: MockProvider }, value: string) => {
      const scripts = w.provider.execLog.filter((a) => a[0] === 'sh').map((a) => a[1] ?? '');
      return scripts.some((x) => x.includes('gog auth credentials') && [...x.matchAll(/echo "([A-Za-z0-9+/=]+)" \| base64 -d > /g)].some((m) => Buffer.from(m[1]!, 'base64').toString('utf8').includes(value)));
    };

    it('a running agent gets it, and is not left marked', async () => {
      const w = await connected();
      w.store.attachConnection('a1', w.connId, false);
      await imported(w);
      const res = await put(w.f, { clientId: CID, clientSecret: 'FAKE-FIXTURE-ROTATED' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ reconnect: 0, pushing: 1, waiting: 0 });
      await until("the push to the agent to clear its mark", async () => (await attachment(w.f)).secretPending === false);
      expect(pushed(w, 'FAKE-FIXTURE-ROTATED')).toBe(true);
      expect(await attachment(w.f)).toMatchObject({ secretPending: false, stale: false });
    });

    it('a stopped agent is marked as waiting, not given a check mark, until its next sync', async () => {
      const w = await connected();
      w.store.attachConnection('a1', w.connId, false);
      await imported(w);
      w.store.setAgentState('a1', 'STOPPED');
      w.provider.execLog.length = 0;
      const res = await put(w.f, { clientId: CID, clientSecret: 'FAKE-FIXTURE-ROTATED' });
      expect(res.json()).toMatchObject({ pushing: 0, waiting: 1 });
      expect(pushed(w, 'FAKE-FIXTURE-ROTATED')).toBe(false);
      const list = (await w.f.inject({ method: 'GET', url: '/v1/connections', headers: H })).json().connections;
      expect(list[0].attachedTo[0]).toMatchObject({ secretPending: true, stale: false });
      expect(list[0].secretPendingCount).toBe(1);
      expect(list[0].clientSecretAt).toBeUndefined();
      // Its next start imports it with the new secret, which clears the mark.
      const r = await materializeConnection({ store: w.store, secrets: w.secrets, provider: w.provider }, { id: 'a1', slug: 'mailer', runtimeRef: w.store.getAgent('a1')!.runtimeRef! }, w.connId);
      expect(r.ok).toBe(true);
      expect(await attachment(w.f)).toMatchObject({ secretPending: false });
    });

    it('saving the same secret again changes nothing and pushes nothing', async () => {
      const w = await connected();
      w.store.attachConnection('a1', w.connId, false);
      await imported(w);
      w.provider.execLog.length = 0;
      const res = await put(w.f, { clientId: CID, clientSecret: 'FAKE-FIXTURE-VALUE' });
      expect(res.json()).toMatchObject({ pushing: 0, waiting: 0 });
      expect(await attachment(w.f)).toMatchObject({ secretPending: false });
      await new Promise((r) => setTimeout(r, 20));
      expect(w.provider.execLog.filter((a) => a[0] === 'sh')).toEqual([]);
    });

    it('a connection from another client is not touched by a change to this one', async () => {
      const w = await connected();
      w.store.insertConnection({ id: 'c-other', ownerId: OWNER, kind: 'google', email: 'other@example.org', services: [], secretRef: 'connection/c-other', clientId: 'someone-elses.apps.example' });
      w.store.attachConnection('a1', 'c-other', false);
      const res = await put(w.f, { clientId: CID, clientSecret: 'FAKE-FIXTURE-ROTATED', confirm: true });
      expect(res.json()).toMatchObject({ pushing: 0, waiting: 0 });
    });
  });

  it('Remove then Save of a different client is still caught (B058)', async () => {
    const w = await connected();
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/google-oauth/client', headers: H })).statusCode).toBe(200);
    expect((await put(w.f, OTHER)).statusCode).toBe(409);
  });

  it('connections from before the client was recorded count as made by the client set now (B058)', async () => {
    const w = await world();
    await configureClient(w.f);
    w.store.insertConnection({ id: 'c-old', ownerId: OWNER, kind: 'google', email: 'mara@example.org', services: [], secretRef: 'connection/c-old' });
    expect(w.store.getConnection('c-old')!.clientId).toBeNull();
    expect((await put(w.f, OTHER)).json()).toMatchObject({ reconnect: 1 });
  });

  it('a failed delete in the secret store is an error, not "removed" (C051)', async () => {
    const w = await world();
    await configureClient(w.f);
    w.secrets.delete = async () => { throw new Error('vault locked'); };
    const res = await w.f.inject({ method: 'DELETE', url: '/v1/google-oauth/client', headers: H });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatch(/still set/);
    expect((await w.f.inject({ method: 'GET', url: '/v1/google-oauth/client', headers: H })).json().configured).toBe(true);
  });
});

describe('the consent round-trip', () => {
  it('a callback from a different browser than the one that pressed Connect is refused (night review)', async () => {
    const { fetchImpl } = googleMock();
    const { f } = await world(fetchImpl);
    await configureClient(f);
    const start = await f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: {} });
    const state = new URL(start.json().url).searchParams.get('state');
    const other = await f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${state}` });
    expect(other.statusCode).toBe(400);
    expect(other.body).toMatch(/different browser/);
  });
  it('start → callback stores the connection; the refresh token lives only in the vault', async () => {
    const { calls, fetchImpl } = googleMock();
    const { f, store, secrets } = await world(fetchImpl);
    await configureClient(f);
    const start = await f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: { services: ['gmail', 'calendar'] } });
    expect(start.statusCode).toBe(200);
    const state = new URL(start.json().url).searchParams.get('state')!;

    const cb = await f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=authcode&state=${state}`, headers: H, cookies: { hb_oauth: nonceOf(start) } });
    expect(cb.statusCode).toBe(200);
    expect(cb.body).toContain('chris@example.com');
    expect(cb.body).not.toContain('rt-secret-1'); // never in the page

    const conns = store.listConnections(OWNER);
    expect(conns).toHaveLength(1);
    expect(conns[0]).toMatchObject({ kind: 'google', email: 'chris@example.com', services: ['gmail', 'calendar'] });
    await expect(secrets.get(`connection/${conns[0]!.id}`)).resolves.toBe('rt-secret-1');
    // the exchange sent the code, not any stored secret
    expect(calls.some((c) => c.url.includes('/token') && c.body?.includes('code=authcode'))).toBe(true);

    // vault list shows it, token still not echoed
    const list = await f.inject({ method: 'GET', url: '/v1/connections', headers: H });
    expect(list.json().connections[0].email).toBe('chris@example.com');
    expect(list.body).not.toContain('rt-secret-1');
  });

  it('an inherited name such as constructor is not a service (#173)', async () => {
    const { f } = await world(googleMock().fetchImpl);
    await configureClient(f);
    const only = await f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: { services: ['constructor', 'toString', '__proto__'] } });
    expect(only.statusCode).toBe(400);
    const mixed = await f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: { services: ['constructor', 'gmail'] } });
    expect(mixed.statusCode).toBe(200);
    const scope = new URL(mixed.json().url).searchParams.get('scope')!;
    expect(scope).toBe('openid email https://mail.google.com/');
    expect(new URL(googleAuthUrl('cid', 'https://x/cb', 'st', ['constructor', 'docs'])).searchParams.get('scope')).toBe('openid email https://www.googleapis.com/auth/documents');
  });

  it('records only the services Google granted, and says which were not (#174)', async () => {
    const granted = 'openid https://www.googleapis.com/auth/userinfo.email https://mail.google.com/';
    const { fetchImpl } = googleMock({ email: 'grandma@example.org', scope: granted });
    const { f, store } = await world(fetchImpl);
    await configureClient(f);
    const start = await f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: { services: ['gmail', 'calendar'] } });
    const state = new URL(start.json().url).searchParams.get('state')!;
    const cb = await f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${state}`, headers: H, cookies: { hb_oauth: nonceOf(start) } });
    expect(cb.statusCode).toBe(200);
    expect(cb.body).toContain('Connected for Gmail only: Calendar was not granted');
    expect(store.listConnections(OWNER)[0]).toMatchObject({ email: 'grandma@example.org', services: ['gmail'] });

    // Nothing granted: nothing stored.
    const none = googleMock({ email: 'grandpa@example.org', scope: 'openid https://www.googleapis.com/auth/userinfo.email' });
    const w2 = await world(none.fetchImpl);
    await configureClient(w2.f);
    const s2 = await w2.f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: { services: ['drive'] } });
    const cb2 = await w2.f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${new URL(s2.json().url).searchParams.get('state')}`, headers: H, cookies: { hb_oauth: nonceOf(s2) } });
    expect(cb2.statusCode).toBe(400);
    expect(cb2.body).toContain('granted none of the services');
    expect(w2.store.listConnections(OWNER)).toEqual([]);
  });

  it('the callback needs NO session (cross-site redirect drops the strict cookie) — the state alone binds it to the starter', async () => {
    const { fetchImpl } = googleMock();
    const { f, store } = await world(fetchImpl);
    await configureClient(f);
    const start = await f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: {} });
    const state = new URL(start.json().url).searchParams.get('state')!;
    // NO auth headers at all — exactly how the browser arrives from Google.
    const cb = await f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${state}`, cookies: { hb_oauth: nonceOf(start) } });
    expect(cb.statusCode).toBe(200);
    // ...and the vault entry lands under the STARTER, not some default owner.
    expect(store.listConnections(OWNER)).toHaveLength(1);
  });

  it('a spent or made-up state never reaches Google', async () => {
    const { calls, fetchImpl } = googleMock();
    const { f } = await world(fetchImpl);
    await configureClient(f);
    const start = await f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: {} });
    const state = new URL(start.json().url).searchParams.get('state')!;
    await f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${state}`, cookies: { hb_oauth: nonceOf(start) } }); // consumes it
    calls.length = 0;
    const replay = await f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${state}`, cookies: { hb_oauth: nonceOf(start) } });
    expect(replay.statusCode).toBe(400);
    const junk = await f.inject({ method: 'GET', url: '/v1/connections/google/callback?code=c&state=nope' });
    expect(junk.statusCode).toBe(400);
    expect(calls.filter((c) => c.url.includes('/token'))).toHaveLength(0);
  });

  it('start without a configured client is a 409 pointing at setup', async () => {
    const { f } = await world();
    const res = await f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/server owner/);
  });
});

describe('attach / detach / remove', () => {
  async function connectedWorld(email?: string) {
    const { fetchImpl, calls } = googleMock(email ? { email } : {});
    const w = await world(fetchImpl);
    await configureClient(w.f);
    const start = await w.f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: {} });
    const state = new URL(start.json().url).searchParams.get('state')!;
    await w.f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${state}`, headers: H, cookies: { hb_oauth: nonceOf(start) } });
    const connId = w.store.listConnections(OWNER)[0]!.id;
    return { ...w, connId, googleCalls: calls };
  }

  it('attach on a RUNNING agent materializes immediately via gog auth import', async () => {
    const { f, provider, connId, store } = await connectedWorld();
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: connId, gmailNoSend: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ attached: true, live: true });
    const script = provider.execLog.filter((c) => c[0] === 'sh').map((c) => c[1]).join('\n');
    expect(script).toContain('gog auth credentials');
    expect(script).toContain('gog auth import --email "chris@example.com" --refresh-token-stdin');
    // "No send" in gog's own settings, before the account and only with it: the flag `--gmail-no-send`
    // holds for the one command it is given to, and was all this ever set (HB-2116).
    expect(script).toMatch(/gog config no-send set "chris@example\.com" [^\n]*false; \}; \} && echo "[A-Za-z0-9+/=]+" \| base64 -d \| [^\n]*gog auth import/);
    expect(script).not.toContain('--gmail-no-send');
    // Overwrites an entry the volume already holds (a rebuild or wake re-imports it; review, 2026-09-29).
    expect(script).toMatch(/gog auth import [^\n]*--force/);
    expect(script).toContain('keyring_password'); // non-interactive plumbing bootstrapped
    // The token is in this script: it goes over stdin, never a command line (2026-09-30).
    expect(provider.secretShells.some((s) => s.includes('--refresh-token-stdin'))).toBe(true);
    const attached = store.listAgentConnections('a1');
    expect(attached).toHaveLength(1);
    expect(attached[0]).toMatchObject({ connectionId: connId, gmailNoSend: true });
    expect(attached[0]!.attachedAt).toBeTruthy();
    expect(attached[0]!.materializedAt).toBeTruthy(); // materialize stamped the pull
    expect(attached[0]!.noSendInPlace).toBe(true);
  });

  // HB-2205: the App dialog names only the account it needs (web/app/sheet.js `appGo`).
  it('an attach that says nothing of "no send" keeps the choice the account is attached with, and a first one may send', async () => {
    const { f, provider, connId, store } = await connectedWorld();
    const attach = async (choice: object) => {
      const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: connId, ...choice } });
      expect(res.json()).toMatchObject({ attached: true, live: true });
      const listed = (await f.inject({ method: 'GET', url: '/v1/connections', headers: H })).json().connections[0].attachedTo;
      expect(listed).toMatchObject([{ id: 'a1', gmailNoSend: store.listAgentConnections('a1')[0]!.gmailNoSend }]); // what the dialog says beside the account
      const imported = provider.execLog.map((c) => c.join(' ')).filter((c) => c.includes('gog auth import')).at(-1)!;
      return { kept: listed[0].gmailNoSend, imported: /--gmail-no-send|config no-send set/.test(imported) };
    };
    const cannot = { kept: true, imported: true }, may = { kept: false, imported: false };
    expect(await attach({})).toEqual(may);
    expect(await attach({ gmailNoSend: true })).toEqual(cannot);
    expect(await attach({})).toEqual(cannot);
    expect(await attach({ gmailNoSend: null })).toEqual(cannot);
    expect(await attach({ gmailNoSend: false })).toEqual(may); // said, it is as said
    expect(await attach({})).toEqual(may);
  });

  it('an install\'s attach waiting behind the one that says "no send" keeps that choice (HB-2205)', async () => {
    const { f, connId, store } = await connectedWorld();
    const attach = (choice: object) => f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: connId, ...choice } });
    const both = await Promise.all([attach({ gmailNoSend: true }), attach({})]);
    expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(store.listAgentConnections('a1')).toMatchObject([{ gmailNoSend: true }]);
  });

  describe("the agent's AGENTS.md names its accounts (HB-0394)", () => {
    function withAgentsMd(w: { provider: { execShell: unknown } }, start = '# AGENTS.md\n\nmine\n') {
      const file = { text: start };
      const inner = (w.provider.execShell as (...a: unknown[]) => Promise<unknown>).bind(w.provider);
      w.provider.execShell = (async (ref: string, script: string, ...rest: unknown[]) => {
        if (isAgentsMdSyncRead(script)) return agentsMdSyncAnswer(script, file.text);
        if (script.includes('AGENTS.md') && script.includes('base64 -d')) {
          file.text = Buffer.from(/echo "([A-Za-z0-9+/=]+)"/.exec(script)![1]!, 'base64').toString('utf8');
          return { code: 0, stdout: '', stderr: '' };
        }
        return inner(ref, script, ...rest);
      });
      return file;
    }
    const attach = (w: Awaited<ReturnType<typeof connectedWorld>>, gmailNoSend = false) =>
      w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId, gmailNoSend } });

    it('attach writes the section, and detach takes it out again', async () => {
      const w = await connectedWorld();
      const file = withAgentsMd(w);
      expect((await attach(w, true)).json()).toMatchObject({ attached: true, live: true });
      expect(file.text).toContain('## Google accounts');
      expect(file.text).toMatch(/- chris@example\.com[^\n]*\(sending mail is blocked\)/);
      expect(file.text).toContain('mine');

      await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/detach', headers: H, payload: { connectionId: w.connId } });
      expect(file.text).not.toContain('## Google accounts');
      expect(file.text).toContain('mine');
    });

    it('an import that failed names no account: the agent does not hold it', async () => {
      const w = await connectedWorld();
      const file = withAgentsMd(w);
      const ok = w.provider.execShell.bind(w.provider);
      w.provider.execShell = async (ref, script, opts) =>
        script.includes('gog auth import') ? { code: 1, stdout: '', stderr: 'no' } : ok(ref, script, opts);
      expect((await attach(w)).json()).toMatchObject({ attached: true, live: false });
      expect(file.text).not.toContain('## Google accounts');
    });

    it('never reaches a template: the addresses are this machine\'s', () => {
      const out = stripManagedSections('# A\n\nmine\n\n## Google accounts\n- chris@example.com\n\n## Mine too\nkeep\n');
      expect(out).not.toContain('chris@example.com');
      expect(out).toContain('## Mine too');
    });

    it('the sync a start or rebuild runs writes it, once', async () => {
      const w = await connectedWorld();
      const file = withAgentsMd(w);
      await attach(w);
      file.text = '# AGENTS.md\n\nmine\n'; // as a restored or older agent's file would be
      await syncDataSourceDocs({ store: w.store, provider: w.provider } as never, 'a1', 'docker://a1', () => {});
      expect(file.text).toContain('- chris@example.com');
      // One section, however often it syncs; and it settles, so nothing is rewritten for ever.
      await syncDataSourceDocs({ store: w.store, provider: w.provider } as never, 'a1', 'docker://a1', () => {});
      const settled = file.text;
      await syncDataSourceDocs({ store: w.store, provider: w.provider } as never, 'a1', 'docker://a1', () => {});
      expect(file.text).toBe(settled);
      expect(settled.match(/## Google accounts/g)).toHaveLength(1);
    });
  });

  describe('Test Gmail', () => {
    const TEST = '/v1/agents/a1/connections/chris%40example.com/test';
    function answering(w: { provider: { execShell: unknown } }) {
      const seen: string[] = [];
      w.provider.execShell = (async (_ref: string, script: string) => {
        seen.push(script);
        if (script.includes('auth list')) return { code: 0, stdout: JSON.stringify({ accounts: [{ email: 'chris@example.com', valid: true }] }), stderr: '' };
        return { code: 0, stdout: JSON.stringify({ label: { messagesTotal: 12, messagesUnread: 1 } }), stderr: '' };
      });
      return seen;
    }

    it('answers for a running agent, and names the no-send it was attached with', async () => {
      const w = await connectedWorld();
      await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId, gmailNoSend: true } });
      const seen = answering(w);
      const res = await w.f.inject({ method: 'POST', url: TEST, headers: H });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, messages: 12, unread: 1 });
      expect(res.json().detail).toContain('Sending is switched off here');
      expect(seen.at(-1)).toContain('--account "chris@example.com"');
    });

    it('needs the agent running, your own agent, and an email fit for a shell line', async () => {
      const w = await connectedWorld();
      const seen = answering(w);
      expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/a%22%24(reboot)%40example.com/test', headers: H })).statusCode).toBe(400);
      expect((await w.f.inject({ method: 'POST', url: TEST, headers: { 'x-hatchabot-owner': 'someone-else' } })).statusCode).toBe(404);
      w.store.setAgentState('a1', 'STOPPED');
      expect((await w.f.inject({ method: 'POST', url: TEST, headers: H })).statusCode).toBe(409);
      expect(seen).toEqual([]);
    });

    it('a failed test is answered, not an error', async () => {
      const w = await connectedWorld();
      w.provider.execShell = (async () => ({ code: 0, stdout: JSON.stringify({ accounts: [{ email: 'chris@example.com', valid: false, error: 'oauth2: "invalid_grant" "x"' }] }), stderr: '' })) as never;
      const res = await w.f.inject({ method: 'POST', url: TEST, headers: H });
      expect(res.json()).toMatchObject({ ok: false, why: 'signin' });
    });

    it('the list says which attached accounts have Gmail, since gog names no services for an imported one', async () => {
      const w = await connectedWorld();
      await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId } });
      w.provider.execShell = (async () => ({ code: 0, stdout: JSON.stringify({ accounts: [
        { email: 'CHRIS@example.com', client: 'default', auth: 'oauth' },
        { email: 'own@example.com', client: 'default', auth: 'oauth', services: ['calendar'] },
        { email: 'bare@example.com', client: 'default', auth: 'oauth' },
      ] }), stderr: '' })) as never;
      const { accounts } = (await w.f.inject({ method: 'GET', url: '/v1/agents/a1/connections', headers: H })).json();
      expect(accounts[0].services).toEqual(w.store.getConnection(w.connId)!.services);
      expect(accounts[1].services).toEqual(['calendar']);
      expect(accounts[2]).not.toHaveProperty('services');
    });
  });

  it('the per-account Disconnect on a platform account detaches it, so no later sync imports it again (B039)', async () => {
    const w = await connectedWorld();
    await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId } });
    const del = await w.f.inject({ method: 'DELETE', url: '/v1/agents/a1/connections/chris%40example.com', headers: H });
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toMatchObject({ detached: true, removed: true });
    expect(w.store.listAgentConnections('a1')).toEqual([]);
    const mark = w.provider.execLog.length;
    await syncConnections({ store: w.store, secrets: w.secrets, provider: w.provider }, 'a1', w.store.getAgent('a1')!.runtimeRef!);
    expect(w.provider.execLog.slice(mark).some((c) => String(c[1] ?? '').includes('gog auth import'))).toBe(false);
  });

  it('on a stopped agent, the Disconnect detaches and queues the removal for its next start (B039)', async () => {
    const w = await connectedWorld();
    w.store.attachConnection('a1', w.connId, false);
    w.store.setAgentState('a1', 'STOPPED');
    const del = await w.f.inject({ method: 'DELETE', url: '/v1/agents/a1/connections/chris%40example.com', headers: H });
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toMatchObject({ detached: true, removed: false });
    expect(w.store.listAgentConnections('a1')).toEqual([]);
    expect(w.store.connectionRemovals('a1')).toEqual(['chris@example.com']);
  });

  it('syncConnections reconciles away a vault account no longer attached (detached while stopped)', async () => {
    const { provider, store, secrets } = await connectedWorld();
    // chris@example.com is in the owner's vault but is NOT attached to a1.
    // Simulate the container still having it materialized (a detach that
    // happened while the agent was stopped, so the live remove never ran).
    provider.execResponses.set('sh', {
      code: 0,
      stdout: JSON.stringify({ accounts: [{ email: 'chris@example.com' }] }),
      stderr: '',
    });
    const ref = store.getAgent('a1')!.runtimeRef!;
    await syncConnections({ store, secrets, provider, log: () => {} }, 'a1', ref);
    expect(
      provider.execLog.some((c) => c[0] === 'sh' && String(c[1] ?? '').includes('gog auth remove --force -- "chris@example.com"')),
    ).toBe(true);
  });

  it('a detach while the agent was stopped takes effect at Start, not at the next rebuild (night review)', async () => {
    const w = await connectedWorld();
    const ref = w.store.getAgent('a1')!.runtimeRef!;
    await w.provider.stop(ref);
    w.store.setAgentState('a1', 'STOPPED');
    w.provider.execResponses.set('sh', { code: 0, stdout: JSON.stringify({ accounts: [{ email: 'chris@example.com' }] }), stderr: '' });
    const start = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/start', headers: H });
    expect(start.statusCode, start.body).toBe(200);
    // Waited for, not slept for (HB-1631).
    await until('the Start to remove the detached account', () => w.provider.execLog.some((c) => c[0] === 'sh' && String(c[1] ?? '').includes('gog auth remove --force -- "chris@example.com"')));
  });

  it('a connection deleted while its agent was stopped comes off at Start (night review)', async () => {
    const w = await connectedWorld();
    const conn = w.store.listConnections(OWNER)[0]!;
    w.store.attachConnection('a1', conn.id, false);
    const ref = w.store.getAgent('a1')!.runtimeRef!;
    await w.provider.stop(ref);
    w.store.setAgentState('a1', 'STOPPED');
    expect((await w.f.inject({ method: 'DELETE', url: `/v1/connections/${conn.id}`, headers: H })).statusCode).toBe(200);
    expect(w.store.connectionRemovals('a1')).toEqual([conn.email]);
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/start', headers: H })).statusCode).toBe(200);
    await until('the Start to remove the deleted connection and clear its record', () =>
      w.provider.execLog.some((c) => c[0] === 'sh' && String(c[1] ?? '').includes(`gog auth remove --force -- "${conn.email}"`)) && !w.store.connectionRemovals('a1').length);
  });

  /** Hold the next shell script matching `what` until the test lets it go; record imports (when done) and removes. */
  function gated(provider: MockProvider, what: string) {
    const real = provider.execShell.bind(provider);
    const events: string[] = [];
    let entered!: () => void;
    let release!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    let once = true;
    provider.execShell = (async (ref: string, script: string, opts?: { timeoutMs?: number; secret?: boolean }) => {
      if (script.includes('gog auth remove')) events.push('remove');
      if (once && script.includes(what)) { once = false; entered(); await gate; }
      const r = await real(ref, script, opts);
      if (script.includes('gog auth import')) events.push('import');
      return r;
    }) as typeof provider.execShell;
    return { events, inside, release };
  }

  it('a detach during a sync\'s import waits its turn, then takes the account off (2026-10-09, #16)', async () => {
    const w = await connectedWorld();
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId } })).statusCode).toBe(200);
    const g = gated(w.provider, 'gog auth import');
    const syncing = syncConnections({ store: w.store, secrets: w.secrets, provider: w.provider }, 'a1', w.store.getAgent('a1')!.runtimeRef!);
    await g.inside;
    const detaching = w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/detach', headers: H, payload: { connectionId: w.connId } });
    await settle();
    expect(g.events).not.toContain('remove'); // waiting for the sync's turn
    g.release();
    await syncing;
    expect((await detaching).json().removed).toBe(true);
    expect(g.events.at(-1)).toBe('remove');
  });

  it('a detach outside the turn before a sync reaches that account: the sync does not import it (2026-10-09)', async () => {
    const w = await connectedWorld();
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId } })).statusCode).toBe(200);
    const g = gated(w.provider, 'gog auth list');
    const syncing = syncConnections({ store: w.store, secrets: w.secrets, provider: w.provider }, 'a1', w.store.getAgent('a1')!.runtimeRef!);
    await g.inside;
    // Straight in the store (no route holds the turn): the sync's own re-checks are the defence.
    w.store.addConnectionRemoval('a1', 'chris@example.com');
    w.store.detachConnection('a1', w.connId);
    g.release();
    await syncing;
    expect(g.events).not.toContain('import');
  });

  // ---- issue #16: attach, detach and delete take turns per agent -----------

  /**
   * gog on the volume as a set of accounts (import adds, remove takes off,
   * list reports), with a barrier on the first script matching `what`.
   */
  function gogBarrier(provider: MockProvider, what: string) {
    const held = new Set<string>();
    const events: string[] = [];
    const state = { failRemove: false };
    let entered!: () => void;
    let release!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    let once = true;
    provider.execShell = (async (_ref: string, script: string) => {
      if (once && script.includes(what)) { once = false; entered(); await gate; }
      const email = /--email "([^"]+)"|remove --force -- "([^"]+)"/.exec(script);
      if (script.includes('gog auth import')) { held.add(email![1]!); events.push('import'); return { code: 0, stdout: importsTook(script), stderr: '' }; }
      if (script.includes('gog auth remove')) {
        events.push('remove');
        if (state.failRemove) return { code: 1, stdout: '', stderr: 'keyring locked' };
        held.delete(email![2]!);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (script.includes('gog auth list')) return { code: 0, stdout: JSON.stringify({ accounts: [...held].map((e) => ({ email: e })) }), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    }) as typeof provider.execShell;
    return { held, events, inside, release, state };
  }
  const attachReq = (w: { f: any; connId: string }) =>
    w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId } });
  const detachReq = (w: { f: any; connId: string }) =>
    w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/detach', headers: H, payload: { connectionId: w.connId } });

  it('a detach while an attach is importing waits for it; the credential ends off (issue #16)', async () => {
    const w = await connectedWorld('mailbox@example.org');
    const g = gogBarrier(w.provider, 'gog auth import');
    const attaching = attachReq(w);
    await g.inside;
    const detaching = detachReq(w);
    await settle();
    g.release();
    const [att, det] = await Promise.all([attaching, detaching]);
    expect(att.statusCode).toBe(200);
    expect(det.json()).toMatchObject({ detached: true, removed: true });
    expect(g.events).toEqual(['import', 'remove']);
    expect(g.held.has('mailbox@example.org')).toBe(false);
    expect(w.store.listAgentConnections('a1')).toHaveLength(0);
    expect(w.store.connectionRemovals('a1')).toEqual([]);
  });

  it('an attach while a detach is removing waits for it; the agent ends attached with the credential (issue #16)', async () => {
    const w = await connectedWorld('mailbox@example.org');
    const g = gogBarrier(w.provider, 'gog auth remove');
    expect((await attachReq(w)).json()).toMatchObject({ attached: true, live: true });
    const detaching = detachReq(w);
    await g.inside;
    const attaching = attachReq(w);
    await settle();
    g.release();
    const [det, att] = await Promise.all([detaching, attaching]);
    expect(det.json()).toMatchObject({ detached: true, removed: true });
    expect(att.json()).toMatchObject({ attached: true, live: true });
    expect(g.events).toEqual(['import', 'remove', 'import']);
    expect(g.held.has('mailbox@example.org')).toBe(true);
    expect(w.store.listAgentConnections('a1')).toHaveLength(1);
    expect(w.store.connectionRemovals('a1')).toEqual([]);
  });

  it('detached outside the turn during an attach\'s import: the attach takes it off again, and remembers a failure (issue #16)', async () => {
    const w = await connectedWorld('mailbox@example.org');
    const g = gogBarrier(w.provider, 'gog auth import');
    const attaching = attachReq(w);
    await g.inside;
    w.store.detachConnection('a1', w.connId); // no route: nothing else will undo the import
    g.state.failRemove = true;
    g.release();
    expect((await attaching).json()).toMatchObject({ attached: false, live: false });
    expect(g.events).toEqual(['import', 'remove']);
    expect(w.store.connectionRemovals('a1')).toEqual(['mailbox@example.org']);
  });

  it('deleting a connection while an attach imports it: the import lands first, then comes off (issue #16)', async () => {
    const w = await connectedWorld('mailbox@example.org');
    const g = gogBarrier(w.provider, 'gog auth import');
    const attaching = attachReq(w);
    await g.inside;
    const deleting = w.f.inject({ method: 'DELETE', url: `/v1/connections/${w.connId}`, headers: H });
    await settle();
    g.release();
    const [, del] = await Promise.all([attaching, deleting]);
    expect(del.json()).toMatchObject({ removed: true, pendingOn: 0 });
    expect(g.events).toEqual(['import', 'remove']);
    expect(g.held.size).toBe(0);
    expect(w.store.connectionRemovals('a1')).toEqual([]);
  });

  it("a removal Google does not confirm is said, listed on GET /v1/connections, and a given-up one is marked done by DELETE /v1/connections/ending/:id (HB-1336)", async () => {
    const refusing = (async (url: any) => (String(url).includes('/revoke') ? new Response('', { status: 503 }) : new Response('{}', { status: 200 }))) as unknown as typeof fetch;
    const w = await world(refusing);
    await w.secrets.put('connection/c1', 'fixture-refresh-held');
    w.store.insertConnection({ id: 'c1', ownerId: OWNER, kind: 'google', email: 'mailbox@example.org', services: ['gmail'], secretRef: 'connection/c1' });
    const del = await w.f.inject({ method: 'DELETE', url: '/v1/connections/c1', headers: H });
    expect(del.json()).toEqual({ removed: true, pendingOn: 0, stillEnding: true });
    const list = await w.f.inject({ method: 'GET', url: '/v1/connections', headers: H });
    expect(list.json().ending).toEqual([expect.objectContaining({ email: 'mailbox@example.org', givenUpAt: null, lastAnswer: 'Google did not revoke it: Google answered 503' })]);
    expect(list.body).not.toContain('fixture-refresh-held');
    const id = list.json().ending[0].id as string;
    expect((await w.f.inject({ method: 'DELETE', url: `/v1/connections/ending/${id}`, headers: H })).statusCode).toBe(404);
    w.store.giveUpConnectionCleanup('connection/c1', 'Google did not revoke it: Google answered 503');
    expect((await w.f.inject({ method: 'DELETE', url: `/v1/connections/ending/${id}`, headers: { 'x-hatchabot-owner': 'someone-else' } })).statusCode).toBe(404);
    const done = await w.f.inject({ method: 'DELETE', url: `/v1/connections/ending/${id}`, headers: H });
    expect(done.statusCode).toBe(200);
    expect(done.json()).toEqual({ dismissed: true });
    expect((await w.f.inject({ method: 'GET', url: '/v1/connections', headers: H })).json().ending).toEqual([]);
  });

  it('an attach while the connection is being deleted is refused, not imported behind the removal (issue #16)', async () => {
    const w = await connectedWorld('mailbox@example.org');
    const g = gogBarrier(w.provider, 'gog auth remove');
    await attachReq(w);
    const deleting = w.f.inject({ method: 'DELETE', url: `/v1/connections/${w.connId}`, headers: H });
    await g.inside;
    const attaching = attachReq(w);
    await settle();
    g.release();
    const [del, att] = await Promise.all([deleting, attaching]);
    expect(del.json()).toMatchObject({ removed: true, pendingOn: 0 });
    expect(att.statusCode).toBe(404);
    expect(g.events).toEqual(['import', 'remove']);
    expect(g.held.size).toBe(0);
    expect(w.store.connectionRemovals('a1')).toEqual([]);
  });

  it('syncConnections leaves a SELF-connected account (not in the vault) alone', async () => {
    const { provider, store, secrets } = await connectedWorld();
    // An account the agent connected itself in chat — not an owner vault entry.
    provider.execResponses.set('sh', {
      code: 0,
      stdout: JSON.stringify({ accounts: [{ email: 'self-connected@example.org' }] }),
      stderr: '',
    });
    const ref = store.getAgent('a1')!.runtimeRef!;
    await syncConnections({ store, secrets, provider, log: () => {} }, 'a1', ref);
    expect(
      provider.execLog.some((c) => c[0] === 'sh' && String(c[1] ?? '').includes('gog auth remove')),
    ).toBe(false);
  });

  it("someone else's connection cannot be attached (404, no exec)", async () => {
    const { f, provider, store } = await connectedWorld();
    store.insertConnection({ id: 'c-x', ownerId: 'user-other', kind: 'google', email: 'somebody@example.org', services: [], secretRef: 's/x' });
    const before = provider.execLog.length;
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: 'c-x' } });
    expect(res.statusCode).toBe(404);
    expect(provider.execLog.length).toBe(before);
  });

  it('a body of the wrong shape is a 400 before anything is attached or detached (HB-0814)', async () => {
    const w = await connectedWorld();
    const post = (url: string, payload: string) => w.f.inject({ method: 'POST', url, headers: { ...H, 'content-type': 'application/json' }, payload });
    const before = w.provider.execLog.length;
    for (const body of ['[]', '"text"', '7', `{"connectionId":7}`, `{"connectionId":"${w.connId}","gmailNoSend":"yes"}`]) {
      const res = await post('/v1/agents/a1/connections/attach', body);
      expect(res.statusCode, body).toBe(400);
    }
    for (const body of ['[]', `{"connectionId":{"id":"${w.connId}"}}`]) {
      expect((await post('/v1/agents/a1/connections/detach', body)).statusCode, body).toBe(400);
    }
    expect(w.store.listAgentConnections('a1')).toEqual([]);
    expect(w.provider.execLog.length).toBe(before);
    // Left out, or null, is no connection, as before.
    expect((await post('/v1/agents/a1/connections/attach', '{"connectionId":null,"gmailNoSend":null}')).json()).toEqual({ error: 'No such connection.' });
    expect((await post('/v1/agents/a1/connections/detach', 'null')).json()).toEqual({ error: 'No such connection.' });
    // Another owner's agent is still a 404 first.
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: { 'x-hatchabot-owner': 'user-other', 'content-type': 'application/json' }, payload: '[]' })).statusCode).toBe(404);
    // The consent's start: a body that is not an object is refused; `services` keeps its own check.
    expect((await post('/v1/connections/google/start', '"gmail"')).statusCode).toBe(400);
    expect((await post('/v1/connections/google/start', '{"services":"gmail"}')).statusCode).toBe(200);
    expect((await post('/v1/connections/google/start', '{"services":["constructor"]}')).json()).toEqual({ error: 'Pick at least one service.' });
  });

  it('detach removes the row and the container account; vault removal revokes at Google', async () => {
    const { f, provider, connId, store, secrets } = await connectedWorld();
    await f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: connId } });
    const det = await f.inject({ method: 'POST', url: '/v1/agents/a1/connections/detach', headers: H, payload: { connectionId: connId } });
    expect(det.statusCode).toBe(200);
    expect(store.listAgentConnections('a1')).toHaveLength(0);
    expect(provider.execLog.some((c) => c[0] === 'sh' && String(c[1] ?? '').includes('gog auth remove --force -- "chris@example.com"'))).toBe(true);

    const del = await f.inject({ method: 'DELETE', url: `/v1/connections/${connId}`, headers: H });
    expect(del.statusCode).toBe(200);
    expect(store.listConnections(OWNER)).toHaveLength(0);
    expect([...secrets.map.keys()].filter((k) => k.startsWith('connection/'))).toHaveLength(0);
  });

  it('reconnecting the same account upserts — one row, fresh token', async () => {
    const { f, store, secrets } = await connectedWorld();
    const again = await f.inject({ method: 'POST', url: '/v1/connections/google/start', headers: H, payload: {} });
    const state = new URL(again.json().url).searchParams.get('state')!;
    await f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c2&state=${state}`, headers: H, cookies: { hb_oauth: nonceOf(again) } });
    const conns = store.listConnections(OWNER);
    expect(conns).toHaveLength(1);
    await expect(secrets.get(`connection/${conns[0]!.id}`)).resolves.toBe('rt-secret-1');
  });

  // ---- issue #11: removals are durable until verified ----------------------

  const removeOf = (log: string[][], email: string) =>
    log.filter((c) => c[0] === 'sh' && String(c[1] ?? '').includes(`gog auth remove --force -- "${email}"`)).length;
  const settle = () => new Promise((r) => setTimeout(r, 50));

  it('detach on a STOPPED agent records the removal; deleting the connection after keeps it; Start removes the right email, then clears', async () => {
    const w = await connectedWorld('mailbox@example.org');
    await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId } });
    await w.provider.stop(w.store.getAgent('a1')!.runtimeRef!);
    w.store.setAgentState('a1', 'STOPPED');
    const det = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/detach', headers: H, payload: { connectionId: w.connId } });
    expect(det.json()).toMatchObject({ detached: true, removed: false });
    expect(w.store.listAgentConnections('a1')).toHaveLength(0);
    expect(w.store.connectionRemovals('a1')).toEqual(['mailbox@example.org']);
    // The vault row (the old email lookup) goes; the record must not.
    expect((await w.f.inject({ method: 'DELETE', url: `/v1/connections/${w.connId}`, headers: H })).statusCode).toBe(200);
    expect(w.store.listConnections(OWNER)).toHaveLength(0);
    expect(w.store.connectionRemovals('a1')).toEqual(['mailbox@example.org']);
    expect(removeOf(w.provider.execLog, 'mailbox@example.org')).toBe(0);
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/start', headers: H })).statusCode).toBe(200);
    await until("the Start's sync to remove the account and clear its record", () => removeOf(w.provider.execLog, 'mailbox@example.org') > 0 && !w.store.connectionRemovals('a1').length);
    expect(removeOf(w.provider.execLog, 'mailbox@example.org')).toBe(1);
  });

  it('re-attaching the same account before the agent starts drops the pending removal; the credential stays', async () => {
    const w = await connectedWorld('mailbox@example.org');
    await w.provider.stop(w.store.getAgent('a1')!.runtimeRef!);
    w.store.setAgentState('a1', 'STOPPED');
    await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId } });
    await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/detach', headers: H, payload: { connectionId: w.connId } });
    expect(w.store.connectionRemovals('a1')).toEqual(['mailbox@example.org']);
    await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId } });
    expect(w.store.connectionRemovals('a1')).toEqual([]);
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/start', headers: H })).statusCode).toBe(200);
    // The sync's removals come before its imports: once the import is seen, no removal is still to come.
    await until("the Start's sync to import the account", () => w.provider.secretShells.some((s) => s.includes('gog auth import --email "mailbox@example.org"')));
    expect(removeOf(w.provider.execLog, 'mailbox@example.org')).toBe(0);
  });

  it('a stale record for an account attached again is cleared by sync without removing it', async () => {
    const w = await connectedWorld('mailbox@example.org');
    w.store.attachConnection('a1', w.connId, false);
    w.store.addConnectionRemoval('a1', 'mailbox@example.org');
    await syncConnections({ store: w.store, secrets: w.secrets, provider: w.provider, log: () => {} }, 'a1', w.store.getAgent('a1')!.runtimeRef!);
    expect(removeOf(w.provider.execLog, 'mailbox@example.org')).toBe(0);
    expect(w.store.connectionRemovals('a1')).toEqual([]);
  });

  it('a failed live detach keeps the record for the next start', async () => {
    const w = await connectedWorld('mailbox@example.org');
    await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId } });
    w.provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'keyring locked' });
    const det = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/detach', headers: H, payload: { connectionId: w.connId } });
    expect(det.json()).toMatchObject({ detached: true, removed: false });
    expect(w.store.connectionRemovals('a1')).toEqual(['mailbox@example.org']);
    const del = await w.f.inject({ method: 'DELETE', url: `/v1/connections/${w.connId}`, headers: H });
    expect(del.json()).toMatchObject({ removed: true, pendingOn: 0 }); // already detached: no holders left
    expect(w.store.connectionRemovals('a1')).toEqual(['mailbox@example.org']);
  });

  it('deleting a connection held by another account still takes it off the agent but does not revoke the shared grant', async () => {
    const w = await connectedWorld('shared-box@example.org');
    w.store.insertConnection({ id: 'c-other', ownerId: 'user-other', kind: 'google', email: 'shared-box@example.org', services: [], secretRef: 'connection/c-other' });
    await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId } });
    const del = await w.f.inject({ method: 'DELETE', url: `/v1/connections/${w.connId}`, headers: H });
    expect(del.json()).toMatchObject({ removed: true, pendingOn: 0 });
    expect(removeOf(w.provider.execLog, 'shared-box@example.org')).toBe(1);
    expect(w.store.connectionRemovals('a1')).toEqual([]);
    expect(w.googleCalls.some((c) => c.url.includes('/revoke'))).toBe(false);
    expect(w.store.getConnection('c-other')).toBeTruthy();
  });

  it('a sync while a delete waits on the vault does not import the connection again (shared grant, issue #18)', async () => {
    const w = await connectedWorld('shared-box@example.org');
    // Another account holds the same Google account: no revocation backs up the removal.
    w.store.insertConnection({ id: 'c-other', ownerId: 'user-other', kind: 'google', email: 'shared-box@example.org', services: [], secretRef: 'connection/c-other' });
    const g = gogBarrier(w.provider, '\u0000never');
    expect((await attachReq(w)).json()).toMatchObject({ attached: true, live: true });
    // Pause the delete at its secret read: the credential is off and its record cleared.
    const secretRef = w.store.getConnection(w.connId)!.secretRef;
    const realGet = w.secrets.get.bind(w.secrets);
    let entered!: () => void;
    let release!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    let once = true;
    w.secrets.get = async (ref: string) => {
      if (once && ref === secretRef) { once = false; entered(); await gate; }
      return realGet(ref);
    };
    const deleting = w.f.inject({ method: 'DELETE', url: `/v1/connections/${w.connId}`, headers: H });
    await inside;
    expect(g.held.has('shared-box@example.org')).toBe(false);
    // Provisioning (rebuild, start, wake) syncs this agent meanwhile.
    await syncConnections({ store: w.store, secrets: w.secrets, provider: w.provider }, 'a1', w.store.getAgent('a1')!.runtimeRef!);
    release();
    expect((await deleting).json()).toMatchObject({ removed: true, pendingOn: 0 });
    expect(g.events).toEqual(['import', 'remove']);
    expect(g.held.has('shared-box@example.org')).toBe(false);
    expect(w.store.listAgentConnections('a1')).toHaveLength(0);
    expect(w.store.getConnection(w.connId)).toBeUndefined();
    expect(w.googleCalls.some((c) => c.url.includes('/revoke'))).toBe(false);
  });

  it('materializeConnection refuses a connection no longer attached to the agent (issue #18)', async () => {
    const w = await connectedWorld('mailbox@example.org');
    const g = gogBarrier(w.provider, '\u0000never');
    expect((await attachReq(w)).json()).toMatchObject({ attached: true, live: true });
    expect((await detachReq(w)).json()).toMatchObject({ detached: true, removed: true });
    const r = await materializeConnection({ store: w.store, secrets: w.secrets, provider: w.provider },
      { id: 'a1', slug: 'mailer', runtimeRef: w.store.getAgent('a1')!.runtimeRef! }, w.connId);
    expect(r.ok).toBe(false);
    expect(g.events).toEqual(['import', 'remove']);
    expect(g.held.size).toBe(0);
  });

  it('deleting a connection nobody else holds revokes it at Google (unchanged)', async () => {
    const w = await connectedWorld('mailbox@example.org');
    await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/attach', headers: H, payload: { connectionId: w.connId } });
    await w.f.inject({ method: 'DELETE', url: `/v1/connections/${w.connId}`, headers: H });
    expect(w.googleCalls.some((c) => c.url.includes('/revoke'))).toBe(true);
  });
});

describe('syncConnections retries a removal until it is verified (issue #11)', () => {
  const EMAIL = 'old-box@example.org';
  /** A runtime whose remove/list answers the test scripts; every script is logged. */
  function scripted(answer: (kind: 'remove' | 'list' | 'other', n: number) => ExecResult | Error) {
    const scripts: string[] = [];
    let removes = 0;
    const provider = {
      async execShell(_ref: string, script: string): Promise<ExecResult> {
        scripts.push(script);
        const kind = script.includes('gog auth remove') ? 'remove' : script.includes('gog auth list') ? 'list' : 'other';
        const r = answer(kind, kind === 'remove' ? ++removes : 0);
        if (r instanceof Error) throw r;
        return r;
      },
    } as unknown as RuntimeProvider;
    return { provider, removes: () => scripts.filter((s) => s.includes(`gog auth remove --force -- "${EMAIL}"`)).length };
  }
  const stillHeld: ExecResult = { code: 0, stdout: JSON.stringify({ accounts: [{ email: EMAIL }] }), stderr: '' };
  const ok: ExecResult = { code: 0, stdout: '', stderr: '' };

  async function bare() {
    const w = await world();
    w.store.addConnectionRemoval('a1', EMAIL);
    const ref = w.store.getAgent('a1')!.runtimeRef!;
    return { ...w, ref };
  }

  it('a non-zero remove keeps the record; the next sync retries and clears it on success', async () => {
    const w = await bare();
    const rt = scripted((kind, n) => kind === 'remove' ? (n === 1 ? { code: 1, stdout: '', stderr: 'keyring locked' } : ok) : kind === 'list' ? stillHeld : ok);
    const events: string[] = [];
    const deps = { store: w.store, secrets: w.secrets, provider: rt.provider, log: (e: string) => { events.push(e); } };
    await syncConnections(deps, 'a1', w.ref);
    expect(rt.removes()).toBe(1);
    expect(w.store.connectionRemovals('a1')).toEqual([EMAIL]);
    expect(events).toContain('connection.remove_failed');
    expect(events).not.toContain('connection.removed_from_agent');
    await syncConnections(deps, 'a1', w.ref);
    expect(rt.removes()).toBe(2);
    expect(w.store.connectionRemovals('a1')).toEqual([]);
    expect(events).toContain('connection.removed_from_agent');
  });

  it('a thrown exec keeps the record', async () => {
    const w = await bare();
    const rt = scripted((kind) => kind === 'remove' ? new Error('container gone') : kind === 'list' ? stillHeld : ok);
    await syncConnections({ store: w.store, secrets: w.secrets, provider: rt.provider }, 'a1', w.ref);
    expect(rt.removes()).toBe(1);
    expect(w.store.connectionRemovals('a1')).toEqual([EMAIL]);
  });

  it('a failed remove whose list cannot be read keeps the record', async () => {
    const w = await bare();
    const rt = scripted(() => new Error('docker unreachable'));
    await syncConnections({ store: w.store, secrets: w.secrets, provider: rt.provider }, 'a1', w.ref);
    expect(w.store.connectionRemovals('a1')).toEqual([EMAIL]);
  });

  it('a failed remove whose list has no accounts array keeps the record (A015)', async () => {
    // `{}` or any other shape is not gog saying "nothing held": read as an
    // empty list it verified a removal that had failed.
    for (const stdout of ['{}', '{"accounts":{}}', '{"status":"ok"}', '[]']) {
      const w = await bare();
      const rt = scripted((kind) => kind === 'remove' ? { code: 1, stdout: '', stderr: 'keyring locked' } : kind === 'list' ? { code: 0, stdout, stderr: '' } : ok);
      await syncConnections({ store: w.store, secrets: w.secrets, provider: rt.provider }, 'a1', w.ref);
      expect(w.store.connectionRemovals('a1'), stdout).toEqual([EMAIL]);
    }
  });

  it('gogAccounts reads only a real list: an array (gog prints {"accounts": []} with none); null is no answer', async () => {
    const at = (stdout: string) => gogAccounts({ provider: { execShell: async () => ({ code: 0, stdout, stderr: '' }) } } as never, 'r');
    expect(await at('{}')).toBeNull();
    expect(await at('{"accounts":"x"}')).toBeNull();
    expect(await at('{"accounts":null}')).toBeNull();
    expect(await at(JSON.stringify({ accounts: [{ email: 'mara@example.org' }] }))).toEqual(['mara@example.org']);
    // An entry it cannot read makes the whole list unknown (review, 2026-10-22, B11).
    expect(await at(JSON.stringify({ accounts: [{ email: 'mara@example.org' }, null, { email: 3 }] }))).toBeNull();
    expect(await at(JSON.stringify({ accounts: [{ account: EMAIL }] }))).toBeNull();
  });

  it('a failed remove is not verified by a list whose entries cannot be read (review, 2026-10-22)', async () => {
    const w = await bare();
    const rt = scripted((kind) => kind === 'remove' ? { code: 1, stdout: '', stderr: 'busy' } : kind === 'list' ? { code: 0, stdout: JSON.stringify({ accounts: [{ account: EMAIL }] }), stderr: '' } : ok);
    await syncConnections({ store: w.store, secrets: w.secrets, provider: rt.provider }, 'a1', w.ref);
    expect(w.store.connectionRemovals('a1')).toEqual([EMAIL]);
  });

  it('a failed remove for an account gog no longer lists counts as removed', async () => {
    const w = await bare();
    const rt = scripted((kind) => kind === 'remove' ? { code: 1, stdout: '', stderr: 'no such account' } : kind === 'list' ? { code: 0, stdout: JSON.stringify({ accounts: [] }), stderr: '' } : ok);
    await syncConnections({ store: w.store, secrets: w.secrets, provider: rt.provider }, 'a1', w.ref);
    expect(w.store.connectionRemovals('a1')).toEqual([]);
  });

  it('a vault account the reconcile fails to remove is remembered, so deleting it later cannot lose it', async () => {
    const w = await bare();
    w.store.clearConnectionRemoval('a1', EMAIL);
    w.store.insertConnection({ id: 'c-v', ownerId: OWNER, kind: 'google', email: EMAIL, services: [], secretRef: 'connection/c-v' });
    const rt = scripted((kind) => kind === 'remove' ? { code: 1, stdout: '', stderr: 'busy' } : kind === 'list' ? stillHeld : stillHeld);
    await syncConnections({ store: w.store, secrets: w.secrets, provider: rt.provider }, 'a1', w.ref);
    expect(rt.removes()).toBeGreaterThan(0);
    expect(w.store.connectionRemovals('a1')).toEqual([EMAIL]);
  });
});

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Google connections: freshness and an unreadable list (audit #074, #075)', () => {
  it('a reconnect during a slow import leaves that agent shown as stale', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    const conn = { id: 'conn-1', ownerId: w.owner, kind: 'google', email: 'grandma@example.org', services: ['gmail'], secretRef: 'connection/conn-1', clientId: 'made-up-client' };
    await w.secrets.put(GOOGLE_CLIENT_REF, JSON.stringify({ clientId: 'made-up-client', clientSecret: 'made-up client half' }));
    await w.secrets.put(conn.secretRef, 'first made-up refresh value');
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const importing = new Promise<void>((r) => { entered = r; });
    const shell = w.provider.execShell.bind(w.provider);
    w.provider.execShell = async (ref, script, opts) => {
      if (!script.includes('gog auth import')) return shell(ref, script, opts);
      entered(); await gate; return { code: 0, stdout: importsTook(script), stderr: '' };
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-20T10:00:00Z'));
      w.store.insertConnection(conn);
      w.store.attachConnection('a1', conn.id, false);
      const done = materializeConnection({ store: w.store, secrets: w.secrets, provider: w.provider }, { id: 'a1', slug: 'kitchen', runtimeRef: w.store.getAgent('a1')!.runtimeRef! }, conn.id);
      await importing;
      // The owner reconnects the account: a new token and a new consent time.
      vi.setSystemTime(new Date('2026-10-20T10:01:00Z'));
      await w.secrets.put(conn.secretRef, 'second made-up refresh value');
      w.store.insertConnection(conn);
      vi.setSystemTime(new Date('2026-10-20T10:02:00Z'));
      release();
      expect(await done).toEqual({ ok: true });
      const listed = await w.f.inject({ method: 'GET', url: '/v1/connections', headers: as() });
      expect(listed.json().connections[0]).toMatchObject({ staleCount: 1, attachedTo: [{ id: 'a1', stale: true }] });
      // A later import reads the new token and is current again.
      w.provider.execShell = async (_ref, script) => ({ code: 0, stdout: importsTook(script), stderr: '' });
      vi.setSystemTime(new Date('2026-10-20T10:03:00Z'));
      await materializeConnection({ store: w.store, secrets: w.secrets, provider: w.provider }, { id: 'a1', slug: 'kitchen', runtimeRef: w.store.getAgent('a1')!.runtimeRef! }, conn.id);
      const again = await w.f.inject({ method: 'GET', url: '/v1/connections', headers: as() });
      expect(again.json().connections[0]).toMatchObject({ staleCount: 0, attachedTo: [{ id: 'a1', stale: false }] });
    } finally { release(); vi.useRealTimers(); }
  });
});

describe("an agent's Google accounts when the read fails (audit #075)", () => {
  it('a failed read is a 502, not an empty list', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    w.provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'temporary exec failure' });
    const failed = await w.f.inject({ method: 'GET', url: '/v1/agents/a1/connections', headers: as() });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).not.toHaveProperty('accounts');
    w.provider.execResponses.set('sh', { code: 0, stdout: JSON.stringify({ accounts: [{ email: 'grandma@example.org', auth: 'oauth' }] }), stderr: '' });
    const read = await w.f.inject({ method: 'GET', url: '/v1/agents/a1/connections', headers: as() });
    expect(read.json()).toEqual({ accounts: [{ email: 'grandma@example.org', client: 'default', auth: 'oauth' }] });
    w.provider.execResponses.set('sh', { code: 0, stdout: '{"accounts":[]}', stderr: '' });
    expect((await w.f.inject({ method: 'GET', url: '/v1/agents/a1/connections', headers: as() })).json()).toEqual({ accounts: [] });
  });
});
