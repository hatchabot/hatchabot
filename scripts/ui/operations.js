  // Long operations on the page (operations.ts, phase 3, v2.156.0): Working on reads the
  // operation, the page follows it and says how it ended; Activity has one row per operation.
  Object.assign(T, {
    opWorkingOn: async () => {
      const toastText = () => document.getElementById('toastBox').textContent;
      const started = new Date(Date.now() - 2 * 60000 - 5000).toISOString();
      const op = { id: 'op_run1', agentId: 'a1', kind: 'move-host', kindLabel: 'Move to another machine', title: 'Moving to Laptop runner', status: 'running',
        step: 'target-created', stepLabel: 'made on the other machine', stepN: 4, steps: 10, requestedAt: started, updatedAt: new Date().toISOString() };
      window.__answer = window.__answer || {};
      try {
        await withAgents((a) => a.id === 'a1' ? { ...a, busy: true, operation: op } : undefined);
        const a = agents.find((x) => x.id === 'a1');
        const want = 'Moving to Laptop runner — step 4 of 10, made on the other machine · 2 min';
        ok('the tile\'s ring says what, which step of how many, how long: ' + tile(a.name).getAttribute('aria-label'), tile(a.name).getAttribute('aria-label').includes(want));
        openV2Agent('a1', 'overview');
        const line = await until(() => document.getElementById('v2OpWorking'));
        eq('the sheet\'s Working on line', line.textContent, want);
        ok('one Working on row, not the state\'s as well', [...document.querySelectorAll('#v2Pane .v2k')].filter((k) => k.textContent === 'Working on').length === 1);
        ok('followed: the page reads the operation', v2Ops.has('op_run1'));
        // A later step: the line moves on without the agent list being read again.
        window.__answer['GET /v1/operations/op_run1'] = [{ body: { ...op, step: 'host-flipped', stepLabel: 'recorded on the other machine', stepN: 6 } }];
        await v2OpTick();
        await until(() => document.getElementById('v2OpWorking')?.textContent.includes('step 6 of 10, recorded on the other machine'));
        eq('it asked for that operation', calls('GET', /^\/v1\/operations\/op_run1$/).length, 1);
        // The end: a toast says how it ended, and the line goes.
        window.__answer['GET /v1/operations/op_run1'] = [{ body: { ...op, status: 'succeeded', step: 'source-removed', stepN: 10, outcome: 'Moved to Laptop runner.', summary: 'Moved to Laptop runner', finishedAt: new Date().toISOString() } }];
        await withAgents((x) => x.id === 'a1' ? { ...x, busy: false, operation: undefined } : undefined);
        // (the list no longer carries it; the follower still has it)
        v2Ops.set('op_run1', 'a1');
        await v2OpTick();
        await until(() => toastText().includes('Moved to Laptop runner.'));
        ok('the toast names the agent: ' + toastText(), toastText().includes('✅') && toastText().includes(a.name));
        ok('no longer followed', !v2Ops.has('op_run1'));
        await until(() => !document.getElementById('v2OpWorking'));
        v2Close();
      } finally { delete window.__answer['GET /v1/operations/op_run1']; v2Ops.clear(); await agentsCleanup(); }
    },
    opStartedHere: async () => {
      // Move to a runner from the page: the 202's operation is followed at once.
      const toastText = () => document.getElementById('toastBox').textContent;
      const runner = { id: 'h9', name: 'Laptop runner', kind: 'cloud', online: true };
      hosts.push(runner);
      window.__answer = window.__answer || {};
      window.__promptAnswer = '1';
      const op = { id: 'op_run2', agentId: 'a2', kind: 'move-host', kindLabel: 'Move to another machine', title: 'Moving to Laptop runner', status: 'running', steps: 10, requestedAt: new Date().toISOString() };
      window.__answer['POST /v1/agents/a2/move-host'] = [{ status: 202, body: { operation: op } }];
      try {
        const a = agents.find((x) => x.id === 'a2');
        await moveHostAgent('a2', a.name);
        eq('the move was asked for', calls('POST', /^\/v1\/agents\/a2\/move-host$/).at(-1).body, { hostId: 'h9' });
        ok('it says it goes on, and where to watch: ' + toastText(), toastText().includes('Moving ' + a.name + ' to Laptop runner') && toastText().includes('its tile shows each step'));
        ok('followed', v2Ops.has('op_run2'));
      } finally { hosts.splice(hosts.indexOf(runner), 1); window.__promptAnswer = null; delete window.__answer['POST /v1/agents/a2/move-host']; v2Ops.clear(); await refresh(false); }
    },
    activityOpRow: async () => {
      const now = Date.now(), iso = (m) => new Date(now - m * 60000).toISOString();
      window.__override['/v1/events'] = [
        { agentId: 'a1', agentName: 'Homework Helper', at: iso(2), event: 'op.done', label: 'Moved to Laptop runner · 3 min',
          op: { id: 'op_a1', kind: 'move-host', status: 'succeeded', summary: 'Moved to Laptop runner', durationMs: 180000, outcome: 'Moved to Laptop runner.',
            steps: [{ at: iso(5), event: 'op.step', label: 'stopped here (step 2 of 10)' }, { at: iso(4), event: 'op.step', label: 'its memory copied in (step 5 of 10)' }, { at: iso(2), event: 'op.done', label: 'Moved to Laptop runner.' }] } },
        { agentId: 'a2', agentName: 'Soccer Schedule', at: iso(20), event: 'op.rolled_back', label: 'Import undone · 1 min',
          op: { id: 'op_a2', kind: 'import', status: 'rolled_back', summary: 'Import undone', durationMs: 60000, outcome: 'Import failed and was rolled back.', steps: [{ at: iso(20), event: 'op.rolled_back', label: 'undone: Import failed and was rolled back.' }] } },
        { agentId: 'a3', agentName: 'Piano Practice', at: iso(30), event: 'op.held', label: 'Move to Laptop runner is waiting for your choice · 2 min',
          op: { id: 'op_a3', kind: 'move-host', status: 'held', summary: 'Move to Laptop runner is waiting for your choice', durationMs: 120000, steps: [] } },
        { id: 7, agentId: 'a1', agentName: 'Homework Helper', at: iso(60), event: 'agent.rebuilt', detail: {} },
      ];
      try {
        await v2LoadActivity(true);
        const rows = [...document.querySelectorAll('#v2ActList .v2actrow')];
        eq('one row per operation, and the other line', rows.length, 4);
        ok('the move reads as one line: ' + rows[0].textContent, rows[0].textContent.includes('Moved to Laptop runner · 3 min'));
        const btn = rows[0].querySelector('button.v2actopbtn');
        ok('it opens with a real button (keyboard: Enter, Space)', !!btn && btn.tagName === 'BUTTON' && btn.getAttribute('aria-expanded') === 'false');
        const list = document.getElementById(btn.getAttribute('aria-controls'));
        ok('its steps are there, closed', !!list && list.hidden && list.querySelectorAll('li').length === 3);
        btn.click();
        ok('opened', btn.getAttribute('aria-expanded') === 'true' && !list.hidden && list.textContent.includes('its memory copied in (step 5 of 10)'));
        await v2LoadActivity(true);
        const again = document.querySelector('#v2ActList button.v2actopbtn[data-op="op_a1"]');
        ok('stays open across a reload', again.getAttribute('aria-expanded') === 'true' && !document.getElementById(again.getAttribute('aria-controls')).hidden);
        again.click();
        ok('closes again', again.getAttribute('aria-expanded') === 'false');
        ok('an undone one in red', !!rows[1].querySelector('.bad') && rows[1].textContent.includes('Import undone'));
        ok('a held one in amber', !!document.querySelectorAll('#v2ActList .v2actrow')[2].querySelector('.warn'));
        ok('a row with nothing to open is not a button', !document.querySelectorAll('#v2ActList .v2actrow')[2].querySelector('button'));
      } finally { delete window.__override['/v1/events']; v2ActOpen.clear(); await v2LoadActivity(true); }
    },
    backupRestoreOtherAccount: async () => {
      const mine = agents.find((x) => x.id === 'a1');
      // Two sets: each restore is of the older one, chosen below the newest (HB-1699).
      const set = (date) => ({ date, hasDb: true, hasKey: true, volumes: [{ name: 'Garden Notes', agentId: 'other-agent' }, { name: mine.name, agentId: 'a1' }] });
      window.__override['/v1/backups'] = { dir: '/backups', keepDays: 7, run: { status: 'idle' }, backups: [set('2026-09-27'), set('2026-09-26')] };
      // An owning account's reply names the operation's kind: the page follows it to its end (HB-1699).
      const op = { id: 'op_mine', agentId: 'a1', kind: 'restore-backup', kindLabel: 'Restore from a backup', title: 'Restoring from the 2026-09-26 backup',
        status: 'running', steps: 4, requestedAt: new Date().toISOString() };
      window.__answer = {
        'POST /v1/backups/restore': [...['running', 'held'].map(status => ({ status: 202, body: { operation: { id: 'op_other', status } } })),
          { status: 202, body: { operation: op } }],
        'GET /v1/operations/op_other': [{ status: 404, body: { error: 'Not found' } }],
        'GET /v1/operations/op_mine': [{ body: { ...op, stepN: 2 } },
          { body: { ...op, status: 'succeeded', stepN: 4, outcome: mine.name + ' is back as it was on 2026-09-26.', finishedAt: new Date().toISOString() } }],
      };
      window.__calls.length = 0;
      /** The Restore beside that agent's name in the set of that date. */
      const restoreOf = (name, date) => until(() => [...document.querySelectorAll('#bkList button')]
        .find((b) => b.textContent === 'Restore' && b.parentElement.querySelector('span')?.textContent.startsWith(name + ' ')
          && b.closest('#bkList > div')?.querySelector('b')?.textContent === date));
      // The page's timed rounds, held from here on: the operation poll's waits (poll()'s `run`, every 2 s), let go one at a
      // time by `round`, and the agent list's (refresh), never let go: the check reads the list by hand, as every check does.
      const nativeSet = window.setTimeout, nativeClear = window.clearTimeout, held = new Map();
      let heldId = -1;
      const holding = () => {
        window.setTimeout = function (fn, ms, ...args) {
          const opWait = Number(ms) === 2000 && fn.name === 'run';
          if (!opWait && !/refresh\(false\)/.test(String(fn))) return nativeSet.call(window, fn, ms, ...args);
          held.set(--heldId, { opWait, run: () => fn(...args) });
          return heldId;
        };
        window.clearTimeout = function (id) { if (!held.delete(id)) nativeClear.call(window, id); };
      };
      const opWaits = () => [...held].filter(([, t]) => t.opWait);
      /** One of the operation poll's waits ends: its round runs to its end, and the next wait is set. */
      const round = async () => {
        const waits = opWaits();
        eq('one wait of the operation poll', waits.length, 1);
        held.delete(waits[0][0]);
        await waits[0][1].run();
      };
      const opReads = () => calls('GET', /\/v1\/operations\/op_mine$/).length;
      try {
        await openAiDlg('backups');
        window.__promptAnswer = 'Garden Notes';
        (await restoreOf('Garden Notes', '2026-09-26')).click();
        await until(() => document.getElementById('toastBox').textContent.includes('Restore started for “Garden Notes” from 2026-09-26.'));
        (await restoreOf('Garden Notes', '2026-09-26')).click();
        await until(() => /held.*agent.s owner.*Alerts/i.test(document.getElementById('toastBox').textContent));
        eq('both posted the other account\'s agent and the older set\'s date', calls('POST', /\/v1\/backups\/restore$/).map((c) => c.body),
          [{ agentId: 'other-agent', date: '2026-09-26' }, { agentId: 'other-agent', date: '2026-09-26' }]);
        ok('the private operation is not followed', !v2Ops.has('op_other'));
        await v2OpTick();
        eq('no owner-only poll', calls('GET', /\/v1\/operations\/op_other$/).length, 0);
        // The owner's own agent: its 202 starts the page's poll of it, whose rounds read it to its end.
        v2Ops.clear();
        holding();
        window.__noAutoPoll = false;
        window.__promptAnswer = mine.name;
        (await restoreOf(mine.name, '2026-09-26')).click();
        await until(() => document.getElementById('toastBox').textContent.includes('Restoring “' + mine.name + '” from 2026-09-26'));
        eq('the owner\'s restore posted its agent and the older set\'s date', calls('POST', /\/v1\/backups\/restore$/).at(-1).body, { agentId: 'a1', date: '2026-09-26' });
        ok('the owner\'s operation is followed', v2Ops.has('op_mine'));
        eq('its poll waits before its first read', [opWaits().length, opReads()], [1, 0]);
        await round();
        eq('read once, still running: followed, its tile on step 2, and the next wait set',
          [opReads(), v2Ops.has('op_mine'), v2Find('a1')?.operation?.stepN, opWaits().length], [1, true, 2, 1]);
        await round();
        await until(() => document.getElementById('toastBox').textContent.includes(mine.name + ' is back as it was on 2026-09-26.'));
        eq('read again, ended: no longer followed', [opReads(), v2Ops.has('op_mine')], [2, false]);
        await round();
        eq('the poll ends with nothing to follow: no read, no wait', [opReads(), opWaits().length, v2OpPoll], [2, 0, null]);
      } finally {
        window.__noAutoPoll = true; window.setTimeout = nativeSet; window.clearTimeout = nativeClear; held.clear(); v2OpPoll?.();
        aiDlg.close(); window.__promptAnswer = null; window.__answer = {}; delete window.__override['/v1/backups']; v2Ops.clear();
      }
    },
    // Recovery readiness (v2.157.0, made-up data): the agent sheet's Recovery row and its guided restore.
    recoveryRow: async () => {
      const ready = { agentId: 'a1', name: 'Homework Helper', hostId: 'h1', status: 'ready', line: 'Recoverable from 2026-10-08 · last drill 2026-10-05 passed',
        latestUsable: { date: '2026-10-08', ageDays: 1, sizeBytes: 2048, complete: true }, leftOut: { count: 0, of: 3, asleep: 0, failed: 0, missing: 0, other: 0 },
        drill: { at: new Date('2026-10-04T22:20:00').toISOString(), day: '2026-10-05', set: '2026-10-05', passed: true, restored: true, checks: ['archive read whole'] },
        restorable: [{ date: '2026-10-08', sizeBytes: 2048, complete: true, drill: 'passed' }, { date: '2026-10-07', sizeBytes: 1024, complete: false, hasDb: false, otherKey: true }] };
      const answer = (over, rest = {}) => ({ agents: [{ ...ready, ...over }], newestSet: '2026-10-08', newestFresh: true, staleDays: 2, canRestore: true, drill: { every: 'off', hours: { from: 5, to: 7 } }, ...rest });
      window.__override['/v1/backups/readiness'] = answer({});
      // It counts restore POSTs: the restore scenarios before it leave theirs in the log.
      window.__calls.length = 0;
      try {
        await v2LoadReadiness(true);
        openV2Agent('a1', 'advanced');
        const row = await until(() => { const r = document.getElementById('v2RecoveryRow'); return r && r.textContent.includes('Recoverable from') ? r : null; });
        ok('the row says it in words: ' + row.textContent.replace(/\s+/g, ' ').slice(0, 120), row.textContent.includes('Recoverable from 2026-10-08 · last drill 2026-10-05 passed'));
        ok('not in the warning colour when ready', !document.getElementById('v2RecoveryLine').classList.contains('warn'));
        const btn = document.getElementById('v2RecoveryBtn');
        ok('a Restore… button', btn && btn.textContent === 'Restore…' && btn.getAttribute('aria-expanded') === 'false');
        btn.click();
        const pick = await until(() => document.querySelector('#v2RecoveryPick input[name="v2RecDate"]') && document.getElementById('v2RecoveryPick'));
        ok('it asked for this agent\'s sets', calls('GET', /\/v1\/backups\/readiness$/).some((c) => c.url.includes('agentId=a1')));
        eq('the newest usable backup is chosen', document.querySelector('#v2RecoveryPick input[name="v2RecDate"]:checked').value, '2026-10-08');
        ok('what each set holds: ' + pick.textContent.replace(/\s+/g, ' ').slice(0, 300), pick.textContent.includes('drill passed') && pick.textContent.includes('a set that was not complete; its own copy is whole'));
        ok('what will be undone', pick.textContent.includes('What is undone: everything it learned or changed since 2026-10-08') && pick.textContent.includes('stay as they are now'));
        // A set made by another install, or under an earlier key, says so beside its date, and only that one (sixth review of HB-0540).
        const labelOf = (date) => [...pick.querySelectorAll('label')].find((l) => l.querySelector('input[value="' + date + '"]'))?.textContent.replace(/\s+/g, ' ') || '';
        ok('the archive-only restore choice names the missing registry', labelOf('2026-10-07').includes('no registry'));
        ok('the other key\'s set is labelled: ' + labelOf('2026-10-07'), labelOf('2026-10-07').includes('made by another install, or under an earlier key'));
        ok('this install\'s own set is not', !labelOf('2026-10-08').includes('another install'));
        const other = [...document.querySelectorAll('#v2RecoveryPick input[name="v2RecDate"]')].find((i) => i.value === '2026-10-07');
        other.checked = true; other.dispatchEvent(new Event('change', { bubbles: true }));
        await until(() => byText('#v2RecoveryPick button', 'Restore from 2026-10-07'));
        ok('the keyboard stays on the choice', document.activeElement && document.activeElement.value === '2026-10-07');
        const focused = document.activeElement;
        const changed = answer({});
        changed.agents.push({ agentId: 'a2', status: 'stale', line: 'Example backup is old.' });
        window.__override['/v1/backups/readiness'] = changed;
        await v2LoadReadinessPaint(true);
        ok('a different agent’s status leaves this restore date focused', document.activeElement === focused && focused.isConnected);
        changed.agents[0].line = 'Recoverable from the selected backup';
        await v2LoadReadinessPaint(true);
        eq('a change to this agent keeps its selected date focused', [document.activeElement.name, document.activeElement.value], ['v2RecDate', '2026-10-07']);
        // The existing typed-name confirm stays: a wrong name restores nothing.
        window.__promptAnswer = 'Homework';
        byText('#v2RecoveryPick button', 'Restore from 2026-10-07').click();
        await until(() => document.getElementById('toastBox').textContent.includes('did not match'));
        eq('no restore on a wrong name', calls('POST', /\/v1\/backups\/restore$/).length, 0);
        ok('the choices stay open after a wrong name', !!byText('#v2RecoveryPick button', 'Restore from 2026-10-07'));
        window.__promptAnswer = 'Homework Helper';
        window.__answer = { 'POST /v1/backups/restore': [{ status: 200, body: { date: '2026-10-07', running: true } }] };
        byText('#v2RecoveryPick button', 'Restore from 2026-10-07').click();
        const post = await until(() => calls('POST', /\/v1\/backups\/restore$/)[0]);
        eq('the restore, with the date chosen', post.body, { agentId: 'a1', date: '2026-10-07' });
        await until(() => !document.getElementById('v2RecoveryPick'));
        // A problem in plain words; someone who does not own the machine cannot restore.
        window.__override['/v1/backups/readiness'] = answer({ status: 'stale', line: 'Its newest backup is from 2026-10-01 (8 days ago) — left out of the last 7 backups: its machine (Laptop runner) was asleep or offline.' }, { canRestore: false });
        await v2ReadinessP;
        await v2LoadReadinessPaint(true); openV2Agent('a1', 'advanced');
        await until(() => document.getElementById('v2RecoveryLine') && document.getElementById('v2RecoveryLine').textContent.includes('8 days ago'));
        ok('the problem in the warning colour', document.getElementById('v2RecoveryLine').classList.contains('warn'));
        ok('no Restore… for someone who does not own the machine', !document.getElementById('v2RecoveryBtn') && document.getElementById('v2RecoveryRow').textContent.includes("Only this machine's owner can restore it"));
      } finally {
        v2Close(); window.__promptAnswer = null; window.__answer = {};
        delete window.__override['/v1/backups/readiness']; v2Readiness = null; v2ReadinessAt = 0;
      }
    },
    // Another install's newer set and this install's own older one: Restore… chooses its own; the other stays listed (eighth review).
    recoveryPicksOwn: async () => {
      const agent = { agentId: 'a1', name: 'Homework Helper', hostId: 'h1', status: 'stale',
        line: 'Its newest backup is from 2026-10-06 (3 days ago). A newer copy made by another install, or under an earlier key, is from 2026-10-09.',
        latestUsable: { date: '2026-10-09', ageDays: 0, sizeBytes: 4096, complete: true, otherKey: true },
        ownLatest: { date: '2026-10-06', ageDays: 3, sizeBytes: 2048, complete: true },
        leftOut: { count: 0, of: 3, asleep: 0, failed: 0, missing: 0, other: 0 },
        restorable: [{ date: '2026-10-09', sizeBytes: 4096, complete: true, otherKey: true }, { date: '2026-10-06', sizeBytes: 2048, complete: true }] };
      const answer = (a) => ({ agents: [a], newestSet: '2026-10-08', newestFresh: true, staleDays: 2, canRestore: true, drill: { every: 'off', hours: { from: 5, to: 7 } } });
      const chosen = () => document.querySelector('#v2RecoveryPick input[name="v2RecDate"]:checked')?.value;
      window.__override['/v1/backups/readiness'] = answer(agent);
      try {
        await v2LoadReadiness(true);
        openV2Agent('a1', 'advanced');
        await until(() => document.getElementById('v2RecoveryLine') && document.getElementById('v2RecoveryLine').textContent.includes('3 days ago'));
        document.getElementById('v2RecoveryBtn').click();
        await until(() => chosen());
        eq('its own set is chosen, not the other install\'s newer one', chosen(), '2026-10-06');
        eq('the other install\'s set is still listed', [...document.querySelectorAll('#v2RecoveryPick input[name="v2RecDate"]')].map((i) => i.value), ['2026-10-09', '2026-10-06']);
        // With none of its own, the other install's is chosen (and restoring from it asks first: backupOtherKey).
        const none = { ...agent, status: 'not covered', line: 'None of this install\'s backups holds it. A copy made by another install, or under an earlier key, is from 2026-10-09.', restorable: [agent.restorable[0]] };
        delete none.ownLatest;
        v2Close();
        window.__override['/v1/backups/readiness'] = answer(none);
        await v2LoadReadiness(true);
        openV2Agent('a1', 'advanced');
        await until(() => document.getElementById('v2RecoveryLine') && document.getElementById('v2RecoveryLine').textContent.includes('None of this install'));
        document.getElementById('v2RecoveryBtn').click();
        await until(() => chosen());
        eq('with none of its own, the other install\'s is chosen', chosen(), '2026-10-09');
      } finally {
        v2Close();
        delete window.__override['/v1/backups/readiness']; v2Readiness = null; v2ReadinessAt = 0;
      }
    },
    // Forty nights kept: the newest 14, then the other 26 one press away, each to be chosen and restored from (HB-2214).
    recoveryOlderNights: async () => {
      const night = (back) => new Date(Date.UTC(2026, 9, 8 - back)).toISOString().slice(0, 10);
      const agent = { agentId: 'a1', name: 'Homework Helper', hostId: 'h1', status: 'ready', line: 'Recoverable from 2026-10-08 · last drill 2026-10-05 passed',
        latestUsable: { date: night(0), ageDays: 1, sizeBytes: 2048, complete: true }, ownLatest: { date: night(0), ageDays: 1, sizeBytes: 2048, complete: true },
        leftOut: { count: 0, of: 7, asleep: 0, failed: 0, missing: 0, other: 0 },
        restorable: Array.from({ length: 40 }, (_, i) => ({ date: night(i), sizeBytes: 2048, complete: true })) };
      const answer = (nights) => ({ agents: [{ ...agent, restorable: agent.restorable.slice(0, nights) }], newestSet: night(0), newestFresh: true, staleDays: 2, canRestore: true, drill: { every: 'off', hours: { from: 5, to: 7 } } });
      const dates = () => [...document.querySelectorAll('#v2RecoveryPick input[name="v2RecDate"]')].map((i) => i.value);
      const open = async (nights) => {
        window.__override['/v1/backups/readiness'] = answer(nights);
        await v2LoadReadiness(true);
        openV2Agent('a1', 'advanced');
        await until(() => document.getElementById('v2RecoveryBtn'));
        document.getElementById('v2RecoveryBtn').click();
        await until(() => dates().length);
      };
      window.__calls.length = 0;
      try {
        await open(40);
        eq('the newest 14 first', dates(), Array.from({ length: 14 }, (_, i) => night(i)));
        const older = byText('#v2RecoveryPick button', 'Show 26 older');
        ok('and it says how many older ones there are', !!older);
        older.focus(); older.click();
        await until(() => dates().length > 14);
        eq('every night kept is a choice', dates(), Array.from({ length: 40 }, (_, i) => night(i)));
        ok('the button has gone, and the keyboard is on the first older night', !byText('#v2RecoveryPick button', 'older') && document.activeElement.value === night(14));
        eq('the choice is still the newest', document.querySelector('#v2RecoveryPick input[name="v2RecDate"]:checked').value, night(0));
        const oldest = [...document.querySelectorAll('#v2RecoveryPick input[name="v2RecDate"]')].at(-1);
        oldest.checked = true; oldest.dispatchEvent(new Event('change', { bubbles: true }));
        const go = await until(() => byText('#v2RecoveryPick button', 'Restore from ' + night(39)));
        eq('they stay shown once one is chosen', dates().length, 40);
        window.__promptAnswer = 'Homework Helper';
        window.__answer = { 'POST /v1/backups/restore': [{ status: 200, body: { date: night(39), running: true } }] };
        go.click();
        eq('the restore is from the oldest night', (await until(() => calls('POST', /\/v1\/backups\/restore$/)[0])).body, { agentId: 'a1', date: night(39) });
        v2Close();
        // No more than 14: nothing to unfold.
        await open(14);
        eq('fourteen nights are all shown', dates().length, 14);
        ok('with no button for older ones', !byText('#v2RecoveryPick button', 'older'));
      } finally {
        v2Close(); window.__promptAnswer = null; window.__answer = {};
        delete window.__override['/v1/backups/readiness']; v2Readiness = null; v2ReadinessAt = 0;
      }
    },
    // The backup folder does not answer (a NAS asleep or off): the setup guide keeps what the last look said, and with
    // nothing known gives the server's words, never "Nothing has been backed up yet" (HB-2215).
    setupGuideSilentBackupFolder: async () => {
      const words = 'The backup folder is not answering, for the test.', silent = { status: 503, body: { error: words } };
      const setup = () => document.getElementById('setup').textContent.replace(/\s+/g, ' ');
      const look = async (answer) => {
        window.__answer = { 'GET /v1/backups': [answer] };
        await loadBackupAge(); setupRedraw();
      };
      try {
        openSetupGuide();
        await look({ body: { backups: [{ date: new Date().toISOString().slice(0, 10), hasDb: true, complete: true, volumes: [] }], missing: [] } });
        ok('a set of today: ' + setup().slice(0, 400), setup().includes('Backups are running'));
        await look(silent);
        ok('the folder is silent, and what was known stands', setup().includes('Backups are running') && !setup().includes(words));
        backupAgeH = null; // a page opened while it is silent
        await look(silent);
        ok('nothing known: the server says why: ' + setup().slice(0, 900), setup().includes(words) && !setup().includes('Nothing has been backed up yet'));
        await look({ body: { backups: [], missing: [] } });
        ok('it answers again, and holds nothing', setup().includes('Nothing has been backed up yet.') && !setup().includes(words));
      } finally {
        window.__answer = {};
        backupAgeH = null; backupIncomplete = false; backupSilent = ''; setupOpen = false; renderSetup();
      }
    },
    // The Latest usable column is this install's own, as the Status reads it; another install's newer copy is named beside it (ninth review).
    readinessTableOwnFirst: async () => {
      window.__override['/v1/backups'] = { dir: '/backups', keepDays: 14, run: { status: 'idle' }, backups: [], missing: [] };
      window.__override['/v1/backups/readiness'] = { newestSet: '2026-10-08', newestFresh: true, staleDays: 2, canRestore: true,
        drill: { every: 'off', hours: { from: 5, to: 7 }, run: { status: 'idle' } },
        agents: [{ agentId: 'a1', name: 'Homework Helper', hostId: 'h1', status: 'stale',
          line: 'Its newest backup is from 2026-10-06 (3 days ago). A newer copy made by another install, or under an earlier key, is from 2026-10-09.',
          latestUsable: { date: '2026-10-09', ageDays: 0, sizeBytes: 4096, complete: true, otherKey: true },
          ownLatest: { date: '2026-10-06', ageDays: 3, sizeBytes: 2048, complete: true },
          leftOut: { count: 1, of: 3, asleep: 0, failed: 1, missing: 0, other: 0 } }] };
      try {
        await openAiDlg('backups');
        const row = await until(() => document.querySelector('#bkReadyTable tbody tr'));
        const cells = [...row.querySelectorAll('td')].map((c) => c.textContent.replace(/\s+/g, ' ').trim());
        eq('its own date, with the other install\'s newer copy beside it', cells[1], '2026-10-06 (3d ago) (a newer copy from another install: 2026-10-09)');
        eq('and the Status that goes with it', cells[4], 'stale');
      } finally {
        clearTimeout(bkDrillTimer); bkDrillTimer = null; aiDlg.close(); window.__answer = {};
        delete window.__override['/v1/backups']; delete window.__override['/v1/backups/readiness']; v2Readiness = null; v2ReadinessAt = 0;
      }
    },
    readinessTable: async () => {
      // A drill's day is the server's, as the backup's is (HB-2196): here it ended at 22:20 the evening before by this browser's clock.
      window.__override['/v1/backups'] = { dir: '/backups', keepDays: 14, run: { status: 'idle' }, backups: [], missing: [] };
      window.__override['/v1/backups/readiness'] = { newestSet: '2026-10-08', newestFresh: true, staleDays: 2, canRestore: true,
        drill: { every: 'weekly', hours: { from: 5, to: 7 }, run: { status: 'idle' }, last: { at: new Date('2026-10-04T22:20:00').toISOString(), day: '2026-10-05', set: '2026-10-05', passed: true, checked: 12, failed: 0, restored: 12, database: 'ok', key: 'ok' } },
        agents: [
          { agentId: 'a1', name: 'Homework Helper', hostId: 'h1', status: 'ready', line: 'Recoverable from 2026-10-08 · last drill 2026-10-05 passed',
            latestUsable: { date: '2026-10-08', ageDays: 1, sizeBytes: 2048, complete: true }, leftOut: { count: 0, of: 3, asleep: 0, failed: 0, missing: 0, other: 0 },
            drill: { at: new Date('2026-10-04T22:20:00').toISOString(), day: '2026-10-05', set: '2026-10-05', passed: true, restored: true, checks: [] } },
          { agentId: 'a2', name: 'Soccer Schedule', hostId: 'h2', runner: { name: 'Laptop runner', reachable: false }, status: 'stale', line: 'Its newest backup is from 2026-10-01 (8 days ago).',
            latestUsable: { date: '2026-10-01', ageDays: 8, sizeBytes: 1024, complete: true }, leftOut: { count: 7, of: 7, asleep: 7, failed: 0, missing: 0, other: 0 } },
        ] };
      window.__answer = { 'POST /v1/backups/drill': [{ status: 200, body: { run: { status: 'running', trigger: 'app' } } }] };
      try {
        await openAiDlg('backups');
        const table = await until(() => document.getElementById('bkReadyTable'));
        const rows = [...table.querySelectorAll('tbody tr')];
        eq('one row per agent', rows.map((r) => r.dataset.agent), ['a1', 'a2']);
        eq('the columns', [...table.querySelectorAll('thead th')].map((t) => t.textContent), ['Agent', 'Latest usable', 'Left out of', 'Last drill', 'Status']);
        const cells = (r) => [...r.querySelectorAll('td')].map((c) => c.textContent.replace(/\s+/g, ' ').trim());
        eq('a ready agent', cells(rows[0]), ['Homework Helper', '2026-10-08 (1d ago)', '—', '2026-10-05 passed', 'ready']);
        eq('one on a runner asleep', cells(rows[1]), ['Soccer Schedule (Laptop runner, not answering)', '2026-10-01 (8d ago)', '7 of 7 (machine asleep)', 'never', 'stale']);
        ok('its status in the warning colour, its line on hover', rows[1].lastElementChild.classList.contains('warn') && rows[1].lastElementChild.title.includes('8 days ago'));
        eq('the drill setting', document.getElementById('bkDrillEvery').value, 'weekly');
        const said = document.getElementById('bkDrill').textContent;
        ok('the last drill and the schedule said: ' + said, said.includes('Last drill 2026-10-05 on the 2026-10-05 backup: passed — 12 agents checked, 12 restored') && said.includes('weekly, between 05:00 and 07:00'));
        const sel = document.getElementById('bkDrillEvery');
        window.__answer['PUT /v1/backups/drill-schedule'] = [{ body: { every: 'off' } }];
        sel.value = 'off'; sel.dispatchEvent(new Event('change', { bubbles: true }));
        const put = await until(() => calls('PUT', /\/v1\/backups\/drill-schedule$/)[0]);
        eq('the setting is saved', put.body, { every: 'off' });
        await until(() => document.getElementById('bkDrillEvery').value === 'weekly'); // read back (the stub still says weekly)
        document.getElementById('bkDrillBtn').click();
        await until(() => calls('POST', /\/v1\/backups\/drill$/).length === 1);
        await until(() => document.getElementById('bkDrillBtn').textContent === 'Drilling…');
        ok('the button waits while it runs', document.getElementById('bkDrillBtn').disabled);
        // HB-0353: a run that failed with no record of its own is said first, in the warning colour, not behind the older pass.
        const drill = window.__override['/v1/backups/readiness'].drill;
        renderDrillRun({ ...drill, run: { status: 'error', startedAt: Date.parse('2026-10-09T05:10:00Z'), trigger: 'app', summary: 'Restoring 12 volumes\nThe newest backup could not be read' } });
        const failed = document.getElementById('bkDrill');
        ok('the failed run first: ' + failed.textContent, failed.textContent.startsWith('The latest restore drill failed: The newest backup could not be read. Before it: Last drill 2026-10-05'));
        eq('in the warning colour', failed.style.color, 'var(--warn)');
        // A run whose own record was written is that record: the pass after it is not called a failure.
        renderDrillRun({ ...drill, run: { status: 'error', startedAt: Date.parse('2026-10-01T05:10:00Z'), trigger: 'app', summary: 'An old failure' } });
        ok('an older failed run is not said: ' + failed.textContent, failed.textContent.startsWith('Last drill 2026-10-05') && !failed.textContent.includes('old failure') && failed.style.color === '');
      } finally {
        clearTimeout(bkDrillTimer); bkDrillTimer = null; aiDlg.close(); window.__answer = {};
        delete window.__override['/v1/backups']; delete window.__override['/v1/backups/readiness']; v2Readiness = null; v2ReadinessAt = 0;
      }
    },
    recoveryAlert: async () => {
      // An agent the fresh newest set left out (2+ days without a usable copy) is under Alerts on its own
      // tile; the machine's alert no longer names it (the fold), and a failed drill is the machine's.
      const today = new Date().toISOString().slice(0, 10);
      window.__override['/v1/hosts'] = [{ id: 'h1', name: 'This machine', kind: 'local', hostname: 'home-box', agentCount: 12 }];
      window.__override['/v1/runtime'] = { imageVersion: '2026.9.6', upgradeAvailable: false };
      window.__override['/v1/backups'] = { backups: [{ date: today, hasKey: true, hasDb: true, complete: true, sizeBytes: 1024, volumes: [] }], keepDays: 14,
        missing: [{ agentId: 'a2', name: 'Soccer Schedule', host: 'Laptop runner' }, { agentId: 'b9', name: 'Garden Planner', host: 'Laptop runner' }] };
      window.__override['/v1/backups/readiness'] = { newestSet: today, newestFresh: true, staleDays: 2, canRestore: true,
        drill: { every: 'off', hours: { from: 5, to: 7 }, run: { status: 'idle' }, last: { at: new Date(Date.parse(today + 'T00:00:00') - 6000_000).toISOString(), day: today, set: today, passed: false, checked: 12, failed: 1, restored: 11, database: 'ok', key: 'ok' } },
        agents: [{ agentId: 'a2', name: 'Soccer Schedule', hostId: 'h2', status: 'stale', line: 'Its newest backup is from 2026-10-01 (8 days ago).',
          latestUsable: { date: '2026-10-01', ageDays: 8, sizeBytes: 1024, complete: true }, leftOut: { count: 7, of: 7, asleep: 7, failed: 0, missing: 0, other: 0 },
          alert: { key: 'recovery:2026-10-01', why: 'Its newest backup is from 2026-10-01 (8 days ago) (its settings → Advanced → Recovery)' } }] };
      const owner = myAccount.hostOwner; myAccount.hostOwner = true;
      try {
        await v2LoadReadiness(true); await v2LoadMachine(true); renderV2();
        const a2 = agents.find((a) => a.id === 'a2');
        const mine = agentAttention(a2).find((x) => x.key === 'recovery:2026-10-01');
        ok('the agent carries its own alert', mine && mine.why.includes('8 days ago'));
        ok('its tile is under Alerts: ' + v2Status(a2).label, v2Status(a2).label === 'Worth a look');
        const mgr = agents.find((a) => a.ops);
        const machine = agentAttention(mgr).filter((x) => x.icon === '💾').map((x) => x.why).join(' | ');
        ok('the machine alert still names the other left-out agent: ' + machine, machine.includes('Garden Planner (on Laptop runner) not in it'));
        ok('but not the one with its own alert (the fold): ' + machine, !machine.includes('Soccer Schedule'));
        ok('a failed drill is the machine\'s alert', machine.includes('the last restore drill (' + today + ') failed'));
        ok('the machine line still lists both', document.getElementById('v2Machine').textContent.includes('Soccer Schedule'));
      } finally {
        myAccount.hostOwner = owner;
        for (const k of ['/v1/hosts', '/v1/backups', '/v1/runtime', '/v1/backups/readiness']) delete window.__override[k];
        v2Readiness = null; v2ReadinessAt = 0; v2MachineInfo = null; v2PaintMachine(); await refresh(false);
      }
    },
    moveNotStarted: async () => {
      // A move undone whose source did not start: stopped with a reason, on the tile, in Alerts and on its page (HB-0416).
      const reason = 'The move to Spare Box failed, and it did not start again on This machine. It is stopped there: press Start, or Rebuild if it will not start.';
      try {
        await withAgents((a) => a.id === 'a1' ? { ...a, state: 'STOPPED', stateReason: reason } : undefined);
        const a = agents.find((x) => x.id === 'a1');
        eq('the first of its alerts', agentAttention(a)[0].key, 'not-started');
        eq('its alert says what happened', agentAttention(a)[0].why, reason);
        const st = v2Status(a);
        eq('its status', st.label, 'Stopped: it did not start again');
        ok('blocked, not plain stopped', st.cls === 'blocked');
        v2SetView('attention'); await sleep(50);
        const groups = [...document.querySelectorAll('#v2groups .v2group')];
        const bin = groups.find((g) => g.querySelector('h3')?.textContent.includes('Failed'));
        ok('in the Alerts view, among the failed', !!bin && bin.textContent.includes(a.name));
        // Cleared: it goes, and its status is plain Stopped; a next state change is a new thing.
        a.attentionAck = attentionFingerprint(a);
        ok('cleared from Alerts', attentionCleared(a));
        eq('cleared, plain stopped', v2Status(a).label, 'Stopped');
        a.attentionAck = undefined;
        // Running again: the reason is gone with the state (Store.setAgentState).
        await withAgents((x) => x.id === 'a1' ? { ...x, state: 'RUNNING', stateReason: undefined } : undefined);
        const up = agents.find((x) => x.id === 'a1');
        ok('running again: no alert for it', !agentAttention(up).some((x) => x.key === 'not-started'));
        // A plain Stop has no reason, and no alert.
        await withAgents((x) => x.id === 'a1' ? { ...x, state: 'STOPPED', stateReason: undefined } : undefined);
        const plain = agents.find((x) => x.id === 'a1');
        ok('a plain stop: no alert', !agentAttention(plain).some((x) => x.key === 'not-started'));
        eq('a plain stop reads Stopped', v2Status(plain).label, 'Stopped');
        // Not yours: nothing about another's machines.
        await withAgents((x) => x.id === 'a1' ? { ...x, state: 'STOPPED', stateReason: reason, role: 'member', foreign: true } : undefined);
        const theirs = agents.find((x) => x.id === 'a1');
        ok('not yours: no alert', !agentAttention(theirs).some((x) => x.key === 'not-started'));
      } finally { await agentsCleanup(); }
    },
    alertsOrder: async () => {
      // Alerts, most urgent first: an operation held for a choice, then failures; it was ordered by
      // the bins' emoji, which put "⚠ Alerts" above "❌ Failed" and Knocking near the end (2026-10-09).
      const held = { id: 'op_h1', agentId: 'a3', kind: 'move-host', kindLabel: 'Move to another machine', status: 'held', outcome: 'The move was interrupted.',
        recovery: { actions: [{ action: 'put-back', label: 'Put it back on This machine' }] }, updatedAt: new Date().toISOString() };
      try {
        await withAgents((a) => a.id === 'a1' ? { ...a, state: 'FAILED', stateReason: 'made-up failure' }
          : a.id === 'a2' ? { ...a, rebuild: { level: 'required', reasons: ['a made-up reason'] } }
          : a.id === 'a3' ? { ...a, state: 'STOPPED', operation: held } : undefined);
        v2SetView('attention'); await sleep(50);
        const heads = [...document.querySelectorAll('#v2groups .v2group h3')].map((h) => h.textContent.trim());
        const at = (w) => heads.findIndex((h) => h.includes(w));
        ok('held for a choice comes first: ' + heads.join(' | '), at('Waiting for your choice') === 0);
        ok('then failed, then to rebuild: ' + heads.join(' | '), at('Failed') === 1 && at('To rebuild') > at('Failed'));
        ok('Fine last of the bins: ' + heads.join(' | '), at('Fine') > at('To rebuild'));
        const first = document.querySelector('#v2groups .v2group');
        ok('no Clear button on the held bin (it cannot be cleared)', !first.querySelector('button[aria-label="Clear from Alerts"]'));
        // Its sheet: the choice first among what is wrong.
        const a = agents.find((x) => x.id === 'a3');
        eq('first of its alerts', agentAttention(a)[0].key, 'op:op_h1');
      } finally { await agentsCleanup(); }
    },
  });
