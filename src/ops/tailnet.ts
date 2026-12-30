import { serviceEnvironment } from '../config/liveSettings.js';
import { FUNNEL_PORTS, switchErrorCode } from './publicIntent.js';
import { z } from 'zod';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect, isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { networkInterfaces } from 'node:os';
import { launchdValues, multilineSetting, replaceEnvFile, withEnvFileLock } from '../config/envFile.js';
import { redactSecrets } from '../domain/redact.js';

/**
 * Is this machine on a tailnet, and is Hatchabot already served over HTTPS on
 * it? The setup guide asked people to run `tailscale serve` and work out the
 * address themselves — on a machine that usually already knows both.
 *
 * Every probe is best-effort and short: a missing CLI, a stopped daemon or a
 * slow answer all mean "we cannot tell", never an error the person has to read.
 */
export interface TailnetInfo {
  installed: boolean;
  /** The app is here but no usable command was found — a macOS App Store
   *  install, typically. The path is where its CLI actually lives. */
  appOnly?: boolean;
  cliPath?: string;
  /** Connected, with an address. */
  up?: boolean;
  /** This machine's MagicDNS name, without the trailing dot. */
  dns?: string;
  /** `tailscale serve` is proxying to Hatchabot: to the port asked about, or (`oldPort`) to the app's own. */
  serving?: boolean;
  /**
   * tailscaled runs without a TUN device (userspace networking: status's `TUN: false`; the
   * official container's default). It then reaches this machine's own address on 127.0.0.1, as
   * itself, so any tailnet device can open the listener for serve directly (HB-1239 review).
   */
  userspace?: true;
  /**
   * It still lands on the app's own port (PORT), where it was pointed before
   * the proxy had a listener of its own (HB-1239): there every device on the
   * tailnet shares one sign-in limit, until it is pointed at the new one.
   */
  oldPort?: boolean;
  /**
   * The address actually answered. `serving` only says the proxy is
   * configured — it says nothing about whether a certificate was ever issued,
   * which is the usual reason a correctly-served machine still fails in a
   * browser. Only an address that answers is offered as one.
   */
  reachable?: boolean;
  /** Why it did not answer, when it did not. */
  unreachableWhy?: string;
  /** The address to open on a phone, when there is one. */
  url?: string;
  /** Serve's entries that are another program's: at the app's own port, reaching no address its listener holds, or at the tailnet address itself (HB-2057). */
  others?: ServeOther[];
  /** Serve's configuration could not be read, so whether another program has the tailnet address is not known. */
  unread?: true;
}

/**
 * The CLI, on PATH or in the places it hides.
 *
 * The macOS App Store build ships no command on PATH at all: it lives inside
 * the app bundle, and people reasonably report "Tailscale is installed but I
 * have no CLI". Homebrew on Apple Silicon puts it somewhere else again.
 */
const BINS = [
  'tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/tailscale',
  `${process.env.HOME ?? ''}/Applications/Tailscale.app/Contents/MacOS/Tailscale`,
  '/usr/bin/tailscale',
  // Off the service's PATH: the snap, packages that use sbin, MacPorts, Linuxbrew (HB-2047 review 1).
  '/snap/bin/tailscale',
  '/usr/sbin/tailscale',
  '/usr/local/sbin/tailscale',
  '/opt/local/bin/tailscale',
  '/home/linuxbrew/.linuxbrew/bin/tailscale',
];

/** The Mac app, whether or not its CLI can be found. */
const APP_BUNDLES = [
  '/Applications/Tailscale.app',
  `${process.env.HOME ?? ''}/Applications/Tailscale.app`,
];

/**
 * Where Hatchabot looks for Tailscale before it says there is none: the CLI
 * (`bins`), and the traces tailscaled leaves while it runs or after its
 * package was removed but not purged (its LocalAPI `sockets`, its `state`
 * folders, which keep the Funnel configuration), and the Mac app (`bundles`).
 */
export interface TailscaleLookup { bins: string[]; sockets: string[]; state: string[]; bundles: string[] }
export const KNOWN_TAILSCALE: TailscaleLookup = {
  bins: BINS,
  sockets: ['/run/tailscale/tailscaled.sock', '/var/run/tailscale/tailscaled.sock', '/var/snap/tailscale/common/socket/tailscaled.sock', '/var/run/tailscaled.socket'],
  state: ['/var/lib/tailscale', '/var/snap/tailscale', '/Library/Tailscale'],
  bundles: APP_BUNDLES,
};
/** Tests: where to look instead (paths in their own temp folder); under a test runner nothing is looked up otherwise. */
let lookupForTests: TailscaleLookup | undefined;
export function lookForTailscaleAt(where: TailscaleLookup | undefined): void { lookupForTests = where; }
/** The places searched, for the words that say where to put the command. */
export const TAILSCALE_PLACES = 'the service\'s PATH, /usr/local/bin, /usr/bin, /opt/homebrew/bin, /snap/bin, /usr/sbin, /usr/local/sbin, /opt/local/bin, Linuxbrew and the Tailscale app';

/** How long a look may take: its limits are never less than the usual ones, and `stopped` ends it. */
interface Patience { until: number; stopped?: AbortSignal }
const patient = (usual: number, wait?: Patience) => ({ timeout: Math.max(usual, wait ? Math.ceil(wait.until - Date.now()) : 0), signal: wait?.stopped });

function run(bin: string, args: string[], timeoutMs = 4000, wait?: Patience): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(bin, args, { env: serviceEnvironment(), ...patient(timeoutMs, wait), encoding: 'utf8' }, (err, stdout) =>
      resolve(err ? undefined : String(stdout).trim()));
  });
}

/** Whether `bin --version` answers, and, when it does not, whether no such command exists at all (ENOENT). */
function answersVersion(bin: string, wait?: Patience): Promise<{ ok: boolean; missing?: true }> {
  return new Promise((resolve) => {
    execFile(bin, ['--version'], { env: serviceEnvironment(), ...patient(2500, wait), encoding: 'utf8' }, (err, stdout) =>
      resolve(!err && String(stdout).trim() ? { ok: true }
        : (err as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? { ok: false, missing: true } : { ok: false }));
  });
}

/** Under a test runner: no tailscale is looked up unless a test names its shim or its places, and no listener is probed unless a test hands in its probe. */
const underTestRunner = (): boolean => !!process.env.VITEST;

/**
 * The CLI, or why there is none. `absent`: no Tailscale on this machine at
 * all, so nothing can be published by Funnel (HB-2047): no command at any
 * known place, none there that fails (only "no such file" counts), no
 * tailscaled socket, no tailscaled state folder, no Mac app, and no
 * HATCHABOT_TAILSCALE_BIN. Anything else with no command that answers is
 * "cannot tell" (`{}`), which keeps a cleanup pending as before.
 */
async function findBin(wait?: Patience): Promise<{ bin?: string; absent?: true }> {
  // A named binary is the only one used: tests point this at a shim, so no
  // test can ever reach the machine's real Tailscale (HATCHABOT_TAILSCALE_BIN).
  // One that is named and does not answer is never "no Tailscale here".
  const named = process.env.HATCHABOT_TAILSCALE_BIN?.trim();
  if (named) return (await answersVersion(named, wait)).ok ? { bin: named } : {};
  // Nor even looked up: under a test runner, a test that named none has none.
  const where = lookupForTests ?? (underTestRunner() ? undefined : KNOWN_TAILSCALE);
  if (!where) return {};
  let missing = true;
  for (const b of where.bins) {
    if (b.startsWith('/') && !existsSync(b)) continue;
    const r = await answersVersion(b, wait);
    if (r.ok) return { bin: b };
    if (!r.missing) missing = false;
  }
  const traces = [...where.sockets, ...where.state, ...where.bundles].some((a) => a && existsSync(a));
  return missing && !traces ? { absent: true } : {};
}

async function firstBin(): Promise<string | undefined> {
  return (await findBin()).bin;
}

/**
 * Every command that CHANGES Tailscale's configuration goes through this
 * file, and under a test runner none of them runs unless the test named its
 * own binary: a test must never touch the machine's real `serve` or `funnel`.
 */
const changesRefusedInTests = (): boolean => !!process.env.VITEST && !process.env.HATCHABOT_TAILSCALE_BIN?.trim();

/**
 * Turn on `tailscale serve` for this port, on the person's behalf.
 *
 * It needs rights the control plane may not have: on Linux the CLI wants root
 * unless the user has been made the operator, and a service running as that
 * user is refused. So this reports the refusal verbatim rather than pretending
 * — the step then shows the command to run by hand, which is where it started.
 */
export async function enableServe(port: number): Promise<{ ok: boolean; error?: string }> {
  if (changesRefusedInTests()) return { ok: false, error: 'Tests never change this machine\'s Tailscale (set HATCHABOT_TAILSCALE_BIN to a shim).' };
  const bin = await firstBin();
  if (!bin) return { ok: false, error: 'The tailscale command is not on this machine.' };
  const out = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
    // 127.0.0.1, not localhost: the proxy's listener is on IPv4 loopback only (src/api/proxyListener.ts).
    execFile(bin, ['serve', '--bg', `http://127.0.0.1:${port}`], { env: serviceEnvironment(), timeout: 20_000, encoding: 'utf8' },
      (err, stdout, stderr) => resolve(err
        ? { ok: false, error: (String(stderr || stdout || err.message).trim().split('\n').slice(0, 4).join(' ').slice(0, 400)) }
        : { ok: true }));
  });
  return out;
}

/**
 * `port`: where `tailscale serve` should land (the proxy's listener).
 * `mainPort`: the app's own port, where it landed before (HB-1239); found
 * there, it is `serving` with `oldPort`. `held`: the addresses the app's
 * listener holds (`app.addresses()`, or the doctor's HATCHABOT_BIND): with
 * them, an entry at `mainPort` is Hatchabot's only when it reaches one, as
 * `repointServe` judges it (HB-2057); one that does not is another
 * program's, in `others`, and never `serving`, `oldPort` or the address. The
 * address is where Hatchabot's entry listens (443 is the bare name). Without
 * them (none known yet), any loopback target at the port counts, as before.
 */
