  Object.assign(T, {
    adoptedGatewayNotice: async () => {
      const list = await (await fetch('/v1/agents')).json();
      const words = 'Its gateway token predates the change of owner; Rebuild issues a new one.';
      const uncertain = 'Its gateway token may predate the change of owner. Rebuild issues a new one.';
      const manager = list.find(a => a.ops) || { ...list.find(a => a.id === 'a8'), id: 'fixture-manager', ops: true };
      const base = [...list.filter(a => !a.ops), manager];
      const card = id => document.querySelector(`.v2agent[data-v2id="${id}"]`);
      const hub = () => document.querySelector('.v2hubagent');
      const reply = window.__reply;
      let heldRoster, releaseRoster;
      try {
        window.__override['/v1/agents'] = base.map(a => a.ops ? { ...a, gatewayTokenMayPredateAdoption: true }
          : a.id === 'a8' ? { ...a, gatewayTokenPredatesAdoption: true } : a);
        await refresh(false);
        ok('the management card shows its own uncertain history', hub()?.textContent.includes(uncertain));
        ok('the adopted agent has the notice on its home card', card('a8')?.textContent.includes(words));
        await openV2Agent('a8', 'overview');
        ok('Overview explains what Rebuild does', v2AgentDlg.textContent.includes(words));
        const button = [...v2AgentDlg.querySelectorAll('button')].find(b => b.textContent.trim() === '↻ Rebuild');
        ok('the selected agent offers Rebuild', !!button);
        const mark = window.__calls.length;
        window.__answer = { 'POST /v1/agents/a8/rebuild': [{ status: 202, body: { rebuilding: true } }] };
        window.__confirmByHand = true;
        button.click();
        await until(() => confirmDlg.open);
        ok('the question names the selected agent', confirmDlg.textContent.includes(v2Find('a8').name));
        window.__intercept('GET /v1/agents', async (input, init) => {
          heldRoster ??= window.__heldReply(resolve => { releaseRoster = resolve; });
          await heldRoster;
          return reply(input, init);
        });
        $('confirmYes').click();
        const posts = () => window.__calls.slice(mark).filter(c => c.method === 'POST' && c.path.endsWith('/rebuild'));
        await until(() => posts().length);
        eq('confirmed the rebuild of the flagged agent', posts().map(c => c.path), ['/v1/agents/a8/rebuild']);
        const verifying = 'Rebuild issued a new gateway token. Its verification is still pending.';
        await until(() => releaseRoster);
        ok('accepted Rebuild keeps the notice on the sheet and card', v2AgentDlg.textContent.includes(words) && card('a8')?.textContent.includes(words));
        window.__reply = reply;
        releaseRoster();
        window.__override['/v1/agents'] = base.map(a => a.ops ? { ...a, gatewayTokenMayPredateAdoption: true }
          : a.id === 'a8' ? { ...a, gatewayTokenAwaitingVerification: true } : a);
        await until(() => v2AgentDlg.textContent.includes(verifying));
        ok('the replacement awaits verification on both surfaces', v2AgentDlg.textContent.includes(verifying) && card('a8')?.textContent.includes(verifying));
        window.__override['/v1/agents'] = base.map(a => a.ops ? { ...a, gatewayTokenMayPredateAdoption: true } : a);
        await refresh(false);
        ok('completion clears the open sheet', !v2AgentDlg.textContent.includes(verifying));
        ok('completion clears that home card', !card('a8')?.textContent.includes(verifying));
        ok('the management agent still has its own notice', hub()?.textContent.includes(uncertain));
      } finally {
        window.__reply = reply;
        releaseRoster?.();
        window.__confirmByHand = false;
        if (confirmDlg.open) $('confirmNo').click();
        if (v2AgentDlg.open) v2Close();
        delete window.__override['/v1/agents'];
        await refresh(false);
      }
    },
    capabilityAlertRebuild: async () => {
      window.__answer = { 'POST /v1/agents/a8/rebuild': [{ status: 202, body: { rebuilding: true } }] };
      const list = await (await fetch('/v1/agents')).json();
      const why = "Brave search isn't loaded";
      try {
        window.__override['/v1/agents'] = list.map(a => a.id === 'a8' ? { ...a, capabilityAlerts: [why] } : a);
        await refresh(false);
        eq('the agent is under Alerts', v2ViewKey(v2Find('a8'), 'attention')[1], '⚠ Alerts');
        await openV2Agent('a8', 'overview');
        const line = [...document.querySelectorAll('.v2why li')].find(li => li.textContent.includes(why));
        ok('Overview names Brave search', !!line);
        let button = line.querySelector('button');
        eq('Rebuild beside the alert', button?.textContent, 'Rebuild');
        const mark = window.__calls.length;
        const posts = () => window.__calls.slice(mark).filter(c => c.method === 'POST' && c.path.endsWith('/rebuild')).map(c => c.path);
        window.__confirmByHand = true;
        button.click(); await until(() => confirmDlg.open);
        const neighbor = v2Find('a1'), group = neighbor.group;
        try {
          neighbor.group = 'Example group'; v2RefreshSheet();
          ok('the poll keeps the Rebuild question on its opening', confirmDlg.open && button.isConnected);
          openV2Agent('a1', 'overview');
          await until(() => !confirmDlg.open);
          await confirmTurn;
          eq('switching agents cancels the rebuild', posts(), []);
        } finally { neighbor.group = group; window.__confirmByHand = false; }
        openV2Agent('a8', 'overview');
        button = [...document.querySelectorAll('.v2why li')].find(li => li.textContent.includes(why)).querySelector('button');
        const asked = window.__confirms.length;
        window.__confirmAnswer = false;
        button.click();
        await until(() => window.__confirms.length > asked);
        ok('Rebuild asks about the same agent', window.__confirms[asked].includes(v2Find('a8').name));
        eq('cancel sends no rebuild', posts(), []);
        window.__confirmAnswer = true;
        button.click();
        await until(() => posts().length > 0);
        eq('accept asks again about the selected agent', window.__confirms.slice(asked), [window.__confirms[asked], window.__confirms[asked]]);
        eq('accept rebuilds that agent once', posts(), ['/v1/agents/a8/rebuild']);
      } finally {
        window.__confirmByHand = false;
        if (confirmDlg.open) $('confirmNo').click();
        window.__confirmAnswer = true;
        if (v2AgentDlg.open) v2Close();
        delete window.__override['/v1/agents'];
        await refresh(false);
      }
    },
  });
