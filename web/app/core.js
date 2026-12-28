// web/app/core.js: shared state and helpers: the running version, $, escaping markup (esc, html`…`, raw), an image's tag, the visual viewport, the lists of sources and hosts, the classic map choice, api() and the server clock, toast(), the newest answer (latest), waits and polls (sleep, poll), copying, sizes and times (fmtBytes, ago, clock), the phone width, arrow keys between tabs, a question with several answers (askChoice), the page's own confirm() and prompt() (askConfirm, askText) and a notice in the same dialog (askNotice), and a button kept busy (withBusy).
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: $, actionFor, ago, api, askChoice, askConfirm, askNotice, askText, availableModels, availableSource,
   CLASSIC_WAS_ON, clock, copyText, DEMO, DEV, fmtBytes, hosts, html, imageTagOf, isPhone, latest, localDay, onAction,
   openingRequest, pageRequest, pendingQuestions, renewDialogOpening, setRequestOwner, poll, profiles, raw, readFleetMeta, readHosts, readProfiles, registerActions,
   registerPageHooks, requireRequestSession, runPageHooks, serverAheadMs, setTextAsParsed, sleep, staleModels, toast, trackQuestion, untrustedTexts,
   V2_BACK_SVG, verifyListIdentity, withBusy */

// The running version, which the server writes into the page as a meta tag
// (versionMarkup in src/api/machine/pageRoutes.ts; an inline script until HB-0812).
// A page opened without the server (the click-through) may have set it already.
{
  const v = document.querySelector('meta[name="hatchabot-version"]')?.content;
  if (v) {
    window.HATCHABOT_VERSION = v;
    console.info('Hatchabot ' + v);
  }
}

const $ = (id) => document.getElementById(id);

/** Features subscribe at script load. A refresh starts background reads synchronously
 * at its phase, and each read keeps its own completion and stale-answer handling. */
const pageEvents = {
  beforeWrite: new Map(), apiFailure: new Map(), sessionEnded: new Map(), accountChanged: new Map(), accountLeaving: new Map(),
  accountIdentified: new Map(), accountDialogsClosing: new Map(), accountFormsCleared: new Map(), refreshStarted: new Map(),
  poolChanged: new Map(), fleetReadStarting: new Map(), fleetReceived: new Map(), fleetMetaRefresh: new Map(), fleetDrawing: new Map(), sheetDrawn: new Map(),
};
function registerPageHooks(feature, handlers) {
  for (const [event, handler] of Object.entries(handlers)) {
    if (!Object.hasOwn(pageEvents, event) || typeof handler !== 'function') throw new Error('Invalid page hook: ' + feature + '/' + event);
    if (pageEvents[event].has(feature)) throw new Error('Duplicate page hook: ' + feature + '/' + event);
  }
  for (const [event, handler] of Object.entries(handlers)) pageEvents[event].set(feature, handler);
}
function runPageHooks(event, ...args) {
  for (const [feature, handler] of pageEvents[event]) {
    const failed = error => console.error('Page hook failed: ' + feature + '/' + event, error);
    try {
      const work = handler(...args);
      if (work?.then) Promise.resolve(work).catch(failed);
    } catch (error) { failed(error); }
  }
}

/**
 * Markup the page draws, escaped by construction (HB-1623). html`…` escapes every value put in,
 * as esc() does (between tags and in a quoted attribute alike), except a value that is itself
 * html`…`, or raw(…), which goes in as it is; an array's items are taken the same way and joined
 * with ''; null, undefined and false draw nothing. What it returns is an Html: a String object,
 * so it goes wherever a string of markup did (innerHTML, insertAdjacentHTML, + and `${}`, join,
 * string methods); unlike a string it is always truthy and never === another (compare String(x)).
 * A value escaped by hand before (esc) is put in as it is, not escaped again: inside html`…`,
 * write ${x}, not ${esc(x)}. scripts/check-web.mjs counts the writes of markup that are not
 * html`…` (web-sinks.mjs), each file under a ceiling that only goes down.
 */
class Html extends String {}
/** Text made safe to put into markup: between tags, or in an attribute in quotes. */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
/** `s` taken as markup, unescaped. Only for markup known to be safe: say why beside each use. */
function raw(s) {
  return s instanceof Html ? s : new Html(String(s ?? ''));
}
/** One value put into html`…`, as markup. */
function htmlPart(v) {
  if (v instanceof Html) return v.valueOf();
  if (Array.isArray(v)) return v.map(htmlPart).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}
