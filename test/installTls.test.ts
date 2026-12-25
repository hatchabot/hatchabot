/**
 * HB-1375: setup saves https://<bind or localhost>:<port> for the CLI when
 * Hatchabot serves TLS itself, but a plain fetch trusts only Node's bundled
 * authorities and checks the name, so a self-signed or mkcert certificate, or
 * one naming the machine's real name, failed every command. The CLI now
 * trusts the install's own certificate at its own address, pinned to it.
 * Certificates are made here with openssl for made-up names; the servers
 * listen on loopback only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type Server } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { fixtureShell, systemTool } from './helpers/scriptEnv.js';
import { join } from 'node:path';
import { installFetch, installTlsSettings, ownTls, pinnedFetch, UnusablePinError, zonedTarget } from '../src/config/installTls.js';
import { zonedTarget as doctorsZonedTarget } from '../src/doctor.js';
import { noAnswer } from '../src/cli.js';

/**
 * A request to port 1 (nothing of the test's there) never leaves this
 * process: its connection is refused here, as a port with nothing on it
 * refuses, so no test sends to a port it does not own (HB-1915 review, 17).
 * Each such request is counted.
 */
const refusedHere = vi.hoisted(() => ({ count: 0 }));
vi.mock('node:http', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:http')>();
  const { Socket } = await import('node:net');
  const refusing = () => Object.assign(new real.Agent(), {
    createConnection: () => {
      const socket = new Socket();
      process.nextTick(() => socket.destroy(Object.assign(new Error('connect ECONNREFUSED ::1:1'), { code: 'ECONNREFUSED', errno: -111, syscall: 'connect', address: '::1', port: 1 })));
      return socket;
    },
  });
  const request = ((...args: unknown[]) => {
    const url = typeof args[0] === 'string' || args[0] instanceof URL ? new URL(String(args[0])) : undefined;
    const options = args.find((a): a is Record<string, unknown> => typeof a === 'object' && a !== null && !(a instanceof URL));
    if (Number(options?.port ?? url?.port) === 1 && options) {
      refusedHere.count++;
      options.agent = refusing();
    }
    return (real.request as (...a: unknown[]) => unknown)(...args);
  }) as typeof real.request;
  return { ...real, request, default: { ...real, request } };
});

const dir = mkdtempSync(join(tmpdir(), 'hb-install-tls-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const shell = fixtureShell(dir, []);
const ssl = (...args: string[]) => execFileSync(systemTool('openssl'), args, { ...shell, stdio: 'ignore' });
const haveOpenssl = (() => { try { ssl('version'); return true; } catch { return false; } })();
/** A self-signed certificate for `san`. */
function selfSigned(name: string, san: string) {
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', `${name}.key`, '-out', `${name}.pem`, '-subj', `/CN=${name}`, '-addext', `subjectAltName=${san}`);
  return { key: join(dir, `${name}.key`), cert: join(dir, `${name}.pem`) };
}
/** A certificate a local authority signed, as mkcert makes one: the file holds it, not the authority. */
function localCaSigned(name: string, san: string) {
  ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', `${name}-ca.key`, '-out', `${name}-ca.pem`, '-subj', `/CN=${name} made-up local CA`,
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign');
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
  writeFileSync(join(dir, `${name}.ext`), `subjectAltName=${san}\nbasicConstraints=CA:FALSE\n`);
  ssl('x509', '-req', '-in', `${name}.csr`, '-CA', `${name}-ca.pem`, '-CAkey', `${name}-ca.key`, '-CAcreateserial', '-days', '1', '-out', `${name}.pem`, '-extfile', `${name}.ext`);
  return { key: join(dir, `${name}.key`), cert: join(dir, `${name}.pem`) };
}

/** A certificate for `san` that `ca` (a key and certificate) signed. */
function signedBy(name: string, san: string, ca: { key: string; cert: string }) {
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${name}`);
  writeFileSync(join(dir, `${name}.ext`), `subjectAltName=${san}\nbasicConstraints=CA:FALSE\n`);
  ssl('x509', '-req', '-in', `${name}.csr`, '-CA', ca.cert, '-CAkey', ca.key, '-CAcreateserial', '-days', '1', '-out', `${name}.pem`, '-extfile', `${name}.ext`);
  return { key: join(dir, `${name}.key`), cert: join(dir, `${name}.pem`) };
}
/** An https listener on 127.0.0.1 presenting `pair`, counting the requests that reach it. */
async function counting(pair: { key: string; cert: string }) {
  const seen: string[] = [];
  const s = createServer({ key: readFileSync(pair.key), cert: readFileSync(pair.cert) }, (req, res) => { seen.push(String(req.headers.authorization)); res.writeHead(200); res.end('answered'); });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return { url: `https://127.0.0.1:${(s.address() as { port: number }).port}`, seen };
}

const servers: Server[] = [];
afterAll(() => { for (const s of servers) s.close(); });
/** An https listener on 127.0.0.1 presenting `pair`: /v1/config, a login that sets a cookie, and an echo of what was sent. */
async function serve(pair: { key: string; cert: string }, onBody?: (received: string) => void): Promise<string> {
  const s = createServer({ key: readFileSync(pair.key), cert: readFileSync(pair.cert) }, (req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; onBody?.(body); });
    req.on('end', () => {
      if (req.url === '/v1/config') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"authMode":"accounts"}'); return; }
      if (req.url === '/v1/login') { res.writeHead(204, { 'set-cookie': 'made-up-session=abc; Path=/; HttpOnly' }); res.end(); return; }
      if (req.url === '/slow') return; // never answers
      if (req.url === '/drop') { req.socket.destroy(); return; } // the connection drops
      if (req.url === '/trickle') { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('the first part '); return; } // its body never ends
      if (req.url === '/redirect') { res.writeHead(302, { location: 'https://made-up-elsewhere.example.org/v1/config' }); res.end(); return; }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, type: req.headers['content-type'], auth: req.headers.authorization, body }));
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return `https://127.0.0.1:${(s.address() as { port: number }).port}`;
}
/** An install's settings file of `lines`; with `at`, its PORT the port of that listener (the pin is the install's at its own port alone, HB-1974). */
const envFile = (lines: string[], at?: string) => {
  const f = join(dir, `env-${Math.random().toString(36).slice(2)}`);
  writeFileSync(f, [...lines, ...(at ? [`PORT=${portOf(at)}`] : [])].join('\n') + '\n');
  return f;
};
const portOf = (url: string) => Number(/:(\d+)(?:\/|$)/.exec(url)![1]);

