/**
 * The web page's own functions (web/index.html as shipped), each run against a
 * small made-up DOM and an api() whose answers come back when the test says.
 * A reply lands only on the agent, draft or request it was for; what a reply
 * says is read in full (applied, saved for later, refused); a change made and
 * saved does not hold the sheet's redraw back (deep audit of v2.177.0: HB-0583
 * to HB-0591, HB-0595, HB-0466, HB-0474, HB-0475, HB-0495). The click-through
 * (scripts/ui-clickthrough.mjs, repliesStayWithTheirAgent and the scenarios
 * beside it) drives the same paths in a real browser. Names are the invented
 * household's (docs/deck/shot-data.mjs).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { pageLatest, pageMarkup } from './helpers/pageMarkup.js';
import { webcrypto } from 'node:crypto';
import { readPage, readPageScripts } from '../scripts/page-source.mjs';
import { until } from './helpers/until.js';

const html = readPage(new URL('../web/index.html', import.meta.url).pathname); // with its scripts (web/app/, HB-0811)
const js = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
function source(name: string): string {
  const m = new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^\\}`, 'm').exec(js)
    ?? new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{.*\\}$`, 'm').exec(js);
  if (!m) throw new Error(`no function ${name} in web/index.html`);
  return m[0];
}
/** Install the fetch helper and the sign-in response handler as the page does. */
function loadPageApi(ctx: vm.Context) {
  const api = js.match(/^const api = async [\s\S]*?^\};$/m)![0];
  ctx.latest = pageLatest(); ctx.pagePerson = 'first'; ctx.pagePersonAway = false;
  const signin = readPageScripts('web/index.html').find(s => s.src === 'signin.js')!.code;
  const hooks = signin.match(/^registerPageHooks\([\s\S]*?^\}\);/gm) ?? [];
  vm.runInContext([constant('pageEvents'), source('registerPageHooks'), api, source('pageRequest'), source('requireRequestSession'), source('bindAccountWrite'), source('signInFailure'),
    ...hooks].join('\n'), ctx);
}
/** The page's own markup helpers (html`…`, raw) and onAction (its event-action attributes), with esc as the sandboxes stub it. */
const markup = pageMarkup((v: unknown) => String(v ?? ''));
const onAction = vm.runInNewContext(`(${source('onAction')})`, markup);
/** A top-level `const name = …;` of the page (to the first line that ends with ";"). */
function constant(name: string): string {
  const m = new RegExp(`^const ${name} = [\\s\\S]*?;$`, 'm').exec(js);
  if (!m) throw new Error(`no const ${name} in web/index.html`);
  return m[0].replace(/^const /, 'var ');
}

type El = {
  id: string; value: string; textContent: string; innerHTML: string; hidden: boolean; disabled: boolean; checked: boolean;
  style: Record<string, string>; dataset: Record<string, string>; isConnected: boolean; childElementCount: number;
  options: Array<{ value: string; defaultSelected: boolean }>;
  focus(): void; querySelectorAll(sel: string): unknown[]; closest(sel: string): unknown; contains(el: unknown): boolean;
};
function element(id = ''): El {
  let inner = '';
  const el: El = {
    id, value: '', textContent: '', hidden: false, disabled: false, checked: false, style: {}, dataset: {}, isConnected: true,
    childElementCount: 0, options: [], focus() {}, querySelectorAll: () => [], closest: () => null, contains: () => false,
    get innerHTML() { return inner; },
    set innerHTML(v: string) {
      inner = String(v); // as a browser's does: html`…` is a String object (web/app/core.js)
      // A <select>'s options are what it holds, and its value follows its selected option, as a browser's does.
      const options = [...v.matchAll(/<option value="([^"]*)"([^>]*)>/g)];
      el.options = options.map((o) => ({ value: o[1]!, defaultSelected: /selected/.test(o[2]!) }));
      if (options.length) el.value = (options.find((o) => /selected/.test(o[2]!)) ?? options[0]!)[1]!;
    },
  };
  return el;
}

const AGENTS = [
  { id: 'a1', name: 'Homework Helper', aiProfileId: 'p1', profileModels: ['claude-sonnet-5'], state: 'RUNNING', runtimeRef: 'docker://x', image: 'hatchabot/runtime:trial' },
  { id: 'a2', name: 'Soccer Schedule', aiProfileId: 'p1', profileModels: ['claude-sonnet-5'], state: 'RUNNING', runtimeRef: 'docker://y' },
  { id: 'a3', name: 'Garden Planner', aiProfileId: 'p1', profileModels: ['claude-sonnet-5'], state: 'STOPPED', runtimeRef: 'docker://z' },
];
type Init = { method?: string; body?: Record<string, unknown> };
type Call = Init & { url: string };
/** A gate: the request waits until the test opens it. */
function gate<T = unknown>() {
  let open!: (v: T) => void, fail!: (e: unknown) => void;
  const p = new Promise<T>((res, rej) => { open = res; fail = rej; });
  return { p, open, fail };
}

/** The named page functions (and one-line consts) in a context of their own, with `extra` as its globals. */
function page(names: string[], extra: Record<string, unknown> = {}, consts: string[] = []) {
  if (names.includes('faApply')) names = [...names, 'faApplySelection'];
  const nodes = new Map<string, El>();
  // A dialog the test gives as a global is the one $() finds: in a browser an element's id is a property of window too.
  const $ = (id: string): El => { if (/Dlg$/.test(id) && Object.hasOwn(c, id)) return c[id]; if (!nodes.has(id)) nodes.set(id, element(id)); return nodes.get(id)!; };
  const calls: Call[] = [];
  const toasts: string[] = [];
  const noop = () => {};
  const c = vm.createContext({
    pendingQuestions: new WeakMap(), document: { activeElement: null }, faRenderAction: () => {}, $, console, Intl, encodeURIComponent, Math, Date, Promise, String, JSON, Map, Set, Number, Array, Object, crypto: webcrypto, Uint8Array,
    agents: AGENTS.map((a) => ({ ...a })), profiles: [], agentClasses: [], appConfig: {},
    sharingReads: new WeakMap(), pagePerson: 'synthetic-owner', pagePersonAway: false, pageSignedOut: false,
    api: async (url: string, init?: Init) => { calls.push({ url, ...init }); return {}; },
    confirm: () => true, prompt: () => '', toast: (t: string) => { toasts.push(t); }, refresh: async () => {},
    // The page's own dialog (askConfirm, askText: HB-1626), answered as the browser's box was, by this page's confirm and prompt.
    askConfirm: async (text: string) => c.confirm(text), askText: async (text: string, o?: { value?: string }) => c.prompt(text, o?.value ?? ''),
    ...markup, esc: (v: unknown) => String(v ?? ''), jsq: (v: unknown) => String(v ?? ''), onAction, fmtBytes: String,
    v2SheetSaving: () => noop, v2SheetBaseline: noop, V2_SHEET_FORMS: [], sheetReads: new Map(), onRepoPublic: noop, onParamTypeChange: noop,
    v2CtlDrawn: (el: { defaultValue?: string }) => el.defaultValue ?? '', v2AgentId: null, editParamsFills: 0, scheduleSession: null,
    editLoaded: null, peersLoadedFor: null, peersCurrent: null, sharePeopleFor: null, // what the shared buttons' locks ask (SHEET_BUTTONS)
    v2AgentDlg: { open: false }, editDlg: { open: false },
    latest: pageLatest(), // the page's newest-answer turns (web/app/core.js, HB-1624)
    ...extra,
  });
  // One "Its name: " helper for every answer about an agent (HB-0584, HB-0587, HB-0590), and one
  // for where an edit form's answer goes (forAgent), with the saves, reads and fills built on it (HB-0644),
  // and the forms' shared buttons, held by a press and given back to its own agent's forms (HB-1484), as shipped.
  for (const n of ['agentPrefix', 'forAgent', 'sheetSave', 'sheetRead', 'sheetFill', 'sheetPress', 'sheetButton', 'sourceAsSaved', 'withBusy']) if (!(n in extra)) vm.runInContext(source(n), c);
  if (!('sharingRead' in extra)) vm.runInContext(source('sharingRead'), c);
  for (const n of ['v2Find', 'v2Mine', 'MODEL_WAITS_ON_SOURCE', 'SHEET_BUTTONS', 'SHEET_HINTS']) if (!(n in extra)) vm.runInContext(constant(n), c);
  for (const n of names) vm.runInContext(source(n), c);
  for (const n of consts) vm.runInContext(constant(n), c);
  c.AbortController = AbortController;
  vm.runInContext(js.match(/^class AgentSheetSession \{[\s\S]*?^\}/m)![0], c);
  c.openPane = (id: string, tab = 'personality') => {
    c.sheetSession?.dispose();
    c.testRoot = { querySelector: (selector: string) => c.$(selector.slice(1)), closest: () => c.v2AgentDlg.open, remove() {} };
    c.sheetSession = vm.runInContext('new AgentSheetSession(testId, testRoot)', Object.assign(c, { testId: id }));
    Object.assign(c.sheetSession, { tab, owner: true, drafts: {} });
    return c.sheetSession;
  };
  c.openPane('a1');
  for (const key of ['editParams', 'editParamsSaved', 'editParamsFills', 'editData', 'editLoaded', 'peerCandidates', 'peersLoadedFor', 'peersCurrent', 'sharePeopleFor']) {
    c.sheetSession[key] = c[key];
    Object.defineProperty(c, key, { configurable: true, get: () => c.sheetSession[key], set: value => { c.sheetSession[key] = value; } });
  }
  return { c: c as Record<string, any>, $, calls, toasts };
}

describe('the image picker: A, then B while its list loads, then A again: Pin sends nothing of B (HB-0583)', () => {
  it("A's picker is drawn again for A, and Pin waits for A's own list", async () => {
    const lists: Array<ReturnType<typeof gate<string>>> = [];
    const { c, $, calls, toasts } = page(['populateImagePicker', 'saveImagePin'], {
      confirmRebuild: () => true,
      myAccount: { hostOwner: true },
      imageOptionsHtml: () => { const g = gate<string>(); lists.push(g); return g.p; },
    });
    c.api = async (url: string, init: Init) => { calls.push({ url, ...init }); return {}; };
    const A_PIN = 'hatchabot/runtime:trial', B_PIN = 'hatchabot/runtime:candidate';
    const first = c.populateImagePicker(A_PIN);
    lists[0]!.open(`<option value="">Fleet default</option><option value="${A_PIN}" selected>trial</option>`); await first;
    c.openPane('a2'); const b = c.populateImagePicker(B_PIN); // B's list still loading
    expect($('editImage').dataset.agent).toBe('a2');
    c.openPane('a1'); const again = c.populateImagePicker(A_PIN); // back to A before it came
    expect([$('editImage').innerHTML, $('editImage').value]).toEqual([`<option value="${A_PIN}">Loading images…</option>`, A_PIN]);
    await c.saveImagePin();
    expect(calls).toEqual([]);
    expect(toasts).toEqual(['Homework Helper: Its list of images is still loading — choose again once it has.']);
    lists[1]!.open(`<option value="">Fleet default</option><option value="${B_PIN}" selected>candidate</option>`); await b;
    lists[2]!.open(`<option value="">Fleet default</option><option value="${A_PIN}" selected>trial</option>`); await again;
    await c.saveImagePin();
    expect(calls.map((x) => [x.url, x.body])).toEqual([['/v1/agents/a1', { image: A_PIN }], ['/v1/agents/a1/rebuild', { stoppedWaits: true }]]);
  });
});

describe('the image picker: filled again for the same agent (a pin moved elsewhere), it loads as the first fill does', () => {
  it('only the new pin is offered while the list loads, Pin waits, and the answer brings the list', async () => {
    const lists: Array<ReturnType<typeof gate<string>>> = [];
    const { c, $, calls, toasts } = page(['populateImagePicker', 'saveImagePin'], {
      confirmRebuild: () => true,
      myAccount: { hostOwner: true },
      imageOptionsHtml: () => { const g = gate<string>(); lists.push(g); return g.p; },
    });
    c.api = async (url: string, init: Init) => { calls.push({ url, ...init }); return {}; };
    const OLD = 'hatchabot/runtime:trial', MOVED = 'hatchabot/runtime:candidate';
    const first = c.populateImagePicker(OLD);
    lists[0]!.open(`<option value="">Fleet default</option><option value="${OLD}" selected>trial</option><option value="${MOVED}">candidate</option>`); await first;
    expect($('editImage').dataset.loading).toBeUndefined();
    const again = c.populateImagePicker(MOVED);
    expect([$('editImage').innerHTML, $('editImage').value, $('editImage').dataset.loading]).toEqual([`<option value="${MOVED}">Loading images…</option>`, MOVED, '1']);
    await c.saveImagePin();
    expect(calls).toEqual([]);
    expect(toasts).toEqual(['Homework Helper: Its list of images is still loading — choose again once it has.']);
    lists[1]!.open(`<option value="">Fleet default</option><option value="${OLD}">trial</option><option value="${MOVED}" selected>candidate</option>`); await again;
    expect([$('editImage').value, $('editImage').dataset.loading]).toEqual([MOVED, undefined]);
  });
});

describe('the image picker: a list for the agent opened before lands nowhere (HB-0583)', () => {
  it("A's list, answered after B's sheet opened, leaves B's pin; while B's loads, only B's pin is offered", async () => {
    const lists = new Map<string, ReturnType<typeof gate<string>>>();
    const { c, $ } = page(['populateImagePicker'], {
      myAccount: { hostOwner: true },
      imageOptionsHtml: (pin: string) => { const g = gate<string>(); lists.set(pin, g); return g.p; },
    });
    const a = c.populateImagePicker('hatchabot/runtime:trial');
    c.openPane('a2');
    const b = c.populateImagePicker('');
    expect($('editImage').innerHTML).toBe('<option value="">Loading images…</option>');
    expect($('editImage').value).toBe('');
    lists.get('')!.open('<option value="" selected>Fleet default</option><option value="hatchabot/runtime:trial">trial</option>'); await b;
    lists.get('hatchabot/runtime:trial')!.open('<option value="">Fleet default</option><option value="hatchabot/runtime:trial" selected>trial</option>'); await a;
    expect($('editImage').value).toBe('');
    expect($('editImage').dataset.agent).toBe('a2');
  });
});

describe("the Data tab: a change answered late is the first agent's alone (HB-0584)", () => {
  it("A's folder add, late, leaves B's list; B's legacy folder removal sends B's own folders to B", async () => {
    const { c, calls, toasts } = page(['addDataSource', 'removeDataSource'], {
      editData: [], renderDataList(data: unknown[]) { c.editData = data ?? []; },
    });
    const added = gate();
    c.api = async (url: string, init: Init) => { calls.push({ url, ...init }); return init.method === 'POST' ? added.p : { dataSources: [] }; };
    c.$('pathNew').value = '/home/made-up/notes'; c.$('pathAccess').value = 'ro';
    const pending = c.addDataSource();
    // B's sheet opens: its own two legacy folders.
    c.openPane('a2');
    c.editData = [
      { id: 'b-one', legacy: true, hostPath: '/srv/made-up/b-one', mountName: 'b-one', kind: 'folder' },
      { id: 'b-two', legacy: true, hostPath: '/srv/made-up/b-two', mountName: 'b-two', kind: 'folder' },
    ];
    added.open({ dataSources: [{ id: 'a-one', legacy: true, hostPath: '/srv/made-up/a-one', mountName: 'a-one', kind: 'folder' }] });
    await pending;
    expect(c.editData.map((d: { id: string }) => d.id)).toEqual(['b-one', 'b-two']);
    expect(toasts).toEqual([]);
    expect(c.$('pathNew').value).toBe('/home/made-up/notes'); // B's box is not A's to empty
    await c.removeDataSource('b-one');
    expect(calls.at(-1)).toMatchObject({ url: '/v1/agents/a2', method: 'PATCH', body: { removeSharedPath: '/srv/made-up/b-one' } });
  });

  it('an answer for the agent still shown is drawn, as before', async () => {
    const { c } = page(['addDataSource'], {
      editData: [], renderDataList(data: unknown[]) { c.editData = data ?? []; },
      api: async () => ({ dataSources: [{ id: 'a-one', hostPath: '/srv/made-up/a-one', kind: 'folder' }] }),
    });
    c.$('pathNew').value = '/srv/made-up/a-one';
    await c.addDataSource();
    expect(c.editData.map((d: { id: string }) => d.id)).toEqual(['a-one']);
    expect(c.$('pathNew').value).toBe('');
  });
});

