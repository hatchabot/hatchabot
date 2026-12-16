import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Agent } from '../domain/types.js';
import { agentOwnerId } from '../store/agentWorkState.js';
import type { Store } from '../store/store.js';
import { ownerIdOf } from './principal.js';

const replyAgent = Symbol('agent whose owner may read the reply');
type OwnerRequest = FastifyRequest & { [replyAgent]?: string };

/** Mark an owner-only JSON answer, including errors from awaited work. */
export function ownerReplyFor(req: OwnerRequest, id: string): void {
  req[replyAgent] = id;
}

// For routes that admit one agent's owner and return private JSON about it.
export function ownerReplyLookup<Args extends unknown[]>(lookup: (req: FastifyRequest, ...args: Args) => Agent | undefined) {
  return (req: FastifyRequest, ...args: Args) => {
    const agent = lookup(req, ...args);
    if (agent) ownerReplyFor(req, agent.id);
    return agent;
  };
}

export function registerOwnerReplies(app: FastifyInstance, store: Store): void {
  app.addHook('preSerialization', (req: OwnerRequest, reply, payload, done) => {
    const scope = req[replyAgent];
    if (!scope) return done(null, payload);
    if (agentOwnerId(store, scope) === ownerIdOf(req)) return done(null, payload);
    reply.code(404);
    done(null, { error: 'Not found' });
  });
}
