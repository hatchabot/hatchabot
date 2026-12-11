import { expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import * as routes from '../src/api/routes.js';
import { SecretNotFoundError } from '../src/secrets/secretStore.js';
import { APP_DEFAULT, MemSecrets, offline, testWorld, type SecretCall } from './helpers/testWorld.js';
import { as, makeWorld, restartWorld } from './support/world.js';
import { publicApp } from './helpers/publicApp.js';

it('exposes a bot seeded before registration with a custom secret store', async () => {
  const secrets = new MemSecrets();
  const world = testWorld({ localOwner: 'pool-owner', secrets });
  const { f, db, channel } = world;
  onTestFinished(async () => {
    await f.close();
    db.close();
  });
  await channel.pool.addToPool('sample_bot', 'made-up-bot-value', 'pool-owner');
  const registered = await world.register();
  onTestFinished(() => registered.stop());
  const pool = await f.inject({ url: '/v1/pool', headers: as('pool-owner') });
  expect(pool.statusCode).toBe(200);
  expect(pool.json()).toMatchObject({ availableBots: 1, bots: [{ username: 'sample_bot', mine: true }] });
  await expect(secrets.get('telegram/bot/sample_bot')).resolves.toBe('made-up-bot-value');
});

it('returns the existing store and its database handle', async () => {
  const store = new Store(new Database(':memory:'));
  const world = testWorld({ store });
  try {
    expect(world.store).toBe(store);
    expect(world.db).toBe(store.rawDb());
  } finally {
    await world.f.close();
    store.rawDb().close();
  }
});

it('supplies offline transports on first registration and restart', async () => {
  const register = vi.spyOn(routes, 'registerRoutes');
  const globalFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected global fetch'));
  const first = await makeWorld();
  const restarted = await restartWorld(first);
  try {
    expect(register.mock.calls).toHaveLength(2);
    for (const [, deps] of register.mock.calls) {
      for (const transport of [deps.searchFetch, deps.peerFetch, deps.oauthFetch, deps.pushFetch]) {
        expect(transport).toBeTypeOf('function');
        expect(transport).not.toBe(globalThis.fetch);
      }
      await expect(deps.searchFetch!('https://search.invalid')).rejects.toThrow('offline');
      await expect(deps.peerFetch!('https://peer.invalid')).rejects.toThrow('offline');
      await expect(deps.oauthFetch!('https://api.telegram.org')).rejects.toThrow('offline');
      expect((await deps.pushFetch!('https://push.invalid')).ok).toBe(false);
    }
    const check = await restarted.f.inject({ method: 'POST', url: '/v1/web-search/check', headers: as() });
    expect(check.statusCode).toBe(200);
    expect(globalFetch).not.toHaveBeenCalled();
  } finally {
    restarted.routes!.stop();
    await restarted.f.close();
    restarted.db!.close();
    vi.restoreAllMocks();
  }
});

it('refuses a ref with nothing under it as the real stores do, and answers in the same turn with no hook', async () => {
  const kept = new Map([['ai/p1', 'made-up-key']]);
  const secrets = new MemSecrets({ map: kept });
  await expect(secrets.get('ai/p1')).resolves.toBe('made-up-key');
  await expect(secrets.get('ai/none')).rejects.toBeInstanceOf(SecretNotFoundError);
  // The test's map is the store's: what one writes, the other reads.
  void secrets.put('chan/a1', 'made-up-bot');
  expect(kept.get('chan/a1')).toBe('made-up-bot');
  void secrets.delete('ai/p1');
  expect(kept.has('ai/p1')).toBe(false);
});

it('lets a test count, hold or fail its calls with before and after, set at the start or later', async () => {
  const calls: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const secrets = new MemSecrets({
    before: ({ op, ref }: SecretCall) => {
      calls.push(`${op} ${ref}`);
      if (op === 'delete') throw new Error('made-up refusal');
      if (ref === 'held') return gate;
    },
  });
  secrets.after = ({ op, ref, value }) => { calls.push(`done ${op} ${ref}${value === undefined ? '' : ` ${value}`}`); };
  await secrets.put('ai/p1', 'one');
  await expect(secrets.delete('ai/p1')).rejects.toThrow('made-up refusal');
  expect(secrets.map.get('ai/p1')).toBe('one');
  const held = secrets.put('held', 'two');
  await Promise.resolve();
  expect(secrets.map.has('held')).toBe(false);
  open();
  await held;
  await expect(secrets.get('held')).resolves.toBe('two');
  expect(calls).toEqual(['put ai/p1', 'done put ai/p1 one', 'delete ai/p1', 'put held', 'done put held two', 'get held', 'done get held two']);
});

it('lets `after` only observe: one that throws has its call undone, an async one does not type-check, and a refused get reaches `before` alone', async () => {
  const seen: string[] = [];
  const secrets = new MemSecrets({
    map: new Map([['kept', 'old']]),
    before: ({ op, ref }) => { seen.push(`before ${op} ${ref}`); },
    after: ({ op }) => { if (op !== 'get') throw new Error('made-up disk full'); },
  });
  await expect(secrets.put('fresh', 'new')).rejects.toThrow(/use `before`/);
  await expect(secrets.put('kept', 'new')).rejects.toThrow(/undone/);
  await expect(secrets.delete('kept')).rejects.toThrow(/undone/);
  // Written or failed, never both: as before each call.
  expect([...secrets.map]).toEqual([['kept', 'old']]);
  secrets.after = () => { seen.push('after'); };
  await expect(secrets.get('missing')).rejects.toBeInstanceOf(SecretNotFoundError);
  expect(seen.slice(-2)).toEqual(['before delete kept', 'before get missing']);
  // @ts-expect-error an async `after` would be dropped unawaited: hold a call in `before`
  void new MemSecrets({ after: async () => {} });
});

it('sends every way out of the machine through `outside` when a test gives it, and a transport handed to register still wins', async () => {
  const asked: string[] = [];
  const outside = (async (input: string | URL | Request) => {
    asked.push(String(input instanceof Request ? input.url : input));
    throw new Error('made-up network refusal');
  }) as typeof fetch;
  const register = vi.spyOn(routes, 'registerRoutes');
  const world = testWorld({ outside });
  const search = (async () => new Response('{}')) as typeof fetch;
  try {
    await world.register({ searchFetch: search });
    const [, deps] = register.mock.calls[0]!;
    expect(deps.searchFetch).toBe(search);
    for (const transport of [deps.peerFetch, deps.oauthFetch, deps.pushFetch]) {
      await expect(transport!('https://made-up.invalid/a')).rejects.toThrow('made-up network refusal');
    }
    await expect(deps.openclawDistTags!()).resolves.toEqual({});
    expect(await deps.connectors!.discord!.rename!('made-up-secret', 'Kitchen')).toMatchObject({ ok: false });
    expect(await deps.connectors!.slack!.dm!(JSON.stringify({ botToken: 'made-up' }), 'U0MADEUP', 'hello')).toBe(false);
    expect(asked.map((url) => new URL(url).host)).toEqual(['made-up.invalid', 'made-up.invalid', 'made-up.invalid', 'registry.npmjs.org', 'discord.com', 'slack.com']);
  } finally {
    await world.f.close();
    world.db.close();
    vi.restoreAllMocks();
  }
});

it('keeps its own offline tool, transport or connector for a key given as undefined, and leaves one given APP_DEFAULT to the app', async () => {
  const register = vi.spyOn(routes, 'registerRoutes');
  const globalFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected global fetch'));
  const world = testWorld();
  const tools = ['openclawDistTags', 'appGit', 'buildBase', 'buildImage', 'removeImage', 'reportDoctor', 'mgmtLlmComplete', 'mgmtCliComplete', 'searchFetch', 'oauthFetch'] as const;
  try {
    await world.register({
      ...Object.fromEntries(tools.map((key) => [key, undefined])),
      pushFetch: undefined, connectors: { slack: undefined, discord: undefined }, peerFetch: APP_DEFAULT,
    });
    const [, deps] = register.mock.calls[0]!;
    for (const key of tools) expect(deps[key], key).toBe(offline);
    expect((await deps.pushFetch!('https://push.invalid')).ok).toBe(false);
    // The app's own connectors would ask Slack and Discord on the global fetch; the world's refuse first.
    expect(await deps.connectors!.slack!.dm!(JSON.stringify({ botToken: 'made-up' }), 'U0MADEUP', 'hello')).toBe(false);
    expect(await deps.connectors!.discord!.rename!('made-up-secret', 'Kitchen')).toMatchObject({ ok: false });
    expect(globalFetch).not.toHaveBeenCalled();
    // APP_DEFAULT: the key is not handed in, so the app's own default (pinnedPeerFetch) is what runs.
    expect('peerFetch' in deps).toBe(false);
    // Offered only for APP_DEFAULT_KEYS: a default that runs this machine's tools or reaches out is not.
    // @ts-expect-error appGit's default is git on this machine's HOME
    await expect(world.register({ appGit: APP_DEFAULT })).rejects.toThrow(/not offered for appGit/);
    // @ts-expect-error the app's own connectors ask Slack and Discord on the real fetch
    await expect(world.register({ connectors: APP_DEFAULT })).rejects.toThrow(/not offered for connectors/);
  } finally {
    await world.f.close();
    world.db.close();
    vi.restoreAllMocks();
  }
});

/**
 * publicApp's routeDeps are register()'s own parameter, checked by the typecheck (never run): a secret
 * store, a store or machines there would be dropped or would replace the world's without a word.
 */
function publicRouteDepsAreTyped() {
  // @ts-expect-error a secret store is publicApp's `secrets`, never a route dependency
  void publicApp({ fullRoutes: true, routeDeps: { secrets: new MemSecrets() } });
  // @ts-expect-error the store is publicApp's `store`
  void publicApp({ fullRoutes: true, routeDeps: { store: new Store(new Database(':memory:')) } });
  // @ts-expect-error the machine is publicApp's `provider`
  void publicApp({ fullRoutes: true, routeDeps: { providers: new Map() } });
}
void publicRouteDepsAreTyped;
