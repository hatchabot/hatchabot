import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, Host } from '../src/domain/types.js';
import type { OpsJails, RuntimeProvider } from '../src/providers/provider.js';
import type { DockerClient } from '../src/providers/dockerClient.js';
import { DockerOpsJails } from '../src/providers/dockerOpsJails.js';
import { OpsPeerUnread } from '../src/ops/opsServer.js';
import { createDoormen, DOORMAN_READ_MS, DOORMEN_FRESH_MS, DOORMEN_KNOWN_WAIT_MS, DOORMEN_LOOK_MS } from '../src/orchestrator/ops/doormen.js';

/**
 * Who may use the management agents' door by address (HB-1641), driven
 * directly: managers on made-up machines, each machine's host row and
 * runtime readable or not, its doorman read answering, failing or never
 * answering, and the clocks and timers faked so a bound is a step of the test:
 * the monotonic one (`performance.now()`) and the wall clock, which the looks
 * are dated by together, each set back or forward on its own (HB-1980). Every
 * address is made up.
 */

/** One machine a manager runs on, as the look meets it. */
interface Machine {
  /** Its host row is gone: the machine was removed. */
  gone?: boolean;
  /** Its host row cannot be read. */
  rowUnread?: boolean;
  /** Its runtime cannot be made (a runner that does not answer). */
  runtimeUnread?: boolean;
  /** A runtime with no network jail (and so no doormen). */
  unjailed?: boolean;
  /** Its doorman read: the addresses, or a promise of them. */
  read?: () => string[] | Promise<string[]>;
  /** Its runtime's jails as they are (the doorman read Docker answers), in place of `read`. */
  jails?: OpsJails;
}

function world(machines: Record<string, Machine>, opts: { desktop?: boolean; unjailedOk?: boolean } = {}) {
  const managers = Object.keys(machines).map((hostId, i) => ({ id: `ops-${i + 1}`, hostId }) as Agent);
  const reads: string[] = [];
  const warned: string[] = [];
  const w = { listFails: false, listTakes: 0, unjailedOk: opts.unjailedOk ?? false, reads, warned, machines, peerOk: undefined as unknown as (ip: string) => Promise<boolean> };
  w.peerOk = createDoormen({
    store: {
      listOpsAgents: () => {
        if (w.listFails) throw new Error('database is locked');
        // A store held up (a busy database): the clocks move on while the knock waits, before any timer of its is set.
        if (w.listTakes) vi.advanceTimersByTime(w.listTakes);
        return managers;
      },
      getHost: (id: string) => {
        const m = machines[id];
        if (!m || m.gone) return undefined;
        if (m.rowUnread) throw new Error('database is locked');
        return { id } as Host;
      },
    },
    providerFor: (hostId) => {
      const m = machines[hostId]!;
      if (m.runtimeUnread) throw new Error('the runner did not answer');
      if (m.unjailed) return {} as RuntimeProvider;
      if (m.jails) return { opsJails: m.jails } as unknown as RuntimeProvider;
      return { opsJails: { doormanAddresses: async (id: string) => { reads.push(id); return m.read ? m.read() : []; } } } as unknown as RuntimeProvider;
    },
    loopbackDoorman: (ip) => !!opts.desktop && ip === '127.0.0.1',
    unjailedOk: () => w.unjailedOk,
    log: { warn: (_d, msg) => { warned.push(msg); } },
  });
  return w;
}

/** A read held until `answer(ips)`; `never` leaves it unanswered. */
function held() {
  let answer!: (ips: string[]) => void;
  const p = new Promise<string[]>((r) => { answer = r; });
  return { read: () => p, answer };
}
const never = () => new Promise<string[]>(() => {});

/** What the door would do: let in, turn away, or say try again. */
const verdict = (p: Promise<boolean>): Promise<boolean | 'try again'> =>
  p.then((ok) => ok, (err: unknown) => { if (err instanceof OpsPeerUnread) return 'try again' as const; throw err; });

