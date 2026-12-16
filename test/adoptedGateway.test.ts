import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gatewayHealthReply } from './helpers/gatewayHealthReply.js';
import { seededGateway } from './helpers/seededGateway.js';
import { fixtureShell } from './helpers/scriptEnv.js';
import { renderSeedScript } from '../src/openclaw/seedScript.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { settleGatewayReplacement } from '../src/orchestrator/provisioning/adoptedGateway.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { LOCAL_OWNER } from '../src/domain/localOwner.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { moveAgentToHost } from '../src/orchestrator/transfer/moveHost.js';
import { consoleIdentity } from '../src/openclaw/consoleIdentity.js';
import { testWorld } from './helpers/testWorld.js';
import { newBootForTests, setStepHookForTests } from '../src/orchestrator/coordination/operations.js';
import { resumeOperations } from '../src/orchestrator/lifecycle/operationsResume.js';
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

it.each(['before seed', 'after seed', 'after start', 'after start with finish failure'])('reopens SQLite %s and reconciles the active token to the saved config', async cut => {
  const w = await makeWorld(LOCAL_OWNER);
  let db: Database.Database | undefined;
  try {
    const old = await gateway(w, 'garden');
    const ref = w.store.getAgent('garden')!.runtimeRef!;
    w.store.adoptLocalOwnerData(adopter);
    const make = w.provider.provision.bind(w.provider);
    let machine = w.provider.runtimes.get(ref)!;
    const capture = () => {
      db = new Database(w.db!.serialize());
      machine = { ...w.provider.runtimes.get(ref)! };
    };
    const start = w.provider.start.bind(w.provider);
    vi.spyOn(w.provider, 'start').mockImplementationOnce(async instance => {
      await start(instance);
      if (cut.startsWith('after start')) capture();
    });
    vi.spyOn(w.provider, 'provision').mockImplementationOnce(async spec => {
      if (cut === 'before seed') capture();
      const made = await make(spec);
      if (cut === 'after seed') capture();
      return made;
    });
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    expect(db).toBeDefined();
    const recovered = testWorld({ db: db!, machine: w });
    const store = recovered.store;
    w.provider.runtimes.set(ref, machine);
    if (cut === 'before seed') {
      // A created writer may still receive its old Docker start. Its failed removal keeps both choices durable.
      const agent = store.getAgent('garden')!;
      const pending = () => db!.prepare("SELECT pending_gateway_token FROM agents WHERE id = 'garden'").pluck().get();
      const candidate = pending();
      expect(typeof candidate).toBe('string');
      w.provider.oneShots = { forgetVolumeWriters: () => {}, sweepOneShots: async () => 0, stopVolumeWriters: async () => 'created seed is still present' };
      await expect(settleGatewayReplacement(store, w.provider, agent, true)).rejects.toThrow(/still being written/);
      expect(pending() === candidate).toBe(true);
      w.provider.oneShots.stopVolumeWriters = async () => undefined;
    }
    if (cut.endsWith('failure')) vi.spyOn(store, 'dropCarriedMemorySeed').mockImplementationOnce(() => { throw new Error('fixture write failed'); });
    newBootForTests();
    await resumeOperations({ store, operations: quietOperations(store), secrets: w.secrets, channel: w.channel,
      providerForHost: () => w.provider, sleep: async () => {}, afterStart: () => {}, opsDoor: NO_OPS_DOOR });
    const token = store.getAgent('garden')?.gatewayToken;
    expect(token === machine.spec?.workspace.configPatch.gatewayToken).toBe(true);
    expect(token === old).toBe(cut === 'before seed');
    expect(store.getAgent('garden')?.gatewayHandover).toBe(cut === 'after start' ? undefined : cut === 'before seed' ? 'owed' : 'verifying');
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
    if (cut === 'before seed' || cut.endsWith('failure')) {
      if (cut.endsWith('failure')) expect(store.getAgent('garden')?.rebuildOnStart).toBeTruthy();
      const routes = await recovered.register();
      try {
        const retry = await recovered.f.inject({ method: 'POST', url: '/v1/agents/garden/provision', headers: as(adopter) });
        expect(retry.statusCode).toBe(202);
        await routes.services.lifecycle.queue.inFlight('garden');
        expect(store.getAgent('garden')?.state).toBe('RUNNING');
        expect(store.getAgent('garden')?.gatewayToken === old).toBe(false);
        expect(store.getAgent('garden')?.gatewayHandover).toBeUndefined();
      } finally { await recovered.f.close(); }
    } else await recovered.f.close();
    if (cut === 'after start') expect(store.listOperations(['garden'])[0]?.status).toBe('succeeded');
  } finally { db?.close(); await w.f.close(); }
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
      writeFileSync(docker, '#!/bin/sh\nexport HOME="${0%/*}" PATH="${0%/*}/bin"\ncase "$*" in *seed.sh*) cat >/dev/null; cat "$HOME/diagnostic" >&2; exit 1 ;; esac\nexit 0\n', { mode: 0o700 });
      const provider = new LocalDockerProvider({ docker, image: 'fixture', volumeEvent: () => {}, env: fixtureShell(dir, ['cat']).env });
      return provider.provision({ ...spec, renderSeedScript, previousRef: 'docker://hatchabot-garden' });
    });
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    const event = JSON.stringify(w.store.listEvents(['garden'], 100).find(e => e.event === 'rebuild.failed'));
    expect(candidate && candidate !== stored && candidate !== old).toBe(true);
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

it.each(['lost reply', 'retryable refusal'])('retries a %s against the same replacement', async reason => {
  const w = await makeWorld(LOCAL_OWNER);
  try {
    await gateway(w, 'garden');
    w.store.adoptLocalOwnerData(adopter);
    const instances: string[] = [];
    const status = w.provider.status.bind(w.provider);
    vi.spyOn(w.provider, 'status').mockImplementation(async (ref, identify, credential) => {
      if (credential) {
        instances.push(credential.instanceRef);
        if (reason === 'lost reply' && instances.length === 1) return { phase: 'unknown' };
        const reply = instances.length === 1
          ? { ok: false, error: { code: 'RATE_LIMITED', retryable: true, message: 'unauthorized: temporarily limited' } }
          : { ok: true, payload: { type: 'hello-ok' } };
        const exit = gatewayHealthReply(credential, reply);
        if (exit === 1) return { phase: 'unknown' };
        if (exit !== 0) return { phase: 'running', instanceRef: credential.instanceRef, healthy: false };
      }
      return status(ref, identify, credential);
    });
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild('garden')).toBe(true);
    await queue.inFlight('garden');
    expect(instances).toHaveLength(2);
    expect(instances[0]).toBe(instances[1]);
    expect(w.store.getAgent('garden')?.state).toBe('RUNNING');
    expect(w.store.getAgent('garden')?.gatewayHandover).toBeUndefined();
  } finally { await w.f.close(); }
});
