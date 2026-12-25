import { gate } from './support/patchWorld.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testWorld } from './helpers/testWorld.js';
import * as runnerSetup from '../src/orchestrator/machines/runnerSetup.js';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { ConnectorError, type ChannelConnector } from '../src/channels/connector.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { OWNER, as, seedRunningAgent, type World } from './support/world.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import type { ImageFacts } from '../src/providers/provider.js';

/**
 * The routes the 2026-09-25 use-case review found with no test at all
 * (docs/use-cases.md): the tailnet screen, the runner key, image copies to a
 * runner, the embedding service's stop/restart, derived-image rebuild + log,
 * pool re-checks, parked Slack apps, group readiness, the volume inspector,
 * peers, account unlinks, in-app send, inbox dismiss, the agent QR and
 * "anyone can knock". Each gets its authorisation edge and its happy path.
 */

const OTHER = 'user-other';
/** A third person on the box: neither the machine owner nor the bot's owner. */
const THIRD = 'user-third';

/** Slack as the fake platform sees it: one token is good, everything else refused. */
function fakeSlack(): ChannelConnector {
  return {
    kind: 'slack', label: 'Slack',
    fields: [{ key: 'token', label: 'Token', pattern: /^ok-/, help: 'starts with ok-' }],
    secretValue: (c) => String(c.token),
    credsFromSecret: (secret) => ({ token: secret }),
    async verify(c) {
      if (c.token !== 'ok-good') throw new ConnectorError('Slack refused this token.');
      return {
        accountId: 'U0BOT', displayName: '@Bot in Home', deepLink: 'https://slack.example/x',
        settings: { team: 'Home', botName: 'Bot Renamed', servers: [{ id: 'C1', name: 'general' }] }, warnings: [],
      };
    },
  };
}

const telegramAnswers = new Map<string, unknown>();
/** Telegram's getMe as the routes' injectable fetch sees it. */
const fakeTelegram: typeof fetch = async (input) => {
  const url = String(input);
  const token = /\/bot([^/]+)\/getMe/.exec(url)?.[1] ?? '';
  const body = telegramAnswers.get(token) ?? { ok: false };
  // Telegram's status is its error_code (401 for a refused token), when the answer names one.
  const status = (body as { error_code?: number }).error_code ?? 200;
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
};

interface Ctx extends World { builds: string[]; dataDir: string }

