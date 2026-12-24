// web/app/sources.js: Settings → AI: the AI sources and their list (adding, sharing, moving and removing a source, what each has used), applying a model and moving agents to a source, migrating every agent off one.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: aiKindChanged, byModelName, forgetSourceRows, keptLimitsList, leftClassKeptLimits, loadSourceUsage,
   modelKeyOf, notRecoveredNote, renderAiList, sourceOptionLabel, sourceUsageOf */

/** Text: what kind of credential a source holds. */
const vendorChip = p => p.vendor === 'local' ? 'local · no credential'
  : p.kind === 'subscription' ? (p.credential === 'setup-token' ? 'subscription · setup-token' : "subscription · this machine's Claude login")
  : `${p.vendor} key`;

// The AI-source dropdowns name the source by its KIND, not a specific model —
// the model is chosen separately in the per-agent Model picker, so repeating
// one here just invited "which model am I actually on?" confusion.
const vendorLabel = v => v === 'local' ? 'Local' : v === 'google' ? 'Gemini' : 'Claude';
const sourceOptionLabel = p =>
  html`${p.defaultSource ? '⭐ ' : ''}${p.name} — ${vendorLabel(p.vendor)}${p.mine === false ? ' (shared)' : ''}`;

/** An Ollama model's name with its tag: one with none is its `:latest` (as localModelListed has it). */
const ollamaTagged = (m) => (/:[^/]*$/.test(String(m)) ? String(m) : `${m}:latest`);
/** Two Ollama model names for one model: a name with no tag is its `:latest`. */
const sameOllamaModel = (a, b) => ollamaTagged(a) === ollamaTagged(b);
// The default model: a dropdown when we know what the source offers, a text
// box as a graceful fallback (models not loaded yet, or a source that can't
// list them). The current default is always an option even if it's not in the
// fetched list, so it can never be silently dropped.
function defaultModelControl(p) {
  const avail = availableModels[p.id];
  const box = 'flex:1;min-width:0;padding:5px 8px;border:1px solid var(--line);border-radius:8px;background:var(--panel-2);color:var(--text);font-size:13px';
  if (Array.isArray(avail) && avail.length) {
    // A local source's model named with no tag is Ollama's `:latest` of it (localModelListed on the server): the list
    // showed `llama3` and `llama3:latest` as two models (HB-1423). The one the source has set is the one kept.
    const same = (m) => p.vendor === 'local' && p.model && m !== p.model && sameOllamaModel(m, p.model);
    const opts = [p.model, ...avail].filter((m, i, a) => m && a.indexOf(m) === i && !same(m)).sort(byModelName);
    return html`<select id="aiModel-${p.id}" ${onAction('change', 'renderExtras', [`${p.id}`])} style="${box}">
      ${opts.map(m => html`<option value="${m}" ${m === p.model ? html`selected` : ''}>${m}</option>`)}
    </select>`;
  }
  return html`<input type="text" id="aiModel-${p.id}" value="${p.model}" ${onAction('input', 'renderExtras', [`${p.id}`])} style="${box}">`;
}

/** A source's fleet: how many agents, split by the model they run now, with an
 *  expandable list. Answers "which agents on which source, which models" where
 *  you manage sources. */
/**
 * A source's agents: the summary line ("14 agents · 14× claude-sonnet-5") is gone (Chris, 2026-10-07) — the
 * Costs chart's By agent pie says who uses it. Left: agents on OTHER accounts, the reason it can't be deleted.
 */
function sourceUsage(p) {
  const others = p.inUse?.others || 0;
  const othersNote = others
    ? html`<div class="sub" style="width:100%;color:var(--warn)">Also used by <b>${others} agent${others === 1 ? '' : 's'} on other accounts</b> — it can't be deleted until they move${myAccount.hostOwner ? ' (↪ Migrate all off… below does that)' : ''}.</div>`
    : '';
  return othersNote;
}

