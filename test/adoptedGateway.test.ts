import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gatewayHealthReply } from './helpers/gatewayHealthReply.js';
import { seededGateway } from './helpers/seededGateway.js';
import { fixtureShell, shellWord } from './helpers/scriptEnv.js';
import { renderSeedScript } from '../src/openclaw/seedScript.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { SCHEMA_STEPS } from '../src/store/schemaVersion.js';
import { gatewaySeedDaemon, settleGatewayReplacement } from '../src/orchestrator/provisioning/adoptedGateway.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { LOCAL_OWNER } from '../src/domain/localOwner.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { moveAgentToHost } from '../src/orchestrator/transfer/moveHost.js';
import { consoleIdentity } from '../src/openclaw/consoleIdentity.js';
import { testWorld } from './helpers/testWorld.js';
import { beginOperation, newBootForTests, setStepHookForTests } from '../src/orchestrator/coordination/operations.js';
import { recoverOperation, resumeOperations } from '../src/orchestrator/lifecycle/operationsResume.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { quietOperations } from './helpers/quietOperations.js';
import { makeWorld, seedRunningAgent, as, type World } from './support/world.js';

afterEach(() => { setStepHookForTests(undefined); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const adopter = 'account-garden';

async function gateway(w: World, id: string, identity = false, owner = LOCAL_OWNER) {
  await seedRunningAgent(w, { id, slug: id, accountId: id, owner });
  const { token } = w.store.ensureGatewayAccess(id);
  const spec = w.provider.lastSpec!;
  spec.workspace.configPatch.gatewayToken = token;
  if (identity) spec.workspace.configPatch.console = { ownerIdentity: 'fixture', guestIdentities: [], trustedProxies: [] };
  await w.provider.provision(spec);
  await w.provider.start(w.store.getAgent(id)!.runtimeRef!);
  return token;
}

async function tiles(w: World) {
  const r = await w.f.inject({ url: '/v1/agents', headers: as(adopter) });
  expect(r.statusCode).toBe(200);
  return r.json() as { id: string; gatewayTokenPredatesAdoption?: boolean }[];
}

it('shows only the inherited token console, then Rebuild replaces its credential and clears the notice', async () => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    vi.stubEnv('HATCHABOT_CONSOLE_IDENTITY', 'off');
    const old = await gateway(w, 'garden');
    const identity = await gateway(w, 'pantry', true);
    w.store.pinFirstAccount(adopter);
    const unrelated = await gateway(w, 'study', false, adopter);
    const ref = w.store.getAgent('garden')!.runtimeRef!;
    await w.provider.stop(ref);
    w.store.setAgentState('garden', 'STOPPED');
    expect(w.store.adoptLocalOwnerData(adopter, LOCAL_OWNER, { pinned: true }).adopted).toBeGreaterThan(0);
    const flagged = async () => (await tiles(w)).filter(a => a.gatewayTokenPredatesAdoption).map(a => a.id);
    expect(await flagged()).toEqual(['garden']);
    const gate = w.routes!.services.consoles.gateway;
    const caller = gate.consoleCaller(adopter, 'garden')!;
    const previous = gate.consoleContext(caller.agent);
    expect(w.store.getAgent('garden')?.gatewayToken === old).toBe(true);
    const queue = w.routes!.services.lifecycle.queue;
    w.store.insertMembership({ id: 'member-seat', agentId: 'garden', userId: 'member', role: 'user', status: 'active' });
    // The machine owner's all-agents view includes other owners' agents.
    w.db!.prepare('UPDATE hosts SET owner_id = ? WHERE id = ?').run('machine-owner', 'h1');
    const responses: string[] = [];
    for (const [viewer, url] of [[adopter, '/v1/agents'], [adopter, '/v1/agents/garden'],
      ['member', '/v1/agents'], ['machine-owner', '/v1/agents?all=1']]) {
      const reply = await w.f.inject({ url, headers: as(viewer) });
      expect(reply.statusCode).toBe(200);
      const row = Array.isArray(reply.json()) ? reply.json().find((a: {id: string}) => a.id === 'garden') : reply.json();
      expect(row).toBeDefined();
      expect(row.gatewayTokenPredatesAdoption).toBe(viewer === adopter ? true : undefined);
      responses.push(reply.body);
      for (const [state, flag] of [['possibly-owed', 'gatewayTokenMayPredateAdoption'], ['verifying', 'gatewayTokenAwaitingVerification']]) {
        w.db!.prepare('UPDATE agents SET gateway_handover = ? WHERE id = ?').run(state, 'garden');
        const result = (await w.f.inject({ url, headers: as(viewer) })).json();
        const other = Array.isArray(result) ? result.find(a => a.id === 'garden') : result;
        expect(other[flag!]).toBe(viewer === adopter ? true : undefined);
      }
      w.db!.prepare("UPDATE agents SET gateway_handover = 'owed' WHERE id = 'garden'").run();
    }
    const posted = await w.f.inject({ method: 'POST', url: '/v1/agents/garden/rebuild', headers: as(adopter) });
    expect(posted.statusCode).toBe(202);
    responses.push(posted.body);
    await queue.inFlight('garden');
    const current = w.store.getAgent('garden')!;
    expect(current.state).toBe('RUNNING');
    responses.push(JSON.stringify(await tiles(w)), (await w.f.inject({ url: '/v1/agents/garden', headers: as(adopter) })).body);
    for (const key of [old, current.gatewayToken!]) expect(responses.some(body => body.includes(key))).toBe(false);
    expect(gate.consoleStillCurrent(adopter, caller, previous)).toBe(false);
    const reveal = await w.f.inject({ url: '/v1/agents/garden/gateway', headers: as(adopter) });
    expect(reveal.statusCode).toBe(200);
    expect(reveal.json().token === current.gatewayToken).toBe(true);
    expect(current.gatewayToken === old).toBe(false);
    expect(w.provider.runtimes.get(ref)?.spec?.workspace.configPatch.gatewayToken === current.gatewayToken).toBe(true);
    const instanceRef = w.provider.runtimes.get(ref)!.instanceRef!;
    expect(await w.provider.status(ref, true, { instanceRef, mode: 'token', value: old })).toMatchObject({ healthy: false });
    expect(await w.provider.status(ref, true, { instanceRef, mode: 'token', value: current.gatewayToken! })).toMatchObject({ gatewayAuthenticated: true });
    expect(await flagged()).toEqual([]);
    expect(w.store.getAgent('pantry')?.gatewayToken === identity).toBe(true);
    expect(w.store.getAgent('study')?.gatewayToken === unrelated).toBe(true);
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    expect(w.store.getAgent('garden')?.gatewayToken === current.gatewayToken).toBe(true);
  } finally { await w.f.close(); }
});

