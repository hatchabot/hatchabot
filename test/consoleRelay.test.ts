import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import { request, type ClientRequest, type IncomingMessage } from 'node:http';
import Fastify, { type FastifyReply } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { consoleRedirect, consoleRelayType, consoleRelayBody, decodeConsoleSettings, readConsoleGateway, readConsoleSettings, setConsoleRelayHeaders } from '../src/api/console/consoleRelay.js';
import { redactConsoleJsonText } from '../src/domain/consoleIdentityShape.js';
import { cpuMs } from './helpers/cpuTime.js';

vi.mock('node:http', async importOriginal => {
  const http = await importOriginal<typeof import('node:http')>();
  return { ...http, request: vi.fn() };
});

describe('the HTTP relay supplies one browser MIME type', () => {
  it.each([
    [' Text/HTML ; charset=UTF-8', 'text/html'],
    ['IMAGE/PNG', 'image/png'],
    ['application/json; charset=utf-8, text/plain', 'application/octet-stream'],
    [['text/html', 'text/plain'], 'application/octet-stream'],
    ['text/javascript', 'application/octet-stream'],
    [undefined, 'application/octet-stream'],
    ['text/html; ; ;charset=utf-8 ; ', 'text/html'],
    ['text/html; charset', 'application/octet-stream'],
  ] as const)('canonicalizes %j to %s', (header, expected) => {
    expect(consoleRelayType(header)).toBe(expected);
  });

  // HB-2090: each `; ` could be read two ways, so 30 of them before text that is
  // no parameter held the server for 20 seconds, and each one more doubled it.
  it.each(['; ', ' ;', ';\t ', '; a=b', '; a="b;"'])('refuses a header of many %j at once', piece => {
    const header = 'text/html' + piece.repeat(4000) + ';!!';
    expect(consoleRelayType(header)).toBe('application/octet-stream');
    expect(cpuMs(() => consoleRelayType(header), 50)).toBeLessThan(50);
  });
});

describe('masking a gateway answer stays linear (HB-2092)', () => {
  const identity = ['owner-' + 'a'.repeat(24), 'hatchabot.invalid'].join('@');
  // redactConsoleJsonText runs on the gateway's bytes before anything parses
  // them (the HTTP relay here, and the owner's websocket). Its literal pattern
  // used to retry from every quote inside an unclosed string, so one string
  // that never closed held the whole process for minutes (80 KB ≈ 4 s, each
  // doubling four times longer). It must stay linear whatever the gateway sends.
  it('a JSON string the gateway never closes is masked in linear time', () => {
    const hostile = (n: number) => '{"type":"event","x":"\\u0041' + '\\"'.repeat(n);
    expect(cpuMs(() => redactConsoleJsonText(hostile(40_000)), 100)).toBeLessThan(100);
    // Twice the escaped quotes is about twice the work, not four times.
    expect(cpuMs(() => redactConsoleJsonText(hostile(80_000)), 200)).toBeLessThan(200);
    // A lone trailing backslash takes the close's `\\?$` branch; without that
    // branch the same text backtracks from every quote again (3.6 s at 80 KB).
    expect(cpuMs(() => redactConsoleJsonText(hostile(80_000) + '\\'), 200)).toBeLessThan(200);
  });
  it('an answer of many tiny "\\u" literals costs no thrown parse apiece', () => {
    // Each "\u" literal is four characters — too short to hold a 48-character
    // identity — so the length guard returns it without JSON.parse. Without the
    // guard every one threw: 8 MB of them held the process about 6.5 s (HB-2092).
    const tiny = (n: number) => '"\\u"'.repeat(n);
    expect(cpuMs(() => redactConsoleJsonText(tiny(100_000)), 100)).toBeLessThan(100);
    expect(cpuMs(() => redactConsoleJsonText(tiny(200_000)), 200)).toBeLessThan(200);
  });
  it('literals just long enough to try parsing, and broken, stay linear (the worst that remains)', () => {
    // >= 50 characters with \u but invalid JSON still reach JSON.parse and
    // throw, which the length guard cannot skip, so this is the worst case left
    // and must at least stay linear (8 MB ≈ 0.4 s in the review). HB-2092.
    const broken = (n: number) => ('"\\u' + 'z'.repeat(49) + '"').repeat(n); // 53-character literals
    expect(cpuMs(() => redactConsoleJsonText(broken(20_000)), 300)).toBeLessThan(300);
    expect(cpuMs(() => redactConsoleJsonText(broken(40_000)), 600)).toBeLessThan(600);
  });
  it('still decodes a \\u-escaped identity in a closed string and masks it', () => {
    const body = JSON.stringify({ message: 'refused ' + identity }).replace('@', '\\u0040');
    expect(redactConsoleJsonText(body)).toBe('{"message":"refused <redacted>"}');
  });
  it('leaves valid JSON that holds no identity byte-for-byte', () => {
    const plain = '{"a":"\\u0041 plain","n":12,"k":"a\\"b\\\\c"}';
    expect(redactConsoleJsonText(plain)).toBe(plain);
  });
  it('the HTTP relay returns, masked, for an unclosed JSON answer rather than hanging', async () => {
    // A plain identity before the never-closing string: the final pass still masks it.
    const hostile = Buffer.from('{"who":"' + identity + '","x":"\\u0041' + '\\"'.repeat(80_000));
    const safe = await consoleRelayBody({ status: 200, headers: { 'content-type': 'application/json' }, body: hostile });
    expect(safe.status).toBe(200);
    expect(safe.body.toString()).not.toContain(identity);
  });
});

