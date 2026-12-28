import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { pathEntry, fixtureBin, fixtureToolPath, readerHome, readerOptions, scriptEnv, shellWord, systemTool } from './helpers/scriptEnv.js';
import { runInNewContext } from 'node:vm';
import {
  batchConfigCommands,
  buildConfigCommands,
  describeConfigCommands,
  hasModelPolicy,
  seedInvocation,
  switchableModelCommands,
} from '../src/openclaw/configWriter.js';

const argFor = (cmds: ReturnType<typeof buildConfigCommands>, path: string): string | undefined =>
  cmds.find((c) => c.argv[0] === 'config' && c.argv[2] === path)?.argv[3];

describe('batchConfigCommands', () => {
  it('collapses consecutive plain sets into one invocation, preserving order', () => {
    const raw = buildConfigCommands({
      agentId: 'a1', model: 'm', authMode: 'api-key', provider: 'ollama', gatewayToken: 'x',
      telegram: { accountId: 'b', botToken: 't', dmPolicy: 'pairing', allowFrom: ['1'] },
    });
    const batched = batchConfigCommands(raw);
    expect(batched.length).toBeLessThan(raw.length);

    const batch = batched.find((c) => c.argv.includes('--batch-json'))!;
    const ops = JSON.parse(batch.argv[batch.argv.indexOf('--batch-json') + 1]!);
    const rawSets = raw.filter((c) => !c.rawShell && !c.stdin && c.argv[1] === 'set');
    expect(ops.map((o: any) => o.path)).toEqual(rawSets.map((c) => c.argv[2]));
    // Object values must survive as OBJECTS. Passing the JSON string makes
    // OpenClaw reject it: "expected record, received string".
    const providers = ops.find((o: any) => o.path === 'models.providers.ollama');
    expect(typeof providers.value).toBe('object');
    expect(providers.value.api).toBe('openai-completions');
    // and a plain scalar stays a plain string
    expect(ops.find((o: any) => o.path === 'gateway.mode').value).toBe('local');
    // booleans must become real booleans — 'true' as a string is rejected
    // with "channels.telegram.enabled: must be boolean"
    expect(ops.find((o: any) => o.path === 'channels.telegram.enabled').value).toBe(true);
  });

  it('never merges across a non-set command', () => {
    const batched = batchConfigCommands([
      { argv: ['config', 'set', 'a', '1'] },
      { argv: ['agents', 'add', 'x'] },
      { argv: ['config', 'set', 'b', '2'] },
    ]);
    // agents add must still sit between them: config order is load-bearing
    expect(batched.map((c) => c.argv[0])).toEqual(['config', 'agents', 'config']);
  });

  it.each(['null', '[1]', '{"garden":1}'])('preserves the exact JSON-looking model %s alongside typed settings', model => {
    const digits = '1234567890'.repeat(3);
    const cmds = batchConfigCommands(buildConfigCommands({
      agentId: 'a1', authMode: 'api-key', gatewayToken: digits,
      embed: { token: 'false', model, baseUrl: 'http://example.invalid/v1' },
      telegram: { accountId: 'garden', botToken: 'fixture', dmPolicy: 'pairing', allowFrom: [] },
    }));
    const entries = cmds.filter(c => c.argv[2] === '--batch-json')
      .flatMap(c => JSON.parse(c.argv[3]!) as Array<{ path: string; value: unknown }>);
    expect(Object.fromEntries(entries.map(e => [e.path, e.value]))).toMatchObject({
      'gateway.auth.token': digits,
      'agents.defaults.memorySearch.remote.apiKey': 'false',
      'agents.defaults.memorySearch.model': model,
      'channels.telegram.enabled': true,
      'channels.telegram.mediaMaxMb': 50,
    });
  });

  it('keeps a stdin command (paste-token) separate and marks the batch sensitive', () => {
    const batched = batchConfigCommands([
      { argv: ['config', 'set', 'auth.token', 'secret'], sensitive: true },
      { argv: ['config', 'set', 'gateway.mode', 'local'] },
      { argv: ['models', 'auth', 'paste-token'], stdin: 'tok', sensitive: true },
    ]);
    expect(batched).toHaveLength(2);
    expect(batched[0]!.sensitive).toBe(true);
    expect(batched[1]!.stdin).toBe('tok');
    // the batch payload holds secret VALUES, so the whole payload is masked
    const described = describeConfigCommands(batched).join('\n');
    expect(described).not.toContain('secret');
    expect(described).toContain('--batch-json <redacted>');
  });
});

describe('web search provider', () => {
  it('enables the keyless DuckDuckGo provider for every agent', () => {
    // Stock-but-disabled DDG meant web_search told every agent "search is not
    // available" while answers quietly degraded to model knowledge.
    const cmds = buildConfigCommands({ agentId: 'a1', model: 'm', authMode: 'api-key' });
    expect(cmds.some((c) => c.argv.join(' ') === 'plugins enable duckduckgo')).toBe(true);
  });

  it('points memory search at the keyless local embedding model', () => {
    // The OpenAI default made semantic memory recall silently dead fleet-wide.
    const cmds = buildConfigCommands({ agentId: 'a1', model: 'm', authMode: 'api-key' });
    expect(argFor(cmds, 'agents.defaults.memorySearch.provider')).toBe('local');
  });
});

describe('local embedding provider (image-baked)', () => {
  // provider=local is inert without the `local` provider plugin present. The
  // plugin + model are baked into the image; each agent links the plugin (no
  // volume copy) and points modelPath at the shared model file.
  const cmds = buildConfigCommands({ agentId: 'a1', model: 'm', authMode: 'api-key' });

  it('links the baked plugin instead of copying it onto the volume', () => {
    const link = cmds.find((c) => c.argv[0] === 'plugins' && c.argv[1] === 'install');
    expect(link?.argv).toEqual([
      'plugins', 'install', '--link', '/opt/agentclaw/llama-cpp/llama-cpp-provider',
    ]);
    expect(cmds.some((c) => c.argv.join(' ') === 'plugins enable llama-cpp')).toBe(true);
  });

  it('points modelPath at the shared image model, not the hf: URI', () => {
    // A bare `hf:` default would download 314MB to the volume on first index.
    expect(argFor(cmds, 'agents.defaults.memorySearch.local.modelPath')).toBe(
      '/opt/agentclaw/models/embeddinggemma-300m-qat-Q8_0.gguf',
    );
  });

  it('keeps the plugin verbs out of the batched set run', () => {
    // install/enable are not `config set` — they must not collapse into a batch.
    const batched = batchConfigCommands(cmds);
    const batch = batched.find((c) => c.argv.includes('--batch-json'));
    const paths = batch ? JSON.parse(batch.argv[batch.argv.indexOf('--batch-json') + 1]!).map((o: any) => o.path) : [];
    expect(paths).toContain('agents.defaults.memorySearch.local.modelPath');
    expect(paths).not.toContain('plugins');
    expect(batched.some((c) => c.argv.join(' ') === 'plugins enable llama-cpp')).toBe(true);
  });
});

describe('the model allowlist (HB-0666)', () => {
  const build = (openclawVersion?: string) => buildConfigCommands({
    agentId: 'a1', model: 'claude-sonnet-5', models: ['claude-fable-5-2', 'claude-sonnet-5', 'claude-opus-5-5'], authMode: 'api-key', openclawVersion,
  });
  const ALLOW = 'agents.defaults.modelPolicy.allow';

  it('on OpenClaw 2026.9 and later: the allowlist is the models map, primary first, set right after it', () => {
    for (const v of ['2026.9.6', '2026.9.8', '2026.10.1-beta.1', '2027.1.0']) {
      const cmds = build(v);
      const keys = Object.keys(JSON.parse(argFor(cmds, 'agents.defaults.models')!));
      expect(keys, v).toEqual(['anthropic/claude-sonnet-5', 'anthropic/claude-fable-5-2', 'anthropic/claude-opus-5-5']);
      const allow = cmds.find((c) => c.argv[2] === ALLOW)!;
      expect(JSON.parse(allow.argv[3]!), v).toEqual(keys);
      expect(allow.argv, v).toContain('--replace');
      expect(cmds.indexOf(allow), v).toBe(cmds.findIndex((c) => c.argv[2] === 'agents.defaults.models') + 1);
    }
  });

  it('not on an older or unknown runtime, which refuses the key and with it the whole batch', () => {
    for (const v of [undefined, '', 'mock', '2026.6.11', '2026.7.1-2', '2026.8.3']) {
      expect(argFor(build(v), ALLOW), String(v)).toBeUndefined();
      expect(hasModelPolicy(v), String(v)).toBe(false);
    }
  });

  it('goes into the one batched set as an array, as OpenClaw 2026.9.8 takes it', () => {
    const batch = batchConfigCommands(build('2026.9.8')).find((c) => c.argv.includes('--batch-json'))!;
    const ops = JSON.parse(batch.argv[batch.argv.indexOf('--batch-json') + 1]!) as Array<{ path: string; value: unknown }>;
    expect(ops.find((o) => o.path === ALLOW)?.value).toEqual(['anthropic/claude-sonnet-5', 'anthropic/claude-fable-5-2', 'anthropic/claude-opus-5-5']);
  });

  it('a live write is what the build writes: claude-cli under a machine login, and nothing for no models', () => {
    const cmds = switchableModelCommands({ provider: 'anthropic', model: 'claude-fable-5-2', models: ['claude-sonnet-5'], claudeCliRuntime: true, openclawVersion: '2026.9.8' });
    const models = JSON.parse(cmds[0]!.argv[3]!);
    expect(Object.keys(models)).toEqual(['anthropic/claude-fable-5-2', 'anthropic/claude-sonnet-5']);
    expect(models['anthropic/claude-sonnet-5']).toEqual({ agentRuntime: { id: 'claude-cli' } });
    expect(JSON.parse(cmds[1]!.argv[3]!)).toEqual(Object.keys(models));
    expect(switchableModelCommands({ provider: 'anthropic', claudeCliRuntime: false, openclawVersion: '2026.9.8' })).toEqual([]);
  });
});

