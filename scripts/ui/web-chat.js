  // Web chat (made-up data): what is sent, refused and kept, the log read back, a guest's chat.
  Object.assign(T, {
    webChatDeliveryIgnoresRunnerClock: async () => {
      seenReply('a1');
      const a = agents.find((x) => !x.ops && x.state === 'RUNNING'), chat = '/v1/agents/' + a.id + '/chat';
      const clockWas = serverAheadMs, fetchWas = window.__reply;
      let release;
      try {
        serverAheadMs = 0;
        window.__intercept(`GET ${chat}`, async (input, init = {}) => {
          if (String(input) === chat && (!init.method || init.method === 'GET')) return window.__heldReply((r) => { release = () => r(new Response(JSON.stringify({ messages: [] }), { status: 200 })); });
          return fetchWas(input, init);
        });
        const opening = openWebChatPanel(a.id);
        await until(() => !!release);
        window.__answer = { ['POST ' + chat]: [{ status: 504, body: { error: 'No answer in time.' } }] };
        $('wchatText').value = 'ok'; await webChatSend();
        const messageId = calls('POST', chat).at(-1).body.messageId;
        release(); await opening; window.__reply = fetchWas;
        window.__override[chat] = { messages: [{ role: 'user', text: 'ok', at: new Date(Date.now() - 3600000).toISOString(), messageId }], delivery: { checked: [messageId], received: [messageId] } };
        webChatDlg.close(); await openWebChatPanel(a.id);
        eq('a delivered message on a slow runner is not offered for duplicate send', [$('wchatText').value, $('wchatErr').textContent], ['', '']);
        ok('the send has a random correlation id', /^[a-f0-9-]{36}$/.test(messageId));
        window.__answer = { ['POST ' + chat]: [{ status: 504, body: { error: 'No answer in time.' } }] };
        $('wchatText').value = 'ok'; await webChatSend();
        const missingId = calls('POST', chat).at(-1).body.messageId;
        ok('repeated words get another id', missingId !== messageId);
        window.__override[chat] = { messages: [{ role: 'user', text: 'ok', at: new Date(Date.now() + 3600000).toISOString(), messageId }], delivery: { checked: [missingId], received: [] } };
        webChatDlg.close(); await openWebChatPanel(a.id);
        eq('an earlier identical message on a fast runner does not hide a missing send', $('wchatText').value, 'ok');
        eq('the receipt lookup names the pending send', calls('GET', chat).at(-1).headers['x-hatchabot-message-ids'], missingId);
        for (const partial of [false, true]) {
          window.__answer = { ['POST ' + chat]: [{ status: 504, body: { error: 'No answer in time.' } }] };
          $('wchatText').value = 'another'; await webChatSend();
          const id = calls('POST', chat).at(-1).body.messageId;
          window.__override[chat] = { messages: [], delivery: { checked: partial ? [] : [id], received: partial ? [] : [id] } };
          webChatDlg.close(); await openWebChatPanel(a.id);
          eq(partial ? 'an incomplete history never offers a duplicate' : 'a receipt beyond the displayed history confirms arrival', $('wchatText').value, '');
          if (partial) {
            ok('the uncertain send remains for another read', webChatUnsure.get(a.id).some((s) => s.messageId === id));
            window.__override[chat] = { messages: [], delivery: { checked: [], received: [id] } };
            webChatDlg.close(); await openWebChatPanel(a.id);
            ok('a positive receipt still settles a partial read', !(webChatUnsure.get(a.id) || []).some((s) => s.messageId === id));
          }
        }
      } finally {
        release?.(); window.__reply = fetchWas; serverAheadMs = clockWas; window.__answer = {}; delete window.__override[chat];
        webChatUnsure.clear(); $('wchatText').value = ''; if (webChatDlg.open) webChatDlg.close();
      }
    },
    webChatCountsAfterTheRead: async () => {
      seenReply('a2');
      // HB-0495: the log comes back as its last 100 messages. A message of the same words cut from its start no longer hides that the new one arrived.
      const list = await (await fetch('/v1/agents')).json();
      const a = list[1];
      const chat = '/v1/agents/' + a.id + '/chat';
      const box = $('wchatText');
      const at = (m) => new Date(Date.UTC(2026, 10, 8, 9, m)).toISOString();
      const pair = (m) => [{ role: 'user', text: 'ok', at: at(m) }, { role: 'assistant', text: 'Noted.', at: at(m) }];
      const reopen = async () => { webChatDlg.close(); await openWebChatPanel(a.id); await until(() => !$('wchatEmpty') || !$('wchatEmpty').textContent.includes('Loading')); };
      const unsure = async () => {
        window.__answer = { ['POST ' + chat]: [{ status: 504, body: { error: 'No answer within 280 s.' } }] };
        box.value = 'ok';
        await webChatSend();
        window.__answer = {};
      };
      try {
        window.__override[chat] = { messages: [...pair(0), ...pair(1), ...pair(2)] };
        await openWebChatPanel(a.id);
        await until(() => $('wchatLog').querySelector('.wchat-msg'));
        await unsure();
        // It arrived; the log is cut to its last six now, so the oldest "ok" is gone.
        window.__override[chat] = { messages: [...pair(1), ...pair(2), ...pair(3)] };
        await reopen();
        eq('it arrived: nothing comes back', [box.value, $('wchatErr').textContent], ['', '']);
        // It did not arrive: nothing after the read.
        await unsure();
        await reopen();
        eq('it did not: it comes back', box.value, 'ok');
        ok('with the note: ' + $('wchatErr').textContent, /may not have been delivered/.test($('wchatErr').textContent));
        // A log that gives a message no time: one with no time when it was read, and the new one, delivered, with none either.
        box.value = ''; $('wchatErr').textContent = ''; webChatUnsure.clear();
        const untimed = { role: 'user', text: 'ok' };
        window.__override[chat] = { messages: [untimed, ...pair(1), ...pair(2)] };
        await reopen();
        await unsure();
        window.__override[chat] = { messages: [untimed, ...pair(1), ...pair(2), untimed] };
        await reopen();
        eq('delivered with no time: nothing comes back', [box.value, $('wchatErr').textContent], ['', '']);
        await unsure();
        await reopen();
        eq('not delivered: it comes back', box.value, 'ok');
        // Tenth review: Send does not wait for the log. Sent while it loads, it goes at once and follows no read (sentAt,
        // as after a read that failed); when the log comes, the message and its answer stay after it.
        box.value = ''; $('wchatErr').textContent = ''; webChatUnsure.clear();
        const h = auditHold();
        h.once(chat, 'GET');
        webChatDlg.close();
        window.__override[chat] = { messages: [...pair(1), ...pair(2), ...pair(3)] };
        const opening = openWebChatPanel(a.id);
        await until(() => h.held.length === 1);
        const posts = calls('POST', chat).length;
        ok('while it loads, Send is on', !$('wchatSend').disabled);
        window.__answer = { ['POST ' + chat]: [{ body: { reply: 'Noted early.' } }] };
        box.value = 'ok early'; await webChatSend(); window.__answer = {};
        eq('sent at once, with no read before it', [calls('POST', chat).length - posts, box.value, (webChatUnsure.get(a.id) || []).map((s) => !!s.sentAt)], [1, '', [true]]);
        await h.free(); await opening;
        eq('the log came: the message and its answer stay after it', [...$('wchatLog').querySelectorAll('.wchat-msg:not([data-log])')].map((el) => el.textContent), ['ok early', 'Noted early.']);
        ok('the log drawn above them', $('wchatLog').querySelectorAll('.wchat-msg[data-log]').length === 6 && !$('wchatEmpty'));
        ok('and Send on', !$('wchatSend').disabled);
        // A fresh read for what follows.
        webChatUnsure.clear(); await reopen();
        // Answered with nothing in doubt, its record goes; the next "ok" keeps the count of those before it.
        window.__answer = { ['POST ' + chat]: [{ body: { reply: 'Noted.' } }, { body: { reply: 'Noted.' } }] };
        box.value = 'ok'; await webChatSend();
        box.value = 'ok'; await webChatSend(); window.__answer = {};
        eq('two answered: nothing kept for them', webChatUnsure.has(a.id), false);
        await unsure();
        eq('the third, a 504: kept, with the two before it', webChatUnsure.get(a.id).map((s) => [s.before, s.unsure]), [[2, true]]);
        window.__override[chat] = { messages: [...pair(1), ...pair(2), ...pair(3), ...pair(4), ...pair(5)] }; // the two answered, not the third
        await reopen();
        eq('the third did not arrive: it comes back', box.value, 'ok');
        box.value = ''; $('wchatErr').textContent = '';
        await unsure();
        window.__override[chat] = { messages: [...pair(1), ...pair(2), ...pair(3), ...pair(4), ...pair(5), ...pair(6)] };
        await reopen();
        eq('this one arrived: nothing comes back', [box.value, $('wchatErr').textContent], ['', '']);
        // "ok" answered, then "ok" again still waiting when the chat is closed and opened again; its 504 comes after.
        box.value = ''; $('wchatErr').textContent = ''; webChatUnsure.clear();
        await reopen();
        window.__answer = { ['POST ' + chat]: [{ body: { reply: 'Noted.' } }] };
        box.value = 'ok'; await webChatSend();
        const w = auditHold();
        w.once(chat, 'POST');
        box.value = 'ok'; const waiting = webChatSend();
        await until(() => w.held.length === 1);
        window.__override[chat] = { messages: [...pair(1), ...pair(2), ...pair(3), ...pair(4), ...pair(5), ...pair(6), ...pair(7)] }; // the first one's copy
        await reopen();
        eq('still waiting at the reopen: nothing comes back yet', [box.value, $('wchatErr').textContent], ['', '']);
        window.__answer = { ['POST ' + chat]: [{ status: 504, body: { error: 'No answer within 280 s.' } }] };
        await w.free(); await waiting; window.__answer = {};
        await reopen();
        eq('its 504 came after: the next open offers it', box.value, 'ok');
        // Seventh review: the read fails, "ok" is sent and gets a 502; the next read holds three earlier "ok" only: it comes back.
        const failRead = () => ({ ['GET ' + chat]: [{ status: 500, body: { error: 'Its conversation could not be read (made up).' } }] }); // a new list each time: the stub takes from it
        const sendAfterFailedRead = async () => {
          box.value = ''; $('wchatErr').textContent = ''; webChatUnsure.clear();
          window.__answer = failRead();
          webChatDlg.close(); await openWebChatPanel(a.id);
          eq('the read failed: said, and Send on', [$('wchatErr').textContent, $('wchatSend').disabled], ['Its conversation could not be read (made up).', false]);
          window.__answer = { ['POST ' + chat]: [{ status: 502, body: { error: 'The turn did not complete, and the message may have reached it.' } }] };
          box.value = 'ok'; await webChatSend(); window.__answer = {};
        };
        await sendAfterFailedRead();
        window.__override[chat] = { messages: [...pair(0), ...pair(1), ...pair(2)] };
        await reopen();
        eq('after a failed read, three earlier "ok" do not stand in for it: it comes back', box.value, 'ok');
        // Its copy timed after it was sent: it arrived, nothing comes back.
        await sendAfterFailedRead();
        window.__override[chat] = { messages: [...pair(0), ...pair(1), ...pair(2), { role: 'user', text: 'ok', at: new Date(Date.now() + 1000).toISOString() }] };
        await reopen();
        eq('its copy after it: nothing comes back', [box.value, $('wchatErr').textContent], ['', '']);
      } finally {
        window.__answer = {}; delete window.__override[chat];
        webChatUnsure.clear(); box.value = '';
        if (webChatDlg.open) webChatDlg.close();
      }
    },
    webChatEarlySendCountedOnce: async () => {
      seenReply('a2');
      // Eleventh review: "ok" sent while the conversation loads, and answered; its copy is in the read. Then "ok" again,
      // a 504 though it arrived. Counted against the read, the first was counted twice (in the read, and by its bubble),
      // and the second came back on reopen. Counted together by time, it does not; one that did not arrive still does.
      const list = await (await fetch('/v1/agents')).json();
      const a = list[1];
      const chat = '/v1/agents/' + a.id + '/chat';
      const box = $('wchatText');
      const ago = (m) => new Date(Date.now() - m * 60000).toISOString();
      const older = [{ role: 'user', text: 'ok', at: ago(30) }, { role: 'assistant', text: 'Noted.', at: ago(30) }];
      const copy = () => { const at = new Date(Date.now() + 500).toISOString(); return [{ role: 'user', text: 'ok', at }, { role: 'assistant', text: 'Noted.', at }]; };
      const reopen = async () => { webChatDlg.close(); await openWebChatPanel(a.id); await until(() => !$('wchatEmpty') || !$('wchatEmpty').textContent.includes('Loading')); };
      const round = async (secondArrives) => {
        box.value = ''; $('wchatErr').textContent = ''; webChatUnsure.clear();
        if (webChatDlg.open) webChatDlg.close();
        const h = auditHold();
        h.once(chat, 'GET');
        const opening = openWebChatPanel(a.id);
        await until(() => h.held.length === 1);
        window.__answer = { ['POST ' + chat]: [{ body: { reply: 'Noted.' } }] };
        box.value = 'ok'; await webChatSend(); window.__answer = {};
        const first = copy();
        window.__override[chat] = { messages: [...older, ...first] };
        await h.free(); await opening;
        ok('the read came, with the first one in it', $('wchatLog').querySelectorAll('.wchat-msg.me[data-log]').length === 2);
        window.__answer = { ['POST ' + chat]: [{ status: 504, body: { error: 'No answer within 280 s.' } }] };
        box.value = 'ok'; await webChatSend(); window.__answer = {};
        window.__override[chat] = { messages: [...older, ...first, ...(secondArrives ? copy() : [])] };
        await reopen();
      };
      try {
        await round(true);
        eq('the second arrived: nothing comes back', [box.value, $('wchatErr').textContent], ['', '']);
        await round(false);
        eq('it did not: it comes back', box.value, 'ok');
        ok('with the note: ' + $('wchatErr').textContent, /may not have been delivered/.test($('wchatErr').textContent));
      } finally {
        window.__answer = {}; delete window.__override[chat];
        webChatUnsure.clear(); box.value = ''; $('wchatErr').textContent = '';
        if (webChatDlg.open) webChatDlg.close();
      }
    },
    webChatSentBeforeTheReadShowsOnce: async () => {
      seenReply('a2');
      // HB-1041: sent while the conversation loads, and the read holds it already (by its message id, with its answer):
      // one bubble each, whether the answer comes before the read or after it.
      const list = await (await fetch('/v1/agents')).json();
      const a = list[1];
      const chat = '/v1/agents/' + a.id + '/chat';
      const box = $('wchatText');
      const realFetch = window.__reply;
      const older = [{ role: 'user', text: 'hello', at: new Date(Date.now() - 30 * 60000).toISOString() }, { role: 'assistant', text: 'Hello again.', at: new Date(Date.now() - 30 * 60000).toISOString() }];
      const count = (sel, text) => [...$('wchatLog').querySelectorAll(sel)].filter((el) => el.textContent === text).length;
      try {
        for (const answerFirst of [true, false]) {
          const how = answerFirst ? 'answered before the read' : 'answered after the read';
          box.value = ''; $('wchatErr').textContent = ''; webChatUnsure.clear();
          if (webChatDlg.open) webChatDlg.close();
          let readGate = null, sendGate = null, sent = null;
          window.__intercept([`GET ${chat}`, `POST ${chat}`], async (input, init = {}) => {
            const path = String(typeof input === 'string' ? input : input.url).split('?')[0], method = (init.method || 'GET').toUpperCase();
            if (path === chat && method === 'GET' && !readGate) await window.__heldReply((r) => { readGate = r; });
            else if (path === chat && method === 'POST' && !sendGate) { sent = JSON.parse(init.body); await window.__heldReply((r) => { sendGate = r; }); }
            return realFetch(input, init);
          });
          const opening = openWebChatPanel(a.id);
          await until(() => readGate);
          box.value = 'hello';
          const sending = webChatSend();
          await until(() => sendGate);
          ok(how + ': the send carries its id', /^[0-9a-f-]{36}$/.test(sent?.messageId || ''));
          const at = new Date().toISOString();
          window.__answer = { ['POST ' + chat]: [{ body: { reply: 'Hi there.' } }] };
          window.__override[chat] = { messages: [...older, { role: 'user', text: 'hello', at, messageId: sent.messageId }, { role: 'assistant', text: 'Hi there.', at }] };
          if (answerFirst) { sendGate(); await sending; readGate(); await opening; }
          else { readGate(); await opening; sendGate(); await sending; }
          eq(how + ': the older "hello" and this one, each once', count('.wchat-msg.me', 'hello'), 2);
          eq(how + ': its answer once', count('.wchat-msg:not(.me)', 'Hi there.'), 1);
          ok(how + ': nothing still thinking', !$('wchatLog').querySelector('.wchat-msg.wait'));
          window.__reply = realFetch; window.__answer = {};
        }
      } finally {
        window.__reply = realFetch;
        window.__answer = {}; delete window.__override[chat];
        webChatUnsure.clear(); box.value = ''; $('wchatErr').textContent = '';
        if (webChatDlg.open) webChatDlg.close();
      }
    },
    webChatRefusedTextIsNotLost: async () => {
      seenReply('a2');
      seenReply('a3');
      // Review of HB-0446, and HB-0477: a refusal returns the text to its own agent's box, ahead of anything typed since, and takes out only its own bubble.
      const list = await (await fetch('/v1/agents')).json();
      const a = list[1], b = list[2];
      const chat = '/v1/agents/' + a.id + '/chat', chatB = '/v1/agents/' + b.id + '/chat';
      const log = $('wchatLog'), box = $('wchatText');
      const mine = () => [...log.querySelectorAll('.wchat-msg.me')].map((m) => m.textContent);
      const realFetch = window.__reply;
      // The send waits here, so the person can type, close and switch meanwhile.
      const hold = (status, error) => {
        let release;
        window.__intercept(`POST ${chat}`, () => {
          window.__reply = realFetch;
          return window.__heldReply((r) => { release = () => r(new Response(JSON.stringify({ error }), { status })); });
        });
        return () => release();
      };
      window.__override[chat] = { messages: [{ role: 'user', text: 'older delivered' }, { role: 'assistant', text: 'older reply' }] };
      window.__override[chatB] = { messages: [] };
      try {
        await openWebChatPanel(a.id);
        // Finding: typed while waiting, then refused. Both stay, the refused text first.
        let go = hold(409, 'It is still answering your last message.');
        box.value = 'first line';
        let sending = webChatSend();
        box.value = 'next line';
        go(); await sending;
        eq('both kept, the refused text first', box.value, 'first line\nnext line');
        eq('its bubble left', mine(), ['older delivered']);
        box.value = '';
        // Finding: closed and reopened while it waited. The refusal takes nothing that was delivered.
        go = hold(429, 'Too many this hour.');
        box.value = 'pending message';
        sending = webChatSend();
        await sleep(0);
        webChatDlg.close();
        await openWebChatPanel(a.id);
        eq('the log reloaded without it', mine(), ['older delivered']);
        go(); await sending;
        eq('a delivered message stays', mine(), ['older delivered']);
        eq('and the text is back', box.value, 'pending message');
        // Finding: refused text is A's: not in B's box, and Enter there does not send it.
        webChatDlg.close();
        await openWebChatPanel(b.id);
        eq('B has an empty box', box.value, '');
        const posts = calls('POST', new RegExp(chatB + '$')).length;
        box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await sleep(0);
        eq('Enter sends nothing to B', calls('POST', new RegExp(chatB + '$')).length, posts);
        // A draft stays with its agent both ways.
        box.value = 'for B only';
        webChatDlg.close();
        await openWebChatPanel(a.id);
        eq('A has its text back', box.value, 'pending message');
        webChatDlg.close();
        await openWebChatPanel(b.id);
        eq('and B has its own', box.value, 'for B only');
        box.value = '';
        webChatDlg.close();
        await openWebChatPanel(a.id);
        box.value = '';
        // HB-0477: switched to another agent while it waited: the text waits in A's box, and B's is left alone.
        go = hold(409, 'It is busy (being rebuilt or moved) — try again shortly.');
        box.value = 'sent, then switched';
        sending = webChatSend();
        await sleep(0);
        webChatDlg.close();
        await openWebChatPanel(b.id);
        box.value = 'typing to B';
        go(); await sending;
        eq("B's box is untouched", box.value, 'typing to B');
        ok('the toast says where it went: ' + $('toastBox').textContent, $('toastBox').textContent.includes('back in its box'));
        webChatDlg.close();
        await openWebChatPanel(a.id);
        eq("A's box has it", box.value, 'sent, then switched');
        box.value = '';
        // The same with the chat closed altogether.
        go = hold(403, 'Web chat is not on for you with this agent.');
        box.value = 'sent, then closed';
        sending = webChatSend();
        await sleep(0);
        webChatDlg.close();
        go(); await sending;
        await openWebChatPanel(a.id);
        eq('closed: it is there on reopening', box.value, 'sent, then closed');
        box.value = '';
        // Finding: a 502 can follow the gateway's "accepted", so it may have got through: never offered for sending again.
        const before = mine().length;
        for (const [status, error] of [[502, 'The turn did not complete, and the message may have reached it.'], [500, 'Internal Server Error']]) {
          window.__answer = { ['POST ' + chat]: [{ status, body: { error } }] };
          box.value = 'maybe delivered ' + status;
          await webChatSend();
          ok(status + ': it stays as sent', mine().includes('maybe delivered ' + status));
          eq(status + ': nothing to send again', box.value, '');
          ok(status + ': and it says so: ' + $('wchatErr').textContent, /may have/.test($('wchatErr').textContent));
        }
        eq('two bubbles more', mine().length, before + 2);
      } finally {
        window.__reply = realFetch; window.__answer = {};
        delete window.__override[chat]; delete window.__override[chatB];
        webChatUnsure.clear();
        box.value = '';
        if (webChatDlg.open) webChatDlg.close();
      }
    },

    webChatEndsWithTheSession: async () => {
      seenReply('w1');
      loginReply();
      // Review of HB-0446: a 401 and a sign-in do not reload the page. Nothing of one person's chat reaches the next, and the same person gets their words back.
      const list = await (await fetch('/v1/agents')).json();
      const base = list.find((a) => a.id === 'a1');
      const account = await (await fetch('/v1/account')).json();
      const chat = '/v1/agents/w1/chat';
      const box = $('wchatText'), log = $('wchatLog');
      const posts = () => calls('POST', chat).length;
      const realFetch = window.__reply;
      const expire = async () => {
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = {};
      };
      const signIn = async (ownerId) => {
        window.__override['/v1/account'] = { ...account, ownerId };
        $('loginUser').value = 'next-person'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        ok('signed in', !loginDlg.open);
      };
      window.__override['/v1/agents'] = [...list, { ...base, id: 'w1', name: 'Book Club', role: 'user', ownerId: 'o2', webChat: true, botUsername: undefined, deepLink: undefined, otherChannels: [] }];
      window.__override[chat] = { messages: [{ role: 'user', text: 'First person line' }, { role: 'assistant', text: 'Reply to the first person' }] };
      try {
        await refresh(true);
        // Chat closed when the session ends: the next account's box is empty.
        await openWebChatPanel('w1');
        box.value = 'First person draft';
        webChatDlg.close();
        await expire();
        await signIn('someone-else');
        await openWebChatPanel('w1');
        ok("the next account can open its own chat", webChatDlg.open);
        eq('the next account has an empty box', box.value, '');
        webChatDlg.close();
        // Chat open when the session ends: it closes, with what it showed; Enter sends nothing.
        await signIn('o1');
        await openWebChatPanel('w1');
        await until(() => log.querySelector('.wchat-msg'));
        box.value = 'A draft with the chat open';
        await expire();
        ok('the chat closed with the session', !webChatDlg.open);
        eq('and nothing of it is left on the page', [box.value, log.textContent], ['', '']);
        const before = posts();
        box.value = 'typed by nobody'; await webChatSend();
        eq('nothing can be sent into the old chat', posts(), before);
        box.value = '';
        await signIn('someone-else');
        ok('and it stays closed after the sign-in', !webChatDlg.open);
        eq('that draft is not for them either', [...webChatDrafts.values()], []);
        await signIn('o1');
        // The same person back: their words are still theirs.
        await openWebChatPanel('w1');
        box.value = 'Still mine';
        await expire();
        await signIn('o1');
        await openWebChatPanel('w1');
        eq('the same account gets its draft back', box.value, 'Still mine');
        box.value = '';
        // Signed in, and who it is cannot be read yet: nothing of the last person's opens.
        box.value = 'Waits for a name';
        await expire();
        scenarioReply('GET /v1/account', { error: 'made up' }, 500);
        $('loginUser').value = 'next-person'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        ok('the old fleet has left the home screen', !document.querySelector('#v2groups [data-v2id]'));
        const reads = calls('GET', chat).length;
        await openWebChatPanel('w1');
        eq('no chat opens or reads until the account is known', [webChatDlg.open, box.value, calls('GET', chat).length], [false, '', reads]);
        delete window.__routes['GET /v1/account'];
        await refresh(false);
        await openWebChatPanel('w1');
        eq('the verified returning owner can reopen their draft', [webChatDlg.open, box.value], [true, 'Waits for a name']);
        box.value = '';
        // A send on an ended session never arrived: it goes back, and only to whoever wrote it.
        window.__answer = { ['POST ' + chat]: [{ status: 401, body: { error: 'auth required' } }] };
        box.value = 'Sent too late';
        await webChatSend();
        await until(() => loginDlg.open);
        ok('no word of a maybe: ' + $('toastBox').textContent, !/may have|auth required/.test($('toastBox').textContent));
        window.__answer = {};
        await signIn('o1');
        await openWebChatPanel('w1');
        eq('a 401 gives the text back', box.value, 'Sent too late');
        ok('and it left the log', ![...log.querySelectorAll('.wchat-msg.me')].some((m) => m.textContent === 'Sent too late'));
        box.value = '';
        window.__answer = { ['POST ' + chat]: [{ status: 401, body: { error: 'auth required' } }] };
        box.value = 'Not for the next person';
        await webChatSend();
        await until(() => loginDlg.open);
        window.__answer = {};
        await signIn('someone-else');
        await openWebChatPanel('w1');
        eq('it does not go to another account', box.value, '');
        // Still waiting when the next person signs in: its refusal lands nowhere they can see.
        let release;
        window.__intercept(`POST ${chat}`, () => {
          window.__reply = realFetch;
          return window.__heldReply((r) => { release = () => r(new Response(JSON.stringify({ error: 'Too many this hour.' }), { status: 429 })); });
        });
        box.value = 'Waiting while the session ended';
        const sending = webChatSend();
        await sleep(0);
        await expire();
        await signIn('o1');
        await openWebChatPanel('w1');
        release(); await sending;
        eq('a late refusal stays out of the next box', box.value, '');
        ok('and Send is free', !$('wchatSend').disabled);
        // A cancelled second factor at a sensitive step: nothing was delivered, and the person is still signed in.
        window.__answer = { ['POST ' + chat]: [{ status: 401, body: { error: 'second factor', secondFactor: 'step-up' } }], 'GET /v1/second-factor': [{ body: { methods: [] } }] };
        box.value = 'Second factor cancelled';
        const stepped = webChatSend();
        await until(() => sfDlg.open);
        await sfCancel();
        await stepped;
        window.__answer = {};
        eq('a cancelled factor gives the text back', box.value, 'Second factor cancelled');
        eq('and says only that', $('wchatErr').textContent, 'The second factor was not given.');
        box.value = '';
        // No answer: a sentence, then the advice.
        window.__answer = { ['POST ' + chat]: [{ reject: 'Failed to fetch' }] };
        box.value = 'No answer at all';
        await webChatSend();
        eq('the wording', $('wchatErr').textContent, 'Failed to fetch. It may have got through: reopen this chat to see before you send it again.');
        webChatUnsure.clear();
        // The rest of what a page held for one person goes when another account signs in.
        webChatDlg.close();
        moveAgentsToSource('p-made-up', 'Spare key');
        $('reportWhat').value = 'What the first person was reporting';
        $('reportTitle').value = 'First person title';
        reportCur = { id: 'r1', title: 'First person title', body: 'First person body' };
        $('reportBody').value = 'First person body'; $('reportRTitle').value = 'First person title';
        aiRowsDrawn = { p1: { model: 'm', models: '' } };
        applyModelState = { profileId: 'p1' }; migrateState = { id: 'p1', name: 'Old' };
        await expire();
        ok('held for the same person meanwhile', moveSourceState && reportCur);
        await signIn('someone-else');
        ok('the open dialog closed', !moveSourceDlg.open);
        eq('nothing kept', [moveSourceState, reportCur, applyModelState, migrateState, aiRowsDrawn], [null, null, null, null, {}]);
        eq('the report boxes are empty', ['reportWhat', 'reportTitle', 'reportBody', 'reportRTitle'].map((id) => $(id).value), ['', '', '', '']);
      } finally {
        window.__reply = realFetch; window.__answer = {};
        delete window.__override[chat]; delete window.__override['/v1/agents']; delete window.__override['/v1/account'];
        delete window.__routes['GET /v1/account'];
        box.value = '';
        if (webChatDlg.open) webChatDlg.close();
        if (moveSourceDlg.open) moveSourceDlg.close();
        if (loginDlg.open) loginDlg.close();
        await refresh(true);
      }
    },
    webChatMaybeDeliveredComesBack: async () => {
      seenReply('a2');
      // Review of HB-0446: a message kept as sent is not lost when the log is redrawn from the server, and is never sent again by itself.
      const list = await (await fetch('/v1/agents')).json();
      const a = list[1];
      const chat = '/v1/agents/' + a.id + '/chat';
      const box = $('wchatText');
      const posts = () => calls('POST', chat).length;
      const fail = async (text, answer) => {
        window.__answer = { ['POST ' + chat]: [answer] };
        box.value = text;
        await webChatSend();
        window.__answer = {};
      };
      const reopen = async () => {
        webChatDlg.close();
        await openWebChatPanel(a.id);
        await until(() => !$('wchatEmpty') || !$('wchatEmpty').textContent.includes('Loading'));
      };
      window.__override[chat] = { messages: [{ role: 'user', text: 'said before' }, { role: 'assistant', text: 'a reply' }] };
      try {
        await openWebChatPanel(a.id);
        await until(() => $('wchatLog').querySelector('.wchat-msg'));
        // The finding: not delivered, reopened as the page advised.
        await fail('Eight thousand careful characters', { status: 502, body: { error: 'The turn did not complete, and the message may have reached it.' } });
        eq('kept as sent, the box empty', box.value, '');
        let n = posts();
        await reopen();
        eq('not in the log: it comes back to the box', box.value, 'Eight thousand careful characters');
        ok('with a note: ' + $('wchatErr').textContent, /may not have been delivered/.test($('wchatErr').textContent));
        eq('and nothing is sent by itself', posts(), n);
        // Sending it takes the note off, and it is not offered again.
        window.__answer = { ['POST ' + chat]: [{ body: { reply: 'ok' } }] };
        await webChatSend();
        window.__answer = {};
        eq('the note went with the send', $('wchatErr').textContent, '');
        await reopen();
        eq('offered once', box.value, '');
        // It did arrive: nothing to offer, and no note.
        await fail('This one arrived', { status: 504, body: { error: 'No answer within 280 s.' } });
        window.__override[chat] = { messages: [{ role: 'user', text: 'said before' }, { role: 'user', text: 'This one arrived' }] };
        await reopen();
        eq('in the log: nothing comes back', [box.value, $('wchatErr').textContent], ['', '']);
        // The same words said earlier do not prove these arrived.
        await fail('said before', { reject: 'Failed to fetch' });
        await reopen();
        eq('an earlier "same words" is not this message', box.value, 'said before');
        box.value = '';
        // When the log cannot be read, it is not known either way: kept, and asked again next time.
        await fail('Unknown for now', { status: 502, body: { error: 'The turn did not complete.' } });
        window.__override[chat] = { messages: [], note: 'Its conversation cannot be read right now.' };
        await reopen();
        eq('no log, no offer', box.value, '');
        window.__answer = { ['GET ' + chat]: [{ status: 502, body: { error: "Couldn't read your conversation just now — try again." } }] };
        await reopen();
        window.__answer = {};
        eq('a failed read, no offer', box.value, '');
        window.__override[chat] = { messages: [] };
        await reopen();
        eq('then it is offered', box.value, 'Unknown for now');
        box.value = '';
        // Ahead of what was typed since, in the order they were sent.
        await fail('first', { status: 500, body: { error: 'Internal Server Error' } });
        await fail('second', { status: 500, body: { error: 'Internal Server Error' } });
        box.value = 'typed since';
        await reopen();
        eq('in order, ahead of the typing', box.value, 'first\nsecond\ntyped since');
      } finally {
        window.__answer = {};
        delete window.__override[chat];
        webChatUnsure.clear();
        box.value = '';
        if (webChatDlg.open) webChatDlg.close();
      }
    },
    webChatRefusalKeepsTheMessage: async () => {
      // HB-0446: a message refused before delivery goes back in the box; only one that may have got through stays as sent.
      const list = await (await fetch('/v1/agents')).json();
      const a = list[1];
      seenReply(a.id);
      window.__override['/v1/agents/' + a.id + '/chat'] = { messages: [] };
      const path = 'POST /v1/agents/' + a.id + '/chat';
      try {
        await openWebChat(a.id);
        const log = $('wchatLog'), box = $('wchatText');
        const send = async (text, answer) => {
          window.__answer = { [path]: [answer] };
          box.value = text;
          await webChatSend();
          return { bubble: [...log.querySelectorAll('.wchat-msg.me')].some((m) => m.textContent.includes(text)), box: box.value, err: $('wchatErr').textContent };
        };
        for (const [status, error] of [[409, 'It is busy (being rebuilt or moved) — try again shortly.'], [429, "That's 60 messages this hour — try again in 12 minutes."], [409, 'It is not running right now. Ask its owner to start it.']]) {
          const text = 'A long made-up message ' + status + error.length;
          const r = await send(text, { status, body: { error } });
          eq('refused ' + status + ': back in the box, not in the log, and said', r, { bubble: false, box: text, err: error });
          box.value = '';
        }
        const late = await send('It may have got through', { status: 504, body: { error: 'No answer within 90 s. It may still be working.' } });
        eq('no answer in time: it stays as sent', [late.bubble, late.box], [true, '']);
        const lost = await send('The network went', { reject: 'Failed to fetch' });
        eq('nor when the answer never came', [lost.bubble, lost.box], [true, '']);
      } finally {
        window.__answer = {}; delete window.__override['/v1/agents/' + a.id + '/chat'];
        if (webChatDlg.open) webChatDlg.close();
      }
    },
    guestChatOpensTheNewestChoice: async () => {
      seenReply('w1');
      seenReply('w2');
      // HB-0991: 💬 Chat for A, then B while A's access is read; B answers first, then A: B's chat stays.
      const h = auditHold();
      const keys = ['/v1/agents', '/v1/agents/w1/console/access', '/v1/agents/w2/console/access'];
      try {
        const list = await (await fetch('/v1/agents')).json();
        const base = list.find((a) => a.id === 'a1');
        const guest = (id, name) => ({ ...base, id, name, role: 'user', ownerId: 'o2', webChat: true, botUsername: undefined, deepLink: undefined, otherChannels: [] });
        window.__override['/v1/agents'] = [...list, guest('w1', 'Book Club'), guest('w2', 'Garden Club')];
        window.__override['/v1/agents/w1/console/access'] = { role: 'guest', console: 'identity', session: 'agent:book-club:guest:0123456789abcdef' };
        window.__override['/v1/agents/w2/console/access'] = { role: 'guest', console: 'identity', session: 'agent:garden-club:guest:fedcba9876543210' };
        await refresh(false);
        h.once('/v1/agents/w1/console/access');
        const first = openWebChat('w1');
        await until(() => h.held.length === 1);
        await openWebChat('w2');
        ok('B opened', $('consoleDlg').open && $('consoleTitle').textContent === 'Garden Club');
        await h.free(); await first;
        eq("A's late answer leaves B's chat open", [$('consoleTitle').textContent, $('consoleFrame').getAttribute('src')],
          ['Garden Club', '/v1/agents/w2/console-ui/chat?session=agent%3Agarden-club%3Aguest%3Afedcba9876543210']);
        const closed = new Promise(resolve => consoleDlg.addEventListener('close', resolve, { once: true }));
        closeConsole();
        await closed;
        location.hash = '#console=w1';
        await until(() => consoleDlg.open && consoleGuestAgentId === 'w1');
        eq('the CLI link opens the guest conversation', $('consoleFrame').getAttribute('src'),
          '/v1/agents/w1/console-ui/chat?session=agent%3Abook-club%3Aguest%3A0123456789abcdef');
      } finally {
        await h.free();
        if ($('consoleDlg').open) closeConsole();
        for (const k of keys) delete window.__override[k];
        await refresh(false);
      }
    },
  });
