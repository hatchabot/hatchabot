import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixtureEnvironment, fixtureHostname } from './fixtures/page-server/environment.mjs';
import { openChrome, listenerInode } from './ui-chrome-pipe.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

async function until(label, check) {
  const end = Date.now() + 20_000;
  do {
    const value = await check();
    if (value) return value;
    await delay(50);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + label);
}

// Run inside the page. Scrolling and the browser's hit test also catch an overlay.
export function clickPoint(selector) {
  const el = document.querySelector(selector);
  if (!el || el.matches(':disabled') || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null;
  el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const rect = el.getBoundingClientRect();
  const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
  const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
  return rect.width && rect.height && el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
}

// Audit every same-origin API call in this tab. The initial signed-out reads and
// the deliberate bad password have their own request IDs and allowed status.
export function auditNetwork(events, origin, sessionId, signedOutReads, refusalId) {
  const pending = new Map();
  // A request still out when the tab starts loading a new document (the reload) is
  // cancelled by that navigation: its ERR_ABORTED is the page's own doing, no other is.
  const cutByNavigation = new Set();
  for (const { method, params, sessionId: tab } of events) {
    if (tab !== sessionId) continue;
    const id = params.requestId;
    if (method === 'Network.requestWillBeSent' && params.type === 'Document') for (const out of pending.keys()) cutByNavigation.add(out);
    if (method === 'Network.requestWillBeSent' && params.request.url.startsWith(origin + '/v1/')) pending.set(id, params.request);
    if (!pending.has(id)) continue;
    if (method === 'Network.loadingFailed') {
      if (params.errorText === 'net::ERR_ABORTED' && cutByNavigation.has(id)) { pending.delete(id); continue; }
      throw new Error(pending.get(id).url + ' ' + params.errorText);
    }
    if (method === 'Network.responseReceived') {
      const { url, status } = params.response;
      const startup = signedOutReads.has(id) && pending.get(id).method === 'GET' &&
        ['/v1/proposals', '/v1/inbox', '/v1/ai-profiles', '/v1/hosts'].some(path => url === origin + path);
      if (status >= 400 && !(status === 401 && (startup || id === refusalId)))
        throw new Error(pending.get(id).method + ' ' + url + ' returned ' + status);
    }
    if (method === 'Network.loadingFinished') pending.delete(id);
  }
  return pending.size === 0;
}

// Drive ordinary controls and observe Chrome's network events. No script replaces
// app functions, fetch, cookies, storage, or the clock in the real page.
async function fourFlows(chrome, origin, changeFixture) {
  const { targetId } = await chrome.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await chrome.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, args) => chrome.send(method, args, sessionId);
  await send('Network.enable');
  await send('Page.enable');
  await send('Page.bringToFront');
  const evaluate = async expression => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(result.description ?? exceptionDetails.text);
    return result.value;
  };
  const click = async (selector, whilePressed) => {
    const point = await until(selector + ' to receive a click', () => evaluate('(' + clickPoint + ')(' + JSON.stringify(selector) + ')'));
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    if (whilePressed) await whilePressed();
    const releaseMark = chrome.events.length;
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    return releaseMark;
  };
  const fill = async (selector, text) => {
    await click(selector);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2, commands: ['selectAll'] });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA' });
    await send('Input.insertText', { text });
  };
  const shown = (label, expression) => until(label, () => evaluate(expression));
  // Pair request, status and JSON body from this action, even when the app
  // catches errors or ignores the successful response.
  async function responseSince(mark, method, path, status, checkRequest) {
    const events = () => chrome.events.slice(mark).filter(e => e.sessionId === sessionId);
    const request = await until(method + ' ' + path, () => events().find(e =>
      e.method === 'Network.requestWillBeSent' && e.params.request.method === method &&
      e.params.request.url.split('?')[0] === origin + path));
    const id = request.params.requestId;
    if (checkRequest) checkRequest(JSON.parse(request.params.request.postData));
    const answer = await until(path + ' response', () => events().find(e =>
      e.method === 'Network.responseReceived' && e.params.requestId === id));
    assert.equal(answer.params.response.status, status, method + ' ' + path);
    await until(path + ' body', () => events().some(e => e.method === 'Network.loadingFinished' && e.params.requestId === id));
    const { body, base64Encoded } = await send('Network.getResponseBody', { requestId: id });
    return JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString() : body);
  }
  await send('Page.navigate', { url: origin + '/?ui=classic' });
  await shown('password form', "document.querySelector('#loginDlg')?.open && document.querySelector('#loginBtn').offsetWidth");
  const login = async pass => { await fill('#loginPw', pass); await click('#loginBtn'); };
  const signedOutReads = new Set(chrome.events.filter(e => e.sessionId === sessionId &&
    e.method === 'Network.requestWillBeSent' && e.params.request.method === 'GET').map(e => e.params.requestId));
  assert.equal((await responseSince(0, 'GET', '/v1/config', 200)).authMode, 'password');
  let mark = chrome.events.length;
  await login('wrong fixture password');
  const refusal = await responseSince(mark, 'POST', '/v1/login', 401);
  const refusalId = chrome.events.slice(mark).find(e => e.sessionId === sessionId && e.method === 'Network.requestWillBeSent' &&
    e.params.request.method === 'POST' && e.params.request.url === origin + '/v1/login').params.requestId;
  assert.equal(refusal.error, 'Wrong password');
  await shown('the refusal in the sign-in dialog', "document.querySelector('#loginDlg').open && document.querySelector('#loginErr').textContent === 'Wrong password'");
  console.log('✓ the page explains the refused password');

  mark = chrome.events.length;
  await login('household fixture password');
  assert.equal((await responseSince(mark, 'POST', '/v1/login', 200)).ok, true);
  const hosts = await responseSince(mark, 'GET', '/v1/hosts', 200);
  assert.ok(hosts.some(h => h.kind === 'local' && h.hostname === fixtureHostname), 'expected the invented hostname in the hosts answer');
  const tile = "document.querySelector('.v2agent[data-v2id=\"a1\"]')";
  await shown('signed-in fleet', `!document.querySelector('#loginDlg').open && ${tile}?.textContent.includes('Garden Notes')`);
  console.log('✓ sign in and see the household agent');

  async function openOverview() {
    const overview = chrome.events.length;
    await click('.v2agent[data-v2id="a1"]');
    await shown('settings sheet', "document.querySelector('#v2AgentDlg')?.open && document.querySelector('#v2tab-personality')");
    await responseSince(overview, 'GET', '/v1/agent-classes', 200);
  }
  async function openPersonality(whilePressed) {
    await openOverview();
    const releaseMark = await click('#v2tab-personality', whilePressed);
    assert.equal(await evaluate("document.querySelector('#v2tab-personality').getAttribute('aria-selected')"), 'true', 'Personality selected after release');
    const file = await responseSince(releaseMark, 'GET', '/v1/agents/a1/files/SOUL.md', 200);
    assert.deepEqual(file, { name: 'SOUL.md', content: 'Garden notebook for this household.', revision: sha256('Garden notebook for this household.') });
    await shown('the loaded SOUL.md in the editor', "document.querySelector('#editContent')?.value === 'Garden notebook for this household.'");
    await shown('editable name', "document.querySelector('#editName')?.offsetWidth");
  }
  // The new persona appears only after a fleet refresh has drawn Overview.
  // Let its class picker finish reading before release can dispose the pane.
  async function redrawWhilePressed(persona) {
    const redraw = chrome.events.length;
    await changeFixture({ persona });
    await shown('updated Overview while the pointer is down', `document.querySelector('#v2Pane').textContent.includes(${JSON.stringify(persona)})`);
    await responseSince(redraw, 'GET', '/v1/agent-classes', 200);
  }
  await changeFixture('start-restore');
  await shown('the snapshot restore on the fleet tile', `${tile}.classList.contains('v2st-working')`);
  await openOverview();
  const status = "document.querySelector('#v2AgentBar .v2pill').textContent";
  await click('#v2AgentBar .v2sclose', async () => {
    const pressed = await evaluate(status);
    assert.match(pressed, / · \d+ s$/, 'the operation shows its elapsed time');
    const prefix = pressed.slice(0, pressed.lastIndexOf(' · '));
    await shown('the elapsed time to change while Close is pressed',
      `${status}.startsWith(${JSON.stringify(prefix + ' · ')}) && ${status} !== ${JSON.stringify(pressed)}`);
  });
  assert.equal(await evaluate("document.querySelector('#v2AgentDlg').open"), false, 'Close survives the elapsed-time update');
  await changeFixture('finish-restore');
  await shown('the snapshot restore to finish on the fleet tile', `!${tile}.classList.contains('v2st-working')`);

  await openPersonality();
  assert.equal(await evaluate("document.querySelector('#editName').value"), 'Garden Notes');
  mark = chrome.events.length;
  const renamed = 'Garden Planner';
  await fill('#editName', renamed);
  await click('#renameBtn');
  const saved = await responseSince(mark, 'PATCH', '/v1/agents/a1', 200, req => assert.deepEqual(req, { name: renamed }));
  assert.equal(saved.id, 'a1');
  assert.equal(saved.name, renamed);
  await shown('updated sheet', "document.querySelector('#v2AgentSwitch option:checked')?.textContent === 'Garden Planner'");
  console.log('✓ open the agent and save its changed name');

  const reloaded = chrome.events.length;
  await send('Page.reload', { ignoreCache: true });
  const agents = await responseSince(reloaded, 'GET', '/v1/agents', 200);
  assert.equal(agents.find(a => a.id === 'a1')?.name, renamed);
  await shown('reloaded home with the saved name', `${tile}?.textContent.includes('Garden Planner') && !document.querySelector('#v2AgentDlg').open`);
  const opening = chrome.events.length;
  await openPersonality(() => redrawWhilePressed('Tends the seedlings'));
  assert.equal(await evaluate("document.querySelector('#editName').value"), renamed);
  await until('all API requests to finish', () => auditNetwork(chrome.events, origin, sessionId, signedOutReads, refusalId));
  const reads = chrome.events.slice(opening).filter(e => e.sessionId === sessionId && e.method === 'Network.requestWillBeSent' &&
    e.params.request.method === 'GET' && e.params.request.url.split('?')[0] === origin + '/v1/agents/a1/files/SOUL.md');
  assert.equal(reads.length, 1, 'exactly one fresh SOUL.md read after reload');
  console.log('✓ reload keeps the session and the saved name');
}

