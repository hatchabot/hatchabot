import type { CompositeTelegramProvisioner } from '../../channels/composite.js';
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';
import { applyWorkspace, botPollState, findExistingBot, inspectWorkspace } from './adopt.js';
import { AgentBusyError, whileBusy } from '../coordination/busy.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import type { OperationRecorder } from '../coordination/operations.js';
import { listCrons } from '../schedules/crons.js';
import { discoverOpenclawAgents, quiesceOpenclawBots, restartByHand } from './openclawImport.js';
import { autoSnapshot } from '../files/snapshots.js';
import {
  migrateCrons,
  openclawAgentEntryForWorkspace,
  readOpenclawCronStore,
  rewriteWorkspaceFiles,
  selfPathReplacements,
  type SkippedWorkspaceFile,
} from './cronImport.js';
import { MAX_DATA_SOURCES } from '../apps/dataSourceLimits.js';
import { scanWorkspacePaths } from './dataPaths.js';
import { NO_OPS_DOOR } from '../../ops/opsServer.js';

type PartialPaths = { partial: true; skipped: SkippedWorkspaceFile[] };

/**
 * What an adopt says about the source's scheduled tasks. `changed`: carried
 * before, and edited in the old workspace since, so not brought (HB-1200).
 */
export type AdoptCrons = { total: number; carried: number; failed: number; deferred?: number; changed?: number; error?: string; notReady?: boolean };
/** How long a deferred adopt waits for its agent's gateway to answer, from the first pass that
 *  found the agent running, before its tasks count as failed. */
const ADOPT_WAIT_MS = 24 * 3600_000;
/** Bound the stored JSON size, including quotes, control characters and lone surrogates. */
function summaryField(value: string, limit: number): string {
  let short = '';
  for (const char of value) {
    limit -= JSON.stringify(char).length - 2;
    if (limit < 0) return short + '…';
    short += char;
  }
  return short;
}

/** Keep room for recovery instructions and JSON escaping in the 2,000-character timeline detail. */
function taskNames(names: string[]): string {
  const shown: string[] = [];
  let used = 0;
  for (const name of names) {
    const short = summaryField(name, 120);
    used += JSON.stringify(short).length + 2;
    if (used > 850) break;
    shown.push(short);
  }
  if (shown.length < names.length) shown.push(`and ${names.length - shown.length} more`);
  return shown.length ? ` (${shown.join(', ')})` : '';
}

/** A deferred adopt whose gateway did not answer is looked at again this often, not every pass. */
const ADOPT_RETRY_MS = 3600_000;
/**
 * How long the quick pass's re-point waits for the agent's files turn, under
 * its busy flag, before it is refused and left for the next pass. What holds
 * the turn without the flag (a snapshot by hand, a template or share read)
 * ends within it as a rule; a turn held for good cost the agent 2 minutes of
 * every 5 refused as busy at the turn's full limit (HB-1466). The adopt's own
 * re-point waits that full limit (CORE_FILES_WAIT_MS).
 */
export const ADOPT_PASS_TURN_WAIT_MS = 5_000;

/**
 * Bringing in what was made outside Hatchabot (HB-0808 step 12): the
 * OpenClaw agents already installed for the user this server runs as,
 * quieting their bots before Hatchabot takes them, the folders a
 * workspace names, and a workspace copied into an agent that exists here,
 * with its own paths and scheduled tasks pointed at the copy.
 *
 * Its state: which deferred adopts have been found running and for how long
 * (`adoptRan`), when each was last tried (`adoptLastTry`), which were said to
 * be waiting (`adoptWaitSaid`), and which had their re-point refused
 * (`adoptRefused`). All caches: the adopts themselves are
 * the store's (`adopt_pending`), and the schedules' quick pass gives them
 * their turn (`finishDeferredAdopts`).
 *
 * Nothing here knows about HTTP: a route checks who is asking (the machine's
 * owner only: these read and write this machine's folders), asks this, and
 * words the answer.
 */
