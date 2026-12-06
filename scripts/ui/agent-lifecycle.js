  // Copying, archiving, deleting and rebuilding an agent, and a plan for a new one (made-up data).
  Object.assign(T, {
    cloneNamesSkippedCredentials: async () => {
      // A credential whose value could not be read stays behind, and the message names it (review, 2026-10-22, B32).
      const p = window.prompt;
      window.prompt = () => 'Homework Copy';
      window.__answer = { 'POST /v1/agents/a1/clone': [{ status: 201, body: { id: 'a-copy', name: 'Homework Copy', notCopied: [], envNotCopied: ['MAIL_KEY'], memoryNotCopied: [] } }] };
      try {
        await cloneAgent('a1', 'Homework Helper');
        const t = $('toastBox').textContent;
        ok('names the credential left out: ' + t, t.includes('MAIL_KEY') && t.includes('Extra credentials'));
      } finally { window.prompt = p; window.__answer = {}; }
    },
    cloneNamesModelNotCarried: async () => {
      // HB-1165: its owner's model, which the copy's AI source does not offer, is named, not left to its timeline.
      const p = window.prompt;
      window.prompt = () => 'Homework Copy';
      window.__answer = { 'POST /v1/agents/a1/clone': [{ status: 201, body: { id: 'a-copy', name: 'Homework Copy', notCopied: [], envNotCopied: [], modelNotCopied: 'made-up-model', memoryNotCopied: [] } }] };
      try {
        await cloneAgent('a1', 'Homework Helper');
        const t = $('toastBox').textContent;
        ok('names the model left out: ' + t, t.includes('made-up-model') && t.includes("that source's default"));
      } finally { window.prompt = p; window.__answer = {}; }
    },
    cloneNamesUnreadableMemory: async () => {
      // HB-0295: a memory folder the agent could not read is named in the message, not left out unsaid.
      const p = window.prompt;
      window.prompt = () => 'Homework Copy';
      window.__answer = { 'POST /v1/agents/a1/clone': [{ status: 201, body: { id: 'a-copy', name: 'Homework Copy', notCopied: [], envNotCopied: [], memoryNotCopied: ['memory/private/'] } }] };
      try {
        await cloneAgent('a1', 'Homework Helper');
        const t = $('toastBox').textContent;
        ok('names the folder left out: ' + t, t.includes('memory/private/') && t.includes('unreadable'));
      } finally { window.prompt = p; window.__answer = {}; }
    },
    // Audit of v2.170.1 (2026-10-29). HB-0265: a delete a restart interrupted leaves the agent
    // DELETING; its Overview still offers Delete, which finishes it.
    auditDeletingOffersDelete: async () => {
      try {
        await withAgents((a) => a.id === 'a1' ? { ...a, state: 'DELETING' } : undefined);
        openV2Agent('a1', 'overview');
        await until(() => byText('#v2AgentDlg .v2danger', 'Archive or delete'));
        ok('a DELETING agent has Delete', !!byText('#v2AgentDlg .v2danger button', 'Delete'));
        ok('and no Archive', !byText('#v2AgentDlg .v2danger button', 'Archive'));
        ok('it says Delete finishes it: ' + document.querySelector('#v2AgentDlg .v2danger').textContent, document.querySelector('#v2AgentDlg .v2danger').textContent.includes('Delete… finishes it'));
      } finally { v2Close(); await agentsCleanup(); }
    },
    rebuildAllOwesStoppedAgents: async () => {
      // HB-0466: Rebuild all says a stopped agent is rebuilt when it next starts: it asks the server to owe it that.
      // Fourth review: only one a rebuild would change (here: on an older image); one already current is left as it is.
      // Sixth review: "would change" is the server's own answer (rebuild), and a request that fails is said, by name, not skipped.
      const list = await (await fetch('/v1/agents')).json();
      const own = (a) => a.runtimeRef && !a.migratedTo && (a.role ? a.role === 'owner' : true);
      const current = list.find((a) => own(a) && a.state === 'RUNNING' && a.id !== 'a1');
      const rebRe = /\/v1\/agents\/[^/]+\/rebuild$/;
      try {
        window.__override['/v1/agents'] = list.map((a) => a.id === current.id ? { ...a, state: 'STOPPED', updateAvailable: true, rebuild: undefined }
          : a.state === 'STOPPED' ? { ...a, updateAvailable: true, rebuild: { level: 'recommended', reasons: ['a newer runtime image is ready'] } } : a);
        await refresh(false);
        const down = agents.filter((a) => a.state === 'STOPPED' && own(a) && a.rebuild);
        ok('a stopped agent behind in the stub', down.length >= 1);
        window.__confirmAnswer = true;
        window.__answer = Object.fromEntries(down.map((a) => ['POST /v1/agents/' + a.id + '/rebuild', [{ status: 202, body: { rebuilding: false, atNextStart: true } }]]));
        const asked = window.__confirms.length, n = calls('POST', rebRe).length;
        await rebuildAll();
        ok('the question says it: ' + window.__confirms[asked], /stay(s)? down, and (is|each is) rebuilt when it next starts/.test(window.__confirms[asked]));
        const sent = calls('POST', rebRe).slice(n);
        eq('each stopped one is asked to wait for its next start', down.map((a) => sent.filter((c) => c.path === '/v1/agents/' + a.id + '/rebuild').map((c) => c.body)), down.map(() => [{ stoppedWaits: true }]));
        ok('and every one with stoppedWaits', sent.length > down.length && sent.every((c) => c.body.stoppedWaits === true));
        ok('the result says it: ' + $('toastBox').textContent, $('toastBox').textContent.includes(down.length + ' not running: ') && $('toastBox').textContent.includes('rebuilt when it next starts'));
        eq('the one the server says needs none is not asked', sent.filter((c) => c.path === '/v1/agents/' + current.id + '/rebuild').length, 0);
        // A refusal for being busy is skipped; any other failure is counted as failed, with its name and why.
        const running = agents.filter((a) => a.state === 'RUNNING' && own(a));
        window.__answer = {
          ['POST /v1/agents/' + running[0].id + '/rebuild']: [{ status: 409, body: { error: 'Another operation is already running on this agent.' } }],
          ['POST /v1/agents/' + running[1].id + '/rebuild']: [{ status: 500, body: { error: 'The machine did not answer.' } }],
        };
        await rebuildAll();
        const said = $('toastBox').textContent;
        ok('busy: skipped; failed: named, with why: ' + said, said.includes('1 skipped (busy or already changing)') && said.includes('1 failed — ' + running[1].name + ': The machine did not answer.'));
      } finally { window.__answer = {}; window.__confirmAnswer = true; delete window.__override['/v1/agents']; await refresh(false); }
    },
    rebuildsToApplyLeaveAStoppedAgentDown: async () => {
      // Review of HB-0441: the page's last poll is not the server's state. A running-only rebuild asks the server to leave a stopped agent down.
      const list = await (await fetch('/v1/agents')).json();
      const a = list.find((x) => x.id === 'a1' && x.state === 'RUNNING');
      const reb = 'POST /v1/agents/' + a.id + '/rebuild', rebRe = new RegExp('/v1/agents/' + a.id + '/rebuild$');
      const toastText = () => $('toastBox').textContent;
      try {
        // Stopped after the page's last poll: an image pin.
        editAgentId = a.id;
        const sel = $('editImage');
        const o = document.createElement('option'); o.value = 'hatchabot/runtime:trial'; sel.replaceChildren(o); sel.value = o.value;
        sel.dataset.agent = a.id; delete sel.dataset.loading; // its own list, loaded
        window.__confirmAnswer = true;
        window.__answer = { ['PATCH /v1/agents/' + a.id]: [{ body: { id: a.id, image: o.value, sameImage: false } }], [reb]: [{ status: 202, body: { rebuilding: false, atNextStart: true } }] };
        await saveImagePin();
        eq('Pin & rebuild', calls('POST', rebRe).at(-1).body, { stoppedWaits: true });
        ok('and the toast is not "rebuilding": ' + toastText(), toastText().includes('it moves onto it when it next starts') && !/rebuilding/i.test(toastText()));
        // Bulk: an image, and a rebuild.
        for (const action of ['image', 'rebuild']) {
          await openFleetActions();
          await until(() => document.querySelectorAll('.faCb').length);
          document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = cb.dataset.id === a.id; });
          $('faAction').value = action; faRenderAction();
          if (action === 'image') { const f = document.createElement('option'); f.value = 'hatchabot/runtime:trial'; $('faImage').replaceChildren(f); $('faImage').value = f.value; }
          const n = calls('POST', rebRe).length;
          window.__answer = { ['PATCH /v1/agents/' + a.id]: [{ body: { id: a.id, sameImage: false } }], [reb]: [{ status: 202, body: { rebuilding: false, atNextStart: true } }] };
          await faApply();
          await until(() => !$('faApplyBtn').disabled);
          eq('Bulk ' + action, calls('POST', rebRe).slice(n).map((c) => c.body), [{ stoppedWaits: true }]);
          fleetActionsDlg.close();
        }
        // Rebuild all: one stopped since the poll is not counted as rebuilding (the stub answers the stopped one as started).
        const n = calls('POST', /\/v1\/agents\/[^/]+\/rebuild$/).length;
        window.__answer = { [reb]: [{ status: 202, body: { rebuilding: false, atNextStart: true } }] };
        await rebuildAll();
        const bodies = calls('POST', /\/v1\/agents\/[^/]+\/rebuild$/).slice(n).map((c) => c.body);
        ok('Rebuild all asks for it each time', bodies.length > 1 && bodies.every((b) => b.stoppedWaits === true));
        ok('and counts it apart: ' + toastText(), toastText().includes('Rebuilding ' + (bodies.length - 1) + ' agent') && toastText().includes('1 not running: it is rebuilt when it next starts'));
      } finally {
        window.__answer = {}; window.__confirmAnswer = true; editAgentId = null;
        if (fleetActionsDlg.open) fleetActionsDlg.close();
        await refresh(false);
      }
    },
    archiveSaysWhereTheBotWent: async () => {
      // HB-0418: the dialog and the toast follow what the server does with the bot, as Delete does.
      const list = await (await fetch('/v1/agents')).json();
      const bot = list.find((a) => a.botUsername && a.id === 'a1');
      const web = list.find((a) => a.webOnly && !a.ops);
      const toastSays = () => document.getElementById('toastBox').textContent;
      const go = async (a, state, patch = {}, answer = { ok: true }) => {
        window.__override['/v1/agents'] = list.map((x) => x.id === a.id ? { ...x, state, ...patch } : x);
        await refresh(false);
        window.__answer = { ['POST /v1/agents/' + a.id + '/archive']: [{ body: answer }] };
        archiveAgent(a.id, a.name, state);
        const said = document.getElementById('archiveBotNote').textContent;
        window.__override['/v1/agents'] = list.map((x) => x.id === a.id ? { ...x, ...patch, state: 'ARCHIVED' } : x);
        await confirmArchive();
        return { said, toast: toastSays() };
      };
      try {
        const plain = await go(bot, 'RUNNING');
        ok('a bot going to the pool says so: ' + plain.said, plain.said.includes('goes back in the pool'));
        ok('and after: ' + plain.toast, plain.toast.includes('its bot is back in the pool'));
        const copied = await go(bot, 'STOPPED', { exportedAt: new Date().toISOString() });
        ok('a downloaded copy keeps the bot: ' + copied.said, copied.said.includes('NOT put back in the pool') && copied.said.includes(bot.botUsername));
        ok('and after: ' + copied.toast, copied.toast.includes('left to the downloaded copy') && !copied.toast.includes('its bot is back'));
        // HB-0476: the toast says what the server did, not what it should have.
        const failed = await go(bot, 'RUNNING', {}, { ok: true, botReturn: { username: bot.botUsername, outcome: 'not-parked' } });
        ok('a bot the pool could not take is not "back in the pool": ' + failed.toast, failed.toast.includes('could not be put back in the pool') && failed.toast.includes(bot.botUsername) && !failed.toast.includes('is back in the pool'));
        const told = await go(bot, 'RUNNING', {}, { ok: true, botReturn: { username: bot.botUsername, outcome: 'pool' } });
        ok('one it took: ' + told.toast, told.toast.includes('its bot is back in the pool'));
        const none = await go(web, 'RUNNING', {}, { ok: true, botReturn: null });
        eq('no bot: the dialog says nothing of one', none.said, '');
        eq('and nor does the toast', none.toast, '"' + web.name + '" archived.');
      } finally { window.__answer = {}; delete window.__override['/v1/agents']; await refresh(false); }
    },
    plannedNameInUseIsKept: async () => {
      // HB-0447: a plan goes only when your own agent of its name was made after it; a refused name is said.
      const list = await (await fetch('/v1/agents')).json();
      const was = agentTodos;
      const day = (d) => new Date(Date.UTC(2026, 9, d)).toISOString();
      const mine = { ...list[0], id: 'old1', name: 'Helper', state: 'ARCHIVED', createdAt: day(1) };
      const theirs = { ...list[0], id: 'shared1', name: 'Tutor', role: 'member', createdAt: day(20) };
      const made = { ...list[0], id: 'new1', name: 'Gardener', createdAt: day(20) };
      window.__override['/v1/agents'] = [...list, mine, theirs, made];
      window.__override['/v1/agent-todos'] = { todos: [{ id: 'k1', name: 'helper', createdAt: day(10) }, { id: 'k2', name: 'Tutor', createdAt: day(10) }, { id: 'k3', name: 'Gardener', createdAt: day(10) }] };
      try {
        await refresh(false);
        await loadTodos();
        eq('a plan with an older agent\'s name, or a name shared with you, stays', agentTodos.map((t) => t.id), ['k1', 'k2']);
        eq('the one you made since is done', calls('DELETE', /^\/v1\/agent-todos\/k\d$/).map((c) => c.path), ['/v1/agent-todos/k3']);
        // The server refuses a name you use: the box keeps it and the reason is said.
        renderV2();
        const box = await until(() => $('v2TodoNew'));
        box.value = 'helper';
        window.__answer = { 'POST /v1/agent-todos': [{ status: 409, body: { error: 'You already have an agent called "Helper" (archived). Plan another name.' } }] };
        await addTodo();
        eq('the box keeps it', $('v2TodoNew').value, 'helper');
        ok('the reason is said', document.getElementById('toastBox').textContent.includes('already have an agent called'));
      } finally {
        window.__answer = {}; if ($('v2TodoNew')) $('v2TodoNew').value = '';
        delete window.__override['/v1/agents']; delete window.__override['/v1/agent-todos'];
        agentTodos = was; await refresh(false); await loadTodos();
      }
    },
    dragArchivedOntoGroup: async () => {
      // HB-0448: an archived agent dropped on a group, or the new-group strip, is restored into it.
      const list = await (await fetch('/v1/agents')).json();
      const a = list.find((x) => x.id === 'a1');
      const name = a.name;
      const drop = async (zone) => {
        v2Collapsed.archived = false; renderV2(); await sleep(20);
        const from = [...document.querySelectorAll('#v2groups .v2grid[data-v2drop="' + V2_ARCHIVE + '"] .v2agent')].find((el) => el.textContent.includes(name));
        ok('its tile is under Archived', !!from);
        const p = centre(from);
        pointer('pointerdown', from, p.x, p.y);
        pointer('pointermove', window, p.x + 12, p.y + 12);
        const target = zone();
        target.scrollIntoView({ block: 'center' });
        await sleep(20);
        const q = centre(target);
        pointer('pointermove', window, q.x, q.y);
        pointer('pointerup', window, q.x, q.y);
      };
      const archived = () => { window.__override['/v1/agents'] = list.map((x) => x.id === 'a1' ? { ...x, state: 'ARCHIVED' } : x); return refresh(false); };
      const restores = () => calls('POST', /\/v1\/agents\/a1\/restore$/);
      const moves = () => calls('POST', /\/v1\/agents\/a1\/move$/);
      const wasCollapsed = v2Collapsed.archived;
      try {
        v2SetView('group');
        await archived();
        let m = moves().length, r = restores().length;
        await drop(() => document.querySelector('.v2grid[data-v2drop="Money"]'));
        await until(() => restores().length > r && moves().length > m);
        eq('restored, then into the group it was dropped on', moves().at(-1).body, { before: null, group: 'Money' });
        ok('in that order', window.__calls.lastIndexOf(restores().at(-1)) < window.__calls.lastIndexOf(moves().at(-1)));
        // The strip makes the group.
        await archived();
        m = moves().length; r = restores().length;
        await drop(() => { const n = document.getElementById('v2NewGroup'); ok('the strip is offered', !n.hidden); return n; });
        await until(() => restores().length > r && moves().length > m);
        ok('the strip made a new group: ' + JSON.stringify(moves().at(-1).body), /^New group/.test(moves().at(-1).body.group));
        if (document.activeElement?.isContentEditable) document.activeElement.blur();
        // A restore said no to: nothing moves.
        await archived();
        window.__confirmAnswer = false;
        m = moves().length;
        await drop(() => document.querySelector('.v2grid[data-v2drop="Money"]'));
        await sleep(100);
        eq('no restore, no move', moves().length, m);
      } finally {
        window.__confirmAnswer = true; v2Collapsed.archived = wasCollapsed;
        delete window.__override['/v1/agents']; await refresh(false);
      }
    },
  });