async function setup(opts: { authMode?: 'password' | 'accounts' | 'identity'; publicUrl?: string } = {}): Promise<Ctx> {
  const { store, secrets, provider, providers, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  await secrets.put('ai/p1', 'sk-test');
  const entries: Array<{ username: string; token: string; leasedTo?: string; ownerId?: string | null }> = [];
  const pool = {
    entries,
    availableCount: () => entries.filter((e) => !e.leasedTo).length,
    owns: (u: string) => entries.some((e) => e.username === u),
    list: () => entries.map((e) => ({ username: e.username, secretRef: `telegram/bot/${e.username}`, leasedTo: e.leasedTo, ownerId: e.ownerId ?? undefined })),
    addToPool: async () => {}, removeFromPool: async () => {},
    markLeftToCopy: (u: string, agentId: string) => entries.some((e) => e.username === u && e.leasedTo === agentId),
  };
  const channel = { kind: 'telegram', pool, release: async () => {}, discardPending: () => {} } as any;
  const builds: string[] = [];
  const dataDir = mkdtempSync(join(tmpdir(), 'hb-gaps-'));
  process.env.HATCHABOT_DB = join(dataDir, 'hatchabot.sqlite');
  const routes = await register({
    channel,
    webIndexPath: join(process.cwd(), 'web', 'index.html'),
    connectors: { slack: fakeSlack() },
    oauthFetch: fakeTelegram,
    authMode: opts.authMode,
    publicUrl: opts.publicUrl,
    buildImage: async (o: { name: string }) => { builds.push(o.name); return { ok: true }; },
  });
  return { routes, store, secrets, provider, providers, f, owner: OWNER, channel, builds, dataDir };
}

const worlds: Ctx[] = [];
async function world(opts: Parameters<typeof setup>[0] = {}) { const w = await setup(opts); worlds.push(w); return w; }
afterAll(() => { for (const w of worlds) rmSync(w.dataDir, { recursive: true, force: true }); });

let sshDir = '';
beforeAll(() => { sshDir = mkdtempSync(join(tmpdir(), 'hb-ssh-')); process.env.HATCHABOT_SSH_DIR = sshDir; });
afterAll(() => { rmSync(sshDir, { recursive: true, force: true }); delete process.env.HATCHABOT_SSH_DIR; });

describe('the public legal pages', () => {
  it('privacy and terms are served as HTML', async () => {
    const w = await world();
    for (const p of ['/privacy', '/terms']) {
      const r = await w.f.inject({ method: 'GET', url: p });
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-type']).toMatch(/text\/html/);
      expect(r.body).toMatch(/<html|<!doctype/i);
    }
  });
});

describe('the tailnet screen', () => {
  it('is the machine owner\'s alone: a co-tenant gets 403 on every route', async () => {
    const w = await world();
    for (const [method, url] of [['GET', '/v1/tailscale'], ['POST', '/v1/tailscale/serve'], ['POST', '/v1/tailscale/use-for-links'], ['GET', '/v1/tailscale/qr.svg']] as const) {
      const r = await w.f.inject({ method, url, headers: as(OTHER) });
      expect(r.statusCode, `${method} ${url}`).toBe(403);
    }
  });
  it('tells the owner the port it listens on and the address links use', async () => {
    const w = await world({ publicUrl: 'https://box.example.com/' });
    const r = await w.f.inject({ method: 'GET', url: '/v1/tailscale', headers: as() });
    expect(r.statusCode).toBe(200);
    const j = r.json();
    expect(typeof j.installed).toBe('boolean');
    expect(typeof j.port).toBe('number');
    expect(j.publicUrl).toBe('https://box.example.com');
  });
  it('the QR encodes the configured address as an SVG', async () => {
    const w = await world({ publicUrl: 'https://box.example.com/' });
    const r = await w.f.inject({ method: 'GET', url: '/v1/tailscale/qr.svg', headers: as() });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toMatch(/image\/svg\+xml/);
    expect(r.body).toContain('<svg');
  });
});

describe('the runner key', () => {
  it('a co-tenant may not read it; the owner gets a public key and a paste-ready snippet', async () => {
    const w = await world();
    expect((await w.f.inject({ method: 'GET', url: '/v1/runner-setup', headers: as(OTHER) })).statusCode).toBe(403);
    const r = await w.f.inject({ method: 'GET', url: '/v1/runner-setup', headers: as() });
    expect(r.statusCode).toBe(200);
    expect(r.json().pubKey).toMatch(/^ssh-/);
    expect(r.json().snippet).toContain(r.json().pubKey.trim());
    // Idempotent: the same key next time, never a new one.
    const again = await w.f.inject({ method: 'GET', url: '/v1/runner-setup', headers: as() });
    expect(again.json().pubKey).toBe(r.json().pubKey);
  });
});

describe('copying the runtime image to a runner', () => {
  /**
   * The runner's Docker: a row with an address gets a real docker client, so
   * what Install asks of it (which daemon it is, its image names) is answered
   * here and never run. `copied(stage)` puts the stage there, as a copy does
   * (HB-2032): this machine's mock image, as its facts say.
   */
  const runnerDocker = (w: World) => {
    const names = new Map<string, ImageFacts>();
    const runs = new Map<string, string | undefined>();
    const noSuch = (ref: string) => Object.assign(new Error(`image inspect failed: Error response from daemon: No such image: ${ref}`), { userMessage: 'No such image' });
    const spies = [
      vi.spyOn(LocalDockerProvider.prototype, 'daemonId').mockResolvedValue('made-up-runner-daemon'),
      vi.spyOn(LocalDockerProvider.prototype, 'images', 'get').mockReturnValue({
        inspectImage: async (ref: string) => { const f = names.get(ref) ?? [...names.values()].find((x) => x.id === ref); if (!f) throw noSuch(ref); return f; },
      } as never),
      vi.spyOn(LocalDockerProvider.prototype, 'tagImage').mockImplementation(async (from: string, to: string) => {
        const f = names.get(from) ?? [...names.values()].find((x) => x.id === from);
        if (!f) throw noSuch(from);
        names.set(to, f);
      }),
      vi.spyOn(LocalDockerProvider.prototype, 'removeImageTag').mockImplementation(async (ref: string) => { if (!names.delete(ref)) throw noSuch(ref); }),
      vi.spyOn(LocalDockerProvider.prototype, 'currentImageInfo').mockImplementation(async (ref?: string) => ({ imageId: ref, platform: 'linux/amd64', openclawVersion: runs.get(ref ?? '') })),
      vi.spyOn(LocalDockerProvider.prototype, 'daemonPlatform').mockResolvedValue('linux/amd64'),
    ];
    return {
      names,
      copied: async (stage: string) => {
        const facts = await w.provider.inspectImage(stage);
        names.set(stage, facts);
        runs.set(facts.id, (await w.provider.currentImageInfo(stage)).openclawVersion);
      },
      restore: () => { for (const s of spies) s.mockRestore(); },
    };
  };
  it('owner-only, a real host, and never the local one', async () => {
    const w = await world();
    expect((await w.f.inject({ method: 'POST', url: '/v1/hosts/h1/install-image', headers: as(OTHER) })).statusCode).toBe(403);
    expect((await w.f.inject({ method: 'POST', url: '/v1/hosts/nope/install-image', headers: as() })).statusCode).toBe(404);
    const local = await w.f.inject({ method: 'POST', url: '/v1/hosts/h1/install-image', headers: as() });
    expect(local.statusCode).toBe(400);
    expect(local.json().error).toMatch(/already has the image/);
  });

  it('drains a copy accepted with 202 through its final operation write: one done while Hatchabot stops is not named there, and says so (HB-2032)', async () => {
    const w = await world();
    w.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud', provider: 'mock', name: 'Runner', settings: { dockerHost: 'ssh://runner.example' }, createdAt: 'now' });
    const runner = runnerDocker(w);
    const copy = gate();
    const install = vi.spyOn(runnerSetup, 'installRuntimeImage').mockImplementation(async (_h, o) => { copy.reach(); await copy.held; await runner.copied(o.stage); return { ok: true }; });
    try {
      const r = await w.f.inject({ method: 'POST', url: '/v1/hosts/h2/install-image', headers: as(), payload: {} });
      expect(r.statusCode).toBe(202);
      await copy.reached;
      const recorded = w.routes!.stop().then(() => w.store.listMachineOperations(['h2'], 1)[0]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      copy.open();
      // The stop waited for it, through its last write: the runner's name is not written once Hatchabot is stopping.
      expect(await recorded).toMatchObject({ status: 'failed', outcome: 'Hatchabot was stopping when the copy to Runner was done, so it was not installed there: Runner keeps its image. Install it again once Hatchabot is back.' });
      expect([...runner.names.keys()]).toEqual([]);
    } finally { copy.open(); install.mockRestore(); runner.restore(); }
  });

  it('two requests at once start one copy, not two (a double click; audit, 2026-10-22)', async () => {
    const w = await world();
    w.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'remote', provider: 'mock', name: 'Runner', settings: { dockerHost: 'ssh://runner.example' }, createdAt: 'now' } as never);
    let unblock!: () => void;
    const held = new Promise<void>((r) => { unblock = r; });
    const tags = vi.spyOn(w.provider, 'listImageTags').mockImplementation(async () => { await held; return []; });
    const runner = runnerDocker(w);
    const install = vi.spyOn(runnerSetup, 'installRuntimeImage').mockImplementation(async (_h, o) => { await runner.copied(o.stage); return { ok: true }; });
    try {
      const both = await Promise.all([1, 2].map(() => w.f.inject({ method: 'POST', url: '/v1/hosts/h2/install-image', headers: as(), payload: {} })));
      expect(both.map((r) => r.statusCode)).toEqual([202, 202]);
      unblock();
      await vi.waitFor(() => expect(install).toHaveBeenCalled());
      const after = (await w.f.inject({ method: 'GET', url: '/v1/hosts/h2/install-image', headers: as() })).json();
      expect(after, after.error).toMatchObject({ done: true, ok: true });
      expect(install).toHaveBeenCalledTimes(1);
    } finally { tags.mockRestore(); install.mockRestore(); runner.restore(); }
  });

  it('a script that waits is told how the published image a runner on another CPU got differs (HB-1189)', async () => {
    const w = await world();
    w.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'remote', provider: 'mock', name: 'Runner', settings: { dockerHost: 'ssh://runner.example' }, createdAt: 'now' } as never);
    const runner = runnerDocker(w);
    const install = vi.spyOn(runnerSetup, 'installRuntimeImage').mockImplementation(async (_h, o) => {
      await runner.copied(o.stage);
      return { ok: true, pulled: 'registry.example.org/runtime:2026.9.8', differs: "the published image is built on node:24-slim, not node:22-bookworm" };
    });
    try {
      const r = await w.f.inject({ method: 'POST', url: '/v1/hosts/h2/install-image', headers: as(), payload: { wait: true } });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ installed: true, differs: "It is not built quite as this machine's image is: the published image is built on node:24-slim, not node:22-bookworm. Only extra packages can be built again on a runner of another CPU; agents there run it as it is." });
    } finally { install.mockRestore(); runner.restore(); }
  });
});

