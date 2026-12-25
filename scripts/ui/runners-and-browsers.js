  // Runners and browsers (2026-10-09): what the server could not do is said, not dropped.
  Object.assign(T, {
    removeRunnerLeftovers: async () => {
      const toastText = () => document.getElementById('toastBox').textContent;
      window.__answer['DELETE /v1/hosts/h2'] = [{ status: 200, body: { ok: true, warning: 'Laptop did not answer, so what Hatchabot ran there is still on it.' } }];
      await deleteHost('h2', 'Laptop');
      ok('asked first', window.__confirms.some((c) => c.includes('Remove runner "Laptop"')));
      await until(() => toastText().includes('Removed "Laptop". Laptop did not answer'));
      window.__answer['DELETE /v1/hosts/h2'] = [{ status: 200, body: { ok: true } }];
      await deleteHost('h2', 'Laptop');
      await until(() => toastText() === 'Removed "Laptop"');
    },
    // HB-0371: this machine's ssh block for a runner in a layout before v2.171.0 is said on the runner's row, from Check
    // and from Add, whether or not Docker answered, apart from the probe's own words; a Check with nothing to say clears it.
    runnerSshSetupWarning: async () => {
      const el = (id) => document.getElementById(id);
      const toastText = () => el('toastBox').textContent;
      const ADVICE = '/made-up/.ssh/config: the ssh block Hatchabot wrote for studio-tail is not in the layout setup writes now (it has a User or Port line). Nothing was changed.';
      const rows = [{ id: 'h1', name: 'This machine', kind: 'local', hostname: 'home-box', agentCount: 3 }, { id: 'h7', name: 'Studio', kind: 'cloud', agentCount: 0, settings: { dockerHost: 'ssh://sam@studio-tail' } }];
      const keys = ['/v1/hosts', '/v1/hosts/h7/ping', '/v1/hosts/h7/install-image', '/v1/hosts/h8/ping', '/v1/hosts/h8/install-image'];
      window.__override['/v1/hosts'] = rows;
      window.__override['/v1/hosts/h7/install-image'] = { idle: true };
      window.__override['/v1/hosts/h8/install-image'] = { idle: true };
      try {
        await openAiDlg('hosts');
        await until(() => el('hostsetup-h7'));
        ok('nothing said before a Check', el('hostsetup-h7').hidden && !el('hostsetup-h1'));
        for (const reachable of [false, true]) {
          window.__override['/v1/hosts/h7/ping'] = reachable ? { reachable, serverVersion: '27.0', hasImage: true, setupWarning: ADVICE }
            : { reachable, error: 'ssh: connect to host studio-tail port 22: Connection refused', setupWarning: ADVICE };
          await pingHost('h7');
          ok(`said on its row (Docker ${reachable ? 'answered' : 'did not answer'})`, !el('hostsetup-h7').hidden && el('hostsetup-h7').textContent === `⚠ ${ADVICE}`);
          const probe = el('hostping-h7').textContent;
          ok('apart from the probe: ' + probe, probe.includes(reachable ? 'reachable · Docker 27.0' : 'Connection refused') && !probe.includes('Nothing was changed'));
        }
        window.__override['/v1/hosts/h7/ping'] = { reachable: true, serverVersion: '27.0', hasImage: true };
        await pingHost('h7');
        ok('a Check with nothing to say clears it', el('hostsetup-h7').hidden && el('hostsetup-h7').textContent === '');
        // Add: on the new row, and the toast points there, whether or not it answered.
        for (const reachable of [false, true]) {
          window.__override['/v1/hosts'] = [...rows, { id: 'h8', name: 'Shed', kind: 'cloud', agentCount: 0, settings: { dockerHost: 'ssh://sam@shed-tail' } }];
          window.__override['/v1/hosts/h8/ping'] = reachable ? { reachable, serverVersion: '27.0', hasImage: true, setupWarning: ADVICE } : { reachable, error: 'not answering' };
          el('hostName').value = 'Shed'; el('hostEndpoint').value = 'ssh://sam@shed-tail';
          window.__answer = { 'POST /v1/hosts': [{ status: 201, body: { id: 'h8', name: 'Shed', reachable, serverVersion: '27.0', hasImage: true, pingError: 'not answering', setupWarning: ADVICE } }] };
          el('toastBox').textContent = '';
          el('hostAddBtn').click();
          await until(() => toastText().includes('Runner "Shed" added'));
          ok('the toast points to the row: ' + toastText(), toastText().includes("This machine's ssh settings for it need a change by hand: its row says which.") && !toastText().includes('Nothing was changed'));
          await until(() => el('hostsetup-h8') && el('hostsetup-h8').textContent === `⚠ ${ADVICE}`);
          ok(`said on the new row (Docker ${reachable ? 'answered' : 'did not answer'})`, !el('hostsetup-h8').hidden);
        }
      } finally {
        window.__answer = {};
        for (const k of keys) delete window.__override[k];
        if (aiDlg.open) aiDlg.close();
      }
    },
    // HB-1254: a removal refused for an image copy under way offers Remove anyway, which asks the
    // server to stop the copy; declined, nothing more is sent. Another refusal is said as before.
    removeRunnerAnyway: async () => {
      const toastText = () => document.getElementById('toastBox').textContent;
      const busy = 'The runtime image is being installed on this host — wait for Install image to finish (its row shows how far it has come), then remove it.';
      const deletes = () => calls('DELETE', /^\/v1\/hosts\/h2$/);
      try {
        const before = deletes().length;
        window.__confirms = [];
        window.__answer['DELETE /v1/hosts/h2'] = [{ status: 409, body: { error: busy, code: 'image_copy' } }, { status: 200, body: { ok: true } }];
        await deleteHost('h2', 'Laptop');
        await until(() => toastText() === 'Removed "Laptop"');
        ok('Remove anyway asked, with the reason', window.__confirms.some((c) => c.startsWith(busy) && c.includes('Remove anyway? That stops the copy to "Laptop" where it is.')));
        const sent = deletes().slice(before);
        eq('the second asks to stop the copy', sent.map((c) => c.body ?? null), [null, { stopImageCopy: true }]);
        // Declined at Remove anyway: no second DELETE.
        window.__answer['DELETE /v1/hosts/h2'] = [{ status: 409, body: { error: busy, code: 'image_copy' } }];
        const n = deletes().length;
        window.__confirms = [];
        window.__confirmAnswer = () => window.__confirms.length === 1;
        try { await deleteHost('h2', 'Laptop'); } finally { window.__confirmAnswer = true; }
        await until(() => toastText() === 'Not removed.');
        eq('one DELETE only', deletes().length, n + 1);
        // Agents still there: said, no Remove anyway.
        window.__answer['DELETE /v1/hosts/h2'] = [{ status: 409, body: { error: '1 agent still run on this host — move or delete them first.' } }];
        window.__confirms = [];
        await deleteHost('h2', 'Laptop');
        await until(() => toastText().includes('1 agent still run on this host'));
        eq('asked once, not to remove anyway', window.__confirms.length, 1);
      } finally {
        delete window.__answer['DELETE /v1/hosts/h2'];
        window.__confirms = [];
      }
    },
    // HB-1626: the page's own confirm() (askConfirm): its words with their line breaks, Yes focused as a browser's OK
    // is, No, Esc and any other close saying no, the focus back where it was, and one question at a time.
    pageConfirmIsTheirOwnDialog: async () => {
      const dlg = document.getElementById('confirmDlg'), text = () => document.getElementById('confirmText');
      const yes = document.getElementById('confirmYes'), no = document.getElementById('confirmNo');
      const opener = document.createElement('button');
      opener.textContent = 'made-up opener';
      document.body.append(opener);
      window.__confirmByHand = true;
      const answered = (p) => { let v; p.then((x) => { v = x; }); return () => v; };
      try {
        opener.focus();
        let said = answered(askConfirm('Remove the made-up key?\n\nAgents keep it until their next Rebuild.'));
        await until(() => dlg.open);
        eq('its words, as given', text().textContent, 'Remove the made-up key?\n\nAgents keep it until their next Rebuild.');
        eq('with their line breaks kept', getComputedStyle(text()).whiteSpace, 'pre-line');
        // A question is a small box over the page, not one of the panels that
        // slide in full height with a Back bar (v2ConvertPanels skips it).
        const box = dlg.getBoundingClientRect();
        ok('a small box, not a full-height panel', !dlg.classList.contains('v2panel') && !dlg.querySelector('.v2pbar')
          && box.width < 600 && box.height < innerHeight * 0.8);
        eq("a browser's words on its buttons", [no.textContent, yes.textContent], ['Cancel', 'OK']);
        ok('Yes has the focus, as OK has', document.activeElement === yes);
        yes.click();
        await until(() => said() !== undefined);
        eq('Yes says yes', said(), true);
        ok('and it is shut, the focus back where it was', !dlg.open && document.activeElement === opener);
        said = answered(askConfirm('Made-up question?'));
        await until(() => dlg.open);
        no.click();
        await until(() => said() !== undefined);
        eq('No says no', said(), false);
        said = answered(askConfirm('Made-up question?', { yes: 'Delete', no: 'Keep' }));
        await until(() => dlg.open);
        eq('its own words when given', [no.textContent, yes.textContent], ['Keep', 'Delete']);
        dlg.dispatchEvent(new Event('cancel', { cancelable: true }));
        await until(() => said() !== undefined);
        eq('Esc says no', said(), false);
        ok('and shuts it', !dlg.open);
        said = answered(askConfirm('Made-up question?'));
        await until(() => dlg.open);
        dlg.close();
        await until(() => said() !== undefined);
        eq('so does a close any other way', said(), false);
        // Two at once: the second waits for the first.
        const first = answered(askConfirm('The first made-up question?')), second = answered(askConfirm('The second made-up question?'));
        await until(() => dlg.open);
        eq('the first is asked first', text().textContent, 'The first made-up question?');
        yes.click();
        await until(() => dlg.open && text().textContent === 'The second made-up question?');
        eq('the first answered on its own', [first(), second()], [true, undefined]);
        no.click();
        await until(() => second() !== undefined);
        eq('then the second', second(), false);
      } finally {
        window.__confirmByHand = false;
        if (dlg.open) no.click();
        opener.remove();
      }
    },
    // HB-1637: a question whose yes takes something away says what on its button, in the danger style; Cancel as ever,
    // and the next plain question has OK back.
    destructiveQuestionNamesItsAction: async () => {
      const dlg = document.getElementById('confirmDlg'), text = () => document.getElementById('confirmText').textContent;
      const yes = document.getElementById('confirmYes'), no = document.getElementById('confirmNo');
      const answered = (p) => { let v; p.then((x) => { v = x; }); return () => v; };
      const shown = () => ({ no: no.textContent, yes: yes.textContent, danger: yes.classList.contains('danger'), primary: yes.classList.contains('primary') });
      window.__confirmByHand = true;
      try {
        // A real one, as the page asks it: removing a runner.
        const calls = () => window.__calls.filter((c) => c.method === 'DELETE' && c.path === '/v1/hosts/h2').length;
        const before = calls();
        const removing = deleteHost('h2', 'Laptop');
        await until(() => dlg.open && text().startsWith('Remove runner "Laptop"?'));
        eq('its button says Remove, in the danger style', shown(), { no: 'Cancel', yes: 'Remove', danger: true, primary: false });
        ok('and has the focus, as OK had', document.activeElement === yes);
        ok('red, as the page\'s other danger buttons', getComputedStyle(yes).color === getComputedStyle(Object.assign(document.body.appendChild(document.createElement('button')), { className: 'danger', id: 'madeUpDanger' })).color);
        document.getElementById('madeUpDanger').remove();
        no.click();
        await removing;
        eq('Cancel removes nothing', calls(), before);
        // A plain question after it: OK again, and not red.
        let said = answered(askConfirm('A made-up plain question?'));
        await until(() => dlg.open && text() === 'A made-up plain question?');
        eq('a plain question keeps OK', shown(), { no: 'Cancel', yes: 'OK', danger: false, primary: true });
        yes.click();
        await until(() => said() !== undefined);
        // Words alone, with no danger: named, and still the plain style.
        said = answered(askConfirm('Another made-up question?', { yes: 'Restart' }));
        await until(() => dlg.open && text() === 'Another made-up question?');
        eq('words without the style', shown(), { no: 'Cancel', yes: 'Restart', danger: false, primary: true });
        no.click();
        await until(() => said() !== undefined);
        // A text question after a dangerous one is plain too.
        said = answered(askConfirm('A made-up delete?', { yes: 'Delete', danger: true }));
        await until(() => dlg.open && text() === 'A made-up delete?');
        yes.click();
        await until(() => said() !== undefined);
        eq('Yes on a named button says yes', said(), true);
        said = answered(askText('A made-up name?'));
        await until(() => dlg.open && text() === 'A made-up name?');
        eq('a text question after it is plain', shown(), { no: 'Cancel', yes: 'OK', danger: false, primary: true });
        no.click();
        await until(() => said() !== undefined);
      } finally {
        window.__confirmByHand = false;
        if (dlg.open) no.click();
      }
    },
    // HB-1626: the page's own prompt() (askText): the same small box, a field under the words holding its value selected
    // and the focus, Enter or Yes giving what is typed, No, Esc and any other close null; in turn with askConfirm's.
    pageQuestionKeepsADoubleClickAndAnEsc: async () => {
      // The page's own dialog opens before the second click of a double-click lands, on its backdrop; and an Esc that says
      // no to one question must not close the next, asked right after it (HB-1626). A browser's confirm() had neither.
      const dlg = document.getElementById('confirmDlg'), field = document.getElementById('confirmField');
      window.__confirmByHand = true;
      const answered = (p) => { let v; p.then((x) => { v = x; }); return () => v; };
      try {
        const said = answered(askConfirm('A made-up question?'));
        await until(() => dlg.open);
        const r = dlg.getBoundingClientRect();
        ok('a corner of the page is outside the box', r.left > 2 && r.top > 2);
        const backdrop = (detail) => dlg.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail, clientX: 1, clientY: 1 }));
        backdrop(2);
        ok('the second click of a double-click, on the backdrop, leaves the question open', dlg.open);
        backdrop(1);
        await until(() => said() !== undefined);
        eq('a click on the backdrop on its own still says no, and shuts it', [said(), dlg.open], [false, false]);
        const first = answered(askConfirm('The first made-up question?'));
        await until(() => dlg.open);
        ok('an Esc is answered by the page, the browser told not to close the dialog', !dlg.dispatchEvent(new Event('cancel', { cancelable: true })));
        await until(() => first() !== undefined);
        eq('and it says no, and shuts it', [first(), dlg.open], [false, false]);
        eq('the field does not capitalise, correct or check what is typed (a name typed to confirm a delete)',
          [field.getAttribute('autocapitalize'), field.getAttribute('autocorrect'), field.spellcheck], ['off', 'off', false]);
      } finally {
        window.__confirmByHand = false;
        if (dlg.open) document.getElementById('confirmNo').click();
      }
    },
    pageTextQuestionIsTheirOwnDialog: async () => {
      const dlg = document.getElementById('confirmDlg'), text = () => document.getElementById('confirmText');
      const field = document.getElementById('confirmField'), yes = document.getElementById('confirmYes'), no = document.getElementById('confirmNo');
      const opener = document.createElement('button');
      opener.textContent = 'made-up opener';
      document.body.append(opener);
      window.__confirmByHand = true;
      const answered = (p) => { let v; p.then((x) => { v = x; }); return () => v; };
      try {
        opener.focus();
        let said = answered(askText('Name the made-up thing:\n\nOptional.', { value: 'Homework Copy', placeholder: 'A made-up name' }));
        await until(() => dlg.open);
        eq('its words, as given', text().textContent, 'Name the made-up thing:\n\nOptional.');
        const box = dlg.getBoundingClientRect();
        ok('a small box, not a full-height panel', !dlg.classList.contains('v2panel') && box.width < 600 && box.height < innerHeight * 0.8);
        ok('a field under the words, shown', !field.hidden && field.offsetParent !== null);
        eq('holding its value, and its placeholder', [field.value, field.placeholder], ['Homework Copy', 'A made-up name']);
        ok('the field has the focus, its value selected as a browser selects it', document.activeElement === field
          && field.selectionStart === 0 && field.selectionEnd === 'Homework Copy'.length);
        eq("a browser's words on its buttons", [no.textContent, yes.textContent], ['Cancel', 'OK']);
        field.value = 'Kitchen Helper';
        yes.click();
        await until(() => said() !== undefined);
        eq('Yes gives what is typed', said(), 'Kitchen Helper');
        ok('and it is shut, the field hidden and empty, the focus back where it was', !dlg.open && field.hidden && field.value === '' && document.activeElement === opener);
        said = answered(askText('Made-up name?'));
        await until(() => dlg.open);
        eq('no value given: an empty field', field.value, '');
        field.value = 'Typed';
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await until(() => said() !== undefined);
        eq('Enter in the field says yes', said(), 'Typed');
        said = answered(askText('Made-up name?'));
        await until(() => dlg.open);
        yes.click();
        await until(() => said() !== undefined);
        eq('nothing typed: an empty answer, not a cancel', said(), '');
        said = answered(askText('Made-up name?', { value: 'Kept' }));
        await until(() => dlg.open);
        no.click();
        await until(() => said() !== undefined);
        eq('No says null', said(), null);
        said = answered(askText('Made-up name?', { yes: 'Rename', no: 'Keep' }));
        await until(() => dlg.open);
        eq('its own words when given', [no.textContent, yes.textContent], ['Keep', 'Rename']);
        dlg.dispatchEvent(new Event('cancel', { cancelable: true }));
        await until(() => said() !== undefined);
        eq('Esc says null', said(), null);
        said = answered(askText('Made-up name?'));
        await until(() => dlg.open);
        dlg.close();
        await until(() => said() !== undefined);
        eq('so does a close any other way', said(), null);
        // A yes-or-no question after a text one has no field, and one asked while the other is open waits its turn.
        const first = answered(askText('The first made-up question?')), second = answered(askConfirm('The second made-up question?'));
        await until(() => dlg.open);
        eq('the text question first', [text().textContent, field.hidden], ['The first made-up question?', false]);
        field.value = 'one';
        yes.click();
        await until(() => dlg.open && text().textContent === 'The second made-up question?');
        eq('answered on its own', [first(), second()], ['one', undefined]);
        ok('then the yes-or-no one, with no field, Yes focused', field.hidden && document.activeElement === yes);
        yes.click();
        await until(() => second() !== undefined);
        eq('and its answer', second(), true);
      } finally {
        window.__confirmByHand = false;
        if (dlg.open) no.click();
        opener.remove();
      }
      // The click-through answers it as it answered prompt(): window.__promptAnswer, or a window.prompt of the scenario's
      // own, given the question and the field's value; null presses No.
      const realPrompt = window.prompt, asked = [];
      try {
        window.__promptAnswer = 'From the recorder';
        eq('__promptAnswer is typed and Yes pressed', await askText('Made-up name?'), 'From the recorder');
        window.__promptAnswer = null;
        eq('null presses No', await askText('Made-up name?'), null);
        window.prompt = (t, v) => { asked.push([t, v]); return v + ' (made up)'; };
        eq("a scenario's own window.prompt answers it", await askText('Made-up name?', { value: 'Given' }), 'Given (made up)');
        eq('given the question and the value, as prompt( was', asked, [['Made-up name?', 'Given']]);
      } finally { window.prompt = realPrompt; window.__promptAnswer = null; }
    },
    // HB-1626: withBusy keeps a button disabled while its work runs, and enables it again however the work ends.
    withBusyDisablesWhileItRuns: async () => {
      const b = document.createElement('button');
      let during;
      eq('what the work returns', await withBusy(b, async () => { during = b.disabled; return 'made-up'; }), 'made-up');
      ok('disabled while it ran, enabled after', during === true && b.disabled === false);
      const thrown = await withBusy(b, async () => { throw new Error('made-up failure'); }).catch((e) => e.message);
      eq('its throw, passed on', thrown, 'made-up failure');
      ok('enabled after a throw too', b.disabled === false);
      // Settings → Hosts' Add, which now goes through it: disabled while the server is asked, enabled after a refusal.
      const prevFetch = window.__reply;
      let release;
      window.__intercept('POST /v1/hosts', () => window.__heldReply((r) => { release = () => r(new Response(JSON.stringify({ error: 'A made-up refusal.' }), { status: 409, headers: { 'content-type': 'application/json' } })); }));
      try {
        await openAiDlg('hosts');
        const add = document.getElementById('hostAddBtn');
        document.getElementById('hostName').value = 'Shed'; document.getElementById('hostEndpoint').value = 'ssh://sam@shed';
        add.click();
        await until(() => release);
        ok('Add is disabled while it is asked', add.disabled);
        release();
        await until(() => document.getElementById('hostErr').textContent === 'A made-up refusal.');
        ok('and enabled again after the refusal', !add.disabled);
      } finally {
        window.__reply = prevFetch;
        document.getElementById('hostErr').textContent = ''; document.getElementById('hostName').value = ''; document.getElementById('hostEndpoint').value = '';
        aiDlg.close();
      }
    },
    // HB-1626: Settings asks in the page's own dialog, with the words it asked with before: declined, nothing is sent.
    settingsAsksInThePageDialog: async () => {
      scenarioReply('DELETE /v1/search-key', { set: false });
      scenarioReply('DELETE /v1/cli-tokens/t7', { revoked: true });
      const dlg = document.getElementById('confirmDlg'), text = () => document.getElementById('confirmText').textContent;
      const deletes = (re) => calls('DELETE', re).length;
      window.__override['/v1/cli-tokens'] = [{ id: 't7', label: 'Laptop', scope: 'full', createdAt: new Date().toISOString() }];
      window.__confirmByHand = true;
      try {
        await openAiDlg('advanced');
        await loadCliTokens();
        const revoke = await until(() => byText('#cliTokenList button', 'Revoke'));
        const before = deletes(/^\/v1\/cli-tokens\/t7$/);
        revoke.click();
        await until(() => dlg.open);
        eq('a token: asked in the dialog, in the same words', text(), 'Revoke the "Laptop" token?\n\nAnything signed in with it — a terminal, a cluster server — stops working immediately.');
        document.getElementById('confirmNo').click();
        await sleep(150);
        eq('declined: not revoked', deletes(/^\/v1\/cli-tokens\/t7$/), before);
        revoke.click();
        await until(() => dlg.open);
        document.getElementById('confirmYes').click();
        await until(() => deletes(/^\/v1\/cli-tokens\/t7$/) === before + 1);
        // The search key: the same.
        const keyDeletes = deletes(/^\/v1\/search-key$/);
        const removing = removeSearchKey();
        await until(() => dlg.open);
        eq('the search key: the same words', text(), 'Remove the fleet search key? Agents move to DuckDuckGo within a few minutes.');
        document.getElementById('confirmYes').click();
        await removing;
        eq('accepted: removed', deletes(/^\/v1\/search-key$/), keyDeletes + 1);
      } finally {
        window.__confirmByHand = false;
        if (dlg.open) document.getElementById('confirmNo').click();
        delete window.__override['/v1/cli-tokens'];
        if (aiDlg.open) aiDlg.close();
      }
    },
    browserSwitchWhileBusy: async () => {
      const toastText = () => document.getElementById('toastBox').textContent;
      const saved = { ...v2Find('a1'), browser: true, classDetached: false };
      const busy = 'Saved. A rebuild was already under way and may have begun before this change: if its browser is not as you set it once that rebuild ends, rebuild the agent.';
      window.__answer['PATCH /v1/agents/a1'] = [
        { status: 200, body: { ...saved, state: 'REBUILDING', browserPending: busy } },
        { status: 200, body: saved },
      ];
      openV2Agent('a1', 'advanced');
      await v2SetBrowser('a1', true, null);
      await until(() => toastText().includes('A rebuild was already under way'));
      ok('not the "rebuilding" line', !toastText().includes('Browser on'));
      await v2SetBrowser('a1', true, null);
      await until(() => toastText().includes('Browser on — rebuilding'));
      eq('each press sends one PATCH with the switch', calls('PATCH', '/v1/agents/a1').map(c => c.body), [{ browser: true }, { browser: true }]);
      v2Close();
    },
    // A move a restart cut off while the other machine was away (operations.ts):
    // held, under Alerts, and the sheet's Overview offers its two choices.
    heldOperation: async () => {
      const toastText = () => document.getElementById('toastBox').textContent;
      const outcome = "The move to Laptop was interrupted, and Laptop isn't answering.";
      const op = {
        id: 'op_test1', agentId: 'a1', kind: 'move-host', kindLabel: 'Move to another machine', status: 'held', outcome,
        step: 'host-flipped', stepLabel: 'recorded on the other machine', stepN: 6, steps: 10, updatedAt: new Date().toISOString(),
        recovery: { actions: [{ action: 'retry', label: 'Try again when Laptop is back' }, { action: 'put-back', label: 'Put it back on This machine' }], recommended: 'retry' },
      };
      try {
        await withAgents((a) => a.id === 'a1' ? { ...a, state: 'STOPPED', operation: op } : undefined);
        const a = agents.find((x) => x.id === 'a1');
        ok('its Alerts key names the operation', attentionFingerprint(a).includes('op:op_test1'));
        ok('its tile says it waits for a choice: ' + tile(a.name).getAttribute('aria-label'), /waiting for your choice/.test(tile(a.name).getAttribute('aria-label')));
        byText('.v2views button', 'Alerts').click(); await sleep(50);
        // Its own bin, first, since v2.156.0 (it cannot be cleared: the agent refuses Start until it is chosen).
        const sec = [...document.querySelectorAll('#v2groups .v2group')].find((g) => g.querySelector('h3').textContent.includes('Waiting for your choice'));
        ok('it is under Alerts, waiting for your choice', !!sec && [...sec.querySelectorAll('.v2agent .v2name')].some((n) => n.textContent === a.name));
        ok('the tooltip gives the outcome', tipText(a.name).includes(outcome));
        openV2Agent('a1', 'overview');
        const box = await until(() => document.querySelector('#v2AgentDlg .oprecover'));
        ok('the notice says where it stopped: ' + box.textContent, box.textContent.includes('Move to another machine is waiting for your choice') && box.textContent.includes('recorded on the other machine (6 of 10)'));
        const btns = [...box.querySelectorAll('button')];
        eq('its two choices', btns.map((b) => b.textContent.trim()), ['Try again when Laptop is back', 'Put it back on This machine']);
        ok('the recommended one is primary', btns[0].classList.contains('primary') && !btns[1].classList.contains('primary'));
        // A refusal is said, and the button can be pressed again.
        window.__answer = window.__answer || {};
        window.__answer['POST /v1/operations/op_test1/recover'] = [
          { status: 409, body: { error: 'Its copy on Laptop may already be running, so it can\'t be put back until Laptop answers.' } },
          { status: 200, body: { operation: { ...op, status: 'rolled_back', outcome: 'Put back on This machine and running.', recovery: undefined } } },
        ];
        btns[1].click();
        await until(() => toastText().includes("can't be put back until Laptop answers"));
        await until(() => { const b = [...document.querySelectorAll('#v2AgentDlg .oprecover button')][1]; return b && !b.disabled; });
        delete window.__override['/v1/agents'];
        [...document.querySelectorAll('#v2AgentDlg .oprecover button')][1].click();
        await until(() => toastText().includes('Put back on This machine and running.'));
        eq('the choice was sent', calls('POST', /^\/v1\/operations\/op_test1\/recover$/).map((c) => c.body), [{ action: 'put-back' }, { action: 'put-back' }]);
        v2Close();
      } finally { await agentsCleanup(); }
    },
  });
