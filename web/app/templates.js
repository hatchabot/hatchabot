// web/app/templates.js: the importer's setup-value form, importing and sending an agent, agents sent to you, sharing a template and downloading a copy, the template gallery and cloning, archiving an agent, the archived-agent inspector and restoring, master and child flows.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: archiveAgent, choiceStart, forgetAgentCopies, markArchiving, paramYes, restoreAgent, saveFromServer */

// ---- setup-value form (template parameters) — importer side ----------------
// One dialog, reused by file import and inbox accept. Returns a promise:
// {key: value} on Continue, null if the user backs out (Cancel or Esc).

let paramFormFields = [], paramFormResolve = null;

/**
 * A yes/no setup value read as the server reads it (template.ts
 * resolveParamValues): true, yes, 1 or on, in any case. A default of "yes"
 * showed unticked, and Continue sent "false" (audit #067).
 */
function paramYes(v) {
  return /^(true|yes|1|on)$/i.test(String(v ?? '').trim());
}
// The option a choice starts on (HB-0363): the one its value names, trimmed
// and whatever the case (an author's default "Formal" for "formal"), else the
// first option, as the browser showed before "(none)" came first; '' only for
// a blank value.
function choiceStart(options, v) {
  const want = String(v ?? '').trim();
  if (!want) return '';
  return options.find(o => o.trim() === want) ?? options.find(o => o.trim().toLowerCase() === want.toLowerCase()) ?? options[0] ?? '';
}
function collectParamValues(parameters, title, signal) {
  if (paramFormResolve) {
    toast('Finish or cancel the setup already open, then start this import or copy again.', 9000);
    return Promise.resolve(null);
  }
  paramFormFields = parameters;
  $('paramFormName').textContent = title || 'this agent';
  $('paramFormErr').textContent = '';
  $('paramFormBody').innerHTML = html`${parameters.map((p, i) => {
    const id = `pfv-${i}`;
    const star = p.required ? html` <span style="color:var(--warn)">*</span>` : '';
    const help = p.help ? html`<div class="sub" style="margin:-2px 0 4px">${p.help}</div>` : '';
    let input;
    if (p.target === 'env') {
      // A credential: masked entry, lands as an env var in the SecretStore —
      // write-only, never shown again, never inside the shared files.
      input = html`<input type="password" id="${id}" autocomplete="off"
        placeholder="stored as env var ${p.key.toUpperCase()} — write-only">`;
    } else if (p.target === 'datasource') {
      // A git URL: becomes this copy's own git data source (deploy key and
      // all), cloned on first build — managed under Settings → Data after.
      input = html`<input type="text" id="${id}" autocomplete="off" spellcheck="false"
        placeholder="git@github.com:owner/repo.git — becomes this copy's own data repo">`;
    } else if (p.type === 'longtext') {
      input = html`<textarea id="${id}" rows="3">${p.default ?? ''}</textarea>`;
    } else if (p.type === 'choice') {
      // An optional choice can be cleared with "(none)" (HB-0363), but starts,
      // as before, on its default or else its first option: left on a blank,
      // a click-through left {{key}} itself in the new agent's files.
      const pick = choiceStart(p.options ?? [], p.default ?? (p.options ?? [])[0]);
      input = html`<select id="${id}">${p.required ? '' : html`<option value=""${pick.trim() === '' ? ' selected' : ''}>(none)</option>`}${(p.options ?? []).map(o =>
        html`<option${pick === o ? ' selected' : ''}>${o}</option>`)}</select>`;
    } else if (p.type === 'multichoice') {
      const defaults = String(p.default ?? '').split(',').map(s => s.trim());
      input = html`<div id="${id}" style="display:flex;flex-wrap:wrap;gap:10px;margin-bottom:6px">${(p.options ?? []).map(o =>
        html`<label style="display:flex;gap:5px;align-items:center;font-weight:400;margin:0;width:auto;cursor:pointer">
          <input type="checkbox" data-opt="${o}"${defaults.includes(o) ? ' checked' : ''} style="width:auto;flex:none"> ${o}</label>`)}</div>`;
    } else if (p.type === 'boolean') {
      input = html`<label style="display:flex;gap:8px;align-items:center;font-weight:400;cursor:pointer">
        <input type="checkbox" id="${id}"${paramYes(p.default) ? ' checked' : ''} style="width:auto;flex:none"> Yes</label>`;
    } else {
      input = html`<input type="text" id="${id}" value="${p.default ?? ''}">`;
    }
    return html`<label>${p.label || p.key}${star}</label>${help}${input}`;
  })}`;
  return new Promise((resolve) => {
    const cancel = () => cancelParamForm();
    signal?.addEventListener('abort', cancel, { once: true });
    paramFormResolve = values => { signal?.removeEventListener('abort', cancel); resolve(values); };
    $('paramFormDlg').showModal();
  });
}
// Esc / Cancel counts as Cancel — the pending promise must settle. Chrome
// delivers a dialog's close event with the next animation frame, which can be
// well after close(): Esc (the cancel event) and the Cancel button settle it
// at once, and a close event that finds the dialog open again belongs to an
// earlier form (a second import right behind the first), not to this one.
function settleParamForm(values) { const r = paramFormResolve; paramFormResolve = null; if (r) r(values); }
$('paramFormDlg').addEventListener('cancel', () => settleParamForm(null));
$('paramFormDlg').addEventListener('close', () => { if (!$('paramFormDlg').open) settleParamForm(null); });
function cancelParamForm() { settleParamForm(null); $('paramFormDlg').close(); }
function submitParamForm() {
  const values = {};
  for (let i = 0; i < paramFormFields.length; i++) {
    const p = paramFormFields[i], el = $(`pfv-${i}`);
    if (p.type === 'boolean') { values[p.key] = el.checked ? 'true' : 'false'; continue; }
    // A default the form showed and the owner cleared is sent as '' — left out,
    // the server put the default back (audit #066), as collectSetupValues says.
    // Credentials and repo fields show no default, so blank there is left out.
    const cleared = String(p.default ?? '').trim() !== '' && p.target !== 'env' && p.target !== 'datasource';
    if (p.type === 'multichoice') {
      const picks = [...el.querySelectorAll('input:checked')].map(c => c.dataset.opt);
      if (!picks.length && p.required) { $('paramFormErr').textContent = `“${p.label || p.key}” needs at least one pick.`; return; }
      if (picks.length || cleared) values[p.key] = picks.join(', ');
      continue;
    }
    const v = el.value.trim();
    if (!v) {
      if (p.required) { $('paramFormErr').textContent = `“${p.label || p.key}” is required.`; el.focus(); return; }
      // "(none)" picked on a choice is a value: blank, not {{key}} left in the files.
      if (cleared || (p.type === 'choice' && p.target !== 'env' && p.target !== 'datasource')) values[p.key] = '';
      continue; // empty optional with no default — let the template's own blank stand
    }
    values[p.key] = v;
  }
  const done = paramFormResolve;
  paramFormResolve = null;
  $('paramFormDlg').close();
  if (done) done(values);
}