describe('the embedding service: stop and restart', () => {
  it('owner-only; stop takes the containers down and turns the service off', async () => {
    const w = await world();
    expect((await w.f.inject({ method: 'POST', url: '/v1/embedder/stop', headers: as(OTHER) })).statusCode).toBe(403);
    expect((await w.f.inject({ method: 'POST', url: '/v1/embedder/restart', headers: as(OTHER) })).statusCode).toBe(403);
    w.provider.embedder = { embedder: 'running', door: 'running' };
    const stop = await w.f.inject({ method: 'POST', url: '/v1/embedder/stop', headers: as() });
    expect(stop.statusCode).toBe(200);
    expect(stop.json()).toMatchObject({ embedder: 'absent', door: 'absent' });
    expect(w.provider.embedder.embedder).toBe('absent');
    // Restart = stop + start; start (model copy, keys file, health) is exercised in embedder.test.ts.
  });
});

describe('derived images: rebuild and build log', () => {
  const rec = { name: 'tcpdump', tag: 'hatchabot-runtime:2026.9.6-plus-tcpdump', base: 'hatchabot-runtime:2026.9.6', dockerfile: 'RUN apt-get install -y tcpdump', createdBy: OWNER };
  it('a co-tenant is refused; an unknown image is 404', async () => {
    const w = await world();
    w.store.upsertDerivedImage(rec);
    expect((await w.f.inject({ method: 'POST', url: '/v1/images/tcpdump/rebuild', headers: as(OTHER) })).statusCode).toBe(403);
    expect((await w.f.inject({ method: 'GET', url: '/v1/images/tcpdump/log', headers: as(OTHER) })).statusCode).toBe(403);
    expect((await w.f.inject({ method: 'POST', url: '/v1/images/nope/rebuild', headers: as() })).statusCode).toBe(404);
    expect((await w.f.inject({ method: 'GET', url: '/v1/images/nope/log', headers: as() })).statusCode).toBe(404);
  });
  it('rebuild kicks a build (optionally onto a newer base) and the log reports the status', async () => {
    const w = await world();
    w.store.upsertDerivedImage(rec);
    w.store.setDerivedImageStatus(rec.name, 'READY', null);
    const r = await w.f.inject({ method: 'POST', url: '/v1/images/tcpdump/rebuild', headers: as(), payload: { base: 'hatchabot-runtime:2026.9.7' } });
    expect(r.statusCode).toBe(202);
    // A record that names no machine (from before HB-1572's upgrade) is rebuilt here and written only as that
    // build succeeds: the answer says it builds here (rebuildingHere), which the CLI and the page say.
    expect(r.json()).toEqual({ building: true, build: expect.any(String), tag: rec.tag, rebuildingHere: true });
    expect(w.builds).toEqual(['tcpdump']);
    expect(w.store.getDerivedImage('tcpdump')?.base).toBe('hatchabot-runtime:2026.9.7');
    const bad = await w.f.inject({ method: 'POST', url: '/v1/images/tcpdump/rebuild', headers: as(), payload: { base: 'ubuntu:latest' } });
    expect(bad.statusCode).toBe(400);
    const log = await w.f.inject({ method: 'GET', url: '/v1/images/tcpdump/log', headers: as() });
    expect(log.statusCode).toBe(200);
    expect(log.json()).toMatchObject({ log: expect.any(String) });
    expect(['BUILDING', 'READY', 'FAILED']).toContain(log.json().status);
  });
});

describe('re-checking a parked Telegram bot', () => {
  it('asks Telegram with the stored token and reports alive / refused; a missing token is 409; unknown is 404', async () => {
    const w = await world();
    w.channel.pool.entries.push({ username: 'sparebot', token: 't', ownerId: OWNER });
    await w.secrets.put('telegram/bot/sparebot', 'fake-token-A');
    telegramAnswers.set('fake-token-A', { ok: true, result: { username: 'sparebot', first_name: 'Spare', can_join_groups: false } });
    const r = await w.f.inject({ method: 'POST', url: '/v1/pool/sparebot/recheck', headers: as() });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ username: 'sparebot', alive: true, botName: 'Spare' });
    expect(r.json().warnings[0]).toMatch(/Groups are off/);

    telegramAnswers.set('fake-token-A', { ok: false, error_code: 401, description: 'Unauthorized' });
    expect((await w.f.inject({ method: 'POST', url: '/v1/pool/SpareBot/recheck', headers: as() })).json().alive).toBe(false);

    await w.secrets.delete('telegram/bot/sparebot');
    expect((await w.f.inject({ method: 'POST', url: '/v1/pool/sparebot/recheck', headers: as() })).statusCode).toBe(409);
    expect((await w.f.inject({ method: 'POST', url: '/v1/pool/nobody/recheck', headers: as() })).statusCode).toBe(404);
  });
  it('another owner\'s private bot is invisible to a third person, but the machine owner may check it', async () => {
    const w = await world();
    w.channel.pool.entries.push({ username: 'theirs', token: 't', ownerId: OTHER });
    await w.secrets.put('telegram/bot/theirs', 'fake-token-B');
    telegramAnswers.set('fake-token-B', { ok: true, result: { username: 'theirs', first_name: 'Theirs', can_join_groups: true } });
    expect((await w.f.inject({ method: 'POST', url: '/v1/pool/theirs/recheck', headers: as(THIRD) })).statusCode).toBe(404);
    expect((await w.f.inject({ method: 'POST', url: '/v1/pool/theirs/recheck', headers: as(OTHER) })).json().alive).toBe(true);
    expect((await w.f.inject({ method: 'POST', url: '/v1/pool/theirs/recheck', headers: as() })).json().alive).toBe(true);
  });
});

describe('the chat-app catalogue', () => {
  it('lists each connector with its fields, patterns as strings, never a secret', async () => {
    const w = await world();
    const r = await w.f.inject({ method: 'GET', url: '/v1/channels/connectors', headers: as() });
    expect(r.statusCode).toBe(200);
    const slack = r.json().find((c: { kind: string }) => c.kind === 'slack');
    expect(slack).toMatchObject({ label: 'Slack', fields: [{ key: 'token', pattern: '^ok-' }] });
    expect(r.body).not.toContain('ok-good');
  });
});

