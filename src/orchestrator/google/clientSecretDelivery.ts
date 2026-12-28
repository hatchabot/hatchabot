import type { ConnectionStore } from '../../store/connectionStore.js';
import { servicePass, type AppShutdown } from '../../util/appShutdown.js';
import type { Store } from '../../store/store.js';
import type { Trace } from '../coordination/trace.js';
import { agentWorkRefusal } from '../coordination/agentWork.js';
import { materializeConnections, offAgainIfDetached, withConnectionLock, type ConnectionSyncDeps, type OAuthClient } from './googleConnections.js';
import { underWay } from '../../util/queues.js';

/**
 * A new client secret reaching the agents that hold the old one (HB-0808,
 * from src/api/routes.ts; HB-0427, HB-0463), and the new sign-in of an account
 * connected again (HB-1574). What is owed is the store's
 * (`connectionsOwedClientSecret`, `connectionOwedClientSecret`), so a restart
 * loses nothing; the back-off of an agent whose import keeps failing
 * (`secretRetries`) is a cache, and the pass under way (`secretPassRunning`)
 * a plain flag. The pass every ten minutes is this file's timer, ended by
 * `stop()`.
 */
export interface ClientSecretDelivery {
  /** A new secret saved for this client ID: marked owed by every connection made with it, and pushed. */
  pushClientSecret(clientId: string): { pushing: number; waiting: number };
  /** The running, free agents owed it get it, one at a time, off the request (`done` when they have). */
  deliverClientSecret(clientId: string, opts?: { backoff?: boolean; owed?: OwedSecret[] }): { sent: { pushing: number; waiting: number }; done: Promise<void> };
  /** Saving the client: everyone owed is asked at once, a back-off forgotten. */
  deliverClientSecretNow(clientId: string): { pushing: number; waiting: number };
  /** An account connected again: the agents it is attached to get its new sign-in, as they do a new secret. */
  deliverSignIn(clientId: string, connectionId: string): { pushing: number; waiting: number };
  /** One agent's owed accounts, in one connection turn and one exec. */
  deliverSecretTo(agentId: string, connectionIds: string[], clientId: string, passAt?: number): Promise<void>;
  /** The pass: undefined while the last one still runs, or with no client set. */
  clientSecretSweep(): Promise<{ pushing: number; waiting: number } | undefined>;
  /** End the pass's timer. */
  stop(): void;
}

export type OwedSecret = ReturnType<ConnectionStore['connectionsOwedClientSecret']>[number];

interface ClientSecretDeliveryDeps {
  shutdown?: AppShutdown;
  store: Pick<ConnectionStore, 'markClientSecretChanged' | 'connectionsOwedClientSecret' | 'connectionOwedClientSecret'
    | 'getConnection'>;
  getAgent: Store['getAgent'];
  trace: Trace;
  warn: (detail: Record<string, unknown>, msg: string) => void;
  sweepEveryMs: number;
}

