/**
 * §5.3 / §7.5: channel abstraction from day one, even though only Telegram
 * ships. The orchestrator only ever sees this interface, so adding WhatsApp or
 * Signal later means writing one new ChannelProvisioner — not touching the
 * provisioning flow, the state machine, or the app.
 *
 * Note what is deliberately NOT in the interface: bot tokens, BotFather, or
 * anything Telegram-shaped. `provision` returns an opaque account id, a secret
 * ref, and a deep link, because that is the most any messenger needs to expose.
 */

export interface ChannelProvisionRequest {
  agentId: string;
  /** Human-facing agent name, used to derive a handle where the platform allows. */
  agentName: string;
  slug: string;
  /** The Hatchabot user creating the agent — pool leasing is scoped to their
   *  own bots plus shared house bots (a token belongs to whoever minted it). */
  ownerId?: string;
  /** Owner opted out of a pool bot for this agent — go straight to the manual
   *  (BotFather walkthrough) path even when the pool has bots. */
  skipPool?: boolean;
  /** The owner's choice (Settings → Messaging → Telegram): lease only bots they parked themselves, never a shared house bot. */
  ownBotsOnly?: boolean;
  keepPasteUntilCommit?: boolean;
  /** Keep a pasted credential private to this attempt until its channel row commits. */
  stageSecret?: (base: string, value: string) => Promise<StagedChannelSecret>;
  /** Bots not to hand out, even as this agent's existing lease: Change bot must get a different one. */
  exclude?: string[];
}

export interface StagedChannelSecret {
  ref: string;
  finish(): Promise<void>;
}

export interface ProvisionedChannel {
  /** A pool result requires the exact lease to still exist when consumed. */
  poolLease?: boolean;
  /** Only a pasted credential needs a handoff. A lease already has a pool row. */
  manualWrite?: StagedChannelSecret & { submission: string; holdForRetry(): Promise<void>; consume(): Promise<void> };
  /** Platform account identifier. Telegram: the bot username. */
  accountId: string;
  /** SecretStore ref holding whatever credential the runtime needs. */
  secretRef: string;
  /** Link the app shows the user: "tap here and say hi". */
  deepLink: string;
}

/**
 * Some channels cannot be provisioned without a human step (see
 * telegramManual.ts). Those throw ChannelSetupRequired, which the orchestrator
 * surfaces to the app as a resumable prompt rather than a hard failure.
 */
export class ChannelSetupRequired extends Error {
  constructor(
    readonly instructions: string,
    readonly resumeToken: string,
  ) {
    super('Channel requires a user-supplied credential before provisioning');
    this.name = 'ChannelSetupRequired';
  }
}

/** Why an identity is being given up, and on whose behalf. */
export interface ReleaseOptions {
  /** The caller retires this credential with its channel row. Legacy standalone
   * releases still clean up the original handle key themselves. */
  rowSecretRef?: string;
  /**
   * Why it goes. `swapped` and `moved` send no farewell: a swap has already
   * told its members where to go, and a moved bot is live elsewhere (the
   * "removed" notice went out through a bot answering on the peer). `moved`
   * also leaves the idle name alone — the bot still serves the agent there.
   * `setup-failed`: the rollback of a setup that can be retried. Nothing is over
   * for the people on the agent, so no farewell; a pasted token is kept for
   * the Retry (HB-0412, HB-0414).
   */
  reason?: 'deleted' | 'archived' | 'detached' | 'swapped' | 'moved' | 'setup-failed';
  agentId?: string;
}

export interface ChannelProvisioner {
  readonly kind: 'telegram';

  /** Mint or lease a messaging identity for this agent. Idempotent per agent. */
  provision(req: ChannelProvisionRequest): Promise<ProvisionedChannel>;

  /**
   * Release the identity. Called on rollback, on agent deletion, and on
   * archive. `opts` shapes the goodbye the departing members get: what they're
   * told differs sharply between "this agent is gone" and "this agent is
   * parked and may return under a different bot", and `agentId` names whose
   * members to tell when the row isn't leased (a pasted token parked in the
   * pool moments earlier has no lease to look up).
   */
  release(accountId: string, opts?: ReleaseOptions): Promise<void>;

  /** Forget a submitted-but-refused identity for this agent, if the
   *  implementation holds one pending: at once in memory; settles once the
   *  copy on disk is gone (never rejects). */
  discardPending?(agentId: string): Promise<void> | void;

  /** Clear the accepted submission if that exact paste is still waiting. */
  consumeSubmission?(agentId: string, submission: string): Promise<void>;
  /** Whether a pasted token waits for this agent's setup (memory only; see loadHeld). */
  waitingFor?(agentId: string): Promise<boolean>;

  /** At boot: read the tokens held on disk for these agents into memory, once. */
  loadHeld?(agentIds: string[]): void;

  /** The bot's name, when the token waiting for this agent is this very one. */
  heldBot?(agentId: string, token: string): Promise<string | undefined>;

  /**
   * Re-apply the agent's name to a bot we manage, if this provisioner manages
   * it. Renaming is best-effort at lease time (Telegram limits it), so the
   * rebuild path calls this to heal a bot left wearing the wrong name.
   * Implementations must ignore identities they don't own — a hand-minted bot
   * belongs to the person who created it.
   */
  syncDisplayName?(accountId: string, agentName: string): Promise<void>;

  /**
   * Push the member allowlist to the platform where the platform itself can
   * enforce it. For Telegram this is a no-op — enforcement lives in the agent's
   * config (§12.4) — but WhatsApp/Signal may differ.
   */
  syncAllowlist?(accountId: string, channelUserIds: string[]): Promise<void>;
}