/** The most of a .hatchabot file the import peek decompresses in the tab. A
 *  template is small (each file in it under 256 KB, at most 24 setup fields
 *  and 12 tasks); a full copy inlines the agent's whole volume, up to 256 MB. */
const IMPORT_PEEK_BYTES = 4 * 1024 * 1024;
/** How a template's manifest begins: the exporter writes `format` first. */
const TEMPLATE_HEAD = /^\s*\{\s*"format"\s*:\s*"(hatchabot|agentclaw)-template"/;
/** An import whose body carries the template's setup answers: one line of
 *  JSON, a newline, then the file. In the address (`?values=`, until v2.170.0)
 *  they passed Node's 16 KB limit and came back as a bare 431 (HB-0093). */
const IMPORT_WITH_VALUES = 'application/vnd.hatchabot.import';

// Reads a .hatchabot file's gzip only as far as it takes to tell a template
// from a full copy; a parsed template, or null for anything else. A full copy
// is a gzipped manifest with the agent's volume inlined (up to 256 MB):
// decompressing it whole, as the peek did until v2.166.0, froze a desktop
// and killed a phone's tab on the ordinary "restore my agent" path. Not gzip,
// not JSON, a copy, or past the cap: null, and the file is uploaded as it is
// for the server's own bounded peek to sort out.
async function peekImportTemplate(file, cap = IMPORT_PEEK_BYTES) {
  const reader = file.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  try {
    const dec = new TextDecoder();
    let text = '', bytes = 0, judged = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      text += dec.decode(value, { stream: true });
      // Judged on the first bytes: a template declares itself at the start.
      if (!judged && text.length >= 64) { judged = true; if (!TEMPLATE_HEAD.test(text)) return null; }
      if (bytes > cap) return null;
    }
    text += dec.decode();
    if (!TEMPLATE_HEAD.test(text)) return null;
    return JSON.parse(text);
  } catch { return null; }
  finally { reader.cancel().catch(() => {}); }
}

// Import = open any .hatchabot file. The server sniffs it: a full backup is
// restored with its members and any bot in the file; a shared
// template stands up a FRESH agent that you give your own bot.
let importLifetime = new AbortController();
async function importAgentFile(file) {
  if (!file) return;
  const session = openingRequest(importLifetime.signal);
  try {
    await bindAccountWrite('/v1/agents/import', session);
    if (!session.ok()) return;
    const { signal } = session;
    // Peek inside first: a template that declares setup fields gets its form
    // BEFORE upload. Any peek failure (full backup, not gzip, old browser) is
    // fine — upload as-is and the server's own validation speaks.
    let body = file, type = 'application/octet-stream';
    let tpl = null;
    try { tpl = await peekImportTemplate(file); } catch { /* not a peekable template — the server sorts it out */ }
    if (!session.ok()) return;
    if (['hatchabot-template', 'agentclaw-template'].includes(tpl?.format) && tpl.parameters?.length) {
      const values = await collectParamValues(tpl.parameters, tpl.name || file.name, signal);
      if (values === null || !session.ok()) return; // cancelled — don't upload
      // The answers go ahead of the file in the body, so any number fits.
      body = new Blob([JSON.stringify({ values }) + '\n', file]);
      type = IMPORT_WITH_VALUES;
    }
    // A template is a new agent, so it starts without Telegram (2026-11-07); a full copy
    // uses the channels in its file.
    const noBot = ['hatchabot-template', 'agentclaw-template'].includes(tpl?.format) ? 'telegram=0' : '';
    const send = async (q) => {
      const qs = [noBot, q].filter(Boolean).join('&');
      const res = await sfFetch(`/v1/agents/import${qs ? '?' + qs : ''}`, {
        method: 'POST',
        headers: { 'content-type': type },
        body, signal,
      }, session);
      return [res, await res.json().catch(() => ({}))];
    };
    let [res, data] = await send('');
    if (!session.ok()) return;
    if (res.status === 409 && data.code === 'image_decision') {
      const choice = await imageDecision(data, session, signal);
      if (!choice || !session.ok()) return;
      if (choice === 'build') toast(`Building ${data.image}${typeof data.where === 'string' && data.where && data.where !== 'this machine' ? ` on ${data.where}` : ''}… this takes a few minutes`, 20000);
      [res, data] = await send(`image=${choice}`);
      if (!session.ok()) return;
    }
    if (!res.ok) throw new Error(data.error || data.message || 'Import failed');
    // Variables a full copy carried that it was taken in without (HB-1727), named in its answer (HB-1729).
    const envLeft = (data.envNotImported || []).length
      ? ` Its variables ${data.envNotImported.join(', ')} were left out: each has a line break, under a name the docker client that builds the agent would take as its own setting. Add them again under Advanced → Extra credentials, on one line or under another name.`
      : '';
    if (data.kind === 'template') {
      const needs = [];
      for (const d of (data.needs?.dataSources ?? [])) needs.push(`${d.kind} “${d.mountName}”`);
      for (const n of (data.needs?.envVars ?? [])) needs.push(`env ${n}`);
      const tail = needs.length ? ` — set up in ⚙ Configuration: ${needs.join(', ')}` : '';
      toast(`Imported “${data.name}” — ${noBot ? 'it runs here in Hatchabot; give it a Telegram bot from its Telegram tab if you want one' : "connect its Telegram bot, then it's yours"}${tail}`, 45000);
    } else if (data.operation?.id) {
      // A full copy goes on on the server (202, v2.156.0): its tile shows each step, a toast the end.
      v2FollowOp(data.operation);
      toast(`Importing “${data.agent?.name || file.name}” — its tile shows each step; this page can close.${envLeft}`, envLeft ? 45000 : 8000);
    } else {
      // The folders of this machine its copy asked for, which an import never gives it (HB-1999); one that went on in
      // the background says so in its outcome, the toast at its end.
      const asked = data.foldersAsked || [];
      // The paths named up to 320 characters, as the server's outcome names them (foldersAskedWords).
      const named = [];
      for (let i = 0, used = 0; i < asked.length && used + String(asked[i].path).length <= 320; used += String(asked[i].path).length + 2, i++) named.push(asked[i].path);
      const more = asked.length - named.length;
      const which = named.length ? ` (${named.join(', ')}${more ? `, and ${more} more` : ''})` : '';
      const askedNote = asked.length
        ? ` Its copy asked for ${asked.length === 1 ? 'a folder' : `${asked.length} folders`} of this machine${which}, given to it only once you add ${asked.length === 1 ? 'it' : 'them'}: its Data tab lists ${asked.length === 1 ? 'it' : 'them'}.`
        : '';
      // And the Google accounts it came with that are not attached to it here (HB-2135).
      const google = data.googleToAttach || [], oneAccount = google.length === 1;
      const googleNote = google.length
        ? ` Its Google account${oneAccount ? '' : 's'} ${google.join(', ')} ${oneAccount ? 'is' : 'are'} not attached to it here: connect ${oneAccount ? 'it' : 'each'} under Settings → Connections if it is not yet, then attach it on the agent’s Data tab (Connections).`
        : '';
      const notes = `${envLeft}${googleNote}${askedNote}`;
      toast(`${data.name} restored — booting${notes ? '.' : ''}${notes}`, notes ? 45000 : undefined);
    }
    await refresh(true);
  } catch (e) { if (session.ok()) toast(e.message, 30000); }
  finally { if (session.ok()) $('importFile').value = ''; }
}

