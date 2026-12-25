import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it } from 'vitest';
import { checkReadShape, installRecorder } from '../scripts/ui-request-stub.mjs';

class Storage {
  getItem(key) { return this[key] ?? null; }
  clear() { for (const key of Object.keys(this)) delete this[key]; }
  setItem(key, value) { this[key] = String(value); }
}

it('the next scenario gets the post-load page even if its predecessor failed with work outstanding', async () => {
  const location = { href: 'file:///page.html' }, storage = new Storage(), session = new Storage();
  storage.setItem('theme', 'light');
  session.setItem('initial', 'boot');
  const attrs = new Map(), queue = [], dismissed = [];
  const dialog = { open: false, close() { this.open = false; } };
  const backupDlg = { ...dialog, showModal() { this.open = true; } }, backupCodes = { textContent: '' };
  const chat = { ...dialog, showModal() { this.open = true; }, close() { this.open = false; page.webChatAgentId = null; } };
  const sheet = { ...dialog }, classic = { hidden: false }, toast = { classList: { remove() {} } };
  const noOp = () => {};
  const panels = Object.fromEntries(['faList', 'budgetsBody', 'fleetUsageBody', 'aiList'].map(id => [id, { textContent: '' }]));
  const drawers = Object.fromEntries(['advPart-runtime', 'advPart-derived', 'budgetsDrawer'].map(id => [id, { open: false }]));
  const kind = { value: 'subscription' };
  const intervals = new Set(), future = new Set();
  const watchTimeout = (callback, ms) => {
    const id = setTimeout(callback, ms);
    if (ms >= 60_000) future.add(id.unref());
    return id;
  };
  let now = 2500;
  const page = createContext({
    Date: class extends Date { static now() { return now; } },
    document: { documentElement: { dataset: {}, setAttribute: attrs.set.bind(attrs), getAttribute: attrs.get.bind(attrs),
      removeAttribute: attrs.delete.bind(attrs) }, querySelectorAll: () => [dialog, sheet, chat, backupDlg].filter(d => d.open),
      querySelector: () => [dialog, sheet, chat, backupDlg].find(d => d.open) },
    $: id => panels[id] || drawers[id] || ({ aiKind: kind, v2AgentDlg: sheet, v2ClassicMap: classic, toastBox: toast, backupDlg, backupCodes, backupDone: {}, backupSaved: {},
      recoveryDlg: { open: false }, webChatDlg: chat, wchatLog: { children: [], append() {} }, wchatText: { focus() {} },
      wchatNote: {}, wchatSend: {}, wchatAgent: {}, wchatErr: {} })[id],
    // The page's console bookmark waits for a verified fleet (web/app/console.js).
    consoleFleet: null, agentsLoaded: true, setRequestOwner: noOp, renewDialogOpening: noOp,
    v2Find: id => page.agents.find(a => a.id === id), pagePersonAway: false, latest: () => ({ ok: () => true }),
    webChatDrafts: new Map(), webChatSending: new Set(), webChatUnsure: new Map(), webChatShowDraft: noOp,
    webChatCanSend: () => true, webChatOfferUnsure: noOp, webChatScroll: noOp, html: noOp,
    api: (path, init) => page.fetch(path, init).then(r => r.json()),
    location, history: { replaceState(_state, _title, href) { location.href = href; } },
    localStorage: storage, sessionStorage: session, pagePerson: 'member', theme: 'light', agents: [{ id: 'a1' }],
    profiles: [], hosts: [], agentTodos: [], myAccount: {}, pairings: {}, members: {}, v2View: 'group',
    v2Sort: {}, v2AllSort: {}, v2CostSort: {}, v2Collapsed: {}, v2CostPeriod: '', v2FilesSort: {},
    poolAvail: 3, spendRange: 'week', spendAgents: [], agentClasses: [], availableModels: {},
    pageSignedOut: false, pageSecretNotHere: () => false, pageSecretShown: noOp, pageReloadWhenQuiet: noOp,
    v2Recent: new Map([['a1', 'boot']]), v2RecentAt: 12,
    v2Costs: {}, v2CostsAt: 20, v2MachineInfo: {}, v2MachineAt: 30, v2Readiness: null, v2ReadinessAt: 0,
    v2Ops: new Map(), v2OpEnds: new Map(), editReverting: new Map(), aiKindChanged: noOp,
    v2RecCache: new Map(), v2RecItems: new Map(), v2FilesPath: new Map(),
    leaveSheet: () => { page.sheetSession = page.scheduleSession = null; }, v2Close: () => sheet.close(), v2drag: {},
    sfDrop: noOp, confirmPick(answer) {
      if (!dialog.open) return;
      dismissed.push(answer);
      dialog.close();
      if (queue.shift()) queueMicrotask(() => { dialog.open = true; });
    }, choicePick: noOp, v2DragEnd: noOp, v2CloseMenu: noOp, scrollTo: noOp, renderV2: noOp,
    __settleDialogs: noOp, __pageLoops: [], pollTimer: 0, innerWidth: 1400, innerHeight: 1000,
    setTimeout: watchTimeout, clearTimeout(id) { future.delete(id); clearTimeout(id); },
    setInterval(callback, ms) { const id = setInterval(callback, ms); intervals.add(id.unref()); return id; },
    clearInterval(id) { intervals.delete(id); clearInterval(id); }, performance, structuredClone, Response, fetch,
    requestAnimationFrame: noOp, cancelAnimationFrame: noOp, console,
  });
  page.window = page;
  installRecorder(page, [], checkReadShape);
  const signIn = readFileSync('web/app/signin.js', 'utf8');
  runInContext(signIn.slice(signIn.indexOf('let backupResolve'), signIn.indexOf('function downloadBackupCodes')), page);
  runInContext(signIn.slice(signIn.indexOf('const pageSecretOwner'), signIn.indexOf('function pageClearLast')), page);
  // One codes request of a kind at a time (HB-0523): the reset lets a scenario's turn still out go, as a reload does.
  runInContext(signIn.slice(signIn.indexOf('const pageCodesTurns'), signIn.indexOf('async function sfConfirmTotp')), page);
  const sheetCode = readFileSync('web/app/sheet.js', 'utf8');
  runInContext(sheetCode.match(/^function webChatSeen\([\s\S]*?^}/m)[0], page);
  runInContext(sheetCode.slice(sheetCode.indexOf('async function openWebChatPanel('), sheetCode.indexOf('async function webChatSend(')), page);
  const homeCode = readFileSync('web/app/home.js', 'utf8');
  runInContext('let v2RecentBusy = false; const V2_RECENT_EVERY_MS = 30_000;', page);
  runInContext(homeCode.match(/^async function v2LoadRecent\([\s\S]*?^}/m)[0], page);
  let expiredCodesDone = false;
  let late = false, released = false, codesDone = false;
  const bodyErrors = [];
  let sourceCancelled = false;
  page.T = {
    async leavesWork() {
      sheet.open = dialog.open = true; queue.push(true);
      page.sheetSession = page.scheduleSession = { id: 'a1' };
      location.href += '#console=a1'; storage.setItem('theme', 'dark'); session.clear(); session.setItem('extra', '1');
      page.poolAvail = 0; page.agents[0].id = 'changed'; page.v2View = 'all'; page.__override['/v1/agents'] = [];
      page.setInterval(() => { late = true; }, 60_000);
      page.setTimeout(() => { late = true; }, 60_000);
      now += 60_000; // Chrome advances virtual time while suites run.
      for (const panel of Object.values(panels)) panel.textContent = 'previous results';
      for (const drawer of Object.values(drawers)) drawer.open = true;
      kind.value = 'local';
      page.v2Ops.set('op-left-1', null); page.v2OpEnds.set('op-left-1', noOp); page.editReverting.set('a1', noOp);
      page.v2Recent.set('a2', 'previous fixture'); page.v2RecentAt = 999;
      page.showBackupCodes(['made-up codes']).then(() => { codesDone = true; });
      backupDlg.close(); // the phone sweep closed the element directly
      let began;
      const pulling = new Promise(resolve => { began = resolve; });
      page.__intercept('GET /v1/stream', () => new Response(page.__fixtureStream({
        pull() { began(); return new Promise(() => {}); },
        cancel() { return new Promise(resolve => page.setTimeout(() => { sourceCancelled = true; resolve(); }, 325)); },
      }, { highWaterMark: 0 }, { held: true })));
      const response = await page.fetch('/v1/stream');
      for (const body of [response.clone(), response]) body.text().catch(err => bodyErrors.push(err.name));
      await pulling;
      const unanswered = runInContext('heldReply()', page);
      page.__intercept('GET /v1/held', () => unanswered.promise);
      void page.fetch('/v1/held').catch(() => { released = true; });
      throw new Error('fixture interrupted');
    },
    async next() {
      expect([location.href, { ...storage }, { ...session }]).toEqual(['file:///page.html', { theme: 'light' }, { initial: 'boot' }]);
      expect([bodyErrors, sourceCancelled, codesDone, backupCodes.textContent]).toEqual([['AbortError', 'AbortError'], true, true, '']);
      // A refresh after reset must see the same warm cache as at startup.
      // Otherwise its unawaited read can redraw an Overview after it opens.
      await page.v2LoadRecent();
      expect(page.__calls).toEqual([]);
      expect(page.poolAvail).toBe(3);
      expect([[...page.v2Recent], now - page.v2RecentAt]).toEqual([[['a1', 'boot']], 2500 - 12]);
      expect([now - page.v2CostsAt, now - page.v2MachineAt, page.v2ReadinessAt]).toEqual([2480, 2470, 0]);
      expect(Object.values(panels).map(el => el.textContent)).toEqual(['', '', '', '']);
      expect(Object.values(drawers).map(el => el.open)).toEqual([false, false, false]);
      expect([kind.value, page.v2Ops.size, page.v2OpEnds.size, page.editReverting.size]).toEqual(['subscription', 0, 0, 0]);
      expect([sheet.open, dialog.open, page.scheduleSession, page.sheetSession, dismissed]).toEqual([false, false, null, null, [false, false]]);
      expect([intervals.size, future.size]).toEqual([0, 0]);
      expect([page.agents[0].id, page.v2View, page.__override, released, late]).toEqual(['a1', 'group', {}, true, false]);
    },
    async expired() {
      page.showBackupCodes(['fixture codes'], 'member').then(() => { expiredCodesDone = true; });
      page.pageSignedOut = true;
      page.pageSecretsPutAway();
      expect(backupDlg.open).toBe(false);
    },
    async sameOwner() {
      page.pageSecretsBack('member');
      expect([expiredCodesDone, backupDlg.open, backupCodes.textContent]).toEqual([true, false, '']);
    },
    async openChat() {
      page.__intercept('GET /v1/agents/a1/chat', () => new Promise(resolve =>
        page.setTimeout(() => resolve(Response.json({ messages: [] })), 350)));
      page.openWebChatPanel('a1');
      expect(chat.open).toBe(true);
    },
    async delayed() {
      page.__intercept('GET /v1/slow', () => new Promise(resolve => page.setTimeout(() => resolve(new Response('ready')), 350)));
      page.fetch('/v1/slow').then(res => res.text()).then(() => page.fetch('/v1/unexpected', { method: 'POST' })).catch(() => {});
    },
  };
  // Run the real map dismissal with a button whose queued callback breaks the grid.
  // Repainting during restore would hide this from a subsequent home scenario.
  let tiles = 14;
  const map = { hidden: false, textContent: 'The classic look is gone Sharing Advanced Overview → Checks Check all Planned', contains: () => false };
  const button = { textContent: 'Got it', click() { map.hidden = true; page.setTimeout(() => { tiles = 0; }, 0); } };
  page.document.getElementById = id => ({ v2ClassicMap: map, v2home: { contains: () => true } })[id];
  const queryAll = page.document.querySelectorAll;
  page.document.querySelectorAll = sel => sel === '#v2ClassicMap button' ? [button] : sel === '#v2AcctPop button' ? [] : queryAll(sel);
  page.takeClassicChoice = () => { delete storage['hb-ui']; return false; };
  Object.assign(location, { pathname: '/page.html', search: '', hash: '' });
  page.history.replaceState = (_state, _title, href) => {
    const url = new URL(href, 'file:///page.html');
    location.href = url.href; location.search = url.search.replace('?ui=classic&', '?'); location.hash = url.hash;
  };
  const suite = runInContext('(() => {' + readFileSync('scripts/ui/first-suite.js', 'utf8') + '\nreturn T; })()', page);
  page.T.classicMap = suite.classicMap;
  suite.home = () => { if (tiles !== 14) throw Error('grid cleared after dismissal'); };
  page.renderV2 = () => { tiles = 14; };
  runInContext(readFileSync('scripts/ui/shared.js', 'utf8'), page);
  await runInContext(readFileSync('scripts/ui/run.js', 'utf8'), page);
  expect(JSON.parse(attrs.get('data-ui-results'))).toEqual([
    expect.objectContaining({ name: 'leavesWork', ok: false, error: 'fixture interrupted' }),
    expect.objectContaining({ name: 'next', ok: true }),
    expect.objectContaining({ name: 'expired', ok: true }),
    expect.objectContaining({ name: 'sameOwner', ok: true }),
    expect.objectContaining({ name: 'openChat', ok: false, detail: 'openChat POST /v1/agents/a1/seen' }),
    expect.objectContaining({ name: 'delayed', ok: false, detail: 'delayed POST /v1/unexpected' }),
    expect.objectContaining({ name: 'classicMap', ok: false, detail: 'Error: grid cleared after dismissal' }),
  ]);
});

