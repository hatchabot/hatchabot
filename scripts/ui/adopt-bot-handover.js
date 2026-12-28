  // Adopt's bot hand-over (made-up data): an agent kept when how its hand-over ended is not known, and a pasted token.
  Object.assign(T, {
    adoptKeepsAgentWhenReadFailsAfterHandOver: async () => {
      // HB-1092: the bot handed over, then a read of the agent fails (no answer, or the server's error): left to finish, not removed.
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-shed-helper';
      const bot = { accountId: 'made_up_shed_bot', sourceAgentId: 'shed', enabledInSource: false, polling: 'idle', allowFrom: [] };
      const waiting = { id: 'ad4', name: 'Shed Helper', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'made up' } };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad4', 'POST /v1/agents/ad4/channel-token', 'DELETE /v1/agents/ad4'];
      try {
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        ok('taking over its bot is offered and ticked', !!$('adoptReuse')?.checked);
        $('adoptName').value = 'Shed Helper';
        for (const [how, lost] of [['no answer', { reject: 'Failed to fetch' }], ['a server error', { status: 502, body: { error: 'Bad gateway, for the test.' } }]]) {
          window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad4', name: 'Shed Helper', state: 'PROVISIONING' } }];
          window.__answer['GET /v1/agents/ad4'] = [{ body: waiting }, lost];
          window.__answer['POST /v1/agents/ad4/channel-token'] = [{ status: 202, body: { username: bot.accountId } }];
          window.__answer['DELETE /v1/agents/ad4'] = [{ status: 200, body: {} }];
          window.__calls.length = 0;
          await runAdopt(); await sleep(100);
          ok(how + ': the bot was handed over', window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/agents/ad4/channel-token'));
          ok(how + ': the agent is not removed', !window.__calls.some((c) => c.method === 'DELETE'));
          ok(how + ': nothing is copied into it', !window.__calls.some((c) => c.path === '/v1/agents/ad4/adopt-workspace'));
          ok(how + ': and it says so: ' + $('adoptErr').textContent, /“Shed Helper” has its bot, but could not be read just now \(.+\), so it was left to finish setting up, and nothing was copied/.test($('adoptErr').textContent));
        }
        // Running on its bot, then the copy fails, however (no answer, the server's error, the agent busy, the machine's 400s): kept too.
        keys.push('POST /v1/agents/ad4/adopt-workspace');
        for (const [how, cut] of [['no answer', { reject: 'Failed to fetch' }], ['a server error', { status: 502, body: { error: 'Bad gateway, for the test.' } }],
          ['the agent busy', { status: 409, body: { error: 'Shed Helper is busy, for the test.' } }],
          ['its stop not confirmed', { status: 400, body: { error: 'The runtime did not confirm it stopped. Nothing was copied into the agent.' } }],
          ['torn partway', { status: 400, body: { error: 'Copying the workspace in failed partway — the agent is left stopped because its files may be half-replaced. Adopt again (a clean copy fixes a torn one), or restore a snapshot.' } }]]) {
          window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad4', name: 'Shed Helper', state: 'PROVISIONING' } }];
          window.__answer['GET /v1/agents/ad4'] = [{ body: waiting }, { body: { id: 'ad4', name: 'Shed Helper', state: 'RUNNING' } }];
          window.__answer['POST /v1/agents/ad4/channel-token'] = [{ status: 202, body: { username: bot.accountId } }];
          window.__answer['POST /v1/agents/ad4/adopt-workspace'] = [cut];
          window.__answer['DELETE /v1/agents/ad4'] = [{ status: 200, body: {} }];
          window.__calls.length = 0;
          await runAdopt(); await sleep(100);
          ok('copy, ' + how + ': it was asked', window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/agents/ad4/adopt-workspace'));
          ok('copy, ' + how + ': the agent is not removed', !window.__calls.some((c) => c.method === 'DELETE'));
          ok('copy, ' + how + ': and it says so: ' + $('adoptErr').textContent, /“Shed Helper” has its bot, but its workspace could not be copied \(.+\), so it was kept with its bot\. Remove it and adopt again\./.test($('adoptErr').textContent));
        }
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    adoptKeepsAgentWhenItFailsAfterHandOver: async () => {
      // HB-1225: the bot handed over, then the agent fails: kept and said, never removed. Failed before any hand-over,
      // it is still removed (a half-made agent holds the name), as one that asks for a bot again is (adoptReuseBotRunsFirst).
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-shed-helper';
      const bot = { accountId: 'made_up_shed_bot', sourceAgentId: 'shed', enabledInSource: false, polling: 'idle', allowFrom: [] };
      const waiting = { id: 'ad5', name: 'Shed Helper', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'made up' } };
      const failed = { id: 'ad5', name: 'Shed Helper', state: 'FAILED', stateReason: 'The runtime did not start, for the test.' };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad5', 'POST /v1/agents/ad5/channel-token', 'DELETE /v1/agents/ad5'];
      try {
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        ok('taking over its bot is offered and ticked', !!$('adoptReuse')?.checked);
        $('adoptName').value = 'Shed Helper';
        for (const [how, after, said] of [
          ['failed', failed, /^“Shed Helper” has its bot, but could not start \(The runtime did not start, for the test\.\), so it was kept with its bot, and nothing was copied\. To finish the adopt, remove it and adopt again\. A Retry brings the bot back up on an agent with nothing copied from the old one; removed after that, the bot is parked in your Bot pool \(⚙ Settings → Messaging → Telegram\), so remove it from there before adopting again\. Don’t switch the bot’s account back on in OpenClaw while this agent holds it: once it runs, both would poll it, and messages would be lost\.$/],
          // HB-1426: its setup's undoing could not remove its container, so it still holds its bot's row: removed, it parks
          // the bot as any delete does, and a hand-over of a parked bot is refused. Was: "remove it and adopt again" only.
          ['failed, still holding its bot', { ...failed, botUsername: bot.accountId }, /^“Shed Helper” has its bot, but could not start \(The runtime did not start, for the test\.\), so it was kept with its bot, and nothing was copied\. To finish the adopt, remove it and adopt again: it still holds @made_up_shed_bot, so once it is removed, the bot is parked in your Bot pool \(⚙ Settings → Messaging → Telegram\), so remove it from there before adopting again\. A Retry instead brings the bot back up on an agent with nothing copied from the old one\. Don’t switch the bot’s account back on in OpenClaw while this agent holds it: once it runs, both would poll it, and messages would be lost\.$/]]) {
          window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad5', name: 'Shed Helper', state: 'PROVISIONING' } }];
          window.__answer['GET /v1/agents/ad5'] = [{ body: waiting }, { body: after }];
          window.__answer['POST /v1/agents/ad5/channel-token'] = [{ status: 202, body: { username: bot.accountId } }];
          window.__answer['DELETE /v1/agents/ad5'] = [{ status: 200, body: {} }];
          window.__calls.length = 0;
          await runAdopt(); await sleep(100);
          ok(how + ': the bot was handed over', window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/agents/ad5/channel-token'));
          ok(how + ': the agent is not removed', !window.__calls.some((c) => c.method === 'DELETE'));
          ok(how + ': nothing is copied into it', !window.__calls.some((c) => c.path === '/v1/agents/ad5/adopt-workspace'));
          ok(how + ': and it says so: ' + $('adoptErr').textContent, said.test($('adoptErr').textContent));
        }
        // Failed before its bot was handed over: removed, as before.
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad5', name: 'Shed Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad5'] = [{ body: failed }];
        window.__answer['DELETE /v1/agents/ad5'] = [{ status: 200, body: {} }];
        window.__calls.length = 0;
        await runAdopt(); await sleep(100);
        ok('failed first: no hand-over', !window.__calls.some((c) => c.path === '/v1/agents/ad5/channel-token'));
        ok('failed first: removed', window.__calls.some((c) => c.method === 'DELETE' && c.path === '/v1/agents/ad5'));
        ok('failed first: said: ' + $('adoptErr').textContent, $('adoptErr').textContent.includes('Could not start: The runtime did not start, for the test.'));
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    adoptSaysWhichFoldersWereNotShared: async () => {
      // HB-2152: the folders its notes name, offered once it is in. One refused was named in a message that the next one
      // replaced at once, and that one counted it as shared. "Bring in selected" leaves its dialog open, over any toast.
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-garden-helper', folders = ['/home/tester/garden/plans', '/home/tester/recipes'];
      scenarioReply('POST /v1/workspaces/scan-paths', { candidates: folders });
      window.__override['/v1/openclaw/agents'] = { agents: [{ id: 'garden', name: 'Garden Helper', workspace: WS, bot: null }] };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad7', 'POST /v1/agents/ad7/adopt-workspace', 'POST /v1/agents/ad7/data-sources', 'POST /v1/agents/ad7/rebuild'];
      const refusal = { status: 409, body: { error: 'This agent already has a "recipes" folder.' } };
      const bringIn = async (answers, selected) => {
        const refused = answers.includes(refusal);
        openAdoptDlg(); await sleep(250);
        if (selected) { document.querySelector('#adoptDiscover input[data-oc]').checked = true; updateSelCount(); }
        else {
          window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: null, links: [] } }];
          $('adoptPath').value = WS;
          await adoptInspect(); await sleep(50);
          $('adoptName').value = 'Garden Helper';
        }
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad7', name: 'Garden Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad7'] = [{ body: { id: 'ad7', name: 'Garden Helper', state: 'RUNNING' } }];
        window.__answer['POST /v1/agents/ad7/adopt-workspace'] = [{ status: 200, body: { files: 1, bytes: 1024, crons: { carried: 0 } } }];
        window.__answer['POST /v1/agents/ad7/data-sources'] = answers;
        window.__answer['POST /v1/agents/ad7/rebuild'] = [{ status: 202, body: { rebuilding: true } }];
        window.__calls.length = 0; window.__confirms = [];
        window.__confirmAnswer = () => window.__confirmByHand = true; // yes, and what is said after it is left open
        await (selected ? bringInSelected() : runAdopt()); await sleep(100);
        ok('both folders are offered: ' + window.__confirms.at(-1), folders.every((f) => window.__confirms.at(-1)?.includes(f)));
        eq('and both asked for', calls('POST', /\/ad7\/data-sources$/).map((c) => c.body.path), folders);
        const el = $($('confirmDlg').open ? 'confirmText' : 'toastBox'), r = el.getBoundingClientRect(), said = el.textContent;
        if (refused) ok('what was not shared can be seen', el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)));
        if ($('confirmDlg').open) $('confirmYes').click();
        window.__confirmByHand = false;
        if (adoptDlg.open) adoptDlg.close();
        return [said, calls('POST', /\/ad7\/rebuild$/).length];
      };
      const shared = (n) => `Shared ${n} folder(s); 1 agent(s) mount them on a rebuild, now if running, otherwise when next started.`;
      try {
        const taken = { body: { dataSources: [], state: 'RUNNING' } }, not = 'Not shared with Garden Helper: This agent already has a "recipes" folder.\n  • ';
        eq('both taken', await bringIn([taken, taken]), [shared(2), 1]);
        for (const selected of [false, true]) {
          eq('one refused: one counted, the other named, with why', await bringIn([taken, refusal], selected), [shared(1) + '\n\n' + not + folders[1], 1]);
          eq('none taken: nothing said to be shared, or rebuilt; the reason once, with both', await bringIn([refusal, refusal], selected), [not + folders.join('\n  • '), 0]);
        }
        ok('all of them offered: nothing said of more', !/Not offered/.test(window.__confirms.join()));
        scenarioReply('POST /v1/workspaces/scan-paths', { candidates: folders, more: 8 });
        await bringIn([taken, taken]);
        ok('more than it can hold: how many were left out', window.__confirms.at(-1).includes('Not offered, being more than one agent can hold: 8 more for Garden Helper.'));
      } finally {
        hosts = hadHosts; window.__confirmByHand = false; window.__confirmAnswer = true;
        delete window.__override['/v1/openclaw/agents'];
        for (const k of keys) delete window.__answer[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    adoptKeepsAgentWhenHandOverIsNotKnown: async () => {
      scenarioReply('POST /v1/workspaces/scan-paths', { candidates: [] });
      // HB-1277: no answer to any of the four bot hand-over posts. The agent is read: its step answered, it was
      // handed over (adopted, not removed); the step still open, it was not (removed, as before); not read either,
      // whether it has the bot is not known: kept and said, not removed with a bot it may hold.
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-shed-helper';
      const bot = { accountId: 'made_up_shed_bot', sourceAgentId: 'shed', enabledInSource: false, polling: 'idle', allowFrom: [] };
      const waiting = { id: 'ad9', name: 'Shed Helper', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'made up' } };
      const setting = { id: 'ad9', name: 'Shed Helper', state: 'PROVISIONING' };
      const unanswered = () => [{ reject: 'Failed to fetch' }, { status: 503, body: { error: 'Telegram did not answer, so the token could not be checked. Try again in a moment.' } },
        { status: 504, body: { error: 'Gateway Timeout' } }, { status: 502, body: { error: 'Bad Gateway' } }];
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad9', 'POST /v1/agents/ad9/channel-token', 'POST /v1/agents/ad9/adopt-workspace', 'DELETE /v1/agents/ad9'];
      try {
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        ok('taking over its bot is offered and ticked', !!$('adoptReuse')?.checked);
        $('adoptName').value = 'Shed Helper';
        const attempt = async (reads, posts = unanswered()) => {
          window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad9', name: 'Shed Helper', state: 'PROVISIONING' } }];
          window.__answer['GET /v1/agents/ad9'] = [{ body: waiting }, ...reads];
          window.__answer['POST /v1/agents/ad9/channel-token'] = posts;
          window.__answer['POST /v1/agents/ad9/adopt-workspace'] = [{ status: 200, body: { files: 1, bytes: 1024, crons: { carried: 0 } } }];
          window.__answer['DELETE /v1/agents/ad9'] = [{ status: 200, body: {} }];
          window.__calls.length = 0;
          await runAdopt(); await sleep(100);
          return {
            posts: window.__calls.filter((c) => c.method === 'POST' && c.path === '/v1/agents/ad9/channel-token').length,
            copied: window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/agents/ad9/adopt-workspace'),
            removed: window.__calls.some((c) => c.method === 'DELETE' && c.path === '/v1/agents/ad9'),
            said: $('adoptErr').textContent,
          };
        };
        // The step answered: one of the posts was taken. Watched on, and adopted.
        const taken = await attempt([{ body: setting }, { body: setting }, { body: { ...setting, state: 'RUNNING' } }]);
        eq('step answered: four posts, copied in, not removed', [taken.posts, taken.copied, taken.removed], [4, true, false]);
        // The step still open, and still open once the server's bound on a post is out (HB-1427): none was taken.
        // Removed, and the last answer said, as before.
        const open = await attempt([{ body: waiting }, { body: waiting }]);
        eq('step still open: four posts, nothing copied, removed', [open.posts, open.copied, open.removed], [4, false, true]);
        ok('and the last answer is what it says: ' + open.said, /Bad Gateway/.test(open.said));
        // Not read either: kept, and said.
        for (const [how, lost] of [['no answer', { reject: 'Failed to fetch' }], ['a server error', { status: 502, body: { error: 'Bad gateway, for the test.' } }]]) {
          const unknown = await attempt([lost]);
          eq(how + ': four posts, nothing copied, not removed', [unknown.posts, unknown.copied, unknown.removed], [4, false, false]);
          ok(how + ': and it says so: ' + unknown.said, /^“Shed Helper” was kept, and nothing was copied: the hand-over of its bot may not have gone through \(Bad Gateway\), and it could not be read after that \(.+\), so whether it has its bot is not known\. Look at its card: if it still asks for a bot token, remove it and adopt again\. Removed once it runs on that bot, the bot is parked in your Bot pool \(⚙ Settings → Messaging → Telegram\), so remove it from there before adopting again\. Don’t switch the bot’s account back on in OpenClaw while this agent may hold it: once it runs, both would poll it, and messages would be lost\.$/.test(unknown.said));
        }
        // Review: a 409 to the post sent again after no answer is what an earlier post that landed brings. Not read
        // after: kept, and said as that, not as a post with no answer.
        const again = await attempt([{ status: 502, body: { error: 'Bad gateway, for the test.' } }],
          [{ reject: 'Failed to fetch' }, { status: 409, body: { error: 'This agent is not waiting for a bot token.' } }]);
        eq('409 to the post sent again: two posts, nothing copied, not removed', [again.posts, again.copied, again.removed], [2, false, false]);
        ok('409 to the post sent again: and it says an earlier one may have gone through: ' + again.said, again.said.startsWith('“Shed Helper” was kept, and nothing was copied: an earlier hand-over of its bot may have gone through (sent again after no answer, it was refused: This agent is not waiting for a bot token.), and it could not be read after that (Bad gateway, for the test.), so whether it has its bot is not known. Look at its card: '));
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // HB-1427: the read after the last unanswered hand-over post was a snapshot. A post still being checked with
    // Telegram could take the bot after it, and the agent was removed with the token it held. While the step still
    // shows open, the server's bound on a post (its look at the bot, its 10 s token check, a margin) is waited out
    // from the last post sent, and the agent read again. The adopt, and the paste-a-token box.
    handOverWaitsOutThePostBound: async () => {
      scenarioReply('POST /v1/workspaces/scan-paths', { candidates: [] });
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-shed-helper';
      const bot = { accountId: 'made_up_shed_bot', sourceAgentId: 'shed', enabledInSource: false, polling: 'idle', allowFrom: [] };
      const waiting = { id: 'ad11', name: 'Shed Helper', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'made up' } };
      const setting = { id: 'ad11', name: 'Shed Helper', state: 'PROVISIONING' };
      const unanswered = () => [{ reject: 'Failed to fetch' }, { status: 503, body: { error: 'Telegram did not answer, so the token could not be checked. Try again in a moment.' } },
        { status: 504, body: { error: 'Gateway Timeout' } }, { status: 502, body: { error: 'Bad Gateway' } }];
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad11', 'POST /v1/agents/ad11/channel-token', 'POST /v1/agents/ad11/adopt-workspace', 'DELETE /v1/agents/ad11',
        'GET /v1/agents/a1', 'POST /v1/agents/a1/channel-token'];
      /** The waits the page asked for after its last post (8 s), the bound's among them. */
      const afterRetries = (asked) => asked.slice(asked.indexOf(8000) + 1);
      try {
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        ok('taking over its bot is offered and ticked', !!$('adoptReuse')?.checked);
        $('adoptName').value = 'Shed Helper';
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad11', name: 'Shed Helper', state: 'PROVISIONING' } }];
        // Open at the read after the last post, answered once the bound is out: one of the posts was taken.
        window.__answer['GET /v1/agents/ad11'] = [{ body: waiting }, { body: waiting }, { body: setting }, { body: { ...setting, state: 'RUNNING' } }];
        window.__answer['POST /v1/agents/ad11/channel-token'] = unanswered();
        window.__answer['POST /v1/agents/ad11/adopt-workspace'] = [{ status: 200, body: { files: 1, bytes: 1024, crons: { carried: 0 } } }];
        window.__answer['DELETE /v1/agents/ad11'] = [{ status: 200, body: {} }];
        window.__calls.length = 0;
        const asked = await fastWaits(async () => { await runAdopt(); await sleep(100); });
        const bound = afterRetries(asked)[0];
        ok('the bound on the last post is waited out (asked ' + JSON.stringify(asked) + ')', bound > 15000 && bound <= 20000);
        const reads = window.__calls.filter((c) => c.method === 'GET' && c.path === '/v1/agents/ad11');
        ok('the agent is read again after it (' + reads.length + ' reads)', reads.length >= 3);
        ok('it is adopted', window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/agents/ad11/adopt-workspace'));
        ok('and not removed', !window.__calls.some((c) => c.method === 'DELETE'));

        // The paste-a-token box: the same wait, then the same read.
        const list = await (await fetch('/v1/agents')).json();
        window.__override['/v1/agents'] = list.map((a) => a.id === 'a1' ? { ...a, pendingAction: { type: 'bot_token', instructions: 'Make a bot with BotFather' } } : a);
        await refresh(false);
        openV2Agent('a1', 'overview');
        const box = await until(() => document.getElementById('tok-a1'));
        const tokenOpen = { id: 'a1', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'Make a bot with BotFather' } };
        for (const [then, connected] of [[{ id: 'a1', state: 'PROVISIONING' }, true], [tokenOpen, false]]) {
          box.value = '123456:made-up-token-for-the-test';
          window.__answer['POST /v1/agents/a1/channel-token'] = unanswered();
          window.__answer['GET /v1/agents/a1'] = [{ body: tokenOpen }, { body: then }];
          window.__calls.length = 0;
          const waits = await fastWaits(async () => { await submitToken('a1'); await sleep(50); });
          const b = afterRetries(waits)[0];
          ok('the box waits out the bound too (asked ' + JSON.stringify(waits) + ')', b > 15000 && b <= 20000);
          eq('the box reads the agent twice after its last post', window.__calls.filter((c) => c.method === 'GET' && c.path === '/v1/agents/a1').length, 2);
          const said = document.getElementById('tokerr-a1')?.textContent ?? '';
          if (connected) ok('answered after the bound: connected, no error left (' + said + ')', !said);
          else ok('still open after it: the last answer is said: ' + said, said === 'Bad Gateway');
        }
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        delete window.__override['/v1/agents'];
        v2Close();
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    adoptSaysWhenTheAgentIsGoneAtTheHandOver: async () => {
      // Review of HB-1277: no answer to the four bot hand-over posts, and the agent read after them is gone (404). It was
      // said as kept, with its card to look at: it is gone, so there is nothing to keep, and no delete is sent.
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-shed-helper';
      const bot = { accountId: 'made_up_shed_bot', sourceAgentId: 'shed', enabledInSource: false, polling: 'idle', allowFrom: [] };
      const waiting = { id: 'ad10', name: 'Shed Helper', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'made up' } };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad10', 'POST /v1/agents/ad10/channel-token', 'DELETE /v1/agents/ad10'];
      try {
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        ok('taking over its bot is offered and ticked', !!$('adoptReuse')?.checked);
        $('adoptName').value = 'Shed Helper';
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad10', name: 'Shed Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad10'] = [{ body: waiting }, { status: 404, body: { error: 'No such agent.' } }];
        window.__answer['POST /v1/agents/ad10/channel-token'] = [{ reject: 'Failed to fetch' }, { status: 503, body: { error: 'Telegram did not answer, so the token could not be checked. Try again in a moment.' } },
          { status: 504, body: { error: 'Gateway Timeout' } }, { status: 502, body: { error: 'Bad Gateway' } }];
        window.__answer['DELETE /v1/agents/ad10'] = [{ status: 404, body: { error: 'No such agent.' } }];
        window.__calls.length = 0;
        await runAdopt(); await sleep(100);
        eq('four posts', window.__calls.filter((c) => c.method === 'POST' && c.path === '/v1/agents/ad10/channel-token').length, 4);
        ok('no delete is sent', !window.__calls.some((c) => c.method === 'DELETE'));
        ok('and it says it is gone: ' + $('adoptErr').textContent, $('adoptErr').textContent === '“Shed Helper” is gone (No such agent.): it was removed while its bot was being handed over, so nothing was copied, and there is nothing to remove. Adopt again.');
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    adoptUsesThePastedToken: async () => {
      scenarioReply('POST /v1/workspaces/scan-paths', { candidates: [] });
      // HB-1144: a BotFather token pasted into a manual adopt is the bot it gets: no pool bot is taken first.
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-garden-notes';
      const TOKEN = 'made-up-token-for-the-test';
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad6', 'POST /v1/agents/ad6/channel-token', 'POST /v1/agents/ad6/adopt-workspace', 'DELETE /v1/agents/ad6'];
      try {
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: null, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        ok('no bot of its own: "No Telegram" is ticked', !!$('adoptWeb')?.checked);
        $('adoptWeb').checked = false; adoptWebChanged();
        $('adoptToken').value = TOKEN;
        $('adoptName').value = 'Garden Notes';
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad6', name: 'Garden Notes', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad6'] = [{ body: { id: 'ad6', name: 'Garden Notes', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'made up' } } },
          { body: { id: 'ad6', name: 'Garden Notes', state: 'RUNNING' } }];
        window.__answer['POST /v1/agents/ad6/channel-token'] = [{ status: 202, body: { username: 'made_up_garden_bot' } }];
        window.__answer['POST /v1/agents/ad6/adopt-workspace'] = [{ status: 200, body: { files: 1, bytes: 1024, crons: { carried: 0 } } }];
        window.__calls.length = 0;
        await runAdopt(); await sleep(100);
        const made = calls('POST', /^\/v1\/agents$/)[0];
        eq('the agent is made to wait for that token, not given a pool bot', made?.body?.skipPool, true);
        eq('the pasted token is handed over', calls('POST', /^\/v1\/agents\/ad6\/channel-token$/).map((c) => c.body), [{ token: TOKEN }]);
        ok('and the workspace copied in', calls('POST', /^\/v1\/agents\/ad6\/adopt-workspace$/).length === 1);
        // Came up on another bot all the same: said, and nothing copied.
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad6', name: 'Garden Notes', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad6'] = [{ body: { id: 'ad6', name: 'Garden Notes', state: 'RUNNING', botUsername: 'made_up_pool_bot' } }];
        window.__answer['DELETE /v1/agents/ad6'] = [{ status: 200, body: {} }];
        adoptDlg.open || adoptDlg.showModal();
        $('adoptName').value = 'Garden Notes'; $('adoptToken').value = TOKEN;
        window.__calls.length = 0;
        await runAdopt(); await sleep(100);
        ok('on another bot: said: ' + $('adoptErr').textContent, $('adoptErr').textContent.includes('“Garden Notes” did not wait for a bot (it has @made_up_pool_bot), so the token you pasted was not used.'));
        ok('on another bot: nothing copied', !calls('POST', /adopt-workspace$/).length);
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
  });
