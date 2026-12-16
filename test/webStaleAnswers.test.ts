/**
 * The web page's own functions (web/index.html as shipped) run against a small
 * made-up DOM and an api() whose answers come back in the order a test says.
 * An answer for what was open before lands nowhere; one press acts on what was
 * open when it was pressed; a setup form sends what it shows (deep audit of
 * v2.166.2, #047–#050 and #062–#067). The click-through
 * (scripts/ui-clickthrough.mjs, its audit… scenarios) drives the same paths in a
 * real browser. Agents and sources are the invented household's.
 */
import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { pageLatest, pageMarkup } from './helpers/pageMarkup.js';
import { readPage, readPageScripts } from '../scripts/page-source.mjs';
import { resolveParamValues, type TemplateParam } from '../src/orchestrator/transfer/template.js';
import { regexpEscape } from '../src/domain/regexpEscape.js';

const html = readPage(new URL('../web/index.html', import.meta.url).pathname); // with its scripts (web/app/, HB-0811)
const js = readPageScripts(new URL('../web/index.html', import.meta.url).pathname).map((s) => s.code).join('\n');
function source(name: string): string {
  const m = new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?^\\}`, 'm').exec(js);
  if (!m) throw new Error(`no function ${name} in web/index.html`);
  return m[0];
}
/** A top-level `const name = …;` of the page (to the first line that ends with ";"), as a var of the context. */
function constant(name: string): string {
  const m = new RegExp(`^const ${name} = [\\s\\S]*?;$`, 'm').exec(js);
  if (!m) throw new Error(`no const ${name} in web/index.html`);
  return m[0].replace(/^const /, 'var ');
}
/** The page's own markup helpers (html`…`, raw) and onAction (its event-action attributes), with esc as the sandboxes stub it. */
const markup = pageMarkup((v: unknown) => String(v ?? ''));
const onAction = vm.runInNewContext(`(${source('onAction')})`, markup);

type El = {
  value: string; textContent: string; innerHTML: string; hidden: boolean; disabled: boolean; checked: boolean; title: string;
  style: Record<string, string>; dataset: Record<string, string>; isConnected: boolean; childElementCount: number;
  options: Array<{ value: string; defaultSelected: boolean }>;
  focus(): void; querySelectorAll(sel: string): unknown[]; contains(el: unknown): boolean;
  /** What untrustedTexts put in its slots since its markup was last set, by slot (web/app/core.js, HB-1623). */
  texts: Record<string, string>;
};
function element(): El {
  let inner = '';
  const el: El = {
    value: '', textContent: '', hidden: false, disabled: false, checked: false, title: '', style: {}, dataset: {}, isConnected: true,
    childElementCount: 0, options: [], focus() {}, contains: () => false, texts: {},
    // The slots untrustedTexts fills, found in its markup as a browser finds them; anything else, none.
    querySelectorAll: (sel: string) => {
      const prefix = /^\[data-text-slot\^="([^"]*)"\]$/.exec(sel)?.[1];
      if (prefix === undefined) return [];
      return [...inner.matchAll(/<(\w+)[^>]*\bdata-text-slot="([^"]*)"/g)].filter((m) => m[2]!.startsWith(prefix)).map((m) => ({
        localName: m[1], dataset: { textSlot: m[2] },
        get textContent() { return el.texts[m[2]!] ?? ''; }, set textContent(v: string) { el.texts[m[2]!] = v; },
      }));
    },
    get innerHTML() { return inner; },
    set innerHTML(v: string) {
      inner = String(v); // as a browser's does: html`…` is a String object (web/app/core.js)
      el.texts = {};
      // A <select>'s options are what it holds, and its value follows its selected option, as a browser's does.
      const options = [...v.matchAll(/<option value="([^"]*)"([^>]*)>/g)];
      el.options = options.map((o) => ({ value: o[1]!, defaultSelected: /selected/.test(o[2]!) }));
      if (options.length) el.value = (options.find((o) => /selected/.test(o[2]!)) ?? options[0]!)[1]!;
    },
  };
  return el;
}

const AGENTS = [
  { id: 'a1', name: 'Homework Helper', aiProfileId: 'p1', profileModels: ['claude-sonnet-5'], profileDefaultModel: 'claude-sonnet-5', state: 'RUNNING', runtimeRef: 'docker://x' },
  { id: 'a2', name: 'Soccer Schedule', aiProfileId: 'p1', profileModels: ['claude-sonnet-5'], profileDefaultModel: 'claude-sonnet-5', state: 'RUNNING', runtimeRef: 'docker://y' },
];
const PROFILES = [
  { id: 'p1', name: 'Anthropic API (household)', vendor: 'anthropic', model: 'claude-sonnet-5' },
  { id: 'p2', name: 'Second source', vendor: 'anthropic', model: 'claude-opus-5-5' },
];

type Init = { method?: string; body?: Record<string, unknown> };
type Call = Init & { url: string };
/** A gate: the request waits until the test opens it. */
function gate<T = unknown>() {
  let open!: (v: T) => void, fail!: (e: Error) => void;
  const p = new Promise<T>((res, rej) => { open = res; fail = rej; });
  return { p, open, fail };
}

/** The named page functions in a context of their own, with `extra` as its globals. */
function page(names: string[], extra: Record<string, unknown> = {}) {
  if (names.includes('faApply')) names = [...names, 'faApplySelection'];
  const nodes = new Map<string, El>();
  // A dialog the test gives as a global is the one $() finds: in a browser an element's id is a property of window too.
  const $ = (id: string): El => { if (/Dlg$/.test(id) && Object.hasOwn(c, id)) return c[id]; if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id)!; };
  const calls: Call[] = [];
  const closed: string[] = [];
  const noop = () => {};
  const c = vm.createContext({
    faRenderAction: () => {}, $, console, Intl, encodeURIComponent, Math, Date, Promise, String, JSON,
    agents: AGENTS.map((a) => ({ ...a })), profiles: PROFILES, agentClasses: [], appConfig: { authMode: 'accounts' },
    api: async (url: string, init?: { method?: string; body?: Record<string, unknown> }) => { calls.push({ url, ...init }); return {}; },
    confirm: () => true, prompt: () => '', toast: noop, refresh: async () => {},
    // The page's own dialog (askConfirm, askText: HB-1626), answered as the browser's box was, by this page's confirm and prompt.
    askConfirm: async (text: string) => c.confirm(text), askText: async (text: string, o?: { value?: string }) => c.prompt(text, o?.value ?? ''),
    editDlg: { open: false, close: () => closed.push('edit') }, v2AgentDlg: { open: false }, v2AgentId: null, editParamsFills: 0, inviteDlg: { open: false, showModal() { this.open = true; } }, proposalsDlg: { showModal: noop },
    peersLoadedFor: null, peersCurrent: null, peerCandidates: [], sharePeopleFor: null, // what the shared buttons' locks ask (SHEET_BUTTONS)
    ...markup, esc: (v: unknown) => String(v ?? ''), jsq: (v: unknown) => String(v ?? ''), onAction, ago: () => 'just now',
    sourceOptionLabel: (p: { name: string }) => p.name, localClashWarning: () => '', confirmRebuild: () => true,
    showEditTab: noop, populateImagePicker: async () => {}, embedModeText: () => '', renderSetupValues: noop, renderBotWho: noop,
    renderEditMembers: async () => {}, renderParamList: noop, renderDataList: noop, renderEnvList: noop, renderClassList: noop,
    v2ChannelKinds: () => ['telegram'], location: { origin: 'https://hatchabot.example' }, navigator: {}, document: { querySelectorAll: () => [] },
    editLoaded: null, editReverting: new Set(), EDIT_REVERTING: 'Reverting…',
    v2SheetSaving: () => noop, v2SheetBaseline: noop, V2_SHEET_FORMS: [], sheetReads: new Map(), // the sheet's record of unsaved edits (HB-0475): not what these check
    onRepoPublic: noop, onParamTypeChange: noop, v2CtlDrawn: () => '',
    inviteOpening: null, proposalsMasterId: null,
    sharingReads: new WeakMap(), pagePerson: 'synthetic-owner', pagePersonAway: false, pageSignedOut: false,
    spendRange: 'week', spendAgents: [], spendChartHTML: (d: unknown) => JSON.stringify(d),
    latest: pageLatest(), // the page's newest-answer turns (web/app/core.js, HB-1624)
    ...extra,
  });
  // Whose forms an answer is drawn in, and where it is said: the page's own helpers (forAgent, agentPrefix, and the saves, reads and fills
  // built on it), and the forms' shared buttons, held by a press and given back to its own agent's forms (HB-1484).
  for (const n of ['agentPrefix', 'forAgent', 'sheetSave', 'sheetRead', 'sheetFill', 'sheetPress', 'sheetButton', 'sourceAsSaved', 'endInviteOpening', 'inviteCurrent', 'sharingRead', 'sharingPage', 'withBusy', ...names]) vm.runInContext(source(n), c);
  for (const n of ['MODEL_WAITS_ON_SOURCE', 'SHEET_BUTTONS', 'SHEET_HINTS', 'HANDLE_LINK', 'HANDLE_MAX']) vm.runInContext(constant(n), c);
  vm.runInContext("const v2Find = id => agents.find(a => a.id === id); const v2Mine = a => !a.role || a.role === 'owner';", c);
  c.AbortController = AbortController;
  vm.runInContext(js.match(/^class AgentSheetSession \{[\s\S]*?^\}/m)![0], c);
  c.openPane = (id: string, tab = 'personality') => {
    c.sheetSession?.dispose();
    c.testRoot = { querySelector: (selector: string) => $(selector.slice(1)), closest: () => c.v2AgentDlg.open, remove() {} };
    c.sheetSession = vm.runInContext('new AgentSheetSession(testId, testRoot)', Object.assign(c, { testId: id }));
    Object.assign(c.sheetSession, { tab, owner: true, drafts: {} });
    return c.sheetSession;
  };
  c.openPane('a1');
  for (const key of ['editParams', 'editParamsSaved', 'editParamsFills', 'editData', 'editLoaded', 'peerCandidates', 'peersLoadedFor', 'peersCurrent', 'sharePeopleFor']) {
    c.sheetSession[key] = c[key];
    Object.defineProperty(c, key, { configurable: true, get: () => c.sheetSession[key], set: value => { c.sheetSession[key] = value; } });
  }
  return { c: c as Record<string, any>, $, calls, closed };
}

/** The agents-it-can-ask section's own functions (HB-1582): Apply, its drawing and its rebuild offer. */
const PEER_FNS = ['loadPeers', 'savePeers', 'removePeer', 'peerSend', 'drawPeers', 'pickPeer', 'peerButtons', 'peerTickWords', 'peerRebuilds'];
/** A PUT's answer: a1's list with a2 in it, and a1 to be rebuilt. Agents are the invented household's. */
const LINKED = {
  candidates: [{ id: 'a2', name: 'Soccer Schedule', granted: true, allowActions: false, asksBack: false, asleep: false, stopped: false }],
  needRebuild: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING' }],
};
/** The section's functions in a page of their own, a1's list read (`peersLoadedFor`), with `extra` as its globals. */
function peerPage(extra: Record<string, unknown> = {}) {
  return page(PEER_FNS, { peersLoadedFor: 'a1', ...extra });
}
/** a1's list read (its sharing read current), a2 picked in the add row, both ticks off and Apply on. */
function peerPicked(peers: ReturnType<typeof page>) {
  peers.c.peersLoadedFor = 'a1';
  peers.c.peerCandidates = LINKED.candidates.map((c) => ({ ...c, granted: false }));
  peers.c.peersCurrent = peers.c.sharingRead(peers.$('agentPeerList'), 'a1');
  peers.$('peerPick').value = 'a2'; peers.$('peerActs').checked = false; peers.$('peerAsksBack').checked = false; peers.$('peerApplyBtn').disabled = false;
}

describe('the AI tab: one press acts on the agent it was pressed for (audit #047, #050)', () => {
  it("Use this: A's source saved, A rebuilt with A's checkpoint box, though B's sheet opened meanwhile", async () => {
    const { c, $, calls, closed } = page(['switchProfile'], { renderModelPickerForAgent: () => {} });
    $('editProfile').value = 'p2'; $('editCheckpoint').checked = true;
    const saved = gate();
    c.api = async (url: string, init: Init) => { calls.push({ url, ...init }); return init.method === 'PATCH' ? saved.p : {}; };
    const pending = c.switchProfile();
    // A's sheet closed, B's AI tab opened, its box unticked — before A's answer.
    while (!calls.length) await Promise.resolve();
    c.openPane('a2'); $('editCheckpoint').checked = false;
    saved.open({}); await pending;
    expect(calls.map((x) => [x.method, x.url])).toEqual([['PATCH', '/v1/agents/a1']]);
    expect(closed).toEqual([]); // B's sheet stays open
  });

  it("the image pin rebuilds its original agent; a peer grant answered in another agent view offers its own agent's rebuild, by its name (HB-1486)", async () => {
    const pin = page(['saveImagePin']);
    pin.$('editImage').value = 'hatchabot-runtime:candidate';
    const saved = gate();
    pin.c.api = async (url: string, init: Init) => { pin.calls.push({ url, ...init }); return init.method === 'PATCH' ? saved.p : {}; };
    const p1 = pin.c.saveImagePin(); pin.c.openPane('a2'); saved.open({}); await p1;
    expect(pin.calls.map((x) => x.url)).toEqual(['/v1/agents/a1']);

    const toasts: string[] = [], asked: string[] = [];
    const peers = peerPage({ toast: (t: string) => toasts.push(t) });
    peers.c.confirm = (q: string) => { asked.push(q); return true; };
    let put = gate();
    peers.c.api = async (url: string, init: Init) => { peers.calls.push({ url, ...init }); return init.method === 'PUT' ? put.p : {}; };
    peerPicked(peers);
    const p2 = peers.c.savePeers(); peers.c.openPane('a2'); put.open(LINKED); await p2;
    expect(peers.calls.map(x => [x.method, x.url])).toEqual([['PUT', '/v1/agents/a1/peers/a2']]);
    expect(peers.calls[0]!.body).toEqual({ allowActions: false, asksBack: false });
    expect([asked, toasts]).toEqual([[], []]);
    expect(peers.closed).toEqual([]); // B's sheet stays open
    expect(peers.$('agentPeerList').innerHTML).toBe(''); // and A's list is not drawn in B's forms
    peers.c.openPane('a1');
    peerPicked(peers);
    await peers.c.savePeers();
    expect(asked).toHaveLength(1);
    expect(peers.calls.at(-1)!.url).toBe('/v1/agents/a1/rebuild');
    expect(peers.$('agentPeerList').innerHTML).toMatch(/<b>Soccer Schedule<\/b>.*Answers questions only · one way/s); // on A's own forms: drawn from the answer
    // The session ended before the answer: nothing asked, said or sent after the save.
    put = gate(); peerPicked(peers);
    const sent = peers.calls.length, said = toasts.length;
    const p3 = peers.c.savePeers(); peers.c.pageSignedOut = true; put.open(LINKED); await p3;
    expect([peers.calls.slice(sent).map((x) => x.method), asked.length, toasts.length]).toEqual([['PUT'], 1, said]);
  });

  it('a late peer save: no rebuild offered for an agent deleted or no longer theirs, and nothing said once the rebuild answers to another person (HB-1486 review)', async () => {
    const toasts: string[] = [], asked: string[] = [];
    const peers = peerPage({ toast: (t: string) => toasts.push(t) });
    peers.c.confirm = (q: string) => { asked.push(q); return true; };
    let put = gate(), rebuild = gate();
    peers.c.api = async (url: string, init: Init) => { peers.calls.push({ url, ...init }); return init.method === 'PUT' ? put.p : rebuild.p; };
    const press = async (meanwhile: () => void, answer = () => put.open(LINKED)) => {
      put = gate(); rebuild = gate();
      peerPicked(peers);
      const from = peers.calls.length;
      const pressed = peers.c.savePeers(); meanwhile(); answer(); await pressed;
      return peers.calls.slice(from).map((x) => `${x.method} ${x.url}`);
    };
    const saved = "Saved: Soccer Schedule answers Homework Helper's questions, one way.";
    // No longer theirs (now shared with them as a member) while it saved: saved, no rebuild offered.
    expect(await press(() => { peers.c.openPane('a2'); peers.c.agents[0].role = 'member'; })).toEqual(['PUT /v1/agents/a1/peers/a2']);
    expect([asked, toasts]).toEqual([[], []]);
    // Deleted meanwhile: the same, by no name.
    peers.c.openPane('a1'); delete peers.c.agents[0].role;
    expect(await press(() => { peers.c.openPane('a2'); peers.c.agents = peers.c.agents.slice(1); })).toEqual(['PUT /v1/agents/a1/peers/a2']);
    expect([asked, toasts]).toEqual([[], []]);
    // Its rebuild answered after the session ended: rebuilt as asked, then nothing said and nothing closed.
    peers.c.openPane('a1'); peers.c.agents = AGENTS.map((a) => ({ ...a }));
    const said = toasts.length;
    expect(await press(() => {}, () => { put.open(LINKED); setTimeout(() => { peers.c.pageSignedOut = true; rebuild.open({}); }, 0); }))
      .toEqual(['PUT /v1/agents/a1/peers/a2', 'POST /v1/agents/a1/rebuild']);
    expect([asked.length, toasts.length, peers.closed]).toEqual([1, said, []]);
  });

  it('a link both ways offers both agents\' rebuilds by name; a sleeping one is said to take it at its next start (HB-1582)', async () => {
    const toasts: string[] = [], asked: string[] = [];
    const peers = peerPage({ toast: (t: string) => toasts.push(t) });
    peers.c.confirm = (q: string) => { asked.push(q); return true; };
    const note = 'Soccer Schedule is asleep. A sleeping agent wakes for a message as it was; it takes this change at its next Start or Rebuild, and its card says its peers changed.';
    const both = { candidates: LINKED.candidates.map((c) => ({ ...c, asksBack: true })), note,
      needRebuild: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING' }, { id: 'a2', name: 'Soccer Schedule', state: 'STOPPED' }] };
    peers.c.api = async (url: string, init: Init) => {
      peers.calls.push({ url, ...init });
      return init.method === 'PUT' ? both : url === '/v1/agents/a2/rebuild' ? { rebuilding: false, atNextStart: true } : { rebuilding: true };
    };
    peerPicked(peers);
    peers.$('peerAsksBack').checked = true;
    await peers.c.savePeers();
    expect(peers.calls.map((x) => [x.method, x.url, x.body])).toEqual([
      ['PUT', '/v1/agents/a1/peers/a2', { allowActions: false, asksBack: true }],
      ['POST', '/v1/agents/a1/rebuild', { stoppedWaits: true }], ['POST', '/v1/agents/a2/rebuild', { stoppedWaits: true }]]);
    expect(asked).toEqual([expect.stringMatching(new RegExp(`^Saved: Soccer Schedule answers Homework Helper's questions, and can ask Homework Helper too\\.\\n\\nRebuild "Homework Helper" and "Soccer Schedule" now so both take the change\\?[^]*\\n\\n${regexpEscape(note)}$`))]);
    expect(toasts).toEqual(['Homework Helper: Rebuilding Homework Helper… Soccer Schedule is not running, so it stays that way and takes the change at its next start.']);
    expect(peers.$('agentPeerList').innerHTML).toMatch(/both ways: it can ask Homework Helper too/);
  });

  it('a rebuild refused for one agent is said under its name; the others are still rebuilt, the agents read again and the dialog closed (HB-1582 review)', async () => {
    const toasts: string[] = [];
    const peers = peerPage({ toast: (t: string) => toasts.push(t) });
    let refreshed = 0;
    peers.c.refresh = async () => { refreshed++; };
    const both = { candidates: LINKED.candidates.map((c) => ({ ...c, asksBack: true })),
      needRebuild: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING' }, { id: 'a2', name: 'Soccer Schedule', state: 'RUNNING' }] };
    peers.c.api = async (url: string, init: Init) => {
      peers.calls.push({ url, ...init });
      if (init.method === 'PUT') return both;
      if (url === '/v1/agents/a1/rebuild') throw Object.assign(new Error('Another operation is already running on this agent.'), { status: 409 });
      return { rebuilding: true };
    };
    peerPicked(peers);
    peers.$('peerAsksBack').checked = true;
    await peers.c.savePeers();
    // Was: the first refusal ended it, said by no name; Soccer Schedule never rebuilt, nothing read again, the dialog left open.
    expect(peers.calls.map((x) => `${x.method} ${x.url}`)).toEqual(['PUT /v1/agents/a1/peers/a2', 'POST /v1/agents/a1/rebuild', 'POST /v1/agents/a2/rebuild']);
    expect(toasts).toEqual(['Homework Helper: Rebuilding Soccer Schedule… Homework Helper was not rebuilt now: another operation is already running on it. If its card still says peer changes need a rebuild once that ends, rebuild it.']);
    expect([refreshed, peers.closed]).toEqual([1, []]);
  });

  it('an agent that cannot be rebuilt now (failed) is not offered one: said to take the change at its next rebuild or start (HB-1582 review)', async () => {
    const toasts: string[] = [], asked: string[] = [];
    const peers = peerPage({ toast: (t: string) => toasts.push(t) });
    peers.c.confirm = (q: string) => { asked.push(q); return true; };
    const both = { candidates: LINKED.candidates.map((c) => ({ ...c, asksBack: true })),
      needRebuild: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING' }, { id: 'a2', name: 'Soccer Schedule', state: 'FAILED' }] };
    peers.c.api = async (url: string, init: Init) => { peers.calls.push({ url, ...init }); return init.method === 'PUT' ? both : { rebuilding: true }; };
    peerPicked(peers);
    peers.$('peerAsksBack').checked = true;
    await peers.c.savePeers();
    // Was: offered, and refused ("Cannot rebuild while FAILED"), which ended the rest.
    expect(peers.calls.map((x) => `${x.method} ${x.url}`)).toEqual(['PUT /v1/agents/a1/peers/a2', 'POST /v1/agents/a1/rebuild']);
    expect(asked).toEqual([expect.stringMatching(/\n\nRebuild "Homework Helper" now so it takes the change\?[^]*\n\nSoccer Schedule \(failed\) takes the change at its next rebuild or start\.$/)]);
    expect(toasts).toEqual(['Homework Helper: Rebuilding Homework Helper… Soccer Schedule (failed) takes the change at its next rebuild or start.']);
    // Only that one, and none offered: said with the save.
    toasts.length = 0; asked.length = 0;
    both.needRebuild = [{ id: 'a2', name: 'Soccer Schedule', state: 'FAILED' }];
    peerPicked(peers);
    await peers.c.savePeers();
    expect([asked, toasts]).toEqual([[], ["Homework Helper: Saved: Soccer Schedule answers Homework Helper's questions, one way. Soccer Schedule (failed) takes the change at its next rebuild or start."]]);
  });

  it('while a change to the list is out, Apply and every × are off and a second press sends nothing; on again once it answered (HB-1582 review)', async () => {
    const peers = peerPage();
    const xs = [{ disabled: false }, { disabled: false }];
    peers.$('agentPeerList').querySelectorAll = () => xs;
    let del = gate();
    peers.c.api = async (url: string, init: Init) => { peers.calls.push({ url, ...init }); return init.method === 'DELETE' ? del.p : {}; };
    peerPicked(peers);
    peers.c.peersLoadedFor = 'a1';
  peers.c.peerCandidates = LINKED.candidates;
    const first = peers.c.removePeer('a2', 'Soccer Schedule');
    // Sent once its question is answered (the page's own dialog, HB-1626, which takes the taps meanwhile).
    for (let i = 0; i < 20 && !peers.calls.length; i++) await Promise.resolve();
    // Was: nothing held, so a second × (a double tap) sent a second DELETE, and both offered the same rebuilds.
    expect([peers.$('peerApplyBtn').disabled, xs.map((x) => x.disabled)]).toEqual([true, [true, true]]);
    await peers.c.removePeer('a2', 'Soccer Schedule');
    peers.$('peerPick').value = 'a2';
    await peers.c.savePeers();
    expect(peers.calls.map((x) => `${x.method} ${x.url}`)).toEqual(['DELETE /v1/agents/a1/peers/a2']);
    del.open({ candidates: [], needRebuild: [] }); await first;
    expect([peers.$('peerApplyBtn').disabled, xs.map((x) => x.disabled)]).toEqual([false, [false, false]]);
    // Its answer under another agent's forms: their Apply and ×s left as that agent has them.
    del = gate();
    const second = peers.c.removePeer('a2', 'Soccer Schedule');
    for (let i = 0; i < 20 && peers.calls.length < 2; i++) await Promise.resolve();
    peers.c.openPane('a2'); peers.c.sheetButton('peerApplyBtn', 'a2');
    xs.forEach((x) => { x.disabled = false; });
    del.open({ candidates: [], needRebuild: [] }); await second;
    expect(xs.map((x) => x.disabled)).toEqual([false, false]);
  });

  it('two changes on two agents\' sheets each offer the rebuilds their own answer names, at once; one already running is said by name, with what to do (HB-1582 review)', async () => {
    const toasts: string[] = [], asked: string[] = [];
    const peers = peerPage({ toast: (t: string) => toasts.push(t) });
    peers.c.agents.push({ id: 'a3', name: 'Meal Planner', state: 'RUNNING' });
    peers.c.confirm = (q: string) => { asked.push(q); return true; };
    const put1 = gate(), put2 = gate();
    let rebuilding = new Set<string>();
    peers.c.api = async (url: string, init: Init) => {
      peers.calls.push({ url, ...init });
      if (url === '/v1/agents/a1/peers/a2') return put1.p;
      if (url === '/v1/agents/a2/peers/a3') return put2.p;
      const id = /\/v1\/agents\/([^/]+)\/rebuild$/.exec(url)?.[1] ?? '';
      if (rebuilding.has(id)) throw Object.assign(new Error('Another operation is already running on this agent.'), { status: 409 });
      rebuilding.add(id);
      return { rebuilding: true };
    };
    // Homework Helper ↔ Soccer Schedule both ways, out; then Soccer Schedule's sheet: Meal Planner, one way, out too.
    peerPicked(peers); peers.$('peerAsksBack').checked = true;
    const p1 = peers.c.savePeers();
    peers.c.openPane('a2'); peers.c.peersLoadedFor = 'a2'; peers.c.peersCurrent = peers.c.sharingRead(peers.$('agentPeerList'), 'a2');
    peers.c.peerCandidates = [{ id: 'a3', name: 'Meal Planner', granted: false, allowActions: false, asksBack: false, asksBackActs: false, asleep: false, stopped: false, failed: false }];
    peers.$('peerPick').value = 'a3'; peers.$('peerAsksBack').checked = false; peers.$('peerApplyBtn').disabled = false;
    const p2 = peers.c.savePeers();
    put1.open({ candidates: [], needRebuild: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING' }, { id: 'a2', name: 'Soccer Schedule', state: 'RUNNING' }] });
    await p1;
    expect([asked, toasts]).toEqual([[], []]);
    rebuilding.add('a2');
    put2.open({ candidates: [], needRebuild: [{ id: 'a2', name: 'Soccer Schedule', state: 'RUNNING' }] });
    await p2;
    expect(peers.calls.map(x => x.url)).toEqual(['/v1/agents/a1/peers/a2', '/v1/agents/a2/peers/a3', '/v1/agents/a2/rebuild']);
    expect(asked[0]).toContain('Rebuild "Soccer Schedule"');
    expect(toasts[0]).toContain('another operation is already running');
    // Any other refusal keeps its own words.
    rebuilding = new Set(); toasts.length = 0;
    peers.c.api = async (url: string, init: Init) => {
      peers.calls.push({ url, ...init });
      if (init.method === 'PUT') return { candidates: [], needRebuild: [{ id: 'a2', name: 'Soccer Schedule', state: 'RUNNING' }] };
      throw Object.assign(new Error('Cannot rebuild while PROVISIONING'), { status: 409 });
    };
    peers.c.peerCandidates = [{ id: 'a3', name: 'Meal Planner', granted: false, allowActions: false, asksBack: false, asksBackActs: false, asleep: false, stopped: false, failed: false }];
    peers.$('peerPick').value = 'a3'; peers.$('peerApplyBtn').disabled = false;
    await peers.c.savePeers();
    expect(toasts).toEqual(['Soccer Schedule: Soccer Schedule was not rebuilt: Cannot rebuild while PROVISIONING.']);
  });

  it('acting the other way is shown, named in the × confirm, and asked about before Apply takes its asking away (HB-1582 review)', async () => {
    const asked: string[] = [];
    const peers = peerPage();
    peers.c.confirm = (q: string) => { asked.push(q); return false; };
    const soc = { ...LINKED.candidates[0]!, asksBack: true, asksBackActs: true, failed: false };
    peers.c.peersCurrent = peers.c.sharingRead(peers.$('agentPeerList'), 'a1');
    peers.c.drawPeers('a1', [soc]);
    // Was: "both ways: it can ask Homework Helper too", and nothing of its acting.
    expect(peers.$('agentPeerList').innerHTML).toMatch(/Answers questions only · both ways: it can ask Homework Helper too, and have Homework Helper act on what it asks/);
    peers.$('peerPick').value = 'a2';
    peers.c.pickPeer();
    expect([peers.$('peerAsksBack').checked, peers.$('peerAsksBackWords').textContent])
      .toEqual([true, "Soccer Schedule can ask Homework Helper too, and have Homework Helper act on what it asks (set on Soccer Schedule's own sheet)."]);
    await peers.c.removePeer('a2', 'Soccer Schedule');
    expect(asked.at(-1)).toBe('Remove the link between "Homework Helper" and "Soccer Schedule"?\n\nHomework Helper stops asking Soccer Schedule; Soccer Schedule stops asking Homework Helper, and having it act.');
    // Unticked and applied: asked first, and turned down, nothing sent; taken, sent.
    peers.$('peerAsksBack').checked = false; peers.$('peerApplyBtn').disabled = false;
    await peers.c.savePeers();
    expect(asked.at(-1)).toBe('"Soccer Schedule" will no longer ask "Homework Helper", nor have it act on what it asks (set on Soccer Schedule\'s own sheet).\n\nContinue?');
    expect(peers.calls).toEqual([]);
    peers.c.confirm = (q: string) => { asked.push(q); return true; };
    await peers.c.savePeers();
    expect(peers.calls.map((x) => [x.method, x.url, x.body])).toEqual([['PUT', '/v1/agents/a1/peers/a2', { allowActions: false, asksBack: false }]]);
    // Ticked, or with no acting the other way: nothing more asked.
    const n = asked.length, sent = peers.calls.length;
    peers.c.peerCandidates = [soc]; peers.$('peerPick').value = 'a2'; peers.$('peerAsksBack').checked = true;
    await peers.c.savePeers();
    peers.c.peerCandidates = [{ ...soc, asksBackActs: false }]; peers.$('peerPick').value = 'a2'; peers.$('peerAsksBack').checked = false;
    await peers.c.savePeers();
    expect([asked.length, peers.calls.slice(sent).map((x) => x.body)]).toEqual([n, [{ allowActions: false, asksBack: true }, { allowActions: false, asksBack: false }]]);
  });

  it('a failed Apply or × reads the list again, as it is now, unless another agent\'s sheet or another person\'s page is up by then (HB-1582 review)', async () => {
    const toasts: string[] = [];
    const peers = peerPage({ toast: (t: string) => toasts.push(t) });
    // Saved, and its call token failed after: the answer is an error, and the link is there.
    const saved = { peers: [], candidates: LINKED.candidates.map((c) => ({ ...c, failed: false, asksBackActs: false })) };
    let put = gate();
    peers.c.api = async (url: string, init: Init = {}) => { peers.calls.push({ url, ...init }); return init.method === 'PUT' || init.method === 'DELETE' ? put.p : saved; };
    const press = async (meanwhile: () => void, fn = () => peers.c.savePeers()) => {
      put = gate(); peerPicked(peers);
      const from = peers.calls.length, pressed = fn();
      meanwhile(); put.fail(Object.assign(new Error('Could not make a call token.'), { status: 500 })); await pressed;
      return peers.calls.slice(from).map((x) => `${x.method ?? 'GET'} ${x.url}`);
    };
    // Was: the error only; the list still showed the link missing.
    expect(await press(() => {})).toEqual(['PUT /v1/agents/a1/peers/a2', 'GET /v1/agents/a1/peers']);
    expect([toasts.at(-1), peers.$('agentPeerList').innerHTML]).toEqual(['Homework Helper: Could not make a call token.', expect.stringMatching(/<b>Soccer Schedule<\/b>/)]);
    peers.c.peerCandidates = saved.candidates;
    expect(await press(() => {}, () => peers.c.removePeer('a2', 'Soccer Schedule'))).toEqual(['DELETE /v1/agents/a1/peers/a2', 'GET /v1/agents/a1/peers']);
    // Another agent's sheet up by then, or the page signed out: nothing read.
    expect(await press(() => { peers.c.openPane('a2'); })).toEqual(['PUT /v1/agents/a1/peers/a2']);
    peers.c.openPane('a1');
    expect(await press(() => { peers.c.pageSignedOut = true; })).toEqual(['PUT /v1/agents/a1/peers/a2']);
  });

  it('the pick and the list say a failed agent answers once it runs again, apart from a stopped one, while sorting alphabetically (HB-1582 review)', () => {
    const peers = peerPage();
    const agent = (id: string, name: string, o: Record<string, boolean> = {}) =>
      ({ id, name, granted: false, allowActions: false, asksBack: false, asleep: false, stopped: false, failed: false, ...o });
    peers.c.drawPeers('a1', [agent('a5', 'Budget Tracker', { failed: true, granted: true }), agent('a4', 'Meal Planner', { stopped: true }),
      agent('a3', 'Garden Planner', { asleep: true }), agent('a2', 'Soccer Schedule')]);
    expect(peers.$('peerPick').options.map((o) => o.value)).toEqual(['', 'a5', 'a3', 'a4', 'a2']);
    expect(peers.$('peerPick').innerHTML).toMatch(/>Meal Planner \(stopped: answers once started\)</);
    expect(peers.$('peerPick').innerHTML).toMatch(/>Budget Tracker \(failed: answers once it runs again\) — in the list</);
    expect(peers.$('agentPeerList').innerHTML).toMatch(/Answers questions only · one way · failed: answers once it runs again/);
  });

  it('a Gmail test, a removal and a bot token answered once the page is not its person\'s: nothing said, nothing shown (HB-1486 review)', async () => {
    const ends: Array<[string, (c: Record<string, any>) => void]> = [
      ['signed out', (c) => { c.pageSignedOut = true; }],
      ['another person', (c) => { c.pagePerson = 'synthetic-other'; }],
      ['away', (c) => { c.pagePersonAway = true; }],
      ['sharing put away', (c) => { c.latest('sharing'); }],
    ];
    for (const [end, change] of ends) {
      for (const fails of [false, true]) {
        const toasts: string[] = [];
        const { c, $, calls } = page(['testAgentGmail', 'kick', 'showBotToken'], { toast: (t: string) => toasts.push(t), pairTick: 1, copyText: async () => true });
        let answer = gate();
        c.api = async (url: string, init?: Init) => { calls.push({ url, ...init }); return answer.p; };
        const run = async (press: () => Promise<void>, body: unknown) => {
          answer = gate();
          const pressed = press(); change(c);
          if (fails) answer.fail(new Error('Refused, made up.')); else answer.open(body);
          await pressed;
          c.pageSignedOut = false; c.pagePerson = 'synthetic-owner'; c.pagePersonAway = false;
        };
        const btn = element();
        await run(() => c.testAgentGmail(btn, 'family@example.com', 0), { ok: true, detail: 'Inbox read.' });
        await run(() => c.kick('a1', 'u-made-up', 'Sam Example'), {});
        await run(() => c.showBotToken(), { botToken: 'made-up-bot-token', pooled: true });
        const what = `${end}, ${fails ? 'refused' : 'answered'}`;
        expect(calls.map((x) => x.url), what).toEqual(['/v1/agents/a1/connections/family%40example.com/test', '/v1/agents/a1/members/u-made-up', '/v1/agents/a1/bot-token']);
        expect(toasts, what).toEqual([]);
        expect([$('connGmailOut0').textContent, $('editBotToken').value, $('editErr').textContent], what).toEqual(['Testing…', '', '']);
        expect(c.pairTick, what).toBe(1);
      }
    }
    // The same presses with the page still its person's, under another agent's sheet: said with the agent's name.
    const toasts: string[] = [];
    const { c } = page(['testAgentGmail', 'kick', 'showBotToken'], { toast: (t: string) => toasts.push(t), pairTick: 1, copyText: async () => true });
    let answer = gate();
    let started = gate();
    c.api = async () => { started.open(true); return answer.p; };
    for (const press of [() => c.testAgentGmail(element(), 'family@example.com', 0), () => c.kick('a1', 'u-made-up', 'Sam Example'), () => c.showBotToken()]) {
      answer = gate(); started = gate(); c.openPane('a1');
      const pressed = press(); await started.p; c.openPane('a2'); answer.fail(new Error('Refused, made up.')); await pressed;
    }
    expect(toasts).toEqual([]);
  });

  it('a refreshed class model updates the saved baseline and keeps a separately edited model', () => {
    const { c, $ } = page(['prepareEdit', 'reconcileAiPicker', 'v2KeepsChoice', 'renderModelPicker', 'renderModelPickerForAgent', 'renderModelPickerForProfile', 'onEditProfileChange']);
    c.openPane('a1');
    c.v2SheetBaseline = (...ids: string[]) => {
      for (const id of ids) c.sheetSession.baselines.set($(id), $(id).value);
    };
    const agent = c.agents[0];
    agent.profileModels = ['initial', 'from-class', 'my-choice'];
    agent.modelOverride = 'initial';
    c.prepareEdit('a1', agent.name, 'ai');
    agent.modelOverride = 'from-class';
    c.reconcileAiPicker(agent);
    expect($('editModel').value).toBe('from-class');
    $('editModel').value = 'my-choice';
    agent.modelOverride = 'initial';
    c.reconcileAiPicker(agent);
    expect($('editModel').value).toBe('my-choice');
    expect(c.sheetSession.baselines.get($('editModel'))).toBe('initial');
  });

  it("a source picked and not applied leaves the model button usable on the next agent's sheet", () => {
    const { c, $ } = page(['prepareEdit', 'reconcileAiPicker', 'v2KeepsChoice', 'renderModelPicker', 'renderModelPickerForAgent', 'renderModelPickerForProfile', 'onEditProfileChange']);
    c.openPane('a1'); c.prepareEdit('a1', 'Homework Helper', 'ai');
    $('editProfile').value = 'p2'; c.onEditProfileChange();
    expect($('modelBtn').disabled).toBe(true); // A: a source chosen, not applied yet
    c.openPane('a2'); c.prepareEdit('a2', 'Soccer Schedule', 'ai');
    expect($('editProfile').value).toBe('p1');
    expect($('modelBtn').disabled).toBe(false);
    expect($('modelBtn').title).toBe('');
  });

  it("A's model switch answered after B's source was changed and not applied: B's model button still waits on Use this (HB-1484)", async () => {
    const { c, $ } = page(['prepareEdit', 'reconcileAiPicker', 'v2KeepsChoice', 'renderModelPicker', 'renderModelPickerForAgent', 'renderModelPickerForProfile', 'onEditProfileChange', 'switchModel']);
    c.openPane('a1'); c.prepareEdit('a1', 'Homework Helper', 'ai');
    const answered = gate();
    c.api = async () => answered.p;
    const pending = c.switchModel();
    expect($('modelBtn').disabled).toBe(true); // A's Use this is out
    c.openPane('a2'); c.prepareEdit('a2', 'Soccer Schedule', 'ai');
    expect($('modelBtn').disabled).toBe(false); // B's own: nothing of B's is out
    $('editProfile').value = 'p2'; c.onEditProfileChange();
    answered.open({ live: true, model: 'claude-sonnet-5' }); await pending;
    expect([$('modelBtn').disabled, $('modelBtn').title]).toEqual([true, 'Apply the source change first (Use this, above), then pick a model.']);
    $('editProfile').value = 'p1'; c.onEditProfileChange(); // back on its own source
    expect([$('modelBtn').disabled, $('modelBtn').title]).toEqual([false, '']);
  });

  it("Use this for p2, then p3 picked while it saved: after the answer the model button still waits on Use this, with p3's models (HB-1484)", async () => {
    const third = { id: 'p3', name: 'Third source', vendor: 'anthropic', model: 'claude-haiku-5', models: [] };
    const { c, $ } = page(['prepareEdit', 'reconcileAiPicker', 'v2KeepsChoice', 'renderModelPicker', 'renderModelPickerForAgent', 'renderModelPickerForProfile', 'onEditProfileChange', 'switchProfile'],
      { profiles: [...PROFILES, third] });
    c.openPane('a1'); c.prepareEdit('a1', 'Homework Helper', 'ai');
    $('editProfile').value = 'p2'; c.onEditProfileChange();
    const saved = gate();
    c.api = async (_url: string, init: Init) => init.method === 'PATCH' ? saved.p : {};
    let asked = 0; c.confirm = () => ++asked === 1; // Use this: yes; rebuild now: no, so the sheet stays open
    c.refresh = async () => { Object.assign(c.agents.find((a: { id: string }) => a.id === 'a1'), { aiProfileId: 'p2', profileModels: ['claude-opus-5-5'], profileDefaultModel: 'claude-opus-5-5' }); };
    const pending = c.switchProfile();
    $('editProfile').value = 'p3'; c.onEditProfileChange();
    saved.open({}); await pending;
    expect([$('modelBtn').disabled, $('modelBtn').title]).toEqual([true, 'Apply the source change first (Use this, above), then pick a model.']);
    expect($('editModel').innerHTML).toContain('claude-haiku-5'); // the source shown, not the one applied
    $('editProfile').value = 'p2'; c.onEditProfileChange(); // back on the source it now runs
    expect([$('modelBtn').disabled, $('modelBtn').title]).toEqual([false, '']);
    expect($('editModel').innerHTML).toContain('claude-opus-5-5');
  });

  it("Use this saved and the poll after it failed: the model button is on, with the new source's models, not waiting on the poll (HB-1484)", async () => {
    for (const answer of [
      { id: 'a1', aiProfileId: 'p2', profileModels: ['claude-opus-5-5'], profileDefaultModel: 'claude-opus-5-5' }, // the agent as saved
      {}, // an answer without it: what was sent
    ]) {
      const { c, $ } = page(['prepareEdit', 'reconcileAiPicker', 'v2KeepsChoice', 'renderModelPicker', 'renderModelPickerForAgent', 'renderModelPickerForProfile', 'onEditProfileChange', 'switchProfile']);
      c.openPane('a1'); c.prepareEdit('a1', 'Homework Helper', 'ai');
      $('editProfile').value = 'p2'; c.onEditProfileChange();
      c.api = async (_url: string, init: Init) => init.method === 'PATCH' ? answer : {};
      let asked = 0; c.confirm = () => ++asked === 1; // Use this: yes; rebuild now: no, so the sheet stays open
      c.refresh = async () => {}; // the poll failed: the page's list is as it was
      await c.switchProfile();
      expect([$('modelBtn').disabled, $('modelBtn').title], JSON.stringify(answer)).toEqual([false, '']);
      expect(c.agents[0].aiProfileId).toBe('p2');
      if ('profileModels' in answer) expect($('editModel').innerHTML).toContain('claude-opus-5-5 — default');
    }
  });

  it("an agent whose source the menu does not list: the menu's first is its own, as drawn, and another waits on Use this", () => {
    const { c, $ } = page(['prepareEdit', 'reconcileAiPicker', 'v2KeepsChoice', 'renderModelPicker', 'renderModelPickerForAgent', 'renderModelPickerForProfile', 'onEditProfileChange']);
    c.agents[0].aiProfileId = 'p-not-shared';
    c.openPane('a1'); c.prepareEdit('a1', 'Homework Helper', 'ai');
    expect([$('editProfile').value, $('modelBtn').disabled, $('modelBtn').title]).toEqual(['p1', false, '']);
    $('editProfile').value = 'p2'; c.onEditProfileChange();
    expect($('modelBtn').disabled).toBe(true);
    $('editProfile').value = 'p1'; c.onEditProfileChange();
    expect([$('modelBtn').disabled, $('modelBtn').title]).toEqual([false, '']);
  });
});

describe('Files: a read older than the last one lands nowhere (audit #048)', () => {
  it('SOUL.md, MEMORY.md, SOUL.md again: the first SOUL.md read, late, leaves the edit and Save alone', async () => {
    const { c, $, calls } = page(['loadEditFile', 'saveEditFile']);
    const reads: Array<ReturnType<typeof gate>> = [];
    c.api = (url: string, init?: Init) => {
      if (init?.method) { calls.push({ url, ...init }); return Promise.resolve({}); }
      const g = gate(); reads.push(g); return g.p;
    };
    $('editFile').value = 'SOUL.md'; const first = c.loadEditFile();
    $('editFile').value = 'MEMORY.md'; const memory = c.loadEditFile();
    $('editFile').value = 'SOUL.md'; const again = c.loadEditFile();
    reads[2]!.open({ content: 'current soul' }); await again;
    $('editContent').value = 'current soul, edited';
    reads[0]!.open({ content: 'older soul' }); await first;
    expect($('editContent').value).toBe('current soul, edited');
    expect($('editSaveBtn').disabled).toBe(false);
    reads[1]!.fail(new Error('too big')); await memory;
    expect($('editContent').value).toBe('current soul, edited'); // nor does a late failure empty it
    expect($('editErr').textContent).toBe('');
    await c.saveEditFile();
    expect(calls).toMatchObject([{ url: '/v1/agents/a1/files/SOUL.md', method: 'PUT', body: { content: 'current soul, edited' } }]);
  });
});

describe('Bulk actions: the class read once, as the model and image are (audit #049)', () => {
  it('a class changed in the menu while Apply works leaves the later agents on the one applied', async () => {
    const { c, $, calls } = page(['faApply', 'faResultLine', 'reasonFor', 'reasonsSaid'], {
      faSelected: () => [{ dataset: { id: 'a1' } }, { dataset: { id: 'a2' } }],
      agentClasses: [{ id: 'class-school' }, { id: 'class-sport' }],
    });
    $('faAction').value = 'class'; $('faClass').value = 'class-school';
    const first = gate();
    c.api = async (url: string, init: Init) => { calls.push({ url, ...init }); return calls.length === 1 ? first.p : {}; };
    const pending = c.faApply();
    $('faClass').value = 'class-sport'; first.open({}); await pending;
    expect(calls.map((x) => [x.url, x.body?.classId])).toEqual([['/v1/agents/a1/class', 'class-school'], ['/v1/agents/a2/class', 'class-school']]);
  });
});

describe('Invite: a web-chat link lands only in the invite it was made for (audit #063)', () => {
  it("A's link, made late, is not shown in B's invite, whose Make link stays", async () => {
    const { c, $, calls } = page(['invite', 'makeWebChatInvite']);
    c.v2ChannelKinds = () => []; // web only: no Telegram question
    await c.invite('a1', 'Homework Helper');
    const made = gate();
    c.api = async (url: string, init: Init) => { calls.push({ url, ...init }); return made.p; };
    const pending = c.makeWebChatInvite();
    await c.invite('a2', 'Soccer Schedule');
    made.open({ url: 'https://hatchabot.example/join?code=made-up-code-a1' }); await pending;
    expect(calls[0]!.url).toBe('/v1/agents/a1/invites');
    expect($('invAgent').textContent).toBe('Soccer Schedule');
    expect($('invWebLink').textContent).toBe('');
    expect([$('invWebLink').hidden, $('invWebCopy').hidden, $('invWebBtn').hidden, $('invWebBtn').disabled]).toEqual([true, true, false, false]);
    // B's own link still lands in B's.
    c.api = async (url: string, init: Init) => { calls.push({ url, ...init }); return { url: 'https://hatchabot.example/join?code=made-up-code-a2' }; };
    await c.makeWebChatInvite();
    expect(calls.at(-1)!.url).toBe('/v1/agents/a2/invites');
    expect($('invWebLink').textContent).toContain('made-up-code-a2');
  });

  it.each(['first_student', ''])('a superseded handle answer %j cannot create an invitation', async (stale) => {
    const answer = gate();
    const { c, calls } = page(['invite'], { askHandle: () => answer.p });
    const first = c.invite('a1', 'Homework Helper');
    c.askHandle = async () => 'second_student';
    await c.invite('a1', 'Homework Helper');
    answer.open(stale); await first;
    expect(calls.map(({ url, body }) => [url, body])).toEqual([['/v1/agents/a1/invites', { for: 'second_student' }]]);
  });

  it('ending an invitation dismisses its pending handle question', async () => {
    const question = gate<AbortSignal | undefined>(), answer = gate<null>();
    const { c, calls } = page(['invite', 'askHandle', 'handleTyped'], {
      askText: (_text: string, { signal }: { signal?: AbortSignal }) => { question.open(signal); return answer.p; },
    });
    const first = c.invite('a1', 'Homework Helper');
    const signal = await question.p;
    c.v2ChannelKinds = () => [];
    await c.invite('a2', 'Soccer Schedule');
    answer.open(null); await first;
    expect(signal?.aborted).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('superseding the opening aborts a challenged invitation retry', async () => {
    const sent = gate<AbortSignal | undefined>(), reply = gate();
    const { c } = page(['invite'], { askHandle: async () => 'first_student' });
    c.api = (_url: string, opts: { retrySignal?: AbortSignal }) => { sent.open(opts.retrySignal); return reply.p; };
    const first = c.invite('a1', 'Homework Helper');
    const signal = await sent.p;
    c.v2ChannelKinds = () => [];
    await c.invite('a1', 'Homework Helper');
    reply.open({}); await first;
    expect(signal?.aborted).toBe(true);
  });

  it('a pending invitation from a disposed sheet cannot show over its replacement', async () => {
    const sent = gate<void>(), reply = gate();
    const { c } = page(['invite'], { askHandle: async () => 'first_student' });
    c.v2AgentDlg.open = true;
    c.api = () => { sent.open(); return reply.p; };
    const first = c.invite('a1', 'Homework Helper');
    await sent.p; c.openPane('a2');
    reply.open({ path: '/join/FIRST' }); await first;
    expect(c.inviteDlg.open).toBe(false);
  });

  it("the Telegram invite: A's answer, late, does not fill B's", async () => {
    const { c, $ } = page(['invite', 'askHandle', 'handleTyped']);
    const requested = gate<void>(), made = gate();
    c.api = async (url: string) => {
      if (url.includes('/a1/')) { requested.open(); return made.p; }
      return { url: 'https://hatchabot.example/i/b', code: 'b' };
    };
    const pending = c.invite('a1', 'Homework Helper');
    await requested.p;
    await c.invite('a2', 'Soccer Schedule');
    made.open({ url: 'https://hatchabot.example/i/a', code: 'a' }); await pending;
    expect($('invAgent').textContent).toBe('Soccer Schedule');
    expect($('invLink').textContent).toBe('https://hatchabot.example/i/b');
  });
});

it('ending the sharing session while naming an inbox import prevents acceptance', async () => {
  const name = gate();
  const { c, calls } = page(['inboxSession', 'acceptShare'], { inboxShares: [], askText: () => name.p, loadInbox: async () => {} });
  const pending = c.acceptShare('example-copy', 'Homework Helper');
  c.latest('sharing');
  name.open('New copy'); await pending;
  expect(calls).toEqual([]);
});

describe('Proposals: a master opened before lists nothing over the one open now (audit #064)', () => {
  it("master A's slow read leaves B's list, and B's buttons act on B's proposals", async () => {
    const { c, $, calls } = page(['openProposals', 'loadMasterProposals', 'resolveProposal']);
    const slowA = gate();
    c.api = async (url: string, init?: Init) => {
      calls.push({ url, ...init });
      if (url === '/v1/agents/a1/proposals' && !init) return slowA.p;
      if (url.endsWith('/resolve')) return {};
      return { proposals: [{ id: 'proposal-b', childName: 'Soccer U10', text: 'Practice moves to Thursday' }] };
    };
    const a = c.openProposals('a1', 'Homework Helper');
    await c.openProposals('a2', 'Soccer Schedule');
    slowA.open({ proposals: [{ id: 'proposal-a', childName: 'Math', text: 'Show the working' }] }); await a;
    expect($('proposalsAgent').textContent).toBe('Soccer Schedule');
    // A proposal's own text goes in its slot once the list is placed (HB-1623), not in the markup.
    expect($('proposalsList').innerHTML).toContain('Soccer U10');
    expect(Object.values($('proposalsList').texts)).toEqual(['Practice moves to Thursday']);
    expect($('proposalsList').innerHTML).not.toContain('Math');
    // A failed read, late, does not replace it either.
    const failA = gate();
    c.api = async (url: string, init?: Init) => { calls.push({ url, ...init }); return url.includes('/a1/') ? failA.p : { proposals: [] }; };
    const again = c.openProposals('a1', 'Homework Helper');
    await c.openProposals('a2', 'Soccer Schedule');
    failA.fail(new Error('Not found')); await again;
    expect($('proposalsList').innerHTML).not.toContain('Not found');
    // A resolve goes to the master that was open when it was pressed.
    c.proposalsMasterId = 'a2';
    const resolved = gate();
    c.api = async (url: string, init?: Init) => { calls.push({ url, ...init }); return url.endsWith('/resolve') ? resolved.p : { proposals: [] }; };
    const r = c.resolveProposal('proposal-b', 'dismiss', false);
    c.proposalsMasterId = 'a1'; resolved.open({}); await r;
    expect(calls.filter((x) => x.url.endsWith('/resolve')).map((x) => x.url)).toEqual(['/v1/agents/a2/proposals/proposal-b/resolve']);
  });
});

describe('The spend chart: the newest range or pick is the one drawn (audit #065)', () => {
  it("a week asked first and answered last leaves the day's chart", async () => {
    const { c } = page(['loadSpendChart', 'drawSpendChart', 'spendChartWidth', 'spendChartsPrune'], { spendChartFit: null, spendChartsSeen: new Set(), phoneQuery: null });
    const box = Object.assign(element(), { querySelector: () => null });
    box.dataset = { agent: '' };
    const week = gate();
    c.api = async (url: string) => url.includes('range=week') ? week.p : { range: 'day', totals: { cost: 1 } };
    const first = c.loadSpendChart(box);
    c.spendRange = 'day'; await c.loadSpendChart(box);
    expect(box.innerHTML).toContain('"day"');
    week.open({ range: 'week', totals: { cost: 7 } }); await first;
    expect(box.innerHTML).toContain('"day"');
    // And its error, late, too.
    const slow = gate();
    c.api = async () => slow.p;
    const failing = c.loadSpendChart(box);
    c.api = async () => ({ range: 'month', totals: { cost: 30 } });
    await c.loadSpendChart(box);
    slow.fail(new Error('Bad Gateway')); await failing;
    expect(box.innerHTML).toContain('"month"');
  });
  it('a read that fails lets its chart go: not watched, nothing left to fit', async () => {
    const watching = new Set<unknown>();
    const fit = { observe: (el: unknown) => watching.add(el), unobserve: (el: unknown) => watching.delete(el) };
    const { c } = page(['loadSpendChart', 'drawSpendChart', 'spendChartWidth', 'spendChartsPrune'], { spendChartFit: fit, spendChartsSeen: new Set() });
    const box = Object.assign(element(), { querySelector: () => null });
    box.dataset = { agent: '' };
    c.api = async () => ({ range: 'week', totals: { cost: 7 } });
    await c.loadSpendChart(box);
    expect(c.spendChartsSeen.has(box) && watching.has(box)).toBe(true);
    c.api = async () => { throw new Error('Bad Gateway'); };
    await c.loadSpendChart(box);
    expect(box.innerHTML).toContain('Bad Gateway');
    expect((box as unknown as { _spend: unknown })._spend).toBeNull();
    expect(c.spendChartsSeen.has(box) || watching.has(box)).toBe(false);
  });
});

describe('The spend chart on a phone: fitted again a frame after its width changes (review 2026-11-08)', () => {
  type Pic = { innerHTML: string };
  type Box = { clientWidth: number; isConnected: boolean; _spend: { W: number; boxW: number; d: { range: string } } | null; pic: Pic; querySelector(sel: string): Pic | null };
  const setup = () => {
    const frames: Array<() => void> = [], unobserved: Box[] = [];
    const { c } = page(['spendChartResized', 'spendChartsRefit', 'spendChartsPrune'], {
      spendChartsSeen: new Set(), spendChartsDue: new Set(), requestAnimationFrame: (f: () => void) => frames.push(f),
      spendChartWidth: (el: Box) => el.clientWidth - 24, spendChartSVG: (_d: unknown, W: number) => `<svg ${W}>`,
      spendChartFit: { unobserve: (el: Box) => unobserved.push(el) },
    });
    const box = (w: number): Box => {
      // Its markup kept as a browser keeps it: html`…` is a String object (web/app/core.js), read back as a string.
      let drawn = '<svg old>';
      const pic = { get innerHTML() { return drawn; }, set innerHTML(v: string) { drawn = String(v); } };
      const b: Box = { clientWidth: w, isConnected: true, _spend: { W: w - 24, boxW: w, d: { range: 'week' } }, pic, querySelector: (sel) => sel === '.spendsvg' ? pic : null };
      c.spendChartsSeen.add(b);
      return b;
    };
    return { c, box, frames, unobserved };
  };
  it('its height changed by drawing it: nothing to do (no loop)', () => {
    const { c, box, frames } = setup();
    c.spendChartResized([{ target: box(300) }]);
    expect(frames).toHaveLength(0);
  });
  it('its width changed: only its picture drawn, in the next frame, once, and only the box that changed', () => {
    const { c, box, frames } = setup();
    const a = box(300), other = box(300);
    other.clientWidth = 280; other._spend!.boxW = 280; // changed too, but not reported: left alone
    a.clientWidth = 340;
    c.spendChartResized([{ target: a }]); c.spendChartResized([{ target: a }]);
    expect(frames).toHaveLength(1);
    expect(a.pic.innerHTML).toBe('<svg old>');
    frames[0]!();
    expect(a.pic.innerHTML).toBe('<svg 316>');
    expect(a._spend).toMatchObject({ W: 316, boxW: 340 });
    expect(other.pic.innerHTML).toBe('<svg old>');
    c.spendChartResized([{ target: a }]);
    expect(frames).toHaveLength(1);
  });
  it('hidden when refitted: fitted once it shows, at whatever width (it may have missed a change)', () => {
    const { c, box, frames } = setup();
    const a = box(300);
    a.clientWidth = 0;
    c.spendChartsRefit([a]);
    expect(a._spend!.boxW).toBe(0);
    a.clientWidth = 300; // shown again at the width it had
    c.spendChartResized([{ target: a }]);
    expect(frames).toHaveLength(1);
  });
  it('a chart gone from the page, or in a dialog that closed, is let go and no longer watched', () => {
    const { c, box, unobserved } = setup();
    const gone = box(300), kept = box(300), shut = box(300);
    gone.isConnected = false;
    c.spendChartsRefit([gone, kept, shut]);
    expect([...c.spendChartsSeen]).toEqual([kept, shut]);
    c.spendChartsPrune({ contains: (el: Box) => el === shut });
    expect([...c.spendChartsSeen]).toEqual([kept]);
    expect(unobserved).toEqual([gone, shut]);
    expect(gone._spend).toBeNull();
    expect(shut._spend).toBeNull();
    expect((shut as unknown as { innerHTML: string }).innerHTML).toContain('Loading…'); // opened again, never a stale chart
    expect(kept._spend).not.toBeNull();
  });
});

describe('The spend chart: tokens with no known price are never $0 (audit #062)', () => {
  const render = (d: Record<string, unknown>) => {
    const { c } = page(['spendChartHTML', 'spendChartSVG', 'spendChartWords'], {
      SPEND_PARTS: [['cacheWrite', 'Cache writes', '#c9822b'], ['cacheRead', 'Cache reads', '#4f9a8f'], ['output', 'Output', '#7a6fd6'], ['input', 'New input', '#8a8f98']],
      SPEND_RANGE_LABELS: [['day', '1 day']], SPEND_RANGE_WORDS: { day: ['the last 24 hours', '24 hours'] }, spendPickOpen: false,
      v2Money: (v: number) => '$' + v.toFixed(2), fmtTokens: (v: number) => String(v), fmtN: String,
      modelPieSlices: () => [], agentPieSlices: () => [], donutHTML: (_s: unknown, _t: unknown, big: string) => `[${big}]`, pieLegend: () => '', niceTop: () => 1,
    });
    // html`…` is a String object (web/app/core.js): read as the string it holds.
    return String(c.spendChartHTML({ range: 'day', bucketHours: 1, buckets: [], planShare: 0, models: [], choices: [], monthly: 0, ...d }));
  };
  it('all of it unpriced: no price, not $0.00', () => {
    const html = render({ totals: { cost: 0, tokens: 1_000_000 }, unpriced: { tokens: 1_000_000, models: ['made-up-cloud-model'] } });
    expect(html).toContain('[No price]');
    expect(html).not.toContain('[$0.00]');
    expect(html).toMatch(/1000000 tokens on <code>made-up-cloud-model<\/code> with no price known.*the amount is unknown/);
  });
  it('part of it unpriced: the priced part, marked as only part', () => {
    const html = render({ totals: { cost: 4.2, tokens: 2_000_000 }, monthly: 126, unpriced: { tokens: 1_000_000, models: ['made-up-cloud-model'] } });
    expect(html).toContain('[$4.20+]');
    expect(html).toContain('only part of it');
    expect(html).toContain('$126.00+ a month at this pace');
  });
  it('all priced: as it was', () => {
    const html = render({ totals: { cost: 4.2, tokens: 2_000_000 } });
    expect(html).toContain('[$4.20]');
    expect(html).not.toMatch(/no price known/);
  });
});

describe('The setup form for a child, an import or a share (audit #066, #067)', () => {
  const params: TemplateParam[] = [
    { key: 'style', label: 'Style', type: 'text', target: 'soul', required: false, default: 'Short answers' },
    { key: 'topics', label: 'Topics', type: 'multichoice', target: 'soul', required: false, options: ['Math', 'Reading'], default: 'Math' },
    { key: 'nickname', label: 'Nickname', type: 'text', target: 'soul', required: false },
    { key: 'reminders', label: 'Reminders', type: 'boolean', target: 'soul', required: false, default: 'yes' },
    { key: 'nightly', label: 'Nightly summary', type: 'boolean', target: 'soul', required: false, default: ' ON ' },
    { key: 'early', label: 'Early start', type: 'boolean', target: 'soul', required: false, default: '1' },
    { key: 'quiet', label: 'Quiet hours', type: 'boolean', target: 'soul', required: false, default: 'no' },
    { key: 'apiKey', label: 'Key', type: 'text', target: 'env', required: false, default: 'made-up' },
  ] as TemplateParam[];
  /** The form drawn from `params`, its controls as drawn (or as the test changes them), then Continue. */
  function form(change: (el: (i: number) => El & { picks: string[] }) => void = () => {}) {
    const nodes = new Map<string, El & { picks: string[] }>();
    // The dialog the test gives as a global is the one $() finds, as in a browser.
    const $ = (id: string): El & { picks: string[] } => { if (id === 'paramFormDlg') return c.paramFormDlg; if (!nodes.has(id)) nodes.set(id, Object.assign(element(), { picks: [] as string[] })); return nodes.get(id)!; };
    const c = vm.createContext({ ...markup, $, esc: (v: unknown) => String(v ?? ''), paramFormFields: [], paramFormResolve: null, paramFormDlg: { showModal() {}, close() {} }, String, RegExp }) as Record<string, any>;
    vm.runInContext([source('paramYes'), source('collectParamValues'), source('submitParamForm')].join('\n'), c as vm.Context);
    const sent: Promise<Record<string, string>> = c.collectParamValues(params, 'Homework Helper (child of Homework Helper)');
    const body = $('paramFormBody').innerHTML;
    params.forEach((p, i) => {
      const el = $(`pfv-${i}`);
      if (p.type === 'boolean') el.checked = new RegExp(`id="pfv-${i}"[^>]*checked`).test(body);
      else if (p.type === 'multichoice') el.picks = String(p.default ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      else if (p.target !== 'env') el.value = String(p.default ?? '');
      el.querySelectorAll = () => el.picks.map((o) => ({ dataset: { opt: o } }));
    });
    change((i) => $(`pfv-${i}`));
    vm.runInContext('submitParamForm()', c as vm.Context);
    return sent;
  }

  it('a yes default ("yes", "1", "on", any case) is drawn ticked, and untouched stays yes', async () => {
    const sent = await form();
    expect([sent.reminders, sent.nightly, sent.early, sent.quiet]).toEqual(['true', 'true', 'true', 'false']);
    expect(resolveParamValues(params, sent)).toMatchObject(resolveParamValues(params, {}));
  });

  it('a default cleared on purpose is sent empty and stays empty; untouched ones keep their default', async () => {
    const untouched = await form();
    expect(resolveParamValues(params, untouched)).toMatchObject({ style: 'Short answers', topics: 'Math' });
    const cleared = await form((el) => { el(0).value = ''; el(1).picks = []; });
    expect(cleared).toMatchObject({ style: '', topics: '' });
    expect(resolveParamValues(params, cleared)).toMatchObject({ style: '', topics: '' });
    // A field with no default left blank, and a credential, are still left out.
    expect('nickname' in cleared).toBe(false);
    expect('apiKey' in cleared).toBe(false);
  });
});

describe('an error goes where it is seen (forAgent, as shipped)', () => {
  it("A's pin refused with B's Overview open (A's forms parked, out of sight): a toast with A's name", async () => {
    const toasts: string[] = [];
    const refused = gate();
    const { c, $ } = page(['saveImagePin'], { toast: (t: string) => toasts.push(t), v2AgentDlg: { open: true }, v2AgentId: 'a1', api: () => refused.p });
    $('editImage').value = 'hatchabot-runtime:candidate';
    const pending = c.saveImagePin();
    c.openPane('a2'); c.v2AgentId = 'a2'; // B's Overview: the edit forms stay A's (editAgentId), and editErr is parked with them
    refused.fail(new Error('No such image on this machine.')); await pending;
    expect(toasts).toEqual([]);
    expect($('editErr').textContent).toBe('');
  });
  it("A's own tab of forms in sight: under them, and no toast", async () => {
    const toasts: string[] = [];
    const { c, $ } = page(['saveImagePin'], { toast: (t: string) => toasts.push(t), v2AgentDlg: { open: true }, v2AgentId: 'a1' });
    $('v2Pane').contains = (el: unknown) => el === $('editErr');
    c.api = async () => { throw new Error('No such image on this machine.'); };
    $('editImage').value = 'hatchabot-runtime:candidate';
    await c.saveImagePin();
    expect([$('editErr').textContent, toasts]).toEqual(['No such image on this machine.', []]);
  });
});
