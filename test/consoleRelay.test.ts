import { brotliCompressSync, gzipSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import { request, type ClientRequest } from 'node:http';
import type { FastifyReply } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { consoleRedirect, consoleRelayType, consoleRelayBody, decodeConsoleSettings, readConsoleSettings } from '../src/api/console/consoleRelay.js';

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
  ] as const)('canonicalizes %j to %s', (header, expected) => {
    expect(consoleRelayType(header)).toBe(expected);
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
    expect(redirected('http://127.0.0.1:1234/plugins/sample/next')).toBe(prefix + '/plugins/sample/next');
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
