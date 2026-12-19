import { boundedOperationOutcome } from '../domain/consoleIdentityShape.js';
import type { AgentView } from '../orchestrator/lifecycle/agentView.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ownerIdOf } from './principal.js';
import { publicOperation } from '../orchestrator/coordination/operations.js';
import type { Store } from '../store/store.js';

/**
 * Long changes in the background (operations.ts, phase 3): a move, a move to
 * another Hatchabot, an import of a full copy, a restore from a backup or a
 * snapshot answer 202 { operation } as soon as they are validated and their
 * operation has begun; the work goes on behind the answer, and the page and
 * the CLI follow GET /v1/operations/:id. `?wait=1` keeps the old answer (sent
 * when it is over) for older CLIs and scripts: nothing new uses it.
 *
 * Built once by `registerRoutes` (they were its functions until HB-1619); the
 * routes reach them through the RouteContext, by the same names.
 */
export interface OperationReplies {
  /** `?wait=1` (or true, yes): answer when it is over, as older CLIs and scripts expect, not 202. */
  waitAsked(req: FastifyRequest): boolean;
  /** The 202: the operation as the page shows it, and its agent when there is one. */
  accepted(reply: FastifyReply, opId: string, extra?: Record<string, unknown>): FastifyReply;
  /** What a background operation threw (runInBackground's onError): its outcome is on its row; the journal gets the rest. */
  backgroundError(err: unknown, opId: string): void;
}

export interface OperationRepliesDeps {
  store: Pick<Store, 'getOperation' | 'getAgent'>;
  /** The only shape an Agent leaves this process in. */
  publicAgent: AgentView['publicAgent'];
  /** The server's log. */
  warn: (detail: Record<string, unknown>, event: string) => void;
}

export function createOperationReplies(deps: OperationRepliesDeps): OperationReplies {
  const { store, publicAgent, warn } = deps;
  return {
    waitAsked: (req) => ['1', 'true', 'yes'].includes(String((req.query as { wait?: unknown } | undefined)?.wait ?? '')),
    accepted: (reply, opId, extra) => {
      const op = store.getOperation(opId);
      const agent = op?.agentId ? store.getAgent(op.agentId) : undefined;
      const viewer = ownerIdOf(reply.request);
      const operation = publicOperation(op);
      return reply.code(202).send({
        operation: operation && agent?.ownerId !== viewer ? { id: operation.id, status: operation.status } : operation,
        ...(agent ? { agent: publicAgent(agent, viewer) } : {}),
        ...extra,
      });
    },
    backgroundError: (err, opId) => {
      warn({ op: opId, err: boundedOperationOutcome(String(err instanceof Error ? err.message : err), 300) }, 'operation.background_ended');
    },
  };
}