it.each(['before seed dispatch', 'before seed confirmation with the old config', 'after seed', 'after start', 'after start on a clone', 'after start with finish failure'])('reopens SQLite %s and reconciles the active token to the saved config', async cut => {
  const w = await makeWorld(LOCAL_OWNER);
  let db: Database.Database | undefined;
  try {
    const old = await gateway(w, 'garden');
    const ref = w.store.getAgent('garden')!.runtimeRef!;
    w.store.adoptLocalOwnerData(adopter);
    let machine = w.provider.runtimes.get(ref)!;
    const predecessorMachine = machine;
    const oldConfig = cut === 'before seed confirmation with the old config';
    const capture = () => {
      db = new Database(w.db!.serialize());
      machine = { ...w.provider.runtimes.get(ref)! };
    };
    if (cut === 'before seed dispatch') {
      const provision = w.provider.provision.bind(w.provider);
      w.provider.provision = spec => {
        capture();
        w.provider.provision = provision;
        return provision(spec);
      };
    }
    const start = w.provider.start.bind(w.provider);
    vi.spyOn(w.provider, 'start').mockImplementationOnce(async instance => {
      await start(instance);
      if (cut.startsWith('after start')) capture();
    });
    setStepHookForTests((_op, step) => {
      if (step !== '#gateway-seed-recorded' || (!oldConfig && cut !== 'after seed')) return;
      capture();
      // The interrupted daemon can still have the predecessor's disk contents at the first observation.
      if (oldConfig) machine = predecessorMachine;
    });
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    expect(db).toBeDefined();
    setStepHookForTests(undefined);
    const recovered = testWorld({ db: db!, machine: w });
    const store = recovered.store;
    w.provider.runtimes.set(ref, machine);
    if (oldConfig) {
      // A created writer may still receive its old Docker start. Its failed removal keeps both choices durable.
      const agent = store.getAgent('garden')!;
      const pending = () => db!.prepare("SELECT pending_gateway_token FROM agents WHERE id = 'garden'").pluck().get();
      const candidate = pending();
      expect(typeof candidate).toBe('string');
      w.provider.oneShots = { forgetVolumeWriters: () => {}, sweepOneShots: async () => 0, stopVolumeWriters: async () => 'created seed is still present' };
      await expect(settleGatewayReplacement(store, w.provider, agent, true)).rejects.toThrow(/still being written/);
      expect(pending() === candidate).toBe(true);
      w.provider.oneShots.stopVolumeWriters = async () => undefined;
      const daemon = await w.provider.daemonId();
      const identity = vi.spyOn(w.provider, 'daemonId');
      identity.mockRejectedValueOnce(new Error('unavailable'));
      await expect(settleGatewayReplacement(store, w.provider, agent, true)).rejects.toThrow(/daemon/);
      identity.mockResolvedValueOnce(daemon).mockResolvedValueOnce(daemon).mockResolvedValueOnce(daemon)
        .mockResolvedValueOnce('different during probe');
      await expect(settleGatewayReplacement(store, w.provider, agent, true)).rejects.toThrow(/changed during/);
      expect(pending() === candidate).toBe(true);
      identity.mockRestore();
    }
    const savedDaemon = () => store.rawDb().prepare("SELECT pending_gateway_daemon FROM agents WHERE id = 'garden'").pluck().get();
    const seededOn = savedDaemon();
    const beforeRestart = w.provider.execLog.length;
    if (cut.endsWith('clone')) {
      expect(typeof seededOn).toBe('string');
      w.provider.daemonId = async () => 'fixture clone';
    }
    if (cut.endsWith('failure')) vi.spyOn(store, 'dropCarriedMemorySeed').mockImplementationOnce(() => { throw new Error('fixture write failed'); });
    newBootForTests();
    await resumeOperations({ store, operations: quietOperations(store), secrets: w.secrets, channel: w.channel,
      providerForHost: () => w.provider, sleep: async () => {}, afterStart: () => {}, opsDoor: NO_OPS_DOOR });
    if (cut.endsWith('clone')) {
      expect(w.provider.execLog.slice(beforeRestart)).toEqual([]);
      expect(savedDaemon()).toBe(seededOn);
    }
    if (cut === 'after start') expect(savedDaemon()).toBeNull();
    const token = store.getAgent('garden')?.gatewayToken;
    expect(token === machine.spec?.workspace.configPatch.gatewayToken).toBe(true);
    expect(token === old).toBe(cut.startsWith('before seed'));
    expect(store.getAgent('garden')?.gatewayHandover).toBe(cut === 'after start' ? undefined : cut.startsWith('before seed') ? 'owed' : 'verifying');
    if (cut === 'after seed') {
      await recovered.register();
      const response = await recovered.f.inject({ url: '/v1/agents', headers: as(adopter) });
      expect(response.json()[0]).toHaveProperty('gatewayTokenAwaitingVerification', true);
      expect(response.json()[0]).not.toHaveProperty('gatewayTokenPredatesAdoption');
      const el = { addEventListener: () => {} };
      const notice = runInNewContext(readFileSync('web/app/home.js', 'utf8') + '\ngatewayHandoverNotice', {
        window: el, document: el, $: () => el, html: String.raw, registerActions: () => {}, registerPageHooks: () => {},
      });
      expect(notice(response.json()[0])).toBe('Rebuild issued a new gateway token. Its verification is still pending.');
    }
    if (cut.startsWith('before seed') || cut.endsWith('failure') || cut.endsWith('clone')) {
      if (cut.endsWith('failure')) expect(store.getAgent('garden')?.rebuildOnStart).toBeTruthy();
      const routes = await recovered.register();
      try {
        const retry = await recovered.f.inject({ method: 'POST', url: '/v1/agents/garden/provision', headers: as(adopter) });
        expect(retry.statusCode).toBe(202);
        await routes.services.lifecycle.queue.inFlight('garden');
        expect(store.getAgent('garden')?.state).toBe('RUNNING');
        expect(store.getAgent('garden')?.gatewayToken === token).toBe(false);
        expect(store.getAgent('garden')?.gatewayHandover).toBeUndefined();
      } finally { await recovered.f.close(); }
    } else await recovered.f.close();
    if (cut === 'after start') expect(store.listOperations(['garden'])[0]?.status).toBe('succeeded');
  } finally { db?.close(); await w.f.close(); }
});