describe('Report a problem: a save or a discard leaves what came after it (HB-0585, HB-0586)', () => {
  const draft = (id: string, title: string, body: string) => ({ id, title, body });
  /** Each PATCH waits for the test, and answers with what the server keeps: "home-server" masked. */
  const saves = () => {
    const sent: Array<{ title: string; body: string }> = [], gates: Array<ReturnType<typeof gate>> = [];
    const api = (_url: string, init: Init) => { sent.push(init.body as { title: string; body: string }); const g = gate(); gates.push(g); return g.p; };
    const answer = async (i: number) => { await until(`save ${i + 1} sent`, () => gates[i]); const b = sent[i]!; gates[i]!.open(draft('r-a', b.title.replaceAll('home-server', '{name}'), b.body.replaceAll('home-server', '{name}'))); };
    return { sent, api, answer };
  };

  it('words typed while it saved are kept, and saved too before it goes on (HB-0585)', async () => {
    const s = saves();
    const { c, $, toasts } = page(['reportSaveEdits'], { reportCur: draft('r-a', 'Backups stopped', 'It stopped.'), api: s.api });
    $('reportRTitle').value = 'Backups stopped'; $('reportBody').value = 'It stopped.\nAt night.';
    const pending = c.reportSaveEdits();
    $('reportBody').value = 'It stopped.\nAt night. And on Sunday.';
    await s.answer(0);
    expect($('reportBody').value).toBe('It stopped.\nAt night. And on Sunday.'); // not put back to what was sent
    await s.answer(1);
    const r = await pending;
    expect(s.sent.map((x) => x.body)).toEqual(['It stopped.\nAt night.', 'It stopped.\nAt night. And on Sunday.']);
    expect(r.body).toBe('It stopped.\nAt night. And on Sunday.'); // what Copy, the file or GitHub goes on with
    expect(toasts).toEqual([]);
  });

  it('masked in either save: the field shows what will be sent, and that is said once', async () => {
    const s = saves();
    const { c, $, toasts } = page(['reportSaveEdits'], { reportCur: draft('r-a', 'Backups stopped', 'It stopped.'), api: s.api });
    $('reportRTitle').value = 'Backups stopped on home-server'; $('reportBody').value = 'It stopped.';
    const pending = c.reportSaveEdits();
    $('reportBody').value = 'It stopped. Typed while it saved.';
    await s.answer(0); await s.answer(1);
    const r = await pending;
    expect([$('reportRTitle').value, $('reportBody').value]).toEqual(['Backups stopped on {name}', 'It stopped. Typed while it saved.']);
    expect([r.title, r.body]).toEqual(['Backups stopped on {name}', 'It stopped. Typed while it saved.']);
    expect(toasts).toEqual(['Some of what you wrote was masked (a private name or key) — the report shows what will be sent.']);
  });

  it('typed through the second save as well: nothing goes out, and it says why', async () => {
    const s = saves();
    const { c, $, toasts } = page(['reportSaveEdits'], { reportCur: draft('r-a', 'Backups stopped', 'It stopped.'), api: s.api });
    $('reportRTitle').value = 'Backups stopped'; $('reportBody').value = 'One.';
    const pending = c.reportSaveEdits();
    $('reportBody').value = 'One. Two.';
    await s.answer(0);
    await until('the second save sent', () => s.sent.length === 2);
    $('reportBody').value = 'One. Two. Three.';
    await s.answer(1);
    expect(await pending).toBe(null);
    expect($('reportBody').value).toBe('One. Two. Three.');
    expect(s.sent).toHaveLength(2);
    expect(toasts.at(-1)).toMatch(/newest words are not saved yet/);
  });

  it('discarding A leaves B, opened while A was deleted; with nothing opened since, A closes', async () => {
    const deleted = gate();
    const { c, $ } = page(['reportDiscard'], { reportCur: draft('r-a', 'A', ''), reportLoading: null, api: () => deleted.p, reportLoadDrafts: async () => {} });
    const pending = c.reportDiscard();
    c.reportCur = draft('r-b', 'B', 'B, being typed'); c.latest('report'); $('reportReview').hidden = false;
    deleted.open({}); await pending;
    expect(c.reportCur.id).toBe('r-b');
    expect($('reportReview').hidden).toBe(false);
    // Nothing else: closed.
    c.api = async () => ({});
    await c.reportDiscard();
    expect(c.reportCur).toBe(null);
    expect($('reportReview').hidden).toBe(true);
  });

  it('A opened again while it was deleted closes once the delete succeeds; a load of B begun meanwhile still paints', async () => {
    const deleted = gate();
    const { c, $ } = page(['reportDiscard'], { reportCur: draft('r-a', 'A', ''), reportLoading: null, api: () => deleted.p, reportLoadDrafts: async () => {} });
    const pending = c.reportDiscard();
    c.latest('report'); c.reportCur = draft('r-a', 'A', 'A, read again'); $('reportReview').hidden = false; // reportShow('r-a') answered
    deleted.open({}); await pending;
    expect(c.reportCur).toBe(null);
    expect([$('reportReview').hidden, $('reportForm').hidden]).toEqual([true, false]);
    // A shown, and a load of B under way, as A's delete answers: A closes, and B's load is not stopped.
    const second = gate();
    c.api = () => second.p;
    c.reportCur = draft('r-a', 'A', ''); $('reportReview').hidden = false;
    const p2 = c.reportDiscard();
    const loadingB = c.latest('report'); c.reportLoading = 'r-b'; // reportShow('r-b') began
    second.open({}); await p2;
    expect([c.reportCur, $('reportReview').hidden, loadingB.ok()]).toEqual([null, true, true]); // B's load is still the newest
  });

  it('A clicked again while it was deleted, its load still under way: that load does not paint the deleted draft', async () => {
    const deleted = gate(), loaded = gate();
    const painted: unknown[] = [];
    const { c, $ } = page(['reportDiscard', 'reportShow'], {
      reportCur: draft('r-a', 'A', ''), reportLoading: null, reportLoadDrafts: async () => {}, reportPaint: (r: unknown) => painted.push(r),
      api: (_url: string, init?: Init) => (init?.method === 'DELETE' ? deleted.p : loaded.p),
    });
    $('reportReview').hidden = false;
    const pending = c.reportDiscard();
    const again = c.reportShow('r-a'); // clicked in the list while the delete was under way
    deleted.open({}); await pending;
    loaded.open(draft('r-a', 'A', 'as it was')); await again;
    expect([painted, c.reportCur, $('reportReview').hidden]).toEqual([[], null, true]);
  });
});

describe("an app update's answer for an agent no longer shown (HB-0587)", () => {
  it("A's needs-values answer, late, asks nothing in B's sheet and names A in a toast", async () => {
    const answered = gate(), asked: string[] = [];
    const { c, toasts } = page(['v2AppUpdate'], {
      v2AgentId: 'a1', v2AgentDlg: { open: true }, v2Find: (id: string) => AGENTS.find((a) => a.id === id),
      api: () => answered.p, v2AppAskValues: (id: string) => asked.push(id), v2AppShow: () => asked.push('shown'), v2LoadApp: async () => {},
    });
    const btn = { disabled: false, textContent: '' };
    const pending = c.v2AppUpdate('a1', btn);
    c.openPane('a2'); c.v2AgentId = 'a2';
    answered.fail(Object.assign(new Error('It needs a value.'), { data: { needs: [{ key: 'calendar_name', type: 'string' }] } }));
    await pending;
    expect(asked).toEqual([]);
    expect(toasts).toHaveLength(1); // Only the progress message at the press.
    expect(btn.disabled).toBe(true); // The disposed button is never touched again.
    // Still shown: asked for under its row, as before.
    c.openPane('a1'); c.v2AgentId = 'a1';
    c.api = async () => { throw Object.assign(new Error('It needs a value.'), { data: { needs: [{ key: 'calendar_name', type: 'string' }] } }); };
    await c.v2AppUpdate('a1', btn);
    expect(asked).toEqual(['a1']);
  });
});

it('closing Health cancels its handler and its late answer cannot paint a reopened Health panel', async () => {
  const answer = gate();
  const drawn: unknown[] = [];
  let signal: AbortSignal | undefined;
  const { c } = page(['v2InlineHealth', 'loadHealth'], {
    v2AgentDlg: { open: true },
    api: (_url: string, opts: { signal: AbortSignal }) => { signal = opts.signal; return answer.p; },
    renderHealth: (value: unknown, body: unknown) => drawn.push([value, body]),
  });
  const mount = () => {
    const body = element('healthBody'), pane = c.openPane('a1');
    pane.root.querySelector = (id: string) => id === '#healthBody' ? body : { hidden: false };
    return body;
  };
  const old = mount();
  const reading = c.v2InlineHealth('a1');
  const current = mount();
  expect(signal?.aborted).toBe(true);
  c.api = async () => 'new';
  await c.v2InlineHealth('a1');
  answer.open('old'); await reading;
  expect(drawn).toEqual([['new', current]]);
  expect(old.textContent).toBe('Checking…');
});

/** Mount the actual Schedule session against an isolated set of controls per opening. */
function schedulePage(extra: Record<string, unknown> = {}, functions: string[] = []) {
  const p = page(['prepareCrons', 'addCronJob', 'cronFormOf', 'fillCronForm', 'cancelCronEdit', 'cronModeChanged',
    'cronNoteFormState', 'showCronEdit', 'runCron', 'deleteCron', ...functions], { AbortController, loadCrons: async () => {}, ...extra });
  vm.runInContext(js.match(/^class ScheduleSheetSession extends AgentSheetSession \{[\s\S]*?^\}/m)![0], p.c);
  const mount = (id: string, kept?: unknown) => {
    const fields = new Map<string, El>();
    let connected = true;
    const field = (id: string) => {
      if (!fields.has(id)) fields.set(id, element(id));
      return fields.get(id)!;
    };
    field('cronMode').value = 'cron';
    const root = { querySelector: (id: string) => field(id.slice(1)), closest: () => connected, remove: () => { connected = false; } };
    const template = { content: { firstElementChild: { cloneNode: () => root } } };
    p.c.$ = (id: string) => id === 'scheduleForm' ? template : field(id);
    p.c.scheduleSession?.dispose();
    p.c.scheduleSession = p.c.prepareCrons({ id }, { append() {} }, kept);
    return p.c.scheduleSession;
  };
  p.c.api = async (url: string, opts: Init) => { p.calls.push({ url, method: opts.method, body: opts.body }); return {}; };
  mount('a1');
  return { ...p, mount, $: (id: string): El => p.c.scheduleSession.field(id) };
}

describe('a task made elsewhere that runs more often than every 15 seconds (HB-0588)', () => {
  const job = { id: 'job1', name: 'Reminder', message: 'Water the beds', everyMs: 1500 };
  // Edit filled the box with the task's interval in minutes, to two places: 0.03 (cronFormOf).
  const cron = (extra: { tasks?: typeof job[], editingId?: string | null, baseline?: Record<string, unknown> } = {}) => {
    const p = schedulePage(), session = p.c.scheduleSession;
    session.tasks = extra.tasks ?? [job];
    session.editingId = extra.editingId === undefined ? job.id : extra.editingId;
    session.baseline = extra.baseline ?? p.c.cronFormOf(session, session.tasks[0]);
    return p;
  };
  it('its name and message can be changed; its cadence is not sent', async () => {
    const { c, $, calls } = cron();
    $('cronName').value = 'Water reminder'; $('cronMsg').value = 'Water the beds'; $('cronMode').value = 'every';
    $('cronEvery').value = String(Math.round(job.everyMs / 600) / 100); // as Edit shows it: 0.03
    await c.addCronJob();
    expect(calls).toEqual([{ url: '/v1/agents/a1/crons/job1', method: 'PATCH', body: { name: 'Water reminder' } }]);
  });
  it('a new or changed interval under 0.25 minutes is still refused', async () => {
    const changed = cron();
    changed.$('cronName').value = 'Reminder'; changed.$('cronMsg').value = 'Water the beds'; changed.$('cronMode').value = 'every'; changed.$('cronEvery').value = '0.1';
    await changed.c.addCronJob();
    expect(changed.calls).toEqual([]);
    expect(changed.$('cronErr').textContent).toMatch(/0\.25/);
    const fresh = cron({ editingId: null });
    fresh.$('cronName').value = 'Reminder'; fresh.$('cronMsg').value = 'Water the beds'; fresh.$('cronMode').value = 'every'; fresh.$('cronEvery').value = '0.03';
    await fresh.c.addCronJob();
    expect(fresh.calls).toEqual([]);
  });
  it('a change near the old interval is a change: refused under 0.25 minutes, not dropped unsaid', async () => {
    // 0.02 minutes is 1.2 seconds, within a second of the task's 1.5: it used to count as unchanged.
    const near = cron();
    near.$('cronName').value = 'Water reminder'; near.$('cronMsg').value = 'Water the beds'; near.$('cronMode').value = 'every'; near.$('cronEvery').value = '0.02';
    await near.c.addCronJob();
    expect(near.calls).toEqual([]);
    expect(near.$('cronErr').textContent).toMatch(/0\.25/);
  });
  it('an emptied box is an error, even for a task under a second', async () => {
    const quick = { ...job, everyMs: 600 }; // Edit shows 0.01
    const emptied = cron({ tasks: [quick] });
    emptied.$('cronName').value = 'Water reminder'; emptied.$('cronMsg').value = 'Water the beds'; emptied.$('cronMode').value = 'every'; emptied.$('cronEvery').value = '';
    await emptied.c.addCronJob();
    expect(emptied.calls).toEqual([]);
    expect(emptied.$('cronErr').textContent).toMatch(/interval/);
  });
  it('the number Edit put there, written another way (1.670 for 1.67), is the same interval: not sent', async () => {
    const odd = { ...job, everyMs: 100000 }; // Edit shows 1.67
    const same = cron({ tasks: [odd] });
    same.$('cronName').value = 'Water reminder'; same.$('cronMsg').value = 'Water the beds'; same.$('cronMode').value = 'every'; same.$('cronEvery').value = '1.670';
    await same.c.addCronJob();
    expect(same.calls).toEqual([{ url: '/v1/agents/a1/crons/job1', method: 'PATCH', body: { name: 'Water reminder' } }]);
  });
  it('a longer interval typed again as it was (30.0 for 30) is not sent', async () => {
    const half = { ...job, everyMs: 30 * 60000 };
    const same = cron({ tasks: [half] });
    same.$('cronName').value = 'Reminder'; same.$('cronMsg').value = 'Water the beds'; same.$('cronMode').value = 'every'; same.$('cronEvery').value = '30.0';
    await same.c.addCronJob();
    expect(same.calls).toEqual([]);
    expect(same.$('cronErr').textContent).toBe('');
  });
  it('Save sends only what was changed from what Edit put in the form: a change made elsewhere since is not undone', async () => {
    // Edit filled the form; then the agent changed the task's message and interval, and the list was read again.
    const changedElsewhere = { ...job, message: 'Water the beds and the pots', everyMs: 30 * 60000, scheduleTz: '' };
    const { c, $, calls } = cron({ tasks: [changedElsewhere], baseline: { name: 'Reminder', message: 'Water the beds', mode: 'every', every: '0.03', cron: '', tz: '', notify: false } });
    $('cronName').value = 'Water reminder'; $('cronMsg').value = 'Water the beds'; $('cronMode').value = 'every'; $('cronEvery').value = '0.03';
    await c.addCronJob();
    expect(calls).toEqual([{ url: '/v1/agents/a1/crons/job1', method: 'PATCH', body: { name: 'Water reminder' } }]);
  });
});

