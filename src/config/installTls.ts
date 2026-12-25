/**
 * The CLI's requests to this install's own listener when Hatchabot serves
 * TLS itself (HB-1375). setup-host.sh saves https://<bind or localhost>:<port>
 * for it, but a plain fetch trusts only Node's bundled authorities and checks
 * the name: a self-signed or mkcert certificate, or one naming the machine's
 * real name while the address says localhost, failed every command.
 *
 * So, at this install's own address only (installAddress: loopback, or its
 * HATCHABOT_BIND, in any spelling, and its PORT), the certificate the
 * server serves (the first in HATCHABOT_TLS_CERT, from the install's .env)
 * is pinned: the listener's certificate passes only when it is that very
 * certificate (its fingerprint), whatever authority signed another, and
 * its name is not checked. Any other address is a plain fetch. Certificate checks are never
 * turned off (HB-1974):
 *  - a pinned request requires the check whatever NODE_TLS_REJECT_UNAUTHORIZED
 *    says, which Node otherwise takes for every connection of the process;
 *  - a certificate set for the install that cannot be read, or settings that
 *    cannot be read at a loopback https address, refuse the request, naming
 *    the file (UnusablePinError, installCertificate, which doctor reads it
 *    by too), never taken for no pin and the request sent as a plain fetch;
 *  - the settings are read by the rules of the service manager that gives
 *    them to the service (systemd's on Linux, the shell's on a Mac), and a
 *    relative HATCHABOT_TLS_CERT is the install folder's, where the service
 *    runs, its path as written;
 *  - the address is read once, as fetch reads it (spaces around it, an
 *    address in any spelling), and its host and port compared in their
 *    canonical form, the bind's too (ownSpelling: localhost. and names
 *    under localhost, a final dot, an IPv4-mapped address, HB-1992), by
 *    the text alone, with no lookup; and a redirect is followed by hand,
 *    each place it points read again, so none reaches the install's own
 *    https address without the pin.
 *
 * And an address with a zone (a link-local fe80::1%eth0, HB-1539), which no
 * fetch can take: it is asked by host and port, as doctor asks it
 * (zonedTarget, the one helper both use).
 */
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, sep } from 'node:path';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline, Readable } from 'node:stream';
import { rootCertificates, type DetailedPeerCertificate, type PeerCertificate } from 'node:tls';
import { serviceManagerValues } from './envFile.js';
import { serviceEnvNamed } from './serviceEnvNamed.js';
import { envSettings } from './envCatalog.js';

export interface OwnTls {
  /** The bundled authorities and the install's own certificate (the file's first, alone). */
  ca: string[];
  /** The install's own certificate (the file's first), as a peer certificate gives it: the only one that passes. */
  fingerprint256: string;
}

/** What the CLI reads of its install's settings: its certificate, bind address and port; `unreadable` when the file is there but cannot be read. */
export interface InstallTlsSettings {
  cert?: string;
  bind?: string;
  /** The port the service listens on (PORT, its default when unset). */
  port?: number;
  unreadable?: { file: string; cause: unknown };
}

/** The settings the pin reads (installTlsSettings), the old spelling of each with it. */
const PIN_SETTINGS = ['HATCHABOT_TLS_CERT', 'AGENTCLAW_TLS_CERT', 'HATCHABOT_BIND', 'AGENTCLAW_BIND', 'PORT'] as const;

/** How the CLI reads a file: the settings, the certificate (tests give a refusal of their own). */
export type ReadText = (file: string) => string;
const readText: ReadText = (file) => readFileSync(file, 'utf8');

/**
 * HATCHABOT_TLS_CERT, HATCHABOT_BIND and PORT from the install's .env, as
 * the service is given them (AGENTCLAW_* for an unset one): by the rules of
 * its service manager (serviceManagerValues: systemd's EnvironmentFile on
 * Linux; on a Mac the shell the launchd job sources it with, where `export
 * NAME=` sets it and a ` # note` after the value is no part of it). A
 * relative certificate path is the install folder's, where the service
 * runs (its unit's WorkingDirectory, the launchd job's cd), joined as
 * written: resolved, a `link/../cert.pem` lost its `..` before the folder
 * the link names was reached, and the CLI read another file than the
 * service (installCertPath, which doctor's probe reads it by too). A
 * settings file that is not there names nothing; one that is there and
 * cannot be read (another user's, mode 0600) is said (`unreadable`), never
 * taken for none (HB-1974).
 *
 * On a Mac a line only a shell can read (`~/certs`, `$HOME/…`, a CRLF
 * ending), which the launchd job's bash reads and the literal reader
 * cannot, is read as that job reads it, by the scripts' own reader
 * (`viaShell`: serviceEnvNamed, env_named), for the names the pin needs;
 * only when that fails too is the file `unreadable`. Refused outright, a
 * Mac install with its own TLS that works stopped every CLI command at its
 * loopback address (release review of HB-1974).
 */
