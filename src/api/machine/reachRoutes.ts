import { readSetting, setLiveSetting } from '../../config/liveSettings.js';
import { envSettings } from '../../config/envCatalog.js';
import type { Socket } from 'node:net';
import { PUBLIC_SETTINGS, verifyPublicSettingsOff } from '../../ops/publicSettings.js';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import type { Store } from '../../store/store.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Agent } from '../../domain/types.js';
import type { Security } from '../../orchestrator/accounts/security.js';
import type { PublicAccessApi } from '../publicAccess.js';
import { internalPrincipal } from '../principal.js';
import { isPublic, viaProxy } from '../trust.js';
import { autoUpgradeStatus } from '../../ops/autoUpgrade.js';
import { besideNow, funnelOff, funnelOn, funnelPreflight, funnelStatus, funnelStatusForStart, handlerLine, handlerOffCommand, probeListener, publishedAt, stillPublicWords, TAILSCALE_PLACES, type FunnelEntry, type FunnelHandlerRef, type FunnelOffOptions, type HeldAddress, type ListenerBinding, type ListenerProbe, mayReachPrivateListener, targetsPort, unsetEnvVar, writeEnvVar } from '../../ops/tailnet.js';
import { clearPublicIntent, keepCleanupRecord, readCleanupRecord, readPublicIntent, releaseCleanupRecord, writePublicIntent, switchErrorCode, switchTargets, type CleanupTarget, type PublicIntent, type SwitchTarget } from '../../ops/publicIntent.js';
import type { PublicCleanupStore } from '../../store/publicCleanupStore.js';
import { forwardsReaching, forwardsToServe, holdProxy, proxyListenerState, proxyPort, releaseProxy, serveCommand } from '../proxyListener.js';
import { clearUnkeptOffMarks, markUnkeptOff, offMarkPath, unkeptOffMarks } from '../../ops/publicOffMark.js';
import { underWay } from '../../util/queues.js';
import { remainingCleanupMs, type AppShutdown } from '../../util/appShutdown.js';

/**
 * "Reach it from anywhere": the public-access switch, with Tailscale Funnel
 * as the provider (docs/public-access.md), plus the security record and the
 * notices that go with it.
 *
 * On is the machine owner's decision, made at the private address, with an
 * explicit confirmation, and only when every safeguard holds; the answer
 * names each one that does not. Off undoes all of it: Funnel's entry, the
 * listener, the setting and the address.
 */
/**
 * The running gate's safeguard d: Funnel publishes the app's own port, or the
 * listener tailscale serve is pointed at, which is private too (HB-1239):
 * internet traffic there would be a tailnet device's. Undefined: unreadable.
 */
export async function funnelOnPrivatePort(privatePort: number): Promise<boolean | undefined> {
  const st = await funnelStatus();
  return st.readable ? st.entries.some((e) => targetsPort(e, privatePort) || targetsPort(e, proxyPort())) : undefined;
}

export interface ReachDeps {
  mainPort?: () => number;
  /** For what the routes read: the accounts, the record, the notices. */
  store: Store;
  /** What goes on the security record, a notice seen, someone's sessions ended (the accounts service's `security`). */
  security: Security;
  secrets: SecretStore;
  ownsLocalHost(req: FastifyRequest): boolean;
  appUrlFor(): string | undefined;
  trace(event: string, detail: Record<string, unknown>): void;
  fetchImpl?: typeof fetch;
}

const OWNER_ONLY = 'Only the owner of this machine decides whether it is reachable from the internet.';
/** A start refused for a Funnel forward to a private listener: it cannot run hatchabot reach off, and the next start removes each one it can. */
const HELD_START_FIX = 'Check tailscale funnel status and remove forwards to Hatchabot before restarting.';
export const PUBLIC_CONFIRM_TEXT = 'This makes your sign-in page reachable from the internet.';
export const GUESTS_CONFIRM_TEXT = 'This lets chat-only guests use the public address with their password alone. Anyone who learns, guesses or phishes a guest\'s password can then read and send in that guest\'s chats from the internet.';

/** What a start (or a status check) found left over from a switch that died, and took back. */
export interface PublicRecovery {
  blockPrivate?: boolean;
  /** "On" had begun and never finished: all of it was taken back. */
  rolledBack?: boolean;
  /** A Funnel entry pointed at the public port while public access was off: removed (said only when one was). */
  leftoverRemoved?: boolean;
  /**
   * Funnel publishes another program that listens at Hatchabot's public port:
   * that forward was left alone, and this says so with the command that
   * removes it (HB-1862). Not a failure: nothing is pending for it.
   */
  notice?: string;
  /** An incomplete operation and the command that lets the owner finish it. */
  warning?: string;
  funnelError?: string;
  command?: string;
}

const envPath = (): string => process.env.HATCHABOT_ENV_FILE ?? join(process.cwd(), '.env');

/**
 * What the stop keeps of what it has `left` for the steps after its last try
 * at an Off nothing could keep: a quarter of its deadline (2.5 s of 10), or
 * half of what is left once a drain took more than half the stop. The
 * database's checkpoint comes first, a child Node process that opens the
 * database and folds its write-ahead log back in: a few hundred milliseconds
 * idle, seconds on the loaded machine a slow readback means. Then the
 * database's close, the rollback note and the lock (HB-1750 review 1). After
 * a long drain the settings still get the other half: kept all for the
 * checkpoint, they were said to reopen unread (review 2).
 */
const stopReserveMs = (deadlineMs: number, left: number): number => Math.min(deadlineMs / 4, left / 2);

/** Whether `work` answers true within `ms`: false once they have passed. */
async function inTime(work: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>(resolve => { timer = setTimeout(resolve, Math.max(0, ms), false); });
  try { return await Promise.race([work, late]); }
  finally { clearTimeout(timer); }
}

/** What a pass's removals took off and left alone: "removed" is said and recorded from `removed` alone (HB-1862). `was`: the forwards it took off. */
interface FunnelTally { removed: number; notices: string[]; was?: FunnelHandlerRef[] }
const tallied = (tally: FunnelTally): Pick<PublicRecovery, 'notice'> =>
  tally.notices.length ? { notice: [...new Set(tally.notices)].join(' ') } : {};

/**
 * `probe`: who answers at an address this process does not hold (S99): the
 * real connect unless a test hands in its own; under a test runner the
 * default never connects.
 */
