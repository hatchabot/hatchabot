// @ts-expect-error The live register is plain JavaScript.
import { liveCapabilityChecks } from '../scripts/capability-scenario.mjs';
import { capabilityContainer, stubCapabilityProbe } from './helpers/capabilityContainer.js';
import { answerCommand } from './helpers/answerCommand.js';
import { provisionRunning } from './helpers/provisionRunning.js';
import { describe, expect, it, vi } from 'vitest';
import { MockProvider } from '../src/providers/mockProvider.js';
import { testWorld } from './helpers/testWorld.js';
import { agentHealth, doctorLint } from '../src/orchestrator/health/health.js';

const OWNER = 'user-owner';
const as = { 'x-hatchabot-owner': OWNER };

const HEALTHY = JSON.stringify({
  ok: true, ts: 1787318551214,
  eventLoop: { degraded: false, reasons: [] },
  plugins: { loaded: ['telegram'], errors: [] },
  channels: { telegram: { connected: true, running: true, lastError: null, reconnectAttempts: 0, lastInboundAt: 1787318544422, lastEventAt: 1787318544422 } },
});
const DEGRADED = JSON.stringify({
  ok: true, ts: 1787318551214,
  eventLoop: { degraded: false, reasons: [] },
  plugins: { loaded: ['telegram'], errors: [] },
  channels: { telegram: { connected: false, running: true, lastError: 'auth failed', reconnectAttempts: 3 } },
});

async function seedRuntime(p: MockProvider, slug = 'kitchen', agentId = 'a1') {
  const { runtimeRef } = await provisionRunning(p, {
    agentId, slug, workspace: { files: {}, configPatch: { agentId: slug, authMode: 'api-key' } }, env: {},
  } as any);
  return runtimeRef;
}