// A file pinned to an image its target lacks: show what building it would
// run, BEFORE anyone agrees to it. 'build' | 'drop' | null (cancelled).
// Asked of the machine the server names (`where`: "this machine", or a
// runner's name, when this machine has no host row); an older server names
// none, and is asked as before (HB-1572).
async function imageDecision(d, session, signal) {
  const r = d.recipe;
  const what = r ? `\n\nFROM ${r.base}${r.packages?.length ? `\napt packages: ${r.packages.join(' ')}` : ''}${r.lines ? `\n${r.lines}` : ''}` : '';
  const at = typeof d.where === 'string' && d.where ? `on ${d.where}` : 'here';
  if (d.mayBuild && await askConfirm(`${d.error}${what}\n\nBuild this image ${at}? These lines run as root while it builds (a few minutes).`, { signal })) return 'build';
  if (!session.ok()) return null;
  return await askConfirm(`Run it on the default image instead? Whatever the pinned image adds will be missing.${d.mayBuild ? '' : what}`, { signal }) ? 'drop' : null;
}

// Share = a trained copy for someone else. It downloads a file (you send it);
// the recipient's Import stands up a fresh agent with its own bot.
let sendOpening = null;
/** A copy is checked and sent for this opening and signed-in person only. */
function sendCurrent(opening) {
  return !!opening && opening === sendOpening && $('sendAgentDlg').open && opening.epoch.ok() && opening.person === pagePerson
    && !pagePersonAway && !pageSignedOut && !!v2Find(opening.id) && v2Mine(v2Find(opening.id));
}
function endSendOpening() {
  sendOpening?.lifetime.abort();
  sendOpening = null;
}
function openSendAgent(id, name) {
  endSendOpening();
  const opening = sendOpening = { id, lifetime: new AbortController(), epoch: latest.now('sharing'), person: pagePerson };
  $('sendBtn').disabled = false;
  $('sendAgentName').textContent = name;
  $('sendToEmail').value = ''; $('sendMessage').value = ''; $('sendErr').textContent = '';
  // What the copy mentions, before anything leaves (2026-09-30). The send
  // carries no MEMORY.md, so the scan leaves it out too.
  const scan = $('sendScan');
  scan.style.color = ''; scan.textContent = 'Checking what the copy mentions…';
  api(`/v1/agents/${id}/export/scan?excludeMemory=1`).then(p => {
    if (!sendCurrent(opening)) return;
    const what = personalSummary(p), edits = [editedNote(p), omittedFilesNote(p?.filesNotCopied)].filter(Boolean).join(' ');
    const editsHtml = edits ? html`<div style="margin-top:6px">${edits}</div>` : '';
    if (edits) scan.style.color = 'var(--warn)';
    if (!what) { scan.innerHTML = html`The copy mentions no email addresses, phone numbers or keys.${editsHtml}`; return; }
    scan.style.color = 'var(--warn)';
    scan.innerHTML = html`This copy mentions <b>${what}</b> — read it before you send it.
      <details><summary>Where</summary><div>${(p.hits || []).map(h => html`${h.where}, line ${Number(h.line) || 0}: <span class="pii">${h.sample}</span>`).concat(p.more ? [`…and ${Number(p.more)} more`] : []).map((line, i) => i ? html`<br>${line}` : line)}</div>
      <div>Fix them in its Personality or Files, then send.</div></details>${editsHtml}`;
  }).catch(e => { if (sendCurrent(opening)) scan.textContent = `Couldn't check what the copy mentions: ${e.message}`; });
  $('accountEmails').textContent = '';
  api('/v1/accounts').then(r => {
    if (!sendCurrent(opening)) return;
    $('accountEmails').innerHTML = html`${(r.accounts || []).filter(a => a.email).map(a => html`<option value="${a.email}">`)}`;
  }).catch(() => {});
  $('sendAgentDlg').showModal();
}
async function doSendAgent() {
  const opening = sendOpening;
  if (!sendCurrent(opening) || $('sendBtn').disabled) return;
  const toEmail = $('sendToEmail').value.trim();
  if (!toEmail) { $('sendErr').textContent = 'Enter a recipient email.'; return; }
  await withBusy($('sendBtn'), async () => {
    try {
      const sent = await api(`/v1/agents/${opening.id}/send`, { method: 'POST', body: { toEmail, message: $('sendMessage').value.trim() || undefined }, retrySignal: opening.lifetime.signal });
      if (!sendCurrent(opening)) return;
      $('sendAgentDlg').close();
      toast([`Sent to ${toEmail} — it's in their inbox.`, omittedFilesNote(sent?.filesNotCopied)].filter(Boolean).join(' '));
    } catch (e) { if (sendCurrent(opening)) $('sendErr').textContent = e.message; }
  }, { current: () => sendCurrent(opening) });
}
$('sendAgentDlg').addEventListener('close', () => { if (!$('sendAgentDlg').open) endSendOpening(); });

// ---- inbox: agents others sent me ------------------------------------------
async function openInbox() { $('inboxDlg').showModal(); loadInbox(); }
let inboxShares = []; // last-loaded shares — acceptShare needs their .parameters
/**
 * The inbox is read a page at a time (HB-1167): where the next page starts (the last page's `next`; null, none after
 * it), and how many wait in all, as the last page read said.
 */
let inboxNext = null, inboxTotal = 0;
function forgetAgentCopies() {
  importLifetime.abort(); importLifetime = new AbortController();
  $('importFile').value = '';
  if (paramFormResolve) cancelParamForm();
  endSendOpening();
  inboxShares = []; inboxNext = null; inboxTotal = 0; updateInboxBadge(0);
  for (const id of ['sendScan', 'accountEmails', 'inboxBody']) $(id).textContent = '';
  for (const id of ['sendToEmail', 'sendMessage']) $(id).value = '';
  for (const dlg of [$('sendAgentDlg'), $('inboxDlg')]) if (dlg.open) dlg.close();
}
function inboxSession() {
  const epoch = latest.now('sharing'), person = pagePerson;
  return () => epoch.ok() && person === pagePerson && !pagePersonAway && !pageSignedOut;
}
/**
 * The inbox read again from its newest page; with `upTo`, page after page until as many shares as that are shown, so
 * an Import or a Dismiss keeps the pages shown (the server ends a page at a place, not a count: none twice, none skipped).
 */