export async function withPageChrome(cli, image, port, inode, work, signal) {
  const chrome = await openChrome(cli, image, port, inode, signal);
  try { await work(chrome); } finally { await chrome.close(); }
}

export function checkFixtureLog(log) {
  const records = log.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  assert.ok(records.length && records.every(r => r.hostname === fixtureHostname), 'expected the invented hostname in every server log record');
}

export async function runPageServer(cli, image, signal) {
  signal.throwIfAborted();
  const home = mkdtempSync(join(tmpdir(), 'hb-page-server-'));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const child = fork(new URL('./fixtures/page-server/install.ts', import.meta.url), [], {
    cwd: home, execArgv: ['--import', import.meta.resolve('tsx')], silent: true,
    env: { ...fixtureEnvironment(home), HATCHABOT_AUTH: 'password', HATCHABOT_PASSWORD: 'household fixture password',
      HATCHABOT_BIND: '127.0.0.1', HATCHABOT_CONTAINERS_ON_LOOPBACK: '1', HATCHABOT_SECRET_KEY: 'fixture passphrase',
      HATCHABOT_TAILSCALE_BIN: join(bin, 'no-tailscale'),
      // start() declines to open the optional proxy when its port is reserved for another service.
      HATCHABOT_PROXY_PORT: '8093', HATCHABOT_EMBED_PORT: '8093' },
  });
  // Keep the server output private, including on a failed hostname assertion.
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.resume();
  // Not 'close': after disconnect() a forked child's close never comes (Node 22). Its exit and its
  // log's end are what the checks below wait for.
  const ended = Promise.all([once(child, 'exit'), once(child.stdout, 'close')]).then(([exit]) => exit);
  const interrupted = new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  try {
    const [{ port }] = await Promise.race([interrupted, once(child, 'message', { signal: AbortSignal.timeout(60_000) }),
      ended.then(([code]) => { throw new Error('Fixture exited (' + code + ')'); })]);
    const changeFixture = change => new Promise((resolve, reject) => {
      child.send(change, error => error ? reject(error) : resolve());
    });
    await withPageChrome(cli, image, port, listenerInode(port), chrome => Promise.race([
      fourFlows(chrome, 'http://127.0.0.1:' + port, changeFixture), interrupted,
    ]), signal);
  } finally {
    if (child.connected) child.disconnect();
    const force = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try { const [code] = await ended; assert.equal(code, 0, 'fixture shutdown'); checkFixtureLog(log); }
    finally {
      clearTimeout(force);
      rmSync(home, { recursive: true, force: true });
    }
  }
}
