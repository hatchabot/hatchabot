import type { AgentApp } from '../../store/store.js';
import { downloadFile, isLargeCopy, MAX_COPY_HEADER, MAX_COPY_JSON_BYTES, readCopyUpload, type UploadOptions, UploadedCopy } from './downloadFile.js';
import { Readable } from 'node:stream';
import { boundedOperationOutcome, redactConsoleIdentities } from '../../domain/consoleIdentityShape.js';
import { requireSettledClass } from '../coordination/classDetach.js';
import { telegramCredentialOwner } from '../../channels/telegramSpare.js';
import { isPublishedRelease } from '../../openclaw/compatibility.js';
import { stopAndConfirm } from '../coordination/quiesce.js';
import { noteCopy } from '../coordination/dockerHold.js';
import { CHANNEL_TOKEN_ENV, PORTABLE_STATE_DIR_ERROR } from '../../providers/portableConfig.js';
import { moveCrossesDown } from '../../openclaw/configWriter.js';
import { validIcon, validIconColor } from '../homeScreen/agentIcons.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants as zlibConstants, createGzip, gzip, gunzip, gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { semaphore } from '../../util/queues.js';
import { z } from 'zod';
import { CuratedSkillSelectionSchema } from '../../openclaw/skills.js';
import { DERIVED_HERE, type Agent, type AIProfile, type DerivedImage, type GroupAccess, type Host, type MemberRole, type TemplateParam } from '../../domain/types.js';
import { buildRuntimeSpec, forgetEmbedDecision, recordApplied } from '../provisioning/runtimeSpec.js';
import { reindexMemoryIfSwitched } from '../provisioning/memoryIndex.js';
import { runRebuildHook, waitForHealthy, waitForSkillsSettled } from '../provisioning/readiness.js';
import type { ProvisionDeps } from '../provisioning/provisionDeps.js';
import { slugify } from '../../domain/slug.js';
import { busyDone, heldFor, markBusy, AgentBusyError } from '../coordination/busy.js';
import { clearStaleRuntimePins } from '../sources/runtimePins.js';
import { beginOperation, forgetFilesReplacing, handleFor, rethrowIfCrash, type OpHandle } from '../coordination/operations.js';
import { clientEnvProblem, ENV_NAME_RE, envValueProblem, MAX_IMPORTED_ENV_VARS, reservedEnvProblem } from '../../domain/envPolicy.js';
import { buildRecipeInTurn, copyOfRecord, IMAGE_TURN_WAIT_MS, imageTagTurn, derivedByTag, namedHere, recipeFor, recipeProblem, recordBuilds, recordIsOn, recordMachine, sameImageHere, standInAmong, type ImageRecipe } from '../machines/imageRecipe.js';
import { fitWords, imageVersionForMove, isDerived, runningVersionForMove, parseBuildInputs } from '../machines/buildInputs.js';
import { DERIVED_TAG_PREFIX } from '../machines/derivedImage.js';
import { defaultMemoryCap, formatMemoryCap, memberMemoryMax, parseMemoryCap } from '../../domain/memoryCap.js';
import { formatSwapAllowance, parseSwapAllowance } from '../../domain/swap.js';
import { imageRepository } from '../../domain/imageRepository.js';
import { posix } from 'node:path';
import { MAX_FILE_BYTES } from '../files/snapshots.js';
import { MAX_TEMPLATE_PARAMS } from './templateLimits.js';
import { PARAM_KEY_RE, TemplateParamSchema } from '../../domain/templateParams.js';
import { MAX_DATA_SOURCES, MAX_MOUNT_NAME } from '../apps/dataSourceLimits.js';
import { FOLDER_TO_CONFIRM, folderShare, foldersStillAsked, MAX_FOLDERS_ASKED, sourceNamesTaken, type FolderAsked } from '../apps/folderShare.js';
import { validGitMountName, normalizeGitUrl } from '../apps/gitSource.js';
import { accountsToCarry, attachCarried, MAX_CARRIED_ACCOUNTS, waitingWords, type CarriedAccount } from '../google/carriedAccounts.js';
import { isAccountEmail } from '../google/googleConnections.js';
import type { PortableCopyConfig, RuntimeProvider } from '../../providers/provider.js';
import { manifestSchema as appManifestSchema } from '../apps/apps.js';
import { TelegramUnavailableError } from '../../channels/telegramManual.js';
import { ranOnAnEarlierSource } from '../usage/usageReadings.js';
import { SOURCE_MODELS_MAX } from '../sources/aiSources.js';
import { briefCause } from '../../domain/redact.js';

/**
 * Export/import: an agent as a single portable file, so "move it to another
 * machine" is download-here, upload-there (§ the distributed-hosts direction).
 *
 * The legacy archive is gzipped JSON: a manifest (identity, members, channel + bot
 * token when moving, AI hints) plus the runtime volume snapshot base64-inlined.
 * Larger downloads carry the manifest followed by the tgz (downloadFile.ts).
 * Kept files restore web-only. Both kinds can contain private credentials.
 *
 * The cardinal rule of a move: the source copy must never poll again once the
 * import runs — Telegram delivers each message to exactly one poller, and two
 * copies flip-flop. Export therefore leaves the source agent STOPPED.
 */

export const EXPORT_FORMAT = 'hatchabot-export';
/** Files exported before the rename. */
export const LEGACY_EXPORT_FORMAT = 'agentclaw-export';
export const EXPORT_VERSION = 1;

/** How much of the gzip the peek decompresses first, and the most that may
 *  come out of it (a bomb's prefix throws, and the full read below decides). */
const PEEK_IN_BYTES = 4096;
const PEEK_OUT_BYTES = 8 * 1024 * 1024;
/** Both exporters write `format` first. */
const FORMAT_HEAD = /^\s*\{\s*"format"\s*:\s*"([^"\\]{1,64})"/;

/** Best-effort read of an archive's `format` tag (no full validation), so one
 *  Import path can route a Download (full agent) vs a Share (template) file.
 *  Bounded like the real import — a bomb (or anything unreadable) yields
 *  `undefined`, which the caller treats as a full restore that re-validates.
 *  Only the first few KB are decompressed: the whole archive (up to 256 MB of
 *  inlined volume) was decompressed here and then again by the import
 *  (HB-0075). A file that does not begin with `format` is read whole, off
 *  the event loop: on it, up to 256 MB held every other request (HB-1162). */
export async function peekFormat(data: Buffer): Promise<string | undefined> {
  try {
    const head = gunzipSync(data.subarray(0, PEEK_IN_BYTES), {
      finishFlush: zlibConstants.Z_SYNC_FLUSH, maxOutputLength: PEEK_OUT_BYTES,
    }).toString('utf8');
    const m = FORMAT_HEAD.exec(head);
    if (m) return m[1];
  } catch {
    /* not gzip, or a prefix that inflates past the bound: the full read decides */
  }
  try {
    const o = await inflateWhole(data, MAX_STATE_BYTES, (json) => JSON.parse(json) as { format?: unknown });
    return typeof o?.format === 'string' ? o.format : undefined;
  } catch {
    return undefined;
  }
}

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
/**
 * Whole files inflated at once, across the process. Off the event loop
 * nothing ordered them any more: as many imports as were sent at once (one
 * gzip bomb, sent over and over) each inflated up to 256 MB together
 * (HB-1162). Its waiters are a lock's: they end with their requests.
 */
const WHOLE_INFLATES_AT_ONCE = 2;
const inflating = semaphore(WHOLE_INFLATES_AT_ONCE);
/**
 * A gzip file inflated whole on zlib's threads, at most `maxOutputLength`
 * bytes, and `read` from its text while the slot is held, so what it
 * inflated to is let go before the next takes the slot. Throws as gunzip
 * and `read` throw.
 */
export async function inflateWhole<T>(data: Buffer, maxOutputLength: number, read: (text: string) => T): Promise<T> {
  return inflatedWhole(data, maxOutputLength, (bytes) => read(bytes.toString('utf8')));
}
/** inflateWhole's bytes, before they are text, read (and awaited) while the slot is held. */
async function inflatedWhole<T>(data: Buffer, maxOutputLength: number, read: (bytes: Buffer) => T | Promise<T>): Promise<T> {
  await inflating.acquire();
  try {
    return await read(await gunzipAsync(data, { maxOutputLength }));
  } finally {
    inflating.release();
  }
}
/** The state's bytes taken at a time: a multiple of 3, so its pieces' base64 is the whole's. */
const STATE_PIECE_BYTES = 3 * 256 * 1024;
/** The state's base64 read back at a time: a multiple of 4, so each piece decodes alone. */
const STATE_READ_CHARS = 4 * 256 * 1024;
/** How packExport's manifest ends: its last key, the state, then the object's close. */
const STATE_KEY = Buffer.from(',"state":"', 'latin1');
const STATE_TAIL = /^[A-Za-z0-9+/_-]*={0,2}$/;

/**
 * A full copy's file read back without holding the event loop for its
 * state (HB-1168): the manifest's JSON is parsed with its state left out
 * (`state` is ''), and the state's base64 decoded a piece at a time into
 * `state`, other work running between the pieces. Parsed whole, a large
 * agent's (up to 192 MiB of state) stopped every other request for a third
 * of a second or more, and held its text three times over. A file not laid
 * out as packExport writes it (its state not last, or anything but base64
 * in it) is parsed whole, as before, and `state` is left out: the caller
 * decodes `raw.state`. Throws as gunzip and JSON.parse throw.
 */
export async function unpackExport(data: Buffer): Promise<{ raw: unknown; state?: Buffer }> {
  return inflatedWhole(data, MAX_STATE_BYTES, async (bytes) => {
    const whole = () => ({ raw: JSON.parse(bytes.toString('utf8')) as unknown });
    const end = bytes.length - 2;
    const at = bytes.lastIndexOf(STATE_KEY);
    if (at < 0 || bytes[end] !== 0x22 || bytes[end + 1] !== 0x7d) return whole();
    let raw: unknown;
    // Up to and with the comma: an ASCII byte, never inside a character.
    try { raw = JSON.parse(`${bytes.toString('utf8', 0, at + 1)}"state":""}`); } catch { return whole(); }
    const from = at + STATE_KEY.length;
    // The key's own quote taken for the string's close (`"state":"}`): not JSON.
    if (from > end) return whole();
    const state = Buffer.allocUnsafe(Math.ceil((end - from) / 4) * 3);
    let made = 0;
    for (let i = from; i < end; i += STATE_READ_CHARS) {
      const piece = bytes.toString('latin1', i, Math.min(end, i + STATE_READ_CHARS));
      const last = i + STATE_READ_CHARS >= end;
      // A whole piece decodes to all of its bytes only when every character
      // is base64's (anything else is skipped, '=' ends it): then the JSON's
      // string is plain, and decoded alone it is what the whole decodes to.
      if (last && !STATE_TAIL.test(piece)) return whole();
      const wrote = state.write(piece, made, 'base64');
      if (!last && wrote !== piece.length / 4 * 3) return whole();
      made += wrote;
      if (!last) await new Promise<void>((r) => setImmediate(r));
    }
    return { raw, state: state.subarray(0, made) };
  });
}

/**
 * The file: the manifest's JSON with `state` as the state's base64,
 * gzipped. The same bytes as gzipSync(JSON.stringify(manifest with its
 * state)), made without holding the server's event loop (HB-0925): the
 * state goes in as base64 a piece at a time, and zlib compresses on its own
 * threads. Done whole, a large agent (up to 192 MiB of state) stopped every
 * other request and timer for seconds, and held the state three times over
 * (its base64, the JSON, that JSON's bytes) on the way. `state` is the
 * manifest's last key, so its JSON ends with it; were it not, the file is
 * made whole, as before, compressed off the loop all the same.
 */
export async function packExport(manifest: ExportManifest, state: Buffer): Promise<Buffer> {
  const json = JSON.stringify({ ...manifest, state: '' });
  const end = '"state":""}';
  if (!json.endsWith(end)) return gzipAsync(Buffer.from(JSON.stringify({ ...manifest, state: state.toString('base64') }), 'utf8'));
  const out: Buffer[] = [];
  // A pipeline: each piece waits for the gzip to take it (what is held at
  // once stays bounded), and an error anywhere rejects this one promise.
  // A listener added per wait was never removed (a warning past ten), and a
  // zlib error during one left a rejection nothing awaited (review of HB-0925).
  await pipeline(
    async function* pieces() {
      yield Buffer.from(json.slice(0, -2), 'utf8'); // up to and with `"state":"`
      for (let at = 0; at < state.length; at += STATE_PIECE_BYTES) {
        yield Buffer.from(state.subarray(at, at + STATE_PIECE_BYTES).toString('base64'), 'latin1');
      }
      yield Buffer.from('"}', 'utf8');
    },
    createGzip(),
    async (gzipped: AsyncIterable<Buffer>) => { for await (const c of gzipped) out.push(c); },
  );
  return Buffer.concat(out);
}

export interface ExportedDataSource {
  kind: 'folder' | 'git';
  access: 'ro' | 'rw';
  mountName: string;
  hostPath?: string;
  mountAtHostPath?: boolean;
  setupBinding?: boolean;
  repoUrl?: string;
  pubKey?: string;
  /** The deploy key's private half (git with a key). */
  deployKey?: string;
}