export function installTlsSettings(envFile: string, read: ReadText = readText, platform: NodeJS.Platform = process.platform,
  viaShell: (dir: string, names: readonly string[]) => Map<string, string> | undefined = serviceEnvNamed): InstallTlsSettings {
  let text: string;
  try {
    text = read(envFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return {};
    return { unreadable: { file: envFile, cause: err } };
  }
  let values: Map<string, string>;
  try {
    values = serviceManagerValues(text, platform);
  } catch (err) {
    // The install's own .env only: the scripts' reader reads the .env of the folder it is given.
    const shell = platform === 'darwin' && basename(envFile) === '.env' ? viaShell(dirname(envFile), PIN_SETTINGS) : undefined;
    if (!shell) return { unreadable: { file: envFile, cause: err } };
    values = shell;
  }
  const get = (name: string) => (values.get(`HATCHABOT_${name}`) ?? values.get(`AGENTCLAW_${name}`)) || undefined;
  const cert = get('TLS_CERT');
  return {
    cert: cert && installCertPath(envFile, cert),
    bind: get('BIND'),
    port: envSettings.appPort.parse(values.get('PORT')),
  };
}

/**
 * HATCHABOT_TLS_CERT as the service opens it: a relative path from the
 * install folder (the folder of `envFile`, its .env), where the service
 * runs, joined as written (a `link/../cert.pem` keeps its `..` for the
 * system to take after the link, as the service's open does).
 */
export function installCertPath(envFile: string, cert: string): string {
  return isAbsolute(cert) ? cert : `${dirname(envFile)}${sep}${cert}`;
}

/**
 * The install's certificate file: its text, and its first certificate,
 * the one the service serves. A file that cannot be read, or holds no PEM
 * certificate, is UnusablePinError, naming the file and why: the CLI's pin
 * and doctor's probe read it so (HB-1982).
 */
export function installCertificate(file: string, read: ReadText = readText): { text: string; leaf: X509Certificate } {
  try {
    const text = read(file);
    return { text, leaf: new X509Certificate(text) };
  } catch (err) {
    throw new UnusablePinError(file, err);
  }
}

/**
 * A URL whose host is an IPv6 address with a zone (http://[fe80::1%25eth0]:8080/, its % as
 * RFC 6874 writes it, or bare), in the parts a request by host and port takes. Node's URL
 * parser takes a zone in neither form, so fetch() and a request by URL refuse the address,
 * while a connection to it by host and port works (HB-1378). Undefined for any other URL.
 * Doctor's probe (src/doctor.ts gives it from there too) and the CLI's requests
 * (installFetch, HB-1539) ask such an address by these parts.
 */
export function zonedTarget(url: string): { protocol: 'http:' | 'https:'; host: string; port: number; path: string } | undefined {
  const m = /^(https?):\/\/\[([0-9a-f:.]+)%(?:25)?([\w.~-]+)\](?::(\d+))?(\/.*)?$/i.exec(url);
  if (!m) return undefined;
  const protocol = m[1]!.toLowerCase() === 'https' ? 'https:' : 'http:';
  return { protocol, host: `${m[2]}%${m[3]}`, port: Number(m[4] ?? (protocol === 'https:' ? 443 : 80)), path: m[5] || '/' };
}

/** Where a request goes, read once: what the transport is given and what ownership compares. */
interface Target {
  /** As the transport takes it: the URL's own spelling (URL.href), or a zoned one as written. */
  href: string;
  protocol: string;
  /** The host in its canonical form (canonicalHost), a zone kept as written. */
  host: string;
  port: number;
  zoned?: { host: string; port: number; path: string };
}

/**
 * `url` as fetch reads it: the spaces and control characters around it, and
 * tabs and line breaks in it, dropped (a HATCHABOT_URL saved with a space
 * before it was no https address to the old test, and went out as a plain
 * fetch, which took it); undefined when it is no URL.
 */
function targetOf(url: string): Target | undefined {
  const cleaned = url.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
  const zoned = zonedTarget(cleaned);
  if (zoned) {
    const at = zoned.host.indexOf('%');
    return { href: cleaned, protocol: zoned.protocol, host: `${canonicalHost(zoned.host.slice(0, at))}${zoned.host.slice(at)}`, port: zoned.port, zoned };
  }
  let u: URL;
  try { u = new URL(cleaned); } catch { return undefined; }
  return { href: u.href, protocol: u.protocol, host: canonicalHost(u.hostname), port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) };
}

