import { readSetting, serviceEnvironment } from './config/liveSettings.js';
// `hatchabot doctor`: one command that says what's wrong with an installation
// and how to fix it. The probes gather facts (docker, node, service, disk…);
// `doctorReport` turns them into ✓/⚠/✗ lines — pure, so it's tested without
// a machine.
import { envSettings } from './config/envCatalog.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyLegacyEnv, defaultBackupsDir, defaultDbPath } from './envCompat.js';
import { dockerNames } from './domain/dockerNames.js';
import { otherInstallsHere, sharedFolderFix, sharedFolderWords } from './store/folderMark.js';
import { inlineComments, serviceManagerValues } from './config/envFile.js';
import { UnusablePinError, installAddress, installCertPath, installCertificate, zonedTarget } from './config/installTls.js';
import { backupDirectories, ownerMark, readSetStatus } from './orchestrator/backups/backupFiles.js';
import { lostKey, lostKeySteps, lostKeyWords, type LostKey } from './orchestrator/backups/lostKey.js';
import { setAgeDays } from './orchestrator/backups/recoveryReadiness.js';
import { besideWords, handlerOffCommand, handlersTo, mayReachPrivateListener, funnelStatus, otherProgramWords, probeListener, publishedBeside, serveElsewhereCommand, serveLeftOnMainPort, serveStatus, tailnetInfo, takesTailnetRoot, targetsPort, type HeldAddress, type ListenerProbe } from './ops/tailnet.js';
import { opsPort } from './ops/opsServer.js';
import { forwardsToServe, HELD_PAGE, proxyPort, proxyPortClash, serveCommand } from './api/proxyListener.js';
import { tailscaleProcesses, trustedUids, type TailscaleProcess } from './ops/peerUser.js';
import { envFilePath, publicIntentIsStale, readCleanupRecord, readPublicIntent, switchErrorCode } from './ops/publicIntent.js';
import { PublicCleanupStore } from './store/publicCleanupStore.js';
import { unkeptOffHolders } from './ops/publicOffMark.js';
import { PRIVATE_FUNNEL_FIX, adminAccounts, evaluateSafeguards, hostOf, publicConfig, type SafeguardCheck } from './api/safeguards.js';
import { autoUpgradeStatus } from './ops/autoUpgrade.js';
import { browserImage, browserRefreshDate } from './orchestrator/console/browser.js';
import { schemaInstallAdvice, schemaStanding, stepsText, type SchemaStanding } from './store/schemaVersion.js';
import { COMPRESSED_SWAP_FIX, type LimitsCheckSummary, describeCompressedSwap, effectiveSwapAllowance, formatSwapAllowance, parseSwapAllowance, parseSwapProbe, SWAP_PROBE_SCRIPT, type CompressedSwap } from './domain/swap.js';
import { CURRENT_CONTEXT_ARGS, serviceContextEnv, type ServiceContext } from './providers/dockerContext.js';
import { buildRelease, isPublishedRelease } from './openclaw/releaseLabel.mjs';
import { RUNTIME_MISSING_REASON } from './orchestrator/lifecycle/reconcile.js';
import { localTime } from './util/localTime.js';

export interface DoctorFacts {
  nodeVersion: string;
  dockerCli: boolean;
  dockerDaemon: { ok: boolean; arch?: string; version?: string; error?: string; rootless?: boolean };
  /**
   * The docker context the service's last start pinned, which every docker call here went to (HB-1728), with
   * the docker CLI's current one when that is another, and `unchecked` when the client did not confirm it
   * (killed, not run: the calls here went to it all the same); or the start's record not used
   * (`unusable`), when the calls here followed the current context, named as `current` when the client
   * said it lacks the recorded one now.
   */
  dockerContext?: { pinned: string; current?: string; unchecked?: NonNullable<ServiceContext['unchecked']> }
    | { unusable: NonNullable<ServiceContext['unusable']>; current?: string };
  /**
   * This machine's live agents (not deleted, not on a runner), and how many of them have no volume on the
   * context the service is pinned to (HB-1732 review): the record says where the service stays, and this
   * says whether the agents are there. Read only on a pinned context whose Docker answered.
   */
  agentVolumes?: {
    agents: number;
    missing: number;
    /** Some of them missing, not all: the missing ones, by name (HB-1739), each held by itself, its Retry refused. */
    names?: string[];
  };
  /**
   * No record of the service's docker context yet, none set in .env, and the docker CLI's current context, where
   * the service runs then, has a volume for none of this machine's live agents (HB-1733): the service's start
   * writes down no record there, and reconcile holds the agents. `agents`: how many are looked for.
   */
  contextUnrecorded?: { agents: number; current?: string };
  runtimeImageName?: string;
  runtimeImage?: { openclawVersion?: string; sizeGb?: number };
  envFile: { present: boolean; secretKey: boolean; password: boolean; authMode: string; publicUrl?: string;
    /** Settings in force with a ` # note` after the value, which systemd keeps and a shell drops (HB-0634). */
    inlineComments?: string[];
    /** Lines holding a carriage return (a file saved with Windows line endings), which systemd and a shell read their own ways (HB-1379). */
    carriageReturns?: number };
  /** The database's stored credentials, when .env (or its key line) is missing, or its key reads none of them (HB-2190). */
  lostKey?: LostKey;
  db: { path: string; present: boolean; sizeMb?: number;
    /** Its schema number against this release's (store/schemaVersion.ts). undefined: it could not be read. */
    schema?: SchemaStanding;
    /** Other installs' databases in its folder, each marked by its install at start (store/folderMark.ts, HB-1151). */
    sharedWith?: { folder: string; others: string[] } };
  service: { manager: 'systemd' | 'launchd' | 'none'; active?: boolean; enabled?: boolean;
    /** Linux: the RUNNING service process is not in the docker group, though the user is. */
    dockerDenied?: boolean; definitionAdvice?: string };
  /**
   * `other`: something answered, but not Hatchabot (its page has no version marker): another program on the port, or a proxy sending the address elsewhere (HB-1111).
   * `status`: the answer was not a 2xx, Hatchabot's (with its version) or not.
   * `unusable`: the install's certificate is set and cannot be used, so its own address was not asked (HB-1982).
   */
  controlPlane: { url: string; ok: boolean; version?: string; error?: string; other?: true; status?: number; held?: true; unusable?: { file: string; why: string } };
  diskFreeGb?: number;
  /**
   * `unreadable`: date-named folders newer than `lastSet` (or any, with none) that this user cannot read, newest first.
   * `keptUnlisted`: the sets the last run whose retention ran kept only for volumes no agent here has had (HB-1380), still there, with their size.
   */
  backups: { dir: string; lastSet?: string; hasDb?: boolean; ageDays?: number; complete?: boolean; failed?: number; replacing?: number; unreadable?: string[]; keptUnlisted?: KeptUnlisted[] };
  /**
   * A `timeout` (or Homebrew's `gtimeout`) on this PATH: the backup and the
   * restore drill bound each Docker call with it. false: neither, so a call
   * that never answers holds the nightly run for good (HB-1208).
   */
  timeLimit?: boolean;
  /**
   * `oldPort`: serve still lands on the app's own port (`mainPort`), not on the listener for it (`proxyPort`, HB-1239);
   * `repoint`: what to run for each place that does (a handler a terminal's `tailscale serve` holds is said, not run).
   * `others`: serve's entries at the app's own port are another program's (HB-2057), said; `elsewhere`: the command
   * that serves Hatchabot beside them.
   */
  tailscale?: { installed: boolean; up?: boolean; dns?: string; serving?: boolean; reachable?: boolean; url?: string; appOnly?: boolean;
    oldPort?: boolean; mainPort?: number; proxyPort?: number; repoint?: string[]; others?: string; elsewhere?: string;
    /** tailscaled without a TUN device (tailnetInfo's `userspace`). */
    userspace?: true; mac?: true };
  /**
   * The listener for `tailscale serve` (HATCHABOT_PROXY_PORT, HB-1239) answers as Hatchabot. Asked only
   * while the app itself answers. `other`: something answered there that is not Hatchabot. `clash`: its
   * port is the app's own or the public listener's, so it refuses to open (and asking it would reach that one).
   */
  /** `held`: it answered with the page it gives while Tailscale Funnel publishes it (HB-1861): open, and closed to everyone. */
  proxyListener?: { port: number; ok: boolean; other?: true; error?: string; clash?: string; held?: true };
  /**
   * Tailscale's processes and the users they run as, while serve is on: one of Hatchabot's own user (`own`,
   * this doctor's uid) makes serve's connections as that user, and its header is not believed (HB-1239).
   * `mac`: on a Mac no other user's is believed either (lsof sees only this user's programs: the review of HB-1239).
   */
  tailscaleUser?: { own: number; trusted: number[]; procs: TailscaleProcess[]; mac?: true };
  containers?: { running: number; total: number;
    /** RUNNING agent containers still on docker's shared bridge network (made before v1.16's isolation). */
    sharedNetwork?: number;
    /** The agents' own network, named when agents can reach each other on it (openAgentNetwork). */
    openNetwork?: string };
  /**
   * The agents' own browsers (docs/browser.md) running on this machine: their
   * Chromium, how many still run an image other than this release's, and the
   * day this release's image was refreshed (HB-0677).
   */
  browsers?: { running: number; versions: string[]; oldImage: number; refreshed?: string; refreshedDays?: number };
  /**
   * Which release this install runs and what it is meant to run: the channel
   * chosen last (data/channel), and the release that channel names as far as
   * this machine has seen. `pinned`: a version named by hand instead of a channel.
   */
  checkout?: { tag?: string; channel?: string; channelTarget?: string; pinned?: string; dirty?: string[];
    /** With local changes: the folder, the files in it the release does not have, and whether one of its own was edited. */
    dir?: string; strays?: string[]; edited?: boolean };
  /** Compressed swap (domain/swap.ts): what the machine has, and who is set to use it. */
  swap?: {
    state: CompressedSwap;
    /** HATCHABOT_AGENT_SWAP as set ("off" when unset). */
    fleet: string;
    /** Live agents whose settings give them an allowance (own, class or fleet). */
    agentsWithAllowance?: number;
    /** Agent containers that run with swap now (docker's MemorySwap above the cap). */
    containersWithSwap?: number;
    /** The app's last limits check (limits-check.json beside the database). */
    lastCheck?: LimitsCheckSummary;
  };
  /** Public access (docs/public-access.md): the switch, and every safeguard it stands on. */
  publicAccess?: {
    on: boolean;
    /** HATCHABOT_PUBLIC_ACCESS names something that is not a provider. */
    unknownProvider?: string;
    url?: string;
    port: number;
    safeguards: SafeguardCheck[];
    heldPrivateForward?: boolean;
    privateFunnelAdvice?: string;
    /** Tailscale Funnel as it is configured now. undefined: could not be read. */
    funnel?: { toPublicPort: boolean; toPrivatePort: boolean };
    /**
     * Funnel publishes a private listener (`funnel.toPrivatePort`), told apart (HB-1861): `main`, whether a
     * forward may reach the app's own port; `proxy`, the forwards seen to the listener for tailscale serve, as
     * the commands that remove each (`advice` instead, for one no command can remove; `serveRestore`, the
     * command that puts the tailnet address back after one on 443 goes), and whether the service holds it
     * (`held`: a switch is pending, a note or a cleanup record, so each look makes a pass that holds it; a mark
     * alone makes no pass. Inferred: what the listener answers the doctor, when it was asked, decides
     * instead, in publicAccessLines). Absent: one line for both.
     */
    privateForwards?: { main: boolean; proxy?: { port: number; commands: string[]; held: boolean; advice?: string; serveRestore?: string } };
    /**
     * Public access off, Funnel points at the public port, and another program answers there: its forward, which
     * Hatchabot leaves alone (HB-1862), as the commands that remove each handler.
     */
    publicPortOther?: string[];
    /** Public access on, and Funnel publishes other programs at the same port (HB-2109): which, and what to do. */
    beside?: { what: string; fix: string };
    /** Chat-only guests are let in without a second factor (HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR=1). */
    guestsExempt?: boolean;
    /** HATCHABOT_PUBLIC_SECOND_FACTOR_FOR_ALL is set to something other than 1: ignored, not a way to weaken. */
    forAllIgnored?: string;
    /** A switch to "on" that began and has not finished (publicIntent.ts). `stale`: it died; a restart takes it back. */
    pending?: { at?: string; stale: boolean } | { readErrorCode: string; stale?: never };
    /**
     * Public access was turned off and its cleanup has not finished: the store beside the data keeps the decision
     * (HB-1707). `unreadable`: that record cannot be read, and nothing in Hatchabot clears it.
     */
    offHeld?: 'held' | 'unreadable';
    /**
     * An Off nothing could keep (HB-1722), as its mark beside the database says (HB-1726): held in the
     * memory of process `pid` while it runs. A later start inherits the mark as an Off (HB-1761).
     */
    offUnkept?: { pid: number; running: boolean } | { readErrorCode: string };
  };
}

export interface DoctorLine { level: 'ok' | 'warn' | 'fail'; text: string; fix?: string }

/**
 * The service's docker context, when the doctor has something to say of it
 * (HB-1728): a record it could not use (this report then followed the docker
 * CLI's current context), or a current context other than the one the
 * service pinned. That one is no failure: the service stays on its context
 * across restarts (HB-1732), and the line says how to move it on purpose.
 */
export function dockerContextLines(c: DoctorFacts['dockerContext'], agents?: DoctorFacts['agentVolumes']): DoctorLine[] {
  if (!c) return [];
  if ('unusable' in c) {
    const u = c.unusable;
    // Gone for now: a start of the service runs on the current one while it is missing, and keeps the record (HB-1732 review).
    if (u.gone) {
      const now = c.current ? `the docker CLI's current context "${c.current}"` : "the docker CLI's current context";
      return [{ level: 'warn', text: `The docker context "${u.context}" Hatchabot's service recorded for its agents is not in the docker client now (${u.why}): a start of the service while it is missing runs on ${now}, and so does this report`,
        fix: `If "${u.context}" comes back (a Docker app not started yet), restart Hatchabot (./scripts/restart.sh) once it is, and it goes back there. If it is gone for good: DOCKER_CONTEXT=${c.current ?? '<the context to use>'} in .env, then restart Hatchabot. The record: ${u.record}` }];
    }
    const what = u.context ? `The record of the docker context Hatchabot's service runs on names "${u.context}", which is no docker context name`
      : `The record of the docker context Hatchabot's service runs on cannot be read (${u.why})`;
    return [{ level: 'warn', text: `${what}: this report is on the docker CLI's current context instead`,
      fix: `Restart Hatchabot (./scripts/restart.sh): its next start pins the docker CLI's current context and writes it down in place of this record. Or set DOCKER_CONTEXT in .env. The record: ${u.record}` }];
  }
  const out: DoctorLine[] = [];
  if (c.unchecked) out.push({ level: 'warn', text: `The docker client did not confirm the docker context "${c.pinned}" Hatchabot's service runs on (${c.unchecked.why}): this report is on it all the same, as the service is`, fix: 'docker context ls, as the user Hatchabot runs as, says whether the client has it' });
  const move = (to?: string) => `DOCKER_CONTEXT=${to ?? '<a context that has them>'} in .env, then restart it (./scripts/restart.sh)`;
  const current = c.current ? `; the docker CLI's current context is "${c.current}"` : '';
  // The record says where the service stays, not where the agents are: looked for there (HB-1732 review).
  if (agents?.missing) {
    // None of them there: Hatchabot holds them, and Retry, Start and Rebuild wait (HB-1733). Some: each not there is held by itself, named (HB-1739).
    const some = agents.missing < agents.agents;
    const until = !some
      ? `Until then Hatchabot holds them: Retry, Start and Rebuild wait, so that no empty volume is made under their names here, and the nightly backup goes to "${c.pinned}" too, counts their volumes missing and removes no older set`
      : `Until then Hatchabot holds each of them: its Retry, Start and Rebuild are refused, saying its volume is not on "${c.pinned}", as a Retry here would start it empty. "Rebuild here, empty" on its page is for one whose data is gone on purpose. The nightly backup goes to "${c.pinned}" too`;
    out.push({ level: 'warn', text: `${agents.missing} of this machine's ${agents.agents} agents have no volume on the docker context "${c.pinned}", where Hatchabot's service stays across restarts${current}${some && agents.names?.length ? `: ${namedList(agents.names)}` : ''}`,
      fix: `Their data is on another Docker: docker --context <name> volume ls, for each context docker context ls lists, finds the one with their volumes. Then ${move()}. ${until}` });
    return out;
  }
  // Names only: an empty volume a Retry made here is one too (HB-1732 review 2).
  const where = agents?.agents ? `, which has ${agents.agents === 1 ? 'a volume by its agent\'s name' : `volumes by its ${agents.agents} agents' names`},` : '';
  if (!c.current && !agents?.agents) return out;
  out.push({ level: 'ok', text: `Hatchabot's service stays on the docker context "${c.pinned}"${where} across restarts too, and this report is on it${current}`,
    ...(c.current ? { fix: `To move Hatchabot to "${c.current}": ${move(c.current)}. Its agents' containers and volumes stay on the Docker they were made on` } : {}) });
  return out;
}