describe('Files: a picture, a player or a reader at the public address gets the second factor when it fails (HB-0589)', () => {
  /** The preview's element: its listeners, and the src it is given. */
  const shownEl = () => {
    const on: Array<{ fn: () => unknown; once: boolean }> = [];
    return {
      src: '', isConnected: true, on,
      addEventListener: (_ev: string, fn: () => unknown, o?: { once?: boolean }) => { on.push({ fn, once: !!o?.once }); },
      async fail() { const now = on.splice(0); for (const l of now) { if (!l.once) on.push(l); await l.fn(); } },
    };
  };
  const files = (appConfig: Record<string, unknown>, api: (url: string) => Promise<unknown>) => {
    const shown = shownEl();
    const p = page(['v2OpenFile'], {
      appConfig, api, v2FilesGen: new Map(),
      V2_TEXT_FILE: /\.(txt|md)$/i, V2_IMAGE_FILE: /\.png$/i, V2_AUDIO_FILE: /\.mp3$/i, V2_VIDEO_FILE: /\.mp4$/i, V2_PDF_FILE: /\.pdf$/i, V2_VIEW_MAX: 2 * 1024 * 1024,
    });
    p.$('v2Files').dataset.agent = 'a1';
    Object.assign(p.$('v2Files'), { querySelector: () => shown });
    return { ...p, shown };
  };
  /** What /v1/config says when this page came in through the public listener (isPublic). */
  const PUBLIC = { publicAddress: true };
  it('the picture, player or reader is drawn at once: no read of its folder first', async () => {
    const read: string[] = [];
    for (const name of ['plan.png', 'note.mp3', 'walk.mp4']) {
      const { c, $ } = files(PUBLIC, async (url) => { read.push(url); return { entries: [] }; });
      await c.v2OpenFile('a1', 'garden', name, 10);
      expect($('v2Files').innerHTML).toContain(`/v1/agents/a1/fs/file?path=${encodeURIComponent('garden/' + name)}&inline=1`);
    }
    expect(read).toEqual([]);
  });
  it("its load failing: the file's check through api() (which asks; it reads no file and no folder), then the file once more; failing again, said", async () => {
    const read: string[] = [];
    const { c, $, shown } = files(PUBLIC, async (url) => { read.push(url); return {}; });
    await c.v2OpenFile('a1', 'garden', 'plan.png', 10);
    await shown.fail();
    expect(read).toEqual([`/v1/agents/a1/fs/file?path=${encodeURIComponent('garden/plan.png')}&check=1`]);
    expect(shown.src).toBe(`/v1/agents/a1/fs/file?path=${encodeURIComponent('garden/plan.png')}&inline=1&again=1`);
    await shown.fail();
    expect(read).toHaveLength(1); // once
    expect($('v2Files').innerHTML).toContain('It could not be shown here.');
  });
  it('the factor not given: said, and no broken picture; at home, a failure reads nothing', async () => {
    const refused = files(PUBLIC, async () => { throw new Error('The second factor was not given.'); });
    await refused.c.v2OpenFile('a1', '', 'plan.png', 10);
    await refused.shown.fail();
    expect(refused.$('v2Files').innerHTML).toContain('The second factor was not given.');
    expect(refused.$('v2Files').innerHTML).not.toContain('<img');
    const read: string[] = [];
    const home = files({}, async (url) => { read.push(url); return {}; });
    await home.c.v2OpenFile('a1', '', 'plan.png', 10);
    expect(home.shown.on).toEqual([]);
    expect(read).toEqual([]);
  });
  it("a reader in a frame, which cannot say it failed: the file's check first through api() (which asks; it reads nothing), then the sandboxed URL in the frame; no folder, no second download", async () => {
    const read: string[] = [];
    const { c, $ } = files(PUBLIC, async (url) => { read.push(url); return {}; });
    await c.v2OpenFile('a1', 'garden', 'map.pdf', 10);
    const url = `/v1/agents/a1/fs/file?path=${encodeURIComponent('garden/map.pdf')}`;
    expect(read).toEqual([`${url}&check=1`]);
    expect($('v2Files').innerHTML).toContain(`<iframe src="${url}&inline=1"`);
    // Open in a tab asks the same check first, not the folder.
    expect($('v2Files').innerHTML).toContain(`data-on-click="sfOpen" data-on-click-args="[{"$":"event"},{"$":"el"},"${url}&check=1"]" data-on-click-mods="return"`);
    // The factor not given, or the file refused: said, and no frame.
    const refused = files(PUBLIC, async () => { throw new Error('The second factor was not given.'); });
    await refused.c.v2OpenFile('a1', 'garden', 'map.pdf', 10);
    expect(refused.$('v2Files').innerHTML).toContain('The second factor was not given.');
    expect(refused.$('v2Files').innerHTML).not.toContain('<iframe');
    const gone = files(PUBLIC, async () => { throw new Error('No such file or folder.'); });
    await gone.c.v2OpenFile('a1', 'garden', 'map.pdf', 10);
    expect([gone.$('v2Files').innerHTML.includes('No such file or folder.'), gone.$('v2Files').innerHTML.includes('<iframe')]).toEqual([true, false]);
    // Over the size limit: the check says so (the download's own refusal), and that is shown, not a frame.
    const big = files(PUBLIC, async () => { throw new Error('Too big to download here (600 MB; the limit is 512 MB — HATCHABOT_FILE_MAX_MB).'); });
    await big.c.v2OpenFile('a1', 'garden', 'map.pdf', 10);
    expect([big.$('v2Files').innerHTML.includes('Too big to download here'), big.$('v2Files').innerHTML.includes('<iframe')]).toEqual([true, false]);
  });
  it('reached at the private address (publicAddress false, a public address set up or not): a reader reads nothing first', async () => {
    const read: string[] = [];
    const { c, $ } = files({ publicAddress: false }, async (url) => { read.push(url); return {}; });
    await c.v2OpenFile('a1', 'garden', 'map.pdf', 10);
    expect(read).toEqual([]);
    expect($('v2Files').innerHTML).toContain('<iframe');
  });
});

describe('leaving Schedule while a task confirmation is open', () => {
  it.each(['deleteCron', 'runCron'])('%s sends nothing after leaving its form', async (name) => {
    const question = gate<boolean>();
    const { c, calls, mount } = schedulePage();
    c.scheduleSession.askTask = () => question.p;
    const pending = c[name]('job1', name === 'runCron' ? true : 'Morning brief');
    mount('a2');
    question.open(true);
    await pending;
    expect(calls).toEqual([]);
  });
  it('a disposed read cannot paint again, even when the same agent is reopened', async () => {
    const read = gate(), draws: unknown[] = [];
    const p = schedulePage({ renderCrons: (...args: unknown[]) => draws.push(args) }, ['loadCrons']);
    let signal: AbortSignal | undefined;
    p.c.api = (_url: string, opts: RequestInit) => { signal = opts.signal!; return read.p; };
    const old = p.c.scheduleSession, pending = p.c.loadCrons();
    p.mount('a1');
    expect(signal?.aborted).toBe(true);
    read.open({ crons: [{ name: 'Late task' }] });
    await pending;
    expect([draws, old.tasks, p.c.scheduleSession.tasks]).toEqual([[], [], []]);
  });
  it('a late save leaves the next save pending and only the current save reloads', async () => {
    const reads: string[] = [], writes: string[] = [], signals: AbortSignal[] = [];
    const p = schedulePage({ loadCrons: (s: { id: string }) => reads.push(s.id) });
    const first = gate(), next = gate();
    p.c.api = (url: string, init: RequestInit) => {
      writes.push(url); signals.push(init.signal!);
      return writes.length === 1 ? first.p : next.p;
    };
    const press = (name: string) => {
      p.$('cronName').value = name; p.$('cronMsg').value = 'Water the beds'; p.$('cronExpr').value = '0 8 * * *';
      return p.c.addCronJob();
    };
    const saving = press('Morning');
    p.mount('a2');
    const second = press('Evening');
    expect(signals.map(signal => signal?.aborted)).toEqual([true, false]);
    first.open({}); await saving;
    expect([p.$('cronAddBtn').disabled, p.$('cronName').value, reads, p.toasts]).toEqual([true, 'Evening', [], []]);
    next.open({}); await second;
    expect([p.$('cronAddBtn').disabled, p.$('cronName').value, reads, writes]).toEqual([
      false, '', ['a2'], ['/v1/agents/a1/crons', '/v1/agents/a2/crons'],
    ]);
  });
});

describe('the Schedule form: a task typed for A is not carried to B (HB-0591)', () => {
  it('Cancel after Edit restores a clean new-task form', () => {
    const p = schedulePage({}, ['editCronJob']);
    const s = p.c.scheduleSession;
    s.tasks = [{ id: 'c1', name: 'Reminder', message: 'Pack the bag', everyMs: 90000 }];
    s.field('cronEditNote').scrollIntoView = () => {};
    p.c.editCronJob('c1');
    expect(s.dirty).toBe(true);
    p.c.cancelCronEdit();
    expect(s.draft).toEqual(s.emptyDraft);
    expect(s.dirty).toBe(false);
  });
  it("B's form starts empty, and Add there creates nothing; A again keeps what was typed", async () => {
    const { c, $, calls, mount } = schedulePage();
    const boxes = () => ['cronName', 'cronMsg', 'cronExpr', 'cronEvery', 'cronTz', 'cronMode'].map((id) => $(id).value);
    $('cronName').value = 'Water reminder'; $('cronMsg').value = 'Water the beds'; $('cronMode').value = 'every'; $('cronEvery').value = '30';
    mount('a1', c.scheduleSession.snapshot());
    expect(boxes()).toEqual(['Water reminder', 'Water the beds', '', '30', '', 'every']);
    mount('a2', c.scheduleSession.snapshot());
    expect(boxes()).toEqual(['', '', '', '', '', 'cron']);
    await c.addCronJob();
    expect(calls).toEqual([]);
    expect($('cronErr').textContent).toMatch(/are all needed/);
  });
  it('a task added: the form is empty after, its interval and time zone too, and the kind back to a schedule', async () => {
    const boxes = (p: ReturnType<typeof schedulePage>) => ['cronName', 'cronMsg', 'cronExpr', 'cronEvery', 'cronTz', 'cronMode'].map((id) => p.$(id).value);
    const every = schedulePage();
    every.$('cronName').value = 'Water reminder'; every.$('cronMsg').value = 'Water the beds'; every.$('cronMode').value = 'every'; every.$('cronEvery').value = '30';
    await every.c.addCronJob();
    expect(every.calls.map((x) => x.url)).toEqual(['/v1/agents/a1/crons']);
    expect(boxes(every)).toEqual(['', '', '', '', '', 'cron']);
    const zoned = schedulePage();
    zoned.$('cronName').value = 'Morning brief'; zoned.$('cronMsg').value = 'Good morning'; zoned.$('cronMode').value = 'cron'; zoned.$('cronExpr').value = '0 8 * * *'; zoned.$('cronTz').value = 'Pacific/Chatham';
    await zoned.c.addCronJob();
    expect(zoned.calls.map((x) => (x.body as { tz?: string }).tz)).toEqual(['Pacific/Chatham']);
    expect(boxes(zoned)).toEqual(['', '', '', '', '', 'cron']);
  });
  it('an Edit under way stays one when the same agent\'s Schedule tab is drawn again; another agent ends it', () => {
    const { c, mount } = schedulePage();
    c.scheduleSession.editingId = 'job1';
    mount('a1', c.scheduleSession.snapshot());
    expect(c.scheduleSession.editingId).toBe('job1');
    mount('a2', c.scheduleSession.snapshot());
    expect(c.scheduleSession.editingId).toBeNull();
  });
});

describe("a folder's Test, answered after B's forms opened, is said for A (checkDataSource)", () => {
  const rowed = () => {
    const out = element('ds-check');
    const p = page(['checkDataSource'], { CSS: { escape: (s: string) => s }, showDeployKey() {} });
    Object.assign(p.$('dataList'), { querySelector: () => ({ querySelector: () => out }) });
    return { ...p, out };
  };
  it("not under B's rows: a toast with A's name", async () => {
    const checked = gate();
    const { c, out, toasts, calls } = rowed();
    c.api = (url: string, init: Init) => { calls.push({ url, ...init }); return checked.p; };
    const pending = c.checkDataSource('ds-a');
    c.openPane('a2'); out.isConnected = false; // B's list drawn over A's rows
    checked.open({ ok: true, message: 'The folder is there and readable.' }); await pending;
    expect(calls.map((x) => x.url)).toEqual(['/v1/agents/a1/data-sources/ds-a/check']);
    expect(toasts).toEqual([]);
  });
  it('its own row in sight: under it, and no toast', async () => {
    const { c, $, out, toasts } = rowed();
    c.v2AgentDlg.open = true; c.openPane('a1'); c.v2AgentId = 'a1'; $('v2Pane').contains = () => true;
    c.api = async () => ({ ok: false, message: 'Not readable by the service.' });
    await c.checkDataSource('ds-a');
    expect([out.textContent, out.style.color, toasts]).toEqual(['⚠️ Not readable by the service.', 'var(--warn)', []]);
  });
});

describe("an app update needing a value, answered with A's sheet on another tab (v2AppUpdate)", () => {
  it('the App row not on screen: said with its name and where to give it, no form drawn', async () => {
    const asked: unknown[] = [];
    const { c, toasts } = page(['v2AppUpdate'], { v2AgentDlg: { open: true }, v2AgentId: 'a1', v2AppAskValues: (...a: unknown[]) => asked.push(a), v2AppShow() {}, v2LoadApp() {} });
    const plain = c.$;
    c.$ = (id: string) => id === 'v2AppOut' ? null : plain(id); // its Advanced tab: no App row
    c.api = async () => { throw Object.assign(new Error('Needs a value for: mailbox.'), { data: { needs: [{ key: 'mailbox', label: 'its address' }], unchanged: true } }); };
    await c.v2AppUpdate('a1', element('btn'));
    expect(asked).toEqual([]);
    expect(toasts.at(-1)).toContain("Homework Helper's app was not updated");
  });
});

describe("a class set for A, answered after B's sheet opened (HB-0590)", () => {
  it("leaves the submitting control and toast alone once the sheet opening changes", async () => {
    const set = gate();
    const { c, $, toasts } = page(['assignClass'], { v2AgentId: 'a1', v2AgentDlg: { open: true }, api: () => set.p });
    const submitting = $('editClass');
    const pending = c.assignClass();
    expect(submitting.disabled).toBe(true);
    c.latest('agentSheet');
    c.v2AgentId = 'a2';
    set.open({ classId: null });
    await pending;
    expect(submitting.disabled).toBe(true);
    expect(toasts).toEqual([]);
  });

  it("leaves B's model menu and refreshes the household after the class is saved", async () => {
    const set = gate(), painted: string[] = [];
    const { c, $, toasts } = page(['assignClass'], { v2AgentId: 'a1', v2AgentDlg: { open: true }, api: () => set.p, renderModelPickerForAgent: (a: { id: string }) => painted.push(a.id) });
    $('editClass').value = 'class-school';
    let refreshes = 0;
    c.refresh = async () => { refreshes++; };
    const pending = c.assignClass();
    c.openPane('a2'); c.v2AgentId = 'a2';
    set.open({ classId: 'class-school', rebuild: false }); await pending;
    expect(painted).toEqual([]);
    expect(toasts).toEqual([]);
    expect(refreshes).toBe(1);
    c.openPane('a1'); c.v2AgentId = 'a1'; c.api = async () => ({ classId: 'class-school', rebuild: false });
    await c.assignClass();
    expect(refreshes).toBe(2);
    c.api = async () => ({ rebuild: true, rebuildReason: 'Its current container cannot apply this model.' });
    await c.assignClass();
    expect(toasts.at(-1)).toContain('Class set. Its current container cannot apply this model.');
  });
});

describe('the AI tab: a model or source answered after another agent opened is said for its own agent', () => {
  it("A's model switch, late: named in a toast; its failure too, and B's form shows no error of A's", async () => {
    const answered = gate();
    const { c, $, toasts } = page(['switchModel'], { v2AgentId: 'a1', v2AgentDlg: { open: true }, api: () => answered.p });
    $('editModel').value = 'claude-sonnet-5';
    const pending = c.switchModel();
    c.openPane('a2'); c.v2AgentId = 'a2';
    answered.open({ model: 'claude-sonnet-5', live: true }); await pending;
    expect(toasts).toEqual([]);
    const refused = gate();
    c.api = () => refused.p; c.openPane('a1'); c.v2AgentId = 'a1';
    const failing = c.switchModel();
    c.openPane('a2'); c.v2AgentId = 'a2';
    refused.p.catch(() => {});
    refused.fail(new Error('That model is not on its source.')); await failing;
    expect(toasts).toEqual([]);
    expect($('editErr').textContent).toBe('');
  });
  it("A's source switch failing after B opened: named in a toast, not in B's form", async () => {
    const refused = gate();
    const { c, $, toasts } = page(['switchProfile'], {
      v2AgentId: 'a1', v2AgentDlg: { open: true }, api: () => refused.p, localClashWarning: () => '',
      profiles: [{ id: 'p2', name: 'Spare key', model: 'claude-sonnet-5' }],
    });
    $('editProfile').value = 'p2';
    const pending = c.switchProfile();
    c.openPane('a2'); c.v2AgentId = 'a2';
    refused.p.catch(() => {});
    refused.fail(new Error('That source is not shared with you.')); await pending;
    expect(toasts).toEqual([]);
    expect($('editErr').textContent).toBe('');
  });
});

