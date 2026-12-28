import { servicePass, type AppShutdown } from '../../util/appShutdown.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Agent, AIProfile } from '../../domain/types.js';
import type { RuntimeProvider, RuntimeStatus } from '../../providers/provider.js';
import type { BudgetPauseRow, BudgetRow } from '../../store/store.js';
import {
  MACHINE, budgetView, machineMostly, machinePriceGapNote, machineTz, monthKey, monthSpend, monthUnpriced, pausedReplySweep, priceGapNote,
  prevMonth, primeSpendAlert, recordCutOffPauses, runBudgets, settleOwnerStarts, stepView,
  type BudgetDeps, type BudgetStorage, type BudgetView, type ReplyDeps, type StepView,
} from './budgets.js';
import { CHEAPER_ASK, type AtLimit } from '../../domain/budgetRules.js';
import { AgentBusyError, whileBusy } from '../coordination/busy.js';
import { agentWorkRefusal, reservationBlocksWork } from '../coordination/agentWork.js';
import { modelOverrideProblem, type ModelApplied, type OwedRefusal } from '../../domain/sourceRules.js';
import { recordChanges, snapshotModels, type ChangeMeta, type LedgerStorage } from './modelLedger.js';
import { containerGeneration, containerRemade, imageMoved, keepModelJudgedImage, modelDestinationKey } from '../coordination/judgedImage.js';
import { checkModelImage, SUBSCRIPTION_MIN_OPENCLAW } from '../../openclaw/modelCompatibility.js';
import { LOCAL_MODEL, modelOption, modelLandsOn, type RuntimeRead } from '../../domain/modelOptions.js';
import { effectiveModel } from '../../domain/modelRefs.js';
import { renderRefusedRecently } from '../coordination/renderRefusals.js';
import { stopAndConfirm, UnconfirmedStop } from '../coordination/quiesce.js';
import { keyedLock, underWay } from '../../util/queues.js';

/** Said where an alarm is set, when no chat reaches its owner: what still works, and how to hear (HB-0403). */
export const NO_CHAT_NOTE = 'No chat app can reach you for this, so no message will come. A limit still acts and shows under Alerts at 100%; a step shows only in the tile\'s tooltip. To be told, give your Hatchabot agent a chat app and link yourself on it.';

/**
 * What a switch's ask carries: what the pass's own undoing judges by (the
 * source it was made on, the default a follower followed), the switch's row
 * (its budget, month and cheaper model), and for the cheaper model put back
 * for a pause that did not take (reapplyCheaper), the model it replaced.
 * An ask made before 2.193.0 names only the source and the default.
 */
interface CheaperAsk { source: string; defaultThen: string | null; scope?: string; month?: string; to?: string; reapply?: { own: string | null }; imageHold?: { kept: string; before?: string } }
/** The switch's ask: unique, so the next process, told it was refused (cheaperRefused), undoes it the same way. */
const cheaperAsk = (made: CheaperAsk): string => `${CHEAPER_ASK}${JSON.stringify({ ...made, n: randomUUID() })}`;
const readCheaperAsk = (ask: string): CheaperAsk | undefined => {
  if (!ask.startsWith(CHEAPER_ASK)) return undefined;
  try {
    const v = JSON.parse(ask.slice(CHEAPER_ASK.length)) as Record<string, unknown> | null;
    if (typeof v?.source !== 'string') return undefined;
    const text = (k: string): string | undefined => (typeof v[k] === 'string' ? v[k] as string : undefined);
    const own = (v.reapply as { own?: unknown } | undefined)?.own;
    const image = v.imageHold as Partial<CheaperAsk['imageHold']> | undefined;
    return {
      ...(typeof image?.kept === 'string' && { imageHold: { kept: image.kept, before: typeof image.before === 'string' ? image.before : undefined } }),
      source: v.source, defaultThen: text('defaultThen') ?? null,
      ...(text('scope') ? { scope: text('scope') } : {}), ...(text('month') ? { month: text('month') } : {}), ...(text('to') ? { to: text('to') } : {}),
      ...(typeof own === 'string' || own === null ? { reapply: { own } } : {}),
    };
  } catch { return undefined; }
};

/** The machine-wide budget's view (its spend is every agent's, any owner's). */
export interface MachineBudgetView { budget?: BudgetView; alertEvery?: StepView; spent: number; lastMonth: number }

/**
 * Monthly budgets and "tell me every $X" (HB-0808; the rules are budgets.ts,
 * docs/features.md "Budgets"): the budget pass, its pause, its switch to a
 * cheaper model and their undoing, a paused agent's bot answering whoever
 * writes, and the budgets and step alarms an owner sets.
 *
 * Its state, sorted (HB-0809): the passes, one at a time in the order asked
 * (`budgetPassing`, a `keyedLock`), and the paused replies' sweep under way
 * (`replySweeping`, an `underWay`), one at a time. What a pass decided is in the store (`budget_pauses`); a model it
 * switched is asked for there (`apply`, HB-0809), and at the start
 * `AgentSettings.resume()` tells every running agent its memory budget.
 *
 * Its timer: the paused replies' sweep every `pausedReplyEveryMs` (0: none,
 * the tests), `unref()`'d, ended by `stop()`. The pass itself runs after
 * each usage pass (usageSampler.ts) and at once after a budget changes.
 *
 * Nothing here knows about HTTP: a route checks who is asking and what was
 * sent, asks this, and words the answer.
 */
