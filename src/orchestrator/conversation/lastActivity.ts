import type { Agent } from '../../domain/types.js';
import type { Store } from '../../store/store.js';

/**
 * When an agent was last active in the widest sense, for the home screen's
 * Activity order and view: the newest of its last conversation, the last line
 * on its timeline (a rebuild, a sleep, a wake, a change to its settings) and
 * its creation. Its conversations alone ("last said something", which the
 * idle badge and the sleep sweep go by) left an agent just rebuilt or woken
 * where it stood. A conversation read that fails counts as none: the rest
 * still orders it.
 */
export function lastActivityOf(store: Pick<Store, 'lastEventAt'>, lastActiveFor: (a: Agent) => Promise<string | undefined>) {
  return async (a: Agent): Promise<string | undefined> => {
    const said = await lastActiveFor(a).catch(() => undefined);
    let newest: string | undefined;
    for (const at of [said, store.lastEventAt(a.id), a.createdAt]) {
      const ms = Date.parse(at ?? '');
      if (Number.isFinite(ms) && (newest === undefined || ms > Date.parse(newest))) newest = new Date(ms).toISOString();
    }
    return newest;
  };
}
