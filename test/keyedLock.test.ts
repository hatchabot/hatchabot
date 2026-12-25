import { afterEach, describe, expect, it } from 'vitest';
import { keyedLock, queuesForTests } from '../src/util/queues.js';
import { until } from './helpers/until.js';

/**
 * The one keyed lock (src/util/queues.ts, HB-1465): every hand-written
 * keyed chain of promises became one of these. Each property the copies
 * kept is held here.
 */
const gate = () => { let open!: () => void; const held = new Promise<void>((r) => { open = r; }); return { held, open }; };
/** Lets every queued callback and a timer of a few ms run. */
const settle = () => new Promise((r) => setTimeout(r, 5));

describe('keyedLock', () => {
  it('runs one at a time per key, in the order asked, and leaves another key free', async () => {
    const lock = keyedLock();
    const ran: string[] = [];
    const g = gate();
    const first = lock.run('a', async () => { ran.push('first starts'); await g.held; ran.push('first ends'); return 1; });
    const second = lock.run('a', async () => { ran.push('second'); return 2; });
    const third = lock.run('a', async () => { ran.push('third'); return 3; });
    const other = lock.run('b', async () => { ran.push('other key'); return 'b'; });
    expect(await other).toBe('b');
    expect(ran).toEqual(['first starts', 'other key']);
    g.open();
    expect(await Promise.all([first, second, third])).toEqual([1, 2, 3]);
    expect(ran).toEqual(['first starts', 'other key', 'first ends', 'second', 'third']);
  });

  it('never calls fn before run returns: even a free turn is taken in a later tick', async () => {
    const lock = keyedLock();
    let ran = false;
    const p = lock.run('a', async () => { ran = true; });
    expect(ran).toBe(false);
    await p;
    expect(ran).toBe(true);
  });

  it('gives the holder its own result or error, and a failure does not stop the next', async () => {
    const lock = keyedLock();
    const failed = lock.run('a', async () => { throw new Error('first failed'); });
    const threw = lock.run('a', () => { throw new Error('thrown, not returned'); });
    const next = lock.run('a', async () => 'next ran');
    await expect(failed).rejects.toThrow('first failed');
    await expect(threw).rejects.toThrow('thrown, not returned');
    expect(await next).toBe('next ran');
  });

  it('forgets a key once idle, after a failure and a refusal too', async () => {
    const lock = keyedLock();
    const g = gate();
    const held = lock.run('a', () => g.held);
    const late = lock.run('a', async () => 'never', 1);
    const failing = lock.run('b', async () => { throw new Error('no'); });
    expect(lock.size).toBe(2);
    await expect(late).rejects.toThrow();
    await expect(failing).rejects.toThrow('no');
    await settle();
    expect(lock.size).toBe(1); // a's turn is still held
    g.open();
    await held;
    await settle();
    expect(lock.size).toBe(0);
  });

  describe('a wait limit', () => {
    it('refuses a waiter whose turn did not come in time, with the lock\'s refusal, and it never runs', async () => {
      class Busy extends Error {}
      const lock = keyedLock({ refusal: () => new Busy('still busy') });
      const g = gate();
      const first = lock.run('a', () => g.held);
      let ran = false;
      const late = lock.run('a', async () => { ran = true; }, 10);
      await expect(late).rejects.toBeInstanceOf(Busy);
      await expect(late).rejects.toThrow('still busy');
      g.open();
      await first;
      await settle();
      expect(ran).toBe(false);
    });

    it('refuses with a plain error when the lock names none', async () => {
      const lock = keyedLock();
      const g = gate();
      void lock.run('a', () => g.held).catch(() => {});
      await expect(lock.run('a', async () => 'x', 1)).rejects.toThrow('It waited too long for its turn.');
      g.open();
    });

    it('lets in no one behind a waiter that gave up while the ones before it still run', async () => {
      const lock = keyedLock();
      const ran: string[] = [];
      const g = gate();
      const first = lock.run('a', async () => { ran.push('first starts'); await g.held; ran.push('first ends'); });
      const late = lock.run('a', async () => { ran.push('late'); }, 5);
      const after = lock.run('a', async () => { ran.push('after'); });
      await expect(late).rejects.toThrow();
      await settle();
      expect(ran).toEqual(['first starts']);
      g.open();
      await Promise.all([first, after]);
      expect(ran).toEqual(['first starts', 'first ends', 'after']);
    });

    it('a waiter that gives up leaves the line at once, while the turn before it is still held, and the one behind it waits on (HB-1962 review)', async () => {
      const lock = keyedLock();
      const g = gate();
      const held = lock.run('a', () => g.held);
      // Imports timing out one after another behind a Docker call that does not return.
      const late = [1, 2, 3].map(() => lock.run('a', async () => 'never', 5));
      const after = lock.run('a', async () => 'after', 60_000);
      expect(lock.waiting('a')).toBe(4);
      for (const refused of late) await expect(refused).rejects.toThrow('It waited too long for its turn.');
      // Gone, not kept waiting on the holder until it ends: only the live one behind them is left.
      expect(lock.waiting('a')).toBe(1);
      expect(lock.has('a')).toBe(true);
      g.open();
      await held;
      expect(await after).toBe('after');
      await settle();
      expect(lock.size).toBe(0);
    });

    it('refuses a waiter whose limit passed before the turn came, though its timer has not run yet (an event loop held up), and lets in the next (HB-1962 review)', async () => {
      const lock = keyedLock();
      const g = gate();
      const held = lock.run('a', () => g.held);
      let ran = false;
      const late = lock.run('a', async () => { ran = true; }, 20);
      const next = lock.run('a', async () => 'next');
      // The event loop is held past the limit, and the holder ends in the same tick: its end comes before the timer.
      const busyUntil = performance.now() + 40;
      while (performance.now() < busyUntil) { /* held up */ }
      g.open();
      await held;
      await expect(late).rejects.toThrow('It waited too long for its turn.');
      expect(await next).toBe('next');
      expect(ran).toBe(false);
    });

    it('gives a holder that throws at once, not in a promise, its error as a rejection, and the next still runs', async () => {
      const lock = keyedLock();
      let free!: Promise<unknown>;
      expect(() => { free = lock.run('b', () => { throw new Error('thrown on a free turn'); }, 0); }).not.toThrow();
      await expect(free).rejects.toThrow('thrown on a free turn');
      const g = gate();
      const first = lock.run('a', () => g.held, 10_000);
      const threw = lock.run('a', () => { throw new Error('thrown at once'); }, 10_000);
      const next = lock.run('a', async () => 'next ran', 10_000);
      g.open();
      await first;
      await expect(threw).rejects.toThrow('thrown at once');
      expect(await next).toBe('next ran');
      await settle();
      expect(lock.size).toBe(0);
    });

    it('takes a turn that is free even with no time left, and one that comes in time', async () => {
      const lock = keyedLock();
      expect(await lock.run('a', async () => 'free', 0)).toBe('free');
      const g = gate();
      const first = lock.run('a', () => g.held);
      const inTime = lock.run('a', async () => 'in time', 10_000);
      g.open();
      await first;
      expect(await inTime).toBe('in time');
    });

    it('stop() refuses every waiter with a limit still waiting, as its limit would; one without a limit waits on, and runs', async () => {
      class Busy extends Error {}
      const lock = keyedLock({ refusal: () => new Busy('refused') });
      const ran: string[] = [];
      const g = gate();
      const first = lock.run('a', async () => { await g.held; ran.push('first'); });
      const limited = lock.run('a', async () => { ran.push('limited'); }, 60_000);
      const unlimited = lock.run('a', async () => { ran.push('unlimited'); });
      const elsewhere = lock.run('b', async () => { ran.push('elsewhere waits'); await g.held; }, 60_000);
      const behind = lock.run('b', async () => { ran.push('behind elsewhere'); }, 60_000);
      await settle(); // `elsewhere` has its turn: it is no longer waiting
      lock.stop();
      await expect(limited).rejects.toBeInstanceOf(Busy);
      await expect(behind).rejects.toBeInstanceOf(Busy);
      g.open();
      await Promise.all([first, unlimited, elsewhere]);
      await settle();
      expect(ran).toEqual(['elsewhere waits', 'first', 'unlimited']);
    });

    it('a holder that asks for its own key\'s turn again is not let in: with a limit it is refused, and its own turn then ends', async () => {
      const lock = keyedLock();
      const out = await lock.run('a', async () => {
        const again = await lock.run('a', async () => 'inner', 5).catch((err: Error) => `refused: ${err.message}`);
        return `outer, ${again}`;
      });
      expect(out).toBe('outer, refused: It waited too long for its turn.');
    });
  });

  describe('a signal, a try and a close (design S91: the image tag turns)', () => {
    it('a waiter whose signal aborts leaves the line at once, refused with its reason, and never runs; the holder and the one behind it go on', async () => {
      const lock = keyedLock();
      const ran: string[] = [];
      const g = gate();
      const held = lock.run('a', async () => { await g.held; ran.push('holder'); });
      const job = new AbortController();
      const stopped = lock.run('a', async () => { ran.push('stopped job'); }, undefined, job.signal);
      const behind = lock.run('a', async () => { ran.push('behind'); });
      expect(lock.waiting('a')).toBe(2);
      job.abort(new Error('the job was stopped'));
      await expect(stopped).rejects.toThrow('the job was stopped');
      // Gone while the turn before it is still held.
      expect(lock.waiting('a')).toBe(1);
      g.open();
      await Promise.all([held, behind]);
      expect(ran).toEqual(['holder', 'behind']);
    });

    it('a signal aborted already is refused before it takes even a free turn; one aborted once its turn is taken does not end it', async () => {
      class Busy extends Error {}
      const lock = keyedLock({ refusal: () => new Busy('refused') });
      const job = new AbortController();
      job.abort('no reason given as an Error');
      let ran = false;
      await expect(lock.run('a', async () => { ran = true; }, undefined, job.signal)).rejects.toBeInstanceOf(Busy);
      expect(ran).toBe(false);
      expect(lock.size).toBe(0);
      const later = new AbortController();
      const g = gate();
      const taken = lock.run('b', async () => { await g.held; return 'ran to its end'; }, 60_000, later.signal);
      await until('the turn to be taken', () => lock.has('b'));
      later.abort(new Error('too late'));
      g.open();
      expect(await taken).toBe('ran to its end');
    });

    it('a wait limit past what a timer counts (Infinity) is no limit: the waiter is not refused at once, as Node runs such a timer, and runs once its turn comes', async () => {
      const lock = keyedLock();
      const g = gate();
      const held = lock.run('a', () => g.held);
      const forever = lock.run('a', async () => 'its turn came', Number.POSITIVE_INFINITY);
      const longer = lock.run('a', async () => 'and this one', 2 ** 31);
      // A waiter of 1 ms behind them is refused: a timer of 1 ms has run, which is what Node made of theirs.
      await expect(lock.run('a', async () => 'never', 1)).rejects.toThrow('It waited too long for its turn.');
      expect(lock.waiting('a')).toBe(2);
      g.open();
      await held;
      expect(await forever).toBe('its turn came');
      expect(await longer).toBe('and this one');
    });

    it('a wait limit that is no number (NaN) is no time left: refused once its timer runs, never run; on a free turn it is taken', async () => {
      const lock = keyedLock();
      const g = gate();
      const held = lock.run('a', () => g.held);
      let ran = false;
      await expect(lock.run('a', async () => { ran = true; }, Number(undefined))).rejects.toThrow('It waited too long for its turn.');
      await expect(lock.run('a', async () => { ran = true; }, Number.NaN)).rejects.toThrow('It waited too long for its turn.');
      expect(lock.waiting('a')).toBe(0);
      g.open();
      await held;
      expect(ran).toBe(false);
      expect(await lock.run('b', async () => 'free', Number.NaN)).toBe('free');
    });

    it('a waiter whose signal aborts after its turn came runs to its end, and is counted once', async () => {
      const before = queuesForTests();
      const lock = keyedLock();
      const g = gate(), running = gate(), done = gate();
      const held = lock.run('a', () => g.held);
      const job = new AbortController();
      const waiter = lock.run('a', async () => { running.open(); await done.held; return 'ran to its end'; }, 60_000, job.signal);
      expect(lock.waiting('a')).toBe(1);
      g.open();
      await held;
      await running.held;
      job.abort(new Error('too late'));
      done.open();
      expect(await waiter).toBe('ran to its end');
      await until('the key to be idle', () => lock.size === 0);
      expect(queuesForTests()).toEqual(before);
    });

    it('tryRun takes a free turn in the same step as its look, and on a held one answers undefined with nothing joining the line', async () => {
      const lock = keyedLock();
      let ran = false;
      const first = lock.tryRun('a', async () => { ran = true; return 'first'; });
      expect(first).toBeDefined();
      // Held from this step: a second try finds it so before the first has run.
      expect(lock.has('a')).toBe(true);
      expect(ran).toBe(false);
      expect(lock.tryRun('a', async () => 'second')).toBeUndefined();
      expect(lock.waiting('a')).toBe(0);
      const g = gate();
      const waiter = lock.run('a', () => g.held.then(() => 'waiter'));
      expect(lock.tryRun('a', async () => 'behind a waiter')).toBeUndefined();
      expect(await first).toBe('first');
      g.open();
      expect(await waiter).toBe('waiter');
      await until('the key to be free', () => !lock.has('a'));
      expect(await lock.tryRun('a', async () => 'free again')).toBe('free again');
    });

    it('close() refuses every waiter, with a limit or none, and every later run or try, a free key\'s too; turns taken run to their end; open() lets takes in again', async () => {
      class Stopping extends Error {}
      const lock = keyedLock();
      const ran: string[] = [];
      const g = gate();
      const held = lock.run('a', async () => { await g.held; ran.push('holder'); });
      const unlimited = lock.run('a', async () => { ran.push('unlimited'); });
      const limited = lock.run('a', async () => { ran.push('limited'); }, 60_000);
      lock.close(() => new Stopping('stopping'));
      await expect(unlimited).rejects.toBeInstanceOf(Stopping);
      await expect(limited).rejects.toBeInstanceOf(Stopping);
      expect(lock.waiting('a')).toBe(0);
      await expect(lock.run('free', async () => { ran.push('later run'); })).rejects.toBeInstanceOf(Stopping);
      await expect(lock.tryRun('free', async () => { ran.push('later try'); })!).rejects.toBeInstanceOf(Stopping);
      g.open();
      await held;
      expect(ran).toEqual(['holder']);
      lock.open();
      expect(await lock.run('free', async () => 'open again')).toBe('open again');
    });

    it('counts a waiter a signal or a close refused no more, and leaves none of their refusals unhandled', async () => {
      const seen: unknown[] = [];
      const note = (reason: unknown) => { seen.push(reason); };
      process.on('unhandledRejection', note);
      try {
        const before = queuesForTests();
        const lock = keyedLock();
        const g = gate();
        const held = lock.run('a', () => g.held);
        const job = new AbortController();
        lock.run('a', async () => 'never', undefined, job.signal);
        lock.run('a', async () => 'never');
        job.abort(new Error('stopped'));
        lock.close();
        lock.tryRun('b', async () => 'never');
        g.open();
        await held;
        await until('every key to be idle', () => lock.size === 0);
        // A turn of the event loop: a rejection left unhandled is reported by then.
        await new Promise((r) => setImmediate(r));
        expect(queuesForTests()).toEqual(before);
        expect(seen).toEqual([]);
      } finally { process.off('unhandledRejection', note); }
    });
  });

  describe('leaves no rejection unhandled', () => {
    const seen: unknown[] = [];
    const note = (reason: unknown) => { seen.push(reason); };
    afterEach(() => { process.off('unhandledRejection', note); seen.length = 0; });

    it('when callers drop the promises of a failure and of a waiter that gave up', async () => {
      process.on('unhandledRejection', note);
      const lock = keyedLock();
      const g = gate();
      lock.run('a', async () => { await g.held; throw new Error('the holder failed'); });
      lock.run('a', async () => 'gave up', 1);
      lock.run('a', async () => { throw new Error('the next failed too'); });
      lock.run('b', async () => 'never asked', 0);
      await settle();
      g.open();
      await settle();
      lock.run('a', async () => 'stopped', 60_000);
      lock.run('c', () => g.held);
      lock.run('c', async () => 'stopped', 60_000);
      lock.stop();
      await settle();
      expect(seen).toEqual([]);
      expect(lock.size).toBe(0);
    });
  });
});
