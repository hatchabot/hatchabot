import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { transformSync } from 'esbuild';
import { readPage } from '../scripts/page-source.mjs';
import { countRawContext, countStoreWrites } from './helpers/routeReach.js';

/**
 * Ceilings that keep the restructuring from losing ground (HB-0804). Each
 * count may only fall. The test fails above its ceiling, and also below it:
 * the pull request that lowers a count records the new ceiling here, so
 * nothing can creep back.
 */
const CEILING = {
  /**
   * Wall-clock budgets in test/ (HB-1631): `expect(…).toBeLessThan(…)` on a
   * difference of Date.now() or performance.now(), written there or through a
   * name it was given (`took = Date.now() - t0`). CI's runner is this machine
   * at load 40 to 80, where a test waits its turn for a core: wait for the
   * event itself, measure a speed in CPU time (cpuMs, test/helpers/cpuTime.ts),
   * or work a date out on a fixed clock (midMonthClock, test/helpers/clock.ts).
   * 57 → 1. The one left is not a time: test/mgmtProposals.test.ts's `at` is a
   * place in the source text, counted because `at` holds a time elsewhere in
   * that file.
   */
  wallBudgetsInTests: 1,
  /**
   * Fixed sleeps in test/ (HB-1631): an awaited timer of 50 ms or more
   * (`await new Promise((r) => setTimeout(r, 900))`, `await sleep(100)`), or
   * Atomics.wait, that assumes something has happened by then. Wait for it: its
   * promise, a socket's 'close', a file or a line appearing, or an until-loop
   * on one line that the test's own timeout bounds.
   * 107 → 4. The four left are on faked timers, so no real time passes: in
   * racesAcrossAwaits, a docker call's 50 ms that makes four calls overlap; in
   * skillsStatus, a main read that takes 25 s of its 30 s deadline; in
   * webLatestAndPoll, twice, the length of a poll's run, which is what the
   * test checks. The counter cannot see the faked clock.
   */
  fixedSleepsInTests: 4,
  /**
   * Waits in test/ that end quietly at their limit (HB-1631): a function of a
   * test file (`const settle = async (…) => {…}`, `function until(…)`, an
   * object's `calls: async () => {…}`) that looks again and again, bounded by
   * the clock or by a count beside its condition, and neither throws nor
   * asserts with a message saying what it waited for. At its limit the test
   * goes on as if the wait were over, and fails later on something else, or
   * passes on what was merely late. Wait with `until(what, ok)`
   * (test/helpers/until.ts), which fails naming what it waited for. A loop on
   * faked timers (vi.advanceTimersByTimeAsync) does not count.
   */
  silentWaitsInTests: 0,
  /** Routes registered in src/api/routes.ts. A new route goes in a feature file, like src/api/agents/inspectRoutes.ts. */
  routesInRoutesTs: 0,
  /** `req.body as` casts in src/api/. Parse the body with a zod schema instead (HB-0814). */
  bodyCastsInApi: 0,
  /** Inline `on…=` handlers in web/index.html: none since HB-0810. Name an action with data-on-<event> (onAction() in a script). */
  inlineHandlersInPage: 0,
  /**
   * Calls in src/api/ (every folder, comments aside) of a Store method that
   * changes something (storeWriteMethods, below), on the store or a name that
   * holds it, and every reach past the Store's methods (`rawDb(`, `store[…]`),
   * HB-1621 (countStoreWrites, test/helpers/routeReach.ts). A route asks who
   * it is, reads its body and words the answer; a change of state is an
   * operation of the feature's service in src/orchestrator/, under the
   * agent's reservation when it has more than one step. It was 31 once the
   * count followed a name that holds the store (the sign-in throttle's
   * `throttleStore?.setRateCount(` in src/api/signIn/auth.ts was always
   * there); HB-1619 moved routes.ts's six to the services whose state they
   * change, and registerRoutes makes none.
   */
  storeWritesInApi: 25,
  /**
   * Reaches past the services through the RouteContext (HB-1621): in each file
   * of src/api/ but routes.ts (which builds the context), every read of its
   * `store` or `deps`, and every use of a name that holds one, however it was
   * taken or given (countRawContext, test/helpers/routeReach.ts): a read, a
   * write, or handing it on. A route asks the feature's service
   * (`ctx.<service>`) what it needs, and the service reads the store; the raw
   * store and deps on the context are how a route goes around one. 268, not
   * 277, since the count reads tokens: 12 words in strings (`'no-store'`, the
   * store's import path) no longer count, and 3 spreads (`...store.x()`) do.
   */
  rawContextInRoutes: 268,
  /**
   * Maps of promises in src/ outside src/util/: a `Map<…, Promise<…>>` type written anywhere (a `new Map<…>`, a
   * declaration's or a field's type, a return type), once per declaration. A run under way per key, shared, is a
   * `coalescer()` (src/util/queues.ts, HB-1622); a memo of one call is a `cachedReads({ keepMs: Infinity })`. The
   * one left is a call's answer, not state: limitsAfterRestart's limits owed by agent, for the one pass at a start.
   */
  promiseMapsInSrc: 1,
  /**
   * In-flight state written by hand in src/ outside src/util/ (HB-1622), once per name and file
   * (inFlightByHand): a Set, Map or variable kept beyond a request (a module's, a class field, the
   * top of a register/create/make factory) that a `finally` lets go (`x.delete(…)`, `x = false`),
   * a count of one taken down by hand (`(x.get(k) ?? 1) - 1`), a Map whose values hold a promise
   * inside an object or an array, a flag that skips while its work runs and is let go anywhere
   * (`asking`, let go in a `.then`), a Map whose values carry a count taken up and down, or a Set or
   * Map a function takes after a look and another lets go, the second called in a `finally` of a
   * file that calls the first (`startRecheck`, `endRecheck`), or let go in a `.then`. Each is
   * a helper of src/util/queues.ts: underWay() (refuse or skip while it runs, a pass at a time,
   * holds others ask about), coalescer() (one run shared, `about` for what it is for), rounds()
   * (one more round for asks made meanwhile), cachedReads() (a read shared and kept a while),
   * keyedLock() (turns), revisions() (newest wins).
   *
   * The eight left, and why:
   *  - Staying as it is: webChat.ts `deps.inFlight` (`createWebChatTurns`'s `webChatInFlight`,
   *    made there and handed to the routes, which take and let go of each turn, its keys
   *    `agent person`). The sleep check asks it by prefix (`webChatBusy`: anyone mid-turn with
   *    an agent), which an underWay's has(key) cannot answer.
   *  - Staying, more than a hold: pairingChanges.ts `knockChanges` (newest wins, and an
   *    overlapping request inherits the settled setting to put back, which revisions() keeps
   *    no value for); agentRecords.ts `archiving` (the archive's step under way, which the
   *    page shows); imageInstalls.ts `imageCopies` (a runner's copy job, its bytes and its
   *    stop, kept after it ends for its status); localDockerProvider.ts `#tunnelOpening`
   *    (each tunnel opening with its agent, which #closeTunnels walks to cancel those of a
   *    container gone: a coalescer lists none); operationsResume.ts `byAgent` (the start's
   *    one pass of resumes, by agent, written once and only read after: a call's answer).
   *  - Staying, found once the counter read counts in a Map's values (HB-1622 review):
   *    classChanges.ts `classEditsUnderWay` (each class's edits under way, counted, and the
   *    detach decisions that wait for the last to end, classEditsDone: an underWay counts but
   *    has nothing to wait on); dmPolicyMemo.ts `assertions` (a write of a door policy is
   *    remembered only if no other write of it overlapped, before or after, and nothing forgot
   *    it meanwhile, one key or every key of an agent by its prefix: revisions() lets the newest
   *    win, and changes one key). The flags it found then, proxyListener.ts `asking`,
   *    consoleProxy.ts `#writing` and `releasing`, browserPanel.ts `#stepping`, are underWays.
   *    So are the holds it found once it read a Set taken and let go through functions of their
   *    own (HB-1622 review): chatBots.ts `channelRechecks` and hostProviders.ts `removingHosts`,
   *    each begun by a call that hands back what lets it go.
   *
   * What the counter still cannot see (the review's probes): a flag guarded by `return <value>`
   * (only a bare `return;` is read), a promise kept in a variable and cleared in a `.then`, a
   * count taken down by `get(k)! - 1`, an inverted flag (lowered while its work runs), a count in
   * a field of a plain object, a class `#flag` guarded by `return false`, and a hold let go in a
   * hook or a callback rather than a `finally`.
   */
  inFlightByHandInSrc: 8,
  /**
   * Lines of `registerRoutes`'s body in src/api/routes.ts, its comments
   * included (HB-1619). It builds the services and registers the route
   * files; a rule, a cache or a timer of a feature is the feature's service
   * in src/orchestrator/, or a small new one there.
   */
  registerRoutesLines: 1233,
  /**
   * Declarations at the top of `registerRoutes`'s body (esbuild's printing,
   * so its comments aside) that are not wiring (HB-1619): every `const`,
   * `let` or `function` except a service built (`const x = createX(…)`, or
   * `const x = late.fill('x', createX(…))` when it fills its named port), its
   * parts named (`const { a, b } = x.part;`) and the context (`const ctx`).
   * A helper, a Map, a constant or a deps object counts: it belongs to a
   * service, which the root only builds. 36 before HB-1619 moved them; the
   * six left are the root's own:
   *  - `localAccountsOn`: how this process was started (ApiDeps.authMode,
   *    with HATCHABOT_LOCAL_ACCOUNTS), asked by the sign-in, the accounts
   *    service and the context alike;
   *  - `late`, `later`: the named ports themselves (src/api/latePorts.ts);
   *  - `routesStop`: the signal `stop()` aborts, which ends the waits the
   *    root hands its services (the docs sync's, the lifecycle's);
   *  - `bootUpWait`: the boot's wait for a container to come up, shared by
   *    the handle's boot steps and ended with `routesStop`;
   *  - `offInTests`: the one switch of the production timers the root hands
   *    every service (off under VITEST or NODE_ENV=test).
   */
  rootDeclarations: 6,
  /**
   * Names `registerRoutes` uses above their own declaration (inside a
   * closure, which runs later), comments and strings aside (HB-1619). Each is
   * a service handed a function that reads a const not yet set: one called
   * while its service is built throws only at boot. Build the leaf services
   * first; a real cycle is a named port (`later.x`, src/api/latePorts.ts),
   * filled where the later service is built.
   */
  rootForwardRefs: 0,
  /**
   * Named ports of registerRoutes (`latePorts<Later>({ … })` in
   * src/api/routes.ts, HB-1619): each a real cycle of its wiring, a service
   * that needs one built after it. A rule moved into the service that owns
   * it rides that service's port, not a port of its own; a new port is a new
   * cycle (build the leaf first, or pass the rule to its owner).
   */
  rootLatePorts: 17,
  /**
   * `app as unknown as` casts in src/api/ (HB-1619): a value stashed on, or
   * read from, Fastify's instance. Pass it to the code that needs it (a
   * service's deps, the RouteContext, or the handle registerRoutes returns).
   */
  appCastsInApi: 0,
  /**
   * Scenarios written in scripts/ui-clickthrough.mjs, the click-through's harness (HB-1627): its
   * lines shaped like one (`    name: async`). A scenario is page code in a file of scripts/ui/,
   * which an editor and the checks read, not text in a string of the harness.
   */
  scenariosInHarness: 0,
  /**
   * Lines of the longest file of scripts/ui/, the click-through's scenarios (HB-1627). A new
   * scenario goes in a shorter file, or a new one listed in UI_FILES (scripts/ui-clickthrough.mjs).
   */
  longestUiFileLines: 4017,
  /**
   * Optional members of `RuntimeProvider` (src/providers/provider.ts), HB-1629.
   * A caller that probes each one (`provider.x?.(…)`) works out for itself what
   * a provider can do. What every provider does is a required member; what
   * only some can do is a named capability the provider has whole or not
   * (`provider.images?.…`), asked once.
   */
  optionalProviderMembers: 10,
  /**
   * Places in src/ that start the docker (or podman) CLI themselves (a
   * `spawn`/`execFile` of it, comments aside), outside src/providers/ and the
   * top-level commands src/cli.ts and src/doctor.ts, which run without the
   * service (test/layers.test.ts ranks them apart), HB-1629. Docker is the
   * provider's: an operation on images or containers is a provider call, or
   * a function of src/providers/ when it talks to two daemons at once or
   * streams its output (imageCopy.ts, derivedBuild.ts, imageProbe.ts). None
   * are left outside.
   */
  dockerSpawnsOutsideProviders: 0,
  /**
   * Copies of a shell function in install.sh and scripts/*.sh (HB-1634): a
   * function defined again in another file, with the same name and the same
   * body, and every copy of the reader of systemd's rules (`const systemd =
   * (t, ver) => {`) past the first. A helper two scripts need is one copy in a
   * file both read: scripts/service-env.sh (.env as the service reads it, its
   * port, the rollback's note), upgrade-helpers.sh (the upgrade's and the
   * deploy's), follow-tries.sh (the timers'), backup-owner.sh (the backups').
   * A copy that has to stay says why in KEPT_COPIES, below. 51 before HB-1634.
   */
  shellFunctionCopies: 30,
};

