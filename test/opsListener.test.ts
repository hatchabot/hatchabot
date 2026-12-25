/**
 * The management agents' door answers only with the handlers it was built
 * with (HB-1654). Until HB-1654 the handlers were set on the ops module once
 * the manager routes were registered (setOpsHandlers), and the door was one
 * per process: a second routes instance's handlers replaced the first's, and
 * a door opened before any were set was refused ('ops handlers not
 * registered'). Now a door cannot exist without its handlers: the routes
 * build one listener with theirs, and the boot, making a manager and
 * building one open that listener. A build that never builds a manager (a
 * move, an import, an export) is handed NO_OPS_DOOR, and a manager's build
 * that reached it would be refused before
 * anything of the manager is made.
 */
import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOpsListener, NO_OPS_DOOR, OPS_DOOR_UNOPENED, OpsAuthError, OpsDoorUnread, type OpsDoor, type OpsHandlers, type OpsListener } from '../src/ops/opsServer.js';
import { ProviderError } from '../src/domain/runtimeHost.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beginOperation, markInterrupted, newBootForTests, setStepHookForTests, SimulatedCrash } from '../src/orchestrator/coordination/operations.js';
import { createOperationsResume } from '../src/orchestrator/lifecycle/operationsResume.js';
import { createBackups } from '../src/orchestrator/backups/backups.js';
import { agentArchiveName, restoreAgentFromBackup } from '../src/orchestrator/backups/backupFiles.js';
import { clearBusy } from '../src/orchestrator/coordination/busy.js';
import { AdoptionBarrier } from '../src/util/adoptionBarrier.js';
import { AppShutdown } from '../src/util/appShutdown.js';
import { buildRuntimeSpec } from '../src/orchestrator/provisioning/runtimeSpec.js';
import { createAgentRecord } from '../src/orchestrator/provisioning/setup.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { testWorld } from './helpers/testWorld.js';
import { quietOperations } from './helpers/quietOperations.js';
import { until } from './helpers/until.js';
import { setImmediate as nextTurn } from 'node:timers/promises';

const stops: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

/** A door built with these handlers, closed after the test. */
function listener(name: string, key: string): OpsListener {
  const shutdown = new AppShutdown(() => {});
  stops.push(() => shutdown.stop());
  const handlers: OpsHandlers = {
    shutdown,
    mcp: async (token, message) => {
      if (token !== key) throw new OpsAuthError('unknown key');
      return { jsonrpc: '2.0', id: (message as { id: number }).id, result: { door: name } };
    },
    // The key's hosts: none, so a known key's CONNECT is a 403 and an unknown one's a 407; nothing is dialled.
    allowedHosts: (token) => (token === key ? [] : undefined),
  };
  return createOpsListener(handlers);
}

/** What the Docker provider throws when its daemon did not answer the gateway's read (localDockerProvider.ts `hostGatewayAddress`). */
const notAnswering = () => new ProviderError('docker did not answer the bridge gateway\'s read: failed to connect', 'Docker did not answer. Try again once it is running.');

/** POST /mcp at a door, as a manager would through its doorman. */
function mcp(port: number, key: string, method = 'ping'): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method }));
  });
}

/** CONNECT through a door's proxy with this key: its status line's code. */
function connect(port: number, key: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: 'example.invalid:443', headers: { 'proxy-authorization': `Basic ${Buffer.from(`ops:${key}`).toString('base64')}` } });
    req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode ?? 0); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', reject);
    req.end();
  });
}

