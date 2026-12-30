// web/app/sheet.js: an agent's settings sheet: its tabs and panes (renderV2Pane), keeping it current while open (v2RefreshSheet), Apps in agents and running an app from a repo, usage, files, members, web chat, Telegram.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: chanApplyNote, closeSheetFor, forgetUsageCache, openV2Agent, openWebChat, restorePaneFields,
   scheduleSession, sheetSession, V2_SHEET_FORMS, V2_TAB_FOR_EDIT, v2AgentId, v2KeepsChoice, v2Leave,
   v2RefreshSheet, v2RemoveTelegram, v2SheetBaseline, v2SheetSaving, v2SheetSay, v2UnsavedTabs */

// ---- the settings sheet ----------------------------------------------------------------
let v2AgentId = null, v2Tab = 'overview';
const V2_TABS = [['overview', 'Overview'], ['personality', 'Personality'], ['ai', 'AI'], ['knowledge', 'Data'], ['files', 'Files'], ['messaging', 'Telegram'], ['channels', 'Discord'], ['slack', 'Slack'], ['sharing', 'Sharing'], ['schedule', 'Schedule'], ['usage', 'Usage'], ['advanced', 'Advanced']];
/** Where each edit section lives in the sheet (so every old deep link,
 *  e.g. "fill its Setup values", still lands in the right place). */
const V2_TAB_FOR_EDIT = { def: 'personality', snap: 'personality', ai: 'ai', data: 'knowledge', conn: 'knowledge', peers: 'sharing', tg: 'messaging', env: 'advanced' };
/** The template sections each sheet tab mounts, with a heading for each. */
const V2_EMBED = {
  personality: [['paneDef', ''], ['paneEditSnap', 'Snapshots']],
  ai: [['paneEditAi', '']],
  knowledge: [['paneEditData', 'Folders'], ['paneEditConn', 'Connections']],
  messaging: [['paneEditTg', '']],
  sharing: [['paneEditPeers', 'Other agents it can ask']],
  advanced: [['paneEditEnv', 'Environment']],
};
let sheetSession = null;
let scheduleSession = null, scheduleDraft = null;
function leaveSchedule(keepFor) {
  if (scheduleSession) {
    scheduleDraft = scheduleSession.id === keepFor && scheduleSession.dirty ? scheduleSession.snapshot() : null;
    scheduleSession.dispose();
    scheduleSession = null;
  }
  if (scheduleDraft?.id !== keepFor) scheduleDraft = null;
}
/** Clone only the controls used by this tab. Detached templates have no live IDs. */
function mountSheetForms(a, tab) {
  const s = sheetSession;
  if (tab === 'files') { void v2LoadFiles(a.id, v2FilesPath.get(a.id) ?? ''); return; }
  if (tab === 'schedule') {
    const slot = s.root.querySelector('[data-v2slot="cronBody"]');
    if (slot) {
      scheduleSession = prepareCrons(a, slot, scheduleDraft);
      scheduleDraft = null;
      void loadCrons(scheduleSession);
    }
    return;
  }
  const sections = V2_EMBED[tab];
  if (!sections) return;
  const template = $('sheetForms').content;
  for (const slot of s.root.querySelectorAll('[data-v2slot]')) {
    const id = slot.dataset.v2slot, heading = sections.find(([section]) => section === id)?.[1];
    const section = template.querySelector('#' + id).cloneNode(true);
    if (heading) slot.insertAdjacentHTML('beforeend', html`<h4 class="v2sec">${heading}</h4>`);
    slot.append(section);
    if (id === 'paneEditTg') v2Sectionise(section, kid => kid.classList?.contains('v2secstart'));
  }
  s.root.append(template.querySelector('#editErr').cloneNode(true));
  prepareEdit(a.id, a.name, tab);
  if (s.field('v2BrowserState')) void v2LoadBrowser(a.id);
}

function openV2Agent(id, tab) {
  const a = v2Find(id); if (!a) return;
  // Another agent's, asked for over settings with something unsaved (the ⚙ of a console opened over them): asked first, as in their header's menu.
  if (id !== v2AgentId && $('v2AgentDlg').open && v2UnsavedTabs().length) { void v2SwitchAgent(id, tab || 'overview'); return; }
  if (skillsOpening && (skillsOpening.id !== id || (tab && tab !== 'advanced') || !v2Mine(a) || a.ops)) v2SkillsClose();
  const open = $('v2AgentDlg').open;
  if (!open || v2AgentId !== id) latest('agentSheet');
  if (!open) leaveSheet();
  if (open && sheetSession?.id === id && sheetSession.tab === (tab || v2Tab) && sheetSession.owner === v2Mine(a) && v2SheetSigOf(a) === sheetSession.signature) {
    if (v2Tab === 'ai' || v2Tab === 'advanced') reconcileSheetControls(sheetSession, a);
    return;
  }
  if (v2AgentId !== id) v2Tab = 'overview';
  v2AgentId = id;
  if (tab) v2Tab = tab;
  if (!open) $('v2AgentDlg').showModal();
  v2SheetSay('');
  v2RenderSheet();
}
/** The agents the settings header offers to switch to (and the one shown, whatever it is): one rule for its menu and for a switch. */
const v2Switchable = (x) => x.state !== 'DELETED' && x.state !== 'ARCHIVED' && !x.movedAway && !x.migratedTo;
/** Why the header cannot switch to this agent now, or '' when it can. Named as the list has it now, else as it was
 *  when chosen (`chosen`), else "That agent". */
function v2SwitchRefusal(a, chosen) {
  if (a && v2Switchable(a)) return '';
  const label = a?.name || chosen || 'That agent';
  if (!a || a.state === 'DELETED') return `${label} is no longer in your list.`;
  if (a.state === 'ARCHIVED') return `${label} was archived.`;
  if (a.movedAway || a.migratedTo) return `${label} was moved to ${a.migratedTo || 'another machine'}.`;
  return `${label} is not offered here.`;
}
/** A line in the open sheet, under its header (a status region): seen where a toast is covered by the sheet, as on a phone. '' clears it. */
function v2SheetSay(text) { const note = $('v2SheetNote'); note.textContent = text; note.hidden = !text; }
/** Nothing to lose in it: which file is looked at, and the link that is there already, picked or opened by its Edit (pickPeer). */
const v2OnlyOpened = (field, value, opened) => field === 'editFile' || opened?.[field] === value;
/** The open settings' tabs that hold something typed or chosen and not saved, by their labels: the one shown, what is still being put back in it, and those left (rememberPaneDraft, leaveSchedule). */
function v2UnsavedTabs() {
  if (!sheetSession) return [];
  const loses = ({ fields, params, opened }) => !!params || Object.entries(fields ?? {}).some(([k, v]) => !v2OnlyOpened(k, v, opened));
  const held = new Set(Object.keys(sheetSession.drafts).filter(tab => loses(sheetSession.drafts[tab])));
  if (scheduleDraft && JSON.stringify(scheduleDraft.draft) !== JSON.stringify(scheduleDraft.baseline)) held.add('schedule');
  if (v2SheetUnsaved(true) || loses({ fields: sheetSession.restoring, opened: sheetSession.opened })) held.add(sheetSession.tab);
  return V2_TABS.filter(([k]) => held.has(k)).map(([, label]) => label);
}
/** Switch settings without losing the tab (or to the one named, `to`) or silently discarding edits. */
async function v2SwitchAgent(id, to) {
  if (id === v2AgentId) { if (to) openV2Agent(id, to); return; }
  const session = sheetSession; if (!session) return;
  const tab = session.tab, here = session.id, chosen = v2Find(id)?.name;
  const unsaved = () => v2UnsavedTabs().length > 0;
  // One it no longer offers: the selection goes back to the agent shown, and the sheet says why.
  const refused = (a) => {
    const why = v2SwitchRefusal(a, chosen);
    if (!why) return false;
    $('v2AgentSwitch').value = here;
    v2SheetSay(`Not switched: ${why} ${unsaved() ? 'Your unsaved changes are still here.' : `The sheet stays on ${v2Find(here)?.name || 'this agent'}.`}`);
    return true;
  };
  v2SheetSay('');
  if (refused(v2Find(id))) return;
  if (unsaved()) {
    const discard = await session.confirm('Discard unsaved changes and switch agents?', { yes: 'Discard changes', danger: true });
    // A native close shuts the sheet a task before its close event disposes the session: a shut sheet ends the switch too.
    if (!session.active) return;
    if (!discard) { $('v2AgentSwitch').value = session.id; return; }
    // Read again: a refresh while the question was open can have found it moved, archived or gone (HB-2017).
    if (refused(v2Find(id))) return;
    leaveSheet(); // let go: openV2Agent does not ask again
  }
  openV2Agent(id, to || tab);
  $('v2AgentSwitch')?.focus();
}
function leaveSheet() {
  leaveSchedule(null);
  v2SheetSay('');
  if (sheetSession) {
    const root = sheetSession.root;
    root.replaceWith(root.cloneNode(false));
    sheetSession.dispose();
    sheetSession = null;
  }
}
/** An archived agent may still be open in the sheet when its archive completes. */
function closeSheetFor(id) { if (sheetSession?.id === id) v2Close(); }
function v2Close() { leaveSheet(); v2SkillsClose(); if ($('v2AgentDlg').open) $('v2AgentDlg').close(); }
/**
 * The person leaves these settings (Back, ✕, Esc, a click outside, a button that goes elsewhere): with something in them
 * not saved, asked first, since closing drops it (HB-2151). v2Close() itself never asks: it is for a sheet that has to go.
 * True once closed, at once when there is nothing to ask; a promise of the answer when there is. A press names it before
 * the action it goes on to, which false stops (runActions).
 */
function v2Leave() {
  const session = sheetSession, tabs = v2UnsavedTabs();
  if (!tabs.length) { v2Close(); return true; }
  const where = tabs.length > 1 ? `${tabs.slice(0, -1).join(', ')} and ${tabs.at(-1)}` : tabs[0];
  return session.confirm(`What you changed on ${where} is not saved yet. Close these settings and lose it?`, { yes: 'Discard changes', no: 'Keep editing', danger: true })
    .then((lose) => { if (!lose || !session.active) return false; v2Close(); return true; });
}
function v2RenderSheetBar() {
  const a = v2Find(v2AgentId);
  if (!a) { v2Close(); return; }
  if (skillsOpening && !v2SkillsOwner(skillsOpening.id)) v2SkillsClose();
  if (skillsOpening) v2SkillsSyncAvailability(skillsOpening);
  const skillsCard = $('v2Skills');
  if (skillsCard && !v2SkillsOwner(skillsCard.dataset.agent)) skillsCard.textContent = '';
  const choices = agents.filter(x => x.id === a.id || v2Switchable(x))
    .sort((x, y) => x.name.localeCompare(y.name, undefined, { sensitivity: 'base', numeric: true }) || x.id.localeCompare(y.id));
  $('v2AgentDlg').setAttribute('aria-label', `${a.name} — settings`);
  const st = v2Status(a);
  const chat = v2CanChat(a) && window.isSecureContext;
  const bar = $('v2AgentBar');
  const picking = document.activeElement === $('v2AgentSwitch');
  bar.className = `v2sbar v2st-${st.cls}`;
  // Back and Close belong to this opening. Updating a sibling during a press must leave them mounted.
  if (sheetSession?.id !== a.id) {
    bar.innerHTML = html`<button type="button" class="v2pback v2sback" ${onAction('click', 'v2Leave')} aria-label="Back to all agents" title="Back to all agents">${V2_BACK_SVG}</button>
      <div id="v2BarIdentity"></div><div id="v2BarStatus"></div><div id="v2BarActions"></div>
      <button class="v2sclose" ${onAction('click', 'v2Leave')} aria-label="Close">✕</button>`;
  }
  const identity = html`${v2Mine(a) ? html`<button type="button" class="v2iconbtn" title="Change its icon" aria-label="Change its icon" ${onAction('click', 'openV2Icon', [`${a.id ?? ''}`])}>${v2IconHTML(a, st)}</button>` : v2IconHTML(a, st)}
    <div class="v2ttl"><div id="v2AgentName"><select id="v2AgentSwitch" aria-label="Agent settings" ${onAction('change', 'v2SwitchAgent', [{ $: 'value' }])}>${choices.map(x => html`<option value="${x.id}"${x.id === a.id ? ' selected' : ''}>${x.name}${!v2Mine(x) ? ' — shared with you' : ''}</option>`)}</select></div>${!v2Mine(a) ? html`<span>shared with you</span>` : ''}</div>`;
  const status = html`<span class="v2pill ${v2PillCls(st)}"${st.why.length ? html` title="${st.why.join(' · ')}"` : ''}>${st.glyph || '●'} ${st.label}</span>`;
  const actions = html`
    ${v2Mine(a) && a.state === 'STOPPED' && a.hibernatedAt && !a.dockerHold ? html`<button class="primary" ${onAction('click', 'act', [`${a.id ?? ''}`, "wake"])} aria-label="Wake" title="Start it now — a Telegram message, opening its console or an ask would too">💤<span class="v2bw"> Wake</span></button>` : ''}
    ${v2Mine(a) && a.state === 'STOPPED' && !a.hibernatedAt && !v2DockerHeld(a) ? html`<button ${onAction('click', 'act', [`${a.id ?? ''}`, "start"])}>Start</button>` : ''}
    ${a.state === 'RUNNING' && v2Mine(a) && !a.ops && !v2ChannelKinds(a).some(k => k !== 'telegram') ? html`<button ${onAction('click', 'act', [`${a.id ?? ''}`, "hibernate"])} aria-label="Sleep" title="Stop it with its volume kept; it wakes on a Telegram message, its console or an ask">💤<span class="v2bw"> Sleep</span></button>` : ''}
    ${v2Mine(a) && a.state === 'FAILED' && !v2DockerHeld(a) ? html`<button class="primary" ${onAction('click', 'act', [`${a.id ?? ''}`, "provision"])}>Retry</button>` : ''}
    ${v2Mine(a) && a.state === 'ARCHIVED' ? html`<button ${onAction('click', 'openInspect', [`${a.id ?? ''}`, `${a.name ?? ''}`])} aria-label="Inspect">🔍<span class="v2bw"> Inspect</span></button><button ${onAction('click', 'v2Leave restoreAgent', [[], [`${a.id ?? ''}`, `${a.name ?? ''}`]])} aria-label="Restore…" title="Bring it back from the archive">📤<span class="v2bw"> Restore…</span></button>` : ''}
    ${chat ? html`<button class="primary" ${onAction('click', 'v2Leave openGateway', [[], [`${a.id ?? ''}`, `${a.slug ?? ''}`]])} aria-label="Chat" title="Talk to it here">💬<span class="v2bw"> Chat</span></button>` : ''}
    ${!v2Mine(a) && a.webChat && a.state !== 'ARCHIVED' ? html`<button class="primary" ${onAction('click', 'v2Close openWebChat', [[], [`${a.id ?? ''}`]])} aria-label="Chat" title="Talk to it here — no chat app needed">💬<span class="v2bw"> Chat</span></button>` : ''}`;
  for (const [id, markup] of [['v2BarIdentity', identity], ['v2BarStatus', status], ['v2BarActions', actions]]) {
    const part = $(id);
    if (part.__html === String(markup)) continue;
    part.innerHTML = html`${markup}`;
    part.__html = String(markup);
  }
  if (picking && document.activeElement !== $('v2AgentSwitch')) $('v2AgentSwitch').focus();
}
function v2RenderSheet() {
  const a = v2Find(v2AgentId); if (!a) return v2Close();
  v2RenderSheetBar();
  const tabs = !v2Mine(a) ? [] : a.state === 'ARCHIVED' ? V2_TABS.filter(([k]) => k === 'overview' || k === 'files' || k === 'advanced') : V2_TABS;
  if (tabs.length && !tabs.some(([k]) => k === v2Tab)) v2Tab = 'overview';
  const row = $('v2Tabs');
  row.hidden = !tabs.length;
  // A redraw (a tab chosen, a poll) keeps the keyboard where it was: on the same tab or button, by id.
  const was = document.activeElement, focusId = $('v2AgentDlg').contains(was) && was.id ? was.id : '';
  // Real tabs (2026-10-09): arrow keys between them (v2TabKeys on #v2Tabs), each controlling the pane.
  const markup = html`${tabs.map(([k, l]) => html`<button role="tab" id="v2tab-${k}" aria-selected="${String(k === v2Tab)}" aria-controls="v2Pane" tabindex="${k === v2Tab ? 0 : -1}" ${onAction('click', 'openV2Agent', [`${a.id ?? ''}`, `${k}`])}>${l}</button>`)}`;
  // Replacing an unchanged button between pointerdown and pointerup loses its click.
  if (!sheetSession || row.__html !== String(markup)) {
    row.innerHTML = html`${markup}`;
    row.__html = String(markup);
  }
  leaveSchedule(v2Mine(a) ? a.id : null);
  const drafts = sheetSession?.id === a.id && sheetSession.owner && v2Mine(a) ? sheetSession.drafts : {};
  if (sheetSession && drafts === sheetSession.drafts) rememberPaneDraft(sheetSession);
  const previous = $('v2Pane');
  const pane = previous.cloneNode(false);
  previous.replaceWith(pane);
  const keepSheet = sheetSession?.id === a.id && sheetSession.owner === v2Mine(a);
  const sheetLifetime = keepSheet ? sheetSession.sheetLifetime : undefined;
  sheetSession?.dispose({ keepSheet });
  sheetSession = new AgentSheetSession(a.id, pane, sheetLifetime);
  sheetSession.tab = v2Tab;
  sheetSession.signature = v2SheetSigOf(a);
  sheetSession.controlSignature = sheetControlSignature(a, v2Tab);
  sheetSession.drawnState = a.state;
  sheetSession.drafts = drafts;
  const kept = drafts[v2Tab];
  delete drafts[v2Tab];
  sheetSession.owner = v2Mine(a);
  if (tabs.length) { pane.setAttribute('role', 'tabpanel'); pane.setAttribute('aria-labelledby', `v2tab-${v2Tab}`); }
  else { pane.removeAttribute('role'); pane.removeAttribute('aria-labelledby'); }
  const texts = untrustedTexts('pane');
  pane.innerHTML = html`${v2Mine(a) ? renderV2Pane(a, v2Tab, texts) : v2MemberPane(a)}`;
  texts.fill(pane);
  if (v2Mine(a)) mountSheetForms(a, v2Tab);
  if (kept) {
    // With the list it was edited from, not the one just read (HB-2210).
    if (kept.params) { sheetSession.editParams = kept.params; sheetSession.editParamsSaved = kept.paramsWas; renderParamList(); }
    if (kept.file && $('editFile') && $('editFile').value !== kept.file) {
      $('editFile').value = kept.file;
      void loadEditFile();
    }
    if (Object.hasOwn(kept.fields, 'editProfile')) {
      $('editProfile').value = kept.fields.editProfile;
      onEditProfileChange();
    }
    sheetSession.restoringFile = kept.file;
    sheetSession.restoringRevision = kept.revision;
    sheetSession.restoring = kept.fields;
    sheetSession.opened = kept.opened;
    restorePaneFields(sheetSession);
    if ($('repoPublic')) onRepoPublic();
  }
  if (focusId && $(focusId) && document.activeElement !== $(focusId)) $(focusId).focus();
  const g = $('v2GroupSel'); if (g) g.value = a.group || '';
  runPageHooks('sheetDrawn', a);
}

