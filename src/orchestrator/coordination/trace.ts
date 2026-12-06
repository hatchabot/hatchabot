import type { Store } from '../../store/store.js';

/** A line to the log AND to the agent's timeline (with no id: `detail.agentId`'s). */
export type Trace = (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;

export interface TraceDeps {
  /** Where the timeline is kept. */
  store: Pick<Store, 'recordEvent'>;
  /** The server's log: its detail, then the event. */
  info: (detail: Record<string, unknown>, event: string) => void;
}

/**
 * Orchestrators already report what they do; this sends it to the log AND
 * to the agent's timeline, so the app can answer "what happened to this
 * agent?" instead of only "what state is it in now?". The agent is the one
 * named, or else the `agentId` its detail carries; a line with neither goes
 * to the log only. A timeline write that fails never breaks the operation it
 * describes. Built once by `registerRoutes` (src/api/routes.ts), which held it
 * as a function of its own until HB-1619, and handed to every service.
 */
export function createTrace(deps: TraceDeps): Trace {
  const { store, info } = deps;
  return (agentId) => (event, detail) => {
    info(detail, event);
    const id = agentId ?? (typeof detail.agentId === 'string' ? detail.agentId : undefined);
    if (id) {
      try {
        store.recordEvent(id, event, detail);
      } catch {
        /* a timeline write must never break the operation it describes */
      }
    }
  };
}
