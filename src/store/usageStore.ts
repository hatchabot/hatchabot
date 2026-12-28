import type Database from 'better-sqlite3';
import { oneHourWrites } from '../domain/modelOptions.js';

/**
 * How many tokens one sample adds over the one before. The counter is a SUM
 * over the agent's sessions, so a drop (one session reset or removed) says
 * nothing about use: counting the new total, as this once did, counted every
 * other session's lifetime again as fresh use (night review, 2026-09-27).
 */
export function tokenRise(prev: number, next: number): number {
  return next > prev ? next - prev : 0;
}

/**
 * A zero right after a real reading is a read that caught the container
 * stopping, not every session erased: kept as the baseline, the next reading
 * counted the agent's whole history as new use (one agent, 72K tokens
 * "used" on a day it did nothing, 2026-09-28). A new agent's first zero is
 * real and stays.
 */
function zeroAfterReading(prev: { agent_id: string; total: number } | undefined, r: { agent_id: string; total: number }): boolean {
  return r.total === 0 && !!prev && prev.agent_id === r.agent_id && prev.total > 0;
}

/**
 * Where a window's token readings start: the last real reading before it, so
 * its first rise counts. Zeros are passed over (see zeroAfterReading) — but
 * when no reading before the window is above zero, its last zero is a new
 * agent's real start, and a window without it lost that agent's first
 * spending (#177). Bound three times to the window's start.
 */
const BASELINE_AT = `COALESCE(
  (SELECT MAX(t2.at) FROM token_samples t2 WHERE t2.agent_id = token_samples.agent_id AND t2.at < ? AND t2.total > 0),
  (SELECT MAX(t3.at) FROM token_samples t3 WHERE t3.agent_id = token_samples.agent_id AND t3.at < ?),
  ?)`;

/**
 * A deleted source's tombstone that something it is read for still names
 * (Store.formerAIProfile, HB-1179): a reading here, a change of source from
 * or to it, a practice run on it, or an agent not deleted that runs it.
 * A condition on the row of ai_profile_tombstones at hand; pruneSourceUsage
 * says why these and no others.
 *
 * `exceptAgentsOf`: the readings and practice runs of the agents of the
 * account `@owner` do not count. Its removal (deleteLocalAccount) comes after
 * its agents are deleted, and those two outlive an agent (scrubAgentResidue
 * keeps them for the daily cost): counted, the account's own tombstones
 * outlived it, as nobody's (review of HB-1179). The other tables are cleared
 * with the agent.
 */
export function tombstoneStillNamed(exceptAgentsOf = false): string {
  const notTheirs = (t: string) => (exceptAgentsOf ? ` AND ${t}.agent_id NOT IN (SELECT id FROM agents WHERE owner_id = @owner)` : '');
  return `(EXISTS (SELECT 1 FROM agents a WHERE a.state != 'DELETED' AND ai_profile_tombstones.id IN (a.applied_profile_id, a.ai_profile_id))
  OR EXISTS (SELECT 1 FROM applied_source_changes c WHERE ai_profile_tombstones.id IN (c.from_profile, c.to_profile))
  OR EXISTS (SELECT 1 FROM practice_usage p WHERE p.profile_id = ai_profile_tombstones.id${notTheirs('p')})
  OR EXISTS (SELECT 1 FROM model_call_hours h WHERE h.profile_id = ai_profile_tombstones.id)
  OR EXISTS (SELECT 1 FROM model_call_slots s WHERE s.profile_id = ai_profile_tombstones.id)
  OR EXISTS (SELECT 1 FROM limit_hits l WHERE l.profile_id = ai_profile_tombstones.id)
  OR EXISTS (SELECT 1 FROM token_samples t WHERE t.profile_id = ai_profile_tombstones.id${notTheirs('t')}))`;
}

/** Store.lastOkOn's rule, on a cursor already read: its newest success, when it was on this source. */
export function lastOkFrom(c: { lastOk?: string; lastOkProfile?: string } | undefined, profileId: string, strict = false): string | undefined {
  return c?.lastOk && (c.lastOkProfile ? c.lastOkProfile === profileId : !strict) ? c.lastOk : undefined;
}

/** A loop Hatchabot's watcher found on an agent (tokenWatch.ts). */
export interface TokenIncidentRow {
  id: string;
  agentId: string;
  ownerId: string;
  /** channel-retry | compaction-failing | task-failing | consult-ping-pong | tool-loop | model-failing */
  kind: string;
  /** What it is about within the kind: the channel event, the task id, the peer pair. */
  key: string;
  openedAt: string;
  updatedAt: string;
  clearedAt?: string;
  toldAt?: string;
  count: number;
  firstAt?: string;
  lastAt?: string;
  /** What the owner reads under Alerts ("Stuck: Telegram message retried 12 times since 08:19 — …"). */
  text: string;
  /** The suggested fix. */
  fix?: string;
}

/**
 * practice_usage.long_tokens ([input, output, cacheRead, cacheWrite] as JSON, HB-1922) as its four counts; undefined for none or a value that is not that.
 * Four zeros are a long part of none, kept as such: read as no part at all, a row of one call over the long-prompt line was priced again as one long call
 * (longPart), where it was booked at the base rate (a practice answer's rows for one model added into one, HB-2027).
 */
function longTokens(v: string | null): PracticeUsageRow['long'] {
  if (!v) return undefined;
  let a: unknown;
  try { a = JSON.parse(v); } catch { return undefined; }
  if (!Array.isArray(a) || a.length !== 4 || !a.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0)) return undefined;
  const [input, output, cacheRead, cacheWrite] = a as number[];
  return { input: input!, output: output!, cacheRead: cacheRead!, cacheWrite: cacheWrite! };
}