// Keep an open sheet current as the poll brings news (a pairing request, a
// finished rebuild), but never repaint a pane someone is typing in.


/**
 * Each control in the sheet's edit sections with its value as filled or last saved (its
 * baseline): one whose value differs is an unsaved edit. A state redraw fills the edit sections
 * again, so it waits while there is one (HB-0444). Whatever fills a control does it through
 * sheetFill, which notes it as filled (v2SheetBaseline): prepareEdit and each render
 * or fill helper, and an answer drawn in by its handle's fill (HB-0644). A refill then moves the
 * baseline with it. A control the sheet draws itself (a Telegram token box) is compared with its
 * value as drawn. A save that does not draw its controls again notes what it sent, for the agent
 * it saved (sheetSave: v2SheetSaving). Noted on a first press or focus instead, a value code put
 * in afterwards (a model menu drawn for a class, a connection attached) read as an edit for good,
 * and the tab never redrew again (HB-0475).
 */

const V2_CONTROLS = 'input, select, textarea';
const v2CtlValue = (el) => el.type === 'checkbox' || el.type === 'radio' ? String(el.checked)
  : el.multiple ? [...el.selectedOptions].map(o => o.value).join('\n') : el.value;
/** As the page drew it: what a control holds before anyone changes it. */
const v2CtlDrawn = (el) => el.type === 'checkbox' || el.type === 'radio' ? String(el.defaultChecked)
  : el.tagName === 'SELECT' ? ([...el.options].filter(o => o.defaultSelected).map(o => o.value).join('\n') || (el.multiple ? '' : el.options[0]?.value ?? ''))
  : el.defaultValue;
/** The template sections prepareEdit fills when they are mounted. */
const V2_SHEET_FORMS = ['paneDef', 'paneEditSnap', 'paneEditAi', 'paneEditData', 'paneEditConn', 'paneEditTg', 'paneEditPeers', 'paneEditEnv',
  'tgMembersBlock', 'imagePinRow', 'embedModeRow', 'memoryCapRow'];
/** The controls may be named by ID or by their containing element. */
/**
 * A control whose value is an edit of the sheet's: not one whose change saves it (marked
 * data-saves: Group, Class, Browser, Who can reach it, the task triggers switch…), nor a
 * task's own switches in the list. The one rule for what is baselined (v2SheetControlsOf)
 * and what a person's change counts (v2SheetEdits).
 */
const v2SheetEdits = (el) => !el.hasAttribute('data-saves') && !el.closest('#cronBody');
const v2SheetControlsOf = (where) => where.flatMap(w => { const el = typeof w === 'string' ? $(w) : w; return !el ? [] : el.matches(V2_CONTROLS) ? [el] : [...el.querySelectorAll(V2_CONTROLS)]; })
  .filter(v2SheetEdits);
/** Each control's fills, counted (v2SheetBaseline): its form revision (HB-0644). A save's values are its baseline only while no fill came after the press. */
/**
 * A menu the sheet fills from the record on a tab drawn again: whether a choice in it is not
 * saved yet (not its baseline, the value of its fill or its last save) and is not what the
 * record holds now. That one stays, and counts as unsaved; otherwise the menu is filled again.
 */
function v2KeepsChoice(id, record) {
  const el = $(id), note = el ? sheetSession.baselines.get(el) : undefined;
  return note !== undefined && el.value !== note && el.value !== record;
}
/** What `where` holds now is as filled. Only sheetFill calls it (scripts/sheet-state.mjs), for whatever just filled it. */
function v2SheetBaseline(...where) {
  if (!sheetSession) return;
  for (const el of v2SheetControlsOf(where)) { sheetSession.baselines.set(el, v2CtlValue(el)); sheetSession.fills.set(el, (sheetSession.fills.get(el) || 0) + 1); }
  restorePaneFields(sheetSession);
}
/**
 * Before a save sends them: what `where` holds now. Call what it returns with the agent saved,
 * once it is: those values become the baseline, when the forms are still that agent's and
 * each control is as it was at the press. Refilled meanwhile (the sheet closed and opened
 * again, or another agent and back), it shows what the fill put there: the sent value noted
 * under it held the redraw for good, and a later press sent the old value.
 * Only sheetSave calls it: `const f = sheetSave('editDesc'); … f.saved();`. Not for a save
 * whose success draws its controls again: that drawing notes them.
 */
function v2SheetSaving(...where) {
  const session = sheetSession;
  const sent = v2SheetControlsOf(where).map(el => [el, v2CtlValue(el), session.fills.get(el) || 0]);
  return (forId) => {
    if (session?.id !== forId || session.lifetime.signal.aborted) return;
    for (const [el, value, fills] of sent) if ((session.fills.get(el) || 0) === fills) session.baselines.set(el, value);
  };
}
/** Keep values across tabs within the same sheet. Nodes and requests belong only to their opening. */
function rememberPaneDraft(session) {
  const fields = { ...session.restoring };
  let file = session.restoringFile, revision = session.restoringRevision;
  for (const el of v2SheetControlsOf([session.root])) {
    const value = v2CtlValue(el);
    const key = draftFieldKey(el);
    if (key === 'editContent' && !session.editLoaded) continue;
    if (key && value !== (session.baselines.get(el) ?? v2CtlDrawn(el))) {
      fields[key] = value;
      if (key === 'editContent') ({ file, revision } = session.editLoaded);
    }
  }
  const params = session.tab === 'personality' && JSON.stringify(session.editParams) !== session.editParamsSaved ? session.editParams : null;
  if (Object.keys(fields).length || params) session.drafts[session.tab] = {
    fields, params, paramsWas: session.editParamsSaved, file: Object.hasOwn(fields, 'editContent') ? file : null, revision, opened: session.opened,
  };
}
function draftFieldKey(el) {
  if (el.id) return el.id;
  // A setup multichoice has one group ID and one data-opt value per checkbox.
  if (el.hasAttribute('data-opt')) return JSON.stringify([el.closest('[id]').id, el.dataset.opt]);
  return null;
}
function restorePaneFields(session) {
  if (!session.active || !session.restoring) return;
  for (const el of v2SheetControlsOf([session.root])) {
    const id = draftFieldKey(el);
    if (!id || !Object.hasOwn(session.restoring, id)) continue;
    const value = session.restoring[id];
    if (['peerPick', 'peerActs', 'peerAsksBack'].includes(id)) {
      if (session.peersLoadedFor !== session.id) continue;
      if (id === 'peerPick') {
        delete session.restoring.peerPick;
        el.value = value;
        if (el.value) pickPeer();
        else { delete session.restoring.peerActs; delete session.restoring.peerAsksBack; }
        continue;
      }
    }
    if (el.dataset.loading || (id === 'editContent' && (!session.editLoaded || session.editLoaded.file !== session.restoringFile))) continue;
    // Typed over the file as it was then, not as it was just read again: its Save asks about that one (HB-2111).
    // One that reads as typed is what this person saved, its answer cut off by leaving the tab.
    if (id === 'editContent' && el.value !== value) session.editLoaded.revision = session.restoringRevision;
    if (el.type === 'checkbox' || el.type === 'radio') el.checked = value === 'true';
    else if (el.multiple) { for (const option of el.options) option.selected = value.split('\n').includes(option.value); }
    else el.value = value;
    if (el.tagName === 'SELECT' && !el.multiple && el.value !== value) continue;
    delete session.restoring[id];
  }
}
/** Whether a redraw of the pane shown would take something away; with `toLose`, only what a question on leaving is about (v2UnsavedTabs). */
function v2SheetUnsaved(toLose = false) {
  // Controls drawn over since (their tab's HTML replaced) are gone: their notes go with them. The
  // one place they go while the sheet is open (not at each fill); closing it lets all of them go.
  if (!sheetSession) return false;
  // Edit on a task fills its form with a press: its Save is armed until saved or cancelled. A
  // redraw of the Schedule tab starts the form afresh, so it counts while the form is in the sheet.
  if (toLose ? scheduleSession?.edited : scheduleSession?.dirty) return true;
  // Setup fields added or removed with a press, not saved yet, in the forms filled for this sheet
  // (not left from an agent shown before, which its next fill replaces).
  if (sheetSession?.tab === 'personality' && JSON.stringify(sheetSession.editParams) !== sheetSession.editParamsSaved) return true;
  for (const el of v2SheetControlsOf([sheetSession.root])) {
    const value = v2CtlValue(el);
    if (value !== (sheetSession.baselines.get(el) ?? v2CtlDrawn(el)) && !(toLose && v2OnlyOpened(el.id, value, sheetSession.opened))) return true;
  }
  return false;
}
const v2SheetSigOf = (a) => JSON.stringify(v2Tab === 'overview' ? [a, pairings[a.id], profiles, hosts, agents.map(x => [x.id, x.group, x.sortOrder])] :
  [a.state, a.runtimeRef, a.botUsername, a.otherChannels, pairings[a.id]]);
