import { afterEach, describe, expect, it, vi } from 'vitest';
import { markBusy } from '../src/orchestrator/coordination/busy.js';
import { beginOperation } from '../src/orchestrator/coordination/operations.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { quietOperations } from './helpers/quietOperations.js';

/**
 * What the routes' registry (src/api/routes.ts) decided itself before
 * HB-1619 moved it into services, pinned as the routes answer it: the words
 * of "it must be running" (`runningAgent`), and every notion of busy the idle
 * rule counts (`isBusy` in the hibernation deps: the reservation, a turn in
 * its conversation, a web chat turn, a long operation on disk). The wake
 * itself is pinned in test/hibernate.test.ts; Recover context's slot in
 * test/transcript.test.ts.
 */

const ANOTHER = 'user-other';

describe('an agent that must be running (runningAgent)', () => {
  it('is not found, or must be started, or woken, in the route\'s own words', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const crons = (agent: string, owner?: string) => w.f.inject({ method: 'GET', url: `/v1/agents/${agent}/crons`, headers: as(owner) });

    const none = await crons('no-such-agent');
    expect([none.statusCode, none.json()]).toEqual([404, { error: 'Not found' }]);
    const theirs = await crons(id, ANOTHER);
    expect([theirs.statusCode, theirs.json()]).toEqual([404, { error: 'Not found' }]);

    w.store.setAgentState(id, 'STOPPED');
    const stopped = await crons(id);
    expect([stopped.statusCode, stopped.json()]).toEqual([409, { error: 'Start the agent to manage its scheduled tasks.' }]);
    const checkpoint = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/checkpoint`, headers: as() });
    expect([checkpoint.statusCode, checkpoint.json()]).toEqual([409, { error: 'Start the agent to save its conversation to memory.' }]);

    w.store.setHibernated(id, new Date().toISOString(), 0);
    const asleep = await crons(id);
    expect([asleep.statusCode, asleep.json()]).toEqual([409, { error: 'It is asleep — wake it to manage its scheduled tasks.' }]);
    const waiting = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/crons/waiting`, headers: as() });
    expect([waiting.statusCode, waiting.json()]).toEqual([409, { error: 'It is asleep — wake it to add its waiting tasks.' }]);
  });
});

describe('every notion of busy the idle rule counts (isBusy)', () => {
  afterEach(() => { delete process.env.HATCHABOT_HIBERNATE_AFTER; });

  /** What GET …/hibernate says stops the agent sleeping now: 'busy' is the first thing it asks after its record. */
  const blocker = async (w: World, id: string): Promise<string | undefined> => {
    const res = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/hibernate`, headers: as() });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().blocker;
  };

  it('the reservation, and a long operation on disk', async () => {
    process.env.HATCHABOT_HIBERNATE_AFTER = '1h';
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    expect(await blocker(w, id)).not.toBe('busy');
    const release = markBusy(id);
    expect(await blocker(w, id)).toBe('busy');
    release();
    expect(await blocker(w, id)).not.toBe('busy');

    const op = await seedRunningAgent(w, { id: 'a2', slug: 'garden', accountId: 'gardenbot' });
    beginOperation(quietOperations(w.store), 'restore-snapshot', op, {});
    expect(await blocker(w, op)).toBe('busy');
  });

  it('a turn in its conversation (an ask) and a web chat turn, each while it answers', async () => {
    process.env.HATCHABOT_HIBERNATE_AFTER = '1h';
    const w = await makeWorld();
    const asked = await seedRunningAgent(w);
    const chatted = await seedRunningAgent(w, { id: 'a2', slug: 'garden', accountId: 'gardenbot' });
    let answerAsk!: () => void;
    const exec = w.provider.exec.bind(w.provider);
    w.provider.exec = async (ref, argv, opts) => argv[0] === 'agent'
      ? new Promise((r) => { answerAsk = () => r({ code: 0, stdout: 'done', stderr: '' }); })
      : exec(ref, argv, opts);
    let answerChat!: () => void;
    const shell = w.provider.execShell.bind(w.provider);
    const chatRef = w.store.getAgent(chatted)!.runtimeRef;
    w.provider.execShell = async (ref, script, opts) => ref === chatRef && script.includes('hatchabot-webturn')
      ? new Promise((r) => { answerChat = () => r({ code: 0, stdout: '', stderr: '' }); })
      : shell(ref, script, opts);

    const ask = w.f.inject({ method: 'POST', url: `/v1/agents/${asked}/ask`, headers: as(), payload: { text: 'hello?' } });
    await vi.waitFor(() => expect(answerAsk).toBeDefined());
    expect(await blocker(w, asked)).toBe('busy');
    expect(await blocker(w, chatted)).not.toBe('busy');

    const chat = w.f.inject({ method: 'POST', url: `/v1/agents/${chatted}/chat`, headers: as(), payload: { text: 'hello there' } });
    await vi.waitFor(() => expect(answerChat).toBeDefined());
    expect(await blocker(w, chatted)).toBe('busy');

    answerAsk();
    answerChat();
    await ask;
    await chat;
    expect(await blocker(w, asked)).not.toBe('busy');
    expect(await blocker(w, chatted)).not.toBe('busy');
  });
});