export interface MonthlyBudgets {
  /**
   * One budget pass: after each usage pass, and at once when a budget changes
   * (`record: false`: the cost days are as fresh as the last pass). One pass
   * at a time. Never rejects: a failure is logged (`budget.pass_failed`).
   */
  runPass(opts?: { record?: boolean }): Promise<unknown>;
  /** A paused agent's bot answers whoever writes to it, once a chat. One sweep at a time; never rejects. */
  runPausedReplies(): Promise<void>;
  /** A Stop by a person wins over a budget pause still open (HB-0419). */
  disownPauseOnStop(agentId: string): void;
  /**
   * At boot, before the starts operations still owe are run: each pause an
   * earlier process stopped its agent for and never recorded, recorded, and
   * the starts owed on it taken over (budgets.ts recordCutOffPauses, HB-0835).
   * One whose record still says RUNNING is left for a budget pass, which
   * asks its runtime (HB-0835 review).
   */
  recordCutOffPauses(): void;
  /**
   * At boot, after the first reconcile and before the cut-off pauses and the
   * starts operations still owe: each owner's Start an earlier process asked
   * its runtime for and never recorded (the `owner-start` hold), judged
   * against the runtime as a pass judges it (budgets.ts settleOwnerStarts,
   * HB-1717). One whose runtime does not answer within `bootStatusMs` is kept
   * for a pass. Answers the agents it marked running. Never rejects: a
   * failure is logged, and answers none.
   */
  settleOwnerStarts(): Promise<string[]>;
  /**
   * After a restart: the runtime refused the model an earlier process's
   * switch to a cheaper model had stored with its ask (`ask`, the ask's
   * value; modelRuntime.ts serveOwed). The switch did not take, as when it
   * is refused in the pass that made it: its own model goes back on the
   * record and its switch is dropped, so the next pass tries again and its
   * 100% message waits for it (HB-1404). A storage failure leaves the request for retry.
   */
  cheaperRefused(agentId: string, ask: string, how?: OwedRefusal): void;
  /** How an agent's AI is paid for: a plan, an API key, or a local model. */
  billingOf(a: Agent): 'plan' | 'api' | 'local';
  /** The model an agent runs on now, when it has no known price (a local one needs none). */
  unpricedModelOf(a: Agent): string | undefined;
  /** What a dollar limit cannot see on this agent, in words ("" = nothing). */
  priceNoteOf(a: Agent, now?: number): string;
  /** The same for the machine's total: agents whose spend it cannot count. */
  machinePriceNote(now?: number): string;
  /** NO_CHAT_NOTE when no chat app reaches this owner (for this agent), else "". */
  chatNoteOf(ownerId: string, agentId?: string): string;
  /** The machine-wide budget's view. */
  /** `viewer`: who reads it; an agent it names (`budget.mostly`) that is another account's names that account. */
  machineBudgetView(now?: number, viewer?: string): MachineBudgetView;
  /**
   * Set (or with `usd` null, remove) one agent's monthly budget: stored, in
   * the token actions as `meta` says, on its timeline, and a pass run at once
   * (a raised budget frees a paused agent; a lowered one pauses it, if
   * quiet). `atLimit` left out keeps the action it has (else "warn"), and
   * `usd` left out the amount, read with the write under the write lock, so
   * one alone never writes back the other as it was before another request
   * set it (HB-1709, HB-2206). `refused`, and nothing was written: the
   * Hatchabot agent's budget only warns; or there is no budget to take the
   * amount from. Its budget and view after.
   */
  setAgentBudget(agent: Agent, set: { usd?: number | null; atLimit?: AtLimit; why?: string }, meta: ChangeMeta): Promise<{ refused?: 'warn-only' | 'no-budget'; budget: BudgetRow | undefined; view: BudgetView | undefined; now: number }>;
  /** Set (or remove) the whole machine's budget, then a pass at once; what is left out is kept, as for an agent's. The machine's view after, and what was stored; undefined: no budget to take the amount from. */
  setMachineBudget(ownerId: string, usd: number | null | undefined, atLimit: AtLimit | undefined, by: string): Promise<{ view: MachineBudgetView; usd: number | null; atLimit: AtLimit } | undefined>;
  /** Set (or with `every` null, remove) an agent's "tell me every $X", counted from now. Its view after. */
  setAgentSpendAlert(agent: Agent, every: number | null, meta: ChangeMeta): { view: StepView | undefined; now: number };
  /** The same for the whole machine's spend. */
  setMachineSpendAlert(ownerId: string, every: number | null, by: string): { view: StepView | undefined; now: number };
  /** End the timer: at shutdown. */
  stop(): void;
}

