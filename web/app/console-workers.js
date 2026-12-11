/* offers: consoleWorkerProblem */

// Unregistering a worker leaves its existing clients controlled until they
// navigate away. Even a second launch from this page must wait for a new page.
let consoleNeedsFreshPage = false;
async function consoleWorkerProblem(id) {
  try {
    if (!/^https?:$/.test(location.protocol) || !navigator.serviceWorker) return;
    const workers = navigator.serviceWorker;
    const root = location.origin + '/v1/agents/' + encodeURIComponent(id) + '/console-ui/';
    const legacy = worker => {
      if (!worker) return false;
      const url = new URL(worker.scriptURL);
      return url.origin === location.origin && /^\/v1\/agents\/[^/]+\/ui(?:\/|$)/.test(decodeURI(url.pathname));
    };
    const registrations = await workers.getRegistrations();
    if (legacy(workers.controller)) consoleNeedsFreshPage = true;
    const overlaps = registrations.filter(r =>
      (root.startsWith(r.scope) || r.scope.startsWith(root) || location.href.startsWith(r.scope)) &&
      [r.active, r.waiting, r.installing].some(legacy));
    if (overlaps.length) {
      consoleNeedsFreshPage = true;
      await Promise.all(overlaps.map(r => r.unregister()));
    }
    if (consoleNeedsFreshPage) return 'Close all Hatchabot tabs and app windows, then reopen Hatchabot to start the console.';
  } catch {
    return 'The browser could not check its console service workers. Check the registrations in the browser’s developer tools, then reopen Hatchabot.';
  }
}
