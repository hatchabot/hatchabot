// web/app/settings.js: Settings: its tabs, opening it at one (openAiDlg), Advanced, and what every agent is told about you. Each tab's own code is its own script's: sources.js (the AI sources), keys.js (the AI tab's keys), classes.js, messaging.js, hosts.js, backups.js, security.js; Bulk actions are bulk.js's.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: initSettingsAdvanced, openAiDlg, settingsAdvFolded, TABS, V2_SETTINGS_HEAD, v2Sectionise */

// ---- AI sources -------------------------------------------------------------

const TABS = { ai: 'paneAi', classes: 'paneClasses', hosts: 'paneHosts', pool: 'panePool', discord: 'paneDiscord', slack: 'paneSlack', servers: 'paneServers', conn: 'paneConn', access: 'paneAccess', backups: 'paneBackups', runtime: 'paneRuntime', security: 'paneSecurity', operator: 'paneOperator' };

/**
 * The Settings panel's tabs, grouped by what people come to do:
 * "You" joins the account and the operator profile; Messaging joins the spare
 * bots of Telegram, Slack and Discord, one at a time; Hosts joins runners and other servers.
 * Old deep links (openAiDlg('hosts'), openAiDlg('discord')) land on their
 * group, scrolled to their part.
 */
const V2_SETTINGS = [
  ['people', 'You', ['access', 'operator']],
  ['ai', 'AI', ['ai']],
  ['classes', 'Classes', ['classes']],
  // One tab for the three chat apps (the owner, 2026-11-07), Telegram first:
  // each is a pool of spare bots drawn the same way, so they read as one place.
  // It shows one of them at a time, picked from a list (v2SettingsShown).
  ['messaging', 'Messaging', ['pool', 'slack', 'discord']],
  ['conn', 'Connections', ['conn']],
  // Runners only: the household's way to add a machine. Other servers moved to Advanced (v2.157.0).
  ['machines', 'Hosts', ['hosts']],
  ['backups', 'Backups', ['backups']],
  ['security', 'Security', ['security']],
  // Last: what only several servers, or your own runtime images, need. Its
  // parts are folded drawers (initSettingsAdvanced), shut until opened.
  ['advanced', 'Advanced', ['advanced', 'servers', 'runtime', 'derived']],
];
/** Tab names that are gone, and the pane they open now: old links keep working. */
const V2_SETTINGS_ALIAS = { images: 'runtime', telegram: 'pool' };
// Messaging's panes have none: it shows one at a time, named in its list.
const V2_SETTINGS_HEAD = { access: 'Your account', operator: 'About you' };
let v2SettingsGroup = 'ai';
/**
 * The panes of group g to show. Messaging shows one app at a time (the owner,
 * 2026-11-09: all three were "too much on one screen"): the one a link names
 * (openAiDlg('discord')), else the one shown last, remembered per browser.
 */
const V2_MSG_KEY = 'hb-settings-messaging';
function v2SettingsShown(g, name) {
  if (g[0] !== 'messaging') return g[2];
  let pick = g[2].includes(name) ? name : null;
  if (!pick) { try { pick = localStorage.getItem(V2_MSG_KEY); } catch { /* a private window */ } }
  if (!g[2].includes(pick)) pick = g[2][0];
  try { localStorage.setItem(V2_MSG_KEY, pick); } catch { /* a private window */ }
  return [pick];
}
/**
 * Wrap each heading-delimited run of a settings pane in a card, so a tab reads
 * as sections with edges instead of one scroll. Done in the DOM rather than in
 * the markup so both looks share one source, and idempotent — panes are shown
 * again every time you switch tabs.
 */
function v2Sectionise(pane, isBreak = (kid) => kid.tagName === 'H4') {
  if (!pane || pane.dataset.sectioned === '1') return;
  pane.dataset.sectioned = '1';
  let run = [];
  const flush = () => {
    if (!run.length) return;
    const card = document.createElement('div');
    card.className = 'v2card';
    run[0].before(card);
    for (const n of run) card.append(n);
    run = [];
  };
  for (const kid of [...pane.children]) {
    if (isBreak(kid)) flush();
    run.push(kid);
  }
  flush();
}

