  // An agent's files (made-up data): the editor and a newer read, snapshots and a revert that runs in the background,
  // the viewer's links and pictures at the public address.
  Object.assign(T, {
    revertSnapshotInBackground: async () => {
      window.__override['/v1/agents/a1/snapshots'] = [{ id: 's2', label: 'before the trip', createdAt: new Date().toISOString(), files: ['SOUL.md', 'AGENTS.md', 'MEMORY.md'], reason: 'manual' }];
      window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'old soul' };
      const op = { id: 'op_rv1', agentId: 'a1', kind: 'snapshot-restore', title: 'Reverting to a snapshot', status: 'running', requestedAt: new Date().toISOString() };
      window.__answer = { 'POST /v1/agents/a1/snapshots/s2/restore': [{ status: 202, body: { operation: op } }] };
      const reads = () => calls('GET', /\/v1\/agents\/a1\/files\/SOUL\.md$/).length;
      try {
        editAgentId = 'a1'; $('editFile').value = 'SOUL.md';
        await loadEditFile(); await loadSnapshots();
        ok('loaded first', $('editContent').value === 'old soul' && !$('editSaveBtn').disabled);
        const before = reads();
        const btn = await until(() => [...document.querySelectorAll('#snapList button')].find((b) => b.textContent === 'Revert' && /s2/.test(b.getAttribute('data-on-click-args'))));
        btn.click();
        await until(() => $('editErr').textContent.includes('reloads when it is done'));
        eq('not read again while it runs', reads(), before);
        ok('Save is off until it has been read again', $('editSaveBtn').disabled && editLoaded === null);
        ok('followed', v2Ops.has('op_rv1'));
        // It ends: the editor reads the reverted text, and Save is back.
        window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'reverted soul' };
        window.__answer['GET /v1/operations/op_rv1'] = [{ body: { ...op, status: 'succeeded', outcome: 'Reverted SOUL.md, AGENTS.md, MEMORY.md.', finishedAt: new Date().toISOString() } }];
        await v2OpTick();
        await until(() => $('editContent').value === 'reverted soul');
        ok('Save is back on', !$('editSaveBtn').disabled && editLoaded?.file === 'SOUL.md');
        ok('the hook ran once and is gone', !v2OpEnds.has('op_rv1'));
      } finally {
        window.__answer = {}; v2Ops.clear(); v2OpEnds.clear();
        for (const k of ['/v1/agents/a1/snapshots', '/v1/agents/a1/files/SOUL.md']) delete window.__override[k];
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
        editAgentId = 'a1'; $('editFile').value = 'SOUL.md';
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
        ok('Save stays off while it reverts', $('editSaveBtn').disabled && editLoaded === null);
        ok('and says so', $('editErr').textContent.includes('reloads when it is done'));
        // It ends: read again, Save back.
        window.__override['/v1/agents/a1/files/AGENTS.md'] = { content: 'reverted agents' };
        window.__answer['GET /v1/operations/op_rv2'] = [{ body: { ...op, status: 'succeeded', outcome: 'Reverted SOUL.md, AGENTS.md.', finishedAt: new Date().toISOString() } }];
        await v2OpTick();
        await until(() => $('editContent').value === 'reverted agents');
        ok('Save is back on after it ends', !$('editSaveBtn').disabled && editLoaded?.file === 'AGENTS.md');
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
        editAgentId = 'a1'; $('editFile').value = 'SOUL.md';
        h.once(/\/v1\/agents\/a1\/files\/SOUL\.md$/);
        const first = loadEditFile();
        await until(() => h.held.length === 1);
        $('editFile').value = 'MEMORY.md'; await loadEditFile();
        window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'current soul' };
        $('editFile').value = 'SOUL.md'; await loadEditFile();
        $('editContent').value = 'current soul, edited';
        window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'older soul' };
        await h.free(); await first;
        eq('the edit stays', $('editContent').value, 'current soul, edited');
        ok('and Save is on, for SOUL.md', !$('editSaveBtn').disabled && editLoaded?.file === 'SOUL.md');
      } finally {
        await h.free();
        for (const k of ['/v1/agents/a1/files/SOUL.md', '/v1/agents/a1/files/MEMORY.md']) delete window.__override[k];
        $('editFile').value = 'SOUL.md'; editLoaded = null;
      }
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
        try { v2Close(); } catch {}
      }
    },
    editorAsksBeforeAnotherFile: async () => {
      // HB-0936: an unsaved SOUL.md edit, then MEMORY.md picked: asked first. No keeps the edit, on SOUL.md; yes opens MEMORY.md.
      const sel = $('editFile'), box = $('editContent');
      const pick = (file) => { sel.value = file; sel.dispatchEvent(new Event('change', { bubbles: true })); };
      window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'saved soul' };
      window.__override['/v1/agents/a1/files/MEMORY.md'] = { content: 'saved memory' };
      try {
        editAgentId = 'a1'; sel.value = 'SOUL.md'; await loadEditFile();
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
        eq('No: the edit stays, on SOUL.md', [box.value, sel.value, editLoaded?.file], ['saved soul, edited', 'SOUL.md', 'SOUL.md']);
        eq('and the other file is not read', calls('GET', /\/v1\/agents\/a1\/files\/MEMORY\.md$/).length, reads);
        ok('Save is still on, for SOUL.md', !$('editSaveBtn').disabled);
        window.__confirmAnswer = true;
        pick('MEMORY.md');
        await until(() => box.value === 'saved memory' && editLoaded?.file === 'MEMORY.md');
        eq('asked again, then let go', window.__confirms.length, 2);
      } finally {
        window.__confirmAnswer = true; window.__confirms = [];
        for (const k of ['/v1/agents/a1/files/SOUL.md', '/v1/agents/a1/files/MEMORY.md']) delete window.__override[k];
        sel.value = 'SOUL.md'; editLoaded = null; editAgentId = null;
      }
    },
  });
