import { buildRelease } from '../openclaw/releaseLabel.mjs';
import { DEFINITION_CHARS } from './answer.js';
import { filedFrom, filesToWrite } from './definitionCard.js';
import { onCard, REST_BY_NAME, type RestCtx, type RestTool } from './restTools.js';
import { z } from 'zod';
import { toolDef } from './tools.js';
import { TemplateParamSchema } from '../domain/templateParams.js';
import { derivedNameProblem } from '../domain/derivedImageName.js';
import { FilingRefused, PendingStore, type AuthorSpec, type PendingConfirm, type Resolved } from './pendingStore.js';

/**
 * The deterministic layer between a management client (slash commands now, an
 * LLM later) and the /v1 API. It holds the owner's token via the ApiClient,
 * exposes only the manifest tools, resolves agent references against the owner's
 * own fleet, executes reads immediately, and turns every mutate into a
 * server-stored confirmation. Nothing here trusts a prompt.
 *
 * See docs/management-broker.md.
 */

export interface AgentSummary {
  id: string;
  name: string;
  slug: string;
  state: string;
  stateReason?: string;
  model?: string;
  aiProfileId: string;
  /** The Hatchabot agent (the manager): its image pin is deliberate, never a trial. */
  ops?: boolean;
  lastActiveAt?: string;
  /** RUNNING, and its gateway has not answered since then (the list's own word: agentList.ts). */
  notAnsweringSince?: string;
  /** RUNNING, and its machine does not answer; `dockerDown`: the machine does, and Docker on it is not running. */
  hostUnreachable?: boolean;
  dockerDown?: boolean;
}

export interface ProfileSummary {
  id: string;
  name: string;
  vendor: string;
  model?: string;
}

export interface HostSummary {
  id: string;
  name: string;
  kind: string;
}

export interface Member {
  userId: string;
  displayName?: string;
  role: string;
  channelUserId?: string;
  status: string;
}

export interface PairingRequest {
  code: string;
  meta?: { firstName?: string; lastName?: string; username?: string };
}

/** A pending "wants to join" request, already attributed to its agent — the
 *  flattened shape the notifier polls and the approval push is built from. */
export interface PendingJoin {
  agentId: string;
  agentName: string;
  code: string;
  telegramId?: string;
  username?: string;
  firstName?: string;
  lastName?: string;
}

export interface EventRow {
  agentId: string;
  agentName?: string;
  at: string;
  event: string;
  detail?: Record<string, unknown>;
}

export interface HealthResult {
  status: 'healthy' | 'degraded' | 'unreachable';
  reachable: boolean;
  telegram?: { connected: boolean; lastError?: string | null };
  eventLoop?: { degraded: boolean; reasons?: string[] };
  pluginErrors?: string[];
}

export interface UsageResult {
  totalTokens: number;
  sessions: number;
  byModel: Array<{ model: string; tokens: number }>;
}

/** GET /v1/runtime/images, the parts the management tools read. */
export interface BaseImages {
  default: string;
  defaultInfo: { openclawVersion?: string; resolvesTo?: string[] } | null;
  building?: { base: { version?: string } | null };
  tags: Array<{
    tag: string;
    exists: boolean;
    isDefault: boolean;
    isLatest: boolean;
    openclawVersion?: string;
    relation: string;
    derived: unknown | null;
    pinned: Array<{ id: string; name: string; state?: string }>;
    blockers?: Array<{ kind: string; name: string; label: string; fix: string }>;
  }>;
}

/** The owner-scoped /v1 client the broker drives. Every call already carries the
 *  owner's bearer token, so results are inherently scoped to that account. */
export interface ApiClient {
  listAgents(): Promise<AgentSummary[]>;
  getAgent(id: string): Promise<AgentSummary>;
  getLogs(id: string, lines: number): Promise<string>;
  listMembers(id: string): Promise<Member[]>;
  listPairing(id: string): Promise<PairingRequest[]>;
  listAllPending(): Promise<PendingJoin[]>;
  getPool(): Promise<{ availableBots: number }>;
  listEvents(agentId: string | undefined, limit: number): Promise<EventRow[]>;
  getHealth(id: string): Promise<HealthResult>;
  getUsage(id: string): Promise<UsageResult>;
  availableModels(profileId: string): Promise<string[]>;
  /** The start's answer: a 202 with `rebuilding` carries the rebuild's operation (followed by start_agent). */
  startAgent(id: string): Promise<unknown>;
  stopAgent(id: string): Promise<void>;
  /** Accepted, not done: the answer may carry the rebuild's operation (followed by #rebuild). */
  rebuildAgent(id: string, opts?: { stoppedWaits?: boolean }): Promise<unknown>;
  /** What became of the change, for the done message (live, staged, waiting); throws when the runtime refused it. */
  setModel(id: string, model: string): Promise<string | void>;
  /** What the card for "this agent → that model" should say (GET /v1/agents/:id/model-check). Optional: older fakes. */
  modelCheck?(id: string, model: string): Promise<{ from: string; evidence: string; warnings: string[]; downgrade: boolean; problem?: string | null; offered?: string[] }>;
  approvePairing(id: string, code: string): Promise<void>;
  denyPairing(id: string, code: string): Promise<void>;
  removeMember(id: string, userId: string): Promise<void>;
  // authoring
  listProfiles(): Promise<ProfileSummary[]>;
  listHosts(): Promise<HostSummary[]>;
  createAgent(body: { name: string; persona?: string; aiProfileId: string; hostId: string; telegram?: boolean }): Promise<AgentSummary>;
  /** `revision`: which text it is now, null when there is no file; putFile holds the file to it. */
  getFile(id: string, name: string): Promise<{ content: string; revision?: string | null }>;
  /** `expected`: the revision it was read as. It is then replaced only while it is still that one. */
  putFile(id: string, name: string, content: string, expected?: string | null): Promise<void>;
  patchAgent(id: string, body: { persona?: string; parameters?: Array<Record<string, unknown>> }): Promise<void>;
  // images
  getRuntime(): Promise<{ imageVersion?: string; npmLatest?: string; upgradeAvailable: boolean }>;
  listImages(): Promise<{ base: string; images: ImageSummary[] }>;
  imageLog(name: string): Promise<{ status: string; error?: string; log: string }>;
  buildImage(body: { name: string; dockerfile: string; base?: string }): Promise<void>;
  rebuildImage(name: string, base?: string): Promise<void>;
  /** What the Delete left behind, said by the server (a runner's image stays there, HB-1572), or nothing. */
  removeImage(name: string): Promise<string | void>;
  // Base-image candidates (optional so older fakes/clients still type-check).
  listBaseImages?(): Promise<BaseImages>;
  baseBuild?(): Promise<{ running?: boolean; version?: string; candidate?: boolean; ok?: boolean; error?: string; log?: string }>;
  buildBaseCandidate?(version?: string, packages?: string[]): Promise<void>;
  setAgentImage?(id: string, image: string | null): Promise<void>;
  /** Any /v1 call as the owner — used by the one-call tools (restTools.ts). */
  raw?(method: string, path: string, body?: unknown): Promise<unknown>;
}

