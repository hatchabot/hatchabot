import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { MemberStore } from '../../store/memberStore.js';
import type { Store } from '../../store/store.js';
import type { ConsoleAccess } from '../console/consoleAccess.js';

/** A refusal from the invitation or roster service, worded for HTTP by the route. */
export type MemberRefusal =
  | { refused: 'invalid' | 'not-found' | 'expired'; error: string }
  | { refused: 'conflict'; error: string; code?: string }
  /** Something on the agent's machine did not happen (a write in its container): try again. */
  | { refused: 'failed'; error: string }
  | { refused: 'ops-alone' };

/** Only the feature operations and shared queries a member service uses.
 * The facade stays the same object for transactions and per-install locks. */
export type MemberData<Feature extends keyof MemberStore, Shared extends keyof Store> =
  { members: Pick<MemberStore, Feature> } & Pick<Store, Shared>;

/** Dependencies used by both invitation and roster operations. */
export interface MemberServiceDeps {
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor: (hostId: string) => RuntimeProvider;
  /** A line to the log AND to the agent's timeline. */
  trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  /** How this Hatchabot signs people in (read at each call). */
  authMode: () => 'password' | 'accounts' | 'identity' | undefined;
  /** Keep the gateway's list of people in step after a member changes. */
  consoleAccess: Pick<ConsoleAccess, 'ensureReady'>;
  /** Return the channels service's door to its resting policy. */
  restDoor: (agent: Agent) => Promise<void>;
  /** A line to the server's log for a failure the person is not told of. */
  logError: (detail: Record<string, unknown>, msg: string) => void;
}