it.each(['changed host', 'changed endpoint', 'replaced daemon', 'remote volume missing', 'original volume without container', 'retry rejects credential', 'retry hook changes saved key', 'legacy candidate', 'candidate from an older writer'])(
  'keeps an interrupted renewal owed after a restart with a %s, then Rebuild issues a fresh key', async change => {
    const w = await makeWorld(LOCAL_OWNER);
    let db: Database.Database | undefined;
    try {
      const old = await gateway(w, 'garden');
      w.store.adoptLocalOwnerData(adopter);
      setStepHookForTests((_op, step) => {
        if (step === '#gateway-seed-recorded') db = new Database(w.db!.serialize());
      });
      const queue = w.routes!.services.lifecycle.queue;
      expect(queue.kickRebuild('garden')).toBe(true);
      await queue.inFlight('garden');
      setStepHookForTests(undefined);
      const recovered = testWorld({ db: db!, machine: w });
      const { store } = recovered;
      const pending = () => store.rawDb().prepare("SELECT pending_gateway_token FROM agents WHERE id = 'garden'").pluck().get();
      if (change === 'candidate from an older writer') db!.prepare("UPDATE agents SET pending_gateway_token = 'other fixture candidate' WHERE id = 'garden'").run();
      const candidate = pending();
      expect(typeof candidate).toBe('string');
      if (change === 'changed host') {
        store.insertHost({ ...store.getHost('h1')!, id: 'h2' });
        db!.prepare("UPDATE agents SET host_id = 'h2' WHERE id = 'garden'").run();
      } else if (change === 'remote volume missing') {
        db!.prepare('UPDATE hosts SET settings = ? WHERE id = ?').run(JSON.stringify({ dockerHost: 'ssh://fixture-runner' }), 'h1');
        w.provider.context = 'replacement runner';
      } else if (change === 'changed endpoint' || change.startsWith('retry ') || change === 'original volume without container') w.provider.context = 'other-context';
      else if (change === 'replaced daemon') vi.spyOn(w.provider, 'daemonId').mockResolvedValue('other-daemon');
      else if (change === 'legacy candidate') db!.prepare("UPDATE agents SET pending_gateway_daemon = NULL WHERE id = 'garden'").run();

      const ref = store.getAgent('garden')!.runtimeRef!;
      const copy = w.provider.runtimes.get(ref)!;
      if (change === 'replaced daemon' || change === 'remote volume missing') {
        w.provider.runtimes.delete(ref);
        w.provider.goneVolumes.add(ref);
      }
      const stopVolumeWriters = vi.fn(async (): Promise<string | undefined> => undefined);
      w.provider.oneShots = { stopVolumeWriters, forgetVolumeWriters: () => {}, sweepOneShots: async () => 0 };
      const beforeRecovery = w.provider.execLog.length;
      newBootForTests();
      await resumeOperations({ store, operations: quietOperations(store), secrets: w.secrets, channel: w.channel,
        providerForHost: () => w.provider, afterStart: () => {}, opsDoor: NO_OPS_DOOR });
      expect(stopVolumeWriters).not.toHaveBeenCalled();
      expect(w.provider.execLog.slice(beforeRecovery).some(([kind]) => kind === 'sh-volume')).toBe(false);
      expect(pending() === candidate).toBe(true);
      expect(store.getAgent('garden')?.gatewayToken === old).toBe(true);
      expect(store.getAgent('garden')?.rebuildOnStart).toBeTruthy();
      if (change === 'replaced daemon') {
        // The owner restores the volume before Retry.
        w.provider.goneVolumes.delete(ref);
        w.provider.runtimes.set(ref, copy);
      }
      const routes = await recovered.register(change === 'remote volume missing'
        ? { remoteProviders: () => new Map([['h1:ssh://fixture-runner', w.provider]]) } : {});
      try {
        const roster = await recovered.f.inject({ url: '/v1/agents', headers: as(adopter) });
        expect(roster.json()[0]).toHaveProperty('gatewayTokenPredatesAdoption', true);
        const retry = async () => {
          const response = await recovered.f.inject({ method: 'POST', url: '/v1/agents/garden/provision', headers: as(adopter) });
          expect(response.statusCode).toBe(202);
          await routes.services.lifecycle.queue.inFlight('garden');
        };
        if (change === 'remote volume missing') {
          const last = w.provider.lastSpec;
          await retry();
          expect(w.provider.lastSpec === last).toBe(true);
          expect(pending() === candidate).toBe(true);
          expect(store.getAgent('garden')?.gatewayHandover).toBe('owed');
          w.provider.goneVolumes.delete(ref);
          w.provider.runtimes.set(ref, copy);
        }
        if (change === 'original volume without container') {
          w.provider.context = undefined;
          w.provider.runtimes.delete(ref);
          const beforeRetry = w.provider.execLog.length;
          const provision = w.provider.provision.bind(w.provider);
          w.provider.provision = spec => {
            expect(w.provider.execLog.slice(beforeRetry).some(([kind, script]) =>
              kind === 'sh-volume' && script?.includes('HB_GATEWAY_CREDENTIAL'))).toBe(false);
            expect(spec.omitSeedOutput).toBe(true);
            return provision(spec);
          };
        }
        if (change.startsWith('retry ')) {
          setStepHookForTests((_op, step) => {
            if (step !== 'hook-finished') return;
            const replacement = w.provider.runtimes.get(ref)!;
            if (change === 'retry rejects credential') replacement.runningGateway!.value = old;
            else replacement.spec.workspace.configPatch.gatewayToken = old;
          });
          await retry();
          const refused = store.getAgent('garden')!;
          expect(refused).toMatchObject({ state: 'FAILED', gatewayHandover: 'verifying' });
          expect(refused.stateReason).toContain(change === 'retry rejects credential'
            ? 'did not accept its new credential' : 'saved gateway settings changed');
          setStepHookForTests(undefined);
        }
        if (change === 'legacy candidate') {
          stopVolumeWriters.mockResolvedValueOnce('old writer still present');
          await retry();
          expect(pending() === candidate).toBe(true);
          expect(store.getAgent('garden')?.gatewayHandover).toBe('owed');
        }
        await retry();
        const agent = store.getAgent('garden')!;
        expect(agent.state, agent.stateReason).toBe('RUNNING');
        expect(agent.gatewayToken === old || agent.gatewayToken === candidate).toBe(false);
        expect(agent.gatewayHandover).toBeUndefined();
        expect(pending()).toBeNull();
        expect(stopVolumeWriters).toHaveBeenCalledWith(agent.runtimeRef, expect.any(Function));
      } finally { await recovered.f.close(); }
    } finally { db?.close(); await w.f.close(); }
  });