describe('the initial Talk owner', () => {
  const build = (openclawVersion?: string, manager = false) => batchConfigCommands(buildConfigCommands({
    agentId: 'recipe', authMode: 'api-key', openclawVersion,
    ...(manager ? { ops: { mcpUrl: 'http://door.example.test/mcp', token: 'fixture' } } : {}),
  }));
  const talkCommand = (commands: ReturnType<typeof build>) => commands.find((c) => c.stdin?.includes('"talk"'));

  it.each(['2026.9.8', '2026.9.8-1', '2026.9.9', '2026.10.0', '2027.1.0'])('initializes only Talk ownership after creating the agent on %s', (version) => {
    for (const manager of [false, true]) {
      const commands = build(version, manager), talk = talkCommand(commands)!;
      expect(talk.argv).toEqual(['config', 'patch', '--stdin']);
      expect(JSON.parse(talk.stdin!)).toEqual({ talk: { agentId: 'recipe' } });
      expect(commands.indexOf(talk)).toBeGreaterThan(commands.findIndex((c) => c.argv[0] === 'agents' && c.argv[1] === 'add'));
      expect(runInNewContext(talk.skipIf!, { c: {} })).toBe(false);
      expect(runInNewContext(talk.skipIf!, { c: { talk: { realtime: { provider: 'google', speakerVoice: 'Aoede' } } } })).toBe(false);
    }
  });

  it.each([undefined, '', 'mock', '2026.7.1-2', '2026.8.9', '2026.9.7', '2026.9.8-rc.1', '2026.9.8garbage'])('leaves unsupported or unknown schema %s untouched', (version) => {
    expect(talkCommand(build(version))).toBeUndefined();
  });

  it.each(['recipe', 'other-agent', '', null])('preserves an authored Talk owner %j after batching', (agentId) => {
    const talk = talkCommand(build('2026.9.8'))!;
    const c = { talk: { agentId, realtime: { provider: 'google', model: 'custom-model', speakerVoice: 'Aoede' } } };
    expect(runInNewContext(talk.skipIf!, { c })).toBe(true);
  });

  it('delivers the narrow patch through stdin without replacing the Talk object', () => {
    const home = readerHome('hb-talk-seed-');
    try {
      const bin = fixtureBin(home);
      symlinkSync(process.execPath, join(bin, 'node'));
      const capture = join(home, 'capture.json');
      writeFileSync(join(bin, 'openclaw'), '#!/usr/bin/env node\n' +
        'const fs = require("node:fs"); fs.writeFileSync(process.env.HB_TEST_CAPTURE, JSON.stringify({argv:process.argv.slice(2), input:JSON.parse(fs.readFileSync(0,"utf8"))}));\n', { mode: 0o755 });
      const result = spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${seedInvocation(talkCommand(build('2026.9.8'))!)}`], {
        ...readerOptions(home), env: scriptEnv(home, bin, { HB_TEST_CAPTURE: capture }),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(capture, 'utf8'))).toEqual({ argv: ['config', 'patch', '--stdin'], input: { talk: { agentId: 'recipe' } } });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe('buildConfigCommands multi-model', () => {
  it('registers every model on claude-cli, primary first and deduped', () => {
    const cmds = buildConfigCommands({
      agentId: 'a1',
      model: 'claude-opus-4-8',
      models: ['claude-sonnet-5', 'claude-opus-4-8'], // repeats primary — must dedupe
      authMode: 'oauth-claude-cli',
    });

    const models = JSON.parse(argFor(cmds, 'agents.defaults.models')!);
    expect(Object.keys(models)).toEqual(['anthropic/claude-opus-4-8', 'anthropic/claude-sonnet-5']);
    expect(models['anthropic/claude-sonnet-5']).toEqual({ agentRuntime: { id: 'claude-cli' } });
    // --replace: without it OpenClaw refuses a set that would drop entries
    // (hit when re-seeding an imported volume that had more models).
    const modelsCmd = cmds.find((c) => c.argv[2] === 'agents.defaults.models')!;
    expect(modelsCmd.argv).toContain('--replace');

    // 2026.6.11 rejects agents.defaults.modelPolicy — must not be emitted.
    expect(argFor(cmds, 'agents.defaults.modelPolicy')).toBeUndefined();

    // ONE model source of truth: the runtime default, re-applied every seed.
    // No frozen per-agent --model, and the heal strips pre-existing ones.
    expect(argFor(cmds, 'agents.defaults.model.primary')).toBe('anthropic/claude-opus-4-8');
    const add = cmds.find((c) => c.argv[0] === 'agents')!.argv;
    expect(add).not.toContain('--model');
    expect(cmds.some((c) => c.rawShell?.includes('delete a.model'))).toBe(true);
  });

  it('configures models for api-key auth without claude-cli runtime entries', () => {
    const cmds = buildConfigCommands({
      agentId: 'a1',
      model: 'claude-sonnet-5',
      models: ['claude-haiku-4-5'],
      authMode: 'api-key',
    });
    const models = JSON.parse(argFor(cmds, 'agents.defaults.models')!);
    expect(Object.keys(models)).toEqual(['anthropic/claude-sonnet-5', 'anthropic/claude-haiku-4-5']);
    expect(models['anthropic/claude-haiku-4-5']).toEqual({});
  });

  it('setup-token auth: paste-token via stdin, native provider, no claude-cli', () => {
    const cmds = buildConfigCommands({
      agentId: 'a1',
      model: 'claude-opus-4-8',
      authMode: 'oauth-claude-cli',
      setupToken: 'sk-ant-oat01-secret',
    });
    // per-agent auth stores: once for the bound agent, once for "main"
    // (which the Control UI lands on)
    const pastes = cmds.filter((c) => c.argv.includes('paste-token'));
    expect(pastes).toHaveLength(2);
    expect(pastes.every((p) => p.stdin === 'sk-ant-oat01-secret' && p.sensitive)).toBe(true);
    expect(pastes.some((p) => p.argv[p.argv.indexOf('--agent') + 1] === 'a1')).toBe(true);
    expect(pastes.some((p) => !p.argv.includes('--agent'))).toBe(true);
    // and they must run after `agents add`, which creates the bound agent
    const addIdx = cmds.findIndex((c) => c.argv[1] === 'add');
    for (const p of pastes) expect(cmds.indexOf(p)).toBeGreaterThan(addIdx);

    const auth = JSON.parse(cmds.find((c) => c.argv[2] === 'auth.profiles')!.argv[3]!);
    expect(auth).toEqual({ 'anthropic:manual': { provider: 'anthropic', mode: 'token' } });

    const models = JSON.parse(argFor(cmds, 'agents.defaults.models')!);
    expect(models['anthropic/claude-opus-4-8']).toEqual({}); // native provider, no claude-cli

    // the token must never appear in log rendering
    const described = describeConfigCommands(cmds).join('\n');
    expect(described).not.toContain('sk-ant-oat01-secret');
    expect(described).toContain('<redacted> | openclaw models auth --agent a1 paste-token');
  });

  it('gateway token: binds auto behind token auth, redacted in logs', () => {
    const cmds = buildConfigCommands({
      agentId: 'a1',
      model: 'claude-opus-4-8',
      authMode: 'api-key',
      gatewayToken: 'gw-secret-token',
    });
    expect(argFor(cmds, 'gateway.auth.mode')).toBe('token');
    expect(JSON.parse(argFor(cmds, 'gateway.auth.token')!)).toBe('gw-secret-token');
    expect(argFor(cmds, 'gateway.bind')).toBe('auto');
    // page origin varies (localhost/tailnet/LAN) — token is the real gate
    expect(argFor(cmds, 'gateway.controlUi.allowedOrigins')).toBe('["*"]');
    expect(describeConfigCommands(cmds).join('\n')).not.toContain('gw-secret-token');
  });

  it('gateway stays loopback + no auth without a token', () => {
    const cmds = buildConfigCommands({ agentId: 'a1', model: 'm', authMode: 'api-key' });
    expect(argFor(cmds, 'gateway.auth.mode')).toBe('none');
    expect(argFor(cmds, 'gateway.bind')).toBe('loopback');
  });

  it('local vendor: ollama provider block, ollama/ refs, no anthropic auth', () => {
    const cmds = buildConfigCommands({
      agentId: 'a1',
      model: 'qwen3.6:27b-q8_0',
      models: ['qwen3.6:35b-a3b-q8_0'],
      authMode: 'api-key',
      provider: 'ollama',
      baseUrl: 'http://172.17.0.1:11434/v1',
    });

    const prov = JSON.parse(argFor(cmds, 'models.providers.ollama')!);
    expect(prov).toMatchObject({
      baseUrl: 'http://172.17.0.1:11434/v1',
      api: 'openai-completions',
    });

    // refs and the default carry the ollama prefix, not anthropic
    expect(argFor(cmds, 'agents.defaults.model.primary')).toBe('ollama/qwen3.6:27b-q8_0');
    const models = JSON.parse(argFor(cmds, 'agents.defaults.models')!);
    expect(Object.keys(models)).toEqual(['ollama/qwen3.6:27b-q8_0', 'ollama/qwen3.6:35b-a3b-q8_0']);
    // served directly — never through the claude-cli runtime
    expect(models['ollama/qwen3.6:27b-q8_0']).toEqual({});
    // and no Anthropic credential plumbing — the profile map is cleared so a
    // leftover claude-cli entry can't be preferred by the gateway
    expect(argFor(cmds, 'auth.profiles')).toBe('{}');
    expect(cmds.some((c) => c.argv.includes('paste-token'))).toBe(false);
  });

  it('clears any stale ollama provider block for anthropic profiles', () => {
    const cmds = buildConfigCommands({ agentId: 'a1', model: 'claude-opus-4-8', authMode: 'api-key' });
    // Moving OFF local must not leave the old server configured.
    expect(argFor(cmds, 'models.providers.ollama')).toBe('{}');
    expect(argFor(cmds, 'agents.defaults.model.primary')).toBe('anthropic/claude-opus-4-8');
  });

  it('defaults the ollama baseUrl to the bridge, never loopback', () => {
    const cmds = buildConfigCommands({ agentId: 'a1', model: 'm', authMode: 'api-key', provider: 'ollama' });
    const prov = JSON.parse(argFor(cmds, 'models.providers.ollama')!);
    // localhost inside a container is the container — the classic misconfig.
    expect(prov.baseUrl).toBe('http://172.17.0.1:11434/v1');
    expect(prov.baseUrl).not.toContain('localhost');
  });

  it('routes a google profile through the google provider, not anthropic', () => {
    const cmds = buildConfigCommands({ agentId: 'a1', model: 'gemini-3-pro', authMode: 'api-key', provider: 'google' });
    expect(argFor(cmds, 'agents.defaults.model.primary')).toBe('google/gemini-3-pro');
  });

  it('keeps the single-model shape when models is absent', () => {
    const cmds = buildConfigCommands({
      agentId: 'a1',
      model: 'claude-opus-4-8',
      authMode: 'oauth-claude-cli',
    });
    // both auth branches must --replace: an imported volume can carry the
    // other mode's profile (laptop→Spark hit this)
    const auth = cmds.find((c) => c.argv[2] === 'auth.profiles')!;
    expect(auth.argv).toContain('--replace');
    expect(Object.keys(JSON.parse(argFor(cmds, 'agents.defaults.models')!))).toEqual([
      'anthropic/claude-opus-4-8',
    ]);
  });
});

// The rule end to end, with who is answered after an Unarchive or Change bot: test/archivedAgentAccess.test.ts.
describe("a build forgets whom OpenClaw's own pairing let in (HB-2138)", () => {
  const step = buildConfigCommands({ agentId: 'a1', model: 'm', authMode: 'api-key', provider: 'ollama', gatewayToken: 'x' })
    .filter((c) => c.rawShell?.includes('channel_pairing_allow_entries'));
  /** The step on a volume of its own; its exit code and what is left. */
  const onVolume = (prepare: (home: string) => void) => {
    const home = mkdtempSync(join(tmpdir(), 'hb-approvals-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const at = join(home, '.openclaw');
    mkdirSync(join(at, 'credentials'), { recursive: true }); mkdirSync(join(at, 'state'));
    prepare(at);
    const { status } = spawnSync('bash', ['-c', step[0]!.rawShell!.replaceAll('/home/node', home)], { stdio: 'ignore' });
    return { status, files: () => readdirSync(join(at, 'credentials')).sort(), db: () => new Database(join(at, 'state', 'openclaw.sqlite'), { readonly: true }) };
  };

  it('on every app Hatchabot writes, from the files (2026.7) and the state database (2026.9), and nothing else', () => {
    expect(step).toHaveLength(1); // with no chat app connected too: the next bot under that name must find nobody
    const v = onVolume((at) => {
      for (const f of ['telegram-garden_bot-allowFrom.json', 'discord-hatchabot-allowFrom.json', 'slack-allowFrom.json', 'signal-default-allowFrom.json', 'telegram-pairing.json']) {
        writeFileSync(join(at, 'credentials', f), '{}');
      }
      const db = new Database(join(at, 'state', 'openclaw.sqlite'));
      db.exec(`CREATE TABLE channel_pairing_allow_entries (channel_key TEXT, account_id TEXT, entry TEXT); CREATE TABLE channel_pairing_requests (channel_key TEXT, code TEXT);
        INSERT INTO channel_pairing_allow_entries VALUES ('telegram','garden_bot','1'),('discord','hatchabot','2'),('slack','hatchabot','3'),('signal','default','4');
        INSERT INTO channel_pairing_requests VALUES ('telegram','WAITING1');`);
      db.close();
    });
    expect(v.status).toBe(0);
    expect(v.files()).toEqual(['signal-default-allowFrom.json', 'telegram-pairing.json']);
    const db = v.db();
    expect(db.prepare('SELECT channel_key FROM channel_pairing_allow_entries').pluck().all()).toEqual(['signal']);
    expect(db.prepare('SELECT code FROM channel_pairing_requests').pluck().all()).toEqual(['WAITING1']);
    db.close();
  });

  it('a volume with neither store, or a 2026.7 table of the same name, is no failure; a database it cannot read is one', () => {
    expect(onVolume((at) => rmSync(join(at, 'credentials'), { recursive: true })).status).toBe(0);
    expect(onVolume((at) => { const db = new Database(join(at, 'state', 'openclaw.sqlite')); db.exec('CREATE TABLE channel_pairing_allow_entries (channel TEXT)'); db.close(); }).status).toBe(0);
    expect(onVolume((at) => writeFileSync(join(at, 'state', 'openclaw.sqlite'), 'not a database, and long enough to be read as one'.repeat(40))).status).not.toBe(0);
  });
});

describe('group-chat access (GroupAccess → openclaw config)', () => {
  const base = {
    agentId: 'a1', model: 'm', authMode: 'api-key' as const, provider: 'ollama' as const, gatewayToken: 'x',
  };
  const tg = (groupAccess?: { mode: 'off' | 'members' | 'room'; roomId?: string }) => ({
    ...base,
    telegram: { accountId: 'b', botToken: 't', dmPolicy: 'pairing' as const, allowFrom: ['1'], groupAccess },
  });

  it('absent CONVERGES to members-only — a cleared open-room must not survive on the volume', () => {
    const cmds = buildConfigCommands(tg(undefined));
    expect(argFor(cmds, 'channels.telegram.groupPolicy')).toBe('allowlist');
    // Every group, mention-gated; no bound room survives (2026-09-30).
    expect(JSON.parse(argFor(cmds, 'channels.telegram.groups')!)).toEqual({ '*': { requireMention: true } });
  });

  it("members mode lets groups in at all: an empty map under allowlist blocked every group (2026-09-30)", () => {
    const groups = JSON.parse(argFor(buildConfigCommands(tg({ mode: 'members' })), 'channels.telegram.groups')!);
    expect(Object.keys(groups)).toEqual(['*']);
    expect(groups['*'].requireMention).toBe(true);
    // The senders are still the admitted people: allowFrom is written, never widened.
    const acct = JSON.parse(argFor(buildConfigCommands(tg({ mode: 'members' })), 'channels.telegram.accounts')!);
    expect(acct.b.allowFrom).toEqual(['1']);
    // Nobody admitted yet: nothing to let into a group either.
    const empty = buildConfigCommands({ ...tg({ mode: 'members' }), telegram: { ...tg({ mode: 'members' }).telegram, allowFrom: [] } });
    expect(JSON.parse(argFor(empty, 'channels.telegram.groups')!)).toEqual({});
  });

  it("'off' disables groups; groups map is emptied so nothing stale survives", () => {
    const cmds = buildConfigCommands(tg({ mode: 'off' }));
    expect(argFor(cmds, 'channels.telegram.groupPolicy')).toBe('disabled');
    expect(JSON.parse(argFor(cmds, 'channels.telegram.groups')!)).toEqual({});
  });

  it("'room' opens exactly ONE bound chat, mention-gated — never channel-wide", () => {
    const cmds = buildConfigCommands(tg({ mode: 'room', roomId: '-103' }));
    expect(argFor(cmds, 'channels.telegram.groupPolicy')).toBe('allowlist'); // channel stays closed
    const groups = JSON.parse(argFor(cmds, 'channels.telegram.groups')!);
    expect(groups).toEqual({ '-103': { groupPolicy: 'allowlist', requireMention: true } }); // admitted people only, since 2026-09-25
  });

  it("'room' with nobody admitted yet is written closed (2026-09-25)", () => {
    const cmds = buildConfigCommands({ ...tg({ mode: 'room', roomId: '-103' }), telegram: { ...tg({ mode: 'room', roomId: '-103' }).telegram, allowFrom: [] } });
    expect(argFor(cmds, 'channels.telegram.groupPolicy')).toBe('disabled');
    expect(JSON.parse(argFor(cmds, 'channels.telegram.groups')!)).toEqual({});
  });

  it("switching back to 'members' converges: policy allowlist, the bound room gone", () => {
    const cmds = buildConfigCommands(tg({ mode: 'members' }));
    expect(argFor(cmds, 'channels.telegram.groupPolicy')).toBe('allowlist');
    expect(JSON.parse(argFor(cmds, 'channels.telegram.groups')!)).toEqual({ '*': { requireMention: true } });
  });
});

describe('web search is always on (mandatory baseline)', () => {
  const base = { agentId: 'a1', model: 'm', authMode: 'api-key' as const, provider: 'ollama' as const, gatewayToken: 'x' };
  it('every agent gets tools.web.search.enabled true — never false (a false write would have disabled the live fleet, whose configs have it unset-and-working)', () => {
    const cmds = buildConfigCommands(base);
    expect(argFor(cmds, 'tools.web.search.enabled')).toBe('true');
  });
});

describe('telegram rich messages (managed default ON)', () => {
  const base = { agentId: 'a1', model: 'm', authMode: 'api-key' as const, provider: 'ollama' as const, gatewayToken: 'x' };
  const tg = (richMessages?: boolean) => ({
    ...base,
    telegram: { accountId: 'b', botToken: 't', dmPolicy: 'pairing' as const, allowFrom: ['1'], richMessages },
  });

  it('unset and true both write true — OpenClaw\'s own default is plain text, ours is rich', () => {
    expect(argFor(buildConfigCommands(tg(undefined)), 'cron.triggers.enabled')).toBe('false'); // off unless opted in
    expect(argFor(buildConfigCommands({ ...tg(undefined), cronTriggers: true }), 'cron.triggers.enabled')).toBe('true');
    expect(argFor(buildConfigCommands(tg(undefined)), 'channels.telegram.richMessages')).toBe('true');
    expect(argFor(buildConfigCommands(tg(true)), 'channels.telegram.richMessages')).toBe('true');
  });

  it('an explicit opt-out writes false — and the write always happens (convergent)', () => {
    expect(argFor(buildConfigCommands(tg(false)), 'channels.telegram.richMessages')).toBe('false');
  });
});

describe('an agent without a bot converges: Telegram off, accounts emptied', () => {
  const base = { agentId: 'a1', model: 'm', authMode: 'api-key' as const, provider: 'ollama' as const, gatewayToken: 'x' };
  it('a web-only build turns Telegram off and drops any account a previous build left on the volume', () => {
    // The bot moved to another agent; this one's config still carried it, and
    // both containers polled the same bot (2026-09-24).
    const cmds = buildConfigCommands(base);
    expect(argFor(cmds, 'channels.telegram.enabled')).toBe('false');
    expect(argFor(cmds, 'channels.telegram.accounts')).toBe('{}');
  });
  it('a build with a bot writes the whole accounts object, replaced — the previous bot\'s entry cannot survive a swap or a restore (2026-09-25)', () => {
    const cmds = buildConfigCommands({ ...base, telegram: { accountId: 'b', botToken: 't', dmPolicy: 'pairing' as const, allowFrom: ['1'] } });
    expect(argFor(cmds, 'channels.telegram.enabled')).toBe('true');
    const line = cmds.find((c) => c.argv[2] === 'channels.telegram.accounts')!;
    expect(JSON.parse(line.argv[3]!)).toEqual({ b: { enabled: true, botToken: 't', dmPolicy: 'pairing', allowFrom: ['1'] } });
    expect(line.argv).toContain('--replace');
    expect(line.sensitive).toBe(true);
    expect(cmds.some((c) => c.argv[2]?.startsWith('channels.telegram.accounts.'))).toBe(false); // never a per-key merge
  });
});

describe('session continuity', () => {
  const base = { agentId: 'swim-team-agent', model: 'm', authMode: 'api-key' as const, provider: 'ollama' as const, gatewayToken: 'x' };
  const ownerEntries = { 'command-logger': { enabled: true, env: { LABEL: 'fixture' } } };
  const ownerInternal = { enabled: true, entries: ownerEntries };
  // Replay config operations after batching, so a sibling or master change in
  // a batch or a later stdin merge patch is visible in the final subtree.
  function seededInternal(openclawVersion: string | undefined, internal: object) {
    const c = structuredClone({ hooks: { internal } });
    function merge(target: Record<string, any>, patch: Record<string, any>) {
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete target[key];
        else if (typeof value === 'object' && !Array.isArray(value)) merge(target[key] ??= {}, value);
        else target[key] = value;
      }
    }
    for (const cmd of batchConfigCommands(buildConfigCommands({ ...base, openclawVersion }))) {
      const [verb, op, path, raw] = cmd.argv;
      if (verb !== 'config' || (cmd.skipIf && runInNewContext(cmd.skipIf, { c, configUnreadable: false }))) continue;
      if (op === 'patch') {
        merge(c, JSON.parse(cmd.stdin!));
        continue;
      }
      const set = (path: string, value: unknown) => {
        const parts = path.split('.');
        const key = parts.pop()!;
        let parent: Record<string, any> = c;
        for (const part of parts) parent = parent[part] ??= {};
        if (op === 'unset') delete parent[key];
        else parent[key] = value;
      };
      if (path === '--batch-json') {
        for (const entry of JSON.parse(raw!)) set(entry.path, entry.value);
      } else {
        let value: unknown = raw;
        if (raw !== undefined) {
          try { value = JSON.parse(raw); } catch { /* A bare CLI string. */ }
        }
        set(path!, value);
      }
    }
    return c.hooks.internal;
  }

  it.each(['2026.9.7', '2026.9.7-2', '2026.9.8', '2026.10.1'])('adds only the missing entry on %s', version => {
    const cmds = batchConfigCommands(buildConfigCommands({ ...base, openclawVersion: version }));
    expect(cmds.find(cmd => cmd.argv[2] === 'hooks.internal.entries.session-memory')?.argv).toEqual(
      ['config', 'set', 'hooks.internal.entries.session-memory', '{"enabled":true}']);
    expect(seededInternal(version, ownerInternal)).toEqual({
      enabled: true, entries: { ...ownerEntries, 'session-memory': { enabled: true } },
    });
  });

  it.each([undefined, 'latest', '2026.7.1-2', '2026.9', '2026.9.6', '2026.9.7-rc.1', '2026.10.1-beta.2'])(
    'leaves all internal hooks alone on %s', version => {
      expect(seededInternal(version, ownerInternal)).toEqual(ownerInternal);
    });

  it.each([{ enabled: false }, { enabled: true }, { enabled: false, messages: 9 },
    { enabled: true, messages: 40 }, { messages: 5 }, {}])('preserves the existing entry %j', entry => {
    const internal = { enabled: true, entries: { ...ownerEntries, 'session-memory': entry } };
    expect(seededInternal('2026.9.7', internal)).toEqual(internal);
  });

  it.each([{ enabled: false, entries: ownerEntries }, { enabled: true }, { enabled: true, entries: {}, installs: {} }])(
    'preserves the master switch and its selection %j', internal => {
      expect(seededInternal('2026.9.7', internal)).toEqual(internal);
    });

  it('leaves hook packs the owner installed under the master switch alone', () => {
    const internal = { enabled: true, installs: { pack: { hooks: ['command-logger'] } } };
    expect(seededInternal('2026.9.7', internal)).toEqual(internal);
  });
  it('writes a 30-day idle reset window so overnight gaps resume, not reset', () => {
    const v = argFor(buildConfigCommands(base), 'session.reset');
    expect(JSON.parse(v!)).toEqual({ mode: 'idle', idleMinutes: 43200 });
  });
  it('enables active-memory scoped to THIS agent and direct chats', () => {
    const v = JSON.parse(argFor(buildConfigCommands(base), 'plugins.entries.active-memory')!);
    expect(v.enabled).toBe(true);
    expect(v.config.enabled).toBe(true);
    expect(v.config.agents).toEqual(['swim-team-agent']); // the slug, not "main"
    expect(v.config.allowedChatTypes).toEqual(['direct']);
    // no pinned recall model → inherits the session model
    expect(v.config.model).toBeUndefined();
  });
});

describe('the OpenClaw console shows the agent by its Hatchabot name', () => {
  // `agents add` takes only the id, so the console labelled every agent by its
  // slug ("stock-watcher") instead of what the owner calls it.
  it('sets the identity name after adding the agent, and never lets it fail a provision', () => {
    const cmds = buildConfigCommands({ agentId: 'stock-watcher', displayName: 'Stock Watcher', authMode: 'api-key' } as never);
    const i = cmds.findIndex((c) => c.argv[0] === 'agents' && c.argv[1] === 'set-identity');
    expect(i).toBeGreaterThan(-1);
    expect(cmds[i]!.argv).toEqual(['agents', 'set-identity', '--agent', 'stock-watcher', '--name', 'Stock Watcher']);
    expect(cmds[i]!.optional).toBe(true);
    // …and only once the agent exists.
    const add = cmds.findIndex((c) => c.argv[0] === 'agents' && c.argv[1] === 'add');
    expect(add).toBeLessThan(i);
  });

  it('adds nothing when no name is known', () => {
    const cmds = buildConfigCommands({ agentId: 'x', authMode: 'api-key' } as never);
    expect(cmds.some((c) => c.argv[1] === 'set-identity')).toBe(false);
  });
});

describe('the 2026.9 port (OpenClaw 2026.8 and later)', () => {
  const base = { agentId: 'todo', authMode: 'api-key' as const, model: 'm' };
  it('heals a 2026.7 volume before the first CLI command, then runs doctor\'s safe migrations', () => {
    const cmds = buildConfigCommands({ ...base, openclawVersion: '2026.9.6' });
    const heal = cmds[0]!;
    expect(heal.rawShell).toContain('lastTouchedAt');
    expect(heal.rawShell).toContain('memorySearch');
    expect(heal.rawShell).toContain('ownership="explicit"');
    const doctor = cmds.findIndex((c) => c.argv[0] === 'doctor');
    expect(cmds[doctor]).toMatchObject({ argv: ['doctor', '--fix', '--non-interactive'], optional: true });
    expect(cmds.filter((c) => c.argv[0] === 'doctor')).toHaveLength(2); // the second pass finishes what the first refused
    // Every JSON edit precedes doctor; doctor precedes every other CLI command.
    expect(cmds.slice(0, doctor).every((c) => c.argv.length === 0)).toBe(true);
    expect(cmds.slice(0, doctor).some((c) => c.rawShell?.includes('llama-cpp'))).toBe(false);
    const firstCli = cmds.findIndex((c) => c.argv.length && c.argv[0] !== 'doctor');
    expect(firstCli).toBeGreaterThan(doctor);
  });
  it('a shared-engine agent also drops the stale llama-cpp install record (optional, after doctor)', () => {
    const cmds = buildConfigCommands({ ...base, openclawVersion: '2026.9.6', embed: { baseUrl: 'http://d/v1', token: 't', model: 'e' } });
    // Once per volume, and never fatal (`|| true`), after doctor.
    const un = cmds.findIndex((c) => (c.rawShell ?? '').includes('plugins uninstall llama-cpp --force'));
    expect(un).toBeGreaterThan(cmds.findIndex((c) => c.argv[0] === 'doctor'));
    expect(cmds[un]!.rawShell).toContain("|| true; touch /home/node/.openclaw/.hb-llama-unlinked");
    expect(buildConfigCommands({ ...base, openclawVersion: '2026.7.1-2' }).some((c) => (c.rawShell ?? '').includes('uninstall'))).toBe(false);
  });
  it('a shared-engine agent moving to 2026.9 has its llama-cpp link removed before doctor looks', () => {
    const cmds = buildConfigCommands({ ...base, openclawVersion: '2026.9.6', embed: { baseUrl: 'http://d/v1', token: 't', model: 'e' } });
    const doctor = cmds.findIndex((c) => c.argv[0] === 'doctor');
    expect(cmds.slice(0, doctor).some((c) => c.rawShell?.includes('llama-cpp'))).toBe(true);
    expect(cmds.findIndex((c) => c.argv.join(' ') === 'plugins registry --refresh')).toBeGreaterThan(doctor);
  });
  it('links on 2026.8+ carry the install options a local path needs; 2026.7 links carry none', () => {
    const nine = buildConfigCommands({ ...base, openclawVersion: '2026.9.6', bakedPlugins: ['duckduckgo'], channelPlugins: ['slack'], slack: { botToken: 'x', appToken: 'y', allowFrom: [], rooms: { mode: 'off' } }, embed: { baseUrl: 'http://d/v1', token: 't', model: 'e' } });
    const links = nine.filter((c) => c.argv[0] === 'plugins' && c.argv[1] === 'install');
    expect(links.length).toBe(2); // duckduckgo + slack; no baked engine on the shared service
    for (const l of links) expect(l.argv).toEqual(expect.arrayContaining(['--link', '--force', '--accept-capabilities', '--acknowledge-install-policy-warning']));
    const seven = buildConfigCommands({ ...base, openclawVersion: '2026.7.1-2', channelPlugins: ['slack'], slack: { botToken: 'x', appToken: 'y', allowFrom: [], rooms: { mode: 'off' } } });
    for (const l of seven.filter((c) => c.argv[0] === 'plugins' && c.argv[1] === 'install')) expect(l.argv).not.toContain('--force');
  });
  it('does none of that on the proven line', () => {
    const cmds = buildConfigCommands({ ...base, openclawVersion: '2026.7.1-2' });
    expect(cmds.some((c) => c.rawShell?.includes('lastTouchedAt'))).toBe(false);
    expect(cmds.some((c) => c.argv[0] === 'doctor')).toBe(false);
    expect(cmds.some((c) => c.argv.join(' ').includes('duckduckgo-plugin'))).toBe(false);
  });
  it('links the baked DuckDuckGo plugin before enabling it, and puts it on the load path for doctor', () => {
    const cmds = buildConfigCommands({ ...base, openclawVersion: '2026.9.6', bakedPlugins: ['duckduckgo'] });
    expect(cmds[0]!.rawShell).toContain('/opt/hatchabot/plugins/duckduckgo/node_modules/@openclaw/duckduckgo-plugin');
    const flat = cmds.map((c) => c.argv.join(' '));
    const link = flat.findIndex((l) => l.startsWith('plugins install --link /opt/hatchabot/plugins/duckduckgo/node_modules/@openclaw/duckduckgo-plugin'));
    expect(link).toBeGreaterThan(0);
    expect(link).toBeLessThan(flat.indexOf('plugins enable duckduckgo'));
    // Not baked (an older image): no link, as always.
    expect(buildConfigCommands({ ...base, openclawVersion: '2026.9.6' }).some((c) => c.argv.includes('--link') && c.argv.join(' ').includes('duckduckgo'))).toBe(false);
  });
  it('the second setup-token paste names the default agent on 2026.8+ (2026.9 refuses to guess the owner)', () => {
    const tok = (v: string) => buildConfigCommands({ ...base, openclawVersion: v, authMode: 'oauth-claude-cli', setupToken: 'sk-ant-oat01-test' }).filter((c) => c.argv.includes('paste-token'));
    expect(tok('2026.9.6').map((c) => c.argv.slice(0, 4))).toEqual([['models', 'auth', '--agent', 'todo'], ['models', 'auth', '--agent', 'main']]);
    expect(tok('2026.7.1-2').map((c) => c.argv.slice(0, 4))).toEqual([['models', 'auth', '--agent', 'todo'], ['models', 'auth', 'paste-token', '--provider']]);
  });
  it('the frozen-model heal reads agents.entries as well as agents.list', () => {
    const cmds = buildConfigCommands({ ...base, openclawVersion: '2026.9.6' });
    const heal = cmds.find((c) => c.rawShell?.includes('a.model'))!;
    expect(heal.rawShell).toContain('r.entries');
    expect(heal.rawShell).toContain('r.list');
  });
});

describe('channel plugins on an npm-install image (2026.8+ trust model)', () => {
  const base = { agentId: 'todo', authMode: 'api-key' as const, model: 'm', openclawVersion: '2026.9.6' };
  const slack = { botToken: 'x', appToken: 'y', allowFrom: [], rooms: { mode: 'off' as const } };
  it('installs the official package offline from the baked cache instead of linking, and drops the old link paths in the heal', () => {
    const cmds = buildConfigCommands({ ...base, channelPlugins: ['slack', 'discord'], pluginInstall: 'npm', slack, discord: { token: 't', applicationId: 'a', allowFrom: [], rooms: { mode: 'off' } } });
    // The door rule travels: a Discord with members admitted rests in allowlist (Telegram's rule, 2026-09-25).
    const closed = buildConfigCommands({ ...base, channelPlugins: ['discord'], pluginInstall: 'npm', discord: { token: 't', applicationId: 'a', dmPolicy: 'allowlist', allowFrom: ['123456789012345678'], rooms: { mode: 'off' } } });
    expect(JSON.parse(argFor(closed, 'channels.discord.accounts')!).hatchabot.dmPolicy).toBe('allowlist');
    // Each app's file ceiling (OpenClaw's own 5 MB dropped a 5.2 MB PDF in silence, 2026-09-27).
    expect(argFor(cmds, 'channels.slack.mediaMaxMb')).toBe('100');
    expect(argFor(cmds, 'channels.discord.mediaMaxMb')).toBe('10');
    const tg = buildConfigCommands({ ...base, telegram: { accountId: 'recipebot', botToken: 'fake-token-T', dmPolicy: 'pairing', allowFrom: [] } } as never);
    expect(argFor(tg, 'channels.telegram.mediaMaxMb')).toBe('50');
    expect(JSON.parse(argFor(cmds, 'channels.discord.accounts')!).hatchabot.dmPolicy).toBe('pairing'); // absent = pairing, as before
    const raw = cmds.map((c) => c.rawShell ?? '').join('\n');
    expect(raw).toContain('cp -r /opt/hatchabot/npm-cache /tmp/hb-npm-cache');
    expect(raw).toContain('npm_config_offline=true');
    expect(raw).toContain('openclaw plugins install "@openclaw/slack@$V" --force --accept-capabilities --acknowledge-install-policy-warning --pin');
    expect(raw).toContain('if [ "$H" != "$V" ]'); // only when the baked version moved
    expect(raw).toContain('openclaw plugins install "@openclaw/discord@$V"');
    expect(cmds.some((c) => c.argv.includes('--link') && /slack|discord/.test(c.argv.join(' ')))).toBe(false);
    expect(cmds[0]!.rawShell).toContain('/opt/hatchabot/plugins/slack/');
    // The cache line precedes the installs; the installs precede the enables.
    const cache = cmds.findIndex((c) => c.rawShell?.includes('hb-npm-cache'));
    const inst = cmds.findIndex((c) => c.rawShell?.includes('@openclaw/slack@$V'));
    const en = cmds.findIndex((c) => c.argv.join(' ') === 'plugins enable slack');
    expect(cache).toBeLessThan(inst); expect(inst).toBeLessThan(en);
  });
  it('the install probe never ends the seed: no copy yet → install; the baked version present → skip (To Do Agent, 2026-09-25)', () => {
    // Run the real line under the seed's own shell options, with a stub
    // `openclaw` that records its calls. Before the fix, a volume that had
    // never had the plugin made the probe's `cat` fail, and `pipefail` +
    // `set -e` ended the seed on that line — every first Discord attach.
    const home = readerHome('hb-seed-');
    try {
      const opt = join(home, 'opt'); mkdirSync(join(opt, 'plugins/discord/node_modules/@openclaw/discord'), { recursive: true });
      writeFileSync(join(opt, 'plugins/discord/node_modules/@openclaw/discord/package.json'), JSON.stringify({ version: '2026.9.6' }));
      mkdirSync(join(home, 'bin')); const calls = join(home, 'calls');
      writeFileSync(join(home, 'bin/openclaw'), `#!/usr/bin/env bash\necho "$*" >> ${shellWord(calls)}\necho "Installed plugin: discord"\n`, { mode: 0o755 });
      const line = buildConfigCommands({ ...base, channelPlugins: ['discord'], pluginInstall: 'npm', discord: { token: 't', applicationId: 'a', allowFrom: [], rooms: { mode: 'off' } } })
        .find((c) => c.rawShell?.includes('@openclaw/discord@$V'))!.rawShell!
        .replaceAll('/opt/hatchabot', () => './opt').replaceAll('/home/node', () => '.');
      const run = () => spawnSync('bash', ['-c', `set -euo pipefail\n${line}\necho seed-continues`], { ...readerOptions(home), env: scriptEnv(home, `${pathEntry(join(home, 'bin'))}:${dirname(process.execPath)}:/usr/bin:/bin`) });
      // Never installed: the seed goes on, and the install ran.
      let r = run();
      expect(r.status).toBe(0); expect(r.stdout).toContain('seed-continues');
      expect(readFileSync(calls, 'utf8')).toContain('plugins install @openclaw/discord@2026.9.6 --force');
      // The baked version is on the volume (in a generation directory, as 2026.9 names them): skipped.
      const proj = join(home, '.openclaw/npm/projects/openclaw-discord-c0892df945__openclaw-generation__g-1/node_modules/@openclaw/discord');
      mkdirSync(proj, { recursive: true }); writeFileSync(join(proj, 'package.json'), JSON.stringify({ version: '2026.9.6' }));
      writeFileSync(calls, '');
      r = run();
      expect(r.status).toBe(0); expect(readFileSync(calls, 'utf8')).toBe('');
      // An older copy: reinstalled.
      writeFileSync(join(proj, 'package.json'), JSON.stringify({ version: '2026.8.1' }));
      r = run();
      expect(r.status).toBe(0); expect(readFileSync(calls, 'utf8')).toContain('plugins install @openclaw/discord@2026.9.6');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('the runtime\'s own recurring heartbeat is off on 2026.8+ (it ran as the unused "main" agent and failed hourly), untouched on 2026.7', () => {
    expect(argFor(buildConfigCommands({ ...base, pluginInstall: 'npm' }), 'agents.defaults.heartbeat.every')).toBe('0m');
    expect(argFor(buildConfigCommands({ ...base, openclawVersion: '2026.7.1' }), 'agents.defaults.heartbeat.every')).toBeUndefined();
  });
  it('a room with nobody admitted is written closed: no guild or channel entry, group policy disabled (2026-09-25)', () => {
    const closed = buildConfigCommands({ ...base, channelPlugins: ['slack', 'discord'], pluginInstall: 'npm',
      slack: { ...slack, rooms: { mode: 'room', roomId: 'C012AB3CD' } },
      discord: { token: 't', applicationId: 'a', allowFrom: [], rooms: { mode: 'room', roomId: '123456789012345678' } } });
    expect(argFor(closed, 'channels.discord.groupPolicy')).toBe('disabled');
    expect(JSON.parse(argFor(closed, 'channels.discord.guilds')!)).toEqual({});
    expect(argFor(closed, 'channels.slack.groupPolicy')).toBe('disabled');
    expect(JSON.parse(argFor(closed, 'channels.slack.channels')!)).toEqual({});
    const open = buildConfigCommands({ ...base, channelPlugins: ['discord'], pluginInstall: 'npm',
      discord: { token: 't', applicationId: 'a', allowFrom: ['123456789012345678'], rooms: { mode: 'room', roomId: '999999999999999999' } } });
    expect(argFor(open, 'channels.discord.groupPolicy')).toBe('allowlist');
    expect(JSON.parse(argFor(open, 'channels.discord.guilds')!)).toEqual({ '999999999999999999': { requireMention: true, ignoreOtherMentions: true, users: ['123456789012345678'] } });
  });
  it('reinstalls a drifted brave plugin from the cache when the image carries it, only then', () => {
    const withBrave = buildConfigCommands({ ...base, pluginInstall: 'npm', bakedPlugins: ['duckduckgo', 'brave'] });
    const line = withBrave.find((c) => c.rawShell?.includes('@openclaw/brave-plugin@$V'))!;
    expect(line.rawShell).toContain('openclaw-brave-plugin-*');
    expect(line.rawShell).toContain('--force');
    expect(withBrave.findIndex((c) => c === line)).toBeGreaterThan(withBrave.findIndex((c) => c.rawShell?.includes('hb-npm-cache')));
    expect(buildConfigCommands({ ...base, pluginInstall: 'npm', bakedPlugins: ['duckduckgo'] }).some((c) => c.rawShell?.includes('brave-plugin'))).toBe(false);
    expect(buildConfigCommands({ ...base, openclawVersion: '2026.7.1-2', bakedPlugins: ['brave'] }).some((c) => c.rawShell?.includes('brave-plugin'))).toBe(false);
  });
  it('brave is reinstalled only when the copy on the volume is not the baked version (review, 2026-09-29)', () => {
    const home = readerHome('hb-seed-');
    try {
      const opt = join(home, 'opt'); mkdirSync(join(opt, 'plugins/brave/node_modules/@openclaw/brave-plugin'), { recursive: true });
      writeFileSync(join(opt, 'plugins/brave/node_modules/@openclaw/brave-plugin/package.json'), JSON.stringify({ version: '2026.9.6' }));
      // A confined PATH: the stub openclaw plus only the tools the line uses.
      const bin = fixtureBin(home); const calls = join(home, 'calls'); writeFileSync(calls, '');
      writeFileSync(join(bin, 'openclaw'), `#!/bin/sh\necho "$*" >> ${shellWord(calls)}\necho "Installed plugin: brave"\n`, { mode: 0o755 });
      const startup = join(home, 'bash-startup'), marker = join(home, 'discovery-started-bash');
      writeFileSync(startup, `: > ${shellWord(marker)}\n`);
      vi.stubEnv('BASH_ENV', startup);
      try {
        for (const tool of ['node', 'ls', 'tail']) {
          symlinkSync(systemTool(tool), join(bin, tool));
        }
        expect(existsSync(marker)).toBe(false);
      } finally { vi.unstubAllEnvs(); }
      const line = buildConfigCommands({ ...base, pluginInstall: 'npm', bakedPlugins: ['duckduckgo', 'brave'] })
        .find((c) => c.rawShell?.includes('@openclaw/brave-plugin@$V'))!.rawShell!
        .replaceAll('/opt/hatchabot', () => './opt').replaceAll('/home/node', () => '.');
      const run = () => spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${line}\necho seed-continues`], { ...readerOptions(home), env: scriptEnv(home, bin) });
      // Never had brave: nothing to move.
      let r = run();
      expect(r.stdout).toContain('seed-continues'); expect(readFileSync(calls, 'utf8')).toBe('');
      const proj = join(home, '.openclaw/npm/projects/openclaw-brave-plugin-ab12__openclaw-generation__g-1/node_modules/@openclaw/brave-plugin');
      mkdirSync(proj, { recursive: true });
      // An older copy: moved to the baked version.
      writeFileSync(join(proj, 'package.json'), JSON.stringify({ version: '2026.7.1' }));
      r = run();
      expect(r.stdout).toContain('seed-continues');
      expect(readFileSync(calls, 'utf8')).toContain('plugins install @openclaw/brave-plugin@2026.9.6 --force');
      // Already the baked version: left alone.
      writeFileSync(join(proj, 'package.json'), JSON.stringify({ version: '2026.9.6' })); writeFileSync(calls, '');
      r = run();
      expect(r.stdout).toContain('seed-continues'); expect(readFileSync(calls, 'utf8')).toBe('');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('an agent with a Brave key gets the plugin installed on a volume that has none, and a failed install ends the seed (HB-1597)', () => {
    const home = readerHome('hb-seed-');
    try {
      const opt = join(home, 'opt'); mkdirSync(join(opt, 'plugins/brave/node_modules/@openclaw/brave-plugin'), { recursive: true });
      writeFileSync(join(opt, 'plugins/brave/node_modules/@openclaw/brave-plugin/package.json'), JSON.stringify({ version: '2026.9.8' }));
      const bin = fixtureBin(home); const calls = join(home, 'calls'); writeFileSync(calls, '');
      const proj = join(home, '.openclaw/npm/projects/openclaw-brave-plugin-ab12__openclaw-generation__g-1/node_modules/@openclaw/brave-plugin');
      // A stand-in openclaw: it says what it was asked, and installs the version asked for unless told to fail.
      writeFileSync(join(bin, 'openclaw'), `#!/bin/sh
echo "$*" >> ${shellWord(calls)}
[ -f ${shellWord(join(home, 'install-fails'))} ] && { echo "npm error: cache miss"; exit 1; }
mkdir -p ${shellWord(proj)}
V=$(echo "$3" | sed 's/.*@//')
printf '{"version":"%s"}' "$V" > ${shellWord(join(proj, 'package.json'))}
echo "Installed plugin: brave"
`, { mode: 0o755 });
      for (const tool of ['node', 'ls', 'tail', 'mkdir', 'sed']) {
        symlinkSync(systemTool(tool), join(bin, tool));
      }
      const cmds = buildConfigCommands({ ...base, pluginInstall: 'npm', bakedPlugins: ['duckduckgo', 'brave'], needsBrave: true });
      const cmd = cmds.find((c) => c.rawShell?.includes('@openclaw/brave-plugin@$V'))!;
      // Needed, so not optional and not swallowed; after the npm cache is set; nothing of a key in it.
      expect(cmd.optional).toBeUndefined();
      expect(cmd.rawShell!.trimEnd().endsWith('|| true')).toBe(false);
      expect(cmd.rawShell).not.toMatch(/BRAVE_API_KEY/);
      expect(cmds.indexOf(cmd)).toBeGreaterThan(cmds.findIndex((c) => c.rawShell?.includes('hb-npm-cache')));
      const line = cmd.rawShell!.replaceAll('/opt/hatchabot', () => './opt').replaceAll('/home/node', () => '.');
      const run = () => spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${line}\necho seed-continues`], { ...readerOptions(home), env: scriptEnv(home, bin) });
      // A volume that never had Brave: installed, at the baked version.
      let r = run();
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('seed-continues');
      expect(readFileSync(calls, 'utf8')).toBe('plugins install @openclaw/brave-plugin@2026.9.8 --force --accept-capabilities --acknowledge-install-policy-warning --pin\n');
      // Now the baked version: left alone, on every later rebuild.
      writeFileSync(calls, '');
      r = run();
      expect(r.stdout).toContain('seed-continues'); expect(readFileSync(calls, 'utf8')).toBe('');
      // An older copy: moved to the baked version.
      writeFileSync(join(proj, 'package.json'), JSON.stringify({ version: '2026.7.1' }));
      r = run();
      expect(r.stdout).toContain('seed-continues');
      expect(readFileSync(calls, 'utf8')).toContain('plugins install @openclaw/brave-plugin@2026.9.8 --force');
      // An install that does not leave the baked version there: the seed ends, and says what and what to do.
      rmSync(join(home, '.openclaw'), { recursive: true, force: true }); writeFileSync(join(home, 'install-fails'), ''); writeFileSync(calls, '');
      r = run();
      expect(r.status).not.toBe(0);
      expect(r.stdout).not.toContain('seed-continues');
      expect(r.stderr).toContain('The Brave search plugin (2026.9.8) could not be installed');
      expect(readFileSync(calls, 'utf8')).toContain('plugins install @openclaw/brave-plugin@2026.9.8');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
  it('without a Brave key nothing is installed on a volume that never had it; an image without Brave or a link image installs none either way', () => {
    const without = buildConfigCommands({ ...base, pluginInstall: 'npm', bakedPlugins: ['duckduckgo', 'brave'] }).find((c) => c.rawShell?.includes('brave-plugin'))!;
    expect(without.rawShell).toMatch(/^if ls [^;]*openclaw-brave-plugin-\*/);
    expect(without.optional).toBe(true);
    expect(without.rawShell!.trimEnd().endsWith('|| true')).toBe(false);
    expect(buildConfigCommands({ ...base, pluginInstall: 'npm', bakedPlugins: ['duckduckgo'], needsBrave: true }).some((c) => c.rawShell?.includes('brave-plugin'))).toBe(false);
    expect(buildConfigCommands({ ...base, openclawVersion: '2026.7.1-2', bakedPlugins: ['brave'], needsBrave: true }).some((c) => c.rawShell?.includes('brave-plugin'))).toBe(false);
  });
  it('a link image (2026.7, or absent label) links as before', () => {
    const cmds = buildConfigCommands({ ...base, openclawVersion: '2026.7.1-2', channelPlugins: ['slack'], slack });
    expect(cmds.some((c) => c.argv.includes('--link') && c.argv.join(' ').includes('slack'))).toBe(true);
    expect(cmds.some((c) => c.rawShell?.includes('hb-npm-cache'))).toBe(false);
  });
});

describe('command owners (2026-09-29)', () => {
  it('names the Hatchabot owner as OpenClaw\'s command owner, as an array in the batch', () => {
    const tg = ['7', '0', '0', '1'].join('');
    const raw = buildConfigCommands({ agentId: 'a1', model: 'm', authMode: 'api-key', commandOwners: [`telegram:${tg}`] });
    const set = raw.find((c) => c.argv[2] === 'commands.ownerAllowFrom')!;
    expect(set.argv[3]).toBe(JSON.stringify([`telegram:${tg}`]));
    // After batching it is either in a batch (as an array) or a single set (the JSON text).
    const out = batchConfigCommands(raw);
    const inBatch = out.filter((c) => c.argv.includes('--batch-json'))
      .flatMap((c) => JSON.parse(c.argv[3]!) as Array<{ path: string; value: unknown }>)
      .find((e) => e.path === 'commands.ownerAllowFrom');
    const single = out.find((c) => c.argv[2] === 'commands.ownerAllowFrom');
    expect(inBatch ? inBatch.value : JSON.parse(single!.argv[3]!)).toEqual([`telegram:${tg}`]);
  });
  it('leaves the key alone when not given', () => {
    const raw = buildConfigCommands({ agentId: 'a1', model: 'm', authMode: 'api-key' });
    expect(raw.some((c) => c.argv[2] === 'commands.ownerAllowFrom')).toBe(false);
  });
});

// 2026-09-30: "keys never on a command line other users could read". A
// process's argv is world-readable through /proc; the seed put bot tokens,
// the gateway token and the ops key on `openclaw config set --batch-json`.
describe('seed lines keep secrets off command lines', () => {
  // Built at run time: nothing here should look like a real credential.
  const BOT = ['made', 'up', 'bot', 'secret'].join('-');
  const GW = '1234567890'.repeat(3);
  const OPS = ['made', 'up', 'ops', 'secret'].join('-');
  const SETUP = ['made', 'up', 'setup', 'secret'].join('-');
  const patch = {
    agentId: 'todo', model: 'm', authMode: 'setup-token' as const, openclawVersion: '2026.9.6', gatewayToken: GW, setupToken: SETUP,
    telegram: { accountId: 'todo_bot', botToken: BOT, dmPolicy: 'pairing' as const, allowFrom: ['42'] },
    ops: { mcpUrl: 'http://10.0.0.1:1/mcp', token: OPS },
  };

  it('the ops key goes in as a config set (the entry `mcp set` wrote), so it batches', () => {
    const raw = buildConfigCommands(patch as never);
    expect(raw.some((c) => c.argv[0] === 'mcp')).toBe(false);
    const set = raw.find((c) => c.argv[2] === 'mcp.servers.hatchabot')!;
    expect(set.sensitive).toBe(true);
    expect(JSON.parse(set.argv[3]!)).toEqual({ url: 'http://10.0.0.1:1/mcp', transport: 'streamable-http', headers: { Authorization: `Bearer ${OPS}` } });
  });

  it('every sensitive command renders with no secret outside a builtin; plain ones are unchanged', () => {
    const cmds = batchConfigCommands(buildConfigCommands(patch as never));
    for (const c of cmds) {
      const line = seedInvocation(c);
      if (!c.sensitive) {
        if (!c.rawShell && !c.stdin) expect(line.startsWith('openclaw ')).toBe(true);
        continue;
      }
      // What reaches `openclaw` itself: the words after the last builtin.
      const call = line.slice(line.lastIndexOf('openclaw '));
      for (const secret of [BOT, GW, OPS, SETUP]) expect(call.split('||')[0]).not.toContain(secret);
    }
    // The batch with the tokens really is a batch-file run now.
    expect(cmds.filter((c) => c.sensitive && !c.stdin).every((c) => seedInvocation(c).includes('--batch-file "/proc/$BASHPID/fd/3"'))).toBe(true);
  });

  it('runs: openclaw gets only a file path, the file holds the batch, and it is gone after — success or failure', () => {
    const home = readerHome('hb-seed-');
    const cleanup = [home];
    try {
      const bin = fixtureBin(home, cleanup);
      const tools = fixtureToolPath(bin, []);
      mkdirSync(join(home, 'tmp'));
      writeFileSync(join(home, 'openclaw.cjs'), `
const fs = require('node:fs');
const argv = process.argv.slice(2), file = argv[3];
const entry = { argv, batch: JSON.parse(fs.readFileSync(file, 'utf8')), links: fs.statSync(file).nlink };
fs.appendFileSync('calls', JSON.stringify(entry) + '\\n');
if (fs.existsSync('kill-writer')) {
  if (file !== '/proc/' + process.ppid + '/fd/3') throw new Error('Unexpected fixture writer');
  fs.writeFileSync('killed-path', file);
  process.kill(process.ppid, 'SIGKILL');
}
if (fs.existsSync('fail')) process.exit(3);
`);
      const cmds = batchConfigCommands(buildConfigCommands(patch as never)).filter(c => c.sensitive && !c.stdin);
      expect(cmds.length).toBeGreaterThan(0);
      const script = cmds.map(seedInvocation).join('\n')
        .replaceAll('/usr/local/bin/node /usr/local/bin/openclaw', '"$FIXTURE_NODE" openclaw.cjs')
        .replaceAll('/tmp/hb-config.', './tmp/hb-config.');
      writeFileSync(join(home, 'seed.sh'), `set -euo pipefail\n${script}\necho seed-continues\n`, { mode: 0o600 });
      const run = () => spawnSync('/bin/bash', ['seed.sh'], { ...readerOptions(home), timeout: 5000, killSignal: 'SIGKILL',
        env: scriptEnv(home, tools, { FIXTURE_NODE: process.execPath, TMPDIR: join(home, 'missing') }) });
      const result = run();
      expect(result.stdout, result.stderr).toContain('seed-continues');
      const calls = readFileSync(join(home, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      for (const { argv, links } of calls) {
        expect(argv).toEqual(['config', 'set', '--batch-file', expect.stringMatching(/^\/proc\/\d+\/fd\/3$/), '--replace']);
        expect(links).toBe(0);
      }
      const written = calls.flatMap(c => c.batch);
      expect(JSON.stringify(written)).toContain(BOT);
      expect(written.find(e => e.path === 'gateway.auth.token')?.value).toBe(GW);
      expect(written.find(e => e.path === 'mcp.servers.hatchabot')?.value).toMatchObject({ headers: { Authorization: `Bearer ${OPS}` } });
      // A failing set ends the seed (set -e) and still leaves no file behind.
      writeFileSync(join(home, 'fail'), '');
      expect(run()).toMatchObject({ status: 3, stdout: '' });
      rmSync(join(home, 'fail'));
      writeFileSync(join(home, 'kill-writer'), '');
      expect(run().status).toBe(137);
      expect(existsSync(readFileSync(join(home, 'killed-path'), 'utf8'))).toBe(false);
      expect(readdirSync(join(home, 'tmp'))).toEqual([]);
    } finally { for (const dir of cleanup) rmSync(dir, { recursive: true, force: true }); }
  });

  it('a single sensitive set becomes a one-entry batch with the value parsed as the plain form would', () => {
    const line = seedInvocation({ argv: ['config', 'set', 'gateway.auth', '{"mode":"password","password":"p"}'], sensitive: true });
    const json = /printf %s '([^']*)'/.exec(line)![1]!;
    expect(JSON.parse(json)).toEqual([{ path: 'gateway.auth', value: { mode: 'password', password: 'p' } }]);
    // Not a plain set (another flag): left as it was rather than guessed at.
    expect(seedInvocation({ argv: ['config', 'set', 'x', 'y', '--strict-json'], sensitive: true })).toBe("openclaw 'config' 'set' 'x' 'y' '--strict-json'");
  });
});