describe("an edit form's answer goes by what is on screen (forAgent)", () => {
  it("A's variable removed, answered after B's forms opened: B's list stays B's, and A is named", async () => {
    const removed = gate();
    const drawn: unknown[] = [];
    const { c, calls, toasts } = page(['removeEnvVar'], { renderEnvList: (v: unknown) => drawn.push(v) });
    c.api = (url: string, init: Init) => { calls.push({ url, ...init }); return removed.p; };
    const pending = c.removeEnvVar('env-a', 'MADE_UP_A');
    while (!calls.length) await Promise.resolve();
    c.openPane('a2'); c.v2AgentId = 'a2'; c.v2AgentDlg.open = true;
    removed.open({ envVars: [] }); await pending;
    expect(calls.map((x) => [x.method, x.url])).toEqual([['DELETE', '/v1/agents/a1/env/env-a']]);
    expect(drawn).toEqual([]);
    expect(toasts).toEqual([]);
  });
  it("A's failure with B's Overview shown (the forms still A's, out of sight): a toast with A's name", async () => {
    const refused = gate();
    const { c, $, toasts } = page(['saveImagePin'], { v2AgentId: 'a1', v2AgentDlg: { open: true }, api: () => refused.p, confirmRebuild: () => true });
    $('editImage').value = 'hatchabot/runtime:trial';
    const pending = c.saveImagePin();
    c.openPane('a2'); c.v2AgentId = 'a2'; // B's Overview: no prepareEdit, so editAgentId stays a1
    refused.fail(new Error('No such image here.')); await pending;
    expect(toasts).toEqual([]);
    expect($('editErr').textContent).toBe('');
  });
  it("A's own forms in sight: under them, as before; A's Overview: a toast without a name", async () => {
    const { c, $, toasts } = page(['resetSetupValues'], { v2AgentId: 'a1', v2AgentDlg: { open: true }, renderSetupValues() {} });
    c.api = async () => { throw new Error('No setup fields to reset.'); };
    $('v2Pane').contains = () => true;
    await c.resetSetupValues();
    expect($('editErr').textContent).toBe('No setup fields to reset.');
    $('editErr').textContent = ''; c.sheetSession.root.querySelector = () => null;
    await c.resetSetupValues();
    expect([$('editErr').textContent, toasts]).toEqual(['', ['No setup fields to reset.']]);
  });
  it("A's setup fields saved after B's forms opened: B's list is not marked saved", async () => {
    const saved = gate();
    const { c } = page(['saveSetupFields'], { editParams: [{ key: 'mailbox' }], editParamsSaved: '[]', api: () => saved.p });
    const pending = c.saveSetupFields();
    c.openPane('a2'); c.editParams = [{ key: 'team' }]; c.editParamsSaved = '[]';
    saved.open({}); await pending;
    expect(c.editParamsSaved).toBe('[]');
  });
  it("setup fields saved while the same agent's forms were filled again: the fill's list is the baseline", async () => {
    // Pressed with one field added; the sheet closed and opened again before the answer (prepareEdit counts a fill).
    const saved = gate();
    const { c } = page(['saveSetupFields'], { editParams: [{ key: 'mailbox' }], editParamsSaved: '[]', api: () => saved.p });
    const pending = c.saveSetupFields();
    c.editParams = []; c.editParamsSaved = '[]'; c.editParamsFills++;
    saved.open({}); await pending;
    expect(c.editParamsSaved).toBe('[]'); // not the list sent, which the forms no longer show: nothing held unsaved
    // Not filled again: the list sent is the saved one.
    const again = page(['saveSetupFields'], { editParams: [{ key: 'mailbox' }], editParamsSaved: '[]' });
    await again.c.saveSetupFields();
    expect(again.c.editParamsSaved).toBe(JSON.stringify([{ key: 'mailbox' }]));
  });
  it('a repo added: the same words, with when it is cloned, on screen or not (addGitSource)', async () => {
    const stopped = { dataSources: [{ id: 'g1', kind: 'git', repoUrl: 'https://example.com/made-up/notes.git' }], state: 'STOPPED' };
    const add = (shown: boolean) => {
      const p = page(['addGitSource'], { api: async () => stopped, renderDataList() {}, showDeployKeyForSource() {}, v2SheetSaving: () => () => {} });
      p.$('repoUrl').value = 'https://example.com/made-up/notes.git'; p.$('repoPublic').checked = true;
      if (!shown) Object.assign(p.c, { v2AgentDlg: { open: true }, v2AgentId: 'a2' });
      return p;
    };
    const away = add(false);
    const sent = away.c.addGitSource(); away.c.openPane('a2'); await sent;
    expect(away.toasts).toEqual([]);
    expect(away.$('repoUrl').value).toBe('https://example.com/made-up/notes.git'); // B's forms are not touched
    const here = add(true);
    here.c.v2AgentDlg.open = true; here.c.v2AgentId = 'a1';
    await here.c.addGitSource();
    expect(here.toasts).toEqual(['Public repo added — it is cloned on the next Rebuild.']);
    expect([here.$('repoUrl').value, here.$('repoPublic').checked]).toEqual(['', false]);
  });
});

describe('"Its name: " is decided once, from the agent shown (agentPrefix)', () => {
  it("the sheet closed while a class saved: named, though the edit forms are still that agent's", async () => {
    const set = gate();
    const { c, $, toasts } = page(['assignClass'], { v2AgentId: 'a1', v2AgentDlg: { open: true }, api: () => set.p, renderModelPickerForAgent() {} });
    $('editClass').value = 'class-school';
    const classed = c.assignClass();
    c.sheetSession.dispose(); c.v2AgentDlg.open = false; c.v2AgentId = null; // closed: editAgentId stays a1, but nothing shows it
    set.open({ classId: 'class-school' }); await classed;
    expect(toasts).toEqual([]);
  });
  it('the sheet decides, then the classic edit dialog; nothing open names every agent', () => {
    const { c } = page([], { v2AgentId: 'a1', editAgentId: 'a2' });
    expect([c.agentPrefix('a1'), c.agentPrefix('a2')]).toEqual(['Homework Helper: ', 'Soccer Schedule: ']);
    c.v2AgentDlg.open = true;
    expect([c.agentPrefix('a1'), c.agentPrefix('a2')]).toEqual(['', 'Soccer Schedule: ']);
    c.v2AgentDlg.open = false;
    expect([c.agentPrefix('a1'), c.agentPrefix('a2'), c.agentPrefix('gone')]).toEqual(['Homework Helper: ', 'Soccer Schedule: ', 'The agent: ']);
  });
});

describe("Bulk actions' result line, part by part (faResultLine)", () => {
  const none = { ok: 0, memoryLater: 0, skipped: 0, atRebuild: 0, notApplied: [], nothingNew: 0, nextStart: 0, marked: 0, notRebuilt: 0, notSaved: 0, failed: 0 };
  // Its markup as text: the line is html`…`, a String object (web/app/core.js).
  const line = (n: Record<string, unknown>) => String(page(['faResultLine', 'reasonFor']).c.faResultLine({ ...none, ...n }));
  it('each count in its words, one and many, in order, and the noughts left out', () => {
    expect(line({ ok: 2 })).toBe('✓ 2 done.');
    expect(line({ ok: 1, memoryLater: 1 })).toBe('✓ 1 done (its memory limits at its next rebuild).');
    expect(line({ ok: 3, memoryLater: 3 })).toBe('✓ 3 done (their memory limits at each one’s next rebuild).');
    expect(line({ ok: 3, memoryLater: 2 })).toBe('✓ 3 done (2 of them: memory limits at each one’s next rebuild).');
    expect(line({ ok: 0, skipped: 2, atRebuild: 1, nothingNew: 1, nextStart: 2, marked: 1 }))
      .toBe('✓ 0 done · 2 skipped (not applicable) · 1 saved, applied at its next rebuild · 1 found nothing new to save · 2 not running, so they move when each next starts · 1 not running: rebuilt when it next starts.');
    expect(line({ ok: 1, notRebuilt: 1, notSaved: 2, failed: 1 }))
      .toBe('✓ 1 done · <span style="color:var(--warn)">1 pinned, but not rebuilt yet</span> · <span style="color:var(--warn)">2 not saved (AI source didn\'t respond)</span> · <span style="color:var(--bad)">1 failed</span>.');
  });
  it('every agent saved but not applied, with its own reason, its full stop dropped', () => {
    expect(line({ ok: 0, notApplied: [{ name: 'Homework Helper', why: 'Its runtime refused the model.' }, { name: 'Garden Planner', why: 'Its memory limit waits.' }] }))
      .toBe('✓ 0 done · <span style="color:var(--warn)">2 saved, but not applied: Homework Helper: Its runtime refused the model; Garden Planner: Its memory limit waits</span>.');
  });
});

describe('Bulk Detach chat app (HB-1802)', () => {
  const setup = (agents: Record<string, unknown>[] = [AGENTS[0]!]) => {
    const p = page(['faApply', 'faRenderAction', 'faResultLine', 'faDetachApps', 'faDetachNote', 'chatDetachConsequences', 'v2ChannelKinds', 'poll', 'reasonFor', 'reasonsSaid'], {
      agents, faSelected: () => agents.map(a => ({ dataset: { id: a.id } })), renderClassList() {},
      V2_MARK_SVG: { discord: 'mark', slack: 'mark' }, setTimeout: (fn: () => void) => setTimeout(fn, 0), clearTimeout,
    }, ['V2_CHAN_LABEL']);
    p.$('faAction').value = 'detach'; p.$('faChatApp').value = 'all';
    return p;
  };

  it.each(['telegram', 'discord', 'slack', 'all'])('%s has a short picker note and its full consequences before any request', async (kind) => {
    const { c, $, calls } = setup();
    $('faChatApp').value = kind; c.faRenderAction();
    const note = $('faActionNote').textContent;
    expect(note.length).toBeLessThan(250);
    expect(note).toMatch(/running agents stop work and rebuild after each detach/i);
    expect(note).toMatch(/stopped and sleeping agents.*next start/i);
    if (kind === 'telegram' || kind === 'all') expect(note).toMatch(/Telegram.*pool/i);
    if (kind !== 'telegram') expect(note).toMatch(/spare list/i);
    expect(note.toLowerCase()).toContain(kind === 'all' ? 'apps' : kind);
    let question = '';
    c.confirm = (q: string) => { question = q; return false; };
    await c.faApply();
    expect(calls).toEqual([]);
    expect(question).toContain('1 agent?');
    expect(question).toMatch(/goodbye.*best effort/i);
    expect(question).toMatch(/running agents rebuild.*work stops/i);
    expect(question).toMatch(/stopped and sleeping agents.*next start/i);
    if (kind === 'all' || kind === 'telegram') {
      expect(question).toMatch(/own pool.*shared pool/i);
      expect(question).toMatch(/pasted token.*forgotten/i);
      expect(question).toMatch(/every outstanding invite.*web-chat invites/i);
      expect(note).toMatch(/invite/i);
    } else expect(question).not.toMatch(/invite/i);
    if (kind === 'all' || kind === 'discord') expect(question).toMatch(/Discord bot.*spare list.*name and servers/i);
    if (kind === 'all' || kind === 'slack') expect(question).toMatch(/Slack app.*spare list.*workspace and channels/i);
    if (kind !== 'telegram') expect(question).toContain('could not be saved as a spare');
  });

  it('skips a moved-away source and names its destination without touching its bots', async () => {
    const { c, $, calls } = setup([{ ...AGENTS[0], state: 'STOPPED', botUsername: 'HomeworkHelperBot', movedAway: true, migratedTo: 'Kitchen machine' }]);
    await c.faApply();
    expect(calls).toEqual([]);
    expect($('faResults').innerHTML).toBe('✓ 0 done · 1 skipped (not applicable).');
    expect($('faErr').textContent).toContain('Homework Helper: Moved to Kitchen machine');
  });

  it('holds Apply through Stop, selection changes and a second Apply, then uses the current selection', async () => {
    const { c, $, calls } = setup(AGENTS.slice(0, 2));
    const stop = gate(), refreshing = gate();
    let refreshStarted = false;
    c.refresh = () => { if (refreshStarted) return; refreshStarted = true; return refreshing.p; };
    c.faSelected = () => [{ dataset: { id: 'a1' } }];
    c.api = async (url: string, init?: Init) => {
      calls.push({ url, ...init });
      return url.endsWith('/stop') ? stop.p : { channels: [] };
    };
    $('faAction').value = 'stop';
    const stopping = c.faApply();
    $('faAction').value = 'detach';
    c.faSelected = () => [{ dataset: { id: 'a2' } }];
    c.faRenderAction();
    expect($('faApplyBtn').disabled).toBe(true);
    await c.faApply();
    expect(calls.map(r => r.url)).toEqual(['/v1/agents/a1/stop']);
    stop.open({});
    await until('Stop is refreshing the fleet', () => refreshStarted);
    c.faRenderAction();
    await c.faApply();
    expect(calls.map(r => r.url)).toEqual(['/v1/agents/a1/stop']);
    c.faSelected = () => [];
    refreshing.open({}); await stopping;
    expect($('faApplyBtn').disabled).toBe(true);
    c.faSelected = () => [{ dataset: { id: 'a1' } }]; c.faRenderAction();
    expect($('faApplyBtn').disabled).toBe(false);
  });

  it('returns keyboard focus to Apply after cancelling a rebuild', async () => {
    const { c, $, calls } = setup();
    const apply = $('faApplyBtn');
    c.document.activeElement = apply;
    apply.focus = () => { if (!apply.disabled) c.document.activeElement = apply; };
    Object.assign($('fleetActionsDlg'), { open: true });
    c.confirm = () => { c.document.activeElement = null; return false; };
    $('faAction').value = 'rebuild';
    await c.faApply();
    expect(calls).toEqual([]);
    expect(c.document.activeElement).toBe(apply);
  });

  it('keeps All when ticking agents but resets to Telegram after leaving Detach', () => {
    const { c, $ } = setup();
    c.faRenderAction();
    c.faSelected = () => []; c.faRenderAction();
    expect($('faChatApp').value).toBe('all');
    $('faAction').value = 'stop'; c.faRenderAction();
    $('faAction').value = 'detach'; c.faRenderAction();
    expect($('faChatApp').value).toBe('telegram');
  });

  it('reads current attachments after confirmation on each run, using the choice that was confirmed', async () => {
    const { c, $, calls } = setup(); // The last home poll showed no apps.
    const attached = new Set(['slack', 'discord']);
    c.api = async (url: string, init?: Init) => {
      calls.push({ url, ...init });
      if (url === '/v1/agents/a1/channels') return { channels: [...attached].map(kind => ({ kind })) };
      const kind = url.split('/').pop()!;
      attached.delete(kind);
      return { atNextStart: true, parked: true };
    };
    c.confirm = () => { $('faChatApp').value = 'telegram'; return true; };
    // Discord alone leaves Slack for the second run.
    $('faChatApp').value = 'discord'; await c.faApply();
    $('faChatApp').value = 'all'; await c.faApply();
    $('faChatApp').value = 'all'; await c.faApply();
    expect(calls.map(r => [r.method ?? 'GET', r.url])).toEqual([
      ['GET', '/v1/agents/a1/channels'], ['DELETE', '/v1/agents/a1/channels/discord'],
      ['GET', '/v1/agents/a1/channels'], ['DELETE', '/v1/agents/a1/channels/slack'], ['GET', '/v1/agents/a1/channels'],
    ]);
    expect($('faResults').innerHTML).toBe('✓ 0 done · 1 skipped (not applicable).');
  });

  it('finishes the first agent before reading the next and leaves Apply available for another run', async () => {
    const { c, $, calls } = setup(AGENTS.slice(0, 2));
    const held = gate();
    c.api = async (url: string, init?: Init) => {
      calls.push({ url, ...init });
      if (!init) return { channels: [{ kind: 'telegram' }] };
      if (url === '/v1/agents/a1/telegram') return held.p;
      return { parked: true };
    };
    const applying = c.faApply();
    await until('the first Telegram DELETE', () => calls.some(r => r.method === 'DELETE'));
    expect(calls.map(r => r.url)).toEqual(['/v1/agents/a1/channels', '/v1/agents/a1/telegram']);
    held.open({ parked: true }); await applying;
    expect(calls.map(r => r.url)).toEqual(['/v1/agents/a1/channels', '/v1/agents/a1/telegram', '/v1/agents/a2/channels', '/v1/agents/a2/telegram']);
    expect($('faApplyBtn').disabled).toBe(false);
  });

  it.each([
    ['Wait until it is running (it is provisioning).', {}],
    ['The move stopped half-way. Choose what to do.', { operation: { kind: 'move', status: 'held' } }],
  ])('stops All as busy and retains the refusal "%s"', async (reason, data) => {
    const { c, $, calls } = setup();
    c.api = async (url: string, init?: Init) => {
      calls.push({ url, ...init });
      if (!init) return { channels: [{ kind: 'telegram' }, { kind: 'discord' }] };
      throw Object.assign(new Error(reason), { status: 409, data });
    };
    await c.faApply();
    expect(calls.filter(r => r.method).map(r => r.url)).toEqual(['/v1/agents/a1/telegram']);
    expect($('faResults').innerHTML).toBe('✓ 0 done · 1 skipped (busy or already changing).');
    expect($('faErr').textContent).toBe('Homework Helper: Telegram: ' + reason.slice(0, -1));
  });

  it.each([true, false])('names what detached and what remains after a second-app refusal (busy %s)', async busy => {
    const { c, $, calls } = setup([AGENTS[2]!]);
    const why = busy ? 'It is busy with another change.' : 'Its Discord bot changed meanwhile.';
    c.api = async (url: string, init?: Init) => {
      calls.push({ url, ...init });
      if (!init) return { channels: ['telegram', 'discord', 'slack'].map(kind => ({ kind })) };
      if (url.endsWith('/discord')) throw Object.assign(new Error(why), { status: 409 });
      return { atNextStart: true, parked: false };
    };
    await c.faApply();
    expect(calls.filter(r => r.method).map(r => r.url)).toEqual((busy ? ['telegram', 'channels/discord'] : ['telegram', 'channels/discord', 'channels/slack']).map(path => '/v1/agents/a3/' + path));
    expect($('faResults').innerHTML).toBe('✓ 0 done · <span style="color:var(--warn)">1 partially detached</span>.');
    const progress = busy ? 'Telegram detached. Still connected: Discord, Slack.' : 'Telegram, Slack detached. Still connected: Discord.';
    const warnings = 'Telegram token could not be saved in its pool. Discord: ' + why.slice(0, -1);
    expect($('faErr').textContent).toBe('Garden Planner: ' + progress + ' ' + warnings + (busy ? '' : '. Slack could not be saved as a spare'));
  });

  it.each(['gone', 'connected', 'unreadable'])('checks attachments after a lost DELETE reply (%s)', async state => {
    const { c, $ } = setup();
    const attached = new Set(['telegram', 'discord']);
    let reads = 0;
    c.api = async (url: string, init?: Init) => {
      if (url === '/v1/agents/a1/channels' && !init) {
        if (++reads === 2 && state === 'unreadable') throw new Error('Offline');
        return { channels: [...attached].map(kind => ({ kind })) };
      }
      if (url.endsWith('/telegram')) { attached.delete('telegram'); return { parked: true, atNextStart: true }; }
      if (url.endsWith('/discord') && init?.method === 'DELETE') {
        if (state !== 'connected') attached.delete('discord');
        throw new Error('Connection lost');
      }
      throw new Error('Unexpected request ' + url);
    };
    await c.faApply();
    expect(reads).toBe(2);
    const result = $('faResults').innerHTML, detail = $('faErr').textContent;
    if (state === 'connected') {
      expect(result).toContain('1 partially detached');
      expect(detail).toContain('Still connected: Discord');
    } else if (state === 'gone') {
      expect(result).toBe('✓ 1 done.');
      expect(detail).toContain('Telegram, Discord detached');
      expect(detail).toMatch(/Discord.*spare.*unconfirmed/i);
    } else {
      expect(result).toContain('1 unconfirmed');
      expect(detail).toMatch(/Telegram detached.*Discord.*unconfirmed.*Offline/i);
      expect(detail).not.toContain('Still connected');
    }
  });

  it.each(['telegram', 'slack'])('names the failed save after a successful single %s detach', async kind => {
    const { c, $ } = setup();
    $('faChatApp').value = kind;
    c.api = async (_url: string, init?: Init) => init ? { parked: false } : { channels: [{ kind }] };
    await c.faApply();
    expect($('faResults').innerHTML).toBe('✓ 1 done.');
    expect($('faErr').textContent).toBe(kind === 'telegram'
      ? 'Homework Helper: Telegram detached. Telegram token could not be saved in its pool'
      : 'Homework Helper: Slack detached. Slack could not be saved as a spare');
  });

  it('names a bot left to a downloaded copy, which is in no pool afterwards (HB-2200)', async () => {
    const { c, $ } = setup();
    $('faChatApp').value = 'telegram';
    c.api = async (_url: string, init?: Init) => init ? { released: 'HomeworkHelperBot', botLeft: '@HomeworkHelperBot was left to the downloaded copy.' } : { channels: [{ kind: 'telegram' }] };
    await c.faApply();
    expect($('faResults').innerHTML).toBe('✓ 1 done.');
    expect($('faErr').textContent).toBe('Homework Helper: Telegram detached. @HomeworkHelperBot was left to the downloaded copy');
  });

  it.each(['discord', 'slack'])('the individual %s sheet reports failed parking', async kind => {
    const { c, toasts } = page(['chanRemove', 'chatDetachConsequences'], {
      chanApplyNote: () => '', api: async () => ({ parked: false }),
    }, ['V2_CHAN_LABEL']);
    await c.chanRemove('a1', kind);
    expect(toasts[0]).toBe((kind === 'discord' ? 'Discord' : 'Slack') + ' detached. It could not be saved as a spare.');
  });

  it('waits through queued and running rebuilds on this agent before the second DELETE', async () => {
    const { c, $, calls } = setup([AGENTS[1]!]);
    const queued = gate(), running = gate(), complete = gate();
    const answers = [queued, running, complete];
    const detail = '/v1/agents/a2';
    c.api = async (url: string, init?: Init) => {
      calls.push({ url, ...init });
      if (url === detail + '/channels' && !init) return { channels: [{ kind: 'telegram' }, { kind: 'discord' }] };
      if (init?.method === 'DELETE') return { parked: true };
      if (url === detail && answers.length) return answers.shift()!.p;
      throw new Error('Unexpected GET ' + url);
    };
    const applying = c.faApply();
    const deletes = () => calls.filter(call => call.method === 'DELETE').map(call => call.url);
    for (const [i, [g, status]] of ([[queued, 'queued'], [running, 'running'], [complete, 'done']] as const).entries()) {
      await until('the next rebuild check or a premature end', () => calls.filter(r => r.url === detail).length === i + 1 || !$('faAction').disabled);
      expect(deletes()).toEqual([detail + '/telegram']);
      expect(calls.at(-1)?.url).toBe(detail);
      g.open(status === 'done' ? {} : { operation: { kind: 'rebuild', status } });
    }
    await applying;
    expect(deletes()).toEqual([detail + '/telegram', detail + '/channels/discord']);
    expect($('faResults').innerHTML).toBe('✓ 1 done.');
  });

  it('a rebuild timeout counts the changed agent once and names the remaining app', async () => {
    const { c, $, calls } = setup();
    c.poll = () => ({ ended: Promise.resolve(false) });
    c.api = async (url: string, init?: Init) => {
      calls.push({ url, ...init });
      return init ? { parked: true } : { channels: [{ kind: 'telegram' }, { kind: 'slack' }] };
    };
    await c.faApply();
    expect(calls.filter(r => r.method).map(r => r.url)).toEqual(['/v1/agents/a1/telegram']);
    expect($('faResults').innerHTML).toContain('1 partially detached');
    expect($('faErr').textContent).toBe('Homework Helper: Telegram detached. Still connected: Slack. Still rebuilding. Try the remaining apps again once it finishes');
  });

  it.each([true, false, undefined])('the Telegram sheet reports the confirmed recycling outcome (parked %s, HB-1806)', async parked => {
    const { c, toasts } = page(['v2RemoveTelegram', 'chatDetachConsequences', 'telegramLeftNote'], { chanApplyNote: () => '', api: async () => ({ released: parked === undefined ? undefined : 'CurrentBot', parked, atNextStart: true }) });
    await c.v2RemoveTelegram('a1', 'Homework Helper', 'HomeworkHelperBot');
    expect(toasts[0]).toContain(parked === true ? 'back in its pool' : parked === false ? 'token could not be saved in its pool' : '@HomeworkHelperBot detached.');
    expect(toasts[0]).toMatch(parked === undefined ? /^@HomeworkHelperBot / : /^@CurrentBot /);
    expect(toasts[0]).toContain('next starts');
    if (!parked) expect(toasts[0]).not.toMatch(/back in .*pool/);
  });
});