/** Agents' names for a line: each quoted, the first eight, then how many more. */
function namedList(names: string[]): string {
  const shown = names.slice(0, 8).map((n) => JSON.stringify(n)).join(', ');
  return names.length > 8 ? `${shown} and ${names.length - 8} more` : shown;
}

/**
 * No record of the service's docker context, and the context it runs on
 * (the docker CLI's current one) has none of this machine's agents (HB-1733):
 * its start writes down no record while that is so, and holds the agents.
 */
export function unrecordedContextLines(u: DoctorFacts['contextUnrecorded']): DoctorLine[] {
  if (!u) return [];
  const where = u.current ? `the docker context "${u.current}", the docker CLI's current one,` : "the docker CLI's current context,";
  return [{ level: 'warn',
    text: `None of this machine's ${u.agents} agents has a volume on ${where} where Hatchabot's service runs with no docker context written down: its start writes down none while that is so, and Hatchabot holds the agents`,
    fix: 'Their data is on another Docker: docker --context <name> volume ls, for each context docker context ls lists, finds the one with their volumes. Then DOCKER_CONTEXT=<that context> in .env, then restart Hatchabot (./scripts/restart.sh), which writes it down. Until then Retry, Start and Rebuild wait, so that no empty volume is made under their names here. "Rebuild here, empty" on an agent is for one whose data is gone on purpose' }];
}

/**
 * Docker not answering, on the context the service is pinned to when the
 * doctor knows it (HB-1732): the service stays there across restarts, so the
 * ways on are to start that Docker, or to move Hatchabot on purpose.
 */
function dockerUnreachedLine(f: DoctorFacts): DoctorLine {
  const said = f.dockerDaemon.error ? ` (${f.dockerDaemon.error})` : '';
  const c = f.dockerContext && 'pinned' in f.dockerContext ? f.dockerContext : undefined;
  if (!c) return { level: 'fail', text: `Docker is installed but not reachable${said}`, fix: 'Start Docker; on Linux add yourself to the docker group: sudo usermod -aG docker $USER, then log out and in' };
  return { level: 'fail', text: `Docker does not answer on the docker context "${c.pinned}", the one Hatchabot's service runs its agents on${said}`,
    fix: `Start that Docker: Hatchabot stays on "${c.pinned}", across restarts too, and carries on once it answers. Or, to move Hatchabot to another Docker: DOCKER_CONTEXT=${c.current ?? '<its context>'} in .env, then restart it (./scripts/restart.sh); its agents' containers and volumes stay on the Docker they were made on. (On Linux, a docker group this user is not in reads the same: sudo usermod -aG docker $USER, then log out and in.)` };
}

