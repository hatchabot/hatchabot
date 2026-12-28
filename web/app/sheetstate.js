// One mounted pane owns its controls, pending requests, questions and edit baseline.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: AgentSheetSession, ScheduleSheetSession, agentPrefix, forAgent, SHEET_BUTTONS, sheetButton, sheetFill, sheetRead, sheetSave */
/**
 * "Its name: " before what is said about an agent that is not the one shown (the agent's
 * sheet, or the classic edit dialog); nothing for the one shown. An answer that comes back
 * after another agent was opened says whose it is (HB-0584, HB-0587, HB-0590).
 */
function agentPrefix(id) {
  const shown = $('v2AgentDlg').open ? v2AgentId : null;
  return shown === id ? '' : `${agents.find(x => x.id === id)?.name || 'The agent'}: `;
}

/** Bind callbacks and questions to this opening, including when the same agent reopens. */
function forAgent(forId, latest = null) {
  const session = sheetSession;
  const mine = () => !!session && session.id === forId && session.active && (!latest || latest());
  const shown = () => mine() && $('v2AgentDlg').open && !!session.field('editErr');
  const say = (text, ms) => { if (session?.id === forId && session.active) toast(agentPrefix(forId) + text, ms); };
  return {
    id: forId, mine, shown, say, signal: session?.lifetime.signal,
    request: (path, opts) => {
      if (!session || session.id !== forId) throw new DOMException('The pane was closed.', 'AbortError');
      return session.request(path, opts);
    },
    prompt: (text, opts) => askText(text, { ...opts, signal: session.lifetime.signal }),
    confirm: (text, opts) => mine() && session.confirm(text, opts),
    draw: (fn) => mine() ? fn() : undefined,
    fill: (where, fn) => mine() ? sheetFill(where, fn) : undefined,
    fail: (e, ms = 9000) => { if (shown()) $('editErr').textContent = e.message; else say(e.message, ms); },
  };
}
/**
 * A press in the edit forms (a save, or a test): its handle (forAgent) for the agent they are
 * filled for now, and, in `where`, the controls whose values it sends. Once the save has worked,
 * f.saved() notes those values as saved, for that agent only and only where no fill came after
 * the press (v2SheetSaving). Not for a save whose success draws its controls again: that drawing
 * notes them. f.hold(button) turns the forms' button off while its request is out, and f.done(),
 * in its finally, gives it back (sheetPress): returns f.
 * f.redraws(list): the save's answer is the agent's whole `list` (its folders and repos, 'data';
 * its variables, 'env'), and its f.draw and f.fill draw nothing once a later save of that list
 * for the agent has answered first: else an older list was drawn over the newer (HB-1485). Out
 * until f.done(); f.busy(list) says whether a save of it is out for the agent. Returns f.
 */
function sheetSave(...where) {
  const f = forAgent(sheetSession?.id), saved = v2SheetSaving(...where), ends = [];
  const { listSaves } = sheetSession;
  f.saved = () => saved(f.id);
  f.hold = (button) => { ends.push(sheetPress(button, f.id)); return f; };
  f.done = () => { for (const end of ends.splice(0)) end(f.mine()); };
  f.busy = (list) => (listSaves.get(`${list} ${f.id}`)?.out ?? 0) > 0;
  f.redraws = (list) => {
    const key = `${list} ${f.id}`, s = listSaves.get(key) ?? { out: 0 };
    listSaves.set(key, s);
    // Each press a turn of the list's (latest): its answer is drawn only while newer than any of the list's answered so
    // far, worked out once, when it is first drawn (answered()).
    const turn = latest(`sheetList ${key}`);
    s.out++;
    let out = true;
    // None out: no older answer can come.
    ends.push(() => { if (!out) return; out = false; if (--s.out === 0 && listSaves.get(key) === s) listSaves.delete(key); });
    const { draw, fill } = f;
    f.draw = (fn) => (turn.answered() ? draw(fn) : undefined);
    f.fill = (where, fn) => (turn.answered() ? fill(where, fn) : undefined);
    return f;
  };
  return f;
}
/** A held button also respects its control-specific lock when the press ends. */
const MODEL_WAITS_ON_SOURCE = 'Apply the source change first (Use this, above), then pick a model.';
/**
 * Each of the forms' buttons a press holds, and its own lock: why it stays off for the agent
 * (`id`) whose forms are filled, with none of its presses out (null: none).
 */