function showTab(name) {
  name = V2_SETTINGS_ALIAS[name] ?? name;
  const g = V2_SETTINGS.find(([k, , panes]) => k === name || panes.includes(name)) ?? V2_SETTINGS[0];
  v2SettingsGroup = g[0];
  const shown = v2SettingsShown(g, name);
  // Each pane's loader; a folded Advanced drawer loads when it is opened.
  for (const pane of shown) { if (!settingsAdvFolded(pane)) loadSettingsPane(pane); v2Sectionise($(TABS[pane])); }
  for (const [key, pane] of Object.entries(TABS)) $(pane).hidden = !shown.includes(key);
  // A pane alone needs no heading: the tab, or the Messaging list, names it.
  for (const h of document.querySelectorAll('.v2settingshead')) h.hidden = shown.length < 2;
  $('v2MsgPick').hidden = g[0] !== 'messaging';
  if (g[0] === 'messaging') $('v2MsgApp').value = shown[0];
  $('v2SettingsTabs').innerHTML = html`${V2_SETTINGS.map(([k, label]) =>
    html`<button class="tab" role="tab" aria-selected="${String(k === g[0])}" ${onAction('click', 'showTab', [`${k}`])}>${label}</button>`)}`;
  settingsAdvUnfold(name);
  // On a phone the row scrolls: keep the open tab (Advanced is last) in sight —
  // after the dialog has opened (openAiDlg shows the tab first).
  setTimeout(() => $('v2SettingsTabs').querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }), 0);
  // A link to a later part of a joined tab (openAiDlg('runtime')) lands on that part, not on the tab's top.
  // After the row's: its "nearest" would scroll the panel back up to the tabs.
  if (shown.indexOf(name) > 0) setTimeout(() => $(TABS[name])?.scrollIntoView?.({ block: 'start' }), 0);
}
function loadSettingsPane(name) {
  if (name === 'access') { void loadAccounts(); void loadSecondFactor(); void loadReach(true); }
  if (name === 'classes') loadClasses();
  if (name === 'conn') loadConnections();
  if (name === 'hosts') { loadHosts(); loadEmbedder(); void loadEmbedFleet(); loadRebuildSection(); }
  if (name === 'pool') loadPool();
  if (name === 'discord') void loadPoolPane('discord');
  if (name === 'slack') void loadPoolPane('slack');
  if (name === 'backups') loadBackups();
  if (name === 'runtime' || name === 'derived') loadRuntime(); // also fills the derived list
  if (name === 'security') { loadPosture(); void loadCliTokens(); void loadAccessMap(); }
  if (name === 'operator') loadOperator();
}

// ---- Settings → Advanced (v2.157.0) ------------------------------------------
// What only several Hatchabot servers, or your own runtime images, need: one
// tab, last, whose parts are folded drawers — shut until opened, and each
// remembered per browser. A folded part does not load.
const SETTINGS_ADV = [
  ['servers', 'Other Hatchabot servers', 'separate servers, each with its own dashboard: move an agent to one'],
  // Not "promote": a pin of HATCHABOT_IMAGE turns Promote off, and the setting makes one the default then (HB-1256).
  ['runtime', 'Runtime images', 'the OpenClaw your agents run: try a newer one on one agent, then make it the default'],
  ['derived', 'Derived images', 'the base image plus extra packages, for an agent that needs them'],
];
const SETTINGS_ADV_KEY = 'hb-settings-adv';
function settingsAdvOpenSet() {
  try { const v = JSON.parse(localStorage.getItem(SETTINGS_ADV_KEY) || '[]'); return new Set(Array.isArray(v) ? v : []); }
  catch { return new Set(); }
}
/** True for an Advanced part that is folded: its loader waits until it is opened. */
function settingsAdvFolded(pane) {
  const d = $('advPart-' + pane);
  return !!d && !d.open;
}
function settingsAdvToggled(d) {
  const pane = d.dataset.pane, open = settingsAdvOpenSet();
  if (d.open) open.add(pane); else open.delete(pane);
  try { localStorage.setItem(SETTINGS_ADV_KEY, JSON.stringify([...open])); } catch { /* a private window */ }
  if (d.open && v2SettingsGroup === 'advanced' && $('aiDlg').open) loadSettingsPane(pane);
}
/** A link to a part (openAiDlg('servers'), the old 'images' tab…) lands on it unfolded. */
function settingsAdvUnfold(name) {
  const d = $('advPart-' + name);
  if (!d) return;
  d.open = true; // its toggle event loads it (when it was folded) and remembers it
  setTimeout(() => d.scrollIntoView?.({ block: 'nearest' }), 0);
}
function initSettingsAdvanced() {
  const open = settingsAdvOpenSet();
  $('paneOperator').insertAdjacentHTML('afterend', html`<section id="paneAdvanced" role="tabpanel" hidden data-sectioned="1">
    <div class="sub">For running several Hatchabot servers, and building your own runtime images. A household needs none of this.</div>
    ${SETTINGS_ADV.map(([pane, title, what]) => html`<details class="sec-drawer" id="advPart-${pane}" data-pane="${pane}"${open.has(pane) ? html` open` : ''} ${onAction('toggle', 'settingsAdvToggled', [{ $: 'el' }])}>
      <summary><b>${title}</b> <span class="sub">— ${what}</span></summary></details>`)}
  </section>`);
  for (const [pane] of SETTINGS_ADV) $('advPart-' + pane).append($(TABS[pane]));
  TABS.advanced = 'paneAdvanced';
  // Automatic rebuilds say when THIS machine rebuilds its agents — every owner's
  // choice, not image building — so they sit with the machine, under Hosts, after
  // Add a runner (which stays the first thing to do there). Its heading moves up a
  // level so the section is a card of its own; both hide for everyone else.
  const rb = $('rbSection'), head = rb.querySelector('h4');
  head.id = 'rbHead'; head.hidden = rb.hidden;
  $('paneHosts').append(head, rb);
}

