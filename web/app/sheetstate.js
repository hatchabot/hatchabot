// web/app/sheetstate.js: the agent sheet's state core (HB-0644): "Its name: " before what is said about another agent (agentPrefix), whose the edit forms are and the handle a save or a read takes (forAgent, sheetSave, sheetRead), the lists a save draws again (sheetListSaves), the buttons a press holds (SHEET_BUTTONS, sheetButton, sheetPress), and a fill's baseline (sheetFill).
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: agentPrefix, forAgent, SHEET_BUTTONS, sheetButton, sheetFill, sheetPress, sheetRead, sheetSave */
/**
 * "Its name: " before what is said about an agent that is not the one shown (the agent's
 * sheet, or the classic edit dialog); nothing for the one shown. An answer that comes back
 * after another agent was opened says whose it is (HB-0584, HB-0587, HB-0590).
 */
function agentPrefix(id) {
  const shown = $('v2AgentDlg').open ? v2AgentId : $('editDlg').open ? editAgentId : null;
  return shown === id ? '' : `${agents.find(x => x.id === id)?.name || 'The agent'}: `;
}
/**
 * The agent sheet's view state (HB-0644). One set of edit forms serves every agent: the sheet's
 * tabs borrow them, and the classic edit dialog shows them. Whose they are, and which answers may
 * still go into them, is kept in three places and asked in one, forAgent:
 *   editAgentId   the agent they are filled for (prepareEdit fills them, and sets it);
 *   a request generation, per thing read into them: a later read of it refuses the answer to an
 *                 earlier one (sheetRead: sheetReads by name, or a read's own turn, latest('editFile'));
 *   a form revision, per control: its fills, counted (v2SheetFills), so a save notes what it sent
 *                 as saved only where nothing filled the control after the press (v2SheetSaving).
 * Every save in the forms starts with sheetSave() (forAgent, for an agent it is given) and every
 * read with sheetRead(): each reads editAgentId once, at the press, into its handle (its id).
 * scripts/sheet-state.mjs holds the page's scripts to this where it can see: no async function,
 * nor a function run later, reads editAgentId; after an await, nothing calls sheetFill or a
 * function that fills the forms, or touches the shared error box, but in a handle's draw or fill;
 * only sheetFill notes a baseline. The click-through races each save and read, and each other
 * async function that touches the forms, against another agent's sheet opened meanwhile
 * (sheetSavesStayWithTheirAgent, sheetReadsStayWithTheirAgent). So HB-0584 (one agent's folders
 * sent to another) and HB-0590 (one agent's model menu drawn for another), written again in those
 * shapes, fail a gate; what neither sees (an element taken before the await and written after, a
 * helper that picks the agent shown itself: the list is at the top of sheet-state.mjs) is for review.
 */
const sheetReads = new Map();
/**
 * What comes back from a change pressed in an agent's edit forms (its sheet's tabs of them, or
 * the classic edit dialog) is for the agent it was pressed for. By then another agent may be
 * open, another tab of its sheet, or nothing. Drawn into whichever forms were open, a legacy
 * folder's removal sent one agent's folders to another (HB-0584); written under forms out of
 * sight, an error was never seen. Every save and read asks this one helper, the one place an
 * answer is refused:
 *   id       the agent;
 *   mine()   the edit forms are still filled for it (no other agent's have been drawn in them),
 *            and, for a read, no later read of the same thing was asked (`latest`);
 *   shown()  and the person sees them: its sheet on a tab of them, or the classic dialog;
 *   draw(fn) fn draws the answer into its forms, only while they are its (and returns what fn does);
 *   fill(where, fn) the same, and what `where` then holds is as filled, not an edit (sheetFill);
 *   say(text, ms) a toast, its name before it unless it is the agent shown;
 *   fail(e)  under the forms while they are in sight, else said in a toast as say() is.
 */