describe('Bulk actions: a model or class saved but refused by the runtime is not "done" (HB-0595)', () => {
  const bulk = (action: string, answers: Record<string, unknown>[]) => {
    const p = page(['faApply', 'faResultLine', 'reasonFor', 'reasonsSaid'], {
      faSelected: () => answers.map((_, i) => ({ dataset: { id: AGENTS[i]!.id } })),
      agentClasses: [{ id: 'class-school', model: 'claude-sonnet-5' }], renderClassList() {},
    });
    let n = 0;
    p.c.api = async () => answers[n++];
    p.$('faAction').value = action; p.$('faModel').value = 'claude-sonnet-5'; p.$('faClass').value = 'class-school';
    return p;
  };
  it('model: refused, applied, waiting for a rebuild — each counted as what it is', async () => {
    const { c, $ } = bulk('model', [{ live: false, failed: true }, { live: true }, { rebuild: true }]);
    await c.faApply();
    expect($('faResults').innerHTML).toMatch(/^✓ 1 done · 1 saved, applied at its next rebuild · <span[^>]*>1 saved, but not applied: Homework Helper: saved, but its runtime refused it: it answers on the old model until you try again or Rebuild<\/span>\.$/);
    expect($('faErr').textContent).toBe(''); // the failures' line: none failed
  });
  it('3 failures, then 2 refused: each refused agent with its own reason, apart from the failures', async () => {
    const five = [...AGENTS, { id: 'a4', name: 'Piano Practice', profileModels: ['claude-sonnet-5'], state: 'RUNNING' }, { id: 'a5', name: 'Meal Planner', profileModels: ['claude-sonnet-5'], state: 'RUNNING' }];
    const p = page(['faApply', 'faResultLine', 'reasonFor', 'reasonsSaid'], { agents: five, faSelected: () => five.map((a) => ({ dataset: { id: a.id } })), renderClassList() {} });
    const down = new Error('The model service did not answer.');
    const answers = [down, down, down, { failed: true }, { failed: true }];
    let n = 0;
    p.c.api = async () => { const a = answers[n++]; if (a instanceof Error) throw a; return a; };
    p.$('faAction').value = 'model'; p.$('faModel').value = 'claude-sonnet-5';
    await p.c.faApply();
    const refusedWhy = 'saved, but its runtime refused it: it answers on the old model until you try again or Rebuild';
    expect(p.$('faResults').innerHTML).toContain(`2 saved, but not applied: Piano Practice: ${refusedWhy}; Meal Planner: ${refusedWhy}</span>`);
    expect(p.$('faResults').innerHTML).toMatch(/<span style="color:var\(--bad\)">3 failed<\/span>\.$/);
    expect(p.$('faErr').textContent).toBe('Homework Helper: The model service did not answer; Soccer Schedule: The model service did not answer; Garden Planner: The model service did not answer'); // reasonsSaid, as Rebuild all names them
  });
  it('class: a model or memory limit the runtime refused, a source to rebuild, and one applied', async () => {
    const { c, $ } = bulk('class', [{ modelPending: 'It joined the class, but its runtime refused the model.' }, { rebuild: true }, { classId: 'class-school' }]);
    await c.faApply();
    expect($('faResults').innerHTML).toContain('1 done');
    expect($('faResults').innerHTML).toContain('1 saved, applied at its next rebuild');
    expect($('faResults').innerHTML).toContain('1 saved, but not applied: Homework Helper: It joined the class, but its runtime refused the model</span>');
    expect($('faErr').textContent).toBe('');
  });
  it('class: memory limits waiting for a rebuild are applied, with a note; a source to rebuild is counted as that', async () => {
    const memory = 'Its container kept its old memory limits (busy); a rebuild applies them.';
    const { c, $ } = bulk('class', [{ memoryPending: memory }, { memoryPending: memory, rebuild: true }, { classId: 'class-school' }]);
    await c.faApply();
    expect($('faResults').innerHTML).toBe('✓ 2 done (1 of them: memory limits at its next rebuild) · 1 saved, applied at its next rebuild.');
    expect($('faErr').textContent).toBe('');
    const one = bulk('class', [{ memoryPending: memory }]);
    await one.c.faApply();
    expect(one.$('faResults').innerHTML).toBe('✓ 1 done (its memory limits at its next rebuild).');
  });
});

