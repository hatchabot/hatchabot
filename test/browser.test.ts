import { describe, expect, it, vi } from 'vitest';
import { coalescer } from '../src/util/queues.js';
import Database from 'better-sqlite3';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { buildConfigCommands } from '../src/openclaw/configWriter.js';
import { browserImage, browserSweep, containerOf, browserRefreshDate } from '../src/orchestrator/console/browser.js';
import { BROWSER_CDP_URL, BROWSER_START_SCRIPT, BROWSER_FENCE_SCRIPT, BROWSER_FENCE_VERSION, BROWSER_FENCED_V4, BROWSER_FENCED_V6, BROWSER_UID } from '../src/providers/browserContainer.js';
import { makeWorld, seedRunningAgent, as } from './support/world.js';
import { pathEntry } from './helpers/scriptEnv.js';

/**
 * Each agent's own browser (src/orchestrator/console/browser.ts, docs/browser.md):
 * off by default, its own container in the agent's network namespace, and
 * OpenClaw attached to it. The 2026-10-08 trial: one browsing question was
 * 315K tokens, so it is opt-in per agent.
 */

describe('what OpenClaw is told', () => {
  const flat = (browser?: boolean) => buildConfigCommands({ agentId: 'a', authMode: 'api-key', browser } as never).map((c) => c.argv.join(' '));
  it('on: an attach-only profile at its own Chromium, and that profile is the default', () => {
    const f = flat(true);
    expect(f).toContain('config set browser.enabled true');
    expect(f).toContain(`config set browser.profiles.hatchabot ${JSON.stringify({ cdpUrl: BROWSER_CDP_URL, attachOnly: true })}`);
    expect(f).toContain('config set browser.defaultProfile hatchabot');
  });
  it('on: no script evaluation, idle tabs closed (HB-0674)', () => {
    const f = flat(true);
    expect(f).toContain('config set browser.evaluateEnabled false');
    expect(f).toContain('config set browser.tabCleanup.enabled true');
    expect(flat(false).some((l) => /evaluateEnabled|tabCleanup/.test(l))).toBe(false);
  });
  it('never writes browser.ssrfPolicy: written, OpenClaw 2026.9.8 refuses every address with a hostname', () => {
    expect(flat(true).some((l) => l.includes('ssrfPolicy'))).toBe(false);
  });
  it('off (every other agent): the tool is off — no browser in the image, and a tool that cannot work only costs tokens', () => {
    expect(flat(undefined)).toContain('config set browser.enabled false');
    expect(flat(false)).toContain('config set browser.enabled false');
    expect(flat(false).some((l) => l.includes('browser.profiles'))).toBe(false);
  });
  it('the image is named by its Dockerfile, so a change builds a new one', () => {
    expect(browserImage().image).toMatch(/^hatchabot-browser:[0-9a-f]{12}$/);
    expect(browserImage().dockerfile).toContain('chromium');
  });
});

describe('the sweep keeps each machine\'s browsers in step with its agents', () => {
  function world() {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: '1' } as never);
    for (const [id, state] of [['on', 'RUNNING'], ['off', 'RUNNING'], ['asleep', 'STOPPED']] as const) {
      store.insertAgent({ id, ownerId: 'o', name: id, slug: id, state, aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
      store.setAgentRuntimeRef(id, `docker://hatchabot-${id}`);
    }
    store.setAgentBrowser('on', true);
    store.setAgentBrowser('asleep', true);
    const p = new MockProvider();
    const deps = { store, hostIds: () => ['h1'], providerFor: () => p };
    return { store, p, deps };
  }
  it('a running agent with it on gets one; one with it off, or stopped, has none', async () => {
    const w = world();
    w.p.browsers.set('hatchabot-off', true);    // left from before it was switched off
    w.p.browsers.set('hatchabot-asleep', true); // its agent stopped since
    const r = await browserSweep(w.deps);
    expect(r.started).toEqual(['hatchabot-on']);
    expect([...w.p.browsers.keys()]).toEqual(['hatchabot-on']);
    expect(w.p.browserSpecs[0]).toMatchObject({ agentContainer: 'hatchabot-on', memory: '1g', image: browserImage().image });
    // Again: kept, nothing started.
    expect((await browserSweep(w.deps)).started).toEqual([]);
  });
  it('a machine that is asleep is left alone', async () => {
    const w = world();
    w.p.awake = false;
    w.p.browsers.set('hatchabot-off', true);
    const r = await browserSweep(w.deps);
    expect(r).toEqual({ started: [], removed: [], failed: [] });
    expect(w.p.browsers.has('hatchabot-off')).toBe(true);
  });
});