export interface ImageSummary {
  name: string;
  tag: string;
  status: string;
  base: string;
  pinnedBy: number;
  error?: string;
  /**
   * The machine of its own build (HB-1572): this machine, a runner by its
   * name (its image is there, and this machine's tag of its name, if any, a
   * copy), a runner since removed, or not known. Absent from an older server.
   */
  machine?: { here?: true; name?: string; removed?: true; unknown?: true; onThisMachine?: boolean };
  /** A Rebuild here of one built elsewhere is running (HB-1572). */
  rebuildingHere?: true;
}

export type ErrCode =
  | 'NOT_FOUND'
  | 'AMBIGUOUS'
  | 'INVALID_INPUT'
  | 'READ_ONLY_MODE'
  | 'FORBIDDEN_ROLE'
  | 'RATE_LIMITED'
  /** The owner's list of cards is full (BrokerOptions `admit`, or the store as it files: `full`): its message is the whole answer. */
  | 'TOO_MANY_OPEN'
  | 'FORBIDDEN_TOOL'
  | 'UPSTREAM_ERROR';

export type ToolResult =
  | { ok: true; tool: string; data: unknown }
  | { ok: true; tool: string; pending: { confirmId: string; summary: string; warnings?: string[] } }
  | { ok: false; tool: string; error: { code: ErrCode; message: string } };

export interface Proposer {
  ownerId: string;
  chatId: number;
  fromUserId: number;
  /** Caller's authority tier. Viewers may run read tools but never mutates.
   *  Optional for back-compat (undefined = operator — the historical behavior
   *  where every allowlisted user had full authority). */
  role?: 'operator' | 'viewer';
  /** Who prepared this: the built-in chat, or the account's management agent. */
  source?: 'chat' | 'agent';
  /** The agent's own reason, shown on the card clearly labelled as its words. */
  note?: string;
}

export interface BrokerOptions {
  now?: () => number;
  /** Max mutate proposals per proposer per window. */
  mutateLimit?: number;
  mutateWindowMs?: number;
  audit?: (event: string, detail: Record<string, unknown>) => void;
  /** create_agent waits for the fresh agent to reach RUNNING before writing
   *  its files; injectable for tests. */
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  /**
   * Asked as a card is filed, with nothing awaited between it and the filing:
   * why this one may not be (a refusal, said to the proposer), or undefined.
   * A check made before the card's references were resolved let two calls
   * that each saw room both file one (HB-0942). A filing the store refuses
   * after it (FilingRefused: another process filed meanwhile, HB-1762) is
   * refused in `full`'s words, not asked again.
   */
  admit?: (who: Proposer) => string | undefined;
  /**
   * The words a filing the store turned away as full (FilingRefused) is
   * refused in: the door's (TOO_MANY_OPEN, src/api/ops/mgmtChat.ts), never
   * the error's own. `admit`, asked again, could find room by then (a card
   * answered meanwhile) and give none (HB-1762 review). LIST_FULL without it.
   */
  full?: string;
}

/** Tools whose confirmation carries a full spec: longer TTL (the owner is
 *  reading a document, not a verb) and a working notice while they execute. */
export const AUTHORING_TOOLS = new Set(['create_agent', 'update_definition', 'build_image']);
const AUTHORING_TTL_MS = 600_000;
/** A filing the store turned away as full, in the door's phrasing, when the broker was given no `full`. */
const LIST_FULL = 'There are already too many proposals waiting for the owner. Ask them to confirm or cancel some first.';
/** start_agent's answer when a change was waiting for its start, and it could not be followed. */
const REBUILT_AT_START = 'It is being rebuilt as it starts (a change was waiting for its start).';

class BrokerError extends Error {
  constructor(readonly code: ErrCode, message: string) {
    super(message);
  }
}

export class Broker {
  #readWrite = false;
  #paused = false;
  #now: () => number;
  #audit: (event: string, detail: Record<string, unknown>) => void;
  #mutateLimit: number;
  #mutateWindowMs: number;
  #mutateHits: number[] = [];
  #pollIntervalMs: number;
  #pollTimeoutMs: number;
  #admit?: (who: Proposer) => string | undefined;
  #full: string;

  constructor(
    private readonly api: ApiClient,
    readonly pending: PendingStore,
    opts: BrokerOptions = {},
  ) {
    this.#now = opts.now ?? (() => Date.now());
    this.#audit = opts.audit ?? (() => {});
    this.#mutateLimit = opts.mutateLimit ?? 20;
    this.#mutateWindowMs = opts.mutateWindowMs ?? 60_000;
    this.#pollIntervalMs = opts.pollIntervalMs ?? 3000;
    this.#pollTimeoutMs = opts.pollTimeoutMs ?? 150_000;
    this.#admit = opts.admit;
    this.#full = opts.full ?? LIST_FULL;
  }

  get readWrite(): boolean {
    return this.#readWrite;
  }
  setMode(readWrite: boolean): void {
    this.#readWrite = readWrite;
  }
  pause(): void {
    this.#paused = true;
  }
  resume(): void {
    this.#paused = false;
  }

