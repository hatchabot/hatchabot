// web/app/bulk.js: ⚡ Bulk actions: a selection of agents and one action for them all.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: openFleetActions */

// ---- ⚡ Bulk actions: a selection of agents + one action -------------------
function faAgents() {
  // Owner's own, non-archived — the set bulk actions operate on. A→Z, so a
  // name is where you expect it (the home screen's order is the owner's own).
  // Never the manager: it is pinned on purpose, moves last, and a bulk stop or
  // model switch would take the fleet's own operator down with the rest.
  return agents.filter(a => (a.role ? a.role === 'owner' : true) && a.state !== 'ARCHIVED' && !a.ops)
    .sort((x, y) => x.name.localeCompare(y.name, undefined, { sensitivity: 'base', numeric: true }));
}

/** Bulk actions on one View-by section: everything in it ticked, the dialog opened (Chris, 2026-09-24). */
function v2BulkSection(key, label) {
  // The same key the sections are built with: under Groups v2ViewKey() is null
  // and the key is the group name — indexing null threw, and the bolt did
  // nothing in the default view (Chris, 2026-09-26).
  const keyOf = (a) => { const k = v2ViewKey(a); return k ? k[0] : 'g:' + (a.group || ''); };
  const ids = faAgents().filter(a => keyOf(a) === key).map(a => a.id);
  void openFleetActions({ ids, label });
}
// The section's agent names, one per line, in the order shown — for a
// message, a note, or a list to paste somewhere.
async function v2CopySection(key) {
  const names = (v2SectionsNow.find(s => s.key === key)?.items ?? []).map(({ a }) => a.name).filter(Boolean);
  if (!names.length) return toast('Nothing to copy.');
  try { if (!(await copyText(names.join('\n')))) throw new Error('no clipboard'); toast(`Copied ${names.length} name${names.length === 1 ? '' : 's'}.`); }
  catch { toast('Could not reach the clipboard — copy them from the list.', 6000); }
}
async function openFleetActions(preset) {
  if ($('faAction').disabled) { $('fleetActionsDlg').showModal(); return; }
  $('faErr').textContent = ''; $('faResults').innerHTML = '';
  // Classes power the "Set class" action + the class filter chips. Always
  // refetched (a class deleted in Settings must not linger), and the dialog
  // opens before the fetch so the button never looks dead.
  $('fleetActionsDlg').showModal();
  try { await readAgentClasses(); } catch { /* non-fatal */ }
  // Filter chips: quick ways to tick a subset. Each sets the tick-list.
  const list = faAgents();
  const chips = [['all', `All (${list.length})`]];
  const bySource = [...new Set(list.map(a => a.aiProfileId))];
  for (const pid of bySource) {
    const p = profiles.find(x => x.id === pid);
    chips.push([`src:${pid}`, `${p ? p.name : 'source'} (${list.filter(a => a.aiProfileId === pid).length})`]);
  }
  const groups = [...new Set(list.map(a => a.group).filter(Boolean))];
  for (const g of groups) chips.push([`grp:${g}`, `${g} (${list.filter(a => a.group === g).length})`]);
  for (const c of (agentClasses || [])) {
    const n = list.filter(a => a.classId === c.id).length;
    if (n) chips.push([`cls:${c.id}`, `class: ${c.name} (${n})`]);
  }
  const hostIds = [...new Set(list.map(a => a.hostId))];
  if (hostIds.length > 1) for (const h of hostIds) {
    const host = hosts.find(x => x.id === h);
    chips.push([`host:${h}`, `${host ? host.name : 'host'} (${list.filter(a => a.hostId === h).length})`]);
  }
  chips.push(['running', `Running (${list.filter(a => a.state === 'RUNNING').length})`]);
  chips.push(['stopped', `Stopped (${list.filter(a => a.state === 'STOPPED' && !a.hibernatedAt).length})`]);
  if (list.some(a => a.hibernatedAt)) chips.push(['asleep', `Asleep (${list.filter(a => a.state === 'STOPPED' && !!a.hibernatedAt).length})`]);
  const needs = list.filter(rebuildChangesIt).length;
  if (needs) chips.push(['needs-rebuild', `Needs rebuild (${needs})`]);
  // The same rule as the home screen's Alerts: an agent the owner cleared is not counted.
  const attn = list.filter(a => agentAttention(a).length && !attentionCleared(a)).length;
  if (attn) chips.push(['attention', `Alerts (${attn})`]);
  // The home screen's current View by, as chips: one per section it shows
  // (image, status, needs-you, activity…), so a set you can see is a set you
  // can act on. Groups, sources, classes and machines already have theirs.
  if (v2View && !['group', 'source', 'class', 'host'].includes(v2View)) {
    const viewLabel = (V2_VIEWS.find(([k]) => k === v2View) || [])[1] || v2View;
    const bins = new Map();
    for (const a of list) { const [k, l] = v2ViewKey(a); if (!bins.has(k)) bins.set(k, { l, n: 0 }); bins.get(k).n++; }
    for (const [k, { l, n }] of [...bins].sort((x, y) => x[0].localeCompare(y[0]))) chips.push([`view:${k}`, `${viewLabel}: ${l} (${n})`]);
  }
  if (preset?.ids?.length) {
    const label = `${preset.label || 'This section'} (${preset.ids.length})`;
    // The section's own chip (a group, a source…) says the same thing: one chip, ticked.
    const dup = chips.findIndex(([, l]) => l === label); if (dup >= 0) chips.splice(dup, 1);
    chips.unshift(['preset', label]);
  }
  faPreset = preset?.ids ? new Set(preset.ids) : null;
  $('faFilters').innerHTML = html`${chips.map(([key, label]) =>
    html`<button class="hbtn" data-key="${key}" ${onAction('click', 'faSelect', [`${key ?? ''}`])}>${label}</button>`)}`;
  // The agent list (owner-set, live ordering).
  $('faList').innerHTML = list.length ? html`${list.map(a => {
    const p = profiles.find(x => x.id === a.aiProfileId);
    return html`<label class="pair" style="padding:4px 0;cursor:pointer;align-items:center;gap:8px;margin:0">
      <input type="checkbox" class="faCb" data-id="${a.id}" data-src="${a.aiProfileId}" data-state="${a.state}" data-asleep="${a.hibernatedAt && a.state === 'STOPPED' ? 1 : 0}" ${onAction('change', 'faManual')} style="width:auto;flex:none">
      <span class="grow"><b>${a.name}</b>
        <span class="sub">· ${p ? p.name : 'source'} · ${(a.model || '').replace(/^.*\//, '') || '—'} · ${a.state.toLowerCase()}</span></span>
    </label>`;
  })}` : '<div class="sub">No agents.</div>';
  $('faAction').value = 'model';
  $('faChatApp').value = 'telegram';
  faRenderAction();
  faShowCount();
  if (preset?.ids?.length) faSelect('preset');
  // The machine's "rebuild at once", right where a rebuild is about to be asked for (owner only; others see nothing).
  void api('/v1/rebuild-concurrency').then(r => {
    const sel = $('faAtOnce'); if (!sel) return;
    sel.innerHTML = html`${Array.from({ length: r.max }, (_, i) => html`<option value="${i + 1}">${i + 1}</option>`)}`;
    sel.value = String(r.atOnce);
    $('faAtOnceRow').style.display = myAccount?.hostOwner ? 'flex' : 'none';
  }).catch(() => {});
}
let faPreset = null;
function faSelect(key) {
  // Highlight the chip that produced the current selection; hand-edits clear it.
  document.querySelectorAll('#faFilters .hbtn').forEach(b => b.classList.toggle('fa-on', b.dataset.key === key));
  const test = key === 'all' ? () => true
    : key === 'running' ? (cb) => cb.dataset.state === 'RUNNING'
    : key === 'stopped' ? (cb) => cb.dataset.state === 'STOPPED' && cb.dataset.asleep !== '1'
    : key === 'asleep' ? (cb) => cb.dataset.asleep === '1'
    : key === 'needs-rebuild' ? (cb) => rebuildChangesIt(agents.find(x => x.id === cb.dataset.id))
    : key === 'attention' ? (cb) => { const a = agents.find(x => x.id === cb.dataset.id); return !!a && agentAttention(a).length > 0 && !attentionCleared(a); }
    : key.startsWith('src:') ? (cb) => cb.dataset.src === key.slice(4)
    : key.startsWith('grp:') ? (cb) => (agents.find(x => x.id === cb.dataset.id)?.group || '') === key.slice(4)
    : key.startsWith('host:') ? (cb) => (agents.find(x => x.id === cb.dataset.id)?.hostId) === key.slice(5)
    : key.startsWith('cls:') ? (cb) => (agents.find(x => x.id === cb.dataset.id)?.classId) === key.slice(4)
    : key.startsWith('view:') ? (cb) => { const a = agents.find(x => x.id === cb.dataset.id); return !!a && v2ViewKey(a)[0] === key.slice(5); }
    : key === 'preset' ? (cb) => !!faPreset && faPreset.has(cb.dataset.id)
    : () => false;
  // A filter REPLACES the selection (so chips are predictable); Select-all is additive via its own control.
  document.querySelectorAll('.faCb').forEach(cb => { cb.checked = test(cb); });
  faShowCount();
  // Show the first agent the filter picked, so the effect is visible without
  // scrolling (Chris, 2026-09-24).
  const first = document.querySelector('.faCb:checked');
  if (first) first.closest('label, div')?.scrollIntoView({ block: 'nearest' });
}
function faManual() { document.querySelectorAll('#faFilters .hbtn').forEach(b => b.classList.remove('fa-on')); faShowCount(); }
function faToggleAll(on) { document.querySelectorAll('.faCb').forEach(cb => { cb.checked = on; }); faShowCount(); }
function faSelected() { return [...document.querySelectorAll('.faCb:checked')]; }
function faShowCount() {
  const cbs = [...document.querySelectorAll('.faCb')];
  const sel = faSelected();
  $('faCount').textContent = `${sel.length} of ${cbs.length} selected`;
  $('faAll').checked = sel.length > 0 && sel.length === cbs.length;
  faRenderAction(); // model menu depends on which agents are selected
}
function faRenderAction() {
  // The action control stays locked from Apply until the batch and its refresh finish.
  if ($('faAction').disabled) return;
  const action = $('faAction').value;
  if (action !== 'detach') $('faChatApp').value = 'telegram';
  const isModel = action === 'model';
  // Re-rendering the option lists on every tick must not lose the user's pick —
  // a reset "Set class" select silently became "clear class" for the whole selection.
  const prevClass = $('faClass').value, prevModel = $('faModel').value;
  const keep = (el, prev) => { if (prev && [...el.options].some(o => o.value === prev)) el.value = prev; };
  $('faModel').style.display = isModel ? '' : 'none';
  $('faClass').style.display = action === 'class' ? '' : 'none';
  $('faSource').style.display = action === 'source' ? '' : 'none';
  $('faImage').style.display = action === 'image' ? '' : 'none';
  $('faChatApp').style.display = action === 'detach' ? '' : 'none';
  if (action === 'image' && !$('faImage').childElementCount) void imageOptionsHtml('').then(options => { $('faImage').innerHTML = html`${options}`; });
  $('faSourceOpts').style.display = action === 'source' ? '' : 'none';
  $('faPeersOpts').style.display = action.startsWith('peers-') ? '' : 'none';
  const sel = faSelected().map(cb => agents.find(a => a.id === cb.dataset.id)).filter(Boolean);
  let note = '';
  if (action === 'source') {
    const prevSrc = $('faSource').value;
    $('faSource').innerHTML = html`${profiles.map(p => html`<option value="${p.id}">${p.name}</option>`)}`;
    keep($('faSource'), prevSrc);
    $('faApplyBtn').disabled = !sel.length;
    $('faActionNote').textContent = 'Moves the selected agents onto the chosen source and rebuilds the running ones (memory kept, brief downtime). Stopped and sleeping agents stay as they are, and take the new source when they next start. Agents already on it are skipped. A class that pins a different source is detached.';
    return;
  }
  if (action === 'class') {
    $('faClass').innerHTML = html`<option value="">— none (clear class) —</option>${
      (agentClasses || []).map(c => html`<option value="${c.id}">${c.name}${c.model ? ' · ' + c.model : ''}${c.aiProfileId ? ' · ' + ((profiles.find(p => p.id === c.aiProfileId) || {}).name || 'source') : ''}</option>`)}`;
    keep($('faClass'), prevClass);
    $('faApplyBtn').disabled = !sel.length;
    note = !agentClasses.length ? 'No classes defined yet — add them in ⚙ Settings → Classes.'
      : 'Assigns the class and applies its model/source: model live on running agents; a source change needs a rebuild (those get the 🔄 flag). Local-source agents skip an incompatible model.';
    $('faActionNote').textContent = note;
    return;
  }
  if (isModel) {
    // Offer only models EVERY selected agent's source supports (intersection),
    // so we never set a model an agent can't run. Local-source agents have no
    // switchable menu — flag them as skipped.
    const nonLocal = sel.filter(a => (a.profileModels || []).length);
    const localCount = sel.length - nonLocal.length;
    let common = nonLocal.length ? (nonLocal[0].profileModels || []) : [];
    for (const a of nonLocal.slice(1)) common = common.filter(m => (a.profileModels || []).includes(m));
    $('faModel').innerHTML = common.length
      ? html`${common.map(m => html`<option value="${m}">${m}</option>`)}`
      : '<option value="">— no model they all share —</option>';
    $('faModel').disabled = !common.length;
    keep($('faModel'), prevModel);
    if (!sel.length) note = 'Select agents to see the models their sources share.';
    else if (!common.length) note = 'The selected agents are on sources with no model in common — filter by one source first.';
    else note = `Applies live to running agents (next message); stopped ones apply when they next start.${localCount ? ` ${localCount} local-model agent(s) will be skipped.` : ''}`;
    $('faApplyBtn').disabled = !sel.length || !common.length;
  } else {
    $('faApplyBtn').disabled = !sel.length;
    const atOnce = Number(appConfig?.rebuildConcurrency) || 6;
    note = action === 'rebuild' ? `Rebuilds each selected running agent (memory kept, brief downtime), ${atOnce} at a time — the rest wait their turn (Settings → Hosts → Rebuild at once). Stopped and sleeping ones stay down: one on an older image, or with a change a rebuild brings, is rebuilt when it next starts; the others are skipped.`
      : action === 'image' ? `Pins each selected agent to the chosen image (Fleet default = unpin) and rebuilds the running ones onto it, ${atOnce} at a time, memory kept; stopped ones move when they start. A pinned agent stops following fleet promotes.`
      : action === 'detach' ? faDetachNote($('faChatApp').value)
      : action === 'stop' ? 'Stops each selected running agent. It keeps its bot.'
      : action === 'start' ? 'Starts each selected stopped agent.'
      : action === 'wake' ? 'Wakes each selected sleeping agent (💤). Others are left as they are.'
      : action === 'sleep' ? 'Stops each selected running agent with its volume kept, to be woken by a Telegram message, its console or an ask. Agents on Discord or Slack are skipped: nothing queues their messages.'
      : action === 'checkpoint' ? 'Each running agent writes its current conversation into memory (~20s and some tokens per agent — runs one at a time). Stopped agents are skipped; an agent whose AI source is out of credits will report "not saved".'
      : '';
  }
  if (action === 'peers-connect') {
    const n = sel.filter(a => a.state !== 'ARCHIVED').length;
    note = n < 2 ? 'Pick at least two agents.' : `Each of the ${n} may consult every other one — ${n * (n - 1)} one-way grants. Grants to agents outside the selection are kept.`;
  } else if (action === 'peers-disconnect') {
    note = 'Removes the grants between the selected agents only; their other peers are kept.';
  }
  $('faActionNote').textContent = note;
}
function faDetachNote(kind) {
  const note = {
    telegram: 'Try to save the Telegram bot in its pool. All outstanding invites expire, including web-chat invites.',
    discord: 'Try to save the Discord bot in the spare list with its name and servers.',
    slack: 'Try to save the Slack app in the spare list with its workspace and channels.',
    all: 'Try to save Telegram in its pool and other apps in the spare list. Removing Telegram expires all invites, including web-chat invites.',
  }[kind];
  return note + ' Running agents stop work and rebuild after each detach. Stopped and sleeping agents apply it at next start.';
}

/** Each DELETE has the same effect as Detach on the sheet, including starting a rebuild. */
async function faDetachApps(agent, choice, reasons) {
  if (agent.movedAway || agent.migratedTo) {
    reasons.push(reasonFor(agent.name, 'Moved to ' + (agent.migratedTo || 'another machine')));
    return 'skipped';
  }
  const channelPath = `/v1/agents/${agent.id}/channels`;
  const { channels } = await api(channelPath);
  const kinds = ['telegram', 'discord', 'slack'].filter(kind =>
    (choice === 'all' || kind === choice) && channels.some(c => c.kind === kind));
  const remaining = new Set(kinds);
  const detached = [], problems = [];
  let busy = false, failed = false;
  for (const [i, kind] of kinds.entries()) {
    const label = V2_CHAN_LABEL[kind];
    const path = kind === 'telegram' ? 'telegram' : 'channels/' + kind;
    let answer;
    try {
      answer = await api(`/v1/agents/${agent.id}/${path}`, { method: 'DELETE' });
    } catch (e) {
      // An app removed since the last refresh is already absent. A missing agent is a different 404.
      if (e.status === 404 && e.message === (kind === 'telegram' ? 'It has no Telegram bot.' : `It has no ${label}.`)) { remaining.delete(kind); continue; }
      problems.push(reasonFor(label, e));
      if (e.status === 409 && (e.data?.operation || /busy with another change|another operation is already running|it is rebuilding|it is provisioning/i.test(e.message))) {
        busy = true;
        break;
      }
      // A lost reply or server error can follow a committed DELETE. Check before
      // claiming the app is still there. Its parking outcome needs the lost reply.
      if (e.status && e.status < 500 && e.status !== 408) { failed = true; continue; }
      try {
        const current = await api(channelPath);
        if (current.channels.some(c => c.kind === kind)) { failed = true; continue; }
      } catch (readError) {
        if (detached.length) problems.unshift(detached.join(', ') + ' detached');
        problems.push(reasonFor(label + ' detach unconfirmed', readError));
        reasons.push(reasonFor(agent.name, problems.join('. ')));
        return 'unconfirmed';
      }
      problems.push(label + (kind === 'telegram' ? ' pool' : ' spare') + ' save unconfirmed');
    }
    detached.push(label);
    remaining.delete(kind);
    if (answer?.botLeft) problems.push(answer.botLeft.replace(/\.$/, '')); // left to a downloaded copy: not in the pool for the next agent
    if (answer?.parked === false) problems.push(kind === 'telegram' ? 'Telegram token could not be saved in its pool' : `${label} could not be saved as a spare`);
    if (!answer?.atNextStart && i + 1 < kinds.length) {
      // The 202 accepts the detach before the rebuild finishes. Let its queued/running
      // operation finish before asking about the next app on this same agent.
      $('faResults').textContent = `${agent.name}: ${label} detached. Checking its rebuild before the next app…`;
      try {
        const ready = await poll(async () => {
          const { operation } = await api(`/v1/agents/${agent.id}`);
          return operation?.kind !== 'rebuild' || !['queued', 'running'].includes(operation.status);
        }, { every: 2000, max: 150 }).ended;
        if (!ready) { busy = true; problems.push('Still rebuilding. Try the remaining apps again once it finishes'); break; }
      } catch (e) {
        failed = true;
        problems.push(reasonFor('Could not check the rebuild before the next app', e));
        break;
      }
    }
  }
  if (problems.length) {
    const progress = detached.length ? `${detached.join(', ')} detached. ` : '';
    const left = detached.length && remaining.size ? `Still connected: ${[...remaining].map(k => V2_CHAN_LABEL[k]).join(', ')}. ` : '';
    reasons.push(reasonFor(agent.name, progress + left + problems.join('. ')));
  }
  if (detached.length && remaining.size) return 'partial';
  if (failed) return 'failed';
  if (busy) return 'busy';
  return detached.length ? 'done' : 'skipped';
}
async function faApply() {
  const action = $('faAction').value;
  const ids = faSelected().map(cb => cb.dataset.id);
  if (!ids.length) { toast('Tick at least one agent first.'); return; }
  if ($('faAction').disabled) return;
  const apply = $('faApplyBtn'), invoker = document.activeElement;
  let result;
  try {
    result = await withBusy([apply, $('faAction'), $('faChatApp')], () => faApplySelection(action, ids));
  } finally {
    faRenderAction();
    if (result === 'cancelled' && invoker === apply && $('fleetActionsDlg').open && !apply.disabled) apply.focus();
  }
}
async function faApplySelection(action, ids) {
  const model = $('faModel').value;
  // Read once, as the model and image are: the class menu stays live while Apply
  // works down the list, and a later agent got whatever it said then (audit #049).
  const classId = $('faClass').value || null;
  const cls = classId ? agentClasses.find(c => c.id === classId) : null;
  if (action === 'source') {
    const profileId = $('faSource').value;
    if (!profileId) return;
    const p = profiles.find(x => x.id === profileId);
    if (!await askConfirm(`Move ${ids.length} agent${ids.length > 1 ? 's' : ''} to "${p ? p.name : 'that source'}" and rebuild the running ones?\n\nStopped and sleeping agents are not started: they take the new source when they next start.`)) return 'cancelled';
    $('faResults').innerHTML = 'Switching…';
    try {
      const r = await api(`/v1/ai-profiles/${profileId}/adopt-agents`, { method: 'POST', body: {
        apply: ids, rebuild: true, checkpoint: $('faSourceCheckpoint').checked, recoverAfter: $('faSourceRecover').checked } });
      const bits = [`${r.switched} switched`, `rebuilding ${r.rebuilding}`];
      if (r.atNextStart) bits.push(`${r.atNextStart} not running, so ${r.atNextStart === 1 ? 'it takes' : 'they take'} it at the next start`);
      if (r.notRecovered) bits.push(notRecoveredNote(r.notRecovered));
      if (r.classDetached) bits.push(`${r.classDetached} detached from a class`);
      if (r.classDetachPending) bits.push(`${r.classDetachPending} may leave a class once the class change under way is done`);
      if ((r.skipped || []).length) bits.push(`${r.skipped.length} skipped`);
      const kept = keptLimitsList(r);
      $('faResults').innerHTML = html`✓ ${bits.join(' · ')}.${kept.map((k) => html`<br>${k}`)}`;
      $('faErr').textContent = (r.skipped || []).slice(0, 3).map(s => `${s.name}: ${s.reason}`).join(' · ');
      if ($('faSourceRecover').checked && r.rebuilding) toast('Each agent will recover its pre-switch conversation once it is back up, and confirm in its chat.', 9000);
    } catch (e) { $('faErr').textContent = e.message; }
    await refresh(false);
    return;
  }
  if (action === 'peers-connect' || action === 'peers-disconnect') {
    const connect = action === 'peers-connect';
    if (ids.length < 2) { $('faErr').textContent = 'Pick at least two agents.'; return; }
    $('faErr').textContent = ''; $('faResults').innerHTML = connect ? 'Connecting…' : 'Disconnecting…';
    try {
      const r = await api('/v1/agent-peers/mesh', { method: 'POST', body: { agentIds: ids, connect } });
      const bits = [connect ? `${r.agents} agents can now consult each other (${r.grants} grants)` : `grants between ${r.agents} agents removed`];
      if (r.skipped?.length) bits.push(`skipped ${r.skipped.map(x => `${x.name} (${x.reason})`).join(', ')}`);
      let rebuilt = 0;
      // Only running agents are rebuilt now; a stopped or sleeping one picks
      // the change up when it next starts (a rebuild would start it).
      const todo = (r.needRebuild || []).filter(a => a.state === 'RUNNING');
      if ($('faPeersRebuild').checked) {
        for (const a of todo) {
          try {
            const r2 = await api(`/v1/agents/${a.id}/rebuild`, { method: 'POST', body: { stoppedWaits: true } });
            if (r2?.conditionalStart) bits.push(a.name + ': ' + conditionalRebuildMessage(r2));
            else if (!r2?.atNextStart) rebuilt++;
          }
          catch (e) { $('faErr').textContent = `${a.name}: ${e.message}`; }
        }
        if (rebuilt) bits.push(`rebuilding ${rebuilt} (a few at a time)`);
      } else if (todo.length) bits.push(`${todo.length} need a rebuild — their icons say so`);
      if (!r.changed) bits.push('nothing to change — already set');
      // Sleeping agents named: one wakes for a message as it was, and takes this at its next Start or Rebuild.
      $('faResults').innerHTML = html`✓ ${bits.join(' · ')}.${r.note ? ' ' + r.note : ''}`;
    } catch (e) { $('faErr').textContent = e.message; $('faResults').innerHTML = ''; }
    await refresh(false);
    return;
  }
  if (action === 'rebuild' && !await askConfirm(`Rebuild ${ids.length} agent${ids.length > 1 ? 's' : ''}? Each running one briefly goes offline (memory kept). Stopped and sleeping ones stay down, and are rebuilt when they next start if a rebuild would change them.`)) return 'cancelled';
  const image = $('faImage').value || null;
  if (action === 'image' && !await askConfirm(`${image ? `Pin ${ids.length} agent${ids.length > 1 ? 's' : ''} to ${imageTagOf(image)}` : `Put ${ids.length} agent${ids.length > 1 ? 's' : ''} back on the fleet default`} and rebuild the running ones now? Each briefly goes offline (memory kept).`)) return 'cancelled';
  if (action === 'checkpoint' && !await askConfirm(`Save the conversation to memory for ${ids.length} agent${ids.length > 1 ? 's' : ''}? Runs a ~20s turn per running agent, one at a time (uses tokens).`)) return 'cancelled';
  const chatApp = $('faChatApp').value;
  if (action === 'detach' && !await askConfirm(`Detach ${chatApp === 'all' ? 'all chat apps' : V2_CHAN_LABEL[chatApp]} from ${ids.length} agent${ids.length === 1 ? '' : 's'}?\n\n${chatDetachConsequences(chatApp)} Running agents rebuild after each detach. Their work stops and their memory is kept. Stopped and sleeping agents apply the change at their next start.`, { yes: 'Detach', danger: true })) return 'cancelled';
  let ok = 0, skipped = 0, busy = 0, partial = 0, unconfirmed = 0, failed = 0, notSaved = 0, nothingNew = 0, nextStart = 0, notRebuilt = 0, atRebuild = 0, memoryLater = 0, marked = 0; const reasons = [];
  // Saved is not applied: each answer read as the agent's own AI tab and Class menu read it,
  // so one whose runtime refused the change is not counted done (HB-0595). Each is named, all
  // of them, with its own reason: not among the failures' first three, which are others'.
  const notApplied = [], conditional = [];
  const refused = (a, id, why) => { notApplied.push({ name: a?.name || id, why }); };
  $('faErr').textContent = '';
  $('faResults').innerHTML = html`Working on ${ids.length}…`;
  for (const id of ids) {
    const a = agents.find(x => x.id === id);
    try {
      if (action === 'model') {
        if (!(a?.profileModels || []).length) { skipped++; continue; } // local: no menu
        const r = await api(`/v1/agents/${id}/model`, { method: 'POST', body: { model } });
        if (r?.failed) { refused(a, id, 'saved, but its runtime refused it: it answers on the old model until you try again or Rebuild'); continue; }
        if (!r?.live && !r?.staged) { atRebuild++; continue; } // a source switch waits for its rebuild, or it was busy: the model comes with the rebuild
      } else if (action === 'class') {
        if (cls?.model && !(a?.profileModels || []).length && !cls.aiProfileId) { skipped++; continue; } // local source: no switchable model
        const r = await api(`/v1/agents/${id}/class`, { method: 'POST', body: { classId } });
        if (r?.modelPending) { refused(a, id, r.modelPending); continue; } // its runtime refused the model
        if (r?.rebuild) { atRebuild++; continue; } // a source or an image: applied by a Rebuild, its memory limits with it
        // The class and its model applied; only the container's memory limits wait for its next rebuild.
        if (r?.memoryPending) memoryLater++;
      } else if (action === 'detach') {
        if (!a) throw new Error('Agent is no longer listed.');
        const result = await faDetachApps(a, chatApp, reasons);
        if (result === 'skipped') { skipped++; continue; }
        if (result === 'busy') { busy++; continue; }
        if (result === 'partial') { partial++; continue; }
        if (result === 'unconfirmed') { unconfirmed++; continue; }
        if (result === 'failed') { failed++; continue; }
      } else if (action === 'checkpoint') {
        if (a?.state !== 'RUNNING') { skipped++; continue; } // needs a live turn
        const r = await api(`/v1/agents/${id}/checkpoint`, { method: 'POST', body: {} });
        if (!r.saved && r.ok) { nothingNew++; continue; } // the turn ran; its memory files did not change
        if (!r.saved) { notSaved++; continue; } // soft fail (e.g. AI source out of credits)
      } else if (action === 'rebuild') {
        // As Rebuild all: a rebuild ends RUNNING, so a stopped or sleeping agent is not
        // started behind its owner's back; it is marked for its next start, when one would change it.
        const r = await rebuildOrMark(a);
        if (r === 'busy') { busy++; continue; } // as Rebuild all counts it: skipped, busy or already changing
        if (r === 'not needed') { skipped++; continue; }
        if (r?.conditionalStart) { conditional.push(a.name + ': ' + conditionalRebuildMessage(r)); continue; }
        if (r === 'next start') { marked++; continue; }
      } else if (action === 'image') {
        if ((a?.image ?? null) === image) { skipped++; continue; } // already there
        const r = await api(`/v1/agents/${id}`, { method: 'PATCH', body: { image } });
        // The server decides, not the last poll (review of HB-0469): one shown asleep may be up since.
        // One with no container yet (failed or still being made) takes the pin when it is made.
        if (!r.sameImage && a?.runtimeRef) {
          try {
            const r2 = await api(`/v1/agents/${id}/rebuild`, { method: 'POST', body: { stoppedWaits: true } });
            if (r2?.conditionalStart) { conditional.push(a.name + ': ' + conditionalRebuildMessage(r2)); continue; }
            if (r2?.atNextStart) { nextStart++; continue; }
          } catch (e) {
            // The pin is saved: not a failure of the pin.
            notRebuilt++; if (reasons.length < 3) reasons.push(reasonFor(a?.name || id, `pinned, but not rebuilt yet: ${e?.message ?? e}`));
            continue;
          }
        }
      } else if (action === 'stop') {
        if (a?.state !== 'RUNNING') { skipped++; continue; }
        await api(`/v1/agents/${id}/stop`, { method: 'POST', body: {} });
      } else if (action === 'start') {
        if (a?.state !== 'STOPPED') { skipped++; continue; }
        await api(`/v1/agents/${id}/start`, { method: 'POST', body: {} });
      } else if (action === 'wake') {
        if (!a?.hibernatedAt || a.state !== 'STOPPED') { skipped++; continue; }
        await api(`/v1/agents/${id}/wake`, { method: 'POST', body: {} });
      } else if (action === 'sleep') {
        if (a?.state !== 'RUNNING') { skipped++; continue; }
        try { await api(`/v1/agents/${id}/hibernate`, { method: 'POST', body: {} }); }
        // The rules that keep an agent awake are not failures: they are "not applicable".
        catch (e) { if (/Discord or Slack|scheduled tasks|management agent|busy|Cannot put it to sleep/i.test(e.message)) { skipped++; continue; } throw e; }
      }
      ok++;
    } catch (e) { failed++; if (action === 'detach' || reasons.length < 3) reasons.push(reasonFor(a?.name || id, e)); }
  }
  $('faErr').textContent = reasonsSaid(reasons, failed + notRebuilt);
  $('faResults').innerHTML = html`${faResultLine({ ok, conditional, memoryLater, skipped, busy, partial, unconfirmed, atRebuild, notApplied, nothingNew, nextStart, marked, notRebuilt, notSaved, failed })}`;
  await refresh(false);
  if ($('classList').childElementCount) renderClassList(); // Settings may still be open: keep its counts honest
}
/**
 * Bulk actions' result line, from what each agent's answer said (faApply): one part per kind,
 * in this order, each left out at nought. `notApplied`: every agent saved but not applied,
 * with its own reason. `busy`: a rebuild turned away as busy or already changing (409).
 */
function faResultLine(n) {
  const each = (k, one, many) => k === 1 ? one : many;
  const warn = (s) => html`<span style="color:var(--warn)">${s}</span>`;
  const memory = n.memoryLater ? ` (${n.memoryLater === n.ok ? each(n.ok, 'its', 'their') : `${n.memoryLater} of them:`} memory limits at ${each(n.memoryLater, 'its', 'each one’s')} next rebuild)` : '';
  const done = `✓ ${n.ok} done${memory}`;
  const skipped = n.skipped && `${n.skipped} skipped (not applicable)`;
  const busy = n.busy && `${n.busy} skipped (busy or already changing)`;
  const unconfirmed = n.unconfirmed && warn(`${n.unconfirmed} unconfirmed`);
  const partial = n.partial && warn(`${n.partial} partially detached`);
  const atRebuild = n.atRebuild && `${n.atRebuild} saved, applied at ${each(n.atRebuild, 'its', 'each one’s')} next rebuild`;
  const notApplied = n.notApplied.length && warn(`${n.notApplied.length} saved, but not applied: ${n.notApplied.map(x => reasonFor(x.name, x.why)).join('; ')}`);
  const nothingNew = n.nothingNew && `${n.nothingNew} found nothing new to save`;
  const nextStart = n.nextStart && `${n.nextStart} not running, so ${each(n.nextStart, 'it moves', 'they move')} when ${each(n.nextStart, 'it next starts', 'each next starts')}`;
  const marked = n.marked && `${n.marked} not running: rebuilt when ${each(n.marked, 'it next starts', 'each next starts')}`;
  const notRebuilt = n.notRebuilt && warn(`${n.notRebuilt} pinned, but not rebuilt yet`);
  const notSaved = n.notSaved && warn(`${n.notSaved} not saved (AI source didn't respond)`);
  const failed = n.failed && html`<span style="color:var(--bad)">${n.failed} failed</span>`;
  return html`${[done, skipped, busy, partial, unconfirmed, atRebuild, notApplied, nothingNew, nextStart, marked, ...(n.conditional ?? []), notRebuilt, notSaved, failed].filter(Boolean).map((part, i) => html`${i ? ' · ' : ''}${part}`)}.`;
}

registerActions({
  faApply, faManual, faRenderAction, faSelect, faToggleAll, openFleetActions, v2BulkSection,
  v2CopySection,
});