export async function tailnetInfo(port: number, mainPort?: number, held?: readonly HeldAddress[]): Promise<TailnetInfo> {
  const bin = await firstBin();
  if (!bin) {
    const app = APP_BUNDLES.find((a) => a && existsSync(a));
    return app
      ? { installed: true, appOnly: true, cliPath: `${app}/Contents/MacOS/Tailscale` }
      : { installed: false };
  }
  const statusRaw = await run(bin, ['status', '--json']);
  let dns: string | undefined;
  let up = false, userspace = false;
  try {
    const st = JSON.parse(statusRaw ?? '{}') as { Self?: { DNSName?: string; TailscaleIPs?: string[] }; BackendState?: string; TUN?: boolean };
    dns = st.Self?.DNSName?.replace(/\.$/, '') || undefined;
    up = st.BackendState === 'Running' && !!st.Self?.TailscaleIPs?.length;
    userspace = st.TUN === false;
  } catch { /* not connected, or an older CLI */ }
  if (!dns) return { installed: true, up, cliPath: bin };
  // Which of serve's entries are Hatchabot's (HB-2057): with the addresses its listener holds, only one that reaches
  // one of them at the app's own port, read from serve's configuration, the rule repointServe moves by.
  const judged = mainPort !== undefined && !!held?.length;
  const parsed = judged ? parseServeStatus(await run(bin, ['serve', 'status', '--json'])) : undefined;
  // The listener for serve holds 127.0.0.1 alone; the app's own port, what `held` says (unknown: any loopback target).
  const ours = (target: string | undefined, p: number) =>
    p !== mainPort ? reachesHeld(target, p, [{ address: '127.0.0.1', port: p }]) : !judged || reachesHeld(target, p, held!);
  let lands: (p: number) => boolean;
  let others: ServeOther[] = [];
  let base: string | undefined = `https://${dns}`;
  let noBase = 'Tailscale serves Hatchabot only under a path, not at an address of its own';
  if (parsed?.readable) {
    const hatchabot = (h: ServeHandler, p: number) => loopbackTarget(h.proxy, p) && ours(h.proxy, p);
    lands = (p) => parsed.handlers.some((h) => hatchabot(h, p));
    // Another program's: at the app's port, or where Turn on would land (443, `/`), or public on 443, which it would end.
    const taken = (h: ServeHandler) => h.hostPort === `${dns}:443` && (h.mount === '/' || h.funnel) && !hatchabot(h, port) && !hatchabot(h, mainPort!);
    others = parsed.handlers.filter((h) => taken(h) || (loopbackTarget(h.proxy, mainPort!) && !ours(h.proxy, mainPort!))).map(otherOf);
    // The address is where Hatchabot's entry listens: 443 is the bare name; none at "/", none to give.
    const root = parsed.handlers.filter((h) => h.https && h.mount === '/' && (hatchabot(h, port) || hatchabot(h, mainPort!)))
      .sort((a, b) => Number(b.port === 443) - Number(a.port === 443))[0];
    base = root ? `https://${dns}${root.port === 443 ? '' : `:${root.port}`}` : undefined;
  } else {
    // `serve status` prints the proxy table; we only need to know whether 443
    // lands on our port. The JSON shape has changed across releases, so match
    // the port in either form rather than parsing a schema.
    const serveRaw = (await run(bin, ['serve', 'status'])) ?? (await run(bin, ['serve', 'status', '--json'])) ?? '';
    const named = (p: number) => [...serveRaw.matchAll(new RegExp(`(?:127\\.0\\.0\\.1|localhost):${p}\\b`, 'g'))].map((m) => m[0]);
    lands = (p) => named(p).some((t) => ours(`http://${t}`, p));
    if (judged) others = [...new Set(named(mainPort!).filter((t) => !ours(`http://${t}`, mainPort!)))].map((target) => ({ target }));
    // Where each entry listens is not known here: beside another program's, no address rather than perhaps its (S109 release review B).
    if (others.length) {
      base = undefined;
      noBase = 'Tailscale\'s serve configuration could not be read, and another program has an entry at Hatchabot\'s port, so Hatchabot cannot tell which address is its own';
    }
  }
  const oldPort = mainPort !== undefined && mainPort !== port && lands(mainPort);
  const serving = lands(port) || oldPort;
  const theirs = { ...(others.length ? { others } : {}), ...(judged && !parsed?.readable ? { unread: true as const } : {}) };
  if (!serving) return { installed: true, up, dns, serving: false, cliPath: bin, ...theirs };
  const facts = { installed: true, up, dns, serving, cliPath: bin, ...(oldPort ? { oldPort: true } : {}), ...(userspace ? { userspace: true as const } : {}), ...theirs };
  if (!base) return { ...facts, reachable: false, unreachableWhy: noBase };
  // Ask the address itself. A proxy with no certificate is configured and
  // useless, and saying "reachable at …" about it sends people to a browser
  // error (a Mac, 2026-09-21).
  const probe = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(6000) })
    .then((r) => ({ ok: r.ok, why: r.ok ? undefined : `answered ${r.status}` }))
    .catch((err: unknown) => ({ ok: false, why: String((err as Error)?.message ?? err).slice(0, 160) }));
  return {
    ...facts,
    reachable: probe.ok,
    unreachableWhy: probe.ok ? undefined : probe.why,
    url: probe.ok ? base : undefined,
  };
}

/**
 * Set one line of the .env the service actually reads.
 *
 * It is the operator's file, so the rules are conservative: replace a
 * value `replaceable` says may go, append when there is none (other settings
 * may fill a commented example), and write through a temp file with
 * the original mode kept so a crash cannot leave half a .env.
 */
export async function writeEnvVar(
  envPath: string,
  key: string,
  value: string,
  replaceable: (current: string) => boolean,
  comment?: string,
): Promise<SettingsSave> {
  return editSettings(envPath, () => ({ ok: false, error: `No .env at ${envPath}` }), (body) => setLine(body, key, value, replaceable, comment));
}