export function createClientSecretDelivery(deps: ClientSecretDeliveryDeps, helpers: {
  getOAuthClient: () => Promise<OAuthClient | null>;
  connSyncDeps: (hostId: string) => ConnectionSyncDeps;
  syncGoogleDocs: (agentId: string) => Promise<void>;
}): ClientSecretDelivery {
  const { store, getAgent, trace } = deps;
  const { getOAuthClient, connSyncDeps, syncGoogleDocs } = helpers;
  /**
   * A client secret reaches an agent only when an account is imported, so a new
   * one for the same client ID left every agent on the old one, shown with a
   * check mark, until the old was deleted at Google and its tools stopped
   * refreshing (HB-0427). Running agents get it now, one at a time, off the
   * request; the rest are marked (secretPending) until their next start, or
   * until the pass for what is still owed reaches them running (HB-0463).
   */
  const pushClientSecret = (clientId: string): { pushing: number; waiting: number } => {
    store.markClientSecretChanged('google', clientId, new Date().toISOString());
    const sent = deliverClientSecretNow(clientId);
    if (sent.pushing + sent.waiting) trace()('google.client_secret_changed', sent);
    return sent;
  };
  /**
   * Who is still owed the client's last saved secret, from one store query
   * (the Connections page's secretPending reads the same): an account attached
   * and never imported, or imported before it. And who holds an account's
   * sign-in from before it was connected again: Google may have ended that
   * one (HB-1574). One made with another client is not owed: only connecting
   * it again mends it (needsReconnect).
   */
  const owedClientSecret = (clientId: string): OwedSecret[] =>
    store.connectionsOwedClientSecret('google', clientId, { orSignIn: true })
      .filter((o) => o.state !== 'DELETED' && o.state !== 'ARCHIVED' && !o.migratedTo);
  /** Failed imports of a new secret in a row, per agent and account, and when the pass tries again: 10 minutes, doubling up to a day. */
  const secretRetries = new Map<string, { fails: number; at: number }>();
  const SECRET_RETRY_MS = 10 * 60_000;
  const SECRET_RETRY_MAX_MS = 24 * 3600_000;
  /**
   * An agent's owed accounts, in one connection turn and one exec, judged
   * again once it is its turn: the agent running and free, each account still
   * owed (an import that ran meanwhile, a rebuild's included, has it). Only
   * those accounts are imported, not every one it holds. Each keeps its own
   * result (materializeConnections): its back-off, its stamp, its Setup log
   * line. A back-off counts from the pass that tried it (`passAt`), so the
   * first retry is the next pass ten minutes on, not the one after.
   */
  const deliverSecretTo = async (agentId: string, connectionIds: string[], clientId: string, passAt = Date.now()): Promise<void> => {
    const first = await withConnectionLock(agentId, async (): Promise<boolean> => {
      const a = getAgent(agentId);
      if (!a || a.state !== 'RUNNING' || !a.runtimeRef || agentWorkRefusal(a.id) || a.migratedTo) return false;
      // Each address before the import, as an attach takes it: a connection
      // deleted meanwhile has none to read after, and its account stayed.
      const owed = connectionIds.flatMap((connectionId) => {
        const o = store.connectionOwedClientSecret('google', clientId, agentId, connectionId);
        return o ? [{ connectionId, never: !o.materializedAt, email: store.getConnection(connectionId)?.email }] : [];
      });
      if (!owed.length) return false;
      const deps = connSyncDeps(a.hostId);
      const results = await materializeConnections(deps, { id: a.id, slug: a.slug, runtimeRef: a.runtimeRef }, owed.map((o) => o.connectionId))
        .catch((err: unknown) => owed.map(({ connectionId }) => ({ connectionId, ok: false, error: String(err).slice(0, 200) })));
      let anyFirst = false;
      for (const o of owed) {
        const r = results.find((x) => x.connectionId === o.connectionId) ?? { ok: false, error: 'import failed' };
        // Detached or deleted during the import: off again, as an attach does.
        await offAgainIfDetached(deps, { id: a.id, runtimeRef: a.runtimeRef }, o.connectionId, o.email).catch(() => false);
        const key = `${agentId}\n${o.connectionId}`;
        if (r.ok) {
          secretRetries.delete(key);
          if (o.never) anyFirst = true;
          continue;
        }
        const fails = (secretRetries.get(key)?.fails ?? 0) + 1;
        secretRetries.set(key, { fails, at: passAt + Math.min(SECRET_RETRY_MS * 2 ** (fails - 1), SECRET_RETRY_MAX_MS) });
        trace(a.id)('connection.sync_failed', { error: String(r.error ?? 'import failed').slice(0, 200) });
      }
      return anyFirst;
    });
    // A first import: AGENTS.md names the accounts now, as after an attach (HB-0394). Once for them all.
    if (first) await syncGoogleDocs(agentId).catch(() => {});
  };
  /**
   * The running, free agents still owed it get it, one at a time, off the
   * request; a stopped one at its next start, wake or rebuild. One that was
   * busy, or whose import failed, was never asked again (HB-0463): the
   * 10-minute pass asks it (clientSecretSweep), backing off one that keeps
   * failing, and saving the client again, changed or not, asks at once.
   */
  const deliverClientSecret = (
    clientId: string,
    opts: { backoff?: boolean; owed?: OwedSecret[] } = {},
  ): { sent: { pushing: number; waiting: number }; done: Promise<void> } => {
    // The pass hands in the list it pruned its back-offs by: one query a pass.
    const owed = opts.owed ?? owedClientSecret(clientId);
    const now = Date.now();
    const due = owed.filter(({ agentId, connectionId, state, runtimeRef }) => state === 'RUNNING' && !!runtimeRef && !agentWorkRefusal(agentId)
      && (!opts.backoff || (secretRetries.get(`${agentId}\n${connectionId}`)?.at ?? 0) <= now));
    // Grouped by agent: one connection turn, and one AGENTS.md, for its accounts.
    const byAgent = new Map<string, string[]>();
    for (const { agentId, connectionId } of due) byAgent.set(agentId, [...(byAgent.get(agentId) ?? []), connectionId]);
    const done = (async () => {
      for (const [agentId, connectionIds] of byAgent) await deliverSecretTo(agentId, connectionIds, clientId, now).catch(() => {});
    })().catch(() => {});
    const pushing = new Set(due.map((d) => d.agentId));
    const waiting = new Set(owed.map((o) => o.agentId).filter((id) => !pushing.has(id)));
    return { sent: { pushing: pushing.size, waiting: waiting.size }, done };
  };
  /** Saving the client: everyone owed is asked at once, a back-off forgotten (the owner may have mended the cause). */
  const deliverClientSecretNow = (clientId: string): { pushing: number; waiting: number } => {
    secretRetries.clear();
    return deliverClientSecret(clientId).sent;
  };
  /**
   * A reconnect used to reach an agent only when it was next started or attached to: one that ran kept the old
   * sign-in, dead or about to be (HB-1574). Its agents alone are asked, at once: what any of them failed at before, the
   * owner has just mended.
   */
  const deliverSignIn = (clientId: string, connectionId: string): { pushing: number; waiting: number } =>
    deliverClientSecret(clientId, { owed: owedClientSecret(clientId).filter((o) => o.connectionId === connectionId) }).sent;
  /**
   * The pass: the running agents still owed the configured client's secret,
   * from the records, so a restart loses nothing. Not while the last pass
   * still runs (undefined then); it ends when its imports have.
   */
  const secretPassRunning = underWay();
  const clientSecretSweep = async (): Promise<{ pushing: number; waiting: number } | undefined> => {
    const pass = secretPassRunning.tryEnter();
    if (!pass) return undefined;
    try {
      const c = await getOAuthClient();
      if (!c) return undefined;
      const owed = owedClientSecret(c.clientId);
      const owedNow = new Set(owed.map(({ agentId, connectionId }) => `${agentId}\n${connectionId}`));
      for (const key of secretRetries.keys()) if (!owedNow.has(key)) secretRetries.delete(key);
      const { sent, done } = deliverClientSecret(c.clientId, { backoff: true, owed });
      await done;
      return sent;
    } finally { pass(); }
  };

  // What is still owed every 10 minutes: a new Google client secret or
  // sign-in to a running agent that did not take it (HB-0463). Off in tests (routes.ts
  // passes 0 there, as before).
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  if (deps.sweepEveryMs > 0) {
    sweepTimer = setInterval(servicePass(deps.shutdown, () =>
      clientSecretSweep().catch((err: unknown) => deps.warn({ err: String(err) }, 'client secret sweep failed'))), deps.sweepEveryMs);
    sweepTimer.unref();
  }

  return {
    pushClientSecret, deliverClientSecret, deliverClientSecretNow, deliverSignIn, deliverSecretTo, clientSecretSweep,
    stop: () => { if (sweepTimer) clearInterval(sweepTimer); sweepTimer = undefined; },
  };
}
