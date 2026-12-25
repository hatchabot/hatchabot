import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, chmodSync, symlinkSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import {
  discoverOpenclawAgents,
  disableOpenclawBot,
  quiesceOpenclawBots,
  gatewayRestart,
  restartByHand,
  restartOpenclawGateway,
} from '../src/orchestrator/transfer/openclawImport.js';
import { openclawAgentIdForWorkspace } from '../src/orchestrator/transfer/cronImport.js';
import { pathEntry, readerHome, scriptEnv, shellWord } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';
import { MemSecrets } from './helpers/memSecrets.js';

const root = readerHome('acl-oc-');
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Two real workspace dirs, one deliberately absent.
const wsA1 = join(root, 'workspace-garden-advisor');
const wsAdopted = join(root, 'workspace-stock-watcher');
mkdirSync(wsA1, { recursive: true });
mkdirSync(wsAdopted, { recursive: true });

function writeConfig(path: string) {
  writeFileSync(
    path,
    JSON.stringify({
      agents: {
        list: [
          { id: 'garden-advisor', workspace: wsA1 },
          { id: 'ghost', workspace: join(root, 'workspace-gone') }, // missing dir, no binding
          { id: 'stock-watcher', workspace: wsAdopted },
        ],
      },
      bindings: [
        { agentId: 'garden-advisor', match: { channel: 'telegram', accountId: 'a1bot' } },
        { agentId: 'stock-watcher', match: { accountId: 'adoptedbot' } },
      ],
      channels: {
        telegram: {
          accounts: {
            a1bot: { botToken: '111:aaa', enabled: true, allowFrom: ['123', 'not-a-number'] },
            adoptedbot: { botToken: '222:bbb', enabled: true },
          },
        },
      },
    }),
  );
}

async function storeWithAdopted() {
  const store = new Store(new Database(':memory:'));
  const secrets = new MemSecrets();
  store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'x1', ownerId: 'o', name: 'Already Here', slug: 'already-here', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: 'x', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
  // The channel's account_id is the REAL @username, deliberately different from
  // OpenClaw's config key "adoptedbot" — but the token has the same bot-id (222),
  // which is what discovery must match on.
  store.insertChannel({ id: 'c1', agentId: 'x1', kind: 'telegram', accountId: 'RealAdoptedName', secretRef: 'chan/x1', deepLink: 'https://t.me/RealAdoptedName', createdAt: 'now' });
  await secrets.put('chan/x1', '222:zzz');
  return { store, secrets };
}

