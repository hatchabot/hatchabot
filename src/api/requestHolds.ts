import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Capacity } from '../orchestrator/lifecycle/capacity.js';
import { ownerIdOf } from './principal.js';

/**
 * What a request holds until it answers (HB-0630): its keys held once, and
 * its place under the agent caps.
 *
 * One request at a time for a key (an agent's un-archive, an owner's manager
 * setup): a double-click ran both, and each made its own (night review).
 * Held until the request's handler answers, however long its work takes
 * (HB-0630): its answer is the end of its work, whether or not its caller is
 * still there to read it. Let go at onSend, which comes with every answer:
 * onResponse never comes for a caller that hung up (the answer is never
 * finished), so holds let go there lasted ten more minutes after the work,
 * and a lapse at ten minutes let a second request in while a slow first one
 * (a big import, a clone's export) still worked.
 *
 * Agent caps, checked by EVERY path that creates or revives a live agent
 * (create, import, restore from file, clone, derive, accept a shared
 * template, un-archive): the agent lifecycle service's `capacity`
 * (src/orchestrator/lifecycle/capacity.ts) counts, and each request that
 * passed holds a place until its row is made (`capRowMade`, HB-1121) or it
 * answers, with its keys.
 *
 * `registerRoutes` (src/api/routes.ts) builds one and lets go of a request's
 * holds at its onSend; the routes ask `holdOnce`, `capProblem` and
 * `capRowMade` through the RouteContext. They were a Map and four functions
 * of `registerRoutes` until HB-1619.
 */
export interface RequestHolds {
  /** False when another request holds the key; else this request holds it (again). */
  holdOnce(req: FastifyRequest, key: string): boolean;
  /** Why this caller may not make one more agent now, or undefined, and then a place is held for the request. */
  capProblem(req: FastifyRequest): string | undefined;
  /** Its row is made and counts itself (HB-1121): the request's place goes now. */
  capRowMade(req: FastifyRequest): void;
  /** Let go of everything this request holds: its keys, then its place (its onSend). */
  release(reqId: string): void;
}

export interface RequestHoldsDeps {
  /** The agent caps' places (the agent lifecycle service's `capacity`). */
  capacity: Pick<Capacity, 'claim' | 'release'>;
  /** Is the caller the machine's owner? Asked only when a member's ceiling applies. */
  ownsLocalHost: (req: FastifyRequest) => boolean;
}

export function createRequestHolds(deps: RequestHoldsDeps): RequestHolds {
  const { capacity, ownsLocalHost } = deps;
  const onceHeld = new Map<string, string>(); // key → request
  return {
    holdOnce: (req, key) => {
      const holder = onceHeld.get(key);
      if (holder !== undefined && holder !== req.id) return false;
      onceHeld.set(key, req.id);
      return true;
    },
    capProblem: (req) => capacity.claim(req.id, ownerIdOf(req), () => ownsLocalHost(req)),
    capRowMade: (req) => { capacity.release(req.id); },
    release: (reqId) => {
      for (const [k, id] of onceHeld) if (id === reqId) onceHeld.delete(k);
      capacity.release(reqId);
    },
  };
}

export function registerRequestHolds(app: FastifyInstance, requestHolds: Pick<RequestHolds, 'release'>): void {
  app.addHook('onSend', async (req, _reply, payload) => { requestHolds.release(req.id); return payload; });
}
