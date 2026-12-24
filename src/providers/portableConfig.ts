import { readFileSync } from 'node:fs';
import { WORKSPACE_DIR_TEMPLATE, type PortableCopyConfig } from './provider.js';
import { STATE_CACHE_EXCLUDES } from './volumeCopy.js';

export const CHANNEL_TOKEN_ENV = ['TELEGRAM_BOT_TOKEN', 'DISCORD_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN'];
const script = readFileSync(new URL('./portableArchive.cjs', import.meta.url), 'utf8');

export const PORTABLE_STATE_DIR_ERROR = 'This agent uses a nonstandard OpenClaw state directory. Its portable copy requires the standard agent home.';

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
    PORTABLE_STATE_DIR_ERROR,
    'The selected OpenClaw configuration must be a file inside the agent home.',
    'The selected OpenClaw configuration could not be found in the agent home.',
    'The OpenClaw configuration could not be read for the portable copy.',
    'Channel environment references changed. Download a new copy.',
  ].includes(diagnostic) ? diagnostic : "Couldn't snapshot the agent's state.";
}

export function portableArchiveArgs(volume: string, copy: PortableCopyConfig, measure: boolean | 'inspect', stateRoot?: string): string[] {
  const { slug, purpose, registrationOnly, telegram, telegramDigest, selector, allowedEnv } = copy;
  const workspace = WORKSPACE_DIR_TEMPLATE.replace('{slug}', slug);
  return ['-e', script, volume, measure === 'inspect' ? 'inspect' : measure ? 'measure' : 'write',
    JSON.stringify({ slug, purpose, stateRoot, workspace, registrationOnly, telegram, telegramDigest, selector, allowedEnv, standardEnv: CHANNEL_TOKEN_ENV }), ...STATE_CACHE_EXCLUDES];
}