export function createPublicSwitch(app: FastifyInstance, api: PublicAccessApi | undefined, security: Security, records: PublicCleanupStore, shutdown?: AppShutdown, opsBinding?: () => ListenerBinding | undefined, probe: ListenerProbe = probeListener) {
  if (!api) return;
  /**
   * An Off whose decision neither the note nor the store took while the saved
   * setting still says on (HB-1722: a full disk). This process holds it, every
   * target and which were verified gone, and tries again at each status look
   * (recover) and at its stop (below), until the store or the settings take
   * it. The empty mark keeps the decision across a crash even though it has
   * no room for the targets.
   */
  let unkept: CleanupTarget[] | undefined;
  /**
   * A pass found a Funnel forward that may reach a private listener, and
   * neither the note (`verifyPrivate`) nor the record could keep the check a
   * start makes for it (S40 review 2, #1; design S99 §3.6): the mark keeps
   * it, written before the listener for tailscale serve is held. A status
   * look runs a pass while it is set; a pass that finds no such forward, or
   * a successful On, clears it. `privateUnkept`: that forward, for the stop's
   * log when not even the mark could be written.
   */
  let recheck = false;
  let privateUnkept: string[] = [];
  const configuredDb = records.file();
  const offMark = configuredDb && records.canonicalFile;
  // The instance lock belongs to this start. A predecessor's mark holds Off
  // regardless of PID reuse, the wall clock, or whether settings are writable.
  let inherited: string[] | undefined;
  let markWritten = false;
  let maskedSettings: [string, string | undefined][] | undefined;
  const inspectMarks = (): string | undefined => {
    if (inherited) return;
    try {
      const own = markWritten && offMark ? offMarkPath(offMark) : undefined;
      inherited = configuredDb ? unkeptOffMarks(configuredDb, offMark).map(mark => mark.path).filter(path => path !== own) : [];
    } catch (err) {
      return `Cannot check the database folder for a held-Off mark (${switchErrorCode(err)}). Restore read access and reopen Reach settings.`;
    }
  };
  const heldOffReason = () => inherited?.length
    ? 'Hatchabot stopped before it could finish turning public access off. To restore it, choose Turn on public access at the private address.'
    : undefined;
  // The saved On, as it was before a mark masked it: read when recovery needs it, not while
  // the routes are built (HB-1619). Masked settings keep the saved values; otherwise the live
  // setting is still the saved one.
  const resumePublic = (): boolean => {
    if (!maskedSettings) return api.config().on;
    const raw = (maskedSettings.find(([key]) => key === 'HATCHABOT_PUBLIC_ACCESS')?.[1] ?? '').trim().toLowerCase();
    return !['', 'off', '0', 'no', 'false'].includes(raw);
  };
  const markWarning = inspectMarks();
  if (markWarning || inherited?.length) {
    if (markWarning) maskedSettings = PUBLIC_SETTINGS.map(key => [key, readSetting(key)]);
    for (const key of PUBLIC_SETTINGS) setLiveSetting(key, undefined);
    app.log.warn({ marks: inherited?.length }, 'public.off_held: ' + (markWarning ?? heldOffReason()));
  }
  const holdsOffMark = () => markWritten || !!inherited?.length;
  // Called under the switch lock after the final safeguards. The note protects even the last unlink.
  const releaseInheritedOff = () => {
    if (markWritten && offMark) clearUnkeptOffMarks([offMarkPath(offMark)]);
    clearUnkeptOffMarks(inherited!);
    markWritten = false;
    inherited = [];
    maskedSettings = undefined;
    // On's own checks found no forward to a private listener (funnelOn's after-check): nothing left to check at a start.
    recheck = false;
    privateUnkept = [];
  };
  const syncMark = () => {
    if (!offMark) return;
    if ((unkept || recheck) && !markWritten && !inherited?.length) markWritten = markUnkeptOff(offMark);
    else if (!unkept && !recheck && markWritten) {
      try { clearUnkeptOffMarks([offMarkPath(offMark)]); markWritten = false; }
      catch { /* Retry at the next Off or stop. */ }
    }
  };
  const restartAdvice = () => markWritten || inherited?.length
    ? 'The mark beside the database means a restart keeps public access off.'
    : 'Until hatchabot reach off succeeds, a restart can turn public access back on.';
  const inTests = !!process.env.VITEST && !process.env.HATCHABOT_TAILSCALE_BIN?.trim();
  /** What a start refused because Tailscale did not answer says: hatchabot reach off cannot run while it is refused. */
  const tailscaleSilent = () => `Tailscale did not answer: check that tailscale funnel status --json answers, with the command at /usr/local/bin/tailscale or on the service's PATH (searched: ${TAILSCALE_PLACES}), then start Hatchabot again (each start checks again).`;
  const retry = 'hatchabot reach off';
  const incomplete = (operation: string, code: string, advice = '', command = retry): PublicRecovery => ({
    warning: `Public cleanup is incomplete. ${operation} (${code}). ${advice}Run ${command}.`, command,
  });
  const readNote = () => {
    try { return readPublicIntent(envPath()); }
    catch (err) { return incomplete('Read switch note', switchErrorCode(err), 'Check the contents and permissions of the note beside the settings file. '); }
  };
  /** The cleanup the note could not keep, held in the store (HB-1707): its targets, an unreadable record's warning, or nothing. */
  const readRecord = (): CleanupTarget[] | PublicRecovery | undefined => {
    try { return readCleanupRecord(records); }
    catch (err) { return incomplete('Read cleanup record', switchErrorCode(err), 'Check the database beside the data. '); }
  };
  type Ports = Pick<PublicIntent, 'port' | 'funnelPort'>;
  const same = (a: Ports, b: Ports): boolean => a.port === b.port && a.funnelPort === b.funnelPort;
  /** A target as the note and the record keep it: its ports, and its mark once verified gone (the note's since HB-1722 review 1). */
  const marked = ({ port, funnelPort, verified }: CleanupTarget): CleanupTarget => ({ port, funnelPort, ...(verified === true ? { verified } : {}) });
  const funnelFailure = (code: string, command = retry, advice = 'Check Funnel status and remove each remaining Hatchabot mount separately. '): PublicRecovery => ({
    ...incomplete('Remove Funnel entry', code, advice, command), funnelError: code,
  });
  type StartupPorts = { main: number; proxy: number };
  /**
   * Hatchabot's private listeners. A listener counts as Hatchabot's (a
   * confirmed binding) only while this process holds it; for one it does not
   * hold yet or could not open, whoever answers at its address decides
   * (funnelOff's probe; HB-1862, HB-2057). The memory search door still
   * counts by its configured address: it is a container Hatchabot runs, so a
   * probe nearly always hears it answer, and judging it needs the embedder's
   * own word on its door (HB-2057). Docker publishes it, so `::` there is
   * IPv6 alone (`container`); the app's own `::` takes both families.
   */
  const privateBindings = (startup?: StartupPorts): ListenerBinding[] => {
    const ports = { ...api.privatePorts(), ...startup };
    const main = app.addresses().filter(address => typeof address !== 'string');
    const proxy = proxyListenerState();
    const proxyBound = !startup && !!proxy?.listening;
    return [
      ...(main.length ? main : [{ port: ports.main, address: readSetting('HATCHABOT_BIND') }]),
      opsBinding?.() ?? { port: ports.ops, address: readSetting('HATCHABOT_OPS_BIND'), unconfirmed: true },
      { port: ports.embed, address: envSettings.embedBind.read() ?? undefined, container: true },
      { port: proxyBound ? proxy!.port : ports.proxy, address: '127.0.0.1', ...(proxyBound ? {} : { unconfirmed: true }) },
    ];
  };
  /** The listener for tailscale serve's port: a Funnel handler on 443 to it is never removed by a switch. */
  const servePort = (startup?: StartupPorts): number => {
    const proxy = proxyListenerState();
    return startup?.proxy ?? (proxy?.listening ? proxy.port : api.privatePorts().proxy);
  };
  /** The last set of other programs' forwards the log named (once per change, HB-1862 review 1, #5). */
  let foreignLogged = '';
  /**
   * A leftover look whose only finding was other programs' forwards: the listing it judged and what it said.
   * While the listing is the same and something still answers at the public port, a look says it again
   * without another pass under the switch lock.
   */
  let foreignOnly: { listing: string; notice: string } | undefined;
  /** The public listener at `port`: Hatchabot's only while this process holds it there (HB-1862). */
  const publicFor = (port: number): ListenerBinding => {
    const bound = api.publicBinding();
    return { port, address: '127.0.0.1', ...(bound?.port === port && bound.address === '127.0.0.1' ? {} : { unconfirmed: true }) };
  };
  /**
   * Funnel's listing as a pass ends: whether a forward may still reach a
   * private listener (one that cannot be read may), and, only from a listing
   * that was read, the handlers that reach the listener for tailscale serve
   * this process holds (`toProxy`, HB-1861): seen, not assumed, so a slow or
   * absent Tailscale never closes the tailnet address (the owner's D1,
   * 2026-12-23).
   */
  const privateForwards = async (startup?: StartupPorts): Promise<{ readable: boolean; entries: FunnelEntry[]; left: boolean; toProxy: FunnelHandlerRef[]; toPrivate: FunnelHandlerRef[] }> => {
    const status = await funnelStatus().catch(() => ({ readable: false, entries: [] }));
    const binds = privateBindings(startup);
    const proxy = proxyListenerState();
    const serving: ListenerBinding | undefined = !startup && proxy?.listening ? { port: proxy.port, address: '127.0.0.1' } : undefined;
    const reaching = (to: ListenerBinding) => forwardsReaching(status.entries, to);
    const toProxy = serving && status.readable ? forwardsToServe(status.entries, serving.port) : [];
    return { readable: status.readable, entries: status.entries, left: !status.readable || status.entries.some(e => mayReachPrivateListener(e, binds)), toProxy,
      toPrivate: [...new Map(binds.flatMap(reaching).map(h => [handlerLine(h), h])).values()] };
  };
  /**
   * A start refused for a private forward (HB-1861, release review B of wave 13, #2): hatchabot reach off needs the
   * service, which this start does not open, so what a step asks of it waits for the start the check lets through.
   */
  const refusedStart = (rec: PublicRecovery): PublicRecovery => ({ ...rec, warning: rec.warning?.replaceAll(`Run ${retry}.`, `Run ${retry} once Hatchabot starts.`) });
  /** The answering socket as the public listener knows it: a request's that came that way, not the proxy's. */
  const publicSocket = (socket?: Socket): Socket | undefined => (socket && isPublic({ socket }) ? socket : undefined);
  /** What Reach says while the listener for tailscale serve is held (design S99 §3.8): the forward, its command, and the way back in. */
  const heldWords = (handlers: FunnelHandlerRef[], looks: boolean): string => {
    const main = app.addresses().find(a => typeof a !== 'string')?.port ?? api.privatePorts().main;
    const port = proxyListenerState()?.port;
    // Funnel's handler on 443 is the tailnet address itself made public: removing it may take serve with it (design S99 §1, R16).
    const restore = handlers.some(h => h.port === 443) && port ? `, then put the tailnet address back with ${serveCommand(port)}` : '';
    return `Hatchabot closed its tailnet address (the listener for tailscale serve, 127.0.0.1:${port}) because Tailscale Funnel publishes it to the internet: ${handlers.map(handlerLine).join(', ')}. Remove it with ${[...new Set(handlers.map(handlerOffCommand))].join(' and ')}${restore}, then ${looks
      ? `open Reach at this machine's own address (port ${main}) or run hatchabot reach status: the first look that finds no forward opens it again.`
      // A look makes no pass while the note or the record cannot be read: only Off does (release review B of wave 13, #3).
      : `choose Retry cleanup at Reach (this machine's own address, port ${main}) or run hatchabot reach off: while the switch note or the cleanup record cannot be read, a look does not check.`}`;
  };
  /**
   * A target never handed to Funnel loses only what lands on its public
   * listener. What was taken off and what was left alone as another
   * program's go to `tally`: the log names each handler, and the answer
   * carries a notice for the second (HB-1862).
   */
  const removeFunnel = async ({ port, funnelPort }: Ports, options: FunnelOffOptions, tally?: FunnelTally): Promise<PublicRecovery> => {
    let code = 'EIO';
    try {
      const result = await funnelOff(port, funnelPort, { probe, ...options });
      const removed = result.removed ?? [], foreign = result.foreign ?? [], reachedOther = result.reachedOther ?? [];
      if (removed.length) app.log.warn({ removed: removed.map(handlerLine), ...(reachedOther.length ? { reachedOther: reachedOther.map(handlerLine) } : {}) }, 'public.funnel_removed');
      // Hatchabot's own forward, which another program had come to answer behind: removed, and said (design S99 R10).
      if (reachedOther.length) {
        const notice = `Hatchabot's own Tailscale Funnel forward to port ${port} reached another program that listens there now: Hatchabot removed it, so that program is no longer published.`;
        tally?.notices.push(notice);
        try { security.record('public.funnel_removed', undefined, { port, reachedOther: true, removed: true, notice }); } catch { /* best effort */ }
      }
      if (foreign.length) {
        // Said in the log once for each set of forwards found, not at every look while it stays.
        const seen = foreign.map(handlerLine).join('\n');
        if (seen !== foreignLogged) app.log.warn({ foreign: foreign.map(handlerLine) }, 'public.funnel_foreign');
        foreignLogged = seen;
        const role = port === api.config().port ? 'Hatchabot\'s public port' : 'an earlier public port of Hatchabot\'s';
        tally?.notices.push(`Another program on this machine listens on port ${port}, ${role}, and Tailscale Funnel publishes it: Hatchabot left that forward alone. If you did not publish it yourself, remove it with ${foreign.map(handlerOffCommand).join(' and ')}.`);
      }
      if (tally) { tally.removed += removed.length; tally.was = [...tally.was ?? [], ...removed]; }
      if (result.ok) return {};
      if (result.error) app.log.warn({ detail: result.error }, 'public.funnel_cleanup');
      // Only Hatchabot's own forward of a target it handed to Funnel lands at this target's port with another program behind it
      // (funnelOff's madeHere): any other such handler left pending is one at a private port, never tried.
      const ownForward = (target: string) => !!options.handedToFunnel && targetsPort({ hostPort: '', port: 0, targets: [target] }, port);
      const advice = result.noCommand ? `Tailscale is on this machine, or Hatchabot cannot rule it out, but no tailscale command answered, so nothing could be checked. Put the command at /usr/local/bin/tailscale or on the service's PATH (searched: ${TAILSCALE_PLACES}). `
        : result.serveRestore ? 'Funnel publishes the tailnet address (tailscale serve on 443) to the internet. Hatchabot leaves that to you, since removing it can take tailscale serve with it. '
        : result.pendingHandler?.whose === 'other' && ownForward(result.pendingHandler.target) ? `Hatchabot's own Funnel forward reaches another program that listens at ${result.pendingHandler.target} now, and could not be removed. `
        // Something answers at a port of Hatchabot's that this process does not hold: never tried, and not known to be Hatchabot's.
        // Whoever answers there, Hatchabot does not start or finish Off while it is published: said, with the one way on.
        : result.pendingHandler?.whose === 'other' ? `Something listens at ${result.pendingHandler.target}, a port of Hatchabot's at an address this process does not hold, so Hatchabot cannot tell whether the Funnel forward to it is its own or another program's, and left it. While a Funnel forward reaches a port Hatchabot opens, whoever answers there, Hatchabot will not start or finish turning public access off: remove the forward. `
        : result.pendingHandler ? `Hatchabot cannot tell whether the Funnel forward to ${result.pendingHandler.target} is its own or another program's, so it left it. If nothing of yours listens there, remove it. `
        : result.siblingLost ? 'Another mount is no longer published. Check the local service log and restore its publication. '
        : result.mountLeft ? 'Tailscale could not remove a Funnel mount separately. Check tailscale funnel status. ' : '';
      const failure = funnelFailure(code, result.command, advice);
      const unverified = !options.onlyTargeting && result.error && !result.mountLeft && !result.siblingLost;
      return result.privateLeft || unverified ? { ...failure, blockPrivate: true } : failure;
    } catch (err) { code = switchErrorCode(err); }
    return funnelFailure(code);
  };

  /**
   * Funnel stays allowed for a port while any path is left on it: what else
   * is public where Hatchabot published is named, with the command that
   * closes the port (HB-2109). At the ports of the targets it handed to
   * Funnel, and wherever this pass took a forward of its own away: one at
   * the port the address had before that was changed.
   */
  const sayStillPublic = (tally: FunnelTally, entries: FunnelEntry[], targets: Ports[], published: Ports[], binds: ListenerBinding[]): void => {
    const beside = publishedAt(entries, e => published.some(t => t.funnelPort === e.port) || !!tally.was?.some(h => h.hostPort === e.hostPort), targets.map(t => t.port), binds);
    for (const port of new Set(beside.map(h => h.port))) tally.notices.push(stillPublicWords(beside.filter(h => h.port === port)));
  };

  const undo = async (note: ReturnType<typeof readNote>, answering?: Socket, startup?: StartupPorts, tally: FunnelTally = { removed: 0, notices: [] }): Promise<PublicRecovery> => {
    maskedSettings = undefined;
    api.suspendAdmission();
    const { port, funnelPort } = api.config();
    const today = { port, funnelPort };
    let issue: PublicRecovery = note && !('port' in note) ? note : {};
    const saved = note && 'port' in note ? note : undefined;
    const record = readRecord();
    if (record && !Array.isArray(record) && !issue.warning) issue = record;
    const held = Array.isArray(record) ? record : [];
    // An Off nothing could keep, held in this process (HB-1722): its targets go on with the rest.
    const unheld = unkept ?? [];
    // "On" stopped before its Funnel step: its own target was never handed to
    // Funnel, so whatever is at that HTTPS port is someone else's unless it
    // lands on the public listener.
    const untouched = saved?.beforeFunnel ? { port: saved.port, funnelPort: saved.funnelPort } : undefined;
    // Evidence that Hatchabot handed a target to Funnel (R10 asks it: its own exact handler of such a target is
    // removed even when another program answers behind it now, as main did): the note's target as On wrote it after
    // its Funnel step, an Off the note could not keep (the record, or this process), or today's target while
    // public access was on (or with a note that cannot be read, as before). An older port the note carries
    // says only what to clean. Today's target with no evidence (Off on an install whose access is off, with no
    // note) was never handed: it is journaled so (beforeFunnel), and another program's handler there is left
    // alone (HB-1862 review 1, #2).
    const wasOn = api.config().on;
    const handed = (t: Ports): boolean => (!!saved && !saved.beforeFunnel && same(t, saved))
      || held.some(h => same(h, t)) || unheld.some(h => same(h, t)) || ((wasOn || (!!note && !saved)) && same(t, today));
    const targets: CleanupTarget[] = saved ? switchTargets(saved) : [];
    const recorded = targets.length;
    // Verified gone by an earlier pass, as the note, the record or this process keeps it (HB-1707 review 2,
    // HB-1722 review 1): what that HTTPS port publishes now is someone else's unless it lands on the listener.
    const gone = [...targets, ...held, ...unheld].filter(t => t.verified);
    for (const t of held) if (!targets.some(u => same(u, t))) targets.push(t);
    for (const t of unheld) if (!targets.some(u => same(u, t))) targets.push(t);
    const addToday = !targets.some(t => t.port === port && t.funnelPort === funnelPort);
    if (addToday) targets.push(today);
    let expected: PublicIntent = saved ?? today;
    let neverHanded: Ports | undefined;
    // Journal every target before the first removal. A second change of ports
    // or a crash between two commands must leave a complete retry record.
    let noteHoldsAll = !!saved && targets.length === recorded;
    let unjournaled: PublicRecovery | undefined;
    let journaled = false;
    if ((!note || saved) && targets.length > recorded) {
      neverHanded = !saved && same(targets[0]!, today) && !handed(today) ? today : undefined;
      // A never-handed target still has its private check if this pass dies before it: the next start runs the held-Off
      // check and a later pass the private one, as main's full sweep did (release review B, #1).
      const next: PublicIntent = { ...marked(targets[0]!), additionalTargets: targets.slice(1).map(marked), ...(untouched || neverHanded ? { beforeFunnel: true } : {}), ...(neverHanded ? { verifyPrivate: true } : {}) };
      try { writePublicIntent(next, envPath(), saved); expected = { ...saved, ...next }; noteHoldsAll = true; journaled = true; }
      catch (err) { unjournaled = incomplete('Write switch note', switchErrorCode(err)); }
    }
    // What the note cannot hold, the store beside the data does (HB-1707): the
    // next start finds the decision there and keeps the public listener closed.
    let kept = Array.isArray(record) ? held : undefined;
    // A note on disk (readable or not) or a record already holds the decision.
    let decisionKept = !!note || !!record || noteHoldsAll;
    if (!noteHoldsAll && (!record || kept)) {
      try {
        if (targets.some(t => !held.some(h => same(h, t)))) { keepCleanupRecord(records, targets); kept = targets; }
        unjournaled = undefined;
        decisionKept = true;
      } catch (err) { unjournaled ??= incomplete('Keep cleanup record', switchErrorCode(err)); }
    }
    if (unjournaled && !issue.warning) issue = unjournaled;
    // Whether a restart reads public access off is the readback's to say, a failed write or not: on a
    // full disk the write fails with nothing to clear (HB-1722 review 1).
    let settingsOff = true;
    for (const key of PUBLIC_SETTINGS) setLiveSetting(key, undefined);
    for (const key of PUBLIC_SETTINGS) {
      try {
        const wrote = await unsetEnvVar(envPath(), key);
        if (!wrote.ok && !issue.warning) issue = incomplete('Clear public settings', switchErrorCode(wrote));
      } catch (err) { if (!issue.warning) issue = incomplete('Clear public settings', switchErrorCode(err)); }
    }
    try { await verifyPublicSettingsOff(envPath()); }
    catch (err) { settingsOff = false; if (!issue.warning) issue = incomplete('Verify public settings', switchErrorCode(err), 'Check the saved public access settings. '); }
    const settingsIssue = issue;
    issue = {};
    let privateLeft = false;
    const remaining: Ports[] = [];
    const binds = privateBindings(startup);
    for (const target of targets) {
      const flagged = !!untouched && same(target, untouched);
      const verified = gone.some(v => same(v, target));
      // A public listener counts as Hatchabot's only while this process holds it (HB-1862): one that never bound claims no address.
      const options = flagged || verified ? { onlyTargeting: true, bindings: [publicFor(target.port)] }
        : { privatePorts: binds.map(b => b.port), bindings: [...binds, publicFor(target.port)], servePort: servePort(startup), handedToFunnel: handed(target) };
      const left = await removeFunnel(target, options, tally);
      if (left.warning) {
        privateLeft ||= !!left.blockPrivate;
        remaining.push(target);
        if (!issue.warning) issue = left;
        else if (issue.funnelError && issue.command !== left.command) issue = funnelFailure(issue.funnelError);
      }
    }
    // Every pass checks the private listeners, a rollback of an On that never reached Funnel too: funnelOn
    // refuses before its Funnel step for a forward to one (S40 review 2, #2). A database-only journal from any
    // version may be the sole evidence of a private refusal.
    const forwards = await privateForwards(startup);
    sayStillPublic(tally, forwards.entries, targets, targets.filter(t => handed(t) && !gone.some(v => same(v, t))), binds);
    if (!privateLeft) {
      privateLeft = forwards.left;
      // A start that refuses for it cannot be told to run hatchabot reach off, which needs the service: it says what works.
      if (privateLeft && !issue.warning) issue = startup
        ? { warning: `Public cleanup is incomplete. Verify private listeners (EIO). ${forwards.readable ? HELD_START_FIX : tailscaleSilent()}` }
        : incomplete('Verify private listeners', 'EIO', 'Inspect tailscale funnel status. ');
    }
    // The same for a removal that failed because Tailscale did not answer: the start is refused, and says what works (review 1, #6).
    if (startup && privateLeft && !forwards.readable) issue = { warning: `Public cleanup is incomplete. Cannot read Tailscale Funnel status. ${tailscaleSilent()}` };
    const funnelIssue = issue;
    if (settingsIssue.warning) issue = settingsIssue;
    // Left for the next attempt: the decision itself, the targets still published,
    // and those now verified gone (today's included), which later passes remove
    // only where they land on the public listener.
    const next: CleanupTarget[] = targets.map(t => ({ port: t.port, funnelPort: t.funnelPort,
        ...(gone.some(v => same(v, t)) || !remaining.some(r => same(r, t)) ? { verified: true as const } : {}) }));
    // While it holds the decision, the note keeps every target with its mark, as the record does: those still
    // published unmarked, those verified gone marked, so today's, added again at each pass, keeps its mark
    // (HB-1722 reviews 1 and 2). If this write fails the full list is still safe to retry.
    let needsPrivateRecord = false;
    // Whether the note keeps the check a start makes for a private forward: one on disk that cannot be read, or one that says so.
    let privateNoted = (!!note && !saved) || ((!!saved || journaled) && !!expected.verifyPrivate);
    if ((saved || journaled) && issue.warning) {
      const keep = next;
      const [target, ...additionalTargets] = keep;
      const first = { ...target!, ...(privateLeft ? { verifyPrivate: true as const } : {}) };
      const unhanded = untouched ?? neverHanded;
      const flag = unhanded && same(first!, unhanded) ? { beforeFunnel: true as const } : {};
      if ((privateLeft && !expected.verifyPrivate) || JSON.stringify(keep) !== JSON.stringify(switchTargets(expected))) {
        try { writePublicIntent({ ...first!, additionalTargets, ...flag }, envPath(), expected); privateNoted ||= privateLeft; }
        catch (err) {
          issue = incomplete('Update switch note', switchErrorCode(err));
          needsPrivateRecord = privateLeft && !expected.verifyPrivate && !record;
        }
      }
    }
    if (issue.warning && (needsPrivateRecord || (kept && JSON.stringify(next) !== JSON.stringify(kept.map(marked))))) {
      try { keepCleanupRecord(records, next); kept = next; }
      catch (err) { issue = incomplete('Update cleanup record', switchErrorCode(err)); }
    }
    // Neither the note nor the record keeps the check a start makes for a private forward: the mark does, written
    // now, before the listener for tailscale serve is held (S40 review 2, #1; design S99 §3.6).
    recheck = privateLeft && !privateNoted && !kept && !record;
    privateUnkept = recheck ? forwards.toPrivate.map(handlerLine) : [];
    if (recheck && offMark && !markWritten && !inherited?.length) markWritten = markUnkeptOff(offMark);
    const recheckLost = recheck && !markWritten && !inherited?.length;
    // The gate (HB-1861): held while a listing that was read shows a forward to the listener for tailscale serve,
    // released by one that shows none. The answer through it keeps its socket.
    let heldNow: FunnelHandlerRef[] = [];
    if (!startup) {
      if (forwards.toProxy.length) { holdProxy(answering); heldNow = forwards.toProxy; }
      else if (forwards.readable) releaseProxy();
    }
    await api.stopListener(publicSocket(answering));
    if (!issue.warning) {
      try { clearPublicIntent(envPath(), expected); }
      catch (err) { issue = incomplete('Remove switch note', switchErrorCode(err)); }
    }
    if (!issue.warning && kept) {
      try { releaseCleanupRecord(records, kept); }
      catch (err) { issue = incomplete('Remove cleanup record', switchErrorCode(err)); }
    }
    // Neither the note nor the store took the decision, and the saved setting may still say funnel:
    // this process holds it until a look or its stop can write it (HB-1722).
    unkept = undefined;
    if (!decisionKept && !settingsOff && issue.warning) {
      unkept = next;
    }
    syncMark();
    // A start keeps a removal's own command: hatchabot reach off, which a look retries with, needs the service it does not open.
    const extraFunnelWarning = issue !== funnelIssue && (startup ? funnelIssue.warning : funnelIssue.warning?.replace(`Run ${funnelIssue.command}.`, `Run ${retry}.`));
    if (unkept || extraFunnelWarning || heldNow.length || recheckLost) {
      const warning = [issue.warning, unkept && 'Nothing could keep this decision in the settings or cleanup record.',
        extraFunnelWarning, unkept && restartAdvice(), heldNow.length && heldWords(heldNow, !(note && !('port' in note)) && !(record && !Array.isArray(record))),
        recheckLost && 'Nothing could keep the check a start makes for that forward (the note, the cleanup record and the mark beside the database all refused): a restart would not refuse while it is there.'].filter(Boolean).join(' ');
      issue = { ...issue, warning, ...(extraFunnelWarning ? { command: retry, funnelError: funnelIssue.funnelError } : {}) };
    }
    return privateLeft ? { ...(startup ? refusedStart(issue) : issue), ...tallied(tally), blockPrivate: true } : { ...issue, ...tallied(tally) };
  };

  /**
   * A switch of public access under way, on or off or a recovery: one at a
   * time (an `underWay` with one key). A second is refused, and a look
   * meanwhile does not take back the note of the switch in hand.
   */
  const switching = underWay();

  /**
   * Take back what a switch that died left behind (docs/public-access.md,
   * "A crash while switching").
   *
   * 1. The note of an "on" that never finished (publicIntent.ts): whatever
   *    step it died at, everything "on" touches is taken back out: Funnel's
   *    entry, the setting, the address, the listener. Public access ends up
   *    OFF, never half on.
   * 2. No note, public access off, and Funnel has an entry pointing at the
   *    public listener's port (an "off" that Tailscale refused, an entry made
   *    by hand): the port is closed, so the entry serves nothing, but the
   *    next thing to open that port would be on the internet. Removed, and
   *    only what lands on the public listener: another service the owner
   *    publishes at Hatchabot's HTTPS port stays (HB-1723).
   * 3. An Off nothing could keep (HB-1722), at a status look: Off again, as
   *    for a held one, so a disk freed meanwhile takes the decision.
   */
  /** Other programs that are public beside Hatchabot now, in words (HB-2109). */
  const beside = () => besideNow(api.config(), privateBindings());

  const recover = async (when: 'startup' | 'status', answering?: Socket, inspected?: (pending: boolean) => void, bindings?: { main: number; proxy: number }): Promise<PublicRecovery> => {
    if (switching.has()) return {};
    const intent = readNote();
    // An Off the settings folder could not keep counts as a note (HB-1707).
    const record = readRecord();
    const markIssue = inspectMarks();
    inspected?.(!!intent || !!record || !!markIssue || !!inherited?.length);
    let markedRecovery: PublicRecovery | undefined;
    const markedNote = intent && (!('port' in intent) || intent.verifyPrivate);
    if (when === 'startup' && (markIssue || inherited?.length || markedNote)) {
      const tally: FunnelTally = { removed: 0, notices: [] };
      try {
        const listeners = privateBindings(bindings);
        // Its dedicated listener stays closed during an inconclusive listing. Preserve the saved forward.
        const publicPort = !markIssue || !resumePublic() || intent || record ? api.config().port : undefined;
        const stopped = new AbortController();
        const heard = shutdown?.onStop('held-Off start', () => stopped.abort());
        const status = await funnelStatusForStart(stopped.signal).finally(() => heard?.());
        if (!status.readable) throw new Error('Cannot read Tailscale Funnel status.');
        const published = [...new Set(listeners.filter(b => status.entries.some(e =>
          targetsPort(e, b.port) && mayReachPrivateListener(e, [b]))).map(b => b.port))];
        // A forward to a listener this start has opened or will open refuses it, whoever answers there now (S99 review 1, #1).
        for (const port of published) {
          const left = await removeFunnel({ port, funnelPort: api.config().funnelPort }, {
            onlyTargeting: true, bindings: listeners.filter(b => b.port === port), privateTarget: true, servePort: servePort(bindings),
          }, tally);
          if (left.warning) throw new Error(left.warning);
        }
        // The public listener's port is judged apart: it stays closed while Off is held, so another program's
        // forward there gets a notice, and one that cannot be told or removed a warning; neither refuses the start.
        const own = publicPort !== undefined ? publicFor(publicPort) : undefined;
        const checkedPublic = !!own && status.entries.some(e => targetsPort(e, own.port) && mayReachPrivateListener(e, [own]));
        const publicLeft = own && checkedPublic
          ? await removeFunnel({ port: own.port, funnelPort: api.config().funnelPort }, { onlyTargeting: true, bindings: [own] }, tally) : {};
        // After several removals, judge the whole configuration together. A port
        // assigned later by the kernel cannot be ruled out while a forward remains.
        const final = published.length || checkedPublic ? await funnelStatus() : status;
        if (!final.readable || final.entries.some(e => mayReachPrivateListener(e, listeners))) {
          throw new Error('Funnel may still forward to a Hatchabot listener.');
        }
        // What the start removed goes on the record, as a look's removals do (HB-1862 review 1, #8).
        if (tally.removed) {
          try { security.record('public.funnel_leftover', undefined, { when, heldOff: true, removed: true }); } catch { /* best effort */ }
        }
        markedRecovery = { ...(tally.removed ? { leftoverRemoved: true } : {}), ...tallied(tally),
          ...(publicLeft.warning ? { warning: publicLeft.warning, command: publicLeft.command, funnelError: publicLeft.funnelError } : {}) };
        // A predecessor's marks hold nothing once the saved settings read back off and a listing that was read shows
        // no forward to a private listener: let go, so a Tailscale that is slow at a later boot, or gone, does not
        // refuse every start until an On (design S99 §3.6, review 1 #9). Anything left to judge at the public port keeps them.
        if (inherited?.length && !markIssue && !publicLeft.warning) {
          try { await verifyPublicSettingsOff(envPath()); clearUnkeptOffMarks(inherited); inherited = []; }
          catch { /* the settings may still say on, or a mark would not go: they hold on */ }
        }
      } catch (err) {
        return { blockPrivate: true, ...tallied(tally), warning: `Cannot verify held-Off startup. ${(err as Error).message} ${/^Cannot read Tailscale Funnel status/.test((err as Error).message)
          ? tailscaleSilent() : HELD_START_FIX}` };
      }
    }
    // A directory that becomes readable and contains no predecessor's mark
    // resumes the original settings through the normal listener checks.
    if (maskedSettings && inherited?.length === 0 && !intent && !record && !unkept) {
      const release = switching.enter();
      try {
        if (resumePublic()) {
          const cfg = api.config();
          const st = await funnelStatus();
          if (!st.readable || !st.entries.some(e => e.port === cfg.funnelPort && targetsPort(e, cfg.port))) {
            return { warning: 'The saved public address could not be verified. Check tailscale funnel status, choose Retry cleanup at the private address, then turn on public access again.' };
          }
        }
        for (const [key, value] of maskedSettings) setLiveSetting(key, value);
        maskedSettings = undefined;
        if (when === 'status' && api.config().on) await api.syncListener();
      } finally { release(); }
    }
    const cfg = api.config();
    // An Off nothing could keep is retried as a held one is (HB-1722): its first write that succeeds hands it to the note or the store.
    // So is a pass whose private check nothing on disk but the mark could keep (design S99 §3.6): until one finds the forward gone.
    if (intent || record || unkept || recheck) {
      const held = switching.enter();
      try {
        const unreadable = intent && !('port' in intent) ? intent : record && !Array.isArray(record) ? record : undefined;
        if (unreadable) {
          api.suspendAdmission();
          await api.stopListener(publicSocket(answering));
          if (when === 'startup' && record && !Array.isArray(record)) {
            const forwards = await privateForwards(bindings);
            // Refused, it says why and what works with the service stopped, as undo's refusals do (release review B of wave 13, #2).
            if (forwards.left) return { ...refusedStart(unreadable), warning: `${refusedStart(unreadable).warning} ${forwards.readable ? HELD_START_FIX : tailscaleSilent()}`, blockPrivate: true };
          }
          return unreadable;
        }
        const tally: FunnelTally = { removed: 0, notices: [] };
        const left = await undo(intent, answering, bindings, tally);
        // "Removed" only for what was (HB-1862).
        const detail = { when, ...(left.warning ? left : { ...(tally.removed ? { funnelRemoved: true } : {}), ...tallied(tally) }) };
        app.log.warn(detail, 'public.recovered');
        try { security.record('public.recovered', undefined, detail); } catch { /* best effort */ }
        return left.warning ? left : { rolledBack: true, ...tallied(tally) };
      } finally { held(); }
    }
    if (markIssue) return { warning: markIssue };
    if (markedRecovery) return markedRecovery;
    // On: another program public at the same port is named at each look. The start says it once the listener is open, waiting for nothing (HB-2109).
    if (cfg.on) {
      const said = when === 'status' ? await beside().catch(() => undefined) : undefined;
      return said ? { notice: said.words } : {};
    }
    // Under a test runner nothing reads this machine's real Tailscale; tests name their own stand-in.
    if (inTests) return {};
    const release = switching.enter();
    try {
      const st = await funnelStatus().catch(() => ({ readable: false, entries: [] }));
      if (!st.readable || !st.entries.some((e) => targetsPort(e, cfg.port))) { foreignOnly = undefined; return {}; }
      // The same forwards, judged another program's at the last look, and something still answers there: said again, no pass.
      const listing = JSON.stringify([cfg, st.entries.filter((e) => targetsPort(e, cfg.port))]);
      if (foreignOnly?.listing === listing && await probe('127.0.0.1', cfg.port).catch(() => 'unknown') === 'answered') return { notice: foreignOnly.notice };
      // Only what lands on the public listener: whatever else Funnel publishes at Hatchabot's HTTPS port is someone else's (HB-1723).
      // And only a forward nobody answers behind: another program listening there keeps its own, with a notice (HB-1862).
      const tally: FunnelTally = { removed: 0, notices: [] };
      const left = await removeFunnel(cfg, { onlyTargeting: true, bindings: [publicFor(cfg.port)] }, tally);
      sayStillPublic(tally, st.entries, [cfg], [], privateBindings());
      const notice = tallied(tally).notice;
      foreignOnly = !left.warning && !tally.removed && notice ? { listing, notice } : undefined;
      // Said, logged and recorded as removed only when something was.
      if (left.warning || tally.removed) {
        app.log.warn({ when, ...left }, 'public.funnel_leftover');
        try { security.record('public.funnel_leftover', undefined, { when, port: cfg.port, removed: tally.removed > 0 }); } catch { /* best effort */ }
      }
      return left.warning ? { ...left, ...tallied(tally) } : { ...(tally.removed ? { leftoverRemoved: true } : {}), ...tallied(tally) };
    } finally { release(); }
  };

  /**
   * The saved public settings cleared, and read back as the service would load
   * them: the readback decides, a failed write or not (HB-1722 review 1), and
   * says whether a restart then opens nothing. The write may take `writeMs`;
   * the readback, once begun, what `readMs` says then. Either out of time:
   * false.
   */
  const settingsCleared = async (writeMs: number, readMs: () => number): Promise<boolean> => {
    const write = async () => { try { await unsetEnvVar(envPath(), ...PUBLIC_SETTINGS); } catch { /* the readback decides */ } return true; };
    if (!(await inTime(write(), writeMs))) return false;
    const ms = readMs();
    const readback = async () => { try { await verifyPublicSettingsOff(envPath(), process.platform, process.execPath, ms); return true; } catch { return false; } };
    return inTime(readback(), ms);
  };
  /**
   * The stop's last try at an Off nothing could keep (HB-1722), once the drain
   * is over (an Off still answering when the stop began has finished) and
   * before the database closes: the store first, else the saved settings,
   * within the time the stop has left. Either is enough for the next start to
   * read public access off. Neither: the log says what a restart can do.
   *
   * Both keep stopReserveMs of what the stop has left for the steps after:
   * the settings write has half the stop's time at most, and never more than
   * what is left but the reserve, so a hung settings folder leaves the
   * checkpoint and the database's close theirs however long the drain took.
   * The readback, once begun, has all that is left but the reserve, not only
   * the write's share: a loaded machine could take longer than the share
   * over it alone, and the stop would have said a restart could reopen what
   * the settings read back as off (HB-1750).
   */
  if (shutdown) shutdown.onDispose('public access off', async () => {
    if (!unkept) return;
    try { keepCleanupRecord(records, unkept); unkept = undefined; return; }
    catch { /* the store still refuses: the settings, then */ }
    const left = Math.min(remainingCleanupMs(), shutdown.deadlineMs), began = performance.now();
    const reserve = stopReserveMs(shutdown.deadlineMs, left);
    const readLeft = () => left - reserve - (performance.now() - began);
    if (await settingsCleared(Math.min(shutdown.deadlineMs / 2, left - reserve), readLeft)) { unkept = undefined; return; }
    app.log.error({ targets: unkept }, `public.off_unkept: could not finish turning public access off. ${restartAdvice()}`);
  });
  // After that last try (the disposals run in turn): its mark goes if it kept the Off, and stays if it did not.
  // A private check nothing could keep, not even the mark (design S99 §4, R7): the next start will not look for that forward, so the log names it.
  if (shutdown) shutdown.onDispose('public access off mark', () => {
    syncMark();
    if (recheck && !markWritten && !inherited?.length) {
      app.log.error({ forwards: privateUnkept }, 'public.private_unkept: nothing could keep the check a start makes for a Funnel forward to a private listener, so the next start will not refuse while it is there: remove it (tailscale funnel status shows it) before starting Hatchabot');
    }
  });
  /** An Off this process holds because nothing could keep it (HB-1722): On is refused while it is. */
  const unkeptOff = (): CleanupTarget[] | undefined => unkept;
  return { api, inTests, recover, beside, switching, undo, readNote, readRecord, unkeptOff, inspectMarks, heldOffReason, holdsOffMark, releaseInheritedOff, probe };
}