describe('a legacy agent (docker://<uuid>) gets its browser beside its real container (HB-0325)', () => {
  it('the sweep names the container by the provider\'s rule, and keeps the browser it made', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: '1' } as never);
    store.insertAgent({ id: 'old', ownerId: 'o', name: 'old', slug: 'old', state: 'RUNNING', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.setAgentRuntimeRef('old', 'docker://12345678-abcd-4321-abcd-123456789012');
    store.setAgentBrowser('old', true);
    const naming = new LocalDockerProvider({ volumeEvent: () => {}, docker: '/nonexistent/docker', image: 'test-image:latest' });
    const browsers = new Map<string, boolean>();
    const started: string[] = [];
    const p = {
      containers: naming.containers,
      agentBrowsers: {
        listBrowsers: async () => [...browsers.keys()].map((c) => ({ name: `${c}-browser`, agentContainer: c, running: true })),
        stopBrowser: async (c: string) => { browsers.delete(c); },
        ensureBrowser: async (spec: { agentContainer: string }) => { started.push(spec.agentContainer); browsers.set(spec.agentContainer, true); return 'started' as const; },
        listBrowserLogins: async () => [],
        removeBrowserLogins: async () => false,
        browserProfileBytes: async () => undefined,
        browserVersion: async () => undefined,
        openBrowserPanel: () => { throw new Error('no panel in this test'); },
      },
    };
    const deps = { store, hostIds: () => ['h1'], providerFor: () => p as never, state: { sweeping: coalescer<void>(), buildFailed: new Map() } };
    expect((await browserSweep(deps)).started).toEqual(['agentclaw-12345678-abc']);
    const again = await browserSweep(deps);
    expect(again.removed).toEqual([]);
    expect([...browsers.keys()]).toEqual(['agentclaw-12345678-abc']);
    expect(started).toEqual(['agentclaw-12345678-abc', 'agentclaw-12345678-abc']);
  });
  it('without a provider rule, a docker:// ref is named by docker\'s rule; other refs by their name', () => {
    expect(containerOf('docker://12345678-abcd-4321-abcd-123456789012')).toBe('agentclaw-12345678-abc');
    expect(containerOf('docker://hatchabot-kitchen-helper-df918a55')).toBe('hatchabot-kitchen-helper-df918a55');
    expect(containerOf('mock://a1')).toBe('a1');
    expect(containerOf(undefined)).toBeUndefined();
  });
});

