// web/app/console.js: console tabs, the quick switcher and the console dialog: opening it (openGateway), approving its browser, and marking what it showed as seen.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: closeConsole, closeConsoleSwitcher, closeConsoleTab, consoleAgentId, consoleTabs, nextConsoleOpening, openGateway, openGuestConsole */

// ---- Console tabs and the quick switcher (Chris, 2026-10-07) ------------------
// One frame per open agent, so switching is instant and keeps its place. At
// most CONSOLE_LIVE frames stay loaded; the least recently used unloads (its
// tab stays, and loads again when picked). Closing the console window still
// unloads them all, so no WebSocket or token outlives the panel; the tab list
// itself is remembered on this device.
const CONSOLE_TABS_KEY = 'hb-console-tabs', CONSOLE_LIVE = 5;
// Each pick, switch or close of the console is a turn of latest('console'): an open still waiting on the network is no
// longer wanted once another is taken (and openWebChat, web/app/sheet.js, takes one too).
let consoleOpening = 0, consoleHashTried = false, consoleFleet = null;
let consoleTabs = []; // { id, slug, frame?, url?, used }
function consoleSaveTabs() { try { localStorage.setItem(CONSOLE_TABS_KEY, JSON.stringify(consoleTabs.map(t => t.id))); } catch {} }
function consoleSavedTabIds() {
  try {
    const ids = JSON.parse(localStorage.getItem(CONSOLE_TABS_KEY) || '[]');
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === 'string'))] : [];
  } catch { return []; }
}
const consoleOpenable = (a) => a && a.state !== 'ARCHIVED' && a.state !== 'DELETED' && a.state !== 'DELETING' && (a.role ? a.role === 'owner' : true);
/** This agent's tab and frame, made if needed, and shown. The frame shown is the one with id consoleFrame. */
function consoleTabFor(id, slug) {
  if (consoleGuest || !$('consoleDlg').open) consoleUnloadAll();
  if (!$('consoleDlg').open && !consoleTabs.length) {
    // Bring back the tabs this device had open (they load when picked).
    consoleTabs = consoleSavedTabIds().map(x => (agents || []).find(a => a.id === x)).filter(consoleOpenable).map(a => ({ id: a.id, slug: a.slug, used: 0 }));
  }
  let t = consoleTabs.find(x => x.id === id);
  if (!t) { t = { id, slug, used: 0 }; consoleTabs.push(t); }
  if (!t.frame) {
    const f = document.createElement('iframe');
    f.title = 'Agent console'; f.src = 'about:blank';
    f.addEventListener('load', () => { try { f.contentWindow.addEventListener('keydown', consoleKeys); } catch { /* not ours to listen to */ } });
    $('consoleFrames').append(f);
    t.frame = f;
  }
  consoleShow(id);
  // Too many loaded: unload the one used longest ago (never the one just picked).
  const live = consoleTabs.filter(x => x.frame && x.id !== id).sort((x, y) => x.used - y.used);
  while (live.length >= CONSOLE_LIVE) consoleUnload(live.shift());
  consoleSaveTabs();
  return t;
}
/**
 * A console's own address (Chris, 2026-10-07): …/#console=<slug> opens Hatchabot
 * on that agent's console, and can be bookmarked. While a console is shown the
 * address bar carries it (replaced, never a history entry), so a reload comes
 * back to it; the browser tab is named after it. Hatchabot's address, never the
 * frame's: a gateway not rebuilt takes its token in the frame's fragment (HB-0023).
 * The console's "New tab" button, which opened this address, is gone (the owner,
 * 2026-11-09: it only opened the same conversation again).
 */
