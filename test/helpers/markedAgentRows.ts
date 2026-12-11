import { vi } from 'vitest';
import type { Store } from '../../src/store/store.js';
import type { Agent } from '../../src/domain/types.js';

/** A property appended to a draft, and another on every row handed back to an agent view. */
export function markAgentRows(store: Store): void {
  const mark = (row: Agent) => ({ ...row, unreviewedRowField: 'future row detail' });
  const insert = store.insertAgent.bind(store);
  vi.spyOn(store, 'insertAgent').mockImplementation(row => {
    Object.assign(row, { unreviewedDraftField: 'future creation detail' });
    insert(row);
  });
  for (const method of ['getAgent', 'getOpsAgent'] as const) {
    const get = store[method].bind(store);
    vi.spyOn(store, method).mockImplementation(id => {
      const row = get(id);
      return row && mark(row);
    });
  }
  const list = store.listVisibleAgents.bind(store);
  vi.spyOn(store, 'listVisibleAgents').mockImplementation(viewer => list(viewer).map(mark));
  const all = store.listAllActiveAgents.bind(store);
  vi.spyOn(store, 'listAllActiveAgents').mockImplementation(() => all().map(mark));
}

export const futureAgentField = /unreviewedRowField|future row detail|unreviewedDraftField|future creation detail/;