export interface ExportManifest {
  openclawVersion?: string;
  format: typeof EXPORT_FORMAT;
  version: number;
  exportedAt: string;
  agent: {
    name: string;
    slug: string;
    persona: string;
    memberPersona?: string | null;
    curatedSkills?: string[];
    /** Always true, and read by nothing here: written only because Hatchabot
     *  before v2.170.0 refuses a copy without it (HB-0094). */
    sharedMemory?: true;
    /** Host folders it could read. Paths are machine-specific — carried as a
     *  declaration so the destination can check them, never auto-applied. */
    sharedPaths?: string[];
    /** Its data sources (Settings → Data). A repo travels whole, deploy key included
     *  (the file is a credential already); a folder is a declaration the destination
     *  re-adds only when the same path is there and safe (audit, 2026-10-23: they
     *  were dropped, and the clone's key stayed on the volume untracked). */
    dataSources?: ExportedDataSource[];
    /**
     * The folders of the machine it was on that an import there was asked for
     * and its owner has not added (HB-1999): never data sources, which every
     * release mounts where the path is there. A release from before HB-1999
     * drops the key (its schema strips what it does not know); this one
     * lists them to the owner as it lists a copy's folders.
     */
    foldersAsked?: FolderAsked[];
    /** The Google accounts attached to it, whose sign-ins ride its volume (HB-2135): an older release drops the key, as above. */
    googleAccounts?: CarriedAccount[];
    /** Home-screen icon (one emoji) and its tint. */
    icon?: string;
    iconColor?: string;
    /** Per-agent model override. Applied on import only if the destination
     *  profile's menu still offers it; otherwise dropped to the default. */
    model?: string;
    /** Its own memory cap and swap allowance ("12g", "off"). Applied on import
     *  within the destination's rules (importedLimits); absent = its default. */
    memoryCap?: string;
    swapAllowance?: string;
    /** Its setup fields, the values in force and the raw {{placeholder}} layer
     *  they render into (Agent.parameters/paramValues/paramFiles): without them a
     *  restored copy could not be re-configured or re-shared (audit #005). */
    setup?: { parameters: TemplateParam[]; values?: Record<string, string>; files?: { soul?: string; agents?: string; persona?: string; originalHashes?: Agent['templateFileHashes'] } };
    /** The switches provisioning writes into its runtime config. Left behind,
     *  the second provision of an import wrote them off over the restored
     *  config: its browser and trigger scripts stopped (audit #007). */
    switches?: { browser?: boolean; cronTriggers?: boolean; richMessages?: boolean; groupAccess?: GroupAccess; filesMaxMb?: number };
    /** Its installed app's record (agent_apps): the code, config and tasks ride
     *  the volume, and this is what Update, Roll back and Stop app manage them
     *  by (audit #006). Who may use those is judged where they are asked. */
    app?: Omit<AgentApp, 'agentId'>;
  };
  /**
   * `ranOn`: the source its container ran on there (its applied source), and
   * `ranBefore`: an earlier one it ran on before that, when its record kept
   * one (usageReadings' ranOnAnEarlierSource). Its transcripts come with it,
   * so its lifetime totals here include that time: the import marks them so
   * when it lands on another source (HB-1551). Ids of the other machine,
   * looked up here only to tell a copy made here (its web chat, HB-2186);
   * absent in older files, which stay unmarked.
   */
  ai: { vendor: string; model: string; models?: string[]; ranOn?: string; ranBefore?: string };
  /** The copy tells its recipient which credentials stayed on the source. */
  omitted?: string[];
  /** Absent when the agent travels without a Telegram bot. */
  channel?: { kind: 'telegram'; accountId: string; deepLink: string; botToken: string };
  memberships: Array<{
    userId: string;
    role: MemberRole;
    displayName?: string;
    channelUserId?: string;
    status: 'active' | 'revoked';
    /** Chats with it on the web, by an account of the Hatchabot it was made on (HB-2186). */
    webChat?: boolean;
  }>;
  /**
   * Per-agent env vars WITH their secret values. A full export is a private
   * identity backup (it already carries the bot token — treat like a
   * password); an agent that arrives without its env secrets is silently
   * broken, which is worse. Templates (template.ts) still carry NAMES only.
   */
  envVars?: Array<{ name: string; value: string }>;
  /**
   * The image it is pinned to, as a RECIPE (base + extra packages + a derived
   * image's Dockerfile lines), never the image itself. The destination uses
   * its own copy if it has one, and otherwise builds it only when its owner
   * says so, after seeing what would run. `problem`: why no recipe could be
   * written (the export still works; the agent lands on the default image).
   */
  image?: { tag: string; recipe?: Omit<ImageRecipe, 'tag'>; problem?: string };
  /** base64 gzipped tarball of the OpenClaw state dir. */
  state: string;
}


/** Cleanup is unconfirmed: a peer must keep its source stopped. */
export class ImportCleanupPending extends Error {}

export function requireSettledMemberAccess(store: Pick<ProvisionDeps['store'], 'members'>, agentId: string): void {
  if (store.members.accessIntents(agentId).length) throw new AgentBusyError("A member's access is still being settled.");
}

export class TransferError extends Error {
  readonly userMessage: string;
  readonly statusCode: number;
  constructor(message: string, options?: ErrorOptions & { statusCode?: 409 | 503 }) {
    super(redactConsoleIdentities(message), options);
    this.statusCode = options?.statusCode ?? 400;
    this.userMessage = this.message;
    this.name = 'TransferError';
  }
}

/**
 * A template refused for one of its scheduled tasks (template.ts,
 * scheduleProblem), in a template file's words. A copy made through a
 * template (a clone, a derived child) says it in its own: `copyOf` (HB-1018).
 */
export class TemplateTaskRefused extends TransferError {
  constructor(readonly task: string, readonly why: string) {
    super(`That template can't be used: its scheduled task "${task}" ${why}.`);
  }
  /** The same refusal for a copy of `agentName`. */
  copyOf(agentName: string): TransferError {
    return new TransferError(`Can't copy ${agentName}: its scheduled task "${this.task}" ${this.why}.`);
  }
}

/** An import's target in its words: this machine, or a runner by its name (HB-1572). */
export const THIS_MACHINE = 'this machine';
/** "here", or "on <runner>": where an import's target is, in a sentence. */
export const atTarget = (where: string): string => (where === THIS_MACHINE ? 'here' : `on ${where}`);
/** "this machine's", or "<runner>'s". */
const targetOwns = (where: string): string => `${where}'s`;
/** The same, at the start of a sentence. */
const TargetOwns = (where: string): string => (where === THIS_MACHINE ? "This machine's" : targetOwns(where));

/**
 * The file carries an image its target lacks: someone has to decide whether
 * to build it there (only that machine's owner may) or use the default
 * image. `has`: an image of that name is there, the file's own (`same`) or
 * one not taken for it (`other`); the words said "which this machine does
 * not have" of either (HB-1515). `where`: the target, this machine or a
 * runner by its name, which the words name and the 409 carries: onto a
 * runner they said "Build it here" (HB-1572).
 */
export class ImageDecisionNeeded extends TransferError {
  constructor(
    readonly image: string,
    readonly recipe: ImageRecipe | undefined,
    readonly problem: string | undefined,
    readonly mayBuild: boolean,
    readonly where = THIS_MACHINE,
    readonly has?: 'same' | 'other',
  ) {
    super(
      (has === 'same' ? `This agent is pinned to the image ${image}, which ${where} has. `
        : has === 'other' ? `This agent is pinned to the image ${image}, and ${where} already has an image of that name. `
          : `This agent is pinned to the image ${image}, which ${where} does not have. `) +
        (problem
          ? `It can't be ${has === 'same' ? 'pinned to it' : 'built'} ${atTarget(where)} (${problem}), so it can only run on the default image.`
          : mayBuild
            ? `Build it ${atTarget(where)} from the recipe in the file, or run it on the default image.`
            : `Only the owner of ${where} can build images, so it can run on the default image, or ask them to import it.`),
    );
    this.name = 'ImageDecisionNeeded';
  }
}

/**
 * An archive is untrusted input — it crosses machines and may arrive from
 * someone else. Everything below is validated before a single value reaches
 * the store, a shell string, or a docker name. The slug matters most: it is
 * interpolated into container/volume names and workspace paths.
 */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const TransferImageSchema = z
  .object({
    tag: z.string().min(1).max(200),
    recipe: z
      .object({
        base: z.string().min(1).max(200),
        packages: z.array(z.string().max(64)).max(32),
        lines: z.string().max(8000).optional(),
        channels: z.array(z.string().max(16)).max(8),
        // What its base was built from, and its layers (HB-0986): an older
        // Hatchabot drops both and builds on the base by name, as before.
        inputs: z.string().max(2000).optional(),
        layers: z.string().max(80).optional(),
        // How its base runs (HB-1330): an older Hatchabot drops it, and a
        // file without it is matched by its inputs and layers alone.
        config: z.string().max(80).optional(),
      })
      .optional(),
    problem: z.string().max(300).optional(),
  })
  .optional();

const ManifestSchema = z.object({
  format: z.enum([EXPORT_FORMAT, LEGACY_EXPORT_FORMAT]),
  version: z.literal(EXPORT_VERSION),
  exportedAt: z.string().max(64),
  /** The OpenClaw version its data was last written by (night review, 2026-09-28): an import onto an older line refuses. */
  openclawVersion: z.string().max(64).optional(),
  agent: z.object({
    name: z.string().min(1).max(64),
    slug: z.string().regex(SLUG_RE),
    persona: z.string().max(8000),
    memberPersona: z.string().max(8000).nullable().optional(),
    curatedSkills: CuratedSkillSelectionSchema.optional(),
    // `sharedMemory` is accepted and ignored: memory is always shared since
    // v2.107.0, so an old file's `false` means nothing (HB-0094).
    sharedMemory: z.boolean().optional(),
    sharedPaths: z.array(z.string().max(512)).max(8).optional(),
    dataSources: z.array(z.object({
      kind: z.enum(['folder', 'git']),
      access: z.enum(['ro', 'rw']),
      mountName: z.string().min(1).max(MAX_MOUNT_NAME),
      hostPath: z.string().max(512).optional(),
      mountAtHostPath: z.boolean().optional(),
      setupBinding: z.boolean().optional(),
      repoUrl: z.string().max(512).optional(),
      pubKey: z.string().max(4000).optional(),
      deployKey: z.string().max(16000).optional(),
    })).max(MAX_DATA_SOURCES).optional(),
    // Only listed to the owner, never mounted: a bad list is dropped, not fatal.
    foldersAsked: z.array(z.object({
      path: z.string().min(1).max(512),
      access: z.enum(['ro', 'rw']),
      atHostPath: z.literal(true).optional(),
    })).max(MAX_FOLDERS_ASKED).optional().catch(undefined),
    // Named in its AGENTS.md and in shell lines: plain addresses and service names only.
    googleAccounts: z.array(z.object({
      email: z.string().refine(isAccountEmail),
      services: z.array(z.string().regex(/^[a-z]{1,32}$/)).max(32),
      gmailNoSend: z.literal(true).optional(),
      held: z.literal(true).optional(),
      signIn: z.string().regex(/^[0-9a-f]{64}$/).optional(),
      waiting: z.literal(true).optional(),
    })).max(MAX_CARRIED_ACCOUNTS).optional().catch(undefined),
    // Held to the limit ai.model has: holding an agent on a source's long
    // default pinned that model as its override, and the agent's own backup
    // was refused (HB-0321). Applied only when the destination's source
    // offers it, so one that is not usable is dropped, not fatal.
    model: z.string().max(256).optional().catch(undefined),
    // Its home-screen icon travels with it; a bad value is dropped, not fatal.
    icon: z.string().max(16).optional().catch(undefined),
    iconColor: z.string().max(7).optional().catch(undefined),
    memoryCap: z.string().max(16).optional().catch(undefined),
    swapAllowance: z.string().max(16).optional().catch(undefined),
    // The setup layer, the switches and the app record: each held to the rules
    // its own route holds them to, and dropped whole (not fatal) when it fails
    // them — the agent itself still comes back, as it always did. Lazy: the
    // template's schema lives in a module that imports this one.
    setup: z.lazy(() => z.object({
      parameters: z.array(TemplateParamSchema).max(MAX_TEMPLATE_PARAMS)
        .refine((a) => new Set(a.map((p) => p.key)).size === a.length),
      values: z.record(z.string().regex(PARAM_KEY_RE), z.string().max(2000)).refine((r) => Object.keys(r).length <= MAX_TEMPLATE_PARAMS).optional(),
      files: z.object({
        soul: z.string().max(MAX_FILE_BYTES).optional(),
        agents: z.string().max(MAX_FILE_BYTES).optional(),
        persona: z.string().max(8000).optional(),
        originalHashes: z.object({ soul: z.string().regex(/^[0-9a-f]{64}$/).optional(),
          agents: z.string().regex(/^[0-9a-f]{64}$/).optional(),
          // Which are checked (HB-1948), dropped alone when malformed: with
          // the whole, the restored originals came back unverified.
          checked: z.object({ soul: z.string().regex(/^[0-9a-f]{64}$/).optional(),
            agents: z.string().regex(/^[0-9a-f]{64}$/).optional() }).optional().catch(undefined) }).optional().catch(undefined),
      }).optional(),
    })).optional().catch(undefined),
    switches: z.object({
      browser: z.boolean().optional().catch(undefined),
      cronTriggers: z.boolean().optional().catch(undefined),
      richMessages: z.boolean().optional().catch(undefined),
      groupAccess: z.object({ mode: z.enum(['off', 'members', 'room']), roomId: z.string().regex(/^-?\d{1,20}$/).optional() })
        .refine((g) => g.mode !== 'room' || !!g.roomId).optional().catch(undefined),
      filesMaxMb: z.number().int().min(1).max(1000).optional().catch(undefined),
    }).optional().catch(undefined),
    app: z.lazy(() => z.object({
      app: z.string().max(40),
      source: z.string().min(1).max(1000),
      ref: z.string().min(1).max(256),
      sha: z.string().regex(/^[0-9a-f]{12,64}$/),
      manifest: appManifestSchema,
      previousSha: z.string().regex(/^[0-9a-f]{12,64}$/).optional(),
      previousManifest: appManifestSchema.optional(),
      installedAt: z.string().max(64),
      testOk: z.boolean().optional(),
      guidanceNotice: z.enum(['changed', 'current']).optional().catch(undefined),
    }).refine((r) => r.manifest.app === r.app && (!r.previousManifest || r.previousManifest.app === r.app) && !r.previousSha === !r.previousManifest))
      .optional().catch(undefined),
  }),
  // A hint only (the destination picks its own source by vendor): an AI
  // source may name models longer than 64 characters, and refusing those
  // made such an agent's own export unimportable (#162).
  ai: z.object({
    vendor: z.string().max(32),
    model: z.string().max(256).catch(''),
    models: z.array(z.string().max(256)).max(SOURCE_MODELS_MAX).optional().catch(undefined),
    // Marks only (HB-1551): never looked up as a source here.
    ranOn: z.string().min(1).max(128).optional().catch(undefined),
    ranBefore: z.string().min(1).max(128).optional().catch(undefined),
  }),
  channel: z.object({
    kind: z.literal('telegram'),
    accountId: z.string().min(1).max(64).regex(/^[A-Za-z0-9_]+$/),
    // Must be a real Telegram link. Unvalidated, this string reached an
    // href="" in the app, so an imported archive could carry a `javascript:`
    // URI and run script in the app's origin when the owner clicked it.
    deepLink: z.string().max(256).startsWith('https://t.me/'),
    botToken: z.string().min(1).max(256),
  }).optional(), // absent for a web-only agent (no Telegram bot)
  memberships: z
    .array(
      z.object({
        userId: z.string().min(1).max(128),
        role: z.enum(['owner', 'admin', 'user']),
        displayName: z.string().max(64).optional(),
        channelUserId: z.string().regex(/^\d{1,32}$/).optional(),
        status: z.enum(['active', 'revoked']),
        webChat: z.boolean().optional().catch(undefined),
      }),
    )
    .max(256),
  envVars: z
    .array(
      z.object({
        // Same shape rule as the env route; the reserved-name POLICY is
        // enforced at import time via envPolicy.ts (the archive is untrusted).
        name: z.string().regex(ENV_NAME_RE).max(128),
        value: z.string().min(1).max(8192),
      }),
    )
    .max(MAX_IMPORTED_ENV_VARS)
    .optional(),
  // Shape only; the CONTENT is judged by recipeProblem before anything builds.
  image: TransferImageSchema,
  state: z.string(),
});

/** Uncompressed ceiling — a gzip bomb must not OOM the control plane. */
export const MAX_STATE_BYTES = MAX_COPY_JSON_BYTES;

/**
 * Largest raw (gzipped-tar) state that still fits under MAX_STATE_BYTES once
 * base64-inflated (×4/3) and wrapped in a small manifest. Beyond this the
 * export would either produce a file no import could ever accept, or trip
 * Node's max-string-length inside JSON.stringify with an opaque RangeError —
 * so we refuse it up front with a message the owner can act on. The manifest
 * itself can be bigger than the 8 KB this sets aside (64 environment values of
 * 8 KB each): stateAllowance has the exact limit for a given manifest.
 */
export const MAX_RAW_STATE_BYTES = Math.floor((MAX_STATE_BYTES - 8192) * 0.75);

