import { identityInUrl, redactConsoleIdentities, redactConsoleJsonText } from '../../domain/consoleIdentityShape.js';
import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { brotliDecompress, gunzip, inflate } from 'node:zlib';
import { MIMEType, promisify } from 'node:util';
import { ConsoleTextBlocks, identityInConsoleBytes, identityInConsoleMarkup, isConsoleBinary } from './consoleResponseBytes.js';
import { consoleImageFile } from './controlUiDocument.js';
import { consoleBootstrapConfig, guestHttpPath } from './consoleProxy.js';
import type { FastifyReply } from 'fastify';

// MIMEType accepts trailing junk in parameters. Require one complete media
// type so a joined duplicate header cannot masquerade as a binary range.
// The space after a `;` is read with the parameter it leads to, else before
// the next `;`: one way only, as an agent's gateway writes this header (HB-2090).
const mediaTypeSyntax = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+(?:\s*;(?:\s*[\w!#$%&'*+.^`|~-]+\s*=\s*(?:[\w!#$%&'*+.^`|~-]+|"(?:[^"\\\r\n]|\\[^\r\n])*"))?)*$/;

function parseType(header: string | readonly string[] | undefined): MIMEType | undefined {
  const value = (typeof header === 'string' ? header : header?.length === 1 ? header[0] : undefined)?.trim();
  if (!value || !mediaTypeSyntax.test(value)) return undefined;
  return new MIMEType(value);
}

export function consoleRelayType(header: string | readonly string[] | undefined): string {
  const mime = parseType(header)?.essence ?? '';
  return /^(?:image|audio|video)\/[a-z0-9.+-]+$/.test(mime) ||
    ['text/html', 'text/plain', 'application/json', 'application/sdp', 'application/pdf'].includes(mime)
    ? mime : 'application/octet-stream';
}

/** Only representation metadata belongs to the gateway. Browser policy, cache
 * state, cookies, redirects and resource hints belong to the serving origin. */
export function setConsoleRelayHeaders(reply: FastifyReply, headers: IncomingHttpHeaders): void {
  for (const key of ['content-encoding', 'content-language', 'accept-ranges', 'content-range']) {
    const value = headers[key];
    if (value !== undefined && redactConsoleIdentities(String(value)) === String(value)) reply.header(key, value);
  }
  // Keep ordinary download names. Extended and quoted encodings can carry
  // an identity even when the literal header has no recognizable address.
  const disposition = headers['content-disposition'];
  if (disposition) {
    const kind = disposition.split(';', 1)[0]!.trim().toLowerCase();
    if (kind === 'inline' || kind === 'attachment') {
      const simple = /^(?:inline|attachment);\s*filename=(?:"[\w .()-]+"|[\w.-]+)$/i.test(disposition);
      const localPart = /(?:owner|guest)-[0-9a-f]{24}/i.test(disposition);
      reply.header('content-disposition', simple && !localPart ? disposition : kind);
    }
  }
  // A script loaded as a subresource runs under its embedding document's
  // policy. Sandbox protects navigation; an inert MIME and nosniff also
  // prevent gateway bytes from being used as same-origin scripts or styles.
  const mime = consoleRelayType(headers['content-type']);
  const source = parseType(headers['content-type']);
  const charset = source?.params.get('charset');
  const text = source && textualType(source.essence);
  reply.type(text && charset && /^[a-z0-9_-]+$/.test(charset) ? mime + '; charset=' + charset : mime)
    .header('content-security-policy', 'sandbox')
    .header('x-content-type-options', 'nosniff')
    .header('x-frame-options', 'SAMEORIGIN')
    .header('cache-control', 'no-store');
}

/** Translate a gateway Location to the corresponding URL at this agent.
 * Judge the decoded path Fastify would give the next request's guest gate. */
export function consoleRedirect(location: string | undefined, requestPath: string, port: number,
  prefix: string, guest: boolean, method: string, status: number): string | null | undefined {
  if (!location || /[\\\x00-\x1f\x7f]/.test(location)) return undefined;
  const origin = `http://127.0.0.1:${port}`;
  try {
    const url = new URL(location, origin + requestPath);
    if (url.origin !== origin || url.username || url.password) return undefined;
    let path = url.pathname;
    if (path === prefix || path.startsWith(prefix + '/')) path = path.slice(prefix.length) || '/';
    if (/%(?:5c|25)/i.test(path)) return undefined;
    const decoded = decodeURIComponent(path);
    if (decoded.startsWith('/v1/agents/') || /[\\?#\x00-\x1f\x7f]/.test(decoded)) return undefined;
    const get = (status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST');
    // An encoded slash may be part of an approval ID. Only accept it when
    // the actual follow-up method and raw path select the verified index.
    if (/%2f/i.test(path) && consoleImageFile(get ? 'GET' : method, decoded, path) !== 'index.html') return undefined;
    if (guest && guestHttpPath(get ? 'GET' : method, decoded) === undefined) return undefined;
    // A permitted redirect may still name an identity. Omit its Location
    // while keeping its status. A query can itself contain an encoded URL.
    const target = path + url.search + url.hash;
    return identityInUrl(target) ? null : prefix + target;
  } catch { return undefined; }
}

const SETTINGS_LIMIT = 1024 * 1024;
const unzipSettings = promisify(gunzip);
const unbrotliSettings = promisify(brotliDecompress);

const inflateBody = promisify(inflate);
type GatewayResponse = { status: number; headers: IncomingHttpHeaders; body: Buffer };

const TEXT_LIMIT = 32 * 1024 * 1024;
// Binary media (images, audio, a download) is not masked and may be larger than
// scanned text, but is held whole in memory before the reply too. So one file,
// and all that is held for one agent at a time, takes this cap (HB-2094).
const BINARY_LIMIT = 256 * 1024 * 1024;
const tooLarge = 'The console text exceeds the 32 MiB size limit.';
const tooLargeBinary = `This file, or all that is being opened from this agent at once, exceeds the ${BINARY_LIMIT / 1024 / 1024} MiB size limit.`;
/** What is held of each gateway's answers, in bytes, until they have been sent on: many files at once count together. */
const heldFor = new Map<string, number>();
const undecodable = 'Hatchabot could not decode the console text.';

function refusedRange(): GatewayResponse {
  return { status: 416, headers: {}, body: Buffer.alloc(0) };
}

function explanation(status: number, message: string): GatewayResponse {
  const body = Buffer.from(message);
  const headers: IncomingHttpHeaders = { 'content-type': 'text/plain; charset=utf-8' };
  if (status === 206) headers['content-range'] = `bytes 0-${body.length - 1}/${body.length}`;
  return { status, headers, body };
}

function jsonType(mime: string): boolean {
  return /(?:[+/](?:json|(?:x-)?ndjson)|-seq)$/.test(mime);
}

function textualType(mime: string): boolean {
  return mime.startsWith('text/') || jsonType(mime) || /[+/](?:xml|sdp|javascript)$/.test(mime);
}

function representation(status: number, headers: IncomingHttpHeaders) {
  const type = parseType(headers['content-type']);
  const mime = type?.essence ?? '';
  const text = status >= 400 || !mime || textualType(mime);
  const length = headers['content-length'];
  let completeSize: number | undefined;
  if (status === 206) {
    if (mime.startsWith('multipart/') || (!type && headers['content-type'])) return { refused: true };
    if (text) {
      const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(headers['content-range'] ?? '');
      if (!range) return { refused: true };
      completeSize = Number(range[2]);
      if (!Number.isSafeInteger(completeSize) || completeSize !== Number(range[1]) + 1 ||
          (length !== undefined && Number(length) !== completeSize)) return { refused: true };
    }
  }
  return { text, type, completeSize };
}

function diagnosticCharset(body: Buffer, declared?: string | null): string {
  if (body.length >= 4) {
    const bom = body.readUInt32BE(0);
    if (bom === 0xfffe0000 || bom === 0x0000feff) throw new Error('unsupported UTF-32');
  }
  const bom = body.length >= 2 ? body.readUInt16BE(0) : 0;
  if (bom === 0xfffe) return 'utf-16le';
  if (bom === 0xfeff) return 'utf-16be';
  if (body.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) return 'utf-8';
  // Look for a run of wide ASCII code units. A single NUL in ordinary
  // text, or a zero byte in an unrelated non-ASCII character, is inconclusive.
  if ((!declared || declared.toLowerCase() === 'utf-16') && body.includes(0)) {
    let wideOrder: string | undefined;
    let le = 0, be = 0, narrow = 0;
    let narrowRun = false;
    for (let i = 0; i < body.length; i++) {
      const byte = body[i]!;
      narrow = byte >= 32 && byte <= 126 ? narrow + 1 : 0;
      if (narrow >= 24) narrowRun = true;
      if (i % 2 === 0) continue;
      const previous = body[i - 1]!;
      le = byte === 0 && previous >= 32 && previous <= 126 ? le + 1 : 0;
      be = previous === 0 && byte >= 32 && byte <= 126 ? be + 1 : 0;
      if (le < 4 && be < 4) continue;
      const order = le >= 4 ? 'utf-16le' : 'utf-16be';
      if (wideOrder && wideOrder !== order) throw new Error('ambiguous byte order');
      wideOrder = order;
    }
    if (wideOrder && narrowRun) throw new Error('ambiguous text encoding');
    if (wideOrder) return wideOrder;
  }
  return declared ?? 'utf-8';
}

function validJson(text: string): boolean {
  try { JSON.parse(text); return true; } catch { return false; }
}

function withoutByteMetadata(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const safe = { ...headers };
  for (const field of ['content-length', 'content-encoding', 'content-range', 'accept-ranges']) delete safe[field];
  return safe;
}

const gzipSignature = Buffer.from([0x1f, 0x8b, 0x08]);

function gzipMayHaveMetadata(bytes: Buffer): boolean {
  // gunzip accepts concatenated members. Check FEXTRA, FNAME and FCOMMENT
  // at every possible member header. A match inside compressed data merely
  // means serving the already decoded body.
  for (let i = bytes.indexOf(gzipSignature); i !== -1; i = bytes.indexOf(gzipSignature, i + 3)) {
    if ((bytes[i + 3]! & 0x1c) !== 0) return true;
  }
  return false;
}

/** HEAD can apply the same range and size policy from the headers. It omits
 * metadata that depends on decoding and masking the representation. */
export async function consoleRelayBody(up: GatewayResponse, head = false): Promise<GatewayResponse> {
  const { status } = up;
  const rep = representation(status, up.headers);
  if (rep.refused) return refusedRange();
  if (!rep.text) return up;
  if (rep.completeSize !== undefined && !head && rep.completeSize !== up.body.length) return refusedRange();
  const encoding = up.headers['content-encoding']?.trim().toLowerCase();
  const compressed = !!encoding && encoding !== 'identity';
  const untyped = !up.headers['content-type'];
  if (untyped && status < 400 && !compressed && isConsoleBinary(up.body)) return up;
  if (Math.max(Number(up.headers['content-length']) || 0, rep.completeSize ?? 0, up.body.length) > TEXT_LIMIT) {
    return status === 206 ? refusedRange() : explanation(status, tooLarge);
  }
  if (compressed && !['br', 'gzip', 'deflate'].includes(encoding)) return explanation(status, undecodable);
  const mime = rep.type?.essence ?? 'application/octet-stream';
  if (head) return { ...up, headers: { ...withoutByteMetadata(up.headers), 'content-type': mime } };
  const options = { maxOutputLength: TEXT_LIMIT, info: true };
  try {
    const decode = encoding === 'gzip' ? unzipSettings : encoding === 'br' ? unbrotliSettings : inflateBody;
    // With info enabled Node also returns how many wire bytes the decoder consumed.
    // Its callback typings only describe the default (Buffer) result.
    const decoded = compressed ? await decode(up.body, options) as unknown as
      { buffer: Buffer; engine: { bytesWritten: number } } : undefined;
    let body = decoded?.buffer ?? up.body;
    const headers = withoutByteMetadata(up.headers);
    if (!(untyped && compressed && status < 400 && isConsoleBinary(body))) {
      const declared = rep.type?.params.get('charset');
      const decoder = new TextDecoder(diagnosticCharset(body, declared), { fatal: true });
      const text = decoder.decode(body);
      const json = jsonType(mime) || (!rep.type && text.includes('\\u') && validJson(text));
      const safe = json ? redactConsoleJsonText(text) : redactConsoleIdentities(text);
      if (/[+/](?:html|xml)$/.test(mime) && identityInConsoleMarkup(safe)) return explanation(status, 'The console text contains a private identity.');
      // If the raw bytes contain an address the decoder didn't see, its
      // charset cannot justify returning those bytes. Check rewritten bytes
      // too in case a second address was split by embedded NULs.
      if (identityInConsoleBytes(body) && safe === text) return explanation(status, undecodable);
      if (safe !== text) {
        body = Buffer.from(safe);
        if (identityInConsoleBytes(body)) return explanation(status, undecodable);
      }
      if (safe !== text || declared || decoder.encoding !== 'utf-8') {
        headers['content-type'] = mime + '; charset=' + (safe === text ? decoder.encoding : 'utf-8');
      }
    }
    if (decoded && body === decoded.buffer && decoded.engine.bytesWritten === up.body.length &&
        !(encoding === 'gzip' && gzipMayHaveMetadata(up.body))) {
      body = up.body;
      headers['content-encoding'] = encoding;
    }
    if (status === 206) {
      if (!body.length) return refusedRange();
      headers['content-range'] = `bytes 0-${body.length - 1}/${body.length}`;
    }
    return { status, headers, body };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      return status === 206 ? refusedRange() : explanation(status, tooLarge);
    }
    return explanation(status, undecodable);
  }
}

/** Bound the encoded response and the decompressor's output before parsing. */
export async function decodeConsoleSettings(bytes: Buffer, encoding: string | undefined, guest: boolean) {
  if (bytes.length > SETTINGS_LIMIT) return undefined;
  const options = { maxOutputLength: SETTINGS_LIMIT };
  try {
    switch (encoding?.trim().toLowerCase()) {
      case 'gzip': bytes = await unzipSettings(bytes, options); break;
      case 'br': bytes = await unbrotliSettings(bytes, options); break;
      case 'identity': case undefined: break;
      default: return undefined;
    }
    const config = consoleBootstrapConfig(bytes.toString('utf8'), guest);
    if (!config) return undefined;
    // Filter nested settings too. String values can be absolute or relative URLs.
    const filtered = JSON.stringify(config, (key, value: unknown) => {
      if (typeof value === 'string') {
        const url = /(?:url|uri|path|avatar|href|src)$/i.test(key) || /^(?:[a-z][a-z0-9+.-]*:\/\/|[/.?#])/i.test(value);
        // An unfamiliar field can still hold an encoded relative URL. Preserve
        // diagnostic prose when its ordinary literal mask accounts for the match.
        if ((url || value.includes('%')) && identityInUrl(url ? value : redactConsoleIdentities(value))) return undefined;
      }
      return value;
    });
    return JSON.parse(redactConsoleIdentities(filtered)) as typeof config;
  } catch { return undefined; }
}

export async function readConsoleSettings(reply: FastifyReply, addr: { host: string; port: number }, headers: OutgoingHttpHeaders, guest: boolean) {
  const up = await readConsoleGateway(reply, addr, '/control-ui-config.json', 'GET', headers, undefined, SETTINGS_LIMIT).catch(() => undefined);
  if (up?.status !== 200) return undefined;
  return decodeConsoleSettings(up.body, up.headers['content-encoding'], guest);
}

/** Both the normal relay and the document's bounded settings read use the
 * authenticated agent endpoint. Redirects are never followed by this client. */
export function readConsoleGateway(
  reply: FastifyReply, addr: { host: string; port: number }, path: string, method: string,
  headers: OutgoingHttpHeaders, body?: Buffer, limit = Infinity,
): Promise<GatewayResponse> {
  return new Promise((resolve, reject) => {
    const timeout = Number(process.env.HATCHABOT_CONSOLE_TIMEOUT_MS) || 60_000;
    let ended = false;
    const key = `${addr.host}:${addr.port}`;
    let held = 0;
    const hold = (bytes: number) => {
      held += bytes;
      const all = (heldFor.get(key) ?? 0) + bytes;
      if (all > 0) heldFor.set(key, all); else heldFor.delete(key);
      return all;
    };
    const letGo = () => { if (held) hold(-held); };
    const fail = (err: Error) => { ended = true; letGo(); reject(err); };
    const rejectEarlyClose = () => {
      if (!ended) fail(new Error('the gateway closed its response'));
    };
    const r = request({
      ...addr, path, method, headers, joinDuplicateHeaders: true,
      timeout,
    }, res => {
      res.on('error', fail);
      const status = res.statusCode ?? 502;
      // Settings have their own smaller limit and error handling. For the
      // normal relay, decide from headers before retaining the first chunk.
      const rep = Number.isFinite(limit) ? undefined : representation(status, res.headers);
      const stop = (response: GatewayResponse) => {
        ended = true;
        letGo();
        resolve(response);
        r.destroy();
      };
      if ([301, 302, 303, 304, 307, 308].includes(status)) return stop({ status, headers: res.headers, body: Buffer.alloc(0) });
      if (rep?.refused) return stop(refusedRange());
      // A file too: one Buffer kept for each piece received is some 200 bytes for a piece of one.
      const blocks = new ConsoleTextBlocks();
      // For an untyped download, hold at most eight bytes until its signature
      // is known. An identified binary file keeps the ordinary binary limit.
      let prefix = rep?.text && method !== 'HEAD' && status < 400 && !res.headers['content-type']
        && (!res.headers['content-encoding'] || res.headers['content-encoding'].trim().toLowerCase() === 'identity')
        ? Buffer.alloc(8) : undefined;
      let prefixSize = 0;
      const declared = Math.max(Number(res.headers['content-length']) || 0, rep?.completeSize ?? 0);
      // A file is refused as an error: with its own status, a download saved the note under the file's name.
      const refuseFile = () => stop(explanation(502, tooLargeBinary));
      const oversized = () => limit > TEXT_LIMIT ? refuseFile() : stop(status === 206 ? refusedRange() : explanation(status, tooLarge));
      // Not streamed through at the browser's pace: whether the caller may still
      // see it is asked once more after the read, before the first byte.
      if (rep) {
        limit = rep.text ? TEXT_LIMIT : BINARY_LIMIT;
        if (!prefix && declared > limit) return oversized();
      }
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        if (ended) return;
        size += chunk.length;
        if (rep && hold(chunk.length) > BINARY_LIMIT) return refuseFile();
        if (prefix) {
          const copied = chunk.copy(prefix, prefixSize);
          prefixSize += copied;
          if (prefixSize < prefix.length) return;
          if (isConsoleBinary(prefix)) {
            limit = BINARY_LIMIT;
          }
          if (declared > limit) return oversized();
          blocks.append(prefix);
          prefix = undefined;
          chunk = chunk.subarray(copied);
        }
        if (size > limit) {
          if (rep) return oversized();
          const error = new Error('Console response exceeds its size limit.');
          fail(error);
          r.destroy(error);
        } else blocks.append(chunk);
      });
      res.once('close', rejectEarlyClose);
      res.once('end', () => {
        if (ended) return;
        ended = true;
        if (prefix) blocks.append(prefix.subarray(0, prefixSize));
        // Held until the browser has it, or has gone.
        if (reply.raw.destroyed) letGo(); else reply.raw.once('close', letGo);
        resolve({ status, headers: res.headers, body: blocks.finish() });
      });
    });
    r.once('upgrade', (_res, socket) => {
      socket.destroy();
      fail(new Error('unexpected protocol upgrade on a console HTTP request'));
    });
    const cancel = () => r.destroy(new Error('the console request was cancelled'));
    reply.raw.once('close', cancel);
    // The bounded settings read has one deadline across connection, headers
    // and body. Incoming chunks only reset the socket's inactivity timeout.
    const deadline = Number.isFinite(limit) ? setTimeout(() => r.destroy(new Error('Console settings timed out.')), timeout) : undefined;
    r.once('close', () => {
      clearTimeout(deadline);
      reply.raw.off('close', cancel);
      rejectEarlyClose();
    });
    r.on('error', fail);
    r.on('timeout', () => r.destroy(new Error('the gateway did not answer in time')));
    r.end(body);
  });
}
