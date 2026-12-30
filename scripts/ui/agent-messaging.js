  // An agent's messaging (made-up data): its channels, a spare Telegram bot, group chats and rooms, a knock,
  // and what the sheet says once a channel is connected.
  Object.assign(T, {
    knockMayBeTheInvitee: async () => {
      // HB-1519: a knock while a named invite waits asks whether it is that person; Yes sends them as the invitee, Someone else as before.
      const a = agents.find((x) => v2Mine(x) && !x.ops);
      try {
        namedInviteKnocks(a.id, a.name);
        requestPairingRefresh();
        await refresh(false);
        const rows = [...document.querySelectorAll('#v2JoinList .v2join')];
        const text = (r) => r.textContent.replace(/\s+/g, ' ');
        ok('the first asks, by the name on the invite: ' + text(rows[0]), /is this Aunt Rosa, whom you invited\?/.test(text(rows[0])));
        const labels = (r) => [...r.querySelectorAll('button')].map((b) => b.textContent.trim());
        ok('with Yes and Someone else: ' + labels(rows[0]).join(' | '), labels(rows[0]).includes("Yes, it's Aunt Rosa (@rosa)") && labels(rows[0]).includes('Someone else') && !labels(rows[0]).includes('Let them in'));
        ok('a knock with no such invite is asked nothing: ' + labels(rows[1]).join(' | '), labels(rows[1]).includes('Let them in') && !/whom you invited/.test(text(rows[1])));
        const named = rows[0].querySelector('button.primary');
        const root = document.documentElement, alreadyDemo = root.classList.contains('demo');
        root.classList.add('demo');
        try {
          const name = named.querySelector('.pii');
          ok('demo screenshots blur the name in Yes', name?.textContent === 'Aunt Rosa (@rosa)' && getComputedStyle(name).filter.includes('blur'));
        } finally { root.classList.toggle('demo', alreadyDemo); }
        window.__answer = { ...(window.__answer || {}), ['POST /v1/agents/' + a.id + '/pairing/approve']: [{ status: 200, body: { approved: true, member: { userId: 'u-rosa', displayName: 'Aunt Rosa', alreadyMember: false, linkedInvitee: true } } }] };
        window.__calls.length = 0;
        [...rows[0].querySelectorAll('button')].find((b) => b.textContent.trim() === "Yes, it's Aunt Rosa (@rosa)").click();
        const sent = await until(() => window.__calls.find((c) => c.method === 'POST' && c.path === '/v1/agents/' + a.id + '/pairing/approve'));
        eq('Yes names the invitee', [sent.body.code, sent.body.asMember, sent.body.asSelf], ['K1', 'u-rosa', undefined]);
        await until(() => /as the person you invited/.test($('toastBox').textContent));
        ok('the confirmation keeps their name out of screenshots', !$('toastBox').textContent.includes('Aunt Rosa'));
      } finally {
        delete window.__answer?.['POST /v1/agents/' + a.id + '/pairing/approve'];
        delete window.__routes['GET /v1/pending'];
        requestPairingRefresh();
        await refresh(false);
      }
    },
    namedKnockChoicesInEveryView: async () => {
      const a = v2Find('a1');
      const path = '/v1/agents/' + a.id + '/pairing/approve';
      const channels = '/v1/agents/' + a.id + '/channels';
      try {
        namedInviteKnocks(a.id, a.name);
        scenarioReply('GET ' + channels, { channels: [{ kind: 'telegram' }], imageSupports: [] });
        scenarioReply('POST ' + path, { approved: true, member: {} });
        for (const [tab, scope] of [['home', '#v2JoinList'], ['overview', '#v2Pane .v2notices'], ['messaging', '#v2Chans']]) {
          for (const [label, userId] of [["Yes, it's Aunt Rosa (@rosa)", 'u-rosa'], ['Someone else', undefined]]) {
            v2Close();
            requestPairingRefresh();
            await refresh(false);
            if (tab !== 'home') openV2Agent(a.id, tab);
            const button = await until(() => byText(scope + ' button', label));
            ok(tab + ' names the invitee', button.parentElement.textContent.includes('is this Aunt Rosa, whom you invited?'));
            window.__calls.length = 0;
            button.click();
            const sent = await until(() => window.__calls.find(c => c.method === 'POST' && c.path === path));
            eq(tab + ' ' + label, sent.body, { code: 'K1', kind: 'telegram', ...(userId ? { asMember: userId, generation: 'window-rosa' } : {}) });
            await until(() => $('toastBox').textContent.includes('now a member'));
          }
        }
      } finally {
        v2Close();
        for (const key of ['GET /v1/pending', 'GET ' + channels, 'POST ' + path]) delete window.__routes[key];
        requestPairingRefresh(); await refresh(false);
      }
    },
    chooseOverlappingKnockInvite: async () => {
      const a = v2Find('a1'), path = '/v1/agents/a1/pairing/approve';
      try {
        scenarioReply('POST ' + path, { approved: true, member: { linkedInvitee: true } });
        for (const name of ['Rosa', 'Guest']) {
          for (const handle of ['one', 'two']) {
            scenarioReply('GET /v1/pending', [{ agentId: a.id, agentName: a.name, kind: 'slack', code: 'K3', channelUserId: 'U0GUEST',
              invitees: ['one', 'two'].map(h => ({ userId: 'seat-' + h, name, handle: h, generation: 'window-' + h })) }]);
            requestPairingRefresh(); await refresh(false);
            window.__calls.length = 0;
            byText('#v2JoinList button', "Yes, it's " + name + ' (@' + handle + ')').click();
            const sent = await until(() => window.__calls.find(c => c.method === 'POST' && c.path === path));
            eq('only the chosen seat and window are sent', sent.body, { code: 'K3', kind: 'slack', asMember: 'seat-' + handle, generation: 'window-' + handle });
            await until(() => $('toastBox').textContent.includes('as the person you invited'));
          }
        }
      } finally {
        delete window.__routes['GET /v1/pending']; delete window.__routes['POST ' + path];
        requestPairingRefresh(); await refresh(false);
      }
    },
    namedKnocksEndWithSession: async () => {
      const a = agents.find(x => v2Mine(x) && !x.ops);
      const url = '/v1/pending', list = $('v2JoinList');
      let held;
      try {
        namedInviteKnocks(a.id, a.name);
        requestPairingRefresh(); await refresh(false);
        ok('the owner sees the waiting invite', list.textContent.includes('Aunt Rosa'));
        const rows = await (await fetch(url)).json();
        held = heldReads(url);
        requestPairingRefresh(); const before = refresh(false);
        const late = await held.take(url);
        pageSessionEnded();
        eq('session end clears the rendered joins', list.textContent, '');
        late.answer(rows); await before;
        eq('a late poll leaves both list and cache empty', [list.textContent, pairings], ['', {}]);
        held.end(); held = null;
        await pageSignedIn();
        ok('signing back in reads the invite again', list.textContent.includes('Aunt Rosa'));
      } finally {
        held?.end(); delete window.__routes['GET ' + url];
        requestPairingRefresh(); await pageSignedIn();
      }
    },
    telegramAddSpareWentBack: async () => {
      // HB-1263 review: a spare that went back to the pool while it was being connected answers 409 "… went back to
      // the pool … Try again." That said "pool", so the page opened the token box and never showed it. The box is for
      // an answer asking for a token (needsToken: no spare bots), and only that.
      const list = await (await fetch('/v1/agents')).json();
      window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, state: 'STOPPED', webOnly: true } : x);
      window.__override['/v1/agents/a1/channels'] = { channels: [], imageSupports: ['telegram'], spare: {} };
      const toastText = () => document.getElementById('toastBox').textContent;
      try {
        await refresh(false);
        openV2Agent('a1', 'messaging');
        await until(() => $('v2TgTokenIn'));
        window.__confirmAnswer = true;
        window.__answer = { 'POST /v1/agents/a1/telegram': [{ status: 409, body: { error: '@spare_helper_bot went back to the pool while it was being connected; it was not connected. Try again.' } }] };
        await v2AddTelegram('a1', false);
        await until(() => /went back to the pool/.test(toastText()));
        ok('its words are shown, "Try again" in them', /Try again\./.test(toastText()));
        ok('and no token box is opened', $('v2TgToken').hidden === true);
        // No spare bots at all: the token box, as before.
        window.__answer = { 'POST /v1/agents/a1/telegram': [{ status: 409, body: { needsToken: true, error: 'No spare bots in the pool. Create one with @BotFather and paste its token.' } }] };
        await v2AddTelegram('a1', false);
        ok('an answer asking for a token opens the box', $('v2TgToken').hidden === false);
      } finally {
        delete window.__override['/v1/agents']; delete window.__override['/v1/agents/a1/channels'];
        v2Close();
        await refresh(false);
      }
    },
    // HB-2200: a bot that a downloaded copy may be answering on is left to the copy, by Detach and by Change bot. Said before
    // and after. One the copy went without goes back to its pool, as ever.
    aCopysBotIsLeftToIt: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const left = '@kitchenbot was left to the downloaded copy, which may be answering on it: it was not put back in its pool, and nobody on it was told.';
      const show = async (patch) => {
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, state: 'STOPPED', botUsername: 'kitchenbot', exportedAt: new Date().toISOString(), ...patch } : a);
        await refresh(false);
        openV2Agent('a1', 'messaging');
        window.__confirms = [];
      };
      const asked = () => String(window.__confirms[0]?.text ?? window.__confirms[0]);
      const said = () => $('toastBox').textContent;
      window.__confirmAnswer = true;
      try {
        await show({});
        window.__answer = { 'DELETE /v1/agents/a1/telegram': [{ status: 202, body: { released: 'kitchenbot', botLeft: left, atNextStart: true } }] };
        await v2RemoveTelegram('a1', 'Kitchen', 'kitchenbot');
        ok('Detach asks with where the bot stays: ' + asked(), /@kitchenbot is NOT put back in its pool: it is left to the copy/.test(asked()) && /expires every outstanding invite/.test(asked()) && !/goes back to its own pool|Goodbye/.test(asked()));
        ok('and says so after: ' + said(), said().includes('Telegram detached. ' + left) && !/could not be saved|back in its pool\./.test(said()));
        await show({});
        window.__answer = { 'POST /v1/agents/a1/channel/swap': [{ status: 200, body: { swapped: true, from: 'kitchenbot', to: 'gardenbot', told: 0, botLeft: left, atNextStart: true } }] };
        await chanSwap('a1', 'telegram');
        ok('Change bot asks the same: ' + asked(), /@kitchenbot is NOT put back in its pool/.test(asked()) && !/goes back to the pool/.test(asked()));
        ok('and says both bots after: ' + said(), said().includes('Moved to @gardenbot. ' + left));
        await show({ botStayed: true });
        window.__answer = { 'DELETE /v1/agents/a1/telegram': [{ status: 202, body: { released: 'kitchenbot', parked: true, atNextStart: true } }] };
        await v2RemoveTelegram('a1', 'Kitchen', 'kitchenbot');
        ok('one the copy does not have goes back: ' + asked(), /goes back to its own pool/.test(asked()) && !/NOT put back/.test(asked()) && said().includes('@kitchenbot is back in its pool.'));
      } finally {
        window.__confirms = []; window.__answer = {};
        v2Close();
        delete window.__override['/v1/agents']; await refresh(false);
      }
    },
    groupChatChoiceIsUnsaved: async () => {
      // Ninth review: Group chats and the room picker only show or hide fields, and Save is its own press: a change there
      // is unsaved, so the messaging tab is not drawn over under it when the agent's state changes. Only a control whose
      // change saves it (marked data-saves) is not counted.
      const shut = v2Close;
      const change = (el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
      const list = await (await fetch('/v1/agents')).json();
      try {
        shut();
        window.__override['/v1/agents/a1/channels'] = { channels: [{ kind: 'telegram', rooms: { mode: 'members' } }], imageSupports: [] };
        openV2Agent('a1', 'messaging');
        const mode = await until(() => document.getElementById('chanRoomMode-telegram'));
        await sleep(50);
        ok('opened: nothing unsaved', !v2SheetUnsaved());
        change(mode, 'off');
        ok('Group chats changed, not saved: unsaved', v2SheetUnsaved());
        document.activeElement?.blur?.();
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, state: a.state === 'RUNNING' ? 'STOPPED' : 'RUNNING' } : a);
        await refresh(false);
        await sleep(100);
        eq('its state changed: the tab is not drawn over the choice', [document.getElementById('chanRoomMode-telegram') === mode, mode.value], [true, 'off']);
        change(mode, 'members');
        ok('put back: nothing unsaved', !v2SheetUnsaved());
        const knocks = document.getElementById('chanKnocks-telegram');
        ok('Who can reach it saves on its change: marked, and not counted', !!knocks && knocks.hasAttribute('data-saves') && !v2SheetEdits(knocks));
        shut(); delete window.__override['/v1/agents']; await refresh(false);
        // The room picker (Discord's servers), the same.
        window.__override['/v1/agents/a2/channels'] = { channels: [{ kind: 'discord', rooms: { mode: 'room', roomId: 'srv-made-up-1' }, servers: [{ id: 'srv-made-up-1', name: 'Made-up Club' }, { id: 'srv-made-up-2', name: 'Made-up Team' }] }], imageSupports: ['discord'] };
        openV2Agent('a2', 'channels');
        const pick = await until(() => document.getElementById('chanRoomPick-discord'));
        ok('opened on Discord: nothing unsaved', !v2SheetUnsaved());
        change(pick, 'srv-made-up-2');
        ok('another server picked, not saved: unsaved', v2SheetUnsaved());
        change(pick, 'srv-made-up-1');
        ok('put back: nothing unsaved again', !v2SheetUnsaved());
      } finally {
        delete window.__override['/v1/agents/a1/channels']; delete window.__override['/v1/agents/a2/channels']; delete window.__override['/v1/agents'];
        await refresh(false);
        shut();
      }
    },
    connectedSheetFollowsTheAgent: async () => {
      // Review of HB-0411: "It answers you on Discord now" only when it is up; down or rebuilding it says when it will.
      const list = await (await fetch('/v1/agents')).json();
      const a = list.find((x) => x.name === 'Tax Filing');
      const chans = '/v1/agents/' + a.id + '/channels', one = '/v1/agents/' + a.id;
      const said = () => $('chanWait').textContent.trim();
      // Its check is run by hand: virtual time jumps, and a 4 s timer would race any deadline here.
      const realInterval = window.setInterval;
      const connected = (answer) => {
        let tick;
        window.setInterval = (f) => { tick = f; return 0; };
        try { chanShowConnected(answer); } finally { window.setInterval = realInterval; }
        return tick;
      };
      window.__override[chans] = { channels: [{ kind: 'discord', youAreLinked: true }], imageSupports: [] };
      try {
        window.__override[one] = { ...a, state: 'STOPPED', rebuildOnStart: 'now' };
        chanFor = a.id; chanKind = 'discord';
        chanDlg.showModal();
        let check = connected({ displayName: 'Bot', atNextStart: true, youAreLinked: true });
        await check();
        eq('stopped: not "now"', said(), '✓ Linked. It answers you on Discord once it is started.');
        ok('and the sheet still says it stays stopped', /It stays stopped/.test($('chanBody').textContent));
        // Started: its next start is the rebuild.
        window.__override[one] = { ...a, state: 'REBUILDING', rebuildOnStart: 'now' };
        await check();
        eq('rebuilding', said(), '✓ Linked. It answers you on Discord once it is back up.');
        window.__override[one] = { ...a, state: 'RUNNING', rebuildOnStart: undefined };
        await check();
        eq('up', said(), '✓ Linked. It answers you on Discord now.');
        chanDlg.close();
        // A running agent's connect is a rebuild: not "now" until it is back.
        window.__override[one] = { ...a, state: 'REBUILDING' };
        chanDlg.showModal();
        check = connected({ displayName: 'Bot', youAreLinked: true });
        await check();
        eq('rebuilding after a connect', said(), '✓ Linked. It answers you on Discord once it is back up.');
        // Its rebuild waiting for a slot: the state still says RUNNING, its operation does not.
        window.__override[one] = { ...a, state: 'RUNNING', operation: { kind: 'rebuild', status: 'queued' } };
        await check();
        eq('queued after a connect', said(), '✓ Linked. It answers you on Discord once it is back up.');
        chanDlg.close();
        // Not linked yet: a stopped agent that starts stops waiting for the start.
        window.__override[chans] = { channels: [{ kind: 'discord', youAreLinked: false }], imageSupports: [] };
        window.__override[one] = { ...a, state: 'STOPPED', rebuildOnStart: 'now' };
        chanDlg.showModal();
        check = connected({ displayName: 'Bot', atNextStart: true });
        eq('waits for the start', said(), 'Waiting for it to be started…');
        await check();
        eq('still', said(), 'Waiting for it to be started…');
        window.__override[one] = { ...a, state: 'RUNNING' };
        await check();
        eq('then for the request', said(), 'Waiting for your request…');
      } finally {
        window.setInterval = realInterval;
        if (chanDlg.open) chanDlg.close();
        delete window.__override[chans]; delete window.__override[one];
      }
    },
    connectedSheetIgnoresALateAnswer: async () => {
      // Review of HB-0411: a slow older check landing after a newer "now" does not take it back.
      const list = await (await fetch('/v1/agents')).json();
      const a = list.find((x) => x.name === 'Tax Filing');
      const chans = '/v1/agents/' + a.id + '/channels', one = '/v1/agents/' + a.id;
      const realInterval = window.setInterval, realFetch = window.__reply;
      let tick;
      window.__override[chans] = { channels: [{ kind: 'discord', youAreLinked: true }], imageSupports: [] };
      try {
        window.__override[one] = { ...a, state: 'REBUILDING' };
        chanFor = a.id; chanKind = 'discord';
        chanDlg.showModal();
        window.setInterval = (f) => { tick = f; return 0; };
        chanShowConnected({ displayName: 'Bot', youAreLinked: true });
        window.setInterval = realInterval;
        // The older check's read of the agent is held until the newer one has answered.
        let release;
        window.__intercept(`GET ${one}`, () => {
          window.__reply = realFetch;
          return window.__heldReply((r) => { release = () => r(new Response(JSON.stringify({ ...a, state: 'REBUILDING' }), { status: 200 })); });
        });
        const older = tick();
        await until(() => release);
        window.__override[one] = { ...a, state: 'RUNNING' };
        await tick();
        eq('the newer answer', $('chanWait').textContent.trim(), '✓ Linked. It answers you on Discord now.');
        release();
        await older;
        eq('the older one changes nothing', $('chanWait').textContent.trim(), '✓ Linked. It answers you on Discord now.');
      } finally {
        window.setInterval = realInterval; window.__reply = realFetch;
        if (chanDlg.open) chanDlg.close();
        delete window.__override[chans]; delete window.__override[one];
      }
    },
    channelSelectsGoBackOnFailure: async () => {
      // HB-0450: a failed save does not leave the select on a value the server does not hold.
      window.__override['/v1/agents/a1/channels'] = { channels: [{ kind: 'telegram', displayName: '@made_up_bot' }], imageSupports: ['telegram'], allowKnocks: false };
      try {
        openV2Agent('a1', 'messaging');
        const box = await until(() => $('v2Chans'));
        await sleep(100);
        const knocks = await until(() => box.querySelector('select[id^="chanKnocks-"]'));
        const was = knocks.value;
        const flip = was === 'on' ? 'off' : 'on';
        window.__answer = { 'POST /v1/agents/a1/allow-knocks': [{ status: 503, body: { error: 'Restarting, for the test.' } }] };
        knocks.value = flip; knocks.dispatchEvent(new Event('change', { bubbles: true }));
        await until(() => document.getElementById('toastBox').textContent.includes('Restarting, for the test.'));
        eq('a refused save goes back', knocks.value, was);
        window.__answer = { 'POST /v1/agents/a1/allow-knocks': [{ reject: 'Failed to fetch' }] };
        knocks.value = flip; knocks.dispatchEvent(new Event('change', { bubbles: true }));
        await until(() => document.getElementById('toastBox').textContent.includes('Failed to fetch'));
        eq('so does one with the network gone', knocks.value, was);
        const rich = box.querySelector('#chanRich-telegram');
        ok('the Rich messages select is there', !!rich);
        window.__answer = { 'PATCH /v1/agents/a1': [{ status: 503, body: { error: 'Restarting again, for the test.' } }] };
        rich.value = 'off'; rich.dispatchEvent(new Event('change', { bubbles: true }));
        await until(() => document.getElementById('toastBox').textContent.includes('Restarting again, for the test.'));
        eq('Rich messages too', rich.value, 'on');
      } finally { window.__answer = {}; delete window.__override['/v1/agents/a1/channels']; v2Close(); }
    },
    findRoomsStaysWithItsAgent: async () => {
      // HB-0990: Find rooms for A, the sheet moved to B before the answer came: B's room stays B's.
      const shut = v2Close;
      const h = auditHold();
      const roomsOf = (roomId) => ({ channels: [{ kind: 'telegram', rooms: { mode: 'room', roomId } }], imageSupports: [] });
      window.__override['/v1/agents/a1/channels'] = roomsOf('-101');
      window.__override['/v1/agents/a2/channels'] = roomsOf('-102');
      window.__override['/v1/agents/a1/group-chats'] = { rooms: [{ id: '-109' }] };
      const shows = (id, roomId) => $('v2Chans')?.dataset.agent === id && $('chanRoom-telegram')?.value === roomId && !!$('chanRoomFind-telegram');
      try {
        shut();
        openV2Agent('a1', 'messaging');
        await until(() => shows('a1', '-101'));
        h.once('/v1/agents/a1/group-chats');
        $('chanRoomFind-telegram').click();
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'messaging');
        await until(() => shows('a2', '-102'));
        await h.free();
        eq("B's room ID and picker stay B's", [$('chanRoom-telegram').value, $('chanRoomPick-telegram').value], ['-102', '-102']);
        // For the agent it was asked for, the answer goes in.
        openV2Agent('a1', 'messaging');
        await until(() => shows('a1', '-101'));
        $('chanRoomFind-telegram').click();
        await until(() => $('chanRoom-telegram').value === '-109');
        eq('its own sheet gets its rooms', $('chanRoomPick-telegram').value, '-109');
      } finally {
        await h.free();
        for (const k of ['/v1/agents/a1/channels', '/v1/agents/a2/channels', '/v1/agents/a1/group-chats']) delete window.__override[k];
        shut();
        await refresh(false);
      }
    },
  });
