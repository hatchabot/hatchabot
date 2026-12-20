import { currentShutdown } from '../util/appShutdown.js';
/**
 * Telling the owner on Telegram that something is waiting.
 *
 * The retired Telegram management bot's one real advantage was the push: it
 * messaged your phone when a change needed confirming. The management agent's
 * own bot can carry that instead — Hatchabot sends through its token directly
 * (sendMessage is stateless, so it never competes with the agent's gateway for
 * updates the way a second poller would).
 *
 * Deliberately one-way: the message says what is waiting and where to confirm
 * it. Nothing is ever approved from Telegram by this path — the card is still
 * pressed in the app, by someone signed in.
 */

export interface OpsPushDeps {
  /** The management agent's bot token, or undefined when it has no bot. */
  botToken(ownerId: string): Promise<string | undefined>;
  /** Where to send: the owner's own Telegram id on that agent. */
  chatId(ownerId: string): string | undefined;
  /** Where the owner opens Hatchabot (shown as a link). */
  appUrl?(): string | undefined;
  /** A DM through the manager's Discord bot to the owner, when it has one and the owner is linked there. */
  sendDiscord?(ownerId: string, text: string, beforeSend?: () => boolean): Promise<boolean>;
  /** Whether that Discord DM has anywhere to go (the manager has a Discord bot and the owner is linked there). */
  discordLinked?(ownerId: string): boolean;
  /** A DM through the manager's Slack app to its linked owner. */
  sendSlack?(ownerId: string, text: string, beforeSend?: () => boolean): Promise<boolean>;
  slackLinked?(ownerId: string): boolean;
  /** How many pushes an owner may get per hour (a flood of knocks must not become a flood of pushes). */
  perHour?: number;
  fetchImpl?: typeof fetch;
  log?(event: string, detail: Record<string, unknown>): void;
}

/** Telegram refuses a message over 4096 characters: the whole message, tail included, stays under this. */
const MAX = 4000;

/** At most `n` characters, never ending on half of a surrogate pair. */
function cut(text: string, n: number): string {
  if (text.length <= n) return text;
  if (n <= 1) return '';
  const end = Math.max(0, n - 1);
  const code = text.charCodeAt(end - 1);
  return `${text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end)}…`;
}

/**
 * The message: headline, detail, then the fixed tail. The tail (where to
 * confirm) is never cut; the headline and detail share what is left, the
 * headline first. Capping each part alone let two long parts add up to
 * more than Telegram takes, and the push was refused.
 */
export function pushText(headline: string, detail: string | undefined, tail: string[]): string {
  const sep = '\n\n';
  const end = tail.filter(Boolean);
  let room = MAX - end.reduce((n, t) => n + t.length + sep.length, 0);
  const head = cut(headline.trim(), Math.max(0, room));
  room -= head.length + sep.length;
  const more = detail?.trim() && room > 1 ? cut(detail.trim(), room) : '';
  return [head, more, ...end].filter(Boolean).join(sep);
}

export interface OpsPush {
  /** Fire-and-forget; resolves false when there was nowhere to send. */
  /** `note`: something to know, with nothing to confirm. `tail`: the last line in place of the app's address (a link of its own). */
  /** `beforeSend`: revalidate/claim a notification after credential waits, immediately before handing it to the transport. */
  waiting(ownerId: string, headline: string, detail?: string, opts?: { note?: boolean; tail?: string; destination?: 'telegram' | 'slack'; onLimited?: () => void; beforeSend?: () => boolean }): Promise<boolean>;
}

/**
 * Which of these are new, forgetting the ones that are gone. Used by the
 * "someone is knocking" sweep: a request already announced must not be
 * announced again on the next pass, and a request that was denied and comes
 * back is news again. Mutates `seen` — it is the caller's memory.
 */
export function unannounced(seen: Set<string>, current: readonly string[]): string[] {
  const live = new Set(current);
  for (const key of seen) if (!live.has(key)) seen.delete(key);
  const fresh = current.filter((key) => !seen.has(key));
  for (const key of fresh) seen.add(key);
  return fresh;
}

/**
 * At most `perHour` pushes per owner per hour; the one that crosses the line
 * is replaced by a single "and more" note, the rest are dropped until the
 * hour turns. Anyone can knock at a bot that allows knocks, and each knock
 * used to be a message to the owner's phone (2026-09-25).
 */