/**
 * The shell functions kept in more than one file, each with why it cannot be
 * read from one (HB-1634). The test below fails when one of them is no longer
 * the same everywhere (it then counts as no copy, and is named here for
 * nothing), and when a new name is copied.
 */
const INSTALL_ALONE = 'install.sh runs fetched alone (curl | bash), before any release is on the machine, so it keeps its own of';
const TIMER_STANDIN = 'the channel timers\' stand-in for follow-tries.sh when it cannot be read, so it cannot live there';
const KEPT_COPIES: Record<string, string> = {
  ...Object.fromEntries(['mf_fetch', 'mf_required', 'mf_paths', 'mf_value', 'mf_valid', 'mf_asset', 'mf_sha256', 'mf_matches']
    .map((n) => [n, `${INSTALL_ALONE} scripts/release-manifest.sh's`])),
  have: `${INSTALL_ALONE} scripts/uninstall.sh's`,
  plist_dir: `${INSTALL_ALONE} scripts/uninstall.sh's (test/launchdPlist.test.ts runs both)`,
  disk_words: 'follow-latest.sh runs under any release\'s deploy, as a temporary copy that reads only follow-tries.sh, never upgrade-helpers.sh',
  kept_record: 'the timers run under any release\'s upgrade or deploy, and read only follow-tries.sh, never upgrade-helpers.sh',
  vernewer: 'follow-latest.sh (a temporary copy that reads only follow-tries.sh) and upgrade.sh (which reads upgrade-helpers.sh by its id) read no file in common',
  set_aside: 'each timer sets a release aside whether or not follow-tries.sh could be read; there it would need a stand-in of the same lines',
  disk_waiting: 'each timer waits out a full disk whether or not follow-tries.sh could be read; there it would need a stand-in of the same line',
  ...Object.fromEntries(['tries_open', 'tries_waiting', 'note_try', 'forget_tries', 'repair_open', 'repair_waiting', 'note_repair', 'forget_repair']
    .map((n) => [n, TIMER_STANDIN])),
  pid_alive: 'restore-drill.sh takes its lock with it when backup-owner.sh, the file it shares with backup-volumes.sh, cannot be read (it goes on with stand-ins then)',
  die: 'a one-line message of release.sh and release-check.sh, each run on its own',
  say: 'a one-line heading of setup-host.sh and uninstall.sh, each run on its own',
  step: 'a one-line heading of two test beds run on a throwaway machine (candidate-gate.sh, regress-autonomous.sh)',
  cleanup: 'a one-line trap of two test beds run on a throwaway machine (candidate-gate.sh, regress-autonomous.sh)',
  L: 'a one-line log of two test beds run on a throwaway machine (clean-install-test.sh, shared-host-test.sh)',
};

/**
 * Functions defined with the same name and body (lines trimmed) in more than
 * one of `files`: the extra copies counted, and their names. A function runs
 * from `name() {` to the `}` at its own indent, or is one line.
 */
function shellCopies(files: Record<string, string>): { extra: number; copied: string[] } {
  const where = new Map<string, Set<string>>();
  let readers = 0;
  for (const [file, text] of Object.entries(files)) {
    readers += text.split('const systemd = (t, ver) => {').length - 1;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*)([A-Za-z_]\w*)\(\) \{(.*)$/.exec(lines[i]!);
      if (!m) continue;
      let end = i;
      if (!/\}\s*$/.test(m[3]!)) { end = i + 1; while (end < lines.length && lines[end] !== `${m[1]}}`) end++; }
      const key = `${m[2]}\0${lines.slice(i, end + 1).map((l) => l.trim()).join('\n')}`;
      if (!where.has(key)) where.set(key, new Set());
      where.get(key)!.add(file);
    }
  }
  let extra = Math.max(0, readers - 1);
  const copied = new Set<string>();
  for (const [key, in_] of where) if (in_.size > 1) { extra += in_.size - 1; copied.add(key.split('\0')[0]!); }
  return { extra, copied: [...copied].sort() };
}

/**
 * A Store method changes something when the first word of its name is one of
 * these (`setAgentState`, `insertChannel`, `deleteDiscordBot`, `markInviteRedeemed`,
 * `settleConnectionCleanup`, `transact`…), or when its own code writes rows
 * (WRITE_SQL: `connectionCleanupFailed`, a token lookup that stamps its last
 * use). The names and the code are read from src/store/store.ts itself, so a
 * new method is counted with nothing to add here.
 */
const STORE_WRITE_VERBS = new Set([
  'set', 'add', 'insert', 'upsert', 'update', 'replace', 'put', 'save', 'delete', 'remove', 'drop', 'prune',
  'clear', 'revoke', 'release', 'expire', 'retire', 'scrub', 'sweep', 'mark', 'record', 'note', 'bump',
  'touch', 'bind', 'unbind', 'attach', 'detach', 'claim', 'adopt', 'absorb', 'move', 'rename', 'sort', 'open',
  'close', 'reopen', 'resolve', 'dismiss', 'hide', 'forget', 'give', 'pin', 'disown', 'confirm', 'commit',
  'create', 'ensure', 'spend', 'advance', 'restore', 'recover', 'reactivate', 'rebase', 'resume', 'retag',
  'finish', 'transact', 'fail', 'settle',
]);
/** SQL that changes rows, in a Store method's own code (its comments aside). */
const WRITE_SQL = /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/;
/** Reads whose first word is one of those verbs. */
const STORE_READS = new Set(['openBudgetPauses', 'spendAlertState']);

const read = (p: string) => readFileSync(p, 'utf8');

/** Every test file under test/, its folders included, but this one: its examples of what is counted are not waits. */
function testFiles(dir = 'test'): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? testFiles(join(dir, e.name)) : e.name.endsWith('.test.ts') && e.name !== 'sizeRatchets.test.ts' ? [join(dir, e.name)] : []);
}
/** The first argument of a call's argument text: up to its first comma outside brackets. */
function firstArgument(args: string): string {
  let depth = 0;
  for (let i = 0; i < args.length; i++) {
    const c = args[i]!;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) return args.slice(0, i).trim();
  }
  return args.trim();
}
/**
 * `expect(x).toBeLessThan(…)` or `…OrEqual(…)` where x is a difference of
 * Date.now() or performance.now(), or a name (or a field) given one in the
 * same file: `const took = Date.now() - t0`, `{ ms: performance.now() - t }`.
 */