/**
 * The largest raw state a manifest of `metaBytes` (its JSON with an empty
 * state) can carry and still be read back under MAX_STATE_BYTES: the state
 * goes in as base64, 4 bytes for every 3 or part of 3, none of them escaped.
 * Never more than MAX_RAW_STATE_BYTES, which the import holds the state to.
 * Without it, an export with large environment values came out over the
 * importer's ceiling: a copy this same version could not import (HB-0582).
 */
export function stateAllowance(metaBytes: number): number {
  return Math.max(0, Math.min(MAX_RAW_STATE_BYTES, Math.floor((MAX_STATE_BYTES - metaBytes) / 4) * 3));
}

/** Under this much room for the state, the settings and environment values are what fill the file. */
export const NO_ROOM_BYTES = 1e6;

/**
 * The refusal of a state over `limit`. An allowance next to nothing means the
 * agent's settings and environment values (`metaBytes`, the manifest without
 * its state) alone fill the file: said as such, with their size, not as a
 * limit of "about 0 MB" for the state (eleventh review). Refused before the
 * state is measured, so its size is not named (twelfth review).
 */
export function tooLarge(bytes: number, limit = MAX_RAW_STATE_BYTES, metaBytes = 0): TransferError {
  if (limit < NO_ROOM_BYTES) {
    return new TransferError(
      `This agent's settings and environment values alone come to about ${(metaBytes / 1e6).toFixed(0)} MB, ` +
        `next to the ${(MAX_STATE_BYTES / 1e6).toFixed(0)} MB a single file can hold, so there is no room for its ` +
        `saved state. Remove its largest environment values, then try again.`,
    );
  }
  return new TransferError(
    `This agent's saved state is ${(bytes / 1e6).toFixed(0)} MB — too large to move as ` +
      `a single file (the limit is about ${(limit / 1e6).toFixed(0)} MB` +
      `${limit < MAX_RAW_STATE_BYTES ? ' with its settings and environment values' : ''}). Trim old ` +
      `sessions, or keep the bulk data in a shared folder instead of the agent's own volume.`,
  );
}

/**
 * The model its owner chose: while a budget's switch to a cheaper model is
 * open and it is still on that model, the one the switch puts back when it
 * ends (none: its source's default); else its own pin. A copy carries this,
 * never the budget's pin: no budget switch is open on the copy, so it stayed
 * on the cheaper model after the budget let its source go (HB-1165).
 */
export function ownersModel(store: ProvisionDeps['store'], agent: Agent): string | undefined {
  const cheap = agent.model ? store.openCheaperPause(agent.id) : undefined;
  if (cheap && cheap.toModel === agent.model) return cheap.fromModel ?? undefined;
  return agent.model;
}

type ImageDeps = Pick<ProvisionDeps, 'provider' | 'store'>;

export async function exportImage({ provider, store }: ImageDeps, agent: Agent): Promise<ExportManifest['image']> {
  if (!agent.image) return undefined;
  const r = await recipeFor(provider, agent.image, derivedByTag((n) => store.getDerivedImage(n))).catch(
    (e: unknown) => ({ problem: `its recipe could not be read (${String(e).slice(0, 120)})` }),
  );
  return 'problem' in r
    ? { tag: agent.image, problem: r.problem }
    : { tag: agent.image, recipe: { base: r.base, packages: r.packages, lines: r.lines, channels: r.channels, inputs: r.inputs, layers: r.layers, config: r.config } };
}

export type CopyPurpose = PortableCopyConfig['purpose'];

type ExportDeps = { dbPath?: string } & Omit<ProvisionDeps, 'operations'> & { afterStart: (agentId: string) => void };
interface ExportOptions {
  purpose?: CopyPurpose;
  downloadHold?: string;
  machineOwner?: boolean;
  source?: { version: string | undefined; image: ExportManifest['image'] };
}
/** `dropped`: the chat apps left out. `leftOut`: what else of the agent is, in words (leftOutWords). */
interface ExportResult<T> { filename: string; data: T; dropped: string[]; leftOut: string[] }
export type DownloadedCopy = ExportResult<Readable> & { length: number };
export type DeliverCopy = (file: DownloadedCopy, onFinish?: () => void) => Promise<void>;
interface DownloadOptions {
  signal?: AbortSignal;
  /** For HTTP keep copies, settle the restart record at the response's finish event. */
  deliverBackup?: (file: DownloadedCopy) => Promise<void>;
}
/** The tokens in a chat app's secret: one, or Slack's two as JSON. */
function tokensIn(secret: string): string[] {
  try {
    const parsed: unknown = JSON.parse(secret);
    if (parsed && typeof parsed === 'object') return Object.values(parsed).filter((v): v is string => typeof v === 'string' && !!v);
  } catch { /* one token, as it is */ }
  return secret ? [secret] : [];
}

/**
 * What of the agent's own is not in a copy, though it is no chat app
 * (HB-2133), by name: for the file's own list, the download's answer, the
 * page, the CLI, and a move's outcome. It used to be left out in silence.
 */
function leftOutWords(left: { settings: boolean; apps: string[]; variables: string[]; files: string[] }): string[] {
  // Up to about 100 characters of each: a move's outcome holds 600, and says other things too.
  const few = (all: string[]) => {
    const said = all.filter((_, i) => i === 0 || all.slice(0, i + 1).join(', ').length <= 100);
    return said.join(', ') + (said.length < all.length ? ` and ${all.length - said.length} more` : '');
  };
  return [
    ...(left.settings ? ['its OpenClaw settings (its MCP servers, the keys of its skills), which stay here with the shared Telegram bot'] : []),
    ...(left.apps.length ? [`its chat app${left.apps.length === 1 ? '' : 's'} ${few(left.apps)}, set up in its OpenClaw settings`] : []),
    ...(left.variables.length ? [left.variables.length === 1 ? `its variable ${few(left.variables)}, which has a chat app's name or token` : `its variables ${few(left.variables)}, which have a chat app's name or token`] : []),
    ...left.files.map((file) => `its key file ${file}, which could not be read line by line`),
  ];
}