export interface Adopts {
  /** Every OpenClaw agent installed for the user this server runs as. */
  openclawAgents(): ReturnType<typeof discoverOpenclawAgents>;
  /** Disable the named bots in OpenClaw and restart its gateway once (quiesceOpenclawBots). Its refusals are thrown. */
  quiesce(accountIds: string[]): ReturnType<typeof quiesceOpenclawBots>;
  /** External host folders an adopted workspace references: as many as one agent can hold, and how many more there are. */
  scanPaths(path: string): Promise<{ candidates: string[]; more: number }>;
  /** What would be adopted from this folder, and the bot it already owns (never its token). AdoptError when it cannot be. */
  inspect(path: string): Promise<Record<string, unknown>>;
  /**
   * The snapshot an adopt into a running agent takes first (it overwrites
   * memory files), in the agent's files turn. One that fails is logged and
   * the adopt goes on. A turn that does not come (its time limit, or the
   * service stopping) is refused (AgentBusyError) before anything changed:
   * the adopt is not made without its way back.
   */
  snapshotBefore(agent: Agent): Promise<void>;
  /** Copy the workspace into the agent, then point its own paths and tasks at the copy (now, or once it runs). */
  adoptInto(agent: Agent, path: string): Promise<{ files: number; bytes: number; crons: AdoptCrons; paths?: PartialPaths }>;
  /**
   * Point an adopted workspace's own absolute paths at the container copy, in
   * its files and its tasks. Undefined when another operation held the agent,
   * or its files turn did not come in time.
   */
  repointAdopted(agent: Agent, path: string, deferred?: boolean, wait?: boolean): Promise<AdoptCrons | undefined>;
  /** Adopts that could not re-point yet (stopped, or busy then): each runs once its agent is running. */
  finishDeferredAdopts(): Promise<void>;
}

/** What the adopts need from the process they run in. Functions only, so a test hands them fakes. */
export interface AdoptsDeps {
  store: Store;
  /** Who records an adopt's operation (its row, and the journal its lines go to). */
  operations: OperationRecorder;
  secrets: SecretStore;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** Telegram's provisioner (an adopted workspace's bot). */
  channel: CompositeTelegramProvisioner;
  /** A note in the owner's Hatchabot agent conversation (the ops notifier). */
  notify: (ownerId: string, body: string) => void;
  /**
   * The agent's core-files turn (the agent files service's, coreFileTurns.ts):
   * the re-point's rewrite of its files and the snapshot an adopt takes first
   * take it, as every other writer and reader of them does (HB-0629).
   * `waitMs`: how long it waits for the turn (CORE_FILES_WAIT_MS when left
   * out); the quick pass's re-point waits ADOPT_PASS_TURN_WAIT_MS.
   */
  withCoreFilesTurn: <T>(agentId: string, fn: () => Promise<T>, waitMs?: number) => Promise<T>;
  /**
   * What a Start runs once it is up (the after-start's startHooksFor), for an
   * agent an adopt started again: its waiting app install among it (HB-1756).
   */
  afterStart: (agentId: string) => void;
}

