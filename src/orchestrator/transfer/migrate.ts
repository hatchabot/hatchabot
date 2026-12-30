import { redactConsoleIdentities } from '../../domain/consoleIdentityShape.js';
import { envSettings } from '../../config/envCatalog.js';
import { requireSettledClass } from '../coordination/classDetach.js';
import { runningVersionForMove } from '../machines/buildInputs.js';
import { moveCrossesDown, versionBehind } from '../../openclaw/compatibility.js';
export { versionBehind } from '../../openclaw/compatibility.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';
import { isOfferedMoveId, MOVE_RETENTION_MS, type MoveReceiptStore, type MoveState } from '../../store/moveReceiptStore.js';
import { requireSettledMemberAccess, exportAgent, exportImage, type ExportManifest, importProfile, retryBusyWrite, TransferError } from './transfer.js';
import { existsSync } from 'node:fs';
import type { ProvisionDeps } from '../provisioning/provisionDeps.js';
import { botStayed } from '../coordination/dockerHold.js';
import { stopAndConfirm, UnconfirmedStop } from '../coordination/quiesce.js';
import { retireChatSecrets } from '../../store/chatSecrets.js';
import { briefCause } from '../../domain/redact.js';
import { AgentBusyError, whileBusy } from '../coordination/busy.js';
import { accountEmails, namedAccounts } from '../google/carriedAccounts.js';
import { beginOperation, currentBootId, handleFor, recordUnexpectedOperationError, rethrowIfCrash, stepReached, type OpHandle } from '../coordination/operations.js';
import { randomUUID } from 'node:crypto';
import { pinnedPeerFetch, type PeerFetch, type PeerRequestInit } from '../../util/peerAddress.js';

/**
 * Move an agent to another Hatchabot installation in one action.
 *
 * The hard constraint is that a Telegram bot token may only be polled by ONE
 * runtime — two live copies flip-flop messages between them. So the order is
 * chosen so that at every instant the agent is running on at most one side:
 *
 *   1. preflight   — ask if the destination would accept and request a one-use move id
 *   2. export      — snapshots and STOPS the source (now nobody is polling)
 *   3. import      — destination provisions and starts (now it is the only one)
 *   4. verify      — destination reports RUNNING, or we undo
 *
 * When the destination definitely refuses, or confirms nothing landed, the
 * source is restarted and the destination has already rolled itself back —
 * so a failed migration leaves exactly the state you began with. When the
 * answer is lost (a dropped connection, a proxy's 502/503/504, any 5xx) and
 * the destination can't confirm either way, the source stays STOPPED: a
 * second live poller is the one outcome that can't be undone. The source is deliberately left STOPPED
 * rather than deleted: an automatic delete would make a wrong migration
 * unrecoverable, and the archive is not kept.
 */

export interface Peer {
  id: string;
  name: string;
  url: string;
  secretRef: string;
}

export interface MigrateDeps extends ProvisionDeps {
  secrets: SecretStore;
  /** How the other server is called: pinnedPeerFetch unless a test stubs it. */
  peerFetch?: PeerFetch;
  /**
   * What a Start runs once it is up (the after-start's startHooksFor), for
   * an agent an undone move started here again: its waiting app install
   * among it (HB-1756).
   */
  afterStart: (agentId: string) => void;
  /**
   * A rebuild of the agent pending, in flight here or kept queued in its
   * record (the rebuild queue's rebuildPending): the move does not begin
   * under it, as a move to another machine does not (HB-0489).
   */
  rebuildWaiting?: () => boolean;
}

export class MigrateError extends Error {
  readonly userMessage: string;
  constructor(
    message: string,
    /** The destination's source of the agent's vendor, when it would pass one over: the owner may move onto it. */
    readonly sourceChoice?: SourceChoice,
  ) {
    super(redactConsoleIdentities(message));
    this.userMessage = this.message;
    this.name = 'MigrateError';
  }
}

/** A source on the destination a move may name instead of the one it would get. */
export interface SourceChoice {
  id: string;
  name: string;
  vendor: string;
  model: string;
}

export interface PreflightAnswer {
  /** A destination-issued id whose unused offer proves the first delivery has never been admitted. */
  moveId?: string;
  /** The account authenticated by the peer token on this destination. */
  ownerId?: string;
  ok: boolean;
  /** Why not, in words the owner can act on. */
  reasons: string[];
  /** Machine-readable tags for refusals the owner may want to override, and for what the move's outcome should name. */
  warnings?: string[];
  /**
   * Since HB-1999: an agent arrives here with none of its folders, those this
   * machine has listed on its Data tab for its owner to add. Absent from an
   * older release, which mounts them (and refuses a move with one missing).
   */
  listsFolders?: true;
  /** The agent's folders this machine does not have (at most 8): the move goes on, and its outcome names them. */
  missingFolders?: string[];
  /** What the destination would use, so the owner can sanity-check it. */
  hostName?: string;
  aiProfileName?: string;
  aiModel?: string;
  /**
   * When the agent would land on a source of another vendor while this server
   * has one of its own vendor: that one, so the owner can move it onto it
   * (the move names it as `aiProfileId`, the restore as `?aiProfileId=`).
   */
  sourceChoice?: SourceChoice;
}

/** Explain both ways to finish a move whose requested image cannot be used. */
export function moveImageRefusal(destination: string, image: string | undefined, decision: { has?: unknown; problem?: string }, sourceState?: string): string {
  const head = decision.has === 'same' ? `${destination} has the image ${image} but won't pin this agent to it for this move`
    : decision.has === 'other' ? `${destination} has another image named ${image} and won't build this one over it for this move`
      : `${destination} doesn't have the image ${image} and won't build it for this move`;
  const why = decision.has === 'same' ? "only that server's owner can pin an agent to a particular image"
    : decision.problem || "only that server's owner may build images there";
  return `${head} (${why}). ${sourceState ? sourceState + '. ' : ''}` +
    "Move it on that server's default image (CLI: --drop-pin), or Download a copy and import it there as its owner.";
}

/**
 * Preview acceptance. A sender about to export also requests a one-use move id. Every reason
 * here is a failure the import would otherwise hit halfway through.
 */