describe('discoverOpenclawAgents', () => {
  it('lists agents, and matches an already-imported one by bot-id even when relabelled', async () => {
    const cfg = join(root, 'discover.json');
    writeConfig(cfg);
    const { store, secrets } = await storeWithAdopted();
    const agents = await discoverOpenclawAgents({ store, secrets }, cfg);
    const by = Object.fromEntries(agents.map((a) => [a.id, a]));

    expect(by['garden-advisor']).toMatchObject({
      name: 'Garden Advisor', // derived from workspace-garden-advisor
      bot: { accountId: 'a1bot', enabledInSource: true, allowFrom: ['123'] }, // junk id filtered
    });
    expect(by['garden-advisor']!.alreadyAdoptedAs).toBeUndefined();
    expect(by['garden-advisor']!.problem).toBeUndefined();

    // no binding → no bot; missing folder → flagged
    expect(by['ghost']!.bot).toBeUndefined();
    expect(by['ghost']!.problem).toMatch(/missing/);

    // config key "adoptedbot" ≠ stored @username "RealAdoptedName", but the
    // bot-id (222) matches → still recognised as already imported
    expect(by['stock-watcher']!.alreadyAdoptedAs).toBe('Already Here');
  });

  it('reads a ~/ workspace from the home folder, not the server checkout (#175)', async () => {
    const home = readerHome('acl-home-');
    mkdirSync(join(home, 'workspace-recipe-keeper'));
    const cfg = join(root, 'tilde.json');
    writeFileSync(cfg, JSON.stringify({ agents: { list: [{ id: 'recipe-keeper', workspace: '~/workspace-recipe-keeper' }] } }));
    const was = process.env.HOME;
    process.env.HOME = home;
    try {
      const { store, secrets } = await storeWithAdopted();
      const [a] = await discoverOpenclawAgents({ store, secrets }, cfg);
      expect(a).toMatchObject({ workspace: join(home, 'workspace-recipe-keeper'), name: 'Recipe Keeper' });
      expect(a!.problem).toBeUndefined();
      expect(openclawAgentIdForWorkspace(join(home, 'workspace-recipe-keeper'), cfg)).toBe('recipe-keeper');
    } finally {
      process.env.HOME = was;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('returns [] when the config is unreadable', async () => {
    const { store, secrets } = await storeWithAdopted();
    expect(await discoverOpenclawAgents({ store, secrets }, join(root, 'nope.json'))).toEqual([]);
  });
});

describe('disableOpenclawBot', () => {
  it('flips enabled to false, backs the file up, and is idempotent', () => {
    const cfg = join(root, 'disable.json');
    writeConfig(cfg);

    expect(disableOpenclawBot('a1bot', cfg)).toEqual({ changed: true });
    const after = JSON.parse(readFileSync(cfg, 'utf8'));
    expect(after.channels.telegram.accounts.a1bot.enabled).toBe(false);
    expect(existsSync(`${cfg}.agentclaw-bak`)).toBe(true);
    // backup still has the pre-edit value
    expect(JSON.parse(readFileSync(`${cfg}.agentclaw-bak`, 'utf8')).channels.telegram.accounts.a1bot.enabled).toBe(true);
    // second call is a no-op
    expect(disableOpenclawBot('a1bot', cfg)).toEqual({ changed: false });
  });

  it('replaces the file whole by a rename, keeping its mode and a symlink, with no temp file left (HB-0080)', () => {
    const dir = join(root, 'atomic');
    mkdirSync(dir, { recursive: true });
    const real = join(dir, 'real.json');
    writeConfig(real);
    chmodSync(real, 0o600);
    const link = join(dir, 'openclaw.json');
    symlinkSync(real, link);
    const inode = statSync(real).ino;
    expect(disableOpenclawBot('a1bot', link)).toEqual({ changed: true });
    // A new file renamed into place, not the old one rewritten where it stands.
    expect(statSync(real).ino).not.toBe(inode);
    expect(statSync(real).mode & 0o777).toBe(0o600);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8')).channels.telegram.accounts.a1bot.enabled).toBe(false);
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('throws for an unknown account', () => {
    const cfg = join(root, 'disable2.json');
    writeConfig(cfg);
    expect(() => disableOpenclawBot('nope', cfg)).toThrow(/No Telegram account/);
  });
});

describe('quiesceOpenclawBots', () => {
  it('an id that is not an account of its own ("__proto__") is refused up front, and Object.prototype is untouched', async () => {
    const cfg = join(root, 'quiesce-proto.json');
    writeConfig(cfg);
    let restarts = 0;
    for (const id of ['__proto__', 'constructor', 'toString'])
      await expect(quiesceOpenclawBots([id], { configPath: cfg, settleMs: 0, restart: async () => { restarts++; } }), id).rejects.toThrow(/No Telegram account/);
    expect(restarts).toBe(0);
    expect(({} as { enabled?: unknown }).enabled).toBeUndefined();
  });

  it('disables each bot, restarts once, and reports which went quiet', async () => {
    const cfg = join(root, 'quiesce.json');
    writeConfig(cfg);
    // getUpdates stub: a1's token (111) is quiet, adopted's (222) stays busy.
    const fetchImpl = (async (url: string | URL) => {
      const busy = String(url).includes('bot222:');
      return busy
        ? { status: 409, json: async () => ({ error_code: 409 }) }
        : { status: 200, json: async () => ({ ok: true }) };
    }) as unknown as typeof fetch;

    let restarts = 0;
    const res = await quiesceOpenclawBots(['a1bot', 'adoptedbot'], {
      configPath: cfg,
      fetchImpl,
      settleMs: 0,
      restart: async () => {
        restarts++;
      },
    });

    expect(restarts).toBe(1); // ONE restart for the batch
    expect(res.quiet).toEqual(['a1bot']);
    expect(res.stillBusy).toEqual(['adoptedbot']);
    expect(res.unconfirmed).toEqual([]);
    // both were disabled in the file
    const after = JSON.parse(readFileSync(cfg, 'utf8'));
    expect(after.channels.telegram.accounts.a1bot.enabled).toBe(false);
    expect(after.channels.telegram.accounts.adoptedbot.enabled).toBe(false);
  });

  it.each(['a1bot', 'adoptedbot'])('concurrent hand-over of %s waits for the restart already running (HB-1503)', async (secondId) => {
    const cfg = join(root, `concurrent-${secondId}.json`);
    writeConfig(cfg);
    let started!: () => void, release!: () => void;
    const starting = new Promise<void>((resolve) => { started = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const calls: string[] = [];
    const opts = {
      configPath: cfg, settleMs: 0, pollGapMs: 0,
      fetchImpl: async () => new Response(JSON.stringify({ ok: true })),
    };
    const first = quiesceOpenclawBots(['a1bot'], { ...opts, restart: async () => {
      calls.push('first started'); started(); await held; calls.push('first finished');
    } });
    await starting;
    const secondPoll = vi.fn(opts.fetchImpl);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const second = quiesceOpenclawBots([secondId], { ...opts, fetchImpl: secondPoll, restart: async () => { calls.push('second restarted'); } });
    try {
      await vi.runAllTimersAsync();
      expect(secondPoll).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      release();
    }
    const results = await Promise.all([first, second]);
    expect(results.map((r) => r.quiet)).toEqual([['a1bot'], [secondId]]);
    expect(calls).toEqual(secondId === 'a1bot'
      ? ['first started', 'first finished']
      : ['first started', 'first finished', 'second restarted']);
  });

  it('a caller arriving during confirmation waits for the quiet check and uses the loaded config (HB-1503)', async () => {
    const cfg = join(root, 'quiet-check.json');
    writeConfig(cfg);
    let polling!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => { polling = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const opts = { configPath: cfg, settleMs: 0, pollGapMs: 0, restart: async () => { order.push('restart'); } };
    const first = quiesceOpenclawBots(['a1bot'], { ...opts, fetchImpl: async () => {
      polling();
      await held;
      order.push('first');
      return new Response(JSON.stringify({ ok: true }));
    } });
    await started;
    const second = quiesceOpenclawBots(['a1bot'], { ...opts, fetchImpl: async () => {
      order.push('second');
      return new Response(JSON.stringify({ ok: true }));
    } });
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['restart', ...Array(4).fill('first'), ...Array(4).fill('second')]);
  });

  it('leaves a waiting bot enabled until its turn even when the first restart rejects (HB-1503)', async () => {
    const cfg = join(root, 'failed-first.json');
    writeConfig(cfg);
    const snapshot = () => Object.values(JSON.parse(readFileSync(cfg, 'utf8')).channels.telegram.accounts)
      .map((a) => (a as { enabled: boolean }).enabled);
    const loads: boolean[][] = [];
    let started!: () => void, reject!: (err: Error) => void;
    const start = new Promise<void>((r) => { started = r; });
    const gate = new Promise<void>((_, r) => { reject = r; });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true })));
    const opts = { configPath: cfg, settleMs: 0, pollGapMs: 0, fetchImpl };
    const first = quiesceOpenclawBots(['a1bot'], { ...opts, restart: () => { loads.push(snapshot()); started(); return gate; } });
    await start;
    const restart = async () => { loads.push(snapshot()); };
    const retry = quiesceOpenclawBots(['a1bot'], { ...opts, restart });
    const next = quiesceOpenclawBots(['adoptedbot'], { ...opts, restart });
    const waiting = snapshot();
    expect(fetchImpl).not.toHaveBeenCalled();
    reject(new Error('restart refused'));
    await expect(first).rejects.toThrow('restart refused');
    expect((await retry).quiet).toEqual(['a1bot']);
    expect((await next).quiet).toEqual(['adoptedbot']);
    expect(waiting).toEqual([false, true]);
    expect(loads).toEqual([[false, true], [false, true], [false, false]]);
  });

  it('a bot Telegram did not answer for is unconfirmed, not quiet (C065)', async () => {
    const cfg = join(root, 'quiesce-unknown.json');
    writeConfig(cfg);
    // a1's token (111): no network at all. adopted's (222): an unreadable reply once, quiet otherwise.
    let flaky = 0;
    const fetchImpl = (async (url: string | URL) => {
      if (String(url).includes('bot111:')) throw new Error('getaddrinfo ENOTFOUND api.telegram.org');
      return flaky++ === 1
        ? { status: 502, json: async () => { throw new Error('not json'); } }
        : { status: 200, json: async () => ({ ok: true }) };
    }) as unknown as typeof fetch;
    const res = await quiesceOpenclawBots(['a1bot', 'adoptedbot'], { configPath: cfg, fetchImpl, settleMs: 0, pollGapMs: 0, restart: async () => {} });
    expect(res).toEqual({ quiet: [], stillBusy: [], unconfirmed: ['a1bot', 'adoptedbot'] });
  });

  it('validates ALL ids before writing — a bad id leaves the config untouched and never restarts', async () => {
    const cfg = join(root, 'quiesce-atomic.json');
    writeConfig(cfg);
    let restarts = 0;
    await expect(
      quiesceOpenclawBots(['a1bot', 'does-not-exist'], { configPath: cfg, settleMs: 0, restart: async () => { restarts++; } }),
    ).rejects.toThrow(/No Telegram account/);
    // a1bot must NOT have been disabled (no partial write), and no restart ran —
    // otherwise a bot would be disabled-in-config yet still polled.
    const after = JSON.parse(readFileSync(cfg, 'utf8'));
    expect(after.channels.telegram.accounts.a1bot.enabled).toBe(true);
    expect(restarts).toBe(0);
  });
});

// The gateway's own restart, run for real against shims: a PATH of them only,
// and a made-up home, so nothing on this machine is restarted.
describe('the gateway restart on each platform (HB-0981)', () => {
  const quietFetch = (async () => ({ status: 200, json: async () => ({ ok: true }) })) as unknown as typeof fetch;
  async function sandboxed(o: { openclaw: boolean; platform: NodeJS.Platform }) {
    const box = mkdtempSync(join(root, 'restart-'));
    const bin = join(box, 'bin');
    mkdirSync(bin);
    const log = join(box, 'calls.log');
    const shim = '#!/bin/sh\nprintf \'%s\\n\' "${0##*/}" "$@" >> "$HB_SHIM_LOG"\n';
    for (const name of ['systemctl', ...(o.openclaw ? ['openclaw'] : [])]) {
      writeFileSync(join(bin, name), shim);
      chmodSync(join(bin, name), 0o755);
    }
    const cfg = join(box, 'openclaw.json');
    writeConfig(cfg);
    const binEntry = pathEntry(bin);
    const saved = { PATH: process.env.PATH, HOME: process.env.HOME, HB_SHIM_LOG: process.env.HB_SHIM_LOG };
    Object.assign(process.env, { PATH: binEntry, HOME: join(box, 'home'), HB_SHIM_LOG: log });
    try {
      const run = quiesceOpenclawBots(['a1bot'], { configPath: cfg, fetchImpl: quietFetch, settleMs: 0, pollGapMs: 0, platform: o.platform, env: { PATH: binEntry } });
      const res = await run.then((r) => r, (e: Error) => e);
      return { res, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [], enabled: JSON.parse(readFileSync(cfg, 'utf8')).channels.telegram.accounts.a1bot.enabled };
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }

  it('on a Mac, OpenClaw\'s own command restarts its gateway, not systemctl', async () => {
    const { res, calls, enabled } = await sandboxed({ openclaw: true, platform: 'darwin' });
    expect(res).toEqual({ quiet: ['a1bot'], stillBusy: [], unconfirmed: [] });
    expect(calls).toEqual(['openclaw', 'gateway', 'restart']);
    expect(enabled).toBe(false);
  });

  it('on a Mac without OpenClaw\'s command, nothing is switched off and nothing runs', async () => {
    const { res, calls, enabled } = await sandboxed({ openclaw: false, platform: 'darwin' });
    expect(res).toBeInstanceOf(Error);
    expect((res as Error).message).toMatch(/could not find OpenClaw's own command \(openclaw\).*nothing was changed/);
    expect(calls).toEqual([]);
    expect(enabled).toBe(true);
  });

  it.each(['openclaw-gateway.service', 'my\\x2dgateway.service', 'a b.service', "it's.service"])('on Linux the automatic restart receives %s literally', async (unit) => {
    vi.stubEnv('HATCHABOT_OPENCLAW_GATEWAY_UNIT', unit);
    try {
      const { res, calls, enabled } = await sandboxed({ openclaw: true, platform: 'linux' });
      expect(res).toEqual({ quiet: ['a1bot'], stillBusy: [], unconfirmed: [] });
      expect(calls).toEqual(['systemctl', '--user', 'restart', unit]);
      expect(enabled).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it('the restart as the owner types it is the one the hand-over runs, with the gateway unit the server is set to (HB-1282)', () => {
    vi.stubEnv('HATCHABOT_OPENCLAW_GATEWAY_UNIT', 'made-up-gateway');
    try {
      expect(restartByHand(gatewayRestart('linux', { PATH: '' }))).toBe("systemctl --user restart 'made-up-gateway'");
    } finally { vi.unstubAllEnvs(); }
    expect(restartByHand(gatewayRestart('linux', { PATH: '' }))).toBe("systemctl --user restart 'openclaw-gateway'");
    // Elsewhere OpenClaw's own command, found or not.
    expect(restartByHand(gatewayRestart('darwin', { PATH: '' }))).toBe('openclaw gateway restart');
  });

  it.each(['openclaw-gateway.service', 'my\\x2dgateway.service', 'a b.service', "it's.service"])(
    'pasting the restart command passes %s as one unchanged argument (HB-1537)', (unit) => {
      const box = mkdtempSync(join(root, 'paste-'));
      writeFileSync(join(box, 'systemctl'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
      vi.stubEnv('HATCHABOT_OPENCLAW_GATEWAY_UNIT', unit);
      try {
        const command = restartByHand(gatewayRestart('linux'));
        const args = execFileSync('/bin/sh', ['-c', command], { cwd: box, env: scriptEnv(box, pathEntry(box)), encoding: 'utf8' });
        expect(args.split('\n')).toEqual(['--user', 'restart', unit, '']);
      } finally { vi.unstubAllEnvs(); }
    },
  );

  it('on Linux too, a restart that does not end is stopped, and a failed one says the bots are already off and how to finish (HB-1028)', async () => {
    // Bounded as on a Mac: a stuck service stop held the request for good.
    const how = gatewayRestart('linux', { PATH: '' });
    expect(how).toMatchObject({ cmd: 'systemctl', args: ['--user', 'restart', 'openclaw-gateway'], timeoutMs: 3 * 60_000 });
    // A command that never ends is stopped at its bound, and says so: "stopped after" is said only of one
    // ended by a signal. This one lives past the test (ended in the finally): only the bound ends it. The bound is
    // spawn's own timeout, a timer of Node's the test cannot move, so its answer is awaited 10 s at most: far past
    // the 200 ms, and short of a bound floored at 15 s, which a wait as long as the test's let pass (HB-1631 review).
    const box = mkdtempSync(join(root, 'stuck-'));
    const stuck = join(box, 'systemctl'), pidFile = join(box, 'pid');
    writeFileSync(stuck, `#!/bin/sh\necho $$ > ${shellWord(pidFile)}\nexec sleep 600\n`);
    chmodSync(stuck, 0o755);
    let restarted: unknown;
    try {
      void restartOpenclawGateway({ cmd: stuck, args: [], name: 'openclaw-gateway', timeoutMs: 200 }).then(() => { restarted = 'ended by itself'; }, (e: unknown) => { restarted = e; });
      await until('the restart that does not end to be stopped at its bound', () => restarted, { ms: 10_000 });
      expect(String(restarted)).toMatch(/Couldn't restart openclaw-gateway \(stopped after/);
    } finally {
      // Left running (not stopped at its bound): ended here, by its own pid only.
      // A pid is a whole integer above 1 (an empty file is 0: the test run's own group), and only while the bound has not ended it.
      const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : 0;
      if (restarted === undefined && Number.isInteger(pid) && pid > 1) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
    // The config was changed before the restart failed: the answer says so, and what to run.
    const cfg = join(box, 'openclaw.json');
    writeConfig(cfg);
    const failed = await quiesceOpenclawBots(['a1bot'], { configPath: cfg, settleMs: 0, platform: 'linux', env: { PATH: '' },
      restart: async () => { throw new Error("Couldn't restart openclaw-gateway (exit 1): unit not found"); } }).catch((e: Error) => e);
    expect((failed as Error).message).toBe("Couldn't restart openclaw-gateway (exit 1): unit not found. OpenClaw's Telegram account \"a1bot\" is already switched off in its config: "
      + "restart its gateway yourself (systemctl --user restart 'openclaw-gateway'), then try again.");
    expect(JSON.parse(readFileSync(cfg, 'utf8')).channels.telegram.accounts.a1bot.enabled).toBe(false);
    // A failure that ends in a full stop gets one, not two; the accounts are named as the config names them, not as @handles.
    writeConfig(cfg);
    const two = await quiesceOpenclawBots(['a1bot', 'adoptedbot'], { configPath: cfg, settleMs: 0, platform: 'linux', env: { PATH: '' },
      restart: async () => { throw new Error("Couldn't restart openclaw-gateway (exit 5): Unit openclaw-gateway.service not found."); } }).catch((e: Error) => e);
    expect((two as Error).message).toBe("Couldn't restart openclaw-gateway (exit 5): Unit openclaw-gateway.service not found. "
      + "OpenClaw's Telegram accounts \"a1bot\", \"adoptedbot\" are already switched off in its config: "
      + "restart its gateway yourself (systemctl --user restart 'openclaw-gateway'), then try again.");
  });
});
