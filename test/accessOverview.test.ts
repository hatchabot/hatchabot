import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import { Store } from '../src/store/store.js';
import { MockProvider, importsTook } from '../src/providers/mockProvider.js';
import { registerRoutes } from '../src/api/routes.js';
import type { SecretStore } from '../src/secrets/secretStore.js';
import type { Agent } from '../src/domain/types.js';
import type { ExecResult } from '../src/providers/provider.js';
import { accessAlertOf, accessOverview, accessProbeScript, REPLACED_WHILE_CHECKED, verifyAgentAccess } from '../src/orchestrator/google/accessOverview.js';
import { noteFilesReplacing } from '../src/orchestrator/coordination/operations.js';
import { recordGoogleSeen, syncConnections } from '../src/orchestrator/google/googleConnections.js';
import { PAIRING_DB } from '../src/orchestrator/members/claim.js';
import { browserSteerers } from '../src/orchestrator/console/browserLogins.js';
import vm from 'node:vm';
import { telegramRefuses } from './support/telegramStandIn.js';
import nodePath from 'node:path';
import nodeCrypto from 'node:crypto';

/**
 * The access overview (docs/access-overview-design.md): what each agent can
 * reach, intended against last verified, pending removals, and the limits.
 * gog and the in-container probe are faked at the provider's execShell.
 */

class MemSecrets implements SecretStore {
  map = new Map<string, string>();
  async put(r: string, v: string) { this.map.set(r, v); }
  async get(r: string) { const v = this.map.get(r); if (v === undefined) throw new Error('missing'); return v; }
  async delete(r: string) { this.map.delete(r); }
}

const OWNER = 'user-owner';
const OTHER = 'user-other';
const H = { 'x-hatchabot-owner': OWNER };
const HO = { 'x-hatchabot-owner': OTHER };
// Made-up values, nothing shaped like a real credential.
const BOT_VALUE = 'fixture-bot-value-one';
const ENV_VALUE = 'fixture-env-value-one';
const REFRESH_VALUE = 'fixture-refresh-value';
const KEY_VALUE = 'fixture-deploy-key-text';
const hash16 = (t: string) => createHash('sha256').update(t).digest('hex').slice(0, 16);
const tgId = (n: number) => String(50_000 + n);

interface Inside {
  gog: string[] | null;
  channels: Record<string, { enabled: boolean; accounts: Record<string, { enabled: boolean; h: string | null }> }>;
  env: Record<string, boolean>;
  paths: Record<string, boolean>;
  admitted: Record<string, string[]>;
  probeFails?: boolean;
  /** Awaited before the runtime answers a shell line: a step held while the test changes the agent. */
  before?: (script: string) => Promise<void>;
  /** Run the real generated probe in an isolated VM against this made-up container instead of faking its output. */
  vm?: VmInside;
}

/** A made-up container for the real probe code: files by path, an error code per unreadable path, and node:sqlite. */
interface VmInside {
  files: Record<string, string>;
  dirs: Record<string, string[]>;
  /** A path whose read or stat fails with this code (EACCES, …). */
  fail?: Record<string, string>;
  /** The pairing store's rows, or the error opening it throws (node:sqlite unavailable, unreadable, …). */
  sqlite: Array<{ channel_key: string; entry: string }> | { throws: string } | { queryThrows: string };
}

const STATE = '/home/node/.openclaw';
/** Run the generated probe exactly as it would run in the container, in a VM with a fake fs and node:sqlite. */
function runProbeInVm(script: string, c: VmInside): string {
  const m = /^HB_ACCESS_PROBE=([A-Za-z0-9+/=]+) node -e '([^']*)'$/.exec(script);
  if (!m) throw new Error('probe script not in the expected form');
  const err = (code: string, p: string) => Object.assign(new Error(`${code}: ${p}`), { code });
  const check = (p: string) => { if (c.fail?.[p]) throw err(c.fail[p]!, p); };
  const fs = {
    readFileSync: (p: string) => { check(p); if (p in c.files) return c.files[p]; throw err('ENOENT', p); },
    readdirSync: (p: string) => { check(p); if (p in c.dirs) return c.dirs[p]; throw err('ENOENT', p); },
    statSync: (p: string) => { check(p); if (p in c.files || p in c.dirs) return { isFile: () => p in c.files }; throw err('ENOENT', p); },
    existsSync: (p: string) => { try { check(p); } catch { return false; } return p in c.files || p in c.dirs; },
  };
  const sqlite = {
    DatabaseSync: class {
      constructor() { if ('throws' in c.sqlite) throw err('ERR_SQLITE_ERROR', c.sqlite.throws); }
      prepare() {
        const s = c.sqlite;
        return { all: () => { if ('queryThrows' in s) throw err('ERR_SQLITE_ERROR', s.queryThrows); return s as Array<{ channel_key: string; entry: string }>; } };
      }
      close() {}
    },
  };
  const mods: Record<string, unknown> = { fs, path: nodePath, crypto: nodeCrypto, 'node:sqlite': sqlite };
  let out = '';
  vm.runInNewContext(m[2]!, {
    require: (n: string) => { if (!(n in mods)) throw new Error(`module ${n} not in the fake container`); return mods[n]; },
    process: { env: { HB_ACCESS_PROBE: m[1] }, stdout: { write: (x: string) => { out += x; return true; } } },
    Buffer,
  });
  return out;
}

