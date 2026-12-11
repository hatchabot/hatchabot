import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { testWorld } from './helpers/testWorld.js';
import { guestConsoleSessionKey } from '../src/openclaw/consoleIdentity.js';
import { publicClassFor, guestMay } from '../src/api/publicRoutes.js';
import { until } from './helpers/until.js';

/** GET /v1/recent: who sees which agents, which lines, and that sleepers stay asleep. */

const OWNER = 'owner-recent', GUEST = 'guest-recent', MEMBER = 'member-recent', STRANGER = 'stranger-recent';
const as = (who: string) => ({ 'x-hatchabot-owner': who });

async function world(opts: { guestNewest?: boolean; guestRole?: 'owner' | 'user' } = {}) {
  const secrets = { put: async () => {}, get: async () => 'x', delete: async () => {} };
  const { store, provider, f, register } = testWorld({ secrets });
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' });
  const now = Date.now();
  // Filled in once the agents exist (a guest's conversation key comes from its gateway secret).
  const sessions: Record<string, Record<string, unknown>> = {};
  const lines: Record<string, Record<string, unknown>> = {};
  const execShell = vi.spyOn(provider, 'execShell').mockImplementation(async (ref: string, script: string) => {
    if (script.includes('KEYS_B64=')) return { code: 0, stdout: JSON.stringify({ v: 1, s: lines[ref] ?? {} }), stderr: '' } as never;
    if (script.includes('sessions.json')) return { code: 0, stdout: JSON.stringify(sessions[ref] ?? {}), stderr: '' } as never;
    return { code: 0, stdout: '', stderr: '' } as never;
  });
  const exec = vi.spyOn(provider, 'exec');
  const start = vi.spyOn(provider, 'start');
  const execOnVolume = vi.spyOn(provider, 'execShellOnVolume');
  await register({ channel: { kind: 'telegram', pool: { owns: () => false } } as never });
  const agent = (id: string, name: string, slug: string, state = 'RUNNING') => store.insertAgent({
    id, ownerId: OWNER, name, slug, state, aiProfileId: 'p1', hostId: 'h1', runtimeRef: `mock://${id}`,
    persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now',
  } as never);
  agent('r-lunch', 'Lunch Picker', 'lunch');
  const GKEY = guestConsoleSessionKey(store.ensureGatewayAccess('r-lunch').token, 'lunch', GUEST);
  sessions['mock://r-lunch'] = {
    'agent:lunch:main': { updatedAt: now - 2 * 60_000, lastChannel: 'webchat' },
    [GKEY]: { updatedAt: now - (opts.guestNewest ? 1 : 10) * 60_000, lastChannel: 'webchat' },
  };
  sessions['mock://r-ledger'] = { 'agent:ledger:cron:j1': { updatedAt: now - 14 * 60_000 } };
  lines['mock://r-lunch'] = {
    'agent:lunch:main': { role: 'assistant', text: 'Booked **Thursday** at Pasta Place' },
    [GKEY]: { role: 'user', text: opts.guestNewest ? 'hello there' : 'is there a vegetarian option?' },
  };
  lines['mock://r-ledger'] = { 'agent:ledger:cron:j1': { role: 'assistant', text: 'summary', task: 'Daily brief' } };
  agent('r-ledger', 'Ledger Helper', 'ledger');
  agent('r-sleepy', 'Stock Watcher', 'stocks', 'STOPPED');
  store.setHibernated('r-sleepy', new Date(now - 3600_000).toISOString());
  // Its line from before it fell asleep, as the tracker stored it.
  store.setAgentRecent('r-sleepy', { lastActiveAt: now - 3 * 3600_000, sessions: { 'agent:stocks:cron:b': { at: now - 3 * 3600_000, role: 'assistant', text: 'markets up', task: 'Morning brief' } } });
  agent('r-old', 'Meal Planner', 'cook', 'STOPPED');
  store.setAgentRecent('r-old', { lastActiveAt: now - 9 * 86_400_000, sessions: {} });
  store.insertMembership({ id: 'm1', agentId: 'r-lunch', userId: GUEST, role: opts.guestRole ?? 'user', displayName: 'Sam', status: 'active', webChat: true });
  store.insertMembership({ id: 'm2', agentId: 'r-lunch', userId: MEMBER, role: 'user', displayName: 'Robin', channelUserId: '4242', status: 'active' });
  const recent = async (who: string, q = '') => {
    const r = await f.inject({ method: 'GET', url: `/v1/recent${q}`, headers: as(who) });
    expect(r.statusCode, r.body).toBe(200);
    return r.json() as { cap: number; total: number; items: Array<{ id: string; name: string; line: string; by?: string; unread: boolean; asleep?: boolean; at: string }> };
  };
  /** The first look reads; the capture lands a moment later (it never holds up the answer). */
  const settle = async (who: string) => { await recent(who); await new Promise((r) => setTimeout(r, 30)); };
  return { f, store, recent, settle, execShell, exec, start, execOnVolume, provider };
}

