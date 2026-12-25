import { beforeEach, describe, expect, it, vi } from 'vitest';
import { until } from './helpers/until.js';
import { checkLocks } from './helpers/checkLocks.js';
import { withTag } from '../src/orchestrator/machines/runtimeImages.js';
import {
  canonicalTag, DaemonUnreachable, ImageBusy, imageTagsOf, ImageTurnsStopped, ImageTurnTooLate, keyOf, PinTryAgain, sortedKeys,
  type ImageTags, type TagKey,
} from '../src/orchestrator/machines/imageTagTurns.js';

// The lock-order check of the tests watches the claims and the turns (test/helpers/checkLocks.ts).
vi.mock('../src/util/queues.js', async (importOriginal) => {
  const queues = await importOriginal<typeof import('../src/util/queues.js')>();
  const { checkedKeyedLock } = await import('./helpers/checkLocks.js');
  return { ...queues, keyedLock: checkedKeyedLock(queues.keyedLock) };
});

/**
 * The turns of an image tag (design S91, stream B1; HB-1990): keys per
 * daemon and canonical tag (the design's test 4), waits that a signal or
 * the service's stop ends (test 7), and the lock order (test 12).
 */

const gate = () => { let open!: () => void; const held = new Promise<void>((r) => { open = r; }); return { held, open }; };
/** A row's Docker that answers which daemon it is. */
const answers = (id: string) => ({ daemonId: async () => id });
/** A row's Docker that does not answer `docker info`. */
const silent = { daemonId: async (): Promise<string> => { throw new Error('Cannot connect to the Docker daemon'); } };
let rows = 0;
/** A host row id no other test has used. */
const row = (name: string) => `${name}-${++rows}`;
const key = (daemon: string, tag: string, hostId = 'host'): TagKey => ({ daemon, tag, hostId });
const claimAsk = (what: string, rebuild = false) => ({ what, until: Date.now() + 90 * 60_000, rebuild });

/** Each test's own install: its tag locks and daemon map (imageTagsOf its store). */
let tags: ImageTags;
beforeEach(() => { tags = imageTagsOf({}); });

