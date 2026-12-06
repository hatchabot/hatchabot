import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConsoleAccess } from '../src/orchestrator/console/consoleAccess.js';
import type { Agent } from '../src/domain/types.js';

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

describe('read-only console state probes', () => {
  it('never overwrites an agent file through a predictable temporary-script symlink', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hb-console-state-')); homes.push(home);
    const bin = join(home, 'bin'), state = join(home, '.openclaw'), temporary = join(home, 'tmp');
    mkdirSync(bin); mkdirSync(state); mkdirSync(temporary);
    symlinkSync(process.execPath, join(bin, 'node'));
    symlinkSync('/usr/bin/base64', join(bin, 'base64')); symlinkSync('/bin/rm', join(bin, 'rm'));
    const protectedFile = join(home, 'agent-notes.md'); writeFileSync(protectedFile, 'Keep these agent notes.');
    symlinkSync(protectedFile, join(temporary, 'hb-console-state.cjs'));
    writeFileSync(join(home, 'route'), 'Iface Destination Gateway\neth0 00000000 010012AC\n');
    writeFileSync(join(state, 'openclaw.json'), JSON.stringify({ gateway: { auth: { mode: 'trusted-proxy', trustedProxy: { allowUsers: ['owner-fixture'] } }, roles: {}, trustedProxies: [] } }));
    const remap = (code: string) => code.replaceAll('/home/node/.openclaw', state).replaceAll('/proc/net/route', join(home, 'route'));
    const provider = { execShell: async (_ref: string, source: string) => {
      const script = remap(source.replace(/echo ([A-Za-z0-9+/=]+) \| base64 -d/, (_all, encoded: string) => `echo ${Buffer.from(remap(Buffer.from(encoded, 'base64').toString('utf8'))).toString('base64')} | base64 -d`))
        .replaceAll('/tmp/hb-console-state.cjs', join(temporary, 'hb-console-state.cjs'));
      const result = spawnSync('/bin/sh', ['-c', script], { cwd: home, encoding: 'utf8', timeout: 5000,
        env: { HOME: home, PATH: bin, TMPDIR: temporary, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null' } });
      return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
    } };
    const access = new ConsoleAccess({ store: {} as never, providerFor: () => provider as never, gatewayAddr: async () => undefined });
    expect(await access.state({ id: 'a1', hostId: 'h1', state: 'RUNNING', runtimeRef: 'mock://agent', updatedAt: 'now' } as Agent))
      .toMatchObject({ mode: 'identity', allowUsers: ['owner-fixture'], route: '172.18.0.1' });
    expect(readFileSync(protectedFile, 'utf8')).toBe('Keep these agent notes.');
  });
});

describe('one run per agent at a time (HB-1622)', () => {
  it('calls for the list a run was started for share it; one for a newer list waits for it, runs, and is shared in turn; then the next call runs afresh', async () => {
    const agent = { id: 'a1', ownerId: 'owner-1', hostId: 'h1', state: 'RUNNING', runtimeRef: 'mock://a1', updatedAt: 'now', gatewayToken: 'made-up-gateway-secret' } as Agent;
    const members: Array<{ userId: string; status: string; webChat: boolean; displayName?: string }> = [];
    const store = { getAgent: () => agent, listMemberships: () => members };
    let written: string[] = [];
    const sets: string[][] = [];
    const provider = {
      execShell: async () => ({ code: 0, stdout: JSON.stringify({ mode: 'trusted-proxy', roles: true, allowUsers: written, trustedProxies: [] }), stderr: '' }),
      exec: async (_ref: string, argv: string[]) => {
        if (argv[0] === 'config' && argv[1] === 'set') {
          const batch = JSON.parse(argv[3]!) as Array<{ path: string; value: unknown }>;
          const names = batch.find((b) => b.path === 'gateway.auth.trustedProxy.allowUsers')?.value as string[] | undefined;
          if (names) { written = names; sets.push(names); }
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    let runs = 0;
    // Each run ends at the gateway's address: none, so nothing is kept as ready.
    const access = new ConsoleAccess({ store: store as never, providerFor: () => provider as never, gatewayAddr: async () => { runs++; await gate; return undefined; } });
    const tick = () => new Promise((r) => setTimeout(r, 5));

    const first = access.ensureReady(agent);
    const same = access.ensureReady(agent);
    await tick();
    expect(runs).toBe(1);
    members.push({ userId: 'guest-2', status: 'active', webChat: true, displayName: 'Bob' });
    const newer = access.ensureReady(agent);
    const newerToo = access.ensureReady(agent);
    await tick();
    expect(runs).toBe(1); // the newer list waits for the run under way
    expect(sets).toHaveLength(1);
    open();
    const unreachable = { mode: 'unavailable', reason: 'its gateway is not reachable', identity: true };
    expect(await Promise.all([first, same, newer, newerToo])).toEqual([unreachable, unreachable, unreachable, unreachable]);
    expect(runs).toBe(2);
    expect(sets.map((s) => s.length)).toEqual([1, 2]);
    // Both over: the next call is a run of its own.
    expect(await access.ensureReady(agent)).toEqual(unreachable);
    expect(runs).toBe(3);
  });
});
