import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import type { AgentMemory } from '../src/orchestrator/memory/agentMemory.js';
import { buildMemoryServices, createMemoryHistoryPort } from '../src/api/chat/memoryServices.js';
import { AppShutdown } from '../src/util/appShutdown.js';
import { createProposals } from '../src/orchestrator/memory/proposals.js';
import { compactingNow } from '../src/orchestrator/coordination/compactionState.js';
import type { Consults } from '../src/orchestrator/consult/consults.js';
import { createAiSources } from '../src/orchestrator/sources/aiSources.js';
import { createSourceHolds } from '../src/orchestrator/lifecycle/sourceHolds.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { TurnRefused } from '../src/orchestrator/files/coreFileTurns.js';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import type { ChangeMeta } from '../src/orchestrator/usage/modelLedger.js';
import { buildTokenHealth } from '../src/orchestrator/usage/tokenHealth.js';
import type { Agent } from '../src/domain/types.js';
import type { ExecResult } from '../src/providers/provider.js';
import { MemSecrets } from './helpers/memSecrets.js';

/**
 * The memory service (HB-0808 step 13, part 2c), driven as
 * src/api/chat/memoryRoutes.ts drives it, with no HTTP server: a real store on an
 * in-memory database, the real consult service for the one turn per agent,
 * and a container with a few files that answers turns as the test says.
 */
const OWNER = 'user-owner';
const META: ChangeMeta = { by: 'owner', via: 'app', source: 'test' };
afterEach(() => { vi.useRealTimers(); });

interface World {
  store: Store; m: AgentMemory; consults: Consults;
  /** Each agent's files, by their path in the container. */
  files: Map<string, string>;
  /**
   * Core files that are links, by their path: what `head` reads through them. The checked read
   * (`node - `, HB-2041) refuses them (exit 4).
   */
  links: Map<string, string>;
  turns: string[]; shells: string[]; fileTurns: string[]; told: string[];
  /** What the conversations service says was unread before an ask (undefined: it could not be read). */
  unread?: boolean;
  /** What a turn in a container answers. */
  answer: (slug: string, argv: string[]) => Promise<ExecResult>;
  /** What staging a recovery finds. */
  staged: { conversations: number; messages: number };
  /** What a look at its context (the renderer's stats) answers, and what it waits for first (when set). */
  stats: ExecResult; statsWait?: Promise<void>;
  /** The timeline: "<agent> <event>". */
  traced: string[];
  /** What the launch of a recovery turn prints about its process ('' when nothing), and what a look at it answers. */
  launched: string; turnLook: ExecResult;
  /** Staging a recovery waits for this (the render of a long history), when set. */
  staging?: Promise<void>;
  rebuilding: Map<string, Promise<void>>;
  /** The fingerprint of its memory files, as the checkpoint reads it before and after. */
  memoryPrint: string;
  agent(id: string, o?: { state?: Agent['state']; parent?: string; vendor?: 'local' }): Agent;
  /** Hatchabot restarts: a new store and new services over the same database and containers; this one is never asked again. */
  restart(): World;
}

