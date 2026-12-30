import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { CompositeTelegramProvisioner } from '../src/channels/composite.js';
import { TelegramManualProvisioner } from '../src/channels/telegramManual.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { beginOperation } from '../src/orchestrator/coordination/operations.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { writeDockerStandIn } from './helpers/dockerStandIn.js';
import { quietOperations } from './helpers/quietOperations.js';
import { testWorld } from './helpers/testWorld.js';

/**
 * A laptop used as a runner dies or is sold (HB-2097). Its agent could never
 * be deleted, nor the machine removed. Delete goes on without the machine
 * once its owner names it as gone, and only while it does not answer; the
 * agent's bot is left to the container there, which polls it again should the
 * laptop come back.
 */
const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };
const LAPTOP = 'Old laptop';
const ADDRESS = 'ssh://garden@old-laptop';

const open: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

/** A docker for the laptop, its answers first. */
const standIn = (dir: string, first: string) => { const bin = writeDockerStandIn(dir, { commands: `case "$1" in ${first} esac` }); return { bin, log: join(dir, 'argv.log') }; };

async function world(machine?: RuntimeProvider) {
  const { store, secrets, provider: here, f, register } = testWorld({ localOwner: OWNER });
  const laptop = new MockProvider({ daemonId: 'made-up-laptop-daemon' });
  store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud', provider: 'remote-docker', name: LAPTOP, settings: { dockerHost: ADDRESS }, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' });
  const said: string[] = [];
  const fetchImpl = (async (url: unknown) => { said.push(String(url).split('/').pop()!); return new Response('{"ok":true,"result":true}', { headers: { 'content-type': 'application/json' } }); }) as unknown as typeof fetch;
  const pool = new TelegramPoolProvisioner(store.rawDb(), secrets, { fetchImpl, renameBackoffMs: [], sleep: async () => {} });
  await register({
    channel: new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(secrets)) as never,
    remoteProviders: () => new Map([[`h2:${ADDRESS}`, machine ?? laptop]]),
  });
  open.push(f);
  const agent = async (id: string, over: Record<string, unknown> = {}) => {
    const on = over.hostId === 'h1' ? here : laptop;
    const { runtimeRef } = await on.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } as never }, env: {} });
    await on.start(runtimeRef);
    store.insertAgent({ id, ownerId: OWNER, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h2', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now', ...over } as never);
    store.insertMembership({ id: `m-${id}`, agentId: id, userId: OWNER, role: 'owner', status: 'active', channelUserId: '1001' } as never);
    return runtimeRef;
  };
  /** Its Telegram bot, leased from the pool (house or its owner's own) or pasted. */
  const bot = async (id: string, kind: 'pasted' | 'own' | 'house') => {
    const name = `${id}_made_up_bot`;
    let secretRef = `channel/${id}/telegram`;
    if (kind === 'pasted') await secrets.put(secretRef, 'made-up-value');
    else {
      await pool.addToPool(name, 'made-up-value', kind === 'own' ? OWNER : null);
      secretRef = (await pool.provision({ agentId: id, agentName: id, slug: id, ownerId: OWNER })).secretRef;
    }
    store.insertChannel({ id: `c-${id}`, agentId: id, kind: 'telegram', accountId: name, secretRef, deepLink: `https://t.me/${name}`, createdAt: 'now' });
    said.length = 0;
    return { name, secretRef };
  };
  const lease = () => pool.provision({ agentId: 'next', agentName: 'Next', slug: 'next', ownerId: OWNER });
  const del = (id: string, query = '') => f.inject({ method: 'DELETE', url: `/v1/agents/${id}${query}`, headers: H });
  const gone = (id: string, name = LAPTOP, more = '') => del(id, `?machineGone=${encodeURIComponent(name)}${more}`);
  const removeMachine = () => f.inject({ method: 'DELETE', url: '/v1/hosts/h2', headers: H });
  return { store, secrets, here, laptop, f, pool, said, agent, bot, lease, del, gone, removeMachine };
}

