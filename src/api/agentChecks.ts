import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Agent } from '../domain/types.js';
import { isBusy } from '../orchestrator/coordination/busy.js';
import { holdDeleteEnds, operationRefusal } from '../orchestrator/coordination/operations.js';
import { dockerHoldRefusal, wakeRefusal } from '../orchestrator/coordination/dockerHold.js';
import type { Store } from '../store/store.js';
import { ownerIdOf } from './principal.js';

/**
 * The checks a by-id route makes before it acts on an agent (HB-1619): who
 * may see or change it, whether it is gone, moved away, under a long
 * operation, busy, or not running. Each that answers a refusal itself sends
 * it on the reply and returns true (or undefined for the agent). They were
 * functions of `registerRoutes` (src/api/routes.ts); the routes reach them
 * through the RouteContext, by the same names.
 */
export interface AgentChecks {
  /**
   * Resolve an agent by id AND check it belongs to the caller. Every by-id
   * route goes through this — without it, ownerId scoping exists only on the
   * list endpoints and provides no isolation the moment a second owner exists
   * (docs/identity.md phase 1).
   */
  ownedAgent(req: FastifyRequest, id: string): Agent | undefined;
  /**
   * Phase 4 (docs/identity.md): an agent a member may *see* — theirs by
   * ownership or by active membership. Read-only surfaces use this; anything
   * that changes the agent's life (lifecycle, files, members, export, delete)
   * stays on ownedAgent so a `user` member can't touch it.
   */
  visibleAgent(req: FastifyRequest, id: string): Agent | undefined;
  /**
   * Deleted or being deleted: nothing more is stored for it. A credential
   * saved then sat on the tombstone, past the delete's scrub (HB-0322). Asked
   * again after any wait, since the delete may land during it.
   */
  agentGone(id: string): boolean;
  /**
   * May this caller name arbitrary HOST paths (inspect / adopt / sharedPaths /
   * fromWorkspace)? Only an owner of this machine (Store.isMachineOwner: the
   * person who set it up). Those routes mount or read host
   * directories at uid 1000; the `sharePathProblem` blocklist protects a few
   * well-known secrets but is owner-blind, so on a shared box a second
   * account could otherwise mount another user's home and read it through
   * their own agent. Refuse rather than widen the blocklist.
   */
  ownsLocalHost(req: FastifyRequest): boolean;
  /**
   * A moved agent's bot now belongs to another server. Starting, rebuilding
   * or retrying this copy would put two runtimes on one token and they would
   * fight over every message — so refuse until the owner explicitly says the
   * move was undone.
   */
  movedAway(agent: Agent, reply: FastifyReply): boolean;
  /**
   * A long operation on disk (operations.ts) — running, interrupted by a
   * restart, or held for the owner's choice — refuses with its own line.
   * Also what a change only a new container picks up asks first: such an
   * operation stops the agent for its own reasons and decides what runs next.
   * Undone, it starts the old container, and that may still hold a bot given
   * back meanwhile; a change saved under it would be promised for a next start
   * it never gets (rebuildOrOwe).
   */
  operationRefuses(agent: Agent, reply: FastifyReply): boolean;
  /**
   * A lifecycle request against an agent mid-migrate/adopt/import. Those
   * operations hold the busy flag precisely because, from the outside, the
   * agent looks like an ordinary stopped one — and acting on that look is how
   * a mid-migration Start ends with two runtimes polling one bot token.
   * operationRefuses first; `deleting`: a Delete goes through a hold it ends.
   */
  busyNow(agent: Agent, reply: FastifyReply, opts?: { deleting?: boolean }): boolean;
  /**
   * Held while this machine's Docker has none of its agents (HB-1733,
   * coordination/dockerHold.ts): a Retry, Start, Rebuild, Restore or wake
   * would make an empty volume under its name there. Answered with the
   * hold's words, which name the move and "Rebuild here, empty".
   */
  heldOnDocker(agent: Agent, reply: FastifyReply): boolean;
  /**
   * The agent, when the caller owns it and it is running; else answered here
   * (404, or 409 "Start the agent to <action>." / "It is asleep — wake it to
   * <action>.") and undefined. The scheduled tasks' routes and the memory
   * turns' need its gateway up.
   */
  runningAgent(req: FastifyRequest, id: string, reply: FastifyReply, action?: string): Agent | undefined;
}