it('keeps an ordinary streaming fixture pending through its last read', async () => {
  const page = { fetch };
  installRecorder(page, [], checkReadShape);
  let controller;
  page.__intercept('GET /v1/stream', () => new Response(page.__fixtureStream({
    start(c) { controller = c; },
  })));
  const body = await page.fetch('/v1/stream');
  const text = body.text();
  controller.enqueue(new TextEncoder().encode('one'));
  page.__cancelReplies();
  expect(page.__pendingReplies.size).toBe(1);
  controller.enqueue(new TextEncoder().encode(' two'));
  controller.close();
  expect(await text).toBe('one two');
  expect(page.__pendingReplies.size).toBe(0);
});

it('can still cancel the exposed reader between its last chunk and EOF', async () => {
  const page = { fetch };
  installRecorder(page, [], checkReadShape);
  const reader = page.__fixtureStream({
    start(source) { source.enqueue('last'); source.close(); },
  }, undefined, { held: true }).getReader();
  expect(await reader.read()).toEqual({ value: 'last', done: false });
  expect(page.__pendingReplies.size).toBe(1);
  page.__resetReplies();
  await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
  expect(page.__pendingReplies.size).toBe(0);
});

function heldRequestPage() {
  const document = new EventTarget();
  class MutationObserver {
    constructor(notify) { this.listener = event => notify([{ target: event.dialog }]); }
    observe(target) { target.addEventListener('open', this.listener); }
    disconnect() { document.removeEventListener('open', this.listener); }
  }
  const page = createContext({ fetch, document, MutationObserver, T: {}, Response, File });
  page.window = page;
  installRecorder(page, [], checkReadShape);
  page.hold = runInContext(readFileSync('scripts/ui/held-reads.js', 'utf8') + '\nheldReads', page);
  return page;
}

