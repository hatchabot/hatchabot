  // ---- View by → Activity: the Unread section and each agent's last line (2026-10-03) ----
  const recentFixture = async () => {
    const mins = (m) => new Date(Date.now() - m * 60000).toISOString();
    const list = await (await fetch('/v1/agents')).json();
    const patch = {
      a1: { unread: true, lastActiveAt: mins(2) },      // Homework Helper
      a4: { unread: true, lastActiveAt: mins(30) },     // Meal Planner
      a8: { lastActiveAt: mins(5) },                    // Budget Tracker
      a9: { lastActiveAt: mins(180) },                  // Stock Watcher
      a13: { lastActiveAt: mins(60 * 26), pendingAction: { type: 'bot_token' } }, // Car Upkeep
    };
    window.__override['/v1/agents'] = list.map((a) => patch[a.id] ? { ...a, ...patch[a.id] } : a);
    window.__override['/v1/recent'] = { cap: 8, total: 4, items: [
      { id: 'a1', name: 'Homework Helper', at: mins(2), unread: true, said: 'You: thanks, that explains the fractions homework nicely' },
      { id: 'a4', name: 'Meal Planner', at: mins(30), unread: true, said: 'Robin: can we do tacos on Friday?' },
      { id: 'a8', name: 'Budget Tracker', at: mins(5), unread: false, said: '⏰ Daily brief ran' },
      { id: 'a9', name: 'Stock Watcher', at: mins(180), unread: false, said: '' },
      { id: 'a13', name: 'Car Upkeep', at: mins(60 * 26), unread: false, said: 'Oil change is due' },
    ] };
    await refresh(false);
    await v2LoadRecent(true); // the poll reads it at most every 30 s
  };
  const recentCleanup = async () => {
    delete window.__override['/v1/agents']; delete window.__override['/v1/recent']; window.__answer = {};
    v2SetView('group');
    await refresh(false);
  };
  // The last line lives in the tile's hover tooltip (2026-10-03), not under the tile.
  const tipOf = (name) => { const t = tile(name); if (!t) return null; v2ShowTip(t); const p = document.querySelector('#v2Tip .v2tipprev'); const txt = p ? p.textContent : null; document.getElementById('v2Tip').hidden = true; return txt; };
  const prevOf = (name) => { const t = tipOf(name); return t === null ? null : t.replace(/^[^·]*·\s*/, ''); };
  Object.assign(T, {
    activityRecentBeforeUnread: async () => {
      try {
        await recentFixture();
        v2SetView('activity');
        await until(() => v2Recent && v2Recent.size === 5);
        ok('asked for the whole week', calls('GET', /^\/v1\/recent$/).some((c) => c.url.includes('all=1')));
        const heads = [...document.querySelectorAll('#v2groups .v2ghead h3')].map((h) => h.textContent);
        eq('recently active agents come first', heads[0], 'Active in the last hour');
        eq('Unread follows recent activity', heads[1], 'Unread');
        const unread = [...document.querySelectorAll('#v2groups .v2group')].find(g => g.querySelector('h3')?.textContent === 'Unread');
        eq('newest reply first', [...unread.querySelectorAll('.v2agent .v2name')].map((n) => n.textContent), ['Homework Helper', 'Meal Planner']);
        for (const name of ['Homework Helper', 'Meal Planner']) eq(name + ' shown once', [...document.querySelectorAll('#v2groups .v2agent')].filter((t) => t.textContent.includes(name)).length, 1);
        ok('older activity follows Unread', heads.indexOf('Active today') > heads.indexOf('Unread'));
      } finally { await recentCleanup(); }
    },
    activityPreviews: async () => {
      try {
        await recentFixture();
        v2SetView('activity');
        await until(() => v2Recent && prevOf('Homework Helper'));
        eq('the viewer\'s own line', prevOf('Homework Helper'), 'You: thanks, that explains the fractions homework nicely');
        eq('a member\'s line', prevOf('Meal Planner'), 'Robin: can we do tacos on Friday?');
        eq('a task that ran', prevOf('Budget Tracker'), '⏰ Daily brief ran');
        eq('no line, no row', prevOf('Stock Watcher'), null);
        eq('Alerts is not repeated as the last line', prevOf('Car Upkeep'), null);
        ok('it is in the tooltip once, in the list', (() => { const t = tile('Car Upkeep'); v2ShowTip(t); const x = document.getElementById('v2Tip').textContent; document.getElementById('v2Tip').hidden = true; return x.split('waiting for a Telegram bot token').length - 1 === 1; })());
        ok('nothing under the tiles any more', !document.querySelector('#v2groups .v2prev'));
        ok('the tooltip says how long ago: ' + tipOf('Homework Helper'), / ago · You: thanks|just now · You: thanks/.test(tipOf('Homework Helper')));
        ok('the tile reads the line out', tile('Homework Helper').getAttribute('aria-label').includes('You: thanks'));
        tile('Homework Helper').click();
        await until(() => v2AgentDlg.open || document.getElementById('consoleDlg').open);
        ok('a click opens it as it always did', true);
      } finally {
        if (document.getElementById('consoleDlg').open) closeConsole();
        try { v2Close(); } catch {}
        await recentCleanup();
      }
    },
    previewsInEveryView: async () => {
      try {
        await recentFixture();
        for (const v of ['group', 'attention', 'model', 'activity']) {
          v2SetView(v); await sleep(50);
          eq(v + ': the last line is in the tooltip', prevOf('Meal Planner'), 'Robin: can we do tacos on Friday?');
          { const t = tile('Meal Planner'); v2ShowTip(t); const tip = document.getElementById('v2Tip').textContent; document.getElementById('v2Tip').hidden = true;
            ok(v + ': no "No Telegram" line in a tooltip', !tip.includes('No Telegram')); }
          ok(v + ': nothing under the tiles', !document.querySelector('#v2groups .v2prev'));
          ok(v + ': no Hide previews button', !byText('#v2groups button', 'Hide previews'));
          eq(v + ': Unread is a section only in Activity', [...document.querySelectorAll('#v2groups .v2ghead h3')].some((h) => h.textContent === 'Unread'), v === 'activity');
        }
        // Read with the list poll, but at most every 30 s.
        const before = calls('GET', /^\/v1\/recent$/).length;
        v2SetView('group'); await refresh(false); await refresh(false);
        eq('not re-read on every poll', calls('GET', /^\/v1\/recent$/).length, before);
      } finally { await recentCleanup(); }
    },
    activityRecentFails: async () => {
      try {
        await recentFixture();
        delete window.__override['/v1/recent'];
        window.__answer = { 'GET /v1/recent': Array.from({ length: 6 }, () => ({ status: 500, body: { error: 'Something failed.' } })) };
        v2Recent = new Map();
        v2SetView('activity');
        await v2LoadRecent(true);
        await until(() => v2Recent === null);
        ok('no preview in the tooltip', tipOf('Homework Helper') === null);
        eq('every tile still there', document.querySelectorAll('#v2groups .v2agent').length, 14);
        eq('recent activity still comes first without previews', document.querySelector('#v2groups .v2ghead h3').textContent, 'Active in the last hour');
        eq('Unread still follows recent activity', document.querySelectorAll('#v2groups .v2ghead h3')[1].textContent, 'Unread');
      } finally { await recentCleanup(); }
    },
  });
