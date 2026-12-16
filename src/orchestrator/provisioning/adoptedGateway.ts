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

/** Save the candidate before dispatch. gateway_token still names the last confirmed config. */
export function stageGatewayReplacement(store: GatewayStore, a: Agent, token: string): void {
  const changed = store.rawDb().prepare(`UPDATE agents SET pending_gateway_token = ? WHERE id = ? AND owner_id = ?
    AND gateway_token = ? AND gateway_handover IN ('owed', 'possibly-owed', 'verifying') AND pending_gateway_token IS NULL AND state = 'REBUILDING'`)
    .run(token, a.id, a.ownerId, a.gatewayToken).changes;
  if (!changed) throw new Error('The gateway credential changed while the agent was rebuilding.');
}

/** Resolve both sides of the external config write, even if provision never returned a container ID. */
export async function settleGatewayReplacement(store: GatewayStore, provider: RuntimeProvider, a: Agent, interrupted: boolean): Promise<void> {
  const db = store.rawDb();
  const pending = db.prepare('SELECT pending_gateway_token FROM agents WHERE id = ?').pluck().get(a.id) as string | null;
  if (!pending || !a.runtimeRef || !a.gatewayToken) return;
  if (interrupted) {
    const busy = await provider.oneShots?.stopVolumeWriters(a.runtimeRef);
    if (busy) throw new Error('The gateway config is still being written. Try again when the machine answers.');
  }
  const { hash } = await readCredential(provider, a.runtimeRef, interrupted);
  const installed = hash === digest(pending);
  // After fencing, a different saved key (or an absent config) proves the candidate
  // will not land. Keep the current store key and the debt so Retry can seed again.
  if (!installed && !interrupted) {
    throw new Error('The saved gateway credential could not be confirmed. The rebuild must be checked again.');
  }
  const settled = db.prepare(`UPDATE agents SET gateway_token = ?, pending_gateway_token = NULL,
    gateway_handover = CASE WHEN ? THEN 'verifying' ELSE gateway_handover END
    WHERE id = ? AND owner_id = ? AND gateway_token = ? AND pending_gateway_token = ?`)
    .run(installed ? pending : a.gatewayToken, Number(installed), a.id, a.ownerId, a.gatewayToken, pending).changes;
  if (!settled) throw new Error('The gateway credential changed during recovery.');
}

/** The notice and the verified Rebuild result are committed together. */
export function confirmGatewayReplacement(store: GatewayStore, id: string, token: string): void {
  const cleared = store.rawDb().prepare(`UPDATE agents SET gateway_handover = NULL WHERE id = ? AND gateway_token = ?
    AND gateway_handover IN ('owed', 'possibly-owed', 'verifying') AND pending_gateway_token IS NULL`).run(id, token).changes;
  if (!cleared) throw new Error('The gateway credential changed before the rebuild finished.');
}