/** What the budgets need from the process they run in. Functions only, so a test hands them fakes. */
export interface MonthlyBudgetsDeps {
  shutdown?: AppShutdown;
  store: BudgetDeps['store'] & ReplyDeps['store'] & BudgetStorage<'disownBudgetPause' | 'dropCheaperPause',
    'unpricedBetween' | 'getSpendAlert' | 'setSpendAlert' | 'setBudget' | 'addTokenAction'
    | 'openCheaperPause' | 'setHibernated' | 'setAgentState' | 'modelGeneration' | 'setAgentModel'
  > & LedgerStorage<'addModelChange'>;
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** A budget's message to its owner; true if it reached them. */
  tell: (ownerId: string, agent: Agent, text: string) => Promise<boolean>;
  /** Does any chat app reach this owner (for this agent)? */
  chatReaches: (ownerId: string, agentId?: string) => boolean;
  /** A secret by its reference (a paused agent's bot token). */
  secretOf: (ref: string) => Promise<string>;
  /** Is a setup or rebuild of this agent in flight (the registry's queue)? */
  inFlight: (agentId: string) => boolean;
  /**
   * Start a stopped agent as Start does (the registry's): a budget's resume.
   * `authorized`: judged under the write lock right before the runtime starts or its rebuild is queued (HB-1709).
   */
  startStopped: (agent: Agent, opts: { authorized: (at?: 'rebuilt') => boolean; pause: BudgetPauseRow }) => Promise<{ ok: boolean; rebuilding?: boolean }>;
  /** What follows a start (the after-start's startHooksFor), for an owner's Start a restart cut off that a pass finds took (HB-1756). Never throws. */
  afterStart?: (agentId: string) => void;
  settledWithoutMark?: BudgetDeps['settledWithoutMark'];
  /** Put an agent's stored model on its runtime (the agent settings service's). */
  applyModelToRuntime: (agentId: string) => Promise<ModelApplied>;
  /** Why this runtime cannot use that model, if it cannot (the agent settings service's). */
  subscriptionRuntimeProblem: (agent: Agent, profile: AIProfile, model: string | null | undefined) => Promise<string | undefined>;
  /** Server log for committed pause recovery. */
  log?: { info(detail: Record<string, unknown>, event: string): void };
  /** The service log. */
  warn: (detail: Record<string, unknown>, msg: string) => void;
  /** How often the paused replies' sweep runs; 0 starts no timer. */
  pausedReplyEveryMs: number;
  /** The longest the boot waits on one runtime's status to settle an owner's Start (default BOOT_STATUS_MS; tests shorten it). */
  bootStatusMs?: number;
}

/**
 * The longest the boot's settle of the owners' Starts waits on one runtime's
 * status (HB-1717 review 1 #2). Each is read in turn, before the boot records
 * the cut-off pauses and resumes the operations a restart cut off; bounded
 * only by the Docker timeout (a minute), a runner that does not answer held
 * all of that up for a minute a hold. Not answered by then reads as
 * `unknown`, which keeps the hold for a pass.
 */
export const BOOT_STATUS_MS = 5_000;