async function world() {
  const store = new Store(new Database(':memory:'));
  const provider = new MockProvider();
  const secrets = new MemSecrets();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Household AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAIProfile({ id: 'p2', ownerId: OTHER, name: 'Other AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p2', createdAt: 'now' });
  const mk = async (id: string, ownerId: string, aiProfileId: string, name: string) => {
    store.insertAgent({ id, ownerId, name, slug: id, state: 'PROVISIONING', aiProfileId, hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as unknown as Agent);
    const { runtimeRef } = await provider.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} } as never);
    store.setAgentRuntimeRef(id, runtimeRef);
    store.setAgentState(id, 'RUNNING');
  };
  await mk('a1', OWNER, 'p1', 'Test Agent');
  await mk('b1', OTHER, 'p2', 'Other Agent');

  // What Hatchabot intends for a1: a Google account, a Telegram bot, a folder, a private repo, a variable, members.
  await secrets.put('google-oauth/client', JSON.stringify({ clientId: 'cid.example.org', clientSecret: 'FAKE-FIXTURE-VALUE' }));
  await secrets.put('connection/c1', REFRESH_VALUE);
  await secrets.put('connection/c2', REFRESH_VALUE);
  store.insertConnection({ id: 'c1', ownerId: OWNER, kind: 'google', email: 'mail@example.org', services: ['gmail'], secretRef: 'connection/c1' });
  store.insertConnection({ id: 'c2', ownerId: OWNER, kind: 'google', email: 'drive@example.org', services: ['drive'], secretRef: 'connection/c2' });
  store.attachConnection('a1', 'c1', true);
  await secrets.put('channel/a1/bot', BOT_VALUE);
  store.insertChannel({ id: 'ch1', agentId: 'a1', kind: 'telegram', accountId: 'TestAgentBot', secretRef: 'channel/a1/bot', deepLink: 'https://t.me/TestAgentBot', createdAt: 'now' } as never);
  store.insertDataSource({ id: 'd1', agentId: 'a1', kind: 'folder', access: 'ro', mountName: 'recipes', hostPath: '/srv/example/recipes', createdAt: 'now' } as never);
  await secrets.put('ds/d2', KEY_VALUE);
  store.insertDataSource({ id: 'd2', agentId: 'a1', kind: 'git', access: 'rw', mountName: 'notes', repoUrl: 'git@example.org:house/notes.git', secretRef: 'ds/d2', createdAt: 'now' } as never);
  await secrets.put('env/a1/SEARCH_KEY', ENV_VALUE);
  store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'SEARCH_KEY', secretRef: 'env/a1/SEARCH_KEY', createdAt: 'now' });
  store.insertMembership({ id: 'm0', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active' } as never);
  store.bindMembershipChannelUser('a1', OWNER, tgId(1));
  store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'u-sam', role: 'member', displayName: 'Sam', channelUserId: tgId(2), status: 'active' } as never);

  // What is inside a1's container, as gog and the probe would report it.
  const inside: Inside = {
    gog: ['mail@example.org'],
    channels: { telegram: { enabled: true, accounts: { TestAgentBot: { enabled: true, h: hash16(BOT_VALUE) } } } },
    env: { SEARCH_KEY: true },
    paths: { '/data/recipes': true, '/home/node/.openclaw/notes': true, '/home/node/.openclaw/.ssh/notes_deploy': true },
    admitted: { telegram: [tgId(1), tgId(2)] },
  };
  const scripts: string[] = [];
  provider.execShell = (async (_ref: string, script: string): Promise<ExecResult> => {
    scripts.push(script);
    await inside.before?.(script);
    if (script.includes('gog auth list')) {
      return inside.gog ? { code: 0, stdout: JSON.stringify({ accounts: inside.gog.map((email) => ({ email })) }), stderr: '' } : { code: 1, stdout: '', stderr: 'no gog' };
    }
    if (script.includes('gog auth remove')) {
      const email = /remove --force -- "([^"]+)"/.exec(script)![1]!;
      if (inside.gog) inside.gog = inside.gog.filter((e) => e !== email);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (script.includes('gog auth import')) {
      const email = /--email "([^"]+)"/.exec(script)![1]!;
      if (inside.gog && !inside.gog.includes(email)) inside.gog.push(email);
      return { code: 0, stdout: importsTook(script), stderr: '' };
    }
    if (script.startsWith('HB_ACCESS_PROBE=')) {
      if (inside.probeFails) return { code: 1, stdout: '', stderr: 'boom' };
      if (inside.vm) return { code: 0, stdout: runProbeInVm(script, inside.vm), stderr: '' };
      const input = JSON.parse(Buffer.from(/^HB_ACCESS_PROBE=([A-Za-z0-9+/=]+) /.exec(script)![1]!, 'base64').toString('utf8')) as { paths: string[]; env: string[] };
      return {
        code: 0, stderr: '',
        stdout: JSON.stringify({
          config: true, channels: inside.channels, admitted: inside.admitted, unread: { telegram: [], slack: [], discord: [] },
          env: Object.fromEntries(input.env.map((n) => [n, !!inside.env[n]])),
          paths: Object.fromEntries(input.paths.map((p) => [p, !!inside.paths[p]])),
        }),
      };
    }
    return { code: 0, stdout: '', stderr: '' };
  }) as typeof provider.execShell;

  const f = Fastify();
  await registerRoutes(f, {
    store, secrets, providers: new Map([['mock', provider]]),
    channel: { pool: { availableCount: () => 0, owns: () => false }, release: async () => {} } as never,
    oauthFetch: telegramRefuses, // the bots' names on the agent list
  } as never);
  const deps = { store, secrets, provider };
  const rows = (a: string) => accessOverview(store, store.getAgent(a)!).groups.flatMap((g) => g.rows);
  const row = (a: string, kind: string, subject: string) => rows(a).find((r) => r.kind === kind && r.subject === subject);
  return { store, provider, secrets, f, inside, scripts, deps, rows, row };
}

afterEach(() => { vi.useRealTimers(); });

