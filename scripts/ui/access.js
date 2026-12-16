  // ---- What each agent can reach: the Sharing tab's Access row, Verify now, Settings → Security, Alerts (made-up data) ----
  const accIso = (m) => new Date(Date.now() - m * 60000).toISOString();
  const accOv = (fine = false) => ({
    agentId: 'a1', name: 'Homework Helper', state: 'RUNNING', checkedAt: accIso(5),
    groups: [
      { key: 'google', title: 'Google accounts', rows: [
        { kind: 'google', subject: 'school@example.org', label: 'school@example.org', intended: true, managed: true, verified: { status: 'present', at: accIso(5) }, note: 'gmail' },
        ...(fine ? [] : [{ kind: 'google', subject: 'old@example.org', label: 'old@example.org', intended: false, managed: true, verified: { status: 'present', at: accIso(5) }, pendingRemoval: { since: accIso(3000) }, mismatch: 'stale-removal' }]),
        { kind: 'google', subject: 'self@example.org', label: 'self@example.org', intended: false, managed: false, verified: { status: 'present', at: accIso(5) }, note: 'added inside the agent' },
      ] },
      { key: 'env', title: 'Environment variables (names only)', rows: [
        { kind: 'env', subject: 'SEARCH_KEY', label: 'SEARCH_KEY', intended: true, managed: true, verified: fine ? { status: 'present', at: accIso(0) } : { status: 'unknown' } },
      ] },
    ],
    notChecked: ['Keys, passwords or accounts the agent saved for itself in its workspace are not checked.'],
    summary: { mismatches: fine ? 0 : 1, missing: 0, pending: fine ? 0 : 1, rows: fine ? 3 : 4 },
  });
  const accRows = () => [...document.querySelectorAll('#v2Access .v2accrow')];
  const accRow = (label) => accRows().find((r) => r.textContent.includes(label));
  Object.assign(T, {
    accessSection: async () => {
      window.__override['/v1/agents/a1/access'] = accOv();
      v2AccessCache = null;
      try {
        openV2Agent('a1', 'sharing');
        await until(() => accRows().length === 4);
        eq('it asked for this agent\'s access', calls('GET', /^\/v1\/agents\/a1\/access$/).length >= 1, true);
        const k = [...document.querySelectorAll('#v2Pane .v2k')].map((x) => x.textContent);
        ok('one Access row on the Sharing tab: ' + k.join('|'), k.filter((x) => x === 'Access').length === 1);
        ok('a stale removal is ⚠ with its words', accRow('old@example.org').querySelector('.warn')?.textContent === '⚠' && accRow('old@example.org').textContent.includes('removal pending over a day'));
        ok('an account the agent added itself is "not managed", marked ?', accRow('self@example.org').textContent.includes('not managed') && !accRow('self@example.org').querySelector('.warn'));
        ok('a found account is ✓ with its time', accRow('school@example.org').textContent.includes('✓') && accRow('school@example.org').textContent.includes('m ago'));
        ok('a variable not checked yet is ?', accRow('SEARCH_KEY').textContent.includes('?'));
        const box = document.getElementById('v2Access');
        ok('the limits are said: ' + box.textContent.slice(0, 120), box.textContent.includes('Not checked:') && box.textContent.includes('saved for itself'));
        ok('the summary line counts the problem', document.getElementById('v2AccessWhen').textContent.includes('1 it should not have'));
        ok('Verify now is there', !!document.getElementById('v2AccessVerify'));
        // A line a thing (2026-10-25): the row's grey parts were each pushed to a line of their own,
        // which squeezed its words to one a line. Its mark, words and time sit side by side now.
        const line = accRow('self@example.org'), [mk, words, when] = line.children;
        const top = (el) => el.getBoundingClientRect().top, wide = (el) => el.getBoundingClientRect().width;
        ok('mark, words and time on one line: ' + [mk, words, when].map((el) => Math.round(top(el))), Math.abs(top(words) - top(when)) < 6 && Math.abs(top(mk) - top(words)) < 6);
        ok('the words have most of the row: ' + Math.round(wide(words)) + ' of ' + Math.round(wide(line)), wide(words) > wide(line) * 0.6);
        const vb = document.getElementById('v2AccessVerify').getBoundingClientRect(), wb = document.getElementById('v2AccessWhen').getBoundingClientRect();
        ok('Verify now sits beside the summary line', vb.top < wb.bottom && vb.bottom > wb.top);
        v2Close();
      } finally { delete window.__override['/v1/agents/a1/access']; v2AccessCache = null; if (v2AgentDlg.open) v2Close(); }
    },
    accessVerifyNow: async () => {
      const toastText = () => document.getElementById('toastBox').textContent;
      window.__override['/v1/agents/a1/access'] = accOv();
      window.__answer = window.__answer || {};
      v2AccessCache = null;
      try {
        openV2Agent('a1', 'sharing');
        await until(() => accRows().length === 4);
        window.__answer['POST /v1/agents/a1/access/verify'] = [{ body: { result: { status: 'checked', at: accIso(0), checked: 3 }, access: accOv(true) } }];
        document.getElementById('v2AccessVerify').click();
        await until(() => accRows().length === 3);
        eq('Verify now asked once', calls('POST', /^\/v1\/agents\/a1\/access\/verify$/).length, 1);
        ok('the fresh result is drawn: no ⚠ left', !document.querySelector('#v2Access .v2accrow .warn'));
        ok('the toast says it matches: ' + toastText(), toastText().includes('matches what Hatchabot gave it'));
        // A stopped agent: not checkable, the reason said, the last results stay.
        window.__answer['POST /v1/agents/a1/access/verify'] = [{ body: { result: { status: 'not-checkable', reason: 'it is stopped — start it to check' }, access: accOv(true) } }];
        document.getElementById('v2AccessVerify').click();
        await until(() => toastText().includes('Not checked: it is stopped'));
        ok('the button comes back', await until(() => !document.getElementById('v2AccessVerify').disabled && document.getElementById('v2AccessVerify').textContent === 'Verify now'));
        ok('the last results stay', accRows().length === 3);
        v2Close();
      } finally { delete window.__override['/v1/agents/a1/access']; delete window.__answer['POST /v1/agents/a1/access/verify']; v2AccessCache = null; if (v2AgentDlg.open) v2Close(); }
    },
    accessMachineView: async () => {
      const fineB = { ...accOv(true), agentId: 'a2', name: 'Soccer Schedule' };
      const realFetch = window.__reply;
      let answer;
      window.__override['/v1/access'] = { agents: [accOv(), fineB] };
      window.__intercept('GET /v1/access', () => window.__heldReply(resolve => { answer = resolve; }));
      try {
        openV2Agent('a1', 'sharing');
        const opening = openAiDlg('security');
        await until(() => answer);
        // Settings belongs to the account. Closing the agent sheet behind it
        // must not cancel a machine-wide access read already in flight.
        v2Close();
        answer(new Response(JSON.stringify({ agents: [accOv(), fineB] })));
        await opening;
        const list = () => [...document.querySelectorAll('#accessMapOut details.v2accagent')];
        await until(() => list().length === 2);
        eq('problems first, as the server ordered', list().map((d) => d.dataset.agent), ['a1', 'a2']);
        ok('the one with a problem is open, marked ⚠', list()[0].open && list()[0].querySelector('summary').textContent.includes('⚠') && list()[0].querySelector('summary').textContent.includes('1 it should not have'));
        ok('the fine one is closed, marked ✓', !list()[1].open && list()[1].querySelector('summary').textContent.includes('✓'));
        ok('its rows are inside', list()[0].querySelectorAll('.v2accrow').length === 4);
        byText('#accessMapOut button', 'Open its Sharing tab').click();
        ok('it opens that agent on its Sharing tab', v2AgentDlg.open && v2AgentId === 'a1' && v2Tab === 'sharing' && !aiDlg.open);
        v2Close();
      } finally { window.__reply = realFetch; delete window.__override['/v1/access']; if (aiDlg.open) aiDlg.close(); if (v2AgentDlg.open) v2Close(); }
    },
    recommended: async () => {
      scenarioReply('POST /v1/recommendations/cheaper%3Aa9/dismiss', { ok: true, id: 'cheaper:a9' });
      scenarioReply('POST /v1/proposals/c9/cancel', { done: false, text: 'Cancelled.' });
      scenarioReply('PATCH /v1/agents/a1/crons/job-9', { ok: true, enabled: false });
      // Recommended at the top of Usage (made-up items, in the server's order).
      const loop = { id: 'loop:ti_9', kind: 'loop', agents: [{ id: 'a1', name: 'Homework Helper' }], title: 'Homework Helper is stuck in a loop',
        concern: 'Scheduled task "Quiz" failed 9 runs in a row (last 08:19) — which is also why it passed $50 this month',
        evidence: ['9 times since 06:10', '≈ $6.00 in the last 4 hours at API prices'], effect: { text: 'stops ≈ $36 a day', usdPerDay: 36, billing: 'api' },
        action: { kind: 'pause-task', label: 'Pause the task', method: 'PATCH', path: '/v1/agents/a1/crons/job-9', body: { enabled: false } },
        secondary: [{ kind: 'open-agent', label: 'Details', agentId: 'a1' }], alert: true, rank: { group: 1, money: 1080 }, fingerprint: 'ti_9' };
      const card = { id: 'cheaper:a9', kind: 'cheaper-model', agents: [{ id: 'a9', name: 'Stock Watcher' }], title: 'Stock Watcher could use a cheaper model',
        concern: '412 turns in 30 days, 0.3 tools per turn, no errors: claude-haiku-4-5 would cost ≈ $31 a month less on its own mix',
        evidence: ['Evidence: ok — 412 turns on claude-sonnet-5 over 30 days', 'Its reason: “mostly price lookups”'], effect: { text: '≈ $31 a month', usdPerMonth: 31, billing: 'api' },
        action: { kind: 'confirm-card', label: 'Switch to claude-haiku-4-5', method: 'POST', path: '/v1/proposals/c9/confirm', body: {} },
        secondary: [{ kind: 'open-agent', label: 'Details', agentId: 'a9' }], proposedBy: 'agent', proposalId: 'c9', rank: { group: 6, money: 31 }, fingerprint: 'x' };
      const conv = { id: 'conversation:a8', kind: 'big-conversation', agents: [{ id: 'a8', name: 'Budget Tracker' }], title: "Budget Tracker's conversation is 310K tokens",
        concern: 'every call carries all of it', evidence: ['300 calls in 30 days'], effect: { text: '≈ 58% fewer tokens per call: ≈ $12 a month', billing: 'api' },
        action: { kind: 'compact', label: 'Compact it now', method: 'POST', path: '/v1/agents/a8/compact', body: { mode: 'summarise' }, confirm: 'Compact it now?' },
        secondary: [{ kind: 'context-cap', label: 'Cap it at 150K', method: 'PUT', path: '/v1/agents/a8/context-cap', body: { tokens: 150000 } }], rank: { group: 6, money: 12 }, fingerprint: 'now:6:0' };
      window.__override['/v1/recommendations'] = { items: [loop, card, conv], dismissed: 0 };
      window.__answer = { 'POST /v1/proposals/c9/confirm': [{ status: 200, body: { done: true, text: '✅ Switched.' } }] };
      try {
        openFleetUsage();
        const sec = await until(() => document.querySelector('#fleetRecommended .rec-item') && document.getElementById('fleetRecommended'));
        ok('above the figures', !sec.hidden && (sec.compareDocumentPosition(document.getElementById('fleetUsageBody')) & Node.DOCUMENT_POSITION_FOLLOWING));
        ok('a heading with the count', sec.querySelector('h4').textContent.includes('Recommended · 3'));
        const items = [...sec.querySelectorAll('.rec-item')];
        eq('in the server\'s order', items.map((x) => x.dataset.rec), ['loop:ti_9', 'cheaper:a9', 'conversation:a8']);
        ok('the concern, the evidence and the expected effect', items[0].textContent.includes('Homework Helper is stuck in a loop') && items[0].textContent.includes('9 times since 06:10') && items[0].querySelector('.rec-effect').textContent.includes('Expected effect: stops ≈ $36 a day'));
        ok('what needs you now stands out', items[0].classList.contains('rec-now') && !items[1].classList.contains('rec-now'));
        ok("the agent's proposal says so", items[1].textContent.includes('Proposed by your Hatchabot agent') && items[1].textContent.includes('Its reason: “mostly price lookups”'));
        eq('one primary button, Details, Not now', [...items[0].querySelectorAll('button')].map((b) => [b.textContent, b.classList.contains('primary')]), [['Pause the task', true], ['Details', false], ['Not now', false]]);
        // The loop's button: the cron route, marked as the recommendation's.
        let mark = window.__calls.length;
        items[0].querySelector('button.primary').click();
        const patch = await until(() => window.__calls.slice(mark).find((c) => c.method === 'PATCH' && c.path === '/v1/agents/a1/crons/job-9'));
        eq('the task is turned off', patch.body, { enabled: false });
        eq('the request says which item', patch.headers['x-hatchabot-recommendation'], 'loop:ti_9');
        // A card item's button confirms the card.
        mark = window.__calls.length;
        document.querySelector('#fleetRecommended [data-rec="cheaper:a9"] button.primary').click();
        const conf = await until(() => window.__calls.slice(mark).find((c) => c.method === 'POST' && c.path === '/v1/proposals/c9/confirm'));
        eq('the same click, marked', conf.headers['x-hatchabot-recommendation'], 'cheaper:a9');
        // A compaction asks first; No sends nothing.
        window.__confirmAnswer = false;
        mark = window.__calls.length;
        document.querySelector('#fleetRecommended [data-rec="conversation:a8"] button.primary').click();
        await sleep(100);
        ok('asked before compacting', window.__confirms.at(-1) === 'Compact it now?');
        ok('and No sent nothing', !window.__calls.slice(mark).some((c) => c.path === '/v1/agents/a8/compact'));
        window.__confirmAnswer = true;
        // Yes: it starts in the background, and the card says it is running instead
        // of offering the button again (a second click got "Already compacted",
        // 2026-10-10).
        const compacting = { ...conv, title: 'Budget Tracker\'s conversation is being compacted', concern: 'started at 4:30 PM; summarising 310K tokens takes a few minutes, and the result goes to your chat',
          evidence: [], effect: { text: 'Nothing to do: it finishes by itself', usdPerMonth: 0, billing: 'api' }, action: { kind: 'open-agent', label: 'Details', agentId: 'a8' }, secondary: [], fingerprint: 'compacting:x' };
        window.__answer['POST /v1/agents/a8/compact'] = [{ status: 200, body: { background: true, message: 'Compaction of "Budget Tracker" started; summarising a 310K conversation can take several minutes. The result goes to the owner\'s chat and the token ledger.' } }];
        window.__override['/v1/recommendations'] = { items: [loop, card, compacting], dismissed: 0 };
        mark = window.__calls.length;
        document.querySelector('#fleetRecommended [data-rec="conversation:a8"] button.primary').click();
        await until(() => window.__calls.slice(mark).some((c) => c.method === 'POST' && c.path === '/v1/agents/a8/compact'));
        const running = await until(() => { const el = document.querySelector('#fleetRecommended [data-rec="conversation:a8"]'); return el?.textContent.includes('being compacted') && el; });
        ok('the card says it is being compacted', running.textContent.includes('the result goes to your chat'));
        ok('and offers no Compact button', ![...running.querySelectorAll('button')].some((b) => /Compact/.test(b.textContent)));
        window.__override['/v1/recommendations'] = { items: [loop, card, conv], dismissed: 0 };
        await loadRecommended('', true);
        // Not now on the card item: the card is cancelled and the item put away.
        mark = window.__calls.length;
        const nn = [...document.querySelectorAll('#fleetRecommended [data-rec="cheaper:a9"] button')].find((b) => b.textContent === 'Not now');
        nn.click();
        await until(() => window.__calls.slice(mark).some((c) => c.method === 'POST' && c.path === '/v1/recommendations/' + encodeURIComponent('cheaper:a9') + '/dismiss'));
        ok('its card cancelled first', window.__calls.slice(mark).some((c) => c.method === 'POST' && c.path === '/v1/proposals/c9/cancel'));
        // Details: the agent's sheet.
        window.__override['/v1/recommendations'] = { items: [loop], dismissed: 1 };
        await loadRecommended('', true);
        [...document.querySelectorAll('#fleetRecommended [data-rec="loop:ti_9"] button')].find((b) => b.textContent === 'Details').click();
        await until(() => v2AgentDlg.open);
        ok('Details opens the agent', v2AgentId === 'a1' && !fleetUsageDlg.open);
        v2Close();
        // Nothing to recommend: one quiet line.
        window.__override['/v1/recommendations'] = { items: [], dismissed: 0 };
        openFleetUsage();
        await until(() => document.getElementById('fleetRecommended').textContent.includes('Nothing to change right now'));
        fleetUsageDlg.close();
        // The agent's own items on its Usage tab; its "Details" there would only reopen the same tab.
        window.__override['/v1/agents/a1/recommendations'] = { items: [{ ...loop, secondary: [{ kind: 'open-usage', label: 'Details', agentId: 'a1' }] }] };
        openV2Agent('a1', 'usage');
        const tab = await until(() => document.querySelector('#v2RecBody .rec-item') && document.getElementById('v2RecBody'));
        ok('its items on its Usage tab', !tab.hidden && tab.textContent.includes('Homework Helper is stuck in a loop'));
        eq('no Details back to the same tab', [...tab.querySelectorAll('button')].map((b) => b.textContent), ['Pause the task', 'Not now']);
        v2Close();
      } finally {
        if (fleetUsageDlg.open) fleetUsageDlg.close(); if (v2AgentDlg.open) v2Close();
        window.__answer = {}; window.__confirmAnswer = true;
        delete window.__override['/v1/recommendations']; delete window.__override['/v1/agents/a1/recommendations']; v2RecCache.clear();
      }
    },
    alertsMoney: async () => {
      // Alerts keeps a live loop, a budget at 100% and today's spike — one line each, linked to its item — and orders an agent's lines by severity.
      // (It was also called alertsOrder, which silently replaced phase 3's scenario of that name.)
      const month = new Date().toISOString().slice(0, 7);
      // The page keeps an agent's Recommended list 30 s; one an earlier scenario left would hide this one's items.
      if (typeof v2RecCache !== 'undefined') v2RecCache.clear();
      try {
        await withAgents((a) => a.id === 'a1' ? { ...a, memoryCapHits: 3, diskOver: { bytes: 12e9, warnBytes: 10e9 },
            stuck: [{ id: 'ti_7', kind: 'task-failing', text: 'Scheduled task "Quiz" failed 9 runs in a row' }],
            spike: { at: new Date().toISOString(), tokens: 120e6, usual: 20e6 },
            budget: { scope: a.id, usd: 50, atLimit: 'warn', month, spent: 41, pct: 82, level: 80, resetsOn: 'next 1st', line: 'Used 82% of its $50 budget for this month ($41.00)' },
            spendStep: { every: 25, month, spent: 41, passed: 1, next: 50, line: 'Spent $41.00 in this month — you hear every $25 (next at $50)' } }
          : a.id === 'a2' ? { ...a, spike: { at: new Date().toISOString(), tokens: 60e6, usual: 10e6 } } : undefined);
        const keys = agentAttention(agents.find((x) => x.id === 'a1')).map((x) => x.key.split(':')[0]);
        eq('the loop first, then the spike, then the rest — not code order', keys, ['stuck', 'spike', 'memory', 'disk']);
        ok('the tooltip leads with the loop', tipText('Homework Helper').indexOf('Scheduled task "Quiz"') < tipText('Homework Helper').indexOf('120M tokens'));
        // A spike alone puts an agent under Alerts (spikes never reached Alerts before).
        const spike = agentAttention(agents.find((x) => x.id === 'a2'));
        ok("today's spike is an Alert: " + JSON.stringify(spike.map((x) => x.why)), spike.length === 1 && spike[0].why.includes('60M tokens in the last 24 hours') && spike[0].why.includes('about 6× its usual day') && spike[0].rec === 'spike:a2');
        v2SetView('attention'); await sleep(50);
        const sec = [...document.querySelectorAll('#v2groups .v2group')].find((g) => g.querySelector('h3').textContent.includes('Alerts'));
        ok('Soccer Schedule is under Alerts for its spike', [...sec.querySelectorAll('.v2agent .v2name')].some((n) => n.textContent === 'Soccer Schedule'));
        // With the budget at 100% it is an Alert, after the loop and before the spike.
        await withAgents((a) => a.id === 'a1' ? { ...a, stuck: [{ id: 'ti_7', kind: 'task-failing', text: 'Scheduled task "Quiz" failed 9 runs in a row' }],
          spike: { at: new Date().toISOString(), tokens: 120e6, usual: 20e6 }, memoryCapHits: 3,
          budget: { scope: a.id, usd: 50, atLimit: 'warn', month, spent: 55, pct: 110, level: 100, resetsOn: 'next 1st', line: 'Over its $50 budget for this month: $55.00 so far' } } : undefined);
        eq('loop, budget at 100%, spike, the rest', agentAttention(agents.find((x) => x.id === 'a1')).map((x) => x.key.split(':')[0]), ['stuck', 'budget', 'spike', 'memory', 'disk']);
        // The Overview's line links to the item, on the agent's Usage tab.
        window.__override['/v1/agents/a1/recommendations'] = { items: [{ id: 'loop:ti_7', kind: 'loop', agents: [{ id: 'a1', name: 'Homework Helper' }], title: 'Homework Helper is stuck in a loop', concern: 'Scheduled task "Quiz" failed 9 runs in a row', evidence: [], secondary: [], alert: true, rank: { group: 1, money: 0 }, fingerprint: 'ti_7' }] };
        openV2Agent('a1', 'overview');
        const link = await until(() => [...document.querySelectorAll('.v2why li')].find((li) => li.textContent.includes('Scheduled task "Quiz"'))?.querySelector('button'));
        ok('a Recommended link beside the loop line', link.textContent.includes('Recommended'));
        ok('none beside the memory line', ![...document.querySelectorAll('.v2why li')].find((li) => li.textContent.includes('memory cap'))?.querySelector('button'));
        link.click();
        const item = await until(() => document.querySelector('#v2RecBody [data-rec="loop:ti_7"]'));
        ok('it opens the Usage tab with the item marked', v2Tab === 'usage' && item.classList.contains('rec-focus'));
        v2Close();
      } finally { if (v2AgentDlg.open) v2Close(); delete window.__override['/v1/agents/a1/recommendations']; v2RecCache.clear(); await agentsCleanup(); }
    },
    accessAlerts: async () => {
      const line = 'It can still reach what it should not: old@example.org: removal still pending since 2026-10-01 (Sharing → Access)';
      try {
        await withAgents((a) => a.id === 'a1' ? { ...a, accessAlert: { key: 'access:google=old@example.org:stale-removal', line } } : undefined);
        const a = agents.find((x) => x.id === 'a1');
        const al = agentAttention(a).find((x) => x.key.startsWith('access:'));
        ok('an Alerts line for it', !!al && al.why === line);
        v2SetView('attention'); await sleep(50);
        const fine = [...document.querySelectorAll('#v2groups .v2group')].find((g) => g.querySelector('h3')?.textContent.includes('Fine'));
        ok('it is not among the fine ones', !fine || !fine.textContent.includes('Homework Helper'));
        ok('it is under Alerts', [...document.querySelectorAll('#v2groups .v2group')].some((g) => !g.querySelector('h3')?.textContent.includes('Fine') && g.textContent.includes('Homework Helper')));
      } finally { await agentsCleanup(); }
    },
    filesFolderRaceAndUploads: async () => {
      // Files (made-up data): a slow read of the folder left behind lands last (#94); a folder
      // named .openclaw-something is not OpenClaw's state (#117); each failed upload's reason
      // stays after the folder is drawn again (#118).
      const realFetch = window.__reply;
      let release; const held = window.__heldReply((r) => { release = r; });
      let holdOld = true;
      window.__intercept('GET /v1/agents/a1/fs', async (input, init = {}) => {
        const url = String(typeof input === 'string' ? input : input.url);
        const [path, qs] = url.split('?');
        if (path === '/v1/agents/a1/fs' && (init.method || 'GET').toUpperCase() === 'GET') {
          const p = new URLSearchParams(qs || '').get('path') || '';

          if (p === 'old' && holdOld) { holdOld = false; await held; }
          const entries = [{ name: 'in-' + (p || 'home').replace(/\W/g, '-') + '.md', type: 'file', size: 1, mtime: '' }];
          return new Response(JSON.stringify({ path: p, entries }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return realFetch(input, init);
      });
      try {
        openV2Agent('a1', 'files');
        await until(() => $('v2Files')?.textContent.includes('in-home.md'));
        const slow = v2LoadFiles('a1', 'old');
        await until(() => !holdOld);
        await v2LoadFiles('a1', 'new');
        release(); await slow; await sleep(50);
        ok('the folder opened last stays shown: ' + $('v2Files').textContent.slice(0, 120), $('v2Files').textContent.includes('in-new.md') && !$('v2Files').textContent.includes('in-old.md'));
        eq('and is the one remembered', v2FilesPath.get('a1'), 'new');
        await v2LoadFiles('a1', '.openclaw-notes');
        ok('uploads are offered in .openclaw-notes', !!byText('#v2Files button', 'Upload'));
        await v2LoadFiles('a1', '.openclaw');
        ok('but not in .openclaw itself', !byText('#v2Files button', 'Upload'));
        await v2LoadFiles('a1', 'inbox');
        window.__answer = { 'PUT /v1/agents/a1/fs/file': [{ status: 413, body: { error: 'Too big (300 MB; the limit is 200 MB — HATCHABOT_FILE_MAX_MB).' } }, { status: 200, body: { ok: true } }] };
        await v2UploadFiles('a1', 'inbox', [new File(['x'], 'huge.zip'), new File(['y'], 'notes.txt')]);
        const note = $('v2UploadNote');
        ok('the count and the reason, after the redraw: ' + note.textContent, !note.hidden && note.textContent.includes('1 of 2 uploaded') && note.textContent.includes('huge.zip: Too big (300 MB'));
      } finally { window.__reply = realFetch; release?.(); window.__answer = {}; if (v2AgentDlg.open) v2Close(); v2FilesPath.delete('a1'); }
    },
    suggestionsDoNotCoverSecondFactor: async () => {
      const h = auditHold(), manager = agents.find(a => a.ops);
      let asking;
      window.__answer = { 'POST /v1/ops-agent/suggest': [{ body: { asked: true, agentId: manager.id, slug: manager.slug } }] };
      try {
        if (consoleDlg.open) closeConsole();
        h.once('/v1/ops-agent/suggest', 'POST');
        asking = askOpsSuggest(); await until(() => h.held.length === 1);
        sfDlg.showModal();
        await h.free(); await asking;
        ok('a completed suggestion does not cover an in-progress second factor', sfDlg.open && !consoleDlg.open);
      } finally {
        await h.free(); await asking; window.__answer = {};
        if (sfDlg.open) sfDlg.close(); if (consoleDlg.open) closeConsole();
      }
    },
    inspectorKeepsTheNewAgentAfterErrors: async () => {
      const h = auditHold();
      window.__answer = { 'GET /v1/agents/a1/inspect': [{ status: 500, body: { error: 'Old archive is unavailable' } }] };
      window.__override['/v1/agents/a2/inspect'] = { files: [{ name: 'AGENTS.md', bytes: 12 }], transcriptTurns: 0 };
      try {
        h.once('/v1/agents/a1/inspect', 'GET');
        const old = openInspect('a1', 'First archived agent'); await until(() => h.held.length === 1);
        await openInspect('a2', 'Second archived agent');
        await h.free(); await old;
        ok('the new archive keeps its file list after an old error', $('inspFileList').textContent.includes('AGENTS.md'));
        ok('the old error cannot replace a different archive', !$('inspFileList').textContent.includes('Old archive'));
      } finally {
        await h.free(); window.__answer = {}; delete window.__override['/v1/agents/a2/inspect'];
        if (inspectDlg.open) inspectDlg.close();
      }
    },
    reportWaitsForRegistration: async () => {
      eq('footer click before start leaves the report closed', window.__earlyReportClick, [true, false]);
      scenarioReply('GET /v1/problem-reports', []);
      $('v2ReportLink').click();
      try { ok('the registered footer opens Report a problem', $('reportDlg').open); }
      finally { if ($('reportDlg').open) $('reportDlg').close(); }
    },
    reportOpeningAndCreationKeepNewerWork: async () => {
      const h = auditHold();
      const person = pagePerson;
      const draft = (id, title) => ({ id, title, body: 'Synthetic report body', by: 'person', createdAt: new Date().toISOString() });
      window.__override['/v1/problem-reports'] = [];
      for (const id of ['report-old', 'report-new']) window.__override['/v1/problem-reports/' + id] = draft(id, id);
      try {
        h.once('/v1/problem-reports', 'GET');
        const first = openReport('report-old'); await until(() => h.held.length === 1);
        await openReport('report-new');
        await h.free(); await first;
        eq('an older opening cannot replace the newly chosen report', reportCur?.id, 'report-new');
        await openReport();
        $('reportTitle').value = 'First report'; $('reportWhat').value = 'First details';
        window.__answer = { 'POST /v1/problem-reports': [{ body: draft('created-old', 'First report') }] };
        h.once('/v1/problem-reports', 'POST');
        const creating = reportCreate(); await until(() => h.held.length === 1);
        await openReport();
        $('reportTitle').value = 'New report'; $('reportWhat').value = 'New details';
        await h.free(); await creating;
        eq('an older creation cannot erase the new form', [$('reportTitle').value, $('reportWhat').value], ['New report', 'New details']);
        ok('the new form stays open', !$('reportForm').hidden && $('reportReview').hidden);
        reportPaint(draft('report-old', 'Old account report'));
        $('reportBody').value = 'Edited before switching accounts';
        window.__answer = { 'PATCH /v1/problem-reports/report-old': [{ body: draft('report-old', 'Old account report') }] };
        h.once('/v1/problem-reports/report-old', 'PATCH');
        const saving = reportSaveEdits(); await until(() => h.held.length === 1);
        pagePerson = 'another-fixture-account'; latest('report'); reportCur = null;
        await h.free();
        eq('a save from another account cannot continue to copy or export', await saving, null);
      } finally {
        await h.free(); window.__answer = {};
        for (const path of ['/v1/problem-reports', '/v1/problem-reports/report-old', '/v1/problem-reports/report-new']) delete window.__override[path];
        if (reportDlg.open) reportDlg.close();
        reportCur = null; latest('report'); $('reportTitle').value = ''; $('reportWhat').value = '';
        pagePerson = person;
      }
    },
    reportDraftRaceAndDiscard: async () => {
      // Report a problem (made-up drafts): the draft clicked last is the one shown, even when the
      // first one's load comes back later (#146); a discard that failed keeps the draft (#145).
      const A = 'aa11bb22-3333-4444-8555-000000000001', B = 'aa11bb22-3333-4444-8555-000000000002';
      const view = (id, title) => ({ id, title, body: '### What happened\nIt stopped.', createdAt: new Date().toISOString(), by: 'person',
        issueUrl: 'https://github.com/hatchabot/hatchabot/issues/new?labels=field-report', trimmed: false, fileName: 'hatchabot-report-x.md' });
      window.__override['/v1/problem-reports'] = [];
      window.__override['/v1/problem-reports/' + A] = view(A, 'Backups stopped');
      window.__override['/v1/problem-reports/' + B] = view(B, 'Uploads fail');
      const realFetch = window.__reply;
      let release; const held = window.__heldReply((r) => { release = r; });
      let holdA = true;
      window.__intercept(`GET /v1/problem-reports/${A}`, async (input, init = {}) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        if (path === '/v1/problem-reports/' + A && (init.method || 'GET').toUpperCase() === 'GET' && holdA) { holdA = false; await held; }
        return realFetch(input, init);
      });
      try {
        await openReport();
        const slow = reportShow(A);
        await until(() => !holdA);
        await reportShow(B);
        release(); await slow;
        eq('the draft chosen last is shown', $('reportRTitle').value, 'Uploads fail');
        eq('and is the one acted on', reportCur?.id, B);
        window.__confirmAnswer = true;
        window.__answer = { ['DELETE /v1/problem-reports/' + B]: [{ status: 500, body: { error: 'database is locked' } }, { status: 404, body: { error: 'Not found' } }] };
        await reportDiscard();
        ok('a failed discard keeps the draft shown', reportCur?.id === B && !$('reportReview').hidden);
        ok('and says so: ' + $('toastBox').textContent, $('toastBox').textContent.includes('not discarded') && $('toastBox').textContent.includes('database is locked'));
        await reportDiscard();
        ok('one already gone counts as discarded', reportCur === null && $('reportReview').hidden);
      } finally {
        window.__reply = realFetch; release?.(); window.__answer = {}; window.__confirmAnswer = true;
        for (const k of ['/v1/problem-reports', '/v1/problem-reports/' + A, '/v1/problem-reports/' + B]) delete window.__override[k];
        if (reportDlg.open) reportDlg.close();
      }
    },
    channelSetupKeepsNewOpening: async () => {
      const h = auditHold(), fields = chanFields;
      chanFields = [{ kind: 'discord', label: 'Discord', fields: [{ key: 'botToken', label: 'Bot token', pattern: '^.+$', help: 'Fixture credential' }] }];
      window.__override['/v1/discord-bots'] = { bots: [] };
      window.__answer = { 'POST /v1/agents/a1/channels/discord': [{ body: { displayName: 'Fixture bot', atNextStart: true } }] };
      try {
        await openChanSetup('a1', 'discord'); $('chanF-botToken').value = 'made-up-first-credential';
        h.once('/v1/agents/a1/channels/discord', 'POST');
        const connecting = chanConnect($('chanGo')); await until(() => h.held.length === 1);
        chanDlg.close(); await openChanSetup('a2', 'discord');
        $('chanF-botToken').value = 'made-up-second-credential';
        chanDlg.dispatchEvent(new Event('close'));
        eq('an old close event preserves new credentials', $('chanF-botToken').value, 'made-up-second-credential');
        await h.free(); await connecting;
        ok('the second agent setup title remains', $('chanTitle').textContent.includes(v2Find('a2').name));
        eq('an old successful connection preserves the new form', $('chanF-botToken')?.value, 'made-up-second-credential');
        ok('the new Connect action remains available', !$('chanGo').hidden && !$('chanGo').disabled);
      } finally {
        await h.free(); window.__answer = {}; chanFields = fields;
        delete window.__override['/v1/discord-bots']; clearInterval(chanWatch); chanWatch = null;
        if (chanDlg.open) chanDlg.close();
      }
    },
    chanRestoreOnlyNotOffered: async () => {
      // A spare kept for an archived agent a copy of which may answer on it (restoreOnly, HB-1766): not
      // in the connect dialog's parked list, and in Settings → Messaging under its own heading (made-up bots).
      const fields = chanFields;
      chanFields = [{ kind: 'discord', label: 'Discord', fields: [{ key: 'botToken', label: 'Bot token', pattern: '^.+$', help: 'Fixture credential' }] }];
      window.__override['/v1/discord-bots'] = { bots: [
        { applicationId: 'app-kept-for-copy', botName: 'Pantry helper', mine: true, shared: false, servers: [], warnings: [], archivedFor: 'a2', restoreOnly: true },
        { applicationId: 'app-kept', botName: 'Garden helper', mine: true, shared: false, servers: [], warnings: [], archivedFor: 'a3' },
        { applicationId: 'app-free', botName: 'Porch helper', mine: true, shared: false, servers: [], warnings: [] },
      ], inUse: [], availableBots: 1 };
      try {
        await openChanSetup('a1', 'discord');
        await until(() => chanDlg.open && $('chanPooled'));
        const offered = [...$('chanPooled').options].map((o) => o.value).filter(Boolean);
        eq('the dialog offers the free and the plainly kept bot, not the one kept for its restore alone', offered, ['app-kept', 'app-free']);
        chanDlg.close();
        await loadPoolPane('discord');
        const pane = $('dpoolList').textContent;
        ok('Settings lists it under its own heading: ' + pane.slice(0, 200), pane.includes('Kept for an archived agent’s restore alone') && pane.includes('Pantry helper'));
        ok('the plain heading keeps the other', pane.includes('another agent may take it first') && pane.includes('Garden helper'));
      } finally {
        chanFields = fields;
        delete window.__override['/v1/discord-bots']; clearInterval(chanWatch); chanWatch = null;
        if (chanDlg.open) chanDlg.close();
      }
    },
    chanConnectorsRetry: async () => {
      // The connector list failing once is not kept: trying again works without a reload (#144).
      const [first] = agents.filter((x) => x.name && !x.ops);
      window.__override['/v1/discord-bots'] = { bots: [] };
      chanFields = undefined;
      try {
        window.__answer = { 'GET /v1/channels/connectors': [{ status: 503, body: { error: 'busy' } }] };
        await openChanSetup(first.id, 'discord');
        ok('told to try again: ' + $('toastBox').textContent, $('toastBox').textContent.includes('try again') && !chanDlg.open);
        window.__override['/v1/channels/connectors'] = [{ kind: 'discord', label: 'Discord', fields: [{ key: 'botToken', label: 'Bot token', pattern: '^.{20,}$', help: 'token' }] }];
        await openChanSetup(first.id, 'discord');
        await until(() => chanDlg.open);
        ok('the second try opens the steps', chanDlg.open && $('chanBody').textContent.includes(first.name));
      } finally {
        window.__answer = {}; chanFields = undefined;
        delete window.__override['/v1/discord-bots']; delete window.__override['/v1/channels/connectors'];
        if (chanDlg.open) chanDlg.close();
      }
    },
  });
  // Alerts: an offline chat app's bot; the problem report: kept until it is discarded, and what is typed during a save (made-up data).
  Object.assign(T, {
    healthOfflineChatNotSlow: async () => {
      // A Discord or Slack bot offline degrades health; Alerts says that, not "slow to respond" (regression audit, 2026-10-22).
      const off = v2HealthProblems({ reachable: true, status: 'degraded', ok: true, disconnected: ['discord'] });
      ok('says Discord is not connected: ' + off.join(' | '), off.includes('Discord is not connected'));
      ok('and not that it is slow', !off.some((x) => x.includes('slow to respond')));
      const slow = v2HealthProblems({ reachable: true, status: 'degraded', eventLoop: { degraded: true, reasons: ['lag'] }, disconnected: ['slack'] });
      ok('a slow event loop still says slow', slow.some((x) => x.includes('slow to respond (lag)')) && slow.includes('Slack is not connected'));
      const bare = v2HealthProblems({ reachable: true, status: 'degraded' });
      ok('degraded with no other cause still says something', bare.some((x) => x.includes('slow to respond')));
    },
    reportSaveAndDiscardKeepWhatCameAfter: async () => {
      scenarioReply('DELETE /v1/problem-reports/r-a', { ok: true });
      // HB-0585: what is typed while a save is under way is kept, and saved too before it goes on.
      // HB-0586: discarding A leaves B, opened while A was deleted.
      const h = auditHold();
      const toastText = () => $('toastBox').textContent;
      const draft = (id, title, body) => ({ id, title, body, ownerId: 'o1', by: 'person', createdAt: new Date().toISOString(), issueUrl: 'https://example.com/' + id, fileName: id + '.md' });
      try {
        reportPaint(draft('r-a', 'Draft A', 'It stopped.'));
        $('reportBody').value = 'It stopped on home-server.';
        window.__answer = { 'PATCH /v1/problem-reports/r-a': [
          { body: draft('r-a', 'Draft A', 'It stopped on {name}.') }, { body: draft('r-a', 'Draft A', 'It stopped on {name}. Typed while it saved.') }] };
        const patches = calls('PATCH', /\/v1\/problem-reports\/r-a$/).length;
        h.once('/v1/problem-reports/r-a', 'PATCH');
        const rs = reportSaveEdits();
        await until(() => h.held.length === 1);
        $('reportBody').value = 'It stopped on home-server. Typed while it saved.';
        await h.free();
        const r = await rs;
        eq('the words typed while it saved are saved too', calls('PATCH', /\/v1\/problem-reports\/r-a$/).slice(patches).map((c) => c.body.body),
          ['It stopped on home-server.', 'It stopped on home-server. Typed while it saved.']);
        eq('what Copy or GitHub goes on with is the newest, masked', r && r.body, 'It stopped on {name}. Typed while it saved.');
        eq('and the field shows it', $('reportBody').value, 'It stopped on {name}. Typed while it saved.');
        ok('the masking is said: ' + toastText(), toastText().includes('the report shows what will be sent'));
        // Discard A; B is opened, and typed in, while A is deleted.
        window.__confirmAnswer = true;
        const b = draft('r-b', 'Draft B', 'body of B');
        window.__override['/v1/problem-reports/r-b'] = b;
        const { id, title, by, createdAt, ownerId } = b;
        window.__answer['GET /v1/problem-reports'] = [{ body: [{ id, title, by, createdAt, ownerId }] }];
        h.once('/v1/problem-reports/r-a', 'DELETE');
        const gone = reportDiscard();
        await until(() => h.held.length === 1);
        await reportShow('r-b');
        $('reportBody').value = 'B, being typed';
        await h.free(); await gone;
        eq('B stays the draft shown', reportCur && reportCur.id, 'r-b');
        ok('its review open', !$('reportReview').hidden);
        eq('with what is typed in it', $('reportBody').value, 'B, being typed');
        ok('A was deleted', calls('DELETE', /\/v1\/problem-reports\/r-a$/).length >= 1);
      } finally {
        await h.free(); window.__answer = {}; window.__confirmAnswer = true;
        delete window.__override['/v1/problem-reports/r-b'];
        reportCur = null; latest('report'); $('reportBody').value = '';
        if (reportDlg.open) reportDlg.close();
      }
    },
    reportOpenedStaysListed: async () => {
      // HB-0437: Open on GitHub is not Submit, so the report stays reachable, marked, until it is discarded.
      const iso = new Date(Date.now() - 3600e3).toISOString();
      const row = { id: 'bb22cc33-4444-4555-8666-777788889999', title: 'Backups stopped', body: 'It stopped.', createdAt: iso, by: 'agent', sentAt: iso, issueUrl: 'https://github.com/hatchabot/hatchabot/issues/new' };
      window.__override['/v1/problem-reports'] = [row, { ...row, id: 'cc33dd44-5555-4666-8777-888899990000', title: 'Unsent one', sentAt: undefined }];
      window.__override['/v1/problem-reports/' + row.id] = row;
      try {
        await openReport();
        const rows = [...document.querySelectorAll('#reportDrafts .reportdraft')];
        eq('both are listed, the unsent first', rows.map((b) => b.querySelector('.grow').textContent), ['Unsent one', 'Backups stopped']);
        ok('the opened one is marked: ' + rows[1].textContent, rows[1].textContent.includes('opened on GitHub'));
        ok('the unsent one is not', !rows[0].textContent.includes('opened on GitHub'));
        rows[1].click();
        await until(() => !$('reportReview').hidden);
        ok('it can be opened, and says what it is', $('reportReviewNote').textContent.includes('You opened this on GitHub'));
        eq('with its text', $('reportBody').value, 'It stopped.');
      } finally {
        if (reportDlg.open) reportDlg.close();
        delete window.__override['/v1/problem-reports']; delete window.__override['/v1/problem-reports/' + row.id];
      }
    },
  });
