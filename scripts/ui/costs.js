  // ---- Cost badges ("$12/wk") and View by → Cost (made-up figures) ----
  const COSTS = (() => {
    const c = (weekly, extra = {}) => ({ cost: weekly, weekly, monthly: Math.round(weekly * 30 / 7 * 100) / 100, tier: weekly >= 100 ? 4 : weekly >= 50 ? 3 : weekly >= 10 ? 2 : 1, priced: true, ...extra });
    return { days: 7, at: new Date().toISOString(), bands: [10, 50, 100], agents: {
      a1: c(1240),                   // Homework Helper: $1.2k/wk, gold
      a2: c(240),                    // Soccer Schedule
      a3: c(64),                     // Piano Practice
      a4: c(18, { plan: true }),     // Meal Planner, on the household's Claude plan
      a5: c(4),                      // Grocery Runner
      a6: c(0.4),                    // Home Maintenance: under $1, no badge
      a7: { ...c(0), tier: 1, priced: false }, // Travel Planner: no price known
      a8: c(120),                    // Budget Tracker
      a9: { ...c(0), tier: 1, local: true },   // Stock Watcher: a local model
      a10: { ...c(0), tier: 0 },     // Tax Filing: nothing this week
      a11: c(12),                    // To Do
      a12: c(0.9),                   // Garden Notes: no badge
      a13: c(52),                    // Car Upkeep
      a14: c(7),                     // Hatchabot
    } };
  })();
  // v2LoadCosts asked while a read is out only queues a re-read (fire-and-forget, #93), so a fixture
  // set right after another load could be checked before its own read came back (CI, 2026-10-23).
  const costFixture = async (body = COSTS) => { window.__override['/v1/costs'] = body; await v2LoadCosts(true); await until(() => !v2CostsBusy && !v2CostsAgain); };
  const costCleanup = async () => {
    delete window.__override['/v1/costs']; delete window.__override['/v1/model-prices'];
    v2SetView('group'); await v2LoadCosts(true); // the stub answers {}: no costs
    await refresh(false);
  };
  const chipOf = (name) => tile(name)?.querySelector('.v2cost') || null;
  const tipText = (name) => { const t = tile(name); v2ShowTip(t); const txt = document.getElementById('v2Tip').textContent.replace(/\u00a0/g, ' '); document.getElementById('v2Tip').hidden = true; return txt; };
  const tileSizes = () => [...document.querySelectorAll('#v2groups .v2agent')].map((t) => t.getBoundingClientRect().height + 'x' + t.getBoundingClientRect().width);
  Object.assign(T, {
    costBadges: async () => {
      try {
        const before = tileSizes();
        await costFixture();
        ok('asked for a week (the default window)', calls('GET', /^\/v1\/costs$/).some((c) => c.url.includes('period=1w')));
        eq('Homework Helper', chipOf('Homework Helper')?.textContent, '$1.2k/wk');
        ok('$100 a week and more take the gold wash', chipOf('Homework Helper').classList.contains('v2cost-hi') && chipOf('Budget Tracker').classList.contains('v2cost-hi'));
        eq('Soccer Schedule', chipOf('Soccer Schedule')?.textContent, '$240/wk');
        eq('Meal Planner', chipOf('Meal Planner')?.textContent, '$18/wk');
        ok('under $100 is the quiet chip', !chipOf('Meal Planner').classList.contains('v2cost-hi') && !chipOf('Car Upkeep').classList.contains('v2cost-hi'));
        eq('Grocery Runner, $1 and up', chipOf('Grocery Runner')?.textContent, '$4/wk');
        for (const name of ['Home Maintenance', 'Garden Notes', 'Travel Planner', 'Stock Watcher', 'Tax Filing']) ok(name + ': no badge (under $1, no price, local, or no use)', !chipOf(name));
        eq('tiles keep their size', tileSizes(), before);
        ok('the tile says it out loud', tile('Meal Planner').getAttribute('aria-label').includes('about $18 a week at API prices'));
        const chip = chipOf('Homework Helper').getBoundingClientRect(), ic = tile('Homework Helper').querySelector('.v2ic').getBoundingClientRect();
        ok('the chip sits on the icon\'s top edge, centred', chip.top < ic.top && chip.bottom > ic.top && Math.abs((chip.left + chip.right) / 2 - (ic.left + ic.right) / 2) < 2);
        // Loaded with the list poll, at most every 5 minutes.
        const n = calls('GET', /^\/v1\/costs$/).length;
        await refresh(false); await refresh(false);
        eq('not re-read on every poll', calls('GET', /^\/v1\/costs$/).length, n);
      } finally { await costCleanup(); }
    },
    costTooltip: async () => {
      try {
        await costFixture();
        for (const v of ['group', 'activity', 'cost']) {
          v2SetView(v); await sleep(30);
          const meal = tipText('Meal Planner');
          ok(v + ': the week and the month: ' + meal, meal.includes('≈ $18/wk at API prices (≈ $77/mo)'));
          ok(v + ': the plan note', meal.includes('Counts against your Claude plan'));
        }
        v2SetView('group');
        ok('no plan note on an API-priced agent', tipText('Car Upkeep').includes('≈ $52/wk') && !tipText('Car Upkeep').includes('Claude plan'));
        ok('no price known', tipText('Travel Planner').includes('no price known'));
        ok('a local model', tipText('Stock Watcher').includes('local model'));
        ok('nothing for a quiet week', !tipText('Tax Filing').includes('API prices'));
      } finally { await costCleanup(); }
    },
    costView: async () => {
      try {
        await costFixture();
        const btn = byText('.v2views button', 'Cost'); ok('a Cost view', !!btn);
        btn.click(); await sleep(50);
        ok('the view switched', v2View === 'cost');
        const heads = [...document.querySelectorAll('#v2groups .v2ghead h3')].map((h) => h.textContent);
        eq('sections, dearest first', heads.filter((h) => h !== 'Archived'), ['>$100/wk', '$50–100/wk', '$10–50/wk', '<$10/wk', 'No price known', 'No usage']);
        const sec = (label) => [...document.querySelectorAll('#v2groups .v2group')].find((g) => g.querySelector('h3').textContent === label);
        const namesIn = (label) => [...sec(label).querySelectorAll('.v2agent .v2name')].map((n) => n.textContent);
        eq('most expensive first', namesIn('>$100/wk'), ['Homework Helper', 'Soccer Schedule', 'Budget Tracker']);
        eq('$50–100', namesIn('$50–100/wk'), ['Piano Practice', 'Car Upkeep']);
        eq('the manager stays first; then dearest', namesIn('<$10/wk'), ['Hatchabot', 'Grocery Runner', 'Garden Notes', 'Home Maintenance', 'Stock Watcher']);
        eq('the week\'s total in the header', sec('>$100/wk').querySelector('.v2gnote')?.textContent, '($1,600 total)');
        eq('$10–50 total', sec('$10–50/wk').querySelector('.v2gnote')?.textContent, '($30 total)');
        ok('a band heading stays as written ("/wk", not "/WK")', getComputedStyle(sec('>$100/wk').querySelector('h3')).textTransform === 'none');
        ok('other headings keep the house capitals', getComputedStyle(sec('No usage').querySelector('h3')).textTransform === 'uppercase');
        ok('no total where nothing is priced', !sec('No usage').querySelector('.v2gnote'));
        // The Sort control works here as elsewhere; Cost is its own, first, choice in this view.
        const sortBtns = () => [...document.querySelectorAll('.v2binsort button')].map((b) => b.textContent.replace(/ [▲▼]$/, ''));
        eq('sort buttons', sortBtns(), ['Cost', 'Age', 'Name', 'Activity', 'My order']);
        byText('.v2binsort button', 'Name').click(); await sleep(30);
        eq('Name A→Z inside a band', namesIn('>$100/wk'), ['Budget Tracker', 'Homework Helper', 'Soccer Schedule']);
        byText('.v2binsort button', 'Cost').click(); await sleep(30);
        eq('back to dearest first', namesIn('>$100/wk'), ['Homework Helper', 'Soccer Schedule', 'Budget Tracker']);
        byText('.v2binsort button', 'Cost').click(); await sleep(30);
        eq('again: cheapest first', namesIn('>$100/wk'), ['Budget Tracker', 'Soccer Schedule', 'Homework Helper']);
        byText('.v2binsort button', 'Cost').click(); await sleep(30);
        const groupsSort = JSON.stringify(v2Sort);
        byText('.v2views button', 'Groups').click(); await sleep(30);
        eq('Groups has no Cost sort', sortBtns(), ['Age', 'Name', 'Activity', 'My order']);
        eq('the other views keep their own sort', JSON.stringify(v2Sort), groupsSort);
      } finally { await costCleanup(); }
    },
    costPeriods: async () => {
      try {
        await costFixture();
        v2SetView('cost'); await sleep(30);
        const pills = () => [...document.querySelectorAll('.v2costbar .su-period')];
        eq('eight windows', pills().map((b) => b.textContent), ['1 hr', '3 hr', '6 hr', '9 hr', '12 hr', '1 day', '1 wk', '1 mo']);
        eq('a week by default', pills().filter((b) => b.classList.contains('on')).map((b) => b.textContent), ['1 wk']);
        // Three hours: the server's answer for that window (made-up figures).
        const c = (cost, tier, extra = {}) => ({ cost, weekly: Math.round(cost * 56 * 100) / 100, monthly: Math.round(cost * 240 * 100) / 100, tier, priced: true, ...extra });
        window.__override['/v1/costs'] = { days: 0.125, period: '3h', hours: 3, bands: [0.2, 1, 2], chipMin: 0.02, suffix: '/3h', at: new Date().toISOString(), agents: {
          a1: c(2.5, 4), a5: c(0.35, 2), a12: c(0.01, 1), a4: c(1.2, 3, { plan: true }), a10: { ...c(0, 0) },
        } };
        const mark = window.__calls.length;
        byText('.v2costbar button', '3 hr').click();
        await until(() => v2Costs?.period === '3h');
        ok('asked for 3 hours', window.__calls.slice(mark).some((x) => x.method === 'GET' && x.url.includes('/v1/costs?period=3h')));
        await sleep(30);
        eq('the pill moved', pills().filter((b) => b.classList.contains('on')).map((b) => b.textContent), ['3 hr']);
        eq('the chip shows the window: Homework Helper', chipOf('Homework Helper')?.textContent, '$3/3h');
        ok('gold from the window\'s top band', chipOf('Homework Helper').classList.contains('v2cost-hi') && !chipOf('Meal Planner').classList.contains('v2cost-hi'));
        eq('cents under a dollar', chipOf('Grocery Runner')?.textContent, '$0.35/3h');
        ok('under the window\'s smallest chip: none', !chipOf('Garden Notes'));
        const heads = [...document.querySelectorAll('#v2groups .v2ghead h3')].map((h) => h.textContent);
        ok('bands for 3 hours: ' + heads.join(' | '), heads.includes('>$2/3h') && heads.includes('$1–2/3h') && heads.includes('$0.20–1/3h') && heads.includes('No usage'));
        ok('the tooltip says the window: ' + tipText('Meal Planner'), tipText('Meal Planner').includes('≈ $1.20/3h at API prices (≈ $288/mo at this pace)'));
        ok('and the tile out loud', tile('Homework Helper').getAttribute('aria-label').includes('about $2.50 in the last 3 hours at API prices'));
        v2SetView('group'); await sleep(30);
        eq('the chips follow it in every view', chipOf('Homework Helper')?.textContent, '$3/3h');
        ok('no pills outside the Cost view', !document.querySelector('.v2costbar'));
        let kept = null; try { kept = localStorage.getItem('hb-cost-period'); } catch {}
        eq('remembered in this browser', kept, '3h');
      } finally { delete window.__override['/v1/costs']; v2SetCostPeriod('1w'); await costCleanup(); }
    },
    // A pill pressed while the last window's figures are still on their way:
    // its own figures are read once that answer is back (#93).
    costPeriodWhileLoading: async () => {
      const realFetch = window.__reply;
      try {
        await costFixture();
        v2SetView('cost'); await sleep(30);
        let release; const gate = window.__heldReply((r) => { release = r; });
        const answer = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
        window.__intercept('GET /v1/costs', async (input, init) => {
          const url = String(typeof input === 'string' ? input : input.url);
          if (url.includes('/v1/costs?period=1w')) { await gate; return answer({ ...COSTS, period: '1w' }); }
          if (url.includes('/v1/costs?period=3h')) { return answer({ days: 0.125, period: '3h', hours: 3, bands: [0.2, 1, 2], chipMin: 0.02, suffix: '/3h', agents: { a1: { cost: 2.5, weekly: 140, monthly: 600, tier: 4, priced: true } } }); }
          return realFetch(input, init);
        });
        const first = v2LoadCosts(true); // a week's figures, slow to come
        await sleep(20);
        const mark = window.__calls.length;
        byText('.v2costbar button', '3 hr').click();
        release();
        await first;
        await until(() => v2Costs?.period === '3h');
        eq('one read for 3 hours', window.__calls.slice(mark).filter((x) => x.url.includes('/v1/costs?period=3h')).length, 1);
        await sleep(30);
        eq('the chip shows 3 hours', chipOf('Homework Helper')?.textContent, '$3/3h');
      } finally { window.__reply = realFetch; v2SetCostPeriod('1w'); await costCleanup(); }
    },
    costBadgesOff: async () => {
      try {
        await costFixture();
        v2SetView('cost');
        await costFixture({ off: true, days: 7, agents: {} });
        await until(() => !document.querySelector('#v2groups .v2cost'));
        ok('no Cost view', !byText('.v2views button', 'Cost'));
        ok('off the Cost view', v2View === 'group');
        ok('no cost line in the tooltip', !tipText('Meal Planner').includes('API prices'));
      } finally { await costCleanup(); }
    },
    modelPrices: async () => {
      try {
        window.__override['/v1/model-prices'] = { checked: '2026-10-03', source: 'https://platform.claude.com/docs/en/about-claude/pricing', cacheWrite: 1.25, cacheWrite1h: 2, cacheReadDefault: 0.1,
          models: [
            { id: 'claude-opus-5-5', label: 'Opus 5.5', input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8, cacheReadShare: 0.05 },
            { id: 'claude-opus-4-8', label: 'Opus 4.8', input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10, cacheReadShare: 0.1 },
            { id: 'claude-haiku-5-5', label: 'Haiku 5.5', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, cacheWrite1h: 0.2, cacheReadShare: 0.1,
              long: { over: 100000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625, cacheWrite1h: 1 } },
            { id: 'claude-haiku-4-5', label: 'Haiku 4.5', input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2, cacheReadShare: 0.1 },
            { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6, cacheReadShare: 0.1, legacy: true } ],
          local: ['qwen3:8b'], unpriced: ['gemini-9-pro'] };
        openModelPrices();
        await until(() => aiDlg.open && document.getElementById('pricesDrawer').open);
        const box = await until(() => document.querySelector('#modelPrices .mp-tbl') && document.getElementById('modelPrices'));
        const row = [...box.querySelectorAll('tbody tr')].find((r) => r.textContent.includes('Opus 4.8'));
        eq('a row per model: input, output, cache read, cache write', [...row.querySelectorAll('td')].slice(1).map((td) => td.textContent), ['$5', '$25', '$0.50', '$6.25']);
        ok('an older model is dimmed', [...box.querySelectorAll('tbody tr.mp-old')].some((r) => r.textContent.includes('Sonnet 4.6')));
        const text = box.textContent.replace(/\s+/g, ' ');
        ok('the multipliers: ' + text.slice(0, 200), text.includes('Cache read = 0.1× the input price (0.05× on Opus 5.5)') && text.includes('cache write = 1.25× input'));
        // A write to the one-hour cache, at its own rate where the transcripts say which (HB-1978).
        ok('the one-hour cache\'s rate: ' + text.slice(text.indexOf('cache write ='), text.indexOf('cache write =') + 220),
          text.includes("cache write = 1.25× input to the 5-minute cache and 2× to the one-hour cache (each write at its cache's rate where the agent's transcripts say which; else the 5-minute rate)."));
        ok('the date it was checked', /Checked against Anthropic's pricing page on .*2026/.test(text));
        eq('the link', box.querySelector('a[href^="https://platform.claude.com"]')?.getAttribute('href'), 'https://platform.claude.com/docs/en/about-claude/pricing');
        ok('what caching does', text.includes('Every message re-sends the whole conversation') && text.includes('1.25×'));
        // How long the cache holds, and the price of writing it again, by the cache an agent uses (HB-1978 review).
        ok('the cache holds about 5 minutes, or an hour on the one-hour cache', text.includes('While the cache still holds it — about 5 minutes after the last message, or about an hour for an agent set to use the one-hour cache —'));
        ok('written again at either rate', text.includes('written to the cache again, at 1.25× the input price (2× to the one-hour cache).'));
        ok('which cache pays when', text.includes('The one-hour cache costs more for each write and needs fewer of them: an agent that is messaged every 10 to 50 minutes is read back from it where the 5-minute cache would be written again.'));
        ok('the worked example', text.includes('300,000-token conversation') && text.includes('$0.15') && text.includes('$1.88') && text.includes('$0.03'));
        ok('its rewrite on the one-hour cache: ' + text.slice(text.indexOf('written again after a pause'), text.indexOf('written again after a pause') + 120),
          text.includes('written again after a pause, about $1.88 to the 5-minute cache, or $3.00 to the one-hour cache; an answer of 1,000 tokens about $0.03.'));
        ok('local models are free', text.includes('qwen3:8b') && text.includes('$0'));
        ok('no price known, named', text.includes('No price known: gemini-9-pro'));
        // Haiku 5.5's long-prompt rate, the whole call (HB-1922): its row has the base rate, the note the other.
        eq('Haiku 5.5 at its base rate', [...[...box.querySelectorAll('tbody tr')].find((r) => r.textContent.includes('Haiku 5.5')).querySelectorAll('td')].slice(1).map((td) => td.textContent), ['$0.10', '$0.50', '$0.01', '$0.125']);
        ok('its long-prompt rate: ' + text.slice(text.indexOf('Haiku 5.5:'), text.indexOf('Haiku 5.5:') + 260), text.includes('Haiku 5.5: a call whose prompt is over 100,000 tokens, cached input included, costs $0.50 input, $2.50 output, $0.05 cache read and $0.625 cache write (the 5-minute cache\'s; $1 to the one-hour cache), for the whole call'));
        ok('only the model that has one', (text.match(/a call whose prompt is over/g) || []).length === 1);
        aiDlg.close();
        // An API agent's Usage line after the list is read: Haiku 5.5's rate with its long-prompt one, never the base alone (review of HB-1922).
        const saved = profiles, a = agents.find((x) => x.id === 'a1'), was = a.aiProfileId;
        try {
          profiles = [...profiles, { id: 'pk-small', name: 'Small key', vendor: 'anthropic', kind: 'api_key' }];
          a.aiProfileId = 'pk-small';
          eq('Haiku 5.5 on the Usage line', billingLine('a1', ['claude-haiku-5-5']), 'claude-haiku-5-5 at $0.1/$0.5 per 1M in/out, $0.5/$2.5 for a call over 100,000 prompt tokens');
          eq('a model with none, as before', billingLine('a1', ['claude-opus-4-8']), 'claude-opus-4-8 at $5/$25 per 1M in/out');
        } finally { profiles = saved; a.aiProfileId = was; }
      } finally { if (aiDlg.open) aiDlg.close(); await costCleanup(); }
    },
  });
