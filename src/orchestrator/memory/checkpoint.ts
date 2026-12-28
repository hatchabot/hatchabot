/**
 * A memory checkpoint: one turn in which the agent saves what is worth
 * keeping from its live conversation into its memory, before a rebuild that
 * resets the thread, before an archive, and when its owner asks; and whether
 * it wrote anything. (HB-1620: this was in lifecycle/provision.ts.)
 */
import { envSettings } from '../../config/envCatalog.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import { workspacePath } from '../files/snapshots.js';

/**
 * Have the agent write the live conversation's durable facts into MEMORY.md,
 * on the STILL-RUNNING old container, before a rebuild that will reset the
 * thread. This is OpenClaw's own "promote key facts, don't hoard transcripts"
 * model, fired at the one moment Hatchabot knows context is about to drop.
 *
 * Best-effort by contract: any failure (model down, timeout, CLI hiccup) is
 * logged and swallowed — a missed summary is a smaller harm than a blocked or
 * failed switch.
 */
export const CHECKPOINT_TIMEOUT_MS = envSettings.checkpointTimeoutMs.read();

/**
 * A fingerprint of what the agent has saved: MEMORY.md's content and the
 * names and sizes under memory/. Two readings around a checkpoint tell "it
 * wrote something" from "the turn merely ended" — a turn that exits 0 has
 * saved nothing if it found nothing worth saving (2026-09-30). One cheap
 * exec; undefined when it could not be read. A MEMORY.md that is no plain file
 * is left unread: a pipe held the read, and the rebuild waiting on it, for the
 * exec's whole minute (HB-2069).
 */
export async function memoryFingerprint(provider: RuntimeProvider, runtimeRef: string, slug: string): Promise<string | undefined> {
  const res = await provider.execShell(
    runtimeRef,
    `cd ${JSON.stringify(workspacePath(slug, '.'))} && { { [ ! -f MEMORY.md ] || cat MEMORY.md; } 2>/dev/null | sha256sum; find memory -type f -printf '%P %s\\n' 2>/dev/null | LC_ALL=C sort; } | sha256sum | cut -c1-64`,
  ).catch(() => undefined);
  const fp = res?.code === 0 ? res.stdout.trim() : '';
  return /^[0-9a-f]{64}$/.test(fp) ? fp : undefined;
}

export async function checkpointMemory(
  provider: RuntimeProvider,
  runtimeRef: string,
  slug: string,
  log: (event: string, detail: Record<string, unknown>) => void,
): Promise<{ ok: boolean; detail?: string; changed?: boolean }> {
  const prompt =
    'System note: please save anything from our recent conversation worth keeping — decisions, ' +
    'facts about the people you serve, ongoing tasks or context — into your memory (MEMORY.md, ' +
    'or today\'s file under memory/), so it survives if this chat is later reset. Only durable ' +
    'things; skip small talk. Reply with just DONE when saved.';
  try {
    // Bounded by the provider's own exec timeout (HATCHABOT_DOCKER_TIMEOUT_MS,
    // 60s default) — a summary is short; a model too slow to finish inside it
    // is one we'd rather abandon than let delay the rebuild.
    // A summary turn that writes memory can legitimately take >60s under load;
    // cutting it mid-turn leaves the container stopped on a broken turn (the
    // "interrupted by a gateway restart" notice). 3 minutes, its own budget.
    const before = await memoryFingerprint(provider, runtimeRef, slug);
    const res = await provider.exec(runtimeRef, ['agent', '--agent', slug, '-m', prompt], { timeoutMs: CHECKPOINT_TIMEOUT_MS });
    // The checkpoint IS an agent turn, so it needs the AI source to actually
    // run — an out-of-credits / expired / rate-limited source makes the turn
    // fail (non-zero), and the summary is NOT written. Report that instead of
    // pretending it saved, so callers can tell the user the truth.
    const ok = res.code === 0 && !res.timedOut;
    // Did it write anything? Unknown (undefined) when either reading failed.
    const after = ok && before ? await memoryFingerprint(provider, runtimeRef, slug) : undefined;
    const changed = before && after ? before !== after : undefined;
    log('memory.checkpointed', { slug, ok, changed, timedOut: !!res.timedOut, tail: (res.stdout || res.stderr).slice(-200) });
    return {
      ok,
      changed,
      detail: ok ? undefined
        : res.timedOut ? 'the AI source did not finish in time'
          : (res.stderr || res.stdout || 'the AI source could not complete the turn (out of credits, expired, or unreachable?)').trim().slice(-180),
    };
  } catch (err) {
    const detail = String((err as Error).message ?? err);
    log('memory.checkpoint_failed', { slug, error: detail });
    return { ok: false, detail };
  }
}
