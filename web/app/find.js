// web/app/find.js: Find a conversation — words looked for in what was said to every agent (GET /v1/conversations/search), for when you forget which one it was.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: */

/** The search under way, stopped when the window closes, another begins or the person leaves. */
let findAsked = null;
function findStop() { latest('find'); findAsked?.abort(); findAsked = null; }
function findClear() {
  findStop();
  $('findInput').value = ''; $('findStatus').textContent = ''; $('findList').innerHTML = '';
}
/** Opened, with the last search still there; `text` looks for that at once. */
function openFind(text) {
  if (!$('findDlg').open) $('findDlg').showModal();
  const box = $('findInput');
  if (typeof text === 'string' && text.trim()) { box.value = text.trim(); void runFind(); }
  box.focus(); box.select();
}
/** From the console's switcher: the name typed there was no help, so the same words are looked for in what was said. */
function findFromSwitcher() {
  const text = $('cswInput').value;
  closeConsoleSwitcher();
  openFind(text);
}
/** A line with its matches marked, from their places in it. */
function findMarked(text, marks) {
  const parts = [];
  let at = 0;
  for (const [from, to] of marks || []) { parts.push(text.slice(at, from), html`<mark>${text.slice(from, to)}</mark>`); at = to; }
  return html`${[...parts, text.slice(at)]}`;
}
const FIND_STATES = { asleep: 'asleep', stopped: 'stopped', archived: 'archived' };
function findRowHTML(r) {
  return html`<button type="button" class="findrow" ${onAction('click', 'findOpen', [`${r.id}`])}>
    <span class="findhead"><span class="findicon" aria-hidden="true">${r.icon || '💬'}</span><b>${r.name}</b>
      <span class="sub">${[FIND_STATES[r.state], `${r.messages} message${r.messages === 1 ? '' : 's'}`, r.at ? ago(r.at) : ''].filter(Boolean).join(' · ')}</span></span>
    ${r.lines.map(l => html`<span class="findline"><span class="sub">${l.at ? `${localDay(l.at)} · ` : ''}${l.by === 'you' ? 'You' : l.by === 'agent' ? r.name : l.name || 'Someone'}:</span> ${findMarked(l.text, l.marks)}</span>`)}
  </button>`;
}
/** Under the results: how far it looked, and what it could not read. */
function findStatusText(a) {
  const n = a.agents.length + (a.more || 0), looked = `${a.searched} agent${a.searched === 1 ? '' : 's'}`;
  const bits = [n ? `Found in ${n} of ${looked}${a.more ? ` (the likeliest ${a.agents.length} are shown)` : ''}.` : `Nothing found in ${looked}. Try another word for it, or fewer words.`];
  if (a.missed.length) bits.push(`Not all could be searched: ${a.missed.slice(0, 6).map(m => `${m.name} (${m.why})`).join(', ')}${a.missed.length > 6 ? `, and ${a.missed.length - 6} more` : ''}.`);
  return bits.join(' ');
}
async function runFind() {
  const q = $('findInput').value.trim();
  if (!q) { $('findInput').focus(); return; }
  findStop();
  const turn = latest('find'), asked = findAsked = new AbortController();
  $('findList').innerHTML = '';
  $('findStatus').textContent = 'Looking through what was said to each of your agents… Those asleep are read without waking them, so this can take up to a minute.';
  try {
    const a = await api(`/v1/conversations/search?q=${encodeURIComponent(q)}`, { signal: asked.signal });
    turn.draw(() => { $('findList').innerHTML = html`${a.agents.map(findRowHTML)}`; $('findStatus').textContent = findStatusText(a); });
  } catch (e) { turn.draw(() => { $('findStatus').textContent = e.message; }); }
}
function findOpen(id) {
  if (!v2Find(id)) { toast('That agent is no longer in your list.'); return; }
  $('findDlg').close();
  v2Open(id);
}
// The close is told a moment later: one opened again by then keeps the search it has.
$('findDlg').addEventListener('close', () => { if (findAsked && !$('findDlg').open) { findStop(); if (!$('findList').childElementCount) $('findStatus').textContent = ''; } });

registerPageHooks('find', { accountLeaving() { findClear(); if ($('findDlg').open) $('findDlg').close(); } });

registerActions({ findFromSwitcher, findOpen, openFind, runFind });
