import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { validConsoleHandshake } from '../src/api/console/consoleHandshake.js';
import { WS_SAMPLE_KEY } from './support/fixtures.js';

const key = { 'sec-websocket-key': WS_SAMPLE_KEY };
const accept = { 'sec-websocket-accept': createHash('sha1').update(WS_SAMPLE_KEY + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') };
const extension = 'sec-websocket-extensions';
const protocol = 'sec-websocket-protocol';

describe('the gateway handshake agrees with the forwarded browser offer', () => {
  it('checks the accept proof and the single selected protocol', () => {
    expect(validConsoleHandshake(key, accept)).toBe(true);
    expect(validConsoleHandshake(key, {})).toBe(false);
    expect(validConsoleHandshake(key, { 'sec-websocket-accept': 'different' })).toBe(false);
    const offer = { ...key, [protocol]: 'one, two' };
    expect(validConsoleHandshake(offer, { ...accept, [protocol]: 'two' })).toBe(true);
    const encoded = encodeURIComponent(['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@'));
    expect(validConsoleHandshake({ ...key, [protocol]: encoded }, { ...accept, [protocol]: encoded })).toBe(false);
    for (const selected of ['three', 'Two', 'one, two', 'one@two', '']) {
      expect(validConsoleHandshake(offer, { ...accept, [protocol]: selected })).toBe(false);
    }
  });

  it('accepts only supported compression parameters from a compatible offer', () => {
    const offered = 'permessage-deflate; client_max_window_bits; server_max_window_bits=12';
    const selected = 'permessage-deflate; server_no_context_takeover; client_max_window_bits=10; server_max_window_bits=11';
    const agrees = (offer: string, answer: string) =>
      validConsoleHandshake({ ...key, [extension]: offer }, { ...accept, [extension]: answer });
    expect(agrees(offered, selected)).toBe(true);
    expect(agrees(' \t' + offered, selected)).toBe(true);
    expect(agrees('\u00a0' + offered, selected)).toBe(false);
    expect(agrees('other; mode="fast", permessage-deflate', 'permessage-deflate')).toBe(true);
    expect(agrees('other; mode="fast,slow", permessage-deflate', 'permessage-deflate')).toBe(true);
    expect(agrees('other; mode="fast,permessage-deflate,slow"', 'permessage-deflate')).toBe(false);
    expect(agrees('other; mode="unfinished, permessage-deflate', 'permessage-deflate')).toBe(false);
    expect(agrees('permessage-deflate', 'permessage-deflate; server_no_context_takeover')).toBe(true);
    expect(validConsoleHandshake(key, { ...accept, [extension]: 'permessage-deflate' })).toBe(false);
    const identity = ['guest-' + 'a'.repeat(24), 'hatchabot.invalid'].join('@');
    for (const answer of [selected + '; debug="' + identity + '"', selected + '; client_max_window_bits=10',
      'permessage-deflate; server_max_window_bits=15', 'permessage-deflate; server_max_window_bits=7',
      'permessage-deflate, permessage-deflate', 'other']) {
      expect(agrees(offered, answer)).toBe(false);
    }
    expect(agrees('permessage-deflate', 'permessage-deflate; client_max_window_bits=10')).toBe(false);
  });

  it('compares escaped digits in a quoted offer as a window size', () => {
    const prefix = 'permessage-deflate; server_max_window_bits=';
    const agrees = (limit: string, selected: string) => validConsoleHandshake(
      { ...key, [extension]: prefix + limit }, { ...accept, [extension]: prefix + selected },
    );
    expect(agrees('"1\\2"', '12')).toBe(true);
    expect(agrees('\t"1\\2" ', '12')).toBe(true);
    expect(agrees('\u00a0"1\\2"', '12')).toBe(false);
    expect(agrees('"1\\2"\u00a0', '12')).toBe(false);
    expect(agrees('"1\\2"', '"1\\2"')).toBe(false);
    expect(agrees('"\\1\\2"', '11')).toBe(true);
    expect(agrees('"1\\2"', '13')).toBe(false);
    for (const invalid of ['1\\2', '"1\\6"', '"1\\x"', '"1\\\\2"', '"12\\"', '"1\\,2"']) {
      expect(agrees(invalid, '12')).toBe(false);
    }
  });

  it('honors a single escaped digit in the offered client window limit', () => {
    const prefix = 'permessage-deflate; client_max_window_bits=';
    const offer = { ...key, [extension]: prefix + '"\\8"' };
    expect(validConsoleHandshake(offer, { ...accept, [extension]: prefix + '8' })).toBe(true);
    expect(validConsoleHandshake(offer, { ...accept, [extension]: prefix + '9' })).toBe(false);
  });
});
