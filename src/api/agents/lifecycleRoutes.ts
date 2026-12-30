import { ownerReplyFor } from '../ownerReplies.js';
import type { PublicAccessApi } from '../publicAccess.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Agent } from '../../domain/types.js';
import { REBUILD_MAX_AGE_MOST, REBUILD_POLICIES, pendingRebuildReply, rebuildMaxAgeDays, rebuildPolicy, type RebuildPolicy } from '../../domain/rebuildPolicy.js';
import { canTransition } from '../../domain/stateMachine.js';
import { AgentBusyError } from '../../orchestrator/coordination/busy.js';
import { NoLongerSleepy } from '../../orchestrator/lifecycle/hibernate.js';
import { AgentEditBody } from '../../orchestrator/lifecycle/agentEdits.js';
import { MAX_REBUILD_CONCURRENCY } from '../../orchestrator/lifecycle/rebuildQueue.js';
import { agentTimeZone } from '../../orchestrator/schedules/timezone.js';
import { snapshotModels } from '../../orchestrator/usage/modelLedger.js';
import { publicOperation } from '../../orchestrator/coordination/operations.js';
import { RecoverError } from '../../orchestrator/lifecycle/operationsResume.js';
import { ownerIdOf } from '../principal.js';
import { MACHINE_OWNER_ONLY, queryLimit, zodMessage, type RouteContext } from '../routeContext.js';
import { isPublic } from '../trust.js';

/**
 * POST /v1/agents/:id/rebuild. `checkpoint`: summarise a running agent's live
 * conversation into MEMORY.md first. `stoppedWaits`: a rebuild to apply a
 * change just made, so a stopped agent keeps it for its next start. No body
 * is a plain rebuild (HB-0814).
 */
const RebuildBody = z.object({ checkpoint: z.boolean().nullish(), stoppedWaits: z.boolean().nullish() }).nullish();
/** POST /v1/agents/:id/rebuild-empty: the owner's yes, said in the body (HB-1733). */
const RebuildEmptyBody = z.object({ confirm: z.literal(true) });
/** POST /v1/operations/:id/recover: the owner's choice, one of the operation's recovery actions. */
const RecoverBody = z.object({ action: z.string().min(1).max(32) });

const CreateAgent = z.object({
  name: z.string().trim().min(1).max(64),
  persona: z.string().max(4000).optional(),
  aiProfileId: z.string().min(1),
  hostId: z.string().min(1),
  sharedMemory: z.boolean().optional(),
  /** Optional per-agent model override, chosen from the profile's menu. */
  model: z.string().min(1).max(64).optional(),
  /** Telegram user ids to admit without pairing — carried from an adopted
   *  agent, so the people already talking to it are not made to knock. */
  seedMembers: z.array(z.string().regex(/^\d{1,32}$/)).max(32).optional(),
  /** Owner unchecked "use a pool bot": walk BotFather even if the pool has
   *  bots (they want a bespoke @handle for this agent). */
  skipPool: z.boolean().optional(),
  /** false = no Telegram bot: talked to only through Hatchabot. Default true. */
  telegram: z.boolean().optional(),
});

/**
 * The agent lifecycle's routes (HB-0808 step 11): the rebuild policy and how
 * many rebuild at once, the long operations and the owner's choice for a held
 * one, and Rebuild, Retry setup, Stop, Start, sleep and wake. The rules are
 * the agent lifecycle service's (src/orchestrator/lifecycle/agentLifecycle.ts,
 * `ctx.lifecycle`); who may ask, the first checks and the words of each answer
 * are here. Registered once, where GET /v1/rebuild-policy stood in routes.ts.
 * Last, PATCH /v1/agents/:id, an agent's own settings (HB-0825), whose rules
 * are the agent edits service's (src/orchestrator/lifecycle/agentEdits.ts,
 * `ctx.agentEdits`).
 */