export function doctorReport(f: DoctorFacts): DoctorLine[] {
  const out: DoctorLine[] = [];
  const major = Number(f.nodeVersion.replace(/^v/, '').split('.')[0]);
  out.push(major >= 22 ? { level: 'ok', text: `Node ${f.nodeVersion}` } : { level: 'fail', text: `Node ${f.nodeVersion} — 22+ required`, fix: 'Install Node 22 (https://nodejs.org) and re-run ./scripts/restart.sh' });
  if (!f.dockerCli) out.push({ level: 'fail', text: 'Docker is not installed', fix: 'https://docs.docker.com/engine/install/ (Linux) or Docker Desktop (macOS)' });
  else if (!f.dockerDaemon.ok) out.push(dockerUnreachedLine(f));
  else out.push({ level: 'ok', text: `Docker ${f.dockerDaemon.version ?? ''} (${f.dockerDaemon.arch ?? '?'})${f.dockerContext && 'pinned' in f.dockerContext ? ` · docker context "${f.dockerContext.pinned}", the service's` : ''}${f.dockerDaemon.rootless ? ' — rootless: agents reach this machine at 10.0.2.2; the doors listen on loopback' : ''}` });
  out.push(...dockerContextLines(f.dockerContext, f.agentVolumes));
  if (f.dockerDaemon.ok) out.push(...unrecordedContextLines(f.contextUnrecorded));
  if (f.dockerDaemon.ok) {
    if (!f.runtimeImage) {
      const image = f.runtimeImageName ?? envSettings.image.read({});
      const fix = `Run as the service user to restore and verify ${image} on the service's Docker. If it cannot be fetched or built, restore the original image on that daemon and rerun doctor.\n    hatchabot doctor --repair-image ${shellPath(image)}`;
      out.push({ level: 'fail', text: `Runtime image ${image} is missing — agents cannot start`, fix });
    } else out.push({ level: 'ok', text: `Runtime image: OpenClaw ${f.runtimeImage.openclawVersion ?? '?'}${f.runtimeImage.sizeGb ? ` · ${f.runtimeImage.sizeGb.toFixed(1)} GB` : ''}` });
    if (f.containers) out.push({ level: 'ok', text: `Agent containers: ${f.containers.running} running of ${f.containers.total}` });
    if (f.browsers?.running) out.push(...browserLines(f.browsers));
    if (f.containers?.sharedNetwork) {
      out.push({
        level: 'warn',
        text: `${f.containers.sharedNetwork} running agent${f.containers.sharedNetwork > 1 ? 's are' : ' is'} still on the shared network, where other agents can reach ${f.containers.sharedNetwork > 1 ? 'them' : 'it'} — made before the isolated network`,
        fix: 'hatchabot rebuild --outdated — or wait: unless the rebuild policy is manual, this machine does it on its own once each is idle.',
      });
    }
    if (f.containers?.openNetwork) {
      const net = f.containers.openNetwork;
      out.push({
        level: 'warn',
        text: `Agents can reach each other on their network, ${net}: it was made by hand, without the option that keeps them apart`,
        // Rootless Docker refuses the network Hatchabot makes until root has loaded the module (docs/shared-host.md): the old one gone first, no agent would start.
        fix: `${f.dockerDaemon.rootless ? 'First, as root, once: modprobe br_netfilter && echo br_netfilter > /etc/modules-load.d/br_netfilter.conf (rootless Docker cannot keep agents apart without it). Then stop' : 'Stop'} every running agent (⚡ Bulk actions → Stop, each account its own); docker network rm ${net}; start them again: Hatchabot makes the network itself, with them kept apart${net === 'hatchabot-agents' ? '' : `. If other containers use ${net} on purpose, leave it and name another network for the agents (HATCHABOT_AGENT_NETWORK), then restart Hatchabot and Rebuild them`}`,
      });
    }
  }
  // A checkout behind the latest tag, or one the installer will refuse to
  // move because it is dirty, is the quiet cause of "I upgraded but nothing
  // changed" — including a crash-on-boot that was already fixed upstream.
  if (f.checkout?.dirty?.length) {
    const { dirty, dir = '.', strays = [], edited = true } = f.checkout;
    // A stash leaves a file the release does not have (a note, an editor's copy) where it is, and that stops an upgrade too (HB-2191).
    const clear = [...(strays.length ? [`mv -i ${strays.map((name) => shellPath(join(dir, name))).join(' ')} ~/`] : []), ...(edited ? [`git -C ${shellPath(dir)} stash`] : [])];
    out.push({
      level: 'warn',
      text: `Checkout has local changes (${dirty.slice(0, 3).join(', ')}${dirty.length > 3 ? `, +${dirty.length - 3} more` : ''}) — an upgrade refuses to go over them`,
      fix: `${clear.join(' && ')} && hatchabot upgrade   (${[...(strays.length ? ["what is not the release's goes to your home folder"] : []), ...(edited ? ["edits of its own files are kept in git's stash"] : [])].join(', ')})`,
    });
  }
  // Against what the channel names, never the newest tag this machine has seen:
  // a fetch brings in tags nobody promoted, and naming one to `hatchabot upgrade`
  // pins the machine there, which stops its upgrades and, with public access on,
  // answers 503 (HB-0404). So the fix names no version.
  if (f.checkout?.pinned) {
    out.push({
      level: 'warn',
      text: `Pinned to ${f.checkout.pinned}${f.checkout.tag !== f.checkout.pinned ? ` (running ${f.checkout.tag ?? 'a commit that is no release'})` : ''}: a version named by hand, so automatic upgrades are paused`,
      fix: 'hatchabot upgrade stable   (follows a channel again: stable, beta or latest)',
    });
  } else if (f.checkout?.tag && f.checkout.channelTarget && releaseBehind(f.checkout.tag, f.checkout.channelTarget)) {
    const channel = f.checkout.channel ?? 'stable';
    out.push({
      level: 'warn',
      text: `Running ${f.checkout.tag}, but the ${channel} channel names ${f.checkout.channelTarget}`,
      fix: `hatchabot upgrade   (stays on ${channel}, takes the upgrade lock, rolls back on failure)`,
    });
  } else if (f.checkout?.tag) {
    out.push({ level: 'ok', text: `Release ${f.checkout.tag}` });
  }
  // A new key loses every credential the database stores: with some there, the lines on the key say which file has theirs (HB-2190).
  const lost = f.lostKey && { words: lostKeyWords(f.lostKey), fix: lostKeySteps(f.lostKey, !f.envFile.present ? 'no-file' : f.envFile.secretKey ? 'other-key' : 'no-line') };
  if (!f.envFile.present) out.push(lost ? { level: 'fail', text: `.env is missing, and ${lost.words}`, fix: lost.fix }
    : { level: 'fail', text: '.env is missing', fix: './scripts/setup-host.sh writes it (secret key, password, port)' });
  else {
    // The same line is two settings: the Linux service (systemd) keeps the
    // note in the value, and so does restart.sh there, which reads .env as
    // systemd does (HB-1529); the Mac's service, and restart.sh on a Mac,
    // drop it (HB-0634).
    const notes = f.envFile.inlineComments ?? [];
    if (notes.length) out.push({ level: 'warn', text: `.env has a # comment after the value of ${notes.join(', ')}: systemd (the service on Linux) reads it as part of the value, and so does restart.sh there, while the Mac's service drops it, so on Linux the setting is not the value it looks like`, fix: `Put each comment on a line of its own above its setting in .env (or quote the value whole if the # belongs to it), then ./scripts/restart.sh` });
    // systemd ends a value at a carriage return, as the app's own reading of
    // .env (doctor's too) now does (HB-1530), and a shell (the Mac's service)
    // keeps it in the value: two readings of one file (HB-1379).
    const cr = f.envFile.carriageReturns ?? 0;
    if (cr) out.push({ level: 'warn', text: `.env has a carriage return on ${cr === 1 ? 'one line' : `${cr} lines`} (saved with Windows line endings): systemd (the service on Linux) and these checks end the value there, but the Mac's service keeps it as part of the value`, fix: `perl -pi -e 's/\\r//g' .env (it takes every carriage return out), then ./scripts/restart.sh` });
    if (!f.envFile.secretKey) out.push(lost ? { level: 'fail', text: `.env has no HATCHABOT_SECRET_KEY, and ${lost.words}`, fix: lost.fix }
      : { level: 'fail', text: '.env has no HATCHABOT_SECRET_KEY — credentials cannot be stored', fix: 'node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))" → HATCHABOT_SECRET_KEY=… in .env' });
    // Cannot tell is no fault of the key that is there; read by none of it is.
    else if (lost && f.lostKey && 'stored' in f.lostKey) out.push({ level: 'fail', text: `.env's HATCHABOT_SECRET_KEY reads none of them: ${lost.words}`, fix: lost.fix });
    // Only the shared-password mode needs HATCHABOT_PASSWORD: accounts mode
    // holds a password per person, identity mode uses Google. Warning about it
    // in either would call a locked install an open one.
    if (f.envFile.authMode === 'password' && !f.envFile.password) out.push({ level: 'warn', text: 'No app password set — the web app is open to anyone who can reach the port', fix: 'HATCHABOT_PASSWORD=… in .env, or turn on family accounts in Settings → You' });
    // A tailnet address that answers is what the app uses for links and QR
    // codes when nothing is set (appUrlFor), so it is not a warning.
    if (f.envFile.publicUrl) out.push({ level: 'ok', text: `Public URL ${f.envFile.publicUrl}` });
    else if (f.tailscale?.reachable && f.tailscale.url) out.push({ level: 'ok', text: `Public URL not set; links use the tailnet address ${f.tailscale.url} (the setup guide's Turn on HTTPS step makes it explicit)` });
    else out.push({ level: 'warn', text: 'HATCHABOT_PUBLIC_URL not set — invite links and OAuth redirects use localhost', fix: 'Set it to the address others use (with Tailscale: https://<machine>.<tailnet>.ts.net)' });
  }
  out.push(f.db.present ? { level: 'ok', text: `Database ${f.db.path}${f.db.sizeMb !== undefined ? ` (${f.db.sizeMb.toFixed(1)} MB)` : ''}` } : f.envFile.secretKey && f.backups.lastSet && f.backups.hasDb !== false
      // This install's own set (its key's mark), so there was one: "it appears on first start" would be an empty one in its place.
      ? { level: 'warn', text: `No database at ${f.db.path}, though the backup set of ${f.backups.lastSet} has this install's`,
        fix: 'Restore it before Hatchabot starts again (README.md, "Restoring from backup"): a start without it makes an empty one. Only if you removed it on purpose, start Hatchabot and it is made anew' }
      : { level: 'warn', text: `Database not created yet at ${f.db.path}`, fix: `It appears on first start${
        // With no key to tell whose set it is, only a hint.
        !f.envFile.secretKey && f.backups.lastSet ? `. If this Hatchabot was here before, restore it first (README.md, "Restoring from backup"): ${f.backups.dir} has a set of ${f.backups.lastSet}` : ''}` });
  if (f.db.present && f.db.schema) out.push(schemaLine(f.db.schema));
  if (f.db.sharedWith?.others.length) out.push({ level: 'fail', text: sharedFolderWords(f.db.sharedWith.folder, f.db.sharedWith.others), fix: sharedFolderFix(f.db.path) });
  // A Mac has neither systemctl nor journalctl: launchd runs both jobs, and they write these files (scripts/launchd-plist.sh) (HB-2199).
  const mac = f.service.manager === 'launchd';
  const serviceLog = mac ? 'tail -n 50 data/server.log' : 'journalctl --user -u hatchabot -n 50';
  const backupLog = mac ? 'tail -n 30 data/backup.log' : 'journalctl --user -u hatchabot-backup -n 30';
  if (f.service.manager === 'none') out.push({ level: 'warn', text: 'No background service installed — Hatchabot will not start with the machine', fix: f.service.definitionAdvice || './scripts/install-service.sh' });
  else if (!f.service.active) out.push({ level: 'fail', text: `Service is installed (${f.service.manager}) but not running`, fix: f.service.manager === 'systemd' ? 'systemctl --user start hatchabot; journalctl --user -u hatchabot -n 50' : f.service.definitionAdvice || './scripts/restart.sh' });
  else if (f.service.dockerDenied) out.push({ level: 'fail', text: 'Service running, but it cannot use Docker — it started before your user joined the docker group, so agents fail to start (your terminal has the group, which is why the rest looks fine)', fix: 'sudo systemctl restart user@$(id -u)   (or reboot)' });
  else out.push({ level: f.service.enabled === false ? 'warn' : 'ok', text: `Service running (${f.service.manager})${f.service.enabled === false ? ' — but not enabled at boot' : ''}`, ...(f.service.enabled === false ? { fix: 'systemctl --user enable hatchabot' } : {}) });
  if (f.service.manager !== 'none' && f.service.definitionAdvice) out.push({ level: 'warn', text: 'Background service definition needs attention', fix: f.service.definitionAdvice });
  const cp = f.controlPlane;
  const otherFix = `Another program has the port, or a proxy sends this address elsewhere: see who listens (ss -ltnp on Linux · lsof -nP -iTCP -sTCP:LISTEN on macOS) and check PORT in .env · ${serviceLog}`;
  const logsFix = `${serviceLog} · ./scripts/restart.sh`;
  out.push(cp.ok ? { level: 'ok', text: `Control plane answering at ${cp.url}${cp.version ? ` (v${cp.version})` : ''}` }
    // The certificate the CLI pins, said as the CLI says it: the CLI sends nothing there until it is put right (HB-1982).
    : cp.unusable ? { level: 'fail', text: `Control plane not checked at ${cp.url}: the install's certificate, HATCHABOT_TLS_CERT=${cp.unusable.file}, cannot be used: ${cp.unusable.why}`,
      fix: 'Point HATCHABOT_TLS_CERT in .env at the certificate the service serves (a relative path is from the install folder), or let this user read it; until then the hatchabot command sends nothing to the install\'s own https address' }
    // An answer that is not a 2xx is an answer: its status, Hatchabot's or not (review of HB-1111).
    : cp.status !== undefined ? (cp.version
      ? { level: 'fail', text: `Control plane answers ${cp.status} at ${cp.url} (v${cp.version})`, fix: logsFix }
      : { level: 'fail', text: `Something answers ${cp.status} at ${cp.url}, and its page does not name a Hatchabot version`, fix: otherFix })
    : cp.other ? { level: 'fail', text: `Something other than Hatchabot answers at ${cp.url}: its page does not name a Hatchabot version`, fix: otherFix }
    : { level: 'fail', text: `Control plane not answering at ${cp.url}${cp.error ? ` (${cp.error})` : ''}`, fix: logsFix });
  if (f.diskFreeGb !== undefined) out.push(f.diskFreeGb < 10 ? { level: f.diskFreeGb < 3 ? 'fail' : 'warn', text: `Only ${f.diskFreeGb.toFixed(1)} GB free — each agent volume grows; the image is ~2 GB`, fix: 'docker image prune; docker builder prune (never a system prune: it removes the container of every stopped or sleeping agent too); delete runtime images nothing uses (Settings → Advanced → Runtime images) and old backup sets (Settings → Backups); move backups to a NAS (HATCHABOT_BACKUP_DIR)' } : { level: 'ok', text: `${f.diskFreeGb.toFixed(0)} GB free` });
  if (!f.backups.lastSet) out.push({ level: 'warn', text: `No backup set in ${f.backups.dir} yet`, fix: `${mac ? 'launchctl start com.hatchabot.backup' : 'systemctl --user start hatchabot-backup'} (or wait for the nightly one, at about 4 in the morning); scripts/restore-drill.sh proves a set restores` });
  else if ((f.backups.ageDays ?? 0) > 2) out.push({ level: 'warn', text: `Last backup set is ${f.backups.ageDays} days old (${f.backups.lastSet})`, fix: backupLog });
  // A set can exist and still be partial: judged by its run's own record,
  // not the directory (review, 2026-09-29).
  else if (f.backups.complete === false) {
    // A volume left out while its agent's files were replaced (a restore, an
    // import, a move) is no failed archive: named apart, as the app names it,
    // and with nothing to repair when it is the only one (HB-1205).
    const failed = f.backups.failed ?? 0, replacing = f.backups.replacing ?? 0;
    const why = [failed ? `${failed} volume${failed === 1 ? '' : 's'} failed` : '', replacing ? `${replacing} left out while their files were replaced` : ''].filter(Boolean).join(', ');
    out.push({
      level: 'warn', text: `Last backup set ${f.backups.lastSet} is incomplete${why ? ` (${why})` : ' (the run did not finish)'}`,
      fix: !failed && replacing ? `Nothing to repair: the next backup takes it (${backupLog} names the agent)` : backupLog,
    });
  }
  else if (f.backups.hasDb !== false) out.push({ level: 'ok', text: `Backups: last set ${f.backups.lastSet}` });
  if (f.backups.hasDb === false) out.push({ level: 'warn', text: `Backup set ${f.backups.lastSet} has no registry`, fix: `Check the database copy in the backup's log: ${backupLog}` });
  const unread = f.backups.unreadable ?? [];
  if (unread.length) {
    out.push({
      level: 'warn',
      text: `Backup set${unread.length === 1 ? '' : 's'} ${unread.slice(0, 3).join(', ')}${unread.length > 3 ? ` and ${unread.length - 3} more` : ''} in ${f.backups.dir} could not be read${f.backups.lastSet ? `: newer than the last set read (${f.backups.lastSet})` : ''}`,
      fix: `ls -ld ${shellPath(`${f.backups.dir}/${unread[0]}`)} — one made by another user (a backup run with sudo) is theirs: sudo chown -R $(id -un) ${shellPath(`${f.backups.dir}/${unread[0]}`)}`,
    });
  }
  const kept = f.backups.keptUnlisted ?? [];
  if (kept.length) {
    const total = kept.reduce((n, k) => n + k.bytes, 0);
    const shown = kept.slice(0, 3).map((k) => `${k.set} (${sizeWords(k.bytes)}${k.volumes.length ? `: ${k.volumes.join(', ')}` : ''})`).join('; ');
    out.push({
      level: 'warn',
      text: `${kept.length === 1 ? 'A backup set is' : `${kept.length} backup sets are`} kept past HATCHABOT_BACKUP_KEEP_DAYS only for volumes no agent here has had, ${sizeWords(total)} in all: ${shown}${kept.length > 3 ? ` and ${kept.length - 3} more` : ''}. Another machine's agents, or a database not restored yet: they stay until a restored database names them, or you remove them`,
      fix: `Restore the database they belong to (README.md, "Restoring from backup"), and they go by age as usual; or remove one you do not need: rm -r ${shellPath(`${f.backups.dir}/${kept[0]!.set}`)}`,
    });
  }
  if (f.timeLimit === false) out.push({ level: 'warn', text: 'No timeout command (timeout or gtimeout): the nightly backup and the restore drill have no time limit on a Docker call that never answers', fix: 'brew install coreutils (a Mac: it adds gtimeout); on Linux, install coreutils' });
  if (f.tailscale) {
    const t = f.tailscale;
    out.push(!t.installed ? { level: 'warn', text: 'Tailscale not installed — the app is reachable on your LAN only', fix: 'docs/tailscale.md — private access from anywhere, nothing opened to the internet' }
      : t.appOnly ? { level: 'warn', text: 'Tailscale app found, but it is not signed in or its command did not answer', fix: 'Open the Tailscale app and sign in; the setup guide\'s Turn on HTTPS step does the rest' }
      : !t.up ? { level: 'warn', text: 'Tailscale installed but not connected', fix: 'sudo tailscale up (or open the Tailscale app)' }
      : t.serving && t.reachable ? { level: 'ok', text: `Tailscale up, serving ${t.url}` }
      // Another program has serve's entry at the app's port (HB-2057): a setup that works, said; Turn on would take its
      // address, so the way on is beside it.
      : t.others && !t.serving ? { level: 'ok', text: `Tailscale up${t.dns ? ` (${t.dns})` : ''}, but nothing it serves reaches Hatchabot. ${t.others}`, fix: `Run: ${t.elsewhere ?? ''}` }
      : { level: 'ok', text: `Tailscale up${t.dns ? ` (${t.dns})` : ''}${t.serving ? ' — serving, but the address did not answer yet' : ' — HTTPS not turned on (setup guide → Turn on HTTPS)'}` });
    // Pointed at the app's own port, as before 2.192.0 (HB-1239): Hatchabot moves it at each start where Tailscale lets it.
    if (t.oldPort) {
      const steps = t.repoint?.length ? t.repoint : [serveCommand(t.proxyPort ?? 8094)];
      out.push({
        level: 'warn',
        // On a Mac the listener does not yet believe serve either (docs/tailscale.md): moving it is no promise there.
        text: t.mac
          ? `Tailscale serve still sends your tailnet to port ${t.mainPort ?? 8080}, not to port ${t.proxyPort ?? 8094}, the one for it. On a Mac every device on your tailnet shares one sign-in limit at either port for now, unless Tailscale runs as your own user and your uid is in HATCHABOT_PROXY_TRUST_UIDS (docs/tailscale.md)`
          : `Tailscale serve still sends your tailnet to port ${t.mainPort ?? 8080}, not to port ${t.proxyPort ?? 8094}, the one for it: every device on your tailnet shares one sign-in limit there, so one person's wrong passwords lock the others out`,
        // The command only once the listener answers as Hatchabot: never onto one that is not open.
        fix: f.proxyListener?.ok === true
          ? `Run: ${steps.join('   then: ')}   (with sudo if Tailscale says access denied; restarting Hatchabot does it too when Tailscale lets it)`
          : f.proxyListener?.held
            ? 'First Hatchabot\'s listener for it has to open again: it is closed while Tailscale Funnel publishes it (below); then restarting Hatchabot moves serve itself'
          : f.proxyListener
            ? 'First Hatchabot\'s listener for it has to open (the next line); then restarting Hatchabot moves serve itself'
            : 'Start Hatchabot first (it does not answer: see above); at its start it moves serve itself where Tailscale lets it, and then hatchabot doctor gives the command where it does not',
      });
    }
  }
  // Without a TUN device tailscaled reaches this machine's own address on 127.0.0.1, as root: any tailnet
  // device can then open the listener for serve itself and name its own address there (the review of HB-1239).
  if (f.tailscale?.serving && f.tailscale.userspace) {
    out.push({
      level: 'warn',
      text: `Tailscale runs without a TUN device (userspace networking), so a tailnet connection to this machine's own address reaches 127.0.0.1 from tailscaled: any device on your tailnet can open Hatchabot's listener for tailscale serve, port ${f.tailscale.proxyPort ?? 8094}, itself and name its own address there`,
      fix: 'Run tailscaled with a TUN device: the tailscaled system service\'s default; in the Tailscale container, TS_USERSPACE=false with /dev/net/tun',
    });
  }
  // Serve's header is believed only from another user than Hatchabot's own (HB-1239): a Tailscale of its own user is not.
  // On a Mac, no other user's either: lsof sees only this user's programs, one after another (the review of HB-1239).
  const tu = f.tailscaleUser;
  const mine = tu?.procs.find((p) => p.uid === tu.own);
  if (tu && mine && !tu.trusted.includes(tu.own)) {
    out.push({
      level: 'warn',
      text: `Tailscale (${mine.name}) runs as your own user (uid ${tu.own}), so Hatchabot does not believe the address serve adds for each device: every device on your tailnet shares one sign-in limit`,
      fix: tu.mac
        ? `On a Mac, running Tailscale as root (the Standalone app) does not help yet: Hatchabot cannot tell there which user a connection is from when it is not yours, so it believes none. HATCHABOT_PROXY_TRUST_UIDS=${tu.own} in .env would believe this app, but also every other program of yours, an agent's container under Docker Desktop included, which could then choose its sign-in limit there`
        : `Run Tailscale as root (the tailscaled system service). Or set HATCHABOT_PROXY_TRUST_UIDS=${tu.own} in .env and restart Hatchabot; then every program of your user, an agent's container under rootless Docker included, can choose its sign-in limit there`,
    });
  } else if (tu?.mac && !mine) {
    out.push({
      level: 'warn',
      text: 'On a Mac, Hatchabot cannot yet tell which user made a connection to its listener for tailscale serve when it is not your own, so it does not believe the address serve adds for each device: every device on your tailnet shares one sign-in limit',
      fix: 'Nothing to change for now; until then one person\'s wrong passwords on your tailnet lock the others out for a while',
    });
  }
  // The listener for tailscale serve (HB-1239): Hatchabot moves serve onto it only once it is open. Held, it is open: another port
  // would leave the forward to this one and take the tailnet address away (release review B of wave 13, #1).
  if (f.proxyListener?.held && !f.publicAccess?.privateForwards?.proxy) {
    out.push({
      level: 'warn',
      text: `Hatchabot's listener for tailscale serve, 127.0.0.1:${f.proxyListener.port}, is closed: a look found Tailscale Funnel publishing it to the internet, so tailnet devices get "This address is closed while Tailscale Funnel publishes it"`,
      fix: `If tailscale funnel status still lists a forward to http://127.0.0.1:${f.proxyListener.port}, remove it; then ${heldWayBack(!f.publicAccess || lookChecks(f.publicAccess))}`,
    });
  } else if (f.proxyListener && !f.proxyListener.ok && !f.proxyListener.held) {
    const pl = f.proxyListener;
    const onIt = !!f.tailscale?.serving && !f.tailscale.oldPort;
    out.push({
      level: onIt ? 'fail' : 'warn',
      text: `Hatchabot's listener for tailscale serve, 127.0.0.1:${pl.port}, is not open${pl.other ? ' (another program answers there)' : ''}: ${onIt ? 'Tailscale serve sends your tailnet there, so your tailnet address does not answer' : 'Hatchabot leaves Tailscale serve as it is until it opens'}`,
      fix: pl.clash ? `${pl.clash} Set HATCHABOT_PROXY_PORT to a free port in .env, then restart Hatchabot`
        : `See why in the service log ("Tailscale serve was left as it is"). If another program has port ${pl.port}, set HATCHABOT_PROXY_PORT to a free port in .env, then restart Hatchabot`,
    });
  }
  if (f.swap) out.push(swapLine(f.swap));
  if (f.swap?.lastCheck) out.push(limitsCheckLine(f.swap.lastCheck));
  if (f.publicAccess) out.push(...publicAccessLines(f.publicAccess, f.proxyListener));
  return out;
}

/** Whether a look at Reach makes a pass (HB-1861): not while the switch note or the cleanup record cannot be read. */
const lookChecks = (p: NonNullable<DoctorFacts['publicAccess']>): boolean => !(p.pending && 'readErrorCode' in p.pending) && p.offHeld !== 'unreadable';
/** What opens the listener for tailscale serve again once its forward is gone (release review B of wave 13, #3). */
const heldWayBack = (looks: boolean): string => looks
  ? 'open Reach at this machine\'s own address or run hatchabot reach status: the first look that finds no forward opens it again.'
  : 'choose Retry cleanup at Reach (this machine\'s own address) or run hatchabot reach off: while the switch note or the cleanup record cannot be read, a look does not check.';

/** One line on compressed swap: the machine's state, and a warning when agents are set to swap and cannot. */
/**
 * The database's schema number against this release's (HB-0813). Newer by a
 * step that is not additive is the one a start refuses, so it is a failure
 * here too, with the same release to install.
 */
export function schemaLine(s: SchemaStanding): DoctorLine {
  if (s.kind === 'current') return { level: 'ok', text: `Database schema ${s.db} (this release's)` };
  if (s.kind === 'behind') return { level: 'ok', text: s.db ? `Database schema ${s.db}; this release's is ${s.code}, and the next start brings it up` : `Database schema not numbered yet; the next start numbers it (${s.code})` };
  const by = s.writtenBy && /^\d/.test(s.writtenBy) ? ` (written by v${s.writtenBy})` : '';
  const past = Array.from({ length: s.db - s.code }, (_, i) => s.code + 1 + i);
  if (!s.refused) return { level: 'warn', text: `Database schema ${s.db}${by} is newer than this release's ${s.code}: ${stepsText(past)} only add${past.length === 1 ? 's' : ''} to it, so this release runs, and what was added goes unused`, fix: `${schemaInstallAdvice(s)} to use it` };
  const why = s.notAdditive?.length ? `${stepsText(s.notAdditive)} changed it in a way this release cannot work with` : `nothing in it records what ${stepsText(s.unrecorded?.length ? s.unrecorded : past)} did`;
  return { level: 'fail', text: `Database schema ${s.db}${by} is newer than this release's ${s.code}, and ${why}: Hatchabot does not start on it`, fix: `${schemaInstallAdvice(s)}; or restore a backup of the database made before that upgrade (docs/troubleshooting.md)` };
}

/** Other installs' databases in the database's folder, as their marks say (HB-1151); undefined when there are none. */
export function dbSharedWith(dbPath: string): NonNullable<DoctorFacts['db']['sharedWith']> | undefined {
  const others = otherInstallsHere(dbPath);
  return others.length ? { folder: dirname(resolve(dbPath)), others } : undefined;
}

/** The database's schema standing, read without changing it; undefined when it cannot be read. */
export async function schemaFacts(dbPath: string): Promise<SchemaStanding | undefined> {
  if (!existsSync(dbPath)) return undefined;
  try {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try { return schemaStanding(db); } finally { db.close(); }
  } catch { return undefined; /* not a database, or locked: the Database line still names the file */ }
}

/** The agents' browsers: which Chromium runs, and whether it is current (HB-0677). */
export function browserLines(b: NonNullable<DoctorFacts['browsers']>): DoctorLine[] {
  const out: DoctorLine[] = [{ level: 'ok', text: `Agents' browsers: ${b.running} running · Chromium ${b.versions.join(', ') || '?'}${b.refreshed ? ` (image of ${b.refreshed})` : ''}` }];
  if (b.oldImage) out.push({ level: 'warn', text: `${b.oldImage} agent browser${b.oldImage > 1 ? 's run' : ' runs'} an older image than this release's`, fix: 'Hatchabot replaces it within a minute while its agent runs; if it stays, the Setup log says why ("its browser did not start").' });
  if (b.refreshedDays !== undefined && b.refreshedDays > 30) out.push({ level: 'warn', text: `The agents' browser image is from ${b.refreshed}, ${b.refreshedDays} days ago: its Chromium misses the security fixes since`, fix: 'hatchabot upgrade — each release carries a Chromium at most 14 days old' });
  return out;
}

/**
 * The agents' network's name when agents can reach each other on it, or undefined. Hatchabot makes it with traffic
 * between containers off, and takes one that is there as it is: made by hand (the playbook used to say to, after a
 * prune), it has Docker's own default, which is on (HB-2131).
 */
export function openAgentNetwork(docker: (args: string[]) => string | undefined, name: string): string | undefined {
  const between = docker(['network', 'inspect', '--format', '{{index .Options "com.docker.network.bridge.enable_icc"}}', name]);
  return between === undefined || between === 'false' ? undefined : name; // undefined: not there (made as it is needed), or not read
}

/**
 * This install's running browsers (by its prefix label; one from before the
 * label, by its agent's name), and the Chromium of one per image: `chromium
 * --version` once per image, not once per browser.
 */
export function browserFacts(docker: (args: string[]) => string | undefined, prefix: string, now = Date.now(), img = browserImage()): DoctorFacts['browsers'] {
  const ps = docker(['ps', '--filter', 'label=hatchabot.role=browser', '--format', '{{.Names}}|{{.Image}}|{{ .Label "hatchabot.browser-prefix" }}']);
  const rows = (ps ?? '').split('\n').filter(Boolean).map((l) => l.split('|'))
    .filter(([name = '', , p = '']) => p === prefix || ((!p || p === '<no value>') && name.startsWith(`${prefix}-`)));
  const byImage = new Map<string, string>();
  for (const [name = '', image = ''] of rows) if (!byImage.has(image)) byImage.set(image, name);
  const versions = [...new Set([...byImage.values()].map((name) => /(\d+\.\d+\.\d+\.\d+)/.exec(docker(['exec', name, 'chromium', '--version']) ?? '')?.[1]).filter((v): v is string => !!v))];
  const refreshed = browserRefreshDate(img.dockerfile);
  const refreshedDays = refreshed ? Math.floor((now - Date.parse(`${refreshed}T00:00:00Z`)) / 86_400_000) : undefined;
  return { running: rows.length, versions, oldImage: rows.filter(([, image]) => image !== img.image).length, refreshed, refreshedDays };
}

export function swapLine(sw: NonNullable<DoctorFacts['swap']>): DoctorLine {
  const n = sw.agentsWithAllowance;
  const who = n === undefined ? '' : ` · ${n} agent${n === 1 ? ' has' : 's have'} a swap allowance${sw.containersWithSwap !== undefined ? ` (${sw.containersWithSwap} container${sw.containersWithSwap === 1 ? '' : 's'} running with swap)` : ''}${sw.fleet !== 'off' ? `; machine setting ${sw.fleet}` : ''}`;
  if (sw.state.compressed) return { level: 'ok', text: `Compressed swap: ${describeCompressedSwap(sw.state)}${who}` };
  const wanted = (n ?? 0) > 0 || sw.fleet !== 'off';
  if (wanted) return { level: 'warn', text: `Agents are set to use compressed swap${who}, but this machine has none, so they run without swap: ${sw.state.why ?? sw.state.kind}`, fix: COMPRESSED_SWAP_FIX };
  if (sw.state.kind === 'unknown') return { level: 'ok', text: 'Compressed swap: could not be read (agents run without swap)' };
  return { level: 'ok', text: `Compressed swap: none — agents run without swap (optional: ${COMPRESSED_SWAP_FIX}, then Settings → Hosts → Defaults → Compressed swap per agent)` };
}

/**
 * The app's last limits check. A systemd reload resets a container's
 * memory.swap.max to "max" behind docker's back (docker's systemd driver
 * leaves a zero swap limit out of systemd's record); the app finds and
 * restores those every ten minutes, and says here how many it found.
 */
export function limitsCheckLine(c: LimitsCheckSummary): DoctorLine {
  const when = localTime(c.at, { zone: true }); // it goes into a problem report too, read in another zone
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const uncovered = c.notCovered ? `; ${n(c.notCovered, 'running agent', 'running agents')} on a runner whose cgroup could not be read (docker's record only)` : '';
  // Agents it could not read at all were not checked: never "none drifted" for them (HB-1106).
  const unread = c.unread ? `; the limits of ${n(c.unread, 'agent', 'agents')} could not be read, so ${c.unread === 1 ? 'it was' : 'they were'} not checked` : '';
  const unreadFix = 'Is the runner they are on up, and its Docker answering? The app reads them again every ten minutes';
  // Not checked for a normal reason: said, never a warning.
  const aside = [
    c.away ? `${n(c.away, 'agent', 'agents')} on a machine that is not answering (asleep or offline)` : '',
    c.noContainer ? `${n(c.noContainer, 'stopped agent', 'stopped agents')} with no container yet (made when it starts)` : '',
  ].filter(Boolean);
  const notNow = aside.length ? `; not checked now: ${aside.join(', ')}` : '';
  if (c.failed) return { level: 'warn', text: `Limits check ${when}: ${n(c.failed, 'agent\'s', 'agents\'')} memory or swap limits had drifted and could NOT be restored${uncovered}${unread}${notNow}`, fix: 'hatchabot events <agent> (runtime.swap_reassert_failed); a rebuild makes the container anew' };
  if (c.cgroupDrifted) return { level: 'warn', text: `Limits check ${when}: ${n(c.cgroupDrifted, 'agent\'s', 'agents\'')} swap limits had drifted (systemd reload) and were restored${c.reasserted > c.cgroupDrifted ? `, ${c.reasserted - c.cgroupDrifted} more brought up to date` : ''}${uncovered}${unread}${notNow}`, fix: c.unread ? unreadFix : 'Nothing to do: the app checks every ten minutes. A reload (snap refresh, package upgrade) causes it; docker\'s systemd driver leaves a zero swap limit out of systemd\'s record' };
  if (c.unread) return { level: 'warn', text: `Limits check ${when}: ${n(c.checked, 'agent', 'agents')} checked${c.reasserted ? `, ${c.reasserted} brought up to date` : c.checked ? ', none drifted' : ''}${uncovered}${unread}${notNow}`, fix: unreadFix };
  return { level: 'ok', text: `Limits check ${when}: ${n(c.checked, 'agent', 'agents')} checked${c.reasserted ? `, ${c.reasserted} brought up to date` : c.checked || !aside.length ? ', none drifted' : ''}${uncovered}${notNow}` };
}

/** The machine's swap and who is set to use it; best-effort, never throws. */
export async function swapFacts(env: Record<string, string>, dbPath: string, prefix: string, dockerOk: boolean, dockerEnv: NodeJS.ProcessEnv = serviceDockerEnv(env)): Promise<DoctorFacts['swap']> {
  let out: string | undefined;
  if (process.platform === 'linux') out = sh('sh', ['-c', SWAP_PROBE_SCRIPT]);
  else if (dockerOk) out = sh('docker', ['run', '--rm', '--network', 'none', 'alpine', 'sh', '-c', SWAP_PROBE_SCRIPT], 60_000, dockerEnv);
  const state = parseSwapProbe(out);
  // The service's setting, from its .env: the shell's is not the service's.
  const fb = parseSwapAllowance(readSetting('HATCHABOT_AGENT_SWAP', env) ?? '');
  const fleet = fb ? formatSwapAllowance(fb) : 'off';
  let agentsWithAllowance: number | undefined;
  if (existsSync(dbPath)) {
    try {
      const { default: Database } = await import('better-sqlite3');
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        const classes = new Map((db.prepare('SELECT id, memory_cap, swap_allowance FROM agent_classes').all() as Array<{ id: string; memory_cap: string | null; swap_allowance: string | null }>).map((c) => [c.id, c]));
        const rows = db.prepare(`SELECT memory_cap, swap_allowance, class_id FROM agents WHERE state NOT IN ('DELETED', 'ARCHIVED')`).all() as Array<{ memory_cap: string | null; swap_allowance: string | null; class_id: string | null }>;
        agentsWithAllowance = rows.filter((r) => {
          const c = r.class_id ? classes.get(r.class_id) : undefined;
          return effectiveSwapAllowance({ memoryCap: r.memory_cap ?? undefined, swapAllowance: r.swap_allowance ?? undefined }, c ? { memoryCap: c.memory_cap ?? undefined, swapAllowance: c.swap_allowance ?? undefined } : undefined, env as NodeJS.ProcessEnv) > 0;
        }).length;
      } finally { db.close(); }
    } catch { /* an older database (no swap columns yet) or unreadable: not counted */ }
  }
  let containersWithSwap: number | undefined;
  if (dockerOk) {
    const names = (sh('docker', ['ps', '-a', '--format', '{{.Names}}'], 8000, dockerEnv) ?? '').split('\n').filter((n) => (n.startsWith(`${prefix}-`) || n.startsWith('agentclaw-')) && !/-(vx|io|fs)-[0-9a-f]{12}$/.test(n) && !/-(embedder|embed-door)$|-doorman-/.test(n));
    if (names.length) {
      const ins = sh('docker', ['inspect', '--format', '{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}|{{.State.Running}}', ...names], 8000, dockerEnv);
      // Running ones: a stopped container is given its limits again when it starts.
      if (ins !== undefined) containersWithSwap = ins.split('\n').filter((l) => { const [m, w, r] = l.split('|'); return r === 'true' && !!Number(m) && (Number(w) < 0 || Number(w) > Number(m)); }).length;
    } else containersWithSwap = 0;
  }
  let lastCheck: LimitsCheckSummary | undefined;
  try { lastCheck = JSON.parse(readFileSync(join(dirname(dbPath), 'limits-check.json'), 'utf8')) as LimitsCheckSummary; } catch { /* the app has not run one yet */ }
  return { state, fleet, agentsWithAllowance, containersWithSwap, ...(lastCheck && typeof lastCheck.at === 'string' ? { lastCheck } : {}) };
}

/**
 * Public access. Off: one line (and a failure only if Funnel is publishing
 * something anyway). On: a line per safeguard, and every one that is off is
 * a FAILURE: the public address answers 503 until it is fixed.
 */
export function publicAccessLines(p: NonNullable<DoctorFacts['publicAccess']>, listener?: DoctorFacts['proxyListener']): DoctorLine[] {
  const out: DoctorLine[] = [];
  const off = p.safeguards.filter((c) => !c.ok);
  if (p.funnel?.toPrivatePort) {
    const to = p.privateForwards;
    // The app's own port is never held closed: it is the owner's way in (HB-1861).
    if (!to?.proxy || to.main) out.push({ level: 'fail', text: 'Tailscale Funnel publishes the PRIVATE port to the internet: visitors there are treated as this machine, with none of the public safeguards', fix: `${p.privateFunnelAdvice ?? PRIVATE_FUNNEL_FIX}${to ? ' Until it is gone, stop Hatchabot: it never closes its own port, your way in.' : ''}` });
    const proxy = to?.proxy;
    // A forward to it no command can remove (a foreground session, a node name the CLI cannot select) gets the advice for it, not a command.
    const advice = proxy?.advice;
    const remove = proxy?.commands.length ? proxy.commands.join(' and ') : 'its own tailscale funnel … off (tailscale funnel status shows it)';
    const restore = proxy?.serveRestore ? ` Then put the tailnet address back with ${proxy.serveRestore}: removing Funnel's handler on 443 may take serve with it.` : '';
    // What the listener itself answered beats the guess from a pending switch (release review B of wave 13, #1).
    const held = listener?.held || (listener?.ok ? false : proxy?.held);
    if (proxy) out.push(held
      ? { level: 'fail', text: `Tailscale Funnel publishes the listener for tailscale serve (127.0.0.1:${proxy.port}) to the internet: Hatchabot holds it closed while the forward is there, so tailnet devices get "This address is closed while Tailscale Funnel publishes it". A restart first removes the forward when it can, and is refused while one it cannot remove is there (on 443, a foreground session, a node name the CLI cannot select)`, fix: `${advice ? `${advice} Once it is gone,` : `Remove the forward with ${remove}, then`} ${heldWayBack(lookChecks(p))}${restore}` }
      : { level: 'fail', text: `Tailscale Funnel publishes the listener for tailscale serve (127.0.0.1:${proxy.port}) to the internet, and that listener is serving it: visitors from the internet count as your tailnet devices`, fix: `${advice ? `${advice} Meanwhile run hatchabot reach off: it closes that listener until the forward is gone.` : `Run hatchabot reach off: it removes the forward, or closes that listener until the forward is gone and names the command (${remove}).`}${restore}` });
  }
  const settings: DoctorLine[] = [];
  if (p.forAllIgnored !== undefined) {
    settings.push({ level: 'warn', text: `HATCHABOT_PUBLIC_SECOND_FACTOR_FOR_ALL=${p.forAllIgnored} is ignored: at the public address a second factor is required of everyone who signs in with a password, and this setting cannot switch that off`, fix: 'Remove the line from .env. To let chat-only guests in without one (and nobody else): Settings → You → Reach it from anywhere' });
  }
  if (p.guestsExempt) {
    settings.push({ level: 'warn', text: 'Chat-only guests use the public address without a second factor (HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR=1): a guest\'s password alone opens their chats from the internet', fix: 'Your choice; to undo it: Settings → You → Reach it from anywhere' });
  }
  const pending = p.pending;
  const pendingUnreadable = pending && 'readErrorCode' in pending;
  if (pendingUnreadable) {
    settings.push({ level: 'fail', text: `Could not read the pending public switch marker (${pending.readErrorCode})`, fix: 'Check the contents and permissions of the pending-switch file beside the settings file, then run hatchabot reach off.' });
  } else if (pending) {
    settings.push(pending.stale
      ? { level: 'fail', text: `Turning public access on began${pending.at ? ` at ${pending.at}` : ''} and never finished (the process stopped part-way)`, fix: 'Run hatchabot reach off to finish cleanup.' }
      : { level: 'warn', text: 'A public switch began recently. If it has stopped, run hatchabot reach off.' });
  }
  if (p.offHeld === 'unreadable') {
    settings.push({ level: 'fail', text: 'Turning public access off has not finished, and its record in the database cannot be read: Hatchabot keeps the public listener closed and refuses to turn it on', fix: `Inspect tailscale funnel status. Verify the node name, session and upstream address of each forward to the public listener on port ${p.port} or to a private listener on any published port. Ask the Tailscale administrator to resolve any ambiguous entry. Confirm those forwards are gone. Then stop Hatchabot, delete the record (sqlite3 data/hatchabot.sqlite "DELETE FROM public_cleanup", or the database HATCHABOT_DB names) and start it again.` });
  } else if (p.offHeld) {
    settings.push({ level: 'fail', text: 'Turning public access off has not finished: Hatchabot keeps the public listener closed until hatchabot reach off completes', fix: 'Run hatchabot reach off: its answer names the step that stops it. If the settings file is missing, create an empty one first.' });
  }
  if (p.offUnkept && 'readErrorCode' in p.offUnkept) {
    settings.push({ level: 'warn', text: `Cannot check the database folder for a held-Off mark (${p.offUnkept.readErrorCode}).`, fix: 'Restore read access to the database folder, then check Reach settings at the private address.' });
  } else if (p.offUnkept && !p.funnel) {
    // The way out when Tailscale is gone (design S99 §3.6): purged, it is not on the machine, and the start goes ahead and lets go
    // of the marks once the settings read back off. Deleting a mark while tailscaled is only stopped is not safe: it keeps its Funnel
    // settings and restores them when it starts.
    settings.push({ level: 'fail', text: 'A held-Off mark keeps public access off. Hatchabot cannot verify the Funnel configuration at startup.', fix: 'Restore access to tailscale funnel status --json, then restart Hatchabot. Do not delete a mark while Tailscale is only stopped: tailscaled keeps its Funnel settings and restores them when it starts. If you removed Tailscale, remove what it left as well, so that none of /var/lib/tailscale, /var/snap/tailscale, /Library/Tailscale or the Tailscale app is left (on Debian or Ubuntu, sudo apt purge tailscale does it): the next start then finds no Tailscale and goes ahead. The marks are the files beside the database whose names contain .public-off-unkept.; a start lets go of them once the saved settings read back off.' });
  } else if (p.heldPrivateForward && !p.funnel?.toPrivatePort) {
    settings.push({ level: 'fail', text: 'Held-Off startup cannot rule out a Funnel forward to a private listener.', fix: p.privateFunnelAdvice ?? PRIVATE_FUNNEL_FIX });
  } else if (p.offUnkept && !pending && !p.offHeld && !p.funnel?.toPrivatePort) {
    const { pid } = p.offUnkept;
    settings.push(p.offUnkept.running
      ? { level: 'fail', text: `A held-Off mark names process ${pid}. That PID is in use and may have been reassigned. Public access is held off.`, fix: 'Free space and check Reach at the private address. If cleanup is incomplete, run hatchabot reach off. If Reach reports a stopped holder, choose Turn on public access when you want it back.' }
      : { level: 'warn', text: `Hatchabot (process ${pid}) stopped before it could finish turning public access off. Its mark keeps the public listener closed across restarts.`, fix: 'To restore public access, free space, then choose Turn on public access in Reach settings at the private address, or run hatchabot reach on.' });
  }
  if (!p.on && (!p.offUnkept || 'pid' in p.offUnkept) && (!pending || pending.stale)) {
    if (p.funnel?.toPublicPort) out.push(p.publicPortOther
      ? { level: 'warn', text: `Tailscale Funnel publishes another program that listens on Hatchabot's public port (127.0.0.1:${p.port}): Hatchabot leaves that forward alone.`, fix: `If you did not publish it yourself, remove it with ${p.publicPortOther.length ? p.publicPortOther.join(' and ') : 'its own tailscale funnel … off (tailscale funnel status shows it)'}. To turn public access on while it runs, choose another HATCHABOT_PUBLIC_PORT.` }
      : { level: 'warn', text: 'Tailscale Funnel still points at the closed public listener.', fix: 'hatchabot reach off' });
  }
  if (pending || p.offHeld || p.offUnkept) return [...out, ...settings];
  if (!p.on) {
    out.push({ level: 'ok', text: `Public access: off (private only)${off.length ? ` — not ready to turn on: ${off.map((c) => c.title).join('; ')}` : ' — every safeguard is in place'}` });
    out.push(...settings);
    return out;
  }
  if (p.unknownProvider) {
    out.push({ level: 'fail', text: `HATCHABOT_PUBLIC_ACCESS=${p.unknownProvider} is not a known provider: nothing is served publicly`, fix: 'Set it to funnel, or remove it (hatchabot reach off)' });
  }
  out.push(off.length
    ? { level: 'fail', text: `Public access is ON${p.url ? ` at ${p.url}` : ''}, but ${off.length} safeguard${off.length === 1 ? ' is' : 's are'} off: the public address answers 503`, fix: 'Fix each line below, or: hatchabot reach off' }
    : { level: 'ok', text: `Public access is ON${p.url ? ` at ${p.url}` : ''}. Check the listener with hatchabot reach status.` });
  for (const c of p.safeguards) {
    out.push({ level: c.ok ? 'ok' : 'fail', text: `  ${c.letter}. ${c.title}${c.builtIn ? ' (built in)' : ''}: ${c.detail}`, ...(c.ok || !c.fix ? {} : { fix: c.fix }) });
  }
  if (p.funnel && !p.funnel.toPublicPort) {
    // An Off nothing could keep leaves the setting on and Funnel off; the service refuses On meanwhile (HB-1722).
    out.push({ level: 'warn', text: `Public access is on, but Tailscale Funnel is not pointed at the public listener (port ${p.port}): nobody can reach it`, fix: 'hatchabot reach on; or, if Off answered "Nothing could keep this decision", free space and run hatchabot reach off' });
  }
  if (p.beside) out.push({ level: 'warn', text: p.beside.what, fix: p.beside.fix });
  out.push(...settings);
  return out;
}

/** The public-access facts, from .env, the database (read-only) and the machine. */
export async function publicAccessFacts(env: Record<string, string>, dbPath: string, mainPort: number, probe: {
  autoUpgrade?: typeof autoUpgradeStatus; funnel?: typeof funnelStatus;
  /** Who answers at the public listener's address while public access is off (probeListener: never a connect under a test runner). */
  listener?: ListenerProbe;
  /** The .env the service reads (the note of an unfinished switch sits beside it). */
  envPath?: string;
} = {}): Promise<NonNullable<DoctorFacts['publicAccess']>> {
  // The service's settings, from its .env: the shell's are not the service's.
  const cfg = publicConfig(env as NodeJS.ProcessEnv);
  const authMode = (env.HATCHABOT_AUTH ?? 'password').toLowerCase();
  let admins: ReturnType<typeof adminAccounts> = [];
  let offHeld: 'held' | 'unreadable' | undefined;
  if (existsSync(dbPath)) {
    try {
      const { default: Database } = await import('better-sqlite3');
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        // Content it cannot read is held too; a database from before HB-1707 has no such table, and holds nothing.
        try { offHeld = readCleanupRecord(new PublicCleanupStore(db)) ? 'held' : undefined; }
        catch (err) { offHeld = (err as NodeJS.ErrnoException).code === 'EINVAL' ? 'unreadable' : undefined; }
        admins = adminAccounts(db, authMode);
      } finally { db.close(); }
    } catch { /* unreadable: nobody is known to have a second factor, which fails the safeguard */ }
  }
  // A previous service's mark survives restarts, even with the saved setting off.
  let offUnkept: NonNullable<DoctorFacts['publicAccess']>['offUnkept'];
  try {
    const marks = unkeptOffHolders(dbPath);
    offUnkept = marks.find(m => !m.running) ?? marks[0];
  } catch (err) {
    const code = switchErrorCode(err);
    if (code !== 'ENOENT') offUnkept = { readErrorCode: code };
  }
  // The listener tailscale serve is pointed at is private too (HB-1239).
  const proxy = proxyPort(env as NodeJS.ProcessEnv);
  const ops = opsPort(env);
  const embed = envSettings.embedPort.read(env);
  const mainBinding = { port: mainPort, address: readSetting('HATCHABOT_BIND', env as NodeJS.ProcessEnv) };
  const proxyBinding = { port: proxy, address: '127.0.0.1' };
  const appBindings = [mainBinding, proxyBinding];
  const bindings = [...appBindings, { port: ops, address: readSetting('HATCHABOT_OPS_BIND', env as NodeJS.ProcessEnv) },
    { port: embed, address: envSettings.embedBind.read(env as NodeJS.ProcessEnv) ?? undefined, container: true }];
  const fs = await (probe.funnel ?? funnelStatus)(bindings).catch(() => ({ readable: false, entries: [], privateAdvice: undefined }));
  const funnel = fs.readable ? { toPublicPort: fs.entries.some((e) => targetsPort(e, cfg.port)), toPrivatePort: fs.entries.some((e) => mayReachPrivateListener(e, appBindings)) } : undefined;
  // The service owns Funnel changes under its switch lock. The doctor only observes.
  let verifyPrivate = !!offUnkept || !!offHeld;
  // A switch pending (a note, one that cannot be read, or a cleanup record): each look makes a pass, which holds
  // the listener for tailscale serve while a forward to it is there. A mark alone makes none (HB-1861).
  let passPending = !!offHeld;
  let pending: NonNullable<DoctorFacts['publicAccess']>['pending'];
  try {
    const intent = readPublicIntent(probe.envPath ?? envFilePath());
    verifyPrivate ||= !!intent?.verifyPrivate;
    passPending ||= !!intent;
    if (intent) pending = { at: typeof intent.at === 'string' ? intent.at : undefined, stale: publicIntentIsStale(intent) };
  } catch (error) {
    verifyPrivate = true;
    passPending = true;
    pending = { readErrorCode: switchErrorCode(error) };
  }
  const heldPrivateForward = verifyPrivate && (!fs.readable || fs.entries.some(e => mayReachPrivateListener(e, bindings)));
  // The app's own port and the listener for tailscale serve, told apart, by the rule the switch holds that listener by (HB-1861).
  const toServe = funnel?.toPrivatePort ? forwardsToServe(fs.entries, proxy) : [];
  // The advice for a forward no command removes, asked of the forwards to that listener alone: another private one's is not its.
  const serveAdvice = toServe.length && fs.privateAdvice ? (await (probe.funnel ?? funnelStatus)([proxyBinding]).catch(() => undefined))?.privateAdvice : undefined;
  const privateForwards = funnel?.toPrivatePort ? { main: fs.entries.some(e => mayReachPrivateListener(e, [mainBinding])),
    ...(toServe.length ? { proxy: { port: proxy, commands: [...new Set(toServe.map(handlerOffCommand))], held: passPending,
      ...(serveAdvice ? { advice: serveAdvice } : {}), ...(toServe.some(h => h.port === 443) ? { serveRestore: serveCommand(proxy) } : {}) } } : {}) } : undefined;
  const on = cfg.on && !offUnkept;
  // Off, and Funnel still points at the public port: a leftover, or another program's own forward if one answers there (HB-1862).
  const publicPortOther = !on && !!funnel?.toPublicPort
    && await (probe.listener ?? probeListener)('127.0.0.1', cfg.port).catch(() => 'unknown') === 'answered'
    ? [...new Set(fs.entries.flatMap((e) => handlersTo(e, cfg.port)).map(handlerOffCommand))] : undefined;
  const publicHost = hostOf(cfg.url) ?? hostOf(env.HATCHABOT_PUBLIC_URL);
  const safeguards = evaluateSafeguards({
    authMode,
    managed: !!envSettings.managedBy.read(env),
    admins,
    invitedOnly: cfg.invitedOnly,
    ownerHeader: env.HATCHABOT_ALLOW_OWNER_HEADER === '1',
    ports: { main: mainPort, public: cfg.port, ops, embed, proxy },
    autoUpgrade: await (probe.autoUpgrade ?? autoUpgradeStatus)().catch(() => ({ ok: false, why: 'Automatic upgrades could not be checked.' })),
    funnelOnPrivatePort: funnel?.toPrivatePort, privateFunnelAdvice: fs.privateAdvice,
    publicOn: on,
    loginFailLimit: Number(env.HATCHABOT_LOGIN_FAILS_PER_WINDOW ?? 10),
    publicHost,
    guestsExempt: cfg.guestsWithoutSecondFactor,
  });
  return {
    on, unknownProvider: cfg.unknownProvider, url: cfg.url, port: cfg.port, safeguards, funnel, heldPrivateForward, privateFunnelAdvice: fs.privateAdvice,
    ...(privateForwards ? { privateForwards } : {}),
    ...(publicPortOther ? { publicPortOther } : {}),
    ...(on ? { beside: besideWords(publishedBeside(fs.entries, cfg, bindings)) } : {}),
    ...(cfg.guestsWithoutSecondFactor ? { guestsExempt: true } : {}),
    ...(cfg.forAllIgnored !== undefined ? { forAllIgnored: cfg.forAllIgnored } : {}),
    ...(pending ? { pending } : {}), ...(offHeld ? { offHeld } : {}), ...(offUnkept ? { offUnkept } : {}),
  };
}

