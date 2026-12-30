  // An agent's setup values and the setup form, and its apps (made-up data).
  Object.assign(T, {
    auditSetupFormAnswers: async () => {
      scenarioReply('POST /v1/agents/a1/derive', body => newAgentView(body, 'a1'), 201);
      // #066 #067: New child's setup form sends a cleared default as empty, and ticks a "yes" default.
      const a = agents.find((x) => x.id === 'a1'), was = a.parameters;
      try {
        a.parameters = [
          { key: 'style', label: 'Style', type: 'text', target: 'soul', required: false, default: 'Short answers' },
          { key: 'reminders', label: 'Reminders', type: 'boolean', target: 'soul', required: false, default: 'yes' },
          { key: 'topics', label: 'Topics', type: 'multichoice', target: 'soul', required: false, options: ['Math', 'Reading'], default: 'Math' },
        ];
        window.__promptAnswer = 'Homework Helper Jr';
        await until(() => !paramFormDlg.open && paramFormResolve === null); await sleep(0);
        const before = calls('POST', /\/v1\/agents\/a1\/derive$/).length;
        const deriving = deriveChild('a1', 'Homework Helper');
        await formOpened();
        ok('the "yes" default is ticked', document.getElementById('pfv-1').checked);
        eq('the text default is shown', document.getElementById('pfv-0').value, 'Short answers');
        document.getElementById('pfv-0').value = '';
        document.querySelectorAll('#pfv-2 input:checked').forEach((cb) => { cb.checked = false; });
        submitParamForm();
        await deriving;
        const sent = calls('POST', /\/v1\/agents\/a1\/derive$/).slice(before);
        eq('one child asked for', sent.length, 1);
        eq('the cleared ones sent empty, the yes kept', sent[0].body.values, { style: '', reminders: 'true', topics: '' });
      } finally {
        a.parameters = was; window.__promptAnswer = null;
        if (paramFormDlg.open) paramFormDlg.close();
      }
    },
    // HB-0351: a read of a repo that answers after the dialog was opened again lands nowhere.
    auditAppLateReadLandsNowhere: async () => {
      const MAN = { app: 'demoapp', name: 'Demo App', tasks: [], config: { fields: [] }, connections: [] };
      const h = auditHold();
      try {
        window.__answer = window.__answer || {};
        window.__answer['POST /v1/apps/inspect'] = [{ status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: MAN, connections: [], ask: [{ key: 'mode', default: 'shadow' }] } }];
        openAppDlg('install', 'a1');
        document.getElementById('appSource').value = '~/demoapp';
        h.once('/v1/apps/inspect', 'POST');
        const reading = appRead();
        await until(() => h.held.length === 1);
        appDlg.close();
        openAppDlg('install', 'a2');
        document.getElementById('appSource').value = '~/otherapp';
        await h.free(); await reading;
        eq('the box still names the new repo', document.getElementById('appSource').value, '~/otherapp');
        ok('the old repo is not taken', appInspected === null && !document.getElementById('appF_mode'));
        ok('nor shown: ' + document.getElementById('appInfo').textContent, !document.getElementById('appInfo').textContent.includes('Demo App'));
        ok('Install is still off, Read it on', document.getElementById('appGoBtn').disabled && !document.getElementById('appReadBtn').disabled);
      } finally {
        await h.free();
        if (window.__answer) delete window.__answer['POST /v1/apps/inspect'];
        if (appDlg.open) appDlg.close();
      }
    },
    // HB-0283: Install pressed for A, the dialog opened on B and another repo read while A's account attached:
    // A gets its own app; B's dialog is left as it is.
    auditAppInstallKeepsItsTarget: async () => {
      demoAppInstall();
      sharedCheckReply();
      const MAN = { app: 'demoapp', name: 'Demo App', tasks: [], config: { fields: [] }, connections: [{ kind: 'google', purpose: 'its mailbox', field: 'mailbox' }] };
      const OTHER = { app: 'otherapp', name: 'Other App', tasks: [], config: { fields: [] }, connections: [] };
      const keys = ['POST /v1/apps/inspect', 'POST /v1/agents/a1/connections/attach'];
      const h = auditHold();
      try {
        window.__answer = window.__answer || {};
        window.__override['/v1/connections'] = { connections: [{ id: 'c2', kind: 'google', email: 'other@example.org', attachedTo: [] }] };
        window.__answer['POST /v1/apps/inspect'] = [
          { status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: MAN, connections: MAN.connections, ask: [{ key: 'mailbox', type: 'email', required: true }] } },
          { status: 200, body: { sha: 'feedc0de0123456789feedc0de0123456789feed', manifest: OTHER, connections: [], ask: [{ key: 'colour', default: 'green' }] } }];
        window.__answer['POST /v1/agents/a1/connections/attach'] = [{ status: 200, body: { attached: true, live: true } }];
        openAppDlg('install', 'a1');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        document.getElementById('appConn').value = 'c2'; await appConnPicked();
        const mark = window.__calls.length;
        h.once('/v1/agents/a1/connections/attach', 'POST');
        const going = appGo();
        await until(() => h.held.length === 1);
        appDlg.close();
        openAppDlg('install', 'a2');
        document.getElementById('appSource').value = '~/otherapp';
        await appRead();
        await h.free(); await going;
        const sent = window.__calls.slice(mark).filter((c) => c.method === 'POST' && /^\/v1\/agents\//.test(c.path)).map((c) => [c.path, c.body]);
        eq("A's account and A's app, with A's values", sent, [['/v1/agents/a1/connections/attach', { connectionId: 'c2' }], ['/v1/agents/a1/app', { source: '~/demoapp', values: { mailbox: 'other@example.org' } }]]);
        ok("B's dialog stays open on B's repo", appDlg.open && appDlgAgent === 'a2' && appInspected?.source === '~/otherapp');
        ok("and its Install is still on", !document.getElementById('appGoBtn').disabled);
      } finally {
        await h.free();
        for (const k of keys) if (window.__answer) delete window.__answer[k];
        delete window.__override['/v1/connections'];
        if (appDlg.open) appDlg.close();
        await refresh(false);
      }
    },
    // HB-0352: an app's on/off field with the default "false" (or "off", "no", "0") starts off, as the server reads it.
    auditAppBoolDefaults: async () => {
      const MAN = { app: 'demoapp', name: 'Demo App', tasks: [], config: { fields: [] }, connections: [] };
      const ask = [['quiet', 'false'], ['dry', 'off'], ['loud', 'yes'], ['fast', true], ['slow', 'No'], ['zero', '0']].map(([key, d]) => ({ key, type: 'bool', default: d }));
      try {
        window.__answer = window.__answer || {};
        window.__answer['POST /v1/apps/inspect'] = [{ status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: MAN, connections: [], ask } }];
        openAppDlg('create');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        eq('ticked as the server reads them', ask.map((f) => document.getElementById('appF_' + f.key).checked), [false, false, true, true, false, false]);
        eq('and sent so untouched', appValues(), { quiet: 'false', dry: 'false', loud: 'true', fast: 'true', slow: 'false', zero: 'false' });
      } finally {
        if (window.__answer) delete window.__answer['POST /v1/apps/inspect'];
        if (appDlg.open) appDlg.close();
      }
    },
    // HB-2106: an App run again in an agent keeps the settings it had. The boxes show the repo's defaults, so only what
    // was changed is sent, and the dialog says so.
    appRunAgainKeepsItsSettings: async () => {
      demoAppInstall();
      const MAN = { app: 'demoapp', name: 'Demo App', tasks: [], config: { fields: [] }, connections: [] };
      const ask = [{ key: 'city', default: 'Toronto' }, { key: 'digest_to', type: 'list', required: true }, { key: 'dry_run', type: 'bool', default: true }, { key: 'mode', default: 'shadow' }];
      const box = (key) => document.getElementById('appF_' + key);
      const type = (key, v) => { box(key).value = v; box(key).dispatchEvent(new Event('input', { bubbles: true })); };
      const says = () => document.getElementById('appForm').textContent.includes('it keeps the settings it had, except those you change here');
      // The values an Install sends once `change` has been made in the dialog (undefined: it sent none).
      const sends = async (change) => {
        window.__answer = window.__answer || {};
        window.__answer['POST /v1/apps/inspect'] = [{ status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: MAN, connections: [], ask } }];
        openAppDlg('install', 'a1');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        ok('the dialog says the settings are kept', says());
        change();
        const mark = window.__calls.length;
        await appGo();
        return window.__calls.slice(mark).find((c) => c.method === 'POST' && c.path === '/v1/agents/a1/app')?.body.values;
      };
      try {
        eq('nothing changed: nothing sent, a required box left blank too', await sends(() => {}), {});
        eq('only what was changed, a tick taken off too', await sends(() => { type('city', 'Ottawa'); box('dry_run').click(); }), { city: 'Ottawa', dry_run: 'false' });
        eq('the default typed on purpose, and one emptied', await sends(() => { type('city', 'T'); type('city', 'Toronto'); type('mode', ''); }), { city: 'Toronto', mode: '' });
        eq('a required one emptied is not sent', await sends(() => { type('digest_to', 'x'); type('digest_to', ''); }), undefined);
        eq('but asked for', document.getElementById('appErr').textContent, 'Fill in: digest_to.');
        openAppDlg('create');
        document.getElementById('appSource').value = '~/demoapp';
        window.__answer['POST /v1/apps/inspect'] = [{ status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: MAN, connections: [], ask } }];
        await appRead();
        ok('a new agent has none to keep', !says());
        eq('so it is sent every box', appValues(), { city: 'Toronto', digest_to: '', dry_run: 'true', mode: 'shadow' });
      } finally {
        if (window.__answer) delete window.__answer['POST /v1/apps/inspect'];
        if (appDlg.open) appDlg.close();
        await refresh(false);
      }
    },
    // HB-2106: the account the app's default names is not picked for a person in an agent that is there, unless it is
    // attached to it already: the agent may have run the app with another. One they pick is sent, the default's too.
    appRunAgainKeepsItsAccount: async () => {
      demoAppInstall();
      sharedCheckReply();
      const connections = [{ kind: 'google', purpose: 'its mailbox', field: 'mailbox' }], email = 'other@example.org';
      const MAN = { app: 'demoapp', name: 'Demo App', tasks: [], config: { fields: [] }, connections };
      const keys = ['POST /v1/apps/inspect', 'POST /v1/agents/a1/connections/attach'];
      const picked = () => document.getElementById('appConn').value;
      const open = async (attachedTo, ...how) => {
        window.__answer = window.__answer || {};
        window.__override['/v1/connections'] = { connections: [{ id: 'c2', kind: 'google', email, attachedTo }] };
        window.__answer[keys[0]] = [{ status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: MAN, connections, ask: [{ key: 'mailbox', type: 'email', default: email }] } }];
        window.__answer[keys[1]] = [{ status: 200, body: { attached: true, live: true } }];
        openAppDlg(...how);
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
      };
      const sent = async () => {
        const mark = window.__calls.length;
        await appGo();
        return window.__calls.slice(mark).filter((c) => c.method === 'POST' && /^\/v1\/agents\/a1\//.test(c.path)).map((c) => [c.path.split('/').pop(), c.body.values ?? c.body.connectionId]);
      };
      try {
        await open([], 'install', 'a1');
        eq('not picked', picked(), '');
        eq('nothing attached, no mailbox sent', await sent(), [['app', {}]]);
        await open([], 'install', 'a1');
        document.getElementById('appConn').value = 'c2'; document.getElementById('appConn').dispatchEvent(new Event('change', { bubbles: true }));
        await until(() => document.getElementById('appF_mailbox').dataset.touched);
        eq('picked by hand', await sent(), [['attach', 'c2'], ['app', { mailbox: email }]]);
        await open([{ id: 'a1', name: 'House Calendar', state: 'RUNNING' }], 'install', 'a1');
        eq('attached already: picked', picked(), 'c2');
        await open([], 'create');
        eq('a new agent has none to keep: picked', picked(), 'c2');
      } finally {
        for (const k of keys) if (window.__answer) delete window.__answer[k];
        delete window.__override['/v1/connections'];
        if (appDlg.open) appDlg.close();
        await refresh(false);
      }
    },
    optionalChoiceClears: async () => {
      scenarioReply('POST /v1/agents/a1/derive', body => newAgentView(body, 'a1'), 201);
      // HB-0363: an optional choice offers a blank, in the setup form and in Setup values; a required one does not.
      const a = agents.find((x) => x.id === 'a1'), was = { parameters: a.parameters, paramValues: a.paramValues, state: a.state };
      try {
        a.parameters = [
          { key: 'tone', label: 'Tone', type: 'choice', target: 'soul', required: false, options: ['formal', 'casual'] },
          { key: 'grade', label: 'Grade', type: 'choice', target: 'soul', required: true, options: ['5', '6'] },
        ];
        window.__promptAnswer = 'Homework Helper Jr';
        await until(() => !paramFormDlg.open && paramFormResolve === null); await sleep(0);
        const before = calls('POST', /\/v1\/agents\/a1\/derive$/).length;
        const deriving = deriveChild('a1', 'Homework Helper');
        await formOpened();
        // Untouched it starts on its first option, as before: on the blank, {{tone}} itself landed in the files.
        eq('the optional choice starts on its first option', document.getElementById('pfv-0').value, 'formal');
        ok('and offers a blank', [...document.getElementById('pfv-0').options].some((o) => o.value === ''));
        ok('the required choice has no blank', ![...document.getElementById('pfv-1').options].some((o) => o.value === ''));
        submitParamForm();
        await deriving;
        const sent = calls('POST', /\/v1\/agents\/a1\/derive$/).slice(before);
        eq('a click-through sends both first options', sent[0].body.values, { tone: 'formal', grade: '5' });
        // "(none)" picked is sent as a blank value, not left out.
        await until(() => !paramFormDlg.open && paramFormResolve === null); await sleep(0);
        const deriving2 = deriveChild('a1', 'Homework Helper');
        await formOpened();
        document.getElementById('pfv-0').value = '';
        submitParamForm();
        await deriving2;
        const sent2 = calls('POST', /\/v1\/agents\/a1\/derive$/).slice(before);
        eq('(none) is sent blank', sent2[1].body.values, { tone: '', grade: '5' });
        // Setup values later: the chosen tone can be cleared.
        openV2Agent('a1', 'personality');
        a.state = 'RUNNING'; a.paramValues = { tone: 'casual', grade: '6' };
        renderSetupValues(a);
        eq('the stored tone is shown', document.getElementById('spv-tone').value, 'casual');
        document.getElementById('spv-tone').value = '';
        eq('cleared, it is sent empty', collectSetupValues(a), { tone: '', grade: '6' });
        // A default that differs from its option by case or a space starts on that option, not on the blank.
        a.parameters[0].default = ' Formal';
        await until(() => !paramFormDlg.open && paramFormResolve === null); await sleep(0);
        const deriving3 = deriveChild('a1', 'Homework Helper');
        await formOpened();
        eq('a default spelt otherwise starts on its option', document.getElementById('pfv-0').value, 'formal');
        submitParamForm();
        await deriving3;
        eq('and a click-through sends it', calls('POST', /\/v1\/agents\/a1\/derive$/).slice(before)[2].body.values, { tone: 'formal', grade: '5' });
        a.paramValues = { grade: '6' };
        renderSetupValues(a);
        eq('Setup values shows that default on its option too', document.getElementById('spv-tone').value, 'formal');
      } finally {
        v2Close(); Object.assign(a, was); window.__promptAnswer = null;
        if (paramFormDlg.open) paramFormDlg.close();
      }
    },
    // HB-1948: Saved instructions shows what setup saved as text, never as markup (an agent may have written it),
    // offers Confirm only for one not looked at, and says why for one a look cannot change.
    lookAtSavedOriginals: async () => {
      const a = agents.find((x) => x.id === 'a1'), was = { parameters: a.parameters, paramValues: a.paramValues, state: a.state, hasParamFiles: a.hasParamFiles };
      const MARKUP = '<img src="x" data-on-click="v2Close"><b>Shed</b> notes & <script>window.__savedOriginalRan = 1<\/script>';
      const NOT_RECORDED = 'no record of its original from setup; to share it, set it up again on a new agent, from its template or with the file uploaded';
      const sha = (c) => c.repeat(64);
      const shown = (soulState) => ({ originals: [
        { name: 'SOUL.md', key: 'soul', text: MARKUP, sha256: sha('a'), state: soulState },
        { name: 'AGENTS.md', key: 'agents', text: 'Water the beds at dawn', sha256: sha('b'), state: 'not-recorded', reason: NOT_RECORDED },
      ] });
      const PATH = /\/v1\/agents\/a1\/params\/originals$/;
      window.__answer = window.__answer || {};
      try {
        a.parameters = [{ key: 'tone', label: 'Tone', type: 'text', target: 'soul', required: false }];
        a.paramValues = { tone: 'calm' }; a.state = 'RUNNING'; a.hasParamFiles = false;
        openV2Agent('a1', 'personality');
        renderSetupValues(a);
        ok('no row before setup saved anything', document.getElementById('savedOriginalsRow').hidden);
        a.hasParamFiles = true;
        renderSetupValues(a);
        ok('the row once it has', !document.getElementById('savedOriginalsRow').hidden);
        window.__answer['GET /v1/agents/a1/params/originals'] = [{ body: shown('not-checked') }];
        document.getElementById('originalsBtn').click();
        const box = document.getElementById('savedOriginals');
        await until(() => box.querySelectorAll('pre').length === 2);
        const pres = [...box.querySelectorAll('pre')];
        eq('each text shown whole, as text', pres.map((p) => p.textContent), [MARKUP, 'Water the beds at dawn']);
        ok('none of its markup became an element, and nothing in it ran', pres.every((p) => p.childElementCount === 0) && !window.__savedOriginalRan);
        ok('each in a block marked untrusted', pres.every((p) => p.hasAttribute('data-untrusted')));
        eq('Confirm offered for the one not looked at, and only it', [...box.querySelectorAll('button')].map((b) => b.textContent.trim()), ['Confirm']);
        ok('it says what the text may be: ' + box.textContent, box.textContent.includes("it may hold another file's contents") && box.textContent.includes('make a new agent from the right text'));
        ok('the one with no record says why, in the share\'s words', box.textContent.includes('No record of its original from setup; to share it, set it up again on a new agent'));
        // Confirm asks, then vouches for the text shown by its sha256, and the answer is drawn.
        window.__confirmAnswer = true;
        window.__answer['POST /v1/agents/a1/params/originals'] = [
          { body: shown('checked') },
          { status: 409, body: { error: 'SOUL.md changed since you looked at it: look at it again. Nothing was confirmed.' } },
        ];
        const before = calls('POST', PATH).length;
        box.querySelector('button').click();
        await until(() => calls('POST', PATH).length > before && !box.querySelector('button'));
        eq('it sent the sha256 of the text shown', calls('POST', PATH).at(-1).body, { confirm: { soul: sha('a') } });
        ok('the question named the file: ' + window.__confirms.at(-1), window.__confirms.at(-1).includes('SOUL.md'));
        ok('drawn again: SOUL.md is carried now', box.textContent.includes('a Download or Send carries it'));
        // Changed since the look: the refusal is said, and nothing drawn as confirmed.
        await confirmSavedOriginal('soul', 'SOUL.md', sha('a'));
        const said = document.getElementById('editErr')?.textContent + ' ' + document.getElementById('toastBox').textContent;
        ok('a text changed since the look is refused, and said: ' + said, said.includes('changed since you looked at it'));
        // The two a look cannot change, changed since setup and no record: neither offers Confirm, each says why.
        // And the row is there while Setup values is not (a stopped agent): where the share's words send its owner.
        a.state = 'STOPPED';
        renderSetupValues(a);
        ok('Setup values hidden for a stopped agent', document.getElementById('setupValuesRow').hidden);
        ok('Saved instructions there all the same', !document.getElementById('savedOriginalsRow').hidden);
        window.__answer['GET /v1/agents/a1/params/originals'] = [{ body: { originals: [
          { name: 'SOUL.md', key: 'soul', text: 'Tidy the shed on Sundays', sha256: sha('c'), state: 'not-verified', reason: 'changed since setup; no original to share' },
          { name: 'AGENTS.md', key: 'agents', text: 'Water the beds at dawn', sha256: sha('b'), state: 'not-recorded', reason: NOT_RECORDED },
        ] } }];
        document.getElementById('originalsBtn').click();
        await until(() => box.textContent.includes('Tidy the shed on Sundays'));
        eq('both texts shown', [...box.querySelectorAll('pre')].map((p) => p.textContent), ['Tidy the shed on Sundays', 'Water the beds at dawn']);
        eq('no Confirm for either', [...box.querySelectorAll('button')].map((b) => b.textContent.trim()), []);
        ok('changed since setup says so: ' + box.textContent, box.textContent.includes('SOUL.md — Changed since setup; no original to share.'));
        ok('no record says so', box.textContent.includes('AGENTS.md — No record of its original from setup'));
      } finally {
        Object.assign(a, was); v2Close();
        delete window.__answer['GET /v1/agents/a1/params/originals'];
        delete window.__answer['POST /v1/agents/a1/params/originals'];
        delete window.__savedOriginalRan;
      }
    },
    setupValuesWarning: async () => {
      // HB-0567: Apply values and Reset say when the description could not take the values, rather than "applied".
      const a = agents.find((x) => x.id === 'a1'), was = { parameters: a.parameters, paramValues: a.paramValues, state: a.state };
      const said = () => document.getElementById('toastBox').textContent;
      const WARN = 'The files have the new values, but the description was changed meanwhile and was not filled in with them: too long.';
      window.__answer = window.__answer || {};
      try {
        a.parameters = [{ key: 'tone', label: 'Tone', type: 'text', target: 'soul', required: false }];
        a.paramValues = { tone: 'calm' }; a.state = 'RUNNING';
        openV2Agent('a1', 'personality');
        renderSetupValues(a);
        window.__answer['PUT /v1/agents/a1/params'] = [
          { body: { applied: true, values: { tone: 'calm' }, warning: WARN } },
          { body: { applied: true, values: { tone: 'calm' } } },
          { body: { applied: true, values: {}, warning: WARN } },
        ];
        await saveSetupValues();
        ok('Apply values says the warning: ' + said(), said().includes('Values applied, but') && said().includes('was not filled in'));
        renderSetupValues(Object.assign(agents.find((x) => x.id === 'a1'), { parameters: a.parameters, paramValues: { tone: 'calm' }, state: 'RUNNING' }));
        await saveSetupValues();
        // Said for its agent (named when its page is not the one open).
        ok('without one, the usual words', said().includes('Values applied —') && !said().includes('⚠'));
        window.__confirmAnswer = true;
        await resetSetupValues();
        ok('Reset says it too: ' + said(), said().includes('Reset to defaults, but') && said().includes('was not filled in'));
        eq('three applies sent', calls('PUT', /\/v1\/agents\/a1\/params$/).length >= 3, true);
      } finally {
        Object.assign(agents.find((x) => x.id === 'a1') ?? a, was); v2Close();
        delete window.__answer['PUT /v1/agents/a1/params'];
      }
    },
  });
