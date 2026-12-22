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
import { isPublic } from '../trust.js';
import { autoUpgradeStatus } from '../../ops/autoUpgrade.js';
import { funnelOff, funnelOn, funnelPreflight, funnelStatus, type FunnelOffOptions, type ListenerBinding, mayReachPrivateListener, targetsPort, unsetEnvVar, writeEnvVar } from '../../ops/tailnet.js';
import { clearPublicIntent, keepCleanupRecord, readCleanupRecord, readPublicIntent, releaseCleanupRecord, writePublicIntent, switchErrorCode, switchTargets, type CleanupTarget, type PublicIntent, type SwitchTarget } from '../../ops/publicIntent.js';
import type { PublicCleanupStore } from '../../store/publicCleanupStore.js';
import { proxyListenerState, proxyPort } from '../proxyListener.js';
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
export const PUBLIC_CONFIRM_TEXT = 'This makes your sign-in page reachable from the internet.';
export const GUESTS_CONFIRM_TEXT = 'This lets chat-only guests use the public address with their password alone. Anyone who learns, guesses or phishes a guest\'s password can then read and send in that guest\'s chats from the internet.';

/** What a start (or a status check) found left over from a switch that died, and took back. */
export interface PublicRecovery {
  blockPrivate?: boolean;
  /** "On" had begun and never finished: all of it was taken back. */
  rolledBack?: boolean;
  /** A Funnel entry pointed at the public port while public access was off: removed. */
  leftoverRemoved?: boolean;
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

export function createPublicSwitch(app: FastifyInstance, api: PublicAccessApi | undefined, security: Security, records: PublicCleanupStore, shutdown?: AppShutdown, opsBinding?: () => ListenerBinding | undefined) {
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
  };
  const syncMark = () => {
    if (!offMark) return;
    if (unkept && !markWritten && !inherited?.length) markWritten = markUnkeptOff(offMark);
    else if (!unkept && markWritten) {
      try { clearUnkeptOffMarks([offMarkPath(offMark)]); markWritten = false; }
      catch { /* Retry at the next Off or stop. */ }
    }
  };
  const restartAdvice = () => markWritten || inherited?.length
    ? 'The mark beside the database means a restart keeps public access off.'
    : 'Until hatchabot reach off succeeds, a restart can turn public access back on.';
  const inTests = !!process.env.VITEST && !process.env.HATCHABOT_TAILSCALE_BIN?.trim();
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
  const privateBindings = (startup?: StartupPorts, verifyingRefusal = false): ListenerBinding[] => {
    const ports = { ...api.privatePorts(), ...startup };
    const main = app.addresses().filter(address => typeof address !== 'string');
    const proxy = proxyListenerState();
    const proxyBound = !startup && proxy?.listening;
    const proxyFailed = proxy?.listening === false && proxy.port === ports.proxy;
    return [
      ...(main.length ? main : [{ port: ports.main, address: readSetting('HATCHABOT_BIND') }]),
      opsBinding?.() ?? { port: ports.ops, address: readSetting('HATCHABOT_OPS_BIND') },
      { port: ports.embed, address: envSettings.embedBind.read() ?? undefined },
      { port: proxyBound ? proxy.port : ports.proxy, address: '127.0.0.1', unconfirmed: proxyFailed || (!!startup && verifyingRefusal) },
    ];
  };
  const privateStillPublished = async (startup?: StartupPorts): Promise<boolean> => {
    const status = await funnelStatus().catch(() => ({ readable: false, entries: [] }));
    const binds = privateBindings(startup);
    return !status.readable || status.entries.some(e => mayReachPrivateListener(e, binds));
  };
  /** A target never handed to Funnel loses only what lands on its public listener. */
  const removeFunnel = async ({ port, funnelPort }: Ports, options: FunnelOffOptions): Promise<PublicRecovery> => {
    let code = 'EIO';
    try {
      const result = await funnelOff(port, funnelPort, options);
      if (result.ok) return {};
      if (result.error) app.log.warn({ detail: result.error }, 'public.funnel_cleanup');
      const advice = result.siblingLost ? 'Another mount is no longer published. Check the local service log and restore its publication. '
        : result.mountLeft ? 'Tailscale could not remove a Funnel mount separately. Check tailscale funnel status. ' : '';
      const failure = funnelFailure(code, result.command, advice);
      const unverified = !options.onlyTargeting && result.error && !result.mountLeft && !result.siblingLost;
      return result.privateLeft || unverified ? { ...failure, blockPrivate: true } : failure;
    } catch (err) { code = switchErrorCode(err); }
    return funnelFailure(code);
  };

