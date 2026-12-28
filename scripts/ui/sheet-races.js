  // HB-0644 (made-up data): the agent sheet's forms belong to one agent at a time. Every save and every read in them,
  // raced: start a request on A, switch to B, then release A. B keeps its controls, drafts and error box.
  // An older read of A's, answered after a newer one, leaves the newer. Each table is held to the page (covered, below), so
  // a new save or read gets raced too.
  const sheetRace = (() => {
    const shut = v2Close;
    const forms = () => V2_SHEET_FORMS.map((id) => $(id)).filter((el) => el && $('v2Pane').contains(el) && !el.hidden);
    // A read under way says so in its forms; settled, none does.
    const BUSY = /Loading…|Loading members…|Checking the agent…|Loading your accounts…|Loading images…/;
    const settled = () => !forms().some((el) => BUSY.test(el.textContent)) && $('editContent')?.value !== 'Loading…' && !$('editImage')?.dataset.loading;
    // Settled, and a moment more for what a read starts once it is answered (the known people after the members).
    const calm = async () => { await until(settled); await sleep(100); await until(settled); };
    // What the sheet shows of its forms: every control's value (and a menu's options), their text, the error box, whether
    // anything is unsaved, and each of the forms' own buttons (a list's rows have none of their own): on or off, and the lock
    // said on it (HB-1484).
    const view = () => ({
      agent: sheetSession?.id, header: $('v2AgentSwitch').value,
      controls: forms().flatMap((f) => [...f.querySelectorAll('input, select, textarea')]).map((el) => [el.id || el.className + ':' + (el.dataset.id || ''),
        el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value, el.tagName === 'SELECT' ? el.textContent : '']),
      text: Object.fromEntries(forms().map((f) => [f.id, f.textContent.replace(/\s+/g, ' ').trim()])),
      err: $('editErr')?.textContent, errHere: $('v2Pane').contains($('editErr')), unsaved: v2SheetUnsaved(),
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
      switchTo(id, tab);
      await until(() => v2AgentId === id && sheetSession?.id === id && (tab === 'overview' || $('v2Pane').contains($('editErr'))) && settled());
      await calm();
    };
    const type = (id, v) => { const el = $(id); el.focus(); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.blur(); };
    const pick = (id, v) => { const el = $(id); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
    // A box typed in, or a tick changed.
    const draft = (id) => { const el = $(id); if (el.type !== 'checkbox') return type(id, 'Made-up draft for B'); el.checked = !el.checked; el.dispatchEvent(new Event('change', { bubbles: true })); };
    const folder = (id, more) => Object.assign({ id, kind: 'folder', hostPath: '/srv/made-up/' + id, mountName: id, access: 'ro' }, more || {});
    const conn = { id: 'c-made-up', kind: 'google', email: 'calendar@example.org', services: ['gmail'], createdAt: '2026-10-01T00:00:00Z', attachedTo: [] };
    // A second AI source, so B's source menu can be changed and not applied: its model button's lock (audit #050, HB-1484).
    const SECOND_SOURCE = { id: 'p-two', name: 'Second source', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-5-5', models: [] };
    // A link applied (HB-1582): A's list as it is then, and A to be rebuilt for it.
    const PEER_LINKED = { candidates: [{ id: 'a4', name: 'Meal Planner', granted: true, allowActions: false, asksBack: false }], needRebuild: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING' }] };
    // tab: where it is pressed (and B is opened); prep: A's forms made ready, what it returns handed to press; req: the request
    // held; answer: what it answers when it works; forB: B's own rows; draft: a box typed in (or a tick changed) on B;
    // btn: the forms' button its press turns off, which is on in B's forms (HB-1484: nothing of B's is out); onB: B's own lock on it, set before A's answer.
    const snapshot = { id: 'snap-a', label: 'Made-up point', reason: 'manual', createdAt: '2026-11-01T00:00:00Z', files: ['SOUL.md'] };
    const SAVES = [
      { fn: 'renameAgent', answer: body => ({ ...v2Find('a1'), ...body }), tab: 'personality', prep: () => type('editName', 'Homework Helper, renamed'), req: ['PATCH', '/v1/agents/a1'], press: () => renameAgent(), draft: 'editName', btn: 'renameBtn' },
      { fn: 'saveDescription', answer: body => ({ ...v2Find('a1'), ...body }), tab: 'personality', prep: () => type('editDesc', 'Made-up description'), req: ['PATCH', '/v1/agents/a1'], press: () => saveDescription(), draft: 'editDesc', btn: 'descBtn' },
      { fn: 'saveEditFile', answer: { saved: true }, tab: 'personality', prep: async () => { await until(() => sheetSession.editLoaded && sheetSession.editLoaded.agentId === 'a1'); type('editContent', 'A made-up soul'); },
        req: ['PUT', '/v1/agents/a1/files/SOUL.md'], press: () => saveEditFile(), draft: 'editContent', btn: 'editSaveBtn' },
      { fn: 'saveSetupFields', answer: body => ({ ...v2Find('a1'), ...body }), tab: 'personality', req: ['PATCH', '/v1/agents/a1'], press: () => saveSetupFields(), draft: 'spv-team', btn: 'paramSaveBtn' },
      { fn: 'saveSetupValues', answer: { applied: true, values: { city: 'Made-up town' } }, tab: 'personality', prep: () => type('spv-city', 'Made-up town'), req: ['PUT', '/v1/agents/a1/params'], sent: { values: { city: 'Made-up town' }, was: { city: 'Rivergate' } }, press: () => saveSetupValues(), draft: 'spv-team' },
      { fn: 'resetSetupValues', answer: { applied: true, values: { city: '' } }, tab: 'personality', req: ['PUT', '/v1/agents/a1/params'], press: () => resetSetupValues(), draft: 'spv-team' },
      // HB-1948: a confirm of A's saved instruction, answered once B's sheet is open, draws nothing in B's look.
      { fn: 'confirmSavedOriginal', tab: 'personality', req: ['POST', '/v1/agents/a1/params/originals'], sent: { confirm: { soul: 'a'.repeat(64) } },
        answer: { originals: [{ name: 'SOUL.md', key: 'soul', text: 'Late Example', sha256: 'a'.repeat(64), state: 'checked' }] },
        press: () => confirmSavedOriginal('soul', 'SOUL.md', 'a'.repeat(64)), draft: 'editContent' },
      { fn: 'takeSnapshot', answer: snapshot, status: 201, tab: 'personality', prep: () => { window.__promptAnswer = 'Made-up point'; }, req: ['POST', '/v1/agents/a1/snapshots'], press: () => takeSnapshot(), draft: 'editContent', btn: 'snapBtn' },
      { fn: 'deleteSnapshot', answer: { deleted: true }, tab: 'personality', req: ['DELETE', '/v1/agents/a1/snapshots/snap-a'], press: () => deleteSnapshot('snap-a', 'Made-up point'), draft: 'editContent' },
      { fn: 'revertSnapshot', tab: 'personality', req: ['POST', '/v1/agents/a1/snapshots/snap-a/restore'], answer: { restored: ['SOUL.md'] },
        press: () => revertSnapshot('snap-a', 'Made-up point'), draft: 'editContent' },
      // B's own source menu changed, not applied: its Use this for a model waits on it (audit #050), whatever A's answer.
      { fn: 'switchModel', tab: 'ai', req: ['POST', '/v1/agents/a1/model'], answer: { live: true, model: 'claude-opus-5-5' }, press: () => switchModel(), btn: 'modelBtn', onB: () => pick('editProfile', SECOND_SOURCE.id) },
      { fn: 'switchModel', as: 'waiting for its image', tab: 'ai', req: ['POST', '/v1/agents/a1/model'],
        answer: { rebuild: true, rebuildReason: 'Its current container cannot apply this model. Rebuild to use it on the checked image.' },
        press: () => switchModel(), btn: 'modelBtn' },
      { fn: 'switchProfile', answer: body => ({ ...v2Find('a1'), ...body }), tab: 'ai', req: ['PATCH', '/v1/agents/a1'], press: () => switchProfile(), btn: 'profileBtn' },
      { fn: 'assignClass', answer: { classId: null, rebuild: false }, tab: 'ai', prep: async () => { openV2Agent('a1', 'overview'); await until(() => v2Tab === 'overview' && $('v2Pane').querySelector('#editClass')); },
        req: ['POST', '/v1/agents/a1/class'], press: () => assignClass() },
      { fn: 'addDataSource', tab: 'knowledge', prep: () => type('pathNew', '/srv/made-up/a-notes'), req: ['POST', '/v1/agents/a1/data-sources'], answer: { dataSources: [folder('a-notes')] },
        press: () => addDataSource(), forB: () => renderDataList([folder('b-notes')]), draft: 'pathNew', btn: 'pathAddBtn' },
      { fn: 'setDataAccess', tab: 'knowledge', prep: () => renderDataList([folder('a-notes')]), req: ['PATCH', '/v1/agents/a1/data-sources/a-notes'], answer: { dataSources: [folder('a-notes')] },
        press: () => setDataAccess('a-notes', 'ro'), forB: () => renderDataList([folder('b-notes')]), draft: 'pathNew' },
      { fn: 'removeDataSource', tab: 'knowledge', prep: () => renderDataList([folder('a-notes')]), req: ['DELETE', '/v1/agents/a1/data-sources/a-notes'], answer: { dataSources: [] },
        press: () => removeDataSource('a-notes'), forB: () => renderDataList([folder('b-notes')]), draft: 'pathNew' },
      // HB-0584's own: a legacy folder, whose removal sends the agent's remaining legacy folders.
      { fn: 'removeDataSource', as: 'legacy', tab: 'knowledge', prep: () => renderDataList([folder('old', { legacy: true }), folder('kept', { legacy: true })]), req: ['PATCH', '/v1/agents/a1'],
        answer: { dataSources: [folder('kept', { legacy: true })] }, sent: { removeSharedPath: '/srv/made-up/old' }, press: () => removeDataSource('old'), forB: () => renderDataList([folder('b-old', { legacy: true })]), draft: 'pathNew' },
      { fn: 'checkDataSource', tab: 'knowledge', prep: () => { renderDataList([folder('a-notes')]); return $('dataList').querySelector('[data-ds="a-notes"] button[data-on-click="checkDataSource"]'); },
        req: ['POST', '/v1/agents/a1/data-sources/a-notes/check'], answer: { ok: true, message: 'The folder is there and readable.' }, press: (btn) => checkDataSource('a-notes', btn), forB: () => renderDataList([folder('a-notes')]) },
      // HB-1999: a folder its imported copy asked for, added from its row of the list.
      { fn: 'addAskedFolder', tab: 'knowledge', prep: () => { renderDataList([], [{ path: '/srv/made-up/a-notes', access: 'rw' }]); return $('dataList').querySelector('[data-asked="0"] button'); },
        req: ['POST', '/v1/agents/a1/data-sources'], answer: { dataSources: [folder('a-notes')] }, sent: { kind: 'folder', access: 'ro', path: '/srv/made-up/a-notes' },
        press: (btn) => addAskedFolder(0, 'ro', btn), forB: () => renderDataList([folder('b-notes')], [{ path: '/srv/made-up/b-notes', access: 'ro' }]), draft: 'pathNew' },
      { fn: 'addGitSource', tab: 'knowledge', prep: () => type('repoUrl', 'git@example.com:made-up/notes.git'), req: ['POST', '/v1/agents/a1/data-sources'],
        answer: { state: 'RUNNING', dataSources: [{ id: 'r-notes', kind: 'git', repoUrl: 'git@example.com:made-up/notes.git', mountName: 'notes', access: 'ro', pubKey: 'made-up-public-key' }] },
        press: () => addGitSource(), draft: 'repoUrl', btn: 'repoAddBtn' },
      { fn: 'attachConnection', tab: 'knowledge', prep: async () => { await until(() => $('connAttachPick').querySelector('option[value="c-made-up"]')); pick('connAttachPick', 'c-made-up'); },
        req: ['POST', '/v1/agents/a1/connections/attach'], answer: { live: true }, press: () => attachConnection(), draft: 'connNoSend', btn: 'connAttachBtn' },
      { fn: 'disconnectAccount', answer: { removed: true, detached: true }, tab: 'knowledge', req: ['DELETE', '/v1/agents/a1/connections/calendar%40example.org'], press: () => disconnectAccount('calendar@example.org'), draft: 'connNoSend' },
      // A Gmail test answered after another agent's forms were drawn: its line went with A's list, so it is said with A's
      // name, as the folder and search tests (HB-1486; it said nothing).
      { fn: 'testAgentGmail', tab: 'knowledge', prep: () => $('connList').querySelector('button[data-on-click="testAgentGmail"]'), req: ['POST', '/v1/agents/a1/connections/calendar%40example.org/test'],
        answer: { ok: true, detail: 'Inbox reachable.' }, press: (btn) => testAgentGmail(btn, 'calendar@example.org', 0) },
      // A link applied after another agent's list was read: said with A's name, and A's rebuild offered and (confirmed) sent
      // (HB-1486; it said nothing, and offered no rebuild). sheetPeerSaveLateOffersItsRebuild has the rest; one link (HB-1582).
      { fn: 'savePeers', tab: 'sharing', prep: async () => { await until(() => sheetSession.peersLoadedFor === 'a1' && $('peerPick').querySelector('option[value="a4"]')); pick('peerPick', 'a4'); },
        req: ['PUT', '/v1/agents/a1/peers/a4'], sent: { allowActions: false, asksBack: false }, answer: PEER_LINKED, press: () => savePeers(), btn: 'peerApplyBtn' },
      { fn: 'removePeer', tab: 'sharing', prep: () => until(() => sheetSession.peersLoadedFor === 'a1'), req: ['DELETE', '/v1/agents/a1/peers/a4'], answer: { candidates: [{ id: 'a4', name: 'Meal Planner', granted: false }], needRebuild: [] },
        press: () => removePeer('a4', 'Meal Planner') },
      { fn: 'setWebChat', answer: { userId: 'u-made-up', webChat: false }, tab: 'sharing', req: ['PUT', '/v1/agents/a1/members/u-made-up/web-chat'], press: () => setWebChat('a1', 'u-made-up', 'Sam Example', false) },
      // A member's Remove (HB-1487): said with A's name (HB-1486; it had none).
      { fn: 'kick', answer: { revoked: true }, tab: 'sharing', req: ['DELETE', '/v1/agents/a1/members/u-made-up'], press: () => kick('a1', 'u-made-up', 'Sam Example') },
      { fn: 'addKnownPerson', answer: { added: true, name: 'Sam Example' }, tab: 'sharing', req: ['POST', '/v1/agents/a1/members/known'], press: () => addKnownPerson('a1', 'u-known', 'Sam Example') },
      // A share, or a door opened again, answered after another agent's sheet opened: said with A's name (HB-1486; it said
      // nothing, its sharing read no longer current).
      { fn: 'shareWebChatWith', answer: { userId: 'u-share', webChat: true, name: 'Jordan Example' }, status: 201, tab: 'sharing', prep: async () => { await until(() => sheetSession.sharePeopleFor?.id === 'a1' && !$('tgShareRow').hidden); $('tgSharePerson').value = 'u-share'; },
        req: ['POST', '/v1/agents/a1/web-chat/people'], sent: { userId: 'u-share' }, press: () => shareWebChatWith() },
      // A refusal of the submitted door request still tells the same account which agent it was for.
      { fn: 'reopenDoor', tab: 'sharing', namesLateRefusal: true, prep: () => { window.__promptAnswer = ''; }, req: ['POST', '/v1/agents/a1/members/u-made-up/reopen'], answer: { minutes: 30 }, press: () => reopenDoor('a1', 'u-made-up', 'Sam Example') },
      { fn: 'addEnvVar', tab: 'advanced', prep: () => { type('envName', 'MADE_UP_A'); type('envValue', 'made-up-value'); }, req: ['POST', '/v1/agents/a1/env'], answer: { envVars: [{ id: 'env-a', name: 'MADE_UP_A' }] },
        press: () => addEnvVar(), forB: () => renderEnvList([{ id: 'env-b', name: 'MADE_UP_B' }]), draft: 'envName', btn: 'envAddBtn' },
      { fn: 'removeEnvVar', tab: 'advanced', prep: () => renderEnvList([{ id: 'env-a', name: 'MADE_UP_A' }]), req: ['DELETE', '/v1/agents/a1/env/env-a'], answer: { envVars: [] },
        press: () => removeEnvVar('env-a', 'MADE_UP_A'), forB: () => renderEnvList([{ id: 'env-b', name: 'MADE_UP_B' }]), draft: 'envName' },
      { fn: 'testAgentSearch', tab: 'advanced', req: ['POST', '/v1/agents/a1/search-test'], answer: { ok: true, detail: 'Search works: DuckDuckGo answered.' }, press: () => testAgentSearch(), draft: 'envName', btn: 'agentSearchTestBtn' },
      { fn: 'saveEmbedMode', answer: body => ({ ...v2Find('a1'), ...body }), tab: 'advanced', prep: () => pick('editEmbedMode', 'shared'), req: ['PATCH', '/v1/agents/a1'], press: () => saveEmbedMode(), draft: 'envName' },
      { fn: 'saveMemoryCap', tab: 'advanced', prep: () => pick('editMemoryCap', '2g'), req: ['PATCH', '/v1/agents/a1'],
        // The container stopped between the page's read and the save. Its record has the new limit.
        answer: () => ({ ...v2Find('a1'), state: 'STOPPED', memoryCap: '2g' }), press: () => saveMemoryCap(), draft: 'envName' },
      { fn: 'saveSwapAllowance', answer: body => ({ ...v2Find('a1'), ...body }), tab: 'advanced', prep: () => pick('editSwapAllowance', 'off'), req: ['PATCH', '/v1/agents/a1'], press: () => saveSwapAllowance(), draft: 'envName' },
      { fn: 'saveImagePin', answer: body => ({ ...v2Find('a1'), ...body }), tab: 'advanced', prep: () => until(() => $('editImage').dataset.agent === 'a1'), req: ['PATCH', '/v1/agents/a1'], press: () => saveImagePin(), draft: 'envName' },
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
      // HB-1948: Saved instructions, asked by its button.
      { fn: 'lookAtSavedOriginals', tab: 'personality', key: 'GET /v1/agents/a1/params/originals',
        late: { originals: [{ name: 'SOUL.md', key: 'soul', text: 'Late Example', sha256: 'a'.repeat(64), state: 'not-checked' }] },
        press: () => lookAtSavedOriginals(), again: () => lookAtSavedOriginals() },
      { fn: 'populateImagePicker', tab: 'advanced', key: 'GET /v1/runtime/images', late: { default: 'hatchabot/runtime:2026.9.8', tags: [{ tag: 'hatchabot/runtime:late-example', exists: true, relation: 'newer' }] },
        lateText: 'late-example', again: () => populateImagePicker('') },
    ];
    // Each table is held to the page (sheetStarters, scripts/sheet-state.mjs, worked out from its scripts): a function that
    // starts a save (sheetSave, forAgent) or a read (sheetRead) in the forms has a row, and so does each async one (or plain one
    // that hands a callback to then, a timer…) that touches them another way, or it is named here with why it has none; and no
    // row is for a function that does neither.
    const NOT_RACED = {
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
      shut(); $('toastBox').textContent = '';
      await refresh(false);
    };
    const agent = (id) => '/v1/agents/' + id;
    // btn: the button; tab: where it is; prep: the agent's forms made ready for its press; req: its request; answer: what that answers (else the stub's).
    const changedAgent = (id, body) => ({ ...v2Find(id), ...body });
    const BUTTONS = [
      { btn: 'renameBtn', answer: changedAgent, tab: 'personality', prep: (id) => type('editName', 'Made-up name ' + id), req: (id) => ['PATCH', agent(id)], press: () => renameAgent() },
      { btn: 'descBtn', answer: changedAgent, tab: 'personality', prep: (id) => type('editDesc', 'Made-up description ' + id), req: (id) => ['PATCH', agent(id)], press: () => saveDescription() },
      { btn: 'paramSaveBtn', answer: changedAgent, tab: 'personality', req: (id) => ['PATCH', agent(id)], press: () => saveSetupFields() },
      { btn: 'editSaveBtn', answer: () => ({ saved: true }), tab: 'personality', prep: async (id) => { await until(() => sheetSession.editLoaded && sheetSession.editLoaded.agentId === id); type('editContent', 'A made-up soul for ' + id); },
        req: (id) => ['PUT', agent(id) + '/files/SOUL.md'], press: () => saveEditFile() },
      { btn: 'snapBtn', answer: id => ({ id: 'snap-' + id, label: 'Made-up point', reason: 'manual', createdAt: '2026-11-01T00:00:00Z', files: ['SOUL.md'] }), status: 201, tab: 'personality', prep: () => { window.__promptAnswer = 'Made-up point'; }, req: (id) => ['POST', agent(id) + '/snapshots'], press: () => takeSnapshot() },
      { btn: 'profileBtn', answer: changedAgent, after: rebuildReply, tab: 'ai', req: (id) => ['PATCH', agent(id)], press: () => switchProfile() },
      { btn: 'modelBtn', answer: (_id, body) => ({ model: body.model, live: true, staged: false, failed: false, rebuild: false, classDetached: false }), tab: 'ai', req: (id) => ['POST', agent(id) + '/model'], press: () => switchModel() },
      { btn: 'pathAddBtn', answer: (id, body) => ({ ...v2Find(id), dataSources: [{ id: 'notes', kind: 'folder', hostPath: body.path, mountName: 'notes', access: body.access }] }), tab: 'knowledge', prep: (id) => type('pathNew', '/srv/made-up/notes-' + id), req: (id) => ['POST', agent(id) + '/data-sources'], press: () => addDataSource() },
      { btn: 'repoAddBtn', answer: (id, body) => ({ ...v2Find(id), dataSources: [{ id: 'repo', kind: 'git', repoUrl: body.repoUrl, mountName: 'notes', access: body.access, pubKey: 'made-up-public-key' }] }), tab: 'knowledge', prep: (id) => type('repoUrl', 'git@example.com:made-up/notes-' + id + '.git'), req: (id) => ['POST', agent(id) + '/data-sources'],
        press: () => addGitSource() },
      { btn: 'connAttachBtn', answer: () => ({ attached: true, live: true }), tab: 'knowledge', prep: async () => { await until(() => $('connAttachPick').querySelector('option[value="c-made-up"]')); pick('connAttachPick', 'c-made-up'); },
        req: (id) => ['POST', agent(id) + '/connections/attach'], press: () => attachConnection() },
      // One link applied (HB-1582): A's list has Meal Planner, B's Budget Tracker.
      { btn: 'peerApplyBtn', answer: id => {
        const peer = v2Find(id === 'a1' ? 'a4' : 'a8');
        const linked = { id: peer.id, name: peer.name, granted: true, allowActions: false, asksBack: false, asksBackActs: false, asleep: false, stopped: false, failed: false };
        return { peers: [linked], candidates: [linked], needRebuild: [] };
      }, tab: 'sharing', prep: async (id) => { const peer = id === 'a1' ? 'a4' : 'a8'; await until(() => sheetSession.peersLoadedFor === id && $('peerPick').querySelector('option[value="' + peer + '"]')); pick('peerPick', peer); },
        req: (id) => ['PUT', agent(id) + '/peers/' + (id === 'a1' ? 'a4' : 'a8')], press: () => savePeers() },
      // Web chat shared with someone on this Hatchabot (HB-1489).
      { btn: 'tgShareBtn', answer: (_id, body) => ({ userId: body.userId, webChat: true, name: 'Robin' }), status: 201, tab: 'sharing', prep: async (id) => { await until(() => sheetSession.sharePeopleFor?.id === id && !$('tgShareRow').hidden); pick('tgSharePerson', 'acct-robin'); },
        req: (id) => ['POST', agent(id) + '/web-chat/people'], press: () => shareWebChatWith() },
      { btn: 'envAddBtn', answer: (id, body) => ({ ...v2Find(id), envVars: [{ id: 'env-' + id, name: body.name }] }), tab: 'advanced', prep: (id) => { type('envName', 'MADE_UP_' + id.toUpperCase()); type('envValue', 'made-up-value'); }, req: (id) => ['POST', agent(id) + '/env'], press: () => addEnvVar() },
      { btn: 'agentSearchTestBtn', answer: () => ({ ok: true, detail: 'Search works: DuckDuckGo answered.' }), tab: 'advanced', req: (id) => ['POST', agent(id) + '/search-test'], press: () => testAgentSearch() },
    ];
    const scriptButton = (row, id) => {
      scenarioReply(row.req(id).join(' '), body => row.answer(id, body), row.status);
      row.after?.(id);
    };
    return { BUTTONS, scriptButton, shut, settled, calm, view, same, opened, type, pick, draft, tidy, SAVES, READS, conn, covered, SECOND_SOURCE };
  })();
  Object.assign(T, {
    sheetDraftsWaitForTheirSource: async () => {
      const original = window.__reply, file = '/v1/agents/a1/files/';
      const candidates = [{ id: 'a2', name: 'Soccer Schedule', granted: true, allowActions: false, asksBack: true }];
      const soul = heldReply(), started = heldReply(), anotherSoul = heldReply();
      try {
        window.__override[file + 'SOUL.md'] = { content: 'original soul' };
        window.__override[file + 'MEMORY.md'] = { content: 'memory text' };
        openV2Agent('a1', 'personality'); await loadEditFile();
        $('editContent').value = 'an unsaved soul';
        openV2Agent('a1', 'ai');
        window.__intercept('GET ' + file + 'SOUL.md', () => { started.resolve(); return soul.promise; });
        openV2Agent('a1', 'personality'); await started.promise;
        window.__confirmAnswer = false;
        const questions = window.__confirms.length;
        $('editFile').value = 'MEMORY.md'; await pickEditFile();
        eq('declining keeps the pending file selected', [$('editFile').value, window.__confirms.slice(questions)], [
          'SOUL.md', ['Your changes to SOUL.md are not saved. Open MEMORY.md and lose them?'],
        ]);
        window.__reply = original;
        const prior = trackedAnswer(JSON.stringify({ content: 'original soul' }));
        soul.resolve(prior); await prior.handled();
        eq('the original unsaved text returns', $('editContent').value, 'an unsaved soul');
        openV2Agent('a1', 'ai');
        const nextRead = heldReply();
        window.__intercept('GET ' + file + 'SOUL.md', () => { nextRead.resolve(); return anotherSoul.promise; });
        openV2Agent('a1', 'personality'); await nextRead.promise;
        window.__confirmAnswer = true;
        $('editFile').value = 'MEMORY.md'; await pickEditFile();
        window.__reply = original;
        const lateSoul = trackedAnswer(JSON.stringify({ content: 'old soul' }));
        anotherSoul.resolve(lateSoul); await lateSoul.handled();
        eq('only the selected file reaches the editor', [$('editContent').value, sheetSession.editLoaded.file], ['memory text', 'MEMORY.md']);
        scenarioReply('PUT ' + file + 'MEMORY.md', { saved: true });
        await saveEditFile();
        eq('Save sends the selected file’s text', calls('PUT', file + 'MEMORY.md').map(c => c.body.content), ['memory text']);

        window.__override['/v1/agents/a1/peers'] = { candidates };
        openV2Agent('a1', 'sharing'); await loadPeers();
        $('peerPick').value = 'a2'; pickPeer(); $('peerActs').checked = true;
        openV2Agent('a1', 'ai'); openV2Agent('a1', 'sharing');
        await until(() => sheetSession.peersLoadedFor === 'a1');
        eq('the selected peer, its saved permission and its edited permission return together',
          [$('peerPick').value, $('peerAsksBack').checked, $('peerActs').checked], ['a2', true, true]);
        scenarioReply('PUT /v1/agents/a1/peers/a2', { candidates, needRebuild: [] });
        await savePeers();
        eq('Apply sends both displayed permissions', calls('PUT', '/v1/agents/a1/peers/a2').map(c => c.body), [{ allowActions: true, asksBack: true }]);
      } finally {
        window.__confirmAnswer = true; soul.resolve(new Response('{}')); anotherSoul.resolve(new Response('{}'));
        window.__reply = original; await sheetRace.tidy();
      }
    },
    sheetRereadsStayWithTheirOpening: async () => {
      const id = 'a2', chans = '/v1/agents/a2/channels', originalRefresh = refresh;
      const discordRoom = () => { $('chanRoom-discord').value = 'first'; return chanSaveRooms(id, 'discord', byText('#v2Chans button', 'Save')); };
      const cases = [
        ['room save', 'channels', 'PATCH', chans + '/discord', discordRoom, 'chanRoom-discord', 'second'],
        ['bot swap', 'channels', 'POST', chans + '/discord/swap', () => chanSwap(id, 'discord'), 'chanRoom-discord', 'second'],
        ['rich messages', 'messaging', 'PATCH', '/v1/agents/' + id, () => chanRichMessages(id, true, $('chanRich-telegram')), 'chanRoomMode-telegram', 'members'],
      ];
      window.__override[chans] = { channels: ['discord', 'telegram'].map(kind => ({ kind, rooms: { mode: 'room', roomId: 'original' } })), spare: { discord: 1 }, imageSupports: ['discord'] };
      for (const [label, tab, method, path, submit, field, draft] of cases) {
        const start = heldReply(), finish = heldReply();
        try {
          scenarioReply(method + ' ' + path, { atNextStart: true });
          openV2Agent(id, tab); await until(() => $(field));
          const writes = calls(method, path).length;
          refresh = () => { start.resolve(); return finish.promise; };
          const saving = submit();
          await Promise.race([start.promise, saving.then(() => { throw new Error(label + ' finished before refresh'); })]);
          v2Close(); openV2Agent(id, tab); await until(() => $(field));
          $(field).value = draft; $(field).focus();
          const reads = calls('GET', chans).length;
          finish.resolve(); await saving;
          eq(label + ' leaves the reopened draft, focus and read count',
            [$(field).value, document.activeElement === $(field), calls('GET', chans).length, calls(method, path).length - writes], [draft, true, reads, 1]);
        } finally { finish.resolve(); refresh = originalRefresh; v2Close(); }
      }
      delete window.__override[chans];

      const app = '/v1/agents/a1/app', timer = window.setTimeout;
      let reread;
      try {
        window.__override[app] = { canChange: true, pending: { requestId: 'waiting-one', error: 'A made-up error.' } };
        scenarioReply('POST ' + app + '/pending', { ok: true });
        v2AppCache = null; openV2Agent('a1', 'overview');
        const retry = await until(() => byText('#v2AppRow button', 'Try again'));
        window.setTimeout = (fn, ms, ...args) => {
          if (ms === 1500) { reread = fn; return 0; }
          return timer.call(window, fn, ms, ...args);
        };
        retry.click();
        await until(() => typeof reread === 'function');
        eq('Try again submits the request displayed by its button', calls('POST', app + '/pending').at(-1).body, { requestId: 'waiting-one' });
        window.setTimeout = timer;
        ok('Try again scheduled its reread', typeof reread === 'function');
        v2Close(); openV2Agent('a1', 'overview');
        v2AppAskValues('a1', [{ key: 'fresh', type: 'text' }]);
        $('v2AppV_fresh').value = 'current'; $('v2AppV_fresh').focus();
        const reads = calls('GET', app).length;
        reread();
        eq('even a timer already queued cannot fetch or replace the new form',
          [calls('GET', app).length, $('v2AppV_fresh')?.value, document.activeElement === $('v2AppV_fresh')], [reads, 'current', true]);
      } finally { window.setTimeout = timer; delete window.__override[app]; v2AppCache = null; v2Close(); }
    },
    sheetReopenedSaveResults: async () => {
      const original = window.__reply, list = await (await fetch('/v1/agents')).json();
      const app = '/v1/agents/a1/app', update = app + '/update', env = '/v1/agents/a1/env', assign = '/v1/agents/a1/class';
      const hold = (key) => {
        const start = heldReply(), response = heldReply();
        window.__intercept(key, () => { start.resolve(); return response.promise; });
        return { started: start.promise, answer(body, status = 200) { response.resolve(new Response(JSON.stringify(body), { status })); } };
      };
      const needs = key => ({ error: 'A value is required.', needs: [{ key, type: 'text' }], unchanged: true });
      const modelList = model => list.map(a => a.id === 'a1' ? { ...a, modelOverride: model,
        profileModels: ['first-model', 'class-model', 'draft-model'], profileDefaultModel: 'first-model' } : a);
      let h;
      try {
        v2Close(); openV2Agent('a1', 'advanced');
        $('envName').value = 'FIRST'; $('envValue').value = 'first value';
        h = hold('POST ' + env);
        const adding = addEnvVar(); await h.started;
        v2Close(); openV2Agent('a1', 'advanced');
        for (let el = $('envValue'); el; el = el.parentElement) if (el.tagName === 'DETAILS') el.open = true;
        $('envName').value = 'SECOND'; $('envValue').value = 'second value'; $('envValue').focus();
        h.answer({ envVars: [{ id: 'first', name: 'FIRST' }] }); await adding;
        window.__override['/v1/agents'] = list.map(a => a.id === 'a1' ? { ...a, envVars: [{ id: 'first', name: 'FIRST' }] } : a);
        await refresh(false);
        eq('the reopened list offers the saved variable for removal', [...$('envList').querySelectorAll('[data-on-click="removeEnvVar"]')].map(b => JSON.parse(b.dataset.onClickArgs)), [['first', 'FIRST']]);
        eq('the successful save leaves the next opening’s draft and focus', [$('envName').value, $('envValue').value, document.activeElement === $('envValue'), calls('POST', env).length],
          ['SECOND', 'second value', true, 1]);

        window.__reply = original;
        window.__override[app] = { app: { name: 'Example app', sha: 'abc123', source: 'made-up', tasks: [], installedAt: new Date().toISOString() }, canChange: true };
        v2AppCache = null; v2Close(); openV2Agent('a1', 'overview');
        await until(() => $('v2AppUpdateBtn'));
        h = hold('POST ' + update);
        const updating = v2AppUpdate('a1', $('v2AppUpdateBtn')); await h.started;
        window.__reply = original;
        v2Close(); openV2Agent('a1', 'overview');
        window.__answer['POST ' + update] = [{ status: 400, body: needs('current') }];
        await v2AppUpdate('a1', $('v2AppUpdateBtn'));
        $('v2AppV_current').value = 'new opening'; $('v2AppV_current').focus();
        h.answer(needs('earlier'), 400); await updating;
        eq('the old needs reply leaves the current update form', [$('v2AppV_current')?.value, document.activeElement === $('v2AppV_current'), !!$('v2AppV_earlier'), calls('POST', update).length],
          ['new opening', true, false, 2]);

        for (const edited of [false, true]) {
          v2Close();
          window.__override['/v1/agents'] = modelList('first-model');
          window.__override['/v1/agent-classes'] = { classes: [{ id: 'example-class', name: 'Example class', model: 'class-model' }] };
          await refresh(false); openV2Agent('a1', 'overview');
          await until(() => $('editClass').querySelector('option[value="example-class"]'));
          $('editClass').value = 'example-class';
          const before = calls('POST', assign).length;
          h = hold('POST ' + assign);
          const setting = assignClass(); await h.started;
          if (!edited) v2Close();
          openV2Agent('a1', 'ai');
          eq('the old record is still displayed', $('editModel').value, 'first-model');
          if (edited) $('editModel').value = 'draft-model';
          $('editModel').focus();
          window.__override['/v1/agents'] = modelList('class-model');
          h.answer({ classId: 'example-class' }); await setting;
          eq('the refreshed record updates only the untouched model', [$('editModel').value, document.activeElement === $('editModel'), calls('POST', assign).length - before, calls('POST', '/v1/agents/a1/model').length],
            [edited ? 'draft-model' : 'class-model', true, 1, 0]);
          window.__reply = original;
        }
      } finally {
        h?.answer({}); window.__reply = original; v2AppCache = null; delete window.__override['/v1/agent-classes'];
        await sheetRace.tidy();
      }
    },
    paneRequestsEndWithTheirOpening: async () => {
      const agent = '/v1/agents/a1', get = path => 'GET ' + path;
      const budget = () => $('v2BudgetRow').querySelector('[data-on-click="saveBudget"]');
      const channelRead = [get(agent + '/channels'), () => v2LoadChans('a1')];
      const channelSave = ['POST ' + agent + '/allow-knocks', () => chanAllowKnocks('a1', true)];
      const panes = [
        ['overview', [get('/v1/agent-classes'), () => renderClassPicker(v2Find('a1'))],
          ['PATCH ' + agent, () => v2SetGroup('a1', 'Made up')]],
        ['personality', [get(agent + '/files/SOUL.md'), loadEditFile], ['PATCH ' + agent, saveDescription]],
        // AI's menus read the agent and source records synchronously. There is no pane GET to hold.
        ['ai', null, ['POST ' + agent + '/model', switchModel]],
        ['knowledge', [get(agent + '/connections'), renderConnections], ['POST ' + agent + '/data-sources', () => {
          $('pathNew').value = '/srv/made-up/notes'; return addDataSource();
        }]],
        ['files', [get(agent + '/fs'), () => v2LoadFiles('a1', '')],
          ['PUT ' + agent + '/fs/file', () => v2UploadFiles('a1', '', [new File(['notes'], 'notes.txt')])]],
        ['messaging', channelRead, channelSave], ['channels', channelRead, channelSave], ['slack', channelRead, channelSave],
        ['sharing', [get(agent + '/peers'), loadPeers],
          ['DELETE ' + agent + '/members/u-made-up', () => kick('a1', 'u-made-up', 'Sam Example')]],
        ['schedule', [get(agent + '/crons'), () => loadCrons(scheduleSession)], ['PATCH ' + agent, () => saveCronTriggers(true)]],
        ['usage', [get('/v1/budgets'), () => v2LoadBudgetRow('a1')], ['PUT ' + agent + '/budget', () => {
          budget().parentElement.querySelector('input').value = '20'; return saveBudget('a1', budget());
        }]],
        ['advanced', [get('/v1/runtime/images'), () => populateImagePicker('')], ['PATCH ' + agent, () => v2SetFilesCap('a1', '10')]],
      ];
      const real = window.__reply;
      let release;
      try {
        for (const id of ['a1', 'a2']) scenarioReply('GET /v1/agents/' + id + '/fs', { path: '', entries: [], canUpload: true });
        window.__override['/v1/budgets'] = { agents: ['a1', 'a2'].map(id => ({ id, suggested: 10, spent: 0, lastMonth: 0, monthlyNow: 0, billing: 'api' })), month: '2026-11' };
        for (const [tab, read, save] of panes) for (const op of [read, save].filter(Boolean)) {
          for (const leave of ['switch', 'close']) {
            v2Close(); openV2Agent('a1', tab);
            if (tab === 'usage') await until(budget);
            const owner = sheetSession, before = owner.root;
            let start;
            const started = new Promise(resolve => { start = resolve; });
            const held = window.__heldReply(resolve => { release = resolve; });
            window.__intercept(op[0], async (_input, init) => {
              start(init.signal); await held;
              return new Response(JSON.stringify({ error: 'Refusal from the old opening' }), { status: 409 });
            });
            const done = op[1]();
            const label = tab + ', ' + op[0] + ', ' + leave;
            const signal = await Promise.race([started, Promise.resolve(done).then(() => { throw new Error(label + ': request did not start'); })]);
            window.__reply = real;
            if (leave === 'switch') switchTo('a2', tab); else v2Close();
            ok(label + ': request cancelled and controls removed', signal?.aborted && !before.isConnected);
            const next = $('v2Pane'), draft = next.querySelector('#editDesc, #envName, #pathNew, #editBotToken, #cronName');
            if (draft) draft.value = 'Only on the second agent';
            const oldText = before.textContent;
            $('toastBox').textContent = '';
            release(); await done;
            eq(label + ': the old root receives no reply', before.textContent, oldText);
            eq(label + ': the current opening keeps its own controls', [$('v2Pane') === next, sheetSession?.id, draft?.value],
              [true, leave === 'switch' ? 'a2' : undefined, draft ? 'Only on the second agent' : undefined]);
            ok(label + ': refusal stays out of the current view', !next.textContent.includes('Refusal from the old opening') && !$('toastBox').textContent.includes('Refusal from the old opening'));
          }
        }
      } finally { release?.(); window.__reply = real; delete window.__override['/v1/budgets']; v2Close(); }
    },
    sheetSavesStayWithTheirAgent: async () => {
      const { calm, view, same, opened, draft, tidy, SAVES, conn, covered, SECOND_SOURCE } = sheetRace;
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
        const toasts = [];
        const observer = new MutationObserver(records => {
          for (const record of records) for (const node of record.addedNodes) toasts.push(node.textContent);
        });
        for (const row of SAVES) for (const outcome of ['answered', 'refused']) {
          const what = row.fn + (row.as ? ' (' + row.as + ')' : '') + ', ' + outcome;
          try {
            window.__routes = {};
            sheetRace.shut();
            await opened('a1', row.tab);
            const arg = await (row.prep ? row.prep() : undefined);
            window.__confirmAnswer = true; window.__answer = {};
            const [method, path] = row.req;
            h.once(path, method);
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
            toasts.length = 0;
            observer.observe($('toastBox'), { childList: true });
            if (outcome === 'refused') window.__answer = { [method + ' ' + path]: [{ status: 500, body: { error: 'Made-up refusal' } }] };
            else {
              scenarioReply(method + ' ' + path, row.answer, row.status);
              if (['switchProfile', 'savePeers', 'saveImagePin'].includes(row.fn)) rebuildReply('a1');
            }
            await h.free(); await saving;
            await calm();
            same(what + ": B's forms, lists and error box are B's", view(), before);
            const expectedToasts = row.namesLateRefusal && outcome === 'refused' ? [v2Find('a1').name + ': Made-up refusal'] : [];
            eq(what + ': messages after leaving A', toasts, expectedToasts);
            const sent = window.__calls.slice(mark).filter((c) => c.method !== 'GET');
            ok(what + ': sent for A, nothing for B: ' + JSON.stringify(sent.map((c) => c.method + ' ' + c.path)),
              sent.some((c) => c.method === method && c.path === path) && !sent.some((c) => /\/agents\/a2(\/|$)/.test(c.path)));
            if (row.sent) eq(what + ': what was sent', sent.find((c) => c.method === method && c.path === path).body, row.sent);
          } catch (e) { failed.push(e.message); await h.free(); }
          finally { observer.disconnect(); }
          window.__promptAnswer = undefined;
        }
        if (failed.length) throw Object.assign(new Error(failed.length + ' of ' + SAVES.length * 2 + ' races: ' + failed[0]), { detail: failed.join('\n') });
      } finally {
        await h.free(); if (profiles.includes(SECOND_SOURCE)) profiles.splice(profiles.indexOf(SECOND_SOURCE), 1);
        await tidy();
      }
    },
    sheetReadsStayWithTheirAgent: async () => {
      const { calm, view, same, opened, tidy, READS, covered } = sheetRace;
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
        '/v1/agents/a1/params/originals': { originals: [{ name: 'SOUL.md', key: 'soul', text: 'A made-up soul, as saved', sha256: 'a'.repeat(64), state: 'checked' }] },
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
              h.once(row.key.slice(row.key.indexOf(' ') + 1));
              if (row.press) { await opened('a1', row.tab); void row.press(); } else openV2Agent('a1', row.tab);
              await until(() => h.held.length === 1);
              await opened('a2', row.tab);
            } else {
              // Asked twice on A's forms: the first held, the second answered.
              await opened('a1', row.tab);
              h.once(row.key.slice(row.key.indexOf(' ') + 1));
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
      // is out: off, for A's; A's answer gives it back.
      const { opened, calm, BUTTONS, scriptButton, tidy, conn } = sheetRace;
      const real = window.__reply, gates = [];
      // Each request held is the next one with its method and path (each names its agent), until it is let go.
      const hold = ([method, path]) => {
        const g = { free: null };
        gates.push(g);
        window.__intercept(method + ' ' + path, (input, init) => {
          if (g.free || !gates.includes(g)) return real(input, init);
          return window.__heldReply(resolve => {
            g.free = () => { gates.splice(gates.indexOf(g), 1); resolve(real(input, init)); };
          });
        });
        return g;
      };
      const sent = (g, what) => until(() => g.free).catch(() => { throw new Error(what + ': its request was not sent'); });
      const answer = async (g, pressing) => { g.free(); await pressing; await calm(); };
      const loose = async () => { for (const g of [...gates]) { if (g.free) g.free(); else gates.splice(gates.indexOf(g), 1); } await sleep(150); };
      eq('each held button and each control-specific lock is raced',
        [...new Set([...sheetRace.SAVES.map(row => row.btn).filter(Boolean), ...Object.keys(SHEET_BUTTONS)])].sort(),
        BUTTONS.map(row => row.btn).sort());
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
      try {
        const failed = [];
        for (const row of BUTTONS) {
          const { btn } = row, on = () => !$(btn).disabled;
          try {
            window.__confirmAnswer = true;
            window.__answer = {};
            window.__routes = {};
            for (const id of ['a1', 'a2']) scriptButton(row, id);
            sheetRace.shut();
            await opened('a1', row.tab);
            await row.prep?.('a1');
            const mark = window.__calls.length;
            const checkRebuilds = (...ids) => {
              if (btn === 'profileBtn') eq('one rebuild for each released profile press',
                window.__calls.slice(mark).filter(c => c.path.endsWith('/rebuild')).map(c => [c.method, c.path]),
                ids.map(id => ['POST', '/v1/agents/' + id + '/rebuild']));
            };
            const a = hold(row.req('a1')), forA = row.press();
            await sent(a, btn + ", A's press");
            ok(btn + " is off on A's sheet while A's press is out", !on());
            await opened('a2', row.tab);
            ok(btn + " is on in B's sheet, opened while A's press is out: nothing of B's is out", on());
            await row.prep?.('a2');
            const b = hold(row.req('a2')), forB = row.press();
            await sent(b, btn + ", B's press");
            ok(btn + " is off for B's own press", !on());
            checkRebuilds();
            await answer(a, forA);
            checkRebuilds();
            ok(btn + " stays off once A's answer came: B's own press is still out", !on());
            await answer(b, forB);
            checkRebuilds('a2');
            ok(btn + " is on once B's own answer came", on());
            // Back to A's sheet while A's press is out: it waits for A's.
            await opened('a1', row.tab);
            await row.prep?.('a1');
            const again = hold(row.req('a1')), forAgain = row.press();
            await sent(again, btn + ", A's second press");
            await opened('a2', row.tab);
            await opened('a1', row.tab);
            ok(btn + " is on in A's fresh opening", on());
            await answer(again, forAgain);
            checkRebuilds('a2');
            ok(btn + " is on once A's answer came, on A's sheet", on());
          } catch (e) { failed.push(e.message); await loose(); }
          window.__promptAnswer = undefined;
        }
        if (failed.length) throw Object.assign(new Error(failed.length + ' of ' + BUTTONS.length + ' buttons: ' + failed[0]), { detail: failed.join('\n') });
        // Every press answered: none is left noted, to keep its button off for its agent.
        eq('no press is left out once every answer came', [...sheetSession.presses.keys()], []);
      } finally {
        await loose(); window.__reply = real;
        await tidy();
      }
    },
    sheetSwitchRereadsItsChoice: async () => {
      // HB-2017 (made-up data): with an edit unsaved, choosing another agent asks to discard it first. The roster changes while
      // that question is open: the chosen agent moved, archived, deleted or gone. Yes then leaves the sheet open on the agent it
      // is on, its edit kept on its tab, and the sheet says why under its header, where a phone sees it; nothing of the chosen
      // one's is read from the choice on. Only renamed, Yes switches as before. Shut natively, then Yes in the same task: it stays shut.
      const list = await (await fetch('/v1/agents')).json();
      const here = list.find((a) => a.id === 'a1'), own = list.find((a) => a.id === 'a2');
      const shared = { ...own, id: 'a2-shared', name: 'Shared Garden Notes', role: 'user' };
      const roster = async (target, patch) => {
        const base = [...list, shared];
        window.__override['/v1/agents'] = patch === null ? base.filter((a) => a.id !== target.id) : base.map((a) => a.id === target.id ? { ...a, ...patch } : a);
        await refresh(false);
      };
      const offered = () => [...$('v2AgentSwitch').options].map((o) => o.value);
      const seen = (el) => {
        const r = el.getBoundingClientRect();
        return !el.hidden && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      };
      const read = (target, mark) => window.__calls.slice(mark).filter((c) => c.path === '/v1/agents/' + target.id || c.path.startsWith('/v1/agents/' + target.id + '/')).map((c) => c.method + ' ' + c.path);
      const kept = ' Your unsaved changes are still here.', stays = ' The sheet stays on ' + here.name + '.';
      const rows = [
        { label: 'moved (shared with you)', patch: { movedAway: true }, said: 'Shared Garden Notes was moved to another machine.' + kept },
        { label: 'its own, moved to a machine it names', target: own, patch: { migratedTo: 'made-up-laptop' }, said: own.name + ' was moved to made-up-laptop.' + kept },
        { label: 'archived', patch: { state: 'ARCHIVED' }, said: 'Shared Garden Notes was archived.' + kept },
        { label: 'renamed, then deleted', patch: { state: 'DELETED', name: 'Shared Garden Notes, renamed' }, said: 'Shared Garden Notes, renamed is no longer in your list.' + kept },
        { label: 'moved, its row nameless', patch: { movedAway: true, name: '' }, said: 'Shared Garden Notes was moved to another machine.' + kept },
        { label: 'gone from the list', patch: null, said: 'Shared Garden Notes is no longer in your list.' + kept },
        { label: 'moved, the menu not redrawn, chosen in the menu', patch: { movedAway: true }, inPlace: true, menu: true, said: 'Shared Garden Notes was moved to another machine.' + kept },
        { label: 'moved, the edit saved while the question was open', patch: { movedAway: true }, onTab: true, said: 'Shared Garden Notes was moved to another machine.' + stays },
        { label: 'renamed only', patch: { name: 'Shared Garden Notes, renamed' } },
        { label: 'shut natively, then Yes', patch: {}, shut: true },
      ];
      const type = (v) => { $('editName').value = v; $('editName').dispatchEvent(new Event('input', { bubbles: true })); };
      window.__confirmByHand = true;
      try {
        for (const row of rows) {
          const { label } = row, target = row.target ?? shared, tab = row.onTab ? 'personality' : 'ai';
          await roster(target, {});
          openV2Agent('a1', 'personality');
          await until(() => sheetSession?.id === 'a1' && $('v2Pane').contains($('editName')));
          type('Unsaved draft');
          // The edit left on its tab (Personality), the switch made from another (AI); or made from its own, then saved.
          if (!row.onTab) {
            openV2Agent('a1', 'ai');
            await until(() => sheetSession?.tab === 'ai' && $('v2Pane').contains($('editProfile')));
          }
          ok(label + ': the chosen agent is offered before the question', offered().includes(target.id));
          const mark = window.__calls.length;
          $('v2AgentSwitch').value = target.id;
          let switching = null;
          if (row.menu) $('v2AgentSwitch').dispatchEvent(new Event('change', { bubbles: true }));
          else switching = v2SwitchAgent(target.id);
          await until(() => $('confirmDlg').open && $('confirmDlg').textContent.includes('Discard unsaved changes'));
          // The roster changes: refreshed, or (the menu row) changed with the menu left as it was drawn, the choice still in it.
          if (row.inPlace) agents = agents.map((a) => a.id === target.id ? { ...a, ...row.patch } : a);
          else await roster(target, row.patch);
          if (row.onTab) { type(here.name); ok(label + ': nothing is left unsaved', !v2SheetUnsaved()); }
          if (row.inPlace) eq(label + ': the menu still shows the choice', [$('confirmDlg').open, $('v2AgentSwitch').value], [true, target.id]);
          else eq(label + ': the refresh landed while the question was open', [$('confirmDlg').open, offered().includes(target.id)], [true, !row.said]);
          if (row.shut) {
            const closed = new Promise((resolve) => v2AgentDlg.addEventListener('close', resolve, { once: true }));
            v2AgentDlg.close(); $('confirmYes').click();
            await switching; await closed;
            eq(label + ': the sheet stays shut', [v2AgentDlg.open, v2AgentId, sheetSession?.id ?? null], [false, null, null]);
            eq(label + ': nothing of the chosen agent is read', read(target, mark), []);
            continue;
          }
          $('confirmYes').click();
          if (switching) await switching;
          else await until(() => !$('confirmDlg').open && (!$('v2SheetNote').hidden || sheetSession?.id !== 'a1'));
          if (!row.said) {
            await until(() => sheetSession?.id === target.id);
            eq(label + ': Yes switches to the agent as it is now', [v2AgentId, $('v2AgentSwitch').value, v2AgentDlg.getAttribute('aria-label'), $('v2SheetNote').hidden],
              [target.id, target.id, row.patch.name + ' — settings', true]);
            v2Close();
            continue;
          }
          eq(label + ': the sheet stays open on its agent and tab', [v2AgentDlg.open, v2AgentId, sheetSession?.id, $('v2AgentSwitch').value, v2Tab], [true, 'a1', 'a1', 'a1', tab]);
          eq(label + ': it says why, under its header', $('v2SheetNote').textContent, 'Not switched: ' + row.said);
          ok(label + ': where it is seen', seen($('v2SheetNote')));
          eq(label + ': nothing of the chosen agent is read', read(target, mark), []);
          if (!row.onTab) openV2Agent('a1', 'personality');
          await until(() => sheetSession?.tab === 'personality' && $('v2Pane').contains($('editName')));
          eq(label + ': the edit on its tab', [$('editName').value, v2SheetUnsaved()], row.onTab ? [here.name, false] : ['Unsaved draft', true]);
          v2Close();
        }
        // One the list never had: "That agent", the menu put back. And an agent archived is still opened from the archive.
        await roster(own, { state: 'ARCHIVED' });
        openV2Agent('a1', 'overview');
        await until(() => sheetSession?.id === 'a1');
        ok('an archived agent is not offered', !offered().includes(own.id));
        $('v2AgentSwitch').value = 'a-made-up-none';
        await v2SwitchAgent('a-made-up-none');
        eq('one never listed', [v2AgentId, $('v2AgentSwitch').value, $('v2SheetNote').textContent], ['a1', 'a1', 'Not switched: That agent is no longer in your list.' + stays]);
        v2Close();
        openV2Agent(own.id, 'overview');
        await until(() => sheetSession?.id === own.id);
        eq('the archive still opens its sheet, offered as the one shown', [v2AgentDlg.open, $('v2AgentSwitch').value, $('v2SheetNote').hidden], [true, own.id, true]);
      } finally {
        window.__confirmByHand = false;
        if ($('confirmDlg').open) $('confirmNo').click();
        v2Close();
        delete window.__override['/v1/agents']; await refresh(false);
      }
    },
  });
