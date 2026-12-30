import { readFileSync } from 'node:fs';
import { WORKSPACE_DIR_TEMPLATE, type PortableCopyConfig } from './provider.js';
import { STATE_CACHE_EXCLUDES } from './volumeCopy.js';

export const CHANNEL_TOKEN_ENV = ['TELEGRAM_BOT_TOKEN', 'DISCORD_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'];
const script = readFileSync(new URL('./portableArchive.cjs', import.meta.url), 'utf8');

export const PORTABLE_STATE_DIR_ERROR = 'This agent uses a nonstandard OpenClaw state directory. Its portable copy requires the standard agent home.';
/** The settings file its gateway reads is not the one Hatchabot set (HB-1855): one message, since a setting changed or removed and not built yet looks the same as an image's ENV. */
export const PORTABLE_CONFIG_DIFFERS = 'Its OpenClaw settings file differs from what Hatchabot set (a change waiting for a rebuild, or a choice made by its image). Rebuild it, then try again. If this stays, take OPENCLAW_CONFIG_PATH out of its image and keep its settings in openclaw.json.';
/** The settings file is not on the agent's volume: a relative path, or one under another mount. The helper says the same of a selector a config declares. */
export const PORTABLE_CONFIG_OUTSIDE = 'The selected OpenClaw configuration must be a file inside the agent home.';
/** The helper's own environment, its image's ENV, chooses another settings file, even behind a Hatchabot setting naming the same one (portableArchive.cjs, imageChoosesConfig). */
export const PORTABLE_IMAGE_CONFIG = 'Its image chooses its own OpenClaw settings file (OPENCLAW_CONFIG_PATH), which a copy cannot carry. Take OPENCLAW_CONFIG_PATH out of its image and keep its settings in openclaw.json, then Rebuild it and try again.';
/** The helper runs on the agent's own image, whose ENV it checks: never on the default image in its place. */
export const PORTABLE_IMAGE_UNKNOWN = 'Docker did not say which image this agent runs on, so its copy could not be checked. Start or Rebuild it, then try again.';
/** Docker did not answer when asked for that image (a machine down, a hiccup): its volume and container had just answered. */
export const PORTABLE_IMAGE_UNANSWERED = "Docker did not answer when asked which image this agent runs on, so nothing was copied. Try again once its machine answers.";

/** Only recognized helper diagnostics can leave the provider. Parser and tar errors may quote file contents. */
export function portableArchiveProblem(stderr: unknown): string {
  const diagnostic = String(stderr ?? '').trim();
  const pairingProblem = 'The channel pairing data could not be read for the portable copy.';
  // node:sqlite can also print its experimental-module warning on stderr.
  const lines = diagnostic.split('\n');
  const stagingFull = lines.find(line => /^The archive helper's temporary disk \(\/[^\x00-\x1f\x7f]*\) is full\. It needs space to stage the portable copy\.$/.test(line));
  if (stagingFull) return stagingFull;
  if (lines.includes(pairingProblem)) return pairingProblem;
  return [
    'Inline the OpenClaw $include files before making a portable copy.',
    'The OpenClaw directory is a symbolic link.',
    'The OpenClaw configuration must be a regular file.',
    PORTABLE_STATE_DIR_ERROR,
    PORTABLE_CONFIG_OUTSIDE,
    PORTABLE_IMAGE_CONFIG,
    'The selected OpenClaw configuration could not be found in the agent home.',
    'The OpenClaw configuration could not be read for the portable copy.',
    'Channel environment references changed. Download a new copy.',
  ].includes(diagnostic) ? diagnostic : "Couldn't snapshot the agent's state.";
}

export function portableArchiveArgs(volume: string, copy: PortableCopyConfig, measure: boolean | 'inspect', stateRoot?: string): string[] {
  const { slug, purpose, registrationOnly, telegram, telegramDigest, selector, allowedEnv, appDigests } = copy;
  const workspace = WORKSPACE_DIR_TEMPLATE.replace('{slug}', slug);
  return ['-e', script, volume, measure === 'inspect' ? 'inspect' : measure ? 'measure' : 'write',
    JSON.stringify({ slug, purpose, stateRoot, workspace, registrationOnly, telegram, telegramDigest, selector, allowedEnv, appDigests, standardEnv: CHANNEL_TOKEN_ENV }), ...STATE_CACHE_EXCLUDES];
}
