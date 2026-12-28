import { serviceEnvironment } from '../config/liveSettings.js';
import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Does this install upgrade itself from the stable channel? A Hatchabot whose
 * sign-in page is on the internet must take security fixes without waiting
 * for its owner, so public access is refused when it does not
 * (docs/public-access.md, safeguard i).
 *
 * "Yes" means all of: the channel timer scripts/follow-channel.sh installs
 * (hatchabot-follow-channel.timer, systemd --user) is enabled and active; it
 * follows `stable` (not beta or latest: a public box runs what was promoted);
 * and nobody pinned this machine to a version by hand. The channel it follows
 * is the one chosen last for the install the timer runs (`hatchabot upgrade
 * beta` switches it): its data/channel, else ~/.config/hatchabot/channel (one
 * for every install of the user's, before v2.169.0; HB-0235), else the one its
 * service was installed with; vX.Y.Z there is a pin, which pauses the timer's
 * upgrades. And the install the timer runs is this one: two installs of one
 * user share the one timer, and its upgrades of the other left this one where
 * it was, public and passed (HB-0919).
 *
 * A Mac has no timer (follow-channel.sh needs systemd), so the answer there
 * is no, and public access stays off.
 */
export interface AutoUpgradeStatus { ok: boolean; channel?: string; why?: string }

export interface AutoUpgradeProbes {
  platform: NodeJS.Platform;
  /** `systemctl --user <args>`: trimmed stdout, or undefined when it failed. */
  systemctl(args: string[]): Promise<string | undefined>;
  readFile(path: string): Promise<string | undefined>;
  home: string;
  /** This install's folder: the one whose code is running, and whose address would be public. */
  installDir: string;
  /** A folder with its links resolved, or undefined when it is not there. */
  realpath(path: string): Promise<string | undefined>;
}

const TIMER = 'hatchabot-follow-channel.timer';

export const realProbes = (): AutoUpgradeProbes => ({
  platform: process.platform,
  systemctl: (args) => new Promise((resolve) => {
    // is-enabled / is-active exit non-zero for "disabled"/"inactive" and still print the word.
    execFile('systemctl', ['--user', ...args], { env: serviceEnvironment(), timeout: 5000, encoding: 'utf8' }, (_err, stdout) => resolve(String(stdout ?? '').trim() || undefined));
  }),
  readFile: (path) => readFile(path, 'utf8').catch(() => undefined),
  home: homedir(),
  installDir: resolve(import.meta.dirname, '..', '..'), // src/ops/ → the install
  realpath: (path) => realpath(path).catch(() => undefined),
});

export async function autoUpgradeStatus(p: AutoUpgradeProbes = realProbes()): Promise<AutoUpgradeStatus> {
  if (p.platform !== 'linux') {
    return { ok: false, why: 'Automatic upgrades need the channel timer, which exists on Linux (systemd) only. On this system upgrades are by hand, so public access stays off.' };
  }
  const enabled = await p.systemctl(['is-enabled', TIMER]);
  if (enabled !== 'enabled') return { ok: false, why: 'The channel timer is not installed: this install upgrades only when someone runs `hatchabot upgrade`.' };
  const active = await p.systemctl(['is-active', TIMER]);
  if (active !== 'active') return { ok: false, why: 'The channel timer is installed but not running.' };
  const unit = await p.readFile(join(p.home, '.config/systemd/user/hatchabot-follow-channel.service'));
  // The install the timer runs, from its ExecStart (follow-channel.sh --install
  // writes it quoted, a \ or " escaped and % and $ doubled, as systemd reads it).
  // Unquoted, as v2.38.0 wrote it. Read from the ExecStart line alone: \s
  // crossed into the next line, and a commented-out ExecStart after the one
  // that runs named the install (HB-0919).
  const dir = (/^ExecStart=.*?"((?:[^"\\\n]|\\.)+)\/scripts\/follow-channel\.sh"/m.exec(unit ?? '')?.[1]
    ?.replace(/\\(.)/g, '$1').replace(/%%/g, '%').replace(/\$\$/g, '$'))
    ?? /^ExecStart=\S+(?:[ \t]+\S+)*?[ \t]+(\/\S+)\/scripts\/follow-channel\.sh(?=[ \t]|$)/m.exec(unit ?? '')?.[1];
  const pin = ((dir ? await p.readFile(join(dir, 'data', 'channel')) : undefined) ?? await p.readFile(join(p.home, '.config/hatchabot/channel')))?.trim();
  // As follow-channel.sh decides it on each tick (audit #043).
  const channel = pin && /^(stable|beta|latest)$/.test(pin) ? pin : /^ExecStart=.*follow-channel\.sh"?[ \t]+(\S+)[ \t]*$/m.exec(unit ?? '')?.[1];
  if (channel !== 'stable') {
    return { ok: false, channel, why: channel ? `The channel timer follows "${channel}", not stable.`
      : unit === undefined ? 'The channel timer\'s service could not be read, so the channel it follows is unknown.'
        : `The channel timer's service names no ${dir ? '' : 'install or '}channel to follow.` };
  }
  if (pin && /^v[0-9]/.test(pin)) return { ok: false, channel, why: `This machine is pinned to ${pin}: automatic upgrades are paused.` };
  if (!dir) return { ok: false, channel, why: 'The channel timer\'s service does not say which install it upgrades, so it may not be this one.' };
  // The same folder by any path to it (a link to the install is the install).
  const [theirs, mine] = await Promise.all([p.realpath(dir), p.realpath(p.installDir)]);
  if (!theirs || theirs !== (mine ?? p.installDir)) {
    return { ok: false, channel, why: theirs && mine ? 'The channel timer upgrades another install.' : 'The channel timer’s install could not be verified.' };
  }
  return { ok: true, channel };
}
