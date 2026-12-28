// web/app/actions.js: the page's event dispatcher (runActions), and what may not run them (data-untrusted, TOGGLE_ACTIONS).
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: */

/**
 * Event actions (HB-0810). The page's markup holds no code: an element says
 * what an event on it does with data-on-<event>="name", a function in the
 * action table (actionFor), its arguments as JSON in data-on-<event>-args,
 * and data-on-<event>-mods:
 *   prevent  preventDefault() first
 *   stop     stopPropagation(), and no element further out runs its action
 *   return   a false result prevents the default, as an inline handler's did
 *   key=K    keydown: only for that key
 * Several names, space-separated, run in turn, with one argument array each.
 * One that gives a promise holds the rest until it settles, and one that
 * gives false, or settles to it, ends them ('v2Leave openGateway', HB-2151).
 * An argument {$: 'el'} is the element itself; {$: 'value' | 'checked' |
 * 'open' | 'files' | 'file'} that property of it; {$: 'data', k} one of its
 * data- values; {$: 'event'} the event. Markup built in the script gets
 * these attributes from onAction(). With no inline handlers, the page's
 * script policy needs no 'unsafe-inline' for them (HB-0812).
 *
 * Blocks of what agents, members and guests wrote (the web chat, a file's
 * text, an app's output, a task's message…) are drawn as the whole content of
 * an element marked data-untrusted: a container the page fills on its own, or
 * an empty slot filled as text once its markup is placed (untrustedTexts,
 * web/app/core.js). html`…` escapes them, but should markup ever get into
 * one (HB-1623), no element in there runs an action: runActions passes it by.
 * The mark holds only round an element's whole content: one round a value
 * put in the same markup would be closed by a value that closed its element,
 * so a name or a line inside the page's own markup has no mark, and escaping
 * is its barrier. Escaping is also what stops what a mark cannot: inside one,
 * a <label for>, a <button form>, a popovertarget or commandfor, or an id the
 * page uses already, would still reach a control of the page outside it.
 * A toggle needs no gesture (a <details open> drawn fires one), so it runs
 * only the actions in TOGGLE_ACTIONS, which note a fold or fill a drawer.
 */
const ACTION_EVENTS = ['click', 'dblclick', 'change', 'input', 'submit', 'keydown', 'toggle'];
/** The only actions a toggle runs (scripts/check-web.mjs holds every data-on-toggle to it). */
const TOGGLE_ACTIONS = new Set(['noteRtCapsOpen', 'noteSetupOpen', 'noteSpendPickOpen', 'settingsAdvToggled', 'sourceSpendToggle', 'pricesToggled', 'budgetsToggled']);
function actionArg(a, el, ev) {
  if (!a || typeof a !== 'object' || Array.isArray(a) || !Object.hasOwn(a, '$')) return a;
  switch (a.$) {
    case 'el': return el;
    case 'event': return ev;
    case 'value': return el.value;
    case 'checked': return el.checked;
    case 'open': return el.open;
    case 'files': return el.files;
    case 'file': return el.files?.[0];
    case 'data': return el.dataset[a.k];
    default: return a;
  }
}
/**
 * An event's actions: on its target, then, for an event that bubbles, on each
 * element out from it, as inline handlers ran. One that does not bubble (a
 * details' toggle, a script's new Event('change')) is caught on its way down,
 * and runs its target's action only.
 */
function runActions(ev) {
  const attr = `data-on-${ev.type}`;
  for (let el = ev.target instanceof Element ? ev.target : null; el; el = ev.bubbles ? el.parentElement : null) {
    const names = el.getAttribute(attr);
    if (!names) continue;
    // Inside what someone else wrote: not the page's markup, whatever it says (HB-1623).
    if (el.closest('[data-untrusted]')) continue;
    const list = names.split(' ');
    if (ev.type === 'toggle' && !list.every((name) => TOGGLE_ACTIONS.has(name))) continue;
    const mods = (el.getAttribute(`${attr}-mods`) || '').split(' ').filter(Boolean);
    const key = mods.find((m) => m.startsWith('key='))?.slice(4);
    if (key !== undefined && ev.key !== key) continue;
    if (mods.includes('prevent')) ev.preventDefault();
    if (mods.includes('stop')) ev.stopPropagation();
    let args = [];
    try { args = JSON.parse(el.getAttribute(`${attr}-args`) || '[]'); } catch { args = []; }
    const each = list.length > 1 ? args : [args];
    // As a throwing inline handler did: reported, and the next element's action still runs.
    const failed = (e) => { if (typeof reportError === 'function') reportError(e); else console.error(e); };
    const run = (i) => {
      const fn = actionFor(list[i]);
      if (!fn) throw new Error(`No action named "${list[i]}" (web/index.html, actionFor)`);
      const result = fn(...(each[i] || []).map((x) => actionArg(x, el, ev)));
      if (i + 1 === list.length || result === false) return result;
      if (typeof result?.then !== 'function') return run(i + 1);
      result.then((go) => (go === false ? undefined : run(i + 1))).catch(failed);
    };
    try {
      if (run(0) === false && mods.includes('return')) ev.preventDefault();
    } catch (e) { failed(e); }
    if (mods.includes('stop')) break;
  }
}
for (const type of ACTION_EVENTS) {
  document.addEventListener(type, (ev) => { if (ev.bubbles) runActions(ev); });
  document.addEventListener(type, (ev) => { if (!ev.bubbles) runActions(ev); }, true);
}

// What a few actions do that is not one call of a page function.
function closeDialog(id) { $(id).close(); }
function showDialog(id) { $(id).showModal(); }
function clickById(id) { $(id).click(); }
function hideById(id) { $(id).style.display = 'none'; }
function hideWhenChecked(id, checked) { $(id).style.display = checked ? 'none' : ''; }
function enableIfChecked(id, checked) { $(id).disabled = !checked; }
function openInNewTab(url) { window.open(url, '_blank', 'noopener'); }
function scrollToTop() { scrollTo({ top: 0, behavior: 'smooth' }); }
function copyAndSay(text, okMsg, failMsg, okMs, failMs) { return copyText(text).then((ok) => toast(ok ? okMsg : failMsg, ok ? okMs : failMs)); }
function copyFromEl(id, okMsg, failMsg, okMs, failMs) { return copyAndSay($(id).textContent, okMsg, failMsg, okMs, failMs); }

registerActions({
  clickById, closeDialog, copyAndSay, copyFromEl, enableIfChecked, hideById, hideWhenChecked,
  openInNewTab, scrollToTop, showDialog,
});
