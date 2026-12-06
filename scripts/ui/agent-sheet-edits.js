  // The agent sheet (made-up data): an edit holds the redraw until it is saved, and stays across its tabs; a save's
  // answer, or a read's, lands on the agent it was for.
  Object.assign(T, {
    auditAiTabActsOnItsAgent: async () => {
      // #047: Use this for A, B's sheet opened while it saved: A is rebuilt, with A's box. #050: B's model button is on.
      const h = auditHold();
      const second = { id: 'p-two', name: 'Second source', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-5-5', models: [] };
      profiles.push(second);
      try {
        prepareEdit('a1', 'Homework Helper');
        $('editProfile').value = 'p-two'; onEditProfileChange();
        ok('A: the model button waits on Use this', $('modelBtn').disabled);
        prepareEdit('a2', 'Soccer Schedule');
        ok("B's own source is shown and its model button is on: " + $('modelBtn').title, $('editProfile').value === 'p1' && !$('modelBtn').disabled && !$('modelBtn').title);
        prepareEdit('a1', 'Homework Helper');
        $('editProfile').value = 'p-two'; $('editCheckpoint').checked = true;
        window.__confirmAnswer = true; window.__confirms = [];
        const before = calls('POST', /\/rebuild$/).length;
        h.once(/^\/v1\/agents\/a1$/, 'PATCH');
        const saving = switchProfile();
        await until(() => h.held.length === 1);
        prepareEdit('a2', 'Soccer Schedule'); $('editCheckpoint').checked = false;
        await h.free(); await saving;
        const rebuilt = calls('POST', /\/rebuild$/).slice(before);
        eq('A is rebuilt, with its box as it was', rebuilt.map((x) => [x.path, x.body]), [['/v1/agents/a1/rebuild', { checkpoint: true, stoppedWaits: true }]]);
        ok('the question names A: ' + window.__confirms.at(-1), window.__confirms.at(-1).includes('Homework Helper'));
        eq("B's sheet is still B's", editAgentId, 'a2');
      } finally {
        await h.free(); profiles.splice(profiles.indexOf(second), 1);
        window.__confirms = []; $('editCheckpoint').checked = true;
      }
    },
    // HB-0367: A's icon saved, its dialog closed and B's opened while it saved: B's stays open, with what was typed.
    auditIconSaveLeavesNextOpening: async () => {
      const h = auditHold();
      try {
        openV2Icon('a1');
        document.getElementById('v2IconInput').value = '🐣';
        h.once(/^\/v1\/agents\/a1$/, 'PATCH');
        const saving = v2IconSave(document.getElementById('v2IconSaveBtn'));
        await until(() => h.held.length === 1);
        v2IconDlg.close();
        openV2Icon('a2');
        document.getElementById('v2IconInput').value = '🏡';
        await h.free(); await saving;
        ok("B's dialog is still open", v2IconDlg.open && v2IconFor === 'a2');
        eq('with what was typed in it', document.getElementById('v2IconInput').value, '🏡');
        const patch = window.__calls.filter((c) => c.method === 'PATCH' && c.path === '/v1/agents/a1').at(-1);
        eq("A's icon was saved", patch && patch.body.icon, '🐣');
        v2IconDlg.close();
        // A's save ending while B's goes on leaves B's Save off: a second press would send it again.
        const btn = document.getElementById('v2IconSaveBtn');
        openV2Icon('a1');
        h.once(/^\/v1\/agents\/a1$/, 'PATCH');
        const first = v2IconSave(btn);
        await until(() => h.held.length === 1);
        v2IconDlg.close();
        openV2Icon('a2');
        ok('Save is on in the new opening', !btn.disabled);
        h.once(/^\/v1\/agents\/a2$/, 'PATCH');
        const second = v2IconSave(btn);
        await until(() => h.held.length === 2);
        h.held.shift()(); await first;
        ok("A's save ending leaves B's Save off", btn.disabled && v2IconDlg.open);
        await h.free(); await second;
        ok("B's own save turns it back on", !btn.disabled);
      } finally { await h.free(); if (v2IconDlg.open) v2IconDlg.close(); }
    },
    repliesStayWithTheirAgent: async () => {
      // HB-0583, HB-0584, HB-0591: A's image list and A's folder, answered after B's sheet opened, land on A alone.
      const h = auditHold();
      const toastText = () => $('toastBox').textContent;
      const folder = (id) => ({ id, legacy: true, kind: 'folder', hostPath: '/srv/made-up/' + id, mountName: id, access: 'ro' });
      try {
        // The image picker: A's list, late, over B's.
        editAgentId = 'a1';
        h.once(/\/v1\/runtime\/images$/);
        const pa = populateImagePicker('hatchabot/runtime:trial');
        await until(() => h.held.length === 1);
        editAgentId = 'a2';
        await populateImagePicker('');
        eq("B's pin: the fleet default", $('editImage').value, '');
        await h.free(); await pa;
        eq("A's late list leaves B's pin", $('editImage').value, '');
        ok("and A's pin is not offered as B's", ![...$('editImage').options].some((o) => o.value === 'hatchabot/runtime:trial'));
        // A, then B while its list loads, then A again before it came: A's picker is drawn again, and Pin waits for A's list.
        editAgentId = 'a1'; await populateImagePicker('hatchabot/runtime:trial');
        editAgentId = 'a2';
        h.once(/\/v1\/runtime\/images$/);
        const pb = populateImagePicker('');
        await until(() => h.held.length === 1);
        editAgentId = 'a1';
        h.once(/\/v1\/runtime\/images$/);
        const pa2 = populateImagePicker('hatchabot/runtime:trial');
        await until(() => h.held.length === 2);
        eq("A again: its own pin, loading", [$('editImage').value, $('editImage').options.length], ['hatchabot/runtime:trial', 1]);
        const pinMark = window.__calls.length;
        await saveImagePin();
        eq('Pin while it loads sends nothing', window.__calls.slice(pinMark).filter((x) => x.method === 'PATCH').length, 0);
        await h.free(); await pb; await pa2;
        eq("then A's list, with A's pin", $('editImage').value, 'hatchabot/runtime:trial');
        // The Data tab: A's folder, added late, is not drawn in B's list.
        editAgentId = 'a1';
        $('pathNew').value = '/srv/made-up/notes'; $('pathAccess').value = 'ro';
        window.__answer = { 'POST /v1/agents/a1/data-sources': [{ body: { dataSources: [folder('a-old')] } }] };
        h.once(/\/v1\/agents\/a1\/data-sources$/, 'POST');
        const added = addDataSource();
        await until(() => h.held.length === 1);
        editAgentId = 'a2';
        renderDataList([folder('b-one'), folder('b-two')]);
        await h.free(); await added;
        eq("B's list stays B's", editData.map((d) => d.id), ['b-one', 'b-two']);
        ok("A's add is said with its name: " + toastText(), toastText().startsWith('Homework Helper: Folder added'));
        window.__confirmAnswer = true;
        window.__answer = { 'PATCH /v1/agents/a2': [{ body: { dataSources: [folder('b-two')] } }] };
        await removeDataSource('b-one');
        eq("B's legacy folder removal sends B's other folders, to B", calls('PATCH', /\/v1\/agents\/a2$/).at(-1).body, { sharedPaths: ['/srv/made-up/b-two'] });
        // A value typed for A and not added does not carry to B.
        prepareEdit('a1', 'Homework Helper');
        $('envName').value = 'MADE_UP_KEY'; $('envValue').value = 'made-up-value'; $('pathNew').value = '/srv/made-up/a';
        prepareEdit('a1', 'Homework Helper');
        eq('the same agent again: its own draft', $('envValue').value, 'made-up-value');
        prepareEdit('a2', 'Soccer Schedule');
        eq('another agent: the boxes are empty', [$('envName').value, $('envValue').value, $('pathNew').value], ['', '', '']);
        // And the choices beside them: write access, a public repo.
        prepareEdit('a1', 'Homework Helper');
        $('pathAccess').value = 'rw'; $('repoAccess').value = 'rw'; $('repoPublic').checked = true; onRepoPublic();
        prepareEdit('a1', 'Homework Helper');
        eq('the same agent again: its choices', [$('pathAccess').value, $('repoPublic').checked], ['rw', true]);
        prepareEdit('a2', 'Soccer Schedule');
        eq('another agent: read-only, not public', [$('pathAccess').value, $('repoAccess').value, $('repoPublic').checked], ['ro', 'ro', false]);
      } finally {
        await h.free(); window.__answer = {}; window.__confirmAnswer = true;
        for (const f of ['envName', 'envValue', 'pathNew']) $(f).value = '';
        $('pathAccess').value = 'ro'; $('repoAccess').value = 'ro'; $('repoPublic').checked = false; onRepoPublic();
        editAgentId = null; delete $('editImage').dataset.agent; delete $('editImage').dataset.loading;
      }
    },
    sheetRepliesStayWithTheirAgent: async () => {
      // HB-0590, HB-0587: a class or an app update for A, answered after B's sheet opened, leaves B's sheet alone and names A.
      const h = auditHold();
      const SHA = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0';
      const APP = { app: 'demoapp', name: 'Demo App', source: '/home/tester/demoapp', ref: 'HEAD', sha: SHA, previousSha: null,
        installedAt: new Date(Date.now() - 3600e3).toISOString(), testOk: true, tasks: ['demoapp-tick'] };
      const toastText = () => $('toastBox').textContent;
      const paint = window.renderModelPickerForAgent, painted = [];
      window.__override['/v1/agent-classes'] = { classes: [{ id: 'class-school', name: 'School', model: 'claude-sonnet-5' }] };
      window.__override['/v1/agents/a1/app'] = { app: APP, pending: null, canChange: true };
      window.__override['/v1/agents/a2/app'] = { app: APP, pending: null, canChange: true };
      try {
        v2AppCache = null;
        openV2Agent('a1', 'overview');
        await until(() => $('editClass') && $('editClass').querySelector('option[value="class-school"]') && $('v2AppUpdateBtn'));
        // The class.
        window.renderModelPickerForAgent = (a) => { painted.push(a && a.id); return paint(a); };
        $('editClass').value = 'class-school';
        window.__answer = { 'POST /v1/agents/a1/class': [{ body: { classId: 'class-school', rebuild: false } }] };
        h.once(/\/v1\/agents\/a1\/class$/, 'POST');
        const set = assignClass();
        await until(() => h.held.length === 1);
        v2AppCache = null;
        openV2Agent('a2', 'overview');
        await until(() => v2AgentId === 'a2' && $('editClass') && $('v2AppUpdateBtn'));
        await h.free(); await set;
        eq("B's model menu is not drawn for A", painted.filter((x) => x === 'a1'), []);
        ok('A is named: ' + toastText(), toastText().startsWith('Homework Helper: Class set'));
        window.renderModelPickerForAgent = paint;
        // The app update: A needs a value, and B's sheet is open.
        v2AppCache = null;
        openV2Agent('a1', 'overview');
        await until(() => v2AgentId === 'a1' && $('v2AppUpdateBtn'));
        window.__answer = { 'POST /v1/agents/a1/app/update': [{ status: 400, body: { error: 'Needs a value for: mailbox.', needs: [{ key: 'mailbox', label: 'its address', type: 'email' }], unchanged: true } }] };
        h.once(/\/v1\/agents\/a1\/app\/update$/, 'POST');
        const up = v2AppUpdate('a1', $('v2AppUpdateBtn'));
        await until(() => h.held.length === 1);
        v2AppCache = null;
        openV2Agent('a2', 'overview');
        await until(() => v2AgentId === 'a2' && $('v2AppUpdateBtn'));
        await h.free(); await up;
        ok("no form for A's value in B's sheet", !$('v2AppV_mailbox'));
        ok('A is named: ' + toastText(), toastText().startsWith("Homework Helper's app was not updated: it needs a value first"));
        // A's own sheet, but on another tab when it answers: the App row is not on screen, so where to give it is said.
        v2AppCache = null;
        openV2Agent('a1', 'overview');
        await until(() => v2AgentId === 'a1' && $('v2AppUpdateBtn'));
        window.__answer = { 'POST /v1/agents/a1/app/update': [{ status: 400, body: { error: 'Needs a value for: mailbox.', needs: [{ key: 'mailbox', label: 'its address', type: 'email' }], unchanged: true } }] };
        h.once(/\/v1\/agents\/a1\/app\/update$/, 'POST');
        const up2 = v2AppUpdate('a1', $('v2AppUpdateBtn'));
        await until(() => h.held.length === 1);
        openV2Agent('a1', 'advanced');
        await until(() => v2Tab === 'advanced' && !$('v2AppOut'));
        await h.free(); await up2;
        eq('its Advanced tab: said where to give it, with its name', toastText(), "Homework Helper's app was not updated: it needs a value first. Give it on its Overview, under App, and press Update again.");
      } finally {
        await h.free(); window.renderModelPickerForAgent = paint; window.__answer = {};
        for (const k of ['/v1/agent-classes', '/v1/agents/a1/app', '/v1/agents/a2/app']) delete window.__override[k];
        v2AppCache = null; try { v2Close(); } catch {}
      }
    },
    savedEditsLetTheSheetRedraw: async () => {
      // HB-0475: an edit saved no longer holds back the redraw after Start or Stop; one typed and not saved still does.
      const list = await (await fetch('/v1/agents')).json();
      const a = list.find((x) => x.id === 'a1');
      const set = async (state) => { window.__override['/v1/agents'] = list.map((x) => x.id === a.id ? { ...x, state } : x); await refresh(false); };
      try {
        await set('RUNNING');
        openV2Agent(a.id, 'personality');
        await until(() => $('v2Pane').querySelector('#editDesc'));
        const desc = $('editDesc');
        desc.value = 'Helps with homework, made up.';
        desc.dispatchEvent(new Event('input', { bubbles: true }));
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        await set('STOPPED');
        eq('typed and not saved: the redraw waits', v2SheetDrawnState, 'RUNNING');
        await saveDescription();
        await set('STOPPED');
        eq('saved: the next poll redraws it', v2SheetDrawnState, 'STOPPED');
        await set('RUNNING');
        eq('and Start redraws it again', v2SheetDrawnState, 'RUNNING');
      } finally {
        delete window.__override['/v1/agents']; await refresh(false);
        try { v2Close(); v2EditFor = null; v2SheetNotes.clear(); } catch {}
      }
    },
    sheetEditCountsUntilItsSave: async () => {
      // HB-0475 (review): an edit counts while its control differs from what it was. A token Connect used, then Stop:
      // the tab is drawn again. A slow rename of A, B's sheet opened and B's name typed: B keeps its name, its header and its hold.
      const list = await (await fetch('/v1/agents')).json();
      const set = async (id, state) => { window.__override['/v1/agents'] = list.map((x) => x.id === id ? { ...x, state } : x); await refresh(false); };
      const type = (el, value) => { el.focus(); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); el.blur(); };
      const h = auditHold();
      window.__override['/v1/agents/a1/channels'] = { channels: [], imageSupports: ['telegram'], spare: {} };
      try {
        // Telegram: the token typed, then used by Connect.
        await set('a1', 'RUNNING');
        openV2Agent('a1', 'messaging');
        const tok = await until(() => $('v2TgTokenIn'));
        $('v2TgToken').hidden = false;
        type(tok, 'made-up-token');
        await set('a1', 'STOPPED');
        eq('a token typed and not used: the redraw waits', v2SheetDrawnState, 'RUNNING');
        window.__confirmAnswer = true;
        window.__answer = { 'POST /v1/agents/a1/telegram': [{ body: { username: 'MadeUpBot', atNextStart: true } }] };
        await v2AddTelegram('a1', true);
        eq('Connect used it: the tab is drawn for the stopped agent', v2SheetDrawnState, 'STOPPED');
        v2Close(); v2SheetNotes.clear();
        // The rename: A's, slow; B's sheet opened meanwhile.
        await set('a2', 'RUNNING');
        openV2Agent('a1', 'personality');
        await until(() => v2AgentId === 'a1' && $('v2Pane').querySelector('#editName') && $('editName').value === 'Homework Helper');
        type($('editName'), 'Homework Helper, renamed');
        h.once(/\/v1\/agents\/a1$/, 'PATCH');
        const renamed = renameAgent();
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'personality');
        await until(() => v2AgentId === 'a2' && $('v2Pane').querySelector('#editName') && $('editName').value === 'Soccer Schedule');
        type($('editName'), 'Soccer Schedule, typed');
        await h.free(); await renamed;
        eq("B's header is B's", $('editAgent').textContent, 'Soccer Schedule');
        ok('A is named: ' + $('toastBox').textContent, $('toastBox').textContent.startsWith('Homework Helper: Renamed'));
        await set('a2', 'STOPPED');
        eq("B's name, typed and not saved, still holds the redraw", v2SheetDrawnState, 'RUNNING');
        eq('and stays as typed', $('editName').value, 'Soccer Schedule, typed');
      } finally {
        await h.free(); window.__answer = {}; window.__confirmAnswer = true;
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/channels']; await refresh(false);
        try { v2Close(); v2EditFor = null; v2SheetNotes.clear(); } catch {}
      }
    },
    sheetRefillsAreNotEdits: async () => {
      // HB-0475 (second review): a control code fills again is noted as filled, so it holds no redraw: a connection
      // attached (the picker and its box drawn again), the model menu opened and then drawn for a class, the
      // swap row filled again with the memory row.
      const list = await (await fetch('/v1/agents')).json();
      const a = list.find((x) => x.id === 'a1');
      let state = 'RUNNING';
      const flip = async () => { state = state === 'RUNNING' ? 'STOPPED' : 'RUNNING'; window.__override['/v1/agents'] = list.map((x) => x.id === a.id ? { ...x, state } : x); await refresh(false); return state; };
      const press = (el) => { el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); el.focus(); el.blur(); };
      const pick = (el, value) => { press(el); if (el.type === 'checkbox') el.checked = value; else el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); };
      const conn = { id: 'c-made-up', kind: 'google', email: 'calendar@example.org', services: ['gmail'], createdAt: '2026-10-01T00:00:00Z', attachedTo: [] };
      window.__override['/v1/connections'] = { connections: [conn] };
      window.__override['/v1/agents/a1/connections'] = { accounts: [] };
      try {
        await flip(); await flip(); // RUNNING, drawn
        // A connection attached: the picker and the no-send box are drawn again by its success.
        openV2Agent('a1', 'knowledge');
        await until(() => $('v2Pane').querySelector('#connAttachPick option[value="c-made-up"]'));
        pick($('connAttachPick'), 'c-made-up'); pick($('connNoSend'), false);
        window.__answer = { 'POST /v1/agents/a1/connections/attach': [{ body: { live: true } }] };
        window.__override['/v1/connections'] = { connections: [{ ...conn, attachedTo: [{ id: 'a1' }] }] };
        await attachConnection();
        await until(() => !$('connAttachPick').querySelector('option[value="c-made-up"]'));
        eq('attached: the tab redraws for the new state', await flip(), v2SheetDrawnState);
        // The model menu opened and closed, then drawn again for a class with another model.
        openV2Agent('a1', 'ai');
        await until(() => $('v2Pane').querySelector('#editModel'));
        press($('editModel'));
        renderModelPickerForAgent({ ...a, profileModels: ['claude-sonnet-5', 'claude-opus-4-8'], profileDefaultModel: 'claude-sonnet-5', modelOverride: 'claude-opus-4-8' });
        eq('the menu drawn for the class: the tab redraws', await flip(), v2SheetDrawnState);
        // The memory and swap rows fill each other.
        openV2Agent('a1', 'advanced');
        await until(() => $('v2Pane').querySelector('#editSwapAllowance'));
        press($('editSwapAllowance')); press($('editMemoryCap'));
        fillMemoryCapRow({ ...v2Find('a1'), memoryCap: '4g', memoryCapEffective: '4g', swapAllowance: 'off' });
        eq('the rows filled again: the tab redraws', await flip(), v2SheetDrawnState);
        // And a box really typed in still holds it.
        const env = $('envName');
        env.focus(); env.value = 'MADE_UP_KEY'; env.dispatchEvent(new Event('input', { bubbles: true })); env.blur();
        const held = v2SheetDrawnState;
        await flip();
        eq('a name typed and not added: it waits', v2SheetDrawnState, held);
        env.value = '';
      } finally {
        window.__answer = {};
        for (const k of ['/v1/agents', '/v1/connections', '/v1/agents/a1/connections']) delete window.__override[k];
        await refresh(false);
        try { v2Close(); v2EditFor = null; v2SheetNotes.clear(); } catch {}
      }
    },
    editAnswersFollowWhatIsShown: async () => {
      // HB-0584, HB-0475 (third review): what a save in an agent's edit forms comes back with goes by what is on screen
      // (forAgent). A's variable removed, answered after B's Advanced tab opened: B's list stays B's, and A is named.
      // A's add refused while B's Overview shows: said in a toast with A's name, not under forms out of sight. B's
      // Schedule tab after an edit left on A's Advanced tab: A's edit holds nothing of B's. A file that would not
      // load: nothing unsaved.
      const list = await (await fetch('/v1/agents')).json();
      const set = async (state) => { window.__override['/v1/agents'] = list.map((x) => x.id === 'a2' ? { ...x, state } : x); await refresh(false); };
      const toastText = () => $('toastBox').textContent;
      const type = (el, value) => { el.focus(); el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); el.blur(); };
      const h = auditHold();
      try {
        await set('RUNNING');
        // A's variable removed; B's Advanced tab opened while it went.
        openV2Agent('a1', 'advanced');
        await until(() => v2AgentId === 'a1' && editAgentId === 'a1' && $('v2Pane').querySelector('#envList'));
        renderEnvList([{ id: 'env-a', name: 'MADE_UP_A' }]);
        window.__confirmAnswer = true;
        window.__answer = { 'DELETE /v1/agents/a1/env/env-a': [{ body: { envVars: [] } }] };
        h.once(/\/v1\/agents\/a1\/env\/env-a$/, 'DELETE');
        const mark = window.__calls.length;
        const removed = removeEnvVar('env-a', 'MADE_UP_A');
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'advanced');
        await until(() => v2AgentId === 'a2' && editAgentId === 'a2' && $('v2Pane').querySelector('#envList'));
        renderEnvList([{ id: 'env-b', name: 'MADE_UP_B' }]);
        await h.free(); await removed;
        ok("B's list stays B's: " + $('envList').textContent.trim(), $('envList').textContent.includes('MADE_UP_B'));
        ok('A is named: ' + toastText(), toastText().startsWith('Homework Helper: MADE_UP_A removed'));
        eq('removed from A', window.__calls.slice(mark).filter((x) => x.method === 'DELETE').map((x) => x.path), ['/v1/agents/a1/env/env-a']);
        // A's add refused, B's Overview open: the forms are still A's, out of sight.
        openV2Agent('a1', 'advanced');
        await until(() => v2AgentId === 'a1' && editAgentId === 'a1' && $('v2Pane').contains($('editErr')));
        $('envName').value = 'MADE_UP_KEY'; $('envValue').value = 'made-up-value';
        window.__answer = { 'POST /v1/agents/a1/env': [{ status: 400, body: { error: 'That name is taken.' } }] };
        await addEnvVar();
        eq('A shown: said under its forms', $('editErr').textContent, 'That name is taken.');
        window.__answer = { 'POST /v1/agents/a1/env': [{ status: 400, body: { error: 'That name is taken.' } }] };
        h.once(/\/v1\/agents\/a1\/env$/, 'POST');
        const adding = addEnvVar();
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'overview');
        await until(() => v2AgentId === 'a2' && v2Tab === 'overview' && !$('v2Pane').contains($('editErr')));
        eq("B's Overview: the forms are still A's", editAgentId, 'a1');
        await h.free(); await adding;
        eq('said in a toast, with its name', toastText(), 'Homework Helper: That name is taken.');
        eq('not under the forms out of sight', $('editErr').textContent, '');
        // A's search test, answered after B's Advanced tab opened: not under B's button, said with A's name.
        openV2Agent('a1', 'advanced');
        await until(() => v2AgentId === 'a1' && editAgentId === 'a1' && $('v2Pane').querySelector('#agentSearchTestBtn'));
        window.__answer = { 'POST /v1/agents/a1/search-test': [{ body: { ok: true, detail: 'Search works: DuckDuckGo answered.' } }] };
        h.once(/\/v1\/agents\/a1\/search-test$/, 'POST');
        const testing = testAgentSearch();
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'advanced');
        await until(() => v2AgentId === 'a2' && editAgentId === 'a2' && $('v2Pane').querySelector('#agentSearchTestOut'));
        await h.free(); await testing;
        eq("not under B's button", $('agentSearchTestOut').textContent, '');
        eq("said with A's name", toastText(), 'Homework Helper: ✓ Search works: DuckDuckGo answered.');
        // People who use another agent: A's list, answered after B's forms were filled, is not drawn in them.
        editAgentId = 'a1';
        window.__override['/v1/agents/a1/known-people'] = [{ userId: 'u-made-up', name: 'Sam Example' }];
        h.once(/\/v1\/agents\/a1\/known-people$/);
        const known = renderKnownPeople();
        await until(() => h.held.length === 1);
        editAgentId = 'a2'; $('tgKnownPeople').innerHTML = '';
        await h.free(); await known;
        ok("A's people are not offered on B's: " + $('tgKnownPeople').textContent, !$('tgKnownPeople').textContent.includes('Sam Example'));
        editAgentId = 'a1';
        await renderKnownPeople();
        ok("on A's, Add adds to A: " + $('tgKnownPeople').innerHTML, [...$('tgKnownPeople').querySelectorAll('button')].some((b) => b.getAttribute('data-on-click') === 'addKnownPerson' && b.getAttribute('data-on-click-args') === JSON.stringify(['a1', 'u-made-up', 'Sam Example'])));
        // An edit left on A's Advanced tab, then B's Schedule tab.
        openV2Agent('a1', 'advanced');
        await until(() => v2AgentId === 'a1' && $('v2Pane').querySelector('#envName'));
        type($('envName'), 'MADE_UP_SECOND');
        ok('typed on A: unsaved', v2SheetUnsaved());
        openV2Agent('a2', 'schedule');
        await until(() => v2AgentId === 'a2' && $('v2Pane').contains($('cronBody')));
        ok("B's Schedule: A's edit is not B's", !v2SheetUnsaved());
        await set('STOPPED');
        eq('so Stop redraws it', v2SheetDrawnState, 'STOPPED');
        // A file that would not load: the file chosen is noted with it.
        openV2Agent('a1', 'personality');
        await until(() => v2AgentId === 'a1' && $('v2Pane').querySelector('#editFile') && $('editContent').value !== 'Loading…');
        window.__answer = { 'GET /v1/agents/a1/files/MEMORY.md': [{ status: 413, body: { error: 'MEMORY.md is over the size limit.' } }] };
        $('editFile').value = 'MEMORY.md'; $('editFile').dispatchEvent(new Event('change', { bubbles: true }));
        await until(() => $('editErr').textContent.includes('nothing to save'));
        ok('it would not load: nothing unsaved', !v2SheetUnsaved());
      } finally {
        await h.free(); window.__answer = {}; window.__confirmAnswer = true;
        for (const f of ['envName', 'envValue']) $(f).value = '';
        $('editFile').value = 'SOUL.md'; $('editErr').textContent = ''; $('tgKnownPeople').innerHTML = '';
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/known-people']; await refresh(false);
        try { v2Close(); v2EditFor = null; v2SheetNotes.clear(); } catch {}
      }
    },
    scheduleFormAndTestsStayWithTheirAgent: async () => {
      // HB-0591 (fifth review): a task typed on A's Schedule tab is not carried to B's, nor added there. A folder's Test,
      // answered after B's Knowledge tab opened, is not drawn under B's rows: said with A's name (checkDataSource).
      const h = auditHold();
      const toastText = () => $('toastBox').textContent;
      try {
        openV2Agent('a1', 'schedule');
        await until(() => v2AgentId === 'a1' && $('v2Pane').contains($('cronBody')));
        $('cronName').value = 'Water reminder'; $('cronMsg').value = 'Water the beds'; $('cronMode').value = 'every'; cronModeChanged(); $('cronEvery').value = '30';
        openV2Agent('a2', 'schedule');
        await until(() => v2AgentId === 'a2' && cronAgentId === 'a2' && $('v2Pane').contains($('cronBody')));
        eq("B's form is empty", ['cronName', 'cronMsg', 'cronEvery', 'cronMode'].map((id) => $(id).value), ['', '', '', 'cron']);
        const mark = window.__calls.length;
        await addCronJob();
        eq('and Add there creates nothing', window.__calls.slice(mark).filter((c) => c.method === 'POST' && /\/crons$/.test(c.path)).length, 0);
        $('cronErr').textContent = '';
        // A folder's Test, slow; B's Knowledge tab opened meanwhile.
        const folder = (id) => ({ id, kind: 'folder', hostPath: '/srv/made-up/' + id, mountName: id, access: 'ro' });
        openV2Agent('a1', 'knowledge');
        await until(() => v2AgentId === 'a1' && editAgentId === 'a1' && $('v2Pane').querySelector('#dataList'));
        renderDataList([folder('a-notes')]);
        const testBtn = await until(() => $('dataList').querySelector('[data-ds="a-notes"] button'));
        window.__answer = { 'POST /v1/agents/a1/data-sources/a-notes/check': [{ body: { ok: true, message: 'The folder is there and readable.' } }] };
        h.once(/\/v1\/agents\/a1\/data-sources\/a-notes\/check$/, 'POST');
        const checking = checkDataSource('a-notes', testBtn);
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'knowledge');
        await until(() => v2AgentId === 'a2' && editAgentId === 'a2' && $('v2Pane').querySelector('#dataList'));
        renderDataList([folder('b-notes')]);
        await h.free(); await checking;
        ok("not under B's rows: " + $('dataList').textContent, !$('dataList').textContent.includes('readable'));
        eq("said with A's name", toastText(), 'Homework Helper: ✅ The folder is there and readable.');
      } finally {
        await h.free(); window.__answer = {};
        for (const id of ['cronName', 'cronMsg', 'cronEvery']) $(id).value = '';
        $('cronMode').value = 'cron'; cronModeChanged(); $('cronErr').textContent = '';
        try { v2Close(); v2EditFor = null; v2SheetNotes.clear(); } catch {}
      }
    },
    savedAfterARefillHoldsNothing: async () => {
      // HB-0475 (fourth review): a rename answered after the sheet was closed and opened again. The box shows what the
      // new open filled it with; the name sent is not noted under it, so it holds no redraw (and says nothing unsaved).
      const list = await (await fetch('/v1/agents')).json();
      const set = async (state) => { window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, state } : x); await refresh(false); };
      const h = auditHold();
      try {
        await set('RUNNING');
        openV2Agent('a1', 'personality');
        await until(() => v2AgentId === 'a1' && $('v2Pane').querySelector('#editName') && $('editName').value === 'Homework Helper');
        const name = $('editName');
        name.focus(); name.value = 'Homework Helper, renamed'; name.dispatchEvent(new Event('input', { bubbles: true })); name.blur();
        h.once(/\/v1\/agents\/a1$/, 'PATCH');
        const renamed = renameAgent();
        await until(() => h.held.length === 1);
        // Closed, as its close event does (that comes with an animation frame, which a headless run may hold back).
        v2Close(); v2AgentId = null; v2EditFor = null; v2SheetNotes.clear(); if (typeof v2NotesFor !== 'undefined') v2NotesFor = null;
        openV2Agent('a1', 'personality');
        await until(() => v2AgentId === 'a1' && $('v2Pane').querySelector('#editName') && $('editName').value === 'Homework Helper');
        await h.free(); await renamed;
        ok('the box as filled: nothing unsaved', !v2SheetUnsaved());
        await set('STOPPED');
        eq('so Stop redraws it', v2SheetDrawnState, 'STOPPED');
      } finally {
        await h.free(); delete window.__override['/v1/agents']; await refresh(false);
        try { v2Close(); v2EditFor = null; v2SheetNotes.clear(); } catch {}
      }
    },
    imageChoiceStaysAcrossTabs: async () => {
      // Sixth review: an image chosen on Advanced and not pinned yet stays when another tab is opened and Advanced again;
      // the sheet still counts it unsaved, and the machine's images are not read again.
      const imgs = /\/v1\/runtime\/images$/;
      const shut = () => { v2Close(); v2AgentId = null; v2EditFor = null; v2SheetNotes.clear(); if (typeof v2NotesFor !== 'undefined') v2NotesFor = null; };
      window.__override['/v1/runtime/images'] = { default: 'hatchabot/runtime:2026.9.8', tags: [
        { tag: 'hatchabot/runtime:made-up-one', exists: true, relation: 'newer' }, { tag: 'hatchabot/runtime:made-up-two', exists: true, relation: 'older' }] };
      const h = auditHold();
      try {
        shut(); delete $('editImage').dataset.agent; delete $('editImage').dataset.loading;
        // Eighth review: while its list loads, another tab and back does not read it again; the load under way fills it.
        h.once(imgs);
        const before = calls('GET', imgs).length;
        openV2Agent('a1', 'advanced');
        await until(() => h.held.length === 1);
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#editName'));
        openV2Agent('a1', 'advanced');
        await until(() => $('v2Pane').querySelector('#editImage'));
        await sleep(50);
        eq('loading: the images not read again', calls('GET', imgs).length - before, 0);
        await h.free();
        await until(() => $('v2Pane').querySelector('#editImage') && !$('editImage').dataset.loading && [...$('editImage').options].some((o) => o.value === 'hatchabot/runtime:made-up-two'));
        await sleep(50);
        const read = calls('GET', imgs).length;
        const sel = $('editImage');
        ok('a choice to make', sel.value !== 'hatchabot/runtime:made-up-two');
        sel.value = 'hatchabot/runtime:made-up-two'; sel.dispatchEvent(new Event('change', { bubbles: true }));
        ok('chosen: unsaved', v2SheetUnsaved());
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#editName'));
        openV2Agent('a1', 'advanced');
        await until(() => $('v2Pane').querySelector('#editImage'));
        await sleep(50);
        eq('back on Advanced: still chosen, still unsaved, the images not read again', [$('editImage').value, v2SheetUnsaved(), calls('GET', imgs).length - read], ['hatchabot/runtime:made-up-two', true, 0]);
        // Seventh review: a pin changed elsewhere (Bulk actions) while the sheet is open shows on Advanced, when nothing else is chosen here.
        sel.value = v2SheetNotes.get(sel); sel.dispatchEvent(new Event('change', { bubbles: true }));
        ok('the choice put back: nothing unsaved', !v2SheetUnsaved());
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#editName'));
        const list = await (await fetch('/v1/agents')).json();
        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, image: 'hatchabot/runtime:made-up-one' } : x);
        await refresh(false);
        // Ninth review: that refill loads as the first fill does: only the new pin offered, and Pin waits, until its list comes.
        h.once(imgs);
        openV2Agent('a1', 'advanced');
        await until(() => h.held.length === 1);
        eq('refilling: only the new pin, loading', [$('editImage').value, $('editImage').options.length, $('editImage').dataset.loading], ['hatchabot/runtime:made-up-one', 1, '1']);
        const pinMark = window.__calls.length;
        await saveImagePin();
        eq('Pin while it loads sends nothing', window.__calls.slice(pinMark).filter((x) => x.method === 'PATCH').length, 0);
        await h.free();
        await until(() => $('editImage').value === 'hatchabot/runtime:made-up-one' && !$('editImage').dataset.loading && $('editImage').options.length > 1);
        ok('the new pin shown, nothing unsaved', !v2SheetUnsaved());
      } finally {
        await h.free();
        delete window.__override['/v1/runtime/images']; delete window.__override['/v1/agents']; await refresh(false);
        shut(); editAgentId = null; delete $('editImage').dataset.agent; delete $('editImage').dataset.loading;
      }
    },
    runtimeChoicesStayAcrossTabs: async () => {
      // Ninth review: embed mode, memory cap and swap by the image's rule. A choice not saved yet stays when another tab is
      // opened and Advanced again, and counts as unsaved; a change made elsewhere shows when nothing is chosen here.
      const shut = () => { v2Close(); v2AgentId = null; v2EditFor = null; v2SheetNotes.clear(); if (typeof v2NotesFor !== 'undefined') v2NotesFor = null; };
      const MENUS = ['editEmbedMode', 'editMemoryCap', 'editSwapAllowance'];
      const change = (el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
      const tabAndBack = async () => {
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#editName'));
        openV2Agent('a1', 'advanced');
        await until(() => MENUS.every((id) => $('v2Pane').querySelector('#' + id)));
        await sleep(50);
      };
      const dfltWas = myAccount.memoryCapDefault;
      try {
        shut();
        openV2Agent('a1', 'advanced');
        await until(() => MENUS.every((id) => $('v2Pane').querySelector('#' + id)));
        ok('opened: nothing unsaved', !v2SheetUnsaved());
        const chosen = MENUS.map((id) => { const el = $(id), o = [...el.options].find((x) => x.value !== el.value); change(el, o.value); return o.value; });
        ok('chosen: unsaved', v2SheetUnsaved());
        // Tenth review: the fleet default changed meanwhile (Settings): a kept choice's menu is worded afresh, its value kept.
        myAccount.memoryCapDefault = chosen[1] === '6g' ? '4g' : '6g';
        await tabAndBack();
        eq('back on Advanced: each still chosen', MENUS.map((id) => $(id).value), chosen);
        ok('and still unsaved', v2SheetUnsaved());
        eq('the cap menu names the fleet default as it is now', [...$('editMemoryCap').options].filter((o) => o.textContent.includes('(the fleet default)')).map((o) => o.value), [myAccount.memoryCapDefault]);
        myAccount.memoryCapDefault = dfltWas;
        for (const id of MENUS) change($(id), v2SheetNotes.get($(id)));
        ok('put back: nothing unsaved', !v2SheetUnsaved());
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#editName'));
        const list = await (await fetch('/v1/agents')).json();
        const was = list.find((x) => x.id === 'a1');
        const moved = { embedMode: (was.embedMode || 'baked') === 'baked' ? 'shared' : 'baked', memoryCap: was.memoryCap === '4g' ? '2g' : '4g', swapAllowance: was.swapAllowance === 'off' ? '' : 'off' };
        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, ...moved } : x);
        await refresh(false);
        openV2Agent('a1', 'advanced');
        await until(() => $('v2Pane').querySelector('#editMemoryCap') && $('editMemoryCap').value === moved.memoryCap);
        eq('changed elsewhere, nothing chosen here: shown', MENUS.map((id) => $(id).value), [moved.embedMode, moved.memoryCap, moved.swapAllowance]);
        ok('and nothing unsaved', !v2SheetUnsaved());
      } finally {
        myAccount.memoryCapDefault = dfltWas;
        delete window.__override['/v1/agents']; await refresh(false);
        shut(); editAgentId = null;
      }
    },
    scheduleEditStaysAcrossTabs: async () => {
      // Tenth review: Edit, Overview, back to Schedule, change the message, Save: the one task is changed, not added again.
      // Only another agent, or cancel, ends the edit.
      const clear = () => { for (const id of ['cronName', 'cronExpr', 'cronEvery', 'cronTz', 'cronMsg']) $(id).value = ''; $('cronErr').textContent = ''; };
      window.__crons = [{ id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', message: 'Good morning', enabled: true, payloadKind: 'agentTurn' }];
      try {
        openV2Agent('a1', 'schedule');
        await until(() => cronAgentId === 'a1' && cronCache.some((c) => c.id === 'c1') && $('v2Pane').contains($('cronBody')));
        editCronJob('c1');
        openV2Agent('a1', 'overview');
        await until(() => v2Tab === 'overview' && !$('v2Pane').contains($('cronBody')));
        openV2Agent('a1', 'schedule');
        await until(() => $('v2Pane').contains($('cronBody')) && cronCache.some((c) => c.id === 'c1'));
        await sleep(50);
        eq('back on Schedule: still the edit, its button and its note', [cronEditingId, $('cronAddBtn').textContent, $('cronEditNote').style.display, $('cronName').value], ['c1', 'Save changes', '', 'Morning brief']);
        const mark = window.__calls.length;
        $('cronMsg').value = 'Good morning, made up';
        $('cronAddBtn').click();
        await until(() => $('cronAddBtn').textContent === 'Add task' && !$('cronAddBtn').disabled);
        const after = window.__calls.slice(mark);
        eq('the one task changed in place', after.filter((c) => c.method === 'PATCH').map((c) => [c.path, c.body]), [['/v1/agents/a1/crons/c1', { message: 'Good morning, made up' }]]);
        eq('and none added', after.filter((c) => c.method === 'POST' && /\/crons$/.test(c.path)).length, 0);
        // Another agent's Schedule tab ends it.
        editCronJob('c1');
        openV2Agent('a2', 'schedule');
        await until(() => cronAgentId === 'a2');
        eq('another agent: the edit ends', [cronEditingId, $('cronAddBtn').textContent, $('cronName').value], [null, 'Add task', '']);
      } finally {
        cancelCronEdit(); v2Close(); window.__crons = []; clear();
      }
    },
    scheduleEditEndsWithTheSheet: async () => {
      // Eleventh review: Edit, close the sheet, the task changes elsewhere, open it again and Save. Closing the sheet ended
      // the edit, so nothing of the old task is sent back over the change. And a Save sends only what was changed from what
      // Edit put in the form: a name changed elsewhere meanwhile stays.
      const clear = () => { for (const id of ['cronName', 'cronExpr', 'cronEvery', 'cronTz', 'cronMsg']) $(id).value = ''; $('cronErr').textContent = ''; };
      const sent = (mark) => window.__calls.slice(mark).filter((c) => c.method === 'PATCH' || (c.method === 'POST' && /\/crons$/.test(c.path))).map((c) => [c.method, c.path, c.body]);
      window.__crons = [{ id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', message: 'Good morning', enabled: true, payloadKind: 'agentTurn' }];
      try {
        openV2Agent('a1', 'schedule');
        await until(() => cronAgentId === 'a1' && cronCache.some((c) => c.id === 'c1') && $('v2Pane').contains($('cronBody')));
        editCronJob('c1');
        v2Close();
        // The check's Chrome does not always deliver a dialog's close event (it comes with a frame): sent as a browser would.
        v2AgentDlg.dispatchEvent(new Event('close'));
        await until(() => !v2AgentDlg.open && v2AgentId === null);
        eq('closed: the edit ended, and what it put in the form went with it', [cronEditingId, $('cronAddBtn').textContent, $('cronName').value, $('cronMsg').value], [null, 'Add task', '', '']);
        window.__crons = [{ ...window.__crons[0], message: 'Good morning, changed elsewhere' }];
        openV2Agent('a1', 'schedule');
        await until(() => $('v2Pane').contains($('cronBody')) && cronCache.some((c) => c.message === 'Good morning, changed elsewhere'));
        await sleep(50);
        const mark = window.__calls.length;
        $('cronAddBtn').click();
        await sleep(150);
        eq('Save there sends nothing: the change made elsewhere stays', sent(mark), []);
        // Edit again; the name is changed elsewhere and the list read again; the message is changed here: only it is sent.
        clear();
        editCronJob('c1');
        window.__crons = [{ ...window.__crons[0], name: 'Morning brief (renamed elsewhere)' }];
        await loadCrons();
        $('cronMsg').value = 'Good morning, typed here';
        const mark2 = window.__calls.length;
        $('cronAddBtn').click();
        await until(() => $('cronAddBtn').textContent === 'Add task' && !$('cronAddBtn').disabled);
        eq('only the message: the name changed elsewhere is not put back', sent(mark2), [['PATCH', '/v1/agents/a1/crons/c1', { message: 'Good morning, typed here' }]]);
      } finally {
        cancelCronEdit(); v2Close(); window.__crons = []; clear();
      }
    },
    clearedAddBoxesAreNotEdits: async () => {
      // Eighth review: a draft typed into an Add box, kept through a close and reopen (and noted as filled then), then
      // added: the emptied box is as filled, so nothing is unsaved and the sheet still redraws after Stop.
      const list = await (await fetch('/v1/agents')).json();
      const set = async (state) => { window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, state } : x); await refresh(false); };
      const shut = () => { v2Close(); v2AgentId = null; v2EditFor = null; v2SheetNotes.clear(); if (typeof v2NotesFor !== 'undefined') v2NotesFor = null; };
      const type = (id, v) => { const el = $(id); el.focus(); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.blur(); };
      const cases = [
        ['advanced', [['envName', 'MADE_UP_KEY'], ['envValue', 'made-up-value']], () => addEnvVar(), 'POST /v1/agents/a1/env', { envVars: [{ id: 'e1', name: 'MADE_UP_KEY' }] }],
        ['knowledge', [['pathNew', '/srv/made-up/notes']], () => addDataSource(), 'POST /v1/agents/a1/data-sources', { dataSources: [], state: 'RUNNING' }],
        ['knowledge', [['repoUrl', 'https://example.com/made-up/notes.git']], () => addGitSource(), 'POST /v1/agents/a1/data-sources', { dataSources: [{ id: 'g1', kind: 'git', repoUrl: 'https://example.com/made-up/notes.git', access: 'ro' }], state: 'RUNNING' }],
      ];
      try {
        for (const [tab, boxes, add, route, body] of cases) {
          await set('RUNNING');
          shut(); openV2Agent('a1', tab);
          await until(() => $('v2Pane').querySelector('#' + boxes[0][0]));
          for (const [id, v] of boxes) type(id, v);
          shut(); openV2Agent('a1', tab);
          await until(() => $('v2Pane').querySelector('#' + boxes[0][0]) && $(boxes[0][0]).value === boxes[0][1]);
          window.__answer = { [route]: [{ body }] };
          await add();
          window.__answer = {};
          eq(boxes[0][0] + ': added and emptied, nothing unsaved', [boxes.map(([id]) => $(id).value), v2SheetUnsaved()], [boxes.map(() => ''), false]);
          await set('STOPPED');
          eq(boxes[0][0] + ': so Stop redraws the sheet', v2SheetDrawnState, 'STOPPED');
        }
      } finally {
        window.__answer = {}; delete window.__override['/v1/agents']; await refresh(false);
        for (const id of ['envName', 'envValue', 'pathNew', 'repoUrl']) $(id).value = '';
        try { shut(); } catch {}
      }
    },
    setupFieldsSavedAfterARefill: async () => {
      // Seventh review: setup fields saved while the sheet was closed and opened again. The list the new open filled is
      // the baseline, as v2SheetSaving's guard keeps it: the sheet is not left "unsaved" for good.
      const list = await (await fetch('/v1/agents')).json();
      const fields = [{ key: 'p1', label: 'One', type: 'text', target: 'soul' }, { key: 'p2', label: 'Two', type: 'text', target: 'soul' }];
      const shut = () => { v2Close(); v2AgentId = null; v2EditFor = null; v2SheetNotes.clear(); if (typeof v2NotesFor !== 'undefined') v2NotesFor = null; };
      const h = auditHold();
      try {
        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, state: 'RUNNING', parameters: fields } : x);
        await refresh(false);
        shut();
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#paramList') && editParams.length === 2);
        $('paramList').querySelector('button.danger').click();
        ok('one removed: unsaved', v2SheetUnsaved());
        h.once(/\/v1\/agents\/a1$/, 'PATCH');
        const saving = saveSetupFields();
        await until(() => h.held.length === 1);
        shut();
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#paramList') && editParams.length === 2);
        await h.free(); await saving;
        ok('saved after the refill: nothing held unsaved', !v2SheetUnsaved());
      } finally {
        await h.free(); delete window.__override['/v1/agents']; await refresh(false);
        try { shut(); } catch {}
      }
    },
    importedShortTaskCanBeRenamed: async () => {
      // HB-0588: a task made elsewhere that runs every 1.5 s can be renamed; its cadence is not sent, and a new short one is still refused.
      // The Schedule form is left as it was found (HB-1490): its kind of schedule set to an interval here once
      // stayed so, and a later scenario that opened the form found it in interval mode.
      const form = () => [...['cronName', 'cronMsg', 'cronMode', 'cronEvery', 'cronExpr', 'cronTz'].map((id) => $(id).value), $('cronEvery').style.display, $('cronExpr').style.display];
      const found = form();
      window.__crons = [{ id: 'c1', name: 'Reminder', everyMs: 1500, message: 'Water the beds', enabled: true, payloadKind: 'agentTurn' },
        { id: 'c2', name: 'Weekly tidy', everyMs: 100000, message: 'Tidy the notes', enabled: true, payloadKind: 'agentTurn' }];
      try {
        openV2Agent('a1', 'schedule');
        await until(() => cronCache.some((c) => c.id === 'c2') && $('v2Pane').querySelector('#cronBody'));
        editCronJob('c1');
        eq('Edit shows its interval as the box can', $('cronEvery').value, '0.03');
        const mark = window.__calls.length;
        $('cronName').value = 'Water reminder'; $('cronErr').textContent = '';
        await addCronJob();
        const sent = window.__calls.slice(mark).filter((c) => c.method === 'PATCH' && c.path === '/v1/agents/a1/crons/c1');
        eq('the new name alone is sent', sent.map((c) => c.body), [{ name: 'Water reminder' }]);
        eq('no complaint', $('cronErr').textContent, '');
        // 1.670 is the 1.67 Edit put there: the same interval, not sent.
        editCronJob('c2');
        eq('Edit shows 1.67', $('cronEvery').value, '1.67');
        $('cronName').value = 'Weekly tidy, renamed'; $('cronEvery').value = '1.670'; $('cronErr').textContent = '';
        const m3 = window.__calls.length;
        await addCronJob();
        eq('only the name is sent', window.__calls.slice(m3).filter((c) => c.method === 'PATCH' && c.path === '/v1/agents/a1/crons/c2').map((c) => c.body), [{ name: 'Weekly tidy, renamed' }]);
        // A new task as short is refused, as before.
        cancelCronEdit();
        $('cronName').value = 'Too often'; $('cronMsg').value = 'Say hello.'; $('cronMode').value = 'every'; $('cronEvery').value = '0.03';
        const m2 = window.__calls.length;
        await addCronJob();
        ok('a new one that short is refused: ' + $('cronErr').textContent, /0\.25/.test($('cronErr').textContent) && !window.__calls.slice(m2).some((c) => c.method === 'POST' && /\/crons$/.test(c.path)));
      } finally {
        window.__crons = []; cancelCronEdit(); $('cronErr').textContent = '';
        try { v2Close(); } catch {}
        ['cronName', 'cronMsg', 'cronMode', 'cronEvery', 'cronExpr', 'cronTz'].forEach((id, i) => { $(id).value = found[i]; });
        cronModeChanged();
      }
      eq('the Schedule form is left as it was found', form(), found);
    },
    sheetButtonEditsHoldTheRedraw: async () => {
      // Review of HB-0444: an edit made by a button alone fires no event, and is an edit all the same.
      const list = await (await fetch('/v1/agents')).json();
      const a = list.find((x) => x.state === 'RUNNING' && x.id === 'a1');
      const withFields = list.map((x) => x.id === a.id ? { ...x, parameters: [{ key: 'p1', label: 'One', type: 'text', target: 'soul' }, { key: 'p2', label: 'Two', type: 'text', target: 'soul' }] } : x);
      const set = async (state) => { window.__override['/v1/agents'] = withFields.map((x) => x.id === a.id ? { ...x, state } : x); await refresh(false); };
      // Closing clears what the sheet held in its close event, which comes with an animation frame: virtual time runs on until then, so it is done here.
      const closeSheet = () => { v2Close(); v2EditFor = null; v2SheetNotes.clear(); };
      try {
        await set('RUNNING');
        openV2Agent(a.id, 'personality');
        await until(() => $('v2Pane').querySelector('#paramList'));
        eq('two fields', editParams.length, 2);
        $('paramList').querySelector('button.danger').click();
        eq('× took one', editParams.length, 1);
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        await set('STOPPED');
        eq('the state redraw keeps the removal', editParams.length, 1);
        eq('and it shows', $('paramList').querySelectorAll('button.danger').length, 1);
        closeSheet();
        // Edit on a task fills the form by hand, and arms its Save: a redraw turned that Save into a new task.
        window.__crons = [{ id: 'c1', name: 'A made-up task', scheduleExpr: '0 8 * * 1-5', message: 'Say hello.', enabled: true, payloadKind: 'agentTurn' }];
        await set('RUNNING');
        openV2Agent(a.id, 'schedule');
        await until(() => cronCache.some((c) => c.name === 'A made-up task') && $('v2Pane').querySelector('#cronBody'));
        editCronJob('c1');
        eq('Edit filled the form', $('cronName').value, 'A made-up task');
        await sleep(300); // the form takes the keyboard a moment later
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        await set('STOPPED');
        ok('the state redraw holds off', !!$('v2Pane').querySelector('#cronBody'));
        await set('RUNNING');
        eq('and leaves it armed', cronEditingId, 'c1');
        eq('and its button', $('cronAddBtn').textContent, 'Save changes');
      } finally {
        window.__crons = []; cancelCronEdit(); $('cronName').value = ''; $('cronExpr').value = ''; $('cronMsg').value = '';
        try { closeSheet(); } catch {}
        delete window.__override['/v1/agents']; await refresh(false);
      }
    },
    sheetTabFollowsStartAndStop: async () => {
      // HB-0444: a tab of edit sections redraws when the agent's state changes, unless it holds an edit.
      const list = await (await fetch('/v1/agents')).json();
      const set = async (state) => { window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, state } : a); await refresh(false); };
      const paneText = () => $('v2Pane').textContent;
      // Closed, and its close event (which clears what the sheet held) sent at once, as the other scenarios
      // do. Chromium sends the real one with the next animation frame, and a headless page under virtual
      // time gets frames rarely: waiting for it cost minutes of virtual time, or the whole budget (HB-0484).
      // The real one, when it comes, finds the sheet closed or open again, which its handler allows for.
      const closeSheet = () => { v2Close(); v2AgentDlg.dispatchEvent(new Event('close')); };
      try {
        await set('STOPPED');
        openV2Agent('a1', 'schedule');
        await until(() => paneText().includes('start it to see'));
        await set('RUNNING');
        ok('Start: the Schedule tab no longer says it is stopped', !paneText().includes('start it to see'));
        ok('and shows the tasks', !!$('v2Pane').querySelector('#cronBody'));
        await set('STOPPED');
        ok('Stop: it says so again', paneText().includes('start it to see'));
        await closeSheet();
        await set('RUNNING');
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('textarea'));
        const box = $('v2Pane').querySelector('textarea');
        box.value = 'A made-up draft'; box.dispatchEvent(new Event('input', { bubbles: true })); box.blur();
        await set('STOPPED');
        ok('an edit is not thrown away', $('v2Pane').contains(box) && box.value === 'A made-up draft');
        await closeSheet();
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('textarea'));
        const other = $('v2Pane').querySelector('textarea');
        other.focus();
        await set('RUNNING');
        ok('nor is a field in use redrawn away', $('v2Pane').contains(other));
        other.blur();
        await refresh(false);
        ok('the next poll catches up once it is not', v2SheetDrawnState === 'RUNNING');
        // A button pressed in the pane keeps the keyboard, and holds nothing back.
        const pressed = $('v2Pane').querySelector('button');
        pressed.focus();
        await set('STOPPED');
        eq('a focused button does not stop the redraw', v2SheetDrawnState, 'STOPPED');
      } finally {
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents']; await refresh(false);
      }
    },
  });