function world(from?: { db: Database.Database; files: Map<string, string> }): World {
  const db = from?.db ?? new Database(':memory:');
  const store = new Store(db);
  if (!from) {
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    store.insertAIProfile({ id: 'local', ownerId: OWNER, name: 'Local', vendor: 'local', kind: 'api_key', model: 'small', secretRef: 'ai/local', createdAt: 'now' } as never);
  }
  const w = { store, files: from?.files ?? new Map(), links: new Map(), turns: [], shells: [], fileTurns: [], told: [], traced: [], rebuilding: new Map(), unread: false } as unknown as World;
  w.restart = () => world({ db, files: w.files });
  w.answer = async () => ({ code: 0, stdout: 'DONE', stderr: '' });
  w.staged = { conversations: 2, messages: 12 };
  w.stats = { code: 0, stdout: JSON.stringify({ lastReset: null, lostMessages: 0, liveMessages: 0, liveStarted: null, conversations: 0 }), stderr: '' };
  w.launched = '';
  w.turnLook = { code: 0, stdout: 'running\n', stderr: '' };
  w.memoryPrint = 'a'.repeat(64);
  const provider = {
    exec: async (_ref: string, argv: string[]) => { w.turns.push(argv[2]!); return w.answer(argv[2]!, argv); },
    execShell: async (_ref: string, script: string): Promise<ExecResult> => {
      const read = /^(head -c \d+|node -) ("[^"]*")/.exec(script);
      if (read) {
        const path = JSON.parse(read[2]!) as string;
        if (w.links.has(path)) return read[1] === 'node -' ? { code: 4, stdout: 'link', stderr: '' } : { code: 0, stdout: w.links.get(path)!, stderr: '' };
        const text = w.files.get(path);
        return { code: 0, stdout: text ?? '', stderr: text === '' ? 'EMPTY' : '' };
      }
      if (script.includes('mv -fT -- ')) {
        const b64 = JSON.parse(/echo ("[^"]*") \| base64 -d/.exec(script)![1]!) as string;
        const path = JSON.parse(/mv -fT -- \S+ ("[^"]*");/.exec(script)![1]!) as string;
        w.files.set(path, Buffer.from(b64, 'base64').toString('utf8'));
        w.shells.push(`write ${path}`);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (script.includes("MODE='recover'")) { w.shells.push('stage'); await w.staging; return { code: 0, stdout: JSON.stringify(w.staged), stderr: '' }; }
      if (script.includes("MODE='stats'")) { w.shells.push('stats'); await w.statsWait; return w.stats; }
      if (script.includes("MODE='export'")) { w.shells.push('export'); return { code: 0, stdout: JSON.stringify({ text: '# history', conversations: 1, messages: 3, unreadable: 0 }), stderr: '' }; }
      if (script.includes('sha256sum') && script.includes('MEMORY.md')) return { code: 0, stdout: w.memoryPrint, stderr: '' };
      if (script.startsWith('nohup ')) { w.shells.push('recovery turn'); return { code: 0, stdout: w.launched, stderr: '' }; }
      if (script.includes('/proc/') && script.includes('echo running')) { w.shells.push('look at the turn'); return w.turnLook; }
      w.shells.push('other');
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const secrets = new MemSecrets();
  const trace = (id?: string) => (event: string) => { w.traced.push(`${id ?? '-'} ${event}`); };
  const area = buildMemoryServices({
    shutdown: new AppShutdown(() => {}), store, secrets, providerFor: () => provider as never, trace,
    agentGone: () => false, warn: () => {}, unreadFor: async () => false,
    maxConcurrent: 8, perHour: 60, timeoutMs: 120_000,
    ensureAwake: async (a) => a.state === 'RUNNING' ? a : store.setAgentState(a.id, 'RUNNING'),
    tell: async (_o, _a, text) => { w.told.push(text); return true; },
    forgetSessions: () => {},
    unreadNow: async () => w.unread,
    inFlight: (id) => w.rebuilding.get(id),
    rebuilds: store, // as the app gives it (routes.ts)
    withCoreFilesTurn: (id, fn) => { w.fileTurns.push(id); return fn(); },
    freshRunning: (id, notRunning) => {
      const a = store.getAgent(id);
      if (!a || a.state !== 'RUNNING' || !a.runtimeRef) throw new TurnRefused(409, notRunning(a!));
      return a as Agent & { runtimeRef: string };
    },
    askTimeoutMs: 280_000,
  }, createMemoryHistoryPort());
  w.consults = area.consults;
  w.m = area.memory;
  w.agent = (id, o = {}) => {
    store.insertAgent({
      id, ownerId: OWNER, name: `Agent ${id}`, slug: id, state: 'PROVISIONING', aiProfileId: o.vendor === 'local' ? 'local' : 'p1', hostId: 'h1',
      persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now',
    } as unknown as Agent);
    store.setAgentRuntimeRef(id, `ref-${id}`);
    store.setAgentState(id, 'RUNNING');
    if (o.state === 'STOPPED') store.setAgentState(id, 'STOPPED');
    if (o.parent) store.setAgentParent(id, o.parent);
    return store.getAgent(id)!;
  };
  return w;
}

/**
 * A world over a database file, and a second Store over the same file, as a
 * second process would open it (the lost-context offer's two-connection
 * tests; test/contextResetStore.test.ts holds the rest of it).
 */
function onFile(): { w: World; other: Store } {
  const dir = mkdtempSync(join(tmpdir(), 'hb-memory-'));
  const path = join(dir, 'store.sqlite');
  const w = world({ db: new Database(path), files: new Map() });
  w.store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  w.store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const other = new Store(new Database(path));
  other.rawDb().pragma('busy_timeout = 0');
  onTestFinished(() => {
    w.m.stop();
    for (const s of [w.store, other]) if (s.rawDb().open) s.rawDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { w, other };
}

/** A turn that waits until the test lets it answer. */
function held(): { promise: Promise<ExecResult>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<ExecResult>((r) => { release = () => r({ code: 0, stdout: 'done', stderr: '' }); });
  return { promise, release };
}

describe('the turns in an agent\'s conversation', () => {
  it('a checkpoint and an ask are refused while the agent answers a consult, and run after it', async () => {
    const w = world();
    const a = w.agent('a'); w.agent('b');
    w.store.setAgentPeers('b', ['a']);
    const turn = held();
    w.answer = () => turn.promise;
    const consult = w.consults.consult(w.store.createAgentCallToken('b', OWNER), 'a', 'hello');
    await new Promise((r) => setImmediate(r));
    const busy = { ok: false, status: 429, error: 'It is already answering something — try again when that finishes.' };
    expect(await w.m.turns.checkpoint(a)).toEqual(busy);
    expect(await w.m.turns.ask(a, 'hi', 'password', OWNER)).toEqual(busy);
    turn.release(); await consult;
    w.answer = async () => ({ code: 0, stdout: 'Hello there\n', stderr: '' });
    expect(await w.m.turns.ask(a, 'hi', 'password', OWNER)).toEqual({ ok: true, body: { reply: 'Hello there' } });
    expect(w.consults.turns.inFlight('a')).toBe(false);
  });

  it('a consult is refused while an ask runs', async () => {
    const w = world();
    const a = w.agent('a'); w.agent('b');
    w.store.setAgentPeers('b', ['a']);
    const turn = held();
    w.answer = () => turn.promise;
    const ask = w.m.turns.ask(a, 'a long question', 'password', OWNER);
    await new Promise((r) => setImmediate(r));
    expect(await w.consults.consult(w.store.createAgentCallToken('b', OWNER), 'a', 'hello')).toMatchObject({ status: 429 });
    turn.release();
    expect(await ask).toEqual({ ok: true, body: { reply: 'done' } });
  });

  it('an ask says what is wrong with what it was given, and with its turn', async () => {
    const w = world();
    const a = w.agent('a');
    expect(await w.m.turns.ask(a, '  ', 'password', OWNER)).toMatchObject({ status: 400, error: 'Say something.' });
    expect(await w.m.turns.ask(a, 'x'.repeat(8001), 'password', OWNER)).toMatchObject({ status: 413 });
    markBusy('a');
    try { expect(await w.m.turns.ask(a, 'hi', 'password', OWNER)).toMatchObject({ status: 409 }); } finally { clearBusy('a'); }
    w.answer = async () => ({ code: 0, stdout: '', stderr: '', timedOut: true });
    expect(await w.m.turns.ask(a, 'hi', 'password', OWNER)).toMatchObject({ status: 504, error: 'No answer within 280 s.' });
    w.answer = async () => ({ code: 1, stdout: '', stderr: '' });
    expect(await w.m.turns.ask(a, 'hi', 'password', OWNER)).toMatchObject({ status: 502, error: 'The turn did not complete — see: hatchabot logs a' });
  });

  it('an ask that fails or runs out of time leaves what was unread unread; one answered marks it read (HB-1014)', async () => {
    const w = world();
    const a = w.agent('a');
    w.store.setAgentSeen(OWNER, 'a', 1);
    w.answer = async () => ({ code: 0, stdout: '', stderr: '', timedOut: true });
    expect(await w.m.turns.ask(a, 'hi', 'password', OWNER)).toMatchObject({ status: 504 });
    expect(w.store.getAgentSeen(OWNER, 'a')).toBe(1);
    w.answer = async () => ({ code: 1, stdout: '', stderr: 'gateway closed' });
    expect(await w.m.turns.ask(a, 'hi', 'password', OWNER)).toMatchObject({ status: 502 });
    expect(w.store.getAgentSeen(OWNER, 'a')).toBe(1);
    w.answer = async () => ({ code: 0, stdout: 'Hello there', stderr: '' });
    const before = Date.now();
    expect(await w.m.turns.ask(a, 'hi', 'password', OWNER)).toEqual({ ok: true, body: { reply: 'Hello there' } });
    expect(w.store.getAgentSeen(OWNER, 'a')).toBeGreaterThanOrEqual(before);
  });

  it('an answered ask leaves the mark where it is when something was unread before it, or when that could not be read (HB-1337)', async () => {
    const w = world();
    const a = w.agent('a');
    w.store.setAgentSeen(OWNER, 'a', 1);
    w.answer = async () => ({ code: 0, stdout: 'Hello there', stderr: '' });
    // Was: the mark moved to now, over Telegram chats and task output the owner never opened.
    for (const unread of [true, undefined]) {
      w.unread = unread;
      expect(await w.m.turns.ask(a, 'hi', 'password', OWNER)).toMatchObject({ ok: true });
      expect(w.store.getAgentSeen(OWNER, 'a')).toBe(1);
    }
    // Judged before the turn: what the turn itself adds does not count.
    w.unread = false;
    w.answer = async () => { w.unread = true; return { code: 0, stdout: 'Hello', stderr: '' }; };
    expect(await w.m.turns.ask(a, 'hi', 'password', OWNER)).toMatchObject({ ok: true });
    expect(w.store.getAgentSeen(OWNER, 'a')).toBeGreaterThan(1);
  });

  it('a checkpoint says when it saved, when nothing could be saved, and when nothing was new', async () => {
    const w = world();
    const a = w.agent('a');
    w.answer = async () => ({ code: 1, stdout: '', stderr: 'out of credits' });
    const failed = await w.m.turns.checkpoint(a);
    expect(failed.ok && failed.body).toMatchObject({ ok: false, saved: false });
    w.answer = async () => ({ code: 0, stdout: 'DONE', stderr: '' });
    const same = await w.m.turns.checkpoint(a);
    expect(same).toEqual({ ok: true, body: { ok: true, saved: false, nothingNew: true, note: 'It found nothing new to save — its memory files are unchanged.' } });
    w.answer = async () => { w.memoryPrint = 'b'.repeat(64); return { code: 0, stdout: 'DONE', stderr: '' }; };
    expect(await w.m.turns.checkpoint(a)).toEqual({ ok: true, body: { ok: true, saved: true } });
    expect(w.consults.turns.inFlight('a')).toBe(false);
  });

  it('wakes a sleeping agent to be asked, and leaves any other as it is', async () => {
    const w = world();
    const a = w.agent('a', { state: 'STOPPED' });
    await w.m.turns.wakeToAsk(a);
    expect(w.store.getAgent('a')!.state).toBe('STOPPED'); // stopped by hand: not asleep
    w.store.setHibernated('a', new Date().toISOString(), 7);
    await w.m.turns.wakeToAsk(w.store.getAgent('a'));
    expect(w.store.getAgent('a')!.state).toBe('RUNNING');
    await w.m.turns.wakeToAsk(undefined);
  });
});

describe('Recover context', () => {
  it('is started once per agent, and its slot freed after fifteen minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = world();
    const a = w.agent('a');
    const r = await w.m.history.recover(a, false);
    expect(r).toEqual({ ok: true, body: { started: true, conversations: 2, messages: 12, file: expect.stringMatching(/^recovered\/chat-history-/) } });
    expect(w.m.history.recovering('a')).toBe(true);
    expect(await w.m.history.recover(a, false)).toEqual({ ok: false, status: 409, error: 'A recovery is already running for this agent — it will confirm in its chat when done.' });
    vi.advanceTimersByTime(15 * 60_000);
    expect(w.m.history.recovering('a')).toBe(false);
    w.m.stop();
  });

  it('an earlier recovery that found nothing never frees the slot of the one after it (HB-0886)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = world();
    const a = w.agent('a');
    w.staged = { conversations: 0, messages: 0 };
    expect(await w.m.history.recover(a, true)).toMatchObject({ ok: true, body: { started: false } });
    expect(vi.getTimerCount()).toBe(0); // its timer went with its slot
    vi.advanceTimersByTime(14 * 60_000);
    w.staged = { conversations: 1, messages: 10 };
    expect(await w.m.history.recover(a, true)).toMatchObject({ ok: true, body: { started: true } });
    vi.advanceTimersByTime(60_000); // when the first one's fifteen minutes were up
    expect(w.m.history.recovering('a')).toBe(true);
    expect(await w.m.history.recover(a, true)).toMatchObject({ status: 409 });
    expect(w.shells.filter((s) => s === 'recovery turn')).toHaveLength(1);
    vi.advanceTimersByTime(14 * 60_000); // the second one's own fifteen minutes
    expect(w.m.history.recovering('a')).toBe(false);
    w.m.stop();
  });

  it('is not started while an ask, a checkpoint or a consult is answering (HB-0887)', async () => {
    const w = world();
    const a = w.agent('a');
    const answering = vi.spyOn(w.m.history, 'answering').mockReturnValueOnce(true);
    expect(w.consults.turns.take('a')).toBeUndefined();
    expect(answering).toHaveBeenCalledWith('a');
    const ask = w.consults.turns.take('a'); // an ask, say
    expect(ask).toBeTypeOf('function');
    expect(await w.m.history.recover(a, true)).toEqual({ ok: false, status: 429, error: 'It is already answering something — try again when that finishes.' });
    expect(w.shells).not.toContain('stage');
    expect(w.m.history.recovering('a')).toBe(false); // no slot left taken
    ask!();
    expect(await w.m.history.recover(a, true)).toMatchObject({ ok: true, body: { started: true } });
    w.m.stop();
  });

  it('holds its slot, and the agent\'s turn, while its process runs, and frees both at the first look after it ended (HB-0887)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = world();
    const a = w.agent('a');
    w.launched = 'hatchabot-recovery 4242 98765\n';
    expect(await w.m.history.recover(a, true)).toEqual({ ok: true, body: { started: true, conversations: 2, messages: 12, file: expect.any(String) } });
    expect(w.m.history.recovering('a')).toBe(true);
    // An ask, a checkpoint or a consult would go into the same conversation: they wait.
    expect(w.consults.turns.take('a')).toBeUndefined();
    expect(w.consults.turns.inFlight('a')).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(w.shells.filter((s) => s === 'look at the turn')).toHaveLength(1);
    expect(w.m.history.recovering('a')).toBe(true); // still running
    w.turnLook = { code: 1, stdout: '', stderr: 'no such container' };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(w.m.history.recovering('a')).toBe(true); // not known: the ceiling stands
    w.turnLook = { code: 0, stdout: 'gone\n', stderr: '' };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(w.m.history.recovering('a')).toBe(false); // ninety seconds in, not fifteen minutes
    expect(w.m.history.answering('a')).toBe(false);
    const turn = w.consults.turns.take('a');
    expect(turn).toBeTypeOf('function');
    turn!();
    expect(vi.getTimerCount()).toBe(0); // its ceiling and its looks went with it
    expect(await w.m.history.recover(a, true)).toMatchObject({ ok: true, body: { started: true } });
    w.m.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds the agent\'s turn while its history is staged, before its launch (HB-0887)', async () => {
    const w = world();
    const a = w.agent('a');
    let staged!: () => void;
    w.staging = new Promise<void>((r) => { staged = r; });
    const recovery = w.m.history.recover(a, true);
    await vi.waitFor(() => expect(w.shells).toContain('stage'));
    const busy = { ok: false, status: 429, error: 'It is already answering something — try again when that finishes.' };
    expect(await w.m.turns.ask(a, 'hi', 'password', OWNER)).toEqual(busy);
    expect(w.turns).toEqual([]); // the ask never reached the conversation
    staged();
    expect(await recovery).toMatchObject({ ok: true, body: { started: true } });
    // Its launch failing gives the turn back.
    w.m.stop();
    const v = world();
    const b = v.agent('b');
    v.staged = { conversations: 0, messages: 0 };
    await v.m.history.recover(b, true);
    expect(v.consults.turns.inFlight('b')).toBe(false);
    v.m.stop();
  });

  it('settles the reserved recovery when its rebuild finishes during stop', async () => {
    vi.useFakeTimers();
    try {
      const w = world();
      w.agent('a');
      let rebuilt!: () => void;
      const done = new Promise<void>((resolve) => { rebuilt = resolve; });
      w.m.history.afterRebuild('a', done);
      w.store.setAgentApplied('a', 'p1', 'claude-opus-4-8');
      w.m.stop();
      rebuilt();
      await done;
      await vi.advanceTimersByTimeAsync(0);
      expect(w.m.history.recovering('a')).toBe(false);
      expect(w.shells).not.toContain('stage');
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('after a switch\'s rebuild, its recovery is not launched beside an ask that came meanwhile (HB-0887)', async () => {
    const w = world();
    w.agent('a');
    let rebuilt!: () => void;
    w.rebuilding.set('a', new Promise<void>((r) => { rebuilt = r; }));
    w.m.history.afterRebuild('a');
    w.store.setAgentApplied('a', 'p1', 'claude-opus-4-8');
    const ask = w.consults.turns.take('a'); // an ask to the rebuilt agent
    expect(ask).toBeTypeOf('function');
    rebuilt();
    await vi.waitFor(() => expect(w.m.history.recovering('a')).toBe(false));
    expect(w.shells).not.toContain('stage');
    expect(w.shells).not.toContain('recovery turn');
    ask!();
    w.m.stop();
  });

  it('a recovery after a switch not run beside an ask leaves Recover context offered, with what it would have restored (HB-1176)', async () => {
    const stats = (o: object) => ({ code: 0, stdout: JSON.stringify({ lastReset: null, lostMessages: 0, liveMessages: 0, liveStarted: null, conversations: 1, ...o }), stderr: '' });
    const skipped = async (w: World, id: string, before?: () => void) => {
      w.agent(id);
      before?.();
      let rebuilt!: () => void;
      w.rebuilding.set(id, new Promise<void>((r) => { rebuilt = r; }));
      const asked = Date.now();
      w.m.history.afterRebuild(id);
      w.store.setAgentApplied(id, 'p1', 'claude-opus-4-8');
      const ask = w.consults.turns.take(id); // an ask to the rebuilt agent
      expect(ask).toBeTypeOf('function');
      rebuilt();
      await vi.waitFor(() => expect(w.m.history.recovering(id)).toBe(false));
      await vi.waitFor(() => expect(w.shells).toContain('stats'));
      await new Promise((r) => setImmediate(r));
      ask!();
      expect(w.shells).not.toContain('recovery turn');
      return asked;
    };
    // The ask has not ended the conversation yet: what is current now is what it ends.
    const w = world();
    w.stats = stats({ lostMessages: 3, liveMessages: 14 });
    const asked = await skipped(w, 'a');
    const offer = w.store.getContextReset('a');
    expect(offer).toMatchObject({ lostMessages: 17 });
    expect(Date.parse(offer!.resetAt)).toBeGreaterThanOrEqual(asked);
    expect(w.traced).toContain('a context.recover_offered_after_switch');
    expect(w.traced).not.toContain('a context.reset_after_rebuild');
    // It has: the conversation ended since the switch, as the rebuild's own look would offer it.
    const v = world();
    const endedAt = new Date(Date.now() + 1000).toISOString();
    v.stats = stats({ lastReset: endedAt, lostMessages: 20, liveMessages: 1 });
    await skipped(v, 'b');
    expect(v.store.getContextReset('b')).toMatchObject({ resetAt: endedAt, lostMessages: 20 });
    expect(v.traced).toContain('b context.reset_after_rebuild');
    // A container that does not answer, or nothing to restore: nothing offered.
    const u = world();
    u.stats = { code: 1, stdout: '', stderr: 'made-up failure' };
    await skipped(u, 'c');
    expect(u.store.getContextReset('c')).toBeUndefined();
    const t = world();
    await skipped(t, 'd');
    expect(t.store.getContextReset('d')).toBeUndefined();
    // Nothing current, only what an older reset ended, which the owner dismissed: not offered again.
    const s = world();
    s.stats = stats({ lastReset: '2026-09-01T10:00:00.000Z', lostMessages: 5, liveMessages: 0 });
    await skipped(s, 'e', () => { s.store.setContextReset('e', { resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 5 }); s.store.contextResets.clearContextReset('e'); });
    await new Promise((done) => setImmediate(done));
    expect(s.store.getContextReset('e')).toBeUndefined();
    // An offer the owner dismisses while the context is read stays dismissed.
    const r = world();
    let read!: () => void;
    r.statsWait = new Promise<void>((done) => { read = done; });
    r.stats = stats({ lastReset: '2026-09-01T10:00:00.000Z', lostMessages: 5, liveMessages: 9 });
    await skipped(r, 'f', () => r.store.setContextReset('f', { resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 5 }));
    r.store.contextResets.clearContextReset('f'); // while the context is read
    read();
    for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
    expect(r.store.getContextReset('f')).toBeUndefined();
    expect(r.traced.filter((e) => e.startsWith('f context.'))).toEqual([]);
    for (const x of [w, v, u, t, s, r]) x.m.stop();
  });

  it("an offer the owner dismisses on another connection while the context is read after a switch's rebuild stays dismissed; with none dismissed, the offer is made (HB-1176)", async () => {
    const { w, other } = onFile();
    let read!: () => void;
    w.statsWait = new Promise<void>((done) => { read = done; });
    w.stats = { code: 0, stdout: JSON.stringify({ lastReset: '2026-09-01T10:00:00.000Z', lostMessages: 5, liveMessages: 9, liveStarted: null, conversations: 2 }), stderr: '' };
    w.agent('a');
    w.agent('b');
    // Only one of the two has an offer to dismiss.
    w.store.setContextReset('a', { resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 5 });
    const asks: Array<() => void> = [];
    for (const id of ['a', 'b']) {
      let rebuilt!: () => void;
      w.rebuilding.set(id, new Promise<void>((r) => { rebuilt = r; }));
      w.m.history.afterRebuild(id);
      w.store.setAgentApplied(id, 'p1', 'claude-opus-4-8');
      asks.push(w.consults.turns.take(id)!); // an ask to the rebuilt agent
      rebuilt();
    }
    await vi.waitFor(() => expect(w.shells.filter((s) => s === 'stats')).toHaveLength(2));
    // The owner's Dismiss, in the other process, while both contexts are read.
    other.contextResets.clearContextReset('a');
    read();
    for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
    expect(other.getContextReset('a')).toBeUndefined();
    expect(w.traced.filter((e) => e.startsWith('a context.'))).toEqual([]);
    // What the switch would have restored (the ended conversation and the current one) is offered for the other.
    expect(other.getContextReset('b')).toMatchObject({ lostMessages: 14 });
    expect(w.traced).toContain('b context.recover_offered_after_switch');
    for (const ask of asks) ask();
  });

  it("Recover context takes the offer another connection recorded: once its history is staged, the offer is no longer made, and no other agent's goes", async () => {
    const { w, other } = onFile();
    const a = w.agent('a');
    w.agent('b');
    other.setContextReset('a', { resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 5 });
    other.setContextReset('b', { resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 7 });
    // A staging that finds nothing left to restore: the offer is taken all the same.
    w.staged = { conversations: 0, messages: 0 };
    expect(await w.m.history.recover(a, false)).toMatchObject({ ok: true, body: { started: false } });
    expect(other.getContextReset('a')).toBeUndefined();
    expect(other.getContextReset('b')).toMatchObject({ resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 7 });
  });

  it("after a switch's rebuild, the offer's look again and its write run with nothing awaited between: a Dismiss from another connection queued at the look comes after the write and holds", async () => {
    const { w, other } = onFile();
    w.stats = { code: 0, stdout: JSON.stringify({ lastReset: '2026-09-01T10:00:00.000Z', lostMessages: 5, liveMessages: 9, liveStarted: null, conversations: 2 }), stderr: '' };
    w.agent('a');
    // Its offer is showing and not dismissed, so the look again lets it reach the write.
    w.store.setContextReset('a', { resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 5 });
    const offers = w.store.contextResets;
    const get = offers.contextResetRow.bind(offers);
    const set = offers.setContextReset.bind(offers);
    let looks = 0;
    let ran = false;
    const ranAtWrite: boolean[] = [];
    // The look again (the second read of the row for 'a') queues a microtask: the owner's Dismiss, in the other process.
    offers.contextResetRow = (id) => {
      const r = get(id);
      if (id === 'a' && ++looks === 2) queueMicrotask(() => { ran = true; other.contextResets.clearContextReset('a'); });
      return r;
    };
    offers.setContextReset = (id, r) => { if (id === 'a') ranAtWrite.push(ran); set(id, r); };
    let rebuilt!: () => void;
    w.rebuilding.set('a', new Promise<void>((r) => { rebuilt = r; }));
    w.m.history.afterRebuild('a');
    w.store.setAgentApplied('a', 'p1', 'claude-opus-4-8');
    const ask = w.consults.turns.take('a')!; // an ask to the rebuilt agent
    rebuilt();
    await vi.waitFor(() => expect(ranAtWrite).toHaveLength(1));
    await vi.waitFor(() => expect(ran).toBe(true));
    // The write came before anything the look queued: nothing was awaited between them.
    expect(looks).toBe(2);
    expect(ranAtWrite).toEqual([false]);
    // So the Dismiss queued at the look came after the offer and holds; with an await between, the offer (now, so newer) is news again.
    expect(other.getContextReset('a')).toBeUndefined();
    expect(w.traced).toContain('a context.recover_offered_after_switch');
    ask();
  });

  it("an offer another connection records and the owner dismisses while the context is read after a switch's rebuild stays dismissed, though none showed before the read (HB-1757)", async () => {
    const { w, other } = onFile();
    let read!: () => void;
    w.statsWait = new Promise<void>((done) => { read = done; });
    // A conversation still current: what the switch would have restored is offered "now", newer than any reset.
    w.stats = { code: 0, stdout: JSON.stringify({ lastReset: '2026-09-01T10:00:00.000Z', lostMessages: 5, liveMessages: 9, liveStarted: null, conversations: 2 }), stderr: '' };
    w.agent('a');
    let rebuilt!: () => void;
    w.rebuilding.set('a', new Promise<void>((r) => { rebuilt = r; }));
    w.m.history.afterRebuild('a');
    w.store.setAgentApplied('a', 'p1', 'claude-opus-4-8');
    const ask = w.consults.turns.take('a')!; // an ask to the rebuilt agent
    // The look before the read and the look again after it, each a read of the row (review 1: the assertions wait for the second).
    const offers = w.store.contextResets;
    const get = offers.contextResetRow.bind(offers);
    let looks = 0;
    offers.contextResetRow = (id) => { if (id === 'a') looks++; return get(id); };
    rebuilt();
    await vi.waitFor(() => expect(w.shells).toContain('stats'));
    // No offer showed before the read. While it runs, the other process's rebuild look records one, and the owner dismisses it there.
    expect(looks).toBe(1);
    expect(w.store.getContextReset('a')).toBeUndefined();
    other.setContextReset('a', { resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 5 });
    other.contextResets.clearContextReset('a', '2026-09-01T10:00:00.000Z');
    read();
    // The look again ran, and the write it would have let through comes with nothing awaited after it.
    await vi.waitFor(() => expect(looks).toBe(2));
    // Was: offered again "now", over the owner's dismissal.
    expect(other.getContextReset('a')).toBeUndefined();
    expect(w.traced.filter((e) => e.startsWith('a context.'))).toEqual([]);
    ask();
  });

  it("an offer whose row is forgotten while the context is read after a switch's rebuild (its agent deleted) is not written back (HB-1757, review 1)", async () => {
    const { w, other } = onFile();
    let read!: () => void;
    w.statsWait = new Promise<void>((done) => { read = done; });
    w.stats = { code: 0, stdout: JSON.stringify({ lastReset: '2026-09-01T10:00:00.000Z', lostMessages: 5, liveMessages: 9, liveStarted: null, conversations: 2 }), stderr: '' };
    w.agent('a');
    // Its offer is showing before the read.
    w.store.setContextReset('a', { resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 5 });
    const offers = w.store.contextResets;
    const get = offers.contextResetRow.bind(offers);
    let looks = 0;
    offers.contextResetRow = (id) => { if (id === 'a') looks++; return get(id); };
    let rebuilt!: () => void;
    w.rebuilding.set('a', new Promise<void>((r) => { rebuilt = r; }));
    w.m.history.afterRebuild('a');
    w.store.setAgentApplied('a', 'p1', 'claude-opus-4-8');
    const ask = w.consults.turns.take('a')!; // an ask to the rebuilt agent
    rebuilt();
    await vi.waitFor(() => expect(w.shells).toContain('stats'));
    expect(looks).toBe(1);
    // The agent's delete, in the other process, forgets its row while the context is read.
    expect(other.contextResets.forgetContextReset('a')).toBe(1);
    read();
    await vi.waitFor(() => expect(looks).toBe(2));
    // Was: a new offer row for the deleted agent, which nothing clears.
    expect(other.contextResets.contextResetRow('a')).toBeUndefined();
    expect(w.traced.filter((e) => e.startsWith('a context.'))).toEqual([]);
    ask();
  });

  it("Recover context takes the offer the page showed: a newer reset another connection records while it stages stays offered, and so it does with none given (HB-1757)", async () => {
    const { w, other } = onFile();
    const a = w.agent('a');
    const b = w.agent('b');
    const OLD = '2026-09-01T10:00:00.000Z', NEWER = '2026-09-21T18:00:00.000Z';
    for (const [agent, shown] of [[a, OLD], [b, undefined]] as const) {
      other.setContextReset(agent.id, { resetAt: OLD, lostMessages: 5 });
      let staged!: () => void;
      w.staging = new Promise<void>((done) => { staged = done; });
      const recovering = w.m.history.recover(agent, false, shown);
      await vi.waitFor(() => expect(w.shells.filter((s) => s === 'stage')).toHaveLength(agent === a ? 1 : 2));
      // The agent loses its context again while its history is staged: the other process records it.
      other.setContextReset(agent.id, { resetAt: NEWER, lostMessages: 42 });
      staged();
      expect(await recovering).toMatchObject({ ok: true, body: { started: true } });
      // Was: taken with the one shown, never seen.
      expect(other.getContextReset(agent.id)).toMatchObject({ resetAt: NEWER, lostMessages: 42 });
      w.staging = undefined;
    }
  });

  it("Recover context that starts takes the offer another connection recorded, and no other agent's", async () => {
    const { w, other } = onFile();
    const a = w.agent('a');
    w.agent('b');
    other.setContextReset('a', { resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 5 });
    other.setContextReset('b', { resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 7 });
    // The world's staging: two conversations, twelve messages; the recovery turn is launched.
    expect(await w.m.history.recover(a, false)).toMatchObject({ ok: true, body: { started: true, conversations: 2, messages: 12 } });
    expect(w.shells).toContain('recovery turn');
    expect(other.getContextReset('a')).toBeUndefined();
    expect(other.getContextReset('b')).toMatchObject({ resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 7 });
  });

  it('a Recover context whose staging fails keeps the offer, so the owner can try again', async () => {
    const { w, other } = onFile();
    const a = w.agent('a');
    other.setContextReset('a', { resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 5 });
    const failing = Promise.reject(new Error('render failed'));
    failing.catch(() => {});
    w.staging = failing;
    expect(await w.m.history.recover(a, false)).toEqual({ ok: false, status: 502, error: "Couldn't recover the history: render failed" });
    expect(w.m.history.recovering('a')).toBe(false);
    expect(other.getContextReset('a')).toMatchObject({ resetAt: '2026-09-01T10:00:00.000Z', lostMessages: 5 });
  });

  it("after a switch's rebuild, a look that throws (its machine no longer known) frees the slot it reserved", async () => {
    const w = world();
    w.agent('a');
    let rebuilt!: () => void;
    w.rebuilding.set('a', new Promise<void>((r) => { rebuilt = r; }));
    w.m.history.afterRebuild('a');
    expect(w.m.history.recovering('a')).toBe(true);
    w.store.setAgentApplied('a', 'p1', 'claude-opus-4-8');
    // A stand-in for any throw on the way (providerFor for a machine that was removed throws so).
    const turns = w.consults.turns as { inFlight: (id: string) => boolean };
    const inFlight = turns.inFlight;
    turns.inFlight = () => { throw new Error('No such host: h1'); };
    try {
      rebuilt();
      // Was: swallowed, the slot held until a restart, and Recover context refused ("already recovering").
      await vi.waitFor(() => expect(w.m.history.recovering('a')).toBe(false));
    } finally { turns.inFlight = inFlight; }
    w.m.stop();
  });

  it('a reservation with no rebuild to wait for leaves a recovery that holds the slot alone (HB-0887)', async () => {
    const w = world();
    const a = w.agent('a');
    w.launched = 'hatchabot-recovery 4242 98765\n';
    expect(await w.m.history.recover(a, true)).toMatchObject({ ok: true, body: { started: true } });
    w.m.history.afterRebuild('a'); // no rebuild in flight
    expect(w.m.history.recovering('a')).toBe(true);
    expect(w.m.history.answering('a')).toBe(true);
    expect(await w.m.history.recover(a, true)).toMatchObject({ status: 409 });
    w.turnLook = { code: 0, stdout: 'gone\n', stderr: '' };
    await w.m.history.settle('a'); // and its own look still frees it
    expect(w.m.history.recovering('a')).toBe(false);
    w.m.stop();
  });

  it('frees its slot at the next look when its container stopped or was replaced (HB-0887)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = world();
    const a = w.agent('a');
    w.launched = 'hatchabot-recovery 4242 98765\n';
    await w.m.history.recover(a, true);
    w.store.setAgentState('a', 'STOPPED');
    await w.m.history.settle('a');
    expect(w.m.history.recovering('a')).toBe(false);
    expect(w.shells).not.toContain('look at the turn'); // nothing to ask a stopped container
    w.m.stop();
  });

  it('a slot reserved for after a switch\'s rebuild does not take the agent\'s turn until its recovery starts (HB-0887)', async () => {
    const w = world();
    w.agent('a');
    w.rebuilding.set('a', new Promise<void>(() => {}));
    w.m.history.afterRebuild('a');
    expect(w.m.history.recovering('a')).toBe(true);
    expect(w.consults.turns.inFlight('a')).toBe(false); // asks still reach the running container
    // And with no rebuild to wait for, the reservation is not left for ever.
    w.rebuilding.delete('b');
    w.agent('b');
    w.m.history.afterRebuild('b');
    expect(w.m.history.recovering('b')).toBe(false);
    w.m.stop();
  });

  it('frees its slot when there is nothing to recover', async () => {
    const w = world();
    const a = w.agent('a');
    w.staged = { conversations: 0, messages: 0 };
    expect(await w.m.history.recover(a, true)).toEqual({ ok: true, body: { started: false, reason: 'Nothing to recover — no chat history found.' } });
    expect(w.m.history.recovering('a')).toBe(false);
    w.m.stop();
  });

  it('is the same slot a source switch reserves for after its rebuild', async () => {
    const w = world();
    const a = w.agent('a');
    let rebuilt!: () => void;
    w.rebuilding.set('a', new Promise<void>((r) => { rebuilt = r; }));
    w.m.history.afterRebuild('a');
    expect(w.m.history.recovering('a')).toBe(true);
    expect(await w.m.history.recover(a, false)).toMatchObject({ status: 409 });
    w.store.setAgentApplied('a', 'p1', 'claude-opus-4-8'); // the rebuild put it on its source
    rebuilt();
    await vi.waitFor(() => expect(w.shells).toContain('recovery turn'));
    expect(await w.m.history.recover(a, false)).toMatchObject({ status: 409 }); // the slot is held for the turn
    w.m.stop();
  });

  it('after a rebuild with no saved operation, the recovery it launched keeps its slot', async () => {
    const w = world();
    const a = w.agent('a');
    expect(w.store.listOperations(['a'], 1)).toEqual([]);
    w.store.setAgentApplied('a', 'p1', 'claude-opus-4-8');
    w.m.history.afterRebuild('a', Promise.resolve());
    await vi.waitFor(() => expect(w.shells).toContain('recovery turn'));
    await vi.waitFor(() => expect(w.traced).toContain('a transcript.recover_after_switch'));
    await new Promise((r) => setImmediate(r));
    expect(w.m.history.recovering('a')).toBe(true);
    expect(await w.m.history.recover(a, false)).toMatchObject({ status: 409 });
    w.m.stop();
  });

  it('is not run on the old source when the switch\'s rebuild was refused (HB-0892)', async () => {
    const w = world();
    w.agent('a');
    w.store.setAgentApplied('a', 'p1', 'claude-opus-4-8');
    w.store.insertAIProfile({ id: 'p2', ownerId: OWNER, name: 'Other source', vendor: 'google', kind: 'api_key', model: 'gemini-example', secretRef: 'ai/p2', createdAt: 'now' });
    w.store.setAgentAIProfile('a', 'p2'); // switched; its rebuild is kicked
    let rebuilt!: () => void;
    w.rebuilding.set('a', new Promise<void>((r) => { rebuilt = r; }));
    w.m.history.afterRebuild('a');
    // The queue answers a refused render as done: the old container keeps running on the old source.
    rebuilt();
    await vi.waitFor(() => expect(w.m.history.recovering('a')).toBe(false));
    expect(w.shells).not.toContain('stage');
    expect(w.shells).not.toContain('recovery turn');
    expect(w.store.getAgent('a')!.appliedProfileId).toBe('p1');
    // And a rebuild that did put it on the new source runs it there.
    w.rebuilding.set('a', Promise.resolve());
    w.m.history.afterRebuild('a');
    w.store.setAgentApplied('a', 'p2', 'gemini-example');
    await vi.waitFor(() => expect(w.shells).toContain('recovery turn'));
    w.m.stop();
  });

  it('is reserved by the AI sources service when a switch asks for a recovery after its rebuild', async () => {
    const w = world();
    const a = w.agent('a');
    w.store.insertAIProfile({ id: 'p2', ownerId: OWNER, name: 'Other key', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p2', createdAt: 'now' });
    w.rebuilding.set('a', new Promise<void>(() => {}));
    const sources = createAiSources({
      store: w.store, secretOf: async (ref) => `secret-for-${ref}`, providerFor: () => new MockProvider(), agentGone: () => false,
      models: {
        sourceSwitchRuntime: async () => ({}), subscriptionRuntimeCheck: async () => ({}),
        applyModelToRuntime: async () => 'live', askToApply: () => {}, pushModelList: async () => {},
      },
      detachClassIfDrifted: () => ({ detached: false }),
      withSourceHold: createSourceHolds().withSourceHold,
      kickRebuild: () => true, oweRebuild: () => '',
      // As routes.ts hands it in: the memory service's one slot per agent.
      recoverAfterRebuild: (id) => w.m.history.afterRebuild(id),
    });
    await sources.switchAgentToSource(a, w.store.getAIProfile('p2')!, { rebuild: true, recoverAfter: true },
      { switched: 0, rebuilding: 0, atNextStart: 0, notRecovered: 0, classDetached: 0, skipped: [] }, []);
    expect(w.m.history.recovering('a')).toBe(true);
    expect(await w.m.history.recover(w.store.getAgent('a')!, false)).toMatchObject({ status: 409 });
    expect(w.shells).not.toContain('stage');
    w.m.stop();
  });

  it('frees a slot whose agent is not running after its rebuild', async () => {
    const w = world();
    w.agent('a', { state: 'STOPPED' });
    w.rebuilding.set('a', Promise.resolve());
    w.m.history.afterRebuild('a');
    await vi.waitFor(() => expect(w.m.history.recovering('a')).toBe(false));
    expect(w.shells).not.toContain('stage');
  });

  it('stop() ends the slots\' timers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = world();
    await w.m.history.recover(w.agent('a'), false);
    expect(vi.getTimerCount()).toBe(1);
    w.m.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the chat history', () => {
  it('is read, and refused while the agent is busy', async () => {
    const w = world();
    const a = w.agent('a');
    const r = await w.m.history.transcript(a);
    expect(r.ok && r.body.t).toMatchObject({ text: '# history', conversations: 1, messages: 3 });
    expect(r.ok && r.body.file).toMatch(/^a-chat-history-\d{4}-\d{2}-\d{2}\.md$/);
    markBusy('a');
    try { expect(await w.m.history.transcript(a)).toMatchObject({ status: 409, error: "Can't read the history while the agent is busy — try again in a moment." }); }
    finally { clearBusy('a'); }
  });
});

describe('the token steward', () => {
  it('sets a context cap, stored and recorded, and takes it away', async () => {
    const w = world();
    const a = w.agent('a', { state: 'STOPPED' });
    expect(await w.m.steward.setContextCap(a, 'big', META)).toMatchObject({ status: 400, error: expect.stringMatching(/^tokens: a whole number from \d+ to \d+, or null to remove the cap\.$/) });
    expect(await w.m.steward.setContextCap(a, undefined, META)).toMatchObject({ status: 400 });
    const set = await w.m.steward.setContextCap(a, 100_000, META);
    expect(set).toEqual({ ok: true, body: { tokens: 100_000, outcome: 'pending', compactsAt: 80_000, message: 'Stored; it is written into "Agent a"\'s settings when it is next running (or at its next rebuild).' } });
    expect(w.store.getContextCap('a')?.tokens).toBe(100_000);
    expect(w.store.listTokenActions({ ownerId: OWNER, limit: 5 }).map((t) => t.kind)).toEqual(['context-cap']);
    const off = await w.m.steward.setContextCap(a, null, META);
    expect(off.ok && off.body).toMatchObject({ tokens: null, message: '"Agent a"\'s cap comes off when it is next running.' });
  });

  it('a compaction a restart cut off is finished in the ledger as interrupted, and never run again by itself (HB-1087)', async () => {
    const w = world();
    const a = w.agent('a');
    w.answer = () => new Promise<never>(() => {}); // the process ends while it runs in the agent
    const started = await w.m.steward.compact(a, 'summarise', undefined, META);
    expect(started.ok && started.body).toMatchObject({ background: true, action: { outcome: 'running' } });
    // One accepted that had not been sent yet (waiting for a looping retry's next stall).
    w.store.addTokenAction({ id: 'ta_waiting', agentId: 'b', ownerId: OWNER, kind: 'compaction', at: new Date().toISOString(), by: 'owner', via: 'app', detail: { mode: 'summarise', session: 'main' }, outcome: 'running' });
    // The restart: what the process held in memory is gone with it.
    compactingNow.clear();
    const next = w.restart();
    const rows = next.store.listTokenActions({ ownerId: OWNER });
    expect(rows.find((r) => r.agentId === 'a')).toMatchObject({ outcome: 'interrupted', detail: { mode: 'summarise', reason: expect.stringMatching(/restarted while it ran; it may have finished/) } });
    expect(rows.find((r) => r.agentId === 'a')!.detail.dispatched).toBeUndefined();
    expect(rows.find((r) => r.id === 'ta_waiting')).toMatchObject({ outcome: 'interrupted', detail: { reason: 'Hatchabot restarted before it started; nothing was compacted' } });
    expect(next.turns).toEqual([]); // nothing sent again
    // A new one may start (it is not left "already running").
    next.answer = async () => ({ code: 0, stdout: JSON.stringify({ ok: true, compacted: true, kept: 200 }), stderr: '' });
    expect(await next.m.steward.compact(next.store.getAgent('a')!, 'lines', 200, META)).toMatchObject({ ok: true, body: { action: { outcome: 'ok' } } });
  });

  it('one compaction per agent at a time: one asked for while it runs is refused, and one after it starts (HB-1622)', async () => {
    const w = world();
    const a = w.agent('a');
    let answer!: (r: ExecResult) => void;
    w.answer = () => new Promise<ExecResult>((r) => { answer = r; });
    const started = await w.m.steward.compact(a, 'summarise', undefined, META);
    expect(started.ok && started.body).toMatchObject({ background: true });
    expect(compactingNow.has('a')).toBe(true);
    expect(await w.m.steward.compact(a, 'lines', 200, META)).toEqual({ ok: false, status: 409, error: 'A compaction of "Agent a" is already running.' });
    answer({ code: 0, stdout: JSON.stringify({ ok: true, compacted: true, kept: 200 }), stderr: '' });
    await vi.waitFor(() => expect(compactingNow.has('a')).toBe(false));
    w.answer = async () => ({ code: 0, stdout: JSON.stringify({ ok: true, compacted: true, kept: 200 }), stderr: '' });
    expect(await w.m.steward.compact(w.store.getAgent('a')!, 'lines', 200, META)).toMatchObject({ ok: true, body: { action: { outcome: 'ok' } } });
  });

  it('while a switch of source waits for its rebuild, the cap is judged and recorded for the source still running (HB-1170)', async () => {
    const w = world();
    // Saved onto the local source, still running the cloud one: the cap still matters until the rebuild.
    const toLocal = w.agent('a', { state: 'STOPPED', vendor: 'local' });
    w.store.setAgentApplied('a', 'p1', 'claude-opus-4-8');
    const set = await w.m.steward.setContextCap(w.store.getAgent('a')!, 100_000, META);
    expect(set.ok).toBe(true);
    expect(w.store.getContextCap('a')?.tokens).toBe(100_000);
    expect(w.store.listTokenActions({ ownerId: OWNER, limit: 5 })[0]!.detail).toMatchObject({ model: 'anthropic/claude-opus-4-8' });
    expect(toLocal.aiProfileId).toBe('local');
    // Saved onto the cloud source, still running the local one: no cap until it runs the cloud one.
    w.agent('b', { state: 'STOPPED' });
    w.store.setAgentApplied('b', 'local', 'small');
    expect(await w.m.steward.setContextCap(w.store.getAgent('b')!, 100_000, META)).toEqual({
      ok: false, status: 400,
      error: 'It runs a local model until its rebuild onto its new source, and a local model costs nothing per token: set a cap after the rebuild.',
    });
    expect(w.store.getContextCap('b')).toBeUndefined();
  });

  it('while a switch of source waits for its rebuild and the source it still runs was deleted, the cap is judged by what its container runs (HB-1344)', async () => {
    const w = world();
    // Saved onto the local source, still running the cloud one, and the cloud one deleted since.
    w.agent('a', { state: 'STOPPED', vendor: 'local' });
    w.store.setAgentApplied('a', 'p1', 'claude-opus-4-8');
    w.store.deleteAIProfile('p1');
    const set = await w.m.steward.setContextCap(w.store.getAgent('a')!, 100_000, META);
    expect(set.ok).toBe(true);
    // Was: taken with no model named.
    expect(w.store.listTokenActions({ ownerId: OWNER, limit: 5 })[0]!.detail).toMatchObject({ model: 'anthropic/claude-opus-4-8' });
    // Its token health row says the same (was: no model, and billed as nothing ran).
    expect(buildTokenHealth(w.store, OWNER).rows.find((r) => r.id === 'a')).toMatchObject({ model: 'claude-opus-4-8', billing: 'api' });
    // Nothing kept of it (deleted before Hatchabot kept a record of deleted sources): refused until its rebuild.
    (w.store as unknown as { db: Database.Database }).db.prepare(`DELETE FROM ai_profile_tombstones`).run();
    expect(await w.m.steward.setContextCap(w.store.getAgent('a')!, 120_000, META)).toEqual({
      ok: false, status: 409, error: "Hatchabot can't tell which model its container runs (the AI source it was built with is gone): set a cap after its next rebuild.",
    });
    expect(w.store.getContextCap('a')?.tokens).toBe(100_000);
    // Taking the cap off is still taken.
    expect((await w.m.steward.setContextCap(w.store.getAgent('a')!, null, META)).ok).toBe(true);
  });

  it('a switch from one local model to another waiting for its rebuild needs no cap either, and says so (HB-1170)', async () => {
    const w = world();
    w.store.insertAIProfile({ id: 'local2', ownerId: OWNER, name: 'Second box', vendor: 'local', kind: 'api_key', model: 'other', secretRef: 'ai/local2', createdAt: 'now' } as never);
    w.agent('a', { state: 'STOPPED', vendor: 'local' });
    w.store.setAgentApplied('a', 'local', 'small');
    expect(w.store.setAgentAIProfile('a', 'local2')).toBe('ok');
    expect(await w.m.steward.setContextCap(w.store.getAgent('a')!, 100_000, META)).toEqual({ ok: false, status: 400, error: 'A local model costs nothing per token: no cap is needed.' });
  });

  it('needs no cap for a local model', async () => {
    const w = world();
    const a = w.agent('a', { vendor: 'local' });
    expect(await w.m.steward.setContextCap(a, 100_000, META)).toEqual({ ok: false, status: 400, error: 'A local model costs nothing per token: no cap is needed.' });
  });

  it('compacts only an agent that is not busy, and says why not', async () => {
    const w = world();
    const a = w.agent('a');
    markBusy('a');
    try { expect(await w.m.steward.compact(a, 'lines', 100, META)).toEqual({ ok: false, status: 409, error: 'It is busy (rebuilding or moving) — try again shortly.' }); }
    finally { clearBusy('a'); }
    const stopped = w.agent('s', { state: 'STOPPED' });
    expect(await w.m.steward.compact(stopped, 'lines', 100, META)).toEqual({ ok: false, status: 409, error: '"Agent s" is not running. Wake it first: compaction needs its gateway.' });
  });
});

describe('a child\'s distillation and its merge', () => {
  const AGENTS = '/home/node/.openclaw/agents/m/agent/AGENTS.md';

  it('is refused with no master, with three waiting, and while its turn is taken', async () => {
    const w = world();
    const orphan = w.agent('o');
    const none = { ok: false, status: 400, error: 'This agent has no master to propose to.' };
    expect(w.m.proposals.cannotDistill(orphan)).toEqual(none);
    // A master whose record is gone, and one that was deleted, are no master either.
    expect(w.m.proposals.cannotDistill(w.agent('c1', { parent: 'nowhere' }))).toEqual(none);
    w.agent('old');
    const left = w.agent('c2', { parent: 'old' });
    w.store.setAgentState('old', 'DELETING');
    w.store.setAgentState('old', 'DELETED');
    expect(w.m.proposals.cannotDistill(left)).toEqual(none);
    w.agent('m');
    const c = w.agent('c', { parent: 'm' });
    expect(w.m.proposals.cannotDistill(c)).toBeUndefined();
    for (const n of [1, 2, 3]) w.store.insertProposal({ id: `p${n}`, masterAgentId: 'm', childAgentId: 'c', childName: 'Agent c', text: 'x' });
    expect(w.m.proposals.cannotDistill(c)).toMatchObject({ status: 409 });
    const turn = w.consults.turns.take('c');
    expect(turn).toBeTypeOf('function');
    expect(await w.m.proposals.distill(c, '')).toMatchObject({ status: 429 });
    turn!();
  });

  it('a master deleted, or a child taken off it, while the child writes gets no proposal, and says so (HB-1015)', async () => {
    const lesson = '## Check the boiler\nAsk for the meter reading before booking a visit.';
    for (const meanwhile of [
      (w: World) => { w.store.setAgentState('m', 'DELETING'); w.store.scrubAgentResidue('m'); w.store.setAgentState('m', 'DELETED'); },
      (w: World) => { w.store.setAgentState('m', 'DELETING'); },
      (w: World) => { w.store.setAgentParent('c', null); },
    ]) {
      const w = world();
      w.agent('m');
      const c = w.agent('c', { parent: 'm' });
      let answer!: (r: ExecResult) => void;
      w.answer = () => new Promise<ExecResult>((r) => { answer = r; });
      const distilling = w.m.proposals.distill(c, '');
      await vi.waitFor(() => expect(w.turns).toEqual(['c']));
      meanwhile(w);
      answer({ code: 0, stdout: lesson, stderr: '' });
      expect(await distilling).toEqual({ ok: false, status: 409, error: 'Its master was deleted, or it was taken off it, while it wrote this: nothing was proposed.' });
      expect(w.store.listProposals('m')).toEqual([]);
      // Its turn is free again.
      const free = w.consults.turns.take('c');
      expect(free).toBeTypeOf('function');
      free!();
    }
  });

  const TOO_MANY = 'This agent already has 3 proposals waiting on its master — they need review (or dismissal) first.';
  const DISTILLED = '## Water before noon\nA garden watered in the evening keeps its leaves wet all night.';
  const lessonOf = (store: Store, id: string) => store.insertProposal({ id, masterAgentId: 'm', childAgentId: 'c', childName: 'Agent c', text: 'A lesson worth keeping.' });
  const fromChild = (store: Store) => store.listProposals('m').filter((p) => p.childAgentId === 'c').map((p) => p.id).sort();

  it("counts the child's waiting proposals again at its insert: a merge that fails during the child's turn and puts its proposal back leaves three waiting, and no fourth is parked (HB-1719)", async () => {
    const w = world();
    w.agent('m');
    const c = w.agent('c', { parent: 'm' });
    for (const id of ['p1', 'p2', 'p3']) lessonOf(w.store, id);
    // A merge of the third has claimed it: two wait, so the route's first look lets the distillation in.
    expect(w.store.resolveProposal('m', 'p3', 'merging')).toBe(true);
    expect(w.m.proposals.cannotDistill(c)).toBeUndefined();
    // During the child's turn that merge fails, and its claim goes back to waiting (in this one process).
    w.answer = async () => { w.store.memoryProposals.reopenProposal('m', 'p3'); return { code: 0, stdout: DISTILLED, stderr: '' }; };
    // Was: parked as a fourth.
    expect(await w.m.proposals.distill(c, '')).toEqual({ ok: false, status: 409, error: TOO_MANY });
    expect(fromChild(w.store)).toEqual(['p1', 'p2', 'p3']);
  });

  it("sees a proposal another connection parks during the child's turn: the third counts, and no fourth is parked (HB-1719)", async () => {
    const { w, other } = onFile();
    w.agent('m');
    const c = w.agent('c', { parent: 'm' });
    for (const id of ['p1', 'p2']) lessonOf(w.store, id);
    expect(w.m.proposals.cannotDistill(c)).toBeUndefined();
    w.answer = async () => { lessonOf(other, 'theirs'); return { code: 0, stdout: DISTILLED, stderr: '' }; };
    expect(await w.m.proposals.distill(c, '')).toEqual({ ok: false, status: 409, error: TOO_MANY });
    expect(fromChild(other)).toEqual(['p1', 'p2', 'theirs']);
  });

  /** Run `write` on the other connection as `w`'s next transaction begins, once the child's turn has answered (review 1 of HB-1719). */
  const atTransaction = (w: World, write: () => void) => {
    const transact = w.store.transact.bind(w.store);
    let armed = false, ran = 0;
    const hook = vi.spyOn(w.store, 'transact').mockImplementation(((fn: () => unknown, mode?: 'deferred' | 'immediate') => {
      if (armed && !ran++) write();
      return transact(fn, mode);
    }) as Store['transact']);
    onTestFinished(() => hook.mockRestore());
    w.answer = async () => { armed = true; return { code: 0, stdout: DISTILLED, stderr: '' }; };
    return () => ran;
  };

  it("counts the child's waiting proposals inside its transaction: a third another connection parks as it begins counts, and no fourth is parked (HB-1719, review 1)", async () => {
    const { w, other } = onFile();
    w.agent('m');
    const c = w.agent('c', { parent: 'm' });
    for (const id of ['p1', 'p2']) lessonOf(w.store, id);
    expect(w.m.proposals.cannotDistill(c)).toBeUndefined();
    const ran = atTransaction(w, () => lessonOf(other, 'theirs'));
    expect(await w.m.proposals.distill(c, '')).toEqual({ ok: false, status: 409, error: TOO_MANY });
    expect(ran()).toBe(1);
    expect(fromChild(other)).toEqual(['p1', 'p2', 'theirs']);
  });

  it("looks at its master inside its transaction: a master another connection marks for deletion as it begins gets no proposal (HB-1719, review 1)", async () => {
    const { w, other } = onFile();
    w.agent('m');
    const c = w.agent('c', { parent: 'm' });
    lessonOf(w.store, 'p1');
    const ran = atTransaction(w, () => other.setAgentState('m', 'DELETING'));
    expect(await w.m.proposals.distill(c, '')).toEqual({ ok: false, status: 409, error: 'Its master was deleted, or it was taken off it, while it wrote this: nothing was proposed.' });
    expect(ran()).toBe(1);
    expect(fromChild(other)).toEqual(['p1']);
  });

  it("holds the writer lock from its count and its look at the master to its insert: another connection cannot park a proposal between them (HB-1719)", async () => {
    const { w, other } = onFile();
    w.agent('m');
    const c = w.agent('c', { parent: 'm' });
    lessonOf(w.store, 'p1');
    w.answer = async () => ({ code: 0, stdout: DISTILLED, stderr: '' });
    // The other process's distillation of the same child, at the moment the insert is about to run.
    const db = w.store.rawDb();
    const prepare = db.prepare.bind(db);
    let refused: unknown, ran = 0;
    const hook = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.includes('INTO agent_proposals') && !ran) {
        const run = statement.run.bind(statement);
        vi.spyOn(statement, 'run').mockImplementationOnce((...args) => {
          ran++;
          try { lessonOf(other, 'theirs'); } catch (err) { refused = err; }
          return run(...args);
        });
      }
      return statement;
    });
    onTestFinished(() => hook.mockRestore());
    expect(await w.m.proposals.distill(c, '')).toEqual({ ok: true, body: { id: expect.any(String), text: DISTILLED } });
    expect(ran).toBe(1);
    expect(String(refused)).toMatch(/database is locked/);
    expect(fromChild(other)).toHaveLength(2);
  });

  it('parks the child\'s text on the master, and the merge appends it once in the master\'s files turn', async () => {
    const w = world();
    w.agent('m');
    const c = w.agent('c', { parent: 'm' });
    w.files.set(AGENTS, '# Playbook\n');
    const lesson = '## Check the boiler\nAsk for the meter reading before booking a visit.';
    w.answer = async () => ({ code: 0, stdout: lesson, stderr: '' });
    const d = await w.m.proposals.distill(c, '  heating  ');
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(w.turns).toEqual(['c']);
    const [proposal] = w.store.listProposals('m');
    expect(proposal).toMatchObject({ id: d.body.id, childAgentId: 'c', text: lesson });
    const merged = await w.m.proposals.merge(w.store.getAgent('m')!, proposal!);
    expect(merged).toEqual({ ok: true, body: { merged: true } });
    expect(w.fileTurns).toEqual(['m']);
    expect(w.files.get(AGENTS)).toContain(`(proposal ${proposal!.id}) -->\n${lesson}`);
    expect(w.store.listProposals('m')).toEqual([]);
    // The loser of a race (or a second click) finds it claimed.
    expect(await w.m.proposals.merge(w.store.getAgent('m')!, proposal!)).toEqual({ ok: false, status: 404, error: 'No such pending proposal.' });
  });

  it("refuses to merge into a master's AGENTS.md that is a link, writing nothing through it (HB-2041)", async () => {
    const w = world();
    w.agent('m');
    const c = w.agent('c', { parent: 'm' });
    // The master's AGENTS.md leads to another file of its home: `head` reads that file's text.
    w.links.set(AGENTS, '{ "gateway": "settings of the Rivergate kitchen agent (made up)" }\n');
    const lesson = '## Check the boiler\nAsk for the meter reading before booking a visit.';
    w.answer = async () => ({ code: 0, stdout: lesson, stderr: '' });
    const d = await w.m.proposals.distill(c, 'heating');
    if (!d.ok) throw new Error(d.error);
    const [proposal] = w.store.listProposals('m');
    const merged = await w.m.proposals.merge(w.store.getAgent('m')!, proposal!);
    expect(merged).toEqual({ ok: false, status: 400, error: "The master's AGENTS.md is a link, which a merge does not write into — " +
      "upload a file named AGENTS.md into the agent's workspace from its Files tab to put one in its place, then merge again. Nothing was merged; the proposal is still waiting." });
    expect(w.shells.filter((x) => x.startsWith('write '))).toEqual([]);
    expect(w.files.has(AGENTS)).toBe(false);
    expect(w.store.listProposals('m')).toEqual([expect.objectContaining({ id: proposal!.id })]);
  });

  it('a merge a restart cut off before its write is waiting again at the next start, and merges once (HB-0888)', async () => {
    const w = world();
    w.agent('m');
    w.files.set(AGENTS, '# Playbook\n');
    w.store.insertProposal({ id: 'p1', masterAgentId: 'm', childAgentId: 'c', childName: 'Agent c', text: '## A lesson\nWrite the reading down first.' });
    const [proposal] = w.store.listProposals('m');
    // The first process claims the merge, and is gone before its files turn writes anything.
    const before = createProposals({
      store: w.store, providerFor: () => { throw new Error('never reached'); }, trace: () => () => {}, turns: w.consults.turns,
      withCoreFilesTurn: () => new Promise<never>(() => {}), freshRunning: () => { throw new Error('never reached'); }, askTimeoutMs: 1000,
    });
    void before.merge(w.store.getAgent('m')!, proposal!);
    expect(w.store.listProposals('m')).toEqual([]);
    const next = w.restart();
    expect(next.store.listProposals('m')).toEqual([proposal]);
    expect(await next.m.proposals.merge(next.store.getAgent('m')!, proposal!)).toEqual({ ok: true, body: { merged: true } });
    expect(next.files.get(AGENTS)!.split('(proposal p1) -->')).toHaveLength(2);
    expect(next.store.listProposals('m')).toEqual([]);
    // Merged for good: the start after that leaves it merged.
    expect(next.restart().store.listProposals('m')).toEqual([]);
  });

  it('a merge the shutdown cuts off is left waiting, as a release from before \'merging\' lists one (HB-1171)', async () => {
    const w = world();
    w.agent('m');
    w.files.set(AGENTS, '# Playbook\n');
    w.store.insertProposal({ id: 'p1', masterAgentId: 'm', childAgentId: 'c', childName: 'Agent c', text: 'a lesson' });
    const [proposal] = w.store.listProposals('m');
    // What a release before 2.191.0 reads: only 'pending' is listed, and nothing reopens 'merging'.
    const olderReleaseLists = () => (w.store['db'] as Database.Database).prepare(`SELECT id FROM agent_proposals WHERE master_agent_id = ? AND status = 'pending'`).all('m');
    // A merge held in its files turn when the process is told to stop.
    const running = createProposals({
      store: w.store, providerFor: () => { throw new Error('never reached'); }, trace: () => () => {}, turns: w.consults.turns,
      withCoreFilesTurn: () => new Promise<never>(() => {}), freshRunning: () => { throw new Error('never reached'); }, askTimeoutMs: 1000,
    });
    void running.merge(w.store.getAgent('m')!, proposal!);
    expect(olderReleaseLists()).toEqual([]);
    running.stop();
    expect(olderReleaseLists()).toEqual([{ id: 'p1' }]);
    // The memory service's stop (the routes' stop, at SIGTERM) does it.
    expect(w.store.resolveProposal('m', 'p1', 'merging')).toBe(true);
    w.m.stop();
    expect(olderReleaseLists()).toEqual([{ id: 'p1' }]);
    // Merged once from there.
    expect(await w.m.proposals.merge(w.store.getAgent('m')!, proposal!)).toEqual({ ok: true, body: { merged: true } });
    expect(w.files.get(AGENTS)!.split('(proposal p1) -->')).toHaveLength(2);
    w.m.stop();
    expect(olderReleaseLists()).toEqual([]);
  });

  it('a merge whose write landed before a restart is not appended again (HB-0888)', async () => {
    const w = world();
    w.agent('m');
    w.store.insertProposal({ id: 'p1', masterAgentId: 'm', childAgentId: 'c', childName: 'Agent c', text: 'a lesson' });
    const [proposal] = w.store.listProposals('m');
    w.files.set(AGENTS, '# Playbook\n\n<!-- distilled from Agent c, 2026-01-01 (proposal p1) -->\na lesson\n');
    expect(w.store.resolveProposal('m', 'p1', 'merging')).toBe(true); // claimed; the process ended after its write
    const next = w.restart();
    expect(await next.m.proposals.merge(next.store.getAgent('m')!, proposal!)).toEqual({ ok: true, body: { merged: true } });
    expect(next.files.get(AGENTS)!.split('(proposal p1) -->')).toHaveLength(2);
  });

  it('reopens the proposal when its turn refuses it', async () => {
    const w = world();
    const m = w.agent('m');
    w.store.insertProposal({ id: 'p1', masterAgentId: 'm', childAgentId: 'c', childName: 'Agent c', text: 'a lesson' });
    const [proposal] = w.store.listProposals('m');
    w.store.setAgentState('m', 'STOPPED');
    expect(await w.m.proposals.merge(m, proposal!)).toEqual({ ok: false, status: 409, error: 'Start the master to merge into its playbook.' });
    expect(w.store.listProposals('m').map((p) => p.id)).toEqual(['p1']);
  });
});
