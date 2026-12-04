/**
 * The model an agent runs on its source, and the provider-prefixed reference
 * OpenClaw is given for it: one rule for the build, a live model change and
 * every reader of what an agent runs (HB-1620: they were in
 * lifecycle/provision.ts).
 */

/**
 * The model an agent actually runs: its own override if set, else the
 * profile's default. Local profiles ignore the override — only one model fits
 * in the GPU's memory, so every local agent follows the profile's one model.
 *
 * The override is honoured ONLY while it is still on the profile's menu. A pin
 * validated when set can go stale later — the owner edits the source and drops
 * that model, or changes the default. This is the last line that decides what
 * reaches the runtime, so it falls back to the default rather than write a
 * model the source can no longer serve (which would green-build then die on
 * first use). Keeping the guarantee here means it holds no matter how the pin
 * went stale, not just on the paths we remembered to sweep.
 */
export function effectiveModel(
  agent: { model?: string },
  profile: { vendor: string; model: string; models?: string[] },
): string {
  if (profile.vendor === 'local') return profile.model;
  if (!agent.model) return profile.model;
  const menu = [profile.model, ...(profile.models ?? [])];
  return menu.includes(agent.model) ? agent.model : profile.model;
}

/** The `<provider>/<model>` ref OpenClaw wants — for a live `openclaw models
 *  set`, matching how configWriter prefixes the model at provision. */
export function prefixedModelRef(
  agent: { model?: string },
  profile: { vendor: string; model: string; models?: string[] },
): string {
  return `${modelProviderOf(profile)}/${effectiveModel(agent, profile)}`;
}

/**
 * The provider a source's model refs carry. One mapping for the build and a
 * live change: OpenAI was missing from the live one, so a model change on an
 * OpenAI source set `anthropic/gpt-…` (night review, 2026-09-28).
 */
export function modelProviderOf(profile: { vendor: string }): 'ollama' | 'google' | 'openai' | 'anthropic' {
  return profile.vendor === 'local' ? 'ollama' : profile.vendor === 'google' ? 'google' : profile.vendor === 'openai' ? 'openai' : 'anthropic';
}
