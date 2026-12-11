import type { InboxDeps } from '../../src/orchestrator/transfer/inbox.js';
import type { Store } from '../../src/store/store.js';

export function reopen(shares: Store['inbox'], id: string, claim: string) {
  shares['reopenShare'](id, claim);
}

export function settleByTemplateKey(pending: InboxDeps['store'], id: string, owner: string) {
  pending[`setShareStatus`](id, 'dismissed', owner);
}