/** A verdict watched as the faked clock moves. */
function watch(p: Promise<boolean>) {
  const w: { done: boolean; value?: boolean | 'try again' } = { done: false };
  void verdict(p).then((v) => { w.done = true; w.value = v; }, () => { w.done = true; });
  return w;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('a look that does not end in time (HB-1641)', () => {
  it('a knock waits at most a second for a look that has not ended, then is told to try again', async () => {
    const w = world({ h1: { read: never } });
    const knock = watch(w.peerOk('172.30.0.9'));
    await vi.advanceTimersByTimeAsync(DOORMEN_LOOK_MS - 1);
    expect(knock.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(knock).toEqual({ done: true, value: 'try again' });
  });

  it("a doorman read that never answers ends at its bound, and a healthy manager's unsigned doorman retrying past the second is let in", async () => {
    const w = world({ h1: { read: never }, h2: { read: () => ['172.30.0.5'] } });
    const first = watch(w.peerOk('172.30.0.5'));
    await vi.advanceTimersByTimeAsync(DOORMEN_LOOK_MS);
    expect(first.value).toBe('try again');
    // Its retry, past the second, shares the look under way: try again once more.
    await vi.advanceTimersByTimeAsync(DOORMEN_LOOK_MS);
    const retry = watch(w.peerOk('172.30.0.5'));
    await vi.advanceTimersByTimeAsync(DOORMEN_LOOK_MS);
    expect(retry.value).toBe('try again');
    expect(w.reads).toEqual(['ops-1', 'ops-2']); // one look, not one per knock
    // The stuck read's bound has passed: the look ends with what the healthy runtime named.
    await vi.advanceTimersByTimeAsync(DOORMAN_READ_MS);
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
  });

  it('a doorman read that runs out of time leaves its manager unread: an address nobody named is told to try again', async () => {
    const w = world({ h1: { read: never } });
    void verdict(w.peerOk('172.30.0.9')); // starts the look
    await vi.advanceTimersByTimeAsync(DOORMAN_READ_MS - 500);
    const late = watch(w.peerOk('172.30.0.8')); // shares it, and is there when it ends
    await vi.advanceTimersByTimeAsync(500);
    expect(late).toEqual({ done: true, value: 'try again' });
    expect(w.warned).toContain('ops.doorman_lookup_failed');
  });

  it('a read that answers after its look ended changes nothing', async () => {
    const first = held();
    let calls = 0;
    const w = world({ h1: { read: () => (++calls === 1 ? first.read() : ['172.30.0.6']) } });
    void verdict(w.peerOk('172.30.0.6'));
    await vi.advanceTimersByTimeAsync(DOORMAN_READ_MS); // the first look ends: its read ran out of time
    await vi.advanceTimersByTimeAsync(DOORMEN_LOOK_MS + 1);
    expect(await verdict(w.peerOk('172.30.0.6'))).toBe(true); // a newer look read it
    first.answer(['172.30.0.5']); // the old read answers at last
    await vi.advanceTimersByTimeAsync(0);
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(false);
    expect(await verdict(w.peerOk('172.30.0.6'))).toBe(true);
  });
});

describe('a manager whose doormen cannot be read is not a manager without doormen (HB-1641)', () => {
  it('a doorman read that fails leaves its manager unread: an address nobody named is told to try again', async () => {
    const w = world({ h1: { read: () => { throw new Error('docker did not answer'); } } });
    expect(await verdict(w.peerOk('172.30.0.9'))).toBe('try again');
    expect(w.warned).toEqual(['ops.doorman_lookup_failed']);
  });

  it("while one manager is unread, the others' doormen are let in, and an address nobody named is told to try again, not refused", async () => {
    const w = world({ h1: { read: () => { throw new Error('docker did not answer'); } }, h2: { read: () => ['172.30.0.5'] } });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
    expect(await verdict(w.peerOk('172.30.0.9'))).toBe('try again');
  });

  it('a manager whose host row cannot be read is unread, not removed: an address nobody named is told to try again', async () => {
    const w = world({ h1: { rowUnread: true, read: () => ['172.30.0.5'] } });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe('try again');
  });

  it('a manager whose runtime cannot be reached is unread, not removed: an address nobody named is told to try again', async () => {
    const w = world({ h1: { runtimeUnread: true, read: () => ['172.30.0.5'] } });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe('try again');
  });

  it('a manager whose machine was removed has no doorman: with every machine gone, an address is refused, not told to try again', async () => {
    const w = world({ gone1: { gone: true }, gone2: { gone: true } });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(false);
  });

  it("Docker failing at once to read a doorman leaves its manager unread: a doorman known before is told to try again, not refused; only Docker saying it has no such container is no doorman", async () => {
    // The doorman read as the runtime makes it (DockerOpsJails), Docker's answers as Docker gives them.
    let said = { code: 0, stdout: '172.30.0.5 ', stderr: '' };
    const client = { run: async () => said } as unknown as DockerClient;
    const w = world({ h1: { jails: new DockerOpsJails(client, 'hatchabot', 'fixture-image', {} as never) } });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
    await vi.advanceTimersByTimeAsync(15_001);
    // The daemon does not answer, and Docker says so at once: nothing is known of the doorman.
    said = { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' };
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe('try again');
    expect(w.warned).toContain('ops.doorman_lookup_failed');
    await vi.advanceTimersByTimeAsync(1_001);
    // Docker says the doorman is not there: it has none, and its old address is refused.
    said = { code: 1, stdout: '', stderr: 'Error: No such object: hatchabot-doorman-ops1' };
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(false);
  });

  it("a manager whose machine was removed, listed first or last, hides no other manager's doormen", async () => {
    for (const machines of [{ gone: { gone: true }, h1: { read: () => ['172.30.0.5'] } }, { h1: { read: () => ['172.30.0.5'] }, gone: { gone: true } }]) {
      const w = world(machines);
      expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
      expect(await verdict(w.peerOk('172.30.0.9'))).toBe(false);
    }
  });
});

describe('an address is trusted only on a fresh look (HB-1641)', () => {
  it('an address named more than 15 s ago needs a fresh look: a stalled one (at its read\'s bound) or a failed one tells it to try again, and one that omits it refuses it', async () => {
    let ips: string[] | 'stuck' = ['172.30.0.5'];
    const w = world({ h1: { read: () => (ips === 'stuck' ? never() : ips) } });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
    await vi.advanceTimersByTimeAsync(DOORMEN_FRESH_MS + 1);
    // Stalled: its read never answers. Known, it waits for the look to the read's bound, and no further.
    ips = 'stuck';
    const stalled = watch(w.peerOk('172.30.0.5'));
    await vi.advanceTimersByTimeAsync(DOORMAN_READ_MS - 1);
    expect(stalled.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stalled).toEqual({ done: true, value: 'try again' });
    await vi.advanceTimersByTimeAsync(DOORMEN_LOOK_MS + 1);
    // Failed: the managers cannot be listed.
    w.listFails = true;
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe('try again');
    await vi.advanceTimersByTimeAsync(DOORMEN_LOOK_MS + 1);
    // A look that ends and no longer names it: Docker may have given it to another container.
    w.listFails = false;
    ips = ['172.30.0.7'];
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(false);
    expect(await verdict(w.peerOk('172.30.0.7'))).toBe(true);
  });
});

describe('who may present a key where no runtime has doormen (HB-1641)', () => {
  it('with no manager at all, nobody is let in', async () => {
    const w = world({}, { unjailedOk: true });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(false);
  });

  it('a manager on a runtime with no network jail lets anyone in only where that is allowed', async () => {
    const w = world({ h1: { unjailed: true } });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(false);
    w.unjailedOk = true;
    await vi.advanceTimersByTimeAsync(DOORMEN_LOOK_MS + 1);
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
  });
});

describe('Docker Desktop: a loopback peer is a doorman only once a look has found one (HB-1641)', () => {
  it('on Docker Desktop a loopback knock is told to try again while the first look is held, or after it failed', async () => {
    const look = held();
    const w = world({ h1: { read: look.read } }, { desktop: true });
    const knock = watch(w.peerOk('127.0.0.1'));
    await vi.advanceTimersByTimeAsync(DOORMEN_LOOK_MS);
    expect(knock).toEqual({ done: true, value: 'try again' });
    look.answer([]);
    await vi.advanceTimersByTimeAsync(0);
    const failed = world({ h1: { read: () => ['172.20.0.2'] } }, { desktop: true });
    failed.listFails = true;
    expect(await verdict(failed.peerOk('127.0.0.1'))).toBe('try again');
  });

  it('on Docker Desktop a loopback knock is refused once a look has found no doorman, and let in once one has', async () => {
    const gone = world({ gone1: { gone: true } }, { desktop: true });
    expect(await verdict(gone.peerOk('127.0.0.1'))).toBe(false);
    const found = world({ h1: { read: () => ['172.20.0.2'] } }, { desktop: true });
    expect(await verdict(found.peerOk('127.0.0.1'))).toBe(true);
    expect(await verdict(found.peerOk('172.20.0.9'))).toBe(false);
  });
});

describe('the looks are dated and timed by both clocks, and a doorman named before waits for a slow look (HB-1980)', () => {
  it('a wall clock set back neither keeps a look fresh nor holds back the next: a doorman rebuilt meanwhile is let in on its new address, and its old one is refused once no look names it', async () => {
    let ips = ['172.30.0.5'];
    const w = world({ h1: { read: () => ips } });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
    // The wall clock is set back a minute (a time server's step, a clock put right).
    vi.setSystemTime(Date.now() - 60_000);
    // The doorman is rebuilt: Docker gives it another address, and may give its old one to another container.
    ips = ['172.30.0.7'];
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await verdict(w.peerOk('172.30.0.7'))).toBe(true);
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(false);
    // Set back by less than a look's age: by the wall clock alone it is 10 s old, by the monotonic one 20 s.
    let older = ['172.30.0.5'];
    const v = world({ h1: { read: () => older } });
    expect(await verdict(v.peerOk('172.30.0.5'))).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    vi.setSystemTime(Date.now() - 10_000);
    older = ['172.30.0.7'];
    expect(await verdict(v.peerOk('172.30.0.5'))).toBe(false);
    expect(await verdict(v.peerOk('172.30.0.7'))).toBe(true);
    // Set back past the look, 2 s after it: the wall clock says nothing of its age, and it counts as stale.
    let past = ['172.30.0.5'];
    const u = world({ h1: { read: () => past } });
    expect(await verdict(u.peerOk('172.30.0.5'))).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    vi.setSystemTime(Date.now() - 60_000);
    past = ['172.30.0.7'];
    expect(await verdict(u.peerOk('172.30.0.5'))).toBe(false);
    expect(u.reads).toEqual(['ops-1', 'ops-1']);
  });

  it('a suspend (the wall clock an hour on, the monotonic one not, as on Linux) leaves no look fresh: a doorman named before it is read again, and refused once no look names it', async () => {
    let ips = ['172.30.0.5'];
    const w = world({ h1: { read: () => ips } });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    vi.setSystemTime(Date.now() + 3_600_000);
    // Docker gave its address to another container while the machine slept.
    ips = ['172.30.0.7'];
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(false);
    expect(w.reads).toEqual(['ops-1', 'ops-1']);
    expect(await verdict(w.peerOk('172.30.0.7'))).toBe(true);
  });

  it("a look is dated from when it started: of two managers, one answering at once and one at 4.5 s, the first one's doorman is read again 15 s after the look started, not 15 s after it ended", async () => {
    let fast = ['172.30.0.5'];
    const w = world({ quick: { read: () => fast }, slow: { read: () => new Promise<string[]>((r) => { setTimeout(() => r(['172.30.0.6']), 4_500); }) } });
    const first = watch(w.peerOk('172.30.0.5'));
    await vi.advanceTimersByTimeAsync(4_500);
    expect(first.value).toBe('try again'); // it waited its second; the look went on
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
    expect(w.reads).toEqual(['ops-1', 'ops-2']);
    // 15 s after the look started, 10.5 s after it ended: what the quick manager named is 15 s old.
    await vi.advanceTimersByTimeAsync(15_000 - 4_500 + 1);
    fast = ['172.30.0.7'];
    const again = watch(w.peerOk('172.30.0.5'));
    await vi.advanceTimersByTimeAsync(4_500);
    expect(again).toEqual({ done: true, value: false });
    expect(w.reads).toEqual(['ops-1', 'ops-2', 'ops-1', 'ops-2']);
  });

  it('no answer is taken past its deadline, though the timer that ends the wait is held back: a look the store held past the second, a read that answered past it, a doorman read past its own bound', async () => {
    // The store holds the look 1.2 s before any timer of the knock's is set: the look names the stranger, past its second.
    const w = world({ h1: { read: () => ['172.30.0.9'] } });
    w.listTakes = 1_200;
    expect(await verdict(w.peerOk('172.30.0.9'))).toBe('try again');
    // The look is kept: the next knock is let in on it.
    w.listTakes = 0;
    expect(await verdict(w.peerOk('172.30.0.9'))).toBe(true);
    // The read answers when the monotonic clock is 1.2 s on, the knock's timer not yet run (the event loop held up).
    const realNow = performance.now.bind(performance);
    let skew = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + skew);
    try {
      const late = held();
      const v = world({ h1: { read: late.read } });
      const knock = watch(v.peerOk('172.30.0.8'));
      await vi.advanceTimersByTimeAsync(0);
      skew = 1_200;
      late.answer(['172.30.0.8']);
      await vi.advanceTimersByTimeAsync(0);
      expect(knock).toEqual({ done: true, value: 'try again' });
      // A doorman known before waits up to 6 s for its look, but its read is bounded at 5 s: one that answers at 5.2 s, its timer held back, leaves its manager unread.
      skew = 0;
      let reply: () => string[] | Promise<string[]> = () => ['172.30.0.5'];
      const u = world({ h1: { read: () => reply() } });
      expect(await verdict(u.peerOk('172.30.0.5'))).toBe(true);
      await vi.advanceTimersByTimeAsync(15_001);
      const slow = held();
      reply = slow.read;
      const known = watch(u.peerOk('172.30.0.5'));
      await vi.advanceTimersByTimeAsync(0);
      skew = 5_200;
      slow.answer(['172.30.0.5']);
      await vi.advanceTimersByTimeAsync(0);
      expect(known).toEqual({ done: true, value: 'try again' });
      expect(u.warned).toContain('ops.doorman_lookup_failed');
    } finally { clock.mockRestore(); }
  });

  it('a doorman last named more than 15 s ago waits for a look as long as its reads may take: a slow Docker lets it in, never "try again"', async () => {
    let slow = 0;
    const w = world({ h1: { read: () => (slow ? new Promise<string[]>((r) => { setTimeout(() => r(['172.30.0.5']), slow); }) : ['172.30.0.5']) } });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
    await vi.advanceTimersByTimeAsync(DOORMEN_FRESH_MS + 1);
    // A boot that starts many agents: Docker answers in its read's bound, but well past a second.
    slow = DOORMAN_READ_MS - 500;
    const knock = watch(w.peerOk('172.30.0.5'));
    await vi.advanceTimersByTimeAsync(DOORMEN_LOOK_MS);
    expect(knock.done).toBe(false);
    await vi.advanceTimersByTimeAsync(slow - DOORMEN_LOOK_MS);
    expect(knock).toEqual({ done: true, value: true });
    expect(w.reads).toEqual(['ops-1', 'ops-1']);
    expect(DOORMEN_KNOWN_WAIT_MS).toBeGreaterThan(DOORMAN_READ_MS);
  });

  it('an address no look named still waits at most a second, and starts at most one look a second, though an earlier look named others; past 15 s it starts a look, and a rebuilt doorman that look names within the second is let in', async () => {
    // The second and the 15 s are written here as numbers, not read from the constants they pin.
    let reply: () => string[] | Promise<string[]> = () => ['172.30.0.5'];
    const w = world({ h1: { read: () => reply() } });
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
    // Within the second of that look: refused, and no look of their own, however many knocks.
    for (let i = 0; i < 5; i++) expect(await verdict(w.peerOk('172.30.0.9'))).toBe(false);
    expect(w.reads).toEqual(['ops-1']);
    // Just short of 15 s the look is fresh: the doorman it named is let in with no read.
    await vi.advanceTimersByTimeAsync(14_999);
    expect(await verdict(w.peerOk('172.30.0.5'))).toBe(true);
    expect(w.reads).toEqual(['ops-1']);
    // Past 15 s, a doorman rebuilt on a new address knocks: its knock starts a look, which names it within the second.
    await vi.advanceTimersByTimeAsync(2);
    const rebuilt = held();
    reply = rebuilt.read;
    const knock = watch(w.peerOk('172.30.0.9'));
    await vi.advanceTimersByTimeAsync(0);
    expect(w.reads).toEqual(['ops-1', 'ops-1']);
    await vi.advanceTimersByTimeAsync(900);
    expect(knock.done).toBe(false);
    rebuilt.answer(['172.30.0.9']);
    await vi.advanceTimersByTimeAsync(0);
    expect(knock).toEqual({ done: true, value: true });
    // Past 15 s again, and the next look never ends: a stranger waits the second, to the millisecond, not the read's bound.
    await vi.advanceTimersByTimeAsync(15_001);
    reply = never;
    const stranger = watch(w.peerOk('172.30.0.10'));
    await vi.advanceTimersByTimeAsync(999);
    expect(stranger.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stranger).toEqual({ done: true, value: 'try again' });
  });
});
