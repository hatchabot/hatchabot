import { beforeEach, describe, expect, it } from 'vitest';
import { until } from './helpers/until.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { ProviderError } from '../src/domain/runtimeHost.js';
import type { Agent } from '../src/domain/types.js';
import type { OperationRow } from '../src/store/store.js';
import { SETUP_PURGED } from '../src/orchestrator/coordination/dockerHold.js';
import { imageTagsOf, type ImageTags, type TagKey } from '../src/orchestrator/machines/imageTagTurns.js';
import {
  followersOf, followerSitesOf, pendingImageOf, pendingImageValue, publishTag, PublishRefused, readTagId, UnknownFollowerVersion, type FollowerScope,
} from '../src/orchestrator/machines/tagPublish.js';
import { strandedFollowers, UnknownFollowerVersion as FromRuntimeImages } from '../src/orchestrator/machines/runtimeImages.js';

/**
 * One way to publish an image tag (design S91, stream B1; HB-1990): the
 * publication in its turn, paused at its real `docker tag` while another
 * writer of the tag comes (the design's test 1, with writers made of the
 * core), reads that fail (test 8), and who is asked (test 4's followers).
 * The names come from the invented household (docs/deck/shot-data.mjs).
 */

const OLD = 'sha256:' + '1'.repeat(64);
const NEW = 'sha256:' + '2'.repeat(64);
const OTHER = 'sha256:' + '3'.repeat(64);
const LATEST = 'hatchabot-runtime:latest';
const STAGE = 'hatchabot-runtime-check:5e1f0c2a';

/** Each test's own install: its tag locks and daemon map (imageTagsOf its store). */
let tags: ImageTags;
beforeEach(() => { tags = imageTagsOf({}); });

const gate = () => { let open!: () => void; const held = new Promise<void>((r) => { open = r; }); return { held, open }; };
let rows = 0;
const row = (name: string) => `${name}-${++rows}`;

/** A machine whose Docker has the default on OLD and a stage on NEW; `daemon` is what `docker info` says. */
function machine(daemon: string) {
  const provider = new MockProvider({ daemonId: daemon });
  provider.tags = [{ tag: LATEST, imageId: OLD }, { tag: STAGE, imageId: NEW }];
  return provider;
}

const agent = (o: { id: string; name: string; hostId: string; image?: string; runtimeRef?: string; state?: Agent['state'] }): Agent =>
  ({ ownerId: 'owner', slug: o.id, state: 'RUNNING', runtimeRef: `mock://${o.id}`, ...o }) as Agent;

/** The store reads a publication makes, and its writes, in order. */
function storeOf(agents: Agent[], o: { holds?: Array<{ agentId: string; value: string }>; ops?: Record<string, Pick<OperationRow, 'kind' | 'params'> & { id?: string }>; purged?: string[] } = {}) {
  const writes: string[] = [];
  return {
    writes,
    listAllActiveAgents: () => agents,
    agentHold: (agentId: string, kind: string) => (kind === SETUP_PURGED && o.purged?.includes(agentId) ? '1' : undefined),
    agentHolds: (kind: string) => (kind === 'pending-image' ? (o.holds ?? []).map((h) => ({ ...h, at: '2026-12-23T10:00:00.000Z' })) : []),
    activeOperationFor: (id: string) => o.ops?.[id] as OperationRow | undefined,
    transact: <T>(fn: () => T): T => fn(),
  };
}

/** `docker tag` paused on its first call until `open()`: the real writer, held at its publication. */
function pauseTag(provider: MockProvider, events: string[]) {
  const g = gate();
  const tag = provider.tagImage.bind(provider);
  let calls = 0;
  provider.tagImage = async (from, to) => {
    if (++calls === 1) { events.push('A at docker tag'); await g.held; }
    await tag(from, to);
    events.push(`tagged ${to} ${from.slice(7, 9)}`);
  };
  return g;
}