describe('a failed machine does not prevent other browser sweeps (HB-1474)', () => {
  it.each(['provider lookup', 'store read'] as const)('%s failure is reported after later machines are swept, and releases its turn', async (failure) => {
    const db = new Database(':memory:');
    const store = new Store(db);
    try {
      for (const hostId of ['h1', 'h2']) {
        store.insertHost({ id: hostId, ownerId: 'o', kind: hostId === 'h1' ? 'local' : 'runner', provider: 'mock', name: hostId, settings: {}, createdAt: '1' } as never);
        store.insertAgent({ id: hostId, ownerId: 'o', name: hostId, slug: hostId, state: 'RUNNING', aiProfileId: 'p', hostId, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
        store.setAgentRuntimeRef(hostId, `docker://hatchabot-${hostId}`);
        store.setAgentBrowser(hostId, true);
      }
      const first = new MockProvider(), second = new MockProvider();
      second.browsers.set('hatchabot-gone', true);
      const state = { sweeping: coalescer<void>(), buildFailed: new Map() };
      let fail = true;
      const cause = new Error('machine lookup unavailable');
      const getHost = store.getHost.bind(store);
      vi.spyOn(store, 'getHost').mockImplementation((id) => {
        if (fail && id === 'h1' && failure === 'store read') throw cause;
        return getHost(id);
      });
      const deps = {
        store, state, hostIds: () => ['h1', 'h2'],
        providerFor: (id: string) => {
          if (fail && id === 'h1' && failure === 'provider lookup') throw cause;
          return id === 'h1' ? first : second;
        },
      };
      await expect(browserSweep(deps)).rejects.toMatchObject({
        message: 'Browser sweep failed on some machines',
        errors: [expect.objectContaining({ message: 'Browser sweep failed on machine h1', cause })],
      });
      expect([...second.browsers.keys()]).toEqual(['hatchabot-h2']);
      expect(state.sweeping.size).toBe(0);
      fail = false;
      expect(await browserSweep(deps)).toMatchObject({ started: ['hatchabot-h1'], failed: [] });
      expect([...first.browsers.keys()]).toEqual(['hatchabot-h1']);
    } finally { db.close(); }
  });
});

describe('sweeps do not pile up (2026-10-09)', () => {
  function world() {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: '1' } as never);
    for (const id of ['one', 'two']) {
      store.insertAgent({ id, ownerId: 'o', name: id, slug: id, state: 'RUNNING', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
      store.setAgentRuntimeRef(id, `docker://hatchabot-${id}`);
      store.setAgentBrowser(id, true);
    }
    const p = new MockProvider();
    const state = { sweeping: coalescer<void>(), buildFailed: new Map() };
    let t = 1_000_000;
    const logs: string[] = [];
    const deps = { store, hostIds: () => ['h1'], providerFor: () => p, state, now: () => t, log: (_a: string | undefined, e: string) => { logs.push(e); } };
    return { store, p, deps, logs, advance: (ms: number) => { t += ms; } };
  }
  it('a sweep that finds the last one still going on that machine leaves it be (no second build beside a slow one)', async () => {
    const w = world();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    w.p.ensureBrowser = async () => { calls++; await gate; return 'started' as const; };
    const first = browserSweep(w.deps);
    await new Promise((r) => setTimeout(r, 10));
    expect(await browserSweep(w.deps)).toEqual({ started: [], removed: [], failed: [] });
    expect(calls).toBe(1);
    release();
    await first;
    expect(calls).toBe(2);
  });
  it('a sweep that waits its turn follows the one under way and is the machine\'s sweep until it ends: one more is left out (HB-1622)', async () => {
    const w = world();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    w.p.ensureBrowser = async () => { calls++; if (calls === 1) await gate; return 'started' as const; };
    const first = browserSweep(w.deps);
    await new Promise((r) => setTimeout(r, 10));
    const own = browserSweep(w.deps, 'one'); // its agent just started: it waits its turn
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    // A third, not waiting: the machine's sweep is the one that waits now, and it is left be.
    expect(await browserSweep(w.deps)).toEqual({ started: [], removed: [], failed: [] });
    expect(w.deps.state.sweeping.size).toBe(1);
    release();
    await first;
    await own;
    expect(calls).toBeGreaterThan(1);
    expect(w.deps.state.sweeping.size).toBe(0);
  });
  it('an agent just started waits its turn instead of racing the sweep under way', async () => {
    const w = world();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const order: string[] = [];
    w.p.ensureBrowser = async (spec) => { order.push(spec.agentContainer); if (order.length === 1) await gate; return 'started' as const; };
    const first = browserSweep(w.deps);
    await new Promise((r) => setTimeout(r, 10));
    const second = browserSweep(w.deps, 'two');
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(['hatchabot-one']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['hatchabot-one', 'hatchabot-two', 'hatchabot-two']);
  });
  it('a failed image build backs off on that machine: one try and one line, not one per agent per minute', async () => {
    const w = world();
    let calls = 0;
    w.p.ensureBrowser = async () => { calls++; throw new Error('browser image build failed: no space left on device'); };
    await browserSweep(w.deps);
    expect(calls).toBe(1);
    expect(w.logs.filter((e) => e === 'browser.start_failed')).toHaveLength(1);
    w.advance(30_000);
    await browserSweep(w.deps);
    expect(calls).toBe(1);
    w.advance(31_000); // a minute after the failure
    await browserSweep(w.deps);
    expect(calls).toBe(2);
    w.advance(61_000); // the second failure waits two minutes
    await browserSweep(w.deps);
    expect(calls).toBe(2);
    w.p.ensureBrowser = async () => { calls++; return 'started' as const; };
    w.advance(60_000);
    const r = await browserSweep(w.deps);
    expect(r.started).toEqual(['hatchabot-one', 'hatchabot-two']);
  });
  it('a fence that cannot be set backs off the same way (HB-0679)', async () => {
    const w = world();
    let calls = 0;
    w.p.ensureBrowser = async () => { calls++; throw new Error("browser fence failed: iptables: can't initialize iptables table `filter'"); };
    await browserSweep(w.deps);
    w.advance(30_000);
    await browserSweep(w.deps);
    expect(calls).toBe(1);
    expect(w.logs.filter((e) => e === 'browser.start_failed')).toHaveLength(1);
  });
});

describe('the minute\'s sweep reads the fleet once per step, not once per browser (HB-1023)', () => {
  it('thirty browsers: three reads of every agent; each browser still judged by its agent as it is now', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: '1' } as never);
    const p = new MockProvider();
    const ids = Array.from({ length: 30 }, (_, i) => `a${String(i).padStart(2, '0')}`);
    for (const id of ids) {
      store.insertAgent({ id, ownerId: 'o', name: id, slug: id, state: 'RUNNING', aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
      store.setAgentRuntimeRef(id, `docker://hatchabot-${id}`);
      store.setAgentBrowser(id, true);
      p.browsers.set(`hatchabot-${id}`, true);
    }
    store.setAgentState('a01', 'STOPPED'); // stopped: its browser goes
    p.browsers.set('hatchabot-gone', true); // no agent's at all
    // While the first browser is being removed, another agent stops: its browser goes too.
    const stop = p.stopBrowser.bind(p);
    p.stopBrowser = async (c) => { if (c === 'hatchabot-a01') store.setAgentState('a20', 'STOPPED'); return stop(c); };
    const reads = vi.spyOn(store, 'listAllActiveAgents');
    const r = await browserSweep({ store, hostIds: () => ['h1'], providerFor: () => p, state: { sweeping: coalescer<void>(), buildFailed: new Map() } });
    expect(r.removed.sort()).toEqual(['hatchabot-a01-browser', 'hatchabot-a20-browser', 'hatchabot-gone-browser'].sort());
    expect(r.started).toEqual([]);
    expect(p.browsers.size).toBe(28);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(3);
  });
});

describe('an agent just started is swept on its own machine first (HB-0949)', () => {
  it('a slow build on another machine does not hold up its browser; that machine is left to its own sweep', async () => {
    const store = new Store(new Database(':memory:'));
    for (const h of ['h1', 'h2']) store.insertHost({ id: h, ownerId: 'o', kind: h === 'h1' ? 'local' : 'runner', provider: 'mock', name: h, settings: {}, createdAt: '1' } as never);
    for (const [id, host] of [['far', 'h1'], ['near', 'h2']] as const) {
      store.insertAgent({ id, ownerId: 'o', name: id, slug: id, state: 'RUNNING', aiProfileId: 'p', hostId: host, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
      store.setAgentRuntimeRef(id, `docker://hatchabot-${id}`);
      store.setAgentBrowser(id, true);
    }
    const slow = new MockProvider(), ready = new MockProvider();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const build = slow.ensureBrowser.bind(slow);
    slow.ensureBrowser = async (spec) => { await gate; return build(spec); }; // a browser image build, minutes long
    const state = { sweeping: coalescer<void>(), buildFailed: new Map() };
    const deps = { store, hostIds: () => ['h1', 'h2'], providerFor: (h: string) => (h === 'h1' ? slow : ready), state };
    const minute = browserSweep(deps); // the minute's sweep, held on h1
    await new Promise((r) => setTimeout(r, 10));
    const late = Symbol('still waiting');
    const r = await Promise.race([browserSweep(deps, 'near'), new Promise((res) => setTimeout(() => res(late), 500))]);
    expect(r).toEqual({ started: ['hatchabot-near'], removed: [], failed: [] });
    expect([...ready.browsers.keys()]).toEqual(['hatchabot-near']);
    release();
    await minute;
    expect([...slow.browsers.keys()]).toEqual(['hatchabot-far']);
  });
});

describe('switching it on or off', () => {
  it('stores it and rebuilds the agent; the manager may not have one', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    const on = await w.f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as(), payload: { browser: true } });
    expect(on.statusCode).toBe(200);
    expect(on.json().browserPending).toBeUndefined(); // a rebuild started: nothing to tell
    expect(w.store.getAgent('a1')!.browser).toBe(true);
    const st = await w.f.inject({ method: 'GET', url: '/v1/agents/a1/browser', headers: as() });
    expect(st.json()).toMatchObject({ on: true });
    (w.store as unknown as { db: Database.Database }).db.prepare(`UPDATE agents SET ops = 1 WHERE id = 'a1'`).run();
    (w.store as unknown as { db: Database.Database }).db.prepare(`UPDATE agents SET browser = 0 WHERE id = 'a1'`).run();
    const ops = await w.f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as(), payload: { browser: true } });
    expect(ops.statusCode).toBe(400);
  });
  it('a switch while a rebuild is under way is saved, and the caller is told it may not be applied (2026-10-09)', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    // Mid-rebuild: before, stored with no rebuild and nobody told.
    (w.store as unknown as { db: Database.Database }).db.prepare(`UPDATE agents SET state = 'REBUILDING' WHERE id = 'a1'`).run();
    const on = await w.f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: as(), payload: { browser: true } });
    expect(on.statusCode).toBe(200);
    expect(w.store.getAgent('a1')!.browser).toBe(true);
    expect(on.json().browserPending).toMatch(/rebuild/);
  });
});