function html(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += htmlPart(values[i]) + strings[i + 1];
  return new Html(out);
}
const V2_BACK_SVG = html`<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>`;

// Only functions registered by the feature that defines them may be named in markup.
const pageActions = Object.create(null);
function registerActions(actions) {
  for (const [name, handler] of Object.entries(actions)) {
    if (typeof handler !== 'function') throw new Error('Page action must be a function: ' + name);
    if (Object.hasOwn(pageActions, name)) throw new Error('Duplicate page action: ' + name);
  }
  Object.assign(pageActions, actions);
}
function actionFor(name) { return pageActions[name]; }

/** The event attributes for a control in html markup. actions.js dispatches the named action. */
function onAction(type, name, args = [], mods = '') {
  return html`data-on-${type}="${name}"${args.length ? html` data-on-${type}-args="${JSON.stringify(args)}"` : ''}${mods ? html` data-on-${type}-mods="${mods}"` : ''}`;
}
/**
 * Text someone else wrote (an agent, a member, a guest) as the whole content of an element marked
 * data-untrusted, where runActions runs nothing (web/app/actions.js, HB-1623). A mark round a value
 * put in the same markup holds only while escaping does: a value that closed its element would put
 * what follows outside the mark. So the markup holds the element empty and the text goes in once
 * the markup is placed, as textContent, which the parser never reads:
 *
 *   const texts = untrustedTexts('notes');
 *   el.innerHTML = html`<pre ${texts.slot(body)}></pre>`;
 *   texts.fill(el);
 *
 * Slots are numbered in the order drawn, under the name given, so the same texts drawn again make
 * the same markup, and a fill touches only its own slots.
 */
function untrustedTexts(name) {
  const texts = [];
  return {
    /** The attributes of the element that will hold `text`. */
    slot: (text) => html`data-untrusted data-text-slot="${name}:${texts.push(String(text ?? '')) - 1}"`,
    /** Each slot of these under `root`, filled. */
    fill(root) {
      for (const el of root.querySelectorAll(`[data-text-slot^="${name}:"]`)) {
        const text = texts[Number(el.dataset.textSlot.slice(name.length + 1))];
        if (text !== undefined) setTextAsParsed(el, text);
      }
    },
  };
}
/**
 * `el`'s text set to `text` as the parser left it when the text was put in its markup: line ends
 * as \n, and in a <pre> one newline at the start dropped (the parser drops it; textContent would
 * keep it, a blank line more). Set only when it changed, so a scroll or a selection in it stays.
 */
function setTextAsParsed(el, text) {
  let t = String(text ?? '').replace(/\r\n?/g, '\n');
  if (el.localName === 'pre' && t.startsWith('\n')) t = t.slice(1);
  if (el.textContent !== t) el.textContent = t;
}

/**
 * An image's tag, the text after its repository: after the last `:` that
 * comes after the last `/`, so an image of a repository on a registry with a
 * port (registry.example:5000/runtime:2026.9.8) shows 2026.9.8, not
 * 5000/runtime:2026.9.8 (HB-1357 review). A name with no tag shows whole.
 */
function imageTagOf(ref) {
  const s = String(ref ?? '');
  const colon = s.lastIndexOf(':');
  return colon > s.lastIndexOf('/') ? s.slice(colon + 1) : s;
}
/**
 * The phone keyboard covers the bottom of the screen without making the page
 * any shorter, so a dialog, the console and the web chat sat under it (audit
 * 2026-10-23, B20). While it is up (the visible part well short of the
 * window, not zoomed in), html.kbd and --vvh/--vvt fit them above it (the
 * CSS by `dialog.v2panel`), and the field being typed in is scrolled into view.
 */