it.each(['boot', 'held operation retry'])('recovers a recorded seed with a missing container on %s and rebuilds on its saved volume', async entry => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    const agent = w.store.getAgent('garden')!;
    const ref = agent.runtimeRef!;
    const history = 'saved household history';
    w.provider.stateStore.set(ref, Buffer.from(history));
    const candidate = 'recorded fixture candidate';
    const daemon = await gatewaySeedDaemon(w.provider, agent, candidate);
    w.db!.prepare("UPDATE agents SET gateway_handover = 'owed', pending_gateway_token = ?, pending_gateway_daemon = ? WHERE id = 'garden'")
      .run(candidate, daemon);
    w.store.setAgentState('garden', 'REBUILDING');
    const operations = quietOperations(w.store);
    const op = beginOperation(operations, 'rebuild', 'garden', {});
    op.step('replacing', { buildRevision: op.id });
    w.provider.runtimes.delete(ref);
    expect(await w.provider.volumesThere([ref])).toEqual(new Set([ref]));
    const ctx = { ...w, operations, providerForHost: () => w.provider, afterStart: () => {}, opsDoor: NO_OPS_DOOR };
    const before = w.provider.execLog.length;
    if (entry === 'held operation retry') vi.spyOn(w.provider, 'daemonId').mockRejectedValueOnce(new Error('offline'));
    newBootForTests();
    await resumeOperations(ctx);
    if (entry === 'held operation retry') {
      expect(op.get()).toMatchObject({ status: 'held', recovery: { recommended: 'retry' } });
      await recoverOperation(ctx, op.id, 'retry');
    }
    expect(op.get()).toMatchObject({ status: 'failed', outcome: expect.stringContaining('gateway container is missing') });
    expect(w.store.getAgent('garden')).toMatchObject({ state: 'FAILED', gatewayHandover: 'owed', rebuildOnStart: expect.any(String) });
    expect(w.db!.prepare("SELECT pending_gateway_token FROM agents WHERE id = 'garden'").pluck().get() === candidate).toBe(true);
    expect(w.provider.execLog.slice(before).some(([kind]) => kind === 'sh-volume')).toBe(false);
    const retry = await w.f.inject({ method: 'POST', url: '/v1/agents/garden/provision', headers: as(adopter) });
    expect(retry.statusCode).toBe(202);
    await w.routes!.services.lifecycle.queue.inFlight('garden');
    const rebuilt = w.store.getAgent('garden')!;
    expect(rebuilt.state, rebuilt.stateReason).toBe('RUNNING');
    expect(rebuilt.gatewayToken === old || rebuilt.gatewayToken === candidate).toBe(false);
    expect(rebuilt.gatewayHandover).toBeUndefined();
    expect(w.provider.stateStore.get(ref)?.toString()).toBe(history);
  } finally { await w.f.close(); }
});

it.each(['at the seed check', 'after the seed check'])('retains a candidate when dispatch switches daemon %s and recovery returns to the first', async cut => {
  const w = await makeWorld(LOCAL_OWNER);
  let db: Database.Database | undefined;
  try {
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    const second = new MockProvider();
    let daemon = 'original';
    w.provider.daemonId = async () => daemon;
    w.provider.provision = async spec => {
      db = new Database(w.db!.serialize());
      if (cut === 'at the seed check') daemon = 'replacement';
      await spec.checkSeedDaemon?.();
      daemon = 'replacement';
      return second.provision(spec);
    };
    const queue = w.routes!.services.lifecycle.queue;
    queue.kickRebuild('garden');
    await queue.inFlight('garden');
    const candidate = db!.prepare("SELECT pending_gateway_token FROM agents WHERE id='garden'").pluck().get();
    expect(typeof candidate).toBe('string');
    if (cut === 'at the seed check') expect(second.lastSpec === undefined).toBe(true);
    else expect(second.lastSpec?.workspace.configPatch.gatewayToken === candidate).toBe(true);
    expect(w.db!.prepare("SELECT pending_gateway_daemon FROM agents WHERE id='garden'").pluck().get()).toBeNull();
    daemon = 'original';
    const recovered = testWorld({ db: db!, machine: w });
    try {
      newBootForTests();
      await resumeOperations({ ...w, store: recovered.store, operations: quietOperations(recovered.store),
        providerForHost: () => w.provider, afterStart: () => {}, opsDoor: NO_OPS_DOOR });
      expect(db!.prepare("SELECT pending_gateway_token FROM agents WHERE id='garden'").pluck().get() === candidate).toBe(true);
      expect(recovered.store.getAgent('garden')?.gatewayToken === old).toBe(true);
      expect(recovered.store.getAgent('garden')?.gatewayHandover).toBe('owed');
    } finally { await recovered.f.close(); }
  } finally { db?.close(); await w.f.close(); }
});

it('keeps a working predecessor running when its daemon cannot identify itself', async () => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    vi.spyOn(w.provider, 'daemonId').mockRejectedValueOnce(new Error('unavailable'));
    const queue = w.routes!.services.lifecycle.queue;
    queue.kickRebuild('garden');
    await queue.inFlight('garden');
    const agent = w.store.getAgent('garden')!;
    expect(agent).toMatchObject({ state: 'RUNNING', gatewayHandover: 'owed' });
    expect(agent.gatewayToken === old).toBe(true);
    expect((await w.provider.status(agent.runtimeRef!)).phase).toBe('running');
  } finally { await w.f.close(); }
});

it('tracks changes to the explicit Docker host and ignores local selectors for an explicit runner', async () => {
  const endpoint = (host?: string) => new LocalDockerProvider({ volumeEvent: () => {}, host }).dockerEndpoint();
  vi.stubEnv('DOCKER_CONTEXT', '');
  vi.stubEnv('DOCKER_HOST', 'unix:///fixture/one');
  const local = await endpoint(), runner = await endpoint('ssh://runner-one');
  vi.stubEnv('DOCKER_HOST', 'unix:///fixture/two');
  expect(await endpoint()).not.toBe(local);
  expect(await endpoint('ssh://runner-one')).toBe(runner);
  expect(await endpoint('ssh://runner-two')).not.toBe(runner);
});

