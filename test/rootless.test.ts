import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderSeedScript } from '../src/openclaw/seedScript.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { DAEMON_KIND_FORMAT, daemonKind } from '../src/providers/daemonKind.js';
import type { HostAddresses } from '../src/providers/provider.js';
import { doctorReport, type DoctorFacts } from '../src/doctor.js';
import { envSettings } from '../src/config/envCatalog.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';

/**
 * Hatchabot under rootless Docker — one tenant of a shared host (the cloud's
 * S0 seam). Measured in an LXD VM on 2026-09-25: the host cannot reach a
 * container's address, `host-gateway` points into the tenant's own namespace,
 * and containers reach the host's loopback at 10.0.2.2 once host loopback is
 * on. The provider adapts to each; root Docker is untouched.
 */

/** A docker stub that answers like a daemon of the given kind. */
function stubDocker(kind: 'root' | 'rootless' | 'desktop') {
  const dir = mkdtempSync(join(tmpdir(), 'hb-rootless-'));
  const log = join(dir, 'argv.log');
  const seedInput = join(dir, 'seed.gz');
  const stub = join(dir, 'docker');
  writeFileSync(stub, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$*" in *seed.sh*) cat > "\${0%/*}/seed.gz";; esac
case "$1 $2" in
  "info --format") echo '29.1.3|${kind === 'desktop' ? 'Docker Desktop' : 'Ubuntu 24.04.3 LTS'}|[name=seccomp,profile=builtin${kind === 'rootless' ? ' name=rootless name=cgroupns' : ''}]' ;;
  "network inspect") echo '172.17.0.1' ;;
  "inspect -f") echo 'running 172.17.0.2 |19107' ;;
esac
exit 0
`, { mode: 0o755 });
  chmodSync(stub, 0o755);
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => { calls.push(String(url)); return new Response('ok', { status: 200 }); }) as typeof fetch;
  const provider = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', fetchImpl, platform: 'linux' });
  return { provider, calls, seedInput, argv: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
}

describe('the Docker provider under rootless Docker', () => {
  afterEach(() => { delete process.env.HATCHABOT_HOST_ALIAS_IP; delete process.env.HATCHABOT_DOCKER_ROOTLESS; });

  it('root Docker: the bridge gateway is bindable, the doorman maps the host alias to host-gateway, health is probed at the container address', async () => {
    const { provider, calls, argv } = stubDocker('root');
    expect(await provider.rootless()).toBe(false);
    expect(await provider.hostGatewayAddress()).toBe('172.17.0.1');
    expect(await provider.hostAddressForAgents()).toBe('172.17.0.1');
    expect(await provider.hostAliasTarget()).toBe('host-gateway');
    const st = await provider.status('mock://kitchen');
    expect(st).toEqual({ phase: 'running', healthy: true });
    expect(calls).toEqual(['http://172.17.0.2:18789/health']);
    await provider.ensureOpsJail({ agentId: 'a1', slug: 'kitchen', opsPort: 8091, consolePort: 19200 });
    expect(argv()).toContain('--add-host host.docker.internal:host-gateway');
    expect(await provider.containerUserFor(process.getuid!(), process.getgid!())).toBe(`${process.getuid!()}:${process.getgid!()}`);
  });

  it('rootless: nothing to bind, the alias points at 10.0.2.2, health is probed on the published loopback port', async () => {
    const { provider, calls, argv, seedInput } = stubDocker('rootless');
    expect(await provider.rootless()).toBe(true);
    expect(await provider.hostGatewayAddress()).toBeUndefined();
    expect(await provider.hostAddressForAgents()).toBe('10.0.2.2');
    expect(await provider.hostAliasTarget()).toBe('10.0.2.2');
    const st = await provider.status('mock://kitchen');
    expect(st).toEqual({ phase: 'running', healthy: true });
    expect(calls).toEqual(['http://127.0.0.1:19107/health']);
    await provider.ensureOpsJail({ agentId: 'a1', slug: 'kitchen', opsPort: 8091, consolePort: 19200 });
    expect(argv()).toContain('--add-host host.docker.internal:10.0.2.2');
    // The workspace seed is streamed in over stdin, as for a remote daemon: the one-shot cannot read this user's private tmp dir.
    await provider.provision({ renderSeedScript, agentId: 'df918a55-88cd-4d00-a17c-b8415a26ceb6', slug: 'kitchen', workspace: { files: { 'SOUL.md': '# soul' }, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} } as never);
    const payload = JSON.parse(gunzipSync(readFileSync(seedInput)).toString('utf8'));
    expect(payload.files).toEqual({ 'SOUL.md': '# soul' });
    expect(payload.script).toContain("cp '/seed/workspace/SOUL.md'");
    const seedRun = argv().split('\n').find((l) => l.startsWith('run --rm') && l.includes('seed'));
    expect(seedRun).toContain('--tmpfs /seed:mode=1777');
    expect(seedRun).toContain('run --rm -i');
    expect(seedRun).not.toContain('/seed:ro');
    // …and the agent container itself knows this machine by name (memory index failed: ENOTFOUND host.docker.internal).
    const agentRun = argv().split('\n').find((l) => l.startsWith('create') || (l.startsWith('run') && l.includes('--memory')));
    expect(agentRun).toContain('--add-host host.docker.internal:10.0.2.2');
    // The service containers read this user's 0600 key files: as container root, which is this user here.
    expect(await provider.containerUserFor(process.getuid!(), process.getgid!())).toBe('0:0');
    expect(await provider.containerUserFor(process.getuid!() + 1, 5)).toBe(`${process.getuid!() + 1}:5`);
    // Asked once: the second answer comes from memory.
    await provider.rootless();
    // (The CPU limit asks `info --format {{json .}}` on each create; that is not this question.)
    expect(argv().split('\n').filter((l) => l.startsWith('info --format') && !l.includes('{{json .}}')).length).toBe(1);
  });

  it('Docker Desktop: no bridge address to bind (the doors take loopback), agents reach the machine as host.docker.internal', async () => {
    const { provider, calls } = stubDocker('desktop');
    expect(await provider.desktop()).toBe(true);
    expect(await provider.rootless()).toBe(false);
    expect(await provider.hostGatewayAddress()).toBeUndefined();
    expect(await provider.hostAddressForAgents()).toBe('host.docker.internal');
    expect(await provider.hostAliasTarget()).toBe('host-gateway');
    // The Mac cannot reach a container's address inside Docker's VM: health is probed on the published port.
    expect(await provider.status('mock://kitchen')).toEqual({ phase: 'running', healthy: true });
    expect(calls).toEqual(['http://127.0.0.1:19107/health']);
  });

  it('HATCHABOT_HOST_ALIAS_IP and HATCHABOT_DOCKER_ROOTLESS override the probe (pasta, an unusual bridge)', async () => {
    process.env.HATCHABOT_DOCKER_ROOTLESS = '1';
    process.env.HATCHABOT_HOST_ALIAS_IP = '169.254.1.2';
    const { provider } = stubDocker('root');
    expect(await provider.rootless()).toBe(true);
    expect(await provider.hostAliasTarget()).toBe('169.254.1.2');
    expect(await provider.hostAddressForAgents()).toBe('169.254.1.2');
    expect(await provider.hostGatewayAddress()).toBeUndefined();
  });
});

describe('what depends on the host address', () => {
  it('doctor says the daemon is rootless and where agents reach the machine', () => {
    const facts: DoctorFacts = {
      nodeVersion: 'v22.22.2', dockerCli: true, dockerDaemon: { ok: true, arch: 'arm64', version: '29.8', rootless: true },
      runtimeImage: { openclawVersion: '2026.9.6', sizeGb: 1.9 },
      envFile: { present: true, secretKey: true, password: false, authMode: 'accounts' },
      db: { path: '/x/hatchabot.sqlite', present: true, sizeMb: 1 },
      service: { manager: 'systemd', active: true, enabled: true },
      controlPlane: { url: 'http://localhost:8101', ok: true, version: '2.79.0' },
      diskFreeGb: 100, backups: { dir: '/b' }, tailscale: { installed: false }, containers: { running: 1, total: 1 },
    };
    const docker = doctorReport(facts).find((l) => l.text.startsWith('Docker 29.8'));
    expect(docker?.level).toBe('ok');
    expect(docker?.text).toContain('rootless: agents reach this machine at 10.0.2.2');
    expect(doctorReport({ ...facts, dockerDaemon: { ok: true, arch: 'arm64', version: '29.8' } }).find((l) => l.text.startsWith('Docker 29.8'))?.text).not.toContain('rootless');
  });

  it.each([['8102', 8102], ['0', 9141]])('gives an agent with peers this instance’s address and the catalogue port for PORT=%s', async (raw, port) => {
    const entry = envSettings.appPort;
    const original = entry.default;
    const w = await makeWorld(undefined, 0, { closeDatabase: true });
    try {
      entry.default = '9141';
      vi.stubEnv('PORT', raw);
      vi.stubEnv('HATCHABOT_INTERNAL_URL', undefined);
      (w.provider as unknown as { hostAddresses: HostAddresses }).hostAddresses = { hostGatewayAddress: async () => undefined, desktop: async () => false, loopbackPeers: async () => ({ rootless: true, desktop: false }), hostAddressForAgents: async () => '10.0.2.2', agentProxySource: async () => undefined };
      const a = await seedRunningAgent(w, { id: 'a1', slug: 'one', accountId: 'onebot' });
      const b = await seedRunningAgent(w, { id: 'a2', slug: 'two', accountId: 'twobot' });
      expect((await w.f.inject({ method: 'POST', url: '/v1/agent-peers/mesh', headers: as(), payload: { agentIds: [a, b], connect: true } })).statusCode).toBe(200);
      const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${a}/rebuild`, headers: as() });
      expect(r.statusCode, r.body).toBe(202);
      await vi.waitFor(() => expect(w.provider.lastSpec?.env.HATCHABOT_INTERNAL_URL).toBe(`http://10.0.2.2:${port}`), { timeout: 2_000 });
      expect(w.provider.lastSpec?.agentId).toBe(a);
    } finally {
      try { await w.routes?.stop(); } finally { entry.default = original; vi.unstubAllEnvs(); }
    }
  });
});

describe('the 30th audit: the daemon probe and the prefix', () => {
  it('a docker info that fails is asked again once the daemon is up, and stats find THIS install\'s prefix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-probe-'));
    const stub = join(dir, 'docker');
    writeFileSync(stub, `#!/usr/bin/env bash
case "$1 $2" in
  "info --format") [ -f ${JSON.stringify(join(dir, 'up'))} ] || exit 1; echo '29.1.3|Ubuntu 24.04|[name=seccomp,profile=builtin name=rootless name=cgroupns]' ;;
  "stats --no-stream") printf '%s\\n' '{"Name":"t1-embedder","CPUPerc":"1.00%","MemUsage":"100MiB / 2GiB","PIDs":"3"}' '{"Name":"hatchabot-other","CPUPerc":"1.00%","MemUsage":"100MiB / 2GiB","PIDs":"3"}' ;;
esac
exit 0
`, { mode: 0o755 });
    chmodSync(stub, 0o755);
    const provider = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', prefix: 't1' });
    expect(await provider.rootless()).toBe(false); // dockerd not up yet: the answer for now…
    writeFileSync(join(dir, 'up'), '');
    expect(await provider.rootless()).toBe(true);  // …not for the life of the process
    const rows = await provider.stats();
    expect(rows.map((r) => r.name)).toEqual(['t1-embedder']);
  });

  // A docker CLI before 28.1, asked with a format while the daemon is down,
  // prints the template's own text, writes the connection error to stderr
  // and exits 0; later ones exit 1 (HB-1720's first review).
  it.each([['exits 1', 1], ['exits 0 and prints the template (a docker CLI before 28.1)', 0]] as const)(
    'loopbackPeers, rootless(), desktop() and the gateway read: a daemon that did not answer is no answer, never "neither", when the client %s; the settings answer without asking (HB-1720)', async (_, exitCode) => {
      const dir = mkdtempSync(join(tmpdir(), 'hb-peers-'));
      const stub = join(dir, 'docker'), up = join(dir, 'up'), log = join(dir, 'argv.log');
      // Its own environment is the provider's (none here): builtins and full paths only.
      writeFileSync(stub, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ ! -f ${JSON.stringify(up)} ]; then
  [ "$1" = info ] && [ ${exitCode} = 0 ] && echo '||[]'
  echo 'Cannot connect to the Docker daemon at unix:///fixture.sock. Is the docker daemon running?' >&2
  [ "$1" = info ] && exit ${exitCode}
  exit 1
fi
[ "$1" = network ] && { echo 172.17.0.1; exit 0; }
[ "$1" = info ] || exit 0
/bin/cat ${JSON.stringify(up)}
`, { mode: 0o755 });
      const asks = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('info ')).length : 0);
      const make = (env: NodeJS.ProcessEnv) => new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', env, platform: 'linux' });
      const provider = make({});
      // rootless() and desktop() read it as no, for now; the gateway read and loopbackPeers say Docker did not answer, with its words.
      expect(await provider.rootless()).toBe(false);
      expect(await provider.desktop()).toBe(false);
      await expect(provider.hostGatewayAddress()).rejects.toMatchObject({ message: expect.stringContaining('Cannot connect to the Docker daemon') });
      await expect(provider.loopbackPeers()).rejects.toMatchObject({
        message: expect.stringContaining('Cannot connect to the Docker daemon'), userMessage: 'Docker did not answer. Try again once it is running.',
      });
      // None of those was kept: once it answers rootless, each says so.
      writeFileSync(up, '29.1.3|Ubuntu 24.04|[name=seccomp,profile=builtin name=rootless name=cgroupns]\n');
      expect(await provider.hostGatewayAddress()).toBeUndefined();
      expect(await provider.rootless()).toBe(true);
      expect(await provider.loopbackPeers()).toEqual({ rootless: true, desktop: false });
      // Once answered, from memory.
      const asked = asks();
      expect(await provider.loopbackPeers()).toEqual({ rootless: true, desktop: false });
      expect(asks()).toBe(asked);
      // Another provider, Docker Desktop: asked once, and its gateway is not bound here.
      writeFileSync(up, '29.1.3|Docker Desktop|[name=seccomp,profile=builtin]\n');
      const desktop = make({});
      expect(await desktop.loopbackPeers()).toEqual({ rootless: false, desktop: true });
      expect(await desktop.hostGatewayAddress()).toBeUndefined();
      expect(asks()).toBe(asked + 1);
      // Both settings: nothing asked. One: it, and the daemon for the other.
      expect(await make({ HATCHABOT_DOCKER_ROOTLESS: '1', HATCHABOT_DOCKER_DESKTOP: 'false' }).loopbackPeers()).toEqual({ rootless: true, desktop: false });
      expect(asks()).toBe(asked + 1);
      writeFileSync(up, '29.1.3|Docker Desktop|[name=seccomp name=rootless]\n');
      expect(await make({ HATCHABOT_DOCKER_DESKTOP: '0' }).loopbackPeers()).toEqual({ rootless: true, desktop: false });
      expect(asks()).toBe(asked + 2);
      // Root Docker that answered: the bridge gateway, as before.
      writeFileSync(up, '29.1.3|Ubuntu 24.04|[name=seccomp,profile=builtin]\n');
      expect(await make({}).hostGatewayAddress()).toBe('172.17.0.1');
    });

  it('daemonKind: only a server field says the daemon answered; what it said reads as before (HB-1720)', () => {
    const down = 'Cannot connect to the Docker daemon at unix:///fixture.sock. Is the docker daemon running?\n';
    // Every way a client says nothing of the daemon: the template's own text, exit 0 or not, or nothing.
    for (const [code, stdout] of [[0, '||[]\n'], [0, '|[]\n'], [0, ''], [1, '||[]\n'], [1, '']] as const) {
      expect(daemonKind(code, stdout, down)).toEqual({ rootless: false, desktop: false, unanswered: down.trim() });
    }
    // 28.1 and later exit 0 for a server error that is not a connection failure: no answer either.
    expect(daemonKind(0, '||[]\n', 'Error response from daemon: fixture failure\n').unanswered).toBe('Error response from daemon: fixture failure');
    expect(daemonKind(0, '  |Ubuntu|[]\n', '').unanswered).toBe('docker info named no server');
    expect(daemonKind(125, '', '').unanswered).toBe('docker info exited 125');
    expect(daemonKind(1, '29.1.3|Ubuntu 24.04|[name=rootless]\n', 'fixture failure').unanswered).toBe('fixture failure');
    // What an answer says.
    expect(daemonKind(0, '29.1.3|Ubuntu 24.04.3 LTS|[name=seccomp,profile=builtin]\n', '')).toEqual({ rootless: false, desktop: false });
    expect(daemonKind(0, '29.1.3|Ubuntu 24.04.3 LTS|[name=seccomp,profile=builtin name=rootless name=cgroupns]\n', '')).toEqual({ rootless: true, desktop: false });
    expect(daemonKind(0, '28.0.4|Docker Desktop|[name=seccomp,profile=builtin name=cgroupns]\n', 'WARNING: fixture warning\n')).toEqual({ rootless: false, desktop: true });
    expect(DAEMON_KIND_FORMAT.split('|')[0]).toBe('{{.ServerVersion}}');
  });
});

describe('the 30th audit: the isolated manager is probed through its doorman', () => {
  it('with no published port of its own, the console port on its label is the way in — no CLI exec', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-mgr-'));
    const log = join(dir, 'argv.log');
    const stub = join(dir, 'docker');
    writeFileSync(stub, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$1 $2" in
  "info --format") echo '29.1.3|Ubuntu 24.04|[name=seccomp,profile=builtin name=rootless name=cgroupns]' ;;
  "inspect -f") echo 'running 172.20.0.2 ||19150' ;;
esac
exit 0
`, { mode: 0o755 });
    chmodSync(stub, 0o755);
    const calls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => { calls.push(String(url)); return new Response('ok', { status: 200 }); }) as typeof fetch;
    const provider = new LocalDockerProvider({ volumeEvent: () => {}, docker: stub, image: 'test-image:latest', fetchImpl, platform: 'linux' });
    expect(await provider.status('mock://manager')).toEqual({ phase: 'running', healthy: true });
    expect(calls).toEqual(['http://127.0.0.1:19150/health']);
    expect(readFileSync(log, 'utf8')).not.toMatch(/^exec .* health$/m);
  });
});