describe('GET /v1/recent', () => {
  it('owner: every agent of the week, newest first, with the line the console shows; an old one is left out', async () => {
    const w = await world();
    await w.settle(OWNER);
    const { items, total, cap } = await w.recent(OWNER);
    expect(cap).toBe(8);
    expect(items.map((i) => i.id)).toEqual(['r-lunch', 'r-ledger', 'r-sleepy']);
    expect(total).toBe(3);
    expect(items[0]).toMatchObject({ name: 'Lunch Picker', line: 'Booked Thursday at Pasta Place', by: 'agent' });
    expect(items[1]).toMatchObject({ line: '⏰ Daily brief ran', by: 'task' });
    expect(items[2]).toMatchObject({ line: '⏰ Morning brief ran', asleep: true });
  });

  it('the asleep agent is answered from the store: never read, started or woken', async () => {
    const w = await world();
    await w.settle(OWNER);
    await w.recent(OWNER, '?all=1');
    const touched = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.some((c) => c[0] === 'mock://r-sleepy' || c[0] === 'mock://r-old');
    expect(touched(w.execShell)).toBe(false);
    expect(touched(w.exec)).toBe(false);
    expect(touched(w.start)).toBe(false);
    expect(touched(w.execOnVolume)).toBe(false);
    expect(w.store.getAgent('r-sleepy')).toMatchObject({ state: 'STOPPED' });
    expect(w.store.getAgent('r-sleepy')?.hibernatedAt).toBeTruthy();
  });

  it('a quiet agent costs no second read: the capture runs once, then only when something moved', async () => {
    const w = await world();
    await w.settle(OWNER);
    const reads = () => w.execShell.mock.calls.filter((c) => String(c[1]).includes('KEYS_B64=')).length;
    const first = reads();
    expect(first).toBe(2); // Lunch and Tax, once each
    await w.recent(OWNER);
    await w.recent(OWNER);
    expect(reads()).toBe(first);
  });

  it('guest: only the agents they chat with, and only their own conversation\'s line', async () => {
    const w = await world();
    await w.settle(OWNER);
    const { items } = await w.recent(GUEST);
    expect(items.map((i) => i.id)).toEqual(['r-lunch']);
    expect(items[0]!.line).toBe('You: is there a vegetarian option?');
    expect(JSON.stringify(items)).not.toContain('Pasta Place');
  });

  it("a guest's unread mark is their own conversation's, not the owner's or another guest's (review, 2026-10-22)", async () => {
    const seenAt = Date.now() - 5 * 60_000; // after the guest's own line (10 min ago), before the owner's (2 min ago)
    const w = await world();
    w.store.setAgentSeen(GUEST, 'r-lunch', seenAt);
    w.store.setAgentSeen(MEMBER, 'r-lunch', seenAt);
    w.store.setAgentSeen(OWNER, 'r-lunch', seenAt);
    expect((await w.recent(GUEST)).items.find((i) => i.id === 'r-lunch')?.unread).toBe(false);
    expect((await w.recent(MEMBER)).items.find((i) => i.id === 'r-lunch')?.unread).toBe(false); // no console to read it in
    expect((await w.recent(OWNER)).items.find((i) => i.id === 'r-lunch')?.unread).toBe(true);
    // The guest's own conversation moved since: theirs to read.
    const v = await world({ guestNewest: true });
    v.store.setAgentSeen(GUEST, 'r-lunch', Date.now() - 5 * 60_000);
    expect((await v.recent(GUEST)).items.find((i) => i.id === 'r-lunch')?.unread).toBe(true);
  });

  it('an owner-labelled member sees their own unread mark and last line, including while the owner has an alert', async () => {
    const w = await world({ guestRole: 'owner' });
    await w.settle(OWNER);
    const seenAt = Date.now() - 5 * 60_000;
    w.store.setAgentPendingAction('r-lunch', { type: 'bot_token' } as never);
    for (const who of [OWNER, GUEST]) {
      w.store.setAgentSeen(who, 'r-lunch', seenAt);
      const list = await w.f.inject({ url: '/v1/agents', headers: as(who) });
      expect(list.statusCode).toBe(200);
      expect(list.json().find((a: { id: string }) => a.id === 'r-lunch').unread).toBe(who === OWNER);
      const row = (await w.recent(who)).items.find(a => a.id === 'r-lunch');
      expect(row).toMatchObject(who === OWNER
        ? { unread: true, by: 'needs-you', said: 'Booked Thursday at Pasta Place' }
        : { unread: false, line: 'You: is there a vegetarian option?', said: 'You: is there a vegetarian option?' });
    }
  });

  it('opens web chat for an owner-labelled member and marks their newer message unread', async () => {
    const w = await world({ guestRole: 'owner', guestNewest: true });
    await w.settle(OWNER);
    // The owner’s last message is older than this mark. Only the guest’s own message is newer.
    w.store.setAgentSeen(GUEST, 'r-lunch', Date.now() - 90_000);
    const list = await w.f.inject({ url: '/v1/agents', headers: as(GUEST) });
    expect(list.statusCode).toBe(200);
    expect(list.json().find((a: { id: string }) => a.id === 'r-lunch')).toMatchObject({ role: 'user', unread: true, webChat: true });
    expect((await w.recent(GUEST)).items[0]).toMatchObject({ unread: true, line: 'You: hello there' });
  });

  it('owner reads the guest\'s line under the guest\'s name when it is the newest', async () => {
    const w = await world({ guestNewest: true });
    await w.settle(OWNER);
    const { items } = await w.recent(OWNER);
    expect(items.find((i) => i.id === 'r-lunch')?.line).toBe('Sam: hello there');
  });

  it('a member without web chat sees the agent and its time, never a line', async () => {
    const w = await world();
    await w.settle(OWNER);
    const { items } = await w.recent(MEMBER);
    expect(items.map((i) => i.id)).toEqual(['r-lunch']);
    expect(items[0]!.line).toBe('');
  });

  it('a stranger sees nothing', async () => {
    const w = await world();
    await w.settle(OWNER);
    expect((await w.recent(STRANGER)).items).toEqual([]);
  });

  it('Alerts takes the line for the owner only', async () => {
    const w = await world();
    await w.settle(OWNER);
    w.store.setAgentPendingAction('r-lunch', { type: 'bot_token' } as never);
    expect((await w.recent(OWNER)).items.find((i) => i.id === 'r-lunch')).toMatchObject({ line: 'alert: waiting for a Telegram bot token', by: 'needs-you', said: 'Booked Thursday at Pasta Place' });
    expect((await w.recent(GUEST)).items[0]!.line).toBe('You: is there a vegetarian option?');
  });

  it('is a signed-in route a chat-only guest may read', () => {
    expect(publicClassFor('GET', '/v1/recent')).toBe('signed-in');
    expect(guestMay('GET', '/v1/recent')).toBe(true);
    expect(publicClassFor('POST', '/v1/recent')).toBe('never');
  });
});