export class PushBudget {
  #sent = new Map<string, number[]>();
  constructor(readonly perHour = 6, readonly now: () => number = Date.now) {}
  /** 'send' | 'last' (send, but say it is the last for a while) | 'drop'. `t`: when, which `giveBack` names. */
  take(ownerId: string, t = this.now()): 'send' | 'last' | 'drop' {
    const recent = (this.#sent.get(ownerId) ?? []).filter((x) => t - x < 3_600_000);
    if (recent.length >= this.perHour) { this.#sent.set(ownerId, recent); return 'drop'; }
    recent.push(t); this.#sent.set(ownerId, recent);
    return recent.length === this.perHour ? 'last' : 'send';
  }
  /**
   * Give back the slot `take` gave at `at`: its push was called off before
   * anything was sent (HB-0938). The newest was given back, which is another
   * push's when one was taken while this one waited, and the hour then ended
   * by this one's older time, too soon (HB-0938 review).
   */
  giveBack(ownerId: string, at: number): void {
    const recent = this.#sent.get(ownerId);
    const i = recent?.lastIndexOf(at) ?? -1;
    if (i >= 0) recent!.splice(i, 1);
  }
}

export function createOpsPush(deps: OpsPushDeps): OpsPush {
  const budget = new PushBudget(deps.perHour ?? 6);
  return {
    async waiting(ownerId, headline, detail, opts) {
      // Its callers fire and forget: a store that fails here must not end the process.
      try {
        const chatId = opts?.destination === 'slack' ? undefined : deps.chatId(ownerId);
        const token = chatId ? await deps.botToken(ownerId).catch(() => undefined) : undefined;
        // Nowhere to push to: not counted, so an owner with no manager bot does
        // not have their hour spent on pushes that could never be sent.
        const discord = opts?.destination !== 'slack' && deps.sendDiscord && deps.discordLinked?.(ownerId) !== false;
        const slack = opts?.destination !== 'telegram' && deps.sendSlack && deps.slackLinked?.(ownerId) !== false;
        if (!token && !discord && !slack) return false;
        const at = budget.now();
        const slot = budget.take(ownerId, at);
        if (slot === 'drop') {
          opts?.onLimited?.();
          deps.log?.('ops.push', { ok: false, error: 'hourly push limit; more is waiting in the app' });
          return false;
        }
        // A push its caller calls off at the last check sends nothing, so it
        // gives its slot back: six of them used the hour, and the next real
        // one was dropped (HB-0938).
        let calledOff = false;
        const deadline = currentShutdown()?.deadlineSignal;
        const beforeSend = (deadline || opts?.beforeSend) && (() => {
          const go = !deadline?.aborted && (opts?.beforeSend?.() ?? true);
          if (!go && !calledOff) { calledOff = true; budget.giveBack(ownerId, at); }
          return go;
        });
        const where = deps.appUrl?.();
        const text = pushText(headline, detail, [
          slot === 'last' ? 'That is the last of these for this hour — anything more waits in the app.' : '',
          opts?.tail !== undefined ? opts.tail
            : opts?.note ? (where ? `Hatchabot: ${where}` : '') : where ? `Confirm it in Hatchabot: ${where}` : 'Confirm it in the Hatchabot app.',
        ]);
        if (token && deps.chatId(ownerId) === chatId) {
          if (beforeSend && !beforeSend()) return false;
          const send = deps.fetchImpl ?? fetch;
          const res = await send(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            // No link preview and no parse mode: the text is not ours to trust as
            // markup (an agent's summary can contain anything).
            body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
            signal: AbortSignal.timeout(8000),
          });
          const body = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
          deps.log?.('ops.push', { ok: body.ok === true, ...(body.ok === true ? {} : { error: String(body.description ?? res.status).slice(0, 160) }) });
          if (body.ok === true) return true;
          if (body.ok !== false && !(res.status >= 400 && res.status < 500)) return false; // Receipt unknown.
        }
        for (const [kind, send] of [['discord', discord && deps.sendDiscord], ['slack', slack && deps.sendSlack]] as const) {
          if (!send) continue;
          const ok = await send(ownerId, text, beforeSend);
          if (calledOff) return false;
          deps.log?.('ops.push', { ok, via: kind, ...(ok ? {} : { error: `no ${kind} to carry it` }) });
          if (ok) return true;
        }
        return false;
      } catch (err) {
        deps.log?.('ops.push', { ok: false, error: String((err as Error)?.message ?? err).slice(0, 160) });
        return false;
      }
    },
  };
}