async function loadInbox(upTo = 0) {
  const el = $('inboxBody');
  // Each read of it from its newest page is a turn (latest): a page asked for before it draws nothing.
  const current = inboxSession(), read = latest('inbox');
  try {
    let page = await api('/v1/inbox');
    if (!current() || !read.ok()) return;
    const shares = [...page.shares];
    while (page.next && shares.length < upTo) {
      page = await api(`/v1/inbox?after=${encodeURIComponent(page.next)}`);
      if (!current() || !read.ok()) return;
      shares.push(...page.shares);
    }
    inboxShares = shares; inboxNext = page.next || null; inboxTotal = page.total ?? shares.length;
    updateInboxBadge(inboxTotal);
    renderInbox();
  } catch (e) { if (current() && read.ok()) el.innerHTML = html`<div class="sub">${e.message}</div>`; }
}
/** The inbox's shares read so far, and Show more while more wait after them (HB-1167). */
function renderInbox() {
  const el = $('inboxBody'), shares = inboxShares, left = inboxTotal - shares.length;
  if (!shares.length && !inboxNext) { el.innerHTML = '<div class="sub">Nothing waiting. Agents other users send you appear here.</div>'; return; }
  // The sender's message goes in as text once the list is placed (HB-1623).
  const texts = untrustedTexts('inbox');
  el.innerHTML = html`${shares.map(s => html`<div class="pair" style="flex-wrap:wrap;gap:8px;align-items:flex-start">
      <div class="grow"><b>${s.agentName}</b>
        <div class="sub">from ${s.fromEmail || 'another user'} · ${ago(s.createdAt)}${s.message ? html` — <span ${texts.slot(s.message)}></span>` : ''}</div></div>
      <button class="primary" ${onAction('click', 'acceptShare', [`${s.id}`, `${s.agentName ?? ''}`])}>Import</button>
      <button ${onAction('click', 'dismissShare', [`${s.id}`])} title="Turn it away">Dismiss</button>
    </div>`)}${
    inboxNext ? html`<div class="pair" id="inboxMore" style="align-items:center;gap:8px">
      <span class="grow sub">${left > 0 ? `${left} more waiting` : 'More waiting'}</span>
      <button ${onAction('click', 'showMoreInbox', [{ $: 'el' }])}>Show more</button>
    </div>` : ''}`;
  texts.fill(el);
}
/**
 * The inbox's next page, added under the shares shown, while the list is still the one read (HB-1167). Its last page
 * read and more still waiting (sent since its first page, so above it, never after a place): read again from the top,
 * as far as all of them, so "N more waiting" and the badge are what Show more comes to (HB-1167 review).
 */
async function showMoreInbox(btn) {
  const current = inboxSession(), read = latest.now('inbox'), after = inboxNext;
  if (!after || !current()) return;
  try {
    await withBusy(btn, async () => {
      const page = await api(`/v1/inbox?after=${encodeURIComponent(after)}`);
      if (!current() || !read.ok() || inboxNext !== after) return;
      inboxShares = [...inboxShares, ...page.shares]; inboxNext = page.next || null; inboxTotal = page.total ?? inboxTotal;
      if (!inboxNext && inboxTotal > inboxShares.length) { await loadInbox(inboxTotal); return; }
      updateInboxBadge(inboxTotal);
      renderInbox();
    }, { on: 'failed', current: () => current() && read.ok() && !!btn?.isConnected });
  } catch (e) { if (current() && read.ok()) toast(e.message, 8000); }
}
async function acceptShare(id, name) {
  const current = inboxSession();
  if (!current()) return;
  const cn = await askText(`Import "${name}" as — name it (it becomes a fresh agent you own, with a spare bot from your pool if there is one):`, { value: name });
  if (cn === null || !current()) return;
  const body = { name: cn };
  // Templates with setup fields ask for their values before the accept.
  const share = inboxShares.find(s => s.id === id);
  if (share?.parameters?.length) {
    const values = await collectParamValues(share.parameters, name);
    if (values === null || !current()) return;
    body.values = values;
  }
  try {
    const r = await api(`/v1/inbox/${id}/accept`, { method: 'POST', body });
    if (!current()) return;
    toast(`Imported as "${r.name}" — it takes a spare bot from your pool; with none free it starts in the web app and you attach one later.`, 30000);
    await loadInbox(inboxShares.length); if (current()) await refresh(true);
  } catch (e) { if (current()) toast(e.message, 20000); }
}
async function dismissShare(id) {
  const current = inboxSession();
  if (!current()) return;
  try { await api(`/v1/inbox/${id}/dismiss`, { method: 'POST' }); if (current()) await loadInbox(inboxShares.length); }
  catch (e) { if (current()) toast(e.message); }
}
function updateInboxBadge(n) {
  // The header's inbox button only shows while something is waiting; its count is of all of them, not a page (HB-1167).
  $('v2InboxBtn').hidden = !(n > 0);
  $('v2InboxCount').textContent = n > 0 ? String(n) : '';
}
async function refreshInboxBadge() {
  const current = inboxSession(), read = latest('inboxBadge');
  try { const { shares, total } = await api('/v1/inbox'); if (current() && read.ok()) updateInboxBadge(total ?? shares.length); } catch {}
}

async function shareTemplate(id, name) {
  const signal = sheetSession?.id === id ? sheetSession.lifetime.signal : undefined;
  // Only MEMORY.md travels: its daily notes (memory/) never do (2026-09-30).
  const pick = await askChoice(`Share a copy${name ? ` of ${name}` : ''}`,
    'Its instructions and scheduled tasks, without its bot, members or conversations.\n\nMEMORY.md (its summary notes) may contain personal facts.',
    [['memory', 'Also MEMORY.md'], ['plain', 'Instructions and tasks only']], signal);
  if (!pick || signal?.aborted) return;
  return saveFromServer(`/v1/agents/${id}/export${pick === 'memory' ? '' : '?excludeMemory=1'}`, 'agent-template.json', personalCheck, signal);
}

