  // HB-1283 (and the w15 build batch): a block of its own, so a batch adding scenarios beside it merges cleanly.
  Object.assign(T, {
    consoleWorkerStopsLaunch: async () => {
      const a = v2Find('a1'), check = consoleWorkerProblem, checked = [];
      const access = '/v1/agents/a1/console/access', pending = '/v1/agents/a1/console/pending';
      try {
        if (consoleDlg.open) closeConsole();
        window.__override[access] = { role: 'owner', console: 'identity' };
        window.__override[pending] = { pending: 0 };
        await openGateway(a.id, a.slug);
        ok('the existing tab is on chat', $('consoleFrame').getAttribute('src').includes('/console-ui/chat'));
        consoleWorkerProblem = async id => { checked.push(id); return 'Close all Hatchabot tabs and reopen Hatchabot.'; };
        const closed = () => new Promise(resolve => consoleDlg.addEventListener('close', resolve, { once: true }));
        const cachedClosed = closed();
        await openGateway(a.id, a.slug, 'voice-settings');
        ok('a cached tab cannot navigate to settings', !consoleDlg.open && $('consoleFrame').getAttribute('src') === 'about:blank');
        await cachedClosed;
        const newClosed = closed();
        await openGateway(a.id, a.slug);
        ok('a new owner launch stays closed', !consoleDlg.open);
        await newClosed;
        window.__override[access] = { role: 'guest', console: 'identity', session: 'agent:book-club:guest:fixture' };
        await openWebChat(a.id);
        ok('a guest launch stays closed', !consoleDlg.open && $('consoleFrame').getAttribute('src') === 'about:blank');
        eq('each launch checked its agent', checked, [a.id, a.id, a.id]);
      } finally {
        consoleWorkerProblem = check;
        if (consoleDlg.open) closeConsole();
        delete window.__override[access]; delete window.__override[pending];
      }
    },
    consoleLaunchAfterUpgrade: async () => {
      seenReply('a1');
      const a = v2Find('a1'), session = 'agent:' + a.slug + ':main', guestSession = 'agent:' + a.slug + ':guest:fixture';
      const old = [session, guestSession].map(key => '/v1/agents/a1/ui/chat?session=' + encodeURIComponent(key));
      const fixture = document.createElement('iframe');
      const origin = 'http://127.0.0.1:18765'; // loopback inside the throwaway Chrome container
      let receive;
      const result = new Promise(resolve => {
        receive = event => { if (event.origin === origin && event.source === fixture.contentWindow) resolve(event.data); };
      });
      window.addEventListener('message', receive);
      try {
        window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
        window.__override['/v1/agents/a1/console/pending'] = { pending: 0 };
        if (consoleDlg.open) closeConsole();
        await openGateway(a.id, a.slug, 'chat');
        const launch = () => $('consoleFrame').getAttribute('src').split('#')[0];
        const launches = [launch()];
        closeConsole();
        await openGuestConsole(a, guestSession, latest('console'));
        launches.push(launch());
        fixture.hidden = true;
        fixture.src = origin + '/check.html#' + encodeURIComponent(JSON.stringify({ old, launches }));
        document.body.append(fixture);
        const report = await Promise.race([result, sleep(120000).then(() => ({ error: 'The HTTP cache fixture did not answer.' }))]);
        ok(report.error || 'both launches navigate past fresh cached plugin pages', report.passed);
      } finally {
        window.removeEventListener('message', receive);
        fixture.remove();
        if (consoleDlg.open) closeConsole();
        delete window.__override['/v1/agents/a1/console/access'];
        delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleReadableOnItsChatIsRead: async () => {
      seenReply('a1');
      // HB-1283, the case consoleMovedOffItsChatIsNotRead could not run: a console this page may read, at its chat's
      // address, marks the chat read. This page runs from file://, where no page at a /console-ui/chat path is this one's to
      // read; a srcdoc page is, and it is moved to its chat's address in itself (#/console-ui/chat), as the console moves about
      // in itself: consoleChatShown goes by where a page it may read is now. Off its chat first, where nothing is marked.
      const seen = () => calls('POST', /\/v1\/agents\/a1\/seen$/).length;
      const committed = () => { try { void $('consoleFrame').contentWindow.location.href; return false; } catch { return true; } };
      const a = v2Find('a1'), slug = a.slug, unread = a.unread;
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 0 };
      try {
        await loadMyAccount();
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        await openGateway('a1', slug);
        await until(() => $('consoleCover').hidden && committed(), 120000);
        ok('given its chat', /\/console-ui\/chat/.test($('consoleFrame').getAttribute('src')));
        $('consoleFrame').srcdoc = '<main><h1>Made-up chat</h1><p>A made-up reply about the seed library.</p></main>';
        await until(() => { try { return $('consoleFrame').contentWindow.location.href === 'about:srcdoc'; } catch { return false; } }, 20000);
        a.unread = true;
        const n = seen();
        consoleSeenTick();
        eq('a page this one reads, not at its chat: not marked read', seen() - n, 0);
        $('consoleFrame').contentWindow.location.hash = '/console-ui/chat';
        eq('the page is at its chat now, and this one reads it', $('consoleFrame').contentWindow.location.href, 'about:srcdoc#/console-ui/chat');
        consoleSeenTick();
        eq('a page this one reads, at its chat: marked read', seen() - n, 1);
        ok('its tile is read too', v2Find('a1').unread === false);
      } finally {
        $('consoleFrame')?.removeAttribute('srcdoc');
        if (consoleDlg.open) closeConsole();
        consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
        v2Find('a1').unread = unread;
      }
    },
  });
  Object.assign(T, {
    cardLeavingRecommendedJoinsAlerts: async () => {
      // HB-1458: a cost card under Usage → Recommended that leaves it (its agent archived, Not now) keeps its id: it is
      // drawn under Alerts at once, not only when something else changes. Made-up card.
      const card = { confirmId: 'rec-leaves', tool: 'set_model', agentId: 'a1', risk: 'disruptive', source: 'agent', summary: 'Set "Homework Helper" model: claude-sonnet-5 → claude-haiku-4-5' };
      const listed = () => [...document.querySelectorAll('#v2PropList > div')].filter((d) => d.textContent.includes('Set "Homework Helper" model'));
      try {
        window.__override['/v1/proposals'] = { pending: [{ ...card, recommended: true }], recent: [] };
        v2PropSig = '';
        await loadProposals();
        eq('under Recommended: not in the home list', listed().length, 0);
        window.__override['/v1/proposals'] = { pending: [card], recent: [] };
        await loadProposals();
        eq('the count says one', $('v2PropCount').textContent, '1');
        eq('and the card is there', listed().length, 1);
        ok('the section is shown', !$('v2Proposals').hidden);
      } finally {
        delete window.__override['/v1/proposals'];
        v2PropSig = '';
        await loadProposals();
      }
    },
    aCardWhoseAnswerFailedCanBeAnsweredAgain: async () => {
      // HB-2154: Confirm that failed, or whose second factor was not given, took the card's buttons away, and no later look
      // put them back: the server still listed it, so it was not drawn anew. Made-up card.
      const card = { confirmId: 'c-again', summary: '🗑 Delete the task "Weekly menu"', risk: 'careful' }, confirm = 'POST /v1/proposals/c-again/confirm';
      const shown = () => [...document.querySelectorAll('#v2PropList > div')].find((d) => d.textContent.includes('Weekly menu'));
      const buttons = () => [...shown().querySelectorAll('button')].map((b) => b.textContent + (b.disabled ? ' (off)' : ''));
      const press = (word) => [...shown().querySelectorAll('button')].find((b) => b.textContent.includes(word)).click();
      const both = ['✖ Cancel', '✅ Confirm'], pub = appConfig.publicAddress;
      window.__override['/v1/second-factor'] = { factors: [{ id: 'sf-1', kind: 'totp' }], backupCodes: 3, need: 'yes', methods: ['totp', 'backup'], passkeyHere: false };
      window.__override['/v1/proposals'] = { pending: [card], recent: [] };
      try {
        v2PropSig = ''; await loadProposals();
        window.__answer = { [confirm]: [{ status: 502, body: { error: 'Bad gateway' } }, { status: 503, body: { error: 'Restarting' } }] };
        for (const why of ['Bad gateway', 'Restarting']) {
          press('Confirm');
          await until(() => shown().textContent.includes('⚠ ' + why));
          await loadProposals(); // a later look: it still waits
          eq('failed: it can still be answered', buttons(), both);
        }
        ok('the last reason only: ' + shown().textContent, !shown().textContent.includes('Bad gateway'));
        appConfig.publicAddress = true;
        window.__answer = { [confirm]: [{ status: 401, body: { error: 'second factor required', secondFactor: 'step-up' } }] };
        press('Confirm');
        await until(() => sfDlg.open);
        [...sfDlg.querySelectorAll('button')].find((b) => b.textContent.includes('Cancel')).click();
        await until(() => shown().textContent.includes('The second factor was not given'));
        await loadProposals();
        eq('no second factor given: it can still be answered', buttons(), both);
        appConfig.publicAddress = pub;
        window.__answer = { [confirm]: [{ body: { done: true, text: '✅ Done.' } }] };
        press('Confirm');
        await until(() => shown().textContent.includes('✅ Done.'));
        eq('done: no buttons, and no reason left', [buttons(), shown().textContent.includes('⚠')], [[], false]);
      } finally {
        sfDrop(); appConfig.publicAddress = pub; window.__answer = {};
        delete window.__override['/v1/proposals']; delete window.__override['/v1/second-factor'];
        v2PropSig = ''; await loadProposals();
      }
    },
    imageCopyFollowsOnlyACopyUnderWay: async () => {
      // HB-1307: a runner's image copy is followed only while the answer says one is under way (done: false). An answer
      // of another shape was read every 3 s for the page's life. Made-up runner.
      const K = '/v1/hosts/r9/install-image';
      window.__override['/v1/hosts/r9/ping'] = { reachable: true, serverVersion: '29.6.2', hasImage: true, imageVersion: '2026.9.8', currentVersion: '2026.9.8' };
      const reads = () => calls('GET', /^\/v1\/hosts\/r9\/install-image$/).length;
      try {
        for (const odd of [{ startedAt: 'now', bytes: 5 }, { error: 'made up' }, { done: 'no' }]) {
          window.__override[K] = odd;
          const before = reads();
          let over = false;
          const following = followImageCopy('r9').then(() => { over = true; });
          await sleep(300);
          ok('an answer that is no copy under way is not followed: ' + JSON.stringify(odd), over && !imageCopyFollowing.has('r9'));
          eq('read once', reads() - before, 1);
          await following;
          // Nor does a check of the runner start following it.
          await pingHost('r9'); await sleep(50);
          ok('nor from a check of the runner', !imageCopyFollowing.has('r9'));
        }
        // A copy under way still is: a check of the runner finds it and follows it, and it is read again while it copies
        // (the check's read, the follower's, and one 3 s on).
        window.__override[K] = { startedAt: 'now', bytes: 1e9, total: 2e9, done: false };
        const before = reads();
        await pingHost('r9');
        ok('a check of the runner follows a copy under way', imageCopyFollowing.has('r9'));
        try { await until(() => reads() >= before + 3, 8000); } catch { throw new Error('not read again while it copies: ' + (reads() - before) + ' reads'); }
        ok('and still follows it', imageCopyFollowing.has('r9'));
        window.__override[K] = { startedAt: 'now', bytes: 2e9, total: 2e9, done: true, ok: true };
        await until(() => !imageCopyFollowing.has('r9'), 8000);
        ok('followed to its end', true);
      } finally {
        delete window.__override[K]; delete window.__override['/v1/hosts/r9/ping'];
      }
    },
    sheetBudgetReadsDrawTheNewest: async () => {
      budgetReply('a1');
      spendAlertReply('a1');
      // HB-1308: on an agent's Usage tab, its step saved and then its limit, the two reads answered in either order: only
      // the newest is drawn, and both boxes saved show what the server keeps (as All budgets does since HB-1051).
      const month = new Date().toISOString().slice(0, 7);
      const body = (every, usd) => ({ month, tz: 'UTC', agents: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING', billing: 'api', spent: 4, lastMonth: 3, monthlyNow: 6, suggested: 10,
        ...(usd ? { budget: { scope: 'a1', usd, atLimit: 'warn', month, spent: 4, pct: Math.round(400 / usd), level: 0, resetsOn: 'next 1st' } } : {}),
        ...(every ? { alertEvery: { every, month, spent: 4, passed: 0, next: every } } : {}) }] });
      const f = (id) => document.querySelector('#v2BudgetRow [id="' + id + '"]');
      const h = heldReads('/v1/budgets');
      // Each save reads the list again: here, and in All budgets too when that is open.
      const save = async (box, value) => {
        const n = h.waiting.length, reads = $('budgetsBody') && $('budgetsDrawer')?.open ? 2 : 1;
        f(box).value = String(value);
        f(box).closest('.bg-form').querySelector('button').click();
        await until(() => h.waiting.length === n + reads);
        return h.waiting.slice(n);
      };
      const answer = (group, b) => { for (const w of group) w.answer(b); };
      try {
        openV2Agent('a1', 'usage');
        await until(() => h.waiting.length >= 1);
        answer(h.waiting.splice(0), body(0, 20));
        await until(() => f('bgUsd_a1'));
        // The step, then the limit; the step's read, begun before the limit was saved, lands last.
        let a = await save('bgStep_a1', 9), b = await save('bgUsd_a1', 60);
        answer(b, body(9, 60)); await sleep(100);
        answer(a, body(9, 20)); await sleep(100);
        h.waiting.length = 0;
        eq("the limit keeps what was saved, not the older read's", [f('bgUsd_a1').value, f('bgUsd_a1').defaultValue], ['60', '60']);
        eq('and the step', [f('bgStep_a1').value, f('bgStep_a1').defaultValue], ['9', '9']);
        // The other order: the newest drawn shows both as the server keeps them.
        a = await save('bgStep_a1', 12); b = await save('bgUsd_a1', 70);
        answer(a, body(12, 60)); await sleep(100);
        answer(b, body(12, 70)); await sleep(100);
        h.waiting.length = 0;
        eq('both as kept, as drawn', [f('bgStep_a1').value, f('bgStep_a1').defaultValue, f('bgUsd_a1').value, f('bgUsd_a1').defaultValue], ['12', '12', '70', '70']);
      } finally {
        h.end();
        v2Close();
      }
    },
    deleteInterruptedRecipeImage: async () => {
      const path = '/v1/runtime/images', tag = 'hatchabot-runtime:2026.9.9-plus-jq';
      const remove = path + '/' + encodeURIComponent(tag);
      const temporary = { tag, exists: false, checkOnly: true, isDefault: true, pinned: [], classes: [] };
      const showTemporary = async () => {
        window.__override[path] = { unpinned: [], tags: [temporary] };
        await openAiDlg('images');
        return until(() => [...$('rtList').querySelectorAll('tr')].find(r => r.textContent.includes('interrupted build')));
      };
      try {
        const row = await showTemporary();
        eq('only Delete is available for the temporary image', [...row.querySelectorAll('button')].map(b => b.textContent), ['🗑']);
        window.__answer['DELETE ' + remove] = [
          { status: 200, body: { removed: tag } },
          { status: 409, body: { error: 'The final image has appeared.' } },
        ];
        window.__override[path] = { unpinned: [], tags: [] };
        row.querySelector('button').click();
        await until(() => $('rtList').textContent.includes('No runtime image'));

        aiDlg.close();
        const stale = await showTemporary();
        window.__override[path] = { unpinned: [], tags: [{ ...temporary, exists: true, checkOnly: false, openclawVersion: '2026.9.9' }] };
        stale.querySelector('button').click();
        await until(() => $('rtErr').textContent.includes('The final image has appeared.'));
        eq('both deletes requested temporary cleanup', calls('DELETE', /runtime\/images\//).map(c => c.url),
          [remove + '?checkOnly=1', remove + '?checkOnly=1']);
        aiDlg.close();
        await openAiDlg('images');
        await until(() => $('rtList').textContent.includes('default on this machine'));
        ok('the published default is shown after refresh', !$('rtList').textContent.includes('interrupted build'));
      } finally {
        delete window.__override[path];
        delete window.__answer['DELETE ' + remove];
        if (aiDlg.open) aiDlg.close();
      }
    },
    runtimeTabSaysTheLastBaseBuild: async () => {
      // HB-1510: Settings → Advanced → Runtime images says how the last base image build ended until another starts,
      // a restart's cut-off words among them; before any build since the start, nothing. Made-up builds.
      const K = '/v1/runtime/build', line = () => $('rtBuildLog');
      const shown = async (answer) => {
        window.__override[K] = answer;
        if (aiDlg.open) aiDlg.close();
        const mark = calls('GET', /^\/v1\/runtime\/build$/).length;
        await openAiDlg('runtime');
        await until(() => calls('GET', /^\/v1\/runtime\/build$/).length > mark);
        await sleep(100);
        return line().hidden ? '' : line().textContent.replace(/\s+/g, ' ').trim();
      };
      const cut = 'The default base image build for OpenClaw 2026.9.8 was cut off by a restart, so it was not made the fleet default. If it got to its end, it is kept as hatchabot-runtime:2026.9.8 (Settings → Advanced → Runtime images): try it on an agent, then promote it. If it is not there, build it again.';
      try {
        let said = await shown({ running: false, candidate: false, version: '2026.9.8', startedAt: '2026-11-24T10:00:00.000Z', ok: false, error: cut, log: '' });
        ok('a build a restart cut off is said, in its words: ' + said, said.startsWith('⚠ The last base image build (OpenClaw 2026.9.8, started ') && said.endsWith('did not go through: ' + cut));
        said = await shown({ running: false, candidate: true, version: '2026.9.9', startedAt: '2026-11-25T09:30:00.000Z', ok: false, error: 'The build ran past its time limit of 90 minutes and was stopped.', log: '' });
        ok('a failed one too: ' + said, said.includes('(OpenClaw 2026.9.9, started ') && said.endsWith('did not go through: The build ran past its time limit of 90 minutes and was stopped.'));
        said = await shown({ running: false, candidate: true, version: '2026.9.9', startedAt: '2026-11-25T09:30:00.000Z', ok: true, log: '' });
        ok('one that finished: ' + said, said.startsWith('✓ The last base image build (OpenClaw 2026.9.9, started ') && said.endsWith(') finished.'));
        said = await shown({ running: true, candidate: true, version: '2026.9.9', startedAt: '2026-11-25T09:30:00.000Z', log: '' });
        eq('one running', said, 'Building an image for OpenClaw 2026.9.9…');
        // It ends while a read fails: the next one is still asked, and says so (HB-1624).
        const before = window.__answer;
        window.__answer = { ...before, ['GET ' + K]: [{ status: 503, body: { error: 'Restarting, for the test.' } }] };
        window.__override[K] = { running: false, candidate: true, version: '2026.9.9', startedAt: '2026-11-25T09:30:00.000Z', ok: true, log: '' };
        await until(() => line().textContent.includes('finished.'), 10_000);
        ok('a read that failed is not the last: ' + line().textContent, line().textContent.replace(/\s+/g, ' ').trim().endsWith(') finished.'));
        // Refused for good (not the machine's owner), it is not asked again.
        window.__answer = { ...before, ['GET ' + K]: [{ status: 403, body: { error: 'Not yours, for the test.' } }] };
        const asked = () => calls('GET', /^\/v1\/runtime\/build$/).length, n = asked();
        pollBaseBuild();
        await sleep(3400);
        eq('a refusal is the last read', asked(), n + 1);
        window.__answer = before;
        rtBuildPoll?.();
        eq('none since the start: nothing', await shown({ running: false, candidate: true, log: '' }), '');
      } finally {
        rtBuildPoll?.();
        delete window.__override[K];
        if (aiDlg.open) aiDlg.close();
      }
    },
    machineLineKeptReadingAges: async () => {
      // HB-1304: a machine reading kept after a failed read says it is from the last good read, and the kept backup
      // ages: three days on, with every read failing, the set of yesterday is three days older. Made-up machines.
      // What the clock moved is put back at the end: v2LoadMachine notes its read at the time it ends, and the
      // home screen its last icon try, and noted three days ahead every later read waited for them (HB-1490's kind).
      const realNow = Date.now, owner = myAccount.hostOwner, was = v2MachineInfo, wasAt = v2MachineAt, wasIcons = v2IconTry;
      // Yesterday on this machine's own calendar, as the page reads a set's date (local midnight): a UTC date was
      // today's west of UTC in the evening, and the day before east of it in the morning.
      const two = (x) => String(x).padStart(2, '0');
      const day = (n) => { const d = new Date(realNow()); d.setDate(d.getDate() - n); return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()); };
      window.__override['/v1/hosts'] = [{ id: 'h1', name: 'This machine', kind: 'local', hostname: 'home-box', agentCount: 3 }, { id: 'h2', name: 'Laptop runner', kind: 'cloud', agentCount: 2, reachable: false }];
      window.__override['/v1/backups'] = { backups: [{ date: day(1), hasKey: true, hasDb: true, complete: true, sizeBytes: 1024, volumes: [] }], keepDays: 14, missing: [] };
      window.__override['/v1/runtime'] = { imageVersion: '2026.9.6', upgradeAvailable: false };
      const line = () => $('v2Machine').textContent.replace(/\s+/g, ' ');
      const alert = (k) => v2MachineAlerts().find((x) => x.key.startsWith(k + ':'))?.why ?? '';
      myAccount.hostOwner = true;
      try {
        await v2LoadMachine(true);
        ok('read: nothing said kept: ' + line(), !line().includes('last good read') && !alert('backup'));
        // A day old, give or take the hour a clock change moves; three days on it is three days older, and late.
        const first = v2MachineInfo.backup.ageDays, aged = first + 3;
        ok('read: the set is about a day old: ' + first, first >= 0 && first <= 1);
        Date.now = () => realNow() + 3 * 864e5;
        window.__answer = { 'GET /v1/hosts': [{ status: 500, body: { error: 'Down, for the test.' } }], 'GET /v1/backups': [{ status: 500, body: {} }], 'GET /v1/runtime': [{ reject: 'Failed to fetch' }] };
        await v2LoadMachine(true);
        ok('the kept backup has aged: ' + line(), line().includes('(' + aged + 'd ago)') && line().includes('the latest is ' + aged + ' days old'));
        ok('each kept part says it is from the last good read: ' + line(), (line().match(/from the last good read, 3d ago/g) ?? []).length === 4);
        ok('and the Alerts say so too: ' + alert('backup'), alert('backup').includes('the latest is ' + aged + ' days old (from the last good read, 3d ago)'));
        ok('the runner too: ' + alert('runner-down'), alert('runner-down').endsWith('until it is back (from the last good read, 3d ago)'));
        // Read again: taken as it comes, nothing said kept.
        window.__answer = {};
        await v2LoadMachine(true);
        ok('read again: ' + line(), !line().includes('last good read'));
      } finally {
        Date.now = realNow;
        window.__answer = {}; myAccount.hostOwner = owner;
        for (const k of ['/v1/hosts', '/v1/backups', '/v1/runtime']) delete window.__override[k];
        v2MachineInfo = was; v2MachineAt = wasAt; v2IconTry = wasIcons; v2PaintMachine();
      }
      ok('no read time is left ahead of the clock', v2MachineAt <= Date.now() && v2IconTry <= Date.now());
    },
    listDrawsBeforeTheKnocks: async () => {
      // HB-1303: the poll's knock read (/v1/pending, slow on a cold cache) no longer holds up the list: the list is drawn
      // at once, and the knocks when their read lands; the refresh still ends with them.
      const chat = agents.find((a) => a.state === 'RUNNING' && v2ChannelKinds(a).length && v2Mine(a) && !a.ops);
      ok('a chat agent in the stub', !!chat);
      const list = await (await fetch('/v1/agents')).json();
      const renamed = 'Renamed While Knocks Load';
      const h = heldReads('/v1/pending');
      const joins = () => $('v2JoinList')?.textContent.replace(/\s+/g, ' ') ?? '';
      try {
        window.__override['/v1/agents'] = list.map((a) => (a.id === chat.id ? { ...a, name: renamed } : a));
        pairTick = 0;
        let over = false;
        const poll = refresh(false).then(() => { over = true; });
        await until(() => h.waiting.length === 1);
        await until(() => tile(renamed));
        ok('drawn while the knocks are still read, and the refresh waits for them', !over && !joins().includes('Maria'));
        h.waiting.shift().answer([{ agentId: chat.id, agentName: renamed, kind: 'telegram', code: 'K7', channelUserId: 'u-K7', telegramId: 'u-K7', username: 'maria', firstName: 'Maria' }]);
        await poll;
        ok('the knock drawn when it lands: ' + joins().slice(0, 160), joins().includes('Maria wants to talk to ' + renamed));
      } finally {
        h.end();
        delete window.__override['/v1/agents'];
        pairings = {}; pairTick = 0;
        await refresh(false);
      }
    },
    localDefaultModelListedOnce: async () => {
      // HB-1423: a local source's default model named with no tag is Ollama's :latest of it: listed once, as it is set.
      await openAiDlg('ai');
      const p = profiles.find((x) => x.mine !== false);
      const saved = { vendor: p.vendor, model: p.model, avail: availableModels[p.id] };
      const listed = () => [...$('aiModel-' + p.id).options].map((o) => o.value);
      try {
        p.vendor = 'local'; p.model = 'llama3';
        availableModels[p.id] = ['llama3:latest', 'mistral:7b', 'qwen3:8b'];
        renderAiList();
        eq('llama3 once, by the name set', listed(), ['llama3', 'mistral:7b', 'qwen3:8b']);
        eq('and chosen', $('aiModel-' + p.id).value, 'llama3');
        // Another tag is another model.
        p.model = 'llama3:8b';
        renderAiList();
        eq('another tag is another model', listed(), ['llama3:8b', 'llama3:latest', 'mistral:7b', 'qwen3:8b']);
        // Not a local source: names are taken as they are.
        p.vendor = 'anthropic'; p.model = 'claude-sonnet-5';
        availableModels[p.id] = ['claude-sonnet-5:latest', 'claude-opus-4-10'];
        renderAiList();
        eq('another kind of source is left alone', listed(), ['claude-opus-4-10', 'claude-sonnet-5', 'claude-sonnet-5:latest']);
      } finally {
        Object.assign(p, { vendor: saved.vendor, model: saved.model }); availableModels[p.id] = saved.avail;
        renderAiList(); aiDlg.close();
      }
    },
    fleetUsageSaysItsPractice: async () => {
      // HB-1275: the fleet's Usage says how much of the last 24 hours was skill practice, counted in its figures, as an
      // agent's own Usage does; nothing when there was none. Made-up figures.
      const K = '/v1/usage/periods', now = Date.now();
      const view = (practice) => ({ period: 'day', from: new Date(now - 864e5).toISOString(), to: new Date(now).toISOString(), bucketMinutes: 60, buckets: [],
        agents: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING', tokens: 90_000, requests: 12, limited: 0, failed: 0, billing: 'api', cost: null }],
        totals: { tokens: 90_000, requests: 12, limited: 0, failed: 0 }, byBilling: { api: 90_000 }, cost: null, alerts: [], ...(practice ? { practice } : {}) });
      const opened = async () => {
        if (fleetUsageDlg.open) fleetUsageDlg.close();
        // The last open's page stays while it reads: drawn from this read, the mark is gone.
        $('fleetUsageBody').innerHTML = '';
        openFleetUsage();
        await until(() => document.querySelector('#fleetUsageBody .spendchart'));
        return $('usagePractice')?.textContent.replace(/\s+/g, ' ').trim() ?? '';
      };
      try {
        window.__override[K] = view(null);
        eq('none: no line', await opened(), '');
        window.__override[K] = view({ runs: 2, calls: 7, tokens: 47_600, agents: 1 });
        eq('two runs', await opened(), '🧪 Last 24 hours: 2 practice runs · 48K tokens · 7 calls — counted in the figures here.');
        window.__override[K] = view({ runs: 1, calls: 1, tokens: 900, agents: 2 });
        const said = await opened();
        ok('by more than one agent: ' + said, said.startsWith('🧪 Last 24 hours: 1 practice run by 2 agents · 900 tokens · 1 call —'));
      } finally {
        delete window.__override[K];
        if (fleetUsageDlg.open) fleetUsageDlg.close();
      }
    },
    backupNamesUnreadableFolders: async () => {
      const key = '/v1/backups';
      const backups = [{ date: '2026-11-20', sizeBytes: 12, volumes: [], hasDb: false, hasKey: true, complete: false, finishedAt: '2026-11-20T04:00:00Z' }];
      window.__override[key] = { dir: '/backups', keepDays: 7, unreadable: ['2026-11-21'], backups };
      try {
        await openAiDlg('backups');
        const scope = $('bkDrillRow').previousElementSibling.textContent;
        ok('the schedule explains the older-set and extraction limits', scope.includes('only in an older set') && scope.includes('an archive unextracted'));
        const list = await until(() => $('bkList').textContent.includes('Could not read backup folders: 2026-11-21') && $('bkList').textContent);
        ok('the older readable set remains listed', list.includes('2026-11-20'));
        ok('the missing registry and run verdict are both visible', list.includes('no registry') && list.includes('incomplete (the run ended with a problem)'));
        window.__override[key] = { backups: [], unreadable: ['2026-11-22'] };
        await loadBackups();
        const empty = $('bkList').textContent;
        ok('the empty listing names the newly unreadable date', empty.includes('Could not read backup folders: 2026-11-22'));
        ok('the old warning and readable backup are gone', !empty.includes('2026-11-21') && !empty.includes('2026-11-20'));
      } finally {
        delete window.__override[key];
        if (aiDlg.open) aiDlg.close();
      }
    },
    backupSetSaysWhyIncomplete: async () => {
      // HB-1451 (1): an incomplete backup set says why, as its record has it; "the run did not finish" was said of every
      // set with no failed volume. Made-up sets.
      const set = (date, o) => ({ date, sizeBytes: 1024, hasDb: true, hasKey: true, complete: false, startedAt: date + 'T03:30:00Z', failedVolumes: [], orphans: [], volumes: [{ name: 'Homework Helper', agentId: 'a1', sizeBytes: 1024 }], ...o });
      window.__override['/v1/backups'] = { dir: '/backups', keepDays: 7, run: { status: 'idle' }, backups: [
        set('2026-11-24', { failedVolumes: ['agentclaw-homework-helper'], finishedAt: '2026-11-24T03:41:00Z' }),
        set('2026-11-23', { skipped: ['agentclaw-reading-list', 'agentclaw-soccer'], finishedAt: '2026-11-23T03:41:00Z' }),
        set('2026-11-22', { finishedAt: '2026-11-22T03:41:00Z' }),
        set('2026-11-21', {})] };
      try {
        await openAiDlg('backups');
        const list = await until(() => { const t = $('bkList').textContent.replace(/\s+/g, ' '); return t.includes('2026-11-21') ? t : null; });
        const of = (date) => list.slice(list.indexOf(date), list.indexOf(date) + 160);
        ok('a failed volume: ' + of('2026-11-24'), of('2026-11-24').includes('⚠ incomplete (1 agent failed)'));
        ok('runners that did not answer: ' + of('2026-11-23'), of('2026-11-23').includes('⚠ incomplete (2 left out: their runners did not answer)'));
        ok('a run that ended refusing: ' + of('2026-11-22'), of('2026-11-22').includes('⚠ incomplete (the run ended with a problem)'));
        ok('a run cut off: ' + of('2026-11-21'), of('2026-11-21').includes('⚠ incomplete (the run did not finish)'));
      } finally {
        delete window.__override['/v1/backups'];
        if (aiDlg.open) aiDlg.close();
      }
    },
    backupLeftOutWhileReplaced: async () => {
      // HB-1205: a volume left out while its files were replaced (a restore, an import, a move) is no failed archive:
      // the Backups list says how many were left out so, apart from those that failed, and the readiness table says
      // "files being replaced". Such a volume is in failedVolumes too, as the script writes it for older readers.
      const set = (date, o) => ({ date, sizeBytes: 1024, hasDb: true, hasKey: true, complete: false, startedAt: date + 'T03:30:00Z', finishedAt: date + 'T03:41:00Z', failedVolumes: [], orphans: [], volumes: [{ name: 'Homework Helper', agentId: 'a1', sizeBytes: 1024 }], ...o });
      window.__override['/v1/backups'] = { dir: '/backups', keepDays: 7, run: { status: 'idle' }, backups: [
        set('2026-11-25', { failedVolumes: ['agentclaw-reading-list'], replacing: ['agentclaw-reading-list'] }),
        set('2026-11-24', { failedVolumes: ['agentclaw-reading-list', 'agentclaw-soccer'], replacing: ['agentclaw-reading-list'] }),
        set('2026-11-21', { failedVolumes: ['agentclaw-soccer'], damaged: ['agentclaw-soccer'] }),
        // A record from before the list: its failed volume is a failure, as before.
        set('2026-11-23', { failedVolumes: ['agentclaw-soccer'] })] };
      window.__override['/v1/backups/readiness'] = { newestSet: '2026-11-25', newestFresh: true, staleDays: 2, canRestore: true,
        drill: { every: 'off', hours: { from: 5, to: 7 }, run: { status: 'idle' } },
        agents: [{ agentId: 'a2', name: 'Reading List', hostId: 'h1', status: 'stale',
          line: 'Its newest backup is from 2026-11-22 (4 days ago) — left out of the last 3 backups: its files were being replaced (a restore, an import or a move): the next backup takes it (2); its archive failed (1).',
          ownLatest: { date: '2026-11-22', ageDays: 4, sizeBytes: 2048, complete: true },
          leftOut: { count: 3, of: 3, asleep: 0, replacing: 2, failed: 1, missing: 0, other: 0 } }] };
      try {
        await openAiDlg('backups');
        const list = await until(() => { const t = $('bkList').textContent.replace(/\s+/g, ' '); return t.includes('2026-11-23') ? t : null; });
        const of = (date) => list.slice(list.indexOf(date), list.indexOf(date) + 160);
        ok('left out while replaced, not failed: ' + of('2026-11-25'), of('2026-11-25').includes('⚠ incomplete (1 left out while their files were replaced)') && !of('2026-11-25').includes('failed'));
        ok('one whose copy has a damaged database is not failed either (HB-2134): ' + of('2026-11-21'), of('2026-11-21').includes('⚠ incomplete (1 with a damaged database)'));
        ok('beside one that failed, each counted apart: ' + of('2026-11-24'), of('2026-11-24').includes('⚠ incomplete (1 agent failed, 1 left out while their files were replaced)'));
        ok('a record from before the list, as before: ' + of('2026-11-23'), of('2026-11-23').includes('⚠ incomplete (1 agent failed)'));
        const row = await until(() => document.querySelector('#bkReadyTable tbody tr'));
        const cells = [...row.querySelectorAll('td')].map((c) => c.textContent.replace(/\s+/g, ' ').trim());
        eq('the table says why it was left out', cells[2], '3 of 3 (files being replaced, failed)');
      } finally {
        clearTimeout(bkDrillTimer); bkDrillTimer = null;
        delete window.__override['/v1/backups']; delete window.__override['/v1/backups/readiness']; v2Readiness = null; v2ReadinessAt = 0;
        if (aiDlg.open) aiDlg.close();
      }
    },
  });
  Object.assign(T, {
    localAddListSkipsTheDefaultsTwin: async () => {
      // HB-1526: a local source's add-a-model list does not offer the :latest twin of its default model, as its
      // default-model list does not (HB-1423); another tag is another model, and another kind of source is left alone.
      await openAiDlg('ai');
      const p = profiles.find((x) => x.mine !== false);
      const saved = { vendor: p.vendor, model: p.model, models: p.models, avail: availableModels[p.id] };
      const adder = () => [...$('aiExtras-' + p.id).querySelectorAll('select[data-add] option')].map((o) => o.value).filter(Boolean);
      try {
        p.vendor = 'local'; p.model = 'llama3'; p.models = [];
        availableModels[p.id] = ['llama3:latest', 'llama3:8b', 'mistral:7b'];
        renderAiList();
        eq('no llama3:latest beside a default of llama3', adder(), ['llama3:8b', 'mistral:7b']);
        p.vendor = 'anthropic'; p.model = 'claude-sonnet-5';
        availableModels[p.id] = ['claude-sonnet-5:latest', 'claude-opus-4-10'];
        renderAiList();
        eq('another kind of source is left alone', adder(), ['claude-opus-4-10', 'claude-sonnet-5:latest']);
      } finally {
        Object.assign(p, { vendor: saved.vendor, model: saved.model, models: saved.models }); availableModels[p.id] = saved.avail;
        renderAiList(); aiDlg.close();
      }
    },
    queuedTelegramRenameSaidOnce: async () => {
      // HB-1268: a Telegram rename that Telegram has not taken yet is said once on the agent's Overview: by its notice,
      // with when it is tried again, not again in Overview's list under it. Its Telegram card, on another tab, still says
      // it is queued, beside the Sync name button it concerns, as a Discord card does. Made-up names.
      const at = new Date(Date.now() + 40 * 60000).toISOString();
      const list = await (await fetch('/v1/agents')).json();
      window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? Object.assign({}, x, { botNamePending: { name: 'Homework Helper', retryAt: at } }) : x);
      window.__override['/v1/agents/a1/channels'] = { imageSupports: ['discord'], spare: {}, channels: [
        { kind: 'telegram', displayName: 'Old Helper (@made_up_helper_bot)', botName: 'Old Helper', youAreLinked: true, rooms: { mode: 'members' }, people: [], pendingName: { name: 'Homework Helper', retryAt: at } },
        { kind: 'discord', displayName: 'Old Helper', botName: 'Old Helper', youAreLinked: true, rooms: { mode: 'off' }, people: [], servers: [], pendingName: { name: 'Homework Helper', retryAt: at } }] };
      const text = () => $('v2Pane').textContent.replace(/\s+/g, ' ');
      const count = (t, w) => t.split(w).length - 1;
      try {
        await refresh(false);
        openV2Agent('a1', 'overview');
        const over = await until(() => text().includes('Telegram still shows this bot under its old name') && text());
        eq('the notice, once', count(over, 'It becomes Homework Helper'), 1);
        ok("not again in Overview's list: " + over.slice(0, 400), !over.includes('Telegram rename to "Homework Helper" pending'));
        openV2Agent('a1', 'messaging');
        const tg = await until(() => { const c = document.querySelector('#v2Chans .v2chan'); return c && c.textContent.includes('Old Helper') && c.textContent.replace(/\s+/g, ' '); });
        ok('its Telegram card says it is queued, once: ' + tg.slice(0, 300), count(tg, 'Rename to “Homework Helper” queued.') === 1 && tg.includes('Sync name'));
        openV2Agent('a1', 'channels');
        const dc = await until(() => { const c = document.querySelector('#v2Chans .v2chan'); return c && c.textContent.includes('Old Helper') && c.textContent.replace(/\s+/g, ' '); });
        ok('a Discord card says its own: ' + dc.slice(0, 300), dc.includes('Rename to “Homework Helper” queued.'));
      } finally {
        v2Close();
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/channels'];
        await refresh(false);
      }
    },
    joinPageSaysWhenThereIsNothingToOpen: async () => {
      // HB-1279: a Telegram join to an agent with no bot says it has no bot yet, not that it isn't running; and a Discord
      // or Slack join whose app gave no link does not send them to a button "below" that is not there. Made-up names.
      const join = async (way, answer) => {
        window.__answer = { 'GET /v1/invites/srcdoc': [{ body: { valid: true, agentName: 'Homework Helper', channels: [way] } }],
          'POST /v1/join': [{ status: 201, body: { agentName: 'Homework Helper', channel: way.kind, channels: [way], ...answer } }] };
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:800px;background:#fff;z-index:99999';
        frame.srcdoc = window.__joinPage.replace('<head>', () => '<head><script>window.fetch = (...a) => parent.fetch(...a);<\/script>');
        document.body.appendChild(frame);
        await until(() => frame.contentDocument && frame.contentDocument.getElementById('joinBtn'));
        frame.contentDocument.getElementById('joinBtn').click();
        await until(() => frame.contentDocument.getElementById('card').textContent.includes("You're in"));
        return frame;
      };
      let frame;
      try {
        frame = await join({ kind: 'telegram' }, {});
        let card = frame.contentDocument.getElementById('card').textContent.replace(/\s+/g, ' ');
        ok('Telegram, no bot: said so: ' + card.slice(0, 400), card.includes('Homework Helper has no Telegram bot yet, so there is no button here.') && !card.includes("isn't running"));
        ok('and no step sends them below', !card.includes('in Telegram below') && !frame.contentDocument.querySelector('#card a.btn'));
        frame.remove();
        frame = await join({ kind: 'telegram' }, { botUsername: 'made_up_helper_bot' });
        card = frame.contentDocument.getElementById('card').textContent.replace(/\s+/g, ' ');
        ok('Telegram with its bot: the button below, as before', card.includes('Open Homework Helper in Telegram below.') && !!frame.contentDocument.querySelector('#card a.btn'));
        frame.remove();
        frame = await join({ kind: 'discord', servers: ['Rivergate FC'] }, {});
        card = frame.contentDocument.getElementById('card').textContent.replace(/\s+/g, ' ');
        ok('Discord, no link: no step says "below": ' + card.slice(0, 400), card.includes('Find Homework Helper in Discord and send it a direct message') && !card.includes('below'));
        frame.remove();
        frame = await join({ kind: 'slack', team: 'Rivergate FC', deepLink: 'https://example.org/made-up-slack-app' }, { deepLink: 'https://example.org/made-up-slack-app' });
        card = frame.contentDocument.getElementById('card').textContent.replace(/\s+/g, ' ');
        ok('Slack with its link: the button below, as before', card.includes('Open Homework Helper in Slack below and send it a direct message') && !!frame.contentDocument.querySelector('#card a.btn'));
      } finally {
        if (frame) frame.remove();
        window.__answer = {};
      }
    },
    passwordMemberBesideGoogleSeesWhyWhenUnread: async () => {
      // HB-1281: Google sign-in with password accounts beside it, and the member's own account read fails (a 5xx, the
      // network): their own section, saying so, not the Google owner's (which showed them neither). Only a 404 is the owner.
      const was = { authMode: appConfig.authMode, localAccounts: appConfig.localAccounts, status: $('recoveryStatus').textContent };
      const panels = ['acctSelf', 'acctAdmin'].map((id) => [id, document.getElementById(id).hidden]);
      try {
        appConfig.authMode = 'identity'; appConfig.localAccounts = true;
        for (const [answer, what] of [[{ status: 503, body: { error: 'Made-up outage' } }, 'a 503'], [{ reject: 'Failed to fetch' }, 'no answer']]) {
          $('acctSelf').hidden = true; $('acctAdmin').hidden = true;
          window.__answer = { 'GET /v1/local-accounts/me': [answer] };
          const mark = window.__calls.length;
          await loadAccounts();
          ok(what + ': their own section shows', !$('acctSelf').hidden);
          ok(what + ': it says their account was not read: ' + $('recoveryStatus').textContent, $('recoveryStatus').textContent.startsWith('Your account could not be read just now'));
          ok(what + ': no roster, and none read', $('acctAdmin').hidden && !window.__calls.slice(mark).some((c) => c.path === '/v1/local-accounts'));
        }
        // Opened again, and it answers "no such account" (404): the Google owner. The section shown when the read failed,
        // and what it said, go; the roster shows (HB-1281 review).
        window.__override['/v1/local-accounts'] = [{ id: 'la-2', username: 'sam', agents: 1, pending: false, invitationExpired: false }];
        window.__answer = { 'GET /v1/local-accounts/me': [{ status: 404, body: { error: 'Not found' } }] };
        await loadAccounts();
        ok('then a 404: the roster, and no section of their own, nor its words: ' + $('recoveryStatus').textContent,
          !$('acctAdmin').hidden && $('acctList').textContent.includes('sam') && $('acctSelf').hidden && !$('recoveryStatus').textContent);
      } finally {
        Object.assign(appConfig, { authMode: was.authMode, localAccounts: was.localAccounts });
        $('recoveryStatus').textContent = was.status;
        delete window.__override['/v1/local-accounts'];
        window.__answer = {};
        for (const [id, hidden] of panels) document.getElementById(id).hidden = hidden;
      }
    },
    setupGuideForgetsTheLastPerson: async () => {
      // HB-1305: another person signs in on this page: the setup guide's model menu goes back to what it drew, and what
      // it said to the last person (its error lines) goes, as its boxes are emptied; a poll then draws nothing of theirs.
      const was = { profiles, account: myAccount, open: setupOpen, person: pagePerson, away: pagePersonAway, out: pageSignedOut,
        cleared: pageCleared, wanted: pageReloadWanted, reloads: window.__reloads };
      try {
        profiles = []; myAccount = { ...myAccount, hostOwner: true }; setupOpen = true;
        renderSetup();
        const box = $('setupToken') || $('setupApiKey');
        ok('the guide asks for the AI', !!box);
        box.value = 'made-up-half-pasted'; $('setupModel').value = 'claude-sonnet-5';
        $('setupErr').textContent = 'Made-up: that token did not work.';
        renderSetup(); // a poll, nothing changed: all of it kept, as HB-1140 has it
        eq('kept across a poll', [$('setupModel').value, $('setupErr').textContent], ['claude-sonnet-5', 'Made-up: that token did not work.']);
        pagePersonAway = false; pageSignedOut = false; pagePerson = 'setup-person-a';
        pagePersonIs('setup-person-b');
        eq('the box emptied, the menu as drawn, nothing said', [($('setupToken') || $('setupApiKey')).value, $('setupModel').value, $('setupErr').textContent],
          ['', 'claude-opus-4-8', '']);
        renderSetup(); // the next poll for them
        eq('and a poll after draws none of it again', [$('setupModel').value, $('setupErr').textContent], ['claude-opus-4-8', '']);
      } finally {
        clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = was.wanted; window.__reloads = was.reloads;
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared;
        profiles = was.profiles; myAccount = was.account; setupOpen = was.open;
        document.activeElement?.blur?.();
        setupRedraw();
        await refresh(true);
      }
    },
    telegramInviteCopiedWithTheDoorShutSaysSo: async () => {
      // HB-1363: the Telegram invite is copied first (the press lets the page write the clipboard), then its door is
      // asked for. A door that does not open (a 502) is said with what it means for the invite already copied: their
      // message will not show under Alerts until Copy works. Pressed again, the door opens. Made-up codes.
      const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      let copied = 0;
      try {
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { copied++; } } });
        window.__promptAnswer = '@maria_k';
        window.__answer = {
          'POST /v1/agents/a1/invites': [{ status: 201, body: { code: 'TGSHUT', path: '/join/TGSHUT', for: 'maria_k' } }],
          'POST /v1/agents/a1/invites/TGSHUT/knock-window': [{ status: 502, body: { error: 'Telegram did not answer.' } },
            { status: 200, body: { open: true, minutes: 30, for: 'maria_k' } }] };
        await invite('a1', 'Homework Helper');
        await until(() => inviteDlg.open);
        $('toastBox').textContent = '';
        byText('#inviteDlg button', 'Copy Telegram invite').click();
        const said = await until(() => $('toastBox').textContent.includes('Telegram did not answer') && $('toastBox').textContent);
        eq('copied, the door shut, and said so', [copied, said], [1, 'Telegram did not answer. The invite is copied, but their message will not show under Alerts until this works: press Copy Telegram invite again in a moment.']);
        $('toastBox').textContent = '';
        byText('#inviteDlg button', 'Copy Telegram invite').click();
        const again = await until(() => $('toastBox').textContent.includes('Alerts') && $('toastBox').textContent);
        ok('pressed again, the door opens: ' + again, copied === 2 && again.startsWith('Telegram invite copied — paste it to them. For the next 30 minutes'));
      } finally {
        inviteDlg.close();
        window.__answer = {}; window.__promptAnswer = undefined;
        if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard); else delete navigator.clipboard;
        if (secure) Object.defineProperty(window, 'isSecureContext', secure); else delete window.isSecureContext;
      }
    },
    consoleLoadWaitIsLetGo: async () => {
      seenReply('a1');
      seenReply('a2');
      // HB-1403: the console's 15 s wait for its page to load is let go once it is done: when the console closes before it
      // ran out, and when another open starts. Left to run, it fired in later scenarios here, and could uncover a later open early.
      // Each 15 s wait set (its page may load meanwhile, which lets it go too), and those not let go.
      const native = { set: window.setTimeout, clear: window.clearTimeout }, waits = new Set(), set = [];
      window.setTimeout = function (f, ms, ...args) { const t = native.set.call(window, f, ms, ...args); if (Number(ms) === 15000) { waits.add(t); set.push(t); } return t; };
      window.clearTimeout = function (t) { waits.delete(t); return native.clear.call(window, t); };
      try {
        const a = v2Find('a1');
        await openGateway(a.id, a.slug);
        eq('the open waits for its page', set.length, 1);
        closeConsole();
        eq('closed: no wait left', waits.size, 0);
        await openGateway(a.id, a.slug);
        await openGateway(v2Find('a2').id, v2Find('a2').slug);
        ok('another open: the one before it no longer waits', set.length === 3 && !waits.has(set[1]) && waits.size <= 1);
        closeConsole();
        eq('and none once it closes', waits.size, 0);
      } finally {
        window.setTimeout = native.set; window.clearTimeout = native.clear;
        if (consoleDlg.open) closeConsole();
        consoleTabs = [];
      }
    },
    webChatShareHeldWhileItsShareIsOut: async () => {
      // HB-1489: the web chat's Share button stays off while that agent's share is out, even when its list is read again
      // meanwhile (it came back on, and a second share could be sent); on again once the share has answered. Made-up people.
      const h = heldReads('/v1/agents/a1/web-chat/people', 'POST');
      try {
        window.__override['/v1/agents/a1/members'] = [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: {}, account: true, webChat: false }];
        window.__override['/v1/agents/a1/web-chat/people'] = { people: [
          { userId: 'acct-robin', kind: 'password', label: 'Robin', username: 'robin', shared: false },
          { userId: 'acct-ines', kind: 'password', label: 'Ines', shared: false }] };
        openV2Agent('a1', 'sharing');
        await until(() => !$('tgShareRow').hidden && sheetSession.sharePeopleFor?.id === 'a1');
        ok('on, with people to share with', !$('tgShareBtn').disabled);
        $('tgSharePerson').value = 'acct-robin';
        $('tgShareBtn').click();
        await until(() => h.waiting.length === 1);
        ok('off while the share is out', $('tgShareBtn').disabled);
        const asks = calls('GET', /^\/v1\/agents\/a1\/web-chat\/people$/).length;
        await loadWebChatPeople('a1');
        ok('its list read again', calls('GET', /^\/v1\/agents\/a1\/web-chat\/people$/).length > asks && !$('tgShareRow').hidden);
        ok('and still off: its share is out', $('tgShareBtn').disabled);
        h.waiting.splice(0)[0].answer({ shared: true }, 201);
        await until(() => !$('tgShareBtn').disabled && !$('tgShareRow').hidden);
        eq('one share sent', h.waiting.length, 0);
      } finally {
        h.end();
        v2Close();
        delete window.__override['/v1/agents/a1/members']; delete window.__override['/v1/agents/a1/web-chat/people'];
      }
    },
    dataListSavesKeepTheNewestAnswer: async () => {
      // HB-1485: two changes to one agent's folders, answered out of order: the list drawn is the newer answer's, not the
      // older one's after it. And a legacy folder's ×, pressed while another change to its folders is out, is not sent
      // (it sent the whole list left, worked out from one not yet redrawn: the folder the first × removed came back). Made-up folders.
      const { opened, tidy } = sheetRace;
      const folder = (id, more) => Object.assign({ id, kind: 'folder', hostPath: '/srv/made-up/' + id, mountName: id, access: 'ro' }, more || {});
      const real = window.__reply, held = [];
      window.__intercept(['PATCH /v1/agents/a1', 'PATCH /v1/agents/a1/data-sources/notes', 'PATCH /v1/agents/a1/data-sources/recipes'], (input, init = {}) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        return window.__heldReply((resolve) => held.push({ path, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
          answer: (body) => resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) }));
      });
      try {
        window.__confirmAnswer = true;
        await opened('a1', 'knowledge');
        renderDataList([folder('notes', { access: 'rw' }), folder('recipes', { access: 'rw' })]);
        const one = setDataAccess('notes', 'ro'), two = setDataAccess('recipes', 'ro');
        await until(() => held.length === 2);
        held[1].answer({ dataSources: [folder('notes'), folder('recipes')] }); await two;
        held[0].answer({ dataSources: [folder('notes'), folder('recipes', { access: 'rw' })] }); await one;
        eq('the newer answer stays drawn', sheetSession.editData.map((d) => d.id + ' ' + d.access), ['notes ro', 'recipes ro']);
        renderDataList([folder('old', { legacy: true }), folder('kept', { legacy: true }), folder('third', { legacy: true })]);
        const first = removeDataSource('old');
        await until(() => held.length === 3);
        $('toastBox').textContent = '';
        const early = removeDataSource('kept');
        await until(() => held.length === 4 || $('toastBox').textContent.includes('Wait for the last change'));
        ok('a second legacy × while the first is out: not sent, and said: ' + $('toastBox').textContent,
          held.length === 3 && $('toastBox').textContent.includes('Wait for the last change to its folders to be saved, then press × again.'));
        await early;
        held[2].answer({ dataSources: [folder('kept', { legacy: true }), folder('third', { legacy: true })] }); await first;
        const second = removeDataSource('kept');
        await until(() => held.length === 4);
        eq('pressed again once it was saved: what is left of the list as saved', held[3].body, { removeSharedPath: '/srv/made-up/kept' });
        held[3].answer({ dataSources: [folder('third', { legacy: true })] }); await second;
        eq('and drawn', sheetSession.editData.map((d) => d.id), ['third']);
      } finally {
        window.__reply = real;
        for (const x of held) x.answer({ dataSources: [] });
        await sleep(50);
        await tidy();
      }
    },
    sheetMemberRemoveStaysWithItsAgent: async () => {
      scenarioReply('DELETE /v1/agents/a1/members/u-made-up', { revoked: true });
      // HB-1487: a member's Remove on A's sheet, answered after B's sheet opened: B's members are not read again (the button's
      // then read the members of whichever agent was shown). HB-1486: said with A's name there, its refusal too (both had
      // none). Answered on A's: said as before, and A's list read again.
      const { opened, calm, tidy } = sheetRace;
      const h = auditHold();
      try {
        window.__confirmAnswer = true;
        Object.assign(window.__override, {
          '/v1/agents/a1/members': [{ userId: 'o1', role: 'owner', status: 'active', identities: {}, account: true, webChat: false },
            { userId: 'u-made-up', role: 'member', displayName: 'Sam Example', status: 'active', identities: {}, account: false, webChat: false }],
          '/v1/agents/a2/members': [{ userId: 'u-b', role: 'member', displayName: 'Riley Example', status: 'active', identities: {}, account: false, webChat: false }],
        });
        for (const where of ['B', 'B refused', 'A']) {
          await opened('a1', 'sharing');
          const btn = await until(() => byText('#tgMemberList button', 'Remove'));
          h.once('/v1/agents/a1/members/u-made-up', 'DELETE');
          btn.click();
          await until(() => h.held.length === 1);
          if (where !== 'A') await opened('a2', 'sharing');
          const mark = window.__calls.length;
          $('toastBox').textContent = '';
          if (where === 'B refused') window.__answer = { 'DELETE /v1/agents/a1/members/u-made-up': [{ status: 409, body: { error: 'Another operation is already running on this agent.' } }] };
          await h.free();
          if (where === 'A') await until(() => /removed/.test($('toastBox').textContent));
          await calm();
          window.__answer = {};
          const read = (id) => window.__calls.slice(mark).filter((c) => c.method === 'GET' && c.path === '/v1/agents/' + id + '/members').length;
          if (where === 'B') {
            eq("B's sheet stays silent", $('toastBox').textContent, '');
            eq("and B's members not read again", read('a2'), 0);
          } else if (where === 'B refused') {
            eq("B's sheet stays silent on refusal", $('toastBox').textContent, '');
            eq("and nothing in B's error box", $('editErr').textContent, '');
          } else {
            eq("on A's own sheet: said", $('toastBox').textContent, 'Sam Example removed');
            eq("and A's list read again", read('a1'), 1);
          }
        }
      } finally {
        await h.free();
        window.__answer = {};
        await tidy();
      }
    },
    sheetPeerSaveLateOffersItsRebuild: async () => {
      rebuildReply('a1');
      // HB-1486: A's link applied (one link, HB-1582), answered after B's sheet opened: A's rebuild is offered by A's name, and
      // what follows is said with A's name: turned down, "… Rebuild Homework Helper for it to take effect."; taken, A rebuilt
      // (not B) and B's sheet left open. It said nothing and offered no rebuild. Once the session ended before the answer:
      // nothing asked, said or sent. Made-up peers.
      const { opened, calm, tidy } = sheetRace;
      const h = auditHold();
      const was = { away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, enrol: window.__sfEnrolShown };
      Object.assign(window.__override, {
        '/v1/agents/a1/peers': { peers: [], candidates: [{ id: 'a4', name: 'Meal Planner', granted: false }] },
        '/v1/agents/a2/peers': { peers: [], candidates: [{ id: 'a8', name: 'Budget Tracker', granted: true }] },
      });
      try {
        for (const how of ['turned down', 'taken', 'signed out']) {
          await opened('a1', 'sharing');
          await until(() => sheetSession.peersLoadedFor === 'a1' && $('peerPick').querySelector('option[value="a4"]'));
          $('peerPick').value = 'a4'; $('peerPick').dispatchEvent(new Event('change', { bubbles: true }));
          h.once('/v1/agents/a1/peers/a4', 'PUT');
          window.__answer = { 'PUT /v1/agents/a1/peers/a4': [{ body: { candidates: [{ id: 'a4', name: 'Meal Planner', granted: true }], needRebuild: [{ id: 'a1', name: 'Homework Helper', state: 'RUNNING' }] } }] };
          window.__confirmAnswer = how === 'taken'; window.__confirms = [];
          const saving = savePeers();
          await until(() => h.held.length === 1);
          await opened('a2', 'sharing');
          if (how === 'signed out') pageSessionEnded();
          const mark = window.__calls.length;
          $('toastBox').textContent = '';
          await h.free(); await saving; await calm();
          const rebuilds = window.__calls.slice(mark).filter((c) => c.method === 'POST' && /\/rebuild$/.test(c.path)).map((c) => c.path);
          eq(how + ': no question, toast or rebuild survives disposal', [window.__confirms, $('toastBox').textContent, rebuilds], [[], '', []]);
          if (how !== 'signed out') eq("B still owns the open sheet", [v2AgentDlg.open, sheetSession.id], [true, 'a2']);
          sheetRace.shut();
        }
      } finally {
        await h.free();
        pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__sfEnrolShown = was.enrol;
        window.__confirmAnswer = true; window.__confirms = [];
        await tidy();
      }
    },
    sheetBotTokenRefusedLateNamesItsAgent: async () => {
      // HB-1486: Show on A's bot token refused after B's sheet opened: said with A's name (it had none), nothing put in B's box.
      // On A's own sheet: said as before. Made-up refusal.
      const { opened, calm, tidy } = sheetRace;
      const h = auditHold();
      try {
        for (const where of ['B', 'A']) {
          await opened('a1', 'messaging');
          $('editBotToken').value = '';
          h.once('/v1/agents/a1/bot-token', 'GET');
          const showing = showBotToken();
          await until(() => h.held.length === 1);
          if (where === 'B') await opened('a2', 'messaging');
          $('toastBox').textContent = '';
          window.__answer = { 'GET /v1/agents/a1/bot-token': [{ status: 403, body: { error: 'Made-up refusal' } }] };
          await h.free(); await showing; await calm();
          window.__answer = {};
          eq(where === 'B' ? "on B's sheet: said with A's name" : "on A's own: said as before", [$('toastBox').textContent, $('editBotToken').value],
            [where === 'B' ? '' : 'Made-up refusal', '']);
          sheetRace.shut();
        }
      } finally {
        await h.free();
        window.__answer = {};
        await tidy();
      }
    },
    sheetModelMenuEmptiedWithNoModels: async () => {
      // HB-1487: an agent whose source offers no models (a local one) hides its model row, with none of the last agent's
      // models left in the hidden menu. Made-up models.
      const { opened, tidy } = sheetRace;
      try {
        const list = await (await fetch('/v1/agents')).json();
        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? Object.assign({}, x, { profileModels: ['claude-sonnet-5', 'claude-opus-5-5'], profileDefaultModel: 'claude-sonnet-5', modelOverride: 'claude-opus-5-5' })
          : x.id === 'a2' ? Object.assign({}, x, { profileModels: [], profileDefaultModel: undefined, modelOverride: undefined }) : x);
        await refresh(false);
        await opened('a1', 'ai');
        ok("A's menu: its models", [...$('editModel').options].some((o) => o.value === 'claude-opus-5-5'));
        await opened('a2', 'ai');
        eq("B with none: hidden, and none of A's models in it", [$('modelRow').style.display, [...$('editModel').options].map((o) => o.value), $('editModel').value], ['none', [''], '']);
      } finally {
        await tidy();
      }
    },
    sheetFileErrorSaidOutOfSight: async () => {
      // HB-1487: a file of A's that could not be read, answered once A's sheet was closed: said in a toast with A's name, not
      // written in the shared error box nobody sees. In sight, under the forms, as before.
      const { opened, calm, tidy } = sheetRace;
      const h = auditHold();
      try {
        for (const sight of ['closed', 'open']) {
          h.once('/v1/agents/a1/files/SOUL.md', 'GET');
          openV2Agent('a1', 'personality');
          await until(() => h.held.length === 1);
          if (sight === 'closed') v2Close();
          $('toastBox').textContent = ''; if ($('editErr')) $('editErr').textContent = '';
          window.__answer = { 'GET /v1/agents/a1/files/SOUL.md': [{ status: 500, body: { error: 'Made-up refusal' } }] };
          await h.free();
          if (sight === 'closed') {
            await calm();
            eq('closing disposes the editor and its error', [$('toastBox').textContent, $('editErr')], ['', null]);
          } else {
            await until(() => $('editErr').textContent.includes('Made-up refusal'));
            eq('open: under the forms', $('editErr').textContent, 'Made-up refusal — nothing to save until it loads.');
          }
          window.__answer = {};
          await calm();
          sheetRace.shut();
        }
      } finally {
        await h.free();
        await tidy();
      }
    },
    adoptNamesTheBotByItsAccount: async () => {
      // HB-1300: a hand-built agent's bot is named by its account's key in OpenClaw's config ("default" here), never as an
      // @handle it is not: in the warning that it is still live, and in the takeover offered. Made-up workspace.
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-porch-light';
      const inspect = (bot) => { window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }]; };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      try {
        openAdoptDlg(); await sleep(250);
        $('adoptPath').value = WS;
        inspect({ accountId: 'default', sourceAgentId: 'porch', enabledInSource: true, channelOffInSource: false, polling: 'idle', allowFrom: [] });
        await adoptInspect(); await sleep(50);
        let t = $('adoptBotArea').textContent.replace(/\s+/g, ' ');
        ok('still live: by its account, no @default: ' + t, t.includes('Its bot, Telegram account “default”, is still live for “porch”') && !t.includes('@default'));
        inspect({ accountId: 'default', sourceAgentId: 'porch', enabledInSource: false, channelOffInSource: false, polling: 'idle', allowFrom: [] });
        await adoptInspect(); await sleep(50);
        t = $('adoptBotArea').textContent.replace(/\s+/g, ' ');
        ok('the takeover offered: by its account: ' + t, t.includes('Take over its bot, Telegram account “default”') && !t.includes('@default'));
      } finally {
        hosts = hadHosts;
        delete window.__answer['POST /v1/workspaces/inspect'];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    adoptHandOverUsesTheServersRestart: async () => {
      // HB-1282: the hand-over steps give the gateway restart the server sends with the inspect (its unit as it is set
      // there), not one the page makes up: in the steps shown and in the refusal of an adopt. Made-up workspace, bot and unit.
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-porch-light';
      const restart = 'systemctl --user restart made-up-gateway';
      const bot = { accountId: 'made_up_porch_bot', sourceAgentId: 'porch', enabledInSource: true, channelOffInSource: false, polling: 'idle', allowFrom: [], restartCommand: restart };
      const hadHosts = hosts, hadAccount = myAccount;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      try {
        myAccount = { ...myAccount, hostOs: 'linux' };
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        const t = $('adoptBotArea').textContent;
        ok("the steps: the server's restart: " + t, t.includes(restart) && !t.includes('restart openclaw-gateway'));
        ok('from a server that sends none: as before, by the machine', gatewayRestartCmd(bot) === restart && gatewayRestartCmd({}) === 'systemctl --user restart openclaw-gateway');
      } finally {
        hosts = hadHosts; myAccount = hadAccount;
        delete window.__answer['POST /v1/workspaces/inspect'];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
  });
  // HB-1636: a block of its own.
  Object.assign(T, {
    laterRecoveryCodeHasItsOwnWords: async () => {
      // HB-1636: a recovery code shown with words of its own ("You are back in…"), then a new one made in Settings → You,
      // which brings none: the new one has the dialog's own words, not the earlier code's. Made-up codes.
      // The dialog's own words, as web/index.html has them (an earlier scenario's code may have left its own in the box).
      const lede = $('recoveryLede').innerHTML, own = 'If you ever forget your password, this code lets you choose a new one';
      const done = async () => { $('recoverySaved').click(); $('recoveryDone').click(); await until(() => !recoveryDlg.open); };
      window.__answer = window.__answer || {};
      try {
        const first = showRecoveryCode('MADE-UP-FIRST', html`<b>You are back in.</b> Made-up words for the first code.`, pagePerson, { here: true });
        await until(() => recoveryDlg.open);
        ok('the first code with its own words: ' + $('recoveryLede').textContent, $('recoveryLede').textContent.startsWith('You are back in.'));
        await done(); await first;
        await openAiDlg('you');
        window.__answer['POST /v1/local-accounts/me/recovery-code'] = [{ body: { recoveryCode: 'MADE-UP-SECOND', ownerId: pagePerson } }];
        $('recCurPw').value = 'made-up';
        byText('#acctSelf button', 'Make a new code').click();
        await until(() => recoveryDlg.open && $('recoveryCode').textContent === 'MADE-UP-SECOND');
        ok('the new code has the dialog\'s own words: ' + $('recoveryLede').textContent, $('recoveryLede').textContent.startsWith(own));
        await done();
      } finally {
        delete window.__answer['POST /v1/local-accounts/me/recovery-code'];
        $('recoveryLede').innerHTML = lede; $('recCurPw').value = '';
        if (recoveryDlg.open) recoveryDlg.close();
        if (aiDlg.open) aiDlg.close();
      }
    },
  });

  // HB-1624: the inbox's reads are turns of latest('inbox') (web/app/templates.js, loadInbox, showMoreInbox).
  Object.assign(T, {
    laterInboxDrawsItsNewestRead: async () => {
      // Read twice, the first answering last: it draws nothing over the second. A Show more pressed, then the inbox
      // read again (an Import, a Dismiss) before that page came: the page is not added under the new read. Made-up shares.
      const h = heldReads('/v1/inbox');
      const share = (n) => ({ id: 'share-' + n, agentName: 'Example share ' + n, fromEmail: 'sender@example.com', createdAt: new Date().toISOString(), parameters: [] });
      const names = () => [...$('inboxBody').querySelectorAll('b')].map((b) => b.textContent);
      try {
        inboxDlg.showModal();
        const older = loadInbox(); await until(() => h.waiting.length === 1);
        const newer = loadInbox(); await until(() => h.waiting.length === 2);
        const [first, second] = h.waiting.splice(0);
        second.answer({ shares: [share('newer')], total: 1 }); await newer;
        first.answer({ shares: [share('older')], total: 1 }); await older; await sleep(50);
        eq('the older read, answering last, draws nothing', names(), ['Example share newer']);
        // A page with more after it; Show more pressed, then the inbox read again before that page came.
        const paged = loadInbox(); await until(() => h.waiting.length === 1);
        h.waiting.shift().answer({ shares: [share('top')], total: 2, next: 'share-top' }); await paged;
        byText('#inboxBody button', 'Show more').click(); await until(() => h.waiting.length === 1);
        const reread = loadInbox(); await until(() => h.waiting.length === 2);
        const [page, again] = h.waiting.splice(0);
        ok('Show more asked for the page after the top', page.url.includes('after=share-top'));
        again.answer({ shares: [share('top'), share('below')], total: 2 }); await reread;
        page.answer({ shares: [share('stale-page')], total: 2 }); await sleep(50);
        eq('the page asked for before the read is not added under it', names(), ['Example share top', 'Example share below']);
      } finally {
        h.end();
        if (inboxDlg.open) inboxDlg.close();
        inboxShares = []; inboxNext = null; inboxTotal = 0; $('inboxBody').textContent = '';
        await refreshInboxBadge();
      }
    },
    laterBaseBuildOlderReadDrawsNothing: async () => {
      // The Runtime tab drawn again while its first read of the base build is out: the newer read says the build finished;
      // the older one, answering last with "running", draws nothing over it (pollBaseBuild: its poll's stopped()).
      const build = { candidate: true, version: '2026.9.9', startedAt: '2026-11-25T09:30:00.000Z', log: '' };
      const h = heldReads('/v1/runtime/build');
      const line = () => $('rtBuildLog').textContent.replace(/\s+/g, ' ').trim();
      try {
        if (aiDlg.open) aiDlg.close();
        void openAiDlg('runtime');
        await until(() => h.waiting.length === 1);
        pollBaseBuild(); // drawn again while the first read is out
        await until(() => h.waiting.length === 2);
        const [older, newer] = h.waiting.splice(0);
        newer.answer({ ...build, running: false, ok: true }); await until(() => line().endsWith('finished.'));
        older.answer({ ...build, running: true }); await sleep(100);
        ok('the older read, come last, draws nothing: ' + line(), line().endsWith('finished.') && !line().includes('Building'));
      } finally {
        h.end(); rtBuildPoll?.();
        if (aiDlg.open) aiDlg.close();
      }
    },
    laterSlackLinkIsTheNewestOpens: async () => {
      // The Slack sheet's link takes the manifest asked for by the open shown (latest('chanOpen'), web/app/channels.js):
      // opened again before the first's manifest came, the first's lands nowhere; nor does one that comes once the sheet
      // is closed. Made-up app names.
      window.__override['/v1/channels/connectors'] = [{ kind: 'slack', label: 'Slack', fields: [
        { key: 'botToken', label: 'Bot token', pattern: '^xoxb-[A-Za-z0-9-]{20,}$', help: 'xoxb' },
        { key: 'appToken', label: 'App-level token', pattern: '^xapp-[A-Za-z0-9-]{20,}$', help: 'xapp' } ] }];
      chanFields = undefined;
      const h = heldReads(['a1', 'a2'].map(id => '/v1/channels/slack/manifest?name=' + encodeURIComponent(v2Find(id).name)));
      const manifest = (name) => ({ display_information: { name }, settings: { socket_mode_enabled: true } });
      const link = () => decodeURIComponent($('chanSlackNew')?.href || '');
      try {
        await openChanSetup('a1', 'slack'); await until(() => h.waiting.length === 1);
        await openChanSetup('a2', 'slack'); await until(() => h.waiting.length === 2);
        const [first, second] = h.waiting.splice(0);
        second.answer(manifest('Made-up app two')); await until(() => link().includes('Made-up app two'));
        first.answer(manifest('Made-up app one')); await sleep(50);
        ok('the first open\'s manifest, come last, is not in the link: ' + link().slice(0, 120), link().includes('Made-up app two') && !link().includes('Made-up app one'));
        await openChanSetup('a1', 'slack'); await until(() => h.waiting.length === 1);
        const closed = new Promise((r) => chanDlg.addEventListener('close', r, { once: true }));
        chanDlg.close(); await closed; // the sheet's own close listener, added first, has run
        h.waiting.shift().answer(manifest('Made-up app three')); await sleep(50);
        ok('a manifest come once the sheet closed is not put in its link', !link().includes('Made-up app three'));
      } finally {
        h.end(); delete window.__override['/v1/channels/connectors']; chanFields = undefined;
        if (chanDlg.open) chanDlg.close();
      }
    },
  });
  // HB-1626: buttons kept busy around a request, as each was before withBusy took them: on again after a failure (with
  // its words back), left off after a success that moves on, and left as the view changed under them has them.
  Object.assign(T, {
    laterBusyButtonsAsTheyWere: async () => {
      scenarioReply('POST /v1/agents/a1/channels/slack/recheck', { kind: 'slack', accountId: 'slack-test', rooms: { mode: 'off' },
        servers: [], warnings: [], createdAt: new Date().toISOString(), placesChanged: false });
      scenarioReply('POST /v1/ops-agent', { ...agents.find(a => a.ops), state: 'PROVISIONING' }, 202);
      scenarioReply('POST /v1/slack-apps/app-made-up/recheck', { bot: { applicationId: 'app-made-up', kind: 'slack',
        servers: [], warnings: [], shared: false, mine: true, checkedAt: new Date().toISOString(), addedAt: new Date().toISOString() } });
      scenarioReply('POST /v1/operations/op-made-up/recover', { operation: { id: 'op-made-up', agentId: 'a1', status: 'done', outcome: 'Recovered.' } });
      scenarioReply('POST /v1/security/sign-out/owner-made-up', { ok: true, cliTokens: 0 });
      scenarioReply('POST /v1/agents/a1/compact', { background: true, message: 'Summarising the conversation.',
        action: { id: 'compact-test', ownerId: 'o1', agentId: 'a1', kind: 'compaction', at: new Date().toISOString(),
          by: 'owner', via: 'web', detail: { mode: 'summarise', session: 'main' }, outcome: 'running' } });
      scenarioReply('POST /v1/recommendations/rec-made-up/dismiss', { ok: true, id: 'rec-made-up' });
      scenarioReply('POST /v1/proposals/card-made-up/again', { confirmId: 'refiled', summary: 'Try again', where: 'alerts' });
      const refuse = (key) => { window.__answer[key] = [{ status: 500, body: { error: 'Made-up refusal.' } }]; };
      const button = (words = 'Made-up words', data = {}) => { const b = document.createElement('button'); b.textContent = words; Object.assign(b.dataset, data); return b; };
      const state = (b) => [b.disabled, b.textContent];
      window.__answer = window.__answer || {};
      const asked = window.__answer;
      // Where the Setup page's HTTPS step says what happened, drawn only on that step: made here for its two buttons.
      const notes = ['tsServeErr', 'tsRememberMsg'].filter((id) => !$(id)).map((id) => Object.assign(document.createElement('div'), { id }));
      document.body.append(...notes);
      try {
        // On again only after a failure, its words put back (or set to its own).
        const cases = [
          ['chanRecheck', 'POST /v1/agents/a1/channels/slack/recheck', (b) => chanRecheck('a1', 'slack', b), [true, 'Checking…'], [false, 'Made-up words']],
          ['v2SetupOps', 'POST /v1/ops-agent', (b) => v2SetupOps(b), [true, 'Setting up…'], [false, 'Set it up']],
          ['recheckPoolApp', 'POST /v1/slack-apps/app-made-up/recheck', (b) => recheckPoolApp('slack', 'app-made-up', b), [true, 'Made-up words'], [false, 'Made-up words']],
          ['recoverOp', 'POST /v1/operations/op-made-up/recover', (b) => recoverOp('op-made-up', 'retry', b), [true, 'Made-up words'], [false, 'Made-up words']],
          ['reachSignOut', 'POST /v1/security/sign-out/owner-made-up', (b) => reachSignOut(b), [true, 'Made-up words'], [false, 'Made-up words'], { owner: 'owner-made-up', who: 'Sam Example' }],
          ['v2AppUpdate', 'POST /v1/agents/a1/app/update', (b) => v2AppUpdate('a1', b), [true, 'Updating… (tests first)'], [false, '⬆ Update'], {}, { unchanged: true }],
        ];
        for (const [name, key, press, succeeded, failed, data, body] of cases) {
          if (name === 'chanRecheck') openV2Agent('a1', 'slack');
          if (name === 'v2AppUpdate') { openV2Agent('a1', 'overview'); await until(() => $('v2AppOut')); }
          if (body) window.__answer[key] = [{ body }];
          const ok1 = button('Made-up words', data); await press(ok1);
          eq(name + ': a success leaves it off', state(ok1), succeeded);
          refuse(key);
          const no = button('Made-up words', data); await press(no);
          eq(name + ': a failure puts it back', state(no), failed);
        }
        v2Close();
        // Failure only: these change the page's settings when they succeed.
        const failing = [
          ['turnOnServe', 'POST /v1/tailscale/serve', (b) => turnOnServe(b), [false, 'Made-up words']],
          ['rememberPublicUrl', 'POST /v1/tailscale/use-for-links', (b) => rememberPublicUrl(b), [false, 'Made-up words']],
          ['sfRemove', 'DELETE /v1/second-factor/factor-made-up', (b) => sfRemove(b), [false, 'Made-up words'], { id: 'factor-made-up' }],
          ['turnOnFamilyAccounts', 'POST /v1/auth/family-accounts', (b) => turnOnFamilyAccounts(b), [false, 'Turn on family accounts']],
        ];
        for (const [name, key, press, failed, data] of failing) {
          refuse(key);
          const no = button('Made-up words', data); await press(no);
          eq(name + ': a failure puts it back', state(no), failed);
        }
        // The rows of a recommendation: every button of its row, off together, on again together after a failure.
        v2RecItems.set('rec-made-up', { id: 'rec-made-up', action: { kind: 'call', path: '/v1/agents/a1/compact', method: 'POST', body: { mode: 'summarise' } } });
        for (const [name, key, press] of [
          ['recAct', 'POST /v1/agents/a1/compact', (b) => recAct('rec-made-up', -1, b)],
          ['recNotNow', 'POST /v1/recommendations/rec-made-up/dismiss', (b) => recNotNow('rec-made-up', b)],
        ]) {
          for (const fails of [false, true]) {
            if (fails) refuse(key);
            const row = document.createElement('div'); row.className = 'rec-btns';
            const pressed = button(), other = button('Not now');
            row.append(pressed, other); document.body.append(row);
            await press(pressed);
            eq(`${name}: ${fails ? 'a failure puts the row back' : 'a success leaves the row off'}`, [pressed.disabled, other.disabled], [!fails, !fails]);
            row.remove();
          }
        }
        v2RecItems.delete('rec-made-up');
        // A failed card filed again: its button off after a success, on again after a failure.
        for (const fails of [false, true]) {
          if (fails) refuse('POST /v1/proposals/card-made-up/again');
          const box = document.createElement('div'); document.body.append(box);
          mgmtFailedCard({ interrupted: true, confirmId: 'card-made-up', outcome: 'Made-up outcome' }, box);
          const again = byText('button', 'File it again');
          again.click(); await until(() => calls('POST', /\/v1\/proposals\/card-made-up\/again$/).length > 0); await sleep(100);
          eq('File it again: ' + (fails ? 'a failure puts it back' : 'a success leaves it off'), again.disabled, !fails);
          box.remove(); calls('POST', /x^/);
          window.__calls = window.__calls.filter((c) => !/card-made-up/.test(c.path));
        }
        // Verify now (in a1's sheet): on again with its words, unless the sheet's sharing view changed while it checked.
        openV2Agent('a1', 'advanced'); await until(() => v2AgentId === 'a1' && sheetSession?.id === 'a1');
        refuse('POST /v1/agents/a1/access/verify');
        const verify = button('Verify now'); document.body.append(verify); await v2VerifyAccess('a1', verify);
        eq('Verify now: a failure puts it back', state(verify), [false, 'Verify now']);
        refuse('POST /v1/agents/a1/access/verify');
        const left = button('Verify now'); document.body.append(left);
        const checking = v2VerifyAccess('a1', left); v2Close(); await checking;
        eq('Verify now: the view changed under it, it is left as it was', state(left), [true, 'Checking…']);
        verify.remove(); left.remove(); v2Close();
        // The sign-in forms: on again after a refusal, and the sign-in under way ended.
        const signIns = [
          ['doLogin', 'loginBtn', 'POST /v1/login', () => doLogin()],
          ['acctSignIn', 'acctLoginBtn', 'POST /v1/login', () => acctSignIn()],
          ['acctBootstrap', 'setupBtn', 'POST /v1/local-accounts/bootstrap', () => acctBootstrap()],
          ['acctClaimSubmit', 'claimBtn', 'POST /v1/local-accounts/claim', () => acctClaimSubmit()],
          ['acctRecoverSubmit', 'recBtn', 'POST /v1/local-accounts/recover-with-code', () => acctRecoverSubmit()],
        ];
        for (const [name, id, key, press] of signIns) {
          refuse(key);
          const before = pageSignIns, pressing = press();
          ok(name + ': off while it is asked', $(id).disabled === true);
          await pressing;
          eq(name + ': on again after a refusal, and its sign-in ended', [$(id).disabled, pageSignIns], [false, before]);
          $('loginErr').textContent = '';
        }
        // Gather the details: on again with its words, unless the report dialog was opened again meanwhile.
        $('reportTitle').value = 'Made-up title'; $('reportWhat').value = 'Made-up words.';
        refuse('POST /v1/problem-reports');
        await reportCreate();
        eq('Gather the details: a failure puts it back', state($('reportGatherBtn')), [false, 'Gather the details']);
        refuse('POST /v1/problem-reports');
        const gathering = reportCreate(); latest('report'); await gathering;
        eq('Gather the details: opened again meanwhile, it is that opening\'s', state($('reportGatherBtn')), [true, 'Gathering…']);
      } finally {
        for (const k of Object.keys(asked)) if (/made-up|ops-agent|tailscale|auth\/family|login|local-accounts|problem-reports|access\/verify|channels\/slack|app\/update/.test(k)) delete asked[k];
        Object.assign($('reportGatherBtn'), { disabled: false, textContent: 'Gather the details' });
        $('reportTitle').value = ''; $('reportWhat').value = ''; $('loginErr').textContent = '';
        for (const n of notes) n.remove();
        v2RecItems.delete('rec-made-up');
        await refresh(false);
      }
    },
  });
  // The page's upgrade banner, and help texts that name real places.
  Object.assign(T, {
    // HB-0894: a page from before an upgrade asks for its scripts by digests this release no longer has,
    // and the server answers each with web/upgraded.js. The real file, in a frame, run as the head's script and
    // the body's, classic and module: one banner, never a reload by itself, and its Reload reloads.
    upgradedScriptAsksForReload: async () => {
      const code = window.__upgradedScript;
      ok('the stand-in is in the page', typeof code === 'string' && code.includes('Reload to finish'));
      const classic = '<script>' + code + '<\/script>', module = '<script type="module">' + code + '<\/script>';
      const frame = document.createElement('iframe');
      frame.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:400px;background:#fff;z-index:99999;border:0';
      let loads = 0;
      frame.addEventListener('load', () => { loads++; });
      frame.srcdoc = '<!doctype html><html><head>' + classic + '</head><body><p>A page from before the upgrade.</p>' + classic + module + classic + '</body></html>';
      document.body.appendChild(frame);
      try {
        const shown = () => {
          const d = frame.contentDocument, bars = d.querySelectorAll('#hatchabot-upgraded');
          eq('one banner for the four scripts it stood in for', bars.length, 1);
          const bar = bars[0], btn = bar.querySelector('button');
          eq('it says why', bar.querySelector('span').textContent, 'Hatchabot was just upgraded. Reload to finish.');
          eq('it is told to a screen reader', bar.getAttribute('role'), 'alert');
          eq('with a Reload button', btn.textContent, 'Reload');
          return { d, bar, btn };
        };
        await until(() => loads === 1 && frame.contentDocument.readyState === 'complete');
        const { bar, btn } = shown();
        const r = bar.getBoundingClientRect();
        ok('across the top of the page: ' + JSON.stringify(r), r.top === 0 && r.left === 0 && r.width === 500);
        ok('over the page, not under it', frame.contentDocument.elementFromPoint(250, r.top + r.height / 2)?.closest('#hatchabot-upgraded') === bar);
        // On a narrow screen the button goes under the words rather than past the edge.
        frame.style.width = '320px';
        await sleep(50);
        const d = frame.contentDocument;
        ok('it fits 320 px: ' + d.documentElement.scrollWidth, d.documentElement.scrollWidth <= 320 && btn.getBoundingClientRect().right <= 320);
        frame.style.width = '500px';
        await sleep(30000);
        eq('it never reloads by itself', loads, 1);
        btn.click();
        await until(() => loads === 2 && frame.contentDocument.readyState === 'complete');
        shown();
        eq('one reload for one press', loads, 2);
      } finally {
        frame.remove();
      }
    },
    helpTextNamesRealPlaces: async () => {
      // HB-0451: each text names the place that exists, and the outcome that happens.
      ok('the image pin is under Advanced', !document.getElementById('derivedSection').textContent.includes('Definition') && document.getElementById('derivedSection').textContent.includes('Advanced'));
      ok('Advanced is a real tab, Definition is not', V2_TABS.some(([, n]) => n === 'Advanced') && !V2_TABS.some(([, n]) => n === 'Definition'));
      openV2Agent('a1', 'advanced');
      ok('Advanced mounts the image pin', !!sheetSession.field('editImage'));
      // Migrate with no target picked: the select holds AI sources.
      migrateState = { id: 'p1', name: 'Anthropic API (household)' };
      $('migrateTo').innerHTML = '<option value="">— pick —</option>'; $('migrateTo').value = '';
      await runMigrate();
      ok('Migrate asks for a source: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('AI source') && !document.getElementById('toastBox').textContent.includes('machine'));
      migrateState = null;
      // Setup values: a credential is changed under Advanced → Environment.
      openV2Agent('a1', 'personality');
      renderSetupValues({ state: 'RUNNING', parameters: [{ key: 'tone', label: 'Tone', type: 'text', target: 'file' }, { key: 'made_up_key', target: 'env' }] });
      const page = document.getElementById('setupValuesList').textContent;
      ok('setup values name Advanced → Environment: ' + page.slice(0, 120), page.includes('Advanced → Environment') && !page.includes('Environment tab'));
      renderSetupValues(null);
      // Files: a name opens here, with ← Back.
      window.__override['/v1/agents/a1/fs'] = { path: '', entries: [{ name: 'notes.md', type: 'file', size: 12 }], canUpload: true };
      try {
        openV2Agent('a1', 'files');
        await until(() => document.querySelector('#v2Files a[title="Open here"]'));
        const words = document.getElementById('v2Files').textContent;
        ok('Files says a name opens here: ' + words.slice(0, 120), words.includes('Click a name to open it here') && !words.includes('open it in a new tab'));
      } finally { v2Close(); delete window.__override['/v1/agents/a1/fs']; }
    },
    proposalTakenElsewhereLeavesTheList: async () => {
      // HB-1719 (review 1): a Dismiss the server answers 409 (a merge in another tab took it) or 404 (gone) says why
      // and reads the master's Proposals again, so the one no longer waiting leaves the list; a failure that is
      // neither (a 500) keeps the list as it is.
      const listRe = /\/v1\/agents\/a1\/proposals$/, resolveRe = /\/v1\/agents\/a1\/proposals\/[^/]+\/resolve$/;
      const lesson = (id) => ({ id, childName: 'Garden Helper', createdAt: new Date(Date.now() - 3_600_000).toISOString(), text: 'Water before noon: leaves stay dry overnight.' });
      const dismissOf = (id) => [...$('proposalsList').querySelectorAll('button')].find((b) => b.textContent.trim() === 'Dismiss' && JSON.parse(b.dataset.onClickArgs || '[]')[0] === id);
      try {
        window.__override['/v1/agents/a1/proposals'] = { proposals: [lesson('pr-one'), lesson('pr-two'), lesson('pr-three')] };
        await openProposals('a1', 'Test Agent');
        await until(() => dismissOf('pr-one') && dismissOf('pr-two') && dismissOf('pr-three'));
        for (const [id, status, error] of [
          ['pr-one', 409, 'That proposal is no longer waiting: a merge took it, or it was dismissed.'],
          ['pr-two', 404, 'No such pending proposal.'],
        ]) {
          // Taken in the other tab: the next read no longer lists it.
          const left = window.__override['/v1/agents/a1/proposals'].proposals.filter((p) => p.id !== id);
          window.__override['/v1/agents/a1/proposals'] = { proposals: left };
          window.__answer = { ['POST /v1/agents/a1/proposals/' + id + '/resolve']: [{ status, body: { error } }] };
          const reads = calls('GET', listRe).length, sent = calls('POST', resolveRe).length;
          dismissOf(id).click();
          await until(() => calls('POST', resolveRe).length > sent);
          await until(() => $('toastBox').textContent.includes(error));
          await until(() => !dismissOf(id));
          ok(status + ': the list was read again: ' + (calls('GET', listRe).length - reads), calls('GET', listRe).length > reads);
          eq(status + ': what is waiting now is listed', left.map((p) => !!dismissOf(p.id)), left.map(() => true));
        }
        // Any other failure says why and leaves the list as it is.
        window.__answer = { 'POST /v1/agents/a1/proposals/pr-three/resolve': [{ status: 500, body: { error: 'The machine did not answer.' } }] };
        const reads = calls('GET', listRe).length;
        dismissOf('pr-three').click();
        await until(() => $('toastBox').textContent.includes('The machine did not answer.'));
        eq('a 500 reads nothing again', calls('GET', listRe).length, reads);
        ok('and the proposal stays listed', !!dismissOf('pr-three'));
      } finally {
        window.__answer = {};
        delete window.__override['/v1/agents/a1/proposals'];
        if ($('proposalsDlg').open) $('proposalsDlg').close();
      }
    },
    mergeAndPushNamesWhoWasSkipped: async () => {
      // HB-2204: Merge + Push to children said "pushed to 1 child(ren)" and not which child it left out, nor why none
      // was tried. It says what Push alone says.
      const list = await (await fetch('/v1/agents')).json();
      const lesson = (id) => ({ id, childName: 'Garden Helper', createdAt: new Date(Date.now() - 3_600_000).toISOString(), text: 'Water before noon: leaves stay dry overnight.' });
      const pushOf = (id) => [...$('proposalsList').querySelectorAll('button')].find((b) => b.textContent.trim() === 'Merge + Push to children' && JSON.parse(b.dataset.onClickArgs || '[]')[0] === id);
      const results = [{ id: 'k1', name: 'Garden Helper', ok: true }, { id: 'k2', name: 'Soccer Schedule', ok: false, error: 'not running (STOPPED)' }];
      try {
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a2' ? { ...a, parentAgentId: 'a1' } : a);
        window.__override['/v1/agents/a1/proposals'] = { proposals: [lesson('pr-one'), lesson('pr-two')] };
        await refresh(false);
        await openProposals('a1', 'Test Agent');
        window.__confirmAnswer = true;
        for (const [id, answer, said] of [
          ['pr-one', { pushed: 1, results }, "Merged into the master's AGENTS.md — pushed to 1/2 children — skipped: Soccer Schedule (not running (STOPPED))."],
          ['pr-two', { pushed: 0, pushError: 'This agent has no derived children.' }, "Merged into the master's AGENTS.md, but not pushed to the children: This agent has no derived children."],
        ]) {
          await until(() => pushOf(id));
          $('toastBox').textContent = '';
          window.__answer = { ['POST /v1/agents/a1/proposals/' + id + '/resolve']: [{ body: { merged: true, ...answer } }] };
          pushOf(id).click();
          await until(() => $('toastBox').textContent.startsWith('Merged'));
          eq(id + ': the push in full', $('toastBox').textContent, said);
        }
      } finally {
        window.__answer = {}; delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/proposals'];
        await refresh(false);
        if ($('proposalsDlg').open) $('proposalsDlg').close();
      }
    },
    contextOfferTakesTheResetShown: async () => {
      scenarioReply('POST /v1/agents/a1/recover-context', { started: true, conversations: 1, messages: 12 }, 202);
      scenarioReply('DELETE /v1/agents/a1/context-reset', { cleared: true });
      // HB-1757: Dismiss and Recover context send the reset the offer showed, so a newer one recorded after the
      // page read the list stays offered; a Dismiss the server answers 409 for says so, and the newer one shows.
      const OLD = '2026-09-20T09:00:00.000Z', NEWER = '2026-09-21T18:00:00.000Z';
      const list = await (await fetch('/v1/agents')).json();
      const offering = (resetAt, lostMessages) => list.map((a) => a.id === 'a1' ? { ...a, contextReset: resetAt ? { resetAt, lostMessages, foundAt: resetAt } : undefined } : a);
      const dismissRe = /\/v1\/agents\/a1\/context-reset$/, recoverRe = /\/v1\/agents\/a1\/recover-context$/;
      const shownBy = (label) => { const b = byText('#v2Pane button', label); return b ? JSON.parse(b.dataset.onClickArgs || '[]') : undefined; };
      try {
        window.__override['/v1/agents'] = offering(OLD, 148);
        await refresh(false);
        openV2Agent('a1', 'overview');
        await until(() => byText('#v2Pane button', 'Dismiss'));
        eq('Dismiss carries the reset it shows', shownBy('Dismiss'), ['a1', OLD]);
        eq('and Recover context', shownBy('Recover context').at(-1), OLD);
        // It loses its context again before the press: the server keeps the newer one and says so.
        window.__override['/v1/agents'] = offering(NEWER, 42);
        window.__answer = { 'DELETE /v1/agents/a1/context-reset': [{ status: 409, body: { error: 'Its chat started fresh again after the one you dismissed: that newer reset is still offered.' } }] };
        const n = calls('DELETE', dismissRe).length;
        byText('#v2Pane button', 'Dismiss').click();
        await until(() => calls('DELETE', dismissRe).length > n);
        eq('Dismiss sends the reset it showed', calls('DELETE', dismissRe).at(-1).url, '/v1/agents/a1/context-reset?resetAt=' + encodeURIComponent(OLD));
        await until(() => $('toastBox').textContent.includes('that newer reset is still offered'));
        // The page reads the list again: the newer offer shows, its buttons carrying its own reset.
        await until(() => shownBy('Dismiss')?.[1] === NEWER);
        // Recover context takes the one shown now.
        const r0 = calls('POST', recoverRe).length;
        byText('#v2Pane button', 'Recover context').click();
        await until(() => choiceDlg.open);
        byText('#choiceBtns button', 'Earlier ones only').click();
        await until(() => calls('POST', recoverRe).length > r0);
        eq('Recover context sends the reset it showed', calls('POST', recoverRe).at(-1).body, { includeLive: false, resetAt: NEWER });
        // Dismissed, it goes.
        window.__answer = {};
        window.__override['/v1/agents'] = offering(undefined);
        byText('#v2Pane button', 'Dismiss').click();
        await until(() => !byText('#v2Pane button', 'Dismiss'));
        eq('the second Dismiss sent its own reset', calls('DELETE', dismissRe).at(-1).url, '/v1/agents/a1/context-reset?resetAt=' + encodeURIComponent(NEWER));
      } finally {
        window.__answer = {};
        delete window.__override['/v1/agents'];
        if (choiceDlg.open) choiceDlg.close();
        v2Close();
        await refresh(false);
      }
    },
    sheetRecoverTakesTheResetShown: async () => {
      scenarioReply('POST /v1/agents/a1/recover-context', { started: true, conversations: 1, messages: 12 }, 202);
      // HB-1760: the agent sheet's own Recover context (its Personality tab, under Memory) sends the reset of the
      // offer in the agent row it was drawn from, as the offer's button does, so a newer reset recorded after the
      // page read the list stays offered; drawn from a row with no offer, it sends none.
      const OLD = '2026-09-20T09:00:00.000Z', NEWER = '2026-09-21T18:00:00.000Z';
      const list = await (await fetch('/v1/agents')).json();
      const offering = (resetAt) => list.map((a) => a.id === 'a1' ? { ...a, state: 'RUNNING', contextReset: resetAt ? { resetAt, lostMessages: 148, foundAt: resetAt } : undefined } : a);
      const recoverRe = /\/v1\/agents\/a1\/recover-context$/;
      const recover = async (pick) => {
        const r0 = calls('POST', recoverRe).length;
        byText('#v2Pane button', 'Recover context').click();
        await until(() => choiceDlg.open);
        byText('#choiceBtns button', pick).click();
        await until(() => calls('POST', recoverRe).length > r0);
        return calls('POST', recoverRe).at(-1).body;
      };
      try {
        window.__override['/v1/agents'] = offering(OLD);
        await refresh(false);
        openV2Agent('a1', 'personality');
        await until(() => byText('#v2Pane button', 'Recover context'));
        eq('the sheet\'s button carries the reset of the offer it was drawn with', JSON.parse(byText('#v2Pane button', 'Recover context').dataset.onClickArgs), ['a1', list.find((a) => a.id === 'a1').name, OLD, { $: 'el' }]);
        // The agent loses its context again after the page read the list: the press still takes the one shown.
        window.__override['/v1/agents'] = offering(NEWER);
        eq('Recover context on the sheet sends the reset it showed', await recover('Earlier ones only'), { includeLive: false, resetAt: OLD });
        // Drawn from a row with no offer: no reset is sent, and the recovery takes the offer made as it begins.
        window.__override['/v1/agents'] = offering(undefined);
        await refresh(false);
        v2Close();
        openV2Agent('a1', 'personality');
        await until(() => byText('#v2Pane button', 'Recover context') && JSON.parse(byText('#v2Pane button', 'Recover context').dataset.onClickArgs)[2] === '');
        eq('with no offer shown, none is sent', await recover('Also the current one'), { includeLive: true });
      } finally {
        window.__answer = {};
        delete window.__override['/v1/agents'];
        if (choiceDlg.open) choiceDlg.close();
        v2Close();
        await refresh(false);
      }
    },
  });
  // HB-0518: an agent whose instruction files are near what OpenClaw puts in every turn says so under its Alerts, in the
  // server's words, keyed on which files and how far; one with room has no such line. A made-up size on one of the deck's agents.
  Object.assign(T, {
    instructionSizeIsAnAlert: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const line = 'its AGENTS.md has 18,400 characters, near the 20,000 of it OpenClaw puts in every turn — shorten it under Files, or ask the agent to move what it rarely needs into another file';
      const oldView = v2View;
      try {
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a8' ? { ...a, unread: false, rebuild: undefined, attentionAck: '', instructionSize: { key: 'AGENTS.md:near', line } } : a);
        await refresh(false);
        const a = v2Find('a8');
        const alert = agentAttention(a).find((f) => f.key === 'instructions:AGENTS.md:near');
        eq("its alerts say it in the server's words", alert?.why, line);
        ok("its tile's reasons say so", v2Status(a).why.some((w) => w.includes('its AGENTS.md has 18,400 characters')));
        eq('View by Alerts puts it under Alerts', v2ViewKey(a, 'attention')[1], '⚠ Alerts');
        await openV2Agent('a8', 'overview');
        ok('its Overview lists it', [...document.querySelectorAll('.v2why li')].some((li) => li.textContent.includes('its AGENTS.md has 18,400 characters')));
        ok('one with room has no such alert', !agentAttention(v2Find('a9')).some((f) => f.key.startsWith('instructions:')));
      } finally {
        delete window.__override['/v1/agents'];
        if (v2AgentDlg.open) v2Close();
        v2SetView(oldView);
        await refresh(false);
      }
    },
    // HB-1977 review: a Clear from Alerts of an instruction-size finding holds while the same files are said, each no worse
    // than when it was cleared. MEMORY.md cleared while over and trimmed to near stays cleared; cleared while near and now
    // past the limit (OpenClaw cuts it) shows again, as does another file in its place. A stored Clear is read with what it
    // says; one that says neither near nor over holds as near. The server drops a Clear that no longer holds, by the same rule.
    instructionClearHoldsWhileNoWorse: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const line = (name) => `its ${name} has 19,000 characters, near the 20,000 of it OpenClaw puts in every turn`;
      const show = async (key, ack) => {
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a8' ? { ...a, unread: false, rebuild: undefined, attentionAck: ack, instructionSize: { key, line: line(key.split(':')[0]) } } : a);
        await refresh(false);
        return v2Find('a8');
      };
      try {
        // What else a8 has flagged, as a Clear holds it: the same in every Clear below.
        const others = attentionFingerprint(await show('MEMORY.md:near', '')).split('\n').filter((k) => k && !k.startsWith('instructions:'));
        const ack = (...keys) => [...others, ...keys].sort().join('\n');
        // 1. Cleared while over, trimmed to near: no worse, so it stays cleared.
        let a = await show('MEMORY.md:near', ack('instructions:MEMORY.md:over'));
        ok('cleared while over, trimmed to near: still cleared', attentionCleared(a));
        ok('so it is not under Alerts', v2ViewKey(a, 'attention')[1] !== '⚠ Alerts');
        // 2. Cleared while near, now past the limit: worse, so it shows again.
        const cleared = attentionFingerprint(await show('MEMORY.md:near', ''));
        a = await show('MEMORY.md:over', cleared);
        ok('cleared while near, now past the limit: shows again', !attentionCleared(a));
        eq('under Alerts', v2ViewKey(a, 'attention')[1], '⚠ Alerts');
        a = await show('MEMORY.md:near,total:over', ack('instructions:MEMORY.md:near,total:near'));
        ok('the total gone past its limit: shows again', !attentionCleared(a));
        // 3. Another file in its place: shows again.
        a = await show('AGENTS.md:near', cleared);
        ok('another file in its place: shows again', !attentionCleared(a));
        a = await show('AGENTS.md:near,total:near', ack('instructions:MEMORY.md:over,total:near'));
        ok('one file for another beside the total: shows again', !attentionCleared(a));
        // 4. A stored Clear that says neither near nor over holds as near.
        a = await show('MEMORY.md:near', ack('instructions:MEMORY.md'));
        ok('a Clear that does not say how far holds while near', attentionCleared(a));
        a = await show('MEMORY.md:over', ack('instructions:MEMORY.md'));
        ok('and not once past the limit', !attentionCleared(a));
        // What a Clear made now stores: how far each file is.
        eq('a Clear keeps how far each file was', attentionFingerprint(await show('MEMORY.md:over,total:near', '')), ack('instructions:MEMORY.md:over,total:near'));
      } finally {
        delete window.__override['/v1/agents'];
        await refresh(false);
      }
    },
  });

  // HB-2118: a shared folder that was not there at the agent's last build was left out of it: its row and its Overview say so.
  Object.assign(T, {
    sharedFolderNotThere: async () => {
      const at = (name, atBuild) => ({ id: 'ds-' + name, kind: 'folder', access: 'ro', mountName: name, hostPath: '/srv/made-up/' + name, atBuild });
      const row = (name) => document.querySelector(`#dataList [data-ds="ds-${name}"]`)?.textContent ?? '';
      try {
        await withAgents((a) => a.id === 'a1' ? { ...a, dataSources: [at('recipes', 'gone'), at('menus', 'empty'), at('garden')] } : undefined);
        openV2Agent('a1', 'knowledge');
        await until(() => row('garden'));
        ok('the one left out says so, and names no place in the agent', row('recipes').includes('not there when it was last built') && !row('recipes').includes('/data/recipes'));
        ok('the empty one is mounted, and said', row('menus').includes('→ /data/menus') && row('menus').includes('empty and owned by root'));
        ok('the one that was there is as before', row('garden').includes('→ /data/garden') && !row('garden').includes('last built'));
        const box = document.createElement('div');
        box.innerHTML = agentNotices(v2Find('a1'));
        ok('its notices name it, with Rebuild', box.textContent.includes('Its shared folder /srv/made-up/recipes was not there when it was last built') && [...box.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Rebuild'));
        ok('and so does Alerts', agentAttention(v2Find('a1')).some((x) => x.key === 'folder:recipes'));
      } finally { v2Close(); await agentsCleanup(); }
    },
  });

  // HB-1999: an import gives a copy none of the folders of this machine it asked for. Its Data tab lists them, with the
  // access asked, each with an Add that goes through the add route: read-only first, writable only where the copy asked to
  // write (and asked again), one at its own path kept there. Made-up folders.
  Object.assign(T, {
    importedFoldersAskedOnDataTab: async () => {
      const asked = [{ path: '/srv/made-up/recipes', access: 'rw' }, { path: '/srv/made-up/menus', access: 'ro', atHostPath: true }];
      const given = (path, access, more) => ({ id: 'ds-' + path.split('/').pop(), kind: 'folder', access, mountName: path.split('/').pop(), hostPath: path, ...more });
      const rows = () => [...document.querySelectorAll('#dataList [data-asked]')];
      const press = (row, words) => [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === words).click();
      const sent = () => calls('POST', '/v1/agents/a1/data-sources').map((c) => c.body);
      try {
        await withAgents((a) => a.id === 'a1' ? { ...a, dataSources: [], foldersAsked: asked } : undefined);
        openV2Agent('a1', 'knowledge');
        await until(() => rows().length === 2);
        eq('each folder its copy asked for, listed', rows().map((r) => r.querySelector('code').textContent), ['/srv/made-up/recipes', '/srv/made-up/menus']);
        ok('with the access it asked for', rows()[0].textContent.includes('asked for read and write') && rows()[1].textContent.includes('asked for read-only · at its own path'));
        eq('read-only offered first; writable only where it asked to write', rows().map((r) => [...r.querySelectorAll('button')].map((b) => b.textContent.trim())), [['Add read-only', 'Add writable'], ['Add read-only']]);
        ok('none of them given yet', document.getElementById('dataList').textContent.includes('No folders'));
        // Writable: asked again first, and turned down: nothing sent (its button's action, awaited to its end).
        const writable = [...rows()[0].querySelectorAll('button')].find((b) => b.textContent.trim() === 'Add writable');
        eq('its button adds this folder writable', JSON.parse(writable.dataset.onClickArgs).slice(0, 2), [0, 'rw']);
        window.__confirmAnswer = false;
        await addAskedFolder(0, 'rw', writable);
        ok('asked first', window.__confirms.some((q) => q.includes('WRITE access to /srv/made-up/recipes')));
        eq('turned down: nothing sent', sent(), []);
        // Writable, said yes: the add route asked for write access, and drawn as given.
        const confirmsBefore = window.__confirms.length;
        window.__confirmAnswer = true;
        scenarioReply('POST /v1/agents/a1/data-sources', { id: 'a1', dataSources: [given('/srv/made-up/recipes', 'rw')], foldersAsked: [asked[1]] });
        press(rows()[0], 'Add writable');
        await until(() => sent().length === 1 && rows().length === 1);
        ok('asked again before it was sent', window.__confirms.slice(confirmsBefore).some((q) => q.includes('WRITE access to /srv/made-up/recipes')));
        eq('sent to the add route, writable', sent()[0], { kind: 'folder', access: 'rw', path: '/srv/made-up/recipes' });
        ok('drawn as given, writable', !!document.querySelector('#dataList [data-ds="ds-recipes"]')?.textContent.includes('writable'));
        eq('no longer listed as asked', rows().map((r) => r.querySelector('code').textContent), ['/srv/made-up/menus']);
        // Read-only, one press; the one at its own path keeps it.
        scenarioReply('POST /v1/agents/a1/data-sources', { id: 'a1', dataSources: [given('/srv/made-up/recipes', 'rw'), given('/srv/made-up/menus', 'ro', { mountAtHostPath: true })] });
        press(rows()[0], 'Add read-only');
        await until(() => sent().length === 2 && !document.getElementById('dataAsked'));
        eq('read-only, at its own path', sent()[1], { kind: 'folder', access: 'ro', path: '/srv/made-up/menus', atHostPath: true });
        ok('drawn as given, read-only', !!document.querySelector('#dataList [data-ds="ds-menus"]')?.textContent.includes('read-only'));
        v2Close();
        // An import the page waited for (201): its toast names them, and where they are listed.
        window.__answer = { 'POST /v1/agents/import': [{ status: 201, body: { kind: 'agent', id: 'restored-f', name: 'Test Agent', foldersAsked: asked } }] };
        await importAgentFile(new File(['not gzip'], 'test-agent.hatchabot'));
        eq('the restore names the folders asked for and where to add them', $('toastBox').textContent,
          'Test Agent restored — booting. Its copy asked for 2 folders of this machine (/srv/made-up/recipes, /srv/made-up/menus), given to it only once you add them: its Data tab lists them.');
        // Many: named up to 320 characters, as the server's outcome names them, then how many more.
        const many = Array.from({ length: 12 }, (_, i) => ({ path: `/srv/made-up/household-folder-number-${String(i).padStart(2, '0')}`, access: 'ro' }));
        window.__answer = { 'POST /v1/agents/import': [{ status: 201, body: { kind: 'agent', id: 'restored-g', name: 'Test Agent', foldersAsked: many } }] };
        await importAgentFile(new File(['not gzip'], 'test-agent.hatchabot'));
        eq('a long list is cut short', $('toastBox').textContent,
          `Test Agent restored — booting. Its copy asked for 12 folders of this machine (${many.slice(0, 7).map((f) => f.path).join(', ')}, and 5 more), given to it only once you add them: its Data tab lists them.`);
      } finally {
        window.__answer = {};
        delete window.__routes['POST /v1/agents/a1/data-sources'];
        window.__confirmAnswer = true;
        v2Close();
        await agentsCleanup();
      }
    },
  });