export function preflight(
  store: Store,
  ownerId: string,
  req: {
    offerMove?: boolean;
    slug: string;
    accountId: string;
    vendor?: string;
    sharedPaths?: string[];
    image?: ExportManifest['image'];
    imageChoice?: 'build' | 'drop';
    /** The SOURCE's runtime-image OpenClaw version, for skew detection. */
    openclawVersion?: string;
    /** A source here the owner chose for the agent (SourceChoice), instead of the one the import would pick. */
    aiProfileId?: string;
  },
  /** Facts about THIS box the route supplies (async to gather, so not read here). */
  local: { openclawVersion?: string; selectedImage?: string } = {},
): PreflightAnswer {
  const reasons: string[] = [];

  // The import's own rule, per owner (importAgent; the unique index): another
  // account's agent with this slug collides with nothing (HB-0421).
  if (store.listAllActiveAgents().some((a) => a.slug === req.slug && a.ownerId === ownerId)) {
    reasons.push(`An agent with id "${req.slug}" already lives here.`);
  }

  // A volume written by a newer OpenClaw landing on an older runtime is the
  // documented hazard (the config schema moves between releases) — refuse the
  // DOWNGRADE direction; same-or-newer here is fine. Only when both sides
  // actually know their version: absence must not block a move.
  if (
    req.openclawVersion &&
    local.openclawVersion &&
    (moveCrossesDown(req.openclawVersion, local.openclawVersion) || versionBehind(local.openclawVersion, req.openclawVersion))
  ) {
    reasons.push(
      `This server's runtime image is OpenClaw ${local.openclawVersion}, older than the agent's ` +
        `${req.openclawVersion} — its config may not load there. ` +
        (local.selectedImage ? `Update ${local.selectedImage} or choose a compatible image for the agent before retrying the move.`
          : "Upgrade that server's default image first (hatchabot upgrade-image)."),
    );
  }
  if (store.findAgentUsingAccount(req.accountId)) {
    reasons.push(`Bot @${req.accountId} is already wired to an agent here.`);
  } else if (store.telegramPoolHas(req.accountId)) {
    reasons.push(`Bot @${req.accountId} is a spare bot in this machine's pool; remove it from the pool first.`);
  }

  const hosts = store.listHosts(ownerId);
  const host = hosts.find((h) => h.kind === 'local') ?? hosts[0];
  if (!host) reasons.push('No host is configured here to run it.');

  // The source the import itself will pick (importProfile), so the preview
  // names what the agent would actually run on (and bill). This used to pick
  // its own way — a vendor match first — and promised a source the import
  // then passed over for the ⭐ Default (audit #001). A source the owner chose
  // (the move's "Move onto …") is the one the restore is told to use.
  const visible = store.listAIProfiles(ownerId);
  const chosen = req.aiProfileId ? visible.find((p) => p.id === req.aiProfileId) : undefined;
  if (req.aiProfileId && !chosen) reasons.push('The AI source chosen for it is not on this server any more.');
  const profile = req.aiProfileId ? chosen : importProfile(store, ownerId, req.vendor);
  if (!profile && !req.aiProfileId) reasons.push('No AI source is configured here.');

  // A vendor mismatch is not a collision, but it IS a surprise: an agent
  // running on a local model would silently start billing an API, and one on
  // a subscription would need a credential this machine may not have. Refuse,
  // and let the owner set up a matching source or accept the change knowingly.
  // Judged on the source the import would use, not on whether one exists.
  const warnings: string[] = [];
  let sourceChoice: SourceChoice | undefined;
  if (profile && req.vendor && profile.vendor !== req.vendor) {
    const passedOver = chosen ? undefined : visible.find((p) => p.vendor === req.vendor);
    if (passedOver) sourceChoice = { id: passedOver.id, name: passedOver.name, vendor: passedOver.vendor, model: passedOver.model };
    const detail = chosen
      ? `it runs on "${req.vendor}", and the source chosen for it here, ${chosen.name}, is ` +
        `${chosen.vendor}/${chosen.model}.`
      : passedOver
      ? `it runs on "${req.vendor}", and an agent arriving here goes on ` +
        `${profile.defaultSource ? 'the ⭐ Default source' : 'your own source'}, ${profile.name} ` +
        `(${profile.vendor}/${profile.model}), not ${passedOver.name}. Move it onto ${passedOver.name} instead.`
      : req.vendor === 'local'
        ? `it runs on a local model, and this machine has no local model server configured — ` +
          `it would fall back to ${profile.name} (${profile.model}).`
        : `it runs on "${req.vendor}", and this machine only offers ${profile.name} ` +
          `(${profile.vendor}/${profile.model}).`;
    reasons.push(`No matching AI source: ${detail}`);
    warnings.push('vendor-mismatch');
  }

  // Folder shares are host paths, and since HB-1999 an agent arrives with
  // none of them: those here are listed on its Data tab for its owner to
  // add, and those not here are named in the move's outcome on the machine it
  // left (missingFolders), so a missing one no longer stops the move.
  const missingPaths = (req.sharedPaths ?? []).filter((p) => !existsSync(p));
  if (missingPaths.length) warnings.push('missing-shared-paths');

  return {
    ok: reasons.length === 0,
    ...(req.offerMove && reasons.length === 0 ? { moveId: store.moveReceipts.offerMove(ownerId) } : {}),
    ownerId,
    reasons,
    warnings,
    listsFolders: true,
    ...(missingPaths.length ? { missingFolders: missingPaths.slice(0, 8).map((p) => p.slice(0, 512)) } : {}),
    hostName: host?.name,
    aiProfileName: profile?.name,
    aiModel: profile?.model,
    ...(sourceChoice ? { sourceChoice } : {}),
  };
}

export function isMoveSourceId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

/** The other server's sourceChoice, as far as it is one: shown to the owner and sent back, so bounded. */
function sourceChoiceFrom(v: unknown): SourceChoice | undefined {
  const c = v as Partial<SourceChoice> | undefined;
  const ok = (x: unknown, max: number) => typeof x === 'string' && x.length > 0 && x.length <= max;
  return c && isMoveSourceId(c.id) && ok(c.name, 120) && ok(c.vendor, 32) && ok(c.model, 120)
    ? { id: c.id, name: c.name!, vendor: c.vendor!, model: c.model! }
    : undefined;
}