function sheetControlSignature(a, tab) {
  if (tab === 'ai') return JSON.stringify([a.aiProfileId, a.modelOverride, a.profileDefaultModel, a.profileModels, profiles]);
  if (tab === 'advanced') return JSON.stringify([a.browser, a.keepsLogins]);
}
function reconcileSheetControls(session, a) {
  if (!session.active || session.id !== a.id) return;
  if (session.field('envList')) {
    const env = JSON.stringify(a.envVars ?? []);
    if (session.envSignature !== env) {
      session.envSignature = env;
      renderEnvList(a.envVars);
    }
  }
  const signature = sheetControlSignature(a, session.tab);
  if (signature === session.controlSignature) return;
  session.controlSignature = signature;
  if (session.field('editModel')) reconcileAiPicker(a);
  const browser = session.field('v2BrowserControls');
  if (browser) {
    const focus = browser.contains(document.activeElement) && document.activeElement.id;
    browser.innerHTML = html`${browserControls(a)}`;
    if (focus) session.field(focus)?.focus();
    void v2LoadBrowser(a.id);
  }
}
function v2RefreshSheet() {
  if (!$('v2AgentDlg').open) return;
  const pane = $('v2Pane');
  const a = v2Find(v2AgentId);
  if (!a || !sheetSession || v2Mine(a) !== sheetSession.owner) return v2RenderSheet();
  if (sheetSession.tab === 'ai' || sheetSession.tab === 'advanced') reconcileSheetControls(sheetSession, a);
  const signature = v2SheetSigOf(a);
  if (signature === sheetSession.signature || sheetSession.pending.size || pendingQuestions.has(sheetSession.lifetime.signal) ||
      v2SheetUnsaved() || (pane.contains(document.activeElement) && document.activeElement.matches(V2_CONTROLS))) {
    v2RenderSheetBar();
    return;
  }
  const top = pane.scrollTop;
  const health = sheetSession.drawnState === a.state && sheetSession.field('v2HealthSlot');
  const result = health && !health.hidden ? health.cloneNode(true) : null;
  const focusedButton = result ? [...health.querySelectorAll('button')].indexOf(document.activeElement) : -1;
  v2RenderSheet();
  if (result && $('v2HealthSlot')) {
    $('v2HealthSlot').replaceWith(result);
    result.querySelectorAll('button')[focusedButton]?.focus();
  }
  $('v2Pane').scrollTop = top;
}
// Escape and the backdrop dispatch cancel before closing. Abort body reads in that same task, or ask first (v2Leave).
$('v2AgentDlg').addEventListener('cancel', (e) => {
  if (e.target !== e.currentTarget) return; // up from the Files tab's Upload: its file picker closed with nothing chosen
  if (!v2UnsavedTabs().length) { leaveSheet(); return; }
  e.preventDefault();
  void v2Leave();
});
// Esc is stopped at the key as well while something is not saved: a browser lets a second Esc past a refused 'cancel'.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || !$('v2AgentDlg').open || document.querySelectorAll('dialog[open]').length > 1 || !v2UnsavedTabs().length) return;
  e.preventDefault();
  void v2Leave();
});
// The close event arrives a task later: reopened by then (close one agent,
// open the next), it must not clear the agent now showing — that left the
// sheet deaf to updates and its Usage tab on "Loading…" (2026-09-29).
$('v2AgentDlg').addEventListener('close', () => { if ($('v2AgentDlg').open) return; leaveSheet(); v2AgentId = null; });
// ---- Apps in agents (docs/apps-in-agents.md): the agent page's App row ----------------
/** Which app it runs and from where, with Update, Roll back and Stop app (the machine's owner only). */
// The page redraws on every refresh; what the app is changes only when someone acts, so a
// reading is reused for 30 s (an action below reloads it).
let v2AppCache = null;
const v2AppKey = a => JSON.stringify([a.id, a.state, a.hostId, a.runtimeRef, a.botUsername, a.slug, a.name]);
async function v2LoadApp(id, fresh = false, session = sheetSession) {
  if (!session?.active || session.id !== id) return;
  const a = v2Find(id); if (!a) return;
  const key = v2AppKey(a);
  const turn = latest('app-row');
  const current = () => session.active && turn.ok() && v2Find(id) && v2AppKey(v2Find(id)) === key;
  let r = !fresh && v2AppCache && v2AppCache.key === key && Date.now() - v2AppCache.at < 30_000 ? v2AppCache.r : null;
  if (!r) {
    try { r = await session.request(`/v1/agents/${id}/app${fresh === 'guidance' ? '?showGuidance=true' : ''}`); } catch (e) { if (!current()) return;
      // The re-read after an action: say so, or the row kept its pressed,
      // disabled "Updating…" until the sheet was reopened (audit 2026-10-23, B20).
      const el = $('v2AppRow');
      if (fresh && el && !session.lifetime.signal.aborted) {
        el.innerHTML = html`<div class="v2row"><div class="v2k">App</div><div class="v2v"><span class="sub">Couldn't read its app: ${e.message}</span><button ${onAction('click', 'v2LoadApp', [`${id ?? ''}`, true])}>Read again</button></div></div>`;
      }
      return;
    }
    if (!current()) return;
    v2AppCache = { key, at: Date.now(), r };
  }
  const el = $('v2AppRow'); if (!el || session.lifetime.signal.aborted) return;
  const run = a.state === 'RUNNING' && !!a.runtimeRef, can = !!r.canChange;
  // `extra`: the button's other attributes, written here as html`…`.
  const B = paneButton;
  const row = (v) => html`<div class="v2row"><div class="v2k">App</div><div class="v2v">${v}<div id="v2AppOut" hidden style="flex-basis:100%"></div></div></div>`;
  // What its app wrote (an install's error) goes in as text once the row is placed (HB-1623).
  const texts = untrustedTexts('app');
  let content;
  if (r.app) {
    const p = r.app;
    const test = p.testOk === true ? 'its tests passed' : p.testOk === false ? 'its tests failed' : '';
    content = html`<span><b>${p.name}</b> · <code>${String(p.sha).slice(0, 12)}</code>
        <span class="sub">from ${p.source}${p.ref && p.ref !== 'HEAD' ? ` (${p.ref})` : ''}${test ? ` · ${test}` : ''} · installed ${ago(p.installedAt)}</span></span>
      ${can && run && p.hasFilledSettings ? html`<span id="v2AppSettings" hidden></span>` : ''}
      ${can && run ? B('⬆ Update', onAction('click', 'v2AppUpdate', [`${id}`, { $: 'el' }]), html`class="primary" id="v2AppUpdateBtn" title="Install the newest commit from where it came; its tests run first, and the running version stays if they fail"`) : ''}
      ${can && run && p.previousSha ? B('↩ Roll back', onAction('click', 'v2AppRollback', [`${id}`, { $: 'el' }, p.sha, p.previousSha]), html`title="Back to ${String(p.previousSha).slice(0, 12)}"`) : ''}
      ${can && run ? B('Stop app', onAction('click', 'v2AppRemove', [`${id}`, `${p.name ?? ''}`, { $: 'el' }]), html`title="Remove its scheduled commands; its code and data stay in the agent"`) : ''}
      <span class="sub">Runs on a schedule inside this agent: ${p.tasks.join(', ') || 'no tasks'}.</span>`;
    if (can && p.guidance) {
      const { reason, text } = p.guidance;
      content = html`${content}<div style="flex-basis:100%">
        ${reason === 'changed' ? 'The App instructions changed. Your agent’s notes may still describe the previous release.' : 'Review the App notes in your agent’s instructions.'}
        ${text === undefined ? B('Show instructions', onAction('click', 'v2LoadApp', [id, 'guidance'])) : text ? html`In SOUL.md, replace any old App notes with these instructions.
          <div id="v2AppGuidance" style="white-space:pre-wrap;overflow-wrap:anywhere" ${texts.slot(text)}></div>
          ${B('Copy', onAction('click', 'copyFromEl', ['v2AppGuidance', 'App notes copied.', 'Select and copy the App notes manually.']))}`
          : 'This release has no App notes. Remove the old App notes from SOUL.md.'}
        ${B('Dismiss', onAction('click', 'v2AppDismissGuidance', [id, p.sha, { $: 'el' }]))}
      </div>`;
    }
  }
  if (r.pending) {
    const pending = r.pending.error
      ? html`<span>⚠ Its app could not be installed.</span>${can ? B('Try again', onAction('click', 'v2AppRetry', [`${id}`, { $: 'el' }, r.pending.requestId])) : ''}<pre class="sub" style="white-space:pre-wrap;flex-basis:100%;max-height:220px;overflow:auto;margin:6px 0 0" ${texts.slot(r.pending.error)}></pre>`
      : html`<span>Installing its app from ${r.pending.source} once it is running…</span>`;
    content = html`${content ?? ''}${pending}${can ? B('Cancel install', onAction('click', 'v2AppRemove', [`${id}`, null, { $: 'el' }, r.pending.requestId])) : ''}`;
  } else if (!r.app && can && run && !a.ops) {
    content = html`<span class="sub">None. A program from a repo can run in it on a schedule, using the AI only where it has to.</span>${B('Run an app from a repo…', onAction('click', 'openAppDlg', ["install", `${id}`]))}`;
  }
  el.innerHTML = content ? html`${row(content)}` : '';
  texts.fill(el);
  const notice = $('v2AppSettings');
  if (!notice) return;
  // Paint the stored row first. Its buttons remain usable while the runner reads the config.
  const cache = v2AppCache;
  if (!cache.settingsStatus) {
    if (cache.checkSession !== session) {
      cache.checkSession = session;
      cache.check = session.request(`/v1/agents/${id}/app?checkSettings=true`)
        .then(answer => answer.settingsStatus ?? 'unknown', () => 'unknown');
    }
    const status = await cache.check;
    if (!current() || cache !== v2AppCache) return;
    cache.settingsStatus = status;
    delete cache.checkSession;
    delete cache.check;
  }
  const status = cache.settingsStatus;
  notice.textContent = status === 'update-needed' ? 'Update needed. Settings filled by Hatchabot have changed.'
    : status === 'unknown' ? 'Couldn’t check the app’s settings. Press Update for details.' : '';
  notice.hidden = !notice.textContent;
}
// What the app printed: as text, the whole content of a marked element (HB-1623). The box holds the page's own form
// for values too (v2AppAskValues), so the mark is on what it printed, not the box.
function v2AppShow(text) { const o = $('v2AppOut'); if (o) { o.hidden = false; o.innerHTML = html`<pre class="sub" data-untrusted style="white-space:pre-wrap;max-height:260px;overflow:auto;margin:6px 0 0"></pre>`; setTextAsParsed(o.firstElementChild, text); } }
async function v2AppUpdate(id, btn, values) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  // The sheet it was pressed in. Another agent's may be open by the time it answers: what
  // it says then goes in a toast with the agent's name, and its form for values stays out
  // of that sheet, where they were entered for this agent's update (HB-0587).
  // Here: its sheet, with the App row on screen (its Overview), where a value it needs is asked for.
  const here = () => $('v2AgentDlg').open && !session.lifetime.signal.aborted && !!$('v2AppOut');
  const name = agents.find(x => x.id === id)?.name || 'The agent';
  try {
    await withBusy(btn, async () => {
      toast('Updating its app: fetching the newest commit and running its tests…', 60000, 'progress');
      const r = await session.request(`/v1/agents/${id}/app/update`, { method: 'POST', body: values ? { values } : {} });
      // "Its tests passed" only when it has tests and they ran (a manifest without any answers test: null).
      toast(agentPrefix(id) + (r.unchanged ? 'Already running the newest commit.' : r.refreshed?.length ? `Same commit; settings Hatchabot fills are up to date again: ${r.refreshed.join(', ')}.` : `Updated to ${String(r.app.sha).slice(0, 12)}${r.test?.ok ? ' — its tests passed.' : ' (it has no tests to run).'}`));
    }, { busy: 'Updating… (tests first)', done: '⬆ Update', on: 'failed', current: here });
  } catch (e) { if (session.lifetime.signal.aborted) return;
    // A value it needs and has not got (a field made required, or one an older
    // version left blank): asked for here, since Update sends none (final
    // audit, 2026-10-22). Nothing changed.
    if (Array.isArray(e.data?.needs) && e.data.needs.length) {
      // Away from its App row (another agent, or its own sheet on another tab): said with its name, both ways.
      if (!here()) { toast(`${name}'s app was not updated: it needs a value first. Give it on its Overview, under App, and press Update again.`, 10000); return; }
      toast('Not updated: it needs a value first (below).', 8000);
      v2AppAskValues(id, e.data.needs);
      return;
    }
    if (!here()) { toast(`${name}'s app was not updated. ${e.message}`, 10000); if (e.data?.held) void refresh(false); return; }
    // Only the server knows how it left the agent: "unchanged" when it says so,
    // held when putting it back failed (its choice is on this page), else unknown.
    toast(e.data?.held ? 'Not updated, and it could not be put back as it was: choose how to finish it on this page.'
      : e.data?.unchanged ? 'Not updated — the running version is unchanged.'
      : 'Not updated — it may not be as it was; read what it says below.', 10000);
    const said = e.message + (e.data?.test?.output && !e.message.includes(e.data.test.output.slice(-200)) ? '\n\n' + e.data.test.output : '');
    v2AppShow(said);
    // Held: the page redraws with the operation's choices, and the message again under them.
    if (e.data?.held) void refresh(false).then(() => { if (here()) v2AppShow(said); });
    return;
  }
  void v2LoadApp(id, true, session);
}
/** The values an update needs, asked for under the app's row; Update with them sends them. */
function v2AppAskValues(id, needs) {
  const o = $('v2AppOut'); if (!o) return;
  const box = (f) => {
    const fid = 'v2AppV_' + f.key; // a manifest's key is the app author's text
    const label = html`<label for="${fid}">${f.key}${f.label ? html` <span class="sub">— ${f.label}</span>` : ''}</label>`;
    if (f.type === 'bool') return html`<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="${fid}" style="width:auto"> ${f.key}${f.label ? html` <span class="sub">— ${f.label}</span>` : ''}</label>`;
    if (f.secret) return html`${label}<input type="password" id="${fid}" autocomplete="new-password" spellcheck="false" value="">`;
    return html`${label}<input type="${f.type === 'number' ? 'number' : f.type === 'email' ? 'email' : 'text'}" id="${fid}" value="">`;
  };
  sheetSession.appNeeds = needs;
  o.hidden = false;
  o.innerHTML = html`<div class="sub" style="margin:6px 0">Its new release needs ${needs.length === 1 ? 'a value' : 'values'} the app does not have yet. Fill ${needs.length === 1 ? 'it' : 'them'} in, then update:</div>
    ${needs.map(box)}
    <div id="v2AppValErr" class="err"></div>
    <div style="margin-top:8px"><button class="primary" id="v2AppUpdateWithBtn" ${onAction('click', 'v2AppUpdateWith', [`${id ?? ''}`, { $: 'el' }])}>⬆ Update with these</button></div>`;
}
function v2AppUpdateWith(id, btn) {
  if (!sheetSession?.active || sheetSession.id !== id || !sheetSession.appNeeds) return;
  const needs = sheetSession.appNeeds;
  const values = {};
  for (const f of needs) {
    const el = $('v2AppV_' + f.key); if (!el) continue;
    if (f.type === 'bool') values[f.key] = el.checked ? 'true' : 'false';
    else if (f.secret) { if (el.value) values[f.key] = el.value; }
    else values[f.key] = el.value.trim();
  }
  const empty = needs.filter(f => f.type !== 'bool' && !values[f.key]).map(f => f.key);
  if (empty.length) { $('v2AppValErr').textContent = `Fill in: ${empty.join(', ')}.`; return; }
  return v2AppUpdate(id, btn, values);
}
/** `from` and `to`: the release its row shows as running and the one the button names. Not so any more, the server changes nothing (HB-2209). */
async function v2AppRollback(id, btn, from, to) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  if (!await session.confirm('Go back to the release before the last install or update?')) return;
  btn.disabled = true;
  try { const r = await session.request(`/v1/agents/${id}/app/rollback`, { method: 'POST', body: { from, to } }); toast(`Back on ${String(r.app.sha).slice(0, 12)}.`); }
  catch (e) { if (session.lifetime.signal.aborted) return; toast(e.message, 10000); }
  void v2LoadApp(id, true, session);
}
async function v2AppDismissGuidance(id, sha, btn) {
  const session = sheetSession;
  if (!session?.active || session.id !== id) return;
  btn.disabled = true;
  try { await session.request(`/v1/agents/${id}/app?dismissGuidance=${encodeURIComponent(sha)}`, { method: 'POST', body: {} }); }
  catch (e) { if (session.lifetime.signal.aborted) return; toast(e.message, 10000); }
  void v2LoadApp(id, true, session);
}
async function v2AppRemove(id, name, btn, requestId) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  const sure = name === null
    ? session.confirm('Discard the waiting app install? Its source and settings are dropped; an App already running stays.', { yes: 'Discard', danger: true })
    : session.confirm(`Stop ${name}? Its scheduled commands are removed; its code and data stay in the agent, and Run an app from a repo brings it back.`, { yes: 'Stop', danger: true });
  if (!await sure) return;
  btn.disabled = true;
  try { const r = await session.request(`/v1/agents/${id}/app${name === null ? '/pending?requestId=' + encodeURIComponent(requestId) : ''}`, { method: 'DELETE' }); toast(name === null ? 'Waiting install cancelled.' : `${name} stopped (${r.tasks} scheduled command${r.tasks === 1 ? '' : 's'} removed).`); }
  catch (e) { if (session.lifetime.signal.aborted) return; toast(e.message, 10000); }
  void v2LoadApp(id, true, session);
}
async function v2AppRetry(id, btn, requestId) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  btn.disabled = true;
  try { await session.request(`/v1/agents/${id}/app/pending`, { method: 'POST', body: { requestId } }); toast('Trying the install again — its tests run first.', 8000); }
  catch (e) { if (session.lifetime.signal.aborted) return; toast(e.message, 10000); }
  const retry = setTimeout(() => void v2LoadApp(id, true, session), 1500);
  session.lifetime.signal.addEventListener('abort', () => clearTimeout(retry), { once: true });
}