function rowToIncident(r: any): TokenIncidentRow {
  return {
    id: r.id, agentId: r.agent_id, ownerId: r.owner_id, kind: r.kind, key: r.key, openedAt: r.opened_at, updatedAt: r.updated_at,
    ...(r.cleared_at ? { clearedAt: r.cleared_at } : {}), ...(r.told_at ? { toldAt: r.told_at } : {}),
    count: r.count, ...(r.first_at ? { firstAt: r.first_at } : {}), ...(r.last_at ? { lastAt: r.last_at } : {}), text: r.text, ...(r.fix ? { fix: r.fix } : {}),
  };
}

/**
 * What one practice run spent on one model (practice_usage, HB-0933): `run`
 * names the run, `profileId` the source it ran on, `day` its local day (the
 * machine's zone, as a cost day's), `usd` and `unpricedTokens` as priced then.
 */
export interface PracticeUsageRow {
  agentId: string;
  run: string;
  model: string;
  profileId?: string;
  at: string;
  day: string;
  skill: string;
  status: string;
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Of `cacheWrite`, the writes to the one-hour cache (cache_write_1h, HB-1984); none when 0, as a row from before it reads. */
  cacheWrite1h?: number;
  usd: number;
  unpricedTokens: number;
  /** Calls its source refused (a rate limit), which answered nothing (HB-1497); none when 0. */
  refused?: number;
  /**
   * The part of its tokens its long calls carried, priced at a long-prompt rate (HB-1922; long_tokens, [input, output, cacheRead, cacheWrite]),
   * and their one-hour writes (long_cache_write_1h, HB-1984).
   */
  long?: { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number };
}

/** Usage readings, billing history and alerts on the connection owned by Store. */
export class UsageStore {
  constructor(private readonly db: Database.Database) {}

  // ---- usage snapshots (fleet cost/usage trend) ---------------------------

