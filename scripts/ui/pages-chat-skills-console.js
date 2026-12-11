  Object.assign(T, {
    modalOnlyDialogs: async () => {
      // A stray click outside must not close the recovery code before "I've saved it", nor the sign-in (night review #19).
      const outside = (dlg) => dlg.dispatchEvent(new MouseEvent('click', { clientX: 3, clientY: 3, bubbles: true, cancelable: true }));
      // Esc as a browser takes it: the key (here aimed at the page behind, outside the dialog), then, if not stopped,
      // the dialog's cancel algorithm: a 'cancel' event, and a close unless it is refused. Both must hold it.
      const escape = (dlg) => {
        const key = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        document.body.dispatchEvent(key);
        if (dlg.dispatchEvent(new Event('cancel', { cancelable: true }))) dlg.close();
        return { keyStopped: key.defaultPrevented, stillOpen: dlg.open };
      };
      showRecoveryCode('WXYZ-1234-TEST');
      outside(recoveryDlg);
      ok('the recovery code stays open', recoveryDlg.open && document.getElementById('recoveryCode').textContent === 'WXYZ-1234-TEST');
      eq('Esc is refused too', escape(recoveryDlg), { keyStopped: true, stillOpen: true });
      document.getElementById('recoverySaved').checked = true;
      outside(recoveryDlg);
      ok('once saved, it may go', !recoveryDlg.open);
      // Backup codes the same way; once saved, the click is Done: off the page, and what waits on them goes on (review of HB-0500).
      let codesSettled = false;
      showBackupCodes(['WXYZ-1234-TEST'], 'o1').then(() => { codesSettled = true; });
      outside(backupDlg);
      ok('backup codes stay open', backupDlg.open && $('backupCodes').textContent === 'WXYZ-1234-TEST');
      eq('Esc is refused there too', escape(backupDlg), { keyStopped: true, stillOpen: true });
      $('backupSaved').checked = true;
      outside(backupDlg);
      await sleep(0);
      ok('once saved, they go, and are settled', !backupDlg.open && $('backupCodes').textContent === '' && codesSettled);
      // The second-factor prompt goes only by its buttons: a stray click left its request waiting, and every later prompt with it.
      let asked = 'waiting';
      askSecondFactor('step-up').then(() => { asked = 'given'; }, () => { asked = 'refused'; });
      await until(() => sfDlg.open);
      outside(sfDlg);
      ok('the prompt stays open', sfDlg.open);
      eq('Esc is refused', escape(sfDlg), { keyStopped: true, stillOpen: true });
      // Taken off the screen some other way (a browser letting a second Esc through). The check's Chrome does not
      // always deliver a dialog's close event, so it is sent here as a browser would.
      sfDlg.close(); sfDlg.dispatchEvent(new Event('close'));
      ok('while its request waits, it comes back', sfDlg.open);
      sfDlg.close();
      const again = askSecondFactor('step-up');
      ok('the next ask shows it again', sfDlg.open);
      await sfCancel(); await again.catch(() => {});
      ok('and Cancel answers it', asked === 'refused');
      loginDlg.showModal();
      outside(loginDlg);
      ok('the sign-in stays open', loginDlg.open);
      loginDlg.close();
      v2IconDlg.showModal();
      const r = v2IconDlg.getBoundingClientRect();
      if (r.left > 3 && r.top > 3) { outside(v2IconDlg); ok('an ordinary dialog still closes on an outside click', !v2IconDlg.open); }
      if (v2IconDlg.open) v2IconDlg.close();
    },
    plainHttpSignIn: async () => {
      // Signing in over plain http from another device says it crosses the network in the clear (HB-0109).
      ok('a LAN address over http is warned', plainHttpFromAfar({ protocol: 'http:', hostname: '192.168.1.20' }));
      ok('the https address is not', !plainHttpFromAfar({ protocol: 'https:', hostname: 'hatchabot.tail0000.ts.net' }));
      ok('nor this machine itself', !plainHttpFromAfar({ protocol: 'http:', hostname: 'localhost' }) && !plainHttpFromAfar({ protocol: 'http:', hostname: '127.0.0.1' }));
      showLogin();
      await until(() => loginDlg.open);
      ok('on this machine the sign-in shows no warning', document.getElementById('loginPlainHttp').hidden);
      loginDlg.close();
    },
    memberPane: async () => {
      // A member of a Discord-only agent is sent to Discord; an asleep agent still offers its link (night review #20).
      const list = await (await fetch('/v1/agents')).json();
      const base = list.find((a) => a.id === 'a1');
      window.__override['/v1/agents'] = [...list,
        { ...base, id: 'm1', name: 'Club Bot', role: 'member', ownerId: 'o2', botUsername: undefined, deepLink: undefined, otherChannels: [{ kind: 'discord', deepLink: 'https://discord.com/users/1' }] },
        { ...base, id: 'm2', name: 'Nap Bot', role: 'member', ownerId: 'o2', state: 'STOPPED', hibernatedAt: new Date().toISOString() },
        { ...base, id: 'm3', name: 'Off Bot', role: 'member', ownerId: 'o2', state: 'STOPPED', hibernatedAt: undefined },
        { ...base, id: 'm4', name: 'Broke Bot', role: 'member', ownerId: 'o2', state: 'FAILED' },
        { ...base, id: 'm5', name: 'Old Bot', role: 'member', ownerId: 'o2', state: 'ARCHIVED' }];
      await refresh(false);
      openV2Agent('m1');
      let t = document.getElementById('v2Pane').textContent;
      ok('Discord, not Telegram: ' + t.replace(/\s+/g, ' ').slice(0, 160), t.includes('Open in Discord') && t.includes('answers in Discord') && !t.includes('Telegram') && !t.includes('Not running'));
      v2Close();
      openV2Agent('m2');
      t = document.getElementById('v2Pane').textContent;
      ok('asleep, with its link: ' + t.replace(/\s+/g, ' ').slice(0, 160), t.includes('Open in Telegram') && t.includes('a message wakes it') && !t.includes('Not running'));
      v2Close();
      // Wake, Start, Retry, Inspect and Restore are the owner's: the server answers a member 404 (review, 2026-10-09).
      for (const id of ['m2', 'm3', 'm4', 'm5']) {
        openV2Agent(id);
        const bar = [...document.querySelectorAll('#v2AgentBar button')].map((b) => b.textContent.trim());
        ok(id + ': no lifecycle buttons for a member: ' + bar.join(' | '), !bar.some((l) => /Wake|Start|Retry|Inspect|Restore/.test(l)));
        v2Close();
      }
      delete window.__override['/v1/agents'];
      await refresh(false);
    },
    notRunningWording: async () => {
      // A rebuilding agent is not "stopped — start it" (night review #22).
      const g = agents.find((a) => a.name === 'Grocery Runner');
      ok('a rebuilding agent in the stub', g && g.state === 'REBUILDING');
      openV2Agent(g.id, 'usage');
      let t = document.getElementById('v2Pane').textContent;
      ok('usage says rebuilt: ' + t.slice(0, 120), t.includes('being rebuilt') && !t.includes('stopped'));
      openV2Agent(g.id, 'schedule');
      t = document.getElementById('v2Pane').textContent;
      ok('schedule says rebuilt: ' + t.slice(0, 120), t.includes('being rebuilt') && !t.includes('Start it'));
      v2Close();
    },
    hiddenTabPauses: async () => {
      // A hidden tab stops polling and catches up when shown (night review #23).
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      await refresh(false);
      ok('paused while hidden', pollPaused === true);
      const n = calls('GET', /^\/v1\/agents$/).length;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
      await until(() => calls('GET', /^\/v1\/agents$/).length > n);
      await until(() => pollPaused === false);
      delete document.hidden;
    },
    hiddenTabNotRead: async () => {
      // The 20-second "you have read it" tick skips a hidden browser tab (review, 2026-10-09).
      const seen = () => calls('POST', /\/v1\/agents\/a1\/seen$/).length;
      const prevId = consoleAgentId;
      try {
        consoleAgentId = 'a1'; consoleDlg.showModal();
        // Its chat on the screen (HB-1147: only the chat counts as read). The runner's /v1 frame is an opaque error page.
        $('consoleFrame').setAttribute('src', '/v1/agents/a1/console-ui/chat?session=agent%3Ahomework-helper%3Amain'); $('consoleCover').hidden = true;
        await until(() => { try { void $('consoleFrame').contentWindow.location.href; return false; } catch { return true; } }, 120000);
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        const n = seen();
        consoleSeenTick();
        eq('hidden: not marked read', seen() - n, 0);
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        consoleSeenTick();
        eq('shown: marked read', seen() - n, 1);
      } finally {
        delete document.hidden;
        if (consoleDlg.open) consoleDlg.close();
        $('consoleFrame').src = 'about:blank';
        consoleAgentId = prevId;
      }
    },
    consoleTabsMove: async () => {
      // The console's tabs in the order you want: Alt+← / Alt+→ on a tab, or drag one onto another (it lands on the side
      // it is dropped). The order is kept with the open tabs, and a poll's redraw during a drag leaves the tab in hand.
      const order = () => consoleTabs.map((t) => t.id);
      const tab = (id) => $('consoleTabBar').querySelector('.ctab[data-tab="' + id + '"]');
      const drag = (type, el, x) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, clientX: x ?? 0, dataTransfer: new DataTransfer() }));
      try {
        if (consoleDlg.open) closeConsole();
        consoleTabs = ['a1', 'a2', 'a4'].map((id) => ({ id, slug: v2Find(id).slug, frame: null, url: null, used: 0 }));
        consoleDlg.showModal(); // the bar alone, no agent's console loading: a closed dialog's tabs take no keyboard
        renderConsoleTabs();
        eq('three tabs, each one draggable', [...$('consoleTabBar').querySelectorAll('.ctab')].map((el) => [el.dataset.tab, el.draggable]), [['a1', true], ['a2', true], ['a4', true]]);
        ok('its title says how to move it', tab('a1').querySelector('.ctabgo').title.includes('drag to move it'));
        // The keyboard.
        const go = tab('a1').querySelector('.ctabgo'); go.focus();
        go.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true }));
        eq('Alt+→: one place later', order(), ['a2', 'a1', 'a4']);
        eq('the keyboard stays on the tab moved', document.activeElement?.dataset?.id, 'a1');
        eq('kept with the open tabs', JSON.parse(localStorage.getItem('hb-console-tabs')), ['a2', 'a1', 'a4']);
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true }));
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true }));
        eq('at the end it stays the last', order(), ['a2', 'a4', 'a1']);
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
        eq('an arrow alone moves nothing', order(), ['a2', 'a4', 'a1']);
        // A drag: the last tab dropped on the first one's near side.
        const held = tab('a1');
        drag('dragstart', held);
        ok('the tab in hand is marked', held.classList.contains('dragging') && consoleDragId === 'a1');
        renderConsoleTabs(); // a poll
        ok('a redraw under the drag leaves it in hand', tab('a1') === held);
        drag('dragover', tab('a2'), tab('a2').getBoundingClientRect().left - 1);
        ok('where it would land is shown: before the first', tab('a2').classList.contains('dropb') && !tab('a2').classList.contains('dropa'));
        drag('drop', tab('a2'), tab('a2').getBoundingClientRect().left - 1);
        eq('dropped before the first: it is the first', order(), ['a1', 'a2', 'a4']);
        eq('the drag is over, its marks gone', [consoleDragId, $('consoleTabBar').querySelectorAll('.dragging, .dropb, .dropa').length], [null, 0]);
        // Dropped on another's far side.
        drag('dragstart', tab('a1'));
        drag('dragover', tab('a4'), tab('a4').getBoundingClientRect().right + 1);
        ok('where it would land is shown: after the last', tab('a4').classList.contains('dropa'));
        drag('drop', tab('a4'), tab('a4').getBoundingClientRect().right + 1);
        eq('dropped after the last: it is the last', order(), ['a2', 'a4', 'a1']);
        eq('kept', JSON.parse(localStorage.getItem('hb-console-tabs')), ['a2', 'a4', 'a1']);
        // Let go outside the bar: nothing moves.
        drag('dragstart', tab('a2'));
        drag('dragend', tab('a2'));
        eq('let go outside the bar: as it was', [order(), consoleDragId], [['a2', 'a4', 'a1'], null]);
        // One tab alone has nowhere to go.
        consoleTabs = consoleTabs.slice(0, 1); renderConsoleTabs();
        ok('one tab alone: no drag starts', !drag('dragstart', tab('a2')) && consoleDragId === null);
      } finally { consoleDragId = null; if (consoleDlg.open) consoleDlg.close(); consoleTabs = []; try { localStorage.removeItem('hb-console-tabs'); } catch {} renderConsoleTabs(); }
    },
    voiceSettingsAreNotReading: async () => {
      // HB-1147: the console opened on its voice settings, or switched to them, marks nothing read; its chat, once shown, does.
      const seen = () => calls('POST', /\/v1\/agents\/a1\/seen$/).length;
      const committed = () => { try { void $('consoleFrame').contentWindow.location.href; return false; } catch { return true; } }; // the runner's /v1 frame: an opaque error page
      const slug = v2Find('a1').slug;
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 0 };
      try {
        // Signed in, as the page knows it: a named view opens only then, and a scenario before can leave the session ended.
        await loadMyAccount();
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        const n = seen();
        await openGateway('a1', slug, 'voice-settings');
        ok('on its voice settings: ' + $('consoleFrame').getAttribute('src'), /\/console-ui\/settings\/talk/.test($('consoleFrame').getAttribute('src')));
        eq('not marked read while it opens', seen() - n, 0);
        await until(() => $('consoleCover').hidden && committed(), 120000);
        consoleSeenTick();
        eq('shown, on its settings: not marked read', seen() - n, 0);
        closeConsole(); await sleep(50);
        eq('nor when it closes', seen() - n, 0);
        // Its chat: marked once it shows.
        await openGateway('a1', slug);
        await until(() => $('consoleCover').hidden && committed(), 120000);
        consoleSeenTick();
        ok('its chat shown: marked read', seen() - n >= 1);
        // A tab on its chat, sent to the voice settings: not marked for that.
        const m = seen();
        await openGateway('a1', slug, 'voice-settings');
        ok('switched to its settings', /\/console-ui\/settings\/talk/.test($('consoleFrame').getAttribute('src')));
        await until(committed, 120000);
        consoleSeenTick();
        eq('switched to its settings: not marked read', seen() - m, 0);
      } finally {
        if (consoleDlg.open) closeConsole();
        consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleMovedOffItsChatIsNotRead: async () => {
      // HB-1147, where the frame is now: given its chat's address, a console this page may read that has moved off it
      // (here a srcdoc page, at about:srcdoc) marks nothing read; the same console back on the check's own /v1 frame,
      // which this page may not read, goes by the address it was given. A page this one may read at a /console-ui/chat path
      // cannot be served here (the check runs from file://), so that case is not run.
      const seen = () => calls('POST', /\/v1\/agents\/a1\/seen$/).length;
      const committed = () => { try { void $('consoleFrame').contentWindow.location.href; return false; } catch { return true; } };
      const slug = v2Find('a1').slug;
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 0 };
      try {
        await loadMyAccount();
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        await openGateway('a1', slug);
        await until(() => $('consoleCover').hidden && committed(), 120000);
        ok('given its chat', /\/console-ui\/chat/.test($('consoleFrame').getAttribute('src')));
        $('consoleFrame').srcdoc = '<main><h1>Settings</h1><p>Made-up page the console moved to.</p></main>';
        await until(() => { try { return $('consoleFrame').contentWindow.location.href === 'about:srcdoc'; } catch { return false; } }, 20000);
        const n = seen();
        consoleSeenTick();
        eq('moved off its chat: not marked read', seen() - n, 0);
        $('consoleFrame').removeAttribute('srcdoc');
        await until(committed, 120000);
        consoleSeenTick();
        eq('back on a frame not read, given its chat: marked', seen() - n, 1);
      } finally {
        $('consoleFrame')?.removeAttribute('srcdoc');
        if (consoleDlg.open) closeConsole();
        consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    staleRefreshDropped: async () => {
      // Two refreshes overlap and the older answer lands last: it must not put a deleted agent back (review, 2026-10-09).
      const list = await (await fetch('/v1/agents')).json();
      const prev = window.fetch;
      let first = true;
      window.fetch = async (input, init) => {
        const url = String(typeof input === 'string' ? input : input.url);
        if (url.split('?')[0] === '/v1/agents' && (!init || !init.method || init.method === 'GET') && first) {
          first = false;
          await sleep(400);
          return new Response(JSON.stringify([...list, { ...list[1], id: 'gone1', name: 'Deleted Agent' }]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return prev(input, init);
      };
      try {
        const older = refresh(false);
        await sleep(20);
        await refresh(false);
        await older;
        ok('the older answer was dropped', !v2Find('gone1') && !tile('Deleted Agent'));
      } finally { window.fetch = prev; await refresh(false); }
    },
    staleMetaAndPairingDropped: async () => {
      // An older refresh's sources, machines or pairing knocks that land after a newer one's are dropped;
      // one no newer refresh read is still used (#228).
      const J = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
      const prev = window.fetch;
      const current = await (await fetch('/v1/ai-profiles')).json();
      const stale = [{ ...current[0], id: 'stale-p', name: 'Stale Source' }];
      let hold = null, release;
      window.fetch = async (input, init) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        if (hold && path === hold.path && (!init || !init.method || init.method === 'GET')) {
          const h = hold; hold = null;
          await h.until;
          return J(h.body);
        }
        return prev(input, init);
      };
      const holdNext = (path, body) => { let r; hold = { path, body, until: new Promise((ok) => { r = ok; }) }; release = r; };
      try {
        // The older pass's sources land last, after a newer pass read them: the newer stay.
        holdNext('/v1/ai-profiles', stale);
        const older = refresh(true);
        await sleep(20);
        await refresh(true);
        release(); await older;
        ok('the older sources were dropped', !profiles.some((p) => p.id === 'stale-p'));
        eq('the newer sources are kept', profiles.map((p) => p.id), current.map((p) => p.id));
        // No newer pass read them: the older pass's answer is the newest there is, and is used.
        const added = [...current, { ...current[0], id: 'added-p', name: 'Added Source' }];
        holdNext('/v1/ai-profiles', added);
        const withMeta = refresh(true);
        await sleep(20);
        await refresh(false);
        release(); await withMeta;
        ok('a source read by the older pass alone is shown', profiles.some((p) => p.id === 'added-p'));
        // The pairing knocks: the older pass's (one knock) land after the newer pass's (none).
        const knocking = agents.find((a) => a.state === 'RUNNING' && v2ChannelKinds(a).length);
        holdNext('/v1/pending', [{ agentId: knocking.id, agentName: knocking.name, kind: 'telegram', code: 'STALE1', channelUserId: '1', firstName: 'Stale Knock' }]);
        pairTick = 0;
        const olderPair = refresh(false);
        await sleep(20);
        pairTick = 0;
        await refresh(false);
        release(); await olderPair;
        eq('the older knocks were dropped', (pairings[knocking.id] ?? []).length, 0);
      } finally { window.fetch = prev; if (release) release(); await refresh(true); }
    },
    inspectLateAnswer: async () => {
      // A file or transcript that lands after the dialog moved to another agent is dropped, as openInspect does (review, 2026-10-09).
      const prev = window.fetch;
      let release; const held = new Promise((r) => { release = r; });
      const J = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
      window.fetch = async (input, init) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        if (path === '/v1/agents/a1/inspect/file/NOTES.md') { await held; return J({ content: 'from the first agent' }); }
        if (path === '/v1/agents/a1/inspect/transcript') { await held; return J({ turns: [{ role: 'user', text: 'a first-agent turn' }], totalTurns: 1 }); }
        if (/^\/v1\/agents\/a[12]\/inspect$/.test(path)) return J({ files: [], transcriptTurns: 0 });
        return prev(input, init);
      };
      try {
        await openInspect('a1', 'First');
        const file = loadInspectFile('NOTES.md');
        const chat = loadInspectChat();
        await openInspect('a2', 'Second');
        release(); await file; await chat;
        ok('the first agent\'s file is not shown for the second: ' + document.getElementById('inspFileBody').textContent, !document.getElementById('inspFileBody').textContent.includes('first agent'));
        ok('nor its conversation', !document.getElementById('inspChatBody').textContent.includes('first-agent turn'));
      } finally { window.fetch = prev; release(); if (inspectDlg.open) inspectDlg.close(); }
    },
    inspectEmptyMainSaysSo: async () => {
      // HB-0307: a main conversation found but emptied by a reset is said as that, not as no conversation at all.
      const prev = window.fetch;
      const J = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
      let tools = false;
      window.fetch = async (input, init) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        if (path === '/v1/agents/a1/inspect/transcript') return J({ turns: [], sessionFile: 'sess-new', totalTurns: tools ? 451 : 0 });
        if (path === '/v1/agents/a1/inspect') return J({ files: [], transcriptTurns: 0 });
        return prev(input, init);
      };
      try {
        await openInspect('a1', 'First');
        await loadInspectChat();
        const meta = document.getElementById('inspChatMeta').textContent;
        ok('it says the main conversation is empty: ' + meta, meta.includes('main conversation is empty') && !meta.includes('No conversation found'));
        // Records, but only tool steps among the newest: not called empty.
        tools = true;
        await loadInspectChat();
        const meta2 = document.getElementById('inspChatMeta').textContent;
        ok('records with nothing to show are not called empty: ' + meta2, meta2.includes('tool steps') && meta2.includes('451') && !meta2.includes('empty'));
      } finally { window.fetch = prev; if (inspectDlg.open) inspectDlg.close(); }
    },
    pollFetchesLess: async () => {
      // No /members fan-out on v2, no /pairing fan-out (HB-1142), no hidden Activity card, a light backups read (night review #24/#25/#47).
      // Let a refresh still running from the scenario before (the tab shown again starts one) finish first:
      // its pairing round landed in this pass and counted a1 twice when the timing shifted.
      await sleep(400);
      pairTick = 0; mgmtTick = 0;
      const mark = window.__calls.length;
      await refresh(false);
      await sleep(200);
      const pass = window.__calls.slice(mark);
      const got = (re) => pass.filter((c) => c.method === 'GET' && re.test(c.path));
      eq('members reads on a poll', got(/\/members$/).length, 0);
      eq("Discord's and Slack's parked bots, read and never used (HB-1141)", got(/^\/v1\/(discord-bots|slack-apps)$/).length, 0);
      eq("Telegram's count still read", got(/^\/v1\/pool$/).length, 1);
      // Every knock in one bounded read, not one per agent at once (HB-1142).
      eq('knocks still read, once', got(/^\/v1\/pending$/).length, 1);
      eq('no per-agent knock reads', got(/\/pairing$/).length, 0);
      eq('events for a hidden card', got(/^\/v1\/events$/).length, 0);
      const bk = got(/^\/v1\/backups$/);
      ok('the backups read is the light one', bk.length === 1 && bk[0].url.includes('latest=1'));
    },
    failingTasks: async () => {
      // A task that fails every day says so (night review #45).
      const now = Date.now();
      window.__crons = [
        { id: 'c9', name: 'Daily lunch', scheduleExpr: '0 12 * * *', enabled: true, payloadKind: 'agentTurn', message: 'lunch', lastStatus: 'error', consecutiveErrors: 5, lastRunAtMs: now - 3600e3, nextRunAtMs: now + 3600e3 },
        { id: 'c8', name: 'Morning brief', scheduleExpr: '0 8 * * *', enabled: true, payloadKind: 'agentTurn', message: 'hi', lastStatus: 'ok', consecutiveErrors: 0, lastRunAtMs: now - 7200e3, nextRunAtMs: now + 7200e3, lastDelivered: true }];
      openV2Agent('a1', 'schedule');
      await until(() => cronCache.some((c) => c.id === 'c9'));
      const rows = await until(() => { const r = [...document.querySelectorAll('#cronList .pair')]; return r.length === 2 ? r : null; });
      ok('the failing one says so: ' + rows[0].textContent.replace(/\s+/g, ' ').slice(0, 200), rows[0].querySelector('.chip.FAILED') && rows[0].textContent.includes('5 in a row') && rows[0].textContent.includes('next'));
      ok('the healthy one is ok: ' + rows[1].textContent.replace(/\s+/g, ' ').slice(0, 200), !rows[1].querySelector('.chip.FAILED') && rows[1].textContent.includes('last run ok'));
      v2Close(); window.__crons = [];
    },
    waitingTemplateTasks: async () => {
      // HB-0231: a template task the agent refused at setup waited, unseen, for a rebuild. The Tasks
      // list shows it with why, and one button tries again.
      const task = { id: 'c8', name: 'Morning brief', scheduleKind: 'cron', scheduleExpr: '0 8 * * *', enabled: true, payloadKind: 'agentTurn', message: 'hi', lastStatus: 'ok', consecutiveErrors: 0 };
      const waiting = [{ name: 'Weekly menu', message: 'Plan next week dinners', cron: '0 9 * * 1', tz: 'UTC', why: 'the agent refused it: gateway busy' }];
      window.__override['/v1/agents/a1/crons'] = { crons: [task], waiting };
      try {
        openV2Agent('a1', 'schedule');
        const rows = await until(() => { const r = [...document.querySelectorAll('#cronList .pair')]; return r.length === 2 ? r : null; });
        const first = rows[0].textContent.replace(/\s+/g, ' ');
        ok('the waiting task is listed first, marked: ' + first.slice(0, 200), first.includes('Weekly menu') && first.includes('waiting to be added') && first.includes('0 9 * * 1'));
        ok('with why, and when it is tried again: ' + first.slice(0, 300), first.includes('Not added yet: the agent refused it: gateway busy.') && first.includes('starts, wakes or is rebuilt'));
        ok('the agent\'s own task is still there', rows[1].textContent.includes('Morning brief'));
        const btn = document.getElementById('cronWaitingRetry');
        ok('one button to try again: ' + (btn && btn.textContent), !!btn && btn.textContent.includes('Try adding it now'));
        window.__answer = { 'POST /v1/agents/a1/crons/waiting': [{ status: 200, body: { waiting: [] } }] };
        window.__override['/v1/agents/a1/crons'] = { crons: [task, { ...task, id: 'c9', name: 'Weekly menu', scheduleExpr: '0 9 * * 1' }], waiting: [] };
        const before = calls('POST', /\/v1\/agents\/a1\/crons\/waiting$/).length;
        btn.click();
        await until(() => calls('POST', /\/v1\/agents\/a1\/crons\/waiting$/).length === before + 1);
        await until(() => !document.getElementById('cronWaitingRetry') && document.querySelectorAll('#cronList .pair').length === 2);
        ok('added: the list shows it as a task now', [...document.querySelectorAll('#cronList .pair')].some((r) => r.textContent.includes('Weekly menu') && !r.textContent.includes('waiting to be added')));
        ok('and said so: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('Added.'));
      } finally {
        delete window.__override['/v1/agents/a1/crons'];
        window.__answer = {};
        v2Close();
      }
    },
    taskPhoneNote: async () => {
      // HB-0537: a task's run reached the phone only through an agent's own bot. Each task, and the add form,
      // has "Tell me on Telegram when it runs"; with no bot to reach the owner it says how to get one.
      const task = { id: 'c8', name: 'Market report', scheduleKind: 'cron', scheduleExpr: '0 8 * * 1-5', enabled: true, payloadKind: 'agentTurn', message: 'Write it', lastStatus: 'ok', consecutiveErrors: 0 };
      window.__override['/v1/agents/a1/crons'] = { crons: [task], waiting: [], notes: [], noteReach: true };
      try {
        openV2Agent('a1', 'schedule');
        const box = await until(() => document.querySelector('#cronList .pair .cron-note input'));
        ok('each task has the box, off and usable: ' + box.closest('label').textContent.trim(), !box.checked && !box.disabled && box.closest('label').textContent.includes('Tell me on Telegram when it runs'));
        ok('no hint while a note can reach the owner', !document.querySelector('.cron-note-hint'));
        const before = calls('PATCH', /\/v1\/agents\/a1\/crons\/c8$/).length;
        box.click();
        const patch = await until(() => calls('PATCH', /\/v1\/agents\/a1\/crons\/c8$/)[before]);
        eq('ticking it turns the note on for that task alone', patch.body, { notify: true });
        await until(() => document.getElementById('toastBox').textContent.includes('a link, not the result'));
        ok('and says what comes: ' + document.getElementById('toastBox').textContent, true);

        // A new task can be added with it on.
        document.getElementById('cronMode').value = 'cron'; cronModeChanged();
        document.getElementById('cronName').value = 'Evening report';
        document.getElementById('cronExpr').value = '0 18 * * 1-5';
        document.getElementById('cronMsg').value = 'Write the evening report';
        ok('the form has the box too, usable', !document.getElementById('cronNote').disabled);
        document.getElementById('cronNote').checked = true;
        const posts = calls('POST', /\/v1\/agents\/a1\/crons$/).length;
        document.getElementById('cronAddBtn').click();
        const post = await until(() => calls('POST', /\/v1\/agents\/a1\/crons$/)[posts]);
        ok('the new task is asked for with the note on: ' + JSON.stringify(post.body), post.body.notify === true && post.body.name === 'Evening report');
        await until(() => !document.getElementById('cronNote').checked);
        ok('the form is cleared after, box included', document.getElementById('cronName').value === '');

        // No bot reaches the owner: the hint says how, a note already on can still be turned off, a new one cannot be turned on.
        window.__override['/v1/agents/a1/crons'] = { crons: [task, { ...task, id: 'c9', name: 'Weekly menu' }], waiting: [], notes: ['c8'], noteReach: false };
        await loadCrons();
        const hint = await until(() => document.querySelector('#cronList .cron-note-hint'));
        ok('the list says where notes come from and how to get them: ' + hint.textContent.replace(/\s+/g, ' ').slice(0, 240),
          hint.textContent.includes("Hatchabot agent's bot") && hint.textContent.includes('Telegram bot') && hint.textContent.includes('not sent'));
        const rows = [...document.querySelectorAll('#cronList .pair')];
        const on = rows[0].querySelector('.cron-note input'), off = rows[1].querySelector('.cron-note input');
        ok('the task with a note keeps it, and can turn it off', on.checked && !on.disabled);
        ok('the task without one cannot turn it on yet', !off.checked && off.disabled);
        ok('nor can the form', document.getElementById('cronNote').disabled);
      } finally {
        delete window.__override['/v1/agents/a1/crons'];
        v2Close();
      }
    },
    signOutEverywhere: async () => {
      // The account menu ends every session, after asking; a refusal is shown, not swallowed (review, 2026-09-29).
      window.__noReload = true;
      const everywhere = () => calls('POST', /^\/v1\/logout\/everywhere$/).length;
      document.getElementById('v2AvatarBtn').click();
      const item = await until(() => { const b = document.getElementById('v2SignOutAll'); return b && b.offsetParent ? b : null; });
      ok('it sits beside plain sign-out', item.previousElementSibling.classList.contains('v2signout'));
      window.__confirmAnswer = false;
      item.click(); await sleep(100);
      ok('it asked first', window.__confirms.at(-1).includes('every device'));
      // …and says the command line is signed out too (2026-09-30).
      ok('it names command-line sign-ins', window.__confirms.at(-1).includes('Command-line sign-ins are ended too') && window.__confirms.at(-1).includes('hatchabot logout'));
      eq('declined: nothing sent', everywhere(), 0);
      ok('the menu closed', document.getElementById('v2AcctPop').hidden);
      window.__confirmAnswer = true;
      window.__answer = { 'POST /v1/logout/everywhere': [{ status: 400, body: { error: 'Nobody signs in to this installation, so there are no sessions to end.' } }] };
      document.getElementById('v2AvatarBtn').click();
      document.getElementById('v2SignOutAll').click();
      await until(() => document.getElementById('toastBox').textContent.includes('no sessions to end'));
      eq('one call', everywhere(), 1);
      document.getElementById('v2AvatarBtn').click();
      document.getElementById('v2SignOutAll').click();
      await until(() => document.getElementById('toastBox').textContent.includes('Signed out on every device'));
      eq('two calls', everywhere(), 2);
      eq('plain logout never called', calls('POST', /^\/v1\/logout$/).length, 0);
      window.__answer = {};
    },
    signOutUnreached: async () => {
      // A logout that never reached the server is not a sign-out (#224): the cookie is HttpOnly, only the server ends it.
      window.__noReload = true;
      const before = localStorage.getItem('hatchabot_email');
      const logouts = () => calls('POST', /^\/v1\/logout$/).length;
      const base = logouts();
      localStorage.setItem('hatchabot_email', 'owner@example.org');
      try {
        window.__answer = { 'POST /v1/logout': [{ reject: 'Failed to fetch' }] };
        document.getElementById('v2AvatarBtn').click();
        const item = await until(() => { const b = document.querySelector('#v2AcctPop .v2signout'); return b && b.offsetParent ? b : null; });
        item.click();
        const said = await until(() => { const t = document.getElementById('toastBox'); return t.textContent.includes('Not signed out') ? t.textContent : null; });
        ok('it says this browser is still signed in, and how to retry: ' + said, said.includes('still signed in') && said.includes('Try Sign out again'));
        eq('nothing forgotten here', localStorage.getItem('hatchabot_email'), 'owner@example.org');
        eq('one call', logouts() - base, 1);
        // It gets there, and the sign-out could not be saved (HB-0957): said as the server said it, not as "did not answer".
        window.__answer = { 'POST /v1/logout': [{ status: 503, body: { error: 'Hatchabot could not save the sign-out, so a copy of this sign-in could still be used. Try again in a moment.' } }] };
        document.getElementById('toastBox').textContent = '';
        document.querySelector('#v2AcctPop .v2signout').click();
        const refused = await until(() => { const t = document.getElementById('toastBox'); return t.textContent.includes('could not save the sign-out') ? t.textContent : null; });
        ok('the server\'s reason, and still signed in: ' + refused, refused.includes('still signed in') && !refused.includes('did not answer'));
        eq('still nothing forgotten here', localStorage.getItem('hatchabot_email'), 'owner@example.org');
        window.__answer = {};
        // Again, and this time it gets there.
        document.querySelector('#v2AcctPop .v2signout').click();
        await until(() => localStorage.getItem('hatchabot_email') === null);
        eq('three calls', logouts() - base, 3);
      } finally {
        window.__answer = {};
        if (before !== null) localStorage.setItem('hatchabot_email', before); else localStorage.removeItem('hatchabot_email');
        document.getElementById('v2AcctPop').hidden = true;
      }
    },
    identitySignUpVerify: async () => {
      // A new email/password account is sent the verification link it needs before it may sign in (#222).
      const idp = (m) => 'https://identitytoolkit.googleapis.com/v1/accounts:' + m;
      const savedIdentity = appConfig.identity;
      appConfig.identity = { ...(savedIdentity || {}), apiKey: 'made-up-web-key' };
      const sessions = () => calls('POST', /^\/v1\/session$/).length;
      const oob = () => calls('POST', /accounts:sendOobCode$/);
      const base = { sessions: sessions(), oob: oob().length };
      try {
        $('loginEmail').value = 'new.member@example.org'; $('loginIdPw').value = 'made-up-password';
        window.__answer = { ['POST ' + idp('signUp')]: [{ body: { idToken: 'made-up-id-token-1', email: 'new.member@example.org', localId: 'u-new' } }] };
        await idSignUp();
        const sent = oob().slice(base.oob);
        eq('the verification email was asked for', sent.map((c) => c.body), [{ requestType: 'VERIFY_EMAIL', idToken: 'made-up-id-token-1' }]);
        eq('no session tried before the address is confirmed', sessions() - base.sessions, 0);
        ok('it says where the link went: ' + $('idVerifyText').textContent, !$('idVerify').hidden && $('idVerifyText').textContent.includes('new.member@example.org'));
        // Signing in before clicking the link: the refusal offers the link again.
        window.__answer = {
          ['POST ' + idp('signInWithPassword')]: [{ body: { idToken: 'made-up-id-token-2', email: 'new.member@example.org' } }],
          'POST /v1/session': [{ status: 401, body: { error: 'Verify your email address, then sign in again.' } }],
        };
        $('idVerify').hidden = true;
        await idSignIn();
        ok('not verified yet, said plainly: ' + $('idVerifyText').textContent, !$('idVerify').hidden && $('idVerifyText').textContent.includes('not verified yet'));
        byText('#idVerify button', 'Send the link again').click();
        await until(() => oob().length - base.oob === 2);
        eq('sent again with the new sign-in', oob().at(-1).body.idToken, 'made-up-id-token-2');
      } finally {
        window.__answer = {}; appConfig.identity = savedIdentity;
        $('loginEmail').value = ''; $('loginIdPw').value = ''; $('idVerify').hidden = true; $('loginErr').textContent = '';
      }
    },
    // Chat on the web (2026-09-29): a member the owner gave it opens 💬 Chat, sees their conversation, sends, reads the reply.
    webChatMember: async () => {
      try {
        const list = await (await fetch('/v1/agents')).json();
        const base = list.find((a) => a.id === 'a1');
        window.__override['/v1/agents'] = [...list, { ...base, id: 'w1', name: 'Book Club', role: 'user', ownerId: 'o2', webChat: true, botUsername: undefined, deepLink: undefined, otherChannels: [] }];
        window.__override['/v1/agents/w1/chat'] = { messages: [
          { role: 'user', text: 'Hi' },
          { role: 'assistant', text: 'Hello <b>there</b>\nline two' } ] };
        // Not rebuilt yet for the full chat: the chat here, and a line saying why.
        window.__override['/v1/agents/w1/console/access'] = { role: 'guest', console: 'needs-rebuild', reason: 'Book Club needs a rebuild before its guests can use the full chat. Until then, use the chat here — or ask its owner to rebuild it.' };
        await refresh(false);
        openV2Agent('w1');
        const pane = document.getElementById('v2Pane').textContent;
        ok('the pane offers the web: ' + pane.replace(/\s+/g, ' ').slice(0, 160), pane.includes('On the web') && pane.includes('No chat app needed') && !pane.includes('Not running'));
        byText('#v2Pane button', 'Chat').click();
        await until(() => webChatDlg.open);
        ok('it says why this is not the full chat yet', !document.getElementById('wchatNote').hidden && document.getElementById('wchatNote').textContent.includes('needs a rebuild before its guests can use the full chat'));
        ok('no console was opened', !document.getElementById('consoleDlg').open);
        const log = document.getElementById('wchatLog');
        await until(() => log.querySelectorAll('.wchat-msg').length === 2);
        ok('the agent\'s text is shown as text, never HTML', !log.querySelector('b') && log.textContent.includes('Hello <b>there</b>'));
        ok('its line breaks are kept', getComputedStyle(log.querySelector('.wchat-msg')).whiteSpace === 'pre-wrap');
        const box = document.getElementById('wchatText');
        const key = (shiftKey) => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true }));
        box.value = 'What should we read?';
        key(true);
        eq('Shift+Enter sends nothing', calls('POST', /\/v1\/agents\/w1\/chat$/).length, 0);
        window.__answer = { 'POST /v1/agents/w1/chat': [{ status: 200, body: { reply: 'Try Middlemarch.' } },
          { status: 429, body: { error: "That's 60 messages this hour — try again in 12 minutes." } },
          { status: 409, body: { code: 'needs-rebuild', error: 'Book Club needs a rebuild before web chat works with guest rights. Rebuild Book Club to turn on guest rights for web chat — ask its owner.' } }] };
        key(false);
        ok('their message shows at once, with the thinking line', log.textContent.includes('What should we read?'));
        const sent = await until(() => calls('POST', /\/v1\/agents\/w1\/chat$/)[0]);
        eq('Enter sent the unchanged text', sent.body.text, 'What should we read?');
        ok('Enter included a valid UUID for delivery confirmation', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(sent.body.messageId));
        eq('the request has only the text and delivery id', Object.keys(sent.body).sort(), ['messageId', 'text']);
        await until(() => log.textContent.includes('Try Middlemarch.'));
        ok('the thinking line is gone', !log.querySelector('.wchat-msg.wait'));
        box.value = 'And after that?';
        document.getElementById('wchatSend').click();
        await until(() => document.getElementById('wchatErr').textContent.includes('60 messages this hour'));
        ok('the box is free again', !document.getElementById('wchatSend').disabled);
        // An agent that can't give a guest a member's turn yet (step 2): said plainly; the message comes back.
        box.value = 'Anything by Eliot?';
        document.getElementById('wchatSend').click();
        await until(() => document.getElementById('wchatErr').textContent.includes('Rebuild Book Club to turn on guest rights for web chat'));
        eq('the undelivered message is back in the box', box.value, 'Anything by Eliot?');
        ok('and not in the conversation as if sent', !log.textContent.includes('Anything by Eliot?'));
        ok('what was answered before stays', log.textContent.includes('Try Middlemarch.'));
        // Another agent while one is thinking: Send works there, the late reply is not dropped silently (review, 2026-10-09).
        window.__answer = {};
        let release; const held = new Promise((r) => { release = r; });
        const prevFetch = window.fetch;
        window.fetch = async (input, init) => {
          const url = String(typeof input === 'string' ? input : input.url);
          if (url === '/v1/agents/w1/chat' && init && init.method === 'POST') { await held; return new Response(JSON.stringify({ reply: 'A late answer.' }), { status: 200, headers: { 'content-type': 'application/json' } }); }
          return prevFetch(input, init);
        };
        try {
          box.value = 'Slow one';
          document.getElementById('wchatSend').click();
          await until(() => log.querySelector('.wchat-msg.wait'));
          window.__override['/v1/agents/a1/chat'] = { messages: [] };
          await openWebChatPanel('a1');
          ok('Send works for the other agent', !document.getElementById('wchatSend').disabled);
          window.__answer = { 'POST /v1/agents/a1/chat': [{ status: 200, body: { reply: 'Hello from the other one.' } }] };
          box.value = 'Hi other';
          document.getElementById('wchatSend').click();
          await until(() => log.textContent.includes('Hello from the other one.'));
          release();
          await until(() => document.getElementById('toastBox').textContent.includes('Book Club answered'));
          ok('the open chat keeps its own lines', !log.textContent.includes('A late answer.') && !log.querySelector('.wchat-msg.wait'));
        } finally { window.fetch = prevFetch; release(); delete window.__override['/v1/agents/a1/chat']; }
      } finally {
        window.__answer = {};
        if (webChatDlg.open) webChatDlg.close();
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/w1/chat']; delete window.__override['/v1/agents/w1/console/access'];
        await refresh(false);
      }
    },
    // What agents, members and guests write is drawn as text by the page's html template (HB-1623): markup in it, and a " in an
    // attribute, show as typed in the web chat, the Files tab and an agent's tile, and no element is made of it.
    hostileTextShowsAsText: async () => {
      const H = '<img src=x onerror="window.__hb1623=1">"q';
      window.__hb1623 = undefined;
      try {
        const list = await (await fetch('/v1/agents')).json();
        const base = list.find((a) => a.id === 'a1');
        window.__override['/v1/agents'] = [...list,
          { ...base, id: 'w1', name: 'Book Club', role: 'user', ownerId: 'o2', webChat: true, botUsername: undefined, deepLink: undefined, otherChannels: [] },
          { ...base, id: 'h1', name: H, botUsername: undefined, deepLink: undefined, otherChannels: [] }];
        window.__override['/v1/agents/w1/chat'] = { messages: [{ role: 'user', text: H }, { role: 'assistant', text: 'You said ' + H }] };
        window.__override['/v1/agents/w1/console/access'] = { role: 'guest', console: 'needs-rebuild', reason: 'Not yet.' };
        await refresh(false);
        // An agent's tile: its name as text, and whole in its aria-label.
        const tile = await until(() => document.querySelector('#v2groups [data-v2id="h1"]'));
        eq('the tile shows the name as typed', tile.querySelector('.v2name').textContent, H);
        ok('its aria-label holds the whole name, " and all: ' + tile.getAttribute('aria-label'), tile.getAttribute('aria-label').startsWith(H + ' — '));
        ok('no image was made of it on the home screen', !document.querySelector('#v2groups img[src="x"]'));
        // The web chat.
        await openWebChatPanel('w1');
        const log = document.getElementById('wchatLog');
        await until(() => log.querySelectorAll('.wchat-msg').length === 2);
        ok('the chat shows both lines as typed', log.textContent.includes(H) && log.textContent.includes('You said ' + H));
        ok('no image was made of them in the chat', !log.querySelector('img'));
        webChatDlg.close();
        // The Files tab: a file's name in its link, its open action's arguments and its download.
        window.__override['/v1/agents/a1/fs'] = { path: '', entries: [{ name: H + '.txt', type: 'file', size: 5, mtime: '' }, { name: H, type: 'dir', size: 0, mtime: '' }] };
        v2FilesPath.delete('a1');
        openV2Agent('a1', 'files');
        await until(() => document.querySelectorAll('#v2FilesDrop tbody tr').length === 2);
        const link = [...document.querySelectorAll('#v2FilesDrop tbody a')].find((a) => a.textContent.trim() === H + '.txt');
        ok('the file\'s link shows its name as typed', !!link);
        eq('its open action has the name whole', JSON.parse(link.getAttribute('data-on-click-args'))[2], H + '.txt');
        ok('the folder\'s link too', [...document.querySelectorAll('#v2FilesDrop tbody a')].some((a) => a.textContent.trim() === '📁 ' + H + '/'));
        eq('its download is named whole', JSON.parse(document.querySelector('#v2FilesDrop tbody a[download]').getAttribute('data-on-click-args'))[2], H + '.txt');
        ok('no image was made of them in the Files tab', !document.querySelector('#v2FilesDrop img'));
        ok('and nothing ran', window.__hb1623 === undefined);
      } finally {
        if (webChatDlg.open) webChatDlg.close();
        try { v2Close(); } catch {}
        v2FilesPath.delete('a1');
        for (const k of ['/v1/agents', '/v1/agents/w1/chat', '/v1/agents/w1/console/access', '/v1/agents/a1/fs']) delete window.__override[k];
        await refresh(false);
      }
    },
    // Markup that got into what someone else wrote runs no action (HB-1623): an element inside one marked
    // data-untrusted is passed by, even a <details open> whose toggle needs no click; and a toggle runs only
    // the actions in TOGGLE_ACTIONS, wherever it is.
    untrustedMarkupRunsNoAction: async () => {
      const wasOpen = setupOpen, wasView = v2View;
      const log = document.getElementById('wchatLog');
      const added = [], restore = [];
      const put = (where, markup) => { const t = document.createElement('template'); t.innerHTML = markup; const el = t.content.firstElementChild; where.append(el); added.push(el); return el; };
      try {
        ok('the chat log is marked as what others wrote', log.hasAttribute('data-untrusted'));
        // A control first: outside any such element, a listed toggle action runs.
        put(document.body, '<details data-on-toggle="noteSetupOpen" data-on-toggle-args="[&quot;control&quot;]"><summary>x</summary></details>').open = true;
        await until(() => setupOpen === 'control');
        ok('a toggle outside runs its listed action', setupOpen === 'control');
        setupOpen = wasOpen;
        // Inside the chat log: an injected <details open> calls nothing, and nor does a button in there.
        put(log, '<details open data-on-toggle="noteSetupOpen" data-on-toggle-args="[&quot;injected&quot;]"><summary>x</summary></details>');
        const view = v2View === 'attention' ? 'group' : 'attention';
        put(log, '<button type="button" data-on-click="v2SetView" data-on-click-args="[&quot;' + view + '&quot;]">x</button>').click();
        await sleep(150);
        ok('the injected toggle called nothing', setupOpen === wasOpen);
        ok('the injected button called nothing', v2View === wasView);
        // Anywhere: a toggle naming an action not in TOGGLE_ACTIONS runs nothing.
        put(document.body, '<details open data-on-toggle="v2SetView" data-on-toggle-args="[&quot;' + view + '&quot;]"><summary>x</summary></details>');
        await sleep(150);
        ok('a toggle runs no action outside TOGGLE_ACTIONS', v2View === wasView);
        // A block drawn as a slot (the Files tab's file text): a text that closes its element, drawn with escaping
        // gone, stays text inside the mark. It goes in as text once the markup is placed, and never meets the parser.
        const closing = '</pre><button type="button" id="hb1623btn" data-on-click="v2SetView" data-on-click-args="[&quot;' + view + '&quot;]">x</button>'
          + '<details open data-on-toggle="noteSetupOpen" data-on-toggle-args="[&quot;injected&quot;]"><summary>s</summary></details>';
        window.__override['/v1/agents/a1/fs'] = { path: '', entries: [{ name: 'note.txt', type: 'file', size: 5, mtime: '' }] };
        // The file as it is, not as JSON (the recorder's overrides are JSON).
        const prevFetch = window.fetch;
        window.fetch = async (input, init) => String(typeof input === 'string' ? input : input.url).startsWith('/v1/agents/a1/fs/file?')
          ? new Response(closing, { status: 200, headers: { 'content-type': 'text/plain' } }) : prevFetch(input, init);
        restore.push(() => { window.fetch = prevFetch; });
        v2FilesPath.delete('a1');
        openV2Agent('a1', 'files');
        const link = await until(() => [...document.querySelectorAll('#v2FilesDrop tbody a')].find((a) => a.textContent.trim() === 'note.txt'));
        const pageEsc = esc;
        esc = (x) => String(x ?? '');
        try {
          link.click();
          await until(() => document.getElementById('v2FileBody'));
        } finally { esc = pageEsc; }
        const body = document.getElementById('v2FileBody');
        ok('the file text is in its marked element', body.hasAttribute('data-untrusted'));
        eq('as its text, whole', body.textContent, closing);
        ok('no element was made of it: ' + document.getElementById('v2Files').innerHTML.slice(0, 160), body.children.length === 0 && !document.getElementById('hb1623btn'));
        document.getElementById('hb1623btn')?.click();
        await sleep(150);
        ok('and nothing ran', setupOpen === wasOpen && v2View === wasView);
        // The same through an untrustedTexts slot (a task's message on the Schedule tab), escaping off again.
        const closingDiv = '</div><button type="button" id="hb1623b2" data-on-click="v2SetView" data-on-click-args="[&quot;' + view + '&quot;]">x</button>';
        window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'c8', name: 'Morning brief', scheduleKind: 'cron', scheduleExpr: '0 8 * * *', enabled: true, payloadKind: 'agentTurn', message: closingDiv, lastStatus: 'ok', consecutiveErrors: 0 }], waiting: [] };
        esc = (x) => String(x ?? '');
        try {
          openV2Agent('a1', 'schedule');
          // This list drawn: its message in a slot, or (were it in the markup) the button made of it.
          await until(() => document.getElementById('hb1623b2') || document.querySelector('#cronList [data-text-slot]')?.textContent === closingDiv);
        } finally { esc = pageEsc; }
        const slot = document.querySelector('#cronList [data-text-slot]');
        ok('the task message is in its marked slot', !!slot && slot.hasAttribute('data-untrusted'));
        eq('as its text, whole', slot?.textContent, closingDiv);
        ok('no element was made of it', slot?.children.length === 0 && !document.getElementById('hb1623b2'));
        document.getElementById('hb1623b2')?.click();
        await sleep(150);
        ok('and nothing ran from it', v2View === wasView);
      } finally {
        for (const el of added) el.remove();
        for (const undo of restore) undo();
        try { v2Close(); } catch {}
        v2FilesPath.delete('a1');
        delete window.__override['/v1/agents/a1/fs']; delete window.__override['/v1/agents/a1/crons'];
        setupOpen = wasOpen;
        if (v2View !== wasView) v2SetView(wasView);
      }
    },
    // HB-1623: the page's html template escapes once. What people name things and write, with & ' " and <b> in it, shows
    // as typed on the migrated screens: never as &amp; &#39; &quot; &lt;b&gt;, which is what a value escaped twice (an
    // esc() left in the template) would show.
    specialCharactersShowAsTyped: async () => {
      const S = (w) => w + ' & Co\'s "<b>x</b>"';
      const NAME = S('Ann'), MEMBER = S('Cy'), TASK = S('Tea'), MSG = S('Ask'), SKILL = S('Write'), ALERT = S('Disk'), FILE = S('Plan') + '.txt', SOURCE = S('Max'), WARN = S('Lint');
      const SYNC = S('Sync'), WAITING = S('Wait'), INBOX = S('Note'), DESC = S('Desc'), APPTASK = S('Tick');
      const ENTITY = /&(amp|lt|gt|quot|#39);/;
      const wasProfiles = profiles;
      const look = (where, el, ...want) => {
        const t = el.innerText, hit = t.match(new RegExp('.{0,40}' + ENTITY.source + '.{0,20}'));
        ok(where + ': no entity shows' + (hit ? ': ' + hit[0] : ''), !hit);
        for (const w of want) ok(where + ': shows ' + w + ' as typed', t.toLowerCase().includes(w.toLowerCase()));
      };
      const paths = ['/v1/agents', '/v1/inbox', '/v1/agents/a1/members', '/v1/agents/a1/crons', '/v1/agents/a1/fs', '/v1/agents/a1/skills', '/v1/agents/a1/skills/status', '/v1/agents/a1/health'];
      try {
        const list = await (await fetch('/v1/agents')).json();
        const base = list.find((a) => a.id === 'a1');
        window.__override['/v1/agents'] = [...list.map((a) => a.id === 'a1' ? { ...a, name: NAME, dataSources: [{ id: 'd1', mountName: 'docs', syncError: SYNC }] } : a),
          { ...base, id: 'f1', name: 'Fixer', state: 'FAILED', stateReason: ALERT, botUsername: undefined, deepLink: undefined, otherChannels: [] }];
        profiles = wasProfiles.map((p) => p.id === base.aiProfileId ? { ...p, name: SOURCE } : p);
        window.__override['/v1/agents/a1/members'] = [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: {}, account: true, webChat: false },
          { userId: 'u-cy', displayName: MEMBER, role: 'member', status: 'active', identities: {}, account: true, webChat: false }];
        window.__override['/v1/agents/a1/crons'] = { crons: [{ id: 'c8', name: TASK, scheduleKind: 'cron', scheduleExpr: '0 8 * * *', enabled: true, payloadKind: 'agentTurn', message: MSG, lastStatus: 'ok', consecutiveErrors: 0 }],
          waiting: [{ name: 'Weekly menu', message: WAITING, cron: '0 9 * * 1', tz: 'UTC', why: 'the agent refused it: gateway busy' }] };
        window.__override['/v1/inbox'] = { shares: [{ id: 'sh1', agentName: 'Meal Planner', fromEmail: 'you@example.com', createdAt: new Date().toISOString(), message: INBOX }], total: 1 };
        window.__override['/v1/agents/a1/fs'] = { path: '', entries: [{ name: FILE, type: 'file', size: 5, mtime: '' }] };
        const skills = skillReply();
        skills.skills[0] = { ...skills.skills[0], name: SKILL };
        window.__override['/v1/agents/a1/skills'] = skills; window.__override['/v1/agents/a1/skills/status'] = skillAvailabilityReply();
        window.__override['/v1/agents/a1/health'] = { reachable: true, status: 'healthy', pluginErrors: [],
          doctor: { checksRun: 9, findings: [{ severity: 'warn', checkId: 'lint-1', message: WARN }] } };
        await refresh(false);
        // Home.
        await until(() => document.querySelector('#v2groups [data-v2id="a1"]'));
        look('the home screen', document.getElementById('v2groups'), NAME);
        // The agent sheet: its bar and Overview, with its AI source; a failed agent's reason.
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2Pane').innerText.toLowerCase().includes(SOURCE.toLowerCase()));
        look('the sheet', document.getElementById('v2AgentDlg'), NAME, SOURCE, SYNC);
        byText('#v2AgentDlg button', 'Check health').click();
        await until(() => document.getElementById('healthBody').innerText.includes('lint-1'));
        look('its health', document.getElementById('healthBody'), WARN);
        openV2Agent('a1', 'sharing');
        await until(() => document.getElementById('v2Pane').innerText.includes('Cy &'));
        look('its Sharing', document.getElementById('v2Pane'), MEMBER);
        openV2Agent('a1', 'schedule');
        await until(() => document.getElementById('cronList').innerText.includes('Tea &'));
        look('its Schedule', document.getElementById('cronList'), TASK, MSG, WAITING);
        v2FilesPath.delete('a1');
        openV2Agent('a1', 'files');
        await until(() => document.querySelector('#v2FilesDrop tbody tr'));
        look('its Files', document.getElementById('v2Files'), FILE);
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillsRead();
        await until(() => document.getElementById('skillsDlg').innerText.includes('Write &'));
        look('its skills', document.getElementById('skillsDlg'), SKILL);
        skillsDlg.close();
        openV2Agent('f1', 'overview');
        await until(() => document.getElementById('v2Pane').innerText.includes('Disk &'));
        look('a failed agent', document.getElementById('v2Pane'), ALERT);
        v2Close();
        // agentNotices drawn without texts, as other callers may: the reason and the sync error in its markup, escaped once.
        const box = document.createElement('div');
        document.body.append(box);
        try {
          box.innerHTML = agentNotices({ ...base, id: 'f2', name: 'Fixer', state: 'FAILED', stateReason: ALERT, dataSources: [{ id: 'd1', mountName: 'docs', syncError: SYNC }] });
          look('agentNotices without texts', box, ALERT, SYNC);
        } finally { box.remove(); }
        // The inbox: a share's message.
        await openInbox();
        await until(() => document.getElementById('inboxBody').innerText.includes('Note &'));
        look('the inbox', document.getElementById('inboxBody'), INBOX);
        inboxDlg.close();
        // An app read from a repo: its description and tasks.
        openAppDlg('create');
        document.getElementById('appSource').value = '~/demoapp';
        window.__answer = window.__answer || {};
        window.__answer['POST /v1/apps/inspect'] = [{ status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01',
          manifest: { app: 'demoapp', name: 'Demo App', description: DESC, tasks: [{ name: APPTASK, every: '1m', command: ['true'] }], config: { fields: [] }, connections: [] } } }];
        await appRead();
        look('an app read from a repo', document.getElementById('appInfo'), DESC, APPTASK + ' (every 1m)');
        appDlg.close();
        // The screens of the second pass: Settings, AI sources, classes, Bulk actions, Runtime images, Usage, sign-in and
        // accounts, and the join page. Each drawn from made-up answers, then drawn back as it was.
        const ROW = S('Bot'), NOTE = S('Kept'), TOKEN = S('Laptop'), CLASS = S('Light'), WHY = S('Refused'), PIN = S('Pantry'), FIX = S('Restore');
        const LINE = S('RUN echo'), PKG = S('ffmpeg'), USER = S('sam'), GUARD = S('Funnel'), DETAIL = S('Detail'), DEVICE = S('Phone'), FACTOR = S('Key');
        const AGENT = S('Book'), REFUSAL = S('Give it');
        const now = new Date().toISOString();
        // Settings → Sharing: what each agent can reach.
        window.__override['/v1/access'] = { agents: [{ agentId: 'a1', name: NAME, ownerId: null, checkedAt: null, summary: { mismatches: 0, missing: 0, pending: 0 },
          groups: [{ title: 'Bots', rows: [{ kind: 'bot', label: ROW, managed: true, intended: true, verified: { status: 'enforced' }, note: NOTE }] }] }] };
        try {
          await loadAccessMap();
          const agentRow = await until(() => document.querySelector('#accessMapOut details'));
          agentRow.open = true;
          look('Settings: what agents can reach', document.getElementById('accessMapOut'), NAME, ROW, NOTE);
        } finally { delete window.__override['/v1/access']; document.getElementById('accessMapOut').textContent = ''; }
        // Settings → Security: the command-line tokens.
        window.__override['/v1/cli-tokens'] = [{ id: 't9', label: TOKEN, scope: 'full', createdAt: now }];
        try {
          await loadCliTokens();
          look('Settings: command-line tokens', document.getElementById('cliTokenList'), TOKEN);
        } finally { delete window.__override['/v1/cli-tokens']; await loadCliTokens(); }
        // AI sources: the source renamed at the start, in the list.
        renderAiList();
        look('AI sources', document.getElementById('aiList'), SOURCE);
        // A class, in the classes list.
        const keepClasses = agentClasses;
        try {
          agentClasses = [{ id: 'c9', name: CLASS, model: 'claude-haiku-4-5' }];
          renderClassList();
          look('the classes', document.getElementById('classList'), CLASS);
        } finally { agentClasses = keepClasses; renderClassList(); }
        // Bulk actions: an agent saved but not applied, with its reason.
        const fa = document.createElement('div');
        document.body.append(fa);
        try {
          fa.innerHTML = faResultLine({ ok: 0, memoryLater: 0, skipped: 0, atRebuild: 0, notApplied: [{ name: NAME, why: WHY }], nothingNew: 0, nextStart: 0, marked: 0, notRebuilt: 0, notSaved: 0, failed: 0 });
          look("Bulk actions' result", fa, NAME + ': ' + WHY);
        } finally { fa.remove(); }
        // Runtime images: what holds an image, and a derived image's lines and base packages.
        window.__override['/v1/runtime/images'] = { unpinned: [], defaultInfo: { openclawVersion: '2026.9.8' }, tags: [
          { tag: 'hatchabot-runtime:2026.7.1', exists: true, relation: 'older', pinned: [{ id: 'x1', name: PIN, state: 'ARCHIVED', mine: true, runner: null }], classes: [],
            blockers: [{ kind: 'pin', name: PIN, label: 'archived, pinned', fix: FIX, mine: true }] }] };
        window.__override['/v1/images'] = { images: [{ name: 'media', status: 'READY', dockerfile: LINE + '\nRUN true', base: 'hatchabot-runtime:latest',
          tag: 'hatchabot-runtime:derived-media', builtAt: now, pinnedBy: 0, basePackages: [PKG] }] };
        try {
          await loadRuntimeImages();
          await until(() => document.getElementById('rtList').textContent.includes('Pantry &'));
          look('Runtime images', document.getElementById('rtList'), PIN, FIX);
          await loadDerivedImages();
          await until(() => document.getElementById('dvLines_media'));
          look('derived images', document.getElementById('derivedList'), LINE, PKG);
          eq('its lines, as text, whole', document.getElementById('dvLines_media').textContent, LINE + '\nRUN true');
        } finally {
          delete window.__override['/v1/runtime/images']; delete window.__override['/v1/images'];
          await loadRuntimeImages(); await loadDerivedImages();
        }
        // Usage: spend by agent and by model.
        window.__override['/v1/usage/spend'] = { range: 'week', bucketHours: 3, planShare: 1, monthly: 40, models: [{ model: 'claude-opus-4-8', cost: 6 }],
          choices: [{ id: 'a1', name: NAME, cost: 4 }, { id: 'a2', name: 'Soccer Schedule', cost: 2 }],
          buckets: [0, 1].map((i) => ({ at: new Date(Date.now() - (2 - i) * 3 * 3600e3).toISOString(), cacheWrite: 1, cacheRead: 1, output: 0.5, input: 0.5, tokens: 1e6 })),
          totals: { cacheWrite: 2, cacheRead: 2, output: 1, input: 1, cost: 6, tokens: 2e6 }, refused: 0 };
        const spendBox = document.createElement('div'), keepPick = spendPickOpen;
        spendBox.innerHTML = spendChartBox('');
        document.body.append(spendBox);
        try {
          await loadSpendCharts(spendBox);
          // The agents to pick from, opened.
          const pick = await until(() => spendBox.querySelector('details.spendpick'));
          pick.open = true;
          await sleep(50);
          look('Usage: the agents to pick from', spendBox, NAME);
        } finally { spendBox.remove(); delete window.__override['/v1/usage/spend']; await sleep(50); spendPickOpen = keepPick; }
        // Sign-in and accounts: the accounts list, public access's checks and who has no second factor, the security
        // record, and the second factors themselves.
        const keepConfig = { ...appConfig }, keepPanels = ['acctSelf', 'acctAdmin'].map((id) => [id, document.getElementById(id).hidden]);
        window.__override['/v1/local-accounts/me'] = { id: 'la-1', username: 'hostperson', hostOwner: true };
        window.__override['/v1/local-accounts'] = [{ id: 'la-1', username: 'hostperson', hostOwner: true, agents: 1 }, { id: 'la-2', username: USER, agents: 2 }];
        window.__override['/v1/security/log'] = { entries: [{ at: now, kind: 'public.signin', who: USER, ownerId: 'la-2', detail: { device: DEVICE } }] };
        window.__override['/v1/second-factor'] = { factors: [{ id: 'sf-9', kind: 'passkey', label: FACTOR, createdAt: now, worksAtPublicAddress: true }], backupCodes: 3, need: 'yes',
          methods: ['passkey', 'backup'], publicAddress: false, localAccount: false, passkeyHere: false };
        const reachOff = { on: false, serving: false, safeguards: [], failing: [], invitedOnly: false };
        try {
          appConfig.authMode = 'accounts';
          await loadAccounts();
          await until(() => document.getElementById('acctList').textContent.includes('sam &'));
          look('the accounts', document.getElementById('acctList'), USER);
          reachRender({ ...reachOff, failing: ['g1'], safeguards: [{ id: 'g1', ok: false, title: GUARD, detail: DETAIL, fix: FIX }],
            withoutSecondFactor: [{ name: USER }], tailscale: { missing: [{ what: GUARD, fix: FIX, link: 'https://login.tailscale.com/admin/acls' }] } });
          look('public access: its checks', document.getElementById('reachChecks'), GUARD, DETAIL, FIX);
          look('public access: who has no second factor', document.getElementById('reachNoFactor'), USER);
          document.getElementById('reachLog').hidden = true;
          await reachToggleLog();
          await until(() => document.getElementById('reachLog').textContent.includes('Phone &'));
          look('the security record', document.getElementById('reachLog'), USER, DEVICE);
          await loadSecondFactor();
          await until(() => document.getElementById('sfList').textContent.includes('Key &'));
          look('the second factors', document.getElementById('sfList'), FACTOR);
        } finally {
          for (const k of ['/v1/local-accounts/me', '/v1/local-accounts', '/v1/security/log', '/v1/second-factor']) delete window.__override[k];
          Object.assign(appConfig, keepConfig);
          for (const [id, hidden] of keepPanels) document.getElementById(id).hidden = hidden;
          reachRender(reachOff);
          document.getElementById('reachLog').hidden = true; document.getElementById('reachLog').textContent = '';
          document.getElementById('sfList').textContent = '';
        }
        // The join page (the real web/join.html in a frame): the agent's name, and why a second factor is asked for.
        window.__answer = window.__answer || {};
        window.__answer['GET /v1/invites/srcdoc'] = [{ body: { valid: true, webChat: true, agentName: AGENT, authMode: 'accounts', localAccounts: true,
          factor: { error: REFUSAL, secondFactor: 'required' } } }];
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:800px;background:#fff;z-index:99999';
        frame.srcdoc = window.__joinPage.replace('<head>', () => '<head><script>window.fetch = (...a) => parent.fetch(...a);<\/script>');
        document.body.appendChild(frame);
        try {
          await until(() => frame.contentDocument?.getElementById('joinBtn') && frame.contentDocument.getElementById('factorNote')?.hidden === false);
          look('the join page', frame.contentDocument.body, AGENT, REFUSAL);
        } finally { frame.remove(); delete window.__answer['GET /v1/invites/srcdoc']; }
      } finally {
        if (window.__answer) delete window.__answer['POST /v1/apps/inspect'];
        if (appDlg.open) appDlg.close();
        if (inboxDlg.open) inboxDlg.close();
        inboxShares = []; inboxNext = null; inboxTotal = 0; document.getElementById('inboxBody').textContent = '';
        if (skillsDlg.open) skillsDlg.close();
        try { v2Close(); } catch {}
        v2FilesPath.delete('a1');
        for (const k of paths) delete window.__override[k];
        profiles = wasProfiles;
        renderAiList();
        await refresh(false);
      }
    },
    // The full chat (2026-09-30): on a rebuilt agent a guest's 💬 Chat is OpenClaw's own console, on their own conversation — no token, nothing of the owner's.
    webChatConsole: async () => {
      // Seen marks sent since this began: the scenario before had its console's close event before it ended (HB-1280).
      const opened = window.__calls.length;
      const othersSeen = () => window.__calls.slice(opened).filter((c) => c.method === 'POST' && /\/v1\/agents\/(?!w1\/)[^/]+\/seen$/.test(c.path)).length;
      try {
        const list = await (await fetch('/v1/agents')).json();
        const base = list.find((a) => a.id === 'a1');
        window.__override['/v1/agents'] = [...list, { ...base, id: 'w1', name: 'Book Club', role: 'user', ownerId: 'o2', webChat: true, botUsername: undefined, deepLink: undefined, otherChannels: [] }];
        window.__override['/v1/agents/w1/console/access'] = { role: 'guest', console: 'identity', session: 'agent:book-club:guest:0123456789abcdef' };
        await refresh(false);
        openV2Agent('w1');
        byText('#v2Pane button', 'Chat').click();
        await until(() => document.getElementById('consoleDlg').open);
        const src = document.getElementById('consoleFrame').getAttribute('src');
        eq('their own conversation, no token', src, '/v1/agents/w1/console-ui/chat?session=agent%3Abook-club%3Aguest%3A0123456789abcdef');
        eq('titled with the agent', document.getElementById('consoleTitle').textContent, 'Book Club');
        ok('no settings gear for a guest', document.getElementById('consoleGearBtn').style.display === 'none');
        ok('no approve button', document.getElementById('consoleApproveBtn').hidden);
        eq('the owner-only token was never asked for', calls('GET', /\/v1\/agents\/w1\/gateway$/).length, 0);
        ok('the chat here stayed closed', !webChatDlg.open);
        closeConsole();
        await sleep(100);
        // The seen mark it sends is the guest's own, for their own conversation (HB-1139: guestChatReadClearsItsUnread).
        eq('nothing of the owner\'s was sent: no other agent marked read', othersSeen(), 0);
      } finally {
        if (document.getElementById('consoleDlg').open) closeConsole();
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/w1/console/access'];
        await refresh(false);
      }
    },
    guestChatReadClearsItsUnread: async () => {
      // HB-1139: a web-chat guest reads their own conversation, in the full chat or in the chat here: their seen mark moves,
      // and the badge goes. The full chat marks once it has loaded, every 20 s while it shows, and on close.
      const seen = () => calls('POST', /\/v1\/agents\/w1\/seen$/).length;
      const committed = () => { try { void $('consoleFrame').contentWindow.location.href; return false; } catch { return true; } }; // the runner's /v1 frame: an opaque error page
      try {
        const list = await (await fetch('/v1/agents')).json();
        const base = list.find((a) => a.id === 'a1');
        window.__override['/v1/agents'] = [...list, { ...base, id: 'w1', name: 'Book Club', role: 'user', ownerId: 'o2', webChat: true, botUsername: undefined, deepLink: undefined, otherChannels: [], unread: true }];
        window.__override['/v1/agents/w1/console/access'] = { role: 'guest', console: 'identity', session: 'agent:book-club:guest:0123456789abcdef' };
        await refresh(false);
        let n = seen();
        await openWebChat('w1');
        // Loaded (the frame's own load event): a page load is real work, through which virtual time can run on.
        await until(() => seen() > n, 120000);
        ok('its full chat is open', consoleDlg.open && committed());
        ok('the badge goes', !v2Find('w1').unread);
        n = seen(); consoleSeenTick();
        eq('every 20 s while it shows', seen() - n, 1);
        n = seen(); closeConsole(); await sleep(50);
        eq('and on close', seen() - n, 1);
        // The chat here (no secure page, or not rebuilt): a read that worked, and its close.
        window.__override['/v1/agents/w1/chat'] = { messages: [{ role: 'assistant', text: 'Chapter three is ready.', at: new Date().toISOString() }] };
        n = seen();
        await openWebChatPanel('w1');
        eq('the chat here, read: marked', seen() - n, 1);
        webChatDlg.close(); webChatDlg.dispatchEvent(new Event('close')); // headless Chrome under virtual time sends none
        eq('and closed: marked', seen() - n, 2);
        // A read that could not be done marks nothing.
        window.__override['/v1/agents/w1/chat'] = { messages: [], note: 'It is being rebuilt, for the test.' };
        n = seen();
        await openWebChatPanel('w1');
        webChatDlg.close(); webChatDlg.dispatchEvent(new Event('close'));
        ok('closed', webChatAgentId === null);
        eq('a read that said nothing: not marked', seen() - n, 0);
      } finally {
        if (consoleDlg.open) closeConsole();
        if (webChatDlg.open) webChatDlg.close();
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/w1/console/access']; delete window.__override['/v1/agents/w1/chat'];
        await refresh(false);
      }
    },
    sharedCopyScanStaysCurrent: async () => {
      const realFetch = window.fetch, scans = [];
      window.fetch = (input, init) => /\/a1\/export\/scan/.test(String(input))
        ? new Promise(resolve => scans.push(resolve)) : realFetch(input, init);
      try {
        openSendAgent('a1', 'Homework Helper'); await until(() => scans.length === 1);
        sendAgentDlg.close(); openSendAgent('a1', 'Homework Helper'); await until(() => scans.length === 2);
        scans[1](new Response(JSON.stringify({ emails: 1, hits: [{ where: 'AGENTS.md', line: 1, sample: 'person@example.com' }] })));
        await until(() => $('sendScan').textContent.includes('1 email address'));
        const older = trackedAnswer(JSON.stringify({ emails: 0, hits: [] })); scans[0](older); await older.handled();
        ok('an older privacy scan cannot remove the current warning', $('sendScan').textContent.includes('1 email address'));
      } finally { window.fetch = realFetch; if (sendAgentDlg.open) sendAgentDlg.close(); }
    },
    sharedCopySendStaysCurrent: async () => {
      const realFetch = window.fetch;
      let answer;
      window.fetch = (input, init) => /\/a1\/send$/.test(String(input))
        ? new Promise(resolve => { answer = resolve; }) : realFetch(input, init);
      try {
        openSendAgent('a1', 'Homework Helper'); $('sendToEmail').value = 'first@example.com';
        const sending = doSendAgent(); await until(() => answer);
        sendAgentDlg.close(); openSendAgent('a2', 'Soccer Schedule'); $('sendToEmail').value = 'second@example.com';
        answer(new Response(JSON.stringify({ ok: true }))); await sending;
        ok('an earlier send cannot dismiss another agent copy draft', sendAgentDlg.open && sendAgentId === 'a2' && $('sendToEmail').value === 'second@example.com');
        ok('the current send button remains available', !$('sendBtn').disabled);
      } finally { window.fetch = realFetch; if (sendAgentDlg.open) sendAgentDlg.close(); }
    },
    inboxEndsWithSession: async () => {
      const realFetch = window.fetch, was = { away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, enrol: window.__sfEnrolShown };
      let answer;
      window.fetch = (input, init) => /\/v1\/inbox$/.test(String(input))
        ? new Promise(resolve => { answer = resolve; }) : realFetch(input, init);
      try {
        inboxDlg.showModal(); const reading = loadInbox(); await until(() => answer);
        pageSessionEnded();
        answer(new Response(JSON.stringify({ shares: [{ id: 'private-share', agentName: 'Previous account copy', fromEmail: 'previous@example.com', createdAt: '2026-11-14T00:00:00Z' }] }))); await reading;
        ok('late inbox data cannot return after sign-out', !inboxDlg.open && !$('inboxBody').textContent.includes('Previous account copy') && !inboxShares.length && $('v2InboxBtn').hidden);
      } finally {
        window.fetch = realFetch; if (inboxDlg.open) inboxDlg.close();
        pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__sfEnrolShown = was.enrol;
      }
    },
    inboxShowsMoreAndCountsAll: async () => {
      // HB-1167: the inbox read a page at a time. 120 shares waiting: the badge counts all 120, not a page's 50; the inbox
      // lists the newest 50 and Show more, each press the next page from where the last one ended, and none after the
      // last. A Dismiss on the last page reads the inbox again as far as was shown. Made-up shares and address.
      const realFetch = window.fetch, asked = [];
      const json = (body) => Promise.resolve(new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }));
      // Newest first, as the server lists them; a page ends at a place (its last one's id here), not a count.
      let waiting = Array.from({ length: 120 }, (_, i) => 119 - i).map((n) => ({ id: 'share-' + String(n).padStart(3, '0'), agentName: 'Example share ' + n,
        fromEmail: 'sender@example.com', createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString(), parameters: [] }));
      window.fetch = (input, init) => {
        const url = String(typeof input === 'string' ? input : input.url), method = (init?.method || 'GET').toUpperCase();
        const dismissed = /^\/v1\/inbox\/([^/?]+)\/dismiss$/.exec(url);
        if (dismissed && method === 'POST') { waiting = waiting.filter((x) => x.id !== dismissed[1]); return json({ dismissed: true }); }
        const m = /^\/v1\/inbox(?:\?after=([^&]*))?$/.exec(url);
        if (!m || method !== 'GET') return realFetch(input, init);
        const after = m[1] === undefined ? null : decodeURIComponent(m[1]);
        asked.push(after);
        const rest = after === null ? waiting : waiting.filter((x) => x.id < after), shares = rest.slice(0, 50);
        return json({ shares, total: waiting.length, ...(rest.length > 50 ? { next: shares.at(-1).id } : {}) });
      };
      const rows = () => $('inboxBody').querySelectorAll('button[data-on-click="dismissShare"]');
      const more = () => byText('#inboxBody button', 'Show more');
      try {
        await refreshInboxBadge();
        eq('the badge counts every one waiting, not a page', [$('v2InboxBtn').hidden, $('v2InboxCount').textContent], [false, '120']);
        inboxDlg.showModal(); await loadInbox();
        eq('the newest page, and how many more', [rows().length, $('inboxBody').querySelector('b').textContent, ($('inboxMore')?.textContent || '').replace(/\s+/g, ' ').trim()],
          [50, 'Example share 119', '70 more waiting Show more']);
        more().click(); await until(() => rows().length === 100);
        more().click(); await until(() => rows().length === 120);
        ok('none after the last: no Show more', !more() && !$('inboxMore'));
        eq('each page asked from where the last ended', asked, [null, null, 'share-070', 'share-020']);
        eq('all 120, none twice', new Set([...$('inboxBody').querySelectorAll('b')].map((b) => b.textContent)).size, 120);
        asked.length = 0;
        rows()[110].click();
        await until(() => rows().length === 119);
        eq('a Dismiss reads it again as far as was shown, and the badge with it', [asked, $('v2InboxCount').textContent, !!more()], [[null, 'share-070', 'share-020'], '119', false]);
        // HB-1167 review: shares sent while it is read go above its first page, never after a place. "N more waiting"
        // counts them, and the last Show more, with none after it and more still waiting, reads it again from the top.
        asked.length = 0;
        await loadInbox();
        waiting = ['202', '201', '200'].map((n) => ({ id: 'share-' + n, agentName: 'Example share ' + n, fromEmail: 'sender@example.com',
          createdAt: new Date(Date.UTC(2026, 10, 1, 1, 0, Number(n) - 200)).toISOString(), parameters: [] })).concat(waiting);
        more().click(); await until(() => rows().length === 100);
        eq('the ones sent since counted in what waits', ($('inboxMore')?.textContent || '').replace(/\s+/g, ' ').trim(), '22 more waiting Show more');
        more().click(); await until(() => rows().length === 122);
        eq('the last page, then the top again as far as all', asked, [null, 'share-070', 'share-020', null, 'share-073', 'share-023']);
        eq('all 122 shown, newest first, none twice, no Show more',
          [$('inboxBody').querySelector('b').textContent, new Set([...$('inboxBody').querySelectorAll('b')].map((b) => b.textContent)).size, !!more(), $('v2InboxCount').textContent],
          ['Example share 202', 122, false, '122']);
      } finally {
        window.fetch = realFetch;
        if (inboxDlg.open) inboxDlg.close();
        inboxShares = []; inboxNext = null; inboxTotal = 0; $('inboxBody').textContent = '';
        await refreshInboxBadge();
      }
    },
    peerGrantsStayCurrent: async () => {
      const realFetch = window.fetch, pending = [];
      const answer = (resolve, granted) => { const res = trackedAnswer(JSON.stringify({ candidates: [{ id: 'a2', name: 'Soccer Schedule', granted, allowActions: granted, asksBack: granted }] })); resolve(res); return res; };
      window.fetch = (input, init) => /\/a1\/peers$/.test(String(input)) && (!init?.method || init.method === 'GET')
        ? new Promise(resolve => pending.push(resolve)) : realFetch(input, init);
      try {
        openV2Agent('a1', 'sharing'); await until(() => pending.length);
        const older = pending.splice(0);
        const loading = loadPeers(); await until(() => pending.length);
        pending.splice(0).forEach(resolve => answer(resolve, false)); await loading;
        const late = older.map(resolve => answer(resolve, true)); await Promise.all(late.map((res) => res.handled()));
        // The list as the newer read has it (no link), its pick unmarked, and the link's ticks off when picked (HB-1582).
        $('peerPick').value = 'a2'; $('peerPick').dispatchEvent(new Event('change', { bubbles: true }));
        ok('an older read cannot restore revoked peer action grants',
          !$('agentPeerList').querySelector('.pair') && !$('peerPick').textContent.includes('in the list') && !$('peerActs').checked && !$('peerAsksBack').checked);
      } finally { pending.forEach(resolve => answer(resolve, false)); window.fetch = realFetch; v2Close(); }
    },
    memberReopenPromptStaysCurrent: async () => {
      // Its handle left empty at the press (HB-1439), and "needs a handle" answered after another agent's view opened: not
      // asked for again there, nor sent; the refusal is said with its agent's name (HB-1486).
      const realFetch = window.fetch, realPrompt = window.prompt;
      let answer, prompts = 0, posts = 0;
      window.prompt = () => { prompts++; return ''; };
      window.fetch = (input, init) => {
        if (/\/members\/late-member\/reopen$/.test(String(input))) {
          posts++;
          return posts === 1 ? new Promise(resolve => { answer = resolve; }) : Promise.resolve(new Response(JSON.stringify({ minutes: 30 })));
        }
        return realFetch(input, init);
      };
      try {
        openV2Agent('a1', 'sharing'); await sleep(0);
        const opening = reopenDoor('a1', 'late-member', 'Example member'); await until(() => answer);
        openV2Agent('a2', 'sharing');
        $('toastBox').textContent = '';
        answer(new Response(JSON.stringify({ error: 'A handle is needed.', code: 'needs-handle' }), { status: 409 })); await opening;
        eq('an old member action cannot ask for or submit a handle from another agent view', [prompts, posts], [1, 1]);
        eq('and its refusal is said with its name', $('toastBox').textContent, 'Homework Helper: A handle is needed.');
      } finally { window.fetch = realFetch; window.prompt = realPrompt; v2Close(); }
    },
    memberReopenAsksForAnOptionalHandle: async () => {
      // HB-1439: "Let them in again" asks for their @handle on every press, which may be left empty. Empty: the door opens to
      // whoever writes first, as before (no handle sent); typed: sent, and only they are let in; Cancel: nothing sent. Where
      // the app they joined with was never recorded, an empty one is asked for again. Held by another change (PR #269's 409):
      // said. Made-up member and handles.
      const realPrompt = window.prompt, asked = [];
      let replies = [];
      window.prompt = (text) => { asked.push(text); return replies.length ? replies.shift() : null; };
      const REOPEN = 'POST /v1/agents/a1/members/u-door/reopen';
      const sent = () => calls('POST', /^\/v1\/agents\/a1\/members\/u-door\/reopen$/).map((c) => c.body);
      try {
        window.__override['/v1/agents/a1/members'] = [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: {}, account: true, webChat: false },
          { userId: 'u-door', displayName: 'Sam Example', role: 'member', status: 'active', identities: {}, account: false, webChat: false }];
        openV2Agent('a1', 'sharing');
        const press = async (answers, said) => {
          const before = sent().length;
          asked.length = 0; replies = answers.slice(); $('toastBox').textContent = '';
          (await until(() => byText('#tgMemberList button', 'Let them in again'))).click();
          if (said === null) { await sleep(150); return sent().slice(before); }
          await until(() => $('toastBox').textContent === said).catch(() => { throw new Error('said ' + JSON.stringify($('toastBox').textContent) + ', not ' + JSON.stringify(said)); });
          return sent().slice(before);
        };
        window.__answer = { [REOPEN]: [{ body: { reopened: true, minutes: 30, on: ['telegram'] } }] };
        eq('left empty: sent with no handle', await press([''], 'Door open for 30 minutes on Telegram — tell Sam Example to message the bot now.'), [{}]);
        ok('asked on the press, with empty allowed: ' + asked.join(' | '),
          asked.length === 1 && asked[0].includes('Their @handle') && asked[0].includes('Leave empty to let in whoever writes first'));
        window.__answer = { [REOPEN]: [{ body: { reopened: true, minutes: 30, on: ['telegram'], for: 'sam_example' } }] };
        eq('typed: sent, trimmed', await press(['  @sam_example '], 'Door open for 30 minutes on Telegram for @sam_example only — tell Sam Example to message the bot now.'), [{ handle: 'sam_example' }]);
        eq('cancelled: nothing sent', await press([null], null), []);
        window.__answer = { [REOPEN]: [{ status: 409, body: { error: 'We do not know which app they joined with, so the door would open to whoever messages first. Give their @handle and only they are let in.', code: 'needs-handle' } },
          { body: { reopened: true, minutes: 30, on: ['telegram', 'discord'], for: 'sam_example' } }] };
        eq('never recorded, left empty: asked again, then sent with it', await press(['', '@sam_example'], 'Door open for 30 minutes for @sam_example only — tell Sam Example to message the bot now.'),
          [{}, { handle: 'sam_example' }]);
        ok('the second ask says why, in the server\'s words: ' + asked[1], asked.length === 2 && asked[1].startsWith('We do not know which app they joined with'));
        window.__answer = { [REOPEN]: [{ status: 409, body: { error: 'Another operation is already running on this agent.' } }] };
        eq('held by another change: said', await press([''], 'Another operation is already running on this agent.'), [{}]);
        // HB-1439 review: one the server would not take was sent, dropped there, and the door opened to anyone. Now asked
        // again, never sent: over 64 after the @, or nothing after it; a t.me link is its name.
        window.__answer = { [REOPEN]: [{ body: { reopened: true, minutes: 30, on: ['telegram'], for: 'sam_example' } }] };
        eq('over 64: asked again, then sent the one given', await press(['@' + 's'.repeat(65), 'https://t.me/sam_example'], 'Door open for 30 minutes on Telegram for @sam_example only — tell Sam Example to message the bot now.'),
          [{ handle: 'sam_example' }]);
        ok('asked again, saying why: ' + asked[1], asked.length === 2 && asked[1].includes('is not an @handle') && asked[1].includes('no more than 64 characters'));
        eq('only an @, then cancelled: nothing sent', await press(['@', null], null), []);
        eq('three that are not one: given up, nothing sent', await press(['@', 't.me/', ' @ ', 'never asked'], 'No @handle given: nothing was changed.'), []);
        eq('asked three times, no more', asked.length, 3);
        // Typed, and the answer is for nobody named (a server that dropped it): said, and who the door is open to.
        window.__answer = { [REOPEN]: [{ body: { reopened: true, minutes: 30, on: ['telegram'] } }] };
        eq('typed and not used: said', await press(['@sam_example'], 'Door open for 30 minutes on Telegram to whoever writes first (@sam_example was not used) — tell Sam Example to message the bot now.'),
          [{ handle: 'sam_example' }]);
        // Their invite named a handle: that one is used, so none is asked for, and the toast says whose it is.
        window.__override['/v1/agents/a1/members'][1] = { ...window.__override['/v1/agents/a1/members'][1], invitedAs: 'sam_example' };
        await renderEditMembers();
        const named = await until(() => byText('#tgMemberList button', 'Let them in again'));
        ok('its tooltip names the invite\'s handle: ' + named.title, named.title.includes('for @sam_example only, the handle their invite named'));
        window.__answer = { [REOPEN]: [{ body: { reopened: true, minutes: 30, on: ['telegram'], for: 'sam_example' } }] };
        eq('the invite named one: not asked, sent with none', await press(['never asked'], 'Door open for 30 minutes on Telegram for @sam_example only, the handle their invite named — tell Sam Example to message the bot now.'), [{}]);
        eq('and nothing asked', asked, []);
        // HB-1439 review: their invite named them by a link with no name in it (kept so by an older release). The first ask
        // says so and offers no empty one; refused by the server all the same, it asks again in the server's words.
        window.__override['/v1/agents/a1/members'][1] = { userId: 'u-door', displayName: 'Sam Example', role: 'member', status: 'active', identities: {}, account: false, webChat: false, needsHandle: true };
        await renderEditMembers();
        const needed = await until(() => byText('#tgMemberList button', 'Let them in again'));
        ok('its tooltip says why it needs one: ' + needed.title, needed.title.includes('their invite named them by a link with no name in it'));
        window.__answer = { [REOPEN]: [{ body: { reopened: true, minutes: 30, on: ['telegram'], for: 'sam_example' } }] };
        eq('needs one: empty asked again, then sent', await press(['', '@sam_example'], 'Door open for 30 minutes on Telegram for @sam_example only — tell Sam Example to message the bot now.'), [{ handle: 'sam_example' }]);
        ok('asked for it, with no empty offered: ' + asked.join(' | '), asked.length === 2 && asked[0].includes("so Hatchabot can't tell who to let in") && !asked[0].includes('Leave empty')
          && asked[1].startsWith('Their @handle is needed'));
        eq('three empty: given up, said, nothing sent', await press(['', '', ''], 'No @handle given: nothing was changed.'), []);
        window.__answer = { [REOPEN]: [{ status: 409, body: { error: "Their invite named them by a link with no name in it, so Hatchabot can't tell who to let in: give their @handle.", code: 'needs-handle' } },
          { body: { reopened: true, minutes: 30, on: ['telegram'], for: 'sam_example' } }] };
        eq('refused all the same: asked again in its words', await press(['@someone_else', '@sam_example'], 'Door open for 30 minutes on Telegram for @sam_example only — tell Sam Example to message the bot now.'),
          [{ handle: 'someone_else' }, { handle: 'sam_example' }]);
        ok('its words, not "never recorded": ' + asked[1], asked[1].startsWith('Their invite named them by a link with no name in it') && !asked[1].includes('never recorded'));
        // No display name: "them", never "Let They in again".
        window.__override['/v1/agents/a1/members'][1] = { userId: 'u-door', role: 'member', status: 'active', identities: {}, account: false, webChat: false };
        await renderEditMembers();
        window.__answer = { [REOPEN]: [{ body: { reopened: true, minutes: 30, on: ['telegram'] } }] };
        eq('no name: them', await press([''], 'Door open for 30 minutes on Telegram — tell them to message the bot now.'), [{}]);
        ok('asked of them: ' + asked[0], asked.length === 1 && asked[0].startsWith('Let them in again:') && !/They/.test(asked[0]));
      } finally {
        window.prompt = realPrompt; window.__answer = {};
        delete window.__override['/v1/agents/a1/members'];
        v2Close();
      }
    },
    inviteAsksForAHandleItCanKeep: async () => {
      // HB-1439 review: the invite's "Who is this invite for?" took any text, and one that named nobody ('@', a bare t.me/)
      // was kept as none: the invite was anyone's, while the dialog said in green it was theirs alone. Now one that is no
      // handle is asked for again, never sent; a link is sent as its name; and the dialog says whom the server kept it for.
      // Made-up handles.
      const realPrompt = window.prompt, asked = [];
      let replies = [];
      window.prompt = (text) => { asked.push(text); return replies.length ? replies.shift() : null; };
      const INVITES = 'POST /v1/agents/a1/invites';
      const sent = () => calls('POST', /^\/v1\/agents\/a1\/invites$/).map((c) => c.body);
      const said = () => [$('invFor').textContent, $('invTgFor').textContent, $('invFor').style.color];
      try {
        const press = async (answers, answer) => {
          const before = sent().length;
          asked.length = 0; replies = answers.slice();
          window.__answer = answer ? { [INVITES]: [{ status: 201, body: answer }] } : {};
          await invite('a1', 'Homework Helper');
          if (answer) await until(() => inviteDlg.open);
          return sent().slice(before);
        };
        eq('no handle, then a link: asked again, and sent as its name', await press(['@', 'https://t.me/Sam_Example/'], { code: 'NAMED', path: '/join/NAMED', for: 'sam_example' }),
          [{ for: 'Sam_Example' }]);
        ok('asked again, saying why: ' + asked[1], asked.length === 2 && asked[1].includes('is not an @handle') && asked[1].includes('Who is this invite for?'));
        eq('the dialog says whom it was kept for', said(), ['Only @sam_example can use this link.', "Only @sam_example's message is shown; anyone else's is turned away.", 'var(--ok)']);
        inviteDlg.close();
        eq('none that is one, then cancelled: nothing sent', await press(['t.me/', null]), []);
        $('toastBox').textContent = '';
        eq('three that are none: nothing sent', await press(['@', 'https://t.me/@', '@ @ @']), []);
        eq('and said', $('toastBox').textContent, 'No @handle given: nothing was changed.');
        // Kept for nobody named (a server that dropped it): said so, in its warning colour, never "Only @… can use this link".
        eq('typed and not kept: sent', await press(['@sam_example'], { code: 'DROPPED', path: '/join/DROPPED' }), [{ for: 'sam_example' }]);
        eq('and the dialog says it is anyone\'s', said(), ['Anyone with this link can use it — the first to message the bot within 30 minutes is admitted. (@sam_example was not used.)', '', 'var(--warn)']);
        inviteDlg.close();
        eq('left empty: anyone, as before', await press([''], { code: 'OPEN', path: '/join/OPEN' }), [{}]);
        eq('and says so', said(), ['Anyone with this link can use it — the first to message the bot within 30 minutes is admitted.', '', 'var(--warn)']);
        inviteDlg.close();
      } finally {
        window.prompt = realPrompt; window.__answer = {};
        if (inviteDlg.open) inviteDlg.close();
      }
    },
    sharingReadsStayWithTheirView: async () => {
      const realFetch = window.fetch, pending = [];
      const was = { away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, enrol: window.__sfEnrolShown };
      const reply = (item, label) => { const res = trackedAnswer(JSON.stringify({ people: [{ userId: label, kind: 'password', label, shared: false }] })); item.resolve(res); return res; };
      window.fetch = (input, init) => /\/a1\/web-chat\/people$/.test(String(input)) && (!init?.method || init.method === 'GET')
        ? new Promise(resolve => pending.push({ resolve })) : realFetch(input, init);
      try {
        openV2Agent('a1', 'sharing');
        await until(() => pending.length);
        const older = pending.splice(0);
        v2Close(); openV2Agent('a1', 'sharing');
        await until(() => pending.length);
        pending.splice(0).forEach(x => reply(x, 'Current person'));
        await until(() => $('tgSharePerson').textContent.includes('Current person'));
        const late = older.map(x => reply(x, 'Old person'));
        await Promise.all(late.map((res) => res.handled()));
        ok('an earlier opening cannot replace the current sharing choice', $('tgSharePerson').textContent.includes('Current person') && !$('tgSharePerson').textContent.includes('Old person'));
        const reading = loadWebChatPeople('a1'); await until(() => pending.length);
        pageSessionEnded();
        pending.splice(0).forEach(x => reply(x, 'Previous account person')); await reading;
        ok('late sharing data remains cleared after sign-out', $('tgShareRow').hidden && !$('tgSharePerson').textContent.includes('Previous account'));
        eq('access and member caches do not outlive sign-out', [v2AccessCache, Object.keys(members).length], [null, 0]);
      } finally {
        pending.forEach(x => reply(x, 'Cleanup')); window.fetch = realFetch; v2Close();
        pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__sfEnrolShown = was.enrol;
      }
    },
    inviteCopyStaysWithItsDialog: async () => {
      const realCopy = copyText, realFetch = window.fetch;
      const nativeShare = Object.getOwnPropertyDescriptor(navigator, 'share');
      let copied, shared, copying, reopening, sending, release;
      copyText = () => new Promise(resolve => { copied = resolve; });
      try {
        window.__promptAnswer = '';
        window.__answer = { 'POST /v1/agents/a1/invites': [{ status: 201, body: { code: 'FIRST', path: '/join/FIRST' } }, { status: 201, body: { code: 'SECOND', path: '/join/SECOND' } }] };
        await invite('a1', 'Homework Helper');
        const count = calls('POST', /\/knock-window$/).length;
        copying = copyInviteTg();
        ok('the first invite started its clipboard operation', typeof copied === 'function');
        // The old close event can arrive while the next invite waits for its
        // response. It must not clear a newer opening that has not been shown.
        const held = new Promise(resolve => { release = resolve; });
        let requested = false;
        window.fetch = (input, init) => /\/a1\/invites$/.test(String(input))
          ? (requested = true, held.then(() => realFetch(input, init))) : realFetch(input, init);
        inviteDlg.close(); reopening = invite('a1', 'Homework Helper'); await until(() => requested); // its @handle asked first (askText, HB-1626)
        ok('the next invitation is waiting for its response', requested && !inviteDlg.open);
        inviteDlg.dispatchEvent(new Event('close'));
        release(); await reopening;
        ok('the earlier close cannot cancel the new invitation', inviteDlg.open && invShare?.code === 'SECOND');
        inviteDlg.dispatchEvent(new Event('close'));
        ok('a stale close delivered after the new invitation appears also leaves it current', inviteDlg.open && inviteCurrent(invWebFor) && invShare?.code === 'SECOND');
        copied(true); await copying;
        eq('a late copy cannot open the next invitation window', calls('POST', /\/knock-window$/).length, count);
        Object.defineProperty(navigator, 'share', { configurable: true, value: () => new Promise(resolve => { shared = resolve; }) });
        sending = shareInviteTg();
        ok('the displayed invitation started its native share operation', typeof shared === 'function');
        inviteDlg.close();
        inviteDlg.dispatchEvent(new Event('close'));
        eq('closing the displayed invitation forgets its ticket and share data', [invWebFor, invShare], [null, null]);
        shared(); await sending;
        eq('a native share finishing after close cannot open a window', calls('POST', /\/knock-window$/).length, count);
      } finally {
        if (inviteDlg.open) inviteDlg.close();
        inviteDlg.dispatchEvent(new Event('close'));
        release?.(); copied?.(false); shared?.();
        await Promise.allSettled([copying, reopening, sending]);
        if (inviteDlg.open) inviteDlg.close();
        inviteDlg.dispatchEvent(new Event('close'));
        copyText = realCopy; window.fetch = realFetch; window.__promptAnswer = null; window.__answer = {};
        if (nativeShare) Object.defineProperty(navigator, 'share', nativeShare); else delete navigator.share;
      }
    },
    browserKeepLoginsStaysWithItsView: async () => {
      const realFetch = window.fetch, a = v2Find('a1'), hadBrowser = a.browser;
      let hold = false, answer;
      window.fetch = (input, init) => hold && /\/a1\/browser$/.test(String(input))
        ? new Promise(resolve => { answer = resolve; }) : realFetch(input, init);
      try {
        a.browser = true; openV2Agent('a1', 'advanced'); await sleep(0);
        hold = true;
        const confirmations = window.__confirms.length, saves = calls('PUT', /\/browser\/logins$/).length;
        const changing = v2SetKeepLogins('a1', true, $('v2BrowserKeep'));
        await until(() => answer);
        openV2Agent('a2', 'advanced');
        answer(new Response(JSON.stringify({ steeredBy: ['Example guest'] }))); await changing;
        eq('leaving the settings cancels the delayed login warning', window.__confirms.length, confirmations);
        eq('leaving the settings does not change stored logins', calls('PUT', /\/browser\/logins$/).length, saves);
      } finally { hold = false; a.browser = hadBrowser; window.fetch = realFetch; v2Close(); }
    },
    skillsLibrarySelection: async () => {
      const a = v2Find('a1'), was = { role: a.role, state: a.state, ops: a.ops }, path = '/v1/agents/a1/skills';
      const checked = id => $('skillsChoices').querySelector('[data-skill="' + id + '"]');
      try {
        a.role = 'owner'; a.state = 'RUNNING'; a.ops = false;
        const original = skillReply(['gog'], null, { managed: false, pending: false });
        original.skills[1].name = 'Research <em>instructions</em>';
        original.skills[1].requirements = ['Read <script> as text'];
        window.__override[path] = original;
        openV2Agent(a.id, 'advanced'); await v2SkillsOpen(a.id);
        eq('the curated library has five choices', $('skillsChoices').querySelectorAll('input[data-skill]').length, 5);
        ok('the legacy Google default can be saved explicitly', checked('gog').checked && !$('skillsSave').disabled);
        ok('an unknown legacy build is not a pending saved change', !$('skillsStatus').textContent.includes('changes pending'));
        ok('unknown last build and informational requirements are explicit', $('skillsDlg').textContent.includes('last build selection unknown') && $('skillsDlg').textContent.includes('use Check availability'));
        ok('names and requirements cannot create markup', !$('skillsChoices').querySelector('em,script') && $('skillsChoices').textContent.includes('Research <em>instructions</em>'));
        // Measure the sheet after its normal slide-in, not its initial 24px offset.
        $('skillsDlg').getAnimations().forEach(animation => animation.finish());
        const bounds = $('skillsDlg').getBoundingClientRect();
        ok('the library fits the viewport: ' + JSON.stringify({ left: bounds.left, right: bounds.right, width: innerWidth, scroll: $('skillsDlg').scrollWidth, client: $('skillsDlg').clientWidth }), bounds.left >= -1 && bounds.right <= innerWidth + 1 && $('skillsDlg').scrollWidth <= $('skillsDlg').clientWidth + 1);
        ok('selection does not promise installed or ready skills', !/installed|ready to use/i.test($('skillsDlg').textContent));
        ok('custom files, access and new chats are explained', $('skillsDlg').textContent.includes('edited skill files are kept') && $('skillsDlg').textContent.includes('custom versions of the same named skill') && $('skillsDlg').textContent.includes('does not revoke tools or connected accounts') && $('skillsDlg').textContent.includes('new chat after the build'));
        const rebuilds = calls('POST', /\/rebuild$/).length, writes = calls('PUT', /\/skills$/).length;
        window.__answer = { ['PUT ' + path]: [{ body: skillReply(['gog'], null) }] };
        await v2SkillsSave();
        eq('unchanged legacy defaults become an explicit selection', calls('PUT', /\/skills$/).slice(writes).map(c => c.body), [{ selected: ['gog'] }]);
        ok('saved choices need no further save', $('skillsSave').disabled);
        ok('saving the legacy default explicitly marks it pending', $('skillsStatus').textContent.includes('changes pending'));
        checked('hatchabot-writing').click();
        const selected = ['gog', 'hatchabot-writing'];
        window.__override[path] = skillReply(selected, ['gog']);
        window.__answer = { ['PUT ' + path]: [{ body: window.__override[path] }] };
        await v2SkillsSave();
        eq('only the selected catalog ids are saved', calls('PUT', /\/skills$/).at(-1).body, { selected });
        ok('saved selection remains separate from applied selection', $('skillsStatus').textContent.includes('2 selected') && $('skillsStatus').textContent.includes('1 applied at last build') && $('skillsStatus').textContent.includes('changes pending'));
        eq('saving never starts a rebuild', calls('POST', /\/rebuild$/).length, rebuilds);
        v2SkillsClose(); await v2SkillsOpen(a.id);
        ok('reopening reads the persisted selection', checked('gog').checked && checked('hatchabot-writing').checked);
        checked('gog').click(); checked('hatchabot-writing').click();
        window.__answer = { ['PUT ' + path]: [{ body: skillReply([], ['gog']) }] };
        await v2SkillsSave();
        eq('an explicit empty selection is preserved', calls('PUT', /\/skills$/).at(-1).body, { selected: [] });
        v2SkillsClose(); window.__answer = { ['GET ' + path]: [{ status: 503, body: { error: 'The library is temporarily unavailable.' } }] };
        await v2SkillsOpen(a.id);
        ok('an unavailable read is not an empty selection ready to save', $('skillsChoices').hidden && $('skillsSave').disabled && $('skillsErr').textContent.includes('unavailable'));
        window.__answer = {};
        a.state = 'ARCHIVED'; window.__override[path] = skillReply([], ['gog'], { canEdit: false, message: 'Restore the agent before changing its skills.' });
        openV2Agent(a.id, 'advanced'); await v2SkillsOpen(a.id);
        ok('archived agents have a readable library with no editing', [...$('skillsChoices').querySelectorAll('input')].every(el => el.disabled) && $('skillsSave').disabled && $('skillsStatus').textContent.includes('Restore'));
        const before = calls('GET', /\/skills$/).length;
        a.role = 'user'; v2RefreshSheet();
        ok('a refresh revoking ownership clears an already open library', !$('skillsDlg').open && !$('skillsChoices').textContent && !$('v2Skills')?.textContent);
        openV2Agent(a.id, 'advanced'); await v2SkillsOpen(a.id);
        ok('members get no library or owner controls', !$('v2Skills') && !$('skillsDlg').open);
        eq('member cannot request the owner selection', calls('GET', /\/skills$/).length, before);
        a.role = 'owner'; a.ops = true; openV2Agent(a.id, 'advanced'); await v2SkillsOpen(a.id);
        ok('the management agent is excluded', !$('v2Skills') && !$('skillsDlg').open);
        eq('management agent did not request a selection', calls('GET', /\/skills$/).length, before);
      } finally { Object.assign(a, was); v2Close(); delete window.__override[path]; window.__answer = {}; }
    },
    skillsSaveKeepsDraft: async () => {
      const realFetch = window.fetch, path = '/v1/agents/a1/skills', replies = [], running = [];
      const checked = id => $('skillsChoices').querySelector('[data-skill="' + id + '"]');
      window.__override[path] = skillReply();
      window.fetch = (input, init = {}) => String(input) === path && init.method === 'PUT'
        ? new Promise(resolve => replies.push({ resolve, body: JSON.parse(init.body) })) : realFetch(input, init);
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); checked('hatchabot-writing').click();
        const saving = v2SkillsSave(); running.push(saving);
        eq('the first save carries the draft', replies[0].body, { selected: ['gog', 'hatchabot-writing'] });
        ok('choices and Save are disabled during the request', [...$('skillsChoices').querySelectorAll('input')].every(el => el.disabled) && $('skillsSave').disabled);
        await v2SkillsSave(); eq('a second press cannot duplicate the save', replies.length, 1);
        replies[0].resolve(new Response(JSON.stringify({ error: 'The selection could not be saved (made up).' }), { status: 503 })); await saving;
        ok('failure retains the choices and offers retry', checked('hatchabot-writing').checked && !$('skillsSave').disabled && $('skillsErr').textContent.includes('could not be saved'));
        window.__override[path] = skillReply(['gog'], ['gog'], { canEdit: false, message: 'An operation is under way. Try again later.' });
        await v2SkillsRead();
        ok('a busy recheck retains the draft but disables saving', checked('hatchabot-writing').checked && $('skillsSave').disabled && $('skillsStatus').textContent.includes('under way'));
        window.__override[path] = skillReply(); await v2SkillsRead();
        ok('a later recheck makes the same draft editable again', checked('hatchabot-writing').checked && !$('skillsSave').disabled);
        const retry = v2SkillsSave(); running.push(retry);
        replies[1].resolve(new Response(JSON.stringify(skillReply(['gog', 'hatchabot-writing'])))); await retry;
        ok('successful retry keeps its selection and clears the error', checked('hatchabot-writing').checked && $('skillsSave').disabled && !$('skillsErr').textContent);
      } finally {
        v2SkillsClose(); for (const r of replies) r.resolve(new Response(JSON.stringify({ error: 'Cleanup' }), { status: 503 }));
        await Promise.allSettled(running); window.fetch = realFetch; delete window.__override[path]; v2Close();
      }
    },
    skillsReadsStayCurrent: async () => {
      const realFetch = window.fetch, pending = [], allReads = [], runs = [];
      const was = { person: pagePerson, away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, enrol: window.__sfEnrolShown, wanted: pageReloadWanted, reloads: window.__reloads };
      const answer = (entry, r) => entry.resolve(new Response(JSON.stringify(r)));
      window.fetch = (input, init = {}) => /\/skills$/.test(String(input)) && (!init.method || init.method === 'GET')
        ? new Promise(resolve => { const entry = { path: String(input), resolve }; pending.push(entry); allReads.push(entry); }) : realFetch(input, init);
      try {
        openV2Agent('a1', 'advanced'); const first = v2SkillsOpen('a1'); runs.push(first);
        const old = pending.splice(0);
        openV2Agent('a2', 'advanced'); const second = v2SkillsOpen('a2'); runs.push(second);
        pending.splice(0).forEach(e => answer(e, skillReply(['hatchabot-writing']))); await second;
        old.forEach(e => answer(e, skillReply(['gog']))); await first;
        eq('the old agent cannot replace the current library', [$('skillsAgent').textContent, [...$('skillsChoices').querySelectorAll('input:checked')].map(el => el.dataset.skill)], [v2Find('a2').name, ['hatchabot-writing']]);
        const older = v2SkillsRead(); runs.push(older); const early = pending.pop();
        const newer = v2SkillsRead(); runs.push(newer); const late = pending.pop();
        answer(late, skillReply(['hatchabot-planning'])); await newer; answer(early, skillReply(['gog'])); await older;
        ok('the newer read wins', $('skillsChoices').querySelector('[data-skill="hatchabot-planning"]').checked);
        const beforeClose = v2SkillsRead(); runs.push(beforeClose); const closed = pending.pop();
        v2SkillsClose(); const reopened = v2SkillsOpen('a2'); runs.push(reopened); answer(pending.pop(), skillReply(['hatchabot-research'])); await reopened;
        answer(closed, skillReply(['gog'])); await beforeClose;
        ok('reopening the same agent does not revive an earlier answer', $('skillsChoices').querySelector('[data-skill="hatchabot-research"]').checked);
        const ending = v2SkillsRead(); runs.push(ending); const signedOut = pending.pop();
        pageSessionEnded(); answer(signedOut, skillReply(['gog'])); await ending;
        ok('session end clears and cannot restore skill choices', !$('skillsDlg').open && !$('skillsChoices').textContent && !$('v2Skills').querySelector('button'));
        pagePersonAway = false; pageSignedOut = false; pagePerson = 'skills-person-a';
        const changing = v2SkillsOpen('a2'); runs.push(changing); const account = pending.pop();
        pagePersonIs('skills-person-b'); answer(account, skillReply(['gog'])); await changing;
        ok('another account cannot inherit the previous library', !$('skillsDlg').open && !$('skillsChoices').textContent);
      } finally {
        v2SkillsClose(); allReads.forEach(e => answer(e, skillReply())); await Promise.allSettled(runs); window.fetch = realFetch; v2Close();
        clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = was.wanted; window.__reloads = was.reloads;
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__sfEnrolShown = was.enrol;
      }
    },
    skillsSaveReopenFencesOldReads: async () => {
      const realFetch = window.fetch, path = '/v1/agents/a1/skills', runs = [], replies = [];
      let holdRead = false, readReply;
      window.__override[path] = skillReply();
      window.fetch = (input, init = {}) => {
        if (String(input) !== path) return realFetch(input, init);
        if (init.method === 'PUT') return new Promise(resolve => replies.push(resolve));
        if (holdRead) return new Promise(resolve => { readReply = resolve; });
        return realFetch(input, init);
      };
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1');
        $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').click();
        const saving = v2SkillsSave(); runs.push(saving);
        v2SkillsClose(); holdRead = true;
        const reopening = v2SkillsOpen('a1'); runs.push(reopening);
        ok('a new opening has an in-flight read', typeof readReply === 'function');
        replies[0](new Response(JSON.stringify(skillReply(['gog', 'hatchabot-writing'])))); await saving;
        readReply(new Response(JSON.stringify(skillReply()))); await reopening;
        ok('a pre-save read cannot re-enable old choices after the save finishes', $('skillsSave').disabled && $('skillsErr').textContent.includes('changed while reading'));
        holdRead = false; window.__override[path] = skillReply(['gog', 'hatchabot-writing']); await v2SkillsRead();
        ok('a fresh read shows the saved choice', $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').checked && !$('skillsErr').textContent);
        $('skillsChoices').querySelector('[data-skill="hatchabot-planning"]').click();
        const lateSave = v2SkillsSave(); runs.push(lateSave);
        v2SkillsClose(); await v2SkillsOpen('a1');
        ok('reopening during a save blocks another write', [...$('skillsChoices').querySelectorAll('input')].every(el => el.disabled) && $('skillsStatus').textContent.includes('previous save'));
        await v2SkillsSave(); eq('reopening cannot duplicate the write', replies.length, 2);
        window.__override['/v1/agents/a2/skills'] = skillReply(['hatchabot-research']);
        openV2Agent('a2', 'advanced'); await v2SkillsOpen('a2');
        replies[1](new Response(JSON.stringify({ error: 'First agent save failed.' }), { status: 503 })); await lateSave;
        ok('a late save failure cannot overwrite another agent dialog', $('skillsAgent').textContent === v2Find('a2').name && !$('skillsErr').textContent && $('skillsChoices').querySelector('[data-skill="hatchabot-research"]').checked);
      } finally {
        v2SkillsClose(); holdRead = false; readReply?.(new Response(JSON.stringify(skillReply())));
        replies.forEach(resolve => resolve(new Response(JSON.stringify({ error: 'Cleanup' }), { status: 503 })));
        await Promise.allSettled(runs); window.fetch = realFetch; delete window.__override[path]; delete window.__override['/v1/agents/a2/skills']; v2Close();
      }
    },
    skillsAvailabilityIsExplicit: async () => {
      const path = '/v1/agents/a1/skills', statusPath = path + '/status';
      const checks = () => calls('GET', /\/skills\/status$/).length;
      const text = () => $('skillsAvailability').textContent;
      window.__override[path] = skillReply(); window.__override[statusPath] = skillAvailabilityReply();
      try {
        const before = checks();
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillsRead(); v2RefreshSheet();
        eq('opening, rechecking selections and sheet polling never probe the runtime', checks(), before);
        ok('the runtime check starts only on request', text().includes('Not checked') && !$('skillsCheck').disabled);
        await v2SkillsCheck();
        eq('one explicit runtime check', checks(), before + 1);
        ok('visible instructions are distinguished from actual use', text().includes('Instructions available') && $('skillsDlg').textContent.includes('no AI task or external service was tested'));
        ok('account discovery does not promise valid credentials', text().includes('Google account found; sign-in and scopes were not tested'));
        ok('a browser setting does not promise a working browser', text().includes('running it and its permissions were not tested'));
        ok('web tool limits are stated per conversation', text().includes('availability varies by conversation'));
        const labels = [['disabled', 'Disabled in the runtime'], ['blocked', 'Blocked by runtime policy'], ['missing_requirements', 'Missing runtime requirements'], ['not_installed', 'Instructions not found'], ['unavailable', 'Could not check this skill']];
        const mixed = skillAvailabilityReply();
        mixed.skills.forEach((s, i) => { s.status = labels[i][0]; });
        mixed.skills[2].missing = { tools: 2, environment: 1, configuration: 1, platform: 1 };
        mixed.skills[0].dependencies[0].status = 'missing'; mixed.skills[2].dependencies[0].status = 'missing';
        window.__override[statusPath] = mixed; await v2SkillsCheck();
        ok('each failure mode has its own fixed label', labels.every(([, label]) => text().includes(label)));
        ok('missing requirements are counts, separate from account and browser setup', text().includes('2 tools, 1 environment setting, 1 configuration setting, 1 platform requirement') && text().includes('No Google account found') && text().includes('Browser is not enabled'));
        for (const [status, words] of [['not_running', 'Start the agent'], ['busy', 'Another operation'], ['unsupported', 'does not support'], ['unavailable', 'Could not check runtime']]) {
          window.__override[statusPath] = { status, skills: [] }; await v2SkillsCheck();
          ok(status + ' is clear and replaces earlier runtime results', text().includes(words) && !text().includes('Instructions available') && !$('skillsAvailability').querySelector('button'));
        }
        window.__override[statusPath] = { status: '<img src=x onerror=alert(1)>', skills: [] }; await v2SkillsCheck();
        ok('unknown status is safely unavailable', text().includes('Could not check runtime') && !$('skillsAvailability').querySelector('img'));
        window.__override[statusPath] = skillAvailabilityReply(); await v2SkillsCheck();
        await v2SkillsRead(); ok('rereading saved choices clears the runtime result', text().includes('Not checked'));
        await v2SkillsCheck(); $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').click();
        ok('an edited selection clears the runtime result', text().includes('Not checked'));
        await v2SkillsCheck(); window.__answer = { ['PUT ' + path]: [{ body: skillReply(['gog', 'hatchabot-writing']) }] };
        await v2SkillsSave(); ok('saving clears even a more recent runtime check', text().includes('Not checked'));
        const count = checks(); v2SkillsClose(); await v2SkillsOpen('a1');
        ok('reopening starts unchecked', text().includes('Not checked')); eq('reopening does not probe', checks(), count);
      } finally { v2Close(); delete window.__override[path]; delete window.__override[statusPath]; window.__answer = {}; }
    },
    imageAvailabilitySeparatesCredentialsFromGeneration: async () => {
      const path = '/v1/agents/a1/skills', statusPath = path + '/status';
      const selected = skillReply();
      selected.skills.push({ id: 'hatchabot-images', name: 'Image generation', description: 'Create visuals.', requirements: [], version: '1', selected: false, applied: false });
      window.__override[path] = selected;
      const text = () => $('skillsAvailability').textContent;
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1');
        const writes = calls('POST', /./).length + calls('PUT', /./).length;
        for (const [status, words] of [
          ['present', 'reports a configured image-generation provider'],
          ['missing', 'unavailable with this runtime’s current tools and provider configuration'],
          ['unchecked', 'generation was not checked'],
        ]) {
          window.__override[statusPath] = { status: 'checked', skills: [{ id: 'hatchabot-images', status: 'available', dependencies: [{ kind: 'image_generation', status }] }] };
          await v2SkillsCheck();
          ok(status + ' has its own availability explanation', text().includes(words));
          ok(status + ' leaves code-created visuals available without an image key', text().includes('Diagrams, charts and SVG artwork written as code need no image-provider key'));
          if (status === 'present') ok('configuration never implies successful generation', text().includes('no image was generated') && text().includes('Provider access and quota were not tested'));
          if (status === 'missing') ok('missing credentials name the machine owner’s setup and rebuild path', text().includes('The machine owner can save') && text().includes('Settings → Connections → Voice & media') && text().includes('applies on Rebuild'));
        }
        eq('checking images never starts generation or saves a setting', calls('POST', /./).length + calls('PUT', /./).length, writes);
      } finally { v2Close(); delete window.__override[path]; delete window.__override[statusPath]; }
    },
    skillsAvailabilitySetupLinks: async () => {
      const path = '/v1/agents/a1/skills', statusPath = path + '/status';
      window.__override[path] = skillReply(); window.__override[statusPath] = skillAvailabilityReply();
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillsCheck();
        const writes = calls('PUT', /\/skills$/).length, rebuilds = calls('POST', /\/rebuild$/).length;
        $('skillsAvailability').querySelector('[data-skills-setup="google_accounts"]').click();
        ok('Connections opens this agent Data tab', !$('skillsDlg').open && v2AgentId === 'a1' && v2Tab === 'knowledge' && $('v2Pane').contains($('paneEditConn')));
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillsCheck();
        $('skillsAvailability').querySelector('[data-skills-setup="browser"]').click();
        ok('Browser settings stays with this agent', !$('skillsDlg').open && v2AgentId === 'a1' && v2Tab === 'advanced' && document.activeElement === $('v2Browser'));
        await v2SkillsOpen('a1'); $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').click(); await v2SkillsCheck();
        window.__confirmAnswer = false;
        $('skillsAvailability').querySelector('[data-skills-setup="google_accounts"]').click();
        ok('a declined navigation keeps unsaved skill choices', $('skillsDlg').open && $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').checked);
        v2SkillsSetup('https://example.com/untrusted');
        ok('an arbitrary setup destination cannot navigate', $('skillsDlg').open && v2Tab === 'advanced');
        eq('setup navigation neither saves nor rebuilds', [calls('PUT', /\/skills$/).length, calls('POST', /\/rebuild$/).length], [writes, rebuilds]);
      } finally { window.__confirmAnswer = true; v2Close(); delete window.__override[path]; delete window.__override[statusPath]; }
    },
    skillsInstructionPreviewAndRollback: async () => {
      const path = '/v1/agents/a1/skills', file = path + '/hatchabot-writing/file';
      window.__override[path] = skillReply(); window.__override[file] = skillFileReply();
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1');
        const before = calls('GET', /\/skills\/[^/]+\/file$/).length;
        eq('library does not automatically read private instructions', calls('GET', /\/skills\/[^/]+\/file$/).length, before);
        await v2SkillOpen('hatchabot-writing');
        const el = $('skillDetail');
        ok('preview compares installed and catalog bytes as text', el.textContent.includes('My local <img src=x> notes') && el.textContent.includes('+ New catalog instructions') && !el.querySelector('img'));
        ok('customized instructions cannot use the ordinary update action', el.querySelector('[data-skill-action="update"]').disabled);
        const writes = calls('POST', /\/skills\/[^/]+\/file$/).length;
        window.__confirmAnswer = false; await v2SkillChange('replace');
        eq('declining replacement sends nothing', calls('POST', /\/skills\/[^/]+\/file$/).length, writes);
        window.__confirmAnswer = true;
        const updated = skillFileReply({ revision: 'd'.repeat(64), state: 'current', canUpdate: false, canReplace: false });
        window.__answer = { ['POST ' + file]: [{ body: updated }, { body: skillFileReply() }] };
        await v2SkillChange('replace');
        const sent = calls('POST', /\/skills\/[^/]+\/file$/).at(-1);
        ok('replacement compares exactly the previewed revision', sent.body.action === 'replace' && sent.body.expectedRevision === 'a'.repeat(64));
        await v2SkillChange('rollback');
        const rolled = calls('POST', /\/skills\/[^/]+\/file$/).at(-1).body;
        ok('rollback compares the replacement revision', rolled.action === 'rollback' && rolled.expectedRevision === 'd'.repeat(64));
        ok('restored custom instructions remain visible', el.textContent.includes('Customized instructions'));
        window.__answer = { ['POST ' + file]: [{ status: 409, body: { error: 'Changed meanwhile. Refresh preview.' } }] };
        await v2SkillChange('replace');
        ok('a stale edit clears unsafe mutation controls', el.textContent.includes('Changed meanwhile') && !el.querySelector('[data-skill-action]'));
      } finally { window.__confirmAnswer = true; window.__answer = {}; delete window.__override[path]; delete window.__override[file]; v2Close(); }
    },
    skillsPracticeTaskEvidence: async () => {
      const path = '/v1/agents/a1/skills', file = path + '/hatchabot-writing/file', trial = path + '/hatchabot-writing/try';
      const a = v2Find('a1'), was = { busy: a.busy, state: a.state };
      window.__override[path] = skillReply(); window.__override[file] = skillFileReply();
      try {
        a.state = 'RUNNING'; openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillOpen('hatchabot-writing');
        const before = calls('POST', /\/skills\/[^/]+\/try$/).length;
        ok('practice describes its scope and spending limit accurately', $('skillDetail').textContent.includes('no guaranteed dollar cap') && $('skillDetail').textContent.includes('does not test external accounts'));
        ok('the actual practice task is visible before spending', $('skillDetail').textContent.includes('Revise the made-up sample without sending it.'));
        window.__answer = { ['POST ' + trial]: [{ body: { status: 'completed', message: 'Practice completed; external services were not tested.', output: '<img src=x> revised sample', evidence: { skillRead: true, fixtureRead: true, toolCalls: 2, codeMode: true }, usage: { total: 240, costUsd: 0.001 } } }] };
        await v2SkillTry();
        eq('practice is an explicit single POST', calls('POST', /\/skills\/[^/]+\/try$/).length, before + 1);
        eq('practice binds the installed instruction revision', calls('POST', /\/skills\/[^/]+\/try$/).at(-1).body, { expectedRevision: 'a'.repeat(64) });
        ok('observed reads and model output are presented safely', $('skillTrialResult').textContent.includes('Skill read: observed') && $('skillTrialResult').textContent.includes('240 tokens') && !$('skillTrialResult').querySelector('img'));
        a.busy = true; v2SkillsSyncAvailability(skillsOpening);
        ok('own temporary busy state does not erase the practice report', !$('skillDetail').hidden && $('skillTrialResult').textContent.includes('revised sample'));
        a.busy = false;
        window.__answer = { ['POST ' + trial]: [{ body: { status: 'not_observed', message: 'Skill use was not observed.', evidence: { skillRead: false, fixtureRead: false, toolCalls: 0, codeMode: null } } }] };
        await v2SkillTry();
        ok('missing evidence replaces the earlier success', $('skillTrialResult').textContent.includes('Skill use was not observed') && !$('skillTrialResult').textContent.includes('revised sample'));
      } finally { Object.assign(a, was); window.__answer = {}; delete window.__override[path]; delete window.__override[file]; v2Close(); }
    },
    skillsWritesRecoverAfterReopen: async () => {
      const realFetch = window.fetch, path = '/v1/agents/a1/skills', file = path + '/hatchabot-writing/file', pending = [], runs = [];
      const a = v2Find('a1'), updatedAt = a.updatedAt;
      window.__override[path] = skillReply(); window.__override[file] = skillFileReply();
      window.fetch = (input, init = {}) => String(input) === file && init.method === 'POST'
        ? new Promise(resolve => pending.push(resolve)) : realFetch(input, init);
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); await v2SkillOpen('hatchabot-writing');
        const old = v2SkillChange('replace'); runs.push(old); await until(() => pending.length === 1); v2SkillsClose(); await v2SkillsOpen('a1'); // sent once asked (askConfirm, HB-1626)
        ok('a reopened library waits for the existing file change', $('skillsRecheck').disabled);
        pending[0](new Response(JSON.stringify(skillFileReply({ state: 'current', agentUpdatedAt: '2026-11-15T18:00:00Z' })))); await old;
        ok('finishing the old change enables fresh Recheck without restoring old data', !$('skillsRecheck').disabled && $('skillDetail').hidden && $('skillsErr').textContent.includes('Recheck'));
        await v2SkillsRead(); await v2SkillOpen('hatchabot-writing');
        const next = v2SkillChange('replace'); runs.push(next); await until(() => pending.length === 2);
        a.updatedAt = '2026-11-15T18:02:00Z';
        pending[1](new Response(JSON.stringify(skillFileReply({ state: 'current', agentUpdatedAt: '2026-11-15T18:01:00Z' })))); await next;
        eq('a delayed reply cannot rewind a newer roster revision', a.updatedAt, '2026-11-15T18:02:00Z');
        ok('a later change requires a fresh preview', $('skillDetail').textContent.includes('changed again') && !$('skillDetail').querySelector('[data-skill-action]'));
      } finally { a.updatedAt = updatedAt; window.fetch = realFetch; for (const resolve of pending) resolve(new Response('{}')); await Promise.allSettled(runs); delete window.__override[path]; delete window.__override[file]; v2Close(); }
    },
    skillsPreviewDropsLateResults: async () => {
      const realFetch = window.fetch, pending = [], runs = [];
      window.__override['/v1/agents/a1/skills'] = skillReply(); window.__override['/v1/agents/a2/skills'] = skillReply();
      window.fetch = (input, init) => /\/skills\/[^/]+\/file$/.test(String(input))
        ? new Promise(resolve => pending.push(resolve)) : realFetch(input, init);
      const answer = index => pending[index](new Response(JSON.stringify(skillFileReply())));
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); const old = v2SkillOpen('hatchabot-writing'); runs.push(old);
        openV2Agent('a2', 'advanced'); await v2SkillsOpen('a2'); answer(0); await old;
        ok('another agent cannot receive old private instruction text', $('skillDetail').hidden && !$('skillDetail').textContent);
        const prior = v2SkillOpen('hatchabot-writing'); runs.push(prior); v2SkillsClose(); await v2SkillsOpen('a2'); answer(1); await prior;
        ok('close and reopen drops earlier instruction reads', $('skillDetail').hidden && !$('skillDetail').textContent);
        const last = v2SkillOpen('hatchabot-writing'); runs.push(last); v2SkillsForget(); answer(2); await last;
        ok('session invalidation clears private previews', !$('skillsDlg').open && !$('skillDetail').textContent);
      } finally { window.fetch = realFetch; for (const resolve of pending) resolve(new Response('{}')); await Promise.allSettled(runs); delete window.__override['/v1/agents/a1/skills']; delete window.__override['/v1/agents/a2/skills']; v2Close(); }
    },
    skillsAvailabilityStaysWithItsRuntime: async () => {
      const realFetch = window.fetch, pending = [], runs = [], a = v2Find('a1');
      const was = { runtimeRef: a.runtimeRef, updatedAt: a.updatedAt, person: pagePerson, away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, enrol: window.__sfEnrolShown, wanted: pageReloadWanted, reloads: window.__reloads };
      const answer = (entry, response = skillAvailabilityReply()) => entry.resolve(new Response(JSON.stringify(response)));
      window.__override['/v1/agents/a1/skills'] = skillReply(); window.__override['/v1/agents/a2/skills'] = skillReply();
      window.fetch = (input, init) => /\/skills\/status$/.test(String(input))
        ? new Promise(resolve => pending.push({ path: String(input), resolve })) : realFetch(input, init);
      try {
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1');
        const first = v2SkillsCheck(); runs.push(first); await v2SkillsCheck();
        eq('a double press starts only one probe', pending.length, 1);
        openV2Agent('a2', 'advanced'); await v2SkillsOpen('a2'); const second = v2SkillsCheck(); runs.push(second);
        answer(pending[1], { status: 'not_running', skills: [] }); await second; answer(pending[0]); await first;
        ok('another agent cannot replace the current status', $('skillsAgent').textContent === v2Find('a2').name && $('skillsAvailability').textContent.includes('Start the agent'));
        const previous = v2SkillsCheck(); runs.push(previous); v2SkillsClose(); await v2SkillsOpen('a2');
        answer(pending[2]); await previous;
        ok('closing and reopening the same agent drops its old check', $('skillsAvailability').textContent.includes('Not checked'));
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); const beforeMove = v2SkillsCheck(); runs.push(beforeMove);
        a.runtimeRef = 'synthetic-replacement-runtime'; v2RefreshSheet(); answer(pending[3]); await beforeMove;
        ok('a runtime change drops an in-flight check', $('skillsAvailability').textContent.includes('Not checked'));
        const current = v2SkillsCheck(); runs.push(current); answer(pending[4]); await current;
        ok('a fresh check can report the new runtime', $('skillsAvailability').textContent.includes('Instructions available'));
        a.updatedAt = '2026-11-15T15:45:00Z'; v2RefreshSheet();
        ok('a later build or settings revision clears a cached check', $('skillsAvailability').textContent.includes('Not checked'));
        const beforeSave = v2SkillsCheck(); runs.push(beforeSave);
        $('skillsChoices').querySelector('[data-skill="hatchabot-writing"]').click();
        window.__answer = { 'PUT /v1/agents/a1/skills': [{ body: skillReply(['gog', 'hatchabot-writing']) }] };
        await v2SkillsSave(); answer(pending[5]); await beforeSave;
        ok('a pre-save availability reply cannot restore old results', $('skillsAvailability').textContent.includes('Not checked'));
        const ending = v2SkillsCheck(); runs.push(ending); pageSessionEnded(); answer(pending[6]); await ending;
        ok('session end clears and cannot restore availability', !$('skillsDlg').open && !$('skillsAvailability').textContent);
        pagePersonAway = false; pageSignedOut = false; pagePerson = 'availability-person-a';
        openV2Agent('a1', 'advanced'); await v2SkillsOpen('a1'); const changing = v2SkillsCheck(); runs.push(changing);
        pagePersonIs('availability-person-b'); answer(pending[7]); await changing;
        ok('another account cannot inherit the earlier availability result', !$('skillsDlg').open && !$('skillsAvailability').textContent);
      } finally {
        v2SkillsClose(); pending.forEach(e => answer(e)); await Promise.allSettled(runs); window.fetch = realFetch; window.__answer = {};
        a.runtimeRef = was.runtimeRef; a.updatedAt = was.updatedAt;
        clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = was.wanted; window.__reloads = was.reloads;
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__sfEnrolShown = was.enrol;
        delete window.__override['/v1/agents/a1/skills']; delete window.__override['/v1/agents/a2/skills']; v2Close();
      }
    },
    voiceCardReadiness: async () => {
      const a = v2Find('a1'), role = a.role, state = a.state, slug = a.slug;
      const secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      const media = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      let microphones = 0;
      const setMedia = (available) => Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: available ? { getUserMedia() { microphones++; throw new Error('Microphone must not open automatically'); } } : undefined });
      const read = async (status) => {
        window.__override['/v1/agents/a1/voice'] = { status, provider: 'Example voice provider' };
        $('v2VoiceRecheck').click();
        await until(() => $('v2Voice')?.dataset.status === status);
      };
      try {
        a.state = 'RUNNING'; a.role = 'owner'; setMedia(true);
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
        window.__override['/v1/agents/a1/voice'] = { status: 'configured', provider: 'Example voice provider' };
        openV2Agent('a1', 'advanced');
        ok('Talk Agent setup hint is visible during the check', $('v2Voice').textContent.includes('Set up Talk links voice to ' + slug + ' and uses voice credentials already available to this agent.'));
        await until(() => $('v2Voice')?.dataset.status === 'configured');
        eq('configured reports runtime evidence without claiming a tested call', $('v2Voice').querySelector('[role="status"]').textContent, 'Runtime reports voice configured; a call has not been tested.');
        ok('the provider and separate Telegram path are explained', $('v2Voice').textContent.includes('Example voice provider') && $('v2Voice').textContent.includes('Telegram voice-note transcription is separate'));
        ok('explicit configure and try controls', !$('v2VoiceConfigure').disabled && !$('v2VoiceTry').disabled);
        eq('opening and checking never requests the microphone', microphones, 0);
        for (const status of ['unconfigured', 'not_running', 'busy', 'unsupported', 'unavailable']) {
          await read(status);
          ok(status + ' does not offer a call', $('v2VoiceTry').disabled);
          eq(status + ' settings availability', $('v2VoiceConfigure').disabled, !['unconfigured', 'unavailable'].includes(status));
          ok(status + ' says more than a raw status', $('v2Voice').querySelector('[role="status"]').textContent.length > 25);
          ok(status + ' keeps the Talk Agent setup hint', $('v2Voice').textContent.includes('Set up Talk links voice to ' + slug));
          if (status === 'unconfigured') ok('unconfigured describes runtime evidence', $('v2Voice').textContent.includes('Runtime does not report a configured Talk provider.'));
          if (status === 'unavailable') ok('unavailable names Talk Agent and provider configuration', $('v2Voice').textContent.includes('Set up Talk can repair its agent selection; use Voice settings for provider configuration, then Recheck.'));
        }
        a.slug = 'voice<em>check</em>&"test"'; await read('configured');
        eq('the setup hint preserves the exact slug as text', $('v2Voice').querySelector('code').textContent, a.slug);
        ok('the slug cannot introduce markup', !$('v2Voice').querySelector('em'));
        a.slug = slug;
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
        await read('configured');
        ok('plain HTTP explains HTTPS and offers neither console action', $('v2Voice').textContent.includes('needs HTTPS') && $('v2VoiceConfigure').disabled && $('v2VoiceTry').disabled);
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
        setMedia(false); await read('configured');
        ok('no microphone API leaves settings available, but no call', $('v2Voice').textContent.includes('does not offer microphone access') && !$('v2VoiceConfigure').disabled && $('v2VoiceTry').disabled);
        eq('no recording attempt, including failures', microphones, 0);
        a.role = 'user'; openV2Agent('a1', 'advanced');
        const reads = calls('GET', /\/v1\/agents\/a1\/voice$/).length;
        await v2LoadVoice('a1');
        ok('guests see no owner Voice card', !$('v2Voice'));
        eq('guest does not request owner readiness', calls('GET', /\/v1\/agents\/a1\/voice$/).length, reads);
      } finally {
        a.role = role; a.state = state; a.slug = slug; v2Close();
        if (secure) Object.defineProperty(window, 'isSecureContext', secure); else delete window.isSecureContext;
        if (media) Object.defineProperty(navigator, 'mediaDevices', media); else delete navigator.mediaDevices;
        delete window.__override['/v1/agents/a1/voice'];
      }
    },
    voiceSetupSavesAndKeepsItsContext: async () => {
      const realFetch = window.fetch, posted = [];
      const secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      const media = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      const person = pagePerson;
      let microphones = 0;
      const path = (id) => '/v1/agents/' + id + '/voice';
      const answer = (n, body, status = 200) => posted[n].resolve(new Response(JSON.stringify(body), { status }));
      const show = async (id, body) => {
        window.__override[path(id)] = body;
        openV2Agent(id, 'advanced');
        await until(() => $('v2Voice')?.dataset.agent === id && $('v2Voice').dataset.status === body.status);
      };
      window.fetch = async (input, init = {}) => {
        const url = String(typeof input === 'string' ? input : input.url);
        if (/\/voice$/.test(url) && init.method === 'POST') return new Promise(resolve => posted.push({ url, body: JSON.parse(init.body), resolve }));
        return realFetch(input, init);
      };
      try {
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia() { microphones++; throw new Error('No automatic microphone'); } } });
        await show('a1', { status: 'unconfigured', reason: 'agent' });
        eq('reading does not configure Talk', posted.length, 0);
        ok('missing owner has an actionable setup control', !$('v2VoiceSetup').disabled && $('v2Voice').textContent.includes('not linked to this agent'));
        const setting = v2SetupVoice('a1'); await until(() => posted.length === 1);
        await v2SetupVoice('a1');
        eq('duplicate setup is suppressed', posted.length, 1);
        eq('setup sends no keys or arbitrary configuration', posted[0].body, {});
        ok('controls wait for the setup result', [...$('v2Voice').querySelectorAll('button')].every(b => b.disabled));
        window.__override[path('a1')] = { status: 'configured', provider: 'Google' };
        answer(0, window.__override[path('a1')]); await setting;
        ok('successful setup rechecks and offers an explicit call', $('v2Voice').dataset.status === 'configured' && !$('v2VoiceTry').disabled);
        eq('setup does not request microphone access', microphones, 0);

        await show('a1', { status: 'unconfigured', reason: 'credentials' });
        ok('missing credentials explain the rebuild and expose key settings', $('v2Voice').textContent.includes('Rebuild the agent') && $('v2VoiceKeys'));
        $('v2VoiceKeys').click();
        await until(() => aiDlg.open && $('mediaKeyDrawer').open);
        ok('key settings opens the actual Connections drawer', !v2AgentDlg.open && $('mediaKeyDrawer').open);
        aiDlg.close();

        await show('a1', { status: 'unconfigured', reason: 'agent' });
        const stale = v2SetupVoice('a1'); await until(() => posted.length === 2);
        await show('a2', { status: 'unconfigured', reason: 'credentials' });
        answer(1, { status: 'configured', provider: 'Google' }); await stale;
        ok('an earlier setup cannot replace another agent', $('v2Voice').dataset.agent === 'a2' && $('v2Voice').dataset.status === 'unconfigured' && $('v2VoiceTry').disabled);

        await show('a1', { status: 'unconfigured', reason: 'agent' });
        const reopened = v2SetupVoice('a1'); await until(() => posted.length === 3);
        v2Close(); await show('a1', { status: 'unconfigured', reason: 'agent' });
        ok('reopening cannot submit a concurrent setup', $('v2VoiceSetup').disabled);
        window.__override[path('a1')] = { status: 'configured', provider: 'Google' };
        answer(2, window.__override[path('a1')]); await reopened;
        ok('a reopened card receives a fresh read after completion', $('v2Voice').dataset.status === 'configured' && !$('v2VoiceTry').disabled);

        await show('a1', { status: 'unconfigured', reason: 'agent' });
        const failed = v2SetupVoice('a1'); await until(() => posted.length === 4);
        answer(3, { error: 'Setup could not be verified.' }, 502); await failed;
        ok('a failed setup can be retried without claiming readiness', !$('v2VoiceSetup').disabled && $('v2VoiceTry').disabled);

        const obsolete = v2SetupVoice('a1'); await until(() => posted.length === 5);
        pagePerson = 'other-voice-owner';
        answer(4, { status: 'configured', provider: 'Google' }); await obsolete;
        eq('account change discards the old completion', $('v2Voice').dataset.status, 'saving');
        ok('every completion releases the local request guard', !voiceWrites.has('a1'));
        eq('none of the setup paths records audio', microphones, 0);
      } finally {
        window.fetch = realFetch; pagePerson = person;
        for (const item of posted) item.resolve(new Response('{"status":"unavailable"}', { status: 200 }));
        delete window.__override[path('a1')]; delete window.__override[path('a2')];
        v2Close(); if (aiDlg.open) aiDlg.close();
        if (secure) Object.defineProperty(window, 'isSecureContext', secure); else delete window.isSecureContext;
        if (media) Object.defineProperty(navigator, 'mediaDevices', media); else delete navigator.mediaDevices;
      }
    },
    voiceConsoleDestinations: async () => {
      const a = v2Find('a1'), media = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      const stem = '/v1/agents/a1', token = 'made-up-voice-token +/#';
      let microphones = 0;
      try {
        Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia() { microphones++; throw new Error('No automatic microphone'); } } });
        for (const [path, body] of Object.entries({ '/voice': { status: 'configured' }, '/console/access': { role: 'owner', console: 'token' }, '/gateway': { token }, '/console/pending': { pending: 0 } })) window.__override[stem + path] = body;
        if (consoleDlg.open) closeConsole();
        consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        openV2Agent(a.id, 'advanced');
        await until(() => $('v2Voice')?.dataset.status === 'configured');
        $('v2VoiceConfigure').click();
        const settings = stem + '/console-ui/settings/talk#token=' + encodeURIComponent(token);
        await until(() => $('consoleFrame').getAttribute('src') === settings);
        const frame = $('consoleFrame'), gateways = calls('GET', /\/v1\/agents\/a1\/gateway$/).length;
        ok('Configure opens settings in the existing console', consoleDlg.open && !v2AgentDlg.open);
        openV2Agent(a.id, 'advanced');
        await until(() => $('v2Voice')?.dataset.status === 'configured');
        $('v2VoiceTry').click();
        const chat = stem + '/console-ui/chat?session=' + encodeURIComponent('agent:' + a.slug + ':main') + '#token=' + encodeURIComponent(token);
        await until(() => frame.getAttribute('src') === chat);
        ok('Try reuses the same frame', $('consoleFrame') === frame);
        eq('and keeps its token without fetching another', calls('GET', /\/v1\/agents\/a1\/gateway$/).length, gateways);
        eq('the remembered URL follows the explicit view', consoleTabs.find(t => t.id === a.id).url, chat);
        await openGateway(a.id, a.slug, 'voice-settings');
        eq('cached Configure also navigates', frame.getAttribute('src'), settings);
        await openGateway(a.id, a.slug);
        eq('plain open preserves the cached place', frame.getAttribute('src'), settings);
        await openGateway(a.id, a.slug, '../other');
        eq('arbitrary view is refused', frame.getAttribute('src'), settings);
        ok('the page address never contains the credential', !location.href.includes('token='));
        closeConsole();
        window.__override[stem + '/console/access'] = { role: 'owner', console: 'identity' };
        await openGateway(a.id, 'different-agent', 'chat');
        const identityChat = stem + '/console-ui/chat?session=' + encodeURIComponent('agent:' + a.slug + ':main');
        eq('a new identity chat uses this agent and needs no token', $('consoleFrame').getAttribute('src'), identityChat);
        await openGateway(a.id, a.slug, 'voice-settings');
        eq('cached identity settings keep tokenless authentication', $('consoleFrame').getAttribute('src'), stem + '/console-ui/settings/talk');
        closeConsole();
        await openGateway(a.id, a.slug, 'voice-settings');
        eq('new identity settings route too', $('consoleFrame').getAttribute('src'), stem + '/console-ui/settings/talk');
        eq('opening either console view never requests the microphone', microphones, 0);
      } finally {
        v2Close(); if (consoleDlg.open) closeConsole(); consoleTabs = [];
        localStorage.removeItem('hb-console-tabs'); localStorage.removeItem('hb-console-last');
        if (media) Object.defineProperty(navigator, 'mediaDevices', media); else delete navigator.mediaDevices;
        for (const path of ['/voice', '/console/access', '/gateway', '/console/pending']) delete window.__override[stem + path];
      }
    },
    voiceReadsStayWithTheirView: async () => {
      const realFetch = window.fetch, pending = [];
      let holdConsole = false, consoleReply;
      const was = { person: pagePerson, away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, reloads: window.__reloads, wanted: pageReloadWanted };
      const answer = (entry, status, provider) => { const res = trackedAnswer(JSON.stringify({ status, provider }), { status: 200 }); entry.resolve(res); return res; };
      window.fetch = async (input, init = {}) => {
        const path = String(typeof input === 'string' ? input : input.url);
        if (/\/voice$/.test(path)) return new Promise(resolve => pending.push({ path, resolve }));
        if (holdConsole && /\/console\/access$/.test(path)) return new Promise(resolve => { consoleReply = resolve; });
        return realFetch(input, init);
      };
      try {
        openV2Agent('a1', 'advanced'); await until(() => pending.length === 1);
        openV2Agent('a2', 'advanced'); await until(() => pending.length === 2);
        answer(pending[1], 'configured', 'Second provider');
        await until(() => $('v2Voice')?.dataset.status === 'configured');
        const first = answer(pending[0], 'configured', 'First provider'); await first.handled();
        ok('an old agent cannot replace this one', $('v2Voice').dataset.agent === 'a2' && $('v2Voice').textContent.includes('Second provider') && !$('v2Voice').textContent.includes('First provider'));
        const older = v2LoadVoice('a2'), newer = v2LoadVoice('a2');
        await until(() => pending.length === 4);
        answer(pending[3], 'unconfigured'); await newer;
        answer(pending[2], 'configured', 'Outdated provider'); await older;
        eq('the latest recheck wins', $('v2Voice').dataset.status, 'unconfigured');
        const closed = v2LoadVoice('a2'); await until(() => pending.length === 5);
        const oldCard = $('v2Voice'); v2Close();
        openV2Agent('a2', 'advanced'); await until(() => pending.length === 6);
        answer(pending[5], 'unconfigured'); await until(() => $('v2Voice')?.dataset.status === 'unconfigured');
        answer(pending[4], 'configured', 'Closed provider'); await closed;
        ok('a closed card stays untouched after reopening the same agent', !oldCard.textContent.includes('Closed provider') && $('v2Voice').dataset.status === 'unconfigured');

        window.__override['/v1/agents/a2/console/access'] = { role: 'owner', console: 'identity' };
        window.__override['/v1/agents/a2/console/pending'] = { pending: 0 };
        await openGateway('a2', v2Find('a2').slug, 'chat');
        const ending = v2LoadVoice('a2'); await until(() => pending.length === 7);
        pageSessionEnded();
        ok('session end closes every console frame', !consoleDlg.open && [...$('consoleFrames').querySelectorAll('iframe')].every(f => f.getAttribute('src') === 'about:blank'));
        ok('session end removes owner voice controls', !$('v2VoiceTry') && $('v2Voice').textContent.includes('Sign in again'));
        answer(pending[6], 'configured', 'Signed out provider'); await ending;
        ok('the ended session cannot restore its result', !$('v2Voice').textContent.includes('Signed out provider'));
        // A console open can also still be waiting when the session ends. Its late access
        // result must not fetch the old owner's gateway credential or reopen the frame.
        pagePersonAway = false; pageSignedOut = false; holdConsole = true;
        const gatewayReads = calls('GET', /\/v1\/agents\/a2\/gateway$/).length;
        const opening = openGateway('a2', v2Find('a2').slug, 'voice-settings');
        await until(() => consoleReply);
        pageSessionEnded();
        consoleReply(new Response(JSON.stringify({ role: 'owner', console: 'token' }), { status: 200 }));
        await opening; holdConsole = false;
        ok('a late console response cannot reopen after logout', !consoleDlg.open && [...$('consoleFrames').querySelectorAll('iframe')].every(f => f.getAttribute('src') === 'about:blank'));
        eq('nor fetch the former session credential', calls('GET', /\/v1\/agents\/a2\/gateway$/).length, gatewayReads);
        pagePersonAway = false; pageSignedOut = false; pagePerson = 'voice-person-a';
        openV2Agent('a2', 'advanced'); await until(() => pending.length === 8);
        const previousCard = $('v2Voice');
        pagePersonIs('voice-person-b');
        const previous = answer(pending[7], 'configured', 'Previous account provider'); await previous.handled();
        ok('an account switch closes the sheet and drops its check', !v2AgentDlg.open && !previousCard.textContent.includes('Previous account provider'));
      } finally {
        window.fetch = realFetch; v2Close(); if (consoleDlg.open) closeConsole(); consoleTabs = [];
        for (const entry of pending) answer(entry, 'unavailable');
        delete window.__override['/v1/agents/a2/console/access']; delete window.__override['/v1/agents/a2/console/pending'];
        clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = was.wanted;
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__reloads = was.reloads;
      }
    },
    // Console tabs and the quick switcher (Chris, 2026-10-07): one frame per open agent, switching never reloads.
    consoleMathStandardDeviation: async () => {
      await withConsoleMath(async ({ add }) => {
        const population = '\\sigma=\\sqrt{\\frac{1}{N}\\sum_{i=1}^{N}(x_i-\\mu)^2}';
        const sample = 's=\\sqrt{\\frac{1}{n-1}\\sum_{i=1}^{n}(x_i-\\bar{x})^2}';
        const raw = '**Standard deviation**\n\n$$' + population + '$$\n\nFor a sample:\n\n\\[' + sample + '\\]\n\nKeep this explanation.';
        // Markdown consumes the escaped display brackets. The raw message attribute still
        // retains them, just as the real OpenClaw bubble does.
        const m = add({ raw, html: '<p><strong>Standard deviation</strong></p><p>$$' + population + '$$</p><p>For a sample:</p><p>[' + sample + ']</p><p>Keep this explanation.</p>' });
        const heading = m.body.querySelector('strong'), explanation = m.body.lastElementChild;
        await until(() => m.body.querySelectorAll('math').length === 2);
        eq('both formulas retain their original TeX for accessibility', [...m.body.querySelectorAll('annotation[encoding="application/x-tex"]')].map(n => n.textContent), [population, sample]);
        eq('both have real fractions', m.body.querySelectorAll('math mfrac').length, 2);
        eq('both have real square roots', m.body.querySelectorAll('math msqrt').length, 2);
        eq('both have summation operators', [...m.body.querySelectorAll('math mo')].filter(n => n.textContent === '∑').length, 2);
        eq('both are display equations', m.body.querySelectorAll('math[display="block"]').length, 2);
        eq('raw source remains available to upstream Copy', m.bubble.dataset.messageText, raw);
        ok('markdown headings outside equations keep their nodes', m.body.querySelector('strong') === heading);
        ok('explanation outside equations keeps its node', m.body.lastElementChild === explanation);
        m.action.click(); eq('the existing message action remains wired', m.clicks(), 1);
        ok('the message action keeps its node', m.bubble.querySelector('.chat-copy-btn') === m.action);
      });
    },
    consoleMathMixedMarkdownAndStreaming: async () => {
      await withConsoleMath(async ({ add, d }) => {
        const raw = 'Inline $x^2$ and \\(y^2\\).\n\n**Result:** $$\\frac{1}{2}$$';
        const m = add({ raw, streaming: true, html: '<p>Inline $x^2$ and (y^2).</p><p><strong>Result:</strong> $$\\frac{1}{2}$$</p>' });
        const label = m.body.querySelector('strong');
        await sleep(150);
        eq('an active stream is not rewritten', m.body.querySelectorAll('math').length, 0);
        m.bubble.classList.remove('streaming');
        await until(() => m.body.querySelectorAll('math').length === 3);
        eq('only the display delimiter creates a block', m.body.querySelectorAll('math[display="block"]').length, 1);
        ok('mixed markdown keeps its original strong node', m.body.querySelector('strong') === label);
        // A retained bubble is reused by the upstream renderer for a changed message.
        m.bubble.dataset.messageText = 'Updated $z^3$.';
        m.body.replaceChildren(Object.assign(d.createElement('p'), { textContent: 'Updated $z^3$.' }));
        await until(() => m.body.querySelector('annotation')?.textContent === 'z^3');
        eq('replacement content has no stale equations', m.body.querySelectorAll('math').length, 1);
        m.group.hidden = true;
        m.bubble.dataset.messageText = 'Reopened $q_2$.';
        m.body.firstElementChild.textContent = 'Reopened $q_2$.';
        await sleep(150);
        m.group.hidden = false;
        await until(() => m.body.querySelector('annotation')?.textContent === 'q_2');
        // Unrelated mutations and a detached/reinserted retained pane must not render math twice.
        m.group.dataset.fixtureRevision = '2';
        const owner = m.group.parentNode; m.group.remove(); owner.appendChild(m.group);
        await sleep(150);
        eq('revealing and reattaching a retained message do not duplicate math', m.body.querySelectorAll('math').length, 1);
        ok('the original message action survives upstream content changes', m.bubble.querySelector('.chat-copy-btn') === m.action);
        m.action.click(); eq('the original action still works after updates', m.clicks(), 1);
      });
    },
    consoleMathRetainedNodesAndDetachedEdits: async () => {
      await withConsoleMath(async ({ add, d, pane }) => {
        const m = add({ raw: '$x+1$' });
        await until(() => m.body.querySelector('math'));
        const rendered = m.body.querySelector('.hb-math'), math = m.body.querySelector('math');
        m.bubble.classList.add('selected');
        m.group.classList.add('chat-group--latest-assistant');
        m.action.classList.add('copied'); m.action.disabled = true;
        const sibling = d.createElement('p'); sibling.textContent = 'Unrelated activity'; pane.appendChild(sibling);
        await sleep(150);
        ok('unrelated bubble, group, action and sibling changes retain the math wrapper', m.body.querySelector('.hb-math') === rendered);
        ok('unrelated changes retain the exact MathML node', m.body.querySelector('math') === math);
        const settledMarkup = m.body.innerHTML;
        m.bubble.classList.add('streaming');
        await sleep(150);
        eq('resuming a stream leaves its existing subtree untouched', m.body.innerHTML, settledMarkup);
        ok('resuming a stream preserves existing equation ownership', m.body.querySelector('.hb-math') === rendered && m.body.querySelector('math') === math);
        m.bubble.dataset.messageText = '$z+2$';
        await sleep(150);
        eq('a raw-source update during streaming does not restore old fragments', m.body.innerHTML, settledMarkup);
        m.body.replaceChildren(Object.assign(d.createElement('p'), { textContent: '$z+2$' }));
        await sleep(150);
        eq('new streaming content stays under upstream ownership', m.body.querySelectorAll('math').length, 0);
        m.bubble.classList.remove('streaming');
        await until(() => m.body.querySelector('annotation')?.textContent === 'z+2');
        eq('the new settled source renders once', m.body.querySelectorAll('math').length, 1);
        const textRoot = m.body, owner = m.group.parentNode;
        // A retained pane can change while detached, outside MutationObserver coverage.
        // The same raw attribute and root element must not make that replacement look cached.
        m.group.remove();
        const replacement = Object.assign(d.createElement('p'), { textContent: '$z+2$' });
        textRoot.replaceChildren(replacement);
        owner.appendChild(m.group);
        await until(() => replacement.querySelector('math'));
        ok('detached edits keep the upstream text root', m.bubble.querySelector('.chat-text') === textRoot);
        eq('a reattached replacement subtree is enhanced again', textRoot.querySelectorAll('math').length, 1);
        eq('detached edits preserve the authoritative raw source', m.bubble.dataset.messageText, '$z+2$');
      });
    },
    consoleMathCurrencyCodeAndRoles: async () => {
      await withConsoleMath(async ({ add, d }) => {
        const raw = 'Prices are $5 and $10; save $12.50. An escaped dollar: \\$20.\n\nInline code: \u0060$x^2$\u0060.\n\n\u0060\u0060\u0060tex\n$$\\frac{1}{2}$$\n\u0060\u0060\u0060\n\n[Keep $a+b$](https://example.invalid/notes).\n\nActual math: $x+1$.';
        const html = '<p>Prices are $5 and $10; save $12.50. An escaped dollar: $20.</p><p>Inline code: <code>$x^2$</code>.</p><pre><code>$$\\frac{1}{2}$$\n</code></pre><p><a href="https://example.invalid/notes">Keep $a+b$</a>.</p><p>Actual math: $x+1$.</p>';
        const m = add({ raw, html }), price = m.body.firstElementChild, code = m.body.querySelector('code'), pre = m.body.querySelector('pre'), link = m.body.querySelector('a');
        const user = add({ role: 'user', raw: '$u^2$', html: '<p>$u^2$</p>' });
        const tool = add({ role: 'tool', raw: '$t^2$', html: '<p>$t^2$</p>' });
        const unrelated = d.createElement('div'); unrelated.className = 'chat-text'; unrelated.textContent = '$o^2$'; d.body.appendChild(unrelated);
        await until(() => m.body.querySelector('math'));
        eq('only the ordinary assistant formula is rendered', [...m.body.querySelectorAll('annotation')].map(n => n.textContent), ['x+1']);
        eq('prices and escaped dollars stay plain', price.textContent, 'Prices are $5 and $10; save $12.50. An escaped dollar: $20.');
        ok('the price paragraph retains its node', m.body.firstElementChild === price);
        ok('inline code and fenced code retain their nodes', m.body.querySelector('code') === code && m.body.querySelector('pre') === pre);
        ok('code is never rendered', !code.querySelector('math') && !pre.querySelector('math'));
        ok('links retain their node and label', m.body.querySelector('a') === link && link.textContent === 'Keep $a+b$' && !link.querySelector('math'));
        eq('user formulas stay under user ownership', user.body.textContent, '$u^2$');
        eq('tool results stay under tool ownership', tool.body.textContent, '$t^2$');
        eq('unrelated page text is not processed', unrelated.textContent, '$o^2$');
        ok('no renderer nodes were inserted into user or tool messages', !user.body.querySelector('math') && !tool.body.querySelector('math'));
      });
    },
    consoleMathRawTexAndLitOwnership: async () => {
      await withConsoleMath(async ({ add, d }) => {
        const subscripts = add({ raw: '$$x _1 + y_ 2$$', html: '<p>$$x <em>1 + y</em> 2$$</p>' });
        const spacing = add({ raw: '~~Before~~ $$a~~b~~c$$ ~~After~~', html: '<p><s>Before</s> $$a<s>b</s>c$$ <s>After</s></p>' });
        const quoted = add({ raw: '> $$\n> x_i > 0\n> $$', html: '<blockquote><p>$$\nx_i &gt; 0\n$$</p></blockquote>' });
        const alignedTex = '\n\\begin{aligned}\n    x &= 1 \\\\\n    y &= 2\n\\end{aligned}\n';
        const aligned = add({ raw: '$$' + alignedTex + '$$', html: '<p>$$<br>\\begin{aligned}<br>    x &amp;= 1 \\<br>    y &amp;= 2<br>\\end{aligned}<br>$$</p>' });
        const matrixTex = '\\begin{pmatrix}1 & 2 \\\\ 3 & 4\\end{pmatrix}';
        const matrix = add({ raw: '$$' + matrixTex + '$$', html: '<p>$$\\begin{pmatrix}1 &amp; 2 \\ 3 &amp; 4\\end{pmatrix}$$</p>' });
        const retained = add({ raw: '$x+1$', html: '<p>$x<!--?lit$fixture$-->+1$</p>' });
        const paragraph = retained.body.firstElementChild, marker = paragraph.childNodes[1], before = paragraph.innerHTML;
        await until(() => subscripts.body.querySelector('math') && matrix.body.querySelector('math') && spacing.body.querySelector('math'));
        eq('Markdown strikethrough does not erase TeX spacing', spacing.body.querySelector('annotation').textContent, 'a~~b~~c');
        eq('surrounding strikethrough is preserved', [...spacing.body.querySelectorAll('s')].map(n => n.textContent), ['Before', 'After']);
        await until(() => quoted.body.querySelector('math'));
        eq('quoted formulas omit only Markdown container markers', quoted.body.querySelector('annotation').textContent, '\nx_i > 0\n');
        ok('the surrounding quote stays intact', !!quoted.body.querySelector('blockquote math'));
        await until(() => aligned.body.querySelector('math'));
        eq('paragraph indentation is preserved as TeX, not mistaken for a code block', aligned.body.querySelector('annotation').textContent, alignedTex);
        eq('Markdown emphasis does not erase TeX subscripts', subscripts.body.querySelector('annotation').textContent, 'x _1 + y_ 2');
        eq('both original subscripts become MathML', subscripts.body.querySelectorAll('math msub').length, 2);
        eq('matrix keeps the original double backslash row separator', matrix.body.querySelector('annotation').textContent, matrixTex);
        eq('matrix has two rendered rows', matrix.body.querySelectorAll('math mtable mtr').length, 2);
        eq('a formula crossing a Lit ownership marker is left readable', paragraph.innerHTML, before);
        ok('the original Lit marker is never removed or recreated', paragraph.childNodes[1] === marker && marker.nodeType === d.COMMENT_NODE);
        ok('the adapter does not cross the retained marker', !retained.body.querySelector('math'));
        // A newly finalized subtree without that marker can be enhanced normally.
        retained.body.replaceChildren(Object.assign(d.createElement('p'), { textContent: '$x+1$' }));
        await until(() => retained.body.querySelector('math'));
        eq('a later safe subtree renders once', retained.body.querySelectorAll('math').length, 1);
      });
    },
    consoleMathUntrustedAndMalformedTex: async () => {
      await withConsoleMath(async ({ add, frame }) => {
        const raw = '$\\href{javascript:window.__unsafeMath=1}{click}$\n\n$\\htmlClass{math-injected}{x}$\n\n$\\includegraphics{https://example.invalid/image.png}$\n\nInvalid: $\\frac{1}{$\n\nUnfinished: $$x+1\n\nValid: $v^2$.';
        const m = add({ raw });
        await until(() => [...m.body.querySelectorAll('annotation')].some(n => n.textContent === 'v^2'));
        ok('untrusted TeX cannot create a link or fetch an image', !m.body.querySelector('a, img, iframe, script'));
        ok('untrusted TeX cannot create arbitrary HTML classes', !m.body.querySelector('.math-injected'));
        eq('untrusted commands do not execute JavaScript', frame.contentWindow.__unsafeMath, undefined);
        ok('malformed TeX stays readable', m.body.textContent.includes('\\frac{1}{'));
        ok('an unfinished formula stays readable', m.body.textContent.includes('$$x+1'));
        eq('the raw source stays intact even on parse failures', m.bubble.dataset.messageText, raw);
      });
    },
    consoleApprovalStaysWithItsOpening: async () => {
      const realFetch = window.fetch;
      let answer, scanning = false, pendingAnswer;
      window.fetch = (input, init = {}) => {
        const path = String(input);
        if (/\/a1\/console\/approve$/.test(path)) return new Promise(resolve => { answer = resolve; });
        if (scanning && /\/a1\/console\/pending$/.test(path)) return new Promise(resolve => { pendingAnswer = resolve; });
        return realFetch(input, init);
      };
      for (const id of ['a1', 'a2']) {
        window.__override['/v1/agents/' + id + '/console/access'] = { role: 'owner', console: 'identity' };
        window.__override['/v1/agents/' + id + '/console/pending'] = { pending: 0 };
      }
      try {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        await openGateway('a1', v2Find('a1').slug);
        const approving = approveConsoleBrowser($('consoleApproveBtn')); await until(() => answer);
        await openGateway('a2', v2Find('a2').slug);
        const frame = $('consoleFrame'), url = frame.getAttribute('src');
        answer(new Response(JSON.stringify({ approved: true }))); await approving;
        eq('a previous agent approval cannot blank the current voice/chat frame', frame.getAttribute('src'), url);
        await sleep(70);
        eq('its delayed reload cannot navigate the current frame either', frame.getAttribute('src'), url);
        scanning = true; answer = null;
        await openGateway('a1', v2Find('a1').slug);
        const checking = autoApproveConsole('a1'); await until(() => pendingAnswer);
        await openGateway('a2', v2Find('a2').slug);
        pendingAnswer(new Response(JSON.stringify({ pending: 1 }))); await checking;
        ok('a late pending read cannot submit approval after leaving its console', !answer);
      } finally {
        scanning = false; if (answer) answer(new Response(JSON.stringify({ approved: false })));
        window.fetch = realFetch; if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        for (const id of ['a1', 'a2']) for (const path of ['/console/access', '/console/pending']) delete window.__override['/v1/agents/' + id + path];
      }
    },
    consoleApprovalWatchEndsOnTheButton: async () => {
      // HB-1135: the approval watch over with nothing approved, for a browser not approved here before, leaves the
      // Approve button only while OpenClaw's pairing screen shows: a slow first pairing gets it (the screen coming
      // after the watch), a console that asks for no pairing (behind a trusted proxy) does not. Each page here is put
      // in the frame as srcdoc, which this page may read, as it may the real console; the check's own /v1 frame is an
      // error page it may not read, and gets the button.
      const slug = v2Find('a1').slug, OK = 'hb-console-ok:a1';
      const had = (() => { try { return localStorage.getItem(OK); } catch { return null; } })();
      const reads = () => calls('GET', /\/v1\/agents\/a1\/console\/pending$/).length;
      const btn = () => !$('consoleApproveBtn').hidden;
      const CHAT = '<main><h1>Chat</h1><p>Made-up conversation: nothing to approve here.</p></main>';
      // In another language, in a shadow root: what is read is the command every language's screen names.
      const PAIRING = '<div id="app"></div><script>document.getElementById("app").attachShadow({ mode: "open" }).innerHTML ='
        + ' "<h2>Gerätekopplung erforderlich</h2><p>Führe openclaw devices list auf dem Gateway-Host aus.</p>";<\/script>';
      const page = (html) => { $('consoleFrame').srcdoc = html; };
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 0 };
      const open = async (known) => {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        if (known) localStorage.setItem(OK, '1'); else localStorage.removeItem(OK);
        const before = reads();
        await openGateway('a1', slug);
        ok('opened, the button hidden', consoleDlg.open && !btn());
        return () => reads() - before >= 40;
      };
      try {
        // A console that asks for no pairing: its chat shows, nothing asked, and no button, then or a minute on.
        let over = await open(false);
        page(CHAT);
        await until(over, 120000);
        await sleep(62000);
        ok('no pairing asked, the chat shown: no button', !btn() && $('consoleCover').hidden);
        // A slow first load: the pairing screen comes after the watch, and the button with it.
        over = await open(false);
        page('<p></p>');
        await until(over, 120000);
        await sleep(5000);
        ok('nothing shown yet: no button', !btn());
        page(PAIRING);
        await until(btn, 10000);
        ok('the pairing screen came: the button', btn() && $('consoleCover').hidden);
        // A frame this page may not read (the check's own): the button, as before.
        over = await open(false);
        await until(over, 120000);
        await until(btn, 10000);
        ok('a frame not read: the button', btn());
        // The pending read fails: the button with the pairing screen, none with the chat.
        window.__answer = { 'GET /v1/agents/a1/console/pending': [{ status: 502, body: { error: 'Bad gateway, for the test.' } }] };
        await open(false);
        page(PAIRING);
        await until(btn, 20000);
        ok('the read failed, the pairing screen: the button, the console uncovered', $('consoleCover').hidden);
        window.__answer = { 'GET /v1/agents/a1/console/pending': [{ status: 502, body: { error: 'Bad gateway, for the test.' } }] };
        await open(true);
        page(CHAT);
        await sleep(64000);
        ok('the read failed, the chat shown: no button', !btn() && $('consoleCover').hidden);
        window.__answer = {};
        // Approved here before: no request is the usual case, and no button.
        over = await open(true);
        await until(over, 120000);
        await sleep(400);
        ok('known here: no button', !btn());
      } finally {
        window.__answer = {};
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        try { if (had === null) localStorage.removeItem(OK); else localStorage.setItem(OK, had); } catch {}
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleApprovalRemembersOnlyWhatItSaw: async () => {
      // HB-1278: a browser not approved here before is remembered as approved only once a request from it was approved,
      // or its console said it connected (OpenClaw's app's gateway snapshot). No request alone was a slow first load too:
      // remembered then, a later open had no cover, and no button when its pairing screen came. Pages as srcdoc, as in HB-1135's.
      const slug = v2Find('a1').slug, OK = 'hb-console-ok:a1';
      const had = (() => { try { return localStorage.getItem(OK); } catch { return null; } })();
      const reads = () => calls('GET', /\/v1\/agents\/a1\/console\/pending$/).length;
      const btn = () => !$('consoleApproveBtn').hidden;
      const remembered = () => localStorage.getItem(OK) === '1';
      const PAIRING = '<main><h2>Pairing required</h2><p>Run openclaw devices approve on the gateway host.</p></main>';
      // OpenClaw's app, as the console page holds it, saying where its gateway connection is.
      const app = (phase) => '<openclaw-app></openclaw-app><script>document.querySelector("openclaw-app").context = { gateway: { snapshot: { phase: '
        + JSON.stringify(phase) + ' } } };<\/script>';
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 0 };
      const open = async (html) => {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        localStorage.removeItem(OK);
        const before = reads();
        await openGateway('a1', slug);
        $('consoleFrame').srcdoc = html;
        return () => reads() - before >= 40;
      };
      try {
        // A slow first load: nothing asked in the watch, nothing connected. Not remembered; its pairing screen, later, brings the button.
        let over = await open('<p></p>');
        await until(over, 120000);
        await sleep(400);
        ok('nothing asked, nothing connected: not remembered', !remembered());
        $('consoleFrame').srcdoc = PAIRING;
        await until(btn, 10000);
        ok('its pairing screen came: the button, and still not remembered', btn() && !remembered());
        // Still connecting all the watch: not remembered either.
        over = await open(app('connecting'));
        await until(over, 120000);
        await sleep(400);
        ok('connecting: not remembered', !remembered());
        // Connected with nothing asked (approved before, its note here gone; or behind a trusted proxy): remembered, no button.
        // A page load is real work, through which virtual time can run on (webChatConsole), so the watch could end before
        // the page had loaded: its first look waits until the page says it connected, and what is waited on is the remembering.
        // The hold is a page load's, so it gets webChatConsole's bound for one (virtual time can jump minutes through it),
        // and a page that never says it connected fails as that, not as "timed out waiting for remembered" (review).
        const realFetch = window.fetch;
        let hold = true, said; // said: undefined while held, then whether the page said it connected
        window.fetch = async (input, init) => {
          if (hold && /\/v1\/agents\/a1\/console\/pending$/.test(String(input))) {
            hold = false;
            said = await until(() => consoleConnected($('consoleFrame')), 120000).then(() => true, () => false);
          }
          return realFetch(input, init);
        };
        try {
          over = await open(app('connected'));
          await until(() => said !== undefined, 130000).catch(() => { throw new Error('connected: the watch never asked whether anything was pending'); });
          ok('connected: the console page said it connected within a page load', said);
          await until(remembered, 20000);
          ok('connected: remembered', remembered());
          await until(over, 120000);
          await sleep(400);
          ok('connected: no button', !btn());
        } finally { window.fetch = realFetch; }
        // A request from it, approved: remembered, as before.
        window.__answer = { 'GET /v1/agents/a1/console/pending': [{ body: { pending: 1 } }], 'POST /v1/agents/a1/console/approve': [{ body: { approved: 1 } }] };
        await open(app('connecting'));
        await until(remembered, 20000);
        ok('a request approved: remembered', remembered());
      } finally {
        window.__answer = {};
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        try { if (had === null) localStorage.removeItem(OK); else localStorage.setItem(OK, had); } catch {}
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleApprovalFailedKeepsTheButton: async () => {
      // HB-1134: a request found that OpenClaw would not approve. The server says so (502), or an older one answered
      // 200 with nothing approved: either way this browser is not taken for approved, the console is not reloaded, and
      // the Approve button stays; pressed, it says why and stays.
      const slug = v2Find('a1').slug, OK = 'hb-console-ok:a1';
      const had = (() => { try { return localStorage.getItem(OK); } catch { return null; } })();
      const btn = () => !$('consoleApproveBtn').hidden;
      const approves = () => calls('POST', /\/v1\/agents\/a1\/console\/approve$/).length;
      const said = 'OpenClaw did not approve this browser. Try again in a moment; if it keeps failing, rebuild the agent (its timeline has what OpenClaw said).';
      // A reload sets the frame's address to about:blank and back within 50 ms, so the address read after is the same:
      // each time it is set is counted instead (HB-1134 review).
      const watching = [];
      const srcSets = (frame) => { let n = 0; const mo = new MutationObserver((recs) => { n += recs.length; }); mo.observe(frame, { attributes: true, attributeFilter: ['src'] }); watching.push(mo); return () => n; };
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 1 };
      try {
        for (const [what, answer] of [['a 502', { status: 502, body: { error: said } }], ['200 with nothing approved', { body: { approved: 0 } }]]) {
          window.__answer = { 'POST /v1/agents/a1/console/approve': [answer] };
          if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
          localStorage.removeItem(OK);
          const before = approves();
          await openGateway('a1', slug);
          const reloads = srcSets($('consoleFrame'));
          await until(btn, 20000);
          eq(what + ': asked once', approves() - before, 1);
          ok(what + ': this browser is not taken for approved', localStorage.getItem(OK) === null);
          ok(what + ': the console uncovered', $('consoleCover').hidden);
          await sleep(200);
          eq(what + ': the console not reloaded', reloads(), 0);
          ok(what + ': the button stays', btn());
        }
        window.__answer = { 'POST /v1/agents/a1/console/approve': [{ status: 502, body: { error: said } }, { body: { approved: 0 } }] };
        await approveConsoleBrowser($('consoleApproveBtn'));
        ok('pressed, a 502: its reason said', $('toastBox').textContent.includes('OpenClaw did not approve this browser'));
        ok('pressed, a 502: the button stays', btn());
        await approveConsoleBrowser($('consoleApproveBtn'));
        ok('pressed, nothing approved: said so, not "Nothing to approve"', $('toastBox').textContent.includes('This browser was not approved') && !$('toastBox').textContent.includes('Nothing to approve'));
        ok('pressed, nothing approved: the button stays', btn());
      } finally {
        for (const mo of watching) mo.disconnect();
        window.__answer = {};
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        try { if (had === null) localStorage.removeItem(OK); else localStorage.setItem(OK, had); } catch {}
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleApprovalNotSureWatchesThePairingScreen: async () => {
      // HB-1134 review: an approval that may not have been this browser's is not taken for one. Some requests refused
      // ({approved: 1, failed: 1}), or another approval (another tab's) took this browser's request first, so the
      // approval came back with nothing approved and nothing is waiting now: the console is loaded again and OpenClaw's
      // pairing screen looked for, which brings the button back; the chat showing brings none. Pressed, the same, and
      // a 409 "Nothing is waiting" just after another approval is no failure to show. Pages as srcdoc, as in HB-1135's.
      const slug = v2Find('a1').slug, OK = 'hb-console-ok:a1';
      const had = (() => { try { return localStorage.getItem(OK); } catch { return null; } })();
      const btn = () => !$('consoleApproveBtn').hidden;
      const approves = () => calls('POST', /\/v1\/agents\/a1\/console\/approve$/).length;
      const CHAT = '<main><h1>Chat</h1><p>Made-up conversation: nothing to approve here.</p></main>';
      const PAIRING = '<main><h2>Pairing required</h2><p>Run openclaw devices approve on the gateway host.</p></main>';
      const said = 'OpenClaw did not approve this browser. Try again in a moment; if it keeps failing, rebuild the agent (its timeline has what OpenClaw said).';
      const watching = [];
      const srcSets = (frame) => { let n = 0; const mo = new MutationObserver((recs) => { n += recs.length; }); mo.observe(frame, { attributes: true, attributeFilter: ['src'] }); watching.push(mo); return () => n; };
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      /** Opened for a browser not approved here before, showing the page html; pending: first for the first read, then after. */
      const open = async (html, first, then, approve) => {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        localStorage.removeItem(OK);
        window.__override['/v1/agents/a1/console/pending'] = { pending: then };
        window.__answer = { 'GET /v1/agents/a1/console/pending': [{ body: { pending: first } }], 'POST /v1/agents/a1/console/approve': approve };
        const before = approves();
        await openGateway('a1', slug);
        $('consoleFrame').srcdoc = html;
        const reloads = srcSets($('consoleFrame'));
        await until(() => approves() - before >= 1, 20000);
        return reloads;
      };
      try {
        // Two requests, this browser's the one refused: loaded again, its pairing screen brings the button back.
        let reloads = await open(PAIRING, 2, 2, [{ body: { approved: 1, failed: 1 } }]);
        await until(btn, 20000);
        ok('some refused, the pairing screen: the console reloaded', reloads() >= 2);
        ok('some refused: this browser is not remembered as approved', localStorage.getItem(OK) === null);
        ok('some refused: the console uncovered', $('consoleCover').hidden);
        // This browser's the one approved: the chat shows, and no button.
        // (The watch looks within 1.5 s of the reload, then each second: a chat 5 s on brought no button.)
        reloads = await open(CHAT, 2, 0, [{ body: { approved: 1, failed: 1 } }]);
        await sleep(5000);
        ok('some refused, the chat: reloaded, no button', reloads() >= 2 && !btn() && $('consoleCover').hidden);
        // Another approval took it first: a 502, and nothing waiting after. No button with the chat, one with the screen.
        reloads = await open(CHAT, 1, 0, [{ status: 502, body: { error: said } }]);
        await sleep(5000);
        ok('taken meanwhile, the chat: reloaded, no button', reloads() >= 2 && !btn() && $('consoleCover').hidden);
        reloads = await open(PAIRING, 1, 0, [{ status: 502, body: { error: said } }]);
        await until(btn, 20000);
        ok('taken meanwhile, the pairing screen: reloaded, the button', reloads() >= 2);
        // Pressed: the auto approval failed first (the button), then the press approves some and refuses some.
        reloads = await open(PAIRING, 1, 1, [{ status: 502, body: { error: said } }, { body: { approved: 1, failed: 1 } }]);
        await until(btn, 20000);
        eq('the auto approval failed: no reload', reloads(), 0);
        await approveConsoleBrowser($('consoleApproveBtn'));
        ok('pressed, some refused: not said to be approved, asked to press again if it still asks', $('toastBox').textContent.includes('Approved one of the 2 browsers waiting — if this one still asks, press Approve again.'));
        ok('pressed, some refused, the pairing screen: reloaded, and the button back', reloads() >= 2 && btn());
        // Pressed just after another approval took it: 409 "Nothing is waiting", and nothing waiting. No failure said.
        reloads = await open(CHAT, 1, 1, [{ status: 502, body: { error: said } }, { status: 409, body: { error: 'Nothing is waiting for approval. Open the console first — it asks once per browser.' } }]);
        await until(btn, 20000);
        window.__override['/v1/agents/a1/console/pending'] = { pending: 0 };
        $('toastBox').textContent = '';
        void approveConsoleBrowser($('consoleApproveBtn')); // its watch goes on for a minute; the console's closing ends it
        await sleep(5000);
        ok('pressed, taken meanwhile: "Nothing is waiting" not said', !$('toastBox').textContent.includes('Nothing is waiting'));
        ok('pressed, taken meanwhile, the chat: reloaded, no button', reloads() >= 2 && !btn());
      } finally {
        for (const mo of watching) mo.disconnect();
        window.__answer = {};
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        try { if (had === null) localStorage.removeItem(OK); else localStorage.setItem(OK, had); } catch {}
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleApprovalUnreadIsAFailure: async () => {
      // HB-1134 review: after an approval that approved nothing, only a definite "nothing waiting" (pending: 0) is
      // taken for another approval having taken the request. A read that failed (the server's 502: it could read
      // neither OpenClaw's store nor its CLI, a runtime or runner failing) or an answer with no count is the failure
      // it was: the button and the reason, no reload.
      const slug = v2Find('a1').slug, OK = 'hb-console-ok:a1';
      const had = (() => { try { return localStorage.getItem(OK); } catch { return null; } })();
      const btn = () => !$('consoleApproveBtn').hidden;
      const approves = () => calls('POST', /\/v1\/agents\/a1\/console\/approve$/).length;
      const CHAT = '<main><h1>Chat</h1><p>Made-up conversation: nothing to approve here.</p></main>';
      const said = 'OpenClaw did not approve this browser. Try again in a moment; if it keeps failing, rebuild the agent (its timeline has what OpenClaw said).';
      const unread = 'Could not read which browsers are waiting for approval: OpenClaw did not answer. Try again in a moment; if it keeps failing, rebuild the agent.';
      const watching = [];
      const srcSets = (frame) => { let n = 0; const mo = new MutationObserver((recs) => { n += recs.length; }); mo.observe(frame, { attributes: true, attributeFilter: ['src'] }); watching.push(mo); return () => n; };
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 1 };
      try {
        for (const [what, after] of [['a read that failed', { status: 502, body: { error: unread } }], ['an answer with no count', { body: { pending: null } }]]) {
          if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
          localStorage.removeItem(OK);
          window.__answer = { 'GET /v1/agents/a1/console/pending': [{ body: { pending: 1 } }, after], 'POST /v1/agents/a1/console/approve': [{ status: 502, body: { error: said } }] };
          const before = approves();
          await openGateway('a1', slug);
          $('consoleFrame').srcdoc = CHAT; // the chat: only the failure, not the watch after a reload, brings the button
          const reloads = srcSets($('consoleFrame'));
          await until(btn, 20000);
          eq(what + ': asked once', approves() - before, 1);
          await sleep(200);
          eq(what + ': not reloaded', reloads(), 0);
          ok(what + ': not remembered', localStorage.getItem(OK) === null);
        }
        // Pressed: the approval could not read the requests, nor could the read after. Its reason, and the button stays.
        window.__answer = { 'POST /v1/agents/a1/console/approve': [{ status: 502, body: { error: unread } }], 'GET /v1/agents/a1/console/pending': [{ status: 502, body: { error: unread } }] };
        const reloads = srcSets($('consoleFrame'));
        $('toastBox').textContent = '';
        await approveConsoleBrowser($('consoleApproveBtn'));
        ok('pressed, unread: its reason said', $('toastBox').textContent.includes('Could not read which browsers are waiting'));
        ok('pressed, unread: the button stays, no reload', btn() && reloads() === 0);
      } finally {
        for (const mo of watching) mo.disconnect();
        window.__answer = {};
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        $('consoleFrame')?.removeAttribute('srcdoc');
        try { if (had === null) localStorage.removeItem(OK); else localStorage.setItem(OK, had); } catch {}
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
      }
    },
    consoleEscapeWhileOpening: async () => {
      const realFetch = window.fetch;
      let answer;
      window.fetch = (input, init) => /\/a1\/console\/access$/.test(String(input))
        ? new Promise(resolve => { answer = resolve; }) : realFetch(input, init);
      try {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        const opening = openGateway('a1', v2Find('a1').slug); await until(() => answer);
        consoleDlg.close(); consoleDlg.dispatchEvent(new Event('close'));
        answer(new Response(JSON.stringify({ role: 'owner', console: 'identity' }))); await opening;
        ok('Escape while opening cannot be undone by a late access response', !consoleDlg.open);
        ok('the canceled opening leaves no live frame', !consoleTabs.some(t => t.frame));
      } finally { window.fetch = realFetch; if (consoleDlg.open) closeConsole(); consoleUnloadAll(); consoleTabs = []; localStorage.removeItem('hb-console-tabs'); }
    },
    consoleVoiceStopsOnSwitch: async () => {
      const a = v2Find('a1'), b = v2Find('a2');
      const blank = async (frame) => {
        // The runner is a file URL; its failed /v1 iframe is an opaque error
        // document. Install a same-origin stand-in for the proxied runtime.
        const tab = consoleTabs.find(t => t.frame === frame), fresh = document.createElement('iframe');
        fresh.id = 'consoleFrame'; fresh.title = 'Synthetic agent console';
        const loaded = new Promise(resolve => fresh.addEventListener('load', resolve, { once: true }));
        fresh.srcdoc = '<!doctype html><body>Made-up console</body>';
        frame.replaceWith(fresh); tab.frame = fresh; await loaded;
        return fresh;
      };
      for (const agent of [a, b]) {
        window.__override['/v1/agents/' + agent.id + '/console/access'] = { role: 'owner', console: 'identity' };
        window.__override['/v1/agents/' + agent.id + '/console/pending'] = { pending: 0 };
      }
      try {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        await openGateway(a.id, a.slug);
        let frame = await blank($('consoleFrame'));
        let stopped = 0, beforeHidden = false;
        frame.contentWindow.__hatchabotStopTalk = () => { stopped++; beforeHidden = !frame.hidden; return { active: true, stopped: true, done: Promise.resolve(true) }; };
        await openGateway(b.id, b.slug);
        eq('a voice call retires once before its frame is hidden', [stopped, beforeHidden], [1, true]);
        ok('successful voice retirement preserves the cached conversation', frame.isConnected && frame.hidden && consoleTabs.find(t => t.id === a.id).frame === frame);
        await openGateway(a.id, a.slug);
        frame.contentWindow.__hatchabotStopTalk = () => ({ active: false, stopped: true, done: Promise.resolve(true) });
        await openGateway(b.id, b.slug);
        ok('an idle conversation stays cached', frame.isConnected && frame.hidden);
        await openGateway(a.id, a.slug);
        delete frame.contentWindow.__hatchabotStopTalk;
        const pane = frame.contentDocument.createElement('openclaw-chat-pane'); pane.state = { realtimeTalkActive: true }; frame.contentDocument.body.append(pane);
        await openGateway(b.id, b.slug);
        ok('an older document with an active call but no stop hook is unloaded', !frame.isConnected && !consoleTabs.find(t => t.id === a.id).frame);
        await openGateway(a.id, a.slug); frame = await blank($('consoleFrame'));
        frame.contentWindow.__hatchabotStopTalk = () => ({ active: true, stopped: true, done: Promise.reject(new Error('Synthetic stop failure')) });
        await openGateway(b.id, b.slug); await sleep(0);
        ok('asynchronous retirement failure unloads only its own voice frame', !frame.isConnected && consoleTabs.find(t => t.id === b.id).frame === $('consoleFrame'));
      } finally {
        if (consoleDlg.open) closeConsole(); consoleTabs = []; localStorage.removeItem('hb-console-tabs');
        for (const agent of [a, b]) for (const path of ['/console/access', '/console/pending']) delete window.__override['/v1/agents/' + agent.id + path];
      }
    },
    consoleSavedTabsAreValidated: async () => {
      const a = v2Find('a1');
      const prior = localStorage.getItem('hb-console-tabs');
      try {
        for (const raw of ['null', '{}', 'true', '"a1"', '["a1","a1",null,{},"missing"]']) {
          if (consoleDlg.open) closeConsole();
          consoleUnloadAll(); consoleTabs = [];
          localStorage.setItem('hb-console-tabs', raw);
          await openGateway(a.id, a.slug);
          ok('console opens with malformed remembered tabs: ' + raw, consoleDlg.open);
          eq('only one valid tab is restored: ' + raw, consoleTabs.map(t => t.id), [a.id]);
          eq('the remembered list is repaired', JSON.parse(localStorage.getItem('hb-console-tabs')), [a.id]);
          closeConsole(); consoleTabs = [];
          localStorage.setItem('hb-console-tabs', raw);
          await openConsoleHome();
          ok('the Consoles shortcut also recovers: ' + raw, consoleDlg.open);
        }
      } finally {
        if (consoleDlg.open) closeConsole();
        consoleUnloadAll(); consoleTabs = [];
        if (prior === null) localStorage.removeItem('hb-console-tabs'); else localStorage.setItem('hb-console-tabs', prior);
      }
    },
    consoleTabs: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const mine = list.filter((x) => (x.role ? x.role === 'owner' : true) && x.state !== 'ARCHIVED' && !x.ops).slice(0, 3);
      ok('the stub has three agents of mine', mine.length === 3);
      const [A, B, C] = mine;
      for (const x of mine) window.__override['/v1/agents/' + (x.id) + '/console/access'] = { role: 'owner', console: 'identity' };
      // Nothing to approve: an approval reloads a frame, which is not what this checks.
      for (const x of mine) window.__override['/v1/agents/' + (x.id) + '/console/pending'] = { pending: 0 };
      try { localStorage.removeItem('hb-console-tabs'); } catch {}
      const frames = () => [...document.querySelectorAll('#consoleFrames iframe')];
      const tabNames = () => [...document.querySelectorAll('#consoleTabBar .ctabgo span')].map((e) => e.textContent);
      try {
        await openGateway(A.id, A.slug);
        await until(() => consoleDlg.open);
        const aFrame = document.getElementById('consoleFrame');
        const aSrc = aFrame.getAttribute('src');
        ok('one tab, for the first agent', eq('tabs', tabNames(), [A.name]) ?? true);
        await openGateway(B.id, B.slug);
        eq('two tabs, in the order opened', tabNames(), [A.name, B.name]);
        ok('the second is shown, the first kept loaded behind it: ' + JSON.stringify({ same: document.getElementById('consoleFrame') === aFrame, hidden: aFrame.hidden, src: aFrame.getAttribute('src'), aSrc, n: frames().length }), document.getElementById('consoleFrame') !== aFrame && aFrame.hidden && aFrame.getAttribute('src') === aSrc);
        ok('the gold is on the active tab only', document.querySelectorAll('#consoleTabBar .ctab.on').length === 1 && document.querySelector('#consoleTabBar .ctab.on').textContent.includes(B.name));
        const accessCalls = calls('GET', new RegExp('/v1/agents/' + (A.id) + '/console/access$')).length;
        document.querySelector('#consoleTabBar [data-id="' + (A.id) + '"]').click();
        await until(() => document.getElementById('consoleFrame') === aFrame);
        ok('switching back shows the same frame: no reload', !aFrame.hidden && aFrame.getAttribute('src') === aSrc && calls('GET', new RegExp('/v1/agents/' + (A.id) + '/console/access$')).length === accessCalls);
        eq('the title follows', document.getElementById('consoleTitle').textContent, A.name);
        // ⌘K / Ctrl+K: type part of a name, Enter.
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
        ok('Ctrl+K opens the switcher', !document.getElementById('consoleSwitcher').hidden && document.activeElement === document.getElementById('cswInput'));
        const inp = document.getElementById('cswInput');
        inp.value = C.name.slice(0, Math.max(3, Math.ceil(C.name.length / 2))); inp.dispatchEvent(new Event('input'));
        ok('it narrows to the name typed', [...document.querySelectorAll('#cswList [data-id]')].some((b) => b.dataset.id === C.id));
        while (document.querySelector('#cswList .sel')?.dataset.id !== C.id) inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await until(() => tabNames().length === 3 && consoleAgentId === C.id);
        ok('Enter opened it in a third tab, and closed the switcher', document.getElementById('consoleSwitcher').hidden && consoleAgentId === C.id);
        // × on the active tab: it goes, and the most recently used one comes back.
        document.querySelector('#consoleTabBar [data-x="' + (C.id) + '"]').click();
        await until(() => consoleAgentId === A.id);
        eq('closing a tab', tabNames(), [A.name, B.name]);
        eq('its frame went with it', frames().length, 2);
        // Closing the console unloads everything; the tabs come back, cold, next time.
        closeConsole();
        ok('every frame is unloaded when the console closes', frames().every((f) => f.getAttribute('src') === 'about:blank') && frames().length === 1);
        await openGateway(B.id, B.slug);
        await until(() => consoleDlg.open);
        eq('the tabs are remembered', tabNames(), [A.name, B.name]);
        ok('the other loads only when picked', document.querySelector('#consoleTabBar [data-id="' + (A.id) + '"]').closest('.ctab').classList.contains('cold') && frames().length === 1);
      } finally {
        if (consoleDlg.open) closeConsole();
        for (const x of mine) delete window.__override['/v1/agents/' + (x.id) + '/console/access'];
        for (const x of mine) delete window.__override['/v1/agents/' + (x.id) + '/console/pending'];
        consoleTabs = []; try { localStorage.removeItem('hb-console-tabs'); } catch {}
      }
    },
    // The header's Consoles button (Chris, 2026-10-07): the first time, the Hatchabot agent with the switcher open; after that, the one you used last.
    consolesButton: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const mgr = list.find((x) => x.ops), other = list.find((x) => !x.ops && (x.role ? x.role === 'owner' : true) && x.state !== 'ARCHIVED');
      ok('the stub has a manager and another agent', !!mgr && !!other);
      for (const x of [mgr, other]) { window.__override['/v1/agents/' + x.id + '/console/access'] = { role: 'owner', console: 'identity' }; window.__override['/v1/agents/' + x.id + '/console/pending'] = { pending: 0 }; }
      try { localStorage.removeItem('hb-console-tabs'); localStorage.removeItem('hb-console-last'); } catch {}
      try {
        ok('a Consoles button in the header', !!document.querySelector('#v2HubActions #v2ConsoleBtn'));
        document.getElementById('v2ConsoleBtn').click();
        await until(() => consoleDlg.open && consoleAgentId === mgr.id);
        ok('the first time: the Hatchabot agent, with the switcher open', !document.getElementById('consoleSwitcher').hidden);
        consoleSwitcherPick(other.id);
        await until(() => consoleAgentId === other.id);
        closeConsole();
        document.getElementById('v2ConsoleBtn').click();
        await until(() => consoleDlg.open && consoleAgentId === other.id);
        ok('after that: back to the one used last, no switcher', document.getElementById('consoleSwitcher').hidden);
        closeConsole();
        await sleep(50);
        ok('no other panel in front: ' + [...document.querySelectorAll('dialog[open]')].map((d) => d.id).join(','), !document.querySelector('dialog[open]'));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
        await until(() => consoleDlg.open && !document.getElementById('consoleSwitcher').hidden);
        ok('Ctrl+K on the home screen opens the console with the switcher', consoleAgentId === other.id);
      } finally {
        if (consoleDlg.open) closeConsole();
        for (const x of [mgr, other]) { delete window.__override['/v1/agents/' + x.id + '/console/access']; delete window.__override['/v1/agents/' + x.id + '/console/pending']; }
        consoleTabs = []; try { localStorage.removeItem('hb-console-tabs'); localStorage.removeItem('hb-console-last'); } catch {}
      }
    },
    // A console's own address (Chris, 2026-10-07): #console=<slug> opens it, the bar shows it, the tab is named after it.
    consoleAddress: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const A = list.find((x) => !x.ops && (x.role ? x.role === 'owner' : true) && x.state !== 'ARCHIVED');
      const key = A.slug || A.id;
      window.__override['/v1/agents/' + A.id + '/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/' + A.id + '/console/pending'] = { pending: 0 };
      const title = document.title, opened = []; const realOpen = window.open;
      window.open = (u) => { opened.push(u); return null; };
      try {
        // Start clean: an earlier scenario can leave a console open or the
        // same #console= address in the bar, and setting an address already
        // there fires no hashchange — the open then never happens (it failed
        // 2 of 12 CI runs, 2026-10-09).
        if (consoleDlg.open) closeConsole();
        await until(() => !consoleOpening, 20000);
        history.replaceState(null, '', location.pathname + location.search);
        // A console closed just before (as the scenario before this one
        // ends): Chrome fires the dialog's close event at its next frame,
        // and when that frame came between setting the address and its
        // hashchange, the late event cleared the address and nothing opened
        // (timed out once on GitHub's runner, 2026-10-10). That order, made
        // certain: the close event is sent right after the address is set.
        await openGateway(A.id, A.slug);
        await until(() => consoleDlg.open && consoleAgentId === A.id);
        closeConsole();
        location.hash = '#console=' + key;
        consoleDlg.dispatchEvent(new Event('close'));
        // Opening chains several awaited steps (wake, health, access): slower
        // machines (GitHub's runners) need more than the usual 8 s (2026-10-09).
        await until(() => consoleDlg.open && consoleAgentId === A.id, 20000);
        ok('the address opened its console', true);
        ok('the browser tab is named after it: ' + document.title, document.title.startsWith(A.name));
        ok('no New tab button (the owner, 2026-11-09)', !document.getElementById('consoleNewTab') && ![...consoleDlg.querySelectorAll('.console-bar button')].some((b) => /new tab/i.test(b.textContent)));
        closeConsole();
        await until(() => !location.hash.includes('console='));
        eq('closing gives the page its title back', document.title, title);
        await openGateway(A.id, A.slug);
        await until(() => location.hash === '#console=' + encodeURIComponent(key));
        ok('opening one any other way puts its address in the bar', true);
        // Esc closes the dialog without closeConsole(): its close event takes
        // the address out. Headless Chrome sends that event with a frame it
        // may never draw here, so it is sent at once (a second one is harmless).
        consoleDlg.close();
        consoleDlg.dispatchEvent(new Event('close'));
        ok('Esc takes the address out', !location.hash.includes('console='));
        eq('Esc gives the page its title back', document.title, title);
        await openGateway(A.id, A.slug);
        await until(() => consoleDlg.open && location.hash.includes('console='));
        location.hash = '#console=no-such-agent-here';
        await until(() => !location.hash.includes('no-such'));
        ok('an unknown name is said, not opened', consoleAgentId === A.id);
      } finally {
        window.open = realOpen;
        if (consoleDlg.open) closeConsole();
        delete window.__override['/v1/agents/' + A.id + '/console/access']; delete window.__override['/v1/agents/' + A.id + '/console/pending'];
        consoleTabs = []; try { localStorage.removeItem('hb-console-tabs'); localStorage.removeItem('hb-console-last'); history.replaceState(null, '', location.pathname + location.search); } catch {}
      }
    },
    // The owner's console on a rebuilt agent: no token in the address (Hatchabot names them); on one not rebuilt, the token as before.
    ownerConsoleIdentity: async () => {
      const gateways = calls('GET', /\/v1\/agents\/a1\/gateway$/).length;
      try {
        window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
        const a = (await (await fetch('/v1/agents')).json()).find((x) => x.id === 'a1');
        await openGateway('a1', a.slug);
        await until(() => document.getElementById('consoleDlg').open);
        const src = document.getElementById('consoleFrame').getAttribute('src');
        ok('no token in the address: ' + src, !src.includes('#token') && src.startsWith('/v1/agents/a1/console-ui/chat?session='));
        eq('the token was not fetched', calls('GET', /\/v1\/agents\/a1\/gateway$/).length, gateways);
        ok('the settings gear is back for the owner', document.getElementById('consoleGearBtn').style.display !== 'none');
        closeConsole();
        window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'token' };
        window.__override['/v1/agents/a1/gateway'] = { port: 19100, token: 'made-up-console-token' };
        await openGateway('a1', a.slug);
        await until(() => document.getElementById('consoleDlg').open);
        ok('not rebuilt: the token rides in the fragment as before', document.getElementById('consoleFrame').getAttribute('src').endsWith('#token=made-up-console-token'));
        // The address bar keeps its address in the browser's history: never the token's (HB-0023).
        ok('the address bar carries no token: ' + location.hash, !location.href.includes('token') && location.hash.includes('console='));
      } finally {
        if (document.getElementById('consoleDlg').open) closeConsole();
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/gateway'];
      }
    },
    // 2026-11-19: the console's bar keeps its gear and chat-app links as icons, each still named; the console is resized by dragging an edge, and the size is kept.
    consoleIconsAndResize: async () => {
      const KEY = 'hb-console-size';
      try {
        localStorage.removeItem(KEY); consoleApplySize(NaN, NaN);
        const list = await (await fetch('/v1/agents')).json();
        window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, botUsername: 'test_helper_bot', deepLink: 'https://t.me/test_helper_bot', otherChannels: [{ kind: 'discord', deepLink: 'https://discord.com/users/1' }] } : x);
        window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
        await refresh(false);
        const a = v2Find('a1'); await openGateway(a.id, a.slug);
        await until(() => consoleDlg.open && $('consoleChans').children.length === 2);
        const gear = $('consoleGearBtn');
        eq('the gear is an icon alone', gear.textContent.trim(), '');
        eq('the gear keeps its name', gear.getAttribute('aria-label'), "This agent's settings");
        const chans = [...$('consoleChans').querySelectorAll('button')];
        eq('the chat-app links are icons alone', chans.map((b) => b.textContent.trim()), ['', '']);
        eq('each chat-app link keeps its name', chans.map((b) => b.getAttribute('aria-label')), ['Open this agent in Telegram', 'Open this agent in Discord']);
        ok('each chat-app link draws its mark', chans.every((b) => b.querySelector('svg')));
        const grip = (edge) => consoleDlg.querySelector('.cgrip[data-edge="' + edge + '"]');
        const fire = (el, type, x, y) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: x, clientY: y }));
        if (innerWidth > 700 && innerHeight > 560) {
          const r0 = consoleDlg.getBoundingClientRect();
          const cx = r0.left + r0.width / 2, cy = r0.top + r0.height / 2;
          const w = Math.max(480, Math.round(r0.width) - 120), h = Math.max(360, Math.round(r0.height) - 80);
          fire(grip('br'), 'pointerdown', r0.right, r0.bottom);
          ok('the consoles let the pointer through while dragging', consoleDlg.classList.contains('resizing') && getComputedStyle($('consoleFrame')).pointerEvents === 'none');
          fire(grip('br'), 'pointermove', cx + w / 2, cy + h / 2);
          fire(grip('br'), 'pointerup', cx + w / 2, cy + h / 2);
          const r1 = consoleDlg.getBoundingClientRect();
          ok('a corner drag sets both sides: ' + Math.round(r1.width) + 'x' + Math.round(r1.height), Math.abs(r1.width - w) <= 1 && Math.abs(r1.height - h) <= 1);
          ok('it stays centred, the edge under the pointer', Math.abs(r1.right - (cx + w / 2)) <= 1 && Math.abs(r1.bottom - (cy + h / 2)) <= 1);
          ok('the drag is over', !consoleDlg.classList.contains('resizing') && getComputedStyle($('consoleFrame')).pointerEvents !== 'none');
          eq('the size is kept in this browser', JSON.parse(localStorage.getItem(KEY)), [w, h]);
          fire(grip('r'), 'pointerdown', r1.right, cy);
          fire(grip('r'), 'pointermove', innerWidth + 500, cy);
          fire(grip('r'), 'pointerup', innerWidth + 500, cy);
          const r2 = consoleDlg.getBoundingClientRect();
          ok('a side drag stops at the window: ' + Math.round(r2.width), r2.left >= 0 && r2.right <= innerWidth && Math.abs(r2.width - (innerWidth - 16)) <= 1);
          ok('a side drag leaves the height alone', Math.abs(r2.height - h) <= 1);
          fire(grip('b'), 'pointerdown', cx, r2.bottom);
          fire(grip('b'), 'pointermove', cx, cy + 10);
          fire(grip('b'), 'pointerup', cx, cy + 10);
          ok('it never gets too small to use', Math.abs(consoleDlg.getBoundingClientRect().height - 360) <= 1);
          closeConsole();
          consoleApplySize(NaN, NaN); consoleResizeRestore();
          await openGateway(a.id, a.slug);
          await until(() => consoleDlg.open);
          ok('the kept size comes back', Math.abs(consoleDlg.getBoundingClientRect().height - 360) <= 1);
          grip('br').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          const r3 = consoleDlg.getBoundingClientRect();
          ok('a double-click gives the usual size back', Math.abs(r3.width - r0.width) <= 1 && Math.abs(r3.height - r0.height) <= 1 && localStorage.getItem(KEY) === null);
        } else {
          ok('no resize handles on a phone', getComputedStyle(grip('br')).display === 'none');
          localStorage.setItem(KEY, '[900,700]'); consoleResizeRestore();
          const r = consoleDlg.getBoundingClientRect();
          ok('a kept size never applies on a phone', r.width <= innerWidth && r.height <= innerHeight && r.width !== 900);
        }
      } finally {
        if (consoleDlg.open) closeConsole();
        try { localStorage.removeItem(KEY); } catch {}
        consoleApplySize(NaN, NaN);
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/console/access'];
        consoleTabs = []; try { localStorage.removeItem('hb-console-tabs'); localStorage.removeItem('hb-console-last'); history.replaceState(null, '', location.pathname + location.search); } catch {}
        await refresh(false);
      }
    },
    // 2026-11-10: Sharing → someone on this Hatchabot, no link. Google and password accounts told apart;
    // one who has it already is not offered; the share goes by id and the members list follows.
    webChatSharePerson: async () => {
      try {
        window.__override['/v1/agents/a1/members'] = [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: {}, account: true, webChat: false }];
        window.__override['/v1/agents/a1/web-chat/people'] = { people: [
          { userId: 'user-sam', kind: 'google', label: 'sam@example.com', shared: false },
          { userId: 'acct-sam', kind: 'password', label: 'sam@example.com', shared: false },
          { userId: 'acct-robin', kind: 'password', label: 'Robin', username: 'robin', shared: false },
          { userId: 'acct-jo', kind: 'password', label: 'Jo', shared: true }] };
        openV2Agent('a1', 'sharing');
        const row = await until(() => { const r = document.getElementById('tgShareRow'); return r && !r.hidden ? r : null; });
        const opts = [...document.querySelectorAll('#tgSharePerson option')].map((o) => o.textContent);
        eq('who is offered', opts.slice(1), ['sam@example.com · Google', 'sam@example.com · password', 'Robin (robin) · password']);
        ok('the row sits above Invite…', row.compareDocumentPosition(document.getElementById('tgInviteRow')) & Node.DOCUMENT_POSITION_FOLLOWING);
        document.getElementById('tgShareBtn').click();
        await until(() => document.getElementById('tgShareNote').textContent.includes('Choose who'));
        eq('nothing sent without a choice', calls('POST', /\/web-chat\/people$/).length, 0);
        const reads = calls('GET', /\/v1\/agents\/a1\/members$/).length;
        document.getElementById('tgSharePerson').value = 'acct-robin';
        document.getElementById('tgShareBtn').click();
        const sent = await until(() => calls('POST', /\/v1\/agents\/a1\/web-chat\/people$/)[0]);
        eq('shared by id', sent.body, { userId: 'acct-robin' });
        await until(() => calls('GET', /\/v1\/agents\/a1\/members$/).length > reads);
        ok('the members list is read again', true);
        v2Close();
        // Nobody to offer: no row.
        window.__override['/v1/agents/a1/web-chat/people'] = { people: [{ userId: 'acct-jo', kind: 'password', label: 'Jo', shared: true }] };
        const asks = calls('GET', /\/web-chat\/people$/).length;
        openV2Agent('a1', 'sharing');
        await until(() => calls('GET', /\/web-chat\/people$/).length > asks);
        await sleep(50);
        ok('everyone has it: no row', document.getElementById('tgShareRow').hidden);
      } finally {
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents/a1/members']; delete window.__override['/v1/agents/a1/web-chat/people'];
      }
    },
    // The owner's Members list: a badge on who has web chat, and the switch — turning it ON repeats the rights warning.
    webChatToggle: async () => {
      try {
        window.__override['/v1/agents/a1/members'] = [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: {}, account: true, webChat: false },
          { userId: 'user-sam', displayName: 'Sam', role: 'user', status: 'active', channelUserId: '12', identities: {}, account: true, webChat: false },
          { userId: 'user-jo', displayName: 'Jo', role: 'user', status: 'active', identities: {}, account: true, webChat: true },
          { userId: 'member-1', displayName: 'Lee', role: 'user', status: 'active', channelUserId: '13', identities: {}, account: false, webChat: false }];
        openV2Agent('a1', 'sharing');
        const rows = await until(() => { const r = [...document.querySelectorAll('#tgMemberList .pair')]; return r.length === 4 ? r : null; });
        const [, sam, jo, lee] = rows;
        ok('Jo carries the web chat badge', !!jo.querySelector('.chip.webchat') && !sam.querySelector('.chip.webchat'));
        ok('a web-only member is not told to message a bot', !jo.textContent.includes("hasn't messaged yet"));
        ok('no switch for someone who cannot sign in here', !byText('#tgMemberList .pair:nth-child(4) button', 'web chat') && !lee.textContent.includes('Allow web chat'));
        const allow = [...sam.querySelectorAll('button')].find((b) => b.textContent.includes('Allow web chat'));
        ok('an Allow web chat switch for Sam', !!allow);
        window.__confirmAnswer = false;
        allow.click(); await sleep(100);
        const said = window.__confirms.at(-1) || '';
        ok("it says the rights first — a member's, like a Telegram member: " + said,
          /a member's rights, exactly like a Telegram member/.test(said) && /ask it to use its tools, but not schedule tasks or change its settings/.test(said));
        ok('no longer says it hands over your rights', !/your rights|hand your laptop/.test(said));
        ok("the badge says a member's rights", /a member's rights/.test(jo.querySelector('.chip.webchat').title));
        eq('declined: nothing sent', calls('PUT', /\/web-chat$/).length, 0);
        window.__confirmAnswer = true;
        allow.click();
        const on = await until(() => calls('PUT', /\/v1\/agents\/a1\/members\/user-sam\/web-chat$/)[0]);
        eq('turned on', on.body, { on: true });
        const asked = window.__confirms.length;
        const off = await until(() => [...document.querySelectorAll('#tgMemberList .pair')].map((r) => [...r.querySelectorAll('button')].find((b) => b.textContent.includes('Turn off web chat'))).find(Boolean));
        off.click();
        const offCall = await until(() => calls('PUT', /\/v1\/agents\/a1\/members\/user-jo\/web-chat$/)[0]);
        eq('turned off', offCall.body, { on: false });
        eq('turning off does not ask', window.__confirms.length, asked);
      } finally {
        window.__confirmAnswer = true;
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents/a1/members'];
      }
    },
    // The invite dialog's third way, with its warning; a link only when asked for. An agent in no chat app gets the web way alone.
    inviteWebChat: async () => {
      try {
        const first = calls('POST', /\/v1\/agents\/a1\/invites$/).length;
        window.__promptAnswer = '';
        window.__answer = { 'POST /v1/agents/a1/invites': [
          { status: 201, body: { code: 'PLAIN', path: '/join/PLAIN' } },
          { status: 201, body: { code: 'WEBCHAT', path: '/join/WEBCHAT', url: 'https://hb.example/join/WEBCHAT' } }] };
        await invite('a1', 'Homework Helper');
        await until(() => inviteDlg.open);
        const web = document.getElementById('invWeb');
        ok('the web way shows', !web.hidden && web.textContent.includes('Chat on the web.'));
        ok("it says what they get, briefly: a member's rights", /with a member's rights: no scheduling, no settings/.test(web.textContent) && web.textContent.replace(/\s+/g, ' ').trim().length < 300);
        ok('no longer says it hands over your rights', !/your rights|hand your laptop/.test(web.textContent));
        eq('only the plain invite so far', calls('POST', /\/v1\/agents\/a1\/invites$/).slice(first).map((c) => c.body), [{}]);
        document.getElementById('invWebBtn').click();
        await until(() => !document.getElementById('invWebLink').hidden);
        eq('the web chat invite', calls('POST', /\/v1\/agents\/a1\/invites$/)[first + 1].body, { webChat: true });
        eq('its link', document.getElementById('invWebLink').textContent, 'https://hb.example/join/WEBCHAT');
        inviteDlg.close();
        const piano = agents.find((a) => a.name === 'Piano Practice');
        const posts = calls('POST', /\/invites$/).length;
        window.__promptAnswer = null; // a Telegram question would cancel the invite
        await invite(piano.id, piano.name);
        await until(() => inviteDlg.open);
        ok('no chat-app part for an agent in no chat app', document.getElementById('invApps').hidden && !document.getElementById('invWeb').hidden);
        eq('nothing minted until asked', calls('POST', /\/invites$/).length, posts);
        inviteDlg.close(); inviteDlg.dispatchEvent(new Event('close'));
        eq('closing a web-only invitation also forgets its opening', [invWebFor, invShare], [null, null]);
      } finally {
        window.__promptAnswer = null; window.__answer = {};
        if (inviteDlg.open) inviteDlg.close();
      }
    },
    // Access promises (2026-09-30): the Telegram invite opens a knock window
    // when copied, "Let them in again" asks for a handle when the app is not
    // known, removal says scheduled tasks live on, and the Hatchabot agent
    // offers nobody a way in.
    accessPromises: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const hb = list.find((a) => a.ops);
      const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      let copied;
      try {
        // HB-0480: Chrome's virtual clock can exhaust until() while the native
        // clipboard still waits on real time. Control only that OS boundary;
        // the real button, copyText and invitation guards remain under test.
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          writeText: async (text) => { copied = text; },
        } });
        window.__promptAnswer = '@maria_k';
        window.__answer = {
          'POST /v1/agents/a1/invites': [{ status: 201, body: { code: 'TGCODE', path: '/join/TGCODE', for: 'maria_k' } }],
          'POST /v1/agents/a1/invites/TGCODE/knock-window': [{ status: 200, body: { open: true, minutes: 30, for: 'maria_k' } }] };
        await invite('a1', 'Homework Helper');
        await until(() => inviteDlg.open);
        const dlg = document.getElementById('inviteDlg').textContent.replace(/\s+/g, ' ');
        ok('the member wording says what chat reaches: ' + dlg.slice(0, 240), dlg.includes("they can't change its settings here, but through chat they can use everything the agent can"));
        ok('the Telegram way promises a knock, never an automatic admit', dlg.includes('holds the door open for 30 minutes') && dlg.includes('Nobody is let in without that tap'));
        ok('names who it is for', dlg.includes("Only @maria_k's message is shown"));
        eq('no window until it is sent', calls('POST', /\/knock-window$/).length, 0);
        const message = invShare.message;
        byText('#inviteDlg button', 'Copy Telegram invite').click();
        await until(() => calls('POST', /^\/v1\/agents\/a1\/invites\/TGCODE\/knock-window$/).length === 1);
        eq('the real copy helper receives this invitation', copied, message);
        await until(() => document.getElementById('toastBox').textContent.includes('Alerts'));
        inviteDlg.close();

        window.__override['/v1/agents/a1/members'] = [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: {}, account: true, webChat: false },
          { userId: 'member-late', displayName: 'Maria', role: 'user', status: 'active', identities: {}, account: false, webChat: false }];
        // Asked for their @handle at the press (HB-1439; memberReopenAsksForAnOptionalHandle has the rest).
        window.__answer = { 'POST /v1/agents/a1/members/member-late/reopen': [
          { status: 200, body: { reopened: true, minutes: 30, on: ['telegram'], for: 'maria_k' } }] };
        openV2Agent('a1', 'sharing');
        const again = await until(() => byText('#tgMemberList button', 'Let them in again'));
        ok('its tooltip says which app: ' + again.title, again.title.includes('the app they joined with') && again.title.includes('@handle'));
        again.click();
        await until(() => calls('POST', /member-late\/reopen$/).length === 1);
        eq('sent with their handle', calls('POST', /member-late\/reopen$/)[0].body, { handle: 'maria_k' });
        await until(() => document.getElementById('toastBox').textContent.includes('for @maria_k only'));
        window.__confirmAnswer = false;
        byText('#tgMemberList button', 'Remove').click(); await sleep(100);
        ok('removal says their scheduled tasks keep running', (window.__confirms.at(-1) || '').includes('keeps running; check Schedule'));
        eq('declined: nobody removed', calls('DELETE', /\/members\//).length, 0);
        window.__confirmAnswer = true;
        v2Close();

        // The manager: no members block, no Invite, no "Let them in", no "Who can reach it".
        window.__override['/v1/agents'] = list.map((a) => a.ops ? { ...a, botUsername: 'HbBot', deepLink: 'https://t.me/x', webOnly: false } : a);
        window.__override['/v1/agents/' + hb.id + '/channels'] = { channels: [{ kind: 'telegram', displayName: 'Hatchabot', youAreLinked: true, rooms: { mode: 'members' }, people: [] }], imageSupports: [], spare: {} };
        await refresh(false);
        pairings[hb.id] = [{ code: 'K1', kind: 'telegram', id: '77', meta: { firstName: 'Stranger' } }];
        openV2Agent(hb.id, 'sharing');
        const pane = document.getElementById('v2Pane');
        ok('Sharing says it is yours alone: ' + pane.textContent.replace(/\s+/g, ' ').slice(0, 200), pane.textContent.includes('yours alone') && !pane.querySelector('#tgMembersBlock'));
        openV2Agent(hb.id, 'messaging');
        const card = await until(() => { const c = document.querySelector('#v2Chans .v2chan'); return c && c.textContent.includes('Stranger') ? c : null; });
        ok('a knock on it offers "That\'s me", not "Let them in"', !!byText('#v2Chans button', "That's me") && !byText('#v2Chans button', 'Let them in'));
        ok('no "Who can reach it" for it', !card.textContent.includes('Who can reach it'));
        v2Close();
        // Nor on the home screen's join list or the agent's notices: the server answers 400 (review, 2026-10-09).
        renderV2Joins();
        const joins = document.getElementById('v2JoinList');
        ok('the join list has the knock: ' + joins.textContent.replace(/\s+/g, ' ').slice(0, 160), joins.textContent.includes('Stranger'));
        ok('but no "Let them in" for the manager', !byText('#v2JoinList button', 'Let them in'));
        ok('nor in its notices', !agentNotices(v2Find(hb.id)).includes('Let them in'));
      } finally {
        if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard); else delete navigator.clipboard;
        if (secure) Object.defineProperty(window, 'isSecureContext', secure); else delete window.isSecureContext;
        window.__promptAnswer = null; window.__answer = {}; window.__confirmAnswer = true;
        if (inviteDlg.open) inviteDlg.close();
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents/a1/members'];
        delete window.__override['/v1/agents'];
        if (hb) { delete window.__override['/v1/agents/' + hb.id + '/channels']; delete pairings[hb.id]; }
        await refresh(false);
      }
    },
    // Share a copy (2026-09-30): the file says what it mentions about people before it is saved; MEMORY.md is its own question.
    sharePersonal: async () => {
      const prev = window.fetch;
      const asked = [];
      try {
        const personal = { emails: 2, phones: 1, tokens: 0, more: 0, hits: [
          { where: 'AGENTS.md', line: 3, kind: 'email', sample: 'ann@example.com' },
          { where: 'Scheduled task “Digest”', line: 1, kind: 'phone', sample: '416-555-0123' }] };
        window.fetch = async (input, init) => {
          const url = String(typeof input === 'string' ? input : input.url);
          if (!/\/v1\/agents\/a1\/export(\?|$)/.test(url)) return prev(input, init);
          asked.push(url);
          return new Response(new Blob(['x']), { status: 200, headers: {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="homework-helper.template.hatchabot"',
            'x-hatchabot-personal': encodeURIComponent(JSON.stringify(personal)) } });
        };
        openV2Agent('a1', 'sharing');
        const btn = await until(() => byText('#v2Pane button', 'Share a copy'));
        ok('the button says what the copy is: ' + btn.title, /instructions and scheduled tasks, without its bot, members or conversations\. Read it before you send it/.test(btn.title) && !/safe to email/i.test(btn.title));
        // Esc on the MEMORY.md question stops it: confirm() made Esc mean "without MEMORY.md" (review, 2026-10-09).
        btn.click();
        await until(() => choiceDlg.open);
        ok('asked about MEMORY.md in plain words: ' + document.getElementById('choiceText').textContent, document.getElementById('choiceText').textContent.includes('MEMORY.md (its summary notes) may contain personal facts'));
        choiceDlg.close(); await sleep(100);
        eq('Esc: nothing exported', asked.length, 0);
        window.__confirmAnswer = false; // leave MEMORY.md out, then don't save
        btn.click();
        await until(() => choiceDlg.open);
        byText('#choiceBtns button', 'Instructions and tasks only').click();
        await until(() => document.getElementById('toastBox').textContent.includes('Not saved'));
        const said = window.__confirms.slice(-1);
        ok('then said what the copy mentions: ' + said[0], said[0].includes('This copy mentions 2 email addresses and 1 phone number — read it before you send it.'));
        ok('and where', said[0].includes('AGENTS.md, line 3: ann@example.com') && said[0].includes('Scheduled task “Digest”, line 1: 416-555-0123'));
        ok('without MEMORY.md: ' + asked[0], asked[0].endsWith('?excludeMemory=1'));
        window.__confirmAnswer = true;
        btn.click();
        await until(() => choiceDlg.open);
        byText('#choiceBtns button', 'Also MEMORY.md').click();
        await until(() => document.getElementById('toastBox').textContent.includes('Saved homework-helper.template.hatchabot'));
        ok('with MEMORY.md this time', asked.length === 2 && !asked[1].includes('excludeMemory'));
        // Recover context: Cancel and Esc start nothing; a choice says which (review, 2026-10-09).
        const rec = () => calls('POST', /\/recover-context$/).length, r0 = rec();
        let p = recoverContext('a1', 'Test Agent');
        await until(() => choiceDlg.open);
        choiceDlg.close(); await p;
        p = recoverContext('a1', 'Test Agent');
        await until(() => choiceDlg.open);
        byText('#choiceBtns button', 'Cancel').click(); await p;
        eq('Esc and Cancel: not started', rec() - r0, 0);
        p = recoverContext('a1', 'Test Agent');
        await until(() => choiceDlg.open);
        byText('#choiceBtns button', 'Also the current one').click(); await p;
        eq('started, with the current conversation', calls('POST', /\/recover-context$/).at(-1).body, { includeLive: true });
      } finally {
        window.fetch = prev; window.__confirmAnswer = true;
        if (choiceDlg.open) choiceDlg.close();
        try { v2Close(); } catch {}
      }
    },
    // Send to someone here: the count and the places show in the dialog before anything leaves.
    sendScan: async () => {
      try {
        window.__override['/v1/agents/a1/export/scan'] = { emails: 13, phones: 2, tokens: 0, more: 12, hits: [
          { where: 'AGENTS.md', line: 4, kind: 'email', sample: 'owner@example.com' },
          { where: 'AGENTS.md', line: 9, kind: 'phone', sample: '(416) 555-0199' }] };
        openSendAgent('a1', 'Homework Helper');
        const scan = document.getElementById('sendScan');
        await until(() => scan.textContent.includes('read it before you send it'));
        ok('the count: ' + scan.textContent.replace(/\s+/g, ' ').slice(0, 120), scan.textContent.includes('This copy mentions 13 email addresses and 2 phone numbers — read it before you send it.'));
        ok('where, behind a toggle', !!scan.querySelector('details') && scan.querySelector('details').textContent.includes('AGENTS.md, line 4: owner@example.com') && scan.querySelector('details').textContent.includes('…and 12 more'));
        ok('the scan leaves MEMORY.md out, as the send does', calls('GET', /\/v1\/agents\/a1\/export\/scan$/).at(-1).url.includes('excludeMemory=1'));
        ok('the dialog no longer promises safe contents', !/safe contents/i.test(document.getElementById('sendAgentDlg').textContent));
      } finally {
        delete window.__override['/v1/agents/a1/export/scan'];
        if (sendAgentDlg.open) sendAgentDlg.close();
      }
    },
    // HB-0117: a configured copy whose AGENTS.md the agent changed itself travels without that change, and both ways of sharing say so.
    shareEdited: async () => {
      const prev = window.fetch;
      try {
        const brief = { emails: 0, phones: 0, tokens: 0, more: 0, hits: [], edited: ['AGENTS.md'] };
        window.fetch = async (input, init) => {
          const url = String(typeof input === 'string' ? input : input.url);
          if (!/\/v1\/agents\/a1\/export(\?|$)/.test(url)) return prev(input, init);
          return new Response(new Blob(['x']), { status: 200, headers: {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="homework-helper.template.hatchabot"',
            'x-hatchabot-personal': encodeURIComponent(JSON.stringify(brief)) } });
        };
        window.__confirmAnswer = false;
        const n0 = window.__confirms.length;
        await saveFromServer('/v1/agents/a1/export?excludeMemory=1', 'agent-template.json', personalCheck);
        const said = window.__confirms.slice(n0);
        ok('the download asks once, naming the edited file: ' + said[0], said.length === 1 && said[0].includes('Its AGENTS.md was changed outside the Files editor') && said[0].includes('without those changes'));
        ok('and mentions no people', !said[0].includes('This copy mentions'));
        ok('Cancel: not saved', document.getElementById('toastBox').textContent.includes('Not saved'));
        window.__override['/v1/agents/a1/export/scan'] = brief;
        openSendAgent('a1', 'Homework Helper');
        const scan = document.getElementById('sendScan');
        await until(() => scan.textContent.includes('changed outside the Files editor'));
        ok('the send dialog says it too: ' + scan.textContent.replace(/\s+/g, ' ').slice(0, 160), scan.textContent.includes('The copy mentions no email addresses') && scan.textContent.includes('open AGENTS.md in its Files and save it there'));
        // A copy with no edits says nothing of them.
        window.__override['/v1/agents/a1/export/scan'] = { ...brief, edited: [] };
        sendAgentDlg.close();
        openSendAgent('a1', 'Homework Helper');
        await until(() => scan.textContent.includes('The copy mentions no email addresses'));
        ok('no edits: no note', !scan.textContent.includes('Files editor'));
      } finally {
        window.fetch = prev; window.__confirmAnswer = true;
        delete window.__override['/v1/agents/a1/export/scan'];
        if (sendAgentDlg.open) sendAgentDlg.close();
      }
    },
    // Asleep (2026-09-30): the tile says opening it wakes it — so opening it wakes it, in the console, saying so.
    asleepTileWakes: async () => {
      try {
        const list = await (await fetch('/v1/agents')).json();
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, state: 'STOPPED', hibernatedAt: new Date().toISOString() } : a);
        window.__override['/v1/agents/a1/health'] = { reachable: true, status: 'healthy' };
        await refresh(false);
        const t = tile('Homework Helper');
        ok('the tile says it is asleep', !!t && v2Status(agents.find((a) => a.id === 'a1')).label === 'Asleep — wakes when someone writes to it, or when you open it');
        t.click();
        await until(() => document.getElementById('consoleDlg').open);
        ok('it says it is waking it', document.getElementById('consoleCover').textContent.includes('Waking it up'));
        await until(() => calls('POST', /\/v1\/agents\/a1\/wake$/).length === 1);
        ok('not the settings sheet', !v2AgentDlg.open);
        await until(() => (document.getElementById('consoleFrame').getAttribute('src') || '').startsWith('/v1/agents/a1/console-ui/chat'), 12000);
      } finally {
        if (document.getElementById('consoleDlg').open) closeConsole();
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/health'];
        await refresh(false);
      }
    },
    // Health (2026-09-30): the gateway answering is not its AI source answering.
    healthAiSource: async () => {
      try {
        const hAgo = (h) => new Date(Date.now() - h * 3600000).toISOString();
        window.__override['/v1/agents/a1/health'] = { reachable: true, status: 'healthy', pluginErrors: [],
          aiSource: { name: 'Claude Max (household)', lastAnsweredAt: hAgo(5), refusingSince: hAgo(2), refusal: 'refused' } };
        // Overview → Checks → ❤️ Check health (the classic ⋯ → ❤️ Health went with the classic look, v2.155.0).
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2HealthSlot'));
        byText('#v2AgentDlg button', 'Check health').click();
        const body = document.getElementById('healthBody');
        ok('it opens in the Overview', document.getElementById('v2HealthSlot').contains(body) && !document.getElementById('v2HealthSlot').hidden);
        await until(() => body.textContent.includes('AI source'));
        ok('not "Responding" while its source refuses: ' + body.textContent.replace(/\s+/g, ' ').slice(0, 160), body.textContent.includes('Up, but its AI source is not answering') && !body.textContent.includes('Responding'));
        ok('refused since, and when it last answered', /refused \(rate-limited\) since 2h ago/.test(body.textContent) && body.textContent.includes('last answered 5h ago'));
        ok('it says what it checks', document.getElementById('healthDlgBody').textContent.includes('Checks its gateway and chat connection, and when its AI source last answered'));
        window.__override['/v1/agents/a1/health'] = { reachable: true, status: 'healthy', pluginErrors: [], aiSource: { lastAnsweredAt: hAgo(2) } };
        await loadHealth();
        await until(() => body.textContent.includes('Responding'));
        ok('answering: last answered: ' + body.textContent.replace(/\s+/g, ' ').slice(0, 160), /AI source\s*last answered 2h ago/.test(body.textContent.replace(/\s+/g, ' ')));
      } finally {
        delete window.__override['/v1/agents/a1/health'];
        try { v2Close(); } catch {}
      }
    },
    // Health (review, 2026-10-22): a Discord or Slack bot that lost its connection is named.
    healthDiscordDisconnected: async () => {
      try {
        window.__override['/v1/agents/a1/health'] = { reachable: true, status: 'degraded', ok: true, pluginErrors: [], disconnected: ['discord'] };
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2HealthSlot'));
        byText('#v2AgentDlg button', 'Check health').click();
        const body = document.getElementById('healthBody');
        await until(() => body.textContent.includes('Discord connected'));
        ok('the Discord row says disconnected: ' + body.textContent.replace(/\s+/g, ' ').slice(0, 160), /Discord connected\s*disconnected/.test(body.textContent.replace(/\s+/g, ' ')));
        ok('and it is listed as a problem', v2HealthProblems({ reachable: true, status: 'degraded', disconnected: ['slack'] }).includes('Slack is not connected'));
      } finally {
        delete window.__override['/v1/agents/a1/health'];
        try { v2Close(); } catch {}
      }
    },
    // Audit 2026-10-22 (B22): past the first 20 the server sends a count, the worst first; the page counts them all.
    healthLintCountsAll: async () => {
      try {
        const findings = [{ severity: 'error', checkId: 'gateway.bind', message: 'the gateway listens on every address' }]
          .concat(Array.from({ length: 19 }, (_, i) => ({ severity: 'info', checkId: 'note.' + i, message: 'note ' + i })));
        const h = { reachable: true, status: 'healthy', ok: false, doctor: { findings, checksRun: 40, mutedCount: 0, omittedCount: 5 } };
        window.__override['/v1/agents/a1/health'] = h;
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2HealthSlot'));
        byText('#v2AgentDlg button', 'Check health').click();
        const body = document.getElementById('healthBody');
        await until(() => body.textContent.includes('Config warnings'));
        const t = body.textContent.replace(/\s+/g, ' ');
        ok('the count is all 25, not the 20 sent: ' + t.slice(0, 200), /Config warnings\s*25 findings/.test(t));
        ok('the error is listed first', t.indexOf('gateway.bind') >= 0 && t.indexOf('gateway.bind') < t.indexOf('note.0'));
        ok('and the rest are counted, not dropped', t.includes('… and 19 more'));
        ok('Alerts count them all too', v2HealthProblems(h).some((x) => x.startsWith('25 settings to fix')));
      } finally {
        delete window.__override['/v1/agents/a1/health'];
        try { v2Close(); } catch {}
      }
    },
    // HB-1047: a settings check with no usable answer is not "clean", in the panel or in Check all.
    healthLintUnread: async () => {
      const healthy = { status: 'healthy', reachable: true, doctor: { ok: true, findings: [], checksRun: 12, mutedCount: 0, omittedCount: 0, complete: true } };
      const empty = { status: 'healthy', reachable: true, doctor: { findings: [], checksRun: 0, mutedCount: 0, omittedCount: 0, complete: false } };
      try {
        window.__override['/v1/agents/a1/health'] = empty;
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2HealthSlot'));
        byText('#v2AgentDlg button', 'Check health').click();
        const body = document.getElementById('healthBody');
        await until(() => body.textContent.includes('Config lint'));
        const t = () => body.textContent.replace(/\s+/g, ' ');
        ok('an empty answer is not clean: ' + t().slice(0, 200), t().includes('Config lint not checked') && !t().includes('checks clean'));
        window.__override['/v1/agents/a1/health'] = { status: 'healthy', reachable: true }; // the check could not run at all
        await loadHealth();
        await until(() => !t().includes('checks clean') && t().includes('Config lint'));
        ok('a missing one is said too', t().includes('Config lint not checked'));
        window.__override['/v1/agents/a1/health'] = healthy;
        await loadHealth();
        await until(() => t().includes('checks clean'));
        ok('a complete run is clean', t().includes('12 checks clean'));
        v2Close();
        ok('no alert for it', v2HealthProblems(empty).length === 0);
        // Check all: never "their settings are clean" while one was not read.
        const running = agents.filter((a) => a.state === 'RUNNING' && v2Mine(a));
        for (const a of running) window.__override['/v1/agents/' + a.id + '/health'] = healthy;
        window.__override['/v1/agents/' + running[0].id + '/health'] = empty;
        await v2CheckAllAgents();
        const said = () => document.getElementById('v2CheckAll').textContent.replace(/\s+/g, ' ');
        ok('Check all says one was not read: ' + said(), said().includes("all answered, but 1 agent's settings could not be checked") && !said().includes('settings are clean'));
        window.__override['/v1/agents/' + running[0].id + '/health'] = healthy;
        await v2CheckAllAgents();
        ok('and clean when all were read: ' + said(), said().includes('all answered, and their settings are clean'));
      } finally {
        for (const a of agents) delete window.__override['/v1/agents/' + a.id + '/health'];
        try { v2Close(); } catch {}
        v2ClearChecks();
      }
    },
    // Chat → Memory (2026-09-30): a turn that changed nothing is not "Saved".
    checkpointNothingNew: async () => {
      try {
        window.__answer = { 'POST /v1/agents/a1/checkpoint': [{ status: 200, body: { ok: true, saved: false, nothingNew: true, note: 'It found nothing new to save — its memory files are unchanged.' } }] };
        await checkpointAgent('a1', 'Homework Helper');
        const t = document.getElementById('toastBox').textContent;
        ok('says it found nothing new: ' + t, t.includes('found nothing new to save') && !t.includes('Saved'));
      } finally {
        window.__answer = {};
      }
    },
    // Settings promises (2026-09-30): what the AI source says about sharing and helper calls; the disk warning; an unpriced model.
    // (The classic look's rate-limit banner went with it, v2.155.0: a limited source is on each of its agents' tiles.)
    sourcePromises: async () => {
      const savedProfiles = profiles;
      try {
        // The dialog paints from the page's own list (it is fetched with the fleet).
        window.__override['/v1/ai-profiles'] = profiles = [{ id: 'p1', name: 'Claude token', vendor: 'anthropic', kind: 'subscription', credential: 'setup-token', mine: true,
          ownerId: 'o1', model: 'claude-sonnet-5', models: [], shared: true, defaultSource: true }];
        await openAiDlg('ai');
        const list = await until(() => { const el = document.getElementById('aiList'); return el && el.textContent.includes('Claude token') ? el : null; });
        ok('the checkbox is Helper calls', list.textContent.includes('Helper calls') && !list.textContent.includes('Management'));
        const helper = [...list.querySelectorAll('label')].find((l) => l.textContent.includes('Helper calls'));
        ok('its tooltip says what it is used for: ' + helper.title, /small background calls \(like picking icons\)/.test(helper.title));
        ok('sharing no longer promises they never see it', !list.textContent.includes('never see it'));
        ok('it says their agents hold the key', list.textContent.includes('Their agents hold it, so someone determined can read it from their own agent'));
        ok('and how to take it back', list.textContent.includes('un-share, move their agents, and replace the token'));
        aiDlg.close();
      } finally {
        delete window.__override['/v1/ai-profiles'];
        profiles = savedProfiles;
        if (aiDlg.open) aiDlg.close();
      }
    },
    diskWarning: async () => {
      try {
        const list = await (await fetch('/v1/agents')).json();
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, diskOver: { bytes: 12.4e9, warnBytes: 10e9, measuredAt: new Date().toISOString() } } : a);
        await refresh(false);
        openV2Agent('a1', 'overview');
        const why = await until(() => [...document.querySelectorAll('.v2why li')].find((li) => li.textContent.includes('GB of storage')));
        ok('Alerts says how big: ' + why.textContent, why.textContent.includes('it uses 12.4 GB of storage (the warning is at 10 GB)'));
        v2Close();
        // The security check lists who is over.
        window.__override['/v1/security/posture'] = { comparedToPrior: false, changes: { added: [], removed: [] }, report: { install: [], agents: [],
          limits: { agentCap: 0, liveAgents: 14, diskWarnGB: 10, overDisk: [{ id: 'a1', name: 'Homework Helper', bytes: 12.4e9, measuredAt: new Date().toISOString() }] } } };
        await loadPosture();
        const out = document.getElementById('postureOut').textContent;
        ok('the check says it is measured: ' + out, out.includes('Disk warning at 10 GB per agent (measured daily)'));
        ok('and names the agent over it', out.includes('Homework Helper uses 12.4 GB'));
      } finally {
        try { v2Close(); } catch {}
        delete window.__override['/v1/agents']; delete window.__override['/v1/security/posture'];
        await refresh(false);
      }
    },
    // A hosted Hatchabot takes Claude by API key only (2026-09-30): no Claude plan option in Settings or the setup guide.
    hostedClaudeByApiKey: async () => {
      const savedConfig = appConfig, savedProfiles = profiles, savedAccount = myAccount;
      const kindSel = document.getElementById('aiKind');
      const planOpt = kindSel.querySelector('option[value="subscription"]');
      try {
        ok('a home install offers the Claude plan', !!planOpt);
        window.__override['/v1/config'] = { ...appConfig, managed: { by: 'Example Cloud' }, claudePlan: false };
        await loadConfig();
        await openAiDlg('ai');
        ok('Settings → AI sources offers no Claude plan', ![...kindSel.options].some((o) => o.value === 'subscription' || /subscription|setup.token/i.test(o.textContent)));
        eq('the form opens on API key', kindSel.value, 'api_key');
        ok('no setup-token field', document.getElementById('aiTokenRow').style.display === 'none' && document.getElementById('aiKeyRow').style.display === '');
        const note = document.getElementById('aiHostedNote');
        ok('it says how: ' + note.textContent, !note.hidden && note.textContent.includes('connect Claude with an API key from') && note.textContent.includes('console.anthropic.com'));
        aiDlg.close();
        // The setup guide's first step, for an owner with no source yet.
        profiles = []; myAccount = { ...myAccount, hostOwner: true };
        setupOpen = true; renderSetup();
        const setup = document.getElementById('setup');
        ok('the guide asks for an API key, not a setup token', !!document.getElementById('setupApiKey') && !document.getElementById('setupToken')
          && !setup.textContent.includes('claude setup-token') && !setup.textContent.includes('Use my Claude subscription'));
        document.getElementById('setupApiKey').value = 'sk-ant-api-made-up';
        byText('#setup button', 'Connect Claude').click();
        const made = await until(() => calls('POST', /^\/v1\/ai-profiles$/).pop());
        eq('it makes an API-key source', { kind: made.body.kind, vendor: made.body.vendor }, { kind: 'api_key', vendor: 'anthropic' });
        ok('and sends no token', !('oauthToken' in made.body));
      } finally {
        delete window.__override['/v1/config'];
        appConfig = savedConfig; profiles = savedProfiles; myAccount = savedAccount; setupOpen = false;
        if (planOpt && !kindSel.querySelector('option[value="subscription"]')) kindSel.insertBefore(planOpt, kindSel.firstChild);
        document.getElementById('aiHostedNote').hidden = true;
        if (aiDlg.open) aiDlg.close();
        renderSetup();
      }
    },
    // ---- public access (docs/public-access.md) --------------------------------
    secondFactorEnrol: async () => {
      const none = { factors: [], backupCodes: 0, need: 'missing', ownerRights: true, methods: [], publicAddress: false, localAccount: true, passkeyAddress: 'https://box.example.com', passkeyHere: false };
      window.__override['/v1/second-factor'] = none;
      window.__override['/v1/public-access'] = { on: false, serving: false, safeguards: [], failing: [], invitedOnly: false };
      try {
        await openAiDlg('access');
        const box = await until(() => { const b = document.getElementById('sfBox'); return !b.hidden && b; });
        ok('it says the owner has none: ' + document.getElementById('sfStatus').textContent, document.getElementById('sfStatus').textContent.includes('You have none') && document.getElementById('sfStatus').textContent.includes('reachable from the internet'));
        ok('the current password is asked for (a local account)', !document.getElementById('sfPwRow').hidden);
        ok('a passkey is not offered away from its address, and says where', document.getElementById('sfAddPasskeyBtn').disabled && document.getElementById('sfAddPasskeyBtn').title.includes('https://box.example.com'));
        ok('no backup-code button before a factor exists', document.getElementById('sfBackupBtn').hidden);
        // A wrong password is shown, not swallowed.
        window.__answer = { 'POST /v1/second-factor/totp': [{ status: 401, body: { error: 'Current password is wrong.', needsPassword: true } }] };
        document.getElementById('sfCurPw').value = 'wrong';
        document.getElementById('sfAddTotpBtn').click();
        await until(() => document.getElementById('sfBoxErr').textContent.includes('Current password is wrong'));
        ok('no QR for a wrong password', document.getElementById('sfTotpBox').hidden);
        // The right one: the QR, the key, then a code. (The key is made up here: RFC 6238's test seed, in base32.)
        const madeUpKey = ['GEZDGNBV', 'GY3TQOJQ'].join('').repeat(2); // RFC 6238's seed in base32, split for secret scanners
        window.__answer = {
          'POST /v1/second-factor/totp': [{ body: { id: 'sf-1', secret: madeUpKey, uri: 'otpauth://totp/x', qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg>' } }],
          'POST /v1/second-factor/totp/confirm': [{ status: 401, body: { error: 'That code is not right.' } }, { body: { ok: true, backupCodes: ['AAAA-BBBB-CCCC', 'DDDD-EEEE-FFFF'] } }],
        };
        document.getElementById('sfCurPw').value = 'the-right-password';
        document.getElementById('sfAddTotpBtn').click();
        const start = await until(() => calls('POST', /\/v1\/second-factor\/totp$/)[1]);
        eq('the password is the proof', start.body, { current: 'the-right-password' });
        await until(() => !document.getElementById('sfTotpBox').hidden);
        ok('the QR is an image', !!document.querySelector('#sfTotpQr img[src^="data:image/svg+xml;base64,"]'));
        eq('the key, in groups of four', document.getElementById('sfTotpSecret').textContent, 'GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ');
        document.getElementById('sfTotpCode').value = '000000';
        document.getElementById('sfTotpConfirmBtn').click();
        await until(() => document.getElementById('sfBoxErr').textContent.includes('not right'));
        ok('a wrong code leaves the QR up', !document.getElementById('sfTotpBox').hidden);
        // A setup the server cancelled (a factor removed in another tab): no code can finish it, so the box goes and the reason stays (HB-0375).
        window.__answer['POST /v1/second-factor/totp/confirm'].unshift({ status: 409, body: { error: 'This setup was cancelled: your second factors changed since the code was shown. Add the app again.' } });
        document.getElementById('sfTotpCode').value = '111111';
        document.getElementById('sfTotpConfirmBtn').click();
        await until(() => document.getElementById('sfBoxErr').textContent.includes('setup was cancelled'));
        ok('a cancelled setup closes its box', document.getElementById('sfTotpBox').hidden);
        ok('and takes its secret off the page', document.getElementById('sfTotpSecret').textContent === '' && document.getElementById('sfTotpQr').innerHTML === '');
        window.__answer['POST /v1/second-factor/totp'] = [{ body: { id: 'sf-1', secret: madeUpKey, uri: 'otpauth://totp/x', qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg>' } }];
        document.getElementById('sfCurPw').value = 'the-right-password';
        document.getElementById('sfAddTotpBtn').click();
        await until(() => !document.getElementById('sfTotpBox').hidden);
        ok('starting again clears the reason', document.getElementById('sfBoxErr').textContent === '');
        window.__override['/v1/second-factor'] = { ...none, need: 'yes', methods: ['totp', 'backup'], backupCodes: 2, factors: [{ id: 'sf-1', kind: 'totp', createdAt: new Date().toISOString() }] };
        document.getElementById('sfTotpCode').value = '123456';
        document.getElementById('sfTotpConfirmBtn').click();
        await until(() => backupDlg.open);
        eq('the confirm', calls('POST', /\/totp\/confirm$/).pop().body, { id: 'sf-1', code: '123456' });
        ok('both backup codes are shown', document.getElementById('backupCodes').textContent.includes('AAAA-BBBB-CCCC') && document.getElementById('backupCodes').textContent.includes('DDDD-EEEE-FFFF'));
        ok('Done waits for "I have saved them"', document.getElementById('backupDone').disabled);
        document.getElementById('backupSaved').click();
        document.getElementById('backupDone').click();
        await until(() => !backupDlg.open && document.getElementById('sfList').textContent.includes('Authenticator app'));
        ok('the codes are gone from the page', document.getElementById('backupCodes').textContent === '');
        ok('the password box is cleared', document.getElementById('sfCurPw').value === '');
        ok('the secret is gone from the page', document.getElementById('sfTotpSecret').textContent === '' && document.getElementById('sfTotpBox').hidden);
        ok('backup codes can now be remade', !document.getElementById('sfBackupBtn').hidden);
        ok('it says how many are left', document.getElementById('sfStatus').textContent.includes('2 backup codes left'));
        // Removing asks first, and sends the proof.
        window.__confirmAnswer = false;
        document.querySelector('#sfList .sfRemove').click(); await sleep(150);
        eq('declined: nothing removed', calls('DELETE', /\/v1\/second-factor\//).length, 0);
        window.__confirmAnswer = true;
        document.getElementById('sfCurPw').value = 'the-right-password';
        document.querySelector('#sfList .sfRemove').click();
        const del = await until(() => calls('DELETE', /\/v1\/second-factor\/sf-1$/)[0]);
        eq('the removal carries the password', del.body, { current: 'the-right-password' });
        await until(() => document.getElementById('toastBox').textContent === 'Removed');
        // An app still being added when a factor is removed: the server cancelled it, so its box closes and says so (HB-0375).
        window.__override['/v1/second-factor'] = { ...none, need: 'yes', methods: ['totp', 'backup'], backupCodes: 2, factors: [{ id: 'sf-1', kind: 'totp', createdAt: new Date().toISOString() }, { id: 'sf-2', kind: 'passkey', label: 'A key', createdAt: new Date().toISOString() }] };
        await loadSecondFactor();
        window.__answer['POST /v1/second-factor/totp'] = [{ body: { id: 'sf-3', secret: madeUpKey, uri: 'otpauth://totp/x', qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg>' } }];
        document.getElementById('sfCurPw').value = 'the-right-password';
        document.getElementById('sfAddTotpBtn').click();
        await until(() => !document.getElementById('sfTotpBox').hidden);
        document.getElementById('sfTotpCode').value = '222';
        document.getElementById('sfCurPw').value = 'the-right-password';
        document.querySelector('#sfList .sfRemove[data-id="sf-2"]').click();
        await until(() => calls('DELETE', /\/v1\/second-factor\/sf-2$/)[0]);
        await until(() => document.getElementById('sfTotpBox').hidden);
        ok('removing a factor closes the box of an app being added', document.getElementById('sfTotpSecret').textContent === '' && document.getElementById('sfTotpQr').innerHTML === '' && document.getElementById('sfTotpCode').value === '');
        ok('and says the setup was cancelled: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('cancelled the authenticator app'));
      } finally {
        delete window.__override['/v1/second-factor']; delete window.__override['/v1/public-access'];
        window.__answer = {}; window.__confirmAnswer = true;
        if (backupDlg.open) closeBackupCodes();
        if (aiDlg.open) aiDlg.close();
      }
    },
    reachSwitch: async () => {
      const guards = (invited) => [
        { id: 'auth-mode', letter: 'a', title: 'A sign-in per person', ok: true, detail: 'ok' },
        { id: 'second-factor', letter: 'b', title: 'A second factor for everyone with owner rights', ok: true, detail: 'ok' },
        { id: 'invited-only', letter: 'c', title: 'Only invited people', ok: invited, detail: invited ? 'ok' : 'The "Only invited people" switch is off.', fix: invited ? undefined : 'Turn it on.' },
        { id: 'auto-upgrade', letter: 'i', title: 'Automatic upgrades on the stable channel', ok: true, detail: 'ok' },
      ];
      const off = (invited, guests = false) => ({ on: false, serving: false, url: null, invitedOnly: invited, safeguards: guards(invited), failing: invited ? [] : ['invited-only'], confirmText: 'This makes your sign-in page reachable from the internet.',
        guestsWithoutSecondFactor: guests, guestsConfirmText: 'This lets chat-only guests use the public address with their password alone.',
        withoutSecondFactor: [{ name: 'sam', chatOnlyGuest: false }, { name: 'gran', chatOnlyGuest: true }] });
      const on = { on: true, serving: true, url: 'https://box.example.com:8443', invitedOnly: true, safeguards: guards(true), failing: [], turnedOn: true };
      const savedConfig = appConfig;
      window.__override['/v1/public-access'] = off(false);
      window.__override['/v1/second-factor'] = { factors: [], backupCodes: 0, need: 'no', methods: [], localAccount: false, passkeyAddress: null, passkeyHere: false };
      const before = window.__calls.length;
      try {
        await openAiDlg('access');
        await until(() => !document.getElementById('reachBox').hidden && document.querySelectorAll('.reachCheck').length === 4);
        ok('it starts off, and says so', document.getElementById('reachStatus').textContent.startsWith('Off.'));
        const row = document.querySelector('.reachCheck[data-id="invited-only"]');
        ok('the missing safeguard is marked, with why: ' + row.textContent, row.dataset.ok === '0' && row.textContent.includes('✗') && row.textContent.includes('switch is off'));
        eq('the others are ticked', [...document.querySelectorAll('.reachCheck[data-ok="1"]')].length, 3);
        ok('it cannot be turned on while a safeguard is off', document.getElementById('reachOnBtn').disabled);
        ok('no address and no Off button while off', document.getElementById('reachAddress').hidden && document.getElementById('reachOffBtn').hidden);
        // The "Only invited people" switch.
        window.__answer = { 'POST /v1/public-access/invited-only': [{ body: off(true) }] };
        document.getElementById('reachInvited').click();
        const inv = await until(() => calls('POST', /\/v1\/public-access\/invited-only$/)[0]);
        eq('the switch', inv.body, { on: true });
        await until(() => !document.getElementById('reachOnBtn').disabled);
        // Who has no second factor yet is named, with what to do about it.
        const none = document.getElementById('reachNoFactor');
        ok('people without a second factor are named: ' + none.textContent, !none.hidden && none.textContent.includes('sam, gran') && none.textContent.includes('reset link'));
        // The guest switch: off, with a plain warning; turning it on asks first; a "no" changes nothing.
        const guests = document.getElementById('reachGuests');
        ok('guests are not exempt unless the owner says so', !guests.checked);
        ok('the warning is plain: ' + document.getElementById('reachGuestsWarn').textContent, document.getElementById('reachGuestsWarn').textContent.includes('password alone') && document.getElementById('reachGuestsWarn').textContent.includes('anyone on the internet'));
        window.__confirmAnswer = false; window.__confirms.length = 0;
        guests.click(); await sleep(150);
        ok('it asks first: ' + window.__confirms[0], (window.__confirms[0] || '').includes('password alone') && window.__confirms[0].includes('Everyone else'));
        ok('declined: unticked, nothing sent', !guests.checked && calls('POST', /\/v1\/public-access\/guests$/).length === 0);
        window.__confirmAnswer = true;
        window.__answer = { 'POST /v1/public-access/guests': [{ body: off(true, true) }, { body: off(true, false) }] };
        guests.click();
        const g = await until(() => calls('POST', /\/v1\/public-access\/guests$/)[0]);
        eq('the guest switch, confirmed', g.body, { on: true, confirm: true });
        await until(() => none.textContent.includes('Let in with a password alone'));
        ok('it says who is let in, and who is still stopped: ' + none.textContent, /No second factor yet:\s*sam\./.test(none.textContent) && /chat only\):\s*gran\./.test(none.textContent));
        guests.click(); // off again: no question for tightening
        await until(() => calls('POST', /\/v1\/public-access\/guests$/).length === 2);
        eq('off again', calls('POST', /\/v1\/public-access\/guests$/)[1].body.on, false);
        await until(() => !none.textContent.includes('Let in with a password alone'));
        // Turning it on asks first, in plain words; a "no" does nothing.
        window.__confirmAnswer = false; window.__confirms.length = 0;
        document.getElementById('reachOnBtn').click(); await sleep(150);
        ok('the question says what it does: ' + window.__confirms[0], (window.__confirms[0] || '').includes('This makes your sign-in page reachable from the internet.') && window.__confirms[0].includes('Anyone on the internet'));
        eq('declined: nothing asked of the server', calls('POST', /\/v1\/public-access\/on$/).length, 0);
        // The server refuses and says why: shown, with Tailscale's link.
        window.__confirmAnswer = true;
        window.__answer = { 'POST /v1/public-access/on': [
          { status: 409, body: { error: 'Tailscale Funnel is not ready: This machine is not allowed to use Funnel yet.', missing: [{ what: 'This machine is not allowed to use Funnel yet.', fix: 'Add the funnel node attribute.' }], link: 'https://login.tailscale.com/f/funnel?node=abc' } },
          { body: on } ] };
        document.getElementById('reachOnBtn').click();
        await until(() => document.getElementById('reachErr').textContent.includes('not allowed to use Funnel'));
        ok('Tailscale\'s link is offered', !!document.querySelector('#reachErr a[href="https://login.tailscale.com/f/funnel?node=abc"]'));
        ok('still off', document.getElementById('reachStatus').textContent.startsWith('Off.'));
        // And then it works.
        window.__override['/v1/public-access'] = on;
        document.getElementById('reachOnBtn').click();
        await until(() => document.getElementById('reachStatus').textContent.startsWith('On.'));
        eq('the request confirms', calls('POST', /\/v1\/public-access\/on$/).pop().body, { confirm: true });
        ok('the address is shown: ' + document.getElementById('reachAddress').textContent, !document.getElementById('reachAddress').hidden && document.getElementById('reachAddress').textContent.includes('https://box.example.com:8443'));
        ok('with its QR code', !!document.querySelector('#reachAddress img[src^="/v1/public-access/qr.svg"]'));
        const copy = document.querySelector('#reachAddress button');
        ok('Copy reads the address from a data attribute, not from a script string', copy.dataset.copy === 'https://box.example.com:8443' && copy.getAttribute('data-on-click') === 'copyAndSay' && !(copy.getAttribute('data-on-click-args') || '').includes('box.example.com'));
        ok('On is replaced by Off', document.getElementById('reachOnBtn').hidden && !document.getElementById('reachOffBtn').hidden);
        ok('the invited-only switch is locked while on', document.getElementById('reachInvited').disabled);
        // The record, with a sign-out for whoever signed in.
        window.__override['/v1/security/log'] = { entries: [
          { id: 2, at: new Date().toISOString(), kind: 'public.signin', ownerId: 'acct-9', who: 'sam', detail: { from: '203.0.113.7', device: 'Chrome on Android', newDevice: true } },
          { id: 1, at: new Date().toISOString(), kind: 'public.on', who: 'casey', detail: { url: 'https://box.example.com:8443' } } ] };
        document.getElementById('reachLogBtn').click();
        const out = await until(() => byText('#reachLog button', 'Sign out everywhere'));
        ok('the record reads in plain words: ' + document.getElementById('reachLog').textContent, document.getElementById('reachLog').textContent.includes('Signed in') && document.getElementById('reachLog').textContent.includes('Chrome on Android') && document.getElementById('reachLog').textContent.includes('Public access turned on'));
        out.click();
        await until(() => calls('POST', /\/v1\/security\/sign-out\/acct-9$/)[0]);
        // Off asks too, then undoes it.
        window.__override['/v1/public-access'] = off(true);
        window.__confirms.length = 0;
        document.getElementById('reachOffBtn').click();
        await until(() => calls('POST', /\/v1\/public-access\/off$/)[0]);
        ok('off asked first', (window.__confirms[0] || '').includes('Turn off public access?'));
        await until(() => document.getElementById('reachStatus').textContent.startsWith('Off.') && document.getElementById('reachAddress').hidden);
        // At the public address itself the switch is not offered at all.
        appConfig = { ...appConfig, publicAddress: true };
        await loadReach();
        ok('hidden at the public address', document.getElementById('reachBox').hidden);
        void before;
      } finally {
        appConfig = savedConfig;
        for (const k of ['/v1/public-access', '/v1/second-factor', '/v1/security/log']) delete window.__override[k];
        window.__answer = {}; window.__confirmAnswer = true;
        if (aiDlg.open) aiDlg.close();
      }
    },
    secondFactorMissing: async () => {
      // At the public address with a password and no second factor, and no link behind the sign-in: told plainly, once.
      const block = document.getElementById('sfBlock');
      const text = 'This Hatchabot asks for a second factor at the public address, and your account has none yet. Ask whoever runs this Hatchabot for a reset link and add one right after using it, or add one at the private address (Settings → You → Second factor).';
      try {
        window.__answer = {
          'POST /v1/second-factor/totp': [{ status: 403, body: { error: 'Your password alone cannot add your first second factor at this address.', secondFactor: 'enrol-link' } }],
          'GET /v1/hosts': [{ status: 403, body: { error: text, secondFactor: 'enrol-link' } }, { status: 403, body: { error: 'again', secondFactor: 'enrol-link' } }],
        };
        ok('nothing shown before', block.hidden);
        await api('/v1/second-factor/totp', { method: 'POST', body: {} }).catch(() => {});
        ok('the enrolment form\'s own refusal stays in the form', block.hidden);
        const failed = await api('/v1/hosts').then(() => '', (e) => e.message);
        eq('the call fails with the reason', failed, text);
        ok('and the page says what to do: ' + block.textContent, !block.hidden && block.textContent.includes('reset link') && block.textContent.includes('private address'));
        ok('with a way out', !!byText('#sfBlock button', 'Sign out'));
        await api('/v1/hosts').catch(() => {});
        ok('said once, not replaced by every later refusal', block.textContent.includes('reset link') && !block.textContent.includes('again'));
      } finally {
        window.__answer = {};
        block.hidden = true; block.innerHTML = '';
      }
    },
    passwordChangeNeedsFactor: async () => {
      // HB-0453: at the public address with no second factor, Settings → You explains instead of offering a form the gate refuses.
      const was = { authMode: appConfig.authMode };
      const words = 'Your account has no second factor, so its password cannot be changed at this address: whoever had only your password could otherwise lock you out. Change it at the private address (at home), or ask whoever runs this Hatchabot for a reset link.';
      const base = { factors: [], backupCodes: 0, need: 'missing', ownerRights: false, methods: [], localAccount: true, passkeyAddress: 'https://box.example.com', passkeyHere: false };
      window.__override['/v1/local-accounts/me'] = { id: 'la-2', username: 'sam', hostOwner: false };
      window.__override['/v1/public-access'] = { on: true, serving: true, safeguards: [], failing: [], invitedOnly: false };
      try {
        appConfig.authMode = 'accounts';
        window.__override['/v1/second-factor'] = { ...base, publicAddress: true, passwordRefused: words };
        await openAiDlg('access');
        await until(() => !document.getElementById('acctSelf').hidden && !document.getElementById('acctPwRefused').hidden);
        ok('the form is not offered', document.getElementById('acctPwForm').hidden);
        eq('the page says what to do instead', document.getElementById('acctPwRefused').textContent, words);
        ok('the recovery-code form is still there', !!byText('#acctSelf button', 'Make a new code'));
        aiDlg.close();
        // At home (no refusal in the answer): the form, and no explanation.
        window.__override['/v1/second-factor'] = { ...base, publicAddress: false };
        await openAiDlg('access');
        await until(() => !document.getElementById('sfBox').hidden && !document.getElementById('acctPwForm').hidden);
        ok('at home the form is back', document.getElementById('acctPwRefused').hidden && !!byText('#acctPwForm button', 'Change'));
      } finally {
        appConfig.authMode = was.authMode;
        for (const k of ['/v1/second-factor', '/v1/public-access', '/v1/local-accounts/me']) delete window.__override[k];
        document.getElementById('acctPwForm').hidden = false; document.getElementById('acctPwRefused').hidden = true;
        if (aiDlg.open) aiDlg.close();
      }
    },
    secondFactorPrompt: async () => {
      window.__override['/v1/second-factor'] = { factors: [{ id: 'sf-1', kind: 'totp' }], backupCodes: 3, need: 'yes', methods: ['totp', 'backup'], passkeyHere: false };
      try {
        // A sensitive call at the public address is answered "second factor again": the page asks, then repeats the call.
        window.__answer = {
          'POST /v1/cli-tokens': [{ status: 401, body: { error: 'second factor required', secondFactor: 'step-up' } }, { status: 201, body: { id: 't1', token: 'made-up-token' } }],
          'POST /v1/second-factor/verify': [{ status: 401, body: { error: 'That code is not right.' } }, { body: { ok: true, method: 'totp' } }],
        };
        const before = calls('POST', /\/v1\/cli-tokens$/).length;
        const pending = api('/v1/cli-tokens', { method: 'POST', body: { label: 'x' } });
        await until(() => sfDlg.open);
        ok('it says why it is asking', document.getElementById('sfDlgTitle').textContent === 'Confirm it is you' && document.getElementById('sfDlgLede').textContent.includes('sensitive'));
        ok('no sign-in screen behind it', !loginDlg.open);
        await until(() => document.getElementById('sfCodeLabel').textContent.includes('authenticator app'));
        ok('no passkey button when there is no passkey here', document.getElementById('sfPasskeyRow').hidden);
        document.getElementById('sfCode').value = '111111';
        document.getElementById('sfCodeBtn').click();
        await until(() => document.getElementById('sfErr').textContent.includes('not right'));
        ok('a wrong code keeps the prompt', sfDlg.open);
        document.getElementById('sfCode').value = '654321';
        document.getElementById('sfCodeBtn').click();
        const out = await pending;
        eq('the original call went through after it', out, { id: 't1', token: 'made-up-token' });
        eq('it was made exactly twice', calls('POST', /\/v1\/cli-tokens$/).length - before, 2);
        eq('the code was sent', calls('POST', /\/second-factor\/verify$/).pop().body, { code: '654321' });
        ok('the prompt closed', !sfDlg.open);
        // Cancel: the call fails with a plain reason, and nothing loops.
        window.__answer = { 'POST /v1/cli-tokens': [{ status: 401, body: { error: 'second factor required', secondFactor: 'step-up' } }] };
        const second = api('/v1/cli-tokens', { method: 'POST', body: { label: 'y' } }).then(() => 'went through', (e) => e.message);
        await until(() => sfDlg.open);
        byText('#sfDlg button', 'Cancel').click();
        eq('cancelled', await second, 'The second factor was not given.');
        ok('closed, and no sign-in screen for a step-up', !sfDlg.open && !loginDlg.open);
        // An owner with no second factor is told where to add one (a 403, not a prompt).
        window.__answer = { 'POST /v1/cli-tokens': [{ status: 403, body: { error: 'Your account has owner rights and no second factor. Add one at the private address.', secondFactor: 'missing' } }] };
        const third = await api('/v1/cli-tokens', { method: 'POST', body: {} }).then(() => 'went through', (e) => e.message);
        ok('told, not prompted: ' + third, third.includes('no second factor') && !sfDlg.open);
      } finally {
        delete window.__override['/v1/second-factor'];
        window.__answer = {};
        if (sfDlg.open) sfDlg.close();
      }
    },
    rawFetchSecondFactor: async () => {
      // Files up and down go by fetch(), not api(): they ask for the second factor too, then go again (review, 2026-10-09).
      window.__override['/v1/second-factor'] = { factors: [{ id: 'sf-1', kind: 'totp' }], backupCodes: 3, need: 'yes', methods: ['totp', 'backup'], passkeyHere: false };
      const STEP = { status: 401, body: { error: 'second factor required', secondFactor: 'step-up' } };
      const pub = appConfig.publicAddress;
      const realSave = saveFromServer;
      let archive;
      const cancel = () => byText('#sfDlg button', 'Cancel').click();
      try {
        // An upload: asked, given, sent again.
        window.__answer = { 'PUT /v1/agents/a1/fs/file': [STEP, { status: 200, body: { ok: true } }] };
        const before = calls('PUT', /\/fs\/file$/).length;
        await withSecondFactor('upload', () => v2UploadFiles('a1', '', [new File(['made-up'], 'notes.txt')]), () => sfDone());
        eq('the upload was sent again after the prompt', calls('PUT', /\/fs\/file$/).length - before, 2);
        // The agent's download: asked; Cancel stops it with a plain reason.
        window.__confirmAnswer = true;
        window.__answer = { 'GET /v1/agents/a1/backup': [STEP] };
        await withSecondFactor('backup', () => downloadAgent('a1', 'Test Agent'), cancel);
        ok('cancelled, said: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('The second factor was not given'));
        // Share (saveFromServer) and an import ask too.
        window.__answer = { 'GET /v1/agents/a1/export': [STEP] };
        await withSecondFactor('share', () => saveFromServer('/v1/agents/a1/export', 'agent-template.json'), cancel);
        window.__answer = { 'POST /v1/agents/import': [STEP] };
        await withSecondFactor('import', () => importAgentFile(new File(['not gzip'], 'x.hatchabot')), cancel);
        // A folder's .tar.gz link at the public address is fetched (so it can ask); elsewhere it is a plain link.
        const a = Object.assign(document.createElement('a'), { href: '/v1/agents/a1/fs/archive?path=' });
        let prevented = false; const ev = { preventDefault: () => { prevented = true; } };
        appConfig.publicAddress = false;
        ok('a plain link at the private address', sfLink(ev, a, 'f.tar.gz') === true && !prevented);
        appConfig.publicAddress = true;
        window.__answer = { 'GET /v1/agents/a1/fs/archive': [STEP] };
        saveFromServer = (...args) => (archive = realSave(...args));
        await withSecondFactor('archive', () => {
          ok('fetched at the public address', sfLink(ev, a, 'f.tar.gz') === false && prevented);
          ok('the link started its download', !!archive);
          return archive;
        }, cancel);
        ok('the archive link was asked for once', calls('GET', /\/fs\/archive$/).length >= 1);
      } finally {
        sfDrop();
        await Promise.allSettled([archive]);
        saveFromServer = realSave;
        appConfig.publicAddress = pub;
        delete window.__override['/v1/second-factor'];
        window.__answer = {};
      }
    },
    importPeekBounded: async () => {
      // R24 (v2.166.0): the import's template peek decompressed EVERY .hatchabot file in full, a
      // full copy's inlined volume (up to 256 MB) included — a frozen desktop, a dead phone tab —
      // before the upload began. It reads only enough to tell a template from a copy now.
      const gzipFile = async (json, name) => new File([await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'))).blob()], name);
      // Counts the bytes that come OUT of the page's DecompressionStream.
      const Real = window.DecompressionStream;
      let out = 0;
      window.DecompressionStream = class { constructor(f) { const real = new Real(f); const count = new TransformStream({ transform(chunk, c) { out += chunk.byteLength; c.enqueue(chunk); } }); this.writable = real.writable; this.readable = real.readable.pipeThrough(count); } };
      try {
        // A full copy: a manifest with a large "volume" inlined — 12 MB of made-up text that, like a
        // real one (base64 of a gzipped tar), gzip cannot shrink (a random 64 KB block, past its window).
        let block = ''; while (block.length < 65536) block += Math.random().toString(36).slice(2);
        const big = await gzipFile('{"format":"hatchabot-export","version":1,"agent":{"name":"Test Agent"},"state":"' + block.repeat(192) + '"}', 'test-agent.hatchabot');
        ok('the made-up copy is several MB, compressed too: ' + big.size, big.size > 6 * 1048576);
        window.__answer = { 'POST /v1/agents/import': [{ status: 200, body: { kind: 'copy', name: 'Test Agent' } }] };
        const before = calls('POST', /\/v1\/agents\/import$/).length;
        await importAgentFile(big);
        const sent = calls('POST', /\/v1\/agents\/import$/).slice(before);
        eq('the copy was uploaded, once', sent.length, 1);
        ok('uploaded as the file itself, no setup values: ' + sent[0].url, sent[0].body instanceof File && !/values=/.test(sent[0].url));
        // A full copy comes back with its own bot, so it never asks for none (the server refuses that).
        ok('a copy keeps its bot: ' + sent[0].url, !/telegram=/.test(sent[0].url));
        ok('only the start of it was decompressed in the tab: ' + out + ' bytes', out > 0 && out < 4 * 1048576);
        // A template with setup fields still opens the form, and its answers ride the request.
        out = 0;
        const tpl = await gzipFile(JSON.stringify({ format: 'hatchabot-template', version: 1, agent: { name: 'Homework Helper' }, files: {}, parameters: [{ key: 'subject', label: 'Subject', type: 'text', required: true }] }), 'homework-helper.template.hatchabot');
        window.__answer = { 'POST /v1/agents/import': [{ status: 200, body: { kind: 'template', name: 'Homework Helper' } }] };
        await until(() => !paramFormDlg.open && paramFormResolve === null); await sleep(0);
        const imp = importAgentFile(tpl);
        await formOpened();
        document.getElementById('pfv-0').value = 'Algebra';
        submitParamForm();
        await imp;
        const t = calls('POST', /\/v1\/agents\/import$/).slice(before + 1);
        eq('the template was uploaded, once', t.length, 1);
        eq('with the answer in the body, ahead of the file', (await t[0].body.text()).split('\n')[0], JSON.stringify({ values: { subject: 'Algebra' } }));
        ok('the small template was read whole: ' + out, out > 100);
        eq('a template stands up an agent without a bot (Telegram off by default)', new URL(t[0].url, location.href).search, '?telegram=0');
        ok('said what was imported: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('Imported “Homework Helper”'));
        // A file that is not gzip at all is uploaded as it is, as before.
        window.__answer = { 'POST /v1/agents/import': [{ status: 400, body: { error: 'That is not a .hatchabot file.' } }] };
        await importAgentFile(new File(['not gzip'], 'x.hatchabot'));
        eq('the plain file was uploaded', calls('POST', /\/v1\/agents\/import$/).length - before, 3);
      } finally {
        window.DecompressionStream = Real;
        window.__answer = {};
        if (paramFormDlg.open) paramFormDlg.close();
      }
    },
    importKeepsOpenSetup: async () => {
      // Another import's asynchronous peek must not replace an existing copy's setup or strand its promise.
      const parameters = [{ key: 'topic', label: 'Topic', type: 'text', required: true }];
      const bytes = await new Response(new Blob([JSON.stringify({ format: 'hatchabot-template', version: 1, name: 'Later import', files: {}, parameters })]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
      const file = new File([bytes], 'later.hatchabot');
      let first, second, finishFirst, changed;
      try {
        first = collectParamValues(parameters, 'Current copy');
        finishFirst = paramFormResolve;
        $('pfv-0').value = 'Keep this answer';
        const before = calls('POST', /^\/v1\/agents\/import$/).length;
        // File reads/decompression use real work while Chrome advances its virtual
        // clock. Wait for completion or an actual replacement, never a timer that
        // can expire before the peek and release the first form underneath it.
        const replaced = new Promise(resolve => {
          changed = new MutationObserver(() => { if ($('paramFormName').textContent === 'Later import') resolve(); });
          changed.observe($('paramFormName'), { childList: true, characterData: true, subtree: true });
        });
        second = importAgentFile(file);
        await Promise.race([second, replaced]);
        eq('the active setup and its answer remain', [$('paramFormName').textContent, $('pfv-0').value], ['Current copy', 'Keep this answer']);
        await second;
        eq('the refused concurrent import uploaded nothing', calls('POST', /^\/v1\/agents\/import$/).length, before);
        submitParamForm();
        eq('the original caller receives its own answer', await first, { topic: 'Keep this answer' });
      } finally {
        changed?.disconnect();
        if (paramFormResolve || paramFormDlg.open) cancelParamForm();
        // Even a regression that replaced the callback must not strand the first
        // caller or let a late second import open its form in the next scenario.
        finishFirst?.(null);
        await Promise.allSettled([first, second]);
      }
    },
    importAnswersInBody: async () => {
      // HB-0093 (v2.170.0): the setup answers rode the request's address; about five full-length
      // (2,000-character) answers passed Node's 16 KB limit (a bare 431), and from v2.166.0 the page
      // refused them up front. They go in the body now, ahead of the file, so all of them are sent.
      const gzipFile = async (json, name) => new File([await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'))).blob()], name);
      const parameters = ['one', 'two', 'three', 'four', 'five'].map((k) => ({ key: k, label: 'Answer ' + k, type: 'text' }));
      const tpl = await gzipFile(JSON.stringify({ format: 'hatchabot-template', version: 1, agent: { name: 'Long Answers' }, files: {}, parameters }), 'long-answers.template.hatchabot');
      const before = calls('POST', /\/v1\/agents\/import$/).length;
      try {
        // The form settled from the scenario before (its close event is a queued task); a stale toast cleared.
        await until(() => !paramFormDlg.open && paramFormResolve === null); await sleep(0);
        document.getElementById('toastBox').textContent = '';
        window.__answer = { 'POST /v1/agents/import': [{ status: 201, body: { kind: 'template', name: 'Long Answers' } }] };
        const imp = importAgentFile(tpl);
        await formOpened();
        // Written answers: a space or a comma took three characters in the address.
        const prose = (n) => 'A made-up answer, written out in full sentences, as a person would. '.repeat(40).slice(0, n);
        for (let i = 0; i < 5; i++) document.getElementById('pfv-' + i).value = prose(2000);
        submitParamForm();
        await imp;
        const sent = calls('POST', /\/v1\/agents\/import$/).slice(before);
        eq('one request went', sent.length, 1);
        // No answers in the address: only the template's no-bot flag (Telegram off by default, 2026-11-07).
        eq('only the no-bot flag in the address', new URL(sent[0].url, location.href).search, '?telegram=0');
        eq('sent as an import with answers', sent[0].headers['content-type'], 'application/vnd.hatchabot.import');
        const bytes = new Uint8Array(await sent[0].body.arrayBuffer());
        const nl = bytes.indexOf(10);
        const head = JSON.parse(new TextDecoder().decode(bytes.subarray(0, nl)));
        eq('all five full answers in the body', Object.values(head.values).map((v) => v.length).join(','), '2000,2000,2000,2000,2000');
        eq('the file after them, whole', bytes.length - nl - 1, tpl.size);
        ok('no refusal, the import said: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('Imported “Long Answers”'));
      } finally {
        window.__answer = {};
        if (paramFormDlg.open) paramFormDlg.close();
      }
    },
    newDeviceNotice: async () => {
      const text = 'New sign-in to Hatchabot as sam: Chrome on Android, from about 203.0.113.x, 2026-10-01 12:00 UTC, through the public address. If they do not recognise it: Settings → Reach it from anywhere → sign sam out everywhere.';
      window.__override['/v1/security/notices'] = { notices: [{ id: 'sn-1', at: new Date().toISOString(), kind: 'new-device', aboutOwner: 'acct-9', text }], canSignOutOthers: true };
      try {
        await loadSecurityNotices();
        const el = document.getElementById('secNotice');
        ok('the notice is on the home screen: ' + el.textContent, !el.hidden && el.textContent.includes('New sign-in to Hatchabot as sam') && el.textContent.includes('Chrome on Android'));
        const out = byText('#secNotice button', 'Sign them out everywhere');
        ok('the owner can sign them out from it', !!out);
        out.click();
        await until(() => calls('POST', /\/v1\/security\/sign-out\/acct-9$/).length >= 1);
        window.__override['/v1/security/notices'] = { notices: [], canSignOutOthers: true };
        byText('#secNotice button', 'It was expected').click();
        await until(() => calls('POST', /\/v1\/security\/notices\/sn-1\/seen$/)[0]);
        await until(() => el.hidden);
        // About yourself: the action is your own "sign out on every device".
        window.__override['/v1/security/notices'] = { notices: [{ id: 'sn-2', at: new Date().toISOString(), kind: 'new-device', aboutOwner: 'me', text: 'New sign-in to Hatchabot as casey: Safari on iOS. If this was not you: change your password and choose "Sign out on every device".' }], canSignOutOthers: false };
        await loadSecurityNotices();
        ok('your own notice offers your own sign-out', !!byText('#secNotice button', 'Sign out on every device') && !byText('#secNotice button', 'Sign them out'));
      } finally {
        delete window.__override['/v1/security/notices'];
        document.getElementById('secNotice').hidden = true;
      }
    },
    swapAllowance: async () => {
      // Compressed swap beside the memory cap (agent sheet → Advanced → Runtime), and in Hosts → Defaults.
      const list = await (await fetch('/v1/agents')).json();
      const set = (over) => { window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, memoryCapEffective: '3g', swapAllowanceDefault: 'off', ...over } : a); };
      const status = () => document.getElementById('swapStatus').textContent;
      try {
        set({ swapAllowanceEffective: 'off', swapInEffect: 'off' });
        await refresh(false);
        openV2Agent('a1', 'advanced');
        const sel = await until(() => document.getElementById('editSwapAllowance'));
        const vals = [...sel.options].map((o) => o.value);
        ok('it offers inherit, off and sizes up to the 3 GB cap only: ' + vals, vals[0] === '' && vals.includes('off') && vals.includes('2g') && vals.includes('3g') && !vals.includes('4g'));
        ok('the inherited choice names the machine setting: ' + sel.options[0].textContent, sel.options[0].textContent.includes("the machine's: off"));
        ok('says it has no swap: ' + status(), status().includes('No swap'));
        sel.value = '2g';
        document.getElementById('swapSaveBtn').click();
        const p = await until(() => calls('PATCH', /\/v1\/agents\/a1$/).find((c) => c.body && 'swapAllowance' in c.body));
        eq('the swap allowance', p.body, { swapAllowance: '2g' });
        v2Close();
        // In effect, with some of it in swap now.
        set({ swapAllowance: '2g', swapAllowanceEffective: '2g', swapInEffect: '2g', swapBytes: 600 * 1048576 });
        await refresh(false);
        openV2Agent('a1', 'advanced');
        await until(() => document.getElementById('editSwapAllowance').value === '2g');
        ok('in effect, and how much is in swap: ' + status(), status().includes('Up to 2 GB of compressed swap') && status().includes('600 MB in swap now'));
        v2Close();
        // Allowed, but this machine has no compressed swap: withheld, with the fix.
        set({ swapAllowance: '2g', swapAllowanceEffective: '2g', swapInEffect: 'off', swapWithheld: 'This machine swaps to disk only.', swapFix: 'sudo scripts/enable-compressed-swap.sh' });
        await refresh(false);
        openV2Agent('a1', 'advanced');
        await until(() => status().includes('⚠'));
        ok('withheld, says why and the fix: ' + status(), status().includes('not given') && status().includes('disk only') && status().includes('enable-compressed-swap.sh'));
        document.getElementById('editSwapAllowance').value = 'off';
        document.getElementById('swapSaveBtn').click();
        await until(() => calls('PATCH', /\/v1\/agents\/a1$/).find((c) => c.body && c.body.swapAllowance === 'off'));
        v2Close();
        // The machine's setting, with the note on whether this machine compresses swap.
        window.__override['/v1/machine-defaults'] = { defaults: [
          { key: 'agentSwap', label: 'Compressed swap per agent', help: 'h', applies: 'now', fallback: 'off', value: 'off', set: false, note: 'This machine compresses swap: zswap (zstd, zsmalloc, pool ≤ 20%) in front of /swap.img · nothing stored yet.' },
          { key: 'engineMemory', label: 'Memory for the memory search service', help: 'h', applies: 'now', fallback: '2g', value: '2g', set: false } ] };
        window.__answer = { 'PUT /v1/machine-defaults': [{ status: 200, body: { default: { key: 'agentSwap', value: '2g' }, applied: 3 } }] };
        await openAiDlg('hosts');
        const input = await until(() => document.getElementById('md-agentSwap'));
        ok('the note shows: ' + (document.getElementById('md-note-agentSwap')?.textContent || ''), (document.getElementById('md-note-agentSwap')?.textContent || '').includes('zswap (zstd'));
        input.value = '2g';
        input.parentElement.querySelector('button').click();
        const put = await until(() => calls('PUT', /\/v1\/machine-defaults$/).find((c) => c.body && c.body.key === 'agentSwap'));
        eq('the machine setting', put.body, { key: 'agentSwap', value: '2g' });
        await until(() => document.getElementById('toastBox').textContent.includes('applied to 3 agents'));
        // An agent whose volume is gone took neither: said by name, not left out (HB-0373).
        window.__answer = { 'PUT /v1/machine-defaults': [{ status: 200, body: { default: { key: 'agentSwap', value: '3g' }, applied: 1, volumeGone: ['Kitchen'] } }] };
        input.value = '3g';
        input.parentElement.querySelector('button').click();
        await until(() => document.getElementById('toastBox').textContent.includes('Not on Kitchen'));
        ok('a gone volume is named: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('the volume is gone'));
        // Saved, but the memory search service did not restart: said, not "applied to 1 service" (HB-0937).
        window.__answer = { 'PUT /v1/machine-defaults': [{ status: 200, body: { default: { key: 'engineMemory', value: '3g' }, applied: 0, notApplied: "The memory search service did not restart: Couldn't stop the memory search service. Try again in a moment. It may keep its old memory, or be off, until it next starts: Hatchabot tries again within about 5 minutes, and at its own next start. To do it now, press Restart under Settings → Hosts → Memory search service (Start, if it shows Start)." } }] };
        const engine = document.getElementById('md-engineMemory');
        engine.value = '3g';
        engine.parentElement.querySelector('button').click();
        await until(() => document.getElementById('toastBox').textContent.includes('did not restart'));
        ok('a failed restart is said: ' + document.getElementById('toastBox').textContent, !document.getElementById('toastBox').textContent.includes('applied to'));
        aiDlg.close();
        window.__answer = { 'PATCH /v1/agents/a1': [{ status: 200, body: { id: 'a1', filesCapPending: 'The limit is saved, but it could not be written to the agent. Its volume is gone.' } }] };
        await v2SetAgentPolicy('a1', { filesMaxMb: 5 });
        ok('the file limit says so too', document.getElementById('toastBox').textContent.includes('could not be written'));
      } finally {
        try { v2Close(); } catch {}
        window.__answer = {};
        delete window.__override['/v1/agents']; delete window.__override['/v1/machine-defaults'];
        await refresh(false);
      }
    },
    // A new default model for future agents only (Chris, 2026-10-03): no agent ticked is a real choice.
    defaultModelNewOnly: async () => {
      const onProfile = [
        { id: 'a1', name: 'Homework Helper', aiProfileId: 'p1', model: null, modelOverride: null, state: 'RUNNING' },
        { id: 'a2', name: 'Tax Helper', aiProfileId: 'p1', model: 'claude-opus-5', modelOverride: 'claude-opus-5', state: 'RUNNING' },
      ];
      try {
        openApplyModel('p1', 'claude-haiku-4-5', [], onProfile, 'Claude token');
        await until(() => applyModelDlg.open);
        ok('the dialog says new agents start on it: ' + applyModelDlg.textContent, applyModelDlg.textContent.includes('New agents on') && applyModelDlg.textContent.includes('leave every box empty'));
        toggleApplyAll(false);
        const btn = document.getElementById('applyModelBtn');
        ok('with none ticked the button still works', !btn.disabled);
        eq('and says what it does', btn.textContent, 'Save for new agents only');
        btn.click();
        const c = await until(() => calls('POST', /\/v1\/ai-profiles\/p1\/apply-default-model$/).pop());
        eq('no agent is switched', c.body.apply, []);
        eq('the new default', c.body.model, 'claude-haiku-4-5');
        await until(() => document.getElementById('toastBox').textContent.includes('for new agents'));
        ok('the toast says existing agents keep theirs', document.getElementById('toastBox').textContent.includes('Existing agents keep their models'));
        // One ticked: the button names it.
        openApplyModel('p1', 'claude-haiku-4-5', [], onProfile, 'Claude token');
        await until(() => applyModelDlg.open);
        eq('one ticked by default (the follower, not the pinned one)', document.getElementById('applyModelBtn').textContent, 'Save, and switch 1');
        // Its volume is gone: not "next rebuild", which would make a fresh, empty one (HB-0373).
        window.__answer = { 'POST /v1/ai-profiles/p1/apply-default-model': [{ body: { applied: 1, held: 1, live: 0, staged: 0, volumeGone: 1 } }] };
        document.getElementById('applyModelBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('its volume is gone'));
        ok('a gone volume is not told to rebuild', !document.getElementById('toastBox').textContent.includes('next rebuild'));
        openApplyModel('p1', 'claude-haiku-4-5', [], onProfile, 'Claude token');
        await until(() => applyModelDlg.open);
        // The server held it back: its runtime is too old for the model on a plan (HB-0232).
        window.__answer = { 'POST /v1/ai-profiles/p1/apply-default-model': [{ body: { applied: 0, held: 2, live: 0, staged: 0, notSwitched: [{ id: 'a1', name: 'Homework Helper', reason: 'too old' }] } }] };
        document.getElementById('applyModelBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('not switched'));
        ok('the toast names the agent that was not switched and why: ' + document.getElementById('toastBox').textContent,
          document.getElementById('toastBox').textContent.includes('not switched: Homework Helper (its runtime is too old for claude-haiku-4-5'));
        // Other accounts' followers held the same way are counted, not named (HB-0245).
        document.getElementById('toastBox').textContent = '';
        openApplyModel('p1', 'claude-haiku-4-5', [], onProfile, 'Claude token');
        await until(() => applyModelDlg.open);
        toggleApplyAll(false);
        window.__answer = { 'POST /v1/ai-profiles/p1/apply-default-model': [{ body: { applied: 0, held: 2, live: 0, staged: 0, othersHeld: 2 } }] };
        document.getElementById('applyModelBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('other accounts'));
        ok('the toast counts the other accounts\' agents kept on their model: ' + document.getElementById('toastBox').textContent,
          document.getElementById('toastBox').textContent.includes('Existing agents keep their models. 2 agents of other accounts that follow this source were kept on their model: their runtimes are too old for claude-haiku-4-5 on a Claude plan.'));
        // A mixed result: each agent not switched with its own reason, and other accounts' agents too old or never checked (HB-1342).
        document.getElementById('toastBox').textContent = '';
        openApplyModel('p1', 'claude-haiku-4-5', [], onProfile, 'Claude token');
        await until(() => applyModelDlg.open);
        window.__answer = { 'POST /v1/ai-profiles/p1/apply-default-model': [{ body: { applied: 0, held: 3, live: 0, staged: 0, othersHeld: 3, othersUnchecked: 1, notSwitched: [
          { id: 'a1', name: 'Homework Helper', reason: 'too old', why: 'runtime' },
          { id: 'a2', name: 'Tax Helper', reason: 'its model was changed while this applied, and that choice stands', why: 'changed' },
          { id: 'a3', name: 'Garden Planner', reason: 'it joined this source while the new default was applied, too late to be checked, so it stays on what it runs', why: 'late' },
        ] } }] };
        document.getElementById('applyModelBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('not switched'));
        const mixed = document.getElementById('toastBox').textContent;
        ok('the too-old one is told to get a newer runtime: ' + mixed, mixed.includes('not switched: Homework Helper (its runtime is too old for claude-haiku-4-5 on a Claude plan — give it a newer runtime image first)'));
        ok('the one changed meanwhile keeps its choice, not told its runtime is too old', mixed.includes('not switched: Tax Helper (its model was changed while this applied, and that choice stands)') && !/Tax Helper[^)]*too old/.test(mixed));
        ok('the one that joined too late is said so', mixed.includes('not switched: Garden Planner (moved onto this source while this applied, too late to be checked: kept on what it runs)'));
        ok("other accounts' agents: too old and never checked, apart", mixed.includes('3 agents of other accounts that follow this source were kept on their model: 2 with a runtime too old for claude-haiku-4-5 on a Claude plan, 1 moved onto this source while this applied, too late to be checked.'));
      } finally { if (applyModelDlg.open) applyModelDlg.close(); }
    },
  });
