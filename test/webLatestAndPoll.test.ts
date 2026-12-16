/**
 * The page's shared helpers for answers that come late and for asking again (web/app/core.js, HB-1624):
 * latest(key), the newest answer of a key draws; sleep(ms); poll(fn, { every, until, max, now }). The page's
 * own functions, run as they ship, in a context of their own whose timers are vitest's fake ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import type { PageLatest } from './helpers/pageMarkup.js';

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
  latest: PageLatest;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  poll: (f: (stopped: () => boolean) => unknown, opts: { every: number | (() => number); until?: () => boolean; max?: number; now?: boolean }) => Stop;
} {
  const src = [piece(/^const latestTurns = new Map\(\), latestOwned = new WeakMap\(\);$/m, 'latestTurns'), fn('latest'), piece(/^latest\.now = [^\n]*$/m, 'latest.now'),
    fn('sleep'), fn('poll')].join('\n');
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

  it('latest.now is the turn under way, the same one each time, ended by the next latest; it takes one if none is', () => {
    const { latest } = helpers();
    const first = latest.now('voice');
    expect(first.ok()).toBe(true);
    expect(latest.now('voice')).toBe(first); // one turn, so one handle: compared by itself (a web chat's open)
    const press = latest.now('voice');
    latest('voice'); // a sign-out ends it
    expect([first.ok(), press.ok()]).toEqual([false, false]);
    const taken = latest('voice');
    expect(latest.now('voice')).toBe(taken);
    expect(latest.now('logs').ok()).toBe(true); // another key: its own
  });

  it("an owner's turns are its own: another owner's, or the key's with none, do not end them", () => {
    const { latest } = helpers();
    const a = {}, b = {};
    const ta = latest('read', a), tb = latest('read', b), plain = latest('read');
    expect([ta.ok(), tb.ok(), plain.ok()]).toEqual([true, true, true]);
    const ta2 = latest('read', a);
    expect([ta.ok(), ta2.ok(), tb.ok(), plain.ok()]).toEqual([false, true, true, true]);
    expect(latest.now('read', a)).toBe(ta2);
    expect(latest.now('read', b)).toBe(tb);
    expect(latest.now('check', a).ok()).toBe(true); // another key of the same owner: its own
  });

  it('answered() says no later turn was answered first, once for each turn, and marks it', () => {
    const { latest } = helpers();
    const one = latest('watch'), two = latest('watch'), three = latest('watch');
    // Asked in the order one, three, two: one is newer than none answered; three is newer than one; two is not.
    expect(one.answered()).toBe(true);
    expect(three.answered()).toBe(true);
    expect(two.answered()).toBe(false);
    // The first answer is kept: asked again, each says the same.
    expect([one.answered(), two.answered(), three.answered()]).toEqual([true, false, true]);
    // Not asked is not answered: a turn after them is newer than every answer so far.
    const four = latest('watch');
    expect([four.ok(), four.answered()]).toEqual([true, true]);
    // An owner's are its own.
    const own = {};
    expect(latest('watch', own).answered()).toBe(true);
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
  it('releases the retry timer when its caller leaves', async () => {
    const controller = new AbortController();
    const waiting = helpers().sleep(15000, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toBe(controller.signal.reason);
    expect(vi.getTimerCount()).toBe(0);
  });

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

describe('poll(fn, { every, until, max, now })', () => {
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

  it('every as a function: asked for each wait as it starts, so a wait can grow after a failure', async () => {
    const { poll } = helpers();
    const at: number[] = [];
    let wait = 1000;
    const start = Date.now();
    const stop = poll(() => { at.push(Date.now() - start); wait *= 2; return at.length === 4; }, { every: () => wait });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(at).toEqual([0, 2000, 6000, 14000]); // waits of 2, 4 and 8 s, each asked after the run before it
    await expect(stop.ended).resolves.toBe(true);
  });

  it('now: false: the first run comes after a wait, and until() is asked before it', async () => {
    const { poll } = helpers();
    let runs = 0, open = true;
    const stop = poll(() => { runs++; return false; }, { every: 2000, now: false, until: () => !open });
    expect(runs).toBe(0);
    await vi.advanceTimersByTimeAsync(1999);
    expect(runs).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toBe(1);
    stop();
    // Closed before its first run: none is made.
    let none = 0;
    const closed = poll(() => { none++; return false; }, { every: 2000, now: false, until: () => true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(none).toBe(0);
    await expect(closed.ended).resolves.toBeUndefined();
  });

  it('a run is given stopped(): false while it is wanted, true once stopped or ended, for a run under way to draw nothing', async () => {
    const { poll } = helpers();
    const said: boolean[] = [];
    let answer: () => void = () => {};
    const stop = poll(async (stopped) => {
      said.push(stopped());
      await new Promise<void>((res) => { answer = res; }); // its read, out
      said.push(stopped());
      return false;
    }, { every: 3000 });
    await vi.advanceTimersByTimeAsync(500);
    stop(); // a newer poll asked while this one's read is out
    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(said).toEqual([false, true]);
    // Ended by its own run: the next poll's runs are their own.
    const seen: boolean[] = [];
    const once = poll((stopped) => { seen.push(stopped()); return true; }, { every: 100 });
    await expect(once.ended).resolves.toBe(true);
    expect(seen).toEqual([false]);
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

describe('the operations the page follows: one poll, a round every 2 s while any is followed (web/app/operations.js)', () => {
  const ops = readFileSync(new URL('../web/app/operations.js', import.meta.url), 'utf8');
  /** The page's following of operations as it ships, on core.js's poll, with an api() whose answers come when the test says. */
  function following() {
    const from = ops.indexOf('const V2_OP_GOING'), to = ops.indexOf('async function dismissContextReset');
    if (from < 0 || to < from) throw new Error('no followed operations in web/app/operations.js');
    const asked: Array<{ url: string; answer: (op: unknown) => void }> = [], toasts: string[] = [];
    let refreshes = 0;
    const agents = [{ id: 'a1', name: 'Homework Helper', operation: undefined as unknown }];
    const c = vm.createContext({
      setTimeout: (f: () => void, ms?: number) => setTimeout(f, ms), clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
      window: { __noAutoPoll: false }, agents, Date, Map, Set, Promise, Math, encodeURIComponent,
      v2Find: (id: string) => agents.find((a) => a.id === id), v2Mine: () => true, renderV2: () => {},
      api: (url: string) => new Promise((answer) => asked.push({ url, answer })),
      toast: (t: string) => { toasts.push(t); }, refresh: async () => { refreshes++; }, v2LoadActivity: async () => {},
    });
    vm.runInContext([fn('sleep'), fn('poll'), ops.slice(from, to)].join('\n'), c);
    return { c, asked, toasts, refreshes: () => refreshes, agents };
  }
  const op = (status: string) => ({ id: 'op-1', agentId: 'a1', status, title: 'Moving to the laptop runner', outcome: 'Moved, for the test.' });

  it('a list drawn while a round is out starts no other: one read at a time, and one toast for its end', async () => {
    const { c, asked, toasts, refreshes } = following();
    c.v2FollowOp(op('running'));
    expect(asked).toHaveLength(0); // the first round comes after a wait
    await vi.advanceTimersByTimeAsync(2000);
    expect(asked.map((a) => a.url)).toEqual(['/v1/operations/op-1']);
    // The list is drawn again (refresh, v2WatchOps) while that read is out: no other round.
    c.v2WatchOps(); c.v2WatchOps();
    await vi.advanceTimersByTimeAsync(6000);
    expect(asked).toHaveLength(1);
    asked[0]!.answer(op('running'));
    await vi.advanceTimersByTimeAsync(1999);
    expect(asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1); // 2 s after the round ended
    expect(asked).toHaveLength(2);
    c.v2WatchOps();
    asked[1]!.answer(op('succeeded'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect([asked.length, toasts, refreshes()]).toEqual([2, ['✅ Homework Helper: Moved, for the test.'], 1]);
  });

  it('none left, it stops; one followed after that starts it again', async () => {
    const { c, asked } = following();
    c.v2FollowOp(op('running'));
    await vi.advanceTimersByTimeAsync(2000);
    asked[0]!.answer(op('failed'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked).toHaveLength(1);
    c.v2FollowOp({ ...op('running'), id: 'op-2' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(asked.map((a) => a.url)).toEqual(['/v1/operations/op-1', '/v1/operations/op-2']);
  });
});

describe('withBusy(button, fn, { busy, done, on, current }): a button off while its request is out (HB-1626)', () => {
  type Button = { disabled: boolean; textContent: string };
  type Options = { busy?: string; done?: string | (() => string); on?: 'failed'; current?: () => boolean };
  const withBusy: (b: Button | Button[] | null, fn: () => unknown, o?: Options) => Promise<unknown> = vm.runInNewContext(
    `(${piece(/^async function withBusy\([^\n]*\) \{\n[\s\S]*?^\}/m, 'withBusy')})`, { Array });
  const button = (words = 'Save'): Button => ({ disabled: false, textContent: words });
  const seen = (...bs: Button[]) => bs.map((b) => [b.disabled, b.textContent]);

  it('off while fn runs, on again however it ends; what it returns, or its throw, passed on; no words touched without busy or done', async () => {
    const b = button();
    let during: unknown;
    expect(await withBusy(b, async () => { during = seen(b); return 'made-up'; })).toBe('made-up');
    expect([during, seen(b)]).toEqual([[[true, 'Save']], [[false, 'Save']]]);
    await expect(withBusy(b, async () => { throw new Error('Refused, made up.'); })).rejects.toThrow('Refused, made up.');
    expect(seen(b)).toEqual([[false, 'Save']]);
    expect(await withBusy(null, async () => 1)).toBe(1); // no button: just fn
  });

  it('busy: its words while it runs, and those it had at the press after; done: words of its own, or a function asked at the end', async () => {
    const b = button('Recheck');
    let during: unknown;
    await withBusy(b, async () => { during = seen(b); }, { busy: 'Checking…' });
    expect([during, seen(b)]).toEqual([[[true, 'Checking…']], [[false, 'Recheck']]]);
    await withBusy(b, async () => {}, { busy: 'Checking…', done: 'Verify now' });
    expect(seen(b)).toEqual([[false, 'Verify now']]);
    let shown = 0;
    await withBusy(b, async () => { shown = 3; }, { busy: 'Thinking…', done: () => (shown ? '✨ More ideas' : '✨ Ideas') });
    expect(seen(b)).toEqual([[false, '✨ More ideas']]);
  });

  it("on: 'failed': a success leaves it off, as busy left it; a failure puts it back on, with its words, and is thrown on", async () => {
    const b = button('Set it up');
    await withBusy(b, async () => {}, { busy: 'Setting up…', on: 'failed' });
    expect(seen(b)).toEqual([[true, 'Setting up…']]);
    const c = button('Set it up');
    await expect(withBusy(c, async () => { throw new Error('Refused, made up.'); }, { busy: 'Setting up…', on: 'failed' })).rejects.toThrow('Refused, made up.');
    expect(seen(c)).toEqual([[false, 'Set it up']]);
  });

  it('current: on again only while it is true at the end; else left as it is, for the view whose press it is now', async () => {
    let here = true;
    const b = button('Gather the details');
    await withBusy(b, async () => { here = false; }, { busy: 'Gathering…', current: () => here });
    expect(seen(b)).toEqual([[true, 'Gathering…']]);
    here = true;
    const c = button('Gather the details');
    await expect(withBusy(c, async () => { throw new Error('Refused, made up.'); }, { busy: 'Gathering…', current: () => here })).rejects.toThrow();
    expect(seen(c)).toEqual([[false, 'Gather the details']]);
    // With on: 'failed' too: a failure in a view since changed leaves it.
    const d = button('Connect');
    await expect(withBusy(d, async () => { here = false; throw new Error('Refused, made up.'); }, { on: 'failed', current: () => here })).rejects.toThrow();
    expect(seen(d)).toEqual([[true, 'Connect']]);
  });

  it('a list of buttons (a row): all off together, all on together, each with its own words', async () => {
    const row = [button('Apply'), button('Not now')];
    let during: unknown;
    await expect(withBusy(row, async () => { during = seen(...row); throw new Error('Refused, made up.'); }, { on: 'failed' })).rejects.toThrow();
    expect([during, seen(...row)]).toEqual([[[true, 'Apply'], [true, 'Not now']], [[false, 'Apply'], [false, 'Not now']]]);
  });
});
