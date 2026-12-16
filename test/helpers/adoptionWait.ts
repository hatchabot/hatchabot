import { expect } from 'vitest';
import type { Store } from '../../src/store/store.js';
import { AppShutdown } from '../../src/util/appShutdown.js';
import { gate } from '../support/patchWorld.js';

/** Arm after obtaining any credentials. The authentication callback upgrades its own reader. */
export function adoptionWait(store: Store) {
  const work = new AppShutdown(() => {});
  work.adoption = store.adoption;
  const reader = gate(), writer = gate();
  let armed = false;
  return {
    authenticated: async () => {
      if (!armed) return;
      const move = store.adoption.exclusive(() => {});
      writer.reach();
      await move;
    },
    async check<T>(ask: () => PromiseLike<T>) {
      armed = true;
      const active = work.request(() => reader.held);
      let answered = false;
      const response = Promise.resolve(ask()).then(r => { answered = true; return r; });
      try {
        await Promise.race([writer.reached, response.then(() => { throw Error('Authentication skipped adoption'); })]);
        await new Promise(resolve => setImmediate(resolve));
        expect(answered, 'response finished while an independent reader was active').toBe(false);
      } finally { reader.open(); await active; }
      return response;
    },
  };
}
