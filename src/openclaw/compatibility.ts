import { atLeast, moveMemoryPort, parseRelease } from './releaseLabel.mjs';
export { versionBehind, buildRelease, recordedRelease, isPublishedRelease, FIRST_ENGINELESS_OPENCLAW, memoryKeyPrefix, moveMemoryPort, moveRelease, needsPortHeal, needsSharedEmbedder, pastMemoryPort, supportsSessionMemoryHook } from './releaseLabel.mjs';
import type { ChannelKindForFiles } from '../domain/filesLimit.js';

/** Authored config paths shared by the seed and live writers. */
export const configKeys = {
  cronTriggers: 'cron.triggers.enabled',
  commandOwners: 'commands.ownerAllowFrom',
  timeZone: 'agents.defaults.userTimezone',
} as const;

export function channelMediaLimitKey(kind: ChannelKindForFiles) {
  return `channels.${kind}.mediaMaxMb` as const;
}

/**
 * Would running `to` strand data written by `from`? Only going DOWN across
 * the 2026.8 line: 2026.7 cannot read a volume migrated to 2026.8+. Up is the
 * normal path; unknown versions pass (the build is the judge).
 */
export function moveCrossesDown(from: string | undefined, to: string | undefined): boolean {
  return moveMemoryPort(from) === true && moveMemoryPort(to) === false;
}

/** 2026.7 rejects the model allowlist and 2026.9 supports it (HB-0666).
 * Omit it for unchecked 2026.8 and unknown labels. */
export function supportsModelPolicy(version: string | undefined): boolean {
  return atLeast(version, [2026, 9, 0], 'month') === true;
}

/** Named gateway roles and identity profiles. Unknown labels use the legacy console. */
export function supportsConsoleIdentity(version: string | undefined): boolean {
  return atLeast(version, [2026, 9, 0], 'month') === true;
}

/** The cron 'current' target commits its result to the bound conversation.
 * On an unknown runtime leave a task with only that target quiet. */
export function supportsConversationDelivery(version: string | undefined): boolean {
  return atLeast(version, [2026, 9, 0], 'month') === true;
}

/** Leave Talk ownership as authored on an unknown or prerelease schema. */
export function supportsTalkAgentDefault(version: string | undefined): boolean {
  return atLeast(version, [2026, 9, 8], 'stable') === true;
}


const FIRST_PROMPT_WITHOUT_TOOLS = [2026, 9, 6] as const;
export const TOOLS_MD_LEFT_OUT_FROM = FIRST_PROMPT_WITHOUT_TOOLS.join('.');

/** Earliest verified prompt without TOOLS.md. Count the file for unknown labels. */
export function omitsToolsFromPrompt(version: string | undefined): boolean {
  return typeof version === 'string' && atLeast(version, FIRST_PROMPT_WITHOUT_TOOLS, 'patch') === true;
}

const FIRST_USER_MD_CAP = [2026, 9, 7] as const;
/**
 * USER.md has its own, smaller cap on what of it goes in every turn (4,000
 * characters, `USER_BOOTSTRAP_MAX_CHARS`): in 2026.9.7 and 2026.9.8, not in
 * 2026.6.11 (their npm packages, HB-0518). Earliest verified; an unknown label
 * gets the general cap, as before.
 */
export function capsUserMd(version: string | undefined): boolean {
  return typeof version === 'string' && atLeast(version, FIRST_USER_MD_CAP, 'patch') === true;
}

/** The CLI accepts a version plus a Docker tag revision (including underscores).
 * Fully qualified image references are handled by the caller. */
export function cliImageRelease(ref: string): string | undefined {
  const dash = ref.indexOf('-');
  const base = dash < 0 ? ref : ref.slice(0, dash);
  if (dash >= 0 && !/^[\w.-]+$/.test(ref.slice(dash + 1))) return undefined;
  const p = parseRelease(base);
  if (!p?.patch || !p.complete || p.metadata || p.year.length !== 4 || base !== base.trim()) return undefined;
  return p.release + ref.slice(base.length);
}
