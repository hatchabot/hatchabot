import { constants, deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { Duplex } from 'node:stream';
import {
  FrameReader, GUEST_METHODS, GuestReplies, LOCAL_BROWSER_ADDRESS, encodeFrame, forwardedClientAddress, guestHttpAllowed, guestHttpPath,
  guestRequestVerdict, ownerGatewayFrames, scrubForGuest, spliceGuest, stripClientIdentity, withConsoleIdentity,
} from '../src/api/console/consoleProxy.js';

/**
 * The console proxy's guest half (consoleProxy.ts): what reaches the gateway
 * about a person, and what a web-chat guest may do through it. Each refusal
 * here is one a guest with OpenClaw's own read/write scopes would otherwise
 * have been granted (proven against 2026.9.6: the gateway log with other
 * people's replies, the audit trail, the config, the list of people).
 */

const GUEST = ['guest-00000000000000000000aaaa', 'hatchabot.invalid'].join('@');
const OWNER = ['owner-00000000000000000000bbbb', 'hatchabot.invalid'].join('@');

describe('identity headers', () => {
  it('whatever the browser sent is dropped: identity, scope caps, forwarded claims, internal headers', () => {
    const h = stripClientIdentity({
      'x-hatchabot-user': OWNER, 'X-OpenClaw-Scopes': 'operator.admin', 'x-forwarded-for': '10.0.0.1', 'x-forwarded-user': OWNER,
      'x-hatchabot-owner': 'u', 'x-hatchabot-internal': 'k', 'cf-access-authenticated-user-email': OWNER, 'x-auth-request-email': OWNER,
      'x-pomerium-claim-email': OWNER, 'remote-user': OWNER, 'x-remote-user': OWNER, 'tailscale-user-login': OWNER, forwarded: 'for=x',
      'x-real-ip': '1.2.3.4', via: 'x', accept: 'text/html', cookie: 'a=b',
    });
    expect(Object.keys(h).sort()).toEqual(['accept', 'cookie']);
  });

  it("a guest is named and capped at read + write; the owner is named with no cap; the browser's claims are replaced", () => {
    const g = withConsoleIdentity({ 'x-hatchabot-user': OWNER, 'x-openclaw-scopes': 'operator.admin', 'sec-websocket-extensions': 'permessage-deflate' },
      { identity: GUEST, guest: true, clientAddress: '192.0.2.7' });
    expect(g['x-hatchabot-user']).toBe(GUEST);
    expect(g['x-openclaw-scopes']).toBe('operator.read,operator.write');
    expect(g['x-forwarded-for']).toBe('192.0.2.7');
    // A guest's frames are read by the proxy: no compression is negotiated.
    expect(g['sec-websocket-extensions']).toBeUndefined();
    const o = withConsoleIdentity({ 'x-openclaw-scopes': 'operator.read', 'sec-websocket-extensions': 'permessage-deflate' },
      { identity: OWNER, guest: false, clientAddress: '192.0.2.7' });
    expect(o['x-hatchabot-user']).toBe(OWNER);
    expect(o['x-openclaw-scopes']).toBeUndefined();
    expect(o['sec-websocket-extensions']).toBe('permessage-deflate');
  });

  it('a browser Hatchabot sees as local is reported as a documentation address (OpenClaw refuses loopback)', () => {
    expect(forwardedClientAddress('127.0.0.1')).toBe(LOCAL_BROWSER_ADDRESS);
    expect(forwardedClientAddress('::1')).toBe(LOCAL_BROWSER_ADDRESS);
    expect(forwardedClientAddress('::ffff:127.0.0.1')).toBe(LOCAL_BROWSER_ADDRESS);
    expect(forwardedClientAddress(undefined)).toBe(LOCAL_BROWSER_ADDRESS);
    expect(forwardedClientAddress('::ffff:100.64.1.2')).toBe('100.64.1.2');
    expect(forwardedClientAddress('bad, 1.2.3.4')).toBe(LOCAL_BROWSER_ADDRESS);
  });
});

describe('what a guest may fetch over HTTP', () => {
  it.each([
    ['GET', '/'], ['GET', '/chat'], ['GET', '/chat/recipe/guest/abc'], ['GET', '/assets/index-x.js'], ['GET', '/fonts/a.woff2'],
    ['GET', '/favicon.svg'], ['GET', '/sw.js'], ['GET', '/manifest.webmanifest'], ['GET', '/control-ui-config.json'],
    ['GET', '/api/users/0ef51984-a983-430b-8282-88762f780209/avatar'], ['GET', '/__openclaw__/assistant-media'],
    ['GET', '/__openclaw__/workspace-icon/agent:taco:main'], ['HEAD', '/assets/x.css'], ['POST', '/api/chat/media/outgoing'],
  ])('%s %s is the chat app', (m, p) => expect(guestHttpAllowed(m, p)).toBe(true));
  it.each([
    ['POST', '/tools/invoke'], ['GET', '/v1/models'], ['POST', '/v1/chat/completions'], ['POST', '/v1/responses'],
    ['POST', '/hooks/agent'], ['GET', '/sessions/agent:recipe:main/history'], ['GET', '/__openclaw__/canvas/x'],
    ['GET', '/__openclaw__/plugins/control-ui/x.js'], ['GET', '/api/artifacts/download/x'], ['GET', '/j/abc'],
    ['POST', '/'], ['DELETE', '/chat'], ['GET', '/assets/../../tools/invoke'], ['GET', '/assets/%2e%2e/x'], ['GET', '/secret.json'],
    ['GET', '/mcp'], ['POST', '/mcp'], ['GET', '/metrics'], ['GET', '/systems'], ['GET', '/settings'], ['GET', '/chat/x.json'],
  ])('%s %s is an operator surface, refused', (m, p) => expect(guestHttpAllowed(m, p)).toBe(false));
  // The path arrives decoded (%5c is already '\'); the gateway reads it with new URL().
  it.each([
    ['GET', '/assets/x\\..\\..\\sessions/agent:recipe:main/history'], ['GET', '/assets/..\\..\\metrics'],
    ['GET', '/assets\\..\\api/artifacts/download/x'], ['GET', '/assets/.\t./.\t./metrics'], ['GET', '/assets/x\n/../../metrics'],
    ['GET', '/assets/%2E%2e/metrics'], ['GET', '/assets/x#/../../metrics'], ['GET', '/chat?/../../metrics'],
    ['GET', '/assets/x\u0000y'], ['GET', '/assets/a b.js'],
    // A ';' (matrix parameters) or a literal '%' (sent as %25, decoded again by a router): HB-0055.
    ['GET', '/chat;/../metrics'], ['GET', '/assets/x;y.js'], ['GET', '/chat/%6detrics'], ['GET', '/__openclaw__/workspace-icon/a%3Ab'],
  ])('%s %j reads differently at the gateway, refused', (m, p) => expect(guestHttpAllowed(m, p)).toBe(false));
  it('what is forwarded is what was judged', () => {
    expect(guestHttpPath('GET', '/assets//index-x.js')).toBe('/assets/index-x.js');
    // Sent on as '//assets/…', the gateway would read 'assets' as a host and serve /sessions/….
    expect(guestHttpPath('GET', '//assets/sessions/agent:recipe:main/history')).toBe('/assets/sessions/agent:recipe:main/history');
    // Fastify hands the path on decoded: agent%3Ataco%3Amain arrives as this.
    expect(guestHttpPath('GET', '/__openclaw__/workspace-icon/agent:taco:main')).toBe('/__openclaw__/workspace-icon/agent:taco:main');
    expect(guestHttpPath('GET', '/assets/x\\..\\..\\metrics')).toBeUndefined();
  });
});

describe('what a guest may ask the gateway', () => {
  const req = (method: string, params: unknown = {}) => ({ type: 'req', id: 'r1', method, params });
  it.each(['connect', 'chat.send', 'chat.history', 'sessions.list', 'sessions.create', 'agent', 'models.list', 'question.list'])('%s: allowed', (m) => {
    expect(guestRequestVerdict(req(m, m === 'connect' ? { role: 'operator' } : {})).allow).toBe(true);
  });
  // Each of these answered a read/write guest with data or an action on 2026.9.6.
  it.each(['logs.tail', 'audit.list', 'audit.activity.list', 'audit.run.inspect', 'config.get', 'config.set', 'users.list',
    'users.mentionable', 'agents.files.get', 'agents.files.set', 'tools.invoke', 'send', 'message.action', 'cron.list', 'cron.add',
    'usage.cost', 'transcripts.list', 'system-presence', 'status', 'device.pair.approve', 'node.invoke', 'skills.library.mutate',
    'session.members.list', 'sessions.catalog.read', 'sessions.catalog.startTerminal', 'users.setRole', 'something.new'])('%s: refused', (m) => {
    const v = guestRequestVerdict(req(m));
    expect(v.allow).toBe(false);
    expect(v.id).toBe('r1');
  });
  it('connects as an operator only (a node is the owner\'s to pair)', () => {
    expect(guestRequestVerdict(req('connect', { role: 'node' })).allow).toBe(false);
    expect(guestRequestVerdict(req('connect', {})).allow).toBe(true);
  });
  it('anything that is not a request is refused', () => {
    expect(guestRequestVerdict({ type: 'event', event: 'x' }).allow).toBe(false);
    expect(guestRequestVerdict([1]).allow).toBe(false);
    expect(guestRequestVerdict(null).allow).toBe(false);
  });
  it('the list stays a chat list', () => {
    for (const m of GUEST_METHODS) expect(m).not.toMatch(/^(config|logs|audit|users\.(list|setRole|link)|cron|tools\.invoke|device|node|exec|plugins)/);
  });
});

describe('other people are taken out of what the gateway tells a guest', () => {
  const me = { mode: 'webchat', host: 'chat', ts: 7, user: { email: GUEST.toUpperCase(), name: 'me' }, ip: '192.0.2.1' };
  const them = { mode: 'webchat', user: { email: OWNER, name: 'Owner' }, ip: '192.0.2.2' };
  const gw = { mode: 'gateway', reason: 'self', host: 'x', extra: { peer: GUEST } };
  const guestDisplay = { mode: 'webchat', host: 'chat', ts: 7, user: { id: 'self', name: 'me' } };
  const gatewayDisplay = { mode: 'gateway', reason: 'self', host: 'x' };
  const health = { ok: true, agents: [{ agentId: 'recipe', sessions: { count: 3, recent: [{ key: 'agent:recipe:main' }] } }] };

  it('the hello: presence down to the gateway and themselves, no recent sessions', () => {
    const out = scrubForGuest({ type: 'res', id: 'c', ok: true, payload: { type: 'hello-ok', snapshot: { presence: [gw, me, them], health } } }, GUEST, new GuestReplies()) as any;
    expect(out.payload.snapshot.presence).toEqual([gatewayDisplay, guestDisplay]);
    expect(out.payload.snapshot.health.agents[0].sessions.recent).toEqual([]);
    expect(JSON.stringify(out)).not.toContain('agent:recipe:main');
  });
  it('presence and health events, and the reply to their own health call', () => {
    const presence = (payload: unknown) => (scrubForGuest({ type: 'event', event: 'presence', payload }, GUEST, new GuestReplies()) as any).payload;
    expect(presence([them, me])).toEqual([guestDisplay]);
    expect(presence({ presence: [them, me], debug: OWNER })).toEqual({ presence: [guestDisplay] });
    expect(presence({ presence: { email: GUEST } })).toEqual({ presence: [] });
    expect(JSON.stringify(scrubForGuest({ type: 'event', event: 'health', payload: health }, GUEST, new GuestReplies()))).not.toContain('agent:recipe:main');
    const ids = new GuestReplies();
    const sent = ids.track('h9', 'health');
    const reply = scrubForGuest({ type: 'res', id: sent, ok: true, payload: health }, GUEST, ids) as any;
    expect(JSON.stringify(reply)).not.toContain('agent:recipe:main');
    expect(reply.id).toBe('h9'); // their own id back
    expect(ids.size).toBe(0);
  });
  it('anything else passes untouched', () => {
    expect(scrubForGuest({ type: 'event', event: 'chat', payload: { text: 'hi' } }, GUEST, new GuestReplies())).toBeUndefined();
    expect(scrubForGuest({ type: 'res', id: 'x', ok: true, payload: { sessions: [] } }, GUEST, new GuestReplies())).toBeUndefined();
  });
});

describe('WebSocket frames', () => {
  it('streams owner data across chunk boundaries and replaces only the gateway close', async () => {
    const data = encodeFrame(0x2, Buffer.alloc(70_000, 0x88), false);
    const ping = encodeFrame(0x9, Buffer.from('alive'), false);
    const reason = Buffer.from('  refused ' + OWNER);
    reason.writeUInt16BE(1008);
    const close = encodeFrame(0x8, reason, false);
    async function* gateway() {
      yield data.subarray(0, 1);
      yield data.subarray(1, 65_536);
      yield Buffer.concat([data.subarray(65_536), ping, close.subarray(0, 3)]);
      yield Buffer.concat([close.subarray(3), ping]);
    }
    const stream = ownerGatewayFrames(gateway());
    const first = (await stream.next()).value as Buffer;
    expect(first).toEqual(data.subarray(0, 10));
    const payload = (await stream.next()).value as Buffer;
    expect(payload.buffer).toBe(data.buffer);
    expect(payload.byteOffset).toBe(data.byteOffset + 10);
    expect(payload.length).toBe(65_536 - 10);
    const rest: Buffer[] = [];
    for await (const part of stream) rest.push(part);
    const frames = new FrameReader(1 << 20).push(Buffer.concat([first, payload, ...rest]));
    expect(frames.map(f => f.opcode)).toEqual([2, 9, 8]);
    expect(frames[0]!.raw.equals(data)).toBe(true);
    expect(frames[1]!.raw).toEqual(ping);
    expect(frames[2]!.payload.readUInt16BE()).toBe(1008);
    expect(frames[2]!.payload.subarray(2).toString()).toBe('Gateway closed the connection');
  });

  it.each([false, true])('masks owner text across messages and reconnects (compression %s)', async compressed => {
    const row = { mode: 'webchat', user: { email: OWNER, id: 'profile-id', name: 'Pat' } };
    const roster = [{ mode: 'gateway' }, row, { user: { email: GUEST, name: 'Robin' } }];
    const messages = [
      { type: 'res', id: 'connect', ok: true, payload: { type: 'hello-ok', snapshot: { presence: roster } } },
      { type: 'event', event: 'presence', seq: 2, stateVersion: { presence: 4, health: 1 }, payload: { presence: roster } },
      { type: 'event', event: 'presence', seq: 3, stateVersion: { presence: 5, health: 1 }, payload: { debug: OWNER } },
      { type: 'res', id: 'failed', ok: false, error: { message: 'refused ' + OWNER, detail: GUEST } },
      { type: 'res', id: 'admin', ok: true, payload: { allowUsers: [OWNER, GUEST], identityScopes: { [OWNER]: ['operator.admin'] } } },
    ];
    for (const code of [4001, undefined]) {
      async function* gateway() {
        let dictionary = Buffer.alloc(0);
        for (const message of messages) {
          const data = Buffer.from(JSON.stringify(message));
          const encoded = compressed ? deflateRawSync(data, { dictionary, finishFlush: constants.Z_SYNC_FLUSH }).subarray(0, -4) : data;
          dictionary = Buffer.concat([dictionary, data]);
          const split = Math.floor(encoded.length / 2);
          const first = encodeFrame(1, encoded.subarray(0, split), false);
          first[0] = compressed ? 0x41 : 0x01;
          yield first.subarray(0, 1);
          yield Buffer.concat([first.subarray(1), encodeFrame(0, encoded.subarray(split), false)]);
        }
        const reason = Buffer.from('  ' + GUEST);
        if (code) reason.writeUInt16BE(code);
        yield encodeFrame(8, code ? reason : Buffer.alloc(0), false);
      }
      const chunks = [];
      for await (const chunk of ownerGatewayFrames(gateway(), compressed ? 'permessage-deflate' : undefined)) chunks.push(chunk);
      const frames = new FrameReader(8192).push(Buffer.concat(chunks));
      expect(frames.slice(0, -1).map(f => JSON.parse(f.payload.toString()))).toEqual(
        messages.map(m => m.id === 'admin' ? m : JSON.parse(JSON.stringify(m).replaceAll(OWNER, '<redacted>').replaceAll(GUEST, '<redacted>'))));
      expect(frames.at(-1)!.payload).toEqual(code ? Buffer.concat([Buffer.from([15, 161]), Buffer.from('Gateway closed the connection')]) : Buffer.alloc(0));
    }
  });

  it.each([false, true])('preserves the reassembled config.get reply bytes for the owner editor (compressed %s)', async compressed => {
    const editable = Buffer.from(`{ "type":"res", "id":"config.get", "ok":true, "payload": { "revision":9007199254740993, "allowUsers":["${OWNER}"] } }\n`);
    async function* gateway() {
      const data = compressed ? deflateRawSync(editable, { finishFlush: constants.Z_SYNC_FLUSH }).subarray(0, -4) : editable;
      const first = encodeFrame(1, data.subarray(0, 30), false);
      first[0] = compressed ? 0x41 : 1;
      yield first;
      yield encodeFrame(0, data.subarray(30), false);
    }
    const reader = new FrameReader(4096);
    const payload = [];
    for await (const chunk of ownerGatewayFrames(gateway(), compressed ? 'permessage-deflate' : undefined)) {
      for (const frame of reader.push(chunk)) payload.push(frame.payload);
    }
    expect(Buffer.concat(payload)).toEqual(editable);
  });

  it('round-trips masked and unmasked frames of every length form, split anywhere', () => {
    for (const len of [0, 5, 125, 126, 1000, 65535, 65536, 200_000]) {
      for (const mask of [true, false]) {
        const payload = Buffer.alloc(len, 7);
        const wire = encodeFrame(0x1, payload, mask);
        const r = new FrameReader(1 << 20);
        const got = [...r.push(wire.subarray(0, 3)), ...r.push(wire.subarray(3, 11)), ...r.push(wire.subarray(11))];
        expect(got).toHaveLength(1);
        expect(got[0]!.masked).toBe(mask);
        expect(got[0]!.payload.equals(payload)).toBe(true);
        expect(got[0]!.raw.equals(wire)).toBe(true);
      }
    }
  });
  it('refuses a frame over the cap before reading it', () => {
    const r = new FrameReader(1000);
    expect(() => r.push(encodeFrame(0x1, Buffer.alloc(2000), true).subarray(0, 12))).toThrow(/too large/);
  });
});

/** An in-memory socket: what it is sent is kept; `feed` delivers bytes as if from the other side. */
function fakeSocket() {
  const sent: Buffer[] = [];
  const s = new Duplex({ read() {}, write(chunk, _e, cb) { sent.push(Buffer.from(chunk)); cb(); } });
  return { s, sent, feed: (b: Buffer) => s.push(b) };
}
const texts = (bufs: Buffer[]) => { const r = new FrameReader(1 << 24); return bufs.flatMap((b) => r.push(b)).filter((f) => f.opcode === 1).map((f) => JSON.parse(f.payload.toString())); };
const tick = () => new Promise((r) => setImmediate(r));

describe('a guest socket, spliced', () => {
  it('forwards an allowed request as sent, answers a refused one itself, and never forwards it', async () => {
    const browser = fakeSocket(), gateway = fakeSocket();
    const refused: string[] = [];
    spliceGuest(browser.s, gateway.s, { identity: GUEST, onRefused: (m) => refused.push(String(m)) });
    const ok = encodeFrame(0x1, Buffer.from(JSON.stringify({ type: 'req', id: '1', method: 'chat.send', params: { message: 'hi' } })), true);
    browser.feed(ok);
    browser.feed(encodeFrame(0x1, Buffer.from(JSON.stringify({ type: 'req', id: '2', method: 'logs.tail', params: {} })), true));
    await tick();
    expect(Buffer.concat(gateway.sent).equals(ok)).toBe(true); // byte for byte, mask and all
    const answers = texts(browser.sent);
    expect(answers).toEqual([expect.objectContaining({ type: 'res', id: '2', ok: false, error: expect.objectContaining({ code: 'FORBIDDEN' }) })]);
    expect(refused).toEqual(['logs.tail']);
  });

  it('uses the masked method in a guest refusal and its journal callback', async () => {
    const browser = fakeSocket(), gateway = fakeSocket();
    const names: Array<string | undefined> = [];
    spliceGuest(browser.s, gateway.s, { identity: GUEST, onRefused: name => names.push(name) });
    for (const name of [GUEST, encodeURIComponent(GUEST)]) {
      const message = { type: 'req', id: 'garden', method: 'garden.' + name };
      browser.feed(encodeFrame(1, Buffer.from(JSON.stringify(message)), true));
      await tick();
      expect(texts(browser.sent).at(-1)).toMatchObject({ id: 'garden', ok: false, error: { code: 'FORBIDDEN',
        message: expect.stringContaining('"garden.<redacted>" is not available to guests') } });
      expect(names.at(-1)).toBe('garden.<redacted>');
    }
    expect(gateway.sent).toEqual([]);
  });

  it('a request split over frames is judged whole', async () => {
    const browser = fakeSocket(), gateway = fakeSocket();
    spliceGuest(browser.s, gateway.s, { identity: GUEST });
    const body = Buffer.from(JSON.stringify({ type: 'req', id: '3', method: 'config.get', params: {} }));
    const first = encodeFrame(0x1, body.subarray(0, 10), true); first[0] = first[0]! & 0x7f; // not FIN
    const rest = encodeFrame(0x0, body.subarray(10), true);
    browser.feed(first); await tick();
    expect(gateway.sent).toEqual([]);
    browser.feed(rest); await tick();
    expect(gateway.sent).toEqual([]);
    expect(texts(browser.sent)[0]).toMatchObject({ id: '3', ok: false });
  });

  it("scrubs the gateway's hello on the way back", async () => {
    const browser = fakeSocket(), gateway = fakeSocket();
    spliceGuest(browser.s, gateway.s, { identity: GUEST });
    const hello = { type: 'res', id: 'c', ok: true, payload: { type: 'hello-ok', snapshot: { presence: [{ mode: 'webchat', user: { email: OWNER } }], health: { agents: [{ sessions: { recent: [{ key: 'agent:t:main' }] } }] } } } };
    gateway.feed(encodeFrame(0x1, Buffer.from(JSON.stringify(hello)), false));
    await tick();
    const [got] = texts(browser.sent);
    expect(got.payload.snapshot.presence).toEqual([]);
    expect(JSON.stringify(got)).not.toContain(OWNER);
    expect(JSON.stringify(got)).not.toContain('agent:t:main');
  });

  it('masks the live presence envelope and keeps sequenced updates through an unfamiliar payload', async () => {
    const browser = fakeSocket(), gateway = fakeSocket();
    spliceGuest(browser.s, gateway.s, { identity: GUEST });
    const instanceId = 'fixture-browser';
    browser.feed(encodeFrame(1, Buffer.from(JSON.stringify({ type: 'req', id: 'c', method: 'connect',
      params: { role: 'operator', client: { instanceId } } })), true));
    await tick();
    const client = texts(gateway.sent)[0].params.client;
    const row = { mode: 'webchat', instanceId, host: 'chat ' + OWNER, user: { email: GUEST, name: 'Pat' } };
    const display = { mode: 'webchat', instanceId, host: 'chat <redacted>', user: { id: 'self', name: 'Pat' } };
    const stateVersion = { presence: 3, health: 1 };
    const chat = { type: 'event', seq: 12, event: 'chat', payload: { text: 'still open' } };
    for (const frame of [
      { type: 'res', id: 'c', ok: true, payload: { type: 'hello-ok', snapshot: { label: OWNER.toUpperCase(), presence: [row] } } },
      { type: 'event', event: 'presence', seq: 10, stateVersion: { presence: 2, health: 1 }, source: GUEST, payload: { presence: [row] } },
      { type: 'event', event: 'presence', seq: 11, stateVersion, payload: { debug: GUEST } },
      chat,
    ]) gateway.feed(encodeFrame(1, Buffer.from(JSON.stringify(frame)), false));
    await tick();
    const received = texts(browser.sent);
    for (const rows of [received[0].payload.snapshot.presence, received[1].payload.presence]) {
      expect(rows.find((r: { instanceId?: string }) => r.instanceId === client.instanceId)?.user.name).toBe('Pat');
    }
    expect(received).toEqual([
      { type: 'res', id: 'c', ok: true, payload: { type: 'hello-ok', snapshot: { label: '<redacted>', presence: [display] } } },
      { type: 'event', event: 'presence', seq: 10, stateVersion: { presence: 2, health: 1 }, source: '<redacted>', payload: { presence: [display] } },
      { type: 'event', event: 'presence', seq: 11, stateVersion, payload: { presence: [] } },
      chat,
    ]);
  });

  it('keeps the startup retry flag and delay in a guest connect refusal', async () => {
    const browser = fakeSocket(), gateway = fakeSocket();
    spliceGuest(browser.s, gateway.s, { identity: GUEST });
    const error = { code: 'UNAVAILABLE', message: 'gateway starting for ' + GUEST, retryable: true, retryAfterMs: 1500, details: { reason: 'startup-sidecars' } };
    const reply = { type: 'res', id: 'connect', ok: false, error };
    gateway.feed(encodeFrame(1, Buffer.from(JSON.stringify(reply)), false));
    await tick();
    expect(texts(browser.sent)).toEqual([{ ...reply, error: { ...error, message: 'gateway starting for <redacted>' } }]);
  });

  it('preserves a guest connect refusal, its close, and the self profile after reconnect', async () => {
    const connect = () => {
      const browser = fakeSocket(), gateway = fakeSocket();
      spliceGuest(browser.s, gateway.s, { identity: GUEST });
      return { browser, gateway, send: (frame: unknown) => gateway.feed(encodeFrame(1, Buffer.from(JSON.stringify(frame)), false)) };
    };
    const first = connect();
    const details = { code: 'PAIRING_REQUIRED', requestId: 'fixture-pair' };
    first.send({ type: 'res', id: 'connect-1', ok: false, error: { code: 'UNAVAILABLE', message: 'pair ' + GUEST, details } });
    const reason = Buffer.from('  refused ' + GUEST);
    reason.writeUInt16BE(4001);
    first.gateway.feed(encodeFrame(8, reason, false));
    await tick();
    expect(texts(first.browser.sent)).toEqual([{ type: 'res', id: 'connect-1', ok: false,
      error: { code: 'UNAVAILABLE', message: 'pair <redacted>', details } }]);
    const close = new FrameReader(4096).push(Buffer.concat(first.browser.sent)).at(-1)!;
    expect([close.opcode, close.payload.readUInt16BE(), close.payload.subarray(2).toString()]).toEqual([8, 4001, 'Gateway closed the connection']);
    const next = connect();
    for (const [id, method] of [['connect-2', 'connect'], ['profile', 'users.self']]) {
      next.browser.feed(encodeFrame(1, Buffer.from(JSON.stringify({ type: 'req', id, method, params: {} })), true));
    }
    await tick();
    expect(texts(next.gateway.sent).map(m => m.id)).toEqual(['connect-2', 'profile']);
    next.send({ type: 'res', id: 'connect-2', ok: true, payload: { type: 'hello-ok' } });
    next.send({ type: 'res', id: 'profile', ok: true, payload: { profile: { name: 'Pat', emails: [GUEST] } } });
    await tick();
    expect(texts(next.browser.sent)).toEqual([
      { type: 'res', id: 'connect-2', ok: true, payload: { type: 'hello-ok' } },
      { type: 'res', id: 'profile', ok: true, payload: { profile: { name: 'Pat', emails: ['<redacted>'] } } },
    ]);
  });

  it('ends the connection on anything but masked JSON text from the browser', async () => {
    for (const bad of [
      encodeFrame(0x1, Buffer.from('{"type":"req","id":"1","method":"chat.send"}'), false), // unmasked
      encodeFrame(0x2, Buffer.from([1, 2, 3]), true), // binary
      encodeFrame(0x1, Buffer.from('not json'), true),
    ]) {
      const browser = fakeSocket(), gateway = fakeSocket();
      spliceGuest(browser.s, gateway.s, { identity: GUEST });
      browser.feed(bad);
      await tick();
      const closes = new FrameReader(1 << 20).push(Buffer.concat(browser.sent)).filter((f) => f.opcode === 0x8);
      expect(closes.length).toBe(1);
      expect(closes[0]!.payload.readUInt16BE(0)).toBe(1008);
      // Nothing of it reached the gateway but the close.
      expect(new FrameReader(1 << 20).push(Buffer.concat(gateway.sent)).every((f) => f.opcode === 0x8)).toBe(true);
    }
  });

  /**
   * Each frame a guest's console refuses, by what both sides are told: the
   * browser's faults close with 1008 and "refused: …", the agent's with 1011
   * and "gateway: …" (the reasons docs/troubleshooting.md lists). Nothing of
   * the frame refused reaches the other side, only the close. Written for
   * HB-0645, so a change of how frames are read keeps each one.
   */
  it('each frame it refuses closes both sides with its code and reason, and none of it is passed on', async () => {
    const req = (id: string) => Buffer.from(JSON.stringify({ type: 'req', id, method: 'chat.history', params: {} }));
    const part = (opcode: number, payload: Buffer, mask: boolean) => { const f = encodeFrame(opcode, payload, mask); f[0] = f[0]! & 0x7f; return f; };
    const rsv = (f: Buffer) => { f[0] = f[0]! | 0x20; return f; };
    const cases: Array<[string, 'browser' | 'gateway', Buffer[], number, string]> = [
      ['unmasked', 'browser', [encodeFrame(0x1, req('1'), false)], 1008, 'refused: unmasked client frame'],
      ['masked', 'gateway', [encodeFrame(0x1, Buffer.from('{}'), true)], 1011, 'gateway: masked server frame'],
      ['an extension bit', 'browser', [rsv(encodeFrame(0x1, req('1'), true))], 1008, 'refused: unexpected extension bits'],
      ['an extension bit', 'gateway', [rsv(encodeFrame(0x1, Buffer.from('{}'), false))], 1011, 'gateway: unexpected extension bits'],
      ['a continuation with no message begun', 'browser', [encodeFrame(0x0, req('1'), true)], 1008, 'refused: continuation without a start'],
      ['a continuation with no message begun', 'gateway', [encodeFrame(0x0, Buffer.from('{}'), false)], 1011, 'gateway: continuation without a start'],
      ['a new message inside one not finished', 'browser', [part(0x1, Buffer.from('{'), true), encodeFrame(0x1, req('1'), true)], 1008, 'refused: interleaved message'],
      ['a new message inside one not finished', 'gateway', [part(0x1, Buffer.from('{'), false), encodeFrame(0x1, Buffer.from('{}'), false)], 1011, 'gateway: interleaved message'],
      ['one frame over the largest message', 'browser', [encodeFrame(0x1, Buffer.alloc(1100, 0x20), true).subarray(0, 12)], 1008, 'refused: frame too large'],
      ['one frame over the largest message', 'gateway', [encodeFrame(0x1, Buffer.alloc(1100, 0x20), false).subarray(0, 12)], 1011, 'gateway: frame too large'],
      ['frames each under the largest message, together over it', 'browser', [part(0x1, Buffer.alloc(600, 0x20), true), encodeFrame(0x0, Buffer.alloc(600, 0x20), true)], 1008, 'refused: message too large'],
      ['frames each under the largest message, together over it', 'gateway', [part(0x1, Buffer.alloc(600, 0x20), false), encodeFrame(0x0, Buffer.alloc(600, 0x20), false)], 1011, 'gateway: message too large'],
      ['a binary message', 'browser', [encodeFrame(0x2, req('1'), true)], 1008, 'refused: binary message'],
    ];
    for (const [what, from, wire, code, reason] of cases) {
      const browser = fakeSocket(), gateway = fakeSocket();
      spliceGuest(browser.s, gateway.s, { identity: GUEST, maxMessage: 1024 });
      for (const b of wire) (from === 'browser' ? browser : gateway).feed(b);
      await tick();
      for (const [to, side] of [['browser', browser], ['gateway', gateway]] as const) {
        const got = new FrameReader(1 << 20).push(Buffer.concat(side.sent));
        expect(got.map((f) => f.opcode), `${what} from the ${from}: all the ${to} gets is the close`).toEqual([0x8]);
        expect({ code: got[0]!.payload.readUInt16BE(0), reason: got[0]!.payload.subarray(2).toString() }, `${what} from the ${from}, as the ${to} is told`).toEqual({ code, reason });
      }
    }
  });

  it('control frames pass straight through', async () => {
    const browser = fakeSocket(), gateway = fakeSocket();
    spliceGuest(browser.s, gateway.s, { identity: GUEST });
    const ping = encodeFrame(0x9, Buffer.from('p'), true);
    browser.feed(ping); await tick();
    expect(Buffer.concat(gateway.sent).equals(ping)).toBe(true);
  });
});

describe('the guest hello advertises only what a guest may use (2026-09-30)', () => {
  it('drops methods like sessions.github.options, so the chat hides Publish PR instead of erroring', async () => {
    const { scrubForGuest, GUEST_METHODS } = await import('../src/api/console/consoleProxy.js');
    const allowed = [...GUEST_METHODS][0]!;
    const hello = { type: 'res', id: 'c', ok: true, payload: { type: 'hello-ok', features: { methods: [allowed, 'sessions.github.options', 'cron.list', 'config.get'], events: ['chat'] } } };
    const out = scrubForGuest(hello, GUEST, new GuestReplies()) as any;
    expect(out.payload.features.methods).toEqual([allowed]);
    expect(out.payload.features.events).toEqual(['chat']);
  });
});

describe("what a guest's Control UI is told (2026-09-30)", () => {
  const scope = { agentId: 'recipe', sessionKey: 'agent:recipe:guest:0123456789abcdef' };
  const list = {
    defaultId: 'main', mainKey: 'main', scope: 'per-sender',
    agents: [
      { id: 'main', defaultPermissionMode: 'full', workspace: '/w/main' },
      { id: 'recipe', name: 'recipe', defaultPermissionMode: 'full', workspace: '/w/recipe' },
    ],
  };

  it('agents.list: only their agent, their conversation as its main one, no permission mode to call "Full Access"', async () => {
    const { guestAgentsList } = await import('../src/api/console/consoleProxy.js');
    const out = guestAgentsList(list, scope) as any;
    expect(out.agents).toEqual([{ id: 'recipe', name: 'recipe', workspace: '/w/recipe' }]);
    expect(out.defaultId).toBe('recipe');
    expect(out.mainKey).toBe('guest:0123456789abcdef');
    expect(JSON.stringify(out)).not.toContain('defaultPermissionMode');
    expect(list.agents[0]!.defaultPermissionMode).toBe('full'); // the original is not touched
    // Not knowing their agent: the list stays whole, the mode still goes.
    const unscoped = guestAgentsList(list) as any;
    expect(unscoped.agents.map((a: any) => a.id)).toEqual(['main', 'recipe']);
    expect(unscoped.defaultId).toBe('main');
    expect(JSON.stringify(unscoped)).not.toContain('defaultPermissionMode');
    expect(guestAgentsList('nope', scope)).toBe('nope');
  });

  it('never exposes another agent when the scoped agent is absent from the gateway roster', async () => {
    const { guestAgentsList } = await import('../src/api/console/consoleProxy.js');
    const out = guestAgentsList({ defaultId: 'other-agent', mainKey: 'owner-main', agents: [
      { id: 'other-agent', name: 'Private agent name', workspace: '/private/workspace', defaultPermissionMode: 'full' },
    ] }, scope) as any;
    expect(out).toEqual({ defaultId: scope.agentId, mainKey: 'guest:0123456789abcdef', agents: [] });
    expect(JSON.stringify(out)).not.toMatch(/other-agent|Private|private|owner-main/);
  });

  it("the hello's session defaults: their agent and their conversation", async () => {
    const { guestSessionDefaults } = await import('../src/api/console/consoleProxy.js');
    const d = { defaultAgentId: 'main', mainKey: 'main', mainSessionKey: 'agent:main:main', scope: 'per-sender' };
    expect(guestSessionDefaults(d, scope)).toEqual({ defaultAgentId: 'recipe', mainKey: 'guest:0123456789abcdef', mainSessionKey: scope.sessionKey, scope: 'per-sender' });
    expect(guestSessionDefaults(d, {})).toBe(d);
  });

  it('the spliced socket rewrites the reply to their own agents.list (and only that reply), and the hello', async () => {
    const browser = fakeSocket(), gateway = fakeSocket();
    spliceGuest(browser.s, gateway.s, { identity: GUEST, scope });
    gateway.feed(encodeFrame(0x1, Buffer.from(JSON.stringify({ type: 'res', id: 'c', ok: true, payload: { type: 'hello-ok', snapshot: { sessionDefaults: { defaultAgentId: 'main', mainKey: 'main', mainSessionKey: 'agent:main:main' } } } })), false));
    browser.feed(encodeFrame(0x1, Buffer.from(JSON.stringify({ type: 'req', id: 'a1', method: 'agents.list', params: {} })), true));
    await tick();
    const [asked] = texts(gateway.sent);
    expect(asked).toMatchObject({ type: 'req', method: 'agents.list', params: {} });
    expect(asked.id).not.toBe('a1'); // sent under the proxy's own id (HB-0592)
    gateway.feed(encodeFrame(0x1, Buffer.from(JSON.stringify({ type: 'res', id: asked.id, ok: true, payload: list })), false));
    // The same reply again: nobody is waiting for it, so it is not passed on.
    gateway.feed(encodeFrame(0x1, Buffer.from(JSON.stringify({ type: 'res', id: asked.id, ok: true, payload: list })), false));
    // A reply under the guest's own id, unasked: nothing of theirs waits under it; it passes as it came.
    gateway.feed(encodeFrame(0x1, Buffer.from(JSON.stringify({ type: 'res', id: 'a1', ok: true, payload: list })), false));
    await tick();
    const [hello, mine, unasked, ...rest] = texts(browser.sent);
    expect(hello.payload.snapshot.sessionDefaults).toMatchObject({ defaultAgentId: 'recipe', mainSessionKey: scope.sessionKey });
    expect(mine.id).toBe('a1');
    expect(mine.payload.agents.map((a: any) => a.id)).toEqual(['recipe']);
    expect(JSON.stringify(mine)).not.toContain('defaultPermissionMode');
    expect(unasked.payload.agents).toHaveLength(2);
    expect(rest).toEqual([]);
  });

  it('control-ui-config.json: no community invite; the terminal flag is left alone (the app reloads itself when it differs from the page)', async () => {
    const { consoleBootstrapConfig } = await import('../src/api/console/consoleProxy.js');
    const out = consoleBootstrapConfig(JSON.stringify({ basePath: '', communityInvite: true, terminalEnabled: true, cliAgentsEnabled: true }), true);
    expect(out).toEqual({ basePath: '', communityInvite: false, terminalEnabled: true, cliAgentsEnabled: true });
    for (const guest of [true, false]) {
      expect(consoleBootstrapConfig('{"terminalEnabled":false,"embedSandbox":"trusted"}', guest)?.embedSandbox).toBe('scripts');
      for (const body of [{}, { error: 'starting' }, { error: 'starting', terminalEnabled: false },
        { terminalEnabled: 'false' }, { terminalEnabled: null }, { terminalEnabled: 1 },
        { terminalEnabled: true, basePath: [] }, { terminalEnabled: true, embedSandbox: {} }]) {
        expect(consoleBootstrapConfig(JSON.stringify(body), guest)).toBeUndefined();
      }
    }
    expect(consoleBootstrapConfig('not json', true)).toBeUndefined();
    expect(consoleBootstrapConfig('[1]', true)).toBeUndefined();
  });

  it('trims environment labels to the configured rules for both console roles', async () => {
    const { consoleBootstrapConfig } = await import('../src/api/console/consoleProxy.js');
    for (const guest of [false, true]) {
      const environment = (label: string, color = 'blue') =>
        consoleBootstrapConfig(JSON.stringify({ terminalEnabled: true, environment: { label, color } }), guest)?.environment;
      const valid = '<Desk & "Lamp">';
      expect(environment('  ' + valid + '  ')).toEqual({ label: valid, color: 'blue' });
      const boundary = '🌱'.repeat(12);
      expect(environment(boundary)).toEqual({ label: boundary, color: 'blue' });
      for (const label of ['', '   ', boundary + 'a', 'a\u202eb', 'a\u2066b', 'a\u200eb', 'a\u0000b', 'a\nb', 'a\u2028b']) {
        expect(environment(label)).toBeUndefined();
      }
      expect(environment('Desk', 'unknown')).toBeUndefined();
    }
  });

  it("the guest's document loads the view script before any of the app's own scripts", async () => {
    const { withGuestView, GUEST_VIEW_SCRIPT_PATH } = await import('../src/api/console/consoleProxy.js');
    const html = '<html><head><meta charset="UTF-8" /><script>theme()</script><script type="module" src="/p/ui/assets/app.js"></script></head><body></body></html>';
    const out = withGuestView(html, '/p/ui/');
    const tag = `<script src="/p/ui${GUEST_VIEW_SCRIPT_PATH}"></script>`;
    expect(out.indexOf(tag)).toBeGreaterThan(-1);
    expect(out.indexOf(tag)).toBeLessThan(out.indexOf('<script>theme()'));
    expect(withGuestView('<html><head></head></html>', '/p/ui')).toContain(`${tag}\n</head>`);
    const inert = '<!-- example <script> -->\n<template><script>sample()</script></template>';
    const active = '<script src="/bundle.js"></script>';
    expect(withGuestView(`<!doctype html><head>${inert}${active}</head>`, '/p/ui'))
      .toBe(`<!doctype html><head>${inert}${tag}\n${active}</head>`);
    expect(withGuestView('<!doctype html><html><body>Ready</body></html>', '/p/ui').startsWith('<!doctype html>')).toBe(true);
  });

  it('the view script prunes the sidebar to what a guest can open — and keeps their pinned conversations', async () => {
    const { GUEST_VIEW_SCRIPT, GUEST_SIDEBAR_ROUTES } = await import('../src/api/console/consoleProxy.js');
    const vm = await import('node:vm');
    const run = (stored: Record<string, string>, pathname = '/v1/agents/a1/console-ui/chat') => {
      const store = new Map(Object.entries(stored));
      const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
      vm.runInNewContext(GUEST_VIEW_SCRIPT, { localStorage, location: { pathname, protocol: 'http:', host: 'box:8080' }, JSON });
      return store;
    };
    const key = 'openclaw.control.settings.v1:ws://box:8080/v1/agents/a1/console-ui';
    // First visit: the default pins never appear.
    const fresh = run({});
    expect(JSON.parse(fresh.get(key)!)).toEqual({ gatewayUrl: 'ws://box:8080/v1/agents/a1/console-ui', sidebarEntries: [] });
    // A browser that already had the default: owner pages go, their own things stay, the rest of the settings too.
    const had = run({ [key]: JSON.stringify({ gatewayUrl: 'ws://box:8080/v1/agents/a1/console-ui', theme: 'claw', sidebarEntries: ['route:agents-home', 'route:dashboards', 'route:cron', 'plugin:x/y', 'route:sessions', 'session:agent:recipe:guest:1'] }) });
    expect(JSON.parse(had.get(key)!)).toEqual({ gatewayUrl: 'ws://box:8080/v1/agents/a1/console-ui', theme: 'claw', sidebarEntries: [...GUEST_SIDEBAR_ROUTES, 'session:agent:recipe:guest:1'] });
    // Nothing to prune: not rewritten. Not a console page: nothing done. Broken storage: no throw.
    const clean = JSON.stringify({ sidebarEntries: ['route:sessions'] });
    expect(run({ [key]: clean }).get(key)).toBe(clean);
    expect(run({}, '/elsewhere').size).toBe(0);
    const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    expect(() => vm.runInNewContext(GUEST_VIEW_SCRIPT, { localStorage: blocked, location: { pathname: '/v1/agents/a1/console-ui/', protocol: 'https:', host: 'h' }, JSON })).not.toThrow();
  });
});
