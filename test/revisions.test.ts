import { describe, expect, it } from 'vitest';
import { revisions } from '../src/util/queues.js';

/**
 * "Newest wins" per key (src/util/queues.ts, HB-1622): the hand-rolled
 * counters a request captured before a wait and compared after it became
 * this one check.
 */
describe('revisions', () => {
  it('a check stays current until a later begin on its key, and another key is not touched', () => {
    const revs = revisions();
    const first = revs.begin('a');
    const other = revs.begin('b');
    expect(first.current()).toBe(true);
    const second = revs.begin('a');
    expect(first.current()).toBe(false);
    expect(second.current()).toBe(true);
    expect(other.current()).toBe(true);
  });

  it('a bump makes every check on its key stale, and a later begin is current again', () => {
    const revs = revisions();
    const a = revs.begin('a');
    const b = revs.begin('b');
    revs.bump('a');
    expect(a.current()).toBe(false);
    expect(b.current()).toBe(true);
    expect(revs.begin('a').current()).toBe(true);
  });

  it('an older request that finishes last drops its result', async () => {
    const revs = revisions();
    let saved: string | undefined;
    const save = async (value: string, waitMs: number) => {
      const rev = revs.begin('agent-1');
      try {
        await new Promise((r) => setTimeout(r, waitMs));
        if (rev.current()) saved = value;
      } finally { rev.end(); }
    };
    await Promise.all([save('older', 20), save('newer', 1)]);
    expect(saved).toBe('newer');
    expect(revs.size).toBe(0);
  });

  it('forgets an idle key: once its newest check has ended, or a bump with none open', () => {
    const revs = revisions();
    const older = revs.begin('a');
    const newer = revs.begin('a');
    expect(revs.size).toBe(1);
    older.end(); // not the newest: the key stays for the newer
    expect(revs.size).toBe(1);
    expect(newer.current()).toBe(true);
    newer.end();
    expect(revs.size).toBe(0);
    expect(newer.current()).toBe(false);
    newer.end(); // again: nothing
    revs.bump('never-begun');
    revs.bump('a');
    expect(revs.size).toBe(0);
    const bumped = revs.begin('b');
    revs.bump('b');
    expect(revs.size).toBe(0);
    bumped.end();
    expect(revs.size).toBe(0);
  });

  it('an ended check\'s end does not forget a newer request on the key', () => {
    const revs = revisions();
    const first = revs.begin('a');
    const second = revs.begin('a');
    first.end();
    expect(second.current()).toBe(true);
    expect(revs.size).toBe(1);
  });
});
