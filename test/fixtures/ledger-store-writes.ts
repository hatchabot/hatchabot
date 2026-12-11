import type { GuardDeps } from '../../src/orchestrator/usage/modelLedger.js';

export function claim(s: GuardDeps['store'], id: string, card: string) {
  s.modelLedger['claimModelChangeGuard'](id, card);
}

type Ledger = GuardDeps['store']['modelLedger'];
export function claimAgain(ledger: Ledger, id: string, card: string) {
  ledger[`claimModelChangeGuard`](id, card);
  return ledger.listModelChanges({});
}

export function unrelated(s: { modelLedger: { claimModelChangeGuard(id: string, card: string): boolean } }, id: string, card: string) {
  s.modelLedger[`claimModelChangeGuard`](id, card);
}
