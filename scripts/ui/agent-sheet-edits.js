  // The agent sheet (made-up data): an edit holds the redraw until it is saved, and stays across its tabs; a save's
  // answer, or a read's, lands on the agent it was for.
  Object.assign(T, {
    auditAiTabActsOnItsAgent: async () => {
      patchReply('a1');
      rebuildReply('a1');
      // #047: Use this for A, B's sheet opened while it saved: A is rebuilt, with A's box. #050: B's model button is on.
      const h = auditHold();
      const second = { id: 'p-two', name: 'Second source', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-5-5', models: [] };
      profiles.push(second);
      try {
        openV2Agent('a1', 'ai');
        $('editProfile').value = 'p-two'; onEditProfileChange();
        ok('A: the model button waits on Use this', $('modelBtn').disabled);
        switchTo('a2', 'ai');
        ok("B's own source is shown and its model button is on: " + $('modelBtn').title, $('editProfile').value === 'p1' && !$('modelBtn').disabled && !$('modelBtn').title);
        openV2Agent('a1', 'ai');
        $('editProfile').value = 'p-two'; $('editCheckpoint').checked = true;
        window.__confirmAnswer = true; window.__confirms = [];
        const before = calls('POST', /\/rebuild$/).length;
        h.once('/v1/agents/a1', 'PATCH');
        const saving = switchProfile();
        await until(() => h.held.length === 1);
        switchTo('a2', 'ai'); $('editCheckpoint').checked = false;
        await h.free(); await saving;
        const rebuilt = calls('POST', /\/rebuild$/).slice(before);
        eq('leaving before the patch answers cancels its rebuild', rebuilt, []);
        eq('only the initial source question was asked', window.__confirms.length, 1);
        eq("B's sheet is still B's", sheetSession?.id, 'a2');
      } finally {
        await h.free(); profiles.splice(profiles.indexOf(second), 1);
        window.__confirms = []; $('editCheckpoint').checked = true;
      }
    },
    // HB-0367: A's icon saved, its dialog closed and B's opened while it saved: B's stays open, with what was typed.
    auditIconSaveLeavesNextOpening: async () => {
      patchReply('a1');
      patchReply('a2');
      const h = auditHold();
      try {
        openV2Icon('a1');
        document.getElementById('v2IconInput').value = '🐣';
        h.once('/v1/agents/a1', 'PATCH');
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
        h.once('/v1/agents/a1', 'PATCH');
        const first = v2IconSave(btn);
        await until(() => h.held.length === 1);
        v2IconDlg.close();
        openV2Icon('a2');
        ok('Save is on in the new opening', !btn.disabled);
        h.once('/v1/agents/a2', 'PATCH');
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
        openV2Agent('a1', 'advanced');
        h.once('/v1/runtime/images');
        const pa = populateImagePicker('hatchabot/runtime:trial');
        await until(() => h.held.length === 1);
        switchTo('a2', 'advanced');
        await populateImagePicker('');
        eq("B's pin: the fleet default", $('editImage').value, '');
        await h.free(); await pa;
        eq("A's late list leaves B's pin", $('editImage').value, '');
        ok("and A's pin is not offered as B's", ![...$('editImage').options].some((o) => o.value === 'hatchabot/runtime:trial'));
        // A, then B while its list loads, then A again before it came: A's picker is drawn again, and Pin waits for A's list.
        openV2Agent('a1', 'advanced'); await populateImagePicker('hatchabot/runtime:trial');
        switchTo('a2', 'advanced');
        h.once('/v1/runtime/images');
        const pb = populateImagePicker('');
        await until(() => h.held.length === 1);
        openV2Agent('a1', 'advanced');
        h.once('/v1/runtime/images');
        const pa2 = populateImagePicker('hatchabot/runtime:trial');
        await until(() => h.held.length === 2);
        eq("A again: its own pin, loading", [$('editImage').value, $('editImage').options.length], ['hatchabot/runtime:trial', 1]);
        const pinMark = window.__calls.length;
        await saveImagePin();
        eq('Pin while it loads sends nothing', window.__calls.slice(pinMark).filter((x) => x.method === 'PATCH').length, 0);
        await h.free(); await pb; await pa2;
        eq("then A's list, with A's pin", $('editImage').value, 'hatchabot/runtime:trial');
        // The Data tab: A's folder, added late, is not drawn in B's list.
        openV2Agent('a1', 'knowledge');
        $('pathNew').value = '/srv/made-up/notes'; $('pathAccess').value = 'ro';
        window.__answer = { 'POST /v1/agents/a1/data-sources': [{ body: { dataSources: [folder('a-old')] } }] };
        h.once('/v1/agents/a1/data-sources', 'POST');
        const added = addDataSource();
        await until(() => h.held.length === 1);
        switchTo('a2', 'knowledge');
        renderDataList([folder('b-one'), folder('b-two')]);
        $('toastBox').textContent = ''; await h.free(); await added;
        eq("B's list stays B's", sheetSession.editData.map((d) => d.id), ['b-one', 'b-two']);
        eq('the disposed pane stays silent', toastText(), '');
        window.__confirmAnswer = true;
        window.__answer = { 'PATCH /v1/agents/a2': [{ body: { dataSources: [folder('b-two')] } }] };
        await removeDataSource('b-one');
        eq("B's legacy folder removal names only the folder to remove, on B", calls('PATCH', /\/v1\/agents\/a2$/).at(-1).body, { removeSharedPath: '/srv/made-up/b-one' });
        // A value typed for A and not added does not carry to B.
        openV2Agent('a1', 'advanced');
        $('envName').value = 'MADE_UP_KEY'; $('envValue').value = 'made-up-value';
        openV2Agent('a1', 'advanced');
        openV2Agent('a1', 'personality'); openV2Agent('a1', 'advanced');
        eq('the same agent again: its own draft', $('envValue').value, 'made-up-value');
        switchTo('a2', 'advanced');
        eq('another agent: the boxes are empty', [$('envName').value, $('envValue').value], ['', '']);
        // And the choices beside them: write access, a public repo.
        openV2Agent('a1', 'knowledge');
        $('pathAccess').value = 'rw'; $('repoAccess').value = 'rw'; $('repoPublic').checked = true; onRepoPublic();
        openV2Agent('a1', 'knowledge');
        openV2Agent('a1', 'advanced'); openV2Agent('a1', 'knowledge');
        eq('the same agent again: its choices', [$('pathAccess').value, $('repoPublic').checked], ['rw', true]);
        switchTo('a2', 'knowledge');
        eq('another agent: read-only, not public', [$('pathAccess').value, $('repoAccess').value, $('repoPublic').checked], ['ro', 'ro', false]);
      } finally {
        await h.free(); window.__answer = {}; window.__confirmAnswer = true;
        v2Close();
      }
    },
    classReplyAfterSwitchingOverview: async () => {
      const hold = auditHold(), paint = window.renderModelPickerForAgent, painted = [];
      try {
        openV2Agent('a1', 'advanced');
        openV2Agent('a1', 'overview');
        scenarioReply('POST /v1/agents/a1/class', { classId: null, rebuild: false });
        hold.once('/v1/agents/a1/class', 'POST');
        const submitting = sheetSession;
        const saved = assignClass();
        await until(() => hold.held.length === 1);
        openV2Agent('a2', 'overview');
        ok('B has its own Overview', sheetSession.id === 'a2' && sheetSession.root.contains($('editClass')));
        ok('A’s pane was disposed', submitting.lifetime.signal.aborted && !submitting.root.isConnected);
        window.renderModelPickerForAgent = agent => { painted.push(agent.id); return paint(agent); };
        await hold.free(); await saved;
        eq("no redraw for A while B's Overview is open", painted, []);
      } finally {
        await hold.free(); window.renderModelPickerForAgent = paint; v2Close();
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
        h.once('/v1/agents/a1/class', 'POST');
        const set = assignClass();
        await until(() => h.held.length === 1);
        v2AppCache = null;
        openV2Agent('a2', 'overview');
        await until(() => v2AgentId === 'a2' && $('editClass') && $('v2AppUpdateBtn'));
        $('toastBox').textContent = ''; await h.free(); await set;
        eq("B's model menu is not drawn for A", painted.filter((x) => x === 'a1'), []);
        eq('the disposed pane stays silent', toastText(), '');
        window.renderModelPickerForAgent = paint;
        // The app update: A needs a value, and B's sheet is open.
        v2AppCache = null;
        openV2Agent('a1', 'overview');
        await until(() => v2AgentId === 'a1' && $('v2AppUpdateBtn'));
        window.__answer = { 'POST /v1/agents/a1/app/update': [{ status: 400, body: { error: 'Needs a value for: mailbox.', needs: [{ key: 'mailbox', label: 'its address', type: 'email' }], unchanged: true } }] };
        h.once('/v1/agents/a1/app/update', 'POST');
        const up = v2AppUpdate('a1', $('v2AppUpdateBtn'));
        await until(() => h.held.length === 1);
        v2AppCache = null;
        openV2Agent('a2', 'overview');
        await until(() => v2AgentId === 'a2' && $('v2AppUpdateBtn'));
        $('toastBox').textContent = ''; await h.free(); await up;
        ok("no form for A's value in B's sheet", !$('v2AppV_mailbox'));
        eq('the disposed pane stays silent', toastText(), '');
        // A's own sheet, but on another tab when it answers: the App row is not on screen, so where to give it is said.
        v2AppCache = null;
        openV2Agent('a1', 'overview');
        await until(() => v2AgentId === 'a1' && $('v2AppUpdateBtn'));
        window.__answer = { 'POST /v1/agents/a1/app/update': [{ status: 400, body: { error: 'Needs a value for: mailbox.', needs: [{ key: 'mailbox', label: 'its address', type: 'email' }], unchanged: true } }] };
        h.once('/v1/agents/a1/app/update', 'POST');
        const up2 = v2AppUpdate('a1', $('v2AppUpdateBtn'));
        await until(() => h.held.length === 1);
        openV2Agent('a1', 'advanced');
        await until(() => v2Tab === 'advanced' && !$('v2AppOut'));
        $('toastBox').textContent = ''; await h.free(); await up2;
        eq('the disposed pane stays silent', toastText(), '');
      } finally {
        await h.free(); window.renderModelPickerForAgent = paint; window.__answer = {};
        for (const k of ['/v1/agent-classes', '/v1/agents/a1/app', '/v1/agents/a2/app']) delete window.__override[k];
        v2AppCache = null; v2Close();
      }
    },
    savedEditsLetTheSheetRedraw: async () => {
      patchReply('a1');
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
        eq('typed and not saved: the redraw waits', sheetSession.drawnState, 'RUNNING');
        await saveDescription();
        await set('STOPPED');
        eq('saved: the next poll redraws it', sheetSession.drawnState, 'STOPPED');
        await set('RUNNING');
        eq('and Start redraws it again', sheetSession.drawnState, 'RUNNING');
      } finally {
        delete window.__override['/v1/agents']; await refresh(false);
        v2Close();
      }
    },
    sheetEditCountsUntilItsSave: async () => {
      patchReply('a1');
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
        eq('a token typed and not used: the redraw waits', sheetSession.drawnState, 'RUNNING');
        window.__confirmAnswer = true;
        window.__answer = { 'POST /v1/agents/a1/telegram': [{ body: { username: 'MadeUpBot', atNextStart: true } }] };
        await v2AddTelegram('a1', true);
        eq('Connect used it: the tab is drawn for the stopped agent', sheetSession.drawnState, 'STOPPED');
        v2Close();
        // The rename: A's, slow; B's sheet opened meanwhile.
        await set('a2', 'RUNNING');
        openV2Agent('a1', 'personality');
        await until(() => v2AgentId === 'a1' && $('v2Pane').querySelector('#editName') && $('editName').value === 'Homework Helper');
        type($('editName'), 'Homework Helper, renamed');
        h.once('/v1/agents/a1', 'PATCH');
        const renamed = renameAgent();
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'personality');
        await until(() => v2AgentId === 'a2' && $('v2Pane').querySelector('#editName') && $('editName').value === 'Soccer Schedule');
        type($('editName'), 'Soccer Schedule, typed');
        $('toastBox').textContent = ''; await h.free(); await renamed;
        eq("B's header is B's", $('v2AgentSwitch').selectedOptions[0].textContent, 'Soccer Schedule');
        eq('the disposed pane stays silent', $('toastBox').textContent, '');
        await set('a2', 'STOPPED');
        eq("B's name, typed and not saved, still holds the redraw", sheetSession.drawnState, 'RUNNING');
        eq('and stays as typed', $('editName').value, 'Soccer Schedule, typed');
      } finally {
        await h.free(); window.__answer = {}; window.__confirmAnswer = true;
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/channels']; await refresh(false);
        v2Close();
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
        eq('attached: the tab redraws for the new state', await flip(), sheetSession.drawnState);
        // The model menu opened and closed, then drawn again for a class with another model.
        openV2Agent('a1', 'ai');
        await until(() => $('v2Pane').querySelector('#editModel'));
        press($('editModel'));
        renderModelPickerForAgent({ ...a, profileModels: ['claude-sonnet-5', 'claude-opus-4-8'], profileDefaultModel: 'claude-sonnet-5', modelOverride: 'claude-opus-4-8' });
        eq('the menu drawn for the class: the tab redraws', await flip(), sheetSession.drawnState);
        // The memory and swap rows fill each other.
        openV2Agent('a1', 'advanced');
        await until(() => $('v2Pane').querySelector('#editSwapAllowance'));
        press($('editSwapAllowance')); press($('editMemoryCap'));
        fillMemoryCapRow({ ...v2Find('a1'), memoryCap: '4g', memoryCapEffective: '4g', swapAllowance: 'off' });
        eq('the rows filled again: the tab redraws', await flip(), sheetSession.drawnState);
        // And a box really typed in still holds it.
        const env = $('envName');
        env.focus(); env.value = 'MADE_UP_KEY'; env.dispatchEvent(new Event('input', { bubbles: true })); env.blur();
        const held = sheetSession.drawnState;
        await flip();
        eq('a name typed and not added: it waits', sheetSession.drawnState, held);
        env.value = '';
      } finally {
        window.__answer = {};
        for (const k of ['/v1/agents', '/v1/connections', '/v1/agents/a1/connections']) delete window.__override[k];
        await refresh(false);
        v2Close();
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
        await until(() => v2AgentId === 'a1' && sheetSession?.id === 'a1' && $('v2Pane').querySelector('#envList'));
        renderEnvList([{ id: 'env-a', name: 'MADE_UP_A' }]);
        window.__confirmAnswer = true;
        window.__answer = { 'DELETE /v1/agents/a1/env/env-a': [{ body: { envVars: [] } }] };
        h.once('/v1/agents/a1/env/env-a', 'DELETE');
        const mark = window.__calls.length;
        const removed = removeEnvVar('env-a', 'MADE_UP_A');
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'advanced');
        await until(() => v2AgentId === 'a2' && sheetSession?.id === 'a2' && $('v2Pane').querySelector('#envList'));
        renderEnvList([{ id: 'env-b', name: 'MADE_UP_B' }]);
        $('toastBox').textContent = ''; await h.free(); await removed;
        ok("B's list stays B's: " + $('envList').textContent.trim(), $('envList').textContent.includes('MADE_UP_B'));
        eq('the disposed pane stays silent', toastText(), '');
        eq('removed from A', window.__calls.slice(mark).filter((x) => x.method === 'DELETE').map((x) => x.path), ['/v1/agents/a1/env/env-a']);
        // A's add refused, B's Overview open: the forms are still A's, out of sight.
        openV2Agent('a1', 'advanced');
        await until(() => v2AgentId === 'a1' && sheetSession?.id === 'a1' && $('v2Pane').contains($('editErr')));
        $('envName').value = 'MADE_UP_KEY'; $('envValue').value = 'made-up-value';
        window.__answer = { 'POST /v1/agents/a1/env': [{ status: 400, body: { error: 'That name is taken.' } }] };
        await addEnvVar();
        eq('A shown: said under its forms', $('editErr').textContent, 'That name is taken.');
        window.__answer = { 'POST /v1/agents/a1/env': [{ status: 400, body: { error: 'That name is taken.' } }] };
        h.once('/v1/agents/a1/env', 'POST');
        const adding = addEnvVar();
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'overview');
        await until(() => v2AgentId === 'a2' && v2Tab === 'overview' && !$('v2Pane').contains($('editErr')));
        eq("B owns the Overview", sheetSession.id, 'a2');
        $('toastBox').textContent = ''; await h.free(); await adding;
        eq('the disposed pane stays silent', toastText(), '');
        eq('the edit error box was disposed', $('editErr'), null);
        // A's search test, answered after B's Advanced tab opened: not under B's button, said with A's name.
        openV2Agent('a1', 'advanced');
        await until(() => v2AgentId === 'a1' && sheetSession?.id === 'a1' && $('v2Pane').querySelector('#agentSearchTestBtn'));
        window.__answer = { 'POST /v1/agents/a1/search-test': [{ body: { ok: true, detail: 'Search works: DuckDuckGo answered.' } }] };
        h.once('/v1/agents/a1/search-test', 'POST');
        const testing = testAgentSearch();
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'advanced');
        await until(() => v2AgentId === 'a2' && sheetSession?.id === 'a2' && $('v2Pane').querySelector('#agentSearchTestOut'));
        $('toastBox').textContent = ''; await h.free(); await testing;
        eq("not under B's button", $('agentSearchTestOut').textContent, '');
        eq('the disposed pane stays silent', toastText(), '');
        // People who use another agent: A's list, answered after B's forms were filled, is not drawn in them.
        openV2Agent('a1', 'sharing');
        window.__override['/v1/agents/a1/known-people'] = [{ userId: 'u-made-up', name: 'Sam Example' }];
        h.once('/v1/agents/a1/known-people');
        const known = renderKnownPeople();
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'sharing'); $('tgKnownPeople').innerHTML = '';
        await h.free(); await known;
        ok("A's people are not offered on B's: " + $('tgKnownPeople').textContent, !$('tgKnownPeople').textContent.includes('Sam Example'));
        openV2Agent('a1', 'sharing');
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
        eq('so Stop redraws it', sheetSession.drawnState, 'STOPPED');
        // A file that would not load: the file chosen is noted with it.
        openV2Agent('a1', 'personality');
        await until(() => v2AgentId === 'a1' && $('v2Pane').querySelector('#editFile') && $('editContent').value !== 'Loading…');
        window.__answer = { 'GET /v1/agents/a1/files/MEMORY.md': [{ status: 413, body: { error: 'MEMORY.md is over the size limit.' } }] };
        $('editFile').value = 'MEMORY.md'; $('editFile').dispatchEvent(new Event('change', { bubbles: true }));
        await until(() => $('editErr').textContent.includes('nothing to save'));
        ok('it would not load: nothing unsaved', !v2SheetUnsaved());
      } finally {
        await h.free(); window.__answer = {}; window.__confirmAnswer = true;
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/known-people']; await refresh(false);
        v2Close();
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
        await until(() => v2AgentId === 'a2' && scheduleSession?.id === 'a2' && $('v2Pane').contains($('cronBody')));
        eq("B's form is empty", ['cronName', 'cronMsg', 'cronEvery', 'cronMode'].map((id) => $(id).value), ['', '', '', 'cron']);
        const mark = window.__calls.length;
        await addCronJob();
        eq('and Add there creates nothing', window.__calls.slice(mark).filter((c) => c.method === 'POST' && /\/crons$/.test(c.path)).length, 0);
        $('cronErr').textContent = '';
        // A folder's Test, slow; B's Knowledge tab opened meanwhile.
        const folder = (id) => ({ id, kind: 'folder', hostPath: '/srv/made-up/' + id, mountName: id, access: 'ro' });
        openV2Agent('a1', 'knowledge');
        await until(() => v2AgentId === 'a1' && sheetSession?.id === 'a1' && $('v2Pane').querySelector('#dataList'));
        renderDataList([folder('a-notes')]);
        const testBtn = await until(() => $('dataList').querySelector('[data-ds="a-notes"] button'));
        window.__answer = { 'POST /v1/agents/a1/data-sources/a-notes/check': [{ body: { ok: true, message: 'The folder is there and readable.' } }] };
        h.once('/v1/agents/a1/data-sources/a-notes/check', 'POST');
        const checking = checkDataSource('a-notes', testBtn);
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'knowledge');
        await until(() => v2AgentId === 'a2' && sheetSession?.id === 'a2' && $('v2Pane').querySelector('#dataList'));
        renderDataList([folder('b-notes')]);
        $('toastBox').textContent = ''; await h.free(); await checking;
        ok("not under B's rows: " + $('dataList').textContent, !$('dataList').textContent.includes('readable'));
        eq('the disposed pane stays silent', toastText(), '');
      } finally {
        await h.free(); window.__answer = {};
        v2Close();
      }
    },
    savedAfterARefillHoldsNothing: async () => {
      patchReply('a1');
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
        h.once('/v1/agents/a1', 'PATCH');
        const renamed = renameAgent();
        await until(() => h.held.length === 1);
        // Closed, as its close event does (that comes with an animation frame, which a headless run may hold back).
        v2Close();
        openV2Agent('a1', 'personality');
        await until(() => v2AgentId === 'a1' && $('v2Pane').querySelector('#editName') && $('editName').value === 'Homework Helper');
        await h.free(); await renamed;
        ok('the box as filled: nothing unsaved', !v2SheetUnsaved());
        await set('STOPPED');
        eq('so Stop redraws it', sheetSession.drawnState, 'STOPPED');
      } finally {
        await h.free(); delete window.__override['/v1/agents']; await refresh(false);
        v2Close();
      }
    },
    imageChoiceStaysAcrossTabs: async () => {
      // Sixth review: an image chosen on Advanced and not pinned yet stays when another tab is opened and Advanced again;
      // the sheet still counts it unsaved, and the machine's images are not read again.
      const imgs = /\/v1\/runtime\/images$/;
      const shut = v2Close;
      window.__override['/v1/runtime/images'] = { default: 'hatchabot/runtime:2026.9.8', tags: [
        { tag: 'hatchabot/runtime:made-up-one', exists: true, relation: 'newer' }, { tag: 'hatchabot/runtime:made-up-two', exists: true, relation: 'older' }] };
      const h = auditHold();
      try {
        shut();
        // Eighth review: while its list loads, another tab and back does not read it again; the load under way fills it.
        h.once('/v1/runtime/images');
        const before = calls('GET', imgs).length;
        openV2Agent('a1', 'advanced');
        await until(() => h.held.length === 1);
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#editName'));
        openV2Agent('a1', 'advanced');
        await until(() => $('v2Pane').querySelector('#editImage'));
        await sleep(50);
        eq('reopening starts a fresh read', calls('GET', imgs).length - before, 2);
        await h.free();
        await until(() => $('v2Pane').querySelector('#editImage') && !$('editImage').dataset.loading && [...$('editImage').options].some((o) => o.value === 'hatchabot/runtime:made-up-two'));
        await sleep(50);
        const read = calls('GET', imgs).length;
        let sel = $('editImage');
        ok('a choice to make', sel.value !== 'hatchabot/runtime:made-up-two');
        sel.value = 'hatchabot/runtime:made-up-two'; sel.dispatchEvent(new Event('change', { bubbles: true }));
        ok('chosen: unsaved', v2SheetUnsaved());
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#editName'));
        openV2Agent('a1', 'advanced');
        await until(() => $('v2Pane').querySelector('#editImage'));
        await sleep(50);
        eq('back on Advanced: choice restored after the fresh read', [$('editImage').value, v2SheetUnsaved(), calls('GET', imgs).length - read], ['hatchabot/runtime:made-up-two', true, 1]);
        // Seventh review: a pin changed elsewhere (Bulk actions) while the sheet is open shows on Advanced, when nothing else is chosen here.
        sel = $('editImage');
        sel.value = sheetSession.baselines.get(sel); sel.dispatchEvent(new Event('change', { bubbles: true }));
        ok('the choice put back: nothing unsaved', !v2SheetUnsaved());
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#editName'));
        const list = await (await fetch('/v1/agents')).json();
        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, image: 'hatchabot/runtime:made-up-one' } : x);
        await refresh(false);
        // Ninth review: that refill loads as the first fill does: only the new pin offered, and Pin waits, until its list comes.
        h.once('/v1/runtime/images');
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
        shut();
      }
    },
    runtimeChoicesStayAcrossTabs: async () => {
      // Ninth review: embed mode, memory cap and swap by the image's rule. A choice not saved yet stays when another tab is
      // opened and Advanced again, and counts as unsaved; a change made elsewhere shows when nothing is chosen here.
      const shut = v2Close;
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
        for (const id of MENUS) change($(id), sheetSession.baselines.get($(id)));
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
        shut();
      }
    },
    scheduleEditStaysAcrossTabs: async () => {
      scenarioReply('PATCH /v1/agents/a1/crons/c1', { ok: true, edited: true });
      // Tenth review: Edit, Overview, back to Schedule, change the message, Save: the one task is changed, not added again.
      // Only another agent, or cancel, ends the edit.
      window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', message: 'Good morning', enabled: true, payloadKind: 'agentTurn' }] };
      try {
        openV2Agent('a1', 'schedule');
        await until(() => scheduleSession?.id === 'a1' && scheduleSession?.tasks.some((c) => c.id === 'c1') && $('v2Pane').contains($('cronBody')));
        editCronJob('c1');
        openV2Agent('a1', 'overview');
        await until(() => v2Tab === 'overview' && !$('v2Pane').contains($('cronBody')));
        openV2Agent('a1', 'schedule');
        await until(() => $('v2Pane').contains($('cronBody')) && scheduleSession?.tasks.some((c) => c.id === 'c1'));
        await sleep(50);
        eq('back on Schedule: still the edit, its button and its note', [scheduleSession.editingId, $('cronAddBtn').textContent, $('cronEditNote').style.display, $('cronName').value], ['c1', 'Save changes', '', 'Morning brief']);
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
        await until(() => scheduleSession?.id === 'a2');
        eq('another agent: the edit ends', [scheduleSession.editingId, $('cronAddBtn').textContent, $('cronName').value], [null, 'Add task', '']);
      } finally {
        v2Close(); delete window.__override['/v1/agents/a1/crons'];
      }
    },
    scheduleEditEndsWithTheSheet: async () => {
      scenarioReply('PATCH /v1/agents/a1/crons/c1', { ok: true, edited: true });
      // Eleventh review: Edit, close the sheet, the task changes elsewhere, open it again and Save. Closing the sheet ended
      // the edit, so nothing of the old task is sent back over the change. And a Save sends only what was changed from what
      // Edit put in the form: a name changed elsewhere meanwhile stays.
      const clear = () => { for (const id of ['cronName', 'cronExpr', 'cronEvery', 'cronTz', 'cronMsg']) $(id).value = ''; $('cronErr').textContent = ''; };
      const sent = (mark) => window.__calls.slice(mark).filter((c) => c.method === 'PATCH' || (c.method === 'POST' && /\/crons$/.test(c.path))).map((c) => [c.method, c.path, c.body]);
      window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', message: 'Good morning', enabled: true, payloadKind: 'agentTurn' }] };
      try {
        openV2Agent('a1', 'schedule');
        await until(() => scheduleSession?.id === 'a1' && scheduleSession?.tasks.some((c) => c.id === 'c1') && $('v2Pane').contains($('cronBody')));
        editCronJob('c1');
        v2Close();
        // The check's Chrome does not always deliver a dialog's close event (it comes with a frame): sent as a browser would.
        v2AgentDlg.dispatchEvent(new Event('close'));
        await until(() => !v2AgentDlg.open && v2AgentId === null);
        eq('closed: the session and its form went with the edit', [scheduleSession, $('cronBody')], [null, null]);
        window.__override['/v1/agents/a1/crons'] = { crons: [{ ...window.__override['/v1/agents/a1/crons'].crons[0], message: 'Good morning, changed elsewhere' }] };
        openV2Agent('a1', 'schedule');
        await until(() => $('v2Pane').contains($('cronBody')) && scheduleSession?.tasks.some((c) => c.message === 'Good morning, changed elsewhere'));
        await sleep(50);
        const mark = window.__calls.length;
        $('cronAddBtn').click();
        await sleep(150);
        eq('Save there sends nothing: the change made elsewhere stays', sent(mark), []);
        // Edit again; the name is changed elsewhere and the list read again; the message is changed here: only it is sent.
        clear();
        editCronJob('c1');
        window.__override['/v1/agents/a1/crons'] = { crons: [{ ...window.__override['/v1/agents/a1/crons'].crons[0], name: 'Morning brief (renamed elsewhere)' }] };
        await loadCrons();
        $('cronMsg').value = 'Good morning, typed here';
        const mark2 = window.__calls.length;
        $('cronAddBtn').click();
        await until(() => $('cronAddBtn').textContent === 'Add task' && !$('cronAddBtn').disabled);
        eq('only the message: the name changed elsewhere is not put back', sent(mark2), [['PATCH', '/v1/agents/a1/crons/c1', { message: 'Good morning, typed here' }]]);
      } finally {
        v2Close(); delete window.__override['/v1/agents/a1/crons'];
      }
    },
    selectionLetGoOutsideKeepsWhatWasTyped: async () => {
      // HB-2151: text selected back past the panel's edge, the button let go on the dimmed page. The browser sends that
      // click to the dialog, from outside its box, as it does one on the backdrop; the press began in the text.
      const at = { clientX: 2, clientY: 2 };
      const drag = (from, dlg) => {
        const r = from.getBoundingClientRect();
        from.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0, clientX: r.left + 20, clientY: r.top + 10 }));
        dlg.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...at }));
      };
      const asked = window.__confirms.length;
      try {
        openV2Agent('a1', 'personality');
        await until(() => sheetSession?.editLoaded?.agentId === 'a1' && $('v2Pane').contains($('editContent')));
        const box = v2AgentDlg.getBoundingClientRect();
        ok('the corner of the page is outside the panel: ' + Math.round(box.left) + ', ' + Math.round(box.top), box.left > at.clientX || box.top > at.clientY);
        const typed = $('editContent').value + ' Water the tomatoes at seven.';
        $('editContent').value = typed;
        drag($('editContent'), v2AgentDlg);
        eq('the settings stay, with what was typed, and ask nothing', [v2AgentDlg.open, $('editContent')?.value, window.__confirms.length - asked], [true, typed, 0]);
        // The next click out there is a click on the backdrop, press and all: it asks, being unsaved.
        window.__confirmAnswer = false;
        v2AgentDlg.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0, ...at }));
        v2AgentDlg.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...at }));
        await until(() => window.__confirms.length > asked && !confirmDlg.open);
        eq('kept', [v2AgentDlg.open, $('editContent')?.value], [true, typed]);
        v2Close();
        // Every dialog has the rule: Settings, typed in and dragged out of; a click that began out there still closes it.
        await openAiDlg('advanced');
        drag(aiDlg.querySelector('h3') ?? aiDlg.firstElementChild, aiDlg);
        ok('Settings stays too', aiDlg.open);
        aiDlg.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0, ...at }));
        aiDlg.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...at }));
        ok('and a click on the backdrop closes it', !aiDlg.open);
      } finally { window.__confirmAnswer = true; v2Close(); if (aiDlg.open) aiDlg.close(); }
    },
    leavingUnsavedSettingsAsksFirst: async () => {
      // HB-2151: each way out of an agent's settings, with something typed and not saved. Every one dropped it unasked
      // but the header's switch to another agent.
      scenarioReply('GET /v1/agents/a1/fs', { path: '', entries: [] });
      const real = pageActions.openGateway, went = [];
      pageActions.openGateway = (...args) => { went.push(args); };
      const esc = () => { const key = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }); (document.activeElement ?? document.body).dispatchEvent(key); return key.defaultPrevented; };
      const ways = {
        '‹ Back': () => $('v2AgentBar').querySelector('.v2sback').click(),
        '✕': () => $('v2AgentBar').querySelector('.v2sclose').click(),
        Esc: () => ok('Esc is held at the key', esc()),
        'an Esc the browser sends on': () => ok('refused', !v2AgentDlg.dispatchEvent(new Event('cancel', { cancelable: true }))),
        'a click outside': () => v2AgentDlg.dispatchEvent(new MouseEvent('click', { clientX: 2, clientY: 2 })),
        Chat: () => $('v2BarActions').querySelector('[aria-label="Chat"]').click(),
      };
      const typeOne = async () => {
        openV2Agent('a1', 'personality');
        await until(() => sheetSession?.editLoaded?.agentId === 'a1' && $('v2Pane').contains($('editContent')));
        $('editContent').value += ' Typed and not saved.';
        return $('editContent').value;
      };
      try {
        for (const [way, go] of Object.entries(ways)) {
          const typed = await typeOne(), asked = window.__confirms.length;
          window.__confirmAnswer = false;
          go();
          await until(() => window.__confirms.length > asked && !confirmDlg.open);
          eq(way + ': says what would be lost', window.__confirms.slice(asked), ['What you changed on Personality is not saved yet. Close these settings and lose it?']);
          await sleep(20);
          eq(way + ': kept, nothing gone to', [v2AgentDlg.open, $('editContent')?.value, went.length], [true, typed, 0]);
          // Left on a tab that is not shown any more: still theirs, still asked about.
          $('v2tab-files').click();
          window.__confirmAnswer = true;
          go();
          await until(() => !v2AgentDlg.open);
          eq(way + ': asked once more, and closed', window.__confirms.length - asked, 2);
          await sleep(20);
          eq(way + ': and on to where it goes', went.splice(0).length, way === 'Chat' ? 1 : 0);
        }
        // A task being written on Schedule, left for another tab, is kept by the sheet too (leaveSchedule).
        openV2Agent('a1', 'schedule');
        await until(() => scheduleSession?.id === 'a1' && $('v2Pane').contains($('cronMsg')));
        $('cronMsg').value = 'Bins out tonight';
        $('v2tab-personality').click();
        $('editDesc').value += ' More.';
        let asked = window.__confirms.length;
        ways['✕']();
        await until(() => !v2AgentDlg.open);
        eq('both tabs named', window.__confirms.slice(asked), ['What you changed on Personality and Schedule is not saved yet. Close these settings and lose it?']);
        // Nothing typed: no question, on any tab, and closed at once.
        asked = window.__confirms.length;
        for (const [tab] of V2_TABS) {
          openV2Agent('a1', tab);
          await sleep(60);
          eq(tab + ': nothing unsaved', v2UnsavedTabs(), []);
          ways['✕']();
          ok(tab + ': closed at once', !v2AgentDlg.open);
        }
        eq('and nothing asked', window.__confirms.length, asked);
        // A file picker closed with nothing chosen says cancel too, from its input up: not a way out (it emptied the sheet).
        await typeOne();
        $('v2tab-files').click();
        const input = await until(() => $('v2UploadInput'));
        input.dispatchEvent(new Event('cancel', { bubbles: true }));
        await sleep(20);
        eq('Upload… and no file chosen: the tab stays, the edit elsewhere too, nothing asked', [$('v2UploadInput') === input, v2UnsavedTabs(), window.__confirms.length], [true, ['Personality'], asked]);
        v2Close();
        // No press of the owner's in there closes it past the question.
        for (const [tab] of V2_TABS) {
          openV2Agent('a1', tab);
          await sleep(20);
          eq(tab + ': every way out asks', [...v2AgentDlg.querySelectorAll('[data-on-click]')].filter(b => b.dataset.onClick.split(' ').includes('v2Close')).map(b => b.textContent.trim()), []);
        }
      } finally { pageActions.openGateway = real; window.__confirmAnswer = true; v2Close(); }
    },
    leavingSettingsAsksOnlyAboutEdits: async () => {
      // Review of HB-2151: the question is about what would be lost. Text still being put back counts; a task or a link that
      // Edit only opened, the file that is looked at and a bot token that was taken do not. Those still hold a redraw.
      scenarioReply('GET /v1/agents/a1/fs', { path: '', entries: [] });
      const h = auditHold(), list = await (await fetch('/v1/agents')).json();
      const press = () => $('v2AgentBar').querySelector('.v2sclose').click();
      const closes = (what) => { const asked = window.__confirms.length; press(); eq(what + ': closed at once, nothing asked', [v2AgentDlg.open, window.__confirms.slice(asked)], [false, []]); };
      const asks = async (what, tab) => {
        const asked = window.__confirms.length;
        window.__confirmAnswer = false; press();
        await until(() => window.__confirms.length > asked && !confirmDlg.open).catch(() => {});
        eq(what + ': asked, and kept', [window.__confirms.slice(asked), v2AgentDlg.open], [[`What you changed on ${tab} is not saved yet. Close these settings and lose it?`], true]);
        window.__confirmAnswer = true;
      };
      const soul = async () => { openV2Agent('a1', 'personality'); await until(() => sheetSession?.editLoaded?.agentId === 'a1' && $('v2Pane').contains($('editContent'))); };
      const tasks = async () => { openV2Agent('a1', 'schedule'); await until(() => scheduleSession?.listLoaded); editCronJob('c1'); ok('Edit is open', $('cronMsg').value.startsWith('Say good')); };
      const links = async () => { openV2Agent('a1', 'sharing'); await until(() => sheetSession.peersLoadedFor === 'a1' && $('peerPick').querySelector('option[value="a4"]')); };
      try {
        await soul();
        const typed = $('editContent').value += ' Typed and not saved.';
        $('v2tab-files').click();
        h.once('/v1/agents/a1/files/SOUL.md');
        $('v2tab-personality').click();
        await until(() => h.held.length === 1);
        ok('its text is still to be put back', $('editContent').value !== typed);
        await asks('text being put back', 'Personality');
        await h.free(); await until(() => $('editContent').value === typed);
        v2Close();

        await soul();
        h.once('/v1/agents/a1/files/AGENTS.md');
        $('editFile').value = 'AGENTS.md'; void pickEditFile();
        await until(() => h.held.length === 1);
        closes('another file, not loaded yet');
        await h.free();
        await soul(); $('editFile').value = 'AGENTS.md'; void pickEditFile();
        $('v2tab-files').click();
        closes('another file, and another tab');

        // A line break as another program writes it is one line break in the box: untouched is unchanged.
        window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', message: 'Say good morning.\r\nThen the weather.', enabled: true, payloadKind: 'agentTurn' }] };
        await tasks(); closes('a task opened by Edit');
        await tasks(); $('v2tab-files').click(); closes('a task opened by Edit, and another tab');
        await tasks(); $('cronMsg').value += ' Changed.'; await asks('a task changed', 'Schedule');
        ok('and Edit still holds a redraw when it is put back', ($('cronMsg').value = $('cronMsg').value.replace(' Changed.', ''), v2SheetUnsaved()));
        closes('changed, and put back');

        const link = { asksBack: false, asksBackActs: false, asleep: false, stopped: false, failed: false };
        window.__override['/v1/agents/a1/peers'] = { peers: [], candidates: [{ id: 'a4', name: 'Meal Planner', granted: true, allowActions: true, ...link }, { id: 'a8', name: 'Budget Tracker', granted: false, allowActions: false, ...link }] };
        await links(); editPeer('a4'); closes('a link opened by Edit');
        await links(); editPeer('a4'); $('v2tab-files').click(); closes('a link opened by Edit, and another tab');
        await links(); editPeer('a4'); $('peerActs').click(); await asks('its tick changed', 'Sharing'); v2Close();
        await links(); $('peerPick').value = 'a8'; pickPeer(); await asks('an agent picked, not added yet', 'Sharing'); v2Close();

        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, pendingAction: { type: 'bot_token', instructions: 'Make a bot with BotFather' } } : x);
        await refresh(false);
        openV2Agent('a1', 'overview');
        (await until(() => $('tok-a1'))).value = '123456:made-up-token-for-the-test';
        await asks('a token pasted', 'Overview');
        window.__answer = { 'POST /v1/agents/a1/channel-token': [{ status: 202, body: { username: 'garden_bot', stepAnswered: true } }] };
        await submitToken('a1');
        closes('a token that was taken');
      } finally {
        await h.free(); window.__answer = {}; window.__confirmAnswer = true; v2Close();
        for (const k of ['/v1/agents/a1/crons', '/v1/agents/a1/peers', '/v1/agents']) delete window.__override[k];
        await refresh(false);
      }
    },
    settingsLeftFromElsewhereAskToo: async () => {
      // Review of HB-2151: the ways out that are not in the settings' own header, and where each goes.
      scenarioReply('GET /v1/agents/a1/fs', { path: '', entries: [] });
      const gateway = openGateway, settings = openAiDlg, went = [], manager = agents.find((a) => a.ops);
      const secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      const typeOne = async () => {
        openV2Agent('a1', 'personality');
        await until(() => sheetSession?.editLoaded?.agentId === 'a1' && $('v2Pane').contains($('editContent')));
        $('editContent').value += ' Typed and not saved.';
      };
      const both = async (what, go, after) => {
        for (const yes of [false, true]) {
          const asked = window.__confirms.length;
          window.__confirmAnswer = yes;
          await go(); await until(() => window.__confirms.length > asked && !confirmDlg.open).catch(() => {});
          await sleep(20);
          eq(what + (yes ? ', let go' : ', kept') + ': asked once', window.__confirms.length - asked, 1);
          if (!yes) eq(what + ', kept: still there, nothing gone to', [v2AgentDlg.open, v2AgentId, v2UnsavedTabs().length, went.length], [true, 'a1', 1, 0]);
        }
        after();
      };
      openGateway = (...args) => { went.push(['console', ...args]); };
      openAiDlg = async (tab) => { went.push(['settings', tab]); };
      Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
      window.__override['/v1/agents/a1/voice'] = { status: 'configured', provider: 'Example voice provider' };
      window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'c1', name: 'Morning brief', scheduleExpr: '0 8 * * *', message: 'Say good morning.', enabled: true, payloadKind: 'agentTurn' }], notes: [], noteReach: false };
      try {
        // Another agent's settings, asked for over these: the ⚙ of a console opened over them by a notification.
        await typeOne();
        await both('another agent', () => openV2Agent('a2'), () => eq('its Overview', [v2AgentId, v2Tab, v2UnsavedTabs()], ['a2', 'overview', []]));
        v2Close();
        openV2Agent('a1', 'schedule'); await until(() => scheduleSession?.listLoaded);
        $('cronMsg').value = 'Bins out tonight';
        await both('the Schedule tab’s link', () => $('cronBody').querySelector('.cron-note-hint button').click(), () => eq('the manager’s chat apps', [v2AgentId, v2Tab], [manager.id, 'messaging']));
        v2Close();
        for (const [what, go, to] of [
          ['Try voice', () => v2VoiceOpen('a1', 'chat'), ['console', 'a1', v2Find('a1').slug, 'chat']],
          ['Voice key settings', () => v2VoiceKeySettings('a1'), ['settings', 'conn']],
        ]) {
          await typeOne(); $('v2tab-advanced').click();
          await until(() => $('v2Voice')?.dataset.status === 'configured');
          await both(what, go, () => eq(what + ' goes on', [v2AgentDlg.open, went.splice(0)], [false, [to]]));
        }
        // The suggestions come by themselves, half a minute after the press: over someone typing they are only said.
        const suggest = async () => { window.__answer = { 'POST /v1/ops-agent/suggest': [{ body: { asked: true, agentId: manager.id, slug: manager.slug } }] }; await askOpsSuggest(); };
        await typeOne();
        const asked = window.__confirms.length;
        await suggest();
        eq('nothing asked, nothing opened, the text kept', [window.__confirms.length - asked, went.length, v2AgentDlg.open, v2UnsavedTabs()], [0, 0, true, ['Personality']]);
        ok('said where it can be seen: ' + $('v2SheetNote').textContent, !$('v2SheetNote').hidden && /suggestions are ready/.test($('v2SheetNote').textContent));
        v2Close(); openV2Agent('a1', 'overview');
        await suggest();
        eq('nothing unsaved: the manager’s console', [v2AgentDlg.open, went.splice(0)], [false, [['console', manager.id, manager.slug]]]);
      } finally {
        openGateway = gateway; openAiDlg = settings; window.__answer = {}; window.__confirmAnswer = true;
        if (secure) Object.defineProperty(window, 'isSecureContext', secure); else delete window.isSecureContext;
        for (const k of ['voice', 'crons']) delete window.__override['/v1/agents/a1/' + k];
        v2Close();
      }
    },
    clearedAddBoxesAreNotEdits: async () => {
      // Eighth review: a draft typed into an Add box, kept through a close and reopen (and noted as filled then), then
      // added: the emptied box is as filled, so nothing is unsaved and the sheet still redraws after Stop.
      const list = await (await fetch('/v1/agents')).json();
      const set = async (state) => { window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, state } : x); await refresh(false); };
      const shut = v2Close;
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
          openV2Agent('a1', 'overview'); openV2Agent('a1', tab);
          await until(() => $('v2Pane').querySelector('#' + boxes[0][0]) && $(boxes[0][0]).value === boxes[0][1]);
          window.__answer = { [route]: [{ body }] };
          await add();
          window.__answer = {};
          eq(boxes[0][0] + ': added and emptied, nothing unsaved', [boxes.map(([id]) => $(id).value), v2SheetUnsaved()], [boxes.map(() => ''), false]);
          await set('STOPPED');
          eq(boxes[0][0] + ': so Stop redraws the sheet', sheetSession.drawnState, 'STOPPED');
        }
      } finally {
        window.__answer = {}; delete window.__override['/v1/agents']; await refresh(false);
        try { shut(); } catch {}
      }
    },
    setupFieldsSavedAfterARefill: async () => {
      patchReply('a1');
      // Seventh review: setup fields saved while the sheet was closed and opened again. The list the new open filled is
      // the baseline, as v2SheetSaving's guard keeps it: the sheet is not left "unsaved" for good.
      const list = await (await fetch('/v1/agents')).json();
      const fields = [{ key: 'p1', label: 'One', type: 'text', target: 'soul' }, { key: 'p2', label: 'Two', type: 'text', target: 'soul' }];
      const shut = v2Close;
      const h = auditHold();
      try {
        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, state: 'RUNNING', parameters: fields } : x);
        await refresh(false);
        shut();
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#paramList') && sheetSession.editParams.length === 2);
        $('paramList').querySelector('button.danger').click();
        ok('one removed: unsaved', v2SheetUnsaved());
        h.once('/v1/agents/a1', 'PATCH');
        const saving = saveSetupFields();
        await until(() => h.held.length === 1);
        shut();
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#paramList') && sheetSession.editParams.length === 2);
        await h.free(); await saving;
        ok('saved after the refill: nothing held unsaved', !v2SheetUnsaved());
      } finally {
        await h.free(); delete window.__override['/v1/agents']; await refresh(false);
        try { shut(); } catch {}
      }
    },
    variableKeptFromTheAgentsCommands: async () => {
      // HB-2202: OpenClaw keeps some names from the commands an agent runs. The server's `note` says so of a variable
      // and of a setup field that becomes one: shown as it is saved, and beside its own row alone from then on.
      const list = await (await fetch('/v1/agents')).json();
      const note = 'OpenClaw keeps DATABASE_URL from the commands the agent runs.';
      const plain = { id: 'env-1', name: 'GARDEN_KEY' }, kept = { id: 'env-2', name: 'DATABASE_URL', note };
      const envField = (key, more) => ({ key, label: key, type: 'text', target: 'env', required: true, ...more });
      const has = (extra) => { window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, state: 'RUNNING', ...extra } : x); };
      const rows = (id) => [...$(id).querySelectorAll('.pair')].map((r) => r.textContent.includes(note));
      const shut = v2Close;
      try {
        has({ envVars: [plain] }); await refresh(false);
        openV2Agent('a1', 'advanced');
        await until(() => v2AgentId === 'a1' && $('v2Pane').querySelector('#envList .pair'));
        eq('an ordinary name has no warning', rows('envList'), [false]);
        for (const [added, said] of [[kept, true], [{ id: 'env-3', name: 'MADE_UP_KEY' }, false]]) {
          const envVars = [plain, kept, ...(added === kept ? [] : [added])];
          has({ envVars });
          $('envName').value = added.name; $('envValue').value = 'made-up-value'; $('toastBox').textContent = '';
          window.__answer = { 'POST /v1/agents/a1/env': [{ body: { envVars } }] };
          await addEnvVar();
          ok(`${added.name} added: ${$('toastBox').textContent}`, $('toastBox').textContent.includes(added.name) && $('toastBox').textContent.includes(note) === said);
          eq('beside its own row alone', rows('envList'), envVars.map((v) => v === kept));
        }
        shut();
        const fields = [envField('garden_key'), envField('database_url', { note })];
        has({ parameters: fields }); await refresh(false);
        openV2Agent('a1', 'personality');
        await until(() => $('v2Pane').querySelector('#paramList') && sheetSession.editParams.length === 2);
        eq('a setup field for one says so', rows('paramList'), [false, true]);
        ok('and is no edit', !v2SheetUnsaved());
        $('toastBox').textContent = '';
        window.__answer = { 'PATCH /v1/agents/a1': [{ body: { ...v2Find('a1'), parameters: fields } }] };
        await saveSetupFields();
        ok('and as the fields are saved: ' + $('toastBox').textContent, $('toastBox').textContent.includes(note));
      } finally {
        window.__answer = {}; delete window.__override['/v1/agents']; await refresh(false);
        try { shut(); } catch {}
      }
    },
    importedShortTaskCanBeRenamed: async () => {
      scenarioReply('PATCH /v1/agents/a1/crons/c2', { ok: true, edited: true });
      scenarioReply('PATCH /v1/agents/a1/crons/c1', { ok: true, edited: true });
      // HB-0588: a task made elsewhere that runs every 1.5 s can be renamed; its cadence is not sent, and a new short one is still refused.
      window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'c1', name: 'Reminder', everyMs: 1500, message: 'Water the beds', enabled: true, payloadKind: 'agentTurn' },
        { id: 'c2', name: 'Weekly tidy', everyMs: 100000, message: 'Tidy the notes', enabled: true, payloadKind: 'agentTurn' }] };
      try {
        openV2Agent('a1', 'schedule');
        await until(() => scheduleSession?.tasks.some((c) => c.id === 'c2') && $('v2Pane').querySelector('#cronBody'));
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
        delete window.__override['/v1/agents/a1/crons']; v2Close();
      }
      ok('the Schedule form is disposed', !$('cronBody'));
    },
    sheetButtonEditsHoldTheRedraw: async () => {
      // Review of HB-0444: an edit made by a button alone fires no event, and is an edit all the same.
      const list = await (await fetch('/v1/agents')).json();
      const a = list.find((x) => x.state === 'RUNNING' && x.id === 'a1');
      const withFields = list.map((x) => x.id === a.id ? { ...x, parameters: [{ key: 'p1', label: 'One', type: 'text', target: 'soul' }, { key: 'p2', label: 'Two', type: 'text', target: 'soul' }] } : x);
      const set = async (state) => { window.__override['/v1/agents'] = withFields.map((x) => x.id === a.id ? { ...x, state } : x); await refresh(false); };
      // Closing clears what the sheet held in its close event, which comes with an animation frame: virtual time runs on until then, so it is done here.
      const closeSheet = () => { v2Close(); };
      try {
        await set('RUNNING');
        openV2Agent(a.id, 'personality');
        await until(() => $('v2Pane').querySelector('#paramList'));
        eq('two fields', sheetSession.editParams.length, 2);
        $('paramList').querySelector('button.danger').click();
        eq('× took one', sheetSession.editParams.length, 1);
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        await set('STOPPED');
        eq('the state redraw keeps the removal', sheetSession.editParams.length, 1);
        eq('and it shows', $('paramList').querySelectorAll('button.danger').length, 1);
        closeSheet();
        // Edit on a task fills the form by hand, and arms its Save: a redraw turned that Save into a new task.
        window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'c1', name: 'A made-up task', scheduleExpr: '0 8 * * 1-5', message: 'Say hello.', enabled: true, payloadKind: 'agentTurn' }] };
        await set('RUNNING');
        openV2Agent(a.id, 'schedule');
        await until(() => scheduleSession?.tasks.some((c) => c.name === 'A made-up task') && $('v2Pane').querySelector('#cronBody'));
        editCronJob('c1');
        eq('Edit filled the form', $('cronName').value, 'A made-up task');
        await sleep(300); // the form takes the keyboard a moment later
        if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        await set('STOPPED');
        ok('the state redraw holds off', !!$('v2Pane').querySelector('#cronBody'));
        await set('RUNNING');
        eq('and leaves it armed', scheduleSession.editingId, 'c1');
        eq('and its button', $('cronAddBtn').textContent, 'Save changes');
      } finally {
        delete window.__override['/v1/agents/a1/crons']; cancelCronEdit(); $('cronName').value = ''; $('cronExpr').value = ''; $('cronMsg').value = '';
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
        ok('the next poll catches up once it is not', sheetSession.drawnState === 'RUNNING');
        // A button pressed in the pane keeps the keyboard, and holds nothing back.
        const pressed = $('v2Pane').querySelector('button');
        pressed.focus();
        await set('STOPPED');
        eq('a focused button does not stop the redraw', sheetSession.drawnState, 'STOPPED');
      } finally {
        v2Close();
        delete window.__override['/v1/agents']; await refresh(false);
      }
    },
    // HB-2192: the copy a move left here, whose pool bot went with the agent: marked as running here again, it says so.
    runsHereAgainWithoutItsBot: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const left = 'Its Telegram bot @kitchenbot went with it to the other Hatchabot and stays there. Give it another under Telegram.';
      const press = async () => {
        $('toastBox').textContent = '';
        [...v2AgentDlg.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Runs here again').click();
        await until(() => $('toastBox').textContent.includes('Cleared'));
        return $('toastBox').textContent;
      };
      window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, state: 'STOPPED', migratedTo: 'Desktop (2026-12-20)' } : a);
      window.__answer = { 'PATCH /v1/agents/a1': [{ status: 200, body: { id: 'a1', botLeft: left } }, { status: 200, body: { id: 'a1' } }] };
      window.__confirmAnswer = true; window.__confirms = [];
      try {
        await refresh(false);
        openV2Agent('a1', 'overview');
        ok('says which bot is not here, and what to do', (await press()).includes(left));
        ok('two copies on one bot are warned of first, as before', /two copies polling one Telegram bot/.test(String(window.__confirms[0]?.text ?? window.__confirms[0])));
        ok('with its bot still here, nothing of one', !/Telegram|undefined/.test(await press()));
      } finally {
        window.__confirms = []; window.__answer = {};
        v2Close();
        delete window.__override['/v1/agents']; await refresh(false);
      }
    },
  });