export interface AgentChecksDeps {
  store: Store;
  /** Being archived right now (the agent lifecycle service's marker): busyNow's last check. */
  isArchiving: (agentId: string) => boolean;
}

export function createAgentChecks(deps: AgentChecksDeps): AgentChecks {
  const { store, isArchiving } = deps;
  const ownedAgent = (req: FastifyRequest, id: string): Agent | undefined => {
    const agent = store.getAgent(id);
    if (!agent || agent.ownerId !== ownerIdOf(req)) return undefined;
    return agent;
  };
  const agentGone = (id: string): boolean => {
    const state = store.getAgent(id)?.state;
    return !state || state === 'DELETED' || state === 'DELETING';
  };
  const visibleAgent = (req: FastifyRequest, id: string): Agent | undefined => {
    const agent = store.getAgent(id);
    if (!agent) return undefined;
    return store.accessRole(agent.id, ownerIdOf(req)) ? agent : undefined;
  };
  const movedAway = (agent: Agent, reply: FastifyReply): boolean => {
    if (!agent.migratedTo) return false;
    reply.code(409).send({
      error:
        `"${agent.name}" was moved to ${agent.migratedTo}. Starting this copy would make two ` +
        `agents poll the same Telegram bot and messages would go to whichever answers first. ` +
        `If the move was undone, clear it first (Edit → "Runs here again").`,
    });
    return true;
  };
  const operationRefuses = (agent: Agent, reply: FastifyReply): boolean => {
    const onDisk = operationRefusal(store, agent.id);
    if (!onDisk) return false;
    // The machine owner can restore another account's agent. Its held outcome is private to the agent owner.
    const operation = store.activeOperationFor(agent.id);
    reply.code(409).send(agent.ownerId === ownerIdOf(reply.request)
      ? { error: onDisk, operation: operation?.id }
      : { error: operation?.status === 'held'
        ? 'An operation is held. The agent’s owner must choose how to recover it in Alerts.'
        : 'Another operation is already running on this agent.' });
    return true;
  };
  const busyNow = (agent: Agent, reply: FastifyReply, opts: { deleting?: boolean } = {}): boolean => {
    // A Delete goes through an adopt held on a torn copy: it removes the files
    // the hold waits to put right, and records.remove ends the hold (HB-0980).
    if (!(opts.deleting && holdDeleteEnds(store, agent.id)) && operationRefuses(agent, reply)) return true;
    // An archive's checkpoint turn runs before the busy flag is taken: a
    // Rebuild or a move started under it would be cut off by the stop.
    if (!isBusy(agent.id) && !isArchiving(agent.id)) return false;
    reply.code(409).send({ error: 'Another operation is already running on this agent.' });
    return true;
  };
  const heldOnDocker = (agent: Agent, reply: FastifyReply, asked?: 'wake'): boolean => {
    const held = asked === 'wake' ? wakeRefusal(store, agent.id) : dockerHoldRefusal(store, agent.id);
    if (!held) return false;
    reply.code(409).send({ error: held, held: 'docker' });
    return true;
  };
  const ownsLocalHost = (req: FastifyRequest): boolean => store.isMachineOwner(ownerIdOf(req));
  // The scheduled tasks' routes (scheduleRoutes.ts) and the memory turns'
  // (memoryRoutes.ts): the gateway must be up, so each needs RUNNING.
  const runningAgent = (req: FastifyRequest, id: string, reply: FastifyReply, action = 'manage its scheduled tasks'): Agent | undefined => {
    const agent = ownedAgent(req, id);
    if (!agent) {
      reply.code(404).send({ error: 'Not found' });
      return undefined;
    }
    if (agent.state !== 'RUNNING' || !agent.runtimeRef) {
      reply.code(409).send({ error: agent.hibernatedAt ? `It is asleep — wake it to ${action}.` : `Start the agent to ${action}.` });
      return undefined;
    }
    return agent;
  };
  return { ownedAgent, visibleAgent, agentGone, ownsLocalHost, movedAway, operationRefuses, busyNow, heldOnDocker, runningAgent };
}
