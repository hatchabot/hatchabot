  // The dialogs opened by the width sweep. Keep the connector labels and help at
  // their real lengths. uiResponseContracts checks these replies against the routes.
  function phoneDialogReplies(name) {
    // openReport takes a draft id. Only r1 and r2 are in this owner's draft list.
    scenarioReply('GET /v1/problem-reports/a1', { error: 'Not found' }, 404);
    scenarioReply('GET /v1/agents/a1/proposals', { proposals: [] });
    scenarioReply('GET /v1/agents/a1/chat', { messages: [] });
    scenarioReply('GET /v1/channels/connectors', [
      { kind: 'slack', label: 'Slack', fields: [
        { key: 'botToken', label: 'Bot token', pattern: '^xoxb-[A-Za-z0-9-]{20,}$',
          help: 'It starts with xoxb- and is on the app\'s "OAuth & Permissions" page, after you install the app to your workspace.' },
        { key: 'appToken', label: 'App-level token', pattern: '^xapp-[A-Za-z0-9-]{20,}$',
          help: 'It starts with xapp- and is made on the app\'s "Basic Information" page, under App-Level Tokens, with the connections:write scope.' },
      ] },
      { kind: 'discord', label: 'Discord', fields: [
        { key: 'token', label: 'Bot token', pattern: /^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}$/.source,
          help: 'It is on the application\'s "Bot" page: press Reset Token and copy it.' },
      ] },
    ]);
    slackManifestReply(name);
  }

  /** The phone runs (the page opened 360 and 390 px wide): what has to fit a phone screen. The desktop suite is skipped there. */
  const P = {
    // What was not shared as an agent came in may be many folders (HB-2152): in a toast its start was above the screen.
    aLongNoticeCanBeReadToItsStart: async () => {
      window.__confirmByHand = true;
      try {
        void askNotice(Array.from({ length: 40 }, (_, i) => 'Folder ' + (i + 1) + ': /home/tester/garden/plans/of/another/year/' + (i + 1)).join('\n'));
        await until(() => $('confirmDlg').open);
        const dlg = $('confirmDlg'), box = dlg.getBoundingClientRect(), text = $('confirmText');
        ok('all of it on the screen: ' + Math.round(box.top) + ' to ' + Math.round(box.bottom) + ' of ' + innerHeight, box.top >= 0 && box.bottom <= innerHeight);
        dlg.scrollTop = 0;
        const r = text.getBoundingClientRect();
        ok('its start can be scrolled to', r.top >= box.top && text.contains(document.elementFromPoint(r.left + 20, r.top + 8)));
      } finally { window.__confirmByHand = false; if ($('confirmDlg').open) $('confirmYes').click(); }
    },
    phoneConsoleSafeArea: async () => {
      seenReply('a1');
      const root = document.documentElement, names = ['--safe-top', '--safe-bottom', '--safe-left', '--safe-right'];
      const before = names.map(name => root.style.getPropertyValue(name));
      try {
        if (consoleDlg.open) closeConsole();
        root.style.setProperty('--safe-top', '59px'); root.style.setProperty('--safe-bottom', '34px');
        root.style.setProperty('--safe-left', '0px'); root.style.setProperty('--safe-right', '0px');
        const a = v2Find('a1');
        await openGateway(a.id, a.slug);
        await until(() => consoleDlg.open && $('consoleFrame').getAttribute('src') !== 'about:blank');
        const box = consoleDlg.getBoundingClientRect(), bar = consoleDlg.querySelector('.console-bar').getBoundingClientRect();
        ok('the iPhone console starts below its status bar: ' + Math.round(box.top), box.top >= 59);
        ok('the console avoids the home indicator: ' + Math.round(box.bottom), box.bottom <= innerHeight - 34 + 1);
        for (const button of consoleDlg.querySelectorAll('.console-bar button')) {
          if (!button.getBoundingClientRect().width || getComputedStyle(button).display === 'none') continue;
          const r = button.getBoundingClientRect();
          ok('console header control is reachable: ' + (button.title || button.textContent), r.top >= 59 && r.bottom <= box.bottom && r.left >= 0 && r.right <= innerWidth);
        }
        const frameBox = $('consoleFrame').getBoundingClientRect();
        ok('chat begins below the entire header', frameBox.top >= bar.bottom - 1 && frameBox.height > 200);
        $('consoleGearBtn').click();
        await until(() => v2AgentDlg.open);
        const sheetTop = v2AgentDlg.getBoundingClientRect().top;
        ok('chat and agent settings share the same safe top gap: ' + Math.round(box.top) + '/' + Math.round(sheetTop), Math.abs(box.top - sheetTop) <= 1);
        v2Close();
        await openGateway(a.id, a.slug);
        ok('returning to chat keeps its safe header', consoleDlg.querySelector('.console-bar').getBoundingClientRect().top >= 59);
        fitVisualViewport({ scale: 1, height: 400, offsetTop: 0 });
        const keyboard = consoleDlg.getBoundingClientRect();
        ok('the keyboard does not push the console header into the status bar', keyboard.top >= 59);
        ok('the chat stays above the keyboard', keyboard.bottom <= 400);
        openConsoleSwitcher();
        const switcher = $('consoleSwitcher').getBoundingClientRect();
        ok('the agent switcher fits above the keyboard', switcher.bottom <= keyboard.bottom && switcher.top >= keyboard.top);
        const choices = $('cswList');
        choices.scrollTop = choices.scrollHeight;
        const last = choices.lastElementChild.getBoundingClientRect();
        ok('the final agent choice can be scrolled into view', last.bottom <= keyboard.bottom);
        for (let i = 1; i < consoleSwitcherItems().length; i++) $('cswInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        const selected = choices.querySelector('.sel').getBoundingClientRect(), choiceBox = choices.getBoundingClientRect();
        ok('keyboard navigation keeps the selected agent visible', selected.top >= choiceBox.top && selected.bottom <= choiceBox.bottom + 1);
        closeConsoleSwitcher();
      } finally {
        if (consoleDlg.open) closeConsole();
        if (v2AgentDlg.open) v2Close();
        names.forEach((name, i) => before[i] ? root.style.setProperty(name, before[i]) : root.style.removeProperty(name));
        fitVisualViewport();
      }
    },
    phoneConsoleMath: async () => {
      await withConsoleMath(async ({ add, d, frame }) => {
        const formula = '\\sigma=\\sqrt{\\frac{1}{N}\\sum_{i=1}^{N}(x_i-\\mu)^2}=\\sqrt{\\frac{(2-4)^2+(4-4)^2+(4-4)^2+(4-4)^2+(5-4)^2+(5-4)^2+(7-4)^2+(9-4)^2}{8}}';
        const m = add({ raw: '$$' + formula + '$$' });
        await until(() => m.body.querySelector('math'));
        ok('the full formula is rendered on a phone', m.body.querySelector('annotation')?.textContent === formula);
        ok('a wide display formula stays within the phone document', d.documentElement.scrollWidth <= frame.contentWindow.innerWidth);
        const display = m.body.querySelector('.hb-math-display');
        ok('the formula remains reachable by horizontal scrolling', display && display.clientWidth > 0 && (display.scrollWidth <= display.clientWidth || ['auto', 'scroll'].includes(frame.contentWindow.getComputedStyle(display).overflowX)));
      });
    },
    phoneSkillsManagement: async () => {
      await T.skillsInstructionPreviewAndRollback();
      await T.skillsPracticeTaskEvidence();
      const path = '/v1/agents/a1/skills', file = path + '/hatchabot-writing/file';
      window.__override[path] = skillReply(); window.__override[file] = skillFileReply();
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillOpen('hatchabot-writing');
        const outside = [...$('skillDetail').querySelectorAll('button,pre')].filter(el => { const r = el.getBoundingClientRect(); return r.width && (r.left < 0 || r.right > innerWidth); });
        ok('skill instructions and all actions fit the phone', outside.length === 0);
      } finally { delete window.__override[path]; delete window.__override[file]; v2Close(); }
    },
    phoneSharingEditExisting: async () => {
      const path = '/v1/agents/a1/peers';
      const candidate = { id: 'a2', name: 'Soccer Schedule', granted: true, allowActions: true, asksBack: false, asksBackActs: false, asleep: false, stopped: false, failed: false };
      const view = c => ({ candidates: [c], peers: [c], needRebuild: [] });
      try {
        window.__override[path] = view(candidate);
        openV2Agent('a1', 'sharing');
        await until(() => sheetSession.peersLoadedFor === 'a1' && $('agentPeerList').querySelector('.peer-edit'));
        for (const flags of [{ allowActions: false, asksBack: true }, { allowActions: true, asksBack: false }]) {
          $('agentPeerList').querySelector('.peer-edit').click();
          eq('Edit selects existing link', $('peerPick').value, 'a2');
          eq('Edit prefills saved permissions', [$('peerActs').checked, $('peerAsksBack').checked], [candidate.allowActions, candidate.asksBack]);
          $('peerActs').checked = flags.allowActions; $('peerAsksBack').checked = flags.asksBack;
          Object.assign(candidate, flags);
          window.__override[path] = view(candidate);
          window.__answer = { 'PUT /v1/agents/a1/peers/a2': [{ body: view(candidate) }] };
          window.__confirmAnswer = true;
          const mark = window.__calls.length;
          $('peerApplyBtn').click();
          await until(() => window.__calls.slice(mark).some(c => c.method === 'PUT' && c.path === path + '/a2') && !$('peerApplyBtn').disabled);
          const changes = window.__calls.slice(mark).filter(c => c.method !== 'GET');
          eq('updates the existing link, without removing it', changes.map(c => [c.method, c.path, c.body]), [['PUT', path + '/a2', flags]]);
          await until(() => $('agentPeerList').textContent.includes(flags.allowActions ? 'Acts on what' : 'Answers questions only'));
          ok('saved asking-back permission shown', $('agentPeerList').textContent.includes(flags.asksBack ? 'both ways' : 'one way'));
        }
      } finally { delete window.__override[path]; window.__answer = {}; window.__confirmAnswer = true; v2Close(); }
    },
    phoneAllAgentsTogether: async () => {
      const oldView = v2View, oldSort = v2AllSort;
      try {
        v2AllSort = { key: 'name', dir: 1 };
        v2SetView('all');
        const section = v2SectionsNow.find(s => s.key === 'all');
        ok('one combined live section', !!section);
        eq('every live agent appears once, including shared and child agents',
          section.items.map(x => x.a.id).sort(), liveAgents().map(a => a.id).sort());
        const names = section.items.map(x => x.a.name);
        eq('alphabetical including manager', names, [...names].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })));
        ok('no child indentation or group drop target', section.drop === null && section.items.every(x => !x.child));
        eq('view remembered', localStorage.getItem('hb-v2-view'), 'all');
        faPreset = null;
        v2BulkSection('all', 'All agents');
        await until(() => fleetActionsDlg.open && faPreset !== null);
        eq('bulk preset includes owned agents only, excluding manager', [...faPreset].sort(), faAgents().map(a => a.id).sort());
        fleetActionsDlg.close();
        const groups = JSON.stringify(agents.map(a => [a.id, a.group]));
        $('v2sort-name').click();
        eq('reverse name order', v2SectionsNow.find(s => s.key === 'all').items.map(x => x.a.name), [...names].reverse());
        eq('view does not rewrite groups', JSON.stringify(agents.map(a => [a.id, a.group])), groups);
        v2SetView('group');
        v2SetView('all');
        eq('all view keeps its sort', v2CurSort().dir, -1);
        ok('home fits phone', document.documentElement.scrollWidth <= innerWidth);
      } finally { v2AllSort = oldSort; v2SetView(oldView); }
    },
    phoneSettingsAgentSwitch: async () => {
      const select = (id) => { $('v2AgentSwitch').value = id; $('v2AgentSwitch').dispatchEvent(new Event('change', { bubbles: true })); };
      try {
        openV2Agent('a1', 'personality');
        await until(() => sheetSession?.id === 'a1' && $('v2Pane').contains($('editName')));
        // A shared copy listed when the bar was drawn, then moved away before it is picked (HB-1699):
        // its option is really chosen, and the change finds it moved.
        const moved = { ...v2Find('a2'), id: 'moved-copy', name: 'Moved copy', role: 'user', state: 'STOPPED' };
        agents.push(moved);
        try {
          v2RenderSheetBar();
          ok('the shared copy is in the switcher before it moves', [...$('v2AgentSwitch').options].some(o => o.value === moved.id));
          moved.movedAway = true;
          $('v2AgentSwitch').value = moved.id;
          eq('its option is the selection', $('v2AgentSwitch').value, moved.id);
          // The change runs v2SwitchAgent, which turns a stale choice away before it waits on anything.
          $('v2AgentSwitch').dispatchEvent(new Event('change', { bubbles: true }));
          eq('a stale selection keeps the current agent: the selector and the open sheet', [v2AgentId, $('v2AgentSwitch').value, sheetSession?.id, v2AgentDlg.open], ['a1', 'a1', 'a1', true]);
          // Said in the sheet, under its header (HB-2017): a toast is under the sheet on a phone.
          const note = $('v2SheetNote'), r = note.getBoundingClientRect();
          eq('and says why, in the sheet', note.textContent, 'Not switched: Moved copy was moved to another machine. The sheet stays on ' + v2Find('a1').name + '.');
          ok('where a phone sees it', !note.hidden && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && note.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)));
          ok('the sheet still shows the first agent', $('v2Pane').contains($('editName')) && $('editName').value === v2Find('a1').name);
          v2RenderSheetBar();
          ok('moved shared copy is absent from the switcher', ![...$('v2AgentSwitch').options].some(o => o.value === moved.id));
        } finally { agents = agents.filter(a => a !== moved); v2RenderSheetBar(); }
        const names = [...$('v2AgentSwitch').options].map(o => o.textContent);
        eq('settings agents alphabetical', names, [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })));
        $('editName').value = 'Unsaved draft';
        $('editName').dispatchEvent(new Event('input', { bubbles: true }));
        window.__confirmAnswer = false;
        const asked = window.__confirms.length;
        select('a2');
        // Asked in the page's own dialog (askConfirm, HB-1626): its No comes after the change event.
        await until(() => window.__confirms.length > asked && $('v2AgentSwitch').value === 'a1');
        eq('cancel preserves agent and draft', [v2AgentId, $('v2AgentSwitch').value, $('editName').value], ['a1', 'a1', 'Unsaved draft']);
        ok('warns about unsaved edits', window.__confirms.at(-1).includes('Discard unsaved changes'));
        window.__confirmAnswer = true;
        select('a2');
        await until(() => sheetSession?.id === 'a2');
        eq('switch keeps tab and fills target', [v2AgentId, v2Tab, $('editName').value], ['a2', 'personality', v2Find('a2').name]);
        eq('accessible dialog names selected agent', v2AgentDlg.getAttribute('aria-label'), v2Find('a2').name + ' — settings');
        const picker = $('v2AgentSwitch'); picker.focus(); v2RefreshSheet();
        ok('poll leaves focused picker in place', picker === $('v2AgentSwitch') && document.activeElement === picker);
        const r = picker.getBoundingClientRect();
        ok('picker fits phone and is tappable', r.width >= 60 && r.height >= 32 && r.left >= 0 && r.right <= innerWidth);
        // The picker keeps the keyboard after a switch: a change to the agent still reaches the bar
        // (it stayed as drawn at the switch until something else was pressed), the keyboard kept.
        const shown = v2Find('a2'), state = shown.state, bar = () => $('v2AgentBar').textContent.replace(/\s+/g, ' ');
        const barWas = bar();
        try {
          shown.state = state === 'STOPPED' ? 'RUNNING' : 'STOPPED';
          v2RefreshSheet();
          ok('a state change reaches the bar while the picker has the keyboard', bar() !== barWas);
          ok('and the picker keeps the keyboard and its agent', document.activeElement === $('v2AgentSwitch') && $('v2AgentSwitch').value === 'a2');
        } finally { shown.state = state; v2RefreshSheet(); }
        eq('put back, the bar is as it was', bar(), barWas);
        $('v2AgentSwitch').blur();
        openV2Agent('a2', 'sharing');
        await until(() => sheetSession.peersLoadedFor === 'a2');
        select('a1');
        await until(() => sheetSession.peersLoadedFor === 'a1');
        eq('sharing stays selected and loads target peers', [v2AgentId, sheetSession?.id, v2Tab], ['a1', 'a1', 'sharing']);
        // A late request for the old sheet must not replace the target's list.
        const before = $('agentPeerList').innerHTML;
        forAgent('a2').fill(['paneEditPeers'], () => { $('agentPeerList').textContent = 'wrong agent'; });
        eq('old sheet cannot overwrite selected agent', $('agentPeerList').innerHTML, before);
      } finally { window.__confirmAnswer = true; v2Close(); }
    },
    activityCountsEveryChange: async () => {
      // The Activity order and view go by when an agent last did anything or had anything done to it (a rebuild, a
      // sleep, a wake, its creation), not its last message alone: one rebuilt a minute ago stood where its last
      // message, three hours old, put it. Made-up times on the deck's agents.
      const mins = (m) => new Date(Date.now() - m * 60000).toISOString();
      const list = await (await fetch('/v1/agents')).json();
      const patch = {
        a8: { unread: false, lastActiveAt: mins(5), lastActivityAt: mins(5) },    // spoke five minutes ago
        a9: { unread: false, lastActiveAt: mins(180), lastActivityAt: mins(1) },  // last spoke three hours ago, rebuilt a minute ago
        a13: { unread: false, lastActiveAt: undefined, lastActivityAt: mins(60 * 30) }, // never spoke: made thirty hours ago
      };
      const oldView = v2View, oldSort = v2Sort;
      try {
        window.__override['/v1/agents'] = list.map((a) => patch[a.id] ? { ...a, ...patch[a.id] } : a);
        await refresh(false);
        const [quiet, rebuilt, silent] = ['a8', 'a9', 'a13'].map(v2Find);
        eq('its last change is what counts, not its last message', v2Act(rebuilt), patch.a9.lastActivityAt);
        eq('rebuilt a minute ago: in the same section as one that spoke five minutes ago', v2ViewKey(rebuilt, 'activity')[0], v2ViewKey(quiet, 'activity')[0]);
        ok('one that never spoke has a section by when it was made', v2ViewKey(silent, 'activity')[0] !== v2ViewKey(quiet, 'activity')[0] && !!v2Act(silent));
        v2SetView('group');
        v2Sort = { key: 'activity', dir: -1 };
        renderV2();
        ok('sorted by Activity, the one just rebuilt comes before the one that spoke earlier', v2BinCmp(rebuilt, quiet) < 0);
        ok('and one that never spoke is ordered by its creation, after both', v2BinCmp(quiet, silent) < 0);
        eq('an older server (no such time): its last message', v2Act({ lastActiveAt: mins(9) }).slice(0, 16), mins(9).slice(0, 16));
      } finally { delete window.__override['/v1/agents']; v2Sort = oldSort; v2SetView(oldView); await refresh(false); }
    },
    searchTroubleIsAnAlert: async () => {
      // An agent whose own web searches keep failing says so (HB-1599): on its tile's reasons and under Alerts, with how
      // many failed and where to test it; cleared, it is gone for the day. Made-up counts on one of the deck's agents.
      const list = await (await fetch('/v1/agents')).json();
      const day = new Date().toISOString().slice(0, 10);
      const oldView = v2View;
      try {
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a8' ? { ...a, unread: false, rebuild: undefined, attentionAck: '', searchTrouble: { failed: 4, worked: 1, day } } : a);
        await refresh(false);
        const a = v2Find('a8');
        const alert = agentAttention(a).find((f) => f.key === 'search:' + day);
        ok('its alerts name its web search', !!alert);
        ok('with how many failed, and where to test it', alert.why.includes('4 of its last 5 searches failed') && alert.why.includes('Test web search'));
        ok("its tile's reasons say so", v2Status(a).why.some((w) => w.includes('its web search is failing')));
        eq('View by Alerts puts it under Alerts', v2ViewKey(a, 'attention')[1], '⚠ Alerts');
        ok('one that searches fine has no such alert', !agentAttention(v2Find('a9')).some((f) => f.key.startsWith('search:')));
      } finally { delete window.__override['/v1/agents']; v2SetView(oldView); await refresh(false); }
    },
    phonePeersPickApplyRemove: async () => {
      rebuildReply('a1');
      rebuildReply('a2');
      // HB-1582, the owner's design on a phone: Sharing → Other agents it can ask is one add row (a pick of the agents it can
      // ask: alphabetical, with state and existing grants marked; a tick for acting on what this agent
      // asks, one for asking it back; Apply) and the list below, each row in words with its ×. Picking one fills its ticks
      // with its link as it is; Apply saves that one link and offers both agents' rebuilds by name; × takes the link away
      // both ways after saying what stops. All of it inside the phone's width. Made-up links between the deck's agents.
      const path = '/v1/agents/a1/peers';
      const cand = (id, name, more) => Object.assign({ id, name, granted: false, allowActions: false, asksBack: false, asksBackActs: false, asleep: false, stopped: false, failed: false }, more || {});
      const list = [cand('a11', 'Grocery Runner', { failed: true }), cand('a2', 'Soccer Schedule', { asksBack: true, asksBackActs: true }), cand('a4', 'Meal Planner', { granted: true, allowActions: true }),
        cand('a8', 'Budget Tracker', { asleep: true }), cand('a9', 'Stock Watcher'), cand('a10', 'Tax Filing', { stopped: true })];
      const view = (cands, needRebuild) => ({ peers: cands.filter((c) => c.granted), candidates: cands, needRebuild });
      const both = [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING' }, { id: 'a2', name: 'Soccer Schedule', state: 'RUNNING' }];
      window.__override[path] = view(list);
      const rows = () => [...$('agentPeerList').querySelectorAll('.pair')].map((r) => r.querySelector('b').textContent + ': ' + r.querySelector('.sub').textContent);
      const pick = (id) => { $('peerPick').value = id; $('peerPick').dispatchEvent(new Event('change', { bubbles: true })); };
      const fits = (what) => {
        const out = [...$('paneEditPeers').querySelectorAll('select, input, button, label, .pair')]
          .filter((el) => { const r = el.getBoundingClientRect(); return r.width && (r.left < 0 || r.right > innerWidth + 1); });
        ok(what + ': the section fits the phone: ' + out.map((el) => el.id || el.className).join(', ') + ' / ' + document.documentElement.scrollWidth,
          !out.length && document.documentElement.scrollWidth <= innerWidth);
      };
      const sentSince = (mark) => window.__calls.slice(mark).filter((c) => c.method !== 'GET');
      const realFetch = window.__reply;
      try {
        ok('a phone-wide window: ' + innerWidth, innerWidth <= 420);
        openV2Agent('a1', 'sharing');
        await until(() => sheetSession.peersLoadedFor === 'a1' && $('v2Pane').contains($('paneEditPeers')) && $('peerPick').options.length > 1);
        eq('alphabetical regardless of state; the one in the list marked', [...$('peerPick').options].map((o) => o.textContent),
          ['Pick one of your agents…', 'Budget Tracker (asleep, wakes when asked)', 'Grocery Runner (failed: answers once it runs again)', 'Meal Planner — in the list', 'Soccer Schedule', 'Stock Watcher', 'Tax Filing (stopped: answers once started)']);
        eq('its list says in words what each may do', rows(), ['Meal Planner: Acts on what Homework Helper asks · one way']);
        eq('its × names the agent', $('agentPeerList').querySelector('.pair .peer-x').getAttribute('aria-label'), 'Remove the link with Meal Planner');
        const big = (el) => { const r = el.getBoundingClientRect(); return r.height >= 32 && r.width >= 32; };
        ok('the pick, Apply and × are big enough to tap', [$('peerPick'), $('peerApplyBtn'), $('agentPeerList').querySelector('.pair .peer-x')].every(big));
        fits('as read');
        // An agent in the list: its ticks as its link is, in words with both names.
        $('agentPeerList').querySelector('.peer-edit').click();
        eq('editing an existing link offers Save changes', $('peerApplyBtn').textContent, 'Save changes');
        eq('Meal Planner picked: its link as it is', [$('peerActs').checked, $('peerAsksBack').checked], [true, false]);
        eq('the ticks say so with both names', [$('peerActsWords').textContent, $('peerAsksBackWords').textContent],
          ['Meal Planner may act on what Homework Helper asks — send mail, change files, run its tools — not only answer.', 'Meal Planner can ask Homework Helper too.']);
        // One not in the list that already asks this agent: "can ask this agent too" ticked.
        pick('a2');
        eq('Soccer Schedule picked: it can ask this one already', [$('peerActs').checked, $('peerAsksBack').checked], [false, true]);
        eq('and its tick says the acting its own sheet gave it (HB-1582 review)', $('peerAsksBackWords').textContent,
          "Soccer Schedule can ask Homework Helper too, and have Homework Helper act on what it asks (set on Soccer Schedule's own sheet).");
        fits('picked');
        // Apply: the one link saved at once, the list drawn again from the answer, both agents' rebuilds offered by name.
        const linked = list.map((c) => (c.id === 'a2' ? Object.assign({}, c, { granted: true }) : c));
        window.__answer = { 'PUT /v1/agents/a1/peers/a2': [{ body: view(linked, both) }] };
        window.__confirmAnswer = true; window.__confirms = [];
        let mark = window.__calls.length;
        $('peerApplyBtn').click();
        await until(() => sentSince(mark).filter((c) => /\/rebuild$/.test(c.path)).length === 2);
        await sleep(100);
        eq('one link sent, then both rebuilt', sentSince(mark).map((c) => [c.method, c.path, c.body]), [
          ['PUT', '/v1/agents/a1/peers/a2', { allowActions: false, asksBack: true }],
          ['POST', '/v1/agents/a1/rebuild', { stoppedWaits: true }], ['POST', '/v1/agents/a2/rebuild', { stoppedWaits: true }]]);
        ok('the rebuild offer names both: ' + window.__confirms.join(' | '),
          window.__confirms.length === 1 && window.__confirms[0].startsWith("Saved: Soccer Schedule answers Homework Helper's questions, and can ask Homework Helper too.\n\nRebuild \"Homework Helper\" and \"Soccer Schedule\" now so both take the change?"));
        eq('said', $('toastBox').textContent, 'Rebuilding Homework Helper and Soccer Schedule…');
        eq('the list drawn again from the answer', rows(),
          ['Meal Planner: Acts on what Homework Helper asks · one way', 'Soccer Schedule: Answers questions only · both ways: it can ask Homework Helper too, and have Homework Helper act on what it asks']);
        eq('the add row empty again', [$('peerPick').value, $('peerActs').checked, $('peerAsksBack').checked], ['', false, false]);
        fits('applied');
        // Acting is asked about first, about the one agent; turned down, nothing is sent.
        pick('a9'); $('peerActs').checked = true;
        window.__confirmAnswer = false; window.__confirms = [];
        mark = window.__calls.length;
        $('peerApplyBtn').click(); await sleep(100);
        ok('asked before acting is granted: ' + window.__confirms.join(' | '), window.__confirms.length === 1
          && window.__confirms[0].startsWith('"Homework Helper" will be allowed to ask "Stock Watcher" to ACT — send mail, change files, run its tools — not just answer questions.'));
        eq('turned down: nothing sent', sentSince(mark), []);
        // ×: the link taken away both ways, after a confirm saying what stops; both rebuilds offered by name.
        const unlinked = linked.map((c) => (c.id === 'a2' ? Object.assign({}, c, { granted: false, asksBack: false, asksBackActs: false }) : c));
        window.__answer = { 'DELETE /v1/agents/a1/peers/a2': [{ body: view(unlinked, both) }] };
        window.__confirmAnswer = true; window.__confirms = [];
        mark = window.__calls.length;
        // Its DELETE held: while it is out, Apply and every × are off, so a second tap sends nothing (HB-1582 review).
        let release = null;
        window.__intercept('DELETE /v1/agents/a1/peers/a2', (input, init = {}) => {
          window.__reply = realFetch;
          return window.__heldReply((r) => { release = () => r(realFetch(input, init)); });
        });
        $('agentPeerList').querySelector('button[aria-label="Remove the link with Soccer Schedule"]').click();
        await until(() => release);
        const held = () => [$('peerApplyBtn').disabled, ...[...$('agentPeerList').querySelectorAll('.peer-x')].map((x) => x.disabled)];
        eq('while its × is out: Apply and both ×s off', held(), [true, true, true]);
        $('agentPeerList').querySelector('button[aria-label="Remove the link with Meal Planner"]').click(); await sleep(50);
        eq('a second × meanwhile asks and sends nothing', [window.__confirms.length, sentSince(mark).length], [1, 1]);
        release();
        await until(() => sentSince(mark).filter((c) => /\/rebuild$/.test(c.path)).length === 2);
        await sleep(100);
        eq('on again once it answered', held(), [false, false]);
        eq('× says what stops', window.__confirms[0],
          'Remove the link between "Homework Helper" and "Soccer Schedule"?\n\nHomework Helper stops asking Soccer Schedule; Soccer Schedule stops asking Homework Helper, and having it act.');
        ok('then both rebuilds offered by name: ' + window.__confirms[1], window.__confirms.length === 2 && window.__confirms[1].includes('Rebuild "Homework Helper" and "Soccer Schedule" now so both take the change?'));
        eq('one link taken away', sentSince(mark).map((c) => c.method + ' ' + c.path), ['DELETE /v1/agents/a1/peers/a2', 'POST /v1/agents/a1/rebuild', 'POST /v1/agents/a2/rebuild']);
        eq('its row gone', rows(), ['Meal Planner: Acts on what Homework Helper asks · one way']);
        fits('removed');
        // An Apply that fails after its link was saved (its call token not made): the error said, and the list read
        // again, as it is now (HB-1582 review).
        const saved = unlinked.map((c) => (c.id === 'a9' ? Object.assign({}, c, { granted: true }) : c));
        window.__override[path] = view(saved);
        window.__answer = { 'PUT /v1/agents/a1/peers/a9': [{ status: 500, body: { error: 'Could not make a call token.' } }] };
        window.__confirms = [];
        mark = window.__calls.length;
        pick('a9'); $('peerApplyBtn').click();
        await until(() => window.__calls.slice(mark).some((c) => c.method === 'GET' && c.path === path) && rows().length === 2);
        await sleep(100);
        eq('failed: sent once, then the list read again', window.__calls.slice(mark).filter((c) => c.path.startsWith(path)).map((c) => c.method + ' ' + c.path),
          ['PUT /v1/agents/a1/peers/a9', 'GET /v1/agents/a1/peers']);
        eq('its error said, and the list as it is now', [$('editErr').textContent, rows()],
          ['Could not make a call token.', ['Meal Planner: Acts on what Homework Helper asks · one way', 'Stock Watcher: Answers questions only · one way']]);
        eq('Apply and its ×s on again', [$('peerApplyBtn').disabled, ...[...$('agentPeerList').querySelectorAll('.peer-x')].map((x) => x.disabled)], [false, false, false]);
        $('editErr').textContent = '';
        fits('failed');
      } finally {
        window.__reply = realFetch;
        window.__answer = {}; window.__confirmAnswer = true; window.__confirms = [];
        delete window.__override[path];
        if (v2AgentDlg.open) v2Close();
      }
    },
    phoneSortButtonsReachable: async () => {
      // Five sort buttons (Cost, Age, Name, Activity, My order) ran past the edge of a phone screen and the
      // last were unreachable (Chris, 2026-10-23): they wrap now, every one inside the screen.
      ok('a phone-wide window: ' + innerWidth, innerWidth <= 420);
      const edges = () => [...document.querySelectorAll('.v2binsort button')].map((b) => [b.textContent.trim(), Math.round(b.getBoundingClientRect().right)]);
      await until(() => document.querySelectorAll('.v2binsort button').length >= 4);
      ok('every sort button inside the screen: ' + JSON.stringify(edges()), edges().every(([, r]) => r > 0 && r <= innerWidth));
      const cost = byText('.v2views button', 'Cost');
      if (cost) {
        cost.click();
        await until(() => document.getElementById('v2sort-cost'));
        ok('with Cost too: ' + JSON.stringify(edges()), edges().length >= 5 && edges().every(([, r]) => r > 0 && r <= innerWidth));
      }
      ok('the page does not scroll sideways: ' + document.documentElement.scrollWidth + ' > ' + innerWidth, document.documentElement.scrollWidth <= innerWidth);
    },
    phoneIconMenu: async () => {
      // HB-0683 on a phone: a touch held still and let go opens the icon's menu, all of it on
      // the screen, also for the icon nearest the edge; a touch elsewhere closes it.
      const menu = document.getElementById('v2Menu');
      const icons = [...document.querySelectorAll('#v2groups .v2agent:not([data-v2fixed])')];
      ok('icons to hold: ' + icons.length, icons.length > 2);
      const right = icons.reduce((m, x) => (x.getBoundingClientRect().right > m.getBoundingClientRect().right ? x : m));
      try {
        for (const el of [icons[0], right]) {
          el.scrollIntoView({ block: 'center' });
          await sleep(150);
          const p = centre(el), at = { bubbles: true, cancelable: true, button: 0, pointerId: 11, pointerType: 'touch', clientX: p.x, clientY: p.y };
          el.dispatchEvent(new PointerEvent('pointerdown', at));
          await sleep(420);
          window.dispatchEvent(new PointerEvent('pointerup', at));
          const name = el.querySelector('.v2name')?.textContent;
          ok(name + ': held and let go, its menu', !menu.hidden && menu.textContent.includes(name) && menu.querySelectorAll('button').length >= 4);
          const r = menu.getBoundingClientRect();
          ok(name + ': the menu on the screen: ' + JSON.stringify([r.left, r.top, r.right, r.bottom].map(Math.round)) + ' in ' + innerWidth + '×' + innerHeight,
            r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight);
          const ic = el.querySelector('.v2ic').getBoundingClientRect();
          ok(name + ': the held icon stays in sight: menu ' + JSON.stringify([r.top, r.bottom].map(Math.round)) + ', icon ' + JSON.stringify([ic.top, ic.bottom].map(Math.round)),
            r.bottom <= ic.top || r.top >= ic.bottom || r.right <= ic.left || r.left >= ic.right);
          ok('the page does not scroll sideways', document.documentElement.scrollWidth <= innerWidth);
          document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 12, pointerType: 'touch', button: 0 }));
          ok('a touch elsewhere closes it', menu.hidden);
          await sleep(700);
        }
      } finally { v2CloseMenu(false); window.scrollTo(0, 0); }
    },
    phoneBrowserSignIn: async () => {
      // HB-0680 on a phone: the panel fills the screen with nothing off its edge; a tap is a click
      // where it lifted, and a finger dragged scrolls the page instead.
      const a1 = v2Find('a1'), was = a1.browser;
      const realFetch = window.__reply, enc = new TextEncoder(), posts = [];
      let ctl, size;
      window.__override['/v1/agents/a1/browser'] = { on: true, running: true };
      scenarioReply('DELETE /v1/agents/a1/browser/panel/pp1', null, 204);
      const panel = '/v1/agents/a1/browser/panel';
      scenarioReply('POST ' + panel, body => { size = body; return { panel: 'pp1' }; }, 201);
      window.__intercept('GET ' + panel + '/pp1/stream', () => new Response(window.__fixtureStream({
        start(controller) { ctl = controller; },
      }, undefined, { held: true }), { headers: { 'content-type': 'text/event-stream' } }));
      window.__intercept('POST ' + panel + '/pp1/input', (_input, init) => {
        posts.push(...JSON.parse(init.body).ops);
        return new Response(null, { status: 204 });
      });
      const scr = document.getElementById('bpScreen');
      const touch = (type, x, y) => scr.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 31, pointerType: 'touch', button: 0, clientX: x, clientY: y }));
      try {
        a1.browser = true;
        openV2Agent('a1', 'advanced');
        const btn = await until(() => document.getElementById('v2BrowserSignIn'));
        btn.scrollIntoView({ block: 'center' });
        btn.click();
        await until(() => ctl && size);
        const c = document.createElement('canvas'); c.width = size.w; c.height = size.h;
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, size.w, size.h); g.fillStyle = '#222'; g.font = '22px sans-serif'; g.fillText('Sign in', 20, 50);
        ctl.enqueue(enc.encode('data: ' + JSON.stringify({ t: 'frame', data: c.toDataURL('image/jpeg', 0.7).split(',')[1], w: size.w, h: size.h }) + '\n\n'));
        await until(() => (scr.getAttribute('src') || '').startsWith('data:'));
        await sleep(100);
        const d = bpDlg.getBoundingClientRect();
        ok('the panel is on the screen: ' + JSON.stringify([d.left, d.right].map(Math.round)) + ' of ' + innerWidth, d.left >= 0 && d.right <= innerWidth + 0.5);
        ok('the console\'s kind of window, not a side panel', !bpDlg.classList.contains('v2panel') && !bpDlg.querySelector('.v2pbar'));
        ok('no sideways scroll', document.documentElement.scrollWidth <= innerWidth);
        const off = [...bpDlg.querySelectorAll('button, input')].filter((el) => el.getClientRects().length && (el.getBoundingClientRect().right > d.right + 0.5 || el.getBoundingClientRect().left < d.left - 0.5));
        ok('every button and box inside it: ' + off.map((el) => el.textContent || el.id).join(', '), off.length === 0);
        ok('the picture has room: ' + JSON.stringify(size), size.w >= 200 && size.h >= 200);
        const r = scr.getBoundingClientRect(), mid = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        touch('pointerdown', mid.x, mid.y);
        touch('pointerup', mid.x, mid.y);
        await until(() => posts.some((o) => o.k === 'mouse' && o.type === 'up'));
        ok('a tap is a click: ' + posts.map((o) => o.type).join(' '), posts.filter((o) => o.k === 'mouse').map((o) => o.type).join(' ') === 'move down up');
        const n = posts.length;
        touch('pointerdown', mid.x, mid.y + 60);
        touch('pointermove', mid.x, mid.y + 30);
        touch('pointermove', mid.x, mid.y);
        touch('pointerup', mid.x, mid.y);
        await until(() => posts.slice(n).some((o) => o.k === 'wheel'));
        await sleep(100);
        const after = posts.slice(n);
        ok('a drag scrolls, and clicks nothing: ' + JSON.stringify(after), after.every((o) => o.k === 'wheel') && after.reduce((t, o) => t + o.dy, 0) > 0);
      } finally {
        if (bpDlg.open) bpClose();
        window.__reply = realFetch;
        delete window.__override['/v1/agents/a1/browser'];
        a1.browser = was;
        v2Close();
      }
    },
    phoneBrowserKeepLogins: async () => {
      // HB-0680 part 2 on a phone: the switch, Forget logins and the sites, all on the screen.
      const a1 = v2Find('a1'), was = { browser: a1.browser, keeps: a1.keepsLogins };
      window.__override['/v1/agents/a1/browser'] = { on: true, running: true, keepsLogins: true, profileMB: 31, sites: [{ site: 'accounts.example.org', at: '2026-11-13T10:00:00Z' }, { site: 'a-rather-long-sign-in-host-name.example.net', at: '2026-11-12T09:00:00Z' }], steeredBy: [] };
      try {
        a1.browser = true; a1.keepsLogins = true;
        openV2Agent('a1', 'advanced');
        const sel = await until(() => document.getElementById('v2BrowserKeep'));
        const sites = await until(() => !document.getElementById('v2BrowserSites').hidden && document.getElementById('v2BrowserSites'));
        sel.scrollIntoView({ block: 'center' });
        await sleep(50);
        const out = [sel, document.getElementById('v2BrowserForget'), sites].filter((el) => { const r = el.getBoundingClientRect(); return r.left < -0.5 || r.right > innerWidth + 0.5; });
        ok('the switch, Forget and the sites are on the screen: ' + out.map((el) => el.id).join(', '), out.length === 0);
        ok('no sideways scroll', document.documentElement.scrollWidth <= innerWidth);
      } finally {
        delete window.__override['/v1/agents/a1/browser'];
        a1.browser = was.browser; a1.keepsLogins = was.keeps;
        v2Close();
      }
    },
    phoneChipsBelowTheStatusBar: async () => {
      // An iPhone home-screen app: a 59px status bar inside the page (safe-area inset).
      // The header pinned at the inset covered what came right after it: on an install
      // with Setup done, the first row of View by chips, which at the top of the page
      // could never be scrolled into view (HB-0096).
      const root = document.documentElement;
      try {
        root.style.setProperty('--safe-top', '59px');
        scrollTo(0, 0);
        await until(() => document.querySelector('.v2views button'));
        // Virtual-time Chrome may never deliver native animation frames. Use the harness's
        // two frames, then measure the real layout with the same safe-area assertions below.
        window.__frame(); window.__frame();
        const header = document.getElementById('v2Header');
        const head = header.getBoundingClientRect();
        const next = [...header.parentElement.children].slice([...header.parentElement.children].indexOf(header) + 1)
          .find((e) => e.offsetHeight > 0 && getComputedStyle(e).position !== 'fixed');
        const below = next.getBoundingClientRect();
        ok('the header starts at the top, under the status bar: ' + Math.round(head.top), Math.round(head.top) === 0);
        ok('and ends below it: ' + Math.round(head.bottom), head.bottom >= 59 + 30);
        ok('what follows it (' + (next.id || next.className) + ') starts below it: ' + Math.round(below.top) + ' >= ' + Math.round(head.bottom), below.top >= head.bottom - 1);
      } finally {
        root.style.removeProperty('--safe-top');
      }
    },
    phoneFileHasAWayBack: async () => {
      // A file opened from Files on a phone: ← Back is on the screen (the app from the home screen has no browser bar).
      window.__override['/v1/agents/a1/fs'] = { path: '', entries: [{ name: 'notes.txt', type: 'file', size: 10, mtime: '' }] };
      window.__override['/v1/agents/a1/fs/file'] = 'a note';
      try {
        openV2Agent('a1', 'files');
        const a = await until(() => [...document.querySelectorAll('#v2FilesDrop tbody a')].find((x) => x.textContent.trim() === 'notes.txt'));
        a.click();
        await until(() => document.getElementById('v2FileBody')?.textContent.includes('a note'));
        const back = byText('#v2Files button', '← Back');
        const r = back.getBoundingClientRect();
        ok('← Back is on the screen: ' + JSON.stringify(r), r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight);
        back.click();
        await until(() => document.querySelector('#v2FilesDrop tbody tr'));
      } finally {
        v2Close();
        delete window.__override['/v1/agents/a1/fs']; delete window.__override['/v1/agents/a1/fs/file']; v2FilesPath.delete('a1');
      }
    },
    searchHealthAndSwitch: async () => {
      // The fleet: what is in use, why, and a test that shows the answer (HB-0390, HB-0391).
      const out = { mode: 'auto', active: 'duckduckgo', keySet: true, why: 'The Brave key has run out of quota.', checkedAt: '2026-11-03T10:00:00Z',
        brave: { status: 'exhausted', detail: 'The Brave key has run out of quota.', resetsAt: '2026-11-20T00:00:00Z' }, duckduckgo: { status: 'ok', detail: 'DuckDuckGo works.' }, applied: { at: '2026-11-03T10:00:05Z', changed: 3, failed: ['Kitchen'], rebuild: 2 } };
      window.__answer = { 'POST /v1/web-search/check': [{ body: out }], 'PUT /v1/web-search': [{ body: { ...out, mode: 'duckduckgo', why: 'You chose DuckDuckGo.' } }] };
      await testFleetSearch();
      ok('the POST was made', calls('POST', /\/v1\/web-search\/check$/).length === 1);
      const health = document.getElementById('searchHealth').textContent;
      ok('names what is in use: ' + health, health.includes('In use: DuckDuckGo'));
      ok('says why', health.includes('run out of quota'));
      ok('says when it returns', health.includes("quota returns"));
      ok('names an agent not moved', health.includes('Kitchen'));
      ok('says how many wait for a rebuild', health.includes('2 on DuckDuckGo until their next Rebuild'));
      const mode = document.getElementById('searchMode');
      mode.value = 'duckduckgo'; mode.dispatchEvent(new Event('change', { bubbles: true }));
      const put = await until(() => calls('PUT', /\/v1\/web-search$/)[0]);
      eq('the mode chosen', put.body, { mode: 'duckduckgo' });
      await until(() => document.getElementById('searchHealth').textContent.includes('You chose DuckDuckGo'));
      // One agent: the test says who answered, and a failure says why.
      openV2Agent('a1', 'advanced');
      const btn = await until(() => document.getElementById('agentSearchTestBtn'));
      window.__answer = { 'POST /v1/agents/a1/search-test': [{ body: { ok: true, provider: 'duckduckgo', results: 1, detail: 'Search works: DuckDuckGo answered.' } }, { body: { ok: false, why: 'quota', provider: 'brave', detail: 'Brave refused: its quota or rate limit is used up.' } }, { status: 409, body: { error: 'Start the agent first: this runs a real search inside it.' } }] };
      btn.click();
      await until(() => document.getElementById('agentSearchTestOut').textContent.includes('DuckDuckGo answered'));
      btn.click();
      await until(() => document.getElementById('agentSearchTestOut').textContent.includes('⚠ Brave refused'));
      btn.click();
      await until(() => document.getElementById('agentSearchTestOut').textContent.includes('Start the agent first'));
      ok('the button is usable again', !btn.disabled);
      v2Close();
      window.__answer = {};
    },
    searchTurnedAway: async () => {
      // HB-0455: DuckDuckGo answers this machine with a challenge page. The page says there is no free search here and a Brave key is needed.
      const away = { status: 'turned-away', detail: 'DuckDuckGo turns this machine away: it answered with a challenge page, not results. So this machine gets no free search from DuckDuckGo, and agents can search only with a working Brave key.' };
      const noKey = { mode: 'auto', active: 'duckduckgo', keySet: false, why: 'No Brave key is set.', checkedAt: '2026-11-05T10:00:00Z', duckduckgo: away };
      try {
        window.__answer = { 'POST /v1/web-search/check': [{ body: noKey }] };
        await testFleetSearch();
        const health = () => document.getElementById('searchHealth').textContent;
        ok('it says agents have no search: ' + health(), health().includes('Agents have no working web search'));
        ok('and why, and what is needed', health().includes('no free search from DuckDuckGo') && health().includes('Brave key is needed') && health().includes('Paste one above'));
        ok('not "answered with no results"', !health().includes('answered with no results'));
        // A key that works, with DuckDuckGo chosen by hand: it says to choose Brave.
        renderSearchHealth({ ...noKey, mode: 'duckduckgo', keySet: true, why: 'You chose DuckDuckGo.', brave: { status: 'ok', detail: 'Brave works.' } });
        ok('a working key: choose Brave', health().includes('yours works') && !health().includes('Paste one above'));
        // On Brave: there is nothing to fall back on.
        renderSearchHealth({ ...noKey, active: 'brave', keySet: true, why: 'Brave has quota.', brave: { status: 'ok', detail: 'Brave works.' } });
        ok('on Brave: no fallback, said quietly', health().includes('agents stay on Brave even when it runs low') && !health().includes('Agents have no working web search'));
        // On Brave and nearly out: it stays there, and says so (review of HB-0455).
        renderSearchHealth({ ...noKey, active: 'brave', keySet: true, why: 'The Brave key has 5 queries left. DuckDuckGo turns this machine away, so agents stay on Brave until it runs out.', brave: { status: 'low', detail: 'The Brave key has 5 queries left.' } });
        ok('nearly out: stays on Brave until it runs out', health().includes('The Brave key is nearly out') && health().includes('stay on Brave until it runs out') && !health().includes('if the Brave key runs out'));
        // DuckDuckGo working: no such line.
        renderSearchHealth({ ...noKey, duckduckgo: { status: 'ok', detail: 'DuckDuckGo works.' } });
        ok('DuckDuckGo works: nothing said', !document.getElementById('searchTurnedAway'));
      } finally {
        window.__answer = {};
      }
    },
    braveUsagePanel: async () => {
      // HB-0532: the month's Brave searches — what is left, a bar per day, who searches most, the cost, and the price.
      const days = Array.from({ length: 30 }, (_, i) => ({ day: '2026-11-' + String(i + 1).padStart(2, '0'), brave: i < 10 ? 40 : 0, other: i === 2 ? 7 : 0 }));
      const usage = { period: { start: '2026-11-01T00:00:00.000Z', end: '2026-12-01T00:00:00.000Z', basis: 'calendar', elapsedDays: 10.5, days: 30 },
        brave: 400, other: 7, cached: 4, byDay: days,
        byAgent: [
          { id: 'a1', name: 'Market Watch', kind: 'agent', brave: 300, other: 0, cached: 0, cost: 1.5 },
          { id: 'a2', name: 'Trip Planner', kind: 'agent', brave: 50, other: 7, cached: 4, cost: 0.25 },
          { id: '__checks__', name: "Hatchabot's checks", kind: 'checks', brave: 50, other: 0, cached: 0, cost: 0.25 },
        ],
        allowance: { kind: 'credit', free: 1000, used: 400, left: 600 }, price: { per1000: 5, monthlyCredit: 5 },
        cost: { gross: 2, net: 0, projectedNet: 0.71 }, projected: 1143, runsOut: '2026-11-27', keySet: true, active: 'brave' };
      try {
        window.__override['/v1/web-search/usage'] = usage;
        await loadSearchUsage();
        const el = document.getElementById('searchUsage');
        const text = () => el.textContent.replace(/\s+/g, ' ');
        ok('says what is left: ' + text().slice(0, 160), text().includes('600 of 1,000 free searches left'));
        ok('the drawer heading says it too', document.getElementById('searchUsageSum').textContent.includes('400 of 1,000 free searches used this month'));
        const used = el.querySelector('.sv-used');
        ok('the meter is 40% full: ' + used?.style.width, parseFloat(used?.style.width) === 40);
        ok('a mark where this pace ends the month', !!el.querySelector('.sv-proj'));
        ok('says when the free credit runs out', text().includes('free credit runs out about') && /Nov 27|27 Nov/.test(text()));
        ok('the cost so far and by month end', text().includes('Estimated cost: $0.00 so far') && text().includes('$0.71 by month end'));
        const bars = el.querySelectorAll('.sv-day');
        eq('a bar per day', bars.length, 30);
        ok('a bar says its numbers: ' + bars[2].title, bars[2].title.includes('40 Brave') && bars[2].title.includes('7 other'));
        ok('two kinds of search: a legend', text().includes('DuckDuckGo and others'));
        const names = [...el.querySelectorAll('.sv-name')].map((x) => x.textContent);
        eq('who searches most, most first', names, ['Market Watch', 'Trip Planner', "Hatchabot's checks"]);
        ok('their share and cost', text().includes('300 · 75% · $1.50'));
        ok('cached answers are said apart', text().includes("4 more were answered from OpenClaw's cache"));
        // The price: saved, and the panel shows the answer.
        window.__answer = { 'PUT /v1/web-search': [{ body: { ...usage, price: { per1000: 4, monthlyCredit: 0 }, cost: { gross: 1.6, net: 1.6, projectedNet: 4.57 } } }] };
        document.getElementById('searchPricePer').value = '4';
        document.getElementById('searchPriceCredit').value = '0';
        document.getElementById('searchPriceSaveBtn').click();
        const put = await until(() => calls('PUT', /\/v1\/web-search$/).find((c) => c.body?.price));
        eq('the price sent', put.body, { price: { per1000: 4, monthlyCredit: 0 } });
        await until(() => text().includes('Estimated cost: $1.60 so far'));
        // No key and no searches: nothing to show.
        renderSearchUsage({ ...usage, keySet: false, brave: 0, other: 0, byAgent: [], allowance: undefined });
        ok('no key, no searches: empty', el.textContent.trim() === '' && document.getElementById('searchUsageSum').textContent === '');
      } finally {
        delete window.__override['/v1/web-search/usage'];
        window.__answer = {};
      }
    },
    agentGmailTest: async () => {
      // The owner's request (2026-11-03): a button per account that has Gmail; it says what the test said.
      window.__override['/v1/agents/a1/connections'] = { accounts: [
        { email: 'mara@example.org', client: 'default', auth: 'oauth', services: ['gmail', 'calendar'] },
        { email: 'jo@example.org', client: 'default', auth: 'oauth', services: ['calendar'] },
      ] };
      try {
        openV2Agent('a1', 'knowledge');
        const list = await until(() => { const el = document.getElementById('connList'); return el?.querySelectorAll('.pair').length === 2 && el; });
        const rows = [...list.querySelectorAll('.pair')];
        const btn = () => rows[0].querySelector('button:not(.danger)');
        ok('the account with Gmail has the button', btn()?.textContent === 'Test Gmail');
        ok('the account without Gmail has none', !rows[1].querySelector('button:not(.danger)'));
        window.__answer = { 'POST /v1/agents/a1/connections/mara%40example.org/test': [
          { body: { ok: true, detail: 'Gmail works: the sign-in is good, and the inbox answered (12 messages).' } },
          { body: { ok: false, why: 'signin', detail: 'Google no longer accepts this sign-in: it expired or was revoked.' } },
          { status: 409, body: { error: 'Start the agent first: this test runs inside it.' } },
        ] };
        const out = document.getElementById('connGmailOut0');
        btn().click();
        await until(() => out.textContent.includes('✓ Gmail works'));
        btn().click();
        await until(() => out.textContent.includes('⚠ Google no longer accepts'));
        btn().click();
        await until(() => out.textContent.includes('Start the agent first'));
        ok('the button is usable again', !btn().disabled);
        v2Close();
      } finally {
        delete window.__override['/v1/agents/a1/connections'];
        window.__answer = {};
      }
    },
    phoneHeaderShowsTheVersion: async () => {
      // The owner (2026-11-07): "i can't see the version of hatchabot in the header" on a phone.
      const ver = document.getElementById('v2AppVer'), header = document.getElementById('v2Header');
      const dim = getComputedStyle(document.querySelector('.sub')).color;
      const check = (what) => {
        const r = ver.getBoundingClientRect(), h = header.getBoundingClientRect();
        ok(what + ': the version shows: ' + JSON.stringify(r), r.width > 20 && r.height >= 8 && getComputedStyle(ver).visibility !== 'hidden');
        eq(what + ': it names the build, as the page\'s meta tag gives it', ver.textContent, 'v' + document.querySelector('meta[name="hatchabot-version"]').content);
        ok(what + ': inside the header', r.top >= h.top && r.bottom <= h.bottom && r.left >= 0);
        ok(what + ': dim, not a colour of its own', getComputedStyle(ver).color === dim);
        const parts = [...header.querySelectorAll('.v2brand img, .v2hubactions button:not([hidden]), .v2avatar, #v2AppVer')].filter((e) => e.getBoundingClientRect().width > 0);
        const out = parts.filter((e) => { const b = e.getBoundingClientRect(); return b.left < 0 || b.right > innerWidth; });
        ok(what + ': nothing past the edge: ' + out.map((e) => e.getAttribute('aria-label') || e.id || e.tagName).join(', '), !out.length);
        const hit = [...header.querySelectorAll('.v2hubactions button:not([hidden]), #v2AvatarBtn')].filter((b) => { const q = b.getBoundingClientRect(); return q.width > 0 && q.left < r.right && q.right > r.left && q.top < r.bottom && q.bottom > r.top; });
        ok(what + ': clear of the buttons: ' + hit.map((b) => b.getAttribute('aria-label') || b.id).join(', '), !hit.length);
        // A row that gives way (HB-0605) must not paint its buttons over each other or the account button.
        const row = [...header.querySelectorAll('.v2hubactions button:not([hidden]), #v2AvatarBtn')].map((b) => [b.getAttribute('aria-label') || b.id, b.getBoundingClientRect()]).filter(([, q]) => q.width > 0);
        const over = row.filter(([, a], i) => row.some(([, b], j) => j !== i && a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom && a.bottom > b.top)).map(([n]) => n);
        ok(what + ': no button over another: ' + over.join(', '), !over.length);
        ok(what + ': no sideways scroll: ' + document.documentElement.scrollWidth, document.documentElement.scrollWidth <= innerWidth);
      };
      scrollTo(0, 0);
      check('a ' + innerWidth + ' px phone');
      const inbox = document.getElementById('v2InboxBtn'), was = inbox.hidden;
      try { inbox.hidden = false; check('with Inbox showing too'); } finally { inbox.hidden = was; }
    },
    phoneSheetHasAWayBack: async () => {
      // The owner (2026-11-07): "it feels awkward to click away to return from an agent to the main screen".
      try {
        openV2Agent('a1');
        const bar = document.getElementById('v2AgentBar');
        const back = bar.querySelector('.v2sback');
        const r = back.getBoundingClientRect();
        ok('‹ Back is at the top left: ' + JSON.stringify(r), r.width >= 32 && r.height >= 32 && r.left >= 0 && r.left < 30 && r.top >= 0 && r.bottom <= 120);
        eq('it says where it goes', back.getAttribute('aria-label'), 'Back to all agents');
        ok('one control: the ✕ gives way', getComputedStyle(bar.querySelector('.v2sclose')).display === 'none');
        const box = v2AgentDlg.getBoundingClientRect();
        ok('the home screen shows above the sheet: ' + Math.round(box.top), box.top >= 40 && box.top <= 60);
        ok('the sheet fits the screen: ' + JSON.stringify(box), box.left >= 0 && Math.round(box.right) <= innerWidth && Math.round(box.bottom) <= innerHeight);
        ok('the name keeps room: ' + Math.round(document.getElementById('v2AgentName').getBoundingClientRect().width), document.getElementById('v2AgentName').getBoundingClientRect().width >= 60);
        const named = [...bar.querySelectorAll('button')].filter((b) => getComputedStyle(b).display !== 'none').map((b) => b.getAttribute('aria-label') || b.innerText.trim());
        ok('its buttons, down to their emoji, keep their names: ' + named.join(' | '), named.includes('Back to all agents') && named.includes('Chat') && named.every((x) => /[A-Za-z]{3}/.test(x)));
        // At the foot of a long tab, Back is where it was.
        const pane = document.getElementById('v2Pane');
        pane.scrollTop = pane.scrollHeight;
        await sleep(30);
        ok('the tab scrolled: ' + pane.scrollTop, pane.scrollTop > 100);
        const r2 = back.getBoundingClientRect();
        ok('‹ Back stays put: ' + Math.round(r2.top) + ' (was ' + Math.round(r.top) + ')', Math.abs(r2.top - r.top) < 1);
        back.click();
        ok('‹ Back goes home', !v2AgentDlg.open);
        // The check's Chrome does not always deliver a dialog's close event, so it is sent here as a browser would.
        v2AgentDlg.dispatchEvent(new Event('close'));
        eq('the sheet let go of its agent', v2AgentId, null);
        // A tap on the strip of home screen above it goes home too; a tap on the sheet does not.
        openV2Agent('a1');
        document.getElementById('v2AgentName').click();
        ok('a tap on the sheet keeps it', v2AgentDlg.open);
        v2AgentDlg.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: Math.round(innerWidth / 2), clientY: Math.round(box.top / 2) }));
        ok('a tap above it closes it', !v2AgentDlg.open);
        v2AgentDlg.dispatchEvent(new Event('close'));
        eq('and let go of its agent', v2AgentId, null);
      } finally { v2Close(); }
    },
    phoneTasksFit: async () => {
      // Schedule on a phone (2026-11-07): each task row's four buttons sat in one line beside its words,
      // so the tab was ~404 px at least and ran off the right of the screen, Delete and Add task with it.
      const task = { id: 'c8', name: 'W'.repeat(80), scheduleKind: 'cron', scheduleExpr: '0 8 * * 1-5', scheduleTz: 'America/Toronto', enabled: true, payloadKind: 'agentTurn', message: 'Post the pre-market briefing', lastStatus: 'ok', consecutiveErrors: 0 };
      window.__override['/v1/agents/a1/crons'] = { crons: [task, { ...task, id: 'c9', name: 'Weekly portfolio check' }], waiting: [], notes: ['c8'], noteReach: false };
      scenarioReply('GET /v1/agents/a1/fs', { path: '', entries: [] });
      const outside = (sel) => [...document.querySelectorAll(sel)].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.left < 0 || r.right > innerWidth); }).map((el) => (el.id || el.textContent.trim()).slice(0, 30));
      try {
        openV2Agent('a1', 'schedule');
        await until(() => document.querySelectorAll('#cronList .pair').length === 2);
        eq('the Tasks tab fits the screen', outside('#cronBody *'), []);
        const row = document.querySelector('#cronList .pair'), words = row.querySelector('.grow');
        ok('a task\'s words keep its width: ' + Math.round(words.getBoundingClientRect().width) + ' of ' + Math.round(row.getBoundingClientRect().width), words.getBoundingClientRect().width > row.getBoundingClientRect().width * 0.8);
        ok('its buttons are under them', [...row.querySelectorAll(':scope > button')].every((b) => b.getBoundingClientRect().top >= words.getBoundingClientRect().bottom - 1));
        byText('#cronList button', 'Edit').click();
        ok('the Edit toast wraps the long name at ' + innerWidth, $('toastBox').scrollWidth <= $('toastBox').clientWidth + 1 && outside('#toastBox').length === 0);
        const checkEdit = label => {
          eq(label + ' displays the full task name', $('cronEditNote').querySelector('b').textContent, task.name);
          eq(label + ' fits at ' + innerWidth, outside('#cronBody *'), []);
          ok(label + ' wraps inside the banner', $('cronEditNote').scrollWidth <= $('cronEditNote').clientWidth + 1);
        };
        checkEdit('Edit');
        $('v2tab-files').click();
        $('v2tab-schedule').click();
        checkEdit('Restored edit');
      } finally {
        v2Close();
        delete window.__override['/v1/agents/a1/crons'];
      }
    },
    phoneDerivedImagesRunnerWords: async () => {
      // HB-1572 review 1: at a phone's width, Derived images' words of where each one was built and of a last Rebuild
      // here that did not finish, Runtime images' copy row, and an import's question naming the runner are there, and
      // each button can be reached (the tables scroll sideways in their own box, never the page).
      ok('a phone-wide window: ' + innerWidth, innerWidth <= 420);
      const row = (name, extra) => ({ name, tag: 'hatchabot-runtime:derived-' + name, status: 'READY', dockerfile: 'RUN apt-get install -y made-up-tool', basePackages: [], base: 'hatchabot-runtime:2026.9.8', builtAt: '2026-10-01T00:00:00Z', pinnedBy: 0, ...extra });
      const tag = 'hatchabot-runtime:derived-made-up-shed';
      window.__override['/v1/images'] = { images: [
        row('made-up-shed', { machine: { name: 'Shed' } }),
        row('made-up-away', { machine: { unknown: true, onThisMachine: false } }),
        row('made-up-cut', { machine: { unknown: true, onThisMachine: true }, error: 'interrupted by a restart — press Rebuild' }) ] };
      window.__override['/v1/runtime/images'] = { unpinned: [], defaultInfo: { openclawVersion: '2026.9.8', resolvesTo: ['hatchabot-runtime:2026.9.8'] }, tags: [
        { tag: 'hatchabot-runtime:latest', exists: true, isDefault: true, openclawVersion: '2026.9.8', pinned: [], classes: [], blockers: [] },
        { tag, exists: true, openclawVersion: '2026.9.8', derived: { name: 'made-up-shed', status: 'READY', base: 'hatchabot-runtime:2026.9.8', copyOf: 'Shed', summary: 'RUN apt-get install -y made-up-tool' }, pinned: [], classes: [], blockers: [] } ] };
      /** Scrolled into its box's view, each button is inside the screen. */
      const unreachable = (buttons) => buttons.filter((b) => { b.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = b.getBoundingClientRect(); return !(r.width > 0 && r.left >= -1 && r.right <= innerWidth + 1); }).map((b) => b.textContent.trim() || b.title);
      const key = 'POST /v1/agents/import';
      try {
        await openAiDlg('derived');
        const tr = (name) => [...document.querySelectorAll('#derivedList tbody tr:not(.rt-under)')].find((r) => r.textContent.includes(name));
        await until(() => tr('made-up-cut'));
        ok('built on Shed: ' + tr('made-up-shed').textContent.slice(0, 120), /built on Shed/.test(tr('made-up-shed').textContent));
        ok('not on this machine', /not on this machine/.test(tr('made-up-away').textContent));
        ok('its last Rebuild here did not finish', /Its last Rebuild here did not finish: interrupted by a restart/.test(tr('made-up-cut').nextElementSibling.textContent));
        const derivedButtons = [...document.querySelectorAll('#derivedList tbody tr:not(.rt-under) button')];
        eq('every Derived images button can be reached', unreachable(derivedButtons), []);
        await openAiDlg('runtime');
        const copy = await until(() => [...document.querySelectorAll('#rtList tr')].find((r) => r.textContent.includes(imageTagOf(tag)) && r.querySelector('button')));
        ok('the copy row says so: ' + copy.textContent.slice(0, 120), /derived · a copy/.test(copy.textContent) && /its own build is on Shed/.test(copy.textContent));
        eq('every button of the copy row can be reached', unreachable([...copy.querySelectorAll('button')]), []);
        aiDlg.close();
        ok('the page does not scroll sideways: ' + document.documentElement.scrollWidth, document.documentElement.scrollWidth <= innerWidth);
        // An import's question names the runner, and its dialog fits the screen.
        scenarioReply(key, { code: 'image_decision', image: 'hatchabot-runtime:derived-made-up-media', mayBuild: true, has: 'none', where: 'Shed',
          error: 'This agent is pinned to the image hatchabot-runtime:derived-made-up-media, which Shed does not have.',
          recipe: { base: 'hatchabot-runtime:2026.9.8', packages: [], lines: 'RUN apt-get install -y made-up-tool' } }, 409);
        window.__confirmByHand = true;
        const importing = importAgentFile(new File(['fixture'], 'fixture.hatchabot'));
        await until(() => $('confirmDlg').open);
        ok('asked to build it on Shed', $('confirmText').textContent.includes('Build this image on Shed?'));
        const box = $('confirmDlg').getBoundingClientRect();
        ok('its dialog fits the screen: ' + JSON.stringify([Math.round(box.left), Math.round(box.right)]), box.left >= -1 && box.right <= innerWidth + 1);
        eq('its buttons can be reached', unreachable([$('confirmYes'), $('confirmNo')]), []);
        $('confirmNo').click();
        await until(() => $('confirmDlg').open && !$('confirmText').textContent.includes('Build this image'));
        $('confirmNo').click();
        await importing;
      } finally {
        window.__confirmByHand = false;
        if ($('confirmDlg').open) $('confirmNo').click();
        if (aiDlg.open) aiDlg.close();
        delete window.__override['/v1/images']; delete window.__override['/v1/runtime/images']; delete window.__routes[key];
      }
    },
    phoneAccessAndSpendingFit: async () => {
      // Sharing → Access and Usage → Spending on a phone (2026-10-25): nothing past the edge, and an
      // Access row's words keep most of its width (they were squeezed to a word a line).
      const month = new Date().toISOString().slice(0, 7);
      window.__override['/v1/agents/a1/access'] = accOv();
      window.__override['/v1/budgets'] = { month, tz: 'UTC', agents: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING', billing: 'api', spent: 12, lastMonth: 10, monthlyNow: 14, suggested: 20,
        alertEvery: { every: 5, month, spent: 12, passed: 2, next: 15 }, budget: { scope: 'a1', usd: 20, atLimit: 'warn', month, spent: 12, pct: 60, level: 0, resetsOn: 'next 1st' } }] };
      v2AccessCache = null;
      const outside = (sel) => [...document.querySelectorAll(sel)].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.left < 0 || r.right > innerWidth); }).map((el) => el.textContent.trim().slice(0, 30));
      try {
        openV2Agent('a1', 'sharing');
        await until(() => document.querySelectorAll('#v2Access .v2accrow').length === 4);
        ok('Access fits the screen: ' + JSON.stringify(outside('#v2Access *')), !outside('#v2Access *').length);
        const row = accRow('self@example.org');
        ok('a row\'s words keep most of it: ' + Math.round(row.children[1].getBoundingClientRect().width) + ' of ' + Math.round(row.getBoundingClientRect().width), row.children[1].getBoundingClientRect().width > row.getBoundingClientRect().width * 0.5);
        v2Close();
        openV2Agent('a1', 'usage');
        await until(() => document.getElementById('bgUsd_a1'));
        ok('Spending fits the screen: ' + JSON.stringify(outside('#v2BudgetRow *')), !outside('#v2BudgetRow *').length);
      } finally {
        v2Close();
        delete window.__override['/v1/agents/a1/access']; delete window.__override['/v1/budgets']; v2AccessCache = null;
      }
    },
    phoneInspectorShowsTheFile: async () => {
      // An archived agent's inspector on a phone (review of HB-0610): the file list runs the width, the file
      // under it, so a file tapped at the foot of a long list loaded out of sight. It is brought into view.
      const files = Array.from({ length: 20 }, (_, i) => ({ name: 'memory/2026-10-' + String(i + 10) + '.md', bytes: 1200 + i }));
      window.__override['/v1/agents/a1/inspect'] = { files, transcriptTurns: 3 };
      // Long files: a page with room to scroll each one to the top of the screen.
      const notes = (head, line) => head + '\n\n' + Array.from({ length: 40 }, (_, i) => '- ' + line + ' (' + (i + 1) + ')').join('\n');
      window.__override['/v1/agents/a1/inspect/file/' + encodeURIComponent(files[19].name)] = { content: notes('# The last day', 'Spelling test on Friday') };
      window.__override['/v1/agents/a1/inspect/file/' + encodeURIComponent(files[18].name)] = { content: notes('# The day before', 'Library books back on Thursday') };
      const h = auditHold();
      try {
        await openInspect('a1', 'Homework Helper');
        const body = document.getElementById('inspFileBody');
        const last = await until(() => document.querySelectorAll('#inspFileList .inspfile')[19]);
        ok('the file starts below the screen: ' + Math.round(body.getBoundingClientRect().top), body.getBoundingClientRect().top > innerHeight);
        last.click();
        await until(() => body.textContent.includes('Spelling test'));
        // In view: all of it, or (a long one) its start in the top half of the screen.
        const r = body.getBoundingClientRect();
        ok('a tapped file is brought into view: ' + Math.round(r.top) + ' to ' + Math.round(r.bottom) + ' of ' + innerHeight, r.top >= -1 && (r.bottom <= innerHeight + 1 || r.top < innerHeight / 2));
        // The list scrolled back to where the file starts in sight: a tap there leaves it where it is.
        const prev = document.querySelectorAll('#inspFileList .inspfile')[18];
        prev.scrollIntoView({ block: 'center' });
        const at = body.getBoundingClientRect().top, shown = Math.min(inspectDlg.getBoundingClientRect().bottom, innerHeight);
        ok('the file starts in sight: ' + Math.round(at) + ' of ' + Math.round(shown), at > 0 && at < shown - 48);
        // Hold the real request so browser scroll anchoring cannot hide a collapse
        // to the one-line Loading message between two instant stub responses (HB-1593).
        h.once('/v1/agents/a1/inspect/file/' + encodeURIComponent(files[18].name));
        prev.click();
        await until(() => h.held.length === 1);
        eq('the selected file is still loading', body.textContent, 'Loading…');
        ok('loading keeps the file in place: ' + Math.round(at) + ' then ' + Math.round(body.getBoundingClientRect().top), Math.abs(body.getBoundingClientRect().top - at) <= 1);
        await h.free();
        await until(() => body.textContent.includes('Library books'));
        ok('a tap with the file in sight scrolls nothing: ' + Math.round(at) + ' then ' + Math.round(body.getBoundingClientRect().top), Math.abs(body.getBoundingClientRect().top - at) <= 1);
      } finally {
        await h.free();
        try { inspectDlg.close(); } catch {}
        delete window.__override['/v1/agents/a1/inspect'];
        for (const f of files.slice(18)) delete window.__override['/v1/agents/a1/inspect/file/' + encodeURIComponent(f.name)];
      }
    },
    phoneInspectorLoadingSizeBelongsToItsFile: async () => {
      // HB-1593: loading keeps a tall file's box, but short/error answers and
      // reopening release it. An older answer cannot release a newer load's box.
      const real = window.__reply, prefix = '/v1/agents/a1/inspect/file/';
      const names = ['LONG.md', 'OLD.md', 'SHORT.md', 'FAIL.md'], blocked = new Map(), gates = [], work = [];
      const holdFile = (name, body, status = 200) => {
        let release; const held = window.__heldReply((resolve) => { release = resolve; });
        const gate = { held, release, body, status, started: false }; gates.push(gate); blocked.set(name, gate); return gate;
      };
      window.__override['/v1/agents/a1/inspect'] = { files: names.map((name) => ({ name, bytes: 1200 })), transcriptTurns: 0 };
      window.__override[prefix + 'LONG.md'] = { content: '# Notes\n' + Array.from({ length: 60 }, (_, i) => 'Garden note ' + i).join('\n') };
      window.__intercept(names.map(name => 'GET ' + prefix + encodeURIComponent(name)), async (input, init) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        const gate = path.startsWith(prefix) && blocked.get(decodeURIComponent(path.slice(prefix.length)));
        if (!gate) return real(input, init);
        gate.started = true; await gate.held;
        return new Response(JSON.stringify(gate.body), { status: gate.status, headers: { 'content-type': 'application/json' } });
      });
      try {
        await openInspect('a1', 'Homework Helper');
        const body = $('inspFileBody'), height = () => body.getBoundingClientRect().height;
        await loadInspectFile('LONG.md');
        const tall = height(); ok('the first file is tall', tall > 300);
        const old = holdFile('OLD.md', { content: 'An older short answer.' });
        const first = loadInspectFile('OLD.md'); work.push(first); await until(() => old.started);
        const next = holdFile('SHORT.md', { content: 'One short note.' });
        const second = loadInspectFile('SHORT.md'); work.push(second); await until(() => next.started);
        ok('the next request keeps the loading box', Math.abs(height() - tall) <= 1);
        old.release(); await first;
        eq('the older answer cannot replace the newer loading message', body.textContent, 'Loading…');
        ok('the older answer cannot collapse the newer loading box', Math.abs(height() - tall) <= 1);
        next.release(); await second;
        eq('the selected short file is shown', body.textContent, 'One short note.');
        ok('a short file releases the tall loading box', height() < 100);

        await loadInspectFile('LONG.md');
        const earlier = holdFile('SHORT.md', { content: 'An older read of this file.' });
        const sameFirst = loadInspectFile('SHORT.md'); work.push(sameFirst); await until(() => earlier.started);
        const repeated = holdFile('SHORT.md', { content: 'The current read of this file.' });
        const sameSecond = loadInspectFile('SHORT.md'); work.push(sameSecond); await until(() => repeated.started);
        earlier.release(); await sameFirst;
        eq('a repeated filename still belongs to its latest request', body.textContent, 'Loading…');
        ok('an older read of the same file keeps the current loading box', Math.abs(height() - tall) <= 1);
        repeated.release(); await sameSecond;
        eq('the latest read of the same file is shown', body.textContent, 'The current read of this file.');
        ok('that short answer releases the loading box', height() < 100);

        await loadInspectFile('LONG.md');
        const error = holdFile('FAIL.md', { error: 'The archive file is unavailable.' }, 500);
        const failed = loadInspectFile('FAIL.md'); work.push(failed); await until(() => error.started);
        ok('a failing request keeps the box while it loads', Math.abs(height() - tall) <= 1);
        error.release(); await failed;
        ok('the file error is shown', body.textContent.includes('archive file is unavailable'));
        ok('an error releases the tall loading box', height() < 100);

        await loadInspectFile('LONG.md');
        const late = holdFile('OLD.md', { content: 'An answer from before closing.' });
        const closing = loadInspectFile('OLD.md'); work.push(closing); await until(() => late.started);
        inspectDlg.close(); await openInspect('a1', 'Homework Helper');
        eq('reopening starts with the file picker', body.textContent, 'Pick a file.');
        ok('reopening releases a pending file\'s loading box', height() < 100);
        late.release(); await closing;
        eq('an answer from before closing is still dropped', body.textContent, 'Pick a file.');
        ok('a late answer cannot restore the old height', height() < 100);
      } finally {
        for (const gate of gates) gate.release();
        await Promise.allSettled(work); window.__reply = real;
        delete window.__override['/v1/agents/a1/inspect']; delete window.__override[prefix + 'LONG.md'];
        if (inspectDlg.open) inspectDlg.close();
      }
    },
    phoneEveryScreenFits: async () => {
      seenReply('a1');
      // The owner's review of phone widths (2026-11-08, HB-0605 to HB-0615), kept: every home view, agent tab,
      // Settings tab and dialog, opened on a phone with fuller data than the deck's, its names from the deck's
      // invented household (members, tasks, files, an Inbox share, a long agent name, costs and the wide tables). Each must fit: nothing past the
      // screen's edge and no sideways scroll (a row of tabs scrolls on purpose), no words spilling out of their
      // box or squeezed into a narrow column beside something, no dropdown or text box narrower than its line
      // while its own words are cut, no two-word button broken over two lines, no chart text under 10 px.
      ok('a phone-wide window: ' + innerWidth, innerWidth <= 420);
      const W = innerWidth, H = 3600e3, now = Date.now(), iso = (m) => new Date(now - m * 60000).toISOString(), month = new Date().toISOString().slice(0, 7);
      // The dialogs slide in (v2slide, 24 px over 0.18 s): caught mid-slide, a dialog reads as past the edge.
      const still = document.createElement('style');
      still.textContent = '*, *::before, *::after { animation:none !important; transition:none !important }';
      document.head.appendChild(still);
      const fleet = await (await fetch('/v1/agents')).json();
      const long = Object.assign({}, fleet[0], { id: 'a15', name: 'Home Maintenance, Garden Notes and Car Upkeep', slug: 'home-maintenance-garden-notes-and-car-upkeep', icon: '🔧', group: 'Household', botUsername: 'HomeMaintenanceAndGardenNotesBot' });
      // A folder and a writable repo with its deploy key (the Data tab): a path beside three and four buttons.
      // Its setup saved originals (HB-1948): the Personality tab shows Saved instructions.
      const withData = Object.assign({}, fleet[0], { hasParamFiles: true, dataSources: [
        { id: 'd1', kind: 'folder', access: 'ro', mountName: 'reading-lists', hostPath: '/home/you/Documents/Homework Helper/reading-lists' },
        { id: 'g1', kind: 'git', access: 'rw', mountName: 'homework-helper', repoUrl: 'git@github.com:you/homework-helper.git', pubKey: 'ssh-ed25519 AAAAC3made-up-key-for-the-test test' }] });
      const task = { id: 'c8', name: 'Pre-market briefing', scheduleKind: 'cron', scheduleExpr: '0 8 * * 1-5', scheduleTz: 'UTC', enabled: true, payloadKind: 'agentTurn', message: 'Post the pre-market briefing', lastStatus: 'ok', consecutiveErrors: 0, lastRunAtMs: now - H };
      const price = (id, label, input, extra) => Object.assign({ id, label, input, output: input * 5, cacheRead: input / 10, cacheWrite: input * 1.25, cacheReadShare: 0.1 }, extra || {});
      const ctx = (id, agent, mainNowK, extra) => Object.assign({ id, agent, model: 'anthropic/claude-sonnet-5', state: 'running', billing: 'api', conversation: { mainNowK, windowK: 200, mainAt: iso(22), ctxK: { p50: Math.round(mainNowK / 2), p90: mainNowK }, calls: 402 } }, extra || {});
      phoneDialogReplies(withData.name);
      const draft = { id: 'r1', ownerId: withData.ownerId, agentId: withData.id, by: 'agent', createdAt: iso(30),
        title: 'Telegram replies stop after the agent has been running for about a day' };
      const draftBody = '### What happened\nAfter a day, the agent stopped answering in Telegram.';
      const O = {
        '/v1/agents': [withData].concat(fleet.slice(1, 3), [long], fleet.slice(3)),
        // This extra agent opens Overview, Telegram and Sharing in the width sweep.
        '/v1/agents/a15/app': { app: null, pending: null, canChange: true },
        '/v1/agents/a15/channels': { channels: [{ kind: 'telegram', accountId: long.botUsername, displayName: long.name, botName: long.name,
          deepLink: 'https://t.me/' + long.botUsername, rooms: { mode: 'members' }, filesMb: 50, youAreLinked: false, pooled: false,
          richMessages: true, createdAt: long.createdAt, warnings: [], people: [] }], imageSupports: ['telegram', 'slack', 'discord'],
          allowKnocks: false, spare: { telegram: 3, discord: 0, slack: 0 } },
        // Opening an edit pane reads whichever core file is selected.
        '/v1/agents/a15/files/AGENTS.md': { name: 'AGENTS.md', content: 'Keep track of repairs and garden chores.' },
        '/v1/agents/a15/files/MEMORY.md': { name: 'MEMORY.md', content: '', missing: true },
        '/v1/agents/a15/files/SOUL.md': { name: 'SOUL.md', content: long.persona },
        '/v1/agents/a15/access': { ...accOv(true), agentId: long.id, name: long.name },
        '/v1/agents/a15/web-chat/people': { people: [] },
        '/v1/agents/a15/known-people': [],
        '/v1/inbox': { shares: [{ id: 'sh1', agentName: 'Meal Planner', fromEmail: 'you+meal.planner.family.recipes@example.com', createdAt: iso(90), message: 'Here are all the family recipes, with the Sunday roast one at the top' }], total: 1 },
        '/v1/agents/a1/members': [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: {}, account: true, webChat: false },
          { userId: 'user-rfc', displayName: 'Soccer Schedule for Rivergate FC and Family HQ', role: 'user', status: 'active', channelUserId: '12', identities: {}, account: true, webChat: false },
          { userId: 'user-hq', displayName: 'Family HQ', role: 'user', status: 'active', identities: {}, account: true, webChat: true },
          { userId: 'member-1', displayName: 'Rivergate FC', role: 'user', status: 'active', channelUserId: '13', identities: {}, account: false, webChat: false }],
        '/v1/agents/a1/crons': { crons: [task, Object.assign({}, task, { id: 'c9', name: 'Weekly homework round-up for the whole family' })], waiting: [], notes: ['c8'], noteReach: true },
        '/v1/agents/a1/access': accOv(),
        '/v1/agents/a1/fs': { path: '', entries: [
          { name: 'memory', type: 'dir', size: 0, mtime: iso(60) },
          { name: 'homework-plan-for-the-autumn-term-2026-with-reading-list.md', type: 'file', size: 18234, mtime: iso(90) },
          { name: 'AGENTS.md', type: 'file', size: 4210, mtime: iso(600) },
          { name: 'notes.txt', type: 'file', size: 10, mtime: iso(3000) }] },
        '/v1/agents/a1/connections': { accounts: [
          { email: 'you@example.com', client: 'default', auth: 'oauth', services: ['gmail', 'calendar', 'drive'] },
          { email: 'you+family.calendar.shared@example.com', client: 'default', auth: 'oauth', services: ['calendar'] }] },
        '/v1/agents/a1/snapshots': [
          { id: 's1', label: 'Before the new persona', reason: 'pre-edit', createdAt: iso(1440), bytes: 120000, files: ['SOUL.md', 'MEMORY.md'] },
          { id: 's2', label: 'Weekly', reason: 'scheduled', createdAt: iso(10080), bytes: 118000, files: ['SOUL.md', 'AGENTS.md'] }],
        // The agents it can ask (HB-1582): each row's words beside its ×, the longest name too, and the picker's asleep and stopped ones.
        '/v1/agents/a1/peers': { peers: [], candidates: [
          { id: 'a4', name: 'Meal Planner', granted: true, allowActions: true, asksBack: true },
          { id: 'a15', name: 'Home Maintenance, Garden Notes and Car Upkeep', granted: true, allowActions: false, asksBack: false, asleep: true },
          { id: 'a2', name: 'Soccer Schedule', granted: false, asksBack: true }, { id: 'a8', name: 'Budget Tracker', granted: false, stopped: true }] },
        '/v1/agents/a1/logs': { text: '2026-11-08T10:01:02.123Z [gateway] listening on ws://0.0.0.0:18789 (auth=token, trusted-proxy=on, telegram=polling)\n2026-11-08T10:01:09.881Z [agent] turn done in 4.2s, 12,345 tokens in, 345 out' },
        '/v1/agents/a1/events': { events: [{ at: iso(5), label: 'Rebuilt', note: 'image ghcr.io/hatchabot/runtime:2026.9.8-1 with the shared embedding service; Telegram polling; 3 apps' }, { at: iso(60), label: 'Model changed', note: 'anthropic/claude-sonnet-5' }] },
        '/v1/agents/a1/inspect': { files: [{ name: 'MEMORY.md', bytes: 2100 }, { name: 'AGENTS.md', bytes: 4210 }, { name: 'USER.md', bytes: 800 }, { name: 'memory/2026-11-07.md', bytes: 5300 }], transcriptTurns: 42 },
        // Saved instructions looked at (HB-1948): one not looked at, a long line with no break in it, and one with no record.
        '/v1/agents/a1/params/originals': { originals: [
          { name: 'SOUL.md', key: 'soul', sha256: 'a'.repeat(64), state: 'not-checked',
            // No space, hyphen or slash in it: nothing a line may break at.
            text: '# Homework Helper\n\nReading lists: ' + 'HomeworkPlanForTheAutumnTerm'.repeat(16) + '\nShort answers with one worked example.' },
          { name: 'AGENTS.md', key: 'agents', sha256: 'b'.repeat(64), state: 'not-recorded',
            reason: 'no record of its original from setup; to share it, set it up again on a new agent, from its template or with the file uploaded', text: 'Check the homework plan before each answer.' }] },
        '/v1/agents/a1/inspect/file/MEMORY.md': { content: '# Memory\n\n- Homework is due on Thursdays; the maths teacher wants working shown.\n- Reading list for the autumn term is in homework-plan.md.\n- Prefers short answers with one worked example.' },
        '/v1/problem-reports': [draft, { id: 'r2', ownerId: withData.ownerId, by: 'person', title: 'Rebuild failed', createdAt: iso(3000), sentAt: iso(2900) }],
        '/v1/problem-reports/r1': { ...draft, body: draftBody, known: [], trimmed: false, reviewPath: '/#report=r1',
          fileName: 'hatchabot-report-' + draft.createdAt.slice(0, 10) + '-r1.md',
          issueUrl: 'https://github.com/hatchabot/hatchabot/issues/new?labels=field-report&title=' + encodeURIComponent(draft.title) + '&body=' + encodeURIComponent(draftBody) },
        // Long versions beside the capabilities' names (Settings → Advanced): a long name ("Google Workspace") painted over its own.
        '/v1/runtime/capabilities': { tools: { openclaw: '2026.9.8-candidate.20261107.1', 'claude-code': '2.1.300', gog: '0.9.1-candidate.20261107.1', python: '3.12.3', git: '2.43.0', node: '22.11.0' }, missing: ['ffmpeg', 'chromium'] },
        '/v1/rebuild-policy': { policy: 'required-only', quietHours: '1-6' },
        '/v1/rebuild-concurrency': { max: 6, atOnce: 2 },
        '/v1/budgets': { month, tz: 'UTC', agents: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING', billing: 'api', spent: 12, lastMonth: 10, monthlyNow: 14, suggested: 20,
          alertEvery: { every: 5, month, spent: 12, passed: 2, next: 15 }, budget: { scope: 'a1', usd: 20, atLimit: 'warn', month, spent: 12, pct: 60, level: 0, resetsOn: 'next 1st' } }] },
        '/v1/model-prices': { models: [price('claude-opus-4-8', 'Claude Opus 4.8', 5), price('claude-sonnet-5', 'Claude Sonnet 5', 2), price('claude-haiku-4-5', 'Claude Haiku 4.5', 1, { legacy: true })],
          cacheReadDefault: 0.1, cacheWrite: 1.25, checked: '2026-11-01', source: 'https://example.com/pricing', unpriced: [] },
        // Soccer Schedule's conversation has no time read: its last cell is empty.
        '/v1/token-health': { rows: [ctx('a8', 'Budget Tracker', 118), ctx('a4', 'Meal Planner', 71, { contextCap: { tokens: 150000, applied: true } }), ctx('a1', 'Homework Helper', 46),
          ctx('a2', 'Soccer Schedule', 30, { conversation: { mainNowK: 30, windowK: 200, calls: 3 } })] },
        '/v1/usage/periods': { period: 'day', buckets: [], agents: [], totals: { tokens: 0, requests: 0, limited: 0, failed: 0 }, alerts: [],
          rightSize: { savingUSD: 11.2, apiUSD: 11.2, planUSD: 0, month, rows: [{ agent: 'Budget Tracker', from: 'anthropic/claude-opus-4-8', to: 'anthropic/claude-sonnet-5', since: iso(9 * 1440), isUSD: 8.4, wasUSD: 19.6, savingUSD: 11.2, billing: 'api' }] } },
        '/v1/usage/spend': { range: 'week', bucketHours: 3, planShare: 0, monthly: 340, refused: 0, models: [{ model: 'claude-sonnet-5', cost: 80 }],
          choices: [{ id: 'a1', name: 'Homework Helper', cost: 60 }, { id: 'a2', name: 'Soccer Schedule', cost: 20 }],
          buckets: Array.from({ length: 56 }, (_, i) => ({ at: new Date(now - (56 - i) * 3 * H).toISOString(), cacheWrite: 1, cacheRead: 0.2, output: 0.2, input: 0.03, tokens: 2e6 })),
          totals: { cacheWrite: 56, cacheRead: 11, output: 11, input: 2, cost: 80, tokens: 112e6 } },
      };
      const before = Object.assign({}, window.__override), confirmed = window.__confirmAnswer, connectors = chanFields;
      chanFields = null;
      Object.assign(window.__override, O);
      window.__confirmAnswer = false;
      const screens = [];
      const add = (label, open) => screens.push([label, open]);
      // A screen is ready when nothing on the page has changed for 150 ms (3 s at most: a ticking clock never rests).
      const quiet = (ms = 150, most = 3000) => new Promise((resolve) => {
        let rest = 0, cap = 0;
        const o = new MutationObserver(() => { clearTimeout(rest); rest = setTimeout(done, ms); });
        function done() { o.disconnect(); clearTimeout(rest); clearTimeout(cap); resolve(); }
        o.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
        rest = setTimeout(done, ms); cap = setTimeout(done, most);
      });
      const drawers = (sel) => { for (const d of document.querySelectorAll(sel + ' details')) d.open = true; };
      add('home', () => {});
      for (const [k] of V2_VIEWS) add('home by ' + k, () => v2SetView(k));
      add('the account menu', () => { v2SetView('group'); v2ToggleAccount(true); });
      for (const [k] of V2_TABS) add('agent ' + k, () => openV2Agent('a1', k));
      for (const [k] of V2_TABS) add('agent ' + k + ', drawers open', async () => { openV2Agent('a1', k); await quiet(); drawers('#v2AgentDlg'); });
      add('agent personality, its saved instructions looked at', async () => {
        openV2Agent('a1', 'personality'); await quiet();
        $('originalsBtn').click();
        const pres = await until(() => { const p = [...$('savedOriginals').querySelectorAll('pre')]; return p.length === 2 && p; });
        // Its own box scrolls down, never sideways: the long line breaks within it.
        ok('each text wraps in its box: ' + pres.map((p) => p.scrollWidth + ' in ' + p.clientWidth).join(', '), pres.every((p) => p.clientWidth > 0 && p.scrollWidth <= p.clientWidth + 1));
      });
      for (const k of ['overview', 'ai', 'messaging', 'advanced']) add('the Hatchabot agent ' + k, () => openV2Agent('a14', k));
      for (const k of ['overview', 'messaging', 'sharing']) add('a long-named agent ' + k, () => openV2Agent('a15', k));
      add('a stopped agent', () => openV2Agent('a10', 'overview'));
      add('a Discord agent', () => openV2Agent('a2', 'channels'));
      add('a Slack agent', () => openV2Agent('a7', 'slack'));
      for (const [k] of V2_SETTINGS) add('Settings ' + k, () => openAiDlg(k));
      for (const [k] of V2_SETTINGS) add('Settings ' + k + ', drawers open', async () => { await openAiDlg(k); await quiet(); drawers('#aiDlg'); });
      // An AI source's cost chart drawn while another Settings tab showed (it measured 0 wide), then shown.
      // A chart's own width (its viewBox), and the width of the box its picture sits in.
      const chartW = (box) => box.querySelector('.spendsvg svg').viewBox.baseVal.width;
      const picW = (box) => box.querySelector('.spendsvg').clientWidth;
      // A box narrowed by so many px (as a phone turned, a window dragged), or back (0), and the two frames it takes.
      const narrow = (box, by) => { box.style.width = by ? (box.clientWidth - by) + 'px' : ''; window.__frame(); window.__frame(); };
      add('Settings ai, its chart drawn while hidden', async () => {
        await openAiDlg('people'); await quiet();
        const box = document.querySelector('#aiDlg .spendchart');
        ok('the chart was drawn while hidden', !!box.querySelector('.spendsvg svg') && !box.clientWidth);
        window.__frame();
        const before = box.querySelector('.spendsvg svg'), pills = box.querySelector('.su-periods');
        showTab('ai');
        // Two frames (window.__frame, the RECORDER's): in the first, spendChartFit (a ResizeObserver)
        // hears the box has a width now; in the next, the chart is fitted to it.
        window.__frame(); window.__frame();
        // Drawn at the width it shows at: its own width (viewBox) is the width it is shown at, which fills the box it sits in.
        const svg = box.querySelector('.spendsvg svg'), drawn = svg.viewBox.baseVal.width, at = svg.getBoundingClientRect().width;
        ok('drawn again at its width once shown: drawn ' + drawn + ', shown at ' + Math.round(at) + ' in a box of ' + svg.parentElement.clientWidth,
          svg !== before && Math.abs(drawn - at) < 1 && Math.abs(at - svg.parentElement.clientWidth) < 1);
        ok('only its picture drawn again: the range buttons are the ones it had', box.querySelector('.su-periods') === pills);
        // Hidden again, its box narrowed meanwhile: fitted to its new width once shown.
        const was = box.clientWidth;
        showTab('people'); window.__frame(); window.__frame();
        box.style.width = (was - 10) + 'px';
        showTab('ai'); window.__frame(); window.__frame();
        const then = chartW(box), room = picW(box);
        narrow(box, 0);
        ok('a change made while hidden is fitted once shown: ' + then + ' in ' + room + ', then ' + chartW(box), then === room && then < drawn && chartW(box) === drawn);
      });
      add('Settings ai, drawn three times: only the charts on the page watched', async () => {
        await openAiDlg('people'); await quiet();
        for (let i = 0; i < 3; i++) { renderAiList(); await quiet(); }
        const live = [...document.querySelectorAll('#aiDlg .spendchart')].filter((el) => el._spend), seen = [...spendChartsSeen];
        ok('three drawings leave only the charts on the page watched: ' + seen.length + ' watched, ' + live.length + ' in Settings, ' + seen.filter((el) => !el.isConnected).length + ' gone',
          live.length > 0 && seen.every((el) => el.isConnected) && live.every((el) => spendChartsSeen.has(el)));
      });
      add('Usage, its agent picker open as its chart narrows', async () => {
        openFleetUsage();
        const box = await until(() => document.querySelector('#fleetUsageDlg .spendchart .spendpick')?.closest('.spendchart')), pick = box.querySelector('.spendpick');
        pick.open = true;
        const phoneW = box._spend.W;
        narrow(box, 60);
        const less = chartW(box), room = picW(box);
        narrow(box, 0);
        ok('drawn to its box as it narrows, and back: ' + less + ' in ' + room + ', then ' + chartW(box), less === room && less < phoneW && chartW(box) === phoneW);
        ok('the agent picker stayed open through both', box.querySelector('.spendpick') === pick && pick.open);
        pick.open = false;
        // Closed, its chart is let go: no longer watched, its read dropped. A browser fires the dialog's close
        // event as it closes; headless Chrome under virtual time never does (2026-11-08), so it is fired here.
        fleetUsageDlg.close(); fleetUsageDlg.dispatchEvent(new Event('close'));
        ok('its chart let go once the dialog closed', !spendChartsSeen.has(box) && !box._spend);
        // Opened again: until its new chart is drawn, no old one (it would no longer fit the window) but Loading….
        openFleetUsage();
        ok('opened again, it shows no old chart while it loads: ' + box.textContent.trim().slice(0, 40), !fleetUsageDlg.querySelector('.spendchart .spendsvg') && /Loading/.test(box.textContent));
        // Its new chart is drawn and watched, and a close event come late (the dialog open again by then)
        // leaves it so: it still follows the window past 640 px.
        const again = await until(() => { const el = document.querySelector('#fleetUsageDlg .spendchart'); return el !== box && el?.querySelector('.spendsvg svg') && el; });
        ok('drawn and watched again when opened again', !!again._spend && spendChartsSeen.has(again));
        fleetUsageDlg.dispatchEvent(new Event('close'));
        window.__frame();
        narrow(again, 60);
        const lessAgain = chartW(again), roomAgain = picW(again);
        narrow(again, 0);
        ok('a close event come late leaves the new chart watched and fitted: ' + lessAgain + ' in ' + roomAgain + ', then ' + chartW(again),
          spendChartsSeen.has(again) && !!again._spend && lessAgain === roomAgain && lessAgain < phoneW && chartW(again) === phoneW);
      });
      add('New agent', () => document.getElementById('fabBtn').click());
      add('New agent from a repo', () => openAppDlg('create'));
      add('Adopt', () => openAdoptDlg());
      add('Inbox', () => openInbox());
      add('Consoles', () => openConsoleHome(true));
      add('Usage', () => openFleetUsage());
      add('Resources', () => openFleetResources());
      add('Bulk actions', () => openFleetActions());
      add('Setup guide', () => openSetupGuide());
      add('Help', () => helpDlg.showModal());
      add('Report a problem', () => openReport());
      add('a missing report draft', async () => {
        await openReport('a1');
        ok('the missing draft leaves the report form open', $('reportDlg').open && !$('reportForm').hidden && $('toastBox').textContent.includes('Not found'));
      });
      add('a saved report about an agent', async () => {
        await openReport(draft.id);
        ok('the saved draft is ready for review', !$('reportReview').hidden && $('reportBody').value === draftBody);
      });
      add('templates', () => openGallery());
      add('an agent\'s usage', () => openUsage('a1', 'Homework Helper'));
      add('logs', () => openLogs('a1', 'Homework Helper'));
      add('Setup log', () => openSetupLog('a1', 'Homework Helper'));
      add('the archive inspector', () => openInspect('a1', 'Homework Helper'));
      add('proposals', () => openProposals('a1', 'Homework Helper'));
      add('Audit log', () => openAudit('a1'));
      add('Send', () => openSendAgent('a1', 'Homework Helper'));
      add('move its source', () => openMigrate('a1', 'Homework Helper'));
      add('Archive', () => archiveAgent('a1', 'Homework Helper', 'RUNNING'));
      add('Invite', () => invite('a1', 'Homework Helper'));
      add('web chat', () => openWebChatPanel('a1'));
      add('Discord setup', async () => {
        await openChanSetup('a1', 'discord');
        ok('Discord setup shows its bot token field', $('chanDlg').open && !!$('chanF-token'));
      });
      add('Slack setup', async () => {
        await openChanSetup('a1', 'slack');
        ok('Slack setup shows both token fields', $('chanDlg').open && !!$('chanF-botToken') && !!$('chanF-appToken'));
        const manifest = await until(() => new URL($('chanSlackNew').href).searchParams.get('manifest_json'));
        eq('Slack opens with the selected agent name', JSON.parse(manifest).display_information.name, 'Homework Helper');
      });
      add('icon', () => openV2Icon('a1'));
      add('apply a model', () => openApplyModel('p1', 'claude-sonnet-5', [], agents.filter((a) => !a.ops), 'Anthropic API (household)'));
      add('move agents to a source', () => moveAgentsToSource('p1', 'Anthropic API (household)'));
      add('try an image', () => tryOnAgent('2026.9.8'));
      add('a choice', () => { void askChoice('Rebuild now?', 'Three agents are running. Rebuild them now, or when each next starts?', [['now', 'Rebuild now'], ['later', 'When they next start'], ['cancel', 'Cancel']]); });
      add('a second factor', () => { void askSecondFactor('totp'); });
      add('backup codes', () => showBackupCodes(['abcd-efgh', 'ijkl-mnop', 'qrst-uvwx', 'yzab-cdef', 'ghij-klmn', 'opqr-stuv', 'wxyz-abcd', 'efgh-ijkl'], 'o1'));
      add('a recovery code', () => showRecoveryCode('ABCD-EFGH-IJKL-MNOP-QRST', 'Keep this code somewhere safe.', 'o1'));
      add('setup fields', () => { void collectParamValues([{ name: 'CITY', label: 'Your city', required: true }, { name: 'UNITS', label: 'Units', choices: ['metric', 'imperial'] }], 'Weather app'); });
      add('sign-in', () => loginDlg.showModal());
      add('install', () => installDlg.showModal());
      const say = (el) => {
        const what = el.tagName.toLowerCase() + (el.id ? '#' + el.id : el.classList.length ? '.' + [...el.classList].slice(0, 2).join('.') : '');
        const words = (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 32);
        return what + (words ? ' "' + words + '"' : '');
      };
      const shown = (el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      const scroller = (el) => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { const ox = getComputedStyle(p).overflowX; if ((ox === 'auto' || ox === 'scroll') && p.scrollWidth > p.clientWidth + 1) return p; } return null; };
      // A row of tabs scrolls sideways on purpose (the agent's, Settings', a dialog's, the consoles').
      const tabRow = (sc) => !!sc && (sc.getAttribute('role') === 'tablist' || sc.matches('.tabs, .v2tabs, .ctabs'));
      const pen = document.createElement('canvas').getContext('2d');
      const px = (cs, k) => parseFloat(cs[k]) || 0;
      const check = (label) => {
        const found = [], tell = (what) => found.push([what, label]);
        if (label.startsWith('Settings backups')) {
          for (const button of ['Delete set', 'Restore']) {
            if (!byText('#bkList button', button)?.checkVisibility()) tell('the backup set has no visible ' + button + ' button to measure');
          }
        }
        if (document.documentElement.scrollWidth > W) tell('the page scrolls sideways (' + document.documentElement.scrollWidth + ' px wide)');
        const open = [...document.querySelectorAll('dialog[open]')];
        const top = open.length ? open[open.length - 1] : document.body;
        const past = new Set();
        for (const el of top.querySelectorAll('*')) {
          if (/^(SCRIPT|STYLE|OPTION|BR|TEMPLATE)$/.test(el.tagName) || el.closest('svg')) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1 || !shown(el)) continue;
          const cs = getComputedStyle(el);
          if (r.right > W + 1 || r.left < -1) {
            past.add(el);
            const sc = scroller(el);
            if (!past.has(el.parentElement) && !tabRow(sc)) tell(say(el) + ' runs past the screen [' + Math.round(r.left) + ', ' + Math.round(r.right) + ']' + (sc ? ', scrolling ' + say(sc).slice(0, 40) + ' sideways' : ''));
            continue;
          }
          const textHere = [...el.childNodes].some((n) => n.nodeType === 3 ? n.textContent.trim() : n.nodeType === 1 && getComputedStyle(n).display === 'inline' && n.textContent.trim());
          // Words beside something, squeezed into a column a few words wide.
          if (textHere && cs.display !== 'inline' && r.width < W * 0.4 && el.textContent.trim().length >= 30) {
            const lh = px(cs, 'lineHeight') || px(cs, 'fontSize') * 1.25;
            const lines = ((/auto|scroll/.test(cs.overflowY) ? el.scrollHeight : el.clientHeight) - px(cs, 'paddingTop') - px(cs, 'paddingBottom')) / lh;
            if (lines >= 3.6) tell(say(el) + ' is squeezed into ' + Math.round(r.width) + ' px, ' + Math.round(lines) + ' lines');
          }
          // Words spilling out of their own box, over whatever is beside it.
          if (textHere && !/^(SELECT|INPUT|TEXTAREA|PRE|CODE|TABLE|DIALOG|IMG|CANVAS)$/.test(el.tagName) && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 3 && cs.overflowX === 'visible' && !scroller(el)) tell(say(el) + ' spills out of its box (' + el.scrollWidth + ' px in ' + el.clientWidth + ')');
          // Cut off with no ellipsis (a clamp to so many lines ends in one: a tile's name).
          if (/^(BUTTON|A|LABEL|SPAN|TH|TD|SUMMARY)$/.test(el.tagName) && /hidden|clip/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 2 && cs.textOverflow !== 'ellipsis' && cs.webkitLineClamp === 'none') tell(say(el) + ' is cut off');
          // A column's name over nothing (a wide table's card rows on a phone): an empty cell is left unnamed.
          if (el.tagName === 'TD' && el.dataset.label && !el.textContent.trim() && !el.children.length) tell(say(el) + ' names its column "' + el.dataset.label + '" over nothing');
          // A two-word button ("1 hr") broken over two lines.
          if (el.tagName === 'BUTTON' && !el.children.length && /^\S+ \S+$/.test(el.textContent.trim()) && el.textContent.trim().length <= 12 && el.clientHeight - px(cs, 'paddingTop') - px(cs, 'paddingBottom') > (px(cs, 'lineHeight') || px(cs, 'fontSize') * 1.25) * 1.6) tell(say(el) + ' is broken over two lines');
          // A dropdown narrower than its line while its own choice is cut.
          if (el.tagName === 'SELECT' && el.selectedIndex >= 0) {
            const words = el.options[el.selectedIndex].text;
            pen.font = cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
            const need = pen.measureText(words).width + px(cs, 'paddingLeft') + px(cs, 'paddingRight') + 18;
            const ps = getComputedStyle(el.parentElement), line = el.parentElement.clientWidth - px(ps, 'paddingLeft') - px(ps, 'paddingRight');
            if (words && need > r.width + 4 && r.width < line - 8) tell(say(el).slice(0, 40) + ' shows "' + words.slice(0, 24) + '" in ' + Math.round(r.width) + ' px of the ' + Math.round(need) + ' it needs, with ' + Math.round(line) + ' on its line');
          }
          // A text box beside its label's words, not under them as the other fields are.
          if (el.tagName === 'INPUT' && /^(text|search|email|url|password)$/.test(el.type) && el.parentElement.tagName === 'LABEL' && el.previousSibling?.nodeType === 3 && el.previousSibling.textContent.trim()
            && r.left > el.parentElement.getBoundingClientRect().left + 20) tell(say(el) + ' sits beside its label, ' + Math.round(r.width) + ' px wide');
        }
        for (const t of top.querySelectorAll('svg text')) {
          const m = t.getScreenCTM();
          if (!m || !t.getBoundingClientRect().width || !shown(t)) continue;
          const size = px(getComputedStyle(t), 'fontSize') * Math.hypot(m.a, m.b);
          if (size < 9.95) tell('chart text "' + t.textContent.trim().slice(0, 24) + '" is ' + size.toFixed(1) + ' px high');
        }
        for (const d of open) {
          const r = d.getBoundingClientRect();
          if (r.right > W + 1 || r.left < -1 || (r.bottom > innerHeight + 1 && !/auto|scroll/.test(getComputedStyle(d).overflowY))) tell('the dialog ' + say(d).slice(0, 30) + ' does not fit the screen');
        }
        return found;
      };
      const putAway = async () => {
        try { v2ToggleAccount(false); } catch {}
        for (const d of [...document.querySelectorAll('dialog[open]')].reverse()) { try { d.close(); } catch {} }
        v2Close();
        scrollTo(0, 0);
        await quiet(50);
      };
      const problems = new Map(), note = (what, label) => problems.set(what, (problems.get(what) || []).concat([label]));
      const opening = [];
      try {
        await refresh(false);
        await until(() => !document.getElementById('v2InboxBtn').hidden && tile('Garden Notes and Car Upkeep'));
        for (const [label, open] of screens) {
          // Ready: the opener is done (or 3 s on), then the page is quiet. An opener that fails later
          // than that is still told, with its screen's name (it is caught whenever it fails).
          const run = Promise.resolve().then(open);
          opening.push(run.catch((e) => note('would not open: ' + String(e && e.message || e).slice(0, 120), label)));
          await Promise.race([run.catch(() => {}), sleep(3000)]);
          await quiet();
          try { for (const [what] of check(label)) note(what, label); } catch (e) { note('could not be checked: ' + String(e && e.message || e).slice(0, 120), label); }
          await putAway();
        }
        await Promise.race([Promise.all(opening), sleep(3000)]);
      } finally {
        await putAway();
        for (const k of Object.keys(O)) { if (k in before) window.__override[k] = before[k]; else delete window.__override[k]; }
        window.__confirmAnswer = confirmed;
        chanFields = connectors;
        v2SetView('group');
        still.remove();
        v2AccessCache = null;
        await refresh(false);
      }
      // Each problem once, with the screens it was seen on.
      const list = [...problems].map(([what, on]) => what + ' (' + (on.length > 3 ? on.length + ' screens: ' + on.slice(0, 3).join(', ') + '…' : on.join(', ')) + ')');
      if (list.length) {
        const err = new Error(list.length + ' things do not fit a ' + W + ' px phone; the first: ' + list.slice(0, 2).join(' · '));
        err.detail = list.join('\n');
        throw err;
      }
    },
  };