async function peerFetch(
  deps: Pick<MigrateDeps, 'secrets' | 'peerFetch'>,
  peer: Peer,
  path: string,
  init: PeerRequestInit,
): Promise<Response> {
  const token = await deps.secrets.get(peer.secretRef);
  // Pinned and redirect-refusing: the registration check judged the URL's
  // text, not what its name resolves to now or where a redirect points.
  return (deps.peerFetch ?? pinnedPeerFetch)(`${peer.url.replace(/\/$/, '')}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
}

/** Even the peer's agent list is bounded. Count bytes as they arrive, before parsing any proof. */
async function readPeerJson(res: Response, controller: AbortController) {
  if (!res.body) return undefined;
  const reader = res.body.getReader();
  const { signal } = controller;
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  try {
    let bytes = 0;
    let text = '';
    const decoder = new TextDecoder();
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return signal.aborted ? undefined : JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > 1024 * 1024) {
        controller.abort(new Error('The destination reply exceeds 1 MiB.'));
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return undefined;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/** Bound the wait for both headers and JSON, even if the transport ignores abort. */
async function boundedPeerJson(
  deps: Pick<MigrateDeps, 'secrets' | 'peerFetch'>, peer: Peer, path: string, init: PeerRequestInit, deadlineMs = 20_000,
) {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('The destination did not finish answering before its deadline.');
      controller.abort(error);
      reject(error);
    }, deadlineMs);
  });
  try {
    const reply = peerFetch(deps, peer, path, { ...init, signal: controller.signal })
      .then(async res => {
        // Only a restore uses the destination's refusal body. Release an
        // unsuccessful poll at its headers, including a legacy peer's 404.
        if (!res.ok && init.method !== 'POST') {
          controller.abort();
          return { res, body: undefined };
        }
        return { res, body: await readPeerJson(res, controller) };
      });
    return await Promise.race([reply, expired]);
  } finally { clearTimeout(timer); }
}

/** Five minutes for import plus the time to send the actual archive at the configured rate. */
function postRestore(deps: MigrateDeps, peer: Peer, path: string, headers: Record<string, string>, archive: Uint8Array) {
  const rate = envSettings.moveUploadKiBPerSecond.read();
  const deadlineMs = 5 * 60_000 + Math.ceil(archive.byteLength * 1000 / (rate * 1024));
  return boundedPeerJson(deps, peer, path, { method: 'POST', headers, body: archive }, deadlineMs);
}

/**
 * The header a move's restore request carries: an id the destination records
 * from the request's first moment (receiveMove), so the mover can later ask
 * about THAT import (GET /v1/moves/:id) instead of reading the agent list.
 * The list says nothing until the import has made its agent row, which comes
 * after it has looked at the image — so an empty list was taken for "it rolled
 * back" while the import was still on its way to RUNNING (issue #19, 2026-10-09).
 */
export const MOVE_HEADER = 'x-hatchabot-move';
export const MOVE_OWNER_HEADER = 'x-hatchabot-move-owner';

/** A move id as the header or route may carry it. */
export function moveIdFrom(v: unknown): string | undefined {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(v) ? v : undefined;
}

export type { MoveState };

export class ClosedMoveError extends Error {
  constructor() { super('This move ID cannot accept this delivery. Keep your copy on the source server.'); }
}

export type ReceiveMoveStore = { moveReceipts: Pick<MoveReceiptStore,
  'insertMoveReceipt' | 'linkMoveOperation' | 'attachMoveOperation' | 'finishMoveLease'> };
export type MoveStateStore = { moveReceipts: Pick<MoveReceiptStore, 'moveState'> };

/** Admission precedes every wait. Each callback carries the reservation and
 * request it belongs to. Only an ordinary restore can import without a lease. */
export function receiveMove(store: ReceiveMoveStore, moveHeader: unknown, ownerId: string) {
  const moveId = moveIdFrom(moveHeader);
  if (moveHeader !== undefined && !moveId) throw new ClosedMoveError();
  const receipts = store.moveReceipts;
  const lease = moveId ? receipts.insertMoveReceipt({ id: moveId, ownerId, bootId: currentBootId() }) : undefined;
  if (lease === 'closed') {
    throw new ClosedMoveError();
  }
  let mine: string | undefined;
  let attached = false;
  const link = (opId: string) => {
    if (!lease || mine === opId) return;
    if (receipts.linkMoveOperation(lease, opId)) mine = opId;
  };
  return {
    // Roll back the agent and operation together if this delivery has lost its lease.
    recordOperation: (opId: string) => {
      link(opId);
      if (lease && mine !== opId) throw new TransferError('This move reservation expired. Keep your copy on the source server.');
    },
    operation: (opId: string) => {
      link(opId);
      if (lease && mine === opId) attached = receipts.attachMoveOperation(lease, opId);
    },
    finished: async (outcome?: 'landed' | 'failed') => {
      if (!lease) return;
      return retryBusyWrite(() => receipts.finishMoveLease(lease, mine ?? null, attached, outcome));
    },
  };
}

export function moveState(store: MoveStateStore, moveId: string, ownerId: string, cancelMissing = false): MoveState {
  return store.moveReceipts.moveState(moveId, ownerId, cancelMissing);
}

interface MoveClosure {
  move: string;
  ownerId: string;
  closedUntil: number;
  bootId: string;
  monotonicDeadline: number;
}

function closureForMove(proof: MoveClosure | undefined, p: MigrateParams): proof is MoveClosure {
  return !!proof && !!p.destinationOwnerId && proof.ownerId === p.destinationOwnerId && proof.move === p.moveId;
}

// Keep a margin for dispatch. A saved monotonic deadline belongs to one process.
function currentClosure(proof: MoveClosure): boolean {
  return proof.bootId === currentBootId() && performance.now() + 1000 < proof.monotonicDeadline
    && Date.now() + 1000 < proof.closedUntil;
}

/** Source side: ask the destination about our move. undefined: no answer; 'unsupported': an older Hatchabot. */
async function askAboutMove(
  deps: Pick<MigrateDeps, 'secrets' | 'peerFetch'>,
  peer: Peer,
  moveId: string,
  ownerId?: string,
  cancel = false,
): Promise<Exclude<MoveState, 'failed'> | MoveClosure | 'unsupported' | 'mismatch' | undefined> {
  try {
    const askedAt = Date.now();
    const started = performance.now();
    const { res, body } = await boundedPeerJson(deps, peer, `/v1/moves/${encodeURIComponent(moveId)}`, {
      method: cancel ? 'DELETE' : 'GET',
      ...(ownerId ? { headers: { [MOVE_OWNER_HEADER]: ownerId } } : {}),
    });
    // The route answers every id it is asked about, so a 404 is a server without it.
    if (res.status === 404) return 'unsupported';
    if (!res.ok) return undefined;
    const answer = body as { move?: unknown; ownerId?: unknown; state?: unknown; closedForMs?: unknown };
    if (answer?.state === 'landed' && ((answer.move !== undefined && answer.move !== moveId)
      || (ownerId !== undefined && answer.ownerId !== undefined && answer.ownerId !== ownerId))) return 'mismatch';
    const matches = !!ownerId && answer?.move === moveId && answer.ownerId === ownerId;
    if ((cancel || answer?.state === 'failed') && !matches) return 'unknown';
    if (answer?.state === 'failed') {
      // Count retention from before the request, on the source clock. The
      // machines can disagree about the time and the reply can be delayed.
      const duration = answer.closedForMs;
      if (typeof duration !== 'number' || !(duration > 0 && duration <= MOVE_RETENTION_MS)) return 'unknown';
      const closedUntil = askedAt + duration;
      if (closedUntil <= Date.now() || started + duration <= performance.now()) return 'unknown';
      return { move: moveId, ownerId: ownerId!, closedUntil, bootId: currentBootId(), monotonicDeadline: started + duration };
    }
    const state = answer?.state;
    return state === 'running' || state === 'landed' || state === 'unknown' ? state : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Did the agent actually arrive at the destination? Consulted only when the
 * import call itself did not establish that the agent landed. Three-state on purpose, like
 * botPollState: "couldn't ask" must never read as "it isn't there".
 *
 * With a move id the destination answers about that import itself
 * (moveState): landed → yes, failed → no, running → wait. Its agent list is
 * the fallback. A running row must match the slug, destination account and
 * Telegram bot. After the last unknown poll and an empty search, ask the
 * destination to close the move. Its reply decides which side won admission.
 */
export async function destinationHasAgent(
  deps: Pick<MigrateDeps, 'secrets' | 'sleep' | 'peerFetch'>,
  peer: Peer,
  slug: string,
  attempts = 12,
  moveId?: string,
  move?: Pick<MigrateParams, 'destinationOwnerId' | 'accountId' | 'refusal'>,
): Promise<'yes' | MoveClosure | 'unknown' | 'running'> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let absentPolls = 0;
  let active = false;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(15_000);
    const told = moveId ? await askAboutMove(deps, peer, moveId, move?.destinationOwnerId) : 'unsupported';
    if (told === 'mismatch') return 'unknown';
    if (told === 'landed') return 'yes';
    if (typeof told === 'object') return told;
    // Its import still under way: the receipt decides, not the list. A slug
    // RUNNING there may be another agent made meanwhile, and was taken for
    // this one's arrival (audit #091).
    if (told === 'running') { active = true; continue; }
    // Otherwise its list too (an older Hatchabot, an id it never got, no answer).
    let agents: Array<{ slug: string; state?: string; ownerId?: string; botUsername?: string }>;
    try {
      // Bounded: a server that is down must not hold the question (or a
      // restart's recovery) for a whole TCP timeout.
      const { res, body } = await boundedPeerJson(deps, peer, '/v1/agents', { method: 'GET' });
      if (!res.ok) continue;
      agents = body as typeof agents;
    } catch {
      continue;
    }
    if (!Array.isArray(agents) || agents.some((a) => typeof a?.slug !== 'string')) continue;
    let possibleMatch = false;
    for (const a of agents) {
      if (a.slug !== slug) continue;
      const bot = typeof a.botUsername === 'string' && a.botUsername.toLowerCase();
      if (move?.destinationOwnerId && move.accountId && typeof a.ownerId === 'string' && a.ownerId && bot) {
        const own = a.ownerId === move.destinationOwnerId;
        const sameBot = bot === move.accountId.toLowerCase();
        if (own && sameBot && a.state === 'RUNNING') return 'yes';
        // An admission refusal can precede reservation. This shared row
        // belongs to a different owner and uses a different bot.
        if (move.refusal && !own && !sameBot) continue;
      }
      possibleMatch = true;
    }
    if (possibleMatch) continue;
    if (told === 'unknown' && moveId && move?.destinationOwnerId && (++absentPolls >= 2 || attempts === 1)) {
      const final = await askAboutMove(deps, peer, moveId, move.destinationOwnerId, true);
      if (typeof final === 'object') return final;
      if (final === 'landed') return 'yes';
      if (final !== 'running') return 'unknown';
      active = true;
    }
  }
  return active ? 'running' : 'unknown';
}

/**
 * A worded refusal from the restore route, its auth or its body parser.
 * Timeouts (including a proxy's JSON 408 or 499) do not give a reliable
 * reason for this delivery's failure.
 */
const REFUSAL_STATUSES = new Set([400, 401, 403, 404, 409, 413, 415, 422, 429]);

/** A refusal of one request. Only reconciliation can say whether another delivery landed. */
export function isDefiniteRefusal(
  status: number,
  body: unknown,
): body is { error: string; code?: string; problem?: string; has?: unknown } {
  return (
    REFUSAL_STATUSES.has(status) &&
    typeof body === 'object' &&
    body !== null &&
    typeof (body as { error?: unknown }).error === 'string'
  );
}

export interface MigrateResult {
  movedTo: string;
  remoteAgentId: string;
  /** The source is left stopped, not deleted — deleting it is the owner's call. */
  sourceState: string;
  /** The operation that recorded it (GET /v1/operations/:id). */
  operation?: string;
}

export interface MigrateOptions {
  machineOwner?: boolean;
  allowDroppedPin?: boolean;
  /** A source on the destination to run on (its preflight's sourceChoice), instead of the one its import picks. */
  aiProfileId?: string;
  requestedBy?: string;
  onOperation?: (id: string) => void;
}

export async function migrateAgent(
  deps: MigrateDeps,
  agentId: string,
  peer: Peer,
  opts: MigrateOptions = {},
): Promise<MigrateResult> {
  // Busy for the whole move: between export stopping the source and the
  // tombstone landing, the agent looks like an ordinary STOPPED agent — a
  // Start, Rebuild or Delete in that window boots or purges the copy whose
  // bot is about to belong elsewhere. (Routes check isBusy; this also stops
  // reconcile from judging the stopped source mid-move.) The operation's row
  // (operations.ts) keeps that true across a restart.
  return whileBusy(agentId, 'migrate', () => migrateAgentInner(deps, agentId, peer, opts));
}

/** What a move to another Hatchabot records, and what a restart needs. Never a secret. */
interface MigrateParams {
  peerId: string;
  peerName: string;
  ownerId: string;
  slug: string;
  accountId: string;
  wasRunning: boolean;
  runtimeRef: string;
  slept?: { at: string; mark?: number };
  /**
   * Its downloaded-copy mark before the move's own export set it. Undone, no
   * copy went anywhere, so its bot is parked as usual; a file the owner
   * downloaded earlier stays marked (HB-0413). Absent on an older release's move.
   */
  exportedBefore?: string | null;
  /**
   * Sent with the restore (MOVE_HEADER) so the other server can be asked
   * about this import itself. Absent on a move begun before 2026-10-09: that
   * one was never announced, so only its agent list can be read.
   */
  moveId?: string;
  destinationOwnerId?: string;
  /** Older peers can reuse a pruned id. Only this process can bound the age of that delivery. */
  legacySend?: { bootId: string; started: number };
  /** A 404 during preflight, before any restore was sent. */
  noReceipts?: boolean;
  /** The destination's worded refusal, kept across a restart or another poll. */
  refusal?: string;
  undoAuthority?: MoveClosure | 'isolated';
  /**
   * Its Telegram bot, a shared house one, is not in what is sent (transfer.ts
   * `mayCopyBot`), nor in a copy made since it last ran: it stays this
   * machine's (HB-2132). Absent on an older
   * release's move, whose bot counts as gone with the agent.
   */
  botStays?: boolean;
  /**
   * Its folders when it left, and those the destination said it does not
   * have (its preflight's missingFolders): what a move that arrived says of
   * them on this machine (HB-1999). Absent on an older release's move.
   */
  folders?: { count: number; missing: string[] };
  /** The addresses of its Google accounts when it left (HB-2135). Absent on an older release's move. */
  google?: string[];
  /** What else of it was not sent, in words (transfer.ts, leftOutWords). Absent on an older release's move. */
  leftOut?: string[];
}

/**
 * What a move that arrived says, on the machine it left, of its Google
 * accounts (HB-2135): the destination attaches those its owner has connected
 * there. `answer` is its restore answer, which lists the others; an older
 * Hatchabot's has no list, and attached none. After a restart here there is
 * no answer to read.
 */
function googleWords(peerName: string, p: MigrateParams, answer?: { googleToAttach?: unknown }): string {
  const list = answer?.googleToAttach;
  const left = Array.isArray(list) ? list.filter((email): email is string => typeof email === 'string') : p.google ?? [];
  if (!left.length) return '';
  const one = left.length === 1;
  return answer
    ? ` Its ${namedAccounts(left)} ${one ? 'is' : 'are'} not attached to it on ${peerName}: connect ${one ? 'it' : 'each'} there if it is not yet, then attach it on the agent's Data tab (Connections).`
    : ` Check on ${peerName}, on its Data tab (Connections), that its ${namedAccounts(left)} ${one ? 'is' : 'are'} attached.`;
}

/**
 * What a move that arrived says, on the machine it left, of its folders
 * (HB-1999): it arrives with none, so those the destination has wait on its
 * Data tab there, and those it does not have are named. `waiting` is the
 * destination's own list (its restore answer's foldersAsked) when there is
 * one; else (a restart's resume) the folders it left with, less those the
 * destination said it does not have. Nothing for a destination from before,
 * which mounts them.
 */
function foldersWords(peerName: string, p: MigrateParams, waiting?: number): string {
  if (!p.folders) return '';
  const missing = p.folders.missing;
  const n = waiting ?? Math.max(0, p.folders.count - missing.length);
  const words: string[] = [];
  if (n) words.push(`${n} of its folders ${n === 1 ? 'waits' : 'wait'} on ${peerName}: add ${n === 1 ? 'it' : 'them'} on its Data tab there.`);
  if (missing.length) {
    const named: string[] = [];
    let used = 0;
    for (const m of missing) {
      if (used + m.length > 160) break;
      named.push(m);
      used += m.length + 2;
    }
    const more = missing.length - named.length;
    const which = named.length ? ` (${named.join(', ')}${more ? `, and ${more} more` : ''})` : '';
    words.push(`${missing.length} ${n ? '' : 'of its folders '}${missing.length === 1 ? 'is' : 'are'} not on ${peerName}${which}.`);
  }
  return words.length ? ` ${words.join(' ')}` : '';
}

/** What of the agent stayed on this machine, that a copy leaves out (HB-2133). */
const leftOutHere = (p: MigrateParams): string => (p.leftOut?.length ? ` Not sent with it: ${p.leftOut.join('; ')}.` : '');

function peerDetail(p: MigrateParams): string {
  return (p.refusal ? ` ${p.peerName} said: ${p.refusal}` : '') +
    (p.noReceipts ? ` ${p.peerName} does not support move receipts.` : '');
}

/** Put the source back as it was found: asleep again, or started if it ran. */
async function undoSource(
  deps: MigrateDeps,
  agentId: string,
  p: MigrateParams,
  why: string, op: OpHandle, authority?: MigrateParams['undoAuthority'], peer?: Peer,
): Promise<boolean | 'pending'> {
  const { store, provider } = deps;
  const log = deps.log ?? (() => {});
  const row = op.get();
  // The source was already verified running and handed back to its owner.
  // A later Stop or export belongs to them, even if the outcome write failed.
  if (row.params.undoStart === 'handed-off') return true;
  if (authority) op.step(row.step ?? 'undo-source', { undoAuthority: authority });
  log('migrate.rolled_back', { agentId, why: redactConsoleIdentities(why) });

  // Unknown is recoverable, including a start whose reply or verification was lost.
  const pending = () => {
    store.updateOperation(op.id, { status: 'interrupted' });
    return 'pending' as const;
  };
  const observe = () => provider.status(p.runtimeRef).catch((err: unknown) => { rethrowIfCrash(err); return { phase: 'unknown' as const }; });
  let status = p.wasRunning && row.params.undoStart !== 'pending' ? await observe() : undefined;
  if (status?.phase === 'stopped') op.step(row.step ?? 'undo-source', { undoStart: 'requested' });

  // SQLite can wait for its write lock. Check both after persisting the intent
  // and after persisting a replacement receipt, immediately before dispatch.
  if (typeof authority === 'object' && !currentClosure(authority)) {
    const fresh = peer && await askAboutMove(deps, peer, authority.move, authority.ownerId, true);
    if (typeof fresh === 'object') {
      op.step(row.step ?? 'undo-source', { undoAuthority: fresh });
    }
    if (typeof fresh !== 'object' || !currentClosure(fresh)) {
      if (fresh !== 'running' && fresh !== 'landed' && row.recovery?.actions.some(a => a.action === 'delivery-blocked')) {
        holdForBlockedDelivery(op, p.peerName, !!peer);
        return 'pending';
      }
      op.hold(`This copy stays stopped because ${p.peerName} could not confirm cancellation with enough time to restart here. ${checkDestination(p.peerName)}`, unsettledChoices(p.peerName, !!peer));
      return 'pending';
    }
  }
  if (typeof authority === 'object' && !isOfferedMoveId(p.moveId)) {
    const sent = p.legacySend;
    const elapsed = sent?.bootId === currentBootId() ? performance.now() - sent.started : NaN;
    if (!(elapsed >= 0 && elapsed < MOVE_RETENTION_MS)) {
      holdForBlockedDelivery(op, p.peerName, !!peer);
      return 'pending';
    }
  }
  if (!p.wasRunning) {
    if (p.slept && store.getAgent(agentId)?.state === 'STOPPED') store.setHibernated(agentId, p.slept.at, p.slept.mark);
    if (p.exportedBefore !== undefined) store.setAgentExportedAt(agentId, p.exportedBefore);
    return true;
  }
  if (status) {
    if (status.phase === 'stopped') {
      await provider.start(p.runtimeRef).catch((err: unknown) => { rethrowIfCrash(err); });
      status = await observe();
    }
    if (status.phase === 'unknown' || status.phase === 'starting') return pending();
    if (status.phase !== 'running') {
      log('migrate.restart_failed', { agentId, phase: status.phase });
      if (p.exportedBefore !== undefined) store.setAgentExportedAt(agentId, p.exportedBefore);
      store.markNotStarted(agentId, 'A move to another Hatchabot was undone, and it did not start again here. Press Start, or Rebuild if it will not start.');
      return false;
    }
    store.transact(() => {
      if (p.exportedBefore !== undefined) store.setAgentExportedAt(agentId, p.exportedBefore);
      if (store.getAgent(agentId)?.state !== 'RUNNING') store.setAgentState(agentId, 'RUNNING');
      op.step(row.step ?? 'undo-source', { undoStart: 'pending' });
    }, 'immediate');
  }
  // afterStart consumes the handoff synchronously. A crash before dispatch leaves
  // it pending. A later Stop supersedes the handoff and is never reversed.
  if (store.getAgent(agentId)?.state === 'RUNNING') deps.afterStart(agentId);
  op.step(row.step ?? 'undo-source', { undoStart: 'handed-off' });
  return true;
}

/**
 * A shared house bot did not go with a member's agent, so it goes back to the
 * pool with its token, as at a Detach, for the next agent here (HB-2132): it
 * was taken out, token and all, as one that had. This copy's container still
 * has the token, so only once that is confirmed stopped, and its next start
 * (Runs here again) is a rebuild without Telegram, owed before the bot goes.
 * Not done, the bot stays this copy's, and Delete gives it back
 * (dockerHold.ts `botStayed`). Safe to run twice. Returns what the move says.
 */
async function giveBotBack(deps: MigrateDeps, agentId: string, accountId: string): Promise<string> {
  const { store, secrets } = deps;
  const stays = ` Its Telegram bot @${accountId} is shared on this machine and stayed here`;
  const row = store.getChannelForAgent(agentId);
  if (row?.accountId !== accountId) return `${stays}, back in the pool.`;
  try {
    const pool = (deps.channel as { pool?: { owns(u: string): boolean } }).pool;
    if (!pool?.owns(accountId)) throw new Error('it is not in the pool');
    await stopAndConfirm(deps.provider, store.getAgent(agentId)!.runtimeRef!);
    store.setRebuildOnStart(agentId, new Date().toISOString());
    await deps.channel.release(accountId, { reason: 'detached', agentId, rowSecretRef: row.secretRef });
    retireChatSecrets(store.rawDb(), secrets, () => {
      store.deleteChannelForAgent(agentId);
      store.setAgentWebOnly(agentId, true);
      store.expireInvitesFor(agentId, 'agent-detached'); // each opens that bot
      return [row.secretRef];
    });
    return `${stays}, back in the pool.`;
  } catch (err) {
    rethrowIfCrash(err);
    deps.log?.('migrate.bot_not_given_back', { agentId, accountId, error: briefCause(err) });
    return `${stays}, with this copy: delete this copy to put the bot back in the pool.`;
  }
}

/** The bot moved with the agent: tombstone this copy, and take a pool bot out of the pool here. One that stayed goes back to it (`giveBotBack`). Returns what the move says of a bot that stayed. */
async function settleArrived(deps: MigrateDeps, agentId: string, peerName: string, { accountId, botStays }: Pick<MigrateParams, 'accountId' | 'botStays'>): Promise<string> {
  const { store } = deps;
  const log = deps.log ?? (() => {});
  // Tombstone the source. Without this nothing stops a later Start, Rebuild
  // or Retry from resurrecting a copy whose bot now belongs elsewhere — which
  // is exactly how a "successful" move ends with two live pollers.
  store.setAgentMigratedTo(agentId, `${peerName} (${new Date().toISOString().slice(0, 10)})`);
  // Moved while stopped after an earlier try failed: what that one said is over.
  { const now = store.getAgent(agentId); if (now?.state === 'STOPPED' && now.stateReason) store.setAgentState(agentId, 'STOPPED'); }
  if (botStays) return giveBotBack(deps, agentId, accountId);
  // If the moved bot was a pool bot, retire it locally: its token now lives on
  // the peer, so the local pool row must not linger leased-forever (a slot
  // leak) NOR be freed for re-lease (which would hand the same token to a new
  // local agent — two pollers). Removing scrubs the local copy and frees the
  // count. Best-effort: the migrate already succeeded; never fail it over this.
  const pool = (deps.channel as { pool?: { owns(u: string): boolean; removeFromPool(u: string, o?: { leasedTo?: string }): Promise<void> } } | undefined)?.pool;
  if (pool?.owns(accountId)) {
    try {
      // Quietly (no "this agent has been removed" through a bot now answering
      // on the peer), and in one statement while it is still this agent's: a
      // release first freed it for a lease to take before the remove (HB-0065).
      await pool.removeFromPool(accountId, { leasedTo: agentId });
    } catch (err) {
      log('migrate.pool_retire_failed', { agentId, accountId, error: String(err) });
    }
  }
  return '';
}

const checkDestination = (name: string) =>
  `Check ${name} for this agent and any import still in progress. Leave this copy stopped while the transfer could still arrive.`;

const unsettledChoices = (peerName: string, canAsk: boolean) => ({
  actions: [
    ...(canAsk ? [{ action: 'retry', label: `Ask ${peerName} again` }] : []),
    { action: 'arrived', label: `It is running on ${peerName} — keep this copy stopped` },
    { action: 'start-here', label: `It is not on ${peerName} — keep it here` },
  ],
  recommended: canAsk ? 'retry' : undefined,
});

function holdForBlockedDelivery(op: OpHandle, name: string, canAsk: boolean): void {
  const choices = unsettledChoices(name, canAsk);
  choices.actions.push({ action: 'delivery-blocked', label: 'I blocked delivery and checked there is no other copy — keep it here' });
  op.hold(
    `If you find the agent there or on a server it moved to, keep it there and choose “It is running on ${name}”. ` +
    `Otherwise, disconnect ${name} from the network and restart Hatchabot there. Before reconnecting it, revoke the move token to block queued deliveries. ` +
    'Check Activity for unfinished imports and follow any later moves. Confirm below only after you know delivery is blocked and there is no copy elsewhere.',
    choices,
  );
}

async function migrateAgentInner(
  deps: MigrateDeps,
  agentId: string,
  peer: Peer,
  opts: MigrateOptions = {},
): Promise<MigrateResult> {
  const { store } = deps;
  const agent = store.getAgent(agentId);
  if (!agent?.runtimeRef) throw new MigrateError('This agent has no runtime to move.');
  requireSettledMemberAccess(store, agentId);
  requireSettledClass(store, agent);
  if (agent.state !== 'RUNNING' && agent.state !== 'STOPPED') {
    throw new MigrateError(`Can't move an agent while it is ${agent.state}.`);
  }
  // A pinned image travels as its recipe (inside the export). The destination
  // uses its own copy, or builds it — only if our token is its owner's; if
  // not, it refuses (after our export, which undo reverses) and says why. --drop-pin: run that
  // server's default image instead, a stated choice.
  const imageChoice = agent.image ? (opts.allowDroppedPin ? 'drop' : 'build') : undefined;
  const channel = store.getChannelForAgent(agentId);
  if (!channel) throw new MigrateError(agent.webOnly
    ? 'This agent has no Telegram bot, and moving to another server needs one. Download a copy (Advanced → Download copy) and import it there instead, or add a bot first.'
    : 'This agent has no messaging identity to move.');
  const profile = store.getAIProfile(agent.aiProfileId);

  // The export wakes nothing but clears a sleeping agent's hibernation (so
  // the wake poll here leaves the bot alone); undo puts it back, or a failed
  // move left the agent plain STOPPED, never to wake on a message again
  // (review, 2026-09-29).
  const slept = agent.hibernatedAt ? { at: agent.hibernatedAt, mark: agent.hibernateMark } : undefined;
  const p: MigrateParams = {
    peerId: peer.id, peerName: peer.name, ownerId: agent.ownerId, slug: agent.slug, accountId: channel.accountId,
    wasRunning: agent.state === 'RUNNING', runtimeRef: agent.runtimeRef, ...(slept ? { slept } : {}),
    exportedBefore: agent.exportedAt ?? null,
    moveId: randomUUID(),
  };
  // Not under a rebuild waiting its turn (HB-0489): at its turn the move had
  // stopped the agent, so it was called off and owed to its next start, and
  // an undo started the old container again with the change still owed,
  // not applied while it ran. No new one is queued once the move's operation
  // has begun (kickRebuild). Asked in the tick the operation begins.
  if (deps.rebuildWaiting?.()) throw new MigrateError('A rebuild of this agent is not over yet. Move it once that is done.');
  const op = beginOperation(deps.operations, 'migrate', agentId, { ...p }, { requestedBy: opts.requestedBy });
  opts.onOperation?.(op.id);
  try {
    return await migrateSteps(deps, op, agent, peer, p, channel.accountId, profile?.vendor, imageChoice, opts.aiProfileId, opts.machineOwner);
  } catch (err) {
    rethrowIfCrash(err);
    const row = op.get();
    if (row.status === 'running' && err instanceof AgentBusyError) op.rolledBack(err.userMessage);
    else if (row.status === 'running') recordUnexpectedOperationError(deps.operations, row, err);
    throw err;
  }
}

async function migrateSteps(
  deps: MigrateDeps,
  op: OpHandle,
  agent: NonNullable<ReturnType<MigrateDeps['store']['getAgent']>>,
  peer: Peer,
  p: MigrateParams,
  accountId: string,
  vendor: string | undefined,
  imageChoice: 'drop' | 'build' | undefined,
  aiProfileId: string | undefined,
  machineOwner = false,
): Promise<MigrateResult> {
  const { store, provider } = deps;
  const log = deps.log ?? (() => {});
  const agentId = agent.id;

  // The OpenClaw version the agent runs rides along so the destination can
  // refuse a DOWNGRADE (its image older than that — the config-schema
  // hazard). The agent's own container, as the export's manifest and Move
  // read it: this machine's default image may be newer than an agent not
  // rebuilt since, and was refused as a downgrade it is not (audit #090).
  // Best-effort: an unknown version must not block the move.
  const sourceVersion = await runningVersionForMove(provider, agent.runtimeRef);

  const image = await exportImage(deps, agent);

  // 1. Preflight — nothing has changed yet, so a refusal is free.
  // Every folder it reads: the legacy shares AND the Data tab's folders. The
  // latter were left out, so the folders were not checked at all for every
  // folder added since Slice A (audit, 2026-10-23); the outcome names them now.
  const folderPaths = [...new Set([...(agent.sharedPaths ?? []), ...deps.store.listDataSources(agent.id).filter((d) => d.kind === 'folder' && d.hostPath).map((d) => d.hostPath!)])];
  let answer: PreflightAnswer;
  try {
    const res = await peerFetch(deps, peer, '/v1/agents/preflight', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        offerMove: true,
        slug: agent.slug,
        accountId,
        vendor,
        sharedPaths: folderPaths,
        openclawVersion: sourceVersion, image, imageChoice,
        ...(aiProfileId ? { aiProfileId } : {}),
      }),
    });
    if (res.status === 401) throw new MigrateError(`${peer.name} rejected our access token.`);
    if (!res.ok) throw new MigrateError(`${peer.name} answered ${res.status} to the preflight check.`);
    answer = (await res.json()) as PreflightAnswer;
  } catch (err) {
    rethrowIfCrash(err);
    if (err instanceof MigrateError) throw err;
    throw new MigrateError(`Couldn't reach ${peer.name} at ${peer.url}.`);
  }
  if (!answer.ok) {
    throw new MigrateError(`${peer.name} can't accept this agent: ${answer.reasons.join(' ')}`, sourceChoiceFrom(answer.sourceChoice));
  }
  p.moveId = moveIdFrom(answer.moveId) ?? p.moveId;
  if (typeof answer.ownerId === 'string') p.destinationOwnerId = answer.ownerId;
  const probe = await askAboutMove(deps, peer, p.moveId!, p.destinationOwnerId);
  if (probe === undefined || probe === 'mismatch') throw new MigrateError(`Couldn't check move receipts on ${peer.name}. This agent stays here.`);
  p.noReceipts = probe === 'unsupported';
  if (answer.listsFolders === true) {
    const missing = Array.isArray(answer.missingFolders) ? answer.missingFolders.filter((m): m is string => typeof m === 'string').slice(0, 8).map((m) => m.slice(0, 512)) : [];
    p.folders = { count: folderPaths.length, missing };
  }
  p.google = accountEmails(store, agentId);
  log('migrate.preflight_ok', { agentId, peer: peer.name });
  if (!isOfferedMoveId(p.moveId)) p.legacySend = { bootId: currentBootId(), started: performance.now() };
  op.step('preflight-ok', { moveId: p.moveId, legacySend: p.legacySend, noReceipts: p.noReceipts, destinationOwnerId: p.destinationOwnerId, ...(p.folders ? { folders: p.folders } : {}), ...(p.google.length ? { google: p.google } : {}) });

  // 2. Export — this STOPS the source, so from here nothing is polling the bot.
  const { data, dropped, leftOut } = await exportAgent(deps, agentId, { source: { version: sourceVersion, image }, machineOwner, purpose: 'run-elsewhere' });
  log('migrate.exported', { agentId, bytes: data.length });
  // From here a restart asks the other server before anything is started
  // again here (resumeMigrate): the two-pollers case.
  // Not where an earlier copy took it: that one may be answering on it still (noteCopy, just now).
  p.botStays = dropped.includes('telegram') && botStayed(store, store.getAgent(agentId)!);
  p.leftOut = leftOut;
  op.step('exported', { botStays: p.botStays, ...(leftOut.length ? { leftOut } : {}) });

  // A refusal describes one delivery. The proxy may also have delivered a
  // copy that is still importing or already running. Consult the move before
  // undoing even when the destination gave a worded reason for that refusal.
  const undoIfAbsent = async (why: string, status?: string) => {
    const landed = await destinationHasAgent(deps, peer, agent.slug, 12, p.moveId, p);
    if (typeof landed === 'object') {
      const back = await undoSource(deps, agentId, p, why, op, landed, peer);
      if (back === 'pending') throw new MigrateError(op.get().outcome ?? 'The source start has not been confirmed. Hatchabot will check it again.');
      return {
        said: back ? 'Your agent is unchanged' : 'It was stopped for the move and did not start again here: press Start',
        end: (e: MigrateError) => { if (back) op.rolledBack(e.userMessage); else op.fail(e.userMessage); },
      };
    }
    if (landed === 'yes') {
      log('migrate.landed_despite_error', { agentId, peer: peer.name, error: redactConsoleIdentities(why) });
      const bot = await settleArrived(deps, agentId, peer.name, p);
      const e = new MigrateError(
        `${status ? `${peer.name} answered ${status}` : `The connection to ${peer.name} dropped`}, but the ` +
          `agent DID arrive and is running there. This copy stays stopped and marked as moved.${bot}`,
      );
      op.done(e.userMessage);
      throw e;
    }
    // Can't tell. Leaving the source stopped is recoverable; starting it next
    // to a live copy is not. Held on disk: Start is refused until the other
    // server answers (asked again every 10 minutes) or the owner says.
    log('migrate.outcome_unknown', { agentId, peer: peer.name, error: redactConsoleIdentities(why) });
    const e = new MigrateError(
      `The transfer to ${peer.name} failed${status ? ` (it answered ${status})` : ''} and we couldn't ` +
        `confirm whether the agent arrived there. This copy is left stopped to be safe — check ` +
        `${peer.name}, then say on this agent's page (Alerts) whether it arrived; Hatchabot also asks ` +
        `${peer.name} again every 10 minutes.${peerDetail(p)}`,
    );
    op.hold(
      `The move to ${peer.name} could not be confirmed. This copy stays stopped so two copies never answer the same bot. Hatchabot asks ${peer.name} again every 10 minutes. ${checkDestination(peer.name)}${peerDetail(p)}`,
      unsettledChoices(peer.name, true),
    );
    throw e;
  };

  const settleUnanswered = async (why: string, status?: string): Promise<never> => {
    const undone = await undoIfAbsent(`transfer failed: ${why}`, status);
    const e = new MigrateError(
      `The transfer to ${peer.name} failed${status ? ` (it answered ${status})` : ''}. ${undone.said}.`,
    );
    undone.end(e);
    throw e;
  };

  // 3. Import on the destination.
  let reply: Awaited<ReturnType<typeof postRestore>>;
  let sent = false;
  const sendCopy: PeerFetch = (url, init) => {
    requireSettledMemberAccess(deps.store, agentId);
    sent = true;
    return (deps.peerFetch ?? pinnedPeerFetch)(url, init);
  };
  try {
    const query = new URLSearchParams({ ...(imageChoice ? { image: imageChoice } : {}), ...(aiProfileId ? { aiProfileId } : {}) }).toString();
    reply = await postRestore({ ...deps, peerFetch: sendCopy }, peer, `/v1/agents/restore${query ? `?${query}` : ''}`, {
      'content-type': 'application/octet-stream', ...(p.moveId ? { [MOVE_HEADER]: p.moveId } : {}),
      ...(p.destinationOwnerId ? { [MOVE_OWNER_HEADER]: p.destinationOwnerId } : {}),
    }, new Uint8Array(data));
  } catch (err) {
    rethrowIfCrash(err);
    if (!sent && err instanceof AgentBusyError) {
      const back = await undoSource(deps, agentId, p, err.userMessage, op);
      if (back === true) op.rolledBack(err.userMessage);
      if (back === false) op.fail('The unsent copy was discarded, but the source did not restart.');
      throw err;
    }
    // NO answer from the destination — which is not the same as "it failed".
    return settleUnanswered(String(err));
  }
  const { res, body } = reply;
  if (!res.ok) {
    const status = `${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
    if (!isDefiniteRefusal(res.status, body)) {
      // A 502/503/504 is usually a proxy giving up while the destination is
      // still importing, and a 5xx from Hatchabot itself may come after the
      // agent was committed. Neither proves a rollback (issue #1); nor does a
      // 408 or 499 timeout, even one with a JSON error body (issue #15).
      return settleUnanswered(`HTTP ${status}`, status);
    }
    // Preserve the destination's reason when the move confirms nothing landed.
    p.refusal = redactConsoleIdentities([body.error, body.problem].filter((s) => typeof s === 'string').join(' ')).slice(0, 300);
    op.step('answered', { refusal: p.refusal });
    const undone = await undoIfAbsent(`import rejected: ${body.error}`, status);
    // What the destination has of that name, as it says (HB-1515 review):
    // "doesn't have the image" was said of one it has. A server from before
    // it says nothing, which is taken as none, as before.
    const e = body.code === 'image_decision'
      ? new MigrateError(moveImageRefusal(peer.name, agent.image, body, undone.said))
      : new MigrateError(`${peer.name} couldn't import it: ${body.error}. ${undone.said}.`);
    undone.end(e);
    throw e;
  }
  if (!body || typeof body !== 'object' || !('state' in body) || typeof body.state !== 'string') {
    // A success status with no agent in it (a proxy's page, a cut-off body):
    // the import may have committed, so this is no answer either.
    return settleUnanswered(`HTTP ${res.status} without an agent in the body`, `${res.status} with no agent in the reply`);
  }
  const remote = body as { id: string; state: string; name: string };
  // Its id there is what the caller is told once it is done (publicOperation's result).
  op.step('answered', typeof remote.id === 'string' ? { remoteAgentId: remote.id.slice(0, 64) } : undefined);

  // 4. Verify it actually came up there before we consider this done.
  if (remote.state !== 'RUNNING') {
    const undone = await undoIfAbsent(`remote state ${remote.state}`, String(res.status));
    const e = new MigrateError(
      `${peer.name} accepted the agent but it is ${remote.state} there. ${undone.said} — ` +
        `check that server before trying again.`,
    );
    undone.end(e);
    throw e;
  }

  const bot = await settleArrived(deps, agentId, peer.name, p);
  log('migrate.done', { agentId, peer: peer.name, remoteAgentId: remote.id });
  const waiting = Array.isArray((body as { foldersAsked?: unknown }).foldersAsked) ? (body as { foldersAsked: unknown[] }).foldersAsked.length : 0;
  op.done(`Moved to ${peer.name}. This copy stays stopped, marked as moved.${bot}${leftOutHere(p)}${googleWords(peer.name, p, body)}${foldersWords(peer.name, p, waiting)}`);
  return {
    movedTo: peer.name,
    remoteAgentId: remote.id,
    sourceState: store.getAgent(agentId)!.state,
    operation: op.id,
  };
}

