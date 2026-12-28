import type { Agent } from '../../domain/types.js';
import type { RuntimeStatus } from '../../providers/provider.js';
import type { BudgetStore } from '../../store/budgetStore.js';
import type { UsageStore } from '../../store/usageStore.js';
import type { BudgetPauseRow, BudgetRow, SpendAlertRow, Store } from '../../store/store.js';
import { hourMix } from './usage.js';
import { REMAKES_RUNTIME, rethrowIfCrash, settleStartsOwedOn, type OpKind } from '../coordination/operations.js';
import type { StoredProfile } from './modelScorecard.js';
import { addMix, LOCAL_MODEL, priceMix, type TokenMix } from '../../domain/modelOptions.js';
import { envSettings } from '../../config/envCatalog.js';
import { MAX_BUDGET, type AtLimit } from '../../domain/budgetRules.js';

/**
 * Budgets (docs/features.md, "Budgets"): a monthly limit in US dollars at API
 * prices, on one agent or on the whole machine. At 80% the owner gets a
 * "Alerts" line and one message on the manager's chat; at 100% the same,
 * and — when the budget says so — the agent is paused (stopped, as the Stop
 * button does) until the 1st of next month, until its budget is raised, or
 * until someone starts it by hand (then not again that month). The manager
 * itself is never paused. On a Claude plan the dollars are an equivalent
 * (the badges' pricing), not a bill.
 *
 * The figures are the cost badges' (agentCosts.ts): the usage sampler's
 * per-model hour buckets priced with modelOptions.priceMix. Those keep 30 days,
 * so each pass writes what every agent cost per calendar day (the machine's
 * time zone) to agent_cost_days, and a month is the sum of its days. Runs after
 * each usage pass (every 10 minutes): no container is read and none is woken.
 */

/** A budget caller's ledger on the shared connection, and its operations on other records. */
export type BudgetStorage<Ledger extends keyof BudgetStore, Support extends keyof Store = never> =
  { budgets: Pick<BudgetStore, Ledger> } & Pick<Store, Support>;

type BudgetViewStore = Pick<Store, 'getAgent' | 'getBudgetPause' | 'openBudgetPauses' | 'getBudget' | 'costBetween'>;

export const MACHINE = 'machine';
export const WARN_AT = 0.8;
/** An agent that made a model call this recently is mid-turn: its pause waits for the next pass. */
export const QUIET_MS = 3 * 60_000;
/**
 * How long a pause waits for a quiet moment once 100% is reached. An agent in a
 * loop or under steady load is never quiet for three minutes, and the limit
 * exists for exactly that case: past this it is paused mid-turn (audit, 2026-10-20).
 */
export const PAUSE_WAIT_MS = 20 * 60_000;
/**
 * A cheaper-model switch the agent's runtime keeps refusing: tried every pass
 * until its 100% message has gone (PAUSE_WAIT_MS after the limit), then at most
 * this often. Its refusal goes on the agent's timeline once a day; the rest to
 * the service log (regression audit, 2026-10-22).
 */
export const DOWNGRADE_RETRY_MS = 3_600_000;
/** The budget mark kept when its 100% message said a switch did not take; told once a later one takes. */
const LATE_SWITCH = 101;
/** A month's figure this far under what was told of it was corrected (HB-2170). Nearer, it may only waver around it, and would be told each time. */
const CORRECTED_UNDER = 0.9;
/**
 * How a switch to a cheaper model ends when a class moves its agent to
 * another AI source and that drops the cheaper model (classChanges.ts
 * applyClassToAgent): neither the owner's choice nor a month's end, so the
 * next pass judges the agent again on its new source (HB-1477).
 */
export const CLASS_SOURCE = 'class-source';
/**
 * A switch its class ended (CLASS_SOURCE), judged again on the new source
 * once it was rebuilt there, and already on the cheapest model it can run
 * there: what its Usage line says (HB-1477 review).
 */
export const CLASS_SOURCE_CHEAPEST = 'class-source-cheapest';
const classEnded = (by: string | undefined): boolean => by === CLASS_SOURCE || by === CLASS_SOURCE_CHEAPEST;
/**
 * A model its owner sets by hand after a class ended its budget's switch
 * (CLASS_SOURCE) wins for the rest of the month, as one set while the
 * switch was open does: this month's row becomes the owner's, so the next
 * pass leaves it alone (HB-1477 review). Last month's switch, which its
 * class ended this month (what runBudgets' skip reads too), has no row of
 * this month's to become theirs: one is written as the owner's, as Start
 * over a cut-off pause writes one (startedOverCutOffPause). Before, the
 * next pass, with its budget reached again, switched their model down
 * (HB-1552). Called in the write's transaction.
 */
export function ownModelOverClass(
  store: BudgetStorage<'addBudgetPause', 'getBudgetPause' | 'retagBudgetPause' | 'resumeBudgetPause'>,
  agentId: string, now = Date.now(),
): void {
  const tz = machineTz();
  const month = monthKey(now, tz);
  for (const by of [CLASS_SOURCE, CLASS_SOURCE_CHEAPEST]) store.retagBudgetPause(agentId, month, by, 'owner');
  if (store.getBudgetPause(agentId, month)) return;
  const last = store.getBudgetPause(agentId, prevMonth(month));
  if (!last?.resumedAt || !classEnded(last.resumedBy) || monthKey(Date.parse(last.resumedAt), tz) !== month) return;
  const at = new Date(now).toISOString();
  store.budgets.addBudgetPause(agentId, month, last.scope, at, last.kind === 'cheaper' && last.toModel ? { fromModel: last.fromModel ?? null, toModel: last.toModel } : undefined);
  store.resumeBudgetPause(agentId, month, at, 'owner');
}
/**
 * Its owner chose its model by hand (POST /v1/agents/:id/model, or PATCH
 * with a model), the very model a budget's switch put on included: every
 * switch to a cheaper model still open on it is closed as the owner's, in
 * the write's transaction, so the budget leaves it alone until the 1st, as
 * after any model changed by hand. Before, a choice of the cheaper model the
 * switch had put on changed nothing on the record, and a raise or the 1st
 * put back the model the switch had replaced over it (HB-1709).
 */
export function ownCheaperSwitches(store: BudgetStorage<'closeBudgetPause', 'openBudgetPauses'>, agentId: string, now = Date.now()): void {
  const at = new Date(now).toISOString();
  for (const p of store.openBudgetPauses(agentId)) if (p.kind === 'cheaper') store.budgets.closeBudgetPause(p, at, 'owner');
}
const refusals = new WeakMap<BudgetDeps['store'], Map<string, { at: number; day: string }>>();
const refusalsOf = (store: BudgetDeps['store']) => { let m = refusals.get(store); if (!m) refusals.set(store, m = new Map()); return m; };
/** Cost days are kept this long (last month and this one, with room). */
const KEEP_DAYS = 100;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const r2 = (x: number) => Math.round(x * 100) / 100;

export const machineTz = (): string => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

/** "YYYY-MM-DD HH:MM" in the zone. */
function local(ms: number, tz: string): string {
  try { return new Date(ms).toLocaleString('sv-SE', { timeZone: tz, hour12: false }).replace('T', ' ').slice(0, 16); } catch { return new Date(ms).toISOString().replace('T', ' ').slice(0, 16); }
}
export const dayKey = (ms: number, tz: string) => local(ms, tz).slice(0, 10);
export const monthKey = (ms: number, tz: string) => local(ms, tz).slice(0, 7);
const daysIn = (month: string) => { const [y, m] = month.split('-').map(Number); return new Date(Date.UTC(y!, m!, 0)).getUTCDate(); };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthName = (month: string) => MONTHS[Number(month.slice(5, 7)) - 1] ?? month;
export function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y! + 1}-01` : `${y}-${String(m! + 1).padStart(2, '0')}`;
}
export function prevMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y! - 1}-12` : `${y}-${String(m! - 1).padStart(2, '0')}`;
}
/** How much of the month has gone by, 0–1, in the zone. */
export function monthElapsed(now: number, tz: string): number {
  const l = local(now, tz);
  const day = Number(l.slice(8, 10)), h = Number(l.slice(11, 13)), min = Number(l.slice(14, 16));
  return Math.min(1, Math.max(0, (day - 1 + (h + min / 60) / 24) / daysIn(l.slice(0, 7))));
}

/**
 * The local day of an hour bucket ("YYYY-MM-DDTHH", UTC), each hour worked
 * out once: one pass over the fleet asks the same few hundred hours of every
 * agent and model, and a time-zone format per bucket held the event loop for
 * seconds (HB-0893). Undefined for one that is not a time.
 */
export function hourDays(tz: string): (hour: string) => string | undefined {
  const seen = new Map<string, string | undefined>();
  return (hour) => {
    if (seen.has(hour)) return seen.get(hour);
    const at = Date.parse(`${hour}:00:00Z`);
    const d = Number.isFinite(at) ? dayKey(at, tz) : undefined;
    seen.set(hour, d);
    return d;
  };
}

/**
 * An agent's cost per local day from its stored profile's hour buckets; the
 * window's first (partial) day named. `unpriced`: the tokens per day that ran on
 * a model with no known price (OpenAI's and Google's, today). Their cost is not
 * $0, it is unknown: they are kept apart so the page and a budget can say so
 * (HB-0402). `local`: the agent's source is local, so nothing of it is billed.
 * `importedAt`: only what it used here counts, and the day it came is there
 * while the window reaches it, to replace what an older release filed (HB-2169).
 */
export function dailyCosts(p: StoredProfile | undefined, tz: string, opts: { local?: boolean; dayOf?: (hour: string) => string | undefined; importedAt?: string } = {}): { days: Map<string, number>; unpriced: Map<string, number>; partialDay?: string } {
  const days = new Map<string, number>();
  const unpriced = new Map<string, number>();
  if (!p?.models) return { days, unpriced };
  const perDay = new Map<string, Map<string, TokenMix>>();
  const dayOf = opts.dayOf ?? hourDays(tz);
  const own = opts.importedAt ? firstOwnHour(opts.importedAt) : '';
  const cameAt = Date.parse(opts.importedAt ?? '');
  if (p.since && cameAt >= p.since) perDay.set(dayKey(cameAt, tz), new Map());
  for (const [model, s] of Object.entries(p.models)) {
    for (const [h, v] of Object.entries(s.h ?? {})) {
      if (h < own) continue;
      const d = dayOf(h);
      if (d === undefined) continue;
      const byModel = perDay.get(d) ?? new Map<string, TokenMix>();
      byModel.set(model, addMix(byModel.get(model) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, hourMix(v)));
      perDay.set(d, byModel);
    }
  }
  for (const [d, byModel] of perDay) {
    let usd = 0, tokens = 0;
    for (const [model, mix] of byModel) {
      const priced = priceMix(model, mix);
      if (priced !== undefined) usd += priced;
      else if (!opts.local && !LOCAL_MODEL.test(model)) tokens += mix.input + mix.output + mix.cacheRead + mix.cacheWrite;
    }
    days.set(d, usd);
    if (tokens > 0) unpriced.set(d, tokens);
  }
  return { days, unpriced, ...(p.since ? { partialDay: dayKey(p.since, tz) } : {}) };
}

/**
 * The first whole UTC hour ("2026-10-09T14") an agent that came from a copy was
 * here for. Its transcripts are counted by the hour, so the one it came in, part
 * its old self's, is left out (HB-2169).
 */
export const firstOwnHour = (importedAt: string) => new Date(Math.ceil(Date.parse(importedAt) / HOUR) * HOUR).toISOString().slice(0, 13);

