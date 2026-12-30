import { msToEvery } from '../../domain/newTask.js';
import { createHash } from 'node:crypto';
import { supportsConversationDelivery } from '../../openclaw/compatibility.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import type { CronMarkStore } from '../../store/cronMarkStore.js';

/**
 * An agent's scheduled tasks ("crons") live in its own OpenClaw gateway store on
 * the durable volume — they survive rebuilds like MEMORY.md, and each managed
 * agent has its own container, so its cron store is naturally scoped to it.
 *
 * We drive them entirely through the in-container `openclaw cron` CLI via
 * `provider.exec` — never the SQLite store directly — exactly as sessions and
 * pairing do. The gateway owns write semantics and scheduler reload; the raw
 * `cron_jobs` columns are denormalized and volatile, the CLI is the stable
 * contract.
 */
export interface Cron {
  id: string;
  name?: string;
  /** Declared by OpenClaw itself (its weekly skill review, memory dreaming, the
   *  heartbeat): shown, never editable or deletable — the gateway refuses
   *  ("system-owned monitor jobs cannot be removed by cron clients", 2026.9). */
  system?: boolean;
  description?: string;
  enabled: boolean;
  /** 'cron' | 'every' | 'at'. */
  scheduleKind?: string;
  /** For kind 'cron': the 5/6-field expression. */
  scheduleExpr?: string;
  scheduleTz?: string;
  /** For kind 'every': interval in ms. */
  everyMs?: number;
  /** For kind 'at': the one-shot time in ms. */
  atMs?: number;
  /** 'agentTurn' (a prompt fired at the agent) | 'systemEvent' (a main-session
   *  reminder) | 'command' (a gateway shell). */
  payloadKind?: string;
  /** The prompt (agentTurn), reminder text (systemEvent) or command (command), for a preview. */
  message?: string;
  /** What the scheduler knows about its runs — without these nothing could
   *  tell a task that fires from one that silently never does. */
  nextRunAtMs?: number;
  lastRunAtMs?: number;
  /** 'ok' | 'error' | 'skipped' … as the gateway reports it. */
  lastStatus?: string;
  lastDurationMs?: number;
  consecutiveErrors?: number;
  lastDelivered?: boolean;
  /** Whether a run's result goes to the agent's chat (the gateway's delivery.mode, "none" = quiet). Undefined when the job says nothing. */
  announce?: boolean;
  /** Announcing with no explicit recipient ("last", or no `to`): OpenClaw
   *  2026.9 refuses to deliver those, so the result reaches nobody. */
  implicitDelivery?: boolean;
  /** Where it runs: 'isolated' | 'main' | 'current' | 'session:<key>'. */
  sessionTarget?: string;
  /** The conversation a 'current' task is bound to (its result is written there). */
  sessionKey?: string;
  /** Who an announcing task names as its recipient (the gateway's delivery.channel / delivery.to). */
  deliveryChannel?: string;
  deliveryTo?: string;
  /** The bot it announces from (the gateway's delivery.accountId). */
  deliveryAccountId?: string;
}

