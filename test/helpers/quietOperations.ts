import { createOperationRecorder, type OperationRecorder } from '../../src/orchestrator/coordination/operations.js';
import type { Store } from '../../src/store/store.js';

/**
 * Who records a test's operations: its store, and a journal that keeps no
 * lines (HB-1654). A test that reads the journal makes its own recorder with
 * createOperationRecorder.
 */
export function quietOperations(store: Store): OperationRecorder {
  return createOperationRecorder(store, () => {});
}

/** A store and the quiet recorder over it, for a deps literal that makes its store inline. */
export function withQuietOperations(store: Store): { store: Store; operations: OperationRecorder } {
  return { store, operations: quietOperations(store) };
}