/**
 * A host as the URL parser writes one: an IPv6 address compressed and in
 * lower case (fd00:0:0:0:0:0:0:7 is fd00::7), an IPv4 address in four
 * decimal parts (127.1 is 127.0.0.1), a name in lower case. A zone, after
 * `%`, is kept as written: an interface's name is case-sensitive.
 */
function canonicalHost(host: string): string {
  let h = host.trim().replace(/^\[|\]$/g, '');
  let zone = '';
  const at = h.indexOf('%');
  if (at >= 0 && h.includes(':')) { zone = h.slice(at); h = h.slice(0, at); }
  try {
    const parsed = new URL(h.includes(':') ? `http://[${h}]/` : `http://${h}/`).hostname;
    return parsed.replace(/^\[|\]$/g, '') + zone;
  } catch { return h.toLowerCase() + zone; }
}

/**
 * This machine, in any address a URL gives it (in ownSpelling's form):
 * localhost and any name under it (RFC 6761: never another machine), 127/8
 * (Debian's 127.0.1.1 for the host name too), ::1 (an IPv4-mapped one too,
 * or with a zone), and the unspecified addresses, which connect here.
 */
function loopback(host: string): boolean {
  const h = host.replace(/%.*$/, '');
  return /^(?:[^.]+\.)*localhost$/.test(h) || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h) || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(h)
    || h === '0.0.0.0' || h === '::';
}

/**
 * A host as ownership compares it, the bind's as the URL's (HB-1992): in
 * its canonical form (canonicalHost), an IPv4-mapped address as that IPv4
 * address (::ffff:c000:207 is 192.0.2.7), and a name without its final dot
 * (localhost. is localhost: the same name, fully qualified). By its text
 * alone: a name is never looked up, so one that resolves to the bind
 * address is not it.
 */
function ownSpelling(host: string): string {
  const h = canonicalHost(host);
  const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (m) {
    const a = parseInt(m[1]!, 16), b = parseInt(m[2]!, 16);
    return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
  }
  return h.includes(':') ? h : h.replace(/\.$/, '');
}

/**
 * Whether `target` is this install's own https address: loopback, or its
 * HATCHABOT_BIND, each in any spelling (ownSpelling), at its PORT (8080
 * when unset). The CLI pins its certificate there (ownTls), and doctor says
 * one it cannot use there instead of asking (installAddress, HB-1982).
 */
function ownAddress(target: Target, settings: Pick<InstallTlsSettings, 'bind' | 'port'>): boolean {
  if (target.protocol !== 'https:') return false;
  const host = ownSpelling(target.host);
  const bind = settings.bind?.trim() ? ownSpelling(settings.bind) : '';
  return (loopback(host) || (bind !== '' && host === bind)) && target.port === (settings.port ?? envSettings.appPort.parse(undefined));
}

/** ownAddress for a URL as fetch reads it (targetOf): doctor's probe asks the CLI's question by it (HB-1982). */
export function installAddress(url: string, settings: Pick<InstallTlsSettings, 'bind' | 'port'>): boolean {
  const target = targetOf(url);
  return !!target && ownAddress(target, settings);
}

/**
 * What a request to `url` trusts, when `url` is this install's own https
 * address (loopback or HATCHABOT_BIND, at its PORT) and a certificate is set
 * for it; undefined for anything else. Throws UnusablePinError, naming the
 * file, when that certificate cannot be read or is none, or the settings
 * could not be read and `url` is a loopback https address: a request there
 * goes out pinned or not at all (HB-1974).
 */
