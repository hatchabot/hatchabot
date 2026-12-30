import { copyCoreLiveHelpers } from './helpers/runtimePinsFixture.js';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RELIED_PLUGINS } from '../src/openclaw/configWriter.js';
// @ts-expect-error a plain script module, no types
import { corePageChecks, coreSearchChecks, expectedSearchProvider, judgePlugins, judgeSearch, parseToolLine } from '../scripts/core-live-helpers.mjs';

// @ts-expect-error a plain script module, no types
import { resultOf } from '../scripts/live.mjs';
import { pathEntry } from './helpers/scriptEnv.js';

const SCRIPT = join(__dirname, '..', 'scripts', 'gateway-tool.cjs');
const HELPERS = join(__dirname, '..', 'scripts', 'core-live-helpers.mjs');
// Made up: not shaped like any real credential.
const SECRET = 'stand-in-gateway-word';

/** What `openclaw plugins list --json` says of a healthy agent built with a Brave key (the fields the check reads). */
const healthy = () => ({
  plugins: [
    ...['memory-core', 'active-memory', 'anthropic', 'browser', 'ollama', 'talk-voice'].map((id) => ({ id, origin: 'bundled', enabled: true, status: 'loaded' })),
    ...['telegram', 'code-mode-quickjs'].map((id) => ({ id, origin: 'bundled', enabled: false, status: 'disabled' })),
    { id: 'duckduckgo', origin: 'config', enabled: true, status: 'loaded' },
    { id: 'brave', origin: 'npm', enabled: true, status: 'loaded' },
  ],
});
const IMAGE = { engine: 'none', baked: ['slack', 'discord', 'duckduckgo', 'brave'] };