// ---- Run an app from a repo: a new agent, or into an existing one -----------------------------
let appDlgMode = 'create', appDlgAgent = null, appInspected = null, appConns = [];
// Each opening of the dialog, and each read of a repo in it, is a turn (latest): an answer for an
// earlier one lands nowhere (HB-0351), and an Install press finishes for the
// agent and repo it was pressed for (HB-0283).
function openAppDlg(mode, agentId) {
  appDlgMode = mode; appDlgAgent = agentId || null; appInspected = null;
  latest('appDlg'); latest('appRead');
  const a = agentId ? v2Find(agentId) : null;
  $('appDlgTitle').textContent = mode === 'create' ? 'New agent from a repo' : `Run an app in ${a?.name || 'this agent'}`;
  $('appSource').value = ''; $('appInfo').innerHTML = ''; $('appForm').innerHTML = ''; $('appErr').textContent = '';
  $('appOut').hidden = true; $('appGoBtn').disabled = true; $('appReadBtn').disabled = false;
  $('appGoBtn').textContent = mode === 'create' ? 'Create' : 'Install';
  $('appDlg').showModal();
  $('appSource').focus();
}
async function appRead() {
  const source = $('appSource').value.trim();
  if (!source) { $('appErr').textContent = 'Give a folder on this machine (~/myapp) or a git address.'; return; }
  const gen = latest('appRead');
  // On again only while this read is the newest: a newer read's button is that read's.
  await withBusy($('appReadBtn'), async () => {
    $('appErr').textContent = ''; $('appInfo').innerHTML = '<div class="sub">Reading it…</div>';
    // The repo read before is forgotten first: a read that fails left Install
    // pointing at it, with its form still shown (#96).
    appInspected = null; $('appGoBtn').disabled = true; $('appForm').innerHTML = ''; $('appOut').hidden = true;
    try {
      const r = await api('/v1/apps/inspect', { method: 'POST', body: { source } });
      const needGoogle = (r.connections || []).find(c => c.kind === 'google');
      let conns = [];
      if (needGoogle) { try { conns = ((await api('/v1/connections')).connections || []).filter(c => c.kind === 'google'); } catch { conns = []; } }
      if (!gen.ok()) return; // the dialog was opened again, or another repo read, while this one was read
      appInspected = { ...r, source };
      appConns = conns;
      const m = r.manifest;
      // The app author's description and task names go in as text once the markup is placed (HB-1623).
      const texts = untrustedTexts('appInfo');
      $('appInfo').innerHTML = html`<div style="margin-top:10px"><b>${m.name}</b> <code>${String(r.sha).slice(0, 12)}</code>
        ${m.description ? html`<div class="sub" ${texts.slot(m.description)}></div>` : ''}
        <div class="sub">Runs on a schedule: <span ${texts.slot((m.tasks || []).map(t => `${t.name} (every ${t.every || t.cron})`).join(', ') || 'nothing')}></span>${m.test ? ' · its tests run in the agent before it goes live' : ''}${m.model ? ` · chat model ${m.model}` : ''}</div>
        ${(r.connections || []).filter(c => c.kind !== 'google').map(c => html`<div class="sub" style="color:var(--warn)">Needs a ${c.kind} connection for ${c.purpose}: attach it on the agent's Data tab, under Connections.</div>`)}</div>`;
      texts.fill($('appInfo'));
      const field = (f) => {
        const id = 'appF_' + f.key; // a manifest's key is the app author's text (review, 2026-10-09)
        const label = html`<label for="${id}">${f.key}${f.required ? html` <span style="color:var(--warn)">*</span>` : ''}${f.label ? html` <span class="sub">— ${f.label}</span>` : ''}</label>`;
        // On as the server reads the default (mergeConfig): "false", "off", "no" and "0" are off, not truthy strings (HB-0352).
        const on = f.default === true || (typeof f.default === 'string' && /^(1|true|yes|on)$/i.test(f.default.trim()));
        if (f.type === 'bool') return html`<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="${id}" style="width:auto" ${on ? 'checked' : ''}> ${f.key}${f.label ? html` <span class="sub">— ${f.label}</span>` : ''}</label>`;
        // A secret (an app password, a key) is typed into a hidden box, never
        // filled in and never offered by the browser's autofill; left blank, the
        // app keeps the one it has (or its default). It was a plain text box.
        if (f.secret) return html`${label}<input type="password" id="${id}" autocomplete="new-password" spellcheck="false" value=""${f.default !== undefined ? html` placeholder="leave blank to keep the default"` : ''}>`;
        const v = Array.isArray(f.default) ? f.default.join(', ') : f.default ?? '';
        return html`${label}<input type="${f.type === 'number' ? 'number' : f.type === 'email' ? 'email' : 'text'}" id="${id}" value="${String(v)}">`;
      };
      const local = hosts.find(h => h.kind === 'local') || hosts[0];
      const connPicker = needGoogle ? html`<label for="appConn">Google account <span class="sub">— ${needGoogle.purpose}</span></label>
        <select id="appConn" ${onAction('change', 'appConnChosen')}><option value="">${appDlgMode === 'create' ? 'None yet (attach one later in its settings)' : 'None picked: it keeps the account it has, or attach one later'}</option>
          ${appConns.map(c => html`<option value="${c.id}">${c.email}</option>`)}</select>
        ${appConns.length ? '' : html`<div class="sub">No Google account is connected yet: add one in ⚙ Settings → Connections, then come back.</div>`}
        <div id="appConnWarn" class="sub" hidden></div>` : '';
      $('appForm').innerHTML = html`${connPicker}${appDlgMode === 'create' ? html`<label for="appName">Name</label><input type="text" id="appName" maxlength="64" value="${m.name}">
        ${profiles.length > 1 ? html`<label for="appProfile">AI source</label><select id="appProfile">${profiles.map(p => html`<option value="${p.id}"${p.defaultSource ? ' selected' : ''}>${sourceOptionLabel(p)}</option>`)}</select>` : ''}
        <label style="display:flex;align-items:center;gap:8px;margin-top:8px"><input type="checkbox" id="appTelegram" style="width:auto"> Use Telegram — reach it from your phone too, not only here in Hatchabot</label>
        ${local ? '' : html`<div class="err">No host is configured.</div>`}`
        : r.ask?.length ? html`<div class="sub" style="margin-top:8px">The boxes show the app's defaults. If this agent ran it before, it keeps the settings it had, except those you change here.</div>` : ''}${(r.ask || []).map(field)}`;
      $('appGoBtn').disabled = false;
      // A field that names the account (e.g. the mailbox) picks it, and the other way round.
      const linked = needGoogle?.field && $('appF_' + needGoogle.field);
      if (linked) {
        const hit = appConns.find(c => c.email.toLowerCase() === linked.value.trim().toLowerCase());
        // In an agent that is there the box shows the app's default, not what it has: picked for the person only when it
        // is attached there already, or Install gave the agent an account its app does not use (HB-2106).
        if (hit && (appDlgMode === 'create' || (hit.attachedTo || []).some(x => x.id === appDlgAgent))) $('appConn').value = hit.id;
        linked.addEventListener('change', () => { const h = appConns.find(c => c.email.toLowerCase() === linked.value.trim().toLowerCase()); if (h) { $('appConn').value = h.id; appConnPicked(); } });
      }
      if (needGoogle) appConnPicked();
    } catch (e) { if (gen.ok()) { $('appInfo').innerHTML = ''; $('appErr').textContent = e.message; } }
  }, { current: () => gen.ok() });
}
/** A box a person changed, even back to what it showed. */
function appTouched(ev) { ev.target.dataset.touched = '1'; }
/** An account a person picked: the field that names it is theirs too, even when the box already said so. */
function appConnChosen() {
  const g = (appInspected?.connections || []).find(x => x.kind === 'google'), f = g?.field && $('appF_' + g.field);
  if (f && $('appConn').value) f.dataset.touched = '1';
  return appConnPicked();
}
/** The account picked: fill the field that names it, and say who else runs this app on it. */
function appConnPicked() {
  const c = appConns.find(x => x.id === $('appConn')?.value);
  const g = (appInspected?.connections || []).find(x => x.kind === 'google');
  const f = g?.field && $('appF_' + g.field);
  // The account picked is the one the app uses: its field follows every
  // pick, not only the first (picking B after A left A in the mailbox, and
  // the agent was attached to B while the app read A).
  if (c && f && f.value !== c.email) { f.value = c.email; f.dataset.touched = '1'; }
  const others = c ? (c.attachedTo || []).filter(x => x.id !== appDlgAgent && x.state !== 'ARCHIVED' && x.state !== 'DELETED') : [];
  // Whether the app can send mail from it: "no send" where it is attached here stays, and a first attach may send (HB-2205).
  const here = (c?.attachedTo || []).find(x => x.id === appDlgAgent);
  const sends = !c || (c.services && !c.services.includes('gmail')) ? ''
    : here?.gmailNoSend ? 'It cannot send mail in this agent: it is attached there with “no send”, and that stays. To let the app send, disconnect it in the agent’s Data tab (Connections) and attach it again there without “no send”.'
    : here ? '' : 'The app will be able to send mail from it. If it should not, leave this at “None yet” and attach the account in the agent’s Data tab (Connections), with “no send”.';
  const el = $('appConnWarn'); if (!el) return;
  const say = (same) => {
    el.hidden = !others.length && !same.length && !sends;
    el.style.color = same.length ? 'var(--warn)' : '';
    el.innerHTML = html`${same.length
      ? html`⚠ ${same.join(' and ')} already run${same.length > 1 ? '' : 's'} ${appInspected.manifest.name} on this account. Two copies both answer every email: stop the app there first (its page → App → Stop app), or pick another account.`
      : others.length ? html`Also used by ${others.map(x => x.name).join(', ')}.` : ''} ${sends}`;
  };
  // Who uses the account, at once; the copies of this app on it once the server has read them (HB-0268).
  say([]);
  if (!c) return;
  const insp = appInspected, picked = c.id;
  // Quiet: picking an account asks for no second factor (a step-up route);
  // the install's own question, at the press, does.
  return appSharedClashes(c, insp, appDlgAgent, true).then((same) => {
    // Another pick, another repo or another dialog since: theirs to say.
    if (appInspected === insp && $('appConn')?.value === picked && $('appDlg').open) say(same);
  });
}
/**
 * The agents that run the app `insp` read on account `c`, as the install's
 * own check will find them (HB-0268): the server reads their copies'
 * settings, so an agent attached to the account for something else is not
 * one. None when no setting of this app names the account: the install
 * checks nothing then. When the server cannot be asked, every agent attached
 * that runs the app, as before: the install refuses a real clash itself.
 * `insp` and `agentId` are the caller's, as they were before the wait.
 * `quiet`: a refusal that wants the second factor again falls back too,
 * without asking for it (the account picker, not a press).
 */
async function appSharedClashes(c, insp, agentId, quiet = false) {
  const app = insp?.manifest?.app;
  if (!app || !(insp.connections || []).some(x => x.kind === c.kind && x.field)) return [];
  try {
    const r = await api('/v1/apps/shared-check', { method: 'POST', noRetry: quiet, body: { app, connectionId: c.id, ...(agentId ? { agentId } : {}) } });
    if (Array.isArray(r?.clashes)) return r.clashes.map(String);
  } catch { /* by attachment, below */ }
  return (c.attachedTo || []).filter(x => x.id !== agentId && x.state !== 'ARCHIVED' && x.state !== 'DELETED' && x.app === app).map(x => x.name);
}
/** The field that names the account and the account picked disagree (the field was typed after the pick)? Say so. */
function appConnMismatch() {
  const c = appConns.find(x => x.id === $('appConn')?.value);
  const g = (appInspected?.connections || []).find(x => x.kind === 'google');
  const f = g?.field && $('appF_' + g.field);
  if (!c || !f || f.value.trim().toLowerCase() === c.email.toLowerCase()) return '';
  return `${g.field} says ${f.value.trim() || 'nothing'}, but the Google account picked is ${c.email}: pick the account that matches, or change ${g.field}.`;
}
/**
 * Two copies of this app on the account picked? Asked once, before anything
 * is made, of what the press was for (`insp`, `agentId`, `connId`): the
 * dialog may be closed or opened on another agent while the server reads.
 */
async function appSharedOk(insp, agentId, connId) {
  const c = appConns.find(x => x.id === connId);
  const same = c ? await appSharedClashes(c, insp, agentId) : [];
  if (!same.length) return { ok: true, allowShared: false };
  return { ok: await askConfirm(`${same.join(' and ')} already run${same.length > 1 ? '' : 's'} ${insp.manifest.name} on ${c.email}. Both would answer every email. Install it here anyway?`), allowShared: true };
}
/**
 * The Google account attach answered: did it go on (and, for an agent that
 * runs, work in it)? Its 200 can say it failed; the app was installed and
 * "running" with no login all the same (HB-0257). `email` is the account's,
 * as it was when Install was pressed (the dialog may show another by now).
 */
function appAttachProblem(r, mustBeLive, email = 'The Google account') {
  if (r?.attached === false) return `${email} was not attached${r.error ? ` (${r.error})` : ''}, so nothing was installed. Try again.`;
  if (r?.error || (mustBeLive && !r?.live)) return `${email} is attached, but could not be set up in the agent${r?.error ? ` (${r.error})` : ''}, so the app was not installed: its commands would have no login. Try again; if it fails again, connect the account again in ⚙ Settings → Connections.`;
  return '';
}
function appValues() {
  const out = {};
  for (const f of appInspected?.ask || []) {
    const el = $('appF_' + f.key); if (!el) continue;
    // A secret is sent as typed (no trim: it may matter), and only when typed.
    if (f.secret) { if (el.value) out[f.key] = el.value; continue; }
    // In an agent that is there, only what was changed: Stop app keeps the settings, and the default a box
    // shows was sent for one left alone, over the agent's own (HB-2106).
    if (appDlgMode !== 'create' && !el.dataset.touched && (f.type === 'bool' ? el.checked === el.defaultChecked : el.value === el.defaultValue)) continue;
    out[f.key] = f.type === 'bool' ? (el.checked ? 'true' : 'false') : el.value.trim();
  }
  return out;
}
async function appGo() {
  if (!appInspected) return;
  // What this press acts on, as it was pressed: the dialog can be closed and
  // opened on another agent, or another repo read, while the account attaches
  // or the app installs; the rest went to them (HB-0283). Closed, or opened
  // again, it is not this press's dialog: a failure is said in the toast.
  const insp = appInspected, mode = appDlgMode, agentId = appDlgAgent, gen = latest.now('appDlg');
  const here = () => gen.ok() && $('appDlg').open;
  const values = appValues();
  // A blank secret keeps the default. In an agent that is there, what is not
  // sent is what it has, or the default: the server says if there is none.
  const missing = (insp.ask || []).filter(f => f.required && !values[f.key] && !(mode === 'create' ? f.secret && f.default !== undefined : !(f.key in values))).map(f => f.key);
  if (missing.length) { $('appErr').textContent = `Fill in: ${missing.join(', ')}.`; return; }
  const mismatch = appConnMismatch();
  if (mismatch) { $('appErr').textContent = mismatch; return; }
  const m = insp.manifest;
  const connId = $('appConn')?.value || '';
  const conn = appConns.find(c => c.id === connId), connEmail = conn?.email;
  // "It cannot send mail in this agent", as said beside the account: so also when it was disconnected on another page since (HB-2205).
  const noSend = (conn?.attachedTo || []).some(x => x.id === agentId && x.gmailNoSend);
  const form = mode === 'create' ? { name: $('appName').value.trim() || m.name, profile: ($('appProfile') && $('appProfile').value) || profiles[0]?.id, telegram: $('appTelegram').checked } : null;
  // The account, the name and the rest are the press's, read above; the button is held from the press, through the
  // question that an account another agent runs this app on asks (the page's own dialog, HB-1626), and given back on a No.
  await withBusy($('appGoBtn'), async () => {
    const shared = await appSharedOk(insp, agentId, connId); if (!shared.ok) return;
    if (here()) { $('appErr').textContent = ''; $('appOut').hidden = true; }
    let created = null;
    try {
      if (mode === 'create') {
        const { name } = form;
        const local = hosts.find(h => h.kind === 'local') || hosts[0];
        // Its chat with {app_dir}, {agent}… filled in for this agent, as its tasks are: they reached SOUL.md as written (HB-0259).
        // Read at the commit the dialog read, and that commit installed, whatever the branch points to by then: SOUL.md and
        // the code are one release (HB-1939). The ref (HEAD) is kept for Update.
        let chat = (m.chat || m.description)?.trim();
        if (m.chat && /\{(app_dir|data_dir|agent|name|env)\}/.test(m.chat)) chat = (await api('/v1/apps/inspect', { method: 'POST', body: { source: insp.source, ref: insp.sha, name } })).chat ?? chat;
        const a = created = await api('/v1/agents', { method: 'POST', body: { name, persona: chat || undefined,
          aiProfileId: form.profile, hostId: local?.id,
          telegram: form.telegram } });
        if (m.model) { try { await api(`/v1/agents/${a.id}/model`, { method: 'POST', body: { model: m.model } }); } catch { /* the source's default stays */ } }
        // Its account goes on before it first runs (it is materialized as the agent comes up).
        if (connId) { const problem = appAttachProblem(await api(`/v1/agents/${a.id}/connections/attach`, { method: 'POST', body: { connectionId: connId } }), false, connEmail); if (problem) throw new Error(problem); }
        await api(`/v1/agents/${a.id}/app/pending`, { method: 'POST', body: { fromCreation: true, source: insp.source, commit: insp.sha, values, ...(shared.allowShared ? { allowShared: true } : {}) } });
        created = null; // made whole: nothing below undoes it
        if (here()) $('appDlg').close();
        toast(`Creating "${name}" — ${m.name} installs as soon as it is running (its tests run first).`, 12000);
        await refresh(false);
      } else {
        toast(`Installing ${m.name}: copying it in, running its tests, scheduling it…`, 120000, 'progress');
        if (connId) { const problem = appAttachProblem(await api(`/v1/agents/${agentId}/connections/attach`, { method: 'POST', body: { connectionId: connId, ...(noSend && { gmailNoSend: true }) } }), true, connEmail); if (problem) throw new Error(problem); }
        await api(`/v1/agents/${agentId}/app`, { method: 'POST', body: { source: insp.source, values, ...(shared.allowShared ? { allowShared: true } : {}) } });
        if (here()) $('appDlg').close();
        toast(`${m.name} is installed and running.`);
        void v2LoadApp(agentId, true);
      }
    } catch (e) {
      // A half-made agent holds the name, so Create again said "name taken":
      // remove it, as doAdopt does (review, 2026-10-09).
      if (created) { try { await api(`/v1/agents/${created.id}`, { method: 'DELETE' }); } catch {} void refresh(false); }
      toast(here() ? 'Not installed.' : `${m.name} was not installed: ${e.message.split('\n')[0]}`, here() ? 6000 : 12000);
      if (!here()) return;
      $('appErr').textContent = e.message.split('\n')[0];
      if (e.data?.test?.output) { $('appOut').hidden = false; $('appOut').textContent = e.data.test.output; }
      else if (e.message.includes('\n')) { $('appOut').hidden = false; $('appOut').textContent = e.message; }
    }
  }, { current: here });
}
/** The Usage tab: the same page as ⋯ → Usage, inline. A read runs node in the
 *  container, so a sheet re-render within a minute reuses the last one. */
function forgetUsageCache() { v2UsageCache = null; }
let v2UsageCache = null;
async function v2LoadUsage(id) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  const fresh = v2UsageCache && v2UsageCache.id === id && Date.now() - v2UsageCache.at < 60_000;
  if (fresh) { $('v2UsageBody').innerHTML = html`${v2UsageCache.markup}`; void loadSpendCharts($('v2UsageBody')); return; }
  try {
    const u = await session.request(`/v1/agents/${id}/usage`);
    const markup = usageHTML(u, id);
    v2UsageCache = { id, at: Date.now(), markup };
    if ($('v2UsageBody') && !session.lifetime.signal.aborted) { $('v2UsageBody').innerHTML = html`${markup}`; void loadSpendCharts($('v2UsageBody')); }
  } catch (e) { if (session.lifetime.signal.aborted) return; if ($('v2UsageBody') && !session.lifetime.signal.aborted) $('v2UsageBody').innerHTML = html`<div class="sub">${e.message}</div>`; }
}

/** The Files tab: browse the agent's home (read-only), download a file or a folder. */
const v2FilesPath = new Map();
/** How the list is ordered: by name, by when changed, or by size; remembered on this device. */
let v2FilesSort = (() => { try { return JSON.parse(localStorage.getItem('hb-files-sort') || 'null') || { key: 'name', dir: 1 }; } catch { return { key: 'name', dir: 1 }; } })();
function v2FilesSortBy(id, key) {
  v2FilesSort = v2FilesSort.key === key ? { key, dir: -v2FilesSort.dir } : { key, dir: key === 'name' ? 1 : -1 };
  try { localStorage.setItem('hb-files-sort', JSON.stringify(v2FilesSort)); } catch {}
  void v2LoadFiles(id, v2FilesPath.get(id) || '');
}
/** Folders first, then files, each in the chosen order (name: natural, case-blind). */
function v2FilesOrder(entries) {
  const { key, dir } = v2FilesSort;
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
  const cmp = key === 'mtime' ? (a, b) => (Date.parse(a.mtime || 0) || 0) - (Date.parse(b.mtime || 0) || 0) || byName(a, b)
    : key === 'size' ? (a, b) => (a.size || 0) - (b.size || 0) || byName(a, b)
    : byName;
  const rank = (e) => (e.type === 'dir' ? 0 : 1);
  return [...entries].sort((a, b) => rank(a) - rank(b) || dir * cmp(a, b));
}
/**
 * A file shown here, in the tab, with a way back: a new browser tab had no
 * obvious way back on a phone (Chris, 2026-10-23) — and the app installed on
 * a phone's home screen has no browser bar at all, so sound, video and PDF
 * (the player and the reader the browser has) open here too. Together these
 * are what the server shows inline (inlineType()); the rest downloads.
 */
