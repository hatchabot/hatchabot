  // Sign-in and accounts (made-up data): who is signed in, read again; a session that ends, and the one-time codes
  // and second-factor prompts that belong to it; another account's reload; the roster.
  Object.assign(T, {
    rosterPendingAndExpired: async () => {
      // HB-0422: a spent reset must not make a long-standing member look un-joined, and an expired invitation says so.
      const was = { authMode: appConfig.authMode };
      const soon = new Date(Date.now() + 15 * 60000).toISOString();
      const rows = () => [
        { id: 'la-1', username: 'hostperson', hostOwner: true, agents: 2, pending: false, invitationExpired: false },
        { id: 'la-2', username: 'sam', agents: 3, pending: false, invitationExpired: false },
        { id: 'la-3', username: 'alex', agents: 0, pending: true, invitationExpired: false, claimPath: '/?claim=madeup', claimExpires: soon },
        { id: 'la-4', username: 'robin', agents: 0, pending: false, invitationExpired: true },
        { id: 'la-5', username: 'kit', agents: 0, pending: true, invitationExpired: false },
      ];
      window.__override['/v1/local-accounts/me'] = { id: 'la-1', username: 'hostperson', hostOwner: true };
      window.__override['/v1/local-accounts'] = rows();
      const row = (u) => [...document.querySelectorAll('#acctList .pair')].find((el) => el.querySelector('b').textContent === u);
      const panels = ['acctSelf', 'acctAdmin'].map((id) => [id, document.getElementById(id).hidden]);
      try {
        appConfig.authMode = 'accounts';
        await loadAccounts();
        await until(() => row('robin'));
        const sam = row('sam');
        ok('a member keeps the agent count: ' + sam.textContent, sam.textContent.includes('3 agents') && !sam.textContent.includes('invitation'));
        ok('and the reset button', !!byText('#acctList .pair:nth-child(2) button', 'Send a reset link'));
        const alex = row('alex');
        ok('a live invitation is pending: ' + alex.textContent, alex.textContent.includes('invitation not accepted yet') && !alex.textContent.includes('reset link'));
        const robin = row('robin');
        ok('an expired one says so: ' + robin.textContent, robin.textContent.includes('invitation expired') && !robin.textContent.includes('not accepted yet'));
        ok('no dead link to copy', ![...robin.querySelectorAll('button')].some((b) => b.textContent.includes('Copy invitation')));
        ok('at the public address, the private-address note stays', row('kit').textContent.includes('at the private address'));
        // Copy on a live invitation: the toast gives the code's real end, not "48 hours".
        const copyBtn = [...alex.querySelectorAll('button')].find((b) => b.textContent.includes('Copy invitation'));
        ok('the live one can be copied', !!copyBtn);
        copyBtn.click();
        await until(() => [...document.querySelectorAll('.toast, #toastBox')].some((t) => /expires/.test(t.textContent) || t.textContent.includes('/?claim=madeup')));
        ok('and never claims 48 hours', ![...document.querySelectorAll('.toast, #toastBox')].some((t) => t.textContent.includes('48 hours')));
        // A new invitation, from the row itself. The clipboard never answers (a tab without focus, a question
        // the browser put to the person): the row does not wait for it (HB-1694).
        window.__answer = { 'POST /v1/local-accounts/la-4/reset-link': [{ body: { username: 'robin', claimPath: '/?claim=fresh', expiresAt: soon } }] };
        window.__override['/v1/local-accounts'] = rows().map((a) => (a.id === 'la-4' ? { ...a, pending: true, invitationExpired: false, claimPath: '/?claim=fresh', claimExpires: soon } : a));
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => new Promise(() => {}) } });
        [...robin.querySelectorAll('button')].find((b) => b.textContent.includes('Send a new invitation')).click();
        await until(() => document.getElementById('acctInviteOut').textContent.includes('/?claim=fresh'));
        await until(() => row('robin').textContent.includes('invitation not accepted yet'));
        ok('the row is pending again, with the clipboard still silent', [...row('robin').querySelectorAll('button')].some((b) => b.textContent.includes('Copy invitation')));
      } finally {
        delete navigator.clipboard; // the browser's own again
        Object.assign(appConfig, was);
        delete window.__override['/v1/local-accounts']; delete window.__override['/v1/local-accounts/me'];
        window.__answer = {};
        document.getElementById('acctInviteOut').style.display = 'none';
        for (const [id, hidden] of panels) document.getElementById(id).hidden = hidden;
      }
    },
    passwordAccountBesideGoogleManagesItsOwn: async () => {
      // HB-1138: Google sign-in with password accounts beside it. Someone signed in with a password account sees their
      // own password and recovery code; the Google owner, who has no such account, sees the roster, as before.
      const was = { authMode: appConfig.authMode, localAccounts: appConfig.localAccounts };
      const panels = ['acctSelf', 'acctAdmin'].map((id) => [id, document.getElementById(id).hidden]);
      try {
        appConfig.authMode = 'identity'; appConfig.localAccounts = true;
        $('acctSelf').hidden = true; $('acctAdmin').hidden = true;
        window.__override['/v1/local-accounts/me'] = { id: 'la-2', username: 'sam', hostOwner: false, recoveryCodeCreatedAt: null };
        window.__answer = { 'GET /v1/local-accounts': [{ status: 403, body: { error: 'Only the account that set up this machine can do that.' } }] };
        window.__calls.length = 0;
        await loadAccounts();
        ok('a password account: its own password and recovery code', !$('acctSelf').hidden);
        ok('said it has no recovery code: ' + $('recoveryStatus').textContent, $('recoveryStatus').textContent.includes('You have none'));
        ok('no roster for a member', $('acctAdmin').hidden && !calls('GET', /^\/v1\/local-accounts$/).length);
        // The Google owner: no account of that kind (404), the roster.
        $('acctSelf').hidden = true; $('acctAdmin').hidden = true;
        delete window.__override['/v1/local-accounts/me'];
        window.__override['/v1/local-accounts'] = [{ id: 'la-2', username: 'sam', agents: 1, pending: false, invitationExpired: false }];
        window.__answer = { 'GET /v1/local-accounts/me': [{ status: 404, body: { error: 'Not found' } }] };
        await loadAccounts();
        ok('the Google owner: the roster', !$('acctAdmin').hidden && $('acctList').textContent.includes('sam'));
        ok('and no password of its own', $('acctSelf').hidden);
      } finally {
        Object.assign(appConfig, was);
        delete window.__override['/v1/local-accounts']; delete window.__override['/v1/local-accounts/me'];
        window.__answer = {};
        for (const [id, hidden] of panels) document.getElementById(id).hidden = hidden;
      }
    },
    accountReadLatestWins: async () => {
      // Polls overlap with sign-in and foreground reads. A late old reply cannot repaint
      // owner-only controls or replace the account whose newer read already finished.
      const realFetch = window.__reply, account = myAccount;
      let reply, delayed = false;
      window.__intercept('GET /v1/account', async (input, init = {}) => {
        if (String(input) === '/v1/account') {
          if (delayed) return window.__heldReply((done) => { reply = done; });
          return new Response(JSON.stringify({ ...account, hostOwner: false }));
        }
        return realFetch(input, init);
      });
      try {
        for (const status of [200, 500]) {
          delayed = true; reply = null;
          const old = loadMyAccount(); await until(() => reply);
          delayed = false;
          await loadMyAccount();
          eq('the current account is read', myAccount.hostOwner, false);
          reply(new Response(JSON.stringify(status === 200 ? { ...account, hostOwner: true } : { error: 'made-up failure' }), { status }));
          await old;
          eq('an old ' + status + ' reply cannot replace the newer account', myAccount.hostOwner, false);
          ok('owner-only forms stay hidden', $('mediaKeyDrawer').hidden);
        }
      } finally { window.__reply = realFetch; myAccount = account; paintMachineOwnerOnly(); }
    },
    firstFactorKeepsItsCodes: async () => {
      loginReply();
      // Review of HB-0446: at the public address, someone with no second factor cannot read who they are until they add one. That first read comes a poll later, and must not close their codes.
      const account = await (await fetch('/v1/account')).json();
      const expire = async () => {
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
      };
      const enrol = { status: 403, body: { error: 'Add a second factor first.', secondFactor: 'enrol' } };
      const wasShown = window.__sfEnrolShown;
      try {
        await expire();
        window.__sfEnrolShown = false;
        window.__override['/v1/account'] = { ...account, ownerId: 'new-person' };
        window.__answer = { 'GET /v1/account': Array.from({ length: 4 }, () => enrol) };
        $('loginUser').value = 'new-person'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        await until(() => aiDlg.open);
        ok('they are taken to add a factor', aiDlg.open && !loginDlg.open);
        window.__answer = {};
        // Whose they are, as the server says: shown once a read names them (at once: the page reads when they are held).
        const codes = showBackupCodes(['AAAA-BBBB-CCCC', 'DDDD-EEEE-FFFF'], 'new-person');
        await loadMyAccount();
        ok('the first read that works leaves the codes open', backupDlg.open && /AAAA-BBBB-CCCC/.test($('backupCodes').textContent));
        ok('and Access', aiDlg.open);
        closeBackupCodes();
        await codes;
        aiDlg.close();
        // The last person's Settings open when their session ended: closed, and what opens for this one is drawn for them, with no flag left over from before.
        aiDlg.showModal();
        const realClose = aiDlg.close;
        let closes = 0;
        aiDlg.close = function () { closes++; realClose.call(this); };
        window.__sfEnrolShown = true;
        $('sfTotpSecret').textContent = 'MADE-UP-SETUP'; $('sfCurPw').value = 'made-up';
        await expire();
        window.__override['/v1/account'] = { ...account, ownerId: 'next-person' };
        window.__answer = { 'GET /v1/account': Array.from({ length: 4 }, () => enrol) };
        $('loginUser').value = 'next-person'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        delete aiDlg.close;
        ok('the last person\'s Settings closed at the sign-in', closes >= 1);
        eq('with their half-done setup and typed password', [$('sfTotpSecret').textContent, $('sfCurPw').value], ['', '']);
        await until(() => aiDlg.open);
        ok('and this person is taken to add a factor', aiDlg.open);
        window.__answer = {};
        await loadMyAccount();
        ok('which the first read that works leaves open', aiDlg.open);
        aiDlg.close();
        // A failed read at the sign-in, then a good one: a recovery code stays.
        await expire();
        window.__override['/v1/account'] = { ...account, ownerId: 'another-person' };
        window.__answer = { 'GET /v1/account': Array.from({ length: 4 }, () => ({ status: 500, body: { error: 'made up' } })) };
        $('loginUser').value = 'another-person'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        window.__answer = {};
        showRecoveryCode('MADE-UP-CODE', '', 'another-person', { here: true }); // what that sign-in brought
        await loadMyAccount();
        ok('a recovery code stays open', recoveryDlg.open && $('recoveryCode').textContent === 'MADE-UP-CODE');
        recoveryDlg.close();
        // What was open for the last person did not wait for that read.
        await refresh(true);
        v2Close();
        {
          aiDlg.showModal();
          await expire();
          window.__override['/v1/account'] = { ...account, ownerId: 'third-person' };
          window.__answer = { 'GET /v1/account': Array.from({ length: 4 }, () => ({ status: 500, body: { error: 'made up' } })) };
          window.__sfEnrolShown = false;
          $('loginUser').value = 'third-person'; $('loginAcctPw').value = 'made-up';
          await acctSignIn();
          ok('what the last person had open is closed at the sign-in', !aiDlg.open);
        }
      } finally {
        window.__answer = {};
        window.__sfEnrolShown = wasShown;
        window.__override['/v1/account'] = account;
        await loadMyAccount();
        if (aiDlg.open) aiDlg.close();
        if (loginDlg.open) loginDlg.close();
        await refresh(true);
      }
    },
    signInEmptiesTypedFields: async () => {
      loginReply();
      // HB-0498: an AI key typed and not saved, and the plan box, are not left for the next account to see or send.
      const account = await (await fetch('/v1/account')).json();
      const view = v2View;
      window.__override['/v1/agent-todos'] = { todos: [{ id: 't1', name: 'Recipe Box' }] };
      try {
        v2SetView('group'); await loadTodos();
        (await until(() => $('v2TodoNew'))).value = 'Planned by the first person';
        $('aiKey').value = 'made-up-unsaved-key'; $('aiToken').value = 'made-up-unsaved-token'; $('aiName').value = 'First person source';
        openV2Agent('a1', 'advanced'); $('envValue').value = 'made-up-envValue';
        openV2Agent('a1', 'personality'); $('editDesc').value = 'made-up-editDesc';
        openV2Agent('a1', 'schedule');
        $('cronMsg').value = 'made-up-cronMsg';
        $('agentPersona').value = 'made-up-agentPersona';
        const secrets = ['mediaKey', 'searchKey', 'poolToken', 'dpoolToken', 'spoolBot', 'spoolApp', 'connClientSecret', 'wizBotToken', 'peerToken', 'adoptToken', 'acctCurPw', 'recCurPw'].filter((id) => $(id));
        for (const id of secrets) $(id).value = 'made-up-' + id;
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = {};
        window.__override['/v1/account'] = { ...account, ownerId: 'someone-else' };
        $('loginUser').value = 'someone-else'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        ok('signed in', !loginDlg.open);
        eq('the key form is empty', ['aiKey', 'aiToken', 'aiName'].map((id) => $(id).value), ['', '', '']);
        eq('every other key, token and current password', secrets.filter((id) => $(id)?.value), []);
        eq('the create form has its default persona', $('agentPersona').value, $('agentPersona').defaultValue);
        openV2Agent('a1', 'schedule'); eq('the earlier task draft is gone', $('cronMsg').value, $('cronMsg').defaultValue);
        openV2Agent('a1', 'advanced'); eq('the earlier environment draft is gone', $('envValue').value, '');
        openV2Agent('a1', 'personality'); ok('the earlier description draft is gone', $('editDesc').value !== 'made-up-editDesc');
        v2Close();
        eq('and so is the plan box, drawn again', (await until(() => $('v2TodoNew'))).value, '');
      } finally {
        window.__answer = {};
        window.__override['/v1/account'] = account;
        delete window.__override['/v1/agent-todos'];
        for (const id of ['aiKey', 'aiToken', 'aiName']) $(id).value = '';
        for (const el of document.querySelectorAll('input[type=password]')) if (!el.closest('#loginDlg')) el.value = '';
        v2Close();
        $('agentPersona').value = $('agentPersona').defaultValue;
        if (loginDlg.open) loginDlg.close();
        await loadMyAccount();
        v2SetView(view); await loadTodos();
        await refresh(true);
      }
    },
    ownCodesWaitForTheirPerson: async () => {
      loginReply();
      // HB-0500: one-time codes open when the session ends leave the page, and come back to their own person alone,
      // even when this page never read who that was, or the read fails at the sign-in.
      const account = await (await fetch('/v1/account')).json();
      const lede = $('recoveryLede').innerHTML;
      const expire = async () => {
        window.__answer = { [pagePerson ? 'GET /v1/agents' : 'GET /v1/account']: [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = {};
      };
      const signIn = async (ownerId, readFails = false) => {
        window.__override['/v1/account'] = { ...account, ownerId };
        if (readFails) window.__answer = { 'GET /v1/account': Array.from({ length: 4 }, () => ({ status: 500, body: { error: 'made up' } })) };
        $('loginUser').value = 'made-up-user'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        window.__answer = {};
        ok('signed in', !loginDlg.open);
      };
      const codesShown = () => backupDlg.open && /AAAA-BBBB-CCCC/.test($('backupCodes').textContent);
      const offThePage = () => !backupDlg.open && $('backupCodes').textContent === '';
      try {
        // Made in Settings by someone this page has never read: the server says whose they are.
        pagePerson = null; setRequestOwner(null);
        window.__answer = { 'POST /v1/second-factor/backup-codes': [{ body: { backupCodes: ['AAAA-BBBB-CCCC', 'DDDD-EEEE-FFFF'], ownerId: 'o-codes' } }] };
        const making = sfNewBackupCodes($('sfBackupBtn'));
        await until(codesShown);
        await expire();
        ok('off the page, not under the sign-in', offThePage());
        await signIn('o-codes');
        ok('back for their own person', codesShown());
        ok('Done still waits for "I have saved them"', $('backupDone').disabled);
        $('backupSaved').click(); $('backupDone').click();
        await making;
        ok('closed by Done', offThePage());
        // The read fails at the sign-in: they wait for one that works.
        const again = showBackupCodes(['AAAA-BBBB-CCCC'], 'o-codes');
        await expire();
        await signIn('o-codes', true);
        ok('not shown while who it is cannot be read', offThePage());
        await loadMyAccount();
        ok('back once it is read', codesShown());
        closeBackupCodes(); await again;
        // Another account: gone, and what waited on them goes on.
        let let_go = false;
        showBackupCodes(['AAAA-BBBB-CCCC'], 'o-codes').then(() => { let_go = true; });
        await expire();
        await signIn('someone-else');
        ok('not for another account', offThePage());
        await sleep(0);
        ok('what waited on them went on', let_go);
        await expire();
        await signIn('o-codes');
        ok('and not kept for later', offThePage());
        // A recovery code, the same way.
        const rc = showRecoveryCode('MADE-UP-RECOVERY', raw('<b>Made-up lede.</b>'), 'o-codes'); // its words are markup (an Html), as its callers give them
        await expire();
        ok('the recovery code is off the page', !recoveryDlg.open && $('recoveryCode').textContent === '');
        await signIn('o-codes', true);
        ok('and stays off while who it is cannot be read', !recoveryDlg.open);
        await loadMyAccount();
        ok('back once it is read, with its words', recoveryDlg.open && $('recoveryCode').textContent === 'MADE-UP-RECOVERY' && $('recoveryLede').textContent === 'Made-up lede.');
        ok('still waiting for "I have saved it"', $('recoveryDone').disabled);
        // Closed, and its close event sent now (HB-0656): rc settles in the close handler, and Chromium sends the
        // real event with an animation frame, which a headless page under virtual time gets rarely (HB-0484).
        recoveryDlg.close(); recoveryDlg.dispatchEvent(new Event('close')); await rc;
        await sleep(0);
        eq('closed, it leaves the page', $('recoveryCode').textContent, '');
      } finally {
        window.__answer = {};
        window.__override['/v1/account'] = account;
        $('recoveryLede').innerHTML = lede;
        if (backupDlg.open) closeBackupCodes();
        if (recoveryDlg.open) recoveryDlg.close();
        if (loginDlg.open) loginDlg.close();
        await loadMyAccount();
        await refresh(true);
      }
    },
    anotherAccountReloadsThePage: async () => {
      loginReply();
      // HB-0491: another account than the one this page showed loads the page again; the same account does not;
      // and not while a second-factor step is under way: backup codes, a recovery code, an authenticator app being added.
      const account = await (await fetch('/v1/account')).json();
      const lede = $('recoveryLede').innerHTML;
      const expire = async () => {
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = {};
      };
      const signIn = async (ownerId, readFails = false) => {
        window.__override['/v1/account'] = { ...account, ownerId };
        if (readFails) window.__answer = { 'GET /v1/account': Array.from({ length: 4 }, () => ({ status: 500, body: { error: 'made up' } })) };
        $('loginUser').value = 'made-up-user'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        window.__answer = {};
        ok('signed in', !loginDlg.open);
      };
      const reloads = () => window.__reloads;
      let n = 0;
      const reloaded = async (what) => { try { await until(() => reloads() === n + 1, 3000); } catch { throw new Error(what + ': no reload (' + reloads() + ', was ' + n + ')'); } n = reloads(); };
      const none = { factors: [], backupCodes: 0, need: 'missing', ownerRights: false, methods: [], publicAddress: false, localAccount: true, passkeyAddress: 'https://box.example.com', passkeyHere: false };
      try {
        await loadMyAccount();
        n = reloads();
        // The same account back: no reload.
        await expire();
        await signIn(account.ownerId);
        await sleep(50);
        eq('the same account: the page stays', reloads(), n);
        // Another account: loaded again.
        await expire();
        await signIn('next-person');
        await reloaded('another account reloads the page');
        // Another tab signed in as someone else, seen at the next read: loaded again too.
        window.__override['/v1/account'] = { ...account, ownerId: 'tab-person' };
        await loadMyAccount();
        await reloaded('the account of another tab, at the next read');
        // The read fails at the sign-in, they add an authenticator app, and the read that works comes meanwhile:
        // the reload waits for the app's setup, then for the backup codes it brings, then goes.
        await expire();
        await signIn('code-person', true);
        const readFails = () => Array.from({ length: 20 }, () => ({ status: 500, body: { error: 'made up' } }));
        window.__override['/v1/second-factor'] = none;
        window.__answer = { 'GET /v1/account': readFails() };
        await openAiDlg('access');
        await until(() => !$('sfBox').hidden);
        eq('nothing yet: who it is is not known', reloads(), n);
        const madeUpKey = ['GEZDGNBV', 'GY3TQOJQ'].join('').repeat(2); // RFC 6238's seed in base32, split for secret scanners
        window.__answer = {
          'GET /v1/account': [{ body: window.__override['/v1/account'] }, ...readFails()], // Identify the setup write before the later page refresh.
          'POST /v1/second-factor/totp': [{ body: { id: 'sf-9', secret: madeUpKey, uri: 'otpauth://totp/x', qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg>' } }],
          'POST /v1/second-factor/totp/confirm': [{ body: { ok: true, backupCodes: ['AAAA-BBBB-CCCC', 'DDDD-EEEE-FFFF'], ownerId: 'code-person' } }],
        };
        $('sfCurPw').value = 'made-up';
        $('sfAddTotpBtn').click();
        await until(() => !$('sfTotpBox').hidden);
        delete window.__answer['GET /v1/account'];
        await loadMyAccount();
        ok('read: another person than the page showed', pagePerson === 'code-person');
        await sleep(50);
        eq('not while an app is being added', reloads(), n);
        $('sfTotpCode').value = '123456';
        $('sfTotpConfirmBtn').click();
        await until(() => backupDlg.open);
        await sleep(50);
        eq('nor while its backup codes are open', reloads(), n);
        ok('which stay theirs', /AAAA-BBBB-CCCC/.test($('backupCodes').textContent));
        $('backupSaved').click(); $('backupDone').click();
        await reloaded('once the codes are closed, it goes');
        ok('the codes were closed by Done first', !backupDlg.open && $('backupCodes').textContent === '');
        aiDlg.close();
        // A recovery code that a sign-in as another account brings: the reload waits until it is closed.
        await expire();
        window.__override['/v1/account'] = { ...account, ownerId: 'recovering-person' };
        window.__answer = { 'POST /v1/local-accounts/recover-with-code': [{ body: { ok: true, username: 'recovering-person', recoveryCode: 'MADE-UP-RECOVERY', ownerId: 'recovering-person' } }] };
        $('recUser').value = 'recovering-person'; $('recCode').value = 'MADE-UP-OLD'; $('recPw').value = 'made-up-new';
        await acctRecoverSubmit();
        window.__answer = {};
        ok('the new recovery code is shown', recoveryDlg.open && $('recoveryCode').textContent === 'MADE-UP-RECOVERY');
        await sleep(50);
        eq('not while it is open', reloads(), n);
        $('recoverySaved').click(); $('recoveryDone').click();
        await reloaded('once the recovery code is closed, it goes');
      } finally {
        window.__answer = {};
        window.__override['/v1/account'] = account;
        delete window.__override['/v1/second-factor'];
        $('recoveryLede').innerHTML = lede;
        if (backupDlg.open) closeBackupCodes();
        if (recoveryDlg.open) recoveryDlg.close();
        if (aiDlg.open) aiDlg.close();
        if (loginDlg.open) loginDlg.close();
        sfCloseTotp();
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
    reloadWaitsForWhatMustBeSeen: async () => {
      // Review of HB-0491: the reload for another account is never held for ever, and never lands between a request and the codes it brings.
      const account = await (await fetch('/v1/account')).json();
      const outside = (dlg) => dlg.dispatchEvent(new MouseEvent('click', { clientX: 3, clientY: 3, bubbles: true, cancelable: true }));
      const realFetch = window.__reply, realCreate = navigator.credentials.create;
      let n = 0;
      const reloaded = async (what) => { try { await until(() => window.__reloads === n + 1, 3000); } catch { throw new Error(what + ': no reload (' + window.__reloads + ', was ' + n + ')'); } n = window.__reloads; };
      const held = async (what) => { await sleep(50); eq(what, window.__reloads, n); };
      const factors = { factors: [{ id: 'f1', kind: 'totp', createdAt: new Date().toISOString() }], backupCodes: 3, need: 'yes', ownerRights: false, methods: ['totp'], publicAddress: false, localAccount: true, passkeyAddress: 'https://box.example.com', passkeyHere: true };
      const slow = (match, reply, ms = 300) => { window.__intercept('POST /v1/second-factor/totp/confirm', async (input, init = {}) => {
        const url = String(typeof input === 'string' ? input : input.url);

        await sleep(ms);
        return new Response(JSON.stringify(reply()), { status: 200, headers: { 'content-type': 'application/json' } });
      }); };
      const readAs = async (ownerId) => { window.__override['/v1/account'] = { ...account, ownerId }; await loadMyAccount(); };
      try {
        await readAs(account.ownerId);
        n = window.__reloads; pageReloadWanted = false;
        // A passkey's codes closed by a click outside once saved: its setup finishes, and a reload for another account goes.
        window.__override['/v1/second-factor'] = factors;
        await openAiDlg('access');
        await until(() => !$('sfBox').hidden);
        navigator.credentials.create = async () => ({ response: { clientDataJSON: new Uint8Array([1]).buffer, attestationObject: new Uint8Array([2]).buffer } });
        window.__answer = {
          'POST /v1/second-factor/passkey/options': [{ body: { challenge: 'AAAA', rp: { id: 'x', name: 'x' }, user: { id: 'AAAA', name: 'u', displayName: 'u' }, pubKeyCredParams: [], timeout: 1000, attestation: 'none', authenticatorSelection: {}, excludeCredentials: [] } }],
          'POST /v1/second-factor/passkey': [{ body: { ok: true, label: 'L', backupCodes: ['AAAA-BBBB-CCCC'], ownerId: account.ownerId } }],
        };
        let added = false;
        sfAddPasskey($('sfAddPasskeyBtn')).then(() => { added = true; });
        await until(() => backupDlg.open);
        window.__answer = {};
        outside(backupDlg);
        ok('the codes stay before they are saved', backupDlg.open);
        $('backupSaved').checked = true;
        outside(backupDlg);
        await until(() => added);
        ok('the passkey\'s setup finished', !backupDlg.open);
        aiDlg.close();
        await readAs('later-person');
        await reloaded('a later read of another account');
        // New codes behind a step-up prompt, while another tab's account is read: the reload waits for the codes and their Done.
        await readAs(account.ownerId); n = window.__reloads; pageReloadWanted = false;
        await openAiDlg('access');
        await until(() => !$('sfBox').hidden);
        let asks = 0, codesArrived = -1;
        window.__intercept('POST /v1/second-factor/backup-codes', async (input, init = {}) => {
          const url = String(typeof input === 'string' ? input : input.url);

          if (++asks === 1) return new Response(JSON.stringify({ error: 'again', secondFactor: 'step-up' }), { status: 401, headers: { 'content-type': 'application/json' } });
          await sleep(300);
          codesArrived = window.__reloads - n;
          return new Response(JSON.stringify({ backupCodes: ['AAAA-BBBB-CCCC'], ownerId: account.ownerId }), { status: 200, headers: { 'content-type': 'application/json' } });
        });
        window.__answer = { 'POST /v1/second-factor/verify': [{ body: { ok: true } }] };
        const making = sfNewBackupCodes($('sfBackupBtn'));
        await until(() => sfDlg.open);
        // A reload already wanted (another account was read here before; a read now would answer the prompt "not given").
        pageReloadWanted = true; pageReloadWhenQuiet();
        await held('not during the prompt');
        $('sfCode').value = '123456';
        await sfSubmitCode();
        await sleep(20);
        pageReloadWhenQuiet(); // anything that asks meanwhile (a step ending, a dialog closing)
        await held('not while the request it was asked for is in flight');
        await until(() => backupDlg.open);
        eq('not before the codes came', codesArrived, 0);
        await held('nor while they are open');
        closeBackupCodes(); await making;
        await reloaded('once they are closed');
        // Any request a prompt was for is held until it answers, not only the ones that bring codes.
        await readAs(account.ownerId); n = window.__reloads; pageReloadWanted = false;
        asks = 0;
        window.__intercept('POST /v1/made-up-sensitive', async (input, init = {}) => {
          const url = String(typeof input === 'string' ? input : input.url);

          if (++asks === 1) return new Response(JSON.stringify({ error: 'again', secondFactor: 'step-up' }), { status: 401, headers: { 'content-type': 'application/json' } });
          await sleep(300);
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        });
        window.__answer = { 'POST /v1/second-factor/verify': [{ body: { ok: true } }] };
        const sensitive = api('/v1/made-up-sensitive', { method: 'POST', body: {} });
        await until(() => sfDlg.open);
        pageReloadWanted = true;
        $('sfCode').value = '123456';
        await sfSubmitCode();
        await sleep(20);
        pageReloadWhenQuiet();
        await held('not while what the prompt was for is in flight');
        await sensitive;
        await reloaded('once it answered');
        window.__reply = realFetch;
        // An authenticator app's confirm in flight when Settings closes for another account: held until it answers.
        // Its codes are the last person's: not shown to the new one.
        await readAs(account.ownerId); n = window.__reloads; pageReloadWanted = false;
        await openAiDlg('access');
        await until(() => !$('sfBox').hidden);
        const madeUpKey = ['GEZDGNBV', 'GY3TQOJQ'].join('').repeat(2); // RFC 6238's seed in base32, split for secret scanners
        window.__answer = { 'POST /v1/second-factor/totp': [{ body: { id: 'sf-7', secret: madeUpKey, uri: 'otpauth://totp/x', qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg>' } }] };
        $('sfAddTotpBtn').click();
        await until(() => !$('sfTotpBox').hidden);
        slow((url) => url.startsWith('/v1/second-factor/totp/confirm'), () => ({ ok: true, backupCodes: ['QQQQ-RRRR-SSSS'], ownerId: account.ownerId }));
        $('sfTotpCode').value = '123456';
        const confirming = sfConfirmTotp();
        await sleep(20);
        await readAs('switched-person');
        ok('Settings closed for them', !aiDlg.open);
        await held('not while the confirm is in flight');
        await Promise.race([confirming, sleep(1000)]);
        ok('the last person\'s codes are not shown: ' + $('toastBox').textContent, !backupDlg.open && !/QQQQ/.test($('backupCodes').textContent) && !$('sfTotpSecret').textContent);
        await reloaded('once it answered');
      } finally {
        window.__reply = realFetch; navigator.credentials.create = realCreate;
        window.__answer = {};
        window.__override['/v1/account'] = account;
        delete window.__override['/v1/second-factor'];
        if (backupDlg.open) closeBackupCodes();
        if (sfDlg.open) await sfCancel().catch(() => {});
        if (aiDlg.open) aiDlg.close();
        sfCloseTotp();
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
    promptSignInReadsWho: async () => {
      // Review of HB-0491: another tab signed in and this page's poll was asked for the second factor. Passing it is a sign-in:
      // who it is is read, the page cleared for them, and the reload is not held for ever.
      const account = await (await fetch('/v1/account')).json();
      try {
        await loadMyAccount();
        openV2Agent('a1', 'schedule');
        $('cronMsg').value = 'typed by the last person';
        const n = window.__reloads; pageReloadWanted = false;
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = { 'GET /v1/account': [{ status: 401, body: { error: 'second factor', secondFactor: 'required' } }], 'POST /v1/second-factor/verify': [{ body: { ok: true } }] };
        window.__override['/v1/account'] = { ...account, ownerId: 'other-tab-person' };
        const poll = refresh(false);
        await until(() => sfDlg.open);
        ok('the prompt took the sign-in screen\'s place', !loginDlg.open);
        $('sfCode').value = '123456';
        await sfSubmitCode();
        await poll;
        window.__answer = {};
        await until(() => pagePerson === 'other-tab-person', 3000).catch(() => {});
        eq('who it is was read', pagePerson, 'other-tab-person');
        eq('and the task draft was disposed', [scheduleSession, $('cronMsg')], [null, null]);
        await until(() => window.__reloads === n + 1, 3000).catch(() => {});
        eq('and the page loads again for them', window.__reloads, n + 1);
        eq('no sign-in left counted', pageSignIns, 0);
      } finally {
        window.__answer = {};
        window.__override['/v1/account'] = account;
        if (loginDlg.open) loginDlg.close();
        if (sfDlg.open) await sfCancel().catch(() => {});
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
    familyAccountsShowsTheCode: async () => {
      // Review of HB-0500: the shared password's owner becomes an account. Its recovery code is theirs, though the page
      // still knows them by the password's owner: shown, and kept until "I've saved it".
      const account = await (await fetch('/v1/account')).json();
      const outside = (dlg) => dlg.dispatchEvent(new MouseEvent('click', { clientX: 3, clientY: 3, bubbles: true, cancelable: true }));
      const lede = $('recoveryLede').innerHTML;
      const text = '2 shared-owner CLI tokens ended. Make a new personal token in Settings → Security. Open pairing windows for the shared owner close. Your chats keep working. Confirm any carried-over Telegram or Discord in Settings before it can receive reset links.';
      const coversSwitch = s => /CLI tokens end/i.test(s) && /new .*Settings/i.test(s) && /pairing windows.*close/i.test(s)
        && /confirm.*Telegram or Discord in Settings.*reset links/i.test(s);
      const mode = appConfig.authMode;
      try {
        window.__override['/v1/account'] = { ...account, ownerId: 'dev-owner' };
        await loadMyAccount();
        $('famUser').value = 'made-up-owner'; $('famPw').value = 'made-up-password-1';
        window.__answer = { 'POST /v1/auth/family-accounts': [{ body: { ok: true, username: 'made-up-owner', adopted: 0, revokedCliTokens: 2, adoptionNotice: text, restarting: false, recoveryCode: 'RCVR-CODE-MADE-UP1', ownerId: 'acct-made-up' } }] };
        let done = false;
        turnOnFamilyAccounts(document.createElement('button')).then(() => { done = true; });
        await until(() => recoveryDlg.open, 3000).catch(() => {});
        ok('the recovery code is shown: ' + $('toastBox').textContent, recoveryDlg.open && $('recoveryCode').textContent === 'RCVR-CODE-MADE-UP1');
        ok('the switch explains the ended tokens before restart', /2 shared-owner CLI tokens ended.*Settings/.test($('recoveryLede').textContent));
        ok('the confirmation explains token replacement, pairing and reset links', coversSwitch(window.__confirms.at(-1)));
        ok('the recovery code carries the same instructions', coversSwitch($('recoveryLede').textContent));
        outside(recoveryDlg);
        await sleep(100);
        ok('and stays until it is saved', recoveryDlg.open && !done && $('recoveryDone').disabled);
        $('recoverySaved').click(); $('recoveryDone').click();
        await until(() => done);
        ok('then the switch goes on: ' + $('famErr').textContent, !recoveryDlg.open && /now restart/.test($('famErr').textContent));
        appConfig.authMode = 'accounts';
        window.__override['/v1/account'] = { ...account, ownerId: 'acct-made-up', pendingRecovery: [{ kind: 'telegram', id: '555' }] };
        const report = { id: 'switch-report', kind: 'owner-adoption', text };
        const alert = { id: 'new-browser', kind: 'new-device', aboutOwner: 'acct-member', text: 'Unfamiliar device. You can sign this member out everywhere.' };
        const notices = { notices: [alert, report], canSignOutOthers: true };
        window.__override['/v1/security/notices'] = notices;
        await pageSignedIn();
        await until(() => !$('secNotice').hidden && $('secNotice').textContent.includes(text));
        ok('the device alert is visible alongside the adoption report', $('secNotice').textContent.includes(alert.text));
        const signOut = 'POST /v1/security/sign-out/acct-member';
        window.__answer[signOut] = [{ body: { ok: true } }];
        byText('#secNotice button', 'Sign them out everywhere').click();
        await until(() => window.__answer[signOut].length === 0);
        window.__routes['POST /v1/security/notices/switch-report/seen'] = { body: () => {
          notices.notices = [alert];
          return { ok: true };
        } };
        byText('#secNotice button', 'Dismiss').click();
        await until(() => !$('secNotice').textContent.includes(text));
        ok('dismissing the report keeps the device alert actionable', byText('#secNotice button', 'It was expected'));
        ok('Settings identifies the Telegram to confirm', $('tgLinkStatus').textContent.includes('555'));
        window.__routes['PATCH /v1/account/recovery-destination'] = { body: body => {
          eq('confirms the displayed owner', body.owner, 'acct-made-up');
          eq('confirms the displayed channel', body.kind, 'telegram');
          eq('confirms the displayed ID', body.id, '555');
          window.__override['/v1/account'].pendingRecovery = [];
          return { confirmed: true };
        } };
        byText('#tgLinkStatus button', 'This is my Telegram').click();
        await until(() => !$('tgLinkStatus').textContent.includes('This is my Telegram'));
      } finally {
        window.__answer = {};
        window.__override['/v1/account'] = account;
        appConfig.authMode = mode;
        delete window.__override['/v1/security/notices'];
        delete window.__routes['POST /v1/security/notices/switch-report/seen'];
        delete window.__routes['PATCH /v1/account/recovery-destination'];
        clearSecurityNotice();
        $('recoveryLede').innerHTML = lede; $('famErr').textContent = ''; $('famPw').value = '';
        if (recoveryDlg.open) closeRecoveryCode();
        await loadMyAccount();
        pageReloadWanted = false;
      }
    },
    stepUpEndsWithItsSession: async () => {
      loginReply();
      // Review of HB-0491: a request waiting on a second-factor prompt belongs to the session and person it was asked for.
      // Neither another sign-in on the page nor another account read here sends it again.
      const account = await (await fetch('/v1/account')).json();
      const realFetch = window.__reply;
      let sent = [], asks = 0;
      const stepUp = () => { window.__intercept('POST /v1/ai-profiles', async (input, init = {}) => {
        const url = String(typeof input === 'string' ? input : input.url);

        if (++asks === 1) return new Response(JSON.stringify({ error: 'again', secondFactor: 'step-up' }), { status: 401, headers: { 'content-type': 'application/json' } });
        sent.push({ as: window.__override['/v1/account'].ownerId, body: init.body });
        return new Response(JSON.stringify({ ok: true, id: 'p9' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }); };
      const save = () => api('/v1/ai-profiles', { method: 'POST', body: { kind: 'apikey', key: 'made-up-key-of-a' } }).then(() => 'saved', (e) => e.message);
      try {
        // The session ends with the prompt open; the next person signs in through their own prompt.
        window.__override['/v1/account'] = { ...account, ownerId: 'person-a' };
        await loadMyAccount();
        stepUp();
        const saving = save();
        await until(() => sfDlg.open);
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        eq('the request is answered at once', await Promise.race([saving, sleep(1000).then(() => 'still waiting')]), 'The second factor was not given.');
        ok('and its prompt is not left under the sign-in', !sfDlg.open);
        window.__answer = { 'GET /v1/account': [{ status: 401, body: { error: 'second factor', secondFactor: 'required' } }], 'POST /v1/second-factor/verify': [{ body: { ok: true } }] };
        window.__override['/v1/account'] = { ...account, ownerId: 'person-b' };
        $('loginUser').value = 'made-up-b'; $('loginAcctPw').value = 'made-up';
        const signing = acctSignIn();
        await until(() => sfDlg.open && !loginDlg.open);
        eq('the next person is asked at their own sign-in', $('sfDlgTitle').textContent, 'One more step');
        $('sfCode').value = '123456';
        await sfSubmitCode();
        await signing;
        await sleep(100);
        eq('nothing of the first person is sent under their session', sent, []);
        window.__answer = {};
        // Another account read here while the prompt waits (another tab signed in): answered, not sent.
        await loadMyAccount();
        asks = 0; sent = [];
        const saving2 = save();
        await until(() => sfDlg.open);
        window.__override['/v1/account'] = { ...account, ownerId: 'person-c' };
        await loadMyAccount();
        eq('the request is answered', await Promise.race([saving2, sleep(1000).then(() => 'still waiting')]), 'The second factor was not given.');
        ok('and the prompt closed', !sfDlg.open);
        eq('and nothing sent', sent, []);
      } finally {
        window.__reply = realFetch;
        window.__answer = {};
        window.__override['/v1/account'] = account;
        if (sfDlg.open) await sfCancel().catch(() => {});
        if (loginDlg.open) loginDlg.close();
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
    signInScreenOpensOnce: async () => {
      // HB-0951: two requests find the session gone while the sign-in screen is closed. It opens once, on one config
      // read; signed in, nothing puts it back. And a sign-in found while that read waits (another tab) opens nothing.
      const realFetch = window.__reply, held = [];
      let reads = 0;
      try {
        window.__intercept('GET /v1/config', (input, init = {}) => {
          reads++;
          return window.__heldReply((r) => held.push(() => r(realFetch(input, init))));
        });
        showLogin(); showLogin();
        await sleep(50);
        eq('one config read for both', reads, 1);
        held.shift()(); await until(() => loginDlg.open);
        // Signed in: the screen closes, and who it is is read.
        loginDlg.close(); await loadMyAccount();
        while (held.length) held.shift()();
        await sleep(200);
        ok('signed in, the sign-in screen stays closed', !loginDlg.open);
        // Signed in somewhere else while its read waits: not opened.
        reads = 0;
        showLogin();
        await until(() => held.length === 1);
        await loadMyAccount();
        held.shift()(); await sleep(200);
        ok('a session found meanwhile: not opened', !loginDlg.open);
      } finally {
        window.__reply = realFetch;
        while (held.length) held.shift()();
        await sleep(50);
        if (loginDlg.open) loginDlg.close();
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
    lateCodesWaitBehindTheSignIn: async () => {
      loginReply();
      // Review of HB-0500: codes that answer after the session ended do not open over the sign-in; they wait for their person.
      const account = await (await fetch('/v1/account')).json();
      const realFetch = window.__reply;
      try {
        window.__override['/v1/account'] = { ...account, ownerId: 'person-a' };
        await loadMyAccount();
        window.__intercept('POST /v1/second-factor/backup-codes', async (input, init = {}) => {
          const url = String(typeof input === 'string' ? input : input.url);

          await sleep(400);
          return new Response(JSON.stringify({ backupCodes: ['LATE-CODE-ZZZZ'], ownerId: 'person-a' }), { status: 200, headers: { 'content-type': 'application/json' } });
        });
        const making = sfNewBackupCodes(document.createElement('button'));
        await sleep(20);
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = {};
        await sleep(600);
        ok('not over the sign-in', loginDlg.open && !backupDlg.open && $('backupCodes').textContent === '');
        $('loginUser').value = 'made-up-a'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        ok('shown to their own person once signed in', backupDlg.open && /LATE-CODE-ZZZZ/.test($('backupCodes').textContent));
        closeBackupCodes(); await making;
      } finally {
        window.__reply = realFetch;
        window.__answer = {};
        window.__override['/v1/account'] = account;
        if (backupDlg.open) closeBackupCodes();
        if (loginDlg.open) loginDlg.close();
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
    answeredPromptIsForItsPerson: async () => {
      // Final review of HB-0491: another tab or window signed in as someone else, and this page's request was asked for a
      // second factor. The factor given is the other session's: the request is answered "not given", never sent as them.
      const account = await (await fetch('/v1/account')).json();
      const realFetch = window.__reply;
      let sent = [], asks = 0;
      const ask = (kind) => { asks = 0; sent = []; window.__intercept('POST /v1/ai-profiles', async (input, init = {}) => {
        const url = String(typeof input === 'string' ? input : input.url);

        if (++asks === 1) return new Response(JSON.stringify({ error: 'second factor', secondFactor: kind }), { status: 401, headers: { 'content-type': 'application/json' } });
        sent.push({ as: window.__override['/v1/account'].ownerId, body: init.body });
        return new Response(JSON.stringify({ ok: true, id: 'p9' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }); };
      const save = () => api('/v1/ai-profiles', { method: 'POST', body: { kind: 'apikey', key: 'made-up-key-of-a' } }).then(() => 'saved', (e) => e.message);
      try {
        for (const kind of ['required', 'step-up']) {
          window.__override['/v1/account'] = { ...account, ownerId: 'person-a' };
          await loadMyAccount();
          pageReloadWanted = false;
          const n = window.__reloads;
          ask(kind);
          const saving = save();
          await until(() => sfDlg.open);
          window.__override['/v1/account'] = { ...account, ownerId: 'person-b' }; // signed in elsewhere meanwhile
          window.__answer = { 'POST /v1/second-factor/verify': [{ body: { ok: true } }] };
          $('sfCode').value = '123456';
          await sfSubmitCode();
          window.__answer = {};
          eq(kind + ': the request is answered', await Promise.race([saving, sleep(1000).then(() => 'still waiting')]), 'The second factor was not given.');
          eq(kind + ': and not sent as the other account', sent, []);
          ok(kind + ': the prompt closed', !sfDlg.open);
          eq(kind + ': the page knows who is signed in now', pagePerson, 'person-b');
          await until(() => window.__reloads === n + 1, 3000).catch(() => {});
          eq(kind + ': and loads again for them', window.__reloads, n + 1);
          await until(() => !pageSignIns, 3000).catch(() => {});
        }
        // The same person: the request goes on.
        window.__override['/v1/account'] = { ...account, ownerId: 'person-a' };
        await loadMyAccount();
        ask('step-up');
        const saving = save();
        await until(() => sfDlg.open);
        window.__answer = { 'POST /v1/second-factor/verify': [{ body: { ok: true } }] };
        $('sfCode').value = '123456';
        await sfSubmitCode();
        window.__answer = {};
        eq('the same person: saved', await saving, 'saved');
        eq('as them', sent.map((x) => x.as), ['person-a']);
      } finally {
        window.__reply = realFetch;
        window.__answer = {};
        window.__override['/v1/account'] = account;
        if (sfDlg.open) await sfCancel().catch(() => {});
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
    lateCodesWaitThroughAFailedRead: async () => {
      loginReply();
      // Final review of HB-0500: the last person's codes answer after the next person signed in, and that person's read
      // failed. Not shown to them; their own sign-in's recovery code still is.
      const account = await (await fetch('/v1/account')).json();
      const realFetch = window.__reply;
      const lede = $('recoveryLede').innerHTML;
      let release = false, failRead = false;
      try {
        window.__override['/v1/account'] = { ...account, ownerId: 'person-a' };
        await loadMyAccount();
        window.__intercept(['GET /v1/account', 'POST /v1/second-factor/backup-codes'], async (input, init = {}) => {
          const url = String(typeof input === 'string' ? input : input.url);
          if (failRead && url.split('?')[0] === '/v1/account') return new Response('{"error":"made up"}', { status: 500, headers: { 'content-type': 'application/json' } });
          if (!url.startsWith('/v1/second-factor/backup-codes')) return realFetch(input, init);
          await until(() => release, 20000);
          return new Response(JSON.stringify({ backupCodes: ['AAAA-LATE-ZZZZ'], ownerId: 'person-a' }), { status: 200, headers: { 'content-type': 'application/json' } });
        });
        let let_go = false;
        sfNewBackupCodes(document.createElement('button')).then(() => { let_go = true; });
        await sleep(20);
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = {};
        window.__override['/v1/account'] = { ...account, ownerId: 'person-b' }; failRead = true;
        $('loginUser').value = 'made-up-b'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        release = true;
        await sleep(300);
        ok('the last person\'s codes are not shown to the next', !backupDlg.open && $('backupCodes').textContent === '');
        failRead = false;
        await loadMyAccount();
        await until(() => let_go, 3000).catch(() => {});
        ok('and once the read names them, they are gone: ' + JSON.stringify({ open: backupDlg.open, let_go, away: pageSecretsAway.length }), !backupDlg.open && let_go && !pageSecretsAway.length);
        // A sign-in whose read fails still shows what it brought.
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = { 'POST /v1/local-accounts/recover-with-code': [{ body: { ok: true, username: 'made-up-b', recoveryCode: 'MADE-UP-NEW-CODE', ownerId: 'person-b' } }] };
        failRead = true;
        $('recUser').value = 'made-up-b'; $('recCode').value = 'MADE-UP-OLD'; $('recPw').value = 'made-up-new';
        await acctRecoverSubmit();
        window.__answer = {};
        ok('the recovery code it brought is shown', recoveryDlg.open && $('recoveryCode').textContent === 'MADE-UP-NEW-CODE');
        failRead = false;
      } finally {
        window.__reply = realFetch;
        window.__answer = {};
        window.__override['/v1/account'] = account;
        $('recoveryLede').innerHTML = lede;
        if (backupDlg.open) closeBackupCodes();
        if (recoveryDlg.open) closeRecoveryCode();
        if (loginDlg.open) loginDlg.close();
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
    ownerlessCodesAreNobodys: async () => {
      loginReply();
      // Review of HB-0500: codes with no owner said are nobody's: a read never hands them to whoever is signed in by then.
      const account = await (await fetch('/v1/account')).json();
      try {
        await loadMyAccount();
        let let_go = false;
        showBackupCodes(['NOBO-DYSC-ODES']).then(() => { let_go = true; });
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = {};
        $('loginUser').value = 'made-up-user'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        ok('not shown again, even to the same account', !backupDlg.open && $('backupCodes').textContent === '');
        await sleep(0);
        ok('and what waited on them went on', let_go);
      } finally {
        window.__answer = {};
        window.__override['/v1/account'] = account;
        if (backupDlg.open) closeBackupCodes();
        if (loginDlg.open) loginDlg.close();
        await loadMyAccount();
        await refresh(true);
      }
    },
    shownTabReadsWhoIsSignedIn: async () => {
      // Review of HB-0491: a tab shown again reads who is signed in, so another tab's switch does not wait for the next meta refresh.
      const account = await (await fetch('/v1/account')).json();
      try {
        await loadMyAccount();
        const n = window.__reloads; pageReloadWanted = false;
        window.__override['/v1/account'] = { ...account, ownerId: 'switched-elsewhere' };
        document.dispatchEvent(new Event('visibilitychange'));
        await until(() => window.__reloads === n + 1, 3000).catch(() => {});
        eq('shown again, it reads, and loads again for them', window.__reloads, n + 1);
      } finally {
        window.__override['/v1/account'] = account;
        await loadMyAccount();
        pageReloadWanted = false;
      }
    },
    signInSavesWhatItSent: async () => {
      // HB-1133: the password manager is offered the pair that was sent and answered, not what the fields hold when the answer comes.
      const account = await (await fetch('/v1/account')).json();
      const realFetch = window.__reply, hadCred = window.PasswordCredential, hadStore = navigator.credentials.store;
      const where = location.pathname + location.search + location.hash;
      const stored = [];
      let held = null, release = null;
      try {
        window.PasswordCredential = class { constructor(d) { Object.assign(this, d); } };
        navigator.credentials.store = async (c) => { stored.push([c.id, c.password]); };
        window.__intercept(['POST /v1/login', 'POST /v1/local-accounts/claim', 'POST /v1/local-accounts/bootstrap', 'POST /v1/local-accounts/recover-with-code'], async (input, init = {}) => {
          const url = String(typeof input === 'string' ? input : input.url);
          if (held && (init.method || 'GET').toUpperCase() === 'POST' && url.split('?')[0] === held.path) {
            const { reply } = held; held = null;
            await window.__heldReply((r) => { release = r; });
            return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          return realFetch(input, init);
        });
        // Sent with one pair, the fields edited while the answer waits, then answered.
        const run = async (what, path, reply, start, fields, want) => {
          for (const [id, v] of Object.entries(fields)) $(id).value = v[0];
          stored.length = 0; release = null; held = { path, reply };
          const going = start();
          await until(() => release);
          for (const [id, v] of Object.entries(fields)) $(id).value = v[1];
          release();
          await going;
          eq(what + ': the pair saved', stored, [want]);
        };
        await run('sign-in', '/v1/login', { ok: true }, acctSignIn,
          { loginUser: ['made-up-first', 'made-up-second'], loginAcctPw: ['first-made-up-pw', 'second-made-up-pw'] }, ['made-up-first', 'first-made-up-pw']);
        await run('invitation', '/v1/local-accounts/claim', { username: 'made-up-invited', id: account.ownerId }, acctClaimSubmit,
          { claimPw: ['first-made-up-pw', 'second-made-up-pw'] }, ['made-up-invited', 'first-made-up-pw']);
        await run('first account', '/v1/local-accounts/bootstrap', { id: account.ownerId }, acctBootstrap,
          { setupUser: ['made-up-owner', 'made-up-other'], setupPw: ['first-made-up-pw', 'second-made-up-pw'], setupCode: ['', ''] }, ['made-up-owner', 'first-made-up-pw']);
        await run('recovery code', '/v1/local-accounts/recover-with-code', { username: 'made-up-recovered', recoveryCode: 'MADE-UP-RECOVERY', ownerId: account.ownerId }, acctRecoverSubmit,
          { recUser: ['made-up-recovered', 'made-up-recovered'], recCode: ['MADE-UP-OLD', 'MADE-UP-OLD'], recPw: ['first-made-up-pw', 'second-made-up-pw'] }, ['made-up-recovered', 'first-made-up-pw']);
      } finally {
        window.__reply = realFetch;
        window.PasswordCredential = hadCred; navigator.credentials.store = hadStore;
        history.replaceState(null, '', where);
        for (const id of ['loginUser', 'loginAcctPw', 'claimPw', 'setupUser', 'setupPw', 'recUser', 'recCode', 'recPw']) $(id).value = '';
        if (recoveryDlg.open) recoveryDlg.close();
        if (loginDlg.open) loginDlg.close();
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
  });