describe('one key per daemon and tag (test 4)', () => {
  it('reads every spelling of a name as one tag, a registry port as no tag, and a digest as no key', () => {
    for (const ref of ['hatchabot-runtime', 'hatchabot-runtime:latest', 'docker.io/hatchabot-runtime', 'docker.io/library/hatchabot-runtime:latest', 'library/hatchabot-runtime', 'index.docker.io/library/hatchabot-runtime']) {
      expect(canonicalTag(ref), ref).toBe('hatchabot-runtime:latest');
    }
    expect(canonicalTag('registry.home.arpa:5000/hatchabot-runtime')).toBe('registry.home.arpa:5000/hatchabot-runtime:latest');
    expect(canonicalTag('registry.home.arpa:5000/library/hatchabot-runtime:2026.9.8')).toBe('registry.home.arpa:5000/library/hatchabot-runtime:2026.9.8');
    expect(canonicalTag('docker.io/household/runtime:2026.9.8')).toBe('household/runtime:2026.9.8');
    expect(canonicalTag('hatchabot-runtime@sha256:' + 'a'.repeat(64))).toBeUndefined();
    expect(canonicalTag('hatchabot-runtime:2026.9.8@sha256:' + 'b'.repeat(64))).toBeUndefined();
    expect(canonicalTag('  ')).toBeUndefined();
    // Where no hub prefix is written, it is withTag's reading, as the rest of the images code reads a name.
    for (const ref of ['hatchabot-runtime', 'hatchabot-runtime:2026.9.8-lite', 'reg.home.arpa:5000/runtime', 'reg.home.arpa:5000/runtime:2026.9.8', 'household/runtime']) {
      expect(canonicalTag(ref), ref).toBe(withTag(ref));
    }
  });

  it('`name` and `name:latest` share a turn: a writer of one waits for a writer of the other', async () => {
    const local = row('local');
    const provider = answers('daemon-one');
    const [short] = await tags.publishKeys([{ hostId: local, provider, tag: 'hatchabot-runtime' }]);
    const [long] = await tags.publishKeys([{ hostId: local, provider, tag: 'hatchabot-runtime:latest' }]);
    expect(keyOf(short!)).toBe(keyOf(long!));
    const g = gate();
    const ran: string[] = [];
    const first = tags.inTurns([short!], async () => { ran.push('first starts'); await g.held; ran.push('first ends'); });
    await until('the first to hold its turn', () => tags.turnBusy(long!));
    const second = tags.inTurns([long!], async () => { ran.push('second'); });
    await until('the second to wait for it', () => tags.turnWaiting(long!) === 1);
    expect(ran).toEqual(['first starts']);
    g.open();
    await Promise.all([first, second]);
    expect(ran).toEqual(['first starts', 'first ends', 'second']);
  });

  it('a runner row on this machine\'s daemon, and a runner added at two addresses, give one key: the operation takes it once and never waits for itself', async () => {
    const local = row('local'), twin = row('runner-on-this-daemon'), first = row('shed-by-name'), second = row('shed-by-address');
    const here = await tags.publishKeys([
      { hostId: local, provider: answers('daemon-here'), tag: 'hatchabot-runtime:2026.9.8' },
      { hostId: twin, provider: answers('daemon-here'), tag: 'hatchabot-runtime:2026.9.8' },
    ]);
    expect(here).toEqual([key('daemon-here', 'hatchabot-runtime:2026.9.8', local)]);
    // A class edit's members on two rows of one runner.
    const members = await tags.pinKeys([
      { hostId: first, provider: answers('daemon-shed'), tag: 'hatchabot-runtime-plus-git', imageAnswered: true },
      { hostId: second, provider: answers('daemon-shed'), tag: 'hatchabot-runtime-plus-git:latest', imageAnswered: true },
    ]);
    expect(members).toHaveLength(1);
    // Taken once: no wait for itself, no second take in the lock-order check.
    let ran = 0;
    const paths = await checkLocks(() => tags.inTurns([...here, ...here, ...members], async () => { ran++; }, { waitMs: 60_000 }));
    expect(ran).toBe(1);
    expect(paths).toEqual(['imageTurns', 'imageTurns > imageTurns']);
    expect(tags.turnWaiting(here[0]!)).toBe(0);
  });

  it('sorts keys by daemon, then tag, once each, keeping the first row named', () => {
    const keys = sortedKeys([key('b', 'x:1', 'r1'), key('a', 'y:1', 'r2'), key('a', 'x:1', 'r3'), key('b', 'x:1', 'r4')]);
    expect(keys).toEqual([key('a', 'x:1', 'r3'), key('a', 'y:1', 'r2'), key('b', 'x:1', 'r1')]);
  });

  it('a pin on a row whose `docker info` fails while its image read answered is refused ("try again"); with no image read, it is a store-only key; a row that answered before keeps its last answer', async () => {
    const shed = row('shed');
    await expect(tags.pinKeys([{ hostId: shed, provider: silent, tag: 'hatchabot-runtime:2026.9.8', imageAnswered: true }])).rejects.toBeInstanceOf(PinTryAgain);
    await expect(tags.pinKeys([{ hostId: shed, provider: silent, tag: 'hatchabot-runtime:2026.9.8', imageAnswered: true }])).rejects.toThrow(/would not say which daemon it is; nothing changed\. Try again/);
    expect(await tags.pinKeys([{ hostId: shed, provider: silent, tag: 'hatchabot-runtime:2026.9.8', imageAnswered: false }]))
      .toEqual([key(`row:${shed}`, 'hatchabot-runtime:2026.9.8', shed)]);
    // A publisher through a row that never answered is refused: its turn cannot be named.
    await expect(tags.publishKeys([{ hostId: shed, provider: silent, tag: 'hatchabot-runtime:latest' }])).rejects.toBeInstanceOf(DaemonUnreachable);
    // Once it has answered, its answer is kept for the times it does not.
    expect(await tags.daemonOf(shed, answers('daemon-shed'))).toEqual({ id: 'daemon-shed', now: true });
    expect(await tags.daemonOf(shed, silent)).toEqual({ id: 'daemon-shed', now: false });
    expect(await tags.pinKeys([{ hostId: shed, provider: silent, tag: 'hatchabot-runtime:2026.9.8', imageAnswered: true }])).toEqual([key('daemon-shed', 'hatchabot-runtime:2026.9.8', shed)]);
    expect(await tags.publishKeys([{ hostId: shed, provider: silent, tag: 'hatchabot-runtime:latest' }])).toEqual([key('daemon-shed', 'hatchabot-runtime:latest', shed)]);
    // A digest names one image for good: no key, no turn.
    expect(await tags.pinKeys([{ hostId: shed, provider: silent, tag: 'hatchabot-runtime@sha256:' + 'c'.repeat(64), imageAnswered: true }])).toEqual([]);
  });

  it('asks a row that does not answer at all only for its bound, and a row whose provider cannot be made counts as never answered', async () => {
    const hung = row('hung');
    expect(await tags.daemonOf(hung, { daemonId: () => new Promise<string>(() => {}) }, 5)).toBeUndefined();
    const gone = row('gone'), local = row('local');
    const map = await tags.resolveDaemons([local, gone, local], (id) => { if (id === gone) throw new Error('No such host'); return answers('daemon-here'); });
    expect([...map]).toEqual([[local, 'daemon-here'], [gone, undefined]]);
  });
});