const V2_TEXT_FILE = /\.(txt|md|markdown|log|csv|tsv|json|jsonl|ya?ml|toml|ini|cfg|conf|py|m?js|ts|sh|c|cc|cpp|h|sql|xml|s?v|diff|patch|env|html?|svg)$/i;
const V2_IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;
const V2_AUDIO_FILE = /\.(mp3|wav|ogg|m4a)$/i;
const V2_VIDEO_FILE = /\.(mp4|webm)$/i;
const V2_PDF_FILE = /\.pdf$/i;
const V2_VIEW_MAX = 2 * 1024 * 1024;
const v2ShownHere = (n) => !/\.[a-z0-9]+$/i.test(n) || V2_TEXT_FILE.test(n) || V2_IMAGE_FILE.test(n) || V2_AUDIO_FILE.test(n) || V2_VIDEO_FILE.test(n) || V2_PDF_FILE.test(n);
/**
 * A text file's first `max` bytes, and whether there was more (`cut`): the rest is not read.
 * The size the folder listed may be old (a log grows), and the whole of a much bigger file was
 * read and drawn past the cap (HB-1042). A character cut in two at the end is left out.
 */
async function v2ReadUpTo(res, max) {
  const reader = res.body?.getReader?.();
  if (!reader) { const t = await res.text(); return { text: t.slice(0, max), cut: t.length > max }; }
  const dec = new TextDecoder();
  let text = '', n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + dec.decode(), cut: false };
    if (n + value.length > max) {
      text += dec.decode(value.subarray(0, max - n), { stream: true });
      await reader.cancel().catch(() => {});
      return { text, cut: true };
    }
    n += value.length;
    text += dec.decode(value, { stream: true });
  }
}
async function v2OpenFile(id, folder, name, size) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  const box = $('v2Files'); if (!box || box.dataset.agent !== id) return;
  const p = (folder ? folder + '/' : '') + name;
  const gen = (v2FilesGen.get(id) || 0) + 1; v2FilesGen.set(id, gen);
  const stale = () => session.lifetime.signal.aborted || box.dataset.agent !== id || v2FilesGen.get(id) !== gen;
  const url = `/v1/agents/${id}/fs/file?path=${encodeURIComponent(p)}`;
  const back = html`<button ${onAction('click', 'v2LoadFiles', [`${id ?? ''}`, `${folder ?? ''}`])} title="Back to the folder">← Back</button>`;
  const bar = html`<div class="v2row"><div class="v2k">File</div><div class="v2v">${back}
      <span style="font-family:ui-monospace,monospace;overflow-wrap:anywhere">~/${folder ? folder + '/' : ''}<b>${name}</b></span>
      <span class="sub">${fmtBytes(size || 0)}</span>
      <a class="btn" href="${url}&inline=1" target="_blank" rel="noopener" ${onAction('click', 'sfOpen', [{ $: 'event' }, { $: 'el' }, `${url}&check=1`], 'return')} title="Open in a new tab">Open in a tab</a>
      <a class="btn" href="${url}" download ${onAction('click', 'sfLink', [{ $: 'event' }, { $: 'el' }, `${name ?? ''}`], 'return')} title="Download">⬇</a></div></div>`;
  box.innerHTML = html`${bar}<div class="sub" style="padding:8px 0">Loading…</div>`;
  const isText = !/\.[a-z0-9]+$/i.test(name) || V2_TEXT_FILE.test(name);
  const src = `${url}&inline=1`;
  const said = (text) => { if (!stale()) box.innerHTML = html`${bar}<div id="v2FileBody" class="sub" style="padding:8px 0;color:var(--bad)">${text}</div>`; };
  // At the public address the file may want a fresh second factor, which a frame, a picture or
  // a player can neither ask for nor say it wants (a frame has no error for a 401). There the file
  // route is asked whether it may be read (check=1: answered without reading it), through api(),
  // which asks for the factor when it has lapsed. No read of its folder, and no second download.
  const mayRead = () => session.request(`${url}&check=1`);
  // A PDF: asked first, then the frame reads it from the server, sandboxed as it is served.
  if (V2_PDF_FILE.test(name) && appConfig.publicAddress) {
    try { await mayRead(); } catch (e) { said(e.message); return; }
    if (stale()) return;
  }
  // The browser's own viewer, player or reader, in the tab (the file is served sandboxed: no scripts, no cookies).
  const media = V2_IMAGE_FILE.test(name) ? html`<img src="${src}" alt="${name}" style="max-width:100%;height:auto;border-radius:8px">`
    : V2_AUDIO_FILE.test(name) ? html`<audio controls src="${src}" style="width:100%;max-width:520px"></audio>`
    : V2_VIDEO_FILE.test(name) ? html`<video controls playsinline src="${src}" style="max-width:100%;max-height:70vh;border-radius:8px;background:#000"></video>`
    : V2_PDF_FILE.test(name) ? html`<iframe src="${src}" title="${name}" style="width:100%;height:70vh;border:1px solid var(--line);border-radius:8px;background:#fff"></iframe>`
    : '';
  if (media) {
    box.innerHTML = html`${bar}<div id="v2FileBody" style="padding:8px 0">${media}</div>`;
    // A picture or a player: at the public address, a factor that lapsed is its load failing
    // (HB-0589). Then the check, which asks for it, and the file once more. Not asked first:
    // most loads need no factor.
    const shown = box.querySelector('#v2FileBody > img, #v2FileBody > audio, #v2FileBody > video');
    if (shown && appConfig.publicAddress) shown.addEventListener('error', async () => {
      if (stale()) return;
      try { await mayRead(); } catch (e) { said(e.message); return; }
      if (stale() || !shown.isConnected) return;
      shown.addEventListener('error', () => said('It could not be shown here. Open it in a tab or download it.'), { once: true });
      shown.src = `${src}&again=1`;
    }, { once: true });
    return;
  }
  if (!isText || (size || 0) > V2_VIEW_MAX) {
    box.innerHTML = html`${bar}<div id="v2FileBody" class="sub" style="padding:8px 0">${isText ? 'Too big to show here (over 2 MB).' : 'This kind of file is not shown here.'} Open it in a tab or download it.</div>`;
    return;
  }
  try {
    const res = await sfFetch(`${url}&inline=1`, { signal: session.lifetime.signal });
    if (stale()) return;
    if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || res.statusText); }
    const { text, cut } = await v2ReadUpTo(res, V2_VIEW_MAX);
    if (stale()) return;
    const more = cut ? html`<div class="sub" style="padding:4px 0">Only the first 2 MB is shown: the file is bigger now than when its folder was read. Open it in a tab or download it for the rest.</div>` : '';
    box.innerHTML = html`${bar}${more}<pre id="v2FileBody" data-untrusted style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:12.5px;line-height:1.45;margin:8px 0;padding:10px;border:1px solid var(--line);border-radius:8px;background:var(--panel-2);max-height:70vh;overflow:auto"></pre>`;
    // The file's text goes in as text, after the markup is placed: nothing in it reaches the parser (HB-1623).
    setTextAsParsed(box.querySelector('#v2FileBody'), text);
  } catch (e) {
    if (stale()) return;
    box.innerHTML = html`${bar}<div id="v2FileBody" class="sub" style="padding:8px 0;color:var(--bad)">${e.message}</div>`;
  }
}
// Each read numbered per agent: a slow read of the folder left behind landed
// after the one clicked into, and showed it under the newer path (#94).
const v2FilesGen = new Map();
async function v2LoadFiles(id, path) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  const box = $('v2Files'); if (!box || box.dataset.agent !== id) return;
  v2FilesPath.set(id, path);
  const gen = (v2FilesGen.get(id) || 0) + 1; v2FilesGen.set(id, gen);
  const a = v2Find(id);
  const ws = a ? `.openclaw/agents/${a.slug}/agent` : '';
  let r;
  try { r = await session.request(`/v1/agents/${id}/fs?path=${encodeURIComponent(path)}`); }
  catch (e) {
    if (session.lifetime.signal.aborted || v2FilesGen.get(id) !== gen || box.dataset.agent !== id) return;
    box.innerHTML = html`<div class="sub" style="color:var(--bad)">${e.message}</div>`;
    if (e.status !== 404 || !path) return;
    // The folder it was left in is gone (the agent tidied up): its home folder instead, and said. It was asked for at every
    // opening of the tab, and "No such file or folder." alone left no way to the others (HB-2157).
    await v2LoadFiles(id, '');
    const note = $('v2UploadNote');
    if (note && !session.lifetime.signal.aborted && !v2FilesPath.get(id)) { note.hidden = false; note.textContent = `“${path}” is not there any more. This is its home folder.`; }
    return;
  }
  if (box.dataset.agent !== id || v2FilesGen.get(id) !== gen) return;
  const segs = (r.path || '').split('/').filter(Boolean);
  const crumb = [html`<a href="#" ${onAction('click', 'v2LoadFiles', [`${id ?? ''}`, ""], 'prevent')}>home</a>`]
    .concat(segs.map((s, i) => html` / <a href="#" ${onAction('click', 'v2LoadFiles', [`${id ?? ''}`, `${segs.slice(0, i + 1).join('/') ?? ''}`], 'prevent')}>${s}</a>`));
  const dl = (kind, p) => `/v1/agents/${id}/fs/${kind}?path=${encodeURIComponent(p)}`;
  const rows = v2FilesOrder(r.entries).map(e => {
    const p = (r.path ? r.path + '/' : '') + e.name;
    // What the browser can show opens here in the tab, with ← Back (v2OpenFile; its bar
    // offers a new tab and ⬇); the rest only downloads. Mirrors inlineType() on the server.
    const open = e.type === 'dir' ? html`<a href="#" ${onAction('click', 'v2LoadFiles', [`${id ?? ''}`, `${p ?? ''}`], 'prevent')}>📁 ${e.name}/</a>`
      : e.type === 'file' && v2ShownHere(e.name) ? html`📄 <a href="${dl('file', p)}&inline=1" ${onAction('click', 'v2OpenFile', [`${id ?? ''}`, `${r.path || ''}`, `${e.name ?? ''}`, (Number(e.size) || 0)], 'prevent')} title="Open here">${e.name}</a>`
      : html`${e.type === 'link' ? '🔗' : '📄'} ${e.name}`;
    const get = e.type === 'dir' ? html`<a class="btn" href="${dl('archive', p)}" ${onAction('click', 'sfLink', [{ $: 'event' }, { $: 'el' }, "folder.tar.gz"], 'return')} title="This folder as a .tar.gz">⬇ .tar.gz</a>`
      : e.type === 'file' ? html`<a class="btn" href="${dl('file', p)}" download ${onAction('click', 'sfLink', [{ $: 'event' }, { $: 'el' }, `${e.name ?? ''}`], 'return')} title="Download">⬇</a>` : '';
    return html`<tr><td>${open}</td><td class="num">${e.type === 'dir' ? '' : fmtBytes(e.size)}</td><td class="sub">${e.mtime ? ago(e.mtime) : ''}</td><td>${get}</td></tr>`;
  });
  // .openclaw itself, not every name starting so (.openclaw-notes is the agent's own): the server's rule (#117).
  const here = r.path || '';
  const canUpload = !(here === '.openclaw' || here.startsWith('.openclaw/')) || here === ws || here.startsWith(ws + '/');
  box.innerHTML = html`<div class="v2row"><div class="v2k">Folder</div><div class="v2v"><span style="font-family:ui-monospace,monospace">~/ ${crumb}</span>
      ${ws && (r.path || '') !== ws ? html`<button ${onAction('click', 'v2LoadFiles', [`${id ?? ''}`, `${ws ?? ''}`])}>Workspace</button>` : ''}
      <a class="btn" href="${dl('archive', r.path || '')}" ${onAction('click', 'sfLink', [{ $: 'event' }, { $: 'el' }, "folder.tar.gz"], 'return')} title="This folder as a .tar.gz">⬇ Whole folder</a>
      ${canUpload ? html`<button ${onAction('click', 'clickById', ["v2UploadInput"])} title="Put a file from this computer into this folder">⬆ Upload…</button><input type="file" id="v2UploadInput" multiple hidden data-saves ${onAction('change', 'v2UploadFiles', [`${id ?? ''}`, `${r.path || ''}`, { $: 'files' }])}>` : ''}
      <span class="sub">Click a name to open it here, ⬇ to download. ${canUpload ? 'Drop files on the list to upload them here.' : "OpenClaw's own state — uploads go in the workspace or outside .openclaw."} Its workspace holds what it wrote; memory is under .openclaw.</span></div></div>
    <div id="v2FilesDrop">${r.entries.length ? html`<table class="tbl"><thead><tr>${[['name', 'Name', ''], ['size', 'Size', 'num'], ['mtime', 'Changed', '']].map(([k, l, cls]) => html`<th${cls ? html` class="${cls}"` : ''}><a href="#" class="v2fsort${v2FilesSort.key === k ? ' on' : ''}" ${onAction('click', 'v2FilesSortBy', [`${id ?? ''}`, `${k}`], 'prevent')} title="Sort by ${l.toLowerCase()}">${l}${v2FilesSort.key === k ? (v2FilesSort.dir > 0 ? ' ▲' : ' ▼') : ''}</a></th>`)}<th></th></tr></thead><tbody>${rows}</tbody></table>` : html`<div class="sub" style="padding:8px 0">Empty folder.</div>`}</div>
    <div id="v2UploadNote" class="sub" hidden></div>`;
  if (canUpload) {
    const drop = $('v2FilesDrop');
    drop.ondragover = (ev) => { ev.preventDefault(); drop.style.outline = '2px dashed var(--accent)'; };
    drop.ondragleave = () => { drop.style.outline = ''; };
    drop.ondrop = (ev) => { ev.preventDefault(); drop.style.outline = ''; void v2UploadFiles(id, r.path || '', ev.dataTransfer.files); };
  }
}

/** Upload files (from a picker or a drop) into a folder of the agent's home; asks before replacing. */
async function v2UploadFiles(id, path, files) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  const list = [...(files || [])]; if (!list.length) return;
  const note = $('v2UploadNote'); if (note) { note.hidden = false; }
  const say = (t) => { if (note) note.textContent = t; };
  let done = 0;
  const failed = [], notes = [];
  for (const f of list) {
    if (session.lifetime.signal.aborted) return;
    say(`Uploading ${f.name} (${fmtBytes(f.size)})…`);
    const put = async (overwrite) => sfFetch(`/v1/agents/${id}/fs/file?path=${encodeURIComponent(path)}&name=${encodeURIComponent(f.name)}${overwrite ? '&overwrite=1' : ''}`,
      { signal: session.lifetime.signal, method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: f }); // the session cookie is the auth
    try {
      let res = await put(false);
      if (session.lifetime.signal.aborted) return;
      if (res.status === 409) {
        if (!await session.confirm(`${f.name} is already in this folder. Replace it?`, { yes: 'Replace', danger: true })) continue;
        if (session.lifetime.signal.aborted) return;
        res = await put(true);
      }
      const answer = await res.json().catch(() => ({}));
      if (!res.ok) { failed.push(`${f.name}: ${answer.error || res.statusText}`); continue; }
      if (answer.warning) notes.push(`⚠ ${answer.warning}`); // the setup fields a SOUL.md no longer uses (HB-2110)
      done++;
    } catch (e) { if (session.lifetime.signal.aborted) return; failed.push(`${f.name}: ${e.message}`); }
  }
  // The count and each file's reason, said after the folder is drawn again:
  // the redraw replaced the reason with a bare count (#118). Not when the
  // person has moved on to another folder meanwhile.
  if (session.lifetime.signal.aborted || v2FilesPath.get(id) !== path) return;
  await v2LoadFiles(id, path);
  const after = $('v2UploadNote'); if (session.lifetime.signal.aborted || !after || $('v2Files')?.dataset.agent !== id || v2FilesPath.get(id) !== path) return;
  after.hidden = false;
  after.innerHTML = html`${[`${done} of ${list.length} uploaded.`, ...failed, ...notes].map((line, i) => i ? html`<br>${line}` : line)}`;
  if (failed.length) after.style.color = 'var(--bad)';
}

