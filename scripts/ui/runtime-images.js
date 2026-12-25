  // Runtime and derived images (made-up data): Try and Promote, a pin, base packages, a derived build's log.
  Object.assign(T, {
    imageTrialWithQueuedBudgetResume: async () => {
      const agent = agents.find(a => a.name === 'Tax Filing');
      const tag = 'hatchabot-runtime:candidate';
      const message = 'If its budget allows the queued rebuild, the agent starts with this change. Otherwise the change applies at its next start.';
      try {
        patchReply(agent.id);
        scenarioReply('POST /v1/agents/' + agent.id + '/rebuild', { atNextStart: true, conditionalStart: true, rebuildMessage: message }, 202);
        window.__confirmAnswer = true;
        tryOnAgent(tag);
        tryPick(agent.id, true);
        await runTryOnAgents();
        const said = $('toastBox').textContent;
        ok('the trial names the conditional start: ' + said, said.includes(agent.name) && said.includes(message) && !said.includes('stays that way'));
        let peerMessage;
        await peerRebuilds({ confirm: async () => true, request: api, say: text => { peerMessage = text; } }, () => true,
          { needRebuild: [agent] }, 'Peer change saved.');
        ok('the peer result includes the queued resume', peerMessage?.includes(message) && !peerMessage.includes('stays that way'));

        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        document.querySelectorAll('.faCb').forEach(cb => { cb.checked = cb.dataset.id === agent.id; });
        $('faAction').value = 'image'; faRenderAction();
        const option = document.createElement('option');
        option.value = tag; $('faImage').replaceChildren(option);
        await faApply();
        await until(() => !$('faApplyBtn').disabled);
        ok('the bulk result includes the queued resume', $('faResults').textContent.includes(message));
      } finally {
        tryState = null; window.__answer = {};
        if (tryDlg.open) tryDlg.close();
        if (fleetActionsDlg.open) fleetActionsDlg.close();
      }
    },
    // HB-0350: Try on agents says Chat → Memory runs first; the rebuild asks for it.
    auditTrySavesChatFirst: async () => {
      patchReply('a1');
      rebuildReply('a1');
      try {
        window.__confirmAnswer = true; window.__confirms = [];
        tryState = { tag: 'hatchabot-runtime:candidate', picked: new Set(['a1']) };
        const mark = window.__calls.length;
        await runTryOnAgents();
        ok('the question promises it: ' + window.__confirms.at(-1), window.__confirms.at(-1).includes('Chat → Memory runs first'));
        const sent = window.__calls.slice(mark).filter((c) => c.method !== 'GET').map((c) => [c.method, c.path, c.body]);
        eq('pinned, then rebuilt with the checkpoint', sent, [['PATCH', '/v1/agents/a1', { image: 'hatchabot-runtime:candidate' }], ['POST', '/v1/agents/a1/rebuild', { checkpoint: true, stoppedWaits: true }]]);
      } finally { tryState = null; window.__confirms = []; if (tryDlg.open) tryDlg.close(); }
    },
    // HB-1256: with HATCHABOT_IMAGE pinned to a version tag, Promote would retag the pin; the server refuses it,
    // and the page says why when Promote is pressed, with no confirm and no request.
    promoteOffWhileImagePinned: async () => {
      const PIN = 'hatchabot-runtime:2026.9.8';
      const WHY = 'Promote is off while HATCHABOT_IMAGE pins the fleet default to ' + PIN + ': promoting would retag that pin, so every agent that runs it would move onto another image at its next rebuild. To promote, set HATCHABOT_IMAGE in .env to hatchabot-runtime:latest (which the agents with no pin then run) and restart Hatchabot first.';
      const had = window.__override['/v1/runtime/images'];
      window.__override['/v1/runtime/images'] = { default: PIN, promoteRefused: WHY, unpinned: [], defaultInfo: { openclawVersion: '2026.9.8' }, tags: [
        { tag: PIN, exists: true, isDefault: true, openclawVersion: '2026.9.8', pinned: [], classes: [] },
        { tag: 'hatchabot-runtime:2026.9.9', exists: true, relation: 'newer', openclawVersion: '2026.9.9', pinned: [], classes: [] } ] };
      try {
        await openAiDlg('images');
        // Its drawer's line is true under the pin too, where Promote is off (review).
        eq('the Runtime images drawer says to make it the default, not to promote it', document.querySelector('#advPart-runtime summary .sub')?.textContent, '— the OpenClaw your agents run: try a newer one on one agent, then make it the default');
        const promote = await until(() => [...document.querySelectorAll('#rtList button')].find((b) => b.textContent.includes('Promote')));
        eq('its tooltip says why', promote.title, WHY);
        const confirms = window.__confirms.length, posts = calls('POST', /\/v1\/runtime\/images\/promote$/).length;
        document.getElementById('rtErr').textContent = '';
        promote.click();
        await until(() => document.getElementById('rtErr').textContent);
        eq('pressed, it says why', document.getElementById('rtErr').textContent, WHY);
        eq('no confirm first', window.__confirms.length, confirms);
        await sleep(200);
        eq('and no promote is sent', calls('POST', /\/v1\/runtime\/images\/promote$/).length, posts);
        // Without the pin, Promote asks and sends as before.
        window.__override['/v1/runtime/images'] = { ...window.__override['/v1/runtime/images'], default: 'hatchabot-runtime:latest', promoteRefused: null,
          tags: [{ tag: 'hatchabot-runtime:latest', exists: true, isDefault: true, openclawVersion: '2026.9.8', pinned: [], classes: [] },
            { tag: 'hatchabot-runtime:2026.9.9', exists: true, relation: 'newer', openclawVersion: '2026.9.9', pinned: [], classes: [] }] };
        window.__answer = { 'POST /v1/runtime/images/promote': [{ status: 200, body: { promoted: 'hatchabot-runtime:2026.9.9', followers: [] } }] };
        await loadRuntimeImages();
        const again = await until(() => [...document.querySelectorAll('#rtList button')].find((b) => b.textContent.includes('Promote')));
        ok('its tooltip is the usual one: ' + again.title, again.title.includes('update its runners'));
        again.click();
        await until(() => calls('POST', /\/v1\/runtime\/images\/promote$/).length === posts + 1);
        eq('asked first', window.__confirms.length, confirms + 1);
      } finally {
        if (had === undefined) delete window.__override['/v1/runtime/images']; else window.__override['/v1/runtime/images'] = had;
        window.__answer = {};
        if (aiDlg.open) aiDlg.close();
      }
    },
    runnerDefaultsAfterPromotion: async () => {
      const saved = window.__override['/v1/runtime/images'];
      const base = { default: 'hatchabot-runtime:latest', tags: [], unpinned: [], hasRunners: true };
      window.__override['/v1/runtime/images'] = base;
      window.__routes ??= {};
      window.__routes['GET /v1/runtime/images?runnerDefaults=1'] = { status: 200, body: { ...base, runners: [
        { name: 'Garden', status: 'behind' }, { name: 'Studio', status: 'unconfirmed' }, { name: 'Desk', status: 'current' }] } };
      try {
        const mark = window.__calls.length;
        await loadRuntimeImages();
        eq('one inventory supplies the page and runner statuses', window.__calls.slice(mark).filter(c => c.path === '/v1/runtime/images').map(c => c.url), ['/v1/runtime/images?runnerDefaults=1']);
        ok('the page identifies both runners still to check', !$('rtBase').hidden && /Garden: behind/.test($('rtBase').textContent) && /Studio: unconfirmed/.test($('rtBase').textContent));
        ok('the updated machine needs no action', !$('rtBase').textContent.includes('Desk'));
      } finally {
        if (saved === undefined) delete window.__override['/v1/runtime/images']; else window.__override['/v1/runtime/images'] = saved;
        delete window.__routes['GET /v1/runtime/images?runnerDefaults=1'];
      }
    },
    rebuildWithoutBasePackages: async () => {
      scenarioReply('GET /v1/images/imported-tools/log', { status: 'READY', log: 'Built imported-tools.' });
      // HB-1562: an imported derived image's base packages can be let go of from its row; one without any has no such button.
      const wasConfirm = window.confirm;
      const asked = [];
      window.__override['/v1/images'] = { images: [
        { name: 'imported-tools', tag: 'hatchabot-runtime:derived-imported-tools', status: 'READY', dockerfile: 'RUN true', basePackages: ['jq', 'g++'], base: 'hatchabot-runtime:2026.9.8', builtAt: '2026-10-01T00:00:00Z', pinnedBy: 0 },
        { name: 'plain', tag: 'hatchabot-runtime:derived-plain', status: 'READY', dockerfile: 'RUN true', basePackages: [], base: 'hatchabot-runtime:2026.9.8', builtAt: '2026-10-01T00:00:00Z', pinnedBy: 0 } ] };
      try {
        await openAiDlg('derived');
        await until(() => document.querySelectorAll('#derivedList tbody tr:not(.rt-under)').length === 2);
        const buttons = () => [...document.querySelectorAll('#derivedList button')].filter((b) => /Without base packages/.test(b.textContent));
        eq('offered only on the image that has them', buttons().length, 1);
        window.confirm = (m) => { asked.push(m); return false; };
        window.__calls.length = 0;
        buttons()[0].click(); await sleep(30);
        ok('asked first, naming them: ' + asked[0], asked.length === 1 && /jq, g\+\+/.test(asked[0]) && /gone from it for good/.test(asked[0]));
        eq('declined: nothing is sent', window.__calls.filter((c) => c.method === 'POST').length, 0);
        window.confirm = () => true;
        window.__answer = { ...(window.__answer || {}), 'POST /v1/images/imported-tools/rebuild': [{ status: 202, body: { building: true, droppedBasePackages: ['jq', 'g++'] } }] };
        buttons()[0].click();
        const sent = await until(() => window.__calls.find((c) => c.method === 'POST' && c.path === '/v1/images/imported-tools/rebuild'));
        ok('confirmed: the rebuild is asked without them', sent?.body?.withoutBasePackages === true);
      } finally {
        window.confirm = wasConfirm;
        try { aiDlg.close(); } catch {}
        delete window.__answer?.['POST /v1/images/imported-tools/rebuild'];
        delete window.__override['/v1/images'];
      }
    },
    imagePinForAMember: async () => {
      // HB-1454: only the machine's owner pins an image; anyone else sees which one, nothing to press, and whom to ask.
      const owner = myAccount.hostOwner;
      try {
        openV2Agent('a1', 'advanced');
        myAccount.hostOwner = false;
        await populateImagePicker('');
        ok('a member: the picker is read only and Pin is gone', $('editImage').disabled && $('imageBtn').hidden);
        ok('told whom to ask, not where the owner looks', !$('imagePinAsk').hidden && $('imagePinHelp').hidden && /machine's owner/.test($('imagePinAsk').textContent) && !/host owner only/.test($('imagePinRow').textContent));
        myAccount.hostOwner = true;
        await populateImagePicker('');
        ok("the machine's owner: the picker, Pin and where the images are", !$('editImage').disabled && !$('imageBtn').hidden && !$('imagePinHelp').hidden && $('imagePinAsk').hidden);
      } finally { myAccount.hostOwner = owner; await populateImagePicker(''); }
    },
    derivedLogFailureWaitsLonger: async () => {
      // HB-0996: a build whose log will not read is read again after a wait that doubles, said once; the list is read
      // again only when the build ends. The poll's own waits are held here and let go by hand.
      // HB-1295: only pollDerivedBuild's own wait is held (the stack says who set a timer). Every timer of a multiple of
      // 1.5 s was: a runner's image-copy follower left polling every 3 s by an earlier check (the stub's empty answer,
      // now idle) was held in the same turn as the poll's wait, the count went 0 to 2, and the wait for 1 ran out (CI,
      // twice). A wait that runs out says what it saw.
      const name = 'made-up-tools';
      const img = { name, tag: 'hatchabot-runtime:derived-made-up-tools', status: 'BUILDING', base: 'hatchabot-runtime:latest', dockerfile: 'RUN apt-get install -y made-up-tool', pinnedBy: 0 };
      const realFetch = window.__reply, realTimeout = window.setTimeout, held = [];
      let reads = 0, answer = () => new Response(JSON.stringify({ error: 'The build log could not be read.' }), { status: 500 });
      const lists = () => calls('GET', /^\/v1\/images$/).length;
      window.__override['/v1/images'] = { images: [img] };
      window.__intercept(`GET /v1/images/${name}/log`, async (input, init = {}) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        if (path === '/v1/images/' + name + '/log') { reads++; return answer(); }
        return realFetch(input, init);
      });
      // Its wait between reads: the poll pollDerivedBuild starts (web/app/core.js) asks for each wait just before it sets
      // its timer, so the timer set next is that wait (HB-1624), not a toast it shows, nor anything else's timer.
      const realPoll = window.poll;
      let asked = false;
      window.poll = (fn, o) => realPoll(fn, /at pollDerivedBuild\b/.test(String(new Error().stack))
        ? { ...o, every: () => { asked = true; return typeof o.every === 'function' ? o.every() : o.every; } } : o);
      const theirs = () => { const was = asked; asked = false; return was; };
      window.setTimeout = (f, ms, ...rest) => theirs() ? (held.push({ f, ms }), 0) : realTimeout(f, ms, ...rest);
      const letGo = () => { const t = held.shift(); t.f(); return t.ms; };
      const seen = () => JSON.stringify({ reads, held: held.map((t) => t.ms), following: derivedBuilding.has(name) });
      const waited = async (n) => { try { await until(() => reads >= n && held.length > 0); } catch { throw new Error('read ' + n + ' and its wait not seen: ' + seen()); } };
      try {
        // The build is followed while its panel is open (HB-1220): opened with no build in the list, so none is followed yet.
        window.__override['/v1/images'] = { images: [] };
        await openAiDlg('derived');
        await until(() => lists() > 0 && $('derivedList').textContent.includes('None yet'));
        window.__override['/v1/images'] = { images: [img] };
        $('toastBox').textContent = '';
        ok('nothing follows this build yet', !derivedBuilding.has(name));
        const before = lists();
        pollDerivedBuild(name);
        await waited(1);
        eq('one read, then a wait of 3 s', [reads, held.map((t) => t.ms)], [1, [3000]]);
        eq('the list is not read again', lists(), before);
        ok('said: ' + $('toastBox').textContent, $('toastBox').textContent.includes('The build log could not be read.'));
        $('toastBox').textContent = '';
        letGo();
        await waited(2);
        eq('read again, then a wait of 6 s', [reads, held.map((t) => t.ms)], [2, [6000]]);
        ok('not said again', !$('toastBox').textContent.includes('could not be read'));
        eq('the list is still not read', lists(), before);
        // The log reads again, and the build is done: the list is shown once.
        answer = () => new Response(JSON.stringify({ status: 'READY', log: 'Built, for the test.' }), { status: 200 });
        window.__override['/v1/images'] = { images: [{ ...img, status: 'READY' }] };
        letGo();
        await until(() => lists() === before + 1);
        ok('built: ' + $('toastBox').textContent, $('toastBox').textContent.includes('Built made-up-tools'));
        eq('no wait left, and nothing followed any more', [held.length, derivedBuilding.has(name)], [0, false]);
      } finally {
        window.setTimeout = realTimeout; window.__reply = realFetch; window.poll = realPoll;
        for (const t of held.splice(0)) realTimeout(t.f, 0);
        delete window.__override['/v1/images'];
        if (aiDlg.open) aiDlg.close();
      }
    },
    derivedLogStopsWithItsPanel: async () => {
      // HB-1220: a derived build whose log will not read is followed only while the images panel is open; closed, its
      // next read is not made, and opening the panel follows it again. The poll's own waits are held, as above.
      const name = 'made-up-closed-tools';
      const img = { name, tag: 'hatchabot-runtime:derived-made-up-closed-tools', status: 'BUILDING', base: 'hatchabot-runtime:latest', dockerfile: 'RUN apt-get install -y made-up-tool', pinnedBy: 0 };
      const realFetch = window.__reply, realTimeout = window.setTimeout, held = [];
      let reads = 0;
      const lists = () => calls('GET', /^\/v1\/images$/).length;
      window.__intercept(`GET /v1/images/${name}/log`, async (input, init = {}) => {
        const path = String(typeof input === 'string' ? input : input.url).split('?')[0];
        if (path === '/v1/images/' + name + '/log') { reads++; return new Response(JSON.stringify({ error: 'The build log could not be read.' }), { status: 500 }); }
        return realFetch(input, init);
      });
      const realPoll = window.poll;
      let asked = false;
      window.poll = (fn, o) => realPoll(fn, /at pollDerivedBuild\b/.test(String(new Error().stack))
        ? { ...o, every: () => { asked = true; return typeof o.every === 'function' ? o.every() : o.every; } } : o);
      const theirs = () => { const was = asked; asked = false; return was; };
      window.setTimeout = (f, ms, ...rest) => theirs() ? (held.push({ f, ms }), 0) : realTimeout(f, ms, ...rest);
      const seen = () => JSON.stringify({ reads, held: held.map((t) => t.ms), following: derivedBuilding.has(name) });
      try {
        window.__override['/v1/images'] = { images: [] };
        await openAiDlg('derived');
        await until(() => lists() > 0 && $('derivedList').textContent.includes('None yet'));
        window.__override['/v1/images'] = { images: [img] };
        pollDerivedBuild(name);
        try { await until(() => reads === 1 && held.length === 1); } catch { throw new Error('the first read and its wait not seen: ' + seen()); }
        // The panel closes while it waits: the wait ends, and no read follows.
        aiDlg.close();
        held.shift().f();
        await until(() => !derivedBuilding.has(name));
        await sleep(100);
        eq('closed: not read again, and nothing waits', [reads, held.length], [1, 0]);
        // Opened again, the list shows it building and follows it.
        const mark = lists();
        await openAiDlg('derived');
        await until(() => lists() > mark && reads === 2);
        ok('opened: followed again: ' + seen(), derivedBuilding.has(name));
      } finally {
        window.setTimeout = realTimeout; window.__reply = realFetch; window.poll = realPoll;
        if (aiDlg.open) aiDlg.close();
        for (const t of held.splice(0)) realTimeout(t.f, 0);
        delete window.__override['/v1/images'];
        await until(() => !derivedBuilding.has(name)).catch(() => {});
      }
    },
    derivedLogWaitsForItsDrawer: async () => {
      // HB-1525: a build is followed only with the Derived images drawer unfolded; the Runtime images drawer alone, with
      // the Derived one folded, reads no log of it. Unfolded, it is followed.
      const name = 'made-up-folded-tools';
      const img = { name, tag: 'hatchabot-runtime:derived-made-up-folded-tools', status: 'BUILDING', base: 'hatchabot-runtime:latest', dockerfile: 'RUN apt-get install -y made-up-tool', pinnedBy: 0 };
      const logPath = '/v1/images/' + name + '/log';
      const reads = () => calls('GET', new RegExp('^' + logPath + '$')).length;
      const lists = () => calls('GET', /^\/v1\/images$/).length;
      const foldAll = async () => { for (const d of document.querySelectorAll('#paneAdvanced > details')) d.open = false; await sleep(60); try { localStorage.removeItem('hb-settings-adv'); } catch {} };
      try {
        await foldAll();
        window.__override['/v1/images'] = { images: [img] };
        window.__override[logPath] = { status: 'BUILDING', log: 'Step 1/3, for the test.' };
        const mark = lists(), r0 = reads();
        await openAiDlg('runtime');
        await until(() => document.getElementById('advPart-runtime').open && lists() > mark && $('derivedList').textContent.includes(name));
        await sleep(200);
        eq('the Derived drawer folded, its build is not followed', [document.getElementById('advPart-derived').open, reads() - r0, derivedBuilding.has(name)], [false, 0, false]);
        // Unfolded, it is.
        document.querySelector('#advPart-derived summary').click();
        await until(() => reads() > r0 && derivedBuilding.has(name));
        ok('unfolded: followed', document.getElementById('advPart-derived').open);
      } finally {
        if (aiDlg.open) aiDlg.close();
        delete window.__override['/v1/images']; delete window.__override[logPath];
        await until(() => !derivedBuilding.has(name)).catch(() => {});
        await foldAll();
      }
    },
    derivedRowRebuildUnfoldsItsDrawer: async () => {
      scenarioReply('POST /v1/images/made-up-row-tools/rebuild', { building: true }, 202);
      // HB-1525: ↻ on a derived row of the Runtime images list, the Derived drawer folded, unfolds it, so its build is
      // followed and its "✓ Built" comes.
      const name = 'made-up-row-tools';
      const tag = 'hatchabot-runtime:derived-made-up-row-tools';
      const img = { name, tag, status: 'READY', base: 'hatchabot-runtime:latest', dockerfile: 'RUN apt-get install -y made-up-tool', pinnedBy: 0 };
      const logPath = '/v1/images/' + name + '/log';
      const foldAll = async () => { for (const d of document.querySelectorAll('#paneAdvanced > details')) d.open = false; await sleep(60); try { localStorage.removeItem('hb-settings-adv'); } catch {} };
      try {
        await foldAll();
        window.__override['/v1/runtime/images'] = { unpinned: [], defaultInfo: { openclawVersion: '2026.9.8', resolvesTo: ['hatchabot-runtime:2026.9.8'] }, tags: [
          { tag: 'hatchabot-runtime:latest', exists: true, isDefault: true, openclawVersion: '2026.9.8', pinned: [], classes: [], blockers: [] },
          { tag, exists: true, openclawVersion: '2026.9.8', derived: { name, status: 'READY', base: 'hatchabot-runtime:latest' }, pinned: [], classes: [], blockers: [] } ] };
        window.__override['/v1/images'] = { images: [img] };
        await openAiDlg('runtime');
        const again = await until(() => [...document.querySelectorAll('#rtList button')].find((b) => b.title === 'Build it again from its Dockerfile lines' && b.dataset.onClickArgs === JSON.stringify([name])));
        ok('the Derived drawer starts folded', !document.getElementById('advPart-derived').open);
        // The rebuild follows its build itself (rebuildDerivedImage): the list may say READY throughout, so nothing
        // follows it again once its log says it is built.
        window.__override[logPath] = { status: 'READY', log: 'Built, for the test.' };
        $('toastBox').textContent = '';
        again.click();
        await until(() => calls('POST', new RegExp('^/v1/images/' + name + '/rebuild$')).length === 1);
        ok('the Derived drawer is unfolded', document.getElementById('advPart-derived').open);
        await until(() => $('toastBox').textContent.includes('Built ' + name), 8000).catch(() => {});
        ok('its build is followed to the end: ' + $('toastBox').textContent, $('toastBox').textContent.includes('✓ Built ' + name));
      } finally {
        if (aiDlg.open) aiDlg.close();
        delete window.__override['/v1/runtime/images']; delete window.__override['/v1/images']; delete window.__override[logPath];
        await until(() => !derivedBuilding.has(name)).catch(() => {});
        await foldAll();
      }
    },
    importImageDecisionNamesItsMachine: async () => {
      // HB-1572: an import whose pinned image a runner would build asks to build it there, by the name the server gives
      // (`where`), and says so as it builds; an older server names none, and is asked "here" as before.
      const key = 'POST /v1/agents/import';
      const decision = { code: 'image_decision', image: 'hatchabot-runtime:derived-made-up-media', mayBuild: true, has: 'none',
        error: 'This agent is pinned to the image hatchabot-runtime:derived-made-up-media, which Shed does not have.',
        recipe: { base: 'hatchabot-runtime:2026.9.8', packages: [], lines: 'RUN apt-get install -y made-up-tool' } };
      const posts = () => calls('POST', /^\/v1\/agents\/import/).length;
      try {
        for (const [where, at] of [['Shed', 'on Shed'], ['this machine', 'on this machine'], [undefined, 'here']]) {
          scenarioReply(key, where ? { ...decision, where } : decision, 409);
          window.__confirms = []; window.__confirmAnswer = false;
          const mark = posts();
          await importAgentFile(new File(['fixture'], 'fixture.hatchabot'));
          const asked = window.__confirms[0] || '';
          ok(`${where ?? 'an older server'}: asked to build it ${at}: ${asked.slice(-90)}`, asked.endsWith(`\n\nBuild this image ${at}? These lines run as root while it builds (a few minutes).`));
          eq('declined twice: one upload, then nothing', [window.__confirms.length, posts() - mark], [2, 1]);
        }
        // Agreed, onto a runner: the toast names it while it builds.
        scenarioReply(key, { ...decision, where: 'Shed' }, 409);
        window.__confirms = []; window.__confirmAnswer = true; $('toastBox').textContent = '';
        const said = [];
        const wasToast = window.toast;
        window.toast = (m, ...rest) => { said.push(String(m)); return wasToast(m, ...rest); };
        try { await importAgentFile(new File(['fixture'], 'fixture.hatchabot')); } finally { window.toast = wasToast; }
        ok('told it builds on Shed: ' + said[0], said[0] === 'Building hatchabot-runtime:derived-made-up-media on Shed… this takes a few minutes');
      } finally {
        delete window.__routes[key];
        window.__confirms = []; window.__confirmAnswer = true;
      }
    },
    derivedListNamesItsMachine: async () => {
      // HB-1572: Derived images says where each one's own build is when that is not this machine, that a Rebuild here
      // of it makes it this machine's only if it succeeds, how its last Rebuild here ended when it did not finish, and
      // what a Delete leaves on the runner.
      const row = (name, extra) => ({ name, tag: 'hatchabot-runtime:derived-' + name, status: 'READY', dockerfile: 'RUN apt-get install -y made-up-tool', basePackages: [], base: 'hatchabot-runtime:2026.9.8', builtAt: '2026-10-01T00:00:00Z', pinnedBy: 0, ...extra });
      window.__override['/v1/images'] = { images: [
        row('made-up-mine', { machine: { here: true } }),
        row('made-up-shed', { machine: { name: 'Shed' } }),
        row('made-up-gone', { machine: { removed: true } }),
        row('made-up-older', { machine: { unknown: true, onThisMachine: true } }),
        row('made-up-away', { machine: { unknown: true, onThisMachine: false } }),
        row('made-up-cut', { machine: { unknown: true, onThisMachine: true }, error: 'interrupted by a restart — press Rebuild' }),
        row('made-up-again', { machine: { name: 'Shed' }, status: 'BUILDING', rebuildingHere: true }) ] };
      // The one building is followed while the panel is open: its log says it still builds.
      window.__override['/v1/images/made-up-again/log'] = { status: 'BUILDING', log: 'Step 1/3, for the test.' };
      const cell = (name) => [...document.querySelectorAll('#derivedList tbody tr:not(.rt-under)')].find((tr) => tr.textContent.includes(name));
      const under = (name) => cell(name)?.nextElementSibling?.textContent ?? '';
      const button = (name, fn) => [...cell(name).querySelectorAll('button')].find((b) => b.dataset.onClick === fn);
      const said = [];
      const wasToast = window.toast;
      try {
        await openAiDlg('derived');
        await until(() => document.querySelectorAll('#derivedList tbody tr:not(.rt-under)').length === 7);
        eq('where each one was built', ['made-up-mine', 'made-up-shed', 'made-up-gone', 'made-up-older', 'made-up-away', 'made-up-again'].map((n) => {
          const t = cell(n).children[1].textContent;
          return /built on Shed/.test(t) ? 'Shed' : /since removed/.test(t) ? 'removed' : /not on this machine/.test(t) ? 'away' : /building on this machine/.test(t) ? 'building here' : 'here';
        }), ['here', 'Shed', 'removed', 'here', 'away', 'building here']);
        ok('a READY one whose last Rebuild here was cut off says so: ' + under('made-up-cut'),
          under('made-up-cut').includes('✗ Its last Rebuild here did not finish: interrupted by a restart — press Rebuild. Nothing changed: the image is as it was.'));
        ok('one with no error says nothing of it', !under('made-up-shed').includes('did not finish'));
        eq('↻ Rebuild says when it builds one of elsewhere here', ['made-up-mine', 'made-up-shed', 'made-up-gone', 'made-up-older', 'made-up-away'].map((n) => button(n, 'rebuildDerivedImage').title.startsWith('Build it on this machine')),
          [false, true, true, false, true]);
        // 🗑 on one built on a runner since removed, or not on this machine: asked in words true of it, never "This removes it from docker".
        window.__confirms = []; window.__confirmAnswer = false;
        button('made-up-gone', 'deleteDerivedImage').click();
        await until(() => window.__confirms.length === 1);
        button('made-up-away', 'deleteDerivedImage').click();
        await until(() => window.__confirms.length === 2);
        ok('asked of each as it is: ' + JSON.stringify(window.__confirms), /built on a runner since removed: any image of it there stays/.test(window.__confirms[0])
          && /It is not on this machine, and any image of it on a runner stays/.test(window.__confirms[1]) && !window.__confirms.some((q) => /removes it from docker/.test(q)));
        eq('declined: nothing deleted', calls('DELETE', /^\/v1\/images\//).length, 0);
        // ↻ on the runner's: built here, said so.
        window.toast = (m, ...rest) => { said.push(String(m)); return wasToast(m, ...rest); };
        scenarioReply('POST /v1/images/made-up-shed/rebuild', { building: true, rebuildingHere: true }, 202);
        window.__override['/v1/images/made-up-shed/log'] = { status: 'READY', log: 'Built, for the test.' };
        button('made-up-shed', 'rebuildDerivedImage').click();
        await until(() => said.some((m) => m.startsWith('Rebuilding made-up-shed')));
        ok('its toast: ' + said.find((m) => m.startsWith('Rebuilding')), said.includes("Rebuilding made-up-shed on this machine: it becomes this machine's only if the build succeeds…"));
        // 🗑 on the runner's: asked naming the runner, and told what the server says stays there.
        const note = 'Its image stays on Shed: docker rmi hatchabot-runtime:derived-made-up-shed there frees the space, once no container there uses it.';
        scenarioReply('DELETE /v1/images/made-up-shed', { deleted: true, note });
        window.__confirms = []; window.__confirmAnswer = true;
        await until(() => cell('made-up-shed') && !button('made-up-shed', 'deleteDerivedImage').disabled);
        button('made-up-shed', 'deleteDerivedImage').click();
        await until(() => said.some((m) => m.startsWith('Removed')));
        ok('asked naming the runner: ' + window.__confirms[0], /Its image on Shed stays\./.test(window.__confirms[0] || ''));
        ok('told what stays and how to free it: ' + said.find((m) => m.startsWith('Removed')), said.includes(`Removed "made-up-shed". ${note}`));
      } finally {
        window.toast = wasToast;
        if (aiDlg.open) aiDlg.close();
        delete window.__override['/v1/images']; delete window.__override['/v1/images/made-up-shed/log']; delete window.__override['/v1/images/made-up-again/log'];
        delete window.__routes['POST /v1/images/made-up-shed/rebuild']; delete window.__routes['DELETE /v1/images/made-up-shed'];
        await until(() => !derivedBuilding.size).catch(() => {});
        window.__confirms = [];
      }
    },
    derivedLogSaysARebuildDidNotFinish: async () => {
      // HB-1572: a followed Rebuild here of a record built elsewhere whose log answers READY with an error (a restart cut
      // it off) is told it changed nothing, never "✓ Built".
      const name = 'made-up-cut-tools';
      const img = { name, tag: 'hatchabot-runtime:derived-' + name, status: 'BUILDING', base: 'hatchabot-runtime:latest', dockerfile: 'RUN apt-get install -y made-up-tool', pinnedBy: 0, machine: { name: 'Shed' }, rebuildingHere: true };
      const logPath = '/v1/images/' + name + '/log';
      const said = [];
      const wasToast = window.toast;
      try {
        window.__override['/v1/images'] = { images: [img] };
        window.__override[logPath] = { status: 'READY', error: 'interrupted by a restart — press Rebuild', log: 'Step 1/3, for the test.' };
        window.toast = (m, ...rest) => { said.push(String(m)); return wasToast(m, ...rest); };
        await openAiDlg('derived');
        await until(() => said.some((m) => m.includes(name)), 8000).catch(() => {});
        // The list, read again as the build ends, says it as it is now: nothing follows it after.
        window.__override['/v1/images'] = { images: [{ ...img, status: 'READY', error: 'interrupted by a restart — press Rebuild', rebuildingHere: undefined }] };
        const told = said.filter((m) => m.includes(name));
        ok('told it did not finish, never built: ' + JSON.stringify(told), told.length > 0
          && told.every((m) => m === `✗ ${name}'s Rebuild here did not finish — see the log. Nothing changed: the image is as it was.`));
      } finally {
        window.toast = wasToast;
        if (aiDlg.open) aiDlg.close();
        delete window.__override['/v1/images']; delete window.__override[logPath];
        await until(() => !derivedBuilding.has(name)).catch(() => {});
      }
    },
    runtimeListCopyOfARunnersImage: async () => {
      // HB-1572: this machine's image of a runner's derived image is a copy: the Runtime images list says whose build it
      // is, not a status or base that are the runner's build's; ↻ builds it here; it is deleted as a tag, its record kept.
      const name = 'made-up-copy';
      const tag = 'hatchabot-runtime:derived-' + name;
      try {
        window.__override['/v1/runtime/images'] = { unpinned: [], defaultInfo: { openclawVersion: '2026.9.8', resolvesTo: ['hatchabot-runtime:2026.9.8'] }, tags: [
          { tag: 'hatchabot-runtime:latest', exists: true, isDefault: true, openclawVersion: '2026.9.8', pinned: [], classes: [], blockers: [] },
          // As the server sends it: the record's status and base kept for an older page, copyOf read first.
          { tag, exists: true, openclawVersion: '2026.9.8', derived: { name, status: 'READY', base: 'hatchabot-runtime:2026.9.8', copyOf: 'Shed', summary: 'RUN apt-get install -y made-up-tool' }, pinned: [], classes: [], blockers: [] } ] };
        await openAiDlg('runtime');
        const tr = await until(() => [...document.querySelectorAll('#rtList tr')].find((r) => r.textContent.includes(imageTagOf(tag)) && r.querySelector('button')));
        ok('a copy, whose own build is on Shed: ' + tr.children[1]?.textContent, /derived · a copy/.test(tr.textContent) && /its own build is on Shed/.test(tr.textContent) && !/undefined|FROM|ready/.test(tr.children[1]?.textContent ?? ''));
        const fns = [...tr.querySelectorAll('button')].map((b) => [b.dataset.onClick, b.dataset.onClickArgs ?? '', b.title]);
        ok('↻ builds it here: ' + JSON.stringify(fns), fns.some(([f, a, t]) => f === 'rebuildDerivedImageAndList' && a === JSON.stringify([name]) && t.startsWith('Build it on this machine')));
        ok('deleted as a tag, never as its record', fns.some(([f, a]) => f === 'deleteImageTag' && JSON.parse(a)[0] === tag) && !fns.some(([f]) => f === 'deleteDerivedImageAndList'));
      } finally {
        if (aiDlg.open) aiDlg.close();
        delete window.__override['/v1/runtime/images'];
      }
    },
    derivedRowLogUnfoldsItsDrawer: async () => {
      // HB-1525 review: Log on a derived row of the Runtime images list writes into the Derived drawer's output, so
      // with that drawer folded nothing showed: it is unfolded, and the log is in sight.
      const name = 'made-up-row-log';
      const tag = 'hatchabot-runtime:derived-made-up-row-log';
      const img = { name, tag, status: 'READY', base: 'hatchabot-runtime:latest', dockerfile: 'RUN apt-get install -y made-up-tool', pinnedBy: 0 };
      const logPath = '/v1/images/' + name + '/log';
      const foldAll = async () => { for (const d of document.querySelectorAll('#paneAdvanced > details')) d.open = false; await sleep(60); try { localStorage.removeItem('hb-settings-adv'); } catch {} };
      try {
        await foldAll();
        window.__override['/v1/runtime/images'] = { unpinned: [], defaultInfo: { openclawVersion: '2026.9.8', resolvesTo: ['hatchabot-runtime:2026.9.8'] }, tags: [
          { tag: 'hatchabot-runtime:latest', exists: true, isDefault: true, openclawVersion: '2026.9.8', pinned: [], classes: [], blockers: [] },
          { tag, exists: true, openclawVersion: '2026.9.8', derived: { name, status: 'READY', base: 'hatchabot-runtime:latest' }, pinned: [], classes: [], blockers: [] } ] };
        window.__override['/v1/images'] = { images: [img] };
        window.__override[logPath] = { status: 'READY', log: 'Step 1/3, for the test.' };
        await openAiDlg('runtime');
        const log = await until(() => [...document.querySelectorAll('#rtList button')].find((b) => b.textContent === 'Log' && b.dataset.onClickArgs === JSON.stringify([name])));
        ok('the Derived drawer starts folded', !document.getElementById('advPart-derived').open);
        // Scrolled into view, as a drawer unfolded from elsewhere is (settingsAdvUnfold): each call written down.
        const pre = $('derivedBuildOut');
        const scrolled = [];
        pre.scrollIntoView = function (o) { scrolled.push(o); return HTMLElement.prototype.scrollIntoView.call(this, o); };
        log.click();
        await until(() => calls('GET', new RegExp('^/v1/images/' + name + '/log$')).length >= 1);
        await until(() => !$('derivedBuildOut').hidden && $('derivedBuildOut').textContent.includes('Step 1/3'), 4000).catch(() => {});
        ok('the Derived drawer is unfolded', document.getElementById('advPart-derived').open);
        ok('its log is shown: ' + $('derivedBuildOut').textContent, !$('derivedBuildOut').hidden && $('derivedBuildOut').textContent.includes('Step 1/3, for the test.'));
        ok('and in sight', $('derivedBuildOut').getClientRects().length > 0);
        await until(() => scrolled.length > 0, 2000).catch(() => {});
        ok('and scrolled into view: ' + JSON.stringify(scrolled), scrolled.length === 1 && scrolled[0]?.block === 'nearest');
      } finally {
        if (aiDlg.open) aiDlg.close();
        delete window.__override['/v1/runtime/images']; delete window.__override['/v1/images']; delete window.__override[logPath];
        delete $('derivedBuildOut').scrollIntoView;
        $('derivedBuildOut').hidden = true; $('derivedBuildOut').textContent = '';
        await foldAll();
      }
    },
  });
