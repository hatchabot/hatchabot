import type { Trace } from '../../orchestrator/coordination/trace.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PendingConfirm } from '../../mgmt/pendingStore.js';
import type { ChangeMeta } from '../../orchestrator/usage/modelLedger.js';
import type { ModelChanges } from '../../orchestrator/usage/modelChanges.js';
import type { Store } from '../../store/store.js';
import { ownerIdOf } from '../principal.js';

/**
 * The model-change ledger (modelLedger.ts) as a request writes it: who made a
 * change and how, read from the request, and the change recorded through the
 * model changes service (`recordSince`, `ledgered`). They were functions of
 * `registerRoutes` until HB-1619; the routes reach them through the
 * RouteContext, by the same names.
 *
 * A card confirmed in "Alerts" executes with the header naming it (set by
 * the confirmer, mgmtChat.ts); the card itself, read here and owner-scoped,
 * says whether the owner's chat, their management agent or Hatchabot's
 * quality guard prepared it, and why. Otherwise the owner did it: in the
 * app (a session cookie) or through the API (a bearer token: the CLI, a
 * script), with an optional `why` in the body: of any type, kept only when
 * it is text (HB-0814), and a body that is not an object is without one.
 */
export interface RequestLedger {
  /** Who made this request's change and how. */
  ledgerMeta(req: FastifyRequest, source: string): ChangeMeta;
  /** Record each agent whose model moved since `before` (snapshotModels). Never fails the change it follows. */
  recordLedger(req: FastifyRequest, source: string, before: Map<string, string | undefined>): void;
  /** Snapshot these agents' models, run the change, and record each agent whose model moved. */
  ledgered<T>(req: FastifyRequest, source: string, agentIds: Iterable<string>, change: () => T | Promise<T>): Promise<T>;
}

export interface RequestLedgerDeps {
  /** The cards a confirmed change names (`getMgmtProposal`). */
  store: Pick<Store, 'getMgmtProposal'>;
  /** What a change writes in the ledger (the model changes service's). */
  ledger: Pick<ModelChanges, 'recordSince' | 'ledgered'>;
}

const LedgerWhy = z.object({ why: z.unknown().optional() });

export function createRequestLedger(deps: RequestLedgerDeps): RequestLedger {
  const { store, ledger } = deps;
  const ledgerMeta = (req: FastifyRequest, source: string): ChangeMeta => {
    const pid = req.headers['x-hatchabot-proposal'];
    if (typeof pid === 'string' && pid) {
      const rec = store.getMgmtProposal<PendingConfirm>(pid);
      if (rec && rec.ownerId === ownerIdOf(req)) {
        return {
          by: rec.source === 'agent' ? 'agent' : rec.source === 'guard' ? 'hatchabot' : 'owner',
          via: rec.source === 'guard' ? 'guard' : 'proposal', source, proposalId: pid,
          why: rec.note ?? (rec.source === 'guard' ? `Quality guard: switch back (${rec.summary.split('\n').find((l) => l.startsWith('Worse:'))?.slice(7).replace(/\.$/, '') ?? 'worse after the switch'})` : undefined),
        };
      }
    }
    const auth = req.headers.authorization;
    const why = LedgerWhy.safeParse(req.body).data?.why;
    // A click on a Recommended item (recommendations.ts): the owner's own
    // change, through the same route, marked so the ledger says where from.
    const rec = req.headers['x-hatchabot-recommendation'];
    if (typeof rec === 'string' && rec) return { by: 'owner', via: 'recommendation', source, why: typeof why === 'string' && why.trim() ? why : `From Recommended (${rec.slice(0, 120)})` };
    return { by: 'owner', via: typeof auth === 'string' && /^bearer\s/i.test(auth) ? 'api' : 'app', source, ...(typeof why === 'string' && why.trim() ? { why } : {}) };
  };
  return {
    ledgerMeta,
    recordLedger: (req, source, before) => { ledger.recordSince(before, () => ledgerMeta(req, source)); },
    ledgered: (req, source, agentIds, change) => ledger.ledgered(agentIds, change, () => ledgerMeta(req, source)),
  };
}

export function registerRecommendationTrace(app: FastifyInstance, store: RequestLedgerDeps['store'], trace: Trace): void {
  // A Recommended item's button (recommendations.ts) calls the same route its
  // card would; each one that went through is a line on the agent's timeline.
  // As the answer is sent, not once it has reached the page (onResponse): a
  // page that hung up first, the change made all the same, left no line
  // (HB-1405 review, as HB-0630 and HB-1405 found for the holds and the
  // open consoles).
  app.addHook('onSend', async (req, reply, payload) => {
    const rec = req.headers['x-hatchabot-recommendation'];
    if (typeof rec !== 'string' || !rec || reply.statusCode >= 400 || req.method === 'GET') return payload;
    try {
      const route = req.routeOptions?.url ?? '';
      const params = (req.params ?? {}) as { id?: string };
      const agentId = route.startsWith('/v1/agents/:id') ? params.id
        : route === '/v1/proposals/:id/:verb' ? store.getMgmtProposal<PendingConfirm>(String(params.id ?? ''))?.resolved?.agentId
        : undefined;
      trace(agentId || 'admin')('recommendation.acted', { item: rec.slice(0, 200), route: `${req.method} ${route}`, ...(agentId ? { agentId } : {}) });
    } catch (err) { app.log.warn({ err }, 'recommendation.trace_failed'); } // the answer stands: its line is only a line
    return payload;
  });
}