export function registerReachRoutes(app: FastifyInstance, deps: ReachDeps, publicSwitch: ReturnType<typeof createPublicSwitch>): void {
  if (!publicSwitch) return;
  const { api, inTests, recover, switching, undo, readNote, readRecord, unkeptOff, inspectMarks, heldOffReason, releaseInheritedOff, probe } = publicSwitch;
  const { store, secrets, security } = deps;
  const mainPort = deps.mainPort ?? envSettings.appPort.read;

  /**
   * Telegram, to someone already linked: through a bot that has talked to
   * them and whose token their own side holds (their agents', or the machine
   * owner's; the manager first). The same rule as a password reset link.
   */
  const telegram = async (ownerId: string, text: string): Promise<boolean> => {
    const tgId = store.adoptionRecovery.forDelivery(ownerId, 'telegram', store.knownChannelUserId(ownerId));
    if (!tgId) return false;
    const owners = new Set(store.machineOwners());
    const mayCarry = (a: Agent) => a.ownerId === ownerId || owners.has(a.ownerId);
    const candidates = store.listAllActiveAgents()
      .filter((a) => a.state === 'RUNNING' && mayCarry(a) && store.listAllowedChannelUserIds(a.id).includes(tgId))
      .sort((x, y) => Number(!!y.ops) - Number(!!x.ops));
    for (const a of candidates) {
      const ch = store.getChannelForAgent(a.id, 'telegram');
      const token = ch ? await secrets.get(ch.secretRef).catch(() => undefined) : undefined;
      if (!token) continue;
      const ok = await (deps.fetchImpl ?? fetch)(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: tgId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(8000),
      }).then(async (r) => r.ok && ((await r.json().catch(() => ({}))) as { ok?: boolean }).ok === true).catch(() => false);
      if (ok) return true;
    }
    return false;
  };

  api.setProbes({
    telegram,
    appUrl: deps.appUrlFor,
    // Under a test runner nothing probes this machine's real timer or Tailscale; tests supply their own.
    ...(inTests ? {} : {
      autoUpgrade: () => autoUpgradeStatus(),
      funnelOnPrivatePort,
    }),
  });

  const ownerOnly = (req: FastifyRequest): string | undefined => {
    if (internalPrincipal(req)) return 'A person does this, signed in themselves.';
    return deps.ownsLocalHost(req) ? undefined : OWNER_ONLY;
  };

  const withoutSecondFactor = (): Array<{ name: string; chatOnlyGuest: boolean }> =>
    store.listLocalAccounts()
      .filter((a) => !a.disabled && a.pwHash !== '' && !api.hasOwnerRights(a.id))
      .map((a) => ({ a, need: api.secondFactorNeed(a.id) }))
      .filter((x) => x.need === 'missing' || x.need === 'guest')
      .map((x) => ({ name: x.a.username, chatOnlyGuest: store.isChatOnlyGuest(x.a.id) }));

  /** Where the private listeners answer: the app's own addresses, and the listener for tailscale serve. */
  const ownAddresses = (): HeldAddress[] => {
    const held = app.addresses();
    return [...(held.length ? held : [{ address: '127.0.0.1', port: mainPort() }]), { address: '127.0.0.1', port: proxyPort() }];
  };

  const statusBody = async (opts: { preflight?: boolean; evaluated?: boolean } = {}) => {
    if (!opts.evaluated) await api.evaluate();
    const st = api.status();
    const preflight = opts.preflight ? await funnelPreflight({ port: st.port, funnelPort: st.funnelPort, own: ownAddresses() }).catch(() => undefined) : undefined;
    return {
      on: st.on, serving: st.serving, listening: st.listening,
      provider: 'funnel',
      heldOffReason: heldOffReason(),
      url: st.url ?? null,
      port: st.port, funnelPort: st.funnelPort,
      invitedOnly: api.config().invitedOnly,
      guestsWithoutSecondFactor: api.config().guestsWithoutSecondFactor,
      guestsConfirmText: GUESTS_CONFIRM_TEXT,
      // Who would be stopped at the public address today for want of a second factor (and which of them the guest switch lets in).
      withoutSecondFactor: withoutSecondFactor(),
      safeguards: st.checks,
      failing: st.failing.map((c) => c.id),
      checkedAt: st.checkedAt,
      confirmText: PUBLIC_CONFIRM_TEXT,
      ...(preflight ? { tailscale: preflight } : {}),
    };
  };

  app.get<{ Querystring: { preflight?: string } }>('/v1/public-access', async (req, reply) => {
    const no = ownerOnly(req);
    if (no) return reply.code(403).send({ error: no });
    // Looking is also when leftovers are found: a Funnel entry on a closed port, a switch that died.
    // Its own socket keeps its answer through the public listener's close and the proxy's hold (HB-1861).
    const answering = isPublic(req) || viaProxy(req) ? req.raw.socket : undefined;
    if (answering) reply.header('connection', 'close');
    const recovered = await recover('status', answering);
    return { ...(await statusBody({ preflight: req.query.preflight === '1' })), ...(recovered.rolledBack || recovered.leftoverRemoved || recovered.warning || recovered.notice ? { recovered } : {}) };
  });

  /**
   * The owner's deliberate exception: chat-only guests (store.isChatOnlyGuest)
   * may use the public address without a second factor. Off unless turned
   * on here, with a confirmation that says what it costs; turning it ON is
   * done at the private address only. Everyone else with a password needs a
   * second factor whatever this says.
   */
  app.post<{ Body: { on?: boolean; confirm?: boolean } }>('/v1/public-access/guests', async (req, reply) => {
    const no = ownerOnly(req);
    if (no) return reply.code(403).send({ error: no });
    const on = req.body?.on === true;
    if (typeof req.body?.on !== 'boolean') return reply.code(400).send({ error: 'on must be true or false.' });
    if (on && isPublic(req)) return reply.code(403).send({ error: 'This is turned on from the private address.' });
    if (on && req.body?.confirm !== true) return reply.code(400).send({ error: `${GUESTS_CONFIRM_TEXT} Confirm to go on.`, needsConfirm: true, confirmText: GUESTS_CONFIRM_TEXT });
    const wrote = on
      ? await writeEnvVar(envPath(), 'HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR', '1', () => true, 'Written by Hatchabot: chat-only guests use the public address without a second factor (the owner\'s choice).')
      : await unsetEnvVar(envPath(), 'HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR', 'AGENTCLAW_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR');
    if (!wrote.ok) return reply.code(409).send({ error: wrote.code === 'ENOTSUP' ? wrote.error : `Write settings (${switchErrorCode(wrote)})` });
    setLiveSetting('HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR', on ? '1' : undefined);
    security.record('public.guests_without_second_factor', req.principal?.ownerId, { on });
    deps.trace('public.guests_without_second_factor', { on });
    // Off: a guest's open console at the public address closes with the exception (the sweep after this request).
    return statusBody();
  });

  /** The "Only invited people" switch. It cannot be turned off while public access is on. */
  app.post<{ Body: { on?: boolean } }>('/v1/public-access/invited-only', async (req, reply) => {
    const no = ownerOnly(req);
    if (no) return reply.code(403).send({ error: no });
    const on = req.body?.on === true;
    if (!on && api.config().on) return reply.code(409).send({ error: 'Turn public access off first: it stands on this switch.' });
    const wrote = on
      ? await writeEnvVar(envPath(), 'HATCHABOT_PUBLIC_INVITED_ONLY', '1', () => true, 'Written by Hatchabot: at the public address only invited people sign in.')
      : await unsetEnvVar(envPath(), 'HATCHABOT_PUBLIC_INVITED_ONLY', 'AGENTCLAW_PUBLIC_INVITED_ONLY');
    if (!wrote.ok) return reply.code(409).send({ error: wrote.code === 'ENOTSUP' ? wrote.error : `Write settings (${switchErrorCode(wrote)})` });
    setLiveSetting('HATCHABOT_PUBLIC_INVITED_ONLY', on ? '1' : undefined);
    deps.trace('public.invited_only', { on });
    return statusBody();
  });


  app.post<{ Body: { confirm?: boolean } }>('/v1/public-access/on', async (req, reply) => {
    const no = ownerOnly(req);
    if (no) return reply.code(403).send({ error: no });
    // The route table already refuses this at the public address; the second lock.
    if (isPublic(req)) return reply.code(403).send({ error: 'Public access is turned on from the private address.' });
    if (req.body?.confirm !== true) {
      return reply.code(400).send({ error: `${PUBLIC_CONFIRM_TEXT} Confirm to go on.`, needsConfirm: true, confirmText: PUBLIC_CONFIRM_TEXT });
    }
    const held = switching.tryEnter();
    if (!held) return reply.code(409).send({ error: 'Public access is being switched right now.' });
    let switchStarted = false;
    // Every rollback below may hold the listener for tailscale serve (HB-1861): an On made through it keeps its answer, and closes after.
    const answering = viaProxy(req) ? req.raw.socket : undefined;
    const rollback = (): Promise<PublicRecovery> => {
      if (answering) reply.header('connection', 'close');
      return undo(readNote(), answering);
    };
    try {
      const pending = readNote() ?? readRecord() ?? unkeptOff();
      if (pending) {
        await api.stopListener();
        return reply.code(409).send({ error: Array.isArray(pending) || 'port' in pending ? 'Public cleanup is incomplete. Run hatchabot reach off.' : pending.warning });
      }

      const markIssue = inspectMarks();
      if (markIssue) return reply.code(409).send({ error: markIssue });
      // 1. Every safeguard, judged now. The answer names each one that is off.
      const failing = (await api.evaluate()).filter((c) => !c.ok);
      if (failing.length) {
        return reply.code(409).send({
          error: `Not yet: ${failing.map((c) => c.title).join('; ')}.`,
          failing: failing.map((c) => ({ id: c.id, letter: c.letter, title: c.title, detail: c.detail, fix: c.fix })),
        });
      }
      if (api.status().serving) return { ...(await statusBody({ evaluated: true })), alreadyOn: true };
      // 2. What Funnel itself needs, each missing piece with where to fix it.
      const pre = await funnelPreflight({ port: api.config().port, funnelPort: api.config().funnelPort, own: ownAddresses() });
      if (!pre.ok) return reply.code(409).send({ error: `Tailscale Funnel is not ready: ${pre.missing.map((m) => m.what).join(' ')}`, missing: pre.missing });
      // 3. The note that this has begun, BEFORE anything is changed: if the
      //    process dies at any step below, the next start finds it and takes
      //    every step back (recover, above). Until Funnel is reached the note
      //    says so, and a cleanup from it leaves whatever Funnel publishes on
      //    that HTTPS port alone (HB-1707).
      const cfg = { port: api.config().port, funnelPort: api.config().funnelPort };
      // Nothing else may answer at the public listener's address: Funnel would publish it, and on macOS the
      // bind can succeed beside it (S99 review 1, #12). Refused before anything is written.
      if (api.publicBinding()?.port !== cfg.port && await probe('127.0.0.1', cfg.port).catch(() => 'unknown') === 'answered') {
        return reply.code(409).send({ error: `Something already listens on 127.0.0.1:${cfg.port}: choose another HATCHABOT_PUBLIC_PORT or stop it.` });
      }
      const note: PublicIntent = { ...cfg, beforeFunnel: true, ...(publicSwitch.holdsOffMark() ? { verifyPrivate: true } : {}) };
      try { writePublicIntent(note, envPath()); }
      catch (err) { return reply.code(409).send({ error: `Write switch note (${switchErrorCode(err)}), so nothing was changed.` }); }
      switchStarted = true;
      const releaseAdmission = api.holdAdmission();
      // 4. The listener, then Funnel pointed at it and at nothing else.
      setLiveSetting('HATCHABOT_PUBLIC_ACCESS', 'funnel');
      const listen = await api.syncListener();
      if (!listen.listening) {
        const left = await rollback();
        return reply.code(409).send({ error: listen.error ?? 'Open public listener (EIO)', ...left });
      }
      // funnelOn calls back only once its own checks pass, just before the
      // command: from then on the note says Funnel may have changed.
      const fun = await funnelOn(cfg.port, cfg.funnelPort, mainPort(), proxyPort(), () => writePublicIntent(cfg, envPath(), note), { dns: pre.dns, own: ownAddresses() });
      if (!fun.ok || !fun.url) {
        app.log.warn({ reason: fun.missing?.map((m) => `${m.what} ${m.fix}`) ?? fun.error }, 'public.funnel_refused');
        return reply.code(409).send({ error: 'Turn on Funnel (EIO)', ...(fun.missing ? { missing: fun.missing } : {}), ...await rollback() });
      }
      // 5. Remember it, so a restart serves the same thing (and the doctor sees it).
      setLiveSetting('HATCHABOT_PUBLIC_ACCESS_URL', fun.url);
      const w1 = await writeEnvVar(envPath(), 'HATCHABOT_PUBLIC_ACCESS', 'funnel', () => true, 'Written by Hatchabot: public access (docs/public-access.md).');
      const w2 = w1.ok ? await writeEnvVar(envPath(), 'HATCHABOT_PUBLIC_ACCESS_URL', fun.url, () => true) : w1;
      if (!w2.ok) {
        const left = await rollback();
        return reply.code(409).send({ error: 'Save public settings (EIO)', ...left });
      }
      // 6. Judged again with the public address known (a passkey counts only if it was made for this host).
      const after = (await api.evaluate()).filter((c) => !c.ok);
      if (after.length || !api.readyToServe()) {
        const left = await rollback();
        return reply.code(409).send({ error: 'Public access failed its final safeguard check.', failing: after, ...left });
      }
      try { releaseInheritedOff(); }
      catch (err) {
        const left = await rollback();
        return reply.code(409).send({ error: `Remove held-Off mark (${switchErrorCode(err)}). Check write access to the database folder, then turn public access on again.`, ...left });
      }
      // funnelOn's own after-check found no forward to a private listener: the listener for tailscale serve opens again.
      releaseProxy();
      const status = await statusBody({ evaluated: true });
      security.record('public.on', req.principal?.ownerId, { url: fun.url, provider: 'funnel' });
      deps.trace('public.on', { url: fun.url });
      clearPublicIntent(envPath(), cfg);
      releaseAdmission();
      return { ...status, serving: api.status().serving, turnedOn: true };
    } catch (err) {
      // A step threw instead of answering: the same undo as a step that failed.
      const left = switchStarted ? await rollback() : {};
      return reply.code(500).send({ error: `Switch public access (${switchErrorCode(err)})`, ...left });
    } finally {
      held();
    }
  });

  app.post('/v1/public-access/off', async (req, reply) => {
    const no = ownerOnly(req);
    if (no) return reply.code(403).send({ error: no });
    const held = switching.tryEnter();
    if (!held) return reply.code(409).send({ error: 'Public access is being switched right now.' });
    try {
      const was = api.config().on;
      const answering = isPublic(req) || viaProxy(req) ? req.raw.socket : undefined;
      if (answering) reply.header('connection', 'close');
      const tally: FunnelTally = { removed: 0, notices: [] };
      const out = await undo(readNote(), answering, undefined, tally);
      const event = out.warning ? 'public.cleanup_incomplete' : 'public.off';
      // It is off by now: on a full disk, which refuses the record, that is what is answered (HB-2167).
      try { if (was || out.warning) security.record(event, req.principal?.ownerId, out.warning ? { ...out } : { ...(tally.removed ? { funnelRemoved: true } : {}), ...(out.notice ? { notice: out.notice } : {}) }); }
      catch (err) { app.log.warn({ err: String(err) }, 'public.record_failed'); }
      deps.trace(event, { ...out });
      if (out.warning) reply.code(409);
      return { on: false, serving: false, ...out, ...(out.warning ? { error: out.warning } : {}) };
    } finally {
      held();
    }
  });

  /** The public address as a QR code, for the phone that is not on the tailnet. */
  app.get('/v1/public-access/qr.svg', async (req, reply) => {
    const no = ownerOnly(req);
    if (no) return reply.code(403).send({ error: no });
    const url = api.status().url;
    if (!api.config().on || !url) return reply.code(409).send({ error: 'Public access is off.' });
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return reply.header('cache-control', 'no-store').type('image/svg+xml').send(svg);
  });

  // ---- the record, the notices, signing someone out ---------------------------

  app.get('/v1/security/log', async (req, reply) => {
    const no = ownerOnly(req);
    if (no) return reply.code(403).send({ error: no });
    const names = new Map<string, string>();
    const nameOf = (id?: string) => {
      if (!id) return undefined;
      if (!names.has(id)) names.set(id, store.localAccount(id)?.username ?? store.emailForOwner(id) ?? id);
      return names.get(id);
    };
    return { entries: store.listSecurityLog(200).map((e) => ({ ...e, who: nameOf(e.ownerId) })) };
  });

  app.get('/v1/security/notices', async (req) => {
    const me = req.principal?.ownerId;
    if (!me || internalPrincipal(req)) return { notices: [] };
    return { notices: store.listSecurityNotices(me, { unseenOnly: true }), canSignOutOthers: deps.ownsLocalHost(req) };
  });

  app.post<{ Params: { id: string } }>('/v1/security/notices/:id/seen', async (req, reply) => {
    const me = req.principal?.ownerId;
    if (!me || internalPrincipal(req)) return reply.code(401).send({ error: 'auth required' });
    return { ok: security.noticeSeen(me, req.params.id) };
  });

  app.get('/v1/security/devices', async (req) => {
    const me = req.principal?.ownerId;
    if (!me || internalPrincipal(req)) return { devices: [] };
    return { devices: store.listDevices(me) };
  });

  /** The machine's owner ends every session of one person: every browser, every command-line token. */
  app.post<{ Params: { ownerId: string } }>('/v1/security/sign-out/:ownerId', async (req, reply) => {
    const no = ownerOnly(req);
    if (no) return reply.code(403).send({ error: no });
    const target = req.params.ownerId;
    const known = store.localAccount(target) || store.emailForOwner(target) !== undefined || store.listSecurityLog(1, target).length > 0;
    if (!known) return reply.code(404).send({ error: 'Not found' });
    // Their sessions everywhere, their command-line tokens and the browsers remembered end; on the record as the owner's doing.
    const cliTokens = security.endSessions(target, { recordBy: { by: req.principal?.ownerId } });
    deps.trace('security.signed_out_everywhere', { target, cliTokens });
    return { ok: true, cliTokens };
  });
}