// What a shared copy mentions about real people, as the server found it
// (x-hatchabot-personal): "13 email addresses and 2 phone numbers". Agents
// write notes into their own instructions, so a copy is read before it is sent
// (2026-09-30).
function personalSummary(p) {
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const parts = [
    p?.emails ? n(p.emails, 'email address', 'email addresses') : '',
    p?.phones ? n(p.phones, 'phone number', 'phone numbers') : '',
    p?.tokens ? n(p.tokens, 'thing that looks like a password or key', 'things that look like passwords or keys') : '',
  ].filter(Boolean);
  return parts.length < 2 ? (parts[0] || '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}
function personalWhere(p) {
  return (p?.hits || []).map(h => `${h.where}, line ${h.line}: ${h.sample}`)
    .concat(p?.more ? [`…and ${p.more} more`] : []);
}
function omittedFilesNote(files) {
  return files?.length ? `Files left out: ${files.join(', ')}.` : '';
}
// A configured copy travels as its setup version ({{fields}} and all); the
// files the agent or its console changed since the values were applied are
// not in it (HB-0117). The server names them (edited).
function editedNote(p) {
  const f = (Array.isArray(p?.edited) ? p.edited : []).filter(n => n === 'SOUL.md' || n === 'AGENTS.md');
  if (!f.length) return '';
  const files = f.join(' and ');
  return `Its ${files} ${f.length === 1 ? 'was' : 'were'} changed outside the Files editor (by the agent itself, or in its console) after its setup values were applied. ` +
    `The copy carries its setup version, without those changes. To include them, open ${files} in its Files and save it there, ` +
    'putting {{field}} back wherever a copy should give its own answer.';
}
/** Ask before saving a copy that mentions people, or leaves out edits. False = don't save. */
async function personalCheck(res, signal) {
  let p = null;
  try { p = JSON.parse(decodeURIComponent(res.headers.get('x-hatchabot-personal') || '')); } catch { p = null; }
  const what = personalSummary(p), edits = [editedNote(p), omittedFilesNote(p?.filesNotCopied)].filter(Boolean).join(' ');
  if (!what && !edits) return true;
  return await askConfirm([
    what ? `This copy mentions ${what} — read it before you send it.\n\n` +
      `Where (fix them in its Personality or Files, then share again):\n• ${personalWhere(p).join('\n• ')}` : '',
    edits,
  ].filter(Boolean).join('\n\n') + "\n\nOK — save the file anyway. Cancel — don't save it.", { signal });
}

/**
 * Fetch a download and save it, instead of navigating to it: a refusal (busy,
 * not exportable) is then a message, not a page of raw JSON in place of the app.
 * `check(res)` may still refuse once the answer is in (false = don't save).
 */
async function saveFromServer(url, fallbackName, check, signal) {
  try {
    const res = await sfFetch(url, { signal });
    signal?.throwIfAborted();
    if (!res.ok) { const j = await res.json().catch(() => ({})); signal?.throwIfAborted(); toast(j.error || `The download failed (${res.status}).`, 10000); return; }
    if (check && !await check(res, signal)) { if (!signal?.aborted) toast('Not saved.'); return; }
    signal?.throwIfAborted();
    const blob = await res.blob();
    signal?.throwIfAborted();
    const file = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || fallbackName;
    const href = URL.createObjectURL(blob);
    const link = Object.assign(document.createElement('a'), { href, download: file });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 30000);
    toast(`Saved ${file}.`);
  } catch (e) { if (!signal?.aborted) toast(e.message, 8000); }
}

async function downloadAgent(id, name) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  let requested = false, purpose;
  await session.run('backup', async signal => {
    requested = true;
    toast('Preparing the copy…', 20000);
    const res = await sfFetch(`/v1/agents/${id}/backup${purpose === 'run-elsewhere' ? '?purpose=run-elsewhere' : ''}`, { signal });
    signal.throwIfAborted();
    if (!res.ok) {
      const reason = await res.json().catch(() => ({}));
      throw new Error(reason.error || `The download failed (${res.status}).`);
    }
    return { res, blob: await res.blob() };
  }, ({ res, blob }) => {
    const file = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || 'agent.hatchabot';
    const url = URL.createObjectURL(blob);
    const link = Object.assign(document.createElement('a'), { href: url, download: file });
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    const dropped = (res.headers.get('x-hatchabot-dropped') || '').split(',').map(k => V2_CHAN_LABEL[k.trim()]).filter(Boolean);
    // Its settings, variables and key files that stay here, in the server's words (HB-2133).
    const own = decodeURIComponent(res.headers.get('x-hatchabot-left-out') || '');
    const left = [dropped.join(', '), own].filter(Boolean).join('; ');
    const omissions = left ? ` Left out of this file: ${left}.` : '';
    toast(`Saved ${file}.${omissions} "${name}" is stopped here.${purpose === 'run-elsewhere' ? ' Keep it stopped here while the copy runs elsewhere.' : ''}`, own ? 30000 : 8000);
  }, {
    question: async signal => {
      const agent = v2Find(id);
      const keep = agent?.exportedAt && agent.state !== 'RUNNING'
        ? 'An earlier copy may run elsewhere. Keeping another backup preserves that copy’s bot reservations.'
        : 'For a backup, archive or delete can return Telegram to the pool and make Discord and Slack available to another agent here.';
      purpose = await askChoice(`Download "${name}"?`,
        `The agent will be stopped here. The file contains members, memory and private settings. Keep it private.${channelsLostOnExport(id)}${budgetSwitchLostOnExport(id)}\n\n` +
        `For a copy to keep, Restore starts web-only. You can then choose a pool bot or paste a new token. ${keep}\n\nA copy to run elsewhere can carry its Telegram bot. Only the machine owner can include a shared house bot. Archive or Delete leaves a bot that the copy carries out of the pool here. Archive keeps Discord and Slack for this agent’s restore alone. Delete forgets the Discord and Slack tokens here.`,
        [['run-elsewhere', 'A copy to run elsewhere'], ['keep', 'A copy to keep', true]], signal);
      return !!purpose;
    },
    failed: e => toast(e.message, 8000),
  });
  if (requested) setTimeout(() => refresh(false), 500);
}

// Clone = a faithful local copy (MEMORY.md, its daily notes and USER.md — you own both), with its own
// name; only you as owner. Without Telegram, as every new agent starts (2026-11-07): a bot is one
// click on its Telegram tab.
// ---- template gallery (discovery over clone) --------------------------------

function openGallery() { $('galleryDlg').showModal(); renderGallery(); }
function createFromScratch() { $('galleryDlg').close(); $('fabBtn').click(); }

function renderGallery() {
  // Your own live agents are the catalog (clone requires ownership). Children
  // and members' chat-only cards aren't useful starting points.
  const mine = (agents ?? []).filter(a =>
    (a.role ? a.role === 'owner' : true) && !a.ops &&
    a.state !== 'DELETED' && a.state !== 'ARCHIVED' && !a.parentAgentId);
  if (!mine.length) { $('galleryBody').innerHTML = '<div class="sub">No agents yet to start from — create a blank one first.</div>'; return; }
  $('galleryBody').innerHTML = html`${mine.map(a => {
    const wiring = [];
    if (a.parameters?.length) wiring.push(`${a.parameters.length} setup field${a.parameters.length > 1 ? 's' : ''}`);
    const ds = (a.dataSources ?? []).length; if (ds) wiring.push(`${ds} data source${ds > 1 ? 's' : ''}`);
    if ((a.envVars ?? []).length) wiring.push('env credentials');
    const tag = wiring.length ? html`<span class="sub"> · sets up ${wiring.join(', ')}</span>` : '';
    return html`<div class="pair" style="align-items:flex-start;gap:10px">
      <span class="grow">
        <b>${a.name}</b>${tag}
        ${a.persona ? html`<div class="sub" style="margin-top:2px">${String(a.persona).replace(/\s+/g, ' ').slice(0, 130)}${String(a.persona).length > 130 ? '…' : ''}</div>` : html`<div class="sub" style="margin-top:2px;opacity:.7">No description.</div>`}
      </span>
      <button class="primary" ${onAction('click', 'closeDialog cloneAgent', [["galleryDlg"], [`${a.id}`, `${a.name ?? ''}`]])} title="Create your own copy of ${a.name}">Start from this →</button>
    </div>`;
  })}`;
}