describe('Rebuild all and Bulk Rebuild: a stopped agent is marked when a rebuild would change it (HB-0466)', () => {
  // Garden Planner stopped on an older image (the server's own answer: rebuild); Piano Practice stopped, already current.
  const behind = { ...AGENTS[2]!, updateAvailable: true, rebuild: { level: 'recommended', reasons: ['a made-up reason'] } };
  const current = { id: 'a4', name: 'Piano Practice', state: 'STOPPED', runtimeRef: 'docker://w' };
  const fleet = () => [{ ...AGENTS[0]! }, { ...AGENTS[1]! }, { ...behind }, { ...current }];
  const answer = (calls: Call[]) => async (url: string, init: Init) => { calls.push({ url, ...init }); return url.includes('/a3/') ? { rebuilding: false, atNextStart: true } : { rebuilding: true }; };
  it('Rebuild all: the running ones, and the stopped one behind; the current one is left as it is', async () => {
    const { c, calls, toasts } = page(['rebuildAll', 'rebuildPlan', 'rebuildOrMark', 'rebuildChangesIt', 'isRechecking', 'reasonFor', 'reasonsSaid'], { agents: fleet() });
    c.api = answer(calls);
    await c.rebuildAll();
    expect(calls.map((x) => [x.url, x.body])).toEqual([
      ['/v1/agents/a1/rebuild', { stoppedWaits: true }], ['/v1/agents/a2/rebuild', { stoppedWaits: true }], ['/v1/agents/a3/rebuild', { stoppedWaits: true }],
    ]);
    expect(toasts[0]).toBe('Queuing 2 rebuilds… 1 not running: marked for a rebuild when it next starts.');
    expect(toasts.at(-1)).toMatch(/^Rebuilding 2 agents, 6 at a time — about 1 minute\. 1 not running: it is rebuilt when it next starts\. Memory is kept\.$/);
  });
  it('only stopped ones: no "Rebuilding 0"; none behind: nothing to do', async () => {
    const { c, toasts } = page(['rebuildAll', 'rebuildPlan', 'rebuildOrMark', 'rebuildChangesIt', 'isRechecking', 'reasonFor', 'reasonsSaid'], { agents: [{ ...behind }], api: async () => ({ rebuilding: false, atNextStart: true }) });
    await c.rebuildAll();
    expect(toasts).toEqual(['1 not running: marked for a rebuild when it next starts.', '1 not running: it is rebuilt when it next starts. Memory is kept.']);
    const none = page(['rebuildAll', 'rebuildPlan', 'rebuildOrMark', 'rebuildChangesIt', 'isRechecking', 'reasonFor', 'reasonsSaid'], { agents: [{ ...current }] });
    await none.c.rebuildAll();
    expect([none.calls, none.toasts]).toEqual([[], ['Nothing to rebuild right now.']]);
  });
  it("a rebuild would change it by the server's own answer (rebuild), not by updateAvailable alone", async () => {
    const { c, calls, toasts } = page(['rebuildAll', 'rebuildPlan', 'rebuildOrMark', 'rebuildChangesIt', 'isRechecking', 'reasonFor', 'reasonsSaid'], { agents: [{ ...current, updateAvailable: true }] });
    await c.rebuildAll();
    expect([calls, toasts]).toEqual([[], ['Nothing to rebuild right now.']]);
    expect(c.rebuildChangesIt({ ...current, rebuild: { level: 'required', reasons: ['a made-up reason'] } })).toBe(true);
  });
  it('marked by the page\'s own needs-rebuild rule: peers waiting, or a model waiting, as the Needs rebuild chip counts', async () => {
    for (const waiting of [{ peersPending: true }, { pendingModel: 'claude-opus-5', model: 'claude-sonnet-5' }]) {
      const { c, calls } = page(['rebuildAll', 'rebuildPlan', 'rebuildOrMark', 'rebuildChangesIt', 'isRechecking', 'reasonFor', 'reasonsSaid'], { agents: [{ ...current, ...waiting }], api: async (url: string, init: Init) => { calls.push({ url, ...init }); return { rebuilding: false, atNextStart: true }; } });
      await c.rebuildAll();
      expect(calls.map((x) => [x.url, x.body])).toEqual([['/v1/agents/a4/rebuild', { stoppedWaits: true }]]);
    }
    // A model the same as the one it runs, or one being re-checked: none.
    const { c } = page(['rebuildChangesIt', 'isRechecking']);
    expect([c.rebuildChangesIt({ ...current, pendingModel: 'm', model: 'm' }), c.rebuildChangesIt({ ...current, peersPending: true, busy: true })]).toEqual([false, false]);
  });
  it('Rebuild all: busy (409) is skipped; any other failure is counted as failed, named, with its reason', async () => {
    const { c, toasts } = page(['rebuildAll', 'rebuildPlan', 'rebuildOrMark', 'rebuildChangesIt', 'isRechecking', 'reasonFor', 'reasonsSaid'], { agents: fleet() });
    const refused = (status: number, message: string) => Object.assign(new Error(message), { status });
    c.api = async (url: string) => {
      if (url.includes('/a1/')) throw refused(500, 'The machine did not answer.');
      if (url.includes('/a2/')) throw refused(409, 'Another operation is already running on this agent.');
      return { rebuilding: false, atNextStart: true };
    };
    await c.rebuildAll();
    expect(toasts.at(-1)).toBe('1 not running: it is rebuilt when it next starts. 1 skipped (busy or already changing). 1 failed — Homework Helper: The machine did not answer. Memory is kept.');
    // Many failures: the first three by name, and how many more.
    const many = page(['rebuildAll', 'rebuildPlan', 'rebuildOrMark', 'rebuildChangesIt', 'isRechecking', 'reasonFor', 'reasonsSaid'], {
      agents: ['a1', 'a2', 'a5', 'a6'].map((id, i) => ({ id, name: ['Homework Helper', 'Soccer Schedule', 'Meal Planner', 'Book Club'][i], state: 'RUNNING', runtimeRef: 'docker://' + id })),
      api: async () => { throw new Error('Failed to fetch'); },
    });
    await many.c.rebuildAll();
    expect(many.toasts.at(-1)).toBe('4 failed — Homework Helper: Failed to fetch; Soccer Schedule: Failed to fetch; Meal Planner: Failed to fetch; and 1 more. Memory is kept.');
  });
  it('Bulk Rebuild goes the same way: the stopped one behind is marked, not skipped; the current one is skipped', async () => {
    const agents = fleet();
    const { c, calls, $ } = page(['faApply', 'faResultLine', 'rebuildPlan', 'rebuildOrMark', 'rebuildChangesIt', 'isRechecking', 'reasonFor', 'reasonsSaid'], { agents, faSelected: () => [agents[0], agents[2], agents[3]].map((a) => ({ dataset: { id: a!.id } })), renderClassList() {} });
    c.api = answer(calls);
    $('faAction').value = 'rebuild';
    await c.faApply();
    expect(calls.map((x) => x.url)).toEqual(['/v1/agents/a1/rebuild', '/v1/agents/a3/rebuild']);
    expect($('faResults').innerHTML).toBe('✓ 1 done · 1 skipped (not applicable) · 1 not running: rebuilt when it next starts.');
  });
  it('Bulk Rebuild counts a 409 (busy, or already changing) as skipped, as Rebuild all does (rebuildOrMark says busy); any other error failed, named the same way', async () => {
    const agents = [{ ...AGENTS[0]! }, { ...AGENTS[1]! }, { ...AGENTS[0]!, id: 'a5', name: 'Reading Log' }];
    const { c, $ } = page(['faApply', 'faResultLine', 'rebuildPlan', 'rebuildOrMark', 'rebuildChangesIt', 'isRechecking', 'reasonFor', 'reasonsSaid'], { agents, faSelected: () => agents.map((a) => ({ dataset: { id: a.id } })), renderClassList() {} });
    c.api = async (url: string) => {
      if (url === '/v1/agents/a1/rebuild') throw Object.assign(new Error('It is already being rebuilt.'), { status: 409 });
      if (url === '/v1/agents/a2/rebuild') throw new Error('Failed to fetch');
      return { rebuilding: true };
    };
    $('faAction').value = 'rebuild';
    await c.faApply();
    expect($('faResults').innerHTML).toBe('✓ 1 done · 1 skipped (busy or already changing) · <span style="color:var(--bad)">1 failed</span>.');
    expect($('faErr').textContent).toBe('Soccer Schedule: Failed to fetch');
  });
  it('Bulk Rebuild skips one never built or moved to another machine, as Rebuild all does: nothing sent, skipped, not failed', async () => {
    const agents = [{ ...AGENTS[0]!, runtimeRef: undefined }, { ...AGENTS[1]!, migratedTo: 'h2' }, { ...behind, runtimeRef: undefined }, { ...AGENTS[0]!, id: 'a5', name: 'Reading Log' }];
    const { c, calls, $ } = page(['faApply', 'faResultLine', 'rebuildPlan', 'rebuildOrMark', 'rebuildChangesIt', 'isRechecking', 'reasonFor', 'reasonsSaid'], { agents, faSelected: () => agents.map((a) => ({ dataset: { id: a.id } })), renderClassList() {} });
    c.api = answer(calls);
    $('faAction').value = 'rebuild';
    await c.faApply();
    expect(calls.map((x) => x.url)).toEqual(['/v1/agents/a5/rebuild']);
    expect($('faResults').innerHTML).toBe('✓ 1 done · 3 skipped (not applicable).');
  });
});

describe('Bulk Connect says which sleeping agents take it at their next Start or Rebuild', () => {
  it("the answer's note follows what was done", async () => {
    const { c, $ } = page(['faApply', 'faResultLine', 'reasonFor', 'reasonsSaid'], { faSelected: () => AGENTS.map((a) => ({ dataset: { id: a.id } })), renderClassList() {} });
    const note = 'Garden Planner is asleep. A sleeping agent wakes for a message as it was; it takes this change at its next Start or Rebuild, and its card says its peers changed.';
    c.api = async () => ({ connected: true, agents: 3, changed: 3, grants: 6, needRebuild: [], skipped: [], note });
    $('faAction').value = 'peers-connect';
    await c.faApply();
    expect($('faResults').innerHTML).toBe(`✓ 3 agents can now consult each other (6 grants). ${note}`);
  });
});

describe('the Telegram tab: people who use another agent, and a search test, are the agent they were read for', () => {
  it.each(['unrelated sheet closes', 'session ends', 'account changes'])('machine-wide access when %s retains account-scoped guards', async (change) => {
    const reading = gate();
    const { c, $ } = page(['loadAccessMap'], { api: () => reading.p, accessRowsHTML: () => '' });
    const pending = c.loadAccessMap();
    if (change === 'unrelated sheet closes') c.openPane('a1');
    else if (change === 'session ends') c.latest('sharing');
    else c.pagePerson = 'other-synthetic-owner';
    reading.open({ agents: [{ agentId: 'a1', name: 'Current account access', summary: { mismatches: 0, missing: 0, pending: 0 }, groups: [] }] });
    await pending;
    if (change === 'unrelated sheet closes') expect($('accessMapOut').innerHTML).toContain('Current account access');
    else expect($('accessMapOut').innerHTML).not.toContain('Current account access');
  });
  it.each(['newer read', 'reopened sheet', 'ended session', 'different person', 'lost ownership'])("a known-people read cannot restore controls after %s", async (change) => {
    const listed = gate();
    const { c, $ } = page(['renderKnownPeople'], { api: () => listed.p });
    const pending = c.renderKnownPeople();
    if (change === 'newer read') {
      c.api = async () => [{ userId: 'current-person', name: 'Current person' }];
      await c.renderKnownPeople();
    } else if (change === 'reopened sheet') c.openPane('a1');
    else if (change === 'ended session') c.latest('sharing');
    else if (change === 'different person') c.pagePerson = 'other-synthetic-owner';
    else c.agents[0].role = 'user';
    listed.open([{ userId: 'old-person', name: 'Old person' }]); await pending;
    expect($('tgKnownPeople').innerHTML).not.toContain('Old person');
    if (change === 'newer read') expect($('tgKnownPeople').innerHTML).toContain('Current person');
  });
  it("A's list, answered after B's forms opened, is not drawn; Add adds to the agent the list was drawn for", async () => {
    const listed = gate();
    const { c, $, calls } = page(['renderKnownPeople', 'addKnownPerson'], { api: () => listed.p, renderEditMembers: async () => {} });
    const pending = c.renderKnownPeople();
    c.openPane('a2');
    listed.open([{ userId: 'u-made-up', name: 'Sam' }]); await pending;
    expect($('tgKnownPeople').innerHTML).toBe('');
    c.openPane('a1');
    c.api = async (url: string, init?: Init) => { calls.push({ url, ...init }); return init?.method ? {} : [{ userId: 'u-made-up', name: 'Sam' }]; };
    await c.renderKnownPeople();
    expect($('tgKnownPeople').innerHTML).toContain('data-on-click="addKnownPerson" data-on-click-args="["a1","u-made-up","Sam"]"');
    // The visible Add belongs to A.
    await c.addKnownPerson('a1', 'u-made-up', 'Sam');
    expect(calls.at(-1)).toMatchObject({ url: '/v1/agents/a1/members/known', method: 'POST', body: { userId: 'u-made-up' } });
  });
  it("A's search test, answered after B's forms opened: not under B's button, said with A's name", async () => {
    const tested = gate();
    const { c, $, toasts, calls } = page(['testAgentSearch'], { api: (url: string, init: Init) => { calls.push({ url, ...init }); return tested.p; } });
    const pending = c.testAgentSearch();
    // B's forms: renderEnvList empties the line, and prepareEdit sets the button for B's own test (none running).
    c.openPane('a2'); $('agentSearchTestOut').textContent = ''; c.sheetButton('agentSearchTestBtn', 'a2');
    expect($('agentSearchTestBtn').disabled).toBe(false);
    tested.open({ ok: true, detail: 'Search works: DuckDuckGo answered.' }); await pending;
    expect(calls.map((x) => x.url)).toEqual(['/v1/agents/a1/search-test']);
    expect($('agentSearchTestOut').textContent).toBe('');
    expect(toasts).toEqual([]);
    expect([$('agentSearchTestBtn').disabled, c.sheetSession.presses.size]).toEqual([false, 0]);
  });
  it("A's search test ending while B's runs leaves B's button waiting; B's own end frees it", async () => {
    const forA = gate(), forB = gate();
    const { c, $ } = page(['testAgentSearch'], { api: (url: string) => (url.includes('/a1/') ? forA.p : forB.p) });
    const a = c.testAgentSearch();
    c.openPane('a2'); c.sheetButton('agentSearchTestBtn', 'a2');
    const b = c.testAgentSearch();
    forA.open({ ok: true, detail: 'Search works.' }); await a;
    expect($('agentSearchTestBtn').disabled).toBe(true);
    forB.open({ ok: true, detail: 'Search works.' }); await b;
    expect($('agentSearchTestBtn').disabled).toBe(false);
  });
});

describe('the AI sources: the poll reads the Costs charts again (HB-0474)', () => {
  /** Charts under the source rows, each in its drawer (open or folded) at a height on the page. */
  const sources = (charts: Array<{ open: boolean; top: number }>) => {
    const read: number[] = [];
    const els = charts.map((x, i) => ({ i, open: x.open, getBoundingClientRect: () => ({ top: x.top, bottom: x.top + 200, height: 200 }) }));
    const aiList = Object.assign(element('aiList'), {
      querySelectorAll: (sel: string) => sel.includes('[open]') ? els.filter((x) => x.open) : els,
    });
    const p = page(['loadSourceUsage'], {
      profiles: [{ id: 'p1' }], sourceUsagePanel: () => '', innerHeight: 800,
      loadSpendChart: async (el: { i: number }, reread: boolean) => { if (reread) read.push(el.i); },
      api: async () => ({ sources: [] }), aiDlg: { open: true, getBoundingClientRect: () => ({ top: 50, bottom: 750 }) }, aiChartsAt: 0,
    });
    p.c.$ = (id: string) => id === 'aiList' ? aiList : id === 'aiDlg' ? p.$(id) : element(id);
    return { ...p, read, aiList };
  };
  it('only charts in an open drawer and on screen, at most once a minute', async () => {
    // Open and in view; folded after it was opened; open but scrolled out of the dialog.
    const s = sources([{ open: true, top: 100 }, { open: false, top: 320 }, { open: true, top: 900 }]);
    await s.c.loadSourceUsage();
    expect(s.read).toEqual([0]);
    await s.c.loadSourceUsage();
    expect(s.read).toEqual([0]); // within the minute
    s.c.aiChartsAt = Date.now() - 61_000;
    await s.c.loadSourceUsage();
    expect(s.read).toEqual([0, 0]);
  });
  it('not with Settings closed, nor on another of its tabs', async () => {
    const s = sources([{ open: true, top: 100 }]);
    s.c.aiDlg.open = false;
    await s.c.loadSourceUsage();
    s.c.aiDlg.open = true; s.aiList.closest = (sel: string) => sel === '[hidden]' ? {} : null;
    await s.c.loadSourceUsage();
    expect(s.read).toEqual([]);
  });
  it('a read again that fails keeps the chart drawn, with a note; a first read that fails says why', async () => {
    const chart = () => {
      let inner = '<svg>the week</svg>';
      return {
        dataset: { source: 'p1' } as Record<string, string>, isConnected: true,
        get innerHTML() { return inner; }, set innerHTML(v: string) { inner = String(v); },
        querySelector: (sel: string) => sel === 'svg' ? (inner.includes('<svg') ? {} : null)
          : sel === '.spendstale' && inner.includes('spendstale') ? { remove: () => { inner = inner.replace(/<div class="sub spendstale">.*?<\/div>/, ''); } } : null,
        insertAdjacentHTML: (_where: string, html: string) => { inner += html; },
      };
    };
    const { c } = page(['loadSpendChart'], {
      spendRange: 'week', spendAgents: [], spendChartHTML: () => '<svg>new</svg>',
      // A first read that fails lets its chart go (unwatched), as the phone's fitted charts do.
      spendChartFit: null, spendChartsSeen: new Set(),
      api: async () => { throw new Error('The usage could not be read.'); },
    });
    const drawn = chart();
    await c.loadSpendChart(drawn, true);
    await c.loadSpendChart(drawn, true);
    expect(drawn.innerHTML).toBe('<svg>the week</svg><div class="sub spendstale">Not read again just now: The usage could not be read.</div>');
    const first = chart();
    await c.loadSpendChart(first);
    expect(first.innerHTML).toBe('<div class="sub">The usage could not be read.</div>');
  });
});

it('keeps Close mounted while a poll updates the operation time and gives each opening new controls (HB-1833)', () => {
  const bar = element(), identity = element(), status = element(), actions = element();
  let drawings = 0, header = '';
  Object.defineProperty(bar, 'innerHTML', { set(value) { header = String(value); drawings++; }, get() { return header; } });
  const nodes = { v2AgentBar: bar, v2BarIdentity: identity, v2BarStatus: status, v2BarActions: actions,
    v2AgentDlg: { setAttribute() {} }, v2AgentSwitch: {} };
  let label = 'Rebuilding · 4 s';
  const { c } = page(['v2RenderSheetBar'], {
    $: (id: keyof typeof nodes) => nodes[id], v2AgentId: 'a1', skillsOpening: null,
    v2Status: () => ({ cls: 'working', label, why: [] }), v2CanChat: () => false, V2_BACK_SVG: '',
    v2IconHTML: () => '', v2PillCls: () => '', v2ChannelKinds: () => [],
  }, ['v2Switchable']);
  c.sheetSession = null;
  c.v2RenderSheetBar();
  expect(header).toContain('aria-label="Close"');
  c.openPane('a1');
  c.v2RenderSheetBar();
  expect(drawings).toBe(1);
  label = 'Rebuilding · 8 s';
  c.v2RenderSheetBar();
  expect(drawings).toBe(1);
  expect(status.innerHTML).toContain(label);
  c.agents[0].name = 'Garden Planner';
  c.v2RenderSheetBar();
  expect(identity.innerHTML).toContain('Garden Planner');
  expect(drawings).toBe(1);
  c.v2AgentId = 'a2';
  c.v2RenderSheetBar();
  expect(drawings).toBe(2);
  c.sheetSession = null;
  c.v2RenderSheetBar();
  expect(drawings).toBe(3);
});

it('a refreshed Overview keeps the tab buttons through a press (HB-1827)', () => {
  const pane = {
    cloneNode: () => ({ ...pane }), replaceWith() {}, remove() {}, setAttribute() {}, querySelector: () => null,
  };
  let drawings = 0, markup = '';
  const tabs = { set innerHTML(value: string) { drawings++; markup = String(value); } };
  const nodes = { v2Tabs: tabs, v2Pane: pane, v2AgentDlg: { open: true, contains: () => false } };
  const { c } = page(['v2RenderSheet'], {
    $: (id: keyof typeof nodes) => nodes[id], v2AgentId: 'a1', v2Tab: 'overview',
    runPageHooks() {}, v2RenderSheetBar() {}, leaveSchedule() {}, rememberPaneDraft() {}, renderV2Pane: () => '', mountSheetForms() {},
    v2SheetSigOf: (a: { name: string }) => a.name, sheetControlSignature() {}, untrustedTexts: () => ({ fill() {} }),
  }, ['V2_TABS']);
  c.v2RenderSheet();
  expect(markup).toContain('v2tab-personality');
  c.agents[0].name = 'Garden Planner';
  c.v2RenderSheet();
  expect(c.sheetSession.signature).toBe('Garden Planner');
  expect(drawings, 'replacing the row detaches the pressed button').toBe(1);
  c.v2Tab = 'personality';
  c.v2RenderSheet();
  expect(markup).toContain('id="v2tab-personality" aria-selected="true"');
  c.agents[0].state = 'ARCHIVED';
  c.v2RenderSheet();
  expect(markup).not.toContain('v2tab-personality');
  expect(c.v2Tab).toBe('overview');
});