describe('Verify now records what is inside the running agent', () => {
  it('everything intended and found: ✓ with a time, nothing to raise', async () => {
    const w = await world();
    const r = await verifyAgentAccess(w.deps, 'a1');
    expect(r.status).toBe('checked');
    for (const [kind, subject] of [['google', 'mail@example.org'], ['telegram', 'TestAgentBot'], ['folder', '/data/recipes'], ['repo', 'notes'], ['repo-key', 'notes'], ['env', 'SEARCH_KEY'], ['person', OWNER], ['person', 'u-sam']]) {
      const x = w.row('a1', kind!, subject!);
      expect(x, `${kind} ${subject}`).toBeDefined();
      expect(x!.verified.status, `${kind} ${subject}`).toBe('present');
      expect(x!.verified.at).toBeTruthy();
      expect(x!.mismatch).toBeUndefined();
    }
    const ov = accessOverview(w.store, w.store.getAgent('a1')!);
    expect(ov.summary.mismatches).toBe(0);
    expect(ov.checkedAt).toBeTruthy();
    expect(accessAlertOf(ov)).toBeUndefined();
    // The limits are said in words.
    expect(ov.notChecked.join(' ')).toMatch(/saved for itself in its workspace/);
  });

  it('the probe carries only paths and names in, and no secret: the token is compared by a hash computed inside', async () => {
    const w = await world();
    await verifyAgentAccess(w.deps, 'a1');
    const probe = w.scripts.find((s) => s.startsWith('HB_ACCESS_PROBE='))!;
    for (const secret of [BOT_VALUE, ENV_VALUE, REFRESH_VALUE, KEY_VALUE, hash16(BOT_VALUE)]) expect(probe).not.toContain(secret);
    const input = JSON.parse(Buffer.from(/^HB_ACCESS_PROBE=([A-Za-z0-9+/=]+) /.exec(probe)![1]!, 'base64').toString('utf8'));
    expect(input).toEqual({ paths: ['/data/recipes', '/home/node/.openclaw/notes', '/home/node/.openclaw/.ssh/notes_deploy'], env: ['SEARCH_KEY'] });
    // The script itself never prints a value: only hash prefixes, booleans and ids.
    expect(accessProbeScript({ paths: [], env: [] })).toContain('digest("hex").slice(0,16)');
    expect(accessProbeScript({ paths: [], env: [] })).not.toMatch(/process\.env\[n\]\b(?!\))/);
  });

  it('counts the people a Slack channel or Discord server still admits by its users list (review, 2026-10-22)', () => {
    const cfg = { channels: {
      discord: { accounts: { hatchabot: {} }, guilds: { fixture: { users: ['700000000000000001'] } } },
      slack: { accounts: { hatchabot: {} }, channels: { C0FIXTURE: { users: ['U0FIXTURE1'] } } },
      telegram: { channels: { ignored: { users: ['1'] } } },
    } };
    const out = JSON.parse(runProbeInVm(accessProbeScript({ paths: [], env: [] }), { files: { [`${STATE}/openclaw.json`]: JSON.stringify(cfg) }, dirs: {}, sqlite: [] }));
    expect(out.admitted.discord).toEqual(['700000000000000001']);
    expect(out.admitted.slack).toEqual(['U0FIXTURE1']);
    expect(out.admitted.telegram).toBeUndefined();
    expect(out.unread).toEqual({ telegram: [], slack: [], discord: [] });
  });

  it('a chat app or account turned off admits nobody: its lists are not counted (review, 2026-10-22, B40)', () => {
    const cfg = { channels: {
      telegram: { enabled: false, allowFrom: [tgId(1)], accounts: { hatchabot: { allowFrom: [tgId(2)] } } },
      discord: { accounts: { hatchabot: { enabled: false, allowFrom: ['700000000000000001'] }, other: { allowFrom: ['700000000000000002'] } } },
      slack: { accounts: { hatchabot: { allowFrom: ['U0FIXTURE1'] } } },
    } };
    const out = JSON.parse(runProbeInVm(accessProbeScript({ paths: [], env: [] }), {
      files: {
        [`${STATE}/openclaw.json`]: JSON.stringify(cfg),
        [`${STATE}/credentials/telegram-hatchabot-allowFrom.json`]: JSON.stringify({ allowFrom: [tgId(3)] }),
        [`${STATE}/credentials/discord-hatchabot-allowFrom.json`]: JSON.stringify({ allowFrom: ['700000000000000003'] }),
        [`${STATE}/credentials/discord-other-allowFrom.json`]: JSON.stringify({ allowFrom: ['700000000000000004'] }),
        [`${STATE}/state/openclaw.sqlite`]: '',
      },
      dirs: { [`${STATE}/credentials`]: ['telegram-hatchabot-allowFrom.json', 'discord-hatchabot-allowFrom.json', 'discord-other-allowFrom.json'] },
      sqlite: [{ channel_key: 'telegram', entry: tgId(4) }, { channel_key: 'slack', entry: 'U0FIXTURE2' }],
    }));
    expect(out.admitted.telegram).toBeUndefined();
    expect(out.admitted.discord).toEqual(['700000000000000002', '700000000000000004']);
    expect(out.admitted.slack).toEqual(['U0FIXTURE1', 'U0FIXTURE2']);
    expect(out.channels.telegram.enabled).toBe(false);
    expect(out.channels.discord.accounts.hatchabot.enabled).toBe(false);
  });

  it('a Discord or Slack bot running another token is found, each compared as it is stored (review, 2026-10-22, B31)', async () => {
    const w = await world();
    const slack = { botToken: 'fixture-slack-bot-value', appToken: 'fixture-slack-app-value' };
    await w.deps.secrets.put('channel/a1/slack', JSON.stringify(slack));
    await w.deps.secrets.put('channel/a1/discord', 'fixture-discord-value');
    w.store.insertChannel({ id: 'ch2', agentId: 'a1', kind: 'slack', accountId: 'hatchabot', secretRef: 'channel/a1/slack', deepLink: 'https://slack.example/x', createdAt: 'now' } as never);
    w.store.insertChannel({ id: 'ch3', agentId: 'a1', kind: 'discord', accountId: 'hatchabot', secretRef: 'channel/a1/discord', deepLink: 'https://discord.example/x', createdAt: 'now' } as never);
    w.inside.channels.slack = { enabled: true, accounts: { hatchabot: { enabled: true, h: hash16(slack.botToken) } } };
    w.inside.channels.discord = { enabled: true, accounts: { hatchabot: { enabled: true, h: hash16('fixture-discord-value') } } };
    await verifyAgentAccess(w.deps, 'a1');
    // The same bots: nothing differs (a Slack secret is JSON; its botToken is what the account holds).
    expect(w.row('a1', 'slack', 'hatchabot')!.mismatch).toBeUndefined();
    expect(w.row('a1', 'discord', 'hatchabot')!.mismatch).toBeUndefined();
    w.inside.channels.slack.accounts.hatchabot!.h = hash16('another-slack-value');
    w.inside.channels.discord.accounts.hatchabot!.h = hash16('another-discord-value');
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.row('a1', 'slack', 'hatchabot')).toMatchObject({ intended: true, mismatch: 'differs' });
    expect(w.row('a1', 'discord', 'hatchabot')).toMatchObject({ intended: true, mismatch: 'differs' });
  });

  it('finds what it should not have: a connection not attached, another bot, a different token, a removed variable, a removed member', async () => {
    const w = await world();
    await verifyAgentAccess(w.deps, 'a1'); // a first check records SEARCH_KEY present
    w.store.deleteAgentEnv('a1', 'e1'); // removed in Hatchabot; the running container still has it
    w.store.revokeMembership('a1', 'u-sam');
    w.inside.gog = ['mail@example.org', 'drive@example.org', 'self@example.org'];
    w.inside.channels.telegram!.accounts = { TestAgentBot: { enabled: true, h: hash16('another-value') }, OldBot: { enabled: true, h: null } };
    w.inside.paths['/data/recipes'] = false;
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.row('a1', 'google', 'drive@example.org')).toMatchObject({ intended: false, managed: true, mismatch: 'extra' });
    // An account the agent added itself: shown, not managed, not an alert.
    expect(w.row('a1', 'google', 'self@example.org')).toMatchObject({ intended: false, managed: false });
    expect(w.row('a1', 'google', 'self@example.org')!.mismatch).toBeUndefined();
    expect(w.row('a1', 'telegram', 'TestAgentBot')).toMatchObject({ intended: true, mismatch: 'differs' });
    expect(w.row('a1', 'telegram', 'OldBot')).toMatchObject({ intended: false, mismatch: 'extra' });
    expect(w.row('a1', 'env', 'SEARCH_KEY')).toMatchObject({ intended: false, mismatch: 'extra' });
    expect(w.row('a1', 'person', 'u-sam')).toMatchObject({ intended: false, mismatch: 'extra' });
    expect(w.row('a1', 'folder', '/data/recipes')).toMatchObject({ intended: true, mismatch: 'missing' });
    const al = accessAlertOf(accessOverview(w.store, w.store.getAgent('a1')!))!;
    expect(al.line).toMatch(/drive@example\.org: still there/);
    expect(al.line).toMatch(/a different bot token is running/);
    expect(al.line).not.toMatch(/self@example\.org/); // not Hatchabot's to judge
    expect(al.line).not.toMatch(/recipes/); // missing is ⚠ in the section, not an alert
  });

  it('people OpenClaw admits with no member in Hatchabot show as not managed', async () => {
    const w = await world();
    w.inside.admitted = { telegram: [tgId(1), tgId(2), tgId(7), tgId(8)] };
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.row('a1', 'person-unknown', 'telegram')).toMatchObject({ managed: false, label: '2 other people on Telegram' });
  });

  it('a door open to everybody is "anyone", never counted as one other person (HB-1201)', async () => {
    const w = await world();
    w.inside.admitted = { telegram: [tgId(1), tgId(2), '*'] };
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.row('a1', 'person-unknown', 'telegram')).toMatchObject({ managed: false, label: 'Anyone on Telegram', note: expect.stringMatching(/open to everybody/) });
    // Who could steer its browser says the same.
    expect(browserSteerers(w.store, w.store.getAgent('a1')!)).toContain('anyone on Telegram, let in inside OpenClaw itself');
    expect(browserSteerers(w.store, w.store.getAgent('a1')!).join(' ')).not.toMatch(/other person/);
    // Closed again to its list: a count once more.
    w.inside.admitted = { telegram: [tgId(1), tgId(2), tgId(7)] };
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.row('a1', 'person-unknown', 'telegram')).toMatchObject({ label: '1 other person on Telegram' });
  });

  it('a member\'s id is looked for only on the chat apps it is on now: web-only, nothing is "not found" (no false ⚠)', async () => {
    const w = await world();
    w.store.deleteChannelForAgent('a1', 'all');
    expect(w.store.listChannelsForAgent('a1')).toEqual([]);
    w.inside.admitted = {};
    w.inside.channels = {};
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.row('a1', 'person', OWNER)!.mismatch).toBeUndefined();
    expect(w.row('a1', 'person', OWNER)!.verified.status).toBe('unknown');
  });

  it('not checkable: stopped, asleep, or its machine not answering — the last results and their times stay', async () => {
    const w = await world();
    await verifyAgentAccess(w.deps, 'a1');
    const before = w.row('a1', 'google', 'mail@example.org')!.verified;
    w.store.setAgentState('a1', 'STOPPED');
    expect(await verifyAgentAccess(w.deps, 'a1')).toEqual({ status: 'not-checkable', reason: 'it is stopped — start it to check' });
    w.store.setAgentState('a1', 'RUNNING');
    (w.provider as unknown as { reachable: () => Promise<boolean> }).reachable = async () => false;
    expect(await verifyAgentAccess(w.deps, 'a1')).toEqual({ status: 'not-checkable', reason: 'its machine is asleep or offline' });
    expect(w.row('a1', 'google', 'mail@example.org')!.verified).toEqual(before);
  });

  it('an agent moved, rebuilt or stopped while it is looked into: nothing found there is kept, and it says so (HB-0967)', async () => {
    /** A verification held at `step` (gog's list or the probe) while `change` happens to the agent. */
    const heldWhile = async (step: 'gog auth list' | 'HB_ACCESS_PROBE=', change: (w: Awaited<ReturnType<typeof world>>) => void) => {
      const w = await world();
      await verifyAgentAccess(w.deps, 'a1');
      // What the old container answers: the account still there, and the variable gone.
      w.inside.env = {};
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let reached = false;
      w.inside.before = async (script) => { if (script.includes(step)) { reached = true; await held; } };
      const verifying = verifyAgentAccess(w.deps, 'a1');
      await vi.waitFor(() => expect(reached).toBe(true));
      change(w);
      // Newer evidence, from the agent as it is now.
      w.store.recordAccessCheck('a1', 'google', 'mail@example.org', false, 'gone 2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z');
      release();
      expect(await verifying).toEqual({ status: 'not-checkable', reason: REPLACED_WHILE_CHECKED });
      expect(w.row('a1', 'google', 'mail@example.org')!.verified).toMatchObject({ status: 'absent', at: '2026-11-20T00:00:00.000Z' });
      expect(w.row('a1', 'env', 'SEARCH_KEY')!.verified.status).toBe('present');
    };
    await heldWhile('gog auth list', (w) => w.store.setAgentRuntimeRef('a1', 'mock://a1-rebuilt'));
    await heldWhile('HB_ACCESS_PROBE=', (w) => w.store.setAgentRuntimeRef('a1', 'mock://a1-rebuilt'));
    await heldWhile('HB_ACCESS_PROBE=', (w) => {
      w.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'remote', provider: 'mock', name: 'laptop', settings: {}, createdAt: 'now' } as never);
      w.store.setAgentHost('a1', 'h2');
    });
    await heldWhile('gog auth list', (w) => w.store.setAgentState('a1', 'STOPPED'));
    // A rebuild keeps the runtime's name: the count its take moves is what tells (provisioning/rebuild.ts rebuildAgent, HB-1491).
    await heldWhile('HB_ACCESS_PROBE=', () => { noteFilesReplacing('a1'); });
    // Nothing changed meanwhile: what it found is kept.
    const w = await world();
    w.inside.env = {};
    expect(await verifyAgentAccess(w.deps, 'a1')).toMatchObject({ status: 'checked' });
    expect(w.row('a1', 'env', 'SEARCH_KEY')!.verified.status).toBe('absent');
  });

  it('half a check: gog answers, the probe does not — Google is recorded, the rest is said to be skipped', async () => {
    const w = await world();
    w.inside.probeFails = true;
    const r = await verifyAgentAccess(w.deps, 'a1');
    expect(r).toMatchObject({ status: 'checked' });
    expect((r as { skipped?: string[] }).skipped?.join(' ')).toMatch(/could not read inside it/);
    expect(w.row('a1', 'google', 'mail@example.org')!.verified.status).toBe('present');
    expect(w.row('a1', 'env', 'SEARCH_KEY')!.verified.status).toBe('unknown');
  });
});

