/**
 * Slack and Discord: channels the owner sets up by creating an app on the
 * platform and pasting its credentials. No pool, no minting — so a much
 * leaner shape than ChannelProvisioner (docs/channels-slack-discord-design.md).
 *
 * A connector only TALKS TO THE PLATFORM to check what was pasted. Storing,
 * config and pairing are the orchestrator's.
 */

export type ConnectorKind = 'slack' | 'discord';

export interface ConnectorField {
  key: string;
  label: string;
  /** First-line shape check; `verify` is the real one. */
  pattern: RegExp;
  help: string;
}

export interface VerifiedChannel {
  /** Slack: the bot's user id. Discord: the application id. */
  accountId: string;
  /** "@Budget Tracker in Example Household" */
  displayName: string;
  /** Opens a direct message with the bot. */
  deepLink: string;
  /** Discord: adds the bot to a server. */
  addToServerUrl?: string;
  /** Stored on the channel row for display (team, servers, bot user id). */
  settings: Record<string, unknown>;
  /** False when only part of the room inventory could be read. */
  serversComplete?: boolean;
  /** Things that will stop it working, in plain words. */
  warnings: string[];
}

/** Keep the last known rooms on a partial or failed listing. On first connection,
 * even a partial listing gives the owner rooms they can choose. */
export function verifiedRoomSettings(verified: VerifiedChannel, saved: unknown): Record<string, unknown> {
  if (Array.isArray(saved) && (verified.settings.servers === undefined || (verified.serversComplete === false && saved.length))) {
    return { ...verified.settings, servers: saved };
  }
  return verified.settings;
}

export interface ChannelConnector {
  readonly kind: ConnectorKind;
  readonly label: string;
  readonly fields: ConnectorField[];
  verify(creds: Record<string, string>): Promise<VerifiedChannel>;
  /** The secret stored for the agent, from the verified fields. */
  secretValue(creds: Record<string, string>): string;
  /** The fields back out of a stored secret, so a re-check can run verify() without asking the owner to paste again. */
  credsFromSecret(secret: string): Record<string, string>;
  /**
   * Point the bot's name at the agent's, when the platform allows it. Best
   * effort by contract: a refusal comes back as `ok: false` with the reason
   * in plain words, never as a throw. `name` is what the bot is called now.
   */
  rename?(secret: string, name: string): Promise<RenameOutcome>;
  /**
   * One direct message from the bot to a person, sent from this machine (no
   * container needed — a farewell reaches people after the agent is gone).
   * True when the platform accepted it.
   */
  dm?(secret: string, userId: string, text: string, beforeSend?: () => boolean): Promise<boolean>;
}

export interface RenameOutcome {
  ok: boolean;
  /** The bot's name after the call (the new one, or the one it kept). */
  name?: string;
  /** Why not, in plain words. */
  note?: string;
}

/** A refusal the owner can act on. The message never contains a credential. */
export class ConnectorError extends Error {
  /** `busy`: the platform is rate-limiting or down — not a refused token, and not counted against the token-check throttle. */
  constructor(readonly userMessage: string, readonly busy = false) {
    super(userMessage);
    this.name = 'ConnectorError';
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Fixed-host JSON call: no redirects, 10-second limit, errors in plain words. */
export async function callJson(
  f: FetchLike,
  platform: string,
  url: string,
  init: RequestInit,
): Promise<{ status: number; body: any; headers: Headers }> {
  let res: Response;
  try {
    res = await f(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  } catch {
    // Busy: no answer is no judgement of the token, and is not counted
    // against the token-check allowance (HB-1155).
    throw new ConnectorError(`Couldn't reach ${platform}. Check this machine's internet connection and try again.`, true);
  }
  let body: any = undefined;
  try { body = await res.json(); } catch { /* not JSON: judged by status */ }
  return { status: res.status, body, headers: res.headers };
}

/** Trim and reject anything but printable, space-free text; never echoes the value. */
export function cleanField(creds: Record<string, string>, field: ConnectorField): string {
  const v = typeof creds[field.key] === 'string' ? creds[field.key]!.trim() : '';
  if (!v) throw new ConnectorError(`${field.label} is missing.`);
  if (!field.pattern.test(v)) throw new ConnectorError(`That doesn't look like a ${field.label.toLowerCase()}. ${field.help}`);
  return v;
}