describe('the sheet: only an unsaved edit holds back the redraw after Start or Stop (HB-0475)', () => {
  type Ctl = { id: string; type: string; value: string; checked: boolean; multiple: boolean; isConnected: boolean; matches(): boolean; closest(): null; hasAttribute(name: string): boolean };
  const ctl = (id: string, value: string, attrs: string[] = []): Ctl => ({ id, type: 'text', value, checked: false, multiple: false, isConnected: true, matches: () => true, closest: () => null, hasAttribute: (name: string) => attrs.includes(name) });
  const sheet = () => {
    let redraws = 0;
    const pane = Object.assign(element('v2Pane'), { contains: (_el: unknown): boolean => false, scrollTop: 0, querySelector: () => null });
    const ctls: Record<string, Ctl> = { editName: ctl('editName', 'Soccer Schedule'), editDesc: ctl('editDesc', 'Helps with soccer.'), pathNew: ctl('pathNew', '') };
    const p = page(['v2RefreshSheet', 'v2SheetUnsaved', 'v2SheetSaving', 'v2SheetBaseline'], {
      v2AgentDlg: { open: true }, v2AgentId: 'a2', v2Tab: 'personality', v2SheetDrawnState: 'RUNNING', v2SheetSig: '', v2EditFor: 'a2',
      v2Find: () => ({ id: 'a2', state: 'STOPPED' }), v2Mine: () => true, v2SheetSigOf: () => 'stopped',
      V2_EMBED: { personality: [] }, V2_SELF_LOADING: {}, v2RenderSheet: () => { redraws++; }, v2RenderSheetBar() {},
      document: { activeElement: null }, v2SheetNotes: new Map(), v2SheetFills: new WeakMap(), editParams: [], editParamsSaved: '[]',
    }, ['V2_CONTROLS', 'v2CtlValue', 'v2SheetEdits', 'v2SheetControlsOf']);
    p.c.$ = (id: string) => id === 'v2Pane' ? pane : id === 'v2AgentDlg' ? p.$(id) : ctls[id] ?? element(id);
    Object.assign(pane, { matches: () => false, querySelectorAll: () => Object.values(ctls).filter(el => el.isConnected) });
    Object.assign(p.c.openPane('a2'), { root: pane });
    p.c.restorePaneFields = () => {};
    p.c.v2SheetBaseline('editName', 'editDesc', 'pathNew'); // as prepareEdit fills them
    const type = (id: string, value: string) => { ctls[id]!.value = value; };
    return { ...p, ctls, type, pane, redraws: () => redraws };
  };
  it('a change not saved holds it; saved for this agent, it does not', async () => {
    const s = sheet();
    s.type('editDesc', 'Helps with soccer, made up.');
    s.c.v2RefreshSheet();
    expect(s.redraws()).toBe(0);
    const saved = s.c.v2SheetSaving('editDesc');
    saved('a2');
    s.c.v2RefreshSheet();
    expect(s.redraws()).toBe(1);
  });
  it('a save answered after its control was filled again (the sheet closed and opened, or another agent and back) notes nothing over the fill', () => {
    const s = sheet();
    s.type('editName', 'Soccer Schedule, renamed');
    const saved = s.c.v2SheetSaving('editName');
    s.type('editName', 'Soccer Schedule'); s.c.v2SheetBaseline('editName'); // the page filled it again, from the list read before the save
    saved('a2');
    s.c.v2RefreshSheet();
    expect(s.redraws()).toBe(1); // the box shows what was filled: nothing unsaved, so the sheet is drawn again
  });
  it("a slow save for another agent leaves this one's edit unsaved (a rename of A, B's name typed)", () => {
    const s = sheet();
    s.type('editName', 'Soccer Schedule, typed');
    s.c.v2SheetSaving('editName')('a1'); // A's rename answers while B's sheet is open
    s.c.v2RefreshSheet();
    expect(s.redraws()).toBe(0);
  });
  it('a box its save emptied, a control another tab drew over: nothing unsaved', () => {
    const s = sheet();
    s.type('pathNew', '/srv/made-up'); s.ctls.pathNew!.value = ''; // Add took it
    s.type('editDesc', 'Gone with its tab'); s.ctls.editDesc!.isConnected = false;
    s.c.v2RefreshSheet();
    expect(s.redraws()).toBe(1);
  });
  it('an edit made by a press holds it: a task armed by Edit, a setup field added or removed', () => {
    const s = sheet();
    s.c.scheduleSession = { dirty: true }; // the task form in the sheet
    s.c.v2RefreshSheet();
    s.c.scheduleSession = null; s.c.editParams = [{ key: 'city' }];
    s.c.v2RefreshSheet();
    expect(s.redraws()).toBe(0);
    s.c.editParamsSaved = JSON.stringify(s.c.editParams); // Save fields
    s.c.v2RefreshSheet();
    expect(s.redraws()).toBe(1);
  });
  it('one rule for what is noted and what counts (v2SheetEdits): a control whose change saves it (data-saves) is neither', () => {
    const s = sheet();
    const saver = ctl('v2Browser', 'on', ['data-saves']); // Browser: its change saves it
    s.ctls.v2Browser = saver;
    s.c.v2SheetBaseline('v2Browser');
    expect([s.c.sheetSession.baselines.has(saver), s.c.v2SheetEdits(saver)]).toEqual([false, false]);
    expect([s.c.sheetSession.baselines.has(s.ctls.editName), s.c.v2SheetEdits(s.ctls.editName)]).toEqual([true, true]);
  });
  it('a control code fills again (a model menu drawn for a class, a row refilled) is noted as filled: no edit', () => {
    const s = sheet();
    s.ctls.editName!.value = 'Soccer Schedule, drawn again'; // as a fill helper sets it
    s.c.v2RefreshSheet();
    expect(s.redraws()).toBe(0); // filled with no note of it: read as an edit…
    s.c.v2SheetBaseline('editName'); // …which is why every fill helper notes what it fills
    s.c.v2RefreshSheet();
    expect(s.redraws()).toBe(1);
  });
  it("one left from before (the task form not in the sheet, the fields filled for another agent) holds nothing", () => {
    const s = sheet();
    s.c.scheduleSession = null; // the previous opening was disposed
    s.c.editParams = [{ key: 'city' }]; s.c.sheetSession.tab = 'overview';
    s.c.v2RefreshSheet();
    expect(s.redraws()).toBe(1);
  });
});

describe('a file that would not load: the file chosen is noted with its empty editor (HB-0475)', () => {
  const failing = (noted: string[][], shown: boolean) => page(['loadEditFile'], {
    editLoaded: null, editReverting: new Set(), EDIT_REVERTING: 'Reverting…', v2AgentDlg: { open: shown },
    v2SheetBaseline: (...ids: string[]) => noted.push(ids), api: async () => { throw new Error('MEMORY.md is over the size limit.'); },
  });
  it('the failure baselines the file picker as well as the editor', async () => {
    const noted: string[][] = [];
    const { c, $ } = failing(noted, true);
    $('editFile').value = 'MEMORY.md';
    await c.loadEditFile();
    expect(noted.at(-1)).toEqual(['editFile', 'editContent']);
    expect($('editErr').textContent).toMatch(/nothing to save/);
  });
  it('out of sight, the failure is said in a toast with its name, not in the error box nobody sees (HB-1487)', async () => {
    const { c, $, toasts } = failing([], false);
    $('editFile').value = 'MEMORY.md';
    await c.loadEditFile();
    expect([toasts, $('editErr').textContent]).toEqual([['Homework Helper: MEMORY.md is over the size limit. — nothing to save until it loads.'], '']);
  });
});