async function cloneAgent(id, name) {
  // A name holds 64 characters: a long one is cut to leave room, as the server cuts it (src/domain/copyName.ts).
  const given = `${String(name).slice(0, 57).replace(/[\uD800-\uDBFF]$/, '').trimEnd()} (copy)`;
  const cn = await askText(`Name for the clone of "${name}":`, { value: given });
  if (cn === null) return;
  try {
    const res = await api(`/v1/agents/${id}/clone`, { method: 'POST', body: { name: cn, telegram: false } });
    let left = (res.notCopied || []).length ? ` Its data sources (${res.notCopied.join(', ')}) did not come along: add them under Data.` : '';
    // A variable whose value could not be read stayed behind (review, 2026-10-22).
    if ((res.envNotCopied || []).length) left += ` Its variables ${res.envNotCopied.join(', ')} could not be read, so the copy does not have them: add them under Advanced → Extra credentials.`;
    // Its model, where the copy's AI source does not offer it (HB-1165).
    if (res.modelNotCopied) left += ` Its model ${res.modelNotCopied} is not one its AI source offers, so the copy runs on that source's default.`;
    // Its daily notes come too (2026-09-30); say when some could not.
    if (res.memoryCopyFailed) left += " Its daily notes (memory/) and USER.md couldn't be read.";
    if (res.memoryNotCopied?.length) left += ' ' + omittedFilesNote(res.memoryNotCopied);
    toast(`Cloned as "${res.name}" — it runs here in Hatchabot, without a Telegram bot; give it one from its Telegram tab when you want it.${left}`, 30000);
    await refresh(true);
  } catch (e) { toast(e.message, 30000); }
}


/**
 * Archive / Restore. Bot tokens are capped per Telegram account, so this is how
 * a fleet grows past the number of bots you can own: park the agent whole and
 * hand the bot to someone else. The confirm text leads with the part that can't
 * be undone quietly — the chat address changes.
 */
let archivePending = null;
/** Where its bot goes, as the server decides it (archive.ts copyElsewhere): the same split as del(), and nothing about a bot when it has none (HB-0418). */
const archiveBotLeftToCopy = (a, state) => !!a?.botUsername && !!a.exportedAt && !a.botStayed && state !== 'RUNNING';
function archiveBotWords(a, state) {
  if (!a?.botUsername) return '';
  const restore = 'When you restore it, it gets a DIFFERENT bot with a new link to send to members; the current link stops working.';
  // Held while Hatchabot's Docker had none of this machine's agents (HB-1733): the server leaves its bot out of the pool.
  // Not once "Rebuild here, empty" was chosen: the server parks its bot then (HB-1741).
  if (v2DockerHeld(a)) return `Its container may still run on the other Docker, so its Telegram bot @${a.botUsername} is NOT put back in the pool: that container may still answer on it. Stop it there first (docker --context <it> stop <its container>). ${restore}`;
  return archiveBotLeftToCopy(a, state)
    ? `A copy of it was downloaded, so its Telegram bot @${a.botUsername} is NOT put back in the pool: it is left to the copy, which may be talking on it. ${restore}`
    : `Its Telegram bot goes back in the pool for another agent to use, and members are told in the chat.${v2EmptyHereStop(a)} ${restore}`;
}
function archiveAgent(id, name, state) {
  archivePending = { id, name };
  $('archiveName').textContent = `"${name}"`;
  $('archiveBotNote').textContent = archiveBotWords(agents.find(a => a.id === id), state);
  // A checkpoint needs a live turn — only offer it for a RUNNING agent.
  const running = state === 'RUNNING';
  $('archiveCheckpointRow').style.display = running ? 'flex' : 'none';
  $('archiveCheckpoint').checked = true; // shared control — reset to the safe default each open
  $('archiveDlg').showModal();
}
/** Archives this page started and the server has not finished: the tile says
 *  "Archiving…" from the click, not from the first poll that sees it — the
 *  checkpoint turn alone is ~20 s, and an unchanged tile read as a failed
 *  click (2026-10-07). The list's own `archiving` takes over once it has it. */
const archivingHere = new Map();
function markArchiving(list) {
  for (const a of list || []) {
    const mine = archivingHere.get(a.id);
    if (mine && !a.archiving && a.state !== 'ARCHIVED') a.archiving = mine;
  }
}
async function confirmArchive() {
  if (!archivePending) return;
  const { id, name } = archivePending;
  const was = agents.find(a => a.id === id);
  const botLeft = (b) => !b ? '' : b.outcome === 'left-to-copy' ? ` — bot @${b.username} was left to the downloaded copy, not put back in the pool`
    // Held while Hatchabot's Docker had none of this machine's agents (HB-1733): its container may still run on the other Docker.
    : b.outcome === 'left-to-other-docker' ? ` — bot @${b.username} was not put back in the pool: its container may still answer on it from the other Docker; stop it there (docker --context <it> stop <its container>) before giving the bot to another agent`
    : b.outcome === 'not-parked' ? ` — its bot @${b.username} could not be put back in the pool; to use it again, paste its token into an agent` : ' — its bot is back in the pool';
  // What the server says happened to the bot (HB-0476); a server too old to say: what should have.
  const predicted = !was?.botUsername ? '' : botLeft({ username: was.botUsername, outcome: v2DockerHeld(was) ? 'left-to-other-docker' : archiveBotLeftToCopy(was, was.state) ? 'left-to-copy' : 'pool' });
  const checkpoint = $('archiveCheckpointRow').style.display !== 'none' && $('archiveCheckpoint').checked;
  // Closed at once: the tile carries the progress from here.
  archivePending = null;
  $('archiveDlg').close();
  archivingHere.set(id, { at: new Date().toISOString(), step: checkpoint ? 'archiving — saving its conversation to memory first' : `archiving — stopping it${was?.botUsername ? ' and handing its bot back' : ''}` });
  markArchiving(agents);
  renderV2();
  toast(checkpoint ? `Archiving "${name}" — saving its conversation to memory first (about 20 seconds)…` : `Archiving "${name}"…`, 30000, 'progress');
  try {
    const r = await api(`/v1/agents/${id}/archive`, { method: 'POST', body: { checkpoint } });
    archivingHere.delete(id);
    // Nothing of it stays open: its console tab closes, and its page with it, so
    // the next click can't land on the Restore that replaces Chat there
    // (2026-10-07: an agent was restored 12 minutes after being archived that way).
    if (consoleTabs.some(t => t.id === id)) closeConsoleTab(id);
    closeSheetFor(id);
    const botDone = r && 'botReturn' in r ? botLeft(r.botReturn) : predicted;
    if (r.checkpointWarning) toast(`"${name}" archived${botDone}. ⚠ ${r.checkpointWarning}`, 12000);
    else toast(`"${name}" archived${botDone}.`, botDone ? (r?.botReturn?.outcome === 'not-parked' ? 12000 : 8000) : undefined);
  } catch (e) {
    archivingHere.delete(id);
    const a = v2Find(id);
    if (a) delete a.archiving;
    toast(`"${name}" was not archived: ${e.message}`, 12000);
  }
  await refresh(false);
}

// ---- archived-agent inspector (read-only, from the volume) -----------------

