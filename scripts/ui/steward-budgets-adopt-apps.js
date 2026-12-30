  // ---- The token steward: the manager's star and ring, and a stuck loop under Alerts (made-up data) ----
  const withAgents = async (patch) => {
    const list = await (await fetch('/v1/agents')).json();
    window.__override['/v1/agents'] = list.map((a) => patch(a) ?? a);
    await refresh(false);
  };
  const agentsCleanup = async () => { delete window.__override['/v1/agents']; v2SetView('group'); await refresh(false); };
  Object.assign(T, {
    opsStar: async () => {
      try {
        // Every other mark on the manager's tile at once: unread, quiet-for, three chat apps, a cost chip.
        await withAgents((a) => a.ops ? { ...a, unread: true, lastActiveAt: new Date(Date.now() - 5 * 3600e3).toISOString(), botUsername: 'HbBot', deepLink: 'https://t.me/x', webOnly: false,
          otherChannels: [{ kind: 'discord', displayName: '@hb' }, { kind: 'slack', displayName: '@hb' }] } : undefined);
        const ops = tile('Hatchabot');
        const stars = [...document.querySelectorAll('#v2groups .v2star')];
        eq('one star, on the Hatchabot tile only', stars.length, 1);
        ok('the star is the manager\'s', ops.contains(stars[0]));
        const ic = ops.querySelector('.v2ic');
        ok('its icon has the ring', ic.classList.contains('v2ic-ops'));
        ok('no other tile has it', document.querySelectorAll('#v2groups .v2ic-ops').length === 1);
        const cs = getComputedStyle(ic), plain = getComputedStyle(tile('Meal Planner').querySelector('.v2ic'));
        ok('a stronger edge than other tiles: ' + cs.borderTopWidth + ' vs ' + plain.borderTopWidth, parseFloat(cs.borderTopWidth) > parseFloat(plain.borderTopWidth));
        ok('a different edge colour', cs.borderTopColor !== plain.borderTopColor);
        // The middle of the left edge, clear of every other mark.
        const r = stars[0].getBoundingClientRect(), box = ic.getBoundingClientRect();
        ok('on the left edge', r.left < box.left && r.right > box.left);
        ok('in its middle', Math.abs((r.top + r.bottom) / 2 - (box.top + box.bottom) / 2) < 2);
        const hit = (a, b) => !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
        const marks = [...ic.querySelectorAll('.v2unread, .v2idle, .v2cost, .v2badge, .v2tg')];
        ok('the other marks are there: ' + marks.length, ic.querySelector('.v2unread') && ic.querySelector('.v2idle') && ic.querySelectorAll('.v2tg').length === 3);
        for (const m of marks) ok('the star clears ' + m.className, !hit(r, m.getBoundingClientRect()));
        ok('says what it is', stars[0].getAttribute('title') === 'Hatchabot — supervises your agents\u2019 AI use');
        ok('and so does the tile, out loud', ops.getAttribute('aria-label').includes('Hatchabot — supervises your agents\u2019 AI use'));
        ok('the tooltip says it', tipText('Hatchabot').includes('Hatchabot — supervises your agents\u2019 AI use'));
        ok('another tile\'s tooltip does not', !tipText('Meal Planner').includes('supervises'));
        // Dark theme: the ring is its own token there too.
        document.documentElement.setAttribute('data-theme', 'dark');
        const dark = getComputedStyle(ic).borderTopColor;
        document.documentElement.setAttribute('data-theme', 'light');
        ok('the ring has a dark-theme colour: ' + dark, dark && dark !== 'rgba(0, 0, 0, 0)');
        eq('every view: the star stays', (v2SetView('cost'), document.querySelectorAll('#v2groups .v2star').length), 1);
      } finally { await agentsCleanup(); }
    },
    stuckNeedsYou: async () => {
      try {
        const text = 'Stuck: Telegram message retried 12 times since 08:19 — compacting a 446K conversation takes longer than the 5-minute limit';
        await withAgents((a) => a.name === 'Stock Watcher' ? { ...a, stuck: [{ id: 'ti_1', kind: 'channel-retry', text, fix: 'Have Hatchabot compact it keeping the last 200 lines.' }] } : undefined);
        const t = tile('Stock Watcher');
        ok('the tile is marked stuck', t.classList.contains('v2st-blocked') && t.querySelector('.v2badge')?.textContent === '🔁');
        ok('its label says so', t.getAttribute('aria-label').includes('Stuck in a loop'));
        const tip = tipText('Stock Watcher');
        ok('the tooltip has the incident and the fix: ' + tip.slice(0, 120), tip.includes(text) && tip.includes('Fix: Have Hatchabot compact it'));
        if (!v2Recent) v2Recent = new Map();
        eq('said once, not again as the last line', tipText('Stock Watcher').split(text).length - 1, 1);
        byText('.v2views button', 'Alerts').click(); await sleep(50);
        const sec = [...document.querySelectorAll('#v2groups .v2group')].find((g) => g.querySelector('h3').textContent.includes('Alerts'));
        ok('a Alerts section', !!sec);
        ok('the stuck agent is in it', [...sec.querySelectorAll('.v2agent .v2name')].some((n) => n.textContent === 'Stock Watcher'));
        eq('nobody else is', [...sec.querySelectorAll('.v2agent .v2name')].map((n) => n.textContent), ['Stock Watcher']);
        // Cleared from Alerts by the owner: the same incident stays cleared; a new one comes back.
        const a = agents.find((x) => x.name === 'Stock Watcher');
        ok('the clear key names the incident', attentionFingerprint(a).includes('stuck:ti_1'));
        delete window.__override['/v1/agents'];
        await withAgents((x) => x.name === 'Stock Watcher' ? { ...x, stuck: [{ id: 'ti_2', kind: 'task-failing', text: 'Scheduled task "Prices" failed 3 runs in a row' }] } : undefined);
        ok('a new incident is a new key', attentionFingerprint(agents.find((x) => x.name === 'Stock Watcher')).includes('stuck:ti_2'));
        // Cleared by the owner: the flag is gone — not a lingering "Cleared" group, no 🔁 on the tile (2026-10-04).
        { const x = agents.find((y) => y.name === 'Stock Watcher'); x.attentionAck = attentionFingerprint(x); renderV2(); await sleep(30);
          ok('cleared: no 🔁 on its tile', !tile('Stock Watcher').classList.contains('v2st-blocked'));
          ok('cleared: no "Cleared" group', ![...document.querySelectorAll('#v2groups .v2ghead h3')].some((h) => h.textContent.includes('Cleared')));
          x.attentionAck = undefined; }
        // Gone: off Alerts and back to normal.
        delete window.__override['/v1/agents']; await refresh(false);
        ok('back to normal', !tile('Stock Watcher').classList.contains('v2st-blocked'));
      } finally { await agentsCleanup(); }
    },
    // Budgets (budgets.ts): a paused agent, an 80% line, the Usage tab's row and Settings → Budgets (made-up figures).
    budgets: async () => {
      scenarioReply('PUT /v1/budgets/machine', ({ usd, atLimit = 'warn' }) => ({
        spent: 240, lastMonth: 310, ...(usd === null ? {} : { budget: { scope: 'machine', usd, atLimit, month, spent: 240,
          pct: Math.round(24000 / usd), level: 240 >= usd ? 100 : 240 >= usd * 0.8 ? 80 : 0, resetsOn: 'next 1st' } }),
        message: 'Machine budget saved.',
      }));
      budgetReply('a4');
      spendAlertReply('a4');
      const month = new Date().toISOString().slice(0, 7);
      try {
        await withAgents((a) => a.name === 'Stock Watcher' ? { ...a, state: 'STOPPED', budget: { scope: a.id, usd: 20, atLimit: 'pause', month, spent: 23.5, pct: 118, level: 100, resetsOn: 'next 1st', paused: { at: new Date().toISOString() }, line: 'Paused: it used its $20 budget for this month ($23.50). It starts again on the 1st — or raise the budget, or start it now' } }
          : a.name === 'Meal Planner' ? { ...a, budget: { scope: a.id, usd: 50, atLimit: 'warn', month, spent: 41.1, pct: 82, level: 80, resetsOn: 'next 1st', line: 'Used 82% of its $50 budget for this month ($41.10)' } } : undefined);
        const t = tile('Stock Watcher');
        ok('the paused tile says why: ' + t.getAttribute('aria-label'), t.getAttribute('aria-label').includes('monthly budget is used up'));
        ok('its tooltip has the line', tipText('Stock Watcher').includes('Paused: it used its $20 budget'));
        ok('the 80% line is not an Alert (it is a Recommended item now)', !agentAttention(agents.find((x) => x.name === 'Meal Planner')).some((x) => x.key.startsWith('budget:')));
        ok('a budget at 100% is, and links to its item', agentAttention(agents.find((x) => x.name === 'Stock Watcher')).find((x) => x.key.startsWith('budget:'))?.rec === 'budget:' + agents.find((x) => x.name === 'Stock Watcher').id);
        await withAgents((a) => a.name === 'Grocery Runner' ? { ...a, spendStep: { every: 100, month, spent: 212, passed: 2, next: 300, line: 'Spent $212.00 in this month — you hear every $100 (next at $300)' } } : undefined);
        ok('a step passed is not an Alert: the owner asked for that information, and its message says it', !agentAttention(agents.find((x) => x.name === 'Grocery Runner')).some((x) => x.key.startsWith('step:')));
        delete window.__override['/v1/agents'];
        await withAgents((a) => a.name === 'Stock Watcher' ? { ...a, state: 'STOPPED', budget: { scope: a.id, usd: 20, atLimit: 'pause', month, spent: 23.5, pct: 118, level: 100, resetsOn: 'next 1st', paused: { at: new Date().toISOString() }, line: 'Paused: it used its $20 budget for this month ($23.50). It starts again on the 1st — or raise the budget, or start it now' } }
          : a.name === 'Meal Planner' ? { ...a, budget: { scope: a.id, usd: 50, atLimit: 'warn', month, spent: 41.1, pct: 82, level: 80, resetsOn: 'next 1st', line: 'Used 82% of its $50 budget for this month ($41.10)' } } : undefined);
        byText('.v2views button', 'Alerts').click(); await sleep(50);
        const sec = [...document.querySelectorAll('#v2groups .v2group')].find((g) => g.querySelector('h3').textContent.includes('Alerts'));
        const names = [...sec.querySelectorAll('.v2agent .v2name')].map((n) => n.textContent);
        ok('the paused one is under Alerts, the 80% one is not: ' + names, names.includes('Stock Watcher') && !names.includes('Meal Planner'));
        const meal = agents.find((x) => x.name === 'Meal Planner');
        ok('the clear key names month, level and amount', attentionFingerprint(agents.find((x) => x.name === 'Stock Watcher')).includes('budget:' + month + ':100:20:p'));
        // The Usage tab: its budget, set in place.
        window.__override['/v1/budgets'] = { month, tz: 'UTC', agents: [
          { id: meal.id, name: 'Meal Planner', state: 'RUNNING', billing: 'api', spent: 41.1, lastMonth: 38, monthlyNow: 52, suggested: 75, budget: meal.budget },
          { id: 'zz', name: 'Errand Runner', state: 'RUNNING', billing: 'plan', spent: 3, lastMonth: 4, monthlyNow: 4, suggested: 5 },
        ], machine: { spent: 240, lastMonth: 310 } };
        openV2Agent(meal.id, 'usage');
        const input = await until(() => document.getElementById('bgUsd_' + meal.id));
        eq('the row shows its budget', input.value, '50');
        // Two lines, not a word a line (2026-10-25): each label beside its boxes, the menu its own size.
        const mid = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
        const stepIn = document.getElementById('bgStep_' + meal.id), atSel = document.getElementById('bgAt_' + meal.id);
        const stepSave = stepIn.closest('.bg-form').querySelector('button'), limitSave = input.closest('.bg-form').querySelector('button');
        const bgLabel = (t) => [...document.querySelectorAll('#v2BudgetRow .bg-rows > .sub')].find((s) => s.textContent === t);
        ok('"Tell me", its box and its Save on one line', Math.abs(mid(bgLabel('Tell me')) - mid(stepIn)) < 10 && Math.abs(mid(stepIn) - mid(stepSave)) < 10);
        ok('"Limit", its box, the menu and Save on one line', Math.abs(mid(bgLabel('Limit')) - mid(input)) < 10 && Math.abs(mid(input) - mid(atSel)) < 10 && Math.abs(mid(atSel) - mid(limitSave)) < 10);
        ok('the menu is its own size: ' + Math.round(atSel.getBoundingClientRect().width), atSel.getBoundingClientRect().width < 220);
        input.value = '60'; document.getElementById('bgAt_' + meal.id).value = 'pause';
        const mark = window.__calls.length;
        document.getElementById('bgUsd_' + meal.id).closest('.bg-form').querySelector('button').click();
        const put = await until(() => window.__calls.slice(mark).find((c) => c.method === 'PUT' && c.path === '/v1/agents/' + meal.id + '/budget'));
        eq('saved as asked', put.body, { usd: 60, atLimit: 'pause' });
        // "Tell me every $…", in the same row.
        document.getElementById('bgStep_' + meal.id).value = '25';
        document.getElementById('bgStep_' + meal.id).closest('.bg-form').querySelector('button').click();
        const step = await until(() => window.__calls.slice(mark).find((c) => c.method === 'PUT' && c.path === '/v1/agents/' + meal.id + '/spend-alert'));
        eq('the step saved', step.body, { every: 25 });
        v2Close();
        // Settings → AI sources → Budgets: every agent, and the machine's own row for its owner.
        openBudgets();
        const body = await until(() => document.querySelector('#budgetsBody table') && document.getElementById('budgetsBody'));
        ok('the machine row', body.textContent.includes('This whole Hatchabot') && document.getElementById('bgUsd_machine'));
        ok('a plan agent is marked', body.textContent.includes('Errand Runner (plan)'));
        ok('a suggestion as the placeholder', document.getElementById('bgUsd_zz').placeholder === 'e.g. 5');
        document.getElementById('bgUsd_zz').value = '';
        const mark2 = window.__calls.length;
        document.getElementById('bgUsd_machine').value = '400';
        document.getElementById('bgUsd_machine').closest('.bg-form').querySelector('button').click();
        await until(() => window.__calls.slice(mark2).some((c) => c.method === 'PUT' && c.path === '/v1/budgets/machine' && c.body.usd === 400));
        ok('the machine has a step too', !!document.getElementById('bgStep_machine'));
        // The same agent, edited here after its Usage tab was open: its row is
        // on the page twice, and Save must take this row's values, not the
        // sheet's stale copy (deep review, 2026-10-09).
        const rowInput = [...document.querySelectorAll('#budgetsBody [id="bgUsd_' + meal.id + '"]')][0];
        ok('the agent\'s row is here too', !!rowInput);
        rowInput.value = '100';
        rowInput.parentElement.querySelector('[id="bgAt_' + meal.id + '"]').value = 'cheaper';
        const mark3 = window.__calls.length;
        rowInput.parentElement.querySelector('button').click();
        const put3 = await until(() => window.__calls.slice(mark3).find((c) => c.method === 'PUT' && c.path === '/v1/agents/' + meal.id + '/budget'));
        eq('this row\'s values are saved, not the sheet\'s', put3.body, { usd: 100, atLimit: 'cheaper' });
        // A model with no known price: never a bare $0.00, and the limit says it cannot be enforced (HB-0402).
        window.__override['/v1/budgets'] = { month, tz: 'UTC', agents: [
          { id: 'np', name: 'Pantry Check', state: 'RUNNING', billing: 'api', spent: 0, lastMonth: 0, monthlyNow: 0, suggested: 5,
            unpriced: { model: 'gpt-made-up-1', month: 6000000, last: 0, rate: true }, priceNote: 'No price known for gpt-made-up-1, so what it costs cannot be measured in dollars: a limit or "Tell me every $…" cannot be enforced on it.',
            budget: { scope: 'np', usd: 50, atLimit: 'pause', month, spent: 0, pct: 0, level: 0, resetsOn: 'next 1st' } },
          { id: 'pp', name: 'Shared Lists', state: 'RUNNING', billing: 'api', spent: 4, lastMonth: 3, monthlyNow: 6, suggested: 10,
            unpriced: { month: 7000, last: 0, rate: false }, priceNote: '7,000 tokens this month ran on a model with no price known and are not counted: a limit or "Tell me every $…" sees only the rest.' },
          { id: 'zz', name: 'Errand Runner', state: 'RUNNING', billing: 'plan', spent: 3, lastMonth: 4, monthlyNow: 4, suggested: 5 },
        ], machine: { spent: 7, lastMonth: 7, priceNote: '2 agents on this machine use models with no price known: this total leaves that spend out, so a limit or "Tell me every $…" here cannot count it.' } };
        await loadBudgets();
        const bgCells = (name) => [...document.querySelectorAll('#budgetsBody tbody tr')].find((tr) => tr.textContent.includes(name)).querySelectorAll('td');
        const np = bgCells('Pantry Check');
        eq('no bare $0.00 this month', np[1].textContent.trim(), 'no price known');
        eq('nor a month now', np[3].textContent.trim(), 'no price known');
        eq('last month it ran nothing unpriced: $0.00 is true', np[2].textContent.trim(), '$0.00');
        ok('the limit says it cannot be enforced', np[5].textContent.includes('cannot be enforced'));
        ok('and does not read "$0.00 of $50" as if it were watching', !np[5].textContent.includes('$0.00 of'));
        eq('nothing suggested for a limit it could not keep', document.getElementById('bgUsd_np').placeholder, 'none');
        const pp = bgCells('Shared Lists');
        eq('part priced: the dollars and that more is unknown', pp[1].textContent.replace(/\s+/g, ' ').trim(), '$4.00 + no price known');
        ok('and says what is not counted', pp[5].textContent.includes('not counted'));
        eq('a priced agent is as before', bgCells('Errand Runner')[1].textContent.trim(), '$3.00');
        ok('the machine says what its total leaves out', document.getElementById('budgetsBody').textContent.includes('2 agents on this machine'));
        // No chat reaches the owner: an armed alarm says no message will come; one not set says nothing yet (HB-0403).
        const NO_CHAT = 'No chat app can reach you for this, so no message will come.';
        window.__override['/v1/budgets'] = { month, tz: 'UTC', agents: [
          { id: 'ar', name: 'Armed Watcher', state: 'RUNNING', billing: 'api', spent: 4, lastMonth: 3, monthlyNow: 6, suggested: 10, chatNote: NO_CHAT, alertEvery: { every: 5, month, spent: 4, passed: 0, next: 5 } },
          { id: 'un', name: 'Unarmed Helper', state: 'RUNNING', billing: 'api', spent: 1, lastMonth: 1, monthlyNow: 1, suggested: 5, chatNote: NO_CHAT },
          { id: 'te', name: 'Told Helper', state: 'RUNNING', billing: 'api', spent: 1, lastMonth: 1, monthlyNow: 1, suggested: 5, alertEvery: { every: 5, month, spent: 1, passed: 0, next: 5 } },
        ], machine: { spent: 6, lastMonth: 5, chatNote: NO_CHAT, budget: { scope: 'machine', usd: 100, atLimit: 'warn', month, spent: 6, pct: 6, level: 0, resetsOn: 'next 1st' } } };
        await loadBudgets();
        ok('an armed alarm says no message will come', bgCells('Armed Watcher')[5].textContent.includes(NO_CHAT));
        ok('no alarm set, no note', !bgCells('Unarmed Helper')[5].textContent.includes(NO_CHAT));
        ok('an owner a chat reaches sees no note', !bgCells('Told Helper')[5].textContent.includes(NO_CHAT));
        ok('the machine row says it too', document.querySelector('#budgetsBody .pair').textContent.includes(NO_CHAT));
        aiDlg.close();
      } finally { if (typeof aiDlg !== 'undefined' && aiDlg.open) aiDlg.close(); delete window.__override['/v1/budgets']; await agentsCleanup(); }
    },
    // HB-0460: Budgets' help says what each does since v2.158.0: a step passed is a message and the tile's tooltip, not a
    // line under Alerts; a limit's 80% is a Usage → Recommended item before mid-month, and only 100% is under Alerts.
    budgetsHelpSaysWhatAStepDoes: async () => {
      const month = new Date().toISOString().slice(0, 7);
      try {
        window.__override['/v1/budgets'] = { month, tz: 'UTC', agents: [
          { id: 'zz', name: 'Errand Runner', state: 'RUNNING', billing: 'api', spent: 3, lastMonth: 4, monthlyNow: 4, suggested: 5 },
        ], machine: { spent: 3, lastMonth: 4 } };
        openBudgets();
        const note = (await until(() => document.querySelector('#budgetsBody .mp-note'))).textContent.replace(/\s+/g, ' ');
        const step = note.slice(note.indexOf('Tell me every $…:'), note.indexOf('A model with no known price'));
        const limit = note.slice(note.indexOf('Monthly limit:'), note.indexOf('Cheaper model'));
        ok('a step promises no line under Alerts: ' + step, step && !/Alerts/.test(step));
        ok('a step is a message, and the tile\'s tooltip: ' + step, /a message/.test(step) && /tooltip/.test(step));
        ok('a limit: 80% under Usage → Recommended, 100% under Alerts: ' + limit,
          /80%/.test(limit) && /Usage → Recommended/.test(limit) && /100%[^.]*under Alerts/.test(limit) && !/80%[^.;]*under Alerts/.test(limit));
        // The worker's own rules (src/orchestrator/usage/budgets.ts): 80% is Recommended only before the month's middle; a
        // pass that finds both 80% and 100% passed tells the 100% alone; steps passed within the hour are one message.
        ok('80% is Recommended only until mid-month: ' + limit, /past 80%, it is under Usage → Recommended until mid-month/.test(limit));
        ok('passing 80% and 100% between two checks: the 100% message alone: ' + limit, /passes both between two checks gets the 100% message alone/.test(limit));
        ok('steps passed within the hour: one message, with the latest total: ' + step, /at most one an hour per agent, so steps passed within the hour come as one message with the latest total/.test(step));
      } finally { if (typeof aiDlg !== 'undefined' && aiDlg.open) aiDlg.close(); delete window.__override['/v1/budgets']; }
    },
    // A budget pause of a month that is over, whose start on the 1st failed: still paused on its tile and in Alerts, with no Recommended item to raise (HB-1011).
    budgetPauseOwed: async () => {
      const month = new Date().toISOString().slice(0, 7);
      const OWED = "Its budget's pause ended on November 1, but it could not be started yet: Hatchabot tries again each pass, or start it now. It used $23.50 in October";
      const MOWED = "Its pause for this Hatchabot's budget ended on November 1, but it could not be started yet: Hatchabot tries again each pass, or start it now. This Hatchabot used $240 in October";
      try {
        await withAgents((a) => a.name === 'Stock Watcher' ? { ...a, state: 'STOPPED', budget: { scope: a.id, usd: 20, atLimit: 'pause', month, spent: 0, pct: 0, level: 0, resetsOn: 'next 1st', paused: { at: new Date().toISOString(), ended: { month: '2026-10', spent: 23.5, on: 'November 1' } }, line: OWED } }
          : a.name === 'Meal Planner' ? { ...a, state: 'STOPPED', budgetPaused: { scope: 'machine', at: new Date().toISOString(), ended: { month: '2026-10', spent: 240, on: 'November 1' }, line: MOWED } } : undefined);
        const t = tile('Stock Watcher');
        ok('the tile says its pause has ended but it is not started yet: ' + t.getAttribute('aria-label'), t.getAttribute('aria-label').includes("its budget's pause has ended, but it could not be started yet"));
        ok('its tooltip has the line', tipText('Stock Watcher').includes(OWED));
        const own = agentAttention(agents.find((x) => x.name === 'Stock Watcher')).find((x) => x.key.startsWith('budget-owed:'));
        ok('an Alert, with the line and no Recommended item', !!own && own.why === OWED && !own.rec);
        ok('the machine one says so on its tile too', tile('Meal Planner').getAttribute('aria-label').includes("its budget's pause has ended"));
        const mach = agentAttention(agents.find((x) => x.name === 'Meal Planner')).find((x) => x.key.startsWith('mbudget-pause:'));
        eq('the machine one\'s Alert is its line', mach?.why, MOWED);
      } finally { await agentsCleanup(); }
    },
    // Moved to a cheaper model by this Hatchabot's budget: an Alert on its tile, worded for whoever can raise that budget, and not a pause (HB-1422).
    machineBudgetCheaper: async () => {
      const owner = myAccount.hostOwner;
      const said = () => agentAttention(agents.find((x) => x.name === 'Meal Planner')).find((x) => x.key.startsWith('mbudget-cheaper:'))?.why;
      try {
        await withAgents((a) => a.name === 'Meal Planner' ? { ...a, budgetCheaper: { scope: 'machine', to: 'anthropic/claude-haiku-4-5', until: 'December 1' } } : undefined);
        myAccount.hostOwner = true;
        eq('the machine owner can raise it', said(), "On claude-haiku-4-5 until December 1: this Hatchabot's monthly budget moved it — raise that budget to switch back now");
        ok('on its tile: ' + tipText('Meal Planner'), tipText('Meal Planner').includes("On claude-haiku-4-5 until December 1: this Hatchabot's monthly budget moved it"));
        ok('not said to be paused: ' + tile('Meal Planner').getAttribute('aria-label'), !/paused/i.test(tile('Meal Planner').getAttribute('aria-label')));
        myAccount.hostOwner = false;
        eq("an owner who cannot raise it is told who can", said(), "On claude-haiku-4-5 until December 1: this Hatchabot's monthly budget moved it — ask the machine's owner");
        ok('none on an agent it did not move', !agentAttention(agents.find((x) => x.name === 'Stock Watcher')).some((x) => x.key.startsWith('mbudget-cheaper:')));
        // On its class's own model (the cheaper one): nothing to switch back to, only that it is over (HB-1477 review).
        myAccount.hostOwner = true;
        await withAgents((a) => a.name === 'Meal Planner' ? { ...a, budgetCheaper: { scope: 'machine', to: 'claude-haiku-4-5', classModel: true } } : undefined);
        eq("on its class's model", said(), "On claude-haiku-4-5, its class's model: this Hatchabot is over its monthly budget");
        const own = { month: '2026-11', level: 100, usd: 20, spent: 25, pct: 125, resetsOn: 'December 1', downgraded: { at: '2026-11-20T10:00:00Z', to: 'claude-haiku-4-5', classModel: true } };
        const cell = document.createElement('div'); cell.innerHTML = bgState(own);
        eq("its budget's cell", cell.textContent, "$25.00 of $20.00 (125%) · on claude-haiku-4-5, its class's model");
        cell.innerHTML = bgState({ ...own, downgraded: { ...own.downgraded, classModel: undefined } });
        eq('a switch it comes back from keeps its day', cell.textContent, '$25.00 of $20.00 (125%) · on claude-haiku-4-5 until December 1');
      } finally { myAccount.hostOwner = owner; await agentsCleanup(); }
    },
    // A budget's cheaper model of a month that is over, its own model not back yet: said on its tile and in Alerts, with no Recommended item, and its budget's cell has no "until" (HB-1496).
    budgetSwitchOwed: async () => {
      const month = new Date().toISOString().slice(0, 7);
      const OWED = "Its budget's cheaper model ended on November 1, but its own model could not be put back yet: Hatchabot tries again each pass, or choose its model now";
      const MOWED = "This Hatchabot's budget's cheaper model ended on November 1, but its own model could not be put back yet: Hatchabot tries again each pass, or choose its model now";
      const own = { scope: 'a2', usd: 20, atLimit: 'cheaper', month, spent: 0, pct: 0, level: 0, resetsOn: 'December 1', downgraded: { at: '2026-10-20T10:00:00Z', to: 'anthropic/claude-haiku-4-5', ended: { month: '2026-10', on: 'November 1' } }, line: OWED };
      try {
        await withAgents((a) => a.name === 'Stock Watcher' ? { ...a, budget: own }
          : a.name === 'Meal Planner' ? { ...a, budgetCheaper: { scope: 'machine', to: 'claude-haiku-4-5', ended: { month: '2026-10', on: 'November 1', machine: true }, line: MOWED } } : undefined);
        const mine = agentAttention(agents.find((x) => x.name === 'Stock Watcher')).filter((x) => x.key.startsWith('budget'));
        ok('an Alert with its line, and no Recommended item: ' + JSON.stringify(mine), mine.length === 1 && mine[0].key === 'budget-switch-owed:2026-10' && mine[0].why === OWED && !mine[0].rec);
        ok('its tooltip has the line', tipText('Stock Watcher').includes(OWED));
        ok('not said to be paused: ' + tile('Stock Watcher').getAttribute('aria-label'), !/paused/i.test(tile('Stock Watcher').getAttribute('aria-label')));
        const mach = agentAttention(agents.find((x) => x.name === 'Meal Planner')).filter((x) => x.key.startsWith('mbudget-cheaper'));
        ok("the machine one's Alert is its line, with no \"until\": " + JSON.stringify(mach), mach.length === 1 && mach[0].key === 'mbudget-cheaper-owed:2026-10:claude-haiku-4-5' && mach[0].why === MOWED);
        ok('on its tile too', tipText('Meal Planner').includes(MOWED));
        const cell = document.createElement('div'); cell.innerHTML = bgState(own);
        eq("its budget's cell says the switch ended, not until the next 1st", cell.textContent, "$0.00 of $20.00 (0%) · on claude-haiku-4-5: its budget's switch ended on November 1, and its own model is not back yet");
      } finally { await agentsCleanup(); }
    },
    // A budget's switch to a cheaper model does not travel: a download's and a move's confirmation say what the copy runs instead (HB-1299).
    copyNamesBudgetSwitch: async () => {
      window.__override['/v1/peers'] = [{ id: 'p1', name: 'Laptop Hatchabot', url: 'https://laptop.example' }];
      window.__promptAnswer = '1';
      window.__confirmAnswer = false;
      const NOTE = 'Its budget had switched it to claude-haiku-4-5; on the other machine it runs on your own model (claude-opus-4-8) if the AI source there offers it, else its default, until you set a budget on that machine.';
      const moved = () => [calls('POST', /\/v1\/agents\/a1\/rehost$/).length, calls('GET', /\/v1\/agents\/a1\/backup$/).length];
      const before = moved();
      try {
        await withAgents((a) => a.id === 'a1' ? { ...a, budgetSwitch: { to: 'anthropic/claude-haiku-4-5', own: 'claude-opus-4-8', scope: 'agent' } } : undefined);
        openV2Agent('a1', 'advanced');
        await downloadWithChoice('a1', 'Homework Helper', 'Cancel');
        ok('the download asks, saying so: ' + $('choiceText').textContent, $('choiceText').textContent.includes('\n\n' + NOTE + '\n\n'));
        await rehostAgent('a1', 'Homework Helper');
        ok('the move asks, saying so: ' + window.__confirms.at(-1), window.__confirms.at(-1).includes('\n\n' + NOTE + '\n\n'));
        eq('answering no moves nothing and downloads nothing', moved(), before);
        await withAgents((a) => a.id === 'a1' ? { ...a, budgetSwitch: { to: 'claude-haiku-4-5', own: 'claude-sonnet-5', scope: 'machine' } } : undefined);
        openV2Agent('a1', 'advanced');
        await downloadWithChoice('a1', 'Homework Helper', 'Cancel');
        ok("the machine's budget is named as this Hatchabot's", $('choiceText').textContent.includes("This Hatchabot's budget had switched it to claude-haiku-4-5; on the other machine it runs on your own model (claude-sonnet-5) if the AI source there offers it, else its default, until you set a budget on that machine."));
        // No model of its own: the copy runs the default of its source there, which is not named.
        await withAgents((a) => a.id === 'a1' ? { ...a, budgetSwitch: { to: 'claude-haiku-4-5', scope: 'agent' } } : undefined);
        await rehostAgent('a1', 'Homework Helper');
        ok('no model of its own: ' + window.__confirms.at(-1), window.__confirms.at(-1).includes("Its budget had switched it to claude-haiku-4-5; on the other machine it runs on the default model of its AI source there until you set a budget on that machine."));
        await withAgents((a) => a.id === 'a1' ? { ...a, budgetSwitch: undefined } : undefined);
        openV2Agent('a1', 'advanced');
        await downloadWithChoice('a1', 'Homework Helper', 'Cancel');
        ok('none without a switch', !$('choiceText').textContent.includes('had switched it'));
      } finally { window.__confirmAnswer = true; window.__promptAnswer = null; delete window.__override['/v1/peers']; await agentsCleanup(); }
    },
    // Its own browser (docs/browser.md): off by default, switched on from Advanced, which rebuilds it.
    agentBrowserSwitch: async () => {
      patchReply('a1');
      const a1 = agents.find((a) => a.id === 'a1');
      const was = a1.browser;
      window.__override['/v1/agents/a1/browser'] = { on: false, running: false };
      try {
        a1.browser = false;
        openV2Agent('a1', 'advanced'); await sleep(300);
        const sel = $('v2Browser');
        ok('the Advanced tab has a Browser switch, off', !!sel && sel.value === 'off');
        ok('it says what it costs', /300K tokens/.test($('v2Pane').textContent));
        window.__calls.length = 0; window.__confirms.length = 0;
        sel.value = 'on'; sel.dispatchEvent(new Event('change')); await sleep(200);
        const patch = window.__calls.find((c) => c.method === 'PATCH' && c.path === '/v1/agents/a1');
        ok('switching it on asks first (it rebuilds)', window.__confirms.some((t) => /rebuilds/.test(t)));
        ok('and turns it on', patch?.body?.browser === true);
        window.__override['/v1/agents/a1/browser'] = { on: true, running: true };
        await v2LoadBrowser('a1');
        ok('a running browser says so: ' + $('v2BrowserState').textContent, /running/.test($('v2BrowserState').textContent));
        ok('with no Chromium version known, none is shown', !/Chromium/.test($('v2BrowserState').textContent));
        // Which Chromium it is (HB-0677): a machine keeps the one of its image's build day.
        window.__override['/v1/agents/a1/browser'] = { on: true, running: true, chromium: '154.0.8037.92', refreshed: '2026-11-11' };
        await v2LoadBrowser('a1');
        ok('and which Chromium: ' + $('v2BrowserState').textContent, /running \(Chromium 154\.0\.8037\.92\)/.test($('v2BrowserState').textContent));
      } finally {
        a1.browser = was;
        delete window.__override['/v1/agents/a1/browser'];
        v2Close?.();
      }
    },
    // Adopting without Telegram (2.149): the console is how it is talked to. Made-up workspace.
    adoptWithoutTelegram: async () => {
      scenarioReply('POST /v1/workspaces/scan-paths', { candidates: [] });
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-garden-helper';
      window.__override['/v1/openclaw/agents'] = { agents: [{ id: 'garden', name: 'Garden Helper', workspace: WS, bot: null }] };
      window.__override['/v1/agents/ad1'] = { id: 'ad1', name: 'Garden Helper', state: 'RUNNING' };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      try {
        openAdoptDlg(); await sleep(250);
        const row = document.querySelector('#adoptDiscover input[data-oc]');
        ok('an agent without a bot can be ticked in the list', !!row && !row.disabled);
        ok('and says it comes in without Telegram: ' + $('adoptDiscover').textContent.trim().slice(0, 120), /without Telegram/.test($('adoptDiscover').textContent));
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md', 'AGENTS.md'], bytes: 2048, markdownFiles: ['SOUL.md', 'AGENTS.md'], existingBot: null, links: ['notes -> /srv/shared/notes'] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        ok('a link in the workspace is named as not copied (2026-10-10): ' + $('adoptPreview').textContent.trim().slice(0, 160),
          /Not copied — a link: notes -> \/srv\/shared\/notes/.test($('adoptPreview').textContent));
        ok('a workspace with no bot: "No Telegram for now" is ticked', !!$('adoptWeb')?.checked);
        ok('and the bot choice is out of the way', $('adoptBotChoice')?.hidden === true);
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad1', name: 'Garden Helper', state: 'PROVISIONING' } }];
        window.__answer['POST /v1/agents/ad1/adopt-workspace'] = [{ status: 200, body: { files: 2, bytes: 2048, crons: { carried: 0 } } }];
        window.__calls.length = 0;
        await runAdopt(); await sleep(100);
        const made = window.__calls.find((c) => c.method === 'POST' && c.path === '/v1/agents');
        ok('the agent is created web-only (telegram: false)', made?.body?.telegram === false);
        ok('no bot token is asked for or sent', !window.__calls.some((c) => /channel-token/.test(c.path)));
        ok('its workspace is copied in', window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/agents/ad1/adopt-workspace'));
      } finally {
        hosts = hadHosts;
        for (const k of ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'POST /v1/agents/ad1/adopt-workspace']) delete window.__answer[k];
        for (const k of ['/v1/openclaw/agents', '/v1/agents/ad1']) delete window.__override[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // HB-1475: an adopt into an agent that is not running (or busy just then) puts its scheduled tasks off until it
    // runs, and its answer says how many (crons.deferred): the toast and the batch row said nothing of them.
    adoptSaysTasksPutOff: async () => {
      scenarioReply('POST /v1/workspaces/scan-paths', { candidates: [] });
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-garden-helper';
      window.__override['/v1/openclaw/agents'] = { agents: [{ id: 'garden', name: 'Garden Helper', workspace: WS, bot: null }] };
      window.__override['/v1/agents/ad1'] = { id: 'ad1', name: 'Garden Helper', state: 'RUNNING' };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'POST /v1/agents/ad1/adopt-workspace'];
      const toastText = () => document.getElementById('toastBox').textContent;
      try {
        // The manual adopt: its toast.
        openAdoptDlg(); await sleep(250);
        for (const [n, words] of [[3, ' Adopted 2 files (0.0 MB) into “Garden Helper”. 3 scheduled tasks will be carried, disabled, once it is running. No Telegram'],
          [1, ' Adopted 2 files (0.0 MB) into “Garden Helper”. 1 scheduled task will be carried, disabled, once it is running. No Telegram']]) {
          if (!adoptDlg.open) { openAdoptDlg(); await sleep(250); }
          window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 2048, markdownFiles: ['SOUL.md'], existingBot: null, links: [] } }];
          $('adoptPath').value = WS;
          await adoptInspect(); await sleep(50);
          $('adoptName').value = 'Garden Helper';
          window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad1', name: 'Garden Helper', state: 'PROVISIONING' } }];
          window.__answer['POST /v1/agents/ad1/adopt-workspace'] = [{ status: 200, body: { files: 2, bytes: 2048, crons: { total: n, carried: 0, failed: 0, deferred: n } } }];
          await runAdopt(); await sleep(100);
          ok(n + ' put off: the toast says so: ' + toastText(), (' ' + toastText()).includes(words));
        }
        // None put off (carried now): not a word of it.
        if (!adoptDlg.open) { openAdoptDlg(); await sleep(250); }
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 2048, markdownFiles: ['SOUL.md'], existingBot: null, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        $('adoptName').value = 'Garden Helper';
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad1', name: 'Garden Helper', state: 'PROVISIONING' } }];
        window.__answer['POST /v1/agents/ad1/adopt-workspace'] = [{ status: 200, body: { files: 2, bytes: 2048, crons: { total: 2, carried: 2, failed: 0 } } }];
        await runAdopt(); await sleep(100);
        ok('carried now: the toast says carried, and nothing put off: ' + toastText(), toastText().includes('Carried 2 scheduled tasks (disabled') && !/will be carried/.test(toastText()));
        // The batch: its row.
        if (!adoptDlg.open) { openAdoptDlg(); await sleep(250); }
        const box = document.querySelector('#adoptDiscover input[data-oc]');
        ok('the agent can be ticked', !!box && !box.disabled);
        box.checked = true; updateSelCount();
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad1', name: 'Garden Helper', state: 'PROVISIONING' } }];
        window.__answer['POST /v1/agents/ad1/adopt-workspace'] = [{ status: 200, body: { files: 2, bytes: 2048, crons: { total: 2, carried: 0, failed: 0, deferred: 2 } } }];
        await bringInSelected(); await sleep(100);
        const row = $('ocrow-0')?.textContent || '';
        eq('the batch row says they were put off', row, '✓ brought in · 2 scheduled tasks will be carried, disabled, once it is running');
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        for (const k of ['/v1/openclaw/agents', '/v1/agents/ad1']) delete window.__override[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // HB-1200: an adopt again of a folder whose tasks were carried before, edited there since, keeps their copies as
    // they were, and its answer says how many (crons.changed): the toast and the batch row say so. The answer's
    // carried counts those too; they are said apart, not as carried as well (review).
    adoptSaysTasksChanged: async () => {
      scenarioReply('POST /v1/workspaces/scan-paths', { candidates: [] });
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-garden-helper';
      window.__override['/v1/openclaw/agents'] = { agents: [{ id: 'garden', name: 'Garden Helper', workspace: WS, bot: null }] };
      window.__override['/v1/agents/ad1'] = { id: 'ad1', name: 'Garden Helper', state: 'RUNNING' };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'POST /v1/agents/ad1/adopt-workspace'];
      const toastText = () => document.getElementById('toastBox').textContent;
      try {
        for (const [crons, words] of [
          [{ total: 2, carried: 2, failed: 0, changed: 1 }, ' Carried 1 scheduled task (disabled — review and enable in its Tasks). 1 task changed in the old workspace since it was carried — not brought. No Telegram'],
          [{ total: 3, carried: 3, failed: 0, changed: 2 }, ' Carried 1 scheduled task (disabled — review and enable in its Tasks). 2 tasks changed in the old workspace since they were carried — not brought. No Telegram'],
          [{ total: 2, carried: 2, failed: 0, changed: 2 }, '”. 2 tasks changed in the old workspace since they were carried — not brought. No Telegram'],
          [{ total: 2, carried: 2, failed: 0 }, ' Carried 2 scheduled tasks (disabled — review and enable in its Tasks). No Telegram']]) {
          openAdoptDlg(); await sleep(250);
          window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 2048, markdownFiles: ['SOUL.md'], existingBot: null, links: [] } }];
          $('adoptPath').value = WS;
          await adoptInspect(); await sleep(50);
          $('adoptName').value = 'Garden Helper';
          window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad1', name: 'Garden Helper', state: 'PROVISIONING' } }];
          window.__answer['POST /v1/agents/ad1/adopt-workspace'] = [{ status: 200, body: { files: 2, bytes: 2048, crons } }];
          await runAdopt(); await sleep(100);
          ok(JSON.stringify(crons) + ': the toast says ' + words + ': ' + toastText(), toastText().includes(words));
        }
        for (const [crons, row, carried] of [
          [{ total: 3, carried: 3, failed: 0, changed: 1 }, '✓ brought in · 2 tasks carried (disabled) · 1 task changed in the old workspace since it was carried — not brought', ' · 2 scheduled task(s) carried, disabled for review'],
          [{ total: 3, carried: 3, failed: 0, changed: 3 }, '✓ brought in · 3 tasks changed in the old workspace since they were carried — not brought', '']]) {
          if (!adoptDlg.open) { openAdoptDlg(); await sleep(250); }
          const box = document.querySelector('#adoptDiscover input[data-oc]');
          ok('the agent can be ticked', !!box && !box.disabled);
          box.checked = true; updateSelCount();
          window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad1', name: 'Garden Helper', state: 'PROVISIONING' } }];
          window.__answer['POST /v1/agents/ad1/adopt-workspace'] = [{ status: 200, body: { files: 2, bytes: 2048, crons } }];
          await bringInSelected(); await sleep(100);
          eq('the batch row says they changed, apart from those carried', $('ocrow-0')?.textContent || '', row);
          ok('the batch toast counts only those carried: ' + toastText(), toastText().startsWith('Brought in 1 of 1 agent(s)' + carried + '.'));
        }
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        for (const k of ['/v1/openclaw/agents', '/v1/agents/ad1']) delete window.__override[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // Taking over a workspace's bot (HB-0542): no pool bot is used, and the
    // workspace goes only into an agent that runs after the hand-over; one
    // asking for a bot again is removed and says why. Made-up workspace and bot.
    adoptReuseBotRunsFirst: async () => {
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-pantry-helper';
      const bot = { accountId: 'made_up_pantry_bot', sourceAgentId: 'pantry', enabledInSource: false, polling: 'idle', allowFrom: [] };
      const waiting = { id: 'ad2', name: 'Pantry Helper', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'made up' } };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      try {
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        ok('taking over its bot is offered and ticked', !!$('adoptReuse')?.checked);
        $('adoptName').value = 'Pantry Helper';
        // Setup turns the bot down: it asks for a bot again after the hand-over.
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad2', name: 'Pantry Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad2'] = [{ body: waiting }, { body: waiting }];
        window.__answer['POST /v1/agents/ad2/channel-token'] = [{ status: 202, body: { username: bot.accountId } }];
        window.__answer['DELETE /v1/agents/ad2'] = [{ status: 200, body: {} }];
        window.__calls.length = 0;
        await runAdopt(); await sleep(100);
        const made = window.__calls.find((c) => c.method === 'POST' && c.path === '/v1/agents');
        ok('the agent is made with no pool bot (skipPool)', made?.body?.skipPool === true);
        ok('the old bot is handed over', window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/agents/ad2/channel-token' && c.body?.fromWorkspace === WS));
        ok('nothing is copied into an agent that is not running', !window.__calls.some((c) => c.path === '/v1/agents/ad2/adopt-workspace'));
        ok('the half-made agent is removed', window.__calls.some((c) => c.method === 'DELETE' && c.path === '/v1/agents/ad2'));
        ok('and it says why: ' + $('adoptErr').textContent, /Its bot \(Telegram account “made_up_pantry_bot”\) was not taken over: “Pantry Helper” is PROVISIONING and waiting for a bot token/.test($('adoptErr').textContent));

        // An agent that came up on another bot: the old one was never taken over.
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad2', name: 'Pantry Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad2'] = [{ body: { id: 'ad2', name: 'Pantry Helper', state: 'RUNNING', botUsername: 'made_up_pool_bot' } }];
        window.__answer['DELETE /v1/agents/ad2'] = [{ status: 200, body: {} }];
        window.__calls.length = 0;
        await runAdopt(); await sleep(100);
        ok('an agent that did not wait for the bot is not adopted into', !window.__calls.some((c) => c.path === '/v1/agents/ad2/adopt-workspace' || /channel-token/.test(c.path)));
        ok('and it says so: ' + $('adoptErr').textContent, /did not wait for a bot \(it has @made_up_pool_bot\), so its bot \(Telegram account “made_up_pantry_bot”\) was not taken over/.test($('adoptErr').textContent));
      } finally {
        hosts = hadHosts;
        for (const k of ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad2', 'POST /v1/agents/ad2/channel-token', 'DELETE /v1/agents/ad2']) delete window.__answer[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    adoptHandOverStepsFitTheMachine: async () => {
      // HB-1163: the steps to hand a still-live bot over restart OpenClaw's gateway as Hatchabot's own hand-over does on
      // the machine: its systemd unit on Linux, OpenClaw's own command on a Mac (or the machine not known).
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-garden-helper';
      const bot = { accountId: 'made_up_garden_bot', sourceAgentId: 'garden', enabledInSource: true, polling: 'idle', allowFrom: [] };
      const hadHosts = hosts, hadOs = myAccount.hostOs;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const steps = async (os) => {
        if (os === undefined) delete myAccount.hostOs; else myAccount.hostOs = os;
        openAdoptDlg(); await sleep(100);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        return $('adoptBotArea').querySelector('.invite-link')?.textContent ?? '';
      };
      try {
        const two = (restart) => 'openclaw config set channels.telegram.accounts.made_up_garden_bot.enabled false\n' + restart;
        eq('on a Mac', await steps('darwin'), two('openclaw gateway restart'));
        eq('on Linux', await steps('linux'), two('systemctl --user restart openclaw-gateway'));
        eq('the machine not known', await steps(undefined), two('openclaw gateway restart'));
        // Adopted anyway, with no token: the error says the same.
        myAccount.hostOs = 'darwin';
        $('adoptName').value = 'Garden Helper';
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad7', name: 'Garden Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad7'] = [{ body: { id: 'ad7', name: 'Garden Helper', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'made up' } } }];
        window.__answer['DELETE /v1/agents/ad7'] = [{ status: 200, body: {} }];
        await runAdopt(); await sleep(100);
        ok('the error, on a Mac: ' + $('adoptErr').textContent, $('adoptErr').textContent.includes('(openclaw config set channels.telegram.accounts.made_up_garden_bot.enabled false ; openclaw gateway restart), then try again.'));
      } finally {
        hosts = hadHosts;
        if (hadOs === undefined) delete myAccount.hostOs; else myAccount.hostOs = hadOs;
        for (const k of ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad7', 'DELETE /v1/agents/ad7']) delete window.__answer[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // HB-1031: Telegram off for the whole hand-built instance, the bot's
    // account still on: not offered for takeover, and the words say the
    // account must go off too, not that the bot is live. Made-up workspace and bot.
    adoptChannelOffAccountOn: async () => {
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-porch-light';
      const bot = { accountId: 'made_up_porch_bot', sourceAgentId: 'porch', enabledInSource: true, channelOffInSource: true, polling: 'idle', allowFrom: [] };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      try {
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        const t = $('adoptBotArea').textContent;
        ok('taking over its bot is not offered', !$('adoptReuse'));
        ok('it says Telegram is off there but the account is on: ' + t, t.includes("Telegram is switched off in your hand-built instance's config") && t.includes('made_up_porch_bot') && t.includes('is still on'));
        ok('and gives the one command that switches the account off', t.includes('openclaw config set channels.telegram.accounts.made_up_porch_bot.enabled false') && !t.includes('systemctl'));
        ok('not that the bot is live', !t.includes('is still live'));
      } finally {
        hosts = hadHosts;
        delete window.__answer['POST /v1/workspaces/inspect'];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // HB-1031: an account key edited by hand (a space, a quote, a ; and a
    // $( )) is never printed into a command to paste: the change is said in
    // words, in each of the three places that give it. Made-up workspace and bot.
    adoptOddAccountKeyInWords: async () => {
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-porch-light';
      const key = 'porch bot";$(true)';
      const words = 'under channels.telegram.accounts, set "enabled": false on the account “' + key + '”';
      const inspect = (bot) => { window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }]; };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      try {
        openAdoptDlg(); await sleep(250);
        $('adoptPath').value = WS;
        for (const [what, off] of [['Telegram off there, the account on', true], ['still live', false]]) {
          inspect({ accountId: key, sourceAgentId: 'porch', enabledInSource: true, channelOffInSource: off, polling: 'idle', allowFrom: [] });
          await adoptInspect(); await sleep(50);
          const t = $('adoptBotArea').textContent;
          ok(what + ': no command with that key to paste', !t.includes('openclaw config set'));
          ok(what + ': the change in words: ' + t, t.includes(words));
          // The machine's own restart (HB-1163): its systemd unit on Linux, else OpenClaw's command.
          ok(what + ': a restart still given as a command where one is needed', off || t.includes('systemctl --user restart openclaw-gateway') || t.includes('openclaw gateway restart'));
        }
        // Adopted anyway, with neither its bot nor another: the error says it in words too.
        $('adoptName').value = 'Porch Light';
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad3', name: 'Porch Light', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad3'] = [{ body: { id: 'ad3', name: 'Porch Light', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'made up' } } }];
        window.__answer['DELETE /v1/agents/ad3'] = [{ status: 200, body: {} }];
        await runAdopt(); await sleep(100);
        const e = $('adoptErr').textContent;
        ok('the error has no command with that key: ' + e, !e.includes('openclaw config set') && e.includes(words));
        // A plain key: the command, as before.
        inspect({ accountId: 'made_up_porch_bot', sourceAgentId: 'porch', enabledInSource: true, channelOffInSource: false, polling: 'idle', allowFrom: [] });
        await adoptInspect(); await sleep(50);
        ok('a plain key is given as the command', $('adoptBotArea').textContent.includes('openclaw config set channels.telegram.accounts.made_up_porch_bot.enabled false'));
      } finally {
        hosts = hadHosts;
        for (const k of ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad3', 'DELETE /v1/agents/ad3']) delete window.__answer[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // A copy torn part way is held on the new agent (HB-0980): Bring in removes
    // it (a Delete goes through that hold) and says so; one it cannot remove
    // says where the choices are. Made-up workspace.
    adoptTornCopyCleanup: async () => {
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-shed-helper';
      window.__override['/v1/agents/ad5'] = { id: 'ad5', name: 'Shed Helper', state: 'RUNNING' };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'POST /v1/agents/ad5/adopt-workspace', 'DELETE /v1/agents/ad5'];
      const torn = { status: 400, body: { error: 'Copying the workspace in failed part way (fixture: no space left on device) — the agent is left stopped because its files may be half-replaced, and it is not started until you choose on its page. Adopt again copies every file in the folder in again, whole; one the cut-off copy wrote that the folder no longer has stays as it was left. Or delete it.',
        code: 'adopt-held', operation: 'op-shed', detail: 'fixture: no space left on device' } };
      try {
        for (const [deleted, want] of [
          [{ status: 200, body: {} }, /Copying the workspace into “Shed Helper” failed part way \(fixture: no space left on device\), so “Shed Helper” was removed and nothing was adopted\. Fix the cause and adopt again\./],
          [{ status: 409, body: { error: 'Another operation is already running on this agent.' } }, /Or delete it\. “Shed Helper” could not be removed just now: choose on its page, or delete it from its card\./],
        ]) {
          openAdoptDlg(); await sleep(250);
          window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: null, links: [] } }];
          $('adoptPath').value = WS;
          await adoptInspect(); await sleep(50);
          $('adoptName').value = 'Shed Helper';
          window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad5', name: 'Shed Helper', state: 'PROVISIONING' } }];
          window.__answer['POST /v1/agents/ad5/adopt-workspace'] = [torn];
          window.__answer['DELETE /v1/agents/ad5'] = [deleted];
          window.__calls.length = 0;
          await runAdopt(); await sleep(100);
          ok('a torn copy: the half-made agent is deleted', window.__calls.some((c) => c.method === 'DELETE' && c.path === '/v1/agents/ad5'));
          ok('and it says how that went (' + deleted.status + '): ' + $('adoptErr').textContent, want.test($('adoptErr').textContent));
          if (adoptDlg.open) adoptDlg.close();
        }
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        delete window.__override['/v1/agents/ad5'];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // Copied in whole but not started (HB-0980 re-review): the adopt is done,
    // so the new agent is kept, not removed, and it says to start it once its
    // machine answers. Made-up workspace.
    adoptCopiedNotStartedKept: async () => {
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-seed-keeper';
      window.__override['/v1/agents/ad6'] = { id: 'ad6', name: 'Seed Keeper', state: 'RUNNING' };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'POST /v1/agents/ad6/adopt-workspace', 'DELETE /v1/agents/ad6'];
      try {
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: null, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        $('adoptName').value = 'Seed Keeper';
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad6', name: 'Seed Keeper', state: 'PROVISIONING' } }];
        window.__answer['POST /v1/agents/ad6/adopt-workspace'] = [{ status: 400, body: { error: 'The workspace from ' + WS + ' was copied in whole, but it could not be started (fixture: docker did not answer): start it once its machine answers.', code: 'adopt-not-started' } }];
        window.__answer['DELETE /v1/agents/ad6'] = [{ status: 200, body: {} }];
        window.__calls.length = 0;
        await runAdopt(); await sleep(100);
        ok('copied in whole but not started: the new agent is not deleted', !window.__calls.some((c) => c.method === 'DELETE' && c.path === '/v1/agents/ad6'));
        ok('and it says it is kept, to start once its machine answers: ' + $('adoptErr').textContent,
          /could not be started \(fixture: docker did not answer\): start it once its machine answers\. “Seed Keeper” is kept, with every file copied in\./.test($('adoptErr').textContent));
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        delete window.__override['/v1/agents/ad6'];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // Adopt waits as long as the CLI after a bot is handed over (15 minutes),
    // and an agent still setting up then is left to finish, not removed
    // (eighth review). Made-up workspace and bot.
    adoptWaitsForSlowSetup: async () => {
      scenarioReply('POST /v1/workspaces/scan-paths', { candidates: [] });
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-porch-helper';
      const bot = { accountId: 'made_up_porch_bot', sourceAgentId: 'porch', enabledInSource: false, polling: 'idle', allowFrom: [] };
      const waiting = { id: 'ad3', name: 'Porch Helper', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'made up' } };
      const setting = { id: 'ad3', name: 'Porch Helper', state: 'PROVISIONING' };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad3', 'POST /v1/agents/ad3/channel-token', 'POST /v1/agents/ad3/adopt-workspace', 'DELETE /v1/agents/ad3'];
      try {
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        ok('taking over its bot is offered and ticked', !!$('adoptReuse')?.checked);
        $('adoptName').value = 'Porch Helper';

        // Still setting up after 15 minutes: left to finish, and said so.
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad3', name: 'Porch Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad3'] = [{ body: waiting }];
        window.__override['/v1/agents/ad3'] = setting;
        window.__answer['POST /v1/agents/ad3/channel-token'] = [{ status: 202, body: { username: bot.accountId } }];
        window.__answer['DELETE /v1/agents/ad3'] = [{ status: 200, body: {} }];
        window.__calls.length = 0;
        const waits = await fastWaits(runAdopt); await sleep(100);
        const looks = window.__calls.filter((c) => c.method === 'GET' && c.path === '/v1/agents/ad3').length;
        const looked = waits.filter((ms) => ms === 3000).length;
        ok('it waits 15 minutes for setup after the hand-over (' + looks + ' looks, ' + looked + ' waits of 3 s)', looks === 301 && looked === 300);
        ok('an agent still setting up then is not removed', !window.__calls.some((c) => c.method === 'DELETE'));
        ok('nothing is copied into it', !window.__calls.some((c) => c.path === '/v1/agents/ad3/adopt-workspace'));
        ok('and it says so: ' + $('adoptErr').textContent, /“Porch Helper” is still setting up after 15 minutes, so it was left to finish, and nothing was copied/.test($('adoptErr').textContent));

        // Rebuilding at 15 minutes, after the hand-over (sixteenth review):
        // any state then is still setting up, so it is left too.
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad3', name: 'Porch Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad3'] = [{ body: waiting }];
        window.__override['/v1/agents/ad3'] = { ...setting, state: 'REBUILDING' };
        window.__answer['POST /v1/agents/ad3/channel-token'] = [{ status: 202, body: { username: bot.accountId } }];
        window.__answer['DELETE /v1/agents/ad3'] = [{ status: 200, body: {} }];
        window.__calls.length = 0;
        await fastWaits(runAdopt); await sleep(100);
        ok('rebuilding at 15 minutes after the hand-over: not removed', !window.__calls.some((c) => c.method === 'DELETE'));
        ok('and it says so, with its state: ' + $('adoptErr').textContent, /“Porch Helper” is still setting up after 15 minutes \(it is rebuilding\), so it was left to finish/.test($('adoptErr').textContent));
        window.__override['/v1/agents/ad3'] = setting;

        // Still setting up after 15 minutes BEFORE the hand-over (eleventh
        // review): made to wait for this bot, it would never run, so it is
        // removed, and said so; a delete refused is said too.
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad3', name: 'Porch Helper', state: 'PROVISIONING' } }];
        delete window.__answer['GET /v1/agents/ad3'];
        window.__answer['DELETE /v1/agents/ad3'] = [{ status: 200, body: {} }];
        window.__calls.length = 0;
        await fastWaits(runAdopt); await sleep(100);
        ok('cut off before the hand-over: no bot is handed over', !window.__calls.some((c) => /channel-token/.test(c.path)));
        ok('and the agent is removed', window.__calls.some((c) => c.method === 'DELETE' && c.path === '/v1/agents/ad3'));
        ok('and it says so: ' + $('adoptErr').textContent, /“Porch Helper” was still setting up after 15 minutes, before its bot \(Telegram account “made_up_porch_bot”\) was handed over, so it was removed and nothing was copied/.test($('adoptErr').textContent));
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad3', name: 'Porch Helper', state: 'PROVISIONING' } }];
        window.__answer['DELETE /v1/agents/ad3'] = [{ status: 409, body: { error: 'Another operation is already running on this agent.' } }];
        window.__calls.length = 0;
        await fastWaits(runAdopt); await sleep(100);
        ok('a delete refused then is said, with the reason: ' + $('adoptErr').textContent, /could not be removed: Another operation is already running on this agent\. Remove it from its card/.test($('adoptErr').textContent));

        // A pasted token, and still setting up after 15 minutes before it was
        // handed over (fourteenth review): removed too, and said so.
        $('adoptReuse').checked = false;
        $('adoptToken').value = '123456:made-up-token-for-the-test';
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad3', name: 'Porch Helper', state: 'PROVISIONING' } }];
        window.__answer['DELETE /v1/agents/ad3'] = [{ status: 200, body: {} }];
        window.__calls.length = 0;
        await fastWaits(runAdopt); await sleep(100);
        ok('a pasted token cut off before the hand-over: the token is never posted', !window.__calls.some((c) => /channel-token/.test(c.path)));
        ok('and the agent is removed', window.__calls.some((c) => c.method === 'DELETE' && c.path === '/v1/agents/ad3'));
        ok('and it says so: ' + $('adoptErr').textContent, /“Porch Helper” was still setting up after 15 minutes, before its bot token was handed over, so it was removed and nothing was copied/.test($('adoptErr').textContent));
        $('adoptToken').value = '';
        $('adoptReuse').checked = true;

        // Setup takes three minutes after the hand-over: adopted, not removed at two.
        delete window.__override['/v1/agents/ad3'];
        delete window.__answer['DELETE /v1/agents/ad3'];
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad3', name: 'Porch Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad3'] = [{ body: waiting }, ...Array.from({ length: 60 }, () => ({ body: setting })), { body: { ...setting, state: 'RUNNING' } }];
        window.__answer['POST /v1/agents/ad3/channel-token'] = [{ status: 202, body: { username: bot.accountId } }];
        window.__answer['POST /v1/agents/ad3/adopt-workspace'] = [{ status: 200, body: { files: 1, bytes: 1024, crons: { carried: 0 } } }];
        window.__calls.length = 0;
        await fastWaits(runAdopt); await sleep(100);
        ok('a setup of three minutes is waited for, and the workspace copied', window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/agents/ad3/adopt-workspace'));
        ok('and the agent is not removed', !window.__calls.some((c) => c.method === 'DELETE'));
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        delete window.__override['/v1/agents/ad3'];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // Adopt hands the bot over again when Telegram did not answer (502–504),
    // with the same body, as the CLI does (ninth review). Made-up workspace and bot.
    adoptRetriesWhenTelegramDoesNotAnswer: async () => {
      scenarioReply('POST /v1/workspaces/scan-paths', { candidates: [] });
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-shed-helper';
      const bot = { accountId: 'made_up_shed_bot', sourceAgentId: 'shed', enabledInSource: false, polling: 'idle', allowFrom: [] };
      const waiting = { id: 'ad4', name: 'Shed Helper', state: 'PROVISIONING', pendingAction: { type: 'bot_token', instructions: 'made up' } };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      const keys = ['POST /v1/workspaces/inspect', 'POST /v1/agents', 'GET /v1/agents/ad4', 'POST /v1/agents/ad4/channel-token', 'POST /v1/agents/ad4/adopt-workspace', 'DELETE /v1/agents/ad4'];
      try {
        openAdoptDlg(); await sleep(250);
        window.__answer['POST /v1/workspaces/inspect'] = [{ status: 200, body: { path: WS, files: ['SOUL.md'], bytes: 1024, markdownFiles: ['SOUL.md'], existingBot: bot, links: [] } }];
        $('adoptPath').value = WS;
        await adoptInspect(); await sleep(50);
        ok('taking over its bot is offered and ticked', !!$('adoptReuse')?.checked);
        $('adoptName').value = 'Shed Helper';
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad4', name: 'Shed Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad4'] = [{ body: waiting }, { body: { ...waiting, state: 'RUNNING', pendingAction: undefined } }];
        window.__answer['POST /v1/agents/ad4/channel-token'] = [
          { reject: 'Failed to fetch' }, // the connection dropped (twelfth review)
          { status: 503, body: { error: 'Telegram did not answer in time. Try again in a minute.' } },
          { status: 202, body: { username: bot.accountId } }];
        window.__answer['POST /v1/agents/ad4/adopt-workspace'] = [{ status: 200, body: { files: 1, bytes: 1024, crons: { carried: 0 } } }];
        window.__answer['DELETE /v1/agents/ad4'] = [{ status: 200, body: {} }];
        window.__calls.length = 0;
        await runAdopt(); await sleep(100);
        const posts = window.__calls.filter((c) => c.method === 'POST' && c.path === '/v1/agents/ad4/channel-token');
        ok('the bot is handed over again after a dropped connection and no answer, with the same body (' + posts.length + ' posts)', posts.length === 3 && posts.every((c) => c.body?.fromWorkspace === WS));
        ok('the workspace is copied in', window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/agents/ad4/adopt-workspace'));
        ok('and the agent is not removed', !window.__calls.some((c) => c.method === 'DELETE'));

        // Sixteenth review: a 409 to the post sent again, after setup took the
        // first (the step answered): the agent is read, and it was handed over.
        const setting = { ...waiting, pendingAction: undefined };
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad4', name: 'Shed Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad4'] = [{ body: waiting }, { body: setting }, { body: { ...setting, state: 'RUNNING' } }];
        window.__answer['POST /v1/agents/ad4/channel-token'] = [
          { status: 504, body: { error: 'Gateway Timeout' } },
          { status: 409, body: { error: 'A bot token came in already.' } }];
        window.__answer['POST /v1/agents/ad4/adopt-workspace'] = [{ status: 200, body: { files: 1, bytes: 1024, crons: { carried: 0 } } }];
        window.__calls.length = 0;
        await runAdopt(); await sleep(100);
        ok('a 409 to the post sent again, the step answered: adopted', window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/agents/ad4/adopt-workspace'));
        ok('and not removed mid-setup', !window.__calls.some((c) => c.method === 'DELETE'));
        // The step still open: the first never landed, so the 409 is the refusal
        // (read again once the server's bound on a post is out, HB-1427).
        window.__answer['POST /v1/agents'] = [{ status: 202, body: { id: 'ad4', name: 'Shed Helper', state: 'PROVISIONING' } }];
        window.__answer['GET /v1/agents/ad4'] = [{ body: waiting }, { body: waiting }, { body: waiting }];
        window.__answer['POST /v1/agents/ad4/channel-token'] = [
          { status: 504, body: { error: 'Gateway Timeout' } },
          { status: 409, body: { error: 'It is being deleted.' } }];
        window.__answer['DELETE /v1/agents/ad4'] = [{ status: 200, body: {} }];
        window.__calls.length = 0;
        await fastWaits(async () => { await runAdopt(); await sleep(100); });
        ok('a 409 to the post sent again, the step still open: removed', window.__calls.some((c) => c.method === 'DELETE' && c.path === '/v1/agents/ad4'));
        ok('and the 409 is what it says: ' + $('adoptErr').textContent, /It is being deleted\./.test($('adoptErr').textContent));
      } finally {
        hosts = hadHosts;
        for (const k of keys) delete window.__answer[k];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // Bringing in a bot when Telegram did not answer (C065): OpenClaw's poller is
    // not known to have stopped, so the bot is not taken over, and the row says
    // why even after the list is drawn again. Made-up workspace and bot.
    adoptUnconfirmedBot: async () => {
      window.__answer = window.__answer || {};
      const WS = '/home/tester/.openclaw/workspace-recipe-box';
      window.__override['/v1/openclaw/agents'] = { agents: [{ id: 'recipes', name: 'Recipe Box', workspace: WS, bot: { accountId: 'recipe_box_bot', enabledInSource: true } }] };
      const hadHosts = hosts;
      if (!hosts?.length) hosts = [{ id: 'h1', name: 'This machine', kind: 'local' }];
      try {
        openAdoptDlg(); await sleep(250);
        const box = document.querySelector('#adoptDiscover input[data-oc]');
        ok('the agent with a bot can be ticked', !!box && !box.disabled);
        box.checked = true; updateSelCount();
        window.__answer['POST /v1/openclaw/quiesce'] = [{ status: 200, body: { quiet: [], stillBusy: [], unconfirmed: ['recipe_box_bot'] } }];
        window.__calls.length = 0;
        await bringInSelected(); await sleep(100);
        ok('the hand-over was asked for that bot', window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/openclaw/quiesce' && c.body?.accountIds?.[0] === 'recipe_box_bot'));
        ok('no agent was made from it', !window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/agents'));
        const row = $('ocrow-0')?.textContent || '';
        ok('its row says it could not be confirmed, after the list was redrawn: ' + row, /couldn't confirm OpenClaw stopped using this bot/.test(row));
      } finally {
        hosts = hadHosts;
        delete window.__answer['POST /v1/openclaw/quiesce'];
        delete window.__override['/v1/openclaw/agents'];
        if (adoptDlg.open) adoptDlg.close();
        await refresh(false);
      }
    },
    // A runner's own memory search (2.147) and an old image on it (Settings → Hosts). Made-up machines.
    runnerMemorySearch: async () => {
      scenarioReply('POST /v1/embedder/start', { embedder: 'running', door: 'running', enabled: true, modelPresent: true });
      window.__override['/v1/hosts'] = [{ id: 'h1', name: 'This machine', kind: 'local', agentCount: 12 },
        { id: 'r1', name: 'Laptop runner', kind: 'cloud', settings: { dockerHost: 'ssh://laptop.example.org' }, agentCount: 1 }];
      window.__override['/v1/embedder'] = { embedder: 'absent', door: 'absent', enabled: false, modelPresent: true };
      window.__override['/v1/hosts/r1/ping'] = { reachable: true, serverVersion: '29.6.2', hasImage: true, imageVersion: '2026.7.1-2', currentVersion: '2026.9.8' };
      window.__override['/v1/hosts/r1/install-image'] = { idle: true };
      window.__answer = window.__answer || {};
      try {
        await loadHosts(); await sleep(150);
        const line = $('hostembed-r1');
        ok('the runner row has a memory search line: ' + (line?.textContent ?? ''), !!line && /off — starts with the first agent built there/.test(line.textContent));
        ok('the local row has none (its service is the section above)', !$('hostembed-h1'));
        const start = [...$('hostembedacts-r1').querySelectorAll('button')].find((b) => b.textContent === 'Start');
        ok('a Start button on the runner row', !!start);
        window.__calls.length = 0;
        start.click(); await sleep(150);
        const call = window.__calls.find((c) => c.method === 'POST' && c.path === '/v1/embedder/start');
        ok('Start drives that runner\'s service', call?.body?.host === 'r1');
        await pingHost('r1'); await sleep(50);
        const ping = $('hostping-r1').textContent;
        ok('an old image on the runner is named: ' + ping, ping.includes('OpenClaw 2026.7.1-2 (this machine: 2026.9.8)'));
        const upd = [...$('hostping-r1').querySelectorAll('button')].find((b) => b.textContent === 'Update image');
        ok('and offered the update', !!upd);
        // The copy runs on the server; the row follows it (a relayed link took over 15 minutes, 2026-10-08).
        window.__answer['POST /v1/hosts/r1/install-image'] = [{ status: 202, body: { startedAt: 'now', bytes: 0, done: false } }];
        window.__override['/v1/hosts/r1/install-image'] = { startedAt: 'now', bytes: 1.1e9, total: 2.2e9, done: false };
        window.__calls.length = 0;
        upd.click(); await sleep(300);
        ok('Update image starts the copy', window.__calls.some((c) => c.method === 'POST' && c.path === '/v1/hosts/r1/install-image'));
        ok('the row shows how far it has come: ' + $('hostping-r1').textContent, $('hostping-r1').textContent.includes('1.1 of 2.2 GB'));
        window.__override['/v1/hosts/r1/ping'] = { reachable: true, serverVersion: '29.6.2', hasImage: true, imageVersion: '2026.9.8', currentVersion: '2026.9.8' };
        window.__override['/v1/hosts/r1/install-image'] = { startedAt: 'now', bytes: 2.2e9, total: 2.2e9, done: true, ok: true };
        await sleep(3600);
        ok('done: the row checks again and shows the same version as here: ' + $('hostping-r1').textContent, /OpenClaw 2026\.9\.8/.test($('hostping-r1').textContent) && !/Update image/.test($('hostping-r1').textContent));
        // A runner on another CPU got the published image, not built as this machine's is: said, not a plain ✅ (HB-1189).
        const differs = "It is not built quite as this machine's image is: the published image has its own memory search engine, and this machine's image is engine-free. Only extra packages can be built again on a runner of another CPU; agents there run it as it is.";
        window.__override['/v1/hosts/r1/install-image'] = { startedAt: 'now', bytes: 0, done: true, ok: true, pulled: 'registry.example.org/runtime:2026.9.8', differs };
        await followImageCopy('r1'); await sleep(100);
        const told = document.getElementById('toastBox').textContent;
        ok('an install on another CPU says how it differs: ' + told, told === '⚠ Runtime image installed on Laptop runner. ' + differs);
      } finally {
        if (window.__answer) delete window.__answer['POST /v1/hosts/r1/install-image'];
        for (const k of ['/v1/hosts', '/v1/embedder', '/v1/hosts/r1/ping', '/v1/hosts/r1/install-image']) delete window.__override[k];
        await loadHosts();
      }
    },
    // Apps in agents (docs/apps-in-agents.md): the agent page's App row, and New agent from a repo.
    appGuidance: async () => {
      const path = '/v1/agents/a1/app';
      const first = { app: 'demoapp', name: 'Demo App', source: '/apps/demo', ref: 'HEAD', sha: 'a'.repeat(40),
        previousSha: null, installedAt: new Date().toISOString(), testOk: null, tasks: [] };
      const text = 'Use the new command:\nrun report <summary>';
      const updated = { ...first, sha: 'b'.repeat(40), previousSha: first.sha, guidance: { reason: 'changed', text } };
      const rolledBack = { ...first, previousSha: updated.sha, guidance: { reason: 'changed', text: '' } };
      const row = { app: first, pending: null, canChange: true };
      const show = app => { row.app = app; return { app }; };
      const update = 'POST ' + path + '/update', back = 'POST ' + path + '/rollback', dismiss = 'POST ' + path + '?dismissGuidance=' + first.sha;
      const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      try {
        window.__override[path] = row;
        scenarioReply(update, () => show(updated));
        scenarioReply(back, () => show(rolledBack));
        scenarioReply(dismiss, () => show(first));
        v2AppCache = null;
        openV2Agent('a1', 'overview');
        await until(() => $('v2AppUpdateBtn'));
        $('v2AppUpdateBtn').click();
        await until(() => $('v2AppGuidance')?.innerText === text);
        ok('Update explains the older instructions', $('v2AppRow').innerText.includes('previous release'));
        let copied;
        ok('manifest markup is plain text', [...$('v2AppGuidance').childNodes].every(node => node.nodeType === Node.TEXT_NODE));
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => { copied = value; } } });
        byText('#v2AppRow button', 'Copy').click();
        eq('Copy uses the displayed instructions', copied, text);
        byText('#v2AppRow button', 'Roll back').click();
        await until(() => $('v2AppRow').innerText.includes('Remove the old App notes from SOUL.md.'));
        ok('empty guidance offers no Copy', !byText('#v2AppRow button', 'Copy'));
        byText('#v2AppRow button', 'Dismiss').click();
        await until(() => !byText('#v2AppRow button', 'Dismiss'));
        ok('dismissal keeps the App installed', !!byText('#v2AppRow', 'Demo App'));
      } finally {
        if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard); else delete navigator.clipboard;
        delete window.__override[path];
        for (const key of [update, back, dismiss]) delete window.__routes[key];
        v2Close(); v2AppCache = null;
      }
    },
    appRow: async () => {
      const SHA = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0', NEW = 'f00dfeed1234f00dfeed1234f00dfeed1234f00d';
      const APP = { app: 'demoapp', name: 'Demo App', source: '/home/tester/demoapp', ref: 'HEAD', sha: SHA, previousSha: null,
        installedAt: new Date(Date.now() - 3600e3).toISOString(), testOk: true, tasks: ['demoapp-tick'] };
      try {
        window.__override['/v1/agents/a1/app'] = { app: APP, pending: null, canChange: true };
        v2AppCache = null; // an earlier scenario's opening may have read "no app"
        openV2Agent('a1', 'overview');
        await until(() => byText('#v2AppRow', 'Demo App'));
        const rowText = document.getElementById('v2AppRow').textContent;
        ok('the row says which app, which commit, from where: ' + rowText.replace(/\s+/g, ' ').slice(0, 120), rowText.includes('a1b2c3d4e5f6') && rowText.includes('/home/tester/demoapp') && rowText.includes('its tests passed'));
        // Outlined like the rows around it: it sits in a holder, which the outline rule missed (2026-10-25).
        const outline = (el) => { const cs = getComputedStyle(el); return [cs.borderTopWidth, cs.borderBottomWidth, cs.borderTopStyle, cs.borderRadius, cs.backgroundColor].join(' '); };
        const aiRow = [...document.querySelectorAll('#v2Pane > .v2row')].find(r => r.querySelector('.v2k')?.textContent === 'AI');
        const appOutline = outline(document.querySelector('#v2AppRow > .v2row')), aiOutline = aiRow && outline(aiRow);
        ok('the App row is outlined like the AI row: ' + appOutline, !!aiRow && appOutline === aiOutline && /^1px 1px solid 12px/.test(appOutline));
        ok('Update is the main button', document.getElementById('v2AppUpdateBtn').classList.contains('primary'));
        ok('no Roll back without an earlier release', !byText('#v2AppRow button', 'Roll back'));
        // A failing update: the output shows, the button comes back, nothing changed.
        window.__answer = window.__answer || {};
        // The output only in data.test.output, not the message: shown from e.data (never set until 2026-10-09).
        window.__answer['POST /v1/agents/a1/app/update'] = [{ status: 400, body: { error: 'Its tests failed, so f00dfeed1234 was not switched on.', test: { ok: false, output: 'FAILED (failures=1)' } } }];
        document.getElementById('v2AppUpdateBtn').click();
        await until(() => !document.getElementById('v2AppOut').hidden);
        ok('the test output is on the page', document.getElementById('v2AppOut').textContent.includes('FAILED (failures=1)'));
        ok('and Update can be pressed again', !document.getElementById('v2AppUpdateBtn').disabled);
        // The same commit, with what Hatchabot fills out of date: it says what it refreshed, not "Updated to" (HB-0426).
        window.__answer['POST /v1/agents/a1/app/update'] = [{ status: 200, body: { app: APP, test: null, refreshed: ['telegram_account'] } }];
        document.getElementById('v2AppUpdateBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('up to date again: telegram_account'));
        ok('a refresh is not called a new version', !document.getElementById('toastBox').textContent.includes('Updated to'));
        await until(() => !document.getElementById('v2AppUpdateBtn').disabled);
        // A good one.
        window.__answer['POST /v1/agents/a1/app/update'] = [{ status: 200, body: { app: { ...APP, sha: NEW, previousSha: SHA } } }];
        window.__override['/v1/agents/a1/app'] = { app: { ...APP, sha: NEW, previousSha: SHA }, pending: null, canChange: true };
        document.getElementById('v2AppUpdateBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('Updated to f00dfeed1234'));
        await until(() => byText('#v2AppRow button', 'Roll back'));
        ok('now Roll back is offered', !!byText('#v2AppRow button', 'Roll back'));
        // A new agent whose install failed: said, with Try again.
        window.__override['/v1/agents/a1/app'] = { app: null, pending: { requestId: 'waiting-one', source: '/home/tester/demoapp', since: new Date().toISOString(), error: 'Needs a value for: mailbox' }, canChange: true };
        const agent = v2Find('a1');
        const runtime = agent.runtimeRef;
        try {
          agent.runtimeRef = null;
          v2Close(); v2AppCache = null; openV2Agent('a1', 'overview');
          await until(() => byText('#v2AppRow button', 'Cancel install'));
          ok('Try again is available before setup creates the runtime', !!byText('#v2AppRow button', 'Try again'));
        } finally { agent.runtimeRef = runtime; }
        window.__override['/v1/agents/a1/app'].app = APP;
        v2Close(); v2AppCache = null; openV2Agent('a1', 'overview');
        await until(() => byText('#v2AppRow button', 'Try again'));
        ok('a failed install says why', document.getElementById('v2AppRow').textContent.includes('Needs a value for: mailbox'));
        ok('the waiting replacement and the installed App share the row', !!byText('#v2AppRow', 'Demo App'));
        const cancel = byText('#v2AppRow button', 'Cancel install');
        scenarioReply('DELETE /v1/agents/a1/app/pending', { removed: true, tasks: 0 });
        cancel.click();
        await until(() => window.__calls.some(c => c.method === 'DELETE' && c.url === '/v1/agents/a1/app/pending?requestId=waiting-one'));
        // No app: the way to add one.
        window.__override['/v1/agents/a1/app'] = { app: null, pending: null, canChange: true };
        v2Close(); v2AppCache = null; openV2Agent('a1', 'overview');
        await until(() => byText('#v2AppRow button', 'Run an app from a repo'));
        // Someone who isn't the machine's owner sees what runs but can't change it.
        window.__override['/v1/agents/a1/app'] = { app: APP, pending: null, canChange: false };
        v2Close(); v2AppCache = null; openV2Agent('a1', 'overview');
        await until(() => byText('#v2AppRow', 'Demo App'));
        ok('no buttons for someone else', !document.querySelector('#v2AppRow button'));
        v2Close();
      } finally {
        delete window.__override['/v1/agents/a1/app'];
        if (window.__answer) delete window.__answer['POST /v1/agents/a1/app/update'];
        delete window.__routes['DELETE /v1/agents/a1/app/pending'];
        if (typeof v2AgentId !== 'undefined' && v2AgentId) v2Close();
      }
    },
    // The icon dialog's ✨ (2026-10-25): ideas to choose from, more on each press, nothing saved until Save.
    iconIdeasRespectReopening: async () => {
      const h = auditHold();
      let old;
      try {
        openV2Icon('a1');
        window.__answer = { 'POST /v1/agents/a1/icons/suggest': [{ body: { ideas: [{ icon: '🌿', color: '#779977' }], via: 'ai' } }] };
        h.once('/v1/agents/a1/icons/suggest', 'POST');
        old = v2IconAskIdeas($('v2IconAutoBtn')); await until(() => h.held.length === 1);
        v2IconDlg.close(); openV2Icon('a1');
        ok('a reopened picker can request its own ideas', !$('v2IconAutoBtn').disabled);
        $('v2IconWant').value = 'Different new direction';
        await h.free(); await old;
        ok('ideas from the earlier opening do not appear', !$('v2IconIdeas').children.length && $('v2IconIdeasBox').hidden);
        eq('the new direction is kept', $('v2IconWant').value, 'Different new direction');
      } finally { await h.free(); await old; window.__answer = {}; if (v2IconDlg.open) v2IconDlg.close(); }
    },
    iconIdeas: async () => {
      patchReply('a1');
      const ideaBtns = () => [...document.querySelectorAll('#v2IconIdeas [data-emoji]')];
      const askStart = calls('POST', /^\/v1\/agents\/a1\/icons\/suggest$/).length;
      const asks = () => calls('POST', /^\/v1\/agents\/a1\/icons\/suggest$/).slice(askStart);
      const ready = () => !document.getElementById('v2IconAutoBtn').disabled;
      window.__answer = window.__answer || {};
      window.__answer['POST /v1/agents/a1/icons/suggest'] = [
        { body: { via: 'ai', ideas: [{ icon: '🪙', color: '#e0a13a' }, { icon: '🔭', color: '#5a7fd6' }, { icon: '🐝', color: '#c9b03a' }] } },
        { body: { via: 'ai', ideas: [{ icon: '🧩', color: '#8a6fd0' }] } },
        { body: { via: 'keywords', why: 'ai-failed', ideas: [] } },
        // HB-0382: a reply with no ideas in it is not a silent AI, and each has its own note.
        { body: { via: 'keywords', why: 'ai-no-ideas', ideas: [{ icon: '🐚', color: '#3a8fd0' }] } },
        { body: { via: 'keywords', why: 'ai-no-ideas', ideas: [] } },
        { body: { via: 'keywords', why: 'no-ai', ideas: [] } },
      ];
      const note = () => document.getElementById('v2IconNote').textContent;
      const mark = window.__calls.length;
      const patches = () => window.__calls.slice(mark).filter((c) => c.method === 'PATCH');
      try {
        openV2Icon('a1');
        const was = document.getElementById('v2IconInput').value;
        ok('no ideas until asked', document.getElementById('v2IconIdeasBox').hidden && !ideaBtns().length);
        document.getElementById('v2IconAutoBtn').click();
        await until(() => ideaBtns().length === 3);
        ok('each idea is drawn on its colour', ideaBtns()[1].style.getPropertyValue('--tint') === '#5a7fd6');
        ok('asking changed nothing: the box still says ' + was, document.getElementById('v2IconInput').value === was && !patches().length);
        ideaBtns()[1].click();
        ok('a pick fills the box and the colour', document.getElementById('v2IconInput').value === '🔭' && v2IconColor === '#5a7fd6');
        ok('and is marked chosen', ideaBtns()[1].getAttribute('aria-pressed') === 'true' && ideaBtns()[0].getAttribute('aria-pressed') === 'false');
        ok('the preview shows it', document.getElementById('v2IconPreview').textContent.includes('🔭'));
        await until(ready);
        ok('the button now asks for more: ' + document.getElementById('v2IconAutoBtn').textContent, document.getElementById('v2IconAutoBtn').textContent.includes('More ideas'));
        document.getElementById('v2IconAutoBtn').click();
        await until(() => ideaBtns().length === 4);
        const shown = asks().at(-1).body.exclude;
        ok('the second ask leaves out what was shown: ' + JSON.stringify(shown), ['🪙', '🔭', '🐝'].every((e) => shown.includes(e)));
        ok('the earlier ideas stay on show', ideaBtns()[0].dataset.emoji === '🪙' && ideaBtns()[3].dataset.emoji === '🧩');
        ok('nothing asked for, nothing sent', !('want' in asks().at(-1).body));
        await until(ready);
        document.getElementById('v2IconWant').value = '  a birthday cake ';
        document.getElementById('v2IconWant').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await until(() => document.getElementById('v2IconNote').textContent.includes('didn’t answer'));
        eq('Enter in the box asks, with the words typed', asks().at(-1).body.want, 'a birthday cake');
        ok('without the AI it says so, and keeps what it had', ideaBtns().length === 4);
        ok('and says an emoji can be pasted', document.getElementById('v2IconNote').textContent.includes('paste any emoji'));
        ok('still nothing saved', !patches().length);
        await until(ready);
        document.getElementById('v2IconAutoBtn').click();
        await until(() => note().includes('no ideas could be read'));
        ok('an answer with no ideas says it answered, not that it did not: ' + note(), !note().includes('didn’t answer'));
        ok('with stand-ins, it says where they came from', note().includes('your words and its name') && note().includes('paste any emoji') && ideaBtns().length === 5);
        await until(ready);
        document.getElementById('v2IconWant').value = '';
        document.getElementById('v2IconAutoBtn').click();
        await until(() => asks().length === 5);
        await until(ready);
        ok('with none, it still says it could not read them: ' + note(), note().includes('no ideas could be read') && !note().includes('these come from') && note().includes('paste any emoji'));
        document.getElementById('v2IconAutoBtn').click();
        await until(() => note().includes('None of your AI sources'));
        ok('no source says so: ' + note(), note().includes('paste any emoji') && !note().includes('management AI'));
        await until(ready);
        document.getElementById('v2IconSaveBtn').click();
        const patch = await until(() => patches().find((c) => c.path === '/v1/agents/a1'));
        eq('Save sends the pick', { icon: patch.body.icon, iconColor: patch.body.iconColor }, { icon: '🔭', iconColor: '#5a7fd6' });
        await until(() => !v2IconDlg.open);
        openV2Icon('a1');
        ok('opened again, it starts without ideas or words', document.getElementById('v2IconIdeasBox').hidden && !ideaBtns().length && !document.getElementById('v2IconNote').textContent && !document.getElementById('v2IconWant').value);
        v2IconDlg.close();
      } finally {
        if (window.__answer) delete window.__answer['POST /v1/agents/a1/icons/suggest'];
        if (v2IconDlg.open) v2IconDlg.close();
      }
    },
    // Final audit, 2026-10-22: an update that needs a value it has not got
    // (a field an older version left blank) asks for it here, since Update sends none.
    appUpdateAsksValues: async () => {
      const SHA = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0', NEW = 'f00dfeed1234f00dfeed1234f00dfeed1234f00d';
      const APP = { app: 'demoapp', name: 'Demo App', source: '/home/tester/demoapp', ref: 'HEAD', sha: SHA, previousSha: null,
        installedAt: new Date(Date.now() - 3600e3).toISOString(), testOk: true, tasks: ['demoapp-tick'] };
      try {
        window.__override['/v1/agents/a1/app'] = { app: APP, pending: null, canChange: true };
        v2AppCache = null;
        openV2Agent('a1', 'overview');
        await until(() => byText('#v2AppRow', 'Demo App') && document.getElementById('v2AppUpdateBtn'));
        window.__answer = window.__answer || {};
        window.__answer['POST /v1/agents/a1/app/update'] = [
          { status: 400, body: { error: 'Needs a value for: mailbox (its address) (give them as key=value).', needs: [{ key: 'mailbox', label: 'its address', type: 'email' }], unchanged: true } },
          { status: 200, body: { app: { ...APP, sha: NEW, previousSha: SHA } } },
        ];
        const posts = () => window.__calls.filter((c) => c.method === 'POST' && c.path === '/v1/agents/a1/app/update');
        const before = posts().length;
        document.getElementById('v2AppUpdateBtn').click();
        await until(() => document.getElementById('v2AppV_mailbox'));
        const out = document.getElementById('v2AppOut').textContent;
        ok('it asks for the value, in words for the page: ' + out.replace(/\\s+/g, ' ').slice(0, 100), !out.includes('key=value') && out.includes('mailbox'));
        document.getElementById('v2AppUpdateWithBtn').click();
        ok('left blank, it says so and sends nothing', document.getElementById('v2AppValErr').textContent.includes('mailbox')
          && posts().length === before + 1);
        document.getElementById('v2AppV_mailbox').value = 'you@example.com';
        window.__override['/v1/agents/a1/app'] = { app: { ...APP, sha: NEW, previousSha: SHA }, pending: null, canChange: true };
        document.getElementById('v2AppUpdateWithBtn').click();
        await until(() => document.getElementById('toastBox').textContent.includes('Updated to f00dfeed1234'));
        const sent = posts().at(-1);
        ok('the update went with the value', sent?.body?.values?.mailbox === 'you@example.com');
        v2Close();
      } finally {
        delete window.__override['/v1/agents/a1/app'];
        if (window.__answer) delete window.__answer['POST /v1/agents/a1/app/update'];
        if (typeof v2AgentId !== 'undefined' && v2AgentId) v2Close();
      }
    },
    // Audit 2026-10-23, B20: the re-read after an action fails: the row says so, with a way to read again,
    // instead of keeping a pressed, disabled Updating button.
    appRowReadFails: async () => {
      const SHA = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0';
      const APP = { app: 'demoapp', name: 'Demo App', source: '/home/tester/demoapp', ref: 'HEAD', sha: SHA, previousSha: null,
        installedAt: new Date(Date.now() - 3600e3).toISOString(), testOk: true, tasks: ['demoapp-tick'] };
      try {
        window.__override['/v1/agents/a1/app'] = { app: APP, pending: null, canChange: true };
        v2AppCache = null;
        openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2AppUpdateBtn'));
        window.__answer = window.__answer || {};
        window.__answer['POST /v1/agents/a1/app/update'] = [{ status: 200, body: { unchanged: true, app: APP } }];
        window.__answer['GET /v1/agents/a1/app'] = [{ status: 500, body: { error: 'The machine is restarting.' } }];
        document.getElementById('v2AppUpdateBtn').click();
        await until(() => byText('#v2AppRow', "Couldn't read its app"));
        ok('it says why: ' + document.getElementById('v2AppRow').textContent.replace(/\s+/g, ' ').trim(), document.getElementById('v2AppRow').textContent.includes('The machine is restarting.'));
        ok('no disabled button is left', ![...document.querySelectorAll('#v2AppRow button')].some((b) => b.disabled));
        byText('#v2AppRow button', 'Read again').click();
        await until(() => document.getElementById('v2AppUpdateBtn') && !document.getElementById('v2AppUpdateBtn').disabled);
        ok('Read again shows the row', byText('#v2AppRow', 'Demo App'));
        v2Close();
      } finally {
        delete window.__override['/v1/agents/a1/app'];
        if (window.__answer) { delete window.__answer['POST /v1/agents/a1/app/update']; delete window.__answer['GET /v1/agents/a1/app']; }
        if (typeof v2AgentId !== 'undefined' && v2AgentId) v2Close();
      }
    },
    // Audit 2026-10-23, B20: the attach picker is emptied before the accounts are read, so a failed
    // read cannot leave the previous agent's accounts selectable.
    attachPickerNotStale: async () => {
      try {
        openV2Agent('a1', 'knowledge');
        const pick = document.getElementById('connAttachPick');
        pick.innerHTML = '<option value="old">someone@example.org</option>';
        document.getElementById('connAttachBtn').disabled = false;
        openV2Agent('a1', 'knowledge');
        window.__answer = window.__answer || {};
        window.__answer['GET /v1/connections'] = [{ status: 500, body: { error: 'Something failed.' } }];
        await renderConnections();
        await until(() => pick.textContent.includes('could not read your accounts'));
        ok('the old list is gone', !pick.textContent.includes('someone@example.org') && pick.value === '');
        ok('Attach is off', document.getElementById('connAttachBtn').disabled);
      } finally {
        v2Close();
        if (window.__answer) delete window.__answer['GET /v1/connections'];
      }
    },
    // Audit 2026-10-23, B20: with the phone keyboard up, a dialog fits the part of the screen above it.
    keyboardFitsDialogs: async () => {
      try {
        openSendAgent('a1', 'Homework Helper');
        const fake = { height: 300, offsetTop: 40, scale: 1 };
        fitVisualViewport(fake, true);
        ok('the page knows the keyboard is up', document.documentElement.classList.contains('kbd'));
        const r = sendAgentDlg.getBoundingClientRect();
        ok('a panel fits above it: top ' + Math.round(r.top) + ', bottom ' + Math.round(r.bottom), Math.round(r.top) === 40 && r.bottom <= 340 + 1);
        // A plain dialog (the console's kind) sits at the top of what is visible, and scrolls when taller.
        const plain = document.createElement('dialog');
        plain.innerHTML = '<div style="height:900px">Tall</div>';
        document.body.append(plain);
        plain.showModal();
        const p = plain.getBoundingClientRect();
        plain.close(); plain.remove();
        ok('a plain dialog fits above it: top ' + Math.round(p.top) + ', bottom ' + Math.round(p.bottom), Math.round(p.top) === 48 && p.bottom <= 340 + 1);
        // Zoomed in is not the keyboard.
        fitVisualViewport({ ...fake, scale: 2 });
        ok('zoomed in: no keyboard', !document.documentElement.classList.contains('kbd'));
        fitVisualViewport();
        ok('keyboard down: as before', !document.documentElement.classList.contains('kbd'));
        // Touch screens get controls of at least 24 px (a mouse keeps the compact look).
        const rules = [...document.styleSheets].flatMap((sh) => [...sh.cssRules]).filter((x) => x.conditionText && x.conditionText.includes('pointer: coarse'));
        const text = rules.map((x) => x.cssText).join(' ');
        ok('a touch rule sizes the small controls: ' + text.slice(0, 120), ['.v2gtools button', '.ordbtn', '.v2planx', '.ctabx'].every((sel) => text.includes(sel)) && text.includes('min-height: 24px'));
      } finally {
        fitVisualViewport();
        if (sendAgentDlg.open) sendAgentDlg.close();
      }
    },
    appFromRepo: async () => {
      sharedCheckReply();
      scenarioReply('DELETE /v1/agents/newapp2', { id: 'newapp2', name: 'Demo App', state: 'DELETED' });
      scenarioReply('POST /v1/agents/newapp2/connections/attach', { attached: true, live: false });
      scenarioReply('POST /v1/agents/newapp1/connections/attach', { attached: true, live: false });
      const MAN = { app: 'demoapp', name: 'Demo App', description: 'A made-up app.', model: 'claude-haiku-4-5', chat: 'Run the demo commands.',
        tasks: [{ name: 'tick', every: '1m', command: ['python3', '-m', 'demo', 'tick'] }], test: ['python3', '-m', 'unittest'],
        config: { fields: [] }, connections: [{ kind: 'google', purpose: 'its mailbox', field: 'mailbox' }] };
      try {
        window.__answer = window.__answer || {};
        window.__answer['POST /v1/apps/inspect'] = [{ status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: MAN,
          ask: [{ key: 'mailbox', label: 'its address', type: 'email', required: true }, { key: 'mode', default: 'shadow' }], connections: MAN.connections } }];
        window.__answer['POST /v1/agents'] = [{ status: 200, body: { id: 'newapp1', name: 'Demo App', state: 'PROVISIONING' } }];
        window.__answer['POST /v1/agents/newapp1/model'] = [{ status: 200, body: { model: 'claude-haiku-4-5' } }];
        window.__answer['POST /v1/agents/newapp1/app/pending'] = [{ status: 200, body: { pending: true, app: 'demoapp', name: 'Demo App' } }];
        window.__override['/v1/connections'] = { connections: [
          { id: 'c1', kind: 'google', email: 'demo@example.org', attachedTo: [{ id: 'old1', name: 'Old Demo', state: 'RUNNING', app: 'demoapp' }] },
          { id: 'c2', kind: 'google', email: 'other@example.org', attachedTo: [] }] };
        document.getElementById('fabBtn').onclick();
        await until(() => createDlg.open);
        ok('the machine owner sees "run an app from a repo"', !document.getElementById('createFromRepo').hidden);
        createDlg.close();
        openAppDlg('create');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        ok('it shows the app', document.getElementById('appInfo').textContent.includes('Demo App'));
        ok('and asks which Google account', !!document.getElementById('appConn') && document.getElementById('appConn').options.length === 3);
        eq('the name is the app\'s', document.getElementById('appName').value, 'Demo App');
        eq('a field has its default', document.getElementById('appF_mode').value, 'shadow');
        const mark = window.__calls.length;
        await appGo();
        ok('a required field stops it', document.getElementById('appErr').textContent.includes('mailbox') && window.__calls.length === mark);
        // Picking the account fills the mailbox, and says another agent already runs this app on it.
        document.getElementById('appConn').value = 'c1';
        await appConnPicked();
        eq('the mailbox follows the account', document.getElementById('appF_mailbox').value, 'demo@example.org');
        // Another pick moves it again: picking B after A once left A's address in the mailbox.
        document.getElementById('appConn').value = 'c2'; await appConnPicked();
        eq('a second pick replaces the mailbox', document.getElementById('appF_mailbox').value, 'other@example.org');
        document.getElementById('appConn').value = 'c1'; await appConnPicked();
        eq('and back', document.getElementById('appF_mailbox').value, 'demo@example.org');
        // A mailbox typed after the pick that names another address stops the install.
        document.getElementById('appF_mailbox').value = 'typed@example.org';
        const markMis = window.__calls.length;
        await appGo();
        ok('a mailbox and account that differ stop it: ' + document.getElementById('appErr').textContent,
          document.getElementById('appErr').textContent.includes('the Google account picked is demo@example.org') && window.__calls.length === markMis);
        document.getElementById('appF_mailbox').value = 'demo@example.org';
        const warn = document.getElementById('appConnWarn');
        ok('a warning names the other copy: ' + warn.textContent, !warn.hidden && warn.textContent.includes('Old Demo already runs Demo App'));
        window.__confirms.length = 0;
        await appGo();
        ok('it asked before going on', window.__confirms.some((t) => t.includes('Both would answer every email')));
        // The dialog's own question about the account (HB-0268) aside: what was made.
        const posts = window.__calls.slice(mark).filter((c) => c.method === 'POST' && c.path !== '/v1/apps/shared-check').map((c) => c.path);
        eq('create, its model, its account, then the install when ready', posts, ['/v1/agents', '/v1/agents/newapp1/model', '/v1/agents/newapp1/connections/attach', '/v1/agents/newapp1/app/pending']);
        eq('the account attached', window.__calls.slice(mark).find((c) => c.path === '/v1/agents/newapp1/connections/attach').body, { connectionId: 'c1' });
        const pend = window.__calls.slice(mark).find((c) => c.path === '/v1/agents/newapp1/app/pending');
        // The commit it read goes with it: the install takes that one, not where the branch is by then (HB-1939).
        eq('with the source, the commit read, the values and the confirmation', pend.body, { fromCreation: true, source: '~/demoapp', commit: 'c0ffee0123456789c0ffee0123456789c0ffee01', values: { mailbox: 'demo@example.org', mode: 'shadow' }, allowShared: true });
        ok('and the dialog closed', !appDlg.open);
        // A later step fails: the half-made agent is removed, so Create again
        // does not meet "name taken"; the tests' output shows (review, 2026-10-09).
        window.__answer['POST /v1/apps/inspect'] = [{ status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: { ...MAN, model: undefined },
          ask: [{ key: 'mailbox', label: 'its address', type: 'email', required: true }], connections: MAN.connections } }];
        window.__answer['POST /v1/agents'] = [{ status: 200, body: { id: 'newapp2', name: 'Demo App', state: 'PROVISIONING' } }];
        window.__answer['POST /v1/agents/newapp2/app/pending'] = [{ status: 400, body: { error: 'Its tests failed.', test: { ok: false, output: 'made-up test output: 1 failed' } } }];
        openAppDlg('create');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        document.getElementById('appConn').value = 'c2'; await appConnPicked();
        const mark2 = window.__calls.length;
        await appGo();
        ok('the failure is said: ' + document.getElementById('appErr').textContent, document.getElementById('appErr').textContent.includes('Its tests failed'));
        ok('with the tests\' output', !document.getElementById('appOut').hidden && document.getElementById('appOut').textContent.includes('made-up test output'));
        ok('the half-made agent is deleted', window.__calls.slice(mark2).some((c) => c.method === 'DELETE' && c.path === '/v1/agents/newapp2'));
        ok('the dialog stays open to try again', appDlg.open);
      } finally {
        for (const k of ['POST /v1/apps/inspect', 'POST /v1/agents', 'POST /v1/agents/newapp1/model', 'POST /v1/agents/newapp1/app/pending', 'POST /v1/agents/newapp2/app/pending']) if (window.__answer) delete window.__answer[k];
        delete window.__override['/v1/connections'];
        if (appDlg.open) appDlg.close();
        if (createDlg.open) createDlg.close();
        await refresh(false);
      }
    },
    // Saving a different Google OAuth client breaks the connections the old one made: it asks first, naming how many.
    googleClientChange: async () => {
      const msg = '1 Google connection was made with a different OAuth client. With this one, it stops working until each account is connected again.';
      try {
        window.__override['/v1/google-oauth/client'] = { configured: false, redirectUri: 'https://hatchabot.example.org/v1/connections/google/callback' };
        window.__override['/v1/connections'] = { connections: [{ id: 'c1', kind: 'google', email: 'mara@example.org', services: ['gmail'], createdAt: '2026-10-01T00:00:00Z', attachedTo: [], needsReconnect: true }] };
        await loadConnections();
        ok('a connection from the old client says to connect it again', !!document.querySelector('#connVault .conn-reconnect') && document.getElementById('connVault').textContent.includes('earlier OAuth client'));
        document.getElementById('connClientId').value = 'new-cid.apps.example.org';
        document.getElementById('connClientSecret').value = 'FAKE-FIXTURE-VALUE';
        window.__answer = window.__answer || {};
        window.__answer['PUT /v1/google-oauth/client'] = [{ status: 409, body: { error: msg, code: 'google_client_change', reconnect: 1 } }];
        window.__confirms.length = 0; window.__confirmAnswer = false;
        let mark = window.__calls.length;
        await saveOAuthClient();
        ok('it asked, naming how many: ' + window.__confirms.at(-1), (window.__confirms.at(-1) || '').includes('1 Google connection'));
        eq('declined: one PUT, nothing more', window.__calls.slice(mark).filter((c) => c.method === 'PUT').length, 1);
        window.__answer['PUT /v1/google-oauth/client'] = [{ status: 409, body: { error: msg, code: 'google_client_change', reconnect: 1 } }, { status: 200, body: { configured: true, clientId: 'new-cid.apps.example.org', reconnect: 1 } }];
        window.__confirmAnswer = true;
        mark = window.__calls.length;
        await saveOAuthClient();
        const puts = window.__calls.slice(mark).filter((c) => c.method === 'PUT');
        eq('confirmed: asked again with confirm', puts.map((c) => c.body.confirm ?? null), [null, true]);
        ok('the toast says how many to reconnect: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('1 connection must be connected again'));
        // A new secret for the same client: the toast says who gets it, and an agent still on the old one is not a check mark (HB-0427).
        window.__override['/v1/connections'] = { connections: [{ id: 'c1', kind: 'google', email: 'mara@example.org', services: ['gmail'], createdAt: '2026-10-01T00:00:00Z', secretPendingCount: 1, staleCount: 1, needsReconnect: false,
          attachedTo: [{ id: 'a3', name: 'Diary', state: 'RUNNING', attachedAt: '2026-09-01T00:00:00Z', materializedAt: '2026-09-02T00:00:00Z', stale: true, secretPending: false }, { id: 'a1', name: 'Mailer', state: 'STOPPED', attachedAt: '2026-10-01T00:00:00Z', materializedAt: '2026-10-02T00:00:00Z', stale: false, secretPending: true },
            { id: 'a2', name: 'Letters', state: 'RUNNING', attachedAt: '2026-10-01T00:00:00Z', materializedAt: '2026-10-03T00:00:00Z', stale: false, secretPending: false }] }] };
        await loadConnections();
        document.getElementById('connClientId').value = 'new-cid.apps.example.org';
        document.getElementById('connClientSecret').value = 'FAKE-FIXTURE-VALUE';
        window.__answer['PUT /v1/google-oauth/client'] = [{ status: 200, body: { configured: true, clientId: 'new-cid.apps.example.org', reconnect: 0, pushing: 1, waiting: 1 } }];
        await saveOAuthClient();
        const savedToast = document.getElementById('toastBox').textContent;
        ok('the toast says who gets the new secret: ' + savedToast, savedToast.includes('going to 1 running agent') && savedToast.includes('1 other gets it at the next start'));
        const vault = document.getElementById('connVault').textContent;
        ok('the account says one is waiting', vault.includes('1 waiting for the new secret'));
        const rowOf = (name) => [...document.querySelectorAll('#connVault .sub')].find((d) => d.textContent.includes(name) && d.textContent.includes('token pulled'));
        ok('the agent on the old secret is marked', rowOf('Mailer').textContent.includes('⚠') && rowOf('Mailer').textContent.includes('still has the old client secret'));
        // The account was connected again: its agents get the new sign-in by themselves (HB-1574).
        ok('the account says one is waiting for its new sign-in', vault.includes('1 waiting for the new sign-in'));
        ok('the agent on the earlier sign-in is marked, and told to do nothing', rowOf('Diary').textContent.includes('⚠') && /it gets the new one within about ten minutes while it runs, or at its next start/.test(rowOf('Diary').textContent) && !/re-attach/.test(vault));
        ok('the agent that has it keeps its check mark', rowOf('Letters').textContent.includes('✓') && !rowOf('Letters').textContent.includes('old client secret'));
      } finally {
        window.__confirmAnswer = true;
        if (window.__answer) delete window.__answer['PUT /v1/google-oauth/client'];
        delete window.__override['/v1/google-oauth/client'];
        delete window.__override['/v1/connections'];
      }
    },
    // A Google account connected again while its Remove ran: the server keeps the new consent,
    // and the page says so and keeps it listed, never "removed and revoked" (HB-1202).
    removeConnectionConnectedAgain: async () => {
      const row = { id: 'c1', kind: 'google', email: 'mara@example.org', services: ['gmail'], createdAt: '2026-10-05T00:00:00Z', attachedTo: [], needsReconnect: false };
      try {
        window.__override['/v1/google-oauth/client'] = { configured: true, clientId: 'cid.apps.example.org' };
        window.__override['/v1/connections'] = { connections: [row] };
        window.__answer = window.__answer || {};
        window.__answer['DELETE /v1/connections/c1'] = [{ status: 200, body: { removed: false, connectedAgain: true, pendingOn: 0 } }];
        window.__confirms.length = 0; window.__confirmAnswer = true;
        const mark = window.__calls.length;
        await removeConnection('c1', 'mara@example.org');
        const said = document.getElementById('toastBox').textContent;
        ok('it says the account was connected again and stays: ' + said, said.includes('mara@example.org was connected again while it was being removed, so the new connection stays') && !said.includes('removed and revoked'));
        ok('the list is read again', window.__calls.slice(mark).some((c) => c.method === 'GET' && c.path === '/v1/connections'));
        ok('and the account is still listed', document.getElementById('connVault').textContent.includes('mara@example.org'));
        // Removed, with agents not running that lose it at their next start: said too.
        window.__override['/v1/connections'] = { connections: [] };
        window.__answer['DELETE /v1/connections/c1'] = [{ status: 200, body: { removed: true, pendingOn: 2 } }];
        await removeConnection('c1', 'mara@example.org');
        const gone = document.getElementById('toastBox').textContent;
        ok('a removal says who loses it later: ' + gone, gone.includes('mara@example.org removed and revoked.') && gone.includes('2 agents could not lose it just now: it goes when a build there is over, or at the next start.'));
        ok('and it is gone from the list', !document.getElementById('connVault').textContent.includes('mara@example.org'));
      } finally {
        if (window.__answer) delete window.__answer['DELETE /v1/connections/c1'];
        delete window.__override['/v1/google-oauth/client'];
        delete window.__override['/v1/connections'];
      }
    },
    // Connect again, on an account's row, asks Google for the services that account has; Connect asks for
    // the ones ticked. A sign-in takes the old one's place, services and all (HB-2113).
    connectAgainAsksForItsServices: async () => {
      const row = { id: 'c1', kind: 'google', email: 'mara@example.org', services: ['gmail', 'sheets', 'docs'], createdAt: '2026-10-05T00:00:00Z', attachedTo: [], needsReconnect: true };
      const asked = () => window.__calls.filter((c) => c.method === 'POST' && c.path === '/v1/connections/google/start').map((c) => c.body.services);
      const open = window.open, opened = [];
      try {
        window.open = (url) => { opened.push(url); };
        window.__override['/v1/google-oauth/client'] = { configured: true, clientId: 'cid.apps.example.org' };
        window.__override['/v1/connections'] = { connections: [row] };
        scenarioReply('POST /v1/connections/google/start', { url: 'https://accounts.example.org/consent' });
        openAiDlg('conn');
        const press = async (find) => { const n = opened.length; (await until(find)).click(); await until(() => opened.length > n); };
        await press(() => byText('#connVault button', 'Connect again'));
        eq('its row asks for the services it has', asked().at(-1), ['gmail', 'sheets', 'docs']);
        await press(() => $('connGoBtn'));
        eq('Connect asks for those ticked', asked().at(-1), ['gmail', 'calendar', 'drive']);
      } finally {
        window.open = open;
        delete window.__override['/v1/google-oauth/client'];
        delete window.__override['/v1/connections'];
        if ($('aiDlg').open) $('aiDlg').close();
      }
    },
    // A removed account whose access Google has not confirmed ended is listed under the
    // connections, and one Hatchabot gave up on says to remove it by hand until marked done (HB-1336).
    connectionsStillEnding: async () => {
      scenarioReply('DELETE /v1/connections/ending/e1bb1bb1bb1bb1bb', { dismissed: true });
      const pending = { id: 'e0aa0aa0aa0aa0aa', email: 'old@example.org', since: '2026-11-20T08:00:00Z', tries: 3, lastTriedAt: '2026-11-20T08:20:00Z', lastAnswer: 'Google did not revoke it: Google answered 503', givenUpAt: null };
      const given = { id: 'e1bb1bb1bb1bb1bb', email: 'gone@example.org', since: '2026-11-01T08:00:00Z', tries: 144, lastTriedAt: '2026-11-09T08:00:00Z', lastAnswer: 'Google did not revoke it: no answer from Google: connect ETIMEDOUT', givenUpAt: '2026-11-09T08:00:00Z' };
      try {
        window.__override['/v1/google-oauth/client'] = { configured: true, clientId: 'cid.apps.example.org' };
        window.__override['/v1/connections'] = { connections: [], ending: [pending, given] };
        await loadConnections();
        const box = document.getElementById('connEnding');
        ok('the list of access still being ended shows', !box.hidden && box.textContent.includes('Access still being ended') && !box.textContent.includes('Removed, access'));
        const row = box.querySelector('.conn-ending');
        ok('one still being asked says so, with its last answer: ' + row.textContent, row.textContent.includes('old@example.org') && row.textContent.includes('not confirmed yet') && row.textContent.includes('Google answered 503') && row.textContent.includes('for at least a week'));
        ok('and has no Done button', !row.querySelector('button'));
        const gaveUp = box.querySelector('.conn-given-up');
        ok('one given up says to remove it by hand: ' + gaveUp.textContent, gaveUp.textContent.includes('gone@example.org') && gaveUp.textContent.includes('144 times') && gaveUp.textContent.includes('Remove the access by hand'));
        window.__override['/v1/connections'] = { connections: [], ending: [pending] };
        const mark = window.__calls.length;
        const done = gaveUp.querySelector('button');
        ok('its Done button is wired', done.getAttribute('data-on-click') === 'dismissConnEnding' && done.dataset.id === 'e1bb1bb1bb1bb1bb');
        await dismissConnEnding(done);
        ok('Done marks it done', window.__calls.slice(mark).some((c) => c.method === 'DELETE' && c.path === '/v1/connections/ending/e1bb1bb1bb1bb1bb'));
        ok('and it is no longer listed', !box.textContent.includes('gone@example.org') && box.textContent.includes('old@example.org'));
        // A removal Google did not confirm says it is listed there.
        window.__answer = window.__answer || {};
        window.__answer['DELETE /v1/connections/c9'] = [{ status: 200, body: { removed: true, pendingOn: 0, stillEnding: true } }];
        await removeConnection('c9', 'old@example.org');
        const said = document.getElementById('toastBox').textContent;
        ok('the removal says ending it is not confirmed yet: ' + said, said.includes('Ending its access at Google is not confirmed yet') && !said.includes('revoked'));
        // The token a reconnect with another project's client replaced: said as that, not as a removal (HB-1396).
        window.__override['/v1/connections'] = { connections: [], ending: [{ ...pending, id: 'e2cc2cc2cc2cc2cc', replaced: true }, { ...given, id: 'e3dd3dd3dd3dd3dd', replaced: true }] };
        await loadConnections();
        const again = box.querySelector('.conn-ending').textContent, gone2 = box.querySelector('.conn-given-up').textContent;
        ok('a replaced token still being ended says the account was connected again: ' + again, again.includes('connected again with another OAuth client') && again.includes('the access it gave the OAuth client used before') && !again.includes('removed 2026'));
        ok('and one given up names the earlier client\'s app: ' + gone2, gone2.includes('the app of that earlier client, not the one connected now'));
        // Revoked at Google, only the secret store kept Hatchabot's copy: never "not confirmed" (HB-1336 review).
        window.__override['/v1/connections'] = { connections: [], ending: [{ ...pending, id: 'e4ee4ee4ee4ee4ee', copyLeft: true, lastAnswer: 'the secret store did not delete it: locked' }] };
        await loadConnections();
        const copy = box.querySelector('.conn-ending').textContent;
        ok('one whose copy alone is left says Google\'s part is done: ' + copy, copy.includes("Google's part is done") && copy.includes('could not be deleted yet') && !copy.includes('not confirmed'));
        // Nothing left: the section goes.
        window.__override['/v1/connections'] = { connections: [], ending: [] };
        await loadConnections();
        ok('with nothing left the section is hidden', box.hidden);
      } finally {
        if (window.__answer) delete window.__answer['DELETE /v1/connections/c9'];
        delete window.__override['/v1/google-oauth/client'];
        delete window.__override['/v1/connections'];
      }
    },
    // An agent's Disconnect goes to the server, which detaches a platform account (it used to
    // pick the raw remove when /v1/connections failed, and the next rebuild imported it again).
    disconnectGoogleAccount: async () => {
      const key = 'DELETE /v1/agents/a1/connections/mara%40example.org';
      try {
        openV2Agent('a1', 'knowledge');
        window.__override['/v1/agents/a1/connections'] = { accounts: [] };
        window.__answer = window.__answer || {};
        window.__answer[key] = [{ status: 200, body: { removed: false, detached: true } }];
        window.__confirmAnswer = true;
        const mark = window.__calls.length;
        await disconnectAccount('mara@example.org');
        const sent = window.__calls.slice(mark).filter((c) => c.method !== 'GET').map((c) => c.method + ' ' + c.path);
        eq('one request: the server decides', sent, [key]);
        ok('a deferred removal is said: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('tried again as soon as the agent is free, or at its next start'));
      } finally {
        v2Close();
        if (window.__answer) delete window.__answer[key];
        delete window.__override['/v1/agents/a1/connections'];
      }
    },
    // Removing a repo source says to delete its deploy key on the repo's host too, and when the key is still on the agent.
    removeRepoSource: async () => {
      const key = 'DELETE /v1/agents/a1/data-sources/ds1';
      try {
        openV2Agent('a1', 'knowledge');
        sheetSession.editData = [{ id: 'ds1', kind: 'git', mountName: 'recipes', access: 'ro', repoUrl: 'git@example.org:example-owner/recipes.git' }];
        window.__answer = window.__answer || {};
        const gone = { repo: 'git@example.org:example-owner/recipes.git', scrubbed: false };
        window.__answer[key] = [{ status: 200, body: { dataSources: [], removedRepo: gone, removedKey: gone } }];
        window.__confirmAnswer = true;
        const asked = window.__confirms.length;
        await removeDataSource('ds1');
        const q = window.__confirms[asked] || '';
        ok('it asks first, saying the clone goes with what was not pushed (HB-0002): ' + q, q.includes('~/.openclaw/recipes') && q.includes('not pushed') && q.includes('deploy key'));
        const said = document.getElementById('toastBox').textContent;
        ok('it says to delete the key on the host: ' + said, said.includes('Deploy keys'));
        ok('and that taking it off the agent is retried', said.includes('at its next start'));
        // A public repo: no key to mention, and it went at once.
        sheetSession.editData = [{ id: 'ds1', kind: 'git', mountName: 'recipes', access: 'ro', repoUrl: 'https://example.org/example-owner/recipes.git' }];
        window.__answer[key] = [{ status: 200, body: { dataSources: [], removedRepo: { repo: 'https://example.org/example-owner/recipes.git', scrubbed: true } } }];
        const asked2 = window.__confirms.length;
        await removeDataSource('ds1');
        const q2 = window.__confirms[asked2] || '';
        ok('a public repo: the copy goes, no deploy key named: ' + q2, q2.includes('is deleted') && !q2.includes('deploy key'));
        const said2 = document.getElementById('toastBox').textContent;
        // No sheet open here, so the agent is named (agentPrefix).
        ok('and no rebuild asked for: ' + said2, said2.startsWith('Removed, with its copy') && !said2.includes('Rebuild'));
      } finally {
        v2Close();
        if (window.__answer) delete window.__answer[key];
      }
    },
    // A manifest field marked secret (an app password) was a plain text box (2026-10-10).
    appSecretField: async () => {
      demoAppInstall();
      const MAN = { app: 'demoapp', name: 'Demo App', tasks: [], config: { fields: [] }, connections: [] };
      const inspect = () => [{ status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: MAN, connections: [],
        ask: [{ key: 'mailbox', type: 'email', required: true }, { key: 'app_password', label: 'the mailbox app password', required: true, secret: true, default: 'made-up-default' }] } }];
      const open = async () => {
        window.__answer['POST /v1/apps/inspect'] = inspect();
        openAppDlg('install', 'a1');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        document.getElementById('appF_mailbox').value = 'demo@example.org';
      };
      const sent = (mark) => window.__calls.slice(mark).find((c) => c.method === 'POST' && c.path === '/v1/agents/a1/app');
      try {
        window.__answer = window.__answer || {};
        await open();
        const pw = document.getElementById('appF_app_password');
        ok('a secret field is a hidden box the browser does not autofill', pw.type === 'password' && pw.getAttribute('autocomplete') === 'new-password');
        eq('never filled in, not even with its default', pw.value, '');
        pw.value = ' made-up-secret ';
        let mark = window.__calls.length;
        await appGo();
        eq('it is sent as typed', sent(mark)?.body.values, { mailbox: 'demo@example.org', app_password: ' made-up-secret ' });
        await open();
        mark = window.__calls.length;
        await appGo();
        eq('left blank, it is not sent: the app keeps the one it has, or its default', sent(mark)?.body.values, { mailbox: 'demo@example.org' });
      } finally {
        if (window.__answer) delete window.__answer['POST /v1/apps/inspect'];
        if (appDlg.open) appDlg.close();
        await refresh(false);
      }
    },
    // The App form (app audit, 2026-10-27): the default AI source, the chat filled in, an account that failed to attach.
    appFormChecks: async () => {
      sharedCheckReply();
      const MAN = { app: 'demoapp', name: 'Demo App', chat: 'Run cd {app_dir} for {agent}.', tasks: [], config: { fields: [] }, connections: [{ kind: 'google', purpose: 'its mailbox', field: 'mailbox' }] };
      const read = { status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: MAN, connections: MAN.connections, ask: [{ key: 'mailbox', type: 'email', required: true }] } };
      const FILLED = 'Run cd /home/node/.openclaw/apps/demoapp/current for garden-helper.';
      const keys = ['POST /v1/apps/inspect', 'POST /v1/agents', 'POST /v1/agents/newapp3/connections/attach', 'POST /v1/agents/newapp3/app/pending', 'POST /v1/agents/a1/connections/attach'];
      const prevProfiles = profiles;
      try {
        window.__answer = window.__answer || {};
        window.__override['/v1/connections'] = { connections: [{ id: 'c2', kind: 'google', email: 'other@example.org', attachedTo: [] }] };
        // The default source moved below another: it is still the one picked (HB-0258).
        profiles = [{ id: 'pay', name: 'API key', vendor: 'anthropic', defaultSource: false }, { id: 'plan', name: 'Plan', vendor: 'anthropic', defaultSource: true }];
        window.__answer['POST /v1/apps/inspect'] = [read, { status: 200, body: { ...read.body, chat: FILLED } }];
        window.__answer['POST /v1/agents'] = [{ status: 200, body: { id: 'newapp3', name: 'Garden Helper', state: 'PROVISIONING' } }];
        window.__answer['POST /v1/agents/newapp3/connections/attach'] = [{ status: 200, body: { attached: true, live: false } }];
        window.__answer['POST /v1/agents/newapp3/app/pending'] = [{ status: 200, body: { pending: true, app: 'demoapp', name: 'Demo App' } }];
        openAppDlg('create');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        eq('the default AI source is picked', document.getElementById('appProfile').value, 'plan');
        document.getElementById('appName').value = 'Garden Helper';
        document.getElementById('appConn').value = 'c2'; await appConnPicked();
        let mark = window.__calls.length;
        await appGo();
        let sent = window.__calls.slice(mark);
        const look = sent.find((c) => c.path === '/v1/apps/inspect');
        // At the commit the dialog read, so SOUL.md and the install are one release (HB-1939).
        eq('its chat is asked for, for this name, at the commit read', look && look.body, { source: '~/demoapp', ref: 'c0ffee0123456789c0ffee0123456789c0ffee01', name: 'Garden Helper' });
        const made = sent.find((c) => c.method === 'POST' && c.path === '/v1/agents');
        eq('the new agent gets the default source', made && made.body.aiProfileId, 'plan');
        eq('and the chat filled in (HB-0259)', made && made.body.persona, FILLED);
        ok('a new agent: an account not live yet is fine', sent.some((c) => c.path === '/v1/agents/newapp3/app/pending') && !appDlg.open);
        // Into a running agent: the account went on but could not be set up in it. Nothing is installed (HB-0257).
        window.__answer['POST /v1/apps/inspect'] = [read];
        window.__answer['POST /v1/agents/a1/connections/attach'] = [{ status: 200, body: { attached: true, live: false, error: 'made-up import failure' } }];
        openAppDlg('install', 'a1');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        document.getElementById('appConn').value = 'c2'; await appConnPicked();
        mark = window.__calls.length;
        await appGo();
        sent = window.__calls.slice(mark);
        const err = document.getElementById('appErr').textContent;
        ok('it says the account failed, and why: ' + err, err.includes('other@example.org is attached, but could not be set up') && err.includes('made-up import failure'));
        ok('the account was attached', sent.some((c) => c.path === '/v1/agents/a1/connections/attach'));
        ok('nothing was installed', !sent.some((c) => c.path === '/v1/agents/a1/app'));
        ok('the dialog stays open to try again', appDlg.open);
        ok('it never says it is running: ' + document.getElementById('toastBox').textContent, !document.getElementById('toastBox').textContent.includes('installed and running'));
      } finally {
        profiles = prevProfiles;
        for (const k of keys) if (window.__answer) delete window.__answer[k];
        delete window.__override['/v1/connections'];
        if (appDlg.open) appDlg.close();
        await refresh(false);
      }
    },
    // HB-0268: the dialog asks the server which copies of the app clash, as the install's own check reads them. Another
    // agent attached to the account whose copy reads another mailbox is no clash: no warning, no "Install anyway?".
    appSharedCheckIsLive: async () => {
      const MAN = { app: 'demoapp', name: 'Demo App', tasks: [], config: { fields: [] }, connections: [{ kind: 'google', purpose: 'its mailbox', field: 'mailbox' }] };
      const read = { status: 200, body: { sha: 'c0ffee0123456789c0ffee0123456789c0ffee01', manifest: MAN, connections: MAN.connections, ask: [{ key: 'mailbox', type: 'email', required: true }] } };
      const none = { status: 200, body: { email: 'demo@example.org', clashes: [] } };
      const keys = ['POST /v1/apps/inspect', 'POST /v1/apps/shared-check', 'POST /v1/agents/a1/connections/attach'];
      demoAppInstall();
      try {
        window.__answer = window.__answer || {};
        window.__override['/v1/connections'] = { connections: [
          { id: 'c1', kind: 'google', email: 'demo@example.org', attachedTo: [{ id: 'old1', name: 'Old Demo', state: 'RUNNING', app: 'demoapp' }] }] };
        window.__answer['POST /v1/apps/inspect'] = [read, read];
        window.__answer['POST /v1/apps/shared-check'] = [none, none];
        window.__answer['POST /v1/agents/a1/connections/attach'] = [{ status: 200, body: { attached: true, live: true } }];
        openAppDlg('install', 'a1');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        document.getElementById('appConn').value = 'c1'; await appConnPicked();
        const warn = document.getElementById('appConnWarn');
        ok('only who else uses the account: ' + warn.textContent, !warn.hidden && warn.textContent.includes('Also used by Old Demo') && !warn.textContent.includes('already run'));
        eq('it asked the server, for this agent', window.__calls.find((c) => c.path === '/v1/apps/shared-check')?.body, { app: 'demoapp', connectionId: 'c1', agentId: 'a1' });
        window.__confirms.length = 0;
        const mark = window.__calls.length;
        await appGo();
        ok('no "Install anyway?"', !window.__confirms.some((t) => t.includes('Both would answer every email')));
        const install = window.__calls.slice(mark).find((c) => c.method === 'POST' && c.path === '/v1/agents/a1/app');
        eq('installed without allowShared', install && install.body, { source: '~/demoapp', values: { mailbox: 'demo@example.org' } });
        // The server cannot be asked: the page goes by the account's attachments, as before.
        window.__answer['POST /v1/apps/shared-check'] = [{ reject: 'Failed to fetch' }];
        openAppDlg('install', 'a1');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        document.getElementById('appConn').value = 'c1'; await appConnPicked();
        ok('unasked, the attached copy is warned of: ' + document.getElementById('appConnWarn').textContent, document.getElementById('appConnWarn').textContent.includes('Old Demo already runs Demo App'));
        // At the public address with no fresh second factor (the check is a step-up route): picking an
        // account asks for none, and goes by the attachments; the press asks (release review, v2.210.0).
        const STEP = { status: 401, body: { error: 'second factor required', secondFactor: 'step-up' } };
        window.__answer['POST /v1/apps/shared-check'] = [STEP, STEP];
        window.__answer['POST /v1/apps/inspect'] = [read];
        openAppDlg('install', 'a1');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        document.getElementById('appConn').value = 'c1';
        // A prompt would hold the pick until answered: watch for it beside the pick, and drop it.
        const picked = appConnPicked().then(() => 'picked', () => 'picked');
        const prompted = await Promise.race([picked, until(() => $('sfDlg').open && 'prompted').catch(() => 'picked')]);
        if (prompted === 'prompted') { sfDrop(); await picked; }
        ok('picking an account opens no second-factor prompt', prompted === 'picked' && !$('sfDlg').open);
        ok('refused, the attached copy is warned of: ' + document.getElementById('appConnWarn').textContent, document.getElementById('appConnWarn').textContent.includes('Old Demo already runs Demo App'));
        // The press still asks for it: dropped, the install goes by the attachments and asks "Install anyway?" (No here).
        window.__answer['POST /v1/apps/shared-check'] = [STEP];
        window.__confirms.length = 0; window.__confirmAnswer = false;
        try {
          const press = appGo();
          const asked = await until(() => $('sfDlg').open).then(() => true, () => false);
          ok('the Install press asks for the second factor', asked);
          if (asked) sfDrop();
          await press;
          ok('then asks "Install anyway?" by the attachments', window.__confirms.some((t) => t.includes('Both would answer every email')));
          eq('and installs nothing on a No', window.__calls.filter((c) => c.method === 'POST' && c.path === '/v1/agents/a1/app').length, 1);
        } finally { window.__confirmAnswer = true; }
        // No setting of this app names the account: the install checks nothing, and nor does the dialog.
        const bare = { ...read.body, manifest: { ...MAN, connections: [{ kind: 'google', purpose: 'its mailbox' }] }, connections: [{ kind: 'google', purpose: 'its mailbox' }], ask: [] };
        window.__answer['POST /v1/apps/inspect'] = [{ status: 200, body: bare }];
        openAppDlg('install', 'a1');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        const asks = window.__calls.filter((c) => c.path === '/v1/apps/shared-check').length;
        document.getElementById('appConn').value = 'c1'; await appConnPicked();
        eq('nothing asked of the server', window.__calls.filter((c) => c.path === '/v1/apps/shared-check').length, asks);
        ok('no warning of a clash: ' + document.getElementById('appConnWarn').textContent, !document.getElementById('appConnWarn').textContent.includes('already run'));
      } finally {
        for (const k of keys) if (window.__answer) delete window.__answer[k];
        delete window.__override['/v1/connections'];
        if (appDlg.open) appDlg.close();
        await refresh(false);
      }
    },
    // Workflow audit, 2026-10-10: what an update says it did (#97 #121), and a second read that fails (#96).
    appUpdateSays: async () => {
      const SHA = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0', NEW = 'f00dfeed1234f00dfeed1234f00dfeed1234f00d';
      const APP = { app: 'demoapp', name: 'Demo App', source: '/home/tester/demoapp', ref: 'HEAD', sha: SHA, previousSha: null,
        installedAt: new Date(Date.now() - 3600e3).toISOString(), testOk: null, tasks: ['demoapp-tick'] };
      const toastSays = () => document.getElementById('toastBox').textContent;
      const press = async (answer, until_) => {
        window.__answer['POST /v1/agents/a1/app/update'] = [answer];
        v2AppCache = null; v2Close(); openV2Agent('a1', 'overview');
        await until(() => document.getElementById('v2AppUpdateBtn') && !document.getElementById('v2AppUpdateBtn').disabled);
        document.getElementById('toastBox').textContent = '';
        document.getElementById('v2AppUpdateBtn').click();
        await until(until_);
        return toastSays();
      };
      try {
        window.__answer = window.__answer || {};
        window.__override['/v1/agents/a1/app'] = { app: APP, pending: null, canChange: true };
        const details = window.__override['/v1/agents/a1/app'];
        details.app = { ...APP, hasFilledSettings: true };
        const check = 'GET /v1/agents/a1/app?checkSettings=true';
        const agent = v2Find('a1');
        const { botUsername, state, runtimeRef } = agent;
        let status = 'current';
        const checks = () => window.__calls.filter(c => c.method + ' ' + c.url === check).length;
        scenarioReply(check, () => ({ ...details, settingsStatus: status }));
        try {
          v2AppCache = null; v2Close(); openV2Agent('a1', 'overview');
          await until(() => v2AppCache?.settingsStatus === 'current');
          ok('current settings have no Update needed prompt', !$('v2AppRow').textContent.includes('Update needed'));

          status = 'update-needed';
          agent.botUsername = 'gardenbot';
          v2RefreshSheet();
          await until(() => $('v2AppRow')?.textContent.includes('Update needed'));
          ok('the owner can refresh the stale settings', !$('v2AppUpdateBtn').disabled);

          status = 'unknown';
          agent.runtimeRef = 'mock://replacement';
          v2RefreshSheet();
          await until(() => $('v2AppRow')?.textContent.includes('Press Update for details'));
          const before = checks();
          agent.state = 'STOPPED';
          v2RefreshSheet();
          await until(() => byText('#v2AppRow', 'Demo App') && !$('v2AppUpdateBtn'));
          ok('a stopped agent has no Update prompt', !$('v2AppRow').textContent.includes('Press Update') && !$('v2AppRow').textContent.includes('Update needed'));
          eq('stopping skips the live check', checks(), before);
        } finally {
          Object.assign(agent, { botUsername, state, runtimeRef });
          details.app = APP;
          delete window.__routes[check];
        }
        // A release with no tests: it says so, never that they passed.
        let said = await press({ status: 200, body: { app: { ...APP, sha: NEW }, test: null } }, () => toastSays().includes('Updated to f00dfeed1234'));
        ok('no tests: not "its tests passed": ' + said, !said.includes('tests passed') && said.includes('no tests'));
        said = await press({ status: 200, body: { app: { ...APP, sha: NEW }, test: { ok: true, output: 'OK' } } }, () => toastSays().includes('Updated to f00dfeed1234'));
        ok('tests that ran and passed: said: ' + said, said.includes('its tests passed'));
        // Failures: "unchanged" only when the server says so.
        said = await press({ status: 400, body: { error: 'Its tests failed, so f00dfeed1234 was not switched on.', unchanged: true } }, () => toastSays().startsWith('Not updated'));
        ok('nothing changed, said by the server: unchanged: ' + said, said.includes('the running version is unchanged'));
        said = await press({ status: 400, body: { error: 'Could not schedule demoapp-tick. Putting a1b2c3d4e5f6 back failed too (no output). It waits for your choice on its page.', unchanged: false, held: true } }, () => toastSays().startsWith('Not updated'));
        ok('put-back failed: never "unchanged", and where to choose: ' + said, !said.includes('unchanged') && said.includes('could not be put back'));
        ok('and the message is on the page', document.getElementById('v2AppOut').textContent.includes('back failed too'));
        said = await press({ status: 400, body: { error: 'Could not schedule demoapp-tick. Its scheduled tasks could not be confirmed: the list could not be read.', unchanged: false } }, () => toastSays().startsWith('Not updated'));
        ok('tasks not confirmed: not "unchanged" either: ' + said, !said.includes('unchanged') && said.includes('may not be as it was'));
        v2Close();
        // The dialog: a second read that fails forgets the first, so Install cannot install it.
        const MAN = { app: 'demoapp', name: 'Demo App', tasks: [], config: { fields: [] }, connections: [] };
        window.__answer['POST /v1/apps/inspect'] = [
          { status: 200, body: { sha: SHA, manifest: MAN, connections: [], ask: [{ key: 'mode', default: 'shadow' }] } },
          { status: 400, body: { error: 'No folder at /home/tester/otherapp.' } }];
        openAppDlg('install', 'a1');
        document.getElementById('appSource').value = '~/demoapp';
        await appRead();
        ok('the first read offers Install', !document.getElementById('appGoBtn').disabled && !!document.getElementById('appF_mode'));
        document.getElementById('appSource').value = '~/otherapp';
        await appRead();
        ok('a failed second read: Install is off, the first repo forgotten', document.getElementById('appGoBtn').disabled && appInspected === null);
        ok('and its form is gone', !document.getElementById('appF_mode'));
        eq('the error says why', document.getElementById('appErr').textContent, 'No folder at /home/tester/otherapp.');
      } finally {
        delete window.__override['/v1/agents/a1/app'];
        if (window.__answer) { delete window.__answer['POST /v1/agents/a1/app/update']; delete window.__answer['POST /v1/apps/inspect']; }
        if (appDlg.open) appDlg.close();
        if (typeof v2AgentId !== 'undefined' && v2AgentId) v2Close();
      }
    },
    // The tooltip's three parts (2026-10-07): doing / cost and spending alarm / runtime (version, uptime, restarts).
    tooltipParts: async () => {
      const month = new Date().toISOString().slice(0, 7);
      try {
        await costFixture();
        await withAgents((a) => a.name === 'Meal Planner' ? { ...a, state: 'RUNNING', persona: 'Plans the week of meals for a family of four', openclawVersion: '2026.9.6',
            model: 'claude-sonnet-5', updateAvailable: true, startedAt: new Date(Date.now() - (3 * 60 + 12) * 60e3 - 20e3).toISOString(), restarts: 1, lastExitCode: 135,
            rebuildDueAt: '2099-03-14T03:00:00.000Z', spendStep: { every: 50, month, spent: 12, passed: 0, next: 50 } }
          : a.name === 'Tax Filing' ? { ...a, state: 'RUNNING', openclawVersion: '2026.9.6', startedAt: new Date(Date.now() - 3 * 86400e3).toISOString(),
            rebuildDueAt: new Date(Date.now() - 86400e3).toISOString(), spendStep: { every: 20, month, spent: 0, passed: 0, next: 20 } } : undefined);
        const tip = tipText('Meal Planner');
        ok('its cost: ' + tip, tip.includes('at API prices'));
        ok('its spending alarm', tip.includes('🔔 Alarm every $50 · next at $50'));
        ok('its model and uptime on one line', tip.includes('claude-sonnet-5 · up 3 h 12 min'));
        ok('OpenClaw version and update', tip.includes('OpenClaw 2026.9.6 · update ready'));
        ok('the restart and how it ended', tip.includes('Restarted by itself once since rebuild (last: a memory fault)'));
        const dueDay = new Date('2099-03-14T03:00:00.000Z').toLocaleDateString([], { month: 'short', day: 'numeric' });
        ok('when its next rebuild is due (HB-1611): ' + tip, tip.includes(`Next rebuild due ${dueDay}, in the quiet hours`));
        ok('no persona any more', !tip.includes('Plans the week'));
        v2ShowTip(tile('Meal Planner'));
        const parts = [...document.querySelectorAll('#v2Tip .v2tipsec')].map((s) => s.classList.contains('v2tipcost') ? 'cost' : 'runtime');
        document.getElementById('v2Tip').hidden = true;
        eq('two parts, cost first', parts, ['cost', 'runtime']);
        const tax = tipText('Tax Filing');
        ok('the alarm shows without use in the window: ' + tax, tax.includes('🔔 Alarm every $20'));
        ok('days of uptime', /up 3 days/i.test(tax));
        ok('no restart line when it never restarted', !tax.includes('Restarted'));
        ok('a rebuild already due says so (HB-1611): ' + tax, tax.includes('Rebuild due: in the next quiet hours'));
        const plain = tipText('Homework Helper');
        ok('no due line without a due date', !plain.includes('Rebuild due') && !plain.includes('Next rebuild'));
      } finally { await costCleanup(); await agentsCleanup(); }
    },
    // Chris, 2026-11-09: the tooltip was so big it was hard to drag an icon to another group. Pushed up
    // to fit, it covered the icon and the groups around it, and it stayed up while the icon was pressed.
    tooltipCompact: async () => {
      const tip = document.getElementById('v2Tip');
      const mins = (m) => new Date(Date.now() - m * 60000).toISOString();
      const recent = v2Recent, pad = document.body.style.paddingBottom, padTop = document.body.style.paddingTop;
      const overlaps = (a, b) => a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left;
      try {
        await withAgents((a) => a.name === 'Meal Planner' ? { ...a, state: 'RUNNING', openclawVersion: '2026.9.8', model: 'claude-sonnet-5', updateAvailable: true,
            startedAt: mins(200), restarts: 3, lastExitCode: 137,
            // Five reasons of different kinds (each kind is one reason).
            stuck: [{ id: 'ti_1', kind: 'channel-retry', text: 'Stuck: Telegram message retried 6 times since 08:19' }], pendingAction: { type: 'bot_token' },
            botNamePending: { name: 'Meals' }, memoryCapHits: 3, imageTrial: true, image: 'hatchabot-runtime:trial' } : undefined);
        const meal = agents.find((a) => a.name === 'Meal Planner');
        const why = v2Status(meal).why.length;
        v2ShowTip(tile('Meal Planner'));
        const items = [...tip.querySelectorAll('li')].map((li) => li.textContent);
        ok('more than three reasons to show: ' + why, why > 3);
        eq('three reasons, then how many more', items.length, 4);
        eq('the count of the rest', items[3], '+' + (why - 3) + ' more on its page');
        const run = tip.querySelector('.v2tiprun').textContent;
        ok('model and uptime on one line: ' + run, run.includes('claude-sonnet-5 · up 3 h 20 min') && run.includes('OpenClaw 2026.9.8 · update ready'));
        ok('the restart in short', run.includes('Restarted by itself 3 times since rebuild (last: killed, usually for memory)'));
        // The last line: two lines at most; the tile's label still reads it all.
        const said = 'Robin: can we swap Thursday for the lentil soup, and is there anything on the list we already have in the pantry?';
        v2Recent = new Map([[agents.find((a) => a.name === 'Homework Helper').id, { at: mins(2), said }]]);
        v2ShowTip(tile('Homework Helper'));
        const prev = tip.querySelector('.v2tipprev'), lh = parseFloat(getComputedStyle(tip).lineHeight);
        ok('the whole line is there', prev.textContent.includes(said));
        ok('shown on two lines at most: ' + prev.getBoundingClientRect().height + ' for ' + lh, prev.getBoundingClientRect().height <= 2 * lh + 1 && prev.scrollHeight > prev.clientHeight);
        // Low on the screen: above the icon, not pushed up over it. Padding above and below, so
        // the page can scroll the icon to the foot of the window wherever the tiles start
        // (it once relied on the setup guide left open above them by an earlier scenario).
        document.body.style.paddingBottom = '2000px';
        document.body.style.paddingTop = innerHeight + 'px';
        const t = tile('Meal Planner');
        window.scrollBy(0, t.querySelector('.v2ic').getBoundingClientRect().bottom - (innerHeight - 30));
        v2ShowTip(t);
        const ic = t.querySelector('.v2ic').getBoundingClientRect(), r = tip.getBoundingClientRect();
        ok('no room below (' + Math.round(innerHeight - ic.bottom) + ' px for ' + Math.round(r.height) + ')', innerHeight - ic.bottom - 18 < r.height);
        ok('so it is above the icon: ' + Math.round(r.bottom) + ' ≤ ' + Math.round(ic.top), r.bottom <= ic.top);
        for (const x of document.querySelectorAll('#v2groups .v2agent')) {
          const b = x.querySelector('.v2ic').getBoundingClientRect();
          if (b.top < 0 || b.bottom > innerHeight) continue;
          v2ShowTip(x);
          const tr = tip.getBoundingClientRect();
          if (b.top - 18 < tr.height && innerHeight - b.bottom - 18 < tr.height) continue; // no room either way
          ok(x.textContent.trim().slice(0, 30) + ': its tooltip leaves the icon in sight', !overlaps(tr, b));
        }
        window.scrollTo(0, 0); document.body.style.paddingBottom = pad; document.body.style.paddingTop = padTop;
        // A press may start a drag: the tooltip goes, and comes back only on the next hover.
        const d = document.querySelector('#v2groups .v2agent:not([data-v2fixed])');
        ok('a tile that can be dragged', !!d);
        v2ShowTip(d); ok('shown on hover', !tip.hidden);
        const b = d.getBoundingClientRect(), at = { bubbles: true, button: 0, pointerId: 7, pointerType: 'mouse', clientX: b.left + 10, clientY: b.top + 10 };
        d.dispatchEvent(new PointerEvent('pointerdown', at));
        ok('a press hides it', tip.hidden);
        d.querySelector('.v2ic').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        ok('moving over the icon while pressed does not bring it back', tip.hidden);
        window.dispatchEvent(new PointerEvent('pointerup', at));
        ok('the press is over', !v2drag.st && !v2drag.active);
        d.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        ok('the next hover shows it', !tip.hidden);
      } finally {
        tip.hidden = true; window.scrollTo(0, 0); document.body.style.paddingBottom = pad; document.body.style.paddingTop = padTop;
        v2Recent = recent; await agentsCleanup();
      }
    },
  });