/** Identity of a legacy copy before a sweep changes its delivery. Excludes run state and gateway ids. */
export function legacyTaskFingerprint(job: Omit<Cron, 'id' | 'enabled'>): string {
  const fields = [job.name, job.description, job.scheduleKind, job.scheduleExpr, job.scheduleTz, job.everyMs, job.atMs,
    job.payloadKind || 'agentTurn', job.message, job.announce, job.deliveryChannel, job.deliveryTo?.replace(/^telegram:/i, ''),
    job.deliveryAccountId, job.sessionTarget, job.sessionKey];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

/** One past run of a task: what the agent produced, and whether it arrived. */
export interface CronRun {
  runAtMs: number;
  status: string;
  summary?: string;
  error?: string;
  durationMs?: number;
  delivered?: boolean;
  model?: string;
}

function normalizeCron(j: Record<string, any>): Cron {
  const s = (j.schedule ?? {}) as Record<string, any>;
  const p = (j.payload ?? {}) as Record<string, any>;
  return {
    id: String(j.id),
    name: typeof j.displayName === 'string' ? j.displayName : typeof j.name === 'string' ? j.name : undefined,
    system: typeof j.declarationKey === 'string' && j.declarationKey.length > 0,
    description: typeof j.description === 'string' ? j.description : undefined,
    enabled: !!j.enabled,
    scheduleKind: s.kind,
    scheduleExpr: s.expr,
    scheduleTz: s.tz,
    // The gateway's JSON is camelCase ({kind:'every', everyMs, anchorMs} /
    // {kind:'at', at}); the snake_case reads never matched, so interval jobs
    // showed no interval and couldn't be edited (2026-09-11).
    everyMs: typeof s.everyMs === 'number' ? s.everyMs : typeof s.every_ms === 'number' ? s.every_ms : undefined,
    atMs: atMsOf(s),
    payloadKind: p.kind,
    // Read so an edit can keep it: the app's edit re-creates the task, and a
    // quiet one came back announcing (night review, 2026-09-27).
    announce: typeof j.delivery?.mode === 'string' ? j.delivery.mode !== 'none' : undefined,
    implicitDelivery: typeof j.delivery?.mode === 'string' && j.delivery.mode !== 'none'
      && (!j.delivery.channel || j.delivery.channel === 'last' || !j.delivery.to),
    sessionTarget: typeof j.sessionTarget === 'string' ? j.sessionTarget : undefined,
    sessionKey: typeof j.sessionKey === 'string' && j.sessionKey ? j.sessionKey : undefined,
    deliveryChannel: typeof j.delivery?.channel === 'string' && j.delivery.channel ? j.delivery.channel : undefined,
    deliveryTo: typeof j.delivery?.to === 'string' && j.delivery.to ? j.delivery.to : undefined,
    deliveryAccountId: typeof j.delivery?.accountId === 'string' && j.delivery.accountId.trim() ? j.delivery.accountId.trim() : undefined,
    // A system event keeps its words in `text`: unread, a main-session
    // reminder showed no text and its edit lost it (HB-0286).
    message:
      typeof p.message === 'string' ? p.message
      : typeof p.text === 'string' ? p.text
      : typeof p.command === 'string' ? p.command
      : typeof p.shell === 'string' ? p.shell
      : undefined,
    ...cronState(j),
  };
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/**
 * A one-shot task's time. The gateway's `at` may be epoch ms or an ISO string
 * (a task brought in from another OpenClaw keeps the string it had,
 * cronImport.ts); reading numbers only lost the time of the string kind, and
 * the task showed as "at" with no time.
 */
function atMsOf(s: Record<string, any>): number | undefined {
  for (const v of [s.at, s.atMs, s.at_ms]) {
    if (num(v) !== undefined) return v;
    if (typeof v === 'string' && v.trim()) {
      const t = /^\d+$/.test(v.trim()) ? Number(v.trim()) : Date.parse(v);
      if (Number.isFinite(t)) return t;
    }
  }
  return undefined;
}

/** The scheduler's run state, read from `state` with the top-level mirrors as fallback. */
function cronState(j: Record<string, any>): Partial<Cron> {
  const st = (j.state ?? {}) as Record<string, any>;
  const status = st.lastRunStatus ?? st.lastStatus ?? j.lastRunStatus;
  const delivered = st.lastDelivered ?? j.lastDelivered;
  return {
    nextRunAtMs: num(st.nextRunAtMs) ?? num(j.nextRunAtMs),
    lastRunAtMs: num(st.lastRunAtMs) ?? num(j.lastRunAtMs),
    lastStatus: typeof status === 'string' ? status : undefined,
    lastDurationMs: num(st.lastDurationMs),
    consecutiveErrors: num(st.consecutiveErrors),
    lastDelivered: typeof delivered === 'boolean' ? delivered : undefined,
  };
}

/** OpenClaw 2026.9 has no such task, and no run of it either (2026.6 answers an empty list). Runs of a task that is gone are answered by both. */
export class CronTaskUnknownError extends Error {}

/**
 * A task's recent runs, newest first — the only record of what it actually
 * did. Throws when they could not be read: an empty history then read as
 * "it has not run yet" for a task that ran (like listCrons, 2026-09-23).
 */
export async function listCronRuns(
  provider: RuntimeProvider,
  runtimeRef: string,
  jobId: string,
  limit = 10,
): Promise<CronRun[]> {
  const res = await provider.exec(runtimeRef, ['cron', 'runs', '--id', jobId, '--limit', String(Math.min(Math.max(limit, 1), 50))]);
  if (res.code !== 0) {
    const said = `cron runs failed (${res.code}): ${(res.stderr || res.stdout).slice(0, 200)}`;
    throw /automation not found/i.test(`${res.stderr}\n${res.stdout}`) ? new CronTaskUnknownError(said) : new Error(said);
  }
  let entries: unknown;
  try {
    entries = JSON.parse(res.stdout.slice(res.stdout.indexOf('{'))).entries;
  } catch {
    throw new Error('cron runs returned something other than JSON');
  }
  if (!Array.isArray(entries)) throw new Error('cron runs returned no list of runs');
  return entries
    .filter((e: any) => e && (e.action === undefined || e.action === 'finished'))
    .map((e: any): CronRun => ({
      runAtMs: num(e.runAtMs) ?? num(e.ts) ?? 0,
      status: String(e.status ?? 'unknown'),
      summary: typeof e.summary === 'string' ? e.summary.slice(0, 4000) : undefined,
      error: typeof e.error === 'string' ? e.error.slice(0, 1000) : undefined,
      durationMs: num(e.durationMs),
      delivered: typeof e.delivered === 'boolean' ? e.delivered : undefined,
      model: typeof e.model === 'string' ? e.model : undefined,
    }))
    .sort((a: CronRun, b: CronRun) => b.runAtMs - a.runAtMs);
}

/**
 * List the agent's scheduled tasks, including disabled ones. Throws when the
 * list could not be read: it used to return [] then, so a gateway that
 * hiccuped for a moment made the app and CLI say "no scheduled tasks" to
 * someone whose tasks were fine (seen in the clean-VM regression, 2026-09-23).
 * Callers that want "nothing" on failure say so with .catch(() => []).
 */
export async function listCrons(
  provider: RuntimeProvider,
  runtimeRef: string,
  slug: string,
): Promise<Cron[]> {
  const res = await provider.exec(runtimeRef, ['cron', 'list', '--agent', slug, '--all', '--json']);
  if (res.code !== 0) throw new Error(`cron list failed (${res.code}): ${(res.stderr || res.stdout).slice(0, 200)}`);
  let jobs: unknown;
  try {
    jobs = JSON.parse(res.stdout).jobs;
  } catch {
    throw new Error('cron list returned something other than JSON');
  }
  // A list that is not there, or holds something that is not a task, is not
  // "no tasks": the sleep check and the delivery repair would act on it.
  if (!Array.isArray(jobs)) throw new Error('cron list returned no list of tasks');
  if (jobs.some((j) => !j || typeof j !== 'object' || (typeof j.id !== 'string' && typeof j.id !== 'number') || j.id === '')) {
    throw new Error('cron list returned a task with no id');
  }
  return jobs.map(normalizeCron);
}

/** Minute, hour, day of month, month, day of week: what a plain number may be in each. */
const CRON_RANGES: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
/**
 * Whether a cron expression has a shape a schedule can run on: five fields
 * (minute hour day month weekday), six with seconds first, or seven with a
 * year last, each a list of numbers, ranges and steps with every plain
 * number in its field's range, or one of the nicknames the gateway's parser
 * (croner) takes, any case (@reboot is not one). What a template's task is
 * held to before an agent is made from it (template.ts, HB-1018): one the
 * gateway refused was parked at every start, with nothing to change to make
 * it run. Create has no such check: the gateway answers it at once.
 *
 * Meant to be looser than croner, never stricter, so that a task the gateway
 * runs (a clone's, a derived child's) is not refused here: names (MON, JAN)
 * and L, W, #, + are left to it, and a step is read as croner reads it, any
 * digits worth at least 1 (a step of 05 too). Held to croner 10's answers by
 * review (HB-1018); a shape it takes and this refuses is a bug here.
 */
export function cronShapeOk(expr: string): boolean {
  const t = expr.trim();
  if (/^@(yearly|annually|monthly|weekly|daily|midnight|hourly)$/i.test(t)) return true;
  const fields = t.split(/\s+/);
  if (fields.length < 5 || fields.length > 7) return false;
  const ranges: Array<[number, number]> = fields.length === 5 ? CRON_RANGES : [[0, 59], ...CRON_RANGES, [1970, 9999]];
  return fields.every((field, i) => /^[0-9A-Za-z*?,/#+-]+$/.test(field) && field.split(',').every((part) => {
    const [span = '', rawStep, more] = part.split('/');
    // A step may end in L or #n, as croner reads it (*/2L, 1-5/2#3): the digits before them are the step.
    const step = rawStep?.replace(/#.*$|L$/i, '');
    if (more !== undefined || (step !== undefined && !(/^[0-9]+$/.test(step) && Number(step) >= 1))) return false;
    const ends = span.split('-');
    if (ends.length > 2 || ends.some((e) => e === '')) return false;
    const [lo, hi] = ranges[i]!;
    return ends.every((e) => !/^[0-9]+$/.test(e) || (Number(e) >= lo && Number(e) <= hi));
  }));
}

export interface AddCronOptions {
  name: string;
  /** The prompt fired at the agent when the schedule triggers. */
  message: string;
  /** 5/6-field cron expression, e.g. "0 8 * * 1-5". Exactly one of cron/everyMs. */
  cron?: string;
  everyMs?: number;
  /** IANA tz the expression is evaluated in, e.g. "America/New_York". */
  tz?: string;
  /** Deliver the run's final text to the agent's chat (what a scheduled
   *  briefing is FOR — default true). */
  announce?: boolean;
  /** Where to deliver it: the owner's chat, or (an agent in no chat app) its
   *  console conversation. Required to announce: 2026.9 refuses a delivery
   *  that names no channel and recipient, so without one the task is quiet. */
  deliverTo?: CronTarget;
}

/** Where a task's result goes: a chat app and the recipient on it. */
export interface ChatTarget { channel: 'telegram' | 'discord' | 'slack'; to: string }
/**
 * Or a conversation of the agent's own: the result is written into it as the
 * agent's message. For an agent in no chat app that is `agent:<slug>:main`,
 * the conversation its console opens on.
 */
export interface ConversationTarget { session: string }
export type CronTarget = ChatTarget | ConversationTarget;

/** The conversation the owner's console shows (web/index.html opens it with ?session=). */
export const consoleSessionKey = (slug: string): string => `agent:${slug}:main`;

/** What cronTargetFor reads of the store: the agent's chat apps, and the owner's ids on them. */
export type CronTargetStore = Pick<Store, 'memberIdentities' | 'getChannelForAgent' | 'knownChannelUserId' | 'listChannelsForAgent'>;

/**
 * The owner's own chat with the agent, on the first app where both exist:
 * the agent's bot and the owner's id there. Scheduled results went to
 * "whoever chatted last" before 2026.9; 2026.9 refuses that ("Refusing
 * implicit isolated cron delivery … set delivery.channel and delivery.to"),
 * and every app-made task stopped arriving (promise review, 2026-09-29).
 *
 * An agent in no chat app gets its console conversation instead: the owner
 * talks to it only there, and a daily reminder that went nowhere was the
 * complaint (one agent, 2026-09-30). Undefined = an agent in a chat app
 * whose owner's id there is not known yet: nowhere safe to post, so its tasks
 * stay quiet (their runs are read in the app).
 */
export function cronTargetFor(store: CronTargetStore, agent: { id: string; ownerId: string; slug: string }): CronTarget | undefined {
  const ids = store.memberIdentities(agent.id, agent.ownerId);
  if (store.getChannelForAgent(agent.id, 'telegram')) {
    const tg = ids.telegram ?? store.knownChannelUserId(agent.ownerId);
    if (tg && /^\d{1,32}$/.test(tg)) return { channel: 'telegram', to: tg };
  }
  for (const kind of ['discord', 'slack'] as const) {
    const id = ids[kind];
    if (store.getChannelForAgent(agent.id, kind) && id && /^[A-Za-z0-9]{1,40}$/.test(id)) return { channel: kind, to: `user:${id}` };
  }
  if (store.listChannelsForAgent(agent.id).length === 0) return { session: consoleSessionKey(agent.slug) };
  return undefined;
}

const isConversation = (t: CronTarget | undefined): t is ConversationTarget => !!t && 'session' in t;

export { supportsConversationDelivery as conversationDeliverySupported } from '../../openclaw/compatibility.js';

/** A conversation target the agent's OpenClaw cannot serve is no target: the task stays quiet, as before. */
async function usableTarget(provider: RuntimeProvider, runtimeRef: string, target: CronTarget | undefined): Promise<CronTarget | undefined> {
  if (!isConversation(target)) return target;
  const v = await provider.info(runtimeRef).then((i) => i.openclawVersion, () => undefined);
  return supportsConversationDelivery(v) ? target : undefined;
}

/**
 * Make sure the conversation exists before a task is bound to it: a result
 * whose conversation has never been opened is refused ("current cron delivery
 * is missing its source session generation"), and a new agent's first
 * reminder can come before its owner's first message. Looked up first in
 * the agent's session records (the store unread.ts reads), so an existing
 * conversation is not touched at all; `sessions.create` on a key that exists
 * would adopt it anyway — same session id, history untouched (checked on
 * 2026.9.6). Best-effort: without it the task still works once they chat.
 */
export async function ensureConversation(provider: RuntimeProvider, runtimeRef: string, slug: string, key: string, stillCurrent: () => boolean = () => true): Promise<boolean> {
  if (!stillCurrent()) return false;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug) || !/^agent:[a-z0-9][a-z0-9_-]{0,63}:[A-Za-z0-9:_-]{1,128}$/.test(key)) return false;
  const db = `/home/node/.openclaw/agents/${slug}/agent/openclaw-agent.sqlite`;
  const probe = await provider.execShell(runtimeRef,
    `node -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(${JSON.stringify(db)},{readOnly:true});process.stdout.write(db.prepare("select 1 as x from session_nodes where session_key = ?").get(${JSON.stringify(key)})?"yes":"no")' 2>/dev/null || true`,
  ).catch(() => undefined);
  if (!stillCurrent()) return false;
  if (probe?.stdout.trim() === 'yes') return true;
  const res = await provider.exec(runtimeRef, ['gateway', 'call', 'sessions.create', '--params', JSON.stringify({ key, agentId: slug }), '--json']);
  return res.code === 0;
}