/** What the server already has, so Save is offered only when there is something
 *  to save — a live button that does nothing reads as a failure. */
let operatorSaved = null, operatorPending = null;
/** The revision of the text the box was written from (null: none was there): saved on another page since, a save is refused (HB-2208). */
let operatorBase = null;
let operatorWrites = Promise.resolve();
function syncOperatorBtn() {
  const btn = $('operatorSaveBtn'); if (!btn) return;
  const baseline = operatorPending ?? operatorSaved;
  const same = baseline !== null && $('operatorText').value === baseline;
  btn.disabled = same;
  btn.title = same && operatorPending === null ? 'Already applied to your agents — edit the text to save again.' : '';
}
async function loadOperator() {
  $('operatorErr').textContent = '';
  $('operatorChangedRow').hidden = true;
  const box = $('operatorText'), shown = box.value, saves = latest.now('operatorSave');
  const readTurn = latest('operatorRead'), saving = operatorPending !== null;
  // A save under way when it was asked, or pressed since: the read may be of
  // the text from before the save, and put back over the saved text with
  // Save on, it was a press away from undoing the save. The save's own
  // answer says what is kept.
  const current = () => readTurn.ok() && !saving && saves.ok();
  try {
    const got = await api('/v1/operator-profile'), read = got.content || '';
    if (current()) {
      operatorSaved = read;
      // Typed in while it was read: what is typed stays, an edit not saved yet (HB-0898), of the text it was typed over.
      if (box.value === shown) { box.value = read; operatorBase = got.revision; }
    }
  } catch (e) {
    if (current()) { $('operatorErr').textContent = e.message; operatorSaved = null; }
  }
  syncOperatorBtn();
}
/**
 * Save the box over the text it was written from. Saved on another page since, nothing is, what was typed stays, and
 * #operatorChangedRow offers the newer text or this one over it, as the file editor does (HB-2208). `over`: that second answer.
 */