describe('an admission source that cannot be read is no proof that nobody is admitted (#23)', () => {
  /** a1's container as the real probe sees it: a readable openclaw.json admitting the owner; the pairing store as given. */
  const container = (sqlite: VmInside['sqlite'], extra: Partial<VmInside> = {}): VmInside => ({
    files: {
      [`${STATE}/openclaw.json`]: JSON.stringify({ channels: { telegram: { accounts: { TestAgentBot: { enabled: true, botToken: BOT_VALUE, allowFrom: [tgId(1)] } } } } }),
      [PAIRING_DB]: '',
      '/data/recipes': '', '/home/node/.openclaw/notes': '', '/home/node/.openclaw/.ssh/notes_deploy': '',
      ...extra.files,
    },
    dirs: { ...extra.dirs }, // no credentials folder: no legacy allowlist files
    sqlite,
    ...(extra.fail ? { fail: extra.fail } : {}),
  });
  /** A revoked member OpenClaw still admits: the overview flags the extra access. */
  const revokedButAdmitted = async () => {
    const w = await world();
    await verifyAgentAccess(w.deps, 'a1');
    w.store.revokeMembership('a1', 'u-sam');
    w.inside.vm = container([{ channel_key: 'telegram', entry: tgId(2) }]);
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.row('a1', 'person', 'u-sam')).toMatchObject({ intended: false, mismatch: 'extra' });
    return w;
  };

  it('the pairing store cannot be opened (node:sqlite throws): the revoked member\'s warning stays', async () => {
    const w = await revokedButAdmitted();
    const before = w.row('a1', 'person', 'u-sam')!.verified;
    w.inside.vm = container({ throws: 'unable to open database file' });
    const r = await verifyAgentAccess(w.deps, 'a1');
    expect(r.status).toBe('checked');
    expect(w.row('a1', 'person', 'u-sam')).toMatchObject({ intended: false, mismatch: 'extra' });
    expect((r as { skipped?: string[] }).skipped?.join(' ')).toMatch(/people on telegram/);
    expect(w.row('a1', 'person', 'u-sam')!.verified).toEqual(before); // the finding and its time are kept
    expect(accessAlertOf(accessOverview(w.store, w.store.getAgent('a1')!))!.line).toMatch(/Sam: still there/);
    // The owner, admitted by the readable config, is still found.
    expect(w.row('a1', 'person', OWNER)!.verified.status).toBe('present');
  });

  it('a query error, an unreadable store or an unreadable allowlist file: the warning stays too', async () => {
    for (const vmInside of [
      container({ queryThrows: 'no such table: channel_pairing_allow_entries' }),
      container([], { fail: { [PAIRING_DB]: 'EACCES' } }),
      container([], { dirs: { [`${STATE}/credentials`]: ['telegram-default-allowFrom.json'] }, fail: { [`${STATE}/credentials/telegram-default-allowFrom.json`]: 'EACCES' } }),
      container([], { fail: { [`${STATE}/credentials`]: 'EACCES' } }),
      container([], { fail: { [`${STATE}/openclaw.json`]: 'EACCES' } }),
    ]) {
      const w = await revokedButAdmitted();
      w.inside.vm = vmInside;
      await verifyAgentAccess(w.deps, 'a1');
      expect(w.row('a1', 'person', 'u-sam'), JSON.stringify(vmInside.fail ?? vmInside.sqlite)).toMatchObject({ mismatch: 'extra' });
    }
  });

  it('the reason for an unreadable source never quotes the file (openclaw.json holds bot tokens)', async () => {
    const w = await revokedButAdmitted();
    w.inside.vm = container([], { files: { [`${STATE}/openclaw.json`]: `x"${BOT_VALUE}"` } }); // node's message would quote 'x"fixture-'
    const r = await verifyAgentAccess(w.deps, 'a1');
    const said = (r as { skipped?: string[] }).skipped?.join(' ') ?? '';
    expect(said).toMatch(/openclaw\.json: not valid JSON/);
    expect(said).not.toContain(BOT_VALUE.slice(0, 8));
    expect(w.row('a1', 'person', 'u-sam')).toMatchObject({ mismatch: 'extra' });
  });

  it('a channel-level allowFrom or groupAllowFrom, or an account\'s groupAllowFrom, still admits them: the warning stays (B017)', async () => {
    const tg = (extra: Record<string, unknown>, acct: Record<string, unknown> = {}) => JSON.stringify({ channels: { telegram: {
      ...extra, accounts: { TestAgentBot: { enabled: true, botToken: BOT_VALUE, allowFrom: [tgId(1)], ...acct } },
    } } });
    for (const cfg of [
      tg({ allowFrom: [tgId(2)] }),
      tg({ groupAllowFrom: [`telegram:${tgId(2)}`] }),
      tg({}, { groupAllowFrom: [tgId(2)] }),
    ]) {
      const w = await revokedButAdmitted();
      w.inside.vm = container([], { files: { [`${STATE}/openclaw.json`]: cfg } });
      await verifyAgentAccess(w.deps, 'a1');
      expect(w.row('a1', 'person', 'u-sam'), cfg).toMatchObject({ intended: false, mismatch: 'extra' });
    }
    // A list that is not a list is not read as "nobody".
    const w = await revokedButAdmitted();
    w.inside.vm = container([], { files: { [`${STATE}/openclaw.json`]: tg({ allowFrom: tgId(2) }) } });
    const r = await verifyAgentAccess(w.deps, 'a1');
    expect((r as { skipped?: string[] }).skipped?.join(' ')).toMatch(/allowFrom not a list/);
    expect(w.row('a1', 'person', 'u-sam')).toMatchObject({ mismatch: 'extra' });
  });

  it('a door open to everybody (allowFrom ["*"], or dmPolicy open) still admits a revoked member: the warning stays (HB-0932)', async () => {
    const tg = (extra: Record<string, unknown>, acct: Record<string, unknown> = {}, accounts = true) => JSON.stringify({ channels: { telegram: {
      ...extra, ...(accounts ? { accounts: { TestAgentBot: { enabled: true, botToken: BOT_VALUE, allowFrom: [tgId(1)], ...acct } } } : {}),
    } } });
    for (const cfg of [
      tg({}, { dmPolicy: 'open', allowFrom: ['*'] }),
      tg({}, { allowFrom: [tgId(1), 'telegram:*'] }),
      tg({ allowFrom: ['*'] }),
      tg({}, { dmPolicy: 'open' }),
      tg({ dmPolicy: 'open' }),
      tg({ dmPolicy: 'open', botToken: BOT_VALUE }, {}, false),
    ]) {
      const w = await revokedButAdmitted();
      w.inside.vm = container([], { files: { [`${STATE}/openclaw.json`]: cfg } });
      await verifyAgentAccess(w.deps, 'a1');
      expect(w.row('a1', 'person', 'u-sam'), cfg).toMatchObject({ intended: false, mismatch: 'extra', verified: { status: 'present' } });
    }
    // An account's own door decides over the app's: one kept to its list is believed.
    const w = await revokedButAdmitted();
    w.inside.vm = container([], { files: { [`${STATE}/openclaw.json`]: tg({ dmPolicy: 'open' }, { dmPolicy: 'allowlist' }) } });
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.row('a1', 'person', 'u-sam')).toBeUndefined();
    // A turned-off account's open door admits nobody.
    const off = await revokedButAdmitted();
    off.inside.vm = container([], { files: { [`${STATE}/openclaw.json`]: JSON.stringify({ channels: { telegram: { accounts: {
      TestAgentBot: { enabled: true, botToken: BOT_VALUE, allowFrom: [tgId(1)] }, Spare: { enabled: false, dmPolicy: 'open', allowFrom: ['*'] },
    } } } }) } });
    await verifyAgentAccess(off.deps, 'a1');
    expect(off.row('a1', 'person', 'u-sam')).toBeUndefined();
  });

  it('a complete read that no longer admits them is believed: the warning clears', async () => {
    const w = await revokedButAdmitted();
    w.inside.vm = container([]);
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.row('a1', 'person', 'u-sam')).toBeUndefined();
    expect(w.store.listAccessChecks('a1').find((c) => c.kind === 'person' && c.subject === 'u-sam')!.present).toBe(false);
  });

  it('an active member the agent could not be read for is unknown, not "not found"', async () => {
    const w = await world();
    w.inside.vm = container({ throws: 'unable to open database file' });
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.row('a1', 'person', 'u-sam')!.verified.status).toBe('unknown');
    expect(w.row('a1', 'person', 'u-sam')!.mismatch).toBeUndefined();
  });

  it('a folder that cannot be looked at (stat fails, not "no such file") keeps its finding too', async () => {
    const w = await world();
    w.inside.vm = container([{ channel_key: 'telegram', entry: tgId(2) }]);
    await verifyAgentAccess(w.deps, 'a1');
    w.store.deleteDataSource('a1', 'd1');
    w.inside.vm = container([{ channel_key: 'telegram', entry: tgId(2) }], { fail: { '/data/recipes': 'EACCES' } });
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.store.listAccessChecks('a1').find((c) => c.kind === 'folder' && c.subject === '/data/recipes')!.present).toBe(true);
    // Gone for real (no such file): recorded absent.
    w.inside.vm = container([{ channel_key: 'telegram', entry: tgId(2) }]);
    delete w.inside.vm.files['/data/recipes'];
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.store.listAccessChecks('a1').find((c) => c.kind === 'folder' && c.subject === '/data/recipes')!.present).toBe(false);
  });
});

