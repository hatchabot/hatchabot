import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doctorReport, openAgentNetwork, type DoctorFacts } from '../src/doctor.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { fixtureBin, fixtureToolPath, scriptEnv, shellWord } from './helpers/scriptEnv.js';

// HB-2131: the playbook had people make the agents' network by hand after a
// prune, with a plain `docker network create hatchabot-agents`. On that one
// agents can reach each other, Hatchabot uses it as it is, and nothing said so.

const NAME = 'hatchabot-agents';
const facts = (openNetwork?: string, rootless = false): DoctorFacts => ({
  nodeVersion: 'v22.22.2', dockerCli: true, dockerDaemon: { ok: true, arch: 'arm64', version: '29.0', rootless },
  runtimeImage: { openclawVersion: '2026.9.8', sizeGb: 1.97 },
  envFile: { present: true, secretKey: true, password: true, authMode: 'accounts', publicUrl: 'https://box.tail.ts.net' },
  db: { path: '/x/hatchabot.sqlite', present: true, sizeMb: 10 },
  service: { manager: 'systemd', active: true, enabled: true },
  controlPlane: { url: 'http://localhost:8080', ok: true, version: '2.211.1' },
  diskFreeGb: 120, backups: { dir: '/b', lastSet: '2026-12-27', ageDays: 0 },
  tailscale: { installed: true, up: true, dns: 'box.tail.ts.net' }, containers: { running: 1, total: 3, ...(openNetwork ? { openNetwork } : {}) },
});

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/**
 * A docker that keeps networks as Docker does: each with the options it was made with, and no way to change them.
 * Rootless, it refuses one that keeps containers apart until root has loaded the kernel's module for it.
 */
function dockerWithNetworks(rootless = false) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-net-')); dirs.push(dir);
  const bin = fixtureBin(dir, dirs);
  const nets = join(dir, 'nets'); mkdirSync(nets);
  const docker = join(bin, 'docker'), loaded = join(dir, 'module-loaded');
  writeFileSync(join(bin, 'modprobe'), `#!/usr/bin/env bash\n[ "$*" = br_netfilter ] && : > ${shellWord(loaded)}\n`, { mode: 0o755 });
  writeFileSync(docker, `#!/usr/bin/env bash
name="\${@: -1}"
[ "$2 $4" = "inspect --format" ] && name="$3" # the name before its format
net=${shellWord(nets)}/"$name"
case "$1 $2" in
  "network create")
    [ -e "$net" ] && { echo "network with name $name already exists" >&2; exit 1; }
    case " $* " in
      *" com.docker.network.bridge.enable_icc=false "*)
        ${rootless ? `[ -e ${shellWord(loaded)} ] || { echo 'Error response from daemon: cannot restrict inter-container communication: stat /proc/sys/net/bridge/bridge-nf-call-iptables: no such file or directory' >&2; exit 1; }` : ':'}
        printf false > "$net" ;;
      *) : > "$net" ;;
    esac ;;
  "network rm") rm "$net" ;;
  "network inspect")
    [ -e "$net" ] || { echo "Error response from daemon: network $name not found" >&2; exit 1; }
    case "$*" in *enable_icc*) cat "$net"; echo ;; *Gateway*) echo '172.18.0.1 ' ;; *) echo '[]' ;; esac ;;
esac
`, { mode: 0o755 });
  const typing = scriptEnv(dir, fixtureToolPath(bin, ['bash', 'cat', 'rm']));
  const asked = (args: string[]): string | undefined => {
    try { return execFileSync(docker, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return undefined; }
  };
  return {
    docker, asked, names: () => readdirSync(nets), option: (n: string) => readFileSync(join(nets, n), 'utf8'),
    /** A command as a person types it. */
    type: (command: string) => execFileSync('/bin/sh', ['-c', command], { env: typing }),
    /** What the doctor says of the network now. */
    said: () => doctorReport(facts(openAgentNetwork(asked, NAME), rootless)).find((l) => /reach each other/.test(l.text)),
  };
}

describe('the network agents run on keeps them apart', () => {
  it.each([
    ['', false, [`docker network rm ${NAME}`]],
    // Rootless, the network can only have been made by hand there, and with it gone and no module no agent would start.
    [' on rootless Docker', true, ['modprobe br_netfilter', `docker network rm ${NAME}`]],
  ])('the doctor says when one made by hand does not, and what it says to do ends with one that does%s', async (_on, rootless, steps) => {
    const d = dockerWithNetworks(rootless);
    // Not there yet: nothing to say.
    expect(d.said()).toBeUndefined();

    // By hand, as the playbook used to say; Hatchabot takes it as it is.
    d.type(`docker network create ${NAME}`);
    const provider = new LocalDockerProvider({ volumeEvent: () => {}, docker: d.docker, image: 'test-image:latest' });
    await provider.agentProxySource();
    expect(d.option(NAME)).toBe('');
    const line = d.said();
    expect(line).toMatchObject({ level: 'warn', text: expect.stringContaining(NAME) });

    // The doctor's own commands, in its order (the agents stopped first), then the next thing that needs the network.
    const commands = line!.fix!.match(/modprobe \w+|docker network [^;]+/g) ?? [];
    expect(commands).toEqual(steps);
    for (const c of commands) d.type(c);
    await provider.agentProxySource();
    expect(d.names()).toEqual([NAME]);
    // Made by Hatchabot itself: nothing to say either.
    expect(d.option(NAME)).toBe('false');
    expect(d.said()).toBeUndefined();
  });

  it('a network the household named for the agents is not to be taken from other containers on it', () => {
    const own = 'home-services';
    const fix = (net: string) => doctorReport(facts(net)).find((l) => /reach each other/.test(l.text))!.fix!;
    expect(fix(own)).toContain(`If other containers use ${own} on purpose, leave it and name another network for the agents (HATCHABOT_AGENT_NETWORK)`);
    expect(fix(NAME)).not.toContain('HATCHABOT_AGENT_NETWORK');
  });

  it('a docker that did not answer is not taken for an open network, and any answer but "false" is', () => {
    for (const [answer, open] of [[undefined, undefined], ['false', undefined], ['', NAME], ['true', NAME], ['<no value>', NAME]] as const) {
      expect(openAgentNetwork(() => answer, NAME), String(answer)).toBe(open);
    }
  });

  it('no playbook entry has people make that network by hand', () => {
    const made: string[] = [];
    for (const f of readdirSync('docs/troubleshooting')) {
      readFileSync(join('docs/troubleshooting', f), 'utf8').split('\n').forEach((line, i) => {
        if (/^- \*\*Fix:\*\*/.test(line) && /docker network create/.test(line.replace(/Do not make it by hand: on a network from a plain `docker network create hatchabot-agents`/, ''))) made.push(`${f}:${i + 1}`);
      });
    }
    expect(made).toEqual([]);
  });
});
