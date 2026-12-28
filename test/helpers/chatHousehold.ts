import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, onTestFinished } from 'vitest';
import { CompositeTelegramProvisioner } from '../../src/channels/composite.js';
import type { ChannelConnector } from '../../src/channels/connector.js';
import { TelegramManualProvisioner } from '../../src/channels/telegramManual.js';
import { TelegramPoolProvisioner } from '../../src/channels/telegramPool.js';
import { buildConfigCommands } from '../../src/openclaw/configWriter.js';
import { createKnocks } from '../../src/orchestrator/channels/knocks.js';
import { forgetDmPolicy } from '../../src/orchestrator/coordination/dmPolicyMemo.js';
import { knocking } from './knocking.js';
import { onCommand, onShell } from './modelCommands.js';
import { testWorld } from './testWorld.js';
import { until } from './until.js';
import '../support/world.js'; // its short waits for a runtime to settle

const HOME = '/home/node/.openclaw';
export const MARIA = 'o'; // the machine's owner
export type App = 'telegram' | 'discord' | 'slack';
export const FAMILY_GROUP = '-1001234567890';

/** One bot by its tokens, and another (on Slack, in another workspace) by tokens that end in 2. */
const connector = (kind: 'discord' | 'slack', label: string, accountId: string): ChannelConnector => ({
  kind, label, fields: [], secretValue: (c) => JSON.stringify(c), credsFromSecret: (secret) => JSON.parse(secret),
  verify: async (creds) => ({ accountId: creds.botToken?.endsWith('2') ? `${accountId.slice(0, -1)}2` : accountId, displayName: '@Garden Helper', deepLink: 'https://chat.example/bot', warnings: [],
    settings: { botName: 'Garden Helper', servers: [{ id: kind === 'discord' ? '100000000000000001' : 'C0GARDEN1', name: 'Home' }] } }),
});

/**
 * A household whose agents are in chat apps, for tests of who a bot answers. The app's own routes; each agent's volume
 * a real folder, on which Hatchabot's scripts for the config and OpenClaw's pairing store run for real; a build that
 * writes the chat apps' settings there and forgets the old approvals, as its seed does; and OpenClaw, which answers
 * from those files (`dm`, `inGroup`).
 */
