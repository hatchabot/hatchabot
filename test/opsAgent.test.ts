import { describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { buildRuntimeSpec } from '../src/orchestrator/provisioning/runtimeSpec.js';
import { createOpsServer, OpsAuthError } from '../src/ops/opsServer.js';
import { OPS_TOOLS_DENY, buildConfigCommands } from '../src/openclaw/configWriter.js';
import { routeWorld } from './helpers/unjailedRoutes.js';
import { testWorld } from './helpers/testWorld.js';
import { OPS_AGENT_SEARCHES } from '../src/orchestrator/settings/searchUsage.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

/** The management agent: a propose-only key, a jail, locked-down tools. */

const OWNER = 'owner-a';
const H = { 'x-hatchabot-owner': OWNER };

async function world() {
  const { store, secrets, provider, f, register } = testWorld();
  for (const o of [OWNER, 'owner-b']) {
    store.insertHost({ id: `h-${o}`, ownerId: o, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: `p-${o}`, ownerId: o, name: 'GPT', vendor: 'openai', kind: 'api_key', model: 'gpt-5', secretRef: `ai/${o}`, createdAt: 'now' });
    await secrets.put(`ai/${o}`, 'sk-test');
  }
  const routes = await register({ allowUnjailedOps: true });
  return { store, secrets, provider, f, routes };
}
const rpc = (method: string, params?: unknown, id: number | undefined = 1) => ({ jsonrpc: '2.0', id, method, params });

/**
 * `p`, or a failure naming the step after `ms`: a step that never comes ends
 * the test there, in time for its finally to put the proxy and the settings
 * back before the next test (HB-1631).
 */
const within = <T>(ms: number, what: string, p: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: nothing in ${ms} ms`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

describe('creating the management agent', () => {
  it('checks the member cap for management-agent creation and exempts the machine owner', async () => {
    const { store, f } = await world();
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', '1');
    try {
      for (const ownerId of ['member', OWNER]) {
        store.insertAgent({ id: `existing-${ownerId}`, ownerId, slug: 'garden', name: 'Garden', state: 'STOPPED',
          aiProfileId: `p-${OWNER}`, hostId: `h-${OWNER}`, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
        const res = await f.inject({ method: 'POST', url: '/v1/ops-agent', headers: { 'x-hatchabot-owner': ownerId }, payload: {} });
        expect(res.statusCode, res.body).toBe(ownerId === OWNER ? 202 : 429);
        if (ownerId === OWNER) expect(store.getOpsAgent(ownerId)?.id).toBe(res.json().id);
        else expect(res.json().error).toContain('limit of 1 agents');
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('works on a non-Claude source, is web-only, one per account, with Hatchabot’s definition', async () => {
    const { store, f } = await world();
    const r = await f.inject({ method: 'POST', url: '/v1/ops-agent', headers: H, payload: {} });
    expect(r.statusCode).toBe(202);
    const a = store.getOpsAgent(OWNER)!;
    expect(a).toMatchObject({ ops: true, webOnly: true, name: 'Hatchabot', icon: '🐣', aiProfileId: `p-${OWNER}` });
    expect(store.getAgentSeed(a.id)['SOUL.md']).toMatch(/never change it|Alerts/);
    expect((await f.inject({ method: 'POST', url: '/v1/ops-agent', headers: H, payload: {} })).statusCode).toBe(409);
    expect((await f.inject({ method: 'GET', url: '/v1/ops-agent', headers: H })).json().agent.id).toBe(a.id);
    expect((await f.inject({ method: 'GET', url: '/v1/ops-agent', headers: { 'x-hatchabot-owner': 'owner-b' } })).json().agent).toBeNull();
  });
});

describe('its runtime spec', () => {
  it('is isolated, proxied, locked down, and gets a fresh key each build', async () => {
    const { store, secrets, provider, f, routes } = await world();
    await f.inject({ method: 'POST', url: '/v1/ops-agent', headers: H, payload: {} });
    const a = store.getOpsAgent(OWNER)!;
    const deps = { store, operations: quietOperations(store), secrets, provider, channel: {} as any, opsDoor: routes.opsDoor };
    // A fleet search key must NOT reach it: that makes OpenClaw fetch the Brave
    // plugin from npm at startup, which the jail refuses, and it never comes up
    // healthy (seen live on first real setup).
    await secrets.put('media/brave-api-key', 'BSA-fleet-key');
    const one = await buildRuntimeSpec(deps, a.id);
    expect(one.env.BRAVE_API_KEY).toBeUndefined();
    expect(one.workspace.configPatch.needsBrave).toBe(false); // so its seed installs no Brave plugin either (HB-1597)
    expect(buildConfigCommands(one.workspace.configPatch as any).map((c) => c.argv.join(' '))).toContain('config set tools.web.search.enabled false');
    expect(one.isolated).toBe(true);
    expect(one.env.HTTPS_PROXY).toMatch(/^http:\/\/ops:[\w-]+@/);
    expect(one.env.NODE_USE_ENV_PROXY).toBe('1');
    const patch = one.workspace.configPatch as any;
    expect(patch.ops.mcpUrl).toMatch(/\/mcp$/);
    expect(patch.telegram).toBeUndefined();
    const cmds = buildConfigCommands(patch).map((c) => c.argv.join(' '));
    expect(cmds.some((c) => c.startsWith('config set tools.deny') && OPS_TOOLS_DENY.every((d) => c.includes(d)))).toBe(true);
    // A config set of the entry `mcp set` wrote, so the key rides the seed's private batch file (2026-09-30).
    expect(cmds.some((c) => c.startsWith('config set mcp.servers.hatchabot'))).toBe(true);
    expect(buildConfigCommands(patch).find((c) => c.argv[2] === 'mcp.servers.hatchabot')?.sensitive).toBe(true);
    // The old key dies when a new one is minted.
    const two = await buildRuntimeSpec(deps, a.id);
    const k1 = (one.workspace.configPatch as any).ops.token, k2 = (two.workspace.configPatch as any).ops.token;
    expect(k1).not.toBe(k2);
    store.setAgentState(a.id, 'RUNNING');
    expect(store.opsAgentForToken(k1)).toBeUndefined();
    expect(store.opsAgentForToken(k2)?.id).toBe(a.id);
  });

  it('an ordinary agent is untouched', async () => {
    const { store, secrets, provider } = await world();
    store.insertAgent({ id: 'n1', ownerId: OWNER, name: 'N', slug: 'n', state: 'RUNNING', aiProfileId: `p-${OWNER}`, hostId: `h-${OWNER}`, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as any);
    await secrets.put('media/brave-api-key', 'BSA-fleet-key');
    const spec = await buildRuntimeSpec({ store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, secrets, provider, channel: {} as any }, 'n1');
    expect(spec.env.BRAVE_API_KEY).toBe('BSA-fleet-key');
    // And its setup is told it has one (never the key), so the Brave plugin is installed on a volume with none (HB-1597).
    expect(spec.workspace.configPatch.needsBrave).toBe(true);
    expect(JSON.stringify(spec.workspace.configPatch)).not.toContain('BSA-fleet-key');
    expect(spec.isolated).toBeUndefined();
    expect(spec.env.HTTPS_PROXY).toBeUndefined();
    expect((spec.workspace.configPatch as any).ops).toBeUndefined();
  });
});

describe('its door: reads run, changes only become proposals', () => {
  async function ready() {
    const w = await world();
    const { runtimeRef } = await w.provider.provision({ agentId: 't1', slug: 'recipe', workspace: { files: {}, configPatch: { agentId: 'recipe', authMode: 'api-key' } }, env: {} } as any);
    await w.provider.start(runtimeRef);
    w.store.insertAgent({ id: 't1', ownerId: OWNER, name: 'Recipe Box', slug: 'recipe', state: 'RUNNING', runtimeRef, aiProfileId: `p-${OWNER}`, hostId: `h-${OWNER}`, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as any);
    w.store.insertAgent({ id: 'x1', ownerId: 'owner-b', name: 'Secret Agent', slug: 'secret', state: 'RUNNING', aiProfileId: 'p-owner-b', hostId: 'h-owner-b', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as any);
    await w.f.inject({ method: 'POST', url: '/v1/ops-agent', headers: H, payload: {} });
    const a = w.store.getOpsAgent(OWNER)!;
    w.store.setAgentState(a.id, 'RUNNING');
    w.store.setOpsToken(a.id, OWNER, 'key-123');
    return { ...w, door: w.routes.opsDoor.handlers };
  }

  it('refuses an unknown key', async () => {
    const { door } = await ready();
    await expect(door.mcp('nope', rpc('tools/list'))).rejects.toBeInstanceOf(OpsAuthError);
    expect(door.allowedHosts('nope')).toBeUndefined();
  });

  it('speaks MCP: initialize, tools/list, notifications', async () => {
    const { door } = await ready();
    expect(((await door.mcp('key-123', rpc('initialize', { protocolVersion: '2025-06-18' }))) as any).result.serverInfo.name).toBe('hatchabot');
    const tools = ((await door.mcp('key-123', rpc('tools/list'))) as any).result.tools;
    expect(tools.some((t: any) => t.name === 'archive_agent' && t.inputSchema)).toBe(true);
    expect(tools.some((t: any) => /promote|delete_agent/.test(t.name))).toBe(false);
    expect(await door.mcp('key-123', { jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
  });

  it('a read sees only its owner’s agents', async () => {
    const { door } = await ready();
    const out = (await door.mcp('key-123', rpc('tools/call', { name: 'list_agents', arguments: {} }))) as any;
    const names = JSON.parse(out.result.content[0].text).map((x: any) => x.name);
    expect(names).toContain('Recipe Box');
    expect(names).not.toContain('Secret Agent');
  });

  // Its own web searches are counted as the Hatchabot agent's, by the provider that answered (HB-0532; HB-1619 pins the wiring before it moves).
  it('its web search is counted as the Hatchabot agent\'s', async () => {
    // Every fetch the door makes is answered here: DuckDuckGo's page with one result (no Brave key is set).
    vi.stubGlobal('fetch', (async () => new Response('<a class="result__a" href="https://docs.example.com/a">A</a>', { status: 200 })) as unknown as typeof fetch);
    try {
      const { door, store } = await ready();
      const out = (await door.mcp('key-123', rpc('tools/call', { name: 'web_search', arguments: { query: 'release notes' } }))) as any;
      expect(out.result.isError).toBe(false);
      expect(store.searchHours('0000', '9999').map(({ agentId, provider, n }) => ({ agentId, provider, n }))).toEqual([{ agentId: OPS_AGENT_SEARCHES, provider: 'duckduckgo', n: 1 }]);
    } finally { vi.unstubAllGlobals(); }
  });

  it('a change is filed for the owner and nothing happens until THEY confirm', async () => {
    const { door, store, f } = await ready();
    const out = (await door.mcp('key-123', rpc('tools/call', { name: 'stop_agent', arguments: { agent: 'Recipe Box' } }))) as any;
    expect(out.result.content[0].text).toMatch(/NOT done/);
    expect(store.getAgent('t1')!.state).toBe('RUNNING');
    const list = (await f.inject({ method: 'GET', url: '/v1/proposals', headers: H })).json();
    expect(list.pending).toHaveLength(1);
    // Another account can't approve it.
    expect((await f.inject({ method: 'POST', url: `/v1/proposals/${list.pending[0].confirmId}/confirm`, headers: { 'x-hatchabot-owner': 'owner-b' } })).statusCode).toBe(404);
    const done = await f.inject({ method: 'POST', url: `/v1/proposals/${list.pending[0].confirmId}/confirm`, headers: H });
    expect(done.statusCode).toBe(200);
    expect(store.getAgent('t1')!.state).toBe('STOPPED');
  });

  it('two changes filed together never take the open cards past twenty (HB-0942)', async () => {
    const w = await world();
    // Each call's agent lookup (GET /v1/agents, in process) is held until both have passed the first count.
    let holding = false;
    let arrived = 0;
    let bothIn!: () => void;
    const both = new Promise<void>((r) => { bothIn = r; });
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    w.f.addHook('onRequest', async (req) => {
      if (!holding || req.method !== 'GET' || req.url !== '/v1/agents') return;
      if (++arrived === 2) bothIn();
      await gate;
    });
    w.store.insertAgent({ id: 't1', ownerId: OWNER, name: 'Recipe Box', slug: 'recipe', state: 'RUNNING', aiProfileId: `p-${OWNER}`, hostId: `h-${OWNER}`, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as any);
    await w.f.inject({ method: 'POST', url: '/v1/ops-agent', headers: H, payload: {} });
    const a = w.store.getOpsAgent(OWNER)!;
    w.store.setAgentState(a.id, 'RUNNING');
    w.store.setOpsToken(a.id, OWNER, 'key-123');
    const door = w.routes.opsDoor.handlers;
    const now = Date.now();
    for (let i = 0; i < 19; i++) {
      w.store.mgmtCards.putMgmtProposal({ id: `c_open${i}`, ownerId: OWNER, chatId: 0, fromUserId: 0, messageId: 0, tool: 'run_backup',
        resolved: { rest: { call: { method: 'POST', path: '/v1/backups/run', body: {} }, card: 'Back up' } },
        summary: 'Back up', createdAtMs: now, expiresAtMs: now + 3600_000, status: 'pending', source: 'agent' } as any);
    }
    const pending = async () => (await w.f.inject({ method: 'GET', url: '/v1/proposals', headers: H })).json().pending.length;
    expect(await pending()).toBe(19);
    holding = true;
    const call = () => door.mcp('key-123', rpc('tools/call', { name: 'stop_agent', arguments: { agent: 'Recipe Box' } })) as Promise<any>;
    const [one, two] = [call(), call()];
    await both; // both saw 19 waiting and are resolving their agent
    open();
    const texts = (await Promise.all([one, two])).map((r) => r.result.content[0].text as string);
    holding = false;
    expect(await pending()).toBe(20);
    expect(texts.filter((t) => /^Filed for the owner's approval/.test(t))).toHaveLength(1);
    expect(texts.filter((t) => /There are already 20 proposals waiting for the owner\. Ask them to confirm or cancel some first\./.test(t))).toHaveLength(1);
    // Turned away as it was filed, in the same words as before anything was resolved (HB-0942 review).
    expect(texts.filter((t) => !/^Filed/.test(t))).toEqual(['There are already 20 proposals waiting for the owner. Ask them to confirm or cancel some first.']);
    // …and a call made once the list is full is refused before anything is resolved, as before.
    const third = (await call()).result;
    expect(third).toMatchObject({ isError: true, content: [{ text: 'There are already 20 proposals waiting for the owner. Ask them to confirm or cancel some first.' }] });
    expect(await pending()).toBe(20);
  });

  it("a card another process files after the door's counts, as this one is written, is counted in the filing's own insert: this one is turned away in the same words, and twenty wait (HB-1762)", async () => {
    const { door, store, f } = await ready();
    const now = Date.now();
    const put = (id: string) => store.mgmtCards.putMgmtProposal({ id, ownerId: OWNER, chatId: 0, fromUserId: 0, messageId: 0, tool: 'run_backup',
      resolved: { rest: { call: { method: 'POST', path: '/v1/backups/run', body: {} }, card: 'Back up' } },
      summary: 'Back up', createdAtMs: now, expiresAtMs: now + 3600_000, status: 'pending', source: 'agent' } as any);
    for (let i = 0; i < 19; i++) put(`c_open${i}`);
    // Both of the door's counts saw 19; the other process's card lands just before this one's insert.
    const file = store.mgmtCards.fileMgmtProposal.bind(store.mgmtCards);
    const filing = vi.spyOn(store.mgmtCards, 'fileMgmtProposal').mockImplementationOnce((rec, cap, nowMs) => { put('c_elsewhere'); return file(rec, cap, nowMs); });
    try {
      const out = (await door.mcp('key-123', rpc('tools/call', { name: 'stop_agent', arguments: { agent: 'Recipe Box' } }))) as any;
      expect(filing).toHaveBeenCalledTimes(1);
      expect(out.result).toMatchObject({ isError: true, content: [{ text: 'There are already 20 proposals waiting for the owner. Ask them to confirm or cancel some first.' }] });
    } finally { filing.mockRestore(); }
    const list = (await f.inject({ method: 'GET', url: '/v1/proposals', headers: H })).json();
    expect(list.pending).toHaveLength(20);
    expect(list.pending.map((p: { confirmId: string }) => p.confirmId)).toContain('c_elsewhere');
  });

  it('cannot reach another owner’s agent even by id', async () => {
    const { door } = await ready();
    const out = (await door.mcp('key-123', rpc('tools/call', { name: 'stop_agent', arguments: { agent: 'x1' } }))) as any;
    expect(out.result.isError).toBe(true);
  });

  it('a stopped management agent’s key is dead; its allowed hosts follow its AI source', async () => {
    const { door, store } = await ready();
    expect(door.allowedHosts('key-123')).toEqual(['api.openai.com']);
    store.setAgentState(store.getOpsAgent(OWNER)!.id, 'STOPPED');
    expect(door.allowedHosts('key-123')).toBeUndefined();
  });
});

describe('the ops server', () => {
  it('serves /mcp with a bearer key and proxies only allowlisted hosts on 443', async () => {
    const server = createOpsServer({
      mcp: async (token, msg: any) => { if (token !== 'k') throw new OpsAuthError('x'); return msg.id === undefined ? undefined : { jsonrpc: '2.0', id: msg.id, result: {} }; },
      allowedHosts: (token) => (token === 'k' ? ['api.openai.com'] : undefined),
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as any).port;
    const post = (auth: string | undefined, body: unknown) => new Promise<{ status: number; body: string }>((resolve) => {
      const rq = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) } }, (res) => {
        let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode!, body: b }));
      });
      rq.end(JSON.stringify(body));
    });
    expect((await post('Bearer k', rpc('ping'))).status).toBe(200);
    expect((await post('Bearer k', { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await post('Bearer wrong', rpc('ping'))).status).toBe(401);
    expect((await post(undefined, rpc('ping'))).status).toBe(401);

    const connect = (target: string, auth?: string) => new Promise<string>((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: Basic ${Buffer.from(`ops:${auth}`).toString('base64')}\r\n` : ''}\r\n`));
      s.once('data', (d) => { resolve(d.toString().split('\r\n')[0]!); s.destroy(); });
    });
    expect(await connect('api.openai.com:443')).toMatch(/407/);
    expect(await connect('evil.example.com:443', 'k')).toMatch(/403/);
    expect(await connect('api.openai.com:80', 'k')).toMatch(/403/);
    expect(await connect('172.17.0.1:8080', 'k')).toMatch(/403/);
    server.close();
  });
});

describe('the ops proxy is bounded', () => {
  it('refuses more than the tunnel cap at once, and frees a slot when one closes', async () => {
    const { createOpsServer } = await import('../src/ops/opsServer.js');
    const net = await import('node:net');
    process.env.HATCHABOT_OPS_MAX_TUNNELS = '2';
    // The far side is a socket that never connects by itself: the test says when it has (its `ready`), so each
    // tunnel holds its slot. Nothing leaves this machine.
    const dialed: import('node:net').Socket[] = [];
    let onDial = (_ready: () => void) => {};
    const server = createOpsServer({
      mcp: async () => undefined,
      allowedHosts: () => ['api.example.com'],
      dial: (_host, _port, ready) => { const s = new net.Socket(); dialed.push(s); onDial(ready); return s; },
    });
    // What the proxy writes to each manager, on its own end of the connection, as it writes it (the newest's).
    let told: string[] = [];
    server.on('connection', (s: import('node:net').Socket) => {
      const mine: string[] = [];
      told = mine;
      const write = s.write.bind(s) as (...a: unknown[]) => boolean;
      s.write = ((...a: unknown[]) => { mine.push(String(a[0])); return write(...a); }) as typeof s.write;
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const open: import('node:net').Socket[] = [];
    type Tunnel = { answer: string; told: string[]; ready?: () => void };
    // The proxy's answer, or '' once it dials the far end for this CONNECT, with what it has told the manager so far
    // and how to say the far end has connected. Was: no answer within 400 ms meant held, and a 429 later than that
    // on a busy machine read as held (HB-1631).
    const connect = (): Promise<Tunnel> => within(5_000, "the proxy's answer to a CONNECT", new Promise((resolve, reject) => {
      onDial = (ready) => resolve({ answer: '', told, ready });
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(`CONNECT api.example.com:443 HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from('ops:k').toString('base64')}\r\n\r\n`);
      });
      open.push(sock);
      sock.once('data', (b: Buffer) => resolve({ answer: b.toString(), told }));
      sock.once('error', reject);
    }));
    /**
     * Dialled, and held: the proxy tells the manager nothing until the far end connects, and 200 then. A proxy that
     * answered before it (or never) passed "dialled" as held (HB-1631 review). The proxy's own work at a CONNECT is
     * done in one go, so all it writes before the far end connects is written by the time the test is told it dialled.
     */
    const held = (t: Tunnel) => {
      expect(t.answer).toBe('');
      expect(t.told, 'the proxy answered before the far end connected').toEqual([]);
      t.ready!();
      expect(t.told, 'the tunnel was not opened when the far end connected').toEqual(['HTTP/1.1 200 Connection Established\r\n\r\n']);
    };
    try {
      held(await connect());                       // slot 1: held
      held(await connect());                       // slot 2: held
      expect((await connect()).answer).toMatch(/429/); // over the cap
      // The tunnels close: the proxy's close handler on each far end, which gives its slot back,
      // was added before this test's, so it has run once the test sees them closed. Was: 400 ms.
      const farEndsClosed = Promise.all(dialed.map((s) => new Promise((r) => s.once('close', r))));
      open.forEach((s) => s.destroy());
      dialed.forEach((s) => s.destroy());
      await within(5_000, 'the far ends to close', farEndsClosed);
      held(await connect());                       // a freed slot is used: the proxy dials for it, and opens it
    } finally {
      delete process.env.HATCHABOT_OPS_MAX_TUNNELS;
      open.forEach((s) => s.destroy());
      dialed.forEach((s) => s.destroy());
      server.close();
    }
  }, 20_000);
});

describe('setting up the management agent when its door cannot open', () => {
  it('refuses before creating anything, and says why', async () => {
    // A fresh module graph: the ops server is started once per process, and
    // another test in this file has already opened one.
    vi.resetModules();
    const { testWorld: freshWorld } = await import('./helpers/testWorld.js');
    const { store, secrets, f, register } = freshWorld({ localOwner: 'o' });
    store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
    await secrets.put('ai/p1', 'made-up-key');
    await register();
    // TEST-NET-3 is never an address on this machine, so the door cannot open.
    process.env.HATCHABOT_OPS_BIND = '203.0.113.1';
    try {
      const r = await f.inject({ method: 'POST', url: '/v1/ops-agent', headers: { 'x-hatchabot-owner': 'o' }, payload: {} });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toMatch(/could not (listen|open)/i);
      expect(store.getOpsAgent('o')).toBeUndefined(); // nothing half-made
    } finally {
      delete process.env.HATCHABOT_OPS_BIND;
    }
  });
});

describe("the management agent's own notes", () => {
  it('keeps the sections that go stale between releases current on every build', async () => {
    const { OPS_AGENTS_MD, OPS_MANAGED_HEADINGS, opsSection } = await import('../src/ops/opsAgent.js');
    // Every managed heading must exist in the notes, or a build would write nothing.
    for (const h of OPS_MANAGED_HEADINGS) {
      expect(OPS_AGENTS_MD, h).toContain(`${h}\n`);
      const section = opsSection(h)!;
      expect(section.startsWith(`${h}\n`)).toBe(true);
      expect(section.endsWith('\n')).toBe(true);
      expect(section).not.toMatch(/\n## (?!.*$)/); // one section, never the next one too
    }
    // The point of the exercise: it is told its tools grow, and not to
    // remember what it could not do.
    expect(opsSection('## What you can do changes')).toMatch(/look at the tools you have RIGHT NOW/i);
    expect(opsSection('## Memory')).toMatch(/Never record what you cannot do/i);
  });
});

describe('night review: route refusals', () => {
  it('the manager cannot be set up on a local model (its network cannot reach one)', async () => {
    const { store, f, as } = await routeWorld();
    store.insertAIProfile({ id: 'loc', ownerId: 'o', name: 'Ollama', vendor: 'local', kind: 'api_key', model: 'qwen', createdAt: 'now' } as never);
    const r = await f.inject({ method: 'POST', url: '/v1/ops-agent', headers: as(), payload: { aiProfileId: 'loc' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/can't use a local model/);
    const none = await f.inject({ method: 'POST', url: '/v1/ops-agent', headers: as(), payload: {} });
    expect(none.statusCode).toBe(400);
  });
});

/** Night review, 2026-09-27: the ops proxy's cap is per manager, and idle tunnels close. */
describe('the ops proxy, shared by several managers', () => {
  it("one manager holding its whole cap does not starve another's, and an idle tunnel gives its slot back", async () => {
    process.env.HATCHABOT_OPS_MAX_TUNNELS = '2';
    // Long enough that k's tunnels are still held at its third CONNECT however busy the machine; then waited out, not slept.
    process.env.HATCHABOT_OPS_TUNNEL_IDLE_MS = '2000';
    const dialed: net.Socket[] = [];
    let onDial = () => {};
    const server = createOpsServer({
      mcp: async () => undefined,
      allowedHosts: (t) => (t === 'k' || t === 'm' ? ['api.example.com'] : undefined),
      dial: () => { const s = new net.Socket(); dialed.push(s); onDial(); return s; },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const open: net.Socket[] = [];
    // The proxy's answer, or '' once it dials the far end for this CONNECT: the tunnel is held then. Was: no answer
    // within 250 ms meant held, and a 429 that came later on a busy machine read as held (HB-1160).
    const connect = (key: string): Promise<string> => within(5_000, `the proxy's answer to ${key}'s CONNECT`, new Promise((resolve) => {
      onDial = () => resolve('');
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(`CONNECT api.example.com:443 HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`ops:${key}`).toString('base64')}\r\n\r\n`);
      });
      open.push(sock);
      sock.once('data', (b: Buffer) => resolve(b.toString()));
      sock.once('error', () => resolve('error'));
    }));
    const closed = (s: net.Socket) => new Promise<void>((r) => { if (s.destroyed) r(); else s.once('close', () => r()); });
    try {
      expect(await connect('k')).toBe('');
      expect(await connect('k')).toBe('');
      expect(await connect('k')).toMatch(/429/);   // k is at its cap
      expect(await connect('m')).toBe('');         // m is not starved by k
      // k's tunnels sat idle past the timeout: the proxy closed them.
      await within(2_000 + 5_000, "the proxy to close k's idle tunnels", Promise.all(open.slice(0, 2).map(closed)));
      expect(await connect('k')).not.toMatch(/429/);
    } finally {
      delete process.env.HATCHABOT_OPS_MAX_TUNNELS;
      delete process.env.HATCHABOT_OPS_TUNNEL_IDLE_MS;
      open.forEach((s) => s.destroy());
      dialed.forEach((s) => s.destroy());
      server.close();
    }
  }, 20_000);

  it('a manager that leaves while its door is checked dials nothing and keeps no slot (HB-0941)', async () => {
    process.env.HATCHABOT_OPS_MAX_TUNNELS = '1';
    const dialed: net.Socket[] = [];
    const checks: Array<(ok: boolean) => void> = [];
    // The server's own CONNECT handler, with sockets that reach nothing: nothing leaves this machine.
    const server = createOpsServer({
      mcp: async () => undefined,
      allowedHosts: () => ['api.example.com'],
      peerOk: () => new Promise<boolean>((r) => { checks.push(r); }),
      dial: () => { const s = new net.Socket(); dialed.push(s); return s; },
    });
    const req = { url: 'api.example.com:443', headers: { 'proxy-authorization': `Basic ${Buffer.from('ops:k').toString('base64')}` } };
    const turn = () => new Promise((r) => setImmediate(r));
    try {
      const leaving = new net.Socket();
      server.emit('connect', req, leaving, Buffer.alloc(0));
      expect(checks).toHaveLength(1);
      leaving.destroy();
      await turn();
      checks[0]!(true);
      await turn();
      expect(dialed).toEqual([]);
      // The cap's one slot is the next manager's.
      const next = new net.Socket();
      const refused: string[] = [];
      next.end = ((answer: string) => { refused.push(answer); return next; }) as never;
      server.emit('connect', req, next, Buffer.alloc(0));
      checks[1]!(true);
      await turn();
      expect(refused).toEqual([]);
      expect(dialed).toHaveLength(1);
      next.destroy();
    } finally {
      delete process.env.HATCHABOT_OPS_MAX_TUNNELS;
      dialed.forEach((s) => s.destroy());
      server.close();
    }
  });

  it('a manager that hangs up its half while its door is checked dials nothing either (HB-0941 review)', async () => {
    process.env.HATCHABOT_OPS_MAX_TUNNELS = '1';
    const dialed: net.Socket[] = [];
    const checks: Array<(ok: boolean) => void> = [];
    const server = createOpsServer({
      mcp: async () => undefined,
      allowedHosts: () => ['api.example.com'],
      peerOk: () => new Promise<boolean>((r) => { checks.push(r); }),
      dial: () => { const s = new net.Socket(); dialed.push(s); return s; },
    });
    // The server's end of each connection, to know when the client's FIN has reached it.
    const theirs: net.Socket[] = [];
    server.on('connection', (s: net.Socket) => theirs.push(s));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const ask = `CONNECT api.example.com:443 HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from('ops:k').toString('base64')}\r\n\r\n`;
    const clients: net.Socket[] = [];
    const client = () => new Promise<net.Socket>((resolve) => {
      const c = net.connect(port, '127.0.0.1', () => { c.write(ask); resolve(c); });
      c.on('error', () => {});
      clients.push(c);
    });
    try {
      const leaving = await client();
      await vi.waitFor(() => expect(checks).toHaveLength(1));
      // It sends its FIN and waits: an http socket is half-open, so no close comes, and it is not destroyed.
      const fin = new Promise((r) => theirs[0]!.once('end', r));
      leaving.end();
      await fin;
      checks[0]!(true);
      await new Promise((r) => setImmediate(r));
      expect(dialed).toEqual([]);
      // Its slot is the next manager's.
      const next = await client();
      const answer = new Promise<string>((r) => next.once('data', (b: Buffer) => r(b.toString())));
      await vi.waitFor(() => expect(checks).toHaveLength(2));
      checks[1]!(true);
      await vi.waitFor(() => expect(dialed).toHaveLength(1));
      // Its far end never answers here: no 429, nothing written yet.
      expect(await Promise.race([answer, new Promise((r) => setTimeout(() => r('none'), 100))])).toBe('none');
    } finally {
      delete process.env.HATCHABOT_OPS_MAX_TUNNELS;
      clients.forEach((s) => s.destroy());
      dialed.forEach((s) => s.destroy());
      server.close();
    }
  });
});