/**
 * The delivery half of a `cron add`/`cron edit` argv. A conversation target
 * runs as `current` bound to that conversation and announces with no channel:
 * the gateway writes the result there and, with no chat route, nowhere else.
 *
 * `unbind` (edit only): the task was bound to a conversation of its own, and
 * `cron edit` changes the session only when told to (`--session`,
 * `--clear-session-key`; checked on 2026.9.6 and 2026.9.8). Left bound, a task
 * pointed at a chat kept running in a web conversation, and once that
 * conversation was gone the run failed before the chat was ever reached
 * (review R10, 2026-10-23). It runs on its own now, as an app-made task does.
 */
function deliveryArgs(target: CronTarget | undefined, opts: { unbind?: boolean; clearOld?: boolean } = {}): string[] {
  if (!target) return ['--no-deliver'];
  // `cron edit` patches: what the task named before stays unless cleared. Its
  // thread and bot account were on the app it is leaving (HB-0401).
  const oldRoute = opts.clearOld ? ['--clear-thread-id', '--clear-account'] : [];
  if (isConversation(target)) {
    return ['--session', 'current', '--session-key', target.session, '--announce', '--best-effort-deliver',
      ...(opts.clearOld ? ['--clear-channel', '--clear-to'] : []), ...oldRoute];
  }
  return ['--announce', '--best-effort-deliver', '--channel', target.channel, '--to', target.to, ...(opts.unbind ? ['--session', 'isolated', '--clear-session-key'] : []), ...oldRoute];
}

