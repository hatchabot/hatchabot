/**
 * Ask Telegram itself whether anyone else is polling this bot.
 *
 * Three-state on purpose: "couldn't reach Telegram" is not "nobody is polling",
 * and neither is "nobody answered in the split second we asked".
 *
 * This is the only authoritative answer: getUpdates replies 409 when another
 * process holds the poll, whatever manages that process. It matters most for
 * reuse, where the old instance is usually still running — and two pollers on
 * one token is not a clean failure, it is messages vanishing at random into
 * whichever copy won the race.
 *
 * No offset: that returns the waiting updates and confirms none of them. A
 * negative offset — what this used to send — tells Telegram to FORGET every
 * update before it, so a census or an inspect of a stopped or sleeping
 * agent's bot deleted the messages queued for it (night review, 2026-09-27).
 */
export type PollState = 'busy' | 'quiet' | 'unknown';

/** How long a look at a bot's poll may take (botPollState). A bot hand-over's post waits this before its token check (HB-1427). */
export const POLL_STATE_DEADLINE_MS = 5000;

/**
 * NOTE ON WHAT THIS CAN PROVE: 'quiet' is not 'safe'. Telegram answers 409 only
 * when a getUpdates call is in flight at that instant, so a poller resting
 * between long-polls is indistinguishable from no poller at all — verified
 * against a bot the running instance owned, which answered ok:true. Use this to
 * CONFIRM a conflict, never to clear one; `enabledInSource` is the deterministic
 * signal.
 */
export async function botPollState(
  botToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PollState> {
  try {
    const res = await fetchImpl(
      `https://api.telegram.org/bot${botToken}/getUpdates?limit=1&timeout=0`,
      { signal: AbortSignal.timeout(POLL_STATE_DEADLINE_MS) },
    );
    if (res.status === 409) return 'busy';
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error_code?: number };
    if (body.error_code === 409) return 'busy';
    return body.ok ? 'quiet' : 'unknown';
  } catch {
    return 'unknown';
  }
}
