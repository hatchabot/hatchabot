/**
 * What an AI source allows an agent: a model on its menu, a machine-login
 * source only on this machine; and the words for how a model change reached
 * the agent's runtime. Pure, so the lifecycle, sources, usage and transfer
 * features check a source by one rule without importing each other
 * (HB-1620: they were in lifecycle/modelRuntime.ts and
 * lifecycle/agentRecords.ts).
 */
import type { AIProfile } from './types.js';

/**
 * A per-agent model override is only valid for a cloud profile and must be one
 * the profile actually offers — its default plus its switchable menu — so a
 * typo can't provision green and fail on first use. Returns an error string,
 * or undefined when the override is acceptable (or absent).
 */
export function modelOverrideProblem(profile: AIProfile, model: string | null | undefined): string | undefined {
  if (model == null) return undefined; // clearing / not setting is always fine
  if (profile.vendor === 'local') {
    return 'Local sources run one model at a time, so agents follow the source’s model — set it on the source, not per agent.';
  }
  const menu = new Set([profile.model, ...(profile.models ?? [])]);
  if (!menu.has(model)) {
    return `"${model}" isn’t one of this source’s models. Add it to the source’s switchable list first.`;
  }
  return undefined;
}

/**
 * A local model server's address, as the agents need it: Ollama and the servers
 * like it answer a chat under /v1, and print their address without it. Kept as
 * typed, it passed the check when the source was added, and no agent on it could
 * ever answer (HB-2172). An address with a path of its own is left alone.
 */
export function localModelUrl(raw: string): string {
  const u = URL.canParse(raw) ? new URL(raw) : undefined;
  return u && u.pathname === '/' && !u.search && !u.hash ? `${u.href}v1` : raw;
}

/** A machine-login Max source is this machine's ~/.claude: an agent on a runner cannot reach it. */
export const machineLoginOnly = (p: AIProfile): boolean => p.vendor !== 'local' && p.kind === 'subscription' && !p.secretRef;

/** How a model reached a runtime (applyModelToRuntime). */
export type ModelApplied = 'live' | 'staged' | 'none' | 'failed' | 'rebuild' | 'rebuild-image' | 'gone';

/** Why a saved model waits for a rebuild, in the words shown to its owner. */
export function modelRebuildReason(how: ModelApplied): string | undefined {
  if (how === 'rebuild-image') return 'Its current container cannot apply this model. Rebuild to use it on the checked image.';
  if (how === 'rebuild') return 'Its AI-source switch is waiting for a rebuild. The model applies with that switch.';
  return undefined;
}

/** A Claude Max source on this machine's login cannot reach a runner: create's and PATCH's words. */
export const MACHINE_LOGIN_NO_RUNNER = "This Claude Max profile uses this machine's login, which can't reach a runner. Run `claude setup-token` and add it as a setup-token AI source, or use an API-key profile.";

/** Why an owed ask did not land at a start, as owedRefused is told it. */
export type OwedRefusal = 'refused' | 'failed' | 'gone' | 'rebuild';