export function exportAgent(deps: ExportDeps, agentId: string, opts: ExportOptions & DownloadOptions & { download: true }): Promise<DownloadedCopy>;
export function exportAgent(deps: ExportDeps, agentId: string, opts?: ExportOptions): Promise<ExportResult<Buffer>>;
export async function exportAgent(
  deps: ExportDeps, agentId: string,
  { purpose = 'keep', machineOwner = false, source, downloadHold, download, signal, deliverBackup }: ExportOptions & DownloadOptions & { download?: boolean } = {},
): Promise<ExportResult<Buffer | Readable> & { length?: number }> {
  const { store, secrets, provider } = deps;
  const log = deps.log ?? (() => {});

  const agent = store.getAgent(agentId);
  if (!agent?.runtimeRef) throw new TransferError('This agent has no runtime to export yet.');
  requireSettledMemberAccess(store, agentId);
  requireSettledClass(store, agent);
  if (agent.state !== 'RUNNING' && agent.state !== 'STOPPED') {
    throw new TransferError(`Can't export while the agent is ${agent.state}.`);
  }
  const channel = store.getChannelForAgent(agentId);
  if (!channel && !agent.webOnly) throw new TransferError('This agent has no messaging channel to export.');
  // What the archive does NOT carry, said rather than lost in silence (30th
  // audit): a Discord or Slack bot and the people linked there stay behind
  // (their tokens are this machine's pool; a bot cannot be in two places).
  const otherChannels = store.listChannelsForAgent(agentId).filter((c) => c.kind !== 'telegram');
  const dropped: string[] = otherChannels.map(c => c.kind);
  const profile = store.getAIProfile(agent.aiProfileId);

  // Every secret the file carries is read BEFORE the agent is stopped: a
  // missing one used to fail the export after the stop, leaving a running
  // agent stopped (and each failing env var started it again; night review).
  const mayCopyBot = () => {
    if (!channel || machineOwner) return true;
    const db = store.rawDb();
    const pool = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'telegram_pool'").get()
      ? db.prepare('SELECT username, secret_ref AS secretRef, owner_id AS ownerId FROM telegram_pool').all() as
        Array<{ username: string; secretRef: string; ownerId: string | null }> : [];
    const current = store.getChannelForAgent(agentId);
    return current?.id === channel.id && current.secretRef === channel.secretRef &&
      telegramCredentialOwner(agent.ownerId, current, pool) === agent.ownerId;
  };
  const registrationOnly = !mayCopyBot();
  const omitBot = !!channel && (purpose === 'keep' || registrationOnly);
  const omittedRefs = new Set(otherChannels.map(c => c.secretRef));
  if (omitBot) {
    dropped.push('telegram');
    omittedRefs.add(channel.secretRef);
  }
  let botToken: string | undefined;
  if (channel && !omitBot) {
    try { botToken = await secrets.get(channel.secretRef); } catch {
      throw new TransferError("Its Telegram bot's token is missing here, so the copy could not include it. Detach Telegram (it keeps everything it knows), then export again.");
    }
  }
  // The tokens of the chat apps that stay: a variable under such an app's name
  // that holds another value is its owner's own, and named as left out.
  const appTokens: string[] = [];
  for (const c of omitBot ? [...otherChannels, channel] : otherChannels) appTokens.push(...tokensIn(await secrets.get(c.secretRef).catch(() => undefined) ?? ''));
  const stayed = new Set<string>();
  const envVars: Array<{ name: string; value: string }> = [];
  const portable: PortableCopyConfig = { slug: agent.slug, purpose, registrationOnly, appDigests: appTokens.map((t) => createHash('sha256').update(t).digest('hex')) };
  if (botToken && channel) {
    portable.telegram = channel.accountId;
    portable.telegramDigest = createHash('sha256').update(botToken).digest('hex');
  }
  const missing: string[] = [];
  for (const e of store.listAgentEnv(agentId)) {
    if (omittedRefs.has(e.secretRef)) continue;
    if (CHANNEL_TOKEN_ENV.includes(e.name) && !(botToken && e.name === 'TELEGRAM_BOT_TOKEN')) {
      if (!appTokens.includes(await secrets.get(e.secretRef).catch(() => undefined) ?? '')) stayed.add(e.name);
      continue;
    }
    let value: string;
    try { value = await secrets.get(e.secretRef); }
    catch {
      // The file a copy filters is checked against it before anything else (HB-1855), and a Rebuild needs it too.
      if (e.name === 'OPENCLAW_CONFIG_PATH') throw new TransferError(`Env var "${e.name}" has no stored value (its secret is missing). Remove it on the agent's Advanced tab (Environment), then export again.`);
      missing.push(e.name); continue;
    }
    if (e.name === 'OPENCLAW_STATE_DIR' && value && posix.resolve('/home/node', value.replace(/^~\//, '')) !== '/home/node/.openclaw') {
      throw new TransferError(PORTABLE_STATE_DIR_ERROR);
    }
    if (e.name === 'OPENCLAW_CONFIG_PATH') portable.selector = value;
    else if (e.name !== 'TELEGRAM_BOT_TOKEN' || value === botToken) envVars.push({ name: e.name, value });
    else stayed.add(e.name);
  }

  // The file, all but its state, assembled once BEFORE the stop: what it
  // weighs is what the state may add to it. Each of these is a read (the
  // image's labels, the store, a data source's key) that does not need the
  // agent stopped; a lookup failure only costs the recipe (noted in the file),
  // never the export.
  const dataVersion = source ? source.version : await runningVersionForMove(provider, agent.runtimeRef);
  const image = source ? source.image : await exportImage(deps, agent);
  const appRow = store.getAgentApp(agentId);
  const installedApp: ExportManifest['agent']['app'] = appRow && {
    app: appRow.app, source: appRow.source, ref: appRow.ref, sha: appRow.sha, manifest: appRow.manifest,
    ...(appRow.previousSha ? { previousSha: appRow.previousSha, previousManifest: appRow.previousManifest } : {}),
    guidanceNotice: appRow.guidanceNotice, installedAt: appRow.installedAt, ...(appRow.testOk !== undefined ? { testOk: appRow.testOk } : {}),
  };
  // Its data sources: a repo with its key (the clone on the volume needs it to
  // pull and push), a folder as a declaration (audit, 2026-10-23).
  const dataSources: ExportedDataSource[] = [];
  for (const d of store.listDataSources(agentId)) {
    if (d.secretRef && omittedRefs.has(d.secretRef)) continue;
    const row: ExportedDataSource = { kind: d.kind, access: d.access, mountName: d.mountName,
      ...(d.hostPath ? { hostPath: d.hostPath } : {}), ...(d.mountAtHostPath ? { mountAtHostPath: true } : {}),
      ...(d.kind === 'git' ? { setupBinding: d.setupBinding ?? (agent.memberPersona !== undefined) } : {}),
      ...(d.repoUrl ? { repoUrl: d.repoUrl } : {}), ...(d.pubKey ? { pubKey: d.pubKey } : {}) };
    if (d.kind === 'git' && d.secretRef) {
      const key = await secrets.get(d.secretRef).catch(() => undefined);
      if (!key) {
        throw new TransferError(
          `Repo "${d.mountName}" has no stored deploy key, so this copy could not reconnect it. ` +
            'Fix its connection in Data, then export again.',
        );
      }
      row.deployKey = key;
    }
    dataSources.push(row);
  }
  // The folders an import asked for that its owner has not added yet
  // (HB-1999), one added and taken away again included: carried on in a field
  // of their own, so the next import asks again. Never as data sources: a
  // Hatchabot from before HB-1999 mounts every folder data source whose path
  // it has, with the access it names, and its manifest schema drops a key it
  // does not know.
  const foldersAsked = foldersStillAsked(store, agent).slice(0, MAX_FOLDERS_ASKED);
  const googleAccounts = await accountsToCarry({ store, secrets }, agentId);
  const { memoryCap, swapAllowance } = store.transact(() => {
    const current = store.getAgent(agentId);
    if (!current) throw new TransferError('The agent was deleted during the export.');
    requireSettledClass(store, current);
    const cls = current.classId ? store.getAgentClass(current.classId) : undefined;
    return { memoryCap: current.memoryCap ?? cls?.memoryCap, swapAllowance: current.swapAllowance ?? cls?.swapAllowance };
  });
  const manifest: ExportManifest = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    ...(dataVersion ? { openclawVersion: dataVersion } : {}),
    agent: {
      name: agent.name,
      slug: agent.slug,
      persona: agent.persona,
      memberPersona: agent.memberPersona,
      ...(!agent.ops && agent.curatedSkills !== undefined ? { curatedSkills: agent.curatedSkills } : {}),
      sharedMemory: true,
      sharedPaths: agent.sharedPaths,
      ...(dataSources.length ? { dataSources } : {}),
      ...(foldersAsked.length ? { foldersAsked } : {}),
      ...(googleAccounts.length ? { googleAccounts } : {}),
      // Its owner's choice, not a budget's cheaper one (HB-1165).
      model: ownersModel(store, agent),
      icon: agent.icon,
      iconColor: agent.iconColor,
      // Its own budgets, else its class's: the class does not travel, and an
      // agent on an 8 GB class came back on the default 3 GB (HB-0313). The
      // destination holds them to its own rules (importedLimits).
      ...(memoryCap ? { memoryCap } : {}),
      ...(swapAllowance ? { swapAllowance } : {}),
      ...(agent.parameters?.length || agent.paramValues || agent.paramFiles ? { setup: {
        parameters: agent.parameters ?? [],
        ...(agent.paramValues ? { values: agent.paramValues } : {}),
        ...(agent.paramFiles ? { files: { ...agent.paramFiles, originalHashes: agent.templateFileHashes } } : {}),
      } } : {}),
      switches: {
        ...(agent.browser ? { browser: true } : {}),
        ...(agent.cronTriggers ? { cronTriggers: true } : {}),
        ...(agent.richMessages !== undefined ? { richMessages: agent.richMessages } : {}),
        ...(agent.groupAccess ? { groupAccess: agent.groupAccess } : {}),
        ...(agent.filesMaxMb ? { filesMaxMb: agent.filesMaxMb } : {}),
      },
      ...(installedApp ? { app: installedApp } : {}),
    },
    ai: {
      vendor: profile?.vendor ?? 'anthropic',
      model: profile?.model ?? '',
      models: profile?.models,
      // What its lifetime totals include (HB-1551).
      ...(agent.appliedProfileId ? { ranOn: agent.appliedProfileId } : {}),
      ...(ranOnAnEarlierSource(agent) ? { ranBefore: agent.appliedProfilePrevId } : {}),
    },
    ...(omitBot && { omitted: [purpose === 'keep' ? 'This backup restores without its Telegram bot.' : 'The shared Telegram bot and its token stayed on the source machine.'] }),
    channel: channel && !omitBot ? {
      kind: 'telegram',
      accountId: channel.accountId,
      deepLink: channel.deepLink,
      botToken: botToken!,
    } : undefined,
    memberships: store.listMemberships(agentId).map(m => {
      // Admission uses this label when the channel supplies no name. Keep a
      // chosen name, but leave a fallback made from an omitted identity behind.
      const generated = m.displayName?.startsWith('Member ') && Object.entries(store.memberIdentities(agentId, m.userId))
        .some(([kind, id]) => !(kind === 'telegram' && portable.telegram) && m.displayName === `Member ${id}`.slice(0, 64));
      return {
        ...m,
        displayName: generated ? 'Member' : m.displayName,
        userId: !portable.telegram && m.userId.startsWith('telegram:') ? randomUUID() : m.userId,
        role: m.role as MemberRole,
        status: m.status as 'active' | 'revoked',
        channelUserId: portable.telegram ? m.channelUserId : undefined,
      };
    }),
    envVars,
    image,
    state: '',
  };
  // Measure the settings before stopping. Peer transfers have to fit the
  // legacy format. A download that outgrows it carries the tgz separately.
  let metaBytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8');
  let allowance = stateAllowance(metaBytes);
  // No room at all beside them: refused at once, not after measuring the
  // volume (a trial compress of it) only to refuse it (twelfth review).
  if (!download && allowance < NO_ROOM_BYTES) throw tooLarge(0, allowance, metaBytes);
  const inspection = await provider.inspectPortableState(agent.runtimeRef, portable, { skipSize: download, signal });
  const omittedEnv = new Set(inspection.omittedEnv);
  const broken = missing.find(name => !omittedEnv.has(name));
  if (broken) throw new TransferError(`Env var "${broken}" has no stored value (its secret is missing). Remove it on the agent's Advanced tab (Environment), then export again.`);
  manifest.envVars = envVars.filter(e => !omittedEnv.has(e.name));
  if (botToken && inspection.telegramEnv && !omittedEnv.has('TELEGRAM_BOT_TOKEN') && !manifest.envVars.some(e => e.name === 'TELEGRAM_BOT_TOKEN')) {
    manifest.envVars.push({ name: 'TELEGRAM_BOT_TOKEN', value: botToken });
  }
  for (const e of envVars) if (omittedEnv.has(e.name) && !appTokens.includes(e.value)) stayed.add(e.name);
  for (const name of inspection.leftOut?.names ?? []) stayed.add(name.slice(0, 128));
  const leftOut = leftOutWords({ settings: registrationOnly, apps: (inspection.leftOut?.apps ?? []).map((app) => app.slice(0, 64)), variables: [...stayed], files: inspection.leftOut?.files ?? [] });
  if (leftOut.length) manifest.omitted = [...(manifest.omitted ?? []), ...leftOut.map((what) => `Not in this copy: ${what}.`)];
  if (manifest.envVars.length !== envVars.length || inspection.telegramEnv || leftOut.length) {
    metaBytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8');
    allowance = stateAllowance(metaBytes);
  }
  if (download && metaBytes > MAX_COPY_HEADER) throw new TransferError('The settings alone exceed the 4 MiB copy settings limit. Reduce them and try again.');
  if (!download && (allowance < NO_ROOM_BYTES || inspection.bytes > allowance)) throw tooLarge(inspection.bytes, allowance, metaBytes);
  portable.allowedEnv = manifest.envVars.map(e => e.name);
  portable.image = inspection.image;

  // Quiesce for a consistent snapshot. Both kinds of download leave it stopped.
  const wasRunning = agent.state === 'RUNNING';
  signal?.throwIfAborted();
  await stopAndConfirm(provider, agent.runtimeRef);
  let reader: Readable | undefined;
  try {
    if (wasRunning) store.setAgentState(agentId, 'STOPPED');
    requireSettledMemberAccess(store, agentId);
    // Restore writes the destination config. Only the manifest may carry a bot:
    // even stale config backups can contain credentials for a detached channel.
    let data: Buffer | Readable;
    let bytes: number;
    let length: number;
    if (download) {
      const file = await downloadFile(provider, agent.runtimeRef, portable, manifest, allowance, signal, deps.dbPath);
      reader = file.data;
      ({ data, bytes, length } = file);
      signal?.throwIfAborted();
    } else {
      // Peer transfers still negotiate the legacy, bounded representation.
      const state = await provider.exportState(agent.runtimeRef, portable);
      bytes = state.length;
      if (bytes > allowance) throw tooLarge(bytes, allowance, metaBytes);
      manifest.exportedAt = new Date().toISOString();
      data = await packExport(manifest, state);
      length = data.length;
    }
    // A sleeping agent stays down as an ordinary stopped one: asleep, the wake
    // poll here kept reading its bot and started it the moment a message came,
    // next to the copy that now answers it elsewhere (night review, 2026-09-27).
    // Only once the file exists: cleared up front, a refused or failed export
    // left a sleeping agent plain STOPPED, never to wake on a message again
    // (review, 2026-09-29). The busy flag keeps the wake poll off it meanwhile.
    // Commit its sleep metadata, export marker and timeline together. If a
    // final write fails, no file is returned: a sleeper must keep its wake
    // mark (and previous wake/export timestamps), not become plain STOPPED.
    store.transact(() => {
      requireSettledMemberAccess(store, agentId);
      if (!registrationOnly && !mayCopyBot()) throw new TransferError('The Telegram bot changed during export. Download a new copy.');
      if (agent.hibernatedAt) store.setHibernated(agentId, null);
      // A backup can follow a copy already running elsewhere. Preserve that earlier mark.
      if (purpose === 'run-elsewhere') noteCopy(store, agentId, new Date().toISOString(), !!botToken);
      // An HTTP backup keeps its restart record until the full response finishes.
      if (downloadHold) store.clearAgentHold(agentId, 'download-stop', downloadHold);
      log('agent.exported', { agentId, bytes, ...(dropped.length ? { dropped } : {}), ...(leftOut.length ? { leftOut } : {}) });
    });
    const filename = `${agent.slug}.hatchabot`;
    if (reader && deliverBackup) await deliverBackup({ filename, data: reader, dropped, leftOut, length });
    return { filename, data, dropped, leftOut, length };
  } catch (err) {
    reader?.destroy();
    rethrowIfCrash(err);
    // No file reached the caller: every failure after the confirmed stop,
    // including packing and saving its result, restores a running source.
    // Successful exports stay stopped, and sleepers are never woken (HB-1502).
    if (!wasRunning) throw err;
    try {
      await provider.start(agent.runtimeRef);
    } catch (startErr) {
      rethrowIfCrash(startErr);
      // The download's transient hold ends with this request. Its card and
      // Alerts must still explain why it stayed stopped after the next boot.
      let markError: string | undefined;
      try { store.markNotStarted(agentId, 'Its copy failed, and it did not start again. Press Start, or Rebuild if it will not start.'); }
      catch (markErr) { rethrowIfCrash(markErr); markError = briefCause(markErr); }
      try { log('export.restart_failed', { agentId, error: briefCause(startErr), copyError: briefCause(err), ...(markError ? { markError } : {}) }); }
      catch (logErr) { rethrowIfCrash(logErr); } // never replace the copy's failure with a failed diagnostic write
      throw new TransferError(`The copy failed (${briefCause(err)}), and the agent could not be started again (${briefCause(startErr)}). Press Start, or Rebuild if it will not start.`, { cause: err });
    }
    // A failed record write is different from a refused runtime start: do not
    // stamp it stopped again. Reconcile can observe that it is running.
    try { store.setAgentState(agentId, 'RUNNING'); }
    catch (stateErr) {
      rethrowIfCrash(stateErr);
      throw new TransferError(`The copy failed (${briefCause(err)}). The agent restarted, but its status could not be saved (${briefCause(stateErr)}). Refresh its status before trying again.`, { cause: err });
    }
    deps.afterStart(agentId);
    throw err;
  }
}

/**
 * Downloads a restart cut off (HB-1479): each agent a download stopped for
 * its copy (`download-stop`, kept from before the stop) is started again, as
 * Start starts it, unless its file was made after the hold (an exported
 * agent stays stopped, as after any download) or it is not stopped any more
 * (started, deleted, rebuilt since). Its owner's Start or Stop since, or a
 * budget's pause, let the hold go (settleStartsOwedOn). One whose rebuild is
 * under way or queued is left to it: the rebuild starts it. All at once:
 * one on a machine that does not answer holds up none of the others, and
 * none waits behind another's start while its owner starts and stops it.
 * Start rechecks the exact hold under its lock. A retried download can
 * finish that hold while Start is checking the machine. A failed retry
 * leaves the original start owed. Never rejects.
 */
export async function startCutOffDownloads(deps: {
  store: ProvisionDeps['store'];
  /** The parts of lifecycle's StartResult read here; transfer does not import lifecycle (HB-1620). */
  startStopped?: (agentId: string, opts: { ownerAsked: boolean; stillOwed: () => boolean }) => Promise<{
    ok: boolean; heldFor?: string; rebuilding?: boolean; error?: string; notOwed?: true; leftOwed?: true;
  }>;
  /** A rebuild of it under way or queued (the rebuild queue's isInFlight). */
  isInFlight?: (agentId: string) => boolean;
  logFor?: (agentId: string) => (event: string, detail: Record<string, unknown>) => void;
}): Promise<void> {
  const { store } = deps;
  let kept: Array<{ agentId: string; value: string; at: string }>;
  try { kept = store.agentHolds('download-stop'); } catch { return; }
  await Promise.allSettled(kept.map(async (k) => {
    try {
      const stillOwed = () => store.agentHold(k.agentId, 'download-stop') === k.value;
      while (stillOwed()) {
        if (heldFor(k.agentId) === 'download') {
          await busyDone(k.agentId);
          continue;
        }
        const a = store.getAgent(k.agentId);
        // A previous release could commit the export mark before releasing its hold.
        const owed = a?.state === 'STOPPED' && !(a.exportedAt && a.exportedAt >= k.at);
        if (owed && deps.isInFlight?.(a.id)) {
          deps.logFor?.(a.id)('export.cut_off', { started: false, rebuilding: true });
        } else if (owed) {
          const r = deps.startStopped
            ? await deps.startStopped(a.id, { ownerAsked: false, stillOwed }).catch((err: unknown) => { rethrowIfCrash(err); return { ok: false, rebuilding: false, error: String((err as Error)?.message ?? err) }; })
            : { ok: false, rebuilding: false, error: 'nothing here can start it' };
          if (!r.ok && 'heldFor' in r && r.heldFor === 'download') continue;
          if (('leftOwed' in r && r.leftOwed) || ('notOwed' in r && r.notOwed)) return;
          deps.logFor?.(a.id)('export.cut_off', r.ok
            ? { started: true, ...(r.rebuilding ? { rebuilding: true } : {}) }
            : { started: false, error: boundedOperationOutcome(String(r.error ?? 'no reason given'), 200) });
        }
        store.clearAgentHold(k.agentId, 'download-stop', k.value);
        return;
      }
    } catch (err) { rethrowIfCrash(err); }
  }));
}

export interface ImportOptions {
  ownerId: string;
  /** Explicit AI profile; defaults to a vendor match, then the first one. */
  aiProfileId?: string;
  hostId?: string;
  /** A runner import also claims a derived-image row on this machine. */
  localImageProvider?: () => RuntimeProvider | undefined;
  /** How long a pin waits for its image tag's turn (IMAGE_TURN_WAIT_MS); tests pass a short one. */
  imageTurnWaitMs?: number;
  /** For a file whose pinned image this machine lacks: build it from the
   *  file's recipe, or run the default image. Unset: ask (ImageDecisionNeeded). */
  image?: 'build' | 'drop';
  /** The caller owns this machine — the only one who may build an image here,
   *  or carry in a memory cap above the per-agent maximum (importedLimits). */
  mayBuild?: boolean;
  /**
   * Checks a bot token with Telegram and returns its username. Set by the
   * app; a file could otherwise name someone else's bot with a junk token,
   * and the agent would poll a dead token behind a link to their bot.
   */
  verifyToken?: (token: string) => Promise<string>;
  /** Who asked, for the operation's record (default: ownerId). */
  requestedBy?: string;
  /** The operation and agent ids once the import has its own row. */
  onOperation?: (id: string, agentId: string) => void;
  /** Link a move delivery inside the import row transaction, before a restart can see the operation. */
  recordMoveOperation?: (id: string) => void;
  /** It came by a move to the importer's account, not as a file (carriedAccounts.ts, attachCarried). */
  byMove?: boolean;
  /** Told, before anything is made, the variables the file carries that are left out (clientEnvProblem): the route names them in its answer. */
  onEnvLeftOut?: (names: string[]) => void;
  /**
   * Called once it runs with a Telegram bot and nobody in the owner's seat on
   * it: the route watches for the importer's first message (claimFirstContact),
   * never one from `excludeIds`, the previous owner's (HB-0076).
   */
  watchOwner?: (agent: Agent, opts: { accountId: string; excludeIds: string[] }) => void;
  /**
   * What a Start runs once it is up (the after-start's startHooksFor), once
   * it is imported and running: an app install saved for it while it was
   * imported runs then, not at the next start of Hatchabot (HB-1756).
   */
  afterStart: (agentId: string) => void;
}

/**
 * The memory cap and swap allowance a file carries, as this machine allows
 * them: an agent that needed 12g arrived on the 3g default and failed under
 * its usual work (report A31, 2026-10-22). A member's import is held to the
 * per-agent maximum here (HATCHABOT_AGENT_MEMORY_MAX), as Settings holds
 * them; the machine's owner is not. Swap never exceeds the cap under it. A
 * value this machine would refuse falls back to its default.
 */
export function importedLimits(a: { memoryCap?: string; swapAllowance?: string }, machineOwner: boolean, env: NodeJS.ProcessEnv = process.env): { memoryCap?: string; swapAllowance?: string } {
  const max = machineOwner ? Infinity : parseMemoryCap(memberMemoryMax(env))!;
  const capBytes = parseMemoryCap(a.memoryCap);
  const memoryCap = capBytes && capBytes <= max ? formatMemoryCap(capBytes) : undefined;
  const swapBytes = parseSwapAllowance(a.swapAllowance);
  const under = parseMemoryCap(memoryCap ?? defaultMemoryCap(env))!;
  const swapAllowance = swapBytes !== undefined && swapBytes <= under && swapBytes <= max ? formatSwapAllowance(swapBytes) : undefined;
  return { ...(memoryCap ? { memoryCap } : {}), ...(swapAllowance ? { swapAllowance } : {}) };
}

/**
 * Which image the imported agent runs on. The same-named image already here:
 * that. Otherwise the caller's decision — and nothing is built without one.
 * Decides only; the build itself runs once the agent's row exists (buildPinned),
 * so a mover whose connection drops mid-build sees it PROVISIONING there and
 * waits, instead of reading "not there" and restarting its own copy.
 * `on`: the target as a derived image's record names a machine
 * (recordMachine), whose images alone it is judged on (HB-1572).
 */
export async function settleImage(
  deps: ImageDeps,
  filed: NonNullable<ExportManifest['image']>,
  opts: Pick<ImportOptions, 'image' | 'mayBuild'>,
  where: string,
  on: string,
): Promise<{ pin?: string; build?: ImageRecipe }> {
  const { store, provider } = deps;
  // Named in this fleet's repository, the agent's pin with it: a file from a
  // fleet on another one (HATCHABOT_IMAGE) names its own (HB-1183). Always:
  // the images listed here are this fleet's repository's alone, so a file's
  // name outside it was never found here, and pinning it would leave the
  // fleet (HB-1183 review). A default pinned by digest is its repository too,
  // as this machine's image list reads it (review of HB-1182).
  const repo = imageRepository(provider.image);
  const listed = await provider.listImageTags().catch(() => undefined);
  const named = namedHere(filed.tag, filed.recipe?.base, repo);
  const image: typeof filed = { ...filed, tag: named.tag, ...(filed.recipe ? { recipe: { ...filed.recipe, base: named.base! } } : {}) };
  // An image here of that name is the file's only when it builds what the
  // file's recipe builds: a renamed name was pinned whatever image had it here,
  // and its own name too (HB-1183 review). In this fleet's own names, a file
  // with no recipe, or an image here nothing describes, is pinned by name as
  // before. A renamed name never is, but for a plain pin from before the
  // label (a version, or latest, with nothing laid on it), which is that
  // image here by its name when that is no derived image (design §2).
  // This machine's own record of the file's lines whose last build is not
  // READY is neither: the image of its name is the build before, and a build
  // is offered, which rebuilds the record (buildPinned; HB-1183 review).
  // Judged on the target's images alone (HB-1572). On the machine of the
  // record's own build (recordIsOn), its image of the name is the record's,
  // as before. On any other it is a copy (copyOfRecord); a copy built from
  // another build of the record's lines (another stamp) is not pinned, and a
  // build is offered, which builds it again (`stale`). With no record, a
  // runner's image of a derived name is never taken by its name: only a
  // leftover can be there, as Delete is refused while anything pins it.
  const info = listed?.find((t) => t.tag === image.tag);
  let other: string | undefined;
  let unbuilt = false;
  let stale = false;
  if (info) {
    const recipe = image.recipe ? { tag: image.tag, ...image.recipe } : undefined;
    const record = derivedByTag((n) => store.getDerivedImage(n))(image.tag);
    const rec = recipe ? record : undefined;
    const copy = !!rec && !recordIsOn(rec, on);
    unbuilt = !!rec && rec.status !== 'READY' && recordBuilds(rec, recipe!, listed!) === true;
    const same = recipe && !unbuilt ? (copy ? copyOfRecord(info, recipe, rec!, listed!) : sameImageHere(info, recipe, rec, listed!)) : undefined;
    stale = copy && same === false && !!info.recipe && recordBuilds(rec!, recipe!, listed!) === true;
    const name = image.tag.slice(repo.length + 1);
    const plainByName = !!recipe && !isDerived(info) && (name === 'latest' || isPublishedRelease(name)) && !recipe.packages.length && !recipe.lines?.trim();
    // The target's images, said as the target's: onto a runner they said
    // "here" of the runner's (HB-1572). "Nothing here" is this Hatchabot's records.
    if (same === false && !stale) other = `a different image ${atTarget(where)} already has the name ${image.tag}`;
    else if (!record && on !== DERIVED_HERE && name.startsWith(DERIVED_TAG_PREFIX)) other = `an image on ${where} already has the name ${image.tag}, and nothing here says it is this one`;
    else if (!unbuilt && same === undefined && image.tag !== filed.tag && !plainByName) other = `an image ${atTarget(where)} already has the name ${image.tag}, and nothing here says it is this one`;
  }
  const here = !!info && !other && !unbuilt && !stale;
  // Which image runs here is the machine owner's call (PATCH image says so);
  // an import by anyone else pinned whatever tag the file named, a candidate
  // or another owner's derived image included (night review, 2026-09-27).
  if (here && opts.mayBuild) return { pin: image.tag };
  // Another fleet's `:latest`, renamed into ours, is that fleet's default: a
  // member's import runs on this machine's default, unpinned, with no
  // question. They were asked about an image of the default's name that is
  // not the default here (one pinned by HATCHABOT_IMAGE), or told only the
  // owner can build it (HB-1332). The owner is still asked.
  if (!opts.mayBuild && image.tag !== filed.tag && image.tag === `${repo}:latest`) return {};
  // The machine's own default image under another name is no choice at all:
  // pinned for anyone (regression review, 2026-09-28).
  if (here) {
    const [def, tagged] = await Promise.all([provider.currentImageInfo(undefined), provider.currentImageInfo(image.tag)]).catch(() => [{}, {}] as Array<{ imageId?: string }>);
    if (def.imageId && def.imageId === tagged.imageId) return { pin: image.tag };
  }
  if (opts.image === 'drop') return {};
  if (here) {
    throw new ImageDecisionNeeded(image.tag, undefined, `only ${targetOwns(where)} owner can pin an agent to a particular image`, false, where, 'same');
  }
  const recipe: ImageRecipe | undefined = image.recipe ? { tag: image.tag, ...image.recipe } : undefined;
  let problem = other ?? (recipe ? recipeProblem(recipe, repo) : (image.problem ?? 'the file has no recipe for it'));
  // A derived image here under the same name but other lines is someone
  // else's image: building would silently replace it for every agent on it.
  // The same one is judged by what it builds, not by its base's name: that
  // base here may be another tag standing for the same image (HB-0986).
  const existing = !problem ? derivedByTag((n) => store.getDerivedImage(n))(image.tag) : undefined;
  if (existing) {
    const same = recordBuilds(existing, recipe!, await provider.listImageTags().catch(() => undefined));
    if (same === undefined) problem = `${targetOwns(where)} images could not be read just now — try again`;
    // With no image of that name here, it is the record that has the name:
    // "which this machine does not have. It can't be built here (a different
    // image here already has the name …)" said both (HB-1515 review).
    else if (!same) problem = info ? `a different image ${atTarget(where)} already has the name ${image.tag}` : `the name ${image.tag} is kept here for a different derived image, in Settings → Advanced → Runtime images`;
  }
  if (opts.image !== 'build' || problem || !opts.mayBuild) {
    throw new ImageDecisionNeeded(image.tag, recipe, problem ?? undefined, !!opts.mayBuild, where, info ? 'other' : undefined);
  }
  return { pin: image.tag, build: recipe! };
}

/**
 * The base a record names, which a build of its recipe keeps while it
 * stands for the recipe's base (buildRecipeOn's `prefer`): only on the
 * machine of the record's own build, where that name is its image's
 * (HB-1572). On another machine the same name may be another image.
 */
const recordBase = (rec: DerivedImage | undefined, on: string): string | undefined => (rec && recordIsOn(rec, on) ? rec.base : undefined);

/** `on`: the target as a record names a machine (recordMachine), as settleImage was given it, and `where` as its words name it. */
export async function importImageVersion(deps: ImageDeps, image: Awaited<ReturnType<typeof settleImage>>, on: string, where = THIS_MACHINE) {
  const { store } = deps;
  // The image it will run: its pin, or — when one is to be built — the
  // image here it is built on, as buildRecipeOn picks it (HB-0986 review);
  // none yet, the OpenClaw its inputs name, which the image it pulls runs;
  // else its base by name (HB-0986). This machine's images not read are not
  // "none": the file's own word would judge it (HB-0986 review).
  const inputs = image.build?.inputs ? parseBuildInputs(image.build.inputs) : undefined;
  const tags = image.build ? await deps.provider.listImageTags().catch(() => undefined) : [];
  if (!tags) throw new TransferError(`${TargetOwns(where)} images could not be read just now. Try the import again.`);
  const standIn = image.build ? standInAmong(tags, image.build, recordBase(derivedByTag((n) => store.getDerivedImage(n))(image.build.tag), on)) : undefined;
  const byName = standIn || inputs?.ok ? undefined
    : await deps.provider.currentImageInfo(image.build?.base ?? image.pin).catch(() => ({} as { openclawVersion?: string; imageId?: string }));
  const baseVersion = standIn && imageVersionForMove(standIn);
  const here = baseVersion || (inputs?.ok ? inputs.inputs.openclaw : byName && imageVersionForMove(byName));
  // No stand-in here, judged by the OpenClaw its inputs name: the build may
  // take only the published image of it, not one that came since (HB-1320).
  // Judged by its base's name: the image of that name the check read (HB-1319).
  const named = image.build && !standIn && byName?.imageId && tags.some((t) => t.tag === image.build!.base) ? byName.imageId : undefined;
  const checkedOn = { expect: standIn?.imageId ?? (image.build && inputs?.ok ? null : undefined), ...(named ? { named } : {}) };
  const buildBase = inputs?.ok && image.build ? `${imageRepository(image.build.tag)}:${inputs.inputs.openclaw}` : image.build?.base;
  // A pin judged by its name: the id of the image under it that the version
  // was read from, which the pin must still be when it is written (HB-1962
  // review: another image may take the name while the import waits).
  const pinnedImageId = image.pin && !image.build ? byName?.imageId : undefined;
  return { version: here, selectedImage: standIn?.tag ?? buildBase ?? image.pin, checkedOn, pinnedImageId };
}

/**
 * How much of an import's cause its rolled-back reason keeps: with its own
 * words, under the operation's 600-character outcome (operations.ts). A
 * build's refusal fits its advice in it (buildPinned, HB-1333).
 */
const ROLLBACK_CAUSE_ROOM = 500;

/**
 * Build the image an import pinned, on its target. A derived image's record
 * is written only by its own build (HB-1572): of a new name, of a record
 * that is not READY (nothing ready to keep: its recipe's next build anywhere
 * repairs it, as before), or on the machine the record names. Anywhere
 * else, a READY record's image is built as a copy, stamped as the record,
 * and the record is left as it is: an import onto a runner rewrote this
 * machine's record, or marked a working image failed.
 */
async function buildPinned(deps: ProvisionDeps, recipe: ImageRecipe, ownerId: string, checkedOn: { expect?: string | null; named?: string } | undefined, host: Pick<Host, 'kind' | 'name' | 'id'>): Promise<void> {
  const { store, provider } = deps;
  // The tag after the repository, which may name a registry with a port (HB-1357 review).
  const name = recipe.tag.slice(imageRepository(recipe.tag).length + 1);
  const derivedName = name.startsWith(DERIVED_TAG_PREFIX) ? name.slice(DERIVED_TAG_PREFIX.length) : undefined;
  // This machine's images, read before the record is: nothing is awaited
  // between reading the record and claiming it.
  const tags = derivedName ? await provider.listImageTags().catch(() => undefined) : undefined;
  // The target daemon's turn covers this whole function. A runner has its own
  // daemon, but shares this row with local Delete: onto a runner the caller
  // holds this machine's turn of the tag too, taken first, as a pin takes
  // them (HB-1962 review: a check here that this machine's turn was free
  // found a pin waiting in it, and rolled back a build its waiter was behind).
  const existing = derivedName ? store.getDerivedImage(derivedName) : undefined;
  // Another import or the Images page may have taken this name since the
  // preflight. Claim the shared BUILDING record before any provider await,
  // so one failed build cannot delete another build's successful record.
  if (existing?.status === 'BUILDING') throw new TransferError(`The image ${recipe.tag} is already building. Wait for it to finish, then import again.`, { statusCode: 409 });
  // Not the same image: other lines, or a base here that builds something else (HB-0986).
  const same = existing && existing.tag === recipe.tag ? recordBuilds(existing, recipe, tags) : false;
  if (existing && same === undefined) throw new TransferError(`${TargetOwns(host.kind === 'local' ? THIS_MACHINE : host.name)} images could not be read just now. Try the import again.`);
  if (existing && !same) {
    throw new TransferError(`A different image already has the name ${derivedName}. Import using the default image instead.`);
  }
  const newRecord = !!derivedName && !existing;
  const on = recordMachine(host);
  // Its own build, or a copy of a READY record another machine's build is.
  const own = !existing || existing.status !== 'READY' || existing.machine === on;
  if (newRecord) {
    // So it shows among this machine's images, and travels again from here.
    store.upsertDerivedImage({ name: derivedName!, tag: recipe.tag, base: recipe.base, basePackages: [], dockerfile: recipe.lines ?? '', createdBy: ownerId, machine: on });
  } else if (derivedName && own) {
    store.setDerivedImageStatus(derivedName, 'BUILDING', null);
  }
  deps.log?.('import.image_build', { image: recipe.tag });
  // The provider can throw before it has a build result (for example, a
  // full disk while creating the build context). Settle the image record
  // through the same cleanup as a Docker build that returned a failure.
  // What it says when it cannot build is kept whole in the import's rolled-back reason (HB-1333).
  // Built where the agent goes: a runner, for an import onto one (its
  // provider), was told of "this machine" and to build it here (HB-1515
  // re-review).
  const here = host.kind === 'local';
  const where = here ? THIS_MACHINE : host.name;
  const failed = `the image ${recipe.tag} could not be built ${atTarget(where)}: `;
  const room = ROLLBACK_CAUSE_ROOM - failed.length;
  // One it throws is cut at a word in the room too, not mid-word by the reason's own cut (HB-1333 review).
  // Stamped with the base its record here is given (got.base, below), as a Rebuild of it stamps it (HB-1516);
  // a copy, with the record's base, as a move's copy of it is (HB-1572).
  const copyOf = own ? {} : { stampBase: existing!.base };
  const got = await buildRecipeInTurn(provider, recipe, { where, here, prefer: recordBase(existing, on), ...checkedOn, room, asRecord: own, ...copyOf }).catch((err: unknown) => {
    rethrowIfCrash(err);
    return { ok: false as const, problem: fitWords(redactConsoleIdentities(String(err instanceof Error ? err.message : err)), room) };
  });
  if (!got.ok) {
    // The import rolls back completely; a record for an image that never
    // existed would not (found by the 26th audit).
    if (newRecord) store.deleteDerivedImage(derivedName!);
    else if (derivedName && own) store.setDerivedImageStatus(derivedName, 'FAILED', got.problem);
    throw new Error(`${failed}${got.problem}`);
  }
  if (derivedName && own) {
    // What it was built on there, and the base's packages laid on that before
    // the lines: a Rebuild builds the same image again, and the lines stay
    // the owner's alone, under their cap (HB-0986). With its machine, READY, in one write.
    store.finishDerivedBuild(derivedName, { base: got.base, basePackages: got.laid, machine: on });
  }
}

/**
 * The AI source an import without an explicit choice lands on. One rule for
 * the import and for a move's preflight, which promised the vendor-matching
 * source while the import took the ⭐ Default (audit #001).
 *
 * The installation's ⭐ Default, when this importer can see it, wins the
 * silent pick — "preselect this source whenever anyone creates or imports
 * an agent", as template.ts already did; a restore used to take the
 * importer's own first (2026-09-30). Otherwise prefer the importer's OWN
 * profile over one merely shared with the installation — defaulting onto
 * someone else's shared subscription would silently bill them.
 * Default → own+vendor-match → own → any vendor-match → anything.
 */
export function importProfile(store: ProvisionDeps['store'], ownerId: string, vendor: string | undefined): AIProfile | undefined {
  const profiles = store.listAIProfiles(ownerId);
  const mine = profiles.filter((p) => p.ownerId === ownerId);
  return (profiles.find((p) => p.defaultSource) ??
    mine.find((p) => p.vendor === vendor) ??
    mine[0] ??
    profiles.find((p) => p.vendor === vendor) ??
    profiles[0]);
}

function parseCopyManifest(raw: unknown): ExportManifest {
  const parsed = ManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const bad = parsed.error.issues[0];
    throw new TransferError(
      raw && typeof raw === 'object' && [EXPORT_FORMAT, LEGACY_EXPORT_FORMAT].includes((raw as any).format)
        ? `That export is malformed or from an incompatible version (${bad?.path.join('.') || 'manifest'}).`
        : "That file isn't a Hatchabot export.",
    );
  }
  // Belt and suspenders: the slug also has to survive our own slugifier
  // unchanged before it becomes a container name or workspace path.
  if (slugify(parsed.data.agent.slug) !== parsed.data.agent.slug) {
    throw new TransferError('That export has an unusable agent id.');
  }

  return parsed.data as ExportManifest;
}