/**
 * The list's answer with its timers faked (HB-1631): they move on 50 ms at a time, the request's in-memory work
 * running between, until it answers, or throws once `withinMs` of them have gone by. A few seconds on the wall
 * clock was the measure before, and a machine at load 40 to 130 stretches that; the list's own waits for a machine
 * (3 s each) are what these tests are about, and faked time counts only them.
 */
async function answeredWithin<T>(withinMs: number, send: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    let answer: { r: T } | undefined;
    void send().then((r) => { answer = { r }; }, () => { answer = undefined; });
    for (let t = 0; t <= withinMs && !answer; t += 50) {
      await vi.advanceTimersByTimeAsync(50);
      await new Promise((r) => setImmediate(r));
    }
    if (!answer) throw new Error(`the list did not answer within ${withinMs} ms of its timers`);
    return answer.r;
  } finally {
    vi.useRealTimers();
  }
}

describe('a machine that does not answer (2026-10-04)', () => {
  it('the agent list does not wait for it: it answers in a few seconds and fills that agent in later', async () => {
    const w = await world();
    // r-ledger's machine hangs: its sessions read never returns (a laptop asleep).
    const real = w.execShell.getMockImplementation()!;
    let release: (() => void) | undefined;
    w.execShell.mockImplementation(async (ref: string, script: string) => {
      if (ref === 'mock://r-ledger' && script.includes('sessions.json')) {
        await new Promise<void>((r) => { release = r; });
        return { code: 0, stdout: JSON.stringify({ 'agent:ledger:cron:j1': { updatedAt: Date.now() } }), stderr: '' } as never;
      }
      return real(ref, script);
    });
    const r = await answeredWithin(10_000, () => w.f.inject({ method: 'GET', url: '/v1/agents', headers: as(OWNER) }));
    expect(r.statusCode).toBe(200);
    expect(release, 'the read it did not wait for is still held').toBeDefined();
    const tax = (r.json() as Array<{ id: string; lastActiveAt?: string }>).find((a) => a.id === 'r-ledger')!;
    expect(tax.lastActiveAt).toBeUndefined();
    release!();
    await until('the late read to fill that agent in', async () =>
      ((await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as(OWNER) })).json() as Array<{ id: string; lastActiveAt?: string }>).find((a) => a.id === 'r-ledger')!.lastActiveAt);
  }, 20_000);
});

