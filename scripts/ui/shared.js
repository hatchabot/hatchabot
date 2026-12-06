  const results = [];
  // Checks refresh by hand; a timed poll mid-check made the suite flaky under load.
  window.__noAutoPoll = true; clearTimeout(pollTimer);
  // The page's forever loops too (RECORDER, HB-1306): scenarios call consoleSeenTick() and loadProposals() themselves.
  for (const id of window.__pageLoops) clearInterval(id);
  // A reload would end the check: another account signing in reloads the page (HB-0491), so the page's own is counted instead.
  window.__reloads = 0; pageReload = () => { window.__reloads++; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // The page's own long waits taken at once, each still asked for (HB-1306): Adopt looks at a new agent
  // every 3 s for up to 15 minutes, and a scenario that ran that wait through five times spent 4,680 of the
  // run's 7,200 virtual seconds on it. While run() runs, a page timer of a second or more fires at once;
  // the delays asked for are returned, so the scenario still checks how long the page would have waited.
  const fastWaits = async (run) => {
    const native = window.setTimeout, asked = [];
    window.setTimeout = function (f, ms, ...args) { if (Number(ms) >= 1000) { asked.push(Number(ms)); ms = 0; } return native.call(window, f, ms, ...args); };
    try { await run(); } finally { window.setTimeout = native; }
    return asked;
  };
  // 8 s: a condition that holds returns at once; a slow run of headless Chrome
  // (it happens) used to fail checks that were only late.
  // The setup form opens once the file's first bytes are read — real work, during which virtual
  // time can jump by minutes (2026-10-23): no deadline, the dialog's open attribute is observed.
  const formOpened = () => new Promise((r) => { if (paramFormDlg.open) return r(); const o = new MutationObserver(() => { if (paramFormDlg.open) { o.disconnect(); r(); } }); o.observe(paramFormDlg, { attributes: true, attributeFilter: ['open'] }); });
  const until = async (f, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = f(); if (v) return v; await sleep(50); } throw new Error('timed out waiting for ' + String(f).replace(/\s+/g, ' ').slice(0, 160)); };
  const calls = (method, re) => window.__calls.filter((c) => c.method === method && re.test(c.path));
  // An answer for a request a scenario holds, which says when the page is done with it: `await res.handled()` once
  // the page has read its body to the end (or a clone's: the page's sfFetch reads res.clone()) and run what follows
  // that read. A page that never reads it fails, saying so, after the wait (8 s); unless the scenario says a drop
  // unread is right ({ mayDrop: true }): then it is done once the page has had its turns (50 ms) with no read under
  // way, read or not. A check that a late answer changed nothing waits on this, not on a sleep(0): how far an answer
  // gets in one sleep(0) differs from runner to runner, and a check made before the page had read it passed
  // whatever the page then did with it (HB-1631).
  const trackedAnswer = (body, init, { mayDrop = false } = {}) => {
    let asked = 0, ended = 0;
    const track = (res) => {
      for (const k of ['json', 'text', 'arrayBuffer', 'blob', 'formData', 'bytes']) {
        if (typeof res[k] !== 'function') continue;
        const take = res[k].bind(res);
        res[k] = () => { asked++; return take().finally(() => { ended++; }); };
      }
      const copy = res.clone.bind(res);
      res.clone = () => track(copy());
      return res;
    };
    const handled = async (ms = 8000) => {
      const end = Date.now() + ms;
      do { await sleep(50); if (ended === asked && (asked > 0 || mayDrop)) return; } while (Date.now() < end);
      throw new Error(asked > ended ? 'the page was still reading an answer after ' + ms + ' ms'
        : 'the page never read an answer in ' + ms + ' ms: if dropping it unread is right, make it with trackedAnswer(body, init, { mayDrop: true })');
    };
    return Object.assign(track(new Response(body, init)), { handled });
  };
  // auditHold().once(re, method) holds the next request that matches until free().
  const auditHold = () => {
    const real = window.fetch, held = [];
    return {
      held,
      once: (re, method = 'GET') => { let armed = true; window.fetch = (input, init = {}) => {
        const url = String(typeof input === 'string' ? input : input.url);
        if (armed && (init.method || 'GET').toUpperCase() === method && re.test(url.split('?')[0])) { armed = false; return new Promise((res) => held.push(() => res(real(input, init)))); }
        return real(input, init);
      }; },
      free: async () => { window.fetch = real; while (held.length) held.shift()(); await sleep(150); },
      real,
    };
  };
  const eq = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(what + ': got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want)); };
  const ok = (what, cond) => { if (!cond) throw new Error(what); };
  // Native file/body reads and media events can finish after Chrome advances
  // virtual time. Observe their UI result; until() still checks real UI deadlines.
  const watchUi = (target, ready) => {
    let observer;
    const promise = new Promise(resolve => {
      const check = () => { if (ready()) { observer?.disconnect(); resolve(); } };
      observer = new MutationObserver(check);
      observer.observe(target, { attributes: true, childList: true, characterData: true, subtree: true });
      check();
    });
    return { promise, disconnect: () => observer.disconnect() };
  };
  const withSecondFactor = async (label, start, answer) => {
    ok(label + ': no prompt left by the previous operation', !sfPending && !sfDlg.open);
    const opened = watchUi(sfDlg, () => sfDlg.open);
    let work;
    try {
      work = Promise.resolve().then(start);
      await Promise.race([opened.promise, work.then(() => { throw new Error(label + ': finished without asking for the second factor'); })]);
      ok(label + ': the visible prompt belongs to a pending request', sfDlg.open && !!sfPending);
      await answer();
      await work;
    } finally {
      opened.disconnect();
      // close() alone reopens an unanswered prompt. Reject it and join its
      // caller before another scenario changes the API fixtures.
      sfDrop();
      await Promise.allSettled([work]);
    }
  };
  const byText = (sel, text) => [...document.querySelectorAll(sel)].find((el) => el.textContent.trim().includes(text));
  const skillReply = (selected = ['gog'], applied = ['gog'], extra = {}) => ({
    skills: [['gog', 'Google connections'], ['hatchabot-research', 'Research'], ['hatchabot-browser', 'Browser workflow'], ['hatchabot-writing', 'Writing'], ['hatchabot-planning', 'Planning']].map(([id, name]) => ({
      id, name, description: 'Curated instructions for ' + name.toLowerCase() + '.', requirements: id === 'gog' ? ['A connected Google account'] : id === 'hatchabot-browser' ? ['An enabled browser'] : [],
      version: '1', selected: selected.includes(id), applied: applied === null ? null : applied.includes(id),
      trial: { title: 'Practice with sample material', prompt: 'Revise the made-up sample without sending it.' },
    })),
    selected, applied, managed: true, pending: applied === null || JSON.stringify(selected) !== JSON.stringify(applied), canEdit: true,
    message: 'Saved choices apply on rebuild or next start.', ...extra,
  });
  const skillAvailabilityReply = () => ({ status: 'checked', checkedAt: '2026-11-15T12:00:00Z', skills: [
    { id: 'gog', status: 'available', dependencies: [{ kind: 'google_accounts', status: 'present' }] },
    { id: 'hatchabot-research', status: 'available', dependencies: [{ kind: 'web_tools', status: 'unchecked' }] },
    { id: 'hatchabot-browser', status: 'available', dependencies: [{ kind: 'browser', status: 'present' }] },
    { id: 'hatchabot-writing', status: 'available', dependencies: [] },
    { id: 'hatchabot-planning', status: 'available', dependencies: [] },
  ] });
  const skillFileReply = (extra = {}) => ({
    id: 'hatchabot-writing', revision: 'a'.repeat(64), state: 'customized',
    catalog: { version: '1.1.0', hash: 'b'.repeat(64), content: '# Writing\nNew catalog instructions\n' },
    installed: { version: '1.0.0', hash: 'c'.repeat(64), content: '# Writing\nMy local <img src=x> notes\n' },
    canUpdate: false, canReplace: true, canRollback: true, history: [], ...extra,
  });
  const tile = (name) => [...document.querySelectorAll('#v2groups .v2agent')].find((el) => el.textContent.includes(name));
  const centre = (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
  const pointer = (type, target, x, y) => target.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, bubbles: true, cancelable: true }));
  // The console is a separate document in production. Exercise its actual math adapter and
  // KaTeX build in the same arrangement, with pinned OpenClaw message markup and no gateway.
  const withConsoleMath = async (run) => {
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;inset:0;width:100%;height:650px;background:white;z-index:99999';
    frame.srcdoc = '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="math/katex.min.css"><link rel="stylesheet" href="math/control-ui-math.css"><style>body{margin:16px;font:16px sans-serif}.chat-bubble{max-width:100%;min-width:0}.chat-text{overflow-wrap:anywhere}</style><script src="math/katex.min.js"><\/script><script src="math/control-ui-math-source.js"><\/script><script src="math/control-ui-math.js"><\/script></head><body><openclaw-chat-pane></openclaw-chat-pane><script>document.body.dataset.mathReady="yes";<\/script></body></html>';
    document.body.appendChild(frame);
    try {
      await until(() => frame.contentDocument?.body?.dataset.mathReady === 'yes');
      const d = frame.contentDocument, pane = d.querySelector('openclaw-chat-pane');
      ok('the fixture loaded the real renderer', typeof frame.contentWindow.katex?.render === 'function');
      const add = ({ raw, html, role = 'assistant', streaming = false }) => {
        const group = d.createElement('div'), bubble = d.createElement('div'), body = d.createElement('div'), action = d.createElement('button');
        group.className = 'chat-group ' + role; bubble.className = 'chat-bubble' + (streaming ? ' streaming' : '');
        bubble.dataset.messageText = raw; body.className = 'chat-text';
        if (html === undefined) { const p = d.createElement('p'); p.textContent = raw; body.appendChild(p); }
        else body.innerHTML = html;
        action.className = 'chat-copy-btn'; action.textContent = 'Copy'; action.type = 'button';
        let clicks = 0; action.onclick = () => { clicks++; };
        bubble.append(body, action); group.appendChild(bubble); pane.appendChild(group);
        return { group, bubble, body, action, clicks: () => clicks };
      };
      await run({ d, pane, add, frame });
    } finally { frame.remove(); }
  };