describe('parked Slack apps: re-check and delete', () => {
  const park = (w: Ctx, ownerId: string | null, id = 'A0PARKED') => {
    w.store.upsertDiscordBot({ applicationId: id, botName: 'Old Name', secretRef: `slack-pool/${id}`, ownerId, servers: [], warnings: [], addedAt: 'now', kind: 'slack' });
  };
  it('re-check refreshes the name and rooms from Slack; a refused token is 400; a lost token is 409', async () => {
    const w = await world();
    park(w, OWNER);
    await w.secrets.put('slack-pool/A0PARKED', 'ok-good');
    const r = await w.f.inject({ method: 'POST', url: '/v1/slack-apps/A0PARKED/recheck', headers: as() });
    expect(r.statusCode).toBe(200);
    expect(r.json().bot).toMatchObject({ applicationId: 'A0PARKED', botName: 'Bot Renamed', servers: [{ id: 'C1', name: 'general' }], kind: 'slack', mine: true });
    expect(r.body).not.toContain('ok-good');
    await w.secrets.put('slack-pool/A0PARKED', 'ok-revoked');
    expect((await w.f.inject({ method: 'POST', url: '/v1/slack-apps/A0PARKED/recheck', headers: as() })).statusCode).toBe(400);
    await w.secrets.delete('slack-pool/A0PARKED');
    expect((await w.f.inject({ method: 'POST', url: '/v1/slack-apps/A0PARKED/recheck', headers: as() })).statusCode).toBe(409);
  });
  it('a Discord id on the Slack route is 404, like someone else\'s private app to a third person', async () => {
    const w = await world();
    w.store.upsertDiscordBot({ applicationId: '1234567890123456789', secretRef: 'discord-pool/x', ownerId: OWNER, servers: [], warnings: [], addedAt: 'now', kind: 'discord' });
    park(w, OTHER, 'A0THEIRS');
    expect((await w.f.inject({ method: 'POST', url: '/v1/slack-apps/1234567890123456789/recheck', headers: as() })).statusCode).toBe(404);
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/slack-apps/A0THEIRS', headers: as(THIRD) })).statusCode).toBe(404);
    expect(w.store.getDiscordBot('A0THEIRS')).toBeTruthy();
  });
  it('delete forgets the token; a shared app is the machine owner\'s to delete', async () => {
    const w = await world();
    park(w, OWNER);
    await w.secrets.put('slack-pool/A0PARKED', 'ok-good');
    const r = await w.f.inject({ method: 'DELETE', url: '/v1/slack-apps/A0PARKED', headers: as() });
    expect(r.statusCode).toBe(200);
    expect(r.json().deleted).toBe('A0PARKED');
    expect(w.store.getDiscordBot('A0PARKED')).toBeUndefined();
    expect(w.secrets.map.has('slack-pool/A0PARKED')).toBe(false);

    park(w, null, 'A0SHARED');
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/slack-apps/A0SHARED', headers: as(OTHER) })).statusCode).toBe(403);
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/slack-apps/A0SHARED', headers: as() })).statusCode).toBe(200);
  });
});