it('checks live-test room against the signed-in account’s limit, including the machine owner’s exemption', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-live-room-'));
  vi.stubEnv('HOME', home);
  let status = 200;
  let version = '2.210.0';
  let limits: Record<string, unknown> = { liveAgents: 7, agentCap: 10, remainingAgents: 3 };
  vi.stubGlobal('fetch', async (url: string) => {
    if (new URL(url).pathname === '/v1/diagnostics') return Response.json({ version });
    expect(new URL(url).pathname).toBe('/v1/security/posture');
    return Response.json({ report: { limits } }, { status });
  });
  try {
    // @ts-expect-error a plain script module, no types
    const { requireRoom } = await import('../scripts/live-lib.mjs');
    await expect(requireRoom(3)).resolves.toBeUndefined();
    await expect(requireRoom(4)).rejects.toThrow('Free at least 1');
    limits = { agentCap: 10, liveAgents: 3, remainingAgents: 0 }; // tighter member limit
    await expect(requireRoom(1)).rejects.toThrow('Current limits allow 0');
    limits = { liveAgents: 1, agentCap: 0, remainingAgents: 0 }; // owner, server full
    await expect(requireRoom(1)).rejects.toThrow('Current limits allow 0');
    limits.remainingAgents = null;
    await expect(requireRoom(4)).resolves.toBeUndefined();
    status = 500;
    await expect(requireRoom(3)).rejects.toThrow('HTTP 500');
    status = 200;
    for (limits of [{}, { liveAgents: 7, agentCap: 10 }, { remainingAgents: '0' }, { remainingAgents: -1 }, { remainingAgents: 1.5 }]) {
      await expect(requireRoom(3)).rejects.toThrow('incomplete limits');
    }
    limits = { liveAgents: 7, agentCap: 10 };
    for (version of ['unknown', '2.209.1', '3.0.0']) {
      await expect(requireRoom(3)).rejects.toThrow('incomplete limits');
    }
    version = 'v2.209.0';
    await expect(requireRoom(3)).resolves.toBeUndefined();
    await expect(requireRoom(4)).rejects.toThrow('Free at least 1');
    limits.agentCap = 0;
    await expect(requireRoom(4)).resolves.toBeUndefined();
  } finally {
    vi.unstubAllGlobals(); vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it('imports the candidate search helper in an isolated checkout without a linked source tree', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hb-core-helper-'));
  try {
    mkdirSync(join(root, 'scripts'));
    copyCoreLiveHelpers(root);
    const isolated = await import(pathToFileURL(join(root, 'scripts/core-live-helpers.mjs')).href);
    expect(isolated.judgePlugins(healthy(), RELIED_PLUGINS, { ...IMAGE, braveKey: true })).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

describe('which provider an agent should search with', () => {
  it('follows the active fleet selection and key availability, including fallback with an exhausted key', () => {
    expect(expectedSearchProvider({ active: 'brave', keySet: true })).toBe('brave');
    expect(expectedSearchProvider({ active: 'brave', keySet: false })).toBe('duckduckgo');
    expect(expectedSearchProvider({ active: 'duckduckgo', keySet: true, brave: { status: 'exhausted' } })).toBe('duckduckgo');
    expect(() => expectedSearchProvider({})).toThrow(/fleet search/);
  });
});

describe('what a search through the running gateway shows', () => {
  const answer = (data: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ status: 200, ok: true, text: '', data, ...more });

  it('passes when the expected provider answered with results', () => {
    expect(judgeSearch(answer({ provider: 'brave', count: 3 }), 'brave')).toEqual({ verdict: 'pass', detail: 'brave answered with 3 results' });
    expect(judgeSearch(answer({ provider: 'Brave', results: [{}] }), 'brave').verdict).toBe('pass');
  });

  it('fails when another provider was used, even one that answered: the plugin is not loaded (HB-1597)', () => {
    const refused = judgeSearch(answer({ provider: 'gemini', error: { code: 402, message: 'payment required' } }, { isError: true }), 'brave');
    expect(refused.verdict).toBe('fail');
    expect(refused.detail).toContain('it searched with gemini, not brave');
    expect(refused.detail).toContain('402 payment required');
    expect(judgeSearch(answer({ provider: 'duckduckgo', count: 5 }), 'brave').verdict).toBe('fail');
  });

  it('fails when the keyed provider refuses or finds nothing, and only warns for the keyless one', () => {
    expect(judgeSearch(answer({ provider: 'brave', error: 'quota exceeded' }), 'brave')).toEqual({ verdict: 'fail', detail: 'brave refused the search: quota exceeded' });
    expect(judgeSearch(answer({ provider: 'brave', count: 0 }), 'brave').verdict).toBe('fail');
    expect(judgeSearch(answer({ provider: 'duckduckgo', error: 'challenge page' }), 'duckduckgo').verdict).toBe('warn');
    expect(judgeSearch(answer({ provider: 'duckduckgo', count: 0 }), 'duckduckgo').verdict).toBe('warn');
    // A failure that names no provider is the expected one's, as far as anyone can tell.
    expect(judgeSearch(answer({}, { isError: true, text: 'fetch failed' }), 'duckduckgo')).toEqual({ verdict: 'warn', detail: 'duckduckgo refused the search: fetch failed' });
  });

  it('fails when the gateway has no search to run, or nothing came back', () => {
    expect(judgeSearch({ status: 404, ok: false, error: 'not_found Tool not available: web_search', text: '' }, 'brave').detail)
      .toBe('the gateway did not run web_search (HTTP 404: not_found Tool not available: web_search)');
    expect(judgeSearch(undefined, 'brave').verdict).toBe('fail');
    expect(judgeSearch(answer({ count: 2 }), 'brave').verdict).toBe('fail');
  });

  it('reads the last line the in-container script printed, past anything docker said first', () => {
    expect(parseToolLine('a warning\n{"status":200,"ok":true,"text":""}\n')).toEqual({ status: 200, ok: true, text: '' });
    expect(parseToolLine('gateway did not answer (ECONNREFUSED)')).toBeUndefined();
    expect(parseToolLine('{"not":"it"}')).toBeUndefined();
  });
});

describe('the core-features live web checks (HB-1864)', () => {
  const page = (text: string) => ({ status: 200, ok: true, text });
  const verdict = (checks: Array<[string, boolean, string]>) => checks.every(([, ok]) => ok);

  it('skips a provider refusal, including a keyed quota refusal, and fails a broken or misrouted search', async () => {
    const refused = (provider: string, error: unknown) => ({ ...page(''), isError: true, data: { provider, error } });
    for (const details of [
      refused('duckduckgo', { code: 'provider_error', status: 202 }),
      { ...refused('duckduckgo', 'provider_error'), text: 'DuckDuckGo returned its challenge page' },
      { ...refused('duckduckgo', 'provider_error'), text: 'DuckDuckGo returned HTTP 202' },
    ]) expect(await coreSearchChecks(details, 'duckduckgo')).toEqual({ skipped: 'duckduckgo refused the search: automated-traffic refusal' });
    expect((await coreSearchChecks(refused('brave', { status: 402, message: 'payment required' }), 'brave')).skipped).toMatch(/brave.*quota/);
    expect((await coreSearchChecks(refused('brave', { code: 429 }), 'brave')).skipped).toMatch(/brave.*rate limit/);
    for (const [out, expected] of [
      [refused('duckduckgo', 'provider_error'), 'duckduckgo'],
      [refused('brave', 'provider_error'), 'brave'],
      [refused('brave', 'plugin failed to read its rate limit setting'), 'brave'],
      [{ ...refused('duckduckgo', 'provider_error'), status: 202 }, 'duckduckgo'],
      [{ ...refused('brave', 'rate limit exceeded'), status: 403 }, 'brave'],
      [refused('brave', { status: 403, message: 'invalid API key' }), 'brave'],
      [refused('brave', { code: 401, message: 'rate limit exceeded' }), 'brave'],
      [{ ...refused('brave', 'rate limit exceeded'), text: 'invalid API key' }, 'brave'],
      [refused('', 'rate limit exceeded'), 'brave'],
      [refused('brave', { code: 429 }), 'duckduckgo'],
    ]) expect(verdict(await coreSearchChecks(out, expected)), JSON.stringify(out)).toBe(false);
    expect(verdict(await coreSearchChecks(refused('duckduckgo', 'provider_error'), 'brave'))).toBe(false);
    expect(verdict(await coreSearchChecks({ ok: false, status: 500, error: 'tool_error' }, 'duckduckgo'))).toBe(false);
    expect(verdict(await coreSearchChecks(refused('brave', 'missing API key'), 'brave'))).toBe(false);
    expect(verdict(await coreSearchChecks(refused('duckduckgo', 'plugin failed on line 429'), 'duckduckgo'))).toBe(false);
    expect(verdict(await coreSearchChecks({ ...page(''), data: { provider: 'duckduckgo', count: 0 } }, 'duckduckgo'))).toBe(false);
    expect(verdict(await coreSearchChecks({ ...page(''), data: { provider: 'brave', count: 1 } }, 'brave'))).toBe(true);
  });

  it("asks DuckDuckGo from the agent when OpenClaw's words hide why it failed, and skips only a refusal (HB-2254)", async () => {
    // What OpenClaw 2026.9.8's gateway gives for a DuckDuckGo that threw, whatever it threw.
    const hidden = (provider = 'duckduckgo', message = "provider_error: Search failed. Check this search provider's configuration and connection, or choose another provider.") =>
      ({ ...page(''), isError: true, data: { kind: 'error', provider, error: 'provider_error', message } });
    const away = vi.fn(async () => true);
    expect(await coreSearchChecks(hidden(), 'duckduckgo', away)).toEqual({ skipped: 'duckduckgo refused the search: automated-traffic refusal (HTTP 202 to the agent, asked beside it)' });
    expect(away).toHaveBeenCalledTimes(1);
    // DuckDuckGo answers the agent: what failed is the agent's search.
    expect(verdict(await coreSearchChecks(hidden(), 'duckduckgo', async () => false))).toBe(false);
    // Another provider, another failure, an answer with nothing in it: DuckDuckGo is not asked, and says nothing of them.
    away.mockClear();
    for (const [out, expected] of [
      [hidden('brave'), 'brave'], [hidden('duckduckgo'), 'brave'], [hidden('duckduckgo', 'plugin failed to load'), 'duckduckgo'],
      [{ ok: false, status: 500, error: 'tool_error' }, 'duckduckgo'], [undefined, 'duckduckgo'], [{ ...page(''), data: { provider: 'duckduckgo', count: 0 } }, 'duckduckgo'],
    ] as const) expect(verdict(await coreSearchChecks(out, expected, away)), JSON.stringify(out)).toBe(false);
    expect(away).not.toHaveBeenCalled();
  });

  it('counts returned results and requires a positive integer when only count is supplied', async () => {
    const passed = async (data: Record<string, unknown>) => verdict(await coreSearchChecks({ ...page(''), data: { provider: 'brave', ...data } }, 'brave'));
    expect(await passed({ count: 3, results: [] })).toBe(false);
    expect(await passed({ count: 0, results: [{}] })).toBe(true);
    for (const count of [0, -1, 0.5, '3', null]) expect(await passed({ count })).toBe(false);
    expect(await passed({ count: 1 })).toBe(true);
  });

  it('requires a successful fetch of the expected RFC and rejects another page or a failed tool', () => {
    const rfc = page('RFC 2606 — Reserved Top Level DNS Names');
    expect(verdict(corePageChecks(rfc))).toBe(true);
    expect(verdict(corePageChecks(page('Please sign in to the network')))).toBe(false);
    expect(verdict(corePageChecks({ ...rfc, isError: true }))).toBe(false);
    expect(verdict(corePageChecks({ ...rfc, ok: false, status: 500, error: 'tool_error' }))).toBe(false);
  });

  it('records a skip for C1 alone and still gates the release on the remaining checks', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hb-core-report-'));
    vi.stubEnv('HOME', home); // live-lib reads settings on import
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // @ts-expect-error a plain script module, no types
      const { scenario, summary, results } = await import('../scripts/live-lib.mjs');
      // @ts-expect-error a plain script module, no types
      const { coreWebScenarios } = await import('../scripts/core-scenarios.mjs');
      const agent = { id: 'fixture-agent' };
      const gateway = vi.fn().mockResolvedValueOnce({ ...page('DuckDuckGo challenge page'), data: { provider: 'duckduckgo', error: 'provider_error' } })
        .mockResolvedValueOnce(page('Reserved Top Level DNS Names'));
      await coreWebScenarios(agent, 'duckduckgo', async () => 'duckduckgo', async () => ({ configured: 'duckduckgo', braveKey: true }), gateway);
      expect(gateway.mock.calls).toEqual([
        [agent, 'web_search', { query: 'weather forecast', count: 3 }],
        [agent, 'web_fetch', { url: 'https://www.rfc-editor.org/rfc/rfc2606.txt' }],
      ]);
      log.mockClear();
      expect(summary()).toBe(true);
      const output = log.mock.calls.flat().join('\n');
      expect(output).toMatch(/Skipped +C1 .*duckduckgo refused the search: automated-traffic refusal/);
      expect(output).toMatch(/PASS +C2 it reads a public web page/);
      expect(resultOf(0, output)).toBe('pass');
      await scenario('later failure', () => [['could read the note', false, 'missing note']]);
      expect(summary()).toBe(false);
      results.splice(1); // only the skipped C1 remains
      expect(summary()).toBe(false);
      results.length = 0;
    } finally {
      log.mockRestore(); vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('core-features entry point', () => {
  it('checks fleet access before creation and judges fresh container settings across quota changes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hb-core-entry-'));
    vi.stubEnv('HOME', home);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const api = vi.fn(), inAgent = vi.fn(), gatewayTool = vi.fn();
    const createAgent = vi.fn().mockResolvedValue({ id: 'fixture' });
    // C1 and C2 run their real checks. Later scenarios would spend a model turn or inspect Docker.
    const checks: Record<string, boolean> = {};
    vi.resetModules();
    vi.doMock('../scripts/live-lib.mjs', () => ({
      api, inAgent, gatewayTool, createAgent, requireRoom: async () => {}, log: console.log,
      cleanupAgents: vi.fn(), summary: vi.fn(), workspaceOf: vi.fn(),
      scenario: async (name: string, fn: () => Promise<Array<[string, boolean]>>) => {
        if (/^C[12] /.test(name)) checks[name.slice(0, 2)] = (await fn()).every(([, ok]) => ok);
      },
    }));
    try {
      // @ts-expect-error a plain script module, no types
      const { main } = await import('../scripts/core-scenarios.mjs');
      api.mockResolvedValue({ status: 403, json: {} });
      await expect(main()).rejects.toThrow(/403.*machine-owner/);
      api.mockResolvedValue({ status: 200, json: {} });
      await expect(main()).rejects.toThrow(/fleet search/);
      expect(createAgent).not.toHaveBeenCalled();
      expect(inAgent).not.toHaveBeenCalled();
      const fleet = (active: string, keySet: boolean) => ({ status: 200, json: { active, keySet } });
      for (const row of [
        { active: 'brave', key: true, setting: 'brave', answered: 'brave', pass: false },
        { active: 'brave', key: true, setting: '', answered: 'brave', pass: true },
        { active: 'brave', key: false, setting: '', answered: 'brave', pass: false },
        { active: 'brave', key: true, setting: 'duckduckgo', answered: 'duckduckgo', pass: false },
        { active: 'brave', key: false, fleetKey: false, setting: 'duckduckgo', answered: 'duckduckgo', pass: true },
        { active: 'duckduckgo', key: true, setting: '', answered: 'duckduckgo', pass: false },
        { active: 'duckduckgo', key: true, setting: 'duckduckgo', answered: 'duckduckgo', pass: true, transition: true },
      ]) {
        api.mockReset().mockImplementation(async path => {
          expect(path).toBe('/v1/web-search');
          return fleet(row.active, row.fleetKey ?? true);
        });
        if (row.transition) api.mockResolvedValueOnce(fleet('brave', true));
        inAgent.mockClear().mockImplementation(async (_agent, args) => ({
          code: 0, out: args[0] === 'sh' ? row.key ? 'yes' : 'no' : row.setting,
        }));
        gatewayTool.mockImplementation(async (_agent, tool) => tool === 'web_search'
          ? { status: 200, ok: true, text: '', data: { provider: row.answered, count: 1 } }
          : { status: 200, ok: true, text: 'Reserved Top Level DNS Names' });
        await main(async () => [{ RELIED_PLUGINS: [] }, () => new Map()]);
        expect(checks.C1, JSON.stringify(row)).toBe(row.pass);
        expect(inAgent.mock.calls.some(([, args]) => args[0] === 'node' && args[2].includes('openclaw.json'))).toBe(true);
        if (row.transition) expect(api.mock.calls.length).toBeGreaterThanOrEqual(3);
      }
    } finally {
      vi.doUnmock('../scripts/live-lib.mjs'); vi.resetModules();
      vi.unstubAllEnvs(); log.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

it('a reset must create a new dated excerpt with the previous turn in its summary', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-reset-')); vi.stubEnv('HOME', home);
  try {
    // @ts-expect-error plain mjs scenario
    const { resetCheckpoint } = await import('../scripts/core-scenarios.mjs');
    let calls = 1, llmSlug = false;
    const usage = () => ({ status: 200, json: { calls, totalTokens: 12 } });
    const phrase = 'This is the cedar ledger fixture.';
    const args = ['openclaw', 'agent', '--agent', 'fixture', '--session-id', 'core-fixture'];
    const valid = '# Session: 2026-09-08 12:30:00 UTC\n\n- **Session Key**: agent:fixture:main\n- **Session ID**: outgoing-id\n- **Source**: cli\n\n## Conversation Summary\n\n' + phrase;
    let version = '2026.9.6', resets = 0;
    const run = (_agent: object, argv: string[]) => {
      if (argv[1] === '--version') return { code: 0, out: 'OpenClaw ' + version };
      if (argv[1] === 'config') return { code: 0, out: JSON.stringify({ entries: { 'session-memory': { llmSlug } } }) };
      if (argv[0] === 'openclaw') {
        expect(argv.slice(0, args.length)).toEqual(args);
        expect(argv.slice(args.length, args.length + 2)).toEqual(['--message', '/reset']);
        resets++;
        writeFileSync(join(home, '2026-09-08-1230-2.md'), valid.replace('## Conversation Summary', '## Other'));
        writeFileSync(join(home, '2026-09-08-1230-4.md'), valid.replace(phrase, 'another turn'));
        writeFileSync(join(home, '2026-09-08-1230-5.md'), valid.replace('outgoing-id', 'wrong-id'));
        writeFileSync(join(home, 'undated.md'), valid);
        return { code: 0, out: '' };
      }
      expect(argv[3]).toBe('/home/node/.openclaw/agents/fixture/agent/memory');
      const r = spawnSync(process.execPath, [...argv.slice(1, 3), home, ...argv.slice(4)], {
        env: { HOME: home, PATH: pathEntry(home) }, encoding: 'utf8',
      });
      if (r.error) throw r.error;
      return { code: r.status, out: r.stdout };
    };
    writeFileSync(join(home, '2026-09-08-1230.md'), valid);
    const agent = { slug: 'fixture' };
    expect((await resetCheckpoint(agent, args, phrase, run, undefined, usage)).skipped).toContain('2026.9.6');
    expect(resets).toBe(0);
    version = '2026.9.7';
    llmSlug = true;
    await expect(resetCheckpoint(agent, args, phrase, run, undefined, usage, 'outgoing-id')).rejects.toThrow(/model-generated/);
    expect(resets).toBe(0);
    llmSlug = false;
    const appeared = vi.fn(() => writeFileSync(join(home, '2026-09-08-1230-3.md'), valid));
    const checks = await resetCheckpoint(agent, args, phrase, run, appeared, usage, 'outgoing-id');
    expect(appeared).toHaveBeenCalledOnce();
    expect(resets).toBe(1);
    expect(checks).toEqual([['reset saved this turn in memory/2026-09-08-1230-3.md', true], ['reset added no model usage', true]]);
    const extraCall = () => { calls++; writeFileSync(join(home, '2026-09-08-1230-6.md'), valid); };
    expect((await resetCheckpoint(agent, args, phrase, run, extraCall, usage, 'outgoing-id')).at(-1)).toEqual(['reset added no model usage', false]);
  } finally { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
});

describe('the plugins Hatchabot relies on, against an agent', () => {
  it('finds nothing wrong with a healthy agent', () => {
    expect(judgePlugins(healthy(), RELIED_PLUGINS, { ...IMAGE, braveKey: true })).toEqual([]);
  });

  it('names a plugin a new OpenClaw no longer bundles, though this agent does not use it', () => {
    const listed = healthy();
    listed.plugins = listed.plugins.filter((p) => p.id !== 'telegram');
    const wrong = judgePlugins(listed, RELIED_PLUGINS, { ...IMAGE, braveKey: true });
    expect(wrong).toEqual(['telegram (Telegram) is no longer part of this OpenClaw: Hatchabot configures it and installs nothing']);
  });

  it('names Brave missing on an agent built with a key, and lets it be on one without (HB-1597)', () => {
    const listed = healthy();
    listed.plugins = listed.plugins.filter((p) => p.id !== 'brave');
    expect(judgePlugins(listed, RELIED_PLUGINS, { ...IMAGE, braveKey: true })).toEqual(['brave (web search with a Brave key) is not installed on the agent']);
    expect(judgePlugins(listed, RELIED_PLUGINS, { ...IMAGE, braveKey: false })).toEqual([]);
  });

  it('names one every agent needs that is there but not working', () => {
    const listed = healthy();
    Object.assign(listed.plugins.find((p) => p.id === 'active-memory')!, { enabled: false, status: 'disabled' });
    Object.assign(listed.plugins.find((p) => p.id === 'duckduckgo')!, { status: 'error', error: 'install incomplete' });
    const wrong = judgePlugins(listed, RELIED_PLUGINS, { ...IMAGE, braveKey: true });
    expect(wrong).toHaveLength(2);
    expect(wrong[0]).toContain('duckduckgo (web search without a key) is there but not working on the agent: enabled true, status error, install incomplete');
    expect(wrong[1]).toContain('active-memory');
  });

  it("holds the image's own memory engine only to an image that has one, and a chat plugin only to an image that bakes it", () => {
    // Installed only where an agent uses the image's engine: not listed until then, and not held against it.
    expect(judgePlugins(healthy(), RELIED_PLUGINS, { ...IMAGE, engine: 'baked', braveKey: true })).toEqual([]);
    expect(judgePlugins(healthy(), RELIED_PLUGINS, { engine: 'none', baked: ['duckduckgo', 'brave'], braveKey: true })).toEqual([]);
    // An image that bakes none (an OpenClaw from before 2026.8 bundles DuckDuckGo): what the agent needs must still be on it.
    expect(judgePlugins(healthy(), RELIED_PLUGINS, { engine: 'none', baked: [], braveKey: false })).toEqual([]);
    const none = healthy();
    none.plugins = none.plugins.filter((p) => p.id !== 'duckduckgo');
    expect(judgePlugins(none, RELIED_PLUGINS, { engine: 'none', baked: [], braveKey: false })).toEqual(['duckduckgo (web search without a key) is not installed on the agent']);
  });

  it('answers a shell in one line: pass or fail, a tab, the sentence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-core-live-'));
    try {
      const relied = join(dir, 'relied.json');
      writeFileSync(relied, JSON.stringify(RELIED_PLUGINS));
      const run = (args: string[], input: string) => spawnSync(process.execPath, [HELPERS, ...args], { input, encoding: 'utf8', env: { PATH: '', HOME: dir } });
      expect(run(['plugins', relied, '--brave-key', '--engine', 'none', '--baked', 'slack,discord,duckduckgo,brave'], `a line before\n${JSON.stringify(healthy())}`).stdout)
        .toBe(`pass\t${RELIED_PLUGINS.length} relied-on plugins checked\n`);
      expect(run(['plugins', relied, '--engine', 'none', '--baked', 'duckduckgo'], 'no json here').stdout).toBe('fail\topenclaw plugins list --json gave nothing to read\n');
      expect(run(['search', 'brave'], '{"status":200,"ok":true,"text":"","data":{"provider":"brave","count":1}}\n').stdout).toBe('pass\tbrave answered with 1 result\n');
      expect(run(['search', 'brave'], 'gateway did not answer (ECONNREFUSED)').stdout).toBe('fail\tthe gateway could not be asked (no answer to read)\n');
      expect(run(['nonsense'], '').status).toBe(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the list of relied-on plugins', () => {
  const source = readFileSync(join(__dirname, '..', 'src', 'openclaw', 'configWriter.ts'), 'utf8');
  const ids = new Set(RELIED_PLUGINS.map((p) => p.id));

  it('names every plugin the config writer enables or configures by id', () => {
    const written = new Set<string>();
    for (const m of source.matchAll(/\benable\('([a-z][a-z0-9-]*)'\)/g)) written.add(m[1]!);
    for (const m of source.matchAll(/'plugins\.entries\.([a-z][a-z0-9-]*)/g)) written.add(m[1]!);
    for (const m of source.matchAll(/baked\.has\('([a-z][a-z0-9-]*)'\)/g)) written.add(m[1]!);
    expect(written.size).toBeGreaterThanOrEqual(5);
    expect([...written].filter((id) => !ids.has(id))).toEqual([]);
  });

  it('names the plugin behind each part of the config the writer sets', () => {
    // A config key the writer sets → the bundled plugin that makes it mean anything.
    const behind: [RegExp, string][] = [
      [/'channels\.telegram\./, 'telegram'],
      [/'models\.providers\.ollama'/, 'ollama'],
      [/'browser\.enabled'/, 'browser'],
      [/talk:/, 'talk-voice'],
      [/memoryKeyPrefix\(/, 'memory-core'],
      [/provider: 'anthropic'/, 'anthropic'],
    ];
    for (const [key, id] of behind) {
      expect(key.test(source), `the config writer no longer writes ${key}: drop it here and from RELIED_PLUGINS if nothing else needs ${id}`).toBe(true);
      expect(ids.has(id), `${id} is not in RELIED_PLUGINS`).toBe(true);
    }
    expect(new Set(ids).size).toBe(RELIED_PLUGINS.length);
  });
});

describe("the tool call on an agent's running gateway (scripts/gateway-tool.cjs)", () => {
  /** The script against a stand-in gateway on loopback: a temp HOME with a made-up secret, nothing of the machine's. */
  async function run(argv: string[], reply: ((body: Record<string, unknown>) => { status: number; body: unknown }) | null) {
    const home = mkdtempSync(join(tmpdir(), 'hb-gateway-tool-'));
    const seen: { auth?: string; body?: Record<string, unknown>; url?: string } = {};
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => { raw += d; }).on('end', () => {
        seen.auth = String(req.headers.authorization ?? ''); seen.url = req.url ?? '';
        seen.body = JSON.parse(raw) as Record<string, unknown>;
        const r = reply!(seen.body);
        res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    if (!reply) await new Promise<void>((r) => server.close(() => r()));
    try {
      mkdirSync(join(home, '.openclaw'));
      writeFileSync(join(home, '.openclaw', 'openclaw.json'), JSON.stringify({ gateway: { port, auth: { mode: 'token', token: SECRET } } }));
      const child = spawn(process.execPath, ['--no-warnings', '-', ...argv], { env: { HOME: home, PATH: '' } });
      child.stdin.end(readFileSync(SCRIPT));
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
      const code = await new Promise<number | null>((r) => child.on('close', r));
      return { code, stdout, stderr, seen };
    } finally {
      if (reply) await new Promise<void>((r) => server.close(() => r()));
      rmSync(home, { recursive: true, force: true });
    }
  }

  it('asks the gateway as this agent, with its own secret, and prints what the tool said without the secret', async () => {
    const r = await run(['web_search', '{"query":"weather forecast","count":3}', 'meal-planner'],
      () => ({ status: 200, body: { ok: true, result: { content: [{ type: 'text', text: JSON.stringify({ provider: 'brave', count: 3, results: [{}, {}, {}] }) }] } } }));
    expect(r.code).toBe(0);
    expect(r.seen.url).toBe('/tools/invoke');
    expect(r.seen.auth).toBe(`Bearer ${SECRET}`);
    expect(r.seen.body).toEqual({ tool: 'web_search', args: { query: 'weather forecast', count: 3 }, agentId: 'meal-planner', sessionKey: 'agent:meal-planner:main' });
    const out = parseToolLine(r.stdout);
    expect(out).toMatchObject({ status: 200, ok: true, data: { provider: 'brave', count: 3 } });
    expect(`${r.stdout}${r.stderr}`).not.toContain(SECRET);
    expect(judgeSearch(out, 'brave').verdict).toBe('pass');
  });

  it("gives a provider's refusal inside a successful call as the tool's failure, and plain text as text", async () => {
    const refused = await run(['web_search', '{"query":"x"}', 'meal-planner'],
      () => ({ status: 200, body: { ok: true, result: { isError: true, details: { provider: 'gemini', error: { code: 402, message: 'payment required' } } } } }));
    expect(parseToolLine(refused.stdout)).toMatchObject({ ok: true, isError: true, data: { provider: 'gemini' } });
    const page = await run(['web_fetch', '{"url":"https://example.com/"}', 'meal-planner'],
      () => ({ status: 200, body: { ok: true, result: { content: [{ type: 'text', text: 'Example Domain\nThis domain is for use in examples.' }] } } }));
    expect(parseToolLine(page.stdout)).toEqual({ status: 200, ok: true, text: 'Example Domain\nThis domain is for use in examples.' });
  });

  it('says why the gateway did not run the tool', async () => {
    const r = await run(['memory_search', '{"query":"x"}', 'meal-planner'], () => ({ status: 404, body: { ok: false, error: { type: 'not_found', message: 'Tool not available: memory_search' } } }));
    expect(parseToolLine(r.stdout)).toEqual({ status: 404, ok: false, text: '', error: 'not_found Tool not available: memory_search' });
  });

  it('exits 22 when no gateway is listening, and 2 on a request it will not send', async () => {
    const down = await run(['web_search', '{}', 'meal-planner'], null);
    expect(down.code).toBe(22);
    expect(down.stderr).toContain('gateway did not answer');
    expect(down.stdout).toBe('');
    expect((await run(['web search; rm', '{}', 'meal-planner'], null)).code).toBe(2);
    expect((await run(['web_search', '[1]', 'meal-planner'], null)).code).toBe(2);
    expect((await run(['web_search', '{}', '../etc'], null)).code).toBe(2);
  });
});

it('requires the Google account in the installed section and the subject in a successful final reply', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-mail-evidence-'));
  vi.stubEnv('HOME', home);
  try {
    // @ts-expect-error plain JS scenario
    const { googleEvidence } = await import('../scripts/google-scenarios.mjs');
    const section = 'Mail account: pat@example.org';
    const check = (input: string, installed: string, code: number, reply: string) => googleEvidence(input, { code: 0, out: installed },
      { code, out: JSON.stringify({ status: 'ok', result: { meta: { codeModeEngaged: true, toolResult: 'Pumpkin soup recipe' }, payloads: [{text: reply}] } }) })
      .map(([, ok]: [string, boolean]) => ok);
    expect(check(section, section, 0, 'Pumpkin soup recipe')).toEqual([true, true, true]);
    expect(check('', section, 0, 'No mail')).toEqual([false, true, false]);
    expect(check(section, 'Other notes', 1, 'Pumpkin soup recipe')).toEqual([false, false, false]);
  } finally { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
});