describe('the connection code records what gog shows', () => {
  it('a live detach records the account gone, and the overview says "removed — verified gone"', async () => {
    const w = await world();
    await verifyAgentAccess(w.deps, 'a1');
    const res = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/connections/detach', headers: H, payload: { connectionId: 'c1' } });
    expect(res.json().removed).toBe(true);
    expect(w.row('a1', 'google', 'mail@example.org')).toMatchObject({ intended: false, verified: { status: 'absent' }, note: 'removed — verified gone' });
  });

  it('an account of the owner\'s that this agent never had is not listed as "removed — verified gone"', async () => {
    // Before: Verify now recorded every connection of the owner's as absent, and each
    // showed as a removal for a week (2026-10-27, an agent with no Google account listed six).
    const w = await world();
    await verifyAgentAccess(w.deps, 'a1');
    await verifyAgentAccess(w.deps, 'a1');
    expect(w.store.listAccessChecks('a1').find((c) => c.subject === 'drive@example.org')!.present).toBe(false);
    expect(w.row('a1', 'google', 'drive@example.org')).toBeUndefined();
    // Once it was there and then went, it is a removal.
    w.inside.gog = ['mail@example.org', 'drive@example.org'];
    await verifyAgentAccess(w.deps, 'a1');
    w.inside.gog = ['mail@example.org'];
    await verifyAgentAccess(w.deps, 'a1');
    await verifyAgentAccess(w.deps, 'a1'); // and a later look keeps it a removal
    expect(w.row('a1', 'google', 'drive@example.org')).toMatchObject({ verified: { status: 'absent' }, note: 'removed — verified gone' });
  });

  it('a removal is shown for a week from when it went, however often it is looked at since', () => {
    const store = new Store(new Database(':memory:'));
    const day = 24 * 3600_000, went = Date.parse('2026-10-01T00:00:00Z');
    store.recordAccessCheck('a1', 'google', 'drive@example.org', true, undefined, new Date(went - day).toISOString());
    recordGoogleSeen(store, 'a1', [], ['drive@example.org'], new Date(went).toISOString());
    recordGoogleSeen(store, 'a1', [], ['drive@example.org'], new Date(went + 6 * day).toISOString());
    expect(store.listAccessChecks('a1')[0]!.detail).toBe(`gone ${new Date(went).toISOString()}`);
    recordGoogleSeen(store, 'a1', ['drive@example.org'], [], new Date(went + 7 * day).toISOString());
    expect(store.listAccessChecks('a1')[0]).toMatchObject({ present: true, detail: null }); // back again: no longer a removal
  });

  it('a sync (start, wake, rebuild) ends with what gog holds, an extra account included', async () => {
    const w = await world();
    w.inside.gog = ['self@example.org'];
    await syncConnections(w.deps, 'a1', w.store.getAgent('a1')!.runtimeRef!);
    // The attached account was imported, and the agent's own one is recorded too.
    expect(w.row('a1', 'google', 'mail@example.org')!.verified.status).toBe('present');
    expect(w.row('a1', 'google', 'self@example.org')).toMatchObject({ managed: false, verified: { status: 'present' } });
  });

  it('a removal pending for more than a day is a mismatch (stale-removal); a fresh one is not', async () => {
    const w = await world();
    w.store.setAgentState('a1', 'STOPPED');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() - 2 * 24 * 3600_000));
    w.store.addConnectionRemoval('a1', 'old@example.org');
    vi.useRealTimers();
    w.store.addConnectionRemoval('a1', 'new@example.org');
    expect(w.row('a1', 'google', 'old@example.org')).toMatchObject({ pendingRemoval: { since: expect.any(String) }, mismatch: 'stale-removal' });
    expect(w.row('a1', 'google', 'new@example.org')!.mismatch).toBeUndefined();
    expect(w.row('a1', 'google', 'new@example.org')!.pendingRemoval).toBeTruthy();
  });
});

