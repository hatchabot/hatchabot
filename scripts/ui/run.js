  (async () => {
    // The results so far go on the page after every scenario, with the one running: a page
    // that runs out of virtual time (Chrome's dump comes with no answer) still says where.
    const report = () => document.documentElement.setAttribute('data-ui-results', JSON.stringify(results));
    const reportMissing = result => {
      if (!window.__missing.size) return;
      result.ok = false;
      result.error ||= 'UI request fixture failed';
      result.detail = [result.detail, ...window.__missing].filter(Boolean).join('\n');
      window.__missing.clear();
    };
    if (window.__missing.size) {
      const load = { name: '(page load)' };
      reportMissing(load);
      results.push(load);
    }
    const nativeTimeout = window.setTimeout.bind(window), nativeClear = window.clearTimeout.bind(window);
    const nativeInterval = window.setInterval.bind(window), endInterval = window.clearInterval.bind(window);
    const page = scenarioPage();
    function scenarioWork() {
      const timers = new Map(), intervals = new Set(), callbacks = new Set(), frames = new Set();
      const frame = window.requestAnimationFrame, cancel = window.cancelAnimationFrame;
      const invoke = (callback, args) => {
        try {
          const work = callback(...args);
          if (work?.then) {
            callbacks.add(work);
            Promise.resolve(work).catch(err => window.__missing.add(String(err))).finally(() => callbacks.delete(work));
          }
        } catch (err) { window.__missing.add(String(err)); }
      };
      window.requestAnimationFrame = callback => {
        const id = frame.call(window, at => { frames.delete(id); invoke(callback, [at]); });
        frames.add(id);
        return id;
      };
      window.cancelAnimationFrame = id => { frames.delete(id); cancel.call(window, id); };
      window.setTimeout = (callback, ms, ...args) => {
        const id = nativeTimeout(() => { timers.delete(id); invoke(callback, args); }, ms);
        timers.set(id, performance.now() + (Number(ms) || 0));
        return id;
      };
      window.clearTimeout = id => { timers.delete(id); intervals.delete(id); nativeClear(id); };
      window.setInterval = (callback, ms, ...args) => {
        const id = nativeInterval(() => invoke(callback, args), ms);
        intervals.add(id);
        return id;
      };
      window.clearInterval = id => { intervals.delete(id); timers.delete(id); endInterval(id); };
      return async checkBeforeRestore => {
        const started = performance.now();
        let dismissed = false, restored = false;
        try {
          // Let imminent callbacks and in-flight replies finish under their own
          // fixtures. Cancel future polls, dialog deadlines and repeating timers.
          for (;;) {
            for (const id of intervals) endInterval(id);
            intervals.clear();
            window.__cancelReplies(); // Only explicit manual gates and held streams.
            if (!callbacks.size && !window.__pendingReplies.size) {
              for (const [id, due] of timers) if (due > started + 250) { nativeClear(id); timers.delete(id); }
            }
            await new Promise(resolve => nativeTimeout(resolve, 0));
            const imminent = [...timers.values()].some(due => due <= started + 250);
            if (!window.__pendingReplies.size && !intervals.size && !imminent) {
              // Dialogs must still be open when ordinary replies run their follow-up work.
              // An asynchronous timer callback may itself be waiting for a dialog answer.
              if (!dismissed || document.querySelector('dialog[open]')) {
                page.closeDialogs();
                dismissed = true;
              } else if (!timers.size && !callbacks.size) {
                if (restored) return;
                if (typeof checkBeforeRestore === 'function') {
                  try { await checkBeforeRestore(); } catch (err) { window.__missing.add(String(err)); }
                }
                page.restore();
                restored = true;
              }
            }
            if (performance.now() - started > 8000) throw new Error('Scenario work did not finish');
          }
        } finally {
          for (const id of frames) cancel.call(window, id);
          window.requestAnimationFrame = frame;
          window.cancelAnimationFrame = cancel;
          for (const id of timers.keys()) nativeClear(id);
          for (const id of intervals) endInterval(id);
          Object.assign(window, { setTimeout: nativeTimeout, clearTimeout: nativeClear, setInterval: nativeInterval, clearInterval: endInterval });
        }
      };
    }
    for (const [name, run] of Object.entries(innerWidth <= 500 ? P : innerHeight < 500 ? L : T)) {
      window.__scenario = name;
      window.__resetReplies();
      const finish = scenarioWork();
      document.documentElement.setAttribute('data-ui-running', name);
      console.info('data-ui-running=' + document.documentElement.getAttribute('data-ui-running'));
      // The virtual seconds each took, so a run near its budget says where the time went (HB-0484).
      const t0 = performance.now(), secs = () => Math.round((performance.now() - t0) / 1000);
      let checkBeforeRestore;
      try { page.prepare(name); checkBeforeRestore = await run(); results.push({ name, ok: true, secs: secs() }); }
      // A check that finds many things (the phone sweep) says them all in err.detail.
      catch (err) { results.push(Object.assign({ name, ok: false, secs: secs(), error: String(err && err.message || err).slice(0, 300) }, err && err.detail ? { detail: String(err.detail).slice(0, 20000) } : {})); }
      let drained = true;
      try { await finish(checkBeforeRestore); } catch (err) { drained = false; window.__missing.add(String(err)); }
      for (const key of window.__unusedExceptions(name)) window.__missing.add('Remove unused exception: ' + key);
      reportMissing(results.at(-1));
      window.__resetReplies();
      report();
      if (!drained) break;
    }
    document.documentElement.removeAttribute('data-ui-running');
    document.documentElement.setAttribute('data-ui-done', String(Math.round(performance.now() / 1000)));
    document.title = 'UI-DONE';
  })();
