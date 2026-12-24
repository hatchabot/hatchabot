import { identityInUrl } from '../../domain/consoleIdentityShape.js';
import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';

/** Per-message deflate is the only extension understood by the frame relay.
 * Flags take no value. A window is 8–15 bits, with a bare client window
 * allowed only in the offer (the server then chooses the size). */
function deflateParameters(header: string, offer: boolean): Map<string, string | undefined> | undefined {
  const [name = '', ...parameters] = header.toLowerCase().split(';');
  if (!/^[ \t]*permessage-deflate[ \t]*$/.test(name)) return undefined;
  const result = new Map<string, string | undefined>();
  for (const param of parameters) {
    const match = /^[ \t]*(server|client)_(no_context_takeover|max_window_bits)(?:[ \t]*=[ \t]*(?:"((?:\\?[0-9]){1,2})"|([0-9]{1,2})))?[ \t]*$/.exec(param);
    if (!match) return undefined;
    const key = match[1] + '_' + match[2];
    // Only a quoted offer may escape a digit. Keep the gateway selection strict.
    const quoted = match[3];
    const bits = (offer ? quoted?.replace(/\\/g, '') : quoted) ?? match[4];
    if (bits !== undefined && !/^(?:8|9|1[0-5])$/.test(bits)) return undefined;
    if (result.has(key)) return undefined;
    if (match[2] === 'no_context_takeover' && bits !== undefined) return undefined;
    if (match[2] === 'max_window_bits' && !bits && !(offer && match[1] === 'client')) return undefined;
    result.set(key, bits);
  }
  return result;
}

function acceptsDeflate(offer: string, answer: Map<string, string | undefined>): boolean {
  const offered = deflateParameters(offer, true);
  if (!offered) return false;
  if (offered.has('server_no_context_takeover') && !answer.has('server_no_context_takeover')) return false;
  const serverLimit = offered.get('server_max_window_bits');
  if (serverLimit && (!answer.has('server_max_window_bits') || Number(answer.get('server_max_window_bits')) > Number(serverLimit))) return false;
  const clientBits = answer.get('client_max_window_bits');
  return !clientBits || (offered.has('client_max_window_bits') && Number(clientBits) <= Number(offered.get('client_max_window_bits') ?? 15));
}

/** Check the response before publishing even the first byte of the 101.
 * The forwarded offer already has guest-only restrictions applied. */
export function validConsoleHandshake(offer: OutgoingHttpHeaders, answer: IncomingHttpHeaders): boolean {
  const key = offer['sec-websocket-key'];
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key)) return false;
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  if (answer['sec-websocket-accept'] !== accept) return false;
  const protocol = answer['sec-websocket-protocol'];
  if (protocol !== undefined) {
    if (!/^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/.test(protocol) || identityInUrl(protocol)) return false;
    const offered = String(offer['sec-websocket-protocol'] ?? '').split(',').map(value => value.trim());
    if (!offered.includes(protocol)) return false;
  }

  const extension = answer['sec-websocket-extensions'];
  if (extension === undefined) return true;
  const selected = deflateParameters(extension, false);
  if (!selected) return false;
  const offers = String(offer['sec-websocket-extensions'] ?? '');
  let start = 0, quoted = false, compatible = false;
  for (let i = 0; i < offers.length; i++) {
    const char = offers[i];
    if (quoted && char === '\\') i++; // a quoted-pair, including an escaped quote
    else if (char === '"') quoted = !quoted;
    else if (char === ',' && !quoted) {
      compatible ||= acceptsDeflate(offers.slice(start, i), selected);
      start = i + 1;
    }
  }
  return !quoted && (compatible || acceptsDeflate(offers.slice(start), selected));
}
