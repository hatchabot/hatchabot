import { afterEach, describe, expect, it, vi } from 'vitest';
import { cachedReads } from '../src/util/queues.js';

/**
 * The one cache of reads (src/util/queues.ts, HB-1622): the default image
 * per machine, the default's aliases, the containers' use and a container's
 * inspect each kept a `{ at, value: Promise }` of their own. Each way they
 * counted their time, and what they forgot, is held here.
 */
const gate = <T>() => {
  let open!: (v: T) => void, fail!: (err: unknown) => void;
  const held = new Promise<T>((resolve, reject) => { open = resolve; fail = reject; });
  return { held, open, fail };
};
const settle = () => new Promise((r) => setImmediate(r));

describe('cachedReads', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('shares a read while it runs, and keeps its answer keepMs from its start', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const reads = cachedReads<number>({ keepMs: 10_000 });
    let n = 0;
    const g = gate<number>();
    const first = reads.get('h', () => { n++; return g.held; });
    expect(reads.get('h', async () => { n++; return 2; })).toBe(first);
    g.open(1);
    expect(await first).toBe(1);
    vi.advanceTimersByTime(9_999);
    expect(await reads.get('h', async () => { n++; return 3; })).toBe(1);
    vi.advanceTimersByTime(1);
    expect(await reads.get('h', async () => { n++; return 4; })).toBe(4);
    expect(n).toBe(2);
  });

  it('counted from its start, a read slower than keepMs is not shared past it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const reads = cachedReads<string>({ keepMs: 3_000 });
    const slow = gate<string>();
    const first = reads.get('h', () => slow.held);
    vi.advanceTimersByTime(3_000);
    const second = reads.get('h', async () => 'second');
    expect(second).not.toBe(first);
    slow.open('first');
    expect(await second).toBe('second');
  });

  it('counted from its answer, a read is shared however long it runs, then kept keepMs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const reads = cachedReads<string>({ keepMs: 3_000, from: 'answer' });
    const slow = gate<string>();
    const first = reads.get('h', () => slow.held);
    vi.advanceTimersByTime(60_000);
    expect(reads.get('h', async () => 'second')).toBe(first);
    slow.open('first');
    await first;
    await settle();
    vi.advanceTimersByTime(2_999);
    expect(reads.get('h', async () => 'third')).toBe(first);
    vi.advanceTimersByTime(1);
    expect(await reads.get('h', async () => 'fourth')).toBe('fourth');
  });

  it('forgets a failure, or an answer keep says no to, only while it is still the key\'s', async () => {
    const reads = cachedReads<{ code: number }>({ keepMs: 60_000, keep: (r) => r.code === 0 });
    await expect(reads.get('c', async () => { throw new Error('daemon away'); })).rejects.toThrow('daemon away');
    await settle();
    expect(reads.size).toBe(0);
    expect(await reads.get('c', async () => ({ code: 1 }))).toEqual({ code: 1 });
    await settle();
    expect(reads.size).toBe(0);
    // An older read's failure leaves the newer one that took its place.
    const old = gate<{ code: number }>();
    const oldRead = reads.get('c', () => old.held);
    reads.forget('c');
    const fresh = reads.get('c', async () => ({ code: 0 }));
    old.fail(new Error('late failure'));
    await expect(oldRead).rejects.toThrow('late failure');
    await settle();
    expect(reads.get('c', async () => ({ code: 2 }))).toBe(fresh);
  });

  it('a read that throws before it returns a promise keeps nothing, and throws to its caller', () => {
    const reads = cachedReads<number>({ keepMs: 1_000 });
    expect(() => reads.get('h', () => { throw new Error('no such machine'); })).toThrow('no such machine');
    expect(reads.size).toBe(0);
  });

  it('a keep that throws is a no: its answer is given, not kept, and nothing is left unhandled', async () => {
    const unhandled: unknown[] = [];
    const on = (err: unknown) => { unhandled.push(err); };
    process.on('unhandledRejection', on);
    try {
      const reads = cachedReads<{ tags?: string[] }>({ keepMs: 1_000, from: 'answer', keep: (a) => a.tags!.length > 0 });
      let n = 0;
      expect(await reads.get('h', async () => { n++; return {}; })).toEqual({});
      await settle();
      expect(reads.size).toBe(0);
      await reads.get('h', async () => { n++; return {}; });
      expect(n).toBe(2);
      await settle();
    } finally {
      process.off('unhandledRejection', on);
    }
    expect(unhandled).toEqual([]);
  });

  it('forget given a read lets it go only while it is still the key\'s', async () => {
    const reads = cachedReads<number>({ keepMs: Infinity });
    const first = reads.get('a', async () => 1);
    await first;
    reads.forget('a', first);
    const second = reads.get('a', async () => 2);
    expect(await second).toBe(2);
    // The first, found wanting again by a slower caller: the newer read stays.
    reads.forget('a', first);
    expect(await reads.get('a', async () => 3)).toBe(2);
    reads.forget('a', second);
    expect(await reads.get('a', async () => 4)).toBe(4);
  });

  it('clear lets every read go', async () => {
    const reads = cachedReads<number>({ keepMs: Infinity });
    await reads.get('a', async () => 1);
    await reads.get('b', async () => 2);
    expect(reads.size).toBe(2);
    reads.clear();
    expect(await reads.get('a', async () => 3)).toBe(3);
  });
});
