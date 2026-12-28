  Object.assign(T, {
    accountMenuWaitsForInstallAction: async () => {
      eq('click before the install script leaves the menu closed', window.__earlyAccountClick, [true, true]);
      $('v2AvatarBtn').click();
      try {
        ok('the registered menu opens', !$('v2AcctPop').hidden);
        byText('#v2AcctPop button', 'Install as an app').click();
        ok('Install closes the menu and opens its dialog', $('v2AcctPop').hidden && $('installDlg').open);
      } finally { if ($('installDlg').open) $('installDlg').close(); v2CloseAccount(); }
    },
    sheetClosesWhenInviteCleanupFails: async () => {
      const forget = forgetInvite;
      let failures = 0;
      try {
        for (const end of [pageSessionEnded, pageClearLast]) {
          forgetInvite = () => { failures++; throw new Error('synthetic invite cleanup failure'); };
          openV2Agent('a1', 'sharing');
          const session = sheetSession;
          ok('the agent sheet opened', $('v2AgentDlg').open && session.id === 'a1');
          end();
          ok('the sheet closed and cancelled pending work', !$('v2AgentDlg').open && session.lifetime.signal.aborted && !sheetSession);
          forgetInvite = forget; await loadMyAccount();
        }
        eq('invite cleanup failed on both paths', failures, 2);
      } finally { forgetInvite = forget; v2Close(); await loadMyAccount(); }
    },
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
      seenReply('a1');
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
      seenReply('a1');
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
      seenReply('a1');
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
      const prev = window.__reply;
      let first = true;
      window.__intercept('GET /v1/agents', async (input, init) => {
        const url = String(typeof input === 'string' ? input : input.url);
        if (url.split('?')[0] === '/v1/agents' && (!init || !init.method || init.method === 'GET') && first) {
          first = false;
          await sleep(400);
          return new Response(JSON.stringify([...list, { ...list[1], id: 'gone1', name: 'Deleted Agent' }]), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return prev(input, init);
      });
      try {
        const older = refresh(false);
        await sleep(20);
        await refresh(false);
        await older;
        ok('the older answer was dropped', !v2Find('gone1') && !tile('Deleted Agent'));
      } finally { window.__reply = prev; await refresh(false); }
    },
    staleMetaAndPairingDropped: async () => {
      // An older refresh's sources, machines or pairing knocks that land after a newer one's are dropped;
      // one no newer refresh read is still used (#228).
      const J = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
      const prev = window.__reply;
      const current = await (await fetch('/v1/ai-profiles')).json();
      const stale = [{ ...current[0], id: 'stale-p', name: 'Stale Source' }];
      let hold = null, release;
      window.__intercept(['GET /v1/ai-profiles', 'GET /v1/pending'], async (input, init) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        if (hold && path === hold.path && (!init || !init.method || init.method === 'GET')) {
          const h = hold; hold = null;
          await h.until;
          return J(h.body);
        }
        return prev(input, init);
      });
      const holdNext = (path, body) => { let r; hold = { path, body, until: window.__heldReply((ok) => { r = ok; }) }; release = r; };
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
      } finally { window.__reply = prev; if (release) release(); await refresh(true); }
    },
    inspectLateAnswer: async () => {
      // A file or transcript that lands after the dialog moved to another agent is dropped, as openInspect does (review, 2026-10-09).
      const prev = window.__reply;
      let release; const held = window.__heldReply((r) => { release = r; });
      const J = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
      window.__intercept(['GET /v1/agents/a1/inspect/file/NOTES.md', 'GET /v1/agents/a1/inspect/transcript', 'GET /v1/agents/a1/inspect', 'GET /v1/agents/a2/inspect'], async (input, init) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        if (path === '/v1/agents/a1/inspect/file/NOTES.md') { await held; return J({ content: 'from the first agent' }); }
        if (path === '/v1/agents/a1/inspect/transcript') { await held; return J({ turns: [{ role: 'user', text: 'a first-agent turn' }], totalTurns: 1 }); }
        if ((path === '/v1/agents/a1/inspect' || path === '/v1/agents/a2/inspect')) return J({ files: [], transcriptTurns: 0 });
        return prev(input, init);
      });
      try {
        await openInspect('a1', 'First');
        const file = loadInspectFile('NOTES.md');
        const chat = loadInspectChat();
        await openInspect('a2', 'Second');
        release(); await file; await chat;
        ok('the first agent\'s file is not shown for the second: ' + document.getElementById('inspFileBody').textContent, !document.getElementById('inspFileBody').textContent.includes('first agent'));
        ok('nor its conversation', !document.getElementById('inspChatBody').textContent.includes('first-agent turn'));
      } finally { window.__reply = prev; release(); if (inspectDlg.open) inspectDlg.close(); }
    },
    inspectEmptyMainSaysSo: async () => {
      // HB-0307: a main conversation found but emptied by a reset is said as that, not as no conversation at all.
      const prev = window.__reply;
      const J = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
      let tools = false;
      window.__intercept(['GET /v1/agents/a1/inspect', 'GET /v1/agents/a1/inspect/transcript'], async (input, init) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        if (path === '/v1/agents/a1/inspect/transcript') return J({ turns: [], sessionFile: 'sess-new', totalTurns: tools ? 451 : 0 });
        if (path === '/v1/agents/a1/inspect') return J({ files: [], transcriptTurns: 0 });
        return prev(input, init);
      });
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
      } finally { window.__reply = prev; if (inspectDlg.open) inspectDlg.close(); }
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
      window.__override['/v1/agents/a1/crons'] = { crons: [
        { id: 'c9', name: 'Daily lunch', scheduleExpr: '0 12 * * *', enabled: true, payloadKind: 'agentTurn', message: 'lunch', lastStatus: 'error', consecutiveErrors: 5, lastRunAtMs: now - 3600e3, nextRunAtMs: now + 3600e3 },
        { id: 'c8', name: 'Morning brief', scheduleExpr: '0 8 * * *', enabled: true, payloadKind: 'agentTurn', message: 'hi', lastStatus: 'ok', consecutiveErrors: 0, lastRunAtMs: now - 7200e3, nextRunAtMs: now + 7200e3, lastDelivered: true },
        { id: 'c7', name: 'Rent reminder', scheduleExpr: '0 9 1 * *', enabled: true, payloadKind: 'agentTurn', message: 'rent', lastStatus: 'ok', consecutiveErrors: 0, nextRunAtMs: now + 20 * 86400e3 }] };
      openV2Agent('a1', 'schedule');
      await until(() => scheduleSession?.tasks.some((c) => c.id === 'c9'));
      const rows = await until(() => { const r = [...document.querySelectorAll('#cronList .pair')]; return r.length === 3 ? r : null; });
      ok('the failing one says so: ' + rows[0].textContent.replace(/\s+/g, ' ').slice(0, 200), rows[0].querySelector('.chip.FAILED') && rows[0].textContent.includes('5 in a row') && rows[0].textContent.includes('next'));
      ok('the healthy one is ok: ' + rows[1].textContent.replace(/\s+/g, ' ').slice(0, 200), !rows[1].querySelector('.chip.FAILED') && rows[1].textContent.includes('last run ok'));
      // A next run weeks away says its date, not only its weekday (HB-2196).
      const day = (at) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric' });
      ok('one weeks away says its date: ' + rows[2].textContent.replace(/\s+/g, ' ').slice(0, 200), rows[2].textContent.includes(day(now + 20 * 86400e3)));
      ok('one within hours does not', !rows[1].textContent.includes(day(now + 7200e3)));
      v2Close(); delete window.__override['/v1/agents/a1/crons'];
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
      window.__answer['PATCH /v1/agents/a1/crons/c8'] = [{ body: { ok: true, notify: true } }, { body: { ok: true, notify: true } }];
      window.__answer['POST /v1/agents/a1/crons'] = [{ status: 201, body: { created: true, id: 'c10', notify: true } }];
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

        window.__override['/v1/agents/a1/crons'].slackReach = true;
        await loadCrons();
        const dest = document.querySelector('select[data-cron-note="c8"]');
        ok('Slack is an explicit task choice', dest.textContent.includes('Tell me on Slack'));
        dest.value = 'slack'; dest.dispatchEvent(new Event('change', { bubbles: true }));
        const selected = await until(() => calls('PATCH', /\/v1\/agents\/a1\/crons\/c8$/)[before + 1]);
        eq('Slack only for this task', selected.body, { notify: true, destination: 'slack' });
        await until(() => document.getElementById('toastBox').textContent.includes('on Slack each time'));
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
      window.__answer = { 'POST /v1/logout/everywhere': [{ status: 400, body: { error: 'Nobody signs in to this installation, so there are no sessions to end.' } }, { body: { ok: true, cliTokens: 0 } }] };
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
      scenarioReply('POST /v1/logout', { ok: true });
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
      scenarioReply('POST https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode', { email: 'new.member@example.org' });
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
      seenReply('w1');
      seenReply('a1');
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
        let release; const held = window.__heldReply((r) => { release = r; });
        const prevFetch = window.__reply;
        window.__intercept('POST /v1/agents/w1/chat', async (input, init) => {
          const url = String(typeof input === 'string' ? input : input.url);
          if (url === '/v1/agents/w1/chat' && init && init.method === 'POST') { await held; return new Response(JSON.stringify({ reply: 'A late answer.' }), { status: 200, headers: { 'content-type': 'application/json' } }); }
          return prevFetch(input, init);
        });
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
        } finally { window.__reply = prevFetch; release(); delete window.__override['/v1/agents/a1/chat']; }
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
      seenReply('w1');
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
        const prevFetch = window.__reply;
        window.__intercept('GET /v1/agents/a1/fs/file', async () => new Response(closing, { status: 200, headers: { 'content-type': 'text/plain' } }));
        restore.push(() => { window.__reply = prevFetch; });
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
      scenarioReply('GET /v1/agents/f1/app', { app: null, pending: null, canChange: true });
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
      seenReply('w1');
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
      seenReply('w1');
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
      const realFetch = window.__reply, scans = [];
      window.__intercept('GET /v1/agents/a1/export/scan', () => window.__heldReply(resolve => scans.push(resolve)));
      try {
        openSendAgent('a1', 'Homework Helper'); await until(() => scans.length === 1);
        sendAgentDlg.close(); openSendAgent('a1', 'Homework Helper'); await until(() => scans.length === 2);
        scans[1](new Response(JSON.stringify({ emails: 1, hits: [{ where: 'AGENTS.md', line: 1, sample: 'person@example.com' }] })));
        await until(() => $('sendScan').textContent.includes('1 email address'));
        const older = trackedAnswer(JSON.stringify({ emails: 0, hits: [] })); scans[0](older); await older.handled();
        ok('an older privacy scan cannot remove the current warning', $('sendScan').textContent.includes('1 email address'));
      } finally { window.__reply = realFetch; if (sendAgentDlg.open) sendAgentDlg.close(); }
    },
    sharedCopySendStaysCurrent: async () => {
      const realFetch = window.__reply;
      let answer;
      window.__intercept('POST /v1/agents/a1/send', () => window.__heldReply(resolve => { answer = resolve; }));
      try {
        openSendAgent('a1', 'Homework Helper'); $('sendToEmail').value = 'first@example.com';
        const sending = doSendAgent(); await until(() => answer);
        sendAgentDlg.close(); openSendAgent('a2', 'Soccer Schedule'); $('sendToEmail').value = 'second@example.com';
        answer(new Response(JSON.stringify({ ok: true }))); await sending;
        ok('an earlier send cannot dismiss another agent copy draft', sendAgentDlg.open && $('sendAgentName').textContent === 'Soccer Schedule' && $('sendToEmail').value === 'second@example.com');
        ok('the current send button remains available', !$('sendBtn').disabled);
        window.__reply = realFetch;
        scenarioReply('POST /v1/agents/a2/send', { ok: true });
        const mark = calls('POST', /\/send$/).length;
        $('sendBtn').click();
        await until(() => calls('POST', /\/send$/).length > mark);
        eq('Send uses B and its recipient', calls('POST', /\/send$/).slice(mark).map(c => [c.path, c.body]), [
          ['/v1/agents/a2/send', { toEmail: 'second@example.com' }],
        ]);
        await until(() => !sendAgentDlg.open);
      } finally { window.__reply = realFetch; if (sendAgentDlg.open) sendAgentDlg.close(); }
    },
    sharedCopyChallengeEndsWithDraft: async () => {
      const path = '/v1/agents/a1/send', before = calls('POST', path).length, answers = window.__answer;
      try {
        openSendAgent('a1', 'Homework Helper'); $('sendToEmail').value = 'first@example.com';
        window.__answer = { ['POST ' + path]: [
          { status: 401, body: { secondFactor: 'step-up' } }, { status: 200, body: { ok: true } },
        ] };
        await withSecondFactor('send a copy', doSendAgent, async () => {
          sendAgentDlg.close(); openSendAgent('a2', 'Soccer Schedule');
          $('sendToEmail').value = 'second@example.com';
          ok('disposing the only waiter closes its prompt', !sfPending && !$('sfDlg').open);
        });
        eq('completing the factor cannot send the old copy again', calls('POST', path).slice(before).map(c => c.body), [{ toEmail: 'first@example.com' }]);
        ok('the replacement draft is usable', sendAgentDlg.open && !$('sendBtn').disabled && $('sendToEmail').value === 'second@example.com');
      } finally { window.__answer = answers; if (sendAgentDlg.open) sendAgentDlg.close(); }
    },
    inboxEndsWithSession: async () => {
      const realFetch = window.__reply, was = { away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, enrol: window.__sfEnrolShown };
      let answer;
      window.__intercept('GET /v1/inbox', () => window.__heldReply(resolve => { answer = resolve; }));
      try {
        inboxDlg.showModal(); const reading = loadInbox(); await until(() => answer);
        pageSessionEnded();
        answer(new Response(JSON.stringify({ shares: [{ id: 'private-share', agentName: 'Previous account copy', fromEmail: 'previous@example.com', createdAt: '2026-11-14T00:00:00Z' }] }))); await reading;
        ok('late inbox data cannot return after sign-out', !inboxDlg.open && !$('inboxBody').textContent.includes('Previous account copy') && !inboxShares.length && $('v2InboxBtn').hidden);
      } finally {
        window.__reply = realFetch; if (inboxDlg.open) inboxDlg.close();
        pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__sfEnrolShown = was.enrol;
      }
    },
    inboxImportNameEndsWithSession: async () => {
      const byHand = window.__confirmByHand, path = '/v1/inbox/example-copy/accept';
      const was = { away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, enrol: window.__sfEnrolShown };
      try {
        window.__confirmByHand = true;
        const share = { id: 'example-copy', agentName: 'Homework Helper', parameters: [], createdAt: '2026-11-14T00:00:00Z' };
        scenarioReply('GET /v1/inbox', { shares: [share] });
        scenarioReply('POST ' + path, { name: 'New copy' });
        await openInbox();
        await until(() => $('inboxBody').textContent.includes(share.agentName));
        const before = calls('POST', path).length;
        const importing = acceptShare(share.id, share.agentName);
        await until(() => $('confirmDlg').open);
        pageSessionEnded();
        $('confirmField').value = 'New copy'; $('confirmYes').click();
        await importing;
        eq('answering the import name after sign-out sends no acceptance', calls('POST', path).length, before);
      } finally {
        if ($('confirmDlg').open) $('confirmNo').click();
        if (inboxDlg.open) inboxDlg.close();
        window.__confirmByHand = byHand;
        pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__sfEnrolShown = was.enrol;
      }
    },
    inboxShowsMoreAndCountsAll: async () => {
      // HB-1167: the inbox read a page at a time. 120 shares waiting: the badge counts all 120, not a page's 50; the inbox
      // lists the newest 50 and Show more, each press the next page from where the last one ended, and none after the
      // last. A Dismiss on the last page reads the inbox again as far as was shown. Made-up shares and address.
      const realFetch = window.__reply, asked = [];
      const json = (body) => Promise.resolve(new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }));
      // Newest first, as the server lists them; a page ends at a place (its last one's id here), not a count.
      let waiting = Array.from({ length: 120 }, (_, i) => 119 - i).map((n) => ({ id: 'share-' + String(n).padStart(3, '0'), agentName: 'Example share ' + n,
        fromEmail: 'sender@example.com', createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, n)).toISOString(), parameters: [] }));
      window.__intercept(['GET /v1/inbox', 'POST /v1/inbox/share-009/dismiss'], (input, init) => {
        const url = String(typeof input === 'string' ? input : input.url), method = (init?.method || 'GET').toUpperCase();
        const dismissed = /^\/v1\/inbox\/([^/?]+)\/dismiss$/.exec(url);
        if (dismissed && method === 'POST') { waiting = waiting.filter((x) => x.id !== dismissed[1]); return json({ dismissed: true }); }
        const m = /^\/v1\/inbox(?:\?after=([^&]*))?$/.exec(url);
        if (!m || method !== 'GET') return realFetch(input, init);
        const after = m[1] === undefined ? null : decodeURIComponent(m[1]);
        asked.push(after);
        const rest = after === null ? waiting : waiting.filter((x) => x.id < after), shares = rest.slice(0, 50);
        return json({ shares, total: waiting.length, ...(rest.length > 50 ? { next: shares.at(-1).id } : {}) });
      });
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
        window.__reply = realFetch;
        if (inboxDlg.open) inboxDlg.close();
        inboxShares = []; inboxNext = null; inboxTotal = 0; $('inboxBody').textContent = '';
        await refreshInboxBadge();
      }
    },
    peerGrantsStayCurrent: async () => {
      const realFetch = window.__reply, pending = [];
      const answer = (resolve, granted) => { const res = trackedAnswer(JSON.stringify({ candidates: [{ id: 'a2', name: 'Soccer Schedule', granted, allowActions: granted, asksBack: granted }] })); resolve(res); return res; };
      window.__intercept('GET /v1/agents/a1/peers', () => window.__heldReply(resolve => pending.push(resolve)));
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
      } finally { pending.forEach(resolve => answer(resolve, false)); window.__reply = realFetch; v2Close(); }
    },
    memberReopenPromptStaysCurrent: async () => {
      // Its handle left empty at the press (HB-1439), and "needs a handle" answered after another agent's view opened: not
      // asked for again there, nor sent; the refusal is said with its agent's name (HB-1486).
      const realFetch = window.__reply, realPrompt = window.prompt;
      let prompts = 0;
      window.prompt = () => { prompts++; return ''; };
      const path = '/v1/agents/a1/members/late-member/reopen';
      try {
        for (const refusal of [{ error: 'A handle is needed.', code: 'needs-handle' }, { error: 'Another operation is already running on this agent.' }]) {
          const sent = heldReply(), reply = heldReply(), before = calls('POST', path).length, asked = prompts;
          window.__intercept('POST ' + path, () => { sent.resolve(); return reply.promise; });
          openV2Agent('a1', 'sharing');
          const opening = reopenDoor('a1', 'late-member', 'Example member');
          await Promise.race([sent.promise, opening.then(() => { throw new Error('member door closed before submitting'); })]);
          openV2Agent('a2', 'sharing');
          $('toastBox').textContent = '';
          reply.resolve(new Response(JSON.stringify(refusal), { status: 409 })); await opening;
          eq('one prompt and one submission', [prompts - asked, calls('POST', path).length - before], [1, 1]);
          eq('its refusal names the submitting agent', $('toastBox').textContent, 'Homework Helper: ' + refusal.error);
        }
      } finally { window.__reply = realFetch; window.prompt = realPrompt; v2Close(); }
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
      const realFetch = window.__reply, pending = [];
      const was = { away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, enrol: window.__sfEnrolShown };
      const reply = (item, label) => { const res = trackedAnswer(JSON.stringify({ people: [{ userId: label, kind: 'password', label, shared: false }] })); item.resolve(res); return res; };
      window.__intercept('GET /v1/agents/a1/web-chat/people', () => window.__heldReply(resolve => pending.push({ resolve })));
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
        const row = $('tgShareRow'), people = $('tgSharePerson');
        pageSessionEnded();
        pending.splice(0).forEach(x => reply(x, 'Previous account person')); await reading;
        ok('late sharing data remains cleared after sign-out', !$('tgShareRow') && row.hidden && !people.textContent.includes('Previous account'));
        eq('access and member caches do not outlive sign-out', [v2AccessCache, Object.keys(members).length], [null, 0]);
      } finally {
        pending.forEach(x => reply(x, 'Cleanup')); window.__reply = realFetch; v2Close();
        pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__sfEnrolShown = was.enrol;
      }
    },
    inviteCopyStaysWithItsDialog: async () => {
      const realCopy = copyText, hold = auditHold();
      const nativeShare = Object.getOwnPropertyDescriptor(navigator, 'share');
      let copied, shared, copying, reopening, sending;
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
        hold.once('/v1/agents/a1/invites', 'POST');
        inviteDlg.close();
        reopening = invite('a1', 'Homework Helper');
        await until(() => hold.held.length === 1);
        ok('the next invitation is waiting for its response', !inviteDlg.open);
        inviteDlg.dispatchEvent(new Event('close'));
        await hold.free(); await reopening;
        ok('the earlier close cannot cancel the new invitation', inviteDlg.open && inviteOpening?.code === 'SECOND');
        inviteDlg.dispatchEvent(new Event('close'));
        ok('a stale close delivered after the new invitation appears also leaves it current', inviteDlg.open && inviteCurrent(inviteOpening) && inviteOpening?.code === 'SECOND');
        copied(true); await copying;
        eq('a late copy cannot open the next invitation window', calls('POST', /\/knock-window$/).length, count);
        Object.defineProperty(navigator, 'share', { configurable: true, value: () => new Promise(resolve => { shared = resolve; }) });
        sending = shareInviteTg();
        ok('the displayed invitation started its native share operation', typeof shared === 'function');
        inviteDlg.close();
        inviteDlg.dispatchEvent(new Event('close'));
        eq('closing the displayed invitation forgets its ticket and share data', inviteOpening, null);
        shared(); await sending;
        eq('a native share finishing after close cannot open a window', calls('POST', /\/knock-window$/).length, count);
      } finally {
        if (inviteDlg.open) inviteDlg.close();
        inviteDlg.dispatchEvent(new Event('close'));
        await hold.free(); copied?.(false); shared?.();
        await Promise.allSettled([copying, reopening, sending]);
        if (inviteDlg.open) inviteDlg.close();
        inviteDlg.dispatchEvent(new Event('close'));
        copyText = realCopy; window.__promptAnswer = null; window.__answer = {};
        if (nativeShare) Object.defineProperty(navigator, 'share', nativeShare); else delete navigator.share;
      }
    },
  });