/** a is older than b, as release tags: v2.35.0-beta.1 comes before v2.35.0 (as upgrade.sh's vernewer). */
export function releaseBehind(a: string, b: string): boolean {
  const parts = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)(-.*)?$/.exec(v);
  const [x, y] = [parts(a), parts(b)];
  if (!x || !y) return false;
  for (const i of [1, 2, 3]) if (x[i] !== y[i]) return Number(x[i]) < Number(y[i]);
  return !!x[4] && !y[4];
}

/** The channel chosen last for this install (data/channel, else the user's file from before v2.169.0), as upgrade.sh reads it. */
function rememberedChannel(dir: string, home: string): string {
  for (const f of [join(dir, 'data', 'channel'), join(home, '.config', 'hatchabot', 'channel')]) {
    try { const v = readFileSync(f, 'utf8').replace(/\s/g, ''); if (v) return v; } catch { /* not there */ }
  }
  return 'stable';
}

/** Git facts about this checkout. Offline: it reads the tags and channels file already
 *  fetched, so "behind" means "behind what the channel names, as far as this machine has seen". */
export function checkoutFacts(dir = process.cwd(), home = homedir()): DoctorFacts['checkout'] {
  const git = (...args: string[]) => sh('git', ['-C', dir, ...args]);
  const remembered = rememberedChannel(dir, home);
  const pinned = /^v[0-9]/.test(remembered) ? remembered : undefined;
  const channel = pinned ? undefined : remembered;
  const onChannel = { ...(channel ? { channel } : {}), ...(pinned ? { pinned } : {}) };
  if (!git('rev-parse', '--git-dir')) {
    // A bundle install (install.sh) has no clone: its release is in BUNDLE.json, and it cannot be "dirty".
    try {
      const b = JSON.parse(readFileSync(join(dir, 'BUNDLE.json'), 'utf8')) as { tag?: unknown };
      if (typeof b.tag === 'string' && /^v\d/.test(b.tag)) return { tag: b.tag, dirty: [], ...onChannel };
    } catch { /* not a bundle either */ }
    return undefined;
  }
  const tag = git('describe', '--tags', '--exact-match')?.trim() || undefined;
  // As release-target.sh resolves it: stable and beta from channels.json on main,
  // latest (and a beta not named) the newest tag that is no prerelease.
  const newest = () => git('tag', '-l', 'v[0-9]*', '--sort=-v:refname')?.split('\n').map((t) => t.trim()).find((t) => t && !/-(rc|beta|alpha)/.test(t));
  let channelTarget: string | undefined;
  if (channel === 'latest') channelTarget = newest();
  else if (channel === 'stable' || channel === 'beta') {
    try {
      const named = (JSON.parse(git('show', 'origin/main:channels.json') ?? '{}') as Record<string, unknown>)[channel];
      channelTarget = typeof named === 'string' && /^v\d/.test(named) ? named : channel === 'beta' ? newest() : undefined;
    } catch { /* no channels file seen yet: nothing to compare with */ }
  }
  // Porcelain lines are "XY path", but the captured output is trimmed, so the
  // first line may have lost its leading space — strip the status flags by
  // shape, not by a fixed width (that ate a character off the filename).
  const lines = (git('status', '--porcelain') ?? '').split('\n').filter((l) => l.trim());
  const dirty = lines.map((l) => l.replace(/^\s*[A-Z?!ADMRCU ]{1,2}\s+/, '').trim()).filter(Boolean);
  if (!dirty.length) return { tag, ...onChannel, ...(channelTarget ? { channelTarget } : {}), dirty };
  // By their own names, as a command needs them: the lines above quote one with a space in it.
  const strays = lines.some((l) => l.startsWith('??')) ? (git('ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '-z') ?? '').split('\0').filter(Boolean) : [];
  return { tag, ...onChannel, ...(channelTarget ? { channelTarget } : {}), dirty, dir, strays, edited: lines.some((l) => !l.startsWith('??')) };
}

function sh(cmd: string, args: string[], timeout = 8000, env?: NodeJS.ProcessEnv): string | undefined {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'], env: env ?? serviceEnvironment() }).trim(); } catch { return undefined; }
}

/**
 * The environment the service's docker client runs with: this shell's, less
 * its own DOCKER_* settings, with the .env's (DOCKER_HOST, DOCKER_CONTEXT,
 * the TLS ones). The service never sees the shell's, so a DOCKER_CONTEXT or
 * DOCKER_TLS_VERIFY set only in the shell steered doctor to another daemon
 * (HB-0550).
 */
export function serviceDockerEnv(env: Record<string, string>, base: NodeJS.ProcessEnv = serviceEnvironment()): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith('DOCKER_')) out[k] = v;
  for (const [k, v] of Object.entries(env)) if (k.startsWith('DOCKER_')) out[k] = v;
  return out;
}

