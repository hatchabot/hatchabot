/**
 * The operation journal has an owner (HB-1654): the recorder a process
 * makes over its store and its log, handed to all that begin an operation,
 * mark one interrupted at a restart, and settle one. Until HB-1654 the
 * journal was set once on the operations module (setOperationJournal), so
 * two instances in one process wrote into whichever was set last, and an
 * operation begun where nothing had set it wrote its lines nowhere.
 */
import { describe, expect, it } from 'vitest';
import { beginOperation, createOperationRecorder, markInterrupted, newBootForTests, type OperationRecorder } from '../src/orchestrator/coordination/operations.js';
import { createOperationsResume } from '../src/orchestrator/lifecycle/operationsResume.js';
import { fresh } from './helpers/oneAgentStore.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import type { Store } from '../src/store/store.js';
import { testWorld } from './helpers/testWorld.js';

interface Line { event: string; op: unknown }

/** One instance: its own store and the journal its recorder writes to. */
function instance() {
  const store = fresh();
  const lines: Line[] = [];
  const operations = createOperationRecorder(store, (event, detail) => { lines.push({ event, op: detail.op }); });
  return { store, operations, lines };
}

/** The recovery as the process builds it, over this store and recorder (nothing it reaches is used by a machine's image copy). */
function recovery({ store, operations }: { store: Store; operations: OperationRecorder }) {
  const unused = () => { throw new Error('not reached by an image copy'); };
  return createOperationsResume({
    withCoreFilesTurn: (_id, change) => change(),
    store, operations, opsDoor: NO_OPS_DOOR,
    secrets: { get: async () => undefined, put: async () => {}, delete: async () => {} } as never,
    channel: {} as never,
    providerFor: unused, trace: () => () => {}, kickRebuild: () => false, afterRebuild: () => {},
    appDepsOf: unused, afterStart: () => {}, startStopped: unused,
  });
}

/** An image copy to this machine, recorded as it begins (an operation with no agent: its lines are the journal's only). */
const imageCopy = (operations: OperationRecorder) =>
  beginOperation(operations, 'install-image', null, { image: 'hatchabot-runtime:made-up', host: 'box' }, { hostId: 'h1' });

describe('the operation journal is the recorder it was given (HB-1654)', () => {
  it('sees an operation begin, a restart mark it interrupted and the boot settle it, through its own recorder only', async () => {
    const a = instance();
    const b = instance();
    const first = imageCopy(a.operations);
    const other = imageCopy(b.operations);
    first.step('pulled');
    expect(a.lines).toEqual([{ event: 'op.started', op: first.id }, { event: 'op.step', op: first.id }]);
    expect(b.lines).toEqual([{ event: 'op.started', op: other.id }]);

    // A new process: each running row from the last one is interrupted, in its own journal.
    newBootForTests();
    expect(markInterrupted(a.operations).map((op) => op.id)).toEqual([first.id]);
    expect(a.lines.at(-1)).toEqual({ event: 'op.interrupted', op: first.id });
    expect(b.lines).toEqual([{ event: 'op.started', op: other.id }]);

    // The boot's pass settles it: an image copy cut off is failed, with Install again.
    await recovery(a).start().all;
    expect(a.store.getOperation(first.id)?.status).toBe('failed');
    expect(a.lines.at(-1)).toEqual({ event: 'op.failed', op: first.id });
    expect(b.lines.map((l) => l.event)).toEqual(['op.started']);

    await recovery(b).start().all;
    expect(b.lines.map((l) => l.event)).toEqual(['op.started', 'op.interrupted', 'op.failed']);
    expect(b.lines.every((l) => l.op === other.id)).toBe(true);
    expect(a.lines.every((l) => l.op === first.id)).toBe(true);
  });

  it("sees the owner's choice on a held operation through the recorder recovery was built with", async () => {
    const a = instance();
    const b = instance();
    const held = imageCopy(a.operations);
    held.hold('The image copy was cut off.', { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' });
    expect(a.lines.map((l) => l.event)).toEqual(['op.started', 'op.held']);

    // "Try again" runs its restart rule, which fails an image copy: written by the recovery's recorder.
    await recovery(a).recover(held.id, 'retry');
    expect(a.lines.map((l) => l.event)).toEqual(['op.started', 'op.held', 'op.failed']);
    expect(b.lines).toEqual([]);
  });

  it('keeps no journal of its own: two recorders over one store each write to theirs', () => {
    const store = fresh();
    const one: string[] = [];
    const two: string[] = [];
    const first = createOperationRecorder(store, (event) => { one.push(event); });
    const second = createOperationRecorder(store, (event) => { two.push(event); });
    imageCopy(first).done('Copied.');
    expect(one).toEqual(['op.started', 'op.done']);
    expect(two).toEqual([]);
    imageCopy(second).fail('No room on the machine.');
    expect(one).toEqual(['op.started', 'op.done']);
    expect(two).toEqual(['op.started', 'op.failed']);
  });

  it("the routes record over their own store, into the journal the boot hands them, and settle the last process's operations there", async () => {
    const w = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
    w.store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    // An image copy the last process left running, marked interrupted by this boot's own recorder.
    const cut = imageCopy(createOperationRecorder(w.store, () => {}));
    newBootForTests();
    const boot: Line[] = [];
    const operationJournal = (event: string, detail: Record<string, unknown>) => { boot.push({ event, op: detail.op }); };
    markInterrupted(createOperationRecorder(w.store, operationJournal));
    const routes = await w.register({ channel: { kind: 'telegram', pool: { owns: () => false } } as never, operationJournal });
    try {
      await routes.resumeOperations();
      expect(w.store.getOperation(cut.id)?.status).toBe('failed');
      expect(boot).toEqual([{ event: 'op.interrupted', op: cut.id }, { event: 'op.failed', op: cut.id }]);
    } finally { await w.f.close(); }
  });
});
