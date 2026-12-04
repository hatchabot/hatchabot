/**
 * The page's shared helpers for answers that come late and for asking again (web/app/core.js, HB-1624):
 * latest(key), the newest answer of a key draws; sleep(ms); poll(fn, { every, until, max }). The page's
 * own functions, run as they ship, in a context of their own whose timers are vitest's fake ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const core = readFileSync(new URL('../web/app/core.js', import.meta.url), 'utf8');
function piece(re: RegExp, what: string): string {
  const m = re.exec(core);
  if (!m) throw new Error(`no ${what} in web/app/core.js`);
  return m[0];
}
const fn = (name: string) => piece(new RegExp(`^function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^\\}`, 'm'), `function ${name}`);

type Stop = (() => void) & { ended: Promise<unknown> };
/** latest, sleep and poll in a context of their own, its timers the test's. */
function helpers(): {
  latest: (key: string) => { ok: () => boolean; draw: <T>(f: () => T) => T | undefined };
  sleep: (ms: number) => Promise<void>;
  poll: (f: () => unknown, opts: { every: number; until?: () => boolean; max?: number }) => Stop;
} {
  const src = [piece(/^const latestTurns = new Map\(\);$/m, 'latestTurns'), fn('latest'), fn('sleep'), fn('poll')].join('\n');
  return vm.runInNewContext(`${src}\n({ latest, sleep, poll })`, {
    setTimeout: (f: () => void, ms?: number) => setTimeout(f, ms),
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
  });
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('latest(key): only the newest answer draws', () => {
  it('a later turn of a key makes the earlier ones not ok, and leaves other keys alone', () => {
    const { latest } = helpers();
    const a1 = latest('health'), b = latest('logs');
    expect([a1.ok(), b.ok()]).toEqual([true, true]);
    const a2 = latest('health');
    expect([a1.ok(), a2.ok(), b.ok()]).toEqual([false, true, true]);
    // A bare turn, its answer never asked for, ends the ones out (a dialog opened again).
    latest('health');
    expect(a2.ok()).toBe(false);
  });

  it('draw runs only while the turn is the newest, and gives what it returns', () => {
    const { latest } = helpers();
    const old = latest('audit'), now = latest('audit');
    const drawn: string[] = [];
    expect(old.draw(() => { drawn.push('old'); return 1; })).toBeUndefined();
    expect(now.draw(() => { drawn.push('now'); return 2; })).toBe(2);
    expect(drawn).toEqual(['now']);
  });

  it('an older answer that comes after a newer one is refused, as the page awaits them', async () => {
    const { latest } = helpers();
    const drawn: string[] = [];
    const read = async (what: string, ms: number) => {
      const t = latest('list');
      await new Promise((res) => setTimeout(res, ms));
      if (!t.ok()) return;
      drawn.push(what);
    };
    const first = read('first, slow', 200), second = read('second, quick', 50);
    await vi.advanceTimersByTimeAsync(300);
    await Promise.all([first, second]);
    expect(drawn).toEqual(['second, quick']);
  });
});

describe('sleep(ms)', () => {
  it('resolves once ms have passed, not before', async () => {
    const { sleep } = helpers();
    let over = false;
    void sleep(1000).then(() => { over = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(over).toBe(true);
  });
});

describe('poll(fn, { every, until, max })', () => {
  it('runs fn at once, then every ms after each run has ended, until a run returns true', async () => {
    const { poll } = helpers();
    const at: number[] = [];
    let n = 0;
    const stop = poll(async () => {
      at.push(Date.now());
      await new Promise((res) => setTimeout(res, 500)); // each run takes half a second
      return ++n === 3;
    }, { every: 3000 });
    expect(at).toHaveLength(1); // the first run started as poll was called
    const start = at[0]!;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(at.map((t) => t - start)).toEqual([0, 3500, 7000]);
    await expect(stop.ended).resolves.toBe(true);
  });

  it('asks until() before each run after the first, and stops when it says so', async () => {
    const { poll } = helpers();
    let open = false, runs = 0;
    const stop = poll(() => { runs++; return false; }, { every: 1000, until: () => !open });
    expect(runs).toBe(1); // the first run is made whatever until() says
    open = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(runs).toBe(3);
    open = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(runs).toBe(3);
    await expect(stop.ended).resolves.toBeUndefined();
  });

  it('makes at most max runs, and ends with what the last returned', async () => {
    const { poll } = helpers();
    let runs = 0;
    const stop = poll(() => ++runs, { every: 100, max: 4 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runs).toBe(4);
    await expect(stop.ended).resolves.toBe(4);
  });

  it('stopped, it makes no other run: one under way finishes, and nothing follows it', async () => {
    const { poll } = helpers();
    let runs = 0, finished = 0;
    const stop = poll(async () => { runs++; await new Promise((res) => setTimeout(res, 1000)); finished++; return false; }, { every: 2000 });
    await vi.advanceTimersByTimeAsync(500);
    stop();
    await expect(stop.ended).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect([runs, finished]).toEqual([1, 1]);
    // Stopped while it waits between runs, too.
    let others = 0;
    const waits = poll(() => { others++; return false; }, { every: 2000 });
    await vi.advanceTimersByTimeAsync(2500);
    waits();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(others).toBe(2);
  });

  it('a run that throws ends it, and .ended rejects with what it threw; nothing is left unhandled', async () => {
    const { poll } = helpers();
    let runs = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const stop = poll(() => { if (++runs === 2) throw new Error('Down, for the test.'); return false; }, { every: 100 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(runs).toBe(2);
      await expect(stop.ended).rejects.toThrow('Down, for the test.');
      // One no caller awaits.
      poll(() => { throw new Error('Unawaited, for the test.'); }, { every: 100 });
      await vi.advanceTimersByTimeAsync(100);
      vi.useRealTimers(); // a turn of the real event loop, where an unhandled rejection is reported
      await new Promise((res) => setImmediate(res));
      await new Promise((res) => setImmediate(res));
      expect(unhandled).toEqual([]);
    } finally { process.off('unhandledRejection', onUnhandled); }
  });
});
