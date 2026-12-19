import { createHash } from 'node:crypto';
import type { Agent } from '../../domain/types.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import type { Store } from '../../store/store.js';
import { GATEWAY_CREDENTIAL_PROBE } from '../../openclaw/gatewayCredentialProbe.js';

type GatewayStore = Pick<Store, 'rawDb'>;

// The volume survives the container, including on a stopped or partially rebuilt agent.
// Only the mode and fingerprint leave it. Older volumes kept the config at the root.

async function readCredential(provider: RuntimeProvider, ref: string, allowAbsentVolume = false) {
  const result = await provider.execShellOnVolume(ref, GATEWAY_CREDENTIAL_PROBE, { readOnly: true, gatewayConfig: true });
  if (allowAbsentVolume && result.volumeMissing) return { mode: 'missing', hash: '', maskable: false };
  if (result.code === 0 && !result.incomplete && !result.timedOut && !result.signalled && !result.unreachable) {
    try {
      const { mode, hash, maskable } = JSON.parse(result.stdout);
      if (['token', 'password', 'trusted-proxy', 'none', 'missing'].includes(mode) && typeof hash === 'string' && /^(?:[a-f0-9]{64})?$/.test(hash)) return { mode, hash, maskable: maskable === true };
    } catch { /* The machine did not return a credential observation. */ }
  }
  throw new Error('The saved gateway settings could not be checked. Try again when the machine answers.');
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export async function savedGatewayMatches(provider: RuntimeProvider, ref: string, value: string, expectedMode?: 'token' | 'password') {
  const { mode, hash } = await readCredential(provider, ref);
  if (expectedMode) return mode === (expectedMode === 'password' ? 'trusted-proxy' : 'token') && hash === digest(value);
  return ['token', 'password', 'trusted-proxy'].includes(mode) && hash === digest(value);
}

export async function seedOutputCanBeMasked(provider: RuntimeProvider, ref: string, stored: string): Promise<boolean> {
  const saved = await readCredential(provider, ref).catch(() => undefined);
  return !!saved?.maskable && saved.hash === digest(stored);
}

export const needsGatewayCheck = (a: Agent) => a.gatewayHandover === 'check' || a.gatewayHandover === 'historical-check';
export const owesGatewayRenewal = (a: Agent) => a.gatewayHandover === 'owed' || a.gatewayHandover === 'possibly-owed' || a.gatewayHandover === 'verifying';

/** Resolve an inherited credential once its volume can be read. A late roster read cannot undo a Rebuild. */
export async function classifyAdoptedGateway(store: GatewayStore, provider: RuntimeProvider, a: Agent,
  source: 'original' | 'before-restore' | 'unavailable' = 'original'): Promise<void> {
  if (!needsGatewayCheck(a) || !a.runtimeRef || !a.gatewayToken) return;
  const saved = source === 'unavailable' ? undefined : await readCredential(provider, a.runtimeRef).catch((err: unknown) => {
    if (source !== 'before-restore') throw err;
    return undefined;
  });
  // Only a matching non-bearer configuration rules out an inherited token console.
  const nonBearer = saved && ['trusted-proxy', 'password'].includes(saved.mode) && saved.hash === digest(a.gatewayToken);
  const owed = a.gatewayHandover === 'historical-check' ? 'possibly-owed' : 'owed';
  store.rawDb().prepare(`UPDATE agents SET gateway_handover = ? WHERE id = ? AND owner_id = ? AND host_id = ?
    AND runtime_ref = ? AND gateway_token = ? AND gateway_handover = ?`)
    .run(nonBearer ? null : owed, a.id, a.ownerId, a.hostId, a.runtimeRef, a.gatewayToken, a.gatewayHandover);
}

// Bind the mark to the candidate too: an older compatible binary can replace the
// pending token without updating this column. Keep endpoint details out of reports.
export async function gatewaySeedDaemon(provider: RuntimeProvider, a: Agent, token: string): Promise<string> {
  const daemon = await provider.daemonId().catch(() => undefined);
  if (!daemon) throw new Error('The Docker daemon could not be identified. Try again when the machine answers.');
  return digest(JSON.stringify([a.hostId, await provider.dockerEndpoint(), daemon, token]));
}

export async function stopGatewayWriters(provider: RuntimeProvider, ref: string, checkDaemon: () => Promise<void>): Promise<void> {
  await checkDaemon();
  const busy = await provider.oneShots?.stopVolumeWriters(ref, checkDaemon);
  if (busy) throw new Error('The gateway config is still being written. Try again when the machine answers.');
}

/** Save the candidate before dispatch. A fresh Rebuild may supersede the unmatched candidate it saw. */
export function stageGatewayReplacement(store: GatewayStore, a: Agent, token: string, superseded: string | null): void {
  const changed = store.rawDb().prepare(`UPDATE agents SET pending_gateway_token = ?, pending_gateway_daemon = NULL
    WHERE id = ? AND owner_id = ? AND host_id = ? AND runtime_ref = ? AND gateway_token = ?
    AND gateway_handover IN ('owed', 'possibly-owed', 'verifying') AND pending_gateway_token IS ? AND state = 'REBUILDING'`)
    .run(token, a.id, a.ownerId, a.hostId, a.runtimeRef, a.gatewayToken, superseded).changes;
  if (!changed) throw new Error('The gateway credential changed while the agent was rebuilding.');
}

export function pendingGatewayReplacement(store: GatewayStore, id: string): string | null {
  return store.rawDb().prepare('SELECT pending_gateway_token FROM agents WHERE id = ?').pluck().get(id) as string | null;
}

/** The provision call returned on the same destination. An interrupted dispatch keeps its candidate unbound. */
export function recordGatewaySeedDaemon(store: GatewayStore, a: Agent, token: string, daemon: string): void {
  const changed = store.rawDb().prepare(`UPDATE agents SET pending_gateway_daemon = ?
    WHERE id = ? AND host_id = ? AND owner_id = ? AND runtime_ref = ? AND pending_gateway_token = ?
      AND pending_gateway_daemon IS NULL AND state = 'REBUILDING'`)
    .run(daemon, a.id, a.hostId, a.ownerId, a.runtimeRef, token).changes;
  if (!changed) throw new Error('The gateway credential changed during dispatch.');
}

export async function checkGatewaySeedDaemon(provider: RuntimeProvider, a: Agent, token: string, daemon: string): Promise<void> {
  if (daemon !== await gatewaySeedDaemon(provider, a, token)) throw new Error('The Docker daemon changed during the gateway check.');
}

/** Return the reason a fresh Rebuild is needed when the interrupted seed cannot be settled. */
export async function settleGatewayReplacement(store: GatewayStore, provider: RuntimeProvider, a: Agent, interrupted: boolean): Promise<string | undefined> {
  const db = store.rawDb();
  const row = db.prepare('SELECT pending_gateway_token, pending_gateway_daemon FROM agents WHERE id = ?').get(a.id) as
    { pending_gateway_token: string | null; pending_gateway_daemon: string | null } | undefined;
  const pending = row?.pending_gateway_token;
  if (!a.runtimeRef || !a.gatewayToken) return;
  const daemon = row?.pending_gateway_daemon;
  const unconfirmed = 'The original Docker daemon for this gateway key renewal could not be confirmed. Check the agent’s machine, then choose Retry to rebuild with a fresh key.';
  if (!pending) {
    if (a.gatewayHandover === 'verifying' && (!daemon || daemon !== await gatewaySeedDaemon(provider, a, a.gatewayToken))) return unconfirmed;
    return;
  }
  if (!daemon || daemon !== await gatewaySeedDaemon(provider, a, pending)) {
    if (interrupted) return unconfirmed;
    throw new Error('The Docker daemon changed while the gateway key was being renewed.');
  }
  const checkDaemon = () => checkGatewaySeedDaemon(provider, a, pending, daemon);
  if (interrupted) {
    await stopGatewayWriters(provider, a.runtimeRef, checkDaemon);
    const status = await provider.status(a.runtimeRef);
    await checkDaemon();
    // The container identifies which config on the volume the gateway used.
    if (status.phase === 'absent') return 'The gateway container is missing. Check the agent’s volume, then choose Retry to rebuild with a fresh key.';
  }
  const { hash } = await readCredential(provider, a.runtimeRef, interrupted);
  await checkDaemon();
  const installed = hash === digest(pending);
  // After fencing, a different saved key (or an absent config) proves the candidate
  // will not land. Keep the current store key and the debt so Retry can seed again.
  if (!installed && !interrupted) {
    throw new Error('The saved gateway credential could not be confirmed. The rebuild must be checked again.');
  }
  const settled = db.prepare(`UPDATE agents SET gateway_token = ?, pending_gateway_token = NULL, pending_gateway_daemon = ?,
    gateway_handover = CASE WHEN ? THEN 'verifying' ELSE gateway_handover END
    WHERE id = ? AND owner_id = ? AND host_id = ? AND runtime_ref = ? AND gateway_token = ? AND pending_gateway_token = ? AND pending_gateway_daemon = ?`)
    .run(installed ? pending : a.gatewayToken, installed ? daemon : null, Number(installed), a.id, a.ownerId, a.hostId, a.runtimeRef, a.gatewayToken, pending, daemon).changes;
  if (!settled) throw new Error('The gateway credential changed during recovery.');
}

/** The notice and the verified Rebuild result are committed together. */
export function confirmGatewayReplacement(store: GatewayStore, id: string, token: string, daemon: string): void {
  const cleared = store.rawDb().prepare(`UPDATE agents SET gateway_handover = NULL, pending_gateway_daemon = NULL WHERE id = ? AND gateway_token = ?
    AND gateway_handover IN ('owed', 'possibly-owed', 'verifying') AND pending_gateway_token IS NULL AND pending_gateway_daemon = ?`).run(id, token, daemon).changes;
  if (!cleared) throw new Error('The gateway credential changed before the rebuild finished.');
}
