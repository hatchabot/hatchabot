  // An agent's messaging (made-up data): its channels, a spare Telegram bot, group chats and rooms, a knock,
  // and what the sheet says once a channel is connected.
  Object.assign(T, {
    knockMayBeTheInvitee: async () => {
      // HB-1519: a knock while a named invite waits asks whether it is that person; Yes sends them as the invitee, Someone else as before.
      const a = agents.find((x) => v2Mine(x) && !x.ops);
      const had = pairings[a.id];
      try {
        pairings[a.id] = [
          { code: 'K1', kind: 'telegram', id: '77', meta: { firstName: 'Rosa' }, invitee: { userId: 'u-rosa', name: 'Aunt Rosa' } },
          { code: 'K2', kind: 'telegram', id: '78', meta: { firstName: 'Ben' } }];
        renderV2Joins();
        const rows = [...document.querySelectorAll('#v2JoinList .v2join')];
        const text = (r) => r.textContent.replace(/\s+/g, ' ');
        ok('the first asks, by the name on the invite: ' + text(rows[0]), /is this Aunt Rosa, whom you invited\?/.test(text(rows[0])));
        const labels = (r) => [...r.querySelectorAll('button')].map((b) => b.textContent.trim());
        ok('with Yes and Someone else: ' + labels(rows[0]).join(' | '), labels(rows[0]).includes("Yes, it's Aunt Rosa") && labels(rows[0]).includes('Someone else') && !labels(rows[0]).includes('Let them in'));
        ok('a knock with no such invite is asked nothing: ' + labels(rows[1]).join(' | '), labels(rows[1]).includes('Let them in') && !/whom you invited/.test(text(rows[1])));
        window.__answer = { ...(window.__answer || {}), ['POST /v1/agents/' + a.id + '/pairing/approve']: [{ status: 200, body: { approved: true, member: { userId: 'u-rosa', displayName: 'Aunt Rosa', alreadyMember: false, linkedInvitee: true } } }] };
        window.__calls.length = 0;
        [...rows[0].querySelectorAll('button')].find((b) => b.textContent.trim() === "Yes, it's Aunt Rosa").click();
        const sent = await until(() => window.__calls.find((c) => c.method === 'POST' && c.path === '/v1/agents/' + a.id + '/pairing/approve'));
        eq('Yes names the invitee', [sent.body.code, sent.body.asMember, sent.body.asSelf], ['K1', 'u-rosa', undefined]);
        await until(() => /as the person you invited/.test($('toastBox').textContent));
      } finally {
        delete window.__answer?.['POST /v1/agents/' + a.id + '/pairing/approve'];
        if (had) pairings[a.id] = had; else delete pairings[a.id];
        renderV2Joins();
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
        try { v2Close(); v2SheetNotes.clear(); } catch {}
        await refresh(false);
      }
    },
    groupChatChoiceIsUnsaved: async () => {
      // Ninth review: Group chats and the room picker only show or hide fields, and Save is its own press: a change there
      // is unsaved, so the messaging tab is not drawn over under it when the agent's state changes. Only a control whose
      // change saves it (marked data-saves) is not counted.
      const shut = () => { v2Close(); v2AgentId = null; v2EditFor = null; v2SheetNotes.clear(); if (typeof v2NotesFor !== 'undefined') v2NotesFor = null; };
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
        ok('Who can reach it saves on its change: marked, and not counted', !!knocks && knocks.hasAttribute('data-saves') && !v2SheetCounts(knocks));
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
        shut(); editAgentId = null;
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
      const realInterval = window.setInterval, realFetch = window.fetch;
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
        window.fetch = (input, init = {}) => {
          if (!String(input).endsWith(one)) return realFetch(input, init);
          window.fetch = realFetch;
          return new Promise((r) => { release = () => r(new Response(JSON.stringify({ ...a, state: 'REBUILDING' }), { status: 200 })); });
        };
        const older = tick();
        await until(() => release);
        window.__override[one] = { ...a, state: 'RUNNING' };
        await tick();
        eq('the newer answer', $('chanWait').textContent.trim(), '✓ Linked. It answers you on Discord now.');
        release();
        await older;
        eq('the older one changes nothing', $('chanWait').textContent.trim(), '✓ Linked. It answers you on Discord now.');
      } finally {
        window.setInterval = realInterval; window.fetch = realFetch;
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
      } finally { window.__answer = {}; delete window.__override['/v1/agents/a1/channels']; try { v2Close(); } catch {} }
    },
    findRoomsStaysWithItsAgent: async () => {
      // HB-0990: Find rooms for A, the sheet moved to B before the answer came: B's room stays B's.
      const shut = () => { v2Close(); v2AgentId = null; v2EditFor = null; v2SheetNotes.clear(); if (typeof v2NotesFor !== 'undefined') v2NotesFor = null; };
      const h = auditHold();
      const roomsOf = (roomId) => ({ channels: [{ kind: 'telegram', rooms: { mode: 'room', roomId } }], imageSupports: [] });
      window.__override['/v1/agents/a1/channels'] = roomsOf('-1001000000001');
      window.__override['/v1/agents/a2/channels'] = roomsOf('-1001000000002');
      window.__override['/v1/agents/a1/group-chats'] = { rooms: [{ id: '-1001000000009' }] };
      const shows = (id, roomId) => $('v2Chans')?.dataset.agent === id && $('chanRoom-telegram')?.value === roomId && !!$('chanRoomFind-telegram');
      try {
        shut();
        openV2Agent('a1', 'messaging');
        await until(() => shows('a1', '-1001000000001'));
        h.once(/\/v1\/agents\/a1\/group-chats$/);
        $('chanRoomFind-telegram').click();
        await until(() => h.held.length === 1);
        openV2Agent('a2', 'messaging');
        await until(() => shows('a2', '-1001000000002'));
        await h.free();
        eq("B's room ID and picker stay B's", [$('chanRoom-telegram').value, $('chanRoomPick-telegram').value], ['-1001000000002', '-1001000000002']);
        // For the agent it was asked for, the answer goes in.
        openV2Agent('a1', 'messaging');
        await until(() => shows('a1', '-1001000000001'));
        $('chanRoomFind-telegram').click();
        await until(() => $('chanRoom-telegram').value === '-1001000000009');
        eq('its own sheet gets its rooms', $('chanRoomPick-telegram').value, '-1001000000009');
      } finally {
        await h.free();
        for (const k of ['/v1/agents/a1/channels', '/v1/agents/a2/channels', '/v1/agents/a1/group-chats']) delete window.__override[k];
        shut(); editAgentId = null;
        await refresh(false);
      }
    },
  });
