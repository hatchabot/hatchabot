// web/app/classes.js: Settings → Classes: agent classes (a model, source, image and limits shared by the agents in one), and picking an agent's class.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: agentClasses, loadClasses, readAgentClasses, renderClassList */

// ---- agent classes (model/source tiers) -----------------------------------
let agentClasses = [];
async function readAgentClasses() { agentClasses = (await api('/v1/agent-classes')).classes || []; }
function classMemoryOptions(selected) {
  const max = capBytes(myAccount.memoryCapMax || '8g') || Infinity;
  const choices = [...new Set([...MEMORY_CAP_CHOICES.filter(c => capBytes(c) <= max), ...(selected ? [selected] : [])])].sort((x, y) => capBytes(x) - capBytes(y));
  return html`<option value=""${selected ? '' : html` selected`}>— memory: fleet default (${capLabel(myAccount.memoryCapDefault || '3g')}) —</option>${
    choices.map(c => html`<option value="${c}"${c === selected ? html` selected` : ''}>memory ${capLabel(c)}</option>`)}`;
}
function classSwapOptions(selected, cap) {
  const capB = capBytes(cap || myAccount.memoryCapDefault || '3g');
  const choices = [...new Set([...SWAP_CHOICES.filter(c => capBytes(c) <= capB), ...(selected && selected !== 'off' ? [selected] : [])])].sort((x, y) => capBytes(x) - capBytes(y));
  return html`<option value=""${selected ? '' : html` selected`}>— swap: machine's setting —</option><option value="off"${selected === 'off' ? html` selected` : ''}>swap off</option>${
    choices.map(c => html`<option value="${c}"${c === selected ? html` selected` : ''}>swap ${capLabel(c)}</option>`)}`;
}
function classModelOptions(selected) {
  // Union of models across the owner's sources; the server validates a chosen
  // model against the agent's actual source when a class is applied.
  const models = [...new Set(profiles.flatMap(p => [p.model, ...(p.models || [])]).filter(Boolean))].sort(byModelName);
  if (selected && !models.includes(selected)) models.unshift(selected);
  return html`<option value="">— model: leave as-is —</option>${
    models.map(m => html`<option value="${m}"${m === selected ? html` selected` : ''}>${m}</option>`)}`;
}
let classImageTags = [];
function classImageOptions(selected) {
  const opts = [html`<option value="">— image: fleet default —</option>`].concat(classImageTags.map(t => html`<option value="${t}" ${t === selected ? html`selected` : ''}>${t}</option>`));
  if (selected && !classImageTags.includes(selected)) opts.push(html`<option value="${selected}" selected>${selected}</option>`);
  return html`${opts}`;
}
function classSourceOptions(selected) {
  return html`<option value="">— source: leave as-is —</option>${
    profiles.map(p => html`<option value="${p.id}"${p.id === selected ? html` selected` : ''}>${p.name}</option>`)}`;
}
async function loadClasses() {
  $('classModel').innerHTML = html`${classModelOptions('')}`;
  $('classSource').innerHTML = html`${classSourceOptions('')}`;
  try { classImageTags = myAccount.hostOwner ? (await api('/v1/runtime/images')).tags.filter(t => t.exists).map(t => t.tag) : []; } catch { classImageTags = []; }
  $('classImage').innerHTML = html`${classImageOptions('')}`;
  $('classImage').hidden = !myAccount.hostOwner;
  $('classErr').textContent = '';
  try {
    await readAgentClasses();
    renderClassList();
  } catch (e) { $('classList').innerHTML = html`<div class="sub">${e.message}</div>`; }
}
function renderClassList() {
  if (!agentClasses.length) { $('classList').innerHTML = '<div class="sub">No classes yet.</div>'; return; }
  $('classList').innerHTML = html`${agentClasses.map(c => {
    const n = agents.filter(a => a.classId === c.id).length;
    // Members its model has not reached yet: as the agent list sends them
    // (publicAgent), `model` is what the runtime runs and `pendingModel` what
    // it should, sent only when the two differ. One that waits for a rebuild
    // (a source or image switch: rebuildWaits) is not behind, only waiting;
    // the rest are those whose runtime refused it.
    const pending = agents.filter(a => a.classId === c.id && a.pendingModel && a.pendingModel !== a.model);
    const behind = pending.filter(a => !a.rebuildWaits).length, waiting = pending.length - behind;
    return html`<div class="classrow">
      <span class="cname"><b>${c.name}</b> <span class="sub">· ${n} agent${n === 1 ? '' : 's'}${behind ? html` · <span class="warn">${behind} still on an old model</span>` : ''}${waiting ? ` · ${waiting} waiting for a rebuild` : ''}</span></span>
      <select ${onAction('change', 'updateClass', [`${c.id}`, "model", { $: 'value' }])}>${classModelOptions(c.model || '')}</select>
      <select ${onAction('change', 'updateClass', [`${c.id}`, "aiProfileId", { $: 'value' }])}>${classSourceOptions(c.aiProfileId || '')}</select>
      ${myAccount.hostOwner ? html`<select ${onAction('change', 'updateClass', [`${c.id}`, "image", { $: 'value' }])} title="Runtime image (applied on rebuild)">${classImageOptions(c.image || '')}</select>` : ''}
      <select ${onAction('change', 'updateClass', [`${c.id}`, "memoryCap", { $: 'value' }])} title="Memory cap for its agents' containers (applied right away to members without a cap of their own)">${classMemoryOptions(c.memoryCap || '')}</select>
      <select ${onAction('change', 'updateClass', [`${c.id}`, "swapAllowance", { $: 'value' }])} title="Compressed swap on top of the cap for its agents (applied right away to members without a setting of their own; only where the machine compresses swap)">${classSwapOptions(c.swapAllowance || '', c.memoryCap)}</select>
      <button class="danger" ${onAction('click', 'deleteClass', [`${c.id}`, `${c.name ?? ''}`])}>Delete</button>
    </div>`;
  })}`;
}
async function addClass() {
  const name = $('className').value.trim();
  if (!name) { $('classErr').textContent = 'Give the class a name.'; return; }
  $('classErr').textContent = '';
  await withBusy($('classAddBtn'), async () => {
    try {
      await api('/v1/agent-classes', { method: 'POST', body: { name, model: $('classModel').value || undefined, aiProfileId: $('classSource').value || undefined, image: $('classImage').value || undefined } });
      $('className').value = ''; $('classModel').value = ''; $('classSource').value = ''; $('classImage').value = '';
      await loadClasses();
      toast(`Class "${name}" added.`);
    } catch (e) { $('classErr').textContent = e.message; }
  });
}
function quickClass(name) { $('className').value = name; $('className').focus(); }
async function updateClass(id, field, value) {
  try {
    const r = await api(`/v1/agent-classes/${id}`, { method: 'PUT', body: { [field]: value } });
    agentClasses = agentClasses.map(c => c.id === id ? r.class : c);
    const bits = [];
    if (r.applied) bits.push(`applied to ${r.applied}`);
    if (r.needRebuild) bits.push(`${r.needRebuild} need a rebuild`);
    if ((r.skipped || []).length) bits.push(`${r.skipped.length} skipped (${r.skipped.join('; ')})`);
    bits.push(...(r.imageChecks || []));
    // Its runtime refused the model: still on the old one until a retry or a Rebuild (audit #068).
    const stale = r.modelPending || [];
    if (stale.length) bits.push(`${stale.length} still on the old model (${stale.join('; ')})`);
    toast(`Class updated${bits.length ? ' — ' + bits.join(', ') : ''}.`, stale.length ? 12000 : 7000);
    renderClassList();
    await refresh(false);
  } catch (e) {
    // Deleted meanwhile: an edit waiting behind its deletion answers 404. Said so, and the list read again.
    if (e.status === 404) { toast('That class was deleted meanwhile.', 7000); await loadClasses(); await refresh(false).catch(() => {}); return; }
    toast(e.message, 9000); loadClasses();
  }
}
async function deleteClass(id, name) {
  if (!await askConfirm(`Delete class "${name}"?\n\nAgents in it keep their current model/source — they just lose the class tag.`, { yes: 'Delete', danger: true })) return;
  try {
    const r = await api(`/v1/agent-classes/${id}`, { method: 'DELETE' });
    // Members on the class's memory cap get the limits that now apply; one whose container said no keeps the old until a rebuild.
    if ((r.skipped || []).length) toast(`Class deleted — memory limits not changed for ${r.skipped.join('; ')}. A rebuild applies them.`, 12000);
    await loadClasses(); await refresh(false);
  }
  catch (e) { toast(e.message, 9000); }
}