describe('web chat: only what was said after the log was read is counted (HB-0495)', () => {
  // Each send keeps the read it followed: the log's newest time then (`after`), and the same
  // words in it (`logged`, with no time: `untimed`). Reopened, the log is the last 100 messages:
  // what came after that time is counted against the sends that followed the read.
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 8, 9, minute)).toISOString();
  const said = (n: number, from: number) => Array.from({ length: n }, (_, i) => [
    { role: 'user', text: 'ok', at: at(from + i) }, { role: 'assistant', text: 'Noted.', at: at(from + i) }]).flat();
  // Each open of the chat is a turn (latest('webChat'), HB-1624), one page's for every chat in a test: OPEN[0] an
  // earlier open, OPEN[1] this one; latest('webChat') opens it again.
  let latest = pageLatest(), OPEN = [latest('webChat'), latest('webChat')];
  beforeEach(() => { latest = pageLatest(); OPEN = [latest('webChat'), latest('webChat')]; });
  /** n sends of "ok" after one read; `unsure` those with no answer; `open`, the open each was sent in (OPEN). */
  const sends = (n: number, read: Record<string, unknown>, unsure = false, open = 0) =>
    Array.from({ length: n }, () => ({ text: 'ok', logged: 10, untimed: 0, ...read, open: OPEN[open], unsure }));
  const READ = { after: at(9) }; // read at 9:09, with ten "ok" in it
  const chat = (sent: Record<string, unknown>[], extra: Record<string, unknown> = {}) => {
    const offered: string[] = [];
    const p = page(['webChatOfferUnsure', 'webChatAnswered'], { webChatUnsure: new Map([['a1', sent]]), latest, serverAheadMs: null, webChatGiveBack: (_id: string, text: string) => offered.push(text), ...extra }, ['webChatKey', 'WEBCHAT_CLOCKS_MS', 'WEBCHAT_DATE_MS', 'webChatSameWords']);
    return { ...p, offered };
  };
  it('the same words said before the read do not stand in for a message that never arrived', () => {
    // 39 "ok" sent and answered since, then one more that did not arrive.
    const { c, offered, $ } = chat([...sends(39, READ), ...sends(1, READ, true)]);
    c.webChatOfferUnsure('a1', { messages: [...said(10, 0), ...said(39, 10)] });
    expect(offered).toEqual(['ok']);
    expect($('wchatErr').textContent).toMatch(/may not have been delivered/);
  });
  it('one that arrived is there after the read, though older ones were cut from the log: not offered', () => {
    const { c, offered } = chat([...sends(39, READ), ...sends(1, READ, true)]);
    c.webChatOfferUnsure('a1', { messages: [...said(10, 0), ...said(40, 10)] });
    expect(offered).toEqual([]);
  });
  it('one answered after it is not taken for it', () => {
    const { c, offered } = chat([...sends(1, READ, true), ...sends(1, READ)]);
    c.webChatOfferUnsure('a1', { messages: [...said(10, 0), ...said(1, 10)] });
    expect(offered).toEqual(['ok']);
  });
  it('one sent while the log loaded is not counted against it (its copy was in that log)', () => {
    // "ok" sent while the log loaded, then "ok" again with a 504. The first is in the log as read.
    const loading = { after: undefined, logged: 0, untimed: 0 };
    const read = { after: at(10), logged: 11 }; // the log as read: eleven "ok", the last at 9:10
    const arrived = chat([...sends(1, loading), ...sends(1, read, true)]);
    arrived.c.webChatOfferUnsure('a1', { messages: [...said(11, 0), ...said(1, 11)] });
    expect(arrived.offered).toEqual([]);
    const lost = chat([...sends(1, loading), ...sends(1, read, true)]);
    lost.c.webChatOfferUnsure('a1', { messages: said(11, 0) });
    expect(lost.offered).toEqual(['ok']);
  });
  it('what was sent while this log loaded is kept, for the next read', () => {
    const { c, offered } = chat([...sends(1, READ, true), ...sends(1, { after: undefined, logged: 0 }, true, 1)]);
    c.webChatOfferUnsure('a1', { messages: [...said(10, 0), ...said(1, 10)] });
    expect(offered).toEqual([]);
    expect(c.webChatUnsure.get('a1')).toEqual(sends(1, { after: undefined, logged: 0 }, true, 1));
  });
  it('one the log gives no time: counted by its words, against those with no time when it was read', () => {
    // Read with one "ok" that had no time; the new one, delivered, has none either.
    const untimed = { role: 'user', text: 'ok' };
    const withOne = { ...READ, logged: 11, untimed: 1 };
    const arrived = chat(sends(1, withOne, true));
    arrived.c.webChatOfferUnsure('a1', { messages: [untimed, ...said(10, 0), untimed] });
    expect(arrived.offered).toEqual([]);
    const lost = chat(sends(1, withOne, true));
    lost.c.webChatOfferUnsure('a1', { messages: [untimed, ...said(10, 0)] });
    expect(lost.offered).toEqual(['ok']);
    // An earlier "ok" sent since the read, answered and in the log with no time, is that one, not this.
    const earlier = chat([...sends(1, READ), ...sends(1, READ, true)]);
    earlier.c.webChatOfferUnsure('a1', { messages: [...said(10, 0), untimed] });
    expect(earlier.offered).toEqual(['ok']);
  });
  it('one still waiting at a reopen is kept, with those sent after the same read; failing later, it is offered', () => {
    // "ok" answered, then "ok" again still waiting; the chat closed and reopened.
    const answered = { ...sends(1, READ)[0]!, waiting: false }, waiting = { ...sends(1, READ)[0]!, waiting: true };
    const { c, offered } = chat([answered, waiting]);
    const reread = { messages: [...said(10, 0), ...said(1, 10)] }; // the first one's copy came after the read
    c.webChatOfferUnsure('a1', reread);
    expect(offered).toEqual([]);
    expect(c.webChatUnsure.get('a1')).toEqual([answered, waiting]);
    // Its answer: a 504. The next reopen counts it with the first: one copy for two sends.
    Object.assign(waiting, { waiting: false, unsure: true }); latest('webChat');
    c.webChatOfferUnsure('a1', reread);
    expect(offered).toEqual(['ok']);
    expect(c.webChatUnsure.has('a1')).toBe(false);
  });
  it('answered with nothing in doubt, its group goes; kept while one of it may not have arrived, still waits, or is from an earlier open', () => {
    const now = (o: Record<string, unknown> = {}) => ({ ...sends(1, READ, false, 1)[0]!, waiting: false, ...o });
    const settled = now(), other = now({ after: at(20) });
    const { c } = chat([settled, other]);
    c.webChatAnswered('a1', settled);
    expect(c.webChatUnsure.get('a1')).toEqual([other]);
    c.webChatAnswered('a1', other);
    expect(c.webChatUnsure.has('a1')).toBe(false);
    for (const before of [now({ unsure: true }), now({ waiting: true }), now({ open: OPEN[0] })]) {
      const answered = now(), kept = chat([before, answered]);
      kept.c.webChatAnswered('a1', answered);
      expect(kept.c.webChatUnsure.get('a1')).toEqual([before, answered]);
    }
    // Answered after the chat was opened again: kept, for that open's read (its bubble is not on this log).
    const late = now({ open: OPEN[0] }), reopened = chat([late]);
    reopened.c.webChatAnswered('a1', late);
    expect(reopened.c.webChatUnsure.get('a1')).toEqual([late]);
  });
  it('those answered before it, whose records went, still count against the read (before)', () => {
    // Two "ok" answered (their records gone), then a third with a 504: the log has two after the read.
    const lost = chat(sends(1, { ...READ, before: 2 }, true));
    lost.c.webChatOfferUnsure('a1', { messages: [...said(10, 0), ...said(2, 10)] });
    expect(lost.offered).toEqual(['ok']);
    const arrived = chat(sends(1, { ...READ, before: 2 }, true));
    arrived.c.webChatOfferUnsure('a1', { messages: [...said(10, 0), ...said(3, 10)] });
    expect(arrived.offered).toEqual([]);
  });
  it('a log that could not be read (a note): what may not have arrived waits, with its group; a group with nothing in doubt goes', () => {
    const doubt = [...sends(1, READ), ...sends(1, READ, true)], settled = sends(1, { after: at(20) });
    const { c, offered } = chat([...doubt, ...settled]);
    c.webChatOfferUnsure('a1', { messages: [], note: 'Its conversation cannot be read right now.' });
    expect([offered, c.webChatUnsure.get('a1')]).toEqual([[], doubt]);
    const none = chat(settled);
    none.c.webChatOfferUnsure('a1', { messages: [], note: 'Its conversation cannot be read right now.' });
    expect(none.c.webChatUnsure.has('a1')).toBe(false);
  });
  it('sent after a read that failed: only a copy timed from when it was sent counts; older ones, or none with a time, bring it back', () => {
    // No read before it: the moment it was sent, by this browser's clock (sentAt). Three "ok" from 9:00 to 9:02 in the log.
    const unread = { after: undefined, logged: 0, untimed: 0, sentAt: at(30) };
    const older = chat(sends(1, unread, true));
    older.c.webChatOfferUnsure('a1', { messages: said(3, 0) });
    expect(older.offered).toEqual(['ok']);
    const arrived = chat(sends(1, unread, true));
    arrived.c.webChatOfferUnsure('a1', { messages: [...said(3, 0), { role: 'user', text: 'ok', at: new Date(Date.parse(at(30)) - 2000).toISOString() }] });
    expect(arrived.offered).toEqual([]); // the clocks a little apart
    const untimed = chat(sends(1, unread, true));
    untimed.c.webChatOfferUnsure('a1', { messages: said(3, 0).map(({ role, text }) => ({ role, text })) });
    expect(untimed.offered).toEqual(['ok']);
    // An earlier one of the same, answered, stays with it (not dropped): two sent, one copy after the first.
    const answered = { ...sends(1, { ...unread, sentAt: at(31) })[0]!, waiting: false };
    const two = chat([...sends(1, unread, true), answered]);
    two.c.webChatOfferUnsure('a1', { messages: [...said(3, 0), { role: 'user', text: 'ok', at: at(31) }] });
    expect(two.offered).toEqual(['ok']);
    const now = { ...answered, open: OPEN[1] }, kept = chat([now]); // answered in this open, its read failed: not dropped
    kept.c.webChatAnswered('a1', now);
    expect(kept.c.webChatUnsure.get('a1')).toEqual([now]);
  });
  it("sent with no read, this browser's clock 20 s fast: compared in the server's time (an answer's Date header), its copy counts", () => {
    const unread = { after: undefined, logged: 0, untimed: 0, sentAt: at(30) }; // by this browser's clock
    const server = (ms: number) => new Date(Date.parse(at(30)) - 20000 + ms).toISOString(); // the server's, 20 s behind
    const fast = chat(sends(1, unread, true), { serverAheadMs: -20000 });
    fast.c.webChatOfferUnsure('a1', { messages: [...said(3, 0), { role: 'user', text: 'ok', at: server(500) }] });
    expect(fast.offered).toEqual([]);
    // Older than the send in the server's time, by more than the header's whole seconds allow: it comes back.
    const older = chat(sends(1, unread, true), { serverAheadMs: -20000 });
    older.c.webChatOfferUnsure('a1', { messages: [...said(3, 0), { role: 'user', text: 'ok', at: server(-3000) }] });
    expect(older.offered).toEqual(['ok']);
    // No Date header seen yet: today's rule, five seconds by this browser's clock.
    const blind = chat(sends(1, unread, true));
    blind.c.webChatOfferUnsure('a1', { messages: [...said(3, 0), { role: 'user', text: 'ok', at: server(500) }] });
    expect(blind.offered).toEqual(['ok']);
  });
  it.each(['success', 'sign in', 'second factor'])('api() handles %s with a live signal lacking throwIfAborted', async phase => {
    const signal = new AbortController().signal;
    Object.defineProperty(signal, 'throwIfAborted', { value: undefined });
    const calls: string[] = [];
    const ctx = vm.createContext({
      fetch: async () => {
        calls.push('request');
        if (phase === 'sign in') return new Response('{}', { status: 401 });
        if (phase === 'second factor' && calls.length === 1) return new Response('{"secondFactor":"step-up"}', { status: 401 });
        return new Response('{"saved":true}');
      },
      showLogin: () => calls.push('login'), askSecondFactor: () => calls.push('question'),
      pageHold: (retry: () => Promise<unknown>) => retry(),
    });
    loadPageApi(ctx);
    const result = vm.runInContext('api', ctx)('/v1/agents/a1/crons', { signal });
    if (phase === 'sign in') await expect(result).rejects.toMatchObject({ status: 401 });
    else await expect(result).resolves.toEqual({ saved: true });
    expect(calls).toEqual(phase === 'success' ? ['request'] : phase === 'sign in' ? ['request', 'login'] : ['request', 'question', 'request']);
  });
  it.each([
    ['api', 'before the challenge'], ['api', 'during the prompt'],
    ['sfFetch', 'before the challenge'], ['sfFetch', 'during the prompt'],
  ])('%s cancels the original request on an account change %s', async (helper, phase) => {
    const reply = gate<Response>(), prompt = gate<void>(), opened = gate<void>();
    const requests: [string, RequestInit][] = [];
    let prompts = 0;
    const ctx = vm.createContext({
      fetch(path: string, init: RequestInit) {
        requests.push([path, init]); return requests.length === 1 ? reply.p : Promise.resolve(new Response('{}'));
      },
      pageHold: (retry: () => unknown) => retry(),
      askSecondFactor: () => { prompts++; opened.open(); return prompt.p; },
    });
    loadPageApi(ctx);
    vm.runInContext(source('sfFetch'), ctx);
    const file = new Blob(['made-up contents']);
    const result = helper === 'sfFetch'
      ? ctx.sfFetch('/v1/agents/a1/fs/file', { method: 'PUT', body: file })
      : vm.runInContext('api', ctx)('/v1/agents/a1/crons', { method: 'POST' });
    if (phase === 'before the challenge') ctx.latest('pageSession');
    reply.open(new Response('{"secondFactor":"step-up"}', { status: 401 }));
    if (phase === 'during the prompt') { await opened.p; ctx.latest('pageSession'); }
    prompt.open();
    await expect(result).rejects.toMatchObject({ status: 401 });
    expect(requests).toHaveLength(1);
    if (helper === 'sfFetch') expect(requests[0]).toEqual(['/v1/agents/a1/fs/file', { method: 'PUT', body: file }]);
    expect(prompts).toBe(phase === 'during the prompt' ? 1 : 0);
  });
  it.each(['api', 'sfFetch'])('%s waits for a known account before sending a fresh page’s write', async helper => {
    const identity = gate<Response>(), challenge = gate<Response>(), sent = gate<void>();
    const calls: string[] = [];
    const ctx = vm.createContext({
      fetch(path: string) {
        calls.push(path);
        if (path === '/v1/account') return identity.p;
        sent.open(); return challenge.p;
      },
      askSecondFactor() { throw new Error('unexpected prompt'); },
    });
    loadPageApi(ctx); ctx.pagePerson = null;
    vm.runInContext(source('sfFetch'), ctx);
    const path = helper === 'api' ? '/v1/ai-profiles' : '/v1/agents/a1/fs/file';
    const writing = vm.runInContext(helper, ctx)(path, { method: 'POST' });
    expect(calls).toEqual(['/v1/account']);
    identity.open(new Response(JSON.stringify({ ownerId: 'first' })));
    await sent.p;
    ctx.pagePerson = 'second'; // the first identity displayed does not advance the session generation
    challenge.open(new Response('{"secondFactor":"step-up"}', { status: 401 }));
    await expect(writing).rejects.toMatchObject({ status: 401 });
    expect(calls).toEqual(['/v1/account', path]);
  });
  it.each([true, false])('a first-factor enrolment write needs the account named by its link: %s', async linked => {
    const calls: string[] = [];
    const ctx = vm.createContext({
      window: { __sfEnrolShown: true },
      fetch: async (path: string) => {
        calls.push(path);
        return path === '/v1/account' ? new Response(JSON.stringify(linked
          ? { secondFactor: 'enrol', ownerId: 'first' } : { secondFactor: 'enrol-link' }), { status: 403 }) : new Response('{}');
      },
      sfShowBlock() {},
    });
    loadPageApi(ctx); ctx.pagePerson = null;
    const path = '/v1/second-factor/totp';
    const writing = vm.runInContext('api', ctx)(path, { method: 'POST' });
    if (linked) await expect(writing).resolves.toEqual({});
    else await expect(writing).rejects.toMatchObject({ status: 403 });
    expect(calls).toEqual(linked ? ['/v1/account', path] : ['/v1/account']);
  });
  it('api() reports AbortError when a cancelled body read has no signal reason', async () => {
    const controller = new AbortController();
    Object.defineProperty(controller.signal, 'reason', { value: undefined });
    const reading = gate<boolean>();
    let close!: () => void;
    const response = new Response(new ReadableStream({
      start(body) { close = () => body.close(); },
      pull() { reading.open(response.bodyUsed); },
    }, { highWaterMark: 0 }), { status: 401 });
    const ctx = vm.createContext({ fetch: async () => response, DOMException });
    loadPageApi(ctx);
    const result = vm.runInContext('api', ctx)('/v1/agents/a1/crons', { signal: controller.signal });
    const consuming = await reading.p;
    controller.abort(); close();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(consuming).toBe(true);
  });
  it.each(['body', 'second factor'])('api() stops after cancellation during the %s', async phase => {
    const controller = new AbortController(), reading = gate(), challenge = gate();
    const started = gate<void>(), calls: string[] = [];
    const ctx = vm.createContext({
      fetch: async () => {
        calls.push('request');
        return { status: 401, json: () => {
          if (phase === 'second factor') return Promise.resolve({ secondFactor: 'step-up' });
          started.open(); return reading.p;
        } };
      },
      askSecondFactor: () => { calls.push('question'); started.open(); return challenge.p; },
      showLogin: () => calls.push('login'), pageHold: () => calls.push('retry'),
    });
    loadPageApi(ctx);
    const result = vm.runInContext('api', ctx)('/v1/agents/a1/crons', { signal: controller.signal });
    await started.p;
    controller.abort();
    if (phase === 'body') reading.fail(controller.signal.reason);
    else challenge.open({});
    await expect(result).rejects.toBe(controller.signal.reason);
    expect(calls).toEqual(phase === 'body' ? ['request'] : ['request', 'question']);
  });
  it("api() notes the server's clock from a quick answer's Date header, as its headers come; a slow answer, or one without the header, leaves it", async () => {
    const src = /^const api = async \(path, opts = \{\}\) => \{\n[\s\S]*?^\};$/m.exec(js)![0].replace(/^const /, 'var ');
    // This browser's clock, moved on by the trip and by the body's download; the server's 20 s behind it (whole seconds).
    let clock = Date.UTC(2026, 10, 8, 9, 0, 0);
    const answer = (trip: number, body: number, behind: number | null = 20000) => async () => {
      clock += trip;
      const date = behind === null ? null : new Date(clock - behind).toUTCString();
      return { status: 200, ok: true, headers: { get: (k: string) => (k === 'date' ? date : null) }, json: async () => { clock += body; return {}; } };
    };
    const ctx = vm.createContext({ latest: pageLatest(), serverAheadMs: null, SERVER_CLOCK_TRIP_MS: 1000, Date: { now: () => clock, parse: Date.parse }, fetch: answer(200, 2500) });
    vm.runInContext([source('pageRequest'), source('requireRequestSession'), src].join('\n'), ctx);
    await ctx.api('/v1/agents'); // a 2.5 s download on a slow link: not the server's
    expect(ctx.serverAheadMs).toBeGreaterThan(-21000);
    expect(ctx.serverAheadMs).toBeLessThanOrEqual(-20000);
    const known = ctx.serverAheadMs;
    ctx.fetch = answer(1500, 0, 5000); // back after 1.5 s (a chat turn): not taken
    await ctx.api('/v1/agents/a1/chat');
    expect(ctx.serverAheadMs).toBe(known);
    ctx.fetch = answer(100, 0, null); // no Date header: left
    await ctx.api('/v1/agents');
    expect(ctx.serverAheadMs).toBe(known);
    ctx.fetch = answer(100, 0, 5000); // a quick one: taken
    await ctx.api('/v1/agents');
    expect(ctx.serverAheadMs).toBeGreaterThan(-6000);
    expect(ctx.serverAheadMs).toBeLessThanOrEqual(-5000);
  });
  it('the send and the next open compare words the same way: a trailing space in the log as read (webChatSameWords)', async () => {
    // The log as read holds "ok " (a trailing space) at 9:05. The send counts it as already there, as the next open does.
    const log = [{ textContent: 'ok ', dataset: { at: at(5) } }];
    const { c, $ } = page(['webChatSend', 'webChatMessageId'], {
      webChatAgentId: 'a1', webChatDrafts: new Map(), webChatUnsure: new Map(), webChatSending: new Set(), pagePersonAway: false,
      latest, webChatReadOpen: OPEN[1], webChatUnread: false, v2Find: () => ({ name: 'Homework Helper' }),
      webChatWait: () => null, webChatGiveBack() {}, webChatAnswered() {},
      api: async () => { throw Object.assign(new Error('No answer within 280 s.'), { status: 504 }); },
    }, ['webChatCanSend', 'webChatSameWords', 'webChatBubble', 'webChatScroll']);
    Object.assign($('wchatLog'), {
      querySelectorAll: (sel: string) => (sel === '.wchat-msg[data-at]' || sel === '.wchat-msg.me[data-log]' ? log : []),
      insertAdjacentHTML() {}, lastElementChild: { dataset: {}, remove() {} }, scrollTop: 0, scrollHeight: 0,
    });
    Object.assign($('wchatEmpty'), { remove() {} });
    $('wchatText').value = 'ok';
    await c.webChatSend();
    expect(c.webChatUnsure.get('a1').map((s: Record<string, unknown>) => [s.logged, s.after, s.unsure])).toEqual([[1, at(5), true]]);
    expect([c.webChatSameWords('ok ', 'ok'), c.webChatSameWords(' ok', 'ok\n'), c.webChatSameWords('ok', 'okay')]).toEqual([true, true, false]);
  });
  it('"ok" sent while the log loaded and answered, then "ok" after the read with a 504: counted together by time, not twice', async () => {
    // The first's copy is in the read (9:10), and its bubble is answered: counted against the read, it was counted in both.
    const early = { text: 'ok', after: undefined, logged: 0, untimed: 0, before: 0, open: OPEN[1], unsure: false, waiting: false, sentAt: at(10) };
    const unsure = new Map([['a1', [early]]]);
    const log = [{ textContent: 'ok', dataset: { at: at(10) } }], answeredBubbles = [{ textContent: 'ok', dataset: {} }];
    const { c, $ } = page(['webChatSend', 'webChatMessageId'], {
      webChatAgentId: 'a1', webChatDrafts: new Map(), webChatUnsure: unsure, webChatSending: new Set(), pagePersonAway: false,
      latest, webChatReadOpen: OPEN[1], webChatUnread: false, v2Find: () => ({ name: 'Homework Helper' }),
      webChatWait: () => null, webChatGiveBack() {}, webChatAnswered() {},
      api: async () => { throw Object.assign(new Error('No answer within 280 s.'), { status: 504 }); },
    }, ['webChatCanSend', 'webChatSameWords', 'webChatBubble', 'webChatScroll', 'webChatKey']);
    Object.assign($('wchatLog'), {
      querySelectorAll: (sel: string) => (sel === '.wchat-msg[data-at]' || sel === '.wchat-msg.me[data-log]' ? log : sel === '.wchat-msg.me[data-answered]' ? answeredBubbles : []),
      insertAdjacentHTML() {}, lastElementChild: { dataset: {}, remove() {} }, scrollTop: 0, scrollHeight: 0,
    });
    Object.assign($('wchatEmpty'), { remove() {} });
    $('wchatText').value = 'ok';
    await c.webChatSend();
    const second = unsure.get('a1')![1]!;
    expect([second.before, !!second.sentAt, c.webChatKey(second) === c.webChatKey(early)]).toEqual([0, true, true]);
    // The next open: the second arrived (9:11): nothing comes back. It did not: it does.
    const copy = (m: number) => ({ role: 'user', text: 'ok', at: at(m) });
    latest('webChat');
    const arrived = chat([...unsure.get('a1')!]);
    arrived.c.webChatOfferUnsure('a1', { messages: [...said(9, 0), copy(10), copy(11)] });
    expect(arrived.offered).toEqual([]);
    const lost = chat([...unsure.get('a1')!]);
    lost.c.webChatOfferUnsure('a1', { messages: [...said(9, 0), copy(10)] });
    expect(lost.offered).toEqual(['ok']);
  });
  it('a log with no times (an older one): counted whole, as before', () => {
    const { c, offered } = chat(sends(1, { after: undefined, logged: 2 }, true));
    c.webChatOfferUnsure('a1', { messages: said(3, 0).map(({ role, text }) => ({ role, text })) });
    expect(offered).toEqual([]);
  });
});

