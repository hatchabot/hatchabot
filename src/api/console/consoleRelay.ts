import { redactConsoleIdentities, redactConsoleJsonText } from '../../domain/consoleIdentityShape.js';
import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { brotliDecompress, gunzip, inflate } from 'node:zlib';
import { promisify } from 'node:util';
import { consoleImageFile } from './controlUiDocument.js';
import { consoleBootstrapConfig, guestHttpPath } from './consoleProxy.js';
import type { FastifyReply } from 'fastify';

export function consoleRelayType(header: string | readonly string[] | undefined): string {
  const type = typeof header === 'string' ? header : header?.length === 1 ? header[0] : undefined;
  if (!type || type.includes(',')) return 'application/octet-stream';
  const mime = type.split(';')[0]!.trim().toLowerCase();
  return /^(?:image|audio|video)\/[a-z0-9.+-]+$/.test(mime) ||
    ['text/html', 'text/plain', 'application/json', 'application/sdp', 'application/pdf'].includes(mime)
    ? mime : 'application/octet-stream';
}

/** Only representation metadata belongs to the gateway. Browser policy, cache
 * state, cookies, redirects and resource hints belong to the serving origin. */
export function setConsoleRelayHeaders(reply: FastifyReply, headers: IncomingHttpHeaders): void {
  for (const key of ['content-encoding', 'content-language', 'accept-ranges', 'content-range', 'content-disposition']) {
    const value = headers[key];
    if (value !== undefined) reply.header(key, value);
  }
  // A script loaded as a subresource runs under its embedding document's
  // policy. Sandbox protects navigation; an inert MIME and nosniff also
  // prevent gateway bytes from being used as same-origin scripts or styles.
  reply.type(consoleRelayType(headers['content-type']))
    .header('content-security-policy', 'sandbox')
    .header('x-content-type-options', 'nosniff')
    .header('x-frame-options', 'SAMEORIGIN')
    .header('cache-control', 'no-store');
}

/** Translate a gateway Location to the corresponding URL at this agent.
 * Judge the decoded path Fastify would give the next request's guest gate. */
export function consoleRedirect(location: string | undefined, requestPath: string, port: number,
  prefix: string, guest: boolean, method: string, status: number): string | undefined {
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
    return prefix + path + url.search + url.hash;
  } catch { return undefined; }
}

const SETTINGS_LIMIT = 1024 * 1024;
const unzipSettings = promisify(gunzip);
const unbrotliSettings = promisify(brotliDecompress);

const inflateBody = promisify(inflate);
type GatewayResponse = { status: number; headers: IncomingHttpHeaders; body: Buffer };

/** Inspect textual responses and diagnostics even when a media request fails
 * without a MIME type. Leave successful binary representations intact. */
export async function consoleRelayBody(up: GatewayResponse): Promise<GatewayResponse> {
  const mime = up.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (up.status < 400 && mime && !mime.startsWith('text/') && !/[+/](?:json|xml|sdp|javascript)$/.test(mime)) return up;
  const encoding = up.headers['content-encoding']?.trim().toLowerCase();
  const options = { maxOutputLength: 32 * 1024 * 1024 };
  let body = up.body;
  try {
    if (encoding === 'br') body = await unbrotliSettings(body, options);
    else if (encoding === 'gzip') body = await unzipSettings(body, options);
    else if (encoding === 'deflate') body = await inflateBody(body, options);
    else if (encoding && encoding !== 'identity') throw new Error('unknown content encoding');
    // JSON is UTF-8 and can escape characters within an address. For other
    // media the one-byte mapping preserves every byte outside the ASCII match.
    const json = /[+/]json$/.test(mime);
    const charset = json ? 'utf8' : 'latin1';
    const text = body.toString(charset);
    const safe = json ? redactConsoleJsonText(text) : redactConsoleIdentities(text);
    if (safe === text) return up;
    body = Buffer.from(safe, charset);
  } catch {
    body = Buffer.alloc(0);
  }
  const headers = { ...up.headers };
  for (const field of ['content-length', 'content-encoding', 'content-range', 'accept-ranges']) delete headers[field];
  return { ...up, headers, body };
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
    return consoleBootstrapConfig(bytes.toString('utf8'), guest);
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
    const rejectEarlyClose = () => {
      if (!ended) reject(new Error('the gateway closed its response'));
    };
    const r = request({
      ...addr, path, method, headers, joinDuplicateHeaders: true,
      timeout,
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          const error = new Error('Console response exceeds its size limit.');
          reject(error);
          r.destroy(error);
        } else chunks.push(chunk);
      });
      res.on('error', reject);
      res.once('close', rejectEarlyClose);
      res.once('end', () => {
        ended = true;
        resolve({ status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(chunks) });
      });
    });
    r.once('upgrade', (_res, socket) => {
      socket.destroy();
      reject(new Error('unexpected protocol upgrade on a console HTTP request'));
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
    r.on('error', reject);
    r.on('timeout', () => r.destroy(new Error('the gateway did not answer in time')));
    r.end(body);
  });
}
