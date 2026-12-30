import { describe, expect, it } from 'vitest';
import { importsTook } from '../src/providers/mockProvider.js';
import { as, makeWorld, seedRunningAgent, OWNER, type World } from './support/world.js';
import { onCommand, onShell } from './helpers/modelCommands.js';
import { until } from './helpers/until.js';
import { urlIs } from './helpers/urlHost.js';

/**
 * A Google account changed on an agent while a rebuild or its first setup is
 * in its last steps (HB-2117). The build's own sync of the accounts has run
 * by then, and nothing looked again: disconnected, the account stayed usable
 * in the agent; attached, it was not there. The routes and both builds are
 * the real ones, on the mock provider.
 */
const ROSE = 'rose@example.com', KIM = 'kim@example.com';
const inject = async (w: World, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => w.f.inject({ method, url, headers: as(), ...(payload ? { payload } : {}) });

/** One running agent, two connected Google accounts, and the agent's gog as it would answer: what is imported is listed, what is removed is not. */
async function world() {
  let consenting = ROSE;
  const w = await makeWorld(OWNER, 0, { oauthFetch: (async (url: unknown) => {
    const u = String(url), json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
    if (urlIs(u, 'oauth2.googleapis.com', '/token')) return json({ access_token: 'at-1', refresh_token: 'made-up-refresh-token' });
    return json(u.includes('userinfo') ? { email: consenting } : {});
  }) as unknown as typeof fetch });
  await seedRunningAgent(w);
  await inject(w, 'PUT', '/v1/google-oauth/client', { clientId: 'made-up.apps.googleusercontent.com', clientSecret: 'FAKE-FIXTURE-VALUE' });
  for (consenting of [ROSE, KIM]) {
    const start = await inject(w, 'POST', '/v1/connections/google/start', {});
    const state = new URL(start.json().url).searchParams.get('state')!;
    await w.f.inject({ method: 'GET', url: `/v1/connections/google/callback?code=c&state=${state}`, headers: as(), cookies: { hb_oauth: start.cookies.find((c) => c.name === 'hb_oauth')!.value } });
  }
  /** What the agent holds: each account, and whether it may send. */
  const held = new Map<string, 'may send' | 'no send'>();
  const syncs = { n: 0 };
  const shell = w.provider.execShell.bind(w.provider);
  onShell(w.provider, async (ref, script, opts) => {
    const add = /gog auth import --email "([^"]+)"/.exec(script)?.[1];
    if (add) { held.set(add, script.includes(`no-send set "${add}"`) ? 'no send' : 'may send'); return { code: 0, stdout: importsTook(script), stderr: '' }; }
    const off = /gog auth remove --force -- "([^"]+)"/.exec(script)?.[1];
    if (off) { held.delete(off); return { code: 0, stdout: '', stderr: '' }; }
    if (script === 'gog auth list --json 2>/dev/null || true') syncs.n++; // each sync reads the list once
    if (/gog auth list --json/.test(script) && !script.includes('--check')) return { code: 0, stdout: JSON.stringify({ accounts: [...held.keys()].map((email) => ({ email })) }), stderr: '' };
    return shell(ref, script, opts);
  });
  const id = (email: string) => w.store.listConnections(OWNER).find((c) => c.email === email)!.id;
  const attach = async (email: string, gmailNoSend: boolean, agent = 'a1') => (await inject(w, 'POST', `/v1/agents/${agent}/connections/attach`, { connectionId: id(email), gmailNoSend })).json() as { live: boolean };
  return { w, held, syncs, id, attach };
}