function fitVisualViewport(vv = window.visualViewport, resized = false) {
  if (!vv) return;
  const root = document.documentElement;
  const kbd = vv.scale <= 1.01 && innerHeight - vv.height > 120;
  const h = `${Math.round(vv.height)}px`, t = `${Math.round(vv.offsetTop)}px`;
  // Scrolling fires this often: only a change restyles the page.
  if (root.classList.contains('kbd') !== kbd) root.classList.toggle('kbd', kbd);
  if (root.style.getPropertyValue('--vvh') !== h) root.style.setProperty('--vvh', h);
  if (root.style.getPropertyValue('--vvt') !== t) root.style.setProperty('--vvt', t);
  const el = document.activeElement;
  if (kbd && resized && el?.closest?.('dialog[open]') && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
    requestAnimationFrame(() => el.scrollIntoView({ block: 'nearest' }));
  }
}
if (window.visualViewport) {
  visualViewport.addEventListener('resize', () => fitVisualViewport(visualViewport, true));
  visualViewport.addEventListener('scroll', () => fitVisualViewport(visualViewport));
  fitVisualViewport();
}
let profiles = [], hosts = [];
// Standalone readers and fleet refreshes compete for the same per-list turns.
registerPageHooks('fleet lists', {
  accountLeaving(changingAccount) { if (changingAccount) { profiles = []; hosts = []; } },
});
function fleetListRequest(key) {
  return pageRequest(latest(key).ok);
}
// Readers started together can use the same identity GET. Later batches verify
// again, even when an earlier identity request is still outstanding.
let listVerification = null;
function verifyListIdentity(ownerRequest) {
  const expected = ownerRequest?.ownerId ?? displayedOwner;
  if (!ownerRequest && listVerification?.expected === expected && listVerification.request.ok()) return listVerification.answer;
  const request = ownerRequest ?? pageRequest();
  const answer = api('/v1/account', { requestSession: request }).then(
    who => expected && who?.ownerId === expected && request.ok() ? request : undefined,
    () => undefined,
  );
  if (ownerRequest) return answer;
  const batch = { expected, request, answer };
  listVerification = batch;
  queueMicrotask(() => { if (listVerification === batch) listVerification = null; });
  return answer;
}
async function acceptedListRows(read, identity, request) {
  const [answer, verified] = await Promise.allSettled([read, identity]);
  if (!request.ok() || verified.status !== 'fulfilled' || !verified.value?.ok()) return;
  if (answer.status === 'rejected') throw answer.reason;
  return answer.value;
}
async function readProfiles(identity = verifyListIdentity(), ownerRequest) {
  const request = fleetListRequest('profiles');
  if (ownerRequest?.ownerId) request.bind(ownerRequest.ownerId, ownerRequest.ok);
  const rows = await acceptedListRows(api('/v1/ai-profiles', { requestSession: request }), identity, request);
  if (rows && request.ok()) {
    // An invitation can use its bound owner before the page has an identity to display.
    if (displayedOwner) profiles = rows;
    return rows;
  }
}
async function readHosts(identity = verifyListIdentity()) {
  const request = fleetListRequest('hosts');
  const rows = await acceptedListRows(api('/v1/hosts', { requestSession: request }), identity, request);
  if (rows && request.ok()) { hosts = rows; return rows; }
}
async function readFleetMeta(identity = verifyListIdentity()) {
  await Promise.all([readProfiles(identity), readHosts(identity)]);
}

/** ?demo in the URL: screenshot mode — personal details (your email, family members'
 *  Telegram names, bot handles, connected accounts, Telegram ids) are blanked or
 *  blurred. Nothing is changed on the server; drop ?demo to see everything again. */
const DEMO = new URLSearchParams(location.search).has('demo');
if (DEMO) document.documentElement.classList.add('demo');
/**
 * Work in progress, off for everyone else: Slack and Discord are built and
 * tested but have never met a real app (2026-09-20). Add `?dev` to the address
 * to see them; drop it to hide them again. Deliberately NOT remembered — this
 * is a switch you flick while working, not a mode you end up stuck in. The
 * server behaves identically either way, so it is a workbench, not a demo.
 */
const DEV = new URLSearchParams(location.search).has('dev');
const previewing = () => DEV;
let availableModels = {}; // profile id -> string[] the source's runtime actually serves (refetched on every open)
let staleModels = {};     // profile id -> string[] it still lists but the runtime won't serve
let availableSource = {}; // profile id -> 'runtime' | 'curated' — was the list PROBED live, or the offline fallback

/**
 * The icon home screen is the only one since v2.155.0; the classic card look
 * is gone. A browser that had chosen it (localStorage 'hb-ui' = 'classic')
 * has the choice cleared, once, and is shown a short map of where the card's
 * buttons went (#v2ClassicMap). A ?ui= left in a bookmark is taken out of the
 * address and otherwise ignored.
 */
