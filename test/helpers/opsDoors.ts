import type { OpsDoor } from '../../src/ops/opsServer.js';

/** The management agents' door for a test's build of one: opens nowhere, and answers with this address (HB-1654). */
export function fixtureOpsDoor(at: { host: string; port: number } = { host: '127.0.0.1', port: 12345 }): OpsDoor {
  return { open: async () => at };
}

