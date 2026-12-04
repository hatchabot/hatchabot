import { describe, expect, it } from 'vitest';
import { createAgentBusy, type AgentBusyParts } from '../src/orchestrator/lifecycle/agentBusy.js';
import { markBusy } from '../src/orchestrator/coordination/busy.js';

/**
 * One answer for every notion of busy (HB-1622, src/orchestrator/lifecycle/agentBusy.ts):
 * the reservation and each of the parts it is handed answer alone, and an
 * agent none of them holds is free. Through the routes: test/registryRules.test.ts.
 */
describe('agentBusy', () => {
  const none = (): AgentBusyParts => ({
    store: { activeOperationFor: () => undefined },
    turnInFlight: () => false, recovering: () => false, queued: () => false, webChatTurn: () => false,
  });

  it('is free when nothing holds the agent', () => {
    expect(createAgentBusy(none())('a1')).toBe(false);
  });

  it('is busy for the reservation alone', () => {
    const busy = createAgentBusy(none());
    const release = markBusy('a1');
    try {
      expect(busy('a1')).toBe(true);
      expect(busy('a2')).toBe(false);
    } finally { release(); }
    expect(busy('a1')).toBe(false);
  });

  it('is busy for each part alone, for that agent only', () => {
    const only = (id: string) => (agentId: string) => agentId === id;
    const cases: Array<[string, Partial<AgentBusyParts>]> = [
      ['a turn in its conversation', { turnInFlight: only('a1') }],
      ['a Recover context slot', { recovering: only('a1') }],
      ['a setup or rebuild queued', { queued: only('a1') }],
      ['a web chat turn', { webChatTurn: only('a1') }],
      ['a long operation on disk', { store: { activeOperationFor: (id: string) => (id === 'a1' ? { id: 'op1' } : undefined) } as AgentBusyParts['store'] }],
    ];
    for (const [what, part] of cases) {
      const busy = createAgentBusy({ ...none(), ...part });
      expect(busy('a1'), what).toBe(true);
      expect(busy('a2'), what).toBe(false);
    }
  });
});