async function stopProvisionalStart(deps: MigrateDeps, op: OpHandle, agentId: string, p: MigrateParams) {
  const row = op.get();
  const laterStop = row.params.undoStart === 'handed-off' && deps.store.getAgent(agentId)?.state === 'STOPPED';
  await stopAndConfirm(deps.provider, p.runtimeRef);
  if (!row.params.undoStart && !row.params.undoAuthority && deps.store.getAgent(agentId)?.state === 'STOPPED') return;
  deps.store.transact(() => {
    deps.store.setAgentState(agentId, 'STOPPED');
    if (laterStop) p.wasRunning = false;
    op.step(row.step ?? 'undo-source', { undoStart: undefined, undoAuthority: undefined, wasRunning: p.wasRunning });
  }, 'immediate');
}

/**
 * A move to another Hatchabot that a restart cut off (the design's table,
 * migrate rows):
 *  - before the export finished: nothing was sent — failed; a source the
 *    export had stopped is started again (nothing can be running elsewhere);
 *  - exported, no answer recorded: ask the other server. Yes → tombstone and
 *    retire the bot; no → start the source if it ran; unknown → hold (Start
 *    refused), asked again every 10 minutes (operationsResume.ts).
 * `attempts`: how many times to ask (15 s apart) before calling it unknown.
 */