export async function chatHousehold() {
  const { db, store, provider, secrets, f, register } = testWorld({ localOwner: MARIA });
  await secrets.put('ai/p1', 'made-up');
  store.insertAIProfile({ id: 'p1', ownerId: MARIA, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' });
  // Telegram: every made-up token `<n>:…` is the bot @bot_<n>_bot.
  const telegram = (async (input: string | URL | Request) => {
    const [, token, method] = /\/bot([^/]+)\/(\w+)/.exec(String(input))!;
    return new Response(JSON.stringify({ ok: true, result: method === 'getMe' ? { username: `bot_${token!.split(':')[0]}_bot`, first_name: 'A bot' } : method === 'getUpdates' ? [] : true }));
  }) as typeof fetch;
  const pool = new TelegramPoolProvisioner(db, secrets, { fetchImpl: telegram, renameBackoffMs: [] });
  const connectors = { discord: connector('discord', 'Discord', '1234567890123456789'), slack: connector('slack', 'Slack', 'U0GARDEN1') };
  const routes = await register({ channel: new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(secrets)), oauthFetch: telegram, connectors });

  const root = mkdtempSync(join(tmpdir(), 'chat-household-'));
  onTestFinished(async () => { await routes.stop(); await f.close(); rmSync(root, { recursive: true, force: true }); });
  const dirs = new Map<string, string>(); // each volume, by its runtime
  const volume = (ref: string) => {
    let dir = dirs.get(ref);
    if (!dir) {
      dirs.set(ref, dir = join(root, String(dirs.size)));
      mkdirSync(join(dir, 'state'), { recursive: true });
      const made = new Database(join(dir, 'state', 'openclaw.sqlite'));
      made.exec(`CREATE TABLE channel_pairing_requests (channel_key TEXT, account_id TEXT, request_id TEXT, code TEXT, created_at TEXT, last_seen_at TEXT, meta_json TEXT);
        CREATE TABLE channel_pairing_allow_entries (channel_key TEXT, account_id TEXT, entry TEXT, sort_order INTEGER, updated_at INTEGER, PRIMARY KEY (channel_key, account_id, entry));`);
      made.close();
    }
    return dir;
  };
  const cfg = (ref: string) => {
    const file = join(volume(ref), 'openclaw.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  };
  const run = (ref: string, script: string) => {
    try { return { code: 0, stderr: '', stdout: execFileSync('sh', ['-c', script.replaceAll(HOME, volume(ref))], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) }; }
    catch (err) { return { code: (err as { status?: number }).status ?? 1, stdout: '', stderr: 'failed' }; }
  };
  const onVolume = provider.execShellOnVolume.bind(provider);
  onShell(provider, provider.execShell.bind(provider), {
    volume: async (ref, script) => /openclaw\.json|channel_pairing/.test(script) ? run(ref, script) : onVolume(ref, script),
  });
  const provision = provider.provision.bind(provider);
  provider.provision = async (spec) => {
    const made = await provision(spec);
    const now = cfg(made.runtimeRef);
    const commands = buildConfigCommands(spec.workspace!.configPatch);
    for (const { argv } of commands) {
      if (argv[0] !== 'config' || argv[1] !== 'set' || !argv[2]!.startsWith('channels.')) continue;
      const parts = argv[2]!.split('.');
      let at = now;
      for (const key of parts.slice(0, -1)) at = at[key] ??= {};
      at[parts.at(-1)!] = (() => { try { return JSON.parse(argv[3]!); } catch { return argv[3]; } })();
    }
    writeFileSync(join(volume(made.runtimeRef), 'openclaw.json'), JSON.stringify(now));
    for (const { rawShell } of commands) {
      if (rawShell?.includes('channel_pairing') && run(made.runtimeRef, rawShell).code !== 0) throw new Error('the seed failed');
    }
    return made;
  };

  const refOf = (id: string) => store.getAgent(id)!.runtimeRef!;
  const approvals = <T>(ref: string, fn: (db: Database.Database) => T): T => {
    const state = new Database(join(volume(ref), 'state', 'openclaw.sqlite'));
    try { return fn(state); } finally { state.close(); }
  };
  const account = (ref: string, app: App) => Object.entries(cfg(ref).channels[app].accounts)[0] as [string, { dmPolicy?: string; allowFrom?: string[] }];
  const requests: Array<{ app: App; id: string; code: string; meta: { username: string } }> = [];
  /**
   * Somebody writes to an agent's bot. The config's `allowFrom` lets a sender in; with the door on `pairing`, so does
   * what OpenClaw's own pairing approved before ("the runtime admits the UNION", members.ts), and anybody else gets a
   * pairing request. On `allowlist` they hear nothing.
   */
  const dm = (id: string, app: App, sender: string, name: string): 'answered' | 'asked' | 'silence' => {
    const ref = refOf(id), [acct, { dmPolicy, allowFrom }] = account(ref, app);
    if (allowFrom?.includes(sender)) return 'answered';
    if (dmPolicy !== 'pairing') return 'silence';
    if (approvals(ref, (state) => state.prepare('SELECT 1 FROM channel_pairing_allow_entries WHERE channel_key = ? AND account_id = ? AND entry = ?')
      .get(app, acct, sender))) return 'answered';
    requests.push({ app, id: sender, code: `CODE${sender.slice(-4)}`, meta: { username: name } });
    knocking(provider, requests);
    return 'asked';
  };
  /**
   * Somebody mentions the agent's bot in the family's Telegram group. Under the group policy `allowlist` a group is let
   * in only by its own entry or `*`, an empty map lets in none, and there only the people in the config's `allowFrom`
   * are answered, whatever the pairing approved. But a group named by its own id, with nobody in `allowFrom`, answers
   * everyone in it (2026.6.11, resolveChannelGroupPolicy and evaluateTelegramGroupPolicyAccess).
   */
  const inGroup = (id: string, sender: string): 'answered' | 'ignored' => {
    const { groupPolicy, groups } = cfg(refOf(id)).channels.telegram, listed = account(refOf(id), 'telegram')[1].allowFrom ?? [];
    const named = groups?.[FAMILY_GROUP];
    if (groupPolicy !== 'allowlist' || !(named ?? groups?.['*'])) return 'ignored';
    return listed.includes(sender) || (named && !listed.length) ? 'answered' : 'ignored';
  };
  onCommand(provider, (argv, ref) => {
    if (argv[0] !== 'pairing' || argv[1] !== 'approve') return;
    const i = requests.findIndex((r) => r.app === argv[2] && r.code === argv[3]);
    if (i < 0) return { code: 1, stdout: '', stderr: 'no such request' };
    const [{ app, id }] = requests.splice(i, 1) as [typeof requests[number]];
    approvals(ref, (state) => state.prepare('INSERT OR IGNORE INTO channel_pairing_allow_entries VALUES (?, ?, ?, 0, 0)').run(app, account(ref, app)[0], id));
    knocking(provider, requests);
    return { code: 0, stdout: 'ok', stderr: '' };
  });

  const ask = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
    const res = await f.inject({ method, url, headers: { 'x-hatchabot-owner': MARIA }, payload });
    expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
    return res.body ? res.json() : undefined;
  };
  let builds = 0;
  const start = provider.start.bind(provider);
  provider.start = async (ref) => { await start(ref); builds++; };
  /** A change that rebuilds the agent (or sets it up again), once it runs again. */
  const rebuiltBy = async (id: string, method: 'POST' | 'PATCH' | 'DELETE', path: string, payload: object = {}) => {
    const before = builds;
    const out = await ask(method, `/v1/agents/${id}${path}`, payload);
    await until('the agent to run again', () => builds > before && store.getAgent(id)!.state === 'RUNNING' && !store.activeOperationFor(id));
    return out;
  };
  /** A new agent, on a pool bot when one is free; with none, its owner goes on without Telegram. */
  const make = async (name: string) => {
    const { id } = await ask('POST', '/v1/agents', { name, aiProfileId: 'p1', hostId: 'h1' });
    await until(`${name} to run, or to ask for a bot`, () => store.getAgent(id)?.state === 'RUNNING' || store.getAgent(id)?.pendingAction);
    if (store.getAgent(id)!.state !== 'RUNNING') await ask('POST', `/v1/agents/${id}/channel-token`, { webOnly: true });
    await until(`${name} to run`, () => store.getAgent(id)?.state === 'RUNNING' && !store.activeOperationFor(id));
    return id as string;
  };
  const card = async (id: string, app: App) => (await ask('GET', `/v1/agents/${id}/channels`)).channels.find((c: { kind: string }) => c.kind === app);
  /** "Let them in" on a request, with the door open for as long as it takes: "Anyone can knock", then back to "Invite only". */
  const letIn = async (id: string, app: App, sender: string, name: string) => {
    await ask('POST', `/v1/agents/${id}/allow-knocks`, { on: true });
    expect(dm(id, app, sender, name)).toBe('asked');
    await ask('POST', `/v1/agents/${id}/pairing/approve`, { code: requests.at(-1)!.code, kind: app });
    await ask('POST', `/v1/agents/${id}/allow-knocks`, { on: false });
    expect(dm(id, app, sender, name)).toBe('answered');
    return store.listMemberships(id).find((m) => m.userId !== MARIA && m.status === 'active' && Object.values(store.memberIdentities(id, m.userId)).includes(sender))!.userId;
  };
  /** An agent's Telegram groups as an older release left them on its volume. */
  const leaveGroups = (id: string, groupPolicy: 'allowlist' | 'disabled', groups: object) => {
    const now = cfg(refOf(id));
    Object.assign(now.channels.telegram, { groupPolicy, groups });
    writeFileSync(join(volume(refOf(id)), 'openclaw.json'), JSON.stringify(now));
  };
  const said: string[] = []; // what the sweep writes on the agents' timelines
  const knocks = createKnocks({ store, providerFor: () => provider, trace: () => (event) => { said.push(event); }, opsPush: { waiting: async () => true }, knockCacheMs: 0, sweepEveryMs: 0 });
  /** The sweep the app runs every five minutes, on an app started a day later: what it wrote before is not remembered, and nobody is expected any more. */
  const sweep = async () => {
    for (const { id } of store.listAgents(MARIA)) { forgetDmPolicy(id); store.closePairingWindow(id); }
    await knocks.sweepPendingPairings();
  };
  return { store, provider, routes, ask, make, rebuiltBy, card, dm, inGroup, requests, letIn, leaveGroups, sweep, said, cfg: (id: string) => cfg(refOf(id)) };
}
