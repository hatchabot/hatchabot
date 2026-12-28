// web/app/values.js: setup fields (template parameters): the author's side, and a copy's values.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: fillSetupFields, onParamTypeChange, renderParamList, renderSetupValues */

// ---- setup fields (template parameters) — author side ----------------------
// The fields a shared copy's importer is asked to fill in. Edited as a local
// array; Save PATCHes the whole list ({parameters: null} clears it).

function renderParamList() {
  $('paramList').innerHTML = sheetSession.editParams.length ? html`${sheetSession.editParams.map((p, i) => html`<div class="pair"><span class="grow">${p.label || p.key} <code>{{${p.key}}}</code>
        <span class="sub">${p.type}${(p.type === 'choice' || p.type === 'multichoice') && p.options?.length ? ' (' + p.options.join(', ') + ')' : ''}
          · ${p.target === 'env' ? `env: ${p.key.toUpperCase()}` : p.target === 'datasource' ? 'data repo' : p.target === 'agents' ? 'AGENTS.md' : 'SOUL.md'}${p.required ? html` · <b>required</b>` : ''}${p.default != null && p.default !== '' ? ' · default: ' + String(p.default) : ''}</span>${p.note ? html`<div class="sub" style="color:var(--warn)">⚠ ${p.note}</div>` : ''}</span>
        <button class="danger" ${onAction('click', 'removeSetupField', [(i)])}>×</button></div>`)}` : '<div class="sub">None declared — sharing still asks for any <code>{{placeholder}}</code> it finds in the files.</div>';
}

function onParamTypeChange() {
  const t = $('paramType').value;
  $('paramOptions').style.display = t === 'choice' || t === 'multichoice' ? '' : 'none';
}

function addSetupField() {
  const key = $('paramKey').value.trim();
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(key)) { toast('Key must start with a-z, then a-z 0-9 _ only (max 32 chars)'); return; }
  if (sheetSession.editParams.some(p => p.key === key)) { toast(`{{${key}}} is already declared`); return; }
  if (sheetSession.editParams.length >= 24) { toast('Max 24 setup fields'); return; }
  const type = $('paramType').value;
  const target = $('paramTarget').value;
  if (target === 'env' && type !== 'text') { toast('Env-var fields must be type "text" — the value is a credential, not a choice.'); return; }
  if (target === 'datasource' && type !== 'text') { toast('Data-repo fields must be type "text" — the value is a pasted git URL.'); return; }
  if (target === 'datasource' && $('paramDefault').value.trim()) { toast('Data-repo fields take no default — a default URL would bind every copy to the same repo.'); return; }
  const f = {
    key,
    label: $('paramLabel').value.trim() || key,
    required: $('paramRequired').checked,
    type,
    target,
  };
  const def = $('paramDefault').value.trim();
  if (def) f.default = def;
  if (type === 'choice' || type === 'multichoice') {
    const options = $('paramOptions').value.split(',').map(s => s.trim()).filter(Boolean);
    if (!options.length) { toast('Choice fields need options (comma-separated)'); return; }
    f.options = options;
  }
  sheetSession.editParams.push(f);
  // The field is in the list now, which holds it until Save fields (sheetSession.editParamsSaved): what
  // is left in the boxes above it (a type, a target) is no edit of its own.
  sheetFill(['setupFieldsRow'], () => {
    $('paramKey').value = ''; $('paramLabel').value = ''; $('paramDefault').value = '';
    $('paramOptions').value = ''; $('paramRequired').checked = false;
  });
  renderParamList();
}

// A press fires no input or change event: an edit all the same, and the list against
// editParamsSaved says so, so the sheet's state redraw holds off (HB-0444).
function removeSetupField(i) { sheetSession.editParams.splice(i, 1); renderParamList(); }

/** The list as the agent's record has it: what an edit starts from, and what it is judged against. */
function fillSetupFields(session, a) {
  session.editParams = (a?.parameters ?? []).map(p => ({ ...p }));
  session.editParamsSaved = JSON.stringify(session.editParams);
}
async function saveSetupFields() {
  const session = sheetSession;
  $('editErr').textContent = '';
  const f = sheetSave().hold('paramSaveBtn'), sent = JSON.stringify(session.editParams), n = session.editParams.length, fills = session.editParamsFills;
  try {
    // With the list it was edited from: a field another page added or changed since stays (HB-2210).
    const updated = await f.request(`/v1/agents/${f.id}`, { method: 'PATCH', body: { parameters: session.editParams, parametersWas: JSON.parse(session.editParamsSaved) } });
    // Filled again meanwhile (the sheet closed and opened, or another agent and back): the list
    // shown is that fill's, and it is the baseline; the one sent noted under it held the sheet for good.
    f.draw(() => { if (session.editParamsFills === fills) session.editParamsSaved = sent; });
    // A field for a variable the copies' commands would not get (HB-2202).
    const notes = (updated.parameters ?? []).map(p => p.note).filter(Boolean).join(' ');
    f.say(n ? `Saved ${n} setup field${n > 1 ? 's' : ''} — shared copies now ask for them${notes ? `. ${notes}` : ''}` : 'Setup fields cleared', notes ? 20000 : undefined);
    await refresh(false);
    // As they are now, unless edited again meanwhile.
    f.draw(() => { if (session.editParamsFills === fills && JSON.stringify(session.editParams) === sent) { fillSetupFields(session, v2Find(f.id)); renderParamList(); } });
  } catch (e) { f.fail(e); }
  finally { f.done(); }
}