describe('doctorLint', () => {
  const LINT = JSON.stringify({
    ok: false,
    checksRun: 24,
    findings: [
      // Match the muted pattern (plaintext secret-bearing config, by design).
      { checkId: 'core/doctor/security', severity: 'warning', message: 'openclaw.json contains plaintext secret-bearing config' },
      { checkId: 'core/doctor/security', severity: 'warning', message: 'Paths: gateway.auth.token, botToken' },
      { checkId: 'core/doctor/websearch', severity: 'warning', message: 'no provider enabled' },
    ],
  });

  it('parses findings and mutes ONLY the known-by-design security warning (by message, not whole checkId)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('doctor', { code: 0, stdout: LINT, stderr: '' });
    const d = (await doctorLint(p, ref))!;
    expect(d.ok).toBe(false);
    expect(d.checksRun).toBe(24);
    // The all-agents-forever plaintext-secrets warnings are counted, not listed.
    expect(d.mutedCount).toBe(2);
    expect(d.findings).toEqual([
      { checkId: 'core/doctor/websearch', severity: 'warning', message: 'no provider enabled' },
    ]);
  });

  it('masks a config warning before cutting its message to 300 characters', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const prefix = 'x'.repeat(280);
    const message = prefix + ['guest-' + 'c'.repeat(24), 'hatchabot.invalid'].join('@') + 'y'.repeat(20);
    answerCommand(p, 'doctor --lint --json --non-interactive', JSON.stringify({ findings: [{ message }] }));
    expect((await doctorLint(p, ref))!.findings[0]!.message).toBe(prefix + '<redacted>' + 'y'.repeat(10));
  });

  it('does NOT mute a NEW security-check finding under the same checkId', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('doctor', {
      code: 0,
      stdout: JSON.stringify({
        ok: false, checksRun: 24,
        findings: [{ checkId: 'core/doctor/security', severity: 'critical', message: 'credentials file is world-readable (0644)' }],
      }),
      stderr: '',
    });
    const d = (await doctorLint(p, ref))!;
    expect(d.mutedCount).toBe(0);
    expect(d.findings).toHaveLength(1);
  });

  it('mutes the by-design warning line by line, and nothing that only mentions the token or is an error (A072)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const sec = (severity: string, message: string) => ({ checkId: 'core/doctor/security', severity, message });
    p.execResponses.set('doctor', {
      code: 0,
      stdout: JSON.stringify({
        ok: false, checksRun: 24,
        findings: [
          // OpenClaw's plaintext-secrets warning, one finding per line: by design here.
          sec('warning', 'WARNING: openclaw.json contains plaintext secret-bearing config fields.'),
          sec('warning', 'Paths: gateway.auth.token, channels.telegram.botToken (+2 more)'),
          sec('warning', 'Agents or workspace tools that can read config files may see these API keys/tokens.'),
          sec('warning', 'Migrate them to SecretRefs with `openclaw secrets configure` or `openclaw secrets apply`, then verify with `openclaw secrets audit --check`.'),
          // Not by design: they name the token, or are above a warning.
          sec('error', 'CRITICAL: gateway.auth.token is readable by every user (0644)'),
          sec('warning', 'gateway.auth.token is sent over plain HTTP to a non-loopback address'),
          sec('error', 'WARNING: openclaw.json contains plaintext secret-bearing config fields.'),
        ],
      }),
      stderr: '',
    });
    const d = (await doctorLint(p, ref))!;
    expect(d.mutedCount).toBe(4);
    // Errors before warnings (audit, 2026-10-22).
    expect(d.findings.map((f) => f.message)).toEqual([
      'CRITICAL: gateway.auth.token is readable by every user (0644)',
      'WARNING: openclaw.json contains plaintext secret-bearing config fields.',
      'gateway.auth.token is sent over plain HTTP to a non-loopback address',
    ]);
  });

  it('a long finding that only starts like the by-design warning is listed, and read at once (HB-2161)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const [start, configure, verify, audit] = ['Migrate them to SecretRefs with ', '`openclaw secrets configure`', ', then verify with ', '`openclaw secrets audit --check`'];
    const finding = (message: string) => ({ checkId: 'core/doctor/security', severity: 'warning', message });
    const findings = [
      finding(start + (configure + verify + audit).repeat(150) + '!'),
      ...Array.from({ length: 2_000 }, () => finding(start + configure.repeat(3) + verify.repeat(3) + audit.repeat(3) + '!')),
      // The warning itself, after them: still muted.
      finding(`${start}${configure} or \`openclaw secrets apply\`${verify}${audit}.`),
    ];
    p.execResponses.set('doctor', { code: 0, stdout: JSON.stringify({ ok: false, checksRun: 24, findings }), stderr: '' });
    const before = process.cpuUsage();
    const d = (await doctorLint(p, ref))!;
    const spent = process.cpuUsage(before);
    expect([d.mutedCount, d.findings.length + d.omittedCount]).toEqual([1, 2_001]);
    // The server answers nobody meanwhile: the first alone held it for over four seconds.
    expect((spent.user + spent.system) / 1000).toBeLessThan(500);
  });

  it('mutes the console bind and device-pairing warnings every agent has, in both OpenClaw wordings, and no other bind', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const f = (checkId: string, severity: string, message: string) => ({ checkId, severity, message });
    const pair = 'core/doctor/node-hosting-preconditions';
    p.execResponses.set('doctor', {
      code: 0,
      stdout: JSON.stringify({
        ok: false, checksRun: 37,
        findings: [
          // Seen on every agent with a console (2026.9.6 and 2026.9.8 images, 2026-10-25).
          f(pair, 'warning', 'Gateway is only bound to loopback. Set gateway.publicOrigin to your public HTTPS origin, configure plugins.entries.device-pair.config.publicUrl, enable tailscale serve, or set gateway.bind=lan.'),
          f(pair, 'warning', 'Gateway is only bound to loopback. Set gateway.bind=lan, enable tailscale serve, or configure plugins.entries.device-pair.config.publicUrl.'),
          f('core/doctor/security', 'warning', 'WARNING: Gateway bound to "auto" (0.0.0.0) (network-accessible).'),
          // Still shown: another bind, no auth, or a pairing finding in other words.
          f('core/doctor/security', 'warning', 'WARNING: Gateway bound to "lan" (192.168.0.10) (network-accessible).'),
          f('core/doctor/security', 'critical', 'CRITICAL: Gateway bound to "auto" (0.0.0.0) without authentication.'),
          f(pair, 'warning', 'Configured gateway.publicOrigin is invalid.'),
        ],
      }),
      stderr: '',
    });
    const d = (await doctorLint(p, ref))!;
    expect(d.mutedCount).toBe(3);
    expect(d.findings.map((x) => x.message)).toEqual([
      'CRITICAL: Gateway bound to "auto" (0.0.0.0) without authentication.',
      'WARNING: Gateway bound to "lan" (192.168.0.10) (network-accessible).',
      'Configured gateway.publicOrigin is invalid.',
    ]);
  });

  it('lists the worst first and counts what it leaves out, so 20 notes cannot hide an error (audit, 2026-10-22)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const notes = Array.from({ length: 22 }, (_, i) => ({ checkId: `core/note/${i}`, severity: 'info', message: `note ${i}` }));
    p.execResponses.set('doctor', { code: 0, stdout: JSON.stringify({ ok: false, checksRun: 30, findings: [...notes, { checkId: 'core/gateway', severity: 'error', message: 'gateway bind failed' }] }), stderr: '' });
    const d = (await doctorLint(p, ref))!;
    expect(d.findings).toHaveLength(20);
    expect(d.findings[0]).toEqual({ checkId: 'core/gateway', severity: 'error', message: 'gateway bind failed' });
    expect(d.findings[1]!.checkId).toBe('core/note/0');
    expect(d.omittedCount).toBe(3);
  });

  it('reports ok:undefined (not a confident green) from empty/garbage JSON', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('doctor', { code: 0, stdout: '{}', stderr: '' });
    const d = (await doctorLint(p, ref))!;
    expect(d.ok).toBeUndefined();
    expect(d.findings).toEqual([]);
    expect(d.complete).toBe(false);
  });

  it('only a run with a real ok, checks run, and findings for a not-ok is complete (HB-1047)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const lint = async (body: unknown) => {
      p.execResponses.set('doctor', { code: 0, stdout: JSON.stringify(body), stderr: '' });
      return (await doctorLint(p, ref))!.complete;
    };
    expect(await lint({ ok: true, checksRun: 12, findings: [] })).toBe(true);
    // Only the by-design warnings: not ok, but the reasons are known.
    expect(await lint({ ok: false, checksRun: 12, findings: [{ checkId: 'core/doctor/security', severity: 'warning', message: 'openclaw.json contains plaintext secret-bearing config' }] })).toBe(true);
    expect(await lint({ ok: false, checksRun: 12, findings: [] })).toBe(false); // not ok, and no reason given
    expect(await lint({ ok: true, checksRun: 0, findings: [] })).toBe(false); // nothing was checked
    expect(await lint({ ok: true, findings: [] })).toBe(false);
    expect(await lint({ checksRun: 12, findings: [] })).toBe(false);
  });

  it('returns undefined (never throws) when doctor is absent or broken', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('doctor', { code: 1, stdout: '', stderr: 'unknown command' });
    expect(await doctorLint(p, ref)).toBeUndefined();
    p.execResponses.set('doctor', { code: 0, stdout: 'not-json', stderr: '' });
    expect(await doctorLint(p, ref)).toBeUndefined();
  });
});