const SHEET_BUTTONS = {
  // A source picked in the menu and not applied: a model is pinned against the agent's current source (audit #050).
  modelBtn: (id) => !sourceAsSaved(id),
  // Its file has not loaded for this agent: an empty or older editor's Save wrote over the file (night review, 2026-09-27).
  editSaveBtn: (id) => sheetSession.editLoaded?.agentId !== id,
  // No account left to attach, or the list still loading.
  connAttachBtn: () => !$('connAttachPick').value,
  // Its list of agents to ask not loaded, or read again since: its ticks would not be a link as it is (HB-1582).
  peerApplyBtn: (id) => sheetSession.peersLoadedFor !== id || !sheetSession.peersCurrent?.(),
  // Nobody of this agent's to share it with read, or that read not the latest (loadWebChatPeople, HB-1489).
  tgShareBtn: (id) => sheetSession.sharePeopleFor?.id !== id || !sheetSession.sharePeopleFor.current(),
};
/** The hint a button shows while its lock holds, and none while it does not: set with the lock, never by hand. */
const SHEET_HINTS = { modelBtn: MODEL_WAITS_ON_SOURCE };
/** A shared button as the agent `id` has it: off while a press of it for that agent is out, or while its lock holds. */
function sheetButton(button, id) {
  const el = $(button);
  if (!el) return;
  const locked = !!SHEET_BUTTONS[button]?.(id);
  el.disabled = (sheetSession.presses.get(button) ?? 0) > 0 || locked;
  if (button in SHEET_HINTS) el.title = locked ? SHEET_HINTS[button] : '';
}
/**
 * A press of a shared button for agent `id`: noted, and the button off. What it returns ends it
 * once its answer came, the note taken away; `shown`: the forms (or the Schedule form) are still
 * that agent's, and the button is set for it (sheetButton), else left as the agent shown has it.
 */
function sheetPress(button, id) {
  const presses = sheetSession.presses;
  const key = button;
  presses.set(key, (presses.get(key) ?? 0) + 1);
  const el = $(button);
  if (el) el.disabled = true;
  let out = true;
  return (shown) => {
    if (!out) return;
    out = false;
    const left = presses.get(key) - 1;
    if (left > 0) presses.set(key, left); else presses.delete(key);
    if (shown) sheetButton(button, id);
  };
}
/**
 * A read into the edit forms: its handle (forAgent) for the agent they are filled for now, whose
 * answer goes in only while it is the latest of its kind. `latest` names what is read (numbered
 * here, in sheetReads), or is a test of its own that no later read of it was asked (a turn's ok:
 * latest('editFile'), latest('imagePicker')), or is the sharing list read into (an element: its sharingRead, for this agent).
 */
function sheetRead(latest) {
  if (typeof latest === 'string') {
    const reads = sheetSession.reads;
    const what = latest, gen = (reads.get(what) ?? 0) + 1;
    reads.set(what, gen);
    latest = () => reads.get(what) === gen;
  } else if (latest && typeof latest === 'object') latest = sharingRead(latest, sheetSession?.id); // the list's element
  return forAgent(sheetSession?.id, latest);
}
/**
 * A fill of the sheet's forms: fn puts the page's values in, and what `where` (ids or elements,
 * of controls or of what holds them) then holds is as filled: its baseline, not an edit, and its
 * form revision moves on (v2SheetBaseline). Every fill notes its baseline this way, on every path
 * fn takes; an answer drawn in goes through a handle's fill, which refuses a stale one first.
 */