describe('console HTTP diagnostics', () => {
  const identity = ['owner-' + 'a'.repeat(24), 'hatchabot.invalid'].join('@');
  it.each([undefined, 'gzip', 'br'])('masks the diagnostic and keeps its refusal status (%s)', async encoding => {
    const json = Buffer.from(JSON.stringify({ message: 'refused ' + identity }).replace('@', '\\u0040'));
    const body = encoding === 'gzip' ? gzipSync(json) : encoding === 'br' ? brotliCompressSync(json) : json;
    const response = { status: 403, headers: { 'content-type': 'application/problem+json', 'content-encoding': encoding }, body };
    const safe = await consoleRelayBody(response);
    expect(safe.body.toString()).toBe('{"message":"refused <redacted>"}');
    expect(safe.status).toBe(403);
    expect(safe.headers['content-encoding']).toBeUndefined();
  });

  it('refuses incomplete text ranges even when the identity boundary is missing', async () => {
    const full = Buffer.from('begin ' + identity + ' end');
    for (const [start, end] of [[0, 20], [10, full.length - 1]] as const) {
      const safe = await consoleRelayBody({ status: 206, headers: {
        'content-type': 'text/plain', 'content-range': `bytes ${start}-${end}/${full.length}`,
      }, body: full.subarray(start, end + 1) });
      expect(safe.status).toBe(416);
      expect(safe.body).toHaveLength(0);
    }
  });

  it('refuses multipart ranges which can contain text fragments', async () => {
    const safe = await consoleRelayBody({ status: 206, headers: { 'content-type': 'multipart/byteranges; boundary=part' },
      body: Buffer.from('--part\r\nContent-Type: text/plain\r\n\r\n' + identity.slice(0, 24) + '\r\n--part--') });
    expect(safe.status).toBe(416);
    expect(safe.body).toHaveLength(0);
  });

  it('keeps a complete masked text range and reports its actual byte extent', async () => {
    const body = Buffer.from('déjà ' + identity + ' 遅延');
    const safe = await consoleRelayBody({ status: 206, headers: {
      'content-type': 'text/plain', 'content-range': `bytes 0-${body.length - 1}/${body.length}`,
    }, body });
    expect(safe.body.toString()).toBe('déjà <redacted> 遅延');
    expect(safe.status).toBe(206);
    expect(safe.headers['content-range']).toBe(`bytes 0-${safe.body.length - 1}/${safe.body.length}`);
  });

  it('keeps binary range offsets and bytes exactly', async () => {
    const bytes = Buffer.concat([Buffer.from([0, 255]), Buffer.from(identity)]);
    const expected = Buffer.from(bytes);
    const headers = { 'content-type': 'video/mp4; codecs="avc1, mp4a";', 'content-range': `bytes 7-${6 + bytes.length}/200` };
    const offsets = headers['content-range'];
    const safe = await consoleRelayBody({ status: 206, headers, body: bytes });
    expect(safe.status).toBe(206);
    expect(safe.body).toEqual(expected);
    expect(safe.headers['content-range']).toBe(offsets);
    expect(consoleRelayType(safe.headers['content-type'])).toBe('video/mp4');
  });

  it.each(['application/x-ndjson', 'application/ndjson', 'application/json-seq', 'application/example-seq', 'application/example+json', 'application/json, video/mp4', 'video/mp4, text/plain'])(
    'refuses incomplete text ranges for %s', async type => {
      const safe = await consoleRelayBody({ status: 206, headers: { 'content-type': type, 'content-range': 'bytes 0-9/80' },
        body: Buffer.from(identity.slice(0, 10)) });
      expect(safe.status).toBe(416);
      expect(safe.body).toHaveLength(0);
    });

  it('refuses incomplete text ranges when fewer bytes arrive than the headers promise', async () => {
    const safe = await consoleRelayBody({ status: 206, headers: { 'content-type': 'text/plain', 'content-range': 'bytes 0-19/20' },
      body: Buffer.from(identity.slice(0, 10)) });
    expect(safe.status).toBe(416);
  });

  it.each([[403, undefined], [200, 'application/x-ndjson'], [200, 'application/json-seq']] as const)('masks escaped JSON for %s %s', async (status, type) => {
    const row = JSON.stringify({ reason: identity }).replace('@', '\\u0040');
    const records = (value: string) => type === 'application/json-seq' ? '\x1e' + value + '\n\x1e' + value + '\n'
      : type ? value + '\n' + value : value;
    const safe = await consoleRelayBody({ status, headers: { 'content-type': type }, body: Buffer.from(records(row)) });
    expect(safe.status).toBe(status);
    const masked = '{"reason":"<redacted>"}';
    expect(safe.body.toString()).toBe(records(masked));
  });

  it.each(['le', 'be'])('replaces UTF-32%s with a readable diagnostic on a successful response', async order => {
    const body = Buffer.alloc((identity.length + 1) * 4);
    [0xfeff, ...Array.from(identity, ch => ch.charCodeAt(0))].forEach((value, i) => {
      if (order === 'le') body.writeUInt32LE(value, i * 4);
      else body.writeUInt32BE(value, i * 4);
    });
    const safe = await consoleRelayBody({ status: 200, headers: { 'content-type': 'text/plain' }, body });
    expect(safe.status).toBe(200);
    expect(safe.body.toString()).toBe('Hatchabot could not decode the console text.');
  });

  it.each([['text/plain', 'text/plain'], ['text/csv', 'application/octet-stream']])('preserves a scanned %s attachment and its validated charset', async (input, output) => {
    const type = input + '; charset="windows-1252"';
    const expected = Buffer.from([0x80, 0x20, 0xe9]);
    const safe = await consoleRelayBody({ status: 200, headers: { 'content-type': type }, body: Buffer.from(expected) });
    expect(safe.body).toEqual(expected);
    const app = Fastify();
    app.get('/', (_req, reply) => { setConsoleRelayHeaders(reply, safe.headers); return reply.send(safe.body); });
    try {
      const received = await app.inject('/');
      expect(received.headers['content-type']).toBe(output + '; charset=windows-1252');
      expect(received.rawPayload).toEqual(expected);
    } finally { await app.close(); }
  });

  it.each(['unknown-charset', 'utf-8'])('explains undecodable %s and preserves the refusal', async charset => {
    const safe = await consoleRelayBody({ status: 403, headers: { 'content-type': 'text/plain; charset=' + charset },
      body: Buffer.from([0xff]) });
    expect(safe.status).toBe(403);
    expect(safe.body.toString()).toBe('Hatchabot could not decode the console text.');
  });

  it.each(['utf-16le', 'utf-16be'])('reads %s diagnostics including escaped JSON, preserving the refusal and readable text', async charset => {
    const wide = Buffer.from(JSON.stringify({ reason: 'réessayer ' + identity }).replace('@', '\\u0040'), 'utf16le');
    const body = gzipSync(charset === 'utf-16be' ? wide.swap16() : wide);
    const safe = await consoleRelayBody({ status: 403, headers: {
      'content-type': `application/json; charset="${charset}"`, 'content-encoding': 'gzip',
    }, body });
    expect(safe.status).toBe(403);
    expect(safe.headers['content-encoding']).toBeUndefined();
    expect(safe.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(safe.body.toString()).toBe('{"reason":"réessayer <redacted>"}');
  });

  it.each(['utf-16le', 'utf-16be'])('decodes successful unlabeled %s text only once, with or without a BOM', async charset => {
    const decode = vi.spyOn(TextDecoder.prototype, 'decode');
    try {
      for (const bom of [false, true]) {
        decode.mockClear();
        const text = (bom ? '\ufeff' : '') + '遅延 ' + identity + ' déjà vu';
        const wide = Buffer.from(text, 'utf16le');
        const safe = await consoleRelayBody({ status: 200, headers: { 'content-type': 'text/plain' },
          body: charset === 'utf-16le' ? wide : wide.swap16() });
        expect(decode).toHaveBeenCalledTimes(1);
        expect(safe.status).toBe(200);
        expect(safe.body.toString()).toBe('遅延 <redacted> déjà vu');
        expect(safe.headers['content-type']).toBe('text/plain; charset=utf-8');
      }
    } finally { decode.mockRestore(); }
  });

  it('still masks single-byte text that contains a NUL', async () => {
    const safe = await consoleRelayBody({ status: 200, headers: { 'content-type': 'text/plain' },
      body: Buffer.from('hello\0' + identity + ' delayed') });
    expect(safe.body.toString()).toBe('hello\0<redacted> delayed');
  });

  it.each(['GET', 'HEAD'] as const)('keeps attachment behavior without publishing a gateway filename on %s', async method => {
    const app = Fastify();
    let disposition = '';
    app.get('/', (_req, reply) => {
      setConsoleRelayHeaders(reply, { 'content-disposition': disposition });
      return reply.send('fixture');
    });
    try {
      for (const name of ["filename*=UTF-8''" + encodeURIComponent(identity), 'filename="log-' + identity.split('@')[0] + '.csv"']) {
        disposition = 'attachment; ' + name;
        const response = await app.inject({ url: '/', method });
        expect(response.headers['content-disposition']).toBe('attachment');
      }
    } finally { await app.close(); }
  });

  it.each(['utf-16le', 'wide-le', 'wide-be'])('checks diagnostic bytes with a conflicting or missing charset (%s)', async mode => {
    const body = mode === 'utf-16le' ? Buffer.from(identity.padEnd(48)) : Buffer.alloc(identity.length * 4);
    if (mode.startsWith('wide')) {
      for (let i = 0; i < identity.length; i++) {
        if (mode === 'wide-le') body.writeUInt32LE(identity.charCodeAt(i), i * 4);
        else body.writeUInt32BE(identity.charCodeAt(i), i * 4);
      }
    }
    const safe = await consoleRelayBody({ status: 200, headers: {
      'content-type': mode === 'utf-16le' ? 'text/plain; charset=utf-16le' : 'text/plain',
    }, body });
    expect(safe.status).toBe(200);
    expect(safe.body.toString()).toBe('Hatchabot could not decode the console text.');
  });

  it.each([['text/html', '&#64;'], ['application/xml', '&#x40;'], ['image/svg+xml', '&commat;']])(
    'checks character references in complete %s ranges', async (type, at) => {
      const body = Buffer.from('<p>' + identity.replace('@', at).replace('.', '&period;') + '</p>');
      const safe = await consoleRelayBody({ status: 206, headers: {
        'content-type': type, 'content-range': `bytes 0-${body.length - 1}/${body.length}`,
      }, body });
      expect(safe.status).toBe(206);
      expect(safe.body.toString()).not.toContain(identity.split('@')[0]);
      expect(safe.headers['content-range']).toBe(`bytes 0-${safe.body.length - 1}/${safe.body.length}`);
    });

  it.each([['gzip', gzipSync], ['br', brotliCompressSync], ['deflate', deflateSync]] as const)(
    'preserves the checked %s representation and its range offsets', async (encoding, encode) => {
      const body = encode(Buffer.from('<p>readable diagnostic</p>'));
      for (const status of [200, 206]) {
        const headers = { 'content-type': 'text/html', 'content-encoding': encoding,
          ...(status === 206 && { 'content-range': `bytes 0-${body.length - 1}/${body.length}` }) };
        const safe = await consoleRelayBody({ status, headers, body });
        expect(safe.status).toBe(status);
        expect(safe.body).toEqual(body);
        expect(safe.headers).toMatchObject(headers);
      }
    });

  it.each([4, 8, 16])('sends only the checked payload of a compressed attachment with gzip flag %i', async flag => {
    const expected = Buffer.from('readable diagnostic');
    const gzip = gzipSync(expected);
    gzip[3] = flag;
    const field = flag === 4 ? Buffer.concat([Buffer.from([identity.length, 0]), Buffer.from(identity)]) : Buffer.from(identity + '\0');
    const named = Buffer.concat([gzip.subarray(0, 10), field, gzip.subarray(10)]);
    // Each member has its own header, even after a clean first member.
    for (const body of [named, Buffer.concat([gzipSync(''), named])]) {
      const safe = await consoleRelayBody({ status: 206, headers: {
        'content-type': 'text/plain', 'content-range': `bytes 0-${body.length - 1}/${body.length}`, 'content-encoding': 'gzip',
      }, body });
      expect(safe.body).toEqual(expected);
      expect(safe.headers['content-encoding']).toBeUndefined();
      expect(safe.headers['content-range']).toBe(`bytes 0-${expected.length - 1}/${expected.length}`);
    }
  });

  it.each([['br', brotliCompressSync], ['deflate', deflateSync]] as const)(
    'drops trailing bytes the %s decoder did not consume', async (encoding, encode) => {
      const expected = Buffer.from('readable diagnostic');
      const body = Buffer.concat([encode(expected), Buffer.from(identity)]);
      const safe = await consoleRelayBody({ status: 200, headers: { 'content-type': 'text/plain', 'content-encoding': encoding }, body });
      expect(safe.body).toEqual(expected);
      expect(safe.headers['content-encoding']).toBeUndefined();
    });

  it('refuses a small compressed text body whose decoded size exceeds the limit', async () => {
    const body = gzipSync(Buffer.alloc(32 * 1024 * 1024 + 1, 65));
    const safe = await consoleRelayBody({ status: 200, headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' }, body });
    expect(safe.body.length).toBeLessThan(100);
    expect(safe.body.toString()).toMatch(/32 MiB/);
    expect(safe.headers['content-encoding']).toBeUndefined();
  });

  it('treats an untyped escaped string as JSON only in a valid JSON document', async () => {
    const quoted = JSON.stringify(identity).replace('@', '\\u0040');
    for (const type of [undefined, 'application/json, video/mp4']) {
      for (const prefix of ['', 'a quote: ']) {
        const safe = await consoleRelayBody({ status: 200, headers: { 'content-type': type }, body: Buffer.from(prefix + quoted) });
        expect(safe.body.toString()).toBe(prefix ? prefix + quoted : '"<redacted>"');
      }
    }
  });

  it('keeps successful binary media byte for byte', async () => {
    const body = Buffer.concat([Buffer.from([0, 128, 255]), Buffer.from(identity)]);
    const response = { status: 200, headers: { 'content-type': 'audio/wav' }, body };
    expect(await consoleRelayBody(response)).toBe(response);
  });
});

describe('gateway redirects stay at this console', () => {
  const prefix = '/v1/agents/fixture/ui';
  const request = '/__openclaw__/assistant-media/one';
  const redirected = (location: string, guest = false, method = 'GET', status = 302) =>
    consoleRedirect(location, request, 1234, prefix, guest, method, status);

  it('resolves relative and same-gateway absolute references before prefixing', () => {
    expect(redirected('two?version=1#view', true)).toBe(prefix + '/__openclaw__/assistant-media/two?version=1#view');
    expect(redirected('two?done=50%25')).toBe(prefix + '/__openclaw__/assistant-media/two?done=50%25');
    expect(redirected('http://127.0.0.1:1234/plugins/sample/next')).toBe(prefix + '/plugins/sample/next');
  });
  it('omits a same-console Location carrying an identity in the path, query or fragment', () => {
    const identity = encodeURIComponent(['owner-' + 'c'.repeat(24), 'hatchabot.invalid'].join('@'));
    for (const target of ['/file/' + identity, 'two?name=' + identity, 'two#' + identity, 'two?from=' + encodeURIComponent(identity)]) {
      expect(redirected(target)).toBeNull();
    }
  });
  it('checks a guest for the redirected method and path', () => {
    expect(redirected('/plugins/sample/next', true)).toBeUndefined();
    expect(redirected('/chat', true, 'POST', 303)).toBe(prefix + '/chat');
    expect(redirected('/chat', true, 'POST', 307)).toBeUndefined();
  });
  it('preserves the encoded slash only when the next method reads a verified document', () => {
    const target = '/approve/part%2Frequest.json';
    expect(redirected(target)).toBe(prefix + target);
    expect(redirected(target, false, 'POST', 303)).toBe(prefix + target);
    expect(redirected(target, false, 'POST', 307)).toBeUndefined();
    expect(redirected(target, true)).toBeUndefined();
    for (const path of ['/__openclaw__/assistant-media/a%2fb', '/approve%2Fpart.json', '/approve/a%252fb', '/approve/a%5cb']) {
      expect(redirected(path)).toBeUndefined();
    }
  });
  it('refuses external origins and another console', () => {
    for (const target of ['//fixture.invalid/path', 'https://fixture.invalid', '/v1/agents/else/ui/chat']) {
      expect(redirected(target)).toBeUndefined();
    }
  });
});

describe('bounds console text while receiving it', () => {
  const replies: EventEmitter[] = [];
  afterEach(() => { for (const raw of replies.splice(0)) raw.emit('close'); });
  function receive(statusCode: number, headers: IncomingMessage['headers'], port = 0) {
    const incoming = Object.assign(new EventEmitter(), { statusCode, headers });
    const outgoing = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
    vi.mocked(request).mockReturnValueOnce(outgoing as unknown as ClientRequest);
    const raw = new EventEmitter();
    const pending = readConsoleGateway({ raw } as FastifyReply, { host: 'unused.invalid', port }, '/', 'GET', {});
    const respond = vi.mocked(request).mock.lastCall![1] as unknown as (res: IncomingMessage) => void;
    respond(incoming as unknown as IncomingMessage);
    replies.push(raw);
    return { pending, incoming, outgoing, raw };
  }

  it.each(['partial', 'length', 'chunked'])('stops the upstream before end for %s text', async scenario => {
    const { pending, incoming, outgoing } = receive(scenario === 'partial' ? 206 : 403, {
      'content-type': 'application/x-ndjson', 'content-range': scenario === 'partial' ? 'bytes 0-3/90' : undefined,
      'content-length': scenario === 'length' ? String(32 * 1024 * 1024 + 1) : undefined,
    });
    if (scenario === 'chunked') {
      const chunk = Buffer.alloc(1024 * 1024, 32);
      for (let i = 0; i < 33; i++) incoming.emit('data', chunk);
    }
    expect(outgoing.destroy).toHaveBeenCalledOnce();
    const result = await pending;
    expect(result.status).toBe(scenario === 'partial' ? 416 : 403);
    expect(result.body.length).toBeLessThan(100);
    outgoing.emit('close');
  });

  it.each(['text/plain', 'image/png'])('coalesces tiny chunks of %s into bounded blocks before concatenating them (HB-2094)', async type => {
    const { pending, incoming, outgoing } = receive(200, { 'content-type': type });
    const count = 192 * 1024 + 1;
    const byte = Buffer.from('x');
    for (let i = 0; i < count; i++) incoming.emit('data', byte);
    const concat = vi.spyOn(Buffer, 'concat');
    try {
      incoming.emit('end');
      const blocks = concat.mock.calls.at(-1)![0];
      expect(blocks.length).toBeLessThanOrEqual(4);
      expect(blocks.every(block => block.length <= 64 * 1024)).toBe(true);
    } finally { concat.mockRestore(); }
    expect((await pending).body.equals(Buffer.alloc(count, 120))).toBe(true);
    outgoing.emit('close');
  });

  it('recognizes a fragmented untyped JPEG even beyond the text size limit', async () => {
    const tail = Buffer.alloc(32 * 1024 * 1024, 0xa5);
    const { pending, incoming, outgoing } = receive(200, { 'content-length': String(tail.length + 3) });
    for (const byte of [0xff, 0xd8, 0xff]) incoming.emit('data', Buffer.from([byte]));
    incoming.emit('data', tail);
    incoming.emit('end');
    outgoing.emit('close');
    const safe = await consoleRelayBody(await pending);
    expect(outgoing.destroy).not.toHaveBeenCalled();
    expect(safe.status).toBe(200);
    expect(safe.body.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(safe.body.subarray(3).equals(tail)).toBe(true);
  });

  it('receives a single binary range larger than the text limit byte for byte', async () => {
    const size = 32 * 1024 * 1024 + 1;
    const range = `bytes 1-${size}/${size + 1}`;
    const { pending, incoming, outgoing } = receive(206, { 'content-type': 'audio/wav', 'content-range': range,
      'content-length': String(size) });
    const bytes = Buffer.alloc(size, 0xa5);
    bytes[size - 1] = 0xff;
    incoming.emit('data', bytes);
    incoming.emit('end');
    outgoing.emit('close');
    const safe = await consoleRelayBody(await pending);
    expect(outgoing.destroy).not.toHaveBeenCalled();
    expect(safe.status).toBe(206);
    expect(safe.headers['content-range']).toBe(range);
    expect(safe.body.length).toBe(size);
    expect(safe.body.subarray(0, -1).every(value => value === 0xa5)).toBe(true);
    expect(safe.body.at(-1)).toBe(0xff);
  });

  // One reused piece: the test never sends the whole stream from memory of its own.
  const piece = Buffer.alloc(1024 * 1024, 0xa5);
  it.each([['named', { 'content-type': 'image/png' }], ['told by its first bytes', {}]])('stops a file, %s, that never ends instead of holding it in memory (HB-2094)', async (_how, headers) => {
    const { pending, incoming, outgoing } = receive(200, headers);
    incoming.emit('data', Buffer.from('89504e470d0a1a0a', 'hex'));
    for (let i = 0; i < 300 && !outgoing.destroy.mock.calls.length; i++) incoming.emit('data', piece);
    expect(outgoing.destroy).toHaveBeenCalledOnce();
    const result = await pending;
    expect(result.status).toBe(502); // an error, not a note saved under the file's name
    expect(result.body.toString()).toContain('256 MiB');
    outgoing.emit('close');
  });

  it('refuses a file whose declared length is over the cap before reading it (HB-2094)', async () => {
    const { pending, outgoing } = receive(200, { 'content-type': 'image/png', 'content-length': String(256 * 1024 * 1024 + 1) });
    expect(outgoing.destroy).toHaveBeenCalledOnce();
    expect(await pending).toMatchObject({ status: 502 });
    outgoing.emit('close');
  });

  it('counts all that is held for one agent together, until each has been sent on, and no other agent\'s (HB-2094)', async () => {
    const send = (r: ReturnType<typeof receive>, pieces: number) => { for (let i = 0; i < pieces && !r.outgoing.destroy.mock.calls.length; i++) r.incoming.emit('data', piece); };
    const image = { 'content-type': 'image/png' };
    const sent = receive(200, image, 1), open = receive(200, image, 1), other = receive(200, image, 2);
    send(sent, 100);
    sent.incoming.emit('end');
    expect((await sent.pending).body.length).toBe(100 * piece.length);
    send(open, 100);
    send(other, 100);
    const third = receive(200, image, 1);
    send(third, 100);
    expect(await third.pending).toMatchObject({ status: 502 });
    expect(open.outgoing.destroy).not.toHaveBeenCalled();
    expect(other.outgoing.destroy).not.toHaveBeenCalled();
    sent.raw.emit('close');
    const after = receive(200, image, 1);
    send(after, 100);
    expect(after.outgoing.destroy).not.toHaveBeenCalled();
    // One that breaks off lets go of what it held.
    for (const r of [open, other, after]) { r.outgoing.emit('close'); await expect(r.pending).rejects.toThrow('closed its response'); }
    const last = receive(200, image, 1);
    send(last, 250);
    expect(last.outgoing.destroy).not.toHaveBeenCalled();
    last.outgoing.emit('close');
    await expect(last.pending).rejects.toThrow();
  });
});

describe('the bounded console settings representation', () => {
  it.each(['upgrade', 'close'])('settles the settings read on an unexpected %s', async event => {
    const upstream = Object.assign(new EventEmitter(), { end: vi.fn() });
    vi.mocked(request).mockReturnValueOnce(upstream as unknown as ClientRequest);
    const reply = { raw: new EventEmitter() };
    const result = readConsoleSettings(reply as unknown as FastifyReply, { host: 'unused.invalid', port: 0 }, {}, false);
    const socket = { destroy: vi.fn() };
    if (event === 'upgrade') upstream.emit('upgrade', {}, socket, Buffer.alloc(0));
    else upstream.emit('close');
    expect(await Promise.race([result, new Promise(resolve => setImmediate(() => resolve('pending')))])).toBeUndefined();
    if (event === 'upgrade') {
      expect(socket.destroy).toHaveBeenCalledOnce();
      upstream.emit('close');
    }
    expect(reply.raw.listenerCount('close')).toBe(0);
  });
  it.each([true, false])('masks diagnostic fields in the filtered bootstrap (guest %s)', async guest => {
    const identity = ['owner-' + 'e'.repeat(24), 'hatchabot.invalid'].join('@');
    const bytes = Buffer.from(JSON.stringify({ terminalEnabled: true, assistantAvatarUrl: '/media/' + encodeURIComponent(identity), assistantAvatarReason: 'Error: avatar unavailable for ' + identity }));
    const config = await decodeConsoleSettings(bytes, undefined, guest);
    expect(config).not.toHaveProperty('assistantAvatarUrl');
    expect(config).toMatchObject({
      terminalEnabled: true, assistantAvatarReason: 'Error: avatar unavailable for <redacted>',
    });
  });
  const limit = 1024 * 1024;
  const json = Buffer.from('{"embedSandbox":"trusted","terminalEnabled":true}');
  it.each([['gzip', gzipSync], ['br', brotliCompressSync]] as const)('filters %s JSON and bounds both sizes', async (encoding, compress) => {
    expect(await decodeConsoleSettings(compress(json), encoding, true)).toEqual({
      embedSandbox: 'scripts', terminalEnabled: true, communityInvite: false,
    });
    // Valid padded JSON just over the output limit still fits in a small compressed response.
    const large = Buffer.concat([json, Buffer.alloc(limit, 32)]);
    expect(await decodeConsoleSettings(compress(large), encoding, false)).toBeUndefined();
    expect(await decodeConsoleSettings(Buffer.alloc(limit + 1), encoding, false)).toBeUndefined();
    expect(await decodeConsoleSettings(Buffer.from('bad encoding'), encoding, false)).toBeUndefined();
  });
  it('bounds identity JSON and rejects unknown or stacked encodings', async () => {
    expect(await decodeConsoleSettings(json, undefined, false)).toMatchObject({ terminalEnabled: true });
    expect(await decodeConsoleSettings(Buffer.concat([json, Buffer.alloc(limit - json.length, 32)]), 'identity', false)).toBeDefined();
    expect(await decodeConsoleSettings(Buffer.alloc(limit + 1, 32), 'identity', false)).toBeUndefined();
    for (const encoding of ['deflate', 'gzip, br']) expect(await decodeConsoleSettings(json, encoding, false)).toBeUndefined();
  });
});