function healthReply(provider: MockProvider, stdout: string) {
  provider.execResponses.set('health', { code: 0, stdout, stderr: '' });
}

describe('agentHealth', () => {
  it('reports healthy when the gateway is ok and Telegram is connected', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    healthReply(p, HEALTHY);
    const exec = vi.spyOn(p, 'exec');
    const h = await agentHealth(p, ref);
    expect(exec.mock.calls[0]).toEqual([ref, ['health', '--json', '--timeout', '8000']]);
    expect(h).toMatchObject({ reachable: true, status: 'healthy', ok: true });
    expect(h.telegram).toMatchObject({ connected: true });
    // Bounds the wait explicitly.
    expect(p.execLog).toContainEqual(['health', '--json', '--timeout', '8000']);
  });

  it('reports degraded when Telegram is disconnected, surfacing the last error', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    healthReply(p, DEGRADED);
    const h = await agentHealth(p, ref);
    expect(h.status).toBe('degraded');
    expect(h.telegram).toMatchObject({ connected: false, lastError: 'auth failed', reconnectAttempts: 3 });
  });

  it('degrades on each trigger independently (ok:false / eventLoop / pluginErrors)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    const base = { ts: 1, channels: { telegram: { connected: true, running: true, lastError: null, reconnectAttempts: 0 } } };
    const cases: Array<[string, unknown]> = [
      ['ok false', { ...base, ok: false }],
      ['eventLoop degraded', { ...base, ok: true, eventLoop: { degraded: true, reasons: ['lag'] } }],
      ['plugin errors', { ...base, ok: true, plugins: { errors: ['telegram: boom'] } }],
    ];
    for (const [label, json] of cases) {
      p.execResponses.set('health', { code: 0, stdout: JSON.stringify(json), stderr: '' });
      const h = await agentHealth(p, ref);
      expect(h.status, label).toBe('degraded');
    }
  });

  it('a Discord or Slack bot that says it is not connected is degraded, and named (review, 2026-10-22)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    for (const k of ['discord', 'slack'] as const) {
      p.execResponses.set('health', { code: 0, stdout: JSON.stringify({ ts: 1, ok: true, channels: { [k]: { connected: false, running: true, lastError: 'gateway closed' } } }), stderr: '' });
      const h = await agentHealth(p, ref);
      expect(h.status, k).toBe('degraded');
      expect(h.disconnected).toEqual([k]);
    }
    // Connected, or no such field: as before.
    p.execResponses.set('health', { code: 0, stdout: JSON.stringify({ ts: 1, ok: true, channels: { discord: { connected: true }, slack: { running: true } } }), stderr: '' });
    const h = await agentHealth(p, ref);
    expect(h.status).toBe('healthy');
    expect(h.disconnected).toBeUndefined();
  });

  it('treats an agent with no Telegram channel as healthy (not degraded)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('health', { code: 0, stdout: JSON.stringify({ ok: true, ts: 1, eventLoop: { degraded: false, reasons: [] } }), stderr: '' });
    const h = await agentHealth(p, ref);
    expect(h.status).toBe('healthy');
    expect(h.telegram).toBeUndefined();
  });

  it('does not report a contradictory {healthy, ok:false} when ok is absent', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('health', { code: 0, stdout: JSON.stringify({ ts: 1, eventLoop: { degraded: false, reasons: [] } }), stderr: '' });
    const h = await agentHealth(p, ref);
    expect(h.status).toBe('healthy');
    expect(h.ok).toBeUndefined();
  });

  it('an answer with no health in it is not healthy: {} is degraded, a non-object unreachable (#113)', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('health', { code: 0, stdout: '{}', stderr: '' });
    expect((await agentHealth(p, ref)).status).toBe('degraded');
    p.execResponses.set('health', { code: 0, stdout: JSON.stringify({ ts: 1 }), stderr: '' });
    expect((await agentHealth(p, ref)).status).toBe('degraded');
    for (const stdout of ['null', '[]', '1']) {
      p.execResponses.set('health', { code: 0, stdout, stderr: '' });
      expect(await agentHealth(p, ref), stdout).toEqual({ reachable: false, status: 'unreachable' });
    }
  });

  it('reports unreachable on a nonzero exit or unparseable output', async () => {
    const p = new MockProvider();
    const ref = await seedRuntime(p);
    p.execResponses.set('health', { code: 1, stdout: '', stderr: 'no gateway' });
    expect(await agentHealth(p, ref)).toEqual({ reachable: false, status: 'unreachable' });
    p.execResponses.set('health', { code: 0, stdout: 'not json', stderr: '' });
    expect(await agentHealth(p, ref)).toEqual({ reachable: false, status: 'unreachable' });
  });
});

