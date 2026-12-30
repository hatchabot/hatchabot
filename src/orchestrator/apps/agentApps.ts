import { boundedOperationOutcome } from '../../domain/consoleIdentityShape.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { AppPendingStore } from '../../store/appPendingStore.js';
import type { AgentApp, Store } from '../../store/store.js';
import { changeAgentApp, noteAppStop, stopMark } from './restoredApp.js';
import { appChoices, guidanceAfterChange, legacyCreationRequest, putTasksBack, TASKS_BACK, type AppOpParams } from './appOperations.js';
import { ALLOW_SHARED, appOwnValues, dropAppPendingInTurn, onePendingChange, pendingSecretRefs, resolvePendingValues, stashOldPendingSecrets, stashPendingSecrets } from './appPending.js';
import {
  appChat,
  AppError,
  appJobs,
  appPaths,
  appTaskNames,
  checkCodeSize,
  currentSha,
  fieldsToAsk,
  installRelease,
  manifestAt,
  mergeConfig,
  mirrorDir,
  outcome,
  refCommit,
  parseSource,
  releaseTar,
  removeTasks,
  repoFor,
  resolveRequested,
  sq,
  staleFilledFields,
  switchTo,
  type AgentFacts,
  type AppManifest,
  type Git,
  type InstallDeps,
  type Installed,
} from './apps.js';
import { AgentBusyError, freedWithin, heldFor, OWED_BUSY_WAIT_MS, OWED_BUSY_WAITS, whileBusy } from '../coordination/busy.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import { beginOperation, rethrowIfCrash, SimulatedCrash, type OperationRecorder, type OpHandle } from '../coordination/operations.js';
import { slugForNew } from '../coordination/agentName.js';
import { agentTimeZone } from '../schedules/timezone.js';
import { cachedReads, keyedLock, rounds } from '../../util/queues.js';

/**
 * The apps installed in agents (HB-0808; docs/apps-in-agents.md): a codebase
 * with a hatchabot.json, installed into an agent as a release with its config,
 * tests and scheduled commands, updated, rolled back and stopped; and an
 * install that waits for a new agent's setup to finish (a new agent "from a
 * repo"). Reading the source and working inside the agent is
 * src/orchestrator/apps/apps.ts; an install cut off by a restart is
 * appOperations.ts; a waiting install's secrets are appPending.ts. This is the
 * rules the API put round them.
 *
 * Its state, both locks (docs/architecture.md, "In-memory state,
 * sorted"):
 *  - `appAccountLocks`: installs and updates of one app on one account, one
 *    at a time (`oneAppAtATime`);
 *  - `pendingRuns`: one run of a waiting install per agent, and one more
 *    wanted (`runPendingApp`, a `rounds`). The request itself waits in the store
 *    (agent_app_pending), and the start runs it.
 * No timer of its own: a run its agent's other holder kept from running waits
 * for that holder (freedWithin, busy.ts), and that wait ends at `stopped`.
 *
 * The source is read on the host, so only the machine's owner may install or
 * update: the route checks who is asking. Nothing here knows about HTTP: a
 * route reads its request, asks this, and words the answer; a refusal is an
 * AppError (apps.ts), worded by the route's `appFail`.
 */
export interface AgentApps {
  /** What an install step inside this agent needs (its runtime, the facts it fills in, its timeline). The boot resume uses it too. */
  appDeps(a: Agent): InstallDeps;
  /** The agent's app as its page shows it, or null. */
  appView(a: Agent, includeGuidance?: boolean): AppView | null;
  /** Dismiss only the release the owner saw. */
  dismissGuidance(a: Agent, sha: string): boolean;
  /** The live settings compared with the facts that fill them, for the owner's App row. */
  settingsStatus(a: Agent): Promise<'current' | 'update-needed' | 'unknown' | undefined>;
  /** What a repo's manifest says, and what it will ask for. `name`: a new agent's, so its chat comes filled in for it. */
  inspect(source: string, ref: string, forNew?: { ownerId: string; name: string }): Promise<AppInspection>;
  /**
   * The install dialog's question before it asks "Install anyway?" (HB-0268):
   * the other live agents whose copy of `app` runs on the account of this
   * owner's connection, as the install's own check will find them (their
   * config files, read now), not every agent the account is attached to.
   * `agentId`: the agent it goes into, left out; none for a new agent.
   * Undefined when the owner has no such connection.
   */
  sharedAppCheck(ownerId: string, agentId: string | undefined, app: string, connectionId: string): Promise<{ email: string; clashes: string[] } | undefined>;
  /**
   * Install from a source into a running agent now (its page's Install).
   * Once it is in, the waiting install it supersedes goes: only the request
   * waiting when it began. When it fails, that request, if nothing had
   * failed it, is marked failed saying so, for Try again (HB-1736), and a
   * run of it under way ends at its lock. One saved while it ran is run
   * after it, whether it went in or not. `commit`: the one its inspection
   * read (a new agent's, whose SOUL.md came from it), installed whatever
   * `ref` points to now; the record keeps `ref` for Update (HB-1939).
   */
  installNow(a: Agent, source: string, ref: string, values: Record<string, unknown>, allowShared: boolean, requestedBy: string, fromCreation?: boolean, commit?: string): Promise<Installed>;
  /** The install waiting for this agent as its page shows it, or null. */
  pendingView(a: Agent): PendingView | null;
  /**
   * Try again (its page's): the waiting install's failure cleared, and its
   * run asked for when the agent runs. False when none waits. One
   * statement: a request that went meanwhile is not said to be retried.
   */
  retryPending(a: Agent, requestId: string): boolean;
  /**
   * Save an install to run once the agent is ready (a new agent from a
   * repo): checked now, run after setup. `missing`: required settings with
   * no value; `saved: false`: deleted or archived during submission.
   * `commit`: the one the page's inspection read, kept with the request so
   * its run, after a restart too, installs that release (HB-1939).
   */
  savePending(a: Agent, o: { source: string; ref: string; commit?: string; values: Record<string, unknown>; allowShared: boolean; fromCreation?: boolean }): Promise<PendingSaved>;
  /** Install the newest commit (or `ref`) from where it came. */
  update(a: Agent, had: AgentApp, o: { ref: string | null | undefined; values: Record<string, unknown> | null | undefined; allowShared: boolean; requestedBy: string }): Promise<AppUpdate>;
  /** Back to the release before the last install or update. */
  rollback(a: Agent, had: AgentApp, requestedBy: string): Promise<void>;
  /** Cancel the displayed waiting request. A general Stop can drop it here only while no App is installed. */
  cancelPending(a: Agent, requestId?: string): Promise<boolean>;
  /** Stop running it: its scheduled commands go, and a waiting install with them. How many tasks came off. */
  remove(a: Agent, had: AgentApp): Promise<number>;
  /**
   * Run the install waiting for this agent, if it runs. One run per agent at
   * a time; a call while one runs has it look again when it ends.
   * `failedToo` false: a request that failed is left for Try again (what
   * follows a start, a wake or a rebuild); true, the default: it is run again
   * too (Try again, setup's end). Kept from running by another holder of the
   * agent, it is asked again once that lets go (HB-1737). Settles when the
   * run ends, not that wait. Never rejects.
   */
  runPendingApp(agentId: string, opts?: { failedToo?: boolean }): Promise<void>;
  /** A waiting install's manifest where it is on this machine (the folder, or the git address's mirror), never fetched. */
  manifestHere(source: string, ref: string): Promise<AppManifest | undefined>;
  /**
   * At boot, before anything is served (index.ts, once): waiting app
   * installs from before v2.160.0 move their secret values out of the row.
   * Their manifest is read where it is on this machine (`manifestHere`),
   * never fetched; a row whose manifest can't be read is retried next boot.
   * Done once (a store migration's record). The routes' handle ran it until
   * HB-1619.
   */
  stashOldPendingSecrets(): Promise<void>;
}

