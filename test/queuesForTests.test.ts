import { describe, expect, it } from 'vitest';
import { keyedLock, queuesForTests, rounds } from '../src/util/queues.js';

/**
 * The counts the tests' waits on locks read (test/helpers/lockTurns.ts): a
 * count that drifts would let a wait pass before what it waits for, or never.
 */
describe('queuesForTests: the turns and runs under way, for tests that wait on them (HB-1631)', () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
  };
  /** Every reaction queued so far run, the locks' own included. */
  const settled = () => new Promise((r) => setImmediate(r));
  const plus = (base: ReturnType<typeof queuesForTests>, d: { turns?: number; waiting?: number; runs?: number }) =>
    ({ turns: base.turns + (d.turns ?? 0), waiting: base.waiting + (d.waiting ?? 0), runs: base.runs + (d.runs ?? 0) });

  it('counts a keyed turn until it ends, and one behind another of its key as waiting until its turn comes', async () => {
    const base = queuesForTests();
    const lock = keyedLock();
    const first = deferred(), second = deferred();
    const a = lock.run('kitchen', () => first.promise);
    const b = lock.run('kitchen', () => second.promise);
    const c = lock.run('garden', async () => 'done');
    expect(queuesForTests()).toEqual(plus(base, { turns: 3, waiting: 1 }));
    expect(await c).toBe('done');
    await settled();
    expect(queuesForTests()).toEqual(plus(base, { turns: 2, waiting: 1 }));
    first.resolve();
    await a;
    await settled();
    expect(queuesForTests()).toEqual(plus(base, { turns: 1 }));
    second.resolve();
    await b;
    await settled();
    expect(queuesForTests()).toEqual(base);
  });

  it('a turn that fails ends all the same', async () => {
    const base = queuesForTests();
    const lock = keyedLock();
    await expect(lock.run('kitchen', async () => { throw new Error('made-up failure'); })).rejects.toThrow('made-up failure');
    await settled();
    expect(queuesForTests()).toEqual(base);
  });

  it('a waiter that gives up at its limit, or is refused by stop(), is counted no more', async () => {
    const base = queuesForTests();
    const lock = keyedLock();
    const first = deferred();
    const a = lock.run('kitchen', () => first.promise);
    const late = lock.run('kitchen', async () => 'never', 10);
    expect(queuesForTests()).toEqual(plus(base, { turns: 2, waiting: 1 }));
    await expect(late).rejects.toThrow('It waited too long for its turn.');
    await settled();
    expect(queuesForTests()).toEqual(plus(base, { turns: 1 }));
    const stopped = lock.run('kitchen', async () => 'never', 60_000);
    expect(queuesForTests()).toEqual(plus(base, { turns: 2, waiting: 1 }));
    lock.stop();
    await expect(stopped).rejects.toThrow('It waited too long for its turn.');
    await settled();
    expect(queuesForTests()).toEqual(plus(base, { turns: 1 }));
    first.resolve();
    await a;
    await settled();
    expect(queuesForTests()).toEqual(base);
  });

  it('counts a run of rounds until its last round ends, asked again meanwhile or not, and one that throws', async () => {
    const base = queuesForTests();
    const r = rounds();
    const gate = deferred();
    let n = 0;
    const run = r.run('kitchen', async () => { n++; await gate.promise; });
    expect(queuesForTests()).toEqual(plus(base, { runs: 1 }));
    void r.run('kitchen', async () => undefined);
    gate.resolve();
    await run;
    expect(n).toBe(2);
    expect(queuesForTests()).toEqual(base);
    await expect(r.run('garden', async () => { throw new Error('made-up failure'); })).rejects.toThrow('made-up failure');
    expect(queuesForTests()).toEqual(base);
  });
});