async function renderClassPicker(cur) {
  const session = sheetSession;
  if (!session || session.id !== cur.id) return;
  const sel = $('editClass');
  sel.innerHTML = '<option value="">— none —</option>';
  try { agentClasses = (await session.request('/v1/agent-classes')).classes || []; } catch { /* keep last */ }
  if (session.lifetime.signal.aborted) return;
  sel.innerHTML = html`<option value="">— none —</option>${(agentClasses || []).map(c =>
    html`<option value="${c.id}"${c.id === cur?.classId ? html` selected` : ''}>${c.name}${c.model ? ' · ' + c.model : ''}</option>`)}`;
}
/** Set (or clear) an agent's class from its Overview. */
async function assignClass() {
  const sel = $('editClass');
  // A class save can finish after the user opens another pane or another agent.
  const f = sheetSave(), id = f.id, opening = latest.now('agentSheet');
  const current = () => opening.ok() && $('v2AgentDlg').open && f.mine();
  const classId = sel.value || null;
  await withBusy(sel, async () => {
    try {
      const r = await api(`/v1/agents/${id}/class`, { method: 'POST', body: { classId }, retrySignal: f.signal });
      const said = !classId ? 'Class cleared.' : r.rebuild ? `Class set. ${r.rebuildReason || 'Rebuild to apply it.'}`
        : r.modelPending ? `Class set. ⚠ ${r.modelPending}` : 'Class set — model applied.';
      const more = r.memoryPending || r.modelPending || r.imageCheck;
      if (current()) f.say([said, r.imageCheck, r.memoryPending].filter(Boolean).join(' '), more ? 12000 : 7000);
      await refresh(false);
    } catch (e) { if (current()) f.say(e.message, 9000); }
  }, { current });
}

registerPageHooks('classes', {
  sheetDrawn(a) {
    if ($('editClass')) void renderClassPicker(a);
  },
});

registerActions({
  addClass, assignClass, deleteClass, quickClass, updateClass,
});