it('waits for the action’s own request even after an earlier match, then answers a retry immediately', async () => {
  const page = heldRequestPage();
  const path = '/v1/agents/import', send = () => page.fetch(path, { method: 'POST' });
  const earlier = page.hold(path, 'POST');
  try {
    const first = send();
    earlier.waiting.shift().answer({}); await first;
    await expect(earlier.startedDuring(async () => {})).rejects.toThrow('POST /v1/agents/import');
  } finally { earlier.end(); }

  const post = page.hold(path, 'POST', { firstOnly: true });
  try {
    const ready = Promise.withResolvers();
    const started = post.startedDuring(() => ready.promise.then(send));
    expect(post.waiting).toEqual([]);
    ready.resolve();
    const { work } = await started;
    post.waiting.shift().answer({ received: true });
    expect(await (await work).json()).toEqual({ received: true });
    const retry = send();
    expect(post.waiting).toEqual([]);
    expect((await retry).status).toBe(503);
  } finally { post.end(); }
});

it('dismisses a dialog blocking a pending action and reports the missing method and path', async () => {
  const page = heldRequestPage(), post = page.hold('/v1/agents/import', 'POST');
  const closed = Promise.withResolvers();
  const dialog = { id: 'paramFormDlg', open: true, matches: selector => selector === 'dialog[open]', close() { this.open = false; closed.resolve(); } };
  try {
    const waiting = post.startedDuring(() => closed.promise);
    page.document.dispatchEvent(Object.assign(new Event('open'), { dialog }));
    await expect(waiting).rejects.toThrow(/paramFormDlg.*POST \/v1\/agents\/import/);
    expect(dialog.open).toBe(false);
  } finally { closed.resolve(); post.end(); }
});