describe('an agent on a machine that is gone for good (HB-2097)', () => {
  it('Delete says the machine does not answer and changes nothing; named as gone, the agent goes, and then the machine can be removed', async () => {
    const w = await world();
    await w.agent('kitchen');
    const { name } = await w.bot('kitchen', 'own');
    w.laptop.awake = false;

    const refused = await w.del('kitchen');
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'machine_away', machine: LAPTOP });
    expect(refused.json().error).toBe('"Old laptop", the machine it is on, does not answer, so nothing was deleted. If that machine is asleep or offline, delete the agent once it is back. If it is gone for good, the agent can be deleted without it.');
    // What stays there, before it is confirmed.
    expect(refused.json().leftBehind).toContain('Its container (kitchen) and volume (kitchen-vol) stay on "Old laptop"');
    expect(refused.json().leftBehind).toContain(`answer on @${name}`);
    expect(w.store.getAgent('kitchen')).toMatchObject({ state: 'RUNNING' });
    expect(w.store.getChannelForAgent('kitchen')).toBeDefined();
    expect((await w.removeMachine()).json().error).toMatch(/still run on this host/);

    const done = await w.gone('kitchen');
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ state: 'DELETED', leftBehind: refused.json().leftBehind });
    expect(w.store.getAgent('kitchen')!.state).toBe('DELETED');
    const removed = await w.removeMachine();
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json().warning).toMatch(/^Old laptop did not answer/);
    expect(w.store.getHost('h2')).toBeUndefined();
  });

  it.each(['pasted', 'own', 'house'] as const)('its %s bot goes to no other agent, as its container may answer on it again: the token is forgotten and nobody is told it ended', async (kind) => {
    const w = await world();
    const ref = await w.agent('kitchen');
    const { name, secretRef } = await w.bot('kitchen', kind);
    w.laptop.awake = false;
    expect((await w.gone('kitchen')).statusCode).toBe(200);
    expect(w.pool.owns(name)).toBe(false);
    expect(w.secrets.map.has(secretRef)).toBe(false);
    expect(w.said).toEqual([]);
    // The laptop is back, its container running: no agent here can have been given its bot.
    w.laptop.awake = true;
    expect((await w.laptop.status(ref)).phase).toBe('running');
    await expect(w.lease()).rejects.toThrow(/exhausted/);
    // Nor at the next start.
    await w.pool.settleDeletedLeases();
    await expect(w.lease()).rejects.toThrow(/exhausted/);
  });

  it('nor when it is asked for (?recycleBot=1): refused, nothing changed', async () => {
    const w = await world();
    await w.agent('kitchen');
    await w.bot('kitchen', 'own');
    w.laptop.awake = false;
    const r = await w.gone('kitchen', LAPTOP, '&recycleBot=1');
    expect(r.statusCode).toBe(400);
    expect(w.store.getAgent('kitchen')!.state).toBe('RUNNING');
  });

  it('its Discord bot is not parked for the next agent either', async () => {
    const w = await world();
    await w.agent('kitchen', { webOnly: true });
    await w.secrets.put('channel/kitchen/discord', 'made-up-value');
    w.store.insertChannel({ id: 'd1', agentId: 'kitchen', kind: 'discord', accountId: '1234567890123456789', secretRef: 'channel/kitchen/discord', deepLink: 'x', createdAt: 'now', settings: { botName: 'Bot' } });
    w.laptop.awake = false;
    const r = await w.gone('kitchen');
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().leftBehind).toContain('answer on its Discord bot');
    expect(w.store.getDiscordBot('1234567890123456789')).toBeUndefined();
    expect(w.secrets.map.has('channel/kitchen/discord')).toBe(false);
  });

  it('an archived agent was seen stopped: the Discord bot kept for it is offered again, and no bot is spoken of', async () => {
    const w = await world();
    await w.agent('kitchen', { state: 'ARCHIVED' });
    await w.secrets.put('discord-pool/123', 'made-up-value');
    w.store.upsertDiscordBot({ applicationId: '123', secretRef: 'discord-pool/123', ownerId: OWNER, servers: [], warnings: [], addedAt: 'now', kind: 'discord', archivedFor: 'kitchen' });
    w.laptop.awake = false;
    const r = await w.gone('kitchen');
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().leftBehind).not.toMatch(/answer on|Discord/);
    expect(w.store.getDiscordBot('123')).toMatchObject({ applicationId: '123' });
    expect(w.store.getDiscordBot('123')!.archivedFor).toBeUndefined();
  });

  it('a machine that answers is asked to remove the container, whatever was said of it, and the bot is parked as ever', async () => {
    const w = await world();
    const ref = await w.agent('kitchen');
    const { name } = await w.bot('kitchen', 'own');
    const r = await w.gone('kitchen');
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().leftBehind).toBeUndefined();
    expect((await w.laptop.status(ref)).phase).toBe('absent');
    expect(w.pool.owns(name)).toBe(true);
  });

  it('a machine that answers and will not remove it is no machine that is gone', async () => {
    const w = await world();
    await w.agent('kitchen');
    w.laptop.destroy = async () => { throw new Error('made-up docker refusal'); };
    for (const r of [await w.del('kitchen'), await w.gone('kitchen')]) {
      expect(r.statusCode).toBe(502);
      expect(r.json()).toEqual({ error: "Couldn't remove the agent's runtime — try Delete again in a moment." });
      expect(w.store.getAgent('kitchen')!.state).toBe('FAILED');
    }
  });

  it('takes the name of its own machine only, and never this machine, even when its Docker does not answer', async () => {
    const w = await world();
    await w.agent('kitchen');
    await w.agent('porch', { hostId: 'h1' });
    w.laptop.awake = false;
    w.here.awake = false;
    for (const name of ['', 'box', 'old laptop']) {
      const r = await w.gone('kitchen', name);
      expect([r.statusCode, r.json().error]).toEqual([400, 'It is on "Old laptop", so that is the machine to name. Nothing was deleted.']);
    }
    const local = await w.gone('porch', 'box');
    expect([local.statusCode, local.json().error]).toEqual([400, 'It has no container on another machine: delete it without naming one as gone. Nothing was deleted.']);
    // Without it, as before: tried, and kept.
    const plain = await w.del('porch');
    expect([plain.statusCode, plain.json().code]).toEqual([502, undefined]);
    expect(w.store.getAgent('kitchen')!.state).toBe('RUNNING');
    expect(w.store.getAgent('porch')!.state).toBe('FAILED');
  });

  it('another operation that begins while the machine is asked keeps the delete out, and nothing is changed', async () => {
    const w = await world();
    await w.agent('kitchen');
    const { name } = await w.bot('kitchen', 'own');
    w.laptop.takesConnections = async () => { markBusy('kitchen', 'rebuild'); return false; };
    const r = await w.gone('kitchen');
    clearBusy('kitchen');
    expect([r.statusCode, r.json().error]).toEqual([409, 'Another operation is already running on this agent.']);
    expect(w.store.getAgent('kitchen')!.state).toBe('RUNNING');
    expect(w.pool.owns(name)).toBe(true);
  });

  it('an agent parked FAILED by an older release, or left DELETING by a restart, has the same way out', async () => {
    const w = await world();
    await w.agent('kitchen', { state: 'FAILED', stateReason: 'Delete could not remove the runtime — tap Delete again.' });
    await w.agent('porch', { state: 'DELETING' });
    w.laptop.awake = false;
    for (const id of ['kitchen', 'porch']) {
      expect((await w.del(id)).json().code).toBe('machine_away');
      expect((await w.gone(id)).statusCode).toBe(200);
      expect(w.store.getAgent(id)!.state).toBe('DELETED');
    }
  });

  it('an agent whose machine was removed under it (before v2.171.0) is deleted by the id it is still known by', async () => {
    const w = await world();
    await w.agent('kitchen', { runtimeRef: 'docker://hatchabot-kitchen-0000aaaa' });
    w.store.rawDb().pragma('foreign_keys = OFF');
    w.store.deleteHost('h2');
    const refused = await w.del('kitchen');
    expect(refused.json()).toMatchObject({ code: 'machine_away', machine: 'h2' });
    expect(refused.json().leftBehind).toContain('Its container (hatchabot-kitchen-0000aaaa) and volume (hatchabot-kitchen-0000aaaa-vol)');
    expect((await w.gone('kitchen', 'h2')).statusCode).toBe(200);
  });

  it('each question asks the machine afresh: one that is back since the first is not let go on the answer remembered for it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-gone-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const { bin, log } = standIn(dir, 'info) echo made-up-daemon; exit 0 ;;');
    let up = false, probes = 0;
    const machine = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, host: ADDRESS, reachProbe: async () => { probes++; return up; } });
    const w = await world(machine);
    await w.agent('kitchen', { runtimeRef: 'docker://hatchabot-kitchen-0000aaaa' });
    expect((await w.del('kitchen')).json().code).toBe('machine_away');
    up = true;
    const before = probes;
    const r = await w.gone('kitchen');
    expect(probes).toBeGreaterThan(before);
    expect(r.json().leftBehind).toBeUndefined();
    expect(readFileSync(log, 'utf8')).toMatch(/^rm -f .*hatchabot-kitchen-0000aaaa/m);
  });

  it('a machine that is on while its Docker refuses is said to be on, and is no machine that is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-gone-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const { bin } = standIn(dir, "*) echo 'garden@old-laptop: Permission denied (publickey).' >&2; exit 255 ;;");
    const machine = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, host: ADDRESS, reachProbe: async () => true });
    const w = await world(machine);
    await w.agent('kitchen', { runtimeRef: 'docker://hatchabot-kitchen-0000aaaa' });
    await w.bot('kitchen', 'own');
    for (const r of [await w.del('kitchen'), await w.gone('kitchen')]) {
      expect(r.statusCode).toBe(409);
      expect(r.json()).toEqual({ error: '"Old laptop" is on, but its Docker did not answer (garden@old-laptop: Permission denied (publickey)), so nothing was deleted. The agent may be running there now. Settings → Hosts → Check says what to put right; then delete it.' });
    }
    expect(w.store.getAgent('kitchen')!.state).toBe('RUNNING');
    expect(w.store.getChannelForAgent('kitchen')).toBeDefined();
  });

  it('one reached through another machine cannot be tested from here: it is not said to be on, and can be named as gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-gone-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const { bin } = standIn(dir, "*) echo 'ssh: connect to host old-laptop port 22: No route to host' >&2; exit 255 ;;");
    const ssh = join(dir, 'ssh');
    writeFileSync(ssh, "#!/bin/sh\nprintf 'hostname old-laptop\\nport 22\\nproxyjump gate.invalid\\n'\n", { mode: 0o755 });
    const machine = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, host: ADDRESS, ssh });
    expect(await machine.reachable()).toBe(true); // so its calls are still tried
    const w = await world(machine);
    await w.agent('kitchen', { runtimeRef: 'docker://hatchabot-kitchen-0000aaaa' });
    const refused = await w.del('kitchen');
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'machine_away', machine: LAPTOP,
      error: expect.stringMatching(/^"Old laptop", the machine it is on, did not answer \(.*No route to host\), so nothing was deleted\. Whether it is on cannot be tested from here, .*the agent may be running there now\./) });
    expect(w.store.getAgent('kitchen')!.state).toBe('RUNNING');
    const r = await w.gone('kitchen');
    expect(r.statusCode, r.body).toBe(200);
    expect(w.store.getAgent('kitchen')!.state).toBe('DELETED');
  });

  it.each([
    ['rebuild', 'REBUILDING', 'interrupted'], ['provision', 'PROVISIONING', 'interrupted'], ['rebuild', 'REBUILDING', 'held'],
  ] as const)('a %s cut off by a restart (%s, %s) does not keep the agent for ever: ended by the Delete without its machine, and by no other', async (kind, state, status) => {
    const w = await world();
    await w.agent('kitchen', { state });
    const op = beginOperation(quietOperations(w.store), kind, 'kitchen', {});
    w.store.updateOperation(op.id, { status, ...(status === 'held' ? { outcome: 'Made up.' } : {}) });
    // Its machine answers: it is put right there, and nothing is deleted.
    for (const r of [await w.del('kitchen'), await w.gone('kitchen')]) {
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({ operation: op.id, error: expect.stringMatching(status === 'held' ? /Choose what to do/ : /being put right/) });
    }
    expect(w.store.getOperation(op.id)!.status).toBe(status);
    w.laptop.awake = false;
    expect((await w.del('kitchen')).json().code).toBe('machine_away');
    expect(w.store.getOperation(op.id)!.status).toBe(status);
    const r = await w.gone('kitchen');
    expect(r.statusCode, r.body).toBe(200);
    expect(w.store.getAgent('kitchen')!.state).toBe('DELETED');
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'failed', outcome: 'The agent was deleted while this waited for its machine, which is gone.' });
    expect((await w.removeMachine()).statusCode).toBe(200);
  });

  it('a build cut off on this machine, or a move held on the gone one, still keeps the Delete out', async () => {
    const w = await world();
    await w.agent('porch', { hostId: 'h1', state: 'REBUILDING' });
    await w.agent('kitchen');
    for (const [id, kind, status] of [['porch', 'rebuild', 'interrupted'], ['kitchen', 'move-host', 'held']] as const) {
      const op = beginOperation(quietOperations(w.store), kind, id, {});
      w.store.updateOperation(op.id, { status });
    }
    w.laptop.awake = false;
    expect((await w.del('porch')).statusCode).toBe(409);
    expect((await w.gone('kitchen')).statusCode).toBe(409);
    expect([w.store.getAgent('porch')!.state, w.store.getAgent('kitchen')!.state]).toEqual(['REBUILDING', 'RUNNING']);
  });

  it('names the Google accounts and the browser logins left there, and its backups', async () => {
    const w = await world();
    await w.agent('kitchen');
    w.store.insertConnection({ id: 'g1', ownerId: OWNER, kind: 'google', email: 'pantry@example.com', services: ['gmail'], secretRef: 'conn/g1' });
    w.store.attachConnection('kitchen', 'g1', false);
    w.store.rawDb().prepare("UPDATE agents SET browser = 1, browser_logins = 'made-up' WHERE id = 'kitchen'").run();
    w.laptop.awake = false;
    const said = (await w.del('kitchen')).json().leftBehind;
    expect(said).toContain('its access to the Google account pantry@example.com');
    expect(said).toContain('myaccount.google.com/permissions');
    expect(said).toContain("its browser's saved logins");
    expect(said).toContain('nightly backups may be the last');
    expect((await w.gone('kitchen')).json().leftBehind).toBe(said);
  });
});