function countWallBudgets(text: string): number {
  const named = new Set([...text.matchAll(/\b(\w+)\s*[:=]\s*(?:Date|performance)\.now\(\)\s*-/g)].map((m) => m[1]!));
  let n = 0;
  for (const m of text.matchAll(/\bexpect\(([^;]*?)\)\s*\.toBeLessThan(?:OrEqual)?\(/g)) {
    const x = firstArgument(m[1]!);
    if (/(?:Date|performance)\.now\(\)\s*-/.test(x) || named.has(/(?:^|\.)(\w+)$/.exec(x)?.[1] ?? '')) n++;
  }
  return n;
}
/**
 * An awaited timer of 50 ms or more, or Atomics.wait. A shorter timer is a turn
 * of the event loop, and one on the line of a `for` or `while` is a poll's
 * interval, so neither counts.
 */
function countFixedSleeps(text: string): number {
  let n = 0;
  for (const line of text.split('\n')) {
    if (/\b(?:for|while)\s*\(/.test(line)) continue;
    const ms = [
      ...[...line.matchAll(/\bawait\s+new\s+Promise\b[^;]*?\bsetTimeout\(\s*\w+\s*,\s*([\d_]+)\s*\)/g)].map((m) => m[1]!),
      ...[...line.matchAll(/\bawait\s+(?:sleep|wait|delay|pause|tick|nap)\w*\(\s*([\d_]+)\s*\)/g)].map((m) => m[1]!),
    ].map((d) => Number(d.replace(/_/g, '')));
    n += ms.filter((d) => d >= 50).length + (line.match(/\bAtomics\.wait\(/g)?.length ?? 0);
  }
  return n;
}

/** From the bracket at `i`, the index just past the one that closes it. */
function closing(text: string, i: number): number {
  const open = text[i]!, shut = ({ '(': ')', '{': '}', '[': ']' } as Record<string, string>)[open];
  let depth = 0;
  for (; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === shut && --depth === 0) return i + 1;
  }
  return text.length;
}
/**
 * The named functions of a file, each with where its body starts and ends: `const x = async (…) => {`,
 * `x: (…) => {` (an object's), `function x(…) {`. An arrow with no braces has no loop to read.
 */
function namedFunctions(text: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  for (const m of text.matchAll(/(?:\b(?:const|let)\s+\w+\s*=\s*(?:async\s*)?|\b\w+\s*:\s*(?:async\s*)?|\b(?:async\s+)?function\s*(\w+)\s*)(?=\()/g)) {
    const i = closing(text, m.index + m[0].length), rest = text.slice(i, i + 200);
    const head = m[1] ? /^\s*(?::[^{]*?)?\{/.exec(rest) : /^\s*(?::[^={]*?)?=>\s*\{/.exec(rest);
    if (!head) continue;
    const start = i + head[0].length - 1;
    out.push({ start, end: closing(text, start) });
  }
  return out;
}
/**
 * Named functions that wait quietly: each holds (innermost) a `for (…)` or `while (…)` that awaits a
 * pause between its looks (PAUSE), its header bounded by the clock (`Date.now()`, `performance.now()`)
 * or by a count beside its condition (`i < 100 && !done()`), and nothing in the function throws or
 * asserts with a message (`expect(x, 'what').…`). A loop that moves faked timers (advanceTimers…) is
 * not a wait on the machine, nor one that awaits only the work it repeats (a speed check's best of
 * three, test/opsWeb.test.ts's cpuMsOf).
 */
/** A pause between a wait's looks: a timer (`setTimeout`, a saved `realSetTimeout`) or a turn of the event loop, however it is named. */
const PAUSE = /\b(?:\w*[sS]etTimeout|setImmediate|nextTick|sleep\w*|tick|settle\w*|delay|pause|nap)\s*\(/;
function countSilentWaits(text: string): number {
  const fns = namedFunctions(text), silent = new Set<{ start: number; end: number }>();
  for (const m of text.matchAll(/\b(?:for|while)\s*(?=\()/g)) {
    const at = m.index + m[0].length, hEnd = closing(text, at), h = text.slice(at, hEnd);
    if (!/\b(?:Date|performance)\.now\(\)/.test(h) && !(/&&|\|\|/.test(h) && /<=?\s*[\w.]+/.test(h))) continue;
    const after = text.slice(hEnd, hEnd + 300);
    const stmt = /^\s*\{/.test(after) ? text.slice(hEnd, closing(text, hEnd + after.indexOf('{'))) : after.split(/;\s*(?:\n|$)/)[0]!;
    if (!/\bawait\b/.test(h + stmt) || /advanceTimers/.test(h + stmt) || !PAUSE.test(h + stmt)) continue;
    const fn = fns.filter((f) => f.start < m.index && m.index < f.end).sort((a, b) => b.start - a.start)[0];
    if (!fn) continue;
    const body = text.slice(fn.start, fn.end);
    if (!/\bthrow\b/.test(body) && !/\bexpect\([^;]*?,\s*['"`]/.test(body)) silent.add(fn);
  }
  return silent.size;
}

function countRoutes(text: string): number {
  return text.match(/\bapp\.(get|post|put|patch|delete|head|options|all|route)\b/g)?.length ?? 0;
}
function countBodyCasts(text: string): number {
  return text.match(/\breq\.body\s+as\b/g)?.length ?? 0;
}
/** An inline handler attribute, in markup or in a string the script builds markup from. */
function countInlineHandlers(text: string): number {
  return text.match(/\bon[a-z]+=\\?["']/g)?.length ?? 0;
}

/**
 * Maps whose values are promises, by their written type: `new Map<K, Promise<V>>()`, `x: Map<K, Promise<V>>`, a
 * return type. A declaration that writes the type twice (`x: Map<K, Promise<V>> = new Map<K, Promise<V>>()`) is one.
 */
function countPromiseMaps(text: string): number {
  let n = 0, lastEnd = -1;
  for (const m of text.matchAll(/\bMap</g)) {
    const start = m.index!;
    let depth = 1, i = start + m[0].length, comma = -1;
    for (; i < text.length && depth; i++) {
      const c = text[i];
      if (c === '<') depth++;
      else if (c === '>' && text[i - 1] !== '=') depth--;
      else if (c === ',' && depth === 1 && comma < 0) comma = i;
    }
    if (comma < 0 || !/^\s*Promise\s*</.test(text.slice(comma + 1, i - 1))) continue;
    const sameDeclaration = lastEnd >= 0 && /^\s*=\s*new\s+$/.test(text.slice(lastEnd, start));
    lastEnd = i;
    if (!sameDeclaration) n++;
  }
  return n;
}

/**
 * The names a `const` or `let` line declares: its first, and each after a comma outside brackets
 * (`let armed = false, asking = false;`). A destructuring (`const { a } =`) declares none here.
 */
function declaredNames(line: string): string[] {
  const m = /^\s*(?:export )?(?:const|let) /.exec(line);
  if (!m) return [];
  const names: string[] = [];
  let depth = 0, start = true;
  for (let i = m[0].length; i < line.length; i++) {
    const c = line[i]!;
    if (start) {
      const id = /^[A-Za-z_$][\w$]*/.exec(line.slice(i));
      if (id) names.push(id[0]);
      start = false;
    }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === '`' || c === "'" || c === '"') { const end = line.indexOf(c, i + 1); if (end < 0) break; i = end; }
    else if (c === ';' && depth === 0) break;
    else if (c === ',' && depth === 0) { start = true; while (line[i + 1] === ' ') i++; }
  }
  return names;
}
/**
 * `text` with what its template literals say blanked (line breaks kept, so lines stay where they
 * were): a script a file holds as text (the turn a container runs) declares and counts nothing of
 * the file's own. A `${…}` in one is read as code (its strings, regular expressions and templates
 * kept apart) to find the `}` that ends it, and blanked with the rest.
 */
function blankTemplates(text: string): string {
  let out = '';
  let i = 0;
  const put = (s: string, keep: boolean) => { out += keep ? s : s.replace(/[^\n]/g, ' '); };
  /** From just inside a backtick to just past the one that closes it, blanked (the backtick kept with `keep`, as the one that opened it). */
  const template = (keep: boolean): void => {
    while (i < text.length) {
      const c = text[i]!;
      if (c === '\\') { put(text.slice(i, i + 2), false); i += 2; continue; }
      if (c === '`') { put(c, keep); i++; return; }
      if (c === '$' && text[i + 1] === '{') { put('${', false); i += 2; code(false, true); continue; }
      put(c, false); i++;
    }
  };
  /** Code as it is (`keep`) or blanked; inside a `${…}` (`inner`), up to and with the `}` that closes it. */
  const code = (keep: boolean, inner: boolean): void => {
    /** The last thing of code before here, to tell a regular expression's `/` from a division's. */
    let last = '';
    let depth = 0;
    while (i < text.length) {
      const c = text[i]!;
      if (c === '/' && text[i + 1] === '/') { const end = text.indexOf('\n', i); const stop = end < 0 ? text.length : end; put(text.slice(i, stop), keep); i = stop; continue; }
      if (c === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); const stop = end < 0 ? text.length : end + 2; put(text.slice(i, stop), keep); i = stop; continue; }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
        put(text.slice(i, j + 1), keep); i = j + 1; last = c; continue;
      }
      // A regular expression (after an operator, a bracket or a keyword, not after a value): as it is, a quote or a backtick in it included.
      if (c === '/' && (last === '' || /[(,=:[!&|?{};+\-*%<>~^]$/.test(last) || /\b(?:return|typeof|case|of|in|void|yield|await|throw|delete)$/.test(last))) {
        let j = i + 1, inClass = false;
        for (; j < text.length && text[j] !== '\n'; j++) {
          if (text[j] === '\\') { j++; continue; }
          if (text[j] === '[') inClass = true;
          else if (text[j] === ']') inClass = false;
          else if (text[j] === '/' && !inClass) break;
        }
        put(text.slice(i, j + 1), keep); i = j + 1; last = '/'; continue;
      }
      if (c === '`') { put(c, keep); i++; template(keep); last = '`'; continue; }
      if (c === '{') depth++;
      else if (c === '}' && inner && depth-- === 0) { put(c, keep); i++; return; }
      put(c, keep); i++;
      if (/\S/.test(c)) last = /[\w$]/.test(c) && /[\w$]$/.test(last) ? last + c : c;
    }
  };
  code(true, false);
  return out;
}
/** A line that starts a top-level function, class or const, and its name. */
const TOP_LEVEL = /^(?:export )?(?:default )?(?:async )?function\*? ([A-Za-z_$][\w$]*)|^(?:export )?(?:abstract )?class ([A-Za-z_$][\w$]*)|^(?:export )?const ([A-Za-z_$][\w$]*) = /;
/**
 * The names a file keeps beyond a request, as test/inMemoryState.test.ts finds them, but whatever
 * they hold: a module's const or let, a class field, a const or let at the top of a factory
 * (`registerX`, `createX`, `makeX`), or at the top of any other top-level function that hands
 * back a closure or an object (`return async (…) =>`, `return {`) or starts a timer at its top
 * (`startReconcileLoop`, `capLookups`): what those closures keep outlives the call. Each name a
 * declaration line makes (`let armed = false, asking = false;`).
 */
function longLivedNames(text: string): Set<string> {
  const out = new Set<string>();
  let within: { name: string; kind: 'function' | 'class' | 'const' } | undefined;
  /** A top-level function's own names, kept once it is seen to hand back a closure or start a timer. */
  let own: string[] = [], outlives = false;
  const flush = () => { if (outlives) for (const n of own) out.add(n); own = []; outlives = false; };
  for (const raw of text.split('\n')) {
    const top = TOP_LEVEL.exec(raw);
    if (top) { flush(); within = top[1] ? { name: top[1], kind: 'function' } : top[2] ? { name: top[2], kind: 'class' } : { name: top[3]!, kind: 'const' }; }
    const factory = within?.kind === 'function' && /^(?:register|create|make)[A-Z]/.test(within.name);
    const declared = /^(?:export )?(?:const|let) [A-Za-z_$]/.test(raw) || (factory && /^ {2}(?:const|let) [A-Za-z_$]/.test(raw)) ? declaredNames(raw) : [];
    const field = within?.kind === 'class' ? /^ {2}(?:(?:readonly|private|protected|public|static) )*(#?[A-Za-z_$][\w$]*)(?:\??: [^=;(]+)?(?: = |;)/.exec(raw)?.[1] : undefined;
    if (declared.length || field) for (const n of field ? [field] : declared) out.add(n);
    else if (within?.kind === 'function' && !factory) {
      if (/^ {2}(?:const|let) [A-Za-z_$]/.test(raw)) own.push(...declaredNames(raw));
      if (/^ {2}(?:return (?:async )?(?:\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|function\b|\{)|(?:const|let) [A-Za-z_$][\w$]* = (?:setInterval|setTimeout)\()/.test(raw)) outlives = true;
    }
  }
  flush();
  return out;
}
/** The text from the bracket at `open` to the one that closes it. */
function bracketed(text: string, open: number): string {
  const close = text[open] === '{' ? '}' : ')';
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++;
    else if (text[i] === close && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}
/**
 * The calls each file makes, by the name called, and those a `finally` block or `.finally(…)`
 * callback makes (`endRecheck(k)`, `deps.endRemoval(id)`): how a hold taken and let go through
 * functions of their own is let go, in whichever file the hold is.
 */
type CallsOf = { calls: ReadonlySet<string>; inFinally: ReadonlySet<string> };
function callsByFile(sources: string[]): CallsOf[] {
  const called = (code: string) => new Set([...code.matchAll(/(?<![\w$#])([A-Za-z_$][\w$]*)\s*\(/g)].map((r) => r[1]!));
  return sources.map((source) => {
    const text = blankTemplates(source);
    const inFinally = new Set<string>();
    for (const m of text.matchAll(/\bfinally\s*(\{|\()/g)) for (const n of called(bracketed(text, m.index! + m[0].length - 1))) inFinally.add(n);
    return { calls: called(text), inFinally };
  }).filter((f) => f.inFinally.size);
}
/**
 * Where a function is made with a name (an arrow given to a property or a const, a `function`, a
 * method), the name and where its body starts (at its `{`, or the arrow's expression to the end of
 * the line).
 */
const DEFINES = /(?<![\w$.#])([A-Za-z_$][\w$]*)\s*(?::|=)\s*(?:async\s+)?(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=;{}()]+)?=>\s*|\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\([^()]*\)[^{;]*(?=\{)|^[ \t]+(?:(?:async|static|private|public|protected)\s+)*(?!(?:if|for|while|switch|catch|function|return|with)\b)(#?[A-Za-z_$][\w$]*)\s*\([^()]*\)\s*(?::\s*[^{;]+)?(?=\{)/gm;
/**
 * The in-flight state a file writes by hand (CEILING.inFlightByHandInSrc), by name: a long-lived
 * name a `finally` block or `.finally(…)` callback lets go (`x.delete(`, `x = false|undefined|null`,
 * `this.#x = …` too), another file's Set or Map a `finally` lets go (`deps.inFlight.delete(`), one
 * whose count is taken down by one anywhere (`(x.get(k) ?? 1) - 1`, `x--`, `--x`, `x -= 1`), a
 * Map whose values hold a promise inside an object or an array (by its name, or `Map@line`), a
 * flag that guards work under way wherever it is let go (raised `= true`, lowered `= false` in a
 * `.then`, a `.catch` or a write's callback, and read by an `if (…) return;` that skips while it
 * is up; its declaration and a test hook `_reset…` aside), and a Map whose values carry a count
 * taken up and down by one (`{ n: number; … }`, `e.n++` then `--e.n`). And a Set or Map a
 * function takes after a look (`if (x.has(k)) return false; x.add(k);`) and another lets go
 * (`x.delete(k)`), the two called by a file that calls the second in a `finally` (`files`,
 * callsByFile: `startRecheck` and `endRecheck`); or that a function takes after a look and lets
 * go in a `.then` of its own.
 */
function inFlightByHand(source: string, files: readonly CallsOf[] = callsByFile([source])): string[] {
  // What the file's own code says: a script it holds as text (a template literal) is not its state.
  const text = blankTemplates(source);
  const names = longLivedNames(text);
  const found = new Set<string>();
  for (const m of text.matchAll(/\bfinally\s*(\{|\()/g)) {
    const body = bracketed(text, m.index! + m[0].length - 1);
    for (const r of body.matchAll(/(?<![\w$.])(?:this\.)?(#?[A-Za-z_$][\w$]*)(?:\.delete\(|\s*=\s*(?:false|undefined|null)\b)/g)) if (names.has(r[1]!)) found.add(r[1]!);
    // Another file's Set or Map, handed over (`deps.inFlight`) and let go here.
    for (const r of body.matchAll(/(?<![\w$.#])(?!this\.)([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\.delete\(/g)) found.add(`${r[1]}.${r[2]}`);
  }
  for (const r of text.matchAll(/(?<![\w$.])(?:this\.)?(#?[A-Za-z_$][\w$]*)\.get\([^()]*\)\s*\?\?\s*[01]\)\s*-\s*1\b/g)) if (names.has(r[1]!)) found.add(r[1]!);
  // A count of work under way, taken up and down by hand wherever it is (`x++`, then `x--`,
  // `--x` or `x -= 1`), in the code alone: strings and comments set aside.
  const bare = text.replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, '""').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  const ups = new Set([...bare.matchAll(/(?<![\w$.])(?:this\.)?(#?[A-Za-z_$][\w$]*)(?:\+\+|\s*\+=\s*1\b)|(?<![\w$.+])\+\+(?:this\.)?(#?[A-Za-z_$][\w$]*)/g)].map((r) => r[1] ?? r[2]));
  for (const r of bare.matchAll(/(?<![\w$.])(?:this\.)?(#?[A-Za-z_$][\w$]*)(?:--(?![-\w])|\s*-=\s*1\b)|(?<![\w$.-])--(?:this\.)?(#?[A-Za-z_$][\w$]*)/g)) {
    const n = r[1] ?? r[2]!;
    if (names.has(n) && ups.has(n)) found.add(n);
  }
  for (const m of text.matchAll(/\bMap</g)) {
    let depth = 1, i = m.index! + m[0].length, comma = -1;
    for (; i < text.length && depth; i++) {
      const c = text[i];
      if (c === '<') depth++;
      else if (c === '>' && text[i - 1] !== '=') depth--;
      else if (c === ',' && depth === 1 && comma < 0) comma = i;
    }
    const value = comma < 0 ? '' : text.slice(comma + 1, i - 1).trim();
    const before = text.slice(text.lastIndexOf('\n', m.index!) + 1, m.index!);
    const mapName = /(#?[A-Za-z_$][\w$]*)\??\s*(?::[^=]*)?(?:=\s*new\s+|:\s*)$/.exec(before)?.[1];
    // A count kept in each value, taken up and down by one by hand (classEditsUnderWay's `n`), on
    // a value read from this Map (`const e = m.get(k)`, then `e.n++` and `--e.n`).
    if (value.startsWith('{') && mapName && names.has(mapName)) {
      const read = [...bare.matchAll(new RegExp(String.raw`\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:this\.)?${mapName.replace(/[$]/g, '\\$&')}\.get\(`, 'g'))].map((r) => r[1]!);
      for (const p of read.length ? value.matchAll(/([A-Za-z_$][\w$]*)\??\s*:\s*number\b/g) : []) {
        const on = `(?:${read.join('|')})\\.${p[1]}\\b`;
        const up = new RegExp(String.raw`(?<![\w$.])${on}\s*(?:\+\+|\+=\s*1\b)|\+\+${on}`).test(bare);
        const down = new RegExp(String.raw`(?<![\w$.])${on}\s*(?:--(?![-\w])|-=\s*1\b)|--${on}`).test(bare);
        if (up && down) found.add(mapName);
      }
    }
    if (/^Promise\s*</.test(value) || value.startsWith('(') || !/\bPromise\s*</.test(value)) continue;
    found.add(mapName ?? `Map@${text.slice(0, m.index!).split('\n').length}`);
  }
  // A Set or Map taken after a look, in a function of its own (`startRecheck`), and let go in
  // another that is called in a `finally` where the first is called too (`endRecheck`); or let go
  // in a `.then` of the function that took it.
  const defs = [...text.matchAll(DEFINES)].map((d) => {
    const at = d.index! + d[0].length;
    const body = text[at] === '{' ? bracketed(text, at) : text.slice(at, (text.indexOf('\n', at) + 1 || text.length + 1) - 1);
    return { name: d[1] ?? d[2] ?? d[3]!, at, body };
  });
  /** The function made with a name closest round a place in the text. */
  const around = (i: number) => defs.filter((d) => d.at <= i && i < d.at + d.body.length).sort((x, y) => x.body.length - y.body.length)[0];
  const takers = new Map<string, Set<string>>();
  for (const r of text.matchAll(/(?<![\w$.])(?:this\.)?(#?[A-Za-z_$][\w$]*)\.has\(/g)) {
    const d = names.has(r[1]!) ? around(r.index!) : undefined;
    if (d && new RegExp(String.raw`(?<![\w$.#])(?:this\.)?${r[1]!.replace(/[$]/g, '\\$&')}\.(?:add|set)\(`).test(d.body)) takers.set(r[1]!, new Set([...(takers.get(r[1]!) ?? []), d.name]));
  }
  const lettingGo = (code: string) => [...code.matchAll(/(?<![\w$.])(?:this\.)?(#?[A-Za-z_$][\w$]*)\.delete\(/g)].map((r) => r[1]!);
  for (const d of defs) {
    for (const n of lettingGo(d.body)) if (files.some((f) => f.inFinally.has(d.name) && [...takers.get(n) ?? []].some((t) => f.calls.has(t)))) found.add(n);
  }
  for (const m of text.matchAll(/\.then\s*\(/g)) {
    const d = around(m.index!);
    for (const n of lettingGo(bracketed(text, m.index! + m[0].length - 1))) if (d && takers.get(n)?.has(d.name)) found.add(n);
  }
  // A flag that guards work under way: raised, lowered (not where it is declared, nor in a test
  // hook), and read by an `if (…) return;` that skips while it is up (`asking`, `#writing`).
  const code = bare.split('\n').filter((l) => !/^\s*(?:export )?function _[\w$]+/.test(l)).join('\n');
  const setTo = (v: 'true' | 'false') => new Set([...code.matchAll(new RegExp(String.raw`(?<![\w$.#])(this\.)?(#?[A-Za-z_$][\w$]*)\s*=\s*${v}\b`, 'g'))]
    .filter((r) => {
      const lead = code.slice(code.lastIndexOf('\n', r.index!) + 1, r.index!);
      // A class field (`#x = false;`, `closed = false;`) is declared, as is a `let` or `const`, however many it makes.
      if (r[2]!.startsWith('#') && !r[1]) return false;
      return !/^ {2}(?:(?:readonly|private|protected|public|static) )*$/.test(lead) && !/(?:\b(?:let|const|var)\s+|,\s*)$/.test(lead);
    })
    .map((r) => r[2]!));
  const raised = setTo('true'), lowered = setTo('false');
  const skipsWhile = new Set<string>();
  for (const m of code.matchAll(/\bif\s*\(/g)) {
    const cond = bracketed(code, m.index! + m[0].length - 1);
    if (!/^\s*return\s*;/.test(code.slice(m.index! + m[0].length - 1 + cond.length))) continue;
    for (const r of cond.matchAll(/(?<![\w$.#!])(?:this\.)?(#?[A-Za-z_$][\w$]*)(?![\w$(])/g)) skipsWhile.add(r[1]!);
  }
  for (const n of raised) if (names.has(n) && lowered.has(n) && skipsWhile.has(n)) found.add(n);
  return [...found];
}

/** Every .ts file under src/, outside src/util/ (where the coalescer itself keeps one). */
function srcFiles(dir = 'src'): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (join(dir, e.name) === join('src', 'util') ? [] : srcFiles(join(dir, e.name))) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

/** Every .ts file under src/api/, its folders included (HB-0874). */
function apiFiles(dir = 'src/api'): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? apiFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

/**
 * TypeScript source as code alone: types, comments and line breaks gone, by
 * esbuild's own parser, so a `//` in a string or a regex is kept and a call
 * named in a comment is not counted.
 */
function codeOf(source: string): string {
  return transformSync(source, { loader: 'ts', legalComments: 'none', minifyWhitespace: true }).code;
}

/**
 * The Store's methods that change something: each method of the Store class
 * in src/store/store.ts named for a write verb, or whose own code runs
 * WRITE_SQL. A method is cut from esbuild's printing of the class (a member
 * two spaces in, from its line to the next member's), then read as code alone.
 */
function storeWriteMethods(storeSource: string): string[] {
  const printed = transformSync(storeSource, { loader: 'ts', legalComments: 'none' }).code;
  const start = printed.indexOf('class Store {');
  const cls = printed.slice(start, printed.indexOf('\n}\n', start));
  const heads = [...cls.matchAll(/^ {2}(?:async |static |get |set )*\*?([a-zA-Z_]\w*)\(/gm)];
  const writes = new Set<string>();
  heads.forEach((m, i) => {
    const name = m[1]!;
    if (name === 'constructor' || STORE_READS.has(name)) return;
    const named = STORE_WRITE_VERBS.has(name.match(/^[a-z]+/)?.[0] ?? '');
    // Read alone, a private member it uses (#x) is renamed, being declared elsewhere in the class.
    const member = cls.slice(m.index, heads[i + 1]?.index ?? cls.length).replace(/#(?=[a-zA-Z_])/g, '_');
    if (named || WRITE_SQL.test(codeOf(`class M {${member}}`))) writes.add(name);
  });
  return [...writes];
}
/**
 * `registerRoutes` in src/api/routes.ts: its body's lines as written, and
 * its body as esbuild prints it (comments gone, two spaces per level, one
 * statement per line), cut from its first line to the `}` that ends it.
 */
function registerRoutesOf(source: string): { lines: number; printed: string[] } {
  const lines = source.split('\n');
  const start = lines.findIndex((l) => /^export async function registerRoutes\(/.test(l));
  const end = lines.findIndex((l, i) => i > start && l === '}');
  const printed = transformSync(source, { loader: 'ts', legalComments: 'none' }).code;
  const at = printed.indexOf('async function registerRoutes(');
  return { lines: start < 0 || end < 0 ? 0 : end - start - 1, printed: printed.slice(at, printed.indexOf('\n}\n', at)).split('\n') };
}
/** A declaration at the top of the body (two spaces in), and which of them are wiring (see rootDeclarations). */
const TOP_DECLARATION = /^ {2}(?:const|let|var|function|async function|class) /;
const WIRING = [/^ {2}const \w+ = (?:late\.fill\("\w+", )?create[A-Z]\w*\(/, /^ {2}const \{[^}]*\} = [\w.]+;$/, /^ {2}const ctx = /];
function rootDeclarations(printed: string[]): string[] {
  return printed.filter((l) => TOP_DECLARATION.test(l) && !WIRING.some((re) => re.test(l))).map((l) => l.trim().slice(0, 80));
}
/**
 * The names declared at the top of the body that a line above their
 * declaration uses: as a name, not a member (`.x`) or a key (`x:`), with
 * comments and string literals blanked first.
 */
function rootForwardRefs(printed: string[]): string[] {
  const body = printed.join('\n').replace(/\/\*[\s\S]*?\*\//g, '').split('\n')
    .map((l) => (/^\s*\/\//.test(l) ? '' : l.replace(/"(?:[^"\\\n]|\\.)*"/g, '""')));
  const declared = new Map<string, number>();
  body.forEach((l, i) => {
    const m = /^ {2}(?:const|let|var) (?:(\w+)|\{([^}]*)\})/.exec(l);
    if (!m) return;
    for (const n of m[1] ? [m[1]] : m[2]!.split(',').map((x) => x.trim().split(':').pop()!.trim()).filter(Boolean)) declared.set(n, i);
  });
  const out: string[] = [];
  for (const [n, at] of declared) {
    const use = new RegExp(`(?<![\\w$.])${n}(?![\\w$])(?!\\s*:(?!:))`);
    if (body.slice(0, at).some((l) => use.test(l))) out.push(n);
  }
  return out;
}
/** The ports registerRoutes names in its `latePorts<Later>({ name: true, … })` call. */
function latePortNames(source: string): string[] {
  const m = /latePorts<Later>\(\{([^}]*)\}\)/.exec(source);
  return m ? [...m[1]!.matchAll(/(\w+): true/g)].map((x) => x[1]!) : [];
}
function countAppCasts(text: string): number {
  return text.match(/\bapp\s+as\s+unknown\s+as\b/g)?.length ?? 0;
}

/**
 * The members of `export interface RuntimeProvider { … }`, comments aside:
 * each statement at its top level (a `;` outside braces, parentheses and
 * brackets), optional when its name carries a `?`.
 */
function providerMembers(source: string): Array<{ name: string; optional: boolean }> {
  const at = source.indexOf('export interface RuntimeProvider {');
  if (at < 0) return [];
  let i = source.indexOf('{', at) + 1;
  const start = i;
  for (let depth = 1; depth && i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') depth--;
  }
  const body = source.slice(start, i - 1).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const statements: string[] = [];
  let depth = 0, cur = '';
  for (const c of body) {
    if ('{(['.includes(c)) depth++;
    else if ('})]'.includes(c)) depth--;
    if (c === ';' && depth === 0) { statements.push(cur.trim()); cur = ''; } else cur += c;
  }
  return statements.filter(Boolean).map((m) => ({
    name: /^(?:readonly\s+)?([\w$]+)/.exec(m)?.[1] ?? m.slice(0, 40),
    optional: /^(?:readonly\s+)?[\w$]+\?\s*[:(<]/.test(m),
  }));
}

/** A spawn of the docker or podman CLI in a file's code (comments aside): its name, or a variable or option named for it. */
const DOCKER_SPAWN = /\b(?:spawn|spawnSync|execFile|execFileSync|execFileP)\((?:"(?:docker|podman)"|(?:docker|podman)\b|[\w$.]+\.(?:docker|podman)\b)/g;
function countDockerSpawns(text: string): number {
  return codeOf(text).match(DOCKER_SPAWN)?.length ?? 0;
}
/** The top-level commands, which run without the service and may reach anything (test/layers.test.ts). */
const TOP_LEVEL_COMMANDS = new Set([join('src', 'cli.ts'), join('src', 'doctor.ts')]);
/** Every .ts file under src/ outside src/providers/ and the top-level commands. */
function filesOutsideProviders(dir = 'src'): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return p === join('src', 'providers') ? [] : filesOutsideProviders(p);
    return e.name.endsWith('.ts') && !TOP_LEVEL_COMMANDS.has(p) ? [p] : [];
  });
}

const HOW = 'A ceiling in test/sizeRatchets.test.ts.';

describe('size ratchets', () => {
  it('counts each form it is meant to', () => {
    expect(countRoutes(`app.get('/a', h); app.post<{ Body: X }>('/b', h); app.delete('/c', h); this.app.getX`)).toBe(3);
    expect(countBodyCasts(`const b = req.body as { a: string }; const c = (req.body as X).y; req.bodyAs`)).toBe(2);
    expect(countInlineHandlers(`<button onclick="go()">x</button> '<i onchange=\\"f()\\">' el.onclick = f; json="x"`)).toBe(2);
    const writes = storeWriteMethods(read('src/store/store.ts'));
    for (const w of ['setAgentState', 'insertChannel', 'replaceChannelRow', 'deleteDiscordBot', 'upsertDiscordBot', 'transact', 'bindMemberIdentity', 'expireInvitesFor',
      'settleConnectionCleanup', 'settleDataSourceRemoval', 'connectionCleanupFailed', 'agentForCallToken']) expect(writes).toContain(w);
    for (const r of ['getChannelForAgent', 'listChannelsForAgent', 'findAgentUsingAccount', 'ownerPrefs', 'openBudgetPauses', 'spendAlertState', 'memberIdentities', 'rateCounts', 'rawDb', 'constructor']) expect(writes).not.toContain(r);
    expect(countStoreWrites(`store.setAgentState(a, 'X'); ctx.store.insertChannel({}); store?.transact(() => 1); store.getAgent(a); secrets.delete(r); pendingStore.create()`, writes)).toBe(3);
    // Comments aside, a // in a string or a regex kept; the database and members by name are reaches past the methods.
    expect(countStoreWrites(`// store.setAgentState(a)\n/* store.insertChannel({}) */ const u: string = 'http://x'; const re = /["']\\//; store.deleteChannelForAgent(a);`, writes)).toBe(1);
    expect(countStoreWrites(`adminAccounts(store.rawDb(), m); store['db'].prepare(q); ctx.store?.['db']; restore[0]; stores[1]`, writes)).toBe(3);
    expect(countRawContext([
      'export function registerXRoutes(app: A, ctx: RouteContext): void {',
      '  const { store, deps, trace } = ctx;',
      '  // store.getAgent(a) in a comment',
      '  const a = store.getAgent(id); snapshot(store, ids); ctx.store.listHosts(o); const t = deps.publicUrl;',
      '  const x = { store: other, deps: 1 }; other.store.get(); ctx.storeOf(a); const s = ctx.settings;',
      '}',
    ].join('\n'))).toBe(4);
    expect(countRawContext('function f(deps: D) { const { store } = deps; return store.getAgent(a); }')).toBe(0);
    expect(countRawContext('const { store: s, trace } = ctx; s.getAgent(a); s.setAgentState(a, x);')).toBe(2);
    expect(countPromiseMaps(`const a = new Map<string, Promise<Agent>>(); const b = new Map<number, Promise<void>>();
      const c = new Map<string, { p: Promise<X> }>(); const d = new Map<string, Array<Promise<void>>>(); const e = coalescer<Agent>();`)).toBe(2);
    expect(countPromiseMaps([
      'interface S { sweeping: Map<string, Promise<unknown>>; sizes: Map<string, number> }',
      'const m: Map<string, Promise<X>> = new Map<string, Promise<X>>();',
      'const f = (): Map<string, Promise<void>> => new Map();',
      'const g = new Map<\n  string,\n  Promise<Set<string> | undefined>\n>();',
      'const h = new Map<string, (x: number) => Promise<void>>(); const w = new WeakMap<object, Promise<X>>(); const r: ReadonlyMap<string, Promise<X>> = r0;',
    ].join('\n'))).toBe(4);
    expect(inFlightByHand([
      'const deleting = new Set<string>();',
      'let sweeping = false;',
      'const notState = new Set<string>();',
      'export function createThings() {',
      '  const held = new Map<string, number>();',
      '  const syncs = new Map<string, { again: boolean; done: Promise<void> }>();',
      '  const guard = underWay();',
      '  const go = async (id: string) => {',
      '    let local = false;',
      '    try { deleting.add(id); sweeping = true; local = true; } finally { deleting.delete(id); sweeping = false; local = false; }',
      '    const n = (held.get(id) ?? 1) - 1;',
      '    const leave = guard.tryEnter(id); try { notState.add(id); } finally { leave?.(); }',
      '  };',
      '}',
      'class Keeper {',
      '  #pending: Promise<void> | undefined;',
      '  readonly #reads = new Map<string, Array<Promise<void>>>();',
      '  readonly #plain = new Map<string, Promise<void>>();',
      '  go() { this.#pending = p.finally(() => { this.#pending = undefined; }); }',
      '}',
    ].join('\n')).sort()).toEqual(['#pending', '#reads', 'deleting', 'held', 'sweeping', 'syncs']);
    // A count taken up and down (comments, strings and flags aside), a guard a closure handed back
    // keeps, and another file's Set let go here (HB-1622 review).
    expect(inFlightByHand([
      'let running = 0;',
      'let fails = 3;',
      'const flags = ["--ids"]; // -- --ids',
      'export function search() { running++; const done = () => { running--; }; fails--; }',
      'export function capLookups(lookup: L, max = 4): L {',
      '  let waiting = 0;',
      '  return async (peer) => { waiting++; try { return await lookup(peer); } finally { waiting--; } };',
      '}',
      'export function startLoop(ms: number): NodeJS.Timeout {',
      '  let busy = false;',
      '  const tick = async () => { if (busy) return; busy = true; try { await go(); } finally { busy = false; } };',
      '  const timer = setInterval(tick, ms);',
      '  return timer;',
      '}',
      'export function once(): number {',
      '  let left = 3;',
      '  try { left -= 1; } finally { left = 0; }',
      '  return left;',
      '}',
      'export async function chat(deps: D, key: string) { deps.inFlight.add(key); try { await x(); } finally { deps.inFlight.delete(key); } }',
    ].join('\n')).sort()).toEqual(['busy', 'deps.inFlight', 'running', 'waiting']);
    // A flag that skips while its work is under way, let go in a `.then` and a `.catch` or in a
    // write's callback; a count kept in a Map's values; every name a declaration line makes; and
    // a script a file holds as text, which is not the file's state (HB-1622 review).
    expect(inFlightByHand([
      'export function watch(app: A): { arm(): void } {',
      '  let armed = false, asking = false;',
      '  app.addHook(async () => {',
      '    if (!armed || asking) return;',
      '    asking = true;',
      '    void look().then(() => { asking = false; }).catch(() => { asking = false; });',
      '  });',
      '  return { arm: () => { armed = true; } };',
      '}',
      'class Outbox {',
      '  #writing = false;',
      '  #shut = false;',
      '  closed = false;',
      '  pump(): void {',
      '    if (this.#writing || this.#shut || this.closed) return;',
      '    this.#writing = true;',
      '    this.to.write(b, (err) => { this.#writing = false; this.pump(); });',
      '  }',
      '  shut(): void { this.#shut = true; this.closed = true; }',
      '}',
      'export function createEdits() {',
      '  const editsUnderWay = new Map<string, { n: number; idle: Array<() => void> }>();',
      '  const failures = new Map<string, { n: number; until: number }>();',
      '  const begun = (id: string) => { const e = editsUnderWay.get(id) ?? { n: 0, idle: [] }; e.n++; editsUnderWay.set(id, e); };',
      '  const ended = (id: string) => { const e = editsUnderWay.get(id); if (!e || --e.n > 0) return; editsUnderWay.delete(id); };',
      '  const missed = (k: string) => { const f = failures.get(k); if (f) f.n++; };',
      '}',
      'let saidOnce = false;',
      'let paused = false;',
      'export function note(): void { if (saidOnce) return; saidOnce = true; }',
      'export function ask(): R { if (paused) return { ok: false }; return go(); }',
      'export function pause(on: boolean): void { if (on) paused = true; else paused = false; }',
      'export function _resetNote(): void { saidOnce = false; }',
      'const SCRIPT = `',
      'let running = 0, busy = false;',
      'const go = () => { if (busy) return; busy = true; running++; done(() => { busy = false; running--; }); };',
      '${String(/`/.test(x))} and ${`${busy}`}`;',
    ].join('\n')).sort()).toEqual(['#writing', 'asking', 'editsUnderWay']);
    // A Set taken after a look and let go through functions of its own, the second called in a
    // `finally` of a file that calls the first, this one or another; or let go in a `.then` of the
    // function that took it after a look (HB-1622 review).
    const bots = [
      'const copies = new Set<string>();',
      'export function beginCopy(f: string): boolean { if (copies.has(f)) return false; copies.add(f); return true; }',
      'export function endCopy(f: string): void { copies.delete(f); }',
      'export function createBots() {',
      '  const rechecks = new Set<string>();',
      '  const removing = new Set<string>();',
      '  const seen = new Set<string>();',
      '  const kept = new Map<string, number>();',
      '  const loads = new Set<string>();',
      '  const slow = new Map<string, number>();',
      '  return {',
      '    startRecheck: (id: string) => {',
      '      if (rechecks.has(id)) return false;',
      '      rechecks.add(id);',
      '      return true;',
      '    },',
      '    endRecheck: (id: string) => { rechecks.delete(id); },',
      '    beginRemoval: (id) => { if (removing.has(id)) return false; removing.add(id); return true; },',
      '    endRemoval: (id) => removing.delete(id),',
      '    see: (id: string) => { if (!seen.has(id)) seen.add(id); },',
      '    forget: (id: string) => { seen.delete(id); },',
      '    keep: (k: string) => { kept.set(k, 1); },',
      '    drop: (k: string) => { kept.delete(k); },',
      '    load: (k: string) => { if (loads.has(k)) return; loads.add(k); void fetchIt(k).then(() => { loads.delete(k); }); },',
      '    look: (k: string) => { if ((slow.get(k) ?? 0) > now()) return; void fetchIt(k).then(() => slow.delete(k), () => slow.set(k, now())); },',
      '  };',
      '}',
      'class Door {',
      '  #open = new Set<string>();',
      '  begin(k: string): boolean { if (this.#open.has(k)) return false; this.#open.add(k); return true; }',
      '  stop(k: string): void { this.#open.delete(k); }',
      '}',
      'export async function copy(f: string) { if (!beginCopy(f)) return; try { await go(); } finally { endCopy(f); } }',
    ].join('\n');
    const callers = callsByFile([
      bots,
      'export async function recheck(b: B, id: string) { if (!b.startRecheck(id)) return; try { await go(); } finally { b.endRecheck(id); } }',
      'export async function remove(deps: D, id: string) { if (!deps.beginRemoval(id)) return; try { await go(); } finally { deps.endRemoval(id); } }',
      'export async function tidy(b: B, id: string) { try { await go(); } finally { b.forget(id); } }',
      'export async function hold(b: B, k: string) { b.keep(k); try { await go(); } finally { b.drop(k); } }',
      'export async function enter(d: Door, k: string) { if (!d.begin(k)) return; try { await go(); } finally { d.stop(k); } }',
    ]);
    expect(inFlightByHand(bots, callers).sort()).toEqual(['#open', 'copies', 'loads', 'rechecks', 'removing']);
    // Alone, a file sees the ends its own `finally` blocks call.
    expect(inFlightByHand(bots).sort()).toEqual(['copies', 'loads']);
    expect(declaredNames('  let armed = false, asking = new Map<string, [number, string]>(), seen = f(a, b);')).toEqual(['armed', 'asking', 'seen']);
    expect(blankTemplates('const a = `x\n${f(`y`, /`/)}`; const b = 1; // `')).toBe(`const a = \` \n${' '.repeat(14)}\`; const b = 1; // \``);
    expect(providerMembers([
      'export interface RuntimeProvider {',
      '  readonly key: string;',
      '  /** a comment: x?(y): z; */',
      '  readonly image?: string;',
      '  start(ref: string): Promise<void>;',
      '  jail?(opts: { a: string; b?: number }): Promise<{ c: string; d?: string }>;',
      '  // probe?(): void;',
      '  readonly images?: ImageBuilds;',
      '}',
      'export interface Other { x?: string; }',
    ].join('\n'))).toEqual([
      { name: 'key', optional: false }, { name: 'image', optional: true }, { name: 'start', optional: false },
      { name: 'jail', optional: true }, { name: 'images', optional: true },
    ]);
    expect(countDockerSpawns([
      `spawn('docker', ['ps']); spawn(docker, args); execFileP(opts.docker ?? 'docker', ['rm']);`,
      `execFileSync("podman", []); spawn(this.docker, a); execFile(\n  'docker',\n  ['info'],\n);`,
      `// spawn('docker', ['ps'])`,
      `spawn('git', []); spawn(dockerBin, []); spawn('bash', ['docker']); spawnDocker('x');`,
    ].join('\n'))).toBe(6);
  });

  it('follows the store and deps however a route takes them (HB-1621)', () => {
    const writes = storeWriteMethods(read('src/store/store.ts'));
    // Each form a route could take them by, and what it counts: every use of a name that holds one.
    const forms: Array<[string, number]> = [
      ['const { settings: { models }, store } = ctx; store.setA(); store.setB();', 2],
      ['const { store } = ctx; const s = store; s.a(); s.b(); s.c();', 4],
      ['const c = ctx; c.store.x();', 1],
      ["ctx['store'].x(); ctx[key].y(); ctx?.['deps'];", 3],
      ['const { trace, ...more } = ctx; more.store.x(); more.deps.y;', 2],
      ['const c2 = { ...ctx }; c2.store.x(); const c3 = { a: 1, ...c2 }; c3.deps.y;', 2],
      ["const { 'store': s, ['deps']: d, [k]: any } = ctx; s.x(); d.y; any.z;", 3],
      ['const { store } = ctx, y = 1; store.x();', 1],
      ['const { store } = ctx; const v = ok ? store : other; v.x();', 2],
      ['const { store } = ctx; const w = a ?? (ok ? other : (store)); w.x(); const { store: { x } } = { store: 1 }; x;', 2],
      ['let s; s = store; const { store } = ctx; s.a(); s.b(); const t = (ctx).store; t.c(); function g({ store: q = ctx.deps }) { q.d(); }', 7],
      ['function registerY(app: A, c: RouteContext) { c.store.x(); const { deps } = c; deps.y; }', 2],
      ['function registerZ(app: A, { store, deps: d }: RouteContext) { store.x(); d.y; }', 2],
      ["function helper(c: Pick<RouteContext, 'store'>, s: Readonly<Store>) { c.store.getAgent(a); s.getAgent(a); }", 1],
      // A part taken out counts once, where it is taken.
      ['const { store: { getAgent }, deps } = ctx; getAgent(a); const { publicUrl } = deps; publicUrl; const u = deps.publicUrl ?? x; u; u;', 3],
      // A word in a string, a template's text or a regex is not a use; a spread, a division and a shorthand key are.
      ["const { store } = ctx; const a = store.getAgent(id); a.name; const m = 'no-store'; f(`${store.x()} store`); g(...store.list());", 3],
      ['const re = /store/g; const { store } = ctx; const q = a / store.size / 2; f({ store });', 2],
    ];
    for (const [code, n] of forms) expect(countRawContext(code), code).toBe(n);
    const writing: Array<[string, number]> = [
      ['const { store } = ctx; const s = store; s.setAgentState(a, x); s.getAgent(a); s.insertChannel({}); s.transact(() => 1);', 3],
      ['const { store: db } = deps; db.setAgentState(a, x); const d2 = ok ? ctx.store : other; d2?.insertChannel({}); x.db.setAgentState(a);', 2],
      ['function f({ store: s }: D) { s.setAgentState(a, x); } const m = "store.setAgentState(a)";', 1],
      ['const { store: { db }, deps: { store: inner } } = ctx; db.setAgentState(a); inner.setAgentState(a);', 1],
      ["const { 'store': s } = deps; s.setAgentState(a); const { ['store']: t } = deps; t.insertChannel({});", 2],
      ["function save(s: Pick<Store, 'setAgentState'>) { s.setAgentState(a, x); }", 1],
      ['let kept: Store | undefined; function keep(db: Store) { kept = db; db.setAgentState(a, x); } kept?.insertChannel({}); kept.getAgent(a); x.kept.transact();', 2],
    ];
    for (const [code, n] of writing) expect(countStoreWrites(code, writes), code).toBe(n);
  });

  it('counts copies of a shell function as it means to (HB-1634)', () => {
    const a = 'f() {\n  echo one\n}\ng() { :; }\nh() {\n  echo h\n}\n';
    const b = 'f() {\n    echo one\n}\ng() { :; }\nh() {\n  echo other\n}\n  inner() {\n    x\n  }\n';
    const c = 'g() { :; }\n  inner() {\n    x\n  }\nconst systemd = (t, ver) => {}\n';
    expect(shellCopies({ a, b, c })).toEqual({ extra: 4, copied: ['f', 'g', 'inner'] });   // f once, g twice, inner once; h differs
    expect(shellCopies({ a, c: c + 'const systemd = (t, ver) => {}\n' }).extra).toBe(2);   // g, and the second reader
  });

  it('install.sh and scripts/ keep no more copies of a shell function than their ceiling, each for a reason (HB-1634)', () => {
    const files = ['install.sh', ...readdirSync('scripts').filter((f) => f.endsWith('.sh')).sort().map((f) => `scripts/${f}`)];
    const { extra, copied } = shellCopies(Object.fromEntries(files.map((f) => [f, read(f)])));
    for (const name of copied) {
      expect(KEPT_COPIES[name], `${HOW} ${name} is defined, the same, in more than one script: put it in a file they both read (scripts/service-env.sh, upgrade-helpers.sh, follow-tries.sh, backup-owner.sh), or say in KEPT_COPIES why it cannot be`).toBeTruthy();
    }
    for (const name of Object.keys(KEPT_COPIES)) {
      expect(copied, `${HOW} ${name} is in KEPT_COPIES but no longer the same in each file that defines it (make the copies equal again), or in one file only (take it out of KEPT_COPIES)`).toContain(name);
    }
    expect(extra, `${HOW} A helper two scripts need is one copy in a file both read (shellFunctionCopies).`).toBeLessThanOrEqual(CEILING.shellFunctionCopies);
    // Fewer can mean a kept copy that is no longer the same as the others: one
    // copy of three changed counts one less, and its name stays in `copied`.
    expect(extra, `${HOW} Fewer copies of shell functions (${extra}, the ceiling says ${CEILING.shellFunctionCopies}). `
      + `If a helper moved into a file the scripts share, lower shellFunctionCopies to ${extra}. If not, a copy kept in KEPT_COPIES has drifted from the others `
      + `or was removed: compare each name's copies (test/driftGuards.test.ts and test/scriptsFollow.test.ts hold most of them equal) and make them the same again.`).toBe(CEILING.shellFunctionCopies);
  });

  it('counts the real-clock waits of tests as it means to (HB-1631)', () => {
    expect(countWallBudgets([
      'expect(Date.now() - t0).toBeLessThan(1500);',
      "expect(performance.now() - t0, 'masking').toBeLessThanOrEqual(3000);",
      'const took = Date.now() - start; expect(took, `${took} ms`).toBeLessThan(2000);',
      'const timed = (f) => { const t = performance.now(); f(); return { ms: performance.now() - t }; }; expect(r.ms).toBeLessThan(4_000);',
      'expect(cpuMs(() => mask(text), 250)).toBeLessThan(250); expect(list.length).toBeLessThan(9_000); expect(Date.now() - t0).toBeGreaterThan(100);',
    ].join('\n'))).toBe(4);
    expect(countFixedSleeps([
      'await new Promise((r) => setTimeout(r, 900));',
      'await new Promise<void>((resolve) => setTimeout(resolve, 1_100)); await sleepMs(300);',
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);",
      'await new Promise((r) => setTimeout(r, 0)); await tick(5); await wait(other);',
      'for (let i = 0; i < 120 && alive(); i++) await new Promise((r) => setTimeout(r, 25));',
      'while (!done()) await sleep(100);',
    ].join('\n'))).toBe(4);
    expect(countSilentWaits([
      'const until = async (ok: () => boolean, ms = 3000) => { for (const t0 = Date.now(); !ok() && Date.now() - t0 < ms;) await new Promise((r) => setTimeout(r, 20)); };',
      'async function settle(cond: () => boolean, rounds = 5000): Promise<void> {',
      '  for (let i = 0; i < rounds && !cond(); i++) await new Promise((r) => setImmediate(r));',
      '  expect(cond()).toBe(true);',
      '}',
      'const w = { calls: async () => { for (let i = 0; i < 100 && !seen(); i++) await tick(); return read(); } };',
      "const named = async (ok: () => boolean) => { for (let n = 0; n < 300; n++) { if (ok()) return; await tick(); } throw new Error('x'); };",
      "const said = async (f: string) => { for (let i = 0; i < 400 && !pidOf(f); i++) await tick(); expect(pidOf(f), 'the call began').toBeGreaterThan(0); };",
      'const ticks = async (n: number, done: () => boolean) => { for (let i = 0; i < n && !done(); i++) await vi.advanceTimersByTimeAsync(20); };',
      'const each = async () => { for (const f of files) await check(f); };',
      'async function cpuMsOf(prepare: () => Promise<() => Promise<unknown>>, budget: number) { let best = Infinity; for (let i = 0; i < 3 && !(best < budget); i++) { const call = await prepare(); await call(); } return best; }',
    ].join('\n'))).toBe(3);
  });

  it('test/ has no more waits that end quietly at their limit than its ceiling (HB-1631)', () => {
    const where = testFiles().map((f) => [f, countSilentWaits(read(f))] as const).filter(([, k]) => k > 0);
    const n = where.reduce((sum, [, k]) => sum + k, 0);
    expect(n, `${HOW} A test's wait ends quietly at its limit, and the test goes on as if it were over: wait with until(what, ok) (test/helpers/until.ts), which fails saying what it waited for. In: ${where.map(([f, k]) => `${k} ${f}`).join(', ')}`)
      .toBeLessThanOrEqual(CEILING.silentWaitsInTests);
    expect(n, `${HOW} Quiet waits replaced: lower silentWaitsInTests to ${n}.`).toBe(CEILING.silentWaitsInTests);
  });

  it('test/ asserts no more wall-clock budgets, and sleeps no more fixed times, than its ceilings (HB-1631)', () => {
    const files = testFiles();
    expect(files).toContain(join('test', 'opsAgent.test.ts'));
    expect(files).not.toContain(join('test', 'sizeRatchets.test.ts'));
    const where = (count: (t: string) => number) => files.map((f) => [f, count(read(f))] as const).filter(([, k]) => k > 0).sort((a, b) => b[1] - a[1]);
    const budgets = where(countWallBudgets), sleeps = where(countFixedSleeps);
    const total = (l: ReadonlyArray<readonly [string, number]>) => l.reduce((sum, [, k]) => sum + k, 0);
    const top = (l: ReadonlyArray<readonly [string, number]>) => l.slice(0, 8).map(([f, k]) => `${k} ${f}`).join(', ');
    const b = total(budgets), s = total(sleeps);
    expect(b, `${HOW} A test asserted how long something took on the wall clock, which a loaded machine stretches (CI's runner is this machine, at load 40 to 80). Wait for the event itself; measure a speed in CPU time (cpuMs, test/helpers/cpuTime.ts); work a date out on a fixed clock (midMonthClock, test/helpers/clock.ts). Most now: ${top(budgets)}`)
      .toBeLessThanOrEqual(CEILING.wallBudgetsInTests);
    expect(b, `${HOW} Wall-clock budgets replaced: lower wallBudgetsInTests to ${b}.`).toBe(CEILING.wallBudgetsInTests);
    expect(s, `${HOW} A test sleeps a fixed time and assumes something has happened by then. Wait for it instead: its promise, a socket's 'close', a file or a line appearing, or an until-loop on one line that the test's own timeout bounds. Most now: ${top(sleeps)}`)
      .toBeLessThanOrEqual(CEILING.fixedSleepsInTests);
    expect(s, `${HOW} Fixed sleeps replaced: lower fixedSleepsInTests to ${s}.`).toBe(CEILING.fixedSleepsInTests);
  });

  it('reads registerRoutes as its rules mean (HB-1619)', () => {
    const src = [
      'export async function registerRoutes(app: A, deps: D): Promise<H> {',
      '  // a comment, and a string naming later',
      '  const early = createEarly({ later: () => later.go(), note: "later" });',
      '  const { go } = early.part;',
      '  const cache = new Map<string, number>();',
      '  const helper = (x: number) => x + 1;',
      '  const later = createLater({ early, helper, key: early.later });',
      '  const ctx: Ctx = { early, later };',
      '  return { stop: () => cache.clear() };',
      '}',
    ].join('\n');
    const { lines, printed } = registerRoutesOf(src);
    expect(lines).toBe(8);
    expect(rootDeclarations(printed)).toEqual(['const cache = /* @__PURE__ */ new Map();', 'const helper = (x) => x + 1;']);
    expect(rootForwardRefs(printed)).toEqual(['later']);
    expect(countAppCasts('(app as unknown as { x?: 1 }).x = 1; const h = app as unknown as {}; (b as unknown as C)')).toBe(2);
    expect(latePortNames('  const late = latePorts<Later>({\n    lifecycle: true, settings: true,\n    opsCtx: true,\n  });')).toEqual(['lifecycle', 'settings', 'opsCtx']);
  });

  it('reads every file src/api/routes.ts imports, in the folders of src/api/ too (HB-0874)', () => {
    const scanned = new Set(apiFiles());
    const imported = [...read('src/api/routes.ts').matchAll(/from '\.\/([\w/]+)\.js'/g)].map((m) => join('src/api', `${m[1]}.ts`));
    expect(imported.length).toBeGreaterThan(30);
    expect(imported.filter((f) => !scanned.has(f))).toEqual([]);
  });

  it('src/api/routes.ts registers no more routes than its ceiling', () => {
    const n = countRoutes(read('src/api/routes.ts'));
    expect(n, `${HOW} Put a new route in a feature file (registerXRoutes(app, ctx: RouteContext), the pattern of src/api/agents/inspectRoutes.ts), not in registerRoutes.`)
      .toBeLessThanOrEqual(CEILING.routesInRoutesTs);
    expect(n, `${HOW} Routes moved out: lower routesInRoutesTs to ${n}.`).toBe(CEILING.routesInRoutesTs);
  });

  it('src/api/ casts no more request bodies than its ceiling', () => {
    const n = apiFiles().reduce((sum, f) => sum + countBodyCasts(read(f)), 0);
    expect(n, `${HOW} Parse the body with a zod schema (zodMessage in src/api/routeContext.ts words the error).`)
      .toBeLessThanOrEqual(CEILING.bodyCastsInApi);
    expect(n, `${HOW} Casts replaced: lower bodyCastsInApi to ${n}.`).toBe(CEILING.bodyCastsInApi);
  });

  it('src/api/ makes no more store writes than its ceiling (HB-1621)', () => {
    const writes = storeWriteMethods(read('src/store/store.ts'));
    const perFile = apiFiles().map((f) => [f, countStoreWrites(read(f), writes)] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
    const n = perFile.reduce((sum, [, k]) => sum + k, 0);
    const where = perFile.map(([f, k]) => `${k} ${f}`).join(', ');
    expect(n, `${HOW} A change of state belongs to the feature's service in src/orchestrator/ (an operation the route asks, under the agent's reservation when it has more than one step), not to a route handler. Now: ${where}`)
      .toBeLessThanOrEqual(CEILING.storeWritesInApi);
    expect(n, `${HOW} Store writes moved out of src/api/: lower storeWritesInApi to ${n}. Now: ${where}`).toBe(CEILING.storeWritesInApi);
  });

  it('routes reach the raw store and deps on the RouteContext no more than its ceiling (HB-1621)', () => {
    const perFile = apiFiles().filter((f) => f !== join('src', 'api', 'routes.ts'))
      .map((f) => [f, countRawContext(read(f))] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
    const n = perFile.reduce((sum, [, k]) => sum + k, 0);
    const where = perFile.slice(0, 10).map(([f, k]) => `${k} ${f}`).join(', ');
    expect(n, `${HOW} A route used the raw store or deps from the RouteContext. Ask the feature's service (ctx.<service>) for what the route needs, or add an operation there that reads or changes the store. Most now: ${where}`)
      .toBeLessThanOrEqual(CEILING.rawContextInRoutes);
    expect(n, `${HOW} Fewer reaches past the services: lower rawContextInRoutes to ${n}. Most now: ${where}`).toBe(CEILING.rawContextInRoutes);
  });

  it('src/ keeps no more Maps of promises than its ceiling (HB-1622)', () => {
    const files = srcFiles();
    expect(files).toContain(join('src', 'orchestrator', 'lifecycle', 'rebuildQueue.ts'));
    expect(files.some((f) => f.startsWith(join('src', 'util')))).toBe(false);
    const n = files.reduce((sum, f) => sum + countPromiseMaps(read(f)), 0);
    expect(n, [
      `${HOW} A Map<…, Promise<…>> was added.`,
      'A run under way per key that everyone asking meanwhile shares is a coalescer() (src/util/queues.ts): it forgets the run as it settles, and only if it is still the key\'s.',
      'A memo of promises kept for one call inside one function is fine but counted: hand the one memo down (as sharedConfigCheck hands `seen` to sharedAppConflicts) rather than declaring another, or keep the settled values instead of the promises.',
    ].join('\n')).toBeLessThanOrEqual(CEILING.promiseMapsInSrc);
    expect(n, `${HOW} Maps of promises gone: lower promiseMapsInSrc to ${n}.`).toBe(CEILING.promiseMapsInSrc);
  });

  it('src/ writes no more in-flight state by hand than its ceiling (HB-1622)', () => {
    const files = callsByFile(srcFiles().map(read));
    const found = srcFiles().flatMap((f) => inFlightByHand(read(f), files).map((name) => `${f} ${name}`));
    expect(found.length, [
      `${HOW} In-flight state was written by hand: ${found.join(', ')}`,
      'Use the helper of src/util/queues.ts for the problem: underWay() to refuse or skip while the work runs (tryEnter; no key: a pass at a time) or for holds others ask about (enter, whileHeld);',
      'coalescer() for one run shared by everyone asking meanwhile (with `about`, only by those asking for the same thing); rounds() for one more round for asks made meanwhile;',
      'cachedReads() for a read shared and kept a while; keyedLock() for turns one at a time; revisions() for newest wins.',
    ].join('\n')).toBeLessThanOrEqual(CEILING.inFlightByHandInSrc);
    expect(found.length, `${HOW} In-flight state moved onto the helpers: lower inFlightByHandInSrc to ${found.length}. Left: ${found.join(', ')}`).toBe(CEILING.inFlightByHandInSrc);
  });

  it('registerRoutes is no longer than its ceiling, and declares no more than its ceiling besides wiring (HB-1619)', () => {
    const { lines, printed } = registerRoutesOf(read('src/api/routes.ts'));
    expect(lines, `${HOW} registerRoutes builds the services and registers the route files: a feature's rules, caches and timers are its service's, in src/orchestrator/.`)
      .toBeLessThanOrEqual(CEILING.registerRoutesLines);
    expect(lines, `${HOW} registerRoutes is shorter: lower registerRoutesLines to ${lines}.`).toBe(CEILING.registerRoutesLines);
    const decls = rootDeclarations(printed);
    expect(decls.length, `${HOW} A helper, a Map, a constant or a deps object at the top of registerRoutes belongs to a service (src/orchestrator/), which the root only builds. Now: ${decls.join(' | ')}`)
      .toBeLessThanOrEqual(CEILING.rootDeclarations);
    expect(decls.length, `${HOW} Declarations moved out of registerRoutes: lower rootDeclarations to ${decls.length}.`).toBe(CEILING.rootDeclarations);
  });

  it('registerRoutes has no more named ports than its ceiling (HB-1619)', () => {
    const names = latePortNames(read('src/api/routes.ts'));
    expect(names.length).toBeGreaterThan(0);
    expect(names.length, `${HOW} A new named port is a new cycle of the wiring: build the service it reaches first, or give the rule to the service that owns it. Now: ${names.join(', ')}`)
      .toBeLessThanOrEqual(CEILING.rootLatePorts);
    expect(names.length, `${HOW} Fewer named ports: lower rootLatePorts to ${names.length}. Now: ${names.join(', ')}`).toBe(CEILING.rootLatePorts);
  });

  it('registerRoutes names no more consts above their declaration than its ceiling (HB-1619)', () => {
    const names = rootForwardRefs(registerRoutesOf(read('src/api/routes.ts')).printed);
    expect(names.length, `${HOW} A service built with a function that reads a const declared further down throws at boot if it calls it while it is built. Build the leaf services first; pass a real cycle as a named port (latePorts in src/api/routes.ts). Now: ${names.join(', ')}`)
      .toBeLessThanOrEqual(CEILING.rootForwardRefs);
    expect(names.length, `${HOW} Fewer names used above their declaration: lower rootForwardRefs to ${names.length}. Now: ${names.join(', ')}`).toBe(CEILING.rootForwardRefs);
  });

  it('src/api/ stashes no more values on Fastify\'s instance than its ceiling (HB-1619)', () => {
    const perFile = apiFiles().map((f) => [f, countAppCasts(read(f))] as const).filter(([, n]) => n > 0);
    const n = perFile.reduce((sum, [, k]) => sum + k, 0);
    const where = perFile.map(([f, k]) => `${k} ${f}`).join(', ');
    expect(n, `${HOW} Pass the value to the code that needs it (a service's deps, the RouteContext, or the handle registerRoutes returns), not on the app. Now: ${where}`)
      .toBeLessThanOrEqual(CEILING.appCastsInApi);
    expect(n, `${HOW} Casts removed: lower appCastsInApi to ${n}. Now: ${where}`).toBe(CEILING.appCastsInApi);
  });

  it('RuntimeProvider has no more optional members than its ceiling (HB-1629)', () => {
    const members = providerMembers(read('src/providers/provider.ts'));
    expect(members.length).toBeGreaterThan(20);
    const optional = members.filter((m) => m.optional).map((m) => m.name);
    expect(optional.length, [
      `${HOW} An optional member was added to RuntimeProvider (src/providers/provider.ts).`,
      'What every provider does is a required member (MockProvider and the test fakes do it too).',
      'What only some providers can do belongs to one of the named capabilities (files, images, agentBrowsers…), which a provider has whole or not: add the method there, or add a capability when none fits.',
      `Now: ${optional.join(', ')}`,
    ].join('\n')).toBeLessThanOrEqual(CEILING.optionalProviderMembers);
    expect(optional.length, `${HOW} Optional members gone: lower optionalProviderMembers to ${optional.length}. Now: ${optional.join(', ')}`).toBe(CEILING.optionalProviderMembers);
  });

  it('src/ starts the docker CLI outside src/providers/ no more than its ceiling (HB-1629)', () => {
    const files = filesOutsideProviders();
    expect(files).toContain(join('src', 'orchestrator', 'machines', 'imageRecipe.ts'));
    expect(files.some((f) => f.startsWith(join('src', 'providers')) || TOP_LEVEL_COMMANDS.has(f))).toBe(false);
    const perFile = files.map((f) => [f, countDockerSpawns(read(f))] as const).filter(([, n]) => n > 0);
    const n = perFile.reduce((sum, [, k]) => sum + k, 0);
    const where = perFile.map(([f, k]) => `${k} ${f}`).join(', ');
    expect(n, `${HOW} Docker is run by the provider: an operation on images or containers is a call of the machine's provider (src/providers/), whose docker client knows the machine's address, or a function of src/providers/ (imageCopy.ts, derivedBuild.ts, imageProbe.ts), not a spawn of docker here. Now: ${where}`)
      .toBeLessThanOrEqual(CEILING.dockerSpawnsOutsideProviders);
    expect(n, `${HOW} Docker spawns moved behind the provider: lower dockerSpawnsOutsideProviders to ${n}. Now: ${where}`).toBe(CEILING.dockerSpawnsOutsideProviders);
  });

  it('web/index.html has no more inline handlers than its ceiling', () => {
    const n = countInlineHandlers(readPage('web/index.html'));
    expect(n, `${HOW} Inline handlers keep 'unsafe-inline' in the page's script policy (HB-0812); name an action with data-on-<event> (onAction() in a script).`)
      .toBeLessThanOrEqual(CEILING.inlineHandlersInPage);
    expect(n, `${HOW} Handlers replaced: lower inlineHandlersInPage to ${n}.`).toBe(CEILING.inlineHandlersInPage);
  });

  it('scripts/ui-clickthrough.mjs holds no more scenarios than its ceiling (HB-1627)', () => {
    const n = read('scripts/ui-clickthrough.mjs').match(/^    [A-Za-z0-9_]+: async/gm)?.length ?? 0;
    expect(n, `${HOW} A scenario goes in a file of scripts/ui/, listed in UI_FILES (scripts/ui-clickthrough.mjs).`)
      .toBeLessThanOrEqual(CEILING.scenariosInHarness);
    expect(n, `${HOW} Scenarios moved out of the harness: lower scenariosInHarness to ${n}.`).toBe(CEILING.scenariosInHarness);
  });

  it('no file of scripts/ui/ is longer than its ceiling (HB-1627)', () => {
    const sizes = readdirSync('scripts/ui').filter((f) => f.endsWith('.js'))
      .map((f) => [f, read(join('scripts/ui', f)).match(/\n/g)?.length ?? 0] as const).sort((a, b) => b[1] - a[1]);
    const [file, n] = sizes[0] ?? ['', 0];
    expect(n, `${HOW} scripts/ui/${file} is the longest: a new scenario goes in a shorter file, or a new one listed in UI_FILES (scripts/ui-clickthrough.mjs).`)
      .toBeLessThanOrEqual(CEILING.longestUiFileLines);
    expect(n, `${HOW} The longest file of scripts/ui/ (${file}) is shorter: lower longestUiFileLines to ${n}.`).toBe(CEILING.longestUiFileLines);
  });
});