/**
 * Point one task at `target`, or make it quiet when there is none. `job`: the
 * task as it is now; one bound to a conversation of its own is unbound when it
 * is pointed at a chat (see deliveryArgs), and one that names another chat app
 * loses what it named there.
 */
export async function retargetCron(provider: RuntimeProvider, runtimeRef: string, jobId: string, target: CronTarget | undefined, job?: Pick<Cron, 'sessionTarget' | 'sessionKey' | 'deliveryChannel'>): Promise<boolean> {
  const unbind = !!target && !isConversation(target) && !!job && bound(job);
  const named = job?.deliveryChannel;
  const clearOld = !!target && !!named && MANAGED_APPS.has(named) && (isConversation(target) || target.channel !== named);
  const res = await provider.exec(runtimeRef, ['cron', 'edit', jobId, ...deliveryArgs(target, { unbind, clearOld })]);
  return res.code === 0;
}

/** The chat apps Hatchabot attaches. A task naming another (a route its owner set up in OpenClaw) is theirs. */
const MANAGED_APPS: ReadonlySet<string> = new Set(['telegram', 'discord', 'slack']);

/**
 * Announcing to a chat app the agent is no longer in: its bot was removed after
 * the task was made. It names a channel and a recipient, so it is not implicit;
 * with --best-effort-deliver every run still reads as ok, and the result reaches
 * nobody (HB-0401). `attached`: the apps it is in now; undefined = not known.
 */
const namesRemovedApp = (j: Cron, attached: AttachedBots | undefined): boolean =>
  !!attached && j.announce === true && !!j.deliveryChannel && MANAGED_APPS.has(j.deliveryChannel) && !attached[j.deliveryChannel];

