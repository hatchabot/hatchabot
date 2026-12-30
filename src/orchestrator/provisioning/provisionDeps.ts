/**
 * What a build of an agent's container is handed (the store, secrets,
 * provider and channel, and the sleep, log and notices tests replace), and
 * what every build step shares. (HB-1620: provisioning/ was
 * lifecycle/provision.ts.)
 */
import type { Store } from '../../store/store.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import { type RuntimeProvider, ProviderError } from '../../providers/provider.js';
import type { ChannelProvisioner } from '../../channels/channel.js';
import { briefCause } from '../../domain/redact.js';
import type { OperationRecorder } from '../coordination/operations.js';
import type { JudgedImage } from '../coordination/judgedImage.js';
import type { BuildImageMissing } from './buildImage.js';
import type { OpsDoor } from '../../ops/opsServer.js';

export interface ProvisionDeps {
  store: Store;
  /** Who records the long operations a build is part of (a move, an import): their rows, and the journal their lines go to. */
  operations: OperationRecorder;
  secrets: SecretStore;
  provider: RuntimeProvider;
  channel: ChannelProvisioner;
  /**
   * The management agents' door (src/ops/opsServer.ts), for a build of one:
   * the process's listener, built with the handlers it answers with (HB-1654).
   * A move, a copy, an import begun by a route or an adopt, which a
   * management agent never takes, passes NO_OPS_DOOR: a manager's build that
   * reached it is refused before anything of the manager is made. A resumed
   * import shares the restore's deps (operationsResume.ts depsFor) and gets
   * the process's door, which it never opens.
   */
  opsDoor: OpsDoor;
  /** Injected so tests don't sleep. */
  sleep?: (ms: number) => Promise<void>;
  log?: (event: string, detail: Record<string, unknown>) => void;
  /**
   * Ask the agent to distil the live conversation into MEMORY.md before this
   * rebuild replaces the container. Set when the rebuild will change the AI
   * backend (a source switch), which makes OpenClaw reset the thread — the
   * summary is what survives the reset. Best-effort; never blocks the rebuild.
   */
  checkpointMemory?: boolean;
  /** The queue owns cleanup until the checkpoint ends and gives its slot back early. */
  checkpointTurn?: { checkpointSlot?: { release(): void } };
  /**
   * A rebuild's: may it run once it is up? Judged under the write lock in the
   * transaction that says RUNNING (a budget's resume that queued it,
   * HB-1763). False: its new container is stopped again and it is STOPPED;
   * one that cannot be confirmed stopped is RUNNING, for the budget's next pass.
   */
  keepRunning?: () => boolean;
  /**
   * A rebuild's: the image a check judged it on (a source switch's, HB-1763):
   * the tag, null for the fleet default, and the id it named then. The image
   * it would be built on is read again just before its render; not that one,
   * the agent's model is judged again on it, and one it cannot run there is a
   * refusal at render (the agent kept as it was).
   */
  judgedImage?: JudgedImage;
  /** A rebuild's: its image (`image`: its pin) was asked for before its turn and could not be had. Not pulled again in the turn, which every other rebuild waits for (HB-2226). */
  imageNotHad?: { image: string | undefined; missing: BuildImageMissing };
  /** A rebuild's: on the image its container runs, not the machine's current one; an agent pinned to an image, on that (HB-2118). */
  keepImage?: boolean;
  /**
   * The machine's embedding service (src/embedder), for agents switched to
   * it: bring it up, and mint this agent's key. Absent (a runner, a test):
   * the agent is built on the baked engine and told so.
   */
  embedder?: {
    /** Bring the service up if need be and mint this agent's key — or, with an
     *  external server configured, that server's address, key and model. */
    /** A key for the agent on the memory search service of the machine it is being built on (a runner has its own). */
    credentialsFor(agentId: string, hostId?: string): Promise<{ baseUrl: string; token: string; model: string }>;
    /** Rewrite these machines' door key files from the store now (a move that rolled back put a key back). */
    syncKeys?(hostIds: Array<string | null>): Promise<void>;
  };
  /** Post a line to the agent's chat (default: Telegram via notifyAgentChat).
   *  Injectable so tests stay off the network. */
  notify?: (agentId: string, text: string) => Promise<unknown>;
  /**
   * No pool bot free and no token pasted: carry on web-only (as `hbt
   * skip-telegram` does) instead of parking on "paste a bot token". For the
   * flows that never asked the owner about Telegram — an unarchive, a clone,
   * a template import — where a dry pool is a surprise rather than a choice
   * (2026-10-07: an unarchived agent sat in PROVISIONING for want of a bot).
   * Create keeps parking: its form and the CLI ask, so a token is coming.
   */
  webOnlyIfNoBot?: boolean;
}

/** The image a check judged a rebuild on (ProvisionDeps.judgedImage): kept on the agent for its rebuild (coordination/judgedImage.ts, HB-1772). */
export type { JudgedImage } from '../coordination/judgedImage.js';

export const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function userMessageFor(err: unknown): string {
  if (err instanceof ProviderError) return err.userMessage;
  if (err && typeof err === 'object' && 'userMessage' in err) {
    return String((err as { userMessage: unknown }).userMessage);
  }
  // An error nobody wrote a sentence for still has to say something the owner
  // can act on or send on. The cause is redacted, never raw (docs/audit-2026-09-19.md).
  const cause = briefCause(err);
  return cause
    ? `Something went wrong setting up your agent. Try again? (${cause})`
    : 'Something went wrong setting up your agent. Try again?';
}
