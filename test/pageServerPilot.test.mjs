import { expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { mkdirSync, mkdtempSync, existsSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { clickPoint, auditNetwork, checkFixtureLog } from '../scripts/ui-page-server.mjs';
import { restrictListeners } from '../scripts/fixtures/page-server/listener.ts';
import { fixtureHostname, installFixtureHostname } from '../scripts/fixtures/page-server/environment.mjs';
import { listenerInode } from '../scripts/ui-chrome-pipe.mjs';
import { fixtureToolPath, scriptEnv } from './helpers/scriptEnv.ts';

it.each([
  [8094, '127.0.0.1'], [{ host: '127.0.0.1', port: 8094 }], [{ host: '0.0.0.0', port: 0 }],
  [{ port: 0 }], [{ host: '127.0.0.1', port: 0, fd: 3 }], [{ host: '127.0.0.1', port: 0, path: '/socket' }],
])('rejects a forbidden first listen %j before the underlying call', (...args) => {
  const listen = vi.fn(), stub = { listen };
  const check = restrictListeners(stub);
  expect(() => stub.listen(...args)).toThrow(/loopback/);
  expect(listen).not.toHaveBeenCalled();
  expect(check).toThrow(/Unexpected listen/);
});

it('remembers a second listen even if startup catches the error', () => {
  const listen = vi.fn(), stub = { listen };
  const check = restrictListeners(stub);
  const opts = { host: '127.0.0.1', port: 0 };
  stub.listen(opts);
  expect(check).not.toThrow();
  expect(() => stub.listen(opts)).toThrow(/loopback/);
  expect(listen).toHaveBeenCalledTimes(1);
  expect(check).toThrow(/Unexpected listen/);
});

it('Fastify writes the invented hostname to every captured log record', async () => {
  const restore = installFixtureHostname();
  try {
    const { default: fastify } = await import('fastify');
    let log = '';
    const app = fastify({ logger: { stream: { write: line => { log += line; } } } });
    try { await app.inject('/'); } finally { await app.close(); }
    checkFixtureLog(log);
    expect(() => checkFixtureLog(log + JSON.stringify({ hostname: fixtureHostname + '-other' }))).toThrow(/invented hostname/);
  } finally { restore(); }
});

it('a hidden or covered Save button has no usable input coordinates', () => {
  const el = { matches: () => false, checkVisibility: () => false, scrollIntoView() {},
    getBoundingClientRect: () => ({ width: 10, height: 10, left: 0, top: 0, bottom: 10, right: 10 }), contains: target => target === el };
  const document = { querySelector: () => el, elementFromPoint: () => el };
  const point = () => runInNewContext('(' + clickPoint + ')("#renameBtn")', { document, innerWidth: 100, innerHeight: 100 });
  expect(point()).toBeNull();
  el.checkVisibility = () => true;
  expect(point()).toEqual({ x: 5, y: 5 });
  document.elementFromPoint = () => ({});
  expect(point()).toBeNull();
});

it('a background editor 404 fails the pilot even if the rename succeeded', () => {
  const origin = 'http://127.0.0.1', url = origin + '/v1/agents/a1/files/SOUL.md';
  const events = [
    ['Network.requestWillBeSent', { request: { url, method: 'GET' } }],
    ['Network.responseReceived', { response: { url, status: 404 } }],
  ].map(([method, params]) => ({ sessionId: 'tab', method, params: { ...params, requestId: 'editor' } }));
  expect(() => auditNetwork(events, origin, 'tab', new Set(), 'wrong-password')).toThrow(/SOUL.md returned 404/);
});

it.each([[true, false], [false, true]])('a read cut off by the page\'s own reload passes, any other abort fails (reload first: %s)', (reload, shouldFail) => {
  const origin = 'http://127.0.0.1', url = origin + '/v1/search-key';
  const events = [
    ['Network.requestWillBeSent', { requestId: 'key', request: { url, method: 'GET' } }],
    ...(reload ? [['Network.requestWillBeSent', { requestId: 'page', type: 'Document', request: { url: origin + '/', method: 'GET' } }]] : []),
    ['Network.loadingFailed', { requestId: 'key', errorText: 'net::ERR_ABORTED' }],
  ].map(([method, params]) => ({ sessionId: 'tab', method, params }));
  const audit = () => auditNetwork(events, origin, 'tab', new Set(), 'wrong-password');
  if (shouldFail) expect(audit).toThrow(/search-key net::ERR_ABORTED/);
  else expect(audit()).toBe(true);
});

it.each([['/v1/config', true], ['/v1/unexpected', true], ['/v1/hosts', false]])(
  'audits a signed-out GET 401 for %s', (path, shouldFail) => {
    const origin = 'http://127.0.0.1', url = origin + path;
    const events = [
      ['Network.requestWillBeSent', { request: { url, method: 'GET' } }],
      ['Network.responseReceived', { response: { url, status: 401 } }],
      ['Network.loadingFinished', {}],
    ].map(([method, params]) => ({ sessionId: 'tab', method, params: { ...params, requestId: 'before-login' } }));
    const audit = () => auditNetwork(events, origin, 'tab', new Set(['before-login']), 'wrong-password');
    if (shouldFail) expect(audit).toThrow(/returned 401/);
    else expect(audit()).toBe(true);
  });

it.each(['held', 'auto-removed', 'helper holds stdout', 'remote host', 'remote context', 'other loopback'])(
  'starts and cleans up Chrome only on the local fixture loopback (%s)', async mode => {
    const home = mkdtempSync(join(tmpdir(), 'page-cleanup-')), bin = join(home, 'bin');
    const cli = join(bin, 'docker'), port = 1234, socket = 'unix:///fixture/docker.sock';
    const tcp = '0: 0100007F:04D2 00000000:0000 0A 0 0 0 0 0 456';
    const inode = listenerInode(port, tcp);
    expect(() => listenerInode(port + 1, tcp)).toThrow(/loopback listener/);
    const shim = (name, body) => writeFileSync(join(bin, name), '#!/bin/sh\nset -eu\n' + body, { mode: 0o755 });
    try {
      mkdirSync(bin);
      const path = fixtureToolPath(bin, ['awk', 'cat', 'rm', 'sleep']);
      writeFileSync(join(home, 'tcp'), mode === 'other loopback' ? tcp.replace('456', '457') : tcp);
      shim('awk', `[ "$6" = /proc/net/tcp ]
exec "$HOME/bin/tools/awk" "$1" "$2" "$3" "$4" "$5" "$HOME/tcp"`);
      shim('chromium', `: > "$HOME/started"
printf '{"id":1,"result":{}}\\000' >&4
if [ "$MODE" = held ]; then exec sleep 30; fi
if [ "$MODE" = 'helper holds stdout' ]; then
  sleep 60 >&4 2>/dev/null 3<&- 4>&- & echo "$!" > "$HOME/helper"
fi
cat <&3 >/dev/null
rm "$HOME/running"`);
      shim('docker', `[ "$TMPDIR" = "$HOME" ] && [ "$NODE_V8_COVERAGE" = '' ] || exit 9
[ "$PATH" = "$HOME/bin:$HOME/bin/tools" ] || exit 9
if [ "$1" = context ]; then
  [ "$2" = inspect ] && [ "$3" = fixture ] || exit 6
  echo "$ENDPOINT"
  exit
fi
[ "$1" = --host ] && [ "$2" = "$ENDPOINT" ] || exit 5
shift 2
case "$1" in
  run) [ "$2" = --name ] && [ "$4" = --cidfile ] && [ "$6" = --rm ] || exit 7
       echo "$3" > "$HOME/container-name"
       echo '${'a'.repeat(64)}' > "$5"
       : > "$HOME/running"
       while [ "$1" != -ec ]; do shift; done
       exec /bin/sh "$@" ;;
  rm) [ "$2" = -f ] && [ "$3" = '${'a'.repeat(64)}' ] || exit 8
      if [ -f "$HOME/running" ]; then rm "$HOME/running"; else echo 'No such container' >&2; exit 1; fi ;;
  *) exit 4 ;;
esac`);
      const pilot = new URL('../scripts/ui-page-server.mjs', import.meta.url).href;
      const env = scriptEnv(home, path, { MODE: mode, TMPDIR: home, NODE_V8_COVERAGE: '', DOCKER_CONTEXT: 'fixture',
        DOCKER_HOST: mode === 'remote host' ? 'tcp://remote.invalid' : '', ENDPOINT: mode === 'remote context' ? 'ssh://remote.invalid' : socket });
      const run = promisify(execFile)(process.execPath, ['--input-type=module', '-e',
        `import { withPageChrome } from ${JSON.stringify(pilot)};
         await withPageChrome(process.argv[1], 'test-image', ${port}, ${JSON.stringify(inode)}, async chrome => {
           await chrome.send('test'); throw Error('interrupted');
         }).catch(e => { if (e.message !== 'interrupted') throw e; });`, cli], { cwd: home, env, timeout: 15_000 });
      if (mode.startsWith('remote')) {
        await expect(run).rejects.toThrow(/local Unix socket/);
        expect(existsSync(join(home, 'container-name'))).toBe(false);
      } else {
        if (mode === 'other loopback') await expect(run).rejects.toThrow(/must share the fixture loopback/);
        else await run;
        expect(readFileSync(join(home, 'container-name'), 'utf8')).toMatch(/^hb-ui-chrome-/);
      }
      expect(existsSync(join(home, 'started'))).toBe(['held', 'auto-removed', 'helper holds stdout'].includes(mode));
      expect(existsSync(join(home, 'running'))).toBe(false);
      if (mode === 'helper holds stdout') expect(existsSync(join(home, 'helper'))).toBe(true);
    } finally {
      if (existsSync(join(home, 'helper'))) process.kill(Number(readFileSync(join(home, 'helper'), 'utf8')), 'SIGKILL');
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);
