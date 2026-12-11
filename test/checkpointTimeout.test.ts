import { expect, it, vi } from 'vitest';

it.each([
  [undefined, 180_000], ['12345', 12_345], ['', 0], ['-1', -1], ['bad', NaN],
] as const)('reads checkpoint timeout %s once at module load', async (raw, expected) => {
  vi.resetModules();
  try {
    vi.stubEnv('HATCHABOT_CHECKPOINT_TIMEOUT_MS', raw);
    const checkpoint = await import('../src/orchestrator/memory/checkpoint.js');
    vi.stubEnv('HATCHABOT_CHECKPOINT_TIMEOUT_MS', '42');
    expect(checkpoint.CHECKPOINT_TIMEOUT_MS).toBe(expected);
  } finally { vi.unstubAllEnvs(); }
});