/** Write every agent's cost days from what the sampler stored. */
export function recordCostDays(
  store: Pick<Store, 'listAllActiveAgents' | 'modelProfiles' | 'getAIProfile' | 'setCostDays' | 'pruneCostDays'> & { usage: Pick<UsageStore, 'importedAt' | 'dropUseBefore'> },
  tz: string, now = Date.now(),
): void {
  const agents = store.listAllActiveAgents().filter((a) => a.state !== 'DELETED');
  const profiles = store.modelProfiles(agents.map((a) => a.id)) as Map<string, { profile: StoredProfile; at: string }>;
  // One zone for the whole pass: each hour's day worked out once, for every agent (HB-0893).
  const dayOf = hourDays(tz);
  const imported = store.usage.importedAt([...profiles.keys()]);
  for (const [id, { profile }] of profiles) {
    if (profile.hourly !== true && !Object.values(profile.models ?? {}).some((s) => s.h && Object.keys(s.h).length)) continue;
    const agent = agents.find((a) => a.id === id);
    // The source its container runs, as every other cost reads it: during a switch the one chosen is not it yet (HB-1579).
    const local = !!agent && store.getAIProfile(agent.appliedProfileId ?? agent.aiProfileId)?.vendor === 'local';
    const importedAt = imported.get(id);
    if (importedAt) store.usage.dropUseBefore(id, dayKey(Date.parse(importedAt), tz), firstOwnHour(importedAt));
    const { days, unpriced, partialDay } = dailyCosts(profile, tz, { local, dayOf, importedAt });
    if (days.size) store.setCostDays(id, days, partialDay, unpriced);
  }
  store.pruneCostDays(dayKey(now - KEEP_DAYS * DAY, tz));
}

/** Each agent's spend in a month ("YYYY-MM"). */
export function monthSpend(store: Pick<Store, 'costBetween'>, month: string, agentIds?: string[]): Map<string, number> {
  return store.costBetween(`${month}-01`, `${month}-31`, agentIds);
}

/** Each agent's tokens in a month ("YYYY-MM") on models with no known price. */
export function monthUnpriced(store: Pick<Store, 'unpricedBetween'>, month: string, agentIds?: string[]): Map<string, number> {
  return store.unpricedBetween(`${month}-01`, `${month}-31`, agentIds);
}

/**
 * What a limit in dollars cannot see on an agent, in words ("" = nothing): the
 * model it runs on now has no known price, or part of this month's use did.
 */
export function priceGapNote(gap: { model?: string; tokens: number }): string {
  if (gap.model) return `No price known for ${bare(gap.model)}, so what it costs cannot be measured in dollars: a limit or "Tell me every $…" cannot be enforced on it.`;
  if (gap.tokens > 0) return `${Math.round(gap.tokens).toLocaleString('en-US')} tokens this month ran on a model with no price known and are not counted: a limit or "Tell me every $…" sees only the rest.`;
  return '';
}
/** The same for the machine's total: how many agents it leaves out, not who (they may be anyone's). */
export function machinePriceGapNote(agents: number): string {
  if (!agents) return '';
  return `${agents} agent${agents === 1 ? '' : 's'} on this machine ${agents === 1 ? 'uses a model' : 'use models'} with no price known: this total leaves that spend out, so a limit or "Tell me every $…" here cannot count it.`;
}

/**
 * A round budget a little above what an agent costs a month now ($5 at least),
 * never above MAX_BUDGET: a Set or Raise button the budget route then refused
 * (HTTP 400) was a dead button (#182).
 */
export function suggestBudget(monthlyUSD: number): number {
  const want = Math.max(5, monthlyUSD * 1.25);
  const steps = [5, 10, 15, 20, 25, 30, 40, 50, 75, 100, 150, 200, 250, 300, 400, 500, 750, 1000, 1500, 2000, 3000, 5000];
  return Math.min(MAX_BUDGET, steps.find((s) => s >= want) ?? Math.ceil(want / 1000) * 1000);
}

export interface BudgetView {
  scope: string;
  usd: number;
  atLimit: AtLimit;
  month: string;
  /** Spent this month so far, USD. */
  spent: number;
  pct: number;
  /** The month's total at this pace (from the 3rd day on). */
  onPace?: number;
  /** 0, 80 (warned) or 100 (reached). */
  level: 0 | 80 | 100;
  /** "November 1": when a pause or a cheaper model ends by itself. */
  resetsOn: string;
  /** Paused by this budget now. */
  /** staysStopped: stopped by hand as well, so the end of the pause does not start it. */
  /** ended: paused for a month that is over, and the start it was owed on the 1st has not happened yet (HB-1011). */
  paused?: { at: string; staysStopped?: boolean; ended?: EndedPause };
  /** Moved to a cheaper model by this budget now. */
  /** `classModel`: the cheaper model is its class's own, which is what comes back when the switch ends: nothing to switch back to (HB-1477 review). */
  /** `ended`: a switch for a month that is over, its own model still owed (its restore failed): it runs on `to` until a pass puts it back (HB-1496). */
  downgraded?: { at: string; to: string; classModel?: true; ended?: EndedSwitch };
  /** Started (or its model changed) by hand after this month's action: left alone until the 1st. */
  resumedByHand?: boolean;
  /** Its class moved it to another AI source, which ended this month's switch to a cheaper model: to be judged again on that source after its rebuild ('pending', CLASS_SOURCE, HB-1477), or judged there with nothing cheaper ('cheapest', CLASS_SOURCE_CHEAPEST). */
  classMovedSource?: 'pending' | 'cheapest';
  /** The machine's budget only, reached: the agent with more than half of the month's spend (HB-2025), which its line names. */
  mostly?: MachineMostly;
}

/**
 * One agent with more than half of the machine's month (HB-2025): its name
 * and spend (USD); `owner` when it is another account's than the reader's
 * (that account's name here: its display name, user name or address); and
 * `gone` when it was deleted or archived since (its spend still counts until
 * the 1st, as billing history). An agent's usage is read from its own
 * container, so its figures are its own word: the machine's budget still
 * judges the plain total (the owner's decision, design S92 option D), and its
 * 100% message and line name this agent and the way out. No id: it carries
 * what the line says, no more.
 */
export interface MachineMostly { name: string; spent: number; owner?: { name?: string }; gone?: 'deleted' | 'archived' }

/** What machineMostly reads: the agent, and its account's name. */
export type MostlyStore = Pick<Store, 'getAgent' | 'localAccount' | 'emailForOwner'>;
/**
 * The agent with more than half of `spend` (each agent's this month, USD),
 * named from the store, for `reader` (who reads the words; none: anyone, so
 * its account is named); undefined when no agent has more than half.
 */
export function machineMostly(store: MostlyStore, spend: Map<string, number>, reader?: string): MachineMostly | undefined {
  let total = 0, top: [string, number] | undefined;
  for (const [id, x] of spend) {
    if (!(x > 0)) continue;
    total += x;
    if (!top || x > top[1]) top = [id, x];
  }
  if (!top || !(2 * top[1] > total)) return undefined;
  const a = store.getAgent(top[0]);
  if (!a) return undefined;
  const account = a.ownerId === reader ? undefined : store.localAccount(a.ownerId);
  const ownerName = a.ownerId === reader ? undefined : (account ? account.displayName || account.username : store.emailForOwner(a.ownerId));
  const gone = a.state === 'DELETED' || a.state === 'DELETING' ? 'deleted' as const : a.state === 'ARCHIVED' ? 'archived' as const : undefined;
  return { name: a.name, spent: r2(top[1]), ...(a.ownerId === reader ? {} : { owner: ownerName ? { name: ownerName } : {} }), ...(gone ? { gone } : {}) };
}

/**
 * The words that name it: in the 100% message (`total`: the machine's spend)
 * or on the line (none). The way out is the budget set to warn, or raised:
 * the next pass starts what only it paused, or puts back what only it moved,
 * whoever owns the agent (one its own budget also holds stays). Warn stays
 * until someone sets it back (nothing does on the 1st), so the words say to
 * set it back to what it was then, naming a cheaper-model setting it
 * replaces. A budget that only warns did nothing to undo. The agent's Usage
 * and Activity are its owner's to open: another account is asked to look,
 * or to stop it.
 */
function mostlyWords(m: MachineMostly, atLimit: AtLimit, month: string, total?: number): string {
  const inMessage = total !== undefined;
  const first = `${monthName(nextMonth(month))} 1`;
  const named = `Most of it (${money(m.spent)}${inMessage ? ` of ${money(total)}` : ''}) is one agent's: "${m.name}"${m.owner ? ` (owned by ${m.owner.name ?? 'another account'})` : ''}`;
  const undo = atLimit === 'pause' ? 'any agent only this budget paused starts again within ten minutes'
    : atLimit === 'cheaper' ? 'any agent only this budget moved goes back to its own model within ten minutes' : '';
  const was = atLimit === 'cheaper' ? '"cheaper model"' : 'pause';
  const instead = atLimit === 'cheaper' ? ' in place of "cheaper model"' : '';
  // The message's own last line already says to raise it.
  const lever = undo ? (inMessage ? `set this budget to warn${instead} (${undo})` : `set this budget to warn (and back to ${was} on ${first}) or raise it`) : '';
  const back = undo && inMessage ? ` Warn stays until you set it back: set it to ${was} again on ${first}.` : '';
  const look = m.owner ? `ask ${m.owner.name ?? 'its owner'} to look at it on their Usage page and in its Activity, or to stop it` : 'look at it on the Usage page and in its Activity';
  const said = m.gone
    ? `${named}, ${m.gone} since: its spend still counts until ${first}${lever ? `. If that looks wrong, ${lever}` : ''}`
    : `${named}, whose usage is read from its own container. If that looks wrong, ${lever ? `${lever}, and ` : ''}${look}`;
  return inMessage ? `${said}.${back}` : said;
}

export function levelOf(spent: number, usd: number): 0 | 80 | 100 {
  return spent >= usd ? 100 : spent >= usd * WARN_AT ? 80 : 0;
}

/** A budget pause whose month is over, still owed its start: the month it was for, and what was spent in it. */
export interface EndedPause {
  month: string;
  /** Spent in that month, USD: the agent's own, or the whole machine's (`machine`) for the machine's budget, to its owner only. */
  spent: number;
  /** `spent` is the whole machine's. */
  machine?: true;
  /** "November 1": when the pause ended; none when it ended this month with its budget changed (`removed`, `raised`, `changed`). */
  on?: string;
  /** Its budget was removed in the month it paused it: that ended the pause, and the start it is owed has not happened yet (HB-1316). */
  removed?: true;
  /** Its budget was raised past this month's spend in the month it paused it (HB-1496). */
  raised?: true;
  /** Its budget was set to warn, or to a cheaper model, in the month it paused it (HB-1496). */
  changed?: true;
}

/**
 * Why this month's pause no longer holds it, its budget changed since:
 * removed (HB-1316), raised past this month's spend, or set to warn or to a
 * cheaper model (HB-1496); what runBudgets ends it for ("budget-raised").
 * Undefined while its budget still pauses it.
 */
function pauseEndedNow(store: Pick<Store, 'getBudget' | 'costBetween'>, agentId: string, month: string, scope: string): Pick<EndedPause, 'removed' | 'raised' | 'changed'> | undefined {
  const b = store.getBudget(scope);
  if (!b) return { removed: true };
  if (b.atLimit !== 'pause') return { changed: true };
  const spend = monthSpend(store, month, scope === MACHINE ? undefined : [agentId]);
  const spent = scope === MACHINE ? [...spend.values()].reduce((s, x) => s + x, 0) : spend.get(agentId) ?? 0;
  return spent < b.usd ? { raised: true } : undefined;
}

/** A budget's switch to a cheaper model whose month is over, its own model still owed: the month it was for, and the 1st it ended on. */
export interface EndedSwitch {
  month: string;
  /** "November 1". */
  on: string;
  /** It was this Hatchabot's budget's. */
  machine?: true;
}

/**
 * Its budget's switch to a cheaper model from a month that is over, still
 * open: each pass tries to put its own model back (runBudgets, "new-month")
 * and its runtime has refused so far, so it runs on the cheaper model. Not
 * once its model was changed by hand (the next pass closes it as the
 * owner's), and not while a cheaper-model budget that covers it is reached
 * this month, which holds it there as the pass does. Before, every view read
 * only this month's switch, and such an agent showed nothing (HB-1496).
 */
