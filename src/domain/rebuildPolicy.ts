import { readSetting } from '../config/liveSettings.js';
/**
 * When does an agent need a rebuild, how badly, and may this machine do it on
 * its own?
 *
 * A rebuild recreates the container from the current image and the current
 * way of making containers; memory is on the volume and survives. Releases
 * used to have no way to say "this one needs every agent rebuilt": the move
 * onto the isolated agents network (v1.16.0) shipped, and a week later most
 * agents on the development machine were still on the shared one, because
 * nothing told anyone and the app badged every image difference alike.
 *
 * Three signals, each with a level:
 * - the container sits on docker's shared network instead of the isolated
 *   one — REQUIRED (other agents can reach it directly);
 * - the container was made before a release that changed how containers are
 *   made (SETUP_CHANGES, below) — that change's level;
 * - it runs an older runtime image than the default — RECOMMENDED.
 *
 * The machine's policy (HATCHABOT_REBUILD_POLICY) decides what happens on its
 * own: `required-only` (the default) rebuilds required ones once the agent is
 * idle; `auto` also does recommended ones in the quiet hours; `manual` only
 * shows them.
 *
 * And a limit on age (HATCHABOT_REBUILD_MAX_AGE_DAYS, 30 by default, 0 for
 * none): a container older than that is rebuilt in the quiet hours under any
 * policy but `manual`, whatever its signals say. A recommended rebuild
 * waited for its owner for ever under the default policy, and a change
 * marked optional reached an agent only when something else rebuilt it: an
 * agent nobody touched never got either (HB-1611, the owner's decision).
 */

export type RebuildLevel = 'required' | 'recommended';

export type RebuildTiming = 'rebuilding' | 'conditional-start' | 'next-start' | 'not-started';

/** How a saved setting reaches a stopped agent, for channel changes and rebuild-after-save replies. */
export function pendingRebuildReply(timing: RebuildTiming | undefined) {
  if (timing === 'conditional-start') return {
    atNextStart: true, conditionalStart: true,
    rebuildMessage: 'If its budget allows the queued rebuild, the agent starts with this change. Otherwise the change applies at its next start.',
  };
  return timing === 'next-start' ? { atNextStart: true } : {};
}

export interface SetupChange {
  /** Stamped on every container made from this release on (label hatchabot.gen). */
  gen: number;
  /** The release that made the change. */
  version: string;
  /** optional: no badge at all — the next rebuild for any reason picks it up. */
  level: RebuildLevel | 'optional';
  /** What the owner is told, completing "needs a rebuild: …". */
  why: string;
}

/**
 * Append one entry when a release changes how containers are MADE (docker run
 * flags, mounts, network, what the seed writes) such that existing agents
 * should be remade. Never edit or remove an entry: containers carry the
 * number. Containers from before this list existed count as generation 0.
 */
export const SETUP_CHANGES: SetupChange[] = [
  { gen: 1, version: '2.158.2', level: 'optional', why: 'mixed disk and zram swap no longer qualifies for a compressed allowance' },
  { gen: 2, version: '2.189.0', level: 'optional', why: 'an unset Talk owner defaults to this agent on compatible runtimes' },
  { gen: 3, version: '2.200.0', level: 'optional', why: 'setup reports optional failures and verifies chat-app routing' },
  { gen: 4, version: '2.208.0', level: 'optional', why: 'agents drop Linux capabilities, get a CPU share and keep a chat checkpoint on /reset' },
];

export const CONTAINER_GEN = SETUP_CHANGES.reduce((n, c) => Math.max(n, c.gen), 0);

export interface RebuildNeed {
  level: RebuildLevel;
  reasons: string[];
}

/**
 * The image reason in the owner's terms. "A newer runtime image is available"
 * read as news about the world; on an agent that already follows the fleet
 * default it needs to say what the rebuild changes: the default moved to
 * another OpenClaw and this container still runs the old one (one agent
 * and four more after the 2026.9.6 promotion, 2026-09-24), or the default was
 * rebuilt on the same version.
 */
export function imageBehindReason(versions?: { running?: string; current?: string }): string {
  const from = versions?.running, to = versions?.current;
  if (from && to && from !== to) return `the fleet default moved to OpenClaw ${to} — this one still runs ${from}`;
  if (to) return `the fleet default image was rebuilt (same OpenClaw ${to}) — this one runs the previous build`;
  return 'a newer runtime image is available';
}

export function rebuildNeed(
  info: { containerGen?: number; onAgentNetwork?: boolean },
  imageBehind: boolean,
  changes: SetupChange[] = SETUP_CHANGES,
  versions?: { running?: string; current?: string },
): RebuildNeed | undefined {
  const required: string[] = [];
  const recommended: string[] = [];
  if (info.onAgentNetwork === false) required.push('it is still on the shared network, where other agents can reach it');
  const gen = info.containerGen ?? 0;
  for (const c of changes) {
    if (c.gen <= gen || c.level === 'optional') continue;
    (c.level === 'required' ? required : recommended).push(c.why);
  }
  if (imageBehind) recommended.push(imageBehindReason(versions));
  const reasons = [...required, ...recommended];
  if (!reasons.length) return undefined;
  return { level: required.length ? 'required' : 'recommended', reasons };
}

export type RebuildPolicy = 'auto' | 'required-only' | 'manual';
export const REBUILD_POLICIES: RebuildPolicy[] = ['required-only', 'auto', 'manual'];

export function rebuildPolicy(env?: NodeJS.ProcessEnv): RebuildPolicy {
  const v = (readSetting('HATCHABOT_REBUILD_POLICY', env) ?? '').trim();
  return (REBUILD_POLICIES as string[]).includes(v) ? (v as RebuildPolicy) : 'required-only';
}