async function world(state = 'RUNNING') {
  const { store, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const runtimeRef = await seedRuntime(provider);
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: state as any, aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  await register();
  return { provider, store, f };
}

describe('GET /v1/agents/:id/health', () => {
  it('returns the live health for a RUNNING agent', async () => {
    const { provider, f } = await world();
    healthReply(provider, HEALTHY);
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/health', headers: as });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'healthy', reachable: true });
  });

  it('keeps owner diagnostics around masked gateway identities', async () => {
    const { provider, f } = await world();
    const identity = ['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    healthReply(provider, JSON.stringify({
      eventLoop: { degraded: true, reasons: [identity + ' delayed'] },
      channels: { telegram: { connected: false, lastError: 'refused ' + identity } },
    }));
    try {
      const res = await f.inject({ url: '/v1/agents/a1/health', headers: as });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'degraded', telegram: { lastError: 'refused <redacted>' },
        eventLoop: { reasons: ['<redacted> delayed'] } });
    } finally { await f.close(); }
  });

  it('409s when the agent is not RUNNING', async () => {
    const { f } = await world('STOPPED');
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/health', headers: as });
    expect(res.statusCode).toBe(409);
  });

  it('404s for an agent the caller does not own', async () => {
    const { f } = await world();
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/health', headers: { 'x-hatchabot-owner': 'someone-else' } });
    expect(res.statusCode).toBe(404);
  });
});