describe('the container (docker argv)', () => {
  function stub(agentStarted: string, browserLabel?: string, browserMemory = 1024 ** 3, askedLabel = '', fence = 'echo FENCED', fenceVersion = BROWSER_FENCE_VERSION) {
    const dir = mkdtempSync(join(tmpdir(), 'hb-browser-'));
    const log = join(dir, 'argv.log');
    const bin = join(dir, 'docker');
    writeFileSync(bin, `#!/usr/bin/env bash
cat > /dev/null &
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$*" in
  "inspect hatchabot-a1 --format "*) echo "true|${agentStarted}" ;;
  "inspect hatchabot-a1-browser --format "*) ${browserLabel ? `echo "true|${browserLabel}|${browserImage().image}|${askedLabel}|${browserMemory}|none|${fenceVersion}"` : 'echo "no such container" >&2; exit 1'} ;;
  "image inspect "*) exit 1 ;;
  "build "*) exit 0 ;;
  "run --rm "*) ${fence} ;;
  "exec --user 1001:1001 hatchabot-a1-browser sh "*) ${fence === 'echo FENCED' ? 'echo READY' : fence} ;;
  "run -d "*) echo newid ;;
esac
exit 0
`, { mode: 0o755 });
    chmodSync(bin, 0o755);
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest' });
    return { p, argv: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n') : []) };
  }
  const spec = { agentContainer: 'hatchabot-a1', ...browserImage(), memory: '1g' };
  it('builds its image when missing, and runs in the agent\'s network with none of its files', async () => {
    const { p, argv } = stub('2026-10-08T10:00:00Z');
    expect(await p.ensureBrowser(spec)).toBe('started');
    const lines = argv();
    expect(lines.some((l) => l.startsWith(`build -t ${browserImage().image} -`))).toBe(true);
    const run = lines.find((l) => l.startsWith('run -d --name hatchabot-a1-browser'))!;
    expect(run).toContain('--network container:hatchabot-a1');
    expect(run).toContain('--read-only');
    expect(run).toContain('--tmpfs /run:size=1m,mode=0755');
    expect(run).toContain('--cap-drop ALL');
    expect(run).toContain('--memory 1g');
    expect(run).toContain('hatchabot.browser-with=2026-10-08T10:00:00Z');
    expect(run).toContain('hatchabot.browser-prefix=hatchabot');
    expect(run).not.toMatch(/-v |--volume|\/home\/node/); // nothing of the agent's
    expect(run).toContain(`/profile:size=512m,uid=${BROWSER_UID},gid=${BROWSER_UID}`);
  });
  it('the startup fences the browser\'s own namespace before dropping all privileges (HB-0724)', async () => {
    const { p, argv } = stub('2026-10-08T10:00:00Z');
    expect(await p.ensureBrowser(spec)).toBe('started');
    const lines = argv();
    const browser = lines.findIndex((l) => l.startsWith('run -d --name hatchabot-a1-browser'));
    expect(browser).toBeGreaterThan(-1);
    expect(lines.some((l) => l.startsWith('run --rm --network container:'))).toBe(false);
    const f = lines[browser];
    expect(f).toContain('--cap-drop ALL --cap-add NET_ADMIN --cap-add SETUID --cap-add SETGID --cap-add SETPCAP');
    expect(f).toContain('--user 0:0 --entrypoint sh');
    expect(f).toContain('--no-healthcheck');
    expect(f).toContain(`${browserImage().image} -c set -e`);
    expect(f).not.toMatch(/--privileged|-v |--volume/);
    expect(BROWSER_START_SCRIPT).toContain('--bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs');
  });
  it('a startup that is not confirmed removes its container and says why', async () => {
    for (const fence of ["echo \"iptables: can't initialize iptables table filter\" >&2; exit 4", 'echo done']) {
      const { p, argv } = stub('2026-10-08T10:00:00Z', undefined, 1024 ** 3, '', fence);
      await expect(p.ensureBrowser(spec)).rejects.toThrow(/browser fence failed/);
      expect(argv()).toContain('rm -f hatchabot-a1-browser');
    }
  });
  it('the fence: the browser\'s user only, new connections to every private range, Docker\'s DNS left open', () => {
    expect(BROWSER_FENCE_SCRIPT).toContain(`-m owner --uid-owner ${BROWSER_UID} -j HB_BROWSER`);
    for (const d of [...BROWSER_FENCED_V4, ...BROWSER_FENCED_V6]) expect(BROWSER_FENCE_SCRIPT).toContain(` ${d}`);
    for (const d of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16', 'fc00::/7', '::/128', '::1/128']) expect([...BROWSER_FENCED_V4, ...BROWSER_FENCED_V6]).toContain(d);
    expect(BROWSER_FENCE_SCRIPT).toContain('-m conntrack --ctstate NEW -j REJECT');
    expect(BROWSER_FENCE_SCRIPT).toMatch(/-F HB_BROWSER/); // a second run leaves one copy
    expect(BROWSER_FENCE_SCRIPT.trim().split('\n').at(-1)).toMatch(/&& echo FENCED$/);
    // Chromium runs as that user in its image, which carries iptables.
    expect(browserImage().dockerfile).toMatch(new RegExp(`^USER ${BROWSER_UID}:${BROWSER_UID}$`, 'm'));
    expect(browserImage().dockerfile).toMatch(/apt-get install[^\n]* iptables/);
  });
  it('allows only original TCP/UDP DNS requests through the resolver alias, and refuses an unsupported rule (HB-0679)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-fence-rules-'));
    try {
      // A confined PATH: no real iptables, Docker or system command can run.
      for (const tool of ['iptables', 'ip6tables']) writeFileSync(join(dir, tool), `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/${tool}.log"
case "$*" in *--ctorigdstport*) [ "\${FAIL_DNS:-0}" = 0 ] || exit 2 ;; esac
`, { mode: 0o755 });
      writeFileSync(join(dir, 'cat'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
      const run = (fail = '0') => spawnSync('/bin/sh', ['-c', BROWSER_FENCE_SCRIPT], { encoding: 'utf8', env: { HOME: dir, PATH: pathEntry(dir), FAIL_DNS: fail } });
      const r = run();
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('FENCED');
      const commands = readFileSync(join(dir, 'iptables.log'), 'utf8').trim().split('\n');
      const returns = commands.filter((line) => line.includes('-j RETURN'));
      expect(returns).toHaveLength(2);
      for (const protocol of ['udp', 'tcp']) {
        const rule = returns.find((line) => line.includes(`-p ${protocol} `))!;
        expect(rule).toContain('-d 127.0.0.11 ');
        expect(rule).toContain('--ctorigdst 127.0.0.11 --ctorigdstport 53 --ctdir ORIGINAL');
        // --dport 53 sees Docker's translated high port and breaks DNS.
        expect(rule).not.toContain('--dport');
        expect(commands.indexOf(rule)).toBeLessThan(commands.findIndex((line) => line.includes('-d 127.0.0.0/8 ')));
      }
      expect(readFileSync(join(dir, 'ip6tables.log'), 'utf8')).toContain('-d ::/128 -m conntrack --ctstate NEW -j REJECT');
      const failed = run('1');
      expect(failed.status).toBe(2);
      expect(failed.stdout).not.toContain('FENCED');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it.each(['', 'older-fence'])('replaces a browser with an outdated fence (%s) even when image, network and memory match', async (version) => {
    const w = stub('2026-10-08T10:00:00Z', '2026-10-08T10:00:00Z', 1024 ** 3, '', 'echo FENCED', version);
    expect(await w.p.ensureBrowser(spec)).toBe('started');
    expect(w.argv()).toContain('rm -f hatchabot-a1-browser');
    expect(w.argv().find((line) => line.startsWith('run -d '))).toContain(`--label hatchabot.browser-fence=${BROWSER_FENCE_VERSION}`);
  });
  it('a new image\'s build removes the images it replaces, and says which Chromium runs (HB-0677)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-browser-img-'));
    const bin = join(dir, 'docker');
    const log = join(dir, 'argv.log');
    const mine = browserImage().image;
    writeFileSync(bin, `#!/usr/bin/env bash
echo "$*" >> ${JSON.stringify(log)}
case "$*" in
  "inspect hatchabot-a1 --format"*) echo "true|2026-10-08T10:00:00Z" ;;
  "inspect hatchabot-a1-browser"*) echo "no such container" >&2; exit 1 ;;
  "image inspect"*) exit 1 ;;
  "build -t"*) cat > /dev/null ;;
  "run --rm "*) echo FENCED ;;
  "images hatchabot-browser "*) echo "${mine}"; echo "hatchabot-browser:0123456789ab"; echo "hatchabot-browser:<none>" ;;
  "exec --user 1001:1001 hatchabot-a1-browser chromium --version") echo "Chromium 154.0.8037.92 built on Debian GNU/Linux 12 (bookworm)" ;;
  "exec --user 1001:1001 hatchabot-a1-browser sh "*) echo READY ;;
  "exec "*) exit 1 ;;
esac
exit 0
`, { mode: 0o755 });
    chmodSync(bin, 0o755);
    const p = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest' });
    expect(await p.ensureBrowser(spec)).toBe('started');
    const lines = readFileSync(log, 'utf8').split('\n');
    expect(lines).toContain('rmi hatchabot-browser:0123456789ab');
    expect(lines.filter((l) => l.startsWith('rmi '))).toHaveLength(1); // not its own, not an untagged one
    expect(await p.browserVersion('hatchabot-a1')).toBe('154.0.8037.92');
    expect(await p.browserVersion('hatchabot-none')).toBeUndefined();
  });
  it('the image file carries the day its Chromium was last refreshed', () => {
    expect(browserRefreshDate()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(browserRefreshDate('FROM x\nRUN y\n')).toBeUndefined();
  });
  it('lists only this install\'s browsers: another install on the same Docker keeps its own (2026-10-09)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-browser-ps-'));
    const bin = join(dir, 'docker');
    writeFileSync(bin, `#!/usr/bin/env bash
case "$*" in
  "ps -a --filter label=hatchabot.role=browser "*)
    echo "hatchabot-a1-browser|hatchabot-a1|running|hatchabot"
    echo "aclawsmoke-b1-browser|aclawsmoke-b1|running|aclawsmoke"
    echo "hatchabot-old-browser|hatchabot-old|running|"
    echo "aclawsmoke-old-browser|aclawsmoke-old|exited|"
    echo "agentclaw-legacy-browser|agentclaw-legacy|running|" ;;
esac
exit 0
`, { mode: 0o755 });
    chmodSync(bin, 0o755);
    const mine = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest' });
    expect((await mine.listBrowsers()).map((b) => b.agentContainer)).toEqual(['hatchabot-a1', 'hatchabot-old', 'agentclaw-legacy']);
    const smoke = new LocalDockerProvider({ volumeEvent: () => {}, docker: bin, image: 'test-image:latest', prefix: 'aclawsmoke' });
    expect((await smoke.listBrowsers()).map((b) => b.agentContainer)).toEqual(['aclawsmoke-b1', 'aclawsmoke-old']);
  });
  it('kept while it shares the agent\'s current network; replaced once the agent restarted', async () => {
    const same = stub('2026-10-08T10:00:00Z', '2026-10-08T10:00:00Z');
    expect(await same.p.ensureBrowser(spec)).toBe('running');
    expect(same.argv().some((l) => l.startsWith('run -d'))).toBe(false);
    const restarted = stub('2026-10-08T11:00:00Z', '2026-10-08T10:00:00Z');
    expect(await restarted.p.ensureBrowser(spec)).toBe('started');
    expect(restarted.argv()).toContain('rm -f hatchabot-a1-browser');
  });
  it('replaced when HATCHABOT_BROWSER_MEMORY no longer matches its limit (HB-0326)', async () => {
    const old = stub('2026-10-08T10:00:00Z', '2026-10-08T10:00:00Z', 1024 ** 3);
    expect(await old.p.ensureBrowser({ ...spec, memory: '2g' })).toBe('started');
    expect(old.argv()).toContain('rm -f hatchabot-a1-browser');
    expect(old.argv().find((l) => l.startsWith('run -d'))).toContain('--memory 2g');
    // The same limit spelled another way is the same limit.
    const same = stub('2026-10-08T10:00:00Z', '2026-10-08T10:00:00Z', 1536 * 1024 ** 2);
    expect(await same.p.ensureBrowser({ ...spec, memory: '1.5G' })).toBe('running');
    expect(await same.p.ensureBrowser({ ...spec, memory: '1536m' })).toBe('running');
    // Where the kernel has no memory limits Docker holds 0: the label says what it was started with.
    const noLimits = stub('2026-10-08T10:00:00Z', '2026-10-08T10:00:00Z', 0, '1g');
    expect(await noLimits.p.ensureBrowser(spec)).toBe('running');
    expect(await noLimits.p.ensureBrowser({ ...spec, memory: '2g' })).toBe('started');
    expect(old.argv().find((l) => l.startsWith('run -d'))).toContain('--label hatchabot.browser-memory=2g');
  });
});
