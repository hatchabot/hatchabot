import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import dns from 'node:dns';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { addressesOf, dockerContextLines, doctorReport, doctorTarget, envMap, probeControlPlane, serviceDockerEnv, servicePort, serviceUrl, zonedTarget, type DoctorFacts } from '../src/doctor.js';
import { withServiceSettings } from '../src/config/liveSettings.js';
import { contextRecordPath, pinDockerContext } from '../src/providers/dockerContext.js';
import { RUNTIME_MISSING_REASON } from '../src/orchestrator/lifecycle/reconcile.js';
import { ENV_SETTINGS } from '../src/config/envCatalog.js';
import { installFixtureDoctor } from './helpers/doctorRepair.js';
import { pathEntry, fixtureBin, fixtureToolPath, scriptEnv, shellWord } from './helpers/scriptEnv.js';
import { inlineComments } from '../src/config/envFile.js';

/**
 * The deep audit of v2.177.0 (2026-11-07): `hatchabot doctor` asked
 * http://localhost:8080 and the shell's Docker whatever the service's .env
 * said (HB-0549, HB-0550), and its HTTPS probe could wait for good on an
 * answer cut off in its body (HB-0551).
 */

describe('doctor asks the listener the service is set up with (HB-0549)', () => {
  it('scheme, port and bind address come from the .env, as restart.sh reads them', () => {
    expect(serviceUrl({})).toBe('http://localhost:8080');
    expect(serviceUrl({ PORT: '9137' })).toBe('http://localhost:9137');
    expect(serviceUrl({ PORT: '9137', HATCHABOT_BIND: '0.0.0.0', HATCHABOT_TLS_CERT: '/made-up/cert.pem' })).toBe('https://localhost:9137');
    expect(serviceUrl({ HATCHABOT_BIND: '192.0.2.7' })).toBe('http://192.0.2.7:8080');
    expect(serviceUrl({ HATCHABOT_BIND: 'fd00::7' })).toBe('http://[fd00::7]:8080');
    expect(serviceUrl({ HATCHABOT_BIND: '[fd00::7]', PORT: 'not-a-port' })).toBe('http://[fd00::7]:8080');
    // A zone's % is %25 in a URL (RFC 6874; HB-1378).
    expect(serviceUrl({ HATCHABOT_BIND: 'fe80::7%eth0' })).toBe('http://[fe80::7%25eth0]:8080');
  });
});

