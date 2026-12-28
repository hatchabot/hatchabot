/**
 * The web page's own functions (web/index.html as shipped) against a small
 * made-up DOM: what a press or a read does when its dialog was closed and
 * opened again (on another agent, another repo) before the answer came, and
 * what a few settings say (audit of v2.170.1, 2026-10-29: HB-0265, HB-0283,
 * HB-0350 to HB-0353, HB-0367). The click-through (scripts/ui-clickthrough.mjs,
 * its audit… scenarios) drives the same paths in a real browser. Agents are
 * the invented household's; addresses are example.org.
 */
import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { pageLatest, pageMarkup } from './helpers/pageMarkup.js';
import { readPage, readPageScripts } from '../scripts/page-source.mjs';
import { mergeConfig, type AppManifest } from '../src/orchestrator/apps/apps.js';
import { until } from './helpers/until.js';

const html = readPage(new URL('../web/index.html', import.meta.url).pathname); // with its scripts (web/app/, HB-0811)
const scripts = readPageScripts(new URL('../web/index.html', import.meta.url).pathname);
const js = scripts.map(s => s.code).join('\n');
function source(name: string): string {
  const m = new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^\\}`, 'm').exec(js);
  if (!m) throw new Error(`no function ${name} in web/index.html`);
  return m[0];
}
/** The page's own markup helpers (html`…`, raw) and onAction (its event-action attributes), with esc as the sandboxes stub it. */
const markup = pageMarkup((v: unknown) => String(v ?? ''));
const onAction = vm.runInNewContext(`(${source('onAction')})`, markup);

type El = Record<string, any>;
function element(): El {
  let inner = '';
  return {
    // As a browser's does, innerHTML takes a value's text: html`…` is a String object (web/app/core.js).
    get innerHTML() { return inner; }, set innerHTML(v: unknown) { inner = String(v); },
    value: '', textContent: '', hidden: false, disabled: false, checked: false, title: '', style: {}, dataset: {},
    isConnected: true, open: false, focus() {}, querySelectorAll: () => [], addEventListener() {}, scrollIntoView() {},
    showModal() { this.open = true; }, close() { this.open = false; },
  };
}
type Call = { url: string; method?: string; body?: any };
function gate<T = unknown>() {
  let open!: (v: T) => void, fail!: (error: Error) => void;
  const p = new Promise<T>((res, rej) => { open = res; fail = rej; });
  return { p, open, fail };
}

/** The named page functions in a context of their own, with `extra` as its globals. */
function page(names: string[], extra: Record<string, unknown> = {}) {
  const nodes = new Map<string, El>();
  // A dialog the test gives as a global is the one $() finds: in a browser an element's id is a property of window too.
  const $ = (id: string): El => { if (/Dlg$/.test(id) && Object.hasOwn(c, id)) return c[id]; if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id)!; };
  const calls: Call[] = [];
  const toasts: string[] = [], notices: string[] = [];
  const c: any = vm.createContext({
    registerActions() {}, registerPageHooks() {}, AbortController, AbortSignal, queueMicrotask,
    pendingQuestions: new WeakMap(), ownerLifetimes: new Map(), displayedSecrets: new WeakMap(), pageSecretOwner: new Map(), pageSecretShownAs: new Map(),
    backupResolve: null, recoveryResolve: null, // what waits on the codes a dialog shows (HB-1971)
    displayedOwner: extra.pagePerson ?? 'first', listVerification: null,
    $, console, Intl, Date, Math, JSON, String, Number, Promise, Set, Map, encodeURIComponent, setTimeout: () => 0, clearTimeout() {},
    ...markup, esc: (v: unknown) => String(v ?? ''), jsq: (v: unknown) => String(v ?? ''), onAction,
    api: async (url: string, init: { method?: string; body?: unknown } = {}) => { calls.push({ url, ...init }); return {}; },
    toast: (m: string) => toasts.push(m), confirm: () => true, prompt: () => '', refresh: async () => {},
    // The page's own dialog (askConfirm, askText: HB-1626), answered as the browser's box was, by this page's confirm and prompt.
    askConfirm: async (text: string) => c.confirm(text), askText: async (text: string, o?: { value?: string }) => c.prompt(text, o?.value ?? ''),
    askNotice: async (text: string) => { notices.push(text); }, pageHold: (fn: () => unknown) => fn(),
    pageCodesTurns: { backup: Promise.resolve(), recovery: Promise.resolve() }, // one request for codes of a kind at a time (HB-0523 review)
    hosts: [{ id: 'h1', kind: 'local' }], profiles: [{ id: 'p1', name: 'Household plan' }],
    agents: [{ id: 'a1', name: 'Homework Helper' }, { id: 'a2', name: 'Soccer Schedule' }],
    document: { querySelectorAll: () => [] },
    latest: pageLatest(), // the page's newest-answer turns (web/app/core.js, HB-1624)
    ...extra,
  });
  for (const n of ['withBusy', 'trackQuestion', 'pageRequest', 'setRequestOwner', 'ownerSignal', 'openingRequest', 'dialogOpening', 'renewDialogOpening', 'verifyListIdentity', 'acceptedListRows', 'sfKeepIssuedCodes', 'pageCodesTurn', 'pageSecretLost', 'pageCodesIssued', 'pageCodesDisplaced', 'pageSecretWaiter', 'pageSecretOver', 'pageSecretAway', ...names]) vm.runInContext(source(n), c); // a button kept busy as the page keeps it (HB-1626); only a person's newest codes of a kind are shown (HB-1971)
  return { c, $, calls, toasts, notices };
}

/** Reopen through the shipped Settings entry point. Only the unrelated pane loaders are idle. */
function settingsOpening(c: any) {
  Object.assign(c, {
    profiles: [], forgetSourceRows() {}, showTab() {}, loadSourceUsage() {}, aiKindChanged() {},
    loadMyAccount: async () => {}, renderAiList() {}, loadMediaKey() {}, loadSearchKey() {}, loadClasses() {}, renderPeers() {},
  });
  vm.runInContext(source('openAiDlg'), c);
}

function realQuestions(c: any) {
  Object.assign(c, { confirmTurn: Promise.resolve(), confirmAnswer: null, pendingQuestions: new WeakMap() });
  vm.runInContext([source('askConfirm'), source('askInConfirmDlg'), source('trackQuestion'),
    js.match(/^function confirmPick\(yes\).*$/m)![0]].join('\n'), c);
}

it('replacing a Send draft cancels its challenged POST before a retry', async () => {
  const challenge = gate(), sent: string[] = [];
  const { c, $ } = page([], {
    AbortController, pagePerson: 'synthetic-owner', pagePersonAway: false, pageSignedOut: false,
    v2Find: (id: string) => ({ id }), v2Mine: () => true,
    api: async (url: string, opts?: { retrySignal?: AbortSignal }) => {
      if (url.endsWith('/send')) {
        sent.push(url);
        await challenge.p;
        opts?.retrySignal?.throwIfAborted();
        sent.push(url);
      }
      return {};
    },
  });
  vm.runInContext(scripts.find(s => s.src === 'templates.js')!.code, c);
  c.openSendAgent('a1', 'Homework Helper');
  $('sendToEmail').value = 'first@example.com';
  const first = c.doSendAgent();
  expect(sent).toEqual(['/v1/agents/a1/send']);
  $('sendAgentDlg').close();
  c.openSendAgent('a2', 'Soccer Schedule');
  challenge.open({}); await first;
  expect(sent).toEqual(['/v1/agents/a1/send']);
  expect($('sendAgentDlg').open).toBe(true);
});

it('changing accounts clears the report draft and invalidates its outstanding read', async () => {
  const reply = gate(), order: string[] = [];
  const { c, $ } = page(['registerPageHooks', 'runPageHooks', 'pageClearLast', 'pagePersonIs', 'pageSessionEnded'], {
    pagePerson: 'first', pagePersonAway: false, pageSignedOut: false, api: () => reply.p,
    clearSecurityNotice() { order.push('notice'); }, sfPending: null, pageCleared: false, pageReloadWanted: false,
    pageSecretsBack() {}, pageReloadWhenQuiet() { order.push('reload'); }, window: {}, pageSecretsPutAway() {}, sfDrop() {},
    console: { error() {} }, sfCloseTotp() {}, recoveryCodeClosed() {}, addEventListener() {},
    document: { addEventListener() {}, querySelectorAll: () => [] },
  });
  vm.runInContext(js.match(/^const pageEvents = \{[\s\S]*?^\};/m)![0], c);
  c.registerPageHooks('broken', { accountLeaving() { order.push('broken'); throw new Error('missing element'); } });
  c.bpClose = () => $('bpDlg').close();
  c.v2VoiceForget = () => order.push('voice');
  c.v2SkillsForget = () => order.push('skills');
  vm.runInContext(scripts.find(s => s.src === 'channels.js')!.code.match(/^registerPageHooks\([\s\S]*?^\}\);/m)![0], c);
  c.registerPageHooks('observer', { accountChanged() { order.push('changed'); } });
  const start = scripts.find(s => s.src === 'start.js')!.code;
  // Load the report feature, including its own registrations, before the page's startup calls.
  vm.runInContext(start.slice(0, start.indexOf('\ninitV2();')), c);
  $('reportDrafts').replaceChildren = () => { $('reportDrafts').textContent = ''; };
  $('reportDrafts').textContent = 'First draft';
  $('reportTitle').value = 'First title';
  $('reportBody').value = 'First details';
  vm.runInContext("reportCur = { id: 'first' }", c);
  const reading = c.reportShow('second');
  $('bpDlg').showModal();
  c.pagePersonIs('second');
  expect(order).toEqual(['notice', 'broken', 'voice', 'skills', 'changed', 'reload']);
  expect($('bpDlg').open).toBe(false);
  expect(c.pageReloadWanted).toBe(true);
  $('bpDlg').showModal();
  c.pageSessionEnded();
  expect([c.pageSignedOut, c.pagePersonAway, $('bpDlg').open]).toEqual([true, true, false]);
  expect(vm.runInContext('[reportCur, reportLoading]', c)).toEqual([null, null]);
  reply.open({ id: 'second', title: 'Old reply', body: 'Old details' });
  await reading;
  expect([$('reportTitle').value, $('reportBody').value, $('reportRTitle').value, $('reportDrafts').textContent])
    .toEqual(['', '', '', '']);
});

it('refuses to register a markup action whose handler is not callable', () => {
  const { c } = page(['registerActions'], { pageActions: Object.create(null) });
  expect(() => c.registerActions({ pick: undefined })).toThrow(/pick/);
  expect(Object.hasOwn(c.pageActions, 'pick')).toBe(false);
});

it('one sign-in registration issues one notice read on the first meta dispatch', () => {
  let reads = 0;
  const { c } = page(['registerPageHooks', 'runPageHooks'], { bindAccountWrite() {}, signInFailure() {}, loadSecurityNotices() { reads++; } });
  vm.runInContext(js.match(/^const pageEvents = \{[\s\S]*?^\};/m)![0], c);
  const hooks = scripts.find(s => s.src === 'signin.js')!.code.match(/^registerPageHooks\([\s\S]*?^\}\);/m)![0];
  vm.runInContext(hooks, c);
  expect(() => c.registerPageHooks('signin', { fleetMetaRefresh() { reads++; } })).toThrow(/duplicate/i);
  c.runPageHooks('fleetMetaRefresh', true);
  expect(reads).toBe(1);
});

function poolPage(names: string[], extra: Record<string, unknown>) {
  const view = page(['setPoolCount', 'agentTelegramChanged', 'runPageHooks', 'registerPageHooks', ...names], {
    AbortController, setupLifetime: new AbortController(), ...extra,
  });
  vm.runInContext(js.match(/^const pageEvents = \{[\s\S]*?^\};/m)![0], view.c);
  vm.runInContext(scripts.find(s => s.src === 'create.js')!.code.match(/^registerPageHooks\([\s\S]*?^\}\);/m)![0], view.c);
  return view;
}

it.each([false, true])('the open form gets an older pool success when a newer read fails first: %s', async failFirst => {
  const older = gate(), newer = gate(), replies = [older, newer];
  const { c, $ } = poolPage(['refreshPoolCount'], { poolAvail: 0, myAccount: {}, api: () => replies.shift()!.p });
  $('createDlg').showModal(); $('agentTelegram').checked = true;
  const first = c.refreshPoolCount(), second = c.refreshPoolCount();
  const fail = async () => { newer.open(Promise.reject(new Error('offline'))); await second; };
  if (failFirst) await fail();
  older.open({ availableBots: 4 }); await first;
  if (!failFirst) await fail();
  expect([c.poolAvail, $('agentPoolCount').textContent, $('agentPoolRow').style.display, $('agentPoolEmptyNote').hidden])
    .toEqual([4, '(4 ready)', 'flex', true]);
});

it('a slow positive pool count cannot replace a newer empty count', async () => {
  const older = gate(), newer = gate(), replies = [older, newer];
  const { c } = poolPage(['refreshPoolCount'], { poolAvail: 4, api: () => replies.shift()!.p });
  const first = c.refreshPoolCount(), second = c.refreshPoolCount();
  newer.open({ availableBots: 0 }); await second;
  older.open({ availableBots: 7 }); await first;
  expect(c.poolAvail).toBe(0);
});

it.each([false, true])('a confirmed park reconciles current stock, with a concurrent poll: %s', async concurrent => {
  const older = gate(), fresh = gate(), reconciling = gate<void>(), reads = [older, fresh];
  const drawn: number[] = [];
  const { c, $ } = poolPage(['refreshPoolCount', 'wizardAddBot'], {
    poolAvail: 0, setupRedraw() { drawn.push(c.poolAvail); }, renderSetup() { drawn.push(c.poolAvail); },
    api: (_url: string, opts?: { method?: string }) => {
      if (opts?.method === 'POST') return { username: 'homework_helper_bot', availableBots: 1 };
      const read = reads.shift()!;
      if (read === fresh) reconciling.open();
      return read.p;
    },
  });
  $('wizBotToken').value = 'made-up-setup-bot';
  const read = c.refreshPoolCount(), park = c.wizardAddBot();
  await reconciling.p;
  older.open({ availableBots: 5 }); await read;
  expect(c.poolAvail).toBe(1);
  if (concurrent) {
    const poll = gate();
    reads.push(poll);
    const pending = c.refreshPoolCount();
    poll.open({ availableBots: 0 }); await pending;
  }
  fresh.open({ availableBots: 0 }); await park;
  expect(drawn).toEqual([1, 0]);
  expect(c.poolAvail).toBe(0);
  expect(reads).toHaveLength(0);
});

it('a park challenge after a collapse and reopen sends the original token only once', async () => {
  const challenge = gate<void>(), posts: string[] = [];
  const { c, $ } = poolPage(['wizardAddBot', 'noteSetupOpen', 'resetSetupOpening'], {
    setupOpen: true,
    api: async (_url: string, opts: { body: {token: string}; retrySignal: AbortSignal }) => {
      posts.push(opts.body.token);
      await challenge.p;
      opts.retrySignal?.throwIfAborted();
      posts.push(opts.body.token);
    },
  });
  $('wizBotToken').value = 'first-draft';
  const park = c.wizardAddBot();
  c.noteSetupOpen(false); c.noteSetupOpen(true);
  $('wizBotToken').value = 'next-draft';
  challenge.open(); await park;
  expect(posts).toEqual(['first-draft']);
  expect($('wizBotToken').value).toBe('next-draft');
});

it.each(['account', 'opening'])('a park confirmed after changing %s leaves the new form alone', async kind => {
  const posted = gate(), next = gate(), fresh = gate(), reads = [next, fresh];
  let redraws = 0;
  const { c, $, toasts } = poolPage(['wizardAddBot', 'refreshPoolCount', 'noteSetupOpen', 'resetSetupOpening'], {
    poolAvail: 0, setupOpen: true, setupRedraw() { redraws++; },
    api: (_url: string, opts?: {method?: string}) => opts?.method === 'POST' ? posted.p : reads.shift()!.p,
  });
  $('wizBotToken').value = 'first-draft';
  const park = c.wizardAddBot();
  if (kind === 'account') c.latest('pageSession');
  else { c.noteSetupOpen(false); c.noteSetupOpen(true); }
  $('wizBotToken').value = 'next-draft';
  const read = c.refreshPoolCount();
  $('wizBotBtn').disabled = true; // the next opening has a press of its own in flight
  posted.open({ availableBots: 1 }); fresh.open({ availableBots: 4 }); await park;
  if (kind === 'account') expect(c.poolAvail).toBe(0);
  next.open({ availableBots: 4 }); await read;
  expect([c.poolAvail, $('wizBotToken').value, $('wizBotBtn').disabled, redraws, toasts]).toEqual([4, 'next-draft', true, 0, []]);
});

function usagePage(api: (url: string) => unknown) {
  const view = page([], { document: { addEventListener() {} }, api });
  vm.runInContext(scripts.find(s => s.src === 'spend.js')!.code, view.c);
  view.c.usageHTML = (value: string) => value;
  return view;
}

it('Usage keeps the latest read when the same agent is reopened and refreshed', async () => {
  const first = gate(), reopened = gate(), refreshed = gate();
  const replies = [first, reopened, refreshed];
  const { c, $ } = usagePage(() => replies.shift()!.p);
  const old = c.openUsage('a1', 'Homework Helper');
  $('usageDlg').close();
  const again = c.openUsage('a1', 'Homework Helper');
  const refresh = c.loadUsage();
  refreshed.open('latest totals'); await refresh;
  expect($('usageBody').innerHTML).toBe('latest totals');
  reopened.open('older totals'); await again;
  first.open('first opening'); await old;
  expect($('usageBody').innerHTML).toBe('latest totals');
});

it.each(['refresh', 'close'])('drops a pending spend chart after Usage %s', async (end) => {
  const totals = gate(), chart = gate(), box = element();
  box.dataset.agent = 'a1';
  let reads = 0;
  const { c, $ } = usagePage(url => url.startsWith('/v1/usage/spend') ? chart.p : ++reads === 1 ? 'first totals' : totals.p);
  $('usageBody').querySelectorAll = () => [box];
  const loadChart = c.loadSpendChart;
  let completion: Promise<void> | undefined;
  c.loadSpendChart = (...args: unknown[]) => completion = loadChart(...args);
  c.drawSpendChart = () => { box.textContent = 'old chart'; };
  await c.openUsage('a1', 'Homework Helper');
  expect(completion).toBeDefined();
  const refresh = end === 'refresh' ? c.loadUsage() : $('usageDlg').close();
  chart.open({}); await completion;
  expect(box.textContent).toBe('');
  $('usageBody').querySelectorAll = () => [];
  totals.open('fresh totals'); await refresh;
});

describe('an agent left DELETING (HB-0265)', () => {
  it('still has Delete at the foot of its Overview, and says it finishes the delete', () => {
    const sheet = scripts.find(s => s.src === 'sheet.js')!.code;
    const ctx = { registerActions() {}, registerPageHooks() {}, ...markup, $: () => element(), latest: pageLatest(), jsq: String, esc: String, onAction, v2PlaceInGroup: () => undefined, v2Status: () => ({ why: [] }), TEMPLATE_WHY: 'fixture', v2Mine: () => false, document: { addEventListener() {} },
      profiles: [], hosts: [], agents: [], agentNotices: () => '', gatewayHandoverNotice: () => '', v2OpGoing: () => false, v2ChannelKinds: () => [], V2_NEW_GROUP: 'new', v2Sort: { key: 'manual' } };
    // Its markup as text: renderV2Pane draws with html`…`, a String object (web/app/core.js).
    const drawn = vm.runInNewContext(sheet + '\nrenderV2Pane', ctx);
    const pane = (...args: unknown[]) => String(drawn(...args));
    const deleting = pane({ id: 'a1', name: 'Homework Helper', state: 'DELETING' }, 'overview');
    expect(deleting).toContain('data-on-click="v2Leave del" data-on-click-args="[[],["a1","Homework Helper"]]"');
    expect(deleting).toContain('Delete… finishes it');
    expect(deleting).not.toContain('📥 Archive');
    const stopped = pane({ id: 'a1', name: 'Homework Helper', state: 'STOPPED' }, 'overview');
    expect(stopped).toContain('Delete…');
    expect(stopped).not.toContain('finishes it');
  });
});

describe('Try on agents (HB-0350)', () => {
  it('rebuilds with the Chat → Memory checkpoint its question promises', async () => {
    const { c, calls } = page(['runTryOnAgents'], {
      tryState: { tag: 'hatchabot-runtime:candidate', picked: new Set(['a1', 'a2']) }, tryDlg: element(), updateTryBtn() {}, loadRuntimeImages: async () => {},
      agents: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING' }, { id: 'a2', name: 'Soccer Schedule', state: 'RUNNING' }],
    });
    let asked = '';
    c.confirm = (s: string) => { asked = s; return true; };
    await c.runTryOnAgents();
    expect(asked).toContain('Chat → Memory runs first');
    expect(calls.filter((x) => x.url.endsWith('/rebuild')).map((x) => [x.url, x.body])).toEqual([
      ['/v1/agents/a1/rebuild', { checkpoint: true, stoppedWaits: true }], ['/v1/agents/a2/rebuild', { checkpoint: true, stoppedWaits: true }]]);
  });
});

const APP_FNS = ['openAppDlg', 'appRead', 'appGo', 'appValues', 'appConnPicked', 'appConnMismatch', 'appSharedOk', 'appSharedClashes', 'appAttachProblem'];
function appPage(extra: Record<string, unknown> = {}) {
  const p = page(APP_FNS, {
    appDlgMode: 'create', appDlgAgent: null, appInspected: null, appConns: [], appDlgGen: 0,
    appDlg: element(), v2Find: (id: string) => ({ id, name: id === 'a1' ? 'Homework Helper' : 'Soccer Schedule' }),
    sourceOptionLabel: (x: { name: string }) => x.name, v2AgentId: null, v2LoadApp: async () => {}, ...extra,
  });
  return p;
}
const MAN = (name: string) => ({ app: name.toLowerCase().replace(/\W/g, ''), name, tasks: [], config: { fields: [] } });

describe('the app dialog: a read that answers late (HB-0351)', () => {
  it('lands nowhere when the dialog was opened again on another agent', async () => {
    const { c, $ } = appPage();
    c.openAppDlg('install', 'a1');
    $('appSource').value = '~/demoapp';
    const g = gate<unknown>();
    c.api = () => g.p;
    const reading = c.appRead();
    c.openAppDlg('install', 'a2');
    $('appSource').value = '~/otherapp';
    g.open({ manifest: MAN('Demo App'), sha: 'c0ffee01', ask: [{ key: 'mode', default: 'shadow' }] });
    await reading;
    expect(c.appInspected).toBeNull();
    expect($('appGoBtn').disabled).toBe(true);
    expect($('appInfo').innerHTML).not.toContain('Demo App');
    expect($('appForm').innerHTML).toBe('');
    expect($('appReadBtn').disabled).toBe(false);
  });

  it('lands nowhere when another repo was read since, even if it fails after', async () => {
    const { c, $ } = appPage();
    c.openAppDlg('install', 'a1');
    const first = gate<unknown>(), second = gate<unknown>();
    const answers = [first.p, second.p];
    c.api = () => answers.shift();
    $('appSource').value = '~/demoapp';
    const a = c.appRead();
    $('appSource').value = '~/otherapp';
    const b = c.appRead();
    second.open({ manifest: MAN('Other App'), sha: 'feedc0de', ask: [] });
    await b;
    first.open({ manifest: MAN('Demo App'), sha: 'c0ffee01', ask: [] });
    await a;
    expect(c.appInspected.source).toBe('~/otherapp');
    expect($('appInfo').innerHTML).toContain('Other App');
    expect($('appGoBtn').disabled).toBe(false);
  });
});

describe('the app dialog: Install (HB-0283)', () => {
  it('installs on the agent, repo and values it was pressed for, and leaves the dialog opened since alone', async () => {
    const { c, $, calls } = appPage();
    c.openAppDlg('install', 'a1');
    c.appInspected = { source: '~/demoapp', manifest: MAN('Demo App'), ask: [{ key: 'mailbox', type: 'email', required: true }], connections: [] };
    $('appF_mailbox').value = 'helper@example.org';
    $('appConn').value = 'c2';
    c.appConns = [{ id: 'c2', kind: 'google', email: 'helper@example.org', attachedTo: [] }];
    const attach = gate<unknown>();
    c.api = async (url: string, init: { method?: string; body?: unknown } = {}) => { calls.push({ url, ...init }); return calls.length === 1 ? attach.p : {}; };
    const going = c.appGo();
    c.appDlg.close();
    c.openAppDlg('install', 'a2');
    c.appInspected = { source: '~/otherapp', manifest: MAN('Other App'), ask: [{ key: 'colour' }] };
    $('appGoBtn').disabled = false;
    attach.open({ attached: true, live: true });
    await going;
    expect(calls.map((x) => [x.url, x.body])).toEqual([
      ['/v1/agents/a1/connections/attach', { connectionId: 'c2' }],
      ['/v1/agents/a1/app', { source: '~/demoapp', values: { mailbox: 'helper@example.org' } }],
    ]);
    expect(c.appDlg.open).toBe(true);
    expect(c.appDlgAgent).toBe('a2');
    expect($('appGoBtn').disabled).toBe(false);
  });

  it('says a failure in a toast, not in the dialog opened since', async () => {
    const { c, $, toasts } = appPage();
    c.openAppDlg('install', 'a1');
    c.appInspected = { source: '~/demoapp', manifest: MAN('Demo App'), ask: [] };
    let fail!: (e: Error) => void;
    c.api = () => new Promise((_, rej) => { fail = rej; });
    const going = c.appGo();
    // The install is sent once the press's question is answered (none here: the page's own dialog, HB-1626).
    for (let i = 0; i < 20 && !fail; i++) await Promise.resolve();
    c.appDlg.close();
    c.openAppDlg('install', 'a2');
    fail(Object.assign(new Error('Its tests failed.'), { data: { test: { output: 'made-up test output' } } }));
    await going;
    expect(toasts.at(-1)).toBe('Demo App was not installed: Its tests failed.');
    expect($('appErr').textContent).toBe('');
    expect($('appOut').hidden).toBe(true);
  });

  it('a failed attach names the account picked when Install was pressed, not the one picked since', async () => {
    const { c, $, toasts } = appPage();
    c.openAppDlg('install', 'a1');
    c.appInspected = { source: '~/demoapp', manifest: MAN('Demo App'), ask: [], connections: [] };
    c.appConns = [{ id: 'c1', kind: 'google', email: 'first@example.org', attachedTo: [] }];
    $('appConn').value = 'c1';
    const attach = gate<unknown>();
    c.api = () => attach.p;
    const going = c.appGo();
    c.appDlg.close();
    c.openAppDlg('install', 'a2');
    c.appConns = [{ id: 'c2', kind: 'google', email: 'second@example.org', attachedTo: [] }];
    $('appConn').value = 'c2';
    attach.open({ attached: false, error: 'denied' });
    await going;
    expect(toasts.at(-1)).toBe('Demo App was not installed: first@example.org was not attached (denied), so nothing was installed. Try again.');
  });

  it("an account another agent runs the app on is asked about first: No sends nothing and gives Install back; Yes installs with the press's account (HB-1626)", async () => {
    const { c, $, calls } = appPage();
    c.openAppDlg('install', 'a1');
    const MAIL = [{ kind: 'google', purpose: 'its mailbox', field: 'mailbox' }];
    c.appInspected = { source: '~/demoapp', manifest: { ...MAN('Demo App'), connections: MAIL }, ask: [], connections: MAIL };
    c.appConns = [{ id: 'c1', kind: 'google', email: 'helper@example.org', attachedTo: [{ id: 'a2', name: 'Soccer Schedule', state: 'RUNNING', app: 'demoapp' }] }];
    $('appConn').value = 'c1';
    $('appF_mailbox').value = 'helper@example.org'; // the field that names the account agrees with it
    // The server's answer (HB-0268): which copies the install's own check finds on that account.
    const checks: unknown[] = [];
    c.api = async (url: string, init: { method?: string; body?: unknown } = {}) => {
      if (url === '/v1/apps/shared-check') { checks.push(init.body); return { email: 'helper@example.org', clashes: ['Soccer Schedule'] }; }
      calls.push({ url, ...init }); return url.endsWith('/attach') ? { attached: true, live: true } : {};
    };
    const asked: string[] = [];
    let answer: ((yes: boolean) => void) | undefined;
    c.askConfirm = (q: string) => { asked.push(q); return new Promise<boolean>((res) => { answer = res; }); };
    const asking = async () => { const a = await until('the question is asked', () => answer); answer = undefined; return a!; };
    const no = c.appGo();
    expect($('appGoBtn').disabled).toBe(true); // held from the press, while it asks
    (await asking())(false); await no;
    expect(asked).toEqual(['Soccer Schedule already runs Demo App on helper@example.org. Both would answer every email. Install it here anyway?']);
    expect(checks).toEqual([{ app: 'demoapp', connectionId: 'c1', agentId: 'a1' }]);
    expect([calls, $('appGoBtn').disabled]).toEqual([[], false]);
    const yes = c.appGo();
    $('appConn').value = 'c9'; // changed while it asked: the press's account is the one attached
    (await asking())(true); await yes;
    expect(calls.map((x) => [x.url, x.body])).toEqual([
      ['/v1/agents/a1/connections/attach', { connectionId: 'c1' }],
      ['/v1/agents/a1/app', { source: '~/demoapp', values: {}, allowShared: true }],
    ]);
  });

  it('no question when the server finds no copy on the account, though one is attached; by attachment when it cannot be asked (HB-0268)', async () => {
    const { c, $, calls } = appPage();
    c.openAppDlg('install', 'a1');
    const MAIL = [{ kind: 'google', purpose: 'its mailbox', field: 'mailbox' }];
    c.appInspected = { source: '~/demoapp', manifest: { ...MAN('Demo App'), connections: MAIL }, ask: [], connections: MAIL };
    c.appConns = [{ id: 'c1', kind: 'google', email: 'helper@example.org', attachedTo: [{ id: 'a2', name: 'Soccer Schedule', state: 'RUNNING', app: 'demoapp' }] }];
    $('appConn').value = 'c1';
    $('appF_mailbox').value = 'helper@example.org'; // the field that names the account agrees with it
    let reachable = true;
    c.api = async (url: string, init: { method?: string; body?: unknown } = {}) => {
      if (url === '/v1/apps/shared-check') { if (!reachable) throw new TypeError('Failed to fetch'); return { email: 'helper@example.org', clashes: [] }; }
      calls.push({ url, ...init }); return url.endsWith('/attach') ? { attached: true, live: true } : {};
    };
    const asked: string[] = [];
    c.askConfirm = async (q: string) => { asked.push(q); return false; };
    await c.appGo();
    expect(asked).toEqual([]);
    expect(calls.find((x) => x.url === '/v1/agents/a1/app')?.body).toEqual({ source: '~/demoapp', values: {} });
    reachable = false;
    c.openAppDlg('install', 'a1');
    c.appInspected = { source: '~/demoapp', manifest: { ...MAN('Demo App'), connections: MAIL }, ask: [], connections: MAIL };
    $('appConn').value = 'c1'; $('appF_mailbox').value = 'helper@example.org';
    await c.appGo();
    expect(asked).toEqual(['Soccer Schedule already runs Demo App on helper@example.org. Both would answer every email. Install it here anyway?']);
  });

  it('a new agent from a repo takes the name, source and Telegram choice as they were when Create was pressed', async () => {
    const { c, $, calls } = appPage({ profiles: [{ id: 'p1', name: 'Household plan' }, { id: 'p2', name: 'Second source' }] });
    c.openAppDlg('create');
    c.appInspected = { source: '~/demoapp', manifest: { ...MAN('Demo App'), chat: 'Run in {app_dir}.' }, ask: [] };
    $('appName').value = 'Garden Helper'; $('appProfile').value = 'p2'; $('appTelegram').checked = false;
    const chat = gate<unknown>();
    c.api = async (url: string, init: { method?: string; body?: unknown } = {}) => { calls.push({ url, ...init }); return calls.length === 1 ? chat.p : url === '/v1/agents' ? { id: 'new1' } : {}; };
    const going = c.appGo();
    c.appDlg.close();
    c.openAppDlg('create');
    $('appName').value = 'Something Else'; $('appProfile').value = 'p1'; $('appTelegram').checked = true;
    chat.open({ chat: 'Run in the app folder.' });
    await going;
    const made = calls.find((x) => x.url === '/v1/agents');
    expect(made?.body).toMatchObject({ name: 'Garden Helper', aiProfileId: 'p2', telegram: false });
    expect(calls.find((x) => x.url === '/v1/agents/new1/app/pending')?.body).toEqual({ source: '~/demoapp', values: {}, fromCreation: true });
    expect(c.appDlg.open).toBe(true);
  });
});

describe('the app form: on/off defaults (HB-0352)', () => {
  it('ticks a bool field as the server reads its default', async () => {
    const defaults: Array<[string, unknown]> = [['quiet', 'false'], ['dry', 'off'], ['slow', 'No'], ['zero', '0'], ['loud', 'yes'], ['fast', true], ['on1', ' TRUE '], ['none', undefined]];
    const ask = defaults.map(([key, d]) => ({ key, type: 'bool' as const, ...(d === undefined ? {} : { default: d }) }));
    const m = { app: 'demoapp', name: 'Demo App', tasks: [], config: { file: 'config.json', fields: ask } } as unknown as AppManifest;
    const { c, $ } = appPage();
    c.openAppDlg('create');
    $('appSource').value = '~/demoapp';
    c.api = async () => ({ manifest: m, sha: 'c0ffee01', ask });
    await c.appRead();
    const form = $('appForm').innerHTML as string;
    const ticked = (key: string) => new RegExp(`id="appF_${key}"[^>]*checked`).test(form);
    const server = mergeConfig(m, { slug: 'demo', name: 'Demo' } as never, {}, {}).config;
    for (const [key] of defaults) expect([key, ticked(key)]).toEqual([key, server[key] === true]);
    expect(defaults.filter(([k]) => ticked(k)).map(([k]) => k)).toEqual(['loud', 'fast', 'on1']);
  });
});

describe('the icon dialog (HB-0367)', () => {
  it("a save that ends after the dialog was opened on another agent leaves that opening alone", async () => {
    const dlg = element();
    const { c, $, calls } = page(['openV2Icon', 'v2IconSave'], {
      v2IconFor: null, v2IconColor: null, v2IconIdeasShown: [], v2IconDlg: dlg, V2_EMOJI: [],
      v2Find: (id: string) => ({ id, name: id === 'a1' ? 'Homework Helper' : 'Soccer Schedule' }), v2ColorFor: () => '#5a7fd6',
      v2RenderSwatches() {}, v2IconDrawPreview() {},
    });
    c.openV2Icon('a1');
    $('v2IconInput').value = '🐣';
    const g = gate<unknown>();
    c.api = async (url: string, init: { method?: string; body?: unknown } = {}) => { calls.push({ url, ...init }); return g.p; };
    const saving = c.v2IconSave(element());
    dlg.close();
    c.openV2Icon('a2');
    $('v2IconInput').value = '🏡';
    g.open({});
    await saving;
    expect(calls.map((x) => [x.url, x.body.icon])).toEqual([['/v1/agents/a1', '🐣']]);
    expect(dlg.open).toBe(true);
    expect(c.v2IconFor).toBe('a2');
  });

  it("a save that ends after the dialog was opened again leaves that opening's Save button as it is", async () => {
    const dlg = element();
    const { c, $, calls } = page(['openV2Icon', 'v2IconSave'], {
      v2IconFor: null, v2IconColor: null, v2IconIdeasShown: [], v2IconDlg: dlg, V2_EMOJI: [],
      v2Find: (id: string) => ({ id, name: id === 'a1' ? 'Homework Helper' : 'Soccer Schedule' }), v2ColorFor: () => '#5a7fd6',
      v2RenderSwatches() {}, v2IconDrawPreview() {},
    });
    const btn = $('v2IconSaveBtn');
    const [one, two] = [gate<unknown>(), gate<unknown>()];
    c.api = async (url: string, init: { method?: string; body?: unknown } = {}) => { calls.push({ url, ...init }); return (calls.length === 1 ? one : two).p; };
    c.openV2Icon('a1');
    const first = c.v2IconSave(btn);
    expect(btn.disabled).toBe(true);
    dlg.close();
    c.openV2Icon('a2');
    expect(btn.disabled).toBe(false);
    const second = c.v2IconSave(btn);
    one.open({});
    await first;
    expect(btn.disabled).toBe(true);
    two.open({});
    await second;
    expect(btn.disabled).toBe(false);
    expect(calls.map((x) => x.url)).toEqual(['/v1/agents/a1', '/v1/agents/a2']);
  });

  it('still closes its own opening when the save ends', async () => {
    const dlg = element();
    const { c, $ } = page(['openV2Icon', 'v2IconSave'], {
      v2IconFor: null, v2IconColor: null, v2IconIdeasShown: [], v2IconDlg: dlg, V2_EMOJI: [],
      v2Find: (id: string) => ({ id, name: 'Homework Helper' }), v2ColorFor: () => '#5a7fd6', v2RenderSwatches() {}, v2IconDrawPreview() {},
    });
    c.openV2Icon('a1');
    $('v2IconInput').value = '🐣';
    await c.v2IconSave(element());
    expect(dlg.open).toBe(false);
  });
});

describe('Settings → Backups: the restore drill line (HB-0353)', () => {
  const LAST = { at: '2026-10-05T05:20:00Z', day: '2026-10-05', set: '2026-10-05', passed: true, checked: 3, restored: 3, failed: 0, database: 'ok', key: 'ok' };
  const draw = (d: unknown) => {
    const { c, $ } = page(['renderDrillRun'], { bkDrillTimer: null });
    c.renderDrillRun(d);
    return $('bkDrill');
  };
  it('says a newer failed run first, in the warning colour, ahead of the older pass', () => {
    const el = draw({ run: { status: 'error', startedAt: Date.parse('2026-10-09T05:10:00Z'), summary: 'Restoring 3 volumes\nThe newest backup could not be read' }, last: LAST });
    expect(el.textContent).toMatch(/^The latest restore drill failed: The newest backup could not be read\. Before it: Last drill 2026-10-05 on the 2026-10-05 backup: passed/);
    expect(el.style.color).toBe('var(--warn)');
  });
  it('a failed run whose own record was written is told by that record alone', () => {
    const el = draw({ run: { status: 'error', startedAt: Date.parse('2026-10-05T05:00:00Z'), summary: 'Restore drill failed (exit 1).' }, last: { ...LAST, passed: false, failed: 1 } });
    expect(el.textContent).toMatch(/^Last drill 2026-10-05 on the 2026-10-05 backup: failed/);
    expect(el.textContent).not.toContain('exit 1');
    expect(el.style.color).toBe('var(--warn)');
  });
  it('a pass with no failed run after it reads as before', () => {
    const el = draw({ run: { status: 'idle' }, last: LAST });
    expect(el.textContent).toMatch(/^Last drill 2026-10-05/);
    expect(el.style.color).toBe('');
  });
  it('a failed run with no drill before it says why, in the warning colour', () => {
    const el = draw({ run: { status: 'error', startedAt: 1, summary: 'Couldn\'t run the restore drill: spawn bash ENOENT' } });
    expect(el.textContent).toBe("No restore drill has run yet. Automatic drills are off. Couldn't run the restore drill: spawn bash ENOENT");
    expect(el.style.color).toBe('var(--warn)');
  });
});

it('Apply names the caller’s agent and its rebuild image reason, and counts other accounts anonymously', async () => {
  const reason = 'the rebuild lands on its image hatchabot-runtime:trial, which runs 2026.9.6';
  const { c, toasts } = page(['applyModelToSelected'], {
    applyModelState: { profileId: 'p1', model: 'claude-opus-5-5', extras: [] },
    document: { querySelectorAll: () => [{ checked: true, dataset: { id: 'a1' } }] },
    api: async () => ({ notSwitched: [{ id: 'a1', name: 'Garden Planner', why: 'runtime', reason }], othersHeld: 2 }),
    aiRowsDrawn: {}, renderAiList() {}, keptLimitsList: () => [],
  });
  await c.applyModelToSelected();
  expect(toasts[0]).toContain('Garden Planner (' + reason + ')');
  expect(toasts[0]).toContain('2 agents of other accounts');
  expect(toasts[0]?.split(reason)).toHaveLength(2);
});

describe('replies held across account and prompt changes', () => {
  function nextAccount(c: any) {
    c.latest('pageSession');
    c.pagePerson = 'second';
    c.setRequestOwner('second');
  }
  it('keeps a token reply out of the next account’s output and clipboard', async () => {
    const reply = gate(), copied: string[] = [];
    const { c, $ } = page(['newCliToken'], {
      pagePerson: 'first', api: () => reply.p, copyText: (v: string) => copied.push(v), loadCliTokens() {},
    });
    const work = c.newCliToken();
    nextAccount(c);
    reply.open({ token: 'fixture text' }); await work;
    expect([$('cliTokenOut').textContent, copied]).toEqual(['', []]);
  });
  it('skips the fallback copy when the clipboard answers after the account changes', async () => {
    const result = gate(), fallback: string[] = [];
    const { c } = page(['copyText'], {
      window: { isSecureContext: true }, navigator: { clipboard: { writeText: () => result.p } },
      document: { createElement: (name: string) => { fallback.push(name); } },
    });
    const work = c.copyText('fixture text', c.pageRequest().ok);
    nextAccount(c); result.fail(new Error('clipboard unavailable'));
    expect(await work).toBe(false);
    expect(fallback).toEqual([]);
  });
  it('discards an earlier account’s file decision before asking or uploading again', async () => {
    const reply = gate(), sent = gate(), questions: string[] = [];
    const { c } = page(['importAgentFile', 'imageDecision'], {
      pagePerson: 'first', importLifetime: new AbortController(), bindAccountWrite() {}, peekImportTemplate: async () => null,
      sfFetch: () => { sent.open(null); return reply.p; },
      askConfirm: (q: string) => { questions.push(q); return false; },
    });
    const work = c.importAgentFile(new Blob(['fixture']));
    await sent.p; nextAccount(c);
    reply.open(Response.json({ code: 'image_decision' }, { status: 409 })); await work;
    expect(questions).toEqual([]);
  });
  it.each([true, false])('ignores the image choice after its account changes (build %s)', async build => {
    const choice = gate(), asked = gate(), uploads: string[] = [], questions: string[] = [];
    const { c } = page(['importAgentFile', 'imageDecision'], {
      importLifetime: new AbortController(), bindAccountWrite() {}, peekImportTemplate: async () => null,
      sfFetch: (path: string) => { uploads.push(path); return Response.json({ code: 'image_decision', mayBuild: true }, { status: 409 }); },
      askConfirm: (q: string) => { questions.push(q); asked.open(null); return choice.p; },
    });
    const work = c.importAgentFile(new Blob(['fixture']));
    await asked.p; nextAccount(c); choice.open(build); await work;
    expect(questions).toHaveLength(1);
    expect(uploads).toEqual(['/v1/agents/import']);
  });
  it.each(['login', 'enrol', 'enrol-link'])('ignores a delayed %s refusal', async kind => {
    const reply = gate(), changes: string[] = [];
    const { c } = page(['signInFailure', 'requireRequestSession'], {
      pagePerson: 'first', window: {}, showLogin: () => changes.push('login'), sfShowBlock: () => changes.push('block'),
      openAiDlg: () => changes.push('settings'), setTimeout: (f: () => void) => f(),
    });
    const session = c.latest.now('pageSession');
    const request = reply.p.then(() => c.signInFailure({ path: '/v1/hosts', session, status: kind === 'login' ? 401 : 403,
      data: kind === 'login' ? { error: 'auth required' } : { secondFactor: kind } })).catch(() => {});
    nextAccount(c); reply.open(null); await request;
    expect(changes).toEqual([]);
  });
  function notesPage(stamped: string, seen: string, quota = false) {
    const reads: string[] = [], firstAccount = gate();
    const events = new EventTarget();
    let nextNotes = Promise.resolve({ version: stamped, releases: [{ version: stamped, date: '2026-01-01', sections: [] }] });
    const { c, $ } = page(['runPageHooks', 'registerPageHooks', 'loadMyAccount', 'pagePersonIs', 'pageSessionEnded'], {
      DEV: false, pagePerson: null, displayedOwner: null, pagePersonAway: false, pageSignedOut: false,
      pageCleared: false, sfPending: null, pageSecretOwner: new Map(), window: { HATCHABOT_VERSION: stamped },
      myAccount: {}, pageSecretsBack() {}, pageSecretsPutAway() {}, clearSecurityNotice() {}, sfDrop() {},
      paintMachineOwnerOnly() {}, loadRebuildPolicy() {}, pageClearLast() {}, pageReloadWhenQuiet() {},
      document: { createElement: () => ({ append() {} }) }, addEventListener: events.addEventListener.bind(events),
      localStorage: { getItem: () => seen, setItem: (_: string, v: string) => { if (quota) throw Error('Storage full'); seen = v; } },
      api: (path: string) => { reads.push(path); return path === '/v1/account' ? firstAccount.p : nextNotes; },
    });
    for (const id of ['footerVersion', 'v2Ver']) $(id).setAttribute = () => {};
    $('releaseNotesBody').replaceChildren = () => { $('releaseNotesBody').textContent = ''; };
    $('releaseNotesBody').append = () => {};
    vm.runInContext(js.match(/^const pageEvents = \{[\s\S]*?^\};/m)![0], c);
    vm.runInContext(scripts.find(s => s.src === 'release-notes.js')!.code, c);
    function show(version: string) {
      nextNotes = Promise.resolve({ version, releases: [{ version, date: '2026-01-01', sections: [] }] });
      return c.openReleaseNotes();
    }
    return { c, $, reads, firstAccount, show, events, stored: () => seen, hold: () => {
      const held = gate<Awaited<typeof nextNotes>>(); nextNotes = held.p; return held;
    } };
  }

  it('enables both release-note buttons after the delayed first account is identified', async () => {
    const { c, $, firstAccount, reads, show } = notesPage('1.10.0', '1.9.0');
    const identifying = c.loadMyAccount();
    expect([$('footerVersion').disabled, $('v2Ver').disabled]).toEqual([true, true]);
    expect(reads).toEqual(['/v1/account']);
    firstAccount.open({ ownerId: 'first' }); await identifying;
    expect([$('footerVersion').disabled, $('v2Ver').disabled]).toEqual([false, false]);
    await show('1.10.0');
    expect([$('releaseNotesDlg').open, $('releaseNotesBody').textContent]).toEqual([true, '']);
  });

  it.each([false, true])('uses the running version after rollback and remembers the read across accounts (storage full: %s)', async quota => {
    const { c, $, show, stored, hold } = notesPage('1.10.0', '1.8.0', quota);
    c.pagePersonIs('first');
    expect($('footerVersion').textContent).toContain('New');
    const held = hold(), abandoned = c.openReleaseNotes();
    c.pageSessionEnded();
    held.open({ version: '1.10.0', releases: [{ version: '1.10.0', date: '2026-01-01', sections: [] }] });
    await abandoned;
    expect([stored(), $('releaseNotesDlg').open]).toEqual(['1.8.0', false]);
    c.pagePersonIs('second');
    expect($('footerVersion').textContent).toContain('New');
    await show('1.9.0');
    expect(stored()).toBe(quota ? '1.8.0' : '1.9.0');
    c.pageSessionEnded(); c.pagePersonIs('third');
    c.renderReleaseVersion();
    expect([$('footerVersion').textContent, $('v2Ver').textContent]).toEqual(['Hatchabot v1.9.0', 'Hatchabot v1.9.0']);
  });

  it('clears New at both entry points when another tab reads the release notes', () => {
    const { c, $, events, reads } = notesPage('1.10.0', '1.9.0');
    c.pagePersonIs('first');
    const labels = () => ['footerVersion', 'v2Ver'].map(id => $(id).textContent);
    expect(labels()).toEqual(['Hatchabot v1.10.0 · New', 'Hatchabot v1.10.0 · New']);
    const key = 'hb-release-notes-seen';
    c.localStorage.setItem(key, '1.10.0');
    events.dispatchEvent(Object.assign(new Event('storage'), { key, storageArea: c.localStorage, newValue: '1.10.0' }));
    expect(labels()).toEqual(['Hatchabot v1.10.0', 'Hatchabot v1.10.0']);
    expect(reads).toEqual([]);
  });

  it.each([
    ['rc9', 'rc10', true],
    ['rc10', 'rc9', false],
    ['rc2beta10', 'rc10beta2', true],
    ['rc.a', 'rc1', true],
    ['RC2', 'rc1', true],
    ['rc09', 'rc9', true],
  ] as const)('orders the prerelease marker from %s to %s', (from, to, unread) => {
    const { $ } = notesPage('2.206.0-' + to, '2.206.0-' + from);
    expect($('footerVersion').textContent.includes('New')).toBe(unread);
  });

  it('marks each upgrade from stable through rc.1, rc.2 and the final release', async () => {
    let seen = '2.205.0';
    for (const version of ['2.206.0-rc.1', '2.206.0-rc.2', '2.206.0-rc.10', '2.206.0']) {
      const { c, $, show, stored } = notesPage(version, seen);
      c.pagePersonIs('first');
      expect($('footerVersion').textContent, version).toContain('New');
      await show(version);
      expect($('footerVersion').textContent).toBe('Hatchabot v' + version);
      seen = stored();
    }
    const rollback = notesPage('2.206.0-rc.2', seen);
    expect(rollback.$('footerVersion').textContent).toBe('Hatchabot v2.206.0-rc.2');
  });
  // Exercise the page's JSON request and challenge handler together. Fetch and
  // the native picker are the only verification boundaries held by these tests.
  function stepUpPage(names: string[], fetch: (path: string, init: RequestInit) => Promise<Response>, extra = {}) {
    const p = page(['askSecondFactor', 'sfDone', 'sfDrop', 'sfUsePasskey', 'sfSubmitCode', 'signInFailure',
      'registerPageHooks', 'requireRequestSession', 'trackQuestion', ...names], {
      pagePerson: 'first', pagePersonAway: false, pageSignedOut: false, sfPending: null, window: { isSecureContext: true },
      pendingQuestions: new WeakMap(), serverAheadMs: null, SERVER_CLOCK_TRIP_MS: 1000, pageHold: (fn: any) => fn(),
      b64uToBuf() {}, bufToB64u() {}, fetch, ...extra,
    });
    vm.runInContext(js.match(/^const pageEvents = \{[\s\S]*?^\};/m)![0], p.c);
    vm.runInContext(js.match(/^const api = async [\s\S]*?^\};/m)![0], p.c);
    p.c.api = vm.runInContext('api', p.c);
    p.c.registerPageHooks('sign in', { apiFailure: p.c.signInFailure });
    vm.runInContext(js.match(/^class AgentSheetSession \{[\s\S]*?^\}/m)![0], p.c);
    const sheet = () => vm.runInContext("new AgentSheetSession('a1', { closest: () => ({ open: true }), remove() {} })", p.c);
    return { ...p, sheet };
  }
  const stepUpReply = () => Response.json({ secondFactor: 'step-up' }, { status: 401 });

  it('unlocks a reopened snapshot editor without polling when its refused restore loses verification', async () => {
    const verifying = gate(), deliverCancellation = gate(), paths: string[] = [];
    let polls = 0;
    const { c, $, sheet } = stepUpPage(['revertSnapshot', 'reloadAfterRestore', 'loadEditFile'], async path => {
      paths.push(path);
      if (path.endsWith('/restore')) return stepUpReply();
      if (path === '/v1/second-factor') verifying.open(null);
      return Response.json({ content: 'Original file' });
    }, {
      editReverting: new Map(), EDIT_REVERTING: 'Reverting', sharingPage: () => () => true,
      poll() { polls++; return { ended: Promise.resolve() }; },
      sheetFill: (_: unknown, draw: () => void) => draw(),
    });
    // Let the reopened editor finish its first read before the restore receives the refusal.
    const ask = c.askSecondFactor;
    c.askSecondFactor = (...args: unknown[]) => ask(...args).finally(() => deliverCancellation.p);
    c.sheetSave = () => ({ id: 'a1', signal: c.sheetSession.lifetime.signal, confirm: () => true,
      mine: () => true, draw: (fn: () => void) => fn(), fail() {} });
    c.sheetRead = () => ({ id: 'a1', request: c.api, fill: (_: unknown, fn: () => void) => fn() });
    c.sheetButton = (id: string) => { $(id).disabled = false; };
    c.sheetSession = sheet(); c.sheetSession.drafts = {};
    $('editFile').value = 'SOUL.md';
    const restore = c.revertSnapshot('saved', 'Before edits');
    await verifying.p;
    expect($('editSaveBtn').disabled).toBe(true);
    c.sheetSession.dispose();
    c.sheetSession = sheet();
    expect(c.editReverting.has('a1')).toBe(true);
    await c.loadEditFile();
    expect([$('editContent').value, $('editSaveBtn').disabled]).toEqual(['Original file', true]);
    deliverCancellation.open(null);
    await restore;
    expect(paths.filter(p => p.endsWith('/files/SOUL.md'))).toHaveLength(2);
    expect([polls, paths.filter(p => p.endsWith('/restore')).length, $('editSaveBtn').disabled, $('editContent').value])
      .toEqual([0, 1, false, 'Original file']);
  });

  it.each(['move-host', 'rehost'])('keeps %s on its Advanced pane across refreshes from dispatch through retry', async operation => {
    const dispatched = gate(), first = gate<Response>(), retried = gate(), last = gate<Response>();
    const native = gate<AbortSignal>(), credential = gate();
    const pairings = { a1: [] as string[] };
    let posts = 0;
    const { c, $, sheet, toasts } = stepUpPage(['moveHostAgent', 'moveHostPost', 'rehostAgent', 'v2RefreshSheet'], async path => {
      if (path === '/v1/peers') return Response.json([{ id: 'peer', name: 'Peer' }]);
      if (path.endsWith('/' + operation)) {
        if (++posts === 1) { dispatched.open(null); return first.p; }
        retried.open(null); return last.p;
      }
      return Response.json({ ownerId: 'first', allowCredentials: [] });
    }, {
      channelsLostOnExport: () => '', budgetSwitchLostOnExport: () => '',
      pairings, v2Tab: 'advanced', v2AgentId: 'a1', v2Find: (id: string) => ({ id }), v2Mine: () => true,
      reconcileSheetControls() {}, v2SheetUnsaved: () => false, v2RenderSheetBar() {}, askText: async () => '1',
      navigator: { credentials: { get: ({ signal }: { signal: AbortSignal }) => { native.open(signal); return credential.p; } } },
    });
    vm.runInContext(js.match(/^const v2SheetSigOf = [\s\S]*?;$/m)![0], c);
    c.sheetSession = sheet();
    Object.assign(c.sheetSession, { owner: true, tab: 'advanced', signature: vm.runInContext('v2SheetSigOf(agents[0])', c), field: () => null });
    c.v2RenderSheet = () => c.sheetSession.dispose();
    $('v2AgentDlg').showModal(); $('v2Pane').contains = () => false;
    const moving = operation === 'move-host' ? c.moveHostAgent('a1', 'Homework Helper') : c.rehostAgent('a1', 'Homework Helper');
    await dispatched.p;
    pairings.a1.push('pending');
    c.v2RefreshSheet();
    expect(c.sheetSession.active).toBe(true);
    first.open(stepUpReply());
    await new Promise(resolve => setImmediate(resolve));
    expect($('sfDlg').open).toBe(true);
    const checking = c.sfUsePasskey(), signal = await native.p;
    c.v2RefreshSheet();
    expect([signal.aborted, c.sheetSession.active]).toEqual([false, true]);
    credential.open({ response: {} }); await checking; await retried.p;
    c.v2RefreshSheet();
    expect(c.sheetSession.active).toBe(true);
    last.open(Response.json({ movedTo: 'Peer', sourceState: 'stopped' })); await moving;
    expect(posts).toBe(2);
    expect(toasts).toContain(operation === 'move-host' ? '✅ Homework Helper now runs on this machine.'
      : '✅ Moved to Peer. This copy is stopped — leave it that way.');
    c.v2RefreshSheet();
    expect(c.sheetSession.active).toBe(false);
  });

  it.each(['close', 'replace'])('drops a delayed console credential challenge after %s', async action => {
    const sent = gate<AbortSignal | null | undefined>(), gateway = gate<Response>(), paths: string[] = [];
    const { c, $ } = stepUpPage(['openGateway', 'closeConsole', 'nextConsoleOpening'], async (path, init) => {
      paths.push(path);
      if (path.endsWith('/gateway')) { sent.open(init.signal); return gateway.p; }
      return Response.json({});
    }, {
      consoleGuest: false, consoleOpening: 0, consoleLoadWait: 0, consoleTabs: [{ id: 'a1', frame: {} }],
      consoleTabFor() {}, consoleWorkerProblem: async (id: string) => id === 'a2' ? 'Runner is away' : null,
      consoleCoverSay() {}, consoleUnloadAll() {}, closeConsoleSwitcher() {}, consoleUnmark() {}, markConsoleSeen() {}, consoleSeenAgent() {},
    });
    const opening = c.openGateway('a1', 'helper');
    const signal = await sent.p;
    if (action === 'close') c.closeConsole(); else await c.openGateway('a2', 'schedule');
    gateway.open(stepUpReply());
    await new Promise(resolve => setImmediate(resolve));
    const prompted = $('sfDlg').open;
    if (prompted) c.sfDrop();
    await opening;
    expect([signal?.aborted, prompted, paths.filter(p => p.endsWith('/gateway')).length, paths.includes('/v1/second-factor')])
      .toEqual([true, false, 1, false]);
  });

  it('retires the first shared Chat access read when a second guest chat is picked', async () => {
    const sent = gate<AbortSignal | null | undefined>(), first = gate<Response>();
    const paths: string[] = [], opened: string[] = [];
    const { c, $ } = stepUpPage(['openWebChat', 'nextConsoleOpening'], async (path, init) => {
      paths.push(path);
      if (path === '/v1/agents/a1/console/access') { sent.open(init.signal); return first.p; }
      return Response.json({ console: 'identity', session: 'second' });
    }, { v2Find: (id: string) => ({ id }), openGuestConsole: (a: { id: string }) => opened.push(a.id) });
    const opening = c.openWebChat('a1'), signal = await sent.p;
    await c.openWebChat('a2');
    first.open(Response.json({ secondFactor: 'required' }, { status: 401 }));
    await new Promise(resolve => setImmediate(resolve));
    const prompted = $('sfDlg').open;
    if (prompted) c.sfDrop();
    await opening;
    expect([signal?.aborted, prompted, opened, paths]).toEqual([true, false, ['a2'],
      ['/v1/agents/a1/console/access', '/v1/agents/a2/console/access']]);
  });

  it('erases an unsubmitted backup code when the last waiter leaves', async () => {
    const { c, $, sheet } = stepUpPage([], async () => Response.json({ methods: ['backup'] }));
    const a = sheet(), b = sheet();
    const ask = (s: typeof a) => c.askSecondFactor('step-up', c.openingRequest(s)).catch(() => {});
    const waiting = [ask(a), ask(b)];
    $('sfCode').value = 'unsubmitted fixture';
    a.dispose();
    expect($('sfCode').value).toBe('unsubmitted fixture');
    b.dispose();
    await Promise.all(waiting);
    expect([$('sfDlg').open, $('sfCode').value]).toEqual([false, '']);
  });

  it.each(['code', 'passkey', 'challenge'])('aborts the outstanding %s verification POST only when both openings have gone', async kind => {
    for (const order of [[0, 1], [1, 0]]) {
      const sent = gate<RequestInit>(), reply = gate<Response>();
      let posts = 0;
      const { c, $, sheet } = stepUpPage([], async (path, init) => {
        if (path.endsWith('/move-host')) { posts++; return stepUpReply(); }
        if (path.endsWith(kind === 'challenge' ? '/challenge' : '/verify')) { sent.open(init); return reply.p; }
        return Response.json({ allowCredentials: [], ownerId: 'first' });
      }, { navigator: { credentials: { get: async () => ({ response: {} }) } } });
      const openings = [sheet(), sheet()];
      const waiting = openings.map(s => c.api('/v1/agents/a1/move-host',
        { method: 'POST', requestSession: c.openingRequest(s) }).catch((e: Error) => e));
      await new Promise(resolve => setImmediate(resolve));
      $('sfCode').value = 'sample code';
      const checking = kind === 'code' ? c.sfSubmitCode() : c.sfUsePasskey();
      const { signal, method } = await sent.p;
      expect([method, signal?.aborted]).toEqual(['POST', false]);
      openings[order[0]!].dispose();
      await waiting[order[0]!];
      expect([signal?.aborted, $('sfDlg').open]).toEqual([false, true]);
      openings[order[1]!].dispose();
      expect([signal?.aborted, $('sfDlg').open]).toEqual([true, false]);
      reply.open(Response.json({})); await checking; await Promise.all(waiting);
      expect(posts).toBe(2);
    }
  });
  it.each([false, true])('disposing a sheet during credentials.get retires its waiter (shared prompt: %s)', async shared => {
    const native = gate<AbortSignal>(), credential = gate(), retries: string[] = [], verifies: string[] = [];
    const { c, $ } = page(['askSecondFactor', 'sfDone', 'sfDrop', 'sfUsePasskey', 'signInFailure', 'requireRequestSession'], {
      pagePerson: 'first', pagePersonAway: false, sfPending: null, window: {}, pageHold: (retry: () => void) => retry(),
      api: async (path: string) => {
        if (path.endsWith('/challenge')) return { allowCredentials: [] };
        if (path.endsWith('/verify')) verifies.push(path);
        return { ownerId: 'first' };
      },
      b64uToBuf() {}, bufToB64u() {}, navigator: { credentials: { get: ({ signal }: { signal: AbortSignal }) => {
        native.open(signal); return credential.p;
      } } },
    });
    vm.runInContext(js.match(/^class AgentSheetSession \{[\s\S]*?^\}/m)![0], c);
    const sheet = vm.runInContext("new AgentSheetSession('a1', { closest: () => ({ open: true }), remove() {} })", c);
    const ask = (name: string, session: unknown) => c.signInFailure({
      path: '/v1/agents/a1/move-host', status: 401, data: { secondFactor: 'step-up' }, session,
      checkCancelled() {}, retry: () => retries.push(name),
    });
    let retired = false;
    const first = ask('sheet', c.openingRequest(sheet)).catch(() => { retired = true; });
    const checking = c.sfUsePasskey(), signal = await native.p;
    $('aiDlg').showModal();
    const other = shared ? ask('other', c.openingRequest($('aiDlg'))) : undefined;
    sheet.dispose();
    await new Promise(resolve => setImmediate(resolve));
    // The native picker can return after cancellation. Only a live waiter can use that credential.
    expect([retired, signal.aborted, $('sfDlg').open]).toEqual([true, !shared, shared]);
    await first;
    credential.open({ response: {} });
    await checking; await other;
    expect(verifies.length).toBe(shared ? 1 : 0);
    expect(retries).toEqual(shared ? ['other'] : []);
  });
  it.each(['code', 'passkey', 'methods', 'native'])('keeps a same-account replacement prompt through a delayed %s reply', async kind => {
    const reply = gate(), sent = gate(), replacement = gate(), busy = gate();
    let second = false, replacementVerifies = 0, nativeSignal: AbortSignal | undefined;
    const { c, $ } = page(['askSecondFactor', 'sfDone', 'sfDrop', 'sfSubmitCode', 'sfUsePasskey'], {
      pagePerson: 'first', pagePersonAway: false, pageSignIns: 0, sfPending: null, window: {},
      api: async (path: string) => {
        if (path === '/v1/account') return { ownerId: 'first' };
        if (path.endsWith('/challenge')) return { allowCredentials: [] };
        if (second && path.endsWith('/verify')) { busy.open(null); return ++replacementVerifies === 1 ? replacement.p : {}; }
        if (!second && (kind === 'methods' || path.endsWith('/verify'))) { sent.open(null); return reply.p; }
        return { methods: ['backup'] };
      },
      b64uToBuf() {}, bufToB64u() {}, navigator: { credentials: { get: async ({ signal }: { signal: AbortSignal }) => {
        if (!second && kind === 'native') { nativeSignal = signal; sent.open(null); await reply.p; }
        return { response: {} };
      } } },
    });
    const verify = () => kind === 'passkey' || kind === 'native' ? c.sfUsePasskey() : c.sfSubmitCode();
    const first = c.askSecondFactor('step-up').catch(() => {});
    $('sfCode').value = 'fixture';
    const verifying = kind === 'methods' ? undefined : verify();
    await sent.p; c.sfDrop(); await first; second = true;
    const next = c.askSecondFactor('step-up').catch(() => {});
    $('sfCode').value = 'replacement';
    const checking = verify(); await busy.p;
    reply.open({ methods: ['totp'] }); await verifying;
    await new Promise(resolve => setImmediate(resolve));
    const button = $(kind === 'passkey' || kind === 'native' ? 'sfPasskeyBtn' : 'sfCodeBtn');
    expect([$('sfDlg').open, $('sfCodeLabel').textContent, button.disabled]).toEqual([true, 'a backup code', true]);
    expect(replacementVerifies).toBe(1);
    if (kind === 'native') expect(nativeSignal?.aborted).toBe(true);
    replacement.open({}); await checking; await next;
  });
  it('unloads the console during account cleanup without acknowledging the shared agent', async () => {
    const reply = gate(), receipts: string[] = [];
    const frames = [element(), element()];
    for (const frame of frames) { frame.src = 'sample page'; frame.remove = () => { frame.isConnected = false; }; }
    const { c, $ } = page(['consoleUnloadAll', 'closeConsole', 'nextConsoleOpening', 'registerPageHooks', 'runPageHooks'], {
      pagePerson: 'first', consoleLoadWait: 0, consoleTabs: frames.map(frame => ({ frame })), consoleSeenAgent: () => 'shared',
      markConsoleSeen: (id: string) => receipts.push(id),  consoleUnmark() {}, closeConsoleSwitcher() {},
    });
    vm.runInContext(js.match(/^const pageEvents = \{[\s\S]*?^\};/m)![0], c);
    vm.runInContext(scripts.find(s => s.src === 'console.js')!.code.match(/^registerPageHooks\([\s\S]*?^\}\);/m)![0], c);
    $('consoleDlg').showModal();
    $('consoleDlg').close(); // Escape, before its deferred close event
    vm.runInContext(js.match(/^function consoleUnload\(t\).*$/m)![0], c);
    const recognition = reply.p.then(() => { nextAccount(c); c.runPageHooks('accountDialogsClosing', true); });
    reply.open(null); await recognition;
    expect([frames.map(f => [f.src, f.isConnected]), c.consoleTabs, receipts]).toEqual([[['about:blank', false], ['about:blank', false]], [], []]);
  });
  it.each([false, true])('keeps the fleet when its identity read fails (meta %s)', async meta => {
    const reply = gate(), before = [{ id: 'first agent' }];
    const { c } = page(['refreshNow', 'fleetIdentity', 'readFleetMeta', 'readProfiles', 'readHosts', 'fleetListRequest'], {
      agents: before, agentsLoaded: true, profiles: ['old profile'], hosts: ['old host'], pagePerson: 'first', pagePersonAway: false,
      api: (path: string) => path === '/v1/account' ? reply.p : Promise.resolve([{ id: path + ' second' }]),
      loadMyAccount: () => reply.p.catch(() => undefined), runPageHooks() {}, markArchiving() {},
      mgmtTick: 1, pairTick: 1, v2OpGoing: () => false, pollTimer: 0, pollPaused: false, window: { __noAutoPoll: true },
      console: { error() {} },
    });
    const work = c.refreshNow(meta, c.latest('refresh'));
    reply.fail(new Error('Account unavailable')); await work;
    expect([c.agents, c.profiles, c.hosts]).toEqual([before, ['old profile'], ['old host']]);
  });
  it('independently orders a later profile read and rejects a host read left over at sign-out', async () => {
    const profile = gate(), host = gate();
    const { c } = page(['fleetListRequest', 'readFleetMeta', 'readProfiles', 'readHosts'], {
      api: async (path: string) => path === '/v1/account' ? { ownerId: c.displayedOwner } : path.endsWith('hosts') ? host.p : profile.p,
    });
    const snapshot = c.readFleetMeta();
    c.api = async (path: string) => path === '/v1/account' ? { ownerId: c.displayedOwner } : ['later profile']; await c.readProfiles();
    profile.open(['fleet profile']); host.open(['fleet host']); await snapshot;
    expect([c.profiles, c.hosts]).toEqual([['later profile'], ['fleet host']]);
    const oldHost = gate(); c.api = async (path: string) => path === '/v1/account' ? { ownerId: c.displayedOwner } : oldHost.p;
    const old = c.readHosts(); nextAccount(c); oldHost.open(['previous account']); await old;
    expect(c.hosts).toEqual(['fleet host']);
  });
  it.each([false, true])('orders both standalone reads against fleet metadata (account changes %s)', async change => {
    const profiles = gate(), hosts = gate();
    const { c } = page(['fleetListRequest', 'readFleetMeta', 'readProfiles', 'readHosts'], {
      pagePerson: 'first', api: async (path: string) => path === '/v1/account' ? { ownerId: c.displayedOwner } : path.endsWith('hosts') ? hosts.p : profiles.p,
    });
    const old = [c.readProfiles(), c.readHosts()];
    if (change) nextAccount(c);
    c.api = async (path: string) => path === '/v1/account' ? { ownerId: c.displayedOwner } : ['new'];
    await c.readFleetMeta();
    profiles.open(['old']); hosts.open(['old']); await Promise.all(old);
    expect(vm.runInContext('[profiles, hosts]', c)).toEqual([['new'], ['new']]);
  });
});

describe('reviewed account actions', () => {
  const cases = [
    ['newCliToken', [], 'cliTokenOut', { token: 'sample text' }],
    ['addAccount', [element()], 'acctInviteOut', { claimPath: '/sample' }],
    ['sendResetLink', ['member', 'Member'], 'acctInviteOut', { claimPath: '/sample' }],
    ['sfStartTotp', [element()], 'sfTotpSecret', { id: 'entry', qr: 'sample', secret: 'sample' }],
    ['revealSourceCredential', ['source', element()], 'cred-source', { credential: 'sample' }],
    ['revealFleetKey', ['media', element()], 'fleetkey-media', { key: 'sample' }],
    ['revealInvToken', [], 'botOutput', { token: 'sample' }],
    ['startGoogleConnect', [], '', { url: '/sample' }],
    ['sfAddPasskey', [element()], '', { challenge: '', user: {}, excludeCredentials: [] }],
  ] as const;
  it.each(cases)('%s discards the old Settings opening in the same account', async (name, args, output, data) => {
    const reply = gate(), sent = gate(), effects: string[] = [];
    const { c, $ } = page([name], {
      pagePerson: 'first', pagePersonAway: false, pageSignedOut: false, showRecoveryCode: () => effects.push('recovery'), renderRecoveryStatus() {}, appConfig: { appUrl: 'https://example.org' },
      location: { origin: 'https://example.org' }, api: () => { sent.open(null); return reply.p; },
      pageHold: (fn: any) => fn(), sfProof: () => ({}), sfFail: (e: Error) => effects.push(e.message), sfState: {},
      btoa, b64uToBuf() {}, navigator: { clipboard: { writeText: () => effects.push('copy') },
        credentials: { create: () => { effects.push('native prompt'); throw Error('fixture'); } } },
      copyText: () => effects.push('copy'), loadCliTokens() {}, loadAccounts() {}, window: { open: () => effects.push('navigate') },
    });
    settingsOpening(c); await c.openAiDlg('security');
    const button = { ...element(), parentElement: { querySelector: () => $('botOutput') } };
    const work = c[name](...(name === 'revealInvToken' ? [button, 'bot'] : args));
    await sent.p;
    $('aiDlg').close();
    await c.openAiDlg('security');
    reply.open(data); await work;
    expect([output && $(output).textContent, effects]).toEqual(['', []]);
  });
  it('opens enrolment after a superseded refusal lost its timer', () => {
    const timers: (() => void)[] = [], opened: string[] = [];
    const { c } = page(['signInFailure'], { window: {}, setTimeout: (f: () => void) => timers.push(f), openAiDlg: () => opened.push('access') });
    const refuse = () => c.signInFailure({ path: '/v1/account', status: 403, data: { secondFactor: 'enrol' }, session: c.latest('account') });
    refuse(); c.latest('account'); timers.shift()!(); refuse(); timers.shift()?.();
    expect(opened).toEqual(['access']);
  });
  it('records enrolment after selecting Access from the open Security tab', async () => {
    const timers: (() => void)[] = [];
    const { c, $ } = page(['signInFailure'], { window: {}, setTimeout: (fn: () => void) => timers.push(fn) });
    settingsOpening(c);
    const selections: any[] = [];
    c.showTab = (tab: string) => {
      selections.push([tab, !!c.window.__sfEnrolShown]);
      $('paneAccess').hidden = tab !== 'access';
    };
    await c.openAiDlg('security');
    c.signInFailure({ path: '/v1/account', status: 403, data: { secondFactor: 'enrol' }, session: c.pageRequest() });
    timers.shift()!();
    expect([selections, $('paneAccess').hidden, c.window.__sfEnrolShown]).toEqual([[['security', false], ['access', false]], false, true]);
  });
  // A recovery code is not an output an opening draws: the old one no longer works, so one that answers after its Settings
  // opening closed is still its person's to see, once a read says they are still the one here (pageSecretLater, HB-0523).
  // One is asked for at a time, across openings (review): a second press waits for the first's code, then fails or makes
  // the next; either way the code that works is the last one shown.
  it.each([['fails', ['code one']], ['makes one', ['code one', 'code two']]] as const)('a second recovery-code press while one from a closed Settings is out: it %s', async (second, expected) => {
    const replies = [gate(), gate()], bodies: unknown[] = [], shown: string[] = [], read: string[] = [];
    const { c, $, toasts } = page(['newRecoveryCode'], {
      renderRecoveryStatus() {}, showRecoveryCode: async (code: string) => { shown.push(code); },
      pageSecretLater: (whose: string, show: () => Promise<void>) => { read.push(whose); return show(); },
      api: (_url: string, o: { body?: unknown }) => { bodies.push(o.body); return replies[bodies.length - 1]!.p; },
    });
    settingsOpening(c); await c.openAiDlg('security');
    $('recCurPw').value = 'first made-up passphrase';
    const first = c.newRecoveryCode(element());
    await until('the first press sent', () => bodies.length === 1);
    $('aiDlg').close();
    await c.openAiDlg('security');
    $('recCurPw').value = 'second made-up passphrase';
    const again = c.newRecoveryCode(element());
    await new Promise(resolve => setImmediate(resolve));
    expect(bodies).toHaveLength(1); // not sent while the first is out
    replies[0]!.open({ ownerId: 'first', recoveryCode: 'code one' });
    await first;
    expect([shown, read]).toEqual([['code one'], ['first']]);
    await until('the second press sent', () => bodies.length === 2);
    expect(bodies[1]).toEqual({ current: 'second made-up passphrase' }); // what was typed at its press
    if (second === 'fails') replies[1]!.fail(Object.assign(Error('Current password is wrong.'), { status: 401 }));
    else replies[1]!.open({ ownerId: 'first', recoveryCode: 'code two' });
    await again;
    expect(shown).toEqual(expected);
    if (second === 'fails') expect(toasts.at(-1)).toBe('Current password is wrong.');
  });
  it('keeps the returned recovery code away from a different established identity, and says so', () => {
    const { c, $, notices } = page(['showRecoveryCode', 'pageSecretNotHere'], {
      pageSignedOut: false, pagePerson: 'second', pagePersonAway: false, pageSecretShown() {},
    });
    c.showRecoveryCode('sample words', 'Recovered', 'first', { here: true });
    expect([$('recoveryDlg').open, $('recoveryCode').textContent]).toEqual([false, '']);
    expect(notices).toEqual(['A recovery code was made for the account signed in here before, not this one, so it is not shown here. If it was not saved, sign in as that account and make a new one: Settings → You → Recovery code. The new one replaces it.']);
  });
});

describe('verified fleet snapshots', () => {
  it('removes the previous tiles when sign-in cannot identify the returning account', async () => {
    const { c, $ } = page(['pageSignedIn', 'pageClearLast', 'registerPageHooks', 'runPageHooks'], {
      pagePersonAway: true, pageCleared: false, window: {}, loadMyAccount: async () => ({}),
      clearSecurityNotice() {}, sfCloseTotp() {}, recoveryCodeClosed() {}, pairingsDrop() {},
    });
    vm.runInContext(js.match(/^const pageEvents = \{[\s\S]*?^\};/m)![0], c);
    vm.runInContext(scripts.find(s => s.src === 'cards.js')!.code.match(/^registerPageHooks\([\s\S]*?^\}\);/m)![0], c);
    const draw = () => { $('v2groups').textContent = c.agents.map((a: { name: string }) => a.name).join(', '); };
    c.registerPageHooks('tiles', { fleetDrawing: draw });
    draw();
    expect($('v2groups').textContent).toContain('Homework Helper');
    await c.pageSignedIn();
    expect([c.agents, $('v2groups').textContent]).toEqual([[], '']);
  });
  it.each([true, false])('waits for the startup config before sign-in or fleet requests (sign-in required %s)', async signInRequired => {
    const config = gate(), requests: string[] = [];
    const { c, $ } = page([], {
      window: {}, document: { addEventListener() {}, querySelectorAll: () => [] }, addEventListener() {},
      location: { search: '', hash: '', hostname: 'localhost' }, URLSearchParams,
      DEV: false, CLASSIC_WAS_ON: false, TABS: {}, V2_SETTINGS_HEAD: {}, initSettingsAdvanced() {},
      aiKindChanged() {}, v2ConvertPanels() {}, v2SyncTheme() {},
      fetch: async (url: string) => { requests.push(url); await config.p; return Response.json({ authMode: 'password', signInRequired }); },
      refresh: async () => { requests.push('fleet'); }, loadProposals: () => requests.push('/v1/proposals'),
    });
    for (const id of ['paneConn', 'paneRuntime', 'paneV2Derived']) {
      Object.assign($(id), { append() {}, insertAdjacentHTML() {} });
    }
    vm.runInContext(scripts.find(s => s.src === 'signin.js')!.code, c);
    // Keep the shipped login opening and startup wiring. Session cleanup and theme layout need no DOM here.
    vm.runInContext('pageSessionEnded = () => { pageSignedOut = true; };', c);
    vm.runInContext(source('initV2'), c);
    const start = scripts.find(s => s.src === 'start.js')!.code;
    vm.runInContext(start.slice(start.indexOf('\ninitV2();')), c);
    try { expect(requests).toEqual(['/v1/config']); }
    finally { config.open(null); await new Promise(resolve => setImmediate(resolve)); }
    expect(requests).toEqual(signInRequired ? ['/v1/config'] : ['/v1/config', 'fleet']);
    expect($('loginDlg').open).toBe(signInRequired);
  });
  function fleet(person: string | null, fetch: (path: string) => unknown) {
    const { c } = page(['refreshNow', 'fleetIdentity', 'fleetListRequest', 'readFleetMeta', 'readProfiles', 'readHosts'], {
      api: async (path: string) => fetch(path), pagePerson: person, displayedOwner: person, pagePersonAway: false,
      agents: ['previous agents'], profiles: ['previous profiles'], hosts: ['previous hosts'], agentsLoaded: !!person,
      loadMyAccount: async () => {
        const row: any = await fetch('/v1/account');
        if (row.ownerId !== c.pagePerson) {
          c.latest(c.pagePerson ? 'pageSession' : 'firstPageIdentity');
          c.pagePerson = c.displayedOwner = row.ownerId;
        }
        return row;
      },
      runPageHooks() {}, markArchiving() {}, mgmtTick: 1, pairTick: 1, v2OpGoing() {}, pollTimer: 0, pollPaused: false,
      console: { error() {} }, window: { __noAutoPoll: true },
    });
    return c;
  }
  it.each([true, false])('waits for the first account before reading the pool and proposals (verified %s)', async verified => {
    const identity = gate(), paths: string[] = [];
    const c = fleet(null, path => {
      paths.push(path);
      return path === '/v1/account' ? identity.p : [];
    });
    vm.runInContext([source('registerPageHooks'), source('runPageHooks'), source('refreshPoolCount'), source('loadProposals'),
      js.match(/^const pageEvents = \{[\s\S]*?^\};/m)![0]].join('\n'), c);
    Object.assign(c, { setPoolCount() {}, v2PropSig: '', renderV2Joins: () => false,
      renderSetup() {}, loadBackupAge() {}, loadFleetKeys() {}, tailnet: {} });
    for (const name of ['setup', 'cards']) {
      const script = scripts.find(s => s.src === name + '.js')!.code;
      vm.runInContext(script.match(/^registerPageHooks\([^\n]*\{[\s\S]*?^\}\);/m)![0], c);
    }
    const work = c.refreshNow(true, c.latest('refresh'));
    expect(paths).toEqual(['/v1/account']);
    if (verified) identity.open({ ownerId: 'first' }); else identity.fail(Error('session expired'));
    await work;
    expect(paths.filter(p => ['/v1/pool', '/v1/proposals'].includes(p))).toEqual(verified ? ['/v1/pool', '/v1/proposals'] : []);
  });
  it('loads each list just once on a cold page', async () => {
    const paths: string[] = [];
    const c = fleet(null, path => {
      paths.push(path); return path === '/v1/account' ? { ownerId: 'first' } : [];
    });
    Object.assign(c, {
      myAccount: { hostOwner: true }, v2MachineInfo: null, v2MachineAt: 0, v2MachineBusy: false,
      location: { hash: '' }, v2LoadActivity() {}, v2LoadRecent() {}, v2LoadCosts() {}, retireMadeTodos() {},
      v2WatchOps() {}, v2LoadReadinessPaint() {}, renderV2() {}, v2PaintMachine() {}, v2BackupOf() {},
    });
    vm.runInContext([source('v2LoadMachine'), source('registerPageHooks'), source('runPageHooks'),
      js.match(/^const pageEvents = \{[\s\S]*?^\};/m)![0]].join('\n'), c);
    for (const file of scripts) {
      for (const [hook] of file.code.matchAll(/^registerPageHooks\([^\n]*\{[\s\S]*?^\}\);/gm)) {
        if (hook.includes('fleetReceived(')) vm.runInContext(hook, c);
      }
    }
    await c.refreshNow(true, c.latest('refresh'));
    await new Promise(resolve => setImmediate(resolve));
    expect(paths.filter(p => ['/v1/agents', '/v1/ai-profiles', '/v1/hosts'].includes(p)).sort()).toEqual(['/v1/agents', '/v1/ai-profiles', '/v1/hosts']);
    expect(c.v2MachineInfo?.hosts).toEqual([]);
  });
  it('retires the machine summary while the previous owner still has a runtime read outstanding', async () => {
    const runtime = gate(), hooks: Record<string, any> = {};
    const first = [{ name: 'First runner', agentCount: 4 }], second = [{ name: 'Second runner', agentCount: 1 }];
    const { c, $ } = page(['v2LoadMachine', 'v2PaintMachine'], {
      hosts: first, agentsLoaded: false, myAccount: { hostOwner: true }, v2MachineAt: 0, v2MachineBusy: false,
      v2MachineInfo: { hosts: first }, v2KeptSince: () => '', renderV2() {}, v2BackupOf() {},
      api: (path: string) => path === '/v1/runtime' ? runtime.p : Promise.resolve(null),
      registerPageHooks: (name: string, handlers: any) => { hooks[name] = handlers; },
    });
    vm.runInContext(scripts.find(s => s.src === 'spend.js')!.code.match(/^registerPageHooks\('spend',[\s\S]*?^\}\);/m)![0], c);
    c.v2PaintMachine(); expect($('v2Machine').innerHTML).toContain('First runner');
    const reading = c.v2LoadMachine(false, first);
    c.latest('pageSession'); c.setRequestOwner('second'); hooks.spend.accountLeaving(true);
    expect([c.v2MachineInfo, $('v2Machine').hidden]).toEqual([null, true]);
    c.hosts = second; c.api = async () => null;
    await c.v2LoadMachine(false, second);
    runtime.open({ imageVersion: 'old runtime' }); await reading;
    expect(c.v2MachineInfo.hosts).toEqual(second);
    expect($('v2Machine').innerHTML).toContain('Second runner');
    expect($('v2Machine').innerHTML).not.toMatch(/First runner|old runtime/);
  });
  it('accepts full metadata after a cheap poll wins while the full identity read is held', async () => {
    const held = gate(), account = { ownerId: 'first' };
    let reads = 0;
    const c = fleet('first', path => path === '/v1/account' ? (++reads === 1 ? held.p : account) : [path]);
    Object.assign(c, { myAccount: account, refreshLatest: Promise.resolve(), pagePersonIs() {}, paintMachineOwnerOnly() {}, loadRebuildPolicy() {} });
    vm.runInContext([source('loadMyAccount'), source('refresh')].join('\n'), c);
    const full = c.refresh(true);
    await c.refresh(false); held.open(account); await full;
    await new Promise(resolve => setImmediate(resolve));
    expect([c.profiles, c.hosts]).toEqual([['/v1/ai-profiles'], ['/v1/hosts']]);
  });
  it.each([false, true])('starts the verified replacement before the old agents settle (reject %s)', async reject => {
    const old = gate(), who = gate();
    let lists = 0, reads = 0;
    const c = fleet('first', path => {
      if (path === '/v1/account') return ++reads === 1 ? who.p : { ownerId: 'second' };
      if (path === '/v1/agents' && ++lists === 1) return old.p;
      return [path + ' second'];
    });
    const work = c.refreshNow(true, c.latest('refresh'));
    who.open({ ownerId: 'second' });
    await new Promise(resolve => setImmediate(resolve));
    const early = [lists, c.agents, c.profiles, c.hosts, reads];
    if (reject) old.fail(Error('first list failed')); else old.open(['first']);
    await work;
    expect(early).toEqual([2, ['/v1/agents second'], ['/v1/ai-profiles second'], ['/v1/hosts second'], 2]);
  });
  it('rejects all three replacement lists when their own identity disagrees', async () => {
    let reads = 0;
    const c = fleet('first', path => path === '/v1/account' ? { ownerId: ++reads === 1 ? 'second' : 'first' } : [path + ' wrong']);
    await c.refreshNow(true, c.latest('refresh'));
    expect([c.agents, c.profiles, c.hosts].flat().join()).not.toContain('wrong');
  });
  it('requires identity for both standalone reads and for the invitation sharing decision', async () => {
    const paths: string[] = [];
    const c = fleet('first', path => {
      paths.push(path); if (path === '/v1/account') throw Error('identity unavailable');
      return [{ id: 'private' }];
    });
    vm.runInContext(source('shareSourceForInvite'), c);
    const results = await Promise.allSettled([c.readProfiles(), c.readHosts(), c.shareSourceForInvite(c.pageRequest())]);
    expect(results[2].status).toBe('fulfilled');
    expect([c.profiles, c.hosts]).toEqual([['previous profiles'], ['previous hosts']]);
    expect(paths.some(p => p.includes('/ai-profiles/'))).toBe(false);
  });
});

describe('ownership through the last side effect', () => {
  // The full account read is outstanding while the preflight identifies the first
  // owner. Use the shipped JSON fetch, sign-in hook and identity transition.
  function fresh(names: string[], result: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const full = gate(), paths: string[] = [];
    let reads = 0;
    const { c, $ } = page(['loadMyAccount', 'pagePersonIs', 'runPageHooks', 'bindAccountWrite', 'registerPageHooks',
      'requireRequestSession', ...names], {
      pagePerson: null, displayedOwner: null, pagePersonAway: false, pageCleared: false, sfPending: null,
      pageSignedOut: false, myAccount: {}, serverAheadMs: null, SERVER_CLOCK_TRIP_MS: 1000,
      pageSecretsBack() {}, paintMachineOwnerOnly() {}, loadRebuildPolicy() {}, loadCliTokens() {}, loadAccounts() {},
      appConfig: {}, location: { origin: 'https://example.org' }, window: {}, sfProof: () => ({}), pageHold: (f: any) => f(),
      btoa, copyText: () => true,
      fetch: async (path: string) => {
        paths.push(path);
        if (path === '/v1/account') return Response.json(++reads === 1 ? await full.p : { ownerId: 'first' });
        if (path === '/v1/ai-profiles') return Response.json([{ id: 'private', name: 'Private source' }]);
        return Response.json(result, { status: path === '/v1/agents/import' ? 409 : 200 });
      }, ...extra,
    });
    vm.runInContext(js.match(/^const pageEvents = \{[\s\S]*?^\};/m)![0], c);
    vm.runInContext(js.match(/^const api = async [\s\S]*?^\};/m)![0], c);
    c.registerPageHooks('identity', { beforeWrite: c.bindAccountWrite });
    $('aiDlg').showModal();
    const reading = c.loadMyAccount();
    return { c, $, paths, identify: async (ownerId: string) => { full.open({ ownerId }); await reading; } };
  }

  it.each([
    ['newCliToken', 'cliTokenOut', { token: 'sample' }],
    ['addAccount', 'acctInviteOut', { claimPath: '/sample' }],
    ['sendResetLink', 'acctInviteOut', { claimPath: '/sample' }],
    ['revealFleetKey', 'fleetkey-media', { key: 'sample' }],
    ['revealSourceCredential', 'cred-source', { credential: 'sample' }],
    ['revealInvToken', 'botOutput', { token: 'sample' }],
    ['sfStartTotp', 'sfTotpSecret', { id: 'entry', secret: 'sample', qr: 'sample' }],
  ] as const)('%s clears its already displayed secret when the first identity disagrees', async (name, output, result) => {
    const { c, $, identify, paths } = fresh([name, 'sfCloseTotp', 'shareSourceForInvite', 'readProfiles', 'fleetListRequest'], result, { pageReloadWhenQuiet() {} });
    const btn = { ...element(), parentElement: { querySelector: () => $(output) } };
    const args: Record<string, any[]> = {
      newCliToken: [], addAccount: [btn], sendResetLink: ['member', 'Member'],
      revealFleetKey: ['media', btn], revealSourceCredential: ['source', btn], revealInvToken: [btn, 'bot'], sfStartTotp: [btn],
    };
    if (name === 'addAccount') $('acctShareSource').checked = true;
    await c[name](...args[name]!);
    if (name === 'addAccount') expect(paths).toContain('/v1/ai-profiles/private');
    expect(paths.slice(0, 2)).toEqual(['/v1/account', '/v1/account']);
    expect($(output).textContent.length).toBeGreaterThan(0);
    if (name === 'sfStartTotp') expect($('sfTotpQr').innerHTML).toContain('<img');
    await identify('second');
    expect([$(output).textContent, $('sfTotpQr').innerHTML]).toEqual(['', '']);
  });

  it.each([[true, true], [true, false], [false, true], [false, false]])('cancels a first owner’s actual import question (queued %s, build %s)', async (queued, mayBuild) => {
    const { c, $, paths, identify } = fresh(['importAgentFile', 'imageDecision', 'sfFetch', 'askConfirm', 'askInConfirmDlg', 'trackQuestion'],
      { error: 'Fixture image', code: 'image_decision', mayBuild }, {
        importLifetime: new AbortController(), confirmTurn: Promise.resolve(), confirmAnswer: null, pendingQuestions: new WeakMap(),
        peekImportTemplate: async () => null,
      });
    vm.runInContext(js.match(/^function confirmPick\(yes\).*$/m)![0], c);
    const ahead = queued && c.askConfirm('Existing question');
    const beforeImport = c.confirmTurn;
    const work = c.importAgentFile(new Blob(['fixture']));
    await new Promise(resolve => setImmediate(resolve));
    expect($('confirmDlg').open).toBe(true);
    expect($('confirmText').textContent).toContain(queued ? 'Existing question' : mayBuild ? 'Build this image' : 'default image instead');
    expect(c.confirmTurn).not.toBe(beforeImport); // the import entered the real queue before recognition
    await identify('second');
    if (queued) { c.confirmPick(true); await ahead; }
    await new Promise(resolve => setImmediate(resolve));
    const staleQuestion = $('confirmDlg').open;
    c.confirmPick(true); await work;
    expect([staleQuestion, paths.filter(p => p.startsWith('/v1/agents/import'))]).toEqual([false, ['/v1/agents/import']]);
  });

  it('drains the default-image question after declining Build and retiring the import opening', async () => {
    const { c, $, paths, identify } = fresh(['importAgentFile', 'forgetAgentCopies', 'imageDecision', 'sfFetch'], {
      error: 'Fixture image', code: 'image_decision', mayBuild: true,
    }, {
      importLifetime: new AbortController(), peekImportTemplate: async () => null, paramFormResolve: null,
      endSendOpening() {}, updateInboxBadge() {},
    });
    await identify('first'); realQuestions(c);
    const work = c.importAgentFile(new Blob(['fixture']));
    await new Promise(resolve => setImmediate(resolve));
    expect($('confirmText').textContent).toContain('Build this image');
    const ahead = c.askConfirm('Unrelated question'), before = c.confirmTurn;
    c.confirmPick(false);
    await new Promise(resolve => setImmediate(resolve));
    expect(c.confirmTurn).not.toBe(before);
    expect($('confirmText').textContent).toBe('Unrelated question');
    c.forgetAgentCopies();
    c.confirmPick(true); await ahead;
    await new Promise(resolve => setImmediate(resolve));
    const stale = $('confirmDlg').open;
    c.confirmPick(true); await c.confirmTurn; await work;
    expect([stale, paths.filter(path => path.startsWith('/v1/agents/import')), c.pagePerson]).toEqual([false, ['/v1/agents/import'], 'first']);
  });

  it('preserves a token when the first identity agrees and clears it at session end', async () => {
    const { c, $, identify } = fresh(['newCliToken', 'pageSessionEnded'], { token: 'sample' }, {
      clearSecurityNotice() {}, sfDrop() {}, pageSecretsPutAway() {}, runPageHooks() {},
    });
    await c.newCliToken(); await identify('first');
    expect($('cliTokenOut').textContent).toBe('sample');
    c.pageSessionEnded();
    expect($('cliTokenOut').textContent).toBe('');
  });

  it('does not fall back to copying a CLI token after its clipboard write is refused', async () => {
    const writing = gate(), permission = gate(), fallback: string[] = [];
    const { c, $ } = page(['newCliToken', 'copyText'], {
      api: async () => ({ token: 'sample' }), window: { isSecureContext: true }, loadCliTokens() {},
      navigator: { clipboard: { writeText: () => { writing.open(null); return permission.p; } } },
      document: { createElement: (name: string) => { fallback.push(name); return element(); } },
    });
    settingsOpening(c); await c.openAiDlg('security');
    const work = c.newCliToken(); await writing.p;
    $('aiDlg').close(); await c.openAiDlg('security');
    permission.fail(Error('clipboard refused')); await work;
    expect([fallback, $('cliTokenOut').textContent]).toEqual([[], '']);
  });

  it.each(['native', 'save'])('retires passkey enrolment while its %s reply is held', async stage => {
    const pending = gate(), sent = gate(), posts: string[] = [], displayed: string[] = [];
    let nativeSignal: AbortSignal | undefined;
    const { c, $ } = page(['sfAddPasskey'], {
      sfState: {}, pageHold: (fn: any) => fn(), sfProof() {}, b64uToBuf() {}, bufToB64u() {},
      sfAfterChange: () => displayed.push('codes'), sfFail: () => displayed.push('error'),
      navigator: { credentials: { create: async ({ signal }: { signal: AbortSignal }) => {
        nativeSignal = signal;
        if (stage === 'native') { sent.open(null); await pending.p; }
        return { response: {} };
      } } },
      api: async (path: string) => {
        posts.push(path);
        if (path.endsWith('/options')) return { user: {}, excludeCredentials: [] };
        sent.open(null); return pending.p;
      },
    });
    $('aiDlg').showModal();
    const work = c.sfAddPasskey(element()); await sent.p;
    c.latest('pageSession'); c.setRequestOwner('second');
    pending.open({ ownerId: 'first', backupCodes: ['sample'] }); await work;
    expect([posts.length, nativeSignal?.aborted, displayed]).toEqual([stage === 'native' ? 1 : 2, true, []]);
  });

  it.each(['restore', 'move', 'rehost'])('carries the original owner through the %s conflict and retry decision', async operation => {
    for (const when of ['before question', 'while answering']) {
      const reply = gate(), sent = gate(), asked = gate(), choice = gate();
      const questions: string[] = [], posts: string[] = [];
      const sheet = { active: true, lifetime: new AbortController() };
      const { c } = page(['restoreFromBackup', 'moveHostAgent', 'moveHostPost', 'rehostAgent', 'trackQuestion'], {
        pendingQuestions: new WeakMap(), sheetSession: sheet, hosts: [{ id: 'runner', name: 'Runner' }],
        channelsLostOnExport: () => '', budgetSwitchLostOnExport: () => '',
        askText: async () => operation === 'restore' ? 'Example' : '1',
        askConfirm: async (message: string) => {
          questions.push(message);
          if (!message.includes('Fixture conflict')) return true;
          asked.open(null); return choice.p;
        },
        api: async (path: string) => {
          if (path === '/v1/peers') return [{ id: 'peer', name: 'Peer' }];
          posts.push(path); sent.open(null); return posts.length === 1 ? reply.p : {};
        },
      });
      const work = operation === 'restore' ? c.restoreFromBackup('a1', 'date', 'Example', sheet.lifetime.signal)
        : operation === 'move' ? c.moveHostAgent('a1', 'Example') : c.rehostAgent('a1', 'Example');
      await sent.p;
      const switchAccount = () => { c.latest('pageSession'); c.setRequestOwner('second'); };
      if (when === 'before question') switchAccount();
      reply.fail(Object.assign(Error('Fixture conflict'), {
        code: { restore: 'other_key', move: 'pinned_image_missing', rehost: 'source_choice' }[operation],
        data: { sourceChoice: { id: 'source', name: 'Source' } },
      }));
      if (when === 'while answering') { await asked.p; switchAccount(); }
      choice.open(true); await work;
      expect([posts.length, questions.filter(q => q.includes('Fixture conflict')).length], when)
        .toEqual([1, when === 'before question' ? 0 : 1]);
    }
  });

  it.each(['restore', 'sheet restore', 'move', 'rehost'])('retires a queued %s question when its opening is disposed in the same account', async operation => {
    const restoring = operation.includes('restore');
    const conflict = gate(), posted = gate(), posts: string[] = [];
    const { c, $ } = page(['restoreFromBackup', 'moveHostAgent', 'moveHostPost', 'rehostAgent'], {
      hosts: [{ id: 'runner', name: 'Runner' }], channelsLostOnExport() { return ''; }, budgetSwitchLostOnExport() { return ''; },
      askText: async () => restoring ? 'Example' : '1',
      api: async (path: string) => {
        if (path === '/v1/peers') return [{ id: 'peer', name: 'Peer' }];
        posts.push(path); posted.open(null); return posts.length === 1 ? conflict.p : {};
      },
    });
    realQuestions(c); settingsOpening(c); await c.openAiDlg('backups');
    vm.runInContext(js.match(/^class AgentSheetSession \{[\s\S]*?^\}/m)![0], c);
    c.sheetSession = vm.runInContext("new AgentSheetSession('a1', { closest: () => ({ open: true }), remove() {} })", c);
    const work = restoring ? c.restoreFromBackup('a1', 'date', 'Example', operation === 'sheet restore' ? c.sheetSession.lifetime.signal : undefined)
      : operation === 'move' ? c.moveHostAgent('a1', 'Example') : c.rehostAgent('a1', 'Example');
    if (!restoring) {
      await new Promise(resolve => setImmediate(resolve));
      expect($('confirmDlg').open).toBe(true); c.confirmPick(true);
    }
    await posted.p;
    const ahead = c.askConfirm('Unrelated question'), before = c.confirmTurn;
    conflict.fail(Object.assign(Error('Fixture conflict'), {
      code: restoring ? 'other_key' : operation === 'move' ? 'pinned_image_missing' : 'source_choice',
      data: { sourceChoice: { id: 'source', name: 'Source' } },
    }));
    await new Promise(resolve => setImmediate(resolve));
    expect(c.confirmTurn).not.toBe(before);
    expect($('confirmText').textContent).toBe('Unrelated question');
    if (operation === 'restore') { $('aiDlg').close(); await c.openAiDlg('backups'); }
    else c.sheetSession.dispose();
    c.confirmPick(true); await ahead;
    await new Promise(resolve => setImmediate(resolve));
    const stale = $('confirmDlg').open;
    c.confirmPick(true); await c.confirmTurn; await work;
    expect([stale, posts.length, c.displayedOwner]).toEqual([false, 1, 'first']);
  });

  it('sends no sharing PATCH while the newer source snapshot is outstanding', async () => {
    const old = gate(), newer = gate(), writes: string[] = [];
    const { c } = page(['shareSourceForInvite', 'readProfiles', 'readHosts', 'readFleetMeta', 'fleetListRequest'], {
      profiles: [{ id: 'private', name: 'Private source' }],
      api: async (path: string, opts: any) => {
        if (opts.method) writes.push(path);
        return path === '/v1/account' ? { ownerId: 'first' } : old.p;
      },
    });
    const share = c.shareSourceForInvite(c.pageRequest());
    const fetch = c.api;
    c.api = async (path: string, opts: any) => opts.method ? fetch(path, opts) : path === '/v1/account' ? { ownerId: 'first' } : newer.p;
    const refresh = c.readFleetMeta();
    old.open([{ id: 'private', name: 'Private source' }]);
    await new Promise(resolve => setImmediate(resolve));
    const beforeSnapshot = [...writes];
    newer.open([{ id: 'already-shared', shared: true }]); await Promise.all([refresh, share]);
    expect([beforeSnapshot, writes]).toEqual([[], []]);
  });

  it('discards standalone profile and host reads after a switch with no newer read', async () => {
    const reply = gate();
    const { c } = page(['readProfiles', 'readHosts', 'fleetListRequest'], {
      profiles: ['old profile'], hosts: ['old host'],
      api: async (path: string) => path === '/v1/account' ? { ownerId: 'first' } : reply.p,
    });
    const reads = [c.readProfiles(), c.readHosts()];
    await new Promise(resolve => setImmediate(resolve));
    c.latest('pageSession'); c.setRequestOwner('second'); reply.open(['wrong']);
    expect(await Promise.all(reads)).toEqual([undefined, undefined]);
    expect([c.profiles, c.hosts]).toEqual([['old profile'], ['old host']]);
  });
});

it('the recovery submit keeps its one-time code out of the account actually read at sign-in', async () => {
  const identity = gate(), requested = gate();
  const { c, $ } = page(['acctRecoverSubmit', 'pageSignedIn', 'showRecoveryCode', 'pageSecretNotHere'], {
    pagePerson: null, pagePersonAway: false, pageSignedOut: false, pageSecretShown() {},
    pageSigningIn: (fn: any) => fn(), rememberPassword() {}, hideRecoverForm() {}, loadConfig() {},
    api: async () => ({ username: 'member', ownerId: 'first', recoveryCode: 'sample code' }),
    loadMyAccount: async () => { requested.open(null); c.pagePerson = await identity.p; },
  });
  const work = c.acctRecoverSubmit(); await requested.p;
  identity.open('second'); await work;
  expect([$('recoveryDlg').open, $('recoveryCode').textContent]).toEqual([false, '']);
});

it('a late reveal leaves a second press of the same button busy until its own reply', async () => {
  const first = gate(), second = gate(), button = element();
  let count = 0;
  const { c, $ } = page(['revealFleetKey'], { api: () => ++count === 1 ? first.p : second.p });
  const dlg = $('aiDlg'); dlg.showModal();
  const earlier = c.revealFleetKey('media', button);
  expect(button.disabled).toBe(true);
  dlg.close(); c.renewDialogOpening(dlg); dlg.showModal();
  expect(button.disabled).toBe(false);
  const later = c.revealFleetKey('media', button);
  first.open({ key: 'old sample' }); await earlier;
  expect([button.disabled, $('fleetkey-media').textContent]).toEqual([true, '']);
  second.open({ key: 'current sample' }); await later;
  expect([button.disabled, $('fleetkey-media').textContent]).toEqual([false, 'current sample']);
});

describe('one-time outputs across presses and session expiry', () => {
  it.each(['reset', 'full token', 'move token'])('keeps the second %s after the first clipboard write rejects', async kind => {
    const pending = gate(), writing = gate(), fallback: string[] = [], copies: string[] = [];
    let presses = 0;
    const { c, $, toasts } = page(['sendResetLink', 'newCliToken', 'copyText'], {
      api: async () => { presses++; return { claimPath: '/link' + presses, token: 'fixture ' + presses }; },
      appConfig: {}, location: { origin: 'https://example.org' }, loadCliTokens() {},
      window: { isSecureContext: true },
      navigator: { clipboard: { writeText(value: string) { copies.push(value); if (copies.length === 1) { writing.open(null); return pending.p; } } } },
      document: { createElement(name: string) { fallback.push(name); return element(); } },
    });
    $('aiDlg').showModal();
    const press = (n: number) => kind === 'reset' ? c.sendResetLink('id' + n, 'Member ' + n)
      : c.newCliToken((kind === 'move token') === (n === 2) ? 'rehost' : undefined);
    const earlier = press(1); await writing.p; await press(2);
    const count = toasts.length;
    pending.fail(Error('clipboard declined')); await earlier;
    expect([fallback, toasts.length, $(kind === 'reset' ? 'acctInviteOut' : 'cliTokenOut').textContent]).toEqual([[], count, copies[1]]);
  });

  it.each(['reset', 'full token', 'move token', 'authenticator'])('discards a late %s response before display or copying', async kind => {
    const first = gate(), second = gate(), sent: string[] = [], copies: string[] = [];
    const { c, $, toasts } = page(['sendResetLink', 'newCliToken', 'sfStartTotp', 'sfCloseTotp'], {
      appConfig: {}, location: { origin: 'https://example.org' }, btoa, sfProof() {}, pageHold: (fn: any) => fn(),
      copyText: (value: string) => { copies.push(value); return true; }, loadCliTokens() {}, pageReloadWhenQuiet() {},
      api: (path: string) => { sent.push(path); return sent.length === 1 ? first.p : second.p; },
    });
    $('aiDlg').showModal();
    const press = (n: number) => {
      if (kind === 'reset') return c.sendResetLink('id' + n, 'Member ' + n);
      if (kind === 'authenticator') return c.sfStartTotp($('sfAddTotpBtn'));
      return c.newCliToken(kind === 'move token' ? 'rehost' : undefined);
    };
    const response = (id: string) => ({ id, qr: 'fixture', secret: id, token: id, claimPath: '/' + id });
    const old = press(1), current = press(2);
    second.open(response('next')); await current;
    const output = $(kind === 'reset' ? 'acctInviteOut' : kind === 'authenticator' ? 'sfTotpSecret' : 'cliTokenOut');
    expect(output.textContent).toContain('next');
    const shown = [output.textContent, [...copies], [...toasts]];
    first.open(response('old')); await old;
    expect([output.textContent, copies, toasts]).toEqual(shown);
  });

  it('keeps the replacement authenticator setup after a late conflict in the same Settings opening', async () => {
    const conflict = gate(), sent = gate(); let setups = 0;
    const { c, $ } = page(['sfStartTotp', 'sfConfirmTotp', 'sfCloseTotp'], {
      pageHold: (fn: any) => fn(), sfProof() {}, pageReloadWhenQuiet() {}, btoa, sfFail(e: Error) { $('sfBoxErr').textContent = e.message; },
      api: (path: string) => {
        if (path.endsWith('/confirm')) { sent.open(null); return conflict.p; }
        return { id: 'setup' + ++setups, secret: 'sample', qr: 'fixture' };
      },
    });
    $('aiDlg').showModal(); await c.sfStartTotp(element());
    const confirming = c.sfConfirmTotp(); await sent.p;
    await c.sfStartTotp(element()); conflict.fail(Object.assign(Error('Old setup'), { status: 409 })); await confirming;
    expect([$('sfTotpBox').hidden, $('sfTotpBox').dataset.id, $('sfBoxErr').textContent]).toEqual([false, 'setup2', '']);
  });

  // HB-0523: an app confirmed as its person closed Settings brought the only codes they have, shown once a read says they
  // are still the one here. New backup codes pressed meanwhile waits for them (review), then fails or makes the next.
  it.each([['fails', ['code one']], ['makes new ones', ['code one', 'code two']]] as const)('New backup codes pressed while an app confirmed in a closed Settings is out: it %s', async (second, expected) => {
    const replies = [gate(), gate()], bodies: unknown[] = [], shown: string[] = [], read: string[] = [], failed: string[] = [];
    const { c, $ } = page(['sfConfirmTotp', 'sfNewBackupCodes'], {
      sfProof: () => ({ current: $('sfCurPw').value }), sfFail: (e: Error) => failed.push(e.message), sfCloseTotp() {},
      sfAfterChange: async (r: { backupCodes?: string[] }) => { if (r?.backupCodes) shown.push(...r.backupCodes); },
      showBackupCodes: async (codes: string[]) => { shown.push(...codes); },
      pageSecretLater: (whose: string, show: () => Promise<void>) => { read.push(whose); return show(); },
      api: (_url: string, o: { body?: unknown }) => { bodies.push(o.body); return replies[bodies.length - 1]!.p; },
    });
    settingsOpening(c); await c.openAiDlg('security');
    $('sfTotpBox').dataset.id = 'fixture'; $('sfTotpCode').value = '123456';
    const confirming = c.sfConfirmTotp();
    await until('the first press sent', () => bodies.length === 1);
    $('aiDlg').close();
    await c.openAiDlg('security');
    $('sfCurPw').value = 'second made-up passphrase';
    const making = c.sfNewBackupCodes(element());
    await new Promise(resolve => setImmediate(resolve));
    expect(bodies).toHaveLength(1); // not sent while the app's answer is out
    replies[0]!.open({ ok: true, ownerId: 'first', backupCodes: ['code one'] });
    await confirming;
    expect([shown, read]).toEqual([['code one'], ['first']]);
    await until('the second press sent', () => bodies.length === 2);
    expect(bodies[1]).toEqual({ current: 'second made-up passphrase' });
    if (second === 'fails') replies[1]!.fail(Object.assign(Error('Current password is wrong.'), { status: 401 }));
    else replies[1]!.open({ ownerId: 'first', backupCodes: ['code two'] });
    await making;
    expect([shown, failed]).toEqual([expected, second === 'fails' ? ['Current password is wrong.'] : []]);
  });

  it.each(['totp', 'passkey'])('restores issued %s backup codes to their owner after expiry during the final POST', async method => {
    const reply = gate(), sent = gate();
    const { c, $ } = page(['sfConfirmTotp', 'sfAddPasskey', 'pageSessionEnded', 'pageSecretLater', 'pageSecretsBack',
      'showBackupCodes', 'closeBackupCodes', 'pageSecretShown', 'pageSecretNotHere', 'pagePersonIs'], {
      pagePerson: 'first', pagePersonAway: false, pageSignedOut: false, pageCleared: false, sfPending: null, pageSignIns: 0, pageSecretsAway: [], window: {},
      pageHold: (fn: any) => fn(), sfProof() {}, sfState: {}, b64uToBuf() {}, bufToB64u() {}, sfFail(e: Error) { throw e; },
      navigator: { credentials: { create: async () => ({ response: {} }) } },
      clearSecurityNotice() {}, sfDrop() {}, runPageHooks() {}, pageSecretsPutAway() {}, pageReloadWhenQuiet() {},
      api: async (path: string) => { if (path.endsWith('/options')) return { user: {}, excludeCredentials: [] }; sent.open(null); return reply.p; },
    });
    $('aiDlg').showModal(); $('sfTotpBox').dataset.id = 'fixture';
    const enrolling = method === 'totp' ? c.sfConfirmTotp() : c.sfAddPasskey(element());
    await sent.p; c.pageSessionEnded(); $('loginDlg').showModal();
    reply.open({ ownerId: 'first', backupCodes: ['fixture code'] });
    await new Promise(resolve => setImmediate(resolve));
    expect([c.pageSecretsAway.length, $('backupDlg').open]).toEqual([1, false]);
    $('loginDlg').close(); c.pagePersonIs('first', true);
    expect([$('backupDlg').open, $('backupCodes').textContent]).toEqual([true, 'fixture code']);
    c.closeBackupCodes(); await enrolling;
  });

  it('defers the recovery sign-in code after the fleet ends the replacement session', async () => {
    const fleet = gate(), reading = gate();
    const { c, $ } = page(['acctRecoverSubmit', 'pageSignedIn', 'pageSessionEnded', 'pageSecretNotHere', 'showRecoveryCode',
      'pageSecretLater', 'pageSecretsBack', 'pageSecretShown'], {
      pagePerson: null, pagePersonAway: false, pageSignedOut: false, pageSignIns: 1, pageSecretsAway: [], window: {},
      pageSigningIn: (fn: any) => fn(), rememberPassword() {}, hideRecoverForm() {}, loadConfig() {},
      api: async () => ({ ownerId: 'first', recoveryCode: 'fixture code' }),
      loadMyAccount: async () => { c.pagePerson = 'second'; c.setRequestOwner('second'); },
      refresh: async () => { reading.open(null); await fleet.p; c.pageSessionEnded(); $('loginDlg').showModal(); },
      clearSecurityNotice() {}, sfDrop() {}, runPageHooks() {}, pageSecretsPutAway() {},
    });
    const work = c.acctRecoverSubmit(); await reading.p; fleet.open(null); await work;
    expect([$('recoveryDlg').open, $('recoveryCode').textContent, c.pageSecretsAway.length]).toEqual([false, '', 1]);
    $('loginDlg').close(); c.pageSignedOut = c.pagePersonAway = false; c.pagePerson = 'first'; c.setRequestOwner('first'); c.pageSecretsBack('first');
    expect([$('recoveryDlg').open, $('recoveryCode').textContent]).toEqual([true, 'fixture code']);
  });

  // HB-1971: each set of codes made replaced the one before, so of a person's codes of a kind only the newest is shown, in
  // whatever order they come or are kept; what waited on an older one goes on with the newest, never left waiting.
  const flush = () => new Promise(resolve => setImmediate(resolve));
  let closeRecovery = () => {}; // Done on the recovery code, as closeRecoveryCode does it
  it('of a person\'s backup codes kept while signed out, only the newest comes back, and the older settle with it (HB-1971)', async () => {
    const { c, $ } = page(['pageSecretLater', 'pageSecretsBack', 'showBackupCodes', 'closeBackupCodes', 'pageSecretShown', 'pageSecretNotHere'], {
      pagePerson: 'first', pagePersonAway: false, pageSignedOut: true, pageSignIns: 1, pageSecretsAway: [], window: {}, pageReloadWhenQuiet() {},
    });
    const settled: string[] = [];
    c.sfKeepIssuedCodes({ ownerId: 'first', backupCodes: ['older code'] }).then(() => settled.push('older'));
    c.sfKeepIssuedCodes({ ownerId: 'first', backupCodes: ['newer code'] }).then(() => settled.push('newer'));
    expect(c.pageSecretsAway).toHaveLength(1);
    c.pageSignedOut = false; c.pageSecretsBack('first');
    expect([$('backupDlg').open, $('backupCodes').textContent]).toEqual([true, 'newer code']);
    await flush();
    expect(settled).toEqual([]);
    c.closeBackupCodes(); await flush();
    expect([settled.sort(), c.pageSecretsAway]).toEqual([['newer', 'older'], []]);
  });
  it('a recovery code older than the one on the screen is not drawn over it, and a newer one takes the screen; one Done settles both (HB-1971)', async () => {
    const { c, $ } = page(['showRecoveryCode', 'recoveryCodeClosed', 'pageSecretShown', 'pageSecretNotHere', 'pageSecretLater'], {
      pagePerson: 'first', pagePersonAway: false, pageSignedOut: false, pageSignIns: 1, pageSecretsAway: [], window: {}, pageReloadWhenQuiet() {},
    });
    closeRecovery = () => { $('recoveryDlg').close(); c.recoveryCodeClosed(); };
    const settled: string[] = [];
    const older = c.pageCodesIssued('recovery', 'first'), newer = c.pageCodesIssued('recovery', 'first');
    c.showRecoveryCode('newer code', 'Fixture words.', 'first', { issued: newer }).then(() => settled.push('newer'));
    c.showRecoveryCode('older code', 'Fixture words.', 'first', { issued: older }).then(() => settled.push('older'));
    expect([$('recoveryDlg').open, $('recoveryCode').textContent]).toEqual([true, 'newer code']);
    closeRecovery(); await flush();
    expect(settled.sort()).toEqual(['newer', 'older']);
    settled.length = 0;
    c.showRecoveryCode('first code', 'Fixture words.', 'first').then(() => settled.push('first'));
    c.showRecoveryCode('second code', 'Fixture words.', 'first').then(() => settled.push('second'));
    expect([$('recoveryDlg').open, $('recoveryCode').textContent]).toEqual([true, 'second code']);
    await flush();
    expect(settled).toEqual([]);
    closeRecovery(); await flush();
    expect(settled.sort()).toEqual(['first', 'second']);
  });

  // Both dimensions of "newest" (HB-1971 review): a person's backup codes do not displace their recovery code, and one
  // person's codes do not displace another's.
  it('keeps one person\'s backup codes and recovery code side by side, and gives back each kind (HB-1971)', async () => {
    const { c, $ } = page(['pageSecretLater', 'pageSecretsBack', 'showBackupCodes', 'closeBackupCodes', 'showRecoveryCode', 'recoveryCodeClosed', 'pageSecretShown', 'pageSecretNotHere'], {
      pagePerson: 'first', pagePersonAway: false, pageSignedOut: true, pageSignIns: 1, pageSecretsAway: [], window: {}, pageReloadWhenQuiet() {},
    });
    const settled: string[] = [];
    c.sfKeepIssuedCodes({ ownerId: 'first', backupCodes: ['backup fixture'] }).then(() => settled.push('backup'));
    c.showRecoveryCode('recovery fixture', 'Fixture words.', 'first').then(() => settled.push('recovery'));
    expect(c.pageSecretsAway).toHaveLength(2);
    c.pageSignedOut = false; c.pageSecretsBack('first');
    expect([$('backupCodes').textContent, $('recoveryCode').textContent, $('backupDlg').open, $('recoveryDlg').open]).toEqual(['backup fixture', 'recovery fixture', true, true]);
    c.closeBackupCodes(); $('recoveryDlg').close(); c.recoveryCodeClosed(); await flush();
    expect(settled.sort()).toEqual(['backup', 'recovery']);
  });
  it('keeps two people\'s recovery codes apart: each is its own person\'s newest (HB-1971)', async () => {
    const { c, $, notices } = page(['pageSecretLater', 'pageSecretsBack', 'showRecoveryCode', 'recoveryCodeClosed', 'pageSecretShown', 'pageSecretNotHere'], {
      pagePerson: 'first', pagePersonAway: false, pageSignedOut: true, pageSignIns: 1, pageSecretsAway: [], window: {}, pageReloadWhenQuiet() {},
    });
    const settled: string[] = [];
    c.showRecoveryCode('code for first', 'Fixture words.', 'first').then(() => settled.push('first'));
    c.showRecoveryCode('code for second', 'Fixture words.', 'second').then(() => settled.push('second'));
    expect(c.pageSecretsAway).toHaveLength(2);
    c.pageSignedOut = false; c.pageSecretsBack('first');
    expect([$('recoveryDlg').open, $('recoveryCode').textContent]).toEqual([true, 'code for first']);
    expect(notices).toEqual(['A recovery code was made for the account signed in here before, not this one, so it is not shown here. If it was not saved, sign in as that account and make a new one: Settings → You → Recovery code. The new one replaces it.']);
    await flush();
    expect(settled).toEqual(['second']);
    $('recoveryDlg').close(); c.recoveryCodeClosed(); await flush();
    expect(settled).toEqual(['second', 'first']);
  });

  // HB-1972: Settings closed while family accounts were being turned on. The switch went through, and the recovery code it
  // brought is the new account's only one: kept for that account's own id. The shared password's owner who asked is the
  // same id on every install with a shared password ("dev-owner"), so a read naming it shows nothing and lets nothing go:
  // the code waits on (review of S67). A read naming anyone else gets a notice of where to make a new one, never the code.
  const FAMILY_LOST = 'Family accounts are on. The new account\'s recovery code was not saved on this page, and it is not shown to the account signed in here now. If it was not saved, sign in with the username chosen when family accounts were turned on, and make a new one: Settings → You → Recovery code. The new one replaces it.';
  const familyPage = (restarting: boolean) => {
    const reply = gate(), sent = gate();
    const made = page(['turnOnFamilyAccounts', 'familyCodeLater', 'familyCodeAway', 'pageSecretLater', 'pageSecretsBack', 'showRecoveryCode',
      'recoveryCodeClosed', 'pageSecretShown', 'pageSecretNotHere', 'pageSecretsPutAway'], {
      pagePerson: 'dev-owner', pagePersonAway: false, pageSignedOut: false, pageSignIns: 1, pageSecretsAway: [], window: {}, pageReloadWhenQuiet() {},
      api: async () => { sent.open(null); return reply.p; },
    });
    const { c, $ } = made;
    closeRecovery = () => { $('recoveryDlg').close(); c.recoveryCodeClosed(); };
    c.setRequestOwner('dev-owner');
    $('aiDlg').showModal(); $('famUser').value = 'fixture-owner'; $('famPw').value = 'made-up passphrase';
    let done = false;
    void c.turnOnFamilyAccounts(element()).then(() => { done = true; });
    const answer = () => reply.open({ ok: true, username: 'fixture-owner', restarting, recoveryCode: 'fixture code', ownerId: 'acct-fixture', adoptionNotice: '' });
    return { ...made, sent: sent.p, answer, done: () => done };
  };
  it.each([
    ['the new account, signed in after the restart', 'acct-fixture', true],
    ['another account', 'someone-else', false],
  ] as const)('keeps the family-accounts recovery code when Settings closed before the answer, past reads of the shared owner on two installs, for a read naming %s', async (_name, reader, shown) => {
    const { c, $, notices, sent, answer, done } = familyPage(true);
    await sent;
    $('aiDlg').close();
    answer();
    await flush();
    expect([$('recoveryDlg').open, c.pageSecretsAway.length, done()]).toEqual([false, 1, false]);
    // This install's shared owner, then another install's at the same address: the same id, which says neither.
    for (const install of ['this install', 'another install']) {
      c.pageSecretsBack('dev-owner');
      expect([install, $('recoveryDlg').open, $('recoveryCode').textContent, c.pageSecretsAway.length, notices]).toEqual([install, false, '', 1, []]);
    }
    c.pagePerson = reader; c.setRequestOwner(reader); c.pageSecretsBack(reader);
    if (shown) {
      expect([$('recoveryDlg').open, $('recoveryCode').textContent, notices]).toEqual([true, 'fixture code', []]);
      expect($('recoveryLede').innerHTML).toContain('you sign in as "fixture-owner" from now on');
      closeRecovery();
    } else {
      expect([$('recoveryDlg').open, $('recoveryCode').textContent]).toEqual([false, '']);
      expect(notices).toEqual([FAMILY_LOST]);
    }
    await until('the switch is done with', () => done());
    expect(c.pageSecretsAway).toEqual([]);
  });
  it('keeps the family code it showed, put away when the session ended, through a sign-in of the shared owner before the restart (restarting: false)', async () => {
    const { c, $, notices, sent, answer, done } = familyPage(false);
    await sent;
    answer();
    await until('the code is shown in Settings', () => $('recoveryDlg').open);
    expect($('recoveryCode').textContent).toBe('fixture code');
    // The session ends before it is saved: Settings closes, and the code waits for its person.
    $('aiDlg').close(); c.pageSignedOut = c.pagePersonAway = true; c.pageSecretsPutAway();
    expect([$('recoveryDlg').open, c.pageSecretsAway.length]).toEqual([false, 1]);
    // The shared owner signs in again, still in shared-password mode: the code is neither shown nor let go.
    c.pageSignedOut = c.pagePersonAway = false; c.pageSecretsBack('dev-owner');
    expect([$('recoveryDlg').open, c.pageSecretsAway.length, notices]).toEqual([false, 1, []]);
    // Restarted, and signed in with the new username: it is theirs.
    c.pagePerson = 'acct-fixture'; c.setRequestOwner('acct-fixture'); c.pageSecretsBack('acct-fixture');
    expect([$('recoveryDlg').open, $('recoveryCode').textContent]).toEqual([true, 'fixture code']);
    closeRecovery();
    await until('the switch is done with', () => done());
    // Someone else first, instead: the family's own words, not "sign in as that account".
    const other = familyPage(false);
    await other.sent; other.answer();
    await until('the code is shown in Settings', () => other.$('recoveryDlg').open);
    other.$('aiDlg').close(); other.c.pageSignedOut = other.c.pagePersonAway = true; other.c.pageSecretsPutAway();
    other.c.pageSignedOut = other.c.pagePersonAway = false; other.c.pageSecretsBack('someone-else');
    expect([other.$('recoveryDlg').open, other.c.pageSecretsAway.length, other.notices]).toEqual([false, 0, [FAMILY_LOST]]);
  });
});