/**
 * The folders of this machine an imported copy's manifest asked for (its
 * folder data sources and its legacy folders) are mounted by no import
 * (HB-1999): the manifest is unsigned, and a copy from another household, or
 * one passed around, could name a household folder by its usual path, with
 * write access. Those that pass the add route's own check here
 * (apps/folderShare.ts) are each a line on the agent's timeline
 * (`import.folder_to_confirm`), which the agent's view lists to its owner
 * (`foldersAsked`, agentView.ts) until the folder is added on its Data tab,
 * and which its next export carries on as declarations.
 */
export type { FolderAsked } from '../apps/folderShare.js';

/** How much of the list an import's outcome names: under the operation's 600 characters, with the words round it. */
const FOLDERS_ASKED_ROOM = 320;

/** What an import's outcome says of the folders its copy asked for: which, the access asked, and where to add them. */
export function foldersAskedWords(asked: readonly FolderAsked[], room = FOLDERS_ASKED_ROOM): string {
  const named: string[] = [];
  let used = 0;
  for (const f of asked) {
    const one = `${f.path} (${f.access === 'rw' ? 'read and write' : 'read-only'})`;
    if (used + one.length > room) break;
    named.push(one);
    used += one.length + 2;
  }
  const n = asked.length, more = n - named.length;
  const which = named.length ? `: ${named.join(', ')}${more ? `, and ${more} more` : ''}` : '';
  return `Its copy asked for ${n === 1 ? 'a folder' : `${n} folders`} of this machine, given to it only once you add ${n === 1 ? 'it' : 'them'}${which}. ` +
    `Its Data tab lists ${n === 1 ? 'it' : 'them'}: add each one it should have, read-only unless it needs to write.`;
}