export function createAdopts(deps: AdoptsDeps): Adopts {
  const { store, secrets, providerFor, trace } = deps;
  /** Deferred adopts already said to be waiting for their gateway (said once). */
  const adoptWaitSaid = new Set<string>();
  /**
   * Adopts (agent + path) whose re-point was refused, until one runs, fails,
   * or finds the agent stopped, or the record goes. The refusal is said once
   * (`adopt.repoint_busy`), not at every pass of a run of them, and the next
   * pass goes straight to the re-point, with no look at its gateway first
   * (HB-1466).
   */
  const adoptRefused = new Set<string>();
  /**
   * Deferred adopts whose re-point failed (not refused), said once for a run
   * of failures: tried hourly, every one said filled the 200 events an agent
   * keeps in about eight days (HB-1476). Let go once one runs.
   */
  const adoptFailSaid = new Set<string>();

  // Tasks still owed according to this agent's carried records. When its
  // gateway is unavailable, a recorded copy cannot be checked for deletion.
  const pendingTasks = (agentId: string, sourceId: string) => {
    const read = readOpenclawCronStore(sourceId);
    const carried = new Set(store.carriedTasks(agentId).filter((k) => k.sourceAgent === sourceId && k.copyId).map((k) => k.sourceId));
    return { read, pending: read.crons.filter((c) => !c.sourceId || !carried.has(c.sourceId)) };
  };

  /**
   * Point an adopted workspace's OWN absolute paths (its old workspace and
   * agentDir) at the container copy, in both its files and its crons, so
   * references resolve. Best-effort: it never fails the adopt itself. Held
   * under the busy guard (the long cron migration must not race a rebuild or
   * a delete), and only for a RUNNING agent: against a stopped one the cron
   * gateway never answers. Undefined when another operation held the agent,
   * or its files turn did not come in time; the pending record stays for the
   * next try. `deferred`: run from the pending list, so only while that
   * adopt is still the agent's pending one (a newer adopt made since
   * replaced or dropped it), with a short readiness poll. `wait`: a gateway
   * not answering yet keeps the record for a later pass
   * (finishDeferredAdopts decides, within its day). Otherwise, as for an
   * adopt into a running agent (its answer says the tasks were not carried),
   * the record goes (final audit, 2026-10-22). The files are rewritten in
   * the agent's files turn, taken under the busy flag: a snapshot by hand,
   * a template or a share read them one at a time while the pass rewrote
   * them one at a time, and stored some from before and some from after
   * (HB-0629). A turn that does not come in time is refused like a busy
   * flag: the record stays for a later pass. `refused` says it was one of
   * those two (AgentBusyError), not a failure (HB-1466). From the pending
   * list it waits ADOPT_PASS_TURN_WAIT_MS for the turn, not the full limit:
   * it holds the busy flag while it waits.
   */
  const repoint = async (agent: Agent, path: string, deferred = false, wait = false, pendingAt?: string): Promise<{ crons?: AdoptCrons; refused: boolean; paths?: PartialPaths }> => {
    let crons: AdoptCrons = { total: 0, carried: 0, failed: 0 };
    const agentName = summaryField(agent.name, 100);
    let selfEntry: ReturnType<typeof openclawAgentEntryForWorkspace>;
    const pendingRow = () => store.listAdoptPending().find((r) => r.agentId === agent.id && r.path === path);
    const at = pendingAt ?? pendingRow()?.at;
    const names: string[] = [];
    let paths: PartialPaths | undefined;
    // A terminal line and the right generation go together. A failed timeline
    // write rolls the deletion back and leaves the next pass to try again.
    const finish = (message?: string) => {
      if (at === undefined) return;
      let ended: boolean;
      try {
        ended = store.transact(() => {
          if (!store.clearAdoptPending(agent.id, path, at)) return false;
          if (deferred) store.recordEvent(agent.id, message ? 'adopt.deferred_failed' : 'adopt.deferred_done',
            message ? { message, total: crons.total, failed: crons.failed } : { ...crons, ...(paths ? { pathsPartial: true } : {}) });
          return true;
        });
      } catch (err) {
        trace(agent.id)('adopt.repoint_failed', { error: String(err).slice(0, 200) });
        return;
      }
      if (ended && message) deps.notify(agent.ownerId, message);
    };
    let stale = false;
    let refused = false;
    const ran = await whileBusy(agent.id, 'adopt-repoint', async () => {
      if (deferred && (at === undefined || pendingRow()?.at !== at)) { stale = true; return true; }
      // Where it runs, read under the flag: the caller's copy was read before
      // a wait (the quick pass's look at its gateway), and an agent moved to
      // another machine meanwhile had its files and tasks written through the
      // old one (HB-0978). Not running now: the record waits for the next pass.
      const now = store.getAgent(agent.id);
      if (!now?.runtimeRef || now.state !== 'RUNNING') { stale = true; return true; }
      selfEntry = openclawAgentEntryForWorkspace(path);
      if (deferred && !selfEntry) throw new Error('The OpenClaw source config or workspace entry is unavailable.');
      const provider = providerFor(now.hostId);
      if (selfEntry) {
        const runtimeRef = now.runtimeRef;
        const pairs = selfPathReplacements(selfEntry, now.slug);
        await deps.withCoreFilesTurn(agent.id, async () => {
          try {
            const rewrite = await rewriteWorkspaceFiles(
              { provider, log: trace(agent.id) },
              runtimeRef,
              now.slug,
              pairs,
            );
            if (pairs.length && !rewrite.rewrote) paths = { partial: true, skipped: rewrite.skipped ?? [] };
          } catch (err) {
            paths = { partial: true, skipped: [] };
            trace(agent.id)('adopt.path_rewrite_skipped', { error: String(err).slice(0, 200) });
          }
        }, deferred ? ADOPT_PASS_TURN_WAIT_MS : undefined);
      }
      try {
        crons = await migrateCrons(
          { store, provider, log: trace(agent.id) },
          agent.id,
          path,
          { entry: selfEntry, ...(deferred ? { readyTries: 2, onFailedTask: (name: string) => names.push(name) } : {}) },
        );
      } catch (err) {
        if (deferred) throw err;
        trace(agent.id)('cron.migrate_skipped', { error: String(err).slice(0, 200) });
      }
      // The source's task store could not be read at all (locked by its
      // OpenClaw, out of reach, damaged): read as no tasks, the pending adopt
      // was cleared and its tasks forgotten with nothing said (HB-0979). Kept
      // for a later pass within its day, as a gateway that did not answer is.
      const unread = !!crons.error && crons.total === 0;
      if ((crons.notReady || unread) && wait && pendingRow()) {
        // Its gateway did not answer yet (just started, or its runner is out
        // of reach): the next pass tries again. Said once.
        if (!adoptWaitSaid.has(`${agent.id}\n${path}`)) {
          adoptWaitSaid.add(`${agent.id}\n${path}`);
          trace(agent.id)('adopt.deferred_waiting', { total: crons.total, ...(unread ? { error: crons.error } : {}) });
        }
        return true;
      }
      adoptWaitSaid.delete(`${agent.id}\n${path}`);
      // Deferred tasks that did not come after all: the answer had said "deferred".
      let message: string | undefined;
      if (deferred && (crons.failed > 0 || crons.error)) {
        const failed = crons.failed > 0
          ? `${crons.failed} of the ${crons.total} scheduled task${crons.total === 1 ? '' : 's'} adopted into ${agentName} could not be brought over${crons.notReady ? ' (its gateway did not answer for a day)' : ''}.`
          : '';
        const unreadable = crons.error
          ? `${failed ? ' ' : ''}The scheduled tasks of the OpenClaw agent adopted into ${agentName} could not ${unread ? 'be read' : 'all be read'} (${summaryField(crons.error, 160)}), so ${unread ? 'none of them' : 'not all of them'} came over.`
          : '';
        message = `${failed}${unreadable}${names.length ? ' Missing tasks' + taskNames(names) + '.' : ''} Add them again in its Tasks page.`;
      }
      finish(message);
      return true;
    }).catch((err) => {
      // A concurrent op holds the flag, or its files turn did not come (both
      // AgentBusyError): it waits for a later pass, said once for a run of
      // them. Anything else failed it: said each time, and its record waits
      // for the hourly try (HB-1466). Neither is fatal.
      refused = err instanceof AgentBusyError;
      if (!refused && pendingAt !== undefined && !wait) {
        // The hourly retry was for this particular adopt. A newer adopt of
        // the same folder, or one already completed, has no failure to report.
        if (pendingRow()?.at === pendingAt) {
          const source = summaryField(selfEntry?.id ?? path, 120);
          let missing = names;
          if (selfEntry) {
            try { missing = pendingTasks(agent.id, selfEntry.id).pending.map((c) => c.name || c.sourceId || '(unnamed)'); }
            catch { /* The source or its carried records are unavailable. */ }
          }
          finish(`Could not finish bringing the scheduled tasks from ${source} into ${agentName} after a day${taskNames(missing)}. Adopt again, or add the missing tasks in its Tasks page.`);
        }
      } else if (!refused) {
        if (!deferred || !adoptFailSaid.has(`${agent.id}\n${path}`)) trace(agent.id)('adopt.repoint_failed', { error: String(err).slice(0, 200) });
        if (deferred) adoptFailSaid.add(`${agent.id}\n${path}`);
      } else if (!adoptRefused.has(`${agent.id}\n${path}`)) {
        adoptRefused.add(`${agent.id}\n${path}`);
        trace(agent.id)('adopt.repoint_busy', { error: String(err).slice(0, 120) });
      }
      return false;
    });
    if (!refused) adoptRefused.delete(`${agent.id}\n${path}`);
    if (ran) adoptFailSaid.delete(`${agent.id}\n${path}`);
    return { crons: ran && !stale ? crons : undefined, refused, paths };
  };
  const repointAdopted = async (agent: Agent, path: string, deferred = false, wait = false): Promise<AdoptCrons | undefined> =>
    (await repoint(agent, path, deferred, wait)).crons;
  /** Per deferred adopt (agent + path): how long its agent has been found running (ms, and when
   *  last seen running), and when it was last tried: a look at its gateway, or a re-point that
   *  ran or failed. A refused re-point is not counted, so the next pass tries again (HB-1466).
   *  In memory: a restart costs one early try and starts its day again. `at`: the adopt's own
   *  time (its record's), so the same folder adopted again gets its own day and first look (HB-1476). */
  const adoptRan = new Map<string, { ms: number; seen?: number; at?: string }>();
  const adoptLastTry = new Map<string, number>();
  /** Adopts that could not re-point yet (stopped, or busy then): each runs once its agent is running. */
  const finishDeferredAdopts = async () => {
    const now = Date.now();
    const live = new Set<string>();
    for (const { agentId, path, at } of store.listAdoptPending()) {
      const key = `${agentId}\n${path}`;
      live.add(key);
      const a = store.getAgent(agentId);
      if (!a || a.state === 'DELETED' || a.state === 'ARCHIVED') { store.clearAdoptPending(agentId, path, at); continue; }
      // The same folder adopted again since: a new adopt, with its own first
      // look, its own day and its own words, not the older one's (HB-1476).
      if (adoptRan.has(key) && adoptRan.get(key)!.at !== at) {
        adoptRan.delete(key); adoptLastTry.delete(key); adoptWaitSaid.delete(key); adoptFailSaid.delete(key);
      }
      // Its day counts only while the agent runs: stopped, the clock stops
      // (counted on, a start after a day gave up at once while the gateway
      // booted; started afresh, sleeping and waking meant it never gave up).
      // Review of the final-audit fixes, 2026-10-22.
      const ran = adoptRan.get(key) ?? { ms: 0 };
      if (a.state !== 'RUNNING' || !a.runtimeRef) { adoptRan.set(key, { ms: ran.ms, at }); adoptLastTry.delete(key); adoptRefused.delete(key); continue; }
      adoptRan.set(key, { ms: ran.ms + (ran.seen === undefined ? 0 : now - ran.seen), seen: now, at });
      if (agentWorkRefusal(a.id)) continue;
      // Its day starts when it is first found running, not at the adopt
      // (one started two days later got a single try), and a gateway that did
      // not answer is looked at again hourly, not every pass: each look held
      // the agent busy for minutes (final audit, 2026-10-22).
      const last = adoptLastTry.get(key);
      if (last !== undefined && now - last < ADOPT_RETRY_MS) continue;
      adoptLastTry.set(key, now);
      const wait = adoptRan.get(key)!.ms < ADOPT_WAIT_MS;
      // Refused last time, it goes straight to the re-point: that try got
      // past any look. A look at every pass of a run of refusals started a
      // CLI in the agent every 5 minutes (HB-1466). The cost, when its
      // gateway stopped answering meanwhile: the re-point's readiness check
      // holds the busy flag for two CLI starts (`openclaw cron list` in the
      // agent, 4–8 s each on 2026.9) and 4 s of sleep, up to about 2 minutes
      // if both time out; then the adopt is back to the hourly look.
      if (wait && !adoptRefused.has(key)) {
        // One look at its gateway, outside the busy guard: not up yet, the agent stays free.
        // On a machine this server does not know (a runner removed), not up
        // either: it threw out of the whole pass, every pass, and the adopts
        // after it never ran (HB-1476).
        const ref = a.runtimeRef;
        const up = await Promise.resolve().then(() => listCrons(providerFor(a.hostId), ref, a.slug)).then(() => true, () => false);
        if (!up) {
          if (!adoptWaitSaid.has(key)) { adoptWaitSaid.add(key); trace(a.id)('adopt.deferred_waiting', {}); }
          continue;
        }
      }
      const { refused } = await repoint(a, path, true, wait, at);
      // Refused (another operation held it, or its files turn did not come in
      // time): the next pass tries again. The hour is for a gateway that did
      // not answer and a re-point that failed; a refusal waited it too
      // (HB-1466).
      if (refused) adoptLastTry.delete(key);

    }
    for (const k of [...adoptRan.keys()]) if (!live.has(k)) { adoptRan.delete(k); adoptLastTry.delete(k); }
    // And what was said of an adopt whose record went another way (its agent
    // deleted or archived, a newer adopt): kept, the same folder adopted
    // again later was never said to wait (HB-1476).
    for (const set of [adoptRefused, adoptWaitSaid, adoptFailSaid]) for (const k of [...set]) if (!live.has(k)) set.delete(k);
  };

  return {
    openclawAgents: () => discoverOpenclawAgents({ store, secrets }),
    quiesce: (ids) => quiesceOpenclawBots(ids),
    scanPaths: async (path) => {
      const found = await scanWorkspacePaths(path);
      return { candidates: found.slice(0, MAX_DATA_SOURCES), more: Math.max(0, found.length - MAX_DATA_SOURCES) };
    },

    inspect: async (path) => {
      const preview = inspectWorkspace(path);
      // Surface the bot this workspace already owns. The token never leaves
      // the server — the caller only needs to know one exists, and whether
      // taking it over is safe right now.
      const bot = findExistingBot(path);
      return {
        ...preview,
        existingBot: bot
          ? {
              accountId: bot.accountId,
              sourceAgentId: bot.sourceAgentId,
              allowFrom: bot.allowFrom,
              enabledInSource: bot.enabledInSource,
              channelOffInSource: bot.channelOffInSource,
              polling: await botPollState(bot.botToken),
              // How the owner restarts this machine's gateway once the account is off, as the hand-over does (HB-1282).
              restartCommand: restartByHand(),
            }
          : undefined,
      };
    },

    // In the files turn: taken beside a change that writes several files (setup
    // values, a push, a restore, an upload), it held some from before that
    // change and some from after (HB-0629). Its machine as it is at its turn.
    // A snapshot that fails is logged and the adopt goes on, as it always
    // did. A turn that does not come rejects with the turn's own refusal,
    // and nothing has changed yet: the route answers it, rather than adopt
    // over the files with no snapshot at all.
    snapshotBefore: (agent) => deps.withCoreFilesTurn(agent.id, async () => {
      try {
        const now = store.getAgent(agent.id) ?? agent;
        await autoSnapshot({ store, provider: providerFor(now.hostId), log: trace(agent.id) }, agent.id, 'pre-adopt');
      } catch (err) {
        trace(agent.id)('snapshot.auto_failed', { agentId: agent.id, reason: 'pre-adopt', error: String(err) });
      }
    }),

    adoptInto: async (agent, path) => {
      const res = await applyWorkspace(
        { store, operations: deps.operations, opsDoor: NO_OPS_DOOR, secrets, provider: providerFor(agent.hostId), channel: deps.channel,
          log: trace(agent.id), afterStart: deps.afterStart },
        agent.id,
        path,
      );
      // Repoint the agent's OWN absolute paths (its old workspace/agentDir) at
      // the container copy, in both its files and its crons, so references
      // resolve. Best-effort — neither ever fails the adopt itself. Held under
      // the busy guard (the long cron migration must not race a rebuild/delete)
      // and only attempted when the agent is actually RUNNING — against a
      // STOPPED container the cron gateway never answers, so it would hang the
      // readiness probe and then mislabel every cron "failed".
      const freshAgent = store.getAgent(agent.id)!;
      let crons: AdoptCrons = { total: 0, carried: 0, failed: 0 };
      const selfEntry = openclawAgentEntryForWorkspace(path);
      // Remembered until it has run: into a stopped agent, or one busy
      // just now, it runs once the agent is running (finishDeferredAdopts).
      // The answer said "deferred" while nothing kept the work (review
      // 2026-10-22, A39).
      if (selfEntry) store.setAdoptPending(agent.id, path, new Date().toISOString());
      else store.dropAdoptPending(agent.id);
      /**
       * The tasks its record carries later, as the answer says them: those it
       * will add, not every task read (HB-1475 review). One carried here
       * before is not: its copy cannot be looked for while the agent's
       * gateway is down, and is taken as there (deleted since, it is added
       * once the agent runs, and its timeline says how many came). A task
       * with no record (one from a store with no ids has none), or whose
       * record names no copy, is.
       */
      const putOff = (entry: NonNullable<typeof selfEntry>): AdoptCrons => {
        const { read, pending } = pendingTasks(agent.id, entry.id);
        let later: AdoptCrons = { total: read.crons.length, carried: 0, failed: 0, ...(pending.length ? { deferred: pending.length } : {}) };
        if (read.error) later = { ...later, error: read.error };
        return later;
      };
      let paths: PartialPaths | undefined;
      if (freshAgent.runtimeRef && freshAgent.state === 'RUNNING') {
        const result = await repoint(freshAgent, path);
        const done = result.crons;
        paths = result.paths;
        // Not re-pointed, its record kept (another operation held the agent,
        // its files turn did not come in time, or it stopped meanwhile): put
        // off as into a stopped agent, and said so. It answered no tasks at
        // all (HB-1466).
        if (done) crons = done;
        else if (selfEntry && store.listAdoptPending().some((r) => r.agentId === agent.id && r.path === path)) crons = putOff(selfEntry);
      } else if (selfEntry) {
        // Agent isn't running (adopted into a STOPPED agent): defer the crons
        // rather than attempt them against a down gateway. Report honestly.
        crons = putOff(selfEntry);
      }
      return { ...res, crons, ...(paths ? { paths } : {}) };
    },

    repointAdopted,
    finishDeferredAdopts,
  };
}
