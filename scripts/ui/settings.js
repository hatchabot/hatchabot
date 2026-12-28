  // ⚙ Settings (made-up data): Backups, automatic rebuilds, the operator profile, the voice key, the bot inventory,
  // and what a member who does not own the machine is shown.
  Object.assign(T, {
    backupsForMember: async () => {
      // Someone who is not the machine's owner: no Back up now, drills or sets (each answers 403), the table and a line instead.
      window.__override['/v1/backups/readiness'] = { newestSet: '2026-10-18', newestFresh: true, staleDays: 2, canRestore: false,
        drill: { every: 'weekly', hours: { from: 5, to: 7 } },
        agents: [{ agentId: 'a1', name: 'Homework Helper', hostId: 'h1', status: 'ready', line: 'Recoverable from 2026-10-18',
          latestUsable: { date: '2026-10-18', ageDays: 1, sizeBytes: 2048, complete: true }, leftOut: { count: 0, of: 3, asleep: 0, failed: 0, missing: 0, other: 0 } }] };
      const owner = myAccount.hostOwner; myAccount.hostOwner = false;
      const before = calls('GET', /^\/v1\/backups$/).length;
      try {
        await openAiDlg('backups');
        await until(() => document.getElementById('bkReadyTable'));
        ok('the line saying who runs them', !$('bkOwnerOnly').hidden && $('bkOwnerOnly').textContent.includes("machine's owner"));
        for (const id of ['bkRunRow', 'bkDrillRow', 'bkDrill', 'bkSetsHead', 'bkList']) ok(id + ' is hidden', $(id).hidden);
        eq('the sets are not asked for', calls('GET', /^\/v1\/backups$/).length, before);
        aiDlg.close();
        // The owner sees them again.
        myAccount.hostOwner = true;
        await openAiDlg('backups');
        ok('back for the owner', !$('bkRunRow').hidden && !$('bkDrillRow').hidden && !$('bkList').hidden && $('bkOwnerOnly').hidden);
      } finally {
        myAccount.hostOwner = owner; clearTimeout(bkDrillTimer); bkDrillTimer = null; aiDlg.close();
        delete window.__override['/v1/backups/readiness']; v2Readiness = null; v2ReadinessAt = 0;
      }
    },
    backupsOwnerWhenAccountUnread: async () => {
      // The account not read yet (or its read failed): asked again, and the owner keeps Back up now and the sets (regression audit, 2026-10-22).
      window.__override['/v1/backups/readiness'] = { newestSet: '2026-10-18', newestFresh: true, staleDays: 2, canRestore: true, drill: { every: 'off' }, agents: [] };
      const saved = myAccount;
      try {
        myAccount = {};
        window.__answer = { 'GET /v1/account': [{ body: { ...saved, hostOwner: true } }] };
        await openAiDlg('backups');
        ok('asked for the account again', calls('GET', /^\/v1\/account$/).length >= 1);
        ok('the owner sees Back up now and the sets', !$('bkRunRow').hidden && !$('bkList').hidden && $('bkOwnerOnly').hidden);
        aiDlg.close();
        // The read fails again: the owner's view, which the server guards.
        myAccount = {};
        window.__answer = { 'GET /v1/account': [{ status: 500, body: { error: 'boom' } }, { status: 500, body: { error: 'boom' } }] };
        await openAiDlg('backups');
        ok('still the owner view when it cannot be read', !$('bkRunRow').hidden && $('bkOwnerOnly').hidden);
      } finally {
        myAccount = saved; window.__answer = {}; clearTimeout(bkDrillTimer); bkDrillTimer = null; aiDlg.close();
        delete window.__override['/v1/backups/readiness']; v2Readiness = null; v2ReadinessAt = 0;
      }
    },
    rebuildEveryNDays: async () => {
      // HB-1611: Settings → Hosts → Automatic rebuilds says how old an agent's container gets before it is rebuilt, and sets it.
      const sel = $('rbMaxAge'), note = $('rbMaxAgeNote');
      try {
        renderRebuildMaxAge({ policy: 'required-only', quietHours: '3-5', maxAgeDays: 30 });
        eq('the usual choices, and Never', [...sel.options].map((o) => o.value), ['7', '14', '30', '60', '90', '0']);
        ok('30 days chosen, and said: ' + note.textContent, sel.value === '30' && /30 days back is rebuilt in the quiet hours \(3-5h\)/.test(note.textContent) && !sel.closest('.pair').hidden);
        renderRebuildMaxAge({ policy: 'required-only', quietHours: '3-5', quietZone: 'America/Toronto', maxAgeDays: 30 });
        ok('whose clocks the quiet hours are by (HB-2223): ' + note.textContent, note.textContent.includes('in the quiet hours (3-5h, America/Toronto time), once it is idle'));
        renderRebuildMaxAge({ policy: 'auto', quietHours: '3-5', maxAgeDays: 45 });
        ok('a value from .env that is none of them is offered too', sel.value === '45' && [...sel.options].some((o) => o.value === '45'));
        renderRebuildMaxAge({ policy: 'manual', quietHours: '3-5', maxAgeDays: 30 });
        ok('under "Only when I press Rebuild" it says it does not apply: ' + note.textContent, /nothing happens on its own/.test(note.textContent));
        renderRebuildMaxAge({ policy: 'auto', quietHours: '3-5', maxAgeDays: 0 });
        ok('Never is said', sel.value === '0' && /No agent is rebuilt for its age alone/.test(note.textContent));
        renderRebuildMaxAge({ policy: 'auto', quietHours: '3-5' });
        ok('a server from before the limit shows no such row', sel.closest('.pair').hidden);
        window.__answer = { ...(window.__answer || {}), 'PUT /v1/rebuild-policy': [{ status: 200, body: { policy: 'required-only', maxAgeDays: 60 } }] };
        window.__calls.length = 0;
        await setRebuildMaxAge('60');
        const sent = window.__calls.find((c) => c.method === 'PUT' && c.path === '/v1/rebuild-policy');
        eq('choosing sends the days alone', sent?.body, { maxAgeDays: 60 });
      } finally { delete window.__answer?.['PUT /v1/rebuild-policy']; }
    },
    mediaKeySavedIsNotVoiceReadiness: async () => {
      window.__answer['PUT /v1/media-key'] = [{ body: { set: true } }];
      window.__answer['DELETE /v1/media-key'] = [{ body: { set: false } }];
      // A stored fleet credential proves neither successful transcription nor application to a running agent.
      const account = myAccount, keys = fleetKeys, guide = setupOpen, confirmed = window.__confirmAnswer;
      const overrides = ['/v1/account', '/v1/media-key', '/v1/runtime/capabilities'];
      const before = Object.fromEntries(overrides.filter(k => k in window.__override).map(k => [k, window.__override[k]]));
      const status = () => $('mediaKeyStatus').textContent;
      const voiceRow = () => [...$('runtimeCaps').querySelectorAll('tr')].find(r => r.querySelector('b')?.textContent === 'Telegram voice notes');
      try {
        window.__override['/v1/account'] = { ...account, hostOwner: true };
        window.__override['/v1/media-key'] = { set: false };
        window.__override['/v1/runtime/capabilities'] = { tools: { openclaw: '2026.9.8' }, missing: [] };
        await openAiDlg('conn');
        await loadMediaKey();
        const help = $('mediaKeyDrawer').textContent;
        ok('the drawer names Telegram and separates Browser Talk', help.includes('Telegram voice notes') && help.includes('Browser Talk') && help.includes('separate voice settings'));
        ok('the same shared key has a conditional image-generation setup path', help.includes('Photos and paintings:') && help.includes('compatible Google image-generation model') && help.includes('when the provider grants access') && help.includes('Skills → Check availability'));
        ok('the installed skill is named, selected and rebuilt before checking', help.includes('Image generation') && help.includes('save the selection and Rebuild'));
        ok('images are not claimed tested or free', help.includes('generation may incur charges') && help.includes('without generating an image or testing provider access and quota'));
        ok('code-created artwork needs no image key', help.includes('Diagrams, charts and SVG artwork written as code need no image-provider key'));
        ok('saving is not a test or an immediate apply', help.includes('Saving does not test the key or change running agents'));
        ok('no price promise', !/free tier|free for|plenty for/i.test(help));
        ok('an absent shared key does not rule out other keys', status().includes('No shared Gemini key saved') && status().includes('own key') && status().includes('previous shared key'));
        ok('Remove is hidden without a saved key', $('mediaKeyDelBtn').style.display === 'none');

        // Save through the real form, with the server reporting only that it stored the key.
        const applies = () => calls('POST', /\/(?:rebuild|voice|voice-test|media-key)(?:\/.*)?$/).length;
        const posts = applies(), puts = calls('PUT', /\/v1\/media-key$/).length;
        window.__override['/v1/media-key'] = { set: true };
        $('mediaKey').value = '  made-up-media-key  ';
        $('mediaKeySaveBtn').click();
        const put = await until(() => calls('PUT', /\/v1\/media-key$/)[puts]);
        eq('only the trimmed key is saved', put.body, { key: 'made-up-media-key' });
        await until(() => status().includes('Shared Gemini key saved'));
        eq('the secret leaves the form after save', $('mediaKey').value, '');
        ok('saved status says untested, rebuild and source precedence', status().includes('not tested') && status().includes('next Rebuild') && status().includes('own key takes precedence'));
        ok('stored is not styled as working', $('mediaKeyStatus').style.color !== 'var(--ok)');
        ok('the result keeps the same distinctions', $('toastBox').textContent.includes('saved, not tested') && $('toastBox').textContent.includes('Rebuild existing agents') && $('toastBox').textContent.includes('Browser Talk'));
        eq('saving does not start a rebuild or test', applies(), posts);
        ok('saved key keeps its Show and Remove controls', !!$('fleetkey-media') && $('mediaKeyDelBtn').style.display !== 'none');

        fleetKeys = { ...keys, media: true }; setupOpen = true; renderSetup();
        ok('the rendered setup step claims only a saved key', $('setup').textContent.includes('Shared Gemini key saved (not tested)'));
        await loadRuntimeCaps();
        ok('runtime capability is not a successful voice check', voiceRow()?.textContent.includes('saved, not tested') && voiceRow().textContent.includes('Rebuild') && voiceRow().textContent.includes('own key'));
        ok('runtime voice is not green', voiceRow().querySelector('span').style.color !== 'var(--ok)');

        // Removal changes the stored default; existing containers and source-specific keys can remain.
        const deletes = calls('DELETE', /\/v1\/media-key$/).length;
        window.__confirmAnswer = true;
        window.__override['/v1/media-key'] = { set: false };
        $('mediaKeyDelBtn').click();
        await until(() => calls('DELETE', /\/v1\/media-key$/).length > deletes && status().includes('No shared Gemini key saved'));
        const removal = window.__confirms.at(-1);
        ok('removal explains when it applies and leaves own keys alone', removal.includes('keep it until their next Rebuild') && removal.includes("own key is unchanged"));
        fleetKeys = { ...keys, media: false }; renderSetup();
        ok('setup explains other keys and separate Browser Talk', $('setup').textContent.includes('A Gemini AI source can supply its own key') && $('setup').textContent.includes('Browser Talk is configured separately'));
        await loadRuntimeCaps();
        ok('runtime absence does not claim that voice is unavailable', voiceRow()?.textContent.includes('No shared Gemini key saved') && voiceRow().textContent.includes('previous key'));

        window.__answer = { 'GET /v1/media-key': [{ status: 503, body: { error: 'made-up unavailable status' } }] };
        await loadMediaKey();
        ok('a failed status read is unknown', status().includes('Could not check whether'));
        window.__answer = { 'GET /v1/media-key': [{ status: 503, body: { error: 'made-up unavailable status' } }] };
        await loadRuntimeCaps();
        ok('runtime keeps an unavailable read distinct from no key', voiceRow()?.textContent.includes('status unavailable') && !voiceRow().textContent.includes('No shared Gemini key'));
        fleetKeys = { ...keys, media: null }; renderSetup();
        ok('setup also preserves unknown', $('setup').textContent.includes('Shared Gemini key status unavailable'));
      } finally {
        window.__answer = {}; window.__confirmAnswer = confirmed;
        for (const k of overrides) { if (k in before) window.__override[k] = before[k]; else delete window.__override[k]; }
        $('mediaKey').value = '';
        myAccount = account; fleetKeys = keys; setupOpen = guide;
        if (aiDlg.open) aiDlg.close();
        paintMachineOwnerOnly(); renderSetup();
      }
    },
    botInventoryMissingToken: async () => {
      // HB-1384: a bot whose token this server no longer has was "Telegram rejects this token", though Telegram was never asked.
      window.__override['/v1/bot-inventory'] = { bots: [
        { username: 'spare_helper_bot', where: 'pool-free', tokenMissing: true },
        { username: 'homework_helper_bot', where: 'agent', agentName: 'Homework Helper', agentState: 'RUNNING', tokenMissing: true },
        { username: 'old_spare_bot', where: 'pool-free', alive: false },
        { username: 'recipe_box_bot', where: 'agent', agentName: 'Recipe Box', agentState: 'RUNNING', alive: true, displayName: 'Recipe Box' },
        // Its token there, but not read just now (HB-1384 review): no Remove, which would scrub it.
        { username: 'garden_log_bot', where: 'pool-free', tokenUnreadable: true },
      ] };
      try {
        await loadBotInventory();
        const row = (u) => [...$('botInvList').querySelectorAll('.pair')].find((r) => r.textContent.includes('@' + u));
        const buttons = (u) => [...row(u).querySelectorAll('button')].map((b) => b.textContent.trim());
        for (const u of ['spare_helper_bot', 'homework_helper_bot']) {
          ok(u + ' says its token is gone from here, not that Telegram rejects it: ' + row(u).textContent.trim().slice(0, 200),
            row(u).textContent.includes('no longer has this') && !row(u).textContent.includes('Telegram rejects') && row(u).textContent.includes('@BotFather'));
          ok(u + ' has nothing to show', !buttons(u).some((t) => t.includes('Show')));
        }
        ok('the spare can be removed', buttons('spare_helper_bot').includes('Remove'));
        ok('the agent\'s bot says how to put it back', row('homework_helper_bot').textContent.includes('Detach…'));
        ok('a bot Telegram rejects still says so', row('old_spare_bot').textContent.includes('Telegram rejects') && buttons('old_spare_bot').includes('Remove'));
        ok('one that works is as it was', !row('recipe_box_bot').textContent.includes('no longer has') && buttons('recipe_box_bot').some((t) => t.includes('Show')));
        ok('one whose token was not read says so, and offers no Remove: ' + row('garden_log_bot').textContent.trim().slice(0, 200),
          row('garden_log_bot').textContent.includes('could not read this bot') && !row('garden_log_bot').textContent.includes('no longer has') && !buttons('garden_log_bot').includes('Remove'));
        // Nor Show, whose answer was "The stored token is missing." (HB-1547).
        ok('nor its token to show', !buttons('garden_log_bot').some((t) => t.includes('Show')));
        const status = $('botInvStatus').textContent;
        ok('the count says them apart: ' + status, status.includes('❌ 1 dead') && status.includes('⚠ 2 with no token here') && status.includes('⚠ 1 whose token could not be read') && !status.includes('unknown'));
      } finally {
        delete window.__override['/v1/bot-inventory'];
        $('botInvList').innerHTML = ''; $('botInvStatus').textContent = ''; botInvLast = null;
      }
    },
    ownerOnlyFormsHidden: async () => {
      // HB-0443: a member who does not own the machine is not shown forms whose saves are refused.
      const account = myAccount;
      const shown = (id) => { const el = $(id), was = el.closest('section'), h = was.hidden; was.hidden = false; const on = getComputedStyle(el).display !== 'none'; was.hidden = h; return on; };
      const ids = ['mediaKeyDrawer', 'searchKeyDrawer', 'addRunnerBlock', 'botInvDrawer'];
      const defaultBox = () => [...$('aiList').querySelectorAll('label')].some((l) => l.textContent.includes('⭐ Default'));
      try {
        window.__override['/v1/account'] = { ...account, hostOwner: true };
        await loadMyAccount(); renderAiList();
        eq('the owner sees them all', ids.map(shown), [true, true, true, true]);
        ok('and the heading over the two keys', !$('extraKeysHead').hidden);
        ok('and Default on a source', defaultBox());
        window.__override['/v1/account'] = { ...account, hostOwner: false };
        await loadMyAccount(); renderAiList();
        eq('anyone else sees none', ids.map(shown), [false, false, false, false]);
        ok('nor a heading with nothing under it (review of HB-0443)', $('extraKeysHead').hidden);
        ok('nor Default on their own source', !defaultBox());
        const n = calls('GET', /\/v1\/(media|search)-key$/).length;
        await loadMediaKey(); await loadSearchKey();
        eq('and their refusals are not asked for', calls('GET', /\/v1\/(media|search)-key$/).length, n);
        // A failed read of the account is not a "no".
        window.__answer = { 'GET /v1/account': [{ status: 500, body: { error: 'made up' } }] };
        await loadMyAccount();
        eq('an unknown account leaves them showing', ids.map(shown), [true, true, true, true]);
      } finally {
        window.__answer = {}; delete window.__override['/v1/account'];
        await loadMyAccount(); myAccount = account; paintMachineOwnerOnly(); renderAiList();
      }
    },
    operatorSavesKeepLatestBaseline: async () => {
      const url = '/v1/operator-profile', held = heldReads(url, 'PUT');
      const box = $('operatorText'), previous = box.value, saved = operatorSaved;
      const edit = text => { box.value = text; box.dispatchEvent(new Event('input', { bubbles: true })); };
      let stored = saved;
      const commit = row => {
        stored = JSON.parse(row.body).content;
        return { content: stored, pushing: 0 };
      };
      try {
        for (const refuseSecond of [false, true]) {
          edit('First edit'); const first = saveOperator();
          const a = await held.take(url);
          edit('Second edit');
          ok('editing is possible during the first write', !box.disabled && !$('operatorSaveBtn').disabled);
          const second = saveOperator();
          // The server can process B first if it was sent too soon. Decide whether
          // to refuse B before acknowledging A. Keep commit and reply separate.
          const decideB = row => {
            eq('the queued write kept its own draft', JSON.parse(row.body).content, 'Second edit');
            return refuseSecond ? { error: 'Second write refused' } : commit(row);
          };
          await sleep(0);
          const earlyB = held.waiting.find(row => row.url === url);
          const earlyResult = earlyB && decideB(earlyB);
          if (earlyB && refuseSecond) earlyB.answer(earlyResult, 409);
          const receipt = commit(a);
          a.answer(receipt); await first;
          const b = await held.take(url);
          const result = earlyResult ?? decideB(b);
          b.answer(result, refuseSecond ? 409 : 200);
          await second;
          eq('the final stored profile follows commit order', stored, refuseSecond ? 'First edit' : 'Second edit');
          ok('B waited for A to settle before it reached the server', !earlyB);
          eq('the edited draft stays visible', box.value, 'Second edit');
          eq('Save for B follows its own outcome', $('operatorSaveBtn').disabled, !refuseSecond);
          edit('First edit');
          eq('A stays the baseline if B was refused', $('operatorSaveBtn').disabled, refuseSecond);
        }
      } finally {
        held.end(); box.value = previous; operatorSaved = saved; $('operatorErr').textContent = ''; syncOperatorBtn();
      }
    },
    operatorReadsKeepNewestBaseline: async () => {
      const url = '/v1/operator-profile', held = heldReads(url);
      const box = $('operatorText'), previous = box.value, saved = operatorSaved;
      try {
        for (const status of [200, 503]) {
          const first = loadOperator(), older = await held.take(url);
          const second = loadOperator(), newer = await held.take(url);
          newer.answer({ content: 'Changed in another tab' }); await second;
          older.answer(status === 200 ? { content: 'Old draft' } : { error: 'Old read failed' }, status);
          await first;
          eq('the newest successful read stays visible', [box.value, $('operatorErr').textContent],
            ['Changed in another tab', '']);
          ok('the newest value is already saved', $('operatorSaveBtn').disabled);
          box.value = 'Old draft'; syncOperatorBtn();
          ok('typing the older value is an unsaved edit', !$('operatorSaveBtn').disabled);
        }
      } finally {
        held.end(); box.value = previous; operatorSaved = saved; syncOperatorBtn();
      }
    },
    operatorSaveKeepsNewerDraft: async () => {
      // HB-0898: text typed while the operator profile saves stays, an edit not saved yet; and while it is read.
      const h = auditHold(), box = $('operatorText'), was = box.value;
      try {
        operatorSaved = 'Saved before'; box.value = 'Sent version'; syncOperatorBtn();
        window.__answer = { 'PUT /v1/operator-profile': [{ body: { content: 'Sent version', pushing: 0 } }] };
        h.once('/v1/operator-profile', 'PUT');
        const saving = saveOperator();
        await until(() => h.held.length === 1);
        box.value = 'New draft typed during save';
        await h.free(); await saving;
        eq('the draft typed during the save stays', box.value, 'New draft typed during save');
        eq('the sent text is what is saved', calls('PUT', /\/v1\/operator-profile$/).at(-1).body, { content: 'Sent version' });
        ok('and Save is on for the draft', !$('operatorSaveBtn').disabled);
        // Nothing typed meanwhile: the text as the server keeps it goes in.
        window.__answer = { 'PUT /v1/operator-profile': [{ body: { content: 'New draft, as kept', pushing: 0 } }] };
        await saveOperator();
        eq('nothing typed meanwhile: the saved text', box.value, 'New draft, as kept');
        ok('and Save is off', $('operatorSaveBtn').disabled);
        // A read under way when typing starts: what is typed stays.
        window.__override['/v1/operator-profile'] = { content: 'From the server' };
        h.once('/v1/operator-profile');
        const reading = loadOperator();
        await until(() => h.held.length === 1);
        box.value = 'Typed while it was read';
        await h.free(); await reading;
        eq('typed while it was read: kept', box.value, 'Typed while it was read');
        ok('and Save is on for it', !$('operatorSaveBtn').disabled);
        // Saved, and the tab opened again before the save answers: its read, of the text from
        // before the save, does not put that back over the saved text with Save on.
        await h.free();
        operatorSaved = 'Before the save'; box.value = 'Saved again'; syncOperatorBtn();
        window.__answer = { 'PUT /v1/operator-profile': [{ body: { content: 'Saved again', pushing: 0 } }] };
        window.__override['/v1/operator-profile'] = { content: 'Before the save' };
        h.once('/v1/operator-profile', 'PUT');
        const saving2 = saveOperator();
        await until(() => h.held.length === 1);
        await loadOperator();
        eq('a read under the save leaves the box', box.value, 'Saved again');
        await h.free(); await saving2;
        eq('the saved text stays', box.value, 'Saved again');
        ok('and Save is off', $('operatorSaveBtn').disabled);
        // A read once the save has answered is taken as it comes.
        window.__override['/v1/operator-profile'] = { content: 'Changed elsewhere' };
        await loadOperator();
        eq('a read after it: taken', box.value, 'Changed elsewhere');
      } finally {
        await h.free(); window.__answer = {}; delete window.__override['/v1/operator-profile'];
        box.value = was; operatorSaved = null; syncOperatorBtn();
      }
    },
  });
