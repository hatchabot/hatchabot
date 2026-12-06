import { describe, expect, it } from 'vitest';
import { rounds } from '../src/util/queues.js';

/**
 * The one "one run, and one more round for what was asked meanwhile"
 * (src/util/queues.ts, HB-1622): the budget told an agent, a waiting app's
 * install and the web search pass each kept a `{ again, done }` of their
 * own. Each property they kept is held here: asks made during a round are
 * one more round, every ask is answered by a round that began after it, and
 * none falls between the run's last check and its end.
 */
const gate = () => {
  let open!: () => void;
  const held = new Promise<void>((resolve) => { open = resolve; });
  return { held, open };
};
const settle = () => new Promise((r) => setTimeout(r, 5));

describe('rounds', () => {
  it('runs its first round before it returns, and asks made during it are one more round, not one each', async () => {
    const runs = rounds();
    const g = gate();
    let n = 0;
    const round = async () => { n++; if (n === 1) await g.held; };
    const first = runs.run('a', round);
    expect(n).toBe(1);
    const second = runs.run('a', round);
    const third = runs.run('a', round);
    expect(second).toBe(first);
    expect(third).toBe(first);
    g.open();
    await first;
    expect(n).toBe(2);
    expect(runs.has('a')).toBe(false);
  });

  it('is let go in the step that finds no ask: an ask after it starts a run of its own', async () => {
    const runs = rounds();
    let n = 0;
    const first = runs.run('a', async () => { n++; });
    await first;
    expect(runs.size).toBe(0);
    const next = runs.run('a', async () => { n++; });
    expect(next).not.toBe(first);
    await next;
    expect(n).toBe(2);
  });

  it('a round may ask for another itself', async () => {
    const runs = rounds();
    let n = 0;
    await runs.run('a', async (asked) => { n++; if (n < 3) asked.again = true; });
    expect(n).toBe(3);
  });

  it('a round that sets again to false ends the run, whatever was asked', async () => {
    const runs = rounds();
    const g = gate();
    let n = 0;
    const first = runs.run('a', async (asked) => { n++; await g.held; asked.again = false; });
    void runs.run('a', async () => { n++; });
    g.open();
    await first;
    expect(n).toBe(1);
  });

  it('a round that throws ends the run: its failure is every waiter\'s, and the next ask starts afresh', async () => {
    const runs = rounds();
    const g = gate();
    const first = runs.run('a', async () => { await g.held; throw new Error('the pass failed'); });
    const second = runs.run('a', async () => undefined);
    g.open();
    await expect(first).rejects.toThrow('the pass failed');
    await expect(second).rejects.toThrow('the pass failed');
    expect(runs.has('a')).toBe(false);
    // Nobody waits for this one: still no unhandled rejection.
    void runs.run('b', async () => { throw new Error('nobody waits'); });
    await settle();
    expect(await runs.run('a', async () => 'fresh').then(() => 'ok')).toBe('ok');
  });

  it('keeps each key apart', async () => {
    const runs = rounds();
    const g = gate();
    const ran: string[] = [];
    const a = runs.run('a', async () => { ran.push('a'); await g.held; });
    const b = runs.run('b', async () => { ran.push('b'); });
    expect(b).not.toBe(a);
    await b;
    expect(ran).toEqual(['a', 'b']);
    g.open();
    await a;
  });

  it('an ask its first round makes of its own key, before that round first waits, gets the run itself, and one more round', async () => {
    const runs = rounds();
    let n = 0;
    let inner: Promise<void> | undefined;
    const round = async () => { n++; if (n === 1) inner = runs.run('a', round); await settle(); if (n === 2) throw new Error('the second round failed'); };
    const first = runs.run('a', round);
    expect(inner).toBe(first);
    await expect(inner).rejects.toThrow('the second round failed');
    expect(n).toBe(2);
    expect(runs.has('a')).toBe(false);
  });

  it('get gives the run under way without asking it round again, and nothing once it ends', async () => {
    const runs = rounds();
    const g = gate();
    let n = 0;
    const run = runs.run('a', async () => { n++; await g.held; });
    expect(runs.get('a')).toBe(run);
    expect(runs.get('b')).toBeUndefined();
    g.open();
    await runs.get('a');
    expect(n).toBe(1);
    expect(runs.get('a')).toBeUndefined();
  });

  it('an ask that comes as the last round ends, at whatever step, is served by a round that begins after it', async () => {
    for (let depth = 0; depth < 8; depth++) {
      const runs = rounds();
      const g = gate();
      let begun = 0;
      const round = async () => { begun++; if (begun === 1) await g.held; };
      const first = runs.run('a', round);
      let step: Promise<void> = g.held;
      for (let i = 0; i < depth; i++) step = step.then(() => {});
      let served: Promise<boolean> | undefined;
      void step.then(() => { const at = begun; served = runs.run('a', round).then(() => begun > at); });
      g.open();
      await first;
      await settle();
      expect({ depth, served: await served }).toEqual({ depth, served: true });
    }
  });
});