export function readAgentUpload(stream: AsyncIterable<Buffer>, options: UploadOptions) {
  return readCopyUpload(stream, options, raw => {
    try { parseCopyManifest(raw); }
    catch (err) { throw Object.assign(err as Error, { statusCode: 400 }); }
  });
}

export async function importAgent(
  deps: ProvisionDeps & { dbPath?: string },
  data: Buffer | UploadedCopy,
  opts: ImportOptions,
): Promise<Agent> {
  // In-process callers with a complete file still use the counted stage.
  if (Buffer.isBuffer(data) && isLargeCopy(data)) data = await readAgentUpload(Readable.from([data]), { legacyLimit: data.length, framedLimit: data.length, dbPath: deps.dbPath });
  if (!(data instanceof UploadedCopy)) return importAgentInner(deps, data, opts);
  data.claimed = true; // an asynchronous HTTP response can now finish while the restore runs
  try { return await importAgentInner(deps, data, opts); }
  finally { await data.dispose(); }
}

/**
 * The slug an import takes, made way for: refused (TransferError, 400) when
 * a live agent of the owner's has it, and a deleted one's tombstone renamed
 * out of its way (releaseDeletedSlug). Run before the import's checks wait,
 * and again in the transaction that writes its row (HB-1784), since another
 * import of the same file may have made its row or left its tombstone
 * meanwhile: never the table's UNIQUE(owner_id, slug), a 500.
 */
function slugMakesWay(store: Pick<ProvisionDeps['store'], 'listAllActiveAgents' | 'releaseDeletedSlug'>, ownerId: string, slug: string): void {
  if (store.listAllActiveAgents().some((a) => a.ownerId === ownerId && a.slug === slug)) {
    throw new TransferError(`An agent with slug "${slug}" already lives here.`);
  }
  // A previously deleted agent's tombstone may still hold the slug.
  store.releaseDeletedSlug(ownerId, slug);
}

/** Check before expensive import work and again under the channel claim's write lock. */
function checkImportPoolBot(store: Pick<ProvisionDeps['store'], 'telegramPoolHas'>, accountId: string): void {
  if (store.telegramPoolHas(accountId)) {
    throw new TransferError(
      `Bot @${accountId} is a spare bot in this machine's pool, where the next new agent could take it. ` +
        'Remove it from the pool first (⚙ Settings → Messaging → Telegram), then import again.',
    );
  }
}