describe('a machine whose agent check hangs (2026-10-04)', () => {
  it('the list answers within a few seconds and skips that machine for a minute', async () => {
    const w = await world();
    const realInfo = w.provider.info.bind(w.provider);
    let calls = 0;
    vi.spyOn(w.provider, 'info').mockImplementation(async (ref?: string) => {
      if (ref === 'mock://r-ledger') { calls++; return new Promise(() => {}) as never; } // a laptop that never answers
      return realInfo(ref);
    });
    const r = await answeredWithin(10_000, () => w.f.inject({ method: 'GET', url: '/v1/agents', headers: as(OWNER) }));
    expect(r.statusCode).toBe(200);
    expect((r.json() as Array<{ id: string }>).map((a) => a.id)).toContain('r-ledger');
    const before = calls;
    // Skipped, not waited for again: it answers before 50 ms go by on its timers, and never asks that machine.
    await answeredWithin(0, () => w.f.inject({ method: 'GET', url: '/v1/agents', headers: as(OWNER) }));
    expect(calls).toBe(before);
    // Every agent on that machine says its machine isn't answering (here the test world has one machine).
    const list = (await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as(OWNER) })).json() as Array<{ id: string; hostUnreachable?: boolean; state: string }>;
    expect(list.find((a) => a.id === 'r-ledger')!.hostUnreachable).toBe(true);
    let gatewayConnections = 0;
    const gateway = createServer((socket) => {
      gatewayConnections++;
      socket.destroy();
    });
    const listening = once(gateway, 'listening');
    gateway.listen(0, '127.0.0.1');
    await listening;
    onTestFinished(() => new Promise<void>((resolve, reject) => {
      gateway.close((err) => err ? reject(err) : resolve());
    }));
    const { port } = gateway.address() as AddressInfo;
    w.store.rawDb().prepare('UPDATE agents SET gateway_port = ?, gateway_token = ? WHERE id = ?').run(port, 'gw-token', 'r-ledger');
    // Its console answers in words, at once, instead of a JSON error.
    const ui = await w.f.inject({ method: 'GET', url: '/v1/agents/r-ledger/console-ui/', headers: as(OWNER) });
    expect(ui.statusCode).toBe(503);
    expect(ui.headers['content-type']).toMatch(/text\/html/);
    expect(ui.body).toMatch(/isn(&#39;|&#x27;|')t answering/);
    expect(gatewayConnections).toBe(0);
  }, 20_000);
});