/**
 * What scripts/build-runtime-image.sh reads from its environment to build
 * something other than this release's image: a shell's own are dropped from
 * a restore (test/doctor.test.ts holds the list to the script).
 */
export const BUILD_KNOBS = ['BAKED_PLUGINS', 'BUILD_LOCAL', 'CHANNEL_PLUGIN_VERSION', 'DRYRUN', 'EMBED_ENGINE', 'EXTRA_PACKAGES',
  'HATCHABOT_IMAGE_REGISTRY', 'HATCHABOT_IMAGE_REPO', 'IMAGE_TAG', 'LLAMA_CPP_PROVIDER_VERSION', 'NODE_IMAGE', 'NO_LATEST',
  'OPENCLAW_VERSION', 'PLUGIN_INSTALL', 'RUNS_AS'] as const;

/** Called in the install directory, just like gatherFacts. Never print the service's Docker credentials. */
export function repairRuntimeImage(image: string, settings: Record<string, string>): boolean {
  if (image !== envSettings.image.read(settings)) throw new Error('The configured runtime image changed. Rerun hatchabot doctor.');
  const { env } = serviceContextEnv(serviceDockerEnv(settings), settings.HATCHABOT_DB ?? defaultDbPath());
  const run = (cmd: string, args: string[], childEnv: NodeJS.ProcessEnv = env) => spawnSync(cmd, args, { env: childEnv, stdio: 'inherit' }).status === 0;
  // There after all (doctor's look timed out, or the flag was run again):
  // nothing is fetched, so a newer :latest or a pinned tag agents run on is
  // never replaced (review of the v2.210.0 release review's fix).
  if (spawnSync('docker', ['image', 'inspect', '--', image], { env, stdio: 'ignore' }).status === 0) {
    console.log(`${image} is already on the service's Docker: nothing to restore.`);
    return true;
  }
  const version = image.startsWith('hatchabot-runtime:') ? image.slice('hatchabot-runtime:'.length) : '';
  const standard = image === 'hatchabot-runtime' || image === envSettings.image.default;
  const builtTag = buildRelease(version) && isPublishedRelease(version);
  if (standard || builtTag) {
    // What setup-host.sh runs, straight to Docker (release review, v2.210.0):
    // the default is this release's pinned OpenClaw, never npm's newest, and a
    // version tag is that version alone, :latest left where it is. The
    // service's build route is not asked: it refuses a tag an agent pins.
    const build: NodeJS.ProcessEnv = { ...env, HATCHABOT_IMAGE: image };
    for (const knob of BUILD_KNOBS) delete build[knob];
    if (settings.HATCHABOT_IMAGE_REGISTRY) build.HATCHABOT_IMAGE_REGISTRY = settings.HATCHABOT_IMAGE_REGISTRY;
    if (builtTag) Object.assign(build, { OPENCLAW_VERSION: version, NO_LATEST: '1' });
    if (!run('bash', ['scripts/build-runtime-image.sh'], build)) return false;
  } else if (!run('docker', ['pull', '--', image])) return false;
  return run('docker', ['image', 'inspect', '--', image]);
}