export function ownTls(url: string, settings: InstallTlsSettings, read: ReadText = readText): OwnTls | undefined {
  const target = targetOf(url);
  return target && ownTlsFor(target, settings, read);
}

function ownTlsFor(target: Target, settings: InstallTlsSettings, read: ReadText): OwnTls | undefined {
  if (target.protocol !== 'https:') return undefined;
  if (settings.unreadable) {
    // Which certificate, which bind address and which port, none is known: loopback is this machine's, whatever its port.
    if (loopback(ownSpelling(target.host))) throw new UnusablePinError(settings.unreadable.file, settings.unreadable.cause, 'settings');
    return undefined;
  }
  if (!settings.cert || !ownAddress(target, settings)) return undefined;
  // The first certificate alone: with every one in the file trusted, a
  // local authority beside the leaf signed for any server at the address
  // (review of HB-1375).
  const { leaf } = installCertificate(settings.cert, read);
  return { ca: [...rootCertificates, leaf.toString()], fingerprint256: leaf.fingerprint256 };
}

/**
 * The install's own https address, and the certificate set for it (or the
 * settings that would say which) cannot be read or hold none: nothing is
 * sent there. Not fetch's TypeError, so the CLI takes it for no "no answer"
 * (noAnswer) and sends nothing again; it says the file and what to do.
 */
export class UnusablePinError extends Error {
  readonly file: string;
  /** Why it cannot be used, in words ("there is no such file"): doctor says it so (HB-1982). */
  readonly why: string;
  constructor(file: string, cause: unknown, what: 'certificate' | 'settings' = 'certificate') {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    const why = code === 'ENOENT' ? 'there is no such file'
      : code === 'EACCES' || code === 'EPERM' ? 'this user may not read it'
        : code === 'EISDIR' ? 'it is a folder'
          : typeof code === 'string' && !code.startsWith('ERR_') ? `it cannot be read (${code})`
            : what === 'settings' ? `it holds what only a shell can read (${cause instanceof Error ? cause.message : String(cause)})`
              : 'there is no PEM certificate in it';
    super(what === 'settings'
      ? `the install's settings, ${file}, cannot be read: ${why}. They say which certificate the install serves at its own https address, `
        + 'and the CLI sends a request there only with that certificate pinned, so nothing was sent. Run the command as the install\'s user, or let this one read the file.'
      : `the install's certificate, HATCHABOT_TLS_CERT=${file}, cannot be used: ${why}. `
        + 'The CLI sends a request to its install\'s own https address only with that certificate pinned, so nothing was sent. '
        + 'Point HATCHABOT_TLS_CERT in the install\'s .env at the certificate the service serves, or fix the file.', { cause });
    this.name = 'UnusablePinError';
    this.file = file;
    this.why = why;
  }
}

/**
 * A fetch over node:https with `tls`, for the bodies the CLI sends (none, a
 * string, bytes or a stream), answered as a Response (status, headers, a streamed body).
 * Its own connection each time, as doctor's probe: a TLS session kept from a
 * pinned handshake is never reused elsewhere. It fails as fetch fails: a
 * TypeError "fetch failed" with the socket's error as its cause, or the
 * signal's reason (before the answer, or while its body streams), so the
 * CLI's retries read it as they read fetch's (noAnswer: a hand-over whose
 * connection dropped is sent again). It has fetch's own bounds (undici's):
 * a connection within 10 seconds, the answer's headers within 300, and its
 * body never 300 without a byte (review of HB-1375). It follows no
 * redirect: the install's own address has none to give, and one fails,
 * saying where it pointed.
 *
 * An address with a zone (zonedTarget) is asked by its host and port, over
 * node:http or node:https as it says, `tls` for https only, and with none a
 * request checked as fetch checks one (HB-1539): fetch, and a request by URL,
 * take no zone.
 */
export function pinnedFetch(url: string, init: RequestInit, tls: OwnTls | undefined, bounds: Partial<PinnedBounds> = {}): Promise<Response> {
  const target = targetOf(url);
  if (!target) return Promise.reject(new TypeError('fetch failed', { cause: new Error(`${url} is no URL`) }));
  return pinnedRequest(target, init, tls, bounds);
}