/** Quiet hours, local time: "3-5" = from 03:00 until 05:00. Wraps midnight ("23-5"). */
export function inQuietHours(now: Date, spec = process.env.HATCHABOT_REBUILD_QUIET_HOURS ?? '3-5'): boolean {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(spec);
  const [from, to] = m ? [Number(m[1]) % 24, Number(m[2]) % 24] : [3, 5];
  const h = now.getHours();
  return from <= to ? h >= from && h < to : h >= from || h < to;
}

export const REBUILD_MAX_AGE_DEFAULT = 30;
export const REBUILD_MAX_AGE_MOST = 365;
/** Days a container may reach before it is rebuilt on the machine's own initiative; 0 = no limit. A value that is none of those is the default. */
export function rebuildMaxAgeDays(env?: NodeJS.ProcessEnv): number {
  const raw = (readSetting('HATCHABOT_REBUILD_MAX_AGE_DAYS', env) ?? '').trim();
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= 0 && n <= REBUILD_MAX_AGE_MOST ? n : REBUILD_MAX_AGE_DEFAULT;
}
/** Whole days since the container was made; undefined when that is not known. */
export function containerAgeDays(createdAt: string | undefined, now: Date): number | undefined {
  const at = createdAt ? Date.parse(createdAt) : NaN;
  return Number.isNaN(at) ? undefined : Math.floor((now.getTime() - at) / 86_400_000);
}
/** Older than the limit: due a rebuild in the quiet hours. Never when its age is not known, or with no limit. */
export function overdueByAge(createdAt: string | undefined, now: Date, days = rebuildMaxAgeDays()): boolean {
  const age = containerAgeDays(createdAt, now);
  return days > 0 && age !== undefined && age >= days;
}

/**
 * When the sweep first rebuilds a container made at `createdAt` for its age
 * (HB-1611): the start of the first quiet hours at or after the moment
 * overdueByAge turns true (the moment itself when that falls inside them),
 * as `pickAutoRebuilds` waits for them. None under the manual policy, with
 * no limit, or when its age is not known. A running agent's only: the sweep
 * passes over one stopped or asleep.
 */
export function rebuildDueAt(createdAt: string | undefined, env?: NodeJS.ProcessEnv, quiet?: string): string | undefined {
  const built = createdAt ? Date.parse(createdAt) : NaN;
  const days = rebuildMaxAgeDays(env);
  if (Number.isNaN(built) || days <= 0 || rebuildPolicy(env) === 'manual') return undefined;
  return firstQuietAt(new Date(built + days * 86_400_000), quiet).toISOString();
}

/** `from` when it is in the quiet hours, else the start of the next quiet hour (local time, as inQuietHours reads it). */
export function firstQuietAt(from: Date, spec?: string): Date {
  const inQuiet = (d: Date) => spec === undefined ? inQuietHours(d) : inQuietHours(d, spec);
  if (inQuiet(from)) return from;
  const d = new Date(from);
  d.setMinutes(0, 0, 0);
  // At most a day and a half of hours on (a day changing its clock included): the window recurs daily.
  for (let i = 0; i < 36; i++) { d.setHours(d.getHours() + 1); if (inQuiet(d)) return d; }
  return from;
}

export interface RebuildCandidate {
  id: string;
  need?: RebuildNeed;
  state: string;
  ops?: boolean;
  /** Already rebuilding, provisioning, moving, or otherwise held. */
  busy: boolean;
  /** Its newest conversation activity (ISO); absent when it has none. */
  lastActiveAt?: string;
  /** Its conversations were read: only then does no recent activity mean idle.
   *  A read that failed (asleep runner, docker hiccup) is no evidence (#157). */
  activityRead: boolean;
  /** Its memory search engine was switched and the rebuild is still owed: done
   *  in the quiet hours under any policy but manual (the owner asked for it). */
  switchPending?: boolean;
  /** Its container is older than the machine's limit (overdueByAge): rebuilt
   *  in the quiet hours under any policy but manual. */
  overdue?: boolean;
}

/**
 * Which agents to rebuild now, on the machine's own initiative. Never the
 * Hatchabot agent (it moves last, by a deliberate action), never a stopped
 * one (a rebuild would start it), never one in a conversation: idle for
 * `idleMinutes` first, so a rebuild never lands mid-reply. A few at a time.
 */
export function pickAutoRebuilds(
  candidates: RebuildCandidate[],
  policy: RebuildPolicy,
  now: Date,
  opts: { max?: number; idleMinutes?: number; quiet?: boolean } = {},
): string[] {
  if (policy === 'manual') return [];
  const quiet = opts.quiet ?? inQuietHours(now);
  const idleMs = (opts.idleMinutes ?? 10) * 60_000;
  const due = candidates.filter((c) => {
    if ((!c.need && !c.switchPending && !c.overdue) || c.ops || c.busy || c.state !== 'RUNNING' || !c.activityRead) return false;
    if (c.lastActiveAt && now.getTime() - Date.parse(c.lastActiveAt) < idleMs) return false;
    if ((c.switchPending || c.overdue) && quiet) return true;
    return !!c.need && (c.need.level === 'required' || (policy === 'auto' && quiet));
  });
  // Required first; then the longest idle.
  due.sort((a, b) =>
    (a.need?.level === 'required' ? 0 : 1) - (b.need?.level === 'required' ? 0 : 1) ||
    Date.parse(a.lastActiveAt ?? '1970-01-01') - Date.parse(b.lastActiveAt ?? '1970-01-01'));
  return due.slice(0, opts.max ?? 2).map((c) => c.id);
}
