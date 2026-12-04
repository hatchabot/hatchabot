/**
 * The memory re-index a build owes once it changed the agent's memory
 * search engine, kept in the store until it has run, and the check that an
 * index is complete. (HB-1620: this was in lifecycle/provision.ts.)
 */
import type { Store } from '../../store/store.js';
import { needsPortHeal } from '../../openclaw/configWriter.js';
import type { Agent } from '../../domain/types.js';
import type { ProvisionDeps } from './provisionDeps.js';
import type { EmbedDecision } from './runtimeSpec.js';

/** The decision recordApplied kept for the re-index step, or undefined (none kept, or not one this release wrote). */
function embedToIndex(store: Store, agentId: string): EmbedDecision | undefined {
  const kept = store.agentHold(agentId, 'embed-reindex');
  if (!kept) return undefined;
  try {
    const d = JSON.parse(kept) as Partial<EmbedDecision> | null;
    const mode = (m: unknown): m is 'baked' | 'shared' => m === 'baked' || m === 'shared';
    if (!d || !mode(d.used) || !mode(d.before)) return undefined;
    return { used: d.used, before: d.before, ...(typeof d.openclawVersion === 'string' ? { openclawVersion: d.openclawVersion } : {}) };
  } catch { return undefined; }
}

/** Per agent: how many session files a forced index still left unindexed. */
const sessionsGapAfterForce = new Map<string, number>();

/** The counts `openclaw memory status` prints: the total line and, under
 *  "By source", one `memory · a/b files` / `sessions · a/b files` line each. */
export function memoryIndexCounts(text: string): { total?: [number, number]; memory?: [number, number]; sessions?: [number, number] } {
  const out: { total?: [number, number]; memory?: [number, number]; sessions?: [number, number] } = {};
  const t = /Indexed:\s*(\d+)\s*\/\s*(\d+)/i.exec(text);
  if (t) out.total = [Number(t[1]), Number(t[2])];
  for (const src of ['memory', 'sessions'] as const) {
    const m = new RegExp(`^\\s*${src}\\s*[·:\\-]\\s*(\\d+)\\s*/\\s*(\\d+)`, 'im').exec(text);
    if (m) out[src] = [Number(m[1]), Number(m[2])];
  }
  return out;
}

/**
 * Whether a 2026.8+ index needs a forced pass. Judged per source (review,
 * 2026-09-29): the total line always counts the live session transcript,
 * which OpenClaw indexes on its own schedule, so "3/4" was forcing a full
 * re-embed on every rebuild. Memory files must all be in; sessions may trail
 * by the active transcript (or by what the last forced pass left behind).
 * Only an old OpenClaw without per-source lines falls back to the total.
 */
export function memoryIndexIncomplete(text: string, tolerateSessions = 0): boolean {
  const c = memoryIndexCounts(text);
  if (c.memory || c.sessions) {
    if (c.memory && c.memory[0] < c.memory[1]) return true;
    return !!c.sessions && c.sessions[1] - c.sessions[0] > Math.max(1, tolerateSessions);
  }
  return !!c.total && c.total[0] < c.total[1];
}

/**
 * Changing the memory-search engine changes OpenClaw's index identity: vector
 * search pauses until the index is rebuilt, and it does not rebuild itself.
 * After a build that switched (either way), rebuild it — minutes, in the
 * container, with a warning on the agent if it fails, never a failed build.
 */
export async function reindexMemoryIfSwitched(
  deps: ProvisionDeps,
  agentId: string,
  runtimeRef: string,
  log: (event: string, detail: Record<string, unknown>) => void,
): Promise<void> {
  const { store } = deps;
  // Kept until this step has ended (the index is whole, was rebuilt, or its
  // failure is on the agent's record): cut off by a restart, the resumed
  // build finds it here and runs the step again.
  const kept = store.agentHold(agentId, 'embed-reindex');
  const d = embedToIndex(store, agentId);
  const agent = store.getAgent(agentId);
  try {
    if (d && agent) await reindexMemory(deps, agent, d, runtimeRef, log);
  } finally {
    // Only the one it began with: a build accepted meanwhile kept its own.
    if (kept !== undefined) { try { store.clearAgentHold(agentId, 'embed-reindex', kept); } catch { /* the database closed under it: kept, and run again */ } }
  }
}

