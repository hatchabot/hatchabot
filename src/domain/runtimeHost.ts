export interface ContainerStats {
  /** The container name (an agent's runtimeRef is `docker://<name>`). */
  name: string;
  /** Percent of one core, e.g. 12.5. */
  cpuPct: number;
  memBytes: number;
  memLimitBytes: number;
  pids: number;
  /** Highest memory the container has used since it started (cgroup memory.peak), when readable. */
  memPeakBytes?: number;
  /** Times the container hit its memory cap and the kernel had to reclaim (cgroup memory.events `max`), when readable. */
  memCapHits?: number;
  /** Times the kernel killed a process in it for memory (memory.events `oom_kill`), when readable. */
  memOomKills?: number;
  /** How much of it sits in swap now (cgroup memory.swap.current; with zswap, before compression), when readable. */
  swapBytes?: number;
  /** When the container last started (docker State.StartedAt): its cgroup counters count from then. */
  startedAt?: string;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    /** Plain-English text safe to show a non-technical user (§11.3). */
    readonly userMessage: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ProviderError';
  }
}
