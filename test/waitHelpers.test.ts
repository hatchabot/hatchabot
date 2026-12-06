import { describe, expect, it, vi } from 'vitest';
import { until } from './helpers/until.js';

describe('until, the tests\' wait that fails saying what it waited for (HB-1631)', () => {
  it('answers with the first truthy value, asking at once and then again', async () => {
    let asked = 0;
    expect(await until('the third look', () => ++asked >= 3 && 'seen', { every: 1 })).toBe('seen');
    expect(asked).toBe(3);
    expect(await until('an async look', async () => 7)).toBe(7);
  });

  it('throws at its limit, naming what it waited for', async () => {
    let asked = 0;
    await expect(until('the kitchen agent to stop', () => { asked++; return false; }, { ms: 30, every: 5 }))
      .rejects.toThrow('gave up after 30 ms waiting for the kitchen agent to stop');
    expect(asked).toBeGreaterThan(1);
  });

  it('waits on the real clock while a test fakes timers', async () => {
    vi.useFakeTimers();
    try {
      let flag = false;
      // A real timer the faked clock does not move: until must see it on its own.
      const real = (await vi.importActual<typeof import('node:timers')>('node:timers')).setTimeout;
      real(() => { flag = true; }, 20);
      expect(await until('the real timer to fire', () => flag, { ms: 5_000 })).toBe(true);
      await expect(until('nothing', () => false, { ms: 20 })).rejects.toThrow('waiting for nothing');
    } finally {
      vi.useRealTimers();
    }
  });
});