describe.skipIf(!haveOpenssl)('the CLI reaches its own https listener (HB-1375)', () => {
  let named: { key: string; cert: string }; let mkcert: { key: string; cert: string }; let impostor: { key: string; cert: string };
  let namedUrl = '', mkcertUrl = '', impostorUrl = '';
  beforeAll(async () => {
    // The machine's real name, not the address setup saved.
    named = selfSigned('named', 'DNS:made-up-box.example.org');
    mkcert = localCaSigned('mkcert', 'DNS:made-up-box.example.org');
    impostor = selfSigned('impostor', 'IP:127.0.0.1,DNS:localhost');
    [namedUrl, mkcertUrl, impostorUrl] = await Promise.all([serve(named), serve(mkcert), serve(impostor)]);
  });

  it('a plain fetch cannot: the certificate is no authority Node knows, and names another name', async () => {
    await expect(fetch(`${namedUrl}/v1/config`)).rejects.toThrow();
  });

  it('a self-signed certificate naming the machine: config, a login\'s cookie, a body sent and answered', async () => {
    const env = envFile([`HATCHABOT_TLS_CERT=${named.cert}`], namedUrl);
    const cfg = await installFetch(`${namedUrl}/v1/config`, {}, env);
    expect(cfg.status).toBe(200);
    expect(await cfg.json()).toEqual({ authMode: 'accounts' });
    const login = await installFetch(`${namedUrl}/v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":"made-up"}' }, env);
    expect(login.status).toBe(204);
    expect(login.headers.get('set-cookie')?.split(';')[0]).toBe('made-up-session=abc');
    const up = await installFetch(`${namedUrl}/v1/agents/x/import`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', authorization: 'Bearer made-up-cli-credential' }, body: Buffer.from('made-up bytes') }, env);
    expect(up.status).toBe(201);
    expect(await up.json()).toEqual({ method: 'POST', type: 'application/octet-stream', auth: 'Bearer made-up-cli-credential', body: 'made-up bytes' });
  });

  it('sends streamed copy bytes over the install connection (HB-1926)', async () => {
    let release!: () => void;
    const firstReceived = new Promise<void>(resolve => { release = resolve; });
    const url = await serve(named, received => { if (received === 'first') release(); });
    const env = envFile([`HATCHABOT_TLS_CERT=${named.cert}`], url);
    const body = Readable.from((async function* () {
      yield Buffer.from('first');
      await firstReceived;
      yield Buffer.from('last');
    })());
    const response = await installFetch(`${url}/copy`, {
      method: 'POST', body, duplex: 'half',
    }, env);
    expect(await response.json()).toMatchObject({ body: 'firstlast' });
  });

  it('a certificate a local authority signed (mkcert), with the authority not in the file', async () => {
    const r = await installFetch(`${mkcertUrl}/v1/config`, {}, envFile([`HATCHABOT_TLS_CERT='${mkcert.cert}'`], mkcertUrl));
    expect(await r.json()).toEqual({ authMode: 'accounts' });
  });

  it('pinned: another certificate at that address is checked as fetch checks it, and refused', async () => {
    await expect(installFetch(`${impostorUrl}/v1/config`, {}, envFile([`HATCHABOT_TLS_CERT=${named.cert}`], impostorUrl))).rejects.toThrow();
  });

  it('trusts the file\'s first certificate as itself only: not a local authority beside it, nor a certificate it signed (review of HB-1375)', async () => {
    const bearer = { headers: { authorization: 'Bearer made-up-cli-credential' } };
    // The install's leaf, then a made-up local authority, in one file; another server here has a leaf that authority signed.
    const ca = { key: join(dir, 'beside-ca.key'), cert: join(dir, 'beside-ca.pem') };
    ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', ca.key, '-out', ca.cert, '-subj', '/CN=made-up beside CA',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign');
    const bundle = join(dir, 'bundle.pem');
    writeFileSync(bundle, readFileSync(named.cert, 'utf8') + readFileSync(ca.cert, 'utf8'));
    const other = await counting(signedBy('by-beside-ca', 'IP:127.0.0.1', ca));
    await expect(installFetch(`${other.url}/v1/agents`, bearer, envFile([`HATCHABOT_TLS_CERT=${bundle}`], other.url))).rejects.toMatchObject({ message: 'fetch failed' });
    expect(other.seen).toEqual([]);
    // The install's own self-signed certificate is an authority too: one its key signed for this address.
    const pinned = { key: join(dir, 'pinned-ca.key'), cert: join(dir, 'pinned-ca.pem') };
    ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', pinned.key, '-out', pinned.cert, '-subj', '/CN=made-up-box.example.org',
      '-addext', 'subjectAltName=DNS:made-up-box.example.org', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,digitalSignature,keyEncipherment');
    const child = await counting(signedBy('by-pinned', 'IP:127.0.0.1', pinned));
    const refused = await installFetch(`${child.url}/v1/agents`, bearer, envFile([`HATCHABOT_TLS_CERT=${pinned.cert}`], child.url)).then(() => undefined, (e: { message?: string; cause?: { message?: string } }) => e);
    expect(refused).toMatchObject({ message: 'fetch failed', cause: { message: expect.stringContaining('is signed by it: that one is trusted as itself only') } });
    expect(child.seen).toEqual([]);
    // The pinned certificate itself still passes.
    const own = await counting(pinned);
    expect((await installFetch(`${own.url}/v1/agents`, bearer, envFile([`HATCHABOT_TLS_CERT=${pinned.cert}`], own.url))).status).toBe(200);
    expect(own.seen).toEqual(['Bearer made-up-cli-credential']);
  });

  it('a request cut off by its signal ends, with the signal\'s reason as fetch gives it', async () => {
    const tls = ownTls(namedUrl, { cert: named.cert, port: portOf(namedUrl) })!;
    // /slow never answers, and the request's own bound for its headers is 300 s: ended inside the test's
    // 30 s, with the signal's TimeoutError, it was the signal that ended it, however long that took (HB-1631).
    await expect(pinnedFetch(`${namedUrl}/slow`, { signal: AbortSignal.timeout(200) }, tls)).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('has fetch\'s own bounds: a connection, the answer\'s headers, and its body, each in time; an abort while the body streams ends it with the signal\'s reason; a redirect is not followed (review of HB-1375)', async () => {
    const tls = ownTls(namedUrl, { cert: named.cert, port: portOf(namedUrl) })!;
    // What a hang would be, said in time: the old code had none of these bounds.
    const within = <T>(p: Promise<T>) => Promise.race([p.then((v) => ({ v }), (e: unknown) => ({ e })), new Promise<{ hung: true }>((r) => setTimeout(() => r({ hung: true }), 5_000))]);
    const bounds = { connect: 300, headers: 300, body: 300 };
    // A listener that takes the connection and never says a word of TLS.
    const silent = createTcpServer(() => {});
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
    try {
      const silentUrl = `https://127.0.0.1:${(silent.address() as { port: number }).port}`;
      expect(await within(pinnedFetch(`${silentUrl}/v1/config`, {}, tls, bounds))).toMatchObject({ e: { message: 'fetch failed', cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } } });
    } finally { silent.close(); }
    expect(await within(pinnedFetch(`${namedUrl}/slow`, {}, tls, bounds))).toMatchObject({ e: { message: 'fetch failed', cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } } });
    const trickle = await pinnedFetch(`${namedUrl}/trickle`, {}, tls, bounds);
    expect(await within(trickle.text())).toMatchObject({ e: { message: 'terminated', cause: { code: 'UND_ERR_BODY_TIMEOUT' } } });
    // Within the bounds, an abort while the body streams: the signal's own reason, as fetch rejects.
    const signal = AbortSignal.timeout(300);
    const streaming = await pinnedFetch(`${namedUrl}/trickle`, { signal }, tls);
    const aborted = await within(streaming.text());
    expect(aborted).toMatchObject({ e: { name: 'TimeoutError' } });
    expect((aborted as { e?: unknown }).e).toBe(signal.reason);
    expect(await within(pinnedFetch(`${namedUrl}/redirect`, {}, tls))).toMatchObject({
      e: { message: `${namedUrl}/redirect answered 302, a redirect to https://made-up-elsewhere.example.org/v1/config: a request to the install's own https address follows none` },
    });
  });

  it('fails as fetch fails, so a dropped connection reads as no answer and a hand-over is sent again', async () => {
    const env = envFile([`HATCHABOT_TLS_CERT=${named.cert}`], namedUrl);
    const dropped = await installFetch(`${namedUrl}/drop`, { method: 'POST', body: '{}' }, env).then(() => undefined, (e: unknown) => e);
    expect(dropped).toBeInstanceOf(TypeError);
    expect(dropped).toMatchObject({ message: 'fetch failed', cause: { code: 'ECONNRESET' } });
    expect(noAnswer(dropped)).toBe(true);
    // A certificate refused is fetch's "fetch failed" too, not an answer.
    const refused = await installFetch(`${impostorUrl}/v1/config`, {}, envFile([`HATCHABOT_TLS_CERT=${named.cert}`], impostorUrl)).then(() => undefined, (e: unknown) => e);
    expect(refused).toMatchObject({ message: 'fetch failed', cause: { code: expect.any(String) } });
  });

  it('only for this install\'s own https address, with its certificate there', () => {
    const cert = named.cert;
    const port = 8443;
    for (const url of ['https://localhost:8443', 'https://127.0.0.1:8443/', 'https://[::1]:8443', 'https://192.0.2.7:8443']) {
      expect(ownTls(url, { cert, bind: '192.0.2.7', port }), url).toMatchObject({ fingerprint256: expect.stringMatching(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/) });
    }
    expect(ownTls('https://[fd00::7]:8443', { cert, bind: 'fd00::7', port })).toBeDefined();
    expect(ownTls('https://[fd00::7]:8443', { cert, bind: '[fd00::7]', port })).toBeDefined();
    // Another machine, plain http, no certificate set, or one that does not read: a plain fetch.
    expect(ownTls('https://made-up-box.example.org:8443', { cert, bind: '192.0.2.7', port })).toBeUndefined();
    expect(ownTls('https://192.0.2.8:8443', { cert, bind: '192.0.2.7', port })).toBeUndefined();
    expect(ownTls('http://127.0.0.1:8080', { cert, port: 8080 })).toBeUndefined();
    expect(ownTls('https://127.0.0.1:8443', { port })).toBeUndefined();
    // Its own address with a certificate set that does not read: no plain fetch, but a refusal naming the file (HB-1974).
    expect(() => ownTls('https://127.0.0.1:8443', { cert: join(dir, 'absent.pem'), port })).toThrow(join(dir, 'absent.pem'));
  });

  it('reads the certificate, bind address and port from the install\'s .env as the service does', () => {
    const linux = (lines: string[]) => installTlsSettings(envFile(lines), undefined, 'linux');
    expect(linux(['HATCHABOT_TLS_CERT=/made-up/a.pem', 'HATCHABOT_BIND=192.0.2.7', '# HATCHABOT_BIND=192.0.2.9', 'PORT=9443'])).toEqual({ cert: '/made-up/a.pem', bind: '192.0.2.7', port: 9443 });
    expect(linux(['AGENTCLAW_TLS_CERT="/made-up/old.pem"'])).toEqual({ cert: '/made-up/old.pem', bind: undefined, port: 8080 });
    expect(linux(['HATCHABOT_TLS_CERT='])).toEqual({ cert: undefined, bind: undefined, port: 8080 });
    expect(installTlsSettings(join(dir, 'no-such.env'))).toEqual({});
  });
});