/**
 * Where this machine's service listens, from its .env as the service and
 * restart.sh read it: https with HATCHABOT_TLS_CERT, PORT, and the
 * HATCHABOT_BIND address when that is one host. Doctor asked
 * http://localhost:8080 whatever these said (HB-0549). The same rules as
 * scripts/restart.sh's probe (its LISTENER): test/doctorServiceTargets.test.ts
 * runs those lines and compares.
 */
export function serviceUrl(env: Record<string, string | undefined>): string {
  const scheme = env.HATCHABOT_TLS_CERT ? 'https' : 'http';
  const bind = (env.HATCHABOT_BIND ?? '').trim();
  // A zone's % goes in as %25 (RFC 6874), as restart.sh writes it for curl (HB-1378).
  const host = ['', '0.0.0.0', '::', '[::]', 'localhost', '127.0.0.1'].includes(bind) ? 'localhost'
    : bind.startsWith('[') ? bind : bind.includes(':') ? `[${bind.replace(/%/g, '%25')}]` : bind;
  return `${scheme}://${host}:${servicePort(env)}`;
}

/** The port the service listens on, as the server reads it from its .env. */
export function servicePort(env: Record<string, string | undefined>): number {
  return envSettings.appPort.read(env);
}

/** This machine's own names and addresses: loopback, its interfaces, its host name. */
function thisMachine(): Set<string> {
  const own = new Set(['localhost', '0.0.0.0', '::', '::1', hostname().toLowerCase()]);
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) own.add(a.address.toLowerCase());
  return own;
}

/** How long doctorTarget waits for a saved host name to resolve. */
export const TARGET_LOOKUP_MS = 1500;

const lookupAll = (host: string): Promise<string[]> => dnsLookup(host, { all: true }).then((l) => l.map((a) => a.address));

/** Every address a name resolves to, or none when it does not within `ms`. */
export async function addressesOf(host: string, ms = TARGET_LOOKUP_MS, look: (host: string) => Promise<string[]> = lookupAll): Promise<string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string[]>((r) => { timer = setTimeout(() => r([]), ms); timer.unref?.(); });
  try {
    return await Promise.race([look(host), late]);
  } catch { return []; } finally { clearTimeout(timer); }
}

/** The address a name resolves to first, as Node's listen (and Fastify's, for a name other than localhost) takes it. */
const lookupFirst = (host: string): Promise<string[]> => dnsLookup(host).then((a) => [a.address]);

/**
 * The addresses the service's listener holds, from its .env (HB-2057), as
 * the service opens them: HATCHABOT_BIND when it is an IP address, both
 * loopbacks for localhost, and for another host name the address it resolves
 * to first (the setup guide reads the same from the running listener). Unset
 * (0.0.0.0 or 127.0.0.1, either of which takes 127.0.0.1), or a name that
 * does not resolve (the service could not have opened it either): not known,
 * and serve's loopback entries count as before.
 */
export async function boundAddresses(env: Record<string, string | undefined>, port: number, look: (host: string) => Promise<string[]> = lookupFirst): Promise<HeldAddress[] | undefined> {
  const bind = (env.HATCHABOT_BIND ?? '').trim().replace(/^\[|\]$/g, '');
  if (!bind) return undefined;
  if (bind.toLowerCase() === 'localhost') return [{ address: '127.0.0.1', port }, { address: '::1', port }];
  if (isIP(bind)) return [{ address: bind, port }];
  const [address] = await addressesOf(bind, TARGET_LOOKUP_MS, look);
  return address ? [{ address, port }] : undefined;
}

/**
 * The URL doctor asks, or undefined for the listener the .env describes
 * (serviceUrl). --url is asked as given. A saved or shell URL for this
 * machine is not: setup-host.sh saves http://127.0.0.1:<PORT>, and after a
 * PORT or bind change in .env doctor probed the old address. This machine is
 * a loopback address, one of its own, its host name, or a name (a full one,
 * a .local one, a tailnet one) that resolves to one of those; a name that
 * does not resolve in time is judged by the rest. A remote one is kept as
 * chosen, and so is a local one when there is no .env to go by.
 */