export async function resumeMigrate(deps: MigrateDeps, opId: string, attempts = 12): Promise<void> {
  const { store } = deps;
  const op = handleFor(deps.operations, opId);
  const row = op.get();
  const p = row.params as unknown as MigrateParams;
  const agent = row.agentId ? store.getAgent(row.agentId) : undefined;
  if (!agent || agent.state === 'DELETED') { op.fail('The agent is gone.'); return; }
  if (agent.migratedTo) { op.done(`Moved to ${agent.migratedTo}.${p.botStays ? await giveBotBack(deps, agent.id, p.accountId) : ''}`); return; }
  if (!stepReached(row.kind, row.step, 'exported')) {
    const back = await undoSource(deps, agent.id, p, 'interrupted before anything was sent', op);
    if (back === 'pending') return;
    op.fail(
      `The move to ${p.peerName} was interrupted by a restart before anything was sent` +
        (p.wasRunning ? (back ? '; it was started here again.' : ', and it did not start here again — Start it.') : '.'),
    );
    return;
  }
  const peer = store.getPeer(p.ownerId, p.peerId);
  const name = peer?.name ?? p.peerName;
  const authority = p.undoAuthority;
  // A completed, authorized handoff only needs its outcome recorded. Preserve
  // a later owner Stop even if the destination has since expired the receipt.
  const matching = authority !== 'isolated' && closureForMove(authority, p);
  const handedOff = row.params.undoStart === 'handed-off' && (authority === 'isolated' || matching);
  const manualConfirmation = row.status === 'held' && row.recovery?.actions.some(a => a.action === 'delivery-blocked');
  if (!handedOff) {
    try {
      await stopProvisionalStart(deps, op, agent.id, p);
    } catch (err) {
      if (manualConfirmation && err instanceof UnconfirmedStop) return holdForBlockedDelivery(op, name, !!peer);
      throw err;
    }
  }
  const afterRestart = row.bootId !== currentBootId();
  const interrupted = afterRestart ? 'interrupted by a restart' : 'interrupted';
  const settledHere = handedOff || authority === 'isolated' || (row.status !== 'held' && matching && currentClosure(authority));
  const landed = settledHere ? authority : peer ? await destinationHasAgent(deps, peer, p.slug, attempts, p.moveId, p) : 'unknown';
  if (landed === 'yes') {
    const bot = await settleArrived(deps, agent.id, name, p);
    deps.log?.('migrate.done', { agentId: agent.id, peer: name, afterRestart });
    op.done(`Moved to ${name} (${name} says it is running there). This copy stays stopped, marked as moved.${bot}${leftOutHere(p)}${googleWords(name, p)}${foldersWords(name, p)}`);
    return;
  }
  if (landed === 'isolated' || typeof landed === 'object') {
    const back = await undoSource(deps, agent.id, p, `interrupted; not on ${name}`, op, landed, peer);
    if (back === 'pending') return;
    op.rolledBack(
      `The move to ${name} was ${interrupted} and it did not arrive there — it stays here` +
        (p.wasRunning ? (back ? ' and was running again when the move was undone.' : ', but it did not start again — Start it.') : '.'),
    );
    return;
  }
  if (landed === 'unknown' && manualConfirmation) return holdForBlockedDelivery(op, name, !!peer);
  const reason = peer
    ? `${name} hasn't said whether it arrived. This copy stays stopped so two copies never answer the same bot. Hatchabot asks ${name} again every 10 minutes.`
    : `${name} is no longer among this machine's servers, so it can't be asked whether the agent arrived. This copy stays stopped.`;
  op.hold(
    `The move to ${name} was ${interrupted}, and ${reason} ${checkDestination(name)}${peerDetail(p)}`,
    unsettledChoices(name, !!peer),
  );
}