function v2MemberPane(a) {
  // Every app it is in, not only Telegram. Asleep is not down: a Telegram
  // message wakes it, so the link stays (only Telegram agents sleep).
  const asleep = a.state === 'STOPPED' && !!a.hibernatedAt;
  const links = a.state === 'RUNNING' || asleep ? agentChannelLinks(a) : [];
  const apps = v2ChannelKinds(a).map(k => V2_CHAN_LABEL[k]);
  const named = apps.length > 1 ? `${apps.slice(0, -1).join(', ')} or ${apps.at(-1)}` : apps[0];
  // Web chat, when the owner gave it (2026-09-29): the page itself is a way in.
  const web = a.webChat && a.state !== 'ARCHIVED' ? html`<div class="v2row"><div class="v2k">On the web</div><div class="v2v">
      <button class="${apps.length ? '' : 'primary'}" ${onAction('click', 'v2Close openWebChat', [[], [`${a.id ?? ''}`]])}>💬 Chat</button>
      <span class="sub">Talk to it right here${asleep ? ' — a message wakes it' : ''}. No chat app needed.</span></div></div>` : '';
  if (a.webChat && !apps.length) return html`${web}${v2MemberAbout(a)}`;
  return html`${web}<div class="v2row"><div class="v2k">Chat</div><div class="v2v">
      ${links.map((l, i) => html`<a class="btn${i ? '' : ' primary'}" href="${l.url}" target="_blank" rel="noopener">Open in ${V2_CHAN_LABEL[l.kind]}</a>`)}
      ${links.some(l => l.kind === 'telegram') ? html`<a class="btn" href="${tgWebLink(botOf(a))}" target="_blank" rel="noopener">Telegram Web</a>` : ''}
      ${asleep ? html`<span>Asleep — a message wakes it.</span>` : links.length ? '' : html`<span>Not running right now.</span>`}
      ${named ? html`<span class="sub">It answers in ${named}, which works wherever you are.</span>` : ''}</div></div>
    ${v2MemberAbout(a)}`;
}
function v2MemberAbout(a) {
  return html`${a.persona ? html`<div class="v2row"><div class="v2k">What it does</div><div class="v2v">${a.persona}</div></div>` : ''}
    <div class="v2row"><div class="v2k">Memory</div><div class="v2v">${a.ops ? 'Yours alone — only you talk to it.' : 'Shared — it remembers what everyone who uses it tells it, and anyone who talks to it can get at what it remembers.'}</div></div>`;
}

/**
 * Chat on the web (2026-09-29): a member the owner trusts talks to the agent
 * here, in a conversation of their own. Everything the agent says is shown
 * as plain text (escaped; line breaks kept by the bubble's pre-wrap) — never
 * as HTML.
 */
let webChatAgentId = null;
// Per agent: one waiting reply blocked Send for every other agent, and its
// "…thinking" line was taken off whichever chat was open (review, 2026-10-09).
let webChatSending = new Set();
const webChatWait = (id) => [...$('wchatLog').querySelectorAll('.wchat-msg.wait')].find(el => el.dataset.wait === id);
// `at`, on what was read from the log (data-log): when the log says it was said, by the
// server's clock ('' when it gives none).
// `mid`: a message's id, on its bubble, read or sent here; `replyTo`, on an answer drawn here, the id of the message it answers.
const webChatBubble = (role, text, cls = '', at = null, mid = '', replyTo = '') => html`<div class="wchat-msg${role === 'user' ? ' me' : ''}${cls}"${at === null ? '' : html` data-log${at ? html` data-at="${at}"` : ''}`}${mid ? html` data-mid="${mid}"` : ''}${replyTo ? html` data-reply-to="${replyTo}"` : ''}>${text}</div>`;
/**
 * What was sent in this open before its read came, that the read holds already (HB-1041): the
 * message, by its id, and its answer when the log answers it in the same words. Kept after the
 * log, both showed twice. `messages`: the read's; `at`: the place in them of each id.
 */
function webChatReadHas(el, messages, at) {
  const mid = el.dataset.mid || el.dataset.replyTo;
  if (!mid || !at.has(mid)) return false;
  if (el.dataset.mid) return true;
  const next = messages[at.get(mid) + 1];
  return next?.role === 'assistant' && webChatSameWords(next.text, el.textContent);
}
/** Its answer is in the log already: the log's copy of the message, then the same words from the agent (an answer that came after the read). */
function webChatLogAnswered(mid, reply) {
  const mine = [...$('wchatLog').querySelectorAll('.wchat-msg.me[data-log][data-mid]')].find(el => el.dataset.mid === mid);
  const next = mine?.nextElementSibling;
  return !!next && next.hasAttribute('data-log') && !next.classList.contains('me') && webChatSameWords(next.textContent, reply);
}
const webChatScroll = () => { const l = $('wchatLog'); l.scrollTop = l.scrollHeight; };
/**
 * A guest's 💬 Chat. On a rebuilt agent it is OpenClaw's own chat — the
 * owner's console, cut down to this person's conversations (the console with
 * identities, 2026-09-30). It needs a secure context (https) like the owner's;
 * without one, or on an agent not rebuilt yet, the chat here is used instead.
 */
async function openWebChat(id) {
  const a = v2Find(id); if (!a) return;
  if (!window.isSecureContext) {
    const httpsHere = location.protocol === 'http:' && location.hostname !== 'localhost' ? `https://${location.host}` : null;
    return openWebChatPanel(id, `The full chat needs a secure page${httpsHere ? ` — open ${httpsHere}` : ' (https)'} for it. Meanwhile, chat here.`);
  }
  // A newer chat or console selection retires this access read and its verification (HB-0991).
  const ticket = nextConsoleOpening(), person = pagePerson;
  let acc = null;
  const request = openingRequest($('consoleDlg'), undefined, ticket);
  try { acc = await api(`/v1/agents/${id}/console/access`, { signal: request.signal, requestSession: request }); } catch { acc = null; }
  if (!ticket.ok() || person !== pagePerson || pagePersonAway || pageSignedOut) return;
  if (acc?.console === 'identity' && acc.session) return openGuestConsole(a, acc.session, ticket);
  return openWebChatPanel(id, acc?.console === 'needs-rebuild' ? acc.reason : '');
}
/** A guest's conversation read in the chat here: their own seen mark, as the console's (HB-1139). */
function webChatSeen(id) {
  if (!id) return;
  const a = (agents || []).find(x => x.id === id);
  if (a?.unread) { a.unread = false; renderV2(); }
  api(`/v1/agents/${id}/seen`, { method: 'POST' }).catch(() => {});
}
/**
 * The box belongs to one agent at a time. What it held for another agent waits
 * in webChatDrafts, so text never carries into the wrong agent's chat, where
 * Enter would send it, and switching agent loses nothing.
 */
let webChatDrafts = new Map();
let webChatBoxFor = null;
/**
 * Per agent: what was sent since its log was last read, each with that read (`after`, its
 * newest time; `logged`, the same words in it; `untimed`, those with no time), whether it
 * may not have arrived (`unsure`: 502, 504, no answer) and whether it is still waiting for
 * its answer (`waiting`). Reopening draws the log from the
 * server, so this is where such a message is got back from (HB-0446).
 * New sends carry a UUID whose transcript receipt confirms delivery without comparing
 * clocks. The counts below remain for old pages and older servers. The log holds only
 * 100 messages, so a count of the whole log could not tell an often-said "ok" apart
 * (HB-0495): only what comes after the read is counted, against the sends that followed it,
 * answered or not. Send does not wait for the log: one sent before it was read, like one after
 * a read that failed (or could not be done), is counted by time from when it was sent
 * (`sentAt`, in the server's time when an answer has said what that is: serverAheadMs), never
 * against the whole log; the same words sent after the read, in that open, join them. A message
 * the log gives no time is counted by its words, against those with no time when it was read.
 * Answered with nothing in doubt, a send's group goes (webChatAnswered): the next send of those
 * words keeps how many there were (`before`), from their bubbles in the log.
 */
let webChatUnsure = new Map();
// Each open of a chat is a turn (latest('webChat')): a send keeps the open it was sent in (its `open`), and counts against
// the read that came before it; one sent in an earlier open is not ok() any more.
/** The open whose conversation has been read (or could not be): a send before then follows no read (`sentAt`). */
let webChatReadOpen = latest.now('webChat');
/** That open's read failed, or said the conversation could not be read: what is sent then follows no read (`sentAt`). */
let webChatUnread = false;
/** One message at a time to an agent: the next waits for its answer. Not for the log to be read. */
const webChatCanSend = (id) => !webChatSending.has(id);
/** The same words, the one test for both counts (webChatSend's of the log as read, webChatOfferUnsure's of the next): trimmed, both sides. */
const webChatSameWords = (a, b) => String(a ?? '').trim() === String(b ?? '').trim();
/** A UUID also works on private HTTP, where crypto.randomUUID is unavailable. */
function webChatMessageId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
/** The same words sent after the same read: a group, counted together (webChatOfferUnsure). Sent with no read: a group of their own. */
const webChatKey = (s) => JSON.stringify([s.text, s.after ?? null, s.logged, s.untimed, !!s.sentAt]);
/** How far this browser's clock may be ahead of the machine's: a copy timed that much before a send with no read is still taken as its. */
const WEBCHAT_CLOCKS_MS = 5000;
/** With the server's time known (serverAheadMs, from a Date header's whole seconds): the allowance for those seconds, and the trip (SERVER_CLOCK_TRIP_MS). */
const WEBCHAT_DATE_MS = 2000;
/** The session is over: nothing of this person's stays on the page or can be sent. What they had waits (pagePersonIs). */
function webChatPutAway() {
  const box = $('wchatText');
  if (webChatBoxFor && box.value) webChatDrafts.set(webChatBoxFor, box.value);
  box.value = '';
  webChatBoxFor = null; webChatAgentId = null;
  $('wchatLog').innerHTML = ''; $('wchatErr').textContent = '';
  $('wchatNote').textContent = ''; $('wchatNote').hidden = true;
  if ($('webChatDlg').open) $('webChatDlg').close();
}
/** Another account is here. New holders, not emptied ones: a send still waiting writes to its own person's, which nobody reads now. */
function webChatForget() {
  webChatPutAway();
  webChatDrafts = new Map(); webChatUnsure = new Map(); webChatSending = new Set();
}
function webChatShowDraft(id) {
  if (webChatBoxFor === id) return;
  const box = $('wchatText');
  if (webChatBoxFor && box.value) webChatDrafts.set(webChatBoxFor, box.value);
  box.value = webChatDrafts.get(id) ?? '';
  webChatDrafts.delete(id);
  webChatBoxFor = id;
}
/** A refused message goes back to its own agent's box, ahead of anything typed since (HB-0446, HB-0477). `drafts`: the person who sent it. */
function webChatGiveBack(id, text, drafts = webChatDrafts) {
  const box = $('wchatText');
  const ahead = (typed) => typed ? `${text}\n${typed}` : text;
  if (drafts === webChatDrafts && webChatBoxFor === id) box.value = ahead(box.value);
  else drafts.set(id, ahead(drafts.get(id)));
}
/**
 * A send answered: its message arrived. Its group goes when nothing in it is in doubt, so a
 * long chat does not keep one record per message; the next send of the same words in this
 * open counts its bubble instead (`before`). Kept when one of them may not have arrived or
 * still waits, or the chat was opened again since: its bubbles are not on that log.
 */
function webChatAnswered(id, record, unsure = webChatUnsure) {
  const list = unsure.get(id) ?? [], k = webChatKey(record);
  const group = list.filter(s => webChatKey(s) === k);
  // Sent with no read: counted by time from the first of them, so they stay together.
  if (record.sentAt || !record.open.ok() || group.some(s => s.unsure || (s.waiting && s !== record) || s.open !== record.open)) return;
  const left = list.filter(s => webChatKey(s) !== k);
  if (left.length) unsure.set(id, left); else unsure.delete(id);
}
/**
 * The log has been read: a message that may not have arrived and is not in it comes
 * back to the box, and is said to. Never sent again by itself. A log that could not be
 * read (a note: rebuilt, moved or busy, often just after the 502 or 504) tells nothing, so
 * the message waits for the next time, with the sends after the same read; a group with
 * nothing in doubt has nothing to wait for, and goes.
 */
