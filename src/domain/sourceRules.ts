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

/** A machine-login Max source is this machine's ~/.claude: an agent on a runner cannot reach it. */
export const machineLoginOnly = (p: AIProfile): boolean => p.vendor !== 'local' && p.kind === 'subscription' && !p.secretRef;

/** How a model reached a runtime (applyModelToRuntime). */
export type ModelApplied = 'live' | 'staged' | 'none' | 'failed' | 'rebuild' | 'gone';

/** A Claude Max source on this machine's login cannot reach a runner: create's and PATCH's words. */
export const MACHINE_LOGIN_NO_RUNNER = "This Claude Max profile uses this machine's login, which can't reach a runner. Run `claude setup-token` and add it as a setup-token AI source, or use an API-key profile.";

/** Why an owed ask did not land at a start, as owedRefused is told it. */
export type OwedRefusal = 'refused' | 'failed' | 'gone' | 'rebuild';