it.each(['context endpoint', 'context inspection failure', 'writer listing', 'writer cleanup'])('settles on the recorded machine only, checking the %s', async change => {
  const w = await makeWorld(LOCAL_OWNER);
  const dir = mkdtempSync(join(tmpdir(), 'hb-runner-context-'));
  try {
    const old = await gateway(w, 'garden');
    const docker = join(dir, 'docker');
    // Its PATH is the one fixtureShell gives (HB-1915 review, 14), written in: the provider runs docker with the service's own
    // environment, and a folder worked out from the shim's own name split where its path had a colon.
    const shell = fixtureShell(dir, []);
    writeFileSync(docker, `#!/bin/sh
export HOME="\${0%/*}" PATH=${shellWord(shell.env.PATH!)}
printf '%s\\n' "$PATH" >> "$HOME/paths"
read -r machine < "$HOME/daemon"
case "$1 $2" in
  "info --format") echo "$machine" ;;
  "context inspect")
    [ "$#" = 5 ] && [ "$3" = --format ] && [ "$4" = '{{.Name}}|{{.Endpoints.docker.Host}}' ] && [ "$5" = household ] || exit 2
    if [ -f "$HOME/context-error" ]; then echo 'cannot open /home/fixture-operator/.docker/context' >&2; exit 1; fi
    read -r socket < "$HOME/socket"; echo "household|$socket" ;;
  "ps -a") ${change === 'writer listing' ? 'echo replacement > "$HOME/daemon";' : ''} echo "${'b'.repeat(64)}|created"; echo "${'c'.repeat(64)}|running" ;;
  "container inspect") echo "${'b'.repeat(64)}|true"; echo "${'c'.repeat(64)}|false" ;;
  "rm -f") echo "$*" > "$HOME/writer" ;;
  *) echo unexpected >> "$HOME/probes"; exit 1 ;;
esac
`, { mode: 0o700 });
    vi.stubEnv('DOCKER_CONTEXT', 'household');
    vi.stubEnv('DOCKER_HOST', '');
    const p = new LocalDockerProvider({ docker, volumeEvent: () => {}, env: shell.env });
    writeFileSync(join(dir, 'socket'), 'unix:///fixture/one\n');
    writeFileSync(join(dir, 'daemon'), 'original\n');
    writeFileSync(join(dir, 'writer'), 'present\n');
    writeFileSync(join(dir, 'probes'), '');
    const agent = w.store.getAgent('garden')!;
    const candidate = 'pending fixture';
    const fingerprint = await gatewaySeedDaemon(p, agent, candidate);
    // Each run of the shim had fixtureShell's PATH: one entry, the fixture's bin.
    const paths = readFileSync(join(dir, 'paths'), 'utf8').trim().split('\n');
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) expect(path).toBe(join(dir, 'bin'));
    expect(shell.env.PATH).toBe(join(dir, 'bin'));
    w.db!.prepare("UPDATE agents SET pending_gateway_token = ?, pending_gateway_daemon = ?, gateway_handover = 'owed' WHERE id = 'garden'").run(candidate, fingerprint);
    if (change === 'context inspection failure') {
      writeFileSync(join(dir, 'context-error'), '');
      w.store.setAgentState('garden', 'REBUILDING');
      const operations = quietOperations(w.store);
      const op = beginOperation(operations, 'rebuild', 'garden', {});
      op.step('replacing', { buildRevision: op.id });
      const log = vi.fn();
      newBootForTests();
      await resumeOperations({ ...w, operations, providerForHost: () => p, logFor: () => log,
        afterStart: () => {}, opsDoor: NO_OPS_DOOR });
      expect(op.get().status).toBe('held');
      expect(op.get().outcome).not.toContain('fixture-operator');
      expect(JSON.stringify(log.mock.calls)).not.toContain('fixture-operator');
      const diagnostic = 'The Docker context endpoint could not be identified.';
      expect(op.get().outcome).toContain(diagnostic);
      expect(log).toHaveBeenCalledWith('op.resume_failed', expect.objectContaining({ error: expect.stringContaining(diagnostic) }));
    } else if (change === 'context endpoint') {
      writeFileSync(join(dir, 'socket'), 'unix:///fixture/two\n');
      expect(await p.daemonId()).toBe('original');
      expect(await settleGatewayReplacement(w.store, p, agent, true)).toContain('original Docker daemon');
      expect(readFileSync(join(dir, 'daemon'), 'utf8').trim()).toBe('original');
    } else if (change === 'writer cleanup') {
      await p.stopVolumeWriters('docker://hatchabot-garden', async () => {
        expect(await p.daemonId()).toBe('original');
      });
      expect(readFileSync(join(dir, 'writer'), 'utf8').trim()).toBe('rm -f ' + 'b'.repeat(64));
      return;
    } else {
      await expect(settleGatewayReplacement(w.store, p, agent, true)).rejects.toThrow(/daemon changed/);
      expect(readFileSync(join(dir, 'daemon'), 'utf8').trim()).toBe('replacement');
    }
    expect(readFileSync(join(dir, 'writer'), 'utf8').trim()).toBe('present');
    expect(readFileSync(join(dir, 'probes'), 'utf8')).toBe('');
    expect(w.db!.prepare("SELECT pending_gateway_token FROM agents WHERE id='garden'").pluck().get() === candidate).toBe(true);
    expect(w.store.getAgent('garden')?.gatewayToken === old).toBe(true);
    expect(w.store.getAgent('garden')?.gatewayHandover).toBe('owed');
  } finally { await w.f.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('upgrades an interrupted step-142 renewal before recovery reads it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-renewal-upgrade-'));
  const path = join(dir, 'store.sqlite');
  const oldDb = new Database(path);
  const world = testWorld({ store: new Store(oldDb, SCHEMA_STEPS.slice(0, 142)), localOwner: LOCAL_OWNER });
  let reopened: Database.Database | undefined;
  try {
    expect(oldDb.pragma('user_version', { simple: true })).toBe(142);
    expect(oldDb.prepare("SELECT name FROM pragma_table_info('agents') WHERE name='pending_gateway_daemon'").get()).toBeUndefined();
    world.store.insertAIProfile({ id: 'p1', ownerId: adopter, name: 'Fixture', vendor: 'anthropic', kind: 'api_key', model: 'fixture', createdAt: 'now' });
    await seedRunningAgent({ ...world, owner: adopter }, { id: 'garden' });
    const { token } = world.store.ensureGatewayAccess('garden');
    oldDb.prepare("UPDATE agents SET state = 'REBUILDING', gateway_handover = 'owed', pending_gateway_token = 'pending fixture' WHERE id = 'garden'").run();
    world.store.insertOperation({ id: 'renewal', agentId: 'garden', hostId: 'h1', kind: 'rebuild', requestedAt: 'now', updatedAt: 'now', step: 'replacing', status: 'running', params: {}, bootId: 'earlier' });
    oldDb.close();
    reopened = new Database(path);
    const store = new Store(reopened);
    expect(reopened.prepare('SELECT additive FROM schema_steps WHERE step = 143').pluck().get()).toBe(1);
    const renewal = reopened.prepare("SELECT pending_gateway_token, pending_gateway_daemon FROM agents WHERE id = 'garden'");
    const legacy = { pending_gateway_token: 'pending fixture', pending_gateway_daemon: null };
    expect(renewal.get()).toEqual(legacy);
    expect(store.getAgent('garden')?.gatewayToken === token).toBe(true);
    expect(store.getAgent('garden')?.gatewayHandover).toBe('owed');
    newBootForTests();
    await resumeOperations({ ...world, channel: { kind: 'telegram', release: world.channel.release, provision: async () => { throw new Error('unexpected setup'); } }, store, operations: quietOperations(store), providerForHost: () => world.provider,
      afterStart: () => {}, opsDoor: NO_OPS_DOOR });
    expect(store.getOperation('renewal')?.status).toBe('failed');
    expect(store.getAgent('garden')).toMatchObject({ gatewayHandover: 'owed' });
    expect(store.getAgent('garden')?.gatewayToken === token).toBe(true);
    expect(renewal.get()).toEqual(legacy);
  } finally { if (oldDb.open) oldDb.close(); reopened?.close(); await world.f.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('refuses the old bearer at the rebuilt gateway and through the console relay', async () => {
  const w = await makeWorld(LOCAL_OWNER);
  const volume = mkdtempSync(join(tmpdir(), 'hb-gateway-config-'));
  let fixture: ReturnType<typeof seededGateway>;
  const server = createServer((req, res) => {
    const active = fixture.auth();
    const accepted = active.mode === 'token' && req.headers.authorization === `Bearer ${active.token}`;
    res.writeHead(accepted ? 200 : 401, { 'content-type': 'application/json' }).end('{}');
  });
  try {
    vi.stubEnv('HATCHABOT_CONSOLE_IDENTITY', 'off');
    const old = await gateway(w, 'garden');
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    w.db!.prepare('UPDATE agents SET gateway_port = ? WHERE id = ?').run(port, 'garden');
    fixture = seededGateway(volume, old);
    const make = w.provider.provision.bind(w.provider);
    vi.spyOn(w.provider, 'provision').mockImplementationOnce(async spec => {
      await fixture.provision(spec);
      return make(spec);
    });
    w.store.adoptLocalOwnerData(adopter);
    const relay = async (token: string) => (await w.f.inject({ url: '/v1/agents/garden/console-ui/api/users/self/avatar',
      headers: { ...as(adopter), authorization: `Bearer ${token}` } })).statusCode;
    const direct = async (token: string) => (await fetch(`http://127.0.0.1:${port}/api/users/self/avatar`,
      { headers: { authorization: `Bearer ${token}` } })).status;
    expect(await direct(old)).toBe(200);
    expect(await relay(old)).toBe(200);
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    expect(w.store.getAgent('garden')?.state).toBe('RUNNING');
    const fresh = w.store.getAgent('garden')!.gatewayToken!;
    expect(fresh === old).toBe(false);
    expect(fixture.auth().token === fresh).toBe(true);
    expect(await direct(old)).toBe(401);
    expect(await relay(old)).toBe(401);
    expect(await direct(fresh)).toBe(200);
    expect(await relay(fresh)).toBe(200);
  } finally {
    rmSync(volume, { recursive: true, force: true });
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await w.f.close();
  }
});

it('keeps the notice and stops a replacement whose public health is good but whose credential is refused', async () => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    const status = w.provider.status.bind(w.provider);
    vi.spyOn(w.provider, 'status').mockImplementation(async (ref, identify, credential) => {
      const result = await status(ref, identify);
      if (credential && result.phase === 'running') return { ...result, healthy: true };
      return result;
    });
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    const a = w.store.getAgent('garden')!;
    expect(a.state).toBe('FAILED');
    expect(a.stateReason).toContain('did not accept its new credential');
    expect(a.gatewayHandover).toBe('verifying');
    expect(await status(a.runtimeRef!)).toMatchObject({ phase: 'stopped' });
  } finally { await w.f.close(); }
});