export async function doctorTarget(flagUrl: string | undefined, savedUrl: string | undefined, env: Record<string, string>,
  own: Set<string> = thisMachine(), resolve: (host: string) => Promise<string[]> = addressesOf): Promise<string | undefined> {
  if (flagUrl) return flagUrl;
  if (!savedUrl) return undefined;
  let host: string;
  // One with a zone, which setup saves for a zoned bind address (HB-1539):
  // no URL parser takes it, and kept as it was, a PORT change had doctor ask
  // the old port. Its address without the zone, as this machine's
  // interfaces list a link-local one.
  const zoned = zonedTarget(savedUrl);
  try { host = zoned ? zoned.host.replace(/%.*/, '').toLowerCase() : new URL(savedUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch { return savedUrl; }
  const mine = (a: string) => { const x = a.toLowerCase().replace(/^::ffff:/, ''); return own.has(x) || /^127\./.test(x) || x === '::1'; };
  const local = mine(host) || (!isIP(host) && (await resolve(host)).some(mine));
  return local && Object.keys(env).length > 0 ? undefined : savedUrl;
}
/** Read the install's literal assignments. The launchd wrapper sources them in Bash, while systemd ignores export lines. */
export function envMap(file: string, platform = process.platform): Record<string, string> {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return {}; /* absent */ }
  const m = Object.fromEntries(serviceManagerValues(text, platform));
  applyLegacyEnv(m);
  return m;
}

/**
 * A URL whose host is an IPv6 address with a zone, in the parts a request by host and port
 * takes (HB-1378): one helper, the CLI's too (config/installTls.ts, HB-1539).
 */
export { zonedTarget };

/**
 * GET the app's home page and read its version marker. A LAN install's certificate is
 * self-signed: the probe trusts the install's own certificate (`HATCHABOT_TLS_CERT`, the file
 * the server serves) beside the system roots, and skips the hostname check only for loopback
 * and for the address the .env binds to (`bind`, HATCHABOT_BIND, when it is an IP address: a
 * LAN or tailnet address the certificate may not name), where doctor checks this machine's own
 * listener. A bind that is a name is checked like any other name. It never turns certificate checks off
 * (NODE_TLS_REJECT_UNAUTHORIZED=0 did, process-wide; CodeQL js/disabling-certificate-validation,
 * 2026-10-24): an https address with no certificate set is checked like any other. A certificate
 * set that cannot be used (no such file, not this user's to read, a folder, no PEM certificate in
 * it) is read as the CLI reads it (installCertificate) and, at the install's own https address as
 * the CLI judges it (installAddress: loopback or the bind, in any spelling, at `port`, the
 * install's PORT, 8080 when not given), where the CLI sends nothing until it is put right, said as
 * such (`unusable`), the listener not asked: taken for none, the probe failed on a certificate
 * error that named neither the file nor the setting (HB-1982). Elsewhere it is checked like any other.
 */
export async function probeControlPlane(url: string, certFile?: string, bind?: string, port?: number): Promise<DoctorFacts['controlPlane']> {
  const home = `${url.replace(/\/$/, '')}/`;
  try {
    // A bind address with a zone is asked by host and port: by URL, fetch
    // refused it and doctor could not check such a listener (HB-1378).
    const zoned = zonedTarget(home);
    if (!home.startsWith('https:') && !zoned) {
      const res = await fetch(home, { signal: AbortSignal.timeout(5000) });
      return answered(url, res.status, await cappedText(res), res.headers.get('x-hatchabot-version') ?? undefined);
    }
    const u = zoned ? undefined : new URL(home);
    const hostname = zoned ? `[${zoned.host}]` : u!.hostname;
    let cert: ReturnType<typeof installCertificate> | undefined;
    if (certFile) {
      try { cert = installCertificate(certFile); } catch (err) {
        if (!(err instanceof UnusablePinError)) throw err;
        // Where the CLI refuses to send until it is put right (its own decision); another is checked like any other, as before.
        if (installAddress(url, { bind, port })) return { url, ok: false, unusable: { file: err.file, why: err.why } };
      }
    }
    const bare = (h: string) => h.trim().replace(/^\[|\]$/g, '').toLowerCase();
    // The bind only when it is an address: a name may resolve anywhere, and
    // a certificate can name it, so it is checked like any other name.
    const loopback = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname) || (!!bind && isIP(bare(bind)) !== 0 && bare(hostname) === bare(bind));
    const { status, body, header } = await new Promise<{ status: number; body: string; header?: string }>((resolve, reject) => {
      // One deadline for the whole answer, and every way an answer can end:
      // one cut off in its body (aborted, then closed) left this waiting for
      // good, and doctor never printed its report (HB-0551).
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let req: ClientRequest | undefined;
      const done = (v: { status: number; body: string; header?: string }) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
      const fail = (err: Error) => { if (settled) return; settled = true; clearTimeout(timer); req?.destroy(); reject(err); };
      const onAnswer = (res: IncomingMessage) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => { if (text.length < 1_000_000) text += c; });
        const named = res.headers['x-hatchabot-version'];
        res.on('end', () => done({ status: res.statusCode ?? 0, body: text, header: Array.isArray(named) ? named[0] : named }));
        res.on('aborted', () => fail(new Error('the answer was cut off')));
        res.on('error', fail);
        res.on('close', () => { if (!res.complete) fail(new Error('the connection closed before the answer ended')); });
      };
      // Its own connection: Node checks the name only on a full handshake,
      // so a TLS session kept from a probe that skipped the check (loopback,
      // the bind address) let a later probe elsewhere through unchecked.
      const asked = { method: 'GET', timeout: 5000, agent: false as const };
      const tls = {
        // As the CLI takes it (config/installTls.ts): one a local authority signed (mkcert's) is
        // trusted as the file names it, the authority not in the file; at the install's own address
        // the file's first alone, as an authority beside it signed others too (HB-1429).
        ...(cert ? { ca: [...rootCertificates, loopback ? cert.leaf.toString() : cert.text], allowPartialTrustChain: true } : {}),
        ...(cert && loopback ? { checkServerIdentity: () => undefined } : {}),
      };
      try {
        const at = zoned ? { host: zoned.host, port: zoned.port, path: zoned.path } : undefined;
        req = !at ? httpsRequest(u!, { ...asked, ...tls }, onAnswer)
          : zoned!.protocol === 'https:' ? httpsRequest({ ...asked, ...tls, ...at }, onAnswer)
            : httpRequest({ ...asked, ...at }, onAnswer);
      } catch (err) {
        // Thrown before there was a request (options it refuses): no timer
        // yet, so nothing fires later at a request that never was.
        fail(err as Error);
        return;
      }
      // Unref'd: an open socket keeps the process up, and once it is closed
      // the handlers above have settled this already.
      timer = setTimeout(() => fail(new Error('timed out')), PROBE_DEADLINE_MS);
      timer.unref();
      const r = req;
      r.on('timeout', () => r.destroy(new Error('timed out')));
      r.on('error', fail);
      r.end();
    });
    return answered(url, status, body, header);
  } catch (err) {
    return { url, ok: false, error: String((err as Error).cause ?? (err as Error).message).slice(0, 80) };
  }
}
/** The listener for tailscale serve answers as Hatchabot (HB-1239): plain HTTP on loopback, whatever the app's own port speaks. */
export async function probeProxyListener(port: number, env: NodeJS.ProcessEnv = process.env): Promise<NonNullable<DoctorFacts['proxyListener']>> {
  // A port the listener refuses: asking there would reach the app or the public listener, and look fine.
  const clash = proxyPortClash(port, env);
  if (clash) return { port, ok: false, clash };
  const r = await probeControlPlane(`http://127.0.0.1:${port}`);
  return { port, ok: r.ok, ...(r.other ? { other: true as const } : {}), ...(!r.ok && r.error ? { error: r.error } : {}), ...(r.held ? { held: true as const } : {}) };
}
/** The version a served page names (`HATCHABOT_VERSION="X"`, versionMarkup in src/api/machine/pageRoutes.ts). */
export const versionMarker = (html: string) => /HATCHABOT_VERSION="([^"]+)"/.exec(html)?.[1];
/** A version doctor shows: a semantic version's characters (pageRoutes' versionWord), forty at most. */
const VERSION_WORD = /^[\w.+-]{1,40}$/;
/** How much of a page the meta tag is looked for in, and the longest tag read. */
const META_SCAN_CHARS = 256 * 1024;
const META_TAG_CHARS = 2048;
/**
 * The version in the page's `<meta name="hatchabot-version" content="X">`,
 * which the page's own code reads (versionMarkup). In its head, and its first
 * META_SCAN_CHARS at most, tag by tag: the page can be anyone's. Each search
 * goes on from the end of the tag before, as a browser reads a `<meta` inside
 * a tag as that tag's text, and a tag longer than META_TAG_CHARS is passed
 * over: each `<meta` looked to the end of the page for its `>`, and a page
 * of them took minutes (review of HB-1111).
 */
export function metaVersion(page: string): string | undefined {
  let html = page.slice(0, META_SCAN_CHARS);
  const head = html.search(/<\/head\b/i);
  if (head >= 0) html = html.slice(0, head);
  for (let at = html.indexOf('<meta'); at >= 0;) {
    const end = html.indexOf('>', at);
    if (end < 0) return undefined;
    const tag = end - at <= META_TAG_CHARS ? html.slice(at, end) : '';
    if (/\bname=["']?hatchabot-version["'\s]/i.test(`${tag} `)) {
      // A quoted value is the whole of it: its first word alone made "9.9.9 (yes)" read as 9.9.9.
      const m = /\bcontent=(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
      return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
    }
    at = html.indexOf('<meta', end);
  }
  return undefined;
}

/**
 * A response's body, its first `limit` characters: the rest is not read.
 * The HTTPS probe kept as much; the plain one read the whole of whatever
 * answered (review of HB-1111).
 */
async function cappedText(res: Response, limit = 1_000_000): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
    if (text.length >= limit) { await reader.cancel().catch(() => undefined); return text.slice(0, limit); }
  }
}
/**
 * What an answer says of the control plane. Hatchabot names its version on
 * its page (every release's does: the comment marker and the meta tag) and in
 * its `x-hatchabot-version` header, so a 2xx with none of them is another
 * program's, as after a port taken by something else or a proxy's stale
 * route: any 2xx was "answering" (HB-1111). Any of the three will do: a proxy
 * that strips comments, or rewrites the page, leaves the others (review of
 * HB-1111). An answer that is not a 2xx says its status.
 */
function answered(url: string, status: number, body: string, header?: string): DoctorFacts['controlPlane'] {
  // The first that is a version as Hatchabot writes one (versionWord): any
  // other text is the page's, and it was printed as it was, terminal escapes
  // and all (review of HB-1111). What is no version is no mark.
  const version = [versionMarker(body), metaVersion(body), header?.trim()].find((v) => !!v && VERSION_WORD.test(v));
  // The page the listener for tailscale serve gives while it is held (HB-1861): asked on loopback, it is Hatchabot's own
  // listener that says so, whoever the internet is (release review B of wave 13, #1).
  const held = status === 503 && body.trim() === HELD_PAGE;
  if (status < 200 || status >= 300) return { url, ok: false, status, ...(version ? { version } : {}), ...(held ? { held: true as const } : {}) };
  return version ? { url, ok: true, version } : { url, ok: false, other: true };
}
/** The longest the HTTPS probe waits for a whole answer. */
const PROBE_DEADLINE_MS = 10_000;

/**
 * The newest backup set in `bdir` and how old it is. Its age is counted by the
 * calendar, as the app's machine line counts it (setAgeDays): a set's date is
 * the local day it was made, and reading it as UTC midnight made it a day older
 * in an evening west of UTC, so doctor warned a day early (HB-0386).
 * This install's own (`mark`, its key's): in a folder another install shares,
 * that one's newer set hid this one's going stale (fourth review of HB-0540).
 */
/**
 * The mark of this install's backup sets, from the service's .env, never the
 * shell's. With no key there it is undefined (ownerMark is given '', since
 * given undefined it reads this process's environment), and backupFacts then
 * checks no set's owner: every set counts as this install's, as the script
 * reads it. Keep it that way: a default for undefined would read the shell's key.
 */
export function serviceBackupMark(env: Record<string, string | undefined>): string | undefined {
  return ownerMark(env.HATCHABOT_SECRET_KEY ?? '');
}

/** A set the nightly retention keeps only for volumes no agent here has had: whose, how big. */
export interface KeptUnlisted { set: string; volumes: string[]; bytes: number }

/**
 * The sets the run that wrote `set` kept past HATCHABOT_BACKUP_KEEP_DAYS
 * only for volumes this registry never listed (backup-volumes.sh writes
 * them as keptUnlisted in its backup-status.json): another machine's, or a
 * database not restored yet. Kept until one is restored or the owner deletes
 * the set, they had no bound and nothing said so (review of HB-1380). Those
 * still there, newest first, each with its size; undefined when that run's
 * record has no such list (its retention did not run, or it is older).
 * `named`: the volumes the database now names (registryVolumes), when it
 * could be read. A set whose volumes it names all is not one of those any
 * more: a database restored by hand since that run names them, and doctor
 * listed the set until the next nightly run wrote a new record (HB-1433).
 */
export function keptUnlistedSets(bdir: string, set: string, named?: ReadonlySet<string>): KeptUnlisted[] | undefined {
  let raw: unknown;
  try { raw = (JSON.parse(readFileSync(join(bdir, set, 'backup-status.json'), 'utf8')) as { keptUnlisted?: unknown }).keptUnlisted; } catch { return undefined; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: KeptUnlisted[] = [];
  for (const [name, vols] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) continue;
    const listed = Array.isArray(vols) ? vols.filter((v): v is string => typeof v === 'string') : [];
    const left = named ? listed.filter((v) => !named.has(v)) : listed;
    if (listed.length && !left.length) continue; // every one named now
    const bytes = treeBytes(join(bdir, name));
    if (bytes === undefined) continue; // deleted since
    out.push({ set: name, volumes: left.slice(0, 20), bytes });
  }
  return out.sort((a, b) => (a.set < b.set ? 1 : -1));
}
/** What a folder's files take, links not followed; undefined when it is not a folder there. */
function treeBytes(dir: string, depth = 0): number | undefined {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return undefined; }
  let sum = 0;
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) sum += depth < 4 ? (treeBytes(p, depth + 1) ?? 0) : 0;
    else if (e.isFile()) { try { sum += statSync(p).size; } catch { /* gone meanwhile */ } }
  }
  return sum;
}
/**
 * A path in a command doctor prints, as a shell reads it back whole: as it
 * is when plain, else in single quotes. A HATCHABOT_BACKUP_DIR with a space
 * in it printed rm -r /home/u/backups 2/2026-10-01, which, pasted, removes
 * /home/u/backups and a relative 2/2026-10-01 (review of HB-1380).
 */
const shellPath = (p: string) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);
const sizeWords = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes < 1e6 ? 'under 1 MB' : `${Math.round(bytes / 1e6)} MB`);

/** An agent's volume by its runtime ref, as the nightly backup names it. */
const volumeOf = (ref: unknown, prefix: string) => {
  const r = String(ref);
  return r.startsWith('docker://') ? dockerNames(r, prefix).volume : `${r.replace(/^\w+:\/\//, '')}-vol`;
};

/**
 * The volumes of this machine's live agents in the database at `dbPath`: not
 * deleted, not on a runner (a host whose settings name a dockerHost), as
 * scripts/uninstall.sh's `agent_names local` reads them; undefined when it
 * cannot be read. `failed`: an agent whose first setup failed, whose volume
 * that setup purged, as the nightly backup's `failed` rule knows; not one
 * reconcile found missing (HB-1732 review 2), nor one it holds while the
 * Docker has none of this machine's agents (HB-1733), which the backup
 * expects too. One marked as purged by that setup (`setup-purged`) is such an
 * agent whatever its state since: its Retry waiting on its bot, or cut off by
 * a restart (HB-1733 review 1). `name`: the agent's, for the warning that
 * names the ones missing (HB-1739).
 */
export async function localAgentVolumes(dbPath: string, prefix: string): Promise<Array<{ name?: string; volume: string; failed: boolean }> | undefined> {
  if (!existsSync(dbPath)) return undefined;
  try {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const has = (t: string, c: string) => !!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(t, c);
      const hosts = new Map(has('agents', 'host_id') && has('hosts', 'settings')
        ? (db.prepare('SELECT id, settings FROM hosts').all() as Array<{ id: unknown; settings: unknown }>).map((h) => [h.id, h.settings] as const) : []);
      const rows = db.prepare('SELECT * FROM agents WHERE runtime_ref IS NOT NULL').all() as Array<{ id?: unknown; name?: unknown; runtime_ref: unknown; state?: unknown; state_reason?: unknown; host_id?: unknown }>;
      const holds = (kind: string) => new Set(has('agent_holds', 'kind')
        ? (db.prepare('SELECT agent_id FROM agent_holds WHERE kind = ?').all(kind) as Array<{ agent_id: unknown }>).map((h) => String(h.agent_id)) : []);
      const held = holds('docker-elsewhere'), purged = holds('setup-purged');
      return rows.filter((r) => {
        if (r.state === 'DELETED') return false;
        let set: { dockerHost?: unknown } = {};
        try { set = (JSON.parse(String(hosts.get(r.host_id))) as typeof set | null) ?? {}; } catch { /* no host, or no settings: this machine's */ }
        return !(typeof set.dockerHost === 'string' && set.dockerHost.trim());
      }).map((r) => ({ ...(typeof r.name === 'string' && r.name ? { name: r.name } : {}), volume: volumeOf(r.runtime_ref, prefix), failed: ((r.state === 'FAILED' && r.state_reason !== RUNTIME_MISSING_REASON) || purged.has(String(r.id))) && !held.has(String(r.id)) }));
    } finally { db.close(); }
  } catch { return undefined; /* not a database, or one with no agents table */ }
}

/**
 * The volumes the database at `dbPath` names, an agent's here or a deleted
 * one's, as the nightly backup reads them (backup-volumes.sh's registry, by
 * the same docker names); undefined when it cannot be read.
 */
export async function registryVolumes(dbPath: string, prefix: string): Promise<Set<string> | undefined> {
  if (!existsSync(dbPath)) return undefined;
  try {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const refs = db.prepare('SELECT runtime_ref ref FROM agents WHERE runtime_ref IS NOT NULL').all() as Array<{ ref: unknown }>;
      return new Set(refs.map(({ ref }) => volumeOf(ref, prefix)));
    } finally { db.close(); }
  } catch { return undefined; /* not a database, or one with no agents table */ }
}

/** How many lines of a .env hold a carriage return. */
export function carriageReturnLines(text: string): number {
  return text.split('\n').filter((l) => l.includes('\r')).length;
}

function counted(failedVolumes: string[], replacing: string[]): { failed?: number; replacing?: number } {
  const failed = failedVolumes.filter((v) => !replacing.includes(v)).length;
  return { ...(failed ? { failed } : {}), ...(replacing.length ? { replacing: replacing.length } : {}) };
}

