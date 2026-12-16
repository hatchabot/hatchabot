import { expect, expectTypeOf, it } from 'vitest';
import type { AgentHoldKind, Store, OperationRow } from '../src/store/store.js';
import type { OpKind } from '../src/orchestrator/coordination/operations.js';
import { RECOVERY_AT_START } from '../src/orchestrator/lifecycle/operationsResume.js';

it('requires a startup rule for each writable kind', () => {
  expectTypeOf<keyof typeof RECOVERY_AT_START.operations>().toEqualTypeOf<OpKind>();
  expectTypeOf<keyof typeof RECOVERY_AT_START.holds>().toEqualTypeOf<AgentHoldKind>();
  // @ts-expect-error A release adding an operation must choose its recovery.
  expectTypeOf(RECOVERY_AT_START.operations).toMatchTypeOf<Record<OpKind | 'new-operation', unknown>>();
  // @ts-expect-error A release adding a hold must choose its recovery.
  expectTypeOf(RECOVERY_AT_START.holds).toMatchTypeOf<Record<AgentHoldKind | 'new-hold', unknown>>();
});


it('limits writers to registered kinds while keeping older and newer rows readable', () => {
  const write = (store: Store, row: OperationRow) => {
    // @ts-expect-error An unregistered operation needs a startup rule before it can be written.
    store.insertOperation({ ...row, kind: 'unregistered' });
  };
  expectTypeOf(write).toBeFunction();
  expectTypeOf<OperationRow['kind']>().toEqualTypeOf<string>();
});


it('names the conditional consumers of persisted manager restarts and setup purges', () => {
  expect(RECOVERY_AT_START.holds['ops-tools-restart'].leave).toMatch(/whileClosed.*closed/);
  expect(RECOVERY_AT_START.holds['setup-purged'].leave).toMatch(/sweepDockerHolds.*volume/);
});