async function saveOperator(over = false) {
  $('operatorSaveBtn').disabled = true; $('operatorErr').textContent = '';
  $('operatorChangedRow').hidden = true;
  // The text sent: the box stays open while it saves, and what is typed after
  // the press is an edit of its own, not saved yet. Putting the saved text
  // back over it lost it without a word (HB-0898).
  const box = $('operatorText'), sent = box.value;
  const turn = latest('operatorSave'), session = pageRequest();
  operatorPending = sent;
  // Keep the session and draft from the press. Send the next write only once
  // the preceding PUT has settled, even when its response was an error.
  const writing = operatorWrites.then(() => api('/v1/operator-profile', {
    method: 'PUT', body: { content: sent, ...(!over && { expectedRevision: operatorBase }) }, requestSession: session,
  })).then((r) => { if (session.ok()) operatorBase = r.revision; return r; }); // the next write is over this one
  operatorWrites = writing.catch(() => {});
  try {
    const r = await writing;
    if (!session.ok()) return;
    operatorSaved = r.content;
    if (!turn.ok()) return;
    if (box.value === sent) box.value = r.content;
    toast(`Saved — applying to ${r.pushing} running agent${r.pushing === 1 ? '' : 's'} in the background${r.pushing === 0 ? ' (stopped agents get it on next start)' : ''}.`, 7000);
  } catch (e) {
    if (!session.ok() || !turn.ok()) return;
    if (e.code !== 'changed') { $('operatorErr').textContent = e.message; return; }
    $('operatorChangedText').textContent = `${e.message} What you typed is still here.`;
    $('operatorChangedRow').hidden = false;
  } finally { if (turn.ok()) { operatorPending = null; syncOperatorBtn(); } }
}
/** The text as it is now, in place of what was typed: asked first. */
async function openNewerOperator() {
  if (await askConfirm('Your changes to “About you” are not saved. Open the newer one and lose them?', { yes: 'Discard changes', danger: true })) return loadOperator();
}

// Status for Settings → Messaging → Telegram. Prefer the bot's own heartbeat (it says alive
// vs offline, mode, LLM); fall back to the cli-token heuristic for a bot that
// predates heartbeats and hasn't been restarted yet.
$('aiDlg')?.addEventListener('close', () => { if (!$('aiDlg').open) renewDialogOpening($('aiDlg')); });
async function openAiDlg(tab) {
  $('aiErr').textContent = '';
  if (!$('aiDlg').open) { renewDialogOpening($('aiDlg')); forgetSourceRows(); } // closing without Save drops an edit, as it always has
  // Deep-link the tab so "add a server first" can land you where the work is,
  // rather than on a page you then have to hunt through.
  $('aiDlg').showModal();
  showTab(tab || 'ai');
  void loadSourceUsage(); // fresh usage figures for the AI sources tab
  aiKindChanged();      // populate the model dropdown + prefill for the current kind
  // Re-read account flags (hostOwner etc.) — they gate admin buttons in this
  // dialog and a page opened before a deploy would otherwise carry stale ones.
  await loadMyAccount().catch(() => {});
  renderAiList();       // instant paint (dropdowns fall back to text until models load)
  loadMediaKey();
  loadSearchKey();
  loadClasses();
  renderPeers();
  // Fetch what each of your sources offers, then re-render so the model fields
  // become dropdowns instead of text boxes. Refetched EVERY time this opens (no
  // cache): the runtime's catalog is the source of truth and it can change under
  // us — a stale list is how an unservable model stays pickable.
  const cleaned = [];
  await Promise.all(profiles.filter(p => p.mine !== false).map(async p => {
    try {
      const r = await api(`/v1/ai-profiles/${p.id}/available-models`);
      availableModels[p.id] = r.models ?? [];
      availableSource[p.id] = r.source;
      staleModels[p.id] = r.stale ?? [];
      // Auto-clean: drop models this source lists that its runtime does not
      // serve. Only ever acts on a confident live answer ('runtime'), never on
      // the offline curated fallback, so a hiccup can't prune a working menu.
      const junk = (r.source === 'runtime' ? (r.stale ?? []) : []).filter(m => m !== p.model);
      if (junk.length) {
        const keep = [p.model, ...(p.models ?? [])].filter(m => m && !junk.includes(m));
        try {
          // With the list it was worked out from (HB-1763 review 1): another window's edit stays.
          await api(`/v1/ai-profiles/${p.id}`, { method: 'PATCH', body: { models: [...new Set(keep)], modelsWas: p.models ?? [] } });
          cleaned.push(`${p.name}: removed ${junk.join(', ')}`);
        } catch { /* leave the menu alone if the write fails */ }
      }
    } catch { availableModels[p.id] = []; staleModels[p.id] = []; }
  }));
  if (cleaned.length) {
    if (!await readProfiles().catch(() => undefined)) return;
    toast(`Cleaned models no longer served — ${cleaned.join(' · ')}`, 9000);
  }
  if ($('aiDlg').open) renderAiList();
}

registerActions({
  openAiDlg, openNewerOperator, saveOperator, settingsAdvToggled, showTab, syncOperatorBtn,
});
