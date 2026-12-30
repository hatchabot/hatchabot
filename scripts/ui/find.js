  // ---- Find a conversation (web/app/find.js): which agent was it? ----
  const findAnswer = () => {
    const mins = (m) => new Date(Date.now() - m * 60000).toISOString();
    return { searched: 13, missed: [{ id: 'a9', name: 'Stock Watcher', why: 'its machine is not answering' }], agents: [
      { id: 'a4', name: 'Meal Planner', icon: '🍲', messages: 3, at: mins(30), matched: ['lake house'], lines: [
        { by: 'you', at: mins(30), text: 'What can we cook at the lake <b>house</b>?', marks: [[24, 28], [32, 37]] },
        { by: 'person', name: 'Robin', at: mins(40), text: 'The lake house has an oven.', marks: [[4, 8], [9, 14]] },
      ] },
      { id: 'a1', name: 'Homework Helper', state: 'asleep', messages: 1, at: mins(3000), matched: ['lake house'], lines: [
        { by: 'agent', at: mins(3000), text: 'Draw a house by a lake.', marks: [[7, 12], [18, 22]] },
      ] },
    ] };
  };
  const findPath = '/v1/conversations/search';
  const findAsks = () => window.__calls.filter((c) => c.path === findPath).map((c) => c.url);
  const findCleanup = () => { delete window.__override[findPath]; window.__answer = {}; findClear(); if ($('findDlg').open) $('findDlg').close(); };
  Object.assign(T, {
    findAConversation: async () => {
      const opened = [], real = v2Open;
      try {
        window.__override[findPath] = findAnswer();
        document.getElementById('v2FindBtn').click();
        ok('the window opens, ready to type', $('findDlg').open && document.activeElement === $('findInput'));
        $('findInput').value = ' lake house ';
        $('findInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await until(() => $('findList').children.length === 2);
        const rows = [...$('findList').children];
        eq('likeliest first, as answered', rows.map((r) => r.querySelector('b').textContent), ['Meal Planner', 'Homework Helper']);
        eq('the matches are marked', [...rows[0].querySelectorAll('.findline')].map((l) => [...l.querySelectorAll('mark')].map((m) => m.textContent)), [['lake', 'house'], ['lake', 'house']]);
        ok('what was said is text, never markup', rows[0].querySelector('.findline').textContent.includes('at the lake <b>house</b>?'));
        ok('who said it: ' + rows[0].textContent, rows[0].textContent.includes('You:') && rows[0].textContent.includes('Robin:') && rows[1].textContent.includes('Homework Helper:'));
        ok('asleep is said', rows[1].querySelector('.findhead').textContent.includes('asleep · 1 message ·'));
        eq('how far it looked, and what was missed', $('findStatus').textContent, 'Found in 2 of 13 agents. Not all could be searched: Stock Watcher (its machine is not answering).');
        v2Open = (id) => { opened.push(id); };
        rows[0].click();
        eq('a result opens its agent', opened, ['a4']);
        ok('and closes the window', !$('findDlg').open);
        openFind();
        eq('opened again: the last search is still there', [$('findInput').value, $('findList').children.length], [' lake house ', 2]);
        window.__override[findPath] = { agents: [], searched: 1, missed: [] };
        await runFind();
        eq('nothing found', [$('findList').children.length, $('findStatus').textContent], [0, 'Nothing found in 1 agent. Try another word for it, or fewer words.']);
        window.__answer = { ['GET ' + findPath]: [{ status: 400, body: { error: 'Type at least two letters.' } }] };
        await runFind();
        eq('a refusal is said', $('findStatus').textContent, 'Type at least two letters.');
      } finally { v2Open = real; findCleanup(); }
    },
    findStopsWithItsWindow: async () => {
      const signals = [];
      try {
        window.__intercept('GET ' + findPath, (_, o) => new Promise((_yes, no) => {
          signals.push(o.signal); o.signal.addEventListener('abort', () => no(o.signal.reason));
        }));
        openFind('lake');
        ok('it says it is looking', $('findStatus').textContent.startsWith('Looking through what was said'));
        openFind('house');
        await until(() => signals.length === 2);
        ok('another search stops the one before', signals[0].aborted && !signals[1].aborted);
        $('findDlg').close();
        await until(() => signals[1].aborted);
        await sleep(20);
        eq('closing it stops the search, with nothing left of it', $('findStatus').textContent, '');
      } finally { findCleanup(); }
    },
    findFromTheSwitcher: async () => {
      const input = $('cswInput'), was = input.value;
      try {
        input.value = 'lake';
        $('cswFind').click();
        await until(() => findAsks().some((u) => u.endsWith('?q=lake')));
        ok('the switcher hands its words over', $('findDlg').open && $('findInput').value === 'lake' && $('consoleSwitcher').hidden);
      } finally { input.value = was; findCleanup(); }
    },
  });
  Object.assign(P, {
    phoneFindAConversation: async () => {
      const still = document.createElement('style');
      still.textContent = '*, *::before, *::after { animation:none !important; transition:none !important }';
      document.head.appendChild(still);
      try {
        const a = findAnswer();
        a.agents[0].lines[0] = { by: 'you', at: a.agents[0].at, text: 'https://example.test/' + 'x'.repeat(160), marks: [[0, 5]] };
        window.__override[findPath] = a;
        const button = document.getElementById('v2FindBtn'), b = button.getBoundingClientRect();
        ok('the button is on the screen: ' + JSON.stringify(b), b.width > 30 && b.left >= 0 && b.right <= innerWidth);
        button.click();
        $('findInput').value = 'lake';
        await runFind();
        const d = $('findDlg').getBoundingClientRect();
        ok('the window fits: ' + JSON.stringify(d), d.left >= 0 && d.right <= innerWidth && d.bottom <= innerHeight);
        const wide = [...$('findDlg').querySelectorAll('*')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.right > d.right + 0.5 || r.left < d.left - 0.5); });
        ok('nothing runs past its edge: ' + wide.map((e) => e.id || e.className || e.tagName).join(', '), !wide.length);
        ok('no sideways scroll in the list', $('findList').scrollWidth <= $('findList').clientWidth);
      } finally { still.remove(); findCleanup(); }
    },
  });
