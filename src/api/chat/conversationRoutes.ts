import type { FastifyInstance } from 'fastify';
import { ownerIdOf } from '../principal.js';
import type { RouteContext } from '../routeContext.js';
import { searchTerms } from '../../orchestrator/conversation/search.js';

/**
 * An agent's conversations as Hatchabot reads them: the routes (HB-0808 step
 * 13, HB-0826). The unread mark cleared when the console is open (POST
 * /v1/agents/:id/seen), the home screen's Recent list (GET /v1/recent) and
 * its Find (GET /v1/conversations/search).
 * The reads, their caches and the Recent capture are the conversations
 * service's (`ctx.conversations`, src/orchestrator/conversation/). No hook,
 * no body.
 */
export function registerConversationRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { store, visibleAgent, conversations } = ctx;

  // The console is open (or just closed): everything so far counts as read.
  app.post<{ Params: { id: string } }>('/v1/agents/:id/seen', async (req, reply) => {
    const agent = visibleAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'No such agent.' });
    store.setAgentSeen(ownerIdOf(req), agent.id, Date.now());
    return { ok: true };
  });

  /**
   * The home screen's Recent list: the agents this person can open that were
   * active in the last week, each with its last line as they could read it
   * (the service's `recent`). ?all=1 is the whole week.
   */
  app.get<{ Querystring: { all?: string } }>('/v1/recent', async (req) => {
    const me = ownerIdOf(req);
    return conversations.recent(me, req.query.all === '1');
  });

  /**
   * "Which agent was I talking to about …?": the agents whose conversations,
   * as this person could read them, hold the words (search.ts). `q` is what
   * to look for; given more than once, each is another way to say it.
   * ?manager=0 leaves the Hatchabot agent's own chats out. The words are in
   * the query, which the request log drops (requestLog.ts).
   */
  app.get<{ Querystring: { q?: string | string[]; manager?: string } }>('/v1/conversations/search', async (req, reply) => {
    const terms = searchTerms([req.query.q ?? []].flat().map(String));
    if ('error' in terms) return reply.code(400).send(terms);
    const gone = new AbortController();
    reply.raw.once('close', () => gone.abort());
    return conversations.search(ownerIdOf(req), terms, { skipManager: req.query.manager === '0', signal: gone.signal });
  });
}
