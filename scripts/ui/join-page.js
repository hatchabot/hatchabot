  // The join page, the real web/join.html in a frame (made-up data): the ways in, a second factor, an invite
  // that could not be checked, a join to an agent that is not running.
  Object.assign(T, {
    joinPageSecondFactor: async () => {
      // HB-0400: the real web/join.html in a frame. A right password that the public address refuses
      // for want of a second factor must say so, not bring the same form back with no message.
      const NO_SIGN_IN = { status: 401, body: { error: 'Sign in to this Hatchabot first.', signIn: true } };
      const INVITE = { valid: true, webChat: true, agentName: 'Homework Helper', authMode: 'accounts', localAccounts: true };
      const open = async (answers, invite = {}) => {
        window.__answer = { 'GET /v1/invites/srcdoc': [{ body: { ...INVITE, ...invite } }], ...answers };
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:800px;background:#fff;z-index:99999';
        frame.srcdoc = window.__joinPage.replace('<head>', () => '<head><script>window.fetch = (...a) => parent.fetch(...a);<\/script>');
        document.body.appendChild(frame);
        await until(() => frame.contentDocument && frame.contentDocument.getElementById('joinBtn'));
        return frame;
      };
      const logins = () => calls('POST', /^\/v1\/login$/).length;
      let frame;
      try {
        // A factor they have but did not give here.
        frame = await open({
          'POST /v1/join': [
            { status: 401, body: { error: 'This address also asks for your second factor.', secondFactor: 'required' } },
            { status: 401, body: { error: 'This address also asks for your second factor.', secondFactor: 'required' } },
            { status: 201, body: { agentName: 'Homework Helper', agentId: 'a1', webChat: true } }],
          'POST /v1/login': [{ status: 401, body: { error: 'Invalid username or password.' } }, { body: { ok: true } }],
        });
        let d = frame.contentDocument;
        const form = () => d.getElementById('acct');
        const btn = () => d.getElementById('joinBtn');
        const note = () => d.getElementById('factorNote');
        const settled = () => !btn().disabled;
        ok('not signed in: the form shows at once', !form().hidden);
        eq('no session: the sign-in form', btn().textContent, 'Sign in and join');
        ok('with nothing to explain yet', note().hidden);
        // A wrong password says so and leaves the form.
        const before = logins();
        d.getElementById('user').value = 'sam'; d.getElementById('pass').value = 'made-up-passphrase';
        btn().click();
        await until(() => d.getElementById('err').textContent);
        eq('the wrong password is reported', d.getElementById('err').textContent, 'Invalid username or password.');
        ok('and the form stays', !form().hidden && note().hidden);
        // The right password: told what is missing, and not asked for the password again.
        await until(settled);
        btn().click();
        await until(() => !note().hidden);
        await until(settled);
        eq('it signed in once more', logins(), before + 2);
        ok('the message is shown: ' + note().textContent, note().textContent.includes('second factor'));
        ok('the form is gone', form().hidden);
        eq('the button joins', btn().textContent, 'Join');
        const link = note().querySelector('a');
        ok('it offers the app, in a tab of its own', link && link.getAttribute('href') === '/' && link.target === '_blank' && link.rel.includes('noopener'));
        // Pressed again without the factor: the message stays, and no password goes out.
        btn().click();
        await until(() => calls('POST', /^\/v1\/join$/).length >= 2 && settled());
        ok('still told', !note().hidden && form().hidden);
        eq('no second password', logins(), before + 2);
        // Back from the app with the factor given: in, by the same page.
        btn().click();
        await until(() => d.getElementById('card').textContent.includes('You\'re in'));
        frame.remove();

        // Signed in, no factor yet, and no way to add one here: said as the page opens, the words alone.
        frame = await open({ 'POST /v1/join': [NO_SIGN_IN] },
          { factor: { error: 'Ask whoever runs this Hatchabot for a reset link.', secondFactor: 'enrol-link' } });
        d = frame.contentDocument;
        ok('the words at once: ' + note().textContent, !note().hidden && note().textContent.includes('reset link'));
        ok('no link to the app', !note().querySelector('a'));
        ok('no form: they are signed in', form().hidden);
        eq('the button joins with their session', btn().textContent, 'Join');
        // The session then ended: back to the form, and the old message goes.
        btn().click();
        await until(() => !form().hidden);
        ok('the message goes with it', note().hidden);
        eq('the form asks again', btn().textContent, 'Sign in and join');
      } finally {
        if (frame) frame.remove();
        window.__answer = {};
      }
    },
    // 2026-11-10: on a Google install the page offered only Google, so someone with a password account
    // could not join, and someone signed in already had to sign in again. It also follows the app's theme.
    joinPageWaysIn: async () => {
      const open = async (invite, answers = {}) => {
        window.__answer = { 'GET /v1/invites/srcdoc': [{ body: { valid: true, webChat: true, agentName: 'Homework Helper', ...invite } }], ...answers };
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:800px;background:#fff;z-index:99999';
        frame.srcdoc = window.__joinPage.replace('<head>', () => '<head><script>window.fetch = (...a) => parent.fetch(...a);<\/script>');
        document.body.appendChild(frame);
        await until(() => frame.contentDocument && frame.contentDocument.querySelector('#card .agent'));
        return frame;
      };
      let frame;
      try {
        // Google with password accounts, nobody signed in: the form and Google both.
        frame = await open({ authMode: 'identity', localAccounts: true });
        let d = frame.contentDocument;
        eq('the theme is the app\'s', d.documentElement.dataset.theme, (() => { try { return localStorage.getItem('theme') || 'light'; } catch { return 'light'; } })());
        ok('the egg and the wordmark', !!d.querySelector('h1 img') && d.querySelector('h1').textContent.includes('Hatchabot'));
        ok('a password account can sign in', !d.getElementById('acct').hidden && d.getElementById('joinBtn').textContent === 'Sign in and join');
        ok('Google too', !!d.getElementById('gsi') && d.getElementById('card').textContent.includes('Or sign in with Google:'));
        frame.remove();

        // Google only, signed in already: join as them, no second sign-in.
        frame = await open({ authMode: 'identity', localAccounts: false, signedInAs: 'sam@example.com' },
          { 'POST /v1/join': [{ status: 201, body: { agentName: 'Homework Helper', agentId: 'a1', webChat: true } }] });
        d = frame.contentDocument;
        eq('join as who they are', d.getElementById('joinBtn').textContent, 'Join as sam@example.com');
        ok('no password form on a Google-only install', !d.getElementById('acct'));
        d.getElementById('name').value = 'Sam';
        d.getElementById('joinBtn').click();
        await until(() => d.getElementById('card').textContent.includes('You\'re in'));
        const posted = calls('POST', /^\/v1\/join$/).pop().body;
        eq('joined with the session, no Google token', [posted.name, 'idToken' in posted && posted.idToken !== undefined], ['Sam', false]);
        frame.remove();

        // Password accounts, signed in as someone else: they can switch to their own.
        frame = await open({ authMode: 'accounts', signedInAs: 'Robin' });
        d = frame.contentDocument;
        ok('joins as the signed-in person, form hidden', d.getElementById('joinBtn').textContent === 'Join as Robin' && d.getElementById('acct').hidden);
        d.getElementById('otherAcct').click();
        ok('not them: the form', !d.getElementById('acct').hidden && d.getElementById('joinBtn').textContent === 'Sign in and join' && d.getElementById('otherWrap').hidden);
        frame.remove();

        // Their own agent: said, no form.
        frame = await open({ authMode: 'identity', signedInAs: 'owner@example.com', own: true });
        d = frame.contentDocument;
        ok('your own agent', d.getElementById('card').textContent.includes('This is your own agent') && !d.getElementById('joinBtn'));
      } finally {
        if (frame) frame.remove();
        window.__answer = {};
      }
    },
    // HB-1149: a chat-app invite opened by someone signed in here offers "Join as <name>" beside "Join with <app>
    // only", and only "Join as" binds the seat to the account (never silently: a shared computer). Not their own
    // agent's; no password form (they sign in first); a missing second factor is said.
    joinPageChatAppAsAccount: async () => {
      const TG = [{ kind: 'telegram' }];
      const open = async (invite, answers = {}) => {
        window.__answer = { 'GET /v1/invites/srcdoc': [{ body: { valid: true, agentName: 'Homework Helper', channels: TG, authMode: 'accounts', localAccounts: true, ...invite } }], ...answers };
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:800px;background:#fff;z-index:99999';
        frame.srcdoc = window.__joinPage.replace('<head>', () => '<head><script>window.fetch = (...a) => parent.fetch(...a);<\/script>');
        document.body.appendChild(frame);
        await until(() => frame.contentDocument && frame.contentDocument.getElementById('joinBtn'));
        return frame;
      };
      const joined = () => ({ 'POST /v1/join': [{ status: 201, body: { agentName: 'Homework Helper', channel: 'telegram', botUsername: 'homework_helper_bot', channels: TG } }] });
      let frame;
      try {
        frame = await open({ signedInAs: 'Robin' }, joined());
        let d = frame.contentDocument;
        eq('both ways in', [d.getElementById('joinAsBtn')?.textContent, d.getElementById('joinBtn').textContent], ['Join as Robin', 'Join with Telegram only']);
        ok('the app only is the quieter one', d.getElementById('joinBtn').classList.contains('alt') && !d.getElementById('joinAsBtn').classList.contains('alt'));
        ok('says what each does: ' + d.getElementById('card').textContent.replace(/\s+/g, ' ').slice(0, 400),
          d.getElementById('card').textContent.includes('Join as Robin and the agent is also on your home screen here. Not you? Join with the app only.'));
        ok('no password form', !d.getElementById('acct') && !d.getElementById('pass'));
        d.getElementById('name').value = 'Robin';
        d.getElementById('joinBtn').click();
        await until(() => d.getElementById('card').textContent.includes("You're in"));
        let posted = calls('POST', /^\/v1\/join$/).pop().body;
        eq('the app only: the session is not asked for', [posted.name, posted.channel, 'asAccount' in posted], ['Robin', 'telegram', false]);
        frame.remove();

        frame = await open({ signedInAs: 'Robin' }, joined());
        d = frame.contentDocument;
        d.getElementById('joinAsBtn').click();
        await until(() => d.getElementById('card').textContent.includes("You're in"));
        posted = calls('POST', /^\/v1\/join$/).pop().body;
        eq('"Join as" says so, in so many words', [posted.asAccount, posted.channel], [true, 'telegram']);
        frame.remove();

        // The session ended before the press: said as the server words it, and both ways stay.
        frame = await open({ signedInAs: 'Robin' }, { 'POST /v1/join': [{ status: 401, body: { error: 'Sign in to this Hatchabot first.', signIn: true } }] });
        d = frame.contentDocument;
        d.getElementById('joinAsBtn').click();
        await until(() => d.getElementById('err').textContent);
        eq('refused: said', d.getElementById('err').textContent, 'Sign in to this Hatchabot first.');
        ok('and both can be pressed again', !d.getElementById('joinAsBtn').disabled && !d.getElementById('joinBtn').disabled);
        frame.remove();

        // Their own agent: no "Join as".
        frame = await open({ signedInAs: 'owner', own: true });
        d = frame.contentDocument;
        ok('not offered to its owner', !d.getElementById('joinAsBtn') && !d.getElementById('joinBtn').classList.contains('alt'));
        frame.remove();

        // On the agent already (HB-1149 review): no "Join as", which only said the invite was used; said instead.
        frame = await open({ signedInAs: 'Robin', alreadyMember: true });
        d = frame.contentDocument;
        ok('already on it: ' + d.getElementById('card').textContent.replace(/\s+/g, ' ').slice(0, 400), !d.getElementById('joinAsBtn')
          && d.getElementById('card').textContent.includes('You are already on Homework Helper as Robin: nothing to join. Not you? Join with the app only.'));
        frame.remove();

        // Not signed in, where password accounts are: told to sign in first; no form, no "Join as".
        frame = await open({});
        d = frame.contentDocument;
        ok('sign in first: ' + d.getElementById('card').textContent.replace(/\s+/g, ' ').slice(0, 400), !d.getElementById('joinAsBtn')
          && d.getElementById('card').textContent.includes('Have an account on this Hatchabot? Sign in to it first, then open this link again to join as yourself.'));
        frame.remove();
        // A one-password install has no accounts to join as: nothing said of them.
        frame = await open({ authMode: 'password', localAccounts: false });
        ok('nothing of accounts', !frame.contentDocument.getElementById('card').textContent.includes('Sign in to it first'));
        frame.remove();

        // Signed in at the public address, short of a second factor: the reason, and the app only.
        frame = await open({ factor: { error: 'This address also asks for your second factor, and you have not given it in this browser yet.', secondFactor: 'required' } });
        d = frame.contentDocument;
        ok('the factor said: ' + d.getElementById('factorNote').textContent, !d.getElementById('factorNote').hidden && d.getElementById('factorNote').textContent.includes('second factor'));
        ok('no "Join as", no sign-in hint', !d.getElementById('joinAsBtn') && !d.getElementById('card').textContent.includes('Sign in to it first'));
      } finally {
        if (frame) frame.remove();
        window.__answer = {};
      }
    },
    joinPageSaysWhenTheInviteCouldNotBeChecked: async () => {
      // HB-1034: no answer, or an error, says nothing of the invite: said so, with Try again, not "isn't valid".
      const open = async (answers) => {
        window.__answer = { 'GET /v1/invites/srcdoc': answers };
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:800px;background:#fff;z-index:99999';
        frame.srcdoc = window.__joinPage.replace('<head>', () => '<head><script>window.fetch = (...a) => parent.fetch(...a);<\/script>');
        document.body.appendChild(frame);
        await until(() => frame.contentDocument && frame.contentDocument.querySelector('#card .agent'));
        return frame;
      };
      let frame;
      try {
        frame = await open([{ reject: 'Failed to fetch' }, { body: { valid: true, agentName: 'Homework Helper', channels: [{ kind: 'telegram' }] } }]);
        let d = frame.contentDocument, card = () => d.getElementById('card').textContent;
        ok('no answer: said as that: ' + card().trim().slice(0, 200), card().includes('This invite could not be checked just now: Failed to fetch. The link may still be good, so try again in a moment.'));
        ok('not called invalid', !card().includes("isn't valid") && !card().includes('new one'));
        d.getElementById('retryBtn').click();
        await until(() => d.getElementById('joinBtn'));
        ok('Try again reads it again, and it is good', card().includes('Homework Helper'));
        frame.remove();
        frame = await open([{ status: 429, body: { valid: false, reason: 'Too many attempts — try again later.' } }]);
        d = frame.contentDocument;
        ok('too many tries: said, not invalid: ' + card().trim().slice(0, 200), card().includes('could not be checked just now: Too many attempts — try again later.') && !card().includes("isn't valid"));
        frame.remove();
        frame = await open([{ status: 502, body: {} }]);
        d = frame.contentDocument;
        ok('a server error: said: ' + card().trim().slice(0, 200), card().includes('could not be checked just now: The server answered 502.'));
        frame.remove();
        // An answer that it is not good: as before.
        frame = await open([{ body: { valid: false, reason: 'used' } }]);
        d = frame.contentDocument;
        ok('a used one is said so', card().includes('This invite was already used. Ask the person who sent it for a new one.') && !d.getElementById('retryBtn'));
        frame.remove();
        // HB-1439 review: one an older release made for a bare t.me link, with no name in it, leads nowhere: said so.
        frame = await open([{ body: { valid: false, reason: 'names-nobody' } }]);
        d = frame.contentDocument;
        ok('one that names nobody is said so: ' + card().trim().slice(0, 200), card().includes('This invite names nobody. Ask the person who sent it for a new one.') && !d.getElementById('joinBtn'));
        frame.remove();
        frame = await open([{ body: { valid: false, reason: 'unknown' } }]);
        d = frame.contentDocument;
        ok('an unknown one is not valid', card().includes("This invite link isn't valid."));
      } finally {
        if (frame) frame.remove();
        window.__answer = {};
      }
    },
    joinPageKeepsAJoinWhoseSessionFails: async () => {
      // HB-1148: the Google sign-in joined (the invite is spent), then starting the session here never reached the server:
      // the join is shown, with what to do, not the join form with the error.
      let frame;
      try {
        window.__answer = { 'GET /v1/invites/srcdoc': [{ body: { valid: true, webChat: true, agentName: 'Homework Helper', authMode: 'identity', localAccounts: false } }],
          'POST /v1/join': [{ status: 201, body: { agentName: 'Homework Helper', agentId: 'a1', webChat: true } }],
          'POST /v1/session': [{ reject: 'Failed to fetch' }] };
        frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:800px;background:#fff;z-index:99999';
        frame.srcdoc = window.__joinPage.replace('<head>', () => '<head><script>window.fetch = (...a) => parent.fetch(...a);<\/script>');
        document.body.appendChild(frame);
        await until(() => frame.contentDocument && frame.contentDocument.querySelector('#card .agent'));
        const d = frame.contentDocument;
        window.__calls.length = 0;
        await frame.contentWindow.joinWeb('made-up-id-token');
        const card = d.getElementById('card').textContent;
        ok('the join is shown: ' + card.trim().slice(0, 200), card.includes("You're in"));
        ok('with what to do', card.includes("You're a member, but this page could not reach Hatchabot to sign you in (Failed to fetch). Open Hatchabot and sign in with Google there."));
        ok('and the way to the app', !!d.querySelector('#card a.btn[href="/"]'));
        eq('joined once, the session asked once', [calls('POST', /^\/v1\/join$/).length, calls('POST', /^\/v1\/session$/).length], [1, 1]);
      } finally {
        if (frame) frame.remove();
        window.__answer = {};
      }
    },
    joinPageSaysNotRunning: async () => {
      // HB-0992: the real web/join.html in a frame. A join to an agent that is not running is kept: the page says so,
      // on each app, and still offers the way in; a join to a running one says nothing of it.
      const WAIT = "It's not running right now; your first message will be let in as soon as it is.";
      const TG = { kind: 'telegram', deepLink: 'https://t.me/homework_helper_bot' };
      const DC = { kind: 'discord', deepLink: 'https://discord.com/users/000000000000000001', servers: ['Rivergate FC'] };
      const joinAs = async (way, answer, joinAnswer = { status: 201, body: { agentName: 'Homework Helper', channel: way.kind, deepLink: way.deepLink, channels: [way], ...answer } }) => {
        window.__answer = { 'GET /v1/invites/srcdoc': [{ body: { valid: true, agentName: 'Homework Helper', channels: [way] } }],
          'POST /v1/join': [joinAnswer] };
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:800px;background:#fff;z-index:99999';
        frame.srcdoc = window.__joinPage.replace('<head>', () => '<head><script>window.fetch = (...a) => parent.fetch(...a);<\/script>');
        document.body.appendChild(frame);
        await until(() => frame.contentDocument && frame.contentDocument.getElementById('joinBtn'));
        const d = frame.contentDocument;
        d.getElementById('joinBtn').click();
        await until(() => d.getElementById('card').textContent.includes("You're in") || d.getElementById('err')?.textContent);
        return frame;
      };
      let frame;
      try {
        frame = await joinAs(TG, { botUsername: 'homework_helper_bot', notRunning: true });
        let card = frame.contentDocument.getElementById('card');
        ok('Telegram: told it is not running: ' + card.textContent.trim().slice(0, 200), card.textContent.includes(WAIT));
        ok('and the bot is still offered', !!card.querySelector('a.btn[href="https://t.me/homework_helper_bot"]'));
        frame.remove();
        frame = await joinAs(DC, { notRunning: true });
        card = frame.contentDocument.getElementById('card');
        ok('Discord: told too', card.textContent.includes(WAIT) && !!card.querySelector('a.btn[href^="https://discord.com/"]'));
        frame.remove();
        frame = await joinAs(TG, { botUsername: 'homework_helper_bot' });
        ok('running: nothing said of it', !frame.contentDocument.getElementById('card').textContent.includes('not running'));
        frame.remove();
        // Stopped by its owner, and the invite names nobody: refused, said as the server words it, and Join still there for once it runs.
        const REFUSED = "Homework Helper isn't running right now. Ask its owner to start it, then open this invite again: it is still good.";
        frame = await joinAs(TG, {}, { status: 409, body: { error: REFUSED } });
        const fd = frame.contentDocument;
        eq('refused: said', fd.getElementById('err').textContent, REFUSED);
        ok('and Join can be pressed again', !!fd.getElementById('joinBtn') && !fd.getElementById('joinBtn').disabled);
      } finally {
        if (frame) frame.remove();
        window.__answer = {};
      }
    },
    joinPageSaysWhenTheAppGaveNoLink: async () => {
      // HB-1218: a Discord or Slack join whose app gave no link: said as that, with where to look, not "isn't running".
      const join = async (way) => {
        window.__answer = { 'GET /v1/invites/srcdoc': [{ body: { valid: true, agentName: 'Homework Helper', channels: [way] } }],
          'POST /v1/join': [{ status: 201, body: { agentName: 'Homework Helper', channel: way.kind, channels: [way] } }] };
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;left:0;top:0;width:500px;height:800px;background:#fff;z-index:99999';
        frame.srcdoc = window.__joinPage.replace('<head>', () => '<head><script>window.fetch = (...a) => parent.fetch(...a);<\/script>');
        document.body.appendChild(frame);
        await until(() => frame.contentDocument && frame.contentDocument.getElementById('joinBtn'));
        frame.contentDocument.getElementById('joinBtn').click();
        await until(() => frame.contentDocument.getElementById('card').textContent.includes("You're in"));
        return frame;
      };
      let frame;
      try {
        frame = await join({ kind: 'discord', servers: ['Rivergate FC'] });
        let card = frame.contentDocument.getElementById('card').textContent.replace(/\s+/g, ' ');
        ok('Discord: no link, said so: ' + card.slice(0, 400), card.includes('Discord gave no link to it, so there is no button here. Look for Homework Helper in the member list of Rivergate FC and send it a direct message.'));
        ok('not "isn\'t running"', !card.includes("isn't running") && !frame.contentDocument.querySelector('#card a.btn'));
        frame.remove();
        frame = await join({ kind: 'slack', team: 'Rivergate FC' });
        card = frame.contentDocument.getElementById('card').textContent.replace(/\s+/g, ' ');
        ok('Slack: where to look: ' + card.slice(0, 400), card.includes('Look for Homework Helper under Apps in the Rivergate FC Slack workspace') && !card.includes("isn't running"));
      } finally {
        if (frame) frame.remove();
        window.__answer = {};
      }
    },
  });