// --- Setup VALUES (a configured template copy's current answers) -------------
// Rendered only for agents imported from a template with setup fields: they
// keep the raw placeholder layer, so values stay editable/resettable forever.

function renderSetupValues(a) {
  const row = $('setupValuesRow'), originalsRow = $('savedOriginalsRow');
  sheetFill([row, originalsRow], () => {
    // What setup saved (HB-1948): looked at from here, whether or not the values can be edited now.
    if (originalsRow) originalsRow.hidden = !a?.hasParamFiles;
    // Any RUNNING agent with declared fields is editable: imported copies carry
    // their raw layer already, and on a master the server seeds the layer from
    // the live files on the first Apply (so authors never need Send→Import).
    const fileParams = (a?.parameters ?? []).filter(p => p.target !== 'env' && p.target !== 'datasource');
    const envParams = (a?.parameters ?? []).filter(p => p.target === 'env');
    const dsParams = (a?.parameters ?? []).filter(p => p.target === 'datasource');
    const editable = !!(fileParams.length && a?.state === 'RUNNING');
    row.hidden = !editable;
    if (!editable) return;
    const envNote = envParams.length
      ? html`<div class="sub">🔑 ${envParams.map(p => p.key.toUpperCase()).join(', ')} — credential${envParams.length > 1 ? 's' : ''}; change under Advanced → Environment.</div>`
      : '';
    const dsNote = dsParams.length
      ? html`<div class="sub">📚 ${dsParams.map(p => (p.label || p.key)).join(', ')} — repo binding${dsParams.length > 1 ? 's' : ''}; manage under the Data tab.</div>`
      : '';
    $('setupValuesList').innerHTML = html`${envNote}${dsNote}${fileParams.map(p => {
      const cur = (a.paramValues ?? {})[p.key] ?? p.default ?? '';
      const help = p.help ? html`<div class="sub">${p.help}</div>` : '';
      let input;
      if (p.type === 'choice') {
        // An optional choice can be cleared: a blank first option (HB-0363).
        const pick = choiceStart(p.options ?? [], cur);
        input = html`<select id="spv-${p.key}" style="width:auto">${p.required ? '' : html`<option value=""${pick === '' ? ' selected' : ''}>(none)</option>`}${(p.options ?? [])
          .map(o => html`<option value="${o}"${o === pick ? ' selected' : ''}>${o}</option>`)}</select>`;
      } else if (p.type === 'multichoice') {
        const picked = String(cur).split(',').map(s => s.trim());
        input = html`<div id="spv-${p.key}" style="display:flex;flex-wrap:wrap;gap:10px">${(p.options ?? [])
          .map(o => html`<label style="display:flex;gap:5px;align-items:center;font-weight:400;margin:0;width:auto;cursor:pointer">
            <input type="checkbox" data-opt="${o}"${picked.includes(o) ? ' checked' : ''} style="width:auto;flex:none"> ${o}</label>`)}</div>`;
      } else if (p.type === 'boolean') {
        input = html`<label style="display:flex;gap:6px;align-items:center;width:auto;font-weight:400;margin:0;cursor:pointer">
          <input type="checkbox" id="spv-${p.key}" style="width:auto;flex:none"${paramYes(cur) ? ' checked' : ''}> enabled</label>`;
      } else if (p.type === 'longtext') {
        input = html`<textarea id="spv-${p.key}" rows="2" style="flex:1;font-size:13px">${cur}</textarea>`;
      } else {
        input = html`<input type="text" id="spv-${p.key}" value="${cur}" style="flex:1;min-width:120px">`;
      }
      return html`<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <span style="min-width:180px">${p.label}${p.required ? ' *' : ''}</span>${input}
      </div>${help}`;
    })}`;
    // As shown, before anything typed is put back: sent with the values, so one left as it was keeps what another page set since (HB-2207).
    sheetSession.setupValuesWere = collectSetupValues(a);
  });
}

function collectSetupValues(a) {
  // Cleared fields are sent as '' — omitting a key makes the server fall back
  // to the declared default, silently resurrecting the value the owner just
  // deleted (audit 2026-09-03). Explicit empty means empty.
  const values = {};
  for (const p of a.parameters) {
    const el = $(`spv-${p.key}`);
    if (!el) continue;
    if (p.type === 'multichoice') {
      const picks = [...el.querySelectorAll('input:checked')].map(c => c.dataset.opt);
      values[p.key] = picks.join(', ');
      continue;
    }
    values[p.key] = p.type === 'boolean' ? (el.checked ? 'true' : 'false') : el.value.trim();
  }
  return values;
}