async function reindexMemory(
  deps: ProvisionDeps,
  agent: Agent,
  d: EmbedDecision,
  runtimeRef: string,
  log: (event: string, detail: Record<string, unknown>) => void,
): Promise<void> {
  const { store, provider } = deps;
  const agentId = agent.id;
  // Only a SWITCH re-indexes — plus a shared agent whose index was never
  // confirmed. A baked agent with no record is simply how every agent has
  // always been; treating that as "never indexed" forced a fleet-wide
  // re-index on the next Rebuild all (27th audit).
  const switched = d.used !== d.before;
  const sharedUnconfirmed = d.used === 'shared' && !agent.embedIndexedAt;
  // On 2026.8+ the memory store itself moved (sessions are indexed too): an
  // agent carried over from 2026.7 comes up with a partial index ("7/10
  // files") until one forced pass (To Do Agent, 2026-09-24). Ask first, so
  // a routine rebuild on 2026.9 costs one status call, not a re-index.
  let incomplete = false;
  if (!switched && !sharedUnconfirmed && needsPortHeal(d.openclawVersion)) {
    const st = await provider.exec(runtimeRef, ['memory', 'status', '--agent', agent.slug], { timeoutMs: 120_000 })
      .catch((err) => ({ code: -1, stdout: '', stderr: String(err) }));
    incomplete = memoryIndexIncomplete(`${st.stdout}\n${st.stderr}`, sessionsGapAfterForce.get(agentId) ?? 0);
  }
  if (!switched && !sharedUnconfirmed && !incomplete) return;
  log('memory.reindex', { agentId, engine: d.used, was: d.before, ...(incomplete ? { why: 'index incomplete' } : {}) });
  const index = () => provider.exec(runtimeRef, ['memory', 'index', '--force', '--agent', agent.slug], { timeoutMs: 10 * 60_000 })
    .catch((err) => ({ code: -1, stdout: '', stderr: String(err) }));
  let res = await index();
  if (res.code !== 0) {
    // A shared engine restarting under load answers 502 for a few seconds
    // (2026-09-23): one more try after a pause, before it counts as failed.
    log('memory.reindex_retry', { agentId });
    await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(15_000);
    res = await index();
  }
  if (res.code !== 0) {
    const error = `memory index failed: ${(res.stderr || res.stdout).trim().slice(-300)}`;
    store.setAgentEmbedIndex(agentId, null, error);
    log('memory.reindex_failed', { agentId, error });
    return;
  }
  // Ask OpenClaw itself whether the provider answers; a bad door address or key shows here.
  const status = await provider.exec(runtimeRef, ['memory', 'status', '--deep', '--agent', agent.slug], { timeoutMs: 120_000 })
    .catch((err) => ({ code: -1, stdout: '', stderr: String(err) }));
  const text = `${status.stdout}\n${status.stderr}`;
  // What OpenClaw prints when the provider answers: "Embeddings: ready".
  const ready = status.code === 0 && /embeddings:\s*ready/i.test(text);
  // What a forced pass could not close (transcripts OpenClaw skips or has not
  // reached yet) is not a reason to force it again next rebuild.
  const after = memoryIndexCounts(text).sessions;
  if (after) sessionsGapAfterForce.set(agentId, Math.max(0, after[1] - after[0]));
  store.setAgentEmbedIndex(agentId, ready ? new Date().toISOString() : null, ready ? null : `memory search not ready: ${text.trim().slice(-300)}`);
  log(ready ? 'memory.reindexed' : 'memory.reindex_not_ready', { agentId, engine: d.used });
}