// The Claude model ids the app offers when it can't ask a live runtime. Newest
// first — the dropdown's top entry is the sensible default. Keep in step with
// CURATED_ANTHROPIC_MODELS in src/orchestrator/sources/aiSources.ts. NO claude-opus-5: the
// claude-cli (Max) runtime has no catalog entry for it — it once became a fleet
// default and every conversation broke on compaction (see runtimeModels.ts).
/** Model lists read alphabetically, numbers as numbers (opus-4-8 before opus-4-10) (Chris, 2026-10-07). */
function byModelName(a, b) { return String(a).localeCompare(String(b), 'en', { numeric: true }); }
/** A model's own id, as the server's modelKey has it: no `anthropic/`, no date (claude-haiku-4-5-20251001 is claude-haiku-4-5). */
function modelKeyOf(m) { return String(m).replace(/^[a-z-]+\//, '').replace(/-\d{8}$/, ''); }
/** The most models a source lists, its default among them: the server's SOURCE_MODELS_MAX, which test/driftGuards.test.ts holds it to (HB-1341). */
const MAX_SOURCE_MODELS = 16;
// The fallback for a new source: covers the server's CURATED_ANTHROPIC_MODELS and never
// claude-opus-5 (test/driftGuards.test.ts). A saved source lists what its runtime really serves.
const CLAUDE_MODELS = ['claude-fable-5', 'claude-haiku-4-5', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8',
  'claude-sonnet-4-6', 'claude-sonnet-5'].sort(byModelName);
/** Flip a password field to plaintext so the user can verify a pasted key,
 *  and back. Purely local — the value never leaves the field either way. */
function toggleReveal(btn, inputId) {
  const el = $(inputId);
  const show = el.type === 'password';
  el.type = show ? 'text' : 'password';
  btn.textContent = show ? 'Hide' : 'Show';
}
function aiKindChanged() {
  const k = $('aiKind').value;
  $('aiKeyRow').style.display = k === 'api_key' ? '' : 'none';
  $('aiTokenRow').style.display = k === 'subscription' ? '' : 'none';
  $('aiLocalRow').style.display = k === 'local' ? '' : 'none';
  // Anthropic (subscription, or an api_key with vendor=Anthropic) → a real
  // dropdown of the Claude models so the default can be PICKED, with an
  // "Other…" escape for a newer id. Gemini and local keep the plain text field.
  const anthropic = k === 'subscription' || (k === 'api_key' && $('aiVendor').value === 'anthropic');
  const sel = $('aiModelSelect');
  if (anthropic) {
    sel.innerHTML = html`${CLAUDE_MODELS.map(m => html`<option value="${m}">${m}</option>`)}<option value="__other">Other (type an id)…</option>`;
    if (![...CLAUDE_MODELS, '__other'].includes(sel.value)) sel.value = 'claude-opus-4-8';
    sel.style.display = '';
    aiModelSelectChanged();  // show/hide the text box to match the selection
    $('aiModelHint').textContent = 'Pick the default this source starts with — agents on it can switch to any of the others later.';
  } else {
    sel.style.display = 'none';
    $('aiModel').style.display = '';
    $('aiModel').placeholder = k === 'local' ? 'Default model (e.g. qwen3.6:27b-q8_0)'
      : k === 'api_key' && $('aiVendor').value === 'google' ? 'Default model (e.g. gemini-2.5-pro)'
      : k === 'api_key' && $('aiVendor').value === 'openai' ? 'Default model (e.g. gpt-5)'
      : 'Default model';
    $('aiModelHint').textContent = k === 'local' ? 'Use the exact model tag your Ollama server serves.'
      : k === 'api_key' && $('aiVendor').value === 'openai' ? "Any chat model your key can call — the picker lists them once the source is saved."
      : '';
  }
}
/** Show the free-text box only when "Other…" is chosen. */
function aiModelSelectChanged() {
  const other = $('aiModelSelect').value === '__other';
  $('aiModel').style.display = other ? '' : 'none';
  $('aiModel').placeholder = 'Type a model id (e.g. a newer claude-…)';
  if (other) { $('aiModel').value = ''; $('aiModel').focus(); }
}

// ---- AI-source usage (requests, tokens, rate limits) --------------------------
let sourceUsageData = null; // { sampledAt, sources: [...] } from /v1/ai-profiles/usage
let aiChartsAt = 0; // when the AI sources' Costs charts were last read
async function loadSourceUsage() {
  try { sourceUsageData = await api('/v1/ai-profiles/usage'); } catch { return; }
  // Each row's usage line only: this runs off the poll, and redrawing the rows
  // threw away a model being chosen, an open drawer and a revealed credential (HB-0410).
  for (const p of profiles) { const el = $(`aiUsage-${p.id}`); if (el) el.innerHTML = html`${sourceUsagePanel(p)}`; }
  // The Costs charts under the rows are read again too, at most once a minute, and only those
  // in sight: in an open drawer, on screen. They followed only a full redraw of the list (HB-0474).
  if ($('aiDlg').open && $('aiList') && !$('aiList').closest('[hidden]') && Date.now() - aiChartsAt >= 60_000) {
    aiChartsAt = Date.now();
    const view = $('aiDlg').getBoundingClientRect();
    for (const el of $('aiList').querySelectorAll('details.srcspend[open] .spendchart:not([data-lazy])')) {
      const r = el.getBoundingClientRect();
      if (r.height && r.bottom > Math.max(0, view.top) && r.top < Math.min(innerHeight, view.bottom)) void loadSpendChart(el, true);
    }
  }
}
function sourceUsageOf(id) { return sourceUsageData?.sources?.find(x => x.id === id); }
function sourceUsagePanel(p) {
  // The request counts, most-use and other-accounts lines are gone (Chris, 2026-10-07): the Costs chart below
  // carries spend, tokens and refusals. Left: a source being refused RIGHT NOW, when its agents are failing.
  const u = sourceUsageOf(p.id);
  if (u?.status !== 'limited') return '';
  return html`<div class="su"><div class="su-status limited">⛔ Rate-limited since ${clock(u.limitedSince)} — calls through this source are being refused</div></div>`;
}

/**
 * What each row's model controls showed when drawn: the server's values. What differs
 * now is the person's unsaved edit, and a redraw (another row's Save, a model list
 * arriving) keeps only that. The rest follows the server, as ⟳ Sync, the auto-clean or
 * another device leave it, so Save cannot write an old value back (HB-0410). For the
 * list the edit is what was added and what was removed, put on the server's list as it
 * is then: kept whole, it undid what Sync had just added. The list is compared without
 * the default in force: picking a default takes it off the list on the page, which is
 * not a change to the list.
 */
function forgetSourceRows() { aiRowsDrawn = {}; }
let aiRowsDrawn = {};
const aiExtrasOf = (csv, dflt) => csv.split(',').map(s => s.trim()).filter(m => m && m !== dflt);
function aiRowEdits() {
  const edits = {};
  for (const [id, drawn] of Object.entries(aiRowsDrawn)) {
    const model = $(`aiModel-${id}`)?.value, models = $(`aiModels-${id}`)?.value;
    if (model === undefined || models === undefined) continue;
    const edit = {};
    if (model !== drawn.model) edit.model = model;
    const was = aiExtrasOf(drawn.models, model), now = aiExtrasOf(models, model);
    const add = now.filter(m => !was.includes(m)), remove = was.filter(m => !now.includes(m));
    if (add.length || remove.length) edit.models = { add, remove };
    if (Object.keys(edit).length) edits[id] = edit;
  }
  return edits;
}
function renderAiList() {
  const edits = aiRowEdits();
  // The intro to the request counts went with them (2026-10-07).
  $('aiList').innerHTML = profiles.length ? html`${profiles.map((p, i) => p.mine === false ? html`
    <div class="pair" style="flex-wrap:wrap;gap:6px">
      <b>${p.defaultSource ? '⭐ ' : ''}${p.name}</b>
      <span class="chip">${vendorChip(p)}</span>
      <span class="sub">shared by the server owner — usable for your agents, managed by them${p.defaultSource ? '; the default for new agents' : ''}</span>
      <div id="aiUsage-${p.id}" style="display:contents">${sourceUsagePanel(p)}</div>${sourceSpendBox(p)}
    </div>` : html`
    <div class="pair" style="flex-wrap:wrap;gap:8px;align-items:flex-start">
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;width:100%">
        ${aiMoveBtns(p, i)}
        <b>${p.defaultSource ? '⭐ ' : ''}${p.name}</b>
        <span class="chip">${vendorChip(p)}</span>
        ${p.vendor === 'anthropic' && (p.credential === 'api-key' || p.credential === 'setup-token') ? html`
        <label class="sub" style="display:flex;align-items:center;gap:4px;margin-left:auto"
               title="Hatchabot's small background calls (like picking icons) use this source.">
          <input type="checkbox" ${p.mgmtLlm ? html`checked` : ''} ${onAction('change', 'setMgmtLlmSource', [`${p.id}`, { $: 'checked' }])}> 🛠 Helper calls
        </label>` : ''}
        <label class="sub" style="display:flex;align-items:center;gap:4px;${p.vendor === 'anthropic' && (p.credential === 'api-key' || p.credential === 'setup-token') ? '' : 'margin-left:auto'}"
               title="Let every account on this server use this source for their agents — they spend on it, their agents hold the key, and you see how much they use it">
          <input type="checkbox" ${p.shared ? html`checked` : ''} ${onAction('change', 'shareAiProfile', [`${p.id}`, { $: 'checked' }, (p.kind === 'subscription' && p.credential === 'machine-login')])}> Shared
        </label>
        ${myAccount.hostOwner === false ? '' : html`<label class="sub" style="display:flex;align-items:center;gap:4px"
               title="Preselect this source whenever anyone on this server creates or imports an agent (one source can hold this). Other accounts only see it if it's also Shared.">
          <input type="checkbox" ${p.defaultSource ? html`checked` : ''} ${onAction('change', 'setDefaultSource', [`${p.id}`, { $: 'checked' }, (!!p.shared)])}> ⭐ Default
        </label>`}
      </div>
      ${sourceUsage(p)}
      <div id="aiUsage-${p.id}" style="display:contents">${sourceUsagePanel(p)}</div>${sourceSpendBox(p)}
      ${p.credential === 'machine-login' || p.vendor === 'local' ? '' : html`
      <details class="su" style="width:100%">
        <summary><b>🔑 Credential</b> <span class="sub">— reveal only to copy this source to another Hatchabot machine</span></summary>
        <div class="sub" style="margin:6px 0">Anyone holding it can spend this plan. Accounts you share this with can use it for their agents. Their agents hold it, so someone determined can read it from their own agent. Share only with people you'd trust with the key; to take it back, un-share, move their agents, and replace the token.</div>
        <div style="display:flex;gap:8px;align-items:center">
          <button ${onAction('click', 'revealSourceCredential', [`${p.id}`, { $: 'el' }])}>Show</button>
          <code id="cred-${p.id}" class="invite-link" style="display:none;flex:1;min-width:0;word-break:break-all"></code>
        </div>
      </details>`}
      <div style="display:flex;flex-wrap:wrap;align-items:center;gap:10px;width:100%">
        <label class="sub" style="min-width:104px">Default model</label>
        ${defaultModelControl(p)}
      </div>
      ${(staleModels[p.id] ?? []).includes(p.model) ? html`<div class="sub" style="width:100%;color:var(--bad)">
        ⚠ <b>${p.model}</b> isn't served by this source's runtime — agents on it will fail when a
        conversation fills up (compaction can't resolve the model). Pick another default above and Save.</div>` : ''}
      <div style="display:flex;flex-wrap:wrap;gap:10px;width:100%">
        <label class="sub" style="min-width:104px;padding-top:5px">Also switchable</label>
        <div id="aiExtras-${p.id}" style="flex:1;display:flex;flex-wrap:wrap;gap:6px;align-items:center;min-height:30px"></div>
        <input type="hidden" id="aiModels-${p.id}" value="${(p.models ?? []).filter(m => m !== p.model).join(',')}">
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;width:100%;justify-content:flex-end">
        <button ${onAction('click', 'syncModels', [`${p.id}`, `${p.name ?? ''}`])} title="Reconcile this source's switchable models with what its runtime serves now — adds new models, drops ones no longer served">⟳ Sync models</button>
        ${(() => {
          const movable = agents.filter(a => (a.role ? a.role === 'owner' : true) && a.aiProfileId !== p.id).length;
          return movable
            ? html`<button ${onAction('click', 'moveAgentsToSource', [`${p.id}`, `${p.name ?? ''}`])} title="Switch ${movable} of your agents onto this AI source">Move agents here…</button>`
            : html`<button disabled title="Every one of your agents already uses this source">Move agents here…</button>`;
        })()}
        ${myAccount.hostOwner && p.mine !== false ? html`<button ${onAction('click', 'openMigrate', [`${p.id}`, `${p.name ?? ''}`])} title="Host-owner action: move EVERY agent on this source — other accounts' included — onto a shared source, so this one can be deleted">↪ Migrate all off…</button>` : ''}
        <button class="primary" ${onAction('click', 'saveAiProfile', [`${p.id}`])}>Save</button>
        <button class="danger" ${onAction('click', 'delAiProfile', [`${p.id}`, `${p.name ?? ''}`])} title="${(p.inUse?.mine || 0) + (p.inUse?.others || 0) ? `In use by ${p.inUse.mine} of your agents${p.inUse.others ? ' and ' + p.inUse.others + ' on other accounts' : ''} — move them first` : 'Remove this AI source'}">Delete</button>
      </div>
      <div class="sub" id="aiRowErr-${p.id}" style="width:100%;color:var(--bad);text-align:right"></div>
    </div>`)}` : '<div class="sub">No AI sources yet.</div>';
  // Populate the switchable-model bubbles for each owned profile.
  aiRowsDrawn = {};
  profiles.filter(p => p.mine !== false).forEach(p => {
    renderExtras(p.id);
    const model = $(`aiModel-${p.id}`), models = $(`aiModels-${p.id}`), edit = edits[p.id];
    // `list`: the server's whole list as drawn, which the row's edit is made on (Apply and Save send it, HB-1713, HB-1763).
    aiRowsDrawn[p.id] = { model: model.value, models: models.value, list: [...(p.models ?? [])] };
    if (!edit) return;
    if (edit.model !== undefined) {
      if (model.tagName === 'SELECT' && ![...model.options].some(o => o.value === edit.model)) model.add(new Option(edit.model, edit.model));
      model.value = edit.model;
    }
    if (edit.models !== undefined) models.value = [...new Set([...aiExtrasOf(models.value).filter(m => !edit.models.remove.includes(m)), ...edit.models.add])].join(',');
    renderExtras(p.id);
  });
  aiChartsAt = Date.now();
  void loadSpendCharts($('aiList'));
}
/**
 * A source's costs (Chris, 2026-10-07): the same chart as Usage — what it went
 * on, by model, by agent, and over time — for the agents on this source now.
 * Folded state is remembered per source; a folded chart is not loaded.
 */
function sourceSpendBox(p) {
  if (p.vendor === 'local') return ''; // a local model server costs nothing per token
  let folded = false; try { folded = localStorage.getItem(`hb-src-spend-folded:${p.id}`) === '1'; } catch {}
  return html`<details class="su srcspend" style="width:100%"${folded ? '' : html` open`} ${onAction('toggle', 'sourceSpendToggle', [{ $: 'el' }, `${p.id ?? ''}`])}>
    <summary><b>💲 Costs</b> <span class="sub">— at API prices, for the agents on this source now</span></summary>
    <div class="spendchart" data-source="${p.id}"${folded ? html` data-lazy="1"` : ''} style="margin-top:8px"><div class="sub">Loading…</div></div></details>`;
}
function sourceSpendToggle(det, id) {
  try { localStorage.setItem(`hb-src-spend-folded:${id}`, det.open ? '0' : '1'); } catch {}
  const box = det.querySelector('.spendchart');
  if (det.open && box) { delete box.dataset.lazy; void loadSpendChart(box); }
}

// The "also switchable" set: removable bubbles + an "add" dropdown of what's
// left, so nobody hand-types a model id. Backed by the hidden aiModels input
// (kept comma-joined for Save). Model ids ride in data-attributes / option
// values and are read via event delegation — never interpolated into an
// inline handler, so escaping can't break the click.
function renderExtras(id) {
  const box = $(`aiExtras-${id}`);
  if (!box) return;
  const field = $(`aiModels-${id}`);
  const dfltEl = $(`aiModel-${id}`);
  const dflt = dfltEl ? dfltEl.value.trim() : '';
  const avail = Array.isArray(availableModels[id]) ? availableModels[id] : [];
  // Extras never include the default (it's already the default).
  const chosen = field.value.split(',').map(s => s.trim()).filter(Boolean).filter(m => m !== dflt).sort(byModelName);
  field.value = chosen.join(',');

  const tags = chosen.map(m =>
    html`<span style="display:inline-flex;align-items:center;gap:4px;border:1px solid var(--line);border-radius:14px;padding:3px 4px 3px 11px;font-size:12px">
      ${m}
      <button type="button" data-remove="${m}" aria-label="Remove ${m}"
        style="border:none;background:none;cursor:pointer;color:var(--dim);font-size:16px;line-height:1;padding:0 3px">×</button>
    </span>`);

  // By the model, not its spelling: a dated id of a model already here is the same model (HB-0669), and on a local
  // source a name with no tag is its `:latest`, as the default-model list has it (sameOllamaModel, HB-1423): llama3:latest
  // was offered beside a default of llama3 (HB-1526).
  const local = profiles.find(x => x.id === id)?.vendor === 'local';
  const keyOf = (m) => (local ? ollamaTagged(m) : modelKeyOf(m));
  const taken = new Set([dflt, ...chosen].map(keyOf));
  const opts = avail.filter((m, i) => !taken.has(keyOf(m)) && (!local || avail.findIndex(x => keyOf(x) === keyOf(m)) === i)).sort(byModelName);
  const ctrlStyle = 'font-size:12px;padding:4px 7px;border:1px solid var(--line);border-radius:8px;background:var(--panel-2);color:var(--text)';
  let adder;
  if (1 + chosen.length >= MAX_SOURCE_MODELS) {
    adder = html`<span class="sub" data-list-full>The list is full: a source holds ${MAX_SOURCE_MODELS} models, its default among them. Remove one to add another.</span>`;
  } else if (opts.length) {
    adder = html`<select data-add aria-label="Add a switchable model" style="${ctrlStyle}">
      <option value="" disabled selected>＋ Add a model…</option>
      ${opts.map(m => html`<option value="${m}">${m}</option>`)}
    </select>`;
  } else if (avail.length) {
    adder = availableSource[id] === 'curated'
      ? html`<span class="sub">Showing common models only — no agent runs on this source yet, so its full
          catalogue can't be read. Start an agent here (or <b>⟳ Sync</b> once one is running) to discover the rest.</span>`
      : html`<span class="sub">all models added</span>`;
  } else {
    // No list available (server unreachable / no key) — let them type as a fallback.
    adder = html`<input data-add-text placeholder="type a model id, then Enter" style="${ctrlStyle};min-width:180px">`;
  }
  box.innerHTML = html`${tags}${adder}${chosen.length || opts.length ? '' : html` <span class="sub">none — add one to let agents /model-switch</span>`}`;

  if (!box._wired) {
    const setExtras = (list) => { field.value = [...new Set(list)].filter(m => m !== ($(`aiModel-${id}`)?.value.trim())).join(','); renderExtras(id); };
    box.addEventListener('change', (e) => {
      if (e.target.hasAttribute('data-add') && e.target.value) { setExtras([...chosenNow(id), e.target.value]); }
    });
    box.addEventListener('click', (e) => {
      const rm = e.target.closest('[data-remove]');
      if (rm) setExtras(chosenNow(id).filter(m => m !== rm.getAttribute('data-remove')));
    });
    box.addEventListener('keydown', (e) => {
      if (e.target.hasAttribute('data-add-text') && e.key === 'Enter') {
        e.preventDefault(); const v = e.target.value.trim(); if (v) setExtras([...chosenNow(id), v]);
      }
    });
    box._wired = true;
  }
}
function chosenNow(id) {
  return $(`aiModels-${id}`).value.split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * An error from a source's own controls, on its own row (with reading time in a
 * toast: the row can be tall). #aiErr is the Add-a-source drawer's, and a closed
 * drawer shows nothing (HB-0442).
 */
function aiRowSay(id, msg) {
  const el = $(`aiRowErr-${id}`);
  if (el) el.textContent = msg;
  toast(msg, 12000);
}
async function setMgmtLlmSource(id, on) {
  try {
    await api(`/v1/ai-profiles/${id}`, { method: 'PATCH', body: { mgmtLlm: on } });
    if (!await readProfiles()) return;
    renderAiList();
    toast(on ? 'Background helper calls (like picking icons) now use this source.' : 'Cleared — helper calls fall back to the automatic pick.');
  } catch (e) { toast(e.message); renderAiList(); }
}

/**
 * Show, then Copy — the same two presses as a bot token, so revealing a secret
 * works one way everywhere. Copying goes through copyText, which also works on
 * a plain-http page where the clipboard API does not exist.
 */
async function revealSourceCredential(id, btn) {
  const out = $('cred-' + id);
  const request = openingRequest($('aiDlg'), out);
  if (out.style.display !== 'none' && out.textContent) {
    const copied = await request.copy(out.textContent);
    if (request.ok()) toast(copied
      ? 'Copied — add it on the other machine as a ' + (btn.dataset.kind === 'setup-token' ? 'setup-token' : 'API key') + ' source.'
      : 'Select it and copy by hand.');
    return;
  }
  await request.busy(btn, async () => {
    try {
      const r = await api(`/v1/ai-profiles/${id}/credential`, { requestSession: request, identifyOwner: true });
      if (!request.ok() || !out.isConnected) return;
      request.secret(out, () => {
        out.textContent = '';
        out.style.display = 'none';
        btn.textContent = 'Show';
      });
      out.textContent = r.credential;
      out.style.display = '';
      btn.dataset.kind = r.kind;
      btn.textContent = 'Copy';
    } catch (e) { if (request.ok()) toast(e.message, 9000); }
  });
}

/**
 * ▲▼ on a source. The order is the one every list of sources shows — the
 * create form, an agent's AI tab, a class — so a local model that is seldom
 * the right answer can sit at the bottom instead of being offered first.
 */
const aiMoveBtns = (p, i) => p.mine === false ? '' : html`<span class="ord">
    <button class="ordbtn" title="Move up" ${i === 0 ? html`disabled` : ''} ${onAction('click', 'moveAiProfile', [`${p.id}`, "up"])} aria-label="Move ${p.name} up">▲</button>
    <button class="ordbtn" title="Move down" ${i === profiles.length - 1 ? html`disabled` : ''} ${onAction('click', 'moveAiProfile', [`${p.id}`, "down"])} aria-label="Move ${p.name} down">▼</button></span>`;

async function moveAiProfile(id, dir) {
  try {
    await api(`/v1/ai-profiles/${id}/move`, { method: 'POST', body: { dir } });
    if (!await readProfiles()) return;
    renderAiList();
  } catch (e) { toast(e.message); }
}

async function setDefaultSource(id, on, isShared) {
  if (on && !isShared && !await askConfirm(
    "This source isn't Shared, so other accounts can't see it — the default " +
    "will only apply to YOUR new agents.\n\nFor a household-wide default, turn " +
    "on Shared too. Set it as default anyway?"
  )) { renderAiList(); return; }
  try {
    await api(`/v1/ai-profiles/${id}`, { method: 'PATCH', body: { defaultSource: on } });
    if (!await readProfiles()) return;
    renderAiList();
    toast(on ? 'New agents now preselect this source.' : 'Default cleared — new agents preselect nothing special.');
  } catch (e) { toast(e.message); renderAiList(); }
}

async function shareAiProfile(id, shared, isMachineLogin) {
  // A machine-login subscription is not "shared spend" — it hands the actual
  // Claude login on this box to another account's agent, which they control
  // and can drive over Telegram to read the credential. Make that explicit
  // before turning it on; anything else shares only a key or a local server.
  if (shared && isMachineLogin && !await askConfirm(
    "This source is THIS MACHINE'S Claude login.\n\n" +
    "Sharing it lets other accounts' agents sign in as you — and an agent its " +
    "owner controls could read your login and use it beyond this app. Only do " +
    "this for people you'd hand your password to.\n\n" +
    "Prefer: give them a `claude setup-token` of their own, or share an API-key " +
    "or local-model source instead.\n\nShare your machine login anyway?"
  )) { renderAiList(); return; }   // revert the checkbox
  try {
    await api(`/v1/ai-profiles/${id}`, { method: 'PATCH', body: { shared } });
    toast(shared ? 'Shared with everyone on this server' : 'No longer shared — existing agents keep it until switched');
    await refresh(true); renderAiList();
  } catch (e) { renderAiList(); aiRowSay(id, e.message); }
}

/** ⟳ Sync models: reconcile this source's switchable list with what its
 *  runtime serves now — add newly served models, drop ones no longer served.
 *  Mirrors the dialog-open auto-clean's caution: models are only DROPPED on a
 *  confident live answer (source:'runtime'), never on the offline curated
 *  fallback or an unreachable model server; additions are always safe. The
 *  default model is never changed here — if it's stale, the existing warning
 *  under the picker says so and the owner picks a new one deliberately. */
async function syncModels(id, name) {
  const p = (profiles ?? []).find(x => x.id === id);
  if (!p) return;
  let r;
  try { r = await api(`/v1/ai-profiles/${id}/available-models`); }
  catch (e) { toast(e.message); return; }
  const served = r.models ?? [];
  if (!served.length) { toast(r.error || `Couldn't get a model list for ${name} — nothing changed.`); return; }
  availableModels[id] = served; availableSource[id] = r.source; staleModels[id] = r.stale ?? [];

  const listed = [p.model, ...(p.models ?? [])].filter(Boolean);
  const confident = r.source === 'runtime' || p.vendor === 'local' || p.vendor === 'google';
  // A runtime's answer offers one id per model (HB-0669): what it does not serve is
  // what it calls stale, not a dated id it folded into the undated one.
  const unserved = m => (r.source === 'runtime' ? (r.stale ?? []).includes(m) : !served.includes(m));
  const drops = confident ? listed.filter(m => m !== p.model && unserved(m)) : [];
  const kept = listed.filter(m => !drops.includes(m));
  const keptKeys = new Set(kept.map(modelKeyOf));
  const adds = served.filter(m => !keptKeys.has(modelKeyOf(m)));
  // Within the cap, or the save is refused: the rest are named, for the owner to choose.
  const room = Math.max(0, MAX_SOURCE_MODELS - new Set(kept).size);
  const leftOut = adds.splice(room);
  const fullNote = leftOut.length ? `${leftOut.length} not added, the list is full (a source holds ${MAX_SOURCE_MODELS} models): ${leftOut.join(', ')}` : '';
  if (!adds.length && !drops.length) {
    if (fullNote) toast(`${name}: ${fullNote}`, 9000);
    else toast(`${name} is already in sync${r.source === 'curated' ? ' with the curated list (no live agent to ask yet)' : ''}.`);
    renderAiList();
    return;
  }
  const next = [...new Set([p.model, ...kept, ...adds])].filter(Boolean);
  try {
    // With the list it was worked out from, as Save's is: a model another window added or took
    // off since the page read it stays so (HB-1763 review 1). Before, it wrote its list back whole.
    await api(`/v1/ai-profiles/${id}`, { method: 'PATCH', body: { models: next, modelsWas: p.models ?? [] } });
    const bits = [];
    if (adds.length) bits.push(`added ${adds.join(', ')}`);
    if (drops.length) bits.push(`dropped ${drops.join(', ')}`);
    if (fullNote) bits.push(fullNote);
    toast(`${name}: ${bits.join(' · ')}${r.source === 'curated' ? ' (from the curated list — no live agent to ask yet)' : ''}`, 8000);
    if (!await readProfiles().catch(() => undefined)) return;
    renderAiList();
  } catch (e) {
    // Refused as a conflict (409: merged with what another window added since, the list would hold
    // more than a source does): the server's list read again and drawn, so the next Sync works from
    // it, as Save's does (HB-1763 review 2). Before, each press sent the same stale list again.
    if (e.status === 409) { try { await refresh(true); renderAiList(); } catch { /* the list as it was */ } }
    toast(e.message);
  }
}

async function saveAiProfile(id) {
  const model = $(`aiModel-${id}`).value.trim();
  if (!model) { aiRowSay(id, 'Default model is required.'); return; }
  $(`aiRowErr-${id}`).textContent = '';
  const extra = $(`aiModels-${id}`).value.split(',').map(s => s.trim()).filter(Boolean);
  const p = (profiles ?? []).find(x => x.id === id);
  // A default-model change on a cloud source that has agents → let the owner
  // choose who adopts it (and hold the rest), rather than silently queueing
  // every follower. Menu-only edits, local sources, and unused sources save flat.
  const onProfile = (agents ?? []).filter(a => a.aiProfileId === id && (a.role === undefined || a.role === 'owner'));
  if (p && model !== p.model && p.vendor !== 'local' && onProfile.length) {
    openApplyModel(id, model, extra, onProfile, p.name, aiRowsDrawn[id]?.list ?? p.models ?? []);
    return;
  }
  // The list the edit was made on goes with it, as the Apply dialog's does: a model another window
  // added to the list or took off it since stays so (HB-1763). Before, Save wrote its list back whole.
  // So does the default as the row was drawn: unchanged here while another window applied another,
  // the server keeps that one and its followers on it (HB-1776). Before, Save put the drawn one back.
  const drawn = aiRowsDrawn[id];
  const was = drawn?.list;
  try {
    await api(`/v1/ai-profiles/${id}`, { method: 'PATCH', body: { model, models: [model, ...extra], ...(was ? { modelsWas: was } : {}), ...(drawn?.model ? { modelWas: drawn.model } : {}) } });
    toast(p?.vendor === 'local' && onProfile.length ? 'Saved — Rebuild agents to apply' : 'Saved');
    delete aiRowsDrawn[id]; // saved: no longer an edit, so the redraw shows what the server holds
    await refresh(true); renderAiList();
  } catch (e) {
    // Refused as a conflict (409: merged with what another window added since, the list would hold
    // more than a source does): redrawn on the server's list as it is, the edit kept on it, so the
    // models to take off are in sight, and Save again sends that list (HB-1763 review 1).
    if (e.status === 409) { try { await refresh(true); renderAiList(); } catch { /* the row as it was */ } }
    aiRowSay(id, e.message);
  }
}

async function addAiProfile() {
  const kind = $('aiKind').value;
  const name = $('aiName').value.trim();
  const sel = $('aiModelSelect');
  const model = (sel.style.display !== 'none' && sel.value && sel.value !== '__other')
    ? sel.value
    : $('aiModel').value.trim();
  if (!name || !model) { $('aiErr').textContent = 'Name and default model are required.'; return; }
  const extra = $('aiModelsAdd').value.split(/[\s,]+/).filter(Boolean); // commas or spaces between them
  const body = { kind, name, model, models: extra.length ? [model, ...extra] : undefined };
  if (kind === 'local') {
    body.baseUrl = $('aiBaseUrl').value.trim() || undefined;
  }
  else if (kind === 'subscription') {
    body.vendor = 'anthropic';
    body.oauthToken = $('aiToken').value.trim() || undefined;
  }
  else {
    body.vendor = $('aiVendor').value;
    body.apiKey = $('aiKey').value.trim();
    if (!body.apiKey) { $('aiErr').textContent = 'API key is required.'; return; }
  }
  await withBusy($('aiAddBtn'), async () => {
    try {
      await api('/v1/ai-profiles', { method: 'POST', body });
      $('aiName').value = ''; $('aiModel').value = ''; $('aiModelsAdd').value = ''; $('aiKey').value = ''; $('aiToken').value = '';
      toast('AI source added');
      await refresh(true); renderAiList();
    } catch (e) { $('aiErr').textContent = e.message; }
  });
}

let applyModelState = null;
/**
 * `was`: the source's list the edit was made on. Sent with the dialog, so a
 * model another window adds to or takes off the list while it is open stays
 * so; before, the list as the server read it when the dialog was sent was
 * the baseline, and the older dialog wrote over that edit (HB-1713).
 */
function openApplyModel(profileId, model, extras, onProfile, sourceName, was) {
  applyModelState = { profileId, model, extras, was };
  $('applyModelName').textContent = model;
  $('applyModelSource').textContent = sourceName || 'this source';
  $('applyModelErr').textContent = '';
  $('applyModelList').innerHTML = onProfile.length ? html`${onProfile.map(a => {
    const hasOwn = !!a.modelOverride;      // it picked its own model — protect it
    const now = a.model || a.modelOverride || '';
    return html`<label class="pair" style="padding:5px 0;cursor:pointer;align-items:center;gap:8px;margin:0">
      <input type="checkbox" class="applyModelCb" data-id="${a.id}" ${hasOwn ? '' : html`checked`} ${onAction('change', 'refreshApplyCount')} style="width:auto;flex:none">
      <span class="grow"><b>${a.name}</b>
        <span class="sub">${hasOwn
          ? `· its own: ${now} — keep unless ticked`
          : (now && now !== model ? `· ${now} → ${model}` : `· ${now}`)}${a.state === 'ARCHIVED' ? html` · <span style="color:var(--warn)">archived — applies on restore</span>` : ''}</span></span>
    </label>`;
  })}` : '<div class="sub">No agents use this source yet.</div>';
  refreshApplyCount();
  $('applyModelDlg').showModal();
}
function toggleApplyAll(on) {
  document.querySelectorAll('.applyModelCb').forEach(cb => { cb.checked = on; });
  refreshApplyCount();
}
function refreshApplyCount() {
  const cbs = [...document.querySelectorAll('.applyModelCb')];
  const n = cbs.filter(cb => cb.checked).length;
  $('applyModelCount').textContent = `${n} of ${cbs.length} selected`;
  $('applyModelAll').checked = n > 0 && n === cbs.length;
  // None ticked is a real choice: the default changes for new agents only,
  // and every existing agent keeps the model it runs today.
  $('applyModelBtn').disabled = false;
  $('applyModelBtn').textContent = n ? `Save, and switch ${n}` : 'Save for new agents only';
}
async function applyModelToSelected() {
  if (!applyModelState) { toast('Reopen this dialog and try again.'); return; }
  const apply = [...document.querySelectorAll('.applyModelCb')].filter(cb => cb.checked).map(cb => cb.dataset.id);
  const { profileId, model, extras, was } = applyModelState;
  await withBusy($('applyModelBtn'), async () => {
    try {
      // Live: the model applies to running agents on the next message — no
      // rebuild. Stopped/archived switched agents follow the new default when
      // they next start.
      const r = await api(`/v1/ai-profiles/${profileId}/apply-default-model`, {
        method: 'POST', body: { model, models: [model, ...extras], ...(was ? { modelsWas: was } : {}), apply },
      });
      const bits = [];
      if (r.live) bits.push(`${r.live} switched live`);
      if (r.staged) bits.push(`${r.staged} stopped agent${r.staged > 1 ? 's' : ''} updated for next start`);
      const later = (r.applied || 0) - (r.live || 0) - (r.staged || 0) - (r.volumeGone || 0);
      if (later > 0) bits.push(`${later} apply on next rebuild`);
      // Not "next rebuild": a rebuild would make a fresh, empty volume (HB-0373).
      if (r.volumeGone) bits.push(`${r.volumeGone} not changed: ${r.volumeGone > 1 ? 'their volumes are' : 'its volume is'} gone (see its page before you rebuild)`);
      if (r.held) bits.push(`${r.held} kept on their own model`);
      // A class that set another model comes off, as the bulk source switch says (faApply).
      if (r.classDetached) bits.push(`${r.classDetached} detached from a class`);
      if (r.classDetachPending) bits.push(`${r.classDetachPending} may leave a class once the class change under way is done`);
      for (const agent of r.notSwitched || []) bits.push(`not switched: ${agent.name} (${agent.reason})`);
      // Other accounts' agents that follow this shared source, held: a count, never names (HB-0245);
      // too old for the new default, on it only since the last round of checks, never checked (HB-1342),
      // or their runtime changed while it was checked (HB-1763).
      const oHeld = r.othersHeld || 0, oLate = Math.min(r.othersUnchecked || 0, oHeld);
      const oRe = Math.min(r.othersRechecked || 0, oHeld - oLate), oOld = oHeld - oLate - oRe;
      const pl = oHeld > 1;
      // Each kind: its count, its words among others, and its words when it is the only kind.
      const oKinds = [
        [oOld, `with a runtime too old for ${model} on a Claude plan`, `${pl ? 'their runtimes are' : 'its runtime is'} too old for ${model} on a Claude plan`],
        [oLate, 'moved onto this source while this applied, too late to be checked', `${pl ? 'they' : 'it'} moved onto this source while this applied, too late to be checked`],
        [oRe, `whose runtime changed while ${model} was being checked`, `${pl ? 'their runtimes' : 'its runtime'} changed while ${model} was being checked`],
      ].filter(([n]) => n > 0);
      const oWhy = oKinds.length === 1 ? oKinds[0][2] : oKinds.map(([n, among]) => `${n} ${among}`).join(', ');
      const others = oHeld ? ` ${oHeld} agent${oHeld > 1 ? 's' : ''} of other accounts that follow this source ${oHeld > 1 ? 'were' : 'was'} kept on ${oHeld > 1 ? 'their' : 'its'} model: ${oWhy}.` : '';
      const kept = keptLimitsList(r);
      toast((apply.length || r.notSwitched?.length
        ? `Default is now ${model}${bits.length ? ' — ' + bits.join(', ') : ''}.`
        : `Default is now ${model} for new agents. Existing agents keep their models.`) + others + (kept.length ? ' ' + kept.join(' ') : ''), others || kept.length ? 12000 : 7000);
      $('applyModelDlg').close();
      delete aiRowsDrawn[profileId]; // saved: no longer an edit
      await refresh(true); renderAiList();
    } catch (e) { $('applyModelErr').textContent = e.message; }
  });
}

let moveSourceState = null;
/**
 * Switch a batch of agents onto one AI source — checkbox list, no typing.
 * Mirrors the apply-model dialog. Only offers agents not already on the source.
 */
/** Words for the agents a recovery asked for did not reach: not rebuilt now (down, archived, its rebuild refused), and their next start is a plain rebuild (HB-0411). */
// An agent that left its class whose container kept the class's memory
// limits, worded here from the parts the server sends beside its sentence
// (limitsKept: { name, why }, one or a list), not parsed back out of it.
const leftClassKeptLimits = (k, name) => `${name || (k && k.name) || 'It'} left its class, but its container kept its old memory limits (${(k && k.why) || 'not applied'}); a rebuild applies them.`;
const keptLimitsList = (r) => (Array.isArray(r.limitsKept) ? r.limitsKept : []).map(k => leftClassKeptLimits(k));
const notRecoveredNote = (n) => `${n} not recovered: once ${n === 1 ? 'it is' : 'they are'} up on this source, press Recover context on ${n === 1 ? 'its' : 'their'} Personality tab`;
/** The same for Migrate all: the button is the agent's owner's alone, so another account's agents are theirs to press it on. */
const notRecoveredOthersNote = (n) => `${n === 1 ? '1 on another account' : `${n} on other accounts`} not recovered: only ${n === 1 ? 'its owner' : 'each one\'s owner'} can press Recover context, once it is up, so let them know`;
function moveAgentsToSource(profileId, profileName, keepChoices = false) {
  // Defaults for the person's own open; the reopen after a skip keeps what they chose.
  if (!keepChoices) {
    $('moveSourceRecover').checked = true;
    $('moveSourceCheckpoint').checked = false; // off by default: a checkpoint needs the OLD source to answer, which is exactly what's often dead when you're moving
  }
  const candidates = agents.filter(a => (a.role ? a.role === 'owner' : true) && a.aiProfileId !== profileId);
  if (!candidates.length) {
    toast('Every one of your agents already uses this source.');
    if (keepChoices && $('moveSourceDlg').open) $('moveSourceDlg').close(); // drawn again with nobody left: nothing to show
    return;
  }
  // Drawn again, it is the same open: a move running from it still answers to it.
  if (!keepChoices || moveSourceState?.profileId !== profileId) moveSourceState = { profileId };
  $('moveSourceName').textContent = profileName;
  if (!keepChoices) $('moveSourceErr').textContent = ''; // drawn again behind a move: what this open said still stands
  $('moveSourceList').innerHTML = html`${candidates.map(a => {
    const src = profiles.find(p => p.id === a.aiProfileId);
    // Archived agents stay selectable — you must be able to move them off a
    // source to retire it — but they don't rebuild now; the switch applies when
    // they're unarchived. Label them so that isn't a surprise.
    const archived = a.state === 'ARCHIVED'
      ? html` · <span style="color:var(--warn)">archived — applies when unarchived</span>` : '';
    return html`<label class="pair" style="padding:5px 0;cursor:pointer;align-items:center;gap:8px;margin:0">
      <input type="checkbox" class="moveSourceCb" data-id="${a.id}" data-src="${a.aiProfileId}" ${onAction('change', 'refreshMoveCount')} style="width:auto;flex:none">
      <span class="grow"><b>${a.name}</b>
        <span class="sub">· now on ${src ? src.name : 'another source'}${archived}</span></span>
    </label>`;
  })}`;
  // "Select all using source X" — pick a source and tick every candidate on it.
  const srcIds = [...new Set(candidates.map(a => a.aiProfileId))];
  $('moveSourceFilter').innerHTML = html`<option value="">Select all on source…</option>${
    srcIds.map(id => {
      const p = profiles.find(x => x.id === id);
      const n = candidates.filter(a => a.aiProfileId === id).length;
      return html`<option value="${id}">${p ? p.name : 'another source'} (${n})</option>`;
    })}`;
  refreshMoveCount();
  if (!$('moveSourceDlg').open) $('moveSourceDlg').showModal();
}
function toggleMoveAll(on) {
  document.querySelectorAll('.moveSourceCb').forEach(cb => { cb.checked = on; });
  refreshMoveCount();
}
function selectMoveBySource(profileId) {
  if (!profileId) return;
  // Additive: tick every listed agent currently on the chosen source (leaves
  // any you'd already ticked). Reset the dropdown so it reads as an action.
  document.querySelectorAll('.moveSourceCb').forEach(cb => { if (cb.dataset.src === profileId) cb.checked = true; });
  $('moveSourceFilter').value = '';
  refreshMoveCount();
}
function refreshMoveCount() {
  const cbs = [...document.querySelectorAll('.moveSourceCb')];
  const n = cbs.filter(cb => cb.checked).length;
  $('moveSourceCount').textContent = `${n} of ${cbs.length} selected`;
  $('moveSourceAll').checked = n > 0 && n === cbs.length;
  $('moveSourceBtn').disabled = n === 0;
  $('moveSourceBtn').textContent = n ? `Switch & rebuild ${n}` : 'Switch & rebuild';
}

/** A move behind a dialog reopened meanwhile has changed who can move: its list follows, and what is ticked stays ticked. */
function moveSourceRedraw() {
  if (!$('moveSourceDlg').open || !moveSourceState) return;
  const ticked = [...document.querySelectorAll('.moveSourceCb')].filter(cb => cb.checked).map(cb => cb.dataset.id);
  moveAgentsToSource(moveSourceState.profileId, $('moveSourceName').textContent, true);
  document.querySelectorAll('.moveSourceCb').forEach(cb => { cb.checked = ticked.includes(cb.dataset.id); });
  refreshMoveCount();
}
async function moveAgentsApply(rebuild) {
  const state = moveSourceState;
  if (!state) { toast('Reopen this dialog and try again.'); return; }
  const apply = [...document.querySelectorAll('.moveSourceCb')].filter(cb => cb.checked).map(cb => cb.dataset.id);
  if (!apply.length) { toast('Tick at least one agent to move.'); return; }
  $('moveSourceBtn').disabled = true;
  try {
    const r = await api(`/v1/ai-profiles/${state.profileId}/adopt-agents`, {
      method: 'POST', body: { apply, rebuild, checkpoint: rebuild && $('moveSourceCheckpoint').checked, recoverAfter: rebuild && $('moveSourceRecover').checked },
    });
    const bits = [`${r.switched} switched`];
    if (r.rebuilding) bits.push(`rebuilding ${r.rebuilding} now`);
    if (r.atNextStart) bits.push(`${r.atNextStart} not running, so ${r.atNextStart === 1 ? 'it takes' : 'they take'} it at the next start`);
    if (r.notRecovered) bits.push(notRecoveredNote(r.notRecovered));
    if (!r.rebuilding && !r.atNextStart && r.switched) bits.push('rebuild to apply');
    for (const check of r.imageChecks || []) bits.push(`${check.name}: ${check.reason}`);
    bits.push(...keptLimitsList(r));
    const skipped = r.skipped ?? [];
    if (!skipped.length) {
      toast(bits.join(' — '), 12000);
      if (moveSourceState === state) $('moveSourceDlg').close();
      await refresh(true); renderAiList();
      moveSourceRedraw();
      return;
    }
    // Stays open, listing what is left, with every skip and its reason: toasts
    // overwrite each other, so only the last skip could ever be read (HB-0445).
    const said = `${bits.join(' — ')}. Skipped ${skipped.length}:\n${skipped.map(sk => `${sk.name}: ${sk.reason}`).join('\n')}`;
    await refresh(true); renderAiList();
    // Cancel pressed meanwhile stands (or it is open for another source now): told, not reopened.
    if (!$('moveSourceDlg').open || moveSourceState !== state) { toast(said); moveSourceRedraw(); return; }
    moveAgentsToSource(state.profileId, $('moveSourceName').textContent, true);
    $('moveSourceErr').textContent = said;
  } catch (e) {
    if ($('moveSourceDlg').open && moveSourceState === state) $('moveSourceErr').textContent = e.message; else toast(e.message); // open for another source now: not that one's error
  } finally { refreshMoveCount(); } // as the ticks say: none left after a reopen means off
}

async function delAiProfile(id, name) {
  const p = profiles.find(x => x.id === id);
  const rowErr = $(`aiRowErr-${id}`);
  const explain = (msg) => { if (rowErr) rowErr.textContent = msg; toast(msg, 12000); };
  // Refuse locally with the reason AT the button — the server would refuse too,
  // but its message used to land in #aiErr below the whole list (invisible).
  const mine = p?.inUse?.mine || 0, others = p?.inUse?.others || 0;
  if (mine + others) {
    const msg = `Can't delete "${name}" — still in use by ${mine ? mine + ' of your agent' + (mine === 1 ? '' : 's') : ''}${mine && others ? ' and ' : ''}${others ? others + ' agent' + (others === 1 ? '' : 's') + ' on other accounts' : ''}. Move them to another source first.`;
    explain(msg);
    if (others && myAccount.hostOwner && await askConfirm(`${msg}\n\nAs the host owner you can move every agent on it (other accounts' included) to a shared source, then delete it. Open that now?`)) openMigrate(id, name);
    else if (mine && !others && await askConfirm(`${msg}\n\nOpen "Move agents" to pick where they go?`)) { const t = profiles.find(x => x.id !== id && (x.mine !== false || x.shared)); if (t) moveAgentsToSource(t.id, t.name); }
    return;
  }
  if (!await askConfirm(`Remove AI source "${name}"?`, { yes: 'Remove', danger: true })) return;
  try {
    await api(`/v1/ai-profiles/${id}`, { method: 'DELETE' });
    toast('Removed');
    await refresh(true); renderAiList();
  } catch (e) {
    explain(e.message);
    if (myAccount.hostOwner && /other accounts/.test(e.message) && await askConfirm(`${e.message}\n\nAs the host owner you can move every agent on "${name}" (other accounts' included) to a shared source, then delete it. Open that now?`)) openMigrate(id, name);
  }
}
let migrateState = null;
function openMigrate(id, name) {
  migrateState = { id, name };
  $('migrateFrom').textContent = name;
  const targets = profiles.filter(p => p.id !== id && p.shared);
  $('migrateTo').innerHTML = targets.length
    ? html`${targets.map(p => html`<option value="${p.id}">${p.name}</option>`)}`
    : '<option value="">— no shared source to move them to; share one first —</option>';
  $('migrateBtn').disabled = !targets.length;
  $('migrateCheckpoint').checked = true; $('migrateRecover').checked = false;
  $('migrateErr').textContent = '';
  $('migrateAgents').textContent = 'Loading agents…';
  $('migrateDlg').showModal();
  // Show exactly who moves: every agent on this source, across accounts.
  api('/v1/agents?all=1').then(all => {
    const on = all.filter(a => a.aiProfileId === id);
    // Nothing to move: the button would fail on press, so it stays out.
    $('migrateBtn').disabled = !on.length || !$('migrateTo').options.length;
    $('migrateBtn').title = on.length ? '' : 'No agents are on this source.';
    $('migrateAgents').innerHTML = on.length
      ? html`<b>${on.length} agent${on.length === 1 ? '' : 's'}</b> will move:<br>${on.map((a, i) => html`${i ? html`<br>` : ''}• ${a.name} <span style="color:var(--dim)">(${a.state.toLowerCase()}${a.ownerId && a.ownerId !== myAccount.ownerId ? ', other account' : ''})</span>`)}`
      : 'No agents are on this source — nothing to migrate.';
  }).catch(() => { $('migrateAgents').textContent = ''; });
}
async function runMigrate() {
  const to = $('migrateTo').value;
  if (!to) { toast('Pick the AI source to move them to.'); return; }
  if (!migrateState) { toast('Reopen this dialog and try again.'); return; }
  const toName = (profiles.find(p => p.id === to) || {}).name || 'that source';
  if (!await askConfirm(`Move EVERY agent on "${migrateState.name}" to "${toName}" and rebuild the running ones?\n\nThis includes other accounts' agents; their chats restart on the new source (memory kept). Stopped and sleeping agents are not started: they take the new source when they next start.`)) return;
  await withBusy($('migrateBtn'), async () => {
    try {
      const r = await api(`/v1/ai-profiles/${migrateState.id}/migrate-agents`, { method: 'POST', body: {
        toProfileId: to, rebuild: true, checkpoint: $('migrateCheckpoint').checked, recoverAfter: $('migrateRecover').checked } });
      $('migrateDlg').close();
      const reports = [...(r.skipped || []), ...(r.imageChecks || [])].map(s => `${s.name}: ${s.reason}`);
      toast(`Moved ${r.switched} of ${r.agents} agent${r.agents === 1 ? '' : 's'} (${r.otherAccounts} other account${r.otherAccounts === 1 ? '' : 's'}) — rebuilding ${r.rebuilding}${r.atNextStart ? `; ${r.atNextStart} not running take it at their next start` : ''}${r.notRecovered > (r.notRecoveredOthers || 0) ? `; ${notRecoveredNote(r.notRecovered - (r.notRecoveredOthers || 0))}` : ''}${r.notRecoveredOthers ? `; ${notRecoveredOthersNote(r.notRecoveredOthers)}` : ''}. Delete "${migrateState.name}" once they're done.${reports.length ? ' ' + reports.join('; ') : ''}${keptLimitsList(r).map(k => ' ' + k).join('')}`, 12000);
      await refresh(true); renderAiList();
    } catch (e) { $('migrateErr').textContent = e.message; }
  });
}

registerPageHooks('sources', {
  fleetMetaRefresh() { void loadSourceUsage(); },
  accountFormsCleared() {
    forgetSourceRows();
    moveSourceState = null; applyModelState = null; migrateState = null;
  },
});

registerActions({
  addAiProfile, aiKindChanged, aiModelSelectChanged, applyModelToSelected, delAiProfile, moveAgentsApply,
  moveAgentsToSource, moveAiProfile, openMigrate, refreshApplyCount, refreshMoveCount, renderExtras,
  revealSourceCredential, runMigrate, saveAiProfile, selectMoveBySource, setDefaultSource,
  setMgmtLlmSource, shareAiProfile, sourceSpendToggle, syncModels, toggleApplyAll, toggleMoveAll,
  toggleReveal,
});