it('uses the fresh credential for loopback authentication when Rebuild upgrades a token console to identities', async () => {
  const w = await makeWorld(LOCAL_OWNER);
  const root = mkdtempSync(join(tmpdir(), 'hb-rebuilt-config-'));
  try {
    vi.stubEnv('HATCHABOT_CONSOLE_IDENTITY', 'on');
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    w.store.insertMembership({ id: 'guest-seat', agentId: 'garden', userId: 'guest', role: 'user', status: 'active', webChat: true });
    w.provider.imageOpenclawVersion = '2026.9.6';
    const fixture = seededGateway(root, old);
    const make = w.provider.provision.bind(w.provider);
    vi.spyOn(w.provider, 'provision').mockImplementationOnce(async spec => {
      await fixture.provision(spec);
      return make(spec);
    });
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    const agent = w.store.getAgent('garden')!;
    const ref = agent.runtimeRef!;
    const rt = w.provider.runtimes.get(ref)!;
    expect(agent.state, agent.stateReason).toBe('RUNNING');
    expect(fixture.auth().mode).toBe('trusted-proxy');
    expect(fixture.auth().password === agent.gatewayToken).toBe(true);
    expect(fixture.auth().trustedProxy.allowUsers.includes(consoleIdentity(agent.gatewayToken!, 'guest', 'guest'))).toBe(true);
    expect(rt.spec.workspace.configPatch.console?.ownerIdentity === consoleIdentity(agent.gatewayToken!, 'owner', adopter)).toBe(true);
    expect(rt.spec.workspace.configPatch.console?.guestIdentities.includes(consoleIdentity(agent.gatewayToken!, 'guest', 'guest'))).toBe(true);
    expect(agent.gatewayToken === old).toBe(false);
    expect(await w.provider.status(ref, true, { instanceRef: rt.instanceRef!, mode: 'password', value: old })).toMatchObject({ healthy: false });
    expect(await w.provider.status(ref, true, { instanceRef: rt.instanceRef!, mode: 'password', value: agent.gatewayToken! })).toMatchObject({ gatewayAuthenticated: true });
    expect(agent.gatewayHandover).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); await w.f.close(); }
});

