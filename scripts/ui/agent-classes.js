  // Agent classes, and changes made to many agents at once (made-up data).
  Object.assign(T, {
    auditBulkClassReadOnce: async () => {
      for (const id of ['a1', 'a2']) scenarioReply('POST /v1/agents/' + id + '/class', ({ classId }) => ({ classId, rebuild: false }));
      // #049: the class menu changed while Apply works through the agents; every one gets the class applied.
      const h = auditHold();
      window.__override['/v1/agent-classes'] = { classes: [{ id: 'class-school', name: 'School' }, { id: 'class-sport', name: 'Sport' }] };
      try {
        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = cb.dataset.id === 'a1' || cb.dataset.id === 'a2'; });
        $('faAction').value = 'class'; faRenderAction();
        $('faClass').value = 'class-school';
        const mark = calls('POST', /\/class$/).length;
        h.once('/v1/agents/a1/class', 'POST');
        const applying = faApply();
        await until(() => h.held.length === 1);
        $('faClass').value = 'class-sport';
        await h.free(); await applying;
        eq('every agent gets the class applied', calls('POST', /\/class$/).slice(mark).map((x) => x.body.classId), ['class-school', 'class-school']);
      } finally {
        await h.free(); delete window.__override['/v1/agent-classes'];
        if (fleetActionsDlg.open) fleetActionsDlg.close();
      }
    },
    bulkClassPendingDetach: async () => {
      const busy = 'This class is busy while Hatchabot recovers a pending detach. Try again in a moment.';
      window.__override['/v1/agent-classes'] = { classes: [{ id: 'class-school', name: 'School' }] };
      try {
        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        document.querySelectorAll('.faCb').forEach(cb => { cb.checked = cb.dataset.id === 'a1'; });
        $('faAction').value = 'class'; faRenderAction();
        $('faClass').value = 'class-school';
        window.__answer = { 'POST /v1/agents/a1/class': [{ status: 409, body: { error: busy } }] };
        const mark = calls('POST', /\/class$/).length;
        await faApply();
        eq('bulk Set class requested the selected class', calls('POST', /\/class$/).slice(mark).map(x => x.body.classId), ['class-school']);
        ok('the refused member is counted as failed', /0 done.*1 failed/.test($('faResults').textContent));
        ok('the owner sees when to try again', $('faErr').textContent.includes(busy.slice(0, -1)));
      } finally {
        window.__answer = {};
        delete window.__override['/v1/agent-classes'];
        if (fleetActionsDlg.open) fleetActionsDlg.close();
      }
    },
    bulkRefusedIsNotDone: async () => {
      // HB-0595: a model saved but refused by its runtime, or one that waits for a rebuild, is not counted as done.
      try {
        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        const ids = ['a1', 'a2', 'a4'];
        document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = ids.includes(cb.dataset.id); });
        $('faAction').value = 'model'; faRenderAction();
        const o = document.createElement('option'); o.value = 'claude-sonnet-5'; $('faModel').replaceChildren(o); $('faModel').value = o.value;
        agents.filter((x) => ids.includes(x.id)).forEach((x) => { x.profileModels = ['claude-sonnet-5']; });
        window.__answer = {
          'POST /v1/agents/a1/model': [{ body: { model: 'claude-sonnet-5', live: false, failed: true } }],
          'POST /v1/agents/a2/model': [{ body: { model: 'claude-sonnet-5', live: true } }],
          'POST /v1/agents/a4/model': [{ body: { model: 'claude-sonnet-5', rebuild: true } }],
        };
        await faApply();
        // The batch has finished once the action control is unlocked (its refresh replaced the agents set up above).
        await until(() => !$('faAction').disabled);
        const said = $('faResults').textContent;
        ok('one done, one at its next rebuild, one not applied: ' + said, said.includes('1 done') && said.includes('1 saved, applied at its next rebuild') && said.includes('1 saved, but not applied: Homework Helper'));
        ok('and why, by name, with it: ' + said, said.includes('1 saved, but not applied: Homework Helper: saved, but its runtime refused it'));
        // Connect as peers: the answer names the sleeping agents, which take it at their next Start or Rebuild.
        $('faAction').value = 'peers-connect'; faRenderAction();
        const note = 'Soccer Schedule is asleep. A sleeping agent wakes for a message as it was; it takes this change at its next Start or Rebuild, and its card says its peers changed.';
        window.__answer = { 'POST /v1/agent-peers/mesh': [{ body: { connected: true, agents: 3, changed: 3, grants: 6, needRebuild: [], skipped: [], note } }] };
        await faApply();
        await until(() => !$('faAction').disabled);
        ok('Connect says which sleep: ' + $('faResults').textContent, $('faResults').textContent.endsWith(note));
      } finally {
        window.__answer = {};
        if (fleetActionsDlg.open) fleetActionsDlg.close();
        await refresh(false);
      }
    },
    classLeavingPendingSaid: async () => {
      // An agent whose class is applying a change leaves it once that is done: the answers say so, not "detached".
      const toastText = () => document.getElementById('toastBox').textContent;
      const tax = agents.find((a) => a.name === 'Tax Helper') || agents[0];
      const was = profiles;
      const other = { ...profiles[0], id: 'pOther', name: 'Spare key', shared: true, defaultSource: false };
      profiles = [...profiles, other];
      window.__override['/v1/ai-profiles'] = profiles;
      try {
        await refresh(true);
        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = cb.dataset.id === tax.id; });
        $('faAction').value = 'source'; faRenderAction();
        $('faSource').value = 'pOther';
        window.__answer = { 'POST /v1/ai-profiles/pOther/adopt-agents': [{ body: { switched: 1, rebuilding: 0, classDetached: 0, classDetachPending: 1, skipped: [] } }] };
        await faApply();
        await until(() => !$('faApplyBtn').disabled);
        const said = $('faResults').textContent;
        ok('the bulk switch says one may leave a class: ' + said, said.includes('1 may leave a class once the class change under way is done') && !said.includes('detached from a class'));
        fleetActionsDlg.close();
        openV2Agent(tax.id, 'ai');
        const pick = document.createElement('option'); pick.value = 'claude-haiku-4-5'; $('editModel').replaceChildren(pick); $('editModel').value = 'claude-haiku-4-5';
        window.__answer = { ['POST /v1/agents/' + tax.id + '/model']: [{ body: { model: 'claude-haiku-4-5', live: true, classDetached: 'pending' } }] };
        await switchModel();
        ok('the model change says the class decides after its change: ' + toastText(), toastText().includes('once that is done, it leaves the class') && !toastText().includes('Detached from its class'));
      } finally {
        if (fleetActionsDlg.open) fleetActionsDlg.close();
        window.__answer = {}; delete window.__override['/v1/ai-profiles'];
        profiles = was; await refresh(true);
      }
    },
    defaultModelClassLeavingSaid: async () => {
      // A new default that takes ticked agents off their class: the toast says so, the one still deciding too.
      const toastText = () => document.getElementById('toastBox').textContent;
      const tax = agents.find((a) => a.name === 'Tax Helper') || agents[0];
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.className = 'applyModelCb'; cb.dataset.id = tax.id; cb.checked = true;
      document.body.appendChild(cb);
      try {
        applyModelState = { profileId: 'p1', model: 'claude-haiku-4-5', extras: [] };
        window.__answer = { 'POST /v1/ai-profiles/p1/apply-default-model': [{ body: { applied: 2, live: 2, staged: 0, classDetached: 1, classDetachPending: 1 } }] };
        await applyModelToSelected();
        const said = toastText();
        ok('the new default says one left a class and one may: ' + said, said.includes('1 detached from a class') && said.includes('1 may leave a class once the class change under way is done'));
      } finally {
        cb.remove(); window.__answer = {}; applyModelState = null;
        await refresh(true);
      }
    },
    classLeftLimitsKeptSaid: async () => {
      // An agent that left its class but whose container kept the class's memory limits: each answer says so.
      const toastText = () => document.getElementById('toastBox').textContent;
      const tax = agents.find((a) => a.name === 'Tax Helper') || agents[0];
      const kept = 'Its container kept its old memory limits (a made-up refusal); a rebuild applies them.';
      const was = profiles;
      const other = { ...profiles[0], id: 'pOther', name: 'Spare key', shared: true, defaultSource: false };
      profiles = [...profiles, other];
      window.__override['/v1/ai-profiles'] = profiles;
      try {
        await refresh(true);
        await openFleetActions();
        await until(() => document.querySelectorAll('.faCb').length);
        document.querySelectorAll('.faCb').forEach((cb) => { cb.checked = cb.dataset.id === tax.id; });
        $('faAction').value = 'source'; faRenderAction();
        $('faSource').value = 'pOther';
        window.__answer = { 'POST /v1/ai-profiles/pOther/adopt-agents': [{ body: { switched: 1, rebuilding: 0, classDetached: 1, memoryPending: [tax.name + ': ' + kept], limitsKept: [{ name: tax.name, why: 'a made-up refusal' }], skipped: [] } }] };
        await faApply();
        await until(() => !$('faApplyBtn').disabled);
        const said = $('faResults').textContent;
        ok('the bulk switch names the agent whose container kept its limits: ' + said, said.includes(tax.name + ' left its class, but its container kept its old memory limits (a made-up refusal)'));
        fleetActionsDlg.close();
        openV2Agent(tax.id, 'ai');
        const pick = document.createElement('option'); pick.value = 'claude-haiku-4-5'; $('editModel').replaceChildren(pick); $('editModel').value = 'claude-haiku-4-5';
        window.__answer = { ['POST /v1/agents/' + tax.id + '/model']: [{ body: { model: 'claude-haiku-4-5', live: true, classDetached: true, memoryPending: kept, limitsKept: { name: tax.name, why: 'a made-up refusal' } } }] };
        await switchModel();
        ok('the model change says its container kept its limits: ' + toastText(), toastText().includes('It left its class, but its container kept its old memory limits (a made-up refusal)'));
      } finally {
        if (fleetActionsDlg.open) fleetActionsDlg.close();
        window.__answer = {}; delete window.__override['/v1/ai-profiles'];
        profiles = was; await refresh(true);
      }
    },
  });