export function backupFacts(bdir: string, now: number, mark: string | undefined, registry?: ReadonlySet<string>): DoctorFacts['backups'] {
  const unreadable: string[] = [];
  try {
    let last: string | undefined;
    let hasDb = true;
    let kept: KeptUnlisted[] = [];
    for (const set of backupDirectories(bdir, mark, { unreadable })) {
      const { date } = set;
      if (!last) { last = date; hasDb = set.hasDb; }
      // The newest own set whose retention ran names the older sets it kept.
      const k = keptUnlistedSets(bdir, date, registry);
      if (k) { kept = k; break; }
    }
    const named = unreadable.length ? { unreadable } : {};
    if (!last) return { dir: bdir, ...named };
    const st = readSetStatus(join(bdir, last));
    return {
      dir: bdir, lastSet: last, hasDb, ageDays: setAgeDays(last, now),
      ...(st.complete !== undefined ? { complete: st.complete } : {}),
      // Those left out while their files were replaced are among the failed
      // volumes too, for an older reader: counted apart here (HB-1205).
      ...counted(st.failedVolumes ?? [], st.replacing ?? []),
      ...named,
      ...(kept.length ? { keptUnlisted: kept } : {}),
    };
  } catch { return { dir: bdir }; /* no dir */ }
}

/**
 * Probe this machine. `urlIn` is where the control plane should answer when
 * one was chosen (--url, HATCHABOT_URL, the CLI's saved one); without it, the
 * listener the service's .env describes.
 */
/**
 * The uid Hatchabot runs as, for the line on who Tailscale runs as: doctor's own, except under
 * `sudo hatchabot doctor`, where it is root's and the user who ran sudo is Hatchabot's (SUDO_UID).
 */
export function hatchabotUid(uid: number | undefined, env: NodeJS.ProcessEnv): number | undefined {
  const sudo = env.SUDO_UID;
  return uid === 0 && sudo !== undefined && /^[1-9]\d*$/.test(sudo) ? Number(sudo) : uid;
}

export function serviceFacts(platform = process.platform, step = fileURLToPath(new URL('../scripts/upgrade-step.sh', import.meta.url))): DoctorFacts['service'] {
  const service: DoctorFacts['service'] = platform === 'darwin'
    ? { manager: existsSync(join(homedir(), 'Library/LaunchAgents/com.hatchabot.control-plane.plist')) || existsSync(join(homedir(), 'Library/LaunchAgents/com.agentclaw.control-plane.plist')) ? 'launchd' : 'none', active: !!sh('launchctl', ['list', 'com.hatchabot.control-plane']) || !!sh('launchctl', ['list', 'com.agentclaw.control-plane']) }
    : sh('systemctl', ['--user', 'cat', 'hatchabot.service']) ? { manager: 'systemd', active: sh('systemctl', ['--user', 'is-active', 'hatchabot']) === 'active', enabled: sh('systemctl', ['--user', 'is-enabled', 'hatchabot']) === 'enabled', dockerDenied: serviceDockerDenied() } : { manager: 'none' };
  service.definitionAdvice = sh(step, ['--check'])
    ?? `Could not check the service launcher. Run ./scripts/upgrade-step.sh --check from the install folder. The service installer is ${platform === 'darwin' ? './scripts/setup-host.sh' : './scripts/install-service.sh'}.`;
  return service;
}

export async function gatherFacts(urlIn?: string, envIn?: Record<string, string>): Promise<DoctorFacts> {
  // The service's settings come from its .env alone, as the service reads
  // them: the shell's PORT, image, prefix, network, database or backup
  // folder are not the service's, and doctor checked those instead. The
  // CLI passes the map it read already.
  const env = envIn ?? envMap('.env');
  // The .env only, as restart.sh reads it: the shell's PORT or TLS cert is
  // not the service's, and gave a URL and a CA that did not go together.
  let url = urlIn ?? serviceUrl(env);
  // A TLS install answers on https; a chosen local URL may say plain http.
  if (env.HATCHABOT_TLS_CERT && /^http:\/\/(localhost|127\.0\.0\.1)/.test(url)) url = url.replace(/^http:/, 'https:');
  const dbPath = env.HATCHABOT_DB ?? defaultDbPath();
  // The service's Docker: the .env's settings, and the context the service's
  // start pinned (HB-1728), which the docker CLI's current one was not after
  // Docker Desktop opened on Linux.
  const serviceContext = serviceContextEnv(serviceDockerEnv(env), dbPath);
  const dockerEnv = serviceContext.env;
  const docker = (args: string[]) => sh('docker', args, 8000, dockerEnv);
  const dockerCli = !!docker(['--version']);
  let dockerContext: DoctorFacts['dockerContext'];
  const currentContext = () => sh('docker', [...CURRENT_CONTEXT_ARGS], 8000, serviceDockerEnv(env));
  if (serviceContext.unusable) {
    const current = serviceContext.unusable.gone ? currentContext() : undefined;
    dockerContext = { unusable: serviceContext.unusable, ...(current ? { current } : {}) };
  } else if (serviceContext.context) {
    const current = currentContext();
    dockerContext = { pinned: serviceContext.context, ...(current && current !== serviceContext.context ? { current } : {}),
      ...(serviceContext.unchecked ? { unchecked: serviceContext.unchecked } : {}) };
  }
  const info = dockerCli ? docker(['version', '--format', '{{.Server.Version}}|{{.Server.Arch}}']) : undefined;
  const secopts = info ? docker(['info', '--format', '{{.SecurityOptions}}']) : undefined;
  const dockerDaemon = info
    ? { ok: true, version: info.split('|')[0], arch: info.split('|')[1], rootless: /\bname=rootless\b/.test(secopts ?? '') }
    : { ok: false, error: dockerCli ? 'daemon not reachable' : undefined };
  const runtimeImageName = envSettings.image.read(env);
  let runtimeImage: DoctorFacts['runtimeImage'];
  if (dockerDaemon.ok) {
    const img = docker(['image', 'inspect', '--format', '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}|{{.Size}}', runtimeImageName]);
    if (img) runtimeImage = { openclawVersion: img.split('|')[0] || undefined, sizeGb: Number(img.split('|')[1]) / 1e9 };
  }
  const prefix = envSettings.prefix.read(env);
  // Whether this machine's agents are on the context the service stays on (HB-1732 review).
  let agentVolumes: DoctorFacts['agentVolumes'];
  let contextUnrecorded: DoctorFacts['contextUnrecorded'];
  // No record and none set: the service runs on the current context, and its start writes it down only where the agents are (HB-1733).
  const pinnedBy = serviceDockerEnv(env);
  const unrecorded = !dockerContext && !pinnedBy.DOCKER_HOST?.trim() && !pinnedBy.DOCKER_CONTEXT?.trim();
  if (dockerDaemon.ok && ((dockerContext && 'pinned' in dockerContext) || unrecorded)) {
    const mine = await localAgentVolumes(dbPath, prefix);
    const there = mine?.length ? docker(['volume', 'ls', '--format', '{{.Name}}']) : undefined;
    if (mine && (there !== undefined || !mine.length)) {
      const have = new Set((there ?? '').split('\n').map((v) => v.trim()).filter(Boolean));
      // A first setup that failed purged its volume: counted only when it is there, as the nightly backup counts it.
      const counted = mine.filter((a) => !a.failed || have.has(a.volume));
      const gone = counted.filter((a) => !have.has(a.volume));
      // Some there, some not: the ones not there, by name, as each is held by itself (HB-1739).
      const names = gone.length && gone.length < counted.length ? { names: gone.map((a) => a.name ?? a.volume) } : {};
      const looked = { agents: counted.length, missing: gone.length, ...names };
      if (!unrecorded) agentVolumes = looked;
      else if (looked.agents && looked.missing === looked.agents) {
        const current = currentContext();
        contextUnrecorded = { agents: looked.agents, ...(current ? { current } : {}) };
      }
    }
  }
  const ps = dockerDaemon.ok ? docker(['ps', '-a', '--format', '{{.Names}}|{{.Networks}}|{{.State}}']) : undefined;
  const rows = (ps ?? '').split('\n').filter((l) => l.startsWith(`${prefix}-`) || l.startsWith('agentclaw-'));
  const agentNet = (env.HATCHABOT_AGENT_NETWORK ?? 'hatchabot-agents').trim();
  const ownNetwork = agentNet && agentNet !== 'bridge' && agentNet !== 'default';
  const sharedNetwork = ownNetwork
    // Running ones only: a stopped container is either rebuilt when started, or
    // an archived agent's, which is made anew when restored.
    ? rows.filter((l) => l.split('|')[1] === 'bridge' && l.endsWith('|running')).length
    : 0;
  const openNetwork = ownNetwork && dockerDaemon.ok ? openAgentNetwork(docker, agentNet) : undefined;
  const service = serviceFacts();
  // The certificate where the service opens it: a relative path from the install folder, as written (installCertPath, the CLI's reading).
  const controlPlane = await probeControlPlane(url, env.HATCHABOT_TLS_CERT ? installCertPath(resolve('.env'), env.HATCHABOT_TLS_CERT) : undefined,
    env.HATCHABOT_BIND, servicePort(env));
  const df = sh('df', ['-Pk', '.']); // -P: one line per filesystem on macOS too
  const diskFreeGb = df ? Number(df.split('\n').pop()!.split(/\s+/)[3]) / 1e6 : undefined;
  const bdir = env.HATCHABOT_BACKUP_DIR ?? defaultBackupsDir();
  const backups = backupFacts(bdir, Date.now(), serviceBackupMark(env), await registryVolumes(dbPath, prefix));
  // The same lookup the app's HTTPS step uses: it knows the Mac app bundle,
  // Homebrew's path and `serve`. A plain `tailscale` on PATH missed the Mac
  // app entirely and told a working install it had no Tailscale (2026-09-22).
  const port = servicePort(env);
  // Serve lands on the listener for it (HATCHABOT_PROXY_PORT), or still on PORT, as before HB-1239.
  const proxy = proxyPort(env);
  // Serve's entries at PORT are the service's only where they reach the address it binds (HB-2057), as the service judges them.
  const held = await boundAddresses(env, port);
  const ti = await tailnetInfo(proxy, port, held).catch(() => ({ installed: false }) as Awaited<ReturnType<typeof tailnetInfo>>);
  const repoint = ti.oldPort
    ? await serveStatus().then((st) => serveLeftOnMainPort(st.handlers, port, proxy, held).map((l) => l.command ?? `${l.where}: ${l.why}`)).catch(() => [])
    : undefined;
  const tailscale: DoctorFacts['tailscale'] = { installed: ti.installed, appOnly: ti.appOnly, up: ti.up, dns: ti.dns, serving: ti.serving, reachable: ti.reachable, url: ti.url,
    ...(ti.oldPort ? { oldPort: true, mainPort: port, proxyPort: proxy, repoint } : {}),
    // Said only where it holds the tailnet address itself (443, `/`): with 443 free, Turn on serves Hatchabot as before.
    ...(ti.others?.some(takesTailnetRoot) && held ? { others: otherProgramWords(ti.others.filter(takesTailnetRoot), held, proxy), elsewhere: serveElsewhereCommand(proxy) } : {}),
    ...(ti.userspace ? { userspace: true as const, proxyPort: proxy } : {}),
    ...(process.platform === 'darwin' ? { mac: true as const } : {}) };
  // Asked only while the app answers: a stopped service has no listener either, and says so above.
  const proxyListener = controlPlane.ok ? await probeProxyListener(proxy, env).catch(() => undefined) : undefined;
  // Who Tailscale runs as, while serve is on; never this machine's processes from a test.
  const own = hatchabotUid(process.getuid?.(), process.env);
  const tailscaleUser = ti.serving && own !== undefined && !process.env.VITEST
    ? { own, trusted: trustedUids(env), procs: await tailscaleProcesses().catch(() => []), ...(process.platform === 'darwin' ? { mac: true as const } : {}) } : undefined;
  return {
    nodeVersion: process.version, dockerCli, dockerDaemon, ...(dockerContext ? { dockerContext } : {}), ...(agentVolumes ? { agentVolumes } : {}), ...(contextUnrecorded ? { contextUnrecorded } : {}), runtimeImageName, runtimeImage,
    envFile: { present: existsSync('.env'), secretKey: !!env.HATCHABOT_SECRET_KEY, password: !!env.HATCHABOT_PASSWORD, authMode: env.HATCHABOT_AUTH ?? 'password', publicUrl: env.HATCHABOT_PUBLIC_URL || undefined,
      inlineComments: (() => { try { return inlineComments(readFileSync('.env', 'utf8')); } catch { return []; } })(),
      carriageReturns: (() => { try { return carriageReturnLines(readFileSync('.env', 'utf8')); } catch { return 0; } })() },
    lostKey: await lostKey(dbPath, bdir, envSettings.secretKey.read(env) ?? undefined),
    db: { path: dbPath, present: existsSync(dbPath), sizeMb: existsSync(dbPath) ? statSync(dbPath).size / 1e6 : undefined, schema: await schemaFacts(dbPath), sharedWith: dbSharedWith(dbPath) },
    service, controlPlane, diskFreeGb, backups, tailscale, proxyListener, tailscaleUser,
    timeLimit: !!sh('sh', ['-c', 'command -v timeout || command -v gtimeout']),
    containers: { running: rows.filter((l) => l.endsWith('|running')).length, total: rows.length, sharedNetwork, ...(openNetwork ? { openNetwork } : {}) },
    // A doctor that cannot read the image file still reports the rest.
    browsers: dockerDaemon.ok ? (() => { try { return browserFacts(docker, prefix); } catch { return undefined; } })() : undefined,
    checkout: checkoutFacts(),
    swap: await swapFacts(env, dbPath, prefix, dockerDaemon.ok, dockerEnv).catch(() => undefined),
    publicAccess: await publicAccessFacts(env, dbPath, port).catch(() => undefined),
  };
}


/**
 * Linux: is the running service's process missing the docker group that the
 * user has? The groups a process holds are fixed when its systemd manager
 * started; a login shell checking `docker info` can't see this (2026-09-23).
 */
function serviceDockerDenied(): boolean | undefined {
  try {
    const pid = sh('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', 'hatchabot']);
    const gid = (sh('getent', ['group', 'docker']) ?? '').split(':')[2];
    if (!pid || pid === '0' || !gid) return undefined;
    const user = (sh('id', ['-nG']) ?? '').split(/\s+/);
    if (!user.includes('docker')) return undefined; // not in the group at all: the docker check reports that
    const hasDocker = (p: string): boolean => {
      const status = readFileSync(`/proc/${p}/status`, 'utf8');
      const groups = (/^Groups:\s*(.*)$/m.exec(status)?.[1] ?? '').trim().split(/\s+/);
      // Started through scripts/with-docker.sh (`sg docker`), the group is the
      // process's own group id rather than an extra one: that reaches Docker too.
      const gids = (/^Gid:\s*(.*)$/m.exec(status)?.[1] ?? '').trim().split(/\s+/);
      return groups.includes(gid) || gids.includes(gid);
    };
    // `sg` starts the command as its child (it stays the service's main
    // process), so Hatchabot itself is one level down (clean-VM install, 2026-10-06).
    const kids = (sh('pgrep', ['-P', pid]) ?? '').split(/\s+/).filter(Boolean);
    return !hasDocker(pid) && !kids.some((k) => { try { return hasDocker(k); } catch { return false; } });
  } catch {
    return undefined;
  }
}