it.each([
  { keyed: true, installed: false, live: 'duckduckgo' },
  { keyed: true, installed: true, live: 'duckduckgo' },
  { keyed: false, installed: false, live: 'duckduckgo' },
  { keyed: false, installed: false, live: 'gemini' },
])('Start checks the saved Brave key with live $live, container key $keyed and plugin $installed (HB-1606)', async ({ keyed, installed, live }) => {
  const { f, store, provider } = await world('STOPPED');
  store.insertAgentEnv({ id: 'search', agentId: 'a1', name: 'BRAVE_API_KEY', secretRef: 'agent-env/search', createdAt: 'now' });
  expect(store.appliedSearchKey('a1')).toBeUndefined();
  const plugins = [live, ...(installed ? ['brave'] : [])];
  stubCapabilityProbe(provider, async (_ref, script) => {
    const { stdout } = capabilityContainer(script, {
      'gateway call config.get --params {} --json': { valid: true, config: { tools: { web: { search: { provider: live } } } } },
      'health --json --timeout 8000': { plugins: { loaded: plugins, errors: [] } },
      'plugins list --json': plugins.map(id => ({ id })),
    }, keyed ? { BRAVE_API_KEY: 'fixture search key' } : {});
    return { code: 0, stdout, stderr: '' };
  });
  try {
    const started = await f.inject({ method: 'POST', url: '/v1/agents/a1/start', headers: as, payload: {} });
    expect(started.statusCode).toBe(200);
    await vi.waitFor(async () => {
      const agents = (await f.inject({ url: '/v1/agents', headers: as })).json();
      const agent = agents.find((a: { id: string }) => a.id === 'a1');
      expect(agent.state).toBe('RUNNING');
      // An independent finding proves the completed probe is visible, also in the healthy Brave case.
      expect(agent.capabilityAlerts).toContain("Memory search isn't loaded");
      const brave = agent.capabilityAlerts.filter((label: string) => label.startsWith('Brave')).sort();
      expect(brave).toEqual(installed ? [] : keyed ? ["Brave search isn't installed", "Brave search isn't loaded"] : ["Brave search isn't installed"]);
    });
  } finally { await f.close(); }
});

it('Check all receives only normalized health and keeps independent findings after a failed config read', async () => {
  const { f, store, provider } = await world();
  store.insertChannel({ id: 'bot', kind: 'telegram', agentId: 'a1', accountId: 'garden', secretRef: 'fixture', deepLink: '', createdAt: 'now' });
  const raw = { ok: true, private: 'private-sentinel', plugins: { loaded: ['telegram'], errors: [{ id: 'active-memory', error: 'private-sentinel' }, 'private-sentinel: failed', 'telegram: private-sentinel'] },
    eventLoop: { degraded: true, reasons: ['delay: private-sentinel'] },
    channels: { telegram: { lastError: 'unknown account private-sentinel', connected: true, accounts: [{ accountId: 'garden', connected: false, private: 'private-sentinel' }] } } };
  const mark = provider.execLog.length;
  const shell = stubCapabilityProbe(provider, async (_ref, script, opts) => {
    expect(opts).toEqual({ secret: true, imageShell: true, timeoutMs: 40000 });
    const out = capabilityContainer(script, { 'health --json --timeout 8000': raw });
    expect(out.calls).toEqual(['health --json --timeout 8000', 'gateway call config.get --params {} --json']);
    expect(out.stdout).not.toContain('private-sentinel');
    expect(Object.keys(JSON.parse(out.stdout)).sort()).toEqual(['connected.telegram', 'health', 'plugin.active-memory', 'plugin.llama-cpp',
      'plugin.memory-core', 'plugin.telegram', 'tool.gog']);
    return { code: 0, stdout: out.stdout, stderr: '' };
  });
  const identity = ['guest-' + 'b'.repeat(24), 'hatchabot.invalid'].join('@');
  const finding = { checkId: 'fixture/' + identity, severity: 'warning', message: 'Check the connection' };
  answerCommand(provider, 'doctor --lint --json --non-interactive', JSON.stringify({ findings: [finding] }));
  const res = await f.inject({ url: '/v1/agents/a1/health?doctor=1', headers: as });
  expect(res.json().doctor.findings).toEqual([{ ...finding, checkId: 'fixture/<redacted>' }]);
  expect(res.json()).toMatchObject({ reachable: true, status: 'degraded', telegram: { connected: true, lastError: 'Telegram reported an error' },
    pluginErrors: ['active-memory', 'Plugin error', 'telegram'], eventLoop: { reasons: ['Event loop warning'] },
    capabilityAlerts: expect.arrayContaining(["Automatic memory recall isn't loaded", "Telegram isn't connected"]) });
  expect(shell).toHaveBeenCalledOnce();
  expect(provider.execLog.slice(mark).map(argv => argv[0])).toEqual(['doctor']);
  expect(store.agentHold('a1', 'capability-alerts')).toContain("Telegram isn't connected");
  await f.close();
});

