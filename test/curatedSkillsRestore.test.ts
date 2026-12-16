import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentArchiveName, recoverBackupRestore, restoreAgentFromBackup, resumeBackupRestore } from '../src/orchestrator/backups/backupFiles.js';
import { reapplyCurrentSettings } from '../src/orchestrator/provisioning/runtimeSpec.js';
import { SimulatedCrash } from '../src/orchestrator/coordination/operations.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

let directory: string;
const worlds: World[] = [];
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hatchabot-skill-restore-'));
  vi.stubEnv('HATCHABOT_BACKUP_DIR', directory);
});
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.f.close();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

async function fixture(before: string[] | undefined) {
  const w = await makeWorld();
  worlds.push(w);
  const id = await seedRunningAgent(w, { memory: 'before-restore' });
  const ref = w.store.getAgent(id)!.runtimeRef!;
  const date = '2026-11-01';
  mkdirSync(join(directory, date));
  writeFileSync(join(directory, date, agentArchiveName(ref)), 'backup-memory');
  w.store.setAgentCuratedSkills(id, ['gog']);
  w.store.setAgentCuratedSkillsApplied(id, before);
  return { w, id, ref, date, deps: { afterStart: () => {}, store: w.store, operations: quietOperations(w.store), provider: w.provider } };
}

function unreadableConfig(w: World) {
  vi.spyOn(w.provider, 'execShellOnVolume').mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'Unreadable config' });
}

function failVolumeRepair(w: World) {
  w.provider.execShellOnVolume = async () => ({ code: 1, stdout: '', stderr: 'isolated access repair failure' });
}