describe('the routes: scoping, no secrets, Alerts', () => {
  it('an owner sees their own agents; another account gets 404; the machine owner sees all', async () => {
    const w = await world();
    expect((await w.f.inject({ method: 'GET', url: '/v1/agents/a1/access', headers: H })).statusCode).toBe(200);
    expect((await w.f.inject({ method: 'GET', url: '/v1/agents/a1/access', headers: HO })).statusCode).toBe(404);
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/access/verify', headers: HO })).statusCode).toBe(404);
    expect((await w.f.inject({ method: 'GET', url: '/v1/agents/b1/access', headers: HO })).statusCode).toBe(200);
    const theirs = (await w.f.inject({ method: 'GET', url: '/v1/access', headers: HO })).json();
    expect(theirs.agents.map((a: { agentId: string }) => a.agentId)).toEqual(['b1']);
    // The machine's owner (OWNER holds the local host) sees every agent.
    const all = (await w.f.inject({ method: 'GET', url: '/v1/access', headers: H })).json();
    expect(all.agents.map((a: { agentId: string }) => a.agentId).sort()).toEqual(['a1', 'b1']);
    expect(all.agents.find((a: { agentId: string }) => a.agentId === 'b1').ownerId).toBe(OTHER);
  });

  it('one verification per agent at a time: a second while the first runs in the container is 409; afterwards it runs (CodeQL #78)', async () => {
    const w = await world();
    const exec = w.provider.execShell.bind(w.provider);
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    w.provider.execShell = async (ref: string, script: string) => { await hold; return exec(ref, script); };
    const first = w.f.inject({ method: 'POST', url: '/v1/agents/a1/access/verify', headers: H });
    await new Promise((r) => setTimeout(r, 20));
    const second = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/access/verify', headers: H });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toMatch(/verified already/);
    release();
    expect((await first).statusCode).toBe(200);
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/a1/access/verify', headers: H })).statusCode).toBe(200);
  });

  it('Verify now answers the result and the overview, and nothing secret leaves', async () => {
    const w = await world();
    w.inside.channels.telegram!.accounts.TestAgentBot!.h = hash16('another-value');
    const res = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/access/verify', headers: H });
    expect(res.statusCode).toBe(200);
    expect(res.json().result.status).toBe('checked');
    const body = res.body + (await w.f.inject({ method: 'GET', url: '/v1/access', headers: H })).body;
    for (const secret of [BOT_VALUE, ENV_VALUE, REFRESH_VALUE, KEY_VALUE, hash16(BOT_VALUE), hash16('another-value'), 'channel/a1/bot', 'env/a1/SEARCH_KEY', 'connection/c1']) {
      expect(body).not.toContain(secret);
    }
    // Mismatches first on the machine-wide list.
    expect((await w.f.inject({ method: 'GET', url: '/v1/access', headers: H })).json().agents[0].agentId).toBe('a1');
  });

  it('Verify now on a stopped agent: not checkable, said why', async () => {
    const w = await world();
    w.store.setAgentState('a1', 'STOPPED');
    const res = await w.f.inject({ method: 'POST', url: '/v1/agents/a1/access/verify', headers: H });
    expect(res.json().result).toEqual({ status: 'not-checkable', reason: 'it is stopped — start it to check' });
  });

  it('a mismatch reaches the agent list as an Alerts line (owner only); none without one', async () => {
    const w = await world();
    await verifyAgentAccess(w.deps, 'a1');
    const list0 = (await w.f.inject({ method: 'GET', url: '/v1/agents', headers: H })).json() as Array<{ id: string; accessAlert?: unknown }>;
    expect(list0.find((a) => a.id === 'a1')!.accessAlert).toBeUndefined();
    w.inside.gog = ['mail@example.org', 'drive@example.org'];
    await verifyAgentAccess(w.deps, 'a1');
    const list = (await w.f.inject({ method: 'GET', url: '/v1/agents', headers: H })).json() as Array<{ id: string; accessAlert?: { key: string; line: string } }>;
    const al = list.find((a) => a.id === 'a1')!.accessAlert!;
    expect(al.key).toBe('access:google=drive@example.org:extra');
    expect(al.line).toMatch(/drive@example\.org: still there.*Sharing → Access/);
  });
});

