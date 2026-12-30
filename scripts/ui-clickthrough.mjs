#!/usr/bin/env node
/**
 * Click-through tests of the REAL web/index.html in headless Chrome, driven
 * by the screenshots' stubbed fleet (docs/deck/shot-data.mjs) plus a recorder
 * that remembers every request the page makes and answers mutations. Each
 * scenario does what a person does — presses, drags, opens — and asserts what
 * the page shows and what it asked the server for. Three of one week's five
 * UI reports were in paths no test touched (drag, the bulk bolt, the group
 * arrows, the schedule edit; 30th audit): this is the gate for those. The
 * scenarios are in scripts/ui/, run in the order UI_FILES (below) lists.
 *
 *   node scripts/ui-clickthrough.mjs           # all scenarios; exit 1 on a failure
 *   node scripts/ui-clickthrough.mjs --shuffle   # print a replayable seed; --shuffle=42 with the same --only replays it
 *   node scripts/ui-clickthrough.mjs --keep    # keep the work dir (the page + Chrome's DOM dump)
 *   node scripts/ui-clickthrough.mjs --check   # only check the scenario files (each parses, none left out
 *                                              # of UI_FILES, no name twice), with no Chrome
 *   node scripts/ui-clickthrough.mjs --only consoleTabs,phoneTasksFit --only 'consoleMath*'
 *       # those scenarios alone, in their usual order, after all the setup a full run does: a name, or
 *       # the start of names when it ends in *; given more than once or split at commas. A pattern that
 *       # picks no scenario stops the run before Chrome; a window none of them runs in is not opened.
 *
 * Needs docker or podman (headless Chrome runs in a throwaway container, as
 * the screenshots do); CONTAINER_CLI=podman picks podman, as the dev repo's
 * own runners do (rootless, no docker there). Results travel out of the page as a data attribute on
 * <html>, read from Chrome's --dump-dom.
 */
import { runChrome } from './ui-chrome-pipe.mjs';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPage } from './page-source.mjs';
import { pageWithScripts } from './inline-scripts.mjs';
import { sheetFormIds, sheetStarters } from './sheet-state.mjs';
import { joinScenarios, onlyPatterns, pickScenarios, readUiFiles, scenarioIndex, shuffleSeed, strayUiFiles, uiFileProblems, uiFilesIn } from './ui-scenarios.mjs';
import { checkReadShape, installRecorder, legacyRequests } from './ui-request-stub.mjs';
import { runPageServer } from './ui-page-server.mjs';
import { STUB } from '../docs/deck/shot-data.mjs';

