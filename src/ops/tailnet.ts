import { serviceEnvironment } from '../config/liveSettings.js';
import { FUNNEL_PORTS, switchErrorCode } from './publicIntent.js';
import { z } from 'zod';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { networkInterfaces } from 'node:os';
import { launchdValues, multilineSetting, replaceEnvFile, withEnvFileLock } from '../config/envFile.js';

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
];

/** The Mac app, whether or not its CLI can be found. */
const APP_BUNDLES = [
  '/Applications/Tailscale.app',
  `${process.env.HOME ?? ''}/Applications/Tailscale.app`,
];

function run(bin: string, args: string[], timeoutMs = 4000): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(bin, args, { env: serviceEnvironment(), timeout: timeoutMs, encoding: 'utf8' }, (err, stdout) =>
      resolve(err ? undefined : String(stdout).trim()));
  });
}

async function firstBin(): Promise<string | undefined> {
  // A named binary is the only one used: tests point this at a shim, so no
  // test can ever reach the machine's real Tailscale (HATCHABOT_TAILSCALE_BIN).
  const named = process.env.HATCHABOT_TAILSCALE_BIN?.trim();
  if (named) return (await run(named, ['--version'], 2500)) ? named : undefined;
  // Nor even looked up: under a test runner, a test that named none has none.
  if (process.env.VITEST) return undefined;
  for (const b of BINS) {
    if (b.startsWith('/') && !existsSync(b)) continue;
    if (await run(b, ['--version'], 2500)) return b;
  }
  return undefined;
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
 * there, it is `serving` with `oldPort`.
 */
export async function tailnetInfo(port: number, mainPort?: number): Promise<TailnetInfo> {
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
  // `serve status` prints the proxy table; we only need to know whether 443
  // lands on our port. The JSON shape has changed across releases, so match
  // the port in either form rather than parsing a schema.
  const serveRaw = (await run(bin, ['serve', 'status'])) ?? (await run(bin, ['serve', 'status', '--json'])) ?? '';
  const lands = (p: number) => new RegExp(`(127\\.0\\.0\\.1|localhost):${p}\\b`).test(serveRaw);
  const oldPort = mainPort !== undefined && mainPort !== port && lands(mainPort);
  const serving = lands(port) || oldPort;
  if (!serving) return { installed: true, up, dns, serving: false, cliPath: bin };
  // Ask the address itself. A proxy with no certificate is configured and
  // useless, and saying "reachable at …" about it sends people to a browser
  // error (a Mac, 2026-09-21).
  const probe = await fetch(`https://${dns}/healthz`, { signal: AbortSignal.timeout(6000) })
    .then((r) => ({ ok: r.ok, why: r.ok ? undefined : `answered ${r.status}` }))
    .catch((err: unknown) => ({ ok: false, why: String((err as Error)?.message ?? err).slice(0, 160) }));
  return {
    installed: true, up, dns, serving, cliPath: bin,
    ...(oldPort ? { oldPort: true } : {}),
    ...(userspace ? { userspace: true as const } : {}),
    reachable: probe.ok,
    unreachableWhy: probe.ok ? undefined : probe.why,
    url: probe.ok ? `https://${dns}` : undefined,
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
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(url)) return { ok: false, error: 'That does not look like an address to write.' };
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

/**
 * What Funnel needs before it can be turned on (Tailscale's own list:
 * v1.38.3+, MagicDNS, HTTPS certificates, the `funnel` node attribute), read
 * from `tailscale status --json`. Each missing piece comes with where to fix
 * it. A field an older client does not report is not counted as missing: the
 * `funnel` command itself then says what is wrong, with its own link.
 */
export async function funnelPreflight(): Promise<FunnelPreflight> {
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
    missing.push({ what: 'This machine is not allowed to use Funnel yet.', fix: 'Add the `funnel` node attribute for it in your tailnet policy (Access controls → nodeAttrs), or run `tailscale funnel` once and follow its link.', link: 'https://login.tailscale.com/admin/acls/file' });
  }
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

/** Does a Funnel target land on this local port? */
function targetMatchesPort(target: string, localPort: number): boolean {
  // Whatever name this machine is called by (loopback, a LAN or tailnet address, its hostname): the port is what matters.
  if (/^\d+$/.test(target)) return Number(target) === localPort;
  try {
    const url = new URL(target.includes('://') ? target : 'tcp://' + target);
    const port = url.port || (['https:', 'https+insecure:'].includes(url.protocol) ? '443' : url.protocol === 'http:' ? '80' : undefined);
    return Number(port) === localPort;
  } catch { return false; }
}

export function targetsPort(entry: FunnelEntry, localPort: number): boolean {
  return entry.targets.some(target => targetMatchesPort(target, localPort));
}

export async function funnelStatus(privateBindings?: ListenerBinding[]): Promise<FunnelStatus> {
  const bin = await firstBin();
  if (!bin) return { readable: false, entries: [] };
  const status = parseFunnelStatus(await run(bin, ['funnel', 'status', '--json']));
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

export interface FunnelResult { ok: boolean; error?: string; link?: string; url?: string; command?: string; mountLeft?: true; siblingLost?: true; privateLeft?: boolean }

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
 */
export async function funnelOn(localPort: number, funnelPort: number, privatePort: number, proxyPort?: number, beforeChange?: () => void): Promise<FunnelResult> {
  if (!FUNNEL_PORTS.includes(funnelPort)) return { ok: false, error: `Funnel listens on ${FUNNEL_PORTS.join(', ')} only.` };
  const command = `tailscale funnel --bg --https=${funnelPort} http://127.0.0.1:${localPort}`;
  if (changesRefusedInTests()) return { ok: false, error: 'Tests never change this machine\'s Tailscale (set HATCHABOT_TAILSCALE_BIN to a shim).', command };
  const bin = await firstBin();
  if (!bin) return { ok: false, error: 'The tailscale command is not on this machine.', command };
  const before = parseFunnelStatus(await run(bin, ['funnel', 'status', '--json']));
  // The proxy's listener is private too (src/api/proxyListener.ts): internet traffic there would be a tailnet device's.
  const onPrivate = (e: FunnelEntry) => targetsPort(e, privatePort) || (proxyPort !== undefined && targetsPort(e, proxyPort));
  const stray = before.entries.find(onPrivate);
  if (stray) {
    const to = targetsPort(stray, privatePort) ? privatePort : proxyPort;
    return { ok: false, command, error: `Funnel already publishes ${stray.hostPort} to the private port ${to}. Remove the forward to that private port before turning on public access.` };
  }
  beforeChange?.();
  const run1 = await runFull(bin, ['funnel', '--bg', `--https=${funnelPort}`, `http://127.0.0.1:${localPort}`]);
  if (!run1.ok) {
    return { ok: false, command, error: run1.out.split('\n').slice(0, 6).join(' ').slice(0, 500) || 'tailscale funnel failed.', link: /https:\/\/\S+/.exec(run1.out)?.[0] };
  }
  const after = parseFunnelStatus(await run(bin, ['funnel', 'status', '--json']));
  const mine = after.entries.find((e) => e.port === funnelPort);
  const wrong = after.entries.find(onPrivate);
  if (!after.readable || !mine || !targetsPort(mine, localPort) || wrong) {
    // The caller first stops admission, then uses funnelOff to take the switch back.
    return { ok: false, command, error: 'Verify Funnel (EIO)' };
  }
  const host = mine.hostPort.replace(/:\d+$/, '');
  return { ok: true, command, url: `https://${host}${funnelPort === 443 ? '' : `:${funnelPort}`}` };
}

/** An unconfirmed bind (for example an automatically chosen bridge) is never grounds for removal. */
export interface ListenerBinding { port: number; address?: string; unconfirmed?: boolean }
export interface FunnelOffOptions { onlyTargeting?: boolean; privatePorts?: number[]; bindings?: ListenerBinding[] }

function upstreamHost(target: string): string | undefined {
  if (/^\d+$/.test(target)) return '127.0.0.1';
  try {
    const url = new URL(target.includes('://') ? target : 'tcp://' + target);
    if (!['http:', 'https:', 'https+insecure:', 'tcp:'].includes(url.protocol)) return;
    return url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch { return; }
}

function listenerOwns(target: string, bindings: ListenerBinding[]): boolean {
  const host = upstreamHost(target);
  if (!host) return false;
  return bindings.some(({ port, address: bind, unconfirmed }) => {
    if (unconfirmed || !bind || !targetMatchesPort(target, port)) return false;
    if (isIP(host) && host === bind) return true;
    if (bind !== '0.0.0.0' && bind !== '::') return false;
    if (isIP(host) !== (bind === '0.0.0.0' ? 4 : 6)) return false;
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
 */
export async function funnelOff(localPort: number, funnelPort: number, { onlyTargeting = false, privatePorts = [], bindings }: FunnelOffOptions = {}): Promise<FunnelResult> {
  const retry = 'hatchabot reach off';
  const command = `tailscale funnel --https=${funnelPort} --set-path=/ off`;
  if (changesRefusedInTests()) return { ok: false, error: 'Tests never change this machine\'s Tailscale (set HATCHABOT_TAILSCALE_BIN to a shim).', command: retry };
  const bin = await firstBin();
  if (!bin) return { ok: false, error: 'The tailscale command is not on this machine.', command: retry };
  const readStatus = async () => parseFunnelStatus(await run(bin, ['funnel', 'status', '--json']));
  const before = await readStatus();
  if (!before.readable) return { ok: false, command: retry, error: 'Cannot read Funnel configuration.' };
  const matches = (e: FunnelEntry, target: string) => targetMatchesPort(target, localPort)
    || (!onlyTargeting && e.port === funnelPort && privatePorts.some(p => p > 0 && targetMatchesPort(target, p)));
  const publicListener = { port: localPort, address: '127.0.0.1' };
  const listeners = bindings ?? [publicListener, ...privatePorts.map(port => ({ port }))];
  const privateListeners = listeners.filter(b => privatePorts.includes(b.port));
  const local = (target: string) => listenerOwns(target, listeners);
  const forwardsHere = (e: FunnelEntry) => e.targets.some(target =>
    matches(e, target) && listeners.some(b => mayReachBinding(target, b)));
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
  const owned = (e: FunnelEntry, target: string) => matches(e, target) && node?.local(target);
  const attempts: Array<{ hostPort: string; mount?: string; target: string; detail: string }> = [];
  let current = before;
  for (const original of matching) {
    const mounts = original.tcpForward ? [undefined] : Object.keys(original.handlers);
    for (const mount of mounts) {
      // A previous removal may have waited on the daemon. Select the next mount from its readback.
      const e = current.entries.find(entry => entry.hostPort === original.hostPort && entry.foreground === original.foreground);
      if (!e) continue;
      node = await identity();
      if (!addressable(e, node) || e.lastOnSharedListener) continue;
      let args: string[], target: string;
      if (mount === undefined) {
        if (!e.tcpForward || Object.keys(e.handlers).length || !owned(e, `tcp://${e.tcpForward}`)) continue;
        args = ['funnel', `--tcp=${e.port}`, 'off'];
        target = e.tcpForward;
      } else {
        const handler = e.handlers[mount];
        if (e.tcpForward || !mount.startsWith('/') || !handler?.Proxy || !owned(e, handler.Proxy)) continue;
        if (e.webMode !== 'https' || (!mountScoped && Object.keys(e.handlers).length > 1)) continue;
        args = ['funnel', `--https=${e.port}`, `--set-path=${mount}`, 'off'];
        target = handler.Proxy;
      }
      const result = await runFull(bin, args);
      attempts.push({ hostPort: e.hostPort, mount, target,
        detail: result.ok ? 'is still published after removal' : 'was refused: ' + (result.out.slice(0, 500) || 'no CLI output') });
      current = await readStatus();
      if (!current.readable) break;
      const remaining = current.entries.find(next => next.hostPort === e.hostPort && !next.foreground);
      const missing = Object.keys(e.handlers).find(path => {
        if (path === mount) return false;
        if (!remaining?.handlers[path] || remaining.webMode !== e.webMode || (e.hasTcpListener && !remaining.hasTcpListener)) return true;
        // Another intended removal may have been repointed in the meantime. Judge it on its next turn.
        const previous = e.handlers[path]!;
        return !(previous.Proxy && owned(e, previous.Proxy)) && !isDeepStrictEqual(previous, remaining.handlers[path]);
      });
      if (missing !== undefined) return {
        ok: false, command: retry, siblingLost: true, privateLeft: current.entries.some(next => mayReachPrivateListener(next, privateListeners)),
        error: `Mount ${missing} on ${e.hostPort} is no longer published after removing ${mount}.`,
      };
    }
  }
  const after = current === before ? await readStatus() : current;
  if (!after.readable) return { ok: false, command: retry, error: 'Funnel\'s configuration could not be read back.' };
  const left = after.entries.filter(e => forwardsHere(e) || (!onlyTargeting && e.port === funnelPort && !e.targets.length)
    || (!onlyTargeting && e.port === funnelPort && e.targets.includes('unknown')));
  if (left.length) {
    const privateLeft = left.some(e => mayReachPrivateListener(e, privateListeners));
    node = await identity();
    const known = left.every(e => e.port === funnelPort);
    const entry = left[0]!;
    const proxy = entry.handlers['/']?.Proxy;
    const root = left.length === 1 && addressable(entry, node) && !entry.lastOnSharedListener && entry.targets.length === 1 && entry.webMode === 'https' && proxy && owned(entry, proxy);
    const [mount, handler] = Object.entries(entry.handlers).find(([, h]) => h.Proxy && matches(entry, h.Proxy))
      ?? Object.entries(entry.handlers).find(([, h]) => !h.Proxy && !h.Path && h.Text === undefined) ?? [];
    const attempted = attempts.find(a => left.some(e => e.hostPort === a.hostPort && !e.foreground
      && (a.mount === undefined ? e.tcpForward : e.handlers[a.mount]?.Proxy) === a.target));
    const reason = entry.foreground ? 'belongs to a foreground session'
      : !addressable(entry, node) ? 'cannot be addressed under the current node name'
      : entry.lastOnSharedListener ? 'shares its TCP listener with another node name'
      : (!handler?.Proxy && !entry.tcpForward) ? 'has an unidentified destination'
      : handler?.Proxy && !owned(entry, handler.Proxy) ? 'has an unconfirmed listener address'
      : !entry.tcpForward && entry.webMode !== 'https' ? 'uses a web mode the Funnel CLI cannot remove separately'
      : !mountScoped && Object.keys(entry.handlers).length > 1 ? 'needs a CLI with mount-scoped removal'
      : 'was refused or is still published after removal';
    return { ok: false, command: known && root ? command : retry, mountLeft: true, privateLeft,
      error: attempted ? `Funnel forward ${attempted.hostPort}${attempted.mount ?? ''} ${attempted.detail}.`
        : `Funnel forward ${entry.hostPort}${mount ?? ''} ${reason}.` };
  }
  return { ok: true };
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
export function listenerDownWords(handlers: ServeHandler[], mainPort: number, port: number, why?: string): string {
  const to = (p: number) => handlers.some((h) => !h.funnel && loopbackTarget(h.proxy, p));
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
    Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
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
        handlers.push({ hostPort, port, mount, proxy: typeof h?.Proxy === 'string' ? h.Proxy : undefined, https, funnel: c.AllowFunnel?.[hostPort] === true, foreground });
      }
    }
  };
  read(cfg, false);
  for (const fg of Object.values(cfg.Foreground ?? {})) if (fg && typeof fg === 'object') read(fg, true);
  return { readable: true, handlers };
}

/** A target on this machine's loopback, at this port: what Hatchabot and its guide have ever pointed serve at. */
const loopbackTarget = (proxy: string | undefined, port: number): boolean =>
  !!proxy && new RegExp(`^(?:https?|https\\+insecure)://(?:127\\.\\d+\\.\\d+\\.\\d+|localhost|\\[::1\\]):${port}(?:/|$)`, 'i').test(proxy);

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
}

/** What still lands on the app's own port, and the command for each (read only: hatchabot doctor). */
export function serveLeftOnMainPort(handlers: ServeHandler[], mainPort: number, proxyPort: number): ServeLeft[] {
  return handlers.filter((h) => !h.funnel && loopbackTarget(h.proxy, mainPort)).map((h) => ({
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
 * changed, and the answer says why.
 */
export async function repointServe(mainPort: number, listener: ProxyListenerState): Promise<RepointResult> {
  const proxyPort = listener.port;
  if (mainPort === proxyPort) return { moved: [], left: [] };
  const bin = await firstBin();
  if (!bin) return { moved: [], left: [] };
  const before = parseServeStatus(await run(bin, ['serve', 'status', '--json']));
  if (!before.readable) return { moved: [], left: [], error: 'Tailscale\'s serve configuration could not be read.' };
  const stale = before.handlers.filter((h) => !h.funnel && !h.foreground && loopbackTarget(h.proxy, mainPort));
  if (!stale.length) return { moved: [], left: serveLeftOnMainPort(before.handlers, mainPort, proxyPort) };
  if (!listener.listening) return { moved: [], left: serveLeftOnMainPort(before.handlers, mainPort, proxyPort), error: listenerNotOpen(proxyPort, listener.error), noListener: true };
  if (changesRefusedInTests()) return { moved: [], left: serveLeftOnMainPort(before.handlers, mainPort, proxyPort), error: 'Tests never change this machine\'s Tailscale (set HATCHABOT_TAILSCALE_BIN to a shim).' };
  let error: string | undefined;
  for (const h of stale) {
    const r = await runFull(bin, repointArgs(h, proxyPort));
    if (!r.ok) error = r.out.split('\n').slice(0, 4).join(' ').slice(0, 400) || 'tailscale serve failed.';
  }
  const after = parseServeStatus(await run(bin, ['serve', 'status', '--json']));
  if (!after.readable) return { moved: [], left: stale.map((h) => ({ where: `${h.hostPort}${h.mount === '/' ? '' : h.mount}`, command: `tailscale ${repointArgs(h, proxyPort).join(' ')}` })), error: error ?? 'Tailscale\'s serve configuration could not be read back.' };
  const moved = stale.filter((h) => after.handlers.some((a) => a.hostPort === h.hostPort && a.mount === h.mount && loopbackTarget(a.proxy, proxyPort)))
    .map((h) => `${h.hostPort}${h.mount === '/' ? '' : h.mount}`);
  return { moved, left: serveLeftOnMainPort(after.handlers, mainPort, proxyPort), ...(error ? { error } : {}) };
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