async function saveSetupValues() {
  const f = sheetSave();
  const a = agents.find(x => x.id === f.id);
  if (!a) return;
  try {
    const r = await f.request(`/v1/agents/${f.id}/params`, { method: 'PUT', body: { values: collectSetupValues(a), was: sheetSession.setupValuesWere } });
    // Said, not hidden: a description changed meanwhile that these values could not fill in (HB-0567).
    f.say(r?.warning ? `Values applied, but ⚠ ${r.warning}` : 'Values applied — SOUL/AGENTS re-rendered (snapshot taken first).', r?.warning ? 12000 : undefined);
    await refresh(false);
    // Drawn again only in its own forms: another agent's values being typed stay (HB-0475).
    f.draw(() => renderSetupValues(agents.find(x => x.id === f.id)));
  } catch (e) { f.fail(e); }
}

async function resetSetupValues() {
  const f = sheetSave();
  const a = agents.find(x => x.id === f.id);
  if (!a) return;
  if (!await f.confirm('Reset every setup value to its declared default and re-render the files?\n\nA snapshot is taken first.', { yes: 'Reset', danger: true })) return;
  try {
    const r = await f.request(`/v1/agents/${f.id}/params`, { method: 'PUT', body: { reset: true } });
    f.say(r?.warning ? `Reset to defaults, but ⚠ ${r.warning}` : 'Reset to defaults.', r?.warning ? 12000 : undefined);
    await refresh(false);
    f.draw(() => renderSetupValues(agents.find(x => x.id === f.id)));
  } catch (e) { f.fail(e); }
}

// --- Saved instructions (HB-1948): the originals setup saved, and their owner's look -------
// An original saved before links were checked (v2.209.0) may be the text of whatever its link
// led to: Download and Send leave it out until its owner reads it here and confirms it. The text
// is the agent's, so it goes in as text (untrustedTexts), never as markup. Both requests are
// step-up at the public address: api() asks for the second factor and sends them again.

/** What each state means for a Download or Send; the server's own words for the two a look cannot change. */
const ORIGINAL_STATES = {
  checked: 'Looked at, or known to be its own: a Download or Send carries it.',
  'not-checked': "Not looked at since it was saved, and it may hold another file's contents. Confirm only if this is the agent's own instructions. If it is not, don't confirm: make a new agent from the right text.",
};

function drawSavedOriginals(el, originals) {
  const texts = untrustedTexts('originals');
  el.innerHTML = originals.length ? html`${originals.map(o => html`<div>
      <div class="pair"><span class="grow"><b>${o.name}</b> — ${ORIGINAL_STATES[o.state] ?? `${(o.reason ?? o.state).replace(/^./, c => c.toUpperCase())}.`}</span>
        ${o.state === 'not-checked' ? html`<button ${onAction('click', 'confirmSavedOriginal', [`${o.key}`, `${o.name}`, `${o.sha256}`])}>Confirm</button>` : ''}</div>
      <pre ${texts.slot(o.text)} style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:260px;overflow:auto;font-size:12px;margin:4px 0 0"></pre>
    </div>`)}` : '<div class="sub">Nothing saved yet: setup saves SOUL.md and AGENTS.md at its first Apply values.</div>';
  texts.fill(el);
}

async function lookAtSavedOriginals() {
  const el = $('savedOriginals');
  const r = sheetRead('savedOriginals'); // an older look, or one for the agent opened before, must not land here
  try {
    const { originals } = await r.request(`/v1/agents/${r.id}/params/originals`);
    r.draw(() => drawSavedOriginals(el, originals));
  } catch (e) { r.draw(() => { el.innerHTML = html`<div class="sub">${e.message}</div>`; }); }
}

async function confirmSavedOriginal(key, name, sha256) {
  const f = sheetSave(); // at the press: its question is answered later
  if (!await f.confirm(`Is ${name}, as shown, this agent's own instructions?\n\nA Download or Send carries it once you confirm. If it holds another file's contents, leave it unconfirmed and make a new agent from the right text.`, { yes: 'Confirm' })) return;
  try {
    // Bound to the text shown (its sha256): changed since, it is refused and nothing is marked.
    const r = await f.request(`/v1/agents/${f.id}/params/originals`, { method: 'POST', body: { confirm: { [key]: sha256 } } });
    f.say(`${name} confirmed: a Download or Send carries it now.`);
    f.draw(() => drawSavedOriginals($('savedOriginals'), r.originals));
  } catch (e) { f.fail(e); }
}

registerActions({
  addSetupField, confirmSavedOriginal, lookAtSavedOriginals, onParamTypeChange, removeSetupField, resetSetupValues, saveSetupFields, saveSetupValues,
});