/** The chat apps an agent is in, each with the name its bot has in the agent's config. */
export type AttachedBots = Readonly<Partial<Record<string, string>>>;

/**
 * Announcing through a bot the agent no longer has, on an app it is still in.
 * OpenClaw writes into a task the bot it was asked for on, and sends nothing
 * through one that is not in the agent's config: after Change bot, or an
 * Unarchive on another bot, a daily task asked for in the agent's chat reached
 * nobody (HB-2141).
 */
const namesOldBot = (j: Cron, attached: AttachedBots | undefined): boolean => {
  const bot = j.deliveryChannel ? attached?.[j.deliveryChannel] : undefined;
  return !!bot && j.announce === true && !!j.deliveryAccountId && j.deliveryAccountId.toLowerCase() !== bot.toLowerCase();
};

/**
 * Every task of an agent that announces with no explicit recipient, pointed at
 * the owner's chat, or at the console conversation of an agent in no chat app
 * (or made quiet). Agents also make such tasks themselves, so this runs after
 * each start and daily, not once, and whenever the quick check
 * (pendingRetarget) finds one due. Returns how many changed.
 *
 * A task already bound to a conversation of its own (`current` with a session
 * key: what an agent makes when asked in its console) is left alone on an
 * agent in no chat app — its result is written there. On an agent in a chat
 * app it still gets the owner's chat: "last" there is whoever wrote last.
 *
 * `held`: the tasks an earlier pass made quiet for want of a recipient (the
 * owner's id not known yet). Quiet, they no longer look implicit, so once the
 * owner was linked nothing pointed them anywhere and they stayed quiet for
 * good (#64). They are pointed at the recipient once there is one; `held`
 * comes back as the ids still waiting, for the caller to keep.
 *
 * `attached`: the chat apps the agent is in. A task naming one it has since left
 * is re-pointed the same way (namesRemovedApp); bound to a conversation of its
 * own, it stays there and only drops the app. One naming a bot the agent no
 * longer has on an app it is still in drops only the bot, so it goes through
 * the one the agent has, to whom it went before (namesOldBot).
 *
 * `willQuiet`: told of each task just before it is made quiet, so its caller
 * remembers it first: a pass that ended before it kept `held` (the owner's
 * first message arriving during the write, a restart) left a quiet task
 * nothing would point anywhere again (HB-1086).
 */
export async function retargetImplicitCrons(
  provider: RuntimeProvider, runtimeRef: string, slug: string, target: CronTarget | undefined,
  held: readonly string[] = [], attached?: AttachedBots, stillCurrent: () => boolean = () => true,
  willQuiet: (jobId: string) => void = () => {},
  beforeRemovedApp: (job: Cron) => void = () => {},
  listed?: (jobs: Cron[]) => void,
): Promise<{ changed: number; failed: number; held: string[] }> {
  const cancelled = () => ({ changed: 0, failed: 0, held: [...held] });
  if (!stillCurrent()) return cancelled();
  const jobs = await listCrons(provider, runtimeRef, slug);
  if (!stillCurrent()) return cancelled();
  listed?.(jobs);
  const wasHeld = new Set(held);
  // Still quiet: a held task someone has since given a recipient (or removed) is theirs again.
  const waiting = jobs.filter((j) => !j.system && wasHeld.has(j.id) && j.announce === false);
  const removed = (j: Cron) => namesRemovedApp(j, attached);
  const todo = jobs.filter((j) => !j.system && (j.implicitDelivery || removed(j)));
  const otherBot = jobs.filter((j) => !j.system && !j.implicitDelivery && namesOldBot(j, attached));
  if (!todo.length && !waiting.length && !otherBot.length) return { changed: 0, failed: 0, held: [] };
  const to = await usableTarget(provider, runtimeRef, target);
  if (!stillCurrent()) return cancelled();
  let changed = 0, failed = 0;
  const stillHeld = new Set<string>();
  // One that throws (a runner gone mid-pass) is a failure, not the end of the
  // pass: a throw lost the ids of the tasks already made quiet, which then
  // stayed quiet for good (HB-0289). Undefined = threw: it may have changed.
  const point = (j: Cron, t: CronTarget | undefined) => {
    if (!stillCurrent()) return Promise.resolve(false);
    if (removed(j) && j.deliveryTo) beforeRemovedApp(j);
    return retargetCron(provider, runtimeRef, j.id, t, j).catch(() => undefined);
  };
  for (const j of otherBot) {
    if (!stillCurrent()) { failed++; continue; }
    beforeRemovedApp(j);
    const res = await provider.exec(runtimeRef, ['cron', 'edit', j.id, '--clear-account']).catch(() => undefined);
    if (res?.code === 0) changed++; else failed++;
  }
  if (!to) {
    // Nowhere to post: quiet, and remembered so a later pass can undo it
    // (one that may have gone quiet too: still announcing, it is not held).
    for (const j of waiting) stillHeld.add(j.id);
    for (const j of todo) {
      if (stillCurrent()) willQuiet(j.id);
      const done = await point(j, undefined);
      if (done) changed++; else failed++;
      if (done !== false) stillHeld.add(j.id);
    }
    return { changed, failed, held: [...stillHeld] };
  }
  const change = isConversation(to) ? todo.filter((j) => !bound(j)) : todo;
  if (isConversation(to) && (change.length || waiting.some((j) => !bound(j)))) await ensureConversation(provider, runtimeRef, slug, to.session, stillCurrent);
  for (const j of change) {
    if (await point(j, to)) changed++; else failed++;
  }
  if (isConversation(to)) {
    for (const j of todo.filter((x) => bound(x) && removed(x))) {
      if (await point(j, { session: j.sessionKey! })) changed++; else failed++;
    }
  }
  for (const j of waiting) {
    // A task bound to a conversation of its own goes back to announcing there.
    const its = isConversation(to) && bound(j) ? { session: j.sessionKey! } : to;
    if (await point(j, its)) changed++; else { failed++; stillHeld.add(j.id); }
  }
  return { changed, failed, held: [...stillHeld] };
}