  /** Propose a tool. Reads execute now; mutates return a pending confirmation. */
  async handleTool(name: string, input: unknown, who: Proposer): Promise<ToolResult> {
    try {
      if (this.#paused) throw new BrokerError('FORBIDDEN_TOOL', 'Management is paused.');
      const def = toolDef(name);
      if (!def) throw new BrokerError('FORBIDDEN_TOOL', `No such tool: ${name}`);
      const args = (input ?? {}) as Record<string, unknown>;

      if (def.tier === 'read') {
        const data = await this.#execRead(name, args);
        this.#audit('mgmt.read', { tool: name, ...who });
        return { ok: true, tool: name, data };
      }

      // mutate: a viewer may never mutate, regardless of the global mode — the
      // per-caller check (not just the shared #readWrite flag) is what stops a
      // viewer's natural-language request from riding an operator's armed mode.
      if (who.role === 'viewer') {
        throw new BrokerError('FORBIDDEN_ROLE', 'Read-only viewer — ask an operator to make changes.');
      }
      // mutate: gate, resolve, validate, then park a confirmation — never act.
      if (!this.#readWrite) {
        throw new BrokerError('READ_ONLY_MODE', 'Read-only. Send /mode readwrite to arm mutations.');
      }
      const slot = this.#rateGate();
      const resolved = await this.#resolveMutate(name, args);
      const summary = summarize(name, resolved);
      const refused = this.#admit?.(who);
      if (refused) {
        this.#freeSlot(slot); // nothing was filed: it is no change in the window
        throw new BrokerError('TOO_MANY_OPEN', refused);
      }
      let rec: PendingConfirm;
      try {
        rec = this.pending.create(
          { ownerId: who.ownerId, chatId: who.chatId, fromUserId: who.fromUserId, tool: name, resolved, summary,
            source: who.source, note: who.note?.trim().slice(0, 400) || undefined, risk: def.risk },
          AUTHORING_TOOLS.has(name) ? AUTHORING_TTL_MS : undefined,
        );
      } catch (e) {
        if (!(e instanceof FilingRefused)) throw e;
        // The store counted the list full in the filing's own statement (another
        // process filed one after `admit` counted): the same refusal, in the door's words (HB-1762).
        this.#freeSlot(slot);
        throw new BrokerError('TOO_MANY_OPEN', this.#full);
      }
      this.#audit('mgmt.propose', { tool: name, confirmId: rec.id, resolved, ...who });
      const warnings = resolved.check?.warnings;
      return { ok: true, tool: name, pending: { confirmId: rec.id, summary, ...(warnings?.length ? { warnings } : {}) } };
    } catch (e) {
      if (e instanceof BrokerError) return { ok: false, tool: name, error: { code: e.code, message: e.message } };
      return { ok: false, tool: name, error: { code: 'UPSTREAM_ERROR', message: String((e as Error).message ?? e) } };
    }
  }

  /** Resolve a confirmation button tap: execute the mutate, or cancel. */
  async confirm(
    id: string,
    verb: 'confirm' | 'cancel',
    by: { fromUserId: number; chatId: number; ownerId?: string },
  ): Promise<
    | { ok: true; done: boolean; text: string; rec: PendingConfirm }
    | { ok: false; reason: string }
  > {
    const claim = this.pending.claim(id, verb, by);
    if (!claim.ok) return { ok: false, reason: claim.reason };
    const rec = claim.rec;
    if (verb === 'cancel') {
      this.#audit('mgmt.cancel', { tool: rec.tool, confirmId: id });
      return { ok: true, done: false, text: `✖ Cancelled — ${rec.summary}`, rec };
    }
    try {
      const extra = await this.#execMutate(rec.tool, rec.resolved);
      this.#audit('mgmt.confirmed', { tool: rec.tool, confirmId: id, resolved: rec.resolved });
      return { ok: true, done: true, text: `✅ ${rec.summary}${extra ? `\n${extra}` : ''}`, rec };
    } catch (e) {
      const msg = String((e as Error).message ?? e);
      this.#audit('mgmt.failed', { tool: rec.tool, confirmId: id, error: msg });
      return { ok: true, done: true, text: `⚠ Failed — ${rec.summary}: ${msg}`, rec };
    }
  }

  /**
   * Approve a pending join straight from the notification's one-tap button. The
   * owner tapped "Approve" next to a named person the system surfaced, so this
   * is already a deliberate, per-person, additive action — it doesn't go through
   * the propose→confirm dance or require read-write mode. It still respects
   * /pause and the mutate rate limit. `agentId` is trusted (it came from our own
   * notification payload, not from a prompt).
   */
  async approveJoin(
    agentId: string,
    code: string,
    who: Proposer,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    return this.#join('approve', agentId, code, who);
  }

  /** The other half of the one-tap prompt: turn the request away. Same
   *  reasoning as approveJoin — deliberate, per-person, and reversible (they
   *  can ask again), so it needs no read-write arming. */
  async denyJoin(
    agentId: string,
    code: string,
    who: Proposer,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    return this.#join('deny', agentId, code, who);
  }

  async #join(
    verb: 'approve' | 'deny',
    agentId: string,
    code: string,
    who: Proposer,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    if (this.#paused) return { ok: false, message: 'Management is paused.' };
    if (who.role === 'viewer') return { ok: false, message: 'Read-only viewer — only an operator can admit or turn away joiners.' };
    if (!/^[A-Za-z0-9]{4,16}$/.test(code)) return { ok: false, message: 'Invalid pairing code.' };
    try {
      this.#rateGate();
      if (verb === 'approve') await this.api.approvePairing(agentId, code);
      else await this.api.denyPairing(agentId, code);
      this.#audit(verb === 'approve' ? 'mgmt.join_approved' : 'mgmt.join_denied', { agentId, code, ...who });
      return { ok: true };
    } catch (e) {
      if (e instanceof BrokerError) return { ok: false, message: e.message };
      return { ok: false, message: String((e as Error).message ?? e) };
    }
  }

  // ---- internals ----

  /** Take one of the window's change slots (taken before any await, so a burst cannot pass together); answers when it was taken. */
  #rateGate(): number {
    const now = this.#now();
    this.#mutateHits = this.#mutateHits.filter((t) => now - t < this.#mutateWindowMs);
    if (this.#mutateHits.length >= this.#mutateLimit) {
      throw new BrokerError('RATE_LIMITED', 'Too many changes in a short window — slow down.');
    }
    this.#mutateHits.push(now);
    return now;
  }
  /** Give back a slot #rateGate took, for a filing turned away before anything was filed (HB-0942). */
  #freeSlot(at: number): void {
    const i = this.#mutateHits.indexOf(at);
    if (i >= 0) this.#mutateHits.splice(i, 1);
  }

