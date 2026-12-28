import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { provisionRunning } from './helpers/provisionRunning.js';
import { testWorld } from './helpers/testWorld.js';
import { urlIs } from './helpers/urlHost.js';

/**
 * A Google account connected again on the Connections page (HB-1574): its
 * consent ran out, as Google ends it after 7 days while the owner's app is in
 * Testing, or the owner added a service. The agents it is attached to are
 * given the new sign-in by the delivery a new client secret has (HB-0463):
 * one that runs at once or at the ten-minute pass, any other when it starts.
 */
const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };
const FIRST = 'made-up-first-consent', SECOND = 'made-up-second-consent';
const nonceOf = (res: { cookies: Array<{ name: string; value: string }> }) => res.cookies.find((c) => c.name === 'hb_oauth')?.value ?? '';

afterEach(() => { clearBusy('a1'); vi.useRealTimers(); });

async function world() {
  /** Who signs in at Google, and what it gives at the next consent. */
  const google = { email: 'grandma@example.org', refresh: FIRST };
  const oauthFetch = (async (url: unknown) => {
    const u = String(url);
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    if (urlIs(u, 'oauth2.googleapis.com', '/token')) return json({ access_token: 'made-up-access', refresh_token: google.refresh });
    if (u.includes('userinfo')) return json({ email: google.email });
    return json({});
  }) as unknown as typeof fetch;
  const { store, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Mailer', slug: 'mailer', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
  const { runtimeRef } = await provisionRunning(provider, {
    agentId: 'a1', slug: 'mailer', workspace: { files: {}, configPatch: { agentId: 'mailer', authMode: 'api-key' } }, env: {},
  } as never);
  store.setAgentRuntimeRef('a1', runtimeRef);
  store.setAgentState('a1', 'RUNNING');
  const routes = await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never, oauthFetch });
  const send = (method: string, url: string, payload?: unknown) => f.inject({ method: method as 'GET', url, headers: H, ...(payload === undefined ? {} : { payload: payload as object }) });
  expect((await send('PUT', '/v1/google-oauth/client', { clientId: 'cid.apps.googleusercontent.com', clientSecret: 'FAKE-FIXTURE-VALUE' })).statusCode).toBe(200);
  /** Connect on the Connections page: the consent page, and Google sending the browser back. */
  const connect = async () => {
    // Times are to the millisecond: this consent is after what came before it.
    await new Promise((r) => setTimeout(r, 5));
    const start = await send('POST', '/v1/connections/google/start', {});
    const state = new URL(start.json().url).searchParams.get('state')!;
    const back = await f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${state}`, headers: H, cookies: { hb_oauth: nonceOf(start) } });
    expect(back.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
  };
  /** The page's row of the account: what each agent holds, and whether it is behind. */
  const row = async (email = 'grandma@example.org') => (await send('GET', '/v1/connections')).json().connections.find((c: { email: string }) => c.email === email);
  const imports = () => provider.execLog.filter((c) => c[0] === 'sh' && String(c[1]).includes('gog auth import'));
  /** The sign-ins the agent's gog was given, in order. */
  const given = () => imports().map((c) => Buffer.from(/echo "([A-Za-z0-9+/=]+)" \| base64 -d \| ~\/\.local\/bin\/gog auth import/.exec(String(c[1]))![1]!, 'base64').toString('utf8'));
  const attach = async (connectionId: string) => send('POST', '/v1/agents/a1/connections/attach', { connectionId, gmailNoSend: true });
  return { store, provider, routes, google, send, connect, row, given, attach };
}
/** The account connected and on the agent, which runs: then Google gives another sign-in at the next consent. */
async function attached() {
  const w = await world();
  await w.connect();
  const id: string = (await w.row()).id;
  expect((await w.attach(id)).json()).toMatchObject({ attached: true, live: true });
  expect(w.given()).toEqual([FIRST]);
  expect((await w.row()).attachedTo).toMatchObject([{ stale: false }]);
  w.google.refresh = SECOND;
  return { ...w, id };
}
/** Time for a delivery that must not come. */
const settle = () => new Promise((r) => setTimeout(r, 100));

describe('a Google account connected again', () => {
  it('its new sign-in reaches the running agent that uses it, once', async () => {
    const w = await attached();
    await w.connect();
    await vi.waitFor(() => expect(w.given()).toEqual([FIRST, SECOND]));
    await vi.waitFor(async () => expect((await w.row()).attachedTo).toMatchObject([{ stale: false, secretPending: false }]));
    // Nothing is left for the pass to give it again.
    expect(await w.routes.clientSecretSweep()).toEqual({ pushing: 0, waiting: 0 });
    expect(w.given()).toHaveLength(2);
  });

  it('an agent that is busy just then gets it at the pass after, and the page says it is waiting for that, not for a secret', async () => {
    const w = await attached();
    markBusy('a1');
    await w.connect();
    expect(await w.routes.clientSecretSweep()).toEqual({ pushing: 0, waiting: 1 });
    await settle();
    expect(w.given()).toEqual([FIRST]);
    expect(await w.row()).toMatchObject({ staleCount: 1, secretPendingCount: 0, attachedTo: [{ stale: true, secretPending: false }] });
    clearBusy('a1');
    expect(await w.routes.clientSecretSweep()).toEqual({ pushing: 1, waiting: 0 });
    expect(w.given()).toEqual([FIRST, SECOND]);
    expect((await w.row()).attachedTo).toMatchObject([{ stale: false }]);
  });

  it('an agent that is stopped gets it when it starts', async () => {
    const w = await attached();
    expect((await w.send('POST', '/v1/agents/a1/stop')).statusCode).toBeLessThan(300);
    await w.connect();
    expect(await w.routes.clientSecretSweep()).toEqual({ pushing: 0, waiting: 1 });
    expect(w.given()).toEqual([FIRST]);
    expect((await w.send('POST', '/v1/agents/a1/start')).statusCode).toBeLessThan(300);
    await vi.waitFor(() => expect(w.given().at(-1)).toBe(SECOND), 5000);
    expect((await w.row()).attachedTo).toMatchObject([{ stale: false }]);
  });

  it('an agent whose first import of it failed gets it too', async () => {
    const w = await world();
    await w.connect();
    const id: string = (await w.row()).id;
    w.provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'fixture: gog did not start' });
    await w.attach(id);
    expect((await w.row()).attachedTo).toMatchObject([{ materializedAt: null }]);
    w.provider.execResponses.delete('sh');
    const before = w.given().length;
    w.google.refresh = SECOND;
    await w.connect();
    await vi.waitFor(() => expect(w.given().slice(before)).toEqual([SECOND]));
  });

  it('an agent whose import of it fails is asked again by the pass, ten minutes on', async () => {
    const w = await attached();
    w.provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'fixture: the machine is asleep' });
    await w.connect();
    await vi.waitFor(() => expect(w.given()).toEqual([FIRST, SECOND]));
    await settle();
    w.provider.execResponses.delete('sh');
    expect((await w.row()).attachedTo).toMatchObject([{ stale: true }]);
    // Not at every pass: it backs off, as for a new secret.
    expect(await w.routes.clientSecretSweep()).toEqual({ pushing: 0, waiting: 1 });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10 * 60_000 + 1000 });
    expect(await w.routes.clientSecretSweep()).toEqual({ pushing: 1, waiting: 0 });
    expect((await w.row()).attachedTo).toMatchObject([{ stale: false }]);
  });

  it('detached before its turn came: the agent is never given it', async () => {
    const w = await attached();
    markBusy('a1');
    await w.connect();
    clearBusy('a1');
    w.store.detachConnection('a1', w.id);
    expect(await w.routes.clientSecretSweep()).toEqual({ pushing: 0, waiting: 0 });
    await settle();
    expect(w.given()).toEqual([FIRST]);
  });

  it('detached while it is on its way: it is taken off again', async () => {
    const w = await attached();
    const real = w.provider.execShell.bind(w.provider);
    const scripts: string[] = [];
    vi.spyOn(w.provider, 'execShell').mockImplementation(async (ref, script, opts) => {
      scripts.push(script);
      if (script.includes('gog auth import')) w.store.detachConnection('a1', w.id);
      return real(ref, script, opts);
    });
    await w.connect();
    await vi.waitFor(() => expect(scripts.some((s) => s.includes('gog auth remove') && s.includes('grandma@example.org'))).toBe(true));
  });

  it('signed in to as another Google account, it is another connection: no agent is given that one', async () => {
    const w = await attached();
    w.google.email = 'aunt@example.org';
    await w.connect();
    expect((await w.row('aunt@example.org')).attachedTo).toEqual([]);
    expect((await w.row()).attachedTo).toMatchObject([{ stale: false }]);
    expect(await w.routes.clientSecretSweep()).toEqual({ pushing: 0, waiting: 0 });
    await settle();
    expect(w.given()).toEqual([FIRST]);
  });

  it('an attachment from before pull times were kept is not taken to be behind', async () => {
    const w = await attached();
    w.store.rawDb().prepare('UPDATE agent_connections SET materialized_at = NULL, attached_at = NULL').run();
    expect(await w.routes.clientSecretSweep()).toEqual({ pushing: 0, waiting: 0 });
    expect(w.given()).toEqual([FIRST]);
  });
});