it.each(['different key', 'missing config'])('preserves the inherited key history with %s', async problem => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    const patch = w.provider.lastSpec!.workspace.configPatch;
    patch.gatewayToken = problem === 'different key' ? 'different fixture' : undefined;
    expect((await tiles(w))[0]?.gatewayTokenPredatesAdoption).toBe(true);
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    expect(w.store.getAgent('garden')?.gatewayToken === old).toBe(false);
    expect(w.store.getAgent('garden')?.state).toBe('RUNNING');
  } finally { await w.f.close(); }
});

it('can retry a failed seed over a mismatched config after the writer has gone', async () => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    w.provider.lastSpec!.workspace.configPatch.gatewayToken = 'different fixture';
    vi.spyOn(w.provider, 'provision').mockRejectedValueOnce(new Error('seed never wrote'));
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    expect(w.store.getAgent('garden')).toMatchObject({ state: 'FAILED', gatewayHandover: 'owed' });
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/garden/provision', headers: as(adopter) })).statusCode).toBe(202);
    await queue.inFlight('garden');
    expect(w.store.getAgent('garden')?.state).toBe('RUNNING');
    expect(w.store.getAgent('garden')?.gatewayToken === old).toBe(false);
  } finally { await w.f.close(); }
});

it('keeps an undated historical key qualified in the owner view through renewal', async () => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    w.db!.prepare("UPDATE agents SET gateway_handover = 'historical-check' WHERE id = 'garden'").run();
    const [flagged] = await tiles(w);
    expect(flagged).toHaveProperty('gatewayTokenMayPredateAdoption', true);
    expect(flagged).not.toHaveProperty('gatewayTokenPredatesAdoption');
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    expect(w.store.getAgent('garden')?.gatewayToken === old).toBe(false);
    expect((await tiles(w))[0]).not.toHaveProperty('gatewayTokenMayPredateAdoption');
  } finally { await w.f.close(); }
});

it.each(['STOPPED', 'FAILED'] as const)('seeds a fresh key on the confirmed empty volume of a %s agent without reading its lost config', async state => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    const ref = w.store.getAgent('garden')!.runtimeRef!;
    await w.provider.destroy(ref, { purge: true });
    if (state === 'FAILED') {
      const channel = w.store.getChannelForAgent('garden')!;
      w.store.deleteChannelForAgent('garden');
      w.channel.provision = vi.fn(async () => ({ ...channel, accountId: 'new-fixture-bot' }));
    }
    w.store.setAgentState('garden', state);
    w.store.setAgentHold('garden', 'docker-elsewhere', JSON.stringify({ was: state, at: 'now' }));
    const r = await w.f.inject({ method: 'POST', url: '/v1/agents/garden/rebuild-empty', headers: as(adopter), payload: { confirm: true } });
    expect(r.statusCode).toBe(202);
    await w.routes!.services.lifecycle.queue.inFlight('garden');
    const a = w.store.getAgent('garden')!;
    expect(a.state).toBe('RUNNING');
    if (state === 'FAILED') expect(w.store.getChannelForAgent('garden')?.accountId).toBe('new-fixture-bot');
    expect(a.gatewayToken === old).toBe(false);
    expect(a.gatewayHandover).toBeUndefined();
  } finally { await w.f.close(); }
});

it('honors a confirmed empty rebuild with a pending candidate after fencing its writers', async () => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    const ref = w.store.getAgent('garden')!.runtimeRef!;
    await w.provider.destroy(ref, { purge: true });
    w.store.setAgentWebOnly('garden', true);
    w.store.deleteChannelForAgent('garden');
    w.store.setAgentState('garden', 'FAILED');
    w.store.setAgentHold('garden', 'docker-elsewhere', JSON.stringify({ was: 'FAILED', at: 'now' }));
    const candidate = 'previous fixture candidate';
    w.db!.prepare("UPDATE agents SET gateway_handover = 'owed', pending_gateway_token = ? WHERE id = 'garden'").run(candidate);
    const pending = () => w.db!.prepare("SELECT pending_gateway_token FROM agents WHERE id = 'garden'").pluck().get();
    const writers = vi.fn(async (): Promise<string | undefined> => undefined).mockResolvedValueOnce('still writing');
    w.provider.oneShots = { stopVolumeWriters: writers, sweepOneShots: async () => 0, forgetVolumeWriters: () => {} };
    const confirm = async () => {
      const response = await w.f.inject({ method: 'POST', url: '/v1/agents/garden/rebuild-empty', headers: as(adopter), payload: { confirm: true } });
      expect(response.statusCode).toBe(202);
      await w.routes!.services.lifecycle.queue.inFlight('garden');
    };
    await confirm();
    expect(writers).toHaveBeenCalledTimes(1);
    expect(pending() === candidate).toBe(true);
    expect(await w.provider.volumesThere([ref])).toEqual(new Set());
    await confirm();
    const agent = w.store.getAgent('garden')!;
    expect(agent.state, agent.stateReason).toBe('RUNNING');
    expect(agent.gatewayToken === old || agent.gatewayToken === candidate).toBe(false);
    expect(pending()).toBeNull();
    expect(agent.gatewayHandover).toBeUndefined();
    expect(await w.provider.volumesThere([ref])).toEqual(new Set([ref]));
  } finally { await w.f.close(); }
});

it.each(['mode', 'key'])('keeps renewal owed if the rebuild hook changes the saved %s while the new gateway is running', async changed => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    vi.stubEnv('HATCHABOT_CONSOLE_IDENTITY', 'off');
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    let hooked = false;
    setStepHookForTests((_op, step) => {
      if (step !== 'hook-finished') return;
      hooked = true;
      const patch = w.provider.lastSpec!.workspace.configPatch;
      if (changed === 'key') patch.gatewayToken = old;
      else patch.console = { ownerIdentity: 'fixture owner', guestIdentities: [], trustedProxies: [] };
    });
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    expect(hooked).toBe(true);
    expect(w.store.getAgent('garden')).toMatchObject({ state: 'FAILED', gatewayHandover: 'verifying' });
    const agent = w.store.getAgent('garden')!;
    const ref = agent.runtimeRef!;
    const rt = w.provider.runtimes.get(ref)!;
    expect(rt.runningGateway?.value === agent.gatewayToken).toBe(true);
    expect(rt.phase).toBe('stopped');
    await w.provider.start(ref);
    expect(await w.provider.status(ref, true, { instanceRef: rt.instanceRef!, mode: 'token', value: agent.gatewayToken! })).toMatchObject({ healthy: false });
  } finally { await w.f.close(); }
});