it.each(['prefetch', 'blocked sign-in', 'early open', 'next frame'])('the bookmark scenario checks the fleet reply at the actual console opening (%s)', async mode => {
  const page = heldRequestPage();
  runInContext(readFileSync('scripts/ui/second-factor-and-import.js', 'utf8'), page);
  const fleetReceived = Promise.withResolvers();
  let frame;
  Object.assign(page, {
    location: { href: 'file:///fixture', hash: '' }, history: { replaceState(_state, _name, url) { page.location.hash = url; } },
    $: () => ({ getAttribute: () => '/v1/agents/a1/console-ui/' }), loginDlg: { open: true }, consoleDlg: { open: false },
    myAccount: {}, appConfig: {}, loginReply() {}, seenReply() {}, loginOpening: Promise.resolve(),
    calls: (method, path) => page.__calls.filter(c => c.method === method && (typeof path === 'string' ? c.path === path : path.test(c.path))),
    eq: (description, actual, expected) => expect(actual, description).toEqual(expected), ok: (description, actual) => expect(actual, description).toBeTruthy(),
    startPageSession: async () => { if (mode === 'prefetch') await page.fetch('/v1/agents'); },
    async acctSignIn() {
      if (mode === 'blocked sign-in') {
        const dialog = { id: 'sfDlg', matches: () => true };
        page.document.dispatchEvent(Object.assign(new Event('open'), { dialog }));
        return new Promise(() => {});
      }
      if (mode === 'early open') void page.openGateway();
      await page.fetch('/v1/agents'); fleetReceived.resolve(); await page.fetch('/v1/hosts');
      if (mode !== 'early open') frame = () => page.openGateway();
    },
    __frame() { if (frame) queueMicrotask(frame); },
    async openGateway() {
      // The dialog itself can appear later than the call that started it.
      if (mode === 'early open') await fleetReceived.promise;
      else await Promise.resolve();
      page.consoleDlg.open = true; page.consoleAgentId = 'a1';
    },
    sfDrop() { page.factorDropped = true; },
    closeConsole() { page.consoleDlg.open = false; },
  });
  page.__override['/v1/agents'] = []; page.__override['/v1/hosts'] = [];
  const run = page.T.accountReplyConsoleBookmark();
  if (mode === 'prefetch') await expect(run).rejects.toThrow('before private reads');
  else if (mode === 'blocked sign-in') {
    await expect(run).rejects.toThrow('sfDlg while waiting for GET /v1/agents');
    expect(page.factorDropped).toBe(true);
  } else if (mode === 'early open') await expect(run).rejects.toThrow('openGateway ran after the verified fleet reply');
  else await run;
});

it('the account-switch import scenario reports a stale retry after its conflict', async () => {
  const page = heldRequestPage();
  runInContext(readFileSync('scripts/ui/second-factor-and-import.js', 'utf8'), page);
  const path = '/v1/agents/import';
  Object.assign(page, {
    pageHold: fn => fn(), pagePerson: 'first-student', myAccount: {}, pagePersonIs() {}, sfDrop() {},
    pageReloadTimer: 0, clearTimeout, calls: (method, route) => page.__calls.filter(c => c.method === method && c.path === route),
    eq: (description, actual, expected) => expect(actual, description).toEqual(expected),
    async importAgentFile() {
      const post = () => page.fetch(path, { method: 'POST' });
      expect((await post()).status).toBe(409);
      await post();
    },
  });
  await expect(page.T.accountReplyImport()).rejects.toThrow('no question or retry for the previous file');
  expect(page.__pendingReplies.size).toBe(0);
});