describe('waits that end (test 7)', () => {
  const T = key('daemon-wait', 'hatchabot-runtime:2026.9.8');

  it('a stopped job\'s waiter leaves at once, holding nothing, and the holder goes on', async () => {
    const g = gate();
    const holder = tags.inTurns([T], async () => { await g.held; return 'holder'; });
    await until('the holder to hold the turn', () => tags.turnBusy(T));
    const job = new AbortController();
    let ran = false;
    const waiter = tags.inTurns([T], async () => { ran = true; }, { signal: job.signal });
    await until('the job to wait', () => tags.turnWaiting(T) === 1);
    job.abort(new Error('The import was cancelled.'));
    await expect(waiter).rejects.toThrow('The import was cancelled.');
    expect(tags.turnWaiting(T)).toBe(0);
    g.open();
    expect(await holder).toBe('holder');
    expect(ran).toBe(false);
  });

  it('a bounded wait ends in the caller\'s words, within its bound (a default build\'s `latest`: "kept as T")', async () => {
    const g = gate();
    const holder = tags.inTurns([T], () => g.held);
    await until('the holder to hold the turn', () => tags.turnBusy(T));
    const kept = () => new Error('Built, but not made the default: hatchabot-runtime:latest was busy. It is kept as hatchabot-runtime:2026.9.8.');
    await expect(tags.inTurns([T], async () => 'never', { waitMs: 20, refused: kept })).rejects.toThrow(/It is kept as hatchabot-runtime:2026\.9\.8/);
    // In no words of its own, the turn's.
    await expect(tags.inTurns([T], async () => 'never', { waitMs: 1 })).rejects.toBeInstanceOf(ImageTurnTooLate);
    expect(tags.turnWaiting(T)).toBe(0);
    g.open();
    await holder;
  });

  it('the service\'s stop refuses every waiter, a turn\'s and a move\'s claim waiter, bounded or not, and a later take on a free key; its start lets them in again', async () => {
    const C = key('daemon-wait', 'hatchabot-runtime-plus-git:latest');
    const g = gate();
    const holder = tags.inTurns([T], () => g.held);
    const building = tags.claimImage(C, claimAsk('a recipe build'), () => g.held);
    await until('both to be held', () => tags.turnBusy(T) && tags.claimOn(C) !== undefined);
    const ran: string[] = [];
    const unbounded = tags.inTurns([T], async () => { ran.push('turn'); }, { waitMs: Number.POSITIVE_INFINITY });
    const bounded = tags.inTurns([T], async () => { ran.push('bounded turn'); });
    const move = new AbortController();
    const claimWaiter = tags.claimImageWhenFree(C, claimAsk('a move\'s recipe build'), async () => { ran.push('claim'); }, { signal: move.signal });
    await until('all three to wait', () => tags.turnWaiting(T) === 2 && tags.claimWaiting(C) === 1);
    tags.close();
    for (const p of [unbounded, bounded, claimWaiter]) await expect(p).rejects.toBeInstanceOf(ImageTurnsStopped);
    const free = key('daemon-wait', 'hatchabot-runtime:2026.9.6');
    await expect(tags.inTurns([free], async () => { ran.push('later'); })).rejects.toThrow('Hatchabot is stopping; nothing changed.');
    await expect(tags.claimImage(free, claimAsk('a later build'), async () => { ran.push('later claim'); })).rejects.toBeInstanceOf(ImageTurnsStopped);
    await expect(tags.inTurnsTryOnce([free], async () => { ran.push('later try'); })).rejects.toBeInstanceOf(ImageTurnsStopped);
    // Taken already, they run to their end.
    g.open();
    await Promise.all([holder, building]);
    expect(ran).toEqual([]);
    tags.open();
    expect(await tags.inTurns([free], async () => 'open again')).toBe('open again');
  });

  it('a class edit waiting on a busy runner turn holds no turn: a pin of this machine\'s tag finishes meanwhile, and the edit runs once the runner\'s is free', async () => {
    // This machine's key sorts first, so the edit takes it before it finds the runner's held.
    const here = key('daemon-a-here', 'hatchabot-runtime-plus-git:latest');
    const runner = key('daemon-b-shed', 'hatchabot-runtime-plus-git:latest');
    const g = gate();
    const runnerWriter = tags.inTurns([runner], () => g.held);
    await until('the runner\'s turn to be held', () => tags.turnBusy(runner));
    const ran: string[] = [];
    const running = gate(), done = gate();
    const edit = tags.inTurnsTryOnce([runner, here], async (held) => {
      // The real turns, not only what HeldTurns says.
      ran.push(`edit holds both: ${tags.turnBusy(here) && tags.turnBusy(runner) && held.covers(here) && held.covers(runner)}`);
      running.open();
      await done.held;
    });
    await until('the edit to wait for the runner\'s turn alone', () => tags.turnWaiting(runner) === 1);
    expect(tags.turnBusy(here)).toBe(false);
    await tags.inTurns([here], async () => { ran.push('pin here'); }, { waitMs: 0 });
    expect(ran).toEqual(['pin here']);
    g.open();
    await running.held;
    // While the edit runs, it holds both turns: a pin of either waits for it, and a zero-wait one is refused.
    const later = tags.inTurns([here], async () => { ran.push('pin here again'); });
    await until('the pin to wait for the edit', () => tags.turnWaiting(here) === 1);
    await expect(tags.inTurns([runner], async () => { ran.push('never'); }, { waitMs: 0 })).rejects.toBeInstanceOf(ImageTurnTooLate);
    expect(ran).toEqual(['pin here', 'edit holds both: true']);
    done.open();
    await Promise.all([runnerWriter, edit, later]);
    expect(ran).toEqual(['pin here', 'edit holds both: true', 'pin here again']);
  });

  it('inTurns runs its work holding every turn it names: a writer of any of them waits for it', async () => {
    const A = key('daemon-e', 'a:1'), B = key('daemon-e', 'b:1');
    const running = gate(), done = gate();
    const both = tags.inTurns([B, A], async () => { running.open(); await done.held; return `both held: ${tags.turnBusy(A) && tags.turnBusy(B)}`; });
    await running.held;
    await expect(tags.inTurns([A], async () => 'never', { waitMs: 0 })).rejects.toBeInstanceOf(ImageTurnTooLate);
    await expect(tags.inTurns([B], async () => 'never', { waitMs: 0 })).rejects.toBeInstanceOf(ImageTurnTooLate);
    done.open();
    expect(await both).toBe('both held: true');
  });

  it('a class edit\'s tries end at their deadline in the caller\'s words, and with its signal', async () => {
    const busy = key('daemon-c', 'hatchabot-runtime:2026.9.8');
    const g = gate();
    const holder = tags.inTurns([busy], () => g.held);
    await until('the turn to be held', () => tags.turnBusy(busy));
    await expect(tags.inTurnsTryOnce([busy], async () => 'never', { waitMs: 10, refused: () => new Error('A member\'s machine is busy; try again.') })).rejects.toThrow('A member\'s machine is busy; try again.');
    const job = new AbortController();
    const waiting = tags.inTurnsTryOnce([busy], async () => 'never', { signal: job.signal });
    await until('it to wait', () => tags.turnWaiting(busy) === 1);
    job.abort(new Error('stopped'));
    await expect(waiting).rejects.toThrow('stopped');
    g.open();
    await holder;
  });

  it('HeldTurns says which turns its work holds, and only while it runs', async () => {
    const A = key('daemon-d', 'a:1'), B = key('daemon-d', 'b:1');
    let kept: { covers(k: TagKey): boolean; held: boolean } | undefined;
    await tags.inTurns([A], async (held) => { kept = held; expect(held.covers(A)).toBe(true); expect(held.covers(B)).toBe(false); });
    expect(kept!.held).toBe(false);
    expect(kept!.covers(A)).toBe(false);
  });
});

