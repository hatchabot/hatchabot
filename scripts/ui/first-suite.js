  const T = {
    classicMap: async () => {
      // v2.155.0: the classic look is gone. This page was opened with hb-ui=classic stored and
      // ?ui=classic in its address (the head below), as a browser that had chosen classic would be.
      const map = document.getElementById('v2ClassicMap');
      ok('the one-time map is shown', !!map && !map.hidden && map.textContent.includes('The classic look is gone'));
      ok('it says where the card buttons went', ['Sharing', 'Advanced', 'Overview → Checks', 'Check all', 'Planned'].every((w) => map.textContent.includes(w)));
      eq('the stored choice is cleared', localStorage.getItem('hb-ui'), null);
      ok('?ui=classic is gone from the address: ' + location.search, !/[?&]ui=/.test(location.search));
      ok('the account menu has no Classic look', !byText('#v2AcctPop button', 'Classic look'));
      ok('no classic header, cards or legend', !document.getElementById('toc') && !document.getElementById('agents') && !document.getElementById('themeToggle') && !document.getElementById('activityCard'));
      eq('the next load shows no map (nothing stored)', takeClassicChoice(), false);
      // A ?ui= in a bookmark is dropped, the rest of the address kept; 'v2' is not a reason for the map either.
      const prev = location.pathname + location.search + location.hash;
      try {
        localStorage.setItem('hb-ui', 'v2');
        history.replaceState(null, '', location.pathname + '?ui=classic&keep=1#keep');
        eq('?ui=classic in an address alone shows no map', takeClassicChoice(), false);
        eq('the rest of the address stays', [location.search, location.hash], ['?keep=1', '#keep']);
        eq('any stored look is cleared', localStorage.getItem('hb-ui'), null);
      } finally { history.replaceState(null, '', prev); }
      byText('#v2ClassicMap button', 'Got it').click();
      ok('Got it puts it away', map.hidden);
      ok('the keyboard stays on the home screen: ' + document.activeElement?.outerHTML.slice(0, 80), document.getElementById('v2home').contains(document.activeElement) && !map.contains(document.activeElement));
      return T.home; // Check after dismissal callbacks drain, before reset redraws the grid.
    },
    home: async () => {
      const tiles = document.querySelectorAll('#v2groups .v2agent');
      ok('tiles rendered: ' + tiles.length, tiles.length === 14);
      ok('the manager is the first, fixed tile', tiles[0].dataset.v2fixed && tiles[0].textContent.includes('Hatchabot'));
      ok('no hub box with a manager', document.querySelector('.v2hub').hidden);
      const header = document.querySelector('#v2Header .v2hubactions');
      ok('the actions sit in the header', !!header);
      eq('header buttons', [...header.querySelectorAll('button:not([hidden])')].map((b) => b.getAttribute('aria-label')), ['Consoles', 'Usage', 'Resources', 'Bulk actions', 'Settings', 'New agent']);
      ok('symbol only: the label is hidden', getComputedStyle(header.querySelector('.lbl')).display === 'none');
    },
    homeFoot: async () => {
      // The foot of the home screen (Status retired, 2026-10-05): Activity, then the machine line (made-up data).
      const now = Date.now(), iso = (m) => new Date(now - m * 60000).toISOString();
      window.__override['/v1/events'] = [
        { id: 2, agentId: 'a1', agentName: 'Homework Helper', at: iso(5), event: 'agent.rebuilt', detail: {} },
        { id: 1, agentId: 'a2', agentName: 'Soccer Schedule', at: iso(50), event: 'provision.failed', detail: {} },
        // A machine's own operation (v2.155.0): no agent; the server says it in words.
        { agentId: null, agentName: 'Laptop runner', at: iso(70), event: 'op.failed', detail: { kind: 'install-image' }, label: 'Image install: failed: The image copy was interrupted by a restart — install it again.' },
      ];
      window.__override['/v1/hosts'] = [
        { id: 'h1', name: 'This machine', kind: 'local', hostname: 'home-box', agentCount: 12 },
        { id: 'h2', name: 'Laptop runner', kind: 'cloud', agentCount: 2, reachable: false },
      ];
      // A newer set made by another install (or under an earlier key) first: this install's own, 5 days old, is what the line judges.
      window.__override['/v1/backups'] = { backups: [{ date: new Date(now).toISOString().slice(0, 10), hasKey: true, hasDb: true, complete: true, sizeBytes: 1024, volumes: [], foreign: true },
        { date: new Date(now - 5 * 864e5).toISOString().slice(0, 10), hasKey: true, hasDb: true, complete: true, sizeBytes: 1024, volumes: [] }], keepDays: 14, missing: [] };
      window.__override['/v1/runtime'] = { imageVersion: '2026.9.6', upgradeAvailable: false };
      const owner = myAccount.hostOwner; myAccount.hostOwner = true;
      try {
        const asked = window.__calls.length;
        await v2LoadActivity(true); await v2LoadMachine(true);
        const sets = window.__calls.slice(asked).filter((c) => c.path === '/v1/backups').map((c) => c.url);
        ok('the machine line asks for the newest set only, not every set (fourteenth review): ' + sets.join(' '), sets.length >= 1 && sets.every((u) => u.endsWith('/v1/backups?latest=1')));
        const act = document.getElementById('v2Activity');
        ok('an Activity section at the foot', !act.hidden && act.textContent.includes('Homework Helper') && act.textContent.includes('Soccer Schedule'));
        ok('below the agents', document.getElementById('v2groups').compareDocumentPosition(act) & Node.DOCUMENT_POSITION_FOLLOWING);
        ok('a failure in red', !!act.querySelector('.v2actrow .bad'));
        ok("a machine's operation reads in words, not its event name: " + act.textContent.slice(0, 300),
          act.textContent.includes('Laptop runner') && act.textContent.includes('Image install: failed: The image copy was interrupted') && !act.textContent.includes('op failed'));
        byText('#v2Activity button', 'See all').click();
        await until(() => auditDlg.open); ok('See all opens the full log', auditDlg.open); auditDlg.close();
        byText('#v2Activity button', 'Hide').click();
        ok('it folds', document.getElementById('v2ActList').hidden && byText('#v2Activity button', 'Show'));
        byText('#v2Activity button', 'Show').click();
        const line = document.getElementById('v2Machine');
        ok('the machine line: ' + line.textContent, !line.hidden && line.textContent.includes('home-box · 12 agents') && line.textContent.includes('Laptop runner · 2 agents · not answering') && line.textContent.includes('OpenClaw 2026.9.6'));
        ok('late backups said', line.textContent.includes('the latest is 5 days old'));
        const tip = tipText('Hatchabot');
        ok('the Hatchabot agent carries the machine\'s alerts: ' + tip.slice(0, 200), tip.includes("Laptop runner isn't answering") && tip.includes('backups: the latest is 5 days old'));
      } finally {
        myAccount.hostOwner = owner;
        for (const k of ['/v1/events', '/v1/hosts', '/v1/backups', '/v1/runtime']) delete window.__override[k];
        try { localStorage.removeItem('hb-activity-folded'); } catch {}
        v2MachineInfo = null; v2PaintMachine(); await refresh(false);
      }
    },
    sourceCosts: async () => {
      // Settings → AI (Chris, 2026-10-07): each paid source has Usage's chart for the agents on it, with a By agent pie (made-up figures).
      const now = Date.now(), H = 3600e3;
      window.__override['/v1/usage/spend'] = { range: 'week', bucketHours: 3, planShare: 1, monthly: 400, models: [{ model: 'claude-sonnet-5', cost: 80 }],
        choices: [{ id: 'a1', name: 'Homework Helper', cost: 60 }, { id: 'a2', name: 'Soccer Schedule', cost: 20 }, { id: 'a3', name: 'Piano Practice', cost: 0 }],
        buckets: Array.from({ length: 56 }, (_, i) => ({ at: new Date(now - (56 - i) * 3 * H).toISOString(), cacheWrite: 1, cacheRead: 0.2, output: 0.2, input: 0.03, tokens: 2e6, ...(i === 50 ? { refused: 4 } : {}) })),
        totals: { cacheWrite: 56, cacheRead: 11, output: 11, input: 2, cost: 80, tokens: 112e6 }, refused: 4 };
      try {
        openAiDlg('ai');
        const box = await until(() => document.querySelector('#aiList .srcspend .spendchart svg') && document.querySelector('#aiList .srcspend'));
        const p = profiles.find((x) => x.vendor !== 'local');
        ok('a paid source has its costs, open', !!box.open && box.textContent.includes('agents on this source now'));
        const call = window.__calls.filter((c) => c.path === '/v1/usage/spend').at(-1);
        ok('asked for that source: ' + call.url, call.url.includes('source='));
        ok('the pies, By agent among them, and the chart', box.textContent.includes('What it went on') && box.textContent.includes('By model') && box.textContent.includes('By agent'));
        ok('an agent that spent nothing is not a slice', !box.textContent.includes('Piano Practice'));
        ok('the plan footnote', box.textContent.includes('not money you pay'));
        ok('no agent picker on a source', !box.querySelector('.spendpick'));
        ok('no separate requests chart any more (Chris, 2026-10-07)', !document.getElementById('aiList').textContent.includes('Requests per'));
        ok('refusals shade their slice of the costs chart, counted in its key', box.querySelectorAll('svg rect[fill-opacity=".22"]').length === 1 && box.textContent.includes('shaded: 4 calls refused'));
        ok('the request counts are gone too (2026-10-07)', !document.getElementById('aiList').textContent.includes('Most use') && !document.getElementById('aiList').textContent.includes('Last 5 h'));
        ok('and the agents-by-model summary line (the By agent pie says who)', !/\d+ agents? · \d+×/.test(document.getElementById('aiList').textContent));
        const local = profiles.find((x) => x.vendor === 'local');
        if (local) ok('a local model server has no costs box', ![...document.querySelectorAll('#aiList .srcspend .spendchart')].some((el) => el.dataset.source === local.id));
        // Its own toggle event, not one made here: the real one comes a task later, and after the cleanup below it
        // folded the drawer again for every later scenario (HB-1280).
        box.open = false;
        await until(() => localStorage.getItem('hb-src-spend-folded:' + box.querySelector('.spendchart').dataset.source) === '1');
        ok('folding is remembered', true);
      } finally {
        delete window.__override['/v1/usage/spend'];
        for (const k of Object.keys(localStorage)) if (k.startsWith('hb-src-spend-folded:')) localStorage.removeItem(k);
        aiDlg.close();
      }
    },
    modelListsSorted: async () => {
      // Settings → AI: every model list reads alphabetically, numbers as numbers (Chris, 2026-10-07).
      const sorted = (xs) => xs.every((x, i) => i === 0 || xs[i - 1].localeCompare(x, 'en', { numeric: true }) <= 0);
      $('aiKind').value = 'subscription'; aiKindChanged();
      const add = [...$('aiModelSelect').options].map((o) => o.value).filter((v) => v !== '__other');
      ok('the new-source dropdown is sorted: ' + add.join(' '), add.length > 5 && sorted(add));
      const p = profiles.find((x) => x.mine !== false);
      ok('the stub has a source of mine to check', !!p);
      {
        const saved = { avail: availableModels[p.id], model: p.model, models: p.models };
        availableModels[p.id] = ['claude-sonnet-5', 'claude-opus-4-10', 'claude-haiku-4-5', 'claude-opus-4-8', 'claude-fable-5-1'];
        p.model = 'claude-sonnet-5'; p.models = ['claude-opus-4-10', 'claude-fable-5-1'];
        try {
          renderAiList();
          const dflt = [...$('aiModel-' + p.id).options].map((o) => o.value);
          ok('the default-model dropdown is sorted: ' + dflt.join(' '), sorted(dflt) && dflt.indexOf('claude-opus-4-8') < dflt.indexOf('claude-opus-4-10'));
          const pills = [...$('aiExtras-' + p.id).querySelectorAll('[data-remove]')].map((b) => b.dataset.remove);
          eq('the switchable pills are sorted', pills, ['claude-fable-5-1', 'claude-opus-4-10']);
          const adder = [...$('aiExtras-' + p.id).querySelectorAll('select[data-add] option')].map((o) => o.value).filter(Boolean);
          eq('and so is the add-a-model list', adder, ['claude-haiku-4-5', 'claude-opus-4-8']);
        } finally { availableModels[p.id] = saved.avail; p.model = saved.model; p.models = saved.models; renderAiList(); }
      }
    },
    reportProblem: async () => {
      // Report a problem (made-up data): from the account menu, a person's draft, read through,
      // edited, then GitHub opened in a new tab; and the agent's link opens its draft.
      const id = '0f9e8d7c-1111-4222-8333-444455556666', draftId = 'aa11bb22-3333-4444-8555-666677778888';
      scenarioReply('POST /v1/problem-reports/' + id + '/sent', { ok: true });
      scenarioReply('DELETE /v1/problem-reports/' + draftId, { ok: true });
      const view = (o) => ({ id, title: 'Rebuild fails', body: '<!-- hatchabot-report v1 version=v9.9.9 install=git -->\n\n### What happened\nIt failed.', createdAt: new Date().toISOString(), by: 'person',
        issueUrl: 'https://github.com/hatchabot/hatchabot/issues/new?labels=field-report&title=Rebuild%20fails&body=x', trimmed: false, fileName: 'hatchabot-report-x.md', reviewPath: '/#report=' + id, ...o });
      window.__override['/v1/problem-reports'] = [{ id: draftId, title: 'Telegram replies stop', createdAt: new Date().toISOString(), by: 'agent' }];
      const opened = []; const realOpen = window.open;
      window.open = () => { const w = { opener: 1, location: { href: 'about:blank' }, close() {} }; opened.push(w); return w; };
      try {
        // Found from the foot of the home screen too (the account menu alone was not found, 2026-10-06).
        $('v2ReportLink').click();
        await until(() => reportDlg.open);
        ok('the home screen link opens it', reportDlg.open);
        reportDlg.close();
        v2ToggleAccount();
        byText('#v2AcctPop button', 'Report a problem').click();
        await until(() => reportDlg.open);
        await until(() => byText('#reportDrafts button', 'Telegram replies stop'));
        ok("the agent's draft is listed as its", byText('#reportDrafts button', 'Telegram replies stop').textContent.includes('by your Hatchabot agent'));
        byText('#reportForm button', 'Gather the details').click();
        ok('nothing is sent without a title and what happened', !calls('POST', /^\/v1\/problem-reports$/).length);
        $('reportTitle').value = 'Rebuild fails'; $('reportWhat').value = 'It failed.';
        window.__answer = { 'POST /v1/problem-reports': [{ body: view({}) }], ['PATCH /v1/problem-reports/' + id]: [{ body: view({ body: 'edited' }) }] };
        byText('#reportForm button', 'Gather the details').click();
        await until(() => !$('reportReview').hidden);
        eq('what was asked for', calls('POST', /^\/v1\/problem-reports$/).at(-1).body, { title: 'Rebuild fails', whatHappened: 'It failed.' });
        ok('the whole issue is shown to read', $('reportBody').value.includes('### What happened'));
        ok('it says it will be public', $('reportReviewNote').textContent.includes('public'));
        ok('it says what is masked, as the masking does it (HB-0405)', /IP and MAC addresses/.test($('reportReviewNote').textContent) && /machines\u2019? ?'? ?names and addresses/.test($('reportReviewNote').textContent) && /system folders like \/usr stay, as far as nothing in them looks like yours/.test($('reportReviewNote').textContent));
        ok('it says masking cannot make free text safe, and what is left to the person (HB-0405)', /Read every line/.test($('reportReviewNote').textContent) && /no automatic masking/.test($('reportReviewNote').textContent) && /Not masked: a person, place or machine/.test($('reportReviewNote').textContent));
        $('reportBody').value = 'edited';
        byText('#reportReview button', 'Open on GitHub').click();
        await until(() => calls('POST', /\/sent$/).length);
        eq('the edit is saved before anything leaves', calls('PATCH', /^\/v1\/problem-reports\//).at(-1).body, { title: 'Rebuild fails', body: 'edited' });
        ok('GitHub opened in a new tab, without a way back to this page', opened.length === 1 && opened[0].location.href.startsWith('https://github.com/hatchabot/hatchabot/issues/new') && opened[0].opener === null);
        // An edit the server masks (a private name): the review shows what will go out, not what was typed.
        window.__answer = { ['PATCH /v1/problem-reports/' + id]: [{ body: view({ body: 'The {name} agent failed' }) }] };
        $('reportBody').value = 'The Meal Planner agent failed';
        const before = calls('PATCH', /^\/v1\/problem-reports\//).length;
        byText('#reportReview button', 'Open on GitHub').click();
        await until(() => calls('PATCH', /^\/v1\/problem-reports\//).length > before);
        await until(() => $('reportBody').value === 'The {name} agent failed');
        ok('the masked text is what the review shows', true);
        reportDlg.close();
        // The agent's link: …/#report=<id> opens that draft and leaves the address bar.
        window.__override['/v1/problem-reports/' + draftId] = view({ id: draftId, title: 'Telegram replies stop', by: 'agent', known: [{ title: 'Telegram replies stop after a long turn', fixedIn: 'v9.9.0', file: 'docs/troubleshooting/garden-chat.md' }, { title: 'The kettle bot answers twice', file: 'docs/troubleshooting/kitchen.md' }] });
        location.hash = '#report=' + draftId;
        await until(() => reportDlg.open && !$('reportReview').hidden);
        ok("the agent's draft opens, marked as the agent's", $('reportRTitle').value === 'Telegram replies stop' && $('reportReviewNote').textContent.includes('Your Hatchabot agent wrote this'));
        ok('the link is gone from the address bar', !location.hash.includes('report='));
        ok('a known problem is flagged before anything is filed', !$('reportKnown').hidden && $('reportKnown').textContent.includes('Telegram replies stop after a long turn') && $('reportKnown').textContent.includes('v9.9.0'));
        // Each names the file it is in, as the playbook's index lists no entry (HB-1632).
        eq('each known problem names its file', [...$('reportKnown').querySelectorAll('li')].map((li) => li.textContent),
          ['Telegram replies stop after a long turn — in docs/troubleshooting/garden-chat.md, fixed in v9.9.0', 'The kettle bot answers twice — in docs/troubleshooting/kitchen.md']);
        ok('and never sends a reader to the index for a title', !$('reportKnown').textContent.includes('troubleshooting.md'));
        // Discard asks first; declined, nothing is deleted (review, 2026-10-09).
        const dels = () => calls('DELETE', /^\/v1\/problem-reports\//).length, d0 = dels();
        window.__confirmAnswer = false;
        byText('#reportReview button', 'Discard').click(); await sleep(100);
        ok('it asked: ' + window.__confirms.at(-1), (window.__confirms.at(-1) || '').includes('Discard the draft'));
        eq('declined: kept', dels() - d0, 0);
        ok('and still shown', !$('reportReview').hidden);
        window.__confirmAnswer = true;
        byText('#reportReview button', 'Discard').click();
        await until(() => dels() - d0 === 1);
      } finally {
        window.open = realOpen; window.__answer = {}; window.__confirmAnswer = true;
        delete window.__override['/v1/problem-reports']; delete window.__override['/v1/problem-reports/' + draftId];
        if (reportDlg.open) reportDlg.close();
      }
    },
    backupNotCovered: async () => {
      // An agent left out of the nightly set (made-up data): named on the manager's
      // tile, and a Clear holds across nights while the same agents are left out
      // (it came back every morning, 2026-10-06).
      const day = (d) => new Date(Date.now() - d * 864e5).toISOString().slice(0, 10);
      const garden = { agentId: 'b1', name: 'Garden Planner', host: 'Laptop runner' };
      window.__override['/v1/hosts'] = [{ id: 'h1', name: 'This machine', kind: 'local', hostname: 'home-box', agentCount: 12 }];
      window.__override['/v1/runtime'] = { imageVersion: '2026.9.6', upgradeAvailable: false };
      const set = (date, missing) => { window.__override['/v1/backups'] = { backups: [{ date, hasKey: true, hasDb: true, complete: true, sizeBytes: 1024, volumes: [] }], keepDays: 14, missing }; };
      const owner = myAccount.hostOwner; myAccount.hostOwner = true;
      const mgr = agents.find((a) => a.ops);
      try {
        set(day(1), [garden]); await v2LoadMachine(true); renderV2();
        const tip = tipText(mgr.name);
        ok('the left-out agent is named: ' + tip.slice(0, 160), tip.includes('backups: Garden Planner (on Laptop runner) not in it'));
        ok('flagged Worth a look', v2Status(mgr).label === 'Worth a look');
        mgr.attentionAck = attentionFingerprint(mgr);
        set(day(0), [garden]); await v2LoadMachine(true);
        ok('cleared stays cleared the next night', attentionCleared(mgr) && v2Status(mgr).label !== 'Worth a look');
        set(day(0), [garden, { agentId: 'b2', name: 'Recipe Box', host: 'Laptop runner' }]); await v2LoadMachine(true);
        ok('a newly left-out agent brings it back', !attentionCleared(mgr));
      } finally {
        mgr.attentionAck = undefined; myAccount.hostOwner = owner;
        for (const k of ['/v1/hosts', '/v1/backups', '/v1/runtime']) delete window.__override[k];
        v2MachineInfo = null; v2PaintMachine(); await refresh(false);
      }
    },
    viewBy: async () => {
      const btn = byText('button', 'Alerts');
      ok('a "Alerts" view button', !!btn);
      btn.click(); await sleep(100);
      ok('the view switched', v2View !== 'group');
      byText('button', 'Groups').click(); await sleep(100);
      ok('back to Groups', v2View === 'group');
    },
    dragToGroup: async () => {
      moveReply('a1');
      const from = tile('Homework Helper'); ok('Homework Helper tile', !!from);
      const money = document.querySelector('.v2grid[data-v2drop="Money"]'); ok('Money grid', !!money);
      const p = centre(from), q = centre(money);
      pointer('pointerdown', from, p.x, p.y);
      pointer('pointermove', window, p.x + 12, p.y + 12);
      ok('the drag is live', document.body.classList.contains('v2dragging'));
      ok('the new-group strip is offered while dragging', document.getElementById('v2NewGroup') && !document.getElementById('v2NewGroup').hidden);
      pointer('pointermove', window, q.x, q.y);
      ok('the Money grid lights up', money.classList.contains('drop'));
      pointer('pointerup', window, q.x, q.y);
      const move = await until(() => calls('POST', /\/v1\/agents\/a1\/move$/)[0]);
      eq('the drop asked for the move', move.body, { before: null, group: 'Money' });
    },
    iconMenu: async () => {
      rebuildReply('a1');
      scenarioReply('POST /v1/agents/a10/start', { ...v2Find('a10'), state: 'RUNNING' });
      // HB-0683 (the owner, 2026-11-13): Rebuild, Stop, Archive, Delete from the icon, without
      // opening the agent: right-click, the menu key, or on a touch screen a hold let go.
      const menu = document.getElementById('v2Menu');
      const labels = () => [...menu.querySelectorAll('button')].map((b) => b.textContent.trim());
      const rightClick = (el) => { const p = centre(el); const ev = new MouseEvent('contextmenu', { clientX: p.x, clientY: p.y, button: 2, bubbles: true, cancelable: true }); el.dispatchEvent(ev); return ev; };
      const key = (k, extra = {}) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }));
      const onIcon = (id) => document.activeElement?.closest?.('.v2agent')?.dataset.v2id === id;
      const realOpen = v2Open; let opened = 0;
      try {
        const hh = tile('Homework Helper'); ok('Homework Helper tile', !!hh);
        const ev = rightClick(hh);
        ok('a right-click opens the menu, not the browser\'s', !menu.hidden && ev.defaultPrevented);
        eq('a running agent: what its page offers', labels(), ['Open', 'Settings', 'Stop', 'Rebuild', 'Archive…', 'Delete…']);
        ok('named for the agent', menu.getAttribute('aria-label').includes('Homework Helper') && menu.textContent.includes('Homework Helper'));
        ok('focus on the menu itself, no entry ringed', document.activeElement === menu);
        key('ArrowDown'); eq('ArrowDown reaches the first entry', document.activeElement.textContent, 'Open');
        key('ArrowUp'); eq('ArrowUp goes round to the last', document.activeElement.textContent, 'Delete…');
        const r = menu.getBoundingClientRect();
        ok('inside the window: ' + JSON.stringify([r.left, r.top, r.right, r.bottom].map(Math.round)), r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight);
        window.__confirms = []; window.__confirmAnswer = true;
        byText('#v2Menu button', 'Rebuild').click();
        ok('its entry closes it', menu.hidden);
        await until(() => calls('POST', /\/v1\/agents\/a1\/rebuild$/)[0]);
        ok('a running agent\'s rebuild still asks: ' + window.__confirms[0], /rebuilds "Homework Helper" now/.test(window.__confirms[0] || ''));
        ok('focus back on its icon', onIcon('a1'));
        // A stopped agent: Start in place of Stop.
        rightClick(tile('Tax Filing'));
        eq('a stopped agent', labels(), ['Open', 'Settings', 'Start', 'Rebuild', 'Archive…', 'Delete…']);
        byText('#v2Menu button', 'Start').click();
        await until(() => calls('POST', /\/v1\/agents\/a10\/start$/)[0]);
        // Archive opens its dialog; Delete still asks for the name, and a cancel deletes nothing.
        rightClick(tile('Homework Helper')); byText('#v2Menu button', 'Archive').click();
        ok('Archive… opens the archive dialog for it', archiveDlg.open && document.getElementById('archiveName').textContent.includes('Homework Helper'));
        archiveDlg.close();
        rightClick(tile('Homework Helper')); byText('#v2Menu button', 'Delete').click();
        await sleep(50);
        eq('Delete… asks for the name; cancelled, nothing is deleted', calls('DELETE', /\/v1\/agents\/a1$/).length, 0);
        // The keyboard: the menu key on a focused icon, arrows round the entries, Escape back to the icon.
        tile('Homework Helper').focus();
        key('ContextMenu');
        ok('the menu key opens it', !menu.hidden && document.activeElement === menu.querySelector('button'));
        key('ArrowDown'); eq('ArrowDown', document.activeElement.textContent, 'Settings');
        key('End'); eq('End', document.activeElement.textContent, 'Delete…');
        key('ArrowDown'); eq('round to the first', document.activeElement.textContent, 'Open');
        key('Escape');
        ok('Escape closes it, back on the icon', menu.hidden && onIcon('a1'));
        key('F10', { shiftKey: true });
        ok('Shift+F10 opens it too', !menu.hidden);
        key('Escape');
        // A press anywhere else closes it.
        rightClick(tile('Homework Helper'));
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 3, pointerType: 'mouse', button: 0 }));
        ok('a press elsewhere closes it', menu.hidden);
        // Not on the management agent's icon: the browser's own menu, as before.
        const fixed = document.querySelector('#v2groups .v2agent[data-v2fixed]');
        ok('the management agent\'s icon is in the grid', !!fixed);
        const e2 = rightClick(fixed);
        ok('a fixed icon has no menu', menu.hidden && !e2.defaultPrevented);
        // A touch held still and let go: the menu, and that tap's click does not open the agent.
        v2Open = () => { opened++; };
        const t1 = tile('Homework Helper'), p = centre(t1);
        const at = { bubbles: true, cancelable: true, button: 0, pointerId: 9, pointerType: 'touch', clientX: p.x, clientY: p.y };
        t1.dispatchEvent(new PointerEvent('pointerdown', at));
        await sleep(420);
        window.dispatchEvent(new PointerEvent('pointerup', at));
        t1.click();
        ok('a touch held and let go opens the menu', !menu.hidden && labels().includes('Rebuild'));
        eq('and its click opens nothing', opened, 0);
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 4, pointerType: 'touch', button: 0 }));
        ok('a touch elsewhere closes it', menu.hidden);
        // Held and moved: the drag, as before, and no menu.
        const t2 = tile('Homework Helper');
        t2.dispatchEvent(new PointerEvent('pointerdown', at));
        await sleep(420);
        window.dispatchEvent(new PointerEvent('pointermove', { ...at, clientX: p.x + 30, clientY: p.y + 30 }));
        ok('held and moved: the drag', document.body.classList.contains('v2dragging'));
        window.dispatchEvent(new PointerEvent('pointercancel', at));
        ok('no menu after a drag', menu.hidden);
        // A quick tap still opens the agent.
        await sleep(700);
        const t3 = tile('Homework Helper');
        t3.dispatchEvent(new PointerEvent('pointerdown', at));
        window.dispatchEvent(new PointerEvent('pointerup', at));
        t3.click();
        eq('a quick tap opens it, no menu', [opened, menu.hidden], [1, true]);
      } finally { v2Open = realOpen; v2CloseMenu(false); if (archiveDlg.open) archiveDlg.close(); }
    },
    browserSignIn: async () => {
      // HB-0680: "Sign in to a site": the agent's browser, live, in a panel. The stream is one this
      // scenario writes into (pictures drawn on a canvas); every post the panel makes is recorded.
      const a1 = v2Find('a1'), tax = v2Find('a10');
      const was = { a1: a1.browser, tax: tax.browser };
      const realFetch = window.__reply, enc = new TextEncoder();
      const posts = [], deletes = [], inputBytes = [];
      let ctl, opened = 0;
      window.__override['/v1/agents/a1/browser'] = { on: true, running: true, chromium: '156.0.0.0' };
      const panel = '/v1/agents/a1/browser/panel';
      scenarioReply('POST ' + panel, body => {
        posts.push({ open: body });
        const id = 'pn' + ++opened, session = panel + '/' + id;
        window.__intercept('GET ' + session + '/stream', () => new Response(window.__fixtureStream({
          start(controller) { ctl = controller; },
        }, undefined, { held: true }), { headers: { 'content-type': 'text/event-stream' } }));
        window.__intercept('POST ' + session + '/input', (_input, init) => {
          inputBytes.push(enc.encode(init.body).byteLength);
          posts.push(...JSON.parse(init.body).ops);
          return new Response(null, { status: 204 });
        });
        scenarioReply('DELETE ' + session, () => { deletes.push(session); return null; }, 204);
        return { panel: id, idleMinutes: 10 };
      }, 201);
      const send = (ev) => ctl.enqueue(enc.encode('data: ' + JSON.stringify(ev) + '\n\n'));
      const frame = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.fillStyle = '#222'; g.font = '26px sans-serif'; g.fillText('Sign in', 40, 70); g.strokeStyle = '#999'; g.strokeRect(40, 110, 320, 42); g.strokeRect(40, 170, 320, 42); g.fillStyle = '#2a6'; g.fillRect(40, 232, 110, 42); return c.toDataURL('image/jpeg', 0.7).split(',')[1]; };
      const ops = (k) => posts.filter((o) => o.k === k);
      const scr = document.getElementById('bpScreen');
      const ptr = (type, x, y, extra = {}) => scr.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 21, pointerType: 'mouse', button: 0, buttons: 1, clientX: x, clientY: y, detail: 1, ...extra }));
      try {
        a1.browser = true; tax.browser = true;
        openV2Agent('a10', 'advanced');
        await until(() => document.getElementById('v2Browser'));
        ok('a stopped agent: no Sign in to a site', !document.getElementById('v2BrowserSignIn'));
        openV2Agent('a1', 'advanced');
        const btn = await until(() => document.getElementById('v2BrowserSignIn'));
        btn.click();
        await until(() => ctl && bpDlg.open);
        const size = posts[0].open;
        ok('opened at the size of its screen: ' + JSON.stringify(size), size.w >= 600 && size.h >= 300 && size.mobile === false && size.dpr >= 1);
        ok('its name in the title', document.getElementById('bpTitle').textContent.includes(a1.name));
        send({ t: 'url', url: 'https://example.org/sign-in' });
        send({ t: 'frame', data: frame(size.w, size.h), w: size.w, h: size.h });
        await until(() => (scr.getAttribute('src') || '').startsWith('data:image/jpeg;base64,'));
        ok('its address is shown', document.getElementById('bpUrl').value === 'https://example.org/sign-in');
        const urlBox = document.getElementById('bpUrl');
        urlBox.value = 'exam'; urlBox.dispatchEvent(new Event('input', { bubbles: true }));
        send({ t: 'url', url: 'https://example.org/elsewhere' });
        await sleep(100);
        ok('an address being typed is not replaced', urlBox.value === 'exam');
        await sleep(100);
        // A click lands where it was made, in the page's own pixels.
        const r = scr.getBoundingClientRect();
        const sc = Math.min(r.width / size.w, r.height / size.h), ox = (r.width - size.w * sc) / 2, oy = (r.height - size.h * sc) / 2;
        const at = { x: r.left + ox + 200 * sc, y: r.top + oy + 131 * sc };
        ptr('pointerdown', at.x, at.y); ptr('pointerup', at.x, at.y, { buttons: 0 });
        await until(() => ops('mouse').some((o) => o.type === 'up'));
        const down = ops('mouse').find((o) => o.type === 'down');
        ok('a click where it was made: ' + JSON.stringify(down), Math.abs(down.x - 200) <= 1 && Math.abs(down.y - 131) <= 1 && down.button === 'left');
        ok('the picture took focus, for typing', document.activeElement === scr);
        // Typing on the picture: characters as text, a few keys as keys; Esc is not one of them.
        for (const k of ['m', 'a', 'd', 'e', '😀']) scr.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
        scr.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
        scr.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
        scr.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, cancelable: true }));
        await until(() => ops('key').length >= 2);
        eq('typed on the page, in order', posts.filter((o) => o.k === 'text' || o.k === 'key').map((o) => o.k === 'text' ? o.text : '[' + o.key + (o.mods ? '+' + o.mods : '') + ']').join(''), 'made😀[Backspace][Tab+8]');
        // The box: what is in it is sent, then it is emptied; hidden as it is typed until Show.
        const box = document.getElementById('bpType');
        ok('the box hides what is typed', getComputedStyle(box).getPropertyValue('-webkit-text-security') === 'disc');
        box.value = 'made-up secret';
        byText('#bpDlg .bp-type button', 'Send').click();
        byText('#bpDlg .bp-type button', 'Enter').click();
        await until(() => ops('key').some((o) => o.key === 'Enter'));
        ok('the box is sent, then emptied', ops('text').some((o) => o.text === 'made-up secret') && box.value === '');
        const longText = 'a'.repeat(3999) + '😀' + 'b'.repeat(4001);
        let textStart = posts.length;
        box.value = longText; bpTypeSend();
        await until(() => !bp.busy && !bp.q.length);
        let parts = posts.slice(textStart).filter(o => o.k === 'text').map(o => o.text);
        eq('long typed text is complete', parts.join(''), longText);
        ok('each text piece keeps whole Unicode characters', parts.every(s => s.length <= 4000 && s.isWellFormed()));
        textStart = posts.length;
        scr.focus();
        const clipboard = new DataTransfer(); clipboard.setData('text', longText);
        scr.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard }));
        await until(() => !bp.busy && !bp.q.length);
        parts = posts.slice(textStart).filter(o => o.k === 'text').map(o => o.text);
        eq('a long clipboard paste is not silently truncated', parts.join(''), longText);
        ok('pasted pieces keep whole Unicode characters', parts.every(s => s.length <= 4000 && s.isWellFormed()));
        document.getElementById('bpShow').click();
        ok('Show shows it', box.classList.contains('shown') && document.getElementById('bpShow').getAttribute('aria-pressed') === 'true');
        // An address, a scroll, back.
        document.getElementById('bpUrl').value = 'example.org/login';
        byText('#bpDlg .bp-addr button', 'Go').click();
        scr.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, deltaY: 120 }));
        document.querySelector('#bpDlg .bp-addr button[aria-label="Back"]').click();
        await until(() => ops('back').length);
        ok('Go sends the address as typed', ops('go').at(-1)?.url === 'example.org/login');
        ok('a scroll: ' + JSON.stringify(ops('wheel').at(-1)), ops('wheel').at(-1)?.dy === 120);
        // Inputs queued behind a slow request must still fit the server's per-operation limits.
        await until(() => !bp.busy && !bp.q.length);
        const queuedStart = posts.length;
        bp.busy = true;
        for (let i = 0; i < 3; i++) scr.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, deltaY: 6000 }));
        bpSend({ k: 'text', text: 'after scrolling' });
        bp.busy = false; await bpFlush();
        await until(() => !bp.busy && !bp.q.length);
        const queued = posts.slice(queuedStart), wheels = queued.filter(o => o.k === 'wheel');
        ok('merged scroll inputs stay within the server limit', wheels.every(o => Math.abs(o.dx) <= 10000 && Math.abs(o.dy) <= 10000));
        eq('scrolling keeps its full distance', wheels.reduce((sum, o) => sum + o.dy, 0), 18000);
        eq('text behind scrolling is retained', queued.filter(o => o.k === 'text').map(o => o.text).join(''), 'after scrolling');
        const bulkStart = posts.length, bytesStart = inputBytes.length;
        bp.busy = true;
        const bulkText = 'é'.repeat(800000);
        box.value = bulkText; bpTypeSend();
        bp.busy = false; await bpFlush();
        await until(() => !bp.busy && !bp.q.length);
        ok('large typed input stays below the JSON request byte limit', inputBytes.slice(bytesStart).every(n => n < 1024 * 1024));
        eq('splitting a large input preserves all text', posts.slice(bulkStart).filter(o => o.k === 'text').map(o => o.text).join(''), bulkText);
        // What the server says: a note, then its end.
        send({ t: 'note', text: 'It did not open (net::ERR_CONNECTION_REFUSED).' });
        await until(() => document.getElementById('bpState').textContent.includes('did not open'));
        ok('a note is shown as a warning', document.getElementById('bpState').classList.contains('warn'));
        send({ t: 'closed', why: 'Closed after ten minutes with nothing clicked or typed.' });
        await until(() => bpDlg.classList.contains('bp-done'));
        ok('its end is said, with Open again', document.getElementById('bpState').textContent.includes('ten minutes') && !document.getElementById('bpAgain').hidden);
        const n = posts.length;
        ptr('pointerdown', at.x, at.y);
        await sleep(100);
        ok('nothing is sent once it has closed', posts.length === n);
        document.getElementById('bpAgain').click();
        await until(() => opened === 2 && document.getElementById('bpState').textContent === 'Connecting…');
        ok('Open again opens a new one', !bpDlg.classList.contains('bp-done') && document.getElementById('bpAgain').hidden);
        // Esc closes it, and the server is told.
        document.getElementById('bpUrl').focus();
        bpDlg.close();
        // The check's Chrome does not always deliver a dialog's close event: sent as a browser would.
        bpDlg.dispatchEvent(new Event('close'));
        await until(() => deletes.length === 1);
        ok('closing it tells the server: ' + deletes[0], /\/v1\/agents\/a1\/browser\/panel\/pn2$/.test(deletes[0]));
        // Refused (plain http): the server's words, and nothing more is asked.
        scenarioReply('POST ' + panel, { error: 'The sign-in panel opens only over an encrypted connection: made-up words.' }, 403);
        await bpOpen('a1');
        ok('refused: the reason is shown', document.getElementById('bpState').textContent.includes('encrypted connection') && bpDlg.classList.contains('bp-done'));
        bpClose();
        ok('closed', !bpDlg.open);
      } finally {
        window.__reply = realFetch;
        delete window.__override['/v1/agents/a1/browser'];
        a1.browser = was.a1; tax.browser = was.tax;
        if (bpDlg.open) bpClose();
        v2Close();
      }
    },
    browserPanelClosedWhileOpening: async () => {
      const realFetch = window.__reply, deletes = [];
      let reply, streams = 0;
      const panel = '/v1/agents/a1/browser/panel', session = panel + '/late-panel';
      window.__intercept('POST ' + panel, () => window.__heldReply(done => { reply = done; }));
      window.__intercept('GET ' + session + '/stream', () => { streams++; return new Response(null, { status: 503 }); });
      scenarioReply('DELETE ' + session, () => { deletes.push(session); return null; }, 204);
      try {
        const opening = bpOpen('a1');
        await until(() => reply);
        bpDlg.close(); // Escape can close the dialog before the server has made its panel.
        bpDlg.dispatchEvent(new Event('close'));
        reply(new Response(JSON.stringify({ panel: 'late-panel' }), { status: 201 }));
        await opening; await sleep(0);
        eq('a closed panel never starts a hidden stream', streams, 0);
        eq('the late panel is released', deletes, ['/v1/agents/a1/browser/panel/late-panel']);
        ok('nothing reopens', !bpDlg.open && !bp.panel);
      } finally { bpClose(); window.__reply = realFetch; }
    },
    browserPanelCleanupStaysSilent: async () => {
      const realFetch = window.__reply, realShowLogin = showLogin, realAskFactor = askSecondFactor;
      let cleanup, logins = 0, factors = 0, hold = true;
      showLogin = () => { logins++; };
      askSecondFactor = async () => { factors++; throw new Error('cleanup must not ask'); };
      const panel = '/v1/agents/a1/browser/panel', session = panel + '/cleanup-panel';
      scenarioReply('POST ' + panel, { panel: 'cleanup-panel' }, 201);
      window.__intercept('GET ' + session + '/stream', (_input, init) => {
        return new Response(window.__fixtureStream({ start(c) { init.signal.addEventListener('abort', () => c.close(), { once: true }); } }, undefined, { held: true }));
      });
      window.__intercept('DELETE ' + session, () => hold ? window.__heldReply(reply => { cleanup = reply; }) : new Response(null, { status: 204 }));
      try {
        for (const body of [{ error: 'auth required' }, { error: 'second factor required', secondFactor: 'step-up' }]) {
          cleanup = null;
          await bpOpen('a1'); bpClose(); await until(() => cleanup);
          // The person has already signed in again and opened another panel before
          // the old cleanup's refusal arrives. It cannot restart either sign-in step.
          await bpOpen('a1');
          // bpRelease never reads its body, so the refusal may be dropped unread. A page that reads it (or a clone, as
          // sfFetch does) is waited for to the end of that read: after two sleep(0)s alone, a slow read was not over,
          // and the check passed whatever the page did after it.
          const refusal = trackedAnswer(JSON.stringify(body), { status: 401 }, { mayDrop: true });
          cleanup(refusal);
          await refusal.handled();
          eq('cleanup never asks to sign in or give a factor', [logins, factors], [0, 0]);
          ok('the new panel stays open', bpDlg.open && !bp.ended);
          hold = false; bpClose(); hold = true;
        }
      } finally { hold = false; bpClose(); window.__reply = realFetch; showLogin = realShowLogin; askSecondFactor = realAskFactor; }
    },
    browserPanelEndsWithSession: async () => {
      const realFetch = window.__reply;
      const was = { away: pagePersonAway, cleared: pageCleared, out: pageSignedOut, enrol: window.__sfEnrolShown };
      let signal, streams = 0;
      const panel = '/v1/agents/a1/browser/panel', session = panel + '/session-panel';
      scenarioReply('POST ' + panel, { panel: 'session-panel' }, 201);
      window.__intercept('GET ' + session + '/stream', (_input, init) => {
        streams++; signal = init.signal;
        return new Response(window.__fixtureStream({ start(c) { init.signal.addEventListener('abort', () => c.close(), { once: true }); } }, undefined, { held: true }));
      });
      scenarioReply('DELETE ' + session, null, 204);
      try {
        await bpOpen('a1'); await until(() => streams === 1);
        const oldGen = bp.turn;
        bpEvent({ t: 'frame', data: 'made-up-frame', w: 800, h: 600 }, oldGen);
        $('bpUrl').value = 'https://example.org/private'; $('bpType').value = 'made-up secret';
        if (!$('bpType').classList.contains('shown')) bpToggleShow();
        pageSessionEnded();
        ok('the browser leaves the page as soon as its session ends', !bpDlg.open);
        ok('its stream is stopped', signal.aborted);
        eq('no picture, address or typed secret remains', [$('bpScreen').getAttribute('src'), $('bpUrl').value, $('bpType').value], [null, '', '']);
        bpEvent({ t: 'frame', data: 'late-frame', w: 800, h: 600 }, oldGen);
        eq('a late frame cannot restore it', $('bpScreen').getAttribute('src'), null);
        await bpOpen('a1');
        ok('a new panel hides typing again', !$('bpType').classList.contains('shown') && $('bpShow').getAttribute('aria-pressed') === 'false');
      } finally {
        bpClose(); window.__reply = realFetch;
        pagePersonAway = was.away; pageCleared = was.cleared; pageSignedOut = was.out; window.__sfEnrolShown = was.enrol;
      }
    },
    browserMetadataFollowsAgent: async () => {
      const realFetch = window.__reply;
      let answer, hold = false;
      window.__intercept(['GET /v1/agents/a1/browser', 'GET /v1/agents/a2/browser'], async (input, init = {}) => {
        const url = String(input);
        if (/\/v1\/agents\/a[12]\/browser$/.test(url)) {
          if (hold && /\/a1\//.test(url)) return window.__heldReply((done) => { answer = done; });
          return new Response(JSON.stringify({ on: true, running: true, keepsLogins: true, sites: [] }));
        }
        return realFetch(input, init);
      });
      try {
        openV2Agent('a1', 'advanced'); await sleep(0);
        hold = true;
        const old = v2LoadBrowser('a1'); await until(() => answer);
        openV2Agent('a2', 'advanced'); await sleep(0);
        answer(new Response(JSON.stringify({ on: true, running: true, keepsLogins: true, sites: [{ site: 'first-agent.example.org', at: '2026-11-13' }] })));
        await old;
        ok('the second agent never shows the first agent\'s sites', $('v2BrowserSites').hidden && !$('v2BrowserSites').textContent.includes('first-agent'));
      } finally { window.__reply = realFetch; v2Close(); }
    },
    browserKeepLogins: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const browser = { on: true, running: true, keepsLogins: false, sites: [] };
      const saved = keep => {
        browser.keepsLogins = keep;
        window.__override['/v1/agents'] = list.map(a => a.id === 'a1' ? { ...a, browser: true, keepsLogins: keep } : a);
        return { keepsLogins: keep, done: true, message: keep ? 'Keeping new logins.' : 'Forgotten.' };
      };
      scenarioReply('PUT /v1/agents/a1/browser/logins', body => saved(body.keep));
      scenarioReply('DELETE /v1/agents/a1/browser/logins', () => { browser.sites = []; browser.profileMB = 0; return saved(true); });
      const steer = ['Sam (Telegram)', 'everyone in its Telegram group'];
      const change = (sel, v) => { sel.value = v; sel.dispatchEvent(new Event('change', { bubbles: true })); };
      Object.assign(browser, { chromium: '156.0.0.0', steeredBy: steer });
      window.__override['/v1/agents/a1/browser'] = browser;
      try {
        saved(false); await refresh(false);
        openV2Agent('a1', 'advanced');
        const sel = await until(() => document.getElementById('v2BrowserKeep'));
        ok('off to start, and no Forget', sel.value === 'off' && !document.getElementById('v2BrowserForget'));
        // Cancelled: nothing sent, and the switch goes back.
        window.__confirms = []; window.__confirmAnswer = false;
        change(sel, 'on');
        await until(() => window.__confirms.length === 1);
        await sleep(50);
        const warn = window.__confirms[0];
        ok('the warning names who can steer it', steer.every((x) => warn.includes(x)));
        ok('and says what it means', /act as you/.test(warn) && /never your email, bank or password manager/.test(warn) && /not in backups or downloads/.test(warn) && /starts again, empty/.test(warn));
        ok('cancelled: back to off, nothing sent', sel.value === 'off' && calls('PUT', /\/browser\/logins$/).length === 0);
        window.__confirmAnswer = true;
        browser.profileMB = 31;
        browser.sites = [{ site: 'accounts.example.org', at: '2026-11-13T10:00:00Z' }, { site: 'shop.example.net', at: '2026-11-12T09:00:00Z' }];
        change(sel, 'on');
        const put = await until(() => calls('PUT', /\/v1\/agents\/a1\/browser\/logins$/)[0]);
        eq('switched on', put.body, { keep: true });
        const forget = await until(() => document.getElementById('v2BrowserForget'));
        const sites = await until(() => !document.getElementById('v2BrowserSites').hidden && document.getElementById('v2BrowserSites'));
        ok('the sites, newest first: ' + sites.textContent, /accounts\.example\.org.*shop\.example\.net/.test(sites.textContent));
        await until(() => /keeps logins/.test(document.getElementById('v2BrowserState').textContent));
        ok('says it keeps them, and how much: ' + document.getElementById('v2BrowserState').textContent, /keeps logins \(31 MB\)/.test(document.getElementById('v2BrowserState').textContent));
        ok('the switch shows on', document.getElementById('v2BrowserKeep').value === 'on');
        window.__confirms = [];
        forget.click();
        const del = await until(() => calls('DELETE', /\/v1\/agents\/a1\/browser\/logins$/)[0]);
        ok('Forget asks first, then forgets', !!del && /signed in nowhere/.test(window.__confirms[0] || ''));
        await until(() => $('v2BrowserSites').hidden && !$('v2BrowserState').textContent.includes('31 MB'));
        eq('the forgotten sites disappear while Keep logins stays on', [$('v2BrowserSites').textContent, $('v2BrowserKeep').value], ['', 'on']);
        // Switched off: asked too.
        window.__confirms = [];
        change(await until(() => document.getElementById('v2BrowserKeep')), 'off');
        const off = await until(() => calls('PUT', /\/v1\/agents\/a1\/browser\/logins$/).find((c) => c.body?.keep === false));
        ok('off: asked, then sent', !!off && /what it kept is deleted/.test(window.__confirms[0] || ''));
      } finally {
        delete window.__override['/v1/agents/a1/browser'];
        window.__confirmAnswer = true;
        delete window.__override['/v1/agents'];
        v2Close(); await refresh(false);
      }
    },
    groupArrows: async () => {
      scenarioReply('POST /v1/groups/move', () => ({ ok: true, moved: window.__movedResult }));
      const family = byText('#v2groups .v2ghead', 'Family');
      ok('Family header', !!family);
      family.querySelector('button[aria-label="Move group down"]').click();
      const mv = await until(() => calls('POST', /\/v1\/groups\/move$/)[0]);
      eq('move down', mv.body, { group: 'Family', dir: 'down' });
      window.__movedResult = false;
      family.querySelector('button[aria-label="Move group up"]').click();
      await until(() => document.getElementById('toastBox').textContent.includes('already the top group'));
      window.__movedResult = true;
    },
    bulkBolt: async () => {
      const household = byText('#v2groups .v2ghead', 'Household');
      const bolt = [...household.querySelectorAll('button')].find((b) => (b.getAttribute('data-on-click') || '').split(' ').includes('v2BulkSection'));
      ok('the bolt on Household', !!bolt);
      bolt.click();
      await until(() => fleetActionsDlg.open);
      // The list renders after the classes fetch; the preset is ticked then.
      const ticked = await until(() => [...document.querySelectorAll('.faCb')].filter((cb) => cb.checked).length);
      ok('the group is pre-ticked: ' + ticked, ticked === 6);
      fleetActionsDlg.close();
    },
    wakeAndSleep: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const tax = list.find((a) => a.name === 'Tax Filing');
      scenarioReply('POST /v1/agents/' + tax.id + '/wake', { ...tax, state: 'RUNNING' });
      scenarioReply('POST /v1/agents/a1/hibernate', { ...list.find(a => a.id === 'a1'), state: 'STOPPED', hibernatedAt: new Date().toISOString() });
      window.__override['/v1/agents'] = list.map((a) => a.id === tax.id ? { ...a, hibernatedAt: new Date().toISOString() } : a);
      await refresh(false);
      openV2Agent(tax.id);
      const wake = await until(() => byText('#v2AgentBar button', 'Wake'));
      wake.click();
      await until(() => calls('POST', new RegExp('/v1/agents/' + tax.id + '/wake$'))[0]);
      v2Close();
      openV2Agent('a1');
      const sleepBtn = await until(() => byText('#v2AgentBar button', 'Sleep'));
      sleepBtn.click();
      await until(() => calls('POST', /\/v1\/agents\/a1\/hibernate$/)[0]);
      v2Close();
      delete window.__override['/v1/agents'];
      await refresh(false);
    },
    // Archiving from its page with its console open: both close, so the next click
    // can't land on Restore where Chat was (2026-10-07: restored 12 min after archiving).
    // Archive and Delete are everyday actions: at the foot of the Overview, not under Advanced (Chris, 2026-10-12).
    archiveDeleteOnOverview: async () => {
      try {
        openV2Agent('a1', 'overview');
        await until(() => byText('#v2AgentDlg .v2danger', 'Archive or delete'));
        ok('Overview has Archive and Delete', !!byText('#v2AgentDlg .v2danger button', 'Archive') && !!byText('#v2AgentDlg .v2danger button', 'Delete'));
        openV2Agent('a1', 'advanced');
        await until(() => document.getElementById('v2AgentDlg').open && !byText('#v2AgentDlg .v2tab.on, #v2Tabs button.on', 'Overview'));
        await sleep(100);
        ok('Advanced no longer has them', !byText('#v2AgentDlg .v2danger', 'Archive') && !byText('#v2AgentDlg button', 'Delete…'));
      } finally { v2Close(); }
    },
    archiveClosesItsConsole: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const hw = list.find((a) => a.id === 'a1');
      try {
        consoleTabs.push({ id: 'a1', slug: hw.slug, frame: null, url: null });
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2AgentDlg').open);
        window.__answer = window.__answer || {};
        window.__answer['POST /v1/agents/a1/archive'] = [{ status: 200, body: { ...hw, state: 'ARCHIVED' } }];
        archiveAgent('a1', hw.name, 'RUNNING');
        await until(() => archiveDlg.open);
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, state: 'ARCHIVED' } : a);
        document.getElementById('archiveBtn').click();
        await until(() => calls('POST', /\/v1\/agents\/a1\/archive$/).length > 0);
        await until(() => !consoleTabs.some((t) => t.id === 'a1'));
        ok('its console tab closed', !consoleTabs.some((t) => t.id === 'a1'));
        await until(() => !document.getElementById('v2AgentDlg').open);
        ok('its page closed', !document.getElementById('v2AgentDlg').open);
        openV2Agent('a1');
        await until(() => byText('#v2AgentBar button', 'Restore'));
        const restore = byText('#v2AgentBar button', 'Restore');
        ok('on an archived page Restore is an ordinary button, not the gold one', !restore.classList.contains('primary'));
        ok('and nothing gold sits where Chat was', !document.querySelector('#v2AgentBar button.primary'));
        v2Close();
      } finally {
        if (window.__answer) delete window.__answer['POST /v1/agents/a1/archive'];
        delete window.__override['/v1/agents'];
        await refresh(false);
      }
    },
    archiveShowsAtOnce: async () => {
      // The checkpoint turn takes ~20 s before the state changes; the tile used
      // to look untouched, as if the click had failed (2026-10-07). The POST is
      // held open here so the check runs while the server is still "saving".
      const list = await (await fetch('/v1/agents')).json();
      const hw = list.find((a) => a.id === 'a1');
      let release; const held = window.__heldReply((r) => { release = r; });
      const realFetch = window.__reply;
      window.__intercept('POST /v1/agents/a1/archive', async (input, init = {}) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        if ((init.method || '').toUpperCase() === 'POST' && path === '/v1/agents/a1/archive') {

          await held;
          return new Response(JSON.stringify({ ...hw, state: 'ARCHIVED' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return realFetch(input, init);
      });
      try {
        archiveAgent('a1', hw.name, 'RUNNING');
        await until(() => archiveDlg.open);
        ok('the checkpoint is offered and ticked', document.getElementById('archiveCheckpoint').checked);
        document.getElementById('archiveBtn').click();
        await until(() => !archiveDlg.open);
        await until(() => tile(hw.name) && tile(hw.name).classList.contains('v2st-working'));
        ok('its label says what is happening: ' + tile(hw.name).getAttribute('aria-label'), /Archiving — saving its conversation to memory/.test(tile(hw.name).getAttribute('aria-label')));
        ok('a progress toast', document.getElementById('toastBox').textContent.includes('saving its conversation to memory first'));
        eq('the checkpoint was asked for', calls('POST', /\/v1\/agents\/a1\/archive$/)[0].body, { checkpoint: true });
        // A poll whose list does not know yet keeps it.
        await refresh(false);
        ok('still archiving after a poll', tile(hw.name).classList.contains('v2st-working'));
        openV2Agent('a1', 'overview');
        await until(() => byText('#v2AgentDlg .v2row', 'Working on'));
        openV2Agent('a1', 'overview');
        await until(() => byText('#v2AgentDlg .v2danger', 'Archiving'));
        ok('no second Archive button meanwhile', !byText('#v2AgentDlg button', 'Archive'));
        v2Close();
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, state: 'ARCHIVED' } : a);
        release();
        await until(() => document.getElementById('toastBox').textContent.includes('archived — its bot is back in the pool'));
        await until(() => !tile(hw.name) || !tile(hw.name).classList.contains('v2st-working'));
      } finally {
        window.__reply = realFetch;
        delete window.__override['/v1/agents'];
        await refresh(false);
      }
    },
    archiveFailsVisibly: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const hw = list.find((a) => a.id === 'a1');
      window.__answer = { 'POST /v1/agents/a1/archive': [{ status: 502, body: { error: "Couldn't archive the agent — try again in a moment." } }] };
      try {
        archiveAgent('a1', hw.name, 'RUNNING');
        await until(() => archiveDlg.open);
        document.getElementById('archiveBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('was not archived'));
        await until(() => tile(hw.name) && !tile(hw.name).classList.contains('v2st-working'));
      } finally { window.__answer = {}; await refresh(false); }
    },
    noBotFreeAlert: async () => {
      // Unarchived with an empty pool: it runs web-only, and Alerts say so (2026-10-07).
      const list = await (await fetch('/v1/agents')).json();
      const hw = list.find((a) => a.id === 'a1');
      window.__override['/v1/agents'] = list.map((a) => a.id === 'a1'
        ? { ...a, webOnly: true, botUsername: undefined, deepLink: undefined, telegramSkipped: { at: new Date().toISOString() } } : a);
      try {
        await refresh(false);
        await until(() => tile(hw.name) && tile(hw.name).classList.contains('v2st-note'));
        openV2Agent('a1', 'overview');
        const why = await until(() => byText('#v2AgentDlg .v2why li', 'No Telegram bot was free'));
        ok('it names where to attach one: ' + why.textContent, why.textContent.includes('(its Telegram tab)'));
        v2Close();
        // The restore question no longer promises a BotFather prompt.
        window.__confirmAnswer = false;
        await restoreAgent('a1', hw.name); // asked in the page's own dialog (askConfirm, HB-1626), and told No
        const asked = window.__confirms[window.__confirms.length - 1];
        ok('restore says it comes back web-only: ' + asked.slice(0, 200), asked.includes('comes back without Telegram') && !asked.includes("you'll be asked for a token"));
      } finally {
        window.__confirmAnswer = true;
        delete window.__override['/v1/agents'];
        await refresh(false);
      }
    },
    scheduleTriggersPending: async () => {
      const pending = 'Saved, but the running agent has not applied it. Rebuild it to apply the change.';
      try {
        openV2Agent('a1', 'schedule');
        await until(() => $('cronTriggers').isConnected && scheduleSession?.id === 'a1');
        for (const on of [true, false]) {
          window.__answer = { 'PATCH /v1/agents/a1': [{ body: { cronTriggers: on, cronTriggersPending: pending } }] };
          await saveCronTriggers(on);
          eq('a pending ' + on + ' change says it is not applied', $('toastBox').textContent, pending);
          eq('the requested trigger setting was sent', calls('PATCH', /^\/v1\/agents\/a1$/).at(-1).body, { cronTriggers: on });
        }
        window.__answer = { 'PATCH /v1/agents/a1': [{ body: { cronTriggers: false } }] };
        await saveCronTriggers(false);
        eq('a confirmed change says it is disabled', $('toastBox').textContent, 'Event-triggered tasks disabled.');
      } finally { window.__answer = {}; v2Close(); }
    },
    scheduleTriggerFailureStaysOnItsView: async () => {
      const fetchWas = window.__reply;
      let release;
      const original = agents.map((a) => [a.id, a.cronTriggers]);
      try {
        for (const same of [false, true]) {
          agents.find((a) => a.id === 'a1').cronTriggers = true;
          openV2Agent('a1', 'schedule');
          await sleep(50);
          window.__intercept('PATCH /v1/agents/a1', async (input, init = {}) => {
            if (String(input) === '/v1/agents/a1' && init.method === 'PATCH') return window.__heldReply((r) => { release = () => r(new Response(JSON.stringify({ error: 'Fixture apply refused' }), { status: 409 })); });
            return fetchWas(input, init);
          });
          $('cronTriggers').checked = false;
          const saving = saveCronTriggers(false);
          await until(() => !!release);
          v2Close();
          const next = same ? 'a1' : 'a2';
          agents.find((a) => a.id === next).cronTriggers = false;
          openV2Agent(next, 'schedule');
          await sleep(50);
          eq('reopened permission starts off', $('cronTriggers').checked, false);
          release(); await saving;
          eq('the earlier refusal does not change this view', $('cronTriggers').checked, false);
          window.__reply = fetchWas; release = undefined; v2Close();
        }
      } finally {
        release?.(); window.__reply = fetchWas; v2Close();
        for (const [id, value] of original) agents.find((a) => a.id === id).cronTriggers = value;
      }
    },
    scheduleEdit: async () => {
      scenarioReply('PATCH /v1/agents/a1/crons/c1', { ok: true, edited: true });
      // A task that posts to a member's chat, not the owner's: the edit must not move it.
      window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', scheduleTz: 'America/Toronto', message: 'Good morning', enabled: false, announce: true, sessionTarget: 'isolated', payloadKind: 'message' }] };
      openV2Agent('a1', 'schedule');
      await until(() => scheduleSession?.tasks.some((c) => c.id === 'c1'));
      editCronJob('c1');
      eq('the form carries the task', [document.getElementById('cronName').value, document.getElementById('cronExpr').value, document.getElementById('cronMsg').value], ['Morning brief', '0 8 * * *', 'Good morning']);
      ok('the button says Save changes', document.getElementById('cronAddBtn').textContent === 'Save changes');
      const cancelBtn = document.querySelector('#cronEditNote button');
      ok('"cancel" is a real button a keyboard reaches (review, 2026-10-09)', !!cancelBtn && cancelBtn.type === 'button' && cancelBtn.textContent === 'cancel' && !document.querySelector('#cronEditNote a'));
      const mark = window.__calls.length;
      document.getElementById('cronName').value = 'Morning brief 2';
      document.getElementById('cronAddBtn').click();
      const patched = await until(() => window.__calls.slice(mark).find((c) => c.method === 'PATCH' && c.path === '/v1/agents/a1/crons/c1'));
      eq('the edit changes the task in place, sending only what changed (2026-10-10)', patched.body, { name: 'Morning brief 2' });
      await until(() => document.getElementById('cronAddBtn').textContent === 'Add task');
      const after = window.__calls.slice(mark);
      ok('nothing is re-created or deleted (that moved its results to the owner\'s chat)',
        !after.some((c) => (c.method === 'POST' && /\/crons$/.test(c.path)) || c.method === 'DELETE'));
      v2Close(); delete window.__override['/v1/agents/a1/crons'];
    },
    scheduleEditClearZone: async () => {
      scenarioReply('PATCH /v1/agents/a1/crons/c9', { ok: true, edited: true });
      // Emptying the Timezone box of a zoned task sends a zone: the viewer's
      // ("yours if blank"), or none. It sent nothing and the old zone stayed (HB-0366).
      window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'c9', name: 'Morning brief', scheduleExpr: '0 8 * * *', scheduleTz: 'Pacific/Chatham', message: 'Good morning', enabled: true, payloadKind: 'agentTurn' }] };
      try {
        openV2Agent('a1', 'schedule');
        await until(() => scheduleSession?.tasks.some((c) => c.id === 'c9'));
        editCronJob('c9');
        eq('the form carries the zone', document.getElementById('cronTz').value, 'Pacific/Chatham');
        const mark = window.__calls.length;
        document.getElementById('cronTz').value = '';
        document.getElementById('cronAddBtn').click();
        const patched = await until(() => window.__calls.slice(mark).find((c) => c.method === 'PATCH' && c.path === '/v1/agents/a1/crons/c9'));
        let mine = '';
        try { mine = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { mine = ''; }
        eq('the cleared zone is sent', patched.body, { tz: mine });
        await until(() => document.getElementById('cronAddBtn').textContent === 'Add task');
      } finally { cancelCronEdit(); v2Close(); delete window.__override['/v1/agents/a1/crons']; }
    },
    scheduleSaveThenSwitch: async () => {
      scenarioReply('PATCH /v1/agents/a1/crons/c1', { ok: true, edited: true });
      // A save still waiting when another agent's Schedule tab is opened and one of its tasks
      // is being edited: the save goes to the first agent, and the second edit is left alone (#69).
      const fetchWas = window.__reply;
      let release;
      const gate = window.__heldReply((r) => { release = r; });
      window.__intercept('PATCH /v1/agents/a1/crons/c1', async (input, init = {}) => {
        await gate;
        return fetchWas(input, init);
      });
      try {
        window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', message: 'Good morning', enabled: true, payloadKind: 'agentTurn' }] };
        openV2Agent('a1', 'schedule');
        await until(() => scheduleSession?.id === 'a1' && scheduleSession.tasks.some((c) => c.id === 'c1'));
        editCronJob('c1');
        const mark = window.__calls.length;
        document.getElementById('cronName').value = 'Morning brief 2';
        const saving = addCronJob();
        await until(() => document.getElementById('cronAddBtn').disabled); // the save is waiting on its PATCH
        v2Close();
        window.__override['/v1/agents/a2/crons'] = { crons: [{ id: 'c2', name: 'Practice reminder', scheduleExpr: '0 17 * * 2', message: 'Pack the cleats', enabled: true, payloadKind: 'agentTurn' }] };
        openV2Agent('a2', 'schedule');
        await until(() => scheduleSession?.id === 'a2' && scheduleSession.tasks.some((c) => c.id === 'c2'));
        editCronJob('c2');
        document.getElementById('cronName').value = 'Practice reminder, Thursdays';
        // B's form is its own: its Save is on while A's waits, and A's answer leaves it so (HB-1484).
        ok("the second agent's Save is on while the first one's save waits", !document.getElementById('cronAddBtn').disabled);
        $('toastBox').textContent = '';
        release();
        await saving;
        eq('the disposed save stays quiet', $('toastBox').textContent, '');
        ok("and still on once the first one's save ended", !document.getElementById('cronAddBtn').disabled);
        const after = window.__calls.slice(mark);
        eq('the save went to the first agent', after.filter((c) => c.method === 'PATCH').map((c) => c.path), ['/v1/agents/a1/crons/c1']);
        ok('nothing is deleted or added on the second agent', !after.some((c) => c.method === 'DELETE' || c.method === 'POST'));
        eq('the second agent\'s edit is still open', [scheduleSession.editingId, document.getElementById('cronAddBtn').textContent], ['c2', 'Save changes']);
        eq('what was typed for it is kept', document.getElementById('cronName').value, 'Practice reminder, Thursdays');
      } finally {
        release();
        window.__reply = fetchWas;
        cancelCronEdit(); v2Close(); delete window.__override['/v1/agents/a1/crons'];
      }
    },
    scheduleSaveKeepsNewTyping: async () => {
      scenarioReply('PATCH /v1/agents/a1/crons/c1', { ok: true, edited: true });
      const fetchWas = window.__reply;
      let release;
      const gate = window.__heldReply((r) => { release = r; });
      const job = { id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', message: 'Good morning', enabled: true, payloadKind: 'agentTurn' };
      try {
        window.__override['/v1/agents/a1/crons'] = { crons: [job] };
        openV2Agent('a1', 'schedule');
        await until(() => scheduleSession?.tasks.some((c) => c.id === 'c1'));
        editCronJob('c1');
        window.__intercept('PATCH /v1/agents/a1/crons/c1', async (input, init = {}) => {
          await gate;
          return fetchWas(input, init);
        });
        $('cronName').value = 'Morning brief revised';
        const saving = addCronJob();
        await until(() => $('cronAddBtn').disabled);
        $('cronName').value = job.name; // a reversion after Save must differ from the newly saved value
        $('cronMsg').value = 'Also include tomorrow';
        window.__override['/v1/agents/a1/crons'] = { crons: [{ ...job, name: 'Morning brief revised' }] };
        release(); await saving;
        eq('typing after Save remains', [scheduleSession.editingId, $('cronName').value, $('cronMsg').value], ['c1', job.name, 'Also include tomorrow']);
        const mark = window.__calls.length;
        await addCronJob();
        eq('the next save includes the reversion to the old name', window.__calls.slice(mark).find((c) => c.method === 'PATCH').body, { name: job.name, message: 'Also include tomorrow' });
      } finally { release(); window.__reply = fetchWas; cancelCronEdit(); v2Close(); delete window.__override['/v1/agents/a1/crons']; }
    },
    sheetSchedulePollKeepsPersonality: async () => {
      const a = v2Find('a1'), state = a.state;
      scenarioReply('GET /v1/agents/a1/crons', { crons: [] });
      scenarioReply('GET /v1/runtime/images', { tags: [], unpinned: [] });
      scenarioReply('GET /v1/agents/a1/members', []);
      scenarioReply('GET /v1/agents/a1/web-chat/people', { people: [] });
      scenarioReply('GET /v1/agents/a1/known-people', []);
      scenarioReply('GET /v1/agents/a1/snapshots', []);
      scenarioReply('GET /v1/agents/a1/files/SOUL.md', { content: 'Stored file' });
      try {
        a.state = 'RUNNING';
        openV2Agent(a.id, 'personality');
        $('editDesc').value = 'Unfinished description';
        $('editDesc').dispatchEvent(new Event('input', { bubbles: true }));
        $('v2tab-schedule').click();
        a.state = 'STOPPED';
        v2RefreshSheet();
        ok('Schedule now shows the stopped state', !$('cronBody'));
        $('v2tab-personality').click();
        eq('the parked description survived', $('editDesc').value, 'Unfinished description');
      } finally { a.state = state; v2Close(); }
    },
    sheetSchedulePollKeepsEachField: async () => {
      const a = v2Find('a1'), state = a.state;
      scenarioReply('GET /v1/agents/a1/crons', { crons: [], noteReach: true });
      try {
        for (const [id, value] of [['cronName', 'Evening reminder'], ['cronMsg', 'Pack the bag'],
          ['cronMode', 'every'], ['cronExpr', '0 8 * * *'], ['cronEvery', '15'], ['cronTz', 'America/Toronto'], ['cronNote', true]]) {
          a.state = 'RUNNING';
          openV2Agent(a.id, 'schedule');
          await until(() => $('cronList').textContent.includes('No scheduled tasks'));
          const field = $(id), property = id === 'cronNote' ? 'checked' : 'value';
          if (id === 'cronEvery') { $('cronMode').value = 'every'; cronModeChanged(); }
          field.focus();
          field[property] = value;
          field.dispatchEvent(new Event('change', { bubbles: true }));
          if (id === 'cronEvery') { $('cronMode').value = 'cron'; cronModeChanged(); }
          $('v2tab-schedule').focus();
          a.state = 'STOPPED';
          v2RefreshSheet();
          eq(id + ' as the only edit survives the poll', $(id)?.[property], value);
          v2Close();
        }
      } finally { a.state = state; v2Close(); }
    },
    sheetScheduleReselectDuringAdd: async () => {
      const path = '/v1/agents/a1/crons', h = auditHold();
      scenarioReply('GET ' + path, { crons: [] });
      scenarioReply('POST ' + path, { created: true, id: 'c1' }, 201);
      try {
        openV2Agent('a1', 'schedule');
        $('cronName').value = 'Morning brief'; $('cronMsg').value = 'Good morning'; $('cronExpr').value = '0 8 * * *';
        h.once(path, 'POST');
        $('cronAddBtn').click();
        await until(() => h.held.length === 1);
        $('v2tab-schedule').click();
        ok('Add stays disabled after reselecting Schedule', $('cronAddBtn').disabled);
        $('cronAddBtn').click();
        await h.free();
        await until(() => !$('cronAddBtn').disabled);
        eq('one task was submitted', calls('POST', path).length, 1);
      } finally { await h.free(); v2Close(); }
    },
    sheetScheduleAbortDuringUnauthorizedBody: async () => {
      const real = window.__reply;
      for (const id of ['a1', 'a2']) scenarioReply('GET /v1/agents/' + id + '/crons', { crons: [] });
      let release;
      try {
        for (const leave of ['switch', 'Escape', 'backdrop']) {
          openV2Agent('a1', 'schedule');
          await until(() => $('cronList').textContent.includes('No scheduled tasks'));
          // A pending body read stops Chrome's virtual time. Wait on the read itself, never a timer.
          let onPull, signal, response;
          const pulled = new Promise(resolve => { onPull = resolve; });
          window.__intercept('GET /v1/agents/a1/crons', (input, init) => {
            signal = init.signal;
            const body = window.__fixtureStream({
              start(controller) { release = () => controller.close(); },
              pull() { onPull(response.bodyUsed); return new Promise(() => {}); },
            }, { highWaterMark: 0 }, { held: true });
            response = new Response(body, { status: 401 });
            return response;
          });
          const reading = loadCrons();
          ok('api started consuming the 401 body before cancellation', await pulled);
          window.__reply = real;
          const mark = window.__calls.length;
          if (leave === 'switch') openV2Agent('a2', 'schedule');
          if (leave === 'Escape' && v2AgentDlg.dispatchEvent(new Event('cancel', { cancelable: true }))) v2AgentDlg.close();
          if (leave === 'backdrop') v2AgentDlg.dispatchEvent(new MouseEvent('click', { clientX: -1, clientY: -1 }));
          // Deliver the unauthorized answer in the dismissal task, before the native close event.
          release(); release = null;
          ok(leave + ' aborted the fetch synchronously', signal.aborted);
          await reading;
          if (leave === 'switch') await until(() => $('cronList')?.textContent.includes('No scheduled tasks'));
          eq(leave + ' leaves the expected dialogs open', [...document.querySelectorAll('dialog[open]')].map(d => d.id),
            leave === 'switch' ? ['v2AgentDlg'] : []);
          eq(leave + ' sends only the new opening’s read', window.__calls.slice(mark).map(c => [c.method, c.path]),
            leave === 'switch' ? [['GET', '/v1/agents/a2/crons']] : []);
          v2Close();
        }
      } finally { release?.(); window.__reply = real; v2Close(); }
    },
    sheetScheduleTriggerUsesPatchAnswer: async () => {
      const a = v2Find('a1'), original = a.cronTriggers, h = auditHold();
      scenarioReply('GET /v1/agents/a1/crons', { crons: [] });
      scenarioReply('PATCH /v1/agents/a1', { cronTriggers: true });
      const snapshot = agents.map(row => row.id === a.id ? { ...row, cronTriggers: false } : { ...row });
      scenarioReply('GET /v1/agents', snapshot);
      try {
        a.cronTriggers = false;
        openV2Agent(a.id, 'schedule');
        await until(() => $('cronList').textContent.includes('No scheduled tasks'));
        h.once('/v1/agents');
        const polling = refresh(false);
        await until(() => h.held.length);
        const mark = window.__calls.length;
        await saveCronTriggers(true);
        // The server keeps it enabled when the person next asks to turn it off.
        $('cronTriggers').click();
        await until(() => calls('PATCH', '/v1/agents/a1').length === 2 && !scheduleSession.pending.has('triggers'));
        eq('the checkbox takes the PATCH answer', $('cronTriggers').checked, true);
        ok('the confirmation describes the returned setting', $('toastBox').textContent.includes('tasks allowed'));
        eq('the two PATCHes sent the choices', calls('PATCH', '/v1/agents/a1').map(c => c.body.cronTriggers), [true, false]);
        eq('neither save started another poll', window.__calls.slice(mark).filter(c => c.path === '/v1/agents'), []);
        v2Close();
        await h.free(); await polling;
        openV2Agent(a.id, 'schedule');
        ok('the old poll kept the confirmed setting for a fresh form', $('cronTriggers').checked);
        v2Close();
        await refresh(false);
        openV2Agent(a.id, 'schedule');
        eq('a later poll can report a subsequent change', $('cronTriggers').checked, false);
      } finally { await h.free(); v2Find(a.id).cronTriggers = original; v2Close(); }
    },
    sheetScheduleNoteDuringRefresh: async () => {
      const path = '/v1/agents/a1/crons', job = { id: 'c1', name: 'Reminder', enabled: true };
      const real = window.__reply, h = auditHold(), box = () => document.querySelector('#cronList .cron-note input');
      let on = true, release;
      scenarioReply('GET ' + path, () => ({ crons: [job], notes: on ? [job.id] : [], noteReach: true }));
      scenarioReply('PATCH ' + path + '/c1', body => ({ notify: body.notify }));
      try {
        openV2Agent('a1', 'schedule');
        const old = await until(box);
        window.__intercept('PATCH ' + path + '/c1', async (input, init) => {
          const answer = await real(input, init);
          on = JSON.parse(init.body).notify;
          return window.__heldReply(resolve => { release = () => resolve(answer); });
        });
        old.click();
        await until(() => release);
        byText('#cronBody button', 'Refresh').click();
        await until(() => box() && box() !== old);
        eq('the redrawn row shows the pending change', [box().checked, box().disabled], [false, true]);
        box().click();
        eq('the unavailable control stays off', box().checked, false);
        // Even a list snapshot taken before the write cannot undo the pending choice.
        window.__answer['GET ' + path] = [{ body: { crons: [job], notes: [job.id], noteReach: true } }];
        await loadCrons();
        eq('an older list snapshot still shows the pending choice', [box().checked, box().disabled], [false, true]);
        release();
        await until(() => !box().disabled);
        eq('the live control agrees with the saved value', box().checked, false);
        eq('one notification change was sent', calls('PATCH', path + '/c1').map(c => c.body), [{ notify: false }]);
        window.__reply = real;
        box().click();
        await until(() => !box().disabled && box().checked);
        eq('the replacement checkbox can now save again', calls('PATCH', path + '/c1').map(c => c.body), [{ notify: false }, { notify: true }]);

        // Refresh captured the old checked value. This time the save finishes before it draws.
        window.__answer['GET ' + path] = [{ body: { crons: [job], notes: [job.id], noteReach: true } }];
        h.once(path);
        const refreshing = loadCrons();
        await until(() => h.held.length);
        box().click();
        await until(() => !box().disabled && !box().checked);
        await h.free(); await refreshing;
        eq('the old list keeps the confirmed choice', [box().checked, box().disabled], [false, false]);
        on = true;
        await loadCrons();
        eq('a later list can change the choice again', box().checked, true);
      } finally { release?.(); await h.free(); window.__reply = real; v2Close(); }
    },
    sheetScheduleRestoredEditWaitsForList: async () => {
      const path = '/v1/agents/a1/crons', h = auditHold();
      const job = { id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', message: 'Good morning' };
      scenarioReply('GET ' + path, { crons: [job] });
      scenarioReply('PATCH ' + path + '/c1', { ok: true, edited: true });
      scenarioReply('GET /v1/agents/a1/fs', { path: '', entries: [] });
      try {
        openV2Agent('a1', 'schedule');
        await until(() => byText('#cronList button', 'Edit'));
        byText('#cronList button', 'Edit').click();
        $('cronMsg').value = 'Revised message';
        $('v2tab-files').click();
        h.once(path);
        window.__answer['GET ' + path] = [{ status: 503, body: { error: 'List unavailable' } }];
        $('v2tab-schedule').click();
        await until(() => h.held.length);
        const mark = window.__calls.length;
        const press = async () => { $('cronAddBtn').click(); await Promise.resolve(); };
        await press();
        ok('no missing-task advice during the read', !/no longer|cancel.*add/i.test($('cronErr').textContent));
        await h.free();
        await until(() => $('cronErr').textContent.includes('unavailable'));
        await press();
        eq('Save keeps the failed list’s visible explanation', [!!$('cronErr').offsetHeight, $('cronErr').innerText], [true, 'List unavailable']);
        eq('the edit remains intact', [$('cronMsg').value, $('cronAddBtn').textContent], ['Revised message', 'Save changes']);
        scenarioReply('GET ' + path, { crons: [] });
        await loadCrons(); await press();
        ok('a successful empty list can report the task missing', /no longer/.test($('cronErr').textContent));
        eq('no write was sent', window.__calls.slice(mark).filter(c => c.method !== 'GET'), []);
        scenarioReply('GET ' + path, { crons: [job] });
        await loadCrons(); await press();
        await until(() => $('cronAddBtn').textContent === 'Add task');
        eq('the recovered list lets the original edit save', calls('PATCH', path + '/c1').map(c => c.body), [{ message: 'Revised message' }]);
      } finally { await h.free(); v2Close(); }
    },
    sheetScheduleCancelLeavesNoDraft: async () => {
      const job = { id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', message: 'Good morning' };
      scenarioReply('GET /v1/agents/a1/crons', { crons: [job] });
      scenarioReply('GET /v1/agents/a2/crons', { crons: [] });
      try {
        openV2Agent('a1', 'schedule');
        (await until(() => byText('#cronList button', 'Edit'))).click();
        byText('#cronEditNote button', 'cancel').click();
        window.__confirmAnswer = false;
        await v2SwitchAgent('a2');
        eq('switching after Cancel needs no discard', [v2AgentId, window.__confirms], ['a2', []]);
      } finally { window.__confirmAnswer = true; v2Close(); }
    },
    sheetScheduleDisposesWork: async () => {
      const real = window.__reply;
      const job = { id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', message: 'Good morning', enabled: true };
      for (const id of ['a1', 'a2']) scenarioReply('GET /v1/agents/' + id + '/crons', { crons: [job] });
      scenarioReply('GET /v1/agents/a1/fs', { path: '', entries: [] });
      scenarioReply('PATCH /v1/agents/a1/crons/c1', { edited: true });
      let releaseRead, releaseSave, readSignal, saveSignal;
      try {
        for (const leave of ['agent', 'panel', 'close', 'native close']) {
          openV2Agent('a1', 'schedule');
          await until(() => $('cronList')?.textContent.includes(job.name));
          const root = $('cronBody'), list = $('cronList');
          editCronJob(job.id);
          $('cronMsg').value = 'Submitted';
          window.__intercept('GET /v1/agents/a1/crons', (input, init) => window.__heldReply(resolve => {
            readSignal = init.signal;
            releaseRead = () => resolve(new Response(JSON.stringify({ crons: [{ ...job, name: 'Late answer' }] })));
          }));
          window.__intercept('PATCH /v1/agents/a1/crons/c1', (input, init) => window.__heldReply(resolve => {
            saveSignal = init.signal;
            releaseSave = () => resolve(real(input, init));
          }));
          const reading = loadCrons(), saving = addCronJob();
          await until(() => releaseRead && releaseSave);
          window.__reply = real;
          eq('both requests are live', [readSignal?.aborted, saveSignal?.aborted], [false, false]);
          if (leave === 'agent') await v2SwitchAgent('a2');
          if (leave === 'panel') $('v2tab-files').click();
          if (leave === 'close') { $('v2AgentBar').querySelector('.v2sclose').click(); await until(() => !v2AgentDlg.open); } // asked first, its edit not being saved yet (HB-2151)
          if (leave === 'native close') {
            const closed = new Promise(resolve => v2AgentDlg.addEventListener('close', resolve, { once: true }));
            v2AgentDlg.close();
            await closed;
          }
          eq(leave + ' immediately aborts both fetches', [readSignal.aborted, saveSignal.aborted], [true, true]);
          if (leave === 'agent') await until(() => $('cronList')?.textContent.includes(job.name));
          ok(leave + ' removed the old form', !root.isConnected);
          const mark = window.__calls.length, toastBefore = $('toastBox').textContent;
          releaseRead(); releaseSave();
          await Promise.all([reading, saving]);
          releaseRead = null; releaseSave = null;
          ok(leave + ' leaves the old list alone', !list.textContent.includes('Late answer'));
          eq(leave + ' sends no follow-up', window.__calls.slice(mark), []);
          eq(leave + ' leaves the toast alone', $('toastBox').textContent, toastBefore);
          if (leave !== 'agent') openV2Agent('a1', 'schedule');
          await until(() => $('cronList')?.textContent.includes(job.name));
          ok(leave + ' has a fresh form', $('cronBody') !== root && !$('cronList').textContent.includes('Late answer'));
          v2Close();
        }
      } finally {
        releaseRead?.(); releaseSave?.(); window.__reply = real; v2Close();
      }
    },
    sheetScheduleDeleteBeforeUploadReplace: async () => {
      const h = auditHold(), upload = '/v1/agents/a1/fs/file';
      scenarioReply('GET /v1/agents/a1/fs', { path: '', entries: [] });
      scenarioReply('PUT ' + upload, { error: 'Already exists' }, 409);
      scenarioReply('GET /v1/agents/a2/crons', { crons: [{ id: 'job', name: 'Morning reminder' }] });
      window.__confirmByHand = true;
      try {
        openV2Agent('a1', 'files');
        await until(() => $('v2UploadNote'));
        h.once(upload, 'PUT');
        const uploading = v2UploadFiles('a1', '', [new File(['draft'], 'notes.txt')]);
        await until(() => h.held.length);
        openV2Agent('a2', 'schedule');
        (await until(() => byText('#cronList button', 'Delete'))).click();
        const questions = () => [...document.querySelectorAll('dialog[role="alertdialog"][open]')];
        await until(() => questions().some(d => d.textContent.includes('Morning reminder')));
        const deleteTurn = confirmTurn;
        await h.free(); await uploading;
        eq('the disposed upload leaves Delete alone and focused',
          [confirmTurn === deleteTurn, questions().length, document.activeElement.textContent], [true, 1, 'Delete']);
        $('confirmNo').click();
        await deleteTurn;
        ok('the disposed upload never asks to replace', !questions().length);
        eq('neither file replacement nor task deletion was sent', window.__calls.filter(c => c.method !== 'GET').map(c => c.url),
          [upload + '?path=&name=notes.txt']);
      } finally {
        await h.free(); v2Close();
        if ($('confirmDlg').open) $('confirmNo').click();
        window.__confirmByHand = false;
      }
    },
    sheetScheduleQuestionsEndWithTheirOpening: async () => {
      const a = v2Find('a1'), state = a.state, path = '/v1/agents/a1/crons/command';
      const job = { id: 'command', name: 'Weekly check', enabled: true, payloadKind: 'command' };
      scenarioReply('GET /v1/agents/a1/crons', { crons: [job] });
      scenarioReply('POST ' + path + '/run', { ok: true });
      scenarioReply('DELETE ' + path, { ok: true });
      const question = () => document.querySelector('dialog[role="alertdialog"][open]');
      const writes = () => window.__calls.filter(c => c.method !== 'GET').map(c => [c.method, c.path]);
      const openTasks = async () => {
        a.state = 'RUNNING';
        openV2Agent(a.id, 'schedule');
        await until(() => byText('#cronList button', 'Run now'));
      };
      window.__confirmByHand = true;
      try {
        for (const [action, queued] of [['Delete', 'Run now'], ['Run now', 'Delete']]) {
          await openTasks();
          const settled = [], session = scheduleSession, run = session.run.bind(session);
          session.run = (key, ...args) => run(key, ...args).then(() => { settled.push(key); });
          const before = writes().length;
          byText('#cronList button', action).click();
          const oldQuestion = await until(question);
          byText('#cronList button', queued).click();
          await sleep(0);
          eq('only one question is open', document.querySelectorAll('dialog[role="alertdialog"][open]').length, 1);
          ok('the second press waits behind the first question', oldQuestion === question() && oldQuestion.textContent.includes(action === 'Delete' ? job.name : 'shell task'));
          a.state = 'STOPPED';
          v2RefreshSheet();
          ok('the stopped panel dismissed its active question', !$('cronBody') && !oldQuestion.open);
          await until(() => settled.length === 2);
          eq('both original actions settled on disposal', settled.sort(), ['delete command', 'run']);
          // Ask again through the real queue: neither the active question nor the queued one can block it.
          const next = askConfirm('Continue with the next check?');
          await until(() => question()?.textContent.includes('Continue with the next check?'));
          $('confirmYes').click();
          eq('the next question received its own answer', await next, true);
          eq('the two disposed questions sent nothing', writes().slice(before), []);

          await openTasks();
          byText('#cronList button', action).click();
          const dismissed = await until(question);
          dismissed.dispatchEvent(new MouseEvent('click', { clientX: -1, clientY: -1 }));
          await until(() => !dismissed.open && !scheduleSession.pending.size);
          eq('a backdrop tap cancels ' + action, writes().slice(before), []);

          byText('#cronList button', action).click();
          const active = await until(question);
          const yes = byText('dialog[role="alertdialog"][open] button', action === 'Delete' ? 'Delete' : 'OK');
          ok('the active question names the action', active.textContent.includes(action === 'Delete' ? job.name : 'shell task'));
          yes.click();
          await until(() => writes().length > before && !scheduleSession.pending.size);
          eq('Yes sent the current action once', writes().slice(before),
            action === 'Delete' ? [['DELETE', path]] : [['POST', path + '/run']]);
          v2Close();
        }
      } finally {
        window.__confirmByHand = false;
        if ($('confirmDlg').open) $('confirmNo').click();
        v2Close(); a.state = state;
      }
    },
    sheetScheduleDiscardEndsOnClose: async () => {
      scenarioReply('GET /v1/agents/a1/crons', { crons: [] });
      scenarioReply('GET /v1/agents/a1/fs', { path: '', entries: [] });
      openV2Agent('a1', 'schedule');
      window.__confirmByHand = true;
      try {
        $('cronMsg').value = 'An unfinished task';
        $('v2tab-files').click();
        const switching = v2SwitchAgent('a2');
        await until(() => $('confirmDlg').open);
        v2Close();
        openV2Agent('a1', 'files');
        const mark = window.__calls.length;
        $('confirmYes').click();
        await switching;
        eq('the later Files opening stays on A', [v2AgentDlg.open, v2AgentId, v2Tab], [true, 'a1', 'files']);
        eq('no read for the other agent', window.__calls.slice(mark), []);
      } finally {
        window.__confirmByHand = false;
        if ($('confirmDlg').open) $('confirmNo').click();
        v2Close();
      }
    },
    scheduleReadLatestWins: async () => {
      const fetchWas = window.__reply;
      let release;
      try {
        delete window.__override['/v1/agents/a1/crons'];
        openV2Agent('a1', 'schedule');
        await sleep(100);
        window.__intercept('GET /v1/agents/a1/crons', () => window.__heldReply((r) => { release = () => r(new Response(JSON.stringify({ crons: [{ id: 'old', name: 'Older result' }] }), { status: 200 })); }));
        const stale = loadCrons();
        await until(() => !!release);
        window.__reply = fetchWas;
        window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'new', name: 'Newer result', enabled: true }] };
        await loadCrons();
        release(); await stale;
        eq('the newest successful read owns the cache', scheduleSession?.tasks.map((c) => c.id), ['new']);
        ok('the old list never replaces it', $('cronList').textContent.includes('Newer result') && !$('cronList').textContent.includes('Older result'));
        release = undefined;
        window.__intercept('GET /v1/agents/a1/crons', () => window.__heldReply((r) => { release = () => r(new Response(JSON.stringify({ error: 'Older request failed' }), { status: 502 })); }));
        const failed = loadCrons();
        await until(() => !!release);
        window.__reply = fetchWas;
        v2Close();
        openV2Agent('a1', 'schedule');
        await until(() => $('cronList').textContent.includes('Newer result'));
        const reopened = $('cronList').textContent;
        release(); await failed;
        eq('the reopened list survives the earlier failure', [$('cronList').textContent, $('cronErr').textContent], [reopened, '']);
      } finally { release?.(); window.__reply = fetchWas; v2Close(); delete window.__override['/v1/agents/a1/crons']; }
    },
    intervalLabels: async () => {
      // Intervals to the second: 15 s read "every 0m", 90 s "every 2m" (#95).
      const label = (ms) => cronScheduleLabel({ scheduleKind: 'every', everyMs: ms });
      eq('interval labels', [15e3, 90e3, 60e3, 45 * 60e3, 2 * 3600e3, 90 * 60e3].map(label),
        ['every 15s', 'every 1m 30s', 'every 1m', 'every 45m', 'every 2h', 'every 90m']);
    },
    keyboardLinks: async () => {
      // The notices' link-looking actions are buttons: Tab reaches them, Enter presses them (review, 2026-10-09;
      // ported from the classic card to the agent's notices when classic went, v2.155.0).
      const a = v2Find('a1');
      const notices = document.createElement('div');
      notices.innerHTML = agentNotices({ ...a, persona: 'Helps {{child_name}} with homework' }, { setupValues: true });
      const fill = [...notices.querySelectorAll('button')].find((b) => b.textContent.includes('Fill its Setup values'));
      ok('"Fill its Setup values" is a button', !!fill && fill.type === 'button' && ![...notices.querySelectorAll('a')].some((x) => x.textContent.includes('Setup values')));
      const prevMembers = members[a.id];
      members[a.id] = [{ role: 'owner', userId: 'u-owner' }, { role: 'member', userId: 'u-member-1', displayName: 'Sam' }];
      try {
        const box = document.createElement('div');
        box.innerHTML = agentNotices(a);
        const x = box.querySelector('.kick');
        ok('the member\'s remove × is a button', !!x && x.tagName === 'BUTTON' && x.type === 'button' && x.getAttribute('aria-label') === 'Remove this member');
      } finally { if (prevMembers === undefined) delete members[a.id]; else members[a.id] = prevMembers; }
    },
    untrustedText: async () => {
      // Text and links from the server or an address are handled safely (review, 2026-10-09).
      // A long note is cut before escaping: cut after, an entity broke in half and showed as "&am".
      window.__override['/v1/agents/a1/events'] = { events: [{ at: new Date().toISOString(), label: 'Made-up step', note: '<'.repeat(300) }] };
      try {
        await openSetupLog('a1', 'Test Agent');
        const note = document.querySelector('#setupLogBody .sub:last-child').textContent;
        ok('the note is 200 characters of what was sent: ' + note.slice(0, 30), note === '— ' + '<'.repeat(200));
      } finally { delete window.__override['/v1/agents/a1/events']; setupLogDlg.close(); setupLogAgentId = null; }
      // A stored link that is not https is not clickable: not on a member's page, not as a chat-app button.
      const a = v2Find('a1');
      const bad = { ...a, role: 'user', state: 'RUNNING', botUsername: 'test_helper_bot', deepLink: 'javascript:alert(1)' };
      const box = document.createElement('div');
      box.innerHTML = v2MemberPane(bad);
      ok('no javascript: link on the member\'s page', ![...box.querySelectorAll('a')].some((x) => /^javascript:/i.test(x.getAttribute('href') || '')));
      eq('no chat-app link from it', agentChannelLinks(bad), []);
      eq('https passes, the rest does not', [httpsUrl('https://t.me/x'), httpsUrl('javascript:alert(1)'), httpsUrl('data:text/html,x'), httpsUrl(undefined)], ['https://t.me/x', '', '', '']);
      // A malformed console address is no agent, not an exception.
      const prevHash = location.hash;
      history.replaceState(null, '', location.pathname + location.search + '#console=%E0');
      let threw = null;
      try { consoleFromHash(); } catch (e) { threw = e; }
      history.replaceState(null, '', location.pathname + location.search + prevHash);
      ok('#console=%E0 does not throw: ' + threw, !threw);
    },
    rebuildAsks: async () => {
      rebuildReply('a1');
      const before = calls('POST', /\/rebuild$/).length;
      window.__confirmAnswer = false;
      await rebuild('a1');
      ok('refused: nothing sent', calls('POST', /\/rebuild$/).length === before);
      ok('it asked', window.__confirms.at(-1).includes('rebuilds "Homework Helper" now'));
      window.__confirmAnswer = true;
      await rebuild('a1');
      ok('agreed: sent', calls('POST', /\/rebuild$/).length === before + 1);
    },
    slackSetup: async () => {
      // The Slack sheet: the Open Slack link carries the manifest, and one paste fills both token boxes.
      window.__override['/v1/channels/connectors'] = [{ kind: 'slack', label: 'Slack', fields: [
        { key: 'botToken', label: 'Bot token', pattern: '^made-up-bot-[A-Za-z0-9-]{20,}$', help: 'made-up-bot-' },
        { key: 'appToken', label: 'App-level token', pattern: '^made-up-app-[A-Za-z0-9-]{20,}$', help: 'made-up-app-' } ] }];
      slackManifestReply('Homework Helper');
      chanFields = undefined; // the sheet caches the connectors; make it ask again
      await openChanSetup('a1', 'slack');
      await until(() => chanDlg.open);
      const link = await until(() => { const l = document.getElementById('chanSlackNew'); return l && l.href.includes('manifest_json=') ? l : null; });
      const manifest = JSON.parse(new URL(link.href).searchParams.get('manifest_json'));
      eq('the manifest in the link names this agent', manifest.display_information.name, 'Homework Helper');
      ok('the manifest enables socket mode', manifest.settings.socket_mode_enabled);
      const paste = document.getElementById('chanPaste'); ok('a paste box', !!paste);
      const fakeBot = 'made-up-bot-invented-Example-1234', fakeApp = 'made-up-app-invented-Example-5678';
      paste.value = 'Bot User OAuth Token ' + fakeBot + ' copied'; paste.dispatchEvent(new Event('input', { bubbles: true }));
      eq('the bot token box filled', document.getElementById('chanF-botToken').value, fakeBot);
      ok('it says what is still missing', document.getElementById('chanErr').textContent.includes('app-level token'));
      paste.value += ' ' + fakeApp; paste.dispatchEvent(new Event('input', { bubbles: true }));
      eq('the app token box filled', document.getElementById('chanF-appToken').value, fakeApp);
      ok('nothing missing now', document.getElementById('chanErr').textContent === '');
      const botBox = document.getElementById('chanF-botToken'), appBox = document.getElementById('chanF-appToken');
      botBox.dataset.pattern = '^.+$';
      appBox.dataset.pattern = '^(a+)+$';
      paste.value = 'aaa'; paste.dispatchEvent(new Event('input', { bubbles: true }));
      eq('unsupported patterns preserve both existing values', [botBox.value, appBox.value], [fakeBot, fakeApp]);
      eq('both unsupported fields are named', document.getElementById('chanErr').textContent, 'Still missing the bot token (xoxb-) and the app-level token (xapp-).');
      botBox.dataset.pattern = appBox.dataset.pattern = '^p[a-z]+$';
      paste.value = 'please copy both tokens'; paste.dispatchEvent(new Event('input', { bubbles: true }));
      eq('pasting prose preserves both existing values', [botBox.value, appBox.value], [fakeBot, fakeApp]);
      eq('prose leaves both fields missing', document.getElementById('chanErr').textContent, 'Still missing the bot token (xoxb-) and the app-level token (xapp-).');
      chanDlg.close(); v2Close();
    },
    // Two quick opens of the channel sheet (B055): the first agent's fetch comes
    // back last. The sheet must show the second agent, the one Connect sends to.
    chanSetupOverlap: async () => {
      const [first, second] = agents.filter((x) => x.name);
      ok('two agents to open it for', !!first && !!second);
      window.__override['/v1/channels/connectors'] = [{ kind: 'discord', label: 'Discord', fields: [
        { key: 'botToken', label: 'Bot token', pattern: '^.{20,}$', help: 'token' } ] }];
      window.__override['/v1/discord-bots'] = { bots: [] };
      chanFields = undefined;
      const realFetch = window.__reply;
      let release; const held = window.__heldReply((r) => { release = r; });
      let holdNext = true;
      window.__intercept('GET /v1/discord-bots', async (input, init) => {
        if (holdNext) { holdNext = false; await held; }
        return realFetch(input, init);
      });
      try {
        const slow = openChanSetup(first.id, 'discord');
        await until(() => !holdNext); // the first open is waiting on its parked-bot list
        await openChanSetup(second.id, 'discord');
        await until(() => chanDlg.open);
        release(); await slow; await sleep(50);
        ok('Connect goes to the second agent', chanFor === second.id);
        ok('the title names it: ' + $('chanTitle').textContent, $('chanTitle').textContent.includes(second.name));
        ok('and the steps name it, not the first', $('chanBody').textContent.includes(second.name) && !$('chanBody').textContent.includes(first.name));
      } finally {
        window.__reply = realFetch;
        release?.();
        delete window.__override['/v1/discord-bots'];
        chanFields = undefined;
        if (chanDlg.open) chanDlg.close();
      }
    },
    machineDefaults: async () => {
      patchReply('a1');
      window.__override['/v1/machine-defaults'] = { defaults: [
        { key: 'sleepAfter', label: 'Put idle agents to sleep after', help: 'h', applies: 'now', fallback: 'off', value: '36h', set: true },
        { key: 'filesSlack', label: 'Files an agent may send or receive on Slack', help: 'h', applies: 'now', fallback: '100', value: '100', set: false } ] };
      await openAiDlg('hosts');
      const input = await until(() => document.getElementById('md-filesSlack'));
      ok('the defaults box shows', !document.getElementById('machineDefaults').hidden);
      const saved = { ...window.__override['/v1/machine-defaults'].defaults[1], value: '25', set: true };
      window.__answer['PUT /v1/machine-defaults'] = [{ body: { default: saved, applied: 1 } }];
      input.value = '25';
      input.parentElement.querySelector('button').click();
      const put = await until(() => calls('PUT', /\/v1\/machine-defaults$/)[0]);
      eq('the save', put.body, { key: 'filesSlack', value: '25' });
      aiDlg.close();
      // The agent's own policy on its Advanced tab.
      openV2Agent('a1', 'advanced');
      const files = await until(() => document.getElementById('v2FilesCap'));
      files.value = '10'; files.dispatchEvent(new Event('change', { bubbles: true }));
      const patch = await until(() => calls('PATCH', /\/v1\/agents\/a1$/).find((c) => c.body && 'filesMaxMb' in c.body));
      eq('the agent file cap', patch.body, { filesMaxMb: 10 });
      const sleep = document.getElementById('v2Sleep');
      sleep.value = 'never'; sleep.dispatchEvent(new Event('change', { bubbles: true }));
      const p2 = await until(() => calls('PATCH', /\/v1\/agents\/a1$/).find((c) => c.body && 'hibernate' in c.body));
      eq('stay awake', p2.body, { hibernate: 'never' });
      v2Close();
    },
    revertSnapshot: async () => {
      window.__override['/v1/agents/a1/snapshots'] = [{ id: 's1', label: 'before the edit', createdAt: new Date().toISOString(), files: ['SOUL.md', 'AGENTS.md', 'MEMORY.md'], reason: 'manual' }];
      window.__answer = { 'POST /v1/agents/a1/snapshots/s1/restore': [
        { status: 409, body: { error: 'Its current files could not be snapshotted first, so the restore would not be undoable — nothing was changed.' } },
        { status: 200, body: { restored: ['SOUL.md', 'AGENTS.md', 'MEMORY.md'] } } ] };
      // On its sheet's Personality tab, where the restore points are: its refusal is said under them (forAgent).
      openV2Agent('a1', 'personality');
      await until(() => v2AgentId === 'a1' && sheetSession?.id === 'a1' && $('v2Pane').querySelector('#snapList'));
      await loadSnapshots(); // the list with the restore point above, whatever was open before
      const btn = await until(() => [...$('v2Pane').querySelectorAll('#snapList button')].find((b) => b.textContent === 'Revert'));
      const asked = window.__confirms.length;
      btn.click();
      await until(() => document.getElementById('editErr').textContent.includes('nothing was changed'));
      ok('it asked first, and says MEMORY goes back too', window.__confirms.length === asked + 1 && /MEMORY/.test(window.__confirms.at(-1)));
      ok('the same restore point can be retried after a definite refusal', btn.isConnected && !$('editSaveBtn').disabled);
      btn.click();
      await until(() => document.getElementById('toastBox').textContent.includes('Reverted SOUL.md'));
      eq('two restore calls', calls('POST', /\/snapshots\/s1\/restore$/).length, 2);
      window.__answer = {}; delete window.__override['/v1/agents/a1/snapshots'];
      v2Close();
    },
    downloadRefused: async () => {
      openV2Agent('a1', 'advanced');
      window.__answer = { 'GET /v1/agents/a1/backup': [{ status: 409, body: { error: 'Another operation is already running on this agent.' } }] };
      await downloadWithChoice('a1', 'Homework Helper');
      await until(() => document.getElementById('toastBox').textContent.includes('Another operation'));
      ok('the app is still here', !!document.getElementById('v2groups'));
      v2Close(); window.__answer = {};
    },
    moveToRunner: async () => {
      const before = hosts;
      hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }, { id: 'h2', name: 'Laptop', kind: 'docker' }];
      window.__promptAnswer = '1';
      const missing = '"Homework Helper" is pinned to the image hatchabot-runtime:derived-x, which Laptop does not have, and it couldn\'t be rebuilt there (the base is not on that machine). Move it on that runner\'s default image instead — its extra packages will be missing there.';
      window.__answer = { 'POST /v1/agents/a1/move-host': [
        { status: 409, body: { error: missing, code: 'pinned_image_missing', image: 'hatchabot-runtime:derived-x' } },
        { status: 200, body: { ok: true } } ] };
      await moveHostAgent('a1', 'Homework Helper');
      const posts = calls('POST', /\/v1\/agents\/a1\/move-host$/);
      eq('first the plain move, then on the runner\'s default image', posts.map((c) => c.body), [{ hostId: 'h2' }, { hostId: 'h2', dropPin: true }]);
      eq('it asked about the pin, in the server\'s words', window.__confirms.at(-1), missing + '\n\nMove "Homework Helper" on Laptop\'s default image now?');
      // HB-1325 review: one there of that name, built another way, is not one it "does not have".
      const differs = '"Homework Helper" is pinned to the image hatchabot-runtime:2026.9.8-plus-jq, and Laptop has a different image of that name (the one there runs OpenClaw 2026.9.6, not 2026.9.8), which is left as it is. Move it on that runner\'s default image instead — its extra packages will be missing there.';
      window.__answer = { 'POST /v1/agents/a1/move-host': [
        { status: 409, body: { error: differs, code: 'pinned_image_missing', image: 'hatchabot-runtime:2026.9.8-plus-jq' } },
        { status: 200, body: { ok: true } } ] };
      await moveHostAgent('a1', 'Homework Helper');
      const said = window.__confirms.at(-1);
      ok('a different image there is said as the server says it, never "does not have"', said.startsWith(differs) && !said.includes('does not have'));
      hosts = before; window.__promptAnswer = null; window.__answer = {};
    },
    imageNamesOnARegistryPort: async () => {
      // HB-1357 review: a repository on a registry with a port shows its tags, never "5000/hatchabot-runtime:…".
      const R = 'registry.example:5000/hatchabot-runtime';
      eq('the tag after the repository', [imageTagOf(R + ':2026.9.8'), imageTagOf('hatchabot-runtime:latest'), imageTagOf(R), imageTagOf('hatchabot-runtime')],
        ['2026.9.8', 'latest', R, 'hatchabot-runtime']);
      window.__override['/v1/runtime/images'] = { unpinned: [], defaultInfo: { openclawVersion: '2026.9.8', resolvesTo: [R + ':2026.9.8'] }, tags: [
        { tag: R + ':latest', exists: true, isDefault: true, openclawVersion: '2026.9.8', pinned: [], classes: [], blockers: [] },
        { tag: R + ':derived-media', exists: true, openclawVersion: '2026.9.8', derived: { status: 'READY', base: R + ':2026.9.8' }, pinned: [], classes: [], blockers: [] } ] };
      window.__override['/v1/images'] = { images: [{ name: 'media', tag: R + ':derived-media', status: 'READY', dockerfile: 'RUN true', base: R + ':2026.9.8', builtAt: '2026-10-01T00:00:00Z', pinnedBy: 0 }] };
      try {
        await openAiDlg('images');
        const list = await until(() => document.querySelector('#rtList tbody') && document.getElementById('rtList'));
        ok('the images list shows each tag, never the port', list.textContent.includes('latest') && list.textContent.includes('derived-media')
          && list.textContent.includes('FROM 2026.9.8') && list.textContent.includes('also tagged 2026.9.8') && !list.textContent.includes('5000/'));
        aiDlg.close();
        await openAiDlg('derived');
        const dv = await until(() => document.querySelector('#derivedList tbody') && document.getElementById('derivedList'));
        ok('the derived images list too', dv.textContent.includes('derived-media') && dv.textContent.includes('FROM 2026.9.8') && !dv.textContent.includes('5000/'));
      } finally {
        try { aiDlg.close(); } catch {}
        delete window.__override['/v1/runtime/images']; delete window.__override['/v1/images'];
      }
    },
    derivedImageNamesItsBasePackages: async () => {
      // HB-1327: the packages an import lays on the base before the lines are named on the image's row.
      window.__override['/v1/images'] = { images: [
        { name: 'media', tag: 'hatchabot-runtime:derived-media', status: 'READY', dockerfile: 'RUN true', basePackages: ['jq', 'g++'], base: 'hatchabot-runtime:2026.9.8', builtAt: '2026-10-01T00:00:00Z', pinnedBy: 1 },
        { name: 'plain', tag: 'hatchabot-runtime:derived-plain', status: 'READY', dockerfile: 'RUN true', basePackages: [], base: 'hatchabot-runtime:2026.9.8', builtAt: '2026-10-01T00:00:00Z', pinnedBy: 0 } ] };
      try {
        await openAiDlg('derived');
        const rows = await until(() => document.querySelectorAll('#derivedList tbody tr:not(.rt-under)').length === 2 && [...document.querySelectorAll('#derivedList tbody tr:not(.rt-under)')]);
        ok('the imported image names its base packages', rows[0].cells[2].textContent.includes('+ base packages: jq, g++'));
        ok('one without them says nothing of them', !rows[1].textContent.includes('base packages'));
      } finally {
        try { aiDlg.close(); } catch {}
        delete window.__override['/v1/images'];
      }
    },
    moveToAnotherHatchabot: async () => {
      window.__override['/v1/peers'] = [{ id: 'p1', name: 'Laptop Hatchabot', url: 'https://laptop.example' }];
      window.__promptAnswer = '1';
      window.__answer = { 'POST /v1/agents/a1/rehost': [{ status: 200, body: { movedTo: 'Laptop Hatchabot', sourceState: 'STOPPED' } }] };
      await rehostAgent('a1', 'Homework Helper');
      eq('the rehost call', calls('POST', /\/v1\/agents\/a1\/rehost$/)[0].body, { peerId: 'p1' });
      ok('it says where it went', document.getElementById('toastBox').textContent.includes('Moved to Laptop Hatchabot'));
      window.__promptAnswer = null; window.__answer = {}; delete window.__override['/v1/peers'];
    },
    // HB-0228: that server's ⭐ Default is another vendor's, and it has one of
    // the agent's own: the refusal offers it, and a yes moves onto it.
    moveOntoOfferedSource: async () => {
      window.__override['/v1/peers'] = [{ id: 'p1', name: 'Laptop Hatchabot', url: 'https://laptop.example' }];
      window.__promptAnswer = '1';
      const choice = { id: 'src-claude', name: 'Household Claude', vendor: 'anthropic', model: 'claude-sonnet-5' };
      window.__answer = { 'POST /v1/agents/a1/rehost': [
        { status: 400, body: { error: 'Laptop Hatchabot can\'t accept this agent: No matching AI source: it goes on the ⭐ Default source, not Household Claude.', code: 'source_choice', sourceChoice: choice } },
        { status: 200, body: { movedTo: 'Laptop Hatchabot', sourceState: 'STOPPED' } } ] };
      const before = calls('POST', /\/v1\/agents\/a1\/rehost$/).length;
      await rehostAgent('a1', 'Homework Helper');
      const posts = calls('POST', /\/v1\/agents\/a1\/rehost$/).slice(before);
      eq('first the plain move, then onto the offered source', posts.map((c) => c.body), [{ peerId: 'p1' }, { peerId: 'p1', aiProfileId: 'src-claude' }]);
      ok('it asked, naming the source', /Move "Homework Helper" onto Household Claude \(anthropic\/claude-sonnet-5\) on Laptop Hatchabot instead\?/.test(window.__confirms.at(-1)));
      ok('it says where it went', document.getElementById('toastBox').textContent.includes('Moved to Laptop Hatchabot'));
      // A no leaves it here, and asks nothing more.
      window.__answer = { 'POST /v1/agents/a1/rehost': [{ status: 400, body: { error: 'refused', code: 'source_choice', sourceChoice: choice } }] };
      const confirms = window.__confirms.length;
      window.__confirmAnswer = true;
      const realConfirm = window.confirm;
      let n = 0;
      window.confirm = (text) => { window.__confirms.push(text); return ++n === 1; };
      try { await rehostAgent('a1', 'Homework Helper'); } finally { window.confirm = realConfirm; }
      eq('no second move', calls('POST', /\/v1\/agents\/a1\/rehost$/).length, before + 3);
      eq('two questions: the move, then the source', window.__confirms.length, confirms + 2);
      ok('it says so', document.getElementById('toastBox').textContent.includes('Not moved'));
      window.__promptAnswer = null; window.__answer = {}; delete window.__override['/v1/peers'];
    },
    // v2.157.0: other servers and image building sit in Settings → Advanced, folded; runners stay on Hosts.
    imageHelpKeepsGuardedDialogs: async () => {
      const gatewayWas = openGateway, savedAgents = agents;
      let opened = 0;
      try {
        agents = [...agents, { id: 'fixture-manager', slug: 'fixture-manager', name: 'Hatchabot', ops: true, role: 'owner', state: 'RUNNING' }];
        openGateway = () => { opened++; };
        for (const dlg of [sfDlg, backupDlg, recoveryDlg]) {
          dlg.showModal();
          askMgmtForImage();
          ok('image help keeps ' + dlg.id + ' open', dlg.open);
          eq('no navigation while a guarded dialog is open', opened, 0);
          dlg.close();
        }
        aiDlg.showModal();
        $('sfTotpBox').hidden = true;
        askMgmtForImage();
        eq('ordinary image help still opens the manager', opened, 1);
      } finally {
        openGateway = gatewayWas; agents = savedAgents;
        for (const dlg of [sfDlg, backupDlg, recoveryDlg, aiDlg]) if (dlg.open) dlg.close();
      }
    },
    settingsAdvanced: async () => {
      scenarioReply('GET /v1/hosts/h9/ping', { reachable: true, serverVersion: '27.0', hasImage: true });
      scenarioReply('GET /v1/hosts/h9/install-image', { idle: true });
      const el = (id) => document.getElementById(id);
      // A closed <details> hides its content with content-visibility, which offsetParent does not see.
      const seen = (e) => (e.checkVisibility ? e.checkVisibility() : e.offsetParent !== null);
      const foldAll = async () => { for (const d of document.querySelectorAll('#paneAdvanced > details')) d.open = false; await sleep(60); try { localStorage.removeItem('hb-settings-adv'); } catch {} };
      await foldAll();
      await openAiDlg();
      const tabs = [...document.querySelectorAll('#v2SettingsTabs .tab')].map((b) => b.textContent);
      ok('Advanced is the last tab: ' + tabs.join(' | '), tabs.at(-1) === 'Advanced');
      ok('no Images tab any more', !tabs.includes('Images') && tabs.includes('Hosts'));
      const n0 = calls('GET', /\/v1\/runtime\/images$/).length;
      byText('#v2SettingsTabs .tab', 'Advanced').click();
      ok('the Advanced tab shows', !el('paneAdvanced').hidden);
      ok('its one line says who it is for', el('paneAdvanced').textContent.includes('For running several Hatchabot servers, and building your own runtime images. A household needs none of this.'));
      const parts = [...document.querySelectorAll('#paneAdvanced > details')];
      eq('its parts', parts.map((d) => d.querySelector('summary b').textContent), ['Other Hatchabot servers', 'Runtime images', 'Derived images']);
      ok('all folded by default', parts.every((d) => !d.open));
      ok('a folded part shows nothing', !seen(el('peerAddBtn')) && !seen(el('rtList')));
      await sleep(150);
      eq('a folded part loads nothing', calls('GET', /\/v1\/runtime\/images$/).length, n0);
      parts[1].querySelector('summary').click();
      await until(() => calls('GET', /\/v1\/runtime\/images$/).length > n0);
      ok('it opens', parts[1].open && seen(el('rtList')));
      ok('remembered in this browser', JSON.parse(localStorage.getItem('hb-settings-adv') || '[]').includes('runtime'));
      aiDlg.close();
      await openAiDlg('advanced');
      ok('still open next time, the others still shut', el('advPart-runtime').open && !el('advPart-servers').open && !el('advPart-derived').open);
      // Runners: where they were, outside Advanced, and the way to add a machine.
      byText('#v2SettingsTabs .tab', 'Hosts').click();
      ok('runners are on Hosts, outside Advanced', !el('paneHosts').hidden && !el('paneAdvanced').contains(el('paneHosts')) && seen(el('hostAddBtn')));
      ok('Hosts says a runner is the way to add a machine', el('paneHosts').textContent.includes('that is the way to add a machine'));
      ok('other servers are not on Hosts', !seen(el('peerAddBtn')));
      // The same machine under another address is said where it is added (HB-0435).
      el('hostName').value = 'Studio again'; el('hostEndpoint').value = 'ssh://sam@studio-tail';
      window.__answer = { 'POST /v1/hosts': [{ status: 201, body: { id: 'h9', name: 'Studio again', reachable: true, serverVersion: '27.0', hasImage: true, warning: 'This is the same Docker as "Studio", under another address. Keep one of the two: agents belong on one row.' } }] };
      el('hostAddBtn').click();
      await until(() => document.getElementById('toastBox').textContent.includes('Runner "Studio again" added'));
      ok('a second row for one machine is said', document.getElementById('toastBox').textContent.includes('This is the same Docker as "Studio"'));
      window.__answer = {};
      await until(() => !el('rbSection').hidden);
      ok('automatic rebuilds sit on Hosts', el('paneHosts').contains(el('rbSection')) && seen(el('rbPolicy')));
      aiDlg.close();
      await foldAll();
    },
    advancedOldLinks: async () => {
      const el = (id) => document.getElementById(id);
      const foldAll = async () => { for (const d of document.querySelectorAll('#paneAdvanced > details')) d.open = false; await sleep(60); try { localStorage.removeItem('hb-settings-adv'); } catch {} };
      for (const [link, part] of [['servers', 'servers'], ['images', 'runtime'], ['runtime', 'runtime'], ['derived', 'derived']]) {
        await foldAll();
        await openAiDlg(link);
        ok(link + ' lands on Advanced', document.querySelector('#v2SettingsTabs .tab[aria-selected="true"]')?.textContent === 'Advanced');
        await until(() => el('advPart-' + part).open);
        ok(link + ' unfolds only ' + part, [...document.querySelectorAll('#paneAdvanced > details')].filter((d) => d.open).length === 1);
        aiDlg.close();
      }
      for (const link of ['hosts', 'machines']) {
        await openAiDlg(link);
        ok(link + ' lands on Hosts', document.querySelector('#v2SettingsTabs .tab[aria-selected="true"]')?.textContent === 'Hosts');
        aiDlg.close();
      }
      // The Hatchabot agent's image cards link to the old Images tab.
      await foldAll();
      mgmtCardPlace({ tool: 'build_image' }).go();
      await until(() => aiDlg.open && el('advPart-runtime').open);
      aiDlg.close();
      // Move to another Hatchabot with no server yet sends you to register one.
      await foldAll();
      window.__override['/v1/peers'] = [];
      await rehostAgent('a1', 'Homework Helper');
      await until(() => aiDlg.open && el('advPart-servers').open);
      ok('it says why', document.getElementById('toastBox').textContent.includes('Register the destination'));
      aiDlg.close(); delete window.__override['/v1/peers'];
      await foldAll();
    },
    advancedActions: async () => {
      window.__answer['POST /v1/peers'] = [{ status: 201, body: { id: 'p2', name: 'Test Server', url: 'https://server.example.org' } }];
      const el = (id) => document.getElementById(id);
      // Other servers: an empty field is said under the form (it went to the AI tab's hidden line), then the add.
      await openAiDlg('servers');
      await until(() => el('advPart-servers').open);
      el('peerName').value = 'Test Server'; el('peerUrl').value = ''; el('peerToken').value = '';
      el('peerAddBtn').click();
      ok('the missing field is said where you look', el('peerErr').textContent.includes('all needed') && el('peerErr').offsetParent !== null);
      el('peerUrl').value = 'https://server.example.org'; el('peerToken').value = 'made-up-pairing-code';
      el('peerAddBtn').click();
      const post = await until(() => calls('POST', /\/v1\/peers$/)[0]);
      eq('the add', post.body, { name: 'Test Server', url: 'https://server.example.org', token: 'made-up-pairing-code' });
      aiDlg.close();
      // Runtime images: Promote, from its new place.
      window.__override['/v1/runtime/images'] = { unpinned: [], defaultInfo: { openclawVersion: '2026.9.8' }, tags: [
        { tag: 'hatchabot-runtime:latest', exists: true, isDefault: true, openclawVersion: '2026.9.8', pinned: [], classes: [] },
        { tag: 'hatchabot-runtime:2026.9.9', exists: true, relation: 'newer', openclawVersion: '2026.9.9', pinned: [], classes: [] } ] };
      window.__answer = { 'POST /v1/runtime/images/promote': [{ status: 200, body: { promoted: 'hatchabot-runtime:2026.9.9', followers: [] } }] };
      await openAiDlg('images');
      await until(() => [...document.querySelectorAll('#rtList button')].find((b) => b.textContent.includes('Promote')));
      // "Used by" lists what blocks a delete; "nothing" is said only when Docker answered (HB-0380).
      rtData = { ...rtData, tags: [
        { tag: 'hatchabot-runtime:2026.7.1', exists: true, relation: 'older', pinned: [{ id: 'x1', name: 'Pantry', state: 'ARCHIVED', mine: true, runner: null }], classes: [],
          blockers: [{ kind: 'pin', name: 'Pantry', label: 'archived, pinned', fix: 'Restore it and discard its trial, or delete it.', mine: true }] },
        { tag: 'hatchabot-runtime:2026.7.2', exists: true, relation: 'older', pinned: [], classes: [],
          blockers: [{ kind: 'container', name: 'Cellar', label: 'archived, container on it', fix: 'Restore and rebuild it, which moves it off this image, or delete it.', mine: true }] },
        { tag: 'hatchabot-runtime:2026.7.3', exists: true, relation: 'older', pinned: [], classes: [], blockers: [] } ] };
      renderRuntimeList();
      const used = [...document.querySelectorAll('#rtList tbody tr:not(.rt-under)')].map((r) => r.cells[3].textContent);
      ok('an archived pin is named, with no ✕ and a way out', used[0].includes('Pantry · archived') && used[0].includes('Restore it and discard its trial') && !document.querySelector('#rtList tbody tr:not(.rt-under)').cells[3].querySelector('a'));
      ok("an archived agent's container is named, with a way out", used[1].includes('Cellar · archived, container on it') && used[1].includes('Restore and rebuild it'));
      ok('nothing holding it says nothing', used[2].trim() === 'nothing');
      rtData = { ...rtData, containersChecked: false }; renderRuntimeList();
      const unchecked = [...document.querySelectorAll('#rtList tbody tr:not(.rt-under)')].map((r) => r.cells[3].textContent);
      ok('Docker not answering is not "nothing"', unchecked[2].includes('Containers could not be checked') && !unchecked[2].includes('nothing'));
      await loadRuntimeImages();
      const promote = await until(() => [...document.querySelectorAll('#rtList button')].find((b) => b.textContent.includes('Promote')));
      promote.click();
      const pr = await until(() => calls('POST', /\/v1\/runtime\/images\/promote$/)[0]);
      eq('the promote', pr.body, { tag: 'hatchabot-runtime:2026.9.9' });
      aiDlg.close();
      // Derived images: delete one, from its new place.
      window.__override['/v1/images'] = { images: [{ name: 'media-tools', tag: 'hatchabot-runtime:derived-media-tools', status: 'READY',
        dockerfile: 'RUN apt-get install -y ffmpeg', base: 'hatchabot-runtime:latest', builtAt: '2026-10-01T00:00:00Z', pinnedBy: 0 }] };
      await openAiDlg('derived');
      const del = await until(() => [...document.querySelectorAll('#derivedList button')].find((b) => b.title === 'Delete this derived image'));
      window.__answer['DELETE /v1/images/media-tools'] = [{ body: { deleted: true } }];
      del.click();
      await until(() => calls('DELETE', /\/v1\/images\/media-tools$/)[0]);
      aiDlg.close();
      // Automatic rebuilds: on Hosts now, saving as before.
      window.__override['/v1/rebuild-policy'] = { policy: 'required-only', quietHours: '3-5' };
      window.__override['/v1/rebuild-concurrency'] = { atOnce: 6, max: 12 };
      await openAiDlg('hosts');
      const pol = await until(() => el('rbPolicy').offsetParent !== null && el('rbPolicy'));
      window.__answer['PUT /v1/rebuild-policy'] = [{ body: { policy: 'manual', maxAgeDays: 30 } }];
      pol.value = 'manual'; pol.dispatchEvent(new Event('change', { bubbles: true }));
      const put = await until(() => calls('PUT', /\/v1\/rebuild-policy$/)[0]);
      eq('the policy', put.body, { policy: 'manual' });
      aiDlg.close();
      window.__answer = {};
      for (const k of ['/v1/runtime/images', '/v1/images', '/v1/rebuild-policy', '/v1/rebuild-concurrency']) delete window.__override[k];
      for (const d of document.querySelectorAll('#paneAdvanced > details')) d.open = false;
      await sleep(60); try { localStorage.removeItem('hb-settings-adv'); } catch {}
    },
    sheetBetweenServers: async () => {
      openV2Agent('a1', 'advanced');
      const head = await until(() => document.getElementById('v2BetweenServers'));
      const machine = [...document.querySelectorAll('.v2row')].find((r) => r.querySelector('.v2k')?.textContent === 'Machine');
      ok('the Machine row is there', !!machine);
      ok('the Machine row no longer holds it', ![...machine.querySelectorAll('button')].some((b) => b.textContent.includes('another Hatchabot')));
      ok('it sits below the Machine row', !!(machine.compareDocumentPosition(head) & Node.DOCUMENT_POSITION_FOLLOWING));
      eq('its heading', head.textContent, 'Between servers');
      const rowEl = head.nextElementSibling;
      ok('with a short note', rowEl.textContent.includes('second Hatchabot server with its own dashboard'));
      const btn = [...rowEl.querySelectorAll('button')].find((b) => b.textContent === 'Move to another Hatchabot');
      ok('the button', !!btn);
      window.__override['/v1/peers'] = [{ id: 'p1', name: 'Test Server', url: 'https://server.example.org' }];
      window.__promptAnswer = '1';
      window.__answer = { 'POST /v1/agents/a1/rehost': [{ status: 200, body: { movedTo: 'Test Server', sourceState: 'STOPPED' } }] };
      const before = calls('POST', /\/v1\/agents\/a1\/rehost$/).length;
      btn.click();
      await until(() => calls('POST', /\/v1\/agents\/a1\/rehost$/).length > before);
      eq('the same rehost call', calls('POST', /\/v1\/agents\/a1\/rehost$/).at(-1).body, { peerId: 'p1' });
      window.__promptAnswer = null; window.__answer = {}; delete window.__override['/v1/peers'];
      v2Close();
    },
    backupRestore: async () => {
      window.__override['/v1/backups'] = { dir: '/backups', keepDays: 7, run: { status: 'idle' }, backups: [
        { date: '2026-09-26', sizeBytes: 1024, hasDb: true, hasKey: true, volumes: [{ name: 'Homework Helper', agentId: 'a1', sizeBytes: 1024 }] }] };
      await openAiDlg('backups');
      const restore = await until(() => [...document.querySelectorAll('#bkList button')].find((b) => b.textContent === 'Restore'));
      window.__promptAnswer = 'Homework';           // the wrong name: nothing happens
      restore.click();
      await until(() => document.getElementById('toastBox').textContent.includes('did not match'));
      eq('no restore on a wrong name', calls('POST', /\/v1\/backups\/restore$/).length, 0);
      window.__promptAnswer = 'Homework Helper';
      window.__answer = { 'POST /v1/backups/restore': [{ status: 200, body: { date: '2026-09-26', running: false, undone: ["That night's copy still let Sam in; they stay removed."] } }] };
      restore.click();
      const post = await until(() => calls('POST', /\/v1\/backups\/restore$/)[0]);
      eq('the restore', post.body, { agentId: 'a1', date: '2026-09-26' });
      await until(() => document.getElementById('toastBox').textContent.includes('Restored'));
      ok('no "restarting" when it is not running', !document.getElementById('toastBox').textContent.includes('restarting'));
      ok('it says what the restore undid', document.getElementById('toastBox').textContent.includes('still let Sam in; they stay removed'));
      aiDlg.close(); window.__promptAnswer = null; window.__answer = {}; delete window.__override['/v1/backups'];
    },
    // A partial set, an agent the set does not cover, and a left-out orphan are said, not shown green (review, 2026-09-29).
    backupIncomplete: async () => {
      window.__override['/v1/backups'] = { dir: '/backups', keepDays: 7, run: { status: 'idle' },
        missing: [{ agentId: 'a9', name: 'Reading List', host: 'Laptop runner' }],
        backups: [{ date: '2026-09-28', sizeBytes: 1024, hasDb: true, hasKey: true, complete: false, failedVolumes: ['hatchabot-kitchen-vol'],
          orphans: ['agentclaw-old-vol'], volumes: [{ name: 'Homework Helper', agentId: 'a1', sizeBytes: 1024 }] }] };
      await openAiDlg('backups');
      const list = await until(() => { const t = document.getElementById('bkList').textContent; return t.includes('2026-09-28') ? t : null; });
      ok('the set is marked incomplete, with its failure count', list.includes('incomplete (1 agent failed)'));
      ok('the uncovered agent is named with its machine', list.includes('Not in the newest backup: Reading List (Laptop runner)'));
      ok('the orphan volume is named as left out', list.includes('Left out: agentclaw-old-vol'));
      aiDlg.close(); delete window.__override['/v1/backups'];
    },
    // A set made by another install or under an earlier key: labelled, no Delete, and a restore says why and asks (review of HB-0540).
    backupOtherKey: async () => {
      window.__override['/v1/backups'] = { dir: '/backups', keepDays: 7, run: { status: 'idle' }, backups: [
        { date: '2026-09-25', sizeBytes: 1024, hasDb: true, hasKey: true, foreign: true, volumes: [{ name: 'Homework Helper', agentId: 'a1', sizeBytes: 1024 }] }] };
      await openAiDlg('backups');
      const list = await until(() => { const t = document.getElementById('bkList').textContent; return t.includes('2026-09-25') ? t : null; });
      ok('it is labelled', list.includes('Made by another install, or under an earlier key'));
      ok('no Delete set on it', ![...document.querySelectorAll('#bkList button')].some((b) => b.textContent === 'Delete set'));
      const restore = [...document.querySelectorAll('#bkList button')].find((b) => b.textContent === 'Restore');
      const why = 'The 2026-09-25 backup was made by another install, or under an earlier key. Confirm to go ahead.';
      window.__promptAnswer = 'Homework Helper';
      window.__answer = { 'POST /v1/backups/restore': [{ status: 400, body: { error: why, code: 'other_key' } }, { status: 200, body: { date: '2026-09-25', running: false } }] };
      const before = calls('POST', /\/v1\/backups\/restore$/).length;
      restore.click();
      await until(() => calls('POST', /\/v1\/backups\/restore$/).length === before + 2);
      eq('it said why and asked', window.__confirms.at(-1), why + '\n\nRestore “Homework Helper” from it anyway?');
      eq('then the restore, on the yes', calls('POST', /\/v1\/backups\/restore$/).at(-1).body, { agentId: 'a1', date: '2026-09-25', otherKey: true });
      await until(() => document.getElementById('toastBox').textContent.includes('Restored'));
      aiDlg.close(); window.__promptAnswer = null; window.__answer = {}; delete window.__override['/v1/backups'];
    },
    hostsDrain: async () => {
      window.__override['/v1/hosts'] = [{ id: 'h1', name: 'This machine', hostname: 'home', kind: 'local', online: true, status: 'online', agentCount: 13 },
        { id: 'h2', name: 'Laptop', kind: 'docker', settings: { dockerHost: 'ssh://laptop' }, online: true, status: 'online', agentCount: 2 }];
      window.__answer = { 'POST /v1/hosts/h2/drain': [{ status: 200, body: { stopped: 2, skipped: [] } }] };
      await openAiDlg('hosts');
      const drain = await until(() => [...document.querySelectorAll('#hostList button')].find((b) => b.textContent === 'Drain'));
      drain.click();
      await until(() => calls('POST', /\/v1\/hosts\/h2\/drain$/)[0]);
      ok('it asked first', /Drain "Laptop"/.test(window.__confirms.at(-1)));
      await until(() => document.getElementById('toastBox').textContent.includes('Stopped 2 agents'));
      aiDlg.close(); window.__answer = {}; delete window.__override['/v1/hosts'];
    },
    proposalCards: async () => {
      window.__override['/v1/proposals'] = { pending: [
        { confirmId: 'c1', summary: '🔌 Switch "Homework Helper" to the AI source "Key" — it applies at its next rebuild.', risk: 'careful', source: 'agent', note: 'cheaper for homework' },
        { confirmId: 'c2', summary: '📸 Snapshot "Piano Practice"', risk: 'routine' } ], recent: [] };
      window.__answer = { 'POST /v1/proposals/c1/confirm': [{ status: 200, body: { text: '✅ Done.' } }], 'POST /v1/proposals/c2/cancel': [{ status: 200, body: { text: 'Cancelled.' } }] };
      v2PropSig = '';
      await loadProposals();
      const cards = await until(() => { const l = [...document.querySelectorAll('#v2PropList > div')]; return l.length === 2 ? l : null; });
      ok('the section shows', !document.getElementById('v2Proposals').hidden);
      ok('a careful change says so, and who prepared it', cards[0].textContent.includes('Read carefully') && cards[0].textContent.includes('Prepared by your Hatchabot agent'));
      ok('its reason is marked as its words', cards[0].textContent.includes('Its reason: “cheaper for homework”'));
      [...cards[0].querySelectorAll('button')].find((b) => b.textContent.includes('Confirm')).click();
      await until(() => cards[0].textContent.includes('✅ Done.'));
      [...cards[1].querySelectorAll('button')].find((b) => b.textContent.includes('Cancel')).click();
      await until(() => cards[1].textContent.includes('Cancelled.'));
      eq('confirm and cancel sent', [calls('POST', /\/c1\/confirm$/).length, calls('POST', /\/c2\/cancel$/).length], [1, 1]);
      window.__answer = {}; delete window.__override['/v1/proposals'];
    },
    interruptedCards: async () => {
      // HB-1053: a confirmed change a restart cut off says so, with File it
      // again (a new card with the same change, for you to confirm) beside
      // Dismiss; a change that failed has Dismiss only. Nothing is confirmed by itself.
      const at = Date.now() - 60_000;
      const cut = { confirmId: 'i1', summary: '📸 Snapshot "Piano Practice"', status: 'confirmed', resolvedAtMs: at, interrupted: true, refiled: false,
        outcome: '⚠ Interrupted — 📸 Snapshot "Piano Practice": Hatchabot restarted while it was carrying this out, so it may not have happened, or only in part. Check, and if it is not done, File it again.' };
      const failed = { confirmId: 'f1', summary: '💾 Back up every agent', status: 'confirmed', resolvedAtMs: at, outcome: '⚠ Failed — 💾 Back up every agent: the backups folder is full' };
      const first = at - 5 * 60_000;
      const after = { pending: [{ confirmId: 'c9', summary: '📸 Snapshot "Piano Practice"', risk: 'routine', source: 'agent', firstFiledAtMs: first }], recent: [{ ...cut, refiled: true }, failed] };
      window.__override['/v1/proposals'] = { pending: [], recent: [cut, failed] };
      window.__answer = { 'POST /v1/proposals/i1/again': [{ status: 200, body: { confirmId: 'c9', summary: '📸 Snapshot "Piano Practice"', where: 'alerts' } }] };
      v2PropSig = '';
      await loadProposals();
      const cards = await until(() => { const l = [...document.querySelectorAll('#v2PropList > div')]; return l.length === 2 ? l : null; });
      ok('the section shows', !document.getElementById('v2Proposals').hidden);
      ok('the interrupted card says so', cards[0].textContent.startsWith('⚠ Interrupted — 📸 Snapshot "Piano Practice"'));
      const buttons = (c) => [...c.querySelectorAll('button')].map((b) => b.textContent);
      eq('it offers File it again beside Dismiss', buttons(cards[0]), ['File it again', 'Dismiss']);
      eq('a change that failed offers Dismiss only', buttons(cards[1]), ['Dismiss']);
      [...cards[0].querySelectorAll('button')].find((b) => b.textContent === 'File it again').click();
      await until(() => calls('POST', /\/v1\/proposals\/i1\/again$/)[0]);
      await until(() => document.getElementById('toastBox').textContent.includes('Filed again: its card is under Alerts. Confirm it there once you are sure it did not happen.'));
      // The list is read again at once: the interrupted card is put away (the server's answer is the stub's here).
      await until(() => document.querySelectorAll('#v2PropList > div').length === 1);
      ok('the interrupted one is put away', !document.getElementById('v2PropList').textContent.includes('⚠ Interrupted'));
      // As the server lists it now: the new card, waiting for Confirm.
      window.__override['/v1/proposals'] = after;
      await loadProposals();
      const now = await until(() => { const l = [...document.querySelectorAll('#v2PropList > div')]; return l.length === 2 && buttons(l[0]).some((b) => b.includes('Confirm')) ? l : null; });
      ok('the new card waits for Confirm', now[0].textContent.includes('📸 Snapshot "Piano Practice"'));
      // What it says is its first filing's (review of HB-1053).
      eq('it says it was filed again, and as of when', now[0].querySelector('.prop-refiled')?.textContent,
        'Filed again after a restart: first filed ' + new Date(first).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ', so what it says is as of then.');
      ok('and the interrupted one stays put away', !document.getElementById('v2PropList').textContent.includes('⚠ Interrupted'));
      eq('filed once, and nothing confirmed by itself', [calls('POST', /\/i1\/again$/).length, calls('POST', /\/(i1|c9)\/confirm$/).length], [1, 0]);
      // A model card filed again is a Usage → Recommended item, not a card under Alerts, and the toast says so.
      const model = { ...cut, confirmId: 'i2', summary: '🧠 Switch "Piano Practice" to claude-haiku-4-5', outcome: '⚠ Interrupted — 🧠 Switch "Piano Practice" to claude-haiku-4-5: Hatchabot restarted while it was carrying this out, so it may not have happened, or only in part. Check, and if it is not done, File it again.' };
      window.__override['/v1/proposals'] = { pending: [], recent: [model] };
      window.__answer = { 'POST /v1/proposals/i2/again': [{ status: 200, body: { confirmId: 'c10', summary: model.summary, where: 'recommended' } }] };
      v2PropSig = '';
      await loadProposals();
      const m = await until(() => [...document.querySelectorAll('#v2PropList > div')].find((c) => c.textContent.includes('claude-haiku-4-5')));
      [...m.querySelectorAll('button')].find((b) => b.textContent === 'File it again').click();
      await until(() => document.getElementById('toastBox').textContent.includes('Filed again: its card is under Usage → Recommended. Confirm it there once you are sure it did not happen.'));
      // Filed again elsewhere (another tab, the phone): the next read takes File it again away, though no card came or went.
      const elsewhere = { ...cut, confirmId: 'i3' };
      window.__override['/v1/proposals'] = { pending: [], recent: [elsewhere] };
      v2PropSig = '';
      await loadProposals();
      await until(() => [...document.querySelectorAll('#v2PropList > div')].find((c) => buttons(c).includes('File it again')));
      window.__override['/v1/proposals'] = { pending: [], recent: [{ ...elsewhere, refiled: true }] };
      await loadProposals();
      const gone = await until(() => { const l = [...document.querySelectorAll('#v2PropList > div')]; return l.length === 1 && !buttons(l[0]).includes('File it again') ? l : null; });
      eq('filed again elsewhere: Dismiss only', buttons(gone[0]), ['Dismiss']);
      window.__answer = {}; delete window.__override['/v1/proposals'];
    },
    modelCards: async () => {
      // Right-size step 2: a set_model card carries the scorecard's evidence and a
      // downgrade's risks; the quality guard's switch-back card says who made it.
      window.__override['/v1/proposals'] = { pending: [
        { confirmId: 'm1', tool: 'set_model', agentId: 'a1', risk: 'disruptive', source: 'agent', note: 'mostly short answers',
          summary: 'Set "Homework Helper" model: claude-sonnet-5 → claude-haiku-4-5 (a smaller or cheaper model)\nEvidence (6 days, now claude-sonnet-5): 4 turns …\n⚠ Thin evidence: 4 turns on claude-sonnet-5 in 6 days.',
          check: { downgrade: true, evidence: 'Evidence (6 days, now claude-sonnet-5): 4 turns (0.7/day), 3.5 tools per turn, tools in 75% of turns, context ~12K per call, no errors; ≈ $4.10 a month → ≈ $2.05 on claude-haiku-4-5 at API prices.',
            warnings: ['Thin evidence: 4 turns on claude-sonnet-5 in 6 days.', 'Heavy tool use: 3.5 tools per turn, tools in 75% of turns. Smaller models make more malformed or wrong tool calls.'] } },
        { confirmId: 'g1', tool: 'set_model', agentId: 'a2', risk: 'disruptive', source: 'guard',
          summary: '↩ Switch "Piano Practice" back to claude-sonnet-5\nHatchabot\'s quality guard: since "Piano Practice" moved from claude-sonnet-5 to claude-haiku-4-5 …\nBefore (claude-sonnet-5, 30 days): 120 turns, failed 0%\nAfter (claude-haiku-4-5, 7 days): 30 turns, failed 13.3%\nWorse: failed turns 0% → 13.3% of turns (4 on claude-haiku-4-5).' } ], recent: [] };
      window.__answer = { 'POST /v1/proposals/g1/confirm': [{ status: 200, body: { text: '✅ Switched back.' } }] };
      // v2.158.0: cost and model cards come marked recommended — they are Usage → Recommended items, not cards in the home list.
      const marked = window.__override['/v1/proposals'];
      marked.pending = marked.pending.map((p) => ({ ...p, recommended: true }));
      v2PropSig = '';
      await loadProposals();
      eq('no cost or model card in the home list', document.querySelectorAll('#v2PropList > div').length, 0);
      ok('and no section for them alone', document.getElementById('v2Proposals').hidden);
      // The card itself still renders where every card shows (the Hatchabot agent's console).
      const holder = document.createElement('div');
      document.body.appendChild(holder);
      for (const p of marked.pending) mgmtProposalCard(p, holder);
      const cards = [...holder.children];
      ok('the headline is the first line only', cards[0].firstElementChild.nextElementSibling.textContent.startsWith('Set "Homework Helper" model: claude-sonnet-5 → claude-haiku-4-5') && !cards[0].textContent.includes('4 turns …'));
      ok('the evidence is on the card', cards[0].querySelector('.prop-evidence')?.textContent.includes('3.5 tools per turn'));
      eq('each risk is marked', [...cards[0].querySelectorAll('.prop-risks > div')].map((d) => d.textContent.slice(0, 16)), ['⚠ Thin evidence:', '⚠ Heavy tool use']);
      ok('the guard card says who prepared it', cards[1].textContent.includes("Prepared by Hatchabot's quality guard") && cards[1].textContent.includes('Before (claude-sonnet-5'));
      ok('a card without a check shows its whole text', cards[1].textContent.includes('Worse: failed turns'));
      [...cards[1].querySelectorAll('button')].find((b) => b.textContent.includes('Confirm')).click();
      await until(() => cards[1].textContent.includes('✅ Switched back.'));
      eq('confirm sent', calls('POST', /\/g1\/confirm$/).length, 1);
      holder.remove();
      window.__answer = {}; delete window.__override['/v1/proposals'];
    },
    headerDoors: async () => {
      await openAiDlg(); ok('Settings opens', aiDlg.open); aiDlg.close();
      document.querySelector('#v2Header .v2hubactions button[aria-label="Usage"]').click();
      await until(() => fleetUsageDlg.open); ok('Usage opens its own panel', fleetUsageDlg.open); fleetUsageDlg.close();
      document.querySelector('#v2Header .v2hubactions button[aria-label="Resources"]').click();
      await until(() => fleetResDlg.open); ok('Resources opens its own panel', fleetResDlg.open); fleetResDlg.close();
      ok('no Status panel any more', typeof openFleet === 'undefined' && !document.getElementById('v2FleetDlg'));
      ok('Rebuild all sits in Bulk actions', !!byText('#fleetActionsDlg button', 'Rebuild all'));
      ok('memory search for every agent sits in Settings → Hosts', !!document.querySelector('#embedBox #embedFleetRow'));
      document.getElementById('fabBtn').click(); ok('New opens the create dialog', createDlg.open); createDlg.close();
      document.querySelector('#v2Header .v2hubactions button[aria-label="Settings"]').click();
      await until(() => aiDlg.open); aiDlg.close();
    },
    editorSaveGuard: async () => {
      // A file that will not load leaves nothing to save: an empty editor's Save used to write over MEMORY.md (night review).
      window.__answer = { 'GET /v1/agents/a1/files/MEMORY.md': [{ status: 413, body: { error: 'MEMORY.md is too large to edit here' } }] };
      openV2Agent('a1', 'personality');
      document.getElementById('editFile').value = 'MEMORY.md';
      await loadEditFile();
      ok('Save is off after a failed load', document.getElementById('editSaveBtn').disabled);
      document.getElementById('editContent').value = 'one new line';
      const puts = calls('PUT', /\/files\//).length;
      await saveEditFile();
      eq('nothing written', calls('PUT', /\/files\//).length, puts);
      window.__answer = { 'GET /v1/agents/a1/files/SOUL.md': [{ status: 200, body: { content: 'You are helpful.' } }] };
      document.getElementById('editFile').value = 'SOUL.md';
      await loadEditFile();
      ok('Save is on once the file loaded', !document.getElementById('editSaveBtn').disabled);
      eq('the loaded text', document.getElementById('editContent').value, 'You are helpful.');
      window.__answer = {};
    },
    bulkRebuildSkipsStopped: async () => {
      rebuildReply('a1');
      // "Stopped agents are skipped": a rebuild ends RUNNING, so the bulk Rebuild must leave a stopped one alone.
      const tax = agents.find((a) => a.name === 'Tax Filing');
      ok('a stopped agent in the stub', tax && tax.state === 'STOPPED');
      await openFleetActions();
      await until(() => document.querySelectorAll('.faCb').length);
      document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = cb.dataset.id === 'a1' || cb.dataset.id === tax.id; });
      document.getElementById('faAction').value = 'rebuild'; faRenderAction();
      window.__confirmAnswer = true;
      await faApply();
      await until(() => !document.getElementById('faApplyBtn').disabled);
      ok('the running one rebuilt', calls('POST', /\/v1\/agents\/a1\/rebuild$/).length >= 1);
      eq('the stopped one, already current, left alone', calls('POST', new RegExp('/v1/agents/' + tax.id + '/rebuild$')).length, 0);
      fleetActionsDlg.close();
      // On an older image (fourth review): marked for its next start, as Rebuild all does, and said so.
      const list = await (await fetch('/v1/agents')).json();
      try {
        window.__override['/v1/agents'] = list.map((a) => a.id === tax.id ? { ...a, updateAvailable: true, rebuild: { level: 'recommended', reasons: ['a newer runtime image is ready'] } } : a);
        await refresh(false);
        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = cb.dataset.id === tax.id; });
        document.getElementById('faAction').value = 'rebuild'; faRenderAction();
        window.__answer = { ['POST /v1/agents/' + tax.id + '/rebuild']: [{ status: 202, body: { rebuilding: false, atNextStart: true } }] };
        await faApply();
        await until(() => !document.getElementById('faApplyBtn').disabled);
        eq('behind: marked, with stoppedWaits', calls('POST', new RegExp('/v1/agents/' + tax.id + '/rebuild$')).map((c) => c.body), [{ stoppedWaits: true }]);
        ok('and said: ' + $('faResults').textContent, $('faResults').textContent.includes('1 not running: rebuilt when it next starts') && !$('faResults').textContent.includes('skipped'));
        // Seventh review: by the page's own rule, as the Needs rebuild chip counts: peer changes waiting are a change a rebuild brings.
        fleetActionsDlg.close();
        window.__override['/v1/agents'] = list.map((a) => a.id === tax.id ? { ...a, rebuild: undefined, updateAvailable: false, peersPending: true } : a);
        await refresh(false);
        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = cb.dataset.id === tax.id; });
        document.getElementById('faAction').value = 'rebuild'; faRenderAction();
        const marks = calls('POST', new RegExp('/v1/agents/' + tax.id + '/rebuild$')).length;
        window.__answer = { ['POST /v1/agents/' + tax.id + '/rebuild']: [{ status: 202, body: { rebuilding: false, atNextStart: true } }] };
        await faApply();
        await until(() => !document.getElementById('faApplyBtn').disabled);
        eq('peers waiting: marked too', calls('POST', new RegExp('/v1/agents/' + tax.id + '/rebuild$')).length - marks, 1);
        // Ninth review: as Rebuild all, one never built (no container yet) or moved to another machine is skipped, not sent.
        fleetActionsDlg.close();
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, runtimeRef: undefined } : a.id === tax.id ? { ...a, peersPending: true, migratedTo: 'h-made-up' } : a);
        await refresh(false);
        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = cb.dataset.id === 'a1' || cb.dataset.id === tax.id; });
        document.getElementById('faAction').value = 'rebuild'; faRenderAction();
        const sent = calls('POST', /\/rebuild$/).length;
        await faApply();
        await until(() => !document.getElementById('faApplyBtn').disabled);
        eq('never built, or moved: nothing sent', calls('POST', /\/rebuild$/).length - sent, 0);
        ok('and both skipped, none failed: ' + $('faResults').textContent, /2 skipped/.test($('faResults').textContent) && !/failed/.test($('faResults').textContent));
      } finally {
        window.__answer = {}; delete window.__override['/v1/agents']; await refresh(false);
        if (fleetActionsDlg.open) fleetActionsDlg.close();
      }
    },
    meshNamesTheSleeping: async () => {
      // HB-0465: the bulk Connect's answer names an agent that is asleep, which takes the change at its next Start or Rebuild.
      await openFleetActions();
      await until(() => document.querySelectorAll('.faCb').length >= 2);
      const picked = [...document.querySelectorAll('.faCb')].slice(0, 2);
      document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = picked.includes(cb); });
      document.getElementById('faAction').value = 'peers-connect'; faRenderAction();
      const asleep = agents.find((a) => a.id === picked[1].dataset.id);
      const note = asleep.name + ' is asleep. A sleeping agent wakes for a message as it was; it takes this change at its next Start or Rebuild, and its card says its peers changed.';
      window.__answer = { 'POST /v1/agent-peers/mesh': [{ status: 200, body: { agents: 2, grants: 2, changed: true, needRebuild: [], skipped: [], note } }] };
      try {
        await faApply();
        await until(() => !document.getElementById('faApplyBtn').disabled);
        const said = document.getElementById('faResults').textContent;
        ok('the answer names the sleeping one: ' + said, said.includes(asleep.name + ' is asleep') && said.endsWith('its card says its peers changed.'));
      } finally {
        window.__answer = {};
        fleetActionsDlg.close();
      }
    },
    stoppedStaysStopped: async () => {
      patchReply('a10');
      // HB-0411, HB-0420, HB-0441: a change does not start a stopped agent, and every surface says so.
      const toastText = () => document.getElementById('toastBox').textContent;
      const tax = agents.find((a) => a.name === 'Tax Filing');
      ok('a stopped agent in the stub', tax && tax.state === 'STOPPED');
      try {
        // Bulk: Move to source. The note, the question and the result all say it.
        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = cb.dataset.id === tax.id; });
        document.getElementById('faAction').value = 'source'; faRenderAction();
        ok('the note says it: ' + document.getElementById('faActionNote').textContent, /Stopped and sleeping agents stay as they are/.test(document.getElementById('faActionNote').textContent));
        const to = document.getElementById('faSource').value;
        window.__confirmAnswer = true;
        window.__answer = { ['POST /v1/ai-profiles/' + to + '/adopt-agents']: [{ status: 200, body: { switched: 1, rebuilding: 0, atNextStart: 1, skipped: [] } }] };
        const asked = window.__confirms.length;
        await faApply();
        await until(() => !document.getElementById('faApplyBtn').disabled);
        ok('the question says it', /Stopped and sleeping agents are not started/.test(window.__confirms[asked]));
        ok('the result says it: ' + document.getElementById('faResults').textContent, /1 not running, so it takes it at the next start/.test(document.getElementById('faResults').textContent));
        fleetActionsDlg.close();
        // Migrate all: the same, other accounts' agents among them.
        migrateState = { id: 'p1', name: 'Old' };
        window.__answer = { 'POST /v1/ai-profiles/p1/migrate-agents': [{ status: 200, body: { switched: 2, agents: 2, otherAccounts: 1, rebuilding: 1, atNextStart: 1, skipped: [] } }] };
        const opt = document.createElement('option'); opt.value = 'p2'; document.getElementById('migrateTo').replaceChildren(opt);
        await runMigrate();
        ok('Migrate all asks, naming them', /Stopped and sleeping agents are not started/.test(window.__confirms.at(-1)));
        await until(() => /1 not running take it at their next start/.test(toastText()));
        // A setting: the server's words, not "rebuilding".
        window.__answer = { ['PATCH /v1/agents/' + tax.id]: [{ status: 200, body: { id: tax.id, browser: true, rebuildOnStart: 'now', browserPending: 'Saved. It stays stopped, and has its browser when it next starts.' } }] };
        openV2Agent(tax.id, 'advanced');
        await v2SetBrowser(tax.id, true, null);
        await until(() => toastText().includes('when it next starts'));
        ok('not the "rebuilding" line', !toastText().includes('rebuilding'));
        // A bot: neither "rebuilding" nor "restarts now".
        window.__answer = { ['POST /v1/agents/' + tax.id + '/telegram']: [{ status: 202, body: { username: 'tax_bot', atNextStart: true } }] };
        openV2Agent(tax.id, 'messaging');
        await v2AddTelegram(tax.id, false);
        await until(() => toastText().includes('answers there once it next starts'));
        chanFor = tax.id; chanKind = 'discord';
        chanDlg.showModal();
        chanShowConnected({ displayName: 'Bot', atNextStart: true });
        ok('connected sheet: stays stopped', /It stays stopped/.test(document.getElementById('chanBody').textContent) && !/restarts now/.test(document.getElementById('chanBody').textContent));
        chanDlg.close();
        window.__confirmAnswer = false;
        await chanRemove(tax.id, 'discord');
        ok('Detach asks with what will happen', /It stays stopped; this applies when it next starts/.test(window.__confirms.at(-1)) && !/It rebuilds now/.test(window.__confirms.at(-1)));
        window.__confirmAnswer = true;
        // An image pin: the toast and the hint agree.
        openV2Agent(tax.id, 'advanced');
        const sel = document.getElementById('editImage');
        const o = document.createElement('option'); o.value = 'hatchabot/runtime:trial'; sel.replaceChildren(o); sel.value = o.value;
        sel.dataset.agent = tax.id; delete sel.dataset.loading; // its own list, loaded
        window.__answer = { ['PATCH /v1/agents/' + tax.id]: [{ status: 200, body: { id: tax.id, image: o.value, sameImage: false } }] };
        const rebuilds = calls('POST', new RegExp('/v1/agents/' + tax.id + '/rebuild$')).length;
        await saveImagePin();
        await until(() => toastText().includes('it moves onto it when it next starts'));
        eq('no rebuild sent for a stopped pin', calls('POST', new RegExp('/v1/agents/' + tax.id + '/rebuild$')).length, rebuilds);
        // Its card says a change is waiting; a Rebuild asked for by name says it starts.
        const box = document.createElement('div');
        box.innerHTML = agentNotices({ ...v2Find(tax.id), state: 'STOPPED', rebuildOnStart: 'now' });
        ok('its card says a change is waiting', /A change is waiting/.test(box.textContent));
        box.innerHTML = agentNotices({ ...v2Find('a1'), state: 'RUNNING', rebuildOnStart: undefined });
        ok('nothing waiting, nothing said', !/A change is waiting/.test(box.textContent));
        window.__confirmAnswer = false;
        await rebuild(tax.id);
        ok('Rebuild on a stopped agent says it starts it', /ends with "Tax Filing" running/.test(window.__confirms.at(-1)));
        eq('refused: nothing sent', calls('POST', new RegExp('/v1/agents/' + tax.id + '/rebuild$')).length, rebuilds);
      } finally { window.__confirmAnswer = true; window.__answer = {}; v2Close(); if (chanDlg.open) chanDlg.close(); if (fleetActionsDlg.open) fleetActionsDlg.close(); }
    },
    trialsWaitForStoppedAgents: async () => {
      patchReply('a1');
      patchReply('a10');
      // HB-0469: Pin & rebuild and Discard trial rebuild only running agents, as the manager's try and end of a trial do.
      // The server decides (stoppedWaits), not the page's old view: one it shows stopped may have woken since.
      const toastText = () => document.getElementById('toastBox').textContent;
      const tax = agents.find((a) => a.name === 'Tax Filing'), run = agents.find((a) => a.id === 'a1');
      ok('a stopped and a running agent in the stub', tax?.state === 'STOPPED' && run?.state === 'RUNNING');
      const tag = 'hatchabot-runtime:2026.9.9';
      const rebuilds = (id) => calls('POST', new RegExp('/v1/agents/' + id + '/rebuild$'));
      const patches = (id) => calls('PATCH', new RegExp('/v1/agents/' + id + '$'));
      const pick = (...ids) => { tryOnAgent(tag); for (const id of ids) tryPick(id, true); };
      try {
        pick(run.id, tax.id);
        window.__confirmAnswer = false;
        const pinned = patches(tax.id).length;
        await runTryOnAgents();
        const asked = window.__confirms.at(-1);
        ok('the question says the stopped one waits: ' + asked, /The 1 running rebuild now/.test(asked) && /The 1 other is not running, so it stays that way and moves onto it when it next starts/.test(asked));
        ok('and does not promise to rebuild both', !/rebuild them now/.test(asked));
        eq('refused: nothing sent', patches(tax.id).length, pinned);
        window.__confirmAnswer = true;
        const before = rebuilds(tax.id).length;
        const waits = { status: 202, body: { rebuilding: false, atNextStart: true } };
        window.__answer = { ['POST /v1/agents/' + run.id + '/rebuild']: [{ status: 202, body: { rebuilding: true } }], ['POST /v1/agents/' + tax.id + '/rebuild']: [waits] };
        await runTryOnAgents();
        eq('both pinned', [patches(run.id).at(-1)?.body, patches(tax.id).at(-1)?.body], [{ image: tag }, { image: tag }]);
        eq('the stopped one is only asked to wait', [rebuilds(tax.id).length - before, rebuilds(tax.id).at(-1)?.body], [1, { checkpoint: true, stoppedWaits: true }]);
        eq('the running one rebuilds, memory saved first, and waits if it stopped meanwhile', rebuilds(run.id).at(-1)?.body, { checkpoint: true, stoppedWaits: true });
        ok('the result says both: ' + toastText(), /1 agent rebuilding/.test(toastText()) && /1 not running: it stays that way and moves onto/.test(toastText()));
        // Stopped since the page last looked: the server keeps it for its next start, and the page says so.
        pick(run.id);
        window.__answer = { ['POST /v1/agents/' + run.id + '/rebuild']: [{ status: 202, body: { rebuilding: false, atNextStart: true } }] };
        await runTryOnAgents();
        ok('not "rebuilding": ' + toastText(), /1 not running/.test(toastText()) && !/rebuilding/.test(toastText()));
        // Shown stopped, but woken since (a message on its bot): the server rebuilds it, and the page says so.
        pick(tax.id);
        window.__answer = { ['POST /v1/agents/' + tax.id + '/rebuild']: [{ status: 202, body: { rebuilding: true } }] };
        const woken = rebuilds(tax.id).length;
        await runTryOnAgents();
        eq('asked, not skipped', rebuilds(tax.id).length, woken + 1);
        ok('rebuilding: ' + toastText(), /1 agent rebuilding/.test(toastText()) && !/not running/.test(toastText()));
        // Discard the trial on the stopped one: asked as such, and no rebuild.
        window.__confirmAnswer = false;
        await discardTrial(tax.id, tax.name);
        ok('the question says it stays stopped: ' + window.__confirms.at(-1), /It is not running, so it stays that way/.test(window.__confirms.at(-1)) && !/rebuild it now/.test(window.__confirms.at(-1)));
        window.__confirmAnswer = true;
        window.__answer = { ['PATCH /v1/agents/' + tax.id]: [{ status: 200, body: { id: tax.id, image: null, sameImage: false } }], ['POST /v1/agents/' + tax.id + '/rebuild']: [waits] };
        const asks = rebuilds(tax.id).length;
        await discardTrial(tax.id, tax.name);
        eq('unpinned', patches(tax.id).at(-1)?.body, { image: null });
        eq('the stopped one is only asked to wait', [rebuilds(tax.id).length - asks, rebuilds(tax.id).at(-1)?.body], [1, { stoppedWaits: true }]);
        ok('the result says it: ' + toastText(), /stays stopped and moves onto the fleet default when it next starts/.test(toastText()));
        // Shown stopped, woken since: rebuilt onto the fleet default, or nothing would ever move it back.
        window.__answer = { ['PATCH /v1/agents/' + tax.id]: [{ status: 200, body: { id: tax.id, image: null, sameImage: false } }], ['POST /v1/agents/' + tax.id + '/rebuild']: [{ status: 202, body: { rebuilding: true } }] };
        await discardTrial(tax.id, tax.name);
        eq('asked again', rebuilds(tax.id).length, asks + 2);
        ok('rebuilding: ' + toastText(), /is rebuilding on the fleet default/.test(toastText()));
        // The running one: rebuilt now, as before.
        window.__answer = { ['PATCH /v1/agents/' + run.id]: [{ status: 200, body: { id: run.id, image: null, sameImage: false } }], ['POST /v1/agents/' + run.id + '/rebuild']: [{ status: 202, body: { rebuilding: true } }] };
        await discardTrial(run.id, run.name);
        ok('a running one is asked about a rebuild now', /rebuild it now/.test(window.__confirms.at(-1)));
        eq('and rebuilt', rebuilds(run.id).at(-1)?.body, { stoppedWaits: true });
        ok('rebuilding: ' + toastText(), /is rebuilding on the fleet default/.test(toastText()));
        // Unpinned, but the rebuild refused (another operation): said as such, and the list redrawn unpinned.
        const busy = { status: 409, body: { error: 'Another operation is already running on this agent.' } };
        window.__answer = { ['PATCH /v1/agents/' + tax.id]: [{ status: 200, body: { id: tax.id, image: null, sameImage: false } }], ['POST /v1/agents/' + tax.id + '/rebuild']: [busy] };
        let reads = calls('GET', /^\/v1\/runtime\/images$/).length;
        await discardTrial(tax.id, tax.name);
        ok('unpinned, not rebuilt: ' + toastText(), /"Tax Filing" is unpinned, but was not rebuilt: Another operation/.test(toastText()) && /moves onto the fleet default when it next starts/.test(toastText()));
        ok('and the images redrawn', calls('GET', /^\/v1\/runtime\/images$/).length > reads);
        // A pin saved whose rebuild was refused is not "failed"; a PATCH refused is "not pinned".
        pick(run.id, tax.id);
        window.__answer = { ['POST /v1/agents/' + run.id + '/rebuild']: [busy], ['PATCH /v1/agents/' + tax.id]: [{ status: 400, body: { error: 'That image cannot read its data.' } }] };
        await runTryOnAgents();
        const listed = document.getElementById('tryErr').textContent;
        ok('pinned, not rebuilt: ' + listed, /Homework Helper: pinned, but not rebuilt yet: Another operation/.test(listed));
        ok('not pinned: ' + listed, /Tax Filing: not pinned: That image cannot read its data/.test(listed));
        ok('and a toast for it: ' + toastText(), /1 pinned, but not rebuilt yet/.test(toastText()));
        tryDlg.close();
        // Bulk actions → Image: the server decides too, shown stopped or not.
        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = cb.dataset.id === tax.id || cb.dataset.id === run.id; });
        document.getElementById('faAction').value = 'image'; faRenderAction();
        const o = document.createElement('option'); o.value = tag; document.getElementById('faImage').replaceChildren(o); document.getElementById('faImage').value = tag;
        const bulk = rebuilds(tax.id).length;
        window.__answer = { ['POST /v1/agents/' + tax.id + '/rebuild']: [{ status: 202, body: { rebuilding: true } }], ['POST /v1/agents/' + run.id + '/rebuild']: [waits] };
        await faApply();
        await until(() => !document.getElementById('faApplyBtn').disabled);
        eq('the one shown stopped is asked too', rebuilds(tax.id).length, bulk + 1);
        ok('the waiting one is said: ' + document.getElementById('faResults').textContent, /1 not running, so it moves when it next starts/.test(document.getElementById('faResults').textContent));
        // Another image: the one above now reads as where they already are.
        const o2 = document.createElement('option'); o2.value = 'hatchabot-runtime:2026.9.10'; document.getElementById('faImage').replaceChildren(o2); document.getElementById('faImage').value = o2.value;
        window.__answer = { ['POST /v1/agents/' + tax.id + '/rebuild']: [busy], ['POST /v1/agents/' + run.id + '/rebuild']: [{ status: 202, body: { rebuilding: true } }] };
        await faApply();
        await until(() => !document.getElementById('faApplyBtn').disabled);
        ok('pinned, not rebuilt: ' + document.getElementById('faResults').textContent, /1 pinned, but not rebuilt yet/.test(document.getElementById('faResults').textContent) && !/failed/.test(document.getElementById('faResults').textContent));
        ok('with its reason: ' + document.getElementById('faErr').textContent, /pinned, but not rebuilt yet: Another operation/.test(document.getElementById('faErr').textContent));
      } finally { window.__confirmAnswer = true; window.__answer = {}; tryState = null; if (tryDlg.open) tryDlg.close(); if (fleetActionsDlg.open) fleetActionsDlg.close(); }
    },
    oneTokenForm: async () => {
      // An agent waiting for a bot shows ONE token box: two with the same id sent the empty one.
      const list = await (await fetch('/v1/agents')).json();
      window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, pendingAction: { type: 'bot_token', instructions: 'Make a bot with BotFather' } } : a);
      await refresh(false);
      openV2Agent('a1', 'overview');
      await until(() => document.getElementById('tok-a1'));
      eq('token boxes', document.querySelectorAll('[id="tok-a1"]').length, 1);
      window.__confirmByHand = true;
      try {
        const button = byText('#v2Pane button', 'Continue without Telegram');
        const pending = skipTelegram('a1', 'Homework Helper', button);
        await until(() => $('confirmDlg').open);
        openV2Agent('a2', 'overview');
        ok('leaving dismisses the pending Telegram question', !$('confirmDlg').open);
        await pending;
        eq('the discarded choice sends no channel-token request', calls('POST', '/v1/agents/a1/channel-token').length, 0);
      } finally {
        if ($('confirmDlg').open) $('confirmNo').click();
        window.__confirmByHand = false;
      }
      v2Close();
      delete window.__override['/v1/agents'];
      await refresh(false);
    },
    // The paste-a-token box sends the token again when Telegram did not
    // answer, or the connection dropped, as adopt does (thirteenth review).
    tokenFormRetries: async () => {
      window.__answer = window.__answer || {};
      const list = await (await fetch('/v1/agents')).json();
      window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, pendingAction: { type: 'bot_token', instructions: 'Make a bot with BotFather' } } : a);
      try {
        await refresh(false);
        openV2Agent('a1', 'overview');
        const box = await until(() => document.getElementById('tok-a1'));
        box.value = '123456:made-up-token-for-the-test';
        window.__answer['POST /v1/agents/a1/channel-token'] = [
          { status: 503, body: { error: 'Telegram did not answer in time. Try again in a minute.' } },
          { reject: 'Failed to fetch' },
          { status: 202, body: { username: 'made_up_bot', stepAnswered: true } }];
        window.__calls.length = 0;
        await submitToken('a1'); await sleep(50);
        const posts = window.__calls.filter((c) => c.method === 'POST' && c.path === '/v1/agents/a1/channel-token');
        ok('the token is sent again after no answer and a dropped connection (' + posts.length + ' posts)', posts.length === 3 && posts.every((c) => c.body?.token === '123456:made-up-token-for-the-test'));
        ok('and no error is left showing: ' + (document.getElementById('tokerr-a1')?.textContent ?? ''), !document.getElementById('tokerr-a1')?.textContent);
        // A refusal is not sent again, and is said.
        window.__answer['POST /v1/agents/a1/channel-token'] = [{ status: 400, body: { error: 'That token was not accepted by Telegram.' } }];
        window.__calls.length = 0;
        await submitToken('a1'); await sleep(50);
        eq('a refused token is posted once', window.__calls.filter((c) => c.method === 'POST' && c.path === '/v1/agents/a1/channel-token').length, 1);
        ok('and the refusal is said', /not accepted by Telegram/.test(document.getElementById('tokerr-a1')?.textContent ?? ''));
        // HB-1417: Telegram itself not answering is waited out for a minute (2, 4, 8 s, then every 15 s), and said so.
        window.__answer['POST /v1/agents/a1/channel-token'] = Array.from({ length: 8 }, () => ({ status: 503, body: { error: 'Telegram did not answer, so the token could not be checked. Try again in a moment.' } }));
        window.__calls.length = 0;
        const said = new Set();
        const watch = new MutationObserver(() => said.add(document.getElementById('tokerr-a1')?.textContent ?? ''));
        watch.observe(document.getElementById('tokerr-a1'), { childList: true, characterData: true, subtree: true });
        await submitToken('a1'); await sleep(50);
        watch.disconnect();
        eq('seven posts over the minute, not four', window.__calls.filter((c) => c.method === 'POST' && c.path === '/v1/agents/a1/channel-token').length, 7);
        ok('said while it waits: ' + [...said].join(' | '), said.has("Telegram isn't answering, still trying (again in 15 s)…"));
        const form = $('v2Pane').querySelector('.token-form'), error = form.querySelector('.err');
        error.textContent = '';
        const waiting = watchUi(error, () => error.textContent.includes('still trying'));
        const path = '/v1/agents/a1/channel-token', before = calls('POST', path).length;
        window.__answer['POST ' + path] = [
          { status: 503, body: { error: 'Telegram did not answer.' } },
          { status: 202, body: { username: 'late_example_bot' } },
        ];
        const handover = submitToken('a1', form.querySelector('button'));
        try {
          await Promise.race([waiting.promise, handover.then(() => { throw new Error('the token handover ended before its retry delay'); })]);
          openV2Agent('a2', 'overview');
          await handover;
          eq('leaving during the delay ends the original handover', calls('POST', path).length - before, 1);
          ok('the old handover cannot announce a bot over B', !$('toastBox').textContent.includes('late_example_bot'));
        } finally { waiting.disconnect(); }
      } finally {
        delete window.__answer['POST /v1/agents/a1/channel-token'];
        delete window.__override['/v1/agents'];
        v2Close();
        await refresh(false);
      }
    },
    welcomeNeedsToken: async () => {
      // The Welcome card used to offer "leave the token blank" on Linux, which the
      // server has refused since v2.39.0: it must ask for a token and never send a blank one.
      const saved = { profiles, hostOs: myAccount.hostOs, hostOwner: myAccount.hostOwner, open: setupOpen };
      try {
        profiles = []; myAccount.hostOs = 'linux'; myAccount.hostOwner = true; setupOpen = true;
        renderSetup();
        const input = await until(() => document.getElementById('setupToken'));
        ok('no "blank" in the placeholder: ' + input.placeholder, !/blank/i.test(input.placeholder));
        ok('no "leave the token blank" offer', !/leave the token blank/i.test(document.getElementById('setup').textContent));
        input.value = '';
        const posts = calls('POST', /\/v1\/ai-profiles$/).length;
        await createSubscriptionProfile();
        ok('says a token is needed', /claude setup-token/.test(document.getElementById('setupErr').textContent));
        eq('nothing sent', calls('POST', /\/v1\/ai-profiles$/).length, posts);
      } finally {
        profiles = saved.profiles; myAccount.hostOs = saved.hostOs; myAccount.hostOwner = saved.hostOwner; setupOpen = saved.open;
        renderSetup();
      }
    },
    agentUsagePage: async () => {
      // ⋯ → Usage says where the tokens went: the last day, the conversation size, the split, the calls (v2.102.0).
      window.__override['/v1/agents/a1/usage'] = { totalTokens: 1_000_000_000, input: 7e6, output: 2e6, cacheRead: 851e6, cacheWrite: 140e6, calls: 4700, sessions: 12,
        lastActive: new Date().toISOString(), lastDay: { calls: 400, tokens: 109e6 }, lastContext: 395_000, maxContext: 410_000,
        byModel: [{ model: 'claude-opus-4-8', tokens: 1e9, calls: 4700, sessions: 12, maxContext: 410_000, input: 7e6, output: 2e6, cacheRead: 851e6, cacheWrite: 140e6 }],
        alerts: [{ agentId: 'a1', at: new Date(Date.now() - 30 * 3600e3).toISOString(), tokens: 109e6, usual: 20e6, told: true },
          { agentId: 'a1', at: new Date().toISOString(), tokens: 121e6, usual: 11e6, told: true }] };
      await openUsage('a1', 'Homework Helper');
      const body = await until(() => { const t = document.getElementById('usageBody').textContent; return t.includes('Last 24 hours') ? t : null; });
      ok('the last day: ' + body.slice(0, 200), /Last 24 hours:\s*109M tokens · 400 calls/.test(body));
      ok('the conversation size, and why it matters', body.includes('Conversation size now:') && body.includes('395K') && body.includes('Every call carries this much in'));
      const pie = document.querySelector('#usageBody svg[aria-label="Where the tokens went"]');
      ok('the split is a donut, the total in the middle', !!pie && pie.textContent.includes('1B') && pie.querySelectorAll('circle').length === 4);
      ok('its legend: cache reads 851M, 85%', /Cache reads\s*851M\s*85%/.test(pie.parentElement.textContent));
      ok('a slice says its part on hover', [...pie.querySelectorAll('circle title')].some((x) => x.textContent === 'Cache reads: 851M (85%)'));
      ok('calls per model', body.includes('4.7k calls'));
      ok('its warning of earlier this week', body.includes('about 5× its usual day'));
      ok("today's is a Recommended item, not a second warning here", !body.includes('about 11× its usual day'));
      usageDlg.close();
      // The same page as a tab on the agent's sheet.
      try {
        openV2Agent('a1', 'usage');
        ok('a Usage tab', !!byText('#v2Tabs button', 'Usage'));
        await until(() => (document.getElementById('v2UsageBody') || {}).textContent?.includes('Conversation size now'))
          .catch(() => { throw new Error('the Usage tab showed: ' + JSON.stringify((document.getElementById('v2UsageBody') || { textContent: '(no tab body)' }).textContent.slice(0, 160)) + ' state=' + JSON.stringify(agents.find((x) => x.id === 'a1')?.state)); });
      } finally { v2Close(); delete window.__override['/v1/agents/a1/usage']; }
    },
    agentUsagePractice: async () => {
      // Skill practice counts as the agent's own use, and its Usage page says how much was practice (HB-0933).
      const practice = { runs: 2, calls: 3, tokens: 50_000, input: 5_000, output: 1_000, cacheRead: 40_000, cacheWrite: 4_000, usd: 0.04, last: new Date().toISOString(),
        lastDay: { calls: 3, tokens: 50_000 }, byModel: [{ model: 'claude-opus-4-8', runs: 2, calls: 3, tokens: 50_000 }] };
      try {
        window.__override['/v1/agents/a1/usage'] = { totalTokens: 1_050_000, input: 60_000, output: 10_000, cacheRead: 900_000, cacheWrite: 80_000, calls: 120, sessions: 2,
          lastActive: new Date().toISOString(), byModel: [{ model: 'claude-opus-4-8', tokens: 1_000_000, calls: 117, sessions: 2, input: 55_000, output: 9_000, cacheRead: 860_000, cacheWrite: 76_000 }],
          practice, alerts: [] };
        await openUsage('a1', 'Homework Helper');
        const body = await until(() => { const t = document.getElementById('usageBody').textContent; return t.includes('practice') ? t : null; });
        ok('the totals say how much was practice: ' + body.slice(0, 200), /120 calls · 2 sessions · 2 practice runs \(50K\)/.test(body));
        ok('a practice row beside its model, labelled', /claude-opus-4-8\s*practice · 2 runs · 3 calls\s*50K/.test(body));
        ok('the model row is still its own', /117 calls · 2 sessions\s*1\.0M/.test(body));
        usageDlg.close();
        // An agent that has only practised has used something: not "nothing used".
        window.__override['/v1/agents/a1/usage'] = { totalTokens: 50_000, input: 5_000, output: 1_000, cacheRead: 40_000, cacheWrite: 4_000, calls: 3, sessions: 0, byModel: [], practice, alerts: [] };
        await openUsage('a1', 'Homework Helper');
        const only = await until(() => { const t = document.getElementById('usageBody').textContent; return t.includes('practice') ? t : null; });
        ok('practice only: its tokens, not "nothing used": ' + only.slice(0, 160), !only.includes('nothing used') && /50K tokens\s*in all/.test(only) && only.includes('2 practice runs'));
        usageDlg.close();
      } finally { delete window.__override['/v1/agents/a1/usage']; }
    },
    agentUsageBilledByTheSourceNow: async () => {
      // HB-1272: an agent's totals are its lifetime's, billed by the source its container runs now (not one a switch
      // waits for), and when it ran on an earlier source the total is marked as including that time.
      const saved = profiles, a = agents.find((x) => x.id === 'a1'), was = { aiProfileId: a.aiProfileId, appliedProfileId: a.appliedProfileId };
      const usage = { totalTokens: 1_000_000, input: 60_000, output: 10_000, cacheRead: 850_000, cacheWrite: 80_000, calls: 120, sessions: 2,
        byModel: [{ model: 'claude-opus-4-8', tokens: 1_000_000, calls: 120, sessions: 2 }], alerts: [] };
      const said = async () => { await openUsage('a1', 'Homework Helper'); const t = await until(() => { const x = document.getElementById('usageBody').textContent; return x.includes('in all') ? x : null; }); usageDlg.close(); return t; };
      try {
        profiles = [...profiles, { id: 'pk-plan', name: 'Family plan', vendor: 'anthropic', kind: 'subscription' }, { id: 'pk-key', name: 'Spare key', vendor: 'anthropic', kind: 'api_key' }];
        a.aiProfileId = 'pk-plan'; a.appliedProfileId = 'pk-plan';
        window.__override['/v1/agents/a1/usage'] = usage;
        const plain = await said();
        ok('billed by the source it runs now: ' + plain.slice(0, 200), plain.includes('included (Family plan) — by the source it runs now') && !plain.includes('earlier'));
        window.__override['/v1/agents/a1/usage'] = { ...usage, earlierSource: true };
        ok('marked when it ran on an earlier source', (await said()).includes('included (Family plan) — by the source it runs now, though its total includes time on an earlier AI source'));
        // A switch saved and not rebuilt yet: the line is the source its container still runs.
        a.aiProfileId = 'pk-key';
        window.__override['/v1/agents/a1/usage'] = usage;
        ok('a switch still waiting is not the source it runs now', (await said()).includes('included (Family plan) — by the source it runs now'));
      } finally {
        profiles = saved; a.aiProfileId = was.aiProfileId;
        if (was.appliedProfileId === undefined) delete a.appliedProfileId; else a.appliedProfileId = was.appliedProfileId;
        delete window.__override['/v1/agents/a1/usage'];
      }
    },
    billingLineIds: async () => {
      // The usage page's price line finds a model by its own id: a provider prefix or a dated id found none (HB-0067).
      const saved = profiles, a = agents.find((x) => x.id === 'a1'), was = a.aiProfileId;
      try {
        profiles = [...profiles, { id: 'pk-spare', name: 'Spare key', vendor: 'anthropic', kind: 'api_key' }];
        a.aiProfileId = 'pk-spare';
        const line = billingLine('a1', ['anthropic/claude-sonnet-5-20260115']);
        ok('a prefixed, dated id still finds its price: ' + line, line.includes('anthropic/claude-sonnet-5-20260115 at $' + MODEL_PRICES['claude-sonnet-5'][0] + '/$'));
      } finally { profiles = saved; a.aiProfileId = was; }
    },
    agentUsageReadFails: async () => {
      // A read that fails says so; it used to read "No sessions yet — nothing used" (review, 2026-09-29).
      window.__answer = { 'GET /v1/agents/a1/usage': [{ status: 502, body: { error: "Couldn't read Homework Helper's usage: usage read exited 3: database is locked" } }] };
      await openUsage('a1', 'Homework Helper');
      const body = await until(() => { const t = document.getElementById('usageBody').textContent; return t.includes("Couldn't read") ? t : null; });
      ok('names the failure: ' + body.slice(0, 200), body.includes('database is locked'));
      ok('not "nothing used"', !body.includes('nothing used'));
      usageDlg.close(); window.__answer = {};
    },
    reopenRightAway: async () => {
      // Close one agent's sheet and open another in the same moment: the late
      // close event used to clear the new one, leaving the sheet deaf (2026-09-29).
      openV2Agent('a1', 'overview');
      v2Close();
      openV2Agent('a2', 'overview');
      await sleep(50);
      eq('the sheet shows the agent just opened', v2AgentId, 'a2');
      v2Close();
      await sleep(50);
    },
    usageHours: async () => {
      scenarioReply('POST /v1/usage/alerts/dismiss', { cleared: 1 });
      // Usage (2026-10-05): the warnings, At API prices and the savings — no By agent table, no period pills.
      const now = Date.now(), at = (m) => new Date(Math.floor((now - m * 60000) / 900000) * 900000).toISOString();
      window.__override['/v1/usage/periods'] = { period: 'day', from: at(1440), to: new Date(now).toISOString(), bucketMinutes: 60, buckets: [],
        agents: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING', tokens: 5000, requests: 2, limited: 0, billing: 'included', cost: null }],
        totals: { tokens: 5000, requests: 2, limited: 0 }, byBilling: { included: 5000, api: 0, local: 0 }, cost: null };
      openFleetUsage();
      const body = await until(() => document.querySelector('#fleetUsageBody .spendchart') && document.getElementById('fleetUsageBody'));
      ok('asks for the day', calls('GET', /\/v1\/usage\/periods$/).some((c) => c.url.includes('period=day')));
      ok('no By agent section', !body.querySelector('table') && !body.textContent.includes('By agent'));
      ok('no period pills outside the chart', ![...body.querySelectorAll('.su-period')].some((b) => !b.closest('.spendchart')));
      ok('one spend chart for the fleet', body.querySelectorAll('.spendchart').length === 1 && body.querySelector('.spendchart').dataset.agent === '');
      ok('model prices sits by the heading', !!document.getElementById('fleetUsagePrices'));
      ok('no failure line on a clean day', !document.getElementById('usageFailed'));
      fleetUsageDlg.close();
      window.__override['/v1/usage/periods'] = { ...window.__override['/v1/usage/periods'],
        agents: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING', tokens: 5000, requests: 20, limited: 9, failed: 1, billing: 'included', cost: null },
                 { id: 'a2', name: 'Soccer Schedule', state: 'RUNNING', tokens: 900, requests: 4, limited: 3, failed: 0, billing: 'included', cost: null }],
        totals: { tokens: 5900, requests: 24, limited: 12, failed: 1 } };
      openFleetUsage();
      const fl = await until(() => document.getElementById('usageFailed'));
      ok('one line with what did not go through: ' + fl.textContent, fl.textContent.includes('12 refused (rate limits) · 1 failed — Homework Helper 10 · Soccer Schedule 3'));
      fleetUsageDlg.close(); delete window.__override['/v1/usage/periods'];
      // A spike warning of the last week shows at the top; one of the last day is a Recommended item instead (v2.158.0).
      window.__override['/v1/usage/periods'] = { period: 'day', from: at(1440), to: new Date(now).toISOString(), bucketMinutes: 60, buckets: [],
        agents: [], totals: { tokens: 0, requests: 0, limited: 0 }, byBilling: {}, cost: null,
        alerts: [{ agentId: 'a1', name: 'Homework Helper', at: new Date(now - 26 * 3600000).toISOString(), tokens: 100e6, usual: 20e6, told: true },
          { agentId: 'a2', name: 'Soccer Schedule', at: new Date(now - 27 * 3600000).toISOString(), tokens: 60e6, usual: 20e6, told: true },
          { agentId: 'a3', name: 'Piano Practice', at: new Date(now - 3600000).toISOString(), tokens: 70e6, usual: 10e6, told: true }],
        pricing: { hours: 24, total: 123.4, monthly: 3702, parts: { cacheWrite: 82.1, output: 16.3, cacheRead: 20, input: 5 }, billing: { api: 0, plan: 123.4 },
          models: [{ model: 'claude-sonnet-5', cost: 100 }, { model: 'claude-opus-4-8', cost: 23.4 }], agents: {} } };
      openFleetUsage();
      const body2 = document.getElementById('fleetUsageBody');
      const warnings = await until(() => [...body2.children].find(section =>
        section.querySelector('button[aria-label="Clear this warning"]') && section.textContent.includes('about 5× its usual day')));
      eq('only the two older spikes have warning rows', [...warnings.querySelectorAll('.grow b')].map(b => b.textContent), ['Homework Helper', 'Soccer Schedule']);
      ok("the last day's spike is not in the box (it is under Recommended)", !warnings.textContent.includes('Piano Practice') && warnings.textContent.includes('Earlier this week'));
      ok('no intro paragraph', !fleetUsageDlg.textContent.includes('Usage, not a bill'));
      ok('a plan is a footnote, not a paragraph', body2.textContent.includes('* Claude plan use priced at API rates — not money you pay.') && !body2.textContent.includes('the room it takes'));
      ok('the title is Usage', fleetUsageDlg.querySelector('.v2ptitle, h3').textContent.trim().startsWith('Usage'));
      const mark = window.__calls.length;
      body2.querySelector('button[aria-label="Clear this warning"]').click();
      const one = await until(() => window.__calls.slice(mark).find((c) => c.method === 'POST' && c.path === '/v1/usage/alerts/dismiss'));
      eq('clears that one', one.body, { agentId: 'a1', at: new Date(now - 26 * 3600000).toISOString() });
      byText('#fleetUsageBody button', 'Clear all').click();
      const all = await until(() => window.__calls.slice(mark).filter((c) => c.path === '/v1/usage/alerts/dismiss')[1]);
      eq('Clear all clears every one', all.body, {});
      fleetUsageDlg.close(); delete window.__override['/v1/usage/periods'];
    },
    spendChart: async () => {
      // Spend over time: stacked parts at API prices, tokens on the right axis — the same chart for all agents and for one (made-up figures).
      const now = Date.now(), H = 3600e3;
      const series = (agent) => ({ range: 'week', bucketHours: 3, planShare: 1, monthly: 823, models: [{ model: 'claude-opus-4-8', cost: 150 }, { model: 'claude-sonnet-5', cost: 42 }],
        choices: agent ? [] : [{ id: 'a1', name: 'Homework Helper', cost: 150 }, { id: 'a2', name: 'Soccer Schedule', cost: 42 }],
        buckets: Array.from({ length: 56 }, (_, i) => ({ at: new Date(now - (56 - i) * 3 * H).toISOString(), cacheWrite: i % 7 ? 2 : 6, cacheRead: 0.5, output: 0.4, input: 0.1, tokens: (i % 5 + 1) * 3e6, ...(i === 40 ? { refused: 3 } : {}) })),
        totals: { cacheWrite: 136, cacheRead: 28, output: 22.4, input: 5.6, cost: 192, tokens: 504e6 }, refused: 3 });
      window.__override['/v1/usage/spend'] = series('');
      const box = document.createElement('div'); box.innerHTML = spendChartBox(''); document.body.append(box);
      await loadSpendCharts(box);
      const svg = await until(() => box.querySelector('svg'));
      ok('Usage shades the slices with refused calls too (2026-10-07)', box.querySelectorAll('svg rect[fill-opacity=".22"]').length === 1 && box.textContent.includes('shaded: 3 calls refused'));
      ok('no summary line: the total sits in the pies', !box.textContent.includes('in the last 7 days ·') && box.querySelector('svg[aria-label="What it went on"]').textContent.includes('$192'));
      ok('the tokens in all, inside the chart', [...box.querySelectorAll('svg')].pop().textContent.includes('504M tokens in the last 7 days'));
      ok('the monthly pace under the chart', box.textContent.includes('≈ $823* a month at this pace'));
      const pie = box.querySelector('svg[aria-label="What it went on"]');
      ok('a pie of what it went on', !!pie && pie.querySelectorAll('circle').length === 4 && pie.textContent.includes('$192'));
      ok('its parts with amounts and shares', box.textContent.includes('Cache writes') && box.textContent.includes('$136') && box.textContent.includes('71%'));
      const mpie = box.querySelector('svg[aria-label="By model"]');
      ok('a second pie, by model', !!mpie && mpie.querySelectorAll('circle').length === 2);
      ok('its legend: each model, amount and share', box.textContent.includes('opus-4-8') && box.textContent.includes('$150') && box.textContent.includes('78%') && box.textContent.includes('sonnet-5'));
      ok('a model keeps its colour', mpie.querySelector('circle').getAttribute('stroke') === '#2a78d6');
      const many = modelPieSlices(Array.from({ length: 9 }, (_, i) => ({ model: 'claude-x-' + i, cost: 9 - i })));
      ok('past seven, the rest are "others"', many.length === 8 && many[7].label === '2 others' && new Set(many.slice(0, 7).map((x) => x.color)).size === 7);
      const svgs = box.querySelectorAll('svg');
      const bars = svgs[svgs.length - 1];
      ok('stacked: four parts in a bar', bars.querySelectorAll('g')[0].querySelectorAll('rect').length === 5);
      // The agent picker: all, or a combination.
      ok('picker says All agents', box.querySelector('.spendpick summary').textContent.includes('All agents'));
      box.querySelector('.spendpick summary').click();
      await sleep(20);
      const mark0 = window.__calls.length;
      box.querySelector('.spendpick input[value="a2"]').click();
      await until(() => window.__calls.slice(mark0).some((c) => c.url.includes('agents=a2')));
      await until(() => box.querySelector('.spendpick summary')?.textContent.includes('Soccer Schedule'));
      box.querySelector('.spendpick input:not([value])').click(); // All agents again
      await until(() => box.querySelector('.spendpick summary')?.textContent.includes('All agents'));
      ok('still open while picking', box.querySelector('.spendpick').open);
      document.body.click();
      ok('a click elsewhere closes it', !box.querySelector('.spendpick').open);
      box.querySelector('.spendpick summary').click();
      ok('it opens again', box.querySelector('.spendpick').open);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      ok('Escape closes it', !box.querySelector('.spendpick').open);
      box.querySelector('.spendpick summary').click();
      byText('.spendpick button', 'Done').click();
      ok('Done closes it', !box.querySelector('.spendpick').open);
      ok('the Cost view\'s windows', [...box.querySelectorAll('.su-period')].map((b) => b.textContent).join('|') === V2_COST_PERIODS.map(([, l]) => l).join('|'));
      const svg2 = [...box.querySelectorAll('svg')].pop();
      ok('a token line', !!svg2.querySelector('polyline'));
      ok('a dollar axis and a token axis', svg2.textContent.includes('$') && /M/.test(svg2.textContent));
      ok('the legend names the right axis', box.textContent.includes('Tokens (right axis)'));
      ok('a hover tip per slice', svg2.querySelector('title').textContent.includes('cache writes'));
      const mark = window.__calls.length;
      byText('.spendchart button', '1 mo').click();
      await until(() => window.__calls.slice(mark).some((c) => c.url.includes('/v1/usage/spend?range=month')));
      // Day bars start at the page's midnight: it sends its zone (audit, 2026-10-20).
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      ok('the chart asks in the page\'s zone', window.__calls.slice(mark).some((c) => c.url.includes('&tz=' + encodeURIComponent(zone))));
      box.remove();
      // An agent's Usage tab carries the same chart, for it alone.
      const html = usageHTML({ totalTokens: 1e6, calls: 3, sessions: 1, byModel: [] }, 'a1');
      ok('the agent view has it', html.includes('class="spendchart" data-agent="a1"'));
      ok('no picker for one agent', !spendChartHTML(series('a1'), { fleet: false }).includes('spendpick'));
      delete window.__override['/v1/usage/spend']; try { localStorage.removeItem('hb-spend-range'); localStorage.removeItem('hb-spend-agents'); } catch {} spendRange = 'week'; spendAgents = [];
    },
    rightSizeLine: async () => {
      // Usage: "Saved by cheaper models" — each switch, what it cost and would have cost (was the Right-size line).
      const now = Date.now();
      const base = { period: 'day', from: new Date(now - 864e5).toISOString(), to: new Date(now).toISOString(), bucketMinutes: 60, buckets: [],
        agents: [], totals: { tokens: 0, requests: 0, limited: 0 }, byBilling: {}, cost: null };
      window.__override['/v1/usage/periods'] = { ...base, rightSize: { line: 'Right-size: ≈ $12.40 this month', savingUSD: 12.4, apiUSD: 0, planUSD: 12.4, month: '2026-10',
        rows: [{ agentId: 'a1', agent: 'Homework Helper', from: 'claude-opus-4-8', to: 'claude-sonnet-5', since: new Date(now - 4 * 864e5).toISOString(), billing: 'plan', isUSD: 8.2, wasUSD: 20.6, savingUSD: 12.4 }] } };
      openFleetUsage();
      const head = await until(() => document.getElementById('savedByModels'));
      ok('a section, its total in the heading: ' + head.textContent, head.textContent.includes('Saved by cheaper models') && head.textContent.includes('$12') && head.textContent.includes('*'));
      const tbl = head.nextElementSibling;
      ok('each switch: from → to, cost now, on the old model, saved', tbl.textContent.includes('claude-opus-4-8 → claude-sonnet-5') && tbl.textContent.includes('$8.20*') && tbl.textContent.includes('$21*') && tbl.textContent.includes('$12*'));
      ok('no "Right-size" jargon on the page', !document.getElementById('fleetUsageBody').textContent.includes('Right-size'));
      fleetUsageDlg.close();
      window.__override['/v1/usage/periods'] = base;
      const asked = calls('GET', /\/v1\/usage\/periods$/).length;
      openFleetUsage();
      await until(() => calls('GET', /\/v1\/usage\/periods$/).length > asked && !!document.querySelector('#fleetUsageBody .spendchart'));
      await sleep(50);
      ok('no section when nothing was saved', !document.getElementById('savedByModels'));
      fleetUsageDlg.close(); delete window.__override['/v1/usage/periods'];
    },
    sheetPollKeepsTabs: async () => {
      // A poll must not reload the Files or Discord tab under someone (night review #18).
      // Cleans up even when it fails: a leftover STOPPED override broke the checks after it.
      try { await sheetPollKeepsTabsBody(); }
      finally { v2Close(); delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/fs']; delete window.__override['/v1/agents/a2/channels']; await refresh(false); }
    },
  };
  async function sheetPollKeepsTabsBody() {
      window.__override['/v1/agents/a1/fs'] = { path: '', entries: [{ name: 'notes.md', type: 'file', size: 10 }] };
      const fsCalls = () => calls('GET', /\/v1\/agents\/a1\/fs$/).length;
      openV2Agent('a1', 'files');
      const note = await until(() => document.getElementById('v2UploadNote')).catch(() => { throw new Error('the Files tab never showed its upload note'); });
      note.hidden = false; note.textContent = 'Uploading big.zip…';
      const before = fsCalls();
      await refresh(false);
      eq('no new listing on a poll', fsCalls(), before);
      ok('the upload note survives', document.getElementById('v2UploadNote')?.textContent === 'Uploading big.zip…');
      // A real change to the agent still repaints the tab.
      const list = await (await fetch('/v1/agents')).json();
      window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, state: 'STOPPED' } : a);
      // Nobody typing: the sheet rightly holds still while a field has focus,
      // and where focus landed varied from run to run (the old flake).
      document.activeElement?.blur?.();
      await refresh(false);
      await until(() => fsCalls() > before).catch(() => {
        const pane = document.getElementById('v2Pane');
        const a = agents.find((x) => x.id === 'a1');
        const filled = [...pane.querySelectorAll('input, textarea, select')].filter((i) => (i.value && i.tagName !== 'SELECT') || i === document.activeElement).map((i) => i.id || i.name || i.tagName);
        throw new Error('a real change (stopped) did not repaint the Files tab: tab=' + v2Tab + ' open=' + v2AgentDlg.open + ' state=' + a?.state + ' sigChanged=' + (v2SheetSigOf(a) !== sheetSession.signature) + ' filled=' + JSON.stringify(filled) + ' fs=' + fsCalls() + '/' + before);
      });
      v2Close(); delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/fs'];
      await refresh(false);
      // Discord: a group-chat choice not yet saved is not reverted by a poll.
      window.__override['/v1/agents/a2/channels'] = { channels: [{ kind: 'discord', rooms: { mode: 'off' } }], imageSupports: ['discord'] };
      openV2Agent('a2', 'channels');
      const sel = await until(() => document.getElementById('chanRoomMode-discord'));
      sel.value = 'room'; sel.dispatchEvent(new Event('change', { bubbles: true }));
      const chans = calls('GET', /\/v1\/agents\/a2\/channels$/).length;
      await refresh(false);
      eq('no new channels read on a poll', calls('GET', /\/v1\/agents\/a2\/channels$/).length, chans);
      eq('the choice stays', document.getElementById('chanRoomMode-discord')?.value, 'room');
      // A chat app its image cannot run: the way onto one that can, which Promote is not while HATCHABOT_IMAGE pins the default (HB-1256 review).
      v2Close();
      window.__override['/v1/agents/a2/channels'] = { channels: [], imageSupports: [] };
      openV2Agent('a2', 'channels');
      const cannot = await until(() => [...document.querySelectorAll('#v2Chans .v2chan .sub')].find((x) => x.textContent.startsWith("Its base image can't do")));
      eq('a chat app its image cannot run says how to get one that can', cannot.textContent, "Its base image can't do Discord yet. Rebuild it onto one that can: pick that Image in its Advanced tab, under Runtime, and press Pin & rebuild; or, unless HATCHABOT_IMAGE pins the fleet default, promote one (Settings → Advanced → Runtime images) and Rebuild.");
      // Someone who does not own the machine is sent to its owner: the Image picker and Promote are theirs (review, N2).
      v2Close();
      const owner = myAccount.hostOwner; myAccount.hostOwner = false;
      try {
        openV2Agent('a2', 'channels');
        const theirs = await until(() => [...document.querySelectorAll('#v2Chans .v2chan .sub')].find((x) => x.textContent.startsWith("Its base image can't do")));
        eq('to someone who does not own the machine, it says to ask its owner', theirs.textContent, "Its base image can't do Discord yet. Ask the machine's owner to rebuild it onto an image that can (or to promote one).");
      } finally { myAccount.hostOwner = owner; }
  }
