import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { AS_OWNER, managerDoor } from './helpers/managerDoor.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';

/**
 * Docker on a machine is not running (HB-2148): Docker Desktop not started after a restart, `docker` stopped by an update.
 * No agent there can answer anybody, a failed `docker inspect` was read as an empty answer, and every tile said Ready. What
 * the page makes of the rows: scripts/ui/agent-lifecycle.js, dockerNotRunning.
 */
type Row = { id: string; hostUnreachable?: boolean; dockerDown?: boolean; hostName?: string };
let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hb-docker-down-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it('each of its agents says so, and none of them from the next look once it runs', async () => {
  const w = await makeWorld();
  try {
    const ids = [await seedRunningAgent(w, { id: 'a1', name: 'House Calendar', slug: 'house-calendar' }), await seedRunningAgent(w, { id: 'a2', name: 'Kitchen', slug: 'kitchen', accountId: 'secondbot' })];
    // The docker client as it answers with its daemon stopped, until there is a file named up.
    const docker = join(dir, 'docker'), up = join(dir, 'up');
    writeFileSync(docker, `#!/bin/sh\n[ -e '${up}' ] && exit 0\necho 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' >&2\nexit 1\n`, { mode: 0o755 });
    const real = new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'hatchabot-runtime:latest' });
    for (const [i, id] of ids.entries()) w.store.setAgentRuntimeRef(id, `docker://hatchabot-made-up-${i}`);
    for (const kind of [...w.providers.keys()]) w.providers.set(kind, real as never);
    const rows = async () => ((await w.f.inject({ url: '/v1/agents', headers: as() })).json() as Row[]).filter((a) => ids.includes(a.id)).sort((a, b) => a.id.localeCompare(b.id));

    expect(await rows()).toEqual(ids.map((id) => expect.objectContaining({ id, state: 'RUNNING', hostUnreachable: true, dockerDown: true, hostName: 'this machine' })));
    writeFileSync(up, '');
    for (const row of await rows()) for (const key of ['hostUnreachable', 'dockerDown', 'hostName']) expect(row, `${row.id}: ${key}`).not.toHaveProperty(key);
  } finally { await w.f.close(); }
});

it('a runner whose Docker is not running, while the machine answers, is named; the Hatchabot agent is told too', async () => {
  const w = await managerDoor([{ id: 't1', name: 'Kitchen', slug: 'kitchen' }, { id: 't2', name: 'Garden', slug: 'garden' }]);
  w.store.insertHost({ id: 'h2', ownerId: 'owner-a', kind: 'cloud', provider: 'mock', name: 'Laptop', settings: {}, createdAt: 'now' });
  w.store.setAgentHost('t2', 'h2');
  w.provider.infoOverride.set(w.refs[1]!, { dockerDown: true });
  const rows = (await w.f.inject({ url: '/v1/agents', headers: AS_OWNER })).json() as Row[];
  expect(rows.filter((a) => a.dockerDown)).toEqual([expect.objectContaining({ id: 't2', hostUnreachable: true, hostName: 'Laptop' })]);
  expect((JSON.parse(await w.tool('list_agents')) as Row[]).filter((a) => a.hostUnreachable)).toEqual([expect.objectContaining({ id: 't2', state: 'RUNNING', dockerDown: true })]);
});

it('a runner asleep is not a Docker that is down', async () => {
  const asleep = new LocalDockerProvider({ volumeEvent: () => {}, docker: join(dir, 'never-run'), image: 'hatchabot-runtime:latest', host: 'ssh://laptop.invalid', reachProbe: async () => false });
  expect(await asleep.info('docker://hatchabot-made-up-0')).toEqual({});
});

it('a runner that lets nobody in is not a Docker that is down: its tile says it does not answer, and nobody is told to start Docker there', async () => {
  const over = 'error during connect: Get "http://docker.example.com/v1.47/containers/x/json": command [ssh -o ConnectTimeout=30 -- laptop.invalid docker system dial-stdio] has exited with exit status';
  const said = async (stderr: string, host = 'ssh://laptop.invalid') => {
    const docker = join(dir, 'docker-said');
    writeFileSync(docker, `#!/bin/sh\ncat >&2 <<'SAID'\n${stderr}\nSAID\nexit 1\n`, { mode: 0o755 });
    return new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'hatchabot-runtime:latest', host, reachProbe: async () => true }).info('docker://hatchabot-made-up-0');
  };
  for (const why of ['laptop.invalid: Permission denied (publickey).', 'ssh: connect to host laptop.invalid port 22: No route to host', 'Host key verification failed.']) {
    expect(await said(`${over} 255, make sure the URL is valid: stderr=${why}`), why).toEqual({ runnerAway: true });
  }
  expect(await said('error during connect: Get "https://laptop.invalid:2376/v1.47/info": dial tcp: lookup laptop.invalid: no such host', 'tcp://laptop.invalid:2376')).toEqual({ runnerAway: true });
  // Docker not running there: told by the client on the runner, or by a port nobody listens on.
  expect(await said(`${over} 1, make sure the URL is valid: stderr=Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?`)).toEqual({ dockerDown: true });
  expect(await said('error during connect: Get "https://laptop.invalid:2376/v1.47/info": dial tcp 192.0.2.7:2376: connect: connection refused', 'tcp://laptop.invalid:2376')).toEqual({ dockerDown: true });

  const w = await managerDoor([{ id: 't1', name: 'Kitchen', slug: 'kitchen' }]);
  w.store.insertHost({ id: 'h2', ownerId: 'owner-a', kind: 'cloud', provider: 'mock', name: 'Laptop', settings: {}, createdAt: 'now' });
  w.store.setAgentHost('t1', 'h2');
  w.provider.infoOverride.set(w.refs[0]!, { runnerAway: true });
  const row = ((await w.f.inject({ url: '/v1/agents', headers: AS_OWNER })).json() as Row[]).find((a) => a.id === 't1')!;
  expect(row).toMatchObject({ hostUnreachable: true, hostName: 'Laptop' });
  expect(row).not.toHaveProperty('dockerDown');
});

it('a Docker here that hangs is this machine’s Docker, not a machine asleep', async () => {
  const w = await managerDoor([{ id: 't1', name: 'Kitchen', slug: 'kitchen' }]);
  w.provider.info = () => new Promise(() => {});
  const row = ((await w.f.inject({ url: '/v1/agents', headers: AS_OWNER })).json() as Row[]).find((a) => a.id === 't1')!;
  expect(row).toMatchObject({ hostUnreachable: true, hostName: 'this machine' });
  expect(row).not.toHaveProperty('dockerDown');
});