/** The settings file with `key` set to `value` (writeEnvVar's rules), or why not. */
function setLine(
  body: string,
  key: string,
  value: string,
  replaceable: (current: string) => boolean,
  comment?: string,
): { text: string; result: SettingsSave } | SettingsSave {
  const keepExamples = key === 'HATCHABOT_AUTH' || key === 'HATCHABOT_PUBLIC_URL';
  const shell = keepExamples && process.platform === 'darwin';
  let loaded: string | undefined;
  if (shell) {
    try { loaded = launchdValues(body).get(key); }
    catch (err) { return { ok: false, code: 'ENOTSUP', error: (err as Error).message }; }
  }
  const refusal = settingsEditError(body, [key]);
  if (refusal) return refusal;
  const line = `${key}=${value}`;
  const re = shell ? new RegExp(`^[ \\t]*(?:export[ \\t]+)?${key}=`) : new RegExp(`^\\s*#?\\s*${key}\\s*=\\s*([^\\r]*)\\r?$`);
  let lines = body.split('\n');
  let replaced = false;
  // The line that is in force is the LAST uncommented one (systemd and the
  // shell both take the last): write there, and drop earlier live duplicates.
  // Writing the first match changed a commented example while a live line
  // further down kept the old value after a restart (use-case audit, 2026-09-27).
  const live = lines.map((l, i) => (re.test(l) && !/^\s*#/.test(l) ? i : -1)).filter((i) => i >= 0);
  const target = live.at(-1) ?? (keepExamples ? -1 : lines.findIndex((l) => re.test(l)));
  if (target >= 0) {
    const current = loaded ?? (re.exec(lines[target] ?? '')?.[1] ?? '').trim().replace(/^['"]|['"]$/g, '');
    const commented = /^\s*#/.test(lines[target] ?? '');
    if (!commented && current && current !== value && !replaceable(current)) {
      return { ok: false, error: `.env already sets ${key}=${current} — change it there if you meant to.` };
    }
    lines[target] = !shell && lines[target]!.endsWith('\r') ? line + '\r' : line;
    replaced = true;
    const drop = new Set(live.filter((i) => i !== target));
    lines = lines.filter((_, i) => !drop.has(i));
  }
  if (!replaced) {
    if (lines.length && lines[lines.length - 1] !== '') lines.push('');
    if (comment) lines.push(`# ${comment}`);
    lines.push(line);
    lines.push('');
  }
  return { text: lines.join('\n'), result: { ok: true, replaced } };
}

/** What a save of the settings file answers: `code` an errno name, ENOTSUP for a file this cannot edit safely. */
export interface SettingsSave { ok: boolean; replaced?: boolean; error?: string; code?: string }

/** A save that finds the file changed under it starts again from what is there, this many times at most. */
const EDIT_TRIES = 3;

/**
 * One change to the settings file at `envPath`: read it, `edit` the text, and
 * put the result in its place through a copy, keeping the file's mode, so a
 * crash cannot leave half a file. The env-file lock orders this process's
 * writers; a change by hand or by another process takes no lock, so the file
 * is looked at again before the copy goes over it (replaceEnvFile's
 * `unchanged`), and a file changed since it was read is read again and
 * edited again from what is there: the save put back the file as it had read
 * it, and a line changed by hand meanwhile was lost (HB-1758, as the start's
 * tidy since HB-1753). After EDIT_TRIES the file is left as it is.
 */
function editSettings(
  envPath: string,
  unread: (err: unknown) => SettingsSave,
  edit: (body: string) => { text: string; result: SettingsSave } | SettingsSave,
): Promise<SettingsSave> {
  return withEnvFileLock(envPath, async () => {
    const { readFile, stat } = await import('node:fs/promises');
    for (let tries = 1; ; tries++) {
      let body: string;
      try { body = await readFile(envPath, 'utf8'); }
      catch (err) { return unread(err); }
      const made = edit(body);
      if (!('text' in made)) return made;
      const mode = await stat(envPath).then((st) => st.mode & 0o777).catch(() => 0o600);
      if (await replaceEnvFile(envPath, made.text, mode, body)) return made.result;
      if (tries >= EDIT_TRIES) return { ok: false, code: 'EAGAIN', error: 'The settings file kept changing while this was being saved: left as it is. Try again.' };
    }
  });
}

/** HATCHABOT_PUBLIC_URL: replaces a placeholder or a loopback address, never
 *  an address somebody chose. */
export async function writePublicUrl(
  envPath: string,
  url: string,
): Promise<{ ok: boolean; replaced?: boolean; error?: string }> {
  if (!/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/i.test(url)) return { ok: false, error: 'That does not look like an address to write.' };
  return writeEnvVar(envPath, 'HATCHABOT_PUBLIC_URL', url, (cur) => {
    let address: URL;
    try { address = new URL(cur); } catch { return false; } // URL.parse is Node 22.1+; engines allow 22.0
    return ['http:', 'https:'].includes(address.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname);
  }, 'Written by Hatchabot: the address invite links and the install code use.');
}

// ---- Tailscale Funnel: "Reach it from anywhere" (docs/public-access.md) -----

/** Run one tailscale command and keep everything it said: Funnel's refusals carry the link that fixes them. */
export const FUNNEL_COMMAND_TIMEOUT_MS = 20_000;
function runFull(bin: string, args: string[], timeoutMs = FUNNEL_COMMAND_TIMEOUT_MS): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { env: serviceEnvironment(), timeout: timeoutMs, encoding: 'utf8' }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${String(stdout ?? '')}\n${String(stderr ?? '')}`.trim() }));
  });
}

export interface FunnelMissing { what: string; fix: string; link?: string }
export interface FunnelPreflight {
  ok: boolean;
  /** This machine's name on the tailnet: the public address's host. */
  dns?: string;
  missing: FunnelMissing[];
}


const FUNNEL_DOC = 'https://tailscale.com/kb/1223/funnel';
const NOT_ALLOWED: FunnelMissing = { what: 'This machine is not allowed to use Funnel yet.', fix: 'Add the `funnel` node attribute for it in your tailnet policy (Access controls → nodeAttrs), or run `tailscale funnel` once and follow its link.', link: 'https://login.tailscale.com/admin/acls/file' };

/**
 * Why Tailscale would not turn Funnel on, for the person who pressed the
 * switch and for the log (HB-2108): "Turn on Funnel (EIO)" alone left one
 * whose service user Tailscale takes no change from with no way on. In its
 * own first words but for what names this machine or its user: a link of the
 * admin console's (it carries the node's id), a name or address on the
 * tailnet, a home folder.
 */
function funnelRefusal(out: string): FunnelMissing {
  if (/access denied|--operator=/i.test(out)) {
    return { what: 'Tailscale takes no change from the user Hatchabot runs as (access denied).', fix: 'Run `sudo tailscale set --operator=$USER` as that user, once, then turn public access on again.' };
  }
  if (/funnel is not enabled|"funnel" node attribute/i.test(out)) return NOT_ALLOWED;
  const said = redactSecrets((out.split('\n').find((l) => l.trim()) ?? '').trim()
    .replace(/\S+/g, (word) => (word.includes('.ts.net') ? '…' : word))
    .replace(/https?:\/\/(?!tailscale\.com\/)\S*/g, '…')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '…')
    .replace(/\/(?:home|Users)\/[^/\s]+/g, '~')).slice(0, 300);
  return { what: said ? `Tailscale refused: ${said}${/[.!?…]$/.test(said) ? '' : '.'}` : 'Tailscale did not turn Funnel on, and gave no reason in time.', fix: 'Check that `tailscale status` answers, put that right, then turn public access on again.' };
}

/**
 * What Funnel needs before it can be turned on (Tailscale's own list:
 * v1.38.3+, MagicDNS, HTTPS certificates, the `funnel` node attribute), read
 * from `tailscale status --json`. Each missing piece comes with where to fix
 * it. A field an older client does not report is not counted as missing: the
 * `funnel` command itself then says what is wrong, with its own link.
 * With `at`, what another program has at the public address's port is missing
 * room for it (HB-2109).
 */
export async function funnelPreflight(at?: PublicPorts): Promise<FunnelPreflight> {
  const bin = await firstBin();
  if (!bin) {
    const app = APP_BUNDLES.find((a) => a && existsSync(a));
    return { ok: false, missing: [app
      ? { what: 'The Tailscale app is here, but not its command.', fix: 'Funnel on a Mac needs the open-source Tailscale (brew install tailscale), not the App Store app.', link: FUNNEL_DOC }
      : { what: 'Tailscale is not installed on this machine.', fix: 'Install it and sign in.', link: 'https://tailscale.com/download' }] };
  }
  const missing: FunnelMissing[] = [];
  if (/\.app\/Contents\/MacOS\//.test(bin)) {
    missing.push({ what: 'This is the Mac App Store build of Tailscale.', fix: 'Funnel needs the open-source Tailscale on a Mac (brew install tailscale).', link: FUNNEL_DOC });
  }
  let st: {
    BackendState?: string; Self?: { DNSName?: string; TailscaleIPs?: string[]; Capabilities?: string[]; CapMap?: Record<string, unknown> };
    CurrentTailnet?: { MagicDNSEnabled?: boolean; MagicDNSSuffix?: string }; CertDomains?: string[] | null;
  } = {};
  try { st = JSON.parse((await run(bin, ['status', '--json'])) ?? '{}'); } catch { /* not connected */ }
  const dns = st.Self?.DNSName?.replace(/\.$/, '') || undefined;
  if (st.BackendState !== 'Running' || !st.Self?.TailscaleIPs?.length) {
    missing.push({ what: 'Tailscale is not connected.', fix: 'Run `sudo tailscale up` (or open the Tailscale app) and sign in.' });
    return { ok: false, dns, missing };
  }
  if (st.CurrentTailnet?.MagicDNSEnabled === false || !dns) {
    missing.push({ what: 'MagicDNS is off for your tailnet.', fix: 'Admin console → DNS → Enable MagicDNS.', link: 'https://login.tailscale.com/admin/dns' });
  }
  if (Array.isArray(st.CertDomains) ? st.CertDomains.length === 0 : st.CertDomains === null) {
    missing.push({ what: 'HTTPS certificates are off for your tailnet.', fix: 'Admin console → DNS → HTTPS Certificates → Enable HTTPS.', link: 'https://login.tailscale.com/admin/dns' });
  }
  const caps = [...(st.Self?.Capabilities ?? []), ...Object.keys(st.Self?.CapMap ?? {})];
  const capsKnown = !!st.Self?.Capabilities || !!st.Self?.CapMap;
  if (capsKnown && !caps.some((c) => c === 'funnel' || c === 'https://tailscale.com/cap/funnel')) {
    missing.push(NOT_ALLOWED);
  }
  const taken = at && dns ? inTheWay(await run(bin, ['funnel', 'status', '--json']), at, dns) : undefined;
  if (taken) missing.push(taken);
  return { ok: missing.length === 0, dns, missing };
}

export interface FunnelEntry { hostPort: string; port: number; targets: string[] }
export interface FunnelStatus { readable: boolean; entries: FunnelEntry[]; privateAdvice?: string }

// Tailscale can omit empty maps. Validate the fields we inspect before treating a configuration as empty.
const webHandler = z.object({ Proxy: z.string().optional(), Path: z.string().optional(), Text: z.string().optional() }).passthrough();
interface PublishedFunnelEntry extends FunnelEntry {
  handlers: Record<string, z.infer<typeof webHandler>>;
  tcpForward?: string;
  foreground: boolean;
  hasTcpListener: boolean;
  webMode: 'http' | 'https' | 'unknown';
  lastOnSharedListener: boolean;
}
const funnelConfig = z.object({
  AllowFunnel: z.record(z.string(), z.boolean()).nullish(),
  Web: z.record(z.string(), z.object({ Handlers: z.record(z.string(), webHandler).nullish() })).nullish(),
  TCP: z.record(z.string(), z.object({ TCPForward: z.string().optional(), HTTP: z.boolean().optional(), HTTPS: z.boolean().optional() })).nullish(),
});
const funnelWithSessions = funnelConfig.extend({ Foreground: z.record(z.string(), funnelConfig.nullable()).nullish() });

/** `tailscale funnel status --json`: every host:port the internet can reach, including foreground sessions. */
export function parseFunnelStatus(raw: string | undefined): { readable: boolean; entries: PublishedFunnelEntry[] } {
  let cfg: z.infer<typeof funnelWithSessions>;
  // Empty output is no answer. `null` is how the CLI prints "nothing is configured".
  try { cfg = funnelWithSessions.parse(JSON.parse(raw ?? '') ?? {}); }
  catch { return { readable: false, entries: [] }; }
  const entries: PublishedFunnelEntry[] = [];
  const read = (c: z.infer<typeof funnelConfig>, foreground: boolean): void => {
    for (const [hostPort, allowed] of Object.entries(c.AllowFunnel ?? {})) {
      if (!allowed) continue;
      const port = Number(hostPort.split(':').pop());
      const handlers = c.Web?.[hostPort]?.Handlers ?? {};
      const targets = Object.values(handlers).map((h) => h.Proxy || (h.Path ? `path:${h.Path}` : h.Text !== undefined ? 'text' : 'unknown')).filter(Boolean);
      const tcp = c.TCP?.[String(port)];
      const webMode = !tcp || (tcp.HTTPS && !tcp.HTTP) ? 'https' : tcp.HTTP && !tcp.HTTPS ? 'http' : 'unknown';
      const fwd = tcp?.TCPForward;
      if (fwd) targets.push(`tcp://${fwd}`);
      // Removing this name's last handler can remove the port-wide TCP listener.
      const lastOnSharedListener = Object.keys(handlers).length <= 1 && Object.keys(c.Web ?? {}).some(hp => hp !== hostPort && hp.endsWith(':' + port));
      entries.push({ hostPort, port, targets, handlers, tcpForward: fwd, foreground, webMode, hasTcpListener: !!tcp, lastOnSharedListener });
    }
  };
  read(cfg, false);
  for (const fg of Object.values(cfg.Foreground ?? {})) if (fg) read(fg, true);
  return { readable: true, entries };
}

/**
 * An address that is surely another machine's: an IP that none of this one's interfaces has. Undecided stay a tailnet
 * address (a tailscaled without a network device has its own on no interface) and one of Docker's networks (a bridge
 * nothing uses is not listed), and any address where the interfaces cannot be read or, as the machine boots, none is
 * on a network yet: its own address is not listed then either.
 */
function anotherMachines(host: string): boolean {
  const ip = plainIp(host.toLowerCase().replace(/^\[|\]$/g, ''));
  if (!isIP(ip) || ip === '0.0.0.0' || ip === '::' || /^(?:127\.|::1$|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(?:1[6-9]|2\d|3[01])\.|fd7a:115c:a1e0:)/.test(ip)) return false;
  try {
    const own = Object.values(networkInterfaces()).flat();
    const onNetwork = own.some(nic => nic && !nic.internal && !/^(?:172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|fe80:)/i.test(nic.address));
    return onNetwork && !own.some(nic => nic?.address === ip);
  } catch { return false; }
}

/** Does a Funnel target land on this local port? */
function targetMatchesPort(target: string, localPort: number): boolean {
  // Whatever name this machine is called by (loopback, a LAN or tailnet address, its hostname): the port is what
  // matters. Another machine's address is none of them: a NAS on the same port number is not Hatchabot (HB-2181).
  if (/^\d+$/.test(target)) return Number(target) === localPort;
  try {
    const url = new URL(target.includes('://') ? target : 'tcp://' + target);
    const port = url.port || (['https:', 'https+insecure:'].includes(url.protocol) ? '443' : url.protocol === 'http:' ? '80' : undefined);
    return Number(port) === localPort && !anotherMachines(url.hostname);
  } catch { return false; }
}

/** The local port a Funnel target lands on, as targetMatchesPort reads it. */
function targetPortOf(target: string): number | undefined {
  if (/^\d+$/.test(target)) return Number(target);
  try {
    const url = new URL(target.includes('://') ? target : 'tcp://' + target);
    const port = Number(url.port || (['https:', 'https+insecure:'].includes(url.protocol) ? '443' : url.protocol === 'http:' ? '80' : ''));
    return Number.isInteger(port) && port > 0 ? port : undefined;
  } catch { return undefined; }
}

export function targetsPort(entry: FunnelEntry, localPort: number): boolean {
  return entry.targets.some(target => targetMatchesPort(target, localPort));
}

/** How long a held-Off start waits for the listing, and the pause between asks. Tests set their own: under a test runner it asks once. */
export const heldStartWait = { ms: underTestRunner() ? 0 : FUNNEL_COMMAND_TIMEOUT_MS, pauseMs: 1000 };

/**
 * The listing for a held-Off start, which is refused without one (HB-2047).
 * As the machine boots, or under load, Tailscale answers late, or says at once
 * that it is not up yet: it is asked again until it answers or the time is up.
 * `stopped`: Hatchabot is told to stop meanwhile.
 */
export async function funnelStatusForStart(stopped?: AbortSignal): Promise<FunnelStatus> {
  const until = Date.now() + heldStartWait.ms;
  for (;;) {
    const status = await funnelStatus(undefined, { until, stopped });
    if (status.readable || stopped?.aborted || Date.now() + heldStartWait.pauseMs >= until) return status;
    await new Promise((resolve) => { setTimeout(resolve, heldStartWait.pauseMs); });
  }
}

export async function funnelStatus(privateBindings?: ListenerBinding[], wait?: Patience): Promise<FunnelStatus> {
  const found = await findBin(wait);
  // No tailscale command on this machine at all (a Caddy-only deploy): Funnel publishes nothing here (HB-2047).
  if (found.absent) return { readable: true, entries: [] };
  const bin = found.bin;
  if (!bin) return { readable: false, entries: [] };
  const status = parseFunnelStatus(await run(bin, ['funnel', 'status', '--json'], undefined, wait));
  if (!privateBindings) return status;
  const candidates = status.entries.filter(e => mayReachPrivateListener(e, privateBindings));
  if (!candidates.length) return status;
  const node = await funnelNode(bin).catch(() => undefined);
  for (const e of candidates) {
    const inspect = 'Inspect tailscale funnel status. ';
    if (!e.targets.some(t => listenerOwns(t, privateBindings))) {
      return { ...status, privateAdvice: inspect + 'The upstream address could not be matched to the private listener. Verify its binding first.' };
    }
    if (e.foreground) return { ...status, privateAdvice: inspect + 'Stop the foreground session that owns this mount.' };
    if (!addressable(e, node)) return { ...status, privateAdvice: inspect + 'The CLI cannot select this node name. Resolve the name with the Tailscale administrator.' };
  }
  return status;
}

export interface FunnelResult {
  ok: boolean; error?: string; link?: string; url?: string; command?: string; mountLeft?: true; siblingLost?: true; privateLeft?: boolean;
  /** funnelOn: what stood in the way, in words for the person, with what to do. */
  missing?: FunnelMissing[];
  /** funnelOff: the handlers it took off. "Removed" is said, logged and recorded from this alone. */
  removed?: FunnelHandlerRef[];
  /** funnelOff: handlers another program answers behind (a connect to their address was accepted): left alone, not pending. */
  foreign?: FunnelHandlerRef[];
  /** funnelOff: Hatchabot's own exact handler of a target it handed to Funnel, removed though another program answered there (R10). */
  reachedOther?: FunnelHandlerRef[];
  /** funnelOff: the tailnet address (tailscale serve on 443) made public: left pending, with this command to restore serve after it. */
  serveRestore?: string;
  /** funnelOff: Tailscale is on this machine (or cannot be ruled out) but no tailscale command answered: nothing could be checked. */
  noCommand?: true;
  /**
   * funnelOff: the handler left pending, when the rule decided it: another
   * program answers behind it (`other`: at a private listener's port, or
   * behind a handler Hatchabot made), or nobody could tell (`unknown`).
   */
  pendingHandler?: FunnelHandlerRef & { whose: 'other' | 'unknown' };
}

/** The public listener's port, the HTTPS port Funnel publishes it at, and the addresses Hatchabot's private listeners hold (the app's, and the one for serve). */
export interface PublicPorts { port: number; funnelPort: number; own?: readonly HeldAddress[] }

const NOT_LISTED: FunnelMissing = {
  what: 'Tailscale did not say what it already serves on this machine, so Hatchabot cannot tell what would go on the internet with it.',
  fix: 'Check that tailscale funnel status --json answers, then try again.',
};
const them = (list: readonly unknown[], one: string, many: string): string => (list.length > 1 ? many : one);
/** A path or a target for a command to type: in single quotes when a shell would read anything in it. */
const shellArg = (s: string): string => (/^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
/** The command that has a program at that path of an HTTPS port, on the tailnet only: Funnel goes off for the whole port. */
const serveAtCommand = (h: FunnelHandlerRef, port: number): string => `tailscale serve --bg --https=${port} ${h.mount === '/' ? '' : `--set-path=${shellArg(h.mount!)} `}${shellArg(h.target)}`;
/** The commands that move a program to a port Funnel cannot publish. Its paths stay what they were. */
const moveCommands = (list: FunnelHandlerRef[], to = SERVE_BESIDE_PORT): string => list.map((h) => `${serveAtCommand(h, to)}, then ${handlerOffCommand(h)}`).join('; ');

/**
 * What stands in the way of the public address at Funnel's HTTPS port.
 * Funnel is allowed for a whole address and port, so a path another program
 * has there for the tailnet alone would be on the internet with Hatchabot
 * (HB-2109); and Funnel's command sets `/` there, so a program served at it,
 * public or not, would lose its address (HB-2057). Not in the way: a handler
 * that lands on the public listener (Hatchabot's own leftover), a path that
 * is published already, `/` to a private listener of Hatchabot's (`own`: 443
 * given up for the public address), and anything under another name of this
 * machine than `dns`, which Funnel would not touch. A listing that cannot be
 * read is a refusal, not a guess.
 */
function inTheWay(raw: string | undefined, { port, funnelPort, own = [] }: PublicPorts, dns: string | undefined): FunnelMissing | undefined {
  if (!parseFunnelStatus(raw).readable) return NOT_LISTED;
  const served = parseServeStatus(raw).handlers;
  const theirs = served.filter((h) => h.hostPort === `${dns}:${funnelPort}` && !loopbackTarget(h.proxy, port)
    && (h.mount === '/' ? !own.some((o) => loopbackTarget(h.proxy, o.port) && reachesHeld(h.proxy, o.port, own)) : !h.funnel)).map(asRef);
  return theirs.length ? wouldPublish(theirs, portsServed(raw)) : undefined;
}
const asRef = (h: ServeHandler): FunnelHandlerRef => ({ hostPort: h.hostPort, port: h.port, mount: h.mount, target: h.proxy ?? h.own ?? 'unknown' });

function wouldPublish(theirs: FunnelHandlerRef[], taken: Set<number>): FunnelMissing {
  const { port } = theirs[0]!;
  const root = theirs.find((h) => h.mount === '/'), paths = theirs.filter((h) => h.mount !== '/');
  // 443 is not offered: it is the tailnet address.
  const other = FUNNEL_PORTS.find((p) => p !== 443 && p !== port && !taken.has(p));
  // A program with an address of its own needs a port nothing has: Hatchabot itself may be at 8444, beside the program that has 443.
  let to = SERVE_BESIDE_PORT;
  while (root && taken.has(to)) to++;
  return {
    what: [
      root && `Tailscale serves ${handlerLine(root)}: public access at port ${port} would take that address from it.`,
      paths.length && `Tailscale serves ${paths.map(handlerLine).join(', ')} for your tailnet only. Funnel opens a whole port to the internet, so public access at port ${port} would publish ${them(paths, 'that', 'those')} too.`,
    ].filter(Boolean).join(' '),
    fix: `${other ? `Give the public address another port: set HATCHABOT_PUBLIC_FUNNEL_PORT=${other} in .env, then restart Hatchabot. Or move` : 'Move'} ${them(theirs, 'that program', 'those programs')} to a port Funnel cannot open: ${moveCommands(theirs, to)}.`
      // Hatchabot's own from before its port was changed looks the same in the listing (HB-2057).
      + (root && onLoopback(root.target) ? ` If ${handlerLine(root)} was Hatchabot's own, from before its port was changed in .env, remove it instead, then turn public access on again: ${handlerOffCommand(root)}.` : ''),
  };
}

/**
 * What Funnel publishes under other paths at the addresses `here` picks
 * (HB-2109). Not what lands on the public listener itself (`ports`), nor a
 * forward that may reach a listener in `bindings`: Hatchabot's own private
 * ones, no other program's pages, which a safeguard and Off's warning are about.
 */
export function publishedAt(entries: FunnelEntry[], here: (e: FunnelEntry) => boolean, ports: number[], bindings: ListenerBinding[] = []): FunnelHandlerRef[] {
  return entries.filter(here)
    .flatMap((e) => Object.entries((e as Partial<PublishedFunnelEntry>).handlers ?? {}).map(([mount, h]) => ({ hostPort: e.hostPort, port: e.port, mount, target: h.Proxy ?? ownContent(h) ?? 'unknown' })))
    .filter((h) => h.mount !== '/' && !ports.some((p) => targetMatchesPort(h.target, p))
      && !bindings.some((b) => targetMatchesPort(h.target, b.port) && mayReachPrivateListener({ ...h, targets: [h.target] }, [b])));
}
/** The same beside the public address as it is now: at its port, and wherever else a forward to its listener is, as at the port it had before that was changed. */
export const publishedBeside = (entries: FunnelEntry[], { port, funnelPort }: PublicPorts, bindings: ListenerBinding[]): FunnelHandlerRef[] =>
  publishedAt(entries, (e) => e.port === funnelPort || targetsPort(e, port), [port], bindings);

/**
 * Public access is on, and other programs are public at its port. An On from
 * before HB-2109 may have done that, or their owner did on purpose: the
 * listing looks the same, so it is said and nothing is changed.
 */
export function besideWords(list: FunnelHandlerRef[]): { what: string; fix: string } | undefined {
  if (!list.length) return undefined;
  return {
    what: `Tailscale Funnel publishes ${list.map(handlerLine).join(', ')} at the same port as Hatchabot's public address, so ${them(list, 'that is', 'those are')} on the internet too.`,
    fix: `If you published ${them(list, 'it', 'them')} yourself, nothing is wrong. If ${them(list, 'it was', 'they were')} meant for your tailnet only, turning public access on made ${them(list, 'it', 'them')} public, because Funnel opens a whole port. Move ${them(list, 'it', 'them')}: ${moveCommands(list)}.`,
  };
}
/** The same, read now: what a look at Reach and a start say, and how many programs. Undefined when there is none, or Tailscale did not say. */
export async function besideNow(at: PublicPorts, bindings: ListenerBinding[]): Promise<{ count: number; words: string } | undefined> {
  const list = publishedBeside((await funnelStatus()).entries, at, bindings);
  const words = besideWords(list);
  return words && { count: list.length, words: `${words.what} ${words.fix}` };
}
/** Public access went off, and other paths at a port of its are still public (`list`: one port's): Hatchabot cannot tell whose doing that was. */
export function stillPublicWords(list: FunnelHandlerRef[]): string {
  const [keep] = list as [FunnelHandlerRef];
  return `Still on the internet at port ${keep.port}, where Hatchabot's public address was: ${list.map(handlerLine).join(', ')}. Hatchabot cannot tell whether you published ${them(list, 'it', 'them')} yourself or turning public access on did, so it left ${them(list, 'it', 'them')}. `
    + `To keep ${them(list, 'it', 'them')} on your tailnet only, run ${serveAtCommand(keep, keep.port)}: it closes the whole port to the internet.`;
}

/**
 * Point Funnel at the PUBLIC listener: `tailscale funnel --bg --https=<funnelPort>
 * http://127.0.0.1:<localPort>`, then read the configuration back and accept
 * it only if that port, and no other, is what the internet reaches, and it
 * lands on the public listener. `tailscale serve` on 443 (the private tailnet
 * address) is a separate entry and is left alone.
 *
 * `beforeChange` runs once every check here has passed, just before the
 * command: a refusal before it changed nothing, so the caller's cleanup
 * leaves Funnel alone (HB-1707). If it throws, nothing is run.
 *
 * What else is at the port is judged just before the command (`at`: this
 * machine's name, from funnelPreflight, and Hatchabot's own listeners) and
 * again after it: what came there in between went on the internet, and the
 * port is taken off Funnel at once (HB-2109).
 */
export async function funnelOn(localPort: number, funnelPort: number, privatePort: number, proxyPort?: number, beforeChange?: () => void, at?: { dns?: string; own?: readonly HeldAddress[] }): Promise<FunnelResult> {
  if (!FUNNEL_PORTS.includes(funnelPort)) return { ok: false, error: `Funnel listens on ${FUNNEL_PORTS.join(', ')} only.` };
  const command = `tailscale funnel --bg --https=${funnelPort} http://127.0.0.1:${localPort}`;
  if (changesRefusedInTests()) return { ok: false, error: 'Tests never change this machine\'s Tailscale (set HATCHABOT_TAILSCALE_BIN to a shim).', command };
  const bin = await firstBin();
  if (!bin) return { ok: false, error: 'The tailscale command is not on this machine.', command };
  const listedBefore = await run(bin, ['funnel', 'status', '--json']);
  const before = parseFunnelStatus(listedBefore);
  const taken = inTheWay(listedBefore, { port: localPort, funnelPort, own: at?.own }, at?.dns);
  if (taken) return { ok: false, command, error: taken.what, missing: [taken] };
  // The proxy's listener is private too (src/api/proxyListener.ts): internet traffic there would be a tailnet device's.
  const onPrivate = (e: FunnelEntry) => targetsPort(e, privatePort) || (proxyPort !== undefined && targetsPort(e, proxyPort));
  const stray = before.entries.find(onPrivate);
  if (stray) {
    const to = targetsPort(stray, privatePort) ? privatePort : proxyPort;
    const why = { what: `Funnel already publishes ${stray.hostPort} to the private port ${to}.`, fix: 'Remove the forward to that private port before turning on public access.' };
    return { ok: false, command, error: `${why.what} ${why.fix}`, missing: [why] };
  }
  beforeChange?.();
  const run1 = await runFull(bin, ['funnel', '--bg', `--https=${funnelPort}`, `http://127.0.0.1:${localPort}`]);
  if (!run1.ok) {
    const why = funnelRefusal(run1.out);
    return { ok: false, command, error: why.what, missing: [why] };
  }
  const listed = await run(bin, ['funnel', 'status', '--json']);
  const after = parseFunnelStatus(listed);
  const mine = after.entries.find((e) => e.port === funnelPort);
  const wrong = after.entries.find(onPrivate);
  const wasPublic = (h: FunnelHandlerRef): boolean => before.entries.some((e) => e.hostPort === h.hostPort && !!e.handlers[h.mount!]);
  const went = publishedAt(after.entries, (e) => e.port === funnelPort, [localPort]).filter((h) => !wasPublic(h));
  if (went.length) {
    // Funnel stays allowed for a port while any path is left on it. `serve` for Hatchabot's own takes it off the whole port, and then that goes.
    // Twice at most: Tailscale refuses a change while another program makes one, and one just did. Not when something was public there before: its owner's.
    const open = before.entries.some((e) => e.port === funnelPort);
    let back = false;
    for (let tries = 0, done = open; !done && tries < 2; tries++) {
      await runFull(bin, ['serve', '--bg', `--https=${funnelPort}`, `http://127.0.0.1:${localPort}`]);
      await runFull(bin, ['funnel', `--https=${funnelPort}`, '--set-path=/', 'off']);
      const now = parseServeStatus(await run(bin, ['funnel', 'status', '--json']));
      const left = now.handlers.filter((h) => h.port === funnelPort && (h.funnel || loopbackTarget(h.proxy, localPort)));
      back = now.readable && !left.some((h) => h.funnel);
      done = now.readable && !left.length;
    }
    if (back) {
      const { what, fix } = wouldPublish(went, portsServed(listed));
      return { ok: false, command, error: 'Verify Funnel (EIO)', missing: [{ what: `${what} It came there while public access was being turned on, so Hatchabot took that back.`, fix }] };
    }
    return { ok: false, command, error: 'Verify Funnel (EIO)', missing: [{
      what: `Tailscale Funnel publishes ${went.map(handlerLine).join(', ')}: ${them(went, 'it', 'they')} came to port ${funnelPort} while public access was being turned on${open ? ', and other programs were on the internet there already, so Hatchabot left the port open' : ', and Hatchabot could not close the port to the internet again'}.`,
      fix: `Move ${them(went, 'that program', 'those programs')} to a port Funnel cannot open: ${moveCommands(went)}.`,
    }] };
  }
  if (!after.readable || !mine || !targetsPort(mine, localPort) || wrong) {
    // The caller first stops admission, then uses funnelOff to take the switch back.
    return { ok: false, command, error: 'Verify Funnel (EIO)', missing: [{ what: after.readable ? `Tailscale did not refuse, but what it lists for port ${funnelPort} is not Hatchabot's public address.` : NOT_LISTED.what, fix: NOT_LISTED.fix }] };
  }
  const host = mine.hostPort.replace(/:\d+$/, '');
  return { ok: true, command, url: `https://${host}${funnelPort === 443 ? '' : `:${funnelPort}`}` };
}

/**
 * A listener this process holds now (`unconfirmed` unset), or one it does not
 * (an automatically chosen bridge, a port it has not opened yet or could not
 * open): for that one, whoever answers at the address decides (`ListenerProbe`).
 * `container`: a door Docker publishes for a container Hatchabot runs (the
 * memory search door), where `::` is IPv6 alone; Node opens `::` for both
 * families (libuv clears IPV6_V6ONLY).
 */
export interface ListenerBinding { port: number; address?: string; unconfirmed?: boolean; container?: boolean }

/** Who answers a connect to an address: nobody (refused), another program (accepted), or not known (anything else). */
export type ListenerAnswer = 'refused' | 'answered' | 'unknown';
export type ListenerProbe = (ip: string, port: number) => Promise<ListenerAnswer>;

/** One TCP connect to an IP literal, given `timeoutMs`: ECONNREFUSED is nobody, a connection another program, anything else not known. */
export function connectListener(ip: string, port: number, timeoutMs = 1000): Promise<ListenerAnswer> {
  return new Promise((resolve) => {
    if (!isIP(ip)) { resolve('unknown'); return; }
    let timer: NodeJS.Timeout | undefined;
    const socket = connect({ host: ip, port, autoSelectFamily: false });
    const done = (answer: ListenerAnswer) => { clearTimeout(timer); socket.destroy(); resolve(answer); };
    timer = setTimeout(() => done('unknown'), timeoutMs);
    socket.once('connect', () => done('answered'));
    socket.once('error', (err: NodeJS.ErrnoException) => done(err.code === 'ECONNREFUSED' ? 'refused' : 'unknown'));
  });
}

/**
 * The probe a switch and the doctor use unless handed one. Under a test
 * runner it never connects (a test hands in its own, limited to the ports it
 * opened), as no changing command runs there (changesRefusedInTests).
 */
export const probeListener: ListenerProbe = (ip, port) =>
  underTestRunner() ? Promise.resolve('unknown') : connectListener(ip, port);

export interface FunnelOffOptions {
  onlyTargeting?: boolean; privatePorts?: number[]; bindings?: ListenerBinding[];
  /** Who answers at an address no confirmed binding holds (probeListener unless handed one). */
  probe?: ListenerProbe;
  /**
   * `localPort` is a private listener's, not the public one's (the held-Off
   * start's check): a handler there that another program answers is left
   * pending, never left alone as that program's.
   */
  privateTarget?: boolean;
  /**
   * The target was handed to Funnel by Hatchabot (journaled without
   * beforeFunnel, not verified gone): its own exact handler (`/` at
   * funnelPort to http://127.0.0.1:localPort) is removed even when another
   * program answers there now, since Hatchabot made the forward that now
   * publishes it (design S99 R10, as main did); it is returned in
   * `reachedOther` too. Any other handler another program answers stays.
   */
  handedToFunnel?: boolean;
  /** The listener for tailscale serve: a Funnel handler on 443 to it is the tailnet address made public, never removed here. */
  servePort?: number;
}

/** One web handler (its mount) or raw TCP forward (no mount) Funnel publishes, and where it goes. */
export interface FunnelHandlerRef { hostPort: string; port: number; mount?: string; target: string }
/** The handlers of a listed entry that land on `port`, each as its own command can name it (the doctor's exact command). */
export function handlersTo(e: FunnelEntry, port: number): FunnelHandlerRef[] {
  const p = e as Partial<PublishedFunnelEntry> & FunnelEntry;
  return [
    ...Object.entries(p.handlers ?? {}).flatMap(([mount, h]) => h.Proxy && targetMatchesPort(h.Proxy, port) ? [{ hostPort: e.hostPort, port: e.port, mount, target: h.Proxy }] : []),
    ...(p.tcpForward && targetMatchesPort(`tcp://${p.tcpForward}`, port) ? [{ hostPort: e.hostPort, port: e.port, target: p.tcpForward }] : []),
  ];
}
/** `box.example.com:8443/app → http://127.0.0.1:8092`, for the log. */
export const handlerLine = (h: FunnelHandlerRef): string => `${h.hostPort}${h.mount ?? ''} → ${h.target}`;
/** The command that takes off that one handler. */
export const handlerOffCommand = (h: FunnelHandlerRef): string =>
  h.mount === undefined ? `tailscale funnel --tcp=${h.port} off` : `tailscale funnel --https=${h.port} --set-path=${shellArg(h.mount)} off`;

/** An IPv4-mapped IPv6 address (`::ffff:127.0.0.1`, or as URL writes it `::ffff:7f00:1`) as the IPv4 address it is. */
function plainIp(host: string): string {
  const m = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(host);
  if (!m) return host;
  if (m[1]) return m[1];
  const hi = parseInt(m[2]!, 16), lo = parseInt(m[3]!, 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

/** An address of this machine: loopback, or one of its interfaces'. */
function onThisMachine(ip: string): boolean {
  if (ip.startsWith('127.') || ip === '::1') return true;
  return Object.values(networkInterfaces()).some(list => list?.some(nic => nic.address === ip));
}

function upstreamHost(target: string): string | undefined {
  if (/^\d+$/.test(target)) return '127.0.0.1';
  try {
    const url = new URL(target.includes('://') ? target : 'tcp://' + target);
    if (!['http:', 'https:', 'https+insecure:', 'tcp:'].includes(url.protocol)) return;
    return url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch { return; }
}

function listenerOwns(target: string, bindings: ListenerBinding[]): boolean {
  const named = upstreamHost(target);
  if (!named) return false;
  // `[::ffff:127.0.0.1]` is 127.0.0.1 (S99 review 1, #11c).
  const host = plainIp(named);
  return bindings.some(({ port, address, unconfirmed, container }) => {
    if (unconfirmed || !address || !targetMatchesPort(target, port)) return false;
    // The bound address read as reachesHeld reads it: `::ffff:127.0.0.1` is 127.0.0.1, and Node's `::` takes both families.
    const bind = plainIp(address.toLowerCase().replace(/^\[|\]$/g, ''));
    if (isIP(host) && host === bind) return true;
    if (bind !== '0.0.0.0' && bind !== '::') return false;
    if (bind === '0.0.0.0' ? isIP(host) !== 4 : container && isIP(host) !== 6) return false;
    if (host.startsWith('127.') || host === '::1') return true;
    return Object.values(networkInterfaces()).some(list => list?.some(nic => nic.address === host));
  });
}

// A definite match authorizes removal. A possible match only keeps verification pending.
function mayReachBinding(target: string, { port, address }: ListenerBinding): boolean {
  if (target === 'text' || target.startsWith('path:')) return false;
  if (target === 'unknown') return true;
  if (port !== 0 && !targetMatchesPort(target, port)) return false;
  const host = upstreamHost(target);
  if (!host || !isIP(host) || !address || !isIP(address)) return true;
  // IPv6 wildcard sockets may also accept IPv4. Mapped addresses need the same caution.
  if (address === '::' || host === '::' || host === '0.0.0.0' || address.includes('%')) return true;
  if (address.toLowerCase().startsWith('::ffff:') || host.startsWith('::ffff:')) return true;
  if (isIP(address) === 6 && isIP(host) === 6) return new URL('http://[' + address + ']').hostname === '[' + host + ']';
  if (address === '0.0.0.0') return isIP(host) === 4;
  return host === address;
}

export function mayReachPrivateListener(e: FunnelEntry, bindings: ListenerBinding[]): boolean {
  return bindings.length > 0 && (!e.targets.length || e.targets.some(t => bindings.some(b => mayReachBinding(t, b))));
}

async function funnelNode(bin: string) {
  const status = JSON.parse(await run(bin, ['status', '--json']) ?? 'null');
  const dns = z.string().parse(status?.Self?.DNSName).replace(/\.$/, '');
  return { dns };
}

function addressable(e: PublishedFunnelEntry, node?: { dns: string }): boolean {
  return !!node?.dns && !e.foreground && e.hostPort === `${node.dns}:${e.port}`
    && Number.isInteger(e.port) && e.port > 0 && e.port <= 65535;
}

/**
 * Take the public address down, and confirm from Tailscale's own configuration that nothing reaches the public listener any more.
 * The CLI addresses a background handler by this node's DNS name, port and exact mount.
 * Even the root needs --set-path=/ because omitting it selects every mount.
 * At an unverified switch's HTTPS port, also take back forwards to private Hatchabot
 * listeners and keep the switch pending if the published entry has no identifiable handler.
 *
 * Whose a handler is (HB-1862, design S99), judged just before its removal
 * command: Hatchabot's only when its upstream is a listener this process holds
 * now (a confirmed binding), or an address of this machine at one of these
 * listeners' ports where a connect is refused (nobody is there; it would serve
 * whoever opens that port next). One whose address another program answers is
 * that program's: left alone and returned in `foreign`, not pending (but for
 * a private listener, or Hatchabot's own handler of a target it handed to
 * Funnel: those stay pending). Anything else (a host name, a probe with no
 * answer) stays pending, as before.
 */
export async function funnelOff(localPort: number, funnelPort: number, {
  onlyTargeting = false, privatePorts = [], bindings, probe = probeListener, privateTarget = false, handedToFunnel = false, servePort,
}: FunnelOffOptions = {}): Promise<FunnelResult> {
  const retry = 'hatchabot reach off';
  const command = `tailscale funnel --https=${funnelPort} --set-path=/ off`;
  const found = await findBin();
  // No Tailscale on this machine at all (a Caddy-only deploy): Funnel publishes nothing, so nothing is left (HB-2047).
  if (found.absent) return { ok: true, removed: [], foreign: [] };
  // (A test that hands in its own places and has no command there is told so, as a machine would be.)
  if (changesRefusedInTests() && (found.bin || !lookupForTests)) return { ok: false, error: 'Tests never change this machine\'s Tailscale (set HATCHABOT_TAILSCALE_BIN to a shim).', command: retry };
  const bin = found.bin;
  if (!bin) return { ok: false, error: 'The tailscale command was not found or did not answer.', command: retry, noCommand: true };
  const readStatus = async () => parseFunnelStatus(await run(bin, ['funnel', 'status', '--json']));
  const before = await readStatus();
  if (!before.readable) return { ok: false, command: retry, error: 'Cannot read Funnel configuration.' };
  const matches = (e: FunnelEntry, target: string) => targetMatchesPort(target, localPort)
    || (!onlyTargeting && e.port === funnelPort && privatePorts.some(p => p > 0 && targetMatchesPort(target, p)));
  // The public listener is Hatchabot's only when the caller says this process holds it: never by its address alone (HB-1862).
  const publicListener = { port: localPort, address: '127.0.0.1', unconfirmed: true };
  const listeners = bindings ?? [publicListener, ...privatePorts.map(port => ({ port }))];
  const privateListeners = listeners.filter(b => privatePorts.includes(b.port));
  const local = (target: string) => listenerOwns(target, listeners);
  // Where a connect decides: an IP of this machine, at the port of a listener here that it may reach.
  const probeAt = (target: string): { ip: string; port: number } | undefined => {
    const host = upstreamHost(target);
    const ip = host && isIP(host) ? plainIp(host) : undefined;
    const port = targetPortOf(target);
    if (!ip || port === undefined || !onThisMachine(ip)) return undefined;
    return listeners.some(b => b.port === port && mayReachBinding(target, b)) ? { ip, port } : undefined;
  };
  type Verdict = 'mine' | 'nobody' | 'foreign' | 'unknown';
  const judge = async (e: FunnelEntry, target: string): Promise<Verdict> => {
    if (!matches(e, target)) return 'unknown';
    if (local(target)) return 'mine';
    const at = probeAt(target);
    if (!at) return 'unknown';
    const answer = await probe(at.ip, at.port).catch((): ListenerAnswer => 'unknown');
    return answer === 'refused' ? 'nobody' : answer === 'answered' ? 'foreign' : 'unknown';
  };
  // Could be Hatchabot's, before any probe: for a sibling that changed between two removals.
  const mayBeOurs = (e: FunnelEntry, target: string) => matches(e, target) && (local(target) || !!probeAt(target));
  // The tailnet address (tailscale serve on 443, to the listener for it) made public: removing it may take serve with it.
  const servesTailnet = (port: number, target: string) => servePort !== undefined && port === 443 && targetMatchesPort(target, servePort);
  const key = (e: PublishedFunnelEntry, mount?: string) => `${e.hostPort}\n${e.foreground}\n${mount ?? ''}`;
  const verdicts = new Map<string, Verdict>();
  /** Handlers left alone as another program's: no longer counted as forwarding here. */
  const alone = new Set<string>();
  const reaches = (e: FunnelEntry, target: string) => matches(e, target) && listeners.some(b => mayReachBinding(target, b));
  const reaching = (e: PublishedFunnelEntry): FunnelHandlerRef[] => [
    ...Object.entries(e.handlers).flatMap(([mount, h]) => h.Proxy && reaches(e, h.Proxy) && !alone.has(key(e, mount))
      ? [{ hostPort: e.hostPort, port: e.port, mount, target: h.Proxy }] : []),
    ...(e.tcpForward && reaches(e, `tcp://${e.tcpForward}`) && !alone.has(key(e)) ? [{ hostPort: e.hostPort, port: e.port, target: e.tcpForward }] : []),
  ];
  const forwardsHere = (e: PublishedFunnelEntry) => reaching(e).length > 0;
  const matching = before.entries.filter(forwardsHere);
  const identity = async () => {
    const self = await funnelNode(bin).catch(() => undefined);
    return self && { ...self, local };
  };
  let node: Awaited<ReturnType<typeof identity>>;
  // Since Tailscale 1.52, an explicit --set-path (including /) selects exactly one handler.
  // Unknown clients keep a shared port intact until the owner verifies the operation.
  const version = matching.length ? /^(\d+)\.(\d+)\.\d+\b/.exec(await run(bin, ['--version']) ?? '') : null;
  const mountScoped = version?.[1] === '1' && Number(version[2]) >= 52;
  const attempts: Array<{ hostPort: string; mount?: string; target: string; detail: string }> = [];
  const removed: FunnelHandlerRef[] = [], foreign: FunnelHandlerRef[] = [], reachedOther: FunnelHandlerRef[] = [];
  let current = before;
  for (const original of matching) {
    const mounts = original.tcpForward ? [undefined] : Object.keys(original.handlers);
    for (const mount of mounts) {
      // A previous removal may have waited on the daemon. Select the next mount from its readback.
      const e = current.entries.find(entry => entry.hostPort === original.hostPort && entry.foreground === original.foreground);
      if (!e) continue;
      node = await identity();
      if (!addressable(e, node) || e.lastOnSharedListener) continue;
      let args: string[], target: string, upstream: string;
      if (mount === undefined) {
        if (!e.tcpForward || Object.keys(e.handlers).length || !reaches(e, `tcp://${e.tcpForward}`)) continue;
        args = ['funnel', `--tcp=${e.port}`, 'off'];
        target = e.tcpForward;
        upstream = `tcp://${e.tcpForward}`;
      } else {
        const handler = e.handlers[mount];
        if (e.tcpForward || !mount.startsWith('/') || !handler?.Proxy || !reaches(e, handler.Proxy)) continue;
        if (e.webMode !== 'https' || (!mountScoped && Object.keys(e.handlers).length > 1)) continue;
        args = ['funnel', `--https=${e.port}`, `--set-path=${mount}`, 'off'];
        target = upstream = handler.Proxy;
      }
      if (servesTailnet(e.port, upstream)) continue;
      const ref: FunnelHandlerRef = { hostPort: e.hostPort, port: e.port, ...(mount !== undefined ? { mount } : {}), target };
      const verdict = await judge(e, upstream);
      verdicts.set(key(e, mount), verdict);
      // Hatchabot's own exact handler of a target it handed to Funnel: removed even when another program answers there
      // now, since that forward, Hatchabot's making, is what publishes the program (design S99 R10, main's protection).
      const madeHere = verdict === 'foreign' && handedToFunnel && e.port === funnelPort && mount === '/' && upstream === `http://127.0.0.1:${localPort}`;
      if (verdict === 'foreign' && !madeHere) {
        // Another program answers there, behind a forward that is not Hatchabot's own: left alone.
        if (!privateTarget && targetMatchesPort(upstream, localPort)) { alone.add(key(e, mount)); foreign.push(ref); }
        continue;
      }
      if (verdict !== 'mine' && verdict !== 'nobody' && !madeHere) continue;
      const result = await runFull(bin, args);
      attempts.push({ hostPort: e.hostPort, mount, target,
        detail: result.ok ? 'is still published after removal' : 'was refused: ' + (result.out.slice(0, 500) || 'no CLI output') });
      current = await readStatus();
      if (!current.readable) break;
      const remaining = current.entries.find(next => next.hostPort === e.hostPort && !next.foreground);
      if ((mount === undefined ? remaining?.tcpForward : remaining?.handlers[mount]?.Proxy) !== target) {
        removed.push(ref);
        if (madeHere) reachedOther.push(ref);
      }
      const missing = Object.keys(e.handlers).find(path => {
        if (path === mount) return false;
        if (!remaining?.handlers[path] || remaining.webMode !== e.webMode || (e.hasTcpListener && !remaining.hasTcpListener)) return true;
        // Another intended removal may have been repointed in the meantime. Judge it on its next turn.
        const previous = e.handlers[path]!;
        return !(previous.Proxy && mayBeOurs(e, previous.Proxy)) && !isDeepStrictEqual(previous, remaining.handlers[path]);
      });
      if (missing !== undefined) return {
        ok: false, command: retry, siblingLost: true, privateLeft: current.entries.some(next => mayReachPrivateListener(next, privateListeners)),
        error: `Mount ${missing} on ${e.hostPort} is no longer published after removing ${mount}.`, removed, foreign, reachedOther,
      };
    }
  }
  const after = current === before ? await readStatus() : current;
  if (!after.readable) return { ok: false, command: retry, error: 'Funnel\'s configuration could not be read back.', removed, foreign, reachedOther };
  const left = after.entries.filter(e => forwardsHere(e) || (!onlyTargeting && e.port === funnelPort && !e.targets.length)
    || (!onlyTargeting && e.port === funnelPort && e.targets.includes('unknown')));
  if (left.length) {
    const privateLeft = left.some(e => mayReachPrivateListener(e, privateListeners));
    node = await identity();
    const known = left.every(e => e.port === funnelPort);
    const entry = left[0]!;
    const proxy = entry.handlers['/']?.Proxy;
    const judged = (e: PublishedFunnelEntry, mount?: string) => verdicts.get(key(e, mount));
    const ours = (v?: Verdict) => v === 'mine' || v === 'nobody';
    const root = left.length === 1 && addressable(entry, node) && !entry.lastOnSharedListener && entry.targets.length === 1 && entry.webMode === 'https' && proxy && ours(judged(entry, '/'));
    // Name the handler that is pending, not another one on the same port (S40 review 2, #12).
    const pending = reaching(entry)[0];
    const [mount, handler] = pending?.mount !== undefined ? [pending.mount, entry.handlers[pending.mount]]
      : Object.entries(entry.handlers).find(([, h]) => !h.Proxy && !h.Path && h.Text === undefined) ?? [];
    const verdict = judged(entry, mount);
    const tailnet = left.flatMap(reaching).find(h => servesTailnet(h.port, h.target));
    const attempted = attempts.find(a => left.some(e => e.hostPort === a.hostPort && !e.foreground
      && (a.mount === undefined ? e.tcpForward : e.handlers[a.mount]?.Proxy) === a.target));
    const reason = entry.foreground ? 'belongs to a foreground session'
      : !addressable(entry, node) ? 'cannot be addressed under the current node name'
      : entry.lastOnSharedListener ? 'shares its TCP listener with another node name'
      : (!handler?.Proxy && !entry.tcpForward) ? 'has an unidentified destination'
      : pending && servesTailnet(pending.port, pending.target) ? 'publishes the tailnet address (tailscale serve on 443) to the internet'
      : verdict === 'foreign' ? 'reaches another program that listens there now'
      : verdict === 'unknown' || (verdict === undefined && handler?.Proxy && !mayBeOurs(entry, handler.Proxy)) ? 'has an unconfirmed listener address'
      : !entry.tcpForward && entry.webMode !== 'https' ? 'uses a web mode the Funnel CLI cannot remove separately'
      : !mountScoped && Object.keys(entry.handlers).length > 1 ? 'needs a CLI with mount-scoped removal'
      : 'was refused or is still published after removal';
    // Only a hand removes the tailnet address made public; then serve is pointed back at its listener.
    const serveRestore = tailnet && servePort !== undefined ? serveCommand(servePort) : undefined;
    // A forward another program answers, or one nobody could be asked about, stays: the warning names it with its own command.
    const named = pending && (verdict === 'foreign' || verdict === 'unknown') ? pending : undefined;
    return { ok: false,
      command: tailnet && serveRestore ? `${handlerOffCommand(tailnet)}, then ${serveRestore}` : named ? handlerOffCommand(named) : known && root ? command : retry,
      mountLeft: true, privateLeft, removed, foreign, reachedOther, ...(serveRestore ? { serveRestore } : {}),
      ...(named ? { pendingHandler: { ...named, whose: verdict === 'foreign' ? 'other' as const : 'unknown' as const } } : {}),
      error: attempted ? `Funnel forward ${attempted.hostPort}${attempted.mount ?? ''} ${attempted.detail}.`
        : `Funnel forward ${entry.hostPort}${mount ?? ''} ${reason}.` };
  }
  return { ok: true, removed, foreign, reachedOther };
}

// ---- `tailscale serve` moved to the proxy's listener (HB-1239) ---------------

/** The port of the listener `tailscale serve` is pointed at (src/api/proxyListener.ts), on 127.0.0.1. */
export const PROXY_PORT_DEFAULT = 8094;

/** HATCHABOT_PROXY_PORT, or its default. */
export function proxyPort(env: NodeJS.ProcessEnv = process.env): number {
  const v = env.HATCHABOT_PROXY_PORT?.trim();
  const n = Number(v);
  return v && Number.isInteger(n) && n >= 1 && n <= 65535 ? n : PROXY_PORT_DEFAULT;
}

/** The command that points `tailscale serve` (443, the tailnet address) at that listener. */
export const serveCommand = (port: number): string => `tailscale serve --bg http://127.0.0.1:${port}`;

/** Whether this process's listener for `tailscale serve` is open, and why not (src/api/proxyListener.ts). */
export interface ProxyListenerState { listening: boolean; port: number; error?: string }

/**
 * Why serve was not moved or turned on: never onto a listener that did not
 * open, where the tailnet address would stop answering (the owner's call,
 * 2026-11-24). `why` is the listener's own reason, when there is one.
 */
export const listenerNotOpen = (port: number, why?: string): string =>
  `Tailscale serve was left as it is: Hatchabot's listener for it, 127.0.0.1:${port}, is not open.${why ? ` ${/[.!?]$/.test(why) ? why : `${why}.`}` : ''}`;

/**
 * The start's log line when the listener did not open, saying what is true
 * for the tailnet from serve's own handlers: cut off when serve already sends
 * it there; one shared sign-in limit when serve is still on the app's own
 * port; nothing more when serve is not set up (HB-1239).
 */
export function listenerDownWords(handlers: ServeHandler[], mainPort: number, port: number, why?: string, held?: readonly HeldAddress[]): string {
  // At the app's own port, only an entry that reaches an address its listener holds (HB-2057; none known: any).
  const to = (p: number) => handlers.some((h) => !h.funnel && loopbackTarget(h.proxy, p) && (p !== mainPort || !held?.length || reachesHeld(h.proxy, p, held)));
  const what = to(port) ? ' Tailscale serve sends your tailnet there, so your tailnet address does not answer until it opens.'
    : to(mainPort) ? ` Tailscale serve still sends your tailnet to port ${mainPort}, where every device on it shares one sign-in limit.`
    : '';
  return `${listenerNotOpen(port, why)}${what} hatchabot doctor says what to do.`;
}

/** One web handler `tailscale serve` (or Funnel) has: where it listens, and what it passes on to. */
export interface ServeHandler {
  hostPort: string;
  port: number;
  /** The path it is mounted at ("/" for the whole address). */
  mount: string;
  /** Its target (`http://127.0.0.1:8080`), or undefined for a file or text handler. */
  proxy?: string;
  /** The folder, file or text (`text:…`) Tailscale serves itself, as its command takes it. */
  own?: string;
  /** Served over HTTPS (--https), not plain HTTP (--http). */
  https: boolean;
  /** Published to the internet too. */
  funnel: boolean;
  /** Made by a `tailscale serve` still running in a terminal (no --bg): only that session can change it. */
  foreground: boolean;
}

/** `tailscale serve status --json` (the same configuration Funnel's status prints): every web handler. */
export function parseServeStatus(raw: string | undefined): { readable: boolean; handlers: ServeHandler[] } {
  if (raw === undefined) return { readable: false, handlers: [] };
  interface Cfg {
    TCP?: Record<string, { HTTPS?: boolean; HTTP?: boolean }>;
    Web?: Record<string, { Handlers?: Record<string, { Proxy?: string; Path?: string; Text?: string }> }>;
    AllowFunnel?: Record<string, boolean>;
    Foreground?: Record<string, Cfg | null>;
  }
  let cfg: Cfg;
  try { cfg = JSON.parse(raw.trim() || '{}') ?? {}; } catch { return { readable: false, handlers: [] }; }
  if (typeof cfg !== 'object' || Array.isArray(cfg)) return { readable: false, handlers: [] };
  const handlers: ServeHandler[] = [];
  const read = (c: Cfg, foreground: boolean): void => {
    for (const [hostPort, web] of Object.entries(c.Web ?? {})) {
      const port = Number(hostPort.split(':').pop());
      const https = c.TCP?.[String(port)]?.HTTP !== true;
      for (const [mount, h] of Object.entries(web?.Handlers ?? {})) {
        const own = h ? ownContent(h) : undefined;
        handlers.push({ hostPort, port, mount, proxy: typeof h?.Proxy === 'string' ? h.Proxy : undefined, ...(own ? { own } : {}), https, funnel: c.AllowFunnel?.[hostPort] === true, foreground });
      }
    }
  };
  read(cfg, false);
  for (const fg of Object.values(cfg.Foreground ?? {})) if (fg && typeof fg === 'object') read(fg, true);
  return { readable: true, handlers };
}

/** What a handler serves of its own, no program's: a folder or file, or a text, as `tailscale serve` takes it. */
const ownContent = (h: { Path?: string; Text?: string }): string | undefined => h.Path || (typeof h.Text === 'string' ? `text:${h.Text}` : undefined);

/** Every port the same configuration listens on, a raw TCP forward's too, which is no web handler. */
function portsServed(raw: string | undefined): Set<number> {
  interface Cfg { TCP?: Record<string, unknown>; Foreground?: Record<string, Cfg | null> }
  const read = (c: Cfg | null): string[] => [...Object.keys(c?.TCP ?? {}), ...Object.values(c?.Foreground ?? {}).flatMap(read)];
  try { return new Set([...read(JSON.parse(raw || 'null')).map(Number), ...parseServeStatus(raw).handlers.map((h) => h.port)]); } catch { return new Set(); }
}

/** A target on this machine's loopback, at this port: what Hatchabot and its guide have ever pointed serve at. */
const loopbackTarget = (proxy: string | undefined, port: number): boolean =>
  !!proxy && new RegExp(`^(?:https?|https\\+insecure)://(?:127\\.\\d+\\.\\d+\\.\\d+|localhost|\\[::1\\]):${port}(?:/|$)`, 'i').test(proxy);

/** Is this serve or Funnel target a port of this machine's loopback? */
const onLoopback = (proxy: string | undefined): boolean => !!proxy && /^(?:https?|https\+insecure):\/\/(?:127\.\d+\.\d+\.\d+|localhost|\[::1\]):\d+\/?$/i.test(proxy);

/** An address the app's own listener holds now, as Fastify's `app.addresses()` gives it. */
export interface HeldAddress { address: string; port: number }

/**
 * A serve entry that is another program's: one at the app's own port that reaches no address its listener holds, or one
 * at the tailnet address itself (HB-2057). `where` when serve's configuration was read. `published`: on 443 and public
 * through Funnel (Hatchabot's own public address there too), which serving Hatchabot at 443 would end.
 */
export interface ServeOther { where?: string; target: string; published?: true }
const otherOf = (h: ServeHandler): ServeOther => ({ where: `${h.hostPort}${h.mount === '/' ? '' : h.mount}`, target: (h.proxy ?? h.own ?? 'unknown').replace(/^[a-z+]+:\/\//i, ''),
  ...(h.funnel && h.port === 443 ? { published: true as const } : {}) });

/** `192.0.2.20:8080`, `[2001:db8::20]:8080`: the addresses the app's listener holds, as said to people. */
export const heldWords = (held: readonly HeldAddress[]): string =>
  held.map(({ address, port }) => `${isIP(address) === 6 ? `[${address}]` : address}:${port}`).join(' and ');

/**
 * The HTTPS port the command beside another program serves Hatchabot on:
 * one Funnel cannot publish (FUNNEL_PORTS), so Hatchabot's own public-access
 * switch never takes it, and the tailnet address is never made public there
 * (S109 release review B).
 */
export const SERVE_BESIDE_PORT = 8444;

/** The command that serves Hatchabot on the tailnet at that port, leaving 443 to the program that has it (HB-2057). */
export const serveElsewhereCommand = (proxyPort: number): string => `tailscale serve --bg --https=${SERVE_BESIDE_PORT} http://127.0.0.1:${proxyPort}`;

/** Another program's entry at the tailnet address itself (443, `/`), where Turn on would land, or public at that port, which Turn on would end; one whose place is not known counts as there. */
export const takesTailnetRoot = (o: ServeOther): boolean => !!o.published || !o.where || /:443$/.test(o.where);

/**
 * Why serve's entries at the app's own port are left as they are, and the way
 * on (HB-2057): they reach no address Hatchabot's listener holds, so another
 * program has them, and serve is never pointed away from it. With `proxyPort`,
 * the way back to an entry of Hatchabot's own from before its port was
 * changed, which the listing cannot tell from another program's.
 */
export function otherProgramWords(others: readonly ServeOther[], held: readonly HeldAddress[], proxyPort?: number): string {
  const pub = others.filter((o) => o.published), rest = others.filter((o) => !o.published), many = rest.length > 1;
  const list = (os: readonly ServeOther[]) => os.map((o) => `${o.where ?? 'something'} to ${o.target}`).join(', ');
  const way = others.some(takesTailnetRoot) ? 'To reach Hatchabot on your tailnet too, serve it on another HTTPS port.'
    : 'Your tailnet address itself (443) is free for Hatchabot: the setup guide\'s Turn on HTTPS serves it there.';
  const perhapsOurs = proxyPort !== undefined && rest.some((o) => takesTailnetRoot(o) && !held.some(({ port }) => loopbackTarget(`http://${o.target}`, port)) && onLoopback(`http://${o.target}`));
  return [
    rest.length && `Tailscale serve sends ${list(rest)}, but Hatchabot listens on ${heldWords(held) || 'no address it can name'} only, so ${many ? 'those are' : 'that is'} another program's, and Hatchabot leaves ${many ? 'them' : 'it'} as ${many ? 'they are' : 'it is'}.`,
    pub.length && `Tailscale Funnel sends the internet from ${list(pub)}. Serving Hatchabot on your tailnet at that port would end that, so Hatchabot leaves it as it is.`,
    way,
    perhapsOurs && `If it was Hatchabot's own, from before its port was changed in .env, take the address back: ${serveCommand(proxyPort)}.`,
  ].filter(Boolean).join(' ');
}

/**
 * Does a serve target at the app's port reach an address its listener holds
 * now (HB-2057)? An IP reaches that same address, or the wildcard of its
 * family (`::` takes both: Node opens it dual-stack); `localhost` reaches a
 * loopback or wildcard address. On a listener bound to a LAN address alone,
 * nothing on loopback is Hatchabot's.
 */
function reachesHeld(proxy: string | undefined, mainPort: number, held: readonly HeldAddress[]): boolean {
  const named = proxy ? upstreamHost(proxy) : undefined;
  if (!named) return false;
  const host = plainIp(named);
  return held.some(({ address, port }) => {
    if (port !== mainPort) return false;
    const bound = plainIp(address.toLowerCase());
    if (bound === '::') return true;
    if (host === 'localhost') return bound === '0.0.0.0' || bound === '127.0.0.1' || bound === '::1';
    if (bound === '0.0.0.0') return isIP(host) === 4;
    return bound === host;
  });
}

/** The command that points one handler at the proxy's listener, keeping where it listens, its path, and its target's path. */
export function repointArgs(h: ServeHandler, proxyPort: number): string[] {
  const targetPath = /^[a-z+]+:\/\/[^/]+(\/.+)$/i.exec(h.proxy ?? '')?.[1] ?? '';
  return ['serve', '--bg', `--${h.https ? 'https' : 'http'}=${h.port}`, ...(h.mount !== '/' ? [`--set-path=${h.mount}`] : []), `http://127.0.0.1:${proxyPort}${targetPath}`];
}

export interface ServeLeft {
  /** Where it listens (`box.tailnet.ts.net:443`, and its path when not "/"). */
  where: string;
  /** What to run; none for one only its own terminal can change. */
  command?: string;
  why?: string;
}
export interface RepointResult {
  /** Handlers pointed at the proxy's listener now. */
  moved: string[];
  /** Handlers still on the app's own port, each with what to do. */
  left: ServeLeft[];
  /** Why nothing could be looked at or changed. */
  error?: string;
  /** Nothing was changed because the listener for serve is not open (`listenerNotOpen`). */
  noListener?: true;
  /** Entries at the app's own port that reach no address its listener holds: another program's, left as they are (HB-2057). */
  others?: ServeOther[];
}

/**
 * What still lands on the app's own port, and the command for each (read
 * only: hatchabot doctor). With `held`, only an entry that reaches an
 * address the app's listener holds (HB-2057).
 */
export function serveLeftOnMainPort(handlers: ServeHandler[], mainPort: number, proxyPort: number, held?: readonly HeldAddress[]): ServeLeft[] {
  return handlers.filter((h) => !h.funnel && loopbackTarget(h.proxy, mainPort) && (!held || reachesHeld(h.proxy, mainPort, held))).map((h) => ({
    where: `${h.hostPort}${h.mount === '/' ? '' : h.mount}`,
    ...(h.foreground
      ? { why: `a \`tailscale serve\` running in a terminal made it: stop that one (Ctrl+C), then run tailscale ${repointArgs({ ...h, foreground: false }, proxyPort).join(' ')}` }
      : { command: `tailscale ${repointArgs(h, proxyPort).join(' ')}` }),
  }));
}

/** What `tailscale serve` passes on now, read only. */
export async function serveStatus(): Promise<{ readable: boolean; handlers: ServeHandler[] }> {
  const bin = await firstBin();
  if (!bin) return { readable: false, handlers: [] };
  return parseServeStatus(await run(bin, ['serve', 'status', '--json']));
}

/**
 * Point `tailscale serve` at the proxy's listener wherever it still lands on
 * the app's own port (an install from before HB-1239, whose serve was turned
 * on from the setup guide or by hand): each handler on this machine's
 * loopback at that port, keeping where it listens and its path, then read
 * back. Never a Funnel entry (internet traffic on a private port is refused
 * by the safeguards), nor one a foreground `tailscale
 * serve` holds, nor a target elsewhere: those are said, with the command.
 * Run at every start; nothing to do is the usual answer. Never onto a
 * listener that did not open (`listener`, this process's): then nothing is
 * changed, and the answer says why. Only an entry that reaches an address the
 * app's listener holds now (`held`, its `app.addresses()`) is Hatchabot's:
 * with HATCHABOT_BIND a LAN address, 127.0.0.1:<PORT> is another program's,
 * never moved, and returned in `others` (HB-2057). No address known (asked
 * before the listener opened): nothing is changed, and the answer says so.
 */
export async function repointServe(mainPort: number, listener: ProxyListenerState, held: readonly HeldAddress[]): Promise<RepointResult> {
  const proxyPort = listener.port;
  if (mainPort === proxyPort) return { moved: [], left: [] };
  const bin = await firstBin();
  if (!bin) return { moved: [], left: [] };
  if (!held.length) return { moved: [], left: [], error: 'Hatchabot could not tell which addresses its listener holds, so Tailscale serve was left as it is.' };
  const before = parseServeStatus(await run(bin, ['serve', 'status', '--json']));
  if (!before.readable) return { moved: [], left: [], error: 'Tailscale\'s serve configuration could not be read.' };
  const ours = (handlers: ServeHandler[]) => handlers.filter((h) => reachesHeld(h.proxy, mainPort, held));
  const mine = ours(before.handlers);
  const others = before.handlers.filter((h) => loopbackTarget(h.proxy, mainPort) && !mine.includes(h)).map(otherOf);
  const said = (r: RepointResult): RepointResult => others.length ? { ...r, others } : r;
  const stale = mine.filter((h) => !h.funnel && !h.foreground && loopbackTarget(h.proxy, mainPort));
  if (!stale.length) return said({ moved: [], left: serveLeftOnMainPort(mine, mainPort, proxyPort) });
  if (!listener.listening) return said({ moved: [], left: serveLeftOnMainPort(mine, mainPort, proxyPort), error: listenerNotOpen(proxyPort, listener.error), noListener: true });
  if (changesRefusedInTests()) return said({ moved: [], left: serveLeftOnMainPort(mine, mainPort, proxyPort), error: 'Tests never change this machine\'s Tailscale (set HATCHABOT_TAILSCALE_BIN to a shim).' });
  let error: string | undefined;
  for (const h of stale) {
    const r = await runFull(bin, repointArgs(h, proxyPort));
    if (!r.ok) error = r.out.split('\n').slice(0, 4).join(' ').slice(0, 400) || 'tailscale serve failed.';
  }
  const after = parseServeStatus(await run(bin, ['serve', 'status', '--json']));
  if (!after.readable) return said({ moved: [], left: stale.map((h) => ({ where: `${h.hostPort}${h.mount === '/' ? '' : h.mount}`, command: `tailscale ${repointArgs(h, proxyPort).join(' ')}` })), error: error ?? 'Tailscale\'s serve configuration could not be read back.' });
  const moved = stale.filter((h) => after.handlers.some((a) => a.hostPort === h.hostPort && a.mount === h.mount && loopbackTarget(a.proxy, proxyPort)))
    .map((h) => `${h.hostPort}${h.mount === '/' ? '' : h.mount}`);
  return said({ moved, left: serveLeftOnMainPort(ours(after.handlers), mainPort, proxyPort), ...(error ? { error } : {}) });
}

/** An export is one shell command. Deleting its line is safe only when the
 * setting being edited is its sole assignment. Ignore quoted/escaped spaces
 * in values and words after a shell comment. */
function sharedExport(line: string, keys: string[]): boolean {
  if (!/^[ \t]*export[ \t]/.test(line)) return false;
  const words = line.match(/(?:\\.|\$'(?:\\.|[^'\\])*'|'[^']*'|"(?:\\.|[^"\\])*"|[^ \t'"\\])+/g) ?? [];
  let count = 0, targeted = false;
  for (const word of words) {
    if (word.startsWith('#')) break;
    const equals = word.indexOf('=');
    if (equals < 0) continue;
    // Bash also accepts export "NAME=value" and quoted pieces of the name.
    const name = word.slice(0, equals).replace(/['"\\]/g, '').replace(/\+$/, '');
    count++;
    if (keys.includes(name)) targeted = true;
  }
  return targeted && count > 1;
}

function settingsEditError(body: string, keys: string[]) {
  const refuse = (error: string) => ({ ok: false, code: 'ENOTSUP', error });
  const lines = body.split(/\r?\n/);
  const cr = lines.findIndex(line => line.includes('\r'));
  if (cr >= 0) return refuse(`The settings file contains a bare carriage return on line ${cr + 1}. Use LF or CRLF line endings before saving.`);

  const span = multilineSetting(body);
  if (span) return refuse(`Cannot edit settings while ${span.name} on line ${span.line} spans multiple lines. Put its value on one line first.`);
  const shared = lines.findIndex(line => sharedExport(line, keys));
  if (shared >= 0) return refuse(`An export sets multiple assignments on line ${shared + 1}. Put each assignment on its own line before saving.`);
}

/** Take a setting out of force in .env: its live lines become comments (the file's next tidy lists it with its default). */
export function unsetEnvVar(envPath: string, ...keys: string[]): Promise<SettingsSave> {
  const re = new RegExp(`^\\s*(?:export\\s+)?(?:${keys.join('|')})\\s*=`);
  return editSettings(envPath, (err) => ({ ok: false, error: 'Could not read the settings', code: switchErrorCode(err) }), (body) => {
    const refusal = settingsEditError(body, keys);
    if (refusal) return refusal;
    return { text: body.split('\n').map((l) => (re.test(l) ? `# ${l.trim()}` : l)).join('\n'), result: { ok: true } };
  });
}
