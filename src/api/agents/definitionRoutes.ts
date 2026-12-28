import { ownerReplyFor } from '../ownerReplies.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ownerIdOf } from '../principal.js';
import type { RouteContext } from '../routeContext.js';

/**
 * PUT /v1/agents/:id/params (HB-0814): the values, or a reset. Each is read
 * as before: `values` is checked by the service in its own words
 * ("Malformed setup values."), and so is `was`, what the form showed of them
 * before they were changed (HB-2207); `reset` is yes when truthy, and a body that
 * is not an object is read as without either (the service's 400).
 */
const SetupValuesBody = z.object({ values: z.unknown().optional(), was: z.unknown().optional(), reset: z.unknown().optional() });

/** A sha256 as the look gives it: 64 lowercase hex. */
const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);
/** POST /v1/agents/:id/params/originals (HB-1948): each original vouched for, by the sha256 of the text the owner looked at. */
const ConfirmOriginalsBody = z.object({ confirm: z.object({ soul: SHA256.optional(), agents: SHA256.optional() }) });

/**
 * An agent's definition: the routes (HB-0808 step 15, part C). Its setup
 * values applied to its files, its owner's look at the originals setup
 * saved (HB-1948), and a master's definition pushed to its children. The
 * route finds the agent and checks it is not busy where the old route did;
 * the rules are the definition service's (`ctx.definition`,
 * src/orchestrator/definition/). No hook.
 */
export function registerDefinitionRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { ownedAgent, refuseAgentWork } = ctx;
  const { values, push, originals } = ctx.definition;

  /**
   * Edit (or reset) a configured template copy's setup values in place —
   * standing preferences change over time, and a Share→Import round-trip is
   * a terrible way to flip "enable LEAPS". The agent keeps its raw
   * placeholder-bearing layer from import (paramFiles); this re-renders
   * SOUL/AGENTS/persona from it with the new values. A snapshot is taken
   * first, so a re-render over hand-edits is always recoverable.
   */
  app.put<{ Params: { id: string }; Body: { values?: Record<string, string>; reset?: boolean } }>(
    '/v1/agents/:id/params',
    async (req, reply) => {
      const agent = ownedAgent(req, req.params.id);
      if (!agent?.runtimeRef) return reply.code(404).send({ error: 'Not found' });
      const ready = values.prepare(agent, SetupValuesBody.safeParse(req.body).data ?? {});
      if (!ready.ok) return reply.code(ready.status).send({ error: ready.error });
      if (refuseAgentWork(agent, reply)) return reply;
      ownerReplyFor(req, agent.id);
      const r = await ready.body();
      if (!r.ok) return reply.code(r.status).send({ error: r.error });
      return r.body;
    },
  );

  /**
   * Its owner's look at the originals setup saved (HB-1948): SOUL.md and
   * AGENTS.md whole, each with its sha256 and what Download and Send make of
   * it. Step-up (src/api/publicRoutes.ts): an original saved before links
   * were checked may be whatever its link led to, the agent's settings and
   * tokens among them. Read from the store alone, so the agent need not run.
   */
  app.get<{ Params: { id: string } }>('/v1/agents/:id/params/originals', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    reply.header('cache-control', 'no-store');
    return originals.look(agent);
  });

  /**
   * Its owner vouches for originals they looked at (HB-1948): each by the
   * sha256 the look gave. Marked checked only while each is still that text
   * and the one setup saved; else 409 and nothing marked. Step-up, as the look.
   */
  app.post<{ Params: { id: string } }>('/v1/agents/:id/params/originals', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    const body = ConfirmOriginalsBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Send { confirm: { soul or agents: the sha256 you looked at } }.' });
    const r = originals.confirm(agent.id, body.data.confirm);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    return r.body;
  });

  /**
   * Master → children definition push: re-render every RUNNING child's
   * SOUL/AGENTS from the master's CURRENT files, keeping each child's own
   * setup values. Snapshot-first per child, so any push is reversible; the
   * child's MEMORY.md (its lived history) is never touched. A merged
   * proposal's push comes here too (memoryRoutes.ts, by `app.inject`).
   */
  app.post<{ Params: { id: string } }>('/v1/agents/:id/push-definition', async (req, reply) => {
    const master = ownedAgent(req, req.params.id);
    // Not the caller's, or not there: the answer every agent route gives (it said "Start the master", HB-1686).
    if (!master) return reply.code(404).send({ error: 'Not found' });
    if (!master.runtimeRef || master.state !== 'RUNNING') {
      return reply.code(409).send({ error: 'Start the master to push its definition.' });
    }
    // The master mid-operation (a restore, a move) has files that are not its
    // definition yet.
    if (refuseAgentWork(master, reply)) return reply;
    const r = await push.push(master, ownerIdOf(req), (id) => ownedAgent(req, id));
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    return r.body;
  });
}