describe('a writer paused at its publication holds every other writer of the tag (test 1)', () => {
  /** The other writers, as their streams will make them of this core; each waits for `pause` in its turn before it writes. */
  type Writer = (key: TagKey, provider: MockProvider, store: ReturnType<typeof storeOf>, events: string[], pause?: Promise<void>) => Promise<unknown>;
  const others: Record<string, Writer> = {
    'a replace publication read before (Promote, a default build, Install)': (key, provider, store, events, pause) =>
      tags.inTurns([key], async (held) => { await pause; return publishTag({ held, key, provider, tag: LATEST, from: OTHER, mode: 'replace', expectBefore: OLD, record: { store, write: () => { events.push('B recorded'); } } }); }),
    'a pin (PATCH, class apply)': (key, _p, store, events, pause) =>
      tags.inTurns([key], async () => { await pause; store.transact(() => events.push('B pinned Garden')); }),
    'a Delete': (key, provider, _s, events, pause) =>
      tags.inTurns([key], async () => { await pause; await provider.removeImageTag(LATEST); events.push('B removed'); }),
    'an if-absent pull': (key, provider, store, events, pause) =>
      tags.inTurns([key], async (held) => { await pause; return publishTag({ held, key, provider, tag: 'hatchabot-runtime', from: OTHER, mode: 'if-absent', record: { store, write: () => { events.push('B recorded'); } } }); }),
  };

  for (const [what, other] of Object.entries(others)) {
    it(`${what}, through the other row of the same daemon, writes nothing until the paused publication returns`, async () => {
      const provider = machine('daemon-house');
      provider.tags.push({ tag: 'hatchabot-runtime-check:other', imageId: OTHER });
      const store = storeOf([]);
      const local = row('local'), twin = row('runner-on-this-daemon');
      const [mine] = await tags.publishKeys([{ hostId: local, provider, tag: LATEST }]);
      const [theirs] = await tags.publishKeys([{ hostId: twin, provider, tag: 'hatchabot-runtime' }]);
      const events: string[] = [];
      const paused = pauseTag(provider, events);
      const a = tags.inTurns([mine!], (held) => publishTag({ held, key: mine!, provider, tag: LATEST, from: NEW, mode: 'replace', expectBefore: OLD, record: { store, write: () => { events.push('A recorded'); } } }));
      await until('A to reach its docker tag', () => events.includes('A at docker tag'));
      const b = other(theirs!, provider, store, events).then(() => 'wrote', (err: Error) => `refused: ${err.message}`);
      await until('B to wait for the turn', () => tags.turnWaiting(theirs!) === 1);
      expect(events).toEqual(['A at docker tag']);
      paused.open();
      expect(await a).toEqual({ id: NEW });
      const outcome = await b;
      expect(events.slice(0, 3)).toEqual(['A at docker tag', `tagged ${LATEST} 22`, 'A recorded']);
      // B came after A in every case; one that read the tag before A named it is refused, writing nothing.
      if (what.startsWith('a replace') || what.startsWith('an if-absent')) {
        expect(outcome).toMatch(/^refused: hatchabot-runtime(:latest)? (changed while this was made|names another image already); nothing changed\.$/);
        expect(events).toHaveLength(3);
      } else {
        expect(outcome).toBe('wrote');
        expect(events).toHaveLength(4);
      }
    });

    it(`the other way round: ${what}, paused in its turn before its write, holds the publication, which names nothing until it returns`, async () => {
      const provider = machine('daemon-house');
      provider.tags.push({ tag: 'hatchabot-runtime-check:other', imageId: OTHER });
      const store = storeOf([]);
      const local = row('local'), twin = row('runner-on-this-daemon');
      const [mine] = await tags.publishKeys([{ hostId: local, provider, tag: LATEST }]);
      const [theirs] = await tags.publishKeys([{ hostId: twin, provider, tag: 'hatchabot-runtime' }]);
      const events: string[] = [];
      const g = gate();
      const b = other(theirs!, provider, store, events, g.held).then(() => events.push('B returned'), () => events.push('B returned'));
      await until('B to hold its turn', () => tags.turnBusy(theirs!));
      const a = tags.inTurns([mine!], (held) => publishTag({ held, key: mine!, provider, tag: LATEST, from: NEW, mode: 'replace', expectBefore: OLD, record: { store, write: () => { events.push('A recorded'); } } }))
        .then(() => events.push('A returned'), () => events.push('A refused'));
      await until('A to wait for the turn', () => tags.turnWaiting(mine!) === 1);
      expect(provider.tagged).toEqual([]);
      expect(events).toEqual([]);
      g.open();
      await Promise.all([a, b]);
      // A asked Docker nothing of the tag before B's turn ended, and wrote only after it.
      const bDone = events.indexOf('B returned');
      expect(bDone).toBeGreaterThanOrEqual(0);
      expect(events.slice(bDone + 1).every((e) => e.startsWith('A '))).toBe(true);
      expect(provider.tagged.every(([from]) => from !== NEW) || events.indexOf('A recorded') > bDone).toBe(true);
    });
  }

  it('the publication names the tag by its full id, checks it reads back, and records in the same turn', async () => {
    const provider = machine('daemon-house');
    const store = storeOf([]);
    const [key] = await tags.publishKeys([{ hostId: row('local'), provider, tag: 'hatchabot-runtime' }]);
    const recorded: string[] = [];
    expect(await tags.inTurns([key!], (held) => publishTag({ held, key: key!, provider, tag: 'hatchabot-runtime', from: NEW, mode: 'replace', expectBefore: OLD, record: { store, write: () => { recorded.push('the record'); } } }))).toEqual({ id: NEW });
    expect(provider.tagged).toEqual([[NEW, LATEST]]);
    expect(recorded).toEqual(['the record']);
    expect(await readTagId(provider, LATEST)).toEqual({ id: NEW });
  });

  it('runs the writer\'s live check after the compare and before `docker tag`; a live check that throws refuses in its own words, and nothing is tagged or recorded', async () => {
    const provider = machine('daemon-house');
    const store = storeOf([]);
    const [key] = await tags.publishKeys([{ hostId: row('local'), provider, tag: LATEST }]);
    const events: string[] = [];
    const tag = provider.tagImage.bind(provider);
    provider.tagImage = async (from, to) => { events.push('docker tag'); await tag(from, to); };
    const publish = (o: { expectBefore: string; live: () => void }) => tags.inTurns([key!], (held) => publishTag({
      held, key: key!, provider, tag: LATEST, from: NEW, mode: 'replace', expectBefore: o.expectBefore, live: o.live,
      record: { store, write: () => { events.push('recorded'); } },
    }));
    class GardenGone extends Error {}
    await expect(publish({ expectBefore: OLD, live: () => { events.push('live check'); throw new GardenGone('Garden was deleted meanwhile; nothing changed.'); } }))
      .rejects.toThrow(GardenGone);
    expect(events).toEqual(['live check']);
    expect(provider.tagged).toEqual([]);
    // A tag that moved is refused before the live check is asked.
    await expect(publish({ expectBefore: OTHER, live: () => { events.push('live check, after a move'); } })).rejects.toMatchObject({ why: 'moved' });
    expect(events).toEqual(['live check']);
    expect(await publish({ expectBefore: OLD, live: () => { events.push('live check passes'); } })).toEqual({ id: NEW });
    expect(events).toEqual(['live check', 'live check passes', 'docker tag', 'recorded']);
  });

  it('a store transaction that fails after the tag reads back is `not-recorded`, saying the tag names the image now', async () => {
    const provider = machine('daemon-house');
    const store = storeOf([]);
    const [key] = await tags.publishKeys([{ hostId: row('local'), provider, tag: LATEST }]);
    const failed = new Error('SQLITE_BUSY: database is locked');
    const err = await tags.inTurns([key!], (held) => publishTag({
      held, key: key!, provider, tag: LATEST, from: NEW, mode: 'replace', expectBefore: OLD, record: { store, write: () => { throw failed; } },
    })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublishRefused);
    expect(err).toMatchObject({ why: 'not-recorded', message: 'hatchabot-runtime:latest names the image made now, but Hatchabot could not record it; look at Runtime images before using it.', cause: failed });
    expect(provider.tagged).toEqual([[NEW, LATEST]]);
  });

  it('is refused outside the turn of its own key, naming nothing', async () => {
    const provider = machine('daemon-house');
    const [key] = await tags.publishKeys([{ hostId: row('local'), provider, tag: LATEST }]);
    const [other] = await tags.publishKeys([{ hostId: row('local'), provider, tag: 'hatchabot-runtime:2026.9.8' }]);
    let kept: Parameters<typeof publishTag>[0]['held'] | undefined;
    await tags.inTurns([other!], async (held) => {
      await expect(publishTag({ held, key: key!, provider, tag: LATEST, from: NEW, mode: 'replace', expectBefore: OLD })).rejects.toMatchObject({ why: 'not-held' });
      kept = held;
    });
    await expect(publishTag({ held: kept!, key: other!, provider, tag: 'hatchabot-runtime:2026.9.8', from: NEW, mode: 'if-absent' })).rejects.toMatchObject({ why: 'not-held' });
    await tags.inTurns([key!], (held) => expect(publishTag({ held, key: key!, provider, tag: 'hatchabot-runtime:2026.9.8', from: NEW, mode: 'if-absent' })).rejects.toMatchObject({ why: 'not-held' }));
    expect(provider.tagged).toEqual([]);
  });

  it('if-absent publishes only over Docker\'s own "No such image", and over the same image is done already', async () => {
    const provider = machine('daemon-house');
    const store = storeOf([]);
    const [key] = await tags.publishKeys([{ hostId: row('local'), provider, tag: 'hatchabot-runtime:2026.9.8' }]);
    const publish = (from: string) => tags.inTurns([key!], (held) => publishTag({ held, key: key!, provider, tag: 'hatchabot-runtime:2026.9.8', from, mode: 'if-absent', record: { store, write: () => { store.writes.push(from); } } }));
    expect(await publish(NEW)).toEqual({ id: NEW });
    expect(await publish(NEW)).toEqual({ id: NEW });
    await expect(publish(OLD)).rejects.toMatchObject({ why: 'present', message: 'hatchabot-runtime:2026.9.8 names another image already; nothing changed.' });
    expect(provider.tagged).toEqual([[NEW, 'hatchabot-runtime:2026.9.8']]);
    expect(store.writes).toEqual([NEW, NEW]);
  });
});

