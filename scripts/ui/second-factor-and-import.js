  Object.assign(T, {
    secondFactorEnrol: async () => {
      const none = { factors: [], backupCodes: 0, need: 'missing', ownerRights: true, methods: [], publicAddress: false, localAccount: true, passkeyAddress: 'https://box.example.com', passkeyHere: false };
      window.__override['/v1/second-factor'] = none;
      window.__override['/v1/public-access'] = { on: false, serving: false, safeguards: [], failing: [], invitedOnly: false };
      try {
        await openAiDlg('access');
        const box = await until(() => { const b = document.getElementById('sfBox'); return !b.hidden && b; });
        ok('it says the owner has none: ' + document.getElementById('sfStatus').textContent, document.getElementById('sfStatus').textContent.includes('You have none') && document.getElementById('sfStatus').textContent.includes('reachable from the internet'));
        ok('the current password is asked for (a local account)', !document.getElementById('sfPwRow').hidden);
        ok('a passkey is not offered away from its address, and says where', document.getElementById('sfAddPasskeyBtn').disabled && document.getElementById('sfAddPasskeyBtn').title.includes('https://box.example.com'));
        ok('no backup-code button before a factor exists', document.getElementById('sfBackupBtn').hidden);
        // A wrong password is shown, not swallowed.
        window.__answer = { 'POST /v1/second-factor/totp': [{ status: 401, body: { error: 'Current password is wrong.', needsPassword: true } }] };
        document.getElementById('sfCurPw').value = 'wrong';
        document.getElementById('sfAddTotpBtn').click();
        await until(() => document.getElementById('sfBoxErr').textContent.includes('Current password is wrong'));
        ok('no QR for a wrong password', document.getElementById('sfTotpBox').hidden);
        // The right one: the QR, the key, then a code. (The key is made up here: RFC 6238's test seed, in base32.)
        const madeUpKey = ['GEZDGNBV', 'GY3TQOJQ'].join('').repeat(2); // RFC 6238's seed in base32, split for secret scanners
        window.__answer = {
          'POST /v1/second-factor/totp': [{ body: { id: 'sf-1', secret: madeUpKey, uri: 'otpauth://totp/x', qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg>' } }],
          'POST /v1/second-factor/totp/confirm': [{ status: 401, body: { error: 'That code is not right.' } }, { body: { ok: true, backupCodes: ['AAAA-BBBB-CCCC', 'DDDD-EEEE-FFFF'] } }],
        };
        document.getElementById('sfCurPw').value = 'the-right-password';
        document.getElementById('sfAddTotpBtn').click();
        const start = await until(() => calls('POST', /\/v1\/second-factor\/totp$/)[1]);
        eq('the password is the proof', start.body, { current: 'the-right-password' });
        await until(() => !document.getElementById('sfTotpBox').hidden);
        ok('the QR is an image', !!document.querySelector('#sfTotpQr img[src^="data:image/svg+xml;base64,"]'));
        eq('the key, in groups of four', document.getElementById('sfTotpSecret').textContent, 'GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ');
        document.getElementById('sfTotpCode').value = '000000';
        document.getElementById('sfTotpConfirmBtn').click();
        await until(() => document.getElementById('sfBoxErr').textContent.includes('not right'));
        ok('a wrong code leaves the QR up', !document.getElementById('sfTotpBox').hidden);
        // A setup the server cancelled (a factor removed in another tab): no code can finish it, so the box goes and the reason stays (HB-0375).
        window.__answer['POST /v1/second-factor/totp/confirm'].unshift({ status: 409, body: { error: 'This setup was cancelled: your second factors changed since the code was shown. Add the app again.' } });
        document.getElementById('sfTotpCode').value = '111111';
        document.getElementById('sfTotpConfirmBtn').click();
        await until(() => document.getElementById('sfBoxErr').textContent.includes('setup was cancelled'));
        ok('a cancelled setup closes its box', document.getElementById('sfTotpBox').hidden);
        ok('and takes its secret off the page', document.getElementById('sfTotpSecret').textContent === '' && document.getElementById('sfTotpQr').innerHTML === '');
        window.__answer['POST /v1/second-factor/totp'] = [{ body: { id: 'sf-1', secret: madeUpKey, uri: 'otpauth://totp/x', qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg>' } }];
        document.getElementById('sfCurPw').value = 'the-right-password';
        document.getElementById('sfAddTotpBtn').click();
        await until(() => !document.getElementById('sfTotpBox').hidden);
        ok('starting again clears the reason', document.getElementById('sfBoxErr').textContent === '');
        window.__override['/v1/second-factor'] = { ...none, need: 'yes', methods: ['totp', 'backup'], backupCodes: 2, factors: [{ id: 'sf-1', kind: 'totp', createdAt: new Date().toISOString() }] };
        document.getElementById('sfTotpCode').value = '123456';
        document.getElementById('sfTotpConfirmBtn').click();
        await until(() => backupDlg.open);
        eq('the confirm', calls('POST', /\/totp\/confirm$/).pop().body, { id: 'sf-1', code: '123456' });
        ok('both backup codes are shown', document.getElementById('backupCodes').textContent.includes('AAAA-BBBB-CCCC') && document.getElementById('backupCodes').textContent.includes('DDDD-EEEE-FFFF'));
        ok('Done waits for "I have saved them"', document.getElementById('backupDone').disabled);
        document.getElementById('backupSaved').click();
        document.getElementById('backupDone').click();
        await until(() => !backupDlg.open && document.getElementById('sfList').textContent.includes('Authenticator app'));
        ok('the codes are gone from the page', document.getElementById('backupCodes').textContent === '');
        ok('the password box is cleared', document.getElementById('sfCurPw').value === '');
        ok('the secret is gone from the page', document.getElementById('sfTotpSecret').textContent === '' && document.getElementById('sfTotpBox').hidden);
        ok('backup codes can now be remade', !document.getElementById('sfBackupBtn').hidden);
        ok('it says how many are left', document.getElementById('sfStatus').textContent.includes('2 backup codes left'));
        window.__answer['DELETE /v1/second-factor/sf-1'] = [{ body: { ok: true } }];
        window.__answer['DELETE /v1/second-factor/sf-2'] = [{ body: { ok: true } }];
        // Removing asks first, and sends the proof.
        window.__confirmAnswer = false;
        document.querySelector('#sfList .sfRemove').click(); await sleep(150);
        eq('declined: nothing removed', calls('DELETE', /\/v1\/second-factor\//).length, 0);
        window.__confirmAnswer = true;
        document.getElementById('sfCurPw').value = 'the-right-password';
        document.querySelector('#sfList .sfRemove').click();
        const del = await until(() => calls('DELETE', /\/v1\/second-factor\/sf-1$/)[0]);
        eq('the removal carries the password', del.body, { current: 'the-right-password' });
        await until(() => document.getElementById('toastBox').textContent === 'Removed');
        // An app still being added when a factor is removed: the server cancelled it, so its box closes and says so (HB-0375).
        window.__override['/v1/second-factor'] = { ...none, need: 'yes', methods: ['totp', 'backup'], backupCodes: 2, factors: [{ id: 'sf-1', kind: 'totp', createdAt: new Date().toISOString() }, { id: 'sf-2', kind: 'passkey', label: 'A key', createdAt: new Date().toISOString() }] };
        await loadSecondFactor();
        window.__answer['POST /v1/second-factor/totp'] = [{ body: { id: 'sf-3', secret: madeUpKey, uri: 'otpauth://totp/x', qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></svg>' } }];
        document.getElementById('sfCurPw').value = 'the-right-password';
        document.getElementById('sfAddTotpBtn').click();
        await until(() => !document.getElementById('sfTotpBox').hidden);
        document.getElementById('sfTotpCode').value = '222';
        document.getElementById('sfCurPw').value = 'the-right-password';
        document.querySelector('#sfList .sfRemove[data-id="sf-2"]').click();
        await until(() => calls('DELETE', /\/v1\/second-factor\/sf-2$/)[0]);
        await until(() => document.getElementById('sfTotpBox').hidden);
        ok('removing a factor closes the box of an app being added', document.getElementById('sfTotpSecret').textContent === '' && document.getElementById('sfTotpQr').innerHTML === '' && document.getElementById('sfTotpCode').value === '');
        ok('and says the setup was cancelled: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('cancelled the authenticator app'));
      } finally {
        delete window.__override['/v1/second-factor']; delete window.__override['/v1/public-access'];
        window.__answer = {}; window.__confirmAnswer = true;
        if (backupDlg.open) closeBackupCodes();
        if (aiDlg.open) aiDlg.close();
      }
    },
    reachSwitch: async () => {
      const guards = (invited) => [
        { id: 'auth-mode', letter: 'a', title: 'A sign-in per person', ok: true, detail: 'ok' },
        { id: 'second-factor', letter: 'b', title: 'A second factor for everyone with owner rights', ok: true, detail: 'ok' },
        { id: 'invited-only', letter: 'c', title: 'Only invited people', ok: invited, detail: invited ? 'ok' : 'The "Only invited people" switch is off.', fix: invited ? undefined : 'Turn it on.' },
        { id: 'auto-upgrade', letter: 'i', title: 'Automatic upgrades on the stable channel', ok: true, detail: 'ok' },
      ];
      const off = (invited, guests = false) => ({ on: false, serving: false, url: null, invitedOnly: invited, safeguards: guards(invited), failing: invited ? [] : ['invited-only'], confirmText: 'This makes your sign-in page reachable from the internet.',
        guestsWithoutSecondFactor: guests, guestsConfirmText: 'This lets chat-only guests use the public address with their password alone.',
        withoutSecondFactor: [{ name: 'sam', chatOnlyGuest: false }, { name: 'gran', chatOnlyGuest: true }] });
      const on = { on: true, serving: true, url: 'https://box.example.com:8443', invitedOnly: true, safeguards: guards(true), failing: [], turnedOn: true };
      const savedConfig = appConfig;
      window.__override['/v1/public-access'] = off(false);
      window.__override['/v1/second-factor'] = { factors: [], backupCodes: 0, need: 'no', methods: [], localAccount: false, passkeyAddress: null, passkeyHere: false };
      const before = window.__calls.length;
      try {
        await openAiDlg('access');
        await until(() => !document.getElementById('reachBox').hidden && document.querySelectorAll('.reachCheck').length === 4);
        ok('it starts off, and says so', document.getElementById('reachStatus').textContent.startsWith('Off.'));
        const row = document.querySelector('.reachCheck[data-id="invited-only"]');
        ok('the missing safeguard is marked, with why: ' + row.textContent, row.dataset.ok === '0' && row.textContent.includes('✗') && row.textContent.includes('switch is off'));
        eq('the others are ticked', [...document.querySelectorAll('.reachCheck[data-ok="1"]')].length, 3);
        ok('it cannot be turned on while a safeguard is off', document.getElementById('reachOnBtn').disabled);
        ok('no address and no Off button while off', document.getElementById('reachAddress').hidden && document.getElementById('reachOffBtn').hidden);
        // The "Only invited people" switch.
        window.__answer = { 'POST /v1/public-access/invited-only': [{ body: off(true) }] };
        document.getElementById('reachInvited').click();
        const inv = await until(() => calls('POST', /\/v1\/public-access\/invited-only$/)[0]);
        eq('the switch', inv.body, { on: true });
        await until(() => !document.getElementById('reachOnBtn').disabled);
        // Who has no second factor yet is named, with what to do about it.
        const none = document.getElementById('reachNoFactor');
        ok('people without a second factor are named: ' + none.textContent, !none.hidden && none.textContent.includes('sam, gran') && none.textContent.includes('reset link'));
        // The guest switch: off, with a plain warning; turning it on asks first; a "no" changes nothing.
        const guests = document.getElementById('reachGuests');
        ok('guests are not exempt unless the owner says so', !guests.checked);
        ok('the warning is plain: ' + document.getElementById('reachGuestsWarn').textContent, document.getElementById('reachGuestsWarn').textContent.includes('password alone') && document.getElementById('reachGuestsWarn').textContent.includes('anyone on the internet'));
        window.__confirmAnswer = false; window.__confirms.length = 0;
        guests.click(); await sleep(150);
        ok('it asks first: ' + window.__confirms[0], (window.__confirms[0] || '').includes('password alone') && window.__confirms[0].includes('Everyone else'));
        ok('declined: unticked, nothing sent', !guests.checked && calls('POST', /\/v1\/public-access\/guests$/).length === 0);
        window.__confirmAnswer = true;
        window.__answer = { 'POST /v1/public-access/guests': [{ body: off(true, true) }, { body: off(true, false) }] };
        guests.click();
        const g = await until(() => calls('POST', /\/v1\/public-access\/guests$/)[0]);
        eq('the guest switch, confirmed', g.body, { on: true, confirm: true });
        await until(() => none.textContent.includes('Let in with a password alone'));
        ok('it says who is let in, and who is still stopped: ' + none.textContent, /No second factor yet:\s*sam\./.test(none.textContent) && /chat only\):\s*gran\./.test(none.textContent));
        guests.click(); // off again: no question for tightening
        await until(() => calls('POST', /\/v1\/public-access\/guests$/).length === 2);
        eq('off again', calls('POST', /\/v1\/public-access\/guests$/)[1].body.on, false);
        await until(() => !none.textContent.includes('Let in with a password alone'));
        // Turning it on asks first, in plain words; a "no" does nothing.
        window.__confirmAnswer = false; window.__confirms.length = 0;
        document.getElementById('reachOnBtn').click(); await sleep(150);
        ok('the question says what it does: ' + window.__confirms[0], (window.__confirms[0] || '').includes('This makes your sign-in page reachable from the internet.') && window.__confirms[0].includes('Anyone on the internet'));
        eq('declined: nothing asked of the server', calls('POST', /\/v1\/public-access\/on$/).length, 0);
        // The server refuses and says why: shown, with Tailscale's link.
        window.__confirmAnswer = true;
        window.__answer = { 'POST /v1/public-access/on': [
          { status: 409, body: { error: 'Tailscale Funnel is not ready: This machine is not allowed to use Funnel yet.', missing: [{ what: 'This machine is not allowed to use Funnel yet.', fix: 'Add the funnel node attribute.' }], link: 'https://login.tailscale.com/f/funnel?node=abc' } },
          { body: on } ] };
        document.getElementById('reachOnBtn').click();
        await until(() => document.getElementById('reachErr').textContent.includes('not allowed to use Funnel'));
        ok('Tailscale\'s link is offered', !!document.querySelector('#reachErr a[href="https://login.tailscale.com/f/funnel?node=abc"]'));
        ok('still off', document.getElementById('reachStatus').textContent.startsWith('Off.'));
        // And then it works.
        window.__override['/v1/public-access'] = on;
        document.getElementById('reachOnBtn').click();
        await until(() => document.getElementById('reachStatus').textContent.startsWith('On.'));
        eq('the request confirms', calls('POST', /\/v1\/public-access\/on$/).pop().body, { confirm: true });
        ok('the address is shown: ' + document.getElementById('reachAddress').textContent, !document.getElementById('reachAddress').hidden && document.getElementById('reachAddress').textContent.includes('https://box.example.com:8443'));
        ok('with its QR code', !!document.querySelector('#reachAddress img[src^="/v1/public-access/qr.svg"]'));
        const copy = document.querySelector('#reachAddress button');
        ok('Copy reads the address from a data attribute, not from a script string', copy.dataset.copy === 'https://box.example.com:8443' && copy.getAttribute('data-on-click') === 'copyAndSay' && !(copy.getAttribute('data-on-click-args') || '').includes('box.example.com'));
        ok('On is replaced by Off', document.getElementById('reachOnBtn').hidden && !document.getElementById('reachOffBtn').hidden);
        ok('the invited-only switch is locked while on', document.getElementById('reachInvited').disabled);
        // The record, with a sign-out for whoever signed in.
        window.__override['/v1/security/log'] = { entries: [
          { id: 2, at: new Date().toISOString(), kind: 'public.signin', ownerId: 'acct-9', who: 'sam', detail: { from: '203.0.113.7', device: 'Chrome on Android', newDevice: true } },
          { id: 1, at: new Date().toISOString(), kind: 'public.on', who: 'casey', detail: { url: 'https://box.example.com:8443' } } ] };
        document.getElementById('reachLogBtn').click();
        const out = await until(() => byText('#reachLog button', 'Sign out everywhere'));
        ok('the record reads in plain words: ' + document.getElementById('reachLog').textContent, document.getElementById('reachLog').textContent.includes('Signed in') && document.getElementById('reachLog').textContent.includes('Chrome on Android') && document.getElementById('reachLog').textContent.includes('Public access turned on'));
        window.__answer['POST /v1/security/sign-out/acct-9'] = [{ body: { ok: true, cliTokens: 0 } }];
        out.click();
        await until(() => calls('POST', /\/v1\/security\/sign-out\/acct-9$/)[0]);
        // Off asks too, then undoes it.
        window.__override['/v1/public-access'] = off(true);
        window.__confirms.length = 0;
        window.__answer['POST /v1/public-access/off'] = [{ body: { on: false, serving: false } }];
        document.getElementById('reachOffBtn').click();
        await until(() => calls('POST', /\/v1\/public-access\/off$/)[0]);
        ok('off asked first', (window.__confirms[0] || '').includes('Turn off public access?'));
        await until(() => document.getElementById('reachStatus').textContent.startsWith('Off.') && document.getElementById('reachAddress').hidden);
        // At the public address itself the switch is not offered at all.
        appConfig = { ...appConfig, publicAddress: true };
        await loadReach();
        ok('hidden at the public address', document.getElementById('reachBox').hidden);
        void before;
      } finally {
        appConfig = savedConfig;
        for (const k of ['/v1/public-access', '/v1/second-factor', '/v1/security/log']) delete window.__override[k];
        window.__answer = {}; window.__confirmAnswer = true;
        if (aiDlg.open) aiDlg.close();
      }
    },
    secondFactorMissing: async () => {
      // At the public address with a password and no second factor, and no link behind the sign-in: told plainly, once.
      const block = document.getElementById('sfBlock');
      const text = 'This Hatchabot asks for a second factor at the public address, and your account has none yet. Ask whoever runs this Hatchabot for a reset link and add one right after using it, or add one at the private address (Settings → You → Second factor).';
      try {
        window.__answer = {
          'POST /v1/second-factor/totp': [{ status: 403, body: { error: 'Your password alone cannot add your first second factor at this address.', secondFactor: 'enrol-link' } }],
          'GET /v1/hosts': [{ status: 403, body: { error: text, secondFactor: 'enrol-link' } }, { status: 403, body: { error: 'again', secondFactor: 'enrol-link' } }],
        };
        ok('nothing shown before', block.hidden);
        await api('/v1/second-factor/totp', { method: 'POST', body: {} }).catch(() => {});
        ok('the enrolment form\'s own refusal stays in the form', block.hidden);
        const failed = await api('/v1/hosts').then(() => '', (e) => e.message);
        eq('the call fails with the reason', failed, text);
        ok('and the page says what to do: ' + block.textContent, !block.hidden && block.textContent.includes('reset link') && block.textContent.includes('private address'));
        ok('with a way out', !!byText('#sfBlock button', 'Sign out'));
        await api('/v1/hosts').catch(() => {});
        ok('said once, not replaced by every later refusal', block.textContent.includes('reset link') && !block.textContent.includes('again'));
      } finally {
        window.__answer = {};
        block.hidden = true; block.innerHTML = '';
      }
    },
    passwordChangeNeedsFactor: async () => {
      // HB-0453: at the public address with no second factor, Settings → You explains instead of offering a form the gate refuses.
      const was = { authMode: appConfig.authMode };
      const words = 'Your account has no second factor, so its password cannot be changed at this address: whoever had only your password could otherwise lock you out. Change it at the private address (at home), or ask whoever runs this Hatchabot for a reset link.';
      const base = { factors: [], backupCodes: 0, need: 'missing', ownerRights: false, methods: [], localAccount: true, passkeyAddress: 'https://box.example.com', passkeyHere: false };
      window.__override['/v1/local-accounts/me'] = { id: 'la-2', username: 'sam', hostOwner: false };
      window.__override['/v1/public-access'] = { on: true, serving: true, safeguards: [], failing: [], invitedOnly: false };
      try {
        appConfig.authMode = 'accounts';
        window.__override['/v1/second-factor'] = { ...base, publicAddress: true, passwordRefused: words };
        await openAiDlg('access');
        await until(() => !document.getElementById('acctSelf').hidden && !document.getElementById('acctPwRefused').hidden);
        ok('the form is not offered', document.getElementById('acctPwForm').hidden);
        eq('the page says what to do instead', document.getElementById('acctPwRefused').textContent, words);
        ok('the recovery-code form is still there', !!byText('#acctSelf button', 'Make a new code'));
        aiDlg.close();
        // At home (no refusal in the answer): the form, and no explanation.
        window.__override['/v1/second-factor'] = { ...base, publicAddress: false };
        await openAiDlg('access');
        await until(() => !document.getElementById('sfBox').hidden && !document.getElementById('acctPwForm').hidden);
        ok('at home the form is back', document.getElementById('acctPwRefused').hidden && !!byText('#acctPwForm button', 'Change'));
      } finally {
        appConfig.authMode = was.authMode;
        for (const k of ['/v1/second-factor', '/v1/public-access', '/v1/local-accounts/me']) delete window.__override[k];
        document.getElementById('acctPwForm').hidden = false; document.getElementById('acctPwRefused').hidden = true;
        if (aiDlg.open) aiDlg.close();
      }
    },
    secondFactorPrompt: async () => {
      window.__override['/v1/second-factor'] = { factors: [{ id: 'sf-1', kind: 'totp' }], backupCodes: 3, need: 'yes', methods: ['totp', 'backup'], passkeyHere: false };
      try {
        // A sensitive call at the public address is answered "second factor again": the page asks, then repeats the call.
        window.__answer = {
          'POST /v1/cli-tokens': [{ status: 401, body: { error: 'second factor required', secondFactor: 'step-up' } }, { status: 201, body: { id: 't1', token: 'made-up-token' } }],
          'POST /v1/second-factor/verify': [{ status: 401, body: { error: 'That code is not right.' } }, { body: { ok: true, method: 'totp' } }],
        };
        const before = calls('POST', /\/v1\/cli-tokens$/).length;
        const pending = api('/v1/cli-tokens', { method: 'POST', body: { label: 'x' } });
        await until(() => sfDlg.open);
        ok('it says why it is asking', document.getElementById('sfDlgTitle').textContent === 'Confirm it is you' && document.getElementById('sfDlgLede').textContent.includes('sensitive'));
        ok('no sign-in screen behind it', !loginDlg.open);
        await until(() => document.getElementById('sfCodeLabel').textContent.includes('authenticator app'));
        ok('no passkey button when there is no passkey here', document.getElementById('sfPasskeyRow').hidden);
        document.getElementById('sfCode').value = '111111';
        document.getElementById('sfCodeBtn').click();
        await until(() => document.getElementById('sfErr').textContent.includes('not right'));
        ok('a wrong code keeps the prompt', sfDlg.open);
        document.getElementById('sfCode').value = '654321';
        document.getElementById('sfCodeBtn').click();
        const out = await pending;
        eq('the original call went through after it', out, { id: 't1', token: 'made-up-token' });
        eq('it was made exactly twice', calls('POST', /\/v1\/cli-tokens$/).length - before, 2);
        eq('the code was sent', calls('POST', /\/second-factor\/verify$/).pop().body, { code: '654321' });
        ok('the prompt closed', !sfDlg.open);
        // Cancel: the call fails with a plain reason, and nothing loops.
        window.__answer = { 'POST /v1/cli-tokens': [{ status: 401, body: { error: 'second factor required', secondFactor: 'step-up' } }] };
        const second = api('/v1/cli-tokens', { method: 'POST', body: { label: 'y' } }).then(() => 'went through', (e) => e.message);
        await until(() => sfDlg.open);
        byText('#sfDlg button', 'Cancel').click();
        eq('cancelled', await second, 'The second factor was not given.');
        ok('closed, and no sign-in screen for a step-up', !sfDlg.open && !loginDlg.open);
        // An owner with no second factor is told where to add one (a 403, not a prompt).
        window.__answer = { 'POST /v1/cli-tokens': [{ status: 403, body: { error: 'Your account has owner rights and no second factor. Add one at the private address.', secondFactor: 'missing' } }] };
        const third = await api('/v1/cli-tokens', { method: 'POST', body: {} }).then(() => 'went through', (e) => e.message);
        ok('told, not prompted: ' + third, third.includes('no second factor') && !sfDlg.open);
      } finally {
        delete window.__override['/v1/second-factor'];
        window.__answer = {};
        if (sfDlg.open) sfDlg.close();
      }
    },
    secondFactorWriteBeforeFirstAccount: async () => {
      const path = '/v1/ai-profiles', identity = heldReads('/v1/account'), post = heldReads(path, 'POST');
      const was = { person: pagePerson, away: pagePersonAway, out: pageSignedOut }, before = calls('POST', path).length;
      try {
        pagePerson = null; pagePersonAway = pageSignedOut = false;
        const save = api(path, { method: 'POST', body: { apiKey: 'synthetic-value' } }).then(() => 'saved', e => e.message);
        eq('a fresh page reads the identity before sending the key', [identity.waiting.length, post.waiting.length], [1, 0]);
        identity.waiting.shift().answer({ ownerId: 'first-student' });
        await until(() => post.waiting.length === 1);
        pagePersonIs('second-student', true);
        const challenge = trackedAnswer(JSON.stringify({ secondFactor: 'step-up' }), { status: 401 });
        post.waiting.shift().resolve(challenge); await challenge.handled();
        ok('the first displayed identity receives no prompt for the earlier account', !$('sfDlg').open);
        eq('the delayed challenge ends the original save', await save, 'The second factor was not given.');
        eq('no prompt or second write', [$('sfDlg').open, calls('POST', path).length - before], [false, 1]);
      } finally {
        sfDrop(); post.end(); identity.end();
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out;
      }
    },
    secondFactorDelayedAcrossAccounts: async () => {
      const path = '/v1/pool', held = heldReads(path);
      const was = { person: pagePerson, away: pagePersonAway, out: pageSignedOut, cleared: pageCleared, wanted: pageReloadWanted, reloads: window.__reloads };
      try {
        pagePersonIs('first-student', true);
        const requests = [api(path), sfFetch(path)].map(p => p.then(() => 'retried', e => e.message));
        await until(() => held.waiting.length === 2);
        pagePersonIs('second-student', true);
        const replies = held.waiting.splice(0).map(w => {
          const reply = trackedAnswer(JSON.stringify({ secondFactor: 'step-up' }), { status: 401 });
          w.resolve(reply); return reply.handled();
        });
        await Promise.all(replies);
        ok('a delayed request from the last account opens no prompt', !$('sfDlg').open);
        eq('both original requests end without a retry', await Promise.all(requests),
          ['The second factor was not given.', 'The second factor was not given.']);
        eq('no further pool request arrived', held.waiting.length, 0);
      } finally {
        sfDrop(); held.end();
        clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = was.wanted;
        pagePerson = was.person; pagePersonAway = was.away; pageSignedOut = was.out; pageCleared = was.cleared; window.__reloads = was.reloads;
      }
    },
    rawFetchSecondFactor: async () => {
      // Files up and down go by fetch(), not api(): they ask for the second factor too, then go again (review, 2026-10-09).
      window.__override['/v1/second-factor'] = { factors: [{ id: 'sf-1', kind: 'totp' }], backupCodes: 3, need: 'yes', methods: ['totp', 'backup'], passkeyHere: false };
      const STEP = { status: 401, body: { error: 'second factor required', secondFactor: 'step-up' } };
      const pub = appConfig.publicAddress;
      const realSave = saveFromServer;
      let archive;
      const upload = async (id, file) => {
        const input = await until(() => $('v2UploadInput'));
        const folder = input.closest('#v2Files');
        const path = '/v1/agents/' + id + '/fs/file';
        const transfer = new DataTransfer();
        transfer.items.add(file); input.files = transfer.files;
        const before = calls('PUT', path).length;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        eq('the mounted file input sends the selected file', calls('PUT', path).slice(before).map(c => c.body.name), [file.name]);
        // The delegated change event exposes no promise. Its opening either leaves or shows the upload result.
        const note = () => folder.querySelector('#v2UploadNote')?.textContent || '';
        await watchUi($('v2AgentDlg'), () => !folder.isConnected || note().includes('of 1 uploaded.')).promise;
        if (folder.isConnected) eq('the active folder reports the upload', note(), '1 of 1 uploaded.');
      };
      const cancel = () => byText('#sfDlg button', 'Cancel').click();
      try {
        for (const id of ['a1', 'a2']) scenarioReply('GET /v1/agents/' + id + '/fs', { path: v2FilesPath.get(id) || '', entries: [], canUpload: true });
        openV2Agent('a1', 'files');
        // An upload: asked, given, sent again.
        window.__answer = { 'PUT /v1/agents/a1/fs/file': [STEP, { status: 200, body: { ok: true } }] };
        const before = calls('PUT', /\/fs\/file$/).length;
        await withSecondFactor('upload', () => upload('a1', new File(['made-up'], 'notes.txt')), () => sfDone());
        eq('the upload was sent again after the prompt', calls('PUT', /\/fs\/file$/).length - before, 2);
        // Both uploads reach the same account prompt. Only the still-mounted caller retries.
        const file = new File(['made-up'], 'second.txt');
        const keyA = 'PUT /v1/agents/a1/fs/file', keyB = 'PUT /v1/agents/a2/fs/file';
        window.__answer = { [keyA]: [STEP], [keyB]: [STEP, { status: 200, body: { ok: true } }] };
        const asked = askSecondFactor, joined = heldReply();
        let other;
        try {
          await withSecondFactor('two Files openings', () => upload('a1', file), async () => {
            openV2Agent('a2', 'files');
            askSecondFactor = (...args) => { joined.resolve(); return asked(...args); };
            other = upload('a2', file);
            await Promise.race([joined.promise, other.then(() => { throw new Error('the second input did not join the prompt'); })]);
            await sfDone();
            await other;
          });
        } finally { askSecondFactor = asked; }
        eq('the disposed upload stayed at one attempt and the active one retried', calls('PUT', /\/fs\/file$/).slice(before + 2).map(c => c.path), [
          '/v1/agents/a1/fs/file', '/v1/agents/a2/fs/file', '/v1/agents/a2/fs/file',
        ]);
        openV2Agent('a1', 'advanced');
        // The agent's download: asked; Cancel stops it with a plain reason.
        window.__confirmAnswer = true;
        window.__answer = { 'GET /v1/agents/a1/backup': [STEP] };
        await withSecondFactor('backup', () => downloadWithChoice('a1', 'Test Agent'), cancel);
        ok('cancelled, said: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('The second factor was not given'));
        // A backup whose first response arrives after disposal cannot ask, retry or download.
        const backup = '/v1/agents/a1/backup', sent = heldReply(), reply = heldReply();
        const dispatch = window.__reply, click = HTMLAnchorElement.prototype.click;
        const beforeBackup = calls('GET', backup).length;
        let prompts = 0, downloads = 0;
        try {
          window.__intercept('GET ' + backup, () => {
            if (calls('GET', backup).length === beforeBackup + 1) { sent.resolve(); return reply.promise; }
            return new Response('made-up copy');
          });
          askSecondFactor = async () => { prompts++; };
          HTMLAnchorElement.prototype.click = () => { downloads++; };
          const pending = downloadWithChoice('a1', 'Test Agent');
          await sent.promise;
          openV2Agent('a2', 'advanced');
          reply.resolve(new Response(JSON.stringify(STEP.body), { status: 401 }));
          await pending;
          eq('the disposed backup ends at its first response', [prompts, downloads, calls('GET', backup).length - beforeBackup], [0, 0, 1]);
        } finally {
          window.__reply = dispatch; askSecondFactor = asked; HTMLAnchorElement.prototype.click = click;
          reply.resolve(new Response('{}')); openV2Agent('a1', 'files');
        }
        // Export stops the agent before the copy is ready. Only leaving Advanced cancels it.
        const agent = v2Find('a1'), priorState = agent.state;
        try {
          for (const leave of [false, true]) {
            agent.state = 'RUNNING';
            openV2Agent('a1', 'advanced');
            const reading = heldReply(), finish = heldReply();
            window.__intercept('GET ' + backup, () => {
              const res = new Response();
              res.blob = () => { reading.resolve(); return finish.promise; };
              return res;
            });
            let clicks = 0;
            HTMLAnchorElement.prototype.click = () => { clicks++; };
            const saving = downloadWithChoice('a1', agent.name);
            await reading.promise;
            agent.state = 'STOPPED'; v2RefreshSheet();
            if (leave) openV2Agent('a2', 'advanced');
            finish.resolve(new Blob(['made-up copy'])); await saving;
            eq(leave ? 'leaving cancels a successful body' : 'the stopped-state poll lets the copy save once', clicks, leave ? 0 : 1);
          }
        } finally {
          agent.state = priorState; HTMLAnchorElement.prototype.click = click;
          window.__reply = dispatch; openV2Agent('a1', 'files');
        }
        // Share (saveFromServer) and an import ask too.
        window.__answer = { 'GET /v1/agents/a1/export': [STEP] };
        await withSecondFactor('share', () => saveFromServer('/v1/agents/a1/export', 'agent-template.json'), cancel);
        window.__answer = { 'POST /v1/agents/import': [STEP] };
        await withSecondFactor('import', () => importAgentFile(new File(['not gzip'], 'x.hatchabot')), cancel);
        // A folder's .tar.gz link at the public address is fetched (so it can ask); elsewhere it is a plain link.
        const a = Object.assign(document.createElement('a'), { href: '/v1/agents/a1/fs/archive?path=' });
        let prevented = false; const ev = { preventDefault: () => { prevented = true; } };
        appConfig.publicAddress = false;
        ok('a plain link at the private address', sfLink(ev, a, 'f.tar.gz') === true && !prevented);
        appConfig.publicAddress = true;
        window.__answer = { 'GET /v1/agents/a1/fs/archive': [STEP] };
        saveFromServer = (...args) => (archive = realSave(...args));
        await withSecondFactor('archive', () => {
          ok('fetched at the public address', sfLink(ev, a, 'f.tar.gz') === false && prevented);
          ok('the link started its download', !!archive);
          return archive;
        }, cancel);
        ok('the archive link was asked for once', calls('GET', /\/fs\/archive$/).length >= 1);
      } finally {
        sfDrop();
        await Promise.allSettled([archive]);
        saveFromServer = realSave;
        v2Close();
        appConfig.publicAddress = pub;
        delete window.__override['/v1/second-factor'];
        window.__answer = {};
      }
    },
    importPeekBounded: async () => {
      // R24 (v2.166.0): the import's template peek decompressed EVERY .hatchabot file in full, a
      // full copy's inlined volume (up to 256 MB) included — a frozen desktop, a dead phone tab —
      // before the upload began. It reads only enough to tell a template from a copy now.
      const gzipFile = async (json, name) => new File([await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'))).blob()], name);
      // Counts the bytes that come OUT of the page's DecompressionStream.
      const Real = window.DecompressionStream;
      let out = 0;
      window.DecompressionStream = class { constructor(f) { const real = new Real(f); const count = new TransformStream({ transform(chunk, c) { out += chunk.byteLength; c.enqueue(chunk); } }); this.writable = real.writable; this.readable = real.readable.pipeThrough(count); } };
      try {
        // A full copy: a manifest with a large "volume" inlined — 12 MB of made-up text that, like a
        // real one (base64 of a gzipped tar), gzip cannot shrink (a random 64 KB block, past its window).
        let block = ''; while (block.length < 65536) block += Math.random().toString(36).slice(2);
        const big = await gzipFile('{"format":"hatchabot-export","version":1,"agent":{"name":"Test Agent"},"state":"' + block.repeat(192) + '"}', 'test-agent.hatchabot');
        ok('the made-up copy is several MB, compressed too: ' + big.size, big.size > 6 * 1048576);
        window.__answer = { 'POST /v1/agents/import': [{ status: 200, body: { kind: 'copy', name: 'Test Agent' } }] };
        const before = calls('POST', /\/v1\/agents\/import$/).length;
        await importAgentFile(big);
        const sent = calls('POST', /\/v1\/agents\/import$/).slice(before);
        eq('the copy was uploaded, once', sent.length, 1);
        ok('uploaded as the file itself, no setup values: ' + sent[0].url, sent[0].body instanceof File && !/values=/.test(sent[0].url));
        // A full copy comes back with its own bot, so it never asks for none (the server refuses that).
        ok('a copy keeps its bot: ' + sent[0].url, !/telegram=/.test(sent[0].url));
        ok('only the start of it was decompressed in the tab: ' + out + ' bytes', out > 0 && out < 4 * 1048576);
        // A template with setup fields still opens the form, and its answers ride the request.
        out = 0;
        const tpl = await gzipFile(JSON.stringify({ format: 'hatchabot-template', version: 1, agent: { name: 'Homework Helper' }, files: {}, parameters: [{ key: 'subject', label: 'Subject', type: 'text', required: true }] }), 'homework-helper.template.hatchabot');
        window.__answer = { 'POST /v1/agents/import': [{ status: 200, body: { kind: 'template', name: 'Homework Helper' } }] };
        await until(() => !paramFormDlg.open && paramFormResolve === null); await sleep(0);
        const imp = importAgentFile(tpl);
        await formOpened();
        document.getElementById('pfv-0').value = 'Algebra';
        submitParamForm();
        await imp;
        const t = calls('POST', /\/v1\/agents\/import$/).slice(before + 1);
        eq('the template was uploaded, once', t.length, 1);
        eq('with the answer in the body, ahead of the file', (await t[0].body.text()).split('\n')[0], JSON.stringify({ values: { subject: 'Algebra' } }));
        ok('the small template was read whole: ' + out, out > 100);
        eq('a template stands up an agent without a bot (Telegram off by default)', new URL(t[0].url, location.href).search, '?telegram=0');
        ok('said what was imported: ' + document.getElementById('toastBox').textContent, document.getElementById('toastBox').textContent.includes('Imported “Homework Helper”'));
        // A file that is not gzip at all is uploaded as it is, as before.
        window.__answer = { 'POST /v1/agents/import': [{ status: 400, body: { error: 'That is not a .hatchabot file.' } }] };
        await importAgentFile(new File(['not gzip'], 'x.hatchabot'));
        eq('the plain file was uploaded', calls('POST', /\/v1\/agents\/import$/).length - before, 3);
      } finally {
        window.DecompressionStream = Real;
        window.__answer = {};
        if (paramFormDlg.open) paramFormDlg.close();
      }
    },
    importKeepsOpenSetup: async () => {
      // Another import's asynchronous peek must not replace an existing copy's setup or strand its promise.
      const parameters = [{ key: 'topic', label: 'Topic', type: 'text', required: true }];
      const bytes = await new Response(new Blob([JSON.stringify({ format: 'hatchabot-template', version: 1, name: 'Later import', files: {}, parameters })]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
      const file = new File([bytes], 'later.hatchabot');
      let first, second, finishFirst, changed;
      try {
        first = collectParamValues(parameters, 'Current copy');
        finishFirst = paramFormResolve;
        $('pfv-0').value = 'Keep this answer';
        const before = calls('POST', /^\/v1\/agents\/import$/).length;
        // File reads/decompression use real work while Chrome advances its virtual
        // clock. Wait for completion or an actual replacement, never a timer that
        // can expire before the peek and release the first form underneath it.
        const replaced = new Promise(resolve => {
          changed = new MutationObserver(() => { if ($('paramFormName').textContent === 'Later import') resolve(); });
          changed.observe($('paramFormName'), { childList: true, characterData: true, subtree: true });
        });
        second = importAgentFile(file);
        await Promise.race([second, replaced]);
        eq('the active setup and its answer remain', [$('paramFormName').textContent, $('pfv-0').value], ['Current copy', 'Keep this answer']);
        await second;
        eq('the refused concurrent import uploaded nothing', calls('POST', /^\/v1\/agents\/import$/).length, before);
        submitParamForm();
        eq('the original caller receives its own answer', await first, { topic: 'Keep this answer' });
      } finally {
        changed?.disconnect();
        if (paramFormResolve || paramFormDlg.open) cancelParamForm();
        // Even a regression that replaced the callback must not strand the first
        // caller or let a late second import open its form in the next scenario.
        finishFirst?.(null);
        await Promise.allSettled([first, second]);
      }
    },
  });

  // Hold the reload as a sign-in or one-time-code dialog can. Use the page's identity
  // transition so every registered feature sees the switch before the old request settles.
  const withAccountChange = work => pageHold(async () => {
    const first = pagePerson, account = myAccount;
    const override = window.__override['/v1/account'];
    const change = () => {
      window.__override['/v1/account'] = { ...account, ownerId: 'second-student' };
      pagePersonIs('second-student', true); // this fixture drives replacement reads itself
    };
    try { await work(change); }
    finally {
      sfDrop();
      if (override === undefined) delete window.__override['/v1/account']; else window.__override['/v1/account'] = override;
      pagePersonIs(first, true); myAccount = account;
      clearTimeout(pageReloadTimer); pageReloadTimer = 0; pageReloadWanted = false;
    }
  });
  Object.assign(T, {
    accountReplyCodeCopy: async () => {
      const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const secure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      const original = document.execCommand, fallbacks = [];
      let refuse, copied;
      try {
        Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
          writeText(value) { copied = value; return new Promise((_, reject) => { refuse = reject; }); },
        } });
        document.execCommand = command => { fallbacks.push(command); return true; };
        for (const kind of ['recovery', 'backup']) {
          await withAccountChange(async change => {
            const value = kind + ' fixture', dialog = kind + 'Dlg';
            const showing = kind === 'recovery' ? showRecoveryCode(value, '', pagePerson) : showBackupCodes([value], pagePerson);
            byText('#' + dialog + ' button', 'Copy').click();
            eq('the displayed code reached the clipboard', copied, value);
            change(); await showing;
            refuse(Error('Clipboard refused')); await sleep(0);
            eq('no fallback after leaving the code dialog', fallbacks, []);
          });
        }
      } finally {
        document.execCommand = original;
        if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard); else delete navigator.clipboard;
        if (secure) Object.defineProperty(window, 'isSecureContext', secure); else delete window.isSecureContext;
      }
    },
    accountReplyEnrolFromSecurity: async () => {
      const shown = window.__sfEnrolShown;
      try {
        await openAiDlg('security'); window.__sfEnrolShown = false;
        window.__answer['GET /v1/account'] = [{ status: 403, body: { secondFactor: 'enrol', error: 'Add a factor' } }];
        await api('/v1/account').catch(() => {});
        await until(() => window.__sfEnrolShown);
        ok('the enrolment notice selected Access', aiDlg.open && !$('paneAccess').hidden && $('paneSecurity').hidden);
      } finally { window.__sfEnrolShown = shown; if (aiDlg.open) aiDlg.close(); }
    },
    accountReplyConsoleBookmark: async () => {
      const url = location.href, rows = await (await fetch('/v1/agents')).json();
      const gateway = openGateway;
      let held, opening, signingIn, fleetReleased = false, releasedAtOpening;
      let signalOpening;
      const opened = new Promise(resolve => { signalOpening = resolve; });
      const previous = window.__override['/v1/account'];
      window.__override['/v1/account'] = { ...myAccount, hostOwner: true };
      loginReply(); seenReply('a1');
      window.__override['/v1/agents/a1/console/access'] = { role: 'owner', console: 'identity' };
      window.__override['/v1/agents/a1/console/pending'] = { pending: 0 };
      try {
        // A visitor following a bookmark has no credentials or verified fleet yet.
        openGateway = (...args) => {
          releasedAtOpening ??= fleetReleased;
          opening = gateway(...args);
          signalOpening();
          return opening;
        };
        agents = []; agentsLoaded = false; pagePerson = null; consoleHashTried = false;
        history.replaceState(null, '', '#console=a1');
        window.__answer['GET /v1/config'] = [{ body: { ...appConfig, signInRequired: true } }];
        const privateReads = () => calls('GET', /^\/v1\/(agents|account|pool|proposals)$/).length;
        const signedOut = privateReads();
        await startPageSession(); await loginOpening;
        ok('the visitor sees the sign-in form', loginDlg.open);
        eq('the sign-in form opens before private reads start', privateReads(), signedOut);
        $('loginUser').value = 'student'; $('loginAcctPw').value = 'fixture';
        const hostReads = calls('GET', '/v1/hosts').length;
        held = heldReads('/v1/agents');
        ({ work: signingIn } = await held.startedDuring(acctSignIn));
        eq('the bookmark waits through sign-in for a verified fleet', [location.hash, consoleDlg.open], ['#console=a1', false]);
        fleetReleased = true; held.waiting.shift().answer(rows); await signingIn;
        window.__frame(); await opened; await opening;
        ok('openGateway ran after the verified fleet reply', releasedAtOpening);
        eq('the bookmark opens the requested console', [consoleDlg.open, consoleAgentId], [true, 'a1']);
        eq('the machine owner’s fleet and machine summary share their cold host read', calls('GET', '/v1/hosts').length - hostReads, 1);
        ok('the bookmarked console opens its agent frame', $('consoleFrame').getAttribute('src').includes('/v1/agents/a1/console-ui/'));
      } finally {
        for (const w of held?.waiting.splice(0) || []) w.answer(rows);
        held?.end(); await Promise.allSettled([signingIn]); await Promise.allSettled([opening]);
        openGateway = gateway; if (consoleDlg.open) closeConsole();
        delete window.__override['/v1/agents/a1/console/access']; delete window.__override['/v1/agents/a1/console/pending'];
        if (previous === undefined) delete window.__override['/v1/account']; else window.__override['/v1/account'] = previous;
        history.replaceState(null, '', url);
      }
    },
    accountReplyCliToken: async () => {
      const path = '/v1/cli-tokens', post = heldReads(path, 'POST');
      const copy = copyText, copied = [];
      try {
        copyText = async value => { copied.push(value); return true; };
        await withAccountChange(async change => {
          await openAiDlg('security');
          const work = newCliToken();
          await until(() => post.waiting.length);
          post.waiting.shift().answer({ secondFactor: 'step-up' }, 401);
          await until(() => sfDlg.open);
          await sfDone();
          await until(() => post.waiting.length);
          $('cliTokenOut').textContent = 'previously displayed'; change();
          eq('switch clears the previous token', $('cliTokenOut').textContent, '');
          post.waiting.shift().answer({ token: 'fixture text' }, 201); await work;
          eq('late reply stays off screen and clipboard', [$('cliTokenOut').textContent, copied], ['', []]);
        });
      } finally { post.end(); copyText = copy; }
    },
    accountReplyImport: async () => {
      const path = '/v1/agents/import', post = heldReads(path, 'POST', { firstOnly: true });
      const before = calls('POST', path).length, questions = window.__confirms.length;
      try {
        await withAccountChange(async change => {
          const { work } = await post.startedDuring(() => importAgentFile(new File(['fixture'], 'fixture.hatchabot')));
          change(); post.waiting.shift().answer({ code: 'image_decision', error: 'Missing fixture image' }, 409);
          // Decline if a regression draws the question so the original import can settle.
          window.__confirmAnswer = false;
          await work;
          eq('no question or retry for the previous file', [window.__confirms.length, calls('POST', path).length], [questions, before + 1]);
        });
      } finally { post.end(); }
    },
    accountReplyRefusals: async () => {
      const held = heldReads('/v1/hosts');
      try {
        await withAccountChange(async change => {
          const requests = Array.from({ length: 3 }, () => api('/v1/hosts').catch(() => {}));
          await until(() => held.waiting.length === 3); change();
          held.waiting.shift().answer({ error: 'auth required' }, 401);
          held.waiting.shift().answer({ secondFactor: 'enrol', error: 'Add a factor' }, 403);
          held.waiting.shift().answer({ secondFactor: 'enrol-link', error: 'Use a link' }, 403);
          await Promise.all(requests); await sleep(0);
          eq('the new account keeps its page', [pageSignedOut, loginDlg.open, aiDlg.open, $('sfBlock').hidden, !!window.__sfEnrolShown],
            [false, false, false, true, false]);
        });
      } finally { held.end(); }
    },
    accountReplyFactorCode: async () => {
      const held = heldReads('/v1/second-factor/verify', 'POST');
      try {
        await withAccountChange(async change => {
          const first = askSecondFactor('step-up').catch(() => {});
          $('sfCode').value = 'fixture'; const checking = sfSubmitCode();
          await until(() => held.waiting.length); change(); await first;
          const next = askSecondFactor('step-up').catch(() => {});
          const prompt = sfPending;
          held.waiting.shift().answer({ ok: true }); await checking;
          ok('the replacement prompt still owns its answer', sfPending === prompt && sfDlg.open && !$('sfCodeBtn').disabled);
          sfDrop(); await next;
        });
      } finally { held.end(); }
    },
    accountReplyPasskey: async () => {
      const path = '/v1/second-factor/challenge', held = heldReads(path, 'POST');
      const get = navigator.credentials.get;
      let asked = 0;
      try {
        navigator.credentials.get = async () => { asked++; throw new Error('fixture credential request'); };
        await withAccountChange(async change => {
          const first = askSecondFactor('step-up').catch(() => {});
          const checking = sfUsePasskey(); await until(() => held.waiting.length); change(); await first;
          const next = askSecondFactor('step-up').catch(() => {});
          held.waiting.shift().answer({ challenge: 'AAAA', allowCredentials: [] }); await checking;
          eq('only the replacement prompt can ask for a credential', [asked, $('sfErr').textContent, sfDlg.open], [0, '', true]);
          sfDrop(); await next;
        });
      } finally { held.end(); navigator.credentials.get = get; }
    },
    accountReplyFactorMethods: async () => {
      const held = heldReads('/v1/second-factor');
      try {
        await withAccountChange(async change => {
          const first = askSecondFactor('step-up').catch(() => {});
          await until(() => held.waiting.length === 1); change(); await first;
          const next = askSecondFactor('step-up').catch(() => {});
          await until(() => held.waiting.length === 2);
          held.waiting.pop().answer({ methods: ['totp'] });
          await until(() => $('sfCodeLabel').textContent === 'Code from your authenticator app');
          const stale = trackedAnswer(JSON.stringify({ methods: ['backup'] }));
          held.waiting.shift().resolve(stale); await stale.handled();
          eq('factor choices belong to the current prompt', $('sfCodeLabel').textContent, 'Code from your authenticator app');
          sfDrop(); await next;
        });
      } finally { held.end(); }
    },
    accountReplyConsoleClose: async () => {
      const held = heldReads('/v1/account'), shown = consoleChatShown;
      const path = '/v1/agents/a1/seen';
      const closeOwners = [], onClose = () => closeOwners.push(pagePerson);
      seenReply('a1');
      try {
        await pageHold(async () => {
          const active = $('consoleFrame'), hidden = document.createElement('iframe');
          active.src = 'about:blank#first-chat'; hidden.src = 'about:blank#other-chat';
          hidden.hidden = true; $('consoleFrames').appendChild(hidden);
          consoleTabs = [{ id: 'a1', frame: active }, { id: 'a2', frame: hidden }];
          consoleGuest = false; consoleAgentId = 'a1'; consoleDlg.showModal();
          const read = loadMyAccount(undefined, true); await until(() => held.waiting.length);
          const before = calls('POST', path).length; consoleChatShown = () => true;
          consoleDlg.addEventListener('close', onClose);
          const reply = Response.json({ ...myAccount, ownerId: 'second-student' });
          const body = reply.json.bind(reply);
          // Close just as the account body finishes. Its native read can span frames,
          // but recognition and cleanup run before the deferred close event.
          reply.json = () => body().then(account => { consoleDlg.close(); return account; });
          held.waiting.shift().resolve(reply); await read;
          eq('both old frames are blank and detached before the close event',
            [active, hidden].map(f => [f.getAttribute('src'), f.isConnected]), [['about:blank', false], ['about:blank', false]]);
          window.__settleDialogs();
          eq('the close event ran after recognition', closeOwners, ['second-student']);
          eq('neither cleanup nor the deferred close acknowledged the chat', calls('POST', path).length, before);
        });
      } finally { consoleDlg.removeEventListener('close', onClose); consoleChatShown = shown; held.end(); }
    },
    accountReplyFleetIdentity: async () => {
      const held = heldReads('/v1/account'), before = [agents, profiles, hosts];
      const paths = ['/v1/agents', '/v1/ai-profiles', '/v1/hosts'];
      const overrides = paths.map(path => window.__override[path]);
      try {
        for (const path of paths) {
          const household = await (await fetch(path)).json();
          window.__override[path] = household.slice(-1);
        }
        for (const meta of [false, true]) {
          const reading = refresh(meta); await until(() => held.waiting.length);
          held.waiting.shift().answer({ error: 'Account unavailable' }, 503); await reading;
          ok('all three lists keep their verified rows', [agents, profiles, hosts].every((rows, i) => rows === before[i]));
        }
      } finally {
        held.end();
        paths.forEach((path, i) => { if (overrides[i] === undefined) delete window.__override[path]; else window.__override[path] = overrides[i]; });
      }
    },
    accountReplyFleetSwitch: async () => {
      const paths = ['/v1/account', '/v1/agents', '/v1/ai-profiles', '/v1/hosts'];
      const held = heldReads(paths), old = [], ids = agents.map(a => a.id);
      const who = { ...myAccount, ownerId: 'second-student' };
      try {
        await pageHold(async () => {
          const reading = refresh(true);
          await until(() => held.waiting.length === 4);
          old.push(...held.waiting.splice(0));
          old.find(w => w.url === paths[0]).answer(who);
          await until(() => held.waiting.length === 4);
          eq('the old fleet retires before its unfinished requests answer', [agents.length, profiles.length, hosts.length], [0, 0, 0]);
          ok('its agents are off the home screen', ![...document.querySelectorAll('#v2groups [data-v2id]')].some(el => ids.includes(el.dataset.v2id)));
          for (const w of held.waiting.splice(0)) w.answer(w.url === paths[0] ? who : []);
          await reading;
          eq('the verified replacement completed independently', [pagePerson, agents.length, profiles.length, hosts.length], [who.ownerId, 0, 0, 0]);
        });
      } finally {
        for (const w of old.filter(w => w.url !== paths[0])) w.answer({ error: 'Old read ended' }, 503);
        held.end();
      }
    },
    accountReplyHostsPane: async () => {
      const held = heldReads('/v1/hosts');
      try {
        await withAccountChange(async change => {
          const open = openAiDlg('hosts');
          await until(() => held.waiting.length);
          held.waiting.shift().answer([{ id: 'first', name: 'First runner', kind: 'local' }]);
          await open; await until(() => $('hostList').textContent.includes('First runner'));
          change();
          window.__answer['GET /v1/account'] = [{ status: 503, body: { error: 'Account unavailable' } }];
          const reopened = openAiDlg('hosts'); await until(() => held.waiting.length);
          ok('the previous rows and controls were retired', $('hostList').textContent.includes('Loading') && !$('hostList').querySelector('.pair'));
          held.waiting.shift().answer([{ id: 'unverified', name: 'Unverified runner', kind: 'local' }]);
          await reopened; await sleep(0);
          ok('a failed identity check keeps the list waiting', $('hostList').textContent.includes('Loading') && !hosts.length);
          const retry = loadHosts(); await until(() => held.waiting.length);
          held.waiting.shift().answer([{ id: 'second', name: 'Second runner', kind: 'local' }]);
          await retry;
          eq('the verified runner alone is shown', [...$('hostList').querySelectorAll('.pair b')].map(el => el.textContent), ['Second runner']);
        });
      } finally { held.end(); }
    },
    accountReplyFleetMetadata: async () => {
      const held = heldReads(['/v1/hosts', '/v1/ai-profiles']);
      try {
        await withAccountChange(async change => {
          const before = [readProfiles(), readHosts()];
          await until(() => held.waiting.length === 2); change();
          const snapshot = readFleetMeta(); await until(() => held.waiting.length === 4);
          for (const w of held.waiting.splice(2)) w.answer([{ id: 'second-list' }]);
          await snapshot;
          for (const w of held.waiting.splice(0)) w.answer([{ id: 'first-list' }]);
          await Promise.all(before);
          eq('both lists keep their newer snapshot', [profiles[0].id, hosts[0].id], ['second-list', 'second-list']);
        });
      } finally { held.end(); }
    },
  });
