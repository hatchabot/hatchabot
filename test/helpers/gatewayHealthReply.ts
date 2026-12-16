import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { expect, vi } from 'vitest';
import { authenticatedHealthShell } from '../../src/providers/gatewayHealth.js';
import type { GatewayHealthCredential } from '../../src/providers/provider.js';

export function gatewayHealthReply(credential: GatewayHealthCredential, reply: object): number {
  const program = authenticatedHealthShell(credential).split('\n').slice(1, -1).join('\n');
  const exit = vi.fn(), send = vi.fn();
  class Socket {
    send = send;
    onmessage!: (event: { data: string }) => void;
    constructor(url: string) { expect(url).toBe('ws://127.0.0.1:18789'); }
  }
  const ws: Socket = runInNewContext(program + '\nws', {
    WebSocket: Socket, setTimeout: vi.fn(), process: { exit }, require: () => ({ randomUUID }),
  });
  const receive = (frame: object) => ws.onmessage({ data: JSON.stringify(frame) });
  receive({ type: 'event', event: 'connect.challenge', payload: {} });
  expect(send).toHaveBeenCalledTimes(1);
  const hello = JSON.parse(send.mock.calls[0]![0]);
  expect(hello).toMatchObject({ type: 'req', method: 'connect', params: { scopes: [] } });
  expect(hello.params.auth).toEqual({ [credential.mode]: credential.value });
  receive({ type: 'res', id: 'another request', ok: true, payload: { type: 'hello-ok' } });
  expect(exit).not.toHaveBeenCalled();
  receive({ type: 'res', id: hello.id, ...reply });
  expect(exit).toHaveBeenCalledTimes(1);
  return exit.mock.calls[0]![0];
}