describe('a read that fails publishes nothing (test 8)', () => {
  /** A machine whose `docker image inspect` of the tag fails, not with "No such image". */
  function unreadable() {
    const provider = machine('daemon-house');
    const inspect = provider.inspectImage.bind(provider);
    provider.inspectImage = async (ref) => {
      if (ref === LATEST || ref === 'hatchabot-runtime:2026.9.8') throw new ProviderError('image inspect failed: Cannot connect to the Docker daemon at unix:///var/run/docker.sock', 'Docker could not say what it is: Cannot connect to the Docker daemon');
      return inspect(ref);
    };
    return provider;
  }

  for (const mode of ['replace', 'if-absent'] as const) {
    it(`in ${mode}: a destination inspect that fails is no absence, and nothing is tagged or recorded`, async () => {
      const provider = unreadable();
      const store = storeOf([]);
      const tag = mode === 'replace' ? LATEST : 'hatchabot-runtime:2026.9.8';
      const [key] = await tags.publishKeys([{ hostId: row('local'), provider, tag }]);
      const ask = mode === 'replace' ? { mode, expectBefore: null } as const : { mode } as const;
      const err = await tags.inTurns([key!], (held) => publishTag({ held, key: key!, provider, tag, from: NEW, ...ask, record: { store, write: () => { store.writes.push('recorded'); } } })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PublishRefused);
      expect(err).toMatchObject({ why: 'unread', message: `Docker on that machine did not say what ${tag} names now; nothing changed.` });
      expect(provider.tagged).toEqual([]);
      expect(store.writes).toEqual([]);
    });
  }

  it('a machine with no image builds cannot be read; Docker\'s own "No such image" is an absence', async () => {
    const provider = machine('daemon-house');
    await expect(readTagId({ images: undefined }, LATEST)).rejects.toThrow(/did not say what hatchabot-runtime:latest names now/);
    expect(await readTagId(provider, 'hatchabot-runtime:2026.9.8')).toEqual({ absent: true });
    expect(await readTagId({ images: { inspectImage: async () => { throw new ProviderError('image inspect failed: Error response from daemon: No such image: x:1', 'gone'); } } as never }, 'x:1')).toEqual({ absent: true });
  });

  it('a `docker tag` that fails, and a tag that does not read back as the image, record nothing', async () => {
    const provider = machine('daemon-house');
    const store = storeOf([]);
    const [key] = await tags.publishKeys([{ hostId: row('local'), provider, tag: LATEST }]);
    const publish = () => tags.inTurns([key!], (held) => publishTag({ held, key: key!, provider, tag: LATEST, from: NEW, mode: 'replace', expectBefore: OLD, record: { store, write: () => { store.writes.push('recorded'); } } }));
    provider.tagImage = async () => { throw new ProviderError('tag failed', "Couldn't tag it."); };
    await expect(publish()).rejects.toMatchObject({ why: 'not-tagged' });
    provider.tagImage = async () => undefined;
    await expect(publish()).rejects.toMatchObject({ why: 'not-confirmed' });
    expect(store.writes).toEqual([]);
  });

  it('S89\'s unread and no-container followers, asked through followersOf, refuse in S89\'s words, and nothing is tagged', async () => {
    for (const why of ['unread', 'no-container'] as const) {
      const provider = machine('daemon-house');
      const local = row('local');
      const kitchen = agent({ id: 'kitchen', name: 'Kitchen', hostId: local });
      if (why === 'unread') provider.statusUnavailable = true;
      else provider.stateStore.set(kitchen.runtimeRef!, Buffer.alloc(1));
      const store = storeOf([kitchen]);
      const [key] = await tags.publishKeys([{ hostId: local, provider, tag: LATEST }]);
      const err = await tags.inTurns([key!], (held) => publishTag({
        held, key: key!, provider, tag: LATEST, from: NEW, mode: 'replace', expectBefore: OLD,
        followers: { store, daemons: new Map([[local, 'daemon-house']]), defaultBase: LATEST, version: '2026.7.1-2' },
        record: { store, write: () => { store.writes.push('recorded'); } },
      })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnknownFollowerVersion);
      expect(err).toBeInstanceOf(FromRuntimeImages);
      expect((err as Error).message).toBe(why === 'unread' ? 'Cannot verify the OpenClaw version of Kitchen.'
        : 'Cannot verify the OpenClaw version of Kitchen: it has no container, and its data is still there. Retry it so that its container is made again (restore it first if it is archived), or delete it, then promote again.');
      expect(provider.tagged).toEqual([]);
      expect(store.writes).toEqual([]);
      // strandedFollowers, which Promote, Install and the default build ask, says the same.
      await expect(strandedFollowers(store, local, provider, '2026.7.1-2', { tag: LATEST, defaultBase: LATEST, requireKnown: true })).rejects.toThrow((err as Error).message);
    }
  });
});

