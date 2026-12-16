import type { Store } from './store.js';

export function agentOwnerId(store: Pick<Store, 'rawDb'>, id: string): string | undefined {
  return store.rawDb().prepare('SELECT owner_id FROM agents WHERE id = ?').pluck().get(id) as string | undefined;
}

/** The owner and the active operation as of the same SQLite read snapshot. */
export function agentWorkState(store: Pick<Store, 'rawDb' | 'activeOperationFor'>, id: string, requiredOwner?: string) {
  const db = store.rawDb();
  return db.transaction(() => {
    const ownerId = agentOwnerId(store, id);
    if (requiredOwner !== undefined && ownerId !== requiredOwner) return undefined;
    return ownerId === undefined ? undefined : { ownerId, operation: store.activeOperationFor(id) };
  })();
}