/** The agent the inspector shows; each opening of it is a turn (latest('inspect')): a late answer for another lands nowhere. */
let inspectId = null;
function showInspTab(which) {
  const chat = which === 'chat';
  $('inspPaneFiles').hidden = chat;
  $('inspPaneChat').hidden = !chat;
  $('inspTabFiles').setAttribute('aria-selected', String(!chat));
  $('inspTabChat').setAttribute('aria-selected', String(chat));
  if (chat && !$('inspChatBody').childElementCount) loadInspectChat();
}

async function openInspect(id, name) {
  inspectId = id;
  const gen = latest('inspect');
  const current = () => gen.ok() && inspectId === id && $('inspectDlg').open;
  $('inspectAgent').textContent = name;
  $('inspFileBody').style.minHeight = '';
  $('inspFileBody').textContent = 'Pick a file.';
  $('inspFileList').innerHTML = 'Loading…';
  $('inspChatBody').innerHTML = '';
  $('inspChatMeta').textContent = '';
  showInspTab('files');
  $('inspectDlg').showModal();
  try {
    const info = await api(`/v1/agents/${id}/inspect`);
    if (!current()) return;
    const KB = b => b < 1024 ? `${b} B` : `${(b / 1024).toFixed(b < 10240 ? 1 : 0)} KB`;
    $('inspFileList').innerHTML = info.files.length
      ? html`${info.files.map(f => html`<button class="inspfile" data-name="${f.name}" ${onAction('click', 'loadInspectFile', [`${f.name ?? ''}`])} style="text-align:left">${f.name} <span class="sub">${KB(f.bytes)}</span></button>`)}`
      : html`<span class="sub">No readable files.</span>`;
    $('inspTabChat').textContent = `💬 Chat history${info.transcriptTurns ? ` (${info.transcriptTurns})` : ''}`;
    // Auto-open MEMORY.md — the "what did we discuss" file.
    if (info.files.some(f => f.name === 'MEMORY.md')) loadInspectFile('MEMORY.md', false);
  } catch (e) { if (current()) $('inspFileList').innerHTML = html`<span class="sub">${e.message}</span>`; }
}

// Late answers are dropped, as openInspect does: another agent (or file) may
// be showing by the time one lands (review, 2026-10-09). Each a turn (latest).
async function loadInspectFile(name, picked = true) {
  for (const b of document.querySelectorAll('#inspFileList .inspfile'))
    b.style.borderColor = b.dataset.name === name ? 'var(--accent)' : '';
  const body = $('inspFileBody');
  // On a phone the file is under the whole list: a file tapped there loaded out of sight. When it starts below
  // what the inspector shows (the foot of its dialog, which scrolls, or of the screen) or within 48 px of it
  // (its padding and about two lines), it is scrolled into view, no further than needed, at the tap and again
  // once read: its box (60% of the screen's height at most) is then in sight whole, as much of the list above
  // it as fits. A list scrolled to where the file starts in sight stays put, for the next tap.
  const shown = Math.min($('inspectDlg').getBoundingClientRect().bottom, innerHeight);
  const before = body.getBoundingClientRect();
  const bring = picked && isPhone() && before.top > shown - 48;
  // Keep the previous file's box while loading (HB-1593). Collapsing it to
  // one line clamps the dialog's scroll position, moving an already visible
  // file down the screen. Cap it with the same viewport limit if rotated.
  body.style.minHeight = `min(${before.height}px, 60vh)`;
  body.textContent = 'Loading…';
  if (bring) body.scrollIntoView({ block: 'nearest' });
  // A repeated tap on the same file is a newer request too.
  const id = inspectId, gen = latest.now('inspect'), fileTurn = latest('inspectFile');
  const late = () => !gen.ok() || !$('inspectDlg').open || inspectId !== id || !fileTurn.ok();
  try {
    const f = await api(`/v1/agents/${id}/inspect/file/${encodeURIComponent(name)}`);
    if (late()) return;
    body.textContent = (f.content || '(empty)') + (f.truncated ? '\n\n… (truncated — too large to show in full)' : '');
  } catch (e) {
    if (late()) return;
    body.textContent = e.message;
  }
  // Only the current request releases the loading size: an old answer must
  // not collapse the box while a newer selection still waits for its file.
  body.style.minHeight = '';
  if (bring) body.scrollIntoView({ block: 'nearest' });
}

async function loadInspectChat() {
  $('inspChatBody').innerHTML = '<span class="sub">Reading the transcript…</span>';
  const id = inspectId, gen = latest.now('inspect');
  const current = () => gen.ok() && inspectId === id && $('inspectDlg').open;
  try {
    const t = await api(`/v1/agents/${id}/inspect/transcript?maxTurns=400`);
    if (!current()) return;
    // A main conversation found but empty: a reset just before it was archived (HB-0307).
    // Records but nothing to show: its newest ones are all tool steps, which are not shown.
    $('inspChatMeta').textContent = t.turns.length
      ? `${t.turns.length} shown${t.totalTurns > t.turns.length ? ` of ${t.totalTurns} (most recent)` : ''}`
      : t.sessionFile && t.totalTurns > 0 ? `Nothing to show: the newest records of its main conversation (${t.totalTurns} in all) are tool steps, which are not shown here.`
      : t.sessionFile ? 'Its main conversation is empty: it was started afresh just before the agent was archived. Data → History has the earlier ones.'
      : 'No conversation found on the volume.';
    $('inspChatBody').innerHTML = html`${t.turns.map(turn => {
      const me = turn.role === 'user';
      return html`<div style="align-self:${me ? 'flex-end' : 'flex-start'};max-width:80%;background:${me ? 'var(--accent)' : 'var(--panel-2)'};color:${me ? '#fff' : 'var(--text)'};border-radius:10px;padding:7px 11px;font-size:13px;white-space:pre-wrap;word-break:break-word">${turn.text}</div>`;
    })}`;
  } catch (e) { if (current()) $('inspChatBody').innerHTML = html`<span class="sub">${e.message}</span>`; }
}

async function restoreAgent(id, name) {
  // Deliberately says "what it has learned" rather than "its memory": the
  // files it wrote are kept, but OpenClaw starts a fresh Telegram thread when
  // the agent's skills changed since you last talked to it (true of Rebuild
  // too). Promising "memory intact" and then losing the conversation is worse
  // than saying which is which.
  if (!await askConfirm(`Restore "${name}"?\n\nIt keeps everything it has learned, and comes back on a NEW Telegram bot — send members the new link from Invite once it's running. If no pool bot is free it comes back without Telegram — you talk to it here, and attach a bot later from its settings (Messaging).\n\nThe chat thread itself may start fresh if the agent gained or lost a skill while it was away.`)) return;
  try {
    await api(`/v1/agents/${id}/restore`, { method: 'POST' });
    toast(`Restoring "${name}"…`);
    await refresh(false);
    return true;
  } catch (e) { toast(e.message); return false; }
}

/**
 * Ask Telegram to rename this agent's bot. Mostly for a bot you minted or
 * adopted yourself — those are never renamed automatically, since someone
 * else's bot isn't ours to touch unasked. Reports refusals plainly: Telegram's
 * rename quota runs to hours, and a button that silently does nothing is worse
 * than one that says why.
 */