  const undo = async (note: ReturnType<typeof readNote>, answering?: Socket, startup?: StartupPorts, explicitOff = false): Promise<PublicRecovery> => {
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
    // Journal every target before the first removal. A second change of ports
    // or a crash between two commands must leave a complete retry record.
    let noteHoldsAll = !!saved && targets.length === recorded;
    let unjournaled: PublicRecovery | undefined;
    let journaled = false;
    if ((!note || saved) && targets.length > recorded) {
      const next: PublicIntent = { ...marked(targets[0]!), additionalTargets: targets.slice(1).map(marked), ...(untouched ? { beforeFunnel: true } : {}) };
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
    const binds = privateBindings(startup, !!saved?.verifyPrivate || !!record);
    for (const target of targets) {
      const flagged = !!untouched && same(target, untouched);
      const verified = gone.some(v => same(v, target));
      const options = flagged || verified ? { onlyTargeting: true }
        : { privatePorts: binds.map(b => b.port), bindings: [...binds, { port: target.port, address: '127.0.0.1' }] };
      const left = await removeFunnel(target, options);
      if (left.warning) {
        privateLeft ||= !!left.blockPrivate;
        remaining.push(target);
        if (!issue.warning) issue = left;
        else if (issue.funnelError && issue.command !== left.command) issue = funnelFailure(issue.funnelError);
      }
    }
    // A database-only journal from any version may be the sole evidence of a private refusal.
    if ((explicitOff || !untouched || saved?.verifyPrivate || record) && !privateLeft) {
      privateLeft = await privateStillPublished(startup);
      if (privateLeft && !issue.warning) issue = incomplete('Verify private listeners', 'EIO', 'Inspect tailscale funnel status. ');
    }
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
    if ((saved || journaled) && issue.warning) {
      const keep = next;
      const [target, ...additionalTargets] = keep;
      const first = { ...target!, ...(privateLeft ? { verifyPrivate: true as const } : {}) };
      const flag = untouched && same(first!, untouched) ? { beforeFunnel: true as const } : {};
      if ((privateLeft && !expected.verifyPrivate) || JSON.stringify(keep) !== JSON.stringify(switchTargets(expected))) {
        try { writePublicIntent({ ...first!, additionalTargets, ...flag }, envPath(), expected); }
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
    if (answering) await api.stopListener(answering);
    else await api.stopListener();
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
    const extraFunnelWarning = issue !== funnelIssue && funnelIssue.warning?.replace(`Run ${funnelIssue.command}.`, `Run ${retry}.`);
    if (unkept || extraFunnelWarning) {
      const warning = [issue.warning, unkept && 'Nothing could keep this decision in the settings or cleanup record.',
        extraFunnelWarning, unkept && restartAdvice()].filter(Boolean).join(' ');
      issue = { ...issue, warning, ...(extraFunnelWarning ? { command: retry, funnelError: funnelIssue.funnelError } : {}) };
    }
    return privateLeft ? { ...issue, blockPrivate: true } : issue;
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
      try {
        const listeners = privateBindings(bindings, !!markedNote);
        // Its dedicated listener stays closed during an inconclusive listing. Preserve the saved forward.
        if (!markIssue || !resumePublic() || intent || record) listeners.push({ port: api.config().port, address: '127.0.0.1' });
        const status = await funnelStatus();
        if (!status.readable) throw new Error('Cannot read Tailscale Funnel status.');
        const published = [...new Set(listeners.filter(b => status.entries.some(e =>
          targetsPort(e, b.port) && mayReachPrivateListener(e, [b]))).map(b => b.port))];
        for (const port of published) {
          const left = await removeFunnel({ port, funnelPort: api.config().funnelPort }, {
            onlyTargeting: true, bindings: listeners.filter(b => b.port === port),
          });
          if (left.warning) throw new Error(left.warning);
        }
        // After several removals, judge the whole configuration together. A port
        // assigned later by the kernel cannot be ruled out while a forward remains.
        const final = published.length ? await funnelStatus() : status;
        if (!final.readable || final.entries.some(e => mayReachPrivateListener(e, listeners))) {
          throw new Error('Funnel may still forward to a Hatchabot listener.');
        }
        markedRecovery = published.length ? { leftoverRemoved: true } : {};
      } catch (err) {
        return { blockPrivate: true, warning: `Cannot verify held-Off startup. ${(err as Error).message} Check tailscale funnel status and remove forwards to Hatchabot before restarting.` };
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
    if (intent || record || unkept) {
      const held = switching.enter();
      try {
        const unreadable = intent && !('port' in intent) ? intent : record && !Array.isArray(record) ? record : undefined;
        if (unreadable) {
          api.suspendAdmission();
          await api.stopListener(answering);
          if (when === 'startup' && record && !Array.isArray(record) && await privateStillPublished(bindings)) {
            return { ...unreadable, blockPrivate: true };
          }
          return unreadable;
        }
        const left = await undo(intent, answering, bindings);
        const detail = { when, ...(left.warning ? left : { funnelRemoved: true }) };
        app.log.warn(detail, 'public.recovered');
        try { security.record('public.recovered', undefined, detail); } catch { /* best effort */ }
        return left.warning ? left : { rolledBack: true };
      } finally { held(); }
    }
    if (markIssue) return { warning: markIssue };
    if (markedRecovery) return markedRecovery;
    // Under a test runner nothing reads this machine's real Tailscale; tests name their own stand-in.
    if (cfg.on || inTests) return {};
    const release = switching.enter();
    try {
      const st = await funnelStatus().catch(() => ({ readable: false, entries: [] }));
      if (!st.readable || !st.entries.some((e) => targetsPort(e, cfg.port))) return {};
      // Only what lands on the public listener: whatever else Funnel publishes at Hatchabot's HTTPS port is someone else's (HB-1723).
      const left = await removeFunnel(cfg, { onlyTargeting: true });
      app.log.warn({ when, ...left }, 'public.funnel_leftover');
      try { security.record('public.funnel_leftover', undefined, { when, port: cfg.port, removed: !left.warning }); } catch { /* best effort */ }
      return left.warning ? left : { leftoverRemoved: true };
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
  if (shutdown) shutdown.onDispose('public access off mark', syncMark);
  /** An Off this process holds because nothing could keep it (HB-1722): On is refused while it is. */
  const unkeptOff = (): CleanupTarget[] | undefined => unkept;
  return { api, inTests, recover, switching, undo, readNote, readRecord, unkeptOff, inspectMarks, heldOffReason, holdsOffMark, releaseInheritedOff };
}

export function registerReachRoutes(app: FastifyInstance, deps: ReachDeps, publicSwitch: ReturnType<typeof createPublicSwitch>): void {
  if (!publicSwitch) return;
  const { api, inTests, recover, switching, undo, readNote, readRecord, unkeptOff, inspectMarks, heldOffReason, releaseInheritedOff } = publicSwitch;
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

  const statusBody = async (opts: { preflight?: boolean; evaluated?: boolean } = {}) => {
    if (!opts.evaluated) await api.evaluate();
    const st = api.status();
    const preflight = opts.preflight ? await funnelPreflight().catch(() => undefined) : undefined;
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
    const answering = isPublic(req) ? req.raw.socket : undefined;
    if (answering) reply.header('connection', 'close');
    const recovered = await recover('status', answering);
    return { ...(await statusBody({ preflight: req.query.preflight === '1' })), ...(recovered.rolledBack || recovered.leftoverRemoved || recovered.warning ? { recovered } : {}) };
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
      const pre = await funnelPreflight();
      if (!pre.ok) return reply.code(409).send({ error: `Tailscale Funnel is not ready: ${pre.missing.map((m) => m.what).join(' ')}`, missing: pre.missing });
      // 3. The note that this has begun, BEFORE anything is changed: if the
      //    process dies at any step below, the next start finds it and takes
      //    every step back (recover, above). Until Funnel is reached the note
      //    says so, and a cleanup from it leaves whatever Funnel publishes on
      //    that HTTPS port alone (HB-1707).
      const cfg = { port: api.config().port, funnelPort: api.config().funnelPort };
      const note: PublicIntent = { ...cfg, beforeFunnel: true, ...(publicSwitch.holdsOffMark() ? { verifyPrivate: true } : {}) };
      try { writePublicIntent(note, envPath()); }
      catch (err) { return reply.code(409).send({ error: `Write switch note (${switchErrorCode(err)}), so nothing was changed.` }); }
      switchStarted = true;
      const releaseAdmission = api.holdAdmission();
      // 4. The listener, then Funnel pointed at it and at nothing else.
      setLiveSetting('HATCHABOT_PUBLIC_ACCESS', 'funnel');
      const listen = await api.syncListener();
      if (!listen.listening) {
        const left = await undo(readNote());
        return reply.code(409).send({ error: listen.error ?? 'Open public listener (EIO)', ...left });
      }
      // funnelOn calls back only once its own checks pass, just before the
      // command: from then on the note says Funnel may have changed.
      const fun = await funnelOn(cfg.port, cfg.funnelPort, mainPort(), proxyPort(), () => writePublicIntent(cfg, envPath(), note));
      if (!fun.ok || !fun.url) {
        return reply.code(409).send({ error: 'Turn on Funnel (EIO)', ...await undo(readNote()) });
      }
      // 5. Remember it, so a restart serves the same thing (and the doctor sees it).
      setLiveSetting('HATCHABOT_PUBLIC_ACCESS_URL', fun.url);
      const w1 = await writeEnvVar(envPath(), 'HATCHABOT_PUBLIC_ACCESS', 'funnel', () => true, 'Written by Hatchabot: public access (docs/public-access.md).');
      const w2 = w1.ok ? await writeEnvVar(envPath(), 'HATCHABOT_PUBLIC_ACCESS_URL', fun.url, () => true) : w1;
      if (!w2.ok) {
        const left = await undo(readNote());
        return reply.code(409).send({ error: 'Save public settings (EIO)', ...left });
      }
      // 6. Judged again with the public address known (a passkey counts only if it was made for this host).
      const after = (await api.evaluate()).filter((c) => !c.ok);
      if (after.length || !api.readyToServe()) {
        const left = await undo(readNote());
        return reply.code(409).send({ error: 'Public access failed its final safeguard check.', failing: after, ...left });
      }
      try { releaseInheritedOff(); }
      catch (err) {
        const left = await undo(readNote());
        return reply.code(409).send({ error: `Remove held-Off mark (${switchErrorCode(err)}). Check write access to the database folder, then turn public access on again.`, ...left });
      }
      const status = await statusBody({ evaluated: true });
      security.record('public.on', req.principal?.ownerId, { url: fun.url, provider: 'funnel' });
      deps.trace('public.on', { url: fun.url });
      clearPublicIntent(envPath(), cfg);
      releaseAdmission();
      return { ...status, serving: api.status().serving, turnedOn: true };
    } catch (err) {
      // A step threw instead of answering: the same undo as a step that failed.
      const left = switchStarted ? await undo(readNote()) : {};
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
      const answering = isPublic(req) ? req.raw.socket : undefined;
      if (answering) reply.header('connection', 'close');
      const out = await undo(readNote(), answering, undefined, true);
      const event = out.warning ? 'public.cleanup_incomplete' : 'public.off';
      if (was || out.warning) security.record(event, req.principal?.ownerId, out.warning ? { ...out } : { funnelRemoved: true });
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