it.each(['rename', 'storage error'])('Check all keeps the same runtime health and doctor lint after a %s', async change => {
  const { f, store, provider } = await world();
  const mark = provider.execLog.length;
  stubCapabilityProbe(provider, async () => {
    if (change === 'rename') store.setAgentName('a1', 'Garden');
    else vi.spyOn(store, 'recordEvent').mockImplementationOnce(() => { throw new Error('fixture write failure'); });
    return { code: 0, stderr: '', stdout: JSON.stringify({ health: { reachable: true, status: 'healthy' }, memory: false }) };
  });
  const response = await f.inject({ url: '/v1/agents/a1/health?doctor=1', headers: as });
  expect(response.json()).toMatchObject({ reachable: true, status: 'healthy' });
  expect(provider.execLog.slice(mark).map(argv => argv[0])).toEqual(['doctor']);
  expect(store.agentHold('a1', 'capability-alerts')).toBeUndefined();
  expect(store.listEvents(['a1']).filter(e => e.event.startsWith('capability.'))).toEqual([]);
  await f.close();
});

it('discards health read from a runtime replaced while Check all was waiting', async () => {
  const { f, store, provider } = await world();
  const mark = provider.execLog.length;
  stubCapabilityProbe(provider, async () => {
    store.setAgentRuntimeRef('a1', 'fixture-replacement');
    return { code: 0, stderr: '', stdout: JSON.stringify({ health: { reachable: true, status: 'healthy' }, memory: false }) };
  });
  const response = await f.inject({ url: '/v1/agents/a1/health?doctor=1', headers: as });
  expect(response.json()).toMatchObject({ reachable: false, status: 'unreachable' });
  expect(provider.execLog.slice(mark)).toEqual([]);
  expect(store.agentHold('a1', 'capability-alerts')).toBeUndefined();
  await f.close();
});

it('scopes capability findings on the roster, timeline and activity feed to their owner', async () => {
  const { f, store } = await world();
  const piece = "The garden-notes command isn't available";
  store.setAgentHold('a1', 'capability-alerts', JSON.stringify({ 'tool.garden-notes': piece }));
  store.recordEvent('a1', 'capability.missing', { piece });
  store.insertMembership({ id: 'seat', agentId: 'a1', userId: 'member', role: 'user', status: 'active', webChat: true });
  for (const who of [OWNER, 'member', 'unrelated']) {
    const get = (url: string) => f.inject({ url, headers: { 'x-hatchabot-owner': who } });
    const roster = await get('/v1/agents');
    expect(roster.statusCode).toBe(200);
    expect(roster.json().map((a: { id: string }) => a.id)).toEqual(who === 'unrelated' ? [] : ['a1']);
    expect(roster.body.includes(piece)).toBe(who === OWNER);
    const timeline = await get('/v1/agents/a1/events');
    expect(timeline.statusCode).toBe(who === OWNER ? 200 : 404);
    expect(timeline.body.includes(piece)).toBe(who === OWNER);
    const events = await get('/v1/events?agentId=a1');
    expect(events.statusCode).toBe(200);
    expect(events.body.includes('capability.missing')).toBe(who !== 'unrelated');
    expect(events.body.includes(piece)).toBe(who === OWNER);
  }
  await f.close();
});

