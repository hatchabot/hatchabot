import type { RuntimeRead } from '../domain/modelOptions.js';
import type { RuntimeProvider } from '../providers/provider.js';
import { atLeast, parseRelease } from './releaseLabel.mjs';

/**
 * Models Anthropic refuses on a Claude SUBSCRIPTION unless OpenClaw presents a
 * newer Claude Code: OpenClaw says 2.1.278 up to 2026.9.6 and 2.1.280 from
 * 2026.9.7, and the refusal reads "request format rejected (HTTP 400)"
 * (`claude_code_version_too_old`). Measured on 2026.9.6 with a Max setup token
 * (2026-10-07): Opus 5.5 refused; Sonnet 5.5, Fable 5.1 and Sonnet 5 answer.
 * An API-key source is not affected.
 */
export const SUBSCRIPTION_MIN_OPENCLAW: Record<string, string> = { 'claude-opus-5-5': '2026.9.7' };

/** OpenClaw versions as numbers: "2026.9.6" < "2026.9.7" < "2026.10.1-beta.1" (a suffix is ignored). */
export function openclawAtLeast(version: string, min: string): boolean {
  const floor = parseRelease(min);
  return !floor?.patch || atLeast(version, floor.numbers, 'patch') !== false;
}

/**
 * Why this model will fail on a subscription agent running this OpenClaw, or undefined. `runs`: what runs
 * that version, said ("this agent runs"; a rebuild's moved image is "the image it would be rebuilt on
 * runs", HB-1763 review 1, as the agent itself still runs another).
 */
export function subscriptionModelProblem(model: string, openclawVersion: string | undefined, runs = 'this agent runs'): string | undefined {
  const min = SUBSCRIPTION_MIN_OPENCLAW[model];
  if (!min || !openclawVersion || openclawAtLeast(openclawVersion, min)) return undefined;
  return `${model} needs OpenClaw ${min} or newer on a Claude subscription, and ${runs} ${openclawVersion}: `
    + 'Anthropic would refuse every message ("request format rejected, HTTP 400"). Try a newer runtime image on this agent '
    + '(Settings → Advanced → Runtime images), or use an API-key source.';
}

/** Read the same image identity and version for the decision and its durable hold. */
export async function checkModelImage(provider: RuntimeProvider | undefined, model: string, image: string | null, runs?: string) {
  const info = await provider?.currentImageInfo(image ?? undefined).catch(() => undefined);
  const read: RuntimeRead = { kind: 'image', image, ...(info?.imageId && { imageId: info.imageId }) };
  return { read, problem: subscriptionModelProblem(model, info?.openclawVersion, runs),
    ...(!info?.openclawVersion && { unanswered: true as const }) };
}
