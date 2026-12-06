import { describe, expect, it } from 'vitest';
import { underWay } from '../src/util/queues.js';

/**
 * The one guard of the work under way (src/util/queues.ts, HB-1622): the
 * hand-written in-flight Sets ("already running: refuse"), flags ("one pass
 * at a time") and counted holds (a source held by switches, an owner's
 * places) became one of these. Each property the copies kept, and the one
 * a Set lacked (a late release freeing a later holder), is held here.
 */
const gate = () => {
  let open!: () => void;
  const held = new Promise<void>((resolve) => { open = resolve; });
  return { held, open };
};

describe('underWay', () => {
  it('tryEnter takes a free key, and refuses it while it is held', () => {
    const deletes = underWay();
    const leave = deletes.tryEnter('a');
    expect(leave).toBeTypeOf('function');
    expect(deletes.has('a')).toBe(true);
    expect(deletes.tryEnter('a')).toBeUndefined();
    // Another key is free.
    const other = deletes.tryEnter('b');
    expect(other).toBeTypeOf('function');
    leave!();
    expect(deletes.has('a')).toBe(false);
    expect(deletes.tryEnter('a')).toBeTypeOf('function');
  });

  it('with no key it is one flag: a pass at a time', () => {
    const pass = underWay();
    const leave = pass.tryEnter();
    expect(pass.has()).toBe(true);
    expect(pass.tryEnter()).toBeUndefined();
    leave!();
    expect(pass.has()).toBe(false);
    expect(pass.size).toBe(0);
  });

  it('a release lets go of its own hold, once: a late or doubled one never frees a later holder', () => {
    const work = underWay();
    const first = work.tryEnter('a')!;
    first();
    const second = work.tryEnter('a')!;
    first(); // the first one's, again: nothing
    expect(work.has('a')).toBe(true);
    expect(work.tryEnter('a')).toBeUndefined();
    second();
    expect(work.has('a')).toBe(false);
  });

  it('enter holds beside others, counted: the key stays held until the last lets go', () => {
    const holds = underWay();
    const one = holds.enter('src');
    const two = holds.enter('src');
    const other = holds.enter('else');
    expect(holds.count('src')).toBe(2);
    expect(holds.size).toBe(2);
    expect(holds.total).toBe(3);
    expect(holds.tryEnter('src')).toBeUndefined();
    one();
    expect(holds.has('src')).toBe(true);
    two(); two();
    expect(holds.has('src')).toBe(false);
    expect(holds.count('src')).toBe(0);
    other();
    expect(holds.size).toBe(0);
    expect(holds.total).toBe(0);
  });

  it('whileHeld holds the key from the call until fn has ended, a failure too, and fn starts before it returns', async () => {
    const holds = underWay();
    const g = gate();
    let started = false;
    const running = holds.whileHeld('src', async () => { started = true; await g.held; return 'done'; });
    expect(started).toBe(true);
    expect(holds.has('src')).toBe(true);
    g.open();
    expect(await running).toBe('done');
    expect(holds.has('src')).toBe(false);
    await expect(holds.whileHeld('src', async () => { throw new Error('it failed'); })).rejects.toThrow('it failed');
    expect(holds.has('src')).toBe(false);
  });

  it('clear forgets every hold, and a release from before it lets go of nothing taken after', () => {
    const holds = underWay();
    const old = holds.enter('a');
    holds.enter('b');
    holds.clear();
    expect(holds.total).toBe(0);
    expect(holds.has('a')).toBe(false);
    const fresh = holds.tryEnter('a')!;
    old();
    expect(holds.has('a')).toBe(true);
    expect(holds.total).toBe(1);
    fresh();
    expect(holds.size).toBe(0);
  });
});