it('accepts a capability preview only from the owner and preserves saved alert state', async () => {
  const { f, store, provider } = await world();
  store.insertMembership({ id: 'seat', agentId: 'a1', userId: 'member', role: 'user', status: 'active', webChat: true });
  const label = "Memory search isn't using the built-in engine";
  const hold = JSON.stringify({ memory: label });
  store.setAgentHold('a1', 'capability-alerts', hold);
  store.setAgentAttentionAck('a1', 'capability:' + label);
  store.recordEvent('a1', 'capability.missing', { piece: label });
  const ack = store.getAgent('a1')!.attentionAck;
  const timeline = store.listEvents(['a1']);
  const probe = stubCapabilityProbe(provider, async () => ({ code: 0, stderr: '', stdout: JSON.stringify({ memory: true }) }));
  const preview = (who: string) => f.inject({ url: '/v1/agents/a1/health?capabilities=1', headers: { 'x-hatchabot-owner': who } });
  for (const who of ['member', 'unrelated']) {
    expect.soft((await preview(who)).statusCode).toBe(404);
    expect.soft(probe).not.toHaveBeenCalled();
  }
  const response = await preview(OWNER);
  expect(response.statusCode).toBe(200);
  expect(response.json().checks.memory).toBe(true);
  expect(probe).toHaveBeenCalledOnce();
  expect.soft(store.agentHold('a1', 'capability-alerts')).toBe(hold);
  expect.soft(store.getAgent('a1')!.attentionAck).toEqual(ack);
  expect.soft(store.listEvents(['a1'])).toEqual(timeline);
  await f.close();
});

it('the promotion read uses owner settings for a keyless agent with a peer and skips an ambiguous candidate', async () => {
  const { f, store, provider } = await world();
  const agent = store.getAgent('a1')!;
  store.insertMembership({ id: 'owner', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active' });
  store.insertAgent({ ...agent, id: 'peer', slug: 'peer', state: 'STOPPED' });
  store.setAgentPeers('a1', ['peer']);
  store.recordAppliedSearchKey('a1', 'none');
  const cli = stubCapabilityProbe(provider, async (_ref, script) => {
    const { stdout } = capabilityContainer(script, {
      'gateway call config.get --params {} --json': { valid: true, config: {
        agents: { entries: { kitchen: {} } }, memory: { search: { provider: 'local' } }, tools: { web: { search: { provider: 'duckduckgo' } } },
      } },
      'health --json --timeout 8000': { plugins: { loaded: ['active-memory', 'llama-cpp', 'memory-core'], errors: [] } },
      'plugins list --json': [{ id: 'duckduckgo' }],
    }, { HOME: '/fixture-home' }, '2026.9.8');
    return { code: 0, stderr: '', stdout };
  });
  const get = async (path: string) => {
    const res = await f.inject({ url: path, headers: as });
    return { status: res.statusCode, json: res.json() };
  };
  const preview = await get('/v1/agents/a1/health?capabilities=1');
  expect(preview.json).toMatchObject({ search: 'duckduckgo', checks: { search: null, searchInstalled: true, 'tool.call-agent': false } });
  const paths: string[] = [];
  const checks = await liveCapabilityChecks(async (path: string) => {
    paths.push(path);
    if (path === '/v1/agents') return { status: 200, json: [
      { ...agent, id: 'shared', role: 'user' }, { ...agent, id: 'ambiguous', role: 'owner', botUsername: 'garden' },
      { ...agent, role: 'owner' },
    ] };
    if (path.includes('/ambiguous/')) return { status: 200, json: { search: null, checks: { search: null, memory: true, inventory: true } } };
    return get(path);
  });
  expect(paths).toEqual(['/v1/agents', '/v1/agents/ambiguous/health?capabilities=1', '/v1/agents/a1/health?capabilities=1']);
  expect(checks).toContainEqual(['added command on PATH', false, 'missing']);
  expect(cli).toHaveBeenCalledTimes(2);
  expect(store.listEvents(['a1']).filter(e => e.event.startsWith('capability.'))).toEqual([]);
  store.setAgentPeers('a1', []);
  store.setAgentCuratedSkills('a1', []);
  const healthy = await liveCapabilityChecks(get, 'a1');
  expect(healthy).toContainEqual(['Search activation is unreported by this OpenClaw', true, 'unknown']);
  expect(healthy.every(([, ok]: [string, boolean]) => ok)).toBe(true);
  await f.close();
});