  upsertUsageSnapshot(ownerId: string, s: {
    day: string; totalTokens: number; byBilling: Record<string, number>;
    costLow?: number | null; costHigh?: number | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO usage_snapshots (owner_id, day, total_tokens, by_billing, cost_low, cost_high, captured_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, day) DO UPDATE SET
           total_tokens = excluded.total_tokens, by_billing = excluded.by_billing,
           cost_low = COALESCE(excluded.cost_low, usage_snapshots.cost_low),
           cost_high = COALESCE(excluded.cost_high, usage_snapshots.cost_high), captured_at = excluded.captured_at
         WHERE excluded.total_tokens >= usage_snapshots.total_tokens`,
      )
      .run(ownerId, s.day, Math.round(s.totalTokens), JSON.stringify(s.byBilling),
        s.costLow ?? null, s.costHigh ?? null, new Date().toISOString());
  }

  /** A day's snapshot, only if it has none yet (an existing one is never replaced). */
  addUsageSnapshotIfMissing(ownerId: string, s: { day: string; totalTokens: number; byBilling: Record<string, number> }): void {
    this.db.prepare(`INSERT OR IGNORE INTO usage_snapshots (owner_id, day, total_tokens, by_billing, cost_low, cost_high, captured_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)`)
      .run(ownerId, s.day, Math.round(s.totalTokens), JSON.stringify(s.byBilling), new Date().toISOString());
  }
  /** Record a day's own use (never lowered: a later, fuller count of the same day wins). */
  setUsageUsed(ownerId: string, day: string, used: number): void {
    this.db
      .prepare(`UPDATE usage_snapshots SET used_tokens = MAX(COALESCE(used_tokens, 0), ?) WHERE owner_id = ? AND day = ?`)
      .run(Math.max(0, Math.round(used)), ownerId, day);
  }

  /** Record a day's API cost, from that day's own use (null: nothing API-billed). A total
   *  snapshot without a cost leaves it alone (review, 2026-09-29). */
  setUsageCost(ownerId: string, day: string, low: number | null, high: number | null): void {
    this.db.prepare(`UPDATE usage_snapshots SET cost_low = ?, cost_high = ? WHERE owner_id = ? AND day = ?`).run(low, high, ownerId, day);
  }

  listUsageSnapshots(ownerId: string, limit = 30): Array<{
    day: string; totalTokens: number; byBilling: Record<string, number>;
    costLow: number | null; costHigh: number | null;
    /** The day's own use from counter rises; undefined for days recorded before it was kept. */
    usedTokens?: number;
  }> {
    return (this.db
      .prepare(`SELECT * FROM usage_snapshots WHERE owner_id = ? ORDER BY day DESC LIMIT ?`)
      .all(ownerId, Math.min(Math.max(limit, 1), 365)) as any[])
      .map((r) => ({
        day: r.day, totalTokens: r.total_tokens,
        byBilling: (() => { try { return JSON.parse(r.by_billing); } catch { return {}; } })(),
        costLow: r.cost_low, costHigh: r.cost_high,
        ...(typeof r.used_tokens === 'number' ? { usedTokens: r.used_tokens } : {}),
      }))
      .reverse(); // oldest → newest for charting
  }

  /**
   * The usage trend of an account being deleted (HB-1742): only its own usage
   * view reads it. The machine's billing history is each agent's (readings,
   * cost days, practice runs) and stays.
   */
  forgetUsageSnapshots(ownerId: string): number {
    return this.db.prepare(`DELETE FROM usage_snapshots WHERE owner_id = ?`).run(ownerId).changes;
  }

  // ---- AI-source usage ---------------------------------------------------------
  usageCursor(agentId: string): { lastTs: string; lastOk?: string; lastLimited?: string; lastOkProfile?: string } | undefined {
    const r = this.db.prepare(`SELECT last_ts, last_ok, last_limited, last_ok_profile FROM usage_cursor WHERE agent_id = ?`).get(agentId) as
      { last_ts: string; last_ok: string | null; last_limited: string | null; last_ok_profile: string | null } | undefined;
    return r ? { lastTs: r.last_ts, lastOk: r.last_ok ?? undefined, lastLimited: r.last_limited ?? undefined, lastOkProfile: r.last_ok_profile ?? undefined } : undefined;
  }
  /**
   * The agent's newest success ON this source: one from before a switch is
   * not (#114). A success recorded before the source was kept counts (legacy),
   * unless `strict`: asked of a source the agent is no longer on, it could
   * have been any source's.
   */
  lastOkOn(agentId: string, profileId: string, strict = false): string | undefined {
    return lastOkFrom(this.usageCursor(agentId), profileId, strict);
  }
  setUsageCursor(agentId: string, lastTs: string, lastOk?: string, lastLimited?: string, profileId?: string): void {
    this.db.prepare(
      `INSERT INTO usage_cursor (agent_id, last_ts, last_ok, last_limited, last_ok_profile) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET last_ts = excluded.last_ts,
         last_ok_profile = CASE WHEN excluded.last_ok IS NULL THEN usage_cursor.last_ok_profile ELSE excluded.last_ok_profile END,
         last_ok = COALESCE(excluded.last_ok, usage_cursor.last_ok),
         last_limited = COALESCE(excluded.last_limited, usage_cursor.last_limited)`,
    ).run(agentId, lastTs, lastOk ?? null, lastLimited ?? null, lastOk ? profileId ?? null : null);
  }
  /**
   * Successful calls from the transcripts, as absolute counts: each slot
   * (and each hour, summed from its slots) from `fromSlot` on is set, not
   * added to, so a reading can be repeated. The first time for an agent
   * (`replaceAll`) its log-derived ok counts are cleared everywhere first:
   * those missed every call under a second.
   */
  setModelCallOk(agentId: string, profileId: string, okBySlot: Map<string, number>, fromSlot: string, replaceAll: boolean): void {
    const fromHour = fromSlot.slice(0, 13);
    const hours = new Map<string, number>();
    for (const [sl, n] of okBySlot) if (sl.slice(0, 13) >= fromHour) hours.set(sl.slice(0, 13), (hours.get(sl.slice(0, 13)) ?? 0) + n);
    const slotUp = this.db.prepare(`INSERT INTO model_call_slots (agent_id, profile_id, slot, ok) VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id, profile_id, slot) DO UPDATE SET ok = excluded.ok`);
    const hourUp = this.db.prepare(`INSERT INTO model_call_hours (agent_id, profile_id, hour, ok) VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id, profile_id, hour) DO UPDATE SET ok = excluded.ok`);
    let newest = fromSlot;
    this.db.transaction(() => {
      if (replaceAll) {
        this.db.prepare(`UPDATE model_call_slots SET ok = 0 WHERE agent_id = ?`).run(agentId);
        this.db.prepare(`UPDATE model_call_hours SET ok = 0 WHERE agent_id = ?`).run(agentId);
      } else {
        // Slots in the rewritten range that no longer have calls go to zero on this source.
        this.db.prepare(`UPDATE model_call_slots SET ok = 0 WHERE agent_id = ? AND profile_id = ? AND slot >= ?`).run(agentId, profileId, fromHour);
        this.db.prepare(`UPDATE model_call_hours SET ok = 0 WHERE agent_id = ? AND profile_id = ? AND hour >= ?`).run(agentId, profileId, fromHour);
      }
      for (const [sl, n] of okBySlot) if (sl >= fromHour) { slotUp.run(agentId, profileId, sl, n); if (sl > newest) newest = sl; }
      for (const [h, n] of hours) hourUp.run(agentId, profileId, h, n);
      this.db.prepare(`INSERT INTO usage_calls_through (agent_id, slot) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET slot = excluded.slot`).run(agentId, newest);
    })();
  }
  /** The newest slot an agent's transcript call counts were written through, if ever. */
  callsThrough(agentId: string): string | undefined {
    return (this.db.prepare(`SELECT slot FROM usage_calls_through WHERE agent_id = ?`).get(agentId) as { slot: string } | undefined)?.slot;
  }
  /** A success seen in the transcripts: the source is answering (moves last_ok forward only). */
  noteUsageOk(agentId: string, at: string, profileId?: string): void {
    this.db.prepare(`UPDATE usage_cursor SET last_ok = ?, last_ok_profile = ? WHERE agent_id = ? AND (last_ok IS NULL OR last_ok < ?)`).run(at, profileId ?? null, agentId, at);
  }
  addModelCallHours(agentId: string, profileId: string, buckets: Map<string, { ok: number; limited: number; failed: number }>): void {
    const up = this.db.prepare(
      `INSERT INTO model_call_hours (agent_id, profile_id, hour, ok, limited, failed) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, profile_id, hour) DO UPDATE SET
         ok = ok + excluded.ok, limited = limited + excluded.limited, failed = failed + excluded.failed`,
    );
    this.db.transaction(() => { for (const [h, b] of buckets) up.run(agentId, profileId, h, b.ok, b.limited, b.failed); })();
  }
  addModelCallSlots(agentId: string, profileId: string, buckets: Map<string, { ok: number; limited: number; failed: number }>): void {
    const up = this.db.prepare(
      `INSERT INTO model_call_slots (agent_id, profile_id, slot, ok, limited, failed) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, profile_id, slot) DO UPDATE SET
         ok = ok + excluded.ok, limited = limited + excluded.limited, failed = failed + excluded.failed`,
    );
    this.db.transaction(() => { for (const [sl, b] of buckets) up.run(agentId, profileId, sl, b.ok, b.limited, b.failed); })();
  }
  modelCallSlotsFor(profileId: string, fromSlot: string): Array<{ agentId: string; slot: string; ok: number; limited: number; failed: number }> {
    return (this.db.prepare(`SELECT agent_id, slot, ok, limited, failed FROM model_call_slots WHERE profile_id = ? AND slot >= ?`).all(profileId, fromSlot) as
      Array<{ agent_id: string; slot: string; ok: number; limited: number; failed: number }>).map((r) => ({ agentId: r.agent_id, slot: r.slot, ok: r.ok, limited: r.limited, failed: r.failed }));
  }
  /** Calls in five-minute slots for a set of agents (any source), from `fromSlot`. */
  modelCallSlotsForAgents(agentIds: Set<string>, fromSlot: string): Array<{ agentId: string; slot: string; ok: number; limited: number; failed: number }> {
    if (!agentIds.size) return [];
    return (this.db.prepare(`SELECT agent_id, slot, ok, limited, failed FROM model_call_slots WHERE slot >= ? AND agent_id IN (${[...agentIds].map(() => '?').join(',')})`).all(fromSlot, ...agentIds) as
      Array<{ agent_id: string; slot: string; ok: number; limited: number; failed: number }>).map((r) => ({ agentId: r.agent_id, slot: r.slot, ok: r.ok, limited: r.limited, failed: r.failed }));
  }
  /** Calls per hour for a set of agents (any source), from `fromHour`. */
  modelCallHoursForAgents(agentIds: Set<string>, fromHour: string): Array<{ agentId: string; hour: string; ok: number; limited: number; failed: number }> {
    if (!agentIds.size) return [];
    return (this.db.prepare(`SELECT agent_id, hour, ok, limited, failed FROM model_call_hours WHERE hour >= ? AND agent_id IN (${[...agentIds].map(() => '?').join(',')})`).all(fromHour, ...agentIds) as
      Array<{ agent_id: string; hour: string; ok: number; limited: number; failed: number }>).map((r) => ({ agentId: r.agent_id, hour: r.hour, ok: r.ok, limited: r.limited, failed: r.failed }));
  }
  modelCallHoursFor(profileId: string, fromHour: string): Array<{ agentId: string; hour: string; ok: number; limited: number; failed: number }> {
    return (this.db.prepare(`SELECT agent_id, hour, ok, limited, failed FROM model_call_hours WHERE profile_id = ? AND hour >= ?`).all(profileId, fromHour) as
      Array<{ agent_id: string; hour: string; ok: number; limited: number; failed: number }>).map((r) => ({ agentId: r.agent_id, hour: r.hour, ok: r.ok, limited: r.limited, failed: r.failed }));
  }
  /** This agent's refusals (429s) on a source after `afterIso`, oldest first — the health check's "refused since". */
  limitHitsForAgent(agentId: string, profileId: string, afterIso: string): string[] {
    return (this.db.prepare(`SELECT at FROM limit_hits WHERE agent_id = ? AND profile_id = ? AND at > ? ORDER BY at`).all(agentId, profileId, afterIso) as Array<{ at: string }>).map((r) => r.at);
  }
  /** The five-minute slots in which this agent's calls on a source failed (not refusals), after `afterSlot`, oldest first. */
  failedSlotsForAgent(agentId: string, profileId: string, afterSlot: string): string[] {
    return (this.db.prepare(`SELECT slot FROM model_call_slots WHERE agent_id = ? AND profile_id = ? AND failed > 0 AND slot > ? ORDER BY slot`).all(agentId, profileId, afterSlot) as Array<{ slot: string }>).map((r) => r.slot);
  }
  /** One refusal; `logKey` (docker's nanosecond stamp) keeps two in one millisecond apart, the same line read twice once. */
  addLimitHit(agentId: string, profileId: string, at: string, model: string, logKey = ''): void {
    this.db.prepare(`INSERT OR IGNORE INTO limit_hits (agent_id, profile_id, at, model, log_key) VALUES (?, ?, ?, ?, ?)`).run(agentId, profileId, at, model || null, logKey);
  }
  limitHitsFor(profileId: string, fromIso: string): Array<{ agentId: string; at: string; model?: string }> {
    return (this.db.prepare(`SELECT agent_id, at, model FROM limit_hits WHERE profile_id = ? AND at >= ? ORDER BY at`).all(profileId, fromIso) as
      Array<{ agent_id: string; at: string; model: string | null }>).map((r) => ({ agentId: r.agent_id, at: r.at, model: r.model ?? undefined }));
  }

  addTokenSample(agentId: string, profileId: string, at: string, total: number): void {
    this.db.prepare(`INSERT OR REPLACE INTO token_samples (agent_id, profile_id, at, total) VALUES (?, ?, ?, ?)`).run(agentId, profileId, at, total);
  }
  /** The oldest token reading of an agent, or of any agent: when measuring began. */
  firstTokenSample(agentId?: string): string | undefined {
    const r = (agentId
      ? this.db.prepare(`SELECT MIN(at) at FROM token_samples WHERE agent_id = ?`).get(agentId)
      : this.db.prepare(`SELECT MIN(at) at FROM token_samples`).get()) as { at: string | null } | undefined;
    return r?.at ?? undefined;
  }
  /** When token counting began for these agents, by source (their earliest sample on it). Every source in one read, as tokenIncreases. */
  firstTokenSampleAt(agentIds: Set<string>): Map<string, string> {
    if (!agentIds.size) return new Map();
    return new Map((this.db.prepare(`SELECT profile_id, MIN(at) AS at FROM token_samples WHERE profile_id IS NOT NULL AND agent_id IN (${[...agentIds].map(() => '?').join(',')}) GROUP BY profile_id`)
      .all(...agentIds) as Array<{ profile_id: string; at: string }>).map((r) => [r.profile_id, r.at]));
  }
  /** The newest reading before a time (a day's close, for a day snapshotted late). */
  latestTokenTotalBefore(agentId: string, beforeIso: string): number | undefined {
    const r = this.db.prepare(`SELECT total FROM token_samples WHERE agent_id = ? AND at < ? ORDER BY at DESC LIMIT 1`).get(agentId, beforeIso) as { total: number } | undefined;
    return r?.total;
  }
  /** The newest token counter reading for an agent, if any. */
  latestTokenTotal(agentId: string): number | undefined {
    const r = this.db.prepare(`SELECT total FROM token_samples WHERE agent_id = ? ORDER BY at DESC LIMIT 1`).get(agentId) as { total: number } | undefined;
    return r?.total;
  }
  /**
   * Tokens consumed per sample since `fromIso`, per agent: each sample's rise
   * over the previous one (a drop counts nothing: see tokenRise), stamped
   * with the sample's time and the previous one's (`prevAt`: the rise
   * happened somewhere between them) — what a usage chart bins by period.
   */
  tokenDeltas(agentIds: Set<string>, fromIso: string): Array<{ agentId: string; at: string; delta: number; prevAt: string; profileId?: string; practiceUsd?: number }> {
    if (!agentIds.size) return [];
    const rows = this.db.prepare(
      `SELECT agent_id, profile_id, at, total FROM token_samples WHERE agent_id IN (${[...agentIds].map(() => '?').join(',')})
         AND at >= ${BASELINE_AT}
       ORDER BY agent_id, at`,
    ).all(...agentIds, fromIso, fromIso, fromIso) as Array<{ agent_id: string; profile_id: string | null; at: string; total: number }>;
    const out: Array<{ agentId: string; at: string; delta: number; prevAt: string; profileId?: string; practiceUsd?: number }> = [];
    let prev: (typeof rows)[number] | undefined;
    for (const r of rows) {
      if (zeroAfterReading(prev, r)) continue;
      if (prev && prev.agent_id === r.agent_id && r.at >= fromIso) {
        const d = tokenRise(prev.total, r.total);
        // The source the reading was taken on: what those tokens were billed to.
        if (d > 0) out.push({ agentId: r.agent_id, at: r.at, delta: d, prevAt: prev.at, ...(r.profile_id ? { profileId: r.profile_id } : {}) });
      }
      prev = r;
    }
    // Its practice runs, which its transcripts do not hold (HB-0933): spent at the run's time, on its source,
    // with what it cost as priced when it ran (`practiceUsd`), call by call: not the transcripts' rate.
    const practice = this.practiceUsageFor(agentIds, fromIso);
    if (!practice.length) return out;
    for (const p of practice) {
      const d = p.input + p.output + p.cacheRead + p.cacheWrite;
      if (d > 0) out.push({ agentId: p.agentId, at: p.at, delta: d, prevAt: p.at, ...(p.profileId ? { profileId: p.profileId } : {}), practiceUsd: Math.max(0, p.usd || 0) });
    }
    return out.sort((x, y) => (x.agentId < y.agentId ? -1 : x.agentId > y.agentId ? 1 : x.at < y.at ? -1 : x.at > y.at ? 1 : 0));
  }
  /**
   * Tokens consumed since each of `froms`: for each, in the order given, by
   * source and then agent, the sum of the agent's counter increases on that
   * source. A drop counts nothing (see tokenRise). The samples are read once
   * for every source and window: read again for each, sixty agents on eight
   * sources held everybody for over a second whenever a home screen asked
   * (HB-2213).
   */
  tokenIncreases(froms: readonly string[], agentIds: Set<string>): Array<Map<string, Map<string, number>>> {
    const out = froms.map(() => new Map<string, Map<string, number>>());
    if (!agentIds.size || !froms.length) return out;
    const add = (profileId: string, agentId: string, at: string, tokens: number) => froms.forEach((from, i) => {
      if (at < from) return;
      const agents = out[i]!.get(profileId) ?? new Map<string, number>();
      out[i]!.set(profileId, agents.set(agentId, (agents.get(agentId) ?? 0) + tokens));
    });
    // From the oldest window's baseline. A later window's own (BASELINE_AT) is what `prev` holds at its first sample.
    const oldest = froms.reduce((a, b) => (b < a ? b : a));
    const rows = this.db.prepare(
      `SELECT agent_id, profile_id, at, total FROM token_samples WHERE agent_id IN (${[...agentIds].map(() => '?').join(',')})
         AND at >= ${BASELINE_AT}
       ORDER BY agent_id, at`,
    ).all(...agentIds, oldest, oldest, oldest) as Array<{ agent_id: string; profile_id: string | null; at: string; total: number }>;
    let prev: (typeof rows)[number] | undefined;
    for (const r of rows) {
      if (zeroAfterReading(prev, r)) continue;
      if (prev && prev.agent_id === r.agent_id && r.profile_id && prev.profile_id === r.profile_id) add(r.profile_id, r.agent_id, r.at, tokenRise(prev.total, r.total));
      prev = r;
    }
    // Its practice runs, on the source each ran on, which its transcripts do not hold (HB-0933): a plan's tokens, as the agent's own are.
    for (const p of this.practiceUsageFor(agentIds, oldest)) {
      const d = p.input + p.output + p.cacheRead + p.cacheWrite;
      if (d > 0 && p.profileId) add(p.profileId, p.agentId, p.at, d);
    }
    return out;
  }
  setAgentTokenRate(agentId: string, usdPerToken: number, partial: boolean, at: string): void {
    this.db.prepare(`INSERT INTO agent_token_rates (agent_id, usd_per_token, partial, at) VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET usd_per_token = excluded.usd_per_token, partial = excluded.partial, at = excluded.at`)
      .run(agentId, usdPerToken, partial ? 1 : 0, at);
  }
  agentTokenRate(agentId: string): { usdPerToken: number; partial: boolean } | undefined {
    const r = this.db.prepare(`SELECT usd_per_token, partial FROM agent_token_rates WHERE agent_id = ?`).get(agentId) as { usd_per_token: number; partial: number } | undefined;
    return r ? { usdPerToken: r.usd_per_token, partial: !!r.partial } : undefined;
  }
  /**
   * `changesBeforeIso`: the changes of source an agent ran on, kept as long
   * as the hour buckets its spend is charted from (HB-1180).
   *
   * Then a deleted source's tombstone goes once nothing it is read for is
   * left (formerAIProfile, HB-1179): no reading here (8 days), no change of
   * source from or to it (31 days), no practice run on it (100 days, pruned
   * with the cost days), and no agent not deleted that runs it (one
   * archived, or not rebuilt since its switch: tokenHealth.ts
   * runningModelOf). An agent's record of the source before its last
   * change is not one: the change is in applied_source_changes as long as
   * any hour it splits is charted. Never before `beforeIso`: kept at least
   * as long as the readings. Before, every tombstone was kept for ever.
   */
  pruneSourceUsage(beforeIso: string, changesBeforeIso = beforeIso): void {
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM model_call_hours WHERE hour < ?`).run(beforeIso.slice(0, 13));
      this.db.prepare(`DELETE FROM model_call_slots WHERE slot < ?`).run(beforeIso.slice(0, 16));
      this.db.prepare(`DELETE FROM limit_hits WHERE at < ?`).run(beforeIso);
      this.db.prepare(`DELETE FROM token_samples WHERE at < ?`).run(beforeIso);
      this.db.prepare(`DELETE FROM applied_source_changes WHERE at < ?`).run(changesBeforeIso);
      this.db.prepare(`DELETE FROM ai_profile_tombstones WHERE deleted_at < @before AND NOT ${tombstoneStillNamed()}`).run({ before: beforeIso });
    })();
  }

  /**
   * An agent's cost per day. `partialDay`: the day the read's window starts
   * in, which it saw only part of: kept at the larger of the two.
   * `unpriced`: that day's tokens on models with no known price.
   */
  setCostDays(agentId: string, days: Map<string, number>, partialDay?: string, unpriced?: Map<string, number>): void {
    const put = this.db.prepare(`INSERT INTO agent_cost_days (agent_id, day, usd, unpriced_tokens) VALUES (?, ?, ?, ?) ON CONFLICT(agent_id, day) DO UPDATE SET usd = excluded.usd, unpriced_tokens = excluded.unpriced_tokens`);
    const max = this.db.prepare(`INSERT INTO agent_cost_days (agent_id, day, usd, unpriced_tokens) VALUES (?, ?, ?, ?) ON CONFLICT(agent_id, day) DO UPDATE SET usd = MAX(usd, excluded.usd), unpriced_tokens = MAX(unpriced_tokens, excluded.unpriced_tokens)`);
    this.db.transaction(() => { for (const [day, usd] of days) (day === partialDay ? max : put).run(agentId, day, usd, unpriced?.get(day) ?? 0); })();
  }
  /**
   * Each agent's tokens over [fromDay, toDay] on models with no known price;
   * only agents that have any. Its practice runs' count too (HB-0933).
   */
  unpricedBetween(fromDay: string, toDay: string, agentIds?: string[]): Map<string, number> {
    const days = `(SELECT agent_id, day, unpriced_tokens FROM agent_cost_days UNION ALL SELECT agent_id, day, unpriced_tokens FROM practice_usage)`;
    const rows = (agentIds
      ? this.db.prepare(`SELECT agent_id, SUM(unpriced_tokens) AS tokens FROM ${days} WHERE day >= ? AND day <= ? AND agent_id IN (SELECT value FROM json_each(?)) GROUP BY agent_id HAVING tokens > 0`).all(fromDay, toDay, JSON.stringify(agentIds))
      : this.db.prepare(`SELECT agent_id, SUM(unpriced_tokens) AS tokens FROM ${days} WHERE day >= ? AND day <= ? GROUP BY agent_id HAVING tokens > 0`).all(fromDay, toDay)) as Array<{ agent_id: string; tokens: number }>;
    return new Map(rows.map((r) => [r.agent_id, r.tokens]));
  }
  /**
   * Each agent's spend over [fromDay, toDay] (inclusive "YYYY-MM-DD"); every
   * agent when agentIds is omitted. Its practice runs' count too: the
   * budgets' totals are these (HB-0933).
   */
  costBetween(fromDay: string, toDay: string, agentIds?: string[]): Map<string, number> {
    const days = `(SELECT agent_id, day, usd FROM agent_cost_days UNION ALL SELECT agent_id, day, usd FROM practice_usage)`;
    const rows = (agentIds
      ? this.db.prepare(`SELECT agent_id, SUM(usd) AS usd FROM ${days} WHERE day >= ? AND day <= ? AND agent_id IN (SELECT value FROM json_each(?)) GROUP BY agent_id`).all(fromDay, toDay, JSON.stringify(agentIds))
      : this.db.prepare(`SELECT agent_id, SUM(usd) AS usd FROM ${days} WHERE day >= ? AND day <= ? GROUP BY agent_id`).all(fromDay, toDay)) as Array<{ agent_id: string; usd: number }>;
    return new Map(rows.map((r) => [r.agent_id, r.usd]));
  }
  /**
   * When each of these agents came here from a copy (Restore, Import, a move
   * from another Hatchabot), ISO. Its transcripts came with it, and what they
   * tell from before that was used by the agent it was, here or on another
   * Hatchabot, and is counted there (HB-2169). Told by its import's journal
   * row, which is kept longer than the 30 days transcripts are read for. Not a
   * clone or an agent from a template, which bring no conversations; nor an
   * adopted agent, whose earlier use is counted nowhere else.
   */
  importedAt(agentIds: string[]): Map<string, string> {
    const rows = this.db.prepare(`SELECT id, created_at AS at FROM agents WHERE id IN (SELECT value FROM json_each(?)) AND julianday(created_at) IS NOT NULL AND EXISTS (
      SELECT 1 FROM operations o WHERE o.agent_id = agents.id AND o.kind = 'import' AND json_valid(o.params) AND json_extract(o.params, '$.template') IS NULL)`)
      .all(JSON.stringify(agentIds)) as Array<{ id: string; at: string }>;
    return new Map(rows.map((r) => [r.id, r.at]));
  }
  /** Cost days before `day` and web searches before `hour` go: an imported agent's, from before it came (releases before HB-2169 filed them). */
  dropUseBefore(agentId: string, day: string, hour: string): void {
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM agent_cost_days WHERE agent_id = ? AND day < ?`).run(agentId, day);
      this.db.prepare(`DELETE FROM search_hours WHERE agent_id = ? AND hour < ?`).run(agentId, hour);
    })();
  }
  /** Cost days, and practice runs, from before `beforeDay` go. */
  pruneCostDays(beforeDay: string): number {
    return this.db.prepare(`DELETE FROM agent_cost_days WHERE day < ?`).run(beforeDay).changes
      + this.db.prepare(`DELETE FROM practice_usage WHERE day < ?`).run(beforeDay).changes;
  }
  // ---- what skill practice spent (practice_usage, HB-0933) ----------------
  /** One practice run's calls, a row per model; a run written twice keeps its first. */
  addPracticeUsage(rows: PracticeUsageRow[]): void {
    const put = this.db.prepare(`INSERT OR IGNORE INTO practice_usage (agent_id, run, model, profile_id, at, day, skill, status, calls, input, output, cache_read, cache_write, usd, unpriced_tokens, refused, long_tokens,
      cache_write_1h, long_cache_write_1h)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.db.transaction(() => {
      for (const r of rows) put.run(r.agentId, r.run, r.model, r.profileId ?? null, r.at, r.day, r.skill, r.status, r.calls, r.input, r.output, r.cacheRead, r.cacheWrite, r.usd, r.unpricedTokens, r.refused ?? 0,
        r.long ? JSON.stringify([r.long.input, r.long.output, r.long.cacheRead, r.long.cacheWrite]) : null,
        // Its one-hour writes (HB-1984), counts no more than its writes: an older release reads none, every write at the 5-minute rate.
        oneHourWrites(r), r.long ? Math.min(oneHourWrites(r.long), oneHourWrites(r)) : 0);
    })();
  }
  /** Practice runs' rows for these agents from `fromIso` (every one kept, when omitted), oldest first. */
  practiceUsageFor(agentIds: Iterable<string>, fromIso = ''): PracticeUsageRow[] {
    const ids = [...agentIds];
    if (!ids.length) return [];
    return (this.db.prepare(`SELECT * FROM practice_usage WHERE at >= ? AND agent_id IN (SELECT value FROM json_each(?)) ORDER BY agent_id, at, run, model`).all(fromIso, JSON.stringify(ids)) as Array<{
      agent_id: string; run: string; model: string; profile_id: string | null; at: string; day: string; skill: string; status: string;
      calls: number; input: number; output: number; cache_read: number; cache_write: number; usd: number; unpriced_tokens: number; refused: number; long_tokens: string | null;
      cache_write_1h: number; long_cache_write_1h: number;
    }>).map((r) => {
      // Its one-hour writes (HB-1984): no more than its writes; its long calls' no more than theirs.
      const hour = oneHourWrites({ cacheWrite: r.cache_write, cacheWrite1h: r.cache_write_1h });
      const long = longTokens(r.long_tokens);
      const longHour = long ? Math.min(oneHourWrites({ cacheWrite: long.cacheWrite, cacheWrite1h: r.long_cache_write_1h }), hour) : 0;
      return { agentId: r.agent_id, run: r.run, model: r.model, ...(r.profile_id ? { profileId: r.profile_id } : {}), at: r.at, day: r.day, skill: r.skill, status: r.status,
        calls: r.calls, input: r.input, output: r.output, cacheRead: r.cache_read, cacheWrite: r.cache_write, ...(hour > 0 ? { cacheWrite1h: hour } : {}),
        usd: r.usd, unpricedTokens: r.unpriced_tokens, ...(r.refused > 0 ? { refused: r.refused } : {}),
        ...(long ? { long: { ...long, ...(longHour > 0 ? { cacheWrite1h: longHour } : {}) } } : {}) };
    });
  }

  openTokenIncident(i: TokenIncidentRow): void {
    this.db.prepare(`INSERT INTO token_incidents (id, agent_id, owner_id, kind, key, opened_at, updated_at, cleared_at, told_at, count, first_at, last_at, text, fix)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`)
      .run(i.id, i.agentId, i.ownerId, i.kind, i.key, i.openedAt, i.updatedAt, i.count, i.firstAt ?? null, i.lastAt ?? null, i.text, i.fix ?? null);
  }
  updateTokenIncident(id: string, p: { updatedAt: string; count: number; firstAt?: string; lastAt?: string; text: string; fix?: string }): void {
    this.db.prepare(`UPDATE token_incidents SET updated_at = ?, count = ?, first_at = ?, last_at = ?, text = ?, fix = ? WHERE id = ?`)
      .run(p.updatedAt, p.count, p.firstAt ?? null, p.lastAt ?? null, p.text, p.fix ?? null, id);
  }
  clearTokenIncident(id: string, at: string): void {
    this.db.prepare(`UPDATE token_incidents SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL`).run(at, id);
  }
  reopenTokenIncident(id: string): void {
    this.db.prepare(`UPDATE token_incidents SET cleared_at = NULL WHERE id = ?`).run(id);
  }
  markTokenIncidentTold(id: string, at: string): void {
    this.db.prepare(`UPDATE token_incidents SET told_at = ? WHERE id = ?`).run(at, id);
  }
  /** Newest first. open = only those not cleared; sinceIso = still open, or opened or cleared since. */
  listTokenIncidents(opts: { ownerId?: string; agentIds?: string[]; open?: boolean; sinceIso?: string; limit?: number } = {}): TokenIncidentRow[] {
    const where: string[] = []; const args: unknown[] = [];
    if (opts.ownerId) { where.push('owner_id = ?'); args.push(opts.ownerId); }
    if (opts.agentIds) { where.push('agent_id IN (SELECT value FROM json_each(?))'); args.push(JSON.stringify(opts.agentIds)); }
    if (opts.open) where.push('cleared_at IS NULL');
    if (opts.sinceIso) { where.push('(cleared_at IS NULL OR cleared_at >= ? OR opened_at >= ?)'); args.push(opts.sinceIso, opts.sinceIso); }
    const rows = this.db.prepare(`SELECT * FROM token_incidents ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY opened_at DESC LIMIT ?`)
      .all(...args, Math.min(Math.max(1, opts.limit ?? 200), 2000)) as any[];
    return rows.map(rowToIncident);
  }
  /** One incident by its id, open or cleared, however many came after it (HB-1004). */
  getTokenIncident(id: string): TokenIncidentRow | undefined {
    const r = this.db.prepare(`SELECT * FROM token_incidents WHERE id = ?`).get(id) as any;
    return r ? rowToIncident(r) : undefined;
  }
  /** Incidents told to this owner since a time (the watcher's hourly cap). */
  tokenIncidentsToldSince(ownerId: string, sinceIso: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM token_incidents WHERE owner_id = ? AND told_at >= ?`).get(ownerId, sinceIso) as { n: number }).n;
  }
  pruneTokenIncidents(beforeIso: string): number {
    return this.db.prepare(`DELETE FROM token_incidents WHERE cleared_at IS NOT NULL AND cleared_at < ?`).run(beforeIso).changes;
  }
  /** Every incident of an account being deleted (HB-1742): each about one of its agents, all deleted by then, in words only its owner read. */
  forgetOwnerIncidents(ownerId: string): number {
    return this.db.prepare(`DELETE FROM token_incidents WHERE owner_id = ?`).run(ownerId).changes;
  }
  /** A deleted account's spike warnings, its deleted agents' among them (they stay with a deleted agent: AGENT_CLEANUP). */
  forgetOwnerAlerts(ownerId: string): number {
    return this.db.prepare(`DELETE FROM usage_alerts WHERE owner_id = ?`).run(ownerId).changes;
  }
  addUsageAlert(a: { agentId: string; ownerId: string; at: string; tokens: number; usual: number; told: boolean; covered?: string }): void {
    this.db.prepare(`INSERT OR REPLACE INTO usage_alerts (agent_id, owner_id, at, tokens, usual, told, covered) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(a.agentId, a.ownerId, a.at, Math.round(a.tokens), Math.round(a.usual), a.told ? 1 : 0, a.covered ?? null);
  }
  /**
   * A warning that failed to send, or waited on a loop that ended untold,
   * reached its owner on a later try: told on its own, so no loop's message
   * covers it any more (HB-1006).
   */
  markUsageAlertTold(agentId: string, at: string): void {
    this.db.prepare(`UPDATE usage_alerts SET told = 1, covered = NULL WHERE agent_id = ? AND at = ?`).run(agentId, at);
  }
  /** Warnings at or after `sinceIso`, newest first; for one owner, or one agent. */
  usageAlertsSince(sinceIso: string, by: { ownerId?: string; agentId?: string; dismissed?: boolean }): Array<{ agentId: string; at: string; tokens: number; usual: number; told: boolean; covered?: string }> {
    const rows = this.db.prepare(
      `SELECT agent_id, at, tokens, usual, told, covered FROM usage_alerts WHERE at >= ? AND (? IS NULL OR owner_id = ?) AND (? IS NULL OR agent_id = ?) AND (? = 1 OR dismissed_at IS NULL) ORDER BY at DESC`,
    ).all(sinceIso, by.ownerId ?? null, by.ownerId ?? null, by.agentId ?? null, by.agentId ?? null, by.dismissed ? 1 : 0) as Array<{ agent_id: string; at: string; tokens: number; usual: number; told: number; covered: string | null }>;
    return rows.map((r) => ({ agentId: r.agent_id, at: r.at, tokens: r.tokens, usual: r.usual, told: !!r.told, ...(r.covered ? { covered: r.covered } : {}) }));
  }
  /** Clear spike warnings from view: one (agent and time), or every one of this owner's. Returns how many. */
  dismissUsageAlerts(ownerId: string, at: string, one?: { agentId: string; at: string }): number {
    return one
      ? this.db.prepare(`UPDATE usage_alerts SET dismissed_at = ? WHERE owner_id = ? AND agent_id = ? AND at = ? AND dismissed_at IS NULL`).run(at, ownerId, one.agentId, one.at).changes
      : this.db.prepare(`UPDATE usage_alerts SET dismissed_at = ? WHERE owner_id = ? AND dismissed_at IS NULL`).run(at, ownerId).changes;
  }

  // ---- instruction files near OpenClaw's limits (HB-0518) ------------------

  /**
   * Of the last stored token health per agent, only what says its instruction
   * files: their sizes, how they were counted, which have setup pending, the
   * limits set, and the OpenClaw that read them. What the agent list's alert
   * reads on every request, without the rest of each reading; a row that is
   * not JSON, or has no files, reads as none.
   */
  instructionSizes(agentIds: string[]): Map<string, InstructionSizes> {
    const out = new Map<string, InstructionSizes>();
    if (!agentIds.length) return out;
    const parts = ['files', 'ocv', 'fv', 'fover', 'pending', 'lim'] as const;
    const rows = this.db.prepare(`SELECT agent_id, at, ${parts.map((k) => `CASE WHEN json_valid(health) THEN json_extract(health, '$.${k}') END AS ${k}`).join(', ')}
      FROM agent_token_health WHERE agent_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(agentIds)) as Array<Record<string, unknown> & { agent_id: string; at: string }>;
    const parsed = (v: unknown): unknown => { try { return typeof v === 'string' ? JSON.parse(v) : undefined; } catch { return undefined; } };
    const record = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v : undefined);
    for (const r of rows) {
      const files = record(parsed(r.files));
      if (!files) continue;
      const fover = record(parsed(r.fover)), lim = record(parsed(r.lim)), pending = parsed(r.pending);
      out.set(r.agent_id, {
        files: files as InstructionSizes['files'], at: r.at,
        ...(typeof r.ocv === 'string' ? { ocv: r.ocv } : {}),
        ...(r.fv === 2 ? { fv: 2 as const } : {}),
        ...(fover ? { fover: fover as InstructionSizes['fover'] } : {}),
        ...(Array.isArray(pending) ? { pending: pending.filter((d): d is string => typeof d === 'string') } : {}),
        ...(lim ? { lim: lim as InstructionSizes['lim'] } : {}),
      });
    }
    return out;
  }
}

/** UsageStore.instructionSizes: a stored reading's instruction parts (TokenHealthRaw) and when it was read. */
export interface InstructionSizes {
  files: Record<string, Record<string, number>>;
  ocv?: string;
  fv?: 2;
  fover?: Record<string, string[]>;
  pending?: string[];
  lim?: Record<string, { max?: number; total?: number }>;
  at: string;
}
