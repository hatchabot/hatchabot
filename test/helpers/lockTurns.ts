/**
 * Waits on the turns of the keyed locks and the runs of rounds() (HB-1631),
 * by the counts src/util/queues.ts keeps for tests (queuesForTests).
 *
 * A request that waits for another's turn (a class edit queued behind the
 * one under way, a save behind the AGENTS.md turn, an install behind the
 * row's) shows nothing outside: a test slept "long enough" for it to get
 * there, and on a loaded machine it had not. A check that something did
 * not happen waited the same way for it to have had the chance.
 */
import { queuesForTests } from '../../src/util/queues.js';
import { until } from './until.js';

/**
 * Taken before the request that is to wait is sent. `waitsOrEnds(what, p)`
 * then waits until more turns wait behind another than when it was taken, or
 * `p` (the request) has ended: one that did not wait for its turn is caught
 * by the test's own checks after, not by a wait that never ends.
 */
export function turnWatch(): { waitsOrEnds: (what: string, p: Promise<unknown>) => Promise<unknown> } {
  const before = queuesForTests().waiting;
  return {
    waitsOrEnds: (what, p) => {
      let ended = false;
      void p.then(() => { ended = true; }, () => { ended = true; });
      return until(what, () => ended || queuesForTests().waiting > before);
    },
  };
}

/** Until no keyed lock's turn and no run of rounds() is under way: whatever they had to do is done. */
export function queuesIdle(what: string): Promise<unknown> {
  return until(`nothing left under way (${what})`, () => {
    const q = queuesForTests();
    return q.turns === 0 && q.runs === 0;
  });
}