export function endedSwitchOwed(store: BudgetViewStore, agentId: string, month: string, scope: string): { at: string; to: string; ended: EndedSwitch } | undefined {
  const a = store.getAgent(agentId);
  if (!a || !switchable(a)) return undefined;
  const now = store.getBudgetPause(agentId, month);
  if (now && !now.resumedAt) return undefined;
  const p = store.openBudgetPauses(agentId).filter((x) => x.kind === 'cheaper' && x.scope === scope && x.month < month && !!x.toModel).at(-1);
  if (!p || (a.model ?? null) !== p.toModel) return undefined;
  if (cheaperDue(store, a, month)) return undefined;
  return { at: p.pausedAt, to: p.toModel!, ended: { month: p.month, on: `${monthName(nextMonth(p.month))} 1`, ...(scope === MACHINE ? { machine: true as const } : {}) } };
}

/** The line for a switch to a cheaper model that has ended but whose own model is not back yet (HB-1496). */
export function endedSwitchLine(e: EndedSwitch): string {
  return `${e.machine ? "This Hatchabot's budget's" : "Its budget's"} cheaper model ended on ${e.on}, but its own model could not be put back yet: Hatchabot tries again each pass, or choose its model now`;
}

/**
 * Its budget pause from a month that is over, still open: the pass owed it a
 * start on the 1st, and it has not had one (its machine did not answer, or
 * it was busy), so each pass tries again. Not one that starts nothing (it
 * was stopped by hand, or it is asleep: the next pass closes those), and not
 * once it is up. Before, every view read only this month's pauses, and such
 * an agent showed as stopped for no reason while a start was still owed
 * (HB-1011).
 */
export function endedPauseOwed(store: BudgetViewStore, agentId: string, month: string, scope: string, opts: { machineSpend?: boolean } = {}): { at: string; ended: EndedPause } | undefined {
  const a = store.getAgent(agentId);
  if (!a || a.state !== 'STOPPED' || a.hibernatedAt) return undefined;
  // This month's too, when its budget no longer pauses it (removed, HB-1316;
  // raised, or set to warn or a cheaper model, HB-1496): the pass owes it a
  // start as on the 1st.
  const rows = store.openBudgetPauses(agentId).filter((x) => x.kind === 'pause' && x.scope === scope && x.month <= month && !x.alreadyStopped);
  const endedNow = rows.some((x) => x.month === month) ? pauseEndedNow(store, agentId, month, scope) : undefined;
  const p = rows.filter((x) => x.month < month || !!endedNow).at(-1);
  if (!p) return undefined;
  // Held by a pause budget this month (its own or the machine's): the pass
  // does not try to start it, and that pause's own line says why (HB-1316).
  const nowPause = p.month < month ? store.getBudgetPause(agentId, month) : undefined;
  if ((nowPause && !nowPause.resumedAt && nowPause.kind === 'pause') || pauseDue(store, a, month)) return undefined;
  // The whole machine's spend is its owner's to see (GET /v1/budgets gives it
  // to no one else): anyone else's tile says what their own agent spent.
  const machine = scope === MACHINE && opts.machineSpend === true;
  const spend = monthSpend(store, p.month, machine ? undefined : [agentId]);
  const spent = machine ? [...spend.values()].reduce((s, x) => s + x, 0) : spend.get(agentId) ?? 0;
  const when = p.month === month ? endedNow! : { on: `${monthName(nextMonth(p.month))} 1` };
  return { at: p.pausedAt, ended: { month: p.month, spent: r2(spent), ...when, ...(machine ? { machine: true as const } : {}) } };
}

/** The line for a pause that has ended but whose start has not happened yet (HB-1011). */
export function endedPauseLine(e: EndedPause, whose: 'it' | 'this Hatchabot'): string {
  const which = whose === 'it' ? "Its budget's pause" : "Its pause for this Hatchabot's budget";
  const budget = whose === 'it' ? 'Its budget' : "This Hatchabot's budget";
  const ended = e.removed ? `${budget} was removed, which ended its pause` : e.raised ? `${budget} was raised, which ended its pause`
    : e.changed ? `${budget} no longer pauses it, which ended its pause` : `${which} ended on ${e.on}`;
  return `${ended}, but it could not be started yet: Hatchabot tries again each pass, or start it now. ${e.machine ? 'This Hatchabot' : 'It'} used ${money(e.spent)} in ${monthName(e.month)}`;
}

export function budgetView(store: BudgetViewStore, b: BudgetRow, spent: number, now: number, tz: string, agentId?: string): BudgetView {
  const month = monthKey(now, tz);
  const elapsed = monthElapsed(now, tz);
  const act = agentId ? store.getBudgetPause(agentId, month) : undefined;
  const open = act && !act.resumedAt && act.scope === b.scope;
  const openPause = open && act.kind === 'pause';
  // This month's pause its budget no longer holds (raised past the spend,
  // or set to warn or a cheaper model) is ended, as one whose budget was
  // removed: said so while the start it is owed has not happened (HB-1496).
  const ended = agentId && (!openPause || b.atLimit !== 'pause' || spent < b.usd) ? endedPauseOwed(store, agentId, month, b.scope) : undefined;
  const openCheaper = open && act.kind === 'cheaper' && act.toModel ? act : undefined;
  const switchEnded = agentId && !openCheaper ? endedSwitchOwed(store, agentId, month, b.scope) : undefined;
  return {
    scope: b.scope, usd: b.usd, atLimit: b.atLimit, month,
    spent: r2(spent), pct: Math.round((spent / b.usd) * 100),
    ...(elapsed >= 2 / 31 ? { onPace: r2(spent / elapsed) } : {}),
    level: levelOf(spent, b.usd),
    resetsOn: `${monthName(nextMonth(month))} 1`,
    ...(ended ? { paused: ended } : openPause ? { paused: { at: act.pausedAt, ...(act.alreadyStopped ? { staysStopped: true } : {}) } } : {}),
    ...(openCheaper ? { downgraded: { at: openCheaper.pausedAt, to: openCheaper.toModel!, ...(openCheaper.fromModel === openCheaper.toModel ? { classModel: true as const } : {}) } }
      : switchEnded ? { downgraded: { at: switchEnded.at, to: switchEnded.to, ended: switchEnded.ended } } : {}),
    ...(act?.resumedBy === 'owner' ? { resumedByHand: true } : {}),
    ...(classEnded(act?.resumedBy) && act!.scope === b.scope ? { classMovedSource: act!.resumedBy === CLASS_SOURCE_CHEAPEST ? 'cheapest' as const : 'pending' as const } : {}),
  };
}