// Headless Chrome, pinned to a digest so CI runs the image it was reviewed with
// (#46, 2026-10-09). ci.yml pulls the same one; test/workflowPins.test.ts checks
// they agree. Bumping it: docs/releasing.md, "Updating pinned actions and images".
// Fully qualified: podman refuses a short name it would have to guess the registry of.
const CHROME_IMAGE = 'docker.io/zenika/alpine-chrome@sha256:eb3378c1ed0079f94db054a5fe1aaa790a254ec0d6bbc67eda052420d86a179d';
const CONTAINER_CLI = process.env.CONTAINER_CLI || 'docker';
// Ten minutes for all UI work, including the server and any incomplete-DOM retries.
// CI also supplies minute 14 of its 15-minute job: slower checkout/install/pull
// consumes the available time, while the last minute is reserved for bounded teardown.
const interrupted = new AbortController();
const limit = Math.min(10 * 60_000, process.env.HB_UI_DEADLINE_MS ? Number(process.env.HB_UI_DEADLINE_MS) - Date.now() : Infinity);
if (!Number.isFinite(limit) || limit <= 0) throw new Error('UI job deadline already expired or invalid');
const deadline = setTimeout(() => interrupted.abort(new Error('overall UI deadline reached')), limit);
deadline.unref();
for (const [signal, n] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) {
  process.once(signal, () => { process.exitCode = 128 + n; interrupted.abort(new Error(signal)); });
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const keep = process.argv.includes('--keep');
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
/** The stub's line that sets the version (docs/deck/shot-data.mjs), left out here: the page reads it from its meta tag. */
const STUB_SETS_VERSION = "window.HATCHABOT_VERSION = '__VERSION__';";
const icon = `data:image/png;base64,${readFileSync(join(root, 'web', 'icons', 'icon-192.png')).toString('base64')}`;
// The page with its scripts (web/app/, HB-0811) in place, each still a script of its own: the file
// opens here as file://, and the join page in a srcdoc frame, where an address names nothing.
// Exercise the interval after start.js while the last script is still downloading.
const beforeStartScript = `$('v2ReportLink').click();
window.__earlyReportClick = [$('v2ReportLink').disabled, $('reportDlg').open];`;
const beforeInstallScript = `$('v2AvatarBtn').click();
window.__earlyAccountClick = [$('v2AvatarBtn').disabled, $('v2AcctPop').hidden];`;
const page = pageWithScripts(readFileSync(join(root, 'web', 'index.html'), 'utf8'), name => {
  const code = readFileSync(join(root, 'web', 'app', name), 'utf8');
  if (name === 'start.js') return beforeStartScript + '\n' + code;
  return name === 'pwa.js' ? beforeInstallScript + '\n' + code : code;
}).replaceAll('src="/icons/icon-192.png"', `src="${icon}"`);
// The invite page, for the scenarios that open it in a frame; as JSON with no "<" so it cannot end the <script> it sits in.
const joinPage = JSON.stringify(readPage(join(root, 'web', 'join.html'))).replaceAll('<', '\\u003c');
// What a page from before an upgrade gets for each of its scripts (web/upgraded.js, HB-0894), the same way.
const upgradedScript = JSON.stringify(readFileSync(join(root, 'web', 'upgraded.js'), 'utf8')).replaceAll('<', '\\u003c');
// What the agent sheet's race tables must cover (HB-0644), from the page's scripts: worked out here, since a top-level const
// is not the window's to list. The same way, as JSON.
const sheetStartersJson = JSON.stringify(sheetStarters(
  readdirSync(join(root, 'web', 'app')).filter((f) => f.endsWith('.js')).map((f) => ({ name: `web/app/${f}`, code: readFileSync(join(root, 'web', 'app', f), 'utf8') })),
  { formIds: sheetFormIds(readFileSync(join(root, 'web', 'index.html'), 'utf8')) })).replaceAll('<', '\\u003c');

/** Wraps the stub's fetch: records every call, lets a scenario override any GET, answers mutations. */
const RECORDER = `(() => {
  // The page's own forever loops, started as its scripts load: the console's read mark every 20 s and the
  // manager's proposals every 4 s (web/app/console.js, cards.js). Under virtual time Chrome runs on through
  // them whenever a scenario waits on real work (a body read, a frame load) with no shorter timer due, 4 s a
  // firing as fast as they fire, so one scenario or another took tens to over a thousand virtual seconds
  // from run to run (HB-1306). Noted here; the scenarios stop them, as they stop the poll, and tick by hand.
  const nativeInterval = window.setInterval;
  window.__pageLoops = [];
  window.setInterval = function (...args) { const id = nativeInterval.apply(window, args); window.__pageLoops.push(id); return id; };
  document.addEventListener('DOMContentLoaded', () => { window.setInterval = nativeInterval; }, { once: true });
  (${installRecorder.toString()})(window, ${JSON.stringify(legacyRequests)}, ${checkReadShape.toString()});
  // __confirmAnswer: true or false, or a function of the question asked, called once its words are in __confirms.
  const confirmSays = (text) => { window.__confirms.push(text); return typeof window.__confirmAnswer === 'function' ? window.__confirmAnswer(text) : window.__confirmAnswer; };
  window.confirm = confirmSays;
  // The page's own confirm() (askConfirm, HB-1626), answered the same way, by pressing its Yes or No once it opens:
  // window.confirm is asked, so a scenario answers it as it answered confirm( before (__confirmAnswer, or a
  // window.confirm of its own). Its own prompt() (askText, the same dialog with its field shown) is answered by
  // window.prompt, called with the question and the field's value as the page's prompt( was: what it gives is typed
  // and Yes pressed, null presses No. So a scenario answers it as it answered prompt( before: window.__promptAnswer,
  // or a window.prompt of its own. window.__confirmByHand = true leaves either open, for a scenario that answers it itself.
  document.addEventListener('DOMContentLoaded', () => {
    const dlg = document.getElementById('confirmDlg');
    if (dlg) new MutationObserver(() => {
      if (!dlg.open || window.__confirmByHand) return;
      const text = document.getElementById('confirmText').textContent, field = document.getElementById('confirmField');
      if (field && !field.hidden) {
        const typed = window.prompt(text, field.value);
        if (typed === null || typed === undefined) { document.getElementById('confirmNo').click(); return; }
        field.value = String(typed);
        document.getElementById('confirmYes').click();
        return;
      }
      document.getElementById(window.confirm(text) ? 'confirmYes' : 'confirmNo').click();
    }).observe(dlg, { attributes: true, attributeFilter: ['open'] });
  }, { once: true });
  window.prompt = () => window.__promptAnswer ?? null;
  window.alert = () => {};
  // A dialog's close event: Chromium sends it with the next animation frame, which a headless page
  // under virtual time draws now and then, so a dialog closed in one scenario heard of it in a later
  // one, often minutes of virtual time on (measured: most of them did), and its handler cut into that
  // scenario's work: the sheet's close cleared v2SheetNotes between an editor's two picks, a console's
  // moved the console ticket under an open waiting on it (HB-1280, HB-1295). And a scenario that waited
  // on what the event ends (a choice closed by close() answers when its dialog's close event comes) ran
  // virtual time on until a frame came: from none to over two thousand virtual seconds, run to run
  // (HB-1306). Each close() is owed its event, and it is sent a frame's time on (16 ms), as a browser
  // that draws would send it; window.__settleDialogs(), after every scenario, sends any still owed, and
  // the real one is dropped when it comes. The real event carries its close()'s time as its timeStamp:
  // that is how it is known. A close event a scenario sends itself stands for the one owed; one it sends
  // after the owed one was sent, on a dialog still closed, would be a second for one close(), and is
  // dropped (a scenario that waits a frame or more between the two: early). On a dialog open again it is a
  // late one sent on purpose, and goes through.
  const nativeClose = HTMLDialogElement.prototype.close, owed = new Map(), told = new Map(), early = new Map(), ours = new WeakSet();
  const nativeTimeout = window.setTimeout;
  const list = (map, d) => map.get(d) || map.set(d, []).get(d);
  const take = (map, d, at) => { const l = map.get(d) || [], i = l.findIndex((t) => Math.abs(t - at) < 0.5); if (i >= 0) l.splice(i, 1); return i >= 0; };
  const send = (d, at) => { list(told, d).push(at); const e = new Event('close'); ours.add(e); d.dispatchEvent(e); };
  HTMLDialogElement.prototype.close = function (...args) {
    const was = this.open, at = performance.now();
    const r = nativeClose.apply(this, args);
    if (was && !this.open) {
      list(owed, this).push(at);
      nativeTimeout.call(window, () => { if (take(owed, this, at)) { send(this, at); list(early, this).push(at); } }, 16);
    }
    return r;
  };
  for (const m of ['show', 'showModal']) {
    const native = HTMLDialogElement.prototype[m];
    HTMLDialogElement.prototype[m] = function (...args) { early.delete(this); return native.apply(this, args); };
  }
  window.addEventListener('close', (e) => {
    const d = e.target;
    if (!(d instanceof HTMLDialogElement) || ours.has(e)) return;
    if (!e.isTrusted) {
      const l = owed.get(d), sent = early.get(d);
      if (l && l.length) list(told, d).push(l.shift());
      else if (sent && sent.length && !d.open) { sent.shift(); e.stopImmediatePropagation(); }
      return;
    }
    if (take(told, d, e.timeStamp)) e.stopImmediatePropagation(); // its scenario has had it
    else take(owed, d, e.timeStamp);
  }, true);
  window.__settleDialogs = () => {
    early.clear();
    let sent = 0;
    for (const [d, l] of owed) while (l.length) { send(d, l.shift()); sent++; }
    return sent;
  };
  // Headless Chrome under virtual time draws no frames (2026-11-08): no requestAnimationFrame callback
  // runs and no ResizeObserver reports. window.__frame() stands in for one, in a browser's order: the
  // frame callbacks waiting run, then each ResizeObserver hears of the boxes it watches whose size has
  // changed (all of them, the first time), with the page's own callback.
  const nativeFrame = window.requestAnimationFrame.bind(window), NativeRO = window.ResizeObserver, waiting = new Map();
  let frames = 0;
  window.requestAnimationFrame = (f) => { const id = ++frames, run = (at) => { if (waiting.delete(id)) f(at); }; waiting.set(id, run); nativeFrame(run); return id; };
  window.cancelAnimationFrame = (id) => { waiting.delete(id); };
  const watchers = [];
  if (NativeRO) window.ResizeObserver = class extends NativeRO {
    constructor(cb) { super(cb); this.cb = cb; this.sizes = new Map(); watchers.push(this); }
    observe(el, o) { super.observe(el, o); if (!this.sizes.has(el)) this.sizes.set(el, null); }
    unobserve(el) { super.unobserve(el); this.sizes.delete(el); }
    disconnect() { super.disconnect(); this.sizes.clear(); }
  };
  window.__frame = () => {
    for (const run of [...waiting.values()]) run(performance.now());
    for (const o of watchers) {
      const entries = [];
      for (const [el, was] of o.sizes) {
        const cs = getComputedStyle(el), px = (k) => parseFloat(cs[k]) || 0;
        const w = Math.max(0, el.clientWidth - px('paddingLeft') - px('paddingRight')), h = Math.max(0, el.clientHeight - px('paddingTop') - px('paddingBottom'));
        if (w + 'x' + h === was) continue;
        o.sizes.set(el, w + 'x' + h);
        entries.push({ target: el, contentRect: new DOMRectReadOnly(0, 0, w, h) });
      }
      if (entries.length) o.cb(entries, o);
    }
  };
})();`;

/**
 * The scenarios run inside the page once it has painted: page code in scripts/ui/, each file a plain
 * script with no imports (scripts/ui-scenarios.mjs), joined in this order into one function. The order
 * is the order they run in: it is written here, not read from the folder, so it cannot change by
 * accident. Each scenario is a name and an async body in T (the desktop window's suite), P (the phone
 * widths') or L (a rotated phone's); shared.js, first, is the toolkit they all use (until, eq, ok,
 * calls, sleep, tile…), and run.js, last, runs the suite of the window's size and reports.
 */
const UI_FILES = [
  'shared.js', // the toolkit, and the page's poll and forever loops stopped; defines auditHold
  'first-suite.js', // const T: the suite as it began and grew: home, View by, drag, the browser panel, groups, bulk, archive, schedule, settings, images, backups, cards, usage
  'data-files-context.js', // the 2026-10-23 list: the Data tab, Files, the console opening at once, own bots only, Context now
  'page-dialogs-and-sharing.js', // dialogs, sign-out, web chat, shared copies, inbox and invitations
  'pages-chat-skills-console.js', // skills, voice, the console (math, approvals, tabs), chat sharing and health
  'second-factor-and-import.js', // second factor, public access and template import
  'machine-and-model-defaults.js', // new-device notices, compressed swap and default models for new agents
  'activity.js', // View by → Activity: Unread and each agent's last line
  'costs.js', // cost badges and View by → Cost; defines tipText, costFixture, costCleanup
  'steward-budgets-adopt-apps.js', // the token steward, budgets, Adopt, apps and connections; defines withAgents, agentsCleanup
  'runners-and-browsers.js', // what the server could not do is said; the page's own confirm dialog
  'capability-alerts.js',
  'one-interface.js', // what only the classic look had, on the home screen; the keyboard
  'operations.js', // long operations: Working on, Activity's rows, recovery, readiness
  'access.js', // what each agent can reach, Alerts, the problem report; defines accOv, accRow
  'agent-files.js', // an agent's files: the editor, snapshots and revert, the viewer's links at the public address
  'agent-lifecycle.js', // copying, archiving, deleting and rebuilding an agent; a plan for a new one
  'agent-sheet-edits.js', // the agent sheet: an edit holds the redraw and stays across tabs; answers land on their agent
  'setup-values-and-apps.js', // an agent's setup values and the setup form; its apps
  'sheet-races.js', // the agent sheet's saves and reads raced against another agent's (HB-0644); defines sheetRace
  'settings.js', // ⚙ Settings: Backups, automatic rebuilds, the operator profile, the voice key, the bot inventory
  'ai-sources.js', // Settings → AI: sources, extra models, costs, sharing on an invite, moving agents, Recover context
  'agent-classes.js', // agent classes, and changes made to many agents at once
  'agent-messaging.js', // an agent's channels, a spare bot, group chats and rooms, a knock
  'runtime-images.js', // runtime and derived images: Try, Promote, a pin, a derived build's log
  'sign-in-and-accounts.js', // sign-in, a session's end and its one-time codes and prompts, another account, the roster
  'web-chat.js', // web chat: sent, refused, kept and read back; a guest's chat
  'join-page.js', // the join page (web/join.html) in a frame
  'public-access.js', // the public address: the setup guide's tailscale serve, a failed turn-on's leftover
  'adopt-bot-handover.js', // Adopt's bot hand-over: an agent kept when its end is not known; a pasted token
  'held-reads.js', // answers that come back out of order; defines heldReads
  'later-fixes.js', // single fixes since, each with its scenario; a desktop scenario with no better place goes at the end
  'two-pages.js', // what one page saves while another is open
  'phone.js', // const P: what has to fit a phone, run at 360 and 390 px
  'bulk-detach.js', // desktop and phone: detaching chat apps from selected agents
  'find.js', // Find a conversation, on desktop and phone
  'release-notes.js', // the installed changelog from the home footer, on desktop and phone
  'landscape.js', // const L: a rotated phone
  'run.js', // runs the window's suite, scenario by scenario, and reports
];
const uiDir = join(root, 'scripts', 'ui');
// The listed files there, in the listed order (one listed and not there is said below, with the rest).
const uiFiles = readUiFiles(uiDir, UI_FILES.filter((f) => existsSync(join(uiDir, f))));
// The scenarios are code run in the page: a syntax error there (a merge once dropped a closing brace)
// made Chrome report nothing at all, and of two scenarios with one name the object kept only the last,
// so the first never ran (2026-10-09). Each is said with its file and line, before Chrome starts.
{
  const problems = uiFileProblems(UI_FILES, uiFiles, uiFilesIn(uiDir), strayUiFiles(uiDir));
  if (problems.length) {
    console.error(`The click-through's scenarios (scripts/ui/) have ${problems.length} problem${problems.length === 1 ? '' : 's'}:\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
}
// --only: the scenarios picked, or null for all of them. The rest stay defined (one may call another).
const picked = (() => {
  const { patterns, missing, stray } = onlyPatterns(process.argv.slice(2));
  if (missing) { console.error('--only needs a scenario name (or the start of names, ending in *)'); process.exit(1); }
  if (stray.length) { console.error(`${stray.join(', ')}: not an option's value — give several scenarios as --only a,b or --only a --only b`); process.exit(1); }
  if (!patterns.length) return null;
  const { picked: some, unmatched } = pickScenarios(scenarioIndex(uiFiles), patterns);
  if (unmatched.length) { console.error(`--only: ${unmatched.join(', ')} ${unmatched.length === 1 ? 'matches' : 'match'} no scenario in scripts/ui/ (a name in full, or the start of names ending in *)`); process.exit(1); }
  console.log(`--only: ${some.length} scenario${some.length === 1 ? '' : 's'}: ${some.map((s) => s.name).join(', ')}`);
  return some;
})();
const seed = shuffleSeed(process.argv.slice(2));
if (seed !== undefined) console.log(`Replay the scenario order with --shuffle=${seed}`);
const SCENARIOS = joinScenarios(uiFiles, picked?.map((s) => s.name), seed);
if (process.argv.includes('--check')) {
  console.log(`${scenarioIndex(uiFiles).length} scenarios in ${uiFiles.length} files of scripts/ui/: each file parses, none is left out of UI_FILES, no name is used twice`);
  process.exit(0);
}
// The same pinned browser and CI gate. --only keeps the selected broad scenarios.
const serverOnly = process.argv.includes('--server-only');
let work;
// The work dir goes however the run ends (HB-1310), unless --keep asks for it: at an exit, and at a
// signal (Ctrl-C, a timeout's or a runner's stop), which ends the Chrome container under way first.
// Each Chrome run is waited on without blocking (runChrome), so a signal is heard while one runs: a
// run killed in the middle of one left its folder, 141 of them on the dev machine.
const removeWork = () => {
  if (keep || !work) return;
  try { rmSync(work, { recursive: true, force: true }); } catch (err) { console.error(`could not remove ${work}: ${err.message}`); }
};
process.on('exit', removeWork);
try {
  if (serverOnly || (!picked && process.argv.includes('--with-server'))) {
    await runPageServer(CONTAINER_CLI, CHROME_IMAGE, interrupted.signal);
    interrupted.signal.throwIfAborted();
  }
  if (serverOnly) process.exit(0);
  work = mkdtempSync(join(tmpdir(), 'hb-ui-'));
  // Only this scenario needs an HTTP origin. Its fixture and the browser
  // share container loopback, so nothing listens on the machine running CI.
  const cacheTest = !picked || picked.some(s => s.name === 'consoleLaunchAfterUpgrade');
  if (cacheTest) {
    const fixture = join(root, 'scripts', 'fixtures', 'console-upgrade');
    const cacheRoot = join(work, 'console-cache');
    cpSync(fixture, cacheRoot, { recursive: true });
    chmodSync(join(cacheRoot, 'serve.sh'), 0o755);
    chmodSync(join(cacheRoot, 'check.html'), 0o644);
  }
  // Real renderer assets, served only from this throwaway fixture. Fonts remain local too.
  const mathAssets = join(work, 'math'), katexAssets = join(root, 'node_modules', 'katex', 'dist');
  mkdirSync(mathAssets, { mode: 0o755 });
  for (const file of ['katex.min.js', 'katex.min.css']) {
    cpSync(join(katexAssets, file), join(mathAssets, file));
    chmodSync(join(mathAssets, file), 0o644);
  }
  cpSync(join(katexAssets, 'fonts'), join(mathAssets, 'fonts'), { recursive: true });
  for (const file of ['control-ui-math-source.js', 'control-ui-math.js', 'control-ui-math.css']) {
    cpSync(join(root, 'web', file), join(mathAssets, file));
    chmodSync(join(mathAssets, file), 0o644);
  }
  // hb-ui=classic and ?ui=classic (below): opened as a browser that had chosen the classic look (scenario classicMap).
  // The version as the server writes it into the page: a meta tag web/app/core.js reads (versionMarkup in
  // src/api/machine/pageRoutes.ts, HB-0812), not the stub's global, so the page's own reading of it is what is checked.
  if (!STUB.includes(STUB_SETS_VERSION)) throw new Error('ui-clickthrough: the stub no longer sets the version with ' + STUB_SETS_VERSION);
  const head = `<head><meta name="hatchabot-version" content="${version}"><script>localStorage.setItem('theme','light'); localStorage.setItem('hb-ui','classic')</script><script>${STUB.replace(STUB_SETS_VERSION, '')}</script><script>${RECORDER}</script><script>window.__joinPage = ${joinPage}</script><script>window.__upgradedScript = ${upgradedScript}</script><script>window.__sheetStarters = ${sheetStartersJson}</script>`;
  const tail = `<script>setTimeout(() => { ${SCENARIOS} }, 2500)</script></body>`;
  // Replacer functions: a bare string is a pattern to replace(), and `$'` inside the scenarios meant "the rest of the page".
  writeFileSync(join(work, 'page.html'), page.replace('<head>', () => head).replace('</body>', () => tail));
  // Chrome's container runs as its own user (uid 1000); a private temp folder
  // owned by another uid (GitHub's runner is 1001) left it a blank page, and
  // "the page never reported" (2026-10-09). The page holds only test data.
  chmodSync(work, 0o755);
  chmodSync(join(work, 'page.html'), 0o644);
  // The page is opened four times: a desktop window runs the suite, and two
  // phone-wide ones run the checks of what has to fit a phone screen (the P
  // suite, picked by the window's width; Chris, 2026-10-23): 360 px, most
  // Android phones (the header with Inbox broke there only, HB-0605), and
  // 390 px, an iPhone (HB-0615 asked for both). A rotated phone also checks its device insets.
  // Each window runs one suite (run.js picks it by the size): with --only, one that runs none of the
  // scenarios picked is not opened.
  let failed = 0, total = 0;
  // Maximum silence per scenario (or page load). The phone sweep visits every
  // screen in one scenario; landscape covers a few controls and gets a shorter wait.
  for (const [label, size, suite, seconds] of [['desktop', '1400,1000', 'T', 60], ['phone 360', '360,800', 'P', 90], ['phone 390', '390,844', 'P', 90], ['phone landscape', '844,390', 'L', 30]]) {
    const want = picked?.filter((s) => s.suite === suite).map((s) => s.name);
    if (want && !want.length) continue;
    let dom = '';
    // The attribute, not the words: the page's own script names it too.
    for (let tries = 1; !/data-ui-done="/.test(dom) && tries <= 3; tries++) {
      // Virtual time, 2 h of it: Chrome fast-forwards it while the page waits
      // on real work (a blob read, a decompression), by minutes a time while a
      // timer is pending (measured 2026-10-23) — 30 min ran out on the dev
      // runner, and the page reported nothing (also seen 2026-10-09). A page
      // that still runs out names the scenario it was on (data-ui-running).
      dom = await runChrome(CONTAINER_CLI, [
        '--rm', '--shm-size=1g', '-v', `${work}:/w`,
        ...(cacheTest && suite === 'T' ? ['--network', 'none', '--entrypoint', '/bin/sh', CHROME_IMAGE, '-ec',
          'busybox nc -ll -p 18765 -e /w/console-cache/serve.sh & exec "$(command -v chromium-browser || command -v chromium)" "$@"', 'sh'] : [CHROME_IMAGE]),
        '--no-sandbox', '--headless', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars', '--enable-logging=stderr',
        // A profile folder of its own, inside the container (a new container each run, so a new folder): with
        // none, headless Chrome runs off the record, and Chromium logs no console message of an off-the-record
        // page, so the page's data-ui-running markers never reached the stall timer and each window's limit
        // timed its whole suite, which the desktop's outgrew on a loaded runner (HB-2088). runChrome now
        // refuses a finished page that reported scenarios and sent none. A profile may start its own
        // background services: the server flows' flags keep them off.
        '--user-data-dir=/tmp/hb-ui-profile', '--no-first-run', '--disable-background-networking',
        '--disable-component-update', '--disable-sync', '--disable-extensions',
        `--window-size=${size}`, '--virtual-time-budget=7200000', '--dump-dom', 'file:///w/page.html?ui=classic',
      ], { label, timeoutMs: seconds * 1000, signal: interrupted.signal, requireMarkers: true });
    }
    if (keep) writeFileSync(join(work, `dom-${label.replace(' ', '-')}.html`), dom);
    const m = /data-ui-results="([^"]*)"/.exec(dom);
    if (!m) throw new Error(`the page never reported (no data-ui-results in the ${label} DOM dump${keep ? `; see ${work}/dom-${label.replace(' ', '-')}.html` : '; run with --keep'})`);
    const results = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')); // &amp; last: an unescape in the other order turns "&amp;lt;" into "<" (CodeQL js/double-escaping)
    const done = /data-ui-done="(\d+)"/.exec(dom);
    const running = /data-ui-running="([^"]*)"/.exec(dom);
    const on = label === 'desktop' ? '' : ` (${label})`;
    if (!done) { failed++; total++; console.log(`✗ ${running?.[1] ?? '(unknown)'}${on} — the page ran out of virtual time on it (${results.length} scenarios reported before it)`); }
    else if (done[1] > 3600) {
      const costly = [...results].sort((a, b) => (b.secs ?? 0) - (a.secs ?? 0)).slice(0, 8).map((r) => `${r.name} ${r.secs} s`);
      console.log(`(the ${label} run used ${done[1]} s of its 7200 s of virtual time; the most: ${costly.join(', ')})`);
    }
    for (const r of results) {
      total++;
      if (r.ok) console.log(`✓ ${r.name}${on}`);
      else { failed++; console.log(`✗ ${r.name}${on} — ${r.error}${r.detail ? `\n    ${r.detail.split('\n').join('\n    ')}` : ''}`); }
    }
    // A scenario picked that the page did not report, though it finished, did not run: said, not passed over.
    for (const name of done && want ? want.filter((n) => !results.some((r) => r.name === n)) : []) { failed++; total++; console.log(`✗ ${name}${on} — picked by --only, and the page did not run it`); }
  }
  console.log(`${total - failed}/${total} passed${keep ? ` · kept ${work}` : ''}`);
  process.exitCode = failed ? 1 : 0;
} catch (err) {
  if (!interrupted.signal.aborted) throw err;
  process.exitCode ||= 1;
  console.error(err.message);
} finally {
  clearTimeout(deadline);
  removeWork();
}