export function createMonthlyBudgets(deps: MonthlyBudgetsDeps): MonthlyBudgets {
  const { store, providerFor, trace, inFlight, startStopped, applyModelToRuntime, subscriptionRuntimeProblem } = deps;
  const tellUsageSpike = deps.tell;
  const serviceLog: Pick<BudgetDeps, 'info' | 'warn'> = {
    info: deps.log?.info,
    warn: (event, detail) => deps.warn(detail, event),
  };

  /**
   * A Stop by a person wins over a budget pause still open: one a rebuild ended
   * with the agent up, before a pass closed it. Left as it was, the next pass
   * started what they had just stopped (HB-0419). So does one a restart
   * cut off before its stop was recorded (`budget-pause`, HB-0835): its
   * stop is theirs now, and the next pass does not take it for the budget's.
   */
  const disownPauseOnStop = (agentId: string): void => {
    const disowned = store.transact(() => {
      const kept = store.clearAgentHold(agentId, 'budget-pause');
      return store.budgets.disownBudgetPause(agentId) || kept;
    }, 'immediate');
    if (disowned) trace(agentId)('budget.pause_disowned', {});
  };
  /**
   * Budgets (budgets.ts): after each usage pass, and at once when a budget
   * changes (record: false — the cost days are as fresh as the last pass).
   * One pass at a time, each asked for its own, in the order asked.
   */
  const budgetPassing = keyedLock();
  // A machine that does not answer (a runner asleep) is not "up".
  const runtimePhase = async (a: Agent): Promise<RuntimeStatus['phase']> => a.runtimeRef ? (await providerFor(a.hostId).status(a.runtimeRef)).phase : 'unknown';
  /** runtimePhase at the boot: `unknown` once BOOT_STATUS_MS (or `bootStatusMs`) has passed with no answer. */
  const bootPhase = (a: Agent): Promise<RuntimeStatus['phase']> => new Promise((resolve) => {
    const timer = setTimeout(() => resolve('unknown'), deps.bootStatusMs ?? BOOT_STATUS_MS);
    timer.unref?.();
    runtimePhase(a).then(resolve, () => resolve('unknown')).finally(() => clearTimeout(timer));
  });
  const traceBudget = (event: string, detail: Record<string, unknown>) => { trace(String(detail.agentId ?? 'admin'))(event, detail); };
  // Both attempts need a compatible live runtime and, while a rebuild waits, a compatible destination image.
  const checkCheaper = async (a: Agent, profile: AIProfile, model: string) => {
    const container = profile.kind === 'subscription' && SUBSCRIPTION_MIN_OPENCLAW[model]
      ? { kind: 'container' as const, generation: containerGeneration(store, a.id) } : undefined;
    if (modelOverrideProblem(profile, model) || await subscriptionRuntimeProblem(a, profile, model)) return;
    const waits = modelLandsOn(a);
    let read: RuntimeRead | undefined;
    if (waits && container) {
      const provider = providerFor(a.hostId);
      const image = await checkModelImage(provider, model, waits.rebuildOn, waits.runs);
      if (image.problem || await imageMoved(provider, image.read)) return;
      read = image.read;
    }
    return { destination: modelDestinationKey(a, profile), read, container };
  };
  // Written inside the downgrade transaction. Its durable ask owns the conditional undo, including after restart.
  const writeCheaper = (id: string, model: string, read: RuntimeRead | undefined, made: CheaperAsk) => {
    const before = read?.kind === 'image' ? store.agentHold(id, 'judged-image') : undefined;
    const kept = keepModelJudgedImage(store, id, read);
    const ask = cheaperAsk({ ...made, ...(kept && { imageHold: { before, kept } }) });
    store.setAgentModel(id, model, { hatchabot: true, apply: ask });
    return ask;
  };
  const runBudgetPass = (opts: { record?: boolean } = {}): Promise<unknown> => {
    const go = async () => {
      // A cheaper-model retry follows a restoration and a possibly slow
      // stop. Remember which restoration is ours across both waits, so an
      // owner edit during the stop is not overwritten before retry begins.
      const restored = new Map<string, { generation: number; source: string; model: string | null }>();
      return runBudgets({
        store, tell: tellUsageSpike, isBusy: reservationBlocksWork, runtimePhase, afterStart: deps.afterStart, settledWithoutMark: deps.settledWithoutMark,
        pause: async (a) => {
          const now = store.getAgent(a.id);
          if (!now?.runtimeRef || agentWorkRefusal(a.id)) return false;
          if (now.state !== 'RUNNING' && !(now.state === 'STOPPED' && now.hibernatedAt)) return false;
          // The record changes under the lock too, judged again once it is
          // held: a Start or an Archive must not land between the two (#10).
          return whileBusy(a.id, 'budget-pause', async () => {
            const intent = store.agentHold(a.id, 'budget-pause');
            const held = store.getAgent(a.id);
            if (intent === undefined || !held?.runtimeRef || (held.state !== 'RUNNING' && !(held.state === 'STOPPED' && held.hibernatedAt))) return false;
            // A successful stop reply or an asleep label is not proof the
            // runtime stopped. Record a pause only after confirmation; a
            // lost reply after a successful stop is reconciled too (HB-0711).
            try { await stopAndConfirm(providerFor(held.hostId), held.runtimeRef); }
            catch (err) {
              if (err instanceof UnconfirmedStop && err.phase === 'running') return false;
              throw err; // The runtime may have stopped. Keep the intent until reconcile can tell.
            }
            return store.transact(() => {
              if (store.agentHold(a.id, 'budget-pause') !== intent) return false;
              store.setHibernated(a.id, null);
              store.setAgentState(a.id, 'STOPPED');
              return true;
            }, 'immediate');
          }).catch((err) => { if (err instanceof AgentBusyError) return false; throw err; });
        },
        // Owing a rebuild, its start only queues one, and that may be refused at
        // render time and leave it STOPPED (HB-0419): the pause stays open until a
        // pass finds it up (budgets.ts). One refused is tried again when that
        // refusal has aged, as the sweep does, not every pass.
        resume: async (a, authorized, pause) => {
          if (inFlight(a.id) || (store.getAgent(a.id)?.rebuildOnStart && renderRefusedRecently(a.id))) return false;
          const r = await startStopped(a, { authorized, pause });
          return r.ok && !r.rebuilding;
        },
        // "Switch to a cheaper model" at the limit: the cheapest model its source
        // offers, live, in the ledger as the budget's (the quality guard and the
        // Right-size savings leave such changes out); its own pin comes back after.
        downgrade: async (a, hold, made) => {
          const profile = store.getAIProfile(a.aiProfileId);
          if (!profile || profile.vendor === 'local') return undefined;
          const price = (m: string) => { const o = modelOption(m); return o ? o.input + o.output / 5 : undefined; };
          const cur = effectiveModel(a, profile);
          const offered = [...new Set([profile.model, ...(profile.models ?? [])].filter((m): m is string => !!m))];
          const now = price(cur);
          if (now === undefined) return undefined;
          // The cheapest this agent's runtime can use: moved onto one Anthropic
          // refuses, every message fails while the owner hears it moved (HB-0425).
          let checked: Awaited<ReturnType<typeof checkCheaper>>;
          let cheapest: string | undefined;
          for (const m of offered.filter(x => price(x) !== undefined && price(x)! < now).sort((x, y) => price(x)! - price(y)!)) {
            checked = await checkCheaper(a, profile, m);
            if (checked) { cheapest = m; break; }
          }
          if (!cheapest || !checked) return undefined;
          const { destination, read, container } = checked;
          const from = a.model ?? null, defaultThen = profile.model;
          // Model compatibility was checked outside SQLite. Recheck what
          // the agent and budget chose before replacing either record.
          const decision = store.transact(() => {
            const current = store.getAgent(a.id);
            const row = store.getBudgetPause(a.id, made.month);
            const source = store.getAIProfile(a.aiProfileId);
            if (!current || current.state !== a.state || !source || modelDestinationKey(current, source) !== destination || containerRemade(store, a.id, container) ||
                (row && (!row.resumedAt || row.resumedBy === 'owner'))) return;
            const before = snapshotModels(store, [a.id]);
            const ask = writeCheaper(a.id, cheapest, read, { source: a.aiProfileId, defaultThen: defaultThen ?? null, ...made, to: cheapest });
            hold(from, cheapest);
            return { before, ask, generation: store.modelGeneration(a.id) };
          }, 'immediate');
          if (!decision) return;
          const { ask } = decision;
          const applied = await applyModelToRuntime(a.id).catch(() => 'failed' as const);
          if (applied !== 'live' && applied !== 'staged') {
            if (store.modelGeneration(a.id) === decision.generation) settleRefused(a.id, ask);
            store.clearAgentHold(a.id, 'model-apply', ask);
            throw new Error(`the runtime did not take ${cheapest} (${applied})`);
          }
          recordChanges(store, decision.before, { by: 'hatchabot', via: 'budget', source: 'budget', why: 'Its monthly budget was reached: the cheapest model its source offers, until the 1st.' });
          return { from, to: cheapest };
        },
        restoreModel: async (a, pin, claimForPause) => {
          const before = store.transact(() => {
            const current = store.getAgent(a.id), profile = store.getAIProfile(a.aiProfileId);
            const row = store.openCheaperPause(a.id);
            if (!profile || !current || current.state !== a.state || current.aiProfileId !== a.aiProfileId || current.model !== a.model ||
                !row || row.toModel !== current.model || (row.fromModel ?? null) !== pin) return;
            const back = pin && !modelOverrideProblem(profile, pin) ? pin : null;
            if (claimForPause && !claimForPause(back)) return;
            const snapshot = snapshotModels(store, [a.id]);
            store.setAgentModel(a.id, back, { hatchabot: true, apply: true });
            restored.set(a.id, { generation: store.modelGeneration(a.id), source: a.aiProfileId, model: back });
            return snapshot;
          }, 'immediate');
          if (!before) return false;
          // Unlike the switch down, a runtime that refuses this keeps the record:
          // its own model is what it should run, the page shows it as waiting
          // (pendingModel), and the next rebuild puts it on. Kept cheap, a pause
          // over it would replace the record that remembers its own model.
          await applyModelToRuntime(a.id).catch(() => 'failed' as const);
          recordChanges(store, before, { by: 'hatchabot', via: 'budget', source: 'budget', why: 'Back to its own model: a new month, or its budget raised.' });
          return true;
        },
        // The cheaper model a budget chose, back for a pause that did not take
        // (budgets.ts putCheaperBackOrClose): the budget's switch, kept only if
        // the runtime took it, as with the switch down.
        reapplyCheaper: async (a, model, made) => {
          const restoredAgent = store.getAgent(a.id);
          const profile = restoredAgent && store.getAIProfile(restoredAgent.aiProfileId);
          if (!restoredAgent || !profile || !model) return false;
          const checked = await checkCheaper(restoredAgent, profile, model);
          if (!checked) return false;
          const decision = store.transact(() => {
            const current = store.getAgent(a.id), was = restored.get(a.id);
            const row = store.getBudgetPause(a.id, made.month);
            // Any model written since its own went back, the same one included,
            // from this process or another (the revision on its row, HB-1709):
            // not put back, and the switch closes as the budget's, for the next
            // pass to judge again (HB-1477). An owner's own choice closed the
            // switch itself, as theirs, with its write (ownCheaperSwitches).
            const source = current && store.getAIProfile(current.aiProfileId);
            if (!current || !source || modelDestinationKey(current, source) !== checked.destination || containerRemade(store, a.id, checked.container) ||
                !was || current.aiProfileId !== was.source || (current.model ?? null) !== was.model ||
                store.modelGeneration(a.id) !== was.generation || row?.kind !== 'cheaper' || row.resumedAt ||
                row.scope !== made.scope || row.toModel !== model) return;
            const before = snapshotModels(store, [a.id]);
            const ask = writeCheaper(a.id, model, checked.read, { source: was.source, defaultThen: null, ...made, to: model, reapply: { own: was.model } });
            return { before, ask, generation: was.generation };
          }, 'immediate');
          if (!decision) return false;
          const applied = await applyModelToRuntime(a.id).catch(() => 'failed' as const);
          if (applied !== 'live' && applied !== 'staged') {
            if (store.modelGeneration(a.id) === decision.generation) {
              const change = settleRefused(a.id, decision.ask);
              if (change) trace(a.id)(change.event, change.detail);
            }
            store.clearAgentHold(a.id, 'model-apply', decision.ask);
            // The decision has settled, or another request now owns the row.
            // In either case the caller must leave the switch as it stands.
            return 'settled';
          }
          recordChanges(store, decision.before, { by: 'hatchabot', via: 'budget', source: 'budget', why: 'Its monthly budget was reached: the cheapest model its source offers, until the 1st.' });
          return true;
        },
        ...serviceLog,
        log: traceBudget,
      }, Date.now(), opts).catch((err) => { deps.warn({ err: String(err) }, 'budget.pass_failed'); });
    };
    return budgetPassing.run('', go);
  };
  // A paused agent's bot answers whoever writes to it, once a chat (budgets.ts).
  const replySweeping = underWay();
  const runPausedReplies = async () => {
    const pass = replySweeping.tryEnter();
    if (!pass) return;
    try {
      if (!store.listBudgetPauses({ open: true }).some((p) => p.kind === 'pause')) return;
      await pausedReplySweep({ store, secretOf: (ref) => deps.secretOf(ref), log: (event, detail) => { trace(String(detail.agentId ?? 'admin'))(event, detail); } }); }
    catch (err) { deps.warn({ err: String(err) }, 'budget.reply_failed'); }
    finally { pass(); }
  };
  const replies = deps.pausedReplyEveryMs > 0 ? setInterval(servicePass(deps.shutdown, () => runPausedReplies()), deps.pausedReplyEveryMs).unref() : undefined;

  const billingOf = (a: Agent): 'plan' | 'api' | 'local' => {
    const p = store.getAIProfile(a.aiProfileId);
    return p?.vendor === 'local' ? 'local' : p?.kind === 'subscription' ? 'plan' : 'api';
  };
  const chatNoteOf = (ownerId: string, agentId?: string): string => (deps.chatReaches(ownerId, agentId) ? '' : NO_CHAT_NOTE);
  /** The model an agent runs on now, when it has no known price (a local one needs none). */
  const unpricedModelOf = (a: Agent): string | undefined => {
    const p = store.getAIProfile(a.aiProfileId);
    if (!p || p.vendor === 'local') return undefined;
    const model = effectiveModel(a, p);
    return model && !LOCAL_MODEL.test(model) && !modelOption(model) ? model : undefined;
  };
  /** What a dollar limit cannot see on this agent, in words ("" = nothing). Said where a limit is set (HB-0402). */
  const priceNoteOf = (a: Agent, now = Date.now()): string =>
    priceGapNote({ model: unpricedModelOf(a), tokens: monthUnpriced(store, monthKey(now, machineTz()), [a.id]).get(a.id) ?? 0 });
  /** The same for the machine's total: agents whose spend it cannot count. */
  const machinePriceNote = (now = Date.now()): string => {
    const tokens = monthUnpriced(store, monthKey(now, machineTz()));
    const agents = store.listAllActiveAgents().filter((a) => a.state !== 'DELETED' && a.state !== 'DELETING' && a.state !== 'ARCHIVED');
    return machinePriceGapNote(agents.filter((a) => tokens.has(a.id) || !!unpricedModelOf(a)).length);
  };
  /**
   * The machine-wide budget's view (its spend is every agent's, any owner's).
   * Reached, it names an agent with more than half of the month (`mostly`,
   * HB-2025), which its line on the Hatchabot agent's tile says.
   */
  const machineBudgetView = (now = Date.now(), viewer?: string): MachineBudgetView => {
    const tz = machineTz(), month = monthKey(now, tz);
    const sum = (m: Map<string, number>) => Math.round([...m.values()].reduce((x, y) => x + y, 0) * 100) / 100;
    const spend = monthSpend(store, month), spent = sum(spend);
    const b = store.getBudget(MACHINE);
    const al = store.getSpendAlert(MACHINE);
    const view = b ? budgetView(store, b, spent, now, tz) : undefined;
    const mostly = view?.level === 100 ? machineMostly(store, spend, viewer) : undefined;
    return { ...(view ? { budget: { ...view, ...(mostly ? { mostly } : {}) } } : {}), ...(al ? { alertEvery: stepView(al, spent, now, tz) } : {}), spent, lastMonth: sum(monthSpend(store, prevMonth(month))) };
  };

  const setAgentBudget: MonthlyBudgets['setAgentBudget'] = async (agent, set, meta) => {
    const nowIso = new Date().toISOString();
    // An action named that the Hatchabot agent's budget may not take is
    // refused at once, as before, without waiting for the write lock.
    if (agent.ops && set.atLimit !== undefined && set.atLimit !== 'warn' && set.usd !== null) {
      return { refused: 'warn-only', budget: store.getBudget(agent.id), view: undefined, now: Date.now() };
    }
    // What is left out, judged and written with its token action under the
    // write lock: read before it, a newer action another request set in between
    // was written back over (HB-1709).
    const decided = store.transact(() => {
      const before = store.getBudget(agent.id);
      const usd = set.usd === undefined ? before?.usd : set.usd;
      if (usd === undefined) return { refused: 'no-budget' as const, before };
      const atLimit = set.atLimit ?? before?.atLimit ?? 'warn';
      if (agent.ops && atLimit !== 'warn' && usd !== null) return { refused: 'warn-only' as const, before };
      store.setBudget(agent.id, agent.ownerId, usd, atLimit, nowIso, meta.by);
      store.addTokenAction({
        id: `ta_${randomBytes(8).toString('hex')}`, agentId: agent.id, ownerId: agent.ownerId, kind: 'budget', at: nowIso,
        by: meta.by, via: meta.via, ...(meta.why || set.why ? { why: (meta.why ?? set.why)!.slice(0, 400) } : {}), ...(meta.proposalId ? { proposalId: meta.proposalId } : {}),
        detail: { from: before ? { usd: before.usd, atLimit: before.atLimit } : null, to: usd === null ? null : { usd, atLimit } }, outcome: 'applied',
      });
      return { usd, atLimit };
    }, 'immediate');
    if ('refused' in decided) return { refused: decided.refused, budget: decided.before, view: undefined, now: Date.now() };
    const { usd, atLimit } = decided;
    trace(agent.id)('budget.set', { usd, atLimit, by: meta.by, via: meta.via });
    // A raised budget frees a paused agent at once; a lowered one pauses at once (if quiet).
    await runBudgetPass({ record: false });
    const b = store.getBudget(agent.id);
    const tz = machineTz(), now = Date.now();
    const view = b ? budgetView(store, b, monthSpend(store, monthKey(now, tz), [agent.id]).get(agent.id) ?? 0, now, tz, agent.id) : undefined;
    return { budget: b, view, now };
  };
  const setMachineBudget: MonthlyBudgets['setMachineBudget'] = async (ownerId, usd, asked, by) => {
    // What is left out: what is stored as this commits, as for an agent's (HB-1709, HB-2206).
    const stored = store.transact(() => {
      const before = store.getBudget(MACHINE);
      const kept = { usd: usd === undefined ? before?.usd : usd, atLimit: asked ?? before?.atLimit ?? 'warn' };
      if (kept.usd === undefined) return undefined;
      store.setBudget(MACHINE, ownerId, kept.usd, kept.atLimit, new Date().toISOString(), by);
      return { usd: kept.usd, atLimit: kept.atLimit };
    }, 'immediate');
    if (!stored) return undefined;
    trace('admin')('budget.machine_set', stored);
    await runBudgetPass({ record: false });
    return { view: machineBudgetView(undefined, ownerId), ...stored };
  };
  const setAgentSpendAlert: MonthlyBudgets['setAgentSpendAlert'] = (agent, every, meta) => {
    const now = Date.now(), tz = machineTz(), nowIso = new Date(now).toISOString();
    const spent = store.transact(() => {
      const before = store.getSpendAlert(agent.id);
      store.setSpendAlert(agent.id, agent.ownerId, every, nowIso, meta.by);
      const spent = monthSpend(store, monthKey(now, tz), [agent.id]).get(agent.id) ?? 0;
      if (every !== null) primeSpendAlert(store, agent.id, every, spent, now, tz);
      store.addTokenAction({
        id: `ta_${randomBytes(8).toString('hex')}`, agentId: agent.id, ownerId: agent.ownerId, kind: 'budget', at: nowIso,
        by: meta.by, via: meta.via, ...(meta.why ? { why: meta.why.slice(0, 400) } : {}), ...(meta.proposalId ? { proposalId: meta.proposalId } : {}),
        detail: { alertEvery: { from: before?.stepUsd ?? null, to: every } }, outcome: 'applied',
      });
      return spent;
    }, 'immediate');
    trace(agent.id)('budget.step_set', { every, by: meta.by, via: meta.via });
    const al = store.getSpendAlert(agent.id);
    return { view: al ? stepView(al, spent, now, tz) : undefined, now };
  };
  const setMachineSpendAlert: MonthlyBudgets['setMachineSpendAlert'] = (ownerId, every, by) => {
    const now = Date.now(), tz = machineTz();
    const spent = store.transact(() => {
      store.setSpendAlert(MACHINE, ownerId, every, new Date(now).toISOString(), by);
      const spent = [...monthSpend(store, monthKey(now, tz)).values()].reduce((x, y) => x + y, 0);
      if (every !== null) primeSpendAlert(store, MACHINE, every, spent, now, tz);
      return spent;
    }, 'immediate');
    trace('admin')('budget.machine_step_set', { every });
    const al = store.getSpendAlert(MACHINE);
    return { view: al ? stepView(al, spent, now, tz) : undefined, now };
  };

  // The switch's own ask, refused at the next start (modelRuntime.ts serveOwed,
  // which tells only of one nothing was asked or written over since): undone
  // as the pass undoes a switch its runtime refused (downgrade, above).
  const settleRefused = (agentId: string, ask: string, how?: OwedRefusal) => {
    const made = readCheaperAsk(ask);
    if (!made) return;
    return store.transact(() => {
      // The switch's own row, by the budget and month its ask names: another
      // budget's open switch was undone as this one's (HB-1444). An ask made
      // before 2.193.0 names neither: the agent's open switch, as before.
      const row = made.month ? store.getBudgetPause(agentId, made.month) : store.openCheaperPause(agentId);
      const open = row && row.kind === 'cheaper' && !row.resumedAt && (!made.scope || row.scope === made.scope) && (!made.to || row.toModel === made.to) ? row : undefined;
      const a = store.getAgent(agentId);
      // A newer model or a new request for the very same model belongs to its writer.
      if (!open?.toModel || !a || (a.model ?? null) !== open.toModel) return;
      const pending = store.agentHold(agentId, 'model-apply');
      if (pending !== ask) return;
      // Waiting for a rebuild because of a source switch made since the ask
      // (the owner's, onto a source that offers this model): that switch is
      // what waits, and its rebuild puts the model on. The model and the
      // budget's switch stand, and the 1st puts its own model back (HB-1444 review).
      if (how === 'rebuild' && a.aiProfileId !== made.source) return;
      const p = store.getAIProfile(a.aiProfileId);
      if (!p) return;
      // Consume the refused request with its rollback. A write failure
      // leaves both the switch and its request available after a restart.
      store.clearAgentHold(agentId, 'model-apply', ask);
      if (a.aiProfileId === made.source && made.imageHold && store.clearAgentHold(agentId, 'judged-image', made.imageHold.kept)) {
        if (made.imageHold.before !== undefined) store.setAgentHold(agentId, 'judged-image', made.imageHold.before);
      }
      if (made.reapply) {
        // The cheaper model put back for a pause that did not take: undone as
        // the pass undoes it (reapplyCheaper, putCheaperBackOrClose), the model
        // it replaced back (on the same source) and the switch closed as the
        // budget's doing, so the next pass judges it afresh (HB-1444).
        const back = a.aiProfileId === made.source ? made.reapply.own : undefined;
        if (back !== undefined) store.setAgentModel(agentId, back, { hatchabot: true });
        store.resumeBudgetPause(agentId, open.month, new Date().toISOString(), 'budget-changed');
        return { event: 'budget.model_restored', detail: { agentId, why: 'budget-changed', model: open.fromModel ?? null } };
      }
      // A source switched since changes what the model means, so it stands:
      // only the switch's record goes, as in the pass.
      const back = a.aiProfileId !== made.source ? undefined
        // The model to come back (a class's written meanwhile included), while its source offers it.
        : open.fromModel ? (modelOverrideProblem(p, open.fromModel) ? null : open.fromModel)
        // A follower whose source's default moved since is held on the default it followed, while the menu offers it.
        : made.defaultThen && p.model !== made.defaultThen && !modelOverrideProblem(p, made.defaultThen) ? made.defaultThen : null;
      if (back !== undefined) store.setAgentModel(agentId, back, { hatchabot: true });
      store.budgets.dropCheaperPause(agentId, open.month, open.scope);
      return { event: 'budget.downgrade_failed', detail: { agentId, error: `the runtime did not take ${open.toModel} when Hatchabot restarted` } };
    }, 'immediate');
  };
  const cheaperRefused = (agentId: string, ask: string, how?: OwedRefusal): void => {
    try {
      const change = settleRefused(agentId, ask, how);
      if (change) trace(agentId)(change.event, change.detail);
    } catch (err) { deps.warn({ agentId, err: String((err as Error)?.message ?? err).slice(0, 200) }, 'budget.cheaper_refused_unsettled'); throw err; }
  };

  return {
    runPass: runBudgetPass,
    runPausedReplies,
    disownPauseOnStop,
    cheaperRefused,
    // No runtime asked at the boot: a record that says RUNNING may be one
    // the restart cut off, which the first reconcile has not put right yet
    // (it is waited for 30 s at most), so its hold waits for a pass.
    recordCutOffPauses: () => recordCutOffPauses(store, serviceLog, () => undefined),
    // Its runtime asked, as a pass asks it: a Start's hold names no record
    // that says RUNNING (that record clears it), so only the runtime tells.
    settleOwnerStarts: () => settleOwnerStarts({ store, isBusy: reservationBlocksWork, runtimePhase: bootPhase, log: traceBudget }, machineTz())
      .catch((err: unknown) => { deps.warn({ err: String(err) }, 'budget.owner_starts_unsettled'); return []; }),
    billingOf, unpricedModelOf, priceNoteOf, machinePriceNote, chatNoteOf, machineBudgetView,
    setAgentBudget, setMachineBudget, setAgentSpendAlert, setMachineSpendAlert,
    stop: () => { if (replies) clearInterval(replies); },
  };
}
