  // 2026-10-23 (Chris's list): the Data tab says what each button does and where a repo lands; Test checks a source; Files sort and open in place; the console opens at once; own bots only; Context now.
  Object.assign(T, {
    dataTabSaysWhatItDoes: async () => {
      try {
        openV2Agent('a1', 'knowledge');
        await until(() => document.getElementById('dataList'));
        renderDataList([
          { id: 'd1', kind: 'folder', access: 'ro', mountName: 'notes', hostPath: '/home/you/notes' },
          { id: 'g1', kind: 'git', access: 'rw', mountName: 'thing', repoUrl: 'git@github.com:example-owner/thing.git', pubKey: 'ssh-ed25519 AAAAC3made-up-key-for-the-test test' },
        ]);
        const folderRow = document.querySelector('#dataList [data-ds="d1"]'), repoRow = document.querySelector('#repoList [data-ds="g1"]');
        ok('both rows drawn', !!folderRow && !!repoRow);
        ok('the folder\'s button says what it does: Make writable', [...folderRow.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Make writable'));
        ok('the repo\'s button says Make read-only', [...repoRow.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Make read-only'));
        ok('no arrow-style state words', !/→ writable|→ read-only/.test(folderRow.textContent + repoRow.textContent));
        ok('the repo row says where it is cloned', repoRow.textContent.includes('~/.openclaw/thing'));
        const key = document.getElementById('gitKeyOut'), repos = document.getElementById('repoList');
        ok('the deploy key box sits above the repo list, not in the drawer below', !!(key.compareDocumentPosition(repos) & Node.DOCUMENT_POSITION_FOLLOWING) && !key.closest('details'));
        // Test on the repo: the host refused the key → the message under the row, and the key shown again.
        window.__answer = window.__answer || {};
        window.__answer['POST /v1/agents/a1/data-sources/g1/check'] = [{ body: { ok: false, reason: 'key-not-added', message: 'The git host refused the deploy key. Add it to the repo (🔑 Deploy key), then test again.' } }];
        [...repoRow.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Test').click();
        await until(() => repoRow.querySelector('.ds-check')?.textContent.includes('refused the deploy key'));
        ok('a warning mark', repoRow.querySelector('.ds-check').textContent.startsWith('⚠️'));
        ok('the key is shown again, with its link', key.style.display !== 'none' && key.textContent.includes('Add deploy key') && key.textContent.includes('made-up-key'));
        eq('one check request', calls('POST', /\/v1\/agents\/a1\/data-sources\/g1\/check$/).length, 1);
        // Test on the folder: fine.
        window.__answer['POST /v1/agents/a1/data-sources/d1/check'] = [{ body: { ok: true, message: 'The folder is there and readable. The agent sees it at /data/notes after its next Rebuild.' } }];
        [...folderRow.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Test').click();
        await until(() => folderRow.querySelector('.ds-check')?.textContent.includes('/data/notes'));
        ok('a tick', folderRow.querySelector('.ds-check').textContent.startsWith('✅'));
      } finally {
        v2Close();
      }
    },
    filesSortAndOpenInPlace: async () => {
      const day = (d) => '2026-10-' + String(d).padStart(2, '0') + 'T12:00:00.000Z';
      window.__override['/v1/agents/a1/fs'] = { path: '', entries: [
        { name: 'b.md', type: 'file', size: 10, mtime: day(1) },
        { name: 'a.txt', type: 'file', size: 300, mtime: day(20) },
        { name: 'zdir', type: 'dir', size: 0, mtime: day(5) },
        { name: 'c.txt', type: 'file', size: 2000, mtime: day(10) },
      ] };
      window.__override['/v1/agents/a1/fs/file'] = 'hello from the stub file';
      const names = () => [...document.querySelectorAll('#v2FilesDrop tbody tr td:first-child')].map((td) => td.textContent.replace(/^[^\w.]+/, '').trim());
      const header = (label) => [...document.querySelectorAll('#v2FilesDrop thead a')].find((a) => a.textContent.startsWith(label));
      try {
        v2FilesSort = { key: 'name', dir: 1 };
        openV2Agent('a1', 'files');
        await until(() => document.querySelector('#v2FilesDrop tbody tr'));
        eq('folders first, then files by name', names(), ['zdir/', 'a.txt', 'b.md', 'c.txt']);
        header('Changed').click();
        await until(() => names()[1] === 'a.txt' && header('Changed')?.textContent.includes('▼'));
        eq('by when changed, newest first; the folder stays first', names(), ['zdir/', 'a.txt', 'c.txt', 'b.md']);
        header('Changed').click();
        await until(() => header('Changed')?.textContent.includes('▲'));
        eq('again: oldest first', names(), ['zdir/', 'b.md', 'c.txt', 'a.txt']);
        header('Size').click();
        await until(() => header('Size')?.textContent.includes('▼'));
        eq('by size, largest first', names(), ['zdir/', 'c.txt', 'a.txt', 'b.md']);
        ok('the order is remembered on this device', JSON.parse(localStorage.getItem('hb-files-sort')).key === 'size');
        header('Name').click();
        await until(() => header('Name')?.textContent.includes('▲'));
        // A text file opens here, with a way back — not in a new browser tab.
        const opened = window.open; let popped = 0; window.open = () => { popped++; return null; };
        try {
          [...document.querySelectorAll('#v2FilesDrop tbody a')].find((a) => a.textContent.trim() === 'a.txt').click();
          await until(() => document.getElementById('v2FileBody'));
          ok('the file\'s text is shown in the tab', document.getElementById('v2FileBody').textContent.includes('hello from the stub file'));
          ok('no new browser tab', popped === 0);
          const back = byText('#v2Files button', '← Back');
          ok('a Back button', !!back);
          ok('still a way to a new tab and to download', !!byText('#v2Files a', 'Open in a tab') && !!document.querySelector('#v2Files a[download]'));
          back.click();
          await until(() => document.querySelector('#v2FilesDrop tbody tr'));
          eq('back in the folder, same order', names(), ['zdir/', 'a.txt', 'b.md', 'c.txt']);
        } finally { window.open = opened; }
      } finally {
        v2Close();
        delete window.__override['/v1/agents/a1/fs']; delete window.__override['/v1/agents/a1/fs/file'];
        v2FilesSort = { key: 'name', dir: 1 }; try { localStorage.removeItem('hb-files-sort'); } catch {}
      }
    },
    filesMediaOpenInPlace: async () => {
      // Sound, video and PDF open in the tab too, with ← Back: the app on a phone's home screen has no browser
      // bar, so a new tab had no way back (Chris, 2026-10-23). What the browser cannot show only downloads.
      window.__override['/v1/agents/a1/fs'] = { path: 'media', entries: [
        { name: 'talk.mp3', type: 'file', size: 10, mtime: '' }, { name: 'clip.mp4', type: 'file', size: 10, mtime: '' },
        { name: 'plan.pdf', type: 'file', size: 10, mtime: '' }, { name: 'blob.bin', type: 'file', size: 10, mtime: '' },
      ] };
      const link = (n) => [...document.querySelectorAll('#v2FilesDrop tbody a')].find((a) => a.textContent.trim() === n);
      const realOpen = window.open; let popped = 0; window.open = () => { popped++; return null; };
      try {
        openV2Agent('a1', 'files');
        await v2LoadFiles('a1', 'media');
        await until(() => link('talk.mp3'));
        ok('a .bin is not a link (it only downloads)', !link('blob.bin') && !!byText('#v2FilesDrop td', 'blob.bin'));
        for (const [n, sel] of [['talk.mp3', 'audio[controls]'], ['clip.mp4', 'video[controls]'], ['plan.pdf', 'iframe']]) {
          link(n).click();
          const el = await until(() => document.querySelector('#v2FileBody ' + sel));
          ok(n + ' is shown by the browser\'s own ' + sel + ', inline: ' + el.getAttribute('src'), /fs\/file\?path=media%2F[\w.]+&inline=1$/.test(el.getAttribute('src')));
          ok(n + ': no new browser tab', popped === 0);
          const back = byText('#v2Files button', '← Back');
          ok(n + ': a Back button, Open in a tab and ⬇', !!back && !!byText('#v2Files a', 'Open in a tab') && !!document.querySelector('#v2Files a[download]'));
          back.click();
          await until(() => link('talk.mp3'));
        }
      } finally {
        window.open = realOpen;
        v2Close();
        delete window.__override['/v1/agents/a1/fs']; v2FilesPath.delete('a1');
      }
    },
    filesTextPreviewReadsUpToTheCap: async () => {
      // HB-1042: a log listed small that has grown to 3 MB since: the first 2 MB is shown, said so, and the rest is not read.
      const realFetch = window.__reply, CHUNK = 64 * 1024, TOTAL = 3 * 1024 * 1024;
      let pulled = 0;
      try {
        window.__override['/v1/agents/a1/fs'] = { path: 'logs', entries: [{ name: 'run.log', type: 'file', size: 1, mtime: '' }] };
        window.__intercept('GET /v1/agents/a1/fs/file', async () => {
          pulled = 0;
          const line = new TextEncoder().encode('x'.repeat(CHUNK - 1) + '\n');
          const body = window.__fixtureStream({ pull(c) { if (pulled >= TOTAL) return c.close(); pulled += CHUNK; c.enqueue(line); } }, { highWaterMark: 0 });
          return new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } });
        });
        openV2Agent('a1', 'files');
        await v2LoadFiles('a1', 'logs');
        await v2OpenFile('a1', 'logs', 'run.log', 1);
        const pre = await until(() => $('v2Files').querySelector('pre#v2FileBody'));
        eq('the first 2 MB is shown', pre.textContent.length, 2 * 1024 * 1024);
        ok('and it says there is more: ' + $('v2Files').textContent.slice(0, 300), $('v2Files').textContent.includes('Only the first 2 MB is shown'));
        ok('the rest is not read: ' + pulled, pulled <= 2 * 1024 * 1024 + CHUNK);
        ok('Open in a tab and ⬇ are still there', !!byText('#v2Files a', 'Open in a tab') && !!document.querySelector('#v2Files a[download]'));
      } finally {
        window.__reply = realFetch;
        v2Close();
        delete window.__override['/v1/agents/a1/fs']; v2FilesPath.delete('a1');
      }
    },
    consoleOpensAtOnce: async () => {
      seenReply('a1');
      const list = await (await fetch('/v1/agents')).json();
      const A = list.find((x) => !x.ops && (x.role ? x.role === 'owner' : true) && x.state === 'RUNNING');
      ok('a running agent of mine', !!A);
      window.__override['/v1/agents/' + A.id + '/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/' + A.id + '/console/pending'] = { pending: 0 };
      try { localStorage.removeItem('hb-console-tabs'); } catch {}
      const realFetch = window.__reply;
      let release; const gate = window.__heldReply((r) => { release = r; });
      window.__intercept(`GET /v1/agents/${A.id}/console/access`, async (input, init) => { const url = String(typeof input === 'string' ? input : input.url); await gate; return realFetch(input, init); });
      try {
        const opening = openGateway(A.id, A.slug);
        await until(() => consoleDlg.open);
        const cover = document.getElementById('consoleCover');
        ok('the panel is open with a spinner BEFORE the server has answered', !cover.hidden && cover.textContent.includes('Opening the console…'));
        eq('titled with the agent', document.getElementById('consoleTitle').textContent, A.name);
        release();
        await opening;
        ok('the frame now points at the console', (document.getElementById('consoleFrame').getAttribute('src') || '').includes('/v1/agents/' + A.id + '/console-ui/chat'));
      } finally {
        window.__reply = realFetch;
        if (consoleDlg.open) closeConsole();
        delete window.__override['/v1/agents/' + A.id + '/console/access']; delete window.__override['/v1/agents/' + A.id + '/console/pending'];
        consoleTabs = []; try { localStorage.removeItem('hb-console-tabs'); } catch {}
      }
    },
    poolOwnBotsOnly: async () => {
      const was = myAccount.prefs;
      try {
        myAccount.prefs = { ownBotsOnly: false };
        await openAiDlg(); showTab('pool');
        await until(() => document.getElementById('poolOwnOnly') && document.getElementById('poolList').textContent !== 'Loading…');
        const box = document.getElementById('poolOwnOnly');
        ok('off to begin with', !box.checked);
        window.__answer = window.__answer || {};
        window.__answer['PATCH /v1/account/prefs'] = [{ body: { prefs: { ownBotsOnly: true }, availableBots: 0 } }];
        box.checked = true; box.dispatchEvent(new Event('change'));
        await until(() => myAccount.prefs?.ownBotsOnly === true);
        const sent = calls('PATCH', /\/v1\/account\/prefs$/);
        eq('the choice is saved at once', sent.map((c) => c.body), [{ ownBotsOnly: true }]);
        await until(() => calls('GET', /\/v1\/pool$/).length >= 2); // the pool is read again, the count following the choice
        ok('the box stays ticked after the redraw', document.getElementById('poolOwnOnly').checked);
      } finally {
        myAccount.prefs = was;
        if (aiDlg.open) aiDlg.close();
      }
    },
    poolBotLeftByADeletedAgent: async () => {
      // HB-1546, HB-1767: a bot whose agent is deleted was "in use" for good, with nothing to press.
      const was = window.__override['/v1/pool'];
      const bots = [
        { username: 'kitchen_helper_bot', mine: true, leasedTo: 'a1', leasedToName: 'Kitchen Helper' },
        { username: 'old_garden_bot', mine: true, leasedTo: 'gone', leasedToName: 'Garden Notes', agentDeleted: true },
      ];
      window.__override['/v1/pool'] = { availableBots: 0, bots };
      try {
        await openAiDlg(); showTab('pool');
        await until(() => document.getElementById('poolList').textContent.includes('old_garden_bot'));
        const row = (u) => [...document.querySelectorAll('#poolList .pair')].find((r) => r.textContent.includes('@' + u));
        const buttons = (u) => [...row(u).querySelectorAll('button')].map((b) => b.textContent.trim());
        eq('a bot in use has nothing to press', buttons('kitchen_helper_bot'), []);
        ok('the other says whose it was: ' + row('old_garden_bot').textContent.trim(), row('old_garden_bot').textContent.includes('Garden Notes, deleted') && !row('old_garden_bot').textContent.includes('in use'));
        eq('and can be deleted, no more', buttons('old_garden_bot'), ['🗑 Delete']);
        ok('in a group of its own', document.getElementById('poolList').textContent.includes('Left by a deleted agent'));
        ok('and not counted in use: ' + document.getElementById('poolStatus').textContent, document.getElementById('poolStatus').textContent.includes('1 in use by agents'));
        window.__answer = { ...window.__answer, 'DELETE /v1/pool/old_garden_bot': [{ body: { removed: true, availableBots: 0 } }] };
        window.__override['/v1/pool'] = { availableBots: 0, bots: bots.slice(0, 1) };
        row('old_garden_bot').querySelector('button').click();
        await until(() => !document.getElementById('poolList').textContent.includes('old_garden_bot'));
        eq('asked of the server by name', calls('DELETE', /\/v1\/pool\//).at(-1).url, '/v1/pool/old_garden_bot');
      } finally {
        if (was === undefined) delete window.__override['/v1/pool']; else window.__override['/v1/pool'] = was;
        if (aiDlg.open) aiDlg.close();
      }
    },
    settingsMessagingTab: async () => {
      // The owner (2026-11-07): Settings → Telegram, Slack and Discord on one tab, Messaging; every control kept.
      // The owner (2026-11-09): all three at once was "too much on one screen" — one at a time, picked from a list.
      const el = (id) => document.getElementById(id);
      const seen = (e) => (e.checkVisibility ? e.checkVisibility() : e.offsetParent !== null);
      const selected = () => document.querySelector('#v2SettingsTabs .tab[aria-selected="true"]')?.textContent;
      const panes = ['panePool', 'paneSlack', 'paneDiscord'].map(el);
      const showing = () => panes.filter((x) => !x.hidden && seen(x)).map((x) => x.id);
      const pick = (v) => { el('v2MsgApp').value = v; el('v2MsgApp').dispatchEvent(new Event('change')); };
      const n = (re) => calls('GET', re).length;
      try {
        localStorage.removeItem('hb-settings-messaging');
        await openAiDlg();
        const tabs = [...document.querySelectorAll('#v2SettingsTabs .tab')].map((b) => b.textContent);
        ok('one Messaging tab, none for Telegram, Slack or Discord: ' + tabs.join(' | '), tabs.includes('Messaging') && !tabs.some((x) => /^(Telegram|Slack|Discord)$/.test(x)));
        eq('between Classes and Connections', tabs.slice(tabs.indexOf('Classes'), tabs.indexOf('Classes') + 3), ['Classes', 'Messaging', 'Connections']);
        ok('no app list on the AI tab', !seen(el('v2MsgPick')));
        const before = [n(/\/v1\/pool$/), n(/\/v1\/slack-apps$/), n(/\/v1\/discord-bots$/)];
        byText('#v2SettingsTabs .tab', 'Messaging').click();
        ok('the app list shows', seen(el('v2MsgPick')));
        eq('it lists Telegram, Slack and Discord', [...el('v2MsgApp').options].map((o) => o.textContent), ['Telegram', 'Slack', 'Discord']);
        eq('Telegram first, alone', [el('v2MsgApp').value, showing()], ['pool', ['panePool']]);
        ok('above the pane', el('v2MsgPick').getBoundingClientRect().bottom <= panes[0].getBoundingClientRect().top + 1);
        ok('no heading repeats the list', panes.every((x) => !x.querySelector('.v2settingshead') || !seen(x.querySelector('.v2settingshead'))));
        await until(() => n(/\/v1\/pool$/) > before[0]);
        eq('only Telegram is read', [n(/\/v1\/slack-apps$/), n(/\/v1\/discord-bots$/)], before.slice(1));
        pick('slack');
        eq('Slack alone, the tab still Messaging', [showing(), selected()], [['paneSlack'], 'Messaging']);
        await until(() => n(/\/v1\/slack-apps$/) > before[1]);
        el('spoolBot').value = ''; el('spoolApp').value = ''; el('spoolAddBtn').click();
        await until(() => el('spoolErr').textContent.includes('Paste both tokens'));
        pick('discord');
        eq('Discord alone', showing(), ['paneDiscord']);
        await until(() => n(/\/v1\/discord-bots$/) > before[2]);
        el('dpoolToken').value = ''; el('dpoolAddBtn').click();
        await until(() => el('dpoolErr').textContent.includes('Paste the bot token'));
        el('spoolErr').textContent = ''; el('dpoolErr').textContent = '';
        const ids = ['poolStatus', 'poolOwnOnly', 'poolToken', 'poolAddBtn', 'poolList', 'botInvDrawer', 'spoolBot', 'spoolApp', 'spoolAddBtn', 'spoolList', 'dpoolToken', 'dpoolAddBtn', 'dpoolList'];
        ok('every control is there: ' + ids.filter((id) => !panes.some((x) => x.contains(el(id)))).join(', '), ids.every((id) => panes.some((x) => x.contains(el(id)))));
        byText('#v2SettingsTabs .tab', 'You').click();
        ok('another tab hides the list and all three', !seen(el('v2MsgPick')) && panes.every((x) => x.hidden));
        ok('a tab of two parts keeps its headings', seen(el('paneAccess').querySelector('.v2settingshead')) && seen(el('paneOperator').querySelector('.v2settingshead')));
        aiDlg.close();
        await openAiDlg('messaging');
        eq('Messaging opens on the app shown last', [selected(), el('v2MsgApp').value, showing()], ['Messaging', 'discord', ['paneDiscord']]);
        aiDlg.close();
        // Every way in that names one of the three opens Messaging on it.
        for (const [link, want] of [['pool', 'pool'], ['telegram', 'pool'], ['slack', 'slack'], ['discord', 'discord']]) {
          await openAiDlg(link);
          eq(link + ' opens', [selected(), el('v2MsgApp').value, showing()], ['Messaging', want, [TABS[want]]]);
          aiDlg.close();
        }
      } finally {
        try { localStorage.removeItem('hb-settings-messaging'); } catch {}
        if (aiDlg.open) aiDlg.close();
      }
    },
    newAgentTelegramOff: async () => {
      scenarioReply('POST /v1/agents', newAgentView, 202);
      // The owner (2026-11-07): "I found myself unclicking the use telegram selection box a lot" — off until ticked.
      const el = (id) => document.getElementById(id);
      const shown = (id) => getComputedStyle(el(id)).display !== 'none';
      const creates = () => calls('POST', /\/v1\/agents$/);
      const open = async () => { el('fabBtn').click(); await until(() => createDlg.open); };
      const was = poolAvail;
      try {
        poolAvail = 3;
        await open();
        ok('Telegram starts unticked', !el('agentTelegram').checked);
        ok('the pool choice waits for it', !shown('agentPoolRow') && el('agentPoolEmptyNote').hidden);
        const said = createDlg.textContent.replace(/\s+/g, ' ');
        ok('it says where task results go without a chat app: ' + said.slice(said.indexOf('Use Telegram'), said.indexOf('Use Telegram') + 260), said.includes("its scheduled tasks' results arrive in its console conversation (the blue dot on its icon), not on your phone"));
        el('agentTelegram').click();
        ok('ticked: the pool choice, on', shown('agentPoolRow') && el('agentUsePool').checked && el('agentPoolEmptyNote').hidden);
        el('agentTelegram').click();
        ok('unticked: gone again', !shown('agentPoolRow'));
        el('agentName').value = 'Pantry Notes';
        const n0 = creates().length;
        await createAgent();
        const made = creates().slice(n0);
        eq('one create', made.length, 1);
        eq('it asks for no bot, and says so', [made[0].body.telegram, made[0].body.skipPool], [false, undefined]);
        ok('the form closed', !createDlg.open);
        // Ticked, then cancelled: the next agent starts unticked again.
        await open(); el('agentTelegram').click(); createDlg.close();
        await open();
        ok('each open starts unticked', !el('agentTelegram').checked && !shown('agentPoolRow'));
        // Asked for: a bot; declining the pool asks for a bespoke one.
        el('agentTelegram').click(); el('agentUsePool').click();
        el('agentName').value = 'Pantry Notes Two';
        await createAgent();
        eq('ticked: Telegram, and a bespoke bot', [creates().at(-1).body.telegram, creates().at(-1).body.skipPool], [true, true]);
        // An empty pool: the BotFather warning comes only with Telegram.
        poolAvail = 0;
        await open();
        ok('no warning while it is off', el('agentPoolEmptyNote').hidden);
        el('agentTelegram').click();
        ok('ticked with an empty pool: the warning, no pool choice', !el('agentPoolEmptyNote').hidden && !shown('agentPoolRow'));
      } finally {
        poolAvail = was;
        if (createDlg.open) createDlg.close();
        el('agentName').value = ''; el('agentTelegram').checked = false; agentTelegramChanged();
      }
    },
    autoPlacementPassesOverAnOfflineRunner: async () => {
      scenarioReply('POST /v1/agents', newAgentView, 202);
      // HB-1039: Auto takes the least-loaded runner that answers, not one the hosts list says is offline; with every
      // runner offline it says so and sends nothing. Made-up machines.
      const el = (id) => document.getElementById(id);
      const creates = () => calls('POST', /\/v1\/agents$/);
      const had = hosts;
      const open = async () => { el('fabBtn').click(); await until(() => createDlg.open); el('agentHost').value = 'auto'; onHostPicked(); };
      try {
        hosts = [{ id: 'h1', name: 'This machine', kind: 'local', agentCount: 5 },
          { id: 'r-off', name: 'Garage Box', kind: 'remote', agentCount: 0, reachable: false },
          { id: 'r-on', name: 'Attic Box', kind: 'remote', agentCount: 1, reachable: true },
          { id: 'r-new', name: 'Shed Box', kind: 'remote', agentCount: 2 }];
        await open();
        el('agentName').value = 'Pantry Notes';
        let n0 = creates().length;
        await createAgent();
        eq('Auto: the least-loaded runner that answers', creates().slice(n0).map((c) => c.body.hostId), ['r-on']);
        // One whose answer is not known yet is still a choice.
        hosts = hosts.map((h) => (h.id === 'r-on' ? { ...h, reachable: false } : h));
        await open();
        el('agentName').value = 'Pantry Notes Two';
        n0 = creates().length;
        await createAgent();
        eq('not known: still a choice', creates().slice(n0).map((c) => c.body.hostId), ['r-new']);
        // Every runner offline: said, and nothing sent.
        hosts = hosts.map((h) => (h.kind === 'local' ? h : { ...h, reachable: false }));
        await open();
        el('agentName').value = 'Pantry Notes Three';
        n0 = creates().length;
        await createAgent();
        eq('every runner offline: nothing sent', creates().length - n0, 0);
        ok('and it says so: ' + el('createErr').textContent, /^No runner answers just now \(Garage Box, Attic Box, Shed Box\), so Auto has nowhere to put it\. Choose This machine, or try again once a runner answers\.$/.test(el('createErr').textContent));
        ok('the form stays open', createDlg.open);
      } finally {
        hosts = had;
        if (createDlg.open) createDlg.close();
        el('agentName').value = ''; el('createErr').textContent = '';
      }
    },
    sheetDesktopKeepsItsClose: async () => {
      // The phone's ‹ Back (2026-11-07) is the phone's: a desktop keeps the ✕ and the full-height sheet.
      try {
        openV2Agent('a1');
        const bar = document.getElementById('v2AgentBar');
        const x = bar.querySelector('.v2sclose'), back = bar.querySelector('.v2sback');
        ok('the ✕ shows', !!x && getComputedStyle(x).display !== 'none' && x.getAttribute('aria-label') === 'Close');
        ok('no ‹ Back', !!back && getComputedStyle(back).display === 'none');
        eq('the sheet runs from the top', Math.round(v2AgentDlg.getBoundingClientRect().top), 0);
        x.click();
        ok('✕ closes it', !v2AgentDlg.open);
        // The check's Chrome does not always deliver a dialog's close event: sent as a browser would, so the next check starts clean.
        v2AgentDlg.dispatchEvent(new Event('close'));
      } finally { v2Close(); }
    },
    usageContextNow: async () => {
      window.__override['/v1/token-health'] = { rows: [
        { agent: 'Kitchen', id: 'a1', state: 'running', model: 'anthropic/claude-opus-4-8', conversation: { calls: 12, ctxK: { p50: 40, p90: 90, max: 120 }, mainNowK: 180, mainAt: new Date().toISOString(), windowK: 200 } },
        { agent: 'Garden', id: 'a2', state: 'asleep', model: 'claude-sonnet-4-5', readHoursAgo: 3, conversation: { calls: 2, ctxK: { p50: 10, p90: 12, max: 12 }, mainNowK: 30 }, contextCap: { tokens: 150000, applied: true, compactsAtK: 130 } },
      ] };
      try {
        openFleetUsage();
        await until(() => document.querySelector('#fleetContextNow table'));
        const rows = [...document.querySelectorAll('#fleetContextNow tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent.trim()));
        eq('the fullest conversation first', rows.map((r) => r[0].split(' ')[0]), ['Kitchen', 'Garden']);
        const capSel = (id) => document.querySelector('#fleetContextNow tr[data-agent="' + id + '"] select.ctxcap');
        ok('Kitchen: 180K of a 200K window = 90%', rows[0][1] === 'claude-opus-4-8' && rows[0][2] === '180K' && rows[0][3] === '200K' && rows[0][5] === '90%');
        eq('Kitchen has no cap; the menu offers only caps below its window', [capSel('a1').value, [...capSel('a1').options].map((o) => o.textContent)], ['', ['None', '100K', '150K']]);
        ok('Garden: Full counts against the cap Hatchabot set', rows[1][2] === '30K' && capSel('a2').value === '150000' && rows[1][5] === '20%');
        ok('one column, the median call, then the last call', rows[0][6] === '40K' && rows[0].length === 8 && !rows[0].includes('90K'));
        ok('the note says what it means', document.getElementById('fleetContextNow').textContent.includes('Median call') && !document.getElementById('fleetContextNow').textContent.includes('1 in 10'));
      } finally {
        fleetUsageDlg.close();
        delete window.__override['/v1/token-health'];
      }
    },
    usageContextCap: async () => {
      // Set or take off a cap where its figures are (Chris, 2026-10-25): it asks first, and a No changes nothing.
      window.__override['/v1/token-health'] = { rows: [
        { agent: 'Kitchen', id: 'a1', state: 'running', billing: 'api', model: 'claude-opus-4-8', conversation: { calls: 12, ctxK: { p50: 140, p90: 170, max: 190 }, mainNowK: 180, mainAt: new Date().toISOString(), windowK: 1000 } },
        { agent: 'Garden', id: 'a2', state: 'asleep', billing: 'api', model: 'claude-sonnet-4-5', conversation: { calls: 2, ctxK: { p50: 10, p90: 12, max: 12 }, mainNowK: 30 }, contextCap: { tokens: 150000, applied: false, compactsAtK: 130 } },
        { agent: 'Local', id: 'a3', state: 'running', billing: 'local', model: 'qwen3', conversation: { calls: 4, ctxK: { p50: 8, p90: 9, max: 9 }, mainNowK: 9 } },
      ] };
      window.__answer = window.__answer || {};
      const capSel = (id) => document.querySelector('#fleetContextNow tr[data-agent="' + id + '"] select.ctxcap');
      const puts = (id) => calls('PUT', new RegExp('^/v1/agents/' + id + '/context-cap$'));
      const was = window.__confirmAnswer;
      try {
        openFleetUsage();
        // The page keeps the last scenario's table until this reading arrives: wait for a row only it has.
        await until(() => document.querySelector('#fleetContextNow tr[data-agent="a3"]'));
        ok('a local model has no menu', !capSel('a3'));
        const kitchenCells = [...document.querySelector('#fleetContextNow tr[data-agent="a1"]').children].map((td) => td.textContent.trim());
        eq('a 1M window reads 1M (it read "1.0kK")', kitchenCells[3], '1M');
        ok('a cap not yet in its settings says so', document.querySelector('#fleetContextNow tr[data-agent="a2"]').textContent.includes('pending'));
        // No: nothing sent, the menu goes back.
        window.__confirmAnswer = false;
        const asked = window.__confirms.length;
        capSel('a1').value = '150000'; capSel('a1').dispatchEvent(new Event('change'));
        // Asked in the page's own dialog (askConfirm, HB-1626): its answer comes after the change event.
        await until(() => window.__confirms.length === asked + 1 && capSel('a1').value === '');
        ok('it asks, saying the conversation is past the point: ' + window.__confirms.at(-1), window.__confirms.length === asked + 1 && window.__confirms.at(-1).includes('about 130K') && window.__confirms.at(-1).includes('180K now'));
        ok('a No sends nothing and puts the menu back', !puts('a1').length && capSel('a1').value === '');
        // Yes: set.
        window.__confirmAnswer = true;
        window.__answer['PUT /v1/agents/a1/context-cap'] = [{ body: { tokens: 150000, outcome: 'applied', compactsAt: 130000, message: '"Kitchen" now compacts its conversations at about 130K tokens.' } }];
        const reads = calls('GET', /^\/v1\/token-health$/).length;
        capSel('a1').value = '150000'; capSel('a1').dispatchEvent(new Event('change'));
        await until(() => puts('a1').length === 1);
        eq('a cap is sent', puts('a1')[0].body, { tokens: 150000 });
        await until(() => document.getElementById('toastBox').textContent.includes('compacts its conversations at about 130K'));
        await until(() => calls('GET', /^\/v1\/token-health$/).length > reads);
        // Taking one off.
        await until(() => capSel('a2'));
        const pending = '"Garden"\'s cap comes off when it is next running.';
        window.__answer['PUT /v1/agents/a2/context-cap'] = [{ body: { tokens: null, outcome: 'pending', message: pending } }];
        const askedBefore = window.__confirms.length;
        capSel('a2').value = ''; capSel('a2').dispatchEvent(new Event('change'));
        await until(() => window.__confirms.length > askedBefore);
        ok('taking it off asks too: ' + window.__confirms.at(-1), window.__confirms.at(-1).includes("Take Garden's context cap off"));
        await until(() => puts('a2').length === 1);
        eq('null takes it off', puts('a2')[0].body, { tokens: null });
        await until(() => $('toastBox').textContent.includes(pending));
      } finally {
        window.__confirmAnswer = was;
        if (window.__answer) delete window.__answer['PUT /v1/agents/a1/context-cap'];
        if (window.__answer) delete window.__answer['PUT /v1/agents/a2/context-cap'];
        fleetUsageDlg.close();
        delete window.__override['/v1/token-health'];
      }
    },
    storageBlockedStillPaints: async () => {
      // A browser that blocks storage used to stop renderV2 before the grid (audit, 2026-10-23).
      const desc = Object.getOwnPropertyDescriptor(window, 'localStorage');
      let blocked = false;
      try { Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new DOMException('denied', 'SecurityError'); } }); blocked = true; } catch {}
      if (!blocked) return; // this browser does not let a page redefine it: nothing to check here
      try {
        let threw = false;
        try { localStorage.getItem('x'); } catch { threw = true; }
        ok('storage really is blocked for the test', threw);
        // renderV2 used to throw here (v2RenderWho's unguarded read) before it drew the grid.
        let err = ''; try { renderV2(); } catch (e) { err = String(e && e.stack || e).slice(0, 400); }
        ok('renderV2 survives blocked storage' + (err ? ' (threw: ' + err + ')' : ''), !err);
        ok('the agents are on screen', document.querySelectorAll('#v2groups .v2agent').length > 0);
      } finally {
        if (desc) Object.defineProperty(window, 'localStorage', desc); else delete window.localStorage;
      }
    },
  });
