import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppShutdown } from '../src/util/appShutdown.js';
import { waitWithBackoff } from '../src/util/backoffWait.js';

/**
 * The wait the boot's two waits for Docker share (HB-1725): the sign-in's
 * loopback trust (HB-1720) and the ops door's (HB-1718). Their own tests
 * (accountsAuth, loopbackWaitHolds, opsListener) hold each caller to it; this
 * holds the rules themselves.
 */
describe('waitWithBackoff (HB-1725)', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('asks at once, then after 1 s, twice as long each time up to 10 s apart, says once that it waits, and ends when the attempt says done', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const asked: number[] = [];
    let waiting = 0;
    let up = false;
    const wait = waitWithBackoff(new AppShutdown(() => {}), (waits) => { asked.push(waits); return up; }, { waiting: () => waiting++ });
    // Answered at once: the line that says it waits is there before anything else happens.
    expect(asked).toEqual([0]);
    expect(waiting).toBe(1);
    const asksAfter = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); return asked.length; };
    expect(await asksAfter(999)).toBe(1);
    expect(await asksAfter(1)).toBe(2);
    expect(await asksAfter(2000)).toBe(3);
    expect(await asksAfter(4000)).toBe(4);
    expect(await asksAfter(8000)).toBe(5);
    expect(await asksAfter(9999)).toBe(5);
    expect(await asksAfter(1)).toBe(6);
    up = true;
    expect(await asksAfter(10_000)).toBe(7);
    expect(await wait).toEqual({ done: true, waits: 6 });
    expect(asked).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(waiting).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for nothing and says nothing when the first answer is done, a later one too', async () => {
    const waiting = vi.fn();
    expect(await waitWithBackoff(new AppShutdown(() => {}), () => true, { waiting, holding: true })).toEqual({ done: true, waits: 0 });
    expect(await waitWithBackoff(undefined, async () => true, { waiting })).toEqual({ done: true, waits: 0 });
    expect(waiting).not.toHaveBeenCalled();
  });

  it('ends at a stop with no timer left, holds the process only while it waits, and ends with the error of an attempt that throws', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const owner = new AppShutdown(() => {});
    let asks = 0;
    const wait = waitWithBackoff(owner, async () => { asks++; return false; }, { holding: true, firstMs: 5, maxMs: 5 });
    await vi.advanceTimersByTimeAsync(12);
    expect(asks).toBe(3);
    // The sleep and the hold: the hold is ref'd, so a start that waits keeps its process alive.
    expect(vi.getTimerCount()).toBe(2);
    await owner.stop();
    expect(await wait).toEqual({ done: false, waits: 3 });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asks).toBe(3);

    const failing = waitWithBackoff(new AppShutdown(() => {}), async (waits) => { if (waits === 1) throw new Error('fixture: it cannot listen'); return false; }, { holding: true, firstMs: 5 });
    const ended = expect(failing).rejects.toThrow('fixture: it cannot listen');
    await vi.advanceTimersByTimeAsync(5);
    await ended;
    expect(vi.getTimerCount()).toBe(0);
  });
});