function pinnedRequest(target: Target, init: RequestInit, tls: OwnTls | undefined, bounds: Partial<PinnedBounds> = {}): Promise<Response> {
  const limit = { ...FETCH_BOUNDS, ...bounds };
  const { href: url, zoned } = target;
  const secure = target.protocol === 'https:';
  const where = secure ? 'the install\'s own https address' : 'the install\'s own address';
  return new Promise((resolve, reject) => {
    const body = init.body;
    if (body != null && typeof body !== 'string' && !(body instanceof Uint8Array) && !(body instanceof Readable)) {
      reject(new TypeError(`this request body cannot be sent to ${where}`));
      return;
    }
    const signal = init.signal ?? undefined;
    if (signal?.aborted) { reject(signal.reason); return; }
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    const method = (init.method ?? 'GET').toUpperCase();
    const late = (what: string, ms: number, code: string) => Object.assign(new Error(`${what} within ${ms / 1000} seconds`), { code });
    let answer: IncomingMessage | undefined;
    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => { if (answer) answer.destroy(signal!.reason); else req.destroy(signal!.reason); };
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    const asked = {
      method, headers, agent: false as const,
      ...(secure && tls ? {
        ca: tls.ca,
        // A certificate a local authority signed (mkcert's), whose authority is
        // not in the file, is trusted as the file names it.
        allowPartialTrustChain: true,
        checkServerIdentity: (host: string, cert: PeerCertificate) => pinnedIdentity(host, cert, tls),
        // Said here: left out, Node takes NODE_TLS_REJECT_UNAUTHORIZED, and
        // with it 0 a certificate the pin refused still got the request (HB-1974).
        rejectUnauthorized: true,
      } : {}),
      // By host and port: the only way a zoned address is taken.
      ...(zoned ? { host: zoned.host, port: zoned.port, path: zoned.path } : {}),
    };
    const onAnswer = (res: IncomingMessage) => {
      answer = res;
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      if (REDIRECTS.has(status)) {
        res.resume();
        done();
        reject(new Error(`${url} answered ${status}, a redirect to ${res.headers.location ?? 'nowhere'}: a request to ${where} follows none`));
        return;
      }
      // Never that long without a byte of the body, as fetch's bodyTimeout.
      res.socket.setTimeout(limit.body, () => res.destroy(new TypeError('terminated', { cause: late('the rest of the answer did not come', limit.body, 'UND_ERR_BODY_TIMEOUT') })));
      res.on('close', done);
      const h = new Headers();
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) h.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
      const empty = method === 'HEAD' || [101, 204, 205, 304].includes(status);
      if (empty) res.resume();
      try {
        resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, statusText: res.statusMessage ?? '', headers: h }));
      } catch (err) { res.destroy(); reject(err); }
    };
    let req: ClientRequest;
    try {
      req = zoned ? (secure ? httpsRequest(asked, onAnswer) : httpRequest(asked, onAnswer))
        : secure ? httpsRequest(url, asked, onAnswer) : httpRequest(url, asked, onAnswer);
    } catch (err) {
      // Options it refuses, before there was a request: no timer yet.
      reject(new TypeError('fetch failed', { cause: err }));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    // Connected (TLS and all) within its bound; then the answer's headers within theirs.
    timer = setTimeout(() => req.destroy(late('no connection was made', limit.connect, 'UND_ERR_CONNECT_TIMEOUT')), limit.connect);
    req.on('socket', (socket) => socket.once(secure ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer);
      if (!answer) timer = setTimeout(() => req.destroy(late('no answer came', limit.headers, 'UND_ERR_HEADERS_TIMEOUT')), limit.headers);
    }));
    req.on('error', (err) => { done(); reject(signal?.aborted ? signal.reason : new TypeError('fetch failed', { cause: err })); });
    if (body instanceof Readable) pipeline(body, req, err => { if (err) { done(); reject(new TypeError('fetch failed', { cause: err })); } });
    else req.end(body ?? undefined);
  });
}

/** How long a pinned request waits, as undici's fetch does by default: its connection, its answer's headers, the time between bytes of its body. */
export interface PinnedBounds { connect: number; headers: number; body: number }
const FETCH_BOUNDS: PinnedBounds = { connect: 10_000, headers: 300_000, body: 300_000 };
/** What fetch follows by default. */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** How many redirects fetch follows before it fails. */
const MAX_REDIRECTS = 20;
/** The headers fetch drops when a redirect turns the request into a GET with no body. */
const BODY_HEADERS = ['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length'];
/** The headers fetch drops on a redirect to another origin. */
const ORIGIN_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'host'];

