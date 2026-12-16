  Object.assign(T, {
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