const money = (x: number) => (x >= 100 ? `$${Math.round(x)}` : `$${x.toFixed(2)}`);
const whole = (x: number) => (Number.isInteger(x) ? `$${x}` : `$${x.toFixed(2)}`);
const bare = (model: string) => model.replace(/^.*\//, '');

/** The Alerts line for a budget at 80% or more, or a pause still owed its start ("" otherwise). */
export function budgetLine(v: BudgetView, whose: string): string {
  const of = `its ${whole(v.usd)} budget for ${monthName(v.month)}`;
  if (v.paused?.ended) return endedPauseLine(v.paused.ended, whose === 'it' ? 'it' : 'this Hatchabot');
  if (v.paused?.staysStopped) return `Over ${of} (${money(v.spent)}), and stopped by hand: it stays stopped until you start it`;
  if (v.paused) return `Paused: ${whose} used ${of} (${money(v.spent)}). It starts again on ${v.resetsOn} — or raise the budget, or start it now`;
  if (v.downgraded?.ended) return endedSwitchLine(v.downgraded.ended);
  // On its class's own model (the cheaper one): over its budget, and nothing to switch back to (HB-1477 review).
  if (v.downgraded?.classModel) return `Over ${of} (${money(v.spent)}): on ${bare(v.downgraded.to)}, its class's model`;
  if (v.downgraded) return `Over ${of} (${money(v.spent)}): on ${bare(v.downgraded.to)} until ${v.resetsOn} — raise the budget to switch back now`;
  // Its class's move to another source ended the switch: not the owner's taking over (HB-1477).
  // Said as it stands: waiting for its rebuild there and the check after it, or judged there already (HB-1477 review).
  const moved = "its class moved it to another AI source, which ended its budget's cheaper model";
  const after = v.atLimit === 'cheaper' && v.classMovedSource === 'pending' ? ` (${moved}: its budget's first check after it is rebuilt there moves it to that source's cheapest model, if one costs less)`
    : v.atLimit === 'cheaper' && v.classMovedSource === 'cheapest' ? ` (${moved}: it is already on the cheapest model it can run there)`
    : v.atLimit !== 'warn' && v.resumedByHand ? ' (you took over after its budget acted: left alone until the 1st)' : '';
  if (v.level === 100) return `Over ${of}: ${money(v.spent)} so far${v.onPace && v.onPace > v.spent ? `, on pace for ${money(v.onPace)}` : ''}${after}${v.mostly ? `. ${mostlyWords(v.mostly, v.atLimit, v.month)}` : ''}`;
  if (v.level === 80) return `Used ${v.pct}% of ${of} (${money(v.spent)})${v.onPace ? ` — on pace for ${money(v.onPace)}` : ''}${v.atLimit === 'pause' ? '; it pauses at 100%' : v.atLimit === 'cheaper' ? '; it moves to a cheaper model at 100%' : ''}`;
  return '';
}

export interface BudgetDeps {
  store: BudgetStorage<
    'addBudgetMark' | 'budgetMark' | 'markBudgetTold' | 'dropBudgetMarks' | 'pruneBudgetMarks' | 'addBudgetPause' | 'closeBudgetPause'
    | 'spendAlertState' | 'setSpendAlertState' | 'pruneSpendAlertState',
    'listBudgets' | 'getBudget' | 'getBudgetPause' | 'listBudgetPauses' | 'openBudgetPauses' | 'resumeBudgetPause'
    | 'retagBudgetPause' | 'getSpendAlert' | 'listSpendAlerts' | 'usageCursor' | 'agentHold' | 'agentHolds' | 'setAgentHold'
    | 'clearAgentHold' | 'transact' | 'recordEvent' | 'getAgent' | 'costBetween' | 'setHibernated' | 'setAgentState'
    | 'listOperations' | 'localAccount' | 'emailForOwner'
  > & Parameters<typeof recordCostDays>[0] & Parameters<typeof settleStartsOwedOn>[0];
  /** Tell the owner (the manager's chat, else the agent's own); true if it reached them. */
  tell(ownerId: string, agent: Agent, text: string): Promise<boolean>;
  /** Stop a running agent for its budget; false when it could not be stopped now (busy). */
  pause(agent: Agent): Promise<boolean>;
  /**
   * Start an agent a budget paused. False keeps the pause open for the next pass: it could not be started now, or only a rebuild was queued, which may never bring it up.
   * `authorized`: whether this resume may still start it, judged by Start under the write lock right
   * before it starts the runtime or queues its rebuild (resumeStillAuthorized, HB-1709), and with
   * `'rebuilt'` at the end of that rebuild (HB-1763).
   */
  resume(agent: Agent, authorized: (at?: 'rebuilt') => boolean, pause: BudgetPauseRow): Promise<boolean>;
  /**
   * Move an agent to the cheapest model its source offers that its runtime can use (live), recorded in
   * the model ledger as the budget's; undefined when there is nothing cheaper.
   * `from` is its own model pin before (null: its source's default).
   * `hold`: called with the record's write of the cheaper model, in one
   * transaction, before it is applied: it opens the switch's pause row
   * then, so a change made while it applies (a class's model) sees it and
   * sets the model that comes back. The writer settles a refusal against its exact request.
   * `made`: the budget and month whose switch it is, which its model ask
   * names, so a refusal after a restart undoes only that row (HB-1444).
   */
  downgrade?(agent: Agent, hold: (from: string | null, to: string) => void, made: { scope: string; month: string }): Promise<{ from: string | null; to: string } | undefined>;
  /** Put its pin back (null = source default). For a pause, claim its stop in the model write transaction. */
  restoreModel?(agent: Agent, pin: string | null, claimForPause?: (pin: string | null) => boolean): Promise<boolean>;
  /**
   * Put back the cheaper model a budget had chosen (its own was put back for a
   * pause that then did not happen), recorded as that budget's switch. True
   * if the runtime took it. 'settled' leaves a handled refusal or newer choice alone.
   * `made`: the switch's budget and month, which its model ask names (HB-1444).
   */
  reapplyCheaper?(agent: Agent, model: string | null, made: { scope: string; month: string }): Promise<boolean | 'settled'>;
  isBusy(agentId: string): boolean;
  /**
   * What follows a start (the after-start's startHooksFor), for an agent a
   * pass marked running: an owner's Start a restart cut off that it finds
   * took (settleOwnerStarts, HB-1756). Never throws.
   */
  afterStart?(agentId: string): void;
  /** The budget pass retired an owner Start without marking the agent running. */
  settledWithoutMark?(agentId: string): void;
  /**
   * A fresh runtime observation for a cut-off stop. A sleeper keeps its
   * hold until confirmed stopped or absent. A running record keeps its
   * hold until confirmed running or reconciled to STOPPED.
   */
  runtimePhase?(agent: Agent): Promise<RuntimeStatus['phase']>;
  log?(event: string, detail: Record<string, unknown>): void;
  /** Server log for a recovered pause after it commits. */
  info?(detail: Record<string, unknown>, event: string): void;
  /** The service log, for what would flood the agent's timeline. */
  warn?(event: string, detail: Record<string, unknown>): void;
  tz?: string;
}

const switchable = (a: Agent) => !a.ops && !a.migratedTo && a.state !== 'ARCHIVED' && a.state !== 'DELETING' && a.state !== 'DELETED';
const pausable = (a: Agent) => switchable(a) && !!a.runtimeRef;

/**
 * A pause budget that covers it is reached this month and a pass will pause
 * it, as runBudgets judges it, though the pause may not be made yet: it waits
 * for a quiet moment first, up to PAUSE_WAIT_MS. Its own, or the machine's,
 * which pauses every agent but the Hatchabot agent. What Practice refuses on
 * meanwhile (HB-0933); before, only its own was looked at, so Practice still
 * spent in the wait before the machine's pause was made (HB-1248). Not once
 * its owner started it by hand after this month's pause: it runs on until the
 * 1st. The budget's scope (the agent's id, or MACHINE), or undefined.
 */
export function pauseDue(store: Pick<Store, 'getBudget' | 'getBudgetPause' | 'costBetween'>, agent: Agent, month: string): string | undefined {
  if (!pausable(agent)) return undefined;
  const prior = store.getBudgetPause(agent.id, month);
  if (prior?.resumedBy === 'owner' && prior.kind === 'pause') return undefined;
  const own = store.getBudget(agent.id);
  if (own?.atLimit === 'pause' && (monthSpend(store, month, [agent.id]).get(agent.id) ?? 0) >= own.usd) return agent.id;
  const machine = store.getBudget(MACHINE);
  if (machine?.atLimit === 'pause' && [...monthSpend(store, month).values()].reduce((s, x) => s + x, 0) >= machine.usd) return MACHINE;
  return undefined;
}

/**
 * A cheaper-model budget that covers it is reached this month (its own, or
 * the machine's), so a pass keeps it on the cheaper model a budget chose, as
 * runBudgets' first step does: what holds an ended switch's own model back
 * (HB-1496). The budget's scope, or undefined.
 */
export function cheaperDue(store: Pick<Store, 'getBudget' | 'costBetween'>, agent: Agent, month: string): string | undefined {
  const own = store.getBudget(agent.id);
  if (own?.atLimit === 'cheaper' && (monthSpend(store, month, [agent.id]).get(agent.id) ?? 0) >= own.usd) return agent.id;
  const machine = store.getBudget(MACHINE);
  if (switchable(agent) && machine?.atLimit === 'cheaper' && [...monthSpend(store, month).values()].reduce((s, x) => s + x, 0) >= machine.usd) return MACHINE;
  return undefined;
}

/**
 * A budget's resume of the pause `p` may still start its agent (HB-1709): the
 * pause it ends is the one the pass read, still open; no budget stop of it is
 * pending; it is STOPPED; and no pause budget that covers it is reached in
 * `month`, the pass's. Start judges it under the write lock right before it
 * starts the runtime or queues the rebuild that starts it: a resume waits on
 * Start's checks (its image, its limits), and a pause that took the place of
 * this one, or a budget lowered again, meanwhile is in force by then. Before,
 * Start checked only for a pending stop, and the agent ran over its budget.
 * `'rebuilt'`: judged at the end of the rebuild this resume queued, in the
 * transaction that would say RUNNING, the agent REBUILDING then, not STOPPED
 * (HB-1763): a budget lowered during the rebuild's own run keeps it stopped.
 */
export function resumeStillAuthorized(
  store: Pick<Store, 'getBudgetPause' | 'agentHold' | 'getAgent' | 'getBudget' | 'costBetween'>, p: BudgetPauseRow, month: string, at?: 'rebuilt',
): boolean {
  const row = store.getBudgetPause(p.agentId, p.month);
  if (!row || row.resumedAt || row.kind !== 'pause' || row.scope !== p.scope || row.pausedAt !== p.pausedAt ||
      !!row.alreadyStopped !== !!p.alreadyStopped) return false;
  if (store.agentHold(p.agentId, 'budget-pause') !== undefined) return false;
  const a = store.getAgent(p.agentId);
  return a?.state === (at === 'rebuilt' ? 'REBUILDING' : 'STOPPED') && pauseDue(store, a, month) === undefined;
}

/**
 * A budget resume's rebuild that a restart cut off once its container was
 * made, judged by the boot (operationsResume.ts) as its end is in the process
 * (resumeStillAuthorized with `'rebuilt'`, HB-1763 review 1): a budget's pause
 * of it is open (not one recorded over an agent stopped by hand, which its
 * owner's Start may have started since) and a pause budget that covers it is
 * reached now. Then its pause is in force again, and it is stopped, as a pass
 * would stop it. Which rebuilds were a resume is the boot's to tell (the
 * operation's `budgetResume`, HB-1763 review 2). The scope of the budget
 * reached, or undefined.
 */
export function pausedOverRebuild(
  store: Pick<Store, 'openBudgetPauses' | 'getBudget' | 'getBudgetPause' | 'costBetween'>, agent: Agent, now = Date.now(),
): string | undefined {
  if (!store.openBudgetPauses(agent.id).some((p) => p.kind === 'pause' && !p.resumedAt && !p.alreadyStopped)) return undefined;
  return pauseDue(store, agent, monthKey(now, machineTz()));
}

interface PauseIntent {
  month?: string;
  scope?: string;
  at?: string;
  // The model write and this receipt commit together, before asking the host to stop.
  restoration?: { scope: string; pausedAt: string; from: string | null; to?: string; source: string; pin: string | null };
}

/**
 * A pause an earlier process stopped its agent for and ended before it
 * recorded (HB-0835): judged by the agent as it is now. Stopped, the stop
 * was the budget's, and so is the pause, which ends as one (a new month, a
 * budget raised). A sleep marker predates the pause, so STOPPED alone
 * cannot confirm that stop. Keep its hold through boot until the runtime
 * answers. A running record likewise waits for reconcile or a running reply.
 * Recorded, a start an operation still owes the agent (an adopt, a restore)
 * is the pause's, as the live pause makes it (HB-0980). Run by the boot
 * before it runs the starts operations still owe (routes.ts
 * resumeOperations), with no runtime asked: the first budget pass comes a
 * minute and a half later, and the boot had started the agent under its
 * pause by then, for that pass to stop again (HB-0835 review). And first in
 * every budget pass, with its runtimes asked (`BudgetDeps.runtimePhase`).
 */
export function recordCutOffPauses(
  store: BudgetStorage<'addBudgetPause' | 'closeBudgetPause', 'agentHolds' | 'agentHold' | 'getAgent' | 'getBudgetPause' | 'recordEvent' | 'transact' | 'setHibernated'> & Parameters<typeof settleStartsOwedOn>[0],
  log?: Pick<BudgetDeps, 'info' | 'warn'>,
  observed?: (agent: Agent, intent: string) => RuntimeStatus['phase'] | undefined,
): void {
  for (const kept of store.agentHolds('budget-pause')) {
    let intent: PauseIntent = {};
    try { intent = JSON.parse(kept.value) as typeof intent; } catch { /* unreadable: let go */ }
    const detail = store.transact(() => {
      if (store.agentHold(kept.agentId, 'budget-pause') !== kept.value) return;
      const a = store.getAgent(kept.agentId);
      const phase = a && observed?.(a, kept.value);
      if (a?.state === 'RUNNING' && (observed || intent.restoration) && phase !== 'running') return;
      if (a?.state === 'STOPPED' && a.hibernatedAt && intent.month && intent.scope) {
        if (phase !== 'stopped' && phase !== 'absent') return;
        store.setHibernated(a.id, null);
      }
      const p = intent.month ? store.getBudgetPause(kept.agentId, intent.month) : undefined;
      const restored = intent.restoration;
      if (a?.state === 'RUNNING' && restored && p?.kind === 'cheaper' && !p.resumedAt &&
          p.scope === restored.scope && p.pausedAt === restored.pausedAt && p.toModel === restored.to &&
          (p.fromModel ?? null) === restored.from && a.aiProfileId === restored.source && (a.model ?? null) === restored.pin) {
        // The stop did not take. End the temporary restoration as the budget's
        // own work so the current cheaper budget can choose again this pass.
        store.budgets.closeBudgetPause(p, kept.at, 'budget-changed');
      }
      let recorded;
      if (a && a.state === 'STOPPED' && intent.month && intent.scope) {
        settleStartsOwedOn(store, a.id, 'budget-pause');
        if (p?.kind === 'pause' && !p.resumedAt) {
          store.clearAgentHold(kept.agentId, 'budget-pause', kept.value);
          return;
        }
        store.budgets.addBudgetPause(a.id, intent.month, intent.scope, intent.at ?? kept.at);
        const event = { agentId: a.id, scope: intent.scope === MACHINE ? MACHINE : 'agent', afterRestart: true };
        try {
          // Roll back partial Activity writes without giving the operation its start back.
          store.transact(() => store.recordEvent(a.id, 'budget.paused', event));
        } catch (err) {
          log?.warn?.('budget.pause_activity_failed', { agentId: a.id, err: String(err) });
        }
        recorded = event;
      }
      store.clearAgentHold(kept.agentId, 'budget-pause', kept.value);
      return recorded;
    }, 'immediate');
    if (detail) log?.info?.(detail, 'budget.paused');
  }
}

/**
 * Its owner started it by hand over a budget stop a restart cut off before
 * the pause was recorded (only its hold is kept, HB-0835; the boot leaves a
 * hold whose record still said RUNNING for a pass): the pause is recorded as
 * the budget's and ended by its owner, with the hold let go, in one write, so
 * it runs on until the 1st as after any pause. Before, nothing marked the
 * Start, and the next pass stopped it again (HB-1406). So too over a stop a
 * pause budget made of an agent on a cheaper model another budget chose: the
 * month's row is that switch until the stop is recorded, and the pause takes
 * its place, as the recorded stop would have. Before, the open switch kept the
 * takeover off the record, and the next pass stopped it again (HB-1709). The
 * month it was for when one was recorded; undefined when there was none.
 */
export function startedOverCutOffPause(
  store: BudgetStorage<'addBudgetPause', 'agentHold' | 'clearAgentHold' | 'getBudgetPause' | 'resumeBudgetPause' | 'transact'>,
  agentId: string, at: string,
): string | undefined {
  return store.transact(() => {
    const kept = store.agentHold(agentId, 'budget-pause');
    if (kept === undefined) return undefined;
    let intent: PauseIntent = {};
    try { intent = JSON.parse(kept) as typeof intent; } catch { /* unreadable: let go */ }
    let month: string | undefined;
    const p = intent.month ? store.getBudgetPause(agentId, intent.month) : undefined;
    if (intent.month && intent.scope && (!p || p.resumedAt || p.kind === 'cheaper')) {
      store.budgets.addBudgetPause(agentId, intent.month, intent.scope, intent.at ?? at);
      store.resumeBudgetPause(agentId, intent.month, at, 'owner');
      month = intent.month;
    }
    store.clearAgentHold(agentId, 'budget-pause', kept);
    return month;
  }, 'immediate');
}

/**
 * Its owner's Start of it, accepted (lifecycle/power.ts), in the transaction
 * that records the Start or queues its rebuild: the starts a restart left
 * owed on it are settled, a budget stop a restart cut off is recorded as
 * ended by its owner (startedOverCutOffPause), and so is every pause of
 * `at`'s month or before, so it runs on until the 1st. True when one of that
 * month's ended. `at`: when its owner asked, which a Start a restart cut off
 * keeps in its hold (settleOwnerStarts).
 */
export function recordOwnerStart(
  store: BudgetStorage<'addBudgetPause', 'agentHold' | 'clearAgentHold' | 'getBudgetPause' | 'resumeBudgetPause' | 'transact' | 'openBudgetPauses'> & Parameters<typeof settleStartsOwedOn>[0],
  agentId: string, at: string, tz = machineTz(),
): boolean {
  const month = monthKey(Date.parse(at), tz);
  settleStartsOwedOn(store, agentId, 'owner-start');
  let endedThisMonth = startedOverCutOffPause(store, agentId, at) === month;
  for (const pause of store.openBudgetPauses(agentId)) {
    if (pause.kind !== 'pause' || pause.month > month) continue;
    store.resumeBudgetPause(agentId, pause.month, at, 'owner');
    if (pause.month === month) endedThisMonth = true;
  }
  return endedThisMonth;
}

/** The `owner-start` hold's value (lifecycle/power.ts): when its owner asked, and the runtime and host the Start asked. */
export interface OwnerStartIntent { at: string; ref: string; host: string }
/**
 * Its owner's Starts a restart cut off after the runtime was asked to start
 * and before the Start was recorded (the `owner-start` hold, HB-1709),
 * settled against the runtime as it is now, by the boot after its first
 * reconcile (monthlyBudgets.ts, before the starts operations still owe;
 * HB-1717: the first pass came a minute and a half later, and until then the
 * agent ran with its pause open) and first in every pass: up, the Start
 * took, and is recorded as one is (recordOwnerStart, with the store's record
 * of it running); stopped or gone, it did not, and only the hold goes; not
 * seen, or still starting, it is kept for the next pass, and no budget stops
 * the agent meanwhile (claimPause). Before, nothing marked that Start, and the
 * pass stopped the agent its owner had started. An agent busy (a Start of it
 * under way) is left to its holder. One whose agent no longer has the runtime
 * or host the Start asked, or was rebuilt or moved since, is let go
 * unjudged: what runs now is not that Start's, and a rebuild of a paused
 * agent does not end its pause. Answers the agents whose record it marked
 * RUNNING (from STOPPED): the boot owes them what follows a start (HB-1717
 * review 1 #2).
 */
export async function settleOwnerStarts(deps: Pick<BudgetDeps, 'store' | 'isBusy' | 'runtimePhase' | 'log' | 'settledWithoutMark'>, tz: string): Promise<string[]> {
  const { store } = deps;
  const marked: string[] = [];
  if (!deps.runtimePhase) return marked;
  for (const kept of store.agentHolds('owner-start')) {
    if (deps.isBusy(kept.agentId)) continue;
    let intent: Partial<OwnerStartIntent> = {};
    try { intent = JSON.parse(kept.value) as Partial<OwnerStartIntent>; } catch { /* unreadable: asked nothing known */ }
    // The runtime and host the Start asked, as they are on the agent now, with
    // nothing remade since (REMAKES_RUNTIME: one begun since the Start was
    // asked means what runs now is not that Start's). This relies on every
    // remake having an operation row requested after the hold was kept: one
    // under a row requested before (a rebuild queued before the Start and
    // resumed after a restart, which the queue skips for a budget-stopped
    // agent) would go unseen. There is none today.
    const asked = (x: Agent | undefined): x is Agent => !!x?.runtimeRef && x.runtimeRef === intent.ref && x.hostId === intent.host &&
      !!intent.at && !store.listOperations([x.id]).some((op) => REMAKES_RUNTIME[op.kind as OpKind] === true && op.requestedAt >= intent.at!);
    const a = store.getAgent(kept.agentId);
    const phase = !asked(a) ? 'absent' : await deps.runtimePhase(a).catch(() => 'unknown' as const);
    if (phase === 'unknown' || phase === 'starting') continue;
    const at = intent.at ?? kept.at;
    const settled = store.transact(() => {
      if (store.agentHold(kept.agentId, 'owner-start') !== kept.value || deps.isBusy(kept.agentId)) return;
      const now = store.getAgent(kept.agentId);
      const same = asked(now);
      let ended = false, running = false;
      if (same && phase === 'running' && (now.state === 'STOPPED' || now.state === 'RUNNING')) {
        store.setHibernated(now.id, null);
        if (now.state === 'STOPPED') { store.setAgentState(now.id, 'RUNNING'); running = true; }
        ended = recordOwnerStart(store, now.id, at, tz);
      }
      store.clearAgentHold(kept.agentId, 'owner-start', kept.value);
      return { ended, running };
    }, 'immediate');
    if (!settled) continue;
    if (settled.running) marked.push(kept.agentId);
    else deps.settledWithoutMark?.(kept.agentId);
    if (settled.ended) deps.log?.('budget.started_by_hand', { agentId: kept.agentId, afterRestart: true });
  }
  return marked;
}

/**
 * One pass, after a usage pass (or at once after a budget changes): record
 * cost days, undo what a new month or a raised budget frees, mark and tell
 * 80% and 100%, and pause, or move to a cheaper model, what the budget says to.
 */
export async function runBudgets(deps: BudgetDeps, now = Date.now(), opts: { record?: boolean } = {}): Promise<{ paused: string[]; resumed: string[]; downgraded: string[]; told: number }> {
  const { store } = deps;
  const tz = deps.tz ?? machineTz();
  const nowIso = new Date(now).toISOString();
  const month = monthKey(now, tz);
  if (opts.record !== false) recordCostDays(store, tz, now);
  const agents = store.listAllActiveAgents().filter((a) => a.state !== 'DELETED' && a.state !== 'DELETING');
  const byId = new Map(agents.map((a) => [a.id, a]));
  const spend = monthSpend(store, month);
  const budgets = store.listBudgets();
  const machineSpent = [...spend.values()].reduce((s, x) => s + x, 0);
  /** The agent with most of the machine's month, which its 100% message names (HB-2025): read once a pass, when a message needs it. */
  let mostlyRead: { m?: MachineMostly } | undefined;
  const mostly = (reader: string) => (mostlyRead ??= { m: machineMostly(store, spend, reader) }).m;
  /**
   * This budget still says `kind` and is still reached. The budget as it is NOW:
   * a start or a stop earlier in this pass can take minutes, and a budget raised,
   * removed or set to warn meanwhile must not be enforced as it was (HB-0574).
   */
  const over = (scope: string, kind: AtLimit): boolean => {
    const b = store.getBudget(scope);
    if (!b || b.atLimit !== kind) return false;
    return (scope === MACHINE ? machineSpent : spend.get(scope) ?? 0) >= b.usd;
  };
  const paused: string[] = [], resumed: string[] = [], downgraded: string[] = [];
  /**
   * Its own model was put back for a pause that is not happening: the cheaper
   * model a budget chose goes back, as that budget's switch, the record as it
   * was. One the runtime does not take closes the switch as the budget's doing,
   * so the next pass does not read its own model as the owner's choice (seventh
   * and eighth reviews).
   */
  const putCheaperBackOrClose = async (a: Agent, cheap: BudgetPauseRow): Promise<void> => {
    if (deps.reapplyCheaper && await deps.reapplyCheaper(a, cheap.toModel ?? null, { scope: cheap.scope, month: cheap.month })) return;
    if (!store.budgets.closeBudgetPause(cheap, nowIso, 'budget-changed')) return;
    deps.log?.('budget.model_restored', { agentId: a.id, why: 'budget-changed', model: cheap.fromModel ?? null });
  };

  // 0. Its owner's Start a restart cut off (HB-1709), settled first: it may
  // end a budget stop that was cut off as well (recordOwnerStart). One it
  // marks running has what follows a start, as its Start would have (HB-1756).
  for (const id of await settleOwnerStarts(deps, tz)) deps.afterStart?.(id);
  // A pause an earlier process stopped its agent for and ended before it
  // recorded (HB-0835): the boot records them first (recordCutOffPauses); a
  // pass records any still there. One whose record says RUNNING is let go
  // only if its runtime is up (HB-0835 review).
  let observed: Parameters<typeof recordCutOffPauses>[2];
  if (deps.runtimePhase) {
    const seen = new Map<string, { agent: Agent; intent: string; phase: RuntimeStatus['phase'] }>();
    for (const kept of store.agentHolds('budget-pause')) {
      const a = store.getAgent(kept.agentId);
      if (a && (a.state === 'RUNNING' || a.hibernatedAt)) {
        const phase = await deps.runtimePhase(a).catch(() => 'unknown' as const);
        seen.set(a.id, { agent: a, intent: kept.value, phase });
      }
    }
    observed = (agent, intent) => {
      const s = seen.get(agent.id);
      if (s?.intent === intent && s.agent.runtimeRef === agent.runtimeRef && s.agent.hostId === agent.hostId &&
          s.agent.state === agent.state && s.agent.hibernatedAt === agent.hibernatedAt) return s.phase;
    };
  }
  recordCutOffPauses(store, deps, observed);

  // 1. What ends: a new month, a budget raised, removed or changed, the agent gone, or the owner taking over.
  for (const listed of store.listBudgetPauses({ open: true })) {
    // Each as it is NOW: an earlier agent's start in this pass can take minutes, and a
    // Stop or a Start pressed meanwhile changes what this one is owed.
    const p = store.getBudgetPause(listed.agentId, listed.month);
    if (!p || p.resumedAt) continue;
    const a = store.getAgent(p.agentId);
    // Teardown owns the runtime and model now. Keep the restoration record
    // until deletion settles: a failed delete may still need its own model.
    if (a?.state === 'DELETING') continue;
    if (!a || a.state === 'ARCHIVED' || a.state === 'DELETED') {
      // Archived on a cheaper model a budget chose: its own goes back on the record now, or a
      // restore from the archive would bring the cheaper one back for good.
      if (a && a.state === 'ARCHIVED' && p.kind === 'cheaper' && deps.restoreModel && (!p.toModel || (a.model ?? null) === p.toModel)) {
        if (!(await deps.restoreModel(a, p.fromModel ?? null).catch(() => false))) continue;
        deps.log?.('budget.model_restored', { agentId: a.id, why: 'archived', model: p.fromModel ?? null });
      }
      store.budgets.closeBudgetPause(p, nowIso, 'gone');
      continue;
    }
    if (p.kind === 'cheaper') {
      // Recovery still needs the switch to settle a stop the host has not confirmed.
      if (store.agentHold(a.id, 'budget-pause') !== undefined) continue;
      // Its model changed by hand since: the owner's choice stands, and the budget leaves it alone until the 1st.
      if (p.toModel && (a.model ?? null) !== p.toModel) { store.budgets.closeBudgetPause(p, nowIso, 'owner'); continue; }
      const why = p.month !== month ? 'new-month' : !over(p.scope, 'cheaper') ? 'budget-raised' : undefined;
      if (!why || !deps.restoreModel) continue;
      // Another cheaper budget that covers it still reached (its own, or the machine's): it
      // stays on the cheaper model, as a pause stays (A09), or it ran on its own until the
      // next pass moved it again (final audit, 2026-10-22).
      if (over(a.id, 'cheaper') || (switchable(a) && over(MACHINE, 'cheaper'))) continue;
      if (await deps.restoreModel(a, p.fromModel ?? null).catch(() => false)) {
        if (!store.budgets.closeBudgetPause(p, nowIso, why)) continue;
        resumed.push(a.id);
        deps.log?.('budget.model_restored', { agentId: a.id, why, model: p.fromModel ?? null });
      }
      continue;
    }
    // Started some other way than Start (a rebuild, its own resume below when it
    // owed one): still over → paused again below; not over → done, once it is up.
    // A rebuild still going, or one that failed, has not started it (HB-0419).
    if (a.state !== 'STOPPED') {
      if (a.state === 'RUNNING' && (p.month !== month || !over(p.scope, 'pause'))) {
        if (!store.budgets.closeBudgetPause(p, nowIso, 'started')) continue;
        deps.log?.('budget.resumed', { agentId: a.id, why: p.month !== month ? 'new-month' : 'budget-raised' });
      }
      continue;
    }
    const why = p.month !== month ? 'new-month' : !over(p.scope, 'pause') ? 'budget-raised' : undefined;
    if (!why) continue;
    // Another pause budget that covers it still reached (its own, or the machine's): it stays
    // paused, or it would run until the next pass paused it again (report A09, 2026-10-22).
    if (over(a.id, 'pause') || (pausable(a) && over(MACHINE, 'pause'))) continue;
    // Stopped by hand when the limit came, or since (a rebuild had it up, and the owner
    // pressed Stop before a pass closed this: BudgetStore.disownBudgetPause, HB-0419): the
    // budget's stop is not what holds it, so it starts nothing. The record closes and the
    // agent stays as its owner left it — before, a machine budget started every
    // hand-stopped agent on the 1st (review R11, 2026-10-23). Asleep is the same: a pause
    // takes the sleeper's mark off, so one with the mark was put to sleep since, and a
    // message wakes it.
    if (p.alreadyStopped || a.hibernatedAt) {
      if (!store.budgets.closeBudgetPause(p, nowIso, why)) continue;
      deps.log?.('budget.pause_closed', { agentId: a.id, why, alreadyStopped: !!p.alreadyStopped });
      continue;
    }
    if (deps.isBusy(a.id)) continue;
    if (await deps.resume(a, (at) => resumeStillAuthorized(store, p, month, at), p).catch(() => false)) {
      if (!store.budgets.closeBudgetPause(p, nowIso, why)) continue;
      resumed.push(a.id);
      deps.log?.('budget.resumed', { agentId: a.id, why });
    }
  }

  // 2. Marks, messages, pauses and cheaper models, per budget.
  let told = 0;
  // An archived agent's budget is neither marked nor told: the view hides it, and it spends nothing (audit, 2026-10-23).
  const scoped = budgets.filter((b) => b.scope === MACHINE || (byId.has(b.scope) && byId.get(b.scope)!.state !== 'ARCHIVED'));
  for (const b of scoped) {
    const spent = b.scope === MACHINE ? machineSpent : spend.get(b.scope) ?? 0;
    const level = levelOf(spent, b.usd);
    // Told of a limit the corrected figure is below again (HB-2170), it would be stopped later without a word.
    store.budgets.dropBudgetMarks(b.scope, month, spent / CORRECTED_UNDER, b.usd);
    if (!level) continue;
    const agent = b.scope === MACHINE ? agents.find((a) => a.ownerId === b.ownerId && a.ops) : byId.get(b.scope);
    const pool = b.scope === MACHINE ? agents : agent ? [agent] : [];
    // Act first, so the message says what happened.
    const acted: Array<{ a: Agent; to?: string; stopped?: boolean }> = [];
    // Taken over by hand after a pause or a switch this month: left alone until the 1st, and said so.
    const left: Agent[] = [];
    let deferred = 0;
    // The 100% mark is set when it is first reached, told or not: a pause waits from then.
    const fresh100 = level === 100 && store.budgets.addBudgetMark(b.scope, month, 100, b.usd, nowIso);
    const reachedAt = level === 100 ? Date.parse(store.budgets.budgetMark(b.scope, month, 100, b.usd)?.at ?? '') || now : now;
    const waitedOut = now - reachedAt >= PAUSE_WAIT_MS;
    // Each agent as it is NOW: an earlier budget in this pass may have moved it
    // to a cheaper model. Judged on the list read before, a pause did not see
    // that model, did not put its own back, and its record replaced the one
    // that remembered it — the agent came back on the cheaper model for good
    // (audit #010). Read inside each iteration, after any earlier agent's
    // awaited action: mapping the whole pool first still used old models and
    // states for the rest (HB-0706).
    // The budget this pass read, unchanged since: each pause and each switch is
    // checked against it just before it is made. Raised, removed or set to warn
    // while an earlier agent stopped, the rest were still stopped (HB-0574). A
    // revised budget is left to the pass its change queued: nothing more is done
    // or told for it here.
    const unchanged = (): boolean => {
      const cur = store.getBudget(b.scope);
      return !!cur && cur.usd === b.usd && cur.atLimit === b.atLimit && cur.setAt === b.setAt && cur.ownerId === b.ownerId;
    };
    let revised = false;
    if (level === 100 && b.atLimit === 'pause') {
      for (const listed of pool) {
        if (!unchanged()) { revised = true; break; }
        const a = store.getAgent(listed.id);
        if (!a || !pausable(a)) continue;
        const prior = store.getBudgetPause(a.id, month);
        if (prior?.resumedBy === 'owner' && prior.kind === 'pause') { left.push(a); continue; } // started by hand after a pause: runs on until the 1st
        // Already paused (running again: a rebuild started it). A cheaper model another
        // budget chose does not hold a pause back: pausing is the stronger (#101).
        if (prior && !prior.resumedAt && prior.kind === 'pause' && a.state !== 'RUNNING') continue;
        const asleep = a.state === 'STOPPED' && !!a.hibernatedAt;
        if (a.state !== 'RUNNING' && !asleep) {
          // Stopped by hand (or failed) when the limit came: nothing to pause, but the
          // pause is RECORDED, so Start marks the owner's take-over and the next pass
          // does not pause it again in silence — the message promises exactly that
          // (audit, 2026-10-23). FAILED and PROVISIONING agents are judged when they run.
          // Held by a budget pause from a month that is over, still owed its
          // start, is the budgets' stop, not the owner's: recorded as this
          // budget's, it starts when this one lets it, as the earlier one
          // would have. As "stopped by hand", its tile and message said it
          // stays stopped though the 1st or a raise starts it (HB-1316).
          if (a.state === 'STOPPED' && (!prior || prior.resumedAt)) {
            const held = store.transact(() => {
              const row = store.getBudgetPause(a.id, month);
              if (!unchanged() || store.getAgent(a.id)?.state !== 'STOPPED' || (row && (!row.resumedAt || row.resumedBy === 'owner'))) return;
              const owed = store.openBudgetPauses(a.id).some((x) => x.kind === 'pause' && x.month < month && !x.alreadyStopped);
              store.budgets.addBudgetPause(a.id, month, b.scope, nowIso, undefined, owed ? undefined : { alreadyStopped: true });
              return owed;
            }, 'immediate');
            if (held === undefined) continue;
            paused.push(a.id);
            acted.push(held ? { a } : { a, stopped: true });
            deps.log?.('budget.paused', { agentId: a.id, scope: b.scope === MACHINE ? MACHINE : 'agent', spent: r2(spent), usd: b.usd, alreadyStopped: !held });
          }
          continue;
        }
        const lastOk = Date.parse(store.usageCursor(a.id)?.lastOk ?? '') || 0;
        // Busy, or mid-turn: the next pass. Mid-turn only for so long (PAUSE_WAIT_MS).
        if (deps.isBusy(a.id) || (!asleep && !waitedOut && now - lastOk < QUIET_MS)) { deferred++; continue; }
        // Paused on a cheaper model a budget chose: its own model comes back first,
        // so it starts again on it; a budget still reached then moves it again. A
        // restore that did not take defers the pause to the next pass: the pause
        // row would replace the one that remembers its own model (review R12, 2026-10-23).
        const cheap = prior && !prior.resumedAt && prior.kind === 'cheaper' ? prior : undefined;
        const claimPause = (restoration?: PauseIntent['restoration']) => store.transact(() => {
          const row = store.getBudgetPause(a.id, month);
          if (!unchanged() || (row?.kind === 'pause' && row.resumedBy === 'owner')) return;
          // Its owner's Start not yet settled (a restart cut it off): theirs first (HB-1709).
          if (store.agentHold(a.id, 'owner-start') !== undefined) return;
          if (restoration && (row?.kind !== 'cheaper' || row.resumedAt || row.scope !== restoration.scope ||
              row.pausedAt !== restoration.pausedAt || row.toModel !== restoration.to || (row.fromModel ?? null) !== restoration.from)) return;
          const earlier = store.agentHold(a.id, 'budget-pause');
          if (restoration && earlier !== undefined) return; // let recovery settle the earlier stop first
          const intent = earlier ?? JSON.stringify({ month, scope: b.scope, at: nowIso, restoration });
          if (earlier === undefined) store.setAgentHold(a.id, 'budget-pause', intent);
          return { earlier, intent };
        }, 'immediate');
        let restorationClaim: ReturnType<typeof claimPause>;
        let ownBack = false;
        if (cheap && deps.restoreModel && (a.model ?? null) === (cheap.toModel ?? null)) {
          const restored = await deps.restoreModel(a, cheap.fromModel ?? null, pin => {
            restorationClaim = claimPause({ scope: cheap.scope, pausedAt: cheap.pausedAt, from: cheap.fromModel ?? null,
              to: cheap.toModel, source: a.aiProfileId, pin });
            return !!restorationClaim;
          }).catch(() => false);
          if (!restored) { deferred++; continue; }
          ownBack = true;
          if (!unchanged()) {
            revised = true;
            // Its own model is back, but the pause it was for is off. Left so,
            // with the switch still open, the next pass read its own model as
            // the owner's choice and the budget left it there until the 1st.
            // The switch this budget made closes as its doing, and the next
            // pass judges it afresh. Another budget's (the machine's) is not
            // this one's to close: the cheaper model goes back, the record as
            // it was, for the next pass to sort out (HB-0574 review). Only if
            // that does not take does it close all the same, so it is not
            // read as the owner's choice.
            // Changed, not raised: it may have been lowered, set to warn, or removed.
            if (cheap.scope === b.scope) {
              store.budgets.closeBudgetPause(cheap, nowIso, 'budget-changed');
              deps.log?.('budget.model_restored', { agentId: a.id, why: 'budget-changed', model: cheap.fromModel ?? null });
            } else await putCheaperBackOrClose(a, cheap);
            if (restorationClaim) store.clearAgentHold(a.id, 'budget-pause', restorationClaim.intent);
            break;
          }
        }
        // The pause is kept before the stop, and recorded with the hold let go
        // in one write once it took: a restart between the two left a stopped
        // agent the next pass read as stopped by hand, never started again (HB-0835).
        const claim = restorationClaim ?? claimPause();
        if (!claim || (restorationClaim && store.agentHold(a.id, 'budget-pause') !== claim.intent)) continue;
        // A storage failure after the stop leaves the intent for recovery.
        const took = await deps.pause(a).catch((err: unknown) => { rethrowIfCrash(err); return undefined; });
        if (took === undefined) { deferred++; continue; }
        if (took) {
          const recorded = store.transact(() => {
            if (store.agentHold(a.id, 'budget-pause') !== claim.intent) return false;
            settleStartsOwedOn(store, a.id, 'budget-pause');
            store.budgets.addBudgetPause(a.id, month, b.scope, nowIso);
            store.clearAgentHold(a.id, 'budget-pause', claim.intent);
            return true;
          }, 'immediate');
          if (!recorded) continue;
          paused.push(a.id);
          acted.push({ a });
          deps.log?.('budget.paused', { agentId: a.id, scope: b.scope === MACHINE ? MACHINE : 'agent', spent: r2(spent), usd: b.usd });
        } else {
          deferred++;
          // Its own model was put back for a pause that did not take: left so,
          // the next pass read it as the owner's choice and the switch's budget
          // left it alone until the 1st. The cheaper model goes back and the
          // pause is tried again, or the switch closes (seventh review).
          if (ownBack && cheap) await putCheaperBackOrClose(a, cheap);
          if (claim.earlier === undefined) store.clearAgentHold(a.id, 'budget-pause', claim.intent);
        }
      }
    }
    const refused: Agent[] = [];
    if (level === 100 && b.atLimit === 'cheaper' && deps.downgrade) {
      const tries = refusalsOf(store);
      const told100 = !!store.budgets.budgetMark(b.scope, month, 100, b.usd)?.toldAt;
      for (const listed of pool) {
        if (!unchanged()) { revised = true; break; }
        const a = store.getAgent(listed.id);
        if (!a?.runtimeRef || !switchable(a)) continue;
        const prior = store.getBudgetPause(a.id, month);
        if (prior?.resumedBy === 'owner') left.push(a);
        if (prior?.resumedBy === 'owner' || (prior && !prior.resumedAt)) continue;
        // Its class moved it to another source, which ended this month's
        // switch: judged again on that source once the rebuild its switch
        // needs is done. Tried before, the switch down was refused (its
        // runtime still runs the old source) and not tried again for an hour (HB-1477).
        // Last month's switch, closed by its class this month (before the 1st's pass ended it), counts too (HB-1477 review).
        if (a.appliedProfileId && a.appliedProfileId !== a.aiProfileId) {
          const last = prior ? undefined : store.getBudgetPause(a.id, prevMonth(month));
          if (classEnded(prior?.resumedBy) || (classEnded(last?.resumedBy) && !!last?.resumedAt && monthKey(Date.parse(last.resumedAt), tz) === month)) continue;
        }
        if (deps.isBusy(a.id)) { deferred++; continue; }
        // A switch that failed is not "nothing cheaper": it is tried again on the
        // next pass, and the 100% message waits for it (#185) — for so long
        // (PAUSE_WAIT_MS), then says it did not take; after that, hourly.
        const last = tries.get(a.id);
        if (last && told100 && now - last.at < DOWNGRADE_RETRY_MS) { deferred++; refused.push(a); continue; }
        let r: Awaited<ReturnType<NonNullable<BudgetDeps['downgrade']>>>;
        let held = false;
        const hold = (from: string | null, to: string) => {
          if (!unchanged()) throw new Error('The budget changed while the cheaper model was being checked.');
          store.budgets.addBudgetPause(a.id, month, b.scope, nowIso, { fromModel: from, toModel: to });
          held = true;
        };
        try { r = await deps.downgrade(a, hold, { scope: b.scope, month }); } catch (err) {
          deferred++;
          refused.push(a);
          const day = nowIso.slice(0, 10);
          const detail = { agentId: a.id, error: String((err as Error)?.message ?? err).slice(0, 200) };
          if (last?.day !== day) deps.log?.('budget.downgrade_failed', detail); else deps.warn?.('budget.downgrade_failed', detail);
          tries.set(a.id, { at: now, day: last?.day === day ? last.day : day });
          continue;
        }
        tries.delete(a.id);
        if (!r) {
          // Nothing cheaper on its source: judged there, after its class's move, and said so (HB-1477 review).
          if (prior?.resumedBy === CLASS_SOURCE) store.retagBudgetPause(a.id, month, CLASS_SOURCE, CLASS_SOURCE_CHEAPEST);
          continue; // nothing cheaper on its source
        }
        // Opened by its hold already (a model to restore a change set since kept), or now.
        if (!held) store.budgets.addBudgetPause(a.id, month, b.scope, nowIso, { fromModel: r.from, toModel: r.to });
        downgraded.push(a.id);
        acted.push({ a, to: r.to });
        deps.log?.('budget.downgraded', { agentId: a.id, scope: b.scope === MACHINE ? MACHINE : 'agent', to: r.to, spent: r2(spent), usd: b.usd });
      }
    }
    if (revised || !unchanged()) {
      deps.warn?.('budget.revised_during_pass', { scope: b.scope === MACHINE ? MACHINE : 'agent', agentId: b.scope === MACHINE ? undefined : b.scope, acted: acted.length });
      continue;
    }
    // The 100% message says what happened: while the action still waits on a turn, it waits too.
    // A switch refused past PAUSE_WAIT_MS does not hold it: it says the switch did not take.
    const hold100 = deferred > 0 && !acted.length && !(refused.length && waitedOut);
    for (const lv of level === 100 ? [80, 100] : [80]) {
      if (lv === 100 && hold100) continue;
      const fresh = lv === 100 ? fresh100 : store.budgets.addBudgetMark(b.scope, month, lv, b.usd, nowIso);
      if (store.budgets.budgetMark(b.scope, month, lv, b.usd)?.toldAt) continue;
      // 80% is not told once 100% is reached as well: the 100% message says it all.
      // While the 100% message waits on a pause or a switch, the 80% one goes, so the owner hears now.
      if (lv === 80 && level === 100 && !hold100) { store.budgets.markBudgetTold(b.scope, month, lv, b.usd, nowIso); continue; }
      // A mark is told once it reached the owner: with no manager yet, or a
      // message that failed, it stays due and the next pass tries again (#62).
      if (!agent) continue;
      // A retry says what the budget did on an earlier pass.
      const did = acted.length || lv !== 100 ? acted : store.listBudgetPauses({ open: true, month })
        .filter((p) => p.scope === b.scope && p.kind === b.atLimit)
        .map((p) => ({ a: byId.get(p.agentId) ?? agent, ...(p.toModel ? { to: p.toModel } : {}), ...(p.alreadyStopped ? { stopped: true } : {}) }));
      const text = budgetMessage(b, spent, lv as 80 | 100, month, agent, did, now, tz, refused, b.scope === MACHINE ? mostly(b.ownerId) : undefined, left);
      const ok = await deps.tell(b.ownerId, agent, text).catch(() => false);
      if (ok || fresh) deps.log?.('budget.told', { agentId: agent.id, scope: b.scope === MACHINE ? MACHINE : 'agent', level: lv, told: ok });
      if (!ok) continue;
      store.budgets.markBudgetTold(b.scope, month, lv, b.usd, nowIso);
      told++;
      // It said a switch did not take: remembered, so the one that takes later is told.
      if (lv === 100 && refused.length) store.budgets.addBudgetMark(b.scope, month, LATE_SWITCH, b.usd, nowIso);
    }
    // A switch the 100% message said did not take has taken since: one message that it
    // has, or the owner's last word was that it still runs on its own model (final audit,
    // 2026-10-22). Kept with the budget's marks, so a restart neither repeats nor loses it.
    const late = b.atLimit === 'cheaper' && agent ? store.budgets.budgetMark(b.scope, month, LATE_SWITCH, b.usd) : undefined;
    if (late && !late.toldAt) {
      const since = store.listBudgetPauses({ open: true, month })
        .filter((p) => p.scope === b.scope && p.kind === 'cheaper' && p.toModel && p.pausedAt > late.at)
        .map((p) => ({ a: byId.get(p.agentId) ?? agent!, to: p.toModel! }));
      if (since.length) {
        const ok = await deps.tell(b.ownerId, agent!, lateSwitchMessage(b, month, agent!, since)).catch(() => false);
        deps.log?.('budget.told', { agentId: agent!.id, scope: b.scope === MACHINE ? MACHINE : 'agent', level: 100, late: true, told: ok });
        if (ok) { store.budgets.markBudgetTold(b.scope, month, LATE_SWITCH, b.usd, nowIso); told++; }
      }
    }
  }
  store.budgets.pruneBudgetMarks(prevMonth(prevMonth(month)));

  // 3. "Tell me every $X": each time the month's spend passes the next multiple.
  for (const al of store.listSpendAlerts()) {
    if (al.scope !== MACHINE && !byId.has(al.scope)) continue;
    const spent = al.scope === MACHINE ? machineSpent : spend.get(al.scope) ?? 0;
    const k = stepsPassed(spent, al.stepUsd);
    const currentSetting = () => {
      const setting = store.getSpendAlert(al.scope);
      return setting?.stepUsd === al.stepUsd && setting.ownerId === al.ownerId && setting.setAt === al.setAt;
    };
    const st = store.transact(() => {
      if (!currentSetting()) return;
      const progress = store.budgets.spendAlertState(al.scope, month);
      // A step changed without being primed: count from today's spend.
      if (progress && progress.stepUsd !== al.stepUsd) {
        store.budgets.setSpendAlertState(al.scope, month, al.stepUsd, k, null);
        return;
      }
      // Told of steps the corrected figure is below again: they are told when they are passed (HB-2170).
      if (progress && spent < progress.kTold * al.stepUsd * CORRECTED_UNDER) {
        store.budgets.setSpendAlertState(al.scope, month, al.stepUsd, k, progress.toldAt ?? null);
        return;
      }
      return progress ?? { stepUsd: al.stepUsd, kTold: 0 };
    }, 'immediate');
    if (!st || k <= st.kTold) continue;
    // At most one a scope an hour: several steps passed meanwhile are one message with the latest total.
    if (st.toldAt && now - Date.parse(st.toldAt) < STEP_TELL_EVERY_MS) continue;
    const agent = al.scope === MACHINE ? agents.find((a) => a.ownerId === al.ownerId && a.ops) : byId.get(al.scope);
    if (!agent) continue;
    const ok = await deps.tell(al.ownerId, agent, stepMessage(al, spent, month, agent, now, tz)).catch(() => false);
    // A failed step stays due. Record the first failure separately from delivery
    // so retries (including after a restart) can reach the owner without repeating the log.
    const changed = store.transact(() => {
      if (!currentSetting()) return false;
      const progress = store.budgets.spendAlertState(al.scope, month);
      if (progress && (progress.stepUsd !== al.stepUsd || progress.kTold >= k)) return false;
      if (ok) store.budgets.setSpendAlertState(al.scope, month, al.stepUsd, k, nowIso,
        progress?.kFailed && progress.kFailed > k ? progress.kFailed : undefined);
      else {
        if ((progress?.kFailed ?? 0) >= k) return false;
        store.budgets.setSpendAlertState(al.scope, month, al.stepUsd, progress?.kTold ?? 0, progress?.toldAt ?? null, k);
      }
      return true;
    }, 'immediate');
    if (changed) deps.log?.('budget.step_told', { agentId: agent.id, scope: al.scope === MACHINE ? MACHINE : 'agent', spent: r2(spent), every: al.stepUsd, told: ok });
    if (!ok) continue;
    told++;
  }
  store.budgets.pruneSpendAlertState(prevMonth(prevMonth(month)));
  return { paused, resumed, downgraded, told };
}

// ---- "Tell me every $X" -----------------------------------------------------------

/** At most one step message per agent (or for the machine) an hour. */
export const STEP_TELL_EVERY_MS = 3_600_000;
/** Whole multiples of `step` that `spent` has passed (a cent's rounding forgiven). */
export const stepsPassed = (spent: number, step: number) => (step > 0 ? Math.floor(spent / step + 1e-9) : 0);

export interface StepView {
  every: number;
  month: string;
  spent: number;
  /** Multiples passed this month. */
  passed: number;
  /** The next multiple. */
  next: number;
}
export function stepView(a: SpendAlertRow, spent: number, now: number, tz: string): StepView {
  const passed = stepsPassed(spent, a.stepUsd);
  return { every: a.stepUsd, month: monthKey(now, tz), spent: r2(spent), passed, next: r2((passed + 1) * a.stepUsd) };
}
/** The Alerts line once a multiple has been passed this month ("" before). */
export function stepLine(v: StepView): string {
  return v.passed ? `Spent ${money(v.spent)} in ${monthName(v.month)} — you hear every ${whole(v.every)} (next at ${whole(v.next)})` : '';
}
/** A step set (or changed) now counts from where the month's spend is: what was passed before is not told. */
export function primeSpendAlert(store: BudgetStorage<'setSpendAlertState'>, scope: string, step: number, spent: number, now: number, tz: string): void {
  store.budgets.setSpendAlertState(scope, monthKey(now, tz), step, stepsPassed(spent, step), null);
}
export function stepMessage(a: SpendAlertRow, spent: number, month: string, agent: Agent, now: number, tz: string): string {
  const elapsed = monthElapsed(now, tz);
  const pace = elapsed >= 2 / 31 ? spent / elapsed : undefined;
  const whose = a.scope === MACHINE ? 'This Hatchabot (every agent)' : `"${agent.name}"`;
  return `💵 Hatchabot: ${whose} has spent ${money(spent)} in ${monthName(month)} — you hear every ${whole(a.stepUsd)}.${pace && pace > spent * 1.05 ? ` On pace for ${money(pace)}.` : ''}`
    + `\nAsk me what it went on, or to make ${a.scope === MACHINE ? 'the agents' : 'it'} cheaper.`;
}
/** HATCHABOT_NEW_AGENT_ALERT_EVERY (parseStep, src/domain/budgetRules.ts). */
export const newAgentStep = envSettings.newAgentAlertEvery.read;

/**
 * The chat message for a budget mark; `acted`: what the budget paused or moved this pass
 * (`stopped`: recorded on an agent that was already stopped by hand, which the budget
 * neither stopped nor will start); `left`: those it leaves alone, taken over by hand since.
 */
export function budgetMessage(b: BudgetRow, spent: number, level: 80 | 100, month: string, agent: Agent, acted: Array<{ a: Agent; to?: string; stopped?: boolean }>, now: number, tz: string, refused: Agent[] = [], mostly?: MachineMostly, left: Agent[] = []): string {
  // The machine's at 100%: the agent with most of its month, named with the way out (HB-2025).
  if (level === 100 && b.scope === MACHINE && mostly) return `${budgetMessage(b, spent, level, month, agent, acted, now, tz, refused, undefined, left)}\n${mostlyWords(mostly, b.atLimit, month, spent)}`;
  const whole_ = b.scope === MACHINE;
  const whose = whole_ ? 'This Hatchabot' : `"${agent.name}"`;
  const of = `${whole(b.usd)} budget for ${monthName(month)}`;
  const elapsed = monthElapsed(now, tz);
  const pace = elapsed >= 2 / 31 ? spent / elapsed : undefined;
  const next = `${monthName(nextMonth(month))} 1`;
  if (level === 80) {
    // Past 100% already, its pause waiting for a quiet moment, or its switch for the runtime (at most PAUSE_WAIT_MS).
    const when = spent >= b.usd ? 'Shortly' : 'At 100%';
    const then = b.atLimit === 'pause' ? ` ${when} ${whole_ ? 'its agents pause' : 'it pauses'} until ${next}.`
      : b.atLimit === 'cheaper' ? ` ${when} ${whole_ ? 'its agents move' : 'it moves'} to the cheapest model ${whole_ ? 'their sources offer' : 'its source offers'} until ${next}.` : '';
    return `💵 Hatchabot: ${whose} has used ${Math.round((spent / b.usd) * 100)}% of its ${of} (${money(spent)})${pace ? `, on pace for ${money(pace)}` : ''}.${then}\nAsk me to raise the budget or to make ${whole_ ? 'the agents' : 'it'} cheaper.`;
  }
  const n = acted.length;
  // Said to be paused, or on the cheapest model already, it ran on with nobody told (HB-2170).
  if (b.atLimit !== 'warn' && !n && !refused.length && left.length) {
    const many = whole_ && left.length > 1, it = many ? 'them' : 'it';
    return `💵 Hatchabot: ${whose} has used its ${of} (${money(spent)}): ${!whole_ ? 'it is' : many ? `${left.length} agents are` : `"${left[0]!.name}" is`} left as ${many ? 'they are' : 'it is'} until ${next}, taken over by hand after a budget acted this month.\nStop ${it} in the app, or ask me to make ${it} cheaper, to spend less.`;
  }
  if (b.atLimit === 'pause') {
    // Stopped by hand when the limit came: the budget stopped nothing and starts nothing,
    // so neither "paused until the 1st" nor "raise the budget to start it" would be true.
    const k = acted.filter((x) => x.stopped).length, paused = n - k;
    if (!whole_ && k) {
      return `⏸ Hatchabot: ${whose} has used its ${of} (${money(spent)}): it was already stopped, so it stays stopped.\nStart it in the app when you want it (it then runs on until the 1st); raising the budget does not start it, and nor does the 1st.`;
    }
    const stay = k ? `${k} agent${k === 1 ? ' that was' : 's that were'} already stopped stay${k === 1 ? 's' : ''} so` : '';
    const what = whole_
      ? (paused ? `${paused} agent${paused === 1 ? ' is' : 's are'} paused (not me) until ${next}${k ? `; ${stay}` : ''}` : k ? `nothing was running to pause (not me); ${stay}` : `its agents are paused (not me) until ${next}`)
      : `it is paused until ${next}`;
    const then = whole_ && !paused && k
      ? 'Start one in the app when you want it (it then runs on until the 1st).'
      : `Raise the budget to start ${whole_ ? 'them' : 'it'} again now, or start ${whole_ ? 'one' : 'it'} in the app (it then runs on until the 1st).`;
    return `⏸ Hatchabot: ${whose} has used its ${of} (${money(spent)}): ${what}.\n${then}`;
  }
  if (b.atLimit === 'cheaper') {
    const k = refused.length;
    // A switch the runtime refused: said as such, never as "already on the cheapest".
    const notYet = k ? (whole_ ? `${k} agent${k === 1 ? '' : 's'} could not be switched yet (${k === 1 ? 'its runtime refused' : 'their runtimes refused'} it; Hatchabot keeps trying)` : 'the switch to a cheaper model did not take (its runtime refused it), so it still runs on its own model; Hatchabot keeps trying') : '';
    const what = whole_
      ? (n ? `${n} agent${n === 1 ? ' now runs' : 's now run'} on the cheapest model ${n === 1 ? 'its source offers' : 'their sources offer'} (not me)${k ? `; ${notYet}` : ''}` : k ? notYet : 'no agent has a cheaper model it can run')
      : acted[0]?.to ? `it now runs on ${bare(acted[0].to)}` : k ? notYet : `its source offers nothing cheaper it can run, so it keeps working as it is`;
    return `💵 Hatchabot: ${whose} has used its ${of} (${money(spent)}): ${what}${n ? ` until ${next}` : ''}.\n${n ? `Raise the budget to switch ${whole_ ? 'them' : 'it'} back now; change a model yourself and the budget leaves it alone until the 1st.` : 'Ask me to raise the budget, or have it pause at the limit.'}`;
  }
  return `💵 Hatchabot: ${whose} has used its ${of} (${money(spent)})${pace && pace > spent ? `, on pace for ${money(pace)}` : ''}. It keeps working: the budget is set to warn.\nAsk me to raise it, make ${whole_ ? 'the agents' : 'it'} cheaper, or have ${whole_ ? 'them' : 'it'} pause at the limit.`;
}

/** A switch the 100% message said did not take, taken since. */
export function lateSwitchMessage(b: BudgetRow, month: string, agent: Agent, since: Array<{ a: Agent; to: string }>): string {
  const next = `${monthName(nextMonth(month))} 1`;
  const n = since.length;
  const what = b.scope === MACHINE
    ? `${n} agent${n === 1 ? ' that could not be switched now runs' : 's that could not be switched now run'} on the cheapest model ${n === 1 ? 'its source offers' : 'their sources offer'}`
    : `"${agent.name}" now runs on ${bare(since[0]!.to)} after all: the switch its budget asked for has taken`;
  return `💵 Hatchabot: ${what}, until ${next}.\nRaise the budget to switch ${b.scope === MACHINE ? 'them' : 'it'} back now.`;
}

// ---- a paused agent's one reply ----------------------------------------------

/** One reply per chat at most this often while an agent stays paused. */
export const REPLY_EVERY_MS = 12 * 3_600_000;

export interface ReplyDeps {
  store: BudgetStorage<'setBudgetPauseReplies', 'listBudgetPauses' | 'getAgent' | 'listChannelsForAgent'>;
  secretOf(ref: string): Promise<string>;
  fetchImpl?: typeof fetch;
  log?(event: string, detail: Record<string, unknown>): void;
  tz?: string;
}

/** What a paused agent's bot answers someone who writes to it. */
export function pausedReplyText(agentName: string, scope: string, month: string): string {
  const back = `${monthName(nextMonth(month))} 1`;
  return `⏸ ${agentName} is paused: ${scope === MACHINE ? 'this Hatchabot has' : 'it has'} used its budget for ${monthName(month)}. `
    + `It is back on ${back}, or sooner if its owner raises the budget. Messages sent while it is paused may not reach it.`;
}

/** The most updates one getUpdates call returns. */
const TELEGRAM_PAGE = 100;
/**
 * Kept in the pause row's replies, beside the chats answered: that this
 * pause's full queue was said (`at`: when the pause began, so a second pause
 * in the month says it again), once a pause, across restarts too. Never a
 * chat id (those are numbers).
 */
export const QUEUE_FULL_TOLD = 'queue-full';

/**
 * Someone writes to a paused agent on Telegram: its bot answers once (per
 * chat, at most every REPLY_EVERY_MS) so they are not left with silence.
 * Reads the bot's waiting updates WITHOUT an offset — nothing is confirmed,
 * so the agent still gets them when it is back (Telegram keeps them a day) —
 * the same way a sleeping agent notices mail (hibernate.ts). Direct chats
 * only; a group is not interrupted. Returns how many replies went out.
 */
export async function pausedReplySweep(deps: ReplyDeps, now = Date.now()): Promise<number> {
  const { store } = deps;
  const f = deps.fetchImpl ?? fetch;
  let sent = 0;
  for (const p of store.listBudgetPauses({ open: true })) {
    if (p.kind !== 'pause' || p.alreadyStopped) continue; // stopped by hand: "back on the 1st" would not be true
    const a = store.getAgent(p.agentId);
    if (!a || a.state !== 'STOPPED') continue;
    const ch = store.listChannelsForAgent(a.id).find((c) => c.kind === 'telegram');
    if (!ch) continue;
    let token: string;
    try { token = await deps.secretOf(ch.secretRef); } catch { continue; }
    let updates: Array<{ update_id?: number; message?: { date?: number; chat?: { id?: number; type?: string }; from?: { is_bot?: boolean } } }>;
    try {
      const res = await f(`https://api.telegram.org/bot${token}/getUpdates?limit=${TELEGRAM_PAGE}&timeout=0`, { signal: AbortSignal.timeout(8000) });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: typeof updates };
      if (body.ok !== true || !Array.isArray(body.result)) continue;
      updates = body.result;
    } catch { continue; }
    // Telegram shows the first 100 waiting updates, and the only way past them
    // is to confirm them, which would take them from the agent. So with 100
    // waiting, whoever wrote after them gets no reply until the agent is back
    // (HB-0576). Said once a pause, on the agent's activity, not hidden.
    const replies = { ...(p.replies ?? {}) };
    let toldFull = false;
    const pausedAt = Date.parse(p.pausedAt);
    if (updates.length >= TELEGRAM_PAGE && replies[QUEUE_FULL_TOLD]?.at !== pausedAt) {
      replies[QUEUE_FULL_TOLD] = { u: updates.length, at: pausedAt };
      toldFull = true;
      deps.log?.('budget.paused_reply_queue_full', { agentId: a.id, waiting: updates.length });
    }
    const since = pausedAt - 60_000;
    const newest = new Map<string, number>();
    for (const u of updates) {
      const m = u.message, id = Number(u.update_id) || 0;
      if (!m || m.chat?.type !== 'private' || m.from?.is_bot || typeof m.chat.id !== 'number') continue;
      if ((m.date ?? 0) * 1000 < since) continue;
      const chat = String(m.chat.id);
      if (id > (replies[chat]?.u ?? 0) && id > (newest.get(chat) ?? 0)) newest.set(chat, id);
    }
    if (!newest.size) { if (toldFull) store.budgets.setBudgetPauseReplies(p.agentId, p.month, replies); continue; }
    for (const [chat, u] of newest) {
      const last = replies[chat];
      // Answered lately: these messages are seen, and get no second reply.
      if (last && now - last.at < REPLY_EVERY_MS) { replies[chat] = { u, at: last.at }; continue; }
      // Otherwise they count as answered only once the reply went out: a failed
      // send leaves them new, so the next sweep tries again (#184).
      try {
        const res = await f(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: Number(chat), text: pausedReplyText(a.name, p.scope, p.month) }),
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) { replies[chat] = { u, at: now }; sent++; deps.log?.('budget.paused_reply', { agentId: a.id }); }
      } catch { /* the next sweep tries again */ }
    }
    store.budgets.setBudgetPauseReplies(p.agentId, p.month, replies);
  }
  return sent;
}

// ---- the default for new agents --------------------------------------------------

/** HATCHABOT_NEW_AGENT_BUDGET (parseNewAgentBudget, src/domain/budgetRules.ts). */
export const newAgentBudget = envSettings.newAgentBudget.read;
