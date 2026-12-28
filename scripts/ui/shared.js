  const results = [];
  // Checks refresh by hand; a timed poll mid-check made the suite flaky under load.
  window.__noAutoPoll = true; clearTimeout(pollTimer);
  // The page's forever loops too (RECORDER, HB-1306): scenarios call consoleSeenTick() and loadProposals() themselves.
  for (const id of window.__pageLoops) clearInterval(id);
  // A reload would end the check: another account signing in reloads the page (HB-0491), so the page's own is counted instead.
  window.__reloads = 0; pageReload = () => { window.__reloads++; };
  const heldReply = () => {
    let resolve;
    const promise = window.__heldReply(done => { resolve = done; });
    return { promise, resolve };
  };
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
  // A pending body read can stop virtual time, including until's timer. Await the stream's first pull directly.
  const until = async (f, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = f(); if (v) return v; await sleep(50); } throw new Error('timed out waiting for ' + String(f).replace(/\s+/g, ' ').slice(0, 160)); };
  // Another agent's settings, with what is typed in the ones open let go: what their header's menu does after "Discard changes".
  const switchTo = (id, tab) => { if (v2UnsavedTabs().length) leaveSheet(); openV2Agent(id, tab); };
  const calls = (method, re) => window.__calls.filter((c) => c.method === method && (typeof re === 'string' ? c.path === re : re.test(c.path)));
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
  // auditHold().once(path, method) holds that exact request until free().
  const auditHold = () => {
    const real = window.__reply, held = [];
    return {
      held,
      once: (path, method = 'GET') => {
        let armed = true;
        window.__intercept(method + ' ' + path, (input, init) => {
          if (!armed) return real(input, init);
          armed = false;
          return window.__heldReply(resolve => held.push(() => resolve(real(input, init))));
        });
      },
      free: async () => { window.__reply = real; while (held.length) held.shift()(); await sleep(150); },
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
  const downloadWithChoice = async (id, name, label = 'A copy to keep') => {
    const pending = downloadAgent(id, name);
    await until(() => $('choiceDlg').open);
    byText('#choiceBtns button', label).click();
    return pending;
  };
  // Register an exact method and path for this scenario, including repeat presses.
  const scenarioReply = (key, body, status = 200) => { window.__routes[key] = { body, status }; };
  function namedInviteKnocks(agentId, agentName) {
    const agent = { agentId, agentName, kind: 'telegram' };
    scenarioReply('GET /v1/pending', [
      { ...agent, code: 'K1', channelUserId: '77', telegramId: '77', firstName: 'Rosa', invitee: { userId: 'u-rosa', name: 'Aunt Rosa', generation: 'window-rosa', handle: 'rosa' } },
      { ...agent, code: 'K2', channelUserId: '78', telegramId: '78', firstName: 'Ben' },
    ]);
  }
  function slackManifestReply(name) {
    scenarioReply('GET /v1/channels/slack/manifest?name=' + encodeURIComponent(name), {
      display_information: { name, description: name + ', a Hatchabot agent' },
      features: { bot_user: { display_name: name, always_online: true },
        app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false } },
      oauth_config: { scopes: { bot: ['app_mentions:read', 'channels:history', 'channels:read', 'chat:write', 'files:read', 'files:write',
        'groups:history', 'groups:read', 'im:history', 'im:read', 'im:write', 'mpim:history', 'mpim:read', 'reactions:read', 'reactions:write', 'users:read'] } },
      settings: { socket_mode_enabled: true, event_subscriptions: { bot_events: [
        'app_mention', 'message.channels', 'message.groups', 'message.im', 'message.mpim', 'reaction_added',
      ] }, org_deploy_enabled: false, token_rotation_enabled: false },
    });
  }
  const moveReply = id => scenarioReply('POST /v1/agents/' + id + '/move', ({ dir, before, group }) => {
    if (dir) return { ok: true };
    const section = before ? v2Find(before).group : group === undefined ? v2Find(id).group : group;
    return { ok: true, group: section || null };
  });
  const patchReply = id => scenarioReply('PATCH /v1/agents/' + id, body => ({ ...v2Find(id), ...body }));
  const seenReply = id => scenarioReply('POST /v1/agents/' + id + '/seen', { ok: true });
  const rebuildReply = id => scenarioReply('POST /v1/agents/' + id + '/rebuild', { rebuilding: true }, 202);
  const loginReply = () => scenarioReply('POST /v1/login', ({ username }) => {
    const account = window.__override['/v1/account'] ?? myAccount;
    return { ok: true, id: account?.ownerId ?? username, username, hostOwner: !!account?.hostOwner };
  });
  const newAgentView = ({ name, persona = '', aiProfileId = 'p1', hostId = 'h1' }, parentAgentId) => {
    const now = new Date().toISOString(), slug = name.toLowerCase().replaceAll(' ', '-');
    const profile = profiles.find(p => p.id === aiProfileId);
    return { id: 'new-' + slug, slug, name, persona, ownerId: myAccount.ownerId, aiProfileId, hostId, parentAgentId,
      state: 'PROVISIONING', sharedMemory: false, busy: false, archiving: false, hasParamFiles: false, hasGateway: false,
      dataSources: [], envVars: [], peersPending: false, model: profile?.model, profileDefaultModel: profile?.model,
      profileModels: profile ? [profile.model, ...(profile.models ?? [])] : [], createdAt: now, updatedAt: now };
  };
  const demoAppInstall = () => scenarioReply('POST /v1/agents/a1/app', {
    app: { app: 'demoapp', name: 'Demo App', source: '~/demoapp', ref: 'HEAD', sha: 'c0ffee0123456789c0ffee0123456789c0ffee01',
      previousSha: null, installedAt: new Date().toISOString(), testOk: null, tasks: [] }, test: null,
  });
  // The App dialog's question before "Install anyway?" (HB-0268), answered as the scenario's connections list has it:
  // the agents attached that run the app. A scenario whose server reads their settings otherwise scripts its own answer.
  const sharedCheckReply = () => scenarioReply('POST /v1/apps/shared-check', ({ app, connectionId, agentId }) => {
    const c = (window.__override['/v1/connections']?.connections || []).find((x) => x.id === connectionId);
    return { email: c?.email, clashes: (c?.attachedTo || []).filter((x) => x.id !== agentId && x.app === app && x.state !== 'ARCHIVED' && x.state !== 'DELETED').map((x) => x.name) };
  });
  const budgetReply = id => scenarioReply('PUT /v1/agents/' + id + '/budget', ({ usd, atLimit = 'warn' }) => ({
    budget: usd == null ? null : { scope: id, usd, atLimit, month: new Date().toISOString().slice(0, 7), spent: 0, pct: 0, level: 0, resetsOn: 'next 1st' },
    message: 'Budget saved.',
  }));
  const spendAlertReply = id => scenarioReply('PUT /v1/agents/' + id + '/spend-alert', ({ every }) => ({
    alertEvery: every == null ? null : { every, month: new Date().toISOString().slice(0, 7), spent: 0, passed: 0, next: every }, message: 'Spend alert saved.',
  }));
  const aiProfileReply = id => scenarioReply('PATCH /v1/ai-profiles/' + id, ({ model, models, shared }) => {
    const profile = profiles.find(p => p.id === id);
    return { ...profile, model: model ?? profile.model, models: models ?? profile.models, shared: shared ?? profile.shared };
  });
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
  // Capture the actual post-load state once per window. A nested T.someScenario() is still
  // part of its caller; only the outer scenario boundary restores the page.
  function scenarioPage() {
    const url = location.href;
    const stores = [localStorage, sessionStorage].map(store => [store, Object.entries(store)]);
    // refresh() starts these reads without awaiting their sheet redraws. Restore the
    // age each cache had at startup, even after minutes of virtual scenario time.
    const capturedAt = Date.now();
    const restoredAt = at => at ? Date.now() - (capturedAt - at) : 0;
    const hadVerifiedConsoleFleet = !!consoleFleet?.ok();
    const home = structuredClone({ agents, agentsLoaded, profiles, hosts, agentTodos, myAccount, pairings, members,
      v2View, v2Sort, v2AllSort, v2CostSort, v2Collapsed, v2CostPeriod, v2FilesSort,
      spendRange, spendAgents, poolAvail, theme, pagePerson, agentClasses, availableModels, v2Recent, v2RecentAt,
      v2Costs, v2CostsAt, v2MachineInfo, v2MachineAt, v2Readiness, v2ReadinessAt });
    const aiKind = $('aiKind').value;
    const drawers = ['advPart-runtime', 'advPart-derived', 'budgetsDrawer'].map(id => [$(id), $(id).open]);
    const classicHidden = $('v2ClassicMap').hidden;
    const defaults = { confirm: window.confirm, prompt: window.prompt, __sfEnrolShown: window.__sfEnrolShown,
      __noReload: window.__noReload, __reloads: window.__reloads };
    return {
      prepare(name) {
        // The migration map normally gets dismissed by the first desktop scenario.
        // Preserve the real startup result for its check wherever it occurs in a replay.
        if (innerWidth > 500 && innerHeight >= 500) $('v2ClassicMap').hidden = name !== 'classicMap' || classicHidden;
      },
      closeDialogs() {
        // Questions queued behind the one being dismissed must also receive No.
        window.__confirmByHand = true;
        sfDrop();
        if (backupResolve) closeBackupCodes();
        pageSecretsBack(''); // Drop every queued presentation and settle its caller.
        pageCodesTurns.backup = pageCodesTurns.recovery = Promise.resolve(); // a scenario's codes request still out is not the next one's turn (HB-0523), as after a reload
        confirmPick(false);
        choicePick(null);
        if ($('v2AgentDlg').open) v2Close();
        for (const dlg of document.querySelectorAll('dialog[open]')) dlg.close();
        window.__settleDialogs();
        // A drawer's toggle can write storage or load another pane. Let it run
        // with Settings closed, before restore puts back the storage snapshot.
        for (const [drawer, open] of drawers) if (drawer.open !== open) drawer.open = open;
      },
      restore() {
        for (const [store, entries] of stores) {
          store.clear();
          for (const [key, value] of entries) store.setItem(key, value);
        }
        if (location.href !== url) history.replaceState(null, '', url);
        Object.assign(window, defaults);
        ({ agents, agentsLoaded, profiles, hosts, agentTodos, myAccount, pairings, members, v2View, v2Sort,
          v2AllSort, v2CostSort, v2Collapsed, v2CostPeriod, v2FilesSort, spendRange, spendAgents, poolAvail,
          theme, pagePerson, agentClasses, availableModels, v2Recent, v2Costs, v2MachineInfo, v2Readiness } = structuredClone(home));
        v2RecentAt = restoredAt(home.v2RecentAt);
        v2CostsAt = restoredAt(home.v2CostsAt);
        v2MachineAt = restoredAt(home.v2MachineAt);
        v2ReadinessAt = restoredAt(home.v2ReadinessAt);
        setRequestOwner(pagePerson);
        document.documentElement.dataset.theme = theme;
        pagePersonAway = pageCleared = pageSignedOut = pageReloadWanted = false;
        leaveSheet(); v2Tab = 'overview'; v2AgentId = null;
        chanFields = v2AppCache = v2UsageCache = v2AccessCache = null;
        v2RecCache.clear(); v2RecItems.clear(); v2FilesPath.clear();
        consoleTabs = []; consoleAgentId = consoleGuestAgentId = consoleUrl = null; consoleGuest = consoleHashTried = false;
        // The snapshot's rows are back under their original owner in the current session.
        consoleFleet = hadVerifiedConsoleFleet ? pageRequest() : null;
        // These dialogs open before their fetches finish. An old list, chart or
        // budget table can otherwise satisfy the next scenario's wait immediately.
        for (const id of ['faList', 'budgetsBody', 'fleetUsageBody', 'aiList']) $(id).textContent = '';
        if ($('aiKind').value !== aiKind) { $('aiKind').value = aiKind; aiKindChanged(); }
        v2Ops.clear(); v2OpEnds.clear(); editReverting.clear();
        v2DragEnd(); v2drag.suppress = false; v2CloseMenu(false);
        $('toastBox').classList.remove('show'); $('toastBox').textContent = '';
        document.activeElement?.blur();
        window.scrollTo(0, 0);
        renderV2();
      },
    };
  }