it.each([false, true])('masks both seed credentials and a distinct on-disk key in the failed rebuild event and journal (retry %s)', async retry => {
  const w = await makeWorld(LOCAL_OWNER);
  const dir = mkdtempSync(join(tmpdir(), 'hb-seed-diagnostic-'));
  try {
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    const queue = w.routes!.services.lifecycle.queue;
    if (retry) {
      setStepHookForTests((_op, step) => {
        if (step === 'hook-finished') w.provider.lastSpec!.workspace.configPatch.gatewayToken = old;
      });
      expect(queue.kickRebuild('garden')).toBe(true);
      await queue.inFlight('garden');
      expect(w.store.getAgent('garden')?.state).toBe('FAILED');
      setStepHookForTests(undefined);
    }
    const stored = w.store.getAgent('garden')!.gatewayToken!;
    expect(stored === old).toBe(!retry);
    let candidate = '';
    const log = vi.spyOn(w.f.log, 'info');
    vi.spyOn(w.provider, 'provision').mockImplementationOnce(async spec => {
      candidate = spec.workspace.configPatch.gatewayToken!;
      const docker = join(dir, 'fixture-docker');
      writeFileSync(join(dir, 'diagnostic'), 'fixture diagnostic ' + old + ' ' + stored + ' ' + candidate, { mode: 0o600 });
      // fixtureShell's PATH written into the shim (HB-1915 review, 14): its cat is the one in the fixture's bin.
      const shell = fixtureShell(dir, ['cat']);
      writeFileSync(docker, `#!/bin/sh\nexport HOME="\${0%/*}" PATH=${shellWord(shell.env.PATH!)}\ncommand -v cat >> "$HOME/resolved"\ncase "$*" in *seed.sh*) cat >/dev/null; cat "$HOME/diagnostic" >&2; exit 1 ;; esac\nexit 0\n`, { mode: 0o700 });
      const provider = new LocalDockerProvider({ docker, image: 'fixture', volumeEvent: () => {}, env: shell.env });
      return provider.provision({ ...spec, renderSeedScript, previousRef: 'docker://hatchabot-garden' });
    });
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    const event = JSON.stringify(w.store.listEvents(['garden'], 100).find(e => e.event === 'rebuild.failed'));
    expect(candidate && candidate !== stored && candidate !== old).toBe(true);
    // The shim's cat was the fixture's, found on the PATH fixtureShell gave it.
    const resolved = readFileSync(join(dir, 'resolved'), 'utf8').trim().split('\n');
    expect(resolved.length).toBeGreaterThan(0);
    for (const cat of resolved) expect(cat).toBe(join(dir, 'bin', 'cat'));
    expect(event.includes('fixture diagnostic')).toBe(!retry);
    expect(JSON.stringify(log.mock.calls).includes('fixture diagnostic')).toBe(!retry);
    const activity = await w.f.inject({ url: '/v1/events?agentId=garden', headers: as(adopter) });
    expect(activity.statusCode).toBe(200);
    expect(activity.body).toContain('rebuild.failed');
    for (const value of [old, stored, candidate]) {
      expect(activity.body.includes(value)).toBe(false);
      expect(event.includes(value)).toBe(false);
      expect(JSON.stringify(log.mock.calls).includes(value)).toBe(false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); await w.f.close(); }
});

it('checks the source before a Move switches console mode ahead of the first roster read', async () => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    vi.stubEnv('HATCHABOT_CONSOLE_IDENTITY', 'on');
    const old = await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    w.store.insertHost({ id: 'runner', ownerId: adopter, kind: 'cloud', provider: 'runner', name: 'Runner', settings: {}, createdAt: 'now' });
    const target = new MockProvider();
    w.providers.set('runner', target);
    target.imageOpenclawVersion = '2026.9.6';
    target.daemonId = async () => 'fixture-runner';
    await moveAgentToHost({ ...w, source: w.provider, target, opsDoor: NO_OPS_DOOR, operations: quietOperations(w.store),
      sleep: async () => {}, afterStart: () => {} }, 'garden', 'runner');
    expect(target.lastSpec?.workspace.configPatch.console).toBeDefined();
    expect(w.store.getAgent('garden')?.gatewayToken === old).toBe(true);
    expect((await tiles(w))[0]?.gatewayTokenPredatesAdoption).toBe(true);
  } finally { await w.f.close(); }
});

// 60: a gateway that is away for a minute as the rebuild ends (HB-2098).
it.each([['lost reply', 1], ['retryable refusal', 1], ['lost reply', 60]] as const)('retries a %s against the same replacement (%i)', async (reason, times) => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    const instances: string[] = [];
    const status = w.provider.status.bind(w.provider);
    vi.spyOn(w.provider, 'status').mockImplementation(async (ref, identify, credential) => {
      if (credential) {
        instances.push(credential.instanceRef);
        if (reason === 'lost reply' && instances.length <= times) return { phase: 'unknown' };
        const reply = instances.length <= times
          ? { ok: false, error: { code: 'RATE_LIMITED', retryable: true, message: 'unauthorized: temporarily limited' } }
          : { ok: true, payload: { type: 'hello-ok' } };
        const exit = gatewayHealthReply(credential, reply);
        if (exit === 1) return { phase: 'unknown' };
        if (exit !== 0) return { phase: 'running', instanceRef: credential.instanceRef, healthy: false };
      }
      return status(ref, identify, credential);
    });
    const queue = w.routes!.services.lifecycle.queue;
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      expect(queue.kickRebuild('garden')).toBe(true);
      let over = false;
      void queue.inFlight('garden')!.then(() => { over = true; });
      while (!over) await vi.advanceTimersByTimeAsync(1000);
    } finally { vi.useRealTimers(); }
    expect(instances).toHaveLength(times + 1);
    expect(new Set(instances).size).toBe(1);
    expect(w.store.getAgent('garden')?.state).toBe('RUNNING');
    expect(w.store.getAgent('garden')?.gatewayHandover).toBeUndefined();
  } finally { await w.f.close(); }
});