// ---- master ⇄ child flows (lineage) ------------------------------------------

async function deriveChild(id, masterName) {
  const a = agents.find(x => x.id === id);
  const name = await askText(`Name the new child of "${masterName}":`, { value: '' });
  if (!name?.trim()) return;
  // The master's setup fields become the child's own answers — env-target
  // fields included (each child brings its OWN credentials; that's the point).
  let values;
  if (a?.parameters?.length) {
    values = await collectParamValues(a.parameters, `${name} (child of ${masterName})`);
    if (values === null) return; // cancelled
  }
  try {
    const child = await api(`/v1/agents/${id}/derive`, { method: 'POST', body: { name: name.trim(), values } });
    const boundRepo = (a?.parameters ?? []).some(p => p.target === 'datasource' && values?.[p.key]);
    toast(`Child "${name.trim()}" is being created — it'll nest under ${masterName}.` + (child?.filesNotCopied?.length ? ' ' + omittedFilesNote(child.filesNotCopied) : '') +
      (boundRepo ? ' Its repo binding got a fresh deploy key: add it to the repo via 🔑 Deploy key on the child card (private repos won\'t clone until you do).' : ''), boundRepo || child?.filesNotCopied?.length ? 15000 : undefined);
    setTimeout(() => refresh(false), 800);
  } catch (e) { toast(e.message, 10000); }
}

async function distillToMaster(id, name) {
  const topic = await askText(`Ask ${name} to distill a lesson for its master. Optional focus topic (blank = its best general lesson):`, { value: '' });
  if (topic === null) return;
  toast('Distilling — the agent is writing (~20-60s)…');
  try {
    await api(`/v1/agents/${id}/distill`, { method: 'POST', body: { topic: topic.trim() || undefined } });
    toast('Proposal parked on the master — review it via 📥 Proposals on the master card.', 10000);
  } catch (e) { toast(e.message, 10000); }
}

let proposalsMasterId = null;
async function openProposals(id, name) {
  proposalsMasterId = id;
  $('proposalsAgent').textContent = name;
  $('proposalsList').innerHTML = 'Loading…';
  $('proposalsDlg').showModal();
  await loadMasterProposals();
}
// Each read a turn (latest): master A's slow answer listed A's proposals under master B,
// whose Dismiss and Merge then went to B with A's ids (audit #064).
async function loadMasterProposals() {
  const forId = proposalsMasterId, turn = latest('masterProposals');
  const stale = () => !turn.ok() || proposalsMasterId !== forId;
  try {
    const { proposals } = await api(`/v1/agents/${forId}/proposals`);
    if (stale()) return;
    // Each proposal's text goes in as text once the list is placed (HB-1623).
    const texts = untrustedTexts('proposal');
    $('proposalsList').innerHTML = proposals.length ? html`${proposals.map(p => html`
      <div style="border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:10px">
        <div class="sub">from <b>${p.childName}</b> · ${ago(p.createdAt)}</div>
        <pre ${texts.slot(p.text)} style="white-space:pre-wrap;word-break:break-word;font-family:inherit;font-size:14px;max-height:240px;overflow:auto;margin:6px 0"></pre>
        <div style="display:flex;gap:8px;justify-content:flex-end">
          <button ${onAction('click', 'resolveProposal', [`${p.id ?? ''}`, "dismiss", false])}>Dismiss</button>
          <button ${onAction('click', 'resolveProposal', [`${p.id ?? ''}`, "merge", false])}>Merge</button>
          <button class="primary" ${onAction('click', 'resolveProposal', [`${p.id ?? ''}`, "merge", true])}>Merge + Push to children</button>
        </div>
      </div>`)}` : html`<div class="sub">No pending proposals. On a child agent, Sharing → Copy or share → 💡 Propose to master creates one.</div>`;
    texts.fill($('proposalsList'));
  } catch (e) { if (!stale()) $('proposalsList').innerHTML = html`<div class="sub">${e.message}</div>`; }
}
/** What became of a push, each child it did not reach by name: Push's words and Merge + Push's (HB-2204). */
const pushedTo = (r) => {
  const bad = r.results.filter(x => !x.ok);
  return `to ${r.pushed}/${r.results.length} children${bad.length ? ` — skipped: ${bad.map(b => `${b.name} (${b.error})`).join(', ')}` : ''}`;
};
async function resolveProposal(pid, action, push) {
  const forId = proposalsMasterId;
  if (push) {
    // The same confirmation as Push: this rewrites every child's definition in one go.
    const kids = agents.filter(k => k.parentAgentId === forId).map(k => k.name);
    if (!await askConfirm(`Merge this into the master's AGENTS.md and push it to ${kids.length} child agent${kids.length === 1 ? '' : 's'}?\n\n${kids.join(', ')}\n\nEach child's definition is replaced; there is no undo.`, { yes: 'Merge and push', danger: true })) return;
  }
  try {
    const r = await api(`/v1/agents/${forId}/proposals/${encodeURIComponent(pid)}/resolve`, { method: 'POST', body: { action, push } });
    const told = !push ? '.' : r.results ? ` — pushed ${pushedTo(r)}.` : `, but not pushed to the children: ${r.pushError}`;
    toast(action === 'dismiss' ? 'Dismissed.' : `Merged into the master's AGENTS.md${told}`, push ? 10000 : 8000);
    await loadMasterProposals();
  } catch (e) {
    toast(e.message, 10000);
    // A merge or a dismissal elsewhere took it first (409), or it is gone (404): the list shows what is waiting now (HB-1719).
    if (e?.status === 409 || e?.status === 404) await loadMasterProposals();
  }
}

async function pushDefinition(id, masterName) {
  const kids = agents.filter(k => k.parentAgentId === id).map(k => k.name);
  if (!await askConfirm(
    `Push "${masterName}"'s current SOUL.md/AGENTS.md to ${kids.length} child agent${kids.length === 1 ? '' : 's'}?\n\n` +
    `${kids.join(', ')}\n\n` +
    `Each child keeps its own setup values (they re-render into the new files) and its own MEMORY.md. ` +
    `A snapshot is taken per child first where one can be (a child whose files are too large to snapshot has no undo point).`
  , { yes: 'Push', danger: true })) return;
  try {
    const r = await api(`/v1/agents/${id}/push-definition`, { method: 'POST', body: {} });
    toast(`Pushed ${pushedTo(r)}.`, 10000);
  } catch (e) { toast(e.message, 10000); }
}

registerPageHooks('templates', {
  refreshStarted() { void refreshInboxBadge(); },
});

registerActions({
  acceptShare, archiveAgent, cancelParamForm, cloneAgent, confirmArchive, createFromScratch, deriveChild,
  dismissShare, distillToMaster, doSendAgent, downloadAgent, importAgentFile, loadInbox, loadInspectFile,
  openGallery, openInbox, openInspect, openProposals, openSendAgent, pushDefinition, resolveProposal,
  restoreAgent, shareTemplate, showInspTab, showMoreInbox, submitParamForm,
});
