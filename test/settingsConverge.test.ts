import { describe, expect, it, vi } from 'vitest';
import { busyWaiters, heldFor, markBusy } from '../src/orchestrator/coordination/busy.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';
import { DOCS_SYNC_READ } from './helpers/agentsMdReads.js';

/** The profile sync and model retry wake together, then contend for the same agent again. */
describe('settings saved while an agent is busy (HB-1408, HB-1410)', () => {
  it('applies the latest profile and model after the profile sync holds the agent a second time', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const before = 'claude-opus-4-8', first = 'claude-haiku-4-5', latest = 'claude-sonnet-5';
    w.store.setAIProfileModels('p1', [first, latest]);
    w.store.setAgentApplied(id, 'p1', before);
    let contents = '# Playbook\n\nThe agent helps the Example household.\n';
    let entered!: () => void, releaseDocs!: () => void;
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    const docsGate = new Promise<void>((resolve) => { releaseDocs = resolve; });
    const shell = w.provider.execShell.bind(w.provider);
    w.provider.execShell = async (ref, script, opts) => {
      if (DOCS_SYNC_READ.test(script)) {
        entered();
        await docsGate;
        return { code: 0, stdout: contents, stderr: '' };
      }
      const encoded = /echo "([A-Za-z0-9+/=]+)" \| base64 -d >&3; ours "\$T"; mv -fT -- "[^"]*\/AGENTS\.md"/.exec(script)?.[1];
      if (encoded) {
        contents = Buffer.from(encoded, 'base64').toString();
        return { code: 0, stdout: '', stderr: '' };
      }
      return shell(ref, script, opts);
    };
    const releaseBusy = markBusy(id, 'file-save');
    try {
      for (const content of ['The Example household grows herbs.', 'The Example household grows vegetables.']) {
        const saved = await w.f.inject({ method: 'PUT', url: '/v1/operator-profile', headers: as(), payload: { content } });
        expect(saved.statusCode, saved.body).toBe(202);
      }
      // Register the profile waits before the model waits: on release the
      // docs sync deterministically owns the next reservation.
      await vi.waitFor(() => expect(busyWaiters(id)).toBeGreaterThan(0), { timeout: 5000 });
      for (const model of [first, latest]) {
        const saved = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/model`, headers: as(), payload: { model } });
        expect(saved.statusCode, saved.body).toBe(200);
        expect(saved.json().live).toBe(false);
      }
      expect(w.store.agentHold(id, 'docs-sync')).toBeDefined();
      expect(w.store.agentHold(id, 'model-apply')).toBeDefined();
      releaseBusy();
      await reading;
      expect(heldFor(id)).toBe('docs-sync');
      await vi.waitFor(() => expect(busyWaiters(id)).toBeGreaterThan(0), { timeout: 5000 });
      expect(w.provider.execLog.filter((args) => args[0] === 'models' && args[1] === 'set')).toEqual([]);
      expect(w.store.getAgent(id)?.appliedModel).toBe(before);
      releaseDocs();
      await vi.waitFor(() => {
        expect(w.store.agentHold(id, 'docs-sync')).toBeUndefined();
        expect(w.store.agentHold(id, 'model-apply')).toBeUndefined();
        expect(w.store.getAgent(id)?.appliedModel).toBe(latest);
      }, { timeout: 5000 });
      expect(contents).toContain('The Example household grows vegetables.');
      expect(contents).not.toContain('The Example household grows herbs.');
      expect(w.provider.execLog.filter((args) => args[0] === 'models' && args[1] === 'set').map((args) => args[2])).toEqual([`anthropic/${latest}`]);
    } finally {
      releaseBusy();
      releaseDocs();
      w.routes?.stop();
      await w.f.close();
    }
  });
});
