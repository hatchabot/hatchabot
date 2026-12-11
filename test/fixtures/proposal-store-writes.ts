import type { ProposalsDeps } from '../../src/orchestrator/memory/proposals.js';

export function dismiss(s: ProposalsDeps['store'], master: string, id: string) {
  s.memoryProposals['resolveProposal'](master, id, 'dismissed');
}

type Waiting = ProposalsDeps['store']['memoryProposals'];
export function reopen(waiting: Waiting, master: string, id: string) {
  waiting[`reopenProposal`](master, id);
  return waiting.listProposals(master);
}

export function unrelated(s: { memoryProposals: { resolveProposal(master: string, id: string, status: string): boolean } }, master: string, id: string) {
  s.memoryProposals[`resolveProposal`](master, id, 'dismissed');
}
