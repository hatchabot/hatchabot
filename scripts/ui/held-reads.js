  /** Requests matching these paths are held until a scenario answers each, in any order; end() answers what is left
   *  and lets go. firstOnly answers every later match at once (503), so an extra request cannot hang the scenario. */
  const heldReads = (paths, method = 'GET', { firstOnly = false } = {}) => {
    const real = window.__reply, waiting = [], taken = [];
    let started, received = false;
    window.__intercept([].concat(paths).map(path => method + ' ' + path), (input, init = {}) => {
      if (firstOnly && received) return new Response('{}', { status: 503 });
      received = true;
      const url = String(typeof input === 'string' ? input : input.url);
      return window.__heldReply(resolve => {
        waiting.push({ url, body: init.body, signal: init.signal, resolve, answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) });
        started?.();
      });
    });
    const take = async url => {
      const row = await until(() => waiting.find(w => w.url === url));
      waiting.splice(waiting.indexOf(row), 1); taken.push(row);
      return row;
    };
    // Arm immediately before the action. Native response/file reads need no virtual deadline.
    const startedDuring = async action => {
      const request = new Promise(resolve => { started = resolve; });
      let observer;
      const dialog = new Promise((_, reject) => {
        observer = new MutationObserver(records => {
          for (const { target } of records) {
            if (!target.matches('dialog[open]')) continue;
            reject(new Error('Unexpected dialog ' + target.id + ' while waiting for ' + method + ' ' + paths));
            if (target.id === 'sfDlg') sfDrop(); // close alone reopens an unanswered factor prompt
            else target.close();
          }
        });
        observer.observe(document, { subtree: true, attributes: true, attributeFilter: ['open'] });
      });
      try {
        const work = action();
        await Promise.race([request, dialog, work.then(() => {
          throw new Error('Operation finished without requesting ' + method + ' ' + paths);
        })]);
        return { work };
      } finally { started = undefined; observer.disconnect(); }
    };
    return { waiting, take, startedDuring, end: () => { window.__reply = real; for (const w of [...waiting.splice(0), ...taken.splice(0)]) w.answer({ error: 'Ended, for the test.' }, 503); } };
  };
  const openCreatePool = () => {
    $('fabBtn').click();
    $('agentTelegram').click();
  };
  const checkCreatePool = count => {
    ok('New agent stays open with Telegram selected', $('createDlg').open && $('agentTelegram').checked);
    const visible = id => $(id).getClientRects().length > 0;
    eq('Telegram shows the pool choice or empty-stock message', [visible('agentPoolRow'), visible('agentPoolEmptyNote')], [count > 0, !count]);
    eq('Create shows the available count', $('agentPoolCount').textContent, count ? '(' + count + ' ready' + (myAccount.prefs?.ownBotsOnly ? ', yours only' : '') + ')' : '');
  };
  Object.assign(T, {
    poolCountKeepsNewestReply: async () => {
      const held = heldReads('/v1/pool'), original = poolAvail;
      try {
        poolAvail = 3; openCreatePool(); checkCreatePool(3);
        await refresh(false); await refresh(false);
        eq('one pool read for each refresh', held.waiting.length, 2);
        held.waiting.pop().answer({ availableBots: 0, bots: [] });
        await until(() => poolAvail === 0);
        const stale = trackedAnswer(JSON.stringify({ availableBots: 7, bots: [] }));
        held.waiting.shift().resolve(stale); await stale.handled();
        checkCreatePool(0);
        const first = refreshPoolCount(), second = refreshPoolCount();
        held.waiting.pop().answer({ error: 'Unavailable' }, 503); await second;
        checkCreatePool(0);
        held.waiting.shift().answer({ availableBots: 4, bots: [] }); await first;
        checkCreatePool(4);
      } finally {
        held.end(); poolAvail = original;
        if ($('createDlg').open) $('createDlg').close();
      }
    },
    poolCountKeepsParkedBot: async () => {
      const held = heldReads('/v1/pool'), stock = poolAvail, fleet = agents, account = myAccount, answers = window.__answer;
      const sources = profiles;
      try {
        await refresh(false);
        agents = []; myAccount = { ...account, hostOwner: true }; poolAvail = 0;
        renderSetup();
        window.__answer = { ...answers, 'POST /v1/pool': [{ status: 201, body: { availableBots: 1, username: 'homework_helper_bot' } }] };
        $('wizBotToken').value = 'made-up-setup-bot'; $('wizBotBtn').click();
        openCreatePool(); checkCreatePool(0);
        await until(() => held.waiting.length === 2 && $('setup').textContent.includes('Telegram bot ready (1 parked)'));
        checkCreatePool(1);
        const card = $('setupCard');
        profiles = [{ ...sources[0], name: 'Changed source' }]; renderSetup();
        ok('a change to the AI step replaced the confirming card', card !== $('setupCard'));
        // Another tab took the bot. The confirming guide reconciles even with its original poll still pending.
        held.waiting.pop().answer({ availableBots: 0, bots: [] });
        await until(() => poolAvail === 0 && $('wizBotBtn'));
        const stale = trackedAnswer(JSON.stringify({ availableBots: 5, bots: [] }));
        held.waiting.shift().resolve(stale); await stale.handled();
        checkCreatePool(0);
      } finally {
        held.end(); window.__answer = answers; profiles = sources; poolAvail = stock; agents = fleet; myAccount = account;
        if ($('createDlg').open) $('createDlg').close();
        renderSetup();
      }
    },
    poolCountParkRetryEndsWithOpening: async () => {
      const path = '/v1/pool', post = heldReads(path, 'POST'), before = calls('POST', path).length;
      const fleet = agents, account = myAccount, original = poolAvail, open = setupOpen;
      try {
        agents = [{ ...v2Find('a1'), role: 'owner', state: 'RUNNING', ops: false, botUsername: '' }];
        myAccount = { ...account, hostOwner: true }; poolAvail = 0; noteSetupOpen(true); renderSetup();
        $('wizBotToken').value = 'first-draft';
        const park = wizardAddBot();
        await until(() => post.waiting.length === 1);
        $('setupCard').open = false; await until(() => !setupOpen);
        $('setupCard').open = true; await until(() => setupOpen);
        $('wizBotToken').value = 'next-draft';
        const challenge = trackedAnswer(JSON.stringify({ secondFactor: 'step-up' }), { status: 401 });
        post.waiting.shift().resolve(challenge); await challenge.handled();
        ok('the reopened guide asks for no factor for the old park', !$('sfDlg').open);
        await park;
        eq('the old opening sent once and left the new token alone', [calls('POST', path).length - before, $('wizBotToken').value, $('sfDlg').open], [1, 'next-draft', false]);
      } finally { sfDrop(); post.end(); agents = fleet; myAccount = account; poolAvail = original; noteSetupOpen(open); renderSetup(); }
    },
    poolCountLateParkAcrossAccounts: async () => {
      const post = heldReads('/v1/pool', 'POST'), counts = heldReads('/v1/pool');
      const stock = poolAvail, fleet = agents, account = myAccount;
      const was = { person: pagePerson, away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, wanted: pageReloadWanted, reloads: window.__reloads };
      try {
        pagePersonIs('first-student', true);
        agents = []; myAccount = { ...account, hostOwner: true }; poolAvail = 0; renderSetup();
        $('wizBotToken').value = 'first-draft'; $('wizBotBtn').click();
        await until(() => post.waiting.length === 1);
        pagePersonIs('second-student', true); renderSetup();
        $('wizBotToken').value = 'next-draft';
        const next = refreshPoolCount();
        const reply = trackedAnswer(JSON.stringify({ availableBots: 1, username: 'homework_helper_bot' }), { status: 201 });
        post.waiting.shift().resolve(reply); await reply.handled();
        eq('the late confirmation leaves the new stock and draft', [poolAvail, $('wizBotToken').value], [0, 'next-draft']);
        eq('only the new account read is pending', counts.waiting.length, 1);
        openCreatePool(); checkCreatePool(0);
        counts.waiting.shift().answer({ availableBots: 4, bots: [] }); await next;
        checkCreatePool(4);
      } finally {
        counts.end(); post.end(); poolAvail = stock; agents = fleet; myAccount = account;
        clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = was.wanted;
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__reloads = was.reloads;
        if ($('createDlg').open) $('createDlg').close();
        renderSetup();
      }
    },
    inviteQuestionStaysWithItsOpening: async () => {
      const byHand = window.__confirmByHand, answers = window.__answer;
      try {
        window.__confirmByHand = true;
        const path = '/v1/agents/a1/invites';
        for (const stale of ['@first_student', '']) {
          window.__answer = { ['POST ' + path]: [{ status: 201, body: { code: 'CURRENT', path: '/join/CURRENT' } }] };
          const before = calls('POST', path).length;
          const first = invite('a1', 'Homework Helper');
          await until(() => $('confirmDlg').open);
          $('confirmField').value = stale; $('confirmYes').click();
          // Replace the opening before the answered question's continuation can send.
          const second = invite('a1', 'Homework Helper');
          await first;
          eq('a superseded answer never sends, including a blank one', calls('POST', path).length, before);
          await until(() => $('confirmDlg').open);
          $('confirmField').value = '@second_student'; $('confirmYes').click();
          await second;
          eq('only the second named invitation is created', calls('POST', path).slice(before).map(c => c.body), [{ for: 'second_student' }]);
          ok('the current invitation is shown', $('inviteDlg').open);
          $('inviteDlg').close();
        }
      } finally {
        window.__confirmByHand = byHand; window.__answer = answers;
        if ($('confirmDlg').open) $('confirmNo').click();
        if ($('inviteDlg').open) $('inviteDlg').close();
      }
    },
    inviteReplyStaysWithSameAgentReopening: async () => {
      const h = heldReads('/v1/agents/a1/invites', 'POST');
      const prompt = window.__promptAnswer, dlg = $('inviteDlg');
      try {
        window.__promptAnswer = 'first_student';
        const first = invite('a1', 'Homework Helper');
        await until(() => h.waiting.length === 1);
        window.__promptAnswer = 'second_student';
        const second = invite('a1', 'Homework Helper');
        await until(() => h.waiting.length === 2);
        h.waiting[1].answer({ for: 'second_student', path: '/join/SECOND' }); await second;
        h.waiting[0].answer({ for: 'first_student', path: '/join/FIRST' }); await first;
        ok('the link and recipient belong to the second opening of A', dlg.open && $('invLink').textContent.endsWith('/join/SECOND') && $('invFor').textContent.includes('@second_student'));
      } finally { window.__promptAnswer = prompt; h.end(); if (dlg.open) dlg.close(); }
    },
    inviteHandleQuestionEndsWithSheet: async () => {
      const byHand = window.__confirmByHand, path = '/v1/agents/a1/invites', before = calls('POST', path).length;
      const agent = v2Find('a1'), role = agent.role;
      try {
        window.__confirmByHand = true;
        for (const end of ['close', 'lose ownership']) {
          openV2Agent('a1', 'sharing');
          $('tgInviteRow').querySelector('button').click();
          await until(() => $('confirmDlg').open);
          $('confirmField').value = '@@@'; $('confirmYes').click();
          await until(() => $('confirmDlg').open && $('confirmText').textContent.includes('is not an @handle'));
          if (end === 'close') v2Close();
          else { agent.role = 'member'; v2RefreshSheet(); }
          ok(end + ' dismisses the pending correction', !$('confirmDlg').open);
          eq('the invalid handle sends nothing', calls('POST', path).length, before);
        }
      } finally {
        if (role === undefined) delete agent.role; else agent.role = role;
        v2Close(); confirmPick(false); window.__confirmByHand = byHand;
      }
    },
    inviteSurvivesSharingPoll: async () => {
      const path = '/v1/agents/a1/invites', h = heldReads(path, 'POST');
      const byHand = window.__confirmByHand, prior = pairings.a1;
      const redraw = code => {
        const pane = $('v2Pane');
        pairings.a1 = [{ code, kind: 'telegram' }];
        v2RefreshSheet();
        ok('the poll replaced the Sharing pane for A', pane !== $('v2Pane') && sheetSession.id === 'a1' && sheetSession.tab === 'sharing');
      };
      try {
        window.__confirmByHand = true;
        openV2Agent('a1', 'sharing');
        $('tgInviteRow').querySelector('button').click();
        await until(() => $('confirmDlg').open);
        redraw('PAIR1');
        ok('the handle question stays open after the pairing changes', $('confirmDlg').open);
        $('confirmField').value = '@first_student'; $('confirmYes').click();
        await until(() => h.waiting.length === 1);
        redraw('PAIR2');
        h.waiting[0].answer({ for: 'first_student', path: '/join/FIRST' });
        await until(() => $('inviteDlg').open);
        ok('the original link and recipient are shown', $('invLink').textContent.endsWith('/join/FIRST') && $('invFor').textContent.includes('@first_student'));
      } finally {
        if (prior === undefined) delete pairings.a1; else pairings.a1 = prior;
        h.end(); v2Close(); confirmPick(false); window.__confirmByHand = byHand;
        if ($('inviteDlg').open) $('inviteDlg').close();
      }
    },
    inviteReplyStaysWithOriginSheet: async () => {
      const h = heldReads('/v1/agents/a1/invites', 'POST'), prompt = window.__promptAnswer;
      try {
        openV2Agent('a1', 'sharing');
        window.__promptAnswer = 'first_student';
        $('tgInviteRow').querySelector('button').click();
        await until(() => h.waiting.length === 1);
        openV2Agent('a2', 'sharing');
        const reply = trackedAnswer(JSON.stringify({ for: 'first_student', path: '/join/FIRST' }));
        h.waiting[0].resolve(reply); await reply.handled();
        ok('B’s sheet stays open without A’s invitation above it', v2AgentDlg.open && sheetSession.id === 'a2' && !$('inviteDlg').open);
      } finally { h.end(); window.__promptAnswer = prompt; if ($('inviteDlg').open) $('inviteDlg').close(); v2Close(); }
    },
    inviteRetryEndsWithSheetSwitch: async () => {
      const path = '/v1/agents/a1/invites', before = calls('POST', path).length;
      const prompt = window.__promptAnswer, answers = window.__answer;
      try {
        openV2Agent('a1', 'sharing');
        window.__promptAnswer = 'first_student';
        window.__answer = { ['POST ' + path]: [
          { status: 401, body: { secondFactor: 'step-up' } },
          { status: 201, body: { path: '/join/STALE' } },
        ] };
        await withSecondFactor('sheet invitation', inviteFromEdit, async () => {
          openV2Agent('a2', 'sharing');
          ok('disposing the only waiter closes its prompt', !sfPending && !$('sfDlg').open);
        });
        eq('A receives only the original invitation POST', calls('POST', path).slice(before).map(c => c.body), [{ for: 'first_student' }]);
        ok('B keeps its Sharing pane', sheetSession.id === 'a2' && !$('inviteDlg').open);
      } finally { window.__promptAnswer = prompt; window.__answer = answers; v2Close(); if ($('inviteDlg').open) $('inviteDlg').close(); }
    },
    inviteRetryEndsWithOpening: async () => {
      const path = '/v1/agents/a1/invites', before = calls('POST', path).length;
      const prompt = window.__promptAnswer, answers = window.__answer;
      try {
        window.__promptAnswer = 'first_student';
        window.__answer = { ['POST ' + path]: [
          { status: 401, body: { secondFactor: 'step-up' } },
          { status: 201, body: { for: 'second_student', path: '/join/SECOND' } },
          { status: 201, body: { for: 'first_student', path: '/join/FIRST' } },
        ] };
        await withSecondFactor('named invitation', () => invite('a1', 'Homework Helper'), async () => {
          window.__promptAnswer = 'second_student';
          await invite('a1', 'Homework Helper');
          await sfDone();
        });
        eq('giving the factor never resends the superseded request', calls('POST', path).slice(before).map(c => c.body.for), ['first_student', 'second_student']);
        ok('the second invitation is usable', $('inviteDlg').open && $('invLink').textContent.endsWith('/join/SECOND'));
        $('inviteDlg').close();
        window.__answer = { ['POST ' + path]: [
          { status: 401, body: { secondFactor: 'step-up' } },
          { status: 201, body: { for: 'second_student', path: '/join/VERIFIED' } },
        ] };
        await withSecondFactor('current invitation', () => invite('a1', 'Homework Helper'), () => sfDone());
        ok('the same challenge retries a current invitation', $('inviteDlg').open && $('invLink').textContent.endsWith('/join/VERIFIED'));
      } finally { window.__promptAnswer = prompt; window.__answer = answers; if ($('inviteDlg').open) $('inviteDlg').close(); }
    },
    agentUsageKeepsLatestRead: async () => {
      const h = heldReads('/v1/agents/a1/usage');
      const body = $('usageBody'), dlg = $('usageDlg');
      try {
        const first = openUsage('a1', 'Homework Helper');
        await until(() => h.waiting.length === 1);
        dlg.close();
        const reopened = openUsage('a1', 'Homework Helper');
        await until(() => h.waiting.length === 2);
        const refreshed = loadUsage();
        await until(() => h.waiting.length === 3);
        h.waiting[2].answer({ sessions: 0 });
        await refreshed;
        ok('the refresh answered', body.textContent.includes('No sessions yet'));
        const drawn = body.innerHTML;
        h.waiting[1].answer({ error: 'Earlier read failed' }, 503);
        await reopened;
        eq('the earlier error cannot replace the refresh', body.innerHTML, drawn);
        h.waiting[0].answer({ sessions: 1, byModel: [] });
        await first;
        eq('the earlier opening of this agent cannot replace the refresh', body.innerHTML, drawn);

        const closing = loadUsage();
        await until(() => h.waiting.length === 4);
        dlg.close();
        h.waiting[3].answer({ error: 'Read ended after close' }, 503);
        await closing;
        eq('a closed usage dialog leaves the last reading alone', body.innerHTML, drawn);
      } finally { h.end(); if (dlg.open) dlg.close(); }
    },
    agentUsageSwitchKeepsSecondAgent: async () => {
      const h = heldReads(['/v1/agents/a1/usage', '/v1/agents/a2/usage', '/v1/usage/spend']);
      const dlg = $('usageDlg'), body = $('usageBody');
      try {
        const first = openUsage('a1', 'Homework Helper');
        await until(() => h.waiting.length === 1);
        dlg.close();
        const second = openUsage('a2', 'Soccer Schedule');
        await until(() => h.waiting.length === 2);
        eq('the two totals reads ask for A and B in order', h.waiting.map(r => new URL(r.url, location.href).pathname),
          ['/v1/agents/a1/usage', '/v1/agents/a2/usage']);
        h.waiting[1].answer({ sessions: 2, totalTokens: 222 });
        await second;
        await until(() => h.waiting.length === 3);
        eq('the chart requests B', new URL(h.waiting[2].url, location.href).searchParams.get('agent'), 'a2');
        h.waiting[2].answer({ range: 'week', totals: { cost: 2, tokens: 17 }, models: [], buckets: [], bucketHours: 3 });
        await until(() => body.querySelector('.su-period.on'));
        const chart = body.querySelector('.spendchart');
        h.waiting[0].answer({ sessions: 1, totalTokens: 111 });
        await first;
        ok('B keeps its totals', body.firstElementChild.textContent.trim() === '222 tokens in all' && $('usageAgent').textContent === 'Soccer Schedule');
        ok('B keeps its rendered chart', chart.dataset.agent === 'a2' && chart === body.querySelector('.spendchart'));
      } finally { h.end(); if (dlg.open) dlg.close(); }
    },
    agentUsageChartEndsWithRead: async () => {
      const h = heldReads(['/v1/agents/a1/usage', '/v1/usage/spend']);
      const dlg = $('usageDlg'), body = $('usageBody');
      const totals = { sessions: 1, totalTokens: 123 };
      const finishChart = async (request, box) => {
        const res = trackedAnswer(JSON.stringify({ range: 'week', totals: { cost: 1 }, models: [], buckets: [], bucketHours: 3 }));
        request.resolve(res); await res.handled();
        ok('the obsolete chart stays undrawn and unobserved', box.isConnected && box.textContent.includes('Loading') && !spendChartsSeen.has(box));
      };
      try {
        const opening = openUsage('a1', 'Homework Helper');
        await until(() => h.waiting.length === 1);
        h.waiting[0].answer(totals); await opening;
        await until(() => h.waiting.length === 2);
        const oldChart = body.querySelector('.spendchart');
        const refresh = loadUsage();
        await until(() => h.waiting.length === 3);
        await finishChart(h.waiting[1], oldChart);
        h.waiting[2].answer(totals); await refresh;
        await until(() => h.waiting.length === 4);
        const currentChart = body.querySelector('.spendchart');
        dlg.close();
        dlg.dispatchEvent(new Event('close')); // Finish close-time pruning before the late chart can draw.
        await finishChart(h.waiting[3], currentChart);
      } finally { h.end(); if (dlg.open) dlg.close(); }
    },
    agentUsageRangeErrorAfterRefresh: async () => {
      const h = heldReads(['/v1/agents/a1/usage', '/v1/usage/spend']);
      const body = $('usageBody'), dlg = $('usageDlg'), savedRange = spendRange, stored = localStorage.getItem('hb-spend-range');
      try {
        spendRange = 'week';
        const opening = openUsage('a1', 'Homework Helper');
        await until(() => h.waiting.length === 1);
        h.waiting[0].answer({ sessions: 1, totalTokens: 123 }); await opening;
        await until(() => h.waiting.length === 2);
        h.waiting[1].answer({ range: 'week', totals: { cost: 1 }, models: [], buckets: [], bucketHours: 3 });
        await until(() => body.querySelector('.su-period.on'));
        const chart = body.querySelector('.spendchart'), selected = chart.querySelector('.su-period.on');
        const day = [...chart.querySelectorAll('.su-period')].find(b => b.textContent === '1 day');
        day.click();
        await until(() => h.waiting.length === 3);
        eq('the held read is the selected range', new URL(h.waiting[2].url, location.href).searchParams.get('range'), 'day');
        const refresh = loadUsage();
        await until(() => h.waiting.length === 4);
        const failure = trackedAnswer(JSON.stringify({ error: 'Earlier range failed' }), { status: 503 });
        h.waiting[2].resolve(failure); await failure.handled();
        ok('the displayed chart survives the obsolete range error', chart.isConnected && chart.querySelector('.su-period.on') === selected &&
          spendChartsSeen.has(chart) && !chart.textContent.includes('Earlier range failed'));
        h.waiting[3].answer({ sessions: 0 }); await refresh;
        ok('the fresh totals replace the previous chart', body.textContent.includes('No sessions yet'));
      } finally {
        h.end(); if (dlg.open) dlg.close(); spendRange = savedRange;
        if (stored === null) localStorage.removeItem('hb-spend-range'); else localStorage.setItem('hb-spend-range', stored);
      }
    },
    auditShowsItsOwnFilter: async () => {
      // HB-0913: an agent picked in the full log, then another before the first answered: the log is the one picked, in either order.
      const h = heldReads('/v1/events');
      const ev = (name) => [{ at: new Date().toISOString(), event: 'agent.started', agentName: name }];
      const list = () => $('auditList').textContent;
      const pick = (id) => { $('auditAgent').value = id; $('auditAgent').dispatchEvent(new Event('change', { bubbles: true })); };
      try {
        const opening = openAudit('a1');
        await until(() => h.waiting.length === 1);
        pick('a2');
        await until(() => h.waiting.length === 2);
        const [a1, a2] = h.waiting.splice(0);
        ok('each read asks for its agent', a1.url.includes('agentId=a1') && a2.url.includes('agentId=a2'));
        a2.answer(ev('Soccer Schedule'));
        await until(() => list().includes('Soccer Schedule'));
        a1.answer(ev('Homework Helper')); await opening; await sleep(50);
        ok('the slower answer for the agent picked before is not drawn: ' + list().replace(/\s+/g, ' ').slice(0, 80), list().includes('Soccer Schedule') && !list().includes('Homework Helper'));
        // The other order: the older answer comes first, and is not drawn; the newer one is.
        $('auditList').innerHTML = '';
        pick('a1'); pick('a2');
        await until(() => h.waiting.length === 2);
        const [older, newer] = h.waiting.splice(0);
        older.answer(ev('Homework Helper')); await sleep(50);
        ok('an older answer that comes first is not drawn', !list().includes('Homework Helper'));
        newer.answer(ev('Soccer Schedule'));
        await until(() => list().includes('Soccer Schedule'));
        // Nor an older read's error.
        pick('a1'); pick('a2');
        await until(() => h.waiting.length === 2);
        const [failed, fine] = h.waiting.splice(0);
        fine.answer(ev('Soccer Schedule')); await sleep(50);
        failed.answer({ error: 'The log could not be read.' }, 500); await sleep(50);
        ok("nor an older read's error", list().includes('Soccer Schedule') && !list().includes('could not be read'));
        eq('the filter still says the agent picked', $('auditAgent').value, 'a2');
      } finally { h.end(); if (auditDlg.open) auditDlg.close(); }
    },
    machineLineKeepsWhatItKnew: async () => {
      // HB-1043: a runner offline and a late backup, then a read of the machine that fails: both stay, on the line and in Alerts.
      const now = Date.now(), owner = myAccount.hostOwner, was = v2MachineInfo;
      window.__override['/v1/hosts'] = [{ id: 'h1', name: 'This machine', kind: 'local', hostname: 'home-box', agentCount: 3 }, { id: 'h2', name: 'Laptop runner', kind: 'cloud', agentCount: 2, reachable: false }];
      window.__override['/v1/backups'] = { backups: [{ date: new Date(now - 5 * 864e5).toISOString().slice(0, 10), hasKey: true, hasDb: true, complete: true, sizeBytes: 1024, volumes: [] }], keepDays: 14, missing: [] };
      window.__override['/v1/runtime'] = { imageVersion: '2026.9.6', upgradeAvailable: false };
      const keys = () => v2MachineAlerts().map((x) => x.key.split(':')[0]).sort();
      myAccount.hostOwner = true;
      try {
        await v2LoadMachine(true);
        eq('first: the runner and the backups', keys(), ['backup', 'runner-down']);
        // Every part of the read fails: what was known stays.
        window.__answer = { 'GET /v1/hosts': [{ status: 500, body: { error: 'Down, for the test.' } }], 'GET /v1/backups': [{ status: 500, body: {} }], 'GET /v1/runtime': [{ reject: 'Failed to fetch' }] };
        await v2LoadMachine(true);
        eq('a failed read: both still said', keys(), ['backup', 'runner-down']);
        const line = $('v2Machine').textContent;
        ok('and on the line: ' + line.replace(/\s+/g, ' ').slice(0, 160), line.includes('not answering') && line.includes('days old') && line.includes('OpenClaw 2026.9.6'));
        // A part that is read again is taken as it comes: the runner answers now; the backups read fails and stays.
        window.__override['/v1/hosts'] = [{ id: 'h1', name: 'This machine', kind: 'local', hostname: 'home-box', agentCount: 3 }, { id: 'h2', name: 'Laptop runner', kind: 'cloud', agentCount: 2, reachable: true }];
        window.__answer = { 'GET /v1/backups': [{ status: 500, body: {} }] };
        await v2LoadMachine(true);
        eq('the runner back, the backups as they were', keys(), ['backup']);
      } finally {
        window.__answer = {}; myAccount.hostOwner = owner;
        for (const k of ['/v1/hosts', '/v1/backups', '/v1/runtime']) delete window.__override[k];
        v2MachineInfo = was; v2PaintMachine();
      }
    },
    machineAlertsSayProxyOnAppPort: async () => {
      // HB-1239 review: a reverse proxy still pointed at the app's own port puts everyone behind it in one
      // sign-in limit. The account says so for the machine's owner, and Alerts carry it with what to change.
      const owner = myAccount.hostOwner, was = v2MachineInfo, pa = myAccount.proxyOnAppPort;
      window.__override['/v1/hosts'] = [{ id: 'h1', name: 'This machine', kind: 'local', hostname: 'home-box', agentCount: 3 }];
      window.__override['/v1/backups'] = { backups: [{ date: new Date().toISOString().slice(0, 10), hasKey: true, hasDb: true, complete: true, sizeBytes: 1024, volumes: [] }], keepDays: 14, missing: [] };
      window.__override['/v1/runtime'] = { imageVersion: '2026.9.6', upgradeAvailable: false };
      myAccount.hostOwner = true;
      try {
        await v2LoadMachine(true);
        eq('none without it', v2MachineAlerts().filter((x) => x.key.startsWith('proxy-on-app-port')).length, 0);
        myAccount.proxyOnAppPort = { at: '2026-11-24T10:00:00.000Z', lastSeen: '2026-11-24T10:20:00.000Z', port: 8080, proxyPort: 8094 };
        const it = v2MachineAlerts().find((x) => x.key.startsWith('proxy-on-app-port'));
        eq('said, with what to change', it && it.why, "a proxy on this machine sends visitors to port 8080, where they all share one sign-in limit: one person's wrong passwords lock out everyone. Point it at 127.0.0.1:8094 instead (in a Caddyfile: reverse_proxy 127.0.0.1:8094)");
      } finally {
        myAccount.hostOwner = owner;
        if (pa === undefined) delete myAccount.proxyOnAppPort; else myAccount.proxyOnAppPort = pa;
        for (const k of ['/v1/hosts', '/v1/backups', '/v1/runtime']) delete window.__override[k];
        v2MachineInfo = was; v2PaintMachine();
      }
    },
    machineAlertsOnTheLineWithNoManager: async () => {
      // HB-1463: the machine's alerts are the Hatchabot agent's tile's. With no Hatchabot agent, the machine line at
      // the foot of the home screen carries the ones it does not say already (the proxy notice, a failed drill).
      const owner = myAccount.hostOwner, was = v2MachineInfo, pa = myAccount.proxyOnAppPort, today = new Date().toISOString().slice(0, 10);
      window.__override['/v1/hosts'] = [{ id: 'h1', name: 'This machine', kind: 'local', hostname: 'home-box', agentCount: 3 },
        { id: 'h2', name: 'Laptop runner', kind: 'runner', reachable: false, agentCount: 2 }];
      window.__override['/v1/backups'] = { backups: [{ date: today, hasKey: true, hasDb: true, complete: true, sizeBytes: 1024, volumes: [] }], keepDays: 14, missing: [] };
      window.__override['/v1/runtime'] = { imageVersion: '2026.9.6', upgradeAvailable: false };
      window.__override['/v1/backups/readiness'] = { newestSet: today, newestFresh: true, staleDays: 2, canRestore: true, agents: [],
        drill: { every: 'off', hours: { from: 5, to: 7 }, run: { status: 'idle' }, last: { at: new Date(Date.parse(today + 'T00:00:00') - 6000_000).toISOString(), day: today, set: today, passed: false, checked: 12, failed: 1, restored: 11, database: 'ok', key: 'ok' } } };
      myAccount.hostOwner = true;
      myAccount.proxyOnAppPort = { at: '2026-11-24T10:00:00.000Z', lastSeen: '2026-11-24T10:20:00.000Z', port: 8080, proxyPort: 8094 };
      const line = () => document.getElementById('v2Machine').textContent;
      const PROXY = 'A proxy on this machine sends visitors to port 8080', DRILL = 'The last restore drill (' + today + ') failed';
      try {
        await v2LoadReadiness(true); await v2LoadMachine(true); renderV2();
        // With the Hatchabot agent: on its tile, not on the line.
        const mgr = agents.find((a) => a.ops);
        ok('the manager carries them', agentAttention(mgr).some((x) => x.key.startsWith('proxy-on-app-port')) && agentAttention(mgr).some((x) => x.key.startsWith('drill:')));
        ok('not on the line then: ' + line(), !line().includes(PROXY) && !line().includes(DRILL));
        // No Hatchabot agent: the line says them, once each, beside what it says already.
        const list = await (await fetch('/v1/agents')).json();
        window.__override['/v1/agents'] = list.filter((a) => !a.ops);
        await refresh(false);
        ok('no Hatchabot agent in the list', !agents.some((a) => a.ops));
        ok('the proxy notice is on the line: ' + line(), line().includes(PROXY + ', where they all share one sign-in limit') && line().includes('reverse_proxy 127.0.0.1:8094'));
        ok('the failed drill is on the line', line().includes(DRILL + ' — its backups may not bring every agent back'));
        eq('each once', [line().split(PROXY).length - 1, line().split(DRILL).length - 1], [1, 1]);
        ok('the runner not answering stays its own part, once: ' + line(), line().split("isn't answering").length === 1 && line().split('not answering').length === 2);
        ok('marked as warnings', [...document.querySelectorAll('#v2Machine .warn')].some((el) => el.textContent.startsWith('A proxy on this machine')));
      } finally {
        myAccount.hostOwner = owner;
        if (pa === undefined) delete myAccount.proxyOnAppPort; else myAccount.proxyOnAppPort = pa;
        for (const k of ['/v1/hosts', '/v1/backups', '/v1/runtime', '/v1/backups/readiness', '/v1/agents']) delete window.__override[k];
        v2Readiness = null; v2ReadinessAt = 0; v2MachineInfo = was; await refresh(false); v2PaintMachine();
      }
    },
    handoverCutOffIsAnAlert: async () => {
      // HB-1481: an agent a bot handover stopped, cut off by a restart, says so in Alerts; nothing did.
      const a = agents.find((x) => x.id === 'a1');
      const line = (x) => agentAttention(x).find((i) => i.key.startsWith('handover-cut:'));
      ok('no line without the mark', !line({ ...a, state: 'STOPPED' }));
      const said = line({ ...a, state: 'STOPPED', handoverCutOff: true });
      ok('the line says what happened and what to do: ' + said?.why, !!said && /cut off by a restart/.test(said.why) && /press Start/.test(said.why));
    },
    budgetClassLineOwnKey: async () => {
      // HB-1477 review: the line a class's move to another source leaves has an Alerts key of its own, so an owner who
      // cleared the budget's earlier "Over" line still sees it, and again once it is judged on the new source.
      const a = agents.find((x) => x.id === 'a1');
      const keyOf = (budget) => agentAttention({ ...a, budget }).find((x) => x.key.startsWith('budget:'))?.key;
      const over = { month: '2026-11', level: 100, usd: 20, atLimit: 'cheaper', line: 'Over its $20 budget for November: $25.00 so far' };
      const plain = keyOf(over), pending = keyOf({ ...over, classMovedSource: 'pending' }), cheapest = keyOf({ ...over, classMovedSource: 'cheapest' });
      ok('each its own: ' + [plain, pending, cheapest].join(' '), !!plain && !!pending && !!cheapest && new Set([plain, pending, cheapest]).size === 3);
      // HB-1549: the model the switch is on is in the key, so a second switch, to another model, shows after the first was cleared.
      const onHaiku = keyOf({ ...over, downgraded: { at: 'now', to: 'anthropic/claude-haiku-4-5' } }), onSonnet = keyOf({ ...over, downgraded: { at: 'now', to: 'claude-sonnet-5' } });
      ok('a switch to another model has a key of its own: ' + [onHaiku, onSonnet].join(' '), !!onHaiku && !!onSonnet && new Set([plain, onHaiku, onSonnet]).size === 3 && onHaiku.endsWith(':to-claude-haiku-4-5'));
    },
    machineLineKeepsFocus: async () => {
      // HB-1463 review: renderV2 paints the machine line on every refresh; the same markup is left alone, so its
      // "Check all agents" button keeps keyboard focus (and a tooltip its icon) across the poll.
      const was = v2MachineInfo;
      try {
        v2MachineInfo = { hosts: [{ id: 'h1', name: 'This machine', kind: 'local', hostname: 'home-box', agentCount: 3 }], backup: null, runtime: { imageVersion: '2026.9.6' } };
        renderV2();
        const btn = document.getElementById('v2MachineCheckAll');
        ok('the button is there', !!btn);
        btn.focus();
        eq('focused', document.activeElement?.id, 'v2MachineCheckAll');
        renderV2(); renderV2();
        eq('still focused after the refreshes', document.activeElement?.id, 'v2MachineCheckAll');
        ok('the same button, not a new one', document.getElementById('v2MachineCheckAll') === btn);
        // A change is still painted.
        v2MachineInfo = { ...v2MachineInfo, runtime: { imageVersion: '2026.9.8' } };
        renderV2();
        ok('a change is painted: ' + document.getElementById('v2Machine').textContent, document.getElementById('v2Machine').textContent.includes('OpenClaw 2026.9.8'));
      } finally { document.activeElement?.blur?.(); v2MachineInfo = was; v2PaintMachine(); }
    },
    membersLinkedOnAnyApp: async () => {
      // HB-1045: a member linked on Discord or Slack only is linked, with the app named: no "hasn't messaged yet", no door to open again.
      try {
        window.__override['/v1/agents/a1/members'] = [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: { telegram: '11' }, account: true, webChat: false },
          { userId: 'member-dc', displayName: 'Sam', role: 'user', status: 'active', identities: { discord: 'dc-made-up-sam' }, account: false, webChat: false },
          { userId: 'member-sl', displayName: 'Jo', role: 'user', status: 'active', identities: { slack: 'U0MADEUP1' }, account: false, webChat: false },
          { userId: 'member-two', displayName: 'Lee', role: 'user', status: 'active', channelUserId: '13', identities: { telegram: '13', discord: 'dc-made-up-lee' }, account: false, webChat: false },
          { userId: 'member-new', displayName: 'Maria', role: 'user', status: 'active', identities: {}, account: false, webChat: false }];
        openV2Agent('a1', 'sharing');
        const rows = await until(() => { const r = [...document.querySelectorAll('#tgMemberList .pair')]; return r.length === 5 ? r : null; });
        const [owner, sam, jo, lee, maria] = rows.map((r) => r.textContent.replace(/\s+/g, ' '));
        ok('Discord only: linked, and where: ' + sam, sam.includes('✓ linked on Discord') && !sam.includes("hasn't messaged yet") && !sam.includes('Let them in again'));
        ok('Slack only: linked, and where: ' + jo, jo.includes('✓ linked on Slack') && !jo.includes("hasn't messaged yet") && !jo.includes('Let them in again'));
        ok('the owner: linked on Telegram: ' + owner, owner.includes('✓ linked on Telegram'));
        ok('both apps named: ' + lee, lee.includes('✓ linked on Telegram and Discord'));
        ok('its ids in the tip', rows[3].querySelector('[title]').title === 'Telegram id 13 · Discord id dc-made-up-lee');
        ok('never messaged: said, and the door offered: ' + maria, maria.includes("hasn't messaged yet") && maria.includes('Let them in again') && !maria.includes('linked'));
      } finally {
        v2Close();
        delete window.__override['/v1/agents/a1/members'];
      }
    },
    webChatOnAnAppSeatKeepsItsDoor: async () => {
      // HB-1136 review: joined by a Telegram invite, never wrote, then given web chat: still "hasn't messaged yet",
      // with the door to open again. One who came in for web chat alone is told neither.
      try {
        window.__override['/v1/agents/a1/members'] = [
          { userId: 'o1', role: 'owner', status: 'active', channelUserId: '11', identities: { telegram: '11' }, account: true, webChat: false, joinedByAppInvite: false },
          { userId: 'member-app', displayName: 'Sam', role: 'user', status: 'active', identities: {}, account: true, webChat: true, joinedByAppInvite: true },
          { userId: 'member-web', displayName: 'Jo', role: 'user', status: 'active', identities: {}, account: true, webChat: true, joinedByAppInvite: false }];
        openV2Agent('a1', 'sharing');
        const rows = await until(() => { const r = [...document.querySelectorAll('#tgMemberList .pair')]; return r.length === 3 ? r : null; });
        const [, sam, jo] = rows.map((r) => r.textContent.replace(/\s+/g, ' '));
        ok('came in on Telegram, then web chat: the door is offered: ' + sam, sam.includes("hasn't messaged yet") && sam.includes('Let them in again'));
        ok('web chat alone: no bot to message: ' + jo, !jo.includes("hasn't messaged yet") && !jo.includes('Let them in again'));
      } finally {
        v2Close();
        delete window.__override['/v1/agents/a1/members'];
      }
    },
    olderAnswersDrawNothing: async () => {
      // HB-1624: reads that take a turn with latest() and had no race of their own here: the inbox count, who is signed in,
      // and the report's drafts. Each asked twice, the first answering last: what the second said stays.
      const was = { ...myAccount }, at = new Date().toISOString();
      const drafts = () => [...document.querySelectorAll('#reportDrafts button')].map((b) => b.textContent.replace(/\s+/g, ' '));
      const two = async (re, first, second) => {
        const h = heldReads(re);
        try {
          const older = first(); await until(() => h.waiting.length === 1);
          const newer = second(); await until(() => h.waiting.length === 2);
          const [a, b] = h.waiting.splice(0);
          return { h, older, newer, a, b };
        } catch (e) { h.end(); throw e; }
      };
      let h;
      try {
        // The inbox count.
        let r = await two('/v1/inbox', refreshInboxBadge, refreshInboxBadge); h = r.h;
        r.b.answer({ shares: [], total: 1 }); await r.newer;
        eq('the newer count', $('v2InboxCount').textContent, '1');
        r.a.answer({ shares: [], total: 3 }); await r.older;
        eq('the older count, answered last, is not drawn', $('v2InboxCount').textContent, '1');
        h.end();
        // Who is signed in: the same person's account read twice.
        r = await two('/v1/account', loadMyAccount, loadMyAccount); h = r.h;
        r.b.answer({ ...was, email: 'newer@example.com' }); await r.newer;
        r.a.answer({ ...was, email: 'older@example.com' }); await r.older;
        eq('the account is the newer read', myAccount.email, 'newer@example.com');
        h.end();
        // The report's drafts: the list read as it opens, then again.
        r = await two('/v1/problem-reports', () => openReport(), reportLoadDrafts); h = r.h;
        r.b.answer([{ id: 'd2', title: 'Newer draft', createdAt: at }]); await r.newer;
        ok('the newer list: ' + drafts().join(' | '), drafts().some((t) => t.includes('Newer draft')));
        r.a.answer([{ id: 'd1', title: 'Older draft', createdAt: at }]); await r.older;
        ok('the older list, answered last, is not drawn: ' + drafts().join(' | '), drafts().some((t) => t.includes('Newer draft')) && !drafts().some((t) => t.includes('Older draft')));
      } finally {
        h?.end();
        if ($('reportDlg').open) $('reportDlg').close();
        await loadMyAccount(); await refreshInboxBadge();
      }
    },
    baseBuildReadAgainWhileItRuns: async () => {
      // HB-1624: the Runtime tab's base build line is read again 3 s after a read that says a build runs, while Settings
      // is open, by one poll however often the tab is drawn. Its 3 s waits are held here and let go one at a time.
      const K = '/v1/runtime/build', running = { running: true, candidate: true, version: '2026.9.9', startedAt: '2026-11-25T09:30:00.000Z', log: '' };
      const native = window.setTimeout, waits = [];
      window.setTimeout = function (f, ms, ...args) { if (Number(ms) === 3000 && f.name === 'run') { waits.push(f); return -1; } return native.call(window, f, ms, ...args); };
      window.__override[K] = running;
      const h = heldReads('/v1/runtime/build');
      try {
        if (aiDlg.open) aiDlg.close();
        void openAiDlg('runtime');
        await until(() => h.waiting.length === 1);
        pollBaseBuild(); // drawn again while the first read is out
        await until(() => h.waiting.length === 2);
        for (const w of h.waiting.splice(0)) w.answer(running);
        await sleep(100);
        eq('one wait, not one for each time it was drawn', waits.length, 1);
        waits.shift()();
        await until(() => h.waiting.length === 1);
        h.waiting.shift().answer(running);
        await until(() => waits.length === 1);
        eq('read again while it runs', $('rtBuildLog').textContent.trim(), 'Building an image for OpenClaw 2026.9.9…');
        aiDlg.close();
        waits.shift()(); await sleep(100);
        eq('not once Settings is closed', [h.waiting.length, waits.length], [0, 0]);
      } finally {
        window.setTimeout = native;
        h.end(); rtBuildPoll?.();
        delete window.__override[K];
        if (aiDlg.open) aiDlg.close();
      }
    },
    healthDisposesItsRead: async () => {
      const real = window.__reply, route = 'GET /v1/agents/a1/health';
      let release;
      try {
        for (const leave of ['switch', 'close', 'dismiss']) {
          openV2Agent('a1', 'overview');
          let started, signal;
          const reading = new Promise(resolve => { started = resolve; });
          const held = window.__heldReply(resolve => { release = resolve; });
          window.__intercept(route, async (input, init) => {
            signal = init.signal;
            started();
            await held;
            return new Response(JSON.stringify({ reachable: false, status: 'unreachable' }));
          });
          const first = v2InlineHealth('a1', 'Homework Helper');
          await reading;
          const neighbor = v2Find('a2'), group = neighbor.group;
          try {
            neighbor.group = 'Made-up group';
            v2RefreshSheet();
            ok('a household poll keeps the open Health check', !signal.aborted && !$('v2HealthSlot').hidden);
          } finally { neighbor.group = group; }
          const old = $('healthBody');
          if (leave === 'dismiss') {
            byText('#v2HealthSlot button', 'Close').click();
            ok('dismiss cancels this read before another begins', signal.aborted && document.activeElement.dataset.onClick === 'v2InlineHealth');
          } else if (leave === 'switch') openV2Agent('a2', 'overview'); else v2Close();
          ok(leave + ' cancels the health request and removes its controls', signal.aborted && !old.isConnected);
          window.__reply = real;
          if (leave !== 'dismiss') openV2Agent('a1', 'overview');
          window.__override['/v1/agents/a1/health'] = { reachable: true, status: 'healthy', doctor: { checksRun: 0, findings: [] } };
          await v2InlineHealth('a1', 'Homework Helper');
          const focus = document.activeElement;
          release(); await first;
          if (leave === 'dismiss') ok('the old reply leaves focus on Check health', document.activeElement === focus && focus.dataset.onClick === 'v2InlineHealth');
          eq(leave + ' ignores the late answer in the detached form', old.textContent, 'Checking…');
          ok(leave + ' leaves the new Health result intact', $('healthBody').textContent.includes('Responding') && !$('healthBody').textContent.includes('Not answering'));
          const agent = v2Find('a1'), model = agent.model;
          try {
            agent.model = 'model-after-health'; v2RefreshSheet();
            const ai = [...$('v2Pane').querySelectorAll('.v2row')].find(row => row.querySelector('.v2k')?.textContent === 'AI');
            ok('Overview shows the changed model', ai?.textContent.includes(agent.model));
            ok('the completed Health result stays visible', !$('v2HealthSlot').hidden && $('healthBody').textContent.includes('Responding'));
          } finally { agent.model = model; }
          byText('#v2HealthSlot button', 'Close').click();
          ok('Close dismisses Health and returns focus within Overview', v2AgentDlg.open && $('v2HealthSlot').hidden && document.activeElement.dataset.onClick === 'v2InlineHealth');
        }
      } finally { release?.(); window.__reply = real; delete window.__override['/v1/agents/a1/health']; v2Close(); }
    },
    healthStaysWithItsAgent: async () => {
      // HB-1046: A's health checked, then B's before A's answered: B's sheet shows B's answer, in either order, and never A's error.
      const h = heldReads(['/v1/agents/a1/health', '/v1/agents/a2/health']);
      const body = () => $('healthBody').textContent.replace(/\s+/g, ' ');
      const lint = { findings: [], checksRun: 3, mutedCount: 0 };
      const check = async (id) => {
        openV2Agent(id, 'overview');
        await until(() => $('v2HealthSlot'));
        const n = h.waiting.length;
        byText('#v2AgentDlg button', 'Check health').click();
        await until(() => h.waiting.length === n + 1);
      };
      try {
        await check('a1'); await check('a2');
        let [a, b] = h.waiting.splice(0);
        ok('each check asks for its agent', a.url.includes('/a1/') && b.url.includes('/a2/'));
        b.answer({ reachable: true, status: 'healthy', ok: true, doctor: lint });
        await until(() => body().includes('Responding'));
        a.answer({ reachable: false, status: 'unreachable' }); await sleep(50);
        ok("A's slower answer is not drawn under B: " + body().slice(0, 120), body().includes('Responding') && !body().includes('Not answering'));
        ok("the pane is B's", $('v2HealthSlot').contains($('healthBody')) && v2AgentId === 'a2');
        // The other order: A's answer first, not drawn; then B's, drawn.
        await check('a1'); await check('a2');
        [a, b] = h.waiting.splice(0);
        a.answer({ reachable: false, status: 'unreachable' }); await sleep(50);
        ok('an older answer that comes first is not drawn', !body().includes('Not answering'));
        b.answer({ reachable: true, status: 'healthy', ok: true, doctor: lint });
        await until(() => body().includes('Responding'));
        // Nor an older check's error.
        await check('a1'); await check('a2');
        [a, b] = h.waiting.splice(0);
        b.answer({ reachable: true, status: 'healthy', ok: true, doctor: lint });
        await until(() => body().includes('Responding'));
        a.answer({ error: 'The gateway check failed, for the test.' }, 500); await sleep(50);
        ok("nor an older check's error", body().includes('Responding') && !body().includes('failed, for the test'));
      } finally { h.end(); v2Close(); }
    },
    budgetsKeepOtherRowsDrafts: async () => {
      budgetReply('a1');
      spendAlertReply('a2');
      // HB-1051: drafts in two rows of All budgets; saving one keeps the other's, and the row saved shows what the server keeps.
      const month = new Date().toISOString().slice(0, 7);
      const row = (id, name, usd, every) => ({ id, name, state: 'RUNNING', billing: 'api', spent: 4, lastMonth: 3, monthlyNow: 6, suggested: 10,
        ...(usd ? { budget: { scope: id, usd, atLimit: 'warn', month, spent: 4, pct: Math.round(400 / usd), level: 0, resetsOn: 'next 1st' } } : {}),
        ...(every ? { alertEvery: { every, month, spent: 4, passed: 0, next: every } } : {}) });
      const answer = (rows) => { window.__override['/v1/budgets'] = { month, tz: 'UTC', agents: rows }; };
      const f = (id) => document.querySelector('#budgetsBody [id="' + id + '"]');
      const reread = async (mark) => { await until(() => window.__calls.slice(mark).some((c) => c.method === 'GET' && c.path === '/v1/budgets')); await sleep(100); };
      answer([row('a1', 'Homework Helper', 20), row('a2', 'Soccer Schedule', 30), row('a3', 'Piano Practice', 15)]);
      try {
        openBudgets();
        await until(() => f('bgUsd_a3'));
        f('bgUsd_a1').value = '60';
        f('bgUsd_a2').value = '77'; f('bgAt_a2').value = 'pause'; f('bgStep_a2').value = '9';
        f('bgStep_a2').focus();
        // A's 60 is kept; Piano Practice's budget was changed elsewhere meanwhile, with nothing typed in its row.
        answer([row('a1', 'Homework Helper', 60), row('a2', 'Soccer Schedule', 30), row('a3', 'Piano Practice', 25)]);
        let mark = window.__calls.length;
        f('bgUsd_a1').parentElement.querySelector('button').click();
        await until(() => window.__calls.slice(mark).some((c) => c.method === 'PUT' && c.path === '/v1/agents/a1/budget'));
        await reread(mark);
        eq("B's drafts stay", [f('bgUsd_a2').value, f('bgAt_a2').value, f('bgStep_a2').value], ['77', 'pause', '9']);
        ok('the focus too', document.activeElement === f('bgStep_a2'));
        eq('A shows what the server keeps, as drawn', [f('bgUsd_a1').value, f('bgUsd_a1').defaultValue], ['60', '60']);
        eq('a row with nothing typed shows the server now', f('bgUsd_a3').value, '25');
        // B's step saved: its step shows the server's, its limit drafts stay.
        answer([row('a1', 'Homework Helper', 60), row('a2', 'Soccer Schedule', 30, 9), row('a3', 'Piano Practice', 25)]);
        mark = window.__calls.length;
        f('bgStep_a2').parentElement.querySelector('button').click();
        await until(() => window.__calls.slice(mark).some((c) => c.method === 'PUT' && c.path === '/v1/agents/a2/spend-alert'));
        await reread(mark);
        eq("B's step as kept, as drawn", [f('bgStep_a2').value, f('bgStep_a2').defaultValue], ['9', '9']);
        eq("and its limit's drafts still there", [f('bgUsd_a2').value, f('bgAt_a2').value], ['77', 'pause']);
      } finally {
        delete window.__override['/v1/budgets'];
        if (aiDlg.open) aiDlg.close();
      }
    },
    budgetReadsDrawTheNewest: async () => {
      budgetReply('a1');
      budgetReply('a2');
      // HB-1051: two rows of All budgets saved one after the other, their reads answered in either order: only the newest
      // is drawn, and both rows saved show what the server keeps.
      const month = new Date().toISOString().slice(0, 7);
      const row = (id, name, usd) => ({ id, name, state: 'RUNNING', billing: 'api', spent: 4, lastMonth: 3, monthlyNow: 6, suggested: 10,
        budget: { scope: id, usd, atLimit: 'warn', month, spent: 4, pct: Math.round(400 / usd), level: 0, resetsOn: 'next 1st' } });
      const body = (a1, a2) => ({ month, tz: 'UTC', agents: [row('a1', 'Homework Helper', a1), row('a2', 'Soccer Schedule', a2)] });
      const f = (id) => document.querySelector('#budgetsBody [id="' + id + '"]');
      // The agent sheet's own budget row reads the same list: out of the way, so each save here makes one read.
      const sheetRow = $('v2BudgetRow');
      sheetRow?.removeAttribute('id');
      const h = heldReads('/v1/budgets');
      const save = async (id, usd) => {
        const n = h.waiting.length;
        f('bgUsd_' + id).value = String(usd);
        f('bgUsd_' + id).parentElement.querySelector('button').click();
        await until(() => h.waiting.length === n + 1);
        return h.waiting[n];
      };
      try {
        openBudgets();
        await until(() => h.waiting.length >= 1);
        for (const w of h.waiting.splice(0)) w.answer(body(20, 30));
        await until(() => f('bgUsd_a2'));
        // Saved A, then B; A's read, begun before B was saved, lands last.
        let a = await save('a1', 60), b = await save('a2', 77);
        b.answer(body(60, 77)); await sleep(100);
        a.answer(body(60, 30)); await sleep(100);
        h.waiting.length = 0;
        eq("B's box keeps what was saved, not the older read's", [f('bgUsd_a2').value, f('bgUsd_a2').defaultValue], ['77', '77']);
        eq("and A's", [f('bgUsd_a1').value, f('bgUsd_a1').defaultValue], ['60', '60']);
        // The other order: A's read first, then B's. The newest drawn shows both rows as the server keeps them, A's
        // changed elsewhere meanwhile: not A's 61 kept as if it were still typed.
        a = await save('a1', 61); b = await save('a2', 78);
        a.answer(body(65, 77)); await sleep(100);
        b.answer(body(65, 78)); await sleep(100);
        h.waiting.length = 0;
        eq('both as kept, as drawn', [f('bgUsd_a1').value, f('bgUsd_a1').defaultValue, f('bgUsd_a2').value, f('bgUsd_a2').defaultValue], ['65', '65', '78', '78']);
      } finally {
        h.end();
        if (sheetRow) sheetRow.id = 'v2BudgetRow';
        if (aiDlg.open) aiDlg.close();
      }
    },
    setupGuideKeepsTyping: async () => {
      // HB-1140: a token half pasted into the setup guide, and the poll draws the guide again: the field, its text and the focus stay;
      // another step changed meanwhile (the guide drawn anew) keeps what is typed in the fields still there.
      const was = { profiles, account: myAccount, open: setupOpen, keys: fleetKeys };
      try {
        profiles = []; myAccount = { ...myAccount, hostOwner: true }; setupOpen = true; fleetKeys = { ...fleetKeys, media: false };
        renderSetup();
        const box = $('setupToken') || $('setupApiKey');
        ok('the guide asks for the AI', !!box);
        box.value = 'made-up-half-pasted'; $('setupModel').value = 'claude-sonnet-5';
        box.focus(); box.setSelectionRange(4, 4);
        $('setupErr').textContent = 'Paste a token, for the test.';
        renderSetup(); renderSetup(); // two polls, nothing changed
        const same = $('setupToken') || $('setupApiKey');
        ok('the same field, with its text: ' + same.value, same === box && box.value === 'made-up-half-pasted');
        ok('the focus stays', document.activeElement === box);
        eq('and what it said', $('setupErr').textContent, 'Paste a token, for the test.');
        // A shared key saved meanwhile: that step changes and the guide is drawn anew; the AI step's typing and focus carry over.
        fleetKeys = { ...fleetKeys, media: true };
        renderSetup();
        const now = $('setupToken') || $('setupApiKey');
        ok('drawn anew', now !== box && $('setup').textContent.includes('Shared Gemini key saved'));
        eq('what is typed is kept', [now.value, $('setupModel').value], ['made-up-half-pasted', 'claude-sonnet-5']);
        ok('with the focus and the caret', document.activeElement === now && now.selectionStart === 4);
      } finally {
        profiles = was.profiles; myAccount = was.account; setupOpen = was.open; fleetKeys = was.keys;
        document.activeElement?.blur?.();
        renderSetup();
      }
    },
    knocksFromOneRead: async () => {
      // HB-1142: the poll reads every knock in one bounded read; each shows on its agent, on the home screen and in its sheet,
      // the newest read wins in either order, and a turn-away reads them again.
      const chat = agents.filter((a) => a.state === 'RUNNING' && v2ChannelKinds(a).length && v2Mine(a) && !a.ops).slice(0, 2);
      ok('two chat agents in the stub', chat.length === 2);
      const [x, y] = chat;
      scenarioReply('POST /v1/agents/' + y.id + '/pairing/deny', { denied: true });
      const knock = (a, code, who, kind = 'telegram') => ({ agentId: a.id, agentName: a.name, kind, code, channelUserId: 'u-' + code, ...(kind === 'telegram' ? { telegramId: 'u-' + code } : {}), username: who.toLowerCase(), firstName: who });
      const h = heldReads('/v1/pending');
      const joins = () => $('v2JoinList')?.textContent.replace(/\s+/g, ' ') ?? '';
      // A poll started, once its knock read is waiting: { done } settles when the poll does (returned bare, the promise was awaited).
      const poll = async () => { const n = h.waiting.length; pairTick = 0; const done = refresh(false); await until(() => h.waiting.length === n + 1); return { done }; };
      const confirms = window.__confirms.length, answer = window.__confirmAnswer;
      try {
        const mark = window.__calls.length;
        const one = await poll();
        h.waiting.shift().answer([knock(x, 'K1', 'Maria'), knock(y, 'K2', 'Sam', 'discord'), knock(x, 'K3', 'Lee')]);
        await one.done;
        eq('kept by agent, as the per-agent read gave them', [pairings[x.id].map((p) => [p.code, p.id, p.meta.firstName]), pairings[y.id].map((p) => [p.kind, p.code])],
          [[['K1', 'u-K1', 'Maria'], ['K3', 'u-K3', 'Lee']], [['discord', 'K2']]]);
        eq('no per-agent read', window.__calls.slice(mark).filter((c) => /\/pairing$/.test(c.path)).length, 0);
        const j = await until(() => joins().includes('Sam') && joins());
        ok('on the home screen, each with its agent: ' + j.slice(0, 200), j.includes('Maria wants to talk to ' + x.name) && j.includes('Sam wants to talk to ' + y.name + ' on Discord'));
        // Its sheet says who is knocking.
        openV2Agent(x.id, 'overview');
        const sheet = await until(() => { const t = $('v2AgentDlg').textContent; return t.includes('Maria') && t; });
        ok("in its sheet: Maria and Lee, not Sam", sheet.includes('Lee') && !sheet.includes('Sam wants'));
        v2Close();
        // Two polls; the older answer lands last: the newer is kept. Then the other order.
        const older = await poll(), newer = await poll();
        const [o, n] = h.waiting.splice(0);
        n.answer([knock(y, 'K4', 'Jo')]); await newer.done;
        o.answer([knock(x, 'K1', 'Maria')]); await older.done;
        eq('the older answer, landing last, is dropped', Object.keys(pairings), [y.id]);
        const older2 = await poll(), newer2 = await poll();
        const [o2, n2] = h.waiting.splice(0);
        o2.answer([knock(x, 'K1', 'Maria')]); await older2.done;
        n2.answer([]); await newer2.done;
        eq('the newer answer, landing last, is kept', Object.keys(pairings), []);
        // A failed read keeps what was found.
        const kept = await poll(); h.waiting.shift().answer([knock(y, 'K4', 'Jo')]); await kept.done;
        const failed = await poll(); h.waiting.shift().answer({ error: 'Down, for the test.' }, 503); await failed.done;
        eq('a failed read keeps the knocks', (pairings[y.id] ?? []).map((p) => p.code), ['K4']);
        // Turned away: read again at once, and the knock goes.
        window.__confirmAnswer = true;
        const deny = denyPair(y.id, 'K4', 'Jo', 'discord');
        await until(() => h.waiting.length === 1);
        h.waiting.shift().answer([]); await deny;
        eq('read again after a turn-away', pairings[y.id], undefined);
      } finally {
        h.end(); window.__confirmAnswer = answer; window.__confirms.length = confirms;
        v2Close();
        pairings = {}; pairTick = 0;
        await refresh(false);
      }
    },
    handledKnockLeaves: async () => {
      // HB-1142: a knock let in or turned away leaves the page at once, though the read after it fails (a failed read keeps
      // the knocks it had), and a read begun before it, answered after it, does not put it back.
      const chat = agents.filter((a) => a.state === 'RUNNING' && v2ChannelKinds(a).length && v2Mine(a) && !a.ops).slice(0, 2);
      ok('two chat agents in the stub', chat.length === 2);
      const [x, y] = chat;
      scenarioReply('POST /v1/agents/' + y.id + '/pairing/deny', { denied: true });
      scenarioReply('POST /v1/agents/' + x.id + '/pairing/approve', { approved: true, member: { displayName: 'Maria' } });
      scenarioReply('POST /v1/agents/' + x.id + '/pairing/deny', { denied: true });
      const knock = (a, code, who, kind = 'telegram') => ({ agentId: a.id, agentName: a.name, kind, code, channelUserId: 'u-' + code, ...(kind === 'telegram' ? { telegramId: 'u-' + code } : {}), username: who.toLowerCase(), firstName: who });
      const list = await (await fetch('/v1/agents')).json();
      const h = heldReads('/v1/pending');
      let lists = null;
      const joins = () => $('v2JoinList')?.textContent.replace(/\s+/g, ' ') ?? '';
      const codes = (id) => (pairings[id] ?? []).map((p) => p.code);
      const down = (w) => w.answer({ error: 'Down, for the test.' }, 503);
      const answer = window.__confirmAnswer;
      try {
        pairTick = 0;
        const first = refresh(false);
        await until(() => h.waiting.length === 1);
        h.waiting.shift().answer([knock(x, 'K1', 'Maria'), knock(x, 'K2', 'Sam', 'discord'), knock(y, 'K3', 'Lee')]);
        await first;
        await until(() => joins().includes('Lee'));
        // Let in, and the read after it fails.
        const letIn = approve(x.id, 'K1', false, 'telegram', 'Maria');
        await until(() => h.waiting.length === 1);
        down(h.waiting.shift()); await letIn;
        eq('let in: gone, the rest kept', [codes(x.id), codes(y.id)], [['K2'], ['K3']]);
        ok('and off the home screen: ' + joins().slice(0, 200), !joins().includes('Maria') && joins().includes('Lee'));
        // Turned away, and the read after it fails.
        window.__confirmAnswer = true;
        const away = denyPair(y.id, 'K3', 'Lee', 'telegram');
        await until(() => h.waiting.length === 1);
        down(h.waiting.shift()); await away;
        eq('turned away: gone', pairings[y.id], undefined);
        ok('off the home screen too', !joins().includes('Lee'));
        // A poll's read under way, then Sam turned away; the poll's answer, with Sam still in it, lands before the next read starts.
        pairTick = 0;
        const before = refresh(false);
        await until(() => h.waiting.length === 1);
        lists = heldReads('/v1/agents');
        const after = denyPair(x.id, 'K2', 'Sam', 'discord');
        await until(() => lists.waiting.length === 1);
        h.waiting.shift().answer([knock(x, 'K2', 'Sam', 'discord')]); await before;
        eq('a read from before it does not bring it back', pairings[x.id], undefined);
        lists.waiting.shift().answer(list);
        await until(() => h.waiting.length === 1);
        down(h.waiting.shift()); await after;
        eq('nor does the failed read after it', pairings[x.id], undefined);
      } finally {
        lists?.end(); h.end(); window.__confirmAnswer = answer;
        pairings = {}; pairTick = 0;
        await refresh(false);
      }
    },
    imagePinFollowsTheSave: async () => {
      // HB-1143: whether a pin rebuilds is the save's answer, not the page's last poll: an agent the page saw asleep that
      // woke since is asked about and rebuilt; one it saw running that stopped since is left for its next start.
      const toastText = () => $('toastBox').textContent;
      const tax = agents.find((a) => a.name === 'Tax Filing'), run = agents.find((a) => a.id === 'a1');
      ok('a stopped and a running agent in the stub', tax?.state === 'STOPPED' && run?.state === 'RUNNING');
      const tag = 'hatchabot/runtime:trial';
      const pin = async (a, state, rebuild) => {
        openV2Agent(a.id, 'advanced');
        const sel = $('editImage');
        await until(() => !sel.dataset.loading);
        const o = document.createElement('option'); o.value = tag; sel.replaceChildren(o); sel.value = tag;
        sel.dataset.agent = a.id; delete sel.dataset.loading;
        window.__answer = { ['PATCH /v1/agents/' + a.id]: [{ status: 200, body: { ...a, image: tag, state, runtimeRef: a.runtimeRef || 'made-up-ref', sameImage: false } }],
          ...(rebuild ? { ['POST /v1/agents/' + a.id + '/rebuild']: [{ status: 202, body: rebuild }] } : {}) };
        $('toastBox').textContent = '';
        const asked = window.__confirms.length, sent = calls('POST', new RegExp('/v1/agents/' + a.id + '/rebuild$')).length;
        await saveImagePin();
        return { asked: window.__confirms.slice(asked), sent: calls('POST', new RegExp('/v1/agents/' + a.id + '/rebuild$')).slice(sent) };
      };
      const confirms = window.__confirms.length;
      try {
        // Seen asleep, running now: asked, then rebuilt, the server deciding if it stopped meanwhile.
        let r = await pin(tax, 'RUNNING', { rebuilding: true });
        ok('asked first: ' + r.asked.join(' | '), r.asked.length === 1 && r.asked[0].includes('rebuilds "Tax Filing" now'));
        eq('then rebuilt, a stop meanwhile kept for its next start', r.sent.map((c) => c.body), [{ stoppedWaits: true }]);
        await until(() => toastText().includes('rebuilding onto it now'));
        // Refused: nothing sent, and it says when it moves.
        window.__confirmAnswer = false;
        r = await pin(tax, 'RUNNING');
        eq('refused: no rebuild', r.sent.length, 0);
        await until(() => toastText().includes('at its next rebuild'));
        window.__confirmAnswer = true;
        // Seen running, stopped now: nothing asked, nothing rebuilt (the save keeps it for its next start).
        r = await pin(run, 'STOPPED');
        eq('stopped since: not asked, not rebuilt', [r.asked.length, r.sent.length], [0, 0]);
        await until(() => toastText().includes('it moves onto it when it next starts'));
      } finally {
        window.__confirmAnswer = true; window.__answer = {}; window.__confirms.length = confirms;
        v2Close();
      }
    },
    statusSectionsNameTheirKind: async () => {
      // HB-1145: by Status, a failed agent and one that did not start again are both blocked, an asleep one and a stopped
      // one both stopped, as is a running one out of reach: each section is named for its kind, not its first agent; the
      // tiles keep their own words, and a section whose agents say the same keeps those words.
      const view = v2View;
      const list = await (await fetch('/v1/agents')).json();
      const mine = list.filter((a) => v2Mine(a) && !a.ops && a.state === 'RUNNING' && !a.parentAgentId && !list.some((k) => k.parentAgentId === a.id));
      ok('four running agents of mine in the stub', mine.length >= 4);
      const [f, s, z, p] = mine;
      const set = (as) => { window.__override['/v1/agents'] = list.map((a) => ({ ...a, ...(as[a.id] || {}) })); };
      const sections = () => [...document.querySelectorAll('#v2groups section.v2group')].map((g) => ({
        name: g.querySelector('.v2ghead h3')?.textContent.trim(), ids: [...g.querySelectorAll('.v2agent[data-v2id]')].map((t) => t.dataset.v2id),
        bulk: g.querySelector('.v2ghead button[title^="Bulk actions"]')?.outerHTML ?? '' }));
      const of = (id) => sections().find((x) => x.ids.includes(id));
      const words = (id) => document.querySelector('.v2agent[data-v2id="' + id + '"]')?.getAttribute('aria-label') ?? '';
      try {
        set({ [f.id]: { state: 'FAILED' }, [s.id]: { state: 'STOPPED', stateReason: 'made-up: it did not come back' },
          [z.id]: { state: 'STOPPED', hibernatedAt: new Date().toISOString() }, [p.id]: { state: 'STOPPED' } });
        await refresh(false);
        v2SetView('state');
        const blocked = of(f.id), stopped = of(z.id);
        ok('failed and not started again share a section', !!blocked && blocked.ids.includes(s.id));
        eq('named for both', blocked.name, 'Failed or blocked');
        ok('asleep and stopped share one', !!stopped && stopped.ids.includes(p.id));
        eq('named for both', stopped.name, 'Not running or out of reach');
        ok('Bulk acts on it under that name', blocked.bulk.includes('Failed or blocked'));
        ok('each tile keeps its own words: ' + words(f.id) + ' | ' + words(s.id), words(f.id).includes('Failed') && words(s.id).includes('Stopped: it did not start again'));
        ok('and ' + words(z.id) + ' | ' + words(p.id), words(z.id).includes('Asleep') && words(p.id).includes('Stopped'));
        // Running on a machine that is not answering, beside a stopped agent: the section does not say neither runs (L5).
        set({ [z.id]: { hostUnreachable: true, hostName: 'made-up-runner' }, [p.id]: { state: 'STOPPED' } });
        await refresh(false);
        ok('out of reach, with the stopped one', of(z.id)?.ids.includes(p.id) && words(z.id).includes("isn't answering"));
        eq('named for both', of(z.id)?.name, 'Not running or out of reach');
        // One kind of words in a section: kept.
        set({ [f.id]: { state: 'FAILED' }, [z.id]: { state: 'STOPPED' }, [p.id]: { state: 'STOPPED' } });
        await refresh(false);
        eq('failed alone: Failed', of(f.id)?.name, 'Failed');
        eq('stopped alike: Stopped', of(z.id)?.name, 'Stopped');
      } finally {
        delete window.__override['/v1/agents'];
        v2SetView(view);
        await refresh(false);
      }
    },
    pollReadsWhoTheSessionIs: async () => {
      // HB-0954: another window signs in as someone else, and this one, in view all along, finds out at its next poll: the
      // page is theirs (the last person's typing gone, a reload asked for) before their agents are drawn.
      const account = await (await fetch('/v1/account')).json();
      const list = await (await fetch('/v1/agents')).json();
      const was = { person: pagePerson, away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, reloads: window.__reloads, wanted: pageReloadWanted,
        override: Object.prototype.hasOwnProperty.call(window.__override, '/v1/account') ? window.__override['/v1/account'] : undefined };
      const realRender = renderV2, drawnFor = [];
      const since = (mark, re) => window.__calls.slice(mark).filter((c) => c.method === 'GET' && re.test(c.path)).length;
      try {
        await loadMyAccount();
        eq('the page is for its person', pagePerson, account.ownerId);
        // The same person: one cheap read with the list, and nothing more.
        let mark = window.__calls.length;
        await refresh(false);
        eq('one account read with the poll', since(mark, /^\/v1\/account$/), 1);
        eq('and nothing more for the same person', since(mark, /^\/v1\/rebuild-policy$/), 0);
        // Someone else signs in in another window: the session is theirs, and so is the list.
        $('aiKey').value = 'made-up-unsaved-key';
        // Someone knocking on the last person's agent, and no knock read in the poll that follows: their knocks go with them (HB-1142).
        const knocked = list.find((a) => a.state === 'RUNNING' && v2ChannelKinds(a).length);
        pairings = { [knocked.id]: [{ kind: 'telegram', code: 'K9', id: 'u-K9', meta: { firstName: 'Maria' } }] }; pairTick = 1;
        window.__override['/v1/account'] = { ...account, ownerId: 'someone-else', email: 'robin@example.org' };
        window.__override['/v1/agents'] = list.map((a) => ({ ...a, ownerId: 'someone-else' }));
        renderV2 = (...args) => { if (agents.some((a) => a.ownerId === 'someone-else')) drawnFor.push(pagePerson); return realRender(...args); };
        const reloads = window.__reloads;
        mark = window.__calls.length;
        await refresh(false);
        eq('the page is theirs now', [pagePerson, myAccount.ownerId], ['someone-else', 'someone-else']);
        ok('their agents drawn for them, never for the last person: ' + JSON.stringify([...new Set(drawnFor)]), drawnFor.length > 0 && drawnFor.every((p) => p === 'someone-else'));
        eq("the last person's typing is gone", $('aiKey').value, '');
        eq('and who knocked on their agents', pairings, {});
        await until(() => window.__reloads > reloads);
        ok('and the page reloads for them', true);
      } finally {
        renderV2 = realRender;
        if (was.override === undefined) delete window.__override['/v1/account']; else window.__override['/v1/account'] = was.override;
        delete window.__override['/v1/agents'];
        $('aiKey').value = ''; pairings = {};
        await loadMyAccount();
        clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = was.wanted;
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__reloads = was.reloads;
        await refresh(true);
      }
    },
    listWaitsForWhoTheSessionIs: async () => {
      // HB-0954: a poll finds someone else signed in, and its read of their account fails: the list is not drawn under the
      // last person's name. A meta pass's list waits for its read of the account, and is drawn for whoever it names.
      const account = await (await fetch('/v1/account')).json();
      const list = await (await fetch('/v1/agents')).json();
      const was = { person: pagePerson, away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, reloads: window.__reloads, wanted: pageReloadWanted, account: myAccount };
      const theirs = { ...account, ownerId: 'someone-else', email: 'robin@example.org' };
      const realRender = renderV2, drawnFor = [];
      const ownersShown = () => [...new Set(agents.map((a) => a.ownerId))];
      let h = null;
      try {
        await loadMyAccount();
        eq('the page is for its person', pagePerson, account.ownerId);
        const shown = ownersShown();
        window.__override['/v1/agents'] = list.map((a) => ({ ...a, ownerId: 'someone-else' }));
        renderV2 = (...args) => { if (agents.some((a) => a.ownerId === 'someone-else')) drawnFor.push(pagePerson); return realRender(...args); };
        h = heldReads('/v1/account');
        // A poll: who it is says someone else; the read of their account then fails.
        const poll = refresh(false);
        await until(() => h.waiting.length === 1);
        h.waiting.shift().answer(theirs);
        await until(() => h.waiting.length === 1);
        h.waiting.shift().answer({ error: 'Down, for the test.' }, 503);
        await poll;
        eq('the page is still the last person\'s', [pagePerson, pagePersonAway], [account.ownerId, false]);
        eq('and so is its list: the next one is not drawn', [ownersShown(), drawnFor], [shown, []]);
        // A meta pass: the list waits for the account, which says someone else.
        const reloads = window.__reloads;
        const mark = window.__calls.length;
        const meta = refresh(true);
        await until(() => h.waiting.length === 1 && window.__calls.slice(mark).some((c) => c.method === 'GET' && c.path === '/v1/agents'));
        await sleep(200);
        eq('read, and not drawn before the account is', [ownersShown(), drawnFor], [shown, []]);
        h.waiting.shift().answer(theirs);
        await until(() => h.waiting.length === 1); h.waiting.shift().answer(theirs);
        await meta;
        eq('the page is theirs', [pagePerson, myAccount.ownerId], ['someone-else', 'someone-else']);
        ok('and their agents are drawn for them only: ' + JSON.stringify([...new Set(drawnFor)]), drawnFor.length > 0 && drawnFor.every((p) => p === 'someone-else'));
        await until(() => window.__reloads > reloads);
        ok('then the page reloads for them', true);
      } finally {
        renderV2 = realRender;
        h?.end();
        delete window.__override['/v1/agents'];
        await loadMyAccount();
        clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = was.wanted;
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__reloads = was.reloads;
        await refresh(true);
      }
    },
  });
  // A slow answer for what was open before lands nowhere: logs, a file save, a report, a web-chat link, proposals, a spend range.
  Object.assign(T, {
    resourcesKeepNewestMeasurement: async () => {
      const dialog = $('fleetResDlg'), body = $('fleetResBody'), stamp = $('fleetResAt');
      const reading = (at, cpuPct) => ({ at, hosts: [{ kind: 'local', totals: { cpuPct, memBytes: 0 }, containers: [] }] });
      const older = reading('2026-12-01T15:00:00Z', 12), newer = reading('2026-12-01T16:00:00Z', 37);
      const cached = fleetResLast, url = '/v1/resources';
      const held = heldReads(url), timers = new Map();
      const nativeSet = window.setTimeout, nativeClear = window.clearTimeout;
      let timerId = -1;
      window.setTimeout = function (fn, ms, ...args) {
        if (ms !== 5000 && ms !== 30_000) return nativeSet.call(window, fn, ms, ...args);
        timers.set(--timerId, { ms, run: () => fn(...args) });
        return timerId;
      };
      window.clearTimeout = function (id) { if (!timers.delete(id)) nativeClear.call(window, id); };
      const fire = ms => {
        const matching = [...timers].filter(([, t]) => t.ms === ms);
        eq('one Resources timer for ' + ms, matching.length, 1);
        const [id, t] = matching[0]; timers.delete(id);
        return t.run();
      };
      const check = () => {
        eq('the timestamp belongs to the newer poll', stamp.textContent, 'measured ' + clock(newer.at));
        ok('the newer CPU reading stays visible', body.textContent.includes('37% CPU'));
        eq('sorting will redraw the same measurement', fleetResLast, newer);
      };
      try {
        scenarioReply('POST /v1/resources/clear', { cleared: 1 });
        const opening = openFleetResources();
        (await held.take(url)).answer(older); await opening;
        const stalled = fire(5000), late = await held.take(url);
        fire(30_000);
        ok('the expired read is cancelled', late.signal?.aborted);
        const replacement = await held.take(url);
        replacement.answer(newer); await until(() => fleetResLast?.at === newer.at);
        late.answer(older); await stalled;
        check();

        const poll = fire(5000), prior = await held.take(url);
        const clearing = fleetResClear(), clearRead = await held.take(url);
        clearRead.answer(newer); await clearing;
        prior.answer(older); await poll;
        check();
        // Clear's own measurement can also arrive last, in the same open dialog.
        const firstClear = fleetResClear(), staleClear = await held.take(url);
        const lastClear = fleetResClear(), freshClear = await held.take(url);
        freshClear.answer(newer); await lastClear;
        staleClear.answer(older); await firstClear;
        check();
        const next = fire(5000), nextRow = await held.take(url);
        const after = reading('2026-12-01T17:00:00Z', 42);
        nextRow.answer(after); await next;
        eq('the next scheduled poll still updates the cache', fleetResLast, after);
        ok('and its CPU is shown', body.textContent.includes('42% CPU'));
        const beforeClose = fire(5000), oldOpening = await held.take(url);
        dialog.close();
        const reopened = openFleetResources();
        (await held.take(url)).answer(newer); await reopened;
        oldOpening.answer(older); await beforeClose;
        check();
      } finally {
        dialog.close(); held.end(); clearTimeout(fleetResTimer); fleetResLast = cached;
        window.setTimeout = nativeSet; window.clearTimeout = nativeClear;
        delete window.__routes['POST /v1/resources/clear'];
      }
    },
    setupLogSwitchClearsRows: async () => {
      const events = label => ({ events: [{ at: '2026-12-01T16:00:00Z', label }] });
      const path = id => '/v1/agents/' + id + '/events?limit=80';
      const body = $('setupLogBody'), dialog = $('setupLogDlg');
      const held = heldReads([path('a1'), path('a2')]);
      try {
        for (const status of [200, 503]) {
          const opening = openSetupLog('a1', 'Homework Helper');
          (await held.take(path('a1'))).answer(events('First agent ready')); await opening;
          ok('the first log has rows', body.textContent.includes('First agent ready'));
          const first = loadSetupLog(), late = await held.take(path('a1'));
          dialog.close();
          const second = openSetupLog('a2', 'Soccer Schedule');
          eq('the new heading opens with only a loading message',
            [dialog.open, $('setupLogAgent').textContent, body.textContent], [true, 'Soccer Schedule', 'Loading…']);
          (await held.take(path('a2'))).answer(events('Second agent ready')); await second;
          const shown = body.textContent;
          ok('the second log displays its own events', shown.includes('Second agent ready'));
          late.answer(status === 200 ? events('First agent restarted') : { error: 'First agent offline' }, status);
          await first;
          eq('the first agent’s late reply leaves the second log intact', body.textContent, shown);
          dialog.close();
        }
      } finally { held.end(); dialog.close(); }
    },
    slowAnswersStayWithTheirOwn: async () => {
      scenarioReply('PUT /v1/agents/a1/files/SOUL.md', { saved: true });
      // A slow answer for what was open before lands nowhere: the logs and the setup log of agent A over B's,
      // A's file save closing the editor B is open in, A's report save over draft B (review, 2026-10-22, A37 A38 B43).
      const real = window.__reply, held = [];
      const hold = (path, method = 'GET') => { window.__intercept(method + ' ' + path, (input, init = {}) => {
        const url = String(typeof input === 'string' ? input : input.url);
        if ((init.method || 'GET').toUpperCase() === method) return window.__heldReply((res) => held.push(() => res(real(input, init))));
        return real(input, init);
      }); };
      const free = async () => { window.__reply = real; while (held.length) held.shift()(); await sleep(150); };
      try {
        window.__override['/v1/agents/a1/logs'] = { text: 'logs of A' };
        window.__override['/v1/agents/a2/logs'] = { text: 'logs of B' };
        hold('/v1/agents/a1/logs');
        logsAgentId = 'a1'; const a = loadLogs();
        await until(() => held.length === 1);
        window.__reply = real; logsAgentId = 'a2'; await loadLogs();
        eq('B shows its logs', $('logsText').textContent, 'logs of B');
        await free(); await a;
        eq("A's late answer leaves B's", $('logsText').textContent, 'logs of B');
        window.__override['/v1/agents/a1/events'] = { events: [{ at: new Date().toISOString(), label: 'event of A' }] };
        window.__override['/v1/agents/a2/events'] = { events: [{ at: new Date().toISOString(), label: 'event of B' }] };
        hold('/v1/agents/a1/events');
        setupLogAgentId = 'a1'; const s1 = loadSetupLog();
        await until(() => held.length === 1);
        window.__reply = real; setupLogAgentId = 'a2'; await loadSetupLog();
        await free(); await s1;
        ok("the setup log stays B's: " + $('setupLogBody').textContent, $('setupLogBody').textContent.includes('event of B') && !$('setupLogBody').textContent.includes('event of A'));
        // The editor: A saves slowly, B opens in it and is typed in.
        window.__override['/v1/agents/a1/files/SOUL.md'] = { content: 'soul of A' };
        window.__override['/v1/agents/a2/files/SOUL.md'] = { content: 'soul of B' };
        openV2Agent('a1', 'personality'); $('editFile').value = 'SOUL.md'; await loadEditFile();
        hold('/v1/agents/a1/files/SOUL.md', 'PUT');
        const saving = saveEditFile();
        await until(() => held.length === 1);
        window.__reply = real; openV2Agent('a2', 'personality'); await loadEditFile();
        $('editContent').value = 'B, being typed';
        $('toastBox').textContent = ''; await free(); await saving;
        ok("B's editor stays open", v2AgentDlg.open);
        eq('with what is typed in it', $('editContent').value, 'B, being typed');
        eq("a disposed editor stays silent", $('toastBox').textContent, '');
        // A report: draft A saves slowly, draft B is opened meanwhile.
        const draft = (id, title) => ({ id, title, body: 'body of ' + title, by: 'person', createdAt: new Date().toISOString(), issueUrl: 'https://example.com/' + id, fileName: id + '.md' });
        reportPaint(draft('r-a', 'Draft A'));
        $('reportBody').value = 'A, edited';
        window.__answer = { 'PATCH /v1/problem-reports/r-a': [{ body: { ...draft('r-a', 'Draft A'), body: 'A, edited' } }] };
        hold('/v1/problem-reports/r-a', 'PATCH');
        const rs = reportSaveEdits();
        await until(() => held.length === 1);
        window.__reply = real;
        window.__override['/v1/problem-reports/r-b'] = draft('r-b', 'Draft B');
        await reportShow('r-b');
        $('reportBody').value = 'B, edited';
        await free();
        eq('the save still answers with A', (await rs).id, 'r-a');
        eq('B stays the draft shown', reportCur.id, 'r-b');
        eq('with its text', [$('reportRTitle').value, $('reportBody').value], ['Draft B', 'B, edited']);
      } finally {
        window.__reply = real; window.__answer = {};
        for (const k of ['/v1/agents/a1/logs', '/v1/agents/a2/logs', '/v1/agents/a1/events', '/v1/agents/a2/events', '/v1/agents/a1/files/SOUL.md', '/v1/agents/a2/files/SOUL.md', '/v1/problem-reports/r-b']) delete window.__override[k];
        logsAgentId = null; setupLogAgentId = null; reportCur = null; latest('report');
        v2Close(); if (reportDlg.open) reportDlg.close();
      }
    },
    auditSlowAnswersLandNowhere: async () => {
      // #063 a web-chat link, #064 a master's proposals, #065 a spend range: an answer that comes
      // after a newer one for the same place is dropped.
      const h = auditHold();
      const piano = agents.find((x) => x.name === 'Piano Practice'), garden = agents.find((x) => x.name === 'Garden Notes');
      const prevRange = spendRange;
      const box = document.createElement('div');
      try {
        // Invite: a web-chat link made for one agent, while another agent's invite was opened.
        await invite(piano.id, piano.name);
        window.__answer = { ['POST /v1/agents/' + piano.id + '/invites']: [{ body: { url: 'https://hatchabot.example/join?code=made-up-piano' } }] };
        h.once('/v1/agents/' + piano.id + '/invites', 'POST');
        const making = makeWebChatInvite();
        await until(() => h.held.length === 1);
        inviteDlg.close(); await invite(garden.id, garden.name);
        await h.free(); await making;
        eq("the open invite is the second agent's", $('invAgent').textContent, garden.name);
        ok("the first agent's link is not in it", $('invWebLink').hidden && !$('invWebLink').textContent.includes('made-up-piano'));
        ok('and its own Make link stays', !$('invWebBtn').hidden && !$('invWebBtn').disabled && $('invWebCopy').hidden);
        inviteDlg.close();
        // Proposals: master A's list answers after master B's opened.
        window.__override['/v1/agents/a1/proposals'] = { proposals: [{ id: 'pr-a', childName: 'Math', text: 'Show the working', createdAt: new Date().toISOString() }] };
        window.__override['/v1/agents/a2/proposals'] = { proposals: [{ id: 'pr-b', childName: 'Soccer U10', text: 'Practice moves to Thursday', createdAt: new Date().toISOString() }] };
        h.once('/v1/agents/a1/proposals');
        const pa = openProposals('a1', 'Homework Helper');
        await until(() => h.held.length === 1);
        proposalsDlg.close(); await openProposals('a2', 'Soccer Schedule');
        await h.free(); await pa;
        ok("B's proposals stay listed: " + $('proposalsList').textContent.slice(0, 80), $('proposalsList').textContent.includes('Practice moves to Thursday') && !$('proposalsList').textContent.includes('Show the working'));
        proposalsDlg.close();
        // The spend chart: a week asked first, a day after; the week answers last.
        const series = (range) => ({ range, bucketHours: 1, planShare: 0, monthly: 0, models: [], choices: [], buckets: [], totals: { cost: range === 'week' ? 70 : 1, tokens: 1 } });
        let releaseWeek; const weekHeld = window.__heldReply((r) => { releaseWeek = r; });
        window.__intercept('GET /v1/usage/spend', async (input, init = {}) => {
          const url = String(typeof input === 'string' ? input : input.url);
          if (url.split('?')[0] === '/v1/usage/spend') {
            const range = new URLSearchParams(url.split('?')[1] || '').get('range');
            if (range === 'week') await weekHeld;
            return new Response(JSON.stringify(series(range)), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          return h.real(input, init);
        });
        box.innerHTML = spendChartBox(''); document.body.append(box);
        const el = box.firstElementChild;
        spendRange = 'week'; const week = loadSpendChart(el);
        spendRange = 'day'; await loadSpendChart(el);
        ok('the day is drawn', el.querySelector('.su-period.on')?.textContent === '1 day');
        releaseWeek(); await week;
        ok("the week's late answer leaves the day's chart: " + el.querySelector('.su-period.on')?.textContent, el.querySelector('.su-period.on')?.textContent === '1 day');
      } finally {
        await h.free(); window.__answer = {}; spendRange = prevRange; box.remove();
        for (const k of ['/v1/agents/a1/proposals', '/v1/agents/a2/proposals']) delete window.__override[k];
        if (inviteDlg.open) inviteDlg.close(); if (proposalsDlg.open) proposalsDlg.close();
      }
    },
  });
