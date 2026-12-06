import { describe, it, expect } from 'vitest';
import { runPostureSweep } from '../src/orchestrator/health/posture.js';
import { world } from './helpers/usageWorld.js';

/** The security posture sweep (runPostureSweep): what it logs, and when not again. */

describe('the posture sweep', () => {
  it('does not log the same change again after a restart the same day', async () => {
    const { store } = await world();
    const logged: string[] = [];
    const log = (e: string) => { logged.push(e); };
    runPostureSweep(store, { authMode: 'password', log });
    const first = logged.length;
    expect(first).toBeGreaterThan(0); // the first sweep of the day reports what it found
    runPostureSweep(store, { authMode: 'password', log });
    expect(logged.length).toBe(first);
  });
});