function forAgent(forId, latest = null) {
  const mine = () => editAgentId === forId && (!latest || latest());
  const shown = () => mine() && ($('v2AgentDlg').open ? v2AgentId === forId && $('v2Pane').contains($('editErr')) : $('editDlg').open);
  const say = (text, ms) => toast(agentPrefix(forId) + text, ms);
  return {
    id: forId, mine, shown, say,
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
  const f = forAgent(editAgentId), saved = v2SheetSaving(...where), ends = [];
  f.saved = () => saved(f.id);
  f.hold = (button) => { ends.push(sheetPress(button, f.id)); return f; };
  f.done = () => { for (const end of ends.splice(0)) end(f.mine()); };
  f.busy = (list) => (sheetListSaves.get(`${list} ${f.id}`)?.out ?? 0) > 0;
  f.redraws = (list) => {
    const key = `${list} ${f.id}`, s = sheetListSaves.get(key) ?? { out: 0 };
    sheetListSaves.set(key, s);
    // Each press a turn of the list's (latest): its answer is drawn only while newer than any of the list's answered so
    // far, worked out once, when it is first drawn (answered()).
    const turn = latest(`sheetList ${key}`);
    s.out++;
    let out = true;
    // None out: no older answer can come.
    ends.push(() => { if (!out) return; out = false; if (--s.out === 0 && sheetListSaves.get(key) === s) sheetListSaves.delete(key); });
    const { draw, fill } = f;
    f.draw = (fn) => (turn.answered() ? draw(fn) : undefined);
    f.fill = (where, fn) => (turn.answered() ? fill(where, fn) : undefined);
    return f;
  };
  return f;
}
/** Per agent and list its saves draw again (f.redraws): how many are out. */
const sheetListSaves = new Map();
/**
 * The forms' buttons are shared too (HB-1484): one Rename, one Use this, one Add serve every agent.
 * A press turns its button off while its request is out; given back by hand in its finally, A's
 * answer turned it on under B's forms, opened meanwhile: B's model button came on over its "Apply
 * the source change first" (audit #050), and B's own save, still out, could be pressed again. So:
 *   a button's state is its agent's: off while a press of it for the agent the forms are filled
 *     for is out (sheetPresses, counted by button and agent), or while its own lock holds
 *     (SHEET_BUTTONS); on otherwise (sheetButton);
 *   a press notes itself and turns its button off (f.hold, sheetPress); its end takes its note
 *     away and sets the button as above only while the forms are still its agent's (f.done: f.mine()),
 *     so under B's forms A's answer leaves B's button as B has it: its lock, or B's own press;
 *   every fill for an agent sets each button as above for that agent (prepareEdit; the Schedule
 *     form's, prepareCrons), and so does each read that arms one (loadEditFile, loadPeers, the
 *     account picker, onEditProfileChange): B's sheet, opened while A's press is out, has its
 *     buttons on, not stuck off by A's press; A's opened again has its button off until A's answer;
 *   a lock is worked out from what the forms hold and what the agent has, never read back from the
 *     button, and its hint (SHEET_HINTS) is set with it.
 * scripts/sheet-state.mjs fails, after an await outside a handle's draw or fill, a button of the
 * edit dialog turned on or off by hand and a hold or a sheetButton() call; a hold or a press of
 * a button SHEET_BUTTONS does not list; and a hold that no finally of its function gives back.
 */
const sheetPresses = new Map();
const MODEL_WAITS_ON_SOURCE = 'Apply the source change first (Use this, above), then pick a model.';
/**
 * Each of the forms' buttons a press holds, and its own lock: why it stays off for the agent
 * (`id`) whose forms are filled, with none of its presses out (null: none).
 */
const SHEET_BUTTONS = {
  renameBtn: null, descBtn: null, paramSaveBtn: null, snapBtn: null, profileBtn: null,
  pathAddBtn: null, repoAddBtn: null, envAddBtn: null, agentSearchTestBtn: null,
  // A source picked in the menu and not applied: a model is pinned against the agent's current source (audit #050).
  modelBtn: (id) => !sourceAsSaved(id),
  // Its file has not loaded for this agent: an empty or older editor's Save wrote over the file (night review, 2026-09-27).
  editSaveBtn: (id) => editLoaded?.agentId !== id,
  // No account left to attach, or the list still loading.
  connAttachBtn: () => !$('connAttachPick').value,
  // Its list of agents to ask not loaded, or read again since: its ticks would not be a link as it is (HB-1582).
  peerApplyBtn: (id) => peersLoadedFor !== id || !peersCurrent?.(),
  // Nobody of this agent's to share it with read, or that read not the latest (loadWebChatPeople, HB-1489).
  tgShareBtn: (id) => sharePeopleFor?.id !== id || !sharePeopleFor.current(),
};
/** The hint a button shows while its lock holds, and none while it does not: set with the lock, never by hand. */
const SHEET_HINTS = { modelBtn: MODEL_WAITS_ON_SOURCE };
/** A shared button as the agent `id` has it: off while a press of it for that agent is out, or while its lock holds. */
function sheetButton(button, id) {
  const el = $(button);
  if (!el) return;
  const locked = !!SHEET_BUTTONS[button]?.(id);
  el.disabled = (sheetPresses.get(`${button} ${id}`) ?? 0) > 0 || locked;
  if (button in SHEET_HINTS) el.title = locked ? SHEET_HINTS[button] : '';
}
/**
 * A press of a shared button for agent `id`: noted, and the button off. What it returns ends it
 * once its answer came, the note taken away; `shown`: the forms (or the Schedule form) are still
 * that agent's, and the button is set for it (sheetButton), else left as the agent shown has it.
 */
function sheetPress(button, id) {
  const key = `${button} ${id}`;
  sheetPresses.set(key, (sheetPresses.get(key) ?? 0) + 1);
  const el = $(button);
  if (el) el.disabled = true;
  let out = true;
  return (shown) => {
    if (!out) return;
    out = false;
    const left = sheetPresses.get(key) - 1;
    if (left > 0) sheetPresses.set(key, left); else sheetPresses.delete(key);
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
    const what = latest, gen = (sheetReads.get(what) ?? 0) + 1;
    sheetReads.set(what, gen);
    latest = () => sheetReads.get(what) === gen;
  } else if (latest && typeof latest === 'object') latest = sharingRead(latest, editAgentId); // the list's element
  return forAgent(editAgentId, latest);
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