/**
 * HB-1974: a pinned request took Node's process-wide certificate setting, so
 * with NODE_TLS_REJECT_UNAUTHORIZED=0 a certificate the pin refused still got
 * the request, credentials and all; and a configured certificate that could
 * not be read was taken for no pin, a plain fetch, which that setting turns
 * off too. Node (and fetch) read the setting at each connection: it is on
 * only inside `unchecked`, where a request that is not pinned goes through
 * whatever certificate it meets, so a listener's count says whether the pin
 * held. A refusal of a file the CLI may not read is made by `read`, never by
 * the mode of a file, which a runner of another uid (or root) reads anyway.
 */
describe.skipIf(!haveOpenssl)('a request to the install\'s own https address is pinned, or not sent, whatever NODE_TLS_REJECT_UNAUTHORIZED says (HB-1974)', () => {
  const bearer = { headers: { authorization: 'Bearer made-up-cli-credential' } };
  const unchecked = async <T>(run: () => Promise<T>): Promise<T> => {
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    try { return await run(); } finally { vi.unstubAllEnvs(); }
  };
  const outcome = (p: Promise<Response>) => p.then(async (r) => ({ status: r.status, body: await r.text() }), (e: unknown) => ({ error: e as Error }));
  /** A read that refuses `file` as a user without the right to it does (EACCES), and reads anything else. */
  const refusing = (file: string) => (f: string) => {
    if (f === file) throw Object.assign(new Error(`EACCES: permission denied, open '${f}'`), { code: 'EACCES' });
    return readFileSync(f, 'utf8');
  };
  /** An https listener on 127.0.0.1 presenting `pair`, noting each request's method, credential and body. */
  async function noting(pair: { key: string; cert: string }) {
    const seen: Array<{ method: string; url: string; auth?: string; body: string }> = [];
    const s = createServer({ key: readFileSync(pair.key), cert: readFileSync(pair.cert) }, (req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body }); res.writeHead(200); res.end('answered'); });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    const port = (s.address() as { port: number }).port;
    return { s, port, url: `https://127.0.0.1:${port}`, seen };
  }
  /** A plain http listener on 127.0.0.1 answering every request with `status` and a Location of `to`. */
  async function redirecting(status: number, to: string) {
    const seen: string[] = [];
    const s = createHttpServer((req, res) => { seen.push(`${req.method} ${req.url}`); req.resume(); res.writeHead(status, { location: to }); res.end(); });
    plain.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}`, seen };
  }
  const plain: HttpServer[] = [];
  afterAll(() => { for (const s of plain) { s.closeAllConnections(); s.close(); } });

  it('a second connection to the same listener, presenting another certificate now, gets no request', async () => {
    const own = selfSigned('rotating', 'DNS:made-up-box.example.org');
    const other = selfSigned('rotated-in', 'IP:127.0.0.1,DNS:localhost');
    const listener = await noting(own);
    const env = envFile([`HATCHABOT_TLS_CERT=${own.cert}`], listener.url);
    expect(await unchecked(() => outcome(installFetch(`${listener.url}/v1/agents`, bearer, env)))).toEqual({ status: 200, body: 'answered' });
    // The same address and port, its certificate changed under it.
    listener.s.setSecureContext({ key: readFileSync(other.key), cert: readFileSync(other.cert) });
    const second = await unchecked(() => outcome(installFetch(`${listener.url}/v1/agents`, bearer, env)));
    expect(second).toMatchObject({ error: { message: 'fetch failed' } });
    // The first request alone reached it.
    expect(listener.seen.map((q) => q.auth)).toEqual(['Bearer made-up-cli-credential']);
  });

  it('only the pinned certificate passes: not another, valid for the address, that an authority the request trusts signed', async () => {
    const own = selfSigned('pinned-only', 'DNS:made-up-box.example.org');
    // Valid for 127.0.0.1, its authority among those the request trusts: as a public authority's certificate for the address would be.
    const valid = localCaSigned('trusted-other', 'IP:127.0.0.1,DNS:localhost');
    const listener = await noting(own);
    const tls = ownTls(listener.url, { cert: own.cert, port: listener.port })!;
    const trusting = { ...tls, ca: [...tls.ca, readFileSync(join(dir, 'trusted-other-ca.pem'), 'utf8')] };
    expect(await outcome(pinnedFetch(`${listener.url}/v1/agents`, bearer, trusting))).toEqual({ status: 200, body: 'answered' });
    listener.s.setSecureContext({ key: readFileSync(valid.key), cert: readFileSync(valid.cert) });
    // Checked as such a certificate is everywhere else, it passes: the authority is trusted, the address is in it.
    const { connect } = await import('node:tls');
    const checked = await new Promise<boolean>((resolve) => {
      const c = connect({ host: '127.0.0.1', port: listener.port, ca: trusting.ca }, () => { resolve(c.authorized); c.destroy(); });
      c.on('error', () => resolve(false));
    });
    expect(checked).toBe(true);
    for (const run of [unchecked, (f: () => Promise<unknown>) => f()]) {
      const got = await run(() => outcome(pinnedFetch(`${listener.url}/v1/agents`, bearer, trusting))) as { error?: Error & { cause?: Error } };
      expect(got.error).toMatchObject({ message: 'fetch failed' });
      expect(got.error!.cause!.message).toContain('is not the install\'s own (HATCHABOT_TLS_CERT)');
    }
    expect(listener.seen).toHaveLength(1);
  });

  it('a configured certificate that cannot be read, or is no certificate, is refused naming the file: never a plain fetch, and not a request that got no answer', async () => {
    const own = selfSigned('unread', 'IP:127.0.0.1');
    const listener = await noting(own);
    const notACert = join(dir, 'not-a-cert.pem');
    writeFileSync(notACert, 'made-up text, no certificate in it\n');
    const cases: Array<[string, string, ((f: string) => string) | undefined]> = [
      [join(dir, 'absent.pem'), 'there is no such file', undefined],
      [notACert, 'there is no PEM certificate in it', undefined],
      [dir, 'it is a folder', undefined],
      // The listener's very certificate, but not this user's to read.
      [own.cert, 'this user may not read it', refusing(own.cert)],
    ];
    for (const [file, why, read] of cases) {
      for (const run of [unchecked, (f: () => Promise<unknown>) => f()]) {
        const got = await run(() => outcome(installFetch(`${listener.url}/v1/agents`, bearer, envFile([`HATCHABOT_TLS_CERT=${file}`], listener.url), { read }))) as { error?: Error };
        expect(got.error, file).toBeInstanceOf(UnusablePinError);
        expect(got.error!.message).toContain(`HATCHABOT_TLS_CERT=${file}, cannot be used: ${why}.`);
        // Not fetch's "no answer": a hand-over is not sent again to an address it cannot be sent to.
        expect(noAnswer(got.error)).toBe(false);
      }
    }
    expect(listener.seen).toEqual([]);
    // Another address is not the install's own: a plain fetch, as before, whatever its certificate setting.
    expect(ownTls('https://made-up-box.example.org:8443', { cert: join(dir, 'absent.pem'), port: 8443 })).toBeUndefined();
  });

  it('settings that are there but cannot be read refuse a request to a loopback https address, naming the file; settings not there are none', async () => {
    const own = selfSigned('settings-unread', 'IP:127.0.0.1');
    const listener = await noting(own);
    const settings = envFile([`HATCHABOT_TLS_CERT=${own.cert}`], listener.url);
    const refusals: Array<[string, ((f: string) => string) | undefined, string]> = [
      // Another user's settings (mode 0600): the service reads them, this CLI may not.
      [settings, refusing(settings), 'this user may not read it'],
      // A folder where the file should be.
      [dir, undefined, 'it is a folder'],
    ];
    for (const [file, read, why] of refusals) {
      expect(installTlsSettings(file, read)).toMatchObject({ unreadable: { file } });
      for (const run of [unchecked, (f: () => Promise<unknown>) => f()]) {
        const got = await run(() => outcome(installFetch(`${listener.url}/v1/agents`, bearer, file, { read }))) as { error?: Error };
        expect(got.error, file).toBeInstanceOf(UnusablePinError);
        expect(got.error!.message).toContain(`the install's settings, ${file}, cannot be read: ${why}.`);
        expect(noAnswer(got.error)).toBe(false);
      }
    }
    expect(listener.seen).toEqual([]);
    // Unread settings say nothing of another machine: a plain fetch there.
    expect(ownTls('https://made-up-box.example.org:8443', installTlsSettings(settings, refusing(settings)))).toBeUndefined();
    // No settings file at all: no certificate set, as before.
    expect(installTlsSettings(join(dir, 'no-such.env'))).toEqual({});
    expect(installTlsSettings(join(dir, 'no-such-folder', 'settings'))).toEqual({});
  });

  it('the settings are read as the service manager gives them: `export NAME=` and a note after the value on a Mac, neither on Linux', async () => {
    const own = selfSigned('as-given', 'IP:127.0.0.1');
    const impostor = selfSigned('as-given-impostor', 'IP:127.0.0.1');
    const ownListener = await noting(own);
    const impostorListener = await noting(impostor);
    // A Mac's launchd job sources .env with bash: `export` sets the value, and a ` # note` is no part of it.
    const exported = envFile([`export HATCHABOT_TLS_CERT=${own.cert}`, `export PORT=${impostorListener.port}`]);
    expect(installTlsSettings(exported, undefined, 'darwin')).toEqual({ cert: own.cert, bind: undefined, port: impostorListener.port });
    const refused = await unchecked(() => outcome(installFetch(`${impostorListener.url}/v1/agents`, bearer, exported, { platform: 'darwin' })));
    expect(refused).toMatchObject({ error: { message: 'fetch failed' } });
    expect(impostorListener.seen).toEqual([]);
    const noted = envFile([`HATCHABOT_TLS_CERT=${own.cert} # the listener`, `PORT=${ownListener.port} # its port`]);
    expect(installTlsSettings(noted, undefined, 'darwin')).toEqual({ cert: own.cert, bind: undefined, port: ownListener.port });
    expect(await outcome(installFetch(`${ownListener.url}/v1/agents`, bearer, noted, { platform: 'darwin' }))).toEqual({ status: 200, body: 'answered' });
    // systemd's EnvironmentFile: `export NAME=` sets nothing, and the note is part of the value.
    expect(installTlsSettings(exported, undefined, 'linux')).toEqual({ cert: undefined, bind: undefined, port: 8080 });
    expect(installTlsSettings(noted, undefined, 'linux')).toEqual({ cert: `${own.cert} # the listener`, bind: undefined, port: 8080 });
    // A line the shell would have to run: what the service is given is not known, so nothing goes to loopback https.
    const needsShell = envFile([`HATCHABOT_TLS_CERT=${own.cert}`, `PORT=$(echo ${ownListener.port})`]);
    const unknown = await outcome(installFetch(`${ownListener.url}/v1/agents`, bearer, needsShell, { platform: 'darwin' })) as { error?: Error };
    expect(unknown.error).toBeInstanceOf(UnusablePinError);
    expect(unknown.error!.message).toContain(`the install's settings, ${needsShell}, cannot be read: it holds what only a shell can read (Unresolved PORT in .env on line 2.`);
    expect(ownListener.seen).toHaveLength(1);
  });

  it('on a Mac, a line only a shell can read is read as the launchd job reads it, by the scripts\' own reader, and the pin holds (release review of HB-1974)', async () => {
    const own = selfSigned('mac-shell', 'IP:127.0.0.1');
    const ownListener = await noting(own);
    const impostor = selfSigned('mac-shell-impostor', 'IP:127.0.0.1');
    const impostorListener = await noting(impostor);
    // The install's own .env, with lines bash reads (the launchd job sources it) and the literal reader cannot.
    const install = mkdtempSync(join(dir, 'mac-install-'));
    const settings = join(install, '.env');
    writeFileSync(settings, ['HATCHABOT_TLS_CERT=~/own.pem', `PORT=$(echo ${ownListener.port})`].join('\n') + '\n');
    // What the scripts' reader (serviceEnvNamed: env_named, the launchd job's reading) gives for it; its Mac branch has its own tests (serviceEnvLibrary).
    const asked: Array<{ dir: string; names: readonly string[] }> = [];
    const viaShell = (d: string, names: readonly string[]) => { asked.push({ dir: d, names }); return new Map([['HATCHABOT_TLS_CERT', own.cert], ['PORT', String(ownListener.port)]]); };
    expect(installTlsSettings(settings, undefined, 'darwin', viaShell)).toEqual({ cert: own.cert, bind: undefined, port: ownListener.port });
    expect(asked).toEqual([{ dir: install, names: ['HATCHABOT_TLS_CERT', 'AGENTCLAW_TLS_CERT', 'HATCHABOT_BIND', 'AGENTCLAW_BIND', 'PORT'] }]);
    // Pinned: the install's own listener answers, and one with another certificate at the address gets nothing.
    expect(await outcome(installFetch(`${ownListener.url}/v1/agents`, bearer, settings, { platform: 'darwin', viaShell }))).toEqual({ status: 200, body: 'answered' });
    const atImpostor = (d: string, names: readonly string[]) => new Map([...viaShell(d, names)].map(([k, v]) => [k, k === 'PORT' ? String(impostorListener.port) : v]));
    const refused = await unchecked(() => outcome(installFetch(`${impostorListener.url}/v1/agents`, bearer, settings, { platform: 'darwin', viaShell: atImpostor })));
    expect(refused).toMatchObject({ error: { message: 'fetch failed' } });
    expect(impostorListener.seen).toEqual([]);
    // The scripts' reader failing too: unreadable, nothing sent, as before.
    const failing = await outcome(installFetch(`${ownListener.url}/v1/agents`, bearer, settings, { platform: 'darwin', viaShell: () => undefined })) as { error?: Error };
    expect(failing.error).toBeInstanceOf(UnusablePinError);
    // Only the install's own .env (the reader reads the .env of the folder it is given), and only on a Mac: Linux reads by systemd's rules, which need no shell.
    const elsewhere = join(install, 'settings-copy');
    writeFileSync(elsewhere, readFileSync(settings));
    let more = 0;
    const counting = () => { more++; return new Map<string, string>(); };
    expect(installTlsSettings(elsewhere, undefined, 'darwin', counting).unreadable?.file).toBe(elsewhere);
    installTlsSettings(settings, undefined, 'linux', counting);
    expect(more).toBe(0);
  });

  it('the address is read once, as fetch reads it: any spelling of the install\'s own is pinned, or nothing is sent', async () => {
    const listener = await noting(selfSigned('spelled', 'IP:127.0.0.1'));
    const env = envFile([`HATCHABOT_TLS_CERT=${join(dir, 'absent.pem')}`], listener.url);
    const port = listener.port;
    for (const url of [` https://127.0.0.1:${port}/v1/agents`, `\nhttps://127.0.0.1:${port}/v1/agents`, `https://127.0.0.1:${port}/v1/agents `,
      `https://127.1:${port}/v1/agents`, `https://0x7f.0.0.1:${port}/v1/agents`, `https://LOCALHOST:${port}/v1/agents`, `HTTPS://127.0.0.1:${port}/v1/agents`,
      `https://[::ffff:127.0.0.1]:${port}/v1/agents`]) {
      const got = await unchecked(() => outcome(installFetch(url, bearer, env))) as { error?: Error };
      expect(got.error, JSON.stringify(url)).toBeInstanceOf(UnusablePinError);
    }
    expect(listener.seen).toEqual([]);
    // A bind address in its long form, and the address in its short one: the same address.
    const cert = join(dir, 'spelled.pem');
    expect(ownTls('https://[fd00::7]:8443', { cert, bind: 'fd00:0:0:0:0:0:0:7', port: 8443 })).toBeDefined();
    expect(ownTls('https://[FD00:0::7]:8443', { cert, bind: 'fd00::7', port: 8443 })).toBeDefined();
    expect(ownTls('https://192.0.2.7:8443', { cert, bind: ' 192.0.2.7', port: 8443 })).toBeDefined();
    expect(ownTls('https://MADE-UP-BOX.example.org:8443', { cert, bind: 'made-up-box.example.org', port: 8443 })).toBeDefined();
    expect(ownTls('https://[::1]:8443', { cert, port: 8443 })).toBeDefined();
    expect(ownTls('https://[::1%25lo]:8443', { cert, port: 8443 })).toBeDefined();
    expect(ownTls('https://0.0.0.0:8443', { cert, port: 8443 })).toBeDefined();
  });

  it('the install\'s own address is its host at its own port: another listener there, on another port, is not the install', async () => {
    const own = await noting(selfSigned('install-a', 'IP:127.0.0.1'));
    const other = await noting(selfSigned('install-b', 'IP:127.0.0.1'));
    // Install A, whose certificate cannot be read.
    const env = envFile([`HATCHABOT_TLS_CERT=${join(dir, 'absent.pem')}`], own.url);
    expect(installTlsSettings(env)).toMatchObject({ port: own.port });
    await expect(installFetch(`${own.url}/v1/agents`, bearer, env)).rejects.toBeInstanceOf(UnusablePinError);
    // The other port is a plain fetch: refused as fetch refuses a certificate no authority signed, not for A's pin...
    const plainly = await outcome(installFetch(`${other.url}/v1/agents`, bearer, env)) as { error?: Error };
    expect(plainly.error).not.toBeInstanceOf(UnusablePinError);
    expect(plainly.error).toMatchObject({ message: 'fetch failed' });
    // ...and taken, as a plain fetch takes any, with the process told to check none.
    expect(await unchecked(() => outcome(installFetch(`${other.url}/v1/agents`, bearer, env)))).toEqual({ status: 200, body: 'answered' });
    expect(own.seen).toEqual([]);
    expect(other.seen).toHaveLength(1);
    // PORT unset: the service's default, 8080.
    expect(ownTls('https://127.0.0.1:8080', { cert: join(dir, 'install-a.pem') })).toBeDefined();
    expect(ownTls('https://127.0.0.1:8443', installTlsSettings(envFile([`HATCHABOT_TLS_CERT=${join(dir, 'absent.pem')}`])))).toBeUndefined();
  });

  it('a redirect is followed by hand: one to the install\'s own https address takes the pin there, or nothing is sent', async () => {
    const own = selfSigned('redirected-to', 'IP:127.0.0.1');
    const impostor = selfSigned('redirected-impostor', 'IP:127.0.0.1');
    const ownListener = await noting(own);
    const impostorListener = await noting(impostor);
    const login = { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer made-up-cli-credential' }, body: '{"password":"made-up"}' };
    // A plain http endpoint, answered directly: a plain fetch, as before.
    const direct = await new Promise<{ url: string }>((resolve) => {
      const s = createHttpServer((req, res) => { req.resume(); res.writeHead(200); res.end('plain'); });
      plain.push(s);
      s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(s.address() as { port: number }).port}` }));
    });
    expect(await outcome(installFetch(`${direct.url}/v1/config`, {}, envFile([`HATCHABOT_TLS_CERT=${own.cert}`], ownListener.url)))).toEqual({ status: 200, body: 'plain' });
    // A 307 from http to the install's own https port, where another certificate is served: refused there, the body never sent.
    const toImpostor = await redirecting(307, `${impostorListener.url}/v1/login`);
    const impostorEnv = envFile([`HATCHABOT_TLS_CERT=${own.cert}`], impostorListener.url);
    expect(await unchecked(() => outcome(installFetch(`${toImpostor.url}/v1/login`, login, impostorEnv)))).toMatchObject({ error: { message: 'fetch failed' } });
    // The same, with the install's certificate unusable: refused before anything is sent there.
    const unusable = envFile([`HATCHABOT_TLS_CERT=${join(dir, 'absent.pem')}`], impostorListener.url);
    const refused = await unchecked(() => outcome(installFetch(`${toImpostor.url}/v1/login`, login, unusable))) as { error?: Error };
    expect(refused.error).toBeInstanceOf(UnusablePinError);
    expect(impostorListener.seen).toEqual([]);
    expect(toImpostor.seen).toEqual(['POST /v1/login', 'POST /v1/login']);
    // To the install's own listener, with its certificate: pinned, the POST and its body kept (a 307), its credential dropped (another origin).
    const toOwn = await redirecting(307, `${ownListener.url}/v1/login`);
    const ownEnv = envFile([`HATCHABOT_TLS_CERT=${own.cert}`], ownListener.url);
    expect(await outcome(installFetch(`${toOwn.url}/v1/login`, login, ownEnv))).toEqual({ status: 200, body: 'answered' });
    expect(ownListener.seen).toEqual([{ method: 'POST', url: '/v1/login', auth: undefined, body: '{"password":"made-up"}' }]);
    // A 303 makes it a GET with no body, as fetch makes it.
    const seeOther = await redirecting(303, `${ownListener.url}/v1/config`);
    expect(await outcome(installFetch(`${seeOther.url}/v1/login`, login, ownEnv))).toEqual({ status: 200, body: 'answered' });
    expect(ownListener.seen.at(-1)).toEqual({ method: 'GET', url: '/v1/config', auth: undefined, body: '' });
    // redirect: 'manual' is the redirect itself, as fetch gives it.
    expect((await installFetch(`${seeOther.url}/v1/login`, { ...login, redirect: 'manual' }, ownEnv)).status).toBe(303);
    // A loop ends as fetch ends one.
    const loop = await redirecting(302, '/again');
    await expect(installFetch(`${loop.url}/v1/config`, {}, ownEnv)).rejects.toMatchObject({ message: 'fetch failed', cause: { message: 'redirect count exceeded' } });
    expect(loop.seen).toHaveLength(21);
  });

  it('a relative HATCHABOT_TLS_CERT is the install\'s folder\'s, as written, where the service reads it, from wherever the CLI runs', async () => {
    const first = selfSigned('relative-first', 'DNS:made-up-box.example.org');
    const second = selfSigned('relative-second', 'DNS:made-up-box.example.org');
    const decoy = selfSigned('relative-decoy', 'DNS:made-up-box.example.org');
    const install = mkdtempSync(join(dir, 'install-'));
    // Certificate releases, each a folder with the certificate beside a folder of its own; `current` names one's inner folder.
    for (const [release, pair] of [['r1', first], ['r2', second]] as const) {
      mkdirSync(join(install, 'releases', release, 'inner'), { recursive: true });
      writeFileSync(join(install, 'releases', release, 'leaf.pem'), readFileSync(pair.cert));
    }
    symlinkSync(join(install, 'releases', 'r1', 'inner'), join(install, 'current'));
    // What `current/../leaf.pem` would be with its `..` taken before the link: another certificate.
    writeFileSync(join(install, 'leaf.pem'), readFileSync(decoy.cert));
    const listener = await noting(first);
    const settings = join(install, 'settings');
    writeFileSync(settings, `HATCHABOT_TLS_CERT=current/../leaf.pem\nPORT=${listener.port}\n`);
    expect(installTlsSettings(settings)).toEqual({ cert: `${install}/current/../leaf.pem`, bind: undefined, port: listener.port });
    expect(process.cwd()).not.toBe(install);
    expect(await outcome(installFetch(`${listener.url}/v1/agents`, bearer, settings))).toEqual({ status: 200, body: 'answered' });
    // The link moved to the next release, and the listener serving its certificate: the next request pins that one.
    symlinkSync(join(install, 'releases', 'r2', 'inner'), join(install, 'current.next'));
    renameSync(join(install, 'current.next'), join(install, 'current'));
    listener.s.setSecureContext({ key: readFileSync(second.key), cert: readFileSync(second.cert) });
    expect(await outcome(installFetch(`${listener.url}/v1/agents`, bearer, settings))).toEqual({ status: 200, body: 'answered' });
    expect(listener.seen).toHaveLength(2);
  });
});

/**
 * HB-1992, in part: the install's own https address in the spellings judged
 * from the text alone, on both sides: localhost. and any name under
 * localhost, a final dot, an IPv4-mapped address, the bind's spelling as
 * the URL's. No name is looked up: one that resolves to this machine is not
 * its own by that. The fallback transport (fetch) is stubbed to note and
 * refuse each request, so a refusal that is not one shows as a call, and no
 * test reaches the network.
 */
describe.skipIf(!haveOpenssl)('the install\'s own https address in every spelling its text gives, the bind\'s as the URL\'s (HB-1992)', () => {
  const bearer = { headers: { authorization: 'Bearer made-up-cli-credential' } };
  /** The fallback transport, stubbed: each call noted and refused, as no test here may send one. */
  function stubbedFetch() {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => { calls.push(String(url)); throw new TypeError('fetch failed', { cause: new Error('stubbed: no plain fetch in this test') }); }));
    return calls;
  }
  afterEach(() => { vi.unstubAllGlobals(); });
  const outcome = (p: Promise<Response>) => p.then(async (r) => ({ status: r.status }), (e: unknown) => ({ error: e as Error }));
  const loopbacks = (port: number) => [`https://localhost.:${port}/v1/agents`, `https://LOCALHOST.:${port}/v1/agents`, `https://made-up-app.localhost:${port}/v1/agents`,
    `https://made-up-app.localhost.:${port}/v1/agents`, `https://127.0.0.1.:${port}/v1/agents`, `https://127.0.1.1:${port}/v1/agents`, `https://[::ffff:127.0.1.1]:${port}/v1/agents`];

  it('localhost. and names under localhost are loopback, whatever the bind; a name merely like it is not', () => {
    const cert = selfSigned('spellings', 'DNS:made-up-box.example.org').cert;
    for (const url of loopbacks(8443)) expect(ownTls(url, { cert, bind: '192.0.2.7', port: 8443 }), url).toBeDefined();
    for (const url of ['https://made-up-notlocalhost:8443', 'https://localhost.example.org:8443', 'https://localhost.made-up-box.example.org.:8443']) {
      expect(ownTls(url, { cert, bind: '192.0.2.7', port: 8443 }), url).toBeUndefined();
    }
    // At the install's port alone, and https alone, as before.
    expect(ownTls('https://localhost.:9443', { cert, port: 8443 })).toBeUndefined();
    expect(ownTls('http://made-up-app.localhost:8443', { cert, port: 8443 })).toBeUndefined();
  });

  it('the bind is compared in the URL\'s spelling: a final dot, case, an IPv4-mapped address, either side', () => {
    const cert = selfSigned('bind-spellings', 'DNS:made-up-box.example.org').cert;
    const own = (url: string, bind: string) => ownTls(url, { cert, bind, port: 8443 });
    for (const [url, bind] of [
      ['https://made-up-box.example.org.:8443', 'made-up-box.example.org'],
      ['https://made-up-box.example.org:8443', 'made-up-box.example.org.'],
      ['https://made-up-box.example.org:8443', ' MADE-UP-BOX.Example.Org. '],
      ['https://[::ffff:192.0.2.7]:8443', '192.0.2.7'],
      ['https://192.0.2.7:8443', '::ffff:192.0.2.7'],
      ['https://192.0.2.7:8443', '[::ffff:c000:207]'],
      ['https://[::ffff:192.0.2.7]:8443', '::ffff:192.0.2.7'],
    ]) expect(own(url!, bind!), `${url} at bind ${bind}`).toBeDefined();
    // Not the bind: another address, or a name the bind's address may be (no lookup judges it).
    expect(own('https://[::ffff:192.0.2.8]:8443', '192.0.2.7')).toBeUndefined();
    expect(own('https://made-up-box.example.org:8443', '192.0.2.7')).toBeUndefined();
    expect(own('https://192.0.2.7:8443', 'made-up-box.example.org.')).toBeUndefined();
    expect(own('https://[fd00::c000:207]:8443', '192.0.2.7')).toBeUndefined();
  });

  it('installFetch refuses every one of those spellings when the certificate cannot be used, and sends no plain fetch', async () => {
    const calls = stubbedFetch();
    const absent = join(dir, 'spellings-absent.pem');
    const env = envFile([`HATCHABOT_TLS_CERT=${absent}`, 'HATCHABOT_BIND=made-up-box.example.org.', 'PORT=8443']);
    for (const url of [...loopbacks(8443), 'https://made-up-box.example.org:8443/v1/agents', 'https://MADE-UP-BOX.example.org.:8443/v1/agents']) {
      const got = await outcome(installFetch(url, bearer, env));
      expect(got, url).toMatchObject({ error: expect.any(UnusablePinError) });
      expect((got as { error: Error }).error.message).toContain(`HATCHABOT_TLS_CERT=${absent}, cannot be used: there is no such file.`);
    }
    expect(calls).toEqual([]);
    // Another machine is a plain fetch, as before: the stub's one call.
    await outcome(installFetch('https://made-up-elsewhere.example.org:8443/v1/agents', bearer, env));
    expect(calls).toEqual(['https://made-up-elsewhere.example.org:8443/v1/agents']);
  });

  it('settings that cannot be read refuse those loopback spellings, and send no plain fetch; another machine is a plain fetch', async () => {
    const calls = stubbedFetch();
    const env = envFile(['PORT=8443']);
    const read = (f: string) => {
      if (f === env) throw Object.assign(new Error(`EACCES: permission denied, open '${f}'`), { code: 'EACCES' });
      return readFileSync(f, 'utf8');
    };
    for (const url of [...loopbacks(8443), ...loopbacks(9999)]) {
      const got = await outcome(installFetch(url, bearer, env, { read }));
      expect(got, url).toMatchObject({ error: expect.any(UnusablePinError) });
      expect((got as { error: Error }).error.message).toContain(`the install's settings, ${env}, cannot be read: this user may not read it.`);
    }
    expect(calls).toEqual([]);
    await outcome(installFetch('https://made-up-elsewhere.example.org:8443/v1/agents', bearer, env, { read }));
    expect(calls).toEqual(['https://made-up-elsewhere.example.org:8443/v1/agents']);
  });

  it('a pinned request at a loopback spelling reaches the install\'s own listener, and no plain fetch is sent', async () => {
    const calls = stubbedFetch();
    const own = selfSigned('spelled-listener', 'DNS:made-up-box.example.org');
    const listener = await counting(own);
    const env = envFile([`HATCHABOT_TLS_CERT=${own.cert}`], listener.url);
    const res = await installFetch(`https://[::ffff:127.0.0.1]:${portOf(listener.url)}/v1/agents`, bearer, env);
    expect(res.status).toBe(200);
    expect(listener.seen).toEqual(['Bearer made-up-cli-credential']);
    expect(calls).toEqual([]);
  });
});

describe('the CLI sends its requests to its install through installRequest (HB-1375)', () => {
  it('no plain fetch of the install\'s address is left in src/cli.ts', () => {
    const src = readFileSync('src/cli.ts', 'utf8');
    expect(src).toMatch(/installRequest\(`\$\{ctx\.url\}\$\{path\}`/);
    // installRequest hands every request to installFetch, which reads the
    // address once: a test of its own on the raw address (/^https:/i) let one
    // saved with a space before it go out as a plain fetch (HB-1974).
    expect(src).toMatch(/async function installRequest\(url: string, init: RequestInit = \{\}\): Promise<Response> \{\n  const \{ installFetch \} = await import\('\.\/config\/installTls\.js'\);\n  return installFetch\(url, init, join\(repoDir\(\), '\.env'\)\);\n\}/);
    // Every fetch in it, however it is written (in brackets, through a
    // variable, as globalThis.fetch), is one of Google's. A guard that
    // looked for `fetch(` and `await fetch(` alone let
    // await (fetch(`${base}/v1/config`)) through (review of HB-1375).
    const google = /^fetch\(\s*`https:\/\/[a-z]+\.googleapis\.com\//;
    let start = 0;
    src.split('\n').forEach((raw, i) => {
      // A comment's line, or the comment after the code, says fetch in words.
      const line = /^\s*(\*|\/\/|\/\*)/.test(raw) ? '' : raw.replace(/\s\/\/.*$/, '');
      for (const m of line.matchAll(/(?<![\w$])fetch(?![\w$])/g)) {
        const at = m.index!;
        if (/^['"]fetch failed['"]$/.test(line.slice(at - 1, at + 13))) continue; // the error's message, compared
        expect(google.test(src.slice(start + at)), `src/cli.ts:${i + 1}: ${raw.trim()}`).toBe(true);
      }
      start += raw.length + 1;
    });
  });
});

/**
 * HB-1539: an address with a zone (a link-local fe80::1%eth0) is in no URL
 * Node's fetch takes, so every command failed on one; doctor asked it by host
 * and port (zonedTarget, HB-1378), and now the CLI's requests do too, through
 * the same helper. A loopback address with its zone (::1%lo) is the closest
 * to a link-local one a sandbox can listen on: the listeners are on ::1.
 */
describe.skipIf(process.platform !== 'linux')('the CLI reaches an install bound to an address with a zone (HB-1539)', () => {
  const seen: Array<{ method: string; url: string; auth?: string; body: string }> = [];
  let http: HttpServer | undefined; let port = 0;
  beforeAll(async () => {
    const s = createHttpServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url === '/v1/config') res.end('{"authMode":"accounts"}');
        else if (req.url === '/v1/agents' || req.url === '/v1/agents?all=1') res.end(JSON.stringify([{ id: 'agent-0001-zone', name: 'Homework Helper', slug: 'homework-helper', hostId: 'h1', state: 'RUNNING' }]));
        else res.end(JSON.stringify({ method: req.method, body }));
      });
    });
    port = await new Promise<number>((r) => { s.once('error', () => r(0)); s.listen(0, '::1', () => r((s.address() as { port: number }).port)); });
    if (port) http = s;
  });
  afterAll(() => { http?.closeAllConnections(); http?.close(); });

  it('the one helper: doctor gives the CLI\'s, and a zoned URL is no URL fetch takes', () => {
    expect(doctorsZonedTarget).toBe(zonedTarget);
    expect(zonedTarget('http://[::1%25lo]:9137/v1/config')).toEqual({ protocol: 'http:', host: '::1%lo', port: 9137, path: '/v1/config' });
    expect(() => new URL('http://[::1%25lo]:9137/v1/config')).toThrow();
  });

  it('installFetch asks it by host and port: an answer, and a body sent and answered', async (ctx) => {
    if (!http) ctx.skip(); // no IPv6 loopback here
    const env = envFile([]);
    const cfg = await installFetch(`http://[::1%25lo]:${port}/v1/config`, {}, env);
    expect(cfg.status).toBe(200);
    expect(await cfg.json()).toEqual({ authMode: 'accounts' });
    // The % bare, as some write it, the same.
    const sent = await installFetch(`http://[::1%lo]:${port}/v1/agents/x/notes`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer made-up-cli-credential' }, body: '{"note":"made-up"}' }, env);
    expect(await sent.json()).toEqual({ method: 'POST', body: '{"note":"made-up"}' });
    expect(seen.at(-1)).toMatchObject({ method: 'POST', url: '/v1/agents/x/notes', auth: 'Bearer made-up-cli-credential' });
    // Nothing listening there: it fails as fetch fails, so the CLI reads it as no answer.
    const before = refusedHere.count;
    const none = await installFetch(`http://[::1%25lo]:1/v1/config`, {}, env).then(() => undefined, (e: unknown) => e);
    expect(none).toMatchObject({ message: 'fetch failed', cause: { code: 'ECONNREFUSED' } });
    expect(noAnswer(none)).toBe(true);
    // Refused in this process: nothing was sent to a port the test does not own.
    expect(refusedHere.count).toBe(before + 1);
  });

  it('the hatchabot command itself, with HATCHABOT_URL at such an address, lists the agents there', async (ctx) => {
    if (!http) ctx.skip();
    const home = mkdtempSync(join(tmpdir(), 'hb-cli-zone-'));
    try {
      seen.length = 0;
      // The real CLI in a child process: a temp HOME, PATH holding only node, an environment built from scratch.
      const cliShell = fixtureShell(home, ['node']);
      const r = await new Promise<{ code: number; out: string; err: string }>((resolve) => {
        execFile(process.execPath, ['--import', import.meta.resolve('tsx'), join(__dirname, '../src/cli.ts'), 'list', '--json'], {
          cwd: home,
          env: { ...cliShell.env, HATCHABOT_URL: `http://[::1%25lo]:${port}`, HATCHABOT_TOKEN: 'made-up-cli-credential', NO_COLOR: '1' },
          timeout: 60_000,
        }, (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: String(stdout), err: String(stderr) }));
      });
      expect(r.code, r.out + r.err).toBe(0);
      expect(r.out).toContain('Homework Helper');
      expect(seen.some((q) => q.url.startsWith('/v1/agents') && q.auth === 'Bearer made-up-cli-credential')).toBe(true);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }, 70_000);
});

describe.skipIf(!haveOpenssl || process.platform !== 'linux')('an https install bound to an address with a zone: its own certificate there too (HB-1539)', () => {
  let pair: { key: string; cert: string }; let port = 0; let s: Server | undefined;
  beforeAll(async () => {
    pair = selfSigned('zoned', 'DNS:made-up-box.example.org');
    const srv = createServer({ key: readFileSync(pair.key), cert: readFileSync(pair.cert) }, (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"authMode":"accounts"}'); });
    port = await new Promise<number>((r) => { srv.once('error', () => r(0)); srv.listen(0, '::1', () => r((srv.address() as { port: number }).port)); });
    if (port) { s = srv; servers.push(srv); }
  });

  it('own when it is the bind address, zone and all; not another zone, nor plain http', () => {
    const cert = pair.cert;
    const port = 8443;
    expect(ownTls('https://[fe80::10%25eth0]:8443/', { cert, bind: 'fe80::10%eth0', port })).toBeDefined();
    expect(ownTls('https://[fe80::10%eth0]:8443/', { cert, bind: '[fe80::10%eth0]', port })).toBeDefined();
    expect(ownTls('https://[fe80::10%25eth1]:8443/', { cert, bind: 'fe80::10%eth0', port })).toBeUndefined();
    expect(ownTls('http://[fe80::10%25eth0]:8080/', { cert, bind: 'fe80::10%eth0', port: 8080 })).toBeUndefined();
    // The address in its canonical form, and the zone, an interface's name, as written (HB-1974).
    expect(ownTls('https://[FE80:0:0:0:0:0:0:10%25eth0]:8443/', { cert, bind: 'fe80::10%eth0', port })).toBeDefined();
    expect(ownTls('https://[fe80::10%25ETH0]:8443/', { cert, bind: 'fe80::10%eth0', port })).toBeUndefined();
  });

  it('pinned there: a request by host and port that trusts the install\'s own certificate', async (ctx) => {
    if (!s) ctx.skip();
    const r = await installFetch(`https://[::1%25lo]:${port}/v1/config`, {}, envFile([`HATCHABOT_TLS_CERT=${pair.cert}`, 'HATCHABOT_BIND=::1%lo', `PORT=${port}`]));
    expect(await r.json()).toEqual({ authMode: 'accounts' });
    // With no certificate of the install's, it is checked as fetch checks one, and refused.
    await expect(installFetch(`https://[::1%25lo]:${port}/v1/config`, {}, envFile([]))).rejects.toMatchObject({ message: 'fetch failed' });
  });
});