describe('Verify now: disabled accounts in the pairing store, and an unreadable expected bot token (audits #102, #103)', () => {
  const STATE = '/home/node/.openclaw';
  const EXPECTED = 'fixture-expected-bot-value';
  /** The real probe, run in a VM over a made-up container: files by path, and a real SQLite pairing table. */
  function probe(script: string, cfg: object, pairing: Database.Database, files: Record<string, string>) {
    const m = /^HB_ACCESS_PROBE=([A-Za-z0-9+/=]+) node -e '([^']*)'$/.exec(script)!;
    const contents: Record<string, string> = { ...files, [`${STATE}/openclaw.json`]: JSON.stringify(cfg), [PAIRING_DB]: '' };
    const absent = () => Object.assign(new Error('made-up missing path'), { code: 'ENOENT' });
    const fs = {
      readFileSync(p: string) { if (p in contents) return contents[p]; throw absent(); },
      readdirSync(p: string) { if (p === `${STATE}/credentials`) return Object.keys(files).map((x) => nodePath.basename(x)); throw absent(); },
      statSync(p: string) { if (p in contents) return { isFile: () => true }; throw absent(); },
    };
    const modules: Record<string, unknown> = { fs, path: nodePath, crypto: nodeCrypto, 'node:sqlite': { DatabaseSync: class { prepare(sql: string) { return pairing.prepare(sql); } close() {} } } };
    let out = '';
    vm.runInNewContext(m[2]!, {
      require: (n: string) => { if (!(n in modules)) throw new Error(`module ${n} not in the made-up container`); return modules[n]; },
      process: { env: { HB_ACCESS_PROBE: m[1] }, stdout: { write: (x: string) => { out += x; } } }, Buffer,
    });
    return out;
  }
  async function accessWorld() {
    const db = new Database(':memory:');
    const store = new Store(db);
    const provider = new MockProvider();
    const owner = 'owner-fixture';
    store.insertHost({ id: 'host-fixture', ownerId: owner, kind: 'local', provider: 'mock', name: 'Fixture machine', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'profile-fixture', ownerId: owner, name: 'Fixture source', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-5', secretRef: 'fixture-profile-ref', createdAt: 'now' });
    const { runtimeRef } = await provider.provision({ agentId: 'agent-fixture', slug: 'garden-notes', workspace: { files: {}, configPatch: { agentId: 'garden-notes', authMode: 'api-key' } }, env: {} } as never);
    await provider.start(runtimeRef);
    store.insertAgent({ id: 'agent-fixture', ownerId: owner, name: 'Garden Notes', slug: 'garden-notes', state: 'RUNNING', aiProfileId: 'profile-fixture', hostId: 'host-fixture', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    store.insertChannel({ id: 'channel-fixture', agentId: 'agent-fixture', kind: 'discord', accountId: 'fixture-discord-account', secretRef: 'fixture-bot-ref', deepLink: 'https://example.invalid/bot', createdAt: 'now' });
    const secrets = { get: async (_ref: string): Promise<string> => EXPECTED, put: async () => {}, delete: async () => {} };
    const pairing = new Database(':memory:');
    pairing.exec('CREATE TABLE channel_pairing_allow_entries(channel_key TEXT, account_id TEXT, entry TEXT, sort_order INTEGER, updated_at INTEGER)');
    const cfg = { channels: { discord: { accounts: { hatchabot: { enabled: true, botToken: EXPECTED }, Retired: { enabled: false, botToken: 'fixture-retired-bot-value' } } } } };
    const files: Record<string, string> = {};
    provider.execShell = async (_ref, script) => {
      if (script.includes('gog auth list')) return { code: 0, stdout: '{"accounts":[]}', stderr: '' };
      if (script.startsWith('HB_ACCESS_PROBE=')) return { code: 0, stdout: probe(script, cfg, pairing, files), stderr: '' };
      throw new Error('a command the made-up container does not know');
    };
    const deps = { store, provider, secrets };
    const rows = () => accessOverview(store, store.getAgent('agent-fixture')!).groups.flatMap((g) => g.rows);
    const close = () => { pairing.close(); db.close(); };
    return { store, pairing, cfg, deps, rows, secrets, close };
  }

  it('#102: an approval kept only under a turned-off account admits nobody; one under the live account still does', async () => {
    const w = await accessWorld();
    try {
      w.store.insertMembership({ id: 'member-fixture', agentId: 'agent-fixture', userId: 'visitor-fixture', role: 'user', status: 'active' });
      expect(w.store.bindMemberIdentity('agent-fixture', 'visitor-fixture', 'discord', 'fixture-chat-user')).toBe(true);
      w.store.revokeMembership('agent-fixture', 'visitor-fixture');
      // The turned-off account, named in another case than its config key.
      w.pairing.prepare('INSERT INTO channel_pairing_allow_entries VALUES (?, ?, ?, 0, 1)').run('discord', 'retired', 'fixture-chat-user');
      await verifyAgentAccess(w.deps, 'agent-fixture');
      expect(w.store.listAccessChecks('agent-fixture').find((c) => c.kind === 'person')).toMatchObject({ present: false });
      expect(w.rows().find((r) => r.subject === 'visitor-fixture')).toBeUndefined();
      expect(accessOverview(w.store, w.store.getAgent('agent-fixture')!).summary.mismatches).toBe(0);
      // Still allowed by the account that runs: that is real access, and said so.
      w.pairing.prepare('INSERT INTO channel_pairing_allow_entries VALUES (?, ?, ?, 0, 1)').run('discord', 'hatchabot', 'fixture-chat-user');
      await verifyAgentAccess(w.deps, 'agent-fixture');
      expect(w.rows().find((r) => r.subject === 'visitor-fixture')).toMatchObject({ mismatch: 'extra' });
    } finally { w.close(); }
  });

  it('#103: an expected token that cannot be read keeps the difference found before, and says what it skipped', async () => {
    const w = await accessWorld();
    try {
      w.cfg.channels.discord.accounts.hatchabot.botToken = 'fixture-different-bot-value';
      await verifyAgentAccess(w.deps, 'agent-fixture');
      const before = w.rows().find((r) => r.kind === 'discord' && r.subject === 'hatchabot')!;
      expect(before).toMatchObject({ mismatch: 'differs', verified: { detail: 'differs' } });
      w.secrets.get = async () => { throw new Error('made-up temporary vault read failure'); };
      const checked = await verifyAgentAccess(w.deps, 'agent-fixture');
      expect(checked).toMatchObject({ status: 'checked' });
      expect((checked as { skipped?: string[] }).skipped?.join(' ')).toMatch(/discord bot hatchabot .*could not be read/);
      const after = w.rows().find((r) => r.kind === 'discord' && r.subject === 'hatchabot')!;
      expect(after).toMatchObject({ mismatch: 'differs', verified: { detail: 'differs', at: before.verified.at } });
      expect(accessOverview(w.store, w.store.getAgent('agent-fixture')!).summary.mismatches).toBe(1);
      // Readable again and the right bot running: the alert clears as before.
      w.secrets.get = async () => EXPECTED;
      w.cfg.channels.discord.accounts.hatchabot.botToken = EXPECTED;
      await verifyAgentAccess(w.deps, 'agent-fixture');
      expect(w.rows().find((r) => r.kind === 'discord' && r.subject === 'hatchabot')!.mismatch).toBeUndefined();
    } finally { w.close(); }
  });
});
