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
    claimLinkWhereSomeoneIsSignedIn: async () => {
      // HB-2153: the link's form is on the sign-in screen, which does not come up for someone signed in: the app opened as
      // them, and the person the link was sent to was told nothing.
      const url = location.href, config = { ...appConfig };
      const LINK = 'GET /v1/local-accounts/claim';
      const newPage = () => { // opened by the link: it does not know yet who is signed in, or whether anyone is
        history.replaceState(null, '', '?claim=madeup-link');
        pagePerson = null; pagePersonAway = pageSignedOut = false; setRequestOwner(null); claimLoaded = null; $('claimUser').value = '';
      };
      const openLink = async (link, answer = false) => {
        newPage();
        window.__answer = { 'GET /v1/config': [{ body: { ...config, authMode: 'accounts', localAccounts: true, signInRequired: false } }], [LINK]: [link], 'POST /v1/logout': [{ body: { ok: true } }] };
        window.__confirmAnswer = answer; window.__confirms = []; window.__calls.length = 0; $('toastBox').textContent = '';
        await startPageSession(); await sleep(50);
        return [window.__confirms, calls('POST', '/v1/logout').length, location.search, loginDlg.open];
      };
      const asks = (what) => [`This link lets sam choose a ${what}. This browser is signed in already. Sign out here, and use the link?`];
      try {
        window.__noReload = true;
        eq('No: still signed in, and the link is out of the address, so a reload does not ask again',
          await openLink({ body: { username: 'sam', reset: true, owner: false } }), [asks('new password'), 0, '', false]);
        eq('Yes: signed out, with the link kept for the page that loads next',
          await openLink({ body: { username: 'sam', reset: false, owner: false } }, true), [asks('password'), 1, '?claim=madeup-link', false]);
        eq('read once', calls('GET', /local-accounts\/claim/).length, 1);
        eq('a link that was used: nothing asked', await openLink({ status: 404, body: { error: 'That link has been used already, or it has expired.' } }, true), [[], 0, '', false]);
        eq('and why is said', $('toastBox').textContent, 'That link has been used already, or it has expired. You are still signed in here.');
        eq('one that is only for the private address stays where it can be copied', (await openLink({ status: 403, body: { error: 'Only at the private address.' } }))[2], '?claim=madeup-link');

        // Nobody signed in (the page that loads after a Yes), or a cookie whose session is over: the link's form at once, and no question.
        for (const signInRequired of [true, false]) {
          newPage();
          const nobody = { status: 401, body: { error: 'auth required' } };
          window.__answer = { 'GET /v1/config': [1, 2].map(() => ({ body: { ...config, authMode: 'accounts', localAccounts: true, signInRequired } })),
            'GET /v1/account': [nobody], 'GET /v1/agents': [nobody], [LINK]: [{ body: { username: 'sam', reset: true, owner: false } }] };
          window.__confirms = []; window.__calls.length = 0;
          await startPageSession(); await until(() => loginDlg.open && $('claimUser').value === 'sam');
          eq('the form is the link\'s', [$('acctClaim').style.display, $('acctLogin').style.display, $('claimLede').textContent], ['', 'none', 'Choose a new password for sam. Your old one stops working once you do.']);
          eq('nobody was asked, and the link was read once', [window.__confirms, calls('GET', /local-accounts\/claim/).length], [[], 1]);
          loginDlg.close();
        }
      } finally {
        history.replaceState(null, '', url);
        window.__noReload = false; window.__confirmAnswer = true;
        claimLoaded = null; $('claimUser').value = '';
        window.__answer = { 'GET /v1/config': [{ body: config }] };
        await loadConfig();
        if (loginDlg.open) loginDlg.close();
        await loadMyAccount();
        pageReloadWanted = false;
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
    codesForAnotherAccountAreSaid: async () => {
      loginReply();
      // HB-0523: one-time codes that answer, or wait, for an account other than the one this page is for now are not shown,
      // and are kept nowhere: not on the page, in the browser's storage, the console or a presentation put off for later.
      // Whoever is here is told which codes, and how to make new ones, and the page loads again only once that is closed.
      // Codes whose request was cut short by Settings closing go to their own person once a read made then says they are
      // still the one signed in: not when another tab signed out meanwhile, before this page's next read.
      const account = await (await fetch('/v1/account')).json();
      const realFetch = window.__reply, realCreate = navigator.credentials.create;
      const readAs = async (ownerId) => { window.__override['/v1/account'] = { ...account, ownerId }; await loadMyAccount(); };
      const slowly = (key, body) => window.__intercept(key, async () => {
        await sleep(300);
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      });
      const said = () => window.__confirms.at(-1) || '';
      const button = () => document.createElement('button');
      // Every place a code could be kept: the page, the browser's storage, what was written to the console.
      const logged = [], consoleWas = {};
      for (const k of ['log', 'info', 'warn', 'error', 'debug']) { consoleWas[k] = console[k]; console[k] = (...args) => { logged.push(args.map(String).join(' ')); consoleWas[k](...args); }; }
      // The page as it is (its markup and every field's value), not the scripts that carry this scenario's own text.
      const onPage = (code) => {
        const copy = document.documentElement.cloneNode(true);
        copy.querySelectorAll('script').forEach((el) => el.remove());
        return copy.outerHTML.includes(code) || [...document.querySelectorAll('input, textarea')].some((el) => el.value.includes(code));
      };
      const stored = () => [localStorage, sessionStorage].flatMap((st) => Object.keys(st).map((k) => k + '=' + st.getItem(k))).join('\n');
      const nowhere = (what, code) => ok(what + ': ' + code + ' is nowhere: ' + JSON.stringify([onPage(code), stored().includes(code), logged.filter((l) => l.includes(code)).map((l) => l.slice(0, 160)), pageSecretsAway.length]),
        !onPage(code) && !stored().includes(code) && !logged.some((l) => l.includes(code)) && pageSecretsAway.length === 0);
      let n = 0;
      const reloaded = async (what) => { await until(() => window.__reloads === n + 1, 3000).catch(() => {}); eq(what, window.__reloads, n + 1); n = window.__reloads; };
      try {
        // New backup codes, answering after another tab signed in as someone else. The notice is held open by hand: the
        // reload waits for it, and goes once it is closed.
        await readAs(account.ownerId); n = window.__reloads; pageReloadWanted = false;
        slowly('POST /v1/second-factor/backup-codes', { backupCodes: ['QQQQ-RRRR-SSSS'], ownerId: account.ownerId });
        window.__confirms = [];
        const making = sfNewBackupCodes(button());
        await sleep(50);
        window.__confirmByHand = true;
        await readAs('switched-person');
        await making;
        await until(() => $('confirmDlg').open);
        eq('backup codes: which, and how to make new ones', $('confirmText').textContent,
          'Backup codes were made for the account signed in here before, not this one, so they are not shown here. If they were not saved, sign in as that account and make new ones: Settings → You → Second factor → New backup codes. The new ones replace them.');
        ok('a notice: one button, no other', $('confirmNo').hidden && $('confirmYes').textContent === 'OK');
        await sleep(300);
        eq('the page does not load again while it is open', window.__reloads, n);
        ok('backup codes: not shown to the next account', !backupDlg.open);
        nowhere('backup codes', 'QQQQ-RRRR-SSSS');
        $('confirmYes').click();
        window.__confirmByHand = false;
        await reloaded('closed: the page loads again');
        // A passkey whose registration answers after another tab signed in as someone else: the same.
        await readAs(account.ownerId); n = window.__reloads; pageReloadWanted = false;
        window.__override['/v1/second-factor'] = { factors: [{ id: 'f1', kind: 'totp', createdAt: new Date().toISOString() }], backupCodes: 3, need: 'yes', ownerRights: false, methods: ['totp'], publicAddress: false, localAccount: true, passkeyAddress: 'https://box.example.com', passkeyHere: false };
        await openAiDlg('access');
        await until(() => !$('sfBox').hidden);
        navigator.credentials.create = async () => ({ response: { clientDataJSON: new Uint8Array([1]).buffer, attestationObject: new Uint8Array([2]).buffer } });
        window.__answer = { 'POST /v1/second-factor/passkey/options': [{ body: { challenge: 'AAAA', rp: { id: 'x', name: 'x' }, user: { id: 'AAAA', name: 'u', displayName: 'u' }, pubKeyCredParams: [], timeout: 1000, attestation: 'none', authenticatorSelection: {}, excludeCredentials: [] } }] };
        slowly('POST /v1/second-factor/passkey', { ok: true, label: 'L', backupCodes: ['PPPP-KKKK-LLLL'], ownerId: account.ownerId });
        window.__confirms = [];
        const registering = sfAddPasskey($('sfAddPasskeyBtn'));
        await sleep(100);
        await readAs('switched-person');
        await registering;
        ok('a passkey\'s codes: not shown to the next account', !backupDlg.open);
        await until(() => said(), 3000).catch(() => {});
        ok('a passkey\'s codes: said: ' + said(), said().startsWith('Backup codes were made for the account signed in here before'));
        nowhere('a passkey\'s codes', 'PPPP-KKKK-LLLL');
        window.__answer = {};
        await reloaded('then the page loads again');
        // A new recovery code, the same way.
        await readAs(account.ownerId); n = window.__reloads; pageReloadWanted = false;
        await openAiDlg('access');
        slowly('POST /v1/local-accounts/me/recovery-code', { recoveryCode: 'MADE-UP-RECOVERY-ONE', ownerId: account.ownerId });
        window.__confirms = [];
        const recovering = newRecoveryCode(button());
        await sleep(50);
        await readAs('switched-person');
        await recovering;
        await until(() => said(), 3000).catch(() => {});
        ok('a recovery code: not shown to the next account', !recoveryDlg.open);
        eq('a recovery code: said, and how to make a new one', said(),
          'A recovery code was made for the account signed in here before, not this one, so it is not shown here. If it was not saved, sign in as that account and make a new one: Settings → You → Recovery code. The new one replaces it.');
        nowhere('a recovery code', 'MADE-UP-RECOVERY-ONE');
        await reloaded('then the page loads again');
        // Codes on the screen when the session ended, and the next sign-in is someone else's.
        await readAs(account.ownerId); n = window.__reloads; pageReloadWanted = false;
        const shown = showBackupCodes(['AAAA-BBBB-CCCC'], account.ownerId);
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = {};
        window.__confirms = [];
        window.__override['/v1/account'] = { ...account, ownerId: 'next-person' };
        $('loginUser').value = 'made-up-user'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        await shown;
        await until(() => said(), 3000).catch(() => {});
        ok('put away at the end of a session: not shown to the next account', !backupDlg.open);
        ok('put away at the end of a session: said: ' + said(), said().startsWith('Backup codes were made for the account signed in here before'));
        nowhere('put away at the end of a session', 'AAAA-BBBB-CCCC');
        await reloaded('then the page loads again');
        // Settings closed while a recovery code was made, and another tab signed out before this page read again: the code
        // is not shown on the page's old idea of who is here. The read made for it finds the session gone: it waits behind
        // the sign-in, and is its person's when they sign in again.
        await readAs(account.ownerId); n = window.__reloads; pageReloadWanted = false;
        await openAiDlg('access');
        slowly('POST /v1/local-accounts/me/recovery-code', { recoveryCode: 'MADE-UP-RECOVERY-TWO', ownerId: account.ownerId });
        const signedOutMeanwhile = newRecoveryCode(button());
        await sleep(50);
        aiDlg.close();
        window.__answer = { 'GET /v1/account': [{ status: 401, body: { error: 'auth required' } }] };
        await until(() => loginDlg.open, 3000).catch(() => {});
        ok('signed out in another tab meanwhile: the sign-in, not the code', loginDlg.open && !recoveryDlg.open);
        ok('the code is not on the page meanwhile', !onPage('MADE-UP-RECOVERY-TWO'));
        window.__answer = {};
        window.__override['/v1/account'] = account;
        $('loginUser').value = 'made-up-user'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        await until(() => recoveryDlg.open, 3000).catch(() => {});
        ok('signed in again as its person: shown to them', recoveryDlg.open && $('recoveryCode').textContent === 'MADE-UP-RECOVERY-TWO');
        closeRecoveryCode(); await signedOutMeanwhile;
        // The same person, who closed Settings while the request was out: theirs, shown, after a read says they are here.
        await readAs(account.ownerId); n = window.__reloads; pageReloadWanted = false;
        await openAiDlg('access');
        slowly('POST /v1/local-accounts/me/recovery-code', { recoveryCode: 'MADE-UP-RECOVERY', ownerId: account.ownerId });
        const reads = calls('GET', '/v1/account').length;
        const own = newRecoveryCode(button());
        await sleep(50);
        aiDlg.close();
        await until(() => recoveryDlg.open, 3000).catch(() => {});
        ok('Settings closed by its own person: the code is shown to them', recoveryDlg.open && $('recoveryCode').textContent === 'MADE-UP-RECOVERY');
        ok('after a read made for it', calls('GET', '/v1/account').length > reads);
        closeRecoveryCode(); await own;
        // An authenticator app confirmed as Settings closed, and another tab signed out before this page read again: its
        // backup codes wait behind the sign-in in the same way, and are its person's when they sign in again.
        window.__override['/v1/second-factor'] = { factors: [], backupCodes: 0, need: 'missing', ownerRights: false, methods: [], publicAddress: false, localAccount: true, passkeyAddress: 'https://box.example.com', passkeyHere: false };
        const madeUpKey = ['GEZDGNBV', 'GY3TQOJQ'].join('').repeat(2); // RFC 6238's seed in base32, split for secret scanners
        const startApp = async () => {
          await openAiDlg('access');
          await until(() => !$('sfBox').hidden);
          window.__answer = { 'POST /v1/second-factor/totp': [{ body: { id: 'sf-8', secret: madeUpKey, uri: 'otpauth://totp/x', qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg>' } }] };
          $('sfCurPw').value = 'made-up';
          $('sfAddTotpBtn').click();
          await until(() => !$('sfTotpBox').hidden);
          window.__answer = {};
          $('sfTotpCode').value = '123456';
        };
        await startApp();
        slowly('POST /v1/second-factor/totp/confirm', { ok: true, backupCodes: ['WWWW-XXXX-YYYY'], ownerId: account.ownerId });
        const appSignedOut = sfConfirmTotp();
        await sleep(50);
        aiDlg.close();
        window.__answer = { 'GET /v1/account': [{ status: 401, body: { error: 'auth required' } }] };
        await until(() => loginDlg.open, 3000).catch(() => {});
        ok('an app\'s codes, signed out in another tab meanwhile: the sign-in, not the codes', loginDlg.open && !backupDlg.open && !onPage('WWWW-XXXX-YYYY'));
        window.__answer = {};
        $('loginUser').value = 'made-up-user'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
        await until(() => backupDlg.open, 3000).catch(() => {});
        ok('signed in again as its person: its codes shown to them', backupDlg.open && /WWWW-XXXX-YYYY/.test($('backupCodes').textContent));
        closeBackupCodes(); await appSignedOut;
        // An authenticator app confirmed, the same way, by its person still here: its backup codes are shown to them.
        await readAs(account.ownerId); n = window.__reloads; pageReloadWanted = false;
        await startApp();
        slowly('POST /v1/second-factor/totp/confirm', { ok: true, backupCodes: ['TTTT-UUUU-VVVV'], ownerId: account.ownerId });
        const confirming = sfConfirmTotp();
        await sleep(50);
        aiDlg.close();
        await until(() => backupDlg.open, 3000).catch(() => {});
        ok('an app confirmed as Settings closed: its codes are shown to its person', backupDlg.open && /TTTT-UUUU-VVVV/.test($('backupCodes').textContent));
        closeBackupCodes(); await confirming;
        eq('and the page stays', window.__reloads, n);
      } finally {
        for (const k of Object.keys(consoleWas)) console[k] = consoleWas[k];
        navigator.credentials.create = realCreate;
        window.__confirmByHand = false;
        if ($('confirmDlg').open) $('confirmYes').click();
        window.__reply = realFetch;
        window.__answer = {};
        window.__override['/v1/account'] = account;
        delete window.__override['/v1/second-factor'];
        if (backupDlg.open) closeBackupCodes();
        if (recoveryDlg.open) closeRecoveryCode();
        if (aiDlg.open) aiDlg.close();
        if (loginDlg.open) loginDlg.close();
        sfCloseTotp();
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
    codesShownNewestOnly: async () => {
      loginReply();
      // HB-1971: of one person's one-time codes of a kind kept for later, only the newest is shown when they are back,
      // whatever order they were kept in; each made since replaced the one before, so an older one no longer works. What
      // waited on an older one (a request's turn, a step that goes on once its codes are read) goes on with the newest,
      // once that is closed, and never waits for ever.
      const account = await (await fetch('/v1/account')).json(), me = account.ownerId;
      const readAs = async (ownerId) => { window.__override['/v1/account'] = { ...account, ownerId }; await loadMyAccount(); };
      const button = () => document.createElement('button');
      const settled = (p) => { let done = false; p.then(() => { done = true; }); return () => done; };
      const signOutAtNextRead = () => { window.__answer = { 'GET /v1/account': [{ status: 401, body: { error: 'auth required' } }] }; };
      const signInAgain = async () => {
        window.__answer = {}; window.__override['/v1/account'] = account;
        $('loginUser').value = 'made-up-user'; $('loginAcctPw').value = 'made-up';
        await acctSignIn();
      };
      // One answer held until the scenario lets it go: the request is out, and its answer comes when told.
      const holdOnce = (key, body) => {
        const real = window.__reply;
        let armed = true, release, asked;
        const came = new Promise((r) => { asked = r; });
        window.__intercept(key, (input, init) => {
          if (!armed) return real(input, init);
          armed = false;
          return window.__heldReply((resolve) => {
            release = () => resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
            asked();
          });
        });
        return { came, answer: () => release() };
      };
      // A real answer held until the scenario lets it go.
      const holdRealOnce = (key) => {
        const real = window.__reply;
        let armed = true, release, asked;
        const came = new Promise((r) => { asked = r; });
        window.__intercept(key, (input, init) => {
          if (!armed) return real(input, init);
          armed = false;
          return window.__heldReply((resolve, reject) => { release = () => real(input, init).then(resolve, reject); asked(); });
        });
        return { came, release: () => release() };
      };
      const realFetch = window.__reply;
      try {
        // Two sets of backup codes kept while signed out: the newer are shown at the next sign-in, the older never.
        await readAs(me); pageReloadWanted = false;
        signOutAtNextRead();
        const older = settled(sfKeepIssuedCodes({ backupCodes: ['OLDA-OLDB-OLDC'], ownerId: me }));
        await until(() => loginDlg.open);
        const newer = settled(sfKeepIssuedCodes({ backupCodes: ['NEWA-NEWB-NEWC'], ownerId: me }));
        eq('one set kept, not two', pageSecretsAway.length, 1);
        await signInAgain();
        await until(() => backupDlg.open);
        eq('the newer codes are shown', $('backupCodes').textContent, 'NEWA-NEWB-NEWC');
        ok('the older wait with them until they are read', !older() && !newer());
        closeBackupCodes();
        await until(() => older() && newer());
        ok('both settled, nothing left waiting', !backupDlg.open && pageSecretsAway.length === 0);
        // Reversed: a recovery code on the screen when the session ended is kept after a newer one, whose answer came
        // after Settings closed and was kept first. The newer is shown, and the request that made it is done with.
        await readAs(me); pageReloadWanted = false;
        await openAiDlg('access');
        const onScreen = settled(showRecoveryCode('MADE-UP-OLDER-CODE', '', me));
        await until(() => recoveryDlg.open);
        const held = holdOnce('POST /v1/local-accounts/me/recovery-code', { recoveryCode: 'MADE-UP-NEWER-CODE', ownerId: me });
        const made = settled(newRecoveryCode(button()));
        await held.came;
        aiDlg.close();
        signOutAtNextRead();
        held.answer();
        await until(() => loginDlg.open);
        ok('signed out: the sign-in, and no code on the screen', !recoveryDlg.open && $('recoveryCode').textContent === '');
        eq('one code kept, not two', pageSecretsAway.length, 1);
        await signInAgain();
        await until(() => recoveryDlg.open);
        eq('the newer code is the one shown', $('recoveryCode').textContent, 'MADE-UP-NEWER-CODE');
        closeRecoveryCode();
        await until(() => onScreen() && made());
        ok('the older presentation and the request both settled', !recoveryDlg.open && pageSecretsAway.length === 0);
        // A sign-in with a recovery code brings a new one while an older one waits. The new one is the newest from its
        // answer on: while the sign-in reads the fleet, the older is not on the screen, and what waited on it goes on.
        await readAs(me); pageReloadWanted = false;
        const waiting = settled(showRecoveryCode('MADE-UP-WAITING-CODE', '', me));
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = { 'POST /v1/local-accounts/recover-with-code': [{ body: { ok: true, username: 'made-up-user', recoveryCode: 'MADE-UP-FRESH-CODE', ownerId: me } }] };
        window.__override['/v1/account'] = account;
        const fleet = holdRealOnce('GET /v1/agents');
        $('recUser').value = 'made-up-user'; $('recCode').value = 'MADE-UP-WAITING-CODE'; $('recPw').value = 'made-up-new';
        const recovering = acctRecoverSubmit();
        await fleet.came;
        ok('while the sign-in reads the fleet, the used-up code is not on the screen: ' + $('recoveryCode').textContent,
          !(recoveryDlg.open && $('recoveryCode').textContent === 'MADE-UP-WAITING-CODE'));
        await until(() => waiting());
        ok('and what waited on it went on', !pageSecretsAway.some((x) => x.issued.key === `codes recovery ${me}` && !x.issued.ok()));
        fleet.release();
        await recovering;
        window.__answer = {};
        await until(() => recoveryDlg.open);
        eq('the code the sign-in brought is shown', $('recoveryCode').textContent, 'MADE-UP-FRESH-CODE');
        closeRecoveryCode();
        ok('settled, nothing left waiting', !recoveryDlg.open && pageSecretsAway.length === 0);
      } finally {
        window.__reply = realFetch;
        window.__answer = {};
        window.__override['/v1/account'] = account;
        if (backupDlg.open) closeBackupCodes();
        if (recoveryDlg.open) closeRecoveryCode();
        if (aiDlg.open) aiDlg.close();
        if (loginDlg.open) loginDlg.close();
        hideRecoverForm();
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
    lateCodeServedByTheNextPoll: async () => {
      loginReply();
      // HB-1971 review: a recovery code that answered after Settings closed waits for a read that names its person. When
      // the one read made for it fails, the next ordinary poll that reads them gives it back, and the next request for a
      // code, which waits for this one to be shown, is sent.
      const account = await (await fetch('/v1/account')).json(), me = account.ownerId;
      const settled = (p) => { let done = false; p.then(() => { done = true; }); return () => done; };
      const button = () => document.createElement('button');
      const realFetch = window.__reply;
      try {
        window.__override['/v1/account'] = account; await loadMyAccount(); pageReloadWanted = false;
        await openAiDlg('access');
        let release, asked;
        const came = new Promise((r) => { asked = r; });
        window.__intercept('POST /v1/local-accounts/me/recovery-code', () => window.__heldReply((resolve) => {
          release = () => resolve(new Response(JSON.stringify({ recoveryCode: 'MADE-UP-LATE-CODE', ownerId: me }), { status: 200, headers: { 'content-type': 'application/json' } }));
          asked();
        }));
        const first = settled(newRecoveryCode(button()));
        await came;
        aiDlg.close();
        window.__reply = realFetch;
        // The read made for the late code fails once.
        const failing = [{ status: 500, body: { error: 'made-up failure' } }];
        window.__answer = { 'GET /v1/account': failing };
        release();
        await until(() => failing.length === 0);
        await until(() => pageSecretsAway.length === 1);
        ok('kept, not shown, after the failed read', !recoveryDlg.open && !first());
        window.__answer = {};
        // The fleet's ordinary poll reads the same person: the code is theirs.
        await refresh(false);
        await until(() => recoveryDlg.open);
        eq('the next poll shows it', $('recoveryCode').textContent, 'MADE-UP-LATE-CODE');
        closeRecoveryCode();
        await until(() => first());
        // The next request for a code goes out.
        window.__answer = { 'POST /v1/local-accounts/me/recovery-code': [{ body: { recoveryCode: 'MADE-UP-NEXT-CODE', ownerId: me } }] };
        await openAiDlg('access');
        const second = settled(newRecoveryCode(button()));
        await until(() => calls('POST', '/v1/local-accounts/me/recovery-code').length === 2);
        await until(() => recoveryDlg.open);
        eq('and its code is shown', $('recoveryCode').textContent, 'MADE-UP-NEXT-CODE');
        closeRecoveryCode();
        await until(() => second());
      } finally {
        window.__reply = realFetch;
        window.__answer = {};
        window.__override['/v1/account'] = account;
        if (recoveryDlg.open) closeRecoveryCode();
        if (aiDlg.open) aiDlg.close();
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
    familyCodeAfterSettingsClosed: async () => {
      loginReply();
      // HB-1972: Settings closed while family accounts were being turned on. The switch went through, and the recovery
      // code it brought is the new account's only one: it is kept for that account's own id, and shown once it signs in.
      // The shared password's owner who asked is "dev-owner" on every install with a shared password, so a read naming it
      // (this install, or another one answering at the same address) shows nothing and lets nothing go (review of S67).
      // A read naming anyone else gets a notice, without the code, of where to make a new one. The answer is held for
      // from the request's sending, so a reload for the new account waits for it; and the code is in no browser storage
      // and no console line.
      const account = await (await fetch('/v1/account')).json();
      const readAs = async (ownerId) => { window.__override['/v1/account'] = { ...account, ownerId }; await loadMyAccount(); };
      const settled = (p) => { let done = false; p.then(() => { done = true; }); return () => done; };
      const tasks = async (k = 3) => { for (let i = 0; i < k; i++) await new Promise((r) => setTimeout(r, 0)); };
      // Every console line the page writes meanwhile.
      const logged = [], methods = ['log', 'info', 'warn', 'error', 'debug'];
      const realConsole = Object.fromEntries(methods.map((m) => [m, console[m]]));
      const text = (a) => { if (typeof a === 'string') return a; try { return JSON.stringify(a) ?? String(a); } catch { return String(a); } };
      for (const m of methods) console[m] = (...args) => { logged.push(args.map(text).join(' ')); realConsole[m].apply(console, args); };
      const stored = (st) => Array.from({ length: st.length }, (_, i) => `${st.key(i)}=${st.getItem(st.key(i))}`).join('\n');
      // The page as it is (its markup and every field's value), not the scripts that carry this scenario's own text.
      const onPage = (code) => {
        const copy = document.documentElement.cloneNode(true);
        copy.querySelectorAll('script').forEach((el) => el.remove());
        return copy.outerHTML.includes(code) || [...document.querySelectorAll('input, textarea')].some((el) => el.value.includes(code));
      };
      const keptElsewhere = (code) => stored(localStorage).includes(code) || stored(sessionStorage).includes(code) || logged.some((l) => l.includes(code));
      const noticeSaid = () => window.__confirms.some((t) => /recovery code/i.test(t));
      const answer = (code, restarting = true) => ({ ok: true, username: 'made-up-owner', adopted: 0, revokedCliTokens: 0, adoptionNotice: '', restarting, recoveryCode: code, ownerId: 'acct-made-up' });
      const holdOnce = (key, body) => {
        const real = window.__reply;
        let armed = true, release, asked;
        const came = new Promise((r) => { asked = r; });
        window.__intercept(key, (input, init) => {
          if (!armed) return real(input, init);
          armed = false;
          return window.__heldReply((resolve) => {
            release = () => resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
            asked();
          });
        });
        return { came, answer: () => release() };
      };
      // Turned on with Settings open, then Settings closed before the answer came.
      const switchWithSettingsClosed = async (code) => {
        await openAiDlg('access');
        $('famUser').value = 'made-up-owner'; $('famPw').value = 'made-up-password-1';
        const held = holdOnce('POST /v1/auth/family-accounts', answer(code));
        const switching = settled(turnOnFamilyAccounts(document.createElement('button')));
        await held.came;
        aiDlg.close();
        window.__confirms = [];
        return { held, switching };
      };
      // Hatchabot restarts into family accounts: the next read is refused, and the sign-in opens.
      const restarted = async () => {
        window.__answer = { 'GET /v1/account': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = {};
      };
      const signInAs = async (ownerId, username) => {
        window.__override['/v1/account'] = { ...account, ownerId };
        $('loginUser').value = username; $('loginAcctPw').value = 'made-up-password-1';
        await acctSignIn();
      };
      const realFetch = window.__reply, lede = $('recoveryLede').innerHTML;
      let n = window.__reloads;
      try {
        // The answer comes while this page still reads the shared owner: not shown to that id, and kept.
        await readAs('dev-owner'); pageReloadWanted = false; n = window.__reloads;
        let { held, switching } = await switchWithSettingsClosed('RCVR-CODE-MADE-UP2');
        const reads = calls('GET', '/v1/account').length;
        held.answer();
        await until(() => calls('GET', '/v1/account').length > reads);
        await tasks();
        ok('a read naming the shared owner does not show it', !recoveryDlg.open && !onPage('RCVR-CODE-MADE-UP2'));
        ok('nor lets it go: it waits for the new account', pageSecretsAway.length === 1 && pageSecretsAway[0].whose === 'acct-made-up' && !noticeSaid());
        // Another install at this address answers the same shared owner, at the fleet's next poll: still nothing.
        await refresh(false);
        await tasks();
        ok('another install\'s shared owner is not shown it either', !recoveryDlg.open && pageSecretsAway.length === 1 && !noticeSaid());
        // Restarted, and signed in with the new username: the code is theirs, and the page loads again once it is closed.
        await restarted();
        await signInAs('acct-made-up', 'made-up-owner');
        await until(() => recoveryDlg.open);
        eq('signed in as the new account: its code is shown', $('recoveryCode').textContent, 'RCVR-CODE-MADE-UP2');
        ok('its words say whom to sign in as: ' + $('recoveryLede').textContent, $('recoveryLede').textContent.includes('you sign in as "made-up-owner"'));
        eq('the page waits for it to be closed', window.__reloads, n);
        ok('the code is in no browser storage and no console line', !keptElsewhere('RCVR-CODE-MADE-UP2'));
        $('recoverySaved').click(); $('recoveryDone').click();
        await until(() => switching() && window.__reloads === n + 1);
        ok('nothing left waiting', pageSecretsAway.length === 0);

        // The page reads the new account before the answer comes: the reload for it waits for the answer, and its code.
        window.__override['/v1/account'] = account; await loadMyAccount();
        await readAs('dev-owner'); pageReloadWanted = false; n = window.__reloads;
        ({ held, switching } = await switchWithSettingsClosed('RCVR-CODE-MADE-UP3'));
        await restarted();
        await signInAs('acct-made-up', 'made-up-owner');
        await until(() => pageReloadWanted);
        await tasks();
        eq('the reload waits for the switch\'s answer', window.__reloads, n);
        held.answer();
        await until(() => recoveryDlg.open);
        eq('which brings the code, shown to the new account', $('recoveryCode').textContent, 'RCVR-CODE-MADE-UP3');
        eq('and the reload waits for it to be closed', window.__reloads, n);
        ok('the code is in no browser storage and no console line', !keptElsewhere('RCVR-CODE-MADE-UP3'));
        $('recoverySaved').click(); $('recoveryDone').click();
        await until(() => switching() && window.__reloads === n + 1);

        // Someone else signs in first: a notice of where to make a new one, never the code.
        window.__override['/v1/account'] = account; await loadMyAccount();
        await readAs('dev-owner'); pageReloadWanted = false; n = window.__reloads;
        ({ held, switching } = await switchWithSettingsClosed('RCVR-CODE-MADE-UP4'));
        window.__answer = { 'GET /v1/account': [{ status: 401, body: { error: 'auth required' } }] };
        held.answer();
        await until(() => loginDlg.open);
        window.__answer = {};
        window.__confirmByHand = true; // the notice is held open by hand: the reload waits for it
        await signInAs('someone-else', 'made-up-other');
        await until(() => $('confirmDlg').open);
        eq('a notice of where to make a new one', $('confirmText').textContent,
          'Family accounts are on. The new account\'s recovery code was not saved on this page, and it is not shown to the account signed in here now. If it was not saved, sign in with the username chosen when family accounts were turned on, and make a new one: Settings → You → Recovery code. The new one replaces it.');
        ok('and not the code, anywhere on the page, in storage or in the console', !recoveryDlg.open && !onPage('RCVR-CODE-MADE-UP4') && !keptElsewhere('RCVR-CODE-MADE-UP4'));
        await until(() => switching());
        $('confirmYes').click();
        window.__confirmByHand = false;
        await until(() => window.__reloads === n + 1);

        // Not supervised (restarting: false), Settings open: the code is shown to the owner who asked. The session ends
        // before it is saved, and the owner signs in again with the shared password, before the restart: the code is
        // neither shown to that id nor let go with words that cannot be followed yet. After the restart, it is the new
        // account's.
        window.__override['/v1/account'] = account; await loadMyAccount();
        await readAs('dev-owner'); pageReloadWanted = false; n = window.__reloads;
        await openAiDlg('access');
        $('famUser').value = 'made-up-owner'; $('famPw').value = 'made-up-password-1';
        window.__answer = { 'POST /v1/auth/family-accounts': [{ body: answer('RCVR-CODE-MADE-UP5', false) }] };
        switching = settled(turnOnFamilyAccounts(document.createElement('button')));
        await until(() => recoveryDlg.open);
        eq('shown in Settings to the owner who asked', $('recoveryCode').textContent, 'RCVR-CODE-MADE-UP5');
        window.__confirms = [];
        window.__answer = { 'GET /v1/agents': [{ status: 401, body: { error: 'auth required' } }] };
        await refresh(false);
        await until(() => loginDlg.open);
        window.__answer = {};
        ok('the session ended: the code left the screen, kept', !recoveryDlg.open && pageSecretsAway.length === 1);
        await signInAs('dev-owner', 'made-up-shared');
        await tasks();
        ok('signed in again as the shared owner: not shown, not let go, nothing said', !recoveryDlg.open && pageSecretsAway.length === 1 && !noticeSaid());
        await restarted();
        await signInAs('acct-made-up', 'made-up-owner');
        await until(() => recoveryDlg.open);
        eq('after the restart, the new account is shown it', $('recoveryCode').textContent, 'RCVR-CODE-MADE-UP5');
        ok('the code is in no browser storage and no console line', !keptElsewhere('RCVR-CODE-MADE-UP5'));
        $('recoverySaved').click(); $('recoveryDone').click();
        await until(() => switching() && window.__reloads === n + 1);
        ok('nothing left waiting', pageSecretsAway.length === 0);
      } finally {
        for (const m of methods) console[m] = realConsole[m];
        window.__reply = realFetch;
        window.__confirmByHand = false;
        if ($('confirmDlg').open) $('confirmYes').click();
        window.__answer = {};
        window.__override['/v1/account'] = account;
        $('recoveryLede').innerHTML = lede; $('famErr').textContent = ''; $('famPw').value = ''; $('famUser').value = '';
        if (recoveryDlg.open) closeRecoveryCode();
        if (aiDlg.open) aiDlg.close();
        if (loginDlg.open) loginDlg.close();
        await loadMyAccount();
        pageReloadWanted = false;
        await refresh(true);
      }
    },
  });
