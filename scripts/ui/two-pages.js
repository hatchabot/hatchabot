  // What was set in one place, and what another place then sends (made-up data): a form left open on a laptop while a phone
  // saves, or a dialog that says nothing of a choice made elsewhere. The other page's save is modelled as the server's next
  // answer (the poll reads it), and the page's own save as the request it sends.
  Object.assign(T, {
    // An App installed in an agent whose Google account is attached with "no send" (HB-2205): the dialog says that stays, and the
    // attach names only the account, so the server keeps the choice. For an account not attached there, it says the app may send.
    appInstallSaysWhetherItMaySend: async () => {
      const MAN = { app: 'demoapp', name: 'Demo App', tasks: [], config: { fields: [] }, connections: [{ kind: 'google', purpose: 'its mailbox', field: 'mailbox' }] };
      const conn = (id, services, attachedTo) => ({ id, kind: 'google', email: id + '@example.org', services, attachedTo });
      const here = (gmailNoSend) => ({ id: 'a1', name: v2Find('a1').name, state: 'RUNNING', app: null, gmailNoSend });
      const clash = { body: { clashes: [] } }, attached = { body: { attached: true, live: true } };
      const read = { body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: MAN, connections: MAN.connections, ask: [{ key: 'mailbox', type: 'email', required: true }] } };
      try {
        window.__override['/v1/connections'] = { connections: [
          conn('quiet', ['gmail', 'calendar'], [here(true)]), conn('open', ['gmail'], [here(false)]),
          conn('elsewhere', ['gmail'], [{ ...here(true), id: 'a2', name: 'Soccer Schedule' }]), conn('dates', ['calendar'], [])] };
        window.__answer = {
          'POST /v1/apps/inspect': [read, read],
          'POST /v1/apps/shared-check': Array(9).fill(clash),
          'POST /v1/agents/a1/connections/attach': [attached, attached],
          'POST /v1/agents/a1/app': [{ body: { ok: true } }, { body: { ok: true } }],
        };
        openAppDlg('install', 'a1');
        $('appSource').value = '~/demoapp'; await appRead();
        const says = async (id) => { $('appConn').value = id; await appConnPicked(); const el = $('appConnWarn'); return el.getClientRects().length ? el.textContent.trim() : ''; };
        eq('no account, nothing to say', await says(''), '');
        ok('an account that holds no Gmail: ' + await says('dates'), await says('dates') === '');
        eq('one that may send there already', await says('open'), '');
        const first = await says('elsewhere');
        ok('attached for the first time, it may send, and how to keep it from that: ' + first, first.startsWith('Also used by Soccer Schedule. The app will be able to send mail from it.') && first.includes('with “no send”'));
        const kept = await says('quiet');
        ok('attached with "no send", it stays so: ' + kept, kept.startsWith('It cannot send mail in this agent'));
        const installs = async () => { const mark = window.__calls.length; await appGo(); return window.__calls.slice(mark).find((c) => c.path === '/v1/agents/a1/connections/attach').body; };
        eq('and goes so, also when it was disconnected on another page since', await installs(), { connectionId: 'quiet', gmailNoSend: true });
        openAppDlg('install', 'a1');
        $('appSource').value = '~/demoapp'; await appRead();
        await says('open');
        eq('else the choice is left to the server', await installs(), { connectionId: 'open' });
      } finally { window.__answer = {}; delete window.__override['/v1/connections']; if (appDlg.open) appDlg.close(); await refresh(false); }
    },
    // The budgets open here while the limit is raised to $100 on the phone (HB-2206): only what is changed here is sent, so the
    // $100 stays. Before, Save sent the row whole: the old $50 came back, and stopped an agent already past it.
    budgetSendsOnlyWhatWasChanged: async () => {
      const month = new Date().toISOString().slice(0, 7), path = '/v1/agents/a1/budget';
      const server = (usd, atLimit) => { window.__override['/v1/budgets'] = { month, tz: 'UTC', agents: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING', billing: 'api', spent: 12, lastMonth: 10, monthlyNow: 14, suggested: 20, budget: { usd, atLimit, spent: 12, pct: 24, level: 0 } }] }; };
      const f = (id) => document.querySelector('#budgetsBody [id="' + id + '_a1"]');
      const sent = () => calls('PUT', new RegExp('^' + path + '$')).map((c) => c.body);
      const saves = async (reads) => { const n = calls('GET', /^\/v1\/budgets$/).length; f('bgAt').parentElement.querySelector('button').click(); await until(() => calls('GET', /^\/v1\/budgets$/).length > n && f('bgUsd')?.defaultValue === reads); };
      scenarioReply('PUT ' + path, () => ({ budget: null, message: 'Saved.' }));
      const n = sent().length;
      try {
        server(50, 'warn');
        openBudgets();
        await until(() => f('bgAt'));
        server(100, 'pause'); // the phone raised it; this one's save, next, sets what happens at the limit
        f('bgAt').value = 'pause';
        await saves('100');
        eq('what happens at the limit, alone', sent().slice(n), [{ atLimit: 'pause' }]);
        server(120, 'pause');
        f('bgUsd').value = '120';
        await saves('120');
        eq('the amount, alone', sent().slice(n + 1), [{ usd: 120 }]);
        server(200, 'cheaper'); // the phone again
        await saves('200');
        eq('nothing changed here: nothing is sent', sent().length, n + 2);
        ok('and it says so, with the row as it is now', document.getElementById('toastBox').textContent.includes('Nothing was changed.') && f('bgAt').value === 'cheaper');
        f('bgUsd').value = ''; f('bgAt').value = 'warn';
        await saves('200');
        eq('both, when both were changed', sent().slice(n + 2), [{ usd: null, atLimit: 'warn' }]);
        // Removed on the phone: refused, and the row is read again. Its box held the old amount, so the same one given then was no change.
        const removed = () => {
          window.__override['/v1/budgets'].agents[0].budget = null;
          window.__answer = { ['PUT ' + path]: [{ status: 409, body: { error: '"Homework Helper" has no monthly budget now. To set one, give an amount.', code: 'no-budget' } }] };
        };
        removed();
        f('bgAt').value = 'pause';
        await saves('');
        eq('no budget, and what was picked here', [f('bgUsd').value, f('bgAt').value], ['', 'pause']);
        ok('and why', document.getElementById('toastBox').textContent.includes('has no monthly budget now.'));
        f('bgUsd').value = '200';
        server(200, 'pause');
        await saves('200');
        eq('the amount goes, and what was picked', sent().slice(n + 3), [{ atLimit: 'pause' }, { usd: 200, atLimit: 'pause' }]);
        aiDlg.close();
        openV2Agent('a1', 'usage');
        const own = (id) => document.querySelector('#v2BudgetRow [id="' + id + '_a1"]');
        await until(() => own('bgUsd')?.value === '200');
        removed();
        own('bgAt').value = 'cheaper';
        own('bgAt').parentElement.querySelector('button').click();
        await until(() => own('bgUsd')?.value === '');
        eq('the same in the agent’s own Usage tab', own('bgAt').value, 'cheaper');
      } finally { window.__answer = {}; v2Close(); if (aiDlg.open) aiDlg.close(); delete window.__override['/v1/budgets']; await refresh(false); }
    },
    // The Personality tab open here; "Chores day" is set and applied on the phone, and here only "Tone" is typed (HB-2207): the
    // values go with what the form showed, so the server keeps the phone's day. Drawn again since, it shows and sends the new one.
    setupValuesGoWithWhatTheFormShowed: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const field = (key, label, more) => ({ key, label, type: 'text', target: 'soul', required: false, ...more });
      const fields = [field('chores', 'Chores day'), field('tone', 'Tone'), field('loud', 'Loud', { type: 'boolean' }), field('days', 'Days', { type: 'multichoice', options: ['Mon', 'Tue'] })];
      const server = async (paramValues) => {
        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, state: 'RUNNING', parameters: fields, paramValues } : x);
        await refresh(false);
      };
      const type = (id, v) => { $(id).value = v; $(id).dispatchEvent(new Event('input', { bubbles: true })); };
      const applies = async () => { const mark = window.__calls.length; await saveSetupValues(); return window.__calls.slice(mark).filter((c) => c.method === 'PUT' && c.path === '/v1/agents/a1/params').map((c) => c.body); };
      scenarioReply('PUT /v1/agents/a1/params', () => ({ applied: true, values: {} }));
      try {
        await server({ chores: 'Saturday', tone: 'calm', loud: 'yes', days: 'Tue' });
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#spv-tone'));
        const was = { chores: 'Saturday', tone: 'calm', loud: 'true', days: 'Tue' };
        await server({ chores: 'Sunday', tone: 'calm', loud: 'yes', days: 'Tue' }); // the phone's Apply values, and this page's poll
        type('spv-tone', 'brisk');
        eq('sent: the values, and what the form showed', await applies(), [{ values: { ...was, tone: 'brisk' }, was }]);
        // The apply drew the form again, from the record as it is now.
        eq('the phone’s day is shown', $('spv-chores').value, 'Sunday');
        type('spv-tone', '');
        eq('and goes as shown', await applies(), [{ values: { ...was, chores: 'Sunday', tone: '' }, was: { ...was, chores: 'Sunday' } }]);
        // Typed, and put back after a look at another tab: still what is changed, not what the form showed.
        type('spv-tone', 'gentle');
        openV2Agent('a1', 'overview'); openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#spv-tone')?.value === 'gentle');
        eq('a draft put back is a change', await applies(), [{ values: { ...was, chores: 'Sunday', tone: 'gentle' }, was: { ...was, chores: 'Sunday' } }]);
      } finally { v2Close(); delete window.__override['/v1/agents']; await refresh(false); }
    },
    // Settings → You → About you open here while a line is added on the phone (HB-2208): a save goes only over the text it was
    // written from. Refused, what was typed stays, and the page offers the newer text or this one over it, as the file editor does.
    aboutYouSavesOverWhatWasRead: async () => {
      const url = '/v1/operator-profile', box = $('operatorText'), was = box.value, saved = operatorSaved, base = operatorBase;
      const CHANGED = { status: 409, body: { error: '“About you” changed after you opened it (on another page), so nothing was saved.', code: 'changed' } };
      const rev = (n) => String(n).repeat(64), kept = (content, n) => ({ status: 202, body: { content, revision: rev(n), pushing: 0 } });
      const type = (text) => { box.value = text; box.dispatchEvent(new Event('input', { bubbles: true })); };
      const answers = (...replies) => { window.__answer = { ['PUT ' + url]: replies }; };
      const saves = async (press) => { const mark = window.__calls.length; await press(); return window.__calls.slice(mark).filter((c) => c.method === 'PUT' && c.path === url).map((c) => c.body); };
      const row = $('operatorChangedRow'), button = (name) => [...row.querySelectorAll('button')].find((b) => b.textContent === name);
      const reads = (content, n) => { window.__override[url] = { content, revision: n === null ? null : rev(n) }; };
      try {
        reads('Lives in Lisbon.', 1);
        await loadOperator();
        eq('as read', [box.value, $('operatorSaveBtn').disabled, row.hidden], ['Lives in Lisbon.', true, true]);
        reads('Lives in Lisbon.\nTwo kids.', 2); // the phone's save
        type('Lives in Porto.');
        answers(CHANGED);
        eq('sent over the text it was written from', await saves(async () => { $('operatorSaveBtn').click(); await until(() => !row.hidden); }), [{ content: 'Lives in Porto.', expectedRevision: rev(1) }]);
        eq('refused: what was typed stays, and Save is on', [box.value, $('operatorSaveBtn').disabled, row.hidden, $('operatorErr').textContent], ['Lives in Porto.', false, false, '']);
        ok('and why is said: ' + $('operatorChangedText').textContent, $('operatorChangedText').textContent.includes('nothing was saved. What you typed is still here.'));
        window.__confirmAnswer = false;
        await openNewerOperator();
        eq('asked first, and No keeps it', box.value, 'Lives in Porto.');
        window.__confirmAnswer = true;
        button('Open the newer one').click();
        await until(() => box.value.includes('Two kids.'));
        ok('the newer one is open, with nothing to save', row.hidden && $('operatorSaveBtn').disabled);
        type('Lives in Porto.\nTwo kids.');
        answers(kept('Lives in Porto.\nTwo kids.', 3), kept('Lives in Porto.\nThree kids.', 4));
        // Pressed twice quickly: the second goes over the first, not over the text both were typed from.
        eq('a save from there, and one over that', await saves(async () => { const first = saveOperator(); type('Lives in Porto.\nThree kids.'); await saveOperator(); await first; }),
          [{ content: 'Lives in Porto.\nTwo kids.', expectedRevision: rev(2) }, { content: 'Lives in Porto.\nThree kids.', expectedRevision: rev(3) }]);
        ok('saved', $('operatorSaveBtn').disabled && row.hidden);
        type('Mine.');
        answers(CHANGED, kept('Mine.', 6));
        await saveOperator();
        ok('refused again', !row.hidden);
        const over = saves(async () => { button('Save over it').click(); await until(() => row.hidden && $('operatorSaveBtn').disabled); });
        eq('over it: the text alone', await over, [{ content: 'Mine.' }]);
        // Typed before the first read is in, and it is of a text never seen: over none is what it was written from.
        reads('Never seen here.', 7);
        const reading = loadOperator();
        type('Typed meanwhile.');
        await reading;
        answers(CHANGED);
        eq('typed while it was read: of the text before that read', await saves(() => saveOperator()), [{ content: 'Typed meanwhile.', expectedRevision: rev(6) }]);
      } finally {
        window.__answer = {}; window.__confirmAnswer = true; delete window.__override[url];
        box.value = was; operatorSaved = saved; operatorBase = base; row.hidden = true; syncOperatorBtn();
      }
    },
    // An agent's skills open here while Writing is ticked and saved on the phone (HB-2211): the choices go with what the list
    // showed, so the server keeps the phone's tick; and a Recheck shows it beside what is ticked here and not saved.
    skillChoicesGoWithWhatTheListShowed: async () => {
      const a = v2Find('a1'), was = { role: a.role, state: a.state, ops: a.ops }, path = '/v1/agents/a1/skills';
      const box = (id) => $('skillsChoices').querySelector('input[data-skill="' + id + '"]');
      const ticked = () => [...$('skillsChoices').querySelectorAll('input[data-skill]:checked')].map((x) => x.dataset.skill);
      const saves = async (answer) => { window.__answer = { ['PUT ' + path]: [{ body: skillReply(answer, ['gog']) }] }; const mark = window.__calls.length; await v2SkillsSave(); return window.__calls.slice(mark).find((c) => c.method === 'PUT' && c.path === path)?.body; };
      try {
        a.role = 'owner'; a.state = 'RUNNING'; a.ops = false;
        window.__override[path] = skillReply(['gog'], ['gog']);
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1');
        const [mine, other] = [...$('skillsChoices').querySelectorAll('input[data-skill]')].map((x) => x.dataset.skill).filter((id) => !['gog', 'hatchabot-writing'].includes(id));
        window.__override[path] = skillReply(['gog', 'hatchabot-writing'], ['gog']); // the phone: Writing ticked, saved
        box(mine).click();
        eq('sent: the choices, and what they were changed from', await saves(['gog', 'hatchabot-writing', mine]), { selected: ['gog', mine], selectedWas: ['gog'] });
        eq('the phone’s tick is shown with the saved ones', ticked().sort(), ['gog', 'hatchabot-writing', mine].sort());
        box(mine).click();
        window.__override[path] = skillReply([mine], ['gog']); // the phone: only that one now
        await v2SkillsRead();
        eq('read again before it is saved: what was cleared here stays so, over the list as it is now', ticked(), []);
        window.__override[path] = skillReply([mine, other], ['gog']);
        await v2SkillsRead();
        eq('and one ticked on the phone since is ticked here', ticked(), [other]);
        eq('sent over the list as it was read last', await saves([other]), { selected: [other], selectedWas: [mine, other] });
      } finally { v2SkillsClose(); v2Close(); window.__answer = {}; delete window.__override[path]; Object.assign(a, was); await refresh(false); }
    },
    // The same agent's setup fields: one added on the phone while the list is open here, and another one added here (HB-2210). The
    // list goes with the one it was edited from, also after a look at another tab, and the page then shows what is saved.
    setupFieldsGoWithTheListTheyWereEditedFrom: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const field = (key) => ({ key, label: key, required: false, type: 'text', target: 'soul' });
      const [tone, chores, bedtime, extra] = ['tone', 'chores', 'bedtime', 'extra'].map(field);
      const server = async (parameters) => { window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, state: 'RUNNING', parameters } : x); await refresh(false); };
      const add = (key) => { $('paramKey').value = key; addSetupField(); };
      const shows = () => sheetSession.editParams.map((p) => p.key).join(' ') + ' / ' + $('paramList').querySelectorAll('button.danger').length;
      const saves = async () => { const mark = window.__calls.length; await saveSetupFields(); return window.__calls.slice(mark).filter((c) => c.method === 'PATCH' && c.path === '/v1/agents/a1').map((c) => c.body); };
      patchReply('a1');
      try {
        await server([tone]);
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#paramList') && sheetSession.editParams.length === 1);
        await server([tone, chores]); // the phone added "chores" and saved; this page's poll
        add('bedtime');
        openV2Agent('a1', 'overview'); openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#paramList'));
        eq('kept while another tab was looked at', shows(), 'tone bedtime / 2');
        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, state: 'RUNNING', parameters: [tone, bedtime, chores] } : x); // as the server merges them
        eq('sent: the list, and the one it was edited from', await saves(), [{ parameters: [tone, bedtime], parametersWas: [tone] }]);
        eq('then as saved, the phone’s field among them', shows(), 'tone bedtime chores / 3');
        add('extra');
        eq('and the next save is from there', await saves(), [{ parameters: [tone, bedtime, chores, extra], parametersWas: [tone, bedtime, chores] }]);
      } finally { v2Close(); delete window.__override['/v1/agents']; await refresh(false); }
    },
    // An App's row drawn before the phone rolled it back (HB-2209): the button sends the releases it names, the server changes
    // nothing, and the row is read again. Before, it went back to "the release before", which was the one the phone had just left.
    rollBackNamesTheReleasesItShowed: async () => {
      const path = '/v1/agents/a1/app', back = 'POST ' + path + '/rollback', GOOD = 'a'.repeat(40), BAD = 'b'.repeat(40);
      const app = (sha, previousSha) => ({ app: 'demoapp', name: 'Demo App', source: '/apps/demo', ref: 'HEAD', sha, previousSha, installedAt: new Date().toISOString(), testOk: null, tasks: ['demoapp-tick'] });
      const row = { app: app(BAD, GOOD), pending: null, canChange: true };
      const roll = () => byText('#v2AppRow button', 'Roll back'), runs = () => $('v2AppRow').querySelector('code')?.textContent;
      const said = () => document.getElementById('toastBox').textContent, WHY = 'nothing was rolled back: ' + 'a'.repeat(12) + ' runs now.';
      const press = async () => { const mark = window.__calls.length; roll().click(); return (await until(() => window.__calls.slice(mark).find((c) => c.path === path + '/rollback'))).body; };
      try {
        window.__override[path] = row; v2AppCache = null;
        openV2Agent('a1', 'overview');
        await until(roll);
        row.app = app(GOOD, BAD); // the phone's Roll back, and this page's poll
        await refresh(false);
        window.__answer = { [back]: [{ status: 409, body: { error: 'The app changed since this page showed it, so ' + WHY, unchanged: true } }] };
        eq('sent: the release the row shows, and the one the button names', await press(), { from: BAD, to: GOOD });
        await until(() => said().includes(WHY) && runs() === GOOD.slice(0, 12));
        ok('the row is read again: ' + roll().title, roll().title === 'Back to ' + BAD.slice(0, 12));
        window.__answer = { [back]: [{ body: { app: app(BAD, GOOD) } }] };
        eq('and the next press is of what it shows now', await press(), { from: GOOD, to: BAD });
        await until(() => said().includes('Back on ' + BAD.slice(0, 12)));
      } finally { window.__answer = {}; delete window.__override[path]; v2Close(); v2AppCache = null; }
    },
  });
