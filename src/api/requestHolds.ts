import type { FastifyRequest } from 'fastify';

/**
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
 * `registerRoutes` (src/api/routes.ts) builds one and lets go of a request's
 * holds at its onSend; the routes ask `holdOnce` through the RouteContext.
 * It was a Map and two functions of `registerRoutes` until HB-1619.
 */
export interface OnceHolds {
  /** False when another request holds the key; else this request holds it (again). */
  holdOnce(req: FastifyRequest, key: string): boolean;
  /** Let go of every key this request holds (its onSend). */
  release(reqId: string): void;
}

export function createOnceHolds(): OnceHolds {
  const onceHeld = new Map<string, string>(); // key → request
  return {
    holdOnce: (req, key) => {
      const holder = onceHeld.get(key);
      if (holder !== undefined && holder !== req.id) return false;
      onceHeld.set(key, req.id);
      return true;
    },
    release: (reqId) => {
      for (const [k, id] of onceHeld) if (id === reqId) onceHeld.delete(k);
    },
  };
}