async function importAgentInner(
  deps: ProvisionDeps,
  data: Buffer | UploadedCopy,
  opts: ImportOptions,
): Promise<Agent> {
  const { store, secrets, provider } = deps;
  const log = deps.log ?? (() => {});

  let raw: unknown;
  let unpacked: Buffer | undefined;
  try {
    // Inflated on zlib's threads, not the event loop's (HB-0925), a few at a
    // time (HB-1162), and its state decoded a piece at a time (HB-1168).
    if (data instanceof UploadedCopy) raw = data.manifest;
    else ({ raw, state: unpacked } = await unpackExport(data));
  } catch {
    throw new TransferError("That file isn't a Hatchabot export (or is too large).");
  }
  const manifest = parseCopyManifest(raw);
  const dropped = (['setup', 'switches', 'app'] as const).filter((k) => (raw as { agent?: Record<string, unknown> }).agent?.[k] !== undefined && manifest.agent[k] === undefined);
  // The legacy decoder holds the state in memory. A framed upload already
  // has a bounded file, and the provider checks its expanded size on restore.
  const stateBuf = data instanceof UploadedCopy ? undefined : unpacked ?? Buffer.from(manifest.state, 'base64');
  if (stateBuf && stateBuf.length > MAX_RAW_STATE_BYTES) {
    throw new TransferError(
      `This archive's state is ~${(stateBuf.length / 1e6).toFixed(0)} MB — too large to import ` +
        `(the limit is about ${(MAX_RAW_STATE_BYTES / 1e6).toFixed(0)} MB).`,
    );
  }

  slugMakesWay(store, opts.ownerId, manifest.agent.slug);
  if (manifest.channel && store.findAgentUsingAccount(manifest.channel.accountId)) {
    throw new TransferError(
      `Bot @${manifest.channel.accountId} is already wired to an agent here.`,
    );
  }
  if (manifest.channel) checkImportPoolBot(store, manifest.channel.accountId);

  const profile = opts.aiProfileId
    ? store.getAIProfile(opts.aiProfileId)
    : importProfile(store, opts.ownerId, manifest.ai.vendor);
  if (!profile) throw new TransferError('Set up an AI source before importing.');
  const host = opts.hostId
    ? store.getHost(opts.hostId)
    : (store.listHosts(opts.ownerId).find((h) => h.kind === 'local') ??
      store.listHosts(opts.ownerId)[0]);
  if (!host) throw new TransferError('No host available to import onto.');
  // Before anything is created: the decision may be the caller's to make.
  const where = host.kind === 'local' ? THIS_MACHINE : host.name;
  const on = recordMachine(host);
  const image = manifest.image ? await settleImage(deps, manifest.image, opts, where, on) : {};
  // Data written by 2026.8+ cannot be read by 2026.7: refused before anything
  // is made, not discovered when the agent fails to start (night review).
  // One rule with a move between machines, moveCrossesDown: this check had
  // both directions the wrong way round, refusing 2026.7 → 2026.9 (the
  // normal upgrade) and letting 2026.9 → 2026.7 through (issue #20, 2026-10-09).
  // The image the OpenClaw check judged, which the build must pick too (HB-0986 review).
  let checkedOn: { expect?: string | null; named?: string } | undefined;
  // A pin's image as the OpenClaw check judged it, by its id (HB-1962 review).
  let pinJudged: { imageId?: string } | undefined;
  const refuseOlder = (here: string | undefined) => {
    if (moveCrossesDown(manifest.openclawVersion, here)) {
      throw new TransferError(`This copy was saved by OpenClaw ${manifest.openclawVersion}; ${where} would run it on ${here}, which cannot read it. Update ${targetOwns(where)} image first.`);
    }
  };
  if (manifest.openclawVersion) {
    const selection = await importImageVersion(deps, image, on, where);
    const here = selection.version;
    checkedOn = selection.checkedOn;
    pinJudged = { imageId: selection.pinnedImageId };
    refuseOlder(here);
  }
  // The file's own refusals, before anything is made: the import now answers
  // as soon as its operation begins and goes on in the background (phase 3),
  // so a refusal found after the row would no longer be the request's answer.
  // The archive is untrusted: the same reserved-name policy the web route
  // enforces applies here — a crafted archive must not smuggle in a
  // proxy/credential/loader variable. Refuse loudly rather than skip: a
  // quietly dropped var is this bug in a new costume. One exception, left
  // out and named rather than refused, so a Download stays restorable: a
  // value with a line break under a name the docker client reads, which
  // could be set until HB-1727 (clientEnvProblem).
  const envLeftOut: string[] = [];
  for (const v of manifest.envVars ?? []) {
    const reserved = reservedEnvProblem(v.name);
    if (reserved) {
      throw new TransferError(`This archive sets env var "${v.name}", which is not allowed: ${reserved}`);
    }
    if (clientEnvProblem(v.name, v.value)) { envLeftOut.push(v.name); continue; }
    const badValue = envValueProblem(v.name, v.value);
    if (badValue) throw new TransferError(`This archive can't be imported: ${badValue}`);
  }
  if (envLeftOut.length) opts.onEnvLeftOut?.(envLeftOut);
  if (manifest.channel && opts.verifyToken) {
    let username: string;
    try { username = await opts.verifyToken(manifest.channel.botToken); }
    catch (err) {
      if (err instanceof TelegramUnavailableError) throw new TransferError('Telegram did not answer, so the bot token in this file could not be checked. Try the import again in a moment.', { statusCode: err.statusCode });
      throw new TransferError('Telegram rejected the bot token in this file. Export the agent again, or import it and add a bot afterwards.');
    }
    if (username.toLowerCase() !== manifest.channel.accountId.toLowerCase()) {
      throw new TransferError(`The token in this file belongs to @${username}, not @${manifest.channel.accountId}.`);
    }
  }

  // Onto a runner, this machine's own provider: its turn of a tag is taken
  // before the runner's, by a pin and by a build alike (lockOrder.ts).
  const localOf = () => {
    const local = host.kind !== 'local' ? opts.localImageProvider?.() : undefined;
    return local && local !== provider ? local : undefined;
  };
  const localImageBusy = (tag: string) => {
    const local = localOf();
    return !!local && imageTagTurn(local, tag).busy();
  };
  const checkBuild = (tag: string) => {
    if (!tag.includes(':derived-')) return; // Plain recipes queue in their provider’s turn.
    if (derivedByTag(name => store.getDerivedImage(name))(tag)?.status === 'BUILDING') {
      throw new TransferError(`The image ${tag} is already building. Wait for it to finish, then import again.`, { statusCode: 409 });
    }
    // Said of the machine whose turn of the tag is taken: the target's, or this machine's (HB-1572).
    const busyOn = imageTagTurn(provider, tag).busy() ? where : host.kind !== 'local' && localImageBusy(tag) ? THIS_MACHINE : undefined;
    if (busyOn) {
      throw new TransferError(`The image ${tag} is busy on ${busyOn}. Wait for it to finish, then import again.`, { statusCode: 409 });
    }
  };
  const now = new Date().toISOString();
  const agent: Agent = {
    id: randomUUID(),
    ownerId: opts.ownerId,
    name: manifest.agent.name,
    slug: manifest.agent.slug,
    state: 'PROVISIONING',
    aiProfileId: profile.id,
    hostId: host.id,
    persona: manifest.agent.persona,
    // Always shared here, whatever the file says: memory is one per agent (2026-09-29).
    sharedMemory: true,
    webOnly: !manifest.channel,
    icon: validIcon(manifest.agent.icon) ? manifest.agent.icon : undefined,
    iconColor: validIconColor(manifest.agent.iconColor) ? manifest.agent.iconColor : undefined,
    // The per-agent model override survives the move only if the destination
    // profile is cloud and still offers it — landing on a different profile
    // (or a local one) drops it back to that profile's default rather than
    // pinning a model the new source can't serve.
    model:
      profile.vendor !== 'local' &&
      manifest.agent.model &&
      [profile.model, ...(profile.models ?? [])].includes(manifest.agent.model)
        ? manifest.agent.model
        : undefined,
    // Deliberately NOT carried over: a path that exists on the source may not
    // exist here, and silently mounting a same-named folder would be worse
    // than mounting nothing. Preflight warns; the owner re-shares explicitly.
    createdAt: now,
    updatedAt: now,
  };
  // And its source, deleted meanwhile: refused, not an agent on nothing (HB-0570).
  let op: ReturnType<typeof beginOperation>;
  try {
    // The agent, its settings and its recovery record are one database
    // change. A disk-full failure here must leave neither a half-imported
    // row nor a busy flag with no operation capable of clearing it.
    // Immediate: the write lock is taken before the slug's look, so another
    // process's row cannot come between the look and the insert.
    const createRow = () => store.transact(() => {
      // The machine may have been removed during image revalidation (HB-0275).
      if (!store.getHost(host.id)) throw new TransferError('The machine it was going to was removed meanwhile. Import it again onto another.');
      // The slug again, where the row is written: another import of it (a
      // resent request) may have made its row, or been undone and left its
      // tombstone, while the checks above waited (HB-1784).
      slugMakesWay(store, opts.ownerId, agent.slug);
      store.insertAgentOnSource(agent);
      // Its transcripts came with it: its lifetime totals include its time on
      // the source it ran on there, or an earlier one, unless that is the one
      // it lands on (a download restored where it was made). Marked as one
      // that ran on an earlier source here is (HB-1551).
      const ranElsewhere = [manifest.ai.ranOn, manifest.ai.ranBefore].find((id) => !!id && id !== profile.id);
      if (ranElsewhere) store.markRanOnAnotherSource(agent.id, ranElsewhere);
      if (manifest.agent.curatedSkills !== undefined) store.setAgentCuratedSkills(agent.id, manifest.agent.curatedSkills);
      if (image.pin) store.setAgentImage(agent.id, image.pin);
      // Before provisioning reads them: the container is made with these limits.
      const limits = importedLimits(manifest.agent, !!opts.mayBuild);
      if (limits.memoryCap) store.setAgentMemoryCap(agent.id, limits.memoryCap);
      if (limits.swapAllowance) store.setAgentSwapAllowance(agent.id, limits.swapAllowance);
      // The switches go into the config written over the restored one; the
      // setup layer keeps the imported copy re-configurable.
      const sw = manifest.agent.switches ?? {};
      if (sw.browser) store.setAgentBrowser(agent.id, true);
      if (sw.cronTriggers) store.setAgentCronTriggers(agent.id, true);
      if (sw.richMessages !== undefined) store.setAgentRichMessages(agent.id, sw.richMessages);
      if (sw.groupAccess) store.setAgentGroupAccess(agent.id, sw.groupAccess);
      if (sw.filesMaxMb) store.setAgentFilesMaxMb(agent.id, sw.filesMaxMb);
      // Its tasks come in its volume, and what adopts carried into it is in
      // the other install's database: adopting a folder into it again matches
      // them by look, not adding them twice (HB-0985). A move between
      // installs is this import too.
      store.markUnrecordedCarriedTasks(agent.id);
      const setup = manifest.agent.setup;
      // Older configured backups have no verified preview, including one whose
      // malformed setup block the reader dropped. Keep that decision on the new row.
      if (setup || manifest.agent.memberPersona !== undefined || dropped.includes('setup')) {
        const original = manifest.agent.memberPersona;
        store.setAgentParameters(agent.id, setup?.parameters ?? null, {
          carried: original == null || dropped.includes('setup') ? null : { template: original, layer: setup?.files?.persona ?? manifest.agent.persona },
        });
      }
      if (setup) {
        store.setAgentParamState(agent.id, setup.values ?? null, setup.files ?? null);
      }
      // A restart before RUNNING undoes the whole import (resumeImport).
      const started = beginOperation(deps.operations, 'import', agent.id, { slug: agent.slug, hostId: host.id, from: manifest.exportedAt }, { hostId: host.id, requestedBy: opts.requestedBy ?? opts.ownerId });
      opts.recordMoveOperation?.(started.id);
      return started;
    }, 'immediate');
    if (image.pin && !image.build) {
      const tag = image.pin;
      // Said of the machine whose turn it waited for: the target's, or this machine's before a runner's (HB-1572).
      const busyOn = (w: string) => () => new TransferError(`The image ${tag} is busy on ${w}. Wait for it to finish, then import again.`, { statusCode: 409 });
      const busy = busyOn(where);
      // The tag's turn is waited for, up to a minute (HB-1962): refused at
      // once when another import of the tag, its Delete or a build of it
      // held the turn, this one lost its upload. Onto a runner, this
      // machine's turn of the tag first, then the runner's, as an import that
      // builds for a runner takes them (lockOrder.ts): a waiter never makes
      // the turn's holder fail, and nothing takes them the other way round
      // (a Delete or another build takes one alone). One deadline for both.
      // While it waits it has no row, and holds no other turn; but it does
      // hold what the request holds from its start: an upload's capacity
      // slot (requestHolds, given up as the row is made, or as the request
      // answers), and a move's receipt lease (receiveMove, linked to the row,
      // finished with the outcome). With one agent left in the fleet's
      // allowance, another create is refused for that while (429).
      // On the monotonic clock, so a clock set back meanwhile gives neither
      // wait more time; keyedLock checks it again as a turn is passed on.
      const until = performance.now() + (opts.imageTurnWaitMs ?? IMAGE_TURN_WAIT_MS);
      const pinOnTarget = () => imageTagTurn(provider, tag).within(until, busy, async () => {
        // In the turn, the image is looked at again: deleted or rebuilt
        // meanwhile, it is no longer the one the checks above judged.
        const current = await settleImage(deps, manifest.image!, opts, where, on);
        if (current.pin !== tag || current.build) {
          throw new TransferError(`The image ${tag} changed. Import again.`, { statusCode: 409 });
        }
        // Another image under the tag (a rebuild of it, while this waited):
        // the OpenClaw check judged the one it read, by its id, so it judges
        // this one too, before the row (HB-1962 review: one too old for the
        // copy cannot read it).
        if (manifest.openclawVersion && pinJudged) {
          const again = await importImageVersion(deps, current, on, where);
          if (again.pinnedImageId !== pinJudged.imageId) refuseOlder(again.version);
        }
        return createRow();
      });
      const local = localOf();
      op = local ? await imageTagTurn(local, tag, { here: true }).within(until, busyOn(THIS_MACHINE), pinOnTarget) : await pinOnTarget();
    } else {
      if (image.build) checkBuild(image.build.tag);
      op = createRow();
    }
  } catch (err) {
    forgetFilesReplacing(agent.id);
    throw err;
  }
  // From here the agent exists but is mid-build: reconcile must not judge it.
  const release = markBusy(agent.id, 'import');

  const secretRef = importSecretRef(agent.id);
  // Every secret this import makes (env values, deploy keys): rollback deletes them.
  const envSecretRefs: string[] = [];
  // Only one put at a time. Earlier keys already have bindings and the
  // channel token's reference is derived from the durable agent id.
  const putImportSecret = async (ref: string, value: string) => {
    store.updateOperation(op.id, { params: { ...op.get().params, pendingSecretRef: ref } });
    envSecretRefs.push(ref);
    await secrets.put(ref, value);
  };
  let runtimeRef: string | undefined;
  try {
    opts.onOperation?.(op.id, agent.id);
    if (dropped.length) log('import.parts_dropped', { agentId: agent.id, parts: dropped });
    // Its repos come back before the spec is built (cloned by the seed). Its
    // folders are never mounted by the import (HB-1999): the manifest is
    // unsigned, so a copy from another household, or one passed around, could
    // ask for a household folder by its usual path, with write access. Those
    // that pass the add route's checks are listed to the owner with the access
    // asked (FolderAsked), to add on its Data tab; the others are not
    // available here, as before. Only the machine's owner, importing onto this
    // machine, is shown any: the data-sources routes let nobody else name a
    // host folder (2026-10-24), and a runner cannot see this machine's folders.
    const hostLocal = host.kind === 'local' && store.isMachineOwner(opts.ownerId);
    const skippedFolders: string[] = [];
    const askedFolders: FolderAsked[] = [];
    const skippedRepos: string[] = [];
    const folderDecls: Array<{ path: string; access: 'ro' | 'rw'; atHostPath: boolean; label: string }> = [];
    for (const d of manifest.agent.dataSources ?? []) {
      if (d.kind === 'folder') { folderDecls.push({ path: d.hostPath ?? '', access: d.access, atHostPath: d.mountAtHostPath === true, label: d.mountName }); continue; }
      if (store.listDataSources(agent.id).some((x) => x.mountName === d.mountName)) continue;
      if (!d.repoUrl) continue;
      // The clone's name and address reach the sync script's shell lines: an
      // unsigned bundle is held to what the add route makes (HB-0237).
      if (!validGitMountName(d.mountName) || !normalizeGitUrl(d.repoUrl)) { skippedRepos.push(d.mountName.slice(0, 64)); continue; }
      const id = randomUUID();
      let dsSecretRef: string | undefined;
      if (d.deployKey) {
        dsSecretRef = `data-source/${id}`;
        await putImportSecret(dsSecretRef, d.deployKey);
      }
      store.insertDataSource({ id, agentId: agent.id, kind: 'git', access: d.access, mountName: d.mountName, repoUrl: d.repoUrl,
        setupBinding: d.setupBinding ?? (!!manifest.agent.setup || manifest.agent.memberPersona !== undefined || dropped.includes('setup')),
        ...(dsSecretRef ? { secretRef: dsSecretRef } : {}), ...(d.pubKey ? { pubKey: d.pubKey } : {}), createdAt: now });
    }
    // Those its last machine was asked for and did not give, which its export carries on.
    for (const f of manifest.agent.foldersAsked ?? []) folderDecls.push({ path: f.path, access: f.access, atHostPath: f.atHostPath === true, label: f.path });
    // Its legacy folders (read-only at /data/<name>) are asked for read-only, as the add route would give them.
    for (const path of manifest.agent.sharedPaths ?? []) folderDecls.push({ path, access: 'ro', atHostPath: false, label: path });
    // Judged as the add route judges them, once its repos are made: the name
    // it would give a folder, not the one the copy wrote, must be free.
    const taken = sourceNamesTaken(store, agent);
    for (const f of folderDecls) {
      const share = hostLocal && f.path ? folderShare(f.path, f.atHostPath) : undefined;
      if (share?.mountName === undefined || (!f.atHostPath && taken.has(share.mountName))) { skippedFolders.push((f.path || f.label).slice(0, 512)); continue; }
      const bare = (x: string) => x.replace(/\/+$/, '') || '/';
      // No more than its view reads back (MAX_FOLDERS_ASKED), which only a made-up copy passes.
      if (askedFolders.length < MAX_FOLDERS_ASKED && !askedFolders.some((a) => bare(a.path) === bare(f.path))) askedFolders.push({ path: f.path, access: f.access, ...(f.atHostPath ? { atHostPath: true as const } : {}) });
    }
    if (skippedFolders.length) log('import.folders_not_here', { agentId: agent.id, folders: skippedFolders.slice(0, 8) });
    // One line each, which the agent's view and its next export read back
    // (foldersStillAsked): one path (at most 512 characters) fits a timeline line whole.
    for (const f of askedFolders) log(FOLDER_TO_CONFIRM, { agentId: agent.id, ...f });
    if (skippedRepos.length) log('import.repos_refused', { agentId: agent.id, names: skippedRepos.slice(0, 8) });
    const googleWaits = await attachCarried({ store, secrets }, agent, manifest.agent.googleAccounts ?? [], opts.byMove === true);
    if (googleWaits.length) log('import.google_to_attach', { agentId: agent.id, accounts: googleWaits.map((a) => a.email) });
    op.step('row-made');
    // Memberships travel verbatim, except the owner seat belongs to whoever
    // imports — it's their installation now. Inside the try: a malformed row
    // must roll back with everything else, not strand a half-made agent.
    // Owner rows first, so a `user` row whose id already equals the importer
    // can never be inserted BEFORE the owner seat and demote the importer to
    // a plain member (revocable, no owner privileges). Dedup then drops the
    // duplicate. Guards against a manifest whose row order isn't joined_at.
    const ordered = [...manifest.memberships].sort(
      (a, b) => (a.role === 'owner' ? 0 : 1) - (b.role === 'owner' ? 0 : 1),
    );
    const seen = new Set<string>();
    // The importer's own Telegram, when this machine knows it, as a new agent
    // is born with it (createAgentRecord): their first message just works. Not
    // when the file seats that id as somebody else (one person, two seats).
    const known = store.knownChannelUserId(opts.ownerId);
    const ownerChannelUserId = known && !manifest.memberships.some((m) => m.role !== 'owner' && m.channelUserId === known) ? known : undefined;
    // Web chat is an account's here, so it comes back only where the copy was
    // made (HB-2186). A password account's id is made up here: if it is here,
    // it is the one. A Google account has one id everywhere, so the source the
    // agent ran on must be one of ours too: the file is not taken at its word.
    const madeHere = !!manifest.ai.ranOn && !!store.getAIProfile(manifest.ai.ranOn);
    const chatsHere = (userId: string) => !!store.localAccount(userId) || (madeHere && !!store.emailForOwner(userId));
    const previousOwnerIds = manifest.memberships.flatMap((m) => (m.role === 'owner' && m.channelUserId && m.channelUserId !== known ? [m.channelUserId] : []));
    for (const m of ordered) {
      const userId = m.role === 'owner' ? opts.ownerId : m.userId;
      // Dedup by RESULTING userId: a `user` row whose id already equals the
      // importer (same Google account on both installs — "family member takes
      // the agent home") would otherwise collide with the remapped owner row
      // on UNIQUE(agent_id, user_id) and roll the whole import back.
      if (seen.has(userId)) continue;
      seen.add(userId);
      store.insertMembership({
        id: randomUUID(),
        agentId: agent.id,
        userId,
        role: m.role,
        displayName: m.displayName,
        // The owner seat's telegram id is the PREVIOUS owner's — the importer
        // is a different person, so drop it and let them claim first contact.
        // Carrying it over would (a) admit the stranger to this bot and
        // (b) poison knownChannelUserId so every future agent seeds and skips
        // the claim onto that stranger's id.
        channelUserId: m.role === 'owner' ? ownerChannelUserId : m.channelUserId,
        status: m.status,
        joinedAt: now,
        webChat: m.role !== 'owner' && m.status === 'active' && !!m.webChat && chatsHere(m.userId),
      });
    }
    op.step('members');

    if (manifest.channel) {
      // Its token was checked with Telegram before the row was made (above).
      const channel = manifest.channel;
      const localPut = secrets.writerOn?.(store.rawDb());
      if (!localPut) await secrets.put(secretRef, channel.botToken);
      store.transact(() => {
        checkImportPoolBot(store, channel.accountId);
        localPut?.(secretRef, channel.botToken);
        store.insertChannel({
          id: randomUUID(),
          agentId: agent.id,
          kind: channel.kind,
          accountId: channel.accountId,
          secretRef,
          // Construct the link from the validated account, independently of the archive's link.
          deepLink: `https://t.me/${channel.accountId}`,
          createdAt: now,
        });
      }, 'immediate');
    }
    op.step('channel');

    // Recreate the env vars BEFORE provisioning renders the runtime spec, so
    // the container boots with them (an agent without its env secrets is
    // silently broken). Their names were checked before the row was made.
    if (envLeftOut.length) log('agent.import_env_left_out', { agentId: agent.id, names: envLeftOut.join(', ') });
    for (const v of manifest.envVars ?? []) {
      if (clientEnvProblem(v.name, v.value)) continue;
      const envId = randomUUID();
      const envRef = `agent-env/${envId}`;
      await putImportSecret(envRef, v.value);
      store.insertAgentEnv({ id: envId, agentId: agent.id, name: v.name, secretRef: envRef, createdAt: now });
    }
    op.step('env');

    // Provision creates + seeds the volume; the snapshot then overwrites it
    // with the real state; a second provision re-applies THIS installation's
    // config (model, auth mode) over the imported openclaw.json — the seed
    // never touches existing workspace files, so memory survives.
    const recipe = image.build;
    if (recipe) {
      checkBuild(recipe.tag);
      const build = () => imageTagTurn(provider, recipe.tag).run(() => buildPinned(deps, recipe, opts.ownerId, checkedOn, host));
      // Onto a runner, this machine's turn of the tag first, then the
      // runner's, as a pin takes them (lockOrder.ts): a pin that comes while
      // this builds waits in this machine's turn, holding none this needs,
      // so nothing it does can fail this build (HB-1962 review).
      const local = localOf();
      await (local ? imageTagTurn(local, recipe.tag, { here: true }).run(build) : build());
    }
    const spec = await buildRuntimeSpec(deps, agent.id);
    try {
      ({ runtimeRef } = await provider.provision(spec));
    } catch (err) {
      // provision() makes the volume before it can fail in the seed: rollback
      // needs its name, or the volume stays as an orphan (audit, 2026-10-23).
      runtimeRef = provider.runtimeRefFor({ agentId: agent.id, slug: agent.slug });
      throw err;
    }
    store.setAgentRuntimeRef(agent.id, runtimeRef);
    op.step('created');
    if (data instanceof UploadedCopy) await provider.importStateFromFile(runtimeRef, data.file);
    else await provider.importState(runtimeRef, stateBuf!);
    op.step('state-copied');
    const respec = await buildRuntimeSpec(deps, agent.id);
    await provider.provision(respec);
    recordApplied(store, agent.id, respec);
    op.step('configured');
    await provider.start(runtimeRef);
    op.step('started');
    // First boot on an import can be slow (cold image on Docker Desktop's VM,
    // imported sessions to load) — give it 2 minutes, not the default 30s.
    await waitForHealthy(
      provider,
      runtimeRef,
      deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      120,
    );
    // Its conversations came pinned to the runtime they ran on there: one this
    // machine's source does not name (a machine login's claude-cli, here a
    // token) answered "Not logged in" until a start or rebuild cleared it, as
    // they do (audit #100). Best-effort, as there.
    await clearStaleRuntimePins(provider, runtimeRef, agent.slug, (e, d) => log(e, { agentId: agent.id, ...d }))
      .catch((err) => log('runtime.pin_failed', { agentId: agent.id, error: redactConsoleIdentities(String(err)).slice(0, 200) }));
    // $HOME rode the archive, but tools installed OUTSIDE it (apt, /usr/local)
    // come from the image — re-run the on-rebuild hook so an imported agent's
    // system tools are reconstituted, as rebuild does (audit 2026-09-08).
    await runRebuildHook(deps, agent.id, runtimeRef, log);
    // Let the skills/gateway settle before flipping to RUNNING, or a message
    // landing in the first ~30s starts a fresh session and archives the
    // imported conversation thread — the same guard rebuild uses (audit 2026-09-08).
    await waitForSkillsSettled(provider, runtimeRef, agent.slug, deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))), log);
    await reindexMemoryIfSwitched(deps, agent.id, runtimeRef, log);
    op.step('settled');
    // Its app's record last, once nothing can roll the import back: the app's
    // files and tasks came with the volume, and this is what manages them (audit #006).
    const app = manifest.agent.app;
    if (app) {
      store.setAgentApp({ agentId: agent.id, app: app.app, source: app.source, ref: app.ref, sha: app.sha, manifest: app.manifest,
        ...(app.previousSha ? { previousSha: app.previousSha, previousManifest: app.previousManifest } : {}),
        guidanceNotice: app.guidanceNotice, installedAt: app.installedAt, ...(app.testOk !== undefined ? { testOk: app.testOk } : {}) });
    }
    log('agent.imported', { agentId: agent.id, slug: agent.slug, from: manifest.exportedAt });
    const done = store.setAgentState(agent.id, 'RUNNING');
    // The folders it asked for, in its outcome: the Activity row of the
    // import and the page's toast at its end say so when it finished in the
    // background (a move, a large copy), not only its Data tab.
    // So are its Google accounts that wait to be attached (HB-2135), before its folders, whose list the Data tab has whole.
    op.done(['Imported.', ...(googleWaits.length ? [waitingWords(googleWaits)] : []),
      ...(askedFolders.length ? [foldersAskedWords(askedFolders, googleWaits.length ? 60 : undefined)] : [])].join(' '));
    // Nobody in the owner's seat on its bot: the importer's first message is
    // claimed, as a new agent's is, rather than left a pairing request to
    // find and approve by hand (HB-0076).
    const chan = store.getChannelForAgent(agent.id);
    if (chan?.kind === 'telegram' && !store.getMembership(agent.id, opts.ownerId)?.channelUserId) {
      opts.watchOwner?.(done, { accountId: chan.accountId, excludeIds: previousOwnerIds });
    }
    opts.afterStart(agent.id);
    return done;
  } catch (err) {
    rethrowIfCrash(err);
    // Roll back completely: a "Retry" on a half-imported agent would boot it
    // with a fresh seeded volume — an empty-headed impostor of the archive.
    // Only a confirmed cleanup permits "import again". Otherwise retain the
    // identity and hold cleanup so a peer cannot restart its source.
    // Record the rollback decision before attempting external cleanup.
    await retryBusyWrite(() => store.updateOperation(op.id, { params: { ...op.get().params, cleanupSecretRefs: envSecretRefs } }));
    if (!(await rollbackImport(deps, agent.id, runtimeRef, envSecretRefs))) {
      const message = 'Import failed. Cleanup is waiting. Keep the source stopped and retry cleanup when the runtime and secret store are available.';
      op.hold(message, { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' });
      throw new ImportCleanupPending(message);
    }
    log('import.rolled_back', { agentId: agent.id, error: redactConsoleIdentities(String(err)) });
    // Room for a build's refusal and how to fix it (HB-0986), under the
    // operation's 600-character outcome.
    const e = new TransferError(
      `Import failed and was rolled back — fix the cause and import again. (${boundedOperationOutcome(String(err instanceof Error ? err.message : err), ROLLBACK_CAUSE_ROOM)})`,
      err instanceof TransferError && err.statusCode === 409 ? { statusCode: 409 } : undefined,
    );
    op.rolledBack(e.userMessage);
    throw e;
  } finally {
    // However this ends, the busy flag must not outlive it: a stuck flag makes
    // reconcile skip this agent forever.
    release();
  }
}

/** Keep a transient writer lock from interrupting a durable transfer update. */
export async function retryBusyWrite(write: () => void): Promise<void> {
  for (;;) {
    try { return write(); }
    catch (err) {
      if ((err as { code?: string }).code !== 'SQLITE_BUSY') throw err;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

/** Where an imported agent's bot token is kept. */
function importSecretRef(agentId: string): string {
  return `channel/${agentId}/bot-token`;
}

/**
 * Undo a half-made import: its runtime and volume, its secrets, its channel
 * (the bot), its members, then the DELETED tombstone. Each step guarded on its
 * own so one failing does not skip the rest, but runtime destruction must
 * finish before any identity is discarded. False means cleanup is unconfirmed
 * and the held operation can try again without starting a second copy.
 */
async function rollbackImport(
  deps: ProvisionDeps,
  agentId: string,
  runtimeRef: string | undefined,
  envSecretRefs: string[],
): Promise<boolean> {
  const { store, secrets, provider } = deps;
  const log = deps.log ?? (() => {});
  const step = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      log('import.rollback_step_failed', { agentId, error: redactConsoleIdentities(String(e)) });
    }
  };
  // Its memory-search decision was never applied: dropped, as every other failed build does (2026-10-09).
  forgetEmbedDecision(agentId);
  if (runtimeRef) {
    try {
      await provider.destroy(runtimeRef, { purge: true });
    } catch (err) {
      rethrowIfCrash(err);
      log('import.rollback_step_failed', { agentId, error: redactConsoleIdentities(String(err)) });
      return false;
    }
  }
  try {
    for (const ref of new Set([importSecretRef(agentId), ...envSecretRefs])) await secrets.delete(ref);
  } catch (err) {
    rethrowIfCrash(err);
    log('import.rollback_step_failed', { agentId, error: redactConsoleIdentities(String(err)) });
    return false;
  }
  step(() => store.deleteChannelForAgent(agentId, 'all'));
  step(() => store.deleteMemberships(agentId));
  step(() => { for (const d of store.listDataSources(agentId)) store.deleteDataSource(agentId, d.id); });
  step(() => store.deleteAgentApp(agentId));
  // Env rows too — their secrets are already deleted above; a tombstone
  // keeping references to swept secrets is the residue class the v0.90
  // audit scrubbed.
  step(() => store.scrubAgentResidue(agentId));
  step(() => {
    const s = store.getAgent(agentId)?.state;
    if (s && s !== 'DELETING' && s !== 'DELETED') store.setAgentState(agentId, 'DELETING');
    if (store.getAgent(agentId)?.state === 'DELETING') store.setAgentState(agentId, 'DELETED');
  });
  return true;
}

/**
 * A share's draft owns only its setup answers until the import finishes and
 * provisioning can start. `legacyOutcome`: the words for an older release's
 * import (no claim), when its caller knows better than an interruption.
 */
export async function undoShareImport(
  { store, secrets }: Pick<ProvisionDeps, 'store' | 'secrets'>, op: OpHandle, outcome: string, legacyOutcome?: string,
): Promise<void> {
  const { agentId, params } = op.get();
  const { credentialRefs, ...claimParams } = params;
  const shareId = params.shareId;
  if (typeof shareId !== 'string') throw new Error('Inbox import is missing its share id');
  if (agentId) {
    // Older imports recorded only editable bindings. Adopt those refs before
    // the first deletion attempt, including a key already waiting for removal.
    const refs = store.transact(() => {
      const all = new Set<string>(Array.isArray(credentialRefs) ? credentialRefs : []);
      for (const env of store.listAgentEnv(agentId)) all.add(env.secretRef);
      for (const row of [...store.listDataSources(agentId), ...store.dataSourceRemovals(agentId)]) {
        if (row.secretRef) all.add(row.secretRef);
      }
      store.updateOperation(op.id, { params: { ...claimParams, credentialRefs: [...all] } });
      return all;
    }, 'immediate');
    for (const ref of refs) await secrets.delete(ref);
  }
  store.transact(() => {
    const draft = agentId && store.getAgent(agentId);
    if (draft) {
      store.scrubAgentResidue(draft.id);
      store.inbox.clearDraftContent(draft.id);
      if (draft.state !== 'DELETED') {
        if (draft.state !== 'DELETING') store.setAgentState(draft.id, 'DELETING');
        store.setAgentState(draft.id, 'DELETED');
      }
      store.afterCommit(() => forgetFilesReplacing(draft.id));
    }
    store.updateOperation(op.id, { params: claimParams });
    // An old operation names the delivery but cannot distinguish its own acceptance
    // from a later one. Undo its draft and leave the delivery as its recipient last set it.
    if (typeof params.claim !== 'string') {
      op.rolledBack(legacyOutcome ?? 'The interrupted import was undone. Check your inbox and agents. If the delivery is missing, ask the sender to share it again.');
      return;
    }
    const reopened = store.reopenShare(shareId, params.claim);
    op.rolledBack(reopened ? outcome : 'The interrupted import was undone. The delivery was already settled.');
  }, 'immediate');
}

/**
 * What the recipient of an older release's share import, held and now undone,
 * reads in Activity (HB-1714 review 1 #4): which copy (its draft's name, the
 * share's, or the slug its operation recorded), from whom, and why, often
 * long after the Accept. Held as its machine was gone, it says so.
 */
function heldShareWords(
  store: { getAgent(id: string): { name: string } | undefined; getHost(id: string): unknown; inbox: { shareOrigin(id: string): { agentName: string; fromEmail?: string } | undefined } },
  row: ReturnType<OpHandle['get']>,
): string {
  const shareId = typeof row.params.shareId === 'string' ? row.params.shareId : undefined;
  const share = shareId ? store.inbox.shareOrigin(shareId) : undefined;
  const name = (row.agentId ? store.getAgent(row.agentId)?.name : undefined) ?? share?.agentName
    ?? (typeof row.params.slug === 'string' ? row.params.slug : undefined);
  const sender = share?.fromEmail;
  // From the operation's machine, not its words: a failed rerun replaces the outcome.
  const hostId = row.hostId ?? (typeof row.params?.hostId === 'string' ? row.params.hostId : undefined);
  const removed = !!hostId && !store.getHost(hostId);
  return `Your accepted copy${name ? ` of ${name}` : ''}${sender ? ` from ${sender}` : ''} could not be set up`
    + `${removed ? ' after the machine it was going onto was removed' : ''}, and was undone. Ask ${sender ?? 'the sender'} to share it again.`;
}

/** Inbox cleanup needs only the draft, delivery and secret store, even on a removed runner. */
export async function resumeShareImport(deps: Pick<ProvisionDeps, 'store' | 'secrets'>, op: OpHandle): Promise<void> {
  const row = op.get();
  if (row.status === 'succeeded' || row.status === 'rolled_back') return;
  if (row.agentId && deps.store.getAgent(row.agentId)?.state === 'RUNNING') { op.done('Imported.'); return; }
  await undoShareImport(deps, op, 'Import interrupted — it is back in your inbox: accept it again.',
    row.status === 'held' ? heldShareWords(deps.store, row) : undefined);
}

/**
 * An import a restart cut off before RUNNING (the design's table, import
 * row): undo it, as a failed import undoes itself — a half-imported volume
 * must never start (Retry used to start one). If it reached RUNNING, it is
 * done. A runtime whose machine does not answer is held: [Try again].
 */
export async function resumeImport(deps: ProvisionDeps, opId: string): Promise<void> {
  const { store } = deps;
  const op = handleFor(deps.operations, opId);
  const row = op.get();
  const agent = row.agentId ? store.getAgent(row.agentId) : undefined;
  // A template accepted from the inbox goes back there, as a failed accept does (HB-0927).
  const shareId = typeof row.params?.shareId === 'string' ? row.params.shareId : undefined;
  // A child made from a master (Derive) is made again from it: there is no file.
  const childOf = typeof row.params?.childOf === 'string' ? row.params.childOf : undefined;
  // A clone is made again from its source, as a child is (HB-1164).
  const cloneOf = typeof row.params?.cloneOf === 'string' ? row.params.cloneOf : undefined;
  if (shareId) return resumeShareImport(deps, op);
  const again = childOf !== undefined ? `Making the child of ${childOf} was interrupted — make it again from ${childOf}.`
    : cloneOf !== undefined ? `Cloning ${cloneOf} was interrupted — clone it again.`
    : 'Import interrupted — import the file again.';
  if (!agent || agent.state === 'DELETED') { op.rolledBack(again); return; }
  if (agent.state === 'RUNNING' && !Array.isArray(row.params.cleanupSecretRefs)) { op.done('Imported.'); return; }
  // Every secret the import made: env values AND imported deploy keys. The
  // keys' rows are deleted by the rollback, and with them the only record of
  // where the keys were kept (audit #004).
  const secretRefs = [
    ...(typeof row.params.pendingSecretRef === 'string' ? [row.params.pendingSecretRef] : []),
    ...(Array.isArray(row.params.cleanupSecretRefs) ? row.params.cleanupSecretRefs : []),
    ...store.listAgentEnv(agent.id).map((e) => e.secretRef),
    ...store.listDataSources(agent.id).flatMap((d) => (d.secretRef ? [d.secretRef] : [])),
  ];
  // A restart inside the first provision comes before its ref is saved, but
  // the volume may already exist: the ref provision() would answer names it,
  // as the import's own failure path does (audit #003). Destroying one that
  // was never made is a no-op.
  const runtimeRef = agent.runtimeRef ?? deps.provider.runtimeRefFor({ agentId: agent.id, slug: agent.slug });
  const ok = await rollbackImport(deps, agent.id, runtimeRef, secretRefs);
  if (!ok) {
    op.hold(
      'Import interrupted by a restart, and its half-made copy could not be removed yet. Check the runtime and secret store. It will not start.',
      { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' },
    );
    return;
  }
  deps.log?.('import.rolled_back', { agentId: agent.id, error: 'interrupted by a restart' });
  op.rolledBack(again);
}