describe('who a publication asks (test 4)', () => {
  /** A scope over this household: Kitchen and Garden on the rows given, the default `hatchabot-runtime`. */
  function scope(provider: MockProvider, agents: Agent[], daemons: Array<[string, string | undefined]>, version: string, extra: Parameters<typeof storeOf>[1] = {}): FollowerScope {
    return { store: storeOf(agents, extra), provider, key: { daemon: 'daemon-house', tag: LATEST }, daemons: new Map(daemons), defaultBase: 'hatchabot-runtime', version };
  }

  it('a follower on row B is counted by a publication through row A of the same daemon; one on another daemon is not', async () => {
    const provider = machine('daemon-house');
    const a = row('local'), b = row('runner-on-this-daemon'), elsewhere = row('shed');
    const garden = agent({ id: 'garden', name: 'Garden', hostId: b, image: 'hatchabot-runtime' });
    const kitchen = agent({ id: 'kitchen', name: 'Kitchen', hostId: elsewhere });
    provider.infoOverride.set(garden.runtimeRef!, { openclawVersion: '2026.9.8' });
    provider.infoOverride.set(kitchen.runtimeRef!, { openclawVersion: '2026.9.8' });
    const s = scope(provider, [garden, kitchen], [[a, 'daemon-house'], [b, 'daemon-house'], [elsewhere, 'daemon-shed']], '2026.7.1-2');
    expect(await followersOf(s)).toEqual(['Garden']);
    // Counted on its own row, for words that name its machine (HB-2032).
    expect(await followerSitesOf(s)).toEqual([{ name: 'Garden', hostId: b }]);
    // S89's rule unchanged: upward is the normal path, and strands no one.
    expect(await followersOf({ ...s, version: '2026.9.8' })).toEqual([]);
    // Today's rule asked only the publishing row.
    expect(await strandedFollowers(s.store, a, provider, '2026.7.1-2', { tag: LATEST, defaultBase: 'hatchabot-runtime', requireKnown: true })).toEqual([]);
  });

  it('a row whose daemon never answered, with agents on the name, refuses an image below 2026.8, and none at 2026.8 or newer', async () => {
    const provider = machine('daemon-house');
    const a = row('local'), silent = row('shed-never-answered');
    const garden = agent({ id: 'garden', name: 'Garden', hostId: silent });
    const s = scope(provider, [garden], [[a, 'daemon-house'], [silent, undefined]], '2026.7.1-2');
    await expect(followersOf(s)).rejects.toThrow('Cannot verify the OpenClaw version of Garden.');
    expect(await followersOf({ ...s, version: '2026.8.0' })).toEqual([]);
    // S89's store-only exemptions spare it there too: being deleted, or its first setup's purge marked.
    expect(await followersOf(scope(provider, [{ ...garden, state: 'DELETING' }], [[a, 'daemon-house'], [silent, undefined]], '2026.7.1-2'))).toEqual([]);
    expect(await followersOf(scope(provider, [garden], [[a, 'daemon-house'], [silent, undefined]], '2026.7.1-2', { purged: ['garden'] }))).toEqual([]);
    // Its agents on another name are not asked.
    expect(await followersOf(scope(provider, [{ ...garden, image: 'hatchabot-runtime:2026.9.8' }], [[a, 'daemon-house'], [silent, undefined]], '2026.7.1-2'))).toEqual([]);
  });

  it('an agent an import or a move is bringing counts while the operation that wrote it has not ended, judged by its data; once it has ended, under a later one, or with a value that does not read, it does nothing', async () => {
    const provider = machine('daemon-house');
    const a = row('local');
    const porch = agent({ id: 'porch', name: 'Porch', hostId: a, runtimeRef: undefined });
    const hold = { agentId: 'porch', value: pendingImageValue({ opId: 'op-import-1', tag: 'hatchabot-runtime', hostId: a, imageId: OLD, dataVersion: '2026.9.8' }) };
    const importing = { porch: { id: 'op-import-1', kind: 'import', params: {} } };
    expect(await followersOf(scope(provider, [porch], [[a, 'daemon-house']], '2026.7.1-2', { holds: [hold], ops: importing }))).toEqual(['Porch']);
    // A move's hold counts the same way, while that move runs.
    const moveHold = { agentId: 'porch', value: pendingImageValue({ opId: 'op-move-1', tag: LATEST, hostId: a, dataVersion: '2026.9.8' }) };
    expect(await followersOf(scope(provider, [porch], [[a, 'daemon-house']], '2026.7.1-2', { holds: [moveHold], ops: { porch: { id: 'op-move-1', kind: 'move-host', params: {} } } }))).toEqual(['Porch']);
    expect(await followersOf(scope(provider, [porch], [[a, 'daemon-house']], '2026.7.1-2', { holds: [hold], ops: { porch: { id: 'op-import-1', kind: 'rebuild', params: {} } } }))).toEqual([]);
    expect(await followersOf(scope(provider, [porch], [[a, 'daemon-house']], '2026.7.1-2', { holds: [hold] }))).toEqual([]);
    // A hold whose clear was missed counts under none of the agent's later imports or moves.
    expect(await followersOf(scope(provider, [porch], [[a, 'daemon-house']], '2026.7.1-2', { holds: [hold], ops: { porch: { id: 'op-move-2', kind: 'move-host', params: {} } } }))).toEqual([]);
    expect(await followersOf(scope(provider, [porch], [[a, 'daemon-house']], '2026.7.1-2', { holds: [hold], ops: { porch: { id: 'op-import-2', kind: 'import', params: {} } } }))).toEqual([]);
    expect(await followersOf(scope(provider, [porch], [[a, 'daemon-house']], '2026.7.1-2', { holds: [{ agentId: 'porch', value: '{not json' }], ops: importing }))).toEqual([]);
    expect(await followersOf(scope(provider, [porch], [[a, 'daemon-house']], '2026.7.1-2', { holds: [{ agentId: 'porch', value: JSON.stringify({ tag: LATEST, hostId: a, dataVersion: '2026.9.8' }) }], ops: importing }))).toEqual([]);
    // Data of a version that does not read is not taken as safe under an older image.
    const unread = { agentId: 'porch', value: pendingImageValue({ opId: 'op-import-1', tag: LATEST, hostId: a }) };
    await expect(followersOf(scope(provider, [porch], [[a, 'daemon-house']], '2026.7.1-2', { holds: [unread], ops: importing }))).rejects.toThrow('Cannot verify the OpenClaw version of Porch.');
    expect(pendingImageOf(hold.value)).toEqual({ opId: 'op-import-1', tag: 'hatchabot-runtime', hostId: a, imageId: OLD, dataVersion: '2026.9.8' });
    expect(pendingImageOf('{"opId":"op-1","tag":"","hostId":"x"}')).toBeUndefined();
  });

  it('a hold onto a row whose daemon is not known (a move\'s target) is judged by the data it carries: older data strands nothing, newer in the stranding words', async () => {
    const provider = machine('daemon-house');
    const a = row('local'), target = row('shed-target');
    const garden = agent({ id: 'garden', name: 'Garden', hostId: a, runtimeRef: undefined, image: 'hatchabot-runtime:2026.9.8' });
    const moving = { garden: { id: 'op-move-3', kind: 'move-host', params: { from: a, to: target } } };
    const holdOf = (dataVersion?: string) => ({ agentId: 'garden', value: pendingImageValue({ opId: 'op-move-3', tag: LATEST, hostId: target, ...(dataVersion ? { dataVersion } : {}) }) });
    // The target is not in the map: the caller asked only the rows agents are on.
    const daemons: Array<[string, string]> = [[a, 'daemon-house']];
    expect(await followersOf(scope(provider, [garden], daemons, '2026.7.0', { holds: [holdOf('2026.7.1-2')], ops: moving }))).toEqual([]);
    expect(await followersOf(scope(provider, [garden], daemons, '2026.7.0', { holds: [holdOf('2026.9.8')], ops: moving }))).toEqual(['Garden']);
    expect(await followerSitesOf(scope(provider, [garden], daemons, '2026.7.0', { holds: [holdOf('2026.9.8')], ops: moving }))).toEqual([{ name: 'Garden', hostId: target }]);
    await expect(followersOf(scope(provider, [garden], daemons, '2026.7.0', { holds: [holdOf()], ops: moving }))).rejects.toThrow('Cannot verify the OpenClaw version of Garden.');
    // On another daemon's row it is not asked.
    expect(await followersOf(scope(provider, [garden], [...daemons, [target, 'daemon-shed']], '2026.7.0', { holds: [holdOf()], ops: moving }))).toEqual([]);
  });

  it('a moving agent is asked on the row it is leaving while its move has not ended: the pin it dropped, its stopped container there', async () => {
    const provider = machine('daemon-house');
    const source = row('local'), target = row('shed');
    // After the flip: its row names the target, unpinned; its container on the source ran the dropped pin.
    const garden = agent({ id: 'garden', name: 'Garden', hostId: target, runtimeRef: 'mock://garden-new' });
    provider.infoOverride.set('mock://garden', { openclawVersion: '2026.9.8' });
    const moving = { garden: { kind: 'move-host', params: { from: source, to: target, oldRef: 'mock://garden', droppedImage: LATEST } } };
    const daemons: Array<[string, string]> = [[source, 'daemon-house'], [target, 'daemon-shed']];
    expect(await followersOf({ ...scope(provider, [garden], daemons, '2026.7.1-2', { ops: moving }), defaultBase: 'hatchabot-runtime:2026.9.8' })).toEqual(['Garden']);
    // Counted on the row it is leaving, not the one it is moving to.
    expect(await followerSitesOf({ ...scope(provider, [garden], daemons, '2026.7.1-2', { ops: moving }), defaultBase: 'hatchabot-runtime:2026.9.8' })).toEqual([{ name: 'Garden', hostId: source }]);
    // Ended, it is asked where it is now only.
    expect(await followersOf({ ...scope(provider, [garden], daemons, '2026.7.1-2'), defaultBase: 'hatchabot-runtime:2026.9.8' })).toEqual([]);
  });

  it('a pin of a store-only key (a row that never answered) is no key a publication on a daemon takes', async () => {
    const shed = row('shed');
    const silent = { daemonId: async (): Promise<string> => { throw new Error('no answer'); } };
    const [pin] = await tags.pinKeys([{ hostId: shed, provider: silent, tag: LATEST, imageAnswered: false }]);
    expect(pin!.daemon).toBe(`row:${shed}`);
    await expect(tags.publishKeys([{ hostId: shed, provider: silent, tag: LATEST }])).rejects.toThrow(/Could not reach that machine's Docker/);
  });
});
