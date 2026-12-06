import { describe, expect, it } from 'vitest';
import { coalescer } from '../src/util/queues.js';

/**
 * The one coalescer (src/util/queues.ts, HB-1622): the home-grown
 * `Map<string, Promise>` of a run under way per key, shared by everyone
 * asking meanwhile, became one of these. Each property the copies kept, and
 * the one some lacked (an older run's end forgetting a newer run), is held
 * here.
 */
const gate = <T = void>() => {
  let open!: (v: T) => void, fail!: (err: unknown) => void;
  const held = new Promise<T>((resolve, reject) => { open = resolve; fail = reject; });
  return { held, open, fail };
};
/** Lets every queued callback run. */
const settle = () => new Promise((r) => setTimeout(r, 5));

describe('coalescer', () => {
  it('runs once per key while one is under way: everyone asking meanwhile gets the same promise', async () => {
    const runs = coalescer<number>();
    let started = 0;
    const g = gate<number>();
    const first = runs.run('a', () => { started++; return g.held; });
    const second = runs.run('a', async () => { started++; return 2; });
    expect(second).toBe(first);
    expect(runs.get('a')).toBe(first);
    expect(runs.has('a')).toBe(true);
    expect(started).toBe(1);
    g.open(1);
    expect(await Promise.all([first, second])).toEqual([1, 1]);
  });

  it('calls fn before run returns, and leaves another key free', async () => {
    const runs = coalescer<string>();
    const ran: string[] = [];
    const g = gate<string>();
    void runs.run('a', () => { ran.push('a'); return g.held; });
    expect(ran).toEqual(['a']);
    expect(await runs.run('b', async () => { ran.push('b'); return 'b'; })).toBe('b');
    expect(ran).toEqual(['a', 'b']);
    g.open('a');
  });

  it('forgets a run once it settles, so the next ask starts another', async () => {
    const runs = coalescer<number>();
    let n = 0;
    expect(await runs.run('a', async () => ++n)).toBe(1);
    expect(runs.size).toBe(0);
    expect(runs.has('a')).toBe(false);
    expect(await runs.run('a', async () => ++n)).toBe(2);
  });

  it('gives a failure to every waiter, forgets the run, and leaves nothing unhandled', async () => {
    const runs = coalescer<number>();
    const g = gate<number>();
    const first = runs.run('a', () => g.held);
    const second = runs.run('a', async () => 2);
    g.fail(new Error('the probe failed'));
    await expect(first).rejects.toThrow('the probe failed');
    await expect(second).rejects.toThrow('the probe failed');
    expect(runs.size).toBe(0);
    // A run nobody waits for, and one whose fn throws before it returns a
    // promise: neither is an unhandled rejection (vitest fails the run on one).
    void runs.run('b', async () => { throw new Error('nobody waits'); });
    await expect(runs.run('c', () => { throw new Error('thrown, not returned'); })).rejects.toThrow('thrown, not returned');
    await settle();
    expect(runs.size).toBe(0);
  });

  it('an fn that throws before it returns a promise is not kept: a second ask at once starts afresh', async () => {
    const runs = coalescer<string>();
    const thrown = runs.run('a', () => { throw new Error('thrown, not returned'); });
    expect(runs.has('a')).toBe(false);
    const next = runs.run('a', async () => 'started afresh');
    expect(next).not.toBe(thrown);
    await expect(thrown).rejects.toThrow('thrown, not returned');
    expect(await next).toBe('started afresh');
    // Dropped by its caller, it is still no unhandled rejection.
    void runs.run('b', () => { throw new Error('nobody waits'); });
    await settle();
    expect(runs.size).toBe(0);
  });

  it('an ask for its own key from fn before its first wait starts a run of its own, never a wait for itself', async () => {
    const runs = coalescer<string>();
    let currentBeforeWait: boolean | undefined;
    const outer = runs.run('a', async (current) => {
      currentBeforeWait = current();
      const inner = await runs.run('a', async () => 'inner');
      return `outer, after ${inner}`;
    });
    expect(currentBeforeWait).toBe(false); // nothing kept yet
    expect(runs.get('a')).toBe(outer);
    expect(await outer).toBe('outer, after inner');
    await settle();
    expect(runs.size).toBe(0);
    expect(await runs.run('a', async () => 'a later ask')).toBe('a later ask');
  });

  it('is not re-entrant once fn has awaited: an ask for its own key then gets its own run back', async () => {
    const runs = coalescer<string>();
    let again: Promise<string> | undefined;
    const outer = runs.run('a', async () => {
      await Promise.resolve();
      again = runs.run('a', async () => 'never runs');
      return 'outer'; // awaiting `again` here would wait for itself
    });
    expect(await outer).toBe('outer');
    expect(again).toBe(outer);
  });

  it('an older run\'s end never forgets the newer run that took its place after a forget', async () => {
    const runs = coalescer<string>();
    const old = gate<string>();
    const oldRun = runs.run('a', () => old.held);
    runs.forget('a');
    expect(runs.has('a')).toBe(false);
    const fresh = gate<string>();
    const newRun = runs.run('a', () => fresh.held);
    expect(newRun).not.toBe(oldRun);
    old.open('old');
    expect(await oldRun).toBe('old');
    await settle();
    // Still the newer one's: a later ask joins it rather than starting a third.
    expect(runs.get('a')).toBe(newRun);
    expect(runs.run('a', async () => 'third')).toBe(newRun);
    fresh.open('new');
    expect(await newRun).toBe('new');
    await settle();
    expect(runs.size).toBe(0);
  });

  it('clear lets every run go, as forget does each', async () => {
    const runs = coalescer<number>();
    const a = gate<number>(), b = gate<number>();
    void runs.run('a', () => a.held);
    void runs.run('b', () => b.held);
    expect(runs.size).toBe(2);
    runs.clear();
    expect(runs.size).toBe(0);
    const again = runs.run('a', async () => 3);
    a.open(1); b.open(2);
    expect(await again).toBe(3);
  });

  it('keeps what a run is for (about): a joiner leaves it, and may change an object kept', async () => {
    const runs = coalescer<string, { ask: string }>();
    const g = gate<string>();
    const mine = { ask: 'first' };
    const first = runs.run('a', async () => { await g.held; return mine.ask; }, mine);
    expect(runs.about('a')).toBe(mine);
    expect(runs.run('a', async () => 'never', { ask: 'ignored' })).toBe(first);
    expect(runs.about('a')).toBe(mine);
    runs.about('a')!.ask = 'newer';
    g.open('');
    expect(await first).toBe('newer');
    await settle();
    expect(runs.about('a')).toBeUndefined();
    expect(runs.about('never asked')).toBeUndefined();
  });

  it('a run for another thing: let go and started afresh, the older one\'s end leaving it be', async () => {
    const runs = coalescer<string, string>();
    const old = gate<string>();
    const oldRun = runs.run('agent', () => old.held, 'names v1');
    // Another list of names: not joined.
    expect(runs.about('agent')).not.toBe('names v2');
    runs.forget('agent');
    const newRun = runs.run('agent', async () => 'v2', 'names v2');
    expect(newRun).not.toBe(oldRun);
    expect(runs.about('agent')).toBe('names v2');
    old.open('v1');
    expect(await oldRun).toBe('v1');
    expect(await newRun).toBe('v2');
  });

  it('a run can let itself go in its last step, before its promise settles', async () => {
    const runs = coalescer<string>();
    let seenAfter: boolean | undefined;
    const run = runs.run('a', async (current) => {
      await Promise.resolve();
      try { return 'done'; } finally { if (current()) runs.forget('a'); seenAfter = runs.has('a'); }
    });
    expect(await run).toBe('done');
    expect(seenAfter).toBe(false);
  });

  it('tells fn whether its run is still the key\'s: not after a forget', async () => {
    const runs = coalescer<boolean>();
    const kept = gate(), disowned = gate();
    const stillKept = runs.run('a', async (current) => { await kept.held; return current(); });
    const late = runs.run('b', async (current) => { await disowned.held; return current(); });
    runs.forget('b');
    kept.open(); disowned.open();
    expect(await stillKept).toBe(true);
    expect(await late).toBe(false);
  });
});