describe('the build claim', () => {
  it('a claim asked for while the service stops is refused and leaves the holder\'s record as it was: D1 still refuses pins', async () => {
    const T = key('daemon-claim', 'hatchabot-runtime:2026.9.8', 'host-local');
    const g = gate();
    const rebuild = tags.claimImage(T, { what: 'a base build of hatchabot-runtime:2026.9.8', until: Date.now() + 60_000, rebuild: true }, () => g.held);
    expect(tags.claimOn(T)?.what).toBe('a base build of hatchabot-runtime:2026.9.8');
    tags.close();
    await expect(tags.claimImage(T, claimAsk('a late import'), async () => 'never')).rejects.toBeInstanceOf(ImageTurnsStopped);
    await expect(tags.claimImage(key('daemon-claim', 'hatchabot-runtime:2026.9.6'), claimAsk('a late build'), async () => 'never')).rejects.toBeInstanceOf(ImageTurnsStopped);
    expect(tags.claimOn(T)).toMatchObject({ what: 'a base build of hatchabot-runtime:2026.9.8', refusesPins: true });
    expect(tags.pinRefusal(T)).toBeInstanceOf(ImageBusy);
    expect(tags.claimOn(key('daemon-claim', 'hatchabot-runtime:2026.9.6'))).toBeUndefined();
    g.open();
    await rebuild;
    expect(tags.claimOn(T)).toBeUndefined();
  });

  it('a busy claim is ImageBusy at once (409 image_busy), saying what holds it and until when; nothing waits', async () => {
    const T = key('daemon-claim', 'hatchabot-runtime:2026.9.8', 'host-local');
    const g = gate();
    const until90 = Date.now() + 90 * 60_000;
    const rebuild = tags.claimImage(T, { what: 'a base build of hatchabot-runtime:2026.9.8', until: until90, rebuild: true, stage: 'hatchabot-runtime-check:0b1e' }, () => g.held);
    // Seen in the same tick it is taken.
    expect(tags.claimOn(T)).toMatchObject({ what: 'a base build of hatchabot-runtime:2026.9.8', until: until90, stage: 'hatchabot-runtime-check:0b1e', refusesPins: true, hostId: 'host-local' });
    const err = await tags.claimImage({ ...T, hostId: 'host-other' }, claimAsk('an import that builds it'), async () => 'never').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageBusy);
    expect(err).toMatchObject({ code: 'image_busy', tag: 'hatchabot-runtime:2026.9.8', hostId: 'host-local', what: 'a base build of hatchabot-runtime:2026.9.8', until: until90 });
    expect(tags.claimWaiting(T)).toBe(0);
    g.open();
    await rebuild;
    expect(tags.claimOn(T)).toBeUndefined();
  });

  it('D1: while a rebuild of a tag that exists holds its claim, a pin of it is refused; a first build and Install image refuse none', async () => {
    const T = key('daemon-claim', 'hatchabot-runtime-plus-git:latest');
    const g = gate();
    expect(tags.pinRefusal(T)).toBeUndefined();
    const rebuild = tags.claimImage(T, claimAsk('a rebuild of hatchabot-runtime-plus-git', true), () => g.held);
    expect(tags.pinRefusal(T)?.message).toMatch(/^hatchabot-runtime-plus-git:latest is being rebuilt on that machine \(a rebuild of hatchabot-runtime-plus-git, since .*\); pin it once that build has ended\.$/);
    expect(tags.pinRefusal({ daemon: 'daemon-other', tag: T.tag })).toBeUndefined();
    g.open();
    await rebuild;
    expect(tags.pinRefusal(T)).toBeUndefined();
    const install = tags.claimImage(T, claimAsk('Install image'), () => g.held);
    expect(tags.pinRefusal(T)).toBeUndefined();
    await install;
  });
});