describe('group readiness (Telegram privacy mode)', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  it('reads the bot\'s group flags from Telegram; 502 when Telegram says no; foreign agents are 404', async () => {
    const w = await world();
    const id = await seedRunningAgent(w, { botToken: 'fake-token-C' });
    telegramAnswers.set('fake-token-C', { ok: true, result: { username: 'kitchenbot', can_join_groups: true, can_read_all_group_messages: false } });
    globalThis.fetch = fakeTelegram;
    const r = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/group-readiness`, headers: as() });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ username: 'kitchenbot', canJoinGroups: true, canReadAllGroupMessages: false });
    telegramAnswers.set('fake-token-C', { ok: false });
    expect((await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/group-readiness`, headers: as() })).statusCode).toBe(502);
    expect((await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/group-readiness`, headers: as(OTHER) })).statusCode).toBe(404);
  });
});

describe('the volume inspector', () => {
  /** A volume with a MEMORY.md, a SOUL.md and one session file. */
  function volume(w: Ctx) {
    w.provider.execShellOnVolume = async (_ref: string, script: string) => {
      if (script.includes('wc -c')) return { code: 0, stdout: '12 /home/node/.openclaw/agents/kitchen/agent/MEMORY.md\n5 /home/node/.openclaw/agents/kitchen/agent/SOUL.md\n', stderr: '' };
      if (script.includes('hatchabot-inspect')) { // the transcript's tail: a heading line, then its records
        return { code: 0, stdout: [
          JSON.stringify({ sessionFile: 'main.jsonl', totalTurns: 2 }),
          JSON.stringify({ type: 'message', message: { role: 'user', content: 'what is for dinner' } }),
          JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Pasta.' }] } }),
        ].join('\n') + '\n', stderr: '' };
      }
      if (script.includes('head -c')) return { code: 0, stdout: script.includes('MEMORY.md') ? 'remembered' : '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
  }
  it('lists the files that exist, counts the transcript, and serves a file and the turns', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    volume(w);
    const r = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/inspect`, headers: as() });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ name: 'Kitchen', state: 'RUNNING', transcriptTurns: 2, files: [{ name: 'MEMORY.md', bytes: 12 }, { name: 'SOUL.md', bytes: 5 }] });
    const file = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/inspect/file/MEMORY.md`, headers: as() });
    expect(file.json()).toEqual({ name: 'MEMORY.md', content: 'remembered', truncated: false });
    const t = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/inspect/transcript?maxTurns=50`, headers: as() });
    expect(t.statusCode).toBe(200);
    expect(t.json().totalTurns).toBe(2);
    expect(t.json().turns.map((x: { role: string; text: string }) => [x.role, x.text])).toEqual([['user', 'what is for dinner'], ['assistant', 'Pasta.']]);
  });
  it('a volume that cannot be read says so (502), not "no files" (#151)', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    w.provider.execShellOnVolume = async () => ({ code: 125, stdout: '', stderr: 'docker: error during connect' });
    for (const url of [`/v1/agents/${id}/inspect`, `/v1/agents/${id}/inspect/file/MEMORY.md`, `/v1/agents/${id}/inspect/transcript`]) {
      const r = await w.f.inject({ method: 'GET', url, headers: as() });
      expect(r.statusCode).toBe(502);
      expect(r.json().error).toMatch(/Couldn't read the agent's stored files/);
    }
  });
  it('a chat history that cannot be read leaves the file list; its own tab says why', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    volume(w);
    const files = w.provider.execShellOnVolume;
    w.provider.execShellOnVolume = async (ref: string, script: string) => script.includes('hatchabot-inspect')
      ? { code: 3, stdout: '', stderr: 'transcript unreadable: the agent database: ERR_SQLITE_ERROR' }
      : files(ref, script);
    const r = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/inspect`, headers: as() });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ transcriptTurns: null, files: [{ name: 'MEMORY.md', bytes: 12 }, { name: 'SOUL.md', bytes: 5 }] });
    const t = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/inspect/transcript`, headers: as() });
    expect(t.statusCode).toBe(502);
    expect(t.json().error).toBe("Couldn't read the agent's chat history: the agent database: ERR_SQLITE_ERROR. The volume was reached; this part of it could not be read.");
  });
  it('the mock runtime answers as an agent with no conversation', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const r = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/inspect`, headers: as() });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ files: [], transcriptTurns: 0 });
    const t = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/inspect/transcript`, headers: as() });
    expect(t.statusCode).toBe(200);
    expect(t.json()).toEqual({ turns: [], totalTurns: 0 });
  });
  it('only the six known files, only the owner, and only agents with a volume', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    volume(w);
    expect((await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/inspect/file/openclaw.json`, headers: as() })).statusCode).toBe(400);
    expect((await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/inspect/file/..%2Fetc%2Fpasswd`, headers: as() })).statusCode).toBe(400);
    for (const u of ['inspect', 'inspect/file/SOUL.md', 'inspect/transcript']) {
      expect((await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/${u}`, headers: as(OTHER) })).statusCode, u).toBe(404);
    }
    w.store.insertAgent({ id: 'planned', ownerId: OWNER, name: 'Planned', slug: 'planned', state: 'PLANNED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    w.store.insertMembership({ id: 'm-planned', agentId: 'planned', userId: OWNER, role: 'owner', status: 'active' });
    for (const u of ['inspect', 'inspect/file/SOUL.md', 'inspect/transcript']) {
      expect((await w.f.inject({ method: 'GET', url: `/v1/agents/planned/${u}`, headers: as() })).statusCode, u).toBe(409);
    }
  });
});

describe('forgetting a peer server', () => {
  it('drops the row and its token; another owner\'s peer is 404', async () => {
    const w = await world();
    w.store.insertPeer({ id: 'pe1', ownerId: OWNER, name: 'laptop', url: 'https://laptop.example.com', secretRef: 'peer/pe1', createdAt: 'now' });
    await w.secrets.put('peer/pe1', 'fake-peer-token');
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/peers/pe1', headers: as(OTHER) })).statusCode).toBe(404);
    const r = await w.f.inject({ method: 'DELETE', url: '/v1/peers/pe1', headers: as() });
    expect(r.statusCode).toBe(200);
    expect(w.store.getPeer(OWNER, 'pe1')).toBeUndefined();
    expect(w.secrets.map.has('peer/pe1')).toBe(false);
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/peers/pe1', headers: as() })).statusCode).toBe(404);
  });

  it('a token that cannot be removed keeps the peer, and the answer says so (HB-1024)', async () => {
    const w = await world();
    w.store.insertPeer({ id: 'pe1', ownerId: OWNER, name: 'laptop', url: 'https://laptop.example.com', secretRef: 'peer/pe1', createdAt: 'now' });
    await w.secrets.put('peer/pe1', 'fake-peer-token');
    const del = w.secrets.deleteOn.bind(w.secrets);
    w.secrets.deleteOn = () => { throw new Error('disk is read-only'); };
    const r = await w.f.inject({ method: 'DELETE', url: '/v1/peers/pe1', headers: as() });
    w.secrets.deleteOn = del;
    expect(r.statusCode).toBe(500);
    expect(r.json().error).toBe("Couldn't remove laptop's token here. It is still listed: forget it again.");
    expect(w.store.getPeer(OWNER, 'pe1')).toBeDefined();
    expect(w.secrets.map.has('peer/pe1')).toBe(true);
  });
});

describe('unlinking my chat identities', () => {
  it('Telegram: the account forgets my id', async () => {
    const w = await world();
    w.store.setAccountTelegram(OWNER, '424242');
    expect(w.store.accountTelegram(OWNER)).toBe('424242');
    const r = await w.f.inject({ method: 'DELETE', url: '/v1/account/telegram', headers: as() });
    expect(r.json()).toEqual({ unlinked: true });
    expect(w.store.accountTelegram(OWNER)).toBeUndefined();
  });
  it('Discord: every agent forgets me, and says how many did', async () => {
    const w = await world();
    const a = await seedRunningAgent(w, { id: 'a1', slug: 'one', accountId: 'onebot' });
    const b = await seedRunningAgent(w, { id: 'a2', slug: 'two', accountId: 'twobot' });
    expect(w.store.bindMemberIdentity(a, OWNER, 'discord', '111111111111111111')).toBe(true);
    expect(w.store.bindMemberIdentity(b, OWNER, 'discord', '111111111111111111')).toBe(true);
    const r = await w.f.inject({ method: 'DELETE', url: '/v1/account/discord', headers: as() });
    expect(r.json()).toEqual({ unlinked: true, agents: 2 });
    expect(w.store.memberIdentities(a, OWNER).discord).toBeUndefined();
    expect(w.store.memberIdentities(b, OWNER).discord).toBeUndefined();
    // Nothing else of mine is touched.
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/account/discord', headers: as(OTHER) })).json().agents).toBe(0);
  });
  it("Discord: a failed scrub keeps that agent's binding and says so, so unlinking again can retry (review 2026-10-23 R08)", async () => {
    const w = await world();
    const a = await seedRunningAgent(w, { id: 'a1', slug: 'one', accountId: 'onebot' });
    const b = await seedRunningAgent(w, { id: 'a2', slug: 'two', name: 'Garden', accountId: 'twobot' });
    for (const id of [a, b]) w.store.insertChannel({ id: `dc-${id}`, agentId: id, kind: 'discord', accountId: `app-${id}`, secretRef: `chan/${id}`, deepLink: 'https://discord.example/x', createdAt: 'now' });
    expect(w.store.bindMemberIdentity(a, OWNER, 'discord', '111111111111111111')).toBe(true);
    expect(w.store.bindMemberIdentity(b, OWNER, 'discord', '111111111111111111')).toBe(true);
    const discord = { kind: 'discord' as const, destination: '111111111111111111' };
    w.store.adoptionRecovery.markInherited(OWNER, [], [discord]);
    const pending = () => w.store.adoptionRecovery.pending(OWNER, discord.kind, discord.destination);
    expect(pending()).toBe(true);
    const aRef = w.store.getAgent(a)!.runtimeRef!;
    const onVolume = w.provider.execShellOnVolume.bind(w.provider);
    let aFails = true;
    w.provider.execShellOnVolume = async (ref: string, script: string, opts?: any) => {
      if (ref === aRef && aFails) return { code: 1, stdout: '', stderr: 'runner offline' };
      return onVolume(ref, script, opts);
    };
    const r = await w.f.inject({ method: 'DELETE', url: '/v1/account/discord', headers: as() });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ unlinked: false, agents: 1, failed: ['Kitchen'] });
    expect(r.json().error).toMatch(/could not be removed from Kitchen/);
    expect(w.store.memberIdentities(a, OWNER).discord).toBe('111111111111111111'); // kept, so a retry finds it
    expect(w.store.memberIdentities(b, OWNER).discord).toBeUndefined();
    expect(pending()).toBe(true);
    // The runner is back: the retry scrubs that agent and finishes the unlink.
    aFails = false;
    const again = await w.f.inject({ method: 'DELETE', url: '/v1/account/discord', headers: as() });
    expect(again.json()).toEqual({ unlinked: true, agents: 1 });
    expect(pending()).toBe(false);
    expect(w.store.memberIdentities(a, OWNER).discord).toBeUndefined();
  });
  it('Discord: each agent is scrubbed of the id IT knows, when they differ (review 2026-10-23 R09)', async () => {
    const w = await world();
    const a = await seedRunningAgent(w, { id: 'a1', slug: 'one', accountId: 'onebot' });
    const b = await seedRunningAgent(w, { id: 'a2', slug: 'two', accountId: 'twobot' });
    for (const id of [a, b]) w.store.insertChannel({ id: `dc-${id}`, agentId: id, kind: 'discord', accountId: `app-${id}`, secretRef: `chan/${id}`, deepLink: 'https://discord.example/x', createdAt: 'now' });
    expect(w.store.bindMemberIdentity(a, OWNER, 'discord', '111111111111111111')).toBe(true);
    expect(w.store.bindMemberIdentity(b, OWNER, 'discord', '222222222222222222')).toBe(true);
    const scrubs: Array<[string, string]> = [];
    w.provider.execShellOnVolume = async (ref: string, script: string) => { scrubs.push([ref, script]); return { code: 0, stdout: '', stderr: '' }; };
    const r = await w.f.inject({ method: 'DELETE', url: '/v1/account/discord', headers: as() });
    expect(r.json()).toEqual({ unlinked: true, agents: 2 });
    const byRef = Object.fromEntries(scrubs);
    expect(byRef[w.store.getAgent(a)!.runtimeRef!]).toContain('111111111111111111');
    expect(byRef[w.store.getAgent(a)!.runtimeRef!]).not.toContain('222222222222222222');
    expect(byRef[w.store.getAgent(b)!.runtimeRef!]).toContain('222222222222222222');
    expect(byRef[w.store.getAgent(b)!.runtimeRef!]).not.toContain('111111111111111111');
    expect(w.store.agentsWithIdentity(OWNER, 'discord')).toEqual([]);
  });
  it('Discord: each agent is scrubbed and unbound under its lifecycle lock, so a move cannot start in between (HB-1090)', async () => {
    const w = await world();
    const a = await seedRunningAgent(w, { id: 'a1', slug: 'one', accountId: 'onebot' });
    w.store.insertChannel({ id: 'dc-a1', agentId: a, kind: 'discord', accountId: 'app-a1', secretRef: 'chan/dc', deepLink: 'https://discord.example/x', createdAt: 'now' });
    expect(w.store.bindMemberIdentity(a, OWNER, 'discord', '111111111111111111')).toBe(true);
    const { whileBusy, AgentBusyError } = await import('../src/orchestrator/coordination/busy.js');
    let entered!: () => void, release!: () => void;
    const reached = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const scrubbedOn: string[] = [];
    w.provider.execShellOnVolume = (async (ref: string) => { scrubbedOn.push(ref); entered(); await gate; return { code: 0, stdout: '', stderr: '' }; }) as never;
    const unlink = Promise.resolve(w.f.inject({ method: 'DELETE', url: '/v1/account/discord', headers: as() }));
    try {
      await reached;
      // A move (or rebuild) asks for the agent while the scrub waits on its volume: refused.
      await expect(whileBusy(a, async () => 'moved')).rejects.toBeInstanceOf(AgentBusyError);
    } finally { release(); }
    const r = await unlink;
    expect(r.json()).toEqual({ unlinked: true, agents: 1 });
    expect(scrubbedOn).toEqual([w.store.getAgent(a)!.runtimeRef]);
    expect(w.store.memberIdentities(a, OWNER).discord).toBeUndefined();
  });
  it('Discord: a door rest asked for while an agent is scrubbed waits for the binding to go, and does not write the id back (HB-1554)', async () => {
    const w = await world();
    const a = await seedRunningAgent(w, { id: 'a1', slug: 'one', accountId: 'onebot' });
    w.store.insertChannel({ id: 'dc-a1', agentId: a, kind: 'discord', accountId: 'app-a1', secretRef: 'chan/dc', deepLink: 'https://discord.example/x', createdAt: 'now' });
    expect(w.store.bindMemberIdentity(a, OWNER, 'discord', '111111111111111111')).toBe(true);
    const { setDmPolicy } = await import('../src/orchestrator/members/members.js');
    let entered!: () => void, release!: () => void;
    const reached = new Promise<void>((r) => { entered = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const landed: string[] = [];
    w.provider.execShellOnVolume = (async (_ref: string, script: string) => {
      if (script.includes('const drop = ')) { entered(); await gate; landed.push('scrub'); return { code: 0, stdout: '', stderr: '' }; }
      landed.push(script.includes('111111111111111111') ? 'door naming them' : 'door');
      return { code: 0, stdout: 'set\n', stderr: '' };
    }) as never;
    const unlink = Promise.resolve(w.f.inject({ method: 'DELETE', url: '/v1/account/discord', headers: as() }));
    await reached;
    // The sweep rests the agent's Discord door meanwhile, from the store as it reads it then.
    const rest = setDmPolicy({ store: w.store, provider: w.provider }, {
      agentId: a, runtimeRef: w.store.getAgent(a)!.runtimeRef!, kind: 'discord', accountId: 'hatchabot',
      policy: 'allowlist', allowFrom: w.store.listAllowedChannelUserIds(a, 'discord'),
    });
    await new Promise((r) => setTimeout(r, 20));
    release();
    expect((await unlink).json()).toEqual({ unlinked: true, agents: 1 });
    await rest;
    // Was: written while the scrub ran, naming the id, which it put back on the agent's allowFrom.
    expect(landed).toEqual(['scrub']);
    expect(w.store.memberIdentities(a, OWNER).discord).toBeUndefined();
  });
  it('Discord: an agent busy with a move keeps its link and says so; unlinking again afterwards finishes it (HB-1090)', async () => {
    const w = await world();
    const a = await seedRunningAgent(w, { id: 'a1', slug: 'one', accountId: 'onebot' });
    const b = await seedRunningAgent(w, { id: 'a2', slug: 'two', name: 'Garden', accountId: 'twobot' });
    for (const id of [a, b]) w.store.insertChannel({ id: `dc-${id}`, agentId: id, kind: 'discord', accountId: `app-${id}`, secretRef: `chan/${id}`, deepLink: 'https://discord.example/x', createdAt: 'now' });
    expect(w.store.bindMemberIdentity(a, OWNER, 'discord', '111111111111111111')).toBe(true);
    expect(w.store.bindMemberIdentity(b, OWNER, 'discord', '111111111111111111')).toBe(true);
    const { markBusy, clearBusy } = await import('../src/orchestrator/coordination/busy.js');
    markBusy(a);
    try {
      const r = await w.f.inject({ method: 'DELETE', url: '/v1/account/discord', headers: as() });
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json()).toMatchObject({ unlinked: false, agents: 1, busy: ['Kitchen'] });
      expect(r.json().error).toMatch(/Kitchen yet: it is busy/);
      expect(w.store.memberIdentities(a, OWNER).discord).toBe('111111111111111111');
      expect(w.store.memberIdentities(b, OWNER).discord).toBeUndefined();
    } finally { clearBusy(a); }
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/account/discord', headers: as() })).json()).toEqual({ unlinked: true, agents: 1 });
    expect(w.store.memberIdentities(a, OWNER).discord).toBeUndefined();
  });
  it('Discord: one agent busy and another unreachable: each is named for what it is (HB-1090)', async () => {
    const w = await world();
    const a = await seedRunningAgent(w, { id: 'a1', slug: 'one', accountId: 'onebot' });
    const b = await seedRunningAgent(w, { id: 'a2', slug: 'two', name: 'Garden', accountId: 'twobot' });
    for (const id of [a, b]) w.store.insertChannel({ id: `dc-${id}`, agentId: id, kind: 'discord', accountId: `app-${id}`, secretRef: `chan/${id}`, deepLink: 'https://discord.example/x', createdAt: 'now' });
    expect(w.store.bindMemberIdentity(a, OWNER, 'discord', '111111111111111111')).toBe(true);
    expect(w.store.bindMemberIdentity(b, OWNER, 'discord', '111111111111111111')).toBe(true);
    w.provider.execShellOnVolume = (async () => ({ code: 1, stdout: '', stderr: 'runner offline' })) as never;
    const { markBusy, clearBusy } = await import('../src/orchestrator/coordination/busy.js');
    markBusy(a);
    try {
      const r = await w.f.inject({ method: 'DELETE', url: '/v1/account/discord', headers: as() });
      expect(r.statusCode, r.body).toBe(502);
      expect(r.json()).toMatchObject({ unlinked: false, agents: 0, busy: ['Kitchen'] });
      expect(r.json().failed.sort()).toEqual(['Garden', 'Kitchen']);
      const said = r.json().error as string;
      // The unreachable one is asked about its machine; the busy one is not.
      expect(said).toMatch(/could not be removed from Garden — is the machine it runs on awake\?/);
      expect(said).not.toMatch(/Kitchen[^.]*awake/);
      expect(said).toMatch(/Kitchen is busy with another change \(a move or a rebuild\) and still knows it: unlink again in a moment\./);
      expect(w.store.memberIdentities(a, OWNER).discord).toBe('111111111111111111');
      expect(w.store.memberIdentities(b, OWNER).discord).toBe('111111111111111111');
    } finally { clearBusy(a); }
  });
});

describe('sending an agent to someone\'s inbox', () => {
  it('needs identity mode and a real address; foreign agents are 404', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/send`, headers: as(OTHER), payload: { toEmail: 'bob@example.com' } })).statusCode).toBe(404);
    const noAddr = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/send`, headers: as(), payload: { toEmail: 'not-an-address' } });
    expect(noAddr.statusCode).toBe(400);
    expect(noAddr.json().error).toMatch(/recipient email/);
    // A long non-address is refused before the regex sees it: the pattern was O(n²) on it (CodeQL js/polynomial-redos).
    // Its cost in CPU time, not the wall clock a loaded machine stretches (HB-1631): the request runs in this
    // process (inject), so the process's CPU time is the route's, and a backtracking regex's.
    const cpu = process.cpuUsage();
    const long = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/send`, headers: as(), payload: { toEmail: 'a@' + '!.'.repeat(100_000) + '@' } });
    const spent = process.cpuUsage(cpu);
    expect(long.statusCode).toBe(400);
    expect((spent.user + spent.system) / 1000).toBeLessThan(2000);
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/send`, headers: as(), payload: { toEmail: 'a'.repeat(250) + '@b.co' } })).statusCode).toBe(400);
    const pw = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/send`, headers: as(), payload: { toEmail: 'bob@example.com' } });
    expect(pw.statusCode).toBe(400);
    expect(pw.json().error).toMatch(/identity/);
    expect(w.store.listInbox(OTHER, 'bob@example.com')).toHaveLength(0);
  });
  it('in identity mode it lands in the recipient\'s inbox as a secret-free template, and dismiss hides it', async () => {
    const w = await world({ authMode: 'identity' });
    const id = await seedRunningAgent(w, { botToken: 'fake-token-D' });
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/send`, headers: as(), payload: { toEmail: 'Bob@Example.com', message: 'try this' } });
    expect(r.statusCode, r.body).toBe(201);
    const shares = w.store.listInbox(OTHER, 'bob@example.com');
    expect(shares).toHaveLength(1);
    expect(shares[0]).toMatchObject({ agentName: 'Kitchen', message: 'try this' });
    const blob = w.store.getShareFor(shares[0]!.id, OTHER, 'bob@example.com')!.blob;
    expect(blob.toString('latin1')).not.toContain('fake-token-D');

    const inbox = await w.f.inject({ method: 'GET', url: '/v1/inbox', headers: as(OTHER) });
    expect(inbox.json().shares).toEqual([]); // unclaimed: it binds to the email on sign-in
    // Dismiss is the recipient's call: claim it for them, then dismiss.
    w.store.claimSharesForEmail(OTHER, 'bob@example.com');
    expect((await w.f.inject({ method: 'POST', url: `/v1/inbox/${shares[0]!.id}/dismiss`, headers: as() })).statusCode).toBe(404);
    const d = await w.f.inject({ method: 'POST', url: `/v1/inbox/${shares[0]!.id}/dismiss`, headers: as(OTHER) });
    expect(d.json()).toEqual({ dismissed: true });
    expect(w.store.getShareFor(shares[0]!.id, OTHER, 'bob@example.com')).toBeUndefined();
    expect((await w.f.inject({ method: 'POST', url: `/v1/inbox/${shares[0]!.id}/dismiss`, headers: as(OTHER) })).statusCode).toBe(404);
  });
});

describe('the agent\'s QR code', () => {
  it('encodes the Telegram deep link; no bot or not mine → 404', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const r = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/qr.svg`, headers: as() });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toMatch(/svg/);
    expect(r.body).toContain('<svg');
    expect((await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/qr.svg`, headers: as(OTHER) })).statusCode).toBe(404);
    w.store.insertAgent({ id: 'web', ownerId: OWNER, name: 'Web', slug: 'web', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    expect((await w.f.inject({ method: 'GET', url: '/v1/agents/web/qr.svg', headers: as() })).statusCode).toBe(404);
  });
});

describe('"anyone can knock"', () => {
  it('flips the flag live on a running agent, refuses junk, and hides foreign agents', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    // What the real policy write answers when it changed the config.
    w.provider.execResponses.set('sh-volume', { code: 0, stdout: 'set\n', stderr: '' });
    expect(w.store.getAgent(id)?.allowKnocks).toBe(false);
    const before = w.provider.execLog.length;
    const on = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/allow-knocks`, headers: as(), payload: { on: true } });
    expect(on.json()).toEqual({ allowKnocks: true });
    expect(w.store.getAgent(id)?.allowKnocks).toBe(true);
    expect(w.provider.execLog.length).toBeGreaterThan(before); // the door opened now, not at the next rebuild
    const off = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/allow-knocks`, headers: as(), payload: { on: false } });
    expect(off.json()).toEqual({ allowKnocks: false });
    expect(w.store.getAgent(id)?.allowKnocks).toBe(false);
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/allow-knocks`, headers: as(), payload: { on: 'yes' } })).statusCode).toBe(400);
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/allow-knocks`, headers: as(OTHER), payload: { on: true } })).statusCode).toBe(404);
  });

  it('a running bot that does not take the change: refused, the setting stays as it was, a door it did open rests again (HB-0995)', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    // A second app, so one door can open and the next fail.
    w.store.insertChannel({ id: 'c-discord', agentId: id, kind: 'discord', accountId: '1234567890123456789', secretRef: 'chan/d', deepLink: 'https://x', createdAt: 'now' });
    w.store.bindMemberIdentity(id, w.owner, 'discord', '111111111111111111');
    const writes: string[] = [];
    w.provider.execShellOnVolume = (async (_ref: string, script: string) => {
      const target = /const t = (\{.*?\});/.exec(script)?.[1];
      const t = target ? JSON.parse(target) as { channel: string; policy: string } : undefined;
      if (t) writes.push(`${t.channel}:${t.policy}`);
      // Telegram's volume answers; Discord's write fails, as an unavailable volume does.
      return t?.channel === 'discord' ? { code: 1, stdout: '', stderr: 'volume unavailable' } : { code: 0, stdout: 'set\n', stderr: '' };
    }) as never;
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/allow-knocks`, headers: as(), payload: { on: true } });
    expect(r.statusCode, r.body).toBe(502);
    expect(r.json()).toMatchObject({ allowKnocks: false, error: expect.stringContaining('invite only') });
    expect(w.store.getAgent(id)?.allowKnocks).toBe(false);
    // Telegram opened, Discord refused, Telegram rested again.
    expect(writes).toEqual(['telegram:pairing', 'discord:pairing', 'telegram:allowlist', 'discord:allowlist']);
    // Every volume answering: on, as before.
    w.provider.execShellOnVolume = (async () => ({ code: 0, stdout: 'set\n', stderr: '' })) as never;
    const ok = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/allow-knocks`, headers: as(), payload: { on: true } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ allowKnocks: true });
    expect(w.store.getAgent(id)?.allowKnocks).toBe(true);
  });

  it('an app its running config does not have (an image without its plugin) is nothing to open, not a refusal (HB-0995)', async () => {
    for (const absent of ['no-account', 'no-config']) {
      const w = await world();
      // An agent of its own: what an earlier test asserted on a1's volume is remembered (dmPolicyMemo.ts).
      const id = await seedRunningAgent(w, { id: `knock-${absent}`, slug: `knock-${absent}` });
      w.store.insertChannel({ id: 'c-discord', agentId: id, kind: 'discord', accountId: '1234567890123456789', secretRef: 'chan/d', deepLink: 'https://x', createdAt: 'now' });
      const writes: string[] = [];
      w.provider.execShellOnVolume = (async (_ref: string, script: string) => {
        const target = /const t = (\{.*?\});/.exec(script)?.[1];
        const t = target ? JSON.parse(target) as { channel: string; policy: string } : undefined;
        if (t) writes.push(`${t.channel}:${t.policy}`);
        // What the real script prints when the config has no Discord account (or no config at all).
        return { code: 0, stdout: t?.channel === 'discord' ? `${absent}\n` : 'set\n', stderr: '' };
      }) as never;
      const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/allow-knocks`, headers: as(), payload: { on: true } });
      expect(r.statusCode, `${absent}: ${r.body}`).toBe(200);
      expect(r.json()).toEqual({ allowKnocks: true });
      expect(w.store.getAgent(id)?.allowKnocks).toBe(true);
      // Telegram was opened, and not rested again.
      expect(writes).toEqual(['telegram:pairing', 'discord:pairing']);
    }
  });

  it('turned on while it rebuilds: the door opens on what runs once the rebuild ends (HB-1156)', async () => {
    const w = await world();
    const id = await seedRunningAgent(w, { id: 'knock-rebuild', slug: 'knock-rebuild' });
    const writes: string[] = [];
    w.provider.execShellOnVolume = (async (_ref: string, script: string) => {
      const target = /const t = (\{.*?\});/.exec(script)?.[1];
      const t = target ? JSON.parse(target) as { channel: string; policy: string } : undefined;
      if (t) writes.push(`${t.channel}:${t.policy}`);
      return { code: 0, stdout: 'set\n', stderr: '' };
    }) as never;
    // A rebuild under way, its config (with the door shut) already written.
    w.store.setAgentState(id, 'REBUILDING');
    markBusy(id);
    try {
      const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/allow-knocks`, headers: as(), payload: { on: true } });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toEqual({ allowKnocks: true });
      expect(writes).toEqual([]); // nothing running to write to yet
      w.store.setAgentState(id, 'RUNNING');
    } finally { clearBusy(id); }
    await vi.waitFor(() => expect(writes).toEqual(['telegram:pairing']));
    expect(w.store.getAgent(id)?.allowKnocks).toBe(true);
  });

  it('turned on while it rebuilds, and its bot then refuses the door: the setting stays as answered, and its timeline says the door did not open (HB-1156)', async () => {
    const w = await world();
    const id = await seedRunningAgent(w, { id: 'knock-rebuild-refused', slug: 'knock-rebuild-refused' });
    w.provider.execShellOnVolume = (async () => ({ code: 1, stdout: '', stderr: 'volume unavailable' })) as never;
    w.store.setAgentState(id, 'REBUILDING');
    markBusy(id);
    try {
      const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/allow-knocks`, headers: as(), payload: { on: true } });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ allowKnocks: true });
      w.store.setAgentState(id, 'RUNNING');
    } finally { clearBusy(id); }
    const failed = () => w.store.listEvents([id]).find((e) => e.event === 'agent.knock_door_failed');
    await vi.waitFor(() => expect(failed()).toBeTruthy());
    expect(failed()?.detail).toMatchObject({ kind: 'telegram', why: expect.any(String) });
    expect(eventLabel('agent.knock_door_failed', failed()!.detail)).toMatch(/did not take the change .* Rebuild it/);
    // Kept on, as the owner was answered: its next build writes the door from it.
    expect(w.store.getAgent(id)?.allowKnocks).toBe(true);
  });

  it('a stopped agent saves the choice for its next build, with nothing to write live', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    w.store.setAgentState(id, 'STOPPED');
    w.provider.execShellOnVolume = (async () => ({ code: 1, stdout: '', stderr: 'not reached' })) as never;
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/allow-knocks`, headers: as(), payload: { on: true } });
    expect(r.statusCode, r.body).toBe(200);
    expect(w.store.getAgent(id)?.allowKnocks).toBe(true);
  });
});

describe('managed mode (a hosted Hatchabot)', () => {
  afterEach(() => { delete process.env.HATCHABOT_MANAGED_BY; delete process.env.HATCHABOT_SUPPORT_URL; delete process.env.HATCHABOT_NOTICE; });
  it('/v1/config names who runs it, where to get help, and the notice; nothing of that on a home box', async () => {
    const w = await world();
    let c = (await w.f.inject({ method: 'GET', url: '/v1/config' })).json();
    expect(c.managed).toBeUndefined();
    expect(c.notice).toBeUndefined();
    process.env.HATCHABOT_MANAGED_BY = 'Hatchabot Cloud';
    process.env.HATCHABOT_SUPPORT_URL = 'https://hatchabot.com/help';
    process.env.HATCHABOT_NOTICE = 'Maintenance Sunday 03:00 UTC, about ten minutes.';
    c = (await w.f.inject({ method: 'GET', url: '/v1/config' })).json();
    expect(c.managed).toEqual({ by: 'Hatchabot Cloud', supportUrl: 'https://hatchabot.com/help' });
    expect(c.notice).toBe('Maintenance Sunday 03:00 UTC, about ten minutes.');
  });
});
