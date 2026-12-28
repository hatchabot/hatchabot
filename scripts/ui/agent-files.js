  // An agent's files (made-up data): the editor and a newer read, snapshots and a revert that runs in the background,
  // the viewer's links and pictures at the public address.
  Object.assign(T, {
    sheetTabsAfterSwitchAndReopen: async () => {
      const file = id => '/v1/agents/' + id + '/files/SOUL.md';
      const reads = () => calls('GET', /\/files\/SOUL\.md$/).map(c => c.path);
      for (const id of ['a1', 'a2']) {
        scenarioReply('GET ' + file(id), { content: 'Notes for ' + id });
        scenarioReply('GET /v1/agents/' + id + '/snapshots', []);
      }
      const checkOpening = async oldButton => {
        const before = reads().length;
        oldButton.click();
        eq('the previous button leaves this agent on Overview', [v2AgentId, $('v2tab-overview').getAttribute('aria-selected')], ['a2', 'true']);
        eq('the previous button sent no file read', reads().slice(before), []);
        $('v2tab-personality').click();
        await until(() => $('editContent')?.value === 'Notes for a2');
        eq('the current button reads only this agent’s file', reads().slice(before), [file('a2')]);
      };
      const starts = () => calls('POST', /^\/v1\/agents\/(?:a1|a2)\/start$/).map(c => c.path);
      const beforeStart = starts().length;
      try {
        await withAgents(a => ['a1', 'a2'].includes(a.id) ? { ...a, state: 'STOPPED', hibernatedAt: undefined, dockerHold: undefined } : undefined);
        scenarioReply('POST /v1/agents/a2/start', {});
        openV2Agent('a1', 'overview');
        const firstStart = byText('#v2BarActions button', 'Start');
        const first = $('v2tab-personality'), picker = $('v2AgentSwitch');
        const firstClose = $('v2AgentDlg').querySelector('.v2sclose');
        picker.value = 'a2';
        picker.dispatchEvent(new Event('change', { bubbles: true }));
        await until(() => $('v2AgentSwitch').value === 'a2' && v2AgentId === 'a2');
        firstClose.click();
        ok('the first agent’s Close leaves the second agent open', $('v2AgentDlg').open && v2AgentId === 'a2');
        firstStart.click();
        eq('the saved Start sends no request after switching agents', starts().slice(beforeStart), []);
        byText('#v2BarActions button', 'Start').click();
        await until(() => starts().length > beforeStart);
        eq('only the current agent starts', starts().slice(beforeStart), ['/v1/agents/a2/start']);
        await checkOpening(first);

        $('v2tab-overview').click();
        const beforeClose = $('v2tab-personality');
        const oldClose = $('v2AgentDlg').querySelector('.v2sclose');
        oldClose.click();
        ok('the sheet closed', !$('v2AgentDlg').open);
        openV2Agent('a2', 'overview');
        oldClose.click();
        ok('the previous Close button cannot close a new opening', $('v2AgentDlg').open);
        await checkOpening(beforeClose);
      } finally { v2Close(); await agentsCleanup(); }
    },
    revertSnapshotInBackground: async () => {
      window.__override['/v1/agents/a1/snapshots'] = [{ id: 's2', label: 'before the trip', createdAt: new Date().toISOString(), files: ['SOUL.md', 'AGENTS.md', 'MEMORY.md'], reason: 'manual' }];
      window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'old soul' };
      const op = { id: 'op_rv1', agentId: 'a1', kind: 'restore-snapshot', title: 'Reverting to a snapshot', status: 'running', requestedAt: new Date().toISOString() };
      const original = window.__reply, accepted = heldReply();
      const reads = () => calls('GET', /\/v1\/agents\/a1\/files\/SOUL\.md$/).length;
      try {
        openV2Agent('a1', 'personality'); $('editFile').value = 'SOUL.md';
        await loadEditFile(); await loadSnapshots();
        ok('loaded first', $('editContent').value === 'old soul' && !$('editSaveBtn').disabled);
        const before = reads();
        const btn = await until(() => [...document.querySelectorAll('#snapList button')].find((b) => b.textContent === 'Revert' && /s2/.test(b.getAttribute('data-on-click-args'))));
        const dispatch = heldReply();
        window.__intercept('POST /v1/agents/a1/snapshots/s2/restore', () => { dispatch.resolve(); return accepted.promise; });
        btn.click();
        await dispatch.promise;
        ok('the editor explains the pending restore', $('editErr').textContent.includes('reloads when it is done'));
        eq('the old opening does not reread before acknowledgement', reads(), before);
        v2Close(); openV2Agent('a1', 'personality');
        await loadEditFile();
        ok('Save is locked in a new opening before the 202 arrives', $('editSaveBtn').disabled && !sheetSession.editLoaded);
        const reopenedReads = reads();
        window.__reply = original;
        accepted.resolve(new Response(JSON.stringify({ operation: op }), { status: 202 }));
        await until(() => v2Ops.has(op.id));
        eq('not read again while it runs', reads(), reopenedReads);
        ok('Save is off until it has been read again', $('editSaveBtn').disabled && sheetSession.editLoaded === null);
        ok('followed', v2Ops.has('op_rv1'));
        // It ends: the editor reads the reverted text, and Save is back.
        window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'reverted soul' };
        window.__answer['GET /v1/operations/op_rv1'] = [{ body: { ...op, status: 'succeeded', outcome: 'Reverted SOUL.md, AGENTS.md, MEMORY.md.', finishedAt: new Date().toISOString() } }];
        await v2OpTick();
        await until(() => $('editContent').value === 'reverted soul');
        ok('Save is back on', !$('editSaveBtn').disabled && sheetSession.editLoaded?.file === 'SOUL.md');
        ok('the hook ran once and is gone', !v2OpEnds.has('op_rv1'));
      } finally {
        accepted.resolve(new Response('{}')); window.__reply = original;
        window.__answer = {}; v2Ops.clear(); v2OpEnds.clear();
        for (const k of ['/v1/agents/a1/snapshots', '/v1/agents/a1/files/SOUL.md']) delete window.__override[k];
      }
    },
    revertSnapshotLostAcknowledgement: async () => {
      const agent = '/v1/agents/a1', file = agent + '/files/SOUL.md', original = window.__reply;
      const op = { id: 'op_lost', agentId: 'a1', kind: 'restore-snapshot', status: 'running' };
      const before = heldReply(), after = heldReply(), rereading = heldReply();
      try {
        window.__override[file] = { content: 'old soul' };
        window.__override[agent + '/snapshots'] = [{ id: 'saved', label: 'Before edits', createdAt: new Date().toISOString(), files: ['SOUL.md'] }];
        openV2Agent('a1', 'personality'); await loadEditFile();
        $('editContent').value = 'unsaved old draft';
        openV2Agent('a1', 'ai');
        window.__intercept('GET ' + file, () => before.promise);
        openV2Agent('a1', 'personality');
        const button = await until(() => byText('#snapList button', 'Revert'));
        eq('the returning draft is still waiting for its file', $('editContent').value, 'Loading…');
        window.__answer['POST ' + agent + '/snapshots/saved/restore'] = [{ reject: 'Acknowledgement lost' }];
        window.__answer['GET ' + agent] = [{ status: 502, body: { error: 'Try again' } }];
        window.__override[agent] = { ...v2Find('a1'), operation: op };
        const checks = calls('GET', agent).length;
        button.click();
        await until(() => calls('GET', agent).length > checks);
        ok('a failed status read keeps Save locked', $('editSaveBtn').disabled && !sheetSession.editLoaded);
        await until(() => v2OpEnds.has(op.id));
        const stale = trackedAnswer(JSON.stringify({ content: 'old soul' }));
        before.resolve(stale); await stale.handled();
        ok('the discovered restore keeps Save locked', $('editSaveBtn').disabled && !sheetSession.editLoaded);
        window.__intercept('GET ' + file, () => { rereading.resolve(); return after.promise; });
        window.__answer['GET /v1/operations/' + op.id] = [{ body: { ...op, status: 'succeeded' } }];
        const ending = v2OpTick(); await rereading.promise;
        ok('Save stays locked during the completion read', $('editSaveBtn').disabled && !sheetSession.editLoaded);
        after.resolve(new Response(JSON.stringify({ content: 'restored soul' }))); await ending;
        await until(() => !$('editSaveBtn').disabled);
        scenarioReply('PUT ' + file, { saved: true });
        await saveEditFile();
        eq('Save submits the restored text', calls('PUT', file).map(c => c.body.content), ['restored soul']);
      } finally {
        before.resolve(new Response('{}')); after.resolve(new Response('{}')); window.__reply = original;
        v2Ops.clear(); v2OpEnds.clear(); editReverting.clear(); v2Close();
        for (const path of [agent, file, agent + '/snapshots']) delete window.__override[path];
      }
    },
    filesLinksSecondFactor: async () => {
      // The viewer's Open in a tab and its ⬇ ask for the second factor at the public address, as the .tar.gz links do.
      // Every file the browser can show opens in the tab itself (filesSortAndOpenInPlace, filesMediaOpenInPlace);
      // the viewer's Open in a tab is what still goes to a new tab, by sfOpen.
      window.__override['/v1/agents/a1/fs'] = { path: 'notes', entries: [{ name: 'packing-list.pdf', type: 'file', size: 12, mtime: '' }] };
      window.__override['/v1/second-factor'] = { factors: [{ id: 'sf-1', kind: 'totp' }], backupCodes: 3, need: 'yes', methods: ['totp', 'backup'], passkeyHere: false };
      const STEP = { status: 401, body: { error: 'second factor required', secondFactor: 'step-up' } };
      const pub = appConfig.publicAddress, realOpen = window.open;
      const realSave = saveFromServer, watching = [];
      const changed = (target, ready) => { const w = watchUi(target, ready); watching.push(w); return w.promise; };
      let download, tabOpened;
      saveFromServer = (...args) => (download = realSave(...args));
      const opened = []; window.open = (url, target) => { opened.push([url, target]); tabOpened?.(); return {}; };
      try {
        openV2Agent('a1', 'files');
        await v2LoadFiles('a1', 'notes');
        const row = await until(() => [...document.querySelectorAll('#v2Files a')].find((x) => x.textContent === 'packing-list.pdf'));
        ok('the name opens the file here, not by a new tab', row.getAttribute('data-on-click') === 'v2OpenFile' && !row.target);
        row.click();
        const name = await until(() => byText('#v2Files a', 'Open in a tab'));
        const down = [...document.querySelectorAll('#v2Files a.btn')].find((x) => x.textContent === '⬇');
        ok('the ⬇ goes by sfLink: ' + down?.getAttribute('data-on-click-args'), down?.getAttribute('data-on-click') === 'sfLink' && down?.getAttribute('data-on-click-args') === JSON.stringify([{ $: 'event' }, { $: 'el' }, 'packing-list.pdf']));
        ok('Open in a tab goes by sfOpen', name.getAttribute('data-on-click') === 'sfOpen' && (name.getAttribute('data-on-click-mods') || '').split(' ').includes('return'));
        let prevented = false; const ev = { preventDefault: () => { prevented = true; } };
        appConfig.publicAddress = false;
        ok('a plain link at the private address', sfOpen(ev, name, '/v1/agents/a1/fs?path=notes') === true && !prevented);
        appConfig.publicAddress = true;
        window.__answer = { 'GET /v1/agents/a1/fs': [STEP] };
        const newTab = new Promise(resolve => { tabOpened = resolve; });
        ok('held at the public address', sfOpen(ev, name, '/v1/agents/a1/fs?path=notes') === false && prevented);
        await changed(sfDlg, () => sfDlg.open);
        ok('no tab yet', opened.length === 0);
        await sfDone();
        await newTab;
        eq('then the file opens in a new tab', opened[0], [name.getAttribute('href'), '_blank']);
        // Cancelled: no tab, and said.
        window.__answer = { 'GET /v1/agents/a1/fs': [STEP] };
        $('toastBox').textContent = '';
        sfOpen(ev, name, '/v1/agents/a1/fs?path=notes');
        await changed(sfDlg, () => sfDlg.open);
        byText('#sfDlg button', 'Cancel').click();
        await changed($('toastBox'), () => $('toastBox').textContent.includes('The second factor was not given'));
        eq('still one tab', opened.length, 1);
        // The ⬇ at the public address is fetched, so it can ask.
        window.__answer = { 'GET /v1/agents/a1/fs/file': [STEP] };
        await withSecondFactor('file download', () => {
          down.click();
          ok('the download link started its request', !!download);
          return download;
        }, () => byText('#sfDlg button', 'Cancel').click());
        ok('the file was asked for', calls('GET', /\/v1\/agents\/a1\/fs\/file$/).length >= 1);
        const original = window.__reply, click = HTMLAnchorElement.prototype.click;
        const reading = heldReply(), body = heldReply(), probing = heldReply(), response = heldReply();
        let clicks = 0;
        try {
          const url = down.getAttribute('href');
          window.__intercept('GET ' + url, () => {
            const res = new Response();
            res.blob = () => { reading.resolve(); return body.promise; };
            return res;
          });
          window.__intercept('GET ' + url + '&check=1', () => { probing.resolve(); return response.promise; });
          HTMLAnchorElement.prototype.click = () => { clicks++; };
          opened.length = 0;
          click.call(down); click.call(name);
          await Promise.all([reading.promise, probing.promise]);
          openV2Agent('a2', 'overview');
          const probe = trackedAnswer('{"ok":true}');
          response.resolve(probe); body.resolve(new Blob(['made-up file']));
          await Promise.all([download, probe.handled()]);
          eq('the disposed Files links neither save nor open', [clicks, opened.length], [0, 0]);
        } finally {
          body.resolve(new Blob()); response.resolve(new Response('{}'));
          window.__reply = original; HTMLAnchorElement.prototype.click = click;
        }
      } finally {
        for (const w of watching) w.disconnect();
        sfDrop();
        await Promise.allSettled([download]);
        saveFromServer = realSave;
        appConfig.publicAddress = pub; window.open = realOpen; window.__answer = {};
        delete window.__override['/v1/agents/a1/fs']; delete window.__override['/v1/second-factor'];
        if (v2AgentDlg.open) v2Close(); v2FilesPath.delete('a1');
      }
    },
    revertHoldsThroughBlipAndPicker: async () => {
      // A poll that fails is not the end of the revert, and picking another file meanwhile keeps Save off (regression audit, 2026-10-22).
      window.__override['/v1/agents/a1/snapshots'] = [{ id: 's3', label: 'before the move', createdAt: new Date().toISOString(), files: ['SOUL.md', 'AGENTS.md'], reason: 'manual' }];
      window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'old soul' };
      window.__override['/v1/agents/a1/files/AGENTS.md'] = { content: 'old agents' };
      const op = { id: 'op_rv2', agentId: 'a1', kind: 'snapshot-restore', title: 'Reverting to a snapshot', status: 'running', requestedAt: new Date().toISOString() };
      window.__answer = { 'POST /v1/agents/a1/snapshots/s3/restore': [{ status: 202, body: { operation: op } }] };
      try {
        openV2Agent('a1', 'personality'); $('editFile').value = 'SOUL.md';
        await loadEditFile(); await loadSnapshots();
        const btn = await until(() => [...document.querySelectorAll('#snapList button')].find((b) => b.textContent === 'Revert' && /s3/.test(b.getAttribute('data-on-click-args'))));
        btn.click();
        await until(() => v2Ops.has('op_rv2'));
        // A 5xx (or the network) while it runs: still followed, the hook not run.
        window.__answer['GET /v1/operations/op_rv2'] = [{ status: 502, body: { error: 'Bad Gateway' } }];
        await v2OpTick();
        ok('still followed after a failed poll', v2Ops.has('op_rv2') && v2OpEnds.has('op_rv2'));
        // Another file picked meanwhile: it reads, but Save stays off and the line stays.
        $('editFile').value = 'AGENTS.md';
        await loadEditFile();
        ok('the picked file reads', $('editContent').value === 'old agents');
        ok('Save stays off while it reverts', $('editSaveBtn').disabled && sheetSession.editLoaded === null);
        ok('and says so', $('editErr').textContent.includes('reloads when it is done'));
        // It ends: read again, Save back.
        window.__override['/v1/agents/a1/files/AGENTS.md'] = { content: 'reverted agents' };
        window.__answer['GET /v1/operations/op_rv2'] = [{ body: { ...op, status: 'succeeded', outcome: 'Reverted SOUL.md, AGENTS.md.', finishedAt: new Date().toISOString() } }];
        await v2OpTick();
        await until(() => $('editContent').value === 'reverted agents');
        ok('Save is back on after it ends', !$('editSaveBtn').disabled && sheetSession.editLoaded?.file === 'AGENTS.md');
        // Gone (404) still ends it.
        const op3 = { ...op, id: 'op_rv3' };
        let ran = 0; v2FollowOp(op3, () => { ran++; });
        window.__answer['GET /v1/operations/op_rv3'] = [{ status: 404, body: { error: 'Not found' } }];
        await v2OpTick();
        ok('a 404 ends it, once', !v2Ops.has('op_rv3') && ran === 1);
      } finally {
        window.__answer = {}; v2Ops.clear(); v2OpEnds.clear(); editReverting.clear();
        for (const k of ['/v1/agents/a1/snapshots', '/v1/agents/a1/files/SOUL.md', '/v1/agents/a1/files/AGENTS.md']) delete window.__override[k];
        $('editFile').value = 'SOUL.md';
      }
    },
    auditEditorKeepsNewerRead: async () => {
      // #048: SOUL.md, MEMORY.md, SOUL.md again; the first read answers last and leaves the edit alone.
      const h = auditHold();
      try {
        window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'older soul' };
        window.__override['/v1/agents/a1/files/MEMORY.md'] = { content: 'memory' };
        openV2Agent('a1', 'personality'); $('editFile').value = 'SOUL.md';
        h.once('/v1/agents/a1/files/SOUL.md');
        const first = loadEditFile();
        await until(() => h.held.length === 1);
        $('editFile').value = 'MEMORY.md'; await loadEditFile();
        window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'current soul' };
        $('editFile').value = 'SOUL.md'; await loadEditFile();
        $('editContent').value = 'current soul, edited';
        window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'older soul' };
        await h.free(); await first;
        eq('the edit stays', $('editContent').value, 'current soul, edited');
        ok('and Save is on, for SOUL.md', !$('editSaveBtn').disabled && sheetSession.editLoaded?.file === 'SOUL.md');
      } finally {
        await h.free();
        for (const k of ['/v1/agents/a1/files/SOUL.md', '/v1/agents/a1/files/MEMORY.md']) delete window.__override[k];
        $('editFile').value = 'SOUL.md'; sheetSession.editLoaded = null;
      }
    },
    aFolderGoneSinceGivesTheHomeFolder: async () => {
      // HB-2157: the tab opens in the folder it was left in. Gone since (the agent tidied up), its "No such file or folder." was all
      // the tab showed, with no way to the other folders, until the page was loaded again.
      const holds = (path, name) => { window.__override['/v1/agents/a1/fs'] = { path, entries: [{ name, type: 'file', size: 12, mtime: '' }] }; };
      const gone = () => ({ status: 404, body: { error: 'No such file or folder.' } });
      const asked = () => calls('GET', /\/v1\/agents\/a1\/fs$/).map((c) => new URLSearchParams(c.url.split('?')[1]).get('path'));
      const opened = async (name) => { window.__calls.length = 0; openV2Agent('a1', 'files'); await until(() => byText('#v2FilesDrop td', name)); };
      try {
        holds('notes/drafts', 'menu.md');
        openV2Agent('a1', 'files');
        await v2LoadFiles('a1', 'notes/drafts');
        v2Close();
        holds('', 'shopping.md'); window.__answer = { 'GET /v1/agents/a1/fs': [gone()] };
        await opened('shopping.md');
        eq('the one it was left in, then its home folder', asked(), ['notes/drafts', '']);
        await until(() => !$('v2UploadNote').hidden);
        ok('and it says so: ' + $('v2UploadNote').textContent, $('v2UploadNote').textContent.includes('“notes/drafts” is not there any more'));
        v2Close();
        await opened('shopping.md');
        eq('the next time its home folder at once, with nothing said', [asked(), $('v2UploadNote').hidden], [[''], true]);
        // Its home folder refused too (the agent is gone): why, and no more reads.
        window.__calls.length = 0; window.__answer = { 'GET /v1/agents/a1/fs': [gone(), gone()] };
        await v2LoadFiles('a1', 'notes');
        eq('nothing to list: why, and asked for no more', [$('v2Files').textContent.trim(), asked()], ['No such file or folder.', ['notes', '']]);
      } finally { window.__answer = {}; delete window.__override['/v1/agents/a1/fs']; v2FilesPath.delete('a1'); v2Close(); }
    },
    mediaAtThePublicAddressAsksWhenItFails: async () => {
      // HB-0589: a picture or a player cannot ask for the second factor. It is drawn at once; at the public address, its load
      // failing (here: there is no file behind the stub) asks the file route whether it may be read (check=1, which reads
      // nothing) through api(), which asks for the factor, then loads it once more. Its folder is not read (ninth review).
      window.__override['/v1/second-factor'] = { factors: [{ id: 'sf-1', kind: 'totp' }], backupCodes: 3, need: 'yes', methods: ['totp', 'backup'], passkeyHere: false };
      const STEP = { status: 401, body: { error: 'second factor required', secondFactor: 'step-up' } };
      const pub = appConfig.publicAddress;
      const watching = [];
      const changed = (target, ready) => { const w = watchUi(target, ready); watching.push(w); return w.promise; };
      let privateError, privateBox, privateImg;
      const reads = () => calls('GET', /\/v1\/agents\/a1\/fs$/).length;
      const fileCalls = () => calls('GET', /\/v1\/agents\/a1\/fs\/file$/);
      const checks = () => fileCalls().filter((c) => /[?&]check=1$/.test(c.url)).length;
      try {
        window.__override['/v1/agents/a1/fs'] = { path: 'garden', entries: [{ name: 'plan.png', type: 'file', size: 2048, mtime: '' }, { name: 'walk.mp4', type: 'file', size: 2048, mtime: '' }] };
        openV2Agent('a1', 'files');
        await v2LoadFiles('a1', 'garden');
        await until(() => byText('#v2FilesDrop td', 'plan.png'));
        appConfig.publicAddress = true;
        window.__answer = { 'GET /v1/agents/a1/fs/file': [STEP, { body: {} }] };
        const n = checks(), r0 = reads();
        await v2OpenFile('a1', 'garden', 'plan.png', 2048);
        const img = $('v2Files').querySelector('img');
        ok('the picture is drawn at once', !!img);
        await changed(sfDlg, () => sfDlg.open);
        eq('the file is checked only once its load failed', checks() - n, 1);
        await sfDone();
        await changed(img, () => img.getAttribute('src').endsWith('&again=1'));
        eq('given: checked again, and the picture loaded once more; its folder not read', [checks() - n, reads() - r0], [2, 0]);
        await changed($('v2Files'), () => $('v2Files').textContent.includes('could not be shown here'));
        ok('failing again, that is said', !$('v2Files').querySelector('img'));
        window.__answer = { 'GET /v1/agents/a1/fs/file': [STEP] };
        await v2OpenFile('a1', 'garden', 'walk.mp4', 2048);
        await changed(sfDlg, () => sfDlg.open);
        byText('#sfDlg button', 'Cancel').click();
        await changed($('v2Files'), () => $('v2Files').textContent.includes('The second factor was not given'));
        ok('not given: said, and no player', !$('v2Files').querySelector('video'));
        // A reader in a frame (eighth review): the file's check first, through api(), which asks; then the frame reads the
        // sandboxed URL from the server. Its folder is not read, and the file is not downloaded through the page (ninth review).
        const filesRead = fileCalls().length, k = reads();
        window.__answer = { 'GET /v1/agents/a1/fs/file': [STEP, { body: {} }] };
        await withSecondFactor('PDF', () => v2OpenFile('a1', 'garden', 'map.pdf', 2048), async () => {
          ok('no frame before the factor is given', !$('v2Files').querySelector('iframe'));
          await sfDone();
        });
        const frame = $('v2Files').querySelector('iframe');
        eq('then the reader is drawn from the server URL', frame && frame.getAttribute('src'), '/v1/agents/a1/fs/file?path=' + encodeURIComponent('garden/map.pdf') + '&inline=1');
        eq('the check (check=1) asked twice, before and after the factor; nothing else of the file, and the folder not at all',
          [fileCalls().slice(filesRead).map((c) => /[?&]check=1$/.test(c.url)), reads() - k], [[true, true], 0]);
        appConfig.publicAddress = false;
        const m = reads(), privateReads = fileCalls().length;
        privateBox = $('v2Files');
        const privateFailed = new Promise(resolve => {
          privateError = ev => {
            if (ev.target !== privateImg) return;
            // A task after dispatch lets any target listener run too. complete
            // alone can become true before the native error has been delivered.
            setTimeout(resolve, 0);
          };
          privateBox.addEventListener('error', privateError, true);
        });
        const privateShown = v2OpenFile('a1', 'garden', 'plan.png', 2048);
        privateImg = $('v2Files').querySelector('img');
        await privateShown;
        ok('at the private address the picture is drawn', !!privateImg);
        await privateFailed;
        eq('and its failing reads nothing', [reads(), fileCalls().length], [m, privateReads]);
      } finally {
        if (privateError) privateBox.removeEventListener('error', privateError, true);
        for (const w of watching) w.disconnect();
        sfDrop();
        appConfig.publicAddress = pub; window.__answer = {};
        delete window.__override['/v1/second-factor']; delete window.__override['/v1/agents/a1/fs'];
        v2Close();
      }
    },
    editorAsksBeforeAnotherFile: async () => {
      // HB-0936: an unsaved SOUL.md edit, then MEMORY.md picked: asked first. No keeps the edit, on SOUL.md; yes opens MEMORY.md.
      openV2Agent('a1', 'personality');
      const sel = $('editFile'), box = $('editContent');
      const pick = (file) => { sel.value = file; sel.dispatchEvent(new Event('change', { bubbles: true })); };
      window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'saved soul' };
      window.__override['/v1/agents/a1/files/MEMORY.md'] = { content: 'saved memory' };
      try {
        openV2Agent('a1', 'personality'); sel.value = 'SOUL.md'; await loadEditFile();
        window.__confirms = [];
        pick('MEMORY.md');
        await until(() => box.value === 'saved memory' && !$('editSaveBtn').disabled);
        eq('nothing unsaved: no question', window.__confirms, []);
        pick('SOUL.md');
        await until(() => box.value === 'saved soul' && !$('editSaveBtn').disabled);
        box.value = 'saved soul, edited';
        window.__confirmAnswer = false;
        const reads = calls('GET', /\/v1\/agents\/a1\/files\/MEMORY\.md$/).length;
        pick('MEMORY.md');
        await sleep(200);
        eq('asked, naming both files', window.__confirms, ['Your changes to SOUL.md are not saved. Open MEMORY.md and lose them?']);
        eq('No: the edit stays, on SOUL.md', [box.value, sel.value, sheetSession.editLoaded?.file], ['saved soul, edited', 'SOUL.md', 'SOUL.md']);
        eq('and the other file is not read', calls('GET', /\/v1\/agents\/a1\/files\/MEMORY\.md$/).length, reads);
        ok('Save is still on, for SOUL.md', !$('editSaveBtn').disabled);
        window.__confirmAnswer = true;
        pick('MEMORY.md');
        await until(() => box.value === 'saved memory' && sheetSession.editLoaded?.file === 'MEMORY.md');
        eq('asked again, then let go', window.__confirms.length, 2);
      } finally {
        window.__confirmAnswer = true; window.__confirms = [];
        for (const k of ['/v1/agents/a1/files/SOUL.md', '/v1/agents/a1/files/MEMORY.md']) delete window.__override[k];
        sel.value = 'SOUL.md'; sheetSession.editLoaded = null; v2Close();
      }
    },
    editorSaysTheAgentWroteMeanwhile: async () => {
      // HB-2111: MEMORY.md open, the agent writes to it, Save: nothing is saved, what was typed stays, and the page offers the
      // newer file or this one over it. Left for another tab and back, the text still counts as typed over the older file.
      const memory = '/v1/agents/a1/files/MEMORY.md', rev = (c) => c.repeat(64);
      const puts = () => calls('PUT', /\/v1\/agents\/a1\/files\/MEMORY\.md$/).map((c) => c.body);
      const changed = { status: 409, body: { error: 'MEMORY.md changed after you opened it, so nothing was saved.', code: 'changed' } };
      const box = () => $('editChangedRow'), seen = (el) => el.getClientRects().length > 0;
      const answered = async (n, reply, press) => {
        window.__answer = { ['PUT ' + memory]: [reply] };
        press();
        await until(() => puts().length === n && !$('editSaveBtn').disabled);
      };
      const n = puts().length;
      try {
        window.__override[memory] = { name: 'MEMORY.md', content: 'Practice is on Tuesday.', revision: rev('a') };
        openV2Agent('a1', 'personality'); $('editFile').value = 'MEMORY.md'; await loadEditFile();
        ok('no offer before a Save', !seen(box()));
        $('editContent').value = 'Practice is on Thursday.';
        await answered(n + 1, changed, () => $('editSaveBtn').click());
        eq('the Save names the file it was typed over', puts().at(-1), { content: 'Practice is on Thursday.', expectedRevision: rev('a') });
        ok('it is said under the editor', seen(box()) && $('editChangedText').textContent.startsWith('MEMORY.md changed after you opened it'));
        eq('what was typed stays', $('editContent').value, 'Practice is on Thursday.');
        window.__override[memory] = { name: 'MEMORY.md', content: 'Practice is on Tuesday. No walnuts.', revision: rev('b') };
        openV2Agent('a1', 'ai'); openV2Agent('a1', 'personality');
        await until(() => sheetSession.editLoaded && $('editContent').value === 'Practice is on Thursday.');
        await answered(n + 2, changed, () => $('editSaveBtn').click());
        eq('after another tab, still over the file it was typed over', puts().at(-1).expectedRevision, rev('a'));
        await answered(n + 3, { body: { saved: true, revision: rev('c') } }, () => byText('#editChangedRow button', 'Save over it').click());
        eq('Save over it sends the text alone', puts().at(-1), { content: 'Practice is on Thursday.' });
        ok('and the offer goes', !seen(box()));
        $('editContent').value = 'Practice is on Friday.';
        await answered(n + 4, changed, () => $('editSaveBtn').click());
        eq('the next Save is over what was saved', puts().at(-1).expectedRevision, rev('c'));
        window.__confirms = [];
        window.__answer = { ['GET ' + memory]: [{ status: 502, body: { error: 'Its machine did not answer.' } }] };
        byText('#editChangedRow button', 'Open the newer one').click();
        await until(() => $('editErr').textContent === 'Its machine did not answer.');
        ok('not read: what was typed stays, and both ways on', $('editContent').value === 'Practice is on Friday.' && seen(box()) && !$('editSaveBtn').disabled);
        byText('#editChangedRow button', 'Open the newer one').click();
        await until(() => $('editContent').value === 'Practice is on Tuesday. No walnuts.' && !$('editSaveBtn').disabled);
        eq('asked before what was typed goes', window.__confirms, Array(2).fill('Your changes to MEMORY.md are not saved. Open the newer one and lose them?'));
        ok('the newer file is open, with nothing to offer', !seen(box()) && sheetSession.editLoaded.revision === rev('b'));
        // Saved, and left for another tab before the answer: the file reads as typed there, so it is the one typed on over.
        $('editContent').value = 'Practice is on Saturday.';
        window.__answer = { ['PUT ' + memory]: [{ body: { saved: true, revision: rev('d') } }] };
        $('editSaveBtn').click();
        window.__override[memory] = { name: 'MEMORY.md', content: 'Practice is on Saturday.', revision: rev('d') };
        openV2Agent('a1', 'ai'); openV2Agent('a1', 'personality');
        await until(() => sheetSession.editLoaded && $('editContent').value === 'Practice is on Saturday.' && !$('editSaveBtn').disabled);
        $('editContent').value = 'Practice is on Saturday at 5.';
        await answered(puts().length + 1, { body: { saved: true, revision: rev('e') } }, () => $('editSaveBtn').click());
        eq('the next Save is over the file as it is', puts().at(-1), { content: 'Practice is on Saturday at 5.', expectedRevision: rev('d') });
      } finally {
        window.__answer = {}; window.__confirms = []; delete window.__override[memory];
        $('editFile').value = 'SOUL.md'; sheetSession.editLoaded = null; v2Close();
      }
    },
    savesNameTheSetupFieldsLeftOut: async () => {
      // HB-2110: a text saved without the {{key}} of a setup field says so, from the file editor, the description, the
      // Files tab's upload; and a "Merge + Push" that merged and did not push says why.
      const a1 = '/v1/agents/a1', soul = a1 + '/files/SOUL.md';
      const left = 'no longer uses the setup field {{town}} (The town you shop in): a new value for it will not reach that text.';
      const said = (text) => until(() => $('toastBox').textContent.includes(text));
      try {
        window.__override[soul] = { name: 'SOUL.md', content: 'They shop in Springfield.', revision: 'a'.repeat(64) };
        openV2Agent('a1', 'personality'); $('editFile').value = 'SOUL.md'; await loadEditFile();
        window.__answer = { ['PUT ' + soul]: [{ body: { saved: true, revision: 'b'.repeat(64), warning: 'SOUL.md ' + left } }] };
        $('editContent').value = 'They shop in Springfield. Keep it cheap.';
        $('editSaveBtn').click();
        await said('SOUL.md saved, but ⚠ SOUL.md ' + left);
        window.__answer = { ['PATCH ' + a1]: [{ body: { ...v2Find('a1'), warning: 'The description ' + left } }] };
        $('editDesc').value = 'Plans meals in Springfield';
        $('descBtn').click();
        await said('Description saved, but ⚠ The description ' + left);
        window.__override[a1 + '/fs'] = { path: '', entries: [] };
        openV2Agent('a1', 'files');
        await until(() => $('v2UploadNote'));
        window.__answer = { ['PUT ' + a1 + '/fs/file']: [{ body: { ok: true, path: '', name: 'SOUL.md', size: 9, warning: 'SOUL.md ' + left } }] };
        await v2UploadFiles('a1', v2FilesPath.get('a1') ?? '', [new File(['You help.'], 'SOUL.md')]);
        const note = $('v2UploadNote');
        ok('the upload says it too: ' + note.textContent, note.textContent.includes('1 of 1 uploaded.') && note.textContent.includes('⚠ SOUL.md ' + left) && !note.hidden);
        v2Close();
        window.__override[a1 + '/proposals'] = { proposals: [{ id: 'pr-1', childName: 'Garden Helper', createdAt: new Date().toISOString(), text: 'Buy rice in bulk.' }] };
        await openProposals('a1', 'Test Agent');
        const why = 'Nothing was pushed. Its SOUL.md no longer uses {{town}} (The town you shop in).';
        window.__answer = { ['POST ' + a1 + '/proposals/pr-1/resolve']: [{ body: { merged: true, pushed: 0, pushError: why } }] };
        (await until(() => byText('#proposalsList button', 'Merge + Push to children'))).click();
        await said("Merged into the master's AGENTS.md, but not pushed to the children: " + why);
      } finally {
        window.__answer = {}; window.__confirms = [];
        for (const k of [soul, a1 + '/fs', a1 + '/proposals']) delete window.__override[k];
        if ($('proposalsDlg').open) $('proposalsDlg').close();
        if (v2AgentDlg.open) v2Close();
        v2FilesPath.delete('a1');
      }
    },
  });