/** GET /v1/agents/:id/app's `app`. */
export interface AppView {
  app: string; name: string; source: string; ref: string; sha: string; previousSha: string | null;
  guidance?: { reason: NonNullable<AgentApp['guidanceNotice']>; text?: string };
  installedAt: string; testOk: boolean | null; tasks: string[]; hasFilledSettings?: true;
}

/** GET /v1/agents/:id/app's `pending`: where the waiting install is from, since when, and its failure. */
export interface PendingView { requestId: string; source: string; since: string; error: string | null }

/** POST /v1/apps/inspect's answer. */
export interface AppInspection {
  sha: string; manifest: AppManifest; ask: ReturnType<typeof fieldsToAsk>; connections: NonNullable<AppManifest['connections']>;
  chat?: string | null;
}

export type PendingSaved = { missing: string[] } | { saved: false } | { saved: true; app: string; name: string };

/** `otherApp`: the source holds another app now (its manifest's `app`), at `sha`. */
export type AppUpdate = { unchanged: true } | { otherApp: string; sha: string } | { done: Installed; refreshed: string[] };

/**
 * What the apps read and write of the store: the install waiting for an
 * agent (AppPendingStore, on the Store's connection), and of the shared
 * Store the agent, its app record, what fills an app's settings in (its
 * Telegram account, its owner's Telegram and address), the owner's
 * connections and what each is attached to (one copy of an app per
 * account), the agent's operation under way, one transaction for an app
 * record and its operation, and the record of the boot's one-time move of
 * old rows' secrets. Nothing else of the Store is within its reach.
 */
export type AgentAppsStore = {
  appPending: Pick<AppPendingStore,
    'getAppPending' | 'setAppPending' | 'listAppPendingRows' | 'replaceAppPendingValues' | 'setAppPendingError' | 'deleteAppPending'>;
} & Pick<Store,
  | 'agentHold' | 'setAgentHold' | 'withAppSecretRead' | 'retireAppSecrets' | 'getAgent' | 'listAgents' | 'getAgentApp' | 'setAgentApp' | 'deleteAgentApp' | 'getChannelForAgent' | 'accountTelegram' | 'emailForOwner'
  | 'listConnections' | 'listConnectionAttachments' | 'listOperations' | 'activeOperationFor' | 'transact' | 'storeMigrationDone' | 'recordStoreMigration'>;

/** What the apps need from the process they run in. Functions only, so a test hands them fakes. */
export interface AgentAppsDeps {
  store: AgentAppsStore;
  /** Who records an install's, an update's and a roll back's operation (its row, and the journal its lines go to). */
  operations: OperationRecorder;
  /** A waiting install's secret values (appPending.ts). */
  secrets: SecretStore;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** Deleted or being deleted. */
  agentGone: (id: string) => boolean;
  /** Git for reading app sources on the host; tests hand in their own. */
  appGit: Git;
  /** Where the mirror of a git address is kept (beside the database). */
  appCacheDir: string;
  /** A line to the service's own log (not an agent's timeline). */
  warn: (detail: Record<string, unknown>, event: string) => void;
  /** Shutdown has begun: a waiting install's wait for its agent's other holder ends, and the install is left for the next start. */
  stopped: AbortSignal;
}

/** The request waiting when a direct install began (installNow), and that install's source: settled by the install before it lets the agent go. */
type Over = { was: { gen: string | null; error?: string }; source: string };

/** A waiting install kept from running by its agent's other holders every time it was asked (runPending): its failure, for Try again. */
const HELD_EVERY_TIME = 'Not installed: the agent was busy with other work every time this was tried. Try again once it is free.';