/** Bound to a conversation of its own: `current` with a session key (what an agent makes when asked in a chat). */
const bound = (j: Pick<Cron, 'sessionTarget' | 'sessionKey'>) => j.sessionTarget === 'current' && !!j.sessionKey;

/**
 * How often the quick check (pendingRetarget) looks at every running agent.
 * A task an agent makes in its chat can be due the next morning; the full
 * pass ran only after a start and then daily, so it fired before it was
 * re-pointed and reached no one (2026-10-12).
 */
export const CRON_QUICK_CHECK_MS = 5 * 60_000;

/**
 * The shell that prints an agent's tasks straight from OpenClaw's own store
 * as `{"jobs":[…]}`, in the shape `cron list --json` gives: 2026.9 keeps them
 * in the state database (`~/.openclaw/state/openclaw.sqlite`, table
 * `cron_jobs`, one `job_json` per task and its run state in `state_json`,
 * read-only here). One Node start, about
 * 65 ms with the exec, where a `cron list` starts the whole CLI (4–8 s on
 * 2026.9). Prints nothing when there is no such store (2026.7 keeps a file)
 * or the read failed.
 */
export function cronStoreReadShell(slug: string): string {
  const db = '/home/node/.openclaw/state/openclaw.sqlite';
  const node = [
    'const {DatabaseSync}=require("node:sqlite");',
    `const db=new DatabaseSync(${JSON.stringify(db)},{readOnly:true});`,
    'const jobs=[];',
    // The run state (last run, its status) is in its own column on 2026.9
    // (state_json; job_json has none): read when the table has it.
    'const st=db.prepare("pragma table_info(cron_jobs)").all().some((c)=>c.name==="state_json");',
    'for(const r of db.prepare("select job_id,declaration_key,job_json,updated_at"+(st?",state_json":"")+" from cron_jobs where agent_id is null or agent_id = ?").all(process.argv[1])){',
    'let j={};try{j=JSON.parse(r.job_json)}catch(e){}',
    // state_json owns run state on newer gateways, even when an imported
    // job_json still contains an old state object. An unreadable authority
    // is an unavailable read, never permission to report the stale copy.
    'const s=st?JSON.parse(r.state_json):undefined;',
    'if(st&&(!s||typeof s!=="object"||Array.isArray(s)))throw new Error("invalid cron state");',
    'jobs.push({...j,...(st?{state:s}:{}),id:r.job_id,declarationKey:j.declarationKey||r.declaration_key||undefined,updatedAtMs:r.updated_at})}',
    'process.stdout.write(JSON.stringify({jobs}));',
  ].join('');
  // Single quotes inside the node script would end the shell quoting; there are none.
  return `[ -f ${db} ] && node -e '${node}' ${slug} 2>/dev/null || true`;
}

/**
 * The tasks a retarget pass would change, judged from the list alone (no
 * version check, no CLI): announcing to no one in particular (a task bound to
 * a conversation of its own stays, for an agent posting to its console
 * conversation), naming a chat app the agent has left or a bot it no longer
 * has, or held quiet earlier while there is now someone to post to.
 */
export function tasksToRetarget(jobs: Cron[], target: CronTarget | undefined, held: readonly string[] = [], attached?: AttachedBots): Cron[] {
  const wasHeld = new Set(held);
  return jobs.filter((j) => !j.system && (
    (j.implicitDelivery && !(isConversation(target) && bound(j)))
    || namesRemovedApp(j, attached) || namesOldBot(j, attached)
    || (!!target && wasHeld.has(j.id) && j.announce === false)));
}

/**
 * The quick check: one read of the agent's task store, and the tasks a
 * retargetImplicitCrons pass would change, with a signature of them (id and
 * last change) so a caller can tell "the same ones the last pass could not
 * change" from new ones. Undefined when the store could not be read: then
 * only the full pass (after a start, and daily) looks.
 */
export async function pendingRetarget(
  provider: RuntimeProvider, runtimeRef: string, slug: string, target: CronTarget | undefined, held: readonly string[] = [], attached?: AttachedBots,
): Promise<{ ids: string[]; sig: string } | undefined> {
  const read = await readCronStore(provider, runtimeRef, slug);
  return read && retargetDue(read, target, held, attached);
}

/** One read of the task store: the tasks, run state included, and each one's last change. */
export interface CronStoreRead { jobs: Cron[]; stamp: Map<string, number> }

/**
 * The agent's tasks read once from OpenClaw's store (cronStoreReadShell), for
 * the quick pass: what needs re-pointing (retargetDue) and which runs to tell
 * the owner of (taskNotes.ts). Undefined when the store could not be read
 * (an older OpenClaw keeps a file; a failed read; a bad slug).
 */