/** The owner's choice on a held move to another Hatchabot. */
export async function recoverMigrate(deps: MigrateDeps, opId: string, action: string): Promise<void> {
  const { store } = deps;
  const op = handleFor(deps.operations, opId);
  const row = op.get();
  const p = row.params as unknown as MigrateParams;
  const agentId = row.agentId!;
  if (action === 'retry') return resumeMigrate(deps, opId, 1);
  await stopProvisionalStart(deps, op, agentId, p);
  if (action === 'arrived') {
    const bot = await settleArrived(deps, agentId, p.peerName, p);
    op.done(`Marked as moved to ${p.peerName} (you said it is running there). This copy stays stopped.${bot}${leftOutHere(p)}${googleWords(p.peerName, p)}${foldersWords(p.peerName, p)}`);
    return;
  }
  if (action === 'start-here' || action === 'delivery-blocked') {
    const peer = store.getPeer(p.ownerId, p.peerId);
    let authority: MigrateParams['undoAuthority'] = 'isolated';
    if (action === 'start-here') {
      const state = peer && p.moveId && p.destinationOwnerId
        ? await askAboutMove(deps, peer, p.moveId, p.destinationOwnerId, true) : undefined;
      if (state === 'landed') {
        const bot = await settleArrived(deps, agentId, p.peerName, p);
        op.done(`Moved to ${p.peerName}. This copy stays stopped.${bot}${leftOutHere(p)}${googleWords(p.peerName, p)}${foldersWords(p.peerName, p)}`);
        return;
      }
      if (typeof state !== 'object') {
        if (state === 'running') {
          op.hold(`${p.peerName} is still importing this agent. Leave this copy stopped until the import finishes.`, unsettledChoices(p.peerName, !!peer));
        } else {
          holdForBlockedDelivery(op, p.peerName, !!peer);
        }
        return;
      }
      authority = state;
    }
    const back = await undoSource(deps, agentId, p, 'keeping this agent here', op, authority, peer);
    if (back === 'pending') return;
    op.rolledBack(`Kept here (you said it is not on ${p.peerName})${p.wasRunning ? (back ? ' and running again.' : ', but it did not start — Start it.') : '.'}`);
    return;
  }
  throw new MigrateError(`"${action}" is not one of this operation's choices.`);
}

export { TransferError };