export function createAgentApps(deps: AgentAppsDeps): AgentApps {
  const { store, secrets, providerFor, trace, agentGone, appGit, appCacheDir } = deps;
  const waiting = store.appPending;

  const appFacts = (a: Agent): AgentFacts => ({
    slug: a.slug, name: a.name, timezone: agentTimeZone(),
    telegramAccount: store.getChannelForAgent(a.id, 'telegram')?.accountId,
    ownerTelegram: store.accountTelegram(a.ownerId), ownerEmail: store.emailForOwner(a.ownerId),
  });
  const appDeps = (a: Agent): InstallDeps => ({
    provider: providerFor(a.hostId), runtimeRef: a.runtimeRef!, facts: appFacts(a),
    log: (step, detail) => trace(a.id)(step, detail ?? {}),
  });
  const appView = (a: Agent, includeGuidance = true): AppView | null => {
    const r = store.getAgentApp(a.id);
    if (!r) return null;
    const m = r.manifest as AppManifest;
    return { app: r.app, name: m.name, source: r.source, ref: r.ref, sha: r.sha, previousSha: r.previousSha ?? null,
      ...(r.guidanceNotice ? { guidance: { reason: r.guidanceNotice, ...(includeGuidance ? { text: appChat(m, a.slug) ?? '' } : {}) } } : {}),
      ...(m.config?.fields.some((field) => field.from) ? { hasFilledSettings: true } : {}),
      installedAt: r.installedAt, testOk: r.testOk ?? null, tasks: m.tasks.map((t) => `${m.app}-${t.name}`) };
  };
  /**
   * Judged again once the lifecycle lock is held. The release fetch before it
   * can take minutes, and the agent row and app record read before it could
   * be gone by then: a move, a stop or another install landed meanwhile, and
   * the install then ran on the old host's runtime or recorded over the other
   * install (concurrency review, 2026-10-09).
   */
  const appStillAsWas = (a: Agent, had: ReturnType<typeof store.getAgentApp>): Agent => {
    const stale = (msg: string) => Object.assign(new AppError(msg), { stale: true });
    const now = store.getAgent(a.id);
    if (!now || now.state !== 'RUNNING' || !now.runtimeRef || now.migratedTo || now.hostId !== a.hostId || now.runtimeRef !== a.runtimeRef) {
      throw stale(`${a.name} changed while the release was fetched (it is ${now ? now.state.toLowerCase() : 'gone'}${now && now.hostId !== a.hostId ? ', on another machine' : ''}). Try again.`);
    }
    const cur = store.getAgentApp(a.id);
    if ((cur?.app ?? null) !== (had?.app ?? null) || (cur?.sha ?? null) !== (had?.sha ?? null) || (cur?.installedAt ?? null) !== (had?.installedAt ?? null)) {
      throw stale('Its app changed meanwhile (another install or update finished). Look again, then try again.');
    }
    return now;
  };

  /**
   * The accounts another agent's copy of an app runs on: the fields its own
   * manifest names for them, read from its config file in that agent.
   * Undefined when that cannot be told (not running, no such field, a file
   * that cannot be read): counted as a clash, as every attached agent was.
   */
  const appAccountsOf = async (other: Agent, theirs: NonNullable<ReturnType<typeof store.getAgentApp>>, kind: string): Promise<Set<string> | undefined> => {
    const om = theirs.manifest as AppManifest;
    const keys = (om?.connections ?? []).filter((c) => c.kind === kind && c.field).map((c) => c.field!);
    if (!keys.length || other.state !== 'RUNNING' || !other.runtimeRef) return undefined;
    try {
      const r = await providerFor(other.hostId).execShell(other.runtimeRef, `cat ${sq(`${appPaths(theirs.app).data}/${om.config?.file ?? 'config.json'}`)}`, { timeoutMs: 15_000 });
      if (r.code !== 0) return undefined;
      const cfg = JSON.parse(r.stdout) as Record<string, unknown>;
      return new Set(keys.map((k) => String(cfg?.[k] ?? '').trim().toLowerCase()).filter(Boolean));
    } catch { return undefined; }
  };
  /** A check's memo of other agents' accounts (appAccountsOf), each read once and kept for the check. */
  const accountsRead = () => cachedReads<Set<string> | undefined>({ keepMs: Infinity });
  /**
   * Other live agents already running this app on the account the values name
   * (e.g. the same mailbox): the account their copy is configured with, not
   * every account attached to them (one attached for something else blocked
   * it, HB-0261). `seen`: their accounts, read once per check. Each clash is
   * that agent and that account (`key`); its name is only for saying so.
   */
  const sharedAppConflicts = async (a: Agent, m: AppManifest, values: Record<string, unknown>,
    seen = accountsRead()): Promise<Array<{ key: string; name: string }>> => {
    const out: Array<{ key: string; name: string }> = [];
    for (const c of m.connections ?? []) {
      const email = c.field ? String(values[c.field] ?? '').trim().toLowerCase() : '';
      if (!email) continue;
      const conn = store.listConnections(a.ownerId).find((x) => x.kind === c.kind && x.email.toLowerCase() === email);
      if (conn) out.push(...await clashesOn(a.id, m.app, conn.id, c.kind, email, seen));
    }
    return out;
  };
  /** The other live agents running `app` on this connection's account `email` (sharedAppConflicts, the dialog's sharedAppCheck). */
  const clashesOn = async (agentId: string | undefined, app: string, connectionId: string, kind: string, email: string,
    seen: ReturnType<typeof accountsRead>): Promise<Array<{ key: string; name: string }>> => {
    const out: Array<{ key: string; name: string }> = [];
    for (const at of store.listConnectionAttachments(connectionId)) {
      const other = store.getAgent(at.agentId);
      if (!other || other.id === agentId || other.state === 'ARCHIVED' || other.state === 'DELETED') continue;
      const theirs = store.getAgentApp(other.id);
      if (theirs?.app !== app) continue;
      const key = `${other.id}\n${kind}`;
      const used = await seen.get(key, () => appAccountsOf(other, theirs, kind));
      if (!used || used.has(email)) out.push({ key: `${other.id}\n${kind}\n${email}`, name: other.name });
    }
    return out;
  };
  const sharedRefusal = (clashes: Array<{ name: string }>, m: AppManifest) => {
    const names = [...new Set(clashes.map((c) => c.name))];
    return Object.assign(new AppError(
      `${names.join(' and ')} already ${names.length > 1 ? 'run' : 'runs'} ${m.name} on the same account. Two copies would both answer every email. ` +
      'Stop the app there first, or use another account; or confirm you want both (allowShared).'), { conflict: names });
  };
  /**
   * The same check on the config the install will actually write (installRelease's
   * checkConfig): a mailbox from the manifest's default or the agent's old file
   * passed the check on the values alone, and an update never checked at all.
   * `kept`: the app is already this agent's, so a clash its old file already had
   * was accepted then (allowShared) and stays allowed; only a new one is refused.
   * The same agent on the same account, never the same name: another agent
   * of that name on another account passed as the one accepted (HB-0961).
   */
  const sharedConfigCheck = (a: Agent, m: AppManifest, allowShared: boolean, kept: boolean) => {
    const seen = accountsRead();
    return async (config: Record<string, unknown>, existing: Record<string, unknown>) => {
      if (allowShared) return;
      const before = new Set((kept ? await sharedAppConflicts(a, m, existing, seen) : []).map((c) => c.key));
      const clash = (await sharedAppConflicts(a, m, config, seen)).filter((c) => !before.has(c.key));
      if (clash.length) throw sharedRefusal(clash, m);
    };
  };
  /**
   * Installs and updates of one app on one account, one at a time: each checks
   * the others' records, and two running side by side both found none and both
   * went in on the same mailbox.
   */
  const appAccountLocks = keyedLock({ name: 'appAccountLocks' });
  const oneAppAtATime = <T>(ownerId: string, app: string, fn: () => Promise<T>): Promise<T> => appAccountLocks.run(`${ownerId}\n${app}`, fn);

  /** Recorded as it goes (appOperations.ts): its steps, and how it ended. A (simulated) dead process records nothing more. */
  const appOpFailed = (op: OpHandle | undefined, e: unknown) => {
    rethrowIfCrash(e);
    if (!op || op.get().status !== 'running') return;
    // Not put back (apps.ts kept its staging folder): held for the owner's
    // choice, as after a restart, not failed as if nothing were left to do (#106).
    if ((e as { held?: boolean })?.held) {
      const row = op.get();
      op.hold(boundedOperationOutcome(String((e as Error)?.message ?? e), 500),
        (e as { tasksBack?: boolean }).tasksBack ? TASKS_BACK : appChoices(row.kind, row.params as unknown as AppOpParams));
    } else op.fail(e);
  };
  const withSteps = (d: InstallDeps, op: OpHandle): InstallDeps => ({ ...d, step: (k, detail) => op.step(k, detail) });
  /** The app record and its completed operation agree, or neither advances. `alsoThen`: more of the same change, in its transaction. */
  const recordAppChange = (op: OpHandle, slug: string, next: AgentApp, event: string, detail: Record<string, unknown>, message: string, alsoThen?: () => void): void => {
    store.transact(() => {
      const row = op.get();
      next.guidanceNotice = guidanceAfterChange(store.getAgentApp(next.agentId), next, slug, row.kind, row.params);
      changeAgentApp(store, next.agentId, next);
      trace(next.agentId)(event, detail);
      op.done(message);
      alsoThen?.();
    }, 'immediate');
  };
  /**
   * The request a direct install began over, forgotten in its record's
   * transaction (installFromSource, `over`): while the agent is still held,
   * so a waiting run woken as it is let go finds nothing to install over it
   * (HB-1737 review). Only that request; one saved since stays. A delete that
   * fails is logged and the install stands: the request may go in again at
   * the next start, and Stop app removes it. An in-flight read holds its values.
   */
  const forgetOver = (agentId: string, gen: string | null): void => {
    try {
      store.transact(() => {
        const p = waiting.getAppPending(agentId);
        if (p?.gen === gen && waiting.deleteAppPending(agentId, gen)) store.retireAppSecrets(secrets, pendingSecretRefs(agentId, p.values));
      });
    } catch (err) {
      deps.warn({ agentId, gen, err: String(err) }, 'app.pending_drop_failed');
    }
  };
  /**
   * Install from a source into a running agent and record it: installNow's
   * install and a waiting install's run. Kept inside: on its own it leaves
   * a waiting request to go in again at the next start (HB-0252).
   * `over`: installNow's, the request waiting when it began. It is settled
   * before the agent is let go: forgotten in the record's transaction once
   * this is in, or marked failed once it fails (failedOver), so a waiting run
   * woken as the agent is let go never installs it over this one, or in this
   * one's place (HB-1737 review). `stillWanted`: a waiting install's run, only
   * while its request is still wanted, judged once the agent is held:
   * forgotten or failed while its source was read, it is not installed
   * (`superseded`), and what did that says how it went. `commit`: the
   * release to install in place of what `ref` points to now (resolveRequested);
   * the record and its operation keep `ref`, which Update follows.
   */
  const installFromSource = async (a: Agent, source: string, ref: string, values: Record<string, unknown>, opts: {
    allowShared?: boolean; requestedBy?: string; fromCreation?: boolean; pendingGen?: string; over?: Over; stillWanted?: () => boolean; commit?: string;
  } = {}) => {
    const { allowShared = false, requestedBy, over, stillWanted } = opts;
    // What it had when asked, before the fetch: taken after it, an older
    // request slow to fetch went in over the App a newer one installed
    // meanwhile. Now the later request wins and the older is refused as
    // stale, as an update is (HB-0264).
    const had = store.getAgentApp(a.id);
    const src = parseSource(source);
    const label = src.kind === 'dir' ? src.path : src.url;
    const repo = await repoFor(appGit, src, appCacheDir);
    const rel = await resolveRequested(appGit, repo, ref, opts.commit, label);
    // The values alone first: refused at once, before anything starts. The
    // config the install would write is judged again inside it.
    const clash = allowShared ? [] : await sharedAppConflicts(a, rel.manifest, values);
    if (clash.length) throw sharedRefusal(clash, rel.manifest);
    return oneAppAtATime(a.ownerId, rel.manifest.app, async () => {
      // Another app in its place: its tasks come off first (never two apps on one mailbox),
      // and go back on if this install fails, so the agent still matches the record.
      const replaced = had && had.app !== rel.manifest.app ? had : undefined;
      let op: OpHandle | undefined;
      const done = await whileBusy(a.id, 'app-install', async () => {
        try {
          if (stillWanted && !stillWanted()) {
            throw Object.assign(new AppError('Not installed: its request was failed or forgotten while its source was read.'), { superseded: true });
          }
          a = appStillAsWas(a, had);
          // The tasks the owner had turned off go back on turned off, and the
          // operation records which before any comes off, for a restart too:
          // put back from the manifest alone, they came back on and the
          // install said "unchanged" (HB-0253).
          const fromAppOff = replaced
            ? (await appJobs(appDeps(a), appTaskNames(replaced.manifest as AppManifest)).catch((e: unknown) => { throw outcome(e, { unchanged: true }); }))
              .filter((j) => j.enabled === false).map((j) => j.name)
            : [];
          // Unmarked queued installs predate the origin flag. Creation seeded the
          // first App's guidance into the persona before it queued the install.
          const fromCreation = opts.fromCreation ?? (!!opts.pendingGen && !had && a.persona.trim() === appChat(rel.manifest, a.slug));
          op = beginOperation(deps.operations, 'app-install', a.id, {
            app: rel.manifest.app, toSha: rel.sha, fromSha: had?.app === rel.manifest.app ? had.sha : null,
            fromApp: had?.app ?? null, source: label, ref, fromCreation,
            ...(opts.pendingGen ? { pendingGen: opts.pendingGen } : {}), ...(fromAppOff.length ? { fromAppOff } : {}),
          }, { requestedBy: requestedBy ?? a.ownerId });
          try {
            // Inside the put-back: a removal that took some of them off and
            // then failed left the old App part-stopped, its operation failed,
            // and nothing put them back (HB-1080).
            if (replaced) {
              await removeTasks(appDeps(a), replaced.app, replaced.manifest as AppManifest)
                .catch((e: unknown) => { rethrowIfCrash(e); throw outcome(e, { unchanged: true }); });
            }
            const check = sharedConfigCheck(a, rel.manifest, allowShared, had?.app === rel.manifest.app);
            return await installRelease({
              ...withSteps(appDeps(a), op), checkConfig: check, ...(had?.app === rel.manifest.app ? { recorded: had } : {}),
              record: (installed) => recordAppChange(op!, a.slug, {
                agentId: a.id, app: installed.app, source: label, ref, sha: installed.sha, manifest: installed.manifest,
                previousSha: had?.app === installed.app ? had.sha : undefined, previousManifest: had?.app === installed.app ? had.manifest : undefined,
                installedAt: new Date().toISOString(), testOk: installed.test?.ok,
              }, 'app.installed', { app: installed.app, sha: installed.sha.slice(0, 12), source: label }, `${installed.app} ${installed.sha.slice(0, 12)} installed.`,
              () => {
                if (opts.pendingGen) dropAppPendingInTurn(store, secrets, a.id, opts.pendingGen);
                else if (over) forgetOver(a.id, over.was.gen);
              }),
            }, rel, values);
          } catch (e) {
            rethrowIfCrash(e);
            if (replaced) {
              // Its tasks put back as they were, and confirmed so. Not
              // confirmed: held for "Put its scheduled tasks back", as after a
              // restart, not failed with nothing left to put them back (HB-1080).
              // Only when the new App left nothing at all (its outcome
              // "unchanged"): one held because its own switch-back failed keeps
              // its two choices, and going back puts these tasks back too
              // (appOperations.ts, goBack). Any other outcome (its own tasks
              // could not be confirmed off) fails as before, saying what is
              // left: "as it was" could not be said for it.
              // The new App's own tasks left on (a step after them failed):
              // the old App's stay off, or both ran on one mailbox. Going back
              // puts them back (HB-1192).
              if ((e as { tasksOn?: boolean })?.tasksOn) {
                if (e instanceof Error) e.message += ` ${replaced.app}'s tasks stay off while ${rel.manifest.app}'s are on; going back to the previous one puts them back.`;
                throw e;
              }
              const missing = await putTasksBack(appDeps(a), replaced.manifest as AppManifest, fromAppOff);
              const left = e as { held?: boolean; unchanged?: boolean };
              if (missing && left?.held) {
                if (e instanceof Error) e.message += ` ${replaced.app}'s tasks could not be put back either: ${missing}. Going back to the previous one puts them back.`;
                outcome(e, { unchanged: false });
              } else if (missing && left?.unchanged === true) {
                if (e instanceof Error) e.message += ` ${replaced.app}'s tasks could not be put back: ${missing}. It waits on its page for you to put them back.`;
                outcome(e, { unchanged: false, held: true });
                if (e && typeof e === 'object') Object.assign(e, { tasksBack: true });
              } else if (missing) {
                if (e instanceof Error) e.message += ` ${replaced.app}'s tasks could not be put back: ${missing}`;
                outcome(e, { unchanged: false });
              }
            }
            throw e;
          }
        } catch (e) {
          // Failed: the request it began over says so before the agent is let
          // go (failedOver), so a waiting run woken then does not install it in
          // this one's place (HB-1737 review). The install's own answer stands.
          if (over) overFailed(a.id, over, e, true);
          throw e;
        }
      }).catch((e: unknown) => { appOpFailed(op, e); throw e; });
      return done;
    });
  };
  /**
   * A new agent "from a repo": install once it runs; a failure stays on the
   * record for its page. One run per agent at a time: a call while one runs
   * (a newer request saved, setup finishing) has it look again when it ends,
   * so a request saved meanwhile goes in after it rather than being missed
   * (HB-0255, HB-0256). `retry`: a request that already failed is run again;
   * otherwise it is left for Try again. `held`, with the request's gen: it
   * did not run because another holder has the agent, at its look or at the
   * install's lifecycle lock before anything began (runPending waits for
   * that holder); not its failure.
   */
  const pendingRuns = rounds();
  const runPendingOnce = async (agentId: string, retry: boolean): Promise<{ held: string | null } | undefined> => {
    const p = waiting.getAppPending(agentId);
    const a = store.getAgent(agentId);
    if (!p?.gen || (p.error && !retry) || !a || a.state !== 'RUNNING' || !a.runtimeRef) return;
    // Under an operation that holds the agent (a restore by its id, which
    // starts it again before its end; a direct install): waited for, as any
    // holder is, and run once it lets go. Not one held for its owner's choice
    // or interrupted, which holds nothing: that waits for the owner (HB-1737
    // review).
    const active = store.activeOperationFor(a.id);
    if (active) return active.status === 'running' && agentWorkRefusal(a.id) ? { held: p.gen } : undefined;
    // Another holder has it (a start's own work for it, a backup, a change):
    // waited for, not skipped with nothing said (HB-1737).
    if (agentWorkRefusal(a.id)) return { held: p.gen };
    try {
      // Upgrade at the old crash boundary: the first install committed, but
      // its unmarked creation request was still waiting for the separate drop.
      if (p.fromCreation === undefined && store.transact(() => {
        const installed = store.getAgentApp(agentId);
        if (!installed || installed.previousSha || appChat(installed.manifest as AppManifest, a.slug) !== a.persona.trim()) return false;
        const [last] = store.listOperations([agentId], 1);
        return !!last && last.status === 'succeeded' && last.params.toSha === installed.sha &&
          last.params.app === installed.app && legacyCreationRequest(p, last) === p.gen &&
          dropAppPendingInTurn(store, secrets, agentId, p.gen);
      }, 'immediate')) return;
      // Its secrets read back under the waiting row's lock, and only while
      // the row is still this request. They are its own (HB-1735): a newer
      // request saved meanwhile, by this process or another, is never read
      // in its place, so this install never gets some of each, its own App
      // with the other's credentials (HB-0929). Replaced before it was read,
      // it is not installed: the newer one runs next (its save asked).
      const read = await onePendingChange(agentId, async () => {
        const now = waiting.getAppPending(agentId);
        if (!now || now.gen !== p.gen) return undefined;
        const { [ALLOW_SHARED]: yes, ...kept } = now.values;
        const values = await store.withAppSecretRead(secrets, pendingSecretRefs(agentId, kept), () => resolvePendingValues(secrets, agentId, kept));
        return { values, allowShared: yes === true };
      });
      if (!read) return;
      await installFromSource(a, p.source, p.ref, read.values, {
        allowShared: read.allowShared, fromCreation: p.fromCreation, pendingGen: p.gen, commit: p.commit,
        // Forgotten (a direct install went in) or failed (one failed over it)
        // since it was read: not installed. Replaced by a newer save, it goes
        // in, and the newer one after it (HB-0929).
        stillWanted: () => {
          const now = waiting.getAppPending(agentId);
          return !!now?.gen && now.gen.split(':')[0] === p.gen!.split(':')[0] && (now.gen !== p.gen || (now.error ?? null) === (p.error ?? null));
        },
      });
    } catch (e) {
      // Refused at the lifecycle lock, before anything began: another holder
      // took the agent while its source was read. Waited for too; it was the
      // request's failure ("Another operation is already running"), shown
      // with Try again for work of the start's own (HB-1737).
      if (e instanceof AgentBusyError) return { held: p.gen };
      // Failed or forgotten while its source was read: not run, and what
      // did that says how it went (stillWanted).
      if ((e as { superseded?: boolean })?.superseded) return;
      // Refused because the agent was stopped or put to sleep while its
      // source was read: it did not run, so it is not its failure; the next
      // start runs it (HB-1737 review). Recorded, a Start left it for Try again.
      if ((e as { stale?: boolean })?.stale && store.getAgent(agentId)?.state !== 'RUNNING') return;
      const msg = (e as Error)?.message ?? String(e);
      // Try again installs the commit this agent's instructions were read
      // from again, not where its ref has moved since (HB-1939): said, with
      // what to do to use that release, when the ref is elsewhere now.
      const now = p.commit && !(e as { gone?: boolean })?.gone ? await commitHere(p.source, p.ref).catch(() => undefined) : undefined;
      const note = now && now !== p.commit
        ? `Try again installs ${p.commit!.slice(0, 12)} again, the commit this agent's instructions were read from; ${p.ref} is at ${now.slice(0, 12)} now: to use that release, make the agent again.`
        : '';
      // Only on this request: a newer one saved while it ran keeps no error of it.
      waiting.setAppPendingError(agentId, note ? `${msg.slice(0, 2000 - note.length - 1)} ${note}` : msg.slice(0, 2000), p.gen);
      trace(agentId)('app.install_failed', { error: msg.slice(0, 300) });
    }
  };
  /**
   * The runs of a waiting install (runPendingApp). One its agent's other
   * holder kept from running is asked again once that holder lets go, or
   * after OWED_BUSY_WAIT_MS, up to `waits` more times, as other work owed an
   * agent waits (busy.ts); asked again it leaves a failed request for Try
   * again. After the last, the request is failed saying so, for Try again,
   * not left waiting with nothing said. That wait goes on in the background,
   * and ends at shutdown (`stopped`), leaving the request for the next start.
   * `gen`: the request this wait is for. A later run that finds another one
   * held ends it: that request's own ask (its save, a start) waits for it and
   * counts its own waits, so one is never failed for waits an older request's
   * chain spent (HB-1737 review). An ask made while a run is under way has it
   * go round once more, and returns at once, as it always did; one found held
   * in that round was asked for meanwhile, and gets a wait of its own here,
   * its waits counted afresh, so an ask merged into an older chain's run is
   * never left with no wait at all.
   */
  const runPending = async (agentId: string, failedToo: boolean, waits: number, gen?: string | null): Promise<void> => {
    const joining = pendingRuns.has(agentId);
    let roundsRun = 0;
    let held: { gen: string | null } | undefined;
    const run = pendingRuns.run(agentId, async (asked) => {
      // Only the first round retries a request that already failed.
      const retry = roundsRun === 0 && failedToo;
      roundsRun++;
      held = undefined;
      try {
        const r = await runPendingOnce(agentId, retry);
        if (r) held = { gen: r.held };
      } catch (err) {
        // The database itself failed (a full disk): recording the failure, or
        // reading the request, threw. Run from `void`: it must not end the process.
        asked.again = false;
        deps.warn({ agentId, err: String(err) }, 'app.pending_run_failed');
      }
    });
    if (joining) return;
    await run;
    if (!held) return;
    if (gen === undefined || held.gen === gen) heldBack(agentId, held.gen, waits);
    else if (roundsRun > 1) heldBack(agentId, held.gen, OWED_BUSY_WAITS);
  };
  const heldBack = (agentId: string, gen: string | null, waits: number): void => {
    if (deps.stopped.aborted) return;
    if (waits <= 0) {
      try {
        if (waiting.setAppPendingError(agentId, HELD_EVERY_TIME, gen)) trace(agentId)('app.install_failed', { error: HELD_EVERY_TIME });
      } catch (err) { deps.warn({ agentId, err: String(err) }, 'app.pending_run_failed'); }
      return;
    }
    void freedWithin(agentId, OWED_BUSY_WAIT_MS, deps.stopped)
      .then(() => (deps.stopped.aborted ? undefined : runPending(agentId, false, waits - 1, gen)), () => undefined);
  };
  const runPendingApp = (agentId: string, opts: { failedToo?: boolean } = {}): Promise<void> =>
    runPending(agentId, opts.failedToo !== false, OWED_BUSY_WAITS);

  /**
   * A direct install that failed over the request waiting when it began
   * (installNow): that request, if nothing had failed it, is marked failed
   * saying why, so its page offers Try again (HB-1736); `inLock`: the
   * install held the agent when it failed. Left as it was, it waited with
   * nothing said while the agent ran, until the next start. Not run in its
   * place: the direct install was the person's choice over it, and a run
   * would hold the agent while they try theirs again. Only while it is still
   * that request with no failure, judged under the write lock in the
   * statement's own transaction. A (simulated) dead process writes nothing
   * more.
   */
  const failedOver = (agentId: string, was: { gen: string | null; error?: string }, source: string, error: unknown, inLock: boolean): void => {
    const conflict = !!(error as { conflict?: unknown })?.conflict;
    // Refused before it took the agent, as busy or asking the owner to
    // confirm a second copy on one account (`conflict`), it never began: the
    // request stays as it was (HB-1737 review). Inside the lock it is always
    // settled, a run of it under way too: that run, not yet at its own lock,
    // finds it failed there (stillWanted) and ends (HB-1737 review 2).
    if (!inLock && (error instanceof AgentBusyError || conflict)) return;
    if (was.error || error instanceof SimulatedCrash) return;
    const why = String((error as Error)?.message ?? error).split('\n')[0]!.slice(0, 300).trim();
    const msg = inLock && conflict
      ? `Not installed: while this waited, an install of ${source} was asked for on it directly and waits for you to confirm a second copy on one account. Try again to install this one instead.`
      : `Not installed: while this waited, an install of ${source} was started on it directly, and it failed: ${/[.!?]$/.test(why) ? why : `${why}.`} Try again to install this one instead.`;
    store.transact(() => {
      const now = waiting.getAppPending(agentId);
      if (now && now.gen === was.gen && !now.error) waiting.setAppPendingError(agentId, msg, was.gen);
    }, 'immediate');
  };

  /** failedOver, logged rather than thrown: the install's own answer stands whatever the mark meets (a full disk). */
  const overFailed = (agentId: string, over: Over, error: unknown, inLock: boolean): void => {
    try { failedOver(agentId, over.was, over.source, error, inLock); }
    catch (err) { deps.warn({ agentId, gen: over.was.gen, err: String(err) }, 'app.pending_mark_failed'); }
  };

  /** A source's repository where it is on this machine: its git folder, as repoFor finds it; a mirror as it is, never fetched. Undefined when it is not here. */
  const repoHere = async (source: string): Promise<string | undefined> => {
    const src = parseSource(source);
    if (src.kind === 'dir') return existsSync(src.path) ? repoFor(appGit, src, appCacheDir) : undefined;
    const mirror = mirrorDir(appCacheDir, src.url);
    return existsSync(mirror) ? mirror : undefined;
  };
  /** A waiting install's manifest where it is on this machine (repoHere). */
  const manifestHere = async (source: string, ref: string): Promise<AppManifest | undefined> => {
    const repo = await repoHere(source);
    return repo ? (await manifestAt(appGit, repo, ref)).manifest : undefined;
  };
  /** The commit a waiting install's ref names on this machine now (repoHere), never fetched. */
  const commitHere = async (source: string, ref: string): Promise<string | undefined> => {
    const repo = await repoHere(source);
    return repo ? refCommit(appGit, repo, ref) : undefined;
  };

  return {
    appDeps,
    appView,
    dismissGuidance: (a, sha) => store.transact(() => {
      const row = store.getAgentApp(a.id);
      if (!row || row.sha !== sha) return false;
      if (row.guidanceNotice) store.setAgentApp({ ...row, guidanceNotice: undefined });
      return true;
    }, 'immediate'),
    settingsStatus: async (a) => {
      const m = store.getAgentApp(a.id)?.manifest as AppManifest | undefined;
      if (a.state !== 'RUNNING' || !a.runtimeRef || !m?.config?.fields.some((f) => f.from)) return;
      try { return (await staleFilledFields(appDeps(a), m)).length ? 'update-needed' : 'current'; }
      catch (e) { rethrowIfCrash(e); return 'unknown'; }
    },

    sharedAppCheck: async (ownerId, agentId, app, connectionId) => {
      const conn = store.listConnections(ownerId).find((x) => x.id === connectionId);
      if (!conn) return undefined;
      const email = conn.email.trim().toLowerCase();
      const clashes = await clashesOn(agentId, app, conn.id, conn.kind, email, accountsRead());
      return { email: conn.email, clashes: [...new Set(clashes.map((c) => c.name))] };
    },

    inspect: async (source, ref, forNew) => {
      const src = parseSource(source);
      const repo = await repoFor(appGit, src, appCacheDir);
      // The manifest, and the code's size from its listing: the code is
      // packed when it is installed (HB-1017). Over the limit it is refused
      // here, before the page makes an agent or attaches an account for it.
      const rel = await manifestAt(appGit, repo, ref);
      await checkCodeSize(appGit, repo, rel.sha);
      return { sha: rel.sha, manifest: rel.manifest, ask: fieldsToAsk(rel.manifest), connections: rel.manifest.connections ?? [],
        ...(forNew ? { chat: appChat(rel.manifest, slugForNew(store, forNew.ownerId, forNew.name)) ?? null } : {}) };
    },

    installNow: async (a, source, ref, values, allowShared, requestedBy, fromCreation, commit) => {
      // An install waiting for this agent (a new agent's, failed or not yet
      // run) is superseded by this one once it is in: kept, the next start
      // installed it again, over this one or after Stop app (HB-0252).
      // Settled by the install before it lets the agent go (installFromSource,
      // `over`): forgotten once this is in, marked failed once it fails.
      const was = waiting.getAppPending(a.id);
      let failed: { error: unknown } | undefined;
      try {
        return await installFromSource(a, source, ref, values, { allowShared, requestedBy, fromCreation, commit, ...(was ? { over: { was, source } } : {}) });
      } catch (e) {
        failed = { error: e };
        throw e;
      } finally {
        // Failed before it held the agent (its source could not be read): the
        // request it began over says so too, for Try again, and a run of it
        // under way ends at its lock (failedOver; one already marked inside
        // is left as it is, and one that holds the agent writes its own
        // answer over the mark or drops the row). The install's own answer
        // stands whatever this and the look below meet: a write or read that
        // fails (a full disk, another writer) is logged, never answered.
        if (failed && was) overFailed(a.id, { was, source }, failed.error, false);
        // A request saved while this one ran found the agent busy: it goes in now.
        try {
          const now = waiting.getAppPending(a.id);
          if (now && !now.error && now.gen !== was?.gen) void runPendingApp(a.id);
        } catch (err) {
          deps.warn({ agentId: a.id, err: String(err) }, 'app.pending_run_failed');
        }
      }
    },

    pendingView: (a) => {
      const p = waiting.getAppPending(a.id);
      return p ? { requestId: p.gen ?? 'legacy', source: p.source, since: p.createdAt, error: p.gen === null ? 'This request predates Stop app tracking. Choose Try again to install it, or cancel it.' : p.error ?? null } : null;
    },

    retryPending: (a, requestId) => {
      if (!waiting.setAppPendingError(a.id, null, requestId === 'legacy' ? null : requestId)) return false;
      if (a.state === 'RUNNING') void runPendingApp(a.id, { failedToo: false });
      return true;
    },

    savePending: async (a, { source, ref, commit, values: given, allowShared, fromCreation = false }) => {
      // The app's own values only: a key starting with `__` is Hatchabot's
      // own (the yes below is the route's `allowShared`, nothing in the
      // values), so it is dropped here, before anything reads them (HB-1755).
      const stopGeneration = stopMark(store.agentHold(a.id, 'app-stop'));
      const values = appOwnValues(given);
      // Packed, where an inspection only lists the files (HB-1017): this is where a new agent's
      // install is accepted, so code over the size limit is refused here, not
      // after the agent is set up.
      const src = parseSource(source);
      const rel = await resolveRequested(appGit, await repoFor(appGit, src, appCacheDir), ref, commit, src.kind === 'dir' ? src.path : src.url);
      const missing = fieldsToAsk(rel.manifest).filter((f) => f.required && !String(f.default ?? '').trim() && !String(values[f.key] ?? '').trim()).map((f) => f.key);
      if (missing.length) return { missing };
      // Judged on what it would be installed with: a mailbox left to the
      // manifest's default (or filled from the owner's address) counts too.
      const effective = { ...values, ...mergeConfig(rel.manifest, appFacts(a), {}, values).config };
      const clash = allowShared ? [] : await sharedAppConflicts(a, rel.manifest, effective);
      if (clash.length) throw sharedRefusal(clash, rel.manifest);
      // Secret fields go to the secret store, in a place of this request's
      // own (appPending.ts, HB-1735); the row keeps where. One change to the
      // waiting row at a time in this process (onePendingChange).
      // Deleted or archived while the repository was read: nothing is saved
      // for it, or the request sat behind a tombstone for good (HB-0569).
      const gone = () => agentGone(a.id) || store.getAgent(a.id)?.state === 'ARCHIVED';
      const saved = await onePendingChange(a.id, async () => {
        if (gone()) return false;
        const stash = await stashPendingSecrets(secrets, a.id, rel.manifest, values);
        // And after its secrets were stored: they go again (no row names
        // them), and the install waiting (archived, its row stays) keeps its own.
        if (gone()) { await stash.undo(); return false; }
        // The request it replaces, read in the write's own transaction: its
        // secrets go once its row has, and no other request's do. A write
        // that fails (a full disk, the process ending) leaves this one's
        // secrets with no row to name them, swept at the next start, and the
        // request waiting with its own.
        const committed = store.transact(() => {
          if (stopMark(store.agentHold(a.id, 'app-stop')) !== stopGeneration) return false;
          const replaced = waiting.getAppPending(a.id);
          waiting.setAppPending(a.id, { source, ref, ...(commit ? { commit } : {}), fromCreation, values: { ...stash.values, ...(allowShared ? { [ALLOW_SHARED]: true } : {}) } });
          if (replaced) store.retireAppSecrets(secrets, pendingSecretRefs(a.id, replaced.values));
          return true;
        }, 'immediate');
        if (!committed) {
          await stash.undo();
          throw Object.assign(new AppError('The install was cancelled while its request was being prepared. Nothing was saved.'), { stale: true });
        }
        return true;
      });
      if (!saved) return { saved: false };
      trace(a.id)('app.pending', { app: rel.manifest.app });
      // Its state now, not as it was before the fetch: setup that finished
      // during it found no row to install, and this one still saw it setting
      // up, so nobody started the install (HB-0255).
      if (store.getAgent(a.id)?.state === 'RUNNING') void runPendingApp(a.id);
      return { saved: true, app: rel.manifest.app, name: rel.manifest.name };
    },

    update: async (a, had, o) => {
      const repo = await repoFor(appGit, parseSource(had.source), appCacheDir);
      const ref = o.ref || had.ref;
      const at = await manifestAt(appGit, repo, ref);
      // The same commit has nothing new, unless what Hatchabot fills has moved
      // on (its bot changed): then Update writes it, as the same commit's install does.
      // One that cannot be told is said, not taken for "nothing new" (HB-1016).
      const hasValues = !!o.values && Object.keys(o.values).length > 0;
      // And only while that commit is what runs: under a record that names it, an
      // older one can (a backup restored by v2.211.1 or older, HB-2102).
      const nothingNew = at.sha === had.sha && !hasValues && await currentSha(appDeps(a), had.app).then((live) => !!live && at.sha.startsWith(live), (e: unknown) => {
        rethrowIfCrash(e);
        throw outcome(e instanceof AppError ? e : new AppError(`Could not read which release of ${had.app} runs (${(e as Error)?.message ?? e}). Nothing was changed; try again.`), { unchanged: true });
      });
      const refreshed = nothingNew
        ? await staleFilledFields(appDeps(a), at.manifest).catch((e: unknown) => {
          rethrowIfCrash(e);
          throw outcome(e instanceof AppError ? e : new AppError(`Could not check the settings Hatchabot fills for ${had.app} (${(e as Error)?.message ?? e}). Nothing was changed; try again.`), { unchanged: true });
        })
        : [];
      if (nothingNew && !refreshed.length) {
        store.transact(() => {
          const now = appStillAsWas(a, had);
          const row = store.getAgentApp(a.id)!;
          const guidanceNotice = guidanceAfterChange(row, row, now.slug, 'app-update', { hadNotice: !!had.guidanceNotice });
          if (guidanceNotice !== row.guidanceNotice) store.setAgentApp({ ...row, guidanceNotice });
        }, 'immediate');
        return { unchanged: true };
      }
      // Another app at its source now (its manifest's "app" changed): an
      // update would schedule its tasks beside the old app's and record them
      // under the old name, leaving the old ones running for good (audit #012).
      // Replacing one app with another is an install, which takes the old
      // app's tasks off first and puts them back if it fails.
      if (at.manifest.app !== had.app) return { otherApp: at.manifest.app, sha: at.sha };
      // Only now the code itself: an Update with nothing new packed the whole repository to say so (HB-1017).
      const rel = { ...at, tar: await releaseTar(appGit, repo, at.sha) };
      let op: OpHandle | undefined;
      const done = await oneAppAtATime(a.ownerId, had.app, async () => {
        return whileBusy(a.id, 'app-update', () => {
          const now = appStillAsWas(a, had);
          op = beginOperation(deps.operations, 'app-update', a.id, { app: had.app, toSha: rel.sha, fromSha: had.sha, fromApp: had.app, source: had.source, ref, hadNotice: !!had.guidanceNotice }, { requestedBy: o.requestedBy });
          // An update that points it at another mailbox (new values, or a new
          // default) is judged like an install; it never was.
          const check = sharedConfigCheck(now, rel.manifest, o.allowShared, had.app === rel.manifest.app);
          return installRelease({
            ...withSteps(appDeps(now), op), checkConfig: check, recorded: had,
            record: (installed) => recordAppChange(op!, now.slug, {
              ...had, ref, sha: installed.sha, manifest: installed.manifest,
              previousSha: rel.sha === had.sha ? had.previousSha : had.sha, previousManifest: rel.sha === had.sha ? had.previousManifest : had.manifest,
              installedAt: new Date().toISOString(), testOk: installed.test?.ok,
            }, 'app.updated', { app: installed.app, from: had.sha.slice(0, 12), to: installed.sha.slice(0, 12) }, `${installed.app} updated to ${installed.sha.slice(0, 12)}.`),
          }, rel, o.values ?? {});
        }).catch((e: unknown) => { appOpFailed(op, e); throw e; });
      });
      return { done, refreshed };
    },

    rollback: async (a, had, requestedBy) => {
      let op: OpHandle | undefined;
      await whileBusy(a.id, 'app-rollback', () => {
        op = beginOperation(deps.operations, 'app-rollback', a.id, { app: had.app, toSha: had.previousSha!, fromSha: had.sha, fromApp: had.app }, { requestedBy });
        return switchTo({
          ...withSteps(appDeps(a), op),
          record: () => recordAppChange(op!, a.slug, {
            ...had, sha: had.previousSha!, manifest: had.previousManifest, previousSha: had.sha, previousManifest: had.manifest,
            installedAt: new Date().toISOString(), testOk: undefined,
          }, 'app.rolled_back', { app: had.app, from: had.sha.slice(0, 12), to: had.previousSha!.slice(0, 12) }, `${had.app} is back on ${had.previousSha!.slice(0, 12)}.`),
        }, had.previousManifest as AppManifest, had.previousSha!, had.manifest as AppManifest);
      }).catch((e: unknown) => { appOpFailed(op, e); throw e; });
    },

    cancelPending: (a, requestId) => onePendingChange(a.id, async () => store.transact(() => {
      // Cancellation needs only the row, even during setup. Once an install has
      // taken the runtime, its changes must finish before Stop can remove them.
      if (store.getAgent(a.id)?.ownerId !== a.ownerId || agentGone(a.id) || (requestId === undefined && store.getAgentApp(a.id)) ||
          heldFor(a.id) === 'app-install' || store.activeOperationFor(a.id)?.kind === 'app-install') {
        throw Object.assign(new AppError('The install or the agent has changed. Reload its App row.'), { stale: true });
      }
      const dropped = dropAppPendingInTurn(store, secrets, a.id, requestId === 'legacy' ? null : requestId);
      if (dropped) noteAppStop(store, a.id);
      return dropped;
    }, 'immediate')),
    remove: async (a, had) => {
      const n = await whileBusy(a.id, 'app-remove', async () => {
        appStillAsWas(a, had);
        const removed = await removeTasks(appDeps(a), had.app, had.manifest as AppManifest);
        // An install still waiting for it goes too: kept, the next start
        // installed the App again and its tasks came back (HB-0252). One
        // whose source is being read now is refused once it has it (its app
        // changed meanwhile: appStillAsWas).
        await onePendingChange(a.id, async () => store.transact(() => {
          dropAppPendingInTurn(store, secrets, a.id);
          changeAgentApp(store, a.id, undefined);
          noteAppStop(store, a.id);
        }, 'immediate'));
        return removed;
      });
      trace(a.id)('app.removed', { app: had.app, tasks: n });
      return n;
    },

    runPendingApp,

    manifestHere,

    stashOldPendingSecrets: async () => {
      const name = '2026-10-11-app-pending-secrets';
      if (store.storeMigrationDone(name)) return;
      const r = await stashOldPendingSecrets(store, secrets, (source, ref) => manifestHere(source, ref));
      if (r.moved.length) deps.warn({ agents: r.moved }, 'moved waiting app secrets into the secret store');
      if (r.unknown.length) deps.warn({ agents: r.unknown }, 'waiting app installs whose manifest could not be read: their values stay in the row until it goes in');
      else store.recordStoreMigration(name);
    },
  };
}