describe('a saved local URL does not hide a PORT or bind change in the .env', () => {
  const own = new Set(['localhost', '::1', '0.0.0.0', 'made-up-box', '192.0.2.10']);
  const env = { PORT: '9137' };
  // A made-up resolver: names that resolve to this machine, one elsewhere, one that never answers.
  const names: Record<string, string[]> = {
    'made-up-box.example.org': ['192.0.2.10'], 'made-up-box.local': ['::ffff:192.0.2.10'],
    'made-up-box.tail-made-up.ts.net': ['100.64.0.10', '127.0.1.1'], 'hatchabot.example.org': ['192.0.2.99'],
  };
  const resolve = async (h: string) => {
    if (h === 'slow.example.org') return new Promise<string[]>(() => {});
    return names[h] ?? [];
  };
  const target = (flag: string | undefined, saved: string | undefined, e: Record<string, string> = env) => doctorTarget(flag, saved, e, own, resolve);
  it('setup-host.sh\'s saved http://127.0.0.1:<PORT> gives way to the .env\'s listener', async () => {
    expect(await target(undefined, 'http://127.0.0.1:8090')).toBeUndefined();
    expect(await target(undefined, 'http://localhost:8090')).toBeUndefined();
    expect(await target(undefined, 'http://[::1]:8090')).toBeUndefined();
    expect(await target(undefined, 'https://made-up-box:8090')).toBeUndefined();
    expect(await target(undefined, 'https://192.0.2.10:8090/')).toBeUndefined();
  });
  it('a saved address with a zone, as setup saves one for a zoned bind address, is judged by its address: this machine\'s gives way to the .env\'s listener (HB-1539)', async () => {
    const withLinkLocal = new Set([...own, 'fe80::10']);
    const zoned = (saved: string, e: Record<string, string> = env) => doctorTarget(undefined, saved, e, withLinkLocal, resolve);
    for (const saved of ['http://[fe80::10%25eth0]:9137', 'http://[FE80::10%eth0]:9137', 'https://[fe80::10%25eth0]:9137/']) {
      expect(await zoned(saved, { PORT: '9200', HATCHABOT_BIND: 'fe80::10%eth0' }), saved).toBeUndefined();
    }
    // Another machine's link-local address, or no .env to go by: kept as chosen.
    expect(await zoned('http://[fe80::99%25eth0]:9137')).toBe('http://[fe80::99%25eth0]:9137');
    expect(await zoned('http://[fe80::10%25eth0]:9137', {})).toBe('http://[fe80::10%25eth0]:9137');
  });
  it('a full name, a .local name or a tailnet name for this machine is this machine', async () => {
    expect(await target(undefined, 'https://made-up-box.example.org:8090')).toBeUndefined();
    expect(await target(undefined, 'https://made-up-box.local:8090')).toBeUndefined();
    expect(await target(undefined, 'https://made-up-box.tail-made-up.ts.net')).toBeUndefined();
  });
  it('a saved remote URL is kept, and so is a local one when there is no .env to go by', async () => {
    expect(await target(undefined, 'https://hatchabot.example.org')).toBe('https://hatchabot.example.org');
    expect(await target(undefined, 'http://192.0.2.99:8090')).toBe('http://192.0.2.99:8090');
    expect(await target(undefined, 'https://unknown.example.org')).toBe('https://unknown.example.org');
    expect(await target(undefined, 'http://127.0.0.1:8090', {})).toBe('http://127.0.0.1:8090');
  });
  it('a name that does not resolve in time is judged as before, within the limit', async () => {
    // On faked timers: the lookup that never answers is given up at its limit, not before, whatever the
    // machine's speed (HB-1631).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const bounded = (h: string) => addressesOf(h, 50, resolve);
      let judged = false;
      const slow = doctorTarget(undefined, 'https://slow.example.org', env, own, bounded).finally(() => { judged = true; });
      await vi.advanceTimersByTimeAsync(49);
      expect(judged, 'judged before the lookup\'s limit').toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(judged, 'still waiting on the lookup at its limit').toBe(true);
      expect(await slow).toBe('https://slow.example.org');
      expect(await doctorTarget(undefined, 'https://made-up-box.local', env, own, bounded)).toBeUndefined();
      expect(await addressesOf('broken.example.org', 50, () => Promise.reject(new Error('made-up ENOTFOUND')))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('--url still wins', async () => {
    expect(await target('http://127.0.0.1:8090', 'https://hatchabot.example.org')).toBe('http://127.0.0.1:8090');
    expect(await target(undefined, undefined)).toBeUndefined();
  });
  it('takes its fallback from the same port entry that documents the install', () => {
    const entry = ENV_SETTINGS.find((setting) => setting.name === 'PORT')!;
    const original = entry.default;
    try {
      entry.default = '9141';
      expect(servicePort({})).toBe(9141);
      expect(servicePort({ PORT: '0' })).toBe(9141);
      expect(servicePort({ PORT: 'bad' })).toBe(9141);
      expect(servicePort({ PORT: '9142' })).toBe(9142);
    } finally { entry.default = original; }
  });
  it('uses the supplied service environment even when the shell has a port', () => {
    vi.stubEnv('PORT', '9123');
    try {
      const cases: Array<[string | undefined, number]> = [
        [undefined, 8080], ['', 8080], ['0', 8080], ['  ', 8080], ['9137 # note', 8080],
        [' 9137 ', 9137], ['0x23C1', 9153], ['-2', -2], ['1.5', 1.5], ['Infinity', Infinity],
      ];
      for (const [value, port] of cases) expect(servicePort({ PORT: value }), String(value)).toBe(port);
      expect(serviceUrl({})).toBe('http://localhost:8080');
    } finally { vi.unstubAllEnvs(); }
  });
});

// restart.sh probes the same listener in shell: its lines that work out the
// address, with the functions they call, run alone in a sandbox, against
// serviceUrl.
describe('serviceUrl and scripts/restart.sh work out the same listener', () => {
  const script = readFileSync('scripts/restart.sh', 'utf8');
  // Its functions are scripts/service-env.sh's, which it reads (HB-1634).
  const library = `. ${JSON.stringify(join(process.cwd(), 'scripts', 'service-env.sh'))}\n`;
  const from = script.indexOf('\nenv_named PORT HATCHABOT_TLS_CERT HATCHABOT_BIND HATCHABOT_PUBLIC_URL\n') + 1;
  const to = script.indexOf('\n', script.indexOf('LISTENER="'));
  const cases: string[] = [
    '',
    'PORT=9137\n',
    'PORT="9137"\nHATCHABOT_BIND=192.0.2.5\n',
    'HATCHABOT_BIND=0.0.0.0\nHATCHABOT_TLS_CERT=/made-up/cert.pem\n',
    'HATCHABOT_BIND=fd00::5\nPORT=9000\n',
    'HATCHABOT_BIND=[fd00::6]\n',
    "PORT=1\nPORT='2'\n",
    'PORT = 9137\n  HATCHABOT_TLS_CERT =/made-up/cert.pem\nHATCHABOT_BIND= 192.0.2.10\n',
    'PORT=0x23C1\n',
    'PORT=\nHATCHABOT_TLS_CERT=\n',
    // The names from before the rename, which the service takes when the new ones are not set (HB-1529).
    'AGENTCLAW_BIND=192.0.2.10\nAGENTCLAW_TLS_CERT=/made-up/cert.pem\nPORT=9137\n',
    'AGENTCLAW_BIND=192.0.2.10\nHATCHABOT_BIND=\nAGENTCLAW_TLS_CERT=/made-up/cert.pem\n',
    // Saved with Windows line endings: a carriage return ends the value, as systemd reads it (HB-1529, HB-1530).
    'PORT=9137\r\nHATCHABOT_BIND=192.0.2.5\r\nHATCHABOT_TLS_CERT=/made-up/cert.pem\r\n',
    // A link-local address with its zone: the % written %25, as RFC 6874 has it (HB-1378).
    'HATCHABOT_BIND=fe80::5%eth0\nPORT=9137\n',
  ];
  // A "# note" after a value is part of it, as systemd keeps it: a PORT with
  // one is no port, read by both as 8080 (where the service listens then,
  // review of HB-1529), and doctor names each such setting (HB-0634). Read by sed, with the note
  // taken off, restart.sh and doctor parted here (HB-1529).
  const noted: Array<[string, string[]]> = [
    ['PORT=9137 # moved off 8080\n', ['PORT']],
    ['HATCHABOT_BIND=192.0.2.5\t# the LAN\nPORT=9000\n', ['HATCHABOT_BIND']],
  ];
  it.skipIf(process.platform === 'win32')('for each .env: old names, CRLF and a "# note" after a value too', () => {
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const part = `${library}${script.slice(from, to)}`;
    const sandbox = mkdtempSync(join(tmpdir(), 'hb-restart-url-'));
    try {
      // Select the service manager explicitly so both readers can be checked on the same machine.
      const bin = join(sandbox, 'bin');
      mkdirSync(bin);
      const bash = execFileSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim();
      for (const tool of ['grep', 'sed', 'env']) {
        const real = execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
        writeFileSync(join(bin, tool), `#!/bin/sh\nexec ${real} "$@"\n`, { mode: 0o755 });
      }
      symlinkSync(process.execPath, join(bin, 'node'));
      const binEntry = pathEntry(bin);
      const listener = (text: string, platform: 'linux' | 'darwin' = 'linux') => {
        writeFileSync(join(bin, 'uname'), `#!/bin/sh\necho ${platform === 'darwin' ? 'Darwin' : 'Linux'}\n`, { mode: 0o755 });
        writeFileSync(join(sandbox, '.env'), text);
        return execFileSync(bash, ['-c', `set -euo pipefail\n${part}\nprintf '%s' "$LISTENER"`], {
          cwd: sandbox, encoding: 'utf8', env: scriptEnv(sandbox, binEntry),
        });
      };
      for (const text of cases) {
        const shell = listener(text);
        expect(serviceUrl(envMap(join(sandbox, '.env'), 'linux')), JSON.stringify(text)).toBe(shell);
        expect(inlineComments(text), JSON.stringify(text)).toEqual([]);
      }
      expect(listener(cases.at(-4)!)).toBe('https://192.0.2.10:9137');
      expect(listener(cases.at(-2)!)).toBe('https://192.0.2.5:9137');
      expect(listener(cases.at(-1)!)).toBe('http://[fe80::5%25eth0]:9137');
      for (const [text, names] of noted) {
        const shell = listener(text);
        expect(serviceUrl(envMap(join(sandbox, '.env'), 'linux')), JSON.stringify(text)).toBe(shell);
        expect(inlineComments(text), JSON.stringify(text)).toEqual(names);
      }
      expect(listener(noted[0]![0])).toBe('http://localhost:8080');
      const exported = 'PORT=8123\nexport PORT="9137" # port for launchd\n';
      for (const platform of ['linux', 'darwin'] as const) {
        const shell = listener(exported, platform);
        expect(serviceUrl(envMap(join(sandbox, '.env'), platform))).toBe(shell);
        expect(shell).toBe(platform === 'darwin' ? 'http://localhost:9137' : 'http://localhost:8123');
      }
      for (const text of [
        `export PORT="91"'37' # listener\n`,
        'BASE_PORT=9137\nexport PORT=$BASE_PORT\n',
      ]) {
        expect(listener(text, 'darwin')).toBe('http://localhost:9137');
        expect(() => envMap(join(sandbox, '.env'), 'darwin')).toThrow(/unresolved PORT/i);
      }
    } finally { rmSync(sandbox, { recursive: true, force: true }); }
  });
});

describe('service_port reads PORT as the service and doctor do, in the one copy each script that asks the listener reads (HB-1529, HB-1634)', () => {
  const SCRIPTS = ['restart.sh', 'setup-host.sh', 'first-run-link.sh', 'upgrade.sh', 'deploy-release.sh'];
  const fnOf = (script: string) => {
    const src = readFileSync(join('scripts', script), 'utf8');
    const at = src.indexOf('\nservice_port() {\n');
    expect(at, script).toBeGreaterThan(0);
    return src.slice(src.lastIndexOf('\n# service_port VALUE:', at) + 1, src.indexOf('\n}\n', at) + 3);
  };
  it('one copy, scripts/service-env.sh\'s, and each script that asks the listener reads it', () => {
    fnOf('service-env.sh');
    for (const script of SCRIPTS) {
      const src = readFileSync(join('scripts', script), 'utf8');
      expect(src, script).not.toMatch(/^service_port\(\) \{/m);
      expect(src, script).toMatch(/service-env\.sh/);
    }
  });
  it.skipIf(process.platform === 'win32')('each value as servicePort reads it; with no node, digits alone, the white space Number drops taken off', () => {
    const values = ['', '9137', ' 9137 ', '09137', '9137 # moved', '9137\t# x', '0', 'not-a-port', '0x23C1', '-p', '--help', '9137\f', '\v9137\r\n'];
    const sandbox = mkdtempSync(join(tmpdir(), 'hb-service-port-'));
    try {
      const withNode = join(sandbox, 'with'), without = join(sandbox, 'without');
      mkdirSync(withNode); mkdirSync(without);
      symlinkSync(process.execPath, join(withNode, 'node'));
      const bash = execFileSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim();
      const port = (folder: string, v: string) => execFileSync(bash, ['-c', `set -euo pipefail\n${fnOf('service-env.sh')}\nservice_port "$1"`, '_', v], { encoding: 'utf8', env: { HOME: sandbox, PATH: folder } });
      const withNodeEntry = pathEntry(withNode), withoutEntry = pathEntry(without);
      for (const v of values) expect(port(withNodeEntry, v), JSON.stringify(v)).toBe(String(servicePort({ PORT: v })));
      expect(values.map((v) => port(withoutEntry, v).trim())).toEqual(['8080', '9137', '9137', '9137', '8080', '8080', '8080', '8080', '8080', '8080', '8080', '9137', '9137']);
    } finally { rmSync(sandbox, { recursive: true, force: true }); }
  });
});

describe('doctor asks the service\'s Docker (HB-0550)', () => {
  it('the .env\'s DOCKER_* settings go over the shell\'s, and nothing else of the .env', () => {
    const env = serviceDockerEnv({ DOCKER_HOST: 'unix:///made-up/service.sock', DOCKER_TLS_VERIFY: '1', HATCHABOT_PASSWORD: 'made-up' }, { PATH: '/made-up/bin', DOCKER_HOST: 'unix:///made-up/shell.sock' });
    expect(env).toEqual({ PATH: '/made-up/bin', DOCKER_HOST: 'unix:///made-up/service.sock', DOCKER_TLS_VERIFY: '1' });
  });

  it('the shell\'s own DOCKER_* settings are dropped: the service never sees them', () => {
    const env = serviceDockerEnv({ HATCHABOT_PASSWORD: 'made-up' }, {
      PATH: '/made-up/bin', DOCKER_CONTEXT: 'made-up-remote', DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: '/made-up/certs', DOCKER_HOST: 'tcp://192.0.2.9:2376',
    });
    expect(env).toEqual({ PATH: '/made-up/bin' });
  });
});

/** Each gatherFacts child probes two HTTP listeners, both owned by this suite. */
function fixtureListener() {
  const server = createHttpServer((_req, res) => { res.end('<html><script>HATCHABOT_VERSION="9.8.7"</script></html>'); });
  beforeAll(() => new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  }));
  afterAll(() => { server.close(); });
  return () => (server.address() as { port: number }).port;
}

describe('gatherFacts on a sandboxed machine: the .env\'s listener and Docker (HB-0549, HB-0550)', () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'hb-doctor-targets-')); });
  const cleanup: string[] = [];
  afterAll(() => { for (const path of cleanup) rmSync(path, { recursive: true, force: true }); });
  const mainPort = fixtureListener();
  const proxyPort = fixtureListener();
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('probes the .env\'s listener, not the shell\'s, and runs every docker call against the .env\'s Docker only', async () => {
    const work = mkdtempSync(join(dir, 'work-'));
    const bin = fixtureBin(work, cleanup);
    const path = fixtureToolPath(bin, []);
    installFixtureDoctor(work, bin);
    const log = join(dir, 'docker.log');
    const inspectStatus = join(dir, 'image-inspect-status');
    writeFileSync(log, '');
    // A docker that records who it was asked to talk to; /bin/sh and builtins only.
    writeFileSync(join(bin, 'docker'), `#!/bin/sh
printf '%s|%s|%s\\n' "$DOCKER_HOST" "\${DOCKER_CONTEXT:-none}" "$*" >> ${JSON.stringify(log)}
if [ "$*" = 'image inspect --format {{ index .Config.Labels "org.agentclaw.openclaw-version" }}|{{.Size}} made-up-service-image:1' ]; then
  exec 3> ${shellWord(inspectStatus)}
  trap 'echo "$?" >&3' 0
  echo 'Error: No such image: made-up-service-image:1' >&2
  exit 1
fi
# The image is missing until pulled: the repair looks first, then pulls, then checks.
if [ "$1 $2 $3" = 'image inspect --' ] && [ ! -e ${shellWord(join(dir, 'pulled'))} ]; then exit 1; fi
case "$1" in
  --version) printf 'Docker version 99.0\\n' ;;
  version) printf '99.0|arm64\\n' ;;
  pull) : > ${shellWord(join(dir, 'pulled'))} ;;
  image) printf 'fixture|1000\\n' ;;
  ps) printf 'made-up-service-kitchen-a1b2c3d4|bridge|running\\nmade-up-shell-garden-e5f6a7b8|bridge|running\\n' ;;
  network) printf '\\n' ;;
esac
exit 0
`, { mode: 0o755 });
    writeFileSync(join(work, '.env'), [
      `PORT=${mainPort()}`, `HATCHABOT_PROXY_PORT=${proxyPort()}`, 'HATCHABOT_BIND=127.0.0.1', 'DOCKER_HOST=unix:///made-up/service.sock',
      'HATCHABOT_IMAGE=made-up-service-image:1', 'HATCHABOT_PREFIX=made-up-service', 'HATCHABOT_AGENT_NETWORK=made-up-service-net',
      `HATCHABOT_DB=${join(work, 'service.sqlite')}`, `HATCHABOT_BACKUP_DIR=${join(work, 'service-backups')}`, '',
    ].join('\n'));
    const code = `const { gatherFacts } = await import(${JSON.stringify(resolve('src/doctor.ts'))}); process.chdir(${JSON.stringify(work)}); console.log('FACTS ' + JSON.stringify(await gatherFacts()));`;
    // Not spawnSync: the made-up service answers from this process.
    const r = await new Promise<{ stdout: string; stderr: string }>((done) => execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: resolve('.'), encoding: 'utf8', timeout: 60_000,
      // The shell's own listener settings, which are not the service's.
      env: {
        HOME: dir, PATH: path, DOCKER_HOST: 'unix:///made-up/shell.sock', DOCKER_CONTEXT: 'made-up-shell-context', HATCHABOT_TAILSCALE_BIN: join(bin, 'no-tailscale'),
        PORT: '1', HATCHABOT_BIND: '192.0.2.8', HATCHABOT_TLS_CERT: '/made-up/shell-cert.pem',
        // …and the rest of the shell's own, none of which the service reads.
        HATCHABOT_IMAGE: 'made-up-shell-image:1', HATCHABOT_PREFIX: 'made-up-shell', HATCHABOT_AGENT_NETWORK: 'bridge',
        HATCHABOT_DB: '/made-up/shell.sqlite', HATCHABOT_BACKUP_DIR: '/made-up/shell-backups',
        HATCHABOT_AGENT_SWAP: '1g', HATCHABOT_PUBLIC_ACCESS: 'funnel',
      },
    }, (_err, stdout, stderr) => done({ stdout: String(stdout), stderr: String(stderr) })));
    const line = r.stdout.split('\n').find((l) => l.startsWith('FACTS '));
    expect(line, r.stderr).toBeDefined();
    const facts = JSON.parse(line!.slice('FACTS '.length));
    expect(facts.controlPlane).toEqual({ url: `http://localhost:${mainPort()}`, ok: true, version: '9.8.7' });
    expect(facts.proxyListener).toEqual({ port: proxyPort(), ok: true });
    expect(facts.dockerDaemon).toMatchObject({ ok: true, version: '99.0', arch: 'arm64' });
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    expect(calls.length).toBeGreaterThan(2);
    expect(calls.every((c) => c.startsWith('unix:///made-up/service.sock|none|')), calls.join('\n')).toBe(true);
    expect(calls.some((c) => c.includes('image inspect') && c.endsWith(' made-up-service-image:1')), calls.join('\n')).toBe(true);
    expect(readFileSync(inspectStatus, 'utf8').trim()).toBe('1');
    const repair = doctorReport(facts).find(l => l.text === 'Runtime image made-up-service-image:1 is missing — agents cannot start')!;
    const command = repair.fix!.trim().split('\n').at(-1)!;
    const result = spawnSync('/bin/sh', ['-c', command], { cwd: dir, encoding: 'utf8',
      env: scriptEnv(dir, path, { DOCKER_HOST: 'unix:///made-up/shell.sock', DOCKER_CONTEXT: 'shell' }) });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(log, 'utf8').trimEnd().split('\n').slice(calls.length)).toEqual([
      'unix:///made-up/service.sock|none|image inspect -- made-up-service-image:1',
      'unix:///made-up/service.sock|none|pull -- made-up-service-image:1',
      'unix:///made-up/service.sock|none|image inspect -- made-up-service-image:1',
    ]);
    // The .env's prefix and network: its one container, on the old shared network.
    // And that network, made without the option that keeps agents apart (HB-2131).
    expect(facts.containers).toEqual({ running: 1, total: 1, sharedNetwork: 1, openNetwork: 'made-up-service-net' });
    expect(facts.db.path).toBe(join(work, 'service.sqlite'));
    expect(facts.backups.dir).toBe(join(work, 'service-backups'));
    expect(facts.publicAccess.on).toBe(false);
    expect(facts.swap?.fleet ?? 'off').toBe('off');
  }, 90_000);

  // Empty is the default, as the service and the scripts read it (HB-1731): docker refuses an empty name.
  it('an empty HATCHABOT_IMAGE and HATCHABOT_PREFIX in the .env are the defaults: the image looked at and the containers counted are hatchabot\'s', async () => {
    const bin = mkdtempSync(join(dir, 'bin-'));
    const work = mkdtempSync(join(dir, 'work-'));
    const log = join(dir, 'docker-empty.log');
    writeFileSync(log, '');
    writeFileSync(join(bin, 'docker'), `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$1" in
  --version) printf 'Docker version 99.0\\n' ;;
  version) printf '99.0|arm64\\n' ;;
  ps) printf 'hatchabot-kitchen-a1b2c3d4|hatchabot-agents|running\\nmade-up-other-garden-e5f6a7b8|bridge|running\\n' ;;
  volume) printf 'hatchabot-kitchen-1-vol\\n' ;;
esac
exit 0
`, { mode: 0o755 });
    writeFileSync(join(work, '.env'), [`PORT=${mainPort()}`, `HATCHABOT_PROXY_PORT=${proxyPort()}`, 'HATCHABOT_BIND=127.0.0.1', 'HATCHABOT_IMAGE=', 'HATCHABOT_PREFIX=', `HATCHABOT_DB=${join(work, 'service.sqlite')}`, ''].join('\n'));
    // One agent of this machine, whose volume the Docker has under hatchabot's name (the start's test names it the same).
    const db = new Database(join(work, 'service.sqlite'));
    db.exec("CREATE TABLE agents (id TEXT, name TEXT, runtime_ref TEXT, state TEXT, state_reason TEXT); INSERT INTO agents VALUES ('kitchen', 'kitchen', 'docker://hatchabot-kitchen-1', 'RUNNING', NULL)");
    db.close();
    const code = `const { gatherFacts } = await import(${JSON.stringify(resolve('src/doctor.ts'))}); process.chdir(${JSON.stringify(work)}); console.log('FACTS ' + JSON.stringify(await gatherFacts()));`;
    const r = await new Promise<{ stdout: string; stderr: string }>((done) => execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: resolve('.'), encoding: 'utf8', timeout: 60_000,
      env: { HOME: dir, PATH: pathEntry(bin), HATCHABOT_TAILSCALE_BIN: join(bin, 'no-tailscale') },
    }, (_err, stdout, stderr) => done({ stdout: String(stdout), stderr: String(stderr) })));
    const line = r.stdout.split('\n').find((l) => l.startsWith('FACTS '));
    expect(line, r.stderr).toBeDefined();
    const facts = JSON.parse(line!.slice('FACTS '.length));
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    expect(calls.filter((c) => c.startsWith('image inspect')).map((c) => c.split(' ').pop()), calls.join('\n')).toEqual(['hatchabot-runtime:latest']);
    expect(facts.containers).toMatchObject({ running: 1, total: 1 });
    // It looked for the agent's volume and found it by that name: nothing said of a Docker without the agents.
    expect(calls).toContain('volume ls --format {{.Name}}');
    expect(facts.contextUnrecorded).toBeUndefined();
  }, 90_000);

  // The sixth review: the CLI read the .env, then gatherFacts read it again.
  it('the map the CLI read already is used, not the file read again', async () => {
    const bin = mkdtempSync(join(dir, 'bin-'));
    const work = mkdtempSync(join(dir, 'work-'));
    const log = join(dir, 'docker-map.log');
    writeFileSync(log, '');
    writeFileSync(join(bin, 'docker'), `#!/bin/sh
printf '%s\n' "$DOCKER_HOST" >> ${JSON.stringify(log)}
case "$1" in --version) printf 'Docker version 99.0\n' ;; version) printf '99.0|arm64\n' ;; esac
exit 0
`, { mode: 0o755 });
    // The file says one thing; the map handed in says another.
    writeFileSync(join(work, '.env'), 'PORT=1\nDOCKER_HOST=unix:///made-up/file.sock\n');
    const map = { PORT: String(mainPort()), HATCHABOT_PROXY_PORT: String(proxyPort()), DOCKER_HOST: 'unix:///made-up/map.sock' };
    const code = `const { gatherFacts } = await import(${JSON.stringify(resolve('src/doctor.ts'))}); process.chdir(${JSON.stringify(work)}); console.log('FACTS ' + JSON.stringify(await gatherFacts(undefined, ${JSON.stringify(map)})));`;
    const r = await new Promise<{ stdout: string; stderr: string }>((done) => execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: resolve('.'), encoding: 'utf8', timeout: 60_000, env: { HOME: dir, PATH: pathEntry(bin), HATCHABOT_TAILSCALE_BIN: join(bin, 'no-tailscale') },
    }, (_err, stdout, stderr) => done({ stdout: String(stdout), stderr: String(stderr) })));
    const line = r.stdout.split('\n').find((l) => l.startsWith('FACTS '));
    expect(line, r.stderr).toBeDefined();
    expect(JSON.parse(line!.slice('FACTS '.length)).controlPlane).toEqual({ url: `http://localhost:${mainPort()}`, ok: true, version: '9.8.7' });
    const hosts = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    expect(hosts.length).toBeGreaterThan(0);
    expect(new Set(hosts)).toEqual(new Set(['unix:///made-up/map.sock']));
  }, 90_000);

  // HB-1982: doctor took a configured certificate it could not use for none, and probed
  // without it. It reads it as the CLI does: where the service opens it, from the install folder.
  it('a relative HATCHABOT_TLS_CERT that cannot be used is said by its place in the install folder, and nothing is probed', async () => {
    const bin = mkdtempSync(join(dir, 'bin-'));
    const work = mkdtempSync(join(dir, 'work-'));
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(work, '.env'), '');
    const map = { PORT: String(mainPort()), HATCHABOT_PROXY_PORT: String(proxyPort()), HATCHABOT_TLS_CERT: 'certs/absent.pem' };
    const code = `const { gatherFacts } = await import(${JSON.stringify(resolve('src/doctor.ts'))}); process.chdir(${JSON.stringify(work)}); console.log('FACTS ' + JSON.stringify(await gatherFacts(undefined, ${JSON.stringify(map)})));`;
    const r = await new Promise<{ stdout: string; stderr: string }>((done) => execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: resolve('.'), encoding: 'utf8', timeout: 60_000, env: { HOME: dir, PATH: pathEntry(bin), HATCHABOT_TAILSCALE_BIN: join(bin, 'no-tailscale') },
    }, (_err, stdout, stderr) => done({ stdout: String(stdout), stderr: String(stderr) })));
    const line = r.stdout.split('\n').find((l) => l.startsWith('FACTS '));
    expect(line, r.stderr).toBeDefined();
    expect(JSON.parse(line!.slice('FACTS '.length)).controlPlane).toEqual({
      url: `https://localhost:${mainPort()}`, ok: false, unusable: { file: `${realpathSync(work)}/certs/absent.pem`, why: 'there is no such file' },
    });
  }, 90_000);
});