export async function readCronStore(provider: RuntimeProvider, runtimeRef: string, slug: string, opts?: { timeoutMs?: number }): Promise<CronStoreRead | undefined> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug)) return undefined;
  const res = await provider.execShell(runtimeRef, cronStoreReadShell(slug), opts).catch(() => undefined);
  if (!res || res.code !== 0 || !res.stdout.trim()) return undefined;
  let rows: unknown;
  try { rows = JSON.parse(res.stdout).jobs; } catch { return undefined; }
  if (!Array.isArray(rows)) return undefined;
  const jobs = rows
    .filter((j): j is Record<string, any> => !!j && typeof j === 'object' && typeof j.id === 'string' && j.id !== '')
    // The gateway reads a stored delivery with no mode as "announce" (row-codec, 2026.9).
    .map((j) => (j.delivery && typeof j.delivery === 'object' && j.delivery.mode === undefined ? { ...j, delivery: { ...j.delivery, mode: 'announce' } } : j));
  return { jobs: jobs.map(normalizeCron), stamp: new Map(jobs.map((j) => [String(j.id), Number(j.updatedAtMs) || 0])) };
}

/** From one read: the tasks a retargetImplicitCrons pass would change, with their signature (pendingRetarget). */
export function retargetDue(read: CronStoreRead, target: CronTarget | undefined, held: readonly string[] = [], attached?: AttachedBots): { ids: string[]; sig: string } {
  const ids = tasksToRetarget(read.jobs, target, held, attached).map((j) => j.id).sort();
  return { ids, sig: ids.map((id) => `${id}@${read.stamp.get(id)}`).join(',') };
}

/**
 * Create a scheduled task. The one verb this module lacked — Hatchabot could
 * list/enable/run/delete crons but nothing could CREATE one, so a definition
 * that *describes* a schedule (one agent's 8am briefing) never actually
 * fired (audit backlog; surfaced by Chris 2026-09-04).
 */
export async function addCron(
  provider: RuntimeProvider,
  runtimeRef: string,
  slug: string,
  opts: AddCronOptions,
): Promise<{ ok: true; id?: string; quieted?: true } | { ok: false; error: string; cutOff?: true; quieted?: true }> {
  const argv = ['cron', 'add', '--json', '--agent', slug, '--name', opts.name, '--message', opts.message];
  if (opts.cron) argv.push('--cron', opts.cron);
  else if (opts.everyMs) argv.push('--every', msToEvery(opts.everyMs));
  else return { ok: false, error: 'Give a cron expression or an interval.' };
  if (opts.tz) argv.push('--tz', opts.tz);
  // Not announcing must say so: left unset, the gateway still delivers by
  // default, and on an agent with no chat app that delivery FAILS THE RUN —
  // "Channel is required (no configured channels detected)" — though the agent
  // did its work (found by scripts/regress-autonomous.sh, v2.33.0).
  const to = opts.announce !== false ? await usableTarget(provider, runtimeRef, opts.deliverTo) : undefined;
  if (isConversation(to)) await ensureConversation(provider, runtimeRef, slug, to.session);
  argv.push(...deliveryArgs(to));
  // Meant to announce but no one to post to yet (the owner's id not known):
  // made quiet, and `quieted` tells the caller to remember it, so the repair
  // pass points it at the owner once there is one. Unremembered, it no longer
  // looked implicit and stayed quiet for good (review of 2026-10-22, A17).
  const quieted = opts.announce !== false && !to ? { quieted: true as const } : {};
  const res = await provider.exec(runtimeRef, argv);
  if (res.code !== 0) {
    // `cutOff`: not run, or no answer (a timeout, a machine that did not
    // answer): the agent did not refuse it, and may have it (HB-1409 review);
    // with `quieted`, sent quiet, so one found later quiet is this add's (HB-1660).
    return { ok: false, error: (res.stderr || res.stdout || 'cron add failed').slice(0, 300), ...(res.unreachable || res.timedOut || res.signalled ? { cutOff: true as const, ...quieted } : {}) };
  }
  return { ok: true, id: addedCronId(res.stdout), ...quieted };
}

/**
 * Found again after an add sent quiet for want of a recipient (`addCron`'s
 * `quieted`) whose answer was cut off: one quiet is marked, as the add would
 * have marked it, so the repair pass points it at the owner once there is
 * one (retargetImplicitCrons; HB-1660). Only for such an add: a quiet task
 * found otherwise may be quiet on purpose. One announcing needs none.
 */
export function markFoundQuiet(store: { cronMarks: Pick<CronMarkStore, 'addQuietedCron'> }, agentId: string, found: readonly Cron[]): void {
  const at = new Date().toISOString();
  for (const c of found) if (c.announce === false) store.cronMarks.addQuietedCron(agentId, c.id, at);
}

/** How long the look after a cut-off add may take: one read of the task store (~65 ms), not a second CLI start under the exec's own limit. */
export const CUT_OFF_LOOK_MS = 10_000;

/**
 * An add sent quiet whose answer was cut off may have landed: looked for at
 * once in the task store, under CUT_OFF_LOOK_MS, and marked if it is there
 * (markFoundQuiet). A look that fails leaves it unmarked (HB-1660).
 */
export async function markCutOffQuietAdd(
  store: { cronMarks: Pick<CronMarkStore, 'addQuietedCron'> }, provider: RuntimeProvider, runtimeRef: string, slug: string, agentId: string,
  sch: { name: string; message: string; cron?: string; everyMs?: number; tz?: string },
): Promise<void> {
  const read = await readCronStore(provider, runtimeRef, slug, { timeoutMs: CUT_OFF_LOOK_MS });
  markFoundQuiet(store, agentId, (read?.jobs ?? []).filter((c) => !c.system && c.name === sch.name && sameSchedule(c, sch)));
}