describe('one install\'s locks', () => {
  it('are its Store\'s: asked again they are the same; another install\'s are its own, and one\'s stop refuses none of the other\'s', async () => {
    const storeA = {}, storeB = {};
    const a = imageTagsOf(storeA), b = imageTagsOf(storeB);
    expect(imageTagsOf(storeA)).toBe(a);
    expect(b).not.toBe(a);
    const T = key('daemon-house', 'hatchabot-runtime:latest');
    const ga = gate(), gb = gate();
    const heldA = a.inTurns([T], () => ga.held), heldB = b.inTurns([T], () => gb.held);
    await until('both to hold their own turn of one key', () => a.turnBusy(T) && b.turnBusy(T));
    const waitsA = a.inTurns([T], async () => 'A later'), waitsB = b.inTurns([T], async () => 'B later');
    const claimB = b.claimImage(T, claimAsk('an import on B'), () => gb.held);
    await until('each to wait in its own', () => a.turnWaiting(T) === 1 && b.turnWaiting(T) === 1);
    a.close();
    await expect(waitsA).rejects.toBeInstanceOf(ImageTurnsStopped);
    // B's install goes on: its waiter waits, its claim is its own, a new take of its own is let in.
    expect(b.turnWaiting(T)).toBe(1);
    expect(b.claimOn(T)?.what).toBe('an import on B');
    expect(await b.inTurns([key('daemon-house', 'hatchabot-runtime:2026.9.8')], async () => 'B takes')).toBe('B takes');
    ga.open(); gb.open();
    await Promise.all([heldA, heldB, claimB]);
    expect(await waitsB).toBe('B later');
    // And a build of A's again does not open anything of B's, nor B's of A's.
    b.close();
    a.open();
    await expect(b.inTurns([T], async () => 'never')).rejects.toBeInstanceOf(ImageTurnsStopped);
    expect(await a.inTurns([T], async () => 'A again')).toBe('A again');
  });

  it('keep each install\'s daemon map apart: one row id in two installs is two rows', async () => {
    const a = imageTagsOf({}), b = imageTagsOf({});
    expect(await a.daemonOf('local', answers('daemon-of-a'))).toEqual({ id: 'daemon-of-a', now: true });
    expect(await b.daemonOf('local', silent)).toBeUndefined();
    expect(await a.daemonOf('local', silent)).toEqual({ id: 'daemon-of-a', now: false });
  });
});

