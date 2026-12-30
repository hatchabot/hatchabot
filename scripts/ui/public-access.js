  // The public address (made-up data): the setup guide moving tailscale serve, and what a failed turn-on left.
  Object.assign(T, {
    // HB-1239: an install whose tailscale serve still lands on the app's own port is told so in the setup guide,
    // why it matters and the command, with a button that moves it (no question: nothing new is reachable); then done.
    setupGuideMovesServe: async () => {
      const DNS = 'box.example-tailnet.ts.net';
      const seen = { installed: true, up: true, dns: DNS, serving: true, reachable: true, url: 'https://' + DNS };
      window.__override['/v1/tailscale'] = { ...seen, oldPort: true, port: 8080, proxyPort: 8094, serveCommand: 'tailscale serve --bg http://127.0.0.1:8094' };
      window.__answer = { 'POST /v1/tailscale/serve': [{ body: { ...seen, turnedOn: true, moved: [DNS + ':443'] } }] };
      const setup = () => document.getElementById('setup').textContent.replace(/\s+/g, ' ');
      try {
        tailnet = null;
        openSetupGuide();
        await until(() => setup().includes('Point Tailscale serve at its own port'));
        ok('says why: ' + setup().slice(0, 600), setup().includes('Tailscale serves this machine at https://' + DNS + ", but to port 8080, not to port 8094, the one for it. Until it is moved, every device on your tailnet shares one sign-in limit: one person's wrong passwords lock the others out."));
        ok('and the command', setup().includes('Or run it yourself: tailscale serve --bg http://127.0.0.1:8094'));
        // On a Mac moving it does not yet give each device its own sign-in limit: the guide does not promise it (the review of HB-1239).
        const seenHere = tailnet;
        tailnet = { ...seenHere, mac: true }; setupRedraw();
        await until(() => setup().includes('On a Mac'));
        ok('on a Mac, what is true there: ' + setup().slice(0, 600), setup().includes('Tailscale serves this machine at https://' + DNS + ', but to port 8080, not to port 8094, the one for it. On a Mac every device on your tailnet shares one sign-in limit at either port for now, unless Tailscale runs as your own user and your uid is in HATCHABOT_PROXY_TRUST_UIDS (docs/tailscale.md).'));
        ok('no promise there', !setup().includes('Until it is moved'));
        tailnet = seenHere; setupRedraw();
        await until(() => setup().includes('Until it is moved'));
        const btn = document.getElementById('tsServeBtn');
        eq('the button', btn.textContent, 'Move it to port 8094');
        const asked = window.__confirms.length, posted = calls('POST', /^\/v1\/tailscale\/serve$/).length;
        btn.click();
        await until(() => !setup().includes('Point Tailscale serve at its own port'));
        eq('no question asked', window.__confirms.length, asked);
        eq('moved once', calls('POST', /^\/v1\/tailscale\/serve$/).length, posted + 1);
        ok('done: reachable at its address: ' + setup().slice(0, 300), setup().includes('Reachable at ' + DNS));
        ok('said: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('Moved: your tailnet reaches Hatchabot on port 8094 now.'));
      } finally {
        delete window.__override['/v1/tailscale'];
        window.__answer = {};
        tailnet = null; setupOpen = false; renderSetup();
      }
    },
    // HB-1388: where sign-in links wait for a restart, "Use this address for links" says so; elsewhere it does not.
    useForLinksSaysWhenARestartFinishesIt: async () => {
      const url = 'https://box.example-tailnet.ts.net', was = appConfig, saw = tailnet;
      const toast = () => document.getElementById('toastBox').textContent;
      try {
        for (const restartNeeded of [false, true]) {
          appConfig = { ...was, appUrl: '' };
          tailnet = { installed: true, up: true, dns: 'box.example-tailnet.ts.net', serving: true, reachable: true, url, port: 8080, proxyPort: 8094 };
          setupOpen = true; renderSetup(); // the guide itself: the step is done, and its button is there
          ok('done: ' + document.getElementById('setup').textContent.slice(0, 200), document.getElementById('setup').textContent.includes('Reachable at box.example-tailnet.ts.net'));
          window.__answer = { 'POST /v1/tailscale/use-for-links': [{ body: { written: '/srv/fixture/settings', url, restartNeeded } }] };
          document.getElementById('toastBox').textContent = '';
          document.getElementById('tsRememberBtn').click();
          await until(() => toast().includes('Links now use box.example-tailnet.ts.net.'));
          eq('says a restart finishes it: ' + restartNeeded, toast().includes('Restart Hatchabot to finish: until then, sign-in links to any address it had before work too.'), restartNeeded);
        }
      } finally { window.__answer = {}; appConfig = was; tailnet = saw; setupOpen = false; renderSetup(); }
    },
    // HB-1239, the owner's call (2026-11-24): serve is never moved or turned on onto a listener that did not open.
    // The guide says so, with why and what to do, and offers neither the button nor the command; a refusal for
    // that reason (the listener closed since the guide looked) offers no command either.
    setupGuideServeWaitsForItsListener: async () => {
      const DNS = 'box.example-tailnet.ts.net';
      const why = 'The listener for tailscale serve could not open 127.0.0.1:8094: listen EADDRINUSE: address already in use 127.0.0.1:8094';
      const seen = { installed: true, up: true, dns: DNS, serving: true, reachable: true, url: 'https://' + DNS, oldPort: true, port: 8080, proxyPort: 8094, serveCommand: 'tailscale serve --bg http://127.0.0.1:8094' };
      const setup = () => document.getElementById('setup').textContent.replace(/\s+/g, ' ');
      try {
        // A reason with its own full stop gets one, not two.
        window.__override['/v1/tailscale'] = { ...seen, proxyListening: false, proxyError: "HATCHABOT_PROXY_PORT=8080 is the app's own port (PORT=8080): choose another port for it." };
        tailnet = null;
        openSetupGuide();
        await until(() => setup().includes('Not yet.'));
        ok('one full stop: ' + setup().slice(0, 400), setup().includes("is not open — HATCHABOT_PROXY_PORT=8080 is the app's own port (PORT=8080): choose another port for it. Until it opens,"));
        tailnet = null; setupOpen = false; renderSetup();
        window.__override['/v1/tailscale'] = { ...seen, proxyListening: false, proxyError: why };
        tailnet = null;
        openSetupGuide();
        await until(() => setup().includes('Not yet.'));
        ok('says why: ' + setup().slice(0, 700), setup().includes("Not yet. Hatchabot's listener for Tailscale serve, 127.0.0.1:8094, is not open — " + why + '. Until it opens, Hatchabot leaves Tailscale serve as it is, still on port 8080.'));
        ok('and what to do', setup().includes('If another program has port 8094, set HATCHABOT_PROXY_PORT to a free port in .env, then restart Hatchabot. hatchabot doctor checks it.'));
        ok('no button to move it, and no command', !document.getElementById('tsServeBtn') && !setup().includes('Or run it yourself'));
        // Open when the guide looked, closed by the time the button is pressed.
        window.__override['/v1/tailscale'] = { ...seen, proxyListening: true };
        const said = "Tailscale serve was left as it is: Hatchabot's listener for it, 127.0.0.1:8094, is not open. " + why;
        window.__answer = { 'POST /v1/tailscale/serve': [{ status: 409, body: { error: said, noListener: true } }] };
        tailnet = null; setupOpen = false; renderSetup();
        openSetupGuide();
        await until(() => document.getElementById('tsServeBtn'));
        document.getElementById('tsServeBtn').click();
        await until(() => document.getElementById('tsServeErr').textContent.includes('could not move it'));
        const err = document.getElementById('tsServeErr').textContent.replace(/\s+/g, ' ');
        eq('the refusal, and no command offered', err, 'Hatchabot could not move it: ' + said);
        eq('the guide now knows it is closed', tailnet.proxyListening, false);
      } finally {
        delete window.__override['/v1/tailscale'];
        window.__answer = {};
        tailnet = null; setupOpen = false; renderSetup();
      }
    },
    // HB-1239 (review L1): "Moved" only when something moved; a refusal shows its own command (each entry's, its
    // path kept), and an answer that still lands on the app's own port is said as that.
    setupGuideMoveSaysWhatWasLeft: async () => {
      const DNS = 'box.example-tailnet.ts.net';
      const seen = { installed: true, up: true, dns: DNS, serving: true, reachable: true, url: 'https://' + DNS, oldPort: true, port: 8080, proxyPort: 8094, serveCommand: 'tailscale serve --bg http://127.0.0.1:8094', proxyListening: true };
      const left = 'tailscale serve --bg --https=443 --set-path=/app http://127.0.0.1:8094';
      const press = async () => {
        tailnet = null; setupOpen = false; renderSetup();
        openSetupGuide();
        await until(() => document.getElementById('tsServeBtn'));
        document.getElementById('toastBox').textContent = '';
        document.getElementById('tsServeBtn').click();
        await until(() => document.getElementById('tsServeErr').textContent.includes('could not move it'));
        // A line break as the reader sees it: a space between the reason and the command.
        const el = document.getElementById('tsServeErr').cloneNode(true);
        el.querySelectorAll('br').forEach((b) => b.replaceWith(' '));
        return el.textContent.replace(/\s+/g, ' ');
      };
      try {
        window.__override['/v1/tailscale'] = seen;
        window.__answer = { 'POST /v1/tailscale/serve': [{ status: 409, body: { error: 'Access denied: serve config denied', command: left } }] };
        eq('the refusal, with its own command', await press(), 'Hatchabot could not move it: Access denied: serve config denied Run this in a terminal instead: ' + left);
        window.__answer = { 'POST /v1/tailscale/serve': [{ status: 409, body: { error: "Tailscale's serve configuration could not be read." } }] };
        eq('no command, no hint to run one', await press(), "Hatchabot could not move it: Tailscale's serve configuration could not be read.");
        window.__answer = { 'POST /v1/tailscale/serve': [{ body: { ...seen, turnedOn: true, moved: [] } }] };
        eq('answered, but nothing moved', await press(), 'Hatchabot could not move it: Tailscale still sends your tailnet to port 8080.');
        ok('and no "Moved": ' + document.getElementById('toastBox').textContent, !document.getElementById('toastBox').textContent.includes('Moved'));
      } finally {
        delete window.__override['/v1/tailscale'];
        window.__answer = {};
        tailnet = null; setupOpen = false; renderSetup();
      }
    },
    // HB-2057 (S109 review 1): with Hatchabot listening on a LAN address alone, serve's entry at 127.0.0.1:8080 is
    // another program's. The step says so and gives the command that serves Hatchabot on another HTTPS port; it never
    // says the tailnet shares one sign-in limit, and offers no button that would take that program's address.
    setupGuideLeavesAnotherProgramsServe: async () => {
      const DNS = 'box.example-tailnet.ts.net';
      const why = 'Tailscale serve sends ' + DNS + ":443 to 127.0.0.1:8080, but Hatchabot listens on 192.0.2.20:8080 only, so that is another program's, and Hatchabot leaves it as it is. To reach Hatchabot on your tailnet too, serve it on another HTTPS port.";
      const beside = 'tailscale serve --bg --https=8444 http://127.0.0.1:8094';
      window.__override['/v1/tailscale'] = { installed: true, up: true, dns: DNS, serving: false, others: [{ where: DNS + ':443', target: '127.0.0.1:8080' }],
        port: 8080, proxyPort: 8094, serveCommand: beside, othersWhy: why, proxyListening: true };
      const setup = () => document.getElementById('setup').textContent.replace(/\s+/g, ' ');
      try {
        tailnet = null;
        openSetupGuide();
        await until(() => setup().includes('Not on your tailnet yet.'));
        ok('says whose it is: ' + setup().slice(0, 700), setup().includes('Not on your tailnet yet. ' + why));
        ok('and the command beside it', setup().includes('Run: ' + beside));
        ok('no shared sign-in limit, no move', !setup().includes('shares one sign-in limit') && !setup().includes('Point Tailscale serve at its own port'));
        ok('no button that takes its address', !document.getElementById('tsServeBtn') && !setup().includes('Turn on HTTPS'));
        ok('not done', !setup().includes('Reachable at'));
      } finally {
        delete window.__override['/v1/tailscale'];
        tailnet = null; setupOpen = false; renderSetup();
      }
    },
    reachSwitchRetriesIncompleteOff: async () => {
      const off = { on: false, serving: false, listening: false, safeguards: [], failing: [] };
      const warning = 'Public cleanup is incomplete. Run hatchabot reach off.';
      window.__override['/v1/public-access'] = { ...off, on: true, serving: true, listening: true, url: 'https://box.example.com:8443' };
      window.__answer = { 'POST /v1/public-access/off': [
        { status: 409, body: { ...off, error: warning, warning } },
        { body: off },
      ] };
      try {
        await openAiDlg('access');
        await until(() => $('reachStatus').textContent.startsWith('On.') && !$('reachAddress').hidden);
        window.__override['/v1/public-access'] = off;
        const button = $('reachOffBtn');
        button.click();
        await until(() => $('reachStatus').textContent.includes('closed') && $('reachAddress').hidden && !button.disabled);
        await loadReach();
        eq('an inconclusive status keeps the Off warning', $('reachErr').textContent, warning);
        eq('the owner can retry cleanup', button.textContent, 'Retry cleanup');
        button.click();
        await until(() => $('reachStatus').textContent.startsWith('Off.') && $('reachAddress').hidden);
        eq('a successful retry clears the warning', $('reachErr').textContent, '');
      } finally {
        window.__answer = {};
        delete window.__override['/v1/public-access'];
        if (aiDlg.open) aiDlg.close();
      }
    },
    // HB-2109: another program at the public address's port. The page says it before On is pressed, while both are public, and when Off leaves it.
    publicAccessSharedPortIsSaid: async () => {
      const off = { on: false, serving: false, listening: false, safeguards: [], failing: [], invitedOnly: false };
      const on = { ...off, on: true, serving: true, listening: true, url: 'https://box.example.com:8443' };
      const missing = [{ what: 'Tailscale serves box.example.com:8443/photos → http://127.0.0.1:2342 for your tailnet only.', fix: 'Give the public address another port: set HATCHABOT_PUBLIC_FUNNEL_PORT=10000 in .env, then restart Hatchabot.' }];
      const beside = 'Tailscale Funnel publishes box.example.com:8443/photos → http://127.0.0.1:2342 at the same port as Hatchabot\'s public address, so that is on the internet too.';
      const still = 'Still on the internet at port 8443, where Hatchabot\'s public address was: box.example.com:8443/photos → http://127.0.0.1:2342.';
      try {
        window.__override['/v1/public-access'] = { ...off, tailscale: { ok: false, missing } };
        await openAiDlg('access');
        await until(() => $('reachChecks').textContent.includes('/photos'));
        ok('said before On is pressed: ' + $('reachChecks').textContent, $('reachChecks').textContent.includes(missing[0].what) && $('reachChecks').textContent.includes(missing[0].fix));
        window.__override['/v1/public-access'] = { ...on, recovered: { notice: beside } };
        await loadReach();
        eq('while both are public', $('reachErr').textContent, beside);
        window.__answer = { 'POST /v1/public-access/off': [{ body: { ...off, notice: still } }] };
        window.__override['/v1/public-access'] = off;
        $('reachOffBtn').click();
        await until(() => $('reachStatus').textContent.startsWith('Off.') && $('reachErr').textContent);
        eq('and what Off left', $('reachErr').textContent, still);
        // With a cleanup left to finish, both are said, each once.
        const warning = 'Public cleanup is incomplete. Run hatchabot reach off.';
        window.__override['/v1/public-access'] = { ...on, recovered: { notice: beside } };
        await loadReach();
        window.__answer = { 'POST /v1/public-access/off': [{ status: 409, body: { ...off, error: warning, warning, notice: still } }] };
        window.__override['/v1/public-access'] = { ...off, recovered: { warning, notice: still } };
        $('reachOffBtn').click();
        await until(() => $('reachErr').textContent.includes('Still on'));
        eq('with the warning first', $('reachErr').textContent, warning + ' ' + still);
      } finally {
        window.__answer = {};
        delete window.__override['/v1/public-access'];
        reachOffWarning = '';
        $('reachErr').textContent = '';
        if (aiDlg.open) aiDlg.close();
      }
    },
    publicAccessLeftoverIsSaid: async () => {
      // HB-0449: Tailscale kept its entry after a failed turn-on: the warning and the command are shown.
      const off = { on: false, serving: false, safeguards: [], failing: [], invitedOnly: false };
      window.__override['/v1/public-access'] = off;
      const warning = "Tailscale's Funnel entry could not be removed (made up). Hatchabot is not serving it. Run: tailscale funnel --https=443 off";
      try {
        window.__answer = { 'POST /v1/public-access/on': [{ status: 409, body: { error: 'Turned back off: a made-up safeguard.', warning, command: 'tailscale funnel --https=443 off' } }] };
        await reachTurnOn(document.createElement('button'));
        const err = $('reachErr').textContent;
        ok('the reason stays: ' + err, err.includes('Turned back off'));
        ok('with the warning and the command', err.includes('could not be removed') && err.includes('tailscale funnel --https=443 off'));
        // Found on looking: the status carries it.
        reachRender({ ...off, recovered: { funnelError: 'made up', command: 'tailscale funnel --https=443 off' } });
        const found = $('reachErr').textContent;
        ok('a leftover found on looking is said: ' + found, found.includes('could not be removed') && found.includes('Run: tailscale funnel --https=443 off'));
        const cleanup = 'Public cleanup is incomplete. Check the note permissions, then run hatchabot reach off.';
        reachRender({ ...off, on: true, listening: false, recovered: { warning: cleanup } });
        eq('the owner sees the cleanup advice', $('reachErr').textContent, cleanup);
        ok('the listener is closed', $('reachStatus').textContent.includes('closed'));
        reachRender({ ...off, recovered: { warning: cleanup } });
        ok('Off can finish cleanup', !$('reachOffBtn').hidden && $('reachOnBtn').disabled);
        const heldOffReason = 'Hatchabot stopped during Off. Choose Turn on public access to restore it.';
        reachRender({ ...off, heldOffReason, recovered: { warning: cleanup } });
        ok('a cleanup warning keeps the explanation and retry', $('reachStatus').textContent.includes(heldOffReason) && !$('reachOffBtn').hidden);
        reachRender({ ...off, heldOffReason });
        ok('Reach explains the held Off and how to restore access', $('reachStatus').textContent.includes(heldOffReason));
        ok('a recovered Off allows a confirmed On', !$('reachOnBtn').disabled && !$('reachOnBtn').hidden);
        reachRender(off);
        eq('and is gone when it is', $('reachErr').textContent, '');
      } finally { window.__answer = {}; delete window.__override['/v1/public-access']; $('reachErr').textContent = ''; }
    },
    publicAccessOtherProgramIsSaid: async () => {
      // HB-1862: another program listens at the public port and Funnel publishes it: left alone, and said with its command.
      const off = { on: false, serving: false, safeguards: [], failing: [], invitedOnly: false };
      const notice = "Another program on this machine listens on port 8092, Hatchabot's public port, and Tailscale Funnel publishes it: Hatchabot left that forward alone. If you did not publish it yourself, remove it with tailscale funnel --https=10000 --set-path=/ off.";
      window.__override['/v1/public-access'] = off;
      try {
        window.__answer = { 'POST /v1/public-access/on': [{ status: 409, body: { error: 'Open public listener (EADDRINUSE)', notice } }] };
        await reachTurnOn(document.createElement('button'));
        const err = $('reachErr').textContent;
        ok('a failed On says why: ' + err, err.includes('EADDRINUSE'));
        ok('and what it left alone, with the command', err.includes('left that forward alone') && err.includes('tailscale funnel --https=10000 --set-path=/ off'));
        reachRender({ ...off, recovered: { notice } });
        eq('found on looking, it is said', $('reachErr').textContent, notice);
        ok('it is not a failure: public access reads as off', $('reachStatus').textContent.includes('Off.') && !$('reachStatus').textContent.includes('incomplete'));
        const cleanup = 'Public cleanup is incomplete. Run hatchabot reach off.';
        reachRender({ ...off, recovered: { warning: cleanup, notice } });
        eq('a warning comes first', $('reachErr').textContent, cleanup);
        reachRender(off);
        eq('and it is gone when the forward is', $('reachErr').textContent, '');
      } finally { window.__answer = {}; delete window.__override['/v1/public-access']; $('reachErr').textContent = ''; }
    },
  });
