import { areaBuilders, routeModule, routesPath, runtimeNode, walkRuntime } from './helpers/routeBuilders.js';
import { describe, expect, it, onTestFinished } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { parseAst } from 'vite';
import type { Node } from '@oxc-project/types';
import { transformSync } from 'esbuild';
import { readPage } from '../scripts/page-source.mjs';
import { derivedDockerArgvOrigins } from './helpers/derivedDockerArgv.js';
import { countWholeStoreDeps } from './helpers/wholeStoreDeps.js';
import { countRawContext, countStoreWrites, projectStoreWrites, tokensOf } from './helpers/routeReach.js';
import { sourceFiles } from './helpers/importCycles.js';
import { countTestWorldCopies } from './helpers/testWorldCopies.js';

/**
 * Ceilings that keep the restructuring from losing ground (HB-0804). Each
 * count may only fall. The test fails above its ceiling, and also below it:
 * the pull request that lowers a count records the new ceiling here, so
 * nothing can creep back.
 */
const CEILING = {
  /** HB-1667. Command method replacements, spies and answer edits, including named answers. Capability reads in tests share a fixture while other provider operations run normally. */
  mockCommandAnswers: 1065, // 1046 since the tests that price made-up transcripts answer through one helper (usagePass, test/helpers/transcriptRows.ts). 1047 since the practice tests answer through one helper (trial, test/skillTrials.test.ts). 1045 since the usage pass tests in test/usage.test.ts sample through one (sampledAgent). 1064 since the tests of the 2026-12-27 audit's fixes give their agents answers of their own: a real gog's (HB-2116), files written meanwhile (HB-2111), a group's rules (HB-2140). 4 since the App's settings and restore tests share one agent with a volume (test/helpers/appVolume.ts, HB-2102). 104 1065: an agent's AGENTS.md, read by the sync that names a shared folder it was built without (HB-2118). 1066: a scheduler that deletes a one-time task once it has run and keeps its history (HB-2120).
  /** Of those sites, the ones outside the named shell operation table. The capability fixture handles lifecycle, schedule and HTTP reads. */
  unnamedCommandAnswers: 991, // 992: the scheduler of test/taskNotes.test.ts, whose answers change as its tasks run (HB-2120).
  /** HB-1660: move one feature's SQL at a time, keeping Store as the facade for existing callers. 7219 since HB-0007 (2026-12-07): its digests have their own store; Store keeps the four lines AGENTS.md asks of a new table (its CREATE TABLE, the field, its construction, the import). 6392 since HB-1709: the model revision is a column, not a Map, and the `owner-start` hold has its line. 6359 since a child's proposals to its master have a store of their own. 6363 since HB-1707: an Off the settings folder could not keep has its own store, and Store the four lines of a new table. 6293 since which agents may consult which, and their call tokens, have a store of their own. 6295 since the start sweeps a deleted agent's grants and call token with its other rows (HB-1661). 6278 since an app install waiting for its agent has a store of its own (Store keeps one-line delegators and the boot sweep's list). 6224 since six methods nothing called went: the management bot's heartbeat (its table stays), CLI tokens by label, a month's budget marks and a channel identity unbound everywhere. 6212 since "Report a problem" drafts have a store of their own (Store keeps one-line delegators). 6235 since deleting an account takes what is only theirs (HB-1742): Store holds the steps of OWNER_CLEANUP for the eleven tables it still holds, ten of one line. 6256 since its review (HB-1742): the usage pass leaves a removed account out (deletedAgentOwners, its comment and query), a class step that keeps an agent's limits, and the token actions' step, whose table Store still holds. 6242 since a schedule's quiet marks and phone notes have a store of their own (Store keeps one-line delegators). 6241 since planned agents have a store of their own (Store keeps one-line delegators, and their account clean-up step is the plan store's). 6220 since an agent's own environment values have a store of their own (Store keeps one-line delegators for the three its callers use, and an agent's delete and the start's sweep of tombstones take them through it). 6205 since the lost-context offer has a store of its own (Store keeps one-line delegators for the two its callers use, and an agent's delete takes it through it). 6113 since the management cards have a store of their own (Store keeps one-line delegators for the four its other callers use, and the guard claim's move and the start's release of one whose card is gone are the ledger store's). 6107 since Store no longer delegates the cards' put and resolve, which only tests called (HB-1762): they call store.mgmtCards. 6069 since what a deleted agent leaves is one list (AGENT_CLEANUP, agentCleanup.ts, with its runner forgetAgentRows) that the delete's scrub and the start's sweep both run, in place of their hand lists (HB-1661). 6049 since the moves another Hatchabot announced have a store of their own (Store keeps no delegator: only the receipts' two functions in migrate.ts call it). 6050 since the `judged-image` hold has its own line in the hold kinds' list (HB-1772 review 1). */
  storeLines: 5954, // Derived image rows and their writes, the adopt carry claim, sleep records and member access tables live in their feature stores. 5930 since a derived image's Rebuild note is one more delegator and its two reads are one line each (HB-1572). 5940 since "no send" has a record of being in place in the agent (HB-2116), the outcome of a repo's sync ends the Clear of its trouble (HB-0473), and both writes of an operation's row ask for its sync, which lives in journalSync.ts (HB-2189). 5944 since a repo's finished removal is kept beside the removals still owed, whose settling writes it (HB-2104).
  /** Dependencies whose annotated type resolves to the whole Store in orchestrator functions and service interfaces. 162 since the apps service and its waiting-install helpers take AppPendingStore. 161 since the Report a problem service takes ReportsServiceStore. 153 since the schedules' passes, tasks, permission and template tasks, where a task's results go and the model review take what they use (SweepsStore, TasksStore, TriggersStore, TemplateTasksStore, CronTargetStore, ModelReviewStore). 152 since the planned agents service takes PlansStore. 151 since the environment values service takes EnvValuesStore. 150 since the recovery service takes ContextRecoveryStore. 148 since the cards service takes MgmtCardsStore and the start's mark of the cards a restart cut off InterruptedCardsStore. 146 since the record of a move another Hatchabot announced takes ReceiveMoveStore and the answer about one MoveStateStore. 130 since Recommended and the checks it is built from take what they read (RecommendationsStore, RecommendedStore, InRecommendedStore, SourceUsageSummaryStore, ScorecardStore, ModelCheckStore, TokenHealthStore, CostsStore, CostAgentsStore, PracticeMixStore), and the hosts a Talk grant admits, whether one is ready and granting one theirs (VoiceNetworkStore, VoiceGrantStore; HB-1762). */
  wholeStoreDeps: 128,
  /**
   * Wall-clock budgets in test/ (HB-1631): `expect(…).toBeLessThan(…)` on a
   * difference of Date.now() or performance.now(), written there or through a
   * name it was given (`took = Date.now() - t0`). CI's runner is this machine
   * at load 40 to 80, where a test waits its turn for a core: wait for the
   * event itself, measure a speed in CPU time (cpuMs, test/helpers/cpuTime.ts),
   * or work a date out on a fixed clock (midMonthClock, test/helpers/clock.ts).
   * 57 → 0. The last match compared positions in the boot source.
   */
  wallBudgetsInTests: 0,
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
   * A loop written out in a test's own callback counts too, each one, judged
   * by that callback: the rule passed over them and read 0 (HB-2127). The 38
   * are all such loops, in 19 files; the number only falls from here.
   */
  silentWaitsInTests: 38,
  /** Direct calls to registerRoutes in test/ outside the test world's builder, all in the files ROUTE_CALLERS names (HB-1675). */
  directRouteRegistrations: 1,
  /**
   * Secret stores a test made for itself, in test/ outside the test world's (test/helpers/memSecrets.ts):
   * every class or object literal with put, get and delete, whatever backs it (a Map, or a constant
   * answer that never refuses a missing ref). Use MemSecrets with the refs the test needs; a store that
   * must count, hold or fail its calls sets its hooks (HB-1675).
   */
  secretStoreStandIns: 60,
  /**
   * Of those, copies of MemSecrets: a store whose get reads a Map of its own, however the map is given it.
   * None: a store that must keep what is put is MemSecrets, which refuses a missing ref as the real ones
   * do. Held apart from the total, which a stub that becomes a copy, or a copy that replaces a stub, keeps.
   */
  mapBackedSecretStores: 0,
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
   * there); feature-store receivers and their aliases also count. HB-1619 moved routes.ts's six to the services whose state they
   * change, and registerRoutes makes none. 22 since Try again on a waiting app install is the apps service's (retryPending). 21 since Dismiss on a lost-context offer is the memory service's (`history.dismiss`).
   */
  storeWritesInApi: 21,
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
   * 266 since the price list gets the viewer’s models from the usage service.
   * 251 since the master's proposals and Dismiss are the memory service's.
   * 245 since a waiting app install's view, its supersession by an install
   * and Try again are the apps service's. 244 since Dismiss on a lost-context
   * offer is the memory service's. 243 since the model route uses the pin
   * its destination check verified under the write lock. 237 since import uses the shared operation acknowledgement and derive uses the owned child lookup.
   * 236 since migration reads its source and machine authority in the source service.
   * 229 since the derived images' list, and which tag is a runner's image's copy, are the images service's (listDerived, derivedOfTag; HB-1572).
   */
  rawContextInRoutes: 229,
  /**
   * Maps of promises in src/ outside src/util/: a `Map<…, Promise<…>>` type written anywhere (a `new Map<…>`, a
   * declaration's or a field's type, a return type), once per declaration. A run under way per key, shared, is a
   * `coalescer()` (src/util/queues.ts, HB-1622); a memo of one call is a `cachedReads({ keepMs: Infinity })`. The
   * remaining Maps are a call's answer, not state, each for the one pass at a start: limitsAfterRestart's limits
   * owed by agent, and resumeBootOperations' owner Start handoffs, which the tools refresh waits on before it
   * stops a manager whose owner's Start was cut off (HB-1790, HB-1869).
   * Also counts reassigned promise tails. The three left (HB-1663) are embedder's last key-copy result,
   * Telegram's boot-load barrier and peerUser's batched next-read handoff (docs/architecture.md).
   */
  promiseMapsInSrc: 5,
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
   * Three status objects also gate work: backups' and drills' runState and runtimeImages' baseBuild.
   * Their consumers need the current run and its last result. A second busy flag could disagree.
   * The eight other names left, and why:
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
  inFlightByHandInSrc: 11,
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
   * Named ports declared in routes.ts and the area builders it calls
   * (HB-1619, HB-1649): each a cycle of their wiring, a service
   * that needs one built after it. A rule moved into the service that owns
   * it rides that service's port, not a port of its own; a new port is a new
   * cycle (build the leaf first, or pass the rule to its owner).
   * 7 since HB-1654's last part: `opsDoor`. The door's handlers ask the
   * fleet search (machine settings, which waits on the memory limits, which
   * wait on the rebuild queue) and the Hatchabot agent's peer check (whose
   * loopback rule reads where the door is bound), and the rebuild queue,
   * the backups and the Hatchabot agent open the door. The module setter
   * (setOpsHandlers) hid this cycle; it is now named.
   */
  rootLatePorts: 7,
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
  longestUiFileLines: 2748,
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
  dockerImageArgvOutsideProviders: 0,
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
  shellFunctionCopies: 28,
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
 * use). The names and the code are read from Store and its feature stores, so a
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
    e.isDirectory() ? testFiles(join(dir, e.name)) : /\.test\.(?:ts|mjs)$/.test(e.name) && e.name !== 'sizeRatchets.test.ts' ? [join(dir, e.name)] : []);
}

