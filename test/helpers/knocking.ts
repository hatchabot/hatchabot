import type { MockProvider } from '../../src/providers/mockProvider.js';

/** Who is waiting at the bot: OpenClaw's pairing requests, as the pairing list reads them. */
export const knocking = (provider: MockProvider, requests: Array<{ id: string; code: string; meta?: Record<string, unknown> }>) => {
  provider.shellAnswers.set('pairingRequests', { code: 0, stdout: JSON.stringify({ requests }), stderr: '' });
};