function sheetFill(where, fn) {
  const r = fn();
  v2SheetBaseline(...where);
  return r;
}

/** Work belongs to one mounted pane, even when the same agent and tab reopen. */
class AgentSheetSession {
  constructor(id, root, sheetLifetime = new AbortController()) {
    this.id = id;
    this.editParamsFills = 0;
    this.root = root;
    this.pending = new Map();
    this.baselines = new WeakMap();
    this.fills = new WeakMap();
    this.reads = new Map();
    this.presses = new Map();
    this.listSaves = new Map();
    this.sheetLifetime = sheetLifetime; // Shared by successive panes in the same agent’s open sheet.
    this.lifetime = new AbortController();
  }
  get active() { return !this.lifetime.signal.aborted && this.root.closest('dialog')?.open !== false; }
  confirm(text, opts) { return askConfirm(text, { ...opts, signal: this.lifetime.signal }); }
  async request(path, opts) {
    const { signal } = this.lifetime;
    if (!this.active) throw signal.reason ?? new DOMException('The pane was closed.', 'AbortError');
    const result = await api(path, { ...opts, signal });
    if (!this.active) throw signal.reason ?? new DOMException('The pane was closed.', 'AbortError');
    return result;
  }
  field(id) { return this.root.querySelector('#' + id); }
  reportError(e) { const el = this.field('editErr'); if (el) el.textContent = e.message; }
  cancel(key) { this.pending.get(key)?.controller.abort(); }
  dispose({ keepSheet = false } = {}) {
    if (!keepSheet) this.sheetLifetime.abort();
    this.lifetime.abort();
    for (const key of this.pending.keys()) this.cancel(key);
    this.pending.clear();
    this.root.remove();
  }
  /** Keep the page's question order. Disposing this press answers its question with No. */
  askTask(signal, text, yes = 'OK', danger = false) {
    return askConfirm(text, { yes, danger, signal });
  }
  /** A repeated read replaces its predecessor. An outstanding press blocks a duplicate.
   * Check ownership even if an API or confirmation ignores cancellation. */
  async run(key, request, accept, { replace = false, button, question, failed, value } = {}) {
    if (!this.root.closest('dialog[open]') || (this.pending.has(key) && !replace)) return;
    this.cancel(key);
    const controller = new AbortController(), { signal } = controller;
    const work = { controller, value };
    this.pending.set(key, work);
    const current = () => !signal.aborted && this.root.closest('dialog[open]');
    try {
      await withBusy(button, async () => {
        if (question && (!await question(signal) || !current())) return;
        const answer = await request(signal);
        if (current()) await accept(answer);
      }, { current });
    } catch (e) {
      if (current()) {
        this.reportError(e);
        failed?.(e);
      }
    } finally {
      if (this.pending.get(key) === work) this.pending.delete(key);
    }
  }
}

/** The Schedule form also owns an editable task and the list it was read from. */
class ScheduleSheetSession extends AgentSheetSession {
  constructor(id, root) {
    super(id, root);
    this.tasks = [];
    this.listLoaded = false;
    this.notes = new Set();
    this.noteReach = true;
    this.editingId = null;
    this.emptyDraft = this.draft;
    this.baseline = this.emptyDraft;
  }
  get draft() {
    return { name: this.field('cronName').value, message: this.field('cronMsg').value,
      mode: this.field('cronMode').value, every: this.field('cronEvery').value,
      cron: this.field('cronExpr').value, tz: this.field('cronTz').value, notify: this.field('cronNote').checked };
  }
  /** Its form is not as it was put there. A task that Edit only opened is dirty all the same, which holds the redraw. */
  get edited() { return JSON.stringify(this.draft) !== JSON.stringify(this.baseline); }
  get dirty() { return !!this.editingId || this.edited; }
  snapshot() {
    return { id: this.id, draft: this.draft, baseline: this.baseline, editingId: this.editingId };
  }
  reportError(e) { this.field('cronErr').textContent = e.message; }
}