function takeClassicChoice() {
  let was = false;
  try { was = localStorage.getItem('hb-ui') === 'classic'; localStorage.removeItem('hb-ui'); } catch { /* a private window */ }
  try {
    const q = new URLSearchParams(location.search);
    if (q.has('ui')) {
      q.delete('ui');
      const rest = q.toString();
      history.replaceState(history.state, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
    }
  } catch { /* the address stays as it was: nothing reads it */ }
  return was;
}
const CLASSIC_WAS_ON = takeClassicChoice();
function v2DismissClassicMap() {
  $('v2ClassicMap').hidden = true;
  // The button pressed is gone: keep the keyboard on the page, at the first thing on the home screen.
  [...$('v2home').querySelectorAll('button, a[href], [tabindex="0"]')].find((el) => el.offsetParent !== null)?.focus({ preventScroll: true });
}

/**
 * How far the server's clock is ahead of this browser's (negative: behind), from the last quick
 * answer with a Date header; null until one has come. Whole seconds, and an answer back within
 * SERVER_CLOCK_TRIP_MS, so good to about two: the web chat times a send with no read before it
 * by it (webChatOfferUnsure, WEBCHAT_DATE_MS).
 */
let serverAheadMs = null;
/** An answer slower than this (a chat turn, a slow link) says too little of when the server said its time: not taken. */
const SERVER_CLOCK_TRIP_MS = 1000;
/** The session at the press, optionally narrowed to one prompt or opening. A write from
 * an unidentified page also keeps the identity its preflight read established. */
function pageRequest(current = () => true, bound) {
  const epoch = latest.now('pageSession');
  // Until bound to an owner, an answer from before the first identity read is ambiguous.
  let owns = latest.now('firstPageIdentity').ok;
  return {
    ok: () => epoch.ok() && owns() && current(),
    bind(ownerId, check) { this.ownerId = ownerId; owns = check; bound?.(ownerId); },
  };
}
// Each owner has a lifetime, including one learned by a preflight before the first
// account is displayed. A matching first identity keeps its actions and secrets.
let displayedOwner = null;
const ownerLifetimes = new Map();
function setRequestOwner(ownerId) {
  displayedOwner = ownerId;
  for (const [id, lifetime] of ownerLifetimes) {
    if (ownerId && id === ownerId) continue;
    ownerLifetimes.delete(id);
    lifetime.abort();
  }
}
function ownerSignal(id) {
  if (!ownerLifetimes.has(id)) ownerLifetimes.set(id, new AbortController());
  return ownerLifetimes.get(id).signal;
}
function renewDialogOpening(dialog) {
  latest.now('dialogOpening', dialog).lifetime?.abort();
  latest('dialogOpening', dialog);
}
function dialogOpening(dialog) {
  const turn = latest.now('dialogOpening', dialog), shown = dialog.open;
  return { lifetime: turn.lifetime ??= new AbortController(), get active() { return turn.ok() && dialog.open === shown; } };
}

/** Carry the account and the originating dialog, sheet or signal through reads,
 * writes, questions and clipboard fallback. A displayed secret retains its
 * owner's lifetime after the handler returns. */
function openingRequest(opening, secret, outputTurn) {
  const previousSecret = secret && displayedSecrets.get(secret)?.request;
  if (typeof opening?.open === 'boolean') opening = dialogOpening(opening);
  const openingSignal = opening?.lifetime?.signal ?? opening;
  const current = () => !openingSignal?.aborted && opening?.active !== false && (!outputTurn || outputTurn.ok());
  let onRebind;
  function signalFor(id) {
    const account = ownerSignal(id);
    return openingSignal ? AbortSignal.any([account, openingSignal]) : account;
  }
  const request = pageRequest(current, id => {
    request.signal = signalFor(id);
    onRebind?.();
  });
  request.openingSignal = openingSignal;
  request.signal = signalFor(displayedOwner);
  if (previousSecret) {
    const owner = previousSecret.ownerId;
    request.bind(owner, () => !previousSecret.signal.aborted && (!displayedOwner || displayedOwner === owner));
  } else if (displayedOwner) request.bind(displayedOwner, () => displayedOwner === request.ownerId);
  // A sheet poll also tracks questions against the pane's own signal so it
  // leaves the originating controls mounted while a question waits its turn.
  request.confirm = text => request.ok() && trackQuestion(openingSignal, askConfirm(text, { signal: request.signal }));
  request.text = text => request.ok() ? trackQuestion(openingSignal, askText(text, { signal: request.signal })) : null;
  request.copy = value => copyText(value, request.ok);
  request.busy = async (button, work) => {
    const press = latest('requestPress', button);
    const release = () => {
      if (!press.ok()) return;
      latest('requestPress', button);
      button.disabled = false;
    };
    let signal = request.signal;
    signal.addEventListener('abort', release, { once: true });
    onRebind = () => {
      signal.removeEventListener('abort', release);
      signal = request.signal;
      signal.addEventListener('abort', release, { once: true });
    };
    try { return await withBusy(button, work, { current: press.ok }); }
    finally { signal.removeEventListener('abort', release); onRebind = null; }
  };
  request.secret = (el, clear = () => { el.textContent = ''; el.style.display = 'none'; }) => {
    const previous = displayedSecrets.get(el);
    previous?.forget();
    const signal = request.signal;
    const forget = () => { signal.removeEventListener('abort', erase); displayedSecrets.delete(el); };
    const erase = () => { forget(); clear(); };
    displayedSecrets.set(el, { request, forget });
    signal.addEventListener('abort', erase, { once: true });
  };
  return request;
}
const displayedSecrets = new WeakMap();
function requireRequestSession(session) {
  if (!session.ok()) throw Object.assign(new Error('The second factor was not given.'), { status: 401 });
}
const api = async (path, opts = {}) => {
  const { noRetry, retrySignal, requestSession, identifyOwner, ...fetchOpts } = opts;
  const session = requestSession ?? pageRequest();
  requireRequestSession(session);
  const checkCancelled = () => {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException('The request was aborted.', 'AbortError');
  };
  if (!session.ownerId && (identifyOwner || (opts.method && !['GET', 'HEAD'].includes(opts.method)))) {
    for (const bind of pageEvents.beforeWrite.values()) {
      const pending = bind(path, session);
      if (pending) {
        await pending;
        requireRequestSession(session);
        checkCancelled();
        retrySignal?.throwIfAborted();
      }
    }
  }
  const asked = Date.now();
  const res = await fetch(path, {
    ...fetchOpts,
    // Only claim a JSON body when there is one: Fastify 400s a body-less
    // request (e.g. DELETE) that still carries the content-type header.
    headers: opts.body || opts.headers ? { ...(opts.body ? { 'content-type': 'application/json' } : {}), ...(opts.headers || {}) } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  // The server's clock against this browser's, from the answer's Date header (whole seconds), read
  // as its headers come: after the body, a slow download was taken for the server's clock.
  const heard = Date.now(), served = Date.parse(res.headers?.get?.('date') || '');
  if (served && heard - asked <= SERVER_CLOCK_TRIP_MS) serverAheadMs = served - heard;
  const data = await res.json().catch(() => ({}));
  checkCancelled();
  if (!res.ok) {
    for (const handler of pageEvents.apiFailure.values()) {
      const handled = handler({
        path, status: res.status, data, session, signal: opts.signal, retrySignal, checkCancelled,
        retry: noRetry ? undefined : () => api(path, { ...opts, requestSession: session, noRetry: true }),
      });
      if (handled) return handled;
    }
    // App errors send {error: "friendly text"}; framework errors send a
    // generic error ("Bad Request") plus a specific message — prefer the
    // specific one.
    const msg =
      (typeof data.message === 'string' && data.message) ||
      (typeof data.error === 'string' && data.error) ||
      'Request failed';
    const err = new Error(msg);
    // A route that wants the caller to decide something (a pinned image the
    // runner lacks) names the case in `code`; keep it, and what it refers to.
    if (typeof data.code === 'string') { err.code = data.code; err.image = data.image; if (typeof data.detail === 'string') err.detail = data.detail; }
    // And the status, for a caller that treats "gone already" (404) apart from a failure.
    err.status = res.status;
    // The whole answer too: a failed app install says why in data.test.output,
    // which the dialogs read as e.data (never set until 2026-10-09).
    err.data = data;
    throw err;
  }
  return data;
};

let toastTimer;
function toast(msg, ms, cls) {
  const t = $('toastBox');
  t.textContent = msg;
  t.className = 'toast show' + (cls ? ` ${cls}` : '');
  clearTimeout(toastTimer);
  // Long messages (errors, mostly) get reading time; a tap dismisses early.
  toastTimer = setTimeout(() => t.classList.remove('show'), ms ?? Math.max(2600, msg.length * 60));
  t.onclick = () => { clearTimeout(toastTimer); t.classList.remove('show'); };
}

/**
 * Only the newest answer draws (HB-1624). A read whose answer can come after a later read of the same
 * thing (a dialog opened again, a list asked for twice) takes a turn before its request and asks,
 * after each await, whether it is still the newest:
 *
 *   const t = latest('health');
 *   const r = await api(…);
 *   if (!t.ok()) return;          // or t.draw(() => …): runs only while it is
 *
 * A later latest(key) of the same key makes every earlier turn of it not ok, so a bare `latest(key);`
 * ends the turns out where nothing new is asked (a dialog closed or opened again, a sign-out).
 * latest.now(key) is the turn under way, taken by no one new: for a step of what is shown now (a press
 * in a dialog an opening drew, a read under the session it began in), the same turn each time until the
 * next latest(key). With `owner` (an element, an opening's own object), the turns are that owner's, and
 * go with it. t.answered(): whether no later turn of the key has been answered before this one, the
 * first time it is asked, which marks it answered: for answers that each draw while none newer has
 * (a check every few seconds, a list saved twice), not only the newest asked.
 * The agent sheet's forms have their own, which knows whose they are too (sheetRead, forAgent:
 * web/app/sheetstate.js). scripts/check-web.mjs counts the stale-answer counters written by hand.
 */
const latestTurns = new Map(), latestOwned = new WeakMap();
function latest(key, owner) {
  let keys = latestTurns;
  if (owner !== undefined) { keys = latestOwned.get(owner); if (!keys) latestOwned.set(owner, keys = new Map()); }
  const of = keys.get(key) ?? { taken: 0, answered: 0, now: null };
  keys.set(key, of);
  const n = of.taken + 1;
  of.taken = n;
  let newest;
  const turn = {
    ok: () => of.now === turn,
    draw: (fn) => (of.now === turn ? fn() : undefined),
    answered: () => {
      if (newest === undefined) { newest = n > of.answered; of.answered = Math.max(of.answered, n); }
      return newest;
    },
  };
  of.now = turn;
  return turn;
}
latest.now = (key, owner) => (owner === undefined ? latestTurns : latestOwned.get(owner))?.get(key)?.now ?? latest(key, owner);
/** A wait of `ms`, to await. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    function abort() { clearTimeout(timer); reject(signal.reason); }
    signal?.addEventListener('abort', abort, { once: true });
  });
}
/**
 * fn run now, and again `every` ms after each run has ended, until a run returns true, `until()` is
 * true before a run after the first, `max` runs have been made, or the function it returns is called
 * (a run under way finishes, and no other follows). A run that throws ends it too. What it returns
 * is that stop function, and `.ended` on it: a promise of the end, which gives what the last run
 * returned, or rejects with what it threw.
 * `every` may be a function, asked for each wait as it starts (a wait that grows after a failure).
 * `now: false`: the first run comes after a wait too, and `until()` is asked before it.
 * Each run is given `stopped()`: true once the poll is stopped or has ended, for a run to ask after
 * its awaits before it draws (a run under way when it was stopped finishes, and draws nothing).
 */
function poll(fn, { every, until = () => false, max = Infinity, now = true }) {
  let timer = null, runs = 0, over = false, done, fail;
  const ended = new Promise((res, rej) => { done = res; fail = rej; });
  ended.catch(() => {}); // a rejection no caller awaits is not left unhandled
  const end = (value) => { over = true; clearTimeout(timer); done(value); };
  const stopped = () => over;
  const wait = () => (typeof every === 'function' ? every() : every);
  const run = async () => {
    try {
      if (over) return;
      if ((runs > 0 || !now) && until()) return end(undefined);
      runs++;
      const value = await fn(stopped);
      if (over) return;
      if (value === true || runs >= max) return end(value);
      timer = setTimeout(run, wait());
    } catch (e) { over = true; fail(e); }
  };
  if (now) void run();
  else timer = setTimeout(run, wait());
  return Object.assign(() => end(undefined), { ended });
}

// Robust clipboard copy. navigator.clipboard exists ONLY in a secure context
// (https or localhost); over plain http — e.g. http://<tailscale-host>:8080 —
// it's undefined, so we fall back to a hidden-textarea execCommand copy that
// works there too. Returns whether the copy succeeded.
async function copyText(text, current = () => true) {
  if (!text || !current()) return false;
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
  }
  if (!current()) return false; // the clipboard refused after the account changed
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px';
    // Append INSIDE the open modal, not to <body>. showModal() puts the dialog
    // in the top layer and makes the rest of the document inert, so a textarea
    // parented to <body> can't take selection — select() no-ops and the copy
    // silently fails. That's why the invite dialog's buttons did nothing.
    const dialogs = [...document.querySelectorAll('dialog[open]')];
    const host = dialogs[dialogs.length - 1] ?? document.body;
    host.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    host.removeChild(ta);
    return ok;
  } catch { return false; }
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

// "5m ago" / "3h ago" / "2d ago" — coarse on purpose; it's a health signal,
// not a log.
function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
// Six days away or more, either way, it says the date too: "next Fri" for a task a month off read as this week's (HB-2196).
const clock = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', ...(Math.abs(new Date(iso) - Date.now()) >= 6 * 86_400_000 ? { month: 'short', day: 'numeric' } : {}), hour: 'numeric', minute: '2-digit' });
/** The day here, "2026-12-28", at a moment; '' for none. The first ten letters of its ISO stamp are UTC's day, often another one (HB-2196). */
const localDay = (iso) => { const d = new Date(iso || NaN); return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** A phone-wide screen: the width the stylesheet's phone rules start at. */
const phoneQuery = typeof matchMedia === 'function' ? matchMedia('(max-width: 640px)') : null;
function isPhone() {
  return !!phoneQuery?.matches;
}

/** Arrow keys, Home and End between the tabs of a tablist; the tab moved to is chosen (2026-10-09). */
function v2TabKeys(e, list) {
  const tabs = [...list.querySelectorAll('[role="tab"]')];
  const i = tabs.indexOf(document.activeElement);
  if (i < 0) return;
  const j = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
  if (j === undefined) return;
  e.preventDefault();
  const t = tabs[(j + tabs.length) % tabs.length];
  const id = t.id;
  t.click(); // redraws the tabs: focus the new one by its id
  ($(id) || t).focus();
}

/**
 * A question with more than OK and Cancel: resolves the key of the button
 * pressed, or null on Cancel, Esc or a click outside. confirm() made Cancel
 * mean "the other choice", so Esc on Share still exported and on Recover
 * context still started the job (review, 2026-10-09).
 */
// A poll may replace a pane only after the questions queued by its signal have settled.
const pendingQuestions = new WeakMap();
function trackQuestion(signal, answer) {
  if (!signal) return answer;
  pendingQuestions.set(signal, (pendingQuestions.get(signal) || 0) + 1);
  return answer.finally(() => {
    const left = pendingQuestions.get(signal) - 1;
    if (left) pendingQuestions.set(signal, left); else pendingQuestions.delete(signal);
  });
}
let choiceResolve = null;
function askChoice(title, text, choices, signal) {
  if (signal?.aborted) return Promise.resolve(null);
  choicePick(null); // a question still open is answered "no"
  $('choiceTitle').textContent = title; $('choiceText').textContent = text;
  $('choiceBtns').innerHTML = html`<button ${onAction('click', 'choicePick', [null])}>Cancel</button>${choices.map(([k, label, autofocus], i) => html`<button${autofocus ? html` autofocus` : ''}${i === choices.length - 1 ? html` class="primary"` : ''} ${onAction('click', 'choicePick', [`${k ?? ''}`])}>${label}</button>`)}`;
  return trackQuestion(signal, new Promise((resolve) => {
    const cancel = () => choicePick(null);
    signal?.addEventListener('abort', cancel, { once: true });
    choiceResolve = answer => { signal?.removeEventListener('abort', cancel); resolve(answer); };
    $('choiceDlg').showModal();
  }));
}
function choicePick(k) {
  const r = choiceResolve; choiceResolve = null;
  if ($('choiceDlg').open) $('choiceDlg').close();
  r?.(k);
}
// Esc or a click outside: Cancel. A late close event of an earlier question must not answer the next one.
$('choiceDlg').addEventListener('close', () => { if (!$('choiceDlg').open) choicePick(null); });

/**
 * The page's own confirm() (HB-1626): `text`, its line breaks kept, in the page's #confirmDlg, with `no` and
 * `yes` (Cancel and OK, a browser's words, unless given). Resolves true on Yes; false on No, Esc, or the dialog
 * closed any other way. Yes has the focus, as OK has in a browser's confirm(), so Enter says yes and Esc no; the
 * element that had the focus has it back once it is answered. A question asked while one is open waits its turn.
 * A question whose yes takes something away names it there, `yes: 'Delete'`, with `danger: true` for the page's
 * danger style (HB-1637): the button says what a press does, and test/destructiveQuestions.test.ts holds them to it.
 */
let confirmTurn = Promise.resolve(), confirmAnswer = null;
function askConfirm(text, { yes = 'OK', no = 'Cancel', danger = false, signal } = {}) {
  return askInConfirmDlg(text, yes, no, null, danger, signal);
}
/**
 * The page's own prompt() (HB-1626): `text` asked in the same dialog as askConfirm, with a field under it holding
 * `value` (selected, as a browser's is) and `placeholder`. Resolves what is typed in it on Yes, '' when nothing
 * is; null on No, Esc, or the dialog closed any other way. The field has the focus, and Enter in it says yes. It
 * waits its turn with askConfirm's questions, and gives the focus back the same way.
 */
function askText(text, { value = '', placeholder = '', yes = 'OK', no = 'Cancel', signal } = {}) {
  return askInConfirmDlg(text, yes, no, { value: String(value ?? ''), placeholder: String(placeholder ?? '') }, false, signal);
}
/**
 * Something said that must be read, not asked (HB-0523): `text` in the same dialog, its turn after the questions before
 * it, with one button (`ok`) and no other. Resolves once it is closed, by the button, Esc or any other way.
 */
function askNotice(text, { ok = 'OK', signal } = {}) {
  return askInConfirmDlg(text, ok, null, null, false, signal).then(() => undefined);
}
/** One question in #confirmDlg once the one before is answered: a yes or no, or with `field`, a text (askConfirm, askText); `no` null: a notice (askNotice). */
function askInConfirmDlg(text, yes, no, field, danger = false, signal) {
  let dismiss;
  const asked = confirmTurn.then(() => new Promise((resolve) => {
    if (signal?.aborted) { resolve(field ? null : false); return; }
    const dlg = $('confirmDlg'), input = $('confirmField'), back = document.activeElement;
    $('confirmText').textContent = text;
    $('confirmYes').textContent = yes; $('confirmNo').textContent = no ?? ''; $('confirmNo').hidden = no === null;
    $('confirmYes').className = danger ? 'danger' : 'primary';
    input.hidden = !field;
    input.value = field?.value ?? ''; input.placeholder = field?.placeholder ?? '';
    confirmAnswer = (said) => {
      confirmAnswer = null; dismiss = null;
      const typed = input.value;
      if (dlg.open) dlg.close();
      input.hidden = true; input.value = '';
      if (back?.isConnected && back !== document.body) back.focus();
      resolve(!field ? said : said ? typed : null);
    };
    dismiss = () => confirmPick(false);
    dlg.showModal();
    if (field) { input.focus(); input.select(); } else $('confirmYes').focus();
  }));
  confirmTurn = asked.catch(() => {}); // a question that could not be shown leaves the next one its turn
  if (!signal) return asked;
  // A queued caller can finish as soon as its opening ends, even behind an unrelated question.
  let abort;
  const cancelled = new Promise(resolve => {
    abort = () => { dismiss?.(); resolve(field ? null : false); };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  return trackQuestion(signal, Promise.race([asked, cancelled]).finally(() => signal.removeEventListener('abort', abort)));
}
/** The open question answered: true for Yes, false for No. */
function confirmPick(yes) { confirmAnswer?.(yes === true); }
// Esc says no, and so does a close any other way; a late close event of an earlier question, with the next one open, says nothing.
// An Esc is answered here and the browser told not to close the dialog itself: a question asked right after the No is
// already in it, and the browser's own close would say no to that one too (HB-1626).
$('confirmDlg').addEventListener('cancel', (e) => { if (confirmAnswer) { e.preventDefault(); confirmPick(false); } });
$('confirmDlg').addEventListener('close', () => { if (!$('confirmDlg').open) confirmPick(false); });
// Enter in a text question's field says yes, as in a browser's prompt(); not while a word is being composed (an IME).
$('confirmField').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); confirmPick(true); } });

/**
 * `fn` run with `button` disabled (a button, a list of them, or none), and the button enabled again however it ends
 * (HB-1626): what fn returns, or its throw. For a press that changes what is shown, its options:
 *   busy: the button's words while fn runs; done: its words once it is on again (a string, or a function asked then),
 *     by default those it had at the press;
 *   on: 'failed': on again only when fn threw (it is thrown on): a success moves on (a dialog closed, its next step
 *     drawn, the button gone with it);
 *   current: on again (and its words back) only while current() is true: the view still the one it was pressed in,
 *     whose own press it is otherwise.
 */
async function withBusy(button, fn, { busy, done, on, current } = {}) {
  const buttons = (Array.isArray(button) ? button : [button]).filter(Boolean), words = buttons.map((b) => b.textContent);
  for (const b of buttons) { b.disabled = true; if (busy !== undefined) b.textContent = busy; }
  let failed = false;
  try { return await fn(); }
  catch (e) { failed = true; throw e; }
  finally {
    if ((on !== 'failed' || failed) && (!current || current())) {
      const after = typeof done === 'function' ? done() : done;
      buttons.forEach((b, i) => { b.disabled = false; if (busy !== undefined || done !== undefined) b.textContent = after ?? words[i]; });
    }
  }
}

registerActions({
  choicePick, confirmPick, v2DismissClassicMap, v2TabKeys,
});