function webChatOfferUnsure(id, r) {
  const sent = webChatUnsure.get(id);
  if (!sent) return;
  const key = webChatKey;
  if (r.note) {
    const doubt = new Set(sent.filter(s => s.unsure || s.waiting).map(key));
    const left = sent.filter(s => s.open.ok() || doubt.has(key(s)));
    if (left.length) webChatUnsure.set(id, left); else webChatUnsure.delete(id);
    return;
  }
  // The same words sent after the same read: how many arrived since it, against how many were sent.
  // Sent before this open: counted now. Sent in this open, before this read came: counted at the next.
  // Not one still waiting for its answer, with those sent after the same read: it may yet
  // fail with a 504, and then it is counted with them (dropped now, it was never offered back).
  const due = sent.filter(s => !s.open.ok()), waiting = new Set(due.filter(s => s.waiting).map(key));
  const kept = sent.filter(s => s.open.ok() || waiting.has(key(s)));
  const groups = new Map();
  for (const s of due.filter(s => !waiting.has(key(s)))) groups.set(key(s), [...(groups.get(key(s)) ?? []), s]);
  const lost = [];
  for (const group of groups.values()) {
    // New sends are correlated with their transcript marker, even when the
    // runner's clock differs or their bubble has fallen outside the last 100.
    // A partial history can prove arrival, but cannot prove absence.
    const g = r.delivery ? group.filter(s => !s.messageId) : group;
    if (r.delivery) for (const s of group.filter(s => s.messageId && s.unsure)) {
      if ((r.delivery.received || []).includes(s.messageId)) continue;
      if (!(r.delivery.checked || []).includes(s.messageId)) { kept.push(s); continue; }
      if (!lost.includes(s.text)) lost.push(s.text);
    }
    const unsure = g.filter(s => s.unsure).length; if (!unsure) continue;
    // `before`: those answered in its open before the first of these, whose records went (webChatAnswered).
    const { text, after, logged, untimed, before = 0, sentAt } = g[0];
    const same = (r.messages || []).filter(m => m.role === 'user' && webChatSameWords(m.text, text));
    // Sent with no read before it (before the read came, or it failed or could not be done): only
    // a copy the log times from the first of these on, in the server's time when an answer has
    // given it (this browser's clock may be well off), else by this browser's less a little. One
    // with no time is not taken for it, so it comes back. Never the whole log, where an older "ok" hid it.
    // Said after the read; and one with no time that the read does not account for: its time
    // unknown, it is taken by its words. A log with no times when it was read: counted whole.
    const from = sentAt && (serverAheadMs === null ? Date.parse(sentAt) - WEBCHAT_CLOCKS_MS : Date.parse(sentAt) + serverAheadMs - WEBCHAT_DATE_MS);
    const since = sentAt
      ? same.filter(m => Date.parse(m.at) >= from).length
      : after
      ? same.filter(m => Date.parse(m.at) > Date.parse(after)).length + Math.max(0, same.filter(m => !Date.parse(m.at)).length - untimed)
      : same.length - logged;
    if (since - (g.length - unsure + before) < unsure && !lost.includes(text)) lost.push(text);
  }
  if (kept.length) webChatUnsure.set(id, kept); else webChatUnsure.delete(id);
  if (!lost.length) return;
  for (const text of lost.reverse()) webChatGiveBack(id, text); // each goes ahead of the last: the first sent ends up first
  $('wchatErr').textContent = `${lost.length === 1 ? 'A message you sent is' : 'Messages you sent are'} not in this conversation, so ${lost.length === 1 ? 'it' : 'they'} may not have been delivered. ${lost.length === 1 ? 'It is' : 'They are'} back in the box: send or clear as you wish.`;
}
async function openWebChatPanel(id, note = '') {
  const a = v2Find(id); if (!a) return;
  // Signed in again, and who it is not read yet: the last person's draft waits for that.
  if (pagePersonAway) {
    await loadMyAccount();
    if (pagePersonAway) { toast('Could not check who is signed in. Try again in a moment.'); return; }
  }
  const drafts = webChatDrafts;
  $('wchatNote').textContent = note;
  $('wchatNote').hidden = !note;
  webChatAgentId = id;
  const open = latest('webChat');
  webChatShowDraft(id);
  // Send does not wait for the conversation: one sent before it is read follows no read, as one
  // after a read that failed, and is counted by its time (webChatSend's `sentAt`).
  $('wchatSend').disabled = !webChatCanSend(id);
  $('wchatAgent').textContent = a.name;
  $('wchatErr').textContent = '';
  $('wchatLog').innerHTML = '<div class="sub" id="wchatEmpty">Loading your conversation…</div>';
  if (!$('webChatDlg').open) $('webChatDlg').showModal();
  $('wchatText').focus();
  try {
    const pending = (webChatUnsure.get(id) || []).filter(s => s.messageId && (s.unsure || s.waiting)).slice(0, 100).map(s => s.messageId);
    const r = await api(`/v1/agents/${id}/chat`, pending.length ? { headers: { 'x-hatchabot-message-ids': pending.join(',') } } : {});
    // Opened again meanwhile: that open's read draws the log.
    if (webChatAgentId !== id || webChatDrafts !== drafts || !open.ok()) return;
    webChatUnread = !!r.note;
    // Sent in this open before the read came: their bubbles, answers and "…thinking" stay, after the log;
    // not those the read holds already (HB-1041).
    const read = r.messages || [], at = new Map(read.map((m, i) => [m.messageId, i]).filter(([mid]) => mid));
    const sentHere = [...$('wchatLog').children].filter(el => !el.hasAttribute('data-log') && el.id !== 'wchatEmpty' && !webChatReadHas(el, read, at));
    $('wchatLog').innerHTML = read.length ? html`${read.map(m => webChatBubble(m.role, m.text, '', m.at ?? '', m.messageId))}`
      : r.note || !sentHere.length ? html`<div class="sub" id="wchatEmpty">${r.note || 'Nothing here yet — say hello.'}</div>` : '';
    $('wchatLog').append(...sentHere);
    if (webChatSending.has(id) && !webChatWait(id)) $('wchatLog').insertAdjacentHTML('beforeend', html`<div class="wchat-msg wait" data-wait="${id}">…thinking</div>`);
    webChatOfferUnsure(id, r);
    webChatScroll();
    if (!r.note) webChatSeen(id); // read, and on the screen
  } catch (e) {
    if (webChatAgentId !== id || webChatDrafts !== drafts || !open.ok()) return;
    webChatUnread = true;
    $('wchatEmpty')?.remove();
    $('wchatErr').textContent = e.message;
  } finally {
    if (webChatAgentId === id && webChatDrafts === drafts && open.ok()) {
      webChatReadOpen = open;
      $('wchatSend').disabled = !webChatCanSend(id);
    }
  }
}
async function webChatSend() {
  const id = webChatAgentId, box = $('wchatText');
  const text = box.value.trim();
  // Send (and Enter) goes at once, read or not: before the conversation is read it follows no read (sentAt, below).
  if (!id || !text || !webChatCanSend(id)) return;
  // This person's, for when the answer lands: by then the next person may be signed in.
  const drafts = webChatDrafts, unsure = webChatUnsure, sending = webChatSending;
  const stillHere = () => webChatDrafts === drafts && !pagePersonAway; // anything else: nothing said, on a sign-in screen or to someone else
  const onScreen = () => webChatDrafts === drafts && webChatAgentId === id;
  sending.add(id); $('wchatSend').disabled = true;
  const name = v2Find(id)?.name || 'The agent';
  $('wchatErr').textContent = '';
  $('wchatEmpty')?.remove();
  box.value = '';
  // Its own bubble, kept by reference: a reopen reloads the log without it, and the last message then is a delivered one.
  const log = $('wchatLog');
  // The read this send follows: the log's newest time then, and the same words in it, with no
  // time and in all. Kept for every send, answered or not: a reopen counts them all (webChatOfferUnsure).
  const after = [...log.querySelectorAll('.wchat-msg[data-at]')].map(el => el.dataset.at).filter(at => Date.parse(at)).sort((x, y) => Date.parse(x) - Date.parse(y)).pop();
  const read = [...log.querySelectorAll('.wchat-msg.me[data-log]')].filter(el => webChatSameWords(el.textContent, text));
  // No read before it: this open's has not come yet, or it failed or could not be done.
  const unread = webChatUnread || !webChatReadOpen.ok();
  // The same words sent in this open before its read came (sentAt): counted with them, by time from
  // the first, whether the read holds their copies or not. Counted against the read, one of them
  // answered was counted twice, in the read (`after`) and again by its bubble (`before`), and a
  // later one that arrived came back.
  const early = !unread && (unsure.get(id) ?? []).find(s => s.sentAt && s.open.ok() && webChatSameWords(s.text, text));
  // The same words sent since the read and answered: their records went (webChatAnswered), their bubbles stay.
  // With no read, none went: they are all still counted with it.
  const before = unread || early ? 0 : [...log.querySelectorAll('.wchat-msg.me[data-answered]')].filter(el => webChatSameWords(el.textContent, text)).length;
  const record = early
    ? { text, after: early.after, logged: early.logged, untimed: early.untimed, before, open: latest.now('webChat'), unsure: false, waiting: true, sentAt: new Date().toISOString() }
    : { text, after, logged: read.length, untimed: read.filter(el => !Date.parse(el.dataset.at)).length, before, open: latest.now('webChat'), unsure: false, waiting: true,
      // No read before it: the moment it was sent, by this browser's clock (webChatOfferUnsure puts it in the server's).
      ...(unread ? { sentAt: new Date().toISOString() } : {}) };
  record.messageId = webChatMessageId();
  unsure.set(id, [...(unsure.get(id) ?? []), record]);
  log.insertAdjacentHTML('beforeend', html`${webChatBubble('user', text, '', null, record.messageId)}`);
  const bubble = log.lastElementChild;
  log.insertAdjacentHTML('beforeend', html`<div class="wchat-msg wait" data-wait="${id}">…thinking</div>`);
  webChatScroll();
  let answered = false;
  try {
    const r = await api(`/v1/agents/${id}/chat`, { method: 'POST', body: { text, messageId: record.messageId } });
    answered = true; bubble.dataset.answered = '';
    // Its answer drawn once: a read that came meanwhile may hold it already (HB-1041).
    if (onScreen()) { webChatWait(id)?.remove(); if (!webChatLogAnswered(record.messageId, r.reply)) $('wchatLog').insertAdjacentHTML('beforeend', html`${webChatBubble('assistant', r.reply, '', null, '', record.messageId)}`); }
    else if (stillHere()) toast(`${name} answered — open its chat to read it.`, 8000); // not dropped without a word
  } catch (e) {
    // Refused (4xx): not in the conversation, so it comes back into its box and leaves
    // the log. Busy, too many this hour, not running, a guest's limited turn until a
    // rebuild (step 2), a session that ended, a second factor not given: all of them
    // (HB-0446). Anything else may have got through, and sending it again could say it
    // twice: no answer in time (504), no answer at all, or a failure after the gateway
    // had accepted it (502: src/orchestrator/conversation/webChat.ts has one exit for before and
    // after). It stays as sent, and that is said; reopening checks it (webChatOfferUnsure).
    const refused = e.status >= 400 && e.status < 500;
    if (refused) { bubble.remove(); unsure.set(id, (unsure.get(id) ?? []).filter(s => s !== record)); webChatGiveBack(id, text, drafts); }
    else record.unsure = true;
    // The server's own words already say so for 502 and 504.
    const said = refused || e.status === 502 || e.status === 504 ? e.message : `${e.message}${/[.!?…]$/.test(e.message) ? '' : '.'} It may have got through: reopen this chat to see before you send it again.`;
    // Said where they are typing; if they have moved on, in a toast.
    if (onScreen()) { webChatWait(id)?.remove(); $('wchatErr').textContent = said; }
    else if (stillHere()) toast(`${name}: ${said}${refused ? ' Your message is back in its box.' : ''}`, 8000);
  } finally {
    record.waiting = false;
    if (answered) webChatAnswered(id, record, unsure);
    sending.delete(id);
    if (onScreen()) $('wchatSend').disabled = !webChatCanSend(id);
    webChatScroll();
  }
}
// Enter sends, Shift+Enter is a new line (nothing is sent mid-composition, e.g. Japanese input).
$('wchatText').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); void webChatSend(); }
});
// The close event comes later (with an animation frame): reopened by then, the chat now showing stays live.
// Closed after a read that worked: what it showed until then was read (HB-1139).
$('webChatDlg').addEventListener('close', () => {
  if ($('webChatDlg').open) return;
  if (webChatAgentId && !webChatUnread && webChatReadOpen.ok()) webChatSeen(webChatAgentId);
  webChatAgentId = null;
});

/** Why a tab that reads from the running container is empty, in the agent's
 *  real state: a rebuild or a failure is not "stopped — start it". */
function v2NotRunning(a, what) {
  switch (a.state) {
    case 'PROVISIONING': return `It is being set up — ${what} show here once it is running.`;
    case 'REBUILDING': return `It is being rebuilt — ${what} show here again in a minute.`;
    case 'FAILED': return `It failed to start — see Overview, then Retry. ${what[0].toUpperCase() + what.slice(1)} show here once it is running.`;
    case 'ARCHIVED': return `It is archived — restore it to see ${what}.`;
    case 'DELETING': return 'It is being deleted.';
    default: return a.hibernatedAt ? `It is asleep — wake it to see ${what}.` : `It is stopped — start it to see ${what}.`;
  }
}
/** The pill colour for a status — the bar and anything else that shows one. */
const v2PillCls = (st) => st.cls === 'ok' ? 'ok' : st.cls === 'blocked' ? 'bad' : st.cls === 'waiting' ? 'info' : 'warn';

const paneButton = (label, call, extra = '') => html`<button ${call} ${extra}>${label}</button>`;
function browserControls(a) {
  return html`<label style="margin:0">Its own browser <select id="v2Browser" data-saves ${onAction('change', 'v2SetBrowserFrom', [`${a.id}`, { $: 'el' }])}>
          <option value="off"${a.browser ? '' : ' selected'}>Off</option><option value="on"${a.browser ? ' selected' : ''}>On</option></select></label>
        <span class="sub" id="v2BrowserState"></span>
        ${a.browser && a.state === 'RUNNING' ? paneButton('Sign in to a site…', onAction('click', 'bpOpen', [`${a.id}`]), html`id="v2BrowserSignIn" title="See its browser and sign it in to a site yourself"`) : ''}
        ${a.browser ? html`<label style="margin:0">Keep its logins <select id="v2BrowserKeep" data-saves ${onAction('change', 'v2SetKeepLoginsFrom', [`${a.id}`, { $: 'el' }])}>
          <option value="off"${a.keepsLogins ? '' : ' selected'}>Off</option><option value="on"${a.keepsLogins ? ' selected' : ''}>On</option></select></label>` : ''}
        ${a.keepsLogins ? paneButton('Forget logins', onAction('click', 'v2ForgetLogins', [`${a.id}`]), html`id="v2BrowserForget" title="Its browser starts again, signed in nowhere"`) : ''}
        <div class="sub" id="v2BrowserSites" style="flex-basis:100%" hidden></div>
        <div class="sub" style="flex-basis:100%">A Chromium of its own that it can open pages in, click and fill forms — for sites it must use, not for looking things up (web search is far cheaper: one browsing question can take 300K tokens). It runs beside the agent, with none of its files, up to 1 GB. <b>Sign in to a site</b> shows you its browser, to sign it in yourself (or past a cookie banner or a CAPTCHA); a sign-in lasts until the agent restarts. <b>Keep its logins</b> keeps them on this machine until you forget them, never in a backup or a download.</div>`;
}