export function registerLifecycleRoutes(app: FastifyInstance, ctx: RouteContext, api: Pick<PublicAccessApi, 'stepUpRefusal'> | undefined): void {
  const { store, trace, ownedAgent, visibleAgent, ownsLocalHost, movedAway, refuseAgentWork, heldOnDocker, publicAgent, capProblem, capRowMade, holdOnce, kickProvision, kickRebuild, oweRebuild, recordLedger } = ctx;
  const { startStopped, stopRunning, hibernate, wake, sleepView, allowEmptyHere } = ctx.lifecycle.power;
  const { records } = ctx.lifecycle;

  // ---- agents ---------------------------------------------------------------

  app.post('/v1/agents', async (req, reply) => {
    const parsed = CreateAgent.safeParse(req.body);
    if (!parsed.success) {
      // A new account with nothing shared to it hits this first, and
      // "aiProfileId: expected string, received undefined" is a dead end.
      // Name the actual situation instead.
      if (/aiProfileId/.test(zodMessage(parsed.error)) && store.listAIProfiles(ownerIdOf(req)).length === 0) {
        return reply.code(400).send({
          error: 'No AI source is available to your account yet. Ask whoever runs this server to share one with you (⚙ Settings → AI → Shared), or add your own API key there.',
        });
      }
      return reply.code(400).send({ error: zodMessage(parsed.error) });
    }
    const ownerId = ownerIdOf(req);
    // The checks, in their order, and the record (agentRecords.ts create).
    const made = records.create(ownerId, parsed.data, { capProblem: () => capProblem(req), holdName: (key) => holdOnce(req, key) });
    // Its row counts itself now, not beside the request's place (HB-1121).
    capRowMade(req);
    if (!made.ok) return reply.code(made.status).send({ error: made.error });
    return reply.code(202).send(publicAgent(made.agent, ownerId));
  });

  app.get<{ Querystring: { all?: string } }>('/v1/agents', async (req, reply) => {
    // ?all=1: the HOST OWNER's admin view — every user's agents, with their
    // ownerId, so orphans from other logins (an old test account's leftovers)
    // are findable and cleanable. Listing metadata only: memory, files, and
    // conversations stay behind the per-agent ownership checks as always.
    const all = req.query.all === '1';
    if (all && !ownsLocalHost(req)) return reply.code(403).send({ error: MACHINE_OWNER_ONLY });
    const tiles = await ctx.lifecycle.list.view(ownerIdOf(req), { all, machineOwner: () => ownsLocalHost(req) });
    return tiles ?? reply.code(403).send({ error: MACHINE_OWNER_ONLY });
  });

  app.get<{ Params: { id: string } }>('/v1/agents/:id', async (req, reply) => {
    const agent = visibleAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    const channel = store.getChannelForAgent(agent.id);
    const role = store.accessRole(agent.id, ownerIdOf(req));
    return publicAgent(agent, ownerIdOf(req), {
      role,
      deepLink: channel?.deepLink,
      // As the list says it: the CLI names the bot an agent is on.
      botUsername: channel?.accountId,
    });
  });

  /**
   * Archive: keep the agent, give the bot back. See orchestrator/lifecycle/archive.ts —
   * bot tokens are the capped resource, so this is how a fleet outgrows the
   * number of bots one Telegram account may own.
   */
  app.post<{ Params: { id: string }; Body: { checkpoint?: boolean } }>('/v1/agents/:id/archive', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    if (movedAway(agent, reply)) return reply;
    // A second tap while the first is still saving its conversation.
    if (records.isArchiving(agent.id)) return reply.code(409).send({ error: 'It is already being archived.' });
    if (refuseAgentWork(agent, reply)) return reply;
    if (!canTransition(agent.state, 'ARCHIVED')) {
      return reply.code(409).send({ error: `Cannot archive while ${agent.state.toLowerCase()}.` });
    }
    const checkpoint = req.body?.checkpoint === true && agent.state === 'RUNNING' && !!agent.runtimeRef;
    // The marker, the waits and the archive (agentRecords.ts archive). Its
    // answer is made before the marker goes.
    ownerReplyFor(req, agent.id);
    const archived = await records.archive(agent, { checkpoint, requestedBy: ownerIdOf(req) }, ({ checkpointWarning, botReturn }) =>
      // Done: the marker (cleared below) is not part of the answer. Where its
      // bot went, as it happened (HB-0476): null when it had none to give back.
      ({ ...publicAgent(store.getAgent(agent.id)!, ownerIdOf(req)), archiving: undefined, checkpointWarning, botReturn }));
    return archived.ok ? archived.value : reply.code(archived.status).send({ error: archived.error });
  });

  /**
   * Restore: lease a bot again and boot. This is a re-provision, not a start —
   * the agent has no messaging identity at all while archived, and the one it
   * gets back will be a DIFFERENT bot with a different link.
   */
  app.post<{ Params: { id: string } }>('/v1/agents/:id/restore', async (req, reply) => {
      { const capErr = capProblem(req); if (capErr) return reply.code(429).send({ error: capErr }); }
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    if (movedAway(agent, reply)) return reply;
    if (refuseAgentWork(agent, reply)) return reply;
    if (agent.state !== 'ARCHIVED') {
      return reply.code(409).send({ error: 'That agent is not archived.' });
    }
    if (heldOnDocker(agent, reply)) return reply;
    if (!holdOnce(req, `restore:${agent.id}`)) return reply.code(409).send({ error: 'It is already being brought back.' });
    // Its parked bots, PROVISIONING, then setup (agentRecords.ts restore).
    ownerReplyFor(req, agent.id);
    const restored = await records.restore(agent, () => publicAgent(store.getAgent(agent.id)!, ownerIdOf(req)));
    if (!restored.ok) return reply.code(restored.status).send({ error: restored.error });
    // Counted by its own row again, not beside the request's place (HB-1121).
    capRowMade(req);
    return reply.code(202).send(restored.value);
  });

  type DeleteRoute = { Params: { id: string }; Querystring: { recycleBot?: string; machineGone?: string } };
  app.delete<DeleteRoute>('/v1/agents/:id', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent || agent.state === 'DELETED') return deleteAgent(req, reply);
    if (records.isDeleting(agent.id)) return reply.code(409).send({ error: 'It is being deleted already: wait for that to finish.' });
    return records.whileDeleting(agent.id, () => deleteAgent(req, reply));
  });
  const deleteAgent = async (req: FastifyRequest<DeleteRoute>, reply: FastifyReply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    // Fully gone — say so. A DELETING agent, by contrast, is a delete that was
    // interrupted (destroy threw, or the process was killed mid-teardown); we
    // let a retry RE-ENTER and finish it, rather than 404-ing it into a
    // permanent tombstone with secrets un-scrubbed and the bot never released.
    if (agent.state === 'DELETED') {
      return reply.code(404).send({ error: 'Not found' });
    }
    // A migrate/adopt/import mid-flight: refuse rather than wait — those run
    // for minutes, and purging the volume under an in-progress export is loss.
    // An adopt held on a torn copy is not one: its files go with the volume.
    if (refuseAgentWork(agent, reply, { deleting: true })) return reply;
    // The waits, the teardown and the tombstone (agentRecords.ts remove).
    // ?machineGone=<its machine's name>: that machine is gone for good (HB-2097).
    ownerReplyFor(req, agent.id);
    const { recycleBot, machineGone } = req.query;
    const gone = await records.remove(agent, { recycleBot, machineGone }, (tombstone, leftBehind) =>
      ({ ...publicAgent(tombstone, ownerIdOf(req)), ...(leftBehind !== undefined ? { leftBehind } : {}) }));
    if (gone.ok) return gone.value;
    const { ok: _refused, status, ...why } = gone;
    return reply.code(status).send(why);
  };

  // Machine settings, read as they are set: by the machine owner (HB-0061).
  // A member's page has rebuildConcurrency in /v1/config.
  app.get('/v1/rebuild-policy', async (req, reply) => (!ownsLocalHost(req) ? reply.code(403).send({ error: MACHINE_OWNER_ONLY }) : {
    policy: rebuildPolicy(),
    policies: REBUILD_POLICIES,
    quietHours: process.env.HATCHABOT_REBUILD_QUIET_HOURS ?? '3-5',
    quietZone: agentTimeZone(), // whose clocks they are by (HB-2223)
    // The age at which a container is rebuilt on its own, in the quiet hours (0 = never), and the most it can be set to (HB-1611).
    maxAgeDays: rebuildMaxAgeDays(),
    maxAgeMost: REBUILD_MAX_AGE_MOST,
  }));
  /** How many rebuilds run at once on this machine (the rest wait their turn). Owner-set; lives in .env. */
  app.get('/v1/rebuild-concurrency', async (req, reply) => (!ownsLocalHost(req) ? reply.code(403).send({ error: MACHINE_OWNER_ONLY })
    : ctx.lifecycle.rebuilds.concurrencyView()));
  app.put<{ Body: { atOnce?: unknown } }>('/v1/rebuild-concurrency', async (req, reply) => {
    if (!ownsLocalHost(req)) return reply.code(403).send({ error: MACHINE_OWNER_ONLY });
    const n = Number(req.body?.atOnce);
    if (!Number.isInteger(n) || n < 1 || n > MAX_REBUILD_CONCURRENCY) return reply.code(400).send({ error: `atOnce must be a whole number from 1 to ${MAX_REBUILD_CONCURRENCY}` });
    const wrote = await ctx.lifecycle.rebuilds.setAtOnce(n);
    if (!wrote.ok) return reply.code(409).send({ error: wrote.error ?? 'Could not write .env' });
    return { atOnce: n };
  });

  app.put<{ Body: { policy?: string; maxAgeDays?: unknown } }>('/v1/rebuild-policy', async (req, reply) => {
    if (!ownsLocalHost(req)) return reply.code(403).send({ error: MACHINE_OWNER_ONLY });
    const policy = req.body?.policy;
    // The age limit alone, or with a policy; both are checked before either is written (HB-1611).
    const sentAge = req.body?.maxAgeDays !== undefined;
    const days = Number(req.body?.maxAgeDays);
    if (sentAge && (typeof req.body?.maxAgeDays !== 'number' || !Number.isInteger(days) || days < 0 || days > REBUILD_MAX_AGE_MOST)) {
      return reply.code(400).send({ error: `maxAgeDays must be a whole number from 0 (never) to ${REBUILD_MAX_AGE_MOST}` });
    }
    if ((policy !== undefined || !sentAge) && (!policy || !(REBUILD_POLICIES as string[]).includes(policy))) {
      return reply.code(400).send({ error: `policy must be one of: ${REBUILD_POLICIES.join(', ')}` });
    }
    if (sentAge) {
      const wrote = await ctx.lifecycle.rebuilds.setMaxAgeDays(days);
      if (!wrote.ok) return reply.code(409).send({ error: wrote.error ?? 'Could not write .env' });
    }
    if (policy) {
      const wrote = await ctx.lifecycle.rebuilds.setPolicy(policy as RebuildPolicy);
      if (!wrote.ok) return reply.code(409).send({ error: wrote.error ?? 'Could not write .env' });
    }
    return { policy: rebuildPolicy(), maxAgeDays: rebuildMaxAgeDays() };
  });

  /** An operation the caller may see: on an agent they own. Members see nothing. */
  const ownedOperation = (req: FastifyRequest, id: string) => {
    const op = store.getOperation(id);
    if (!op?.agentId || !ownedAgent(req, op.agentId)) return undefined;
    return op;
  };
  app.get<{ Querystring: { agentId?: string; limit?: string } }>('/v1/operations', async (req, reply) => {
    const limit = queryLimit(req.query.limit, 50, 200);
    if (req.query.agentId) {
      const agent = ownedAgent(req, req.query.agentId);
      if (!agent) return reply.code(404).send({ error: 'Not found' });
      return { operations: store.listOperations([agent.id], limit).map((o) => publicOperation(o)) };
    }
    const ids = store.listAgents(ownerIdOf(req)).filter((a) => a.ownerId === ownerIdOf(req)).map((a) => a.id);
    return { operations: store.listOperations(ids, limit).map((o) => publicOperation(o)) };
  });
  app.get<{ Params: { id: string } }>('/v1/operations/:id', async (req, reply) => {
    const op = ownedOperation(req, req.params.id);
    if (!op) return reply.code(404).send({ error: 'Not found' });
    return publicOperation(op);
  });
  app.post<{ Params: { id: string } }>('/v1/operations/:id/recover', async (req, reply) => {
    const op = ownedOperation(req, req.params.id);
    if (!op) return reply.code(404).send({ error: 'Not found' });
    ownerReplyFor(req, op.agentId!);
    const action = RecoverBody.safeParse(req.body);
    if (!action.success) return reply.code(400).send({ error: 'Say which choice: { "action": "…" } (one of the operation\'s recovery actions).' });
    trace(op.agentId!)('op.recover', { op: op.id, action: action.data.action });
    try {
      const after = await ctx.lifecycle.operations.recover(op.id, action.data.action);
      const agent = store.getAgent(op.agentId!);
      return { operation: publicOperation(after), agent: agent ? publicAgent(agent, ownerIdOf(req)) : undefined };
    } catch (err) {
      if (err instanceof RecoverError) return reply.code(err.status).send({ error: err.userMessage, operation: publicOperation(store.getOperation(op.id)) });
      throw err;
    }
  });

  // Rebuild: new container from the current image, volume (memory) kept.
  app.post<{ Params: { id: string } }>(
    '/v1/agents/:id/rebuild',
    async (req, reply) => {
      const agent = ownedAgent(req, req.params.id);
      if (!agent?.runtimeRef) return reply.code(404).send({ error: 'Not found' });
      if (movedAway(agent, reply)) return reply;
      if (refuseAgentWork(agent, reply)) return reply;
      if (agent.state !== 'RUNNING' && agent.state !== 'STOPPED') {
        return reply.code(409).send({ error: `Cannot rebuild while ${agent.state}` });
      }
      // `checkpoint` = summarise the live conversation into MEMORY.md first
      // (only meaningful for a RUNNING agent — a stopped one has no live turn to
      // run). Used when the rebuild will change the AI backend, which resets
      // the thread. The pre-rebuild snapshot + checkpoint both run as the first
      // steps of the background task, so this still returns 202 at once.
      const body = RebuildBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: zodMessage(body.error) });
      const checkpoint = body.data?.checkpoint === true
        && agent.state === 'RUNNING';
      // A change on a stopped agent belongs to the queued start, if any.
      if (body.data?.stoppedWaits && agent.state === 'STOPPED') {
        const timing = ctx.rebuildOrOwe(agent);
        if (timing !== 'rebuilding') return reply.code(202).send({ rebuilding: false, ...pendingRebuildReply(timing) });
      } else {
        if (heldOnDocker(agent, reply)) return reply;
        if (!kickRebuild(agent.id, { checkpoint })) {
          return reply.code(409).send({ error: 'Another operation is already running on this agent.' });
        }
      }
      // Its operation (queued just now) too, so a caller can follow it to
      // its end rather than take "accepted" for "rebuilt" (#127).
      const op = store.listOperations([agent.id], 1).find((o) => o.kind === 'rebuild');
      return reply.code(202).send({ rebuilding: true, ...(op ? { operation: publicOperation(op) } : {}) });
    },
  );

  // Retry after FAILED (or nudge a stuck PROVISIONING after a restart).
  app.post<{ Params: { id: string } }>('/v1/agents/:id/provision', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    if (movedAway(agent, reply)) return reply;
    if (refuseAgentWork(agent, reply)) return reply;
    // A Retry while this machine's Docker has none of its agents would make an empty volume under its name (HB-1733).
    if (heldOnDocker(agent, reply)) return reply;
    if (agent.state === 'FAILED' && agent.runtimeRef && agent.rebuildOnStart) {
      if (!kickRebuild(agent.id)) return reply.code(409).send({ error: 'Another operation is already running on this agent.' });
    } else kickProvision(agent.id);
    return reply.code(202).send(publicAgent(store.getAgent(agent.id)!, ownerIdOf(req)));
  });

  /**
   * "Rebuild here, empty" (HB-1733): an agent held while this machine's
   * Docker has none of its agents, whose data is gone on purpose (its
   * volume removed by hand), set up again here with a new, empty volume.
   * Its owner's yes is in the body. A stopped one is rebuilt, a failed one
   * set up again; an archived one is let go for its Restore.
   */
  app.post<{ Params: { id: string } }>('/v1/agents/:id/rebuild-empty', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    if (movedAway(agent, reply)) return reply;
    if (refuseAgentWork(agent, reply)) return reply;
    if (!RebuildEmptyBody.safeParse(req.body).success) {
      return reply.code(400).send({ error: 'Say yes in the body ({ "confirm": true }): its next setup or rebuild makes a new, empty volume here, and what was in its volume is not brought back.' });
    }
    if (!allowEmptyHere(agent.id)) return reply.code(409).send({ error: 'It is not held: Hatchabot\'s Docker has its volume, or it was never held. Use Retry or Rebuild.' });
    const renewFailed = agent.state === 'FAILED' && agent.runtimeRef && agent.gatewayHandover;
    if (renewFailed) oweRebuild(agent.id);
    const kicked = agent.state === 'RUNNING' || agent.state === 'STOPPED' || renewFailed ? kickRebuild(agent.id)
      : agent.state === 'FAILED' || agent.state === 'PROVISIONING' ? (kickProvision(agent.id), true) : false;
    const now = ownedAgent(req, agent.id);
    if (!now) return reply.code(404).send({ error: 'Not found' });
    return reply.code(202).send({ ...publicAgent(now, ownerIdOf(req)), rebuilding: kicked });
  });

  app.post<{ Params: { id: string } }>('/v1/agents/:id/stop', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent?.runtimeRef) return reply.code(404).send({ error: 'Not found' });
    if (refuseAgentWork(agent, reply)) return reply;
    // Guard the transition here so a mid-rebuild stop is a 409, not a 500.
    if (agent.state !== 'RUNNING') {
      return reply.code(409).send({ error: `Cannot stop while ${agent.state}` });
    }
    // Under the agent's lifecycle lock (power.ts stopRunning); its answer is
    // made while the lock is held, and the starts a restart left owed on it
    // are settled there too (HB-0980): stopped on purpose, they are not to undo it.
    try {
      ownerReplyFor(req, agent.id);
      const stopped = await stopRunning(agent.id, (now: Agent) => publicAgent(now, ownerIdOf(req)));
      if (!stopped.ok) return reply.code(409).send({ error: stopped.error });
      return stopped.value;
    } catch (err) {
      if (err instanceof AgentBusyError) return reply.code(409).send({ error: err.userMessage });
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>('/v1/agents/:id/start', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent?.runtimeRef) return reply.code(404).send({ error: 'Not found' });
    ownerReplyFor(req, agent.id);
    if (movedAway(agent, reply)) return reply;
    if (refuseAgentWork(agent, reply, { ownerRequired: true })) return reply;
    if (agent.state !== 'STOPPED') {
      return reply.code(409).send({ error: `Cannot start while ${agent.state}` });
    }
    if (heldOnDocker(agent, reply)) return reply;
    const r = await startStopped(agent, { ownerAsked: true });
    if (!r.ok || !r.agent) return reply.code(409).send({ error: r.error ?? 'It could not be started just now — try again shortly.' });
    return r.rebuilding ? reply.code(202).send({ ...publicAgent(r.agent, ownerIdOf(req)), rebuilding: true }) : publicAgent(r.agent, ownerIdOf(req));
  });

  // ---- Hibernation (src/orchestrator/lifecycle/hibernate.ts) ------------------------
  app.post<{ Params: { id: string } }>('/v1/agents/:id/hibernate', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent?.runtimeRef) return reply.code(404).send({ error: 'Not found' });
    if (movedAway(agent, reply)) return reply;
    if (refuseAgentWork(agent, reply)) return reply;
    if (agent.state !== 'RUNNING') return reply.code(409).send({ error: `Cannot put it to sleep while ${agent.state}` });
    if (agent.ops) return reply.code(409).send({ error: 'The management agent stays up: it carries your notifications.' });
    // By hand, the idle rule does not apply — the owner knows. The chat-app and
    // scheduled-task rules do: a sleeper misses what only a running one gets.
    const kinds = store.listChannelsForAgent(agent.id).map((c) => c.kind);
    if (kinds.some((k) => k !== 'telegram')) return reply.code(409).send({ error: 'An agent on Discord or Slack cannot sleep: nothing queues their messages while it is down.' });
    // Its scheduled tasks are read under the agent's lock, with the stop
    // (hibernateAgent): read here first, a task added meanwhile was put to
    // sleep with it (audit #055).
    try {
      ownerReplyFor(req, agent.id);
      return publicAgent(await hibernate(agent, 'by hand'), ownerIdOf(req));
    } catch (err) {
      if (err instanceof AgentBusyError) return reply.code(409).send({ error: err.userMessage });
      if (!(err instanceof NoLongerSleepy)) throw err;
      // Unreadable is not "none" (#122): the idle sweep refuses then too.
      if (err.message === 'its scheduled tasks could not be read') return reply.code(409).send({ error: "Couldn't read its scheduled tasks just now, and they would not run while it sleeps — try again in a moment." });
      if (err.message === 'has scheduled tasks') return reply.code(409).send({ error: 'It has scheduled tasks of its own: they would not run while it sleeps. Pause them first.' });
      return reply.code(409).send({ error: `It cannot sleep just now: ${err.message}.` });
    }
  });
  app.post<{ Params: { id: string } }>('/v1/agents/:id/wake', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent?.runtimeRef) return reply.code(404).send({ error: 'Not found' });
    if (movedAway(agent, reply)) return reply;
    if (refuseAgentWork(agent, reply)) return reply;
    if (!agent.hibernatedAt) return reply.code(409).send({ error: 'It is not asleep.' });
    // A "Rebuild here, empty" not made yet is refused too: wakeAgent wakes no held agent (HB-1733 review 2).
    if (heldOnDocker(agent, reply, 'wake')) return reply;
    ownerReplyFor(req, agent.id);
    return publicAgent(await wake(agent, 'by hand'), ownerIdOf(req));
  });
  /** What the idle rule would do with this agent now — for the app's "Asleep" explanations. */
  app.get<{ Params: { id: string } }>('/v1/agents/:id/hibernate', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent) return reply.code(404).send({ error: 'Not found' });
    return sleepView(agent);
  });

  // Owner-editable agent settings. `name` is display-only (the slug, workspace
  // and bot identity never change). `sharedMemory` no longer changes anything:
  // memory is always shared, and `false` is refused with the reason (HB-0094).
  // The checks in their order and the change are the agent edits service's
  // (src/orchestrator/lifecycle/agentEdits.ts, `ctx.agentEdits`; HB-0825):
  // who asks, the body and the answers are here. Registered last, where it
  // stood in routes.ts: after these routes, before the files routes.
  app.patch<{ Params: { id: string }; Body: { name?: string; sharedMemory?: boolean; aiProfileId?: string } }>(
    '/v1/agents/:id',
    async (req, reply) => {
      const agent = ownedAgent(req, req.params.id);
      if (!agent) return reply.code(404).send({ error: 'Not found' });
      ownerReplyFor(req, agent.id);
      const ledgerBefore = snapshotModels(store, [agent.id]);
      const parsed = AgentEditBody.safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: zodMessage(parsed.error) });
      const done = await ctx.agentEdits.edit(agent, parsed.data, {
        ownerId: ownerIdOf(req),
        ownsLocalHost: () => ownsLocalHost(req),
        holdName: (key) => holdOnce(req, key),
        stepUp: () => {
          const again = api ? api.stepUpRefusal(req) : isPublic(req) ? { code: 403, body: { error: 'Not at the public address.' } } : undefined;
          if (!again) return undefined;
          const { error, ...extra } = again.body;
          return { ok: false, status: again.code, error: String(error), extra };
        },
        ledger: (source) => recordLedger(req, source, ledgerBefore),
      });
      if (!done.ok) return reply.code(done.status).send({ error: done.error, ...done.extra });
      return done.answer;
    },
  );
}