let consolePageTitle = null;
function consoleMark(id) {
  const a = (agents || []).find(x => x.id === id);
  if (!a || consoleGuest) return;
  const key = a.slug || a.id;
  try { history.replaceState(null, '', `${location.pathname}${location.search}#console=${encodeURIComponent(key)}`); } catch { /* keep going */ }
  if (consolePageTitle === null) consolePageTitle = document.title;
  document.title = `${a.name} · Hatchabot`;
}
function consoleUnmark() {
  if (/(?:^#|&)console=/.test(location.hash)) { try { history.replaceState(null, '', location.pathname + location.search); } catch {} }
  if (consolePageTitle !== null) { document.title = consolePageTitle; consolePageTitle = null; }
}
/** The address's agent (by slug, or id), once signed in and the agents are loaded. */

function consoleFromHash() {
  if (!consoleFleet?.ok()) { consoleHashTried = false; return; }
  consoleHashTried = true;
  // A malformed address (#console=%E0) is no agent, not an exception (review, 2026-10-09).
  let key = '';
  try { key = decodeURIComponent(/(?:^#|&)console=([^&]+)/.exec(location.hash)?.[1] || ''); } catch { key = ''; }
  if (!key) return;
  // The CLI links to the app by ID so a guest's link takes the same checked
  // launch as their Chat button, including on a device used before an upgrade.
  const shared = (agents || []).find(x => x.id === key && !v2Mine(x) && x.webChat && x.state !== 'ARCHIVED');
  if (shared) { void openWebChat(shared.id); return; }
  const a = (agents || []).find(x => (x.slug === key || x.id === key) && consoleOpenable(x));
  if (!a) { consoleUnmark(); toast(`No agent of yours called "${key}" to open.`); return; }
  if ($('consoleDlg').open && consoleAgentId === a.id) return;
  void openGateway(a.id, a.slug);
}
addEventListener('hashchange', consoleFromHash);
function consoleShow(id) {
  $('consoleApproveBtn').disabled = false;
  // The old lone frame, before any tab owned it.
  for (const f of $('consoleFrames').querySelectorAll('iframe')) if (!consoleTabs.some(t => t.frame === f)) f.remove();
  for (const t of consoleTabs) {
    if (!t.frame) continue;
    const on = t.id === id;
    if (!on && !t.frame.hidden) consoleStopTalk(t);
    if (!t.frame) continue;
    t.frame.hidden = !on;
    if (on) { t.frame.id = 'consoleFrame'; t.used = Date.now(); try { localStorage.setItem('hb-console-last', id); } catch {} } else t.frame.removeAttribute('id');
  }
  $('consoleCover').hidden = true;
}
/** Keep ordinary chat tabs loaded, but retire a voice call before its controls disappear. */
function consoleStopTalk(t) {
  const frame = t.frame;
  if (!frame) return;
  const unload = () => { if (t.frame === frame) { consoleUnload(t); renderConsoleTabs(); } };
  let stop;
  try {
    stop = frame.contentWindow?.__hatchabotStopTalk;
    if (typeof stop !== 'function') {
      // A document loaded before the shim changed can still have an active call.
      const active = [...(frame.contentDocument?.querySelectorAll('openclaw-chat-pane') || [])]
        .some(p => p.state?.realtimeTalkSession || p.state?.realtimeTalkActive);
      if (active) unload();
      return;
    }
  } catch { return; } // a foreign/error document cannot expose the same-origin Talk controller
  try {
    const result = stop();
    if (!result?.stopped) unload();
    void Promise.resolve(result?.done).then(ok => { if (!ok) unload(); }).catch(unload);
  } catch { unload(); }
}
function consoleUnload(t) { if (!t?.frame) return; t.frame.src = 'about:blank'; t.frame.remove(); t.frame = null; t.url = null; }
function consoleUnloadAll() {
  for (const t of consoleTabs) consoleUnload(t);
  // One empty frame keeps $('consoleFrame') valid for whoever opens next (a guest's single console).
  if (!$('consoleFrame')) $('consoleFrames').insertAdjacentHTML('afterbegin', '<iframe id="consoleFrame" title="Agent console" src="about:blank"></iframe>');
  else $('consoleFrame').src = 'about:blank';
}
/** The console bar's icon-only links to the chat apps that reach agent `a` (agentChannelLinks, in home.js). */
function renderConsoleChannels(a) {
  const box = $('consoleChans');
  if (!box) return;
  box.innerHTML = html`${agentChannelLinks(a).map((l) =>
    html`<button class="cbtn" title="Open this agent in ${V2_CHAN_LABEL[l.kind]}" aria-label="Open this agent in ${V2_CHAN_LABEL[l.kind]}" ${onAction('click', 'openInNewTab', [`${l.url ?? ''}`])}>${raw(chanIcon(l.kind)) /* the page's own pictures (V2_MARK_SVG) */}</button>`)}`;
}
/**
 * Switch to an agent already loaded in a tab. `view`: a named
 * destination (openGateway's), which navigates even a loaded tab, before what is shown counts as read.
 */
function consoleSwitchTo(t, view) {
  const id = t.id;
  consoleShow(id);
  const a = (agents || []).find(x => x.id === id);
  if (view) { t.url = consoleViewUrl(id, t.slug, view, t.url); t.frame.src = t.url; }
  consoleAgentId = id; consoleUrl = t.url;
  $('consoleTitle').textContent = a?.name || t.slug;
  $('consoleGearBtn').style.display = '';
  $('consoleApproveBtn').hidden = true;
  $('consoleProps').hidden = true;
  renderConsoleChannels(a);
  renderConsoleTabs();
  consoleMark(id);
  markConsoleSeen(id);
}
function closeConsoleTab(id) {
  const i = consoleTabs.findIndex(t => t.id === id);
  if (i < 0) return;
  if (consoleAgentId !== id && consoleTabs[i].frame && !consoleTabs[i].url) consoleAgentId = id; // still opening: it is the one showing
  consoleUnload(consoleTabs[i]);
  consoleTabs.splice(i, 1);
  consoleSaveTabs();
  if (consoleAgentId !== id) { renderConsoleTabs(); return; }
  const next = consoleTabs.filter(t => t.frame && t.url).sort((x, y) => y.used - x.used)[0] ?? consoleTabs[Math.min(i, consoleTabs.length - 1)];
  if (!next) { closeConsole(); return; }
  void openGateway(next.id, next.slug);
}
/** The tab being dragged to another place in the bar (its agent's id), while it is. */
let consoleDragId = null;
/**
 * A tab put at another place in the bar: `to` is its place among the others (0 first). The order is
 * kept with the open tabs (consoleSaveTabs), so it is the same after the console is closed and opened.
 */
function consoleMoveTab(id, to) {
  const from = consoleTabs.findIndex(t => t.id === id);
  if (from < 0) return false;
  const [tab] = consoleTabs.splice(from, 1);
  const at = Math.max(0, Math.min(consoleTabs.length, to));
  consoleTabs.splice(at, 0, tab);
  if (at === from) return false;
  consoleSaveTabs();
  renderConsoleTabs();
  return true;
}
function renderConsoleTabs() {
  const box = $('consoleTabBar');
  // Drawn again under a drag (a poll), the tab in hand is gone and the drag with it: drawn when it ends.
  if (consoleDragId) return;
  box.hidden = consoleGuest || !consoleTabs.length;
  $('consoleAddTab').hidden = consoleGuest;
  box.innerHTML = html`${consoleTabs.map(t => {
    const a = (agents || []).find(x => x.id === t.id);
    const name = a?.name || t.slug, on = t.id === consoleAgentId;
    const go = html`<button type="button" class="ctabgo" data-id="${t.id}" title="${name}${t.frame ? '' : ' — loads when opened'}${consoleTabs.length > 1 ? ' · drag to move it, or Alt+← / Alt+→' : ''}"><span>${name}</span>${a?.unread && !on ? html`<i class="cdot" aria-label="new reply"></i>` : ''}</button>`;
    const close = html`<button type="button" class="ctabx" data-x="${t.id}" aria-label="Close ${name}">×</button>`;
    return html`<div class="ctab${on ? ' on' : ''}${t.frame ? '' : ' cold'}" role="tab" aria-selected="${String(on)}" draggable="true" data-tab="${t.id}">${go}${close}</div>`;
  })}`;
  box.querySelector('.ctab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
$('consoleTabBar')?.addEventListener('click', (e) => {
  const x = e.target.closest('[data-x]'); if (x) { closeConsoleTab(x.dataset.x); return; }
  const go = e.target.closest('[data-id]'); if (!go) return;
  const t = consoleTabs.find(y => y.id === go.dataset.id); if (t) void openGateway(t.id, t.slug);
});

// The tabs in the order you want: drag one onto another (it lands on the side you drop it), or with
// the keyboard on a tab, Alt+← and Alt+→. A phone has no tab bar (its title opens the switcher).
{
  const box = $('consoleTabBar');
  const clear = () => { for (const el of box.querySelectorAll('.dropb, .dropa, .dragging')) el.classList.remove('dropb', 'dropa', 'dragging'); };
  /** The tab under the pointer and whether the pointer is past its middle; none when it is the one in hand. */
  const over = (e) => {
    const el = e.target.closest?.('.ctab');
    if (!el || !consoleDragId || el.dataset.tab === consoleDragId) return null;
    const r = el.getBoundingClientRect();
    return { el, after: e.clientX > r.left + r.width / 2 };
  };
  box?.addEventListener('dragstart', (e) => {
    const el = e.target.closest?.('.ctab');
    if (!el || consoleTabs.length < 2) { e.preventDefault(); return; }
    consoleDragId = el.dataset.tab;
    el.classList.add('dragging');
    if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', el.textContent.trim()); } catch {} }
  });
  box?.addEventListener('dragover', (e) => {
    if (!consoleDragId) return;
    e.preventDefault(); // a drop is allowed anywhere on the bar
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    const o = over(e);
    for (const el of box.querySelectorAll('.dropb, .dropa')) if (el !== o?.el) el.classList.remove('dropb', 'dropa');
    if (o) { o.el.classList.toggle('dropb', !o.after); o.el.classList.toggle('dropa', o.after); }
  });
  box?.addEventListener('drop', (e) => {
    if (!consoleDragId) return;
    e.preventDefault();
    const id = consoleDragId, o = over(e);
    consoleDragId = null; clear();
    if (!o) { renderConsoleTabs(); return; }
    const others = consoleTabs.filter(t => t.id !== id);
    if (!consoleMoveTab(id, others.findIndex(t => t.id === o.el.dataset.tab) + (o.after ? 1 : 0))) renderConsoleTabs();
  });
  // Let go outside the bar, or Escape: nothing moves, and what a poll would have drawn meanwhile is drawn.
  box?.addEventListener('dragend', () => { if (!consoleDragId) return; consoleDragId = null; clear(); renderConsoleTabs(); });
  box?.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    const go = e.target.closest?.('.ctabgo'); if (!go) return;
    e.preventDefault(); e.stopPropagation();
    const id = go.dataset.id, i = consoleTabs.findIndex(t => t.id === id);
    consoleMoveTab(id, i + (e.key === 'ArrowLeft' ? -1 : 1));
    box.querySelector(`.ctabgo[data-id="${CSS.escape(id)}"]`)?.focus();
  });
}

let cswSel = 0;
function openConsoleSwitcher() {
  if (consoleGuest) return;
  $('consoleSwitcher').hidden = false;
  $('cswInput').value = ''; cswSel = 0;
  renderConsoleSwitcher();
  $('cswInput').focus();
}
function closeConsoleSwitcher() { $('consoleSwitcher').hidden = true; }
function consoleSwitcherItems() {
  const q = $('cswInput').value.trim().toLowerCase();
  const open = new Set(consoleTabs.map(t => t.id));
  return (agents || []).filter(a => consoleOpenable(a) && (!q || a.name.toLowerCase().includes(q)))
    .sort((x, y) => (open.has(y.id) - open.has(x.id)) || x.name.localeCompare(y.name, 'en', { numeric: true }))
    .slice(0, 14);
}
function renderConsoleSwitcher() {
  const items = consoleSwitcherItems();
  cswSel = Math.max(0, Math.min(cswSel, items.length - 1));
  const open = new Set(consoleTabs.map(t => t.id));
  $('cswList').innerHTML = items.length ? html`${items.map((a, i) =>
    html`<button type="button" role="option" data-id="${a.id}" class="${i === cswSel ? 'sel' : ''}"><span>${a.name}</span><span class="sub">${a.id === consoleAgentId ? 'open here' : open.has(a.id) ? 'in a tab' : a.hibernatedAt && a.state === 'STOPPED' ? 'asleep' : ''}</span></button>`)}`
    : html`<div class="sub" style="padding:6px 9px">No agent by that name.</div>`;
  $('cswList').querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
}
function consoleSwitcherPick(id) {
  const a = (agents || []).find(x => x.id === id); if (!a) return;
  closeConsoleSwitcher();
  void openGateway(a.id, a.slug);
}
$('cswInput')?.addEventListener('input', () => { cswSel = 0; renderConsoleSwitcher(); });
$('cswInput')?.addEventListener('keydown', (e) => {
  const items = consoleSwitcherItems();
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); cswSel = (cswSel + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % Math.max(items.length, 1); renderConsoleSwitcher(); }
  else if (e.key === 'Enter') { e.preventDefault(); if (items[cswSel]) consoleSwitcherPick(items[cswSel].id); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeConsoleSwitcher(); }
});
$('cswList')?.addEventListener('click', (e) => { const b = e.target.closest('[data-id]'); if (b) consoleSwitcherPick(b.dataset.id); });
$('consoleDlg')?.addEventListener('click', (e) => { if (!$('consoleSwitcher').hidden && !e.target.closest('#consoleSwitcher, #consoleTitle, #consoleAddTab')) closeConsoleSwitcher(); });
/** ⌘K / Ctrl+K opens the switcher — from the panel, from inside a console frame (same origin), and from the home screen. */
function consoleKeys(e) {
  if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return;
  if ($('consoleDlg').open) { if (consoleGuest) return; e.preventDefault(); openConsoleSwitcher(); return; }
  if (document.querySelector('dialog[open]')) return; // another panel is in front
  e.preventDefault(); openConsoleHome(true);
}
/**
 * The header's Consoles button (Chris, 2026-10-07): back to the agent you were
 * talking to, its tabs with it. The first time, your Hatchabot agent, with the
 * switcher open to pick another.
 */
async function openConsoleHome(withSwitcher = false) {
  let last = null;
  try { last = localStorage.getItem('hb-console-last'); } catch {}
  const known = [last, ...consoleSavedTabIds()].map(id => (agents || []).find(a => a.id === id)).find(consoleOpenable);
  const pick = known || (agents || []).find(a => a.ops && consoleOpenable(a)) || (agents || []).find(consoleOpenable);
  if (!pick) { toast('No agent to open yet — make one with ＋ New.'); return; }
  await openGateway(pick.id, pick.slug);
  if ((withSwitcher || !known) && $('consoleDlg').open && !consoleGuest) openConsoleSwitcher();
}
document.addEventListener('keydown', consoleKeys);

// Esc closes a dialog without calling closeConsole(): blank the frame either
// way, or the console's WebSocket and token outlive the panel.
// The close event arrives a moment after close(): a console reopened in that
// gap keeps its frame — closeConsole() already unloaded the old ones.
$('consoleDlg')?.addEventListener('close', () => {
  if ($('consoleDlg').open) return;
  markConsoleSeen(consoleSeenAgent());
  nextConsoleOpening();
  // Only an address this console put there (Esc): after closeConsole() it is
  // gone already, and one in the bar now was set since — a #console= link
  // whose hashchange has not run yet, which clearing left unopened (2026-10-10).
  if (consolePageTitle !== null) consoleUnmark();
  closeConsoleSwitcher(); $('consoleProps').hidden = true;
  consoleUnloadAll(); $('consoleCover').hidden = true;
});

let consoleAgentId = null, consoleUrl = null, consoleGuest = false;
/**
 * A guest's console: the agent whose conversation it shows. consoleAgentId stays null there, so
 * nothing else of the owner's follows it; its seen mark is the guest's own, and does (HB-1139).
 */
let consoleGuestAgentId = null;
/** The agent whose chat the open console shows: the owner's, or the guest's own. */
const consoleSeenAgent = () => (consoleGuest ? consoleGuestAgentId : consoleAgentId);
/**
 * The console shows its chat (HB-1147): not covered (opening, connecting), and on the chat,
 * not another of its pages (its voice settings). By the address it was given, and where it is
 * now when this page may read that: it moves about in itself, and is blank while it loads.
 */
function consoleChatShown() {
  const fr = $('consoleFrame');
  if (!fr || !$('consoleCover').hidden) return false;
  const chat = (href) => /\/console-ui\/chat(?:[/?#]|$)/.test(href);
  if (!chat(fr.getAttribute('src') || '')) return false;
  try { const at = fr.contentWindow?.location?.href; return !!at && at !== 'about:blank' && chat(at); }
  catch { return true; } // a page this one may not read: the address it was given
}
/**
 * OpenClaw's pairing screen in a console frame: true or false by its page, undefined where this
 * page may not read it (HB-1135 review). Every language's screen names the `openclaw devices`
 * command it asks for; English also says "pairing required". Its open shadow roots are read too.
 */
function consolePairingShown(fr) {
  let doc = null;
  try { doc = fr?.contentDocument ?? null; } catch { /* not this page's to read */ }
  if (!doc) return undefined;
  const text = [];
  const walk = (n) => {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) text.push(c.data);
      else if (c.nodeType === 1 && c.tagName !== 'SCRIPT' && c.tagName !== 'STYLE') { if (c.shadowRoot) walk(c.shadowRoot); walk(c); }
    }
  };
  if (doc.body) walk(doc.body);
  return /openclaw devices (?:list|approve)|pairing required/i.test(text.join(' '));
}
async function openGuestConsole(a, sessionKey, ticket) {
  const opening = pageRequest(ticket.ok);
  const problem = await consoleWorkerProblem(a.id);
  if (!opening.ok() || pagePersonAway || pageSignedOut) return;
  if (problem) {
    if ($('consoleDlg').open) closeConsole();
    toast(problem, 16000);
    return;
  }
  const url = `/v1/agents/${a.id}/console-ui/chat?session=${encodeURIComponent(sessionKey)}`;
  consoleUnloadAll(); consoleTabs = [];
  consoleGuest = true;
  consoleAgentId = null; // nothing of the owner's (settings, tabs) follows a guest's console
  consoleGuestAgentId = a.id; // but their own conversation's unread mark does (HB-1139)
  consoleUrl = url;
  $('consoleTitle').textContent = a.name;
  $('consoleGearBtn').style.display = 'none';
  $('consoleApproveBtn').hidden = true;
  $('consoleChans').innerHTML = '';
  $('consoleProps').hidden = true;
  $('consoleCover').hidden = true;
  // Loaded: what its chat shows is read (and every 20 s, and on close: markConsoleSeen).
  $('consoleFrame').addEventListener('load', () => { if (opening.ok() && consoleGuest) markConsoleSeen(a.id); }, { once: true });
  $('consoleFrame').src = url;
  renderConsoleTabs();
  $('consoleDlg').showModal();
}

// What you can see in an open console's chat is read: once it shows, on close,
// and every 20 seconds in between (so a reply that lands while you watch never
// flags). Not its settings, nor while it is still opening (HB-1147).

function markConsoleSeen(id) {
  if (!id || (consoleGuest && id !== consoleGuestAgentId) || !consoleChatShown()) return;
  const a = (agents || []).find(x => x.id === id);
  if (a?.unread) { a.unread = false; renderV2(); }
  api(`/v1/agents/${id}/seen`, { method: 'POST' }).catch(() => {});
}
// Not while the browser tab is hidden: nobody is reading it then (review, 2026-10-09).
function consoleSeenTick() { if ($('consoleDlg')?.open && consoleSeenAgent() && !document.hidden) markConsoleSeen(consoleSeenAgent()); }
setInterval(consoleSeenTick, 20000);
document.addEventListener('visibilitychange', consoleSeenTick); // shown again: what is on screen is read

/**
 * OpenClaw's pairing screen looked for, for a minute: the Approve button while it shows (HB-1135).
 * A frame this page may not read gets the button.
 */
async function consolePairingWatch(frame, stillOurs) {
  for (let i = 0; i < 60 && stillOurs(); i++) {
    if (consolePairingShown(frame) !== false) { $('consoleApproveBtn').hidden = false; return; }
    await sleep(1000);
  }
}
/**
 * The console in a frame says it is connected to its gateway: OpenClaw's app's own word for it
 * (openclaw-app's gateway snapshot, as scripts/shared-host-console.mjs reads it). False where this
 * page may not read it, or it does not say: so a browser is remembered as approved only on what
 * was seen (HB-1278).
 */
function consoleConnected(fr) {
  try { return fr?.contentDocument?.querySelector('openclaw-app')?.context?.gateway?.snapshot?.phase === 'connected'; } catch { return false; }
}
/**
 * Nothing is waiting for approval now: another approval (another tab's, or this page's own) took
 * this browser's request first, so one that came back with nothing approved is no failure (HB-1134 review).
 * Only a definite 0: a read that failed (a 502, the server could not read the requests) is a failure,
 * the button and the reason, not "taken".
 */
async function consoleNothingWaiting(id) {
  try { return (await api(`/v1/agents/${id}/console/pending`)).pending === 0; } catch { return false; }
}

/**
 * Approve this browser without making anyone click. Opening the console IS the
 * consent: the gateway listens on loopback and the only way to it from another
 * machine is this owner-authenticated proxy, so a request that appears while
 * the panel is open was caused by the person looking at it. The request only
 * exists once the console has tried to connect, so watch for it briefly — and
 * only while this panel, for this agent, is still open.
 */
async function autoApproveConsole(id) {
  const frame = $('consoleFrame'), ticket = latest.now('console'), epoch = latest.now('voice'), person = pagePerson;
  const stillOurs = () => $('consoleDlg').open && consoleAgentId === id && $('consoleFrame') === frame && frame.isConnected
    && ticket.ok() && epoch.ok() && person === pagePerson && !pagePersonAway && !pageSignedOut;
  if (!stillOurs()) return;
  // The first time this browser opens this agent, OpenClaw shows a "pairing
  // required" screen until it is approved. Cover it with our own calm
  // "Connecting…" so nobody has to look at that; a browser we've already seen
  // through skips the cover entirely.
  const known = (() => { try { return localStorage.getItem(`hb-console-ok:${id}`) === '1'; } catch { return false; } })();
  const remember = () => { try { localStorage.setItem(`hb-console-ok:${id}`, '1'); } catch {} };
  // Remembered once its console connected with no request: no request alone was a console still
  // loading too, and remembered then, a later open had no cover, and no button when it asked (HB-1278).
  const rememberConnected = () => { if (!known && consoleConnected(frame)) remember(); };
  const uncover = () => { if (stillOurs()) { $('consoleCover').hidden = true; markConsoleSeen(id); } };
  // A browser seen before keeps the "Opening…" spinner openGateway put up (it
  // goes when the frame has loaded); a new one is told about the approval.
  if (!known) consoleCoverSay('Connecting this browser…');
  // The watch ended with nothing approved: the button, which approves a request that comes later
  // (a console slow to load asks after the watch), HB-1135. Only while OpenClaw's pairing screen
  // shows: a console that asks for no pairing (behind a trusted proxy) shows none, and a button
  // there met only "Nothing is waiting". Looked for a minute more, as a slow first load shows it
  // late; a frame this page may not read gets the button.
  const manual = () => consolePairingWatch(frame, stillOurs);
  // Checking is cheap now (a 50 ms file read), so look often, for ~12 s.
  for (let i = 0; i < 40 && stillOurs(); i++) {
    await sleep(300);
    if (!stillOurs()) return;
    let pending = 0;
    try { pending = (await api(`/v1/agents/${id}/console/pending`)).pending || 0; } catch { uncover(); await manual(); return; }
    if (!stillOurs()) return;
    if (!pending) {
      // No request: approved before, or a console still loading. Shown after ~3 s.
      rememberConnected();
      if (i === 10) uncover();
      continue;
    }
    let r;
    try { r = await api(`/v1/agents/${id}/console/approve`, { method: 'POST', body: {} }); } catch { r = undefined; }
    if (!stillOurs()) return;
    // Nothing approved is no pairing, whatever the status: the button, not "seen through" (HB-1134);
    // unless another approval took this browser's request first, and nothing is waiting now.
    const taken = !r?.approved && await consoleNothingWaiting(id);
    if (!stillOurs()) return;
    if (!r?.approved && !taken) {
      // Couldn't do it for them — fall back to the button, which says why.
      uncover();
      $('consoleApproveBtn').hidden = false;
      return;
    }
    // Every request approved: this browser is, and is remembered. Some refused (`failed`), or taken
    // elsewhere: it may still be unpaired, so after the reload its pairing screen brings the button
    // back. Taken for approved, it was left on that screen with no button (HB-1134 review).
    const sure = !!r?.approved && !r.failed;
    if (sure) remember();
    const fr = consoleTabs.find(t => t.id === id)?.frame ?? $('consoleFrame'), again = consoleTabs.find(t => t.id === id)?.url ?? consoleUrl;
    fr.src = 'about:blank';
    setTimeout(() => { if (stillOurs()) fr.src = again; }, 50);
    await sleep(1500); // let the console connect before showing it
    uncover();
    if (!sure) await manual();
    return;
  }
  uncover();
  rememberConnected();
  // No request in the whole watch, from a browser not approved here before: it may yet ask.
  if (!known) await manual();
}

async function approveConsoleBrowser(btn) {
  const id = consoleAgentId, frame = $('consoleFrame'), url = consoleUrl, ticket = latest.now('console'), epoch = latest.now('voice'), person = pagePerson;
  const current = () => $('consoleDlg').open && consoleAgentId === id && $('consoleFrame') === frame && frame.isConnected
    && ticket.ok() && epoch.ok() && person === pagePerson && !pagePersonAway && !pageSignedOut;
  if (!current()) return;
  /** Not sure the approval was this browser's: its pairing screen is looked for once it has reloaded. */
  let watch = false;
  await withBusy(btn, async () => {
    let r, err;
    try { r = await api(`/v1/agents/${id}/console/approve`, { method: 'POST', body: {} }); } catch (e) { err = e; }
    if (!current()) return;
    // Nothing approved, and nothing waiting now (a 409 "Nothing is waiting" among them): another
    // approval took this browser's request first (another tab's, or the page's own), which is no
    // failure to show (HB-1134 review).
    const taken = !r?.approved && await consoleNothingWaiting(id);
    if (!current()) return;
    if (r?.approved || taken) {
      // Some refused: this browser's may be among them, so it is not said to be approved (HB-1134 review).
      if (r?.approved) toast(r.failed ? `Approved ${r.approved === 1 ? 'one' : r.approved} of the ${r.approved + r.failed} browsers waiting — if this one still asks, press Approve again.` : 'Approved — reconnecting.', r.failed ? 9000 : undefined);
      btn.hidden = true;
      // Reload with the token still in the fragment, so it connects on its own.
      frame.src = 'about:blank';
      setTimeout(() => { if (current()) frame.src = url; }, 50);
      // Some refused (`failed`), or taken elsewhere: the button comes back if its pairing screen does.
      watch = !r?.approved || !!r.failed;
    } else {
      // A request found and not approved stays on the button (HB-1134); it was "Nothing to approve."
      toast(err ? err.message : 'This browser was not approved. Try again in a moment.', 9000);
    }
  }, { current });
  if (!watch) return;
  await sleep(1500);
  await consolePairingWatch(frame, current);
}

/**
 * The console's size, by dragging (2026-11-19). The dialog is centred, so a
 * drag sets the size about its middle: twice the pointer's distance from the
 * centre, which keeps the dragged edge under the pointer. The size is kept in
 * this browser; the stylesheet caps it to the window and ignores it on a phone.
 */
const CONSOLE_SIZE_KEY = 'hb-console-size', CONSOLE_MIN_W = 480, CONSOLE_MIN_H = 360;
function consoleApplySize(w, h) {
  const d = $('consoleDlg');
  if (!(Number.isFinite(w) && Number.isFinite(h))) { d.classList.remove('sized'); d.style.removeProperty('--cw'); d.style.removeProperty('--ch'); return; }
  d.style.setProperty('--cw', `${Math.round(Math.max(CONSOLE_MIN_W, w))}px`);
  d.style.setProperty('--ch', `${Math.round(Math.max(CONSOLE_MIN_H, h))}px`);
  d.classList.add('sized');
}
function consoleResizeRestore() {
  try {
    const s = JSON.parse(localStorage.getItem(CONSOLE_SIZE_KEY) || 'null');
    if (Array.isArray(s) && s.length === 2) consoleApplySize(Number(s[0]), Number(s[1]));
  } catch { /* a private window, or a value that is not a size: the usual size */ }
}
function consoleResizeInit() {
  const d = $('consoleDlg');
  consoleResizeRestore();
  for (const g of d.querySelectorAll('.cgrip')) {
    g.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const edge = g.dataset.edge, r0 = d.getBoundingClientRect();
      const cx = r0.left + r0.width / 2, cy = r0.top + r0.height / 2;
      let w = r0.width, h = r0.height;
      try { g.setPointerCapture(e.pointerId); } catch { /* the pointer is gone already */ }
      d.classList.add('resizing');
      const move = (ev) => {
        if (/[lr]/.test(edge)) w = Math.min(innerWidth - 16, Math.max(CONSOLE_MIN_W, 2 * Math.abs(ev.clientX - cx)));
        if (edge.includes('b')) h = Math.min(innerHeight - 16, Math.max(CONSOLE_MIN_H, 2 * Math.abs(ev.clientY - cy)));
        consoleApplySize(w, h);
      };
      const done = () => {
        g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', done); g.removeEventListener('pointercancel', done);
        d.classList.remove('resizing');
        try { localStorage.setItem(CONSOLE_SIZE_KEY, JSON.stringify([Math.round(w), Math.round(h)])); } catch { /* a private window */ }
      };
      g.addEventListener('pointermove', move); g.addEventListener('pointerup', done); g.addEventListener('pointercancel', done);
    });
    g.addEventListener('dblclick', () => {
      consoleApplySize(NaN, NaN);
      try { localStorage.removeItem(CONSOLE_SIZE_KEY); } catch { /* a private window */ }
    });
  }
}
consoleResizeInit();

/** Only named console destinations are accepted; authentication stays in the existing fragment. */
function consoleViewUrl(id, slug, view, existing = '') {
  const fragment = existing.includes('#') ? existing.slice(existing.indexOf('#')) : '';
  const session = encodeURIComponent(`agent:${slug}:main`);
  return view === 'voice-settings' ? `/v1/agents/${id}/console-ui/settings/talk${fragment}`
    : `/v1/agents/${id}/console-ui/chat?session=${session}${fragment}`;
}
/** The console's wait for its page to load (openGateway): one at a time. */
let consoleLoadWait = 0;
function nextConsoleOpening() {
  renewDialogOpening($('consoleDlg'));
  return latest('console');
}
async function openGateway(id, slug, view) {
  if (view !== undefined && view !== 'voice-settings' && view !== 'chat') return toast('That console view is not available.');
  const epoch = latest.now('voice'), person = pagePerson;
  const viewAllowed = () => !view || (epoch.ok() && person === pagePerson && !pagePersonAway && !pageSignedOut && !!v2Find(id) && v2Mine(v2Find(id)));
  if (!viewAllowed()) return;
  if (view) slug = v2Find(id).slug;
  // OpenClaw's own Control UI: an ADMIN console with a terminal, not a chat
  // window — whoever opens it has shell inside the agent's container. Hence
  // owner-only, and hence the ⋯ menu rather than the card's main row.
  //
  // It requires a browser SECURE CONTEXT: it uses WebCrypto for device
  // identity, which browsers expose only over https:// or localhost. Tailscale
  // encrypting the wire doesn't count — the browser judges by the URL scheme
  // alone. Without it the tab loads and then reports a bare "Could not
  // connect", which is a genuinely baffling thing to hand someone, so say it
  // up front instead.
  if (!window.isSecureContext) {
    // WebCrypto (device identity) is exposed only in a secure context, which
    // the browser judges by the page's URL scheme — you're on plain http.
    const httpsHere = location.protocol === 'http:' && location.hostname !== 'localhost'
      ? `https://${location.host}` : null;
    toast(
      "OpenClaw's console needs a secure context — this tab is on plain http. " +
      (httpsHere
        ? `Reopen Hatchabot at ${httpsHere} (the https version of this address) and it'll work.`
        : 'Open Hatchabot at its https Tailscale address (or http://localhost on the host itself), then try again.'),
      16000,
    );
    return;
  }
  // Plain opens keep the cached place. An explicit destination must navigate even an existing tab.
  const cached = $('consoleDlg').open && !consoleGuest && consoleTabs.find(t => t.id === id && t.frame && t.url);
  consoleOpening++;
  if (!cached) consoleTabFor(id, slug);
  // A newer pick (another tab, the switcher) or closing this tab supersedes
  // this open while it waits on the network: it then stops, rather than take
  // the panel back when its answer lands.
  const ticket = nextConsoleOpening();
  const current = () => $('consoleDlg').open && ticket.ok() && consoleTabs.some(t => t.id === id && t.frame) && viewAllowed();
  // The panel opens NOW, with a spinner: the access and gateway reads below,
  // and then the console's own load, took seconds on a slow link, during
  // which a tap on the icon seemed to do nothing (Chris, 2026-10-23).
  const opening = (agents || []).find(x => x.id === id);
  if (!$('consoleDlg').open) {
    $('consoleTitle').textContent = opening?.name || slug;
    $('consoleGearBtn').style.display = 'none';
    $('consoleApproveBtn').hidden = true;
    $('consoleProps').hidden = true;
    consoleCoverSay('Opening the console…');
    $('consoleDlg').showModal();
  } else consoleCoverSay('Opening the console…');
  const request = openingRequest($('consoleDlg'), undefined, ticket);
  try {
    const problem = await consoleWorkerProblem(id);
    if (!current()) return;
    if (problem) { closeConsole(); toast(problem, 16000); return; }
    if (cached) { consoleSwitchTo(cached, view); return; }
    // A sleeping agent is woken first, with the cover saying so — the proxy's
    // own wake used to time out before the gateway answered (2026-09-26).
    const sleeper = (agents || []).find(x => x.id === id);
    if (sleeper?.hibernatedAt && sleeper.state === 'STOPPED') {
      $('consoleTitle').textContent = sleeper.name;
      consoleCoverSay('Waking it up — about a minute…');
      $('consoleFrame').src = 'about:blank';
      if (!$('consoleDlg').open) $('consoleDlg').showModal();
      try { await api(`/v1/agents/${id}/wake`, { method: 'POST', body: {} }); }
      catch (e) { if (current()) $('consoleCover').lastElementChild.textContent = `Could not wake it: ${e.message}`; return; }
      for (let i = 0; i < 150; i++) {
        await sleep(1000);
        if (!current() || !$('consoleDlg').open) return;
        // "reachable" is the gateway answering at all; its own ok can be false with a plugin warning.
        try { const h = await api(`/v1/agents/${id}/health`); if (h.reachable || h.healthy || h.ok) break; } catch { /* not yet */ }
      }
      $('consoleCover').lastElementChild.textContent = 'Connecting this browser…';
      await refresh(false);
    }
    // A rebuilt agent's console knows people by name (the console with
    // identities): no token rides in the address — Hatchabot's proxy says who
    // you are. One not rebuilt yet still takes the token, as before.
    let access = null;
    try { access = await api(`/v1/agents/${id}/console/access`, { signal: request.signal, requestSession: request }); } catch { access = null; }
    if (!current()) return;
    const g = access?.console === 'identity' ? null : await api(`/v1/agents/${id}/gateway`, { signal: request.signal, requestSession: request });
    // Proxied same-origin through the control plane so the gateway port can
    // stay bound to the host's loopback. Pass ONLY the token: the Control UI
    // derives its gateway from the page it was served from, and handing it an
    // explicit gatewayUrl instead parks it behind a "Change Gateway URL"
    // confirmation that also withholds the token.
    //
    // Open straight on the agent's own conversation. Each container also holds
    // OpenClaw's built-in default agent, "main" — unused, with its own empty
    // workspace — and the console's bare address lands there, which looked
    // like the agent had forgotten everything said on Telegram. Telegram DMs
    // live in `agent:<slug>:main` (OpenClaw's agent id is always the slug).
    if (!current()) return;
    const url = consoleViewUrl(id, slug, view, g ? `#token=${encodeURIComponent(g.token)}` : '');
    // In the app, not a new tab: the proxy now permits framing by this origin
    // (and still refuses every other one).
    const a = (agents || []).find(x => x.id === id);
    $('consoleTitle').textContent = a?.name || slug;
    consoleGuest = false;
    $('consoleGearBtn').style.display = '';
    renderConsoleChannels(a);
    const fr = $('consoleFrame');
    // The spinner stays until the console's page has loaded (or 15 s): a blank
    // frame for several seconds looked like nothing had happened.
    consoleCoverSay('Opening the console…');
    // Shown: what its chat shows is read then, not while it is covered (HB-1147). Its 15 s wait goes once the page has
    // loaded, another open starts, or the console closes: left to run, it took down a later open's cover early (HB-1403).
    let wait = 0;
    const loaded = () => {
      clearTimeout(wait); fr.removeEventListener('load', loaded);
      if (consoleLoadWait === wait) consoleLoadWait = 0;
      if (current() && consoleAgentId === id && $('consoleCover').lastElementChild.textContent === 'Opening the console…') { $('consoleCover').hidden = true; markConsoleSeen(id); }
    };
    fr.addEventListener('load', loaded, { once: true });
    clearTimeout(consoleLoadWait);
    wait = consoleLoadWait = setTimeout(loaded, 15000);
    fr.src = url;
    const tab = consoleTabs.find(t => t.id === id); if (tab) tab.url = url;
    $('consoleApproveBtn').hidden = true;
    if (!$('consoleDlg').open) $('consoleDlg').showModal();
    // A new browser has to be approved once. OpenClaw's own instruction ("run
    // this on the Gateway host") means a shell inside the container, which is
    // no use from a laptop — so look for the request and offer to approve it.
    consoleAgentId = id;
    consoleUrl = url;
    renderConsoleTabs();
    consoleMark(id);
    void autoApproveConsole(id);
  } catch (e) {
    if (!current()) return;
    // The panel is open with the spinner: say what went wrong there, not only in a toast.
    consoleCoverSay(`Could not open it: ${e.message}`);
    toast(e.message);
  }
  finally { consoleOpening--; }
}
/** Show the console's cover (the spinner and a line of text) over the frame. */
function consoleCoverSay(text) {
  const c = $('consoleCover');
  c.lastElementChild.textContent = text;
  c.hidden = false;
}


function closeConsole(markSeen = true) {
  nextConsoleOpening();
  clearTimeout(consoleLoadWait); consoleLoadWait = 0;
  if (markSeen) markConsoleSeen(consoleSeenAgent()); // what it showed, before its frames go (the close event comes after)
  // Drop the frames so their WebSockets close and the tokens leave the DOM.
  consoleUnloadAll();
  closeConsoleSwitcher();
  consoleUnmark(); // now, not from the late close event (which skips while another console opens)
  $('consoleDlg').close();
}

registerPageHooks('console', {
  fleetReceived() {
    consoleFleet = pageRequest();
    if ($('consoleDlg')?.open && !consoleGuest) renderConsoleTabs();
    if (location.hash.includes('console=') && !consoleHashTried) consoleFromHash();
  },
  accountDialogsClosing(changingAccount) {
    consoleAgentId = consoleGuestAgentId = consoleUrl = null;
    consoleGuest = false;
    if ($('consoleDlg').open) closeConsole(false); else consoleUnloadAll();
    if (changingAccount) consoleTabs = [];
  },
});

registerActions({
  approveConsoleBrowser, closeConsole, openConsoleHome, openConsoleSwitcher, openGateway,
});