describe('the doctor asks the Docker the service runs its agents on, as its start wrote it down, not the docker CLI\'s current context (HB-1728)', () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'hb-doctor-context-')); });
  const mainPort = fixtureListener();
  const proxyPort = fixtureListener();
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /**
   * Docker Engine (`default`) and Docker Desktop (`desktop-linux`) on one
   * machine, picked as the docker CLI picks (DOCKER_HOST, then
   * DOCKER_CONTEXT, then the current context, the file `current`); any other
   * context is one the client does not have. `calls`: the daemon each went to.
   */
  function machine() {
    const bin = mkdtempSync(join(dir, 'bin-')), work = mkdtempSync(join(dir, 'work-'));
    const current = join(bin, 'current'), log = join(bin, 'calls');
    writeFileSync(current, 'default\n');
    writeFileSync(join(bin, 'docker'), `#!/bin/sh
if [ -n "$DOCKER_HOST" ]; then to=$DOCKER_HOST
elif [ -n "$DOCKER_CONTEXT" ]; then to=$DOCKER_CONTEXT
else read -r to < ${JSON.stringify(current)}; fi
printf '%s|%s\\n' "$to" "$*" >> ${JSON.stringify(log)}
if [ "$1 $2" = 'context inspect' ]; then
  shift 4; name=\${1:-$to}
  case "$name" in default|desktop-linux) echo "$name"; exit 0 ;; esac
  echo "context \\"$name\\": context not found: fixture" >&2; exit 1
fi
# A Docker that is not up: the client's words when its daemon does not answer.
case "$to" in *://*) ;; *) if [ -f ${JSON.stringify(bin)}/down-"$to" ] && [ "$1" != --version ]; then echo "Cannot connect to the Docker daemon at unix:///made-up/$to.sock. Is the docker daemon running?" >&2; exit 1; fi ;; esac
case "$1" in --version) printf 'Docker version 99.0\\n' ;; version) printf '99.0|arm64\\n' ;; esac
# The volumes each Docker has (the file vols-<context>), with builtins: the client's PATH is its own folder.
if [ "$1 $2" = 'volume ls' ] && [ -f ${JSON.stringify(bin)}/vols-"$to" ]; then while IFS= read -r v; do echo "$v"; done < ${JSON.stringify(bin)}/vols-"$to"; fi
exit 0
`, { mode: 0o755 });
    const binPath = pathEntry(bin);
    const db = join(work, 'service.sqlite');
    writeFileSync(join(work, '.env'), `PORT=${mainPort()}\nHATCHABOT_PROXY_PORT=${proxyPort()}\nHATCHABOT_BIND=127.0.0.1\nHATCHABOT_DB=${db}\nHATCHABOT_BACKUP_DIR=${join(work, 'backups')}\n`);
    const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => ({ to: l.slice(0, l.indexOf('|')), args: l.slice(l.indexOf('|') + 1) }));
    return {
      bin, binPath, work, db, calls,
      switchTo: (name: string) => writeFileSync(current, `${name}\n`),
      /** The Docker of that context stops answering. */
      down: (name: string) => writeFileSync(join(bin, `down-${name}`), ''),
      /** The volumes the Docker of that context has. */
      volumes: (name: string, ...vols: string[]) => writeFileSync(join(bin, `vols-${name}`), vols.map((v) => `${v}\n`).join('')),
      /** The service's start, as it pins: the same writer, on this machine's client. */
      started: () => withServiceSettings(() => pinDockerContext({ PATH: binPath, HOME: dir }, { info() {}, warn() {} }, { record: contextRecordPath(db) })),
      clear: () => writeFileSync(log, ''),
      facts: async (): Promise<DoctorFacts> => {
        const code = `const { gatherFacts } = await import(${JSON.stringify(resolve('src/doctor.ts'))}); process.chdir(${JSON.stringify(work)}); console.log('FACTS ' + JSON.stringify(await gatherFacts()));`;
        const r = await new Promise<{ stdout: string; stderr: string }>((done) => execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
          cwd: resolve('.'), encoding: 'utf8', timeout: 60_000,
          // The shell's own context is never the service's (HB-0550).
          env: { HOME: dir, PATH: binPath, DOCKER_CONTEXT: 'made-up-shell-context', HATCHABOT_TAILSCALE_BIN: join(bin, 'no-tailscale') },
        }, (_err, stdout, stderr) => done({ stdout: String(stdout), stderr: String(stderr) })));
        const line = r.stdout.split('\n').find((l) => l.startsWith('FACTS '));
        expect(line, r.stderr).toBeDefined();
        return JSON.parse(line!.slice('FACTS '.length)) as DoctorFacts;
      },
    };
  }
  const contextLines = (f: DoctorFacts) => doctorReport(f).filter((l) => /docker context/.test(l.text));

  it('after the docker CLI\'s context was switched, every docker call goes to the one the service pinned, and the doctor says the service stays there, as no failure, and how to move it (HB-1732)', async () => {
    const m = machine();
    await m.started();
    // Docker Desktop opens on this Linux machine, and makes its context the current one.
    m.switchTo('desktop-linux');
    m.clear();
    const facts = await m.facts();
    expect(facts.dockerDaemon).toMatchObject({ ok: true, version: '99.0' });
    expect(facts.dockerContext).toEqual({ pinned: 'default', current: 'desktop-linux' });
    // The record's context checked, and the current one read for the report: the client's config only.
    const asked = m.calls().filter((c) => c.args.startsWith('context '));
    expect(asked.map((c) => c.args)).toEqual(['context inspect --format {{.Name}} default', 'context inspect --format {{.Name}}']);
    // Every call that asks a daemon went to the one pinned.
    const daemon = m.calls().filter((c) => !c.args.startsWith('context '));
    expect(daemon.filter((c) => c.to !== 'default')).toEqual([]);
    expect(daemon.map((c) => c.args)).toEqual(expect.arrayContaining(['--version', 'version --format {{.Server.Version}}|{{.Server.Arch}}', 'ps -a --format {{.Names}}|{{.Networks}}|{{.State}}']));
    expect(contextLines(facts)).toEqual([
      { level: 'ok', text: 'Docker 99.0 (arm64) · docker context "default", the service\'s' },
      { level: 'ok', text: 'Hatchabot\'s service stays on the docker context "default" across restarts too, and this report is on it; the docker CLI\'s current context is "desktop-linux"',
        fix: 'To move Hatchabot to "desktop-linux": DOCKER_CONTEXT=desktop-linux in .env, then restart it (./scripts/restart.sh). Its agents\' containers and volumes stay on the Docker they were made on' },
    ]);
    // Not a failure, nor a warning: the doctor says all is well.
    expect(doctorReport(facts).filter((l) => l.level !== 'ok' && /docker context/.test(l.text))).toEqual([]);
    // The runtime image is looked for there, and its fix builds there: a build by hand would go to the current context (HB-1728 review).
    expect(doctorReport(facts).find((l) => l.text.startsWith('Runtime image'))).toEqual({ level: 'fail', text: 'Runtime image hatchabot-runtime:latest is missing — agents cannot start',
      fix: expect.stringContaining('hatchabot doctor --repair-image hatchabot-runtime:latest') });
    expect(m.calls().filter((c) => c.args.startsWith('image ')).map((c) => c.to)).toEqual(['default']);
    // Not switched: nothing to say but where it is.
    m.switchTo('default');
    expect(contextLines(await m.facts())).toEqual([{ level: 'ok', text: 'Docker 99.0 (arm64) · docker context "default", the service\'s' }]);
  }, 90_000);

  it('a Docker that does not answer on the context the service is on is named, with both ways on: start it, or move Hatchabot with DOCKER_CONTEXT in .env (HB-1732)', async () => {
    const m = machine();
    await m.started();
    m.switchTo('desktop-linux');
    // Docker Engine, where the service and its agents are, stops; Docker Desktop answers.
    m.down('default');
    m.clear();
    const facts = await m.facts();
    expect(facts.dockerDaemon).toEqual({ ok: false, error: 'daemon not reachable' });
    expect(facts.dockerContext).toEqual({ pinned: 'default', current: 'desktop-linux' });
    // Docker Desktop was asked nothing: the report stays on the service's Docker.
    expect(m.calls().filter((c) => !c.args.startsWith('context ')).filter((c) => c.to !== 'default')).toEqual([]);
    const lines = doctorReport(facts);
    expect(lines.find((l) => /^Docker/.test(l.text))).toEqual({ level: 'fail',
      text: 'Docker does not answer on the docker context "default", the one Hatchabot\'s service runs its agents on (daemon not reachable)',
      fix: 'Start that Docker: Hatchabot stays on "default", across restarts too, and carries on once it answers. Or, to move Hatchabot to another Docker: DOCKER_CONTEXT=desktop-linux in .env, then restart it (./scripts/restart.sh); its agents\' containers and volumes stay on the Docker they were made on. (On Linux, a docker group this user is not in reads the same: sudo usermod -aG docker $USER, then log out and in.)' });
    expect(contextLines(facts).map((l) => l.level)).toEqual(['fail', 'ok']);
    // No record: as before, Docker by no name.
    rmSync(contextRecordPath(m.db));
    m.switchTo('default');
    const bare = await m.facts();
    expect(doctorReport(bare).find((l) => /^Docker/.test(l.text))).toEqual({ level: 'fail', text: 'Docker is installed but not reachable (daemon not reachable)',
      fix: 'Start Docker; on Linux add yourself to the docker group: sudo usermod -aG docker $USER, then log out and in' });
  }, 90_000);

  it.each([['DOCKER_CONTEXT=desktop-linux', 'desktop-linux'], ['DOCKER_HOST=unix:///made-up/engine.sock', 'unix:///made-up/engine.sock']] as const)(
    '%s in .env wins over the record, as it does for the service', async (line, to) => {
      const m = machine();
      await m.started();
      writeFileSync(join(m.work, '.env'), `${readFileSync(join(m.work, '.env'), 'utf8')}${line}\n`);
      m.clear();
      const facts = await m.facts();
      expect(facts.dockerContext).toBeUndefined();
      expect(new Set(m.calls().map((c) => c.to))).toEqual(new Set([to]));
      expect(contextLines(facts)).toEqual([]);
    }, 90_000);

  it('a record naming a context the client lacks now leaves the doctor on the current one, as a start of the service is, and it says so, with what to do whether it comes back or not (HB-1732 review)', async () => {
    const m = machine();
    writeFileSync(contextRecordPath(m.db), 'made-up-gone\n');
    m.switchTo('desktop-linux');
    const facts = await m.facts();
    const record = contextRecordPath(m.db);
    expect(facts.dockerContext).toEqual({ unusable: { context: 'made-up-gone', why: 'context "made-up-gone": context not found: fixture', record, gone: true }, current: 'desktop-linux' });
    expect(new Set(m.calls().map((c) => c.to))).toEqual(new Set(['desktop-linux']));
    expect(facts.dockerDaemon.ok).toBe(true);
    expect(doctorReport(facts).filter((l) => /docker context/.test(l.text))).toEqual([{ level: 'warn',
      text: 'The docker context "made-up-gone" Hatchabot\'s service recorded for its agents is not in the docker client now (context "made-up-gone": context not found: fixture): a start of the service while it is missing runs on the docker CLI\'s current context "desktop-linux", and so does this report',
      fix: `If "made-up-gone" comes back (a Docker app not started yet), restart Hatchabot (./scripts/restart.sh) once it is, and it goes back there. If it is gone for good: DOCKER_CONTEXT=desktop-linux in .env, then restart Hatchabot. The record: ${record}` }]);
    // A FIFO at the record's path is said, never waited on (HB-1728 review).
    rmSync(record);
    execFileSync('mkfifo', [record]);
    const fifo = await m.facts();
    expect(fifo.dockerContext).toEqual({ unusable: { context: '', why: 'not a regular file', record } });
    expect(doctorReport(fifo).filter((l) => /docker context/.test(l.text))).toEqual([{ level: 'warn',
      text: 'The record of the docker context Hatchabot\'s service runs on cannot be read (not a regular file): this report is on the docker CLI\'s current context instead',
      fix: `Restart Hatchabot (./scripts/restart.sh): its next start pins the docker CLI's current context and writes it down in place of this record. Or set DOCKER_CONTEXT in .env. The record: ${record}` }]);
  }, 90_000);

  it('the doctor looks for this machine\'s agents\' volumes on the context the service stays on: missing (the record and the current context both Docker Desktop\'s, the agents on Docker Engine), it warns how many and how to move; all there, it says so (HB-1732 review)', async () => {
    const m = machine();
    // Two live agents here, one deleted, one on a runner: the two are the ones looked for.
    const db = new Database(m.db);
    db.exec("CREATE TABLE hosts (id TEXT, settings TEXT); CREATE TABLE agents (id TEXT, runtime_ref TEXT, state TEXT, host_id TEXT)");
    db.prepare('INSERT INTO hosts VALUES (?, ?)').run('host-local-default', '{}');
    db.prepare('INSERT INTO hosts VALUES (?, ?)').run('host-runner', JSON.stringify({ dockerHost: 'ssh://made-up-runner' }));
    for (const [id, ref, state, host] of [['a1', 'docker://hatchabot-kitchen-1', 'RUNNING', 'host-local-default'], ['a2', 'docker://hatchabot-garden-2', 'STOPPED', 'host-local-default'],
      ['a3', 'docker://hatchabot-old-3', 'DELETED', 'host-local-default'], ['a4', 'docker://hatchabot-shed-4', 'RUNNING', 'host-runner']]) db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?)').run(id, ref, state, host);
    db.close();
    m.volumes('default', 'hatchabot-kitchen-1-vol', 'hatchabot-garden-2-vol');
    m.volumes('desktop-linux', 'hatchabot-garden-2-vol');
    // The first start of the release that ships the record ran while Docker Desktop's context was current: it wrote that down.
    m.switchTo('desktop-linux');
    await m.started();
    const wrong = await m.facts();
    expect(wrong.dockerContext).toEqual({ pinned: 'desktop-linux' });
    // Some there, some not: the missing one named (its volume, with no name in this database), and each held by itself (HB-1739).
    expect(wrong.agentVolumes).toEqual({ agents: 2, missing: 1, names: ['hatchabot-kitchen-1-vol'] });
    expect(contextLines(wrong).slice(1)).toEqual([{ level: 'warn',
      text: '1 of this machine\'s 2 agents have no volume on the docker context "desktop-linux", where Hatchabot\'s service stays across restarts: "hatchabot-kitchen-1-vol"',
      fix: 'Their data is on another Docker: docker --context <name> volume ls, for each context docker context ls lists, finds the one with their volumes. Then DOCKER_CONTEXT=<a context that has them> in .env, then restart it (./scripts/restart.sh). Until then Hatchabot holds each of them: its Retry, Start and Rebuild are refused, saying its volume is not on "desktop-linux", as a Retry here would start it empty. "Rebuild here, empty" on its page is for one whose data is gone on purpose. The nightly backup goes to "desktop-linux" too' }]);
    // The owner makes Docker Engine current again: a restart does not move Hatchabot, and the doctor still says the agents are missing.
    m.switchTo('default');
    const still = await m.facts();
    expect(contextLines(still).slice(1).map((l) => [l.level, l.text])).toEqual([['warn', '1 of this machine\'s 2 agents have no volume on the docker context "desktop-linux", where Hatchabot\'s service stays across restarts; the docker CLI\'s current context is "default": "hatchabot-kitchen-1-vol"']]);
    // The move: DOCKER_CONTEXT=default in .env, then a restart, which writes it down; with the line gone again, later starts stay there.
    await withServiceSettings(() => pinDockerContext({ PATH: m.binPath, HOME: dir, DOCKER_CONTEXT: 'default' }, { info() {}, warn() {} }, { record: contextRecordPath(m.db) }));
    m.switchTo('desktop-linux');
    const right = await m.facts();
    expect(right.dockerContext).toEqual({ pinned: 'default', current: 'desktop-linux' });
    expect(right.agentVolumes).toEqual({ agents: 2, missing: 0 });
    expect(contextLines(right).slice(1)).toEqual([{ level: 'ok',
      text: 'Hatchabot\'s service stays on the docker context "default", which has volumes by its 2 agents\' names, across restarts too, and this report is on it; the docker CLI\'s current context is "desktop-linux"',
      fix: 'To move Hatchabot to "desktop-linux": DOCKER_CONTEXT=desktop-linux in .env, then restart it (./scripts/restart.sh). Its agents\' containers and volumes stay on the Docker they were made on' }]);
    // The same context current: said all the same, as the agents were looked for.
    m.switchTo('default');
    expect(contextLines(await m.facts()).slice(1).map((l) => [l.level, l.text])).toEqual([['ok', 'Hatchabot\'s service stays on the docker context "default", which has volumes by its 2 agents\' names, across restarts too, and this report is on it']]);
  }, 120_000);

  it('an agent whose first setup failed (FAILED, its volume purged) is looked for only when its volume is there, as the nightly backup does; one reconcile found missing still is (HB-1732 review 2)', async () => {
    const m = machine();
    const db = new Database(m.db);
    db.exec('CREATE TABLE agents (id TEXT, runtime_ref TEXT, state TEXT, state_reason TEXT)');
    const add = (id: string, ref: string, state: string, reason: string | null = null) => db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?)').run(id, ref, state, reason);
    add('a1', 'docker://hatchabot-kitchen-1', 'RUNNING');
    add('a2', 'docker://hatchabot-garden-2', 'STOPPED');
    add('a3', 'docker://hatchabot-porch-3', 'FAILED', 'Setup failed: the agent did not pass its health check');
    db.close();
    m.volumes('default', 'hatchabot-kitchen-1-vol', 'hatchabot-garden-2-vol');
    // The record and the current context both default: 1 of 3 failed its first setup, and nothing is wrong.
    await m.started();
    const facts = await m.facts();
    expect(facts.dockerContext).toEqual({ pinned: 'default' });
    expect(facts.agentVolumes).toEqual({ agents: 2, missing: 0 });
    expect(contextLines(facts).slice(1).map((l) => [l.level, l.text])).toEqual([['ok', 'Hatchabot\'s service stays on the docker context "default", which has volumes by its 2 agents\' names, across restarts too, and this report is on it']]);
    // A failed agent's volume that is there counts, as the backup takes it.
    m.volumes('default', 'hatchabot-kitchen-1-vol', 'hatchabot-garden-2-vol', 'hatchabot-porch-3-vol');
    expect((await m.facts()).agentVolumes).toEqual({ agents: 3, missing: 0 });
    // Marked FAILED by reconcile, its runtime missing (every agent, on the wrong Docker): still looked for.
    const again = new Database(m.db);
    again.prepare('UPDATE agents SET state = ?, state_reason = ? WHERE id = ?').run('FAILED', RUNTIME_MISSING_REASON, 'a2');
    again.close();
    m.volumes('default', 'hatchabot-kitchen-1-vol');
    const lost = await m.facts();
    expect(lost.agentVolumes).toEqual({ agents: 2, missing: 1, names: ['hatchabot-garden-2-vol'] });
    expect(contextLines(lost).slice(1).map((l) => [l.level, l.text])).toEqual([['warn', '1 of this machine\'s 2 agents have no volume on the docker context "default", where Hatchabot\'s service stays across restarts: "hatchabot-garden-2-vol"']]);
  }, 90_000);

  it('an agent held while the Docker had none of this machine\'s agents is looked for, FAILED or not, and the warning says Hatchabot holds them; with some there, it names the others and says each is held by itself, its Retry refused (HB-1733, HB-1739)', async () => {
    const m = machine();
    const db = new Database(m.db);
    db.exec('CREATE TABLE agents (id TEXT, name TEXT, runtime_ref TEXT, state TEXT, state_reason TEXT); CREATE TABLE agent_holds (agent_id TEXT, kind TEXT, value TEXT)');
    const add = (id: string, ref: string, state: string, reason: string | null = null) => db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, ?)').run(id, ref.includes('kitchen') ? 'Kitchen' : 'Garden', ref, state, reason);
    // Held by reconcile on Docker Desktop: one was RUNNING, one FAILED; both show the hold's words.
    add('a1', 'docker://hatchabot-kitchen-1', 'STOPPED', 'Held: …');
    add('a2', 'docker://hatchabot-garden-2', 'FAILED', 'Held: …');
    for (const id of ['a1', 'a2']) db.prepare('INSERT INTO agent_holds VALUES (?, ?, ?)').run(id, 'docker-elsewhere', '{"was":"RUNNING","at":"2026-12-10T03:00:00.000Z"}');
    db.close();
    m.volumes('default', 'hatchabot-kitchen-1-vol', 'hatchabot-garden-2-vol');
    m.switchTo('desktop-linux');
    await m.started();
    const held = await m.facts();
    expect(held.agentVolumes).toEqual({ agents: 2, missing: 2 });
    expect(contextLines(held).slice(1)).toEqual([{ level: 'warn',
      text: '2 of this machine\'s 2 agents have no volume on the docker context "desktop-linux", where Hatchabot\'s service stays across restarts',
      fix: 'Their data is on another Docker: docker --context <name> volume ls, for each context docker context ls lists, finds the one with their volumes. Then DOCKER_CONTEXT=<a context that has them> in .env, then restart it (./scripts/restart.sh). Until then Hatchabot holds them: Retry, Start and Rebuild wait, so that no empty volume is made under their names here, and the nightly backup goes to "desktop-linux" too, counts their volumes missing and removes no older set' }]);
    // One of them there (made by "Rebuild here, empty"): the other is still missing, named, and held by itself.
    m.volumes('desktop-linux', 'hatchabot-kitchen-1-vol');
    const some = await m.facts();
    expect(some.agentVolumes).toEqual({ agents: 2, missing: 1, names: ['Garden'] });
    const [line] = contextLines(some).slice(1);
    expect(line?.text).toBe('1 of this machine\'s 2 agents have no volume on the docker context "desktop-linux", where Hatchabot\'s service stays across restarts: "Garden"');
    expect(line?.fix).toMatch(/Until then Hatchabot holds each of them: its Retry, Start and Rebuild are refused, saying its volume is not on "desktop-linux", as a Retry here would start it empty\. "Rebuild here, empty" on its page is for one whose data is gone on purpose\./);
    expect(line?.fix).not.toMatch(/a Retry makes an empty volume/);
  }, 90_000);

  it('names at most eight of the agents whose volumes are missing, then how many more (HB-1739)', () => {
    const names = ['Kitchen', 'Garden', 'Porch', 'Attic', 'Shed', 'Cellar', 'Pantry', 'Study', 'Hall', 'Loft'];
    const [line] = dockerContextLines({ pinned: 'default' }, { agents: 12, missing: 10, names });
    expect(line?.text).toBe('10 of this machine\'s 12 agents have no volume on the docker context "default", where Hatchabot\'s service stays across restarts: "Kitchen", "Garden", "Porch", "Attic", "Shed", "Cellar", "Pantry", "Study" and 2 more');
  });

  it('an agent whose own failed first setup purged its volume is looked for only when its volume is there, through its Retry too (PROVISIONING, waiting for its bot) (HB-1733 review 1)', async () => {
    const m = machine();
    const db = new Database(m.db);
    db.exec('CREATE TABLE agents (id TEXT, runtime_ref TEXT, state TEXT, state_reason TEXT); CREATE TABLE agent_holds (agent_id TEXT, kind TEXT, value TEXT)');
    const add = (id: string, ref: string, state: string, reason: string | null = null) => db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?)').run(id, ref, state, reason);
    add('a1', 'docker://hatchabot-kitchen-1', 'RUNNING');
    add('a2', 'docker://hatchabot-porch-3', 'PROVISIONING', 'Waiting for its bot token');
    db.prepare('INSERT INTO agent_holds VALUES (?, ?, ?)').run('a2', 'setup-purged', '2026-12-10T03:00:00.000Z');
    db.close();
    m.volumes('default', 'hatchabot-kitchen-1-vol');
    await m.started();
    expect((await m.facts()).agentVolumes).toEqual({ agents: 1, missing: 0 });
    // Its volume made (the mark goes at the next sweep): counted, as the backup takes it.
    m.volumes('default', 'hatchabot-kitchen-1-vol', 'hatchabot-porch-3-vol');
    expect((await m.facts()).agentVolumes).toEqual({ agents: 2, missing: 0 });
  }, 90_000);

  it('with no record yet, a current context with none of this machine\'s agents is said: the service writes none down there, and holds them; with one of them there, nothing is said (HB-1733)', async () => {
    const m = machine();
    const db = new Database(m.db);
    db.exec('CREATE TABLE agents (id TEXT, runtime_ref TEXT, state TEXT, state_reason TEXT)');
    const add = (id: string, ref: string, state: string, reason: string | null = null) => db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?)').run(id, ref, state, reason);
    add('a1', 'docker://hatchabot-kitchen-1', 'RUNNING');
    add('a2', 'docker://hatchabot-garden-2', 'STOPPED');
    add('a3', 'docker://hatchabot-porch-3', 'FAILED', 'Setup failed: the agent did not pass its health check');
    db.close();
    m.volumes('default', 'hatchabot-kitchen-1-vol', 'hatchabot-garden-2-vol');
    // No start has written a record, and Docker Desktop's context is current.
    m.switchTo('desktop-linux');
    const facts = await m.facts();
    expect(facts.dockerContext).toBeUndefined();
    expect(facts.agentVolumes).toBeUndefined();
    expect(facts.contextUnrecorded).toEqual({ agents: 2, current: 'desktop-linux' });
    expect(doctorReport(facts).filter((l) => /written down/.test(l.text))).toEqual([{ level: 'warn',
      text: 'None of this machine\'s 2 agents has a volume on the docker context "desktop-linux", the docker CLI\'s current one, where Hatchabot\'s service runs with no docker context written down: its start writes down none while that is so, and Hatchabot holds the agents',
      fix: 'Their data is on another Docker: docker --context <name> volume ls, for each context docker context ls lists, finds the one with their volumes. Then DOCKER_CONTEXT=<that context> in .env, then restart Hatchabot (./scripts/restart.sh), which writes it down. Until then Retry, Start and Rebuild wait, so that no empty volume is made under their names here. "Rebuild here, empty" on an agent is for one whose data is gone on purpose' }]);
    // On Docker Engine, which has them: nothing to say.
    m.switchTo('default');
    const right = await m.facts();
    expect(right.contextUnrecorded).toBeUndefined();
    expect(doctorReport(right).filter((l) => /written down/.test(l.text))).toEqual([]);
    // DOCKER_CONTEXT in .env names where the service runs: not this case.
    m.switchTo('desktop-linux');
    writeFileSync(join(m.work, '.env'), `${readFileSync(join(m.work, '.env'), 'utf8')}DOCKER_CONTEXT=desktop-linux\n`);
    expect((await m.facts()).contextUnrecorded).toBeUndefined();
  }, 90_000);

  it('a record\'s context the client does not confirm (a client killed at its time limit) is the one the doctor reports on, as the service is, and it says so (HB-1732 review)', async () => {
    const m = machine();
    writeFileSync(contextRecordPath(m.db), 'default\n');
    m.switchTo('desktop-linux');
    // The client's named ask fails with words that are not its word that the context is gone.
    writeFileSync(join(m.bin, 'docker'), readFileSync(join(m.bin, 'docker'), 'utf8').replace("if [ \"$1 $2\" = 'context inspect' ]; then\n", "if [ \"$1 $2\" = 'context inspect' ] && [ $# -ge 5 ]; then echo 'made-up: config.json: resource temporarily unavailable' >&2; exit 1; fi\nif [ \"$1 $2\" = 'context inspect' ]; then\n"));
    m.clear();
    const facts = await m.facts();
    const record = contextRecordPath(m.db);
    expect(facts.dockerContext).toEqual({ pinned: 'default', current: 'desktop-linux', unchecked: { why: 'made-up: config.json: resource temporarily unavailable', record } });
    expect(new Set(m.calls().filter((c) => !c.args.startsWith('context ')).map((c) => c.to))).toEqual(new Set(['default']));
    expect(doctorReport(facts).find((l) => l.text.startsWith('The docker client did not confirm'))).toEqual({ level: 'warn',
      text: 'The docker client did not confirm the docker context "default" Hatchabot\'s service runs on (made-up: config.json: resource temporarily unavailable): this report is on it all the same, as the service is',
      fix: 'docker context ls, as the user Hatchabot runs as, says whether the client has it' });
  }, 90_000);
});

const haveOpenssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

describe.skipIf(!haveOpenssl)('the HTTPS probe settles when an answer is cut off (HB-0551)', () => {
  let dir: string; let close: () => void; let url: string; let certPath: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-doctor-cut-'));
    const key = join(dir, 'own.key'); certPath = join(dir, 'own.crt');
    // Made here for this run only: a private key in the tree would be a secret.
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', key, '-out', certPath, '-subj', '/CN=hatchabot-test', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: 'ignore' });
    // Headers and part of the body, then the connection is cut.
    const server = createHttpsServer({ key: readFileSync(key), cert: readFileSync(certPath) }, (_req, res) => {
      res.writeHead(200, { 'content-length': '100000' });
      res.write('<html>partial');
      setTimeout(() => res.socket?.destroy(), 50);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `https://127.0.0.1:${(server.address() as { port: number }).port}`;
    close = () => server.close();
  });
  afterAll(() => { close?.(); rmSync(dir, { recursive: true, force: true }); });

  it('answers "not ok" with a reason instead of waiting for good', async () => {
    const waited = new Promise<'still waiting'>((r) => setTimeout(() => r('still waiting'), 8000).unref());
    const got = await Promise.race([probeControlPlane(url, certPath), waited]);
    expect(got).toMatchObject({ url, ok: false, error: expect.stringMatching(/cut off|closed before|aborted|reset/i) });
  }, 20_000);
});