describe('the lock order (test 12)', () => {
  const A = key('daemon-a', 'hatchabot-runtime:latest');
  const B = key('daemon-b', 'hatchabot-runtime:latest');

  it('a claim then a turn, and several turns in key order, are the documented paths', async () => {
    const paths = await checkLocks(() => tags.claimImage(A, claimAsk('a base build'), () => tags.inTurns([B, A], async () => 'named')));
    expect(paths).toEqual(['imageClaims', 'imageClaims > imageTurns', 'imageClaims > imageTurns > imageTurns']);
  });

  it('a claim inside a turn fails the check', async () => {
    await expect(checkLocks(() => tags.inTurns([A], () => tags.claimImage(A, claimAsk('a build'), async () => undefined))))
      .rejects.toThrow('Lock order: imageTurns already held while taking imageClaims');
  });

  it('turns out of key order fail the check, as a second take of a key held does, instead of waiting for itself', async () => {
    await expect(checkLocks(() => tags.inTurns([B], () => tags.inTurns([A], async () => undefined)))).rejects.toThrow('Lock order: imageTurns already held while taking imageTurns');
    await expect(checkLocks(() => tags.inTurns([A], () => tags.inTurns([A], async () => undefined, { waitMs: 60_000 })))).rejects.toThrow('Lock order: imageTurns already held while taking imageTurns');
    await expect(checkLocks(() => tags.inTurnsTryOnce([B], () => tags.inTurnsTryOnce([A], async () => undefined)))).rejects.toThrow('Lock order: imageTurns already held while taking imageTurns');
  });

  it('a zero-wait take of a held turn is refused and never runs; a try leaves nothing in the line', async () => {
    const g = gate();
    const holder = tags.inTurns([A], () => g.held);
    await until('the turn to be held', () => tags.turnBusy(A));
    let ran = false;
    await expect(tags.inTurns([A], async () => { ran = true; }, { waitMs: 0 })).rejects.toBeInstanceOf(ImageTurnTooLate);
    expect(tags.turnWaiting(A)).toBe(0);
    g.open();
    await holder;
    expect(ran).toBe(false);
  });
});