  /**
   * The owner's fleet, read once however many references one proposal
   * resolves: each read is a whole /v1/agents (authorized, rendered and
   * serialized), and set_peers read it once per peer and once per peer allowed
   * to act, 65 times for 32 of each (HB-0939).
   */
  #fleetOnce(): () => Promise<AgentSummary[]> {
    let fleet: Promise<AgentSummary[]> | undefined;
    return () => (fleet ??= this.api.listAgents());
  }

  /** id → the one agent with that slug or name, against the OWNER'S fleet only. */
  async #resolve(ref: unknown, fleet: () => Promise<AgentSummary[]> = () => this.api.listAgents()): Promise<AgentSummary> {
    if (typeof ref !== 'string' || !ref.trim()) {
      throw new BrokerError('INVALID_INPUT', 'Missing agent reference.');
    }
    const agents = await fleet();
    const byId = agents.find((a) => a.id === ref);
    if (byId) return byId;
    // Together: a renamed agent keeps its slug, which may be what another is called now (HB-2185).
    const byName = agents.filter((a) => a.slug === ref || a.name.toLowerCase() === ref.toLowerCase());
    if (byName.length === 1) return byName[0]!;
    if (byName.length > 1) {
      throw new BrokerError(
        'AMBIGUOUS',
        `${byName.length} agents go by "${ref}": ${byName.map((a) => `${a.name} (${a.id})`).join(', ')}. Use an id.`,
      );
    }
    // last resort: substring, but never auto-pick more than one
    const fuzzy = agents.filter((a) => a.name.toLowerCase().includes(ref.toLowerCase()));
    if (fuzzy.length === 1) return fuzzy[0]!;
    if (fuzzy.length > 1) {
      throw new BrokerError(
        'AMBIGUOUS',
        `${fuzzy.length} agents match "${ref}": ${fuzzy.map((a) => `${a.name} (${a.id})`).join(', ')}. Say which id.`,
      );
    }
    throw new BrokerError('NOT_FOUND', `No agent matches "${ref}".`);
  }

  /** Context for a one-call tool: its agent resolved, lookups, other refs. */
  async #restCtx(rt: RestTool, args: Record<string, unknown>): Promise<RestCtx> {
    const raw = this.#need(this.api.raw);
    const fleet = this.#fleetOnce();
    const agent = rt.agentArg ? await this.#resolve(args.agent, fleet) : undefined;
    return {
      agent: agent && { id: agent.id, name: agent.name },
      // The model's own `__` keys are dropped: those are the tools' scratch
      // (names resolved at propose time for the card), and a model that set
      // __className got a card promising a class the call never assigns.
      input: Object.fromEntries(Object.entries(args).filter(([k]) => !k.startsWith('__'))),
      resolve: async (ref) => { const a = await this.#resolve(ref, fleet); return { id: a.id, name: a.name }; },
      get: (path) => raw.call(this.api, 'GET', path),
    };
  }

  /** Build a one-call tool's call; its own validation errors go back to the model. */
  async #restCall(rt: RestTool, ctx: RestCtx) {
    try {
      return await rt.call(ctx);
    } catch (e) {
      if (e instanceof BrokerError) throw e;
      throw new BrokerError('INVALID_INPUT', String((e as Error).message ?? e));
    }
  }

  async #execRead(name: string, args: Record<string, unknown>): Promise<unknown> {
    const rt = REST_BY_NAME.get(name);
    if (rt) {
      await this.#derivedImageGuard(name, args);
      const ctx = await this.#restCtx(rt, args);
      const c = await this.#restCall(rt, ctx);
      return this.#need(this.api.raw).call(this.api, c.method, c.path, c.body);
    }
    switch (name) {
      case 'list_agents': {
        let list = await this.api.listAgents();
        if (typeof args.state === 'string') list = list.filter((a) => a.state === args.state);
        return typeof args.limit === 'number' ? list.slice(0, args.limit) : list;
      }
      case 'get_agent':
        return this.api.getAgent((await this.#resolve(args.agent)).id);
      case 'get_logs':
        return this.api.getLogs(
          (await this.#resolve(args.agent)).id,
          typeof args.lines === 'number' ? args.lines : 50,
        );
      case 'list_members':
        return this.api.listMembers((await this.#resolve(args.agent)).id);
      case 'list_pending':
        return this.api.listPairing((await this.#resolve(args.agent)).id);
      case 'get_pool':
        return this.api.getPool();
      case 'list_events': {
        const id = args.agent !== undefined ? (await this.#resolve(args.agent)).id : undefined;
        const limit = typeof args.limit === 'number' ? args.limit : 20;
        return this.api.listEvents(id, limit);
      }
      case 'get_health':
        return this.api.getHealth((await this.#resolve(args.agent)).id);
      case 'get_usage':
        return this.api.getUsage((await this.#resolve(args.agent)).id);
      case 'get_runtime':
        return this.api.getRuntime();
      case 'list_images':
        return this.api.listImages();
      case 'list_base_images':
        return this.#need(this.api.listBaseImages).call(this.api);
      case 'get_base_build':
        return this.#need(this.api.baseBuild).call(this.api);
      case 'get_image_log': {
        if (typeof args.name !== 'string' || !args.name) throw new BrokerError('INVALID_INPUT', 'Missing image name.');
        return this.api.imageLog(args.name);
      }
      default:
        throw new BrokerError('FORBIDDEN_TOOL', `Not a read tool: ${name}`);
    }
  }

  /** Validate + normalize setup-field declarations with the control plane's
   *  REAL schema, so a proposal that would 400 at PATCH time fails before the
   *  owner is ever shown a card. Friendly defaults for the two fields the
   *  schema requires but a model plausibly omits. */
  #normalizeFields(raw: unknown): Array<Record<string, unknown>> | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) throw new BrokerError('INVALID_INPUT', 'fields must be an array.');
    const filled = raw.map((f) => ({ required: false, target: 'soul', ...(f as object) }));
    const parsed = z.array(TemplateParamSchema).max(24).safeParse(filled);
    if (!parsed.success) {
      throw new BrokerError('INVALID_INPUT', `Bad setup fields: ${parsed.error.issues[0]?.message ?? 'invalid'}.`);
    }
    if (new Set(parsed.data.map((p) => p.key)).size !== parsed.data.length) {
      throw new BrokerError('INVALID_INPUT', 'Setup field keys must be unique.');
    }
    return parsed.data as unknown as Array<Record<string, unknown>>;
  }

  #need<F>(fn: F | undefined): F {
    if (!fn) throw new BrokerError('UPSTREAM_ERROR', 'This server does not support base-image candidates from chat.');
    return fn;
  }

  /** create_agent placement: the LOCAL host and the AI profile most of the
   *  fleet already uses (first profile when the fleet is empty). The model
   *  never chooses placement — the card shows the owner what was picked. */
  async #placement(): Promise<{ hostId: string; aiProfileId: string; aiProfileName: string }> {
    const hosts = await this.api.listHosts();
    const local = hosts.find((h) => h.kind === 'local');
    if (!local) throw new BrokerError('UPSTREAM_ERROR', 'No local host to create the agent on.');
    const profiles = await this.api.listProfiles();
    if (!profiles.length) throw new BrokerError('UPSTREAM_ERROR', 'No AI source configured — add one in the web app first.');
    const agents = await this.api.listAgents();
    const counts = new Map<string, number>();
    for (const a of agents) counts.set(a.aiProfileId, (counts.get(a.aiProfileId) ?? 0) + 1);
    const best = [...profiles].sort(
      (a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0),
    )[0]!;
    return { hostId: local.id, aiProfileId: best.id, aiProfileName: best.name };
  }

  /** Build the concrete Resolved for a mutate, validating inputs up front so a
   *  bad model or code fails BEFORE a confirmation is ever shown. */
  /**
   * A derived image is deleted from its own row, not as a base tag — the
   * route refuses it, which used to happen only after the owner pressed
   * Confirm (2026-09-19). Say so while the card is being written, and name
   * the tool that works. A derived-looking tag with NO row is a leftover
   * image and stays deletable here. delete_base_image is a mutate tool, so
   * this must run when its card is resolved (it sat on the read path only,
   * where it never ran — night review, 2026-09-27).
   */
  async #derivedImageGuard(name: string, args: Record<string, unknown>): Promise<void> {
    if (name === 'delete_base_image' && typeof args.tag === 'string' && args.tag.includes(':derived-')) {
      const imgName = args.tag.split(':derived-')[1] ?? '';
      const { images } = await this.api.listImages();
      const rec = images.find((i) => i.name === imgName);
      if (!rec) return;
      // This machine's copy of a runner's image is deleted as a tag: its record stays (HB-1572).
      const runner = typeof rec.machine?.name === 'string' ? rec.machine.name : undefined;
      if (!runner) {
        throw new BrokerError('INVALID_INPUT',
          `"${args.tag}" is a derived image. Use remove_image with name "${imgName}" — that deletes the image AND forgets its Dockerfile.`);
      }
      // What the route would refuse after Confirm, refused now (HB-1572 review 1): a Rebuild
      // here of it builds this machine's own, and with no copy here there is nothing to delete.
      if (rec.rebuildingHere === true) {
        throw new BrokerError('INVALID_INPUT', `"${args.tag}" is being built on this machine (a Rebuild of "${imgName}"): wait for that build to end.`);
      }
      const here = this.api.listBaseImages ? await this.api.listBaseImages() : undefined;
      if (here && !here.tags.some((t) => t.tag === args.tag && t.exists)) {
        throw new BrokerError('NOT_FOUND', `Nothing to delete on this machine: "${imgName}"'s image is on ${runner}, and this machine has no copy of it.`);
      }
    }
  }

  async #resolveMutate(name: string, args: Record<string, unknown>): Promise<Resolved> {
    const rt = REST_BY_NAME.get(name);
    if (rt) {
      await this.#derivedImageGuard(name, args);
      const ctx = await this.#restCtx(rt, args);
      const call = await this.#restCall(rt, ctx);
      // The names on its card, as every card says them; the tool's own `__` words are made of such names.
      const said: RestCtx = {
        ...ctx,
        agent: ctx.agent && { ...ctx.agent, name: onCard(ctx.agent.name) },
        input: Object.fromEntries(Object.entries(ctx.input).map(([k, v]) => [k, typeof v === 'string' && v.trim() && !k.startsWith('__') ? onCard(v, 200) : v])),
      };
      return {
        agentId: ctx.agent?.id ?? '',
        agentName: ctx.agent?.name ?? '',
        rest: { call, card: rt.card ? rt.card(said, call) : `${name.replace(/_/g, ' ')}`, rebuild: rt.rebuildAfter },
      };
    }
    if (name === 'create_agent') {
      const agentName = args.name;
      if (typeof agentName !== 'string' || !agentName.trim() || agentName.length > 64) {
        throw new BrokerError('INVALID_INPUT', 'Missing or bad agent name.');
      }
      const soul = args.soul;
      if (typeof soul !== 'string' || !soul.trim()) throw new BrokerError('INVALID_INPUT', 'SOUL.md content is required.');
      const clash = (await this.api.listAgents()).find(
        (a) => a.name.toLowerCase() === agentName.trim().toLowerCase(),
      );
      if (clash) {
        throw new BrokerError('INVALID_INPUT', `There is already an agent named "${clash.name}" (${clash.state}). Pick another name.`);
      }
      const spec: AuthorSpec = {
        name: agentName.trim(),
        persona: typeof args.persona === 'string' ? args.persona : undefined,
        soul,
        agentsMd: typeof args.agents_md === 'string' ? args.agents_md : undefined,
        fields: this.#normalizeFields(args.fields),
        ...(await this.#placement()),
      };
      return { agentId: '', agentName: spec.name!, spec };
    }
    if (name === 'build_image' || name === 'rebuild_image' || name === 'remove_image') {
      const imgName = args.name;
      if (typeof imgName !== 'string' || !imgName.trim()) throw new BrokerError('INVALID_INPUT', 'Missing image name.');
      const base = typeof args.base === 'string' && args.base.trim() ? args.base.trim() : undefined;
      const { images } = await this.api.listImages();
      const existing = images.find((i) => i.name === imgName);
      if (name === 'build_image') {
        if (existing) {
          throw new BrokerError('INVALID_INPUT', `"${imgName}" already exists — use rebuild_image to rebuild it.`);
        }
        // Check the name HERE, not when the owner confirms: a card that cannot
        // execute wastes their Confirm and tells the agent nothing (an image
        // named "2026.7.1-2-ch3" was filed and failed on confirm, 2026-09-19).
        const nameProblem = derivedNameProblem(imgName);
        if (nameProblem) throw new BrokerError('INVALID_INPUT', `"${imgName}": ${nameProblem}`);
        const dockerfile = args.dockerfile;
        if (typeof dockerfile !== 'string' || !dockerfile.trim()) {
          throw new BrokerError('INVALID_INPUT', 'Missing Dockerfile lines.');
        }
        return { agentId: '', agentName: imgName, spec: { name: imgName, dockerfile, base } };
      }
      if (!existing) {
        throw new BrokerError('NOT_FOUND', `No derived image named "${imgName}" — list_images shows what exists.`);
      }
      if (name === 'remove_image' && existing.pinnedBy > 0) {
        throw new BrokerError(
          'INVALID_INPUT',
          `"${imgName}" is pinned by ${existing.pinnedBy} agent(s) — unpin them first (each one's Advanced tab, under Runtime: Image → Fleet default).`,
        );
      }
      return { agentId: '', agentName: imgName, spec: { name: imgName, base } };
    }
    if (name === 'build_base_candidate') {
      const rt = await this.api.getRuntime();
      const requested = typeof args.version === 'string' ? args.version.trim() : args.version;
      const label = requested == null || requested === '' ? rt.npmLatest : requested;
      const version = typeof label === 'string' ? buildRelease(label) : undefined;
      if (!version) {
        throw new BrokerError('INVALID_INPUT', 'Give a specific OpenClaw version, e.g. 2026.9.1.');
      }
      const running = await this.#need(this.api.baseBuild).call(this.api);
      if (running.running) throw new BrokerError('INVALID_INPUT', 'A base-image build is already running — check get_base_build.');
      const raw = Array.isArray(args.packages) ? args.packages : [];
      const packages = raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
      const badPkg = packages.find((x) => !/^[a-z0-9][a-z0-9+.-]{0,63}$/.test(x));
      if (badPkg) throw new BrokerError('INVALID_INPUT', `"${badPkg.slice(0, 40)}" is not a package name.`);
      if (packages.length > 8) throw new BrokerError('INVALID_INPUT', 'Eight extra packages at most — a base image is shared by every agent.');
      return { agentId: '', agentName: version, spec: { version, current: rt.imageVersion, packages } };
    }
    if (name === 'try_base_candidate' || name === 'end_base_trial') {
      const agent = await this.#resolve(args.agent);
      // Only where the rebuild that follows is taken, as the page's try
      // picker offers it (HB-0515 review): a failed, provisioning or
      // rebuilding agent's rebuild is refused, after its pin had changed.
      if (agent.state !== 'RUNNING' && agent.state !== 'STOPPED') {
        throw new BrokerError('INVALID_INPUT', `"${agent.name}" is ${agent.state.toLowerCase()}: only a running or stopped agent can ${name === 'try_base_candidate' ? 'try a candidate' : 'end its trial here'}, since it is rebuilt or takes the image at its next start. Once it is running or stopped, ask again.`);
      }
      const imgs = await this.#need(this.api.listBaseImages).call(this.api);
      if (name === 'end_base_trial') {
        // The manager's own pin is deliberate (it never follows a promote), not a trial (night review).
        if (agent.ops) throw new BrokerError('INVALID_INPUT', 'The Hatchabot agent keeps its own image on purpose; it is not trying a candidate.');
        const onCandidate = imgs.tags.find((t) => t.pinned.some((p) => p.id === agent.id && p.state !== 'ARCHIVED') && !t.derived && !t.isDefault); // an archived agent cannot be rebuilt off it
        if (!onCandidate) throw new BrokerError('INVALID_INPUT', `"${agent.name}" isn't trying a candidate image.`);
        return { agentId: agent.id, agentName: agent.name, spec: { tag: onCandidate.tag } };
      }
      const tag = typeof args.tag === 'string' ? args.tag.trim() : '';
      const t = imgs.tags.find((x) => x.tag === tag);
      // Only a real, built, non-default base candidate: never :latest, never a
      // derived image (those carry packages), never something not on disk.
      if (!t || !t.exists) throw new BrokerError('NOT_FOUND', `No built image "${tag}" — list_base_images shows what exists.`);
      if (t.isDefault || t.isLatest) throw new BrokerError('INVALID_INPUT', `${tag} is already the fleet default — nothing to try.`);
      if (t.derived) throw new BrokerError('INVALID_INPUT', `${tag} is a derived image, not a base candidate.`);
      return { agentId: agent.id, agentName: agent.name, spec: { tag, version: t.openclawVersion, current: imgs.defaultInfo?.openclawVersion } };
    }
    const agent = await this.#resolve(args.agent);
    const base: Resolved = { agentId: agent.id, agentName: agent.name };
    switch (name) {
      case 'start_agent':
      case 'stop_agent':
      case 'rebuild_agent':
        return base;
      case 'set_model': {
        const model = args.model;
        if (typeof model !== 'string' || !model) throw new BrokerError('INVALID_INPUT', 'Missing model.');
        // The scorecard's evidence on the card, and a downgrade's risks stated
        // plainly (docs/features.md, "Right-size"): the owner still decides.
        const check = await this.api.modelCheck?.(agent.id, model).catch(() => undefined);
        // Checked as Confirm will check it: the source's own menu and the
        // runtime it runs (the server's model-check). The vendor's catalogue
        // let through a model off the menu that Confirm then refused, and
        // refused one on the menu it had not listed (HB-0597). It stands in
        // only when the server does not say.
        if (check && check.problem !== undefined) {
          if (check.problem) {
            const options = check.offered?.length ? ` Options: ${check.offered.join(', ')}.` : '';
            throw new BrokerError('INVALID_INPUT', `${check.problem}${options}`);
          }
        } else {
          const allowed = await this.api.availableModels(agent.aiProfileId);
          if (!allowed.includes(model)) {
            throw new BrokerError(
              'INVALID_INPUT',
              `"${model}" isn't offered by this agent's source. Options: ${allowed.join(', ') || '(none)'}.`,
            );
          }
        }
        return { ...base, model, ...(check ? { check: { from: check.from, evidence: check.evidence, warnings: check.warnings ?? [], downgrade: !!check.downgrade } } : {}) };
      }
      case 'approve_member': {
        const code = args.code;
        if (typeof code !== 'string' || !/^[A-Za-z0-9]{4,16}$/.test(code)) {
          throw new BrokerError('INVALID_INPUT', 'Invalid pairing code.');
        }
        // The card names WHO the code admits: a code alone let a steered
        // manager file an admit for a stranger the owner could not recognise.
        const waiting = await this.api.listPairing(base.agentId);
        const req = waiting.find((p) => p.code.toUpperCase() === code.toUpperCase());
        if (!req) throw new BrokerError('INVALID_INPUT', `No one is waiting with pairing code ${code} on this agent. list_pending shows who is.`);
        const m = req.meta ?? {};
        const name = [m.firstName, m.lastName].filter(Boolean).join(' ');
        const who = [name && `“${onCard(name)}”`, m.username && `@${onCard(m.username)}`].filter(Boolean).join(' ') || 'someone with no name set';
        // The waiting request's own spelling: the approve route matches it
        // exactly (regression review, 2026-09-28).
        return { ...base, code: req.code, who };
      }
      case 'remove_member': {
        const userId = args.userId;
        if (typeof userId !== 'string' || !userId) throw new BrokerError('INVALID_INPUT', 'Missing userId.');
        const members = await this.api.listMembers(agent.id);
        const member = members.find((m) => m.userId === userId);
        if (!member) throw new BrokerError('INVALID_INPUT', `"${agent.name}" has no member "${userId}". Its members: ${members.map((m) => `${m.displayName ?? '(no name)'} (${m.userId})`).join(', ') || '(none)'}.`);
        return { ...base, userId, who: member.displayName && `“${onCard(member.displayName)}”` };
      }
      case 'update_definition': {
        const soul = typeof args.soul === 'string' ? args.soul : undefined;
        const agentsMd = typeof args.agents_md === 'string' ? args.agents_md : undefined;
        // An empty replacement zero-bytes a live file — mirror create_agent's
        // refusal instead of trusting the schema's advisory minLength.
        if (soul !== undefined && !soul.trim()) throw new BrokerError('INVALID_INPUT', 'soul must not be empty.');
        if (agentsMd !== undefined && !agentsMd.trim()) throw new BrokerError('INVALID_INPUT', 'agents_md must not be empty.');
        const persona = typeof args.persona === 'string' ? args.persona : undefined;
        const fields = this.#normalizeFields(args.fields);
        if (soul === undefined && agentsMd === undefined && persona === undefined && fields === undefined) {
          throw new BrokerError('INVALID_INPUT', 'Nothing to change — give soul, agents_md, persona, or fields.');
        }
        // Diff stats against what's live NOW, so the card says how big the
        // change is, not just that there is one. One that cannot be read (a
        // stopped agent's) is not filed: nothing would hold the card to it.
        const filed: Array<ReturnType<typeof filedFrom>> = [];
        for (const [label, next] of [['SOUL.md', soul], ['AGENTS.md', agentsMd]] as const) {
          if (next === undefined) continue;
          const cur = await this.api.getFile(agent.id, label).then((f) => f.content, (err: Error) => {
            throw new BrokerError('INVALID_INPUT', `Nothing was filed: this would replace all of "${agent.name}"'s ${label}, which cannot be read now: ${err.message} Once it can be, read it, then propose this again.`);
          });
          // It was given only the beginning of it (read_agent_file), and this replaces the whole file (HB-2144).
          if (cur.length > DEFINITION_CHARS) {
            throw new BrokerError('INVALID_INPUT', `Nothing was filed: "${agent.name}"'s ${label} is ${cur.length.toLocaleString('en-US')} characters, and read_agent_file gives you the first ${DEFINITION_CHARS.toLocaleString('en-US')} at most, so replacing it from that would lose the rest. The owner can change it in Hatchabot, in the agent's settings under Personality. Once it is no longer than ${DEFINITION_CHARS.toLocaleString('en-US')} characters, you can propose changes to it again.`);
          }
          filed.push(filedFrom(label, next, cur));
        }
        return { ...base, spec: { soul, agentsMd, persona, fields, diff: filed.map((f) => f.diff).join(' · ') || undefined, from: Object.assign({}, ...filed.map((f) => f.from)) as Record<string, string> } };
      }
      default:
        throw new BrokerError('FORBIDDEN_TOOL', `Not a mutate tool: ${name}`);
    }
  }

  /**
   * A rebuild runs in the background: its answer is "accepted". Followed to
   * its end, so a confirmed card says rebuilt (or why not) rather than ✅ at
   * once (#127). An API without `raw` cannot follow: said as accepted.
   */
  /** `afterChange`: to apply a change just made, so a stopped or sleeping agent stays so and has it when it next starts (HB-0420). */
  async #rebuild(agentId: string, opts: { afterChange?: boolean } = {}): Promise<string | void> {
    const out = await this.api.rebuildAgent(agentId, opts.afterChange ? { stoppedWaits: true } : undefined);
    const saved = out as { atNextStart?: boolean; rebuildMessage?: string } | null;
    if (saved?.rebuildMessage) return saved.rebuildMessage;
    if (saved?.atNextStart) return 'It is not running, so it stays that way: this applies when it next starts.';
    const raw = this.api.raw;
    if (!raw) return 'The rebuild has started.';
    return (await followOperation(out, (path) => raw.call(this.api, 'GET', path))) ?? undefined;
  }

  async #execMutate(name: string, r: Resolved): Promise<string | void> {
    if (r.rest) {
      const raw = this.#need(this.api.raw);
      const out = await raw.call(this.api, r.rest.call.method, r.rest.call.path, r.rest.call.body);
      // A long change answers 202 { operation } and goes on in the background
      // (operations.ts, phase 3): follow it, so "done" means done.
      const followed = await followOperation(out, (path) => raw.call(this.api, 'GET', path));
      // What the answer itself says goes with it: a clone's lines on what it
      // could not copy were dropped once its setup was followed (HB-0572).
      const done = REST_BY_NAME.get(name)?.done?.(out);
      if (followed) return [followed, done].filter(Boolean).join('\n');
      if (r.rest.rebuild && r.agentId) {
        const rebuilt = await this.#rebuild(r.agentId, { afterChange: true });
        return [done, rebuilt].filter(Boolean).join('\n') || undefined;
      }
      return done;
    }
    switch (name) {
      case 'build_image':
        return this.api.buildImage({ name: r.spec!.name!, dockerfile: r.spec!.dockerfile!, base: r.spec!.base });
      case 'rebuild_image':
        return this.api.rebuildImage(r.spec!.name!, r.spec!.base);
      case 'remove_image':
        return this.api.removeImage(r.spec!.name!);
      case 'build_base_candidate':
        return this.#need(this.api.buildBaseCandidate).call(this.api, r.spec!.version, r.spec!.packages);
      case 'try_base_candidate':
      case 'end_base_trial': {
        // Its state again at confirm: a card filed while it ran or was stopped
        // may be confirmed after it failed or began a rebuild, whose rebuild is
        // refused after its pin had changed (release review of wave 4).
        const now = await this.api.getAgent(r.agentId);
        if (now.state !== 'RUNNING' && now.state !== 'STOPPED') {
          throw new BrokerError('INVALID_INPUT', `"${now.name}" is ${now.state.toLowerCase()} now, so nothing was changed: only a running or stopped agent can ${name === 'try_base_candidate' ? 'try a candidate' : 'end its trial here'}. Once it is running or stopped, ask again.`);
        }
        await this.#need(this.api.setAgentImage).call(this.api, r.agentId, name === 'try_base_candidate' ? r.spec!.tag! : null);
        return this.#rebuild(r.agentId, { afterChange: true });
      }
      case 'create_agent': {
        const s = r.spec!;
        const created = await this.api.createAgent({
          name: s.name!,
          persona: s.persona,
          aiProfileId: s.aiProfileId!,
          hostId: s.hostId!,
          // Like the New agent form: no Telegram bot unless the owner adds one on its Telegram tab (HB-0534).
          telegram: false,
        });
        // Files land on the agent's volume, which exists only once the agent
        // is RUNNING — wait for provisioning (container up).
        const deadline = this.#now() + this.#pollTimeoutMs;
        let cur = created;
        while (cur.state !== 'RUNNING') {
          // Parked for a person: no spare bot in the pool, so it waits for a
          // BotFather token (or to be made web-only) — that is not "provisioning".
          if ((cur as { pendingAction?: { type?: string } }).pendingAction?.type === 'bot_token') {
            throw new Error('created, but there was no spare Telegram bot: it is waiting for a bot token (or for "Web only" in the web app). Once it is RUNNING, propose update_definition to apply the definition');
          }
          if (cur.state === 'FAILED') {
            throw new Error(`created, but provisioning failed${cur.stateReason ? `: ${cur.stateReason}` : ''} — fix it in the web app, then propose update_definition`);
          }
          if (this.#now() > deadline) {
            throw new Error('created, but still provisioning — once it is RUNNING, propose update_definition to apply the definition');
          }
          await new Promise((res) => setTimeout(res, this.#pollIntervalMs));
          cur = await this.api.getAgent(created.id);
        }
        await this.api.putFile(created.id, 'SOUL.md', s.soul!);
        if (s.agentsMd !== undefined) await this.api.putFile(created.id, 'AGENTS.md', s.agentsMd);
        if (s.fields?.length) await this.api.patchAgent(created.id, { parameters: s.fields });
        return;
      }
      case 'update_definition': {
        const s = r.spec!;
        // Both files are judged before the first is written, then each by its own write.
        const files = await filesToWrite(s, (name) => this.api.getFile(r.agentId, name));
        /** A later step's failure says what was done before it. */
        const after = (done: typeof files, left: string) => (err: Error): never => {
          throw done.length ? new Error(`${done.map((f) => f.name).join(' and ')} ${done.length > 1 ? 'were' : 'was'} replaced, but not ${left}: ${err.message}`) : err;
        };
        // File writes first (each takes its own pre-edit snapshot server-side).
        for (const [i, f] of files.entries()) {
          await this.api.putFile(r.agentId, f.name, f.text, f.revision).catch(after(files.slice(0, i), f.name));
        }
        const patch: { persona?: string; parameters?: Array<Record<string, unknown>> } = {};
        if (s.persona !== undefined) patch.persona = s.persona;
        if (s.fields !== undefined) patch.parameters = s.fields;
        if (Object.keys(patch).length) await this.api.patchAgent(r.agentId, patch).catch(after(files, 'its persona or setup fields'));
        return;
      }
      case 'start_agent': {
        // A change was waiting for its start: it comes up rebuilt, in the
        // background. Followed, as rebuild_agent is: a ✅ at once said started
        // while it was still queued, or about to fail (HB-0562).
        const out = await this.api.startAgent(r.agentId);
        if (!(out as { rebuilding?: boolean } | null)?.rebuilding) return;
        const raw = this.api.raw;
        if (!raw) return REBUILT_AT_START;
        return (await followOperation(out, (path) => raw.call(this.api, 'GET', path))) ?? REBUILT_AT_START;
      }
      case 'stop_agent':
        return this.api.stopAgent(r.agentId);
      case 'rebuild_agent':
        return this.#rebuild(r.agentId);
      case 'set_model':
        return this.api.setModel(r.agentId, r.model!);
      case 'approve_member':
        return this.api.approvePairing(r.agentId, r.code!);
      case 'remove_member':
        return this.api.removeMember(r.agentId, r.userId!);
      default:
        throw new BrokerError('FORBIDDEN_TOOL', `Not a mutate tool: ${name}`);
    }
  }
}

/** Statuses of an operation that is not over (operations.ts). */
const OP_ACTIVE = new Set(['queued', 'running', 'interrupted']);
/** …and of one that ended without making its change. */
const OP_FAILED = new Set(['failed', 'rolled_back']);

/**
 * A call that answered { operation }: an operation under way (a 202) is
 * followed by GET /v1/operations/:id until it is over (up to `limitMs`); one
 * the answer already settled (a recovery that ran, held again or ended) is
 * read as it is. Either way it says how it ended, step and all. Undefined
 * when the answer is no operation (the old synchronous shape). One that
 * failed or was rolled back throws, with its outcome as the message.
 *
 * Only an active one was read: a held or failed answer was dropped, and the
 * card said ✅ with neither its outcome nor its choices (audit #079). An
 * agent's record also carries its own operation (publicAgent), a held one
 * included: that is the agent's state, not this call's answer, so it is
 * followed only while under way, as before.
 */
export async function followOperation(
  out: unknown,
  get: (path: string) => Promise<unknown>,
  opts: { limitMs?: number; everyMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<string | undefined> {
  const answer = out as { operation?: unknown; slug?: unknown } | null;
  const op = answer?.operation as { id?: unknown; status?: unknown } | undefined;
  if (!op || typeof op !== 'object' || typeof op.id !== 'string' || typeof op.status !== 'string') return undefined;
  if (!OP_ACTIVE.has(op.status) && typeof answer?.slug === 'string') return undefined;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (opts.limitMs ?? 180_000);
  let now = op as Record<string, unknown>;
  while (OP_ACTIVE.has(String(now.status))) {
    now = (await get(`/v1/operations/${encodeURIComponent(op.id)}`)) as Record<string, unknown>;
    if (!OP_ACTIVE.has(String(now.status))) break;
    if (Date.now() > deadline) {
      const at = now.stepN ? ` (step ${String(now.stepN)} of ${String(now.steps)}: ${String(now.stepLabel ?? '')})` : '';
      return `${String(now.title ?? now.kindLabel ?? 'It')} is still under way${at} — list_operations shows how it goes (operation ${op.id}).`;
    }
    await sleep(opts.everyMs ?? 1500);
  }
  const result = now.result as { safetySnapshotId?: string } | undefined;
  const choices = (now.recovery as { actions?: Array<{ action: string; label: string }> } | undefined)?.actions ?? [];
  // It ended without doing the change: a failure, not a ✅ with the reason
  // under it (#150). The caller's confirm turns this into "⚠ Failed — …".
  if (OP_FAILED.has(String(now.status))) throw new Error(String(now.outcome ?? now.summary ?? 'It did not finish.'));
  return [
    String(now.outcome ?? now.summary ?? 'Done.'),
    now.status === 'held' && choices.length ? `It is waiting for the owner's choice (recover_operation ${op.id}): ${choices.map((c) => `"${c.action}" — ${c.label}`).join('; ')}.` : '',
    result?.safetySnapshotId ? `Undo with restore_snapshot ${result.safetySnapshotId}.` : '',
  ].filter(Boolean).join(' ');
}

const previewOf = (label: string, text: string, maxChars: number): string => {
  const all = text.split('\n');
  const lines = all.slice(0, 14).join('\n');
  const clipped = lines.length > maxChars ? lines.slice(0, maxChars) + '…' : lines;
  // Never let a clipped preview read as complete — the model can be steered
  // by injected text, and hostile content below the fold is exactly what a
  // reviewer must know exists. The bot also sends the FULL content as
  // separate messages before the card (see ManagementBot.#postCard).
  const hidden = clipped.length < text.length ? `\n⋯ +${Math.max(all.length - 14, 1)} more line(s) NOT shown here` : '';
  return `――― ${label} ―――\n${clipped}${hidden}`;
};

/** Human-facing confirmation text — the RESOLVED target, never the raw input.
 *  Authoring proposals are multi-line: the card IS the review surface. */
export function summarize(tool: string, resolved: Resolved): string {
  if (resolved.rest) return resolved.rest.card;
  const r = { ...resolved, agentName: onCard(resolved.agentName, 200) };
  if (tool === 'build_image') {
    const s = r.spec!;
    return [
      `🧱 Build derived image "${r.agentName}"${s.base ? ` FROM ${s.base}` : ' (fleet base)'}`,
      previewOf('Dockerfile lines', s.dockerfile ?? '', 700),
    ].join('\n');
  }
  if (tool === 'rebuild_image') {
    return `🧱 Rebuild image "${r.agentName}"${r.spec?.base ? ` onto ${r.spec.base}` : ' (same base)'}`;
  }
  if (tool === 'remove_image') {
    return `🗑 Delete derived image "${r.agentName}"`;
  }
  if (tool === 'build_base_candidate') {
    return `🧪 Build a base-image CANDIDATE for OpenClaw ${r.spec?.version}` +
      (r.spec?.packages?.length ? `, with ${r.spec.packages.join(', ')} added` : '') +
      `\nThe fleet keeps running ${r.spec?.current ? `OpenClaw ${r.spec.current}` : 'its current image'}. Nothing changes for any agent until you try the candidate on one agent, and then press Promote in the web app (Settings → Advanced → Runtime images).`;
  }
  // As the page's confirms say it (HB-0515): only a running agent rebuilds.
  // A stopped or sleeping one stays so and takes the image at its next start
  // (the rebuild asks stoppedWaits; HB-0469). Which it is, is its state when
  // the card is confirmed, not when it was filed: the card says both, and the
  // answer to the confirm says what happened (the rebuild's own reply).
  if (tool === 'try_base_candidate') {
    return `🧪 Try ${r.spec?.tag}${r.spec?.version ? ` (OpenClaw ${r.spec.version})` : ''} on "${r.agentName}"` +
      '\nPins this one agent to the candidate. If it is running when you confirm, it rebuilds then (memory kept; briefly offline); if it is stopped or asleep, it stays that way and moves onto it when it next starts. Every other agent keeps its current image. Undo with end_base_trial.';
  }
  if (tool === 'end_base_trial') {
    return `↩ End the trial on "${r.agentName}": unpin it from ${r.spec?.tag}. If it is running when you confirm, it rebuilds onto the fleet default then (memory kept; briefly offline); if it is stopped or asleep, it stays that way and moves onto the fleet default when it next starts.`;
  }
  if (tool === 'create_agent' || tool === 'update_definition') {
    const s = r.spec!;
    const head =
      tool === 'create_agent'
        ? `🧬 Create agent "${r.agentName}"\nAI: ${onCard(s.aiProfileName)} · host: this machine`
        : `✏️ Update definition of "${r.agentName}"`;
    const parts: string[] = [head];
    if (s.persona !== undefined) parts.push(`persona: ${s.persona.slice(0, 200)}`);
    if (tool === 'create_agent') {
      const files = [`SOUL.md ${s.soul!.split('\n').length} lines`];
      if (s.agentsMd !== undefined) files.push(`AGENTS.md ${s.agentsMd.split('\n').length} lines`);
      parts.push(files.join(' · '));
    } else if (s.diff) {
      parts.push(s.diff);
    }
    if (s.fields?.length) {
      parts.push(`Setup fields (${s.fields.length}): ${s.fields.map((f) => String(f.key)).join(', ')}`);
    }
    if (s.soul !== undefined) parts.push(previewOf('SOUL.md', s.soul, 900));
    else if (s.agentsMd !== undefined) parts.push(previewOf('AGENTS.md', s.agentsMd, 900));
    const text = parts.join('\n');
    return text.length > 2000 ? text.slice(0, 2000) + '…' : text;
  }
  switch (tool) {
    case 'start_agent':
      return `▶ Start "${r.agentName}"`;
    case 'stop_agent':
      return `⏹ Stop "${r.agentName}"`;
    case 'rebuild_agent':
      return `🔄 Rebuild "${r.agentName}" (memory kept)`;
    case 'set_model': {
      const head = r.check?.from && r.check.from !== r.model
        ? `Set "${r.agentName}" model: ${r.check.from} → ${r.model}${r.check.downgrade ? ' (a smaller or cheaper model)' : ''}`
        : `Set "${r.agentName}" model → ${r.model}`;
      return [head, r.check?.evidence, ...(r.check?.warnings ?? []).map((w) => `⚠ ${w}`)].filter(Boolean).join('\n');
    }
    case 'approve_member':
      return `✅ Admit ${r.who ?? 'the person with pairing code ' + r.code} (code ${r.code}) to "${r.agentName}"`;
    case 'remove_member':
      return `Remove ${r.who ? `${r.who} (${onCard(r.userId, 200)})` : `member ${onCard(r.userId, 200)}`} from "${r.agentName}"`;
    default:
      return `${tool} on "${r.agentName}"`;
  }
}
