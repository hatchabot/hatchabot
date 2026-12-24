import Fastify from 'fastify';
import { testWorld } from './helpers/testWorld.js';
import { markPublicSocket } from '../src/api/trust.js';
import { registerConfigRoutes } from '../src/api/machine/configRoutes.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { envSettings } from '../src/config/envCatalog.js';
import { setLiveSetting } from '../src/config/liveSettings.js';
import { createAppConfig } from '../src/orchestrator/reach/appConfig.js';
import { createCapacity } from '../src/orchestrator/lifecycle/capacity.js';

/**
 * What GET /v1/config says of the install's settings (HB-1650): who runs a
 * hosted install, its notice, the agent cap the page counts against, and the
 * Google sign-in project. Each is read at every request, with the same
 * default and parse as before, the agent cap with the parse its enforcement
 * reads (HB-1730). Names and keys are made up.
 */

afterEach(() => vi.unstubAllEnvs());

const NAMES = [
  'HATCHABOT_MANAGED_BY', 'HATCHABOT_SUPPORT_URL', 'HATCHABOT_NOTICE', 'HATCHABOT_MAX_AGENTS_PER_ACCOUNT',
  'HATCHABOT_GCP_PROJECT', 'HATCHABOT_IDENTITY_API_KEY', 'HATCHABOT_GOOGLE_CLIENT_ID',
] as const;
const unsetAll = () => { for (const name of NAMES) vi.stubEnv(name, undefined); };

function appConfig(authMode: 'password' | 'accounts' | 'identity' = 'accounts') {
  return createAppConfig({
    authMode: () => authMode, countLocalAccounts: () => 1, localAccountsOn: () => true, loopbackIsRemote: () => false,
    rebuildsAtOnce: () => 6, appUrl: () => 'http://box.example:8080', linkUrl: () => undefined,
  });
}