/** A build under way (`press` starts it and gives the agent's id); `during` runs while it waits for the agent's skills to settle, one of its last steps. */
async function buildAnd(w: World, state: 'REBUILDING' | 'PROVISIONING', press: () => Promise<string>, during: (id: string) => Promise<void>) {
  let reached!: () => void, go!: () => void;
  const settling = new Promise<void>((r) => { reached = r; }), gate = new Promise<void>((r) => { go = r; });
  onCommand(w.provider, async (argv) => { if (argv[0] === 'skills' && argv[1] === 'check') { reached(); await gate; } });
  const id = await press();
  await settling;
  const stateNow = async () => (await inject(w, 'GET', `/v1/agents/${id}`)).json().state;
  expect(await stateNow()).toBe(state);
  await during(id);
  go();
  await until('the build to end', async () => await stateNow() === 'RUNNING');
}
const rebuildAnd = (w: World, during: () => Promise<void>) => buildAnd(w, 'REBUILDING', async () => {
  expect((await inject(w, 'POST', '/v1/agents/a1/rebuild', {})).statusCode).toBeLessThan(300);
  return 'a1';
}, during);

describe('a Google account changed in the last steps of a build', () => {
  const ways: Array<{ how: string; ask: (w: World, id: string) => ReturnType<typeof inject>; answer: object }> = [
    { how: 'Disconnect on the agent', ask: (w) => inject(w, 'DELETE', `/v1/agents/a1/connections/${encodeURIComponent(ROSE)}`), answer: { removed: false } },
    { how: 'detached', ask: (w, id) => inject(w, 'POST', '/v1/agents/a1/connections/detach', { connectionId: id }), answer: { removed: false } },
    { how: 'its connection deleted', ask: (w, id) => inject(w, 'DELETE', `/v1/connections/${id}`), answer: { pendingOn: 1 } },
  ];
  it.each(ways)('$how: it is off the agent once the build is over', async ({ ask, answer }) => {
    const { w, held, id, attach } = await world();
    try {
      expect(await attach(ROSE, false)).toMatchObject({ live: true });
      expect(await attach(KIM, false)).toMatchObject({ live: true });
      await rebuildAnd(w, async () => {
        expect((await ask(w, id(ROSE))).json()).toMatchObject(answer);
        expect([...held.keys()]).toContain(ROSE); // not taken off yet: the build has the agent
      });
      await until('the account to be off the agent', () => !held.has(ROSE));
      await until('its removal to be settled', () => !w.store.connectionRemovals('a1').length);
      expect([...held.keys()]).toEqual([KIM]);
    } finally { await w.f.close(); }
  });

  it('attached to an agent being rebuilt: it has the account once it runs, "no send" and all, and one sync brings every change', async () => {
    const { w, held, syncs, id, attach } = await world();
    try {
      await attach(KIM, false);
      let built = 0;
      await rebuildAnd(w, async () => {
        built = syncs.n;
        expect(await attach(ROSE, true)).toMatchObject({ live: false });
        expect(await attach(KIM, true)).toMatchObject({ live: false }); // attached already: its "no send" is what changes
        expect(held).toEqual(new Map([[KIM, 'may send']]));
      });
      await until('both to be as chosen', () => held.get(ROSE) === 'no send' && held.get(KIM) === 'no send');
      await until('the agent to be told', () => !w.store.agentHold('a1', 'docs-sync'));
      expect(syncs.n).toBe(built + 1);
      expect(w.store.listAgentConnections('a1').map((a) => [a.connectionId, a.noSendInPlace]).sort()).toEqual([[id(ROSE), true], [id(KIM), true]].sort());
    } finally { await w.f.close(); }
  });

  it('attached to a new agent being set up: it has the account once it runs', async () => {
    const { w, held, attach } = await world();
    try {
      // The test world's channel has no bot to give: one, as the household's pool would.
      const kept = 'bot-pantry';
      await w.secrets.put(kept, '123:made-up');
      w.channel.provision = async () => ({ accountId: 'pantry_bot', secretRef: kept, deepLink: 'https://t.me/pantry_bot' });
      await buildAnd(w, 'PROVISIONING', async () => {
        const made = await inject(w, 'POST', '/v1/agents', { name: 'Pantry Helper', persona: 'keeps the shopping list', aiProfileId: 'p1', hostId: 'h1' });
        expect(made.statusCode, made.body).toBeLessThan(300);
        return made.json().id;
      }, async (made) => { expect(await attach(ROSE, true, made)).toMatchObject({ live: false }); });
      await until('the account to be in the agent', () => held.get(ROSE) === 'no send');
    } finally { await w.f.close(); }
  });
});