/** Whether a listed task is a declaration as addCron makes it (intervals to the second, as msToEvery sends them). */
export function sameSchedule(c: Cron, sch: { message: string; cron?: string; everyMs?: number; tz?: string }): boolean {
  if ((c.message ?? '').trim() !== sch.message.trim()) return false;
  if (sch.cron) return c.scheduleExpr === sch.cron && (!sch.tz || c.scheduleTz === sch.tz);
  return !!sch.everyMs && !!c.everyMs && Math.round(c.everyMs / 1000) === Math.max(1, Math.round(sch.everyMs / 1000));
}

/** The id `cron add --json` answers with (the task itself, or `{ job }`); undefined when it gives none. */
export function addedCronId(stdout: string): string | undefined {
  try {
    const parsed = JSON.parse(stdout);
    return parsed?.id ? String(parsed.id) : parsed?.job?.id ? String(parsed.job.id) : undefined;
  } catch {
    return undefined;
  }
}

/** The gateway refused because the task is OpenClaw's own, not the owner's to change. */
export class CronSystemOwnedError extends Error {
  readonly userMessage = 'That task is built into OpenClaw (it runs its own upkeep); it cannot be changed or deleted from here.';
  constructor() { super('system-owned cron job'); this.name = 'CronSystemOwnedError'; }
}
const refusedAsSystem = (res: { code: number; stderr: string; stdout: string }): boolean =>
  res.code !== 0 && /system-owned/i.test(`${res.stderr}\n${res.stdout}`);

/** Enable or disable a task. Job ids are globally unique, so no agent filter. */
export async function setCronEnabled(
  provider: RuntimeProvider,
  runtimeRef: string,
  jobId: string,
  enabled: boolean,
): Promise<boolean> {
  const res = await provider.exec(runtimeRef, ['cron', enabled ? 'enable' : 'disable', jobId]);
  if (refusedAsSystem(res)) throw new CronSystemOwnedError();
  return res.code === 0;
}

export interface EditCronOptions {
  name?: string;
  message?: string;
  /** A new schedule: at most one of cron/everyMs. */
  cron?: string;
  everyMs?: number;
  /** A zone to run the expression in; '' clears the one it has (the gateway's own zone then). */
  tz?: string;
}

/**
 * Change a task in place, patching only the fields given. The app's edit used
 * to delete the task and add a new one; the new one got the owner's chat as
 * its recipient, so a task bound to another conversation (a member's chat, a
 * group, a console conversation) quietly started posting somewhere else.
 * `cron edit` leaves delivery, session, enabled state and run history alone.
 */
export async function editCron(
  provider: RuntimeProvider,
  runtimeRef: string,
  jobId: string,
  opts: EditCronOptions,
  job?: Pick<Cron, 'payloadKind' | 'scheduleExpr' | 'scheduleTz'>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  // A zone is cleared only by sending the schedule without one: `cron edit`
  // reads `--tz ''` as no zone given, and `--cron` alone keeps the old zone
  // (HB-0366). The gateway's cron.update replaces the schedule it is given.
  // A new expression still goes through `cron edit` first, so a failed clear
  // leaves the task on its new expression in its old zone, as the error says.
  const clearTz = opts.tz === '' && !opts.everyMs && !!job?.scheduleTz && !!(opts.cron || job.scheduleExpr);
  const argv = ['cron', 'edit', jobId];
  if (opts.name !== undefined) argv.push('--name', opts.name);
  // The task's own payload kind: `--message` makes a system event an agent
  // turn, which a main-session task refuses (HB-0286).
  if (opts.message !== undefined) argv.push(job?.payloadKind === 'systemEvent' ? '--system-event' : '--message', opts.message);
  if (opts.cron) argv.push('--cron', opts.cron);
  else if (opts.everyMs) argv.push('--every', msToEvery(opts.everyMs));
  if (opts.tz) argv.push('--tz', opts.tz);
  if (argv.length === 3 && !clearTz) return { ok: false, error: 'Nothing to change.' };
  if (argv.length > 3) {
    const res = await provider.exec(runtimeRef, argv);
    if (refusedAsSystem(res)) throw new CronSystemOwnedError();
    if (res.code !== 0) return { ok: false, error: (res.stderr || res.stdout || 'cron edit failed').slice(0, 300) };
  }
  if (clearTz) {
    const patch = { id: jobId, patch: { schedule: { kind: 'cron', expr: opts.cron || job!.scheduleExpr } } };
    const res = await provider.exec(runtimeRef, ['gateway', 'call', 'cron.update', '--params', JSON.stringify(patch), '--json']);
    if (refusedAsSystem(res)) throw new CronSystemOwnedError();
    if (res.code !== 0) {
      const why = (res.stderr || res.stdout || 'cron update failed').slice(0, 300);
      return { ok: false, error: argv.length > 3 ? `The task was changed, but its timezone could not be cleared: ${why}` : why };
    }
  }
  return { ok: true };
}

/** Fire a task immediately ("test fire"). Its result is delivered the task's own
 *  way (e.g. a Telegram announce), not returned here. */
export async function runCronNow(
  provider: RuntimeProvider,
  runtimeRef: string,
  jobId: string,
): Promise<boolean> {
  const res = await provider.exec(runtimeRef, ['cron', 'run', jobId]);
  return res.code === 0;
}

/** Delete a task. */
export async function deleteCron(
  provider: RuntimeProvider,
  runtimeRef: string,
  jobId: string,
): Promise<boolean> {
  const res = await provider.exec(runtimeRef, ['cron', 'rm', jobId]);
  if (refusedAsSystem(res)) throw new CronSystemOwnedError();
  return res.code === 0;
}