describe('a door answers with the handlers it was built with (HB-1654)', () => {
  it('a management request observes adoption admission before running a tool', async () => {
    const door = listener('garden', 'garden-key');
    const barrier = new AdoptionBarrier();
    door.handlers.shutdown!.adoption = barrier;
    const { port } = await door.open(undefined);
    await barrier.exclusive(async () => expect((await mcp(port, 'garden-key')).status).toBe(503));
    expect((await mcp(port, 'garden-key')).status).toBe(200);
  });

  it('two doors in one process each answer with their own, and each knows only where it is bound', async () => {
    const a = listener('kitchen', 'kitchen-key');
    const b = listener('garden', 'garden-key');
    const at = await a.open(undefined);
    expect(a.boundHost()).toBe('127.0.0.1');
    expect(a.binding()).toEqual({ address: '127.0.0.1', port: at.port });
    expect(b.binding()).toBeUndefined();
    // The other door is not open: nothing is bound for it, so its loopback rule lets nobody in.
    expect(b.boundHost()).toBe('');
    const desktop = { HATCHABOT_DOCKER_DESKTOP: '1' };
    expect(a.loopbackDoorman('127.0.0.1', desktop)).toBe(true);
    expect(b.loopbackDoorman('127.0.0.1', desktop)).toBe(false);

    const bt = await b.open(undefined);
    expect(bt.port).not.toBe(at.port);
    expect(await mcp(at.port, 'kitchen-key')).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 1, result: { door: 'kitchen' } } });
    expect(await mcp(bt.port, 'garden-key')).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 1, result: { door: 'garden' } } });
    // A key is known only at the door whose handlers know it, for its tools and for its proxy.
    expect((await mcp(at.port, 'garden-key')).status).toBe(401);
    expect((await mcp(bt.port, 'kitchen-key')).status).toBe(401);
    expect(await connect(at.port, 'kitchen-key')).toBe(403);
    expect(await connect(at.port, 'garden-key')).toBe(407);
    // Opened again, a door is the one it opened.
    expect(await a.open({ hostAddresses: { hostGatewayAddress: async () => '203.0.113.1' } })).toEqual(at);
    expect(a.handlers.allowedHosts('kitchen-key')).toEqual([]);
  });

  it("the routes' door is the one a build of their manager opens, and answers with those routes' handlers only", async () => {
    const world = async (key: string) => {
      const w = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
      w.store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
      w.store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
      const routes = await w.register({ channel: { kind: 'telegram', pool: { owns: () => false } } as never });
      stops.push(() => w.f.close());
      const { runtimeRef } = await w.provider.provision({ agentId: 'ops1', slug: 'hatchabot', workspace: { files: {}, configPatch: { agentId: 'hatchabot', authMode: 'api-key' } }, env: {} } as never);
      await w.provider.start(runtimeRef);
      w.store.insertAgent({
        id: 'ops1', ownerId: 'o', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
        runtimeRef, persona: '', sharedMemory: false, webOnly: true, ops: true, createdAt: 'now', updatedAt: 'now',
      } as never);
      w.store.setOpsToken('ops1', 'o', key);
      return { ...w, routes };
    };
    const one = await world('first-key');
    const two = await world('second-key');
    expect(one.routes.opsDoor.boundHost()).toBe('');

    // A rebuild of the first world's manager: its build opens that world's door, and no other.
    expect(one.routes.services.lifecycle.queue.kickRebuild('ops1')).toBe(true);
    await until("the manager's build to open its routes' door", () => one.routes.opsDoor.boundHost() === '127.0.0.1');
    expect(two.routes.opsDoor.boundHost()).toBe('');

    // The build minted the manager a new key; a known one again, for the requests below.
    await until('the rebuild to be over', () => !one.routes.services.lifecycle.queue.isInFlight('ops1'));
    one.store.setOpsToken('ops1', 'o', 'first-key');
    const { port } = await one.routes.opsDoor.open(undefined);
    const { port: other } = await two.routes.opsDoor.open(undefined);
    expect(other).not.toBe(port);
    // Each world's key is answered at its own door, and at the other's is unknown.
    expect((await mcp(port, 'first-key', 'tools/list')).status).toBe(200);
    expect((await mcp(other, 'second-key', 'tools/list')).status).toBe(200);
    expect((await mcp(port, 'second-key', 'tools/list')).status).toBe(401);
    expect((await mcp(other, 'first-key', 'tools/list')).status).toBe(401);
  });

  it('a build of a manager handed the refusing door (NO_OPS_DOOR) is refused before anything of it is made', async () => {
    const w = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
    w.store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    w.store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
    const agent = createAgentRecord(w.store, { ownerId: 'o', name: 'Hatchabot', aiProfileId: 'p1', hostId: 'h1' });
    w.store.setAgentWebOnly(agent.id, true);
    w.store.setAgentOps(agent.id, true);
    const deps = { store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, provider: new MockProvider(), channel: {} as never, sleep: async () => {} };
    const err = await buildRuntimeSpec(deps, agent.id).catch((e: unknown) => e);
    expect((err as { userMessage?: string }).userMessage).toMatch(/could not open the management agent’s door/);
    // No key was minted for it, and no doorman key either.
    expect(w.store.listDoormanKeys()).toEqual([]);
    expect(w.store.appliedAppVersion(agent.id)).toBeUndefined();
  });

  it('a build of a manager on a machine whose Docker did not answer is refused with the door\'s words, before anything of it is made, and leaves the door closed (HB-1718)', async () => {
    const w = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
    w.store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
    w.store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
    const agent = createAgentRecord(w.store, { ownerId: 'o', name: 'Hatchabot', aiProfileId: 'p1', hostId: 'h1' });
    w.store.setAgentWebOnly(agent.id, true);
    w.store.setAgentOps(agent.id, true);
    const door = listener('kitchen', 'kitchen-key');
    const provider = new MockProvider();
    provider.hostAddresses = { hostGatewayAddress: async () => { throw notAnswering(); }, desktop: async () => false, loopbackPeers: async () => { throw notAnswering(); }, hostAddressForAgents: async () => undefined, agentProxySource: async () => undefined };
    const deps = { store: w.store, operations: quietOperations(w.store), opsDoor: door, secrets: w.secrets, provider, channel: {} as never, sleep: async () => {} };
    const err = await buildRuntimeSpec(deps, agent.id).catch((e: unknown) => e);
    // The door's words, and the read's after them.
    expect((err as { userMessage?: string }).userMessage).toBe(`${OPS_DOOR_UNOPENED} Docker did not answer. Try again once it is running.`);
    expect(w.store.listDoormanKeys()).toEqual([]);
    expect(w.store.appliedAppVersion(agent.id)).toBeUndefined();
    expect(door.boundHost()).toBe('');
  });

  describe('a manager made after a start without one gets its door where its doorman dials (HB-1716)', () => {
    /**
     * The machine as its provider tells it. Rootful Linux: a doorman dials
     * `host.docker.internal`, which is the docker bridge's gateway there, so
     * the door must listen on that address; here 127.0.0.2, a loopback
     * address standing in for it (no test binds a real gateway). Docker
     * Desktop: no Docker address can be bound on the machine, and
     * `host.docker.internal` reaches its loopback.
     */
    const machines = [
      { name: 'rootful Linux, on the bridge gateway', gateway: '127.0.0.2', dials: '127.0.0.2' },
      { name: 'Docker Desktop, on loopback', gateway: undefined, dials: '127.0.0.1' },
    ];

    /** One doorman's request at the door: its preamble with its key, then the manager's tools/list. Its status. */
    function asDoorman(host: string, port: number, doormanKey: string, token: string): Promise<number> {
      return new Promise((resolve, reject) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
        const socket = net.connect({ host, port }, () => {
          socket.write(`HBDM ${doormanKey}\n`);
          socket.write(`POST /mcp HTTP/1.1\r\nHost: doorman\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        });
        let head = '';
        socket.on('data', (c: Buffer) => { head += c.toString('latin1'); });
        socket.on('end', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0)));
        socket.on('error', reject);
      });
    }

    /** A start with no manager, on a machine whose runtime says this of its gateway; the jails its builds put in place. */
    async function emptyStart(gateway: () => Promise<string | undefined>) {
      const w = testWorld();
      await w.secrets.put('ai/p1', ['made', 'up'].join('-'));
      w.store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
      w.store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
      w.provider.hostAddresses = {
        hostGatewayAddress: gateway,
        desktop: async () => (await gateway().catch(() => undefined)) === undefined,
        loopbackPeers: async () => ({ rootless: false, desktop: (await gateway().catch(() => undefined)) === undefined }),
        hostAddressForAgents: gateway,
        agentProxySource: async () => undefined,
      };
      // The manager's jail, as the build puts it in place: what its doorman is told to dial.
      const jails: Array<{ opsPort: number; doormanKey?: string }> = [];
      w.provider.opsJails = {
        ensureOpsJail: async (o) => { jails.push(o); return { network: 'hb-ops-made-up', doorHost: 'doorman', doorPort: 8091 }; },
        removeOpsJail: async () => {},
        doormanAddresses: async () => [],
      };
      const routes = await w.register({ channel: { kind: 'telegram', pool: { owns: () => false, availableCount: () => 0 } } as never });
      stops.push(() => w.f.close());
      // Nothing has opened the door.
      expect(w.store.listOpsAgents()).toEqual([]);
      expect(routes.opsDoor.boundHost()).toBe('');
      return { ...w, routes, jails };
    }

    for (const machine of machines) {
      // Only Linux answers on all of 127/8: a Mac has 127.0.0.1 alone (as test/doctorServiceTargets.test.ts skips).
      it.skipIf(machine.gateway !== undefined && process.platform !== 'linux')(machine.name, async () => {
        const w = await emptyStart(async () => machine.gateway);
        const made = await w.f.inject({ method: 'POST', url: '/v1/ops-agent', headers: { 'x-hatchabot-owner': 'o' }, payload: {} });
        expect(made.statusCode).toBe(202);
        const id = (made.json() as { id: string }).id;
        await until('the new manager to be built', () => {
          const a = w.store.getAgent(id);
          if (a?.state === 'FAILED') throw new Error(a.stateReason);
          return a?.state === 'RUNNING';
        });

        // Its build reused the door its creation opened: one door, where the doorman dials.
        expect(w.routes.opsDoor.boundHost()).toBe(machine.dials);
        expect(w.jails).toHaveLength(1);
        const { opsPort, doormanKey } = w.jails[0]!;
        const token = w.provider.lastSpec?.workspace.configPatch.ops?.token;
        expect(doormanKey && token).toBeTruthy();
        // The doorman reaches it there, and the manager gets its tools.
        expect(await asDoorman(machine.dials, opsPort, doormanKey!, token!)).toBe(200);
      });
    }

    it.each([
      ['Docker did not answer', notAnswering, ' Docker did not answer. Try again once it is running.'],
      ['Docker is not available', () => new ProviderError('docker unavailable: spawn docker ENOENT', 'Docker is not available on this host.'), ' Docker is not available on this host.'],
      ['a read with no words for a person', () => new Error('docker could not be run'), ''],
    ])('a machine whose gateway cannot be read (%s): the creation is refused with the door\'s words and the read\'s, makes nothing, and leaves the door closed for the next opener (HB-1718)', async (_why, unread, said) => {
      const w = await emptyStart(async () => { throw unread(); });
      const made = await w.f.inject({ method: 'POST', url: '/v1/ops-agent', headers: { 'x-hatchabot-owner': 'o' }, payload: {} });
      expect(made.statusCode).toBe(409);
      expect(made.json().error).toBe(`Hatchabot could not open the management agent’s door on this machine.${said}`);
      expect(w.store.listOpsAgents()).toEqual([]);
      expect(w.routes.opsDoor.boundHost()).toBe('');
    });
  });

  it('the door reads where to listen from the machine it is handed: a gateway it cannot read refuses, for every opener, and leaves it closed (HB-1716, HB-1718)', async () => {
    const door = listener('kitchen', 'kitchen-key');
    const unread = { hostAddresses: { hostGatewayAddress: async (): Promise<string | undefined> => { throw new Error('docker could not be run'); } } };
    const refused = await door.open(unread).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(OpsDoorUnread);
    expect((refused as Error).message).toMatch('docker could not be run');
    // Making or building a manager says the door's own words.
    expect((refused as OpsDoorUnread).userMessage).toBe(OPS_DOOR_UNOPENED);
    expect(door.boundHost()).toBe('');
    // The next opener, on a machine with nothing to bind (Docker Desktop, rootless): loopback.
    const at = await door.open({ hostAddresses: { hostGatewayAddress: async () => undefined } });
    expect(door.boundHost()).toBe('127.0.0.1');
    expect(await mcp(at.port, 'kitchen-key')).toMatchObject({ status: 200 });

    // Two openers at once each read for themselves: a build whose read is
    // still failing does not take the other's loopback from it.
    const other = listener('garden', 'garden-key');
    let fail!: (err: Error) => void;
    const slow = { hostAddresses: { hostGatewayAddress: () => new Promise<string | undefined>((_resolve, reject) => { fail = reject; }) } };
    const building = other.open(slow);
    const booted = await other.open(undefined);
    expect(other.boundHost()).toBe('127.0.0.1');
    fail(new Error('docker could not be run'));
    await expect(building).rejects.toThrow('docker could not be run');
    expect(await other.open(undefined)).toEqual(booted);

    // An opener whose read answers after another's door started gets that
    // door: no second listener, no second address.
    const third = listener('shed', 'shed-key');
    let answer!: (at: string | undefined) => void;
    const late = { hostAddresses: { hostGatewayAddress: () => new Promise<string | undefined>((resolve) => { answer = resolve; }) } };
    const waiting = third.open(late);
    const first = await third.open(undefined);
    answer(process.platform === 'linux' ? '127.0.0.2' : '127.0.0.1');
    expect(await waiting).toEqual(first);
    expect(third.boundHost()).toBe('127.0.0.1');
    // An open door is returned without a read: one that would fail does not refuse it.
    expect(await third.open(unread)).toEqual(first);
  });

  it('where HATCHABOT_OPS_BIND says, the door reads nothing, so a Docker that does not answer does not hold it', async () => {
    vi.stubEnv('HATCHABOT_OPS_BIND', '127.0.0.1');
    stops.push(async () => { vi.unstubAllEnvs(); });
    const door = listener('kitchen', 'kitchen-key');
    let reads = 0;
    const unread = { hostAddresses: { hostGatewayAddress: async (): Promise<string | undefined> => { reads++; throw notAnswering(); } } };
    expect((await door.open(unread)).host).toBe('127.0.0.1');
    expect(reads).toBe(0);
  });

  describe('a door opened before Docker answers waits for it, and settles only on what Docker said (HB-1718)', () => {
    /**
     * A docker client stub for the local machine, as the provider runs it: a
     * daemon that does not answer while `down` exists in its folder (as
     * docker's client says when dockerd is not up), then answers as `kind`,
     * with 127.0.0.2 standing in for the bridge's gateway (no test binds a
     * real one). Every call is written to `calls`.
     */
    function dockerStub(kind: 'root' | 'rootless' | 'desktop', down: boolean) {
      const dir = mkdtempSync(join(tmpdir(), 'hb-door-docker-'));
      stops.push(async () => rmSync(dir, { recursive: true, force: true }));
      const stub = join(dir, 'docker');
      const calls = join(dir, 'calls');
      writeFileSync(stub, `#!/usr/bin/env bash
printf '%s\\n' "$1 $2" >> ${JSON.stringify(calls)}
if [ -e ${JSON.stringify(join(dir, 'down'))} ]; then
  echo 'failed to connect to the docker API at unix:///made-up/docker.sock; check if the path is correct and if the daemon is running' >&2
  exit 1
fi
case "$1 $2" in
  "info --format") echo '29.1.3|${kind === 'desktop' ? 'Docker Desktop' : 'Ubuntu 24.04.3 LTS'}|[name=seccomp,profile=builtin${kind === 'rootless' ? ' name=rootless' : ''}]' ;;
  "network inspect") echo '127.0.0.2' ;;
esac
exit 0
`, { mode: 0o755 });
      if (down) writeFileSync(join(dir, 'down'), '');
      const provider = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, env: { PATH: '/usr/bin:/bin' }, platform: 'linux' });
      return {
        provider,
        answer: () => rmSync(join(dir, 'down')),
        calls: (): string[] => { try { return readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } },
      };
    }

    /** A door whose log is kept. */
    function loggedListener(): { door: OpsListener; shutdown: AppShutdown; logged: Array<[string, Record<string, unknown>]> } {
      const shutdown = new AppShutdown(() => {});
      stops.push(() => shutdown.stop());
      const logged: Array<[string, Record<string, unknown>]> = [];
      const door = createOpsListener({ shutdown, mcp: async () => undefined, allowedHosts: () => undefined, log: (event, detail) => { logged.push([event, detail]); } });
      return { door, shutdown, logged };
    }

    // Only Linux answers on all of 127/8: a Mac has 127.0.0.1 alone.
    it.skipIf(process.platform !== 'linux')('rootful Linux, Docker answering only after the first read: the boot\'s open ends on the gateway, and was never on loopback first', async () => {
      const docker = dockerStub('root', true);
      const { door, logged } = loggedListener();
      // Where the door was at each read of the gateway.
      const seen: string[] = [];
      let reads = 0;
      const machine = { hostAddresses: { hostGatewayAddress: () => {
        seen.push(door.boundHost());
        // Docker comes up once the boot has read once, and been told it did not answer.
        if (++reads === 2) docker.answer();
        return docker.provider.hostGatewayAddress();
      } } };
      const at = await door.openWhenReadable(machine, { firstMs: 5, maxMs: 5 });
      expect(at).toMatchObject({ host: '127.0.0.2', waits: 1 });
      expect(door.boundHost()).toBe('127.0.0.2');
      expect(seen).toEqual(['', '']);
      expect(logged.map(([event]) => event)).toEqual(['ops.door_waiting', 'ops.door_wait_ended']);
      expect(logged[1]![1]).toEqual({ opened: true, host: '127.0.0.2', waits: 1 });
      // A making or a build meanwhile would have been refused with the door's words: the read failed, nothing settled.
      expect(String(logged[0]![1].error)).toMatch(/did not answer/);
    });

    it.each(['desktop', 'rootless'] as const)('%s Docker, which has nothing to bind: loopback at once, read once, no wait', async (kind) => {
      const docker = dockerStub(kind, false);
      const { door, logged } = loggedListener();
      let reads = 0;
      const machine = { hostAddresses: { hostGatewayAddress: () => { reads++; return docker.provider.hostGatewayAddress(); } } };
      const at = await door.openWhenReadable(machine, { firstMs: 60_000, maxMs: 60_000 });
      expect(at).toMatchObject({ host: '127.0.0.1', waits: 0 });
      expect(reads).toBe(1);
      expect(logged).toEqual([]);
      // Its daemon said what it is; the bridge was never asked.
      expect(docker.calls().filter((c) => c.startsWith('network'))).toEqual([]);
    });

    it("the boot's wait: 1 s, then twice as long each time up to 10 s apart; a stop ends it, with no timer left and no read after", async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      stops.push(async () => { vi.useRealTimers(); });
      const { door, shutdown, logged } = loggedListener();
      let reads = 0;
      const machine = { hostAddresses: { hostGatewayAddress: async (): Promise<string | undefined> => { reads++; throw notAnswering(); } } };
      const waiting = vi.fn();
      const opening = door.openWhenReadable(machine, { waiting });
      const readsAfter = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); return reads; };
      expect(await readsAfter(0)).toBe(1);
      expect(waiting).toHaveBeenCalledOnce();
      expect(await readsAfter(999)).toBe(1);
      expect(await readsAfter(1)).toBe(2);
      expect(await readsAfter(2000)).toBe(3);
      expect(await readsAfter(4000)).toBe(4);
      expect(await readsAfter(8000)).toBe(5);
      expect(await readsAfter(9999)).toBe(5);
      expect(await readsAfter(1)).toBe(6);
      expect(await readsAfter(10_000)).toBe(7);
      expect(door.boundHost()).toBe('');
      // However long Docker takes, the wait neither gives up nor settles on
      // loopback: half an hour on, a read every 10 s and still no door.
      expect(await readsAfter(30 * 60_000)).toBe(7 + 180);
      expect(door.boundHost()).toBe('');
      await shutdown.stop();
      expect(vi.getTimerCount()).toBe(0);
      expect(await opening).toBeUndefined();
      expect(waiting).toHaveBeenCalledOnce();
      expect(await readsAfter(60_000)).toBe(187);
      expect(door.boundHost()).toBe('');
      expect(logged.map(([event]) => event)).toEqual(['ops.door_waiting', 'ops.door_wait_ended']);
      expect(logged[1]![1]).toEqual({ opened: false, waits: 187 });
    });

    it('a wait ends when another opener opens the door meanwhile, and a door that cannot listen is no wait', async () => {
      const { door, logged } = loggedListener();
      let reads = 0;
      const machine = { hostAddresses: { hostGatewayAddress: async (): Promise<string | undefined> => { reads++; throw notAnswering(); } } };
      const opening = door.openWhenReadable(machine, { firstMs: 5, maxMs: 5 });
      await until('the boot to have read once', () => reads >= 1);
      // A build on a machine with nothing to bind opens it.
      expect(door.openedAt()).toBeUndefined();
      const built = await door.open(undefined);
      const openedAt = door.openedAt();
      expect(openedAt).toEqual(expect.any(String));
      expect(await opening).toEqual({ ...built, waits: expect.any(Number) });
      expect(logged.at(-1)).toEqual(['ops.door_wait_ended', { opened: true, host: '127.0.0.1', waits: expect.any(Number) }]);

      expect(door.openedAt()).toBe(openedAt);

      // A port another process holds: refused at once, as the boot always logged it.
      const holder = net.createServer();
      await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
      stops.push(() => new Promise((resolve) => holder.close(resolve)));
      vi.stubEnv('HATCHABOT_OPS_PORT', String((holder.address() as net.AddressInfo).port));
      stops.push(async () => { vi.unstubAllEnvs(); });
      const second = loggedListener();
      await expect(second.door.openWhenReadable(undefined, { firstMs: 5, maxMs: 5 })).rejects.toThrow(/EADDRINUSE/);
      expect(second.logged).toEqual([]);
    });
  });

  describe('the builds a restart or a restore settles open the door they are handed', () => {
    /** A spy door: what each build asked it, and where it says it listens. */
    function spyDoor(): OpsDoor & { asked: unknown[] } {
      const asked: unknown[] = [];
      return { asked, open: async (machine) => { asked.push(machine); return { host: '127.0.0.1', port: 12345 }; } };
    }

    /** A manager on a mock machine, its container made and up (running and healthy), in the given state. */
    async function upManager(state: 'PROVISIONING' | 'RUNNING') {
      const w = testWorld({ secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
      w.store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
      w.store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
      const agent = createAgentRecord(w.store, { ownerId: 'o', name: 'Hatchabot', aiProfileId: 'p1', hostId: 'h1' });
      w.store.setAgentWebOnly(agent.id, true);
      w.store.setAgentOps(agent.id, true);
      const provider = new MockProvider();
      const { runtimeRef } = await provider.provision({ agentId: agent.id, slug: agent.slug, workspace: { files: {}, configPatch: { agentId: agent.slug, authMode: 'api-key' } }, env: {} } as never);
      w.store.setAgentRuntimeRef(agent.id, runtimeRef);
      await provider.start(runtimeRef);
      if (state === 'RUNNING') w.store.setAgentState(agent.id, 'RUNNING');
      return { w, agent, provider, runtimeRef };
    }

    it("a manager's setup cut off after it came up: the recovery runs its steps again through the process's door", async () => {
      const { w, agent, provider } = await upManager('PROVISIONING');
      const operations = quietOperations(w.store);
      const cut = beginOperation(operations, 'provision', agent.id, {});
      newBootForTests();
      markInterrupted(operations);
      const door = spyDoor();
      const unused = () => { throw new Error('not reached by a setup settled here'); };
      await createOperationsResume({
        withCoreFilesTurn: (_id, change) => change(),
        store: w.store, operations, opsDoor: door, secrets: w.secrets, channel: { kind: 'telegram' } as never,
        providerFor: () => provider, trace: () => () => {}, kickRebuild: () => false, afterRebuild: () => {},
        appDepsOf: unused, afterStart: () => {}, startStopped: unused,
      }).start().all;
      expect(door.asked).toHaveLength(1);
      expect(w.store.getOperation(cut.id)?.status).toBe('succeeded');
      expect(w.store.getAgent(agent.id)?.state).toBe('RUNNING');
    });

    it("a manager's restore held at its replaced step, settled after a restart: the owner's Finish reapplies its settings through the process's door", async () => {
      const prev = process.env.HATCHABOT_BACKUP_DIR;
      const dir = mkdtempSync(join(tmpdir(), 'hb-door-held-'));
      process.env.HATCHABOT_BACKUP_DIR = dir;
      stops.push(async () => {
        setStepHookForTests(undefined);
        if (prev === undefined) delete process.env.HATCHABOT_BACKUP_DIR; else process.env.HATCHABOT_BACKUP_DIR = prev;
        rmSync(dir, { recursive: true, force: true });
      });
      const { w, agent, provider, runtimeRef } = await upManager('RUNNING');
      mkdirSync(join(dir, '2026-11-21'), { recursive: true });
      writeFileSync(join(dir, '2026-11-21', agentArchiveName(runtimeRef)), 'backed-up-memory');
      const operations = quietOperations(w.store);
      setStepHookForTests((_op, key) => { if (key === 'replaced') throw new SimulatedCrash(); });
      await expect(restoreAgentFromBackup({ afterStart: () => {}, store: w.store, operations, provider }, agent.id, '2026-11-21')).rejects.toBeInstanceOf(SimulatedCrash);
      setStepHookForTests(undefined);
      clearBusy(agent.id);
      newBootForTests();
      const door = spyDoor();
      const unused = () => { throw new Error('not reached by a restore settled here'); };
      const resume = createOperationsResume({
        withCoreFilesTurn: (_id, change) => change(),
        store: w.store, operations, opsDoor: door, secrets: w.secrets, channel: { kind: 'telegram' } as never,
        providerFor: () => provider, trace: () => () => {}, kickRebuild: () => false, afterRebuild: () => {},
        appDepsOf: unused, afterStart: () => {}, startStopped: unused,
      });
      await resume.start().all;
      const op = w.store.listOperations([agent.id])[0]!;
      expect(op.status).toBe('held');
      expect(door.asked).toHaveLength(0);
      await resume.recover(op.id, 'finish');
      expect(door.asked).toHaveLength(1);
    });

    it("a backup set restored over a manager: its second provision opens the process's door", async () => {
      const prev = process.env.HATCHABOT_BACKUP_DIR;
      const dir = mkdtempSync(join(tmpdir(), 'hb-door-set-'));
      process.env.HATCHABOT_BACKUP_DIR = dir;
      stops.push(async () => {
        if (prev === undefined) delete process.env.HATCHABOT_BACKUP_DIR; else process.env.HATCHABOT_BACKUP_DIR = prev;
        rmSync(dir, { recursive: true, force: true });
      });
      const { w, agent, provider, runtimeRef } = await upManager('RUNNING');
      mkdirSync(join(dir, '2026-11-21'), { recursive: true });
      writeFileSync(join(dir, '2026-11-21', agentArchiveName(runtimeRef)), 'backed-up-memory');
      writeFileSync(join(dir, '2026-11-21', 'backup-status.json'), JSON.stringify({
        startedAt: '2026-11-21T03:30:00', finishedAt: '2026-11-21T03:40:00', state: 'complete',
        captured: [agentArchiveName(runtimeRef).replace(/\.tgz$/, '')], failedVolumes: [], missing: [], orphans: [], skipped: [],
      }));
      const door = spyDoor();
      const backups = createBackups({
        store: w.store, operations: quietOperations(w.store), opsDoor: door, secrets: w.secrets,
        providerFor: () => provider, trace: () => () => {}, agentGone: () => false,
        withCoreFilesTurn: <T>(_id: string, fn: () => Promise<T>) => fn(), channel: { kind: 'telegram' } as never, embedder: () => undefined,
        afterStart: () => {}, inFlight: () => false, rebuildPending: () => false, isArchiving: () => false, warn: () => {}, drillSweepEveryMs: 0,
      });
      stops.push(async () => backups.stop());
      const r = await backups.sets.restore({ agent: w.store.getAgent(agent.id)!, date: '2026-11-21', otherKey: false, requestedBy: 'o' })();
      expect(r).toMatchObject({ date: '2026-11-21', running: true });
      expect(door.asked).toHaveLength(1);
    });
  });
});

it('a disconnected management request releases admission after its peer check', async () => {
  const { createOpsServer } = await import('../src/ops/opsServer.js');
  const { EventEmitter } = await import('node:events');
  const shutdown = new AppShutdown(() => {}), barrier = shutdown.adoption = new AdoptionBarrier();
  let accept!: (v: boolean) => void;
  const peer = new Promise<boolean>(resolve => { accept = resolve; });
  const mcp = vi.fn();
  const server = createOpsServer({ shutdown, peerOk: () => peer, mcp, allowedHosts: () => undefined });
  const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/mcp', socket: {}, headers: {}, destroyed: false });
  server.emit('request', req, new EventEmitter());
  try {
    await expect(barrier.exclusive(() => true, 5)).rejects.toThrow();
    req.destroyed = true; req.emit('close'); accept(true);
    expect(await barrier.exclusive(() => true, 100)).toBe(true);
    expect(mcp).not.toHaveBeenCalled();
  } finally { accept(true); req.emit('end'); await shutdown.stop(); }
});

/**
 * A caller that hangs up while the door's peer check is out (HB-1698, item
 * 11; fixed by HB-1817's close watch): its call stays in the stop's drain
 * while the check is out, so the store cannot close under it, and leaves it
 * as soon as the check ends, calling no tool. Before HB-1817 the body reader
 * waited for a close that had already come, and the stop ran to its deadline.
 */
it("a management caller gone while the peer check is out holds the stop's finalizers until the check ends, then lets them run at once, with no tool called (HB-1698)", async () => {
  const { createOpsServer } = await import('../src/ops/opsServer.js');
  const reported: string[] = [];
  const shutdown = new AppShutdown((name) => { reported.push(name); });
  stops.push(() => shutdown.stop());
  // Stands in for the store's close, which the stop runs last.
  const storeClosed = vi.fn();
  shutdown.last('store', storeClosed);
  let asked!: () => void, answer!: (ok: boolean) => void;
  const checking = new Promise<void>((resolve) => { asked = resolve; });
  const tool = vi.fn();
  const server = createOpsServer({ shutdown, mcp: tool, allowedHosts: () => undefined,
    peerOk: () => { asked(); return new Promise<boolean>((resolve) => { answer = resolve; }); } });
  // The door's own listener, so the test sees when the door's side of the connection closed.
  let doorSide!: net.Socket;
  const raw = net.createServer((socket) => { doorSide = socket; server.emit('connection', socket); });
  await new Promise<void>((resolve) => { raw.listen(0, '127.0.0.1', () => resolve()); });
  stops.push(async () => { raw.close(); });
  const caller = net.connect((raw.address() as net.AddressInfo).port, '127.0.0.1');
  caller.on('error', () => {});
  caller.write('POST /mcp HTTP/1.1\r\nHost: door\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}');
  await checking;
  const gone = new Promise<void>((resolve) => { doorSide.once('close', () => resolve()); });
  caller.destroy();
  await gone;
  const stopped = shutdown.stop();
  // The check is still out: the drain holds it, and the store stays open.
  await nextTurn(); await nextTurn();
  expect(storeClosed).not.toHaveBeenCalled();
  answer(true);
  await stopped;
  expect(storeClosed).toHaveBeenCalledOnce();
  expect(tool).not.toHaveBeenCalled();
  // Promptly: the drain ended with the check, not at its deadline.
  expect(reported).toEqual([]);
});
