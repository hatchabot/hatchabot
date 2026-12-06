  // HB-0644 (made-up data): the agent sheet's forms belong to one agent at a time. Every save and every read in them,
  // raced: for A, in flight; the sheet switched to B, its forms filled for B; then A's answer. B's forms, lists and
  // error box are as they were, and what A's save did is said with A's name (or, where nothing is said today, nothing).
  // An older read of A's, answered after a newer one, leaves the newer. Each table is held to the page (covered, below), so
  // a new save or read gets raced too.
  const sheetRace = (() => {
    const shut = () => { v2Close(); v2AgentId = null; v2EditFor = null; v2SheetNotes.clear(); if (typeof v2NotesFor !== 'undefined') v2NotesFor = null; };
    const forms = () => V2_SHEET_FORMS.map((id) => $(id)).filter((el) => el && $('v2Pane').contains(el) && !el.hidden);
    // A read under way says so in its forms; settled, none does.
    const BUSY = /Loading…|Loading members…|Checking the agent…|Loading your accounts…|Loading images…/;
    const settled = () => !forms().some((el) => BUSY.test(el.textContent)) && $('editContent').value !== 'Loading…' && !$('editImage').dataset.loading;
    // Settled, and a moment more for what a read starts once it is answered (the known people after the members).
    const calm = async () => { await until(settled); await sleep(100); await until(settled); };
    // What the sheet shows of its forms: every control's value (and a menu's options), their text, the error box, whether
    // anything is unsaved, and each of the forms' own buttons (a list's rows have none of their own): on or off, and the lock
    // said on it (HB-1484).
    const view = () => ({
      agent: editAgentId, header: $('editAgent').textContent,
      controls: forms().flatMap((f) => [...f.querySelectorAll('input, select, textarea')]).map((el) => [el.id || el.className + ':' + (el.dataset.id || ''),
        el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value, el.tagName === 'SELECT' ? el.textContent : '']),
      text: Object.fromEntries(forms().map((f) => [f.id, f.textContent.replace(/\s+/g, ' ').trim()])),
      err: $('editErr').textContent, errHere: $('v2Pane').contains($('editErr')), unsaved: v2SheetUnsaved(),
      buttons: forms().flatMap((f) => [...f.querySelectorAll('button[id]')]).map((b) => [b.id, b.disabled, b.title]),
    });
    // Two views the same, or what differs, said short: each control's value, and where a form's text starts to differ.
    const same = (what, got, want) => {
      const out = [], show = (v) => JSON.stringify(v === undefined ? 'none' : v);
      for (const k of ['agent', 'header', 'err', 'errHere', 'unsaved']) if (got[k] !== want[k]) out.push(k + ' ' + show(want[k]) + ' became ' + show(got[k]));
      const g = new Map(got.controls.map((c) => [c[0], c])), w = new Map(want.controls.map((c) => [c[0], c]));
      for (const id of new Set([...w.keys(), ...g.keys()])) {
        if (JSON.stringify(g.get(id)) !== JSON.stringify(w.get(id))) out.push(id + ' ' + show(w.get(id) && w.get(id)[1]) + ' became ' + show(g.get(id) && g.get(id)[1]) + (w.get(id) && g.get(id) && w.get(id)[1] === g.get(id)[1] ? ' (its options)' : ''));
      }
      const button = (b) => !b ? 'none' : (b[1] ? 'off' : 'on') + (b[2] ? ' ("' + b[2] + '")' : '');
      const gb = new Map(got.buttons.map((b) => [b[0], b])), wb = new Map(want.buttons.map((b) => [b[0], b]));
      for (const id of new Set([...wb.keys(), ...gb.keys()])) {
        if (JSON.stringify(gb.get(id)) !== JSON.stringify(wb.get(id))) out.push(id + ' ' + button(wb.get(id)) + ' became ' + button(gb.get(id)));
      }
      for (const id of new Set([...Object.keys(want.text), ...Object.keys(got.text)])) {
        const a = want.text[id] || '', b = got.text[id] || '';
        if (a === b) continue;
        let at = 0; while (a[at] === b[at]) at++;
        out.push(id + ' text "…' + a.slice(Math.max(0, at - 20), at + 40) + '…" became "…' + b.slice(Math.max(0, at - 20), at + 40) + '…"');
      }
      if (out.length) throw new Error(what + ': ' + out.join('; '));
    };
    const opened = async (id, tab) => {
      openV2Agent(id, tab);
      await until(() => v2AgentId === id && editAgentId === id && (tab === 'overview' || $('v2Pane').contains($('editErr'))) && settled());
      await calm();
    };
    const type = (id, v) => { const el = $(id); el.focus(); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.blur(); };
    const pick = (id, v) => { const el = $(id); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
    // A box typed in, or a tick changed.
    const draft = (id) => { const el = $(id); if (el.type !== 'checkbox') return type(id, 'Made-up draft for B'); el.checked = !el.checked; el.dispatchEvent(new Event('change', { bubbles: true })); };
    const exact = (path) => new RegExp('^' + path.replace(/\./g, '\\.') + '$');
    const folder = (id, more) => Object.assign({ id, kind: 'folder', hostPath: '/srv/made-up/' + id, mountName: id, access: 'ro' }, more || {});
    const conn = { id: 'c-made-up', kind: 'google', email: 'calendar@example.org', services: ['gmail'], createdAt: '2026-10-01T00:00:00Z', attachedTo: [] };
    const A = 'Homework Helper: ';
    // A second AI source, so B's source menu can be changed and not applied: its model button's lock (audit #050, HB-1484).
    const SECOND_SOURCE = { id: 'p-two', name: 'Second source', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-5-5', models: [] };
    // A link applied (HB-1582): A's list as it is then, and A to be rebuilt for it.
    const PEER_LINKED = { candidates: [{ id: 'a4', name: 'Meal Planner', granted: true, allowActions: false, asksBack: false }], needRebuild: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING' }] };
    // tab: where it is pressed (and B is opened); prep: A's forms made ready, what it returns handed to press; req: the request
    // held; answer: what it answers when it works (else the stub's); said / failed: the toast once it works / is refused
    // (failed by default A's name and the refusal; null: nothing is said today); forB: B's own rows; draft: a box typed in (or a tick changed) on B;
    // btn: the forms' button its press turns off, which is on in B's forms (HB-1484: nothing of B's is out); onB: B's own lock on it, set before A's answer.
    const SAVES = [
      { fn: 'renameAgent', tab: 'personality', prep: () => type('editName', 'Homework Helper, renamed'), req: ['PATCH', '/v1/agents/a1'], press: () => renameAgent(), said: A + 'Renamed', draft: 'editName', btn: 'renameBtn' },
      { fn: 'saveDescription', tab: 'personality', prep: () => type('editDesc', 'Made-up description'), req: ['PATCH', '/v1/agents/a1'], press: () => saveDescription(), said: A + 'Description saved', draft: 'editDesc', btn: 'descBtn' },
      { fn: 'saveEditFile', tab: 'personality', prep: async () => { await until(() => editLoaded && editLoaded.agentId === 'a1'); type('editContent', 'A made-up soul'); },
        req: ['PUT', '/v1/agents/a1/files/SOUL.md'], press: () => saveEditFile(), said: A + 'SOUL.md saved', failed: A + 'SOUL.md was not saved: Made-up refusal', draft: 'editContent', btn: 'editSaveBtn' },
      { fn: 'saveSetupFields', tab: 'personality', req: ['PATCH', '/v1/agents/a1'], press: () => saveSetupFields(), said: A + 'Saved 1 setup field — shared copies now ask for them', draft: 'spv-team', btn: 'paramSaveBtn' },
      { fn: 'saveSetupValues', tab: 'personality', prep: () => type('spv-city', 'Made-up town'), req: ['PUT', '/v1/agents/a1/params'], sent: { values: { city: 'Made-up town' } }, press: () => saveSetupValues(),
        said: A + 'Values applied — SOUL/AGENTS re-rendered (snapshot taken first).', draft: 'spv-team' },
      { fn: 'resetSetupValues', tab: 'personality', req: ['PUT', '/v1/agents/a1/params'], press: () => resetSetupValues(), said: A + 'Reset to defaults.', draft: 'spv-team' },
      { fn: 'takeSnapshot', tab: 'personality', prep: () => { window.__promptAnswer = 'Made-up point'; }, req: ['POST', '/v1/agents/a1/snapshots'], press: () => takeSnapshot(), said: A + 'Snapshot saved', draft: 'editContent', btn: 'snapBtn' },
      { fn: 'deleteSnapshot', tab: 'personality', req: ['DELETE', '/v1/agents/a1/snapshots/snap-a'], press: () => deleteSnapshot('snap-a', 'Made-up point'), said: A + 'Snapshot deleted', draft: 'editContent' },
      { fn: 'revertSnapshot', tab: 'personality', req: ['POST', '/v1/agents/a1/snapshots/snap-a/restore'], answer: { restored: ['SOUL.md'] },
        press: () => revertSnapshot('snap-a', 'Made-up point'), said: A + 'Reverted SOUL.md', draft: 'editContent' },
      // B's own source menu changed, not applied: its Use this for a model waits on it (audit #050), whatever A's answer.
      { fn: 'switchModel', tab: 'ai', req: ['POST', '/v1/agents/a1/model'], answer: { live: true, model: 'claude-opus-5-5' }, press: () => switchModel(),
        said: A + 'Now running claude-opus-5-5 — effective on the next message, no rebuild.', btn: 'modelBtn', onB: () => pick('editProfile', SECOND_SOURCE.id) },
      { fn: 'switchProfile', tab: 'ai', req: ['PATCH', '/v1/agents/a1'], press: () => switchProfile(), said: A + 'Saving conversation to memory, then rebuilding…', btn: 'profileBtn' },
      { fn: 'assignClass', tab: 'ai', prep: async () => { openV2Agent('a1', 'overview'); await until(() => v2Tab === 'overview' && $('v2Pane').querySelector('#editClass')); },
        req: ['POST', '/v1/agents/a1/class'], press: () => assignClass(), said: A + 'Class cleared.' },
      { fn: 'addDataSource', tab: 'knowledge', prep: () => type('pathNew', '/srv/made-up/a-notes'), req: ['POST', '/v1/agents/a1/data-sources'], answer: { dataSources: [folder('a-notes')] },
        press: () => addDataSource(), said: A + 'Folder added — Rebuild to apply it.', forB: () => renderDataList([folder('b-notes')]), draft: 'pathNew', btn: 'pathAddBtn' },
      { fn: 'setDataAccess', tab: 'knowledge', prep: () => renderDataList([folder('a-notes')]), req: ['PATCH', '/v1/agents/a1/data-sources/a-notes'], answer: { dataSources: [folder('a-notes')] },
        press: () => setDataAccess('a-notes', 'ro'), said: A + 'a-notes is now read-only — Rebuild to apply it.', forB: () => renderDataList([folder('b-notes')]), draft: 'pathNew' },
      { fn: 'removeDataSource', tab: 'knowledge', prep: () => renderDataList([folder('a-notes')]), req: ['DELETE', '/v1/agents/a1/data-sources/a-notes'], answer: { dataSources: [] },
        press: () => removeDataSource('a-notes'), said: A + 'Removed — Rebuild to apply it', forB: () => renderDataList([folder('b-notes')]), draft: 'pathNew' },
      // HB-0584's own: a legacy folder, whose removal sends the agent's remaining legacy folders.
      { fn: 'removeDataSource', as: 'legacy', tab: 'knowledge', prep: () => renderDataList([folder('old', { legacy: true }), folder('kept', { legacy: true })]), req: ['PATCH', '/v1/agents/a1'],
        answer: { dataSources: [folder('kept', { legacy: true })] }, sent: { sharedPaths: ['/srv/made-up/kept'] }, press: () => removeDataSource('old'),
        said: A + 'Removed — Rebuild to apply it', forB: () => renderDataList([folder('b-old', { legacy: true })]), draft: 'pathNew' },
      { fn: 'checkDataSource', tab: 'knowledge', prep: () => { renderDataList([folder('a-notes')]); return $('dataList').querySelector('[data-ds="a-notes"] button[data-on-click="checkDataSource"]'); },
        req: ['POST', '/v1/agents/a1/data-sources/a-notes/check'], answer: { ok: true, message: 'The folder is there and readable.' }, press: (btn) => checkDataSource('a-notes', btn),
        said: A + '✅ The folder is there and readable.', failed: A + '⚠️ Made-up refusal', forB: () => renderDataList([folder('a-notes')]) },
      { fn: 'addGitSource', tab: 'knowledge', prep: () => type('repoUrl', 'git@example.com:made-up/notes.git'), req: ['POST', '/v1/agents/a1/data-sources'],
        answer: { state: 'RUNNING', dataSources: [{ id: 'r-notes', kind: 'git', repoUrl: 'git@example.com:made-up/notes.git', mountName: 'notes', access: 'ro', pubKey: 'made-up-public-key' }] },
        press: () => addGitSource(), said: A + 'Repo added — add its deploy key (on its Data tab) to the repo, then Rebuild: it is cloned then.', draft: 'repoUrl', btn: 'repoAddBtn' },
      { fn: 'attachConnection', tab: 'knowledge', prep: async () => { await until(() => $('connAttachPick').querySelector('option[value="c-made-up"]')); pick('connAttachPick', 'c-made-up'); },
        req: ['POST', '/v1/agents/a1/connections/attach'], answer: { live: true }, press: () => attachConnection(), said: A + 'Attached — the agent can use it now.', draft: 'connNoSend', btn: 'connAttachBtn' },
      { fn: 'disconnectAccount', tab: 'knowledge', req: ['DELETE', '/v1/agents/a1/connections/calendar%40example.org'], press: () => disconnectAccount('calendar@example.org'),
        said: A + 'calendar@example.org disconnected.', draft: 'connNoSend' },
      // A Gmail test answered after another agent's forms were drawn: its line went with A's list, so it is said with A's
      // name, as the folder and search tests (HB-1486; it said nothing).
      { fn: 'testAgentGmail', tab: 'knowledge', prep: () => $('connList').querySelector('button[data-on-click="testAgentGmail"]'), req: ['POST', '/v1/agents/a1/connections/calendar%40example.org/test'],
        answer: { ok: true, detail: 'Inbox reachable.' }, press: (btn) => testAgentGmail(btn, 'calendar@example.org', 0), said: A + '✓ Inbox reachable.', failed: A + '⚠ Made-up refusal' },
      // A link applied after another agent's list was read: said with A's name, and A's rebuild offered and (confirmed) sent
      // (HB-1486; it said nothing, and offered no rebuild). sheetPeerSaveLateOffersItsRebuild has the rest; one link (HB-1582).
      { fn: 'savePeers', tab: 'sharing', prep: async () => { await until(() => peersLoadedFor === 'a1' && $('peerPick').querySelector('option[value="a4"]')); pick('peerPick', 'a4'); },
        req: ['PUT', '/v1/agents/a1/peers/a4'], sent: { allowActions: false, asksBack: false }, answer: PEER_LINKED, press: () => savePeers(), said: A + 'Rebuilding Homework Helper…', btn: 'peerApplyBtn' },
      { fn: 'removePeer', tab: 'sharing', prep: () => until(() => peersLoadedFor === 'a1'), req: ['DELETE', '/v1/agents/a1/peers/a4'], answer: { candidates: [{ id: 'a4', name: 'Meal Planner', granted: false }], needRebuild: [] },
        press: () => removePeer('a4', 'Meal Planner'), said: A + 'Removed: Homework Helper stops asking Meal Planner.' },
      { fn: 'setWebChat', tab: 'sharing', req: ['PUT', '/v1/agents/a1/members/u-made-up/web-chat'], press: () => setWebChat('a1', 'u-made-up', 'Sam Example', false), said: A + 'Web chat is off for Sam Example.' },
      // A member's Remove (HB-1487): said with A's name (HB-1486; it had none).
      { fn: 'kick', tab: 'sharing', req: ['DELETE', '/v1/agents/a1/members/u-made-up'], press: () => kick('a1', 'u-made-up', 'Sam Example'), said: A + 'Sam Example removed' },
      { fn: 'addKnownPerson', tab: 'sharing', req: ['POST', '/v1/agents/a1/members/known'], press: () => addKnownPerson('a1', 'u-known', 'Sam Example'), said: A + 'Sam Example can now message this agent.' },
      // A share, or a door opened again, answered after another agent's sheet opened: said with A's name (HB-1486; it said
      // nothing, its sharing read no longer current).
      { fn: 'shareWebChatWith', tab: 'sharing', prep: async () => { await until(() => sharePeopleFor?.id === 'a1' && !$('tgShareRow').hidden); $('tgSharePerson').value = 'u-share'; },
        req: ['POST', '/v1/agents/a1/web-chat/people'], sent: { userId: 'u-share' }, press: () => shareWebChatWith(), said: A + "Shared with Jordan Example: it's on their home screen now" },
      // Its @handle left empty (HB-1439).
      { fn: 'reopenDoor', tab: 'sharing', prep: () => { window.__promptAnswer = ''; }, req: ['POST', '/v1/agents/a1/members/u-made-up/reopen'], answer: { minutes: 30 }, press: () => reopenDoor('a1', 'u-made-up', 'Sam Example'),
        said: A + 'Door open for 30 minutes — tell Sam Example to message the bot now.' },
      { fn: 'addEnvVar', tab: 'advanced', prep: () => { type('envName', 'MADE_UP_A'); type('envValue', 'made-up-value'); }, req: ['POST', '/v1/agents/a1/env'], answer: { envVars: [{ id: 'env-a', name: 'MADE_UP_A' }] },
        press: () => addEnvVar(), said: A + 'MADE_UP_A added — Rebuild to apply it.', forB: () => renderEnvList([{ id: 'env-b', name: 'MADE_UP_B' }]), draft: 'envName', btn: 'envAddBtn' },
      { fn: 'removeEnvVar', tab: 'advanced', prep: () => renderEnvList([{ id: 'env-a', name: 'MADE_UP_A' }]), req: ['DELETE', '/v1/agents/a1/env/env-a'], answer: { envVars: [] },
        press: () => removeEnvVar('env-a', 'MADE_UP_A'), said: A + 'MADE_UP_A removed — Rebuild to apply it.', forB: () => renderEnvList([{ id: 'env-b', name: 'MADE_UP_B' }]), draft: 'envName' },
      { fn: 'testAgentSearch', tab: 'advanced', req: ['POST', '/v1/agents/a1/search-test'], answer: { ok: true, detail: 'Search works: DuckDuckGo answered.' }, press: () => testAgentSearch(),
        said: A + '✓ Search works: DuckDuckGo answered.', failed: A + '⚠ Made-up refusal', draft: 'envName', btn: 'agentSearchTestBtn' },
      { fn: 'saveEmbedMode', tab: 'advanced', prep: () => pick('editEmbedMode', 'shared'), req: ['PATCH', '/v1/agents/a1'], press: () => saveEmbedMode(),
        said: A + 'Will use the shared service from its next rebuild — memory search re-indexes then (a few minutes).', draft: 'envName' },
      { fn: 'saveMemoryCap', tab: 'advanced', prep: () => pick('editMemoryCap', '2g'), req: ['PATCH', '/v1/agents/a1'], press: () => saveMemoryCap(), said: A + 'Memory cap 2 GB.', draft: 'envName' },
      { fn: 'saveSwapAllowance', tab: 'advanced', prep: () => pick('editSwapAllowance', 'off'), req: ['PATCH', '/v1/agents/a1'], press: () => saveSwapAllowance(), said: A + 'Swap off for this agent.', draft: 'envName' },
      { fn: 'saveImagePin', tab: 'advanced', prep: () => until(() => $('editImage').dataset.agent === 'a1'), req: ['PATCH', '/v1/agents/a1'], press: () => saveImagePin(),
        said: A + 'Back on the fleet default — rebuilding, memory kept.', draft: 'envName' },
    ];
    // key: the read held; late: its answer, let through last; lateText: what that answer would show; press: what asks for
    // it on A's tab (else opening the tab does); again: the same read asked again on A's forms.
    const READS = [
      { fn: 'loadPeers', tab: 'sharing', key: 'GET /v1/agents/a1/peers', late: { peers: [], candidates: [{ id: 'a9', name: 'Late Example' }] }, again: () => loadPeers() },
      { fn: 'renderConnections', as: 'its accounts', tab: 'knowledge', key: 'GET /v1/agents/a1/connections', late: { accounts: [{ email: 'late@example.org', auth: 'oauth', services: ['gmail'] }] },
        lateText: 'late@example.org', again: () => renderConnections() },
      { fn: 'renderConnections', as: 'the picker', tab: 'knowledge', key: 'GET /v1/connections',
        late: { connections: [{ id: 'c-late', kind: 'google', email: 'late@example.org', services: ['gmail'], createdAt: '2026-10-01T00:00:00Z', attachedTo: [] }] }, lateText: 'late@example.org', again: () => renderConnections() },
      { fn: 'loadSnapshots', tab: 'personality', key: 'GET /v1/agents/a1/snapshots', late: [{ id: 'snap-late', label: 'Late Example', createdAt: '2026-11-01T00:00:00Z', files: ['SOUL.md'], reason: 'manual' }],
        again: () => loadSnapshots() },
      { fn: 'renderEditMembers', tab: 'sharing', key: 'GET /v1/agents/a1/members', late: [{ userId: 'u-late', role: 'member', displayName: 'Late Example', status: 'active' }], again: () => renderEditMembers() },
      { fn: 'renderKnownPeople', tab: 'sharing', key: 'GET /v1/agents/a1/known-people', late: [{ userId: 'u-late', name: 'Late Example' }], again: () => renderKnownPeople() },
      { fn: 'loadWebChatPeople', tab: 'sharing', key: 'GET /v1/agents/a1/web-chat/people', late: { people: [{ userId: 'u-late', kind: 'password', label: 'Late Example', shared: false }] },
        again: () => loadWebChatPeople('a1') },
      { fn: 'showBotToken', tab: 'messaging', key: 'GET /v1/agents/a1/bot-token', late: { botToken: 'Late Example' }, press: () => showBotToken(), again: () => showBotToken() },
      { fn: 'loadEditFile', tab: 'personality', key: 'GET /v1/agents/a1/files/SOUL.md', late: { content: 'Late Example' }, again: () => loadEditFile() },
      { fn: 'populateImagePicker', tab: 'advanced', key: 'GET /v1/runtime/images', late: { default: 'hatchabot/runtime:2026.9.8', tags: [{ tag: 'hatchabot/runtime:late-example', exists: true, relation: 'newer' }] },
        lateText: 'late-example', again: () => populateImagePicker('') },
    ];
    // Each table is held to the page (sheetStarters, scripts/sheet-state.mjs, worked out from its scripts): a function that
    // starts a save (sheetSave, forAgent) or a read (sheetRead) in the forms has a row, and so does each async one (or plain one
    // that hands a callback to then, a timer…) that touches them another way, or it is named here with why it has none; and no
    // row is for a function that does neither.
    const NOT_RACED = {
      addCronJob: 'the Schedule form: its agent is cronAgentId, asked after the answer (scheduleSaveThenSwitch, scheduleFormAndTestsStayWithTheirAgent)',
      editCronJob: 'the Schedule form, filled at the press from the task listed; its timer only puts the cursor in it',
      goSetupValues: "a notice's button: opens the agent's sheet and, once its setup values show, scrolls to them; it sends and draws nothing",
      peerSend: "Apply's and ×'s request, with the handle and page they take at the press: raced in their rows (savePeers, removePeer)",
      pickEditFile: "Files' menu: asks before an unsaved file is left (the page's own dialog, HB-1626), puts the menu back on a No, and otherwise hands over to loadEditFile, raced in its row; it sends nothing itself",
    };
    const covered = () => {
      const { saves, reads, touchers } = window.__sheetStarters;
      const saved = new Set(SAVES.map((s) => s.fn)), read = new Set(READS.map((r) => r.fn)), all = new Set([...saved, ...read, ...Object.keys(NOT_RACED)]);
      eq('every save in the forms has a row', saves.filter((n) => !saved.has(n)), []);
      eq('every read into the forms has a row', reads.filter((n) => !read.has(n)), []);
      eq('every async function that touches the forms has a row, or a reason it has none', touchers.filter((n) => !all.has(n)), []);
      eq('no row or reason for a function that does none of that', [...all].filter((n) => !saves.includes(n) && !reads.includes(n) && !touchers.includes(n)), []);
    };
    const tidy = async () => {
      window.__answer = {}; window.__confirmAnswer = true; window.__promptAnswer = undefined;
      for (const k of Object.keys(window.__override)) if (/^\/v1\/(agents$|agents\/a[12]\/|connections$|runtime\/images$)/.test(k)) delete window.__override[k];
      shut(); renderDataList([]); renderEnvList([]);
      for (const id of ['envName', 'envValue', 'pathNew', 'repoUrl', 'editBotToken']) $(id).value = '';
      $('editErr').textContent = ''; $('toastBox').textContent = '';
      await refresh(false);
    };
    return { shut, settled, calm, view, same, opened, type, pick, draft, exact, tidy, SAVES, READS, A, conn, covered, SECOND_SOURCE };
  })();
  Object.assign(T, {
    sheetSavesStayWithTheirAgent: async () => {
      const { calm, view, same, opened, draft, exact, tidy, SAVES, A, conn, covered, SECOND_SOURCE } = sheetRace;
      const h = auditHold();
      covered();
      profiles.push(SECOND_SOURCE);
      Object.assign(window.__override, {
        '/v1/connections': { connections: [conn] },
        '/v1/agents/a1/connections': { accounts: [{ email: 'calendar@example.org', auth: 'oauth', services: ['gmail'] }] },
        '/v1/agents/a2/connections': { accounts: [{ email: 'soccer@example.org', auth: 'oauth', services: ['gmail'] }] },
        '/v1/agents/a1/peers': { peers: [], candidates: [{ id: 'a4', name: 'Meal Planner', granted: false }] },
        '/v1/agents/a2/peers': { peers: [], candidates: [{ id: 'a8', name: 'Budget Tracker', granted: true }] },
        '/v1/agents/a1/members': [{ userId: 'u-made-up', role: 'member', displayName: 'Sam Example', webChat: true, status: 'active' }],
        '/v1/agents/a1/web-chat/people': { people: [{ userId: 'u-share', kind: 'password', label: 'Jordan Example', shared: false }] },
        '/v1/agents/a1/snapshots': [{ id: 'snap-a', label: 'Made-up point', createdAt: '2026-11-01T00:00:00Z', files: ['SOUL.md'], reason: 'manual' }],
        '/v1/agents/a1/files/SOUL.md': { content: 'A made-up soul, as saved' },
        '/v1/agents/a2/files/SOUL.md': { content: 'B made-up soul, as saved' },
      });
      try {
        // Setup fields on both, so each one's values are drawn (only an agent with fields has the row); and A's own model menu
        // and memory limits, not B's: drawn into B's forms, each would show.
        const field = (key, label, value) => ({ parameters: [{ key, label, type: 'text', target: 'soul', default: '' }], paramValues: { [key]: value } });
        const own = { profileModels: ['claude-sonnet-5', 'claude-opus-5-5'], profileDefaultModel: 'claude-sonnet-5', modelOverride: 'claude-opus-5-5',
          memoryCap: '2g', memoryCapEffective: '2g', swapAllowance: 'off' };
        const list = await (await fetch('/v1/agents')).json();
        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? Object.assign({}, x, field('city', 'Town', 'Rivergate'), own)
          : x.id === 'a2' ? Object.assign({}, x, field('team', 'Team', 'Rivergate FC'), { profileModels: ['claude-haiku-4-5'], profileDefaultModel: 'claude-haiku-4-5' }) : x);
        await refresh(false);
        const failed = [];
        for (const row of SAVES) for (const outcome of ['answered', 'refused']) {
          const what = row.fn + (row.as ? ' (' + row.as + ')' : '') + ', ' + outcome;
          try {
            sheetRace.shut();
            await opened('a1', row.tab);
            const arg = await (row.prep ? row.prep() : undefined);
            window.__confirmAnswer = true; window.__answer = {};
            const [method, path] = row.req;
            h.once(exact(path), method);
            const mark = window.__calls.length;
            const saving = row.press(arg);
            await until(() => h.held.length === 1).catch(() => { throw new Error(what + ': its request was not sent'); });
            await opened('a2', row.tab);
            // B's forms are B's own: the button A's press turned off is on in them, as nothing of B's is out (HB-1484).
            if (row.btn) ok(what + ': ' + row.btn + " is on in B's forms, not held off by A's press", !$(row.btn).disabled);
            if (row.forB) row.forB();
            if (row.draft) draft(row.draft);
            if (row.onB) row.onB();
            const before = view();
            $('toastBox').textContent = '';
            if (outcome === 'refused') window.__answer = { [method + ' ' + path]: [{ status: 500, body: { error: 'Made-up refusal' } }] };
            else if (row.answer) window.__answer = { [method + ' ' + path]: [{ body: row.answer }] };
            await h.free(); await saving;
            await calm();
            same(what + ": B's forms, lists and error box are B's", view(), before);
            const said = outcome === 'answered' ? row.said : row.failed === undefined ? A + 'Made-up refusal' : row.failed;
            eq(what + ': what is said', $('toastBox').textContent, said === null ? '' : said);
            const sent = window.__calls.slice(mark).filter((c) => c.method !== 'GET');
            ok(what + ': sent for A, nothing for B: ' + JSON.stringify(sent.map((c) => c.method + ' ' + c.path)),
              sent.some((c) => c.method === method && c.path === path) && !sent.some((c) => /\/agents\/a2(\/|$)/.test(c.path)));
            if (row.sent) eq(what + ': what was sent', sent.find((c) => c.method === method && c.path === path).body, row.sent);
          } catch (e) { failed.push(e.message); await h.free(); }
          window.__promptAnswer = undefined;
        }
        if (failed.length) throw Object.assign(new Error(failed.length + ' of ' + SAVES.length * 2 + ' races: ' + failed[0]), { detail: failed.join('\n') });
      } finally {
        await h.free(); if (profiles.includes(SECOND_SOURCE)) profiles.splice(profiles.indexOf(SECOND_SOURCE), 1);
        await tidy();
      }
    },
    sheetReadsStayWithTheirAgent: async () => {
      const { calm, view, same, opened, exact, tidy, READS, covered } = sheetRace;
      const h = auditHold();
      covered();
      Object.assign(window.__override, {
        '/v1/connections': { connections: [{ id: 'c-made-up', kind: 'google', email: 'calendar@example.org', services: ['gmail'], createdAt: '2026-10-01T00:00:00Z', attachedTo: [] }] },
        '/v1/runtime/images': { default: 'hatchabot/runtime:2026.9.8', tags: [{ tag: 'hatchabot/runtime:made-up-one', exists: true, relation: 'newer' }] },
        '/v1/agents/a1/peers': { peers: [], candidates: [{ id: 'a4', name: 'Meal Planner', granted: false }] },
        '/v1/agents/a2/peers': { peers: [], candidates: [{ id: 'a8', name: 'Budget Tracker', granted: true }] },
        '/v1/agents/a1/connections': { accounts: [{ email: 'calendar@example.org', auth: 'oauth', services: ['gmail'] }] },
        '/v1/agents/a2/connections': { accounts: [{ email: 'soccer@example.org', auth: 'oauth', services: ['gmail'] }] },
        '/v1/agents/a1/snapshots': [{ id: 'snap-a', label: 'Made-up point A', createdAt: '2026-11-01T00:00:00Z', files: ['SOUL.md'], reason: 'manual' }],
        '/v1/agents/a2/snapshots': [{ id: 'snap-b', label: 'Made-up point B', createdAt: '2026-11-01T00:00:00Z', files: ['SOUL.md'], reason: 'manual' }],
        '/v1/agents/a1/members': [{ userId: 'u-made-up', role: 'member', displayName: 'Sam Example', status: 'active' }],
        '/v1/agents/a2/members': [{ userId: 'u-b', role: 'member', displayName: 'Riley Example', status: 'active' }],
        '/v1/agents/a1/web-chat/people': { people: [{ userId: 'u-share', kind: 'password', label: 'Jordan Example', shared: false }] },
        '/v1/agents/a2/web-chat/people': { people: [{ userId: 'u-share-b', kind: 'password', label: 'Casey Example', shared: false }] },
        '/v1/agents/a1/known-people': [{ userId: 'u-known', name: 'Jordan Example' }],
        '/v1/agents/a2/known-people': [{ userId: 'u-known-b', name: 'Casey Example' }],
        '/v1/agents/a1/bot-token': { botToken: 'made-up-bot-token-a' },
        '/v1/agents/a1/files/SOUL.md': { content: 'A made-up soul, as saved' },
        '/v1/agents/a2/files/SOUL.md': { content: 'B made-up soul, as saved' },
      });
      try {
        const failed = [];
        for (const row of READS) for (const race of ['another agent', 'an older read']) {
          const what = row.fn + (row.as ? ' (' + row.as + ')' : '') + ', ' + race;
          const lateText = row.lateText || 'Late Example';
          try {
            window.__answer = {};
            sheetRace.shut();
            if (race === 'another agent') {
              // A's read held (opening its tab asks, or its press), B's sheet opened and its forms filled and read.
              h.once(exact(row.key.slice(row.key.indexOf(' ') + 1)));
              if (row.press) { await opened('a1', row.tab); void row.press(); } else openV2Agent('a1', row.tab);
              await until(() => h.held.length === 1);
              await opened('a2', row.tab);
            } else {
              // Asked twice on A's forms: the first held, the second answered.
              await opened('a1', row.tab);
              h.once(exact(row.key.slice(row.key.indexOf(' ') + 1)));
              void row.again();
              await until(() => h.held.length === 1);
              await row.again();
              await calm();
            }
            const before = view();
            ok(what + ': nothing of the late answer yet', !JSON.stringify(before).includes(lateText));
            window.__answer = { [row.key]: [{ body: row.late }] };
            await h.free();
            await calm();
            same(what + ': the forms are as they were', view(), before);
          } catch (e) { failed.push(e.message); await h.free(); }
        }
        if (failed.length) throw Object.assign(new Error(failed.length + ' of ' + READS.length * 2 + ' races: ' + failed[0]), { detail: failed.join('\n') });
      } finally {
        await h.free(); await tidy();
      }
    },
    sheetButtonsStayWithTheirAgent: async () => {
      // HB-1484 (made-up data): one set of the forms' buttons serves every agent, and a press turns its button off while its
      // request is out. A's press out, B's sheet opened: B's button is on (nothing of B's is out); B presses its own, and A's
      // answer comes first: B's stays off, for B's own press; B's answer gives it back. A's sheet opened again while A's press
      // is out: off, for A's; A's answer gives it back. The Schedule form's Add is its own form's (cronAgentId), the same way.
      const { opened, calm, type, pick, tidy, conn } = sheetRace;
      const real = window.fetch, gates = [];
      // Each request held is the next one with its method and path (each names its agent), until it is let go.
      window.fetch = (input, init = {}) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0], method = (init.method || 'GET').toUpperCase();
        const g = gates.find((x) => !x.free && x.method === method && x.path === path);
        if (!g) return real(input, init);
        return new Promise((res) => { g.free = () => { gates.splice(gates.indexOf(g), 1); res(real(input, init)); }; });
      };
      const hold = ([method, path]) => { const g = { method, path, free: null }; gates.push(g); return g; };
      const sent = (g, what) => until(() => g.free).catch(() => { throw new Error(what + ': its request was not sent'); });
      const answer = async (g, pressing) => { g.free(); await pressing; await calm(); };
      const loose = async () => { for (const g of [...gates]) { if (g.free) g.free(); else gates.splice(gates.indexOf(g), 1); } await sleep(150); };
      const open = async (id, tab) => {
        if (tab !== 'schedule') return opened(id, tab);
        openV2Agent(id, tab);
        await until(() => v2AgentId === id && cronAgentId === id && $('v2Pane').contains($('cronBody')) && $('cronList').textContent !== 'Loading…');
      };
      const agent = (id) => '/v1/agents/' + id;
      // btn: the button; tab: where it is; prep: the agent's forms made ready for its press; req: its request; answer: what that answers (else the stub's).
      const BUTTONS = [
        { btn: 'renameBtn', tab: 'personality', prep: (id) => type('editName', 'Made-up name ' + id), req: (id) => ['PATCH', agent(id)], press: () => renameAgent() },
        { btn: 'descBtn', tab: 'personality', prep: (id) => type('editDesc', 'Made-up description ' + id), req: (id) => ['PATCH', agent(id)], press: () => saveDescription() },
        { btn: 'paramSaveBtn', tab: 'personality', req: (id) => ['PATCH', agent(id)], press: () => saveSetupFields() },
        { btn: 'editSaveBtn', tab: 'personality', prep: async (id) => { await until(() => editLoaded && editLoaded.agentId === id); type('editContent', 'A made-up soul for ' + id); },
          req: (id) => ['PUT', agent(id) + '/files/SOUL.md'], press: () => saveEditFile() },
        { btn: 'snapBtn', tab: 'personality', prep: () => { window.__promptAnswer = 'Made-up point'; }, req: (id) => ['POST', agent(id) + '/snapshots'], press: () => takeSnapshot() },
        { btn: 'profileBtn', tab: 'ai', req: (id) => ['PATCH', agent(id)], press: () => switchProfile() },
        { btn: 'modelBtn', tab: 'ai', req: (id) => ['POST', agent(id) + '/model'], press: () => switchModel() },
        { btn: 'pathAddBtn', tab: 'knowledge', prep: (id) => type('pathNew', '/srv/made-up/notes-' + id), req: (id) => ['POST', agent(id) + '/data-sources'], press: () => addDataSource() },
        { btn: 'repoAddBtn', tab: 'knowledge', prep: (id) => type('repoUrl', 'git@example.com:made-up/notes-' + id + '.git'), req: (id) => ['POST', agent(id) + '/data-sources'],
          answer: { state: 'STOPPED', dataSources: [] }, press: () => addGitSource() },
        { btn: 'connAttachBtn', tab: 'knowledge', prep: async () => { await until(() => $('connAttachPick').querySelector('option[value="c-made-up"]')); pick('connAttachPick', 'c-made-up'); },
          req: (id) => ['POST', agent(id) + '/connections/attach'], press: () => attachConnection() },
        // One link applied (HB-1582): A's list has Meal Planner, B's Budget Tracker.
        { btn: 'peerApplyBtn', tab: 'sharing', prep: async (id) => { const peer = id === 'a1' ? 'a4' : 'a8'; await until(() => peersLoadedFor === id && $('peerPick').querySelector('option[value="' + peer + '"]')); pick('peerPick', peer); },
          req: (id) => ['PUT', agent(id) + '/peers/' + (id === 'a1' ? 'a4' : 'a8')], press: () => savePeers() },
        // Web chat shared with someone on this Hatchabot (HB-1489).
        { btn: 'tgShareBtn', tab: 'sharing', prep: async (id) => { await until(() => sharePeopleFor?.id === id && !$('tgShareRow').hidden); pick('tgSharePerson', 'acct-robin'); },
          req: (id) => ['POST', agent(id) + '/web-chat/people'], answer: { shared: true }, press: () => shareWebChatWith() },
        { btn: 'envAddBtn', tab: 'advanced', prep: (id) => { type('envName', 'MADE_UP_' + id.toUpperCase()); type('envValue', 'made-up-value'); }, req: (id) => ['POST', agent(id) + '/env'], press: () => addEnvVar() },
        { btn: 'agentSearchTestBtn', tab: 'advanced', req: (id) => ['POST', agent(id) + '/search-test'], press: () => testAgentSearch() },
        // A new task, from an empty form: an edit, or an interval, left by another scenario on the same agent's form is not this one's.
        { btn: 'cronAddBtn', tab: 'schedule', prep: () => { cancelCronEdit(); clearCronForm(); $('cronName').value = 'Made-up task'; $('cronMsg').value = 'Made-up message'; $('cronExpr').value = '0 8 * * *'; },
          req: (id) => ['POST', agent(id) + '/crons'], press: () => addCronJob() },
      ];
      // Held to the page: a row for each button its list names (SHEET_BUTTONS), and the Schedule form's Add, and no other.
      eq('a row for every shared button of the forms, and the Schedule form\'s Add', BUTTONS.map((r) => r.btn).sort(), [...Object.keys(SHEET_BUTTONS), 'cronAddBtn'].sort());
      Object.assign(window.__override, {
        '/v1/connections': { connections: [conn] },
        '/v1/agents/a1/connections': { accounts: [{ email: 'calendar@example.org', auth: 'oauth', services: ['gmail'] }] },
        '/v1/agents/a2/connections': { accounts: [{ email: 'soccer@example.org', auth: 'oauth', services: ['gmail'] }] },
        '/v1/agents/a1/peers': { peers: [], candidates: [{ id: 'a4', name: 'Meal Planner', granted: false }] },
        '/v1/agents/a2/peers': { peers: [], candidates: [{ id: 'a8', name: 'Budget Tracker', granted: false }] },
        '/v1/agents/a1/files/SOUL.md': { content: 'A made-up soul, as saved' },
        '/v1/agents/a2/files/SOUL.md': { content: 'B made-up soul, as saved' },
        ...Object.fromEntries(['a1', 'a2'].map((id) => ['/v1/agents/' + id + '/web-chat/people', { people: [{ userId: 'acct-robin', kind: 'password', label: 'Robin', shared: false }] }])),
      });
      window.__crons = [];
      try {
        const failed = [];
        for (const row of BUTTONS) {
          const { btn } = row, on = () => !$(btn).disabled;
          try {
            window.__confirmAnswer = true;
            window.__answer = row.answer ? Object.fromEntries(['a1', 'a2'].map((id) => [row.req(id).join(' '), Array.from({ length: 4 }, () => ({ body: row.answer }))])) : {};
            sheetRace.shut();
            await open('a1', row.tab);
            await row.prep?.('a1');
            const a = hold(row.req('a1')), forA = row.press();
            await sent(a, btn + ", A's press");
            ok(btn + " is off on A's sheet while A's press is out", !on());
            await open('a2', row.tab);
            ok(btn + " is on in B's sheet, opened while A's press is out: nothing of B's is out", on());
            await row.prep?.('a2');
            const b = hold(row.req('a2')), forB = row.press();
            await sent(b, btn + ", B's press");
            ok(btn + " is off for B's own press", !on());
            await answer(a, forA);
            ok(btn + " stays off once A's answer came: B's own press is still out", !on());
            await answer(b, forB);
            ok(btn + " is on once B's own answer came", on());
            // Back to A's sheet while A's press is out: it waits for A's.
            await open('a1', row.tab);
            await row.prep?.('a1');
            const again = hold(row.req('a1')), forAgain = row.press();
            await sent(again, btn + ", A's second press");
            await open('a2', row.tab);
            await open('a1', row.tab);
            ok(btn + " is off on A's sheet, opened again while A's press is out", !on());
            await answer(again, forAgain);
            ok(btn + " is on once A's answer came, on A's sheet", on());
          } catch (e) { failed.push(e.message); await loose(); }
          window.__promptAnswer = undefined;
        }
        if (failed.length) throw Object.assign(new Error(failed.length + ' of ' + BUTTONS.length + ' buttons: ' + failed[0]), { detail: failed.join('\n') });
        // Every press answered: none is left noted, to keep its button off for its agent.
        eq('no press is left out once every answer came', [...sheetPresses.keys()], []);
      } finally {
        await loose(); window.fetch = real;
        for (const id of ['cronName', 'cronMsg', 'cronExpr', 'editName', 'editDesc']) $(id).value = '';
        $('cronErr').textContent = ''; window.__crons = [];
        await tidy();
      }
    },
  });
