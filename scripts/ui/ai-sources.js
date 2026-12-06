  // Settings → AI (made-up data): AI sources and their edits, extra models, costs, sharing one on an invite,
  // moving agents to another, Recover context.
  Object.assign(T, {
    auditSpendUnpriced: async () => {
      // #062: tokens on a model with no known price are never $0 in Spend over time.
      const box = document.createElement('div');
      const chart = (cost) => ({ range: 'day', bucketHours: 1, planShare: 0, monthly: cost * 30, models: cost ? [{ model: 'claude-sonnet-5', cost }] : [], choices: [],
        buckets: [{ at: new Date(Date.now() - 3600e3).toISOString(), input: cost, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 2e6 }],
        totals: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, cost, tokens: 2e6 }, unpriced: { tokens: 1e6, models: ['made-up-cloud-model'] } });
      try {
        window.__override['/v1/usage/spend'] = chart(0);
        box.innerHTML = spendChartBox(''); document.body.append(box);
        await loadSpendCharts(box);
        const pie = await until(() => box.querySelector('svg[aria-label="What it went on"]'));
        ok('nothing priced: "No price", not $0.00 — ' + pie.textContent.trim(), pie.textContent.includes('No price') && !pie.textContent.includes('$0.00'));
        ok('it names the model and the amount is unknown', box.textContent.includes('made-up-cloud-model') && box.textContent.includes('no price known') && box.textContent.includes('the amount is unknown'));
        window.__override['/v1/usage/spend'] = chart(4.2);
        await loadSpendCharts(box);
        await until(() => box.querySelector('svg[aria-label="What it went on"]')?.textContent.includes('$4.20+'));
        ok('part priced: only part of it', box.textContent.includes('only part of it') && box.textContent.includes('+ a month at this pace'));
      } finally { box.remove(); delete window.__override['/v1/usage/spend']; }
    },
    costChartsFollowThePoll: async () => {
      // HB-0474: the poll reads the AI sources' Costs charts again, at most once a minute, and only those in sight
      // (an open drawer, on screen); one that fails keeps the chart drawn, with a note.
      const now = Date.now(), H = 3600e3;
      window.__override['/v1/usage/spend'] = { range: 'week', bucketHours: 3, planShare: 0, monthly: 0, models: [{ model: 'claude-sonnet-5', cost: 8 }], choices: [],
        buckets: Array.from({ length: 56 }, (_, i) => ({ at: new Date(now - (56 - i) * 3 * H).toISOString(), cacheWrite: 0.1, cacheRead: 0.02, output: 0.02, input: 0.003, tokens: 2e5 })),
        totals: { cacheWrite: 5.6, cacheRead: 1.1, output: 1.1, input: 0.2, cost: 8, tokens: 11e6 } };
      const asked = () => calls('GET', /\/v1\/usage\/spend$/).length;
      const poll = async () => { const n = asked(); aiChartsAt = Date.now() - 61000; await loadSourceUsage(); await sleep(150); return asked() - n; };
      try {
        openAiDlg('ai');
        const box = await until(() => document.querySelector('#aiList details.srcspend[open] .spendchart svg') && document.querySelector('#aiList details.srcspend[open]'));
        const chart = box.querySelector('.spendchart'), shown = () => document.querySelectorAll('#aiList details.srcspend[open] .spendchart').length;
        box.scrollIntoView({ block: 'center' });
        await sleep(100);
        let n = asked();
        await loadSourceUsage();
        await sleep(100);
        eq('within a minute of drawing: not again', asked(), n);
        const read = await poll();
        ok('a minute on, the poll reads the one in sight again: ' + read, read >= 1 && read <= shown());
        // Folded: not read, though it was drawn.
        box.open = false; await sleep(50);
        eq('a folded drawer: not read', await poll(), 0);
        box.open = true; await until(() => chart.querySelector('svg')); box.scrollIntoView({ block: 'center' }); await sleep(100);
        // Out of sight: scrolled away inside the dialog, or the dialog shut.
        const pad = document.createElement('div'); pad.style.height = '4000px'; $('aiList').prepend(pad);
        box.scrollIntoView({ block: 'center' }); pad.scrollIntoView({ block: 'start' }); await sleep(100);
        eq('scrolled out of sight: not read', await poll(), 0);
        pad.remove(); box.scrollIntoView({ block: 'center' }); await sleep(100);
        // A read again that fails: the chart stays, with a note.
        window.__answer = { 'GET /v1/usage/spend': Array.from({ length: shown() }, () => ({ status: 500, body: { error: 'The usage could not be read.' } })) };
        await poll();
        await until(() => chart.querySelector('.spendstale'));
        ok('the chart is still drawn', !!chart.querySelector('svg'));
        ok('with a note: ' + chart.querySelector('.spendstale').textContent, /The usage could not be read/.test(chart.querySelector('.spendstale').textContent));
        window.__answer = {};
        await poll();
        await until(() => !chart.querySelector('.spendstale'));
        ok('read again: the note goes', !chart.querySelector('.spendstale') && !!chart.querySelector('svg'));
        aiDlg.close();
        n = asked(); aiChartsAt = 0;
        await loadSourceUsage();
        await sleep(100);
        eq('with Settings closed, not at all', asked(), n);
      } finally { window.__answer = {}; delete window.__override['/v1/usage/spend']; if (aiDlg.open) aiDlg.close(); }
    },
    inviteSharesOnlyWhenNeeded: async () => {
      // HB-0408: the tick is met by a source already shared, and it says what it did.
      const was = profiles;
      const key = { vendor: 'anthropic', kind: 'api_key', credential: 'api-key', mine: true, model: 'claude-sonnet-5', models: [], inUse: { mine: 0, others: 0 } };
      const A = { ...key, id: 'pA', name: 'Household key', shared: true }, B = { ...key, id: 'pB', name: 'Spare key', shared: false };
      const patches = () => calls('PATCH', /\/v1\/ai-profiles\/p[AB]$/);
      const invite = async (list) => {
        window.__override['/v1/ai-profiles'] = list;
        window.__answer = { ...window.__answer, 'POST /v1/local-accounts': [{ body: { claimPath: '/claim/made-up' } }] };
        $('acctNewUser').value = 'newcomer'; $('acctShareSource').checked = true;
        await addAccount(document.createElement('button'));
        return $('acctInviteNote').textContent;
      };
      try {
        let before = patches().length;
        const already = await invite([A, B]);
        eq('one already shared: nothing more is shared', patches().length, before);
        ok('and it says which: ' + already, already.includes('Household key') && already.includes('already shared'));
        before = patches().length;
        const shared = await invite([B]);
        eq('none shared: the one is shared', patches().slice(before).map((c) => [c.path, c.body]), [['/v1/ai-profiles/pB', { shared: true }]]);
        ok('and it is named: ' + shared, shared.includes('Spare key') && shared.includes('now shared'));
        before = patches().length;
        const none = await invite([{ ...B, credential: 'machine-login' }]);
        eq('a machine login is not shared', patches().length, before);
        ok('and it says nothing could be: ' + none, none.includes('No AI source was shared'));
        // Review of HB-0408: a machine login shared before the server refused that is one a new account cannot use.
        const login = { ...A, credential: 'machine-login', kind: 'subscription', name: 'Machine login' };
        before = patches().length;
        const past = await invite([login, B]);
        eq('a shared machine login does not count: the key is shared', patches().slice(before).map((c) => [c.path, c.body]), [['/v1/ai-profiles/pB', { shared: true }]]);
        ok('and the note does not offer the login: ' + past, past.includes('Spare key') && !past.includes('Machine login'));
        before = patches().length;
        const alone = await invite([login]);
        eq('alone, nothing is shared', patches().length, before);
        ok('and it says they have none: ' + alone, alone.includes('No AI source was shared') && !alone.includes('They can use'));
        window.__answer['PATCH /v1/ai-profiles/pB'] = [{ status: 400, body: { error: 'Refused for the test.' } }];
        const refused = await invite([B]);
        ok('a refused share says so: ' + refused, refused.includes('could not be shared') && refused.includes('Refused for the test.') && refused.includes('Spare key'));
      } finally {
        delete window.__override['/v1/ai-profiles']; window.__answer = {}; profiles = was;
        $('acctNewUser').value = ''; $('acctInviteNote').textContent = ''; $('acctInviteOut').style.display = 'none';
        await refresh(true);
      }
    },
    aiSourceEditsSurviveThePoll: async () => {
      // HB-0410: the poll's usage figures no longer rebuild the rows; any other redraw keeps an unsaved edit.
      const p = profiles.find((x) => x.mine !== false);
      const saved = { avail: availableModels[p.id], model: p.model, models: p.models };
      availableModels[p.id] = ['claude-sonnet-5', 'claude-opus-4-8', 'claude-haiku-4-5'];
      p.model = 'claude-sonnet-5'; p.models = [];
      try {
        renderAiList();
        const row = () => $('aiModel-' + p.id).closest('.pair');
        const first = row();
        $('aiModel-' + p.id).value = 'claude-opus-4-8'; renderExtras(p.id);
        const drawer = first.querySelector('details.srcspend'); drawer.open = false;
        await loadSourceUsage();
        ok('the poll leaves the row in place', row() === first);
        eq('the chosen default stays', $('aiModel-' + p.id).value, 'claude-opus-4-8');
        // The usage line still moves with the poll: a source being refused says so.
        window.__override['/v1/ai-profiles/usage'] = { sampledAt: new Date().toISOString(), sources: [{ id: p.id, status: 'limited', limitedSince: new Date().toISOString() }] };
        await loadSourceUsage();
        ok('the usage line follows the poll', $('aiUsage-' + p.id).textContent.includes('Rate-limited'));
        delete window.__override['/v1/ai-profiles/usage'];
        await loadSourceUsage();
        ok('and clears', !$('aiUsage-' + p.id).textContent.includes('Rate-limited'));
        // Any other redraw (another row's Save, a model list arriving) keeps the edit too.
        renderAiList();
        eq('a full redraw keeps the unsaved default', $('aiModel-' + p.id).value, 'claude-opus-4-8');
        // A list the server moved is not an edit: it shows.
        $('aiModel-' + p.id).value = 'claude-sonnet-5'; renderExtras(p.id); renderAiList();
        p.models = ['claude-haiku-4-5']; renderAiList();
        ok('a value the server moved shows', $('aiModels-' + p.id).value === 'claude-haiku-4-5');
        // Save sends the edit, and the row then shows what the server holds.
        $('aiModels-' + p.id).value = ''; renderExtras(p.id);
        const n = calls('PATCH', /\/v1\/ai-profiles\//).length;
        const list = await (await fetch('/v1/ai-profiles')).json();
        window.__override['/v1/ai-profiles'] = list.map((x) => x.id === p.id ? { ...x, model: 'claude-sonnet-5', models: ['claude-sonnet-5'] } : x);
        await saveAiProfile(p.id);
        eq('Save sent the edit', calls('PATCH', /\/v1\/ai-profiles\//).slice(n).map((c) => c.body.models), [['claude-sonnet-5']]);
        eq('after Save the row is not an edit', aiRowEdits(), {});
      } finally {
        delete window.__override['/v1/ai-profiles']; delete window.__override['/v1/ai-profiles/usage'];
        await refresh(true);
        const q = profiles.find((x) => x.id === p.id);
        availableModels[p.id] = saved.avail; Object.assign(q, { model: saved.model, models: saved.models });
        try { localStorage.removeItem('hb-src-spend-folded:' + p.id); } catch {} // the drawer folded above, remembered by its toggle
        aiRowsDrawn = {}; renderAiList();
      }
    },
    aiSourceErrorsBesideTheControl: async () => {
      // HB-0442: a refusal shows on the row or tab in use, not in a closed drawer of another tab.
      const shown = (id) => !!$(id).offsetParent && $(id).textContent;
      const p = profiles.find((x) => x.mine !== false);
      try {
        await openAiDlg('ai');
        window.__answer = { ['PATCH /v1/ai-profiles/' + p.id]: [{ status: 400, body: { error: 'Refused share, for the test.' } }] };
        await shareAiProfile(p.id, !p.shared, false);
        eq('a refused share shows on its row', shown('aiRowErr-' + p.id), 'Refused share, for the test.');
        ok('and the closed drawer holds nothing', !$('aiErr').textContent);
        $('aiModel-' + p.id).value = '';
        await saveAiProfile(p.id);
        eq('a blank default model says so on its row', shown('aiRowErr-' + p.id), 'Default model is required.');
        renderAiList(); // the edit stays, as any edit does
        $('aiModel-' + p.id).value = p.model;
        window.__answer['PATCH /v1/ai-profiles/' + p.id] = [{ status: 400, body: { error: 'Refused save, for the test.' } }];
        await saveAiProfile(p.id);
        eq('a refused Save shows on its row', shown('aiRowErr-' + p.id), 'Refused save, for the test.');
        showTab('security');
        window.__answer['POST /v1/cli-tokens'] = [{ status: 403, body: { error: 'Refused token, for the test.' } }];
        await newCliToken();
        eq('a failed New token shows in its own tab', shown('cliTokenErr'), 'Refused token, for the test.');
      } finally { window.__answer = {}; showTab('ai'); aiDlg.close(); aiRowsDrawn = {}; renderAiList(); }
    },
    moveAgentsSkipsStayReadable: async () => {
      // HB-0445: every skip and its reason stays on screen, with what is left to move.
      const list = await (await fetch('/v1/agents')).json();
      const was = profiles;
      const other = { ...profiles[0], id: 'pOther', name: 'Spare key', shared: false, defaultSource: false };
      profiles = [...profiles, other];
      window.__override['/v1/ai-profiles'] = profiles;
      try {
        await refresh(true);
        moveAgentsToSource('pOther', 'Spare key');
        const boxes = () => [...document.querySelectorAll('.moveSourceCb')];
        const n = boxes().length;
        boxes().slice(0, 3).forEach((cb) => { cb.checked = true; });
        const [moved, a, b] = boxes().slice(0, 3).map((cb) => list.find((x) => x.id === cb.dataset.id));
        window.__answer = { 'POST /v1/ai-profiles/pOther/adopt-agents': [{ body: { switched: 1, rebuilding: 0, skipped: [{ name: a.name, reason: 'busy, for the test' }, { name: b.name, reason: 'too new, for the test' }] } }] };
        window.__override['/v1/agents'] = list.map((x) => x.id === moved.id ? { ...x, aiProfileId: 'pOther' } : x);
        await moveAgentsApply(false);
        ok('the dialog stays open', moveSourceDlg.open);
        const said = $('moveSourceErr').textContent;
        ok('the summary and both skips are there: ' + said, said.includes('1 switched') && said.includes(a.name + ': busy, for the test') && said.includes(b.name + ': too new, for the test'));
        eq('what moved has left the list', boxes().length, n - 1);
        // With nothing skipped it closes, as before.
        boxes()[0].checked = true;
        window.__answer = { 'POST /v1/ai-profiles/pOther/adopt-agents': [{ body: { switched: 1, rebuilding: 0, skipped: [] } }] };
        await moveAgentsApply(false);
        ok('no skips: closed', !moveSourceDlg.open);
      } finally {
        if (moveSourceDlg.open) moveSourceDlg.close();
        window.__answer = {}; delete window.__override['/v1/agents']; delete window.__override['/v1/ai-profiles'];
        profiles = was; await refresh(true); renderAiList();
      }
    },
    aiSourceEditKeepsOnlyWhatChanged: async () => {
      // Review of HB-0410: an unsaved edit holds the field the person changed; the other follows the server, and Save does not write it back.
      const p = profiles.find((x) => x.mine !== false);
      const path = '/v1/ai-profiles/' + p.id;
      const base = await (await fetch('/v1/ai-profiles')).json();
      const server = (model, models) => { window.__override['/v1/ai-profiles'] = base.map((x) => x.id === p.id ? { ...x, model, models } : x); };
      const dflt = () => $('aiModel-' + p.id), extras = () => $('aiModels-' + p.id).value;
      try {
        window.__override[path + '/available-models'] = { models: ['m-default', 'm-other', 'm-old'], source: 'curated' };
        server('m-default', ['m-default', 'm-other', 'm-old']);
        await refresh(true);
        await openAiDlg('ai');
        await until(() => dflt().tagName === 'SELECT');
        eq('the row as drawn', [dflt().value, extras()], ['m-default', 'm-old,m-other']);
        // Only the default changes. That takes it out of the list on the page, which is not a change to the list.
        dflt().value = 'm-other'; dflt().dispatchEvent(new Event('change', { bubbles: true }));
        eq('one field in the edit', aiRowEdits()[p.id], { model: 'm-other' });
        // ⟳ Sync moves the list on the server: the old one must not come back over it.
        window.__override[path + '/available-models'] = { models: ['m-default', 'm-other', 'm-new'], source: 'runtime' };
        server('m-default', ['m-default', 'm-other', 'm-new']);
        await syncModels(p.id, 'A source');
        eq('after Sync: the edit stays, the list follows', [dflt().value, extras()], ['m-other', 'm-new']);
        // Save sends that list: no dropped model back, no new one lost.
        await saveAiProfile(p.id);
        const sent = applyModelDlg.open ? { model: applyModelState.model, extras: applyModelState.extras } : (() => { const b = calls('PATCH', new RegExp(path + '$')).at(-1).body; return { model: b.model, extras: b.models.slice(1) }; })();
        if (applyModelDlg.open) applyModelDlg.close();
        eq('Save carries the edit and the server list', sent, { model: 'm-other', extras: ['m-new'] });
        // The other way round: only the list changes; another device moves the default.
        aiRowsDrawn = {}; server('m-default', ['m-default', 'm-other', 'm-new']);
        await refresh(true); renderAiList();
        byText('#aiExtras-' + p.id + ' button', '×').click();
        const left = extras();
        ok('one bubble removed: ' + left, left.split(',').length === 1);
        eq('one field in the edit', Object.keys(aiRowEdits()[p.id]), ['models']);
        const keep = left;
        server(keep === 'm-new' ? 'm-other' : 'm-new', ['m-default', 'm-other', 'm-new']);
        await refresh(true); renderAiList();
        eq('the default follows the server', dflt().value, keep === 'm-new' ? 'm-other' : 'm-new');
        ok('the removal stays: ' + extras(), !extras().includes(keep === 'm-new' ? 'm-other' : 'm-new') && extras().includes(keep));
        const n = calls('PATCH', new RegExp(path + '$')).length;
        await saveAiProfile(p.id);
        eq('Save writes the server default, not the stale one', calls('PATCH', new RegExp(path + '$')).slice(n).map((c) => c.body.model), [keep === 'm-new' ? 'm-other' : 'm-new']);
      } finally {
        if (applyModelDlg.open) applyModelDlg.close();
        if (aiDlg.open) aiDlg.close();
        delete window.__override['/v1/ai-profiles']; delete window.__override[path + '/available-models'];
        delete availableModels[p.id]; delete staleModels[p.id];
        aiRowsDrawn = {}; await refresh(true); renderAiList();
      }
    },
    switchToSourceSaysRecoveryDidNotRun: async () => {
      // Review of HB-0411: "Recover context" does not reach an agent left down, and every surface says so and where the button is.
      const tax = agents.find((a) => a.name === 'Tax Filing');
      const toastText = () => document.getElementById('toastBox').textContent;
      const tells = (text) => /Recover context/.test(text) && /Personality/.test(text);
      for (const id of ['moveSourceRecover', 'faSourceRecover', 'migrateRecover']) ok('the box says it: ' + id, /stopped or sleeping agent is not recovered/i.test($(id).closest('label').textContent));
      const was = profiles;
      const other = { ...profiles[0], id: 'pOther', name: 'Spare key', shared: true, defaultSource: false };
      profiles = [...profiles, other];
      window.__override['/v1/ai-profiles'] = profiles;
      try {
        await refresh(true);
        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = cb.dataset.id === tax.id; });
        $('faAction').value = 'source'; faRenderAction();
        $('faSource').value = 'pOther';
        window.__answer = { 'POST /v1/ai-profiles/pOther/adopt-agents': [{ body: { switched: 1, rebuilding: 0, atNextStart: 1, notRecovered: 1, skipped: [] } }] };
        await faApply();
        await until(() => !$('faApplyBtn').disabled);
        ok('Bulk: ' + $('faResults').textContent, tells($('faResults').textContent));
        fleetActionsDlg.close();
        moveAgentsToSource('pOther', 'Spare key');
        document.querySelector('.moveSourceCb').checked = true;
        window.__answer = { 'POST /v1/ai-profiles/pOther/adopt-agents': [{ body: { switched: 1, rebuilding: 0, atNextStart: 1, notRecovered: 1, skipped: [] } }] };
        await moveAgentsApply(true);
        ok('Move agents here: ' + toastText(), tells(toastText()));
        migrateState = { id: 'p1', name: 'Old' };
        const opt = document.createElement('option'); opt.value = 'pOther'; $('migrateTo').replaceChildren(opt);
        window.__answer = { 'POST /v1/ai-profiles/p1/migrate-agents': [{ body: { switched: 2, agents: 2, otherAccounts: 0, rebuilding: 1, atNextStart: 1, notRecovered: 1, skipped: [] } }] };
        await runMigrate();
        ok('Migrate all: ' + toastText(), tells(toastText()));
      } finally {
        if (fleetActionsDlg.open) fleetActionsDlg.close();
        if (moveSourceDlg.open) moveSourceDlg.close();
        window.__answer = {}; delete window.__override['/v1/ai-profiles'];
        profiles = was; await refresh(true); renderAiList();
      }
    },
    aiExtrasEditIsWhatChanged: async () => {
      // Review of HB-0410: an edit to the list is what was added and removed, applied to the server's list as it is now.
      const p = profiles.find((x) => x.mine !== false);
      const path = '/v1/ai-profiles/' + p.id;
      const base = await (await fetch('/v1/ai-profiles')).json();
      const server = (models) => { window.__override['/v1/ai-profiles'] = base.map((x) => x.id === p.id ? { ...x, model: 'm-default', models } : x); };
      const extras = () => $('aiModels-' + p.id).value;
      const realFetch = window.fetch;
      const remove = (m) => $('aiExtras-' + p.id).querySelector('[data-remove="' + m + '"]').click();
      try {
        window.__override[path + '/available-models'] = { models: ['m-default', 'm-x', 'm-y'], source: 'curated' };
        server(['m-default', 'm-x', 'm-y']);
        await refresh(true);
        await openAiDlg('ai');
        await until(() => $('aiModel-' + p.id).tagName === 'SELECT');
        eq('as drawn', extras(), 'm-x,m-y');
        // The finding: remove one, then ⟳ Sync adds another.
        remove('m-x');
        eq('the edit', aiRowEdits()[p.id], { models: { add: [], remove: ['m-x'] } });
        window.__override[path + '/available-models'] = { models: ['m-default', 'm-x', 'm-y', 'm-w'], source: 'runtime' };
        server(['m-default', 'm-x', 'm-y', 'm-w']);
        await syncModels(p.id, 'A source');
        eq('Sync added it and the removal stands', extras().split(',').sort(), ['m-w', 'm-y']);
        const n = calls('PATCH', new RegExp(path + '$')).length;
        await saveAiProfile(p.id);
        eq('Save keeps what Sync added', calls('PATCH', new RegExp(path + '$')).slice(n).map((c) => c.body.models.slice().sort()), [['m-default', 'm-w', 'm-y']]);
        aiDlg.close();
        // An addition survives too, and one the server has since added is not doubled.
        window.__override[path + '/available-models'] = { models: ['m-default', 'm-y', 'm-w', 'm-z'], source: 'curated' };
        server(['m-default', 'm-y']);
        await refresh(true);
        aiRowsDrawn = {};
        await openAiDlg('ai');
        await until(() => $('aiModel-' + p.id).tagName === 'SELECT');
        $('aiExtras-' + p.id).querySelector('select[data-add]').value = 'm-z';
        $('aiExtras-' + p.id).querySelector('select[data-add]').dispatchEvent(new Event('change', { bubbles: true }));
        eq('the edit', aiRowEdits()[p.id], { models: { add: ['m-z'], remove: [] } });
        server(['m-default', 'm-y', 'm-z', 'm-w']);
        await refresh(true); renderAiList();
        eq('no double, and the server list follows', extras().split(',').sort(), ['m-w', 'm-y', 'm-z']);
        eq('and the edit is spent', aiRowEdits()[p.id], undefined);
        aiDlg.close();
        // The auto-clean, with an edit made before the model lists arrive.
        window.__override[path + '/available-models'] = { models: ['m-default', 'm-y'], stale: ['m-junk'], source: 'runtime' };
        server(['m-default', 'm-x', 'm-y', 'm-junk']);
        await refresh(true);
        aiRowsDrawn = {};
        let release;
        window.fetch = (input, init = {}) => {
          if ((init.method || 'GET') !== 'GET' || !String(input).endsWith(path + '/available-models')) return realFetch(input, init);
          window.fetch = realFetch;
          return new Promise((r) => { release = () => r(realFetch(input, init)); });
        };
        const opening = openAiDlg('ai');
        await until(() => release && $('aiExtras-' + p.id)?.querySelector('[data-remove="m-x"]'));
        remove('m-x');
        server(['m-default', 'm-x', 'm-y']); // what the clean's write leaves on the server
        release();
        await opening;
        eq('the clean stands and so does the removal', extras(), 'm-y');
      } finally {
        window.fetch = realFetch;
        if (applyModelDlg.open) applyModelDlg.close();
        if (aiDlg.open) aiDlg.close();
        delete window.__override['/v1/ai-profiles']; delete window.__override[path + '/available-models'];
        delete availableModels[p.id]; delete staleModels[p.id];
        aiRowsDrawn = {}; await refresh(true); renderAiList();
      }
    },
    aiExtrasOnePerModelAndFull: async () => {
      // HB-0669: the add menu offers one id per model and says when the list is full; Sync adds only what fits.
      const p = profiles.find((x) => x.mine !== false);
      const path = '/v1/ai-profiles/' + p.id;
      const base = await (await fetch('/v1/ai-profiles')).json();
      const server = (models) => { window.__override['/v1/ai-profiles'] = base.map((x) => x.id === p.id ? { ...x, model: 'claude-sonnet-5', models } : x); };
      const box = () => $('aiExtras-' + p.id);
      const adder = () => [...box().querySelectorAll('select[data-add] option')].map((o) => o.value).filter(Boolean);
      const toastText = () => document.getElementById('toastBox').textContent;
      const many = Array.from({ length: 15 }, (_, i) => 'claude-test-' + (i + 10));
      const open = async () => { await refresh(true); aiRowsDrawn = {}; await openAiDlg('ai'); await until(() => $('aiModel-' + p.id).tagName === 'SELECT'); };
      try {
        window.__override[path + '/available-models'] = { models: ['claude-sonnet-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-4-5-20250929', 'claude-opus-4-8'], stale: [], source: 'runtime' };
        server(['claude-sonnet-5', 'claude-haiku-4-5']);
        await open();
        eq('a dated id of a model on the list is not offered again', adder(), ['claude-opus-4-8', 'claude-sonnet-4-5-20250929']);
        aiDlg.close();
        // Full: the default and 15 more.
        server(['claude-sonnet-5', ...many]);
        await open();
        ok('a full list says so', !!box().querySelector('[data-list-full]'));
        eq('and offers nothing more', adder(), []);
        box().querySelector('[data-remove="claude-test-10"]').click();
        ok('one removed: the menu is back', !box().querySelector('[data-list-full]') && adder().length > 0);
        aiDlg.close();
        // Sync: a dated id the runtime folded is kept, not doubled; new ones fill the list to 16 and the rest are named.
        const listed = ['claude-sonnet-5', 'claude-haiku-4-5-20251001', ...many.slice(0, 12)];
        server(listed);
        await refresh(true);
        window.__override[path + '/available-models'] = { models: ['claude-sonnet-5', 'claude-haiku-4-5', ...many.slice(0, 12), 'claude-test-new-1', 'claude-test-new-2', 'claude-test-new-3'], stale: [], source: 'runtime' };
        const n = calls('PATCH', new RegExp(path + '$')).length;
        await syncModels(p.id, 'A source');
        eq('Sync adds what fits', calls('PATCH', new RegExp(path + '$')).slice(n).map((c) => c.body.models), [[...listed, 'claude-test-new-1', 'claude-test-new-2']]);
        ok('and names the rest: ' + toastText(), toastText().includes('1 not added, the list is full') && toastText().includes('claude-test-new-3'));
      } finally {
        if (applyModelDlg.open) applyModelDlg.close();
        if (aiDlg.open) aiDlg.close();
        delete window.__override['/v1/ai-profiles']; delete window.__override[path + '/available-models'];
        delete availableModels[p.id]; delete staleModels[p.id];
        aiRowsDrawn = {}; await refresh(true); renderAiList();
      }
    },
    moveDialogFollowsTheMoveBehindIt: async () => {
      // Review of HB-0411: a move that ends after the dialog was reopened answers for itself, and leaves the list open now true.
      const list = await (await fetch('/v1/agents')).json();
      const was = profiles;
      profiles = [...profiles, { ...profiles[0], id: 'pOther', name: 'Spare key', shared: true, defaultSource: false }, { ...profiles[0], id: 'pThird', name: 'Third key', shared: true, defaultSource: false }];
      window.__override['/v1/ai-profiles'] = profiles;
      const boxes = () => [...document.querySelectorAll('.moveSourceCb')];
      const realFetch = window.fetch;
      const hold = (path, answer) => {
        let release;
        window.fetch = (input, init = {}) => {
          if ((init.method || 'GET') !== 'POST' || !String(input).endsWith(path)) return realFetch(input, init);
          window.fetch = realFetch;
          return new Promise((r) => { release = () => r(answer()); });
        };
        return () => release();
      };
      const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
      try {
        await refresh(true);
        // A failed move: its error is not written into the dialog now open for another source.
        moveAgentsToSource('pOther', 'Spare key');
        boxes()[0].checked = true; refreshMoveCount();
        let go = hold('/v1/ai-profiles/pOther/adopt-agents', () => json({ error: 'A made-up failure' }, 500));
        let run = moveAgentsApply(true);
        await sleep(0);
        moveSourceDlg.close();
        moveAgentsToSource('pThird', 'Third key');
        go(); await run;
        eq('the open dialog is left alone', $('moveSourceErr').textContent, '');
        ok('the failure is told: ' + $('toastBox').textContent, $('toastBox').textContent.includes('A made-up failure'));
        moveSourceDlg.close();
        // A move that succeeds behind a reopened dialog: what moved leaves its list; what is ticked stays ticked.
        moveAgentsToSource('pOther', 'Spare key');
        const [moved, other] = boxes();
        const movedId = moved.dataset.id, otherId = other.dataset.id;
        moved.checked = true; refreshMoveCount();
        go = hold('/v1/ai-profiles/pOther/adopt-agents', () => json({ switched: 1, rebuilding: 1, atNextStart: 0, skipped: [] }));
        run = moveAgentsApply(true);
        await sleep(0);
        moveSourceDlg.close();
        moveAgentsToSource('pOther', 'Spare key');
        boxes().find((c) => c.dataset.id === otherId).checked = true; refreshMoveCount();
        ok('still listed before the answer', boxes().some((c) => c.dataset.id === movedId));
        window.__override['/v1/agents'] = list.map((x) => x.id === movedId ? { ...x, aiProfileId: 'pOther' } : x);
        go(); await run;
        ok('it stays open', moveSourceDlg.open);
        ok('what moved has left the list', !boxes().some((c) => c.dataset.id === movedId));
        eq('and the tick stays', boxes().filter((c) => c.checked).map((c) => c.dataset.id), [otherId]);
        ok('the button still works', !$('moveSourceBtn').disabled);
      } finally {
        window.fetch = realFetch;
        if (moveSourceDlg.open) moveSourceDlg.close();
        delete window.__override['/v1/agents']; delete window.__override['/v1/ai-profiles'];
        profiles = was; await refresh(true); renderAiList();
      }
    },
    migrateSaysWhoseButtonItIs: async () => {
      // Review of HB-0411: Recover context is the agent's owner's alone, so the machine's owner is not told to press it for another account.
      const toastText = () => $('toastBox').textContent;
      const was = profiles;
      profiles = [...profiles, { ...profiles[0], id: 'pOther', name: 'Spare key', shared: true, defaultSource: false }];
      window.__override['/v1/ai-profiles'] = profiles;
      const migrate = async (body) => {
        migrateState = { id: 'p1', name: 'Old' };
        const opt = document.createElement('option'); opt.value = 'pOther'; $('migrateTo').replaceChildren(opt);
        window.__answer = { 'POST /v1/ai-profiles/p1/migrate-agents': [{ body: { switched: 3, agents: 3, otherAccounts: 1, rebuilding: 0, atNextStart: 3, skipped: [], ...body } }] };
        await runMigrate();
      };
      try {
        ok('the box says it', /its owner/.test($('migrateRecover').closest('label').textContent));
        await migrate({ notRecovered: 2, notRecoveredOthers: 2 });
        ok('others only, their owners: ' + toastText(), /2 on other accounts/.test(toastText()) && /owner/.test(toastText()) && !/press Recover context on their Personality/.test(toastText()));
        await migrate({ notRecovered: 3, notRecoveredOthers: 1 });
        ok('both, each said: ' + toastText(), /2 not recovered/.test(toastText()) && /Personality/.test(toastText()) && /1 on another account/.test(toastText()) && /owner/.test(toastText()));
        await migrate({ notRecovered: 1, notRecoveredOthers: 0 });
        ok('mine only: ' + toastText(), /1 not recovered/.test(toastText()) && !/another account|other accounts:/.test(toastText().split('Moved')[1].split('—')[1]));
        eq('the words for one', notRecoveredNote(1), '1 not recovered: once it is up on this source, press Recover context on its Personality tab');
      } finally {
        window.__answer = {}; delete window.__override['/v1/ai-profiles'];
        profiles = was; await refresh(true); renderAiList();
      }
    },
    moveDialogRetryKeepsTheChoices: async () => {
      // Review of HB-0445: the reopen after a skip keeps what the person chose, honours Cancel, and leaves the button as the ticks say.
      const list = await (await fetch('/v1/agents')).json();
      const was = profiles;
      const other = { ...profiles[0], id: 'pOther', name: 'Spare key', shared: false, defaultSource: false };
      profiles = [...profiles, other];
      window.__override['/v1/ai-profiles'] = profiles;
      const boxes = () => [...document.querySelectorAll('.moveSourceCb')];
      const adopt = 'POST /v1/ai-profiles/pOther/adopt-agents';
      try {
        await refresh(true);
        moveAgentsToSource('pOther', 'Spare key');
        eq('a fresh dialog: the defaults', [$('moveSourceRecover').checked, $('moveSourceCheckpoint').checked], [true, false]);
        boxes().slice(0, 2).forEach((cb) => { cb.checked = true; });
        refreshMoveCount();
        const [moved, skipped] = boxes().slice(0, 2).map((cb) => list.find((x) => x.id === cb.dataset.id));
        $('moveSourceRecover').checked = false; $('moveSourceCheckpoint').checked = true;
        window.__answer = { [adopt]: [{ body: { switched: 1, rebuilding: 1, atNextStart: 0, skipped: [{ name: skipped.name, reason: 'busy, for the test' }] } }] };
        window.__override['/v1/agents'] = list.map((x) => x.id === moved.id ? { ...x, aiProfileId: 'pOther' } : x);
        await moveAgentsApply(true);
        ok('it stays open', moveSourceDlg.open);
        eq('nothing ticked now', boxes().filter((c) => c.checked).length, 0);
        eq('so the button is off', [$('moveSourceBtn').disabled, $('moveSourceBtn').textContent], [true, 'Switch & rebuild']);
        eq('what the person chose stays', [$('moveSourceRecover').checked, $('moveSourceCheckpoint').checked], [false, true]);
        // The retry runs what they chose.
        boxes()[0].checked = true; refreshMoveCount();
        window.__answer = { [adopt]: [{ body: { switched: 1, rebuilding: 1, atNextStart: 0, skipped: [] } }] };
        await moveAgentsApply(true);
        const sent = calls('POST', /\/v1\/ai-profiles\/pOther\/adopt-agents$/).at(-1).body;
        eq('the retry does not recover', [sent.recoverAfter, sent.checkpoint], [false, true]);
        ok('and closes', !moveSourceDlg.open);
        await sleep(0);
        // The person's next open is a fresh start.
        moveAgentsToSource('pOther', 'Spare key');
        eq('a new open: the defaults again', [$('moveSourceRecover').checked, $('moveSourceCheckpoint').checked], [true, false]);
        // Cancel while the answer's refresh runs: it stays closed, and the skip is still said. The refresh's read of the
        // agents is held until Cancel is pressed: a sleep(0) raced the stub's answers, and on a fast runner the whole
        // answer was in before Cancel, so the dialog was drawn again and nothing was toasted.
        boxes()[0].checked = true; refreshMoveCount();
        window.__answer = { [adopt]: [{ body: { switched: 0, rebuilding: 0, skipped: [{ name: skipped.name, reason: 'busy, for the test' }] } }] };
        const realFetch = window.fetch; let letGo = () => {}; const gate = new Promise((r) => { letGo = r; }); let refreshing = false;
        window.fetch = async (input, init = {}) => {
          const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
          if ((init.method || 'GET').toUpperCase() === 'GET' && path === '/v1/agents') { refreshing = true; await gate; }
          return realFetch(input, init);
        };
        try {
          const run = moveAgentsApply(true);
          await until(() => refreshing);
          moveSourceDlg.close();
          letGo();
          await run;
        } finally { window.fetch = realFetch; letGo(); }
        ok('Cancel is not undone', !moveSourceDlg.open);
        ok('the skip is told: ' + $('toastBox').textContent, $('toastBox').textContent.includes('busy, for the test'));
      } finally {
        if (moveSourceDlg.open) moveSourceDlg.close();
        window.__answer = {}; delete window.__override['/v1/agents']; delete window.__override['/v1/ai-profiles'];
        profiles = was; await refresh(true); renderAiList();
      }
    },
    // "More models" (Settings → AI, a new source): a phone shows no tooltip, so its placeholder shows the
    // list; a list typed with spaces is taken as one with commas (2026-11-08).
    moreModelsTakeCommasOrSpaces: async () => {
      try {
        await openAiDlg('ai');
        ok('the placeholder shows a list: ' + $('aiModelsAdd').placeholder, /model-a, model-b/.test($('aiModelsAdd').placeholder));
        $('aiKind').value = 'local'; aiKindChanged();
        $('aiModelSelect').style.display = 'none';
        $('aiName').value = 'Home server models'; $('aiModel').value = 'local-default';
        $('aiModelsAdd').value = ' model-a model-b,model-c ,  model-d ';
        window.__answer = { 'POST /v1/ai-profiles': [{ body: { id: 'p9' } }] };
        await addAiProfile();
        const sent = await until(() => calls('POST', /\/v1\/ai-profiles$/).at(-1));
        eq('every model, however they were separated', sent.body.models, ['local-default', 'model-a', 'model-b', 'model-c', 'model-d']);
      } finally { window.__answer = {}; $('aiModelsAdd').value = ''; $('aiName').value = ''; $('aiModel').value = ''; if (aiDlg.open) aiDlg.close(); }
    },
  });
