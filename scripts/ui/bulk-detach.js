  const bulkPick = (id, value) => {
    $(id).value = value;
    $(id).dispatchEvent(new Event('change', { bubbles: true }));
  };
  const openBulkDetach = async (ids) => {
    await openFleetActions({ ids, label: 'Selected agents' });
    ok('Detach chat app is offered', [...$('faAction').options].some(o => o.text === 'Detach chat app'));
    bulkPick('faAction', 'detach');
    ok('the chat app picker appears', $('faChatApp').getBoundingClientRect().width > 0);
  };
  // The list and channel reads see the same server state. Each successful DELETE updates it.
  const bulkDetachWorld = async () => {
    const real = window.__reply, saved = window.__override, answers = window.__answer;
    const fleet = await (await real('/v1/agents')).json();
    const attached = { a1: ['telegram'], a2: ['telegram', 'discord', 'slack'], a3: [] };
    const routes = window.__override = { ...saved };
    window.__answer = {};
    const publish = () => {
      routes['/v1/agents'] = fleet.map(a => {
        if (!attached[a.id]) return a;
        const kinds = attached[a.id];
        routes['/v1/agents/' + a.id + '/channels'] = { channels: kinds.map(kind => ({ kind })) };
        return { ...a, botUsername: kinds.includes('telegram') ? a.botUsername : undefined,
          otherChannels: kinds.filter(k => k !== 'telegram').map(kind => ({ kind })) };
      });
    };
    publish();
    window.__intercept(['DELETE /v1/agents/a1/telegram', 'DELETE /v1/agents/a2/telegram', 'DELETE /v1/agents/a2/channels/discord', 'DELETE /v1/agents/a2/channels/slack', 'DELETE /v1/agents/a3/channels/slack'], async (input, init = {}) => {
      const path = String(input);
      const m = init.method === 'DELETE' && /^\/v1\/agents\/(a[123])\/(?:channels\/)?(telegram|discord|slack)$/.exec(path);
      if (!m) return real(input, init);
      const [, id, kind] = m;
      if (!window.__answer['DELETE ' + path]?.length) {
        window.__answer['DELETE ' + path] = [{ status: 202, body: { parked: true } }];
      }
      const response = await real(input, init);
      if (response.ok) {
        attached[id] = attached[id].filter(k => k !== kind);
        publish();
      }
      return response;
    });
    return {
      attach: (id, kind) => { attached[id].push(kind); publish(); },
      end: () => { window.__reply = real; window.__override = saved; window.__answer = answers; },
    };
  };
  const bulkFinished = () => until(() => !$('faAction').disabled && $('faResults').textContent.startsWith('✓'));
  const bulkQuestion = async () => {
    $('faApplyBtn').click();
    await until(() => $('confirmDlg').open);
    return $('confirmText').textContent;
  };
  const bulkQuestionFitsChoice = (kind, question) => {
    ok('the confirmation names the app and all three selected agents',
      question.includes(kind === 'all' ? 'all chat apps from 3 agents' : 'Telegram from 3 agents'));
    ok('bot pools, forgotten tokens and expiring invites are explicit', question.includes('shared pool')
      && question.includes('pasted token') && question.includes('forgotten')
      && question.includes('every outstanding invite') && question.includes('web-chat invites'));
    ok('goodbyes and rebuilds are explained', question.includes('best effort') && question.includes('work stops')
      && question.includes('Stopped and sleeping agents') && question.includes('next start'));
    if (kind === 'all') ok('both spare lists and a failed save', question.includes('name and servers')
      && question.includes('workspace and channels') && question.includes('could not be saved as a spare'));
  };
  Object.assign(T, {
    bulkDetachChatApps: async () => {
      const world = await bulkDetachWorld(), hold = auditHold();
      const changes = () => calls('DELETE', /\/v1\/agents\//).map(c => c.path);
      const start = changes().length;
      const why = 'Its Discord bot changed meanwhile — look again before removing it.';
      try {
        await openBulkDetach(['a1', 'a2', 'a3']);
        eq('four chat app choices', [...$('faChatApp').options].map(o => o.text), ['Telegram', 'Discord', 'Slack', 'All chat apps']);
        bulkPick('faChatApp', 'all');
        const cb = document.querySelector('.faCb[data-id="a3"]');
        cb.click(); cb.click();
        eq('ticking agents preserves the app', $('faChatApp').value, 'all');
        bulkPick('faAction', 'stop'); bulkPick('faAction', 'detach');
        eq('returning to Detach starts with Telegram', $('faChatApp').value, 'telegram');

        window.__confirmByHand = true;
        bulkPick('faAction', 'rebuild');
        $('faApplyBtn').focus();
        await bulkQuestion();
        // Escape sends the dialog's cancel event.
        $('confirmDlg').dispatchEvent(new Event('cancel', { cancelable: true }));
        await until(() => !$('faApplyBtn').disabled);
        ok('keyboard cancellation returns focus to Apply', document.activeElement === $('faApplyBtn'));
        bulkPick('faAction', 'detach');
        const before = window.__calls.length;
        bulkQuestionFitsChoice('telegram', await bulkQuestion());
        $('confirmNo').click(); await until(() => !$('faApplyBtn').disabled);
        eq('Cancel issues no API calls', window.__calls.slice(before), []);
        window.__confirmByHand = false;

        hold.once('/v1/agents/a1/telegram', 'DELETE');
        const first = window.__calls.length;
        $('faApplyBtn').click(); await until(() => hold.held.length === 1);
        await sleep(50);
        eq('no request on another agent while the first DELETE is outstanding',
          window.__calls.slice(first).filter(c => /^\/v1\/agents\/(a2|a3)(\/|$)/.test(c.path)), []);
        await hold.free(); await bulkFinished();
        const tg = ['/v1/agents/a1/telegram', '/v1/agents/a2/telegram'];
        eq('Telegram only for the agents with Telegram', changes().slice(start), tg);
        eq('the web-only agent is skipped', $('faResults').textContent, '✓ 2 done · 1 skipped (not applicable).');

        // Another tab attached Slack after the home refresh. Discord on a2 refuses once.
        world.attach('a3', 'slack');
        bulkPick('faChatApp', 'all');
        window.__answer['DELETE /v1/agents/a2/channels/discord'] = [{ status: 409, body: { error: why } }];
        $('faApplyBtn').click(); await bulkFinished();
        eq('All uses current attachments and leaves previously removed Telegram alone', changes().slice(start + tg.length),
          ['/v1/agents/a3/channels/slack', '/v1/agents/a2/channels/discord', '/v1/agents/a2/channels/slack']);
        eq('each agent counted once', $('faResults').textContent, '✓ 1 done · 1 skipped (not applicable) · 1 partially detached.');
        eq('the agent, changed app, remaining app and server refusal', $('faErr').textContent,
          'Soccer Schedule: Slack detached. Still connected: Discord. Discord: ' + why.slice(0, -1));

        const retry = changes().length;
        bulkPick('faChatApp', 'discord'); $('faApplyBtn').click(); await bulkFinished();
        eq('Discord alone retries the remaining bot', changes().slice(retry), ['/v1/agents/a2/channels/discord']);
        eq('Discord result', $('faResults').textContent, '✓ 1 done · 2 skipped (not applicable).');
      } finally {
        await hold.free(); world.end(); window.__confirmByHand = false;
        if ($('confirmDlg').open) $('confirmNo').click();
        if (fleetActionsDlg.open) fleetActionsDlg.close();
        await refresh(false);
      }
    },
    bulkDetachWaitsForStop: async () => {
      scenarioReply('POST /v1/agents/a1/stop', { ...agents.find(a => a.id === 'a1'), state: 'STOPPED' });
      const hold = auditHold();
      try {
        await openBulkDetach(['a1']);
        bulkPick('faAction', 'stop');
        hold.once('/v1/agents/a1/stop', 'POST');
        const before = window.__calls.length;
        $('faApplyBtn').click(); await until(() => hold.held.length === 1);
        document.querySelector('.faCb[data-id="a2"]').click();
        bulkPick('faAction', 'detach'); // also exercise a redraw requested while the picker is locked
        ok('Apply stays disabled during Stop', $('faApplyBtn').disabled);
        $('faApplyBtn').click();
        await sleep(0);
        eq('only the original Stop was sent while its reply is held',
          window.__calls.slice(before).map(c => [c.method, c.path]), [['POST', '/v1/agents/a1/stop']]);
        await hold.free(); await bulkFinished();
        ok('Apply is available for the new selection', !$('faApplyBtn').disabled);
        eq('Stop used the original selection', calls('POST', /\/stop$/).at(-1).path, '/v1/agents/a1/stop');
      } finally {
        await hold.free();
        if (fleetActionsDlg.open) fleetActionsDlg.close();
      }
    },
  });
  Object.assign(P, {
    phoneBulkDetachChatApps: async () => {
      const still = document.createElement('style');
      still.textContent = '*, *::before, *::after { animation:none !important; transition:none !important }';
      document.head.appendChild(still);
      const world = await bulkDetachWorld();
      const fits = (id) => {
        const el = $(id);
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        ok(id + ' fits and can be read', r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1
          && r.top >= 0 && r.bottom <= innerHeight + 1 && el.scrollWidth <= el.clientWidth + 1
          && el.scrollHeight <= el.clientHeight + 1);
      };
      try {
        await openBulkDetach(['a1', 'a2', 'a3']);
        window.__confirmByHand = true;
        eq('the panel is settled before measuring', getComputedStyle(fleetActionsDlg).animationName, 'none');
        for (const kind of ['all', 'telegram']) {
          bulkPick('faChatApp', kind);
          fits('faChatApp'); fits('faActionNote');
          const note = $('faActionNote').textContent;
          ok('short picker note explains invites', note.includes('web-chat invites') && note.includes('next start'));
          bulkQuestionFitsChoice(kind, await bulkQuestion());
          fits('confirmText');
          $('confirmNo').click(); await until(() => !$('faApplyBtn').disabled);
        }
        window.__confirmByHand = false;
        const busy = 'It is busy with another change — try again in a moment.';
        window.__answer['DELETE /v1/agents/a2/telegram'] = [{ status: 409, body: { error: busy } }];
        $('faApplyBtn').click(); await bulkFinished();
        eq('busy and missing apps have their own counts', $('faResults').textContent, '✓ 1 done · 1 skipped (not applicable) · 1 skipped (busy or already changing).');
        eq('the result names the busy agent and its reason', $('faErr').textContent, 'Soccer Schedule: Telegram: ' + busy.slice(0, -1));
        fits('faResults'); fits('faErr');
      } finally {
        window.__confirmByHand = false;
        if ($('confirmDlg').open) $('confirmNo').click();
        if (fleetActionsDlg.open) fleetActionsDlg.close();
        still.remove(); world.end(); await refresh(false);
      }
    },
  });