/** `texts`: untrustedTexts for what others wrote in it, filled once it is placed (HB-1623). */
function renderV2Pane(a, tab, texts) {
  const run = a.state === 'RUNNING', built = !!a.runtimeRef;
  // A button: its label text, its action (onAction) and other attributes, each html`…`.
  const B = paneButton;
  // forId: the row's one control, named by its key through a real <label> (2026-10-09: the selects had none). k is
  // text, v text or html`…`.
  const row = (k, v, forId) => html`<div class="v2row">${forId ? html`<label class="v2k" for="${forId}">${k}</label>` : html`<div class="v2k">${k}</div>`}<div class="v2v">${v}</div></div>`;
  const slot = (pane) => html`<div data-v2slot="${pane}"></div>`;
  const goto = (t) => onAction('click', 'openV2Agent', [a.id, t]);
  const place = v2PlaceInGroup(a);
  const st = v2Status(a);
  // Overview's list of what is wrong, less what a notice above already says with its button, and the Telegram rename
  // its notice says with when (botNameNote): it was said twice there (HB-1268).
  const renameWhy = new Set(a.botNamePending ? agentAttention(a).filter(x => x.key === 'botName').map(x => x.why) : []);
  const whyList = st.why.filter(w => !(a.state === 'FAILED' && /^it failed/.test(w)) && !(w === TEMPLATE_WHY && a.state !== 'ARCHIVED') && !renameWhy.has(w));
  // A loop, a budget at 100% and a spike link to their Recommended item (the agent's Usage tab).
  const recOf = new Map(v2Mine(a) ? agentAttention(a).filter(x => x.rec).map(x => [x.why, x.rec]) : []);
  const src = profiles.find(p => p.id === a.aiProfileId);
  const host = hosts.find(h => h.id === a.hostId);
  const groups = [...new Set(agents.filter(x => v2Mine(x) && x.group).map(x => x.group))].sort();
  switch (tab) {
    case 'overview': {
      // Its notices, or nothing at all when there are none: an empty .v2notices is hidden (:empty).
      const notices = agentNotices(a, { skipFailure: true, skipTokenForm: true, setupValues: a.state !== 'ARCHIVED', texts });
      return html`
      <div class="v2notices">${String(notices).trim() ? notices : ''}</div>
      ${gatewayHandoverNotice(a) ? row('Console', gatewayHandoverNotice(a)) : ''}
      ${a.pendingAction?.type === 'bot_token' ? row('Telegram bot', html`<div class="grow"><span class="sub">The bot pool is empty, so this agent is waiting for a bot of its own — or it can go on without one.</span>${tokenForm(a)}</div>`) : ''}
      ${a.state === 'FAILED' && a.stateReason ? html`<p class="sub" style="margin:0 0 8px" ${texts.slot(a.stateReason)}></p>` : ''}
      ${a.archiving ? row('Working on', html`<span>${a.archiving.step}${a.archiving.at ? html` <span class="sub">· ${ago(a.archiving.at)}</span>` : ''}</span>${B('Setup log', onAction('click', 'openSetupLog', [`${a.id}`, `${a.name}`]))}`) : ''}
      ${!a.archiving && v2OpGoing(a) ? row('Working on', html`<span id="v2OpWorking" data-op="${a.operation.id || ''}">${v2OpLine(a.operation)}</span>${B('Setup log', onAction('click', 'openSetupLog', [`${a.id}`, `${a.name}`]))}
        <span class="sub">It goes on without this page — close it if you like; a message here says how it ended.</span>`) : ''}
      ${(a.state === 'REBUILDING' || a.state === 'PROVISIONING') && !v2OpGoing(a) ? row('Working on', html`<span>${a.progress?.step || (a.state === 'REBUILDING' ? 'rebuilding' : 'setting up')}${a.progress?.at ? html` <span class="sub">· ${ago(a.progress.at)}</span>` : ''}</span>${B('Setup log', onAction('click', 'openSetupLog', [`${a.id}`, `${a.name}`]))}
        <span class="sub">Moving onto a new OpenClaw line runs its migrations and rebuilds the memory index — minutes on an agent with a long history.</span>`) : ''}
      ${whyList.length ? html`<ul class="v2why" style="margin:0 0 10px">${whyList.map(w => html`<li>${w}${a.capabilityAlerts?.includes(w) && v2Mine(a) && (run || a.state === 'STOPPED') && !v2DockerHeld(a) ? B('Rebuild', onAction('click', 'rebuild', [a.id, { $: 'el' }])) : ''}${recOf.has(w) ? html` <button type="button" class="linkish" ${onAction('click', 'v2OpenRec', [`${a.id}`, `${recOf.get(w) ?? ''}`])}>Recommended →</button>` : ''}</li>`)}</ul>` : ''}
      ${row('Name & icon', html`<span>${a.name}</span>${B('Change icon', onAction('click', 'openV2Icon', [`${a.id}`]))}${a.state !== 'ARCHIVED' ? B('Rename…', goto('personality')) : ''}
        ${a.persona ? html`<span class="sub">${a.persona}</span>` : ''}`)}
      ${a.state !== 'ARCHIVED' ? row('AI', html`<span>${src?.name || 'unknown'}${a.model ? ' · ' + a.model : ''}</span>${B('Change…', goto('ai'))}`) : ''}
      ${a.state !== 'ARCHIVED' ? html`<div id="v2AppRow"></div>` : ''}
      ${a.state !== 'ARCHIVED' ? row('Group', html`<select id="v2GroupSel" data-saves ${onAction('change', 'v2SetGroup', [`${a.id}`, { $: 'value' }])} style="width:auto">
          <option value="">${groups.length ? 'Default' : 'No group'}</option>${groups.map(g => html`<option value="${g}">${g}</option>`)}
          <option value="${V2_NEW_GROUP}">＋ New group…</option></select><span class="sub">Or drag its icon on the home screen.</span>`, 'v2GroupSel') : ''}
      ${place ? row('Order', html`<span id="v2Place">${place.i + 1} of ${place.order.length} in ${a.group || (groups.length ? 'Default' : 'its group')}</span>
          ${B('Move earlier', onAction('click', 'v2MoveInGroup', [`${a.id}`, -1, { $: 'event' }]), html`id="v2MoveEarlier"${place.i === 0 ? ' disabled' : ''} title="One place earlier in its group (Shift: to the start)"`)}
          ${B('Move later', onAction('click', 'v2MoveInGroup', [`${a.id}`, 1, { $: 'event' }]), html`id="v2MoveLater"${place.i === place.order.length - 1 ? ' disabled' : ''} title="One place later in its group (Shift: to the end)"`)}
          <span class="sub">Its place when the home screen is sorted by <b>My order</b>${v2Sort.key === 'manual' ? '' : ' (moving it switches the home screen to My order)'}. Dragging its icon does the same.</span>`) : ''}
      ${a.state !== 'ARCHIVED' ? row('Class', html`<select id="editClass" style="width:auto" data-saves ${onAction('change', 'assignClass')}></select>
          <span class="sub">A tier — model, AI source, image — shared with other agents. Make them in ⚙ Settings → Classes.</span>`, 'editClass') : ''}
      ${a.state !== 'ARCHIVED' ? row(v2ChannelKinds(a).length > 1 ? 'Messaging' : 'Telegram', v2ChannelKinds(a).length
        ? html`<span>${v2ChannelKinds(a).map(k => k === 'telegram' ? `Telegram · @${a.botUsername}` : V2_CHAN_LABEL[k]).join(' · ')}</span>${run ? agentChannelLinks(a).map(l => html`<a class="btn" href="${l.url}" target="_blank" rel="noopener">Open ${V2_CHAN_LABEL[l.kind]}</a>`) : ''}${B('Manage…', goto('messaging'))}`
        : html`<span>None — you talk to it here.</span>${B('Add an app…', goto('messaging'))}`) : ''}
      ${run ? row('Checks', html`${B('❤️ Check health', onAction('click', 'v2InlineHealth', [`${a.id}`, `${a.name}`]))}${B('💲 Usage', onAction('click', 'openUsage', [`${a.id}`, `${a.name}`]))}${B('Logs', onAction('click', 'openLogs', [`${a.id}`, `${a.name}`]))}${B('Setup log', onAction('click', 'openSetupLog', [`${a.id}`, `${a.name}`]))}
        ${B('Stop', onAction('click', 'act', [`${a.id}`, "stop"]), html`title="Pause it. It keeps its Telegram bot — Archive hands that back."`)}
        <div id="v2HealthSlot" hidden style="flex-basis:100%"></div>`) : built ? row('Checks', html`${B('Logs', onAction('click', 'openLogs', [`${a.id}`, `${a.name}`]))}${B('Setup log', onAction('click', 'openSetupLog', [`${a.id}`, `${a.name}`]))}`) : ''}
      ${(run || a.state === 'STOPPED') && built && !v2DockerHeld(a) ? row('Rebuild', html`${B('↻ Rebuild', onAction('click', 'rebuild', [`${a.id}`, { $: 'el' }]), html`class="primary" title="A fresh container on the current image. Its memory, files and members are kept."`)}
        <span class="sub">Takes about a minute. Do this after changing its image, its data folders, or the agents it can ask — and whenever Hatchabot says an update is waiting.</span>`) : ''}
      <div class="v2danger"><h4>Archive or delete</h4><div class="v2v">
        ${a.archiving ? html`<span class="sub">Archiving…</span>` : ''}
        ${['RUNNING', 'STOPPED', 'FAILED'].includes(a.state) && !a.archiving ? B('📥 Archive', onAction('click', 'v2Leave archiveAgent', [[], [`${a.id}`, `${a.name}`, `${a.state}`]]), html`title="Keep it and its memory${a.botUsername ? '; hand its Telegram bot back' : ''}"`) : ''}
        ${B('Delete…', onAction('click', 'v2Leave del', [[], [`${a.id}`, `${a.name}`]]), html`class="danger"`)}
        <span class="sub" style="flex-basis:100%">${a.state === 'DELETING'
          // A delete the process was stopped in stays DELETING: Delete again finishes it (HB-0265); the server turns one away while a delete still runs.
          ? 'It is being deleted. If it stays here (Hatchabot restarted during the delete), Delete… finishes it.'
          : 'Archive keeps it and its memory, and frees its bot; Restore brings it back. Delete removes it for good.'}</span>
      </div></div>`;
    }
    case 'personality': return html`
      ${slot('paneDef')}
      ${run ? html`<h4 class="v2sec">Memory</h4>${row('Conversation', html`${B('📝 Chat → Memory', onAction('click', 'checkpointAgent', [`${a.id}`, `${a.name}`, { $: 'el' }]))}${B('📥 Recover context', onAction('click', 'recoverContext', [`${a.id}`, `${a.name}`, `${a.contextReset?.resetAt ?? ''}`, { $: 'el' }]))}
        <span class="sub">Save what matters from the current chat, or bring back earlier conversations after a reset.</span>`)}` : ''}
      ${slot('paneEditSnap')}`;
    case 'ai': return slot('paneEditAi');
    case 'messaging': return a.state === 'ARCHIVED' ? row('Telegram', html`<span>Archived agents have no bot. Restore it to get one.</span>`) : html`
      <div id="v2Chans" data-agent="${a.id}" data-kinds="telegram"><div class="sub">Loading…</div></div>
      ${a.botUsername ? slot('paneEditTg') : ''}`;
    case 'channels': return a.state === 'ARCHIVED' ? row('Discord', html`<span>Archived agents have no bot. Restore it to get its Discord bot back.</span>`) : html`
      <div id="v2Chans" data-agent="${a.id}" data-kinds="discord"><div class="sub">Loading…</div></div>`;
    case 'slack': return a.state === 'ARCHIVED' ? row('Slack', html`<span>Archived agents have no app. Restore it to get its Slack app back.</span>`) : html`
      <div id="v2Chans" data-agent="${a.id}" data-kinds="slack"><div class="sub">Loading…</div></div>`;
    case 'knowledge': return html`
      ${slot('paneEditData')}
      ${slot('paneEditConn')}
      ${built ? html`<h4 class="v2sec">History</h4>${row('Every conversation', html`${B('💬 Download', onAction('click', 'downloadHistory', [`${a.id}`, `${a.name}`]))}<span class="sub">A file of everything it has ever been told, oldest first.</span>`)}` : ''}`;
    case 'sharing': {
      // Where people sign in, invited people can chat on the web: the member list shows without a chat app (2026-09-29).
      const webOk = appConfig.authMode !== 'password' && !a.ops;
      return html`
      ${a.ops ? row('People', html`<span>Only you. Your Hatchabot agent is yours alone — it cannot be shared or given members.</span>`) : ''}
      ${!a.ops && (v2ChannelKinds(a).length || webOk) ? html`<div data-v2slot="tgMembersBlock"></div>` : ''}
      ${v2ChannelKinds(a).length || a.ops ? '' : row('People', html`<span>${webOk ? 'It is in no chat app yet — people you invite can chat with it on the web, here.' : 'Only you — it is not in a chat app yet.'}</span>${B('Add Telegram…', goto('messaging'))}${B('Add Discord…', goto('channels'))}
            <span class="sub">Other people reach an agent through a chat app: Telegram or Discord${webOk ? ' — or the web chat, for people you trust' : ''}.</span>`)}
      ${run ? row('Copy or share', html`${B('📤 Share a copy', onAction('click', 'shareTemplate', [`${a.id}`, `${a.name}`]), html`title="A copy of its instructions and scheduled tasks, without its bot, members or conversations. Read it before you send it: an agent may have written names or addresses into its instructions."`)}
        ${appConfig.authMode === 'identity' ? B('📨 Send to someone here', onAction('click', 'openSendAgent', [`${a.id}`, `${a.name}`])) : ''}
        ${B('⧉ Clone', onAction('click', 'cloneAgent', [`${a.id}`, `${a.name}`]))}
        ${a.parameters?.length && !a.parentAgentId ? B('👪 New child', onAction('click', 'deriveChild', [`${a.id}`, `${a.name}`])) : ''}
        ${agents.some(k => k.parentAgentId === a.id) ? html`${B('📥 Proposals', onAction('click', 'openProposals', [`${a.id}`, `${a.name}`]))}${B('⬇ Push to children', onAction('click', 'pushDefinition', [`${a.id}`, `${a.name}`]))}` : ''}
        ${a.parentAgentId ? B('💡 Propose to master', onAction('click', 'distillToMaster', [`${a.id}`, `${a.name}`])) : ''}`) : ''}
      ${slot('paneEditPeers')}
      ${built ? row('Access', html`<div id="v2Access" data-agent="${a.id}" style="flex-basis:100%"><div class="sub">Loading…</div></div>`) : ''}`;
    }
    case 'usage': return html`${v2Mine(a) && a.state !== 'ARCHIVED' ? html`<div id="v2RecBody" data-agent="${a.id}" hidden></div>` : ''}${
      v2Mine(a) && a.state !== 'ARCHIVED' ? row('Spending', html`<div id="v2BudgetRow" data-agent="${a.id}" style="flex-basis:100%"><div class="sub">Loading…</div></div>`) : ''}${
      run ? html`<div id="v2UsageBody" style="padding:4px 2px">Loading…</div>`
        : row('Usage', html`<span>${v2NotRunning(a, 'its figures')} They are read from its container; Usage still counts what it used while running.</span>`)}`;
    case 'schedule': return run ? slot('cronBody') : row('Scheduled tasks', html`<span>${v2NotRunning(a, 'its tasks')}</span>`);
    case 'files': return built ? html`<div id="v2Files" data-agent="${a.id}"><div class="sub">Loading…</div></div>`
      : row('Files', html`<span>Nothing is built yet.</span>`);
    case 'advanced': return html`
      ${row('Machine', html`<span>${host ? (host.kind === 'local' ? (host.hostname || host.name) : host.name) : '—'}</span>
        ${(run || a.state === 'STOPPED') && built && hosts.length > 1 && !v2DockerHeld(a) ? B('Move…', onAction('click', 'moveHostAgent', [`${a.id}`, `${a.name}`])) : ''}`)}
      ${built ? row('Runtime', html`${(run || a.state === 'STOPPED') && !v2DockerHeld(a) ? B('Rebuild', onAction('click', 'rebuild', [`${a.id}`, { $: 'el' }]), html`title="New container, memory kept"`) : ''}
        ${run && a.hasGateway ? B('OpenClaw console', onAction('click', 'v2Leave openGateway', [[], [`${a.id}`, `${a.slug ?? ''}`]])) : ''}
        <div data-v2slot="imagePinRow" style="flex-basis:100%"></div>
        <div data-v2slot="embedModeRow" style="flex-basis:100%"></div>
        <div data-v2slot="memoryCapRow" style="flex-basis:100%"></div>`) : ''}
      ${a.state !== 'ARCHIVED' ? row('Voice', html`<div id="v2Voice" data-agent="${a.id}" style="flex-basis:100%"><span class="sub">Checking browser Talk…</span></div>`) : ''}
      ${!a.ops ? row('Skills', html`<div id="v2Skills" data-agent="${a.id}" style="flex-basis:100%"><span class="sub">Reading the curated skill selection…</span></div>`) : ''}
      ${built && a.state !== 'ARCHIVED' ? row('Sleep & files', html`${a.ops || v2ChannelKinds(a).some(k => k !== 'telegram') ? html`<span class="sub">${a.ops ? 'The manager never sleeps.' : 'On Discord or Slack it never sleeps (nothing queues their messages).'}</span>` : html`<label style="margin:0">Sleep when idle <select id="v2Sleep" data-saves ${onAction('change', 'v2SetSleep', [`${a.id}`, { $: 'value' }])}>
          <option value=""${a.hibernate === 'never' ? '' : ' selected'}>as the machine does</option><option value="never"${a.hibernate === 'never' ? ' selected' : ''}>never — stay awake</option></select></label>`}
        <label style="margin:0">Files it may send or receive <select id="v2FilesCap" data-saves ${onAction('change', 'v2SetFilesCap', [`${a.id}`, { $: 'value' }])}>
          ${[...new Set(['', 5, 10, 25, 50, 100, ...(a.filesMaxMb ? [a.filesMaxMb] : [])])].map(v => html`<option value="${v}"${(a.filesMaxMb ?? '') === v ? ' selected' : ''}>${v ? `up to ${v} MB` : 'as the machine does'}</option>`)}</select></label>
        <div class="sub" style="flex-basis:100%">Each app still caps it at its own limit: Telegram 50 MB, a Discord server without boosts 10 MB. On Discord it limits only what it sends.</div>`) : ''}
      ${built && a.state !== 'ARCHIVED' && !a.ops ? row('Browser', html`<div id="v2BrowserControls" style="display:contents">${browserControls(a)}</div>`) : ''}
      ${(run || a.state === 'STOPPED') && built ? row('Backup', B('Download copy', onAction('click', 'downloadAgent', [`${a.id}`, `${a.name}`]), html`title="A complete private copy: keep it, do not share it"`)) : ''}
      ${built ? row('Recovery', html`<div id="v2RecoveryRow" data-agent="${a.id}" style="flex-basis:100%;display:flex;flex-wrap:wrap;gap:6px 10px;align-items:baseline"><span class="sub">Loading…</span></div>`) : ''}
      ${a.state !== 'ARCHIVED' ? slot('paneEditEnv') : ''}
      ${(run || a.state === 'STOPPED') && built ? html`<h4 class="v2sec" id="v2BetweenServers">Between servers</h4>${row('Another Hatchabot', html`${B('Move to another Hatchabot', onAction('click', 'rehostAgent', [`${a.id}`, `${a.name}`]))}
        <span class="sub">Only for a second Hatchabot server with its own dashboard (⚙ Settings → Advanced). To run it on another computer under this one, add that computer as a runner and use <b>Move…</b> on its Machine row.</span>`)}` : ''}
`;
  }
  return '';
}

/** What a chat-app change does to the agent now, in a confirm: a running one rebuilds, one that is not running stays so (HB-0420). */
function chanApplyNote(id) {
  const a = agents.find(x => x.id === id);
  return !a || a.state === 'RUNNING' ? 'It rebuilds now — anything it is doing stops. It restarts to apply this.'
    : a.state === 'STOPPED' ? `It stays ${a.hibernatedAt ? 'asleep' : 'stopped'}; this applies when it next starts.` : 'It restarts to apply this.';
}
async function v2AddTelegram(id, withToken) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  const body = {};
  if (withToken) {
    body.token = $('v2TgTokenIn').value.trim();
    if (!body.token) return toast('Paste the token from @BotFather first.');
  }
  if (!await confirmRebuild(id, 'Connecting Telegram', undefined, session.lifetime.signal)) return;
  try {
    const r = await session.request(`/v1/agents/${id}/telegram`, { method: 'POST', body });
    // The token is used: out of the box, which then holds nothing unsaved, so the tab is
    // drawn again for the agent's new state (HB-0475).
    if (withToken && $('v2Chans')?.dataset.agent === id && $('v2TgTokenIn')) $('v2TgTokenIn').value = '';
    toast(r.rebuildMessage ? `Connected @${r.username}. ${r.rebuildMessage}` : r.atNextStart ? `Connected @${r.username}. It stays down, and answers there once it next starts (memory kept).` : `Connected @${r.username} — rebuilding so it answers there (memory kept).`, 6000);
    await refresh(false);
  } catch (e) { if (session.lifetime.signal.aborted) return;
    // No spare to take: the box for a token of their own. Read from the answer, not its words: a spare that
    // went back to the pool while it was connected says "pool" too, and its "Try again" was never shown.
    if (e.data?.needsToken && !withToken) { $('v2TgToken').hidden = false; $('v2TgTokenIn').focus(); return; }
    toast(e.message, 8000);
  }
}
async function v2RemoveTelegram(id, name, bot) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  if (!await session.confirm(`Detach @${bot} from "${name}"?\n\n${chatDetachConsequences('telegram', telegramLeftNote(v2Find(id)))} You can keep talking to it here. ${chanApplyNote(id)}`, { yes: 'Detach', danger: true })) return;
  try {
    const r = await session.request(`/v1/agents/${id}/telegram`, { method: 'DELETE' });
    const released = r.released ?? bot;
    const outcome = r.botLeft ? `Telegram detached. ${r.botLeft}` : r.parked === true ? `@${released} is back in its pool.`
      : r.parked === false ? `@${released} detached. Its token could not be saved in its pool.` : `@${released} detached.`;
    toast(`${outcome}${r.rebuildMessage ? ' ' + r.rebuildMessage : r.atNextStart ? ' It stays down; this applies when it next starts.' : ''}`, 6000);
    await refresh(false);
  } catch (e) { if (session.lifetime.signal.aborted) return; toast(e.message, 8000); }
}

registerPageHooks('sheet', {
  sessionEnded() { webChatPutAway(); },
  accountChanged() { webChatForget(); },
  sheetDrawn(a) {
    if ($('v2UsageBody')) void v2LoadUsage(a.id);
    if ($('v2AppRow')) void v2LoadApp(a.id);
  },
  accountDialogsClosing() { v2Close(); },
});

registerActions({
  appConnChosen, appGo, appRead, appTouched, openAppDlg, openV2Agent, openWebChat, v2AddTelegram, v2AppDismissGuidance, v2AppRemove,
  v2AppRetry, v2AppRollback, v2AppUpdate, v2AppUpdateWith, v2Close, v2FilesSortBy, v2Leave, v2LoadApp,
  v2LoadFiles, v2OpenFile, v2SwitchAgent, v2UploadFiles, webChatSend,
});