describe('the app config', () => {
  it('public config exposes only the agent cap to a member with an admitted public session', async () => {
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', '7');
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_MEMBER', '3');
    vi.stubEnv('HATCHABOT_MAX_AGENTS_TOTAL', '5');
    const app = Fastify();
    let fromPublic = true;
    app.addHook('onRequest', async req => { if (fromPublic) markPublicSocket(req.raw.socket); });
    const { store } = testWorld({ localOwner: 'host' });
    store.insertAIProfile({ id: 'p', ownerId: 'member', name: 'AI', vendor: 'openai', kind: 'api_key', model: 'm', secretRef: 'ai/p', createdAt: 'now' });
    for (const [id, ownerId, state] of [
      ['one', 'member', 'RUNNING'], ['two', 'member', 'RUNNING'], ['three', 'member', 'STOPPED'],
      ['old', 'member', 'ARCHIVED'], ['shared', 'host', 'RUNNING'],
    ] as const) {
      store.insertAgent({ id, ownerId, slug: id, name: id, state, aiProfileId: 'p', hostId: 'h1',
        persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    }
    store.insertMembership({ id: 'm', userId: 'member', agentId: 'shared', role: 'user', status: 'active' });
    const capacity = createCapacity({ store });
    let admitted = true;
    const refuseSession = vi.fn((_req: unknown, _ownerId: string) => admitted ? undefined : 'second factor not given');
    registerConfigRoutes(app, { reach: { config: appConfig() }, lifecycle: { capacity } } as never, {
      principalFromCookieHeader: cookie => {
        if (cookie === 'hatchabot_session=member') return { ownerId: 'member', via: 'password' };
        if (cookie === 'hatchabot_session=host') return { ownerId: 'host', via: 'password' };
      },
      publicAccess: { refuseSession } as never,
    });
    try {
      const config = async (cookie?: string) => {
        const response = await app.inject({ url: '/v1/config?agentRoom=1', headers: cookie ? { cookie } : {} });
        expect(response.statusCode).toBe(200);
        return response.json();
      };
      const expectSignInView = (view: Record<string, unknown>) => {
        expect(view).toMatchObject({ publicAddress: true, authMode: 'accounts', localAccounts: true, needsSetup: false });
        for (const field of ['maxAgentsPerAccount', 'agentRoom', 'appUrl', 'notice', 'rebuildConcurrency', 'setupCodeRequired']) {
          expect(view).not.toHaveProperty(field);
        }
      };
      expectSignInView(await config());
      expectSignInView(await config('hatchabot_session=expired'));
      expect(refuseSession).not.toHaveBeenCalled();
      const member = await config('hatchabot_session=member');
      expect(refuseSession).toHaveBeenCalledWith(expect.anything(), 'member');
      expect(member.agentRoom).toMatchObject({ liveAgents: 3, remainingAgents: 0 });
      expect(member.agentRoom.problem).toMatch(/Members may run up to 3/);
      expect(member.maxAgentsPerAccount).toBe(7);
      for (const field of ['appUrl', 'notice', 'rebuildConcurrency', 'setupCodeRequired']) expect(member).not.toHaveProperty(field);
      admitted = false;
      expectSignInView(await config('hatchabot_session=member'));
      fromPublic = false;
      expect((await config('hatchabot_session=member')).agentRoom).toEqual(member.agentRoom);
      vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_MEMBER', '1');
      const host = await config('hatchabot_session=host');
      expect(host.agentRoom).toMatchObject({ liveAgents: 1, remainingAgents: 1 });
      vi.stubEnv('HATCHABOT_MAX_AGENTS_TOTAL', '4');
      expect((await config('hatchabot_session=host')).agentRoom).toMatchObject({ liveAgents: 1, remainingAgents: 0, problem: expect.stringMatching(/capacity of 4/) });
    } finally { await app.close(); }
  });

  it('names a hosted install and its notice, trimmed, read at each request; blank is none, and a support link only with who runs it', () => {
    unsetAll();
    const config = appConfig();
    expect(config.view(false)).toMatchObject({ managed: undefined, notice: undefined });
    // Set while the app runs: the next request says so.
    vi.stubEnv('HATCHABOT_MANAGED_BY', '  Example Hosting  ');
    expect(config.view(false).managed).toEqual({ by: 'Example Hosting', supportUrl: undefined });
    vi.stubEnv('HATCHABOT_SUPPORT_URL', ' https://help.example.org/hatchabot ');
    expect(config.view(false).managed).toEqual({ by: 'Example Hosting', supportUrl: 'https://help.example.org/hatchabot' });
    vi.stubEnv('HATCHABOT_SUPPORT_URL', '   ');
    expect(config.view(false).managed).toEqual({ by: 'Example Hosting', supportUrl: undefined });
    vi.stubEnv('HATCHABOT_SUPPORT_URL', 'https://help.example.org/hatchabot');
    for (const blank of ['', '   ']) {
      vi.stubEnv('HATCHABOT_MANAGED_BY', blank);
      expect(config.view(false).managed, JSON.stringify(blank)).toBeUndefined();
    }
    vi.stubEnv('HATCHABOT_NOTICE', '  Maintenance tonight at 22:00  ');
    expect(config.view(false).notice).toBe('Maintenance tonight at 22:00');
    vi.stubEnv('HATCHABOT_NOTICE', '  ');
    expect(config.view(false).notice).toBeUndefined();
    // The public address hears who runs it, never the notice.
    vi.stubEnv('HATCHABOT_MANAGED_BY', 'Example Hosting');
    vi.stubEnv('HATCHABOT_NOTICE', 'Maintenance tonight');
    const pub = config.view(true);
    expect(pub.managed).toEqual({ by: 'Example Hosting', supportUrl: 'https://help.example.org/hatchabot' });
    expect(pub).not.toHaveProperty('notice');
  });

  it('gives the page the agent cap the create path enforces, read at each request: 10 by default, 0 for no cap (HB-1730)', () => {
    unsetAll();
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_MEMBER', undefined);
    vi.stubEnv('HATCHABOT_MAX_AGENTS_TOTAL', undefined);
    const config = appConfig();
    const cap = () => config.view(false).maxAgentsPerAccount;
    // Whether creating one more agent is refused for an account with `live` agents (capacity.ts, the claim the create route makes).
    const refused = (live: number) => {
      const agents = Array.from({ length: live }, (_, i) => ({ id: `a${i}`, state: 'RUNNING' }));
      const capacity = createCapacity({ store: { listAgents: () => agents, countLiveAgents: () => live } as never });
      const problem = capacity.claim('request', 'member', () => false);
      capacity.release('request');
      return problem !== undefined;
    };
    expect(cap()).toBe(10);
    for (const [raw, page] of [['3', 3], [' 3 ', 3], ['2.5', 2.5], ['0', 0], ['0.0e-400', 0], ['-1e-400', 10], ['1e-400', 10], ['', 10], ['-1', 10], ['abc', 10], ['Infinity', 10]] as const) {
      vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', raw);
      expect(cap(), JSON.stringify(raw)).toBe(page);
      // The page says "at the limit" (create.js: a cap, and live >= cap) exactly where a create is refused.
      for (const live of [0, 1, 2, 3, 4, 9, 10, 11]) expect(refused(live), `${JSON.stringify(raw)} with ${live}`).toBe(page > 0 && live >= page);
    }
    // Strangers at the public address are not told the cap.
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', '3');
    expect(config.view(true)).not.toHaveProperty('maxAgentsPerAccount');
  });

  it('hands Google sign-in its project, key and client as written, in identity mode only', () => {
    unsetAll();
    expect(appConfig('identity').view(false).identity).toEqual({ projectId: undefined, apiKey: undefined, googleClientId: undefined });
    const config = appConfig('identity');
    vi.stubEnv('HATCHABOT_GCP_PROJECT', 'example-household');
    vi.stubEnv('HATCHABOT_IDENTITY_API_KEY', ' made-up-key ');
    vi.stubEnv('HATCHABOT_GOOGLE_CLIENT_ID', '');
    expect(config.view(false).identity).toEqual({ projectId: 'example-household', apiKey: ' made-up-key ', googleClientId: '' });
    expect(config.view(true).identity).toEqual({ projectId: 'example-household', apiKey: ' made-up-key ', googleClientId: '' });
    expect(appConfig('accounts').view(false).identity).toBeUndefined();
  });

  it('takes a missing value from the catalogue, and a live value over the inherited one, at each request', () => {
    unsetAll();
    const config = appConfig('identity');
    const entries = [envSettings.managedBy, envSettings.supportUrl, envSettings.notice, envSettings.maxAgentsPerAccount, envSettings.gcpProject] as const;
    const was = entries.map((entry) => entry.default);
    try {
      envSettings.managedBy.default = ' Example Hosting ';
      envSettings.supportUrl.default = 'https://help.example.org';
      envSettings.notice.default = 'Hello from the catalogue';
      envSettings.maxAgentsPerAccount.default = '4';
      envSettings.gcpProject.default = 'example-default-project';
      expect(config.view(false)).toMatchObject({
        managed: { by: 'Example Hosting', supportUrl: 'https://help.example.org' }, notice: 'Hello from the catalogue',
        maxAgentsPerAccount: 4, identity: { projectId: 'example-default-project' },
      });
    } finally { entries.forEach((entry, i) => { entry.default = was[i]!; }); }

    vi.stubEnv('HATCHABOT_MANAGED_BY', 'Example Hosting');
    vi.stubEnv('HATCHABOT_NOTICE', 'Inherited notice');
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', '3');
    vi.stubEnv('HATCHABOT_GCP_PROJECT', 'example-household');
    setLiveSetting('HATCHABOT_NOTICE', ' Live notice ');
    setLiveSetting('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', '5');
    setLiveSetting('HATCHABOT_GCP_PROJECT', 'example-live-project');
    expect(config.view(false)).toMatchObject({ notice: 'Live notice', maxAgentsPerAccount: 5, identity: { projectId: 'example-live-project' } });
    // A live clear masks the inherited value: as if unset.
    setLiveSetting('HATCHABOT_MANAGED_BY', undefined);
    setLiveSetting('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', undefined);
    expect(config.view(false)).toMatchObject({ managed: undefined, maxAgentsPerAccount: 10 });
  });
});