describe('skill apply metadata follows whole-volume backup restoration', () => {
  it('clears the old applied choice when a restored volume can only receive fallback access repairs', async () => {
    const { w, id, ref, date, deps } = await fixture(['gog']);
    await restoreAgentFromBackup({ ...deps, reapply: async () => {
      expect(w.store.getAgent(id)?.appliedCuratedSkills).toBeUndefined();
      throw new Error('isolated reapply failure');
    } }, id, date);
    expect(w.provider.stateStore.get(ref)?.toString()).toBe('backup-memory');
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', curatedSkills: ['gog'], appliedCuratedSkills: undefined });
    const view = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/skills`, headers: as(w.owner) });
    expect(view.json()).toMatchObject({ selected: ['gog'], applied: null, pending: true });
  });

  it('rolls back a pre-renewal backup when the current settings cannot be reapplied', async () => {
    const { w, id, ref, date, deps } = await fixture([]);
    const current = w.store.ensureGatewayAccess(id).token;
    const patch = w.provider.runtimes.get(ref)!.spec.workspace.configPatch;
    patch.gatewayToken = current;
    const restore = w.provider.importStateFromFile.bind(w.provider);
    vi.spyOn(w.provider, 'importStateFromFile').mockImplementation(async (...args) => {
      await restore(...args);
      patch.gatewayToken = w.provider.stateStore.get(ref)?.toString() === 'backup-memory' ? 'previous fixture' : current;
    });
    const start = w.provider.start.bind(w.provider);
    const started: boolean[] = [];
    vi.spyOn(w.provider, 'start').mockImplementation(async name => {
      started.push(patch.gatewayToken === current);
      await start(name);
    });
    await expect(restoreAgentFromBackup({ ...deps, reapply: async () => { throw new Error('source unavailable'); } }, id, date))
      .rejects.toThrow(/left as it was/);
    expect(started).toEqual([true]);
    expect(w.provider.stateStore.get(ref)?.toString()).toBe('before-restore');
  });

  it('holds a restore marked reapplied by an older writer if the saved key still belongs to the backup', async () => {
    const { w, id, date, deps } = await fixture([]);
    w.store.ensureGatewayAccess(id);
    w.provider.lastSpec!.workspace.configPatch.gatewayToken = 'backup credential';
    await expect(restoreAgentFromBackup({ ...deps, reapply: async () => { throw new SimulatedCrash(); } }, id, date))
      .rejects.toBeInstanceOf(SimulatedCrash);
    const op = w.store.listOperations([id])[0]!;
    w.store.updateOperation(op.id, { step: 'reapplied' });
    await resumeBackupRestore(deps, op.id);
    expect(w.store.getAgent(id)?.state).toBe('STOPPED');
    expect(w.store.getOperation(op.id)?.status).toBe('held');
  });

  it.each([false, true])('preserves token renewal when Restore reapplies identity settings (source unreadable %s)', async unreadable => {
    const { w, id, date, deps } = await fixture([]);
    const token = w.store.ensureGatewayAccess(id).token;
    const patch = w.provider.lastSpec!.workspace.configPatch;
    patch.gatewayToken = token;
    w.store.rawDb().prepare("UPDATE agents SET gateway_handover = 'check' WHERE id = ?").run(id);
    if (unreadable) {
      unreadableConfig(w);
      const roster = await w.f.inject({ url: '/v1/agents', headers: as(w.owner) });
      expect(roster.json()[0].gatewayTokenMayPredateAdoption).toBe(true);
      unreadableConfig(w);
    }
    await restoreAgentFromBackup({ ...deps, reapply: async () => {
      patch.console = { ownerIdentity: 'fixture', guestIdentities: [], trustedProxies: [] };
    } }, id, date);
    const roster = await w.f.inject({ url: '/v1/agents', headers: as(w.owner) });
    expect(roster.json()[0].gatewayTokenPredatesAdoption).toBe(true);
  });

  it('offers Put back when the reapplied config is unreadable on restart', async () => {
    const { w, id, ref, date, deps } = await fixture([]);
    w.provider.lastSpec!.workspace.configPatch.gatewayToken = w.store.ensureGatewayAccess(id).token;
    await expect(restoreAgentFromBackup({ ...deps, reapply: async () => { throw new SimulatedCrash(); } }, id, date))
      .rejects.toBeInstanceOf(SimulatedCrash);
    const op = w.store.listOperations([id])[0]!;
    w.store.updateOperation(op.id, { step: 'reapplied' });
    w.store.rawDb().prepare("UPDATE agents SET gateway_handover = 'check' WHERE id = ?").run(id);
    unreadableConfig(w);
    await resumeBackupRestore(deps, op.id);
    expect(w.store.getAgent(id)?.gatewayHandover).toBe('owed');
    expect(w.store.getOperation(op.id)?.recovery?.actions.map(a => a.action)).toContain('put-back');
    expect(w.store.getAgent(id)?.state).toBe('STOPPED');
    await recoverBackupRestore(deps, op.id, 'put-back');
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
    expect(w.provider.stateStore.get(ref)?.toString()).toBe('before-restore');
  });

  it('records a fresh applied choice only after the current configuration succeeds', async () => {
    const { w, id, date, deps } = await fixture(['gog']);
    w.store.setAgentCuratedSkills(id, []);
    await restoreAgentFromBackup({ ...deps, reapply: async () => {
      expect(w.store.getAgent(id)?.appliedCuratedSkills).toBeUndefined();
      await reapplyCurrentSettings({ opsDoor: NO_OPS_DOOR, ...deps, secrets: w.secrets, channel: w.channel }, id);
    } }, id, date);
    expect(w.store.getAgent(id)).toMatchObject({ curatedSkills: [], appliedCuratedSkills: [] });
  });

  for (const before of [undefined, [], ['gog']]) {
    it(`restores the prior ${JSON.stringify(before)} metadata when the safety volume is put back`, async () => {
      const { w, id, ref, date, deps } = await fixture(before);
      w.store.setAgentCuratedSkills(id, ['hatchabot-writing']);
      failVolumeRepair(w);
      await expect(restoreAgentFromBackup({ ...deps, reapply: async () => {
        // A configuration may succeed before a subsequent safety step fails.
        w.store.setAgentCuratedSkillsApplied(id, ['hatchabot-writing']);
        throw new Error('isolated reapply failure');
      } }, id, date)).rejects.toThrow(/left as it was/);
      expect(w.provider.stateStore.get(ref)?.toString()).toBe('before-restore');
      expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', curatedSkills: ['hatchabot-writing'], appliedCuratedSkills: before });
    });
  }

  it('keeps the applied choice unknown if both the restore and its safety rollback fail', async () => {
    const { w, id, date, deps } = await fixture(['gog']);
    w.provider.importStateFromFile = async () => { throw new Error('isolated partial extraction failure'); };
    await expect(restoreAgentFromBackup(deps, id, date)).rejects.toThrow(/could not be put back/);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', curatedSkills: ['gog'], appliedCuratedSkills: undefined });
  });

  it('clears a successfully reapplied choice if a later access scrub fails and the safety copy tears', async () => {
    const { w, id, ref, date, deps } = await fixture(['gog']);
    w.store.setAgentCuratedSkills(id, ['hatchabot-writing']);
    w.store.insertMembership({ id: 'revoked-seat', agentId: id, userId: 'removed-member', role: 'user', channelUserId: '4242', status: 'revoked' });
    const importFile = w.provider.importStateFromFile.bind(w.provider);
    let imports = 0;
    w.provider.importStateFromFile = async (runtime, path) => {
      if (++imports === 2) {
        w.provider.stateStore.set(runtime, Buffer.from('partial-safety-copy'));
        throw new Error('isolated partial safety extraction');
      }
      await importFile(runtime, path);
    };
    failVolumeRepair(w);
    await expect(restoreAgentFromBackup({ ...deps, reapply: async () => {
      await reapplyCurrentSettings({ opsDoor: NO_OPS_DOOR, ...deps, secrets: w.secrets, channel: w.channel }, id);
      expect(w.store.getAgent(id)?.appliedCuratedSkills).toEqual(['hatchabot-writing']);
    } }, id, date)).rejects.toThrow(/could not be put back/);
    expect(imports).toBe(2);
    expect(w.provider.stateStore.get(ref)?.toString()).toBe('partial-safety-copy');
    expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', curatedSkills: ['hatchabot-writing'], appliedCuratedSkills: undefined });
  });

  it.each(['put-back', 'finish'])('recovers skill metadata through the persisted %s choice', async (action) => {
    const { w, id, ref, date, deps } = await fixture([]);
    await expect(restoreAgentFromBackup({ ...deps, reapply: async () => { throw new SimulatedCrash(); } }, id, date)).rejects.toBeInstanceOf(SimulatedCrash);
    const op = w.store.listOperations([id])[0]!;
    expect(op.params.appliedCuratedSkillsBefore).toEqual([]);
    await resumeBackupRestore(deps, op.id);
    expect(w.store.getAgent(id)?.appliedCuratedSkills).toBeUndefined();
    await recoverBackupRestore(deps, op.id, action);
    expect(w.provider.stateStore.get(ref)?.toString()).toBe(action === 'put-back' ? 'before-restore' : 'backup-memory');
    expect(w.store.getAgent(id)).toMatchObject({ curatedSkills: ['gog'], appliedCuratedSkills: action === 'put-back' ? [] : undefined });
  });
});