/**
 * The pinned certificate passes as itself, and no other: not one a bundled
 * authority signed for the address, nor one the pinned certificate signed
 * (openssl req -x509 makes an authority, which would vouch for any
 * certificate its key signed). Its name is not checked.
 */
function pinnedIdentity(host: string, cert: PeerCertificate, tls: OwnTls): Error | undefined {
  if (cert.fingerprint256 === tls.fingerprint256) return undefined;
  // The handshake gives the whole chain (getPeerCertificate(true)); a self-signed one points at itself.
  for (let c = (cert as Partial<DetailedPeerCertificate>).issuerCertificate, n = 0; c && n < 16; c = c.issuerCertificate === c ? undefined : c.issuerCertificate, n++) {
    if (c.fingerprint256 === tls.fingerprint256) {
      return new Error(`the certificate at ${host} is not the install's own (HATCHABOT_TLS_CERT), and is signed by it: that one is trusted as itself only`);
    }
  }
  return new Error(`the certificate at ${host} is not the install's own (HATCHABOT_TLS_CERT), whoever signed it: only that one is taken there`);
}

/** How installFetch reads the install's files (tests): `read` for the settings and the certificate, `platform` for the service manager's rules, `viaShell` for a Mac file only a shell can read (installTlsSettings). */
export interface InstallFetchOptions { read?: ReadText; platform?: NodeJS.Platform; viaShell?: (dir: string, names: readonly string[]) => Map<string, string> | undefined }

/**
 * A request from the CLI to the install it belongs to: pinned for its own
 * https address, refused (UnusablePinError) when the certificate set for it,
 * or the settings, cannot be used (HB-1974); an address with a zone by its
 * host and port (HB-1539); a plain fetch otherwise, whose redirects are
 * followed by hand, as fetch follows them, each place one points read as a
 * request of its own: one to the install's own https address takes the pin
 * there, or nothing is sent (HB-1974).
 */
export function installFetch(url: string, init: RequestInit, envFile: string, options: InstallFetchOptions = {}): Promise<Response> {
  return requestTo(url, init, envFile, options, 0);
}

async function requestTo(url: string, init: RequestInit, envFile: string, options: InstallFetchOptions, hops: number): Promise<Response> {
  const target = targetOf(url);
  // No URL: fetch's own refusal, as before.
  if (!target) return fetch(url, init);
  const read = options.read ?? readText;
  const tls = target.protocol === 'https:' ? ownTlsFor(target, installTlsSettings(envFile, read, options.platform, options.viaShell), read) : undefined;
  if (tls || target.zoned) return pinnedRequest(target, init, tls);
  const res = await fetch(target.href, { ...init, redirect: 'manual' });
  const location = res.headers.get('location');
  if (!REDIRECTS.has(res.status) || location === null || init.redirect === 'manual') return res;
  await res.body?.cancel().catch(() => {});
  const failed = (why: string) => new TypeError('fetch failed', { cause: new Error(why) });
  if (init.redirect === 'error') throw failed(`${target.href} answered ${res.status}, a redirect, and this request follows none`);
  if (hops >= MAX_REDIRECTS) throw failed('redirect count exceeded');
  let next: URL;
  try { next = new URL(location, target.href); } catch { throw failed(`${target.href} answered ${res.status}, a redirect to ${location}, which is no URL`); }
  if (next.protocol !== 'http:' && next.protocol !== 'https:') throw failed('URL scheme must be a HTTP(S) scheme');
  // fetch's rules for the request that follows (the Fetch standard's HTTP-redirect fetch).
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  let body = init.body;
  let nextMethod = init.method;
  if (((res.status === 301 || res.status === 302) && method === 'POST') || (res.status === 303 && method !== 'GET' && method !== 'HEAD')) {
    nextMethod = 'GET';
    body = undefined;
    for (const name of BODY_HEADERS) headers.delete(name);
  } else if (body instanceof Readable || body instanceof ReadableStream) {
    throw failed('a redirect cannot be followed with a streamed body');
  }
  if (next.origin !== new URL(target.href).origin) for (const name of ORIGIN_HEADERS) headers.delete(name);
  return requestTo(next.href, { ...init, method: nextMethod, headers, body }, envFile, options, hops + 1);
}
