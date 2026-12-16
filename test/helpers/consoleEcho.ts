import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { encodeFrame, FrameReader } from '../../src/api/console/consoleProxy.js';
import { WS_SAMPLE_KEY } from '../support/fixtures.js';
import { until } from './until.js';

/** The test gateway accepts masked text frames and sends their contents back as server text frames. */
export function acceptConsoleEcho(req: IncomingMessage, socket: Duplex, head: Buffer) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const reader = new FrameReader(1024);
  const read = (chunk: Buffer) => {
    for (const frame of reader.push(chunk)) {
      if (frame.fin && frame.masked && frame.opcode === 1) {
        socket.write(encodeFrame(1, Buffer.concat([Buffer.from('echo:'), frame.payload]), false));
      }
    }
  };
  socket.on('error', () => {}); // The proxy can close an established connection during these tests.
  socket.on('end', () => socket.destroy());
  socket.on('data', read);
  read(head);
}

/** Wait for a complete upgrade or a closed connection. Keep the socket for later revocation checks. */
export async function openConsoleEcho(port: number, path: string, headers: Record<string, string>) {
  const socket = connect(port, '127.0.0.1', () => {
    const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
    socket.write([`GET ${path} HTTP/1.1`, ...lines, 'Connection: Upgrade', 'Upgrade: websocket',
      'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${WS_SAMPLE_KEY}`, '', ''].join('\r\n'));
  });
  const state = { upgraded: false, closed: false };
  const reader = new FrameReader(1024);
  let replies = 0;
  let header: Buffer | undefined = Buffer.alloc(0);
  socket.on('error', () => {}); // A refused upgrade can end with a reset.
  socket.on('close', () => { state.closed = true; });
  socket.on('data', (chunk: Buffer) => {
    if (header !== undefined) {
      header = Buffer.concat([header, chunk]);
      const end = header.indexOf('\r\n\r\n');
      if (end < 0) return;
      state.upgraded = /^HTTP\/1\.1 101\b/.test(header.toString('ascii', 0, end));
      chunk = header.subarray(end + 4);
      header = undefined;
    }
    if (!state.upgraded) return;
    for (const frame of reader.push(chunk)) {
      if (frame.fin && !frame.masked && frame.opcode === 1 && frame.payload.toString() === 'echo:ping') replies++;
    }
  });

  try {
    await until(`the console at ${path} to answer 101, or close`, () => state.upgraded || state.closed);
  } catch (err) {
    socket.destroy();
    throw err;
  }
  const alive = async () => {
    if (!state.upgraded || state.closed) return false;
    const before = replies;
    socket.write(encodeFrame(1, Buffer.from('ping'), true));
    await until('the console socket to echo ping, or close', () => replies > before || state.closed);
    return replies > before && !state.closed;
  };
  return { socket, state, alive };
}