/** A self-signed certificate made here, for this run only (a private key in the tree would be a secret). */
function namedCert(dir: string, name: string, san: string) {
  const key = join(dir, `${name}.key`); const cert = join(dir, `${name}.crt`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', key, '-out', cert, '-subj', '/CN=hatchabot-test', '-addext', `subjectAltName=${san}`], { stdio: 'ignore' });
  return { key: readFileSync(key), cert: readFileSync(cert), certPath: cert };
}

// 127.0.0.2 stands in for a LAN or tailnet address: not the loopback rule's
// 127.0.0.1, and on Linux it answers without any setup.
describe('a bind address with a zone is asked by host and port, which Node takes, not by URL, which it does not (HB-1378 review)', () => {
  it('zonedTarget reads the parts of such a URL, its % as RFC 6874 writes it or bare, and no other', () => {
    expect(zonedTarget('http://[fe80::10%25eth0]:9137/')).toEqual({ protocol: 'http:', host: 'fe80::10%eth0', port: 9137, path: '/' });
    expect(zonedTarget('https://[fe80::10%eth0]:8443/x?y')).toEqual({ protocol: 'https:', host: 'fe80::10%eth0', port: 8443, path: '/x?y' });
    expect(zonedTarget('http://[fe80::10%25eth0]')).toEqual({ protocol: 'http:', host: 'fe80::10%eth0', port: 80, path: '/' });
    for (const url of ['http://[fd00::10]:8080/', 'http://192.0.2.10:8080/', 'http://localhost:8080/', 'ftp://[fe80::10%25eth0]:21/']) expect(zonedTarget(url), url).toBeUndefined();
  });

  // A loopback address with its zone (::1%lo) is the closest to a link-local one a sandbox can listen on.
  let server: Server | undefined; let port = 0;
  beforeAll(async () => {
    const s = createHttpServer((req, res) => {
      if (req.url === '/disconnect/') res.destroy();
      else res.end('<html><script>HATCHABOT_VERSION="9.9.9"</script></html>');
    });
    port = await new Promise<number>((r) => { s.once('error', () => r(0)); s.listen(0, '::1', () => r((s.address() as { port: number }).port)); });
    if (port) server = s;
  });
  afterAll(() => { server?.close(); });
  it.skipIf(process.platform !== 'linux')('doctor checks such a listener, at the URL serviceUrl writes for it', async (ctx) => {
    if (!server) ctx.skip(); // no IPv6 loopback here
    const url = serviceUrl({ PORT: String(port), HATCHABOT_BIND: '::1%lo' });
    expect(url).toBe(`http://[::1%25lo]:${port}`);
    expect(() => new URL(url)).toThrow(); // why it is not asked by URL
    expect(await probeControlPlane(url, undefined, '::1%lo')).toEqual({ url, ok: true, version: '9.9.9' });
    // The same listener closes this request before replying.
    expect(await probeControlPlane(`${url}/disconnect`, undefined, '::1%lo')).toMatchObject({ ok: false });
  });
});

describe.skipIf(!haveOpenssl || process.platform !== 'linux')('doctor\'s TLS probe on the address the .env binds to', () => {
  let dir: string; let close: () => void; let url: string; let connections = 0;
  let own: ReturnType<typeof namedCert>; let other: ReturnType<typeof namedCert>;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-doctor-bind-'));
    own = namedCert(dir, 'own', 'DNS:made-up-box.example.org');
    other = namedCert(dir, 'other', 'DNS:made-up-box.example.org');
    const server = createHttpsServer({ key: own.key, cert: own.cert }, (_req, res) => { res.end('<html><script>HATCHABOT_VERSION="9.9.9"</script></html>'); });
    server.on('connection', () => { connections++; });
    await new Promise<void>((r) => server.listen(0, '127.0.0.2', r));
    url = `https://127.0.0.2:${(server.address() as { port: number }).port}`;
    close = () => server.close();
  });
  afterAll(() => { close?.(); rmSync(dir, { recursive: true, force: true }); });

  it('a certificate that does not name the bind address is still this machine\'s listener: it answers', async () => {
    expect(await probeControlPlane(url, own.certPath, '127.0.0.2')).toEqual({ url, ok: true, version: '9.9.9' });
  });
  // After the probe above, which skipped the name check: a kept TLS session
  // would have skipped it here too.
  it('the name is still checked elsewhere, and another certificate is still not trusted', async () => {
    expect(await probeControlPlane(url, own.certPath)).toMatchObject({ url, ok: false });
    expect(await probeControlPlane(url, own.certPath, '192.0.2.10')).toMatchObject({ url, ok: false });
    expect(await probeControlPlane(url, other.certPath, '127.0.0.2')).toMatchObject({ url, ok: false });
  });

  // HB-1982: a certificate set that cannot be used is said where the CLI refuses to send, by the
  // CLI's own decision (installAddress): 127/8 is loopback whatever the bind, at the install's
  // PORT. At another port it is a distinct service, checked like any other, as before.
  it('a certificate that cannot be used is said at 127.0.0.2, the CLI\'s loopback, at the install\'s port, unasked; at another port it is probed', async () => {
    const absent = join(dir, 'absent.crt');
    const port = Number(new URL(url).port);
    const before = connections;
    for (const bind of ['127.0.0.2', undefined, '192.0.2.10', '::ffff:127.0.0.2']) {
      expect(await probeControlPlane(url, absent, bind, port), String(bind)).toEqual({ url, ok: false, unusable: { file: absent, why: 'there is no such file' } });
    }
    expect(connections).toBe(before);
    const elsewhere = await probeControlPlane(url, absent, '127.0.0.2', port === 8080 ? 8443 : 8080);
    expect(elsewhere).toMatchObject({ url, ok: false, error: expect.stringMatching(/self.signed|certificate/i) });
    expect(elsewhere.unusable).toBeUndefined();
    expect(connections).toBe(before + 1);
  });

  // Fifteenth review: a bind that is a name may resolve anywhere, and a
  // certificate can name it: its name is checked like any other.
  it('a bind that is a name is checked by name: answered when the certificate names it, refused when not', async () => {
    const port = new URL(url).port;
    const real = dns.lookup;
    const spy = vi.spyOn(dns, 'lookup').mockImplementation(((host: string, opts: unknown, cb?: unknown) => {
      const done = (typeof opts === 'function' ? opts : cb) as (...a: unknown[]) => void;
      const o = (typeof opts === 'object' && opts) as { all?: boolean } | false;
      if (host !== 'made-up-bind.example.org' && host !== 'made-up-box.example.org') return (real as (...a: unknown[]) => unknown)(host, opts, cb);
      if (o && o.all) done(null, [{ address: '127.0.0.2', family: 4 }]); else done(null, '127.0.0.2', 4);
    }) as never);
    try {
      const unnamed = `https://made-up-bind.example.org:${port}`;
      expect(await probeControlPlane(unnamed, own.certPath, 'made-up-bind.example.org')).toMatchObject({ url: unnamed, ok: false });
      const named = `https://made-up-box.example.org:${port}`;
      expect(await probeControlPlane(named, own.certPath, 'made-up-box.example.org')).toEqual({ url: named, ok: true, version: '9.9.9' });
    } finally { spy.mockRestore(); }
  });
});
