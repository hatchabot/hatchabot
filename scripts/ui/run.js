  (async () => {
    // The results so far go on the page after every scenario, with the one running: a page
    // that runs out of virtual time (Chrome's dump comes with no answer) still says where.
    const report = () => document.documentElement.setAttribute('data-ui-results', JSON.stringify(results));
    for (const [name, run] of Object.entries(innerWidth <= 500 ? P : innerHeight < 500 ? L : T)) {
      document.documentElement.setAttribute('data-ui-running', name);
      // The virtual seconds each took, so a run near its budget says where the time went (HB-0484).
      const t0 = performance.now(), secs = () => Math.round((performance.now() - t0) / 1000);
      try { await run(); results.push({ name, ok: true, secs: secs() }); }
      // A check that finds many things (the phone sweep) says them all in err.detail.
      catch (err) { results.push(Object.assign({ name, ok: false, secs: secs(), error: String(err && err.message || err).slice(0, 300) }, err && err.detail ? { detail: String(err.detail).slice(0, 20000) } : {})); }
      // Settled before the next one starts: the close events its dialogs are owed (window.__settleDialogs,
      // HB-1280), and a few turns for what their handlers start.
      window.__settleDialogs();
      for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
      report();
    }
    document.documentElement.removeAttribute('data-ui-running');
    document.documentElement.setAttribute('data-ui-done', String(Math.round(performance.now() / 1000)));
    document.title = 'UI-DONE';
  })();
