import { ProviderError, type ContainerStats } from './runtimeHost.js';

export interface EmbedderSpec {
  image: string;
  /** Host path of the model file, mounted read-only. */
  modelPath: string;
  modelAlias: string;
  /** The server's key (llama-server --api-key). */
  key: string;
  /** The door: the runtime image's node, this script, and where it listens. */
  doorImage: string;
  doorScript: string;
  doorPort: number;
  /** Host address the door is published on — where agents reach this machine. */
  doorBind: string;
  /** Host path of the keys file (sha256 → agent id), mounted read-only. */
  keysFile: string;
  /** Host path of the file holding the server's key (0600, beside keysFile). */
  serverKeyFile: string;
  perMin: number;
  /** Request bodies a minute, per key, in MB (HB-0026). */
  mbPerMin: number;
  /** Run the door as this user so it can read the 0600 keys file. */
  uid: number;
  gid: number;
  /** The model's checksum, so a runner's copy is compared without hashing this one again. */
  modelSha256?: string;
}

/** What a runner's copy of the key files needs: the files, an image with a shell to write them, their owner. */
export type EmbedKeyFiles = Pick<EmbedderSpec, 'keysFile' | 'serverKeyFile' | 'doorImage' | 'uid' | 'gid'>;

export type ContainerState = 'running' | 'stopped' | 'absent';
export interface EmbedderStatus {
  embedder: ContainerState;
  door: ContainerState;
  /** `host:port` agents call, when the door is published. */
  doorAddress?: string;
  /**
   * The engine runs on another memory limit than the one asked for now (a
   * limit changed since it started): the health loop starts it again, and the
   * start replaces it (HB-1021).
   */
  engineMemoryOff?: boolean;
  /** From a start: it replaced the engine (on another key or memory limit). */
  engineReplaced?: boolean;
}

/** RuntimeProvider['embedding']: the machine's embedding service (src/embedder). */
export interface EmbedderHost {
  /** Bring both containers up, idempotently. */
  ensureEmbedder(spec: EmbedderSpec): Promise<EmbedderStatus>;
  embedderStatus(): Promise<EmbedderStatus>;
  stopEmbedder(): Promise<void>;
  /** The service gone for good, with its volumes and network (a runner being removed from this Hatchabot). */
  removeEmbedder(): Promise<void>;
  /** The engine container's live memory and CPU (from `docker stats`), for the health loop's memory guard. */
  embedderStats(): Promise<ContainerStats | undefined>;
}

/**
 * A memory search start that stopped before it changed anything: the engine
 * and its door are as they were (the old engine Docker would not remove, a
 * runner's files that could not be copied there, the service's network that
 * could not be checked). The health loop's start of an engine off its memory
 * limit leaves a service so as it was, serving on its old limit, and tries
 * again at its next tick (HB-1021).
 */
export class EmbedderUntouchedError extends ProviderError {
  constructor(message: string, userMessage: string, options?: { cause?: unknown }) {
    super(message, userMessage, options);
    this.name = 'EmbedderUntouchedError';
  }
}
