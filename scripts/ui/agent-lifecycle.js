  // Copying, archiving, deleting and rebuilding an agent, and a plan for a new one (made-up data).
  Object.assign(T, {
    newAgentShowsMemberCap: async () => {
      const saved = { appConfig, myAccount, agents };
      try {
        appConfig = { publicAddress: true, authMode: 'accounts' };
        myAccount = { ...myAccount, ownerId: 'member', hostOwner: false };
        agents = Array.from({ length: 3 }, () => ({ ownerId: 'member', role: 'owner', state: 'RUNNING' }));
        const show = async (room, words, pending) => {
          window.__answer['GET /v1/config'] = [{ body: { ...appConfig, agentRoom: room } }];
          openCreateDialog();
          eq('owned live count while fetching limits', $('agentCountNote').textContent, pending);
          await until(() => $('agentCountNote').textContent === words);
          $('createDlg').close();
        };
        await show({ liveAgents: 3, accountCap: 10, remainingAgents: 0, problem: 'Members may run up to 3 agents on this server.' },
          '3 agents used · 0 slots available. Members may run up to 3 agents on this server.', '');
        appConfig.maxAgentsPerAccount = 10;
        const ownedStopped = { ownerId: 'member', role: 'owner', state: 'STOPPED' };
        agents.push(ownedStopped);
        const four = { liveAgents: 4, accountCap: 10, remainingAgents: 6 };
        await show(four, '4 of 10 agents used · 6 slots available', '4 agents used');
        agents.push({ ownerId: 'host', role: 'user', state: 'RUNNING' });
        await show(four, '4 of 10 agents used · 6 slots available', '4 agents used');
        ownedStopped.state = 'ARCHIVED';
        await show({ liveAgents: 3, accountCap: 10, remainingAgents: 7 }, '3 of 10 agents used · 7 slots available', '3 agents used');
        myAccount.hostOwner = true;
        await show({ liveAgents: 3, accountCap: 10, remainingAgents: 7 }, '3 agents used · 7 slots available', '');
        await show({ liveAgents: 3, accountCap: 10, remainingAgents: 0, problem: 'This server is at its capacity of 3 agents.' },
          '3 agents used · 0 slots available. This server is at its capacity of 3 agents.', '');
      } finally {
        $('createDlg').close();
        delete window.__answer['GET /v1/config'];
        ({ appConfig, myAccount, agents } = saved);
      }
    },
    newAgentIgnoresPreviousOpening: async () => {
      const original = window.__reply, first = heldReply();
      const response = remainingAgents => JSON.stringify({ agentRoom: { liveAgents: 3, remainingAgents } });
      const old = trackedAnswer(response(7), { status: 200 }, { mayDrop: true });
      let reads = 0;
      try {
        window.__intercept('GET /v1/config?agentRoom=1', () => ++reads === 1 ? first.promise : new Response(response(1)));
        openCreateDialog();
        await until(() => reads === 1);
        $('createDlg').close();
        openCreateDialog();
        const expected = '3 agents used · 1 slot available';
        await until(() => $('agentCountNote').textContent === expected);
        first.resolve(old);
        await old.handled();
        eq('the late first response leaves the reopened dialog alone', $('agentCountNote').textContent, expected);
      } finally {
        first.resolve(old);
        $('createDlg').close();
        window.__reply = original;
      }
    },
    downloadCopyPurpose: async () => {
      const path = '/v1/agents/a1/backup', before = calls('GET', path).length;
      const click = HTMLAnchorElement.prototype.click, saved = [];
      openV2Agent('a1', 'advanced');
      try {
        window.__intercept('GET ' + path, () => new Response('fixture copy', { headers: { 'x-hatchabot-dropped': saved.length ? 'discord' : 'slack,telegram' } }));
        HTMLAnchorElement.prototype.click = function () { saved.push(this.download); };
        const button = await until(() => byText('#v2Pane button', 'Download copy'));
        button.click();
        await until(() => $('choiceDlg').open);
        eq('keep is the keyboard default', document.activeElement.textContent, 'A copy to keep');
        const words = $('choiceText').textContent;
        ok('both bot outcomes are explained', words.includes('return Telegram to the pool') && words.includes('restore alone'));
        ok('restore of a kept file starts web-only', words.includes('Restore starts web-only'));
        ok('the house bot exception is explicit', words.includes('Only the machine owner can include a shared house bot'));
        ok('delete explains both app credentials', words.includes('Delete forgets the Discord and Slack tokens here'));
        byText('#choiceBtns button', 'Cancel').click();
        await until(() => !sheetSession.pending.has('backup'));
        eq('cancel sends no download', calls('GET', path).length, before);
        await downloadWithChoice('a1', 'Homework Helper');
        ok('the kept download names its omissions', $('toastBox').textContent.includes('Left out of this file: Slack, Telegram.'));
        await downloadWithChoice('a1', 'Homework Helper', 'A copy to run elsewhere');
        eq('each choice requests one file with its purpose', calls('GET', path).slice(before).map(c => new URL(c.url, location.href).searchParams.get('purpose')), [null, 'run-elsewhere']);
        eq('both choices save a file', saved.length, 2);
        ok('the run-elsewhere download names its omissions', $('toastBox').textContent.includes('Left out of this file: Discord.'));
      } finally {
        HTMLAnchorElement.prototype.click = click;
        if ($('choiceDlg').open) $('choiceDlg').close();
        v2Close();
      }
    },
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
    cloneOffersNameThatFits: async () => {
      // The name offered for a copy is one the server takes, 64 characters: a long one is cut, never inside an emoji.
      const p = window.prompt, offered = [];
      window.prompt = (_, value) => { offered.push(value); return null; };
      try {
        for (const name of ['Garden', 'G'.repeat(60), `${'G'.repeat(56)}🌱 planner`]) await cloneAgent('a1', name);
        eq('the name offered fits', offered, ['Garden (copy)', `${'G'.repeat(57)} (copy)`, `${'G'.repeat(56)} (copy)`]);
      } finally { window.prompt = p; }
    },
    importSaysVariablesLeftOut: async () => {
      // HB-1729: a full copy taken in without variables it carried (HB-1727) names them in its answer, as
      // envNotImported; the page said nothing of them, only the agent's activity did. Its toast names them now.
      const box = document.getElementById('toastBox');
      const leftWords = 'Its variables DOCKER_HOST, GODEBUG were left out: each has a line break, under a name the docker client that builds the agent would take as its own setting. Add them again under Advanced → Extra credentials, on one line or under another name.';
      try {
        // Waited for (201): the restored line, then the variables.
        window.__answer = { 'POST /v1/agents/import': [{ status: 201, body: { kind: 'agent', id: 'restored-1', name: 'Test Agent', envNotImported: ['DOCKER_HOST', 'GODEBUG'] } }] };
        await importAgentFile(new File(['not gzip'], 'test-agent.hatchabot'));
        eq('the restore names the variables left out and the way on', box.textContent, `Test Agent restored — booting. ${leftWords}`);
        // In the background (202): the importing line, then the variables.
        window.__answer = { 'POST /v1/agents/import': [{ status: 202, body: { kind: 'agent', operation: { id: 'op-left-1', kind: 'import', state: 'RUNNING', step: 'unpack' }, agent: { id: 'restored-2', name: 'Test Agent' }, envNotImported: ['DOCKER_HOST', 'GODEBUG'] } }] };
        await importAgentFile(new File(['not gzip'], 'test-agent.hatchabot'));
        eq('the background import names them too', box.textContent, `Importing “Test Agent” — its tile shows each step; this page can close. ${leftWords}`);
        // None left out: the lines as they were.
        window.__answer = { 'POST /v1/agents/import': [{ status: 201, body: { kind: 'agent', id: 'restored-3', name: 'Test Agent' } }] };
        await importAgentFile(new File(['not gzip'], 'test-agent.hatchabot'));
        eq('with none left out, the line as it was', box.textContent, 'Test Agent restored — booting');
      } finally {
        window.__answer = {};
      }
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
      window.__answer = { 'POST /v1/agents/a1/clone': [{ status: 201, body: { id: 'a-copy', name: 'Homework Copy', notCopied: [], envNotCopied: [], memoryNotCopied: ['memory/private/ (could not be read)'] } }] };
      try {
        await cloneAgent('a1', 'Homework Helper');
        const t = $('toastBox').textContent;
        ok('names the folder left out: ' + t, t.includes('memory/private/ (could not be read)'));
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
    dockerHeldOffersRebuildEmpty: async () => {
      // HB-1733: an agent held while Hatchabot's Docker has none of this machine's agents offers no Start, Retry or
      // Rebuild (the server refuses each: they would make an empty volume under its name). Its page says the move,
      // and "Rebuild here, empty…" asks first, with its yes in the body; a no sends nothing.
      const words = 'Held: Hatchabot\'s Docker (the docker context "desktop-linux") has none of this machine\'s agents, neither container nor volume, so they are likely on another Docker.';
      const held = (state) => withAgents((a) => a.id === 'a1' ? { ...a, state, hibernatedAt: undefined, stateReason: words, dockerHold: { context: 'desktop-linux' } } : undefined);
      const re = /\/v1\/agents\/a1\/rebuild-empty$/;
      try {
        await held('STOPPED');
        let menu = v2MenuItems(v2Find('a1')).map(([t]) => t);
        ok('the menu: no Start or Rebuild, and Rebuild here, empty: ' + menu.join(', '), !menu.includes('Start') && !menu.includes('Rebuild') && menu.includes('Rebuild here, empty…'));
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('dockerHold-a1'));
        ok('no Start in its bar', !byText('#v2AgentDlg .v2sbar button', 'Start'));
        ok('no Rebuild on its page', !byText('#v2AgentDlg button', 'Rebuild') || byText('#v2AgentDlg button', 'Rebuild').textContent.includes('here, empty'));
        const note = document.getElementById('dockerHold-a1').textContent;
        ok('the notice says the move: ' + note, note.includes('set DOCKER_CONTEXT in .env') && note.includes('restart Hatchabot'));
        // Said no to: nothing is sent.
        window.__confirmAnswer = false;
        const n = calls('POST', re).length, asked = window.__confirms.length;
        byText('#dockerHold-a1 button', 'Rebuild here, empty').click();
        await until(() => window.__confirms.length > asked);
        await sleep(50);
        eq('a no sends nothing', calls('POST', re).length, n);
        const q = window.__confirms[asked];
        ok('the question says where its data likely is, and what is lost: ' + q, q.includes('most likely on another Docker') && q.includes('DOCKER_CONTEXT') && q.includes('not brought back'));
        ok('and to stop its container on the other Docker first (review 1 #5): ' + q, q.includes('stop it there first') && q.includes('or both answer its bot'));
        // Said yes to: its yes in the body.
        window.__confirmAnswer = true;
        window.__answer = { 'POST /v1/agents/a1/rebuild-empty': [{ status: 202, body: { id: 'a1', state: 'STOPPED', rebuilding: true } }] };
        byText('#dockerHold-a1 button', 'Rebuild here, empty').click();
        await until(() => calls('POST', re).length > n);
        eq('its yes is sent', calls('POST', re).at(-1).body, { confirm: true });
        await until(() => $('toastBox').textContent.includes('is being set up again here, empty'));
        v2Close();
        // A failed one: no Retry.
        await held('FAILED');
        menu = v2MenuItems(v2Find('a1')).map(([t]) => t);
        ok('failed and held: no Retry: ' + menu.join(', '), !menu.includes('Retry') && menu.includes('Rebuild here, empty…'));
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('dockerHold-a1'));
        ok('no Retry in its bar', !byText('#v2AgentDlg .v2sbar button', 'Retry'));
        v2Close();
        // Asleep and held (review 1 #6): no Wake in its menu or bar, no Move…, and opening it wakes nothing.
        await withAgents((a) => a.id === 'a1' ? { ...a, state: 'STOPPED', hibernatedAt: '2026-12-01T03:00:00.000Z', stateReason: words, dockerHold: { context: 'desktop-linux' } } : undefined);
        menu = v2MenuItems(v2Find('a1')).map(([t]) => t);
        ok('asleep and held: no Wake: ' + menu.join(', '), !menu.includes('Wake') && !menu.includes('Start') && menu.includes('Rebuild here, empty…'));
        const wakes = calls('POST', /\/v1\/agents\/a1\/wake$/).length;
        v2Open('a1');
        await until(() => document.getElementById('dockerHold-a1'));
        await sleep(50);
        eq('opening it sends no wake', calls('POST', /\/v1\/agents\/a1\/wake$/).length, wakes);
        ok('no Wake in its bar', !byText('#v2AgentDlg .v2sbar button', 'Wake'));
        v2Close();
        // Its alert cleared by its owner, so its tile reads asleep: opening it still wakes nothing.
        await withAgents((a) => { if (a.id !== 'a1') return undefined; const b = { ...a, state: 'STOPPED', hibernatedAt: '2026-12-01T03:00:00.000Z', stateReason: words, dockerHold: { context: 'desktop-linux' } }; return { ...b, attentionAck: attentionFingerprint(b) }; });
        eq('cleared, its tile reads asleep', v2Status(v2Find('a1')).cls, 'stopped');
        v2Open('a1');
        await until(() => document.getElementById('dockerHold-a1'));
        await sleep(50);
        eq('opening it, cleared, sends no wake', calls('POST', /\/v1\/agents\/a1\/wake$/).length, wakes);
        // Move… (a runner here too): offered for it unheld, not held.
        try {
          const moveOffered = async () => {
            // A refresh reads the hosts again: the runner is put in each time.
            if (!hosts.some((h) => h.id === 'h-shed')) hosts = [...hosts, { id: 'h-shed', name: 'Shed runner', kind: 'cloud', online: true, status: 'online' }];
            openV2Agent('a1', 'advanced');
            await until(() => document.querySelector('#v2AgentDlg')?.textContent.includes('Machine'));
            return !!byText('#v2AgentDlg button', 'Move…');
          };
          ok('no Move… on its page while held', !(await moveOffered()));
          v2Close();
          await withAgents((a) => a.id === 'a1' ? { ...a, state: 'STOPPED', hibernatedAt: undefined, stateReason: undefined, dockerHold: undefined } : undefined);
          ok('Move… on its page once not held', await moveOffered());
          v2Close();
        } finally { hosts = hosts.filter((h) => h.id !== 'h-shed'); }
        // Its owner chose it already (the setup has not begun): no second offer.
        await withAgents((a) => a.id === 'a1' ? { ...a, state: 'FAILED', dockerHold: { context: 'desktop-linux', emptyHere: true } } : undefined);
        menu = v2MenuItems(v2Find('a1')).map(([t]) => t);
        ok('chosen: Retry again, no offer: ' + menu.join(', '), menu.includes('Retry') && !menu.includes('Rebuild here, empty…'));
        // Chosen while asleep, and its rebuild has not made the volume (review 2 #4): Rebuild, not a Wake the server refuses.
        await withAgents((a) => a.id === 'a1' ? { ...a, state: 'STOPPED', hibernatedAt: '2026-12-01T03:00:00.000Z', stateReason: undefined, dockerHold: { context: 'desktop-linux', emptyHere: true } } : undefined);
        menu = v2MenuItems(v2Find('a1')).map(([t]) => t);
        ok('chosen and asleep: Rebuild, no Wake: ' + menu.join(', '), menu.includes('Rebuild') && !menu.includes('Wake'));
        const before = calls('POST', /\/v1\/agents\/a1\/wake$/).length;
        v2Open('a1');
        await until(() => v2AgentDlg.open);
        await sleep(50);
        eq('opening it, chosen, sends no wake', calls('POST', /\/v1\/agents\/a1\/wake$/).length, before);
        ok('no Wake in its bar, chosen', !byText('#v2AgentDlg .v2sbar button', 'Wake'));
      } finally { window.__answer = {}; window.__confirmAnswer = true; v2Close(); await agentsCleanup(); }
    },
    volumeHeldOffersRebuildEmpty: async () => {
      // HB-1739: an agent held by itself, its own volume not on Hatchabot's Docker while it had one, offers no Start, Retry
      // or Rebuild (the server refuses each: a Retry would start it empty). Its notice and its question speak of its own
      // volume, not of a Docker with none of this machine's agents; "Rebuild here, empty…" asks first, its yes in the body.
      const words = 'Held: its volume is not on Hatchabot\'s Docker (the docker context "desktop-linux"), so a Retry here would start it empty.';
      const held = (state) => withAgents((a) => a.id === 'a1' ? { ...a, state, hibernatedAt: undefined, stateReason: words, dockerHold: { context: 'desktop-linux', alone: true } } : undefined);
      const re = /\/v1\/agents\/a1\/rebuild-empty$/;
      try {
        await held('FAILED');
        let menu = v2MenuItems(v2Find('a1')).map(([t]) => t);
        ok('failed, its volume not here: no Retry, and Rebuild here, empty: ' + menu.join(', '), !menu.includes('Retry') && menu.includes('Rebuild here, empty…'));
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('dockerHold-a1'));
        ok('no Retry in its bar', !byText('#v2AgentDlg .v2sbar button', 'Retry'));
        await until(() => document.getElementById('v2AgentDlg').textContent.includes(words));
        const note = document.getElementById('dockerHold-a1').textContent;
        ok('the notice speaks of its own volume, and the move: ' + note, note.includes('Its volume is not on Hatchabot\'s Docker, so a Retry here would start it empty') && note.includes('set DOCKER_CONTEXT in .env') && !note.includes('Held until Hatchabot\'s Docker has its volume'));
        // Review 1 #3, review 2 #1: the move only where the others' volumes are too; else a copy of its volume with Hatchabot stopped, as the playbook says (no command); else empty, then its backup.
        ok('the notice gives the move\'s condition, the copy and the backup: ' + note, note.includes('that has the other agents\' volumes too') && note.includes('copy it here with Hatchabot stopped and its container on the other Docker stopped') && note.includes('docs/troubleshooting/docker-disk-and-memory.md') && note.includes('restore its newest backup') && !note.includes('docker run') && !note.includes('|'));
        // Said no to: nothing is sent.
        window.__confirmAnswer = false;
        const n = calls('POST', re).length, asked = window.__confirms.length;
        byText('#dockerHold-a1 button', 'Rebuild here, empty').click();
        await until(() => window.__confirms.length > asked);
        await sleep(50);
        eq('a no sends nothing', calls('POST', re).length, n);
        const q = window.__confirms[asked];
        ok('the question speaks of its own volume, the move and what is lost: ' + q, q.includes('Its volume is not on Hatchabot\'s Docker') && !q.includes('none of this machine\'s agents') && q.includes('DOCKER_CONTEXT') && q.includes('not brought back'));
        ok('the question gives the move\'s condition, the copy and the backup: ' + q, q.includes('that has the other agents\' volumes too') && q.includes('copy it here instead, with Hatchabot stopped and its container on the other Docker stopped') && q.includes('Its newest backup can then be restored onto it.') && !q.includes('docker run') && !q.includes('|'));
        // Said yes to: its yes in the body.
        window.__confirmAnswer = true;
        window.__answer = { 'POST /v1/agents/a1/rebuild-empty': [{ status: 202, body: { id: 'a1', state: 'FAILED', rebuilding: true } }] };
        byText('#dockerHold-a1 button', 'Rebuild here, empty').click();
        await until(() => calls('POST', re).length > n);
        eq('its yes is sent', calls('POST', re).at(-1).body, { confirm: true });
        await until(() => $('toastBox').textContent.includes('is being set up again here, empty'));
        v2Close();
        // Stopped, its volume not here: no Start or Rebuild either.
        await held('STOPPED');
        menu = v2MenuItems(v2Find('a1')).map(([t]) => t);
        ok('stopped, its volume not here: no Start or Rebuild: ' + menu.join(', '), !menu.includes('Start') && !menu.includes('Rebuild') && menu.includes('Rebuild here, empty…'));
      } finally { window.__answer = {}; window.__confirmAnswer = true; v2Close(); await agentsCleanup(); }
    },
    dockerHeldCopyGivesTheCopyWords: async () => {
      // HB-1759: a held agent whose volume is on Hatchabot's Docker now, while a container that is not Hatchabot's can
      // still write into it (a copy by hand, HB-1743): its 🐳 notice names that container and the stop for it, as its
      // reason does, not the hold's own advice (set DOCKER_CONTEXT, copy its volume), and offers no "Rebuild here, empty",
      // which would set it up on the volume being copied; nor does its menu, nor Start or Retry.
      const words = 'Held: its volume is on Hatchabot\'s Docker (the docker context "desktop-linux") now, but a container that is not Hatchabot\'s (made-up-copy) can still write into it, so a copy into it may not have finished: it is let go once that container has stopped.';
      const held = (dockerHold) => withAgents((a) => a.id === 'a1' ? { ...a, state: 'STOPPED', hibernatedAt: undefined, stateReason: words, dockerHold } : undefined);
      try {
        await held({ context: 'desktop-linux', alone: true, copying: ['made-up-copy'], copyingContext: 'desktop-linux' });
        const menu = v2MenuItems(v2Find('a1')).map(([t]) => t);
        ok('the menu: no Start, Rebuild or Rebuild here, empty: ' + menu.join(', '), !menu.includes('Start') && !menu.includes('Rebuild') && !menu.includes('Rebuild here, empty…'));
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('dockerHold-a1'));
        const note = document.getElementById('dockerHold-a1').textContent;
        ok('the notice names the copy\'s container and its stop: ' + note, note.includes("a container that is not Hatchabot's (made-up-copy) can still write into it") && note.includes('Held until that container has stopped') && note.includes('docker --context desktop-linux stop made-up-copy'));
        ok('and not the hold\'s own advice: ' + note, !note.includes('set DOCKER_CONTEXT') && !note.includes('copy it here') && !note.includes('rebuild it here, empty'));
        ok('no Rebuild here, empty in it', !byText('#dockerHold-a1 button', 'Rebuild here, empty'));
        ok('no Start or Retry in its bar', !byText('#v2AgentDlg .v2sbar button', 'Start') && !byText('#v2AgentDlg .v2sbar button', 'Retry'));
        v2Close();
        // Two containers, and DOCKER_HOST in place of a context: both named, and where the stop goes.
        await held({ alone: true, copying: ['made-up-copy', 'made-up-sync'] });
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('dockerHold-a1')?.textContent.includes('made-up-sync'));
        const two = document.getElementById('dockerHold-a1').textContent;
        ok('both named, and the stop for both: ' + two, two.includes("containers that are not Hatchabot's (made-up-copy, made-up-sync) can") && two.includes('Held until they have stopped') && two.includes("docker stop made-up-copy made-up-sync, with the DOCKER_HOST Hatchabot's .env sets"));
        v2Close();
        // The copy's container gone from the hold, its volume still not there: the hold's own notice again, with its button.
        await held({ context: 'desktop-linux', alone: true });
        openV2Agent('a1', 'overview');
        await until(() => byText('#dockerHold-a1 button', 'Rebuild here, empty'));
        ok('the hold\'s own notice again', document.getElementById('dockerHold-a1').textContent.includes("Its volume is not on Hatchabot's Docker"));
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
        for (const a of agents.filter(a => a.state === 'RUNNING' && own(a))) rebuildReply(a.id);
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
        for (const a of down) scenarioReply('POST /v1/agents/' + a.id + '/rebuild', { rebuilding: false, atNextStart: true }, 202);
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
        for (const rebuildMessage of [undefined, 'If its budget allows the queued rebuild, it starts with this change. Otherwise it applies at the next start.']) {
          openV2Agent(a.id, 'advanced');
          const sel = $('editImage');
          const o = document.createElement('option'); o.value = 'hatchabot/runtime:trial'; sel.replaceChildren(o); sel.value = o.value;
          sel.dataset.agent = a.id; delete sel.dataset.loading; // its own list, loaded
          window.__confirmAnswer = true;
          window.__answer = { ['PATCH /v1/agents/' + a.id]: [{ body: { id: a.id, image: o.value, sameImage: false } }], [reb]: [{ status: 202, body: { rebuilding: false, atNextStart: true, rebuildMessage } }] };
          await saveImagePin();
          eq('Pin & rebuild', calls('POST', rebRe).at(-1).body, { stoppedWaits: true });
          if (rebuildMessage) ok('the pin reports the budget condition', toastText().includes(rebuildMessage));
          else ok('the pin waits for the next start', toastText().includes('it moves onto it when it next starts') && !/rebuilding/i.test(toastText()));
        }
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
        for (const other of list.filter(x => x.state === 'RUNNING' && x.id !== a.id)) rebuildReply(other.id);
        await rebuildAll();
        const bodies = calls('POST', /\/v1\/agents\/[^/]+\/rebuild$/).slice(n).map((c) => c.body);
        ok('Rebuild all asks for it each time', bodies.length > 1 && bodies.every((b) => b.stoppedWaits === true));
        ok('and counts it apart: ' + toastText(), toastText().includes('Rebuilding ' + (bodies.length - 1) + ' agent') && toastText().includes('1 not running: it is rebuilt when it next starts'));
      } finally {
        window.__answer = {}; window.__confirmAnswer = true; v2Close();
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
        // HB-2132: a shared bot that the copy does not have goes back, as with no copy.
        const without = await go(bot, 'STOPPED', { exportedAt: new Date().toISOString(), botStayed: true });
        ok('a bot the copy does not have goes back: ' + without.said, without.said.includes('goes back in the pool') && !without.said.includes('NOT put back'));
        ok('and after: ' + without.toast, without.toast.includes('its bot is back in the pool'));
        // HB-0476: the toast says what the server did, not what it should have.
        const failed = await go(bot, 'RUNNING', {}, { ok: true, botReturn: { username: bot.botUsername, outcome: 'not-parked' } });
        ok('a bot the pool could not take is not "back in the pool": ' + failed.toast, failed.toast.includes('could not be put back in the pool') && failed.toast.includes(bot.botUsername) && !failed.toast.includes('is back in the pool'));
        // HB-1733 review 1: held, its container may still answer on its bot from the other Docker: not put back, and why.
        const held = await go(bot, 'STOPPED', { dockerHold: { context: 'desktop-linux' } }, { ok: true, botReturn: { username: bot.botUsername, outcome: 'left-to-other-docker' } });
        ok('a held one says its bot is not put back: ' + held.said, held.said.includes('NOT put back in the pool') && held.said.includes('Stop it there first'));
        ok('and after: ' + held.toast, held.toast.includes('not put back in the pool: its container may still answer on it from the other Docker') && !held.toast.includes('is back in the pool'));
        const told = await go(bot, 'RUNNING', {}, { ok: true, botReturn: { username: bot.botUsername, outcome: 'pool' } });
        ok('one it took: ' + told.toast, told.toast.includes('its bot is back in the pool'));
        const none = await go(web, 'RUNNING', {}, { ok: true, botReturn: null });
        eq('no bot: the dialog says nothing of one', none.said, '');
        eq('and nor does the toast', none.toast, '"' + web.name + '" archived.');
        // HB-1733 review 2: Delete of a held one asks, and says after, that its bot is not parked, and why.
        window.__override['/v1/agents'] = list.map((x) => x.id === bot.id ? { ...x, state: 'STOPPED', dockerHold: { context: 'desktop-linux' } } : x);
        await refresh(false);
        const realPrompt = window.prompt;
        let asked = '';
        window.prompt = (text) => { asked = text; return bot.name; };
        window.__answer = { ['DELETE /v1/agents/' + bot.id]: [{ body: { ok: true } }] };
        try { await del(bot.id, bot.name); } finally { window.prompt = realPrompt; }
        ok('Delete of a held one asks with its bot not parked: ' + asked, asked.includes(`bot @${bot.botUsername} is NOT parked for reuse here`) && asked.includes('Stop it there first') && !asked.includes('kept in the Bot pool'));
        ok('and after: ' + toastSays(), toastSays().includes('was not parked: its container may still answer on it from the other Docker') && !toastSays().includes('parked in the Bot pool'));
      } finally { window.__answer = {}; delete window.__override['/v1/agents']; await refresh(false); }
    },
    deleteWithoutAGoneMachine: async () => {
      // HB-2097: its machine does not answer: Delete says what stays on it, and goes on only once that machine is named as gone.
      const list = await (await fetch('/v1/agents')).json();
      const bot = list.find((a) => a.botUsername && a.id === 'a1');
      const path = '/v1/agents/' + bot.id, gone = path + '?machineGone=Old%20laptop%20%26%20co';
      const deletes = () => window.__calls.filter((c) => c.method === 'DELETE' && c.path === path).map((c) => c.url);
      const toastSays = () => document.getElementById('toastBox').textContent;
      const away = { status: 409, body: { error: 'Made up: it does not answer.', code: 'machine_away', machine: 'Old laptop & co', leftBehind: 'Made up: what stays there.' } };
      const realPrompt = window.prompt;
      window.prompt = () => bot.name;
      try {
        // Declined: one DELETE, and nothing said of a bot.
        let before = deletes().length;
        window.__confirms = [];
        window.__answer = { ['DELETE ' + path]: [away] };
        window.__confirmAnswer = false;
        try { await del(bot.id, bot.name); } finally { window.__confirmAnswer = true; }
        eq('asked with why, and what stays', window.__confirms, ['Made up: it does not answer.\n\nMade up: what stays there.']);
        eq('declined: nothing more is sent', deletes().slice(before), [path]);
        eq('and that is said', toastSays(), 'Nothing was deleted.');
        // Confirmed: sent again with the machine named, and what stays is said.
        before = deletes().length;
        window.__answer = { ['DELETE ' + path]: [away, { body: { leftBehind: 'Made up: what stays there.' } }] };
        await del(bot.id, bot.name);
        eq('then without the machine, by its name', deletes().slice(before), [path, gone]);
        eq('and what stays is said, not that its bot is parked', toastSays(), 'Deleted. Made up: what stays there.');
        // It came back meanwhile: deleted as ever.
        window.__answer = { ['DELETE ' + path]: [away, { body: { ok: true } }] };
        await del(bot.id, bot.name);
        ok('its bot is parked then: ' + toastSays(), toastSays().includes('is parked in the Bot pool'));
        // Any other refusal is said, and asks nothing.
        window.__confirms = [];
        window.__answer = { ['DELETE ' + path]: [{ status: 502, body: { error: 'Made up refusal.' } }] };
        await del(bot.id, bot.name);
        eq('another refusal asks nothing', [window.__confirms, toastSays()], [[], 'Made up refusal.']);
      } finally { window.prompt = realPrompt; window.__answer = {}; window.__confirms = []; await refresh(false); }
    },
    emptyHereBotGoesToPool: async () => {
      // HB-1741: "Rebuild here, empty" chosen and no rebuild since: the server parks its bot as for one not held, and Archive and Delete say so.
      const list = await (await fetch('/v1/agents')).json();
      const bot = list.find((a) => a.botUsername && a.id === 'a1');
      const toastSays = () => document.getElementById('toastBox').textContent;
      const chosen = { state: 'STOPPED', dockerHold: { context: 'desktop-linux', emptyHere: true } };
      try {
        window.__override['/v1/agents'] = list.map((x) => x.id === bot.id ? { ...x, ...chosen } : x);
        await refresh(false);
        window.__answer = { ['POST /v1/agents/' + bot.id + '/archive']: [{ body: { ok: true, botReturn: { username: bot.botUsername, outcome: 'pool' } } }] };
        archiveAgent(bot.id, bot.name, 'STOPPED');
        const said = document.getElementById('archiveBotNote').textContent;
        const stopFirst = 'If its container may still run on the other Docker, stop it there first (docker --context <it> stop <its container>): its bot goes to the pool for another agent.';
        // S14 review 1 #3: its bot may go to another agent, and its old container may still poll it.
        ok('Archive says its bot goes back in the pool, and to stop its container on the other Docker first: ' + said, said.includes('goes back in the pool') && said.includes(stopFirst) && !said.includes('NOT put back'));
        window.__override['/v1/agents'] = list.map((x) => x.id === bot.id ? { ...x, ...chosen, state: 'ARCHIVED' } : x);
        await confirmArchive();
        ok('and after: ' + toastSays(), toastSays().includes('its bot is back in the pool') && !toastSays().includes('other Docker'));
        window.__override['/v1/agents'] = list.map((x) => x.id === bot.id ? { ...x, ...chosen } : x);
        await refresh(false);
        const realPrompt = window.prompt;
        let asked = '';
        window.prompt = (text) => { asked = text; return bot.name; };
        window.__answer = { ['DELETE /v1/agents/' + bot.id]: [{ body: { ok: true } }] };
        try { await del(bot.id, bot.name); } finally { window.prompt = realPrompt; }
        ok('Delete asks with its bot kept in the Bot pool, and to stop its container on the other Docker first: ' + asked, asked.includes('kept in the Bot pool') && asked.includes(stopFirst) && !asked.includes('NOT parked'));
        ok('and after: ' + toastSays(), toastSays().includes('is parked in the Bot pool') && !toastSays().includes('other Docker'));
      } finally { window.__answer = {}; delete window.__override['/v1/agents']; await refresh(false); }
    },
    plannedNameInUseIsKept: async () => {
      scenarioReply('DELETE /v1/agent-todos/k3', { removed: true });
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
      moveReply('a1');
      // HB-0448: an archived agent dropped on a group, or the new-group strip, is restored into it.
      const list = await (await fetch('/v1/agents')).json();
      const a = list.find((x) => x.id === 'a1');
      scenarioReply('POST /v1/agents/a1/restore', { ...a, state: 'PROVISIONING' }, 202);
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
    notAnswering: async () => {
      // HB-2147: its container runs and OpenClaw in it hangs. The server's sweep knew; the tile said Ready, and nothing was under Alerts.
      const list = await (await fetch('/v1/agents')).json();
      const a = list.find((x) => v2Mine(x) && !x.ops && x.state === 'RUNNING' && x.hasGateway && !x.parentAgentId);
      const since = new Date(Date.now() - 3 * 3600e3).toISOString(), view = v2View;
      const row = (extra) => { window.__override['/v1/agents'] = list.map((x) => (x.id === a.id ? { ...x, ...extra } : x)); return refresh(false); };
      const tile = () => document.querySelector('.v2agent[data-v2id="' + a.id + '"]');
      const words = () => tile().getAttribute('aria-label');
      try {
        await row({ notAnsweringSince: since, rebuild: { level: 'recommended', reasons: ['a newer runtime image is available'] } });
        ok('its tile says since when: ' + words(), words().includes('Not answering since ' + clock(since)));
        ok('as one that is down', tile().classList.contains('v2st-blocked'));
        v2SetView('attention');
        const section = tile().closest('section.v2group').querySelector('.v2ghead h3').textContent;
        ok('under Alerts with the failed, not with the ones to rebuild: ' + section, section.includes('Failed'));
        v2Open(a.id);
        await until(() => v2AgentDlg.open || consoleDlg.open);
        ok('opened, it is its page, not a console that cannot answer', v2AgentDlg.open && !consoleDlg.open);
        const page = v2AgentDlg.textContent;
        ok('which says what to do, with the button there', page.includes('it has not answered since ' + clock(since)) && page.includes('Stop it, then Start it') && !!byText('#v2AgentDlg button', 'Stop'));
        await row({});
        ok('gone by itself once it answers: ' + words(), words().includes('Ready') && !v2AgentDlg.textContent.includes('it has not answered'));
      } finally {
        if (v2AgentDlg.open) v2Close();
        delete window.__override['/v1/agents'];
        v2SetView(view);
        await refresh(false);
      }
    },
    dockerNotRunning: async () => {
      // HB-2148: Docker on this machine is not running. Every tile said Ready, and nothing was under Alerts.
      const list = await (await fetch('/v1/agents')).json(), owner = myAccount.hostOwner, was = v2MachineInfo;
      const down = { hostUnreachable: true, dockerDown: true, hostName: 'this machine', peersPending: true, rebuild: { level: 'required', reasons: ['made up: it needs a rebuild'] } };
      const running = list.filter((a) => a.state === 'RUNNING' && !a.busy && !a.pendingAction && a.hostId && !a.stuck?.length);
      const words = (a) => document.querySelector('.v2agent[data-v2id="' + a.id + '"]')?.getAttribute('aria-label') ?? '';
      const asked = () => window.__calls.filter((c) => /\/health$/.test(c.path)).length;
      const line = () => document.getElementById('v2Machine').textContent, toastText = () => $('toastBox').textContent;
      myAccount.hostOwner = true;
      try {
        ok('several run here, the Hatchabot agent too', running.length > 2 && running.some((a) => a.ops));
        await v2LoadMachine(true);
        window.__override['/v1/agents'] = list.map((a) => (running.includes(a) ? { ...a, ...down } : a));
        await refresh(false);
        const said = running.map(words);
        ok('every tile says so: ' + said.slice(0, 2).join(' | '), said.every((w) => w.includes("Docker on this machine isn't answering")));
        const alerts = running.flatMap((a) => agentAttention(v2Find(a.id)).map((x) => x.why));
        eq('one alert for the machine, not one for each agent', alerts.filter((w) => w.startsWith('Docker on this machine')).length, 1);
        ok('on the Hatchabot agent: ' + tipText('Hatchabot'), tipText('Hatchabot').includes('Start Docker there'));
        ok('and none that says to rebuild or retry: ' + alerts.join(' | '), !alerts.some((w) => /rebuild|retry/i.test(w)));
        const before = asked();
        await v2CheckAllAgents();
        eq('a health check asks none of them', asked(), before);
        ok('and says why: ' + toastText(), toastText().includes('can be reached'));
        // No Hatchabot agent to carry it: the machine line does.
        window.__override['/v1/agents'] = window.__override['/v1/agents'].filter((a) => !a.ops);
        await refresh(false);
        eq('on the machine line then, once', line().split("Docker on this machine isn't answering").length - 1, 1);
        // Docker started: all of it goes by itself.
        delete window.__override['/v1/agents'];
        await refresh(false);
        ok('gone by itself: ' + running.map(words)[0], !running.map(words).some((w) => w.includes('Docker')) && !v2MachineAlerts().some((x) => x.key.startsWith('docker-down')));
      } finally {
        myAccount.hostOwner = owner;
        delete window.__override['/v1/agents'];
        v2MachineInfo = was; await refresh(false); v2PaintMachine();
      }
    },
  });