// Count command substitutions across test files and shared fixtures. Named shell
// answers remain visible in the total. The second ceiling tracks how many sites
// still replace an exec method or use one of the older, untyped answer maps.
function mockCommandAnswers(code: string) {
  let total = 0, named = 0;
  if (!/\b(exec|execShell|execShellOnVolume|execResponses|shellAnswers|usage|webChatSessions|webChatReply)\b/.test(code)) return { total, named };
  const words = tokensOf(code).map((token) => token.v);
  const methods = ['exec', 'execShell', 'execShellOnVolume'];
  const answers = ['execResponses', 'shellAnswers', 'usage', 'webChatSessions'];
  // Parse object expressions so type signatures, destructuring, and ordinary
  // calls of a provider method never count as replacements.
  function countProperties(node: Node) {
    if (node.type === 'ObjectExpression') {
      for (const prop of node.properties) {
        if (prop.type !== 'Property') continue;
        const key = prop.key;
        const name = key.type === 'Literal' ? key.value : !prop.computed && key.type === 'Identifier' ? key.name : undefined;
        if (typeof name === 'string' && methods.includes(name)) total++;
      }
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child === 'object' && 'type' in child) countProperties(child);
      }
    }
  }
  countProperties(parseAst(code, { lang: 'ts' }));
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (words[i - 1] === '.' && answers.includes(word) && words[i + 1] === '.' && ['set', 'delete', 'clear'].includes(words[i + 2]!) && words[i + 3] === '(') {
      total++;
      if (word === 'shellAnswers') named++;
    } else if (words[i - 1] === '.' && (methods.includes(word) || word === 'webChatReply') && words[i + 1] === '=') {
      total++;
    } else if (methods.includes(word) && (words[i - 1] === 'override' || (words[i - 1] === 'async' && words[i - 2] === 'override'))) {
      total++;
    } else if (methods.includes(word) && words[i - 1] === '.' && words[i + 1] === '.' && words[i + 2]?.startsWith('mock') && words[i + 3] === '(') {
      total++;
    } else if (word === 'spyOn' && words[i + 1] === '(') {
      let j = i + 2;
      while (j < words.length && ![',', ')', ';'].includes(words[j]!)) j++;
      if (words[j] === ',' && methods.some((method) => [`'${method}'`, `"${method}"`].includes(words[j + 1]!))) total++;
    }
  }
  return { total, named };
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
/** The callbacks of a file (`it('…', async () => {`), each with where its body starts and ends. */
function callbacks(text: string): Array<{ start: number; end: number }> {
  return [...text.matchAll(/=>\s*\{/g)].map((m) => { const start = m.index + m[0].length - 1; return { start, end: closing(text, start) }; });
}
/** The innermost of `bodies` that holds the place `at`. */
const innermost = (bodies: Array<{ start: number; end: number }>, at: number) => bodies.filter((f) => f.start < at && at < f.end).sort((a, b) => b.start - a.start)[0];
/**
 * Named functions that wait quietly: each holds (innermost) a `for (…)` or `while (…)` that awaits a
 * pause between its looks (PAUSE), its header bounded by the clock (`Date.now()`, `performance.now()`)
 * or by a count beside its condition (`i < 100 && !done()`), and nothing in the function throws or
 * asserts with a message (`expect(x, 'what').…`). A loop in no named function counts by itself, when
 * the callback it is in does neither. A loop that moves faked timers (advanceTimers…) is
 * not a wait on the machine, nor one that awaits only the work it repeats (a speed check's best of
 * three, test/opsWeb.test.ts's cpuMsOf).
 */
/** A pause between a wait's looks: a timer (`setTimeout`, a saved `realSetTimeout`) or a turn of the event loop, however it is named. */
const PAUSE = /\b(?:\w*[sS]etTimeout|setImmediate|nextTick|sleep\w*|tick|settle\w*|delay|pause|nap)\s*\(/;
function countSilentWaits(text: string): number {
  const fns = namedFunctions(text), silent = new Set<object>();
  let calls: ReturnType<typeof callbacks> | undefined;
  for (const m of text.matchAll(/\b(?:for|while)\s*(?=\()/g)) {
    const at = m.index + m[0].length, hEnd = closing(text, at), h = text.slice(at, hEnd);
    if (!/\b(?:Date|performance)\.now\(\)/.test(h) && !(/&&|\|\|/.test(h) && /<=?\s*[\w.]+/.test(h))) continue;
    const after = text.slice(hEnd, hEnd + 300);
    const stmt = /^\s*\{/.test(after) ? text.slice(hEnd, closing(text, hEnd + after.indexOf('{'))) : after.split(/;\s*(?:\n|$)/)[0]!;
    if (!/\bawait\b/.test(h + stmt) || /advanceTimers/.test(h + stmt) || !PAUSE.test(h + stmt)) continue;
    const fn = innermost(fns, m.index), around = fn ?? innermost(calls ??= callbacks(text), m.index);
    const body = around ? text.slice(around.start, around.end) : '';
    if (!/\bthrow\b/.test(body) && !/\bexpect\([^;]*?,\s*['"`]/.test(body)) silent.add(fn ?? m);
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

// esbuild gives shadowing bindings distinct names. Resolve the resulting
// local import to its exported name while keeping method-style boolean ports.
function countWorkQuestions(source: string) {
  const calls = { isBusy: 0, busyNow: 0, createAgentBusy: 0 };
  const ast = parseAst(transformSync(source, { loader: 'ts', format: 'esm' }).code);
  const imports = new Map<string, string>();
  for (const statement of ast.body) {
    if (statement.type !== 'ImportDeclaration') continue;
    for (const spec of statement.specifiers) {
      if (spec.type === 'ImportSpecifier' && spec.imported.type === 'Identifier') imports.set(spec.local.name, spec.imported.name);
    }
  }
  walkRuntime(ast, n => {
    if (n.type !== 'CallExpression') return;
    const callee = runtimeNode(n.callee);
    const name = callee.type === 'Identifier' ? imports.get(callee.name) ?? callee.name
      : callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' ? callee.property.name : undefined;
    if (name === 'isBusy' || name === 'busyNow' || name === 'createAgentBusy') calls[name]++;
  });
  return calls;
}

/** Reassigned promise tails and mutable status objects retained by a service. */
function keptWorkState(source: string): { tails: string[]; statuses: string[] } {
  const seeds = new Set<string>(), writes = new Set<string>(), statuses = new Set<string>();
  if (!/Promise\s*\.\s*resolve\b|\bstatus\s*===?\s*['"]running|\brunning:\s*true/.test(source)) return { tails: [], statuses: [] };
  const kept = longLivedNames(source);
  const nameOf = (n: Node): string | undefined => {
    if (n.type === 'Identifier') return n.name;
    if (n.type === 'PrivateIdentifier') return '#' + n.name;
    if (n.type === 'MemberExpression' && n.object.type === 'ThisExpression' && !n.computed) return nameOf(n.property);
  };
  walkRuntime(parseAst(source, { lang: 'ts' }), n => {
    if (n.type === 'PropertyDefinition' || n.type === 'VariableDeclarator') {
      const name = nameOf(n.type === 'VariableDeclarator' ? n.id : n.key);
      const value = n.type === 'VariableDeclarator' ? n.init : n.value;
      if (name && kept.has(name) && value?.type === 'CallExpression' && value.callee.type === 'MemberExpression'
        && nameOf(value.callee.object) === 'Promise' && nameOf(value.callee.property) === 'resolve') seeds.add(name);
    }
    if (n.type === 'AssignmentExpression' && n.operator === '=') {
      const name = nameOf(n.left);
      if (!name || !kept.has(name)) return;
      writes.add(name);
      // A status getter can be read by a route in another file (base image build).
      if (n.right.type === 'ObjectExpression' && n.right.properties.some(p => p.type === 'Property'
        && nameOf(p.key) === 'running' && p.value.type === 'Literal' && p.value.value === true)) statuses.add(name);
    }
    if (n.type === 'BinaryExpression' && n.operator === '===' && n.left.type === 'MemberExpression'
      && nameOf(n.left.property) === 'status' && n.right.type === 'Literal' && n.right.value === 'running') {
      const name = nameOf(n.left.object);
      if (name && kept.has(name)) statuses.add(name);
    }
  });
  return { tails: [...seeds].filter(n => writes.has(n)), statuses: [...statuses].filter(n => writes.has(n)) };
}

/**
 * Maps whose values are promises, by their written type: `new Map<K, Promise<V>>()`, `x: Map<K, Promise<V>>`, a
 * return type. A declaration that writes the type twice (`x: Map<K, Promise<V>> = new Map<K, Promise<V>>()`) is one.
 */
function countPromiseMaps(text: string): number {
  let n = keptWorkState(text).tails.length, lastEnd = -1;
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
  const found = new Set(keptWorkState(source).statuses);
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
 * Methods that change something in the store classes: each one named for a write verb, or whose own code runs
 * WRITE_SQL. A method is cut from esbuild's printing of the class (a member
 * two spaces in, from its line to the next member's), then read as code alone.
 */
function storeWriteMethods(): string[] {
  return [
    ...writesOf('Store', read('src/store/store.ts')),
    ...writesOf('InboxStore', read('src/store/inboxStore.ts')),
    ...writesOf('ModelLedgerStore', read('src/store/modelLedgerStore.ts')),
    ...writesOf('MemoryProposalStore', read('src/store/memoryProposalStore.ts')),
    ...writesOf('AgentCallStore', read('src/store/agentCallStore.ts')),
    ...writesOf('AppPendingStore', read('src/store/appPendingStore.ts')),
    ...writesOf('ProblemReportStore', read('src/store/problemReportStore.ts')),
    ...writesOf('CronMarkStore', read('src/store/cronMarkStore.ts')),
    ...writesOf('PlannedAgentStore', read('src/store/plannedAgentStore.ts')),
    ...writesOf('AgentEnvStore', read('src/store/agentEnvStore.ts')),
    ...writesOf('ContextResetStore', read('src/store/contextResetStore.ts')),
    ...writesOf('MgmtCardStore', read('src/store/mgmtCardStore.ts')),
    ...writesOf('AiSourceStore', read('src/store/aiSourceStore.ts')),
    ...writesOf('MemberStore', read('src/store/memberStore.ts')),
    ...writesOf('BudgetStore', read('src/store/budgetStore.ts')),
    ...writesOf('UsageStore', read('src/store/usageStore.ts')),
    ...writesOf('AccountStore', read('src/store/accountStore.ts')),
    ...writesOf('ConnectionStore', read('src/store/connectionStore.ts')),
    ...writesOf('PublicCleanupStore', read('src/store/publicCleanupStore.ts')),
  ];
}
function writesOf(className: string, source: string): string[] {
  const printed = transformSync(source, { loader: 'ts', legalComments: 'none' }).code;
  const start = printed.indexOf(`class ${className} {`);
  if (start < 0) throw new Error('Could not find store class ' + className);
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
/** Declarations in the synchronous service builder, as printed without comments. */
function serviceBuilderLines(source: string, name = 'buildRouteServices'): string[] {
  const printed = transformSync(source, { loader: 'ts', legalComments: 'none' }).code;
  const at = printed.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('Missing ' + name);
  return printed.slice(at, printed.indexOf('\n}\n', at)).split('\n');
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
/** Every port declared in a builder's typed latePorts calls. */
function latePortNames(source: string, file = routesPath): string[] {
  const { body, imports } = routeModule(file, source);
  const names: string[] = [];
  for (const stmt of body) walkRuntime(stmt, n => {
    if (n.type !== 'CallExpression') return;
    const callee = runtimeNode(n.callee);
    if (callee.type !== 'Identifier' || (imports.get(callee.name)?.name ?? callee.name) !== 'latePorts') return;
    const arg = n.arguments[0] && runtimeNode(n.arguments[0]);
    if (arg?.type !== 'ObjectExpression') throw Error('Expected declared late port names in ' + file);
    for (const p of arg.properties) {
      if (p.type !== 'Property' || p.computed || p.key.type !== 'Identifier') throw Error('Unknown late port name in ' + file);
      names.push(p.key.name);
    }
  });
  return names;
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

/**
 * The files of test/ that call registerRoutes themselves rather than through
 * the test world's builder (test/helpers/testWorld.ts), and why each must
 * (HB-1675). At most five; any other suite builds its app with testWorld.
 */
const ROUTE_CALLERS: Record<string, string> = {
  'test/start.test.ts': "its subject is start(), not a route: it spies on registerRoutes and passes each call through to the registration start() makes, to see start()'s own arguments and handle",
};

/** The files of a count that call registerRoutes themselves, in the order ROUTE_CALLERS' sorted names are (not the order the folders are walked). */
const routeCallers = (counts: ReturnType<typeof countTestWorldCopies>, root = '.') =>
  counts.filter((item) => item.directRouteRegistrations > 0).map((item) => relative(root, item.file)).sort();

describe('size ratchets', () => {
  it('holds the size of Store and the number of whole-store dependencies in the orchestrator (HB-1660)', () => {
    const lines = read('src/store/store.ts').split(/\r?\n(?!$)/).length;
    const wholeStoreDeps = countWholeStoreDeps(srcFiles('src/orchestrator'));
    expect(lines, `${HOW} Move feature SQL out of Store. When the file shrinks, lower storeLines to ${lines}.`).toBe(CEILING.storeLines);
    expect(wholeStoreDeps, `${HOW} Give services their feature store. When the count falls, lower wholeStoreDeps to ${wholeStoreDeps}.`).toBe(CEILING.wholeStoreDeps);
  });

  it('counts whole-store annotations through imports and indexed access and excludes narrower stores', () => {
    expect(countWholeStoreDeps(['test/fixtures/whole-store-deps.ts'])).toBe(2);
  });

  it('counts each form it is meant to', () => {
    expect(countRoutes(`app.get('/a', h); app.post<{ Body: X }>('/b', h); app.delete('/c', h); this.app.getX`)).toBe(3);
    expect(countBodyCasts(`const b = req.body as { a: string }; const c = (req.body as X).y; req.bodyAs`)).toBe(2);
    expect(countInlineHandlers(`<button onclick="go()">x</button> '<i onchange=\\"f()\\">' el.onclick = f; json="x"`)).toBe(2);
    const writes = storeWriteMethods();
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
    const writes = storeWriteMethods();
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
      ['store.usage.dismissUsageAlerts(o, at); ctx.store?.usage.usageAlertsSince(at);', 1],
      ['const db = ctx.store; const u = db.usage; const alerts = u; alerts.dismissUsageAlerts(o, at);', 1],
      ['const { usage: u } = ctx.store; u?.dismissUsageAlerts(o, at);', 1],
      ['const { store: { usage } } = ctx; usage.dismissUsageAlerts(o, at);', 1],
      ['store.connections.connectionCleanupFailed(ref, msg); ctx.store.connections.getConnection(id);', 1],
      ['const { connections: c } = ctx.store; c?.retireConnection(id);', 1],
      ['function retire({ connections }: Store, id: string) { connections.retireConnection(id); }', 1],
      ['const { budgets: b } = ctx.store; b.dropCheaperPause(id, month, scope); b.budgetMark(scope, month, level, usd);', 1],
      ['function save(b: BudgetStore) { b.markBudgetTold(scope, month, level, usd, at); }', 1],
      ["function save(s: BudgetStorage<'markBudgetTold'>) { s.budgets.markBudgetTold(scope, month, level, usd, at); }", 1],
      ["function save({ budgets: b }: BudgetStorage<'markBudgetTold'>) { b.markBudgetTold(scope, month, level, usd, at); }", 1],
      ['ctx.store.inbox.setShareParameters(id, []);', 1],
      ['const { inbox: shares } = ctx.store; shares.reopenShare(id);', 1],
      ["function settle(shares: Pick<InboxStore, 'setShareStatus'>) { shares.setShareStatus(id, status, owner); }", 1],
      ['other.inbox.reopenShare(id);', 0],
      ['ctx.store.modelLedger.claimModelChangeGuard(id, card); ctx.store.modelLedger.listModelChanges({});', 1],
      ['const { modelLedger: ledger } = ctx.store; ledger.addModelChange(row);', 1],
      ["function claim(l: Pick<ModelLedgerStore, 'claimModelChangeGuard'>) { l.claimModelChangeGuard(id, card); }", 1],
      ["function save(s: LedgerStorage<'addModelChange'>) { s.modelLedger.addModelChange(row); }", 1],
      ["function save({ modelLedger: l }: LedgerStorage<'pruneModelChanges'>) { l.pruneModelChanges(at); }", 1],
      ['other.modelLedger.setModelChangeOutcome(id, o, a, r, at);', 0],
      ['ctx.store.memoryProposals.resolveProposal(m, id, s); ctx.store.memoryProposals.listProposals(m);', 1],
      ['const { memoryProposals: waiting } = ctx.store; waiting.reopenProposal(m, id);', 1],
      ["function finish(w: Pick<MemoryProposalStore, 'finishProposalMerge'>) { w.finishProposalMerge(m, id); }", 1],
      ['function save(s: ProposalsStore) { s.memoryProposals.insertProposal(p); }', 1],
      ['function reopen({ memoryProposals: w }: ProposalsStore) { w.reopenInterruptedMerges(); }', 1],
      ['ctx.memory.proposals.dismiss(m, id); other.memoryProposals.resolveProposal(m, id, s);', 0],
      ['ctx.store.agentCalls.setAgentPeerLink(a, b, true, false); ctx.store.agentCalls.agentMayCall(a, b);', 1],
      ['const { agentCalls: grants } = ctx.store; grants.removeAgentPeerLink(a, b);', 1],
      ["function grant(g: Pick<AgentCallStore, 'setAgentPeers'>) { g.setAgentPeers(a, [b]); }", 1],
      ['function mint(s: PeersStore) { s.agentCalls.createAgentCallToken(a, owner, t); }', 1],
      ['function use({ agentCalls: c }: ConsultsStore) { c.agentForCallToken(t); c.peerMayRequestActions(a, b); }', 1],
      ['ctx.consults.consult(t, id, text); other.agentCalls.setAgentPeers(a, [b]);', 0],
      ['ctx.store.appPending.setAppPendingError(a, null); ctx.store.appPending.getAppPending(a);', 1],
      ['const { appPending: waiting } = ctx.store; waiting.deleteAppPending(a, gen);', 1],
      ["function save(w: Pick<AppPendingStore, 'setAppPending'>) { w.setAppPending(a, p); }", 1],
      ['function fail(s: AgentAppsStore) { s.appPending.setAppPendingError(a, e, gen); }', 1],
      ['function drop({ appPending: w }: PendingDropStore) { w.deleteAppPending(a, gen); }', 1],
      ['function move({ appPending: w }: OldPendingStore) { w.replaceAppPendingValues(a, was, v); }', 1],
      ['ctx.apps.installed.retryPending(a); other.appPending.setAppPendingError(a, null);', 0],
      ['ctx.store.problemReports.updateProblemReport(o, id, p); ctx.store.problemReports.getProblemReport(o, id);', 1],
      ['const { problemReports: drafts } = ctx.store; drafts.deleteProblemReport(o, id);', 1],
      ["function save(d: Pick<ProblemReportStore, 'addProblemReport'>) { d.addProblemReport(r); }", 1],
      ['function mark(s: ReportsServiceStore) { s.problemReports.updateProblemReport(o, id, p); }', 1],
      ['function drop({ problemReports: d }: ReportsServiceStore) { d.deleteProblemReport(o, id); }', 1],
      ['ctx.problemReports.markSent(o, id); other.problemReports.updateProblemReport(o, id, p);', 0],
      ['ctx.store.cronMarks.setCronNote(a, j, true, 0); ctx.store.cronMarks.cronNotes(a);', 1],
      ['const { cronMarks: marks } = ctx.store; marks.setQuietedCrons(a, held, at, from);', 1],
      ["function mark(m: Pick<CronMarkStore, 'markCronNoted'>) { m.markCronNoted(a, j, at); }", 1],
      ['function settle(s: SweepsStore) { s.cronMarks.setQuietedCrons(a, held, at, from); s.cronMarks.quietedCrons(a); }', 1],
      ['function note({ cronMarks: m }: TasksStore) { m.setCronNote(a, j, false, 0); }', 1],
      ['function quiet(s: TemplateTasksStore, r: ModelReviewStore) { s.cronMarks.addQuietedCron(a, j, at); r.cronMarks.addQuietedCron(a, j, at); }', 2],
      ['function owe(s: TriggersStore) { s.setRebuildOnStart(a, null); }', 1],
      ['ctx.schedules.tasks.setNote(agent, j, true); other.cronMarks.setCronNote(a, j, true, 0);', 0],
      ['ctx.store.plannedAgents.addAgentTodo(o, n); ctx.store.plannedAgents.listAgentTodos(o);', 1],
      ['const { plannedAgents: plans } = ctx.store; plans.deleteAgentTodo(o, id);', 1],
      ["function save(p: Pick<PlannedAgentStore, 'addAgentTodo'>) { p.addAgentTodo(o, n); }", 1],
      ['function drop(s: PlansStore) { s.plannedAgents.deleteAgentTodo(o, id); s.listAgents(o); }', 1],
      ['function add({ plannedAgents: p }: PlansStore) { p.addAgentTodo(o, n); p.listAgentTodos(o); }', 1],
      ['ctx.store.plannedAgents.forgetAgentTodos(o);', 1],
      ['ctx.homeScreen.plans.remove(o, id); other.plannedAgents.deleteAgentTodo(o, id);', 0],
      ['ctx.store.agentEnv.insertAgentEnv(e); ctx.store.agentEnv.listAgentEnv(a);', 1],
      ['const { agentEnv: env } = ctx.store; env.deleteAgentEnv(a, id); env.getAgentEnv(a, id);', 1],
      ["function save(v: Pick<AgentEnvStore, 'insertAgentEnv'>) { v.insertAgentEnv(e); }", 1],
      ['function drop(s: EnvValuesStore) { s.agentEnv.deleteAgentEnv(a, id); s.agentEnv.listAgentEnv(a); }', 1],
      ['function add({ agentEnv: v }: EnvValuesStore) { v.insertAgentEnv(e); v.getAgentEnv(a, id); }', 1],
      ['ctx.store.agentEnv.forgetAgentEnv(a); ctx.store.agentEnv.forgetDeletedAgentsEnv();', 2],
      ['ctx.agentSecrets.env.remove(agent, id); other.agentEnv.deleteAgentEnv(a, id);', 0],
      ['ctx.store.contextResets.setContextReset(a, r); ctx.store.contextResets.getContextReset(a);', 1],
      ['const { contextResets: offers } = ctx.store; offers.clearContextReset(a); offers.getContextReset(a);', 1],
      ["function save(o: Pick<ContextResetStore, 'setContextReset'>) { o.setContextReset(a, r); }", 1],
      ['function drop(s: ContextRecoveryStore) { s.contextResets.setContextReset(a, r); s.getAgent(a); }', 1],
      ['function dismiss({ contextResets: o }: ContextRecoveryStore) { o.clearContextReset(a); o.getContextReset(a); }', 1],
      ['ctx.store.contextResets.forgetContextReset(a); ctx.store.contextResets.clearContextReset(a);', 2],
      ['ctx.memory.history.dismiss(id); other.contextResets.clearContextReset(a);', 0],
      ['ctx.store.mgmtCards.setMgmtProposalOutcome(id, t); ctx.store.mgmtCards.getMgmtProposal(id);', 1],
      ['const { mgmtCards: cards } = ctx.store; cards.resolveMgmtProposal(id, s, n); cards.listMgmtProposals(o, n);', 1],
      ["function save(c: Pick<MgmtCardStore, 'putMgmtProposal'>) { c.putMgmtProposal(r); }", 1],
      ['function refile(s: MgmtCardsStore) { s.mgmtCards.setMgmtProposalRefiled(id, n); s.modelLedger.moveModelChangeGuard(c, id, n); s.mgmtCards.getMgmtProposal(id); }', 2],
      ['function mark({ mgmtCards: c }: InterruptedCardsStore) { c.markInterruptedMgmtProposals(f); }', 1],
      ["function guard(s: CardStorage<'putMgmtProposal'>) { s.mgmtCards.putMgmtProposal(r); s.mgmtCards.confirmedModelProposals(); }", 1],
      ['function a(s: InterruptedCardsStore) { s.mgmtCards.markInterruptedMgmtProposals(f); }', 1],
      ['function b({ mgmtCards: c }: MgmtCardsStore) { c.setMgmtProposalRefiled(id, n); }', 1],
      ["function d({ mgmtCards: m }: CardStorage<'putMgmtProposal'>) { m.putMgmtProposal(r); }", 1],
      ['ctx.store.mgmtCards.forgetMgmtProposals(o); ctx.store.mgmtCards.sweepMgmtProposals(n); ctx.store.modelLedger.releaseCardlessGuardClaims(t);', 3],
      ['ctx.cards.recordOutcome(id, t); other.mgmtCards.setMgmtProposalOutcome(id, t);', 0],
      ['const { aiSources: sources } = ctx.store; sources.moveAIProfile(owner, id, dir);', 1],
      ["function save(s: Pick<AiSourceStore, 'setAIProfileShared'>) { s.setAIProfileShared(id, true); }", 1],
      ['ctx.sources.changes.move(owner, id, dir); other.aiSources.moveAIProfile(owner, id, dir);', 0],
      ['const { members } = ctx.store; members.markInviteRedeemed(code, id); members.getInviteByCode(code);', 1],
      ["function save({ members }: MemberData<'openPairingWindow', 'transact'>) { members.openPairingWindow(a, until); }", 1],
      ["function save(m: Pick<MemberStore, 'revokeMembership'>) { m.revokeMembership(a, u); }", 1],
      ['store.accounts.spendSigninNonce(n, sub, at); ctx.store.accounts.countLocalAccounts();', 1],
      ['const { accounts: a } = ctx.store; a?.advanceTotpStep(id, step);', 1],
      ['function save(a: AccountStore) { a.forgetDevices(id); }', 1],
      ['ctx.accounts.security.endSessions(id); other.accounts.forgetDevices(id);', 0],
      ['function save(c: ConnectionStore) { c.noteConnectionRemoved(id, email); }', 1],
      ['other.connections.retireConnection(id);', 0],
      ['function save(u: UsageStore) { u.dismissUsageAlerts(o, at); }', 1],
      ['other.usage.dismissUsageAlerts(o, at); const { usage: u } = other; u.dismissUsageAlerts(o, at);', 0],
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
    // Written out in a test: each loop, unless the test says what it waited for (HB-2127).
    const wait = (done: string) => `while (Date.now() < end && !${done}()) await sleep(20);`;
    expect(countSilentWaits(`it('quiet', async () => { ${wait('seen')} expect(seen()).toBe(true); });`)).toBe(1);
    expect(countSilentWaits(`it('twice', async () => { ${wait('begun')} act(); ${wait('ended')} });`)).toBe(2);
    expect(countSilentWaits(`it('says it', async () => { ${wait('seen')} expect(seen(), 'the call was seen').toBe(true); });`)).toBe(0);
    expect(countSilentWaits(`it('throws', async () => { ${wait('seen')} if (!seen()) throw new Error('never seen'); });`)).toBe(0);
  });

  it('counts route aliases and secret store stand-ins in TypeScript and JavaScript, whatever backs them (HB-1675)', () => {
    const root = mkdtempSync(join(tmpdir(), 'test-world-copies-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const support = join(root, 'test', 'support');
    mkdirSync(support, { recursive: true });
    const classMembers = `
      map = new Map();
      async put(ref, value) { this.map.set(ref, value); }
      async get(ref) { return this.map.get(ref); }
      async delete(ref) { this.map.delete(ref); }
    `;
    writeFileSync(join(support, 'typescript.ts'), `
      import { registerRoutes, registerRoutes as startRoutes } from '../../src/api/routes.js';
      import * as routes from '../../src/api/routes.js';
      registerRoutes(app, deps);
      startRoutes(app, deps);
      routes.registerRoutes?.(app, deps);
      async function useDynamicImport() {
        const { registerRoutes } = await import('../../src/api/routes.js');
        await registerRoutes(app, deps);
        const { registerRoutes: attachRoutes } = await import('../../src/api/routes.js');
        await attachRoutes(app, deps);
        const [, { registerRoutes: parallelRoutes }] = await Promise.all([
          import('./other.js'), import('../../src/api/routes.js'),
        ]);
        await parallelRoutes(app, deps);
      }
      function shadowed(registerRoutes) { registerRoutes(app, deps); }
      const words = 'registerRoutes(app, deps);';
      // registerRoutes(app, deps);
      class MemSecrets { ${classMembers} }
      const OtherStore = class { ${classMembers} };
      class Derived extends MemSecrets {}
      function memorySecrets() {
        const map = new Map();
        return {
          put: async (ref, value) => { map.set(ref, value); },
          get: async (ref) => map.get(ref),
          delete: async (ref) => { map.delete(ref); },
        };
      }
      const placeholder = { async put() {}, async get() { return 'fake'; }, async delete() {} };
      // MemSecrets' own shape: its map comes from the constructor.
      class CopiedMemSecrets {
        readonly map: Map<string, string>;
        constructor(options: { map?: Map<string, string> } = {}) { this.map = options.map ?? new Map(); }
        async put(ref: string, value: string) { this.map.set(ref, value); }
        async get(ref: string) { return this.map.get(ref)!; }
        async delete(ref: string) { this.map.delete(ref); }
      }
      class ParameterStore {
        constructor(readonly map = new Map<string, string>()) {}
        async put(ref: string, value: string) { this.map.set(ref, value); }
        async get(ref: string) { return this.map.get(ref)!; }
        async delete(ref: string) { this.map.delete(ref); }
      }
      const overMap = (m: Map<string, string>) => ({
        put: async (r: string, v: string) => { m.set(r, v); }, get: async (r: string) => m.get(r)!, delete: async (r: string) => { m.delete(r); },
      });
      const kept = new Map<string, string>();
      const put = async (r: string, v: string) => { kept.set(r, v); };
      const get = async (r: string) => kept.get(r)!;
      const del = async (r: string) => { kept.delete(r); };
      const shorthand = { put, get, delete: del };
      class Refuses { async put() {} async get(ref: string): Promise<string> { throw new Error(ref); } async delete() {} }
      class FieldStore { put = async () => {}; get = async () => 'x'; delete = async () => {}; }
      const notAStore = { put, get };
    `);
    for (const extension of ['js', 'mjs', 'cjs']) {
      const importRoutes = extension === 'cjs'
        ? "const { registerRoutes: startRoutes } = require('../../src/api/routes.js');"
        : "import { registerRoutes as startRoutes } from '../../src/api/routes.js';";
      writeFileSync(join(support, `fixture.${extension}`), `
        ${importRoutes}
        startRoutes(app, deps);
        class FixtureSecrets { ${classMembers} }
      `);
    }
    const counts = countTestWorldCopies(root).map(({ file, ...counts }) => [relative(support, file), counts]);
    expect(Object.fromEntries(counts)).toEqual({
      // Stand-ins: MemSecrets, OtherStore, memorySecrets(), placeholder, CopiedMemSecrets, ParameterStore, overMap, shorthand, Refuses, FieldStore.
      // Map-backed: all but placeholder, Refuses and FieldStore, which keep nothing.
      'typescript.ts': { directRouteRegistrations: 6, secretStoreStandIns: 10, mapBackedSecretStores: 7 },
      'fixture.js': { directRouteRegistrations: 1, secretStoreStandIns: 1, mapBackedSecretStores: 1 },
      'fixture.mjs': { directRouteRegistrations: 1, secretStoreStandIns: 1, mapBackedSecretStores: 1 },
      'fixture.cjs': { directRouteRegistrations: 1, secretStoreStandIns: 1, mapBackedSecretStores: 1 },
    });
  });

  it('names the files that call registerRoutes in sorted order, whatever order the folders are walked in (HB-1675)', () => {
    const root = mkdtempSync(join(tmpdir(), 'test-world-callers-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'test', 'support'), { recursive: true });
    const calls = (up: string) => `import { registerRoutes } from '${up}src/api/routes.js';\nregisterRoutes(app, deps);\n`;
    // The walk takes the folder test/support before test/support-y.test.ts; sorted whole paths put it after.
    writeFileSync(join(root, 'test', 'support', 'x.ts'), calls('../../'));
    writeFileSync(join(root, 'test', 'support-y.test.ts'), calls('../'));
    expect(routeCallers(countTestWorldCopies(root), root)).toEqual(['test/support-y.test.ts', 'test/support/x.ts']);
  });

  it('counts object-literal provider methods and property initializers in fixtures', () => {
    const code = `
      const provider = {
        execShell: async () => reply,
        async execShellOnVolume() { return reply; },
        exec() { return reply; },
      };
      Object.assign(provider, { execShell: async () => reply });
      const { execShell: original } = provider;
      type Reader = { execShell: Handler };
      provider.execShell(ref, script);
    `;
    expect(mockCommandAnswers(code)).toEqual({ total: 4, named: 0 });
  });

  it('mock command replacements and answer edits ratchet down (HB-1667)', () => {
    let total = 0, named = 0;
    for (const file of sourceFiles('test')) {
      if (file === 'test/sizeRatchets.test.ts') continue;
      const counts = mockCommandAnswers(read(file));
      total += counts.total;
      named += counts.named;
    }
    expect(total).toBe(CEILING.mockCommandAnswers);
    expect(total - named).toBe(CEILING.unnamedCommandAnswers);
  });

  it('route registrations, caller files and secret store stand-ins ratchet down toward one test world (HB-1675)', () => {
    const counts = countTestWorldCopies();
    const callers = routeCallers(counts);
    expect.soft(callers, `${HOW} Build the app with test/helpers/testWorld.ts (an option of its own for what it cannot give), or name the file in ROUTE_CALLERS with why it must call registerRoutes itself; take out a file that no longer does.`)
      .toEqual(Object.keys(ROUTE_CALLERS).sort());
    expect(Object.keys(ROUTE_CALLERS).length, 'At most five files may call registerRoutes themselves (HB-1675).').toBeLessThanOrEqual(5);
    for (const name of ['directRouteRegistrations', 'secretStoreStandIns', 'mapBackedSecretStores'] as const) {
      const n = counts.reduce((sum, item) => sum + item[name], 0);
      const where = counts.filter((item) => item[name] > 0).map((item) => `${relative('.', item.file)} (${item[name]})`).join(', ');
      expect.soft(n, `${HOW} Use test/helpers/testWorld.ts if ${name} grew. Lower its ceiling to ${n} if copies moved. In: ${where}`)
        .toBe(CEILING[name]);
    }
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
    expect(files).toContain(join('test', 'uiChromeDeadline.test.mjs'));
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

  it('reads the service builder as its rules mean (HB-1619)', () => {
    const src = [
      'function buildRouteServices(app: A, deps: D) {',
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
    const printed = serviceBuilderLines(src);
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

  it('counts writes through indexed and aliased source store types', () => {
    const file = 'test/fixtures/source-store-writes.ts';
    expect(projectStoreWrites([file], storeWriteMethods())).toEqual([[file, 2]]);
  });

  it('counts a bracketed inbox write through its dependency type and ignores an unrelated method', () => {
    const inbox = 'test/fixtures/inbox-store-write.ts';
    const unrelated = 'test/fixtures/unrelated-inbox-write.ts';
    expect(projectStoreWrites([inbox, unrelated], storeWriteMethods())).toEqual([[inbox, 2], [unrelated, 0]]);
  });

  it('counts ledger writes bracketed by a quoted or a backtick key through its dependency type, and no read or unrelated method', () => {
    const file = 'test/fixtures/ledger-store-writes.ts';
    expect(projectStoreWrites([file], storeWriteMethods())).toEqual([[file, 2]]);
  });

  it('counts proposal writes bracketed by a quoted or a backtick key through its dependency type, and no read or unrelated method', () => {
    const file = 'test/fixtures/proposal-store-writes.ts';
    expect(projectStoreWrites([file], storeWriteMethods())).toEqual([[file, 2]]);
  });

  it('src/api/ makes no more store writes than its ceiling (HB-1621)', () => {
    const writes = storeWriteMethods();
    const perFile = projectStoreWrites(apiFiles(), writes).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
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

  it('counts kept promise tails and running status objects, including a status exposed to another file', () => {
    const tails = [
      'class Service {',
      '  #tail: Promise<void> = Promise.resolve();',
      '  append() { this.#tail = this.#tail.then(save); }',
      '}',
      'function shared() {',
      '  let last = Promise.resolve();',
      '  return () => { const next = last.then(read); last = next.catch(ignore); return next; };',
      '}',
      'function local() { let step = Promise.resolve(); step = step.then(read); return step; }',
    ].join('\n');
    expect(countPromiseMaps(tails)).toBe(2);
    expect(countPromiseMaps('let tail = Promise.resolve<void>(); function append() { tail = tail.then(save); }')).toBe(1);
    const statuses = [
      "let current = { status: 'idle' };",
      "function start() { if (current.status === 'running') return current; current = take(); }",
      "function createBuilds() {",
      "  let build = { running: false };",
      "  return { status: () => build, start() { build = { running: true }; } };",
      "}",
    ].join('\n');
    expect(inFlightByHand(statuses).sort()).toEqual(['build', 'current']);
  });

  it('counts an imported work question under its alias alongside boolean ports', () => {
    const source = `import { isBusy as reserved } from './coordination/busy.js';
      reserved(id); deps.isBusy?.(id); isBusy(id);
      function local(reserved: () => boolean) { return reserved(); }`;
    expect(countWorkQuestions(source)).toEqual({ isBusy: 3, busyNow: 0, createAgentBusy: 0 });
  });

  it('counts the old agent work questions outside coordination (HB-1663)', () => {
    const calls = { isBusy: 0, busyNow: 0, createAgentBusy: 0 };
    for (const file of sourceFiles('src')) {
      if (file.startsWith(join('src', 'orchestrator', 'coordination') + sep)) continue;
      const source = read(file);
      if (!/\b(isBusy|busyNow|createAgentBusy)\b/.test(source)) continue;
      const counted = countWorkQuestions(source);
      calls.isBusy += counted.isBusy;
      calls.busyNow += counted.busyNow;
      calls.createAgentBusy += counted.createAgentBusy;
    }
    expect(calls).toEqual({ isBusy: 16, busyNow: 0, createAgentBusy: 0 });
  });

  it('src/ keeps no more Maps of promises than its ceiling (HB-1622)', () => {
    const files = srcFiles();
    expect(files).toContain(join('src', 'orchestrator', 'lifecycle', 'rebuildQueue.ts'));
    expect(files.some((f) => f.startsWith(join('src', 'util')))).toBe(false);
    const n = files.reduce((sum, f) => sum + countPromiseMaps(read(f)), 0);
    expect(n, [
      `${HOW} A promise Map or a retained promise tail was added.`,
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

  it('registerRoutes has no more named ports than its ceiling (HB-1619)', () => {
    const files = new Set([routesPath, ...areaBuilders().map(b => b.file)]);
    const names = [...files].flatMap(file => latePortNames(read(file), file));
    expect(names.length).toBeGreaterThan(0);
    expect(names.length, `${HOW} A new named port is a new cycle of the wiring: build the service it reaches first, or give the rule to the service that owns it. Now: ${names.join(', ')}`)
      .toBeLessThanOrEqual(CEILING.rootLatePorts);
    expect(names.length, `${HOW} Fewer named ports: lower rootLatePorts to ${names.length}. Now: ${names.join(', ')}`).toBe(CEILING.rootLatePorts);
  });

  it('counts port declarations in an oddly named builder, including an aliased call with wrapped inputs', () => {
    const root = `import { createChatServices } from './chat/example.js';
      function buildRouteServices() { return createChatServices(); }`;
    const helper = `import { latePorts as deferred } from '../latePorts.js';
      export function createChatServices() { const late = deferred(({ first: true, last: true } as const)); }`;
    const readFixture = (file: string) => file === routesPath ? root : helper;
    const files = areaBuilders(routesPath, readFixture, ['buildRouteServices']).map(b => b.file);
    expect(files.flatMap(file => latePortNames(readFixture(file), file))).toEqual(['first', 'last']);
  });

  it('registerRoutes names no more consts above their declaration than its ceiling (HB-1619)', () => {
    const source = read('src/api/routes.ts');
    const names = ['buildRouteServices', 'buildSignInServices', 'registerInstallSignIn'].flatMap(name => rootForwardRefs(serviceBuilderLines(source, name)))
      .concat(areaBuilders().flatMap(({ file, name }) => rootForwardRefs(serviceBuilderLines(read(file), name))));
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

  it.each([
    ['aliased tag helper', 'return step(argsForTag(id, to));'],
    ['spread after the command', "return step(['image', ...inspectArgs(id)]);"],
    ['reassigned argument list', 'let args: string[] = []; args = argsForTag(id, to); return step(args);'],
  ])('finds an outside derived-build argument list (%s, HB-1666)', (_name, operation) => {
    const root = mkdtempSync(join(tmpdir(), 'hb-argv-origin-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    for (const dir of ['domain', 'providers']) mkdirSync(join(root, 'src', dir), { recursive: true });
    const builders = `export function tagArgs(from: string, to: string) { const verb = 'tag'; return [verb, from, to]; }
                      export function inspectArgs(ref: string) { return ['inspect', '--format', '{{.Id}}', ref]; }`;
    for (const dir of ['domain', 'providers']) {
      writeFileSync(join(root, 'src', dir, 'imageArgs.ts'), builders);
      writeFileSync(join(root, 'src/providers/derivedBuild.ts'),
        `import { spawn } from 'node:child_process';
         import { tagArgs as argsForTag, inspectArgs } from '../${dir}/imageArgs.js';
         const step = (args: string[]) => spawn('docker', args);
         export function execute(id: string, to: string) { ${operation} }`);
      expect(derivedDockerArgvOrigins(root)).toEqual(dir === 'domain' ? [expect.stringContaining('src/domain/imageArgs.ts')] : []);
    }
  });

  it('keeps image inspect, tag and rmi argument lists inside the provider (HB-1666)', () => {
    const hits = derivedDockerArgvOrigins('.');
    for (const file of filesOutsideProviders()) {
      const source = read(file);
      if (!/['"`](?:image|tag|rmi)['"`]/.test(source)) continue;
      walkRuntime(parseAst(source, { lang: 'ts' }), node => {
        if (node.type !== 'ArrayExpression') return;
        const [first, second] = node.elements;
        if (first?.type !== 'Literal') return;
        if ((first.value === 'image' && second?.type === 'Literal' && second.value === 'inspect') ||
            (first.value === 'tag' && node.elements.length >= 3) ||
            (first.value === 'rmi' && node.elements.length >= 2)) hits.push(file + ': ' + source.slice(node.start, node.end));
      });
    }
    expect(hits, `Give the caller a typed image operation in src/providers/. Found: ${hits.join('\n')}`).toHaveLength(CEILING.dockerImageArgvOutsideProviders);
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
