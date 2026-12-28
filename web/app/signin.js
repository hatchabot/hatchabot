// web/app/signin.js: the second factor (passkeys and codes), reaching it from anywhere and new-device notices, the page's config (loadConfig), the sign-in screen, Google sign-in, accounts and recovery codes, the page's sign-in state across accounts (pageSignedIn, pageSessionEnded, pageHold and the rest), your account (loadMyAccount) and its linked Discord and Telegram.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: appConfig, bindAccountWrite, claudePlanOffered, loadAccounts, loadMyAccount, loadReach, loadSecondFactor,
   myAccount, pagePerson, pagePersonAway, pageSecondFactorBusy, pageSecretsServe, pageSignedOut, rememberAppUrl, sfFetch, startPageSession */

// ---- second factor (docs/public-access.md) ----------------------------------
// Passkeys speak ArrayBuffers; the server speaks base64url.
const b64uToBuf = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)).buffer;
const bufToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Signed in at the public address with no second factor and no way to add one here: what to do, once, where it cannot be missed. */
function sfShowBlock(text) {
  const el = $('sfBlock');
  if (!el || !el.hidden) return;
  el.hidden = false;
  el.innerHTML = html`<div>🔐 ${text}</div><div style="margin-top:8px"><button ${onAction('click', 'signOut')}>Sign out</button></div>`;
}

/**
 * One prompt at a time: every request that needs the second factor waits on the same one. It belongs to the
 * session and the person it was raised for: when the session ends, or the page reads someone else, it is answered
 * "not given", so no request of one person's is sent again under the next one's session.
 */
let sfPending = null;
// A write from a fresh page needs an identity even if the first account shown later is someone else.
function bindAccountWrite(path, session) {
  if (pagePerson && !pagePersonAway) return;
  // Establishing, finishing or ending a sign-in must work before the page can read an account.
  if (/^\/v1\/(?:login|session|logout|second-factor\/(?:verify|challenge)|local-accounts\/(?:bootstrap|claim|recover|recover-with-code))$/.test(path)) return;
  return identify();
  async function identify() {
    let ownerId;
    try { ownerId = (await api('/v1/account', { noRetry: true, requestSession: session })).ownerId; }
    catch (e) {
      // A fresh link allows first-factor enrolment while the full account view is still locked.
      if (e.status !== 403 || e.data?.secondFactor !== 'enrol' || !e.data.ownerId) throw e;
      ownerId = e.data.ownerId;
    }
    session.bind(ownerId, () => !!ownerId && (pagePersonAway || !pagePerson || pagePerson === ownerId));
  }
}
function signInFailure({ path, status, data, session, signal, retrySignal, checkCancelled, retry }) {
  // At the public address: signed in, and the second factor is wanted (at
  // sign-in, or again before a sensitive action). Ask for it, then make the
  // same request once more. The second-factor calls themselves never loop.
  if (status === 401 && (data.secondFactor === 'required' || data.secondFactor === 'step-up')
      && retry && !path.startsWith('/v1/second-factor/verify') && !path.startsWith('/v1/second-factor/challenge')) {
    return confirmAndRetry();
  }
  if (!session.ok()) return; // keep the route's refusal, without changing the current page
  // Everyone is asked for a second factor here and this person has none yet:
  // take them to where one is added (once; the calls behind it just fail).
  if (status === 403 && data.secondFactor === 'enrol' && !window.__sfEnrolShown && $('aiDlg')) {
    setTimeout(() => {
      if (!session.ok() || window.__sfEnrolShown) return;
      if (!$('aiDlg').open || $('paneAccess').hidden) void openAiDlg('access');
      if ($('aiDlg').open && !$('paneAccess').hidden) {
        window.__sfEnrolShown = true;
        toast(data.error, 8000);
      }
    }, 0);
  }
  // …and they did not arrive by a link, so they cannot add one here: say
  // plainly what to do instead (the settings page would only refuse them).
  if (status === 403 && data.secondFactor === 'enrol-link' && !path.startsWith('/v1/second-factor/')) sfShowBlock(data.error);
  // Only the sign-in hook's own 401 means the session is gone. A route that
  // answers 401 with its own reason — a wrong current password, a recovery
  // code that doesn't match — is an answer, not a reason to sign out: showing
  // the sign-in screen then hid the message behind "auth required".
  if (status === 401 && path !== '/v1/login' && (!data.error || data.error === 'auth required')) {
    showLogin();
    // The status: the server turned it away, so whatever it carried did not arrive (the web chat reads it, HB-0446).
    throw Object.assign(new Error('auth required'), { status: 401 });
  }

  async function confirmAndRetry() {
    try {
      retrySignal?.throwIfAborted();
      requireRequestSession(session);
      await askSecondFactor(data.secondFactor, session, signal, retrySignal);
      requireRequestSession(session);
      retrySignal?.throwIfAborted();
      checkCancelled();
    } catch (e) {
      // The server refused the original operation. Until its retry is dispatched
      // this is a definite refusal, including when the opening cancels verification.
      if (retrySignal?.aborted) throw Object.assign(new Error('The second factor was not given.'), { status, data });
      throw e;
    }
    return pageHold(retry); // keep the page until a request that may return one-time codes answers
  }
}

function askSecondFactor(kind, session, fetchSignal, retrySignal) {
  const ownerId = session?.ownerId ?? (pagePersonAway ? '' : (pagePerson || ''));
  const questionSignal = session?.openingSignal ?? retrySignal ?? fetchSignal;
  const lifetimeSignals = [session?.signal, fetchSignal, retrySignal].filter(Boolean);
  const signal = lifetimeSignals.length ? AbortSignal.any(lifetimeSignals) : null;
  if (signal?.aborted) throw signal.reason;
  function join(prompt) {
    return trackQuestion(questionSignal, new Promise((resolve, reject) => {
      function finish(error) {
        prompt.waiters.delete(finish);
        signal?.removeEventListener('abort', leave);
        if (error !== undefined) reject(error); else resolve();
      }
      function leave() {
        finish(signal.reason ?? new DOMException('The opening was closed.', 'AbortError'));
        if (!prompt.waiters.size && sfPending === prompt) sfDrop();
      }
      prompt.waiters.add(finish);
      signal?.addEventListener('abort', leave, { once: true });
    }));
  }
  // Still waiting for an answer: the same prompt, shown again if something took it off the screen.
  if (sfPending) {
    if (ownerId && sfPending.for && ownerId !== sfPending.for) throw Object.assign(new Error('The second factor was not given.'), { status: 401 });
    if (ownerId) sfPending.for = ownerId;
    const answer = join(sfPending);
    if (!$('sfDlg').open) $('sfDlg').showModal();
    return answer;
  }
  const lifetime = new AbortController();
  const opening = { lifetime, get active() { return sfPending === prompt; } };
  const prompt = Object.assign(openingRequest(opening), { waiters: new Set(), settle, kind, for: ownerId });
  if (ownerId) prompt.bind(ownerId, () => pagePersonAway || !pagePerson || pagePerson === ownerId);
  sfPending = prompt;
  const answer = join(prompt);
  $('sfCodeBtn').disabled = $('sfPasskeyBtn').disabled = false;
  $('sfCodeLabel').textContent = 'Code';
  function settle(error) {
    if (sfPending === prompt) {
      $('sfCode').value = '';
      sfPending = null;
    }
    lifetime.abort();
    for (const finish of prompt.waiters) finish(error);
  }
  $('sfDlgTitle').textContent = kind === 'step-up' ? 'Confirm it is you' : 'One more step';
  $('sfDlgLede').textContent = kind === 'step-up'
    ? 'This changes something sensitive, and you are at the public address: give your second factor again.'
    : 'This Hatchabot is being opened from the internet, so it asks for your second factor.';
  $('sfErr').textContent = ''; $('sfCode').value = '';
  $('sfPasskeyRow').hidden = true;
  if ($('loginDlg').open) $('loginDlg').close();
  if (!$('sfDlg').open) $('sfDlg').showModal();
  $('sfCode').focus();
  // Which factors this person has decides what is offered.
  api('/v1/second-factor', { noRetry: true, signal: prompt.signal, requestSession: prompt }).then((st) => {
    if (!prompt.ok()) return;
    const kinds = st.methods || [];
    $('sfPasskeyRow').hidden = !(kinds.includes('passkey') && st.passkeyHere && window.PublicKeyCredential);
    const codes = [kinds.includes('totp') && 'Code from your authenticator app', kinds.includes('backup') && 'a backup code'].filter(Boolean);
    $('sfCodeLabel').textContent = codes.length ? codes.join(', or ') : 'Backup code';
  }).catch(() => {});
  return answer;
}
/** The prompt answered "not given" without signing anyone out: its session is over, or the page is someone else's now. */
function sfDrop() {
  const was = sfPending;
  if (!was) return;
  if ($('sfDlg').open) $('sfDlg').close();
  was.settle(Object.assign(new Error('The second factor was not given.'), { status: 401 }));
}
async function sfDone(was = sfPending) {
  if (!was?.ok()) return;
  // Raised for someone this page knew: the request goes again only under their session. Another tab or window may
  // have signed in as someone else meanwhile, and the factor just given was theirs. Read who the session is first;
  // anyone else, or no answer, and the request is answered "not given", not sent (review of HB-0491).
  if (was.for) {
    let who = '';
    await withBusy($('sfCodeBtn'), async () => {
      try { who = (await api('/v1/account', { noRetry: true, signal: was.signal, requestSession: was }))?.ownerId || ''; } catch { /* not known: not sent */ }
    }, { current: was.ok });
    if (!was.ok()) return; // answered meanwhile (the session ended)
    if (who !== was.for) {
      sfDrop();
      if (who) pagePersonIs(who);
      if (who && was.kind === 'required' && !pageSignIns) void pageSigningIn(() => pageSignedIn()); // a sign-in, finished here
      return;
    }
  }
  if ($('sfDlg').open) $('sfDlg').close();
  was.settle();
  // Signed in through a prompt that no sign-in form raised (another tab signed in, and this page's poll was asked):
  // the sign-in finishes here, so who it is is read and the page is cleared for them, as a sign-in form does.
  if (was.kind === 'required' && pagePersonAway && !pageSignIns) void pageSigningIn(() => pageSignedIn());
}
/**
 * fetch() for what api() cannot carry (a file up or down), with api()'s
 * second-factor prompt: a 401 asking for it is asked, then the request made
 * once more. Raw fetches used to skip the prompt, so a backup, an import or a
 * Share at the public address just failed (review, 2026-10-09). A cancelled
 * prompt throws, as api() does. The body must be one that can be sent twice
 * (a File, a Blob or a string).
 */
async function sfFetch(url, init, session = pageRequest()) {
  requireRequestSession(session);
  if (!session.ownerId && init?.method && !['GET', 'HEAD'].includes(init.method)) {
    const pending = bindAccountWrite(url, session);
    if (pending) {
      await pending;
      requireRequestSession(session);
      init.signal?.throwIfAborted();
    }
  }
  const res = await fetch(url, init);
  if (res.status !== 401) return res;
  const data = await res.clone().json().catch(() => ({}));
  init?.signal?.throwIfAborted();
  if (data.secondFactor !== 'required' && data.secondFactor !== 'step-up') return res;
  requireRequestSession(session);
  await askSecondFactor(data.secondFactor, session, init?.signal);
  requireRequestSession(session);
  init?.signal?.throwIfAborted();
  return pageHold(() => fetch(url, init));
}
/** A step-up download link (a folder's .tar.gz): at the public address it is fetched through sfFetch, so the second factor is asked instead of a page of raw JSON; elsewhere the link streams as before. */
function sfLink(ev, el, fallbackName) {
  if (!appConfig.publicAddress) return true;
  ev.preventDefault();
  void saveFromServer(el.getAttribute('href'), fallbackName, undefined, sheetSession?.lifetime.signal);
  return false;
}
/**
 * A step-up link that opens in a new tab (a file shown inline). A tab cannot
 * be asked for the second factor, so at the public address a cheap step-up
 * read (`probe`: the file's own check, check=1, which reads nothing) goes first
 * through api(), which asks when it has lapsed; the tab then opened gets the
 * file, not raw JSON (audit, 2026-10-20).
 */
function sfOpen(ev, el, probe) {
  if (!appConfig.publicAddress) return true;
  ev.preventDefault();
  const signal = sheetSession?.lifetime.signal;
  void (async () => {
    try { await api(probe, { signal }); } catch (e) { if (!signal?.aborted) toast(e.message, 8000); return; }
    if (signal?.aborted) return;
    const w = window.open(el.getAttribute('href'), '_blank');
    if (w) w.opener = null; else toast('The browser kept the new tab from opening — click the name again.', 8000);
  })();
  return false;
}
async function sfCancel() {
  const session = pageRequest(), kind = sfPending?.kind;
  sfDrop();
  pageReloadWhenQuiet();
  // At sign-in there is nothing to use without it: back to the sign-in screen, signed out.
  if (kind === 'required') {
    try { await fetch('/v1/logout', { method: 'POST' }); } catch { /* the screen is shown either way */ }
    if (session.ok() && !sfPending) showLogin();
  }
}
async function sfSubmitCode() {
  const code = $('sfCode').value.trim();
  const prompt = sfPending;
  if (!code || !prompt?.ok()) return;
  $('sfErr').textContent = '';
  await withBusy($('sfCodeBtn'), async () => {
    try { await api('/v1/second-factor/verify', { method: 'POST', body: { code }, signal: prompt.signal, requestSession: prompt }); await sfDone(prompt); }
    catch (e) { if (prompt.ok()) { $('sfErr').textContent = e.message; $('sfCode').select(); } }
  }, { current: prompt.ok });
}
async function sfUsePasskey() {
  const prompt = sfPending;
  if (!prompt?.ok()) return;
  $('sfErr').textContent = '';
  await withBusy($('sfPasskeyBtn'), async () => {
    try {
      const o = await api('/v1/second-factor/challenge', { method: 'POST', body: {}, signal: prompt.signal, requestSession: prompt });
      if (!prompt.ok()) return;
      const cred = await navigator.credentials.get({ signal: prompt.signal, publicKey: {
        challenge: b64uToBuf(o.challenge), rpId: o.rpId, timeout: o.timeout, userVerification: o.userVerification,
        allowCredentials: o.allowCredentials.map((c) => ({ type: 'public-key', id: b64uToBuf(c.id) })),
      } });
      if (!prompt.ok()) return;
      await api('/v1/second-factor/verify', { method: 'POST', signal: prompt.signal, requestSession: prompt, body: { passkey: {
        id: bufToB64u(cred.rawId), clientDataJSON: bufToB64u(cred.response.clientDataJSON),
        authenticatorData: bufToB64u(cred.response.authenticatorData), signature: bufToB64u(cred.response.signature),
      } } });
      await sfDone(prompt);
    } catch (e) { if (prompt.ok()) $('sfErr').textContent = e.name === 'NotAllowedError' ? 'The passkey was not used. Try again, or type a code.' : e.message; }
  }, { current: prompt.ok });
}

/**
 * Shows the codes once; resolves when the person has pressed Done. (Not the dialog's close event: it can arrive much later.)
 * `ownerId`: whose they are, as the server said; a session that ends meanwhile keeps them for that person (pageSecretShown).
 * `issued`: which of that person's backup codes they are (pageCodesIssued): codes older than another set are not shown.
 */
let backupResolve = null;
function showBackupCodes(codes, ownerId, issued = pageCodesIssued('backup', ownerId)) {
  if (pageSignedOut) return pageSecretLater(ownerId, () => showBackupCodes(codes, ownerId, issued), 'backup', issued);
  if (pageSecretNotHere(ownerId, 'backup')) return Promise.resolve();
  if (!issued.ok()) return pageCodesDisplaced(issued);
  const over = pageSecretOver($('backupDlg'));
  $('backupCodes').textContent = codes.join('\n');
  $('backupSaved').checked = false; $('backupDone').disabled = true;
  if (!$('backupDlg').open) $('backupDlg').showModal();
  pageSecretShown($('backupDlg'), ownerId, issued);
  return new Promise((res) => { backupResolve = over(res); });
}
function closeBackupCodes() {
  // Gone from the page at once: one-time codes must not sit in the DOM for the next person at the keyboard.
  $('backupCodes').textContent = '';
  if ($('backupDlg').open) $('backupDlg').close();
  const done = backupResolve; backupResolve = null;
  done?.();
  pageReloadWhenQuiet(); // one waiting for these (HB-0491); not on the close event, which can come much later
}
function downloadBackupCodes() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([`Hatchabot backup codes\n${location.origin}\n\n${$('backupCodes').textContent}\n\nEach works once.\n`], { type: 'text/plain' }));
  a.download = 'hatchabot-backup-codes.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Settings → You → Second factor. */
let sfState = null;
async function loadSecondFactor(request = openingRequest($('aiDlg'))) {
  const box = $('sfBox');
  if (!box) return;
  if ((appConfig.authMode ?? 'password') === 'password') { box.hidden = true; return; }
  let st;
  try { st = await api('/v1/second-factor', { requestSession: request }); } catch { if (request.ok()) box.hidden = true; return; }
  if (!request.ok()) return;
  sfState = st;
  box.hidden = false;
  // At the public address with no second factor, a password change is refused (HB-0453): say so instead of offering the form.
  $('acctPwForm').hidden = !!st.passwordRefused;
  $('acctPwRefused').hidden = !st.passwordRefused;
  $('acctPwRefused').textContent = st.passwordRefused || '';
  $('sfPwRow').hidden = !st.localAccount || (st.publicAddress && st.factors.length > 0);
  $('sfBackupBtn').hidden = st.factors.length === 0;
  $('sfStatus').innerHTML = st.hidden
    ? 'Give your second factor to see and change what you have.'
    : st.factors.length
    ? html`Asked for when you sign in at the public address, and again there before sensitive changes. ${st.backupCodes} backup code${st.backupCodes === 1 ? '' : 's'} left.`
    : st.ownerRights
      ? '<b style="color:var(--warn)">You have none.</b> You own this machine, so you need one before it can be made reachable from the internet.'
      : st.need === 'no'
        ? 'You have none. You sign in with Google, which is your second step at the public address; if you add one here, it is asked for there as well.'
        : st.need === 'guest'
          ? 'You have none. At the public address you can chat without one; everything else there needs one.'
          : html`<b style="color:var(--warn)">You have none, and the public address asks everyone for one.</b> ${st.publicAddress ? 'Add one now if you just used an invitation or reset link; otherwise add it at the private address, or ask whoever runs this Hatchabot for a reset link.' : 'Add one here, so you can sign in from the internet too.'}`;
  $('sfList').innerHTML = html`${st.factors.map((f) => html`<div class="pair" style="gap:8px;align-items:center">
      <span><b>${f.kind === 'passkey' ? (f.label || 'Passkey') : 'Authenticator app'}</b>
        <span class="sub">· added ${new Date(f.createdAt).toLocaleDateString()}${f.lastUsedAt ? ` · last used ${new Date(f.lastUsedAt).toLocaleDateString()}` : ''}${f.kind === 'passkey' && !f.worksAtPublicAddress ? ` · made for ${f.madeFor || 'another address'}` : ''}</span></span>
      <button class="sfRemove" data-id="${f.id}" ${onAction('click', 'sfRemove', [{ $: 'el' }])}>Remove</button></div>`)}`;
  $('sfNote').textContent = st.passkeyAddress
    ? `A passkey belongs to the address it is made at: add it while you have Hatchabot open at ${st.passkeyAddress}. An authenticator app works at any address.`
    : 'A passkey needs this Hatchabot\'s https address (the setup guide\'s "Turn on HTTPS" step). An authenticator app works without one.';
  $('sfAddPasskeyBtn').disabled = !st.passkeyHere || !window.PublicKeyCredential;
  $('sfAddPasskeyBtn').title = st.passkeyHere ? '' : (st.passkeyAddress ? `Open Hatchabot at ${st.passkeyAddress} to add a passkey` : 'Needs an https address');
}
const sfProof = () => ($('sfPwRow').hidden ? {} : { current: $('sfCurPw').value });
function sfFail(e) { $('sfBoxErr').textContent = e.message === 'The second factor was not given.' ? '' : e.message; if (/password/i.test(e.message)) $('sfCurPw').focus(); }
async function sfAfterChange(r, request) {
  $('sfCurPw').value = ''; $('sfBoxErr').textContent = '';
  if (r && r.backupCodes) {
    await showBackupCodes(r.backupCodes, r.ownerId);
  }
  if (request && !request.ok()) return;
  await loadSecondFactor(request);
  if (request && !request.ok()) return;
  if (!$('reachBox').hidden) void loadReach();
}
async function sfStartTotp(btn) {
  const box = $('sfTotpBox');
  const request = openingRequest($('aiDlg'), undefined, latest('output', box));
  if (box.dataset.id) sfCloseTotp();
  $('sfBoxErr').textContent = '';
  await request.busy(btn, async () => {
    try {
      const r = await pageHold(() => api('/v1/second-factor/totp', { requestSession: request, method: 'POST', body: sfProof() }));
      if (!request.ok()) return;
      request.secret($('sfTotpBox'), sfCloseTotp);
      $('sfTotpBox').hidden = false;
      box.dataset.id = r.id;
      latest('requestPress', $('sfTotpConfirmBtn'));
      $('sfTotpConfirmBtn').disabled = false;
      // The server's own SVG (the qrcode library's output): an image, never markup from a person.
      $('sfTotpQr').innerHTML = html`<img alt="QR code for your authenticator app" width="138" height="138" src="data:image/svg+xml;base64,${btoa(r.qr)}">`;
      $('sfTotpSecret').textContent = r.secret.match(/.{1,4}/g).join(' ');
      $('sfTotpCode').value = ''; $('sfTotpCode').focus();
    } catch (e) { if (request.ok()) sfFail(e); }
  });
}
/** The "Add an authenticator app" box, shut, with its secret gone from the page. */
function sfCloseTotp() {
  $('sfTotpBox').hidden = true; delete $('sfTotpBox').dataset.id;
  $('sfTotpQr').innerHTML = ''; $('sfTotpSecret').textContent = ''; $('sfTotpCode').value = '';
  pageReloadWhenQuiet(); // one waiting for this setup (HB-0491)
}
/**
 * Codes a request brought after it was cut short (its Settings closed, its session ended, another account read here):
 * the server made them, and what they replace no longer works, so they are not dropped unseen (HB-0523). They wait, as
 * codes do when a session ends (pageSecretLater), for a read begun now: their owner still signed in here, shown to them;
 * another account, said and not shown (pageSecretsBack, pageSecretLost); signed out, they wait for the next sign-in. This
 * page's own idea of who is here may be old (a sign-out in another tab is seen only at the next read). Whose: the
 * server's word, for the session it answered.
 */
function sfKeepIssuedCodes(result) {
  if (!result?.backupCodes) return;
  const issued = pageCodesIssued('backup', result.ownerId);
  return pageSecretLater(result.ownerId || '', () => showBackupCodes(result.backupCodes, result.ownerId, issued), 'backup', issued);
}
/**
 * One request that makes one-time codes of a kind at a time, across Settings openings (HB-0523 review): the next is sent
 * once the one before has answered and its codes were shown, put away or let go. So the server makes them in the order
 * they were asked, the last shown are the ones that work, and a press that fails leaves the codes before it as they are.
 * Resolves, after the one before, to what ends this one's turn. Page-long: docs/architecture.md, "In-memory state".
 */
const pageCodesTurns = { backup: Promise.resolve(), recovery: Promise.resolve() };
function pageCodesTurn(kind) {
  const before = pageCodesTurns[kind];
  let end;
  pageCodesTurns[kind] = new Promise((resolve) => { end = resolve; });
  return before.then(() => end);
}
async function sfConfirmTotp() {
  const box = $('sfTotpBox'), id = box.dataset.id;
  if (!id) return;
  const request = openingRequest($('aiDlg'), box, latest.now('output', box)), code = $('sfTotpCode').value.trim();
  await request.busy($('sfTotpConfirmBtn'), async () => {
    const end = await pageCodesTurn('backup');
    try {
      const r = await pageHold(() => api('/v1/second-factor/totp/confirm', { requestSession: request, method: 'POST', body: { id, code } }));
      if (!request.ok()) return await sfKeepIssuedCodes(r);
      sfCloseTotp();
      toast('Authenticator app added');
      await sfAfterChange(r, request);
    } catch (e) {
      if (!request.ok()) return;
      // 409: this setup is gone on the server (a factor removed or reset, or
      // another app started, in another tab). No code can finish it now (HB-0375).
      if (e.status === 409) sfCloseTotp();
      sfFail(e);
    } finally { end(); }
  });
}
async function sfAddPasskey(btn) {
  const request = openingRequest($('aiDlg'));
  let end = null;
  btn.disabled = true; $('sfBoxErr').textContent = '';
  try {
    // Held while the passkey is being made, not while its codes are read: the open codes hold it then (HB-0491).
    const r = await pageHold(async () => {
      const o = await api('/v1/second-factor/passkey/options', { requestSession: request, method: 'POST', body: sfProof() });
      if (!request.ok()) return;
      const cred = await navigator.credentials.create({ signal: request.signal, publicKey: {
        challenge: b64uToBuf(o.challenge), rp: o.rp,
        user: { id: b64uToBuf(o.user.id), name: o.user.name, displayName: o.user.displayName },
        pubKeyCredParams: o.pubKeyCredParams, timeout: o.timeout, attestation: o.attestation,
        authenticatorSelection: o.authenticatorSelection,
        excludeCredentials: o.excludeCredentials.map((c) => ({ type: 'public-key', id: b64uToBuf(c.id) })),
      } });
      if (!request.ok()) return;
      const label = (navigator.userAgentData?.platform || navigator.platform || 'Passkey').slice(0, 40);
      const made = { label, clientDataJSON: bufToB64u(cred.response.clientDataJSON), attestationObject: bufToB64u(cred.response.attestationObject) };
      end = await pageCodesTurn('backup'); // its answer can bring codes (pageCodesTurn)
      return api('/v1/second-factor/passkey', { requestSession: request, method: 'POST', body: made });
    });
    if (!request.ok()) return await sfKeepIssuedCodes(r);
    toast('Passkey added');
    await sfAfterChange(r, request);
  } catch (e) { if (request.ok()) sfFail(e.name === 'NotAllowedError' ? new Error('The passkey was not made (cancelled, or it timed out).') : e.name === 'InvalidStateError' ? new Error('This device already has a passkey for this Hatchabot.') : e); }
  finally { end?.(); if (request.ok()) btn.disabled = !sfState?.passkeyHere; }
}
async function sfNewBackupCodes(btn) {
  if (!await askConfirm('Make new backup codes? The old ones stop working.', { yes: 'Make new codes', danger: true })) return;
  const proof = sfProof(); // as typed at the press, sent after any codes asked for before (pageCodesTurn)
  await withBusy(btn, async () => {
    const end = await pageCodesTurn('backup');
    try { await sfAfterChange(await pageHold(() => api('/v1/second-factor/backup-codes', { method: 'POST', body: proof }))); }
    catch (e) { sfFail(e); }
    finally { end(); }
  });
}
async function sfRemove(btn) {
  if (!await askConfirm('Remove this second factor?', { yes: 'Remove', danger: true })) return;
  try {
    await withBusy(btn, async () => {
      await api('/v1/second-factor/' + encodeURIComponent(btn.dataset.id), { method: 'DELETE', body: sfProof() });
      // Removing a factor cancels an app still being added: its box goes too, and
      // says so, or a code typed there could only be refused (HB-0375).
      const adding = !$('sfTotpBox').hidden;
      if (adding) sfCloseTotp();
      toast(adding ? 'Removed. That cancelled the authenticator app you were adding: add it again.' : 'Removed', adding ? 8000 : undefined);
      await sfAfterChange();
    }, { on: 'failed' });
  } catch (e) { sfFail(e); }
}

/** Settings → You → Reach it from anywhere (the machine's owner, at the private address). */
let reachOffWarning = '';
async function loadReach(preflight, offSucceeded = false) {
  const box = $('reachBox');
  if (!box) return;
  if (appConfig.managed || appConfig.publicAddress || (appConfig.authMode ?? 'password') === 'password') { box.hidden = true; return; }
  let r;
  try { r = await api('/v1/public-access' + (preflight ? '?preflight=1' : '')); }
  catch (e) {
    box.hidden = !reachOffWarning || e.status === 401 || e.status === 403;
    return;
  }
  // A plain Off status can also mean the failed Off could never write its note.
  if (!r.on && !r.recovered?.warning && (offSucceeded || r.recovered?.rolledBack || r.heldOffReason)) reachOffWarning = '';
  box.hidden = false;
  reachRender(r);
}
function reachRender(r) {
  // A leftover Funnel entry found on looking, and not removable from here: with the command (HB-0449).
  const left = r.recovered?.funnelError;
  const warning = r.recovered?.warning || reachOffWarning;
  // Another program's forward at the public port, left alone (HB-1862): said when nothing is pending.
  $('reachErr').textContent = warning || (left ? `Tailscale's Funnel entry could not be removed (${left}). Hatchabot is not serving it.${r.recovered.command ? ` Run: ${r.recovered.command}` : ''}` : r.recovered?.notice || '');
  $('reachStatus').innerHTML = warning
    ? html`<b>Public cleanup is incomplete.</b> ${r.listening === false ? 'The public listener is closed.' : ''} ${r.heldOffReason || ''}`
    : r.on
    ? (r.serving ? html`<b>On.</b> This Hatchabot's sign-in page is reachable from the internet.`
        : r.listening === false ? html`<b>The public listener is closed.</b>` : html`<b style="color:var(--bad)">On, but refused.</b> A safeguard below is off, so the public address answers nothing until it is fixed.`)
    : r.heldOffReason ? html`<b>Off.</b> ${r.heldOffReason}` : '<b>Off.</b> Reachable only on your network and your tailnet.';
  const addr = $('reachAddress');
  addr.hidden = !(r.on && r.url);
  addr.innerHTML = r.on && r.url ? html`<img src="/v1/public-access/qr.svg?${Date.now()}" alt="QR code for the public address" width="104" height="104" style="background:#fff;border-radius:8px;padding:4px">
      <div><div class="sub">The public address</div><code style="word-break:break-all;user-select:all">${r.url}</code>
      <div style="margin-top:6px"><button data-copy="${r.url}" ${onAction('click', 'copyAndSay', [{ $: 'data', k: 'copy' }, "Copied", "Select it and copy"])}>Copy</button></div></div>` : '';
  const missing = (r.tailscale?.missing || []).map((m) => html`<div class="pair reachCheck" data-ok="0" style="gap:8px"><span>✗ <b>Tailscale:</b> ${m.what} <span class="sub">${m.fix}${/^https:\/\//.test(m.link || '') ? html` <a href="${m.link}" target="_blank" rel="noopener">Open</a>` : ''}</span></span></div>`);
  $('reachChecks').innerHTML = html`${(r.safeguards || []).map((c) => html`<div class="pair reachCheck" data-id="${c.id}" data-ok="${c.ok ? 1 : 0}" style="gap:8px">
      <span>${c.ok ? '✓' : '✗'} <b>${c.title}</b>${c.ok ? '' : html`<br><span class="sub">${c.detail}${c.fix ? html` <i>${c.fix}</i>` : ''}</span>`}</span></div>`)}${missing}`;
  $('reachInvited').checked = !!r.invitedOnly;
  $('reachInvited').disabled = !!r.on;
  $('reachGuests').checked = !!r.guestsWithoutSecondFactor;
  $('reachGuests').dataset.confirm = r.guestsConfirmText || '';
  // Who has no second factor yet: stopped at the public address until they add one (or, a chat-only guest, let in by the switch above).
  const none = (r.withoutSecondFactor || []).filter((p) => !(r.guestsWithoutSecondFactor && p.chatOnlyGuest));
  const guests = (r.withoutSecondFactor || []).filter((p) => r.guestsWithoutSecondFactor && p.chatOnlyGuest);
  $('reachNoFactor').hidden = !(none.length || guests.length);
  const said = [
    none.length ? html`<b>No second factor yet:</b> ${none.map((p) => p.name).join(', ')}. They are stopped at the public address until they add one: send each a reset link (Accounts, above), which lets them add it right after using it, or have them add it at the private address.` : '',
    guests.length ? html`<b>Let in with a password alone (chat only):</b> ${guests.map((p) => p.name).join(', ')}.` : '',
  ].filter(Boolean);
  $('reachNoFactor').innerHTML = html`${said.map((line, i) => html`${i ? html`<br>` : ''}${line}`)}`;
  $('reachOnBtn').hidden = !!(r.on && r.serving);
  $('reachOnBtn').disabled = !!warning || (r.failing || []).length > 0;
  $('reachOnBtn').title = (r.failing || []).length ? 'Every safeguard above has to be in place first' : '';
  $('reachOffBtn').hidden = !r.on && !warning;
  $('reachOffBtn').textContent = warning ? 'Retry cleanup' : 'Turn off public access';
  $('reachOnBtn').dataset.confirm = r.confirmText || 'This makes your sign-in page reachable from the internet.';
}
async function reachSetInvitedOnly(cb) {
  try { reachRender(await api('/v1/public-access/invited-only', { method: 'POST', body: { on: cb.checked } })); }
  catch (e) { cb.checked = !cb.checked; $('reachErr').textContent = e.message; }
}
async function reachSetGuests(cb) {
  if (cb.checked && !await askConfirm(`${cb.dataset.confirm || 'This lets chat-only guests use the public address with their password alone.'}\n\nEveryone else who signs in with a password still needs a second factor there.\n\nLet chat-only guests in without one?`)) { cb.checked = false; return; }
  try { reachRender(await api('/v1/public-access/guests', { method: 'POST', body: { on: cb.checked, confirm: true } })); toast(cb.checked ? 'Chat-only guests no longer need a second factor' : 'Everyone with a password needs a second factor'); }
  catch (e) { cb.checked = !cb.checked; $('reachErr').textContent = e.message; }
}
async function reachTurnOn(btn) {
  if (!await askConfirm(`${btn.dataset.confirm}\n\nAnyone on the internet will be able to open it and try to sign in. Your accounts, the second factor and the limits listed here are what keeps them out.\n\nTurn on public access?`)) return;
  $('reachErr').textContent = '';
  await withBusy(btn, async () => {
    try {
      const res = await fetch('/v1/public-access/on', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Say exactly what is missing, with Tailscale's own link when it gave one.
        const parts = [data.error || 'Could not turn it on.'];
        for (const m of data.missing || []) parts.push(`${m.what} ${m.fix}`);
        // It took itself back, but Tailscale kept its entry: with the command to remove it (HB-0449).
        if (data.warning) parts.push(data.warning);
        // Another program's forward at the public port, left alone (HB-1862).
        if (data.notice) parts.push(data.notice);
        const why = html`${parts.map((part, i) => html`${i ? html`<br>` : ''}${part}`)}${/^https:\/\//.test(data.link || '') ? html`<br><a href="${data.link}" target="_blank" rel="noopener">Open Tailscale to allow Funnel</a>` : ''}`;
        $('reachErr').innerHTML = html`${why}`;
        // Check again (something may have changed), and keep the reason on screen: the re-render clears it.
        await loadReach(true).catch(() => {});
        $('reachErr').innerHTML = html`${why}`;
        return;
      }
      reachRender(data);
      toast('Public access is on');
      void loadConfig(); // invitation links are made for the public address from now on
    } catch (e) { $('reachErr').textContent = e.message; }
  });
}
async function reachTurnOff(btn) {
  if (!await askConfirm('Turn off public access? The public address stops working at once; people outside your network will need Tailscale again.', { yes: 'Turn off', danger: true })) return;
  await withBusy(btn, async () => {
    let offSucceeded = false, notice;
    try {
      ({ notice } = await api('/v1/public-access/off', { method: 'POST', body: {} }));
      offSucceeded = true;
      toast('Public access is off');
    } catch (e) {
      if (e.status !== 409 || !e.data?.warning) { $('reachErr').textContent = e.message; return; }
      reachOffWarning = e.data.warning;
      notice = e.data.notice;
      reachRender({ ...e.data, listening: false });
    }
    await loadReach(false, offSucceeded);
    // What Off left on the internet, or removed that was not its own to leave (HB-2109): only its answer says it, and the look clears it.
    const said = $('reachErr').textContent;
    if (notice && !said.includes(notice)) $('reachErr').textContent = [said, notice].filter(Boolean).join(' ');
    void loadConfig();
  });
}
const REACH_KINDS = {
  'public.signin': 'Signed in', 'public.second_factor': 'Second factor given', 'public.failure_burst': 'Too many failed sign-ins',
  'public.cleanup_incomplete': 'Public cleanup is incomplete',
  'public.signin_refused': 'Sign-in refused', 'public.on': 'Public access turned on', 'public.off': 'Public access turned off',
  'public.paused': 'Public access paused (a safeguard is off)', 'signed_out_everywhere': 'Signed out everywhere', 'second_factor.reset': 'Second factor reset',
  'second_factor.added': 'Second factor added', 'second_factor.removed': 'Second factor removed',
  'public.funnel_removed': 'Funnel forward removed (it reached another program)',
};
async function reachToggleLog() {
  const el = $('reachLog');
  if (!el.hidden) { el.hidden = true; return; }
  el.hidden = false; el.textContent = 'Loading…';
  try {
    const { entries } = await api('/v1/security/log');
    el.innerHTML = entries.length ? html`${entries.map((e) => {
      const d = e.detail || {};
      const bits = [d.device, d.from && `from ${d.from}`, d.newDevice && 'new device', d.method, d.at && `at ${d.at}`, d.bucket, d.why].filter(Boolean).join(' · ');
      return html`<div class="pair" style="gap:8px;align-items:center"><span><span class="sub">${new Date(e.at).toLocaleString()}</span> ${REACH_KINDS[e.kind] || e.kind}${e.who ? html` — <b>${e.who}</b>` : ''}${bits ? html` <span class="sub">${bits}</span>` : ''}</span>
        ${e.kind === 'public.signin' && e.ownerId ? html`<button data-owner="${e.ownerId}" data-who="${e.who || ''}" ${onAction('click', 'reachSignOut', [{ $: 'el' }])}>Sign out everywhere</button>` : ''}</div>`;
    })}` : '<span class="sub">Nothing yet.</span>';
  } catch (e) { el.textContent = e.message; }
}
async function reachSignOut(btn) {
  if (!await askConfirm(`Sign ${btn.dataset.who || 'this person'} out on every device? Their browsers and command-line sign-ins all end; they sign in again with their password.`, { yes: 'Sign out', danger: true })) return;
  try { await withBusy(btn, async () => { await api('/v1/security/sign-out/' + encodeURIComponent(btn.dataset.owner), { method: 'POST', body: {} }); toast('Signed out everywhere'); }, { on: 'failed' }); }
  catch (e) { toast(e.message); }
}

/** A sign-in from a new device, told in the app: to the person, and to the machine's owner. */
async function loadSecurityNotices() {
  const el = $('secNotice');
  if (!el || (appConfig.authMode ?? 'password') === 'password') return;
  const read = latest('security-notices');
  let r;
  try { r = await api('/v1/security/notices', { noRetry: true }); } catch { return; }
  if (!read.ok()) return;
  const notices = r.notices || [];
  // Nobody signed in anywhere: public access, or an adoption, is read and dismissed, with nothing to sign out of (HB-2109).
  const plain = n => n.kind === 'owner-adoption' || n.kind.startsWith('public.');
  const report = notices.find(plain), alert = notices.find(n => !plain(n));
  el.hidden = !report && !alert;
  const aboutMe = alert && (!alert.aboutOwner || !r.canSignOutOthers || !/sign .* out everywhere/.test(alert.text));
  el.innerHTML = html`${report && html`<div>${report.text}</div><button data-id="${report.id}" ${onAction('click', 'dismissSecurityNotice', [{ $: 'el' }])}>Dismiss</button>`}
    ${alert && html`<div>🔐 ${alert.text}</div><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
      ${aboutMe ? html`<button ${onAction('click', 'signOutEverywhere')}>Sign out on every device</button>`
        : html`<button data-owner="${alert.aboutOwner}" data-who="" ${onAction('click', 'reachSignOut', [{ $: 'el' }])}>Sign them out everywhere</button>`}
      <button data-id="${alert.id}" ${onAction('click', 'dismissSecurityNotice', [{ $: 'el' }])}>It was expected</button></div>`}`;
}
function clearSecurityNotice() {
  latest('security-notices');
  $('secNotice').hidden = true;
  $('secNotice').replaceChildren();
}
async function dismissSecurityNotice(btn) {
  try { await api(`/v1/security/notices/${encodeURIComponent(btn.dataset.id)}/seen`, { method: 'POST', body: {} }); } catch { /* shown again next time */ }
  await loadSecurityNotices();
}

// ---- auth ------------------------------------------------------------------

/** /v1/config. `publicAddress`: this page came in through the public listener (the server's isPublic,
 *  the same test its second factor goes by), not that a public address is set up. */
function rememberAppUrl(appUrl) { appConfig = { ...appConfig, appUrl }; }
let appConfig = { authMode: 'password' };

async function loadConfig() {
  try { appConfig = await (await fetch('/v1/config')).json(); } catch { /* keep default */ }
  // A hosted Hatchabot: the provider's notice, and who to ask for help.
  const nb = $('noticeBanner');
  if (nb) { nb.hidden = !appConfig.notice; if (appConfig.notice) nb.textContent = appConfig.notice; }
  const runBy = $('managedBy');
  if (runBy) {
    runBy.hidden = !appConfig.managed;
    if (appConfig.managed) runBy.innerHTML = html`Run by <b>${appConfig.managed.by}</b>: it keeps this Hatchabot upgraded, reachable and backed up.${/^https?:\/\//i.test(appConfig.managed.supportUrl || '') ? html` <a href="${appConfig.managed.supportUrl}" target="_blank" rel="noopener">Get help</a>` : ''}`;
  }
  const identity = appConfig.authMode === 'identity';
  const accounts = appConfig.authMode === 'accounts';
  const locals = !!appConfig.localAccounts;          // may be true in identity mode too
  const setup = accounts && appConfig.needsSetup;
  const claim = new URLSearchParams(location.search).get('claim');
  $('pwLogin').style.display = identity || accounts ? 'none' : '';
  $('idLogin').style.display = identity ? '' : 'none';
  $('acctLogin').style.display = locals && !setup && !claim ? '' : 'none';
  $('acctSetup').style.display = setup && !claim ? '' : 'none';
  // Under rootless Docker the code is needed here too: show the box open, and say so.
  if (setup && appConfig.setupCodeRequired && $('setupCodeBox')) {
    $('setupCodeBox').open = true;
    $('setupCodeBox').querySelector('summary').textContent = 'The setup code (needed on this machine too)';
  }
  // The installer's link carries the setup code after a "#" (scripts/first-run-link.sh):
  // fill it in, open the box, and take it out of the address bar at once.
  const fromLink = /(?:^#|&)setup=([0-9a-f]{4,32})(?:&|$)/i.exec(location.hash)?.[1];
  if (fromLink) {
    try { history.replaceState(null, '', location.pathname + location.search); } catch { /* keep going */ }
    if (setup && $('setupCode')) { $('setupCode').value = fromLink; if ($('setupCodeBox')) $('setupCodeBox').open = true; }
  }
  $('acctClaim').style.display = claim ? '' : 'none';
  // With both, Google is the owner's door and the form is everyone else's.
  $('acctLoginNote').textContent = identity
    ? 'Or sign in with the username and password you were given.'
    : 'Sign in with your account on this machine.';
  if (setup) $('loginDlg').querySelector('h3').textContent = 'Welcome to Hatchabot';
  // Its form is on the sign-in screen: where someone is signed in, claimWhileSignedIn asks instead, once that is known.
  if (claim && (appConfig.signInRequired || pageSignedOut)) { $('loginDlg').querySelector('h3').textContent = 'Set your password'; void loadClaim(claim); }
  applyClaudePlanPolicy();
  if (identity) loadGoogleButton();
}

async function startPageSession() {
  const startup = pageRequest();
  await loadConfig();
  if (startup.ok() && appConfig.signInRequired) showLogin(true);
  else if (!pageSignedOut) await refresh(true);
}

/**
 * A hosted Hatchabot (managed mode) takes Claude by API key only: a Claude
 * plan source would have the provider holding the customer's Claude.ai
 * credentials, which Anthropic's terms bar. The server refuses one; the app
 * does not offer it (Settings → AI sources, and the setup guide).
 */
function claudePlanOffered() { return appConfig?.claudePlan !== false; }
function applyClaudePlanPolicy() {
  if (claudePlanOffered()) return;
  $('aiKind')?.querySelector('option[value="subscription"]')?.remove();
  if ($('aiHostedNote')) $('aiHostedNote').hidden = false;
  if ($('aiAddSummary')) $('aiAddSummary').textContent = '— an API key, or a local model server';
  if ($('aiKind')) aiKindChanged();
}

// Google Identity Services renders the button and hands back a Google ID
// token; Identity Platform exchanges it for one of ours.
function loadGoogleButton() {
  const cid = appConfig.identity?.googleClientId;
  if (!cid || window.google?.accounts) return;
  const s = document.createElement('script');
  s.src = 'https://accounts.google.com/gsi/client';
  s.async = true;
  s.onload = () => {
    google.accounts.id.initialize({ client_id: cid, callback: onGoogleCredential });
    // Match the app theme (was hardcoded dark) — a light install got a black button.
    const gTheme = document.documentElement.dataset.theme === 'dark' ? 'filled_black' : 'outline';
    google.accounts.id.renderButton($('gsiBtn'), { theme: gTheme, size: 'large', text: 'signin_with' });
  };
  document.head.appendChild(s);
}

const idpUrl = (method) =>
  `https://identitytoolkit.googleapis.com/v1/accounts:${method}?key=${appConfig.identity.apiKey}`;

async function idpCall(method, body) {
  const res = await fetch(idpUrl(method), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(friendlyIdpError(data?.error?.message ?? 'Sign-in failed'));
  return data;
}

function friendlyIdpError(code) {
  const map = {
    EMAIL_EXISTS: 'That email already has an account — sign in instead.',
    EMAIL_NOT_FOUND: 'No account for that email.',
    INVALID_PASSWORD: 'Wrong password.',
    INVALID_LOGIN_CREDENTIALS: 'Wrong email or password.',
    USER_DISABLED: 'That account is disabled.',
    WEAK_PASSWORD: 'Password must be at least 6 characters.',
    OPERATION_NOT_ALLOWED: 'That sign-in method is not enabled for this project.',
    TOO_MANY_ATTEMPTS_TRY_LATER: 'Too many tries for now — wait a few minutes and try again.',
  };
  return map[String(code).split(' :')[0]] ?? String(code);
}

/** Trade a verified Identity Platform token for a Hatchabot session. */
async function startSession(idToken) {
  pageSignIns++; // through to the end of pageSignedIn, a reload for another account waits (HB-0491)
  try {
  const out = await api('/v1/session', { method: 'POST', body: { idToken } });
  // The cookie only carries the subject — remember the email locally so the
  // header can say WHO this browser is signed in as (all tabs share it).
  if (out.email) { try { localStorage.setItem('hatchabot_email', out.email); } catch {} }
  $('loginDlg').close();
  $('loginIdPw').value = '';
  await pageSignedIn();
  } finally { pageSignInEnded(); }
}

async function signOut() {
  // Only the server can end the session: its cookie is HttpOnly, so this page
  // cannot clear it. A logout that never got there (the network, the service
  // restarting) used to reload anyway, and the still-valid cookie showed the
  // app again as if signing out had worked. Say so instead; Sign out again retries.
  try { await api('/v1/logout', { method: 'POST' }); }
  catch (e) {
    if (e.message !== 'auth required') { // that one means already signed out
      // An answer is not "did not answer": at the public address a sign-out it could not save is refused (HB-0957).
      toast(e.status ? `Not signed out: ${e.message} This browser is still signed in. Try Sign out again.` : `Not signed out: Hatchabot did not answer (${e.message}). This browser is still signed in. Try Sign out again.`, 15000);
      return;
    }
  }
  try { localStorage.removeItem('hatchabot_email'); } catch {}
  // Forget Google's remembered pick, so the next sign-in shows the account
  // chooser (with "Use another account") instead of silently re-selecting
  // the same email — this is what makes account SWITCHING actually work.
  try { google.accounts.id.disableAutoSelect(); } catch { /* GSI not loaded */ }
  if (!window.__noReload) location.reload(); // the click-through check stays on the page
}

/**
 * Ends every session this person has, on every device: a sign-in left on a
 * borrowed or lost device otherwise kept working for its full 14 days
 * (review, 2026-09-29). Plain sign-out above still only forgets this browser.
 */
async function signOutEverywhere() {
  // Command-line tokens end too (2026-09-30): they never read the sign-in
  // generation, so "every device" left them working for up to 90 days.
  if (!await askConfirm('Sign out on every device? Every browser signed in as you, this one included, will need to sign in again. Command-line sign-ins are ended too; a Google-signed-in hatchabot CLI needs `hatchabot logout` on that computer.', { yes: 'Sign out', danger: true })) return;
  try { await api('/v1/logout/everywhere', { method: 'POST' }); }
  catch (e) { if (e.message !== 'auth required') toast(e.message); return; }
  try { localStorage.removeItem('hatchabot_email'); } catch {}
  try { google.accounts.id.disableAutoSelect(); } catch { /* GSI not loaded */ }
  toast('Signed out on every device.');
  if (!window.__noReload) location.reload(); // the click-through check stays on the page
}

async function onGoogleCredential(response) {
  try {
    const out = await idpCall('signInWithIdp', {
      postBody: `id_token=${encodeURIComponent(response.credential)}&providerId=google.com`,
      requestUri: location.origin,
      returnSecureToken: true,
    });
    await startSession(out.idToken);
  } catch (e) { $('loginErr').textContent = e.message; }
}

/**
 * An account made with an email and a password must confirm its address
 * before it may sign in (the server refuses an unverified email: anyone could
 * sign up as anyone). Identity Platform sends that email only when asked, and
 * the app never asked: a new account met "Verify your email address" with no
 * email to verify it by. The token is kept so "Send the link again" can ask.
 */
let idVerifyToken = '';
function idShowVerify(idToken, text) {
  idVerifyToken = idToken;
  $('loginErr').textContent = '';
  $('idVerifyText').textContent = text;
  $('idVerify').hidden = false;
}
async function idSendVerification(idToken, email) {
  await idpCall('sendOobCode', { requestType: 'VERIFY_EMAIL', idToken });
  idShowVerify(idToken, `We sent a link to ${email}. Open it, then come back here and press Sign in.`);
}
async function idResendVerification() {
  try { await idSendVerification(idVerifyToken, $('loginEmail').value.trim()); }
  catch (e) { $('loginErr').textContent = e.message; }
}

async function idSignIn() {
  try {
    const out = await idpCall('signInWithPassword', {
      email: $('loginEmail').value.trim(), password: $('loginIdPw').value, returnSecureToken: true,
    });
    try { await startSession(out.idToken); }
    catch (e) {
      if (!/^Verify your email/.test(e.message)) throw e;
      // The password was right; the address is not confirmed yet.
      idShowVerify(out.idToken, `${out.email || 'Your email address'} is not verified yet. Open the link we sent, then press Sign in.`);
    }
  } catch (e) { $('loginErr').textContent = e.message; }
}

async function idSignUp() {
  try {
    const email = $('loginEmail').value.trim();
    const out = await idpCall('signUp', { email, password: $('loginIdPw').value, returnSecureToken: true });
    // No session yet: the server would refuse it until the address is confirmed.
    await idSendVerification(out.idToken, out.email || email);
  } catch (e) { $('loginErr').textContent = e.message; }
}

/** Plain http, and not this machine: a sign-in here crosses the network in the clear (HB-0109). */
function plainHttpFromAfar(loc = location) {
  return loc.protocol === 'http:' && !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(loc.hostname);
}
/**
 * The one config read a closed sign-in screen waits on: requests that find the session gone
 * together open it once. Each read of its own opened it as it came, and one that came after a
 * sign-in put the screen back over the page (HB-0951).
 */
let loginOpening = null;
function showLogin(configLoaded = false) {
  pageSessionEnded();
  if ($('sfBlock')) $('sfBlock').hidden = true; // the next sign-in is judged afresh
  if (!$('loginDlg').open && !loginOpening) {
    $('loginErr').textContent = '';
    $('idVerify').hidden = true;
    $('loginPlainHttp').hidden = !plainHttpFromAfar();
    loginOpening = (configLoaded ? Promise.resolve() : loadConfig()).then(() => {
      // Signed in meanwhile (another tab, or a read that found a session): no sign-in screen.
      if ($('loginDlg').open || !pageSignedOut) return;
      $('loginDlg').showModal();
      (appConfig.authMode === 'identity' ? $('loginEmail') : $('loginPw')).focus();
    }).finally(() => { loginOpening = null; });
  }
}
/**
 * "Forgot password?" A reset link goes to the Telegram account already proven
 * to be yours, through a bot you have talked to — and to nowhere else. The
 * answer is the same whether or not the account exists, so this page cannot
 * be used to find out who has one; it says what to do in every case instead.
 */
async function forgotPassword() {
  const username = ($('loginUser').value || '').trim() || (await askText('Your username:') || '').trim();
  if (!username) return;
  const out = $('forgotOut');
  out.textContent = 'Sending…';
  try { await api('/v1/local-accounts/recover', { method: 'POST', body: { username } }); } catch { /* same answer regardless */ }
  out.innerHTML = html`If <b>${username}</b> has used Telegram with Hatchabot, a reset link is on its way there now —
    from one of your agents' bots, valid for 15 minutes. Your current password keeps working until you use it.
    <br><br>No message? Use your <a href="#" ${onAction('click', 'showRecoverForm', [], 'prevent')}>recovery code</a>,
    or ask whoever runs this machine to send you a reset link from ⚙ Settings → You.
    If that is <b>you</b> and you have no code, run <code>hatchabot accounts reset-password ${username}</code> on the machine itself.${appConfig.publicAddress ? html`
    <br><br>This is the public address: here a reset can be asked for once an hour, and <b>an account that owns this machine is recovered at the private address only</b> (on your network or your tailnet), by link or by recovery code.` : ''}`;
}

/** An invitation link: show who it is for, then let them choose a password. */
// loadConfig runs more than once on a page (at start, and again when the
// first request finds no session), so this must be safe to repeat. It used to
// replace the lede for a reset — deleting #claimFor — and the second pass then
// crashed on the missing element: "Cannot set properties of null" on every
// Telegram reset link (found 2026-09-23).
let claimLoaded = null;
async function loadClaim(code) {
  if (claimLoaded === code) return;
  claimLoaded = code;
  try {
    const r = await api('/v1/local-accounts/claim?code=' + encodeURIComponent(code));
    $('claimUser').value = r.username;
    // A reset reads as one, not as a second invitation. The whole lede is
    // written each time, never patched.
    $('claimLede').innerHTML = r.reset
      ? html`Choose a new password for <b>${r.username}</b>. Your old one stops working once you do.`
      : r.owner
        ? html`This Hatchabot is yours, <b>${r.username}</b>. Choose a password and you're in.`
        : html`You've been invited as <b>${r.username}</b>. Choose a password and you're in.`;
  } catch (e) {
    claimLoaded = null;
    $('loginErr').textContent = e.message;
    $('acctClaim').style.display = 'none';
    $('acctLogin').style.display = '';
  }
}

/**
 * An invitation or reset link opened where someone is signed in. The sign-in screen, which holds its form, does not come
 * up for them, so the app opened as that person and the link did nothing, without a word (HB-2153). Say whom it is for,
 * as the form does, and ask: nobody is signed out unasked. After a sign-out the page loads again, with the form.
 */
async function claimWhileSignedIn() {
  const code = new URLSearchParams(location.search).get('claim');
  if (!code || !appConfig.localAccounts) return;
  const putAway = () => history.replaceState(null, '', location.pathname); // out of the address, or each reload asks again
  try {
    const link = await api('/v1/local-accounts/claim?code=' + encodeURIComponent(code));
    const use = await askConfirm(`This link lets ${link.username} choose a ${link.reset ? 'new ' : ''}password. This browser is signed in already. Sign out here, and use the link?`, { yes: 'Sign out and use it', no: 'Stay signed in' });
    if (use) await signOut(); else if (!pageSignedOut) putAway();
  } catch (e) {
    if (e.status === 404) putAway();
    toast(`${e.message} You are still signed in here.`, 15000);
  }
}

async function acctClaimSubmit() {
  const signIn = latest.now('sessionEnd');
  const code = new URLSearchParams(location.search).get('claim');
  // Signing in through to the end of pageSignedIn: a reload for another account waits (HB-0491).
  await pageSigningIn(() => withBusy($('claimBtn'), async () => {
    // What was sent is what is saved: the field is still open while the answer comes (HB-1133).
    const password = $('claimPw').value;
    try {
      const r = await api('/v1/local-accounts/claim', { method: 'POST', body: { code, password } });
      await rememberPassword(r.username, password);
      history.replaceState(null, '', location.pathname);   // the code is spent
      $('loginDlg').close(); $('claimPw').value = '';
      await loadConfig(); await pageSignedIn(r.recoveryCode ? () => showRecoveryCode(r.recoveryCode, '', r.id, { here: signIn.ok() }) : undefined); // the owner, arriving from a command-line setup
    } catch (e) { $('loginErr').textContent = e.message; }
  }));
}

/** Offer the browser's password manager the credential explicitly: a dialog
 *  that never navigates doesn't always trip Chrome's own heuristic. */
async function rememberPassword(id, password) {
  try {
    if (window.PasswordCredential && navigator.credentials?.store) {
      await navigator.credentials.store(new PasswordCredential({ id, password, name: id }));
    }
  } catch { /* the browser declined; the form markup still offers to save */ }
}

/** Accounts mode: username + password against this installation's own list. */
async function acctSignIn() {
  // Signing in through to the end of pageSignedIn: a reload for another account waits (HB-0491).
  await pageSigningIn(() => withBusy($('acctLoginBtn'), async () => {
    // The pair that signed in is the pair offered to the password manager: read
    // again after the answer, it was whatever the fields held by then (HB-1133).
    const username = $('loginUser').value.trim(), password = $('loginAcctPw').value;
    try {
      await api('/v1/login', { method: 'POST', body: { username, password } });
      await rememberPassword(username, password);
      $('loginDlg').close(); $('loginAcctPw').value = '';
      await loadConfig(); await pageSignedIn();
    } catch (e) { $('loginErr').textContent = e.message === 'auth required' ? 'Wrong username or password' : e.message; }
  }));
}

/** First run: create account #1, which adopts anything a password-mode
 *  installation already owned. */
async function acctBootstrap() {
  const signIn = latest.now('sessionEnd');
  // Signing in through to the end of pageSignedIn: a reload for another account waits (HB-0491).
  await pageSigningIn(() => withBusy($('setupBtn'), async () => {
    const username = $('setupUser').value.trim(), password = $('setupPw').value; // as sent, also saved (HB-1133)
    try {
      const r = await api('/v1/local-accounts/bootstrap', { method: 'POST', body: { username, password, setupCode: $('setupCode').value.trim() || undefined } });
      await rememberPassword(username, password);
      $('loginDlg').close(); $('setupPw').value = '';
      if (r.adopted) toast(`Account created — it adopted ${r.adopted} existing record${r.adopted === 1 ? '' : 's'}.`);
      await loadConfig(); await pageSignedIn(r.recoveryCode ? () => showRecoveryCode(r.recoveryCode, [RECOVERY_LEDE, r.adoptionNotice].filter(Boolean).join(' '), r.id, { here: signIn.ok() }) : undefined);
    } catch (e) { $('loginErr').textContent = e.message; }
  }));
}

/** Accounts mode only: the roster (host owner) and your own password. */
async function loadAccounts(request = openingRequest($('aiDlg'))) {
  // One shared password: offer the way out of it, and nothing else here.
  if ($('familyOn')) $('familyOn').hidden = (appConfig.authMode ?? 'password') !== 'password';
  // Google sign-in with local accounts beside it: the Google owner has no
  // local account of its own, but manages everyone else's (night review).
  // Someone signed in with one of those accounts has one, and manages their
  // own password and recovery code: told apart by whether it answers (HB-1138).
  const withGoogle = appConfig.authMode === 'identity' && appConfig.localAccounts;
  if (appConfig.authMode !== 'accounts' && !withGoogle) return;
  let me, meErr;
  const readMe = async () => { try { me = await api('/v1/local-accounts/me', { requestSession: request, identifyOwner: true }); } catch (e) { meErr = e; } };
  if (withGoogle) await readMe();
  if (!request.ok()) return;
  // Only "no such account" (404) is the Google owner: a read that failed (the network, a 5xx) took a password
  // member for them, who then saw neither section (HB-1281).
  const googleOwner = withGoogle && !me && meErr?.status === 404;
  // The Google owner: no section of a password account's, nor what a read that failed said in it before (HB-1281 review).
  if (googleOwner) { $('acctSelf').hidden = true; $('recoveryStatus').textContent = ''; }
  else {
    $('acctSelf').hidden = false;
    if (!me && !withGoogle) await readMe();
    if (!request.ok()) return;
    // Not read: their own section says so, and nobody else's accounts are listed for them.
    if (!me) { $('recoveryStatus').textContent = `Your account could not be read just now: ${meErr?.message ?? 'no answer'}. Open this again in a moment.`; $('acctAdmin').hidden = true; return; }
    renderRecoveryStatus(me.recoveryCodeCreatedAt);
    if (!me.hostOwner) { $('acctAdmin').hidden = true; return; }
    $('acctAdmin').hidden = false;
  }
  try {
    const rows = await api('/v1/local-accounts', { requestSession: request, identifyOwner: true });
    if (!request.ok()) return;
    request.secret($('acctList'), () => { $('acctList').textContent = ''; });
    $('acctAdmin').hidden = false;
    $('acctList').innerHTML = html`${rows.map(a => html`<div class="pair" style="gap:8px;align-items:center">
      <b>${a.username}</b>${a.hostOwner ? html` <span class="chip">host owner</span>` : ''}
      ${a.pending ? html`<span class="chip">invitation not accepted yet</span>` : a.invitationExpired ? html`<span class="chip">invitation expired</span>` : html`<span class="sub">${a.agents} agent${a.agents === 1 ? '' : 's'}</span>`}
      <span style="margin-left:auto;display:flex;gap:6px">
        ${a.pending && !a.claimPath ? html`<span class="sub" title="An invitation link is a way into that account, so it is not listed at the public address">invitation link: at the private address</span>`
          : a.pending ? html`<button ${onAction('click', 'copyAccountInvite', [`${(a.claimPath ?? '') ?? ''}`, `${(a.claimExpires ?? '') ?? ''}`])}>Copy invitation</button>`
          : a.invitationExpired ? html`<button ${onAction('click', 'sendResetLink', [`${a.id ?? ''}`, `${a.username ?? ''}`, true])} title="The old link no longer works; this makes a new one">Send a new invitation</button>`
          : a.hostOwner ? '' : html`<button ${onAction('click', 'sendResetLink', [`${a.id ?? ''}`, `${a.username ?? ''}`])} title="They choose a new password themselves; you never see it">Send a reset link</button>`}
        ${a.hostOwner ? '' : html`<button class="danger" ${onAction('click', 'removeAccount', [`${a.id ?? ''}`, `${a.username ?? ''}`])}>Remove</button>`}
      </span></div>`)}`;
  } catch (e) { if (!request.ok()) return; if (googleOwner) $('acctAdmin').hidden = true; else $('acctList').textContent = e.message; }
}

/**
 * Shared password → an account per person. The server writes the .env and
 * restarts itself; this waits for it to come back and sends you to sign in.
 */
async function turnOnFamilyAccounts(btn) {
  const request = openingRequest($('aiDlg'));
  const username = $('famUser').value.trim(), password = $('famPw').value;
  $('famErr').textContent = '';
  if (!await askConfirm(`Turn on family accounts, with you as "${username}"?\n\nYour account takes over the fleet. Shared-owner CLI tokens end, and you can make a new one in Settings → Security. Open pairing windows for the shared owner close. Your chats keep working. Confirm any carried-over Telegram or Discord in Settings before it can receive reset links. Hatchabot restarts once and you sign in with this username.\n\nThis can't be undone — a shared password again would put everyone's agents behind one person.`, { yes: 'Turn on', danger: true, signal: request.signal }) || !request.ok()) return;
  try {
    await withBusy(btn, async () => {
      // Held from its sending until its code is on the screen or kept for its person: the server restarts as it answers,
      // and a reload for the account it makes waits for the answer, not to lose the code (pageHold, HB-1972).
      let late = false, shown;
      const r = await pageHold(async () => {
        const answer = await api('/v1/auth/family-accounts', { requestSession: request, method: 'POST', body: { username, password } });
        late = !request.ok();
        if (late) shown = familyCodeLater(answer, username, request.ownerId);
        // The recovery code first, shown once — the restart below reloads the page.
        else if (answer.recoveryCode) {
          shown = showRecoveryCode(answer.recoveryCode, ['Your recovery code lets you get back in if you forget your password. Save it somewhere safe — it is shown only now.', answer.adoptionNotice].filter(Boolean).join(' '),
            answer.ownerId, { here: true, conversion: request, away: familyCodeAway(request.ownerId) });
        }
        return answer;
      });
      await shown;
      if (late || !request.ok()) return;
      if (!r.restarting) {
        $('famErr').innerHTML = html`Done — now restart Hatchabot (<code>./scripts/restart.sh</code>) and sign in as <b>${username}</b>. ${r.adoptionNotice || ''}`;
        return;
      }
      toast('Switching to family accounts — back in a few seconds.', 10000);
      // Wait for the restart, then land on the sign-in screen.
      for (let i = 0; i < 40; i++) {
        await sleep(1000);
        if (!request.ok()) return;
        try { const c = await fetch('/v1/config').then(x => x.json()); if (request.ok() && c.authMode === 'accounts') { location.reload(); return; } } catch {}
      }
      if (request.ok()) location.reload();
    }, { busy: 'Switching…', done: 'Turn on family accounts', on: 'failed' });
  } catch (e) { if (request.ok()) $('famErr').textContent = e.message; }
}

/**
 * The switch to family accounts answered after Settings closed (HB-1972): it went through, and the recovery code it
 * brought is the new account's only one. Kept, as other codes cut short are (pageSecretLater), for the new account's
 * own id: shown once it signs in, after the restart. The shared password's owner who asked (`asker`) is the same id on
 * every install with a shared password, so a read that names it says nothing of which install or session this is:
 * the code goes on waiting (familyCodeAway). A read that names anyone else gets a notice, without the code, of where to
 * make a new one. Its words say what Settings would have: the username to sign in with, and the restart.
 */
function familyCodeLater(r, username, asker) {
  if (!r?.recoveryCode) return;
  const issued = pageCodesIssued('recovery', r.ownerId), away = familyCodeAway(asker);
  const lede = [`Family accounts are on: you sign in as "${username}" from now on${r.restarting ? '' : ', once Hatchabot has been restarted (./scripts/restart.sh)'}.`,
    'Your recovery code lets you get back in if you forget your password. Save it somewhere safe — it is shown only now.', r.adoptionNotice].filter(Boolean).join(' ');
  return pageSecretLater(r.ownerId || '', () => showRecoveryCode(r.recoveryCode, lede, r.ownerId, { issued, away }), 'recovery', issued, away);
}
/**
 * What goes with the family switch's recovery code wherever it waits (HB-1972): a read naming the shared password's
 * owner who asked (`passes`) lets it wait on for the new account, and a read naming anyone else says this (`lost`),
 * not pageSecretLost, whose words do not fit a switch.
 */
function familyCodeAway(asker) {
  return {
    passes: asker || undefined,
    lost: 'Family accounts are on. The new account\'s recovery code was not saved on this page, and it is not shown to the account signed in here now. If it was not saved, sign in with the username chosen when family accounts were turned on, and make a new one: Settings → You → Recovery code. The new one replaces it.',
  };
}

async function addAccount(btn) {
  const request = openingRequest($('aiDlg'), undefined, latest('output', $('acctInviteOut')));
  await request.busy(btn, async () => {
    try {
      const r = await api('/v1/local-accounts', { requestSession: request, method: 'POST', body: { username: $('acctNewUser').value.trim() } });
      if (!request.ok()) return;
      // The step everyone forgets: an account with no source can't do anything.
      const sourceNote = $('acctShareSource').checked ? await shareSourceForInvite(request) : '';
      if (!request.ok()) return;
      $('acctNewUser').value = '';
      const url = (appConfig?.linkUrl || appConfig?.appUrl || location.origin).replace(/\/$/, '') + r.claimPath;
      request.secret($('acctInviteOut'));
      $('acctInviteOut').style.display = '';
      $('acctInviteOut').textContent = url;
      $('acctInviteNote').textContent = sourceNote; // stays: the toast is gone in seconds
      const copied = await request.copy(url);
      if (!request.ok()) return;
      const said = copied ? 'Invitation copied — send it to them. It expires in 48 hours.' : 'Invitation ready — copy the link below.';
      toast(sourceNote ? `${said} ${sourceNote}` : said, sourceNote ? 12000 : 7000);
      await loadAccounts(request);
    } catch (e) { if (request.ok()) toast(e.message); }
  });
}

/**
 * "Share my AI source with them": what it is for is that the new account has a
 * source. One already shared does that, so no second private source is opened
 * up (HB-0408). Says, in words, what was done or why nothing was.
 */
async function shareSourceForInvite(request) {
  const read = () => readProfiles(verifyListIdentity(request), request);
  const rows = await read().catch(() => undefined);
  if (!rows || !request.ok()) return 'No new source was shared because the source list could not be verified.';
  // Not a machine login shared before the server began refusing that: it never runs another account's agent.
  const shared = rows.find(p => p.shared && p.credential !== 'machine-login');
  if (shared) return `They can use ${shared.name}, which is already shared; nothing more was shared.`;
  const p = rows.find(x => x.mine !== false && x.credential !== 'machine-login');
  if (!p) return 'No AI source was shared: you have none that can be (a machine login is never shared this way), so they will need their own.';
  try {
    await api(`/v1/ai-profiles/${p.id}`, { requestSession: request, method: 'PATCH', body: { shared: true } });
  } catch (e) { return `${p.name} could not be shared (${e.message}), so they have no AI source yet.`; }
  if (request.ok() && await read().catch(() => undefined) && request.ok() && $('aiList')?.childElementCount) renderAiList();
  return `${p.name} is now shared with everyone on this server, and they spend on it.`;
}

async function copyAccountInvite(path, expires) {
  const request = openingRequest($('aiDlg'), $('acctList'), latest('output', $('acctInviteOut')));
  const url = (appConfig?.linkUrl || appConfig?.appUrl || location.origin).replace(/\/$/, '') + path;
  // Its real end: a one-time sign-in link replaces the 48-hour code with one good 15 minutes.
  const copied = await request.copy(url);
  if (!request.ok()) return;
  if (copied) toast(`Invitation copied${expires ? ` — it expires ${new Date(expires).toLocaleString()}` : ''}.`, 7000);
  else {
    const out = $('acctInviteOut');
    request.secret(out); out.textContent = url; out.style.display = '';
    toast('Invitation ready below — select it and copy it.' + (expires ? ' It expires ' + new Date(expires).toLocaleString() + '.' : ''), 12000);
  }
}

/**
 * A reset link, the same kind as an invitation: they choose their own new
 * password and you never learn it. Their old one keeps working until they use
 * the link, so sending one never locks anybody out. `invitation`: the same
 * link renews an invitation that expired, for someone with no password yet.
 */
async function sendResetLink(id, username, invitation = false) {
  const request = openingRequest($('aiDlg'), undefined, latest('output', $('acctInviteOut')));
  const what = invitation ? 'New invitation' : 'Reset link';
  try {
    const r = await api(`/v1/local-accounts/${id}/reset-link`, { requestSession: request, method: 'POST', body: {} });
    if (!request.ok()) return;
    const url = (appConfig?.linkUrl || appConfig?.appUrl || location.origin).replace(/\/$/, '') + r.claimPath;
    request.secret($('acctInviteOut'));
    $('acctInviteOut').style.display = '';
    $('acctInviteOut').textContent = url;
    $('acctInviteNote').textContent = '';
    // The row first, not behind the clipboard: a copy the browser never answers (a tab without
    // focus, a question it put to the person) left the row saying "invitation expired" (HB-1694).
    const listed = invitation ? loadAccounts(request) : undefined;
    const copied = await request.copy(url);
    if (!request.ok()) return;
    toast(`${what} ${copied ? 'copied' : 'ready below'} — send it to ${username}. It works once and expires in 48 hours.`, 9000);
    await listed;
  } catch (e) { if (request.ok()) toast(e.message); }
}

async function removeAccount(id, username) {
  if (!await askConfirm(`Remove the account ${username}? Their agents must be gone first.`, { yes: 'Remove', danger: true })) return;
  try { await api(`/v1/local-accounts/${id}`, { method: 'DELETE' }); toast('Account removed'); await loadAccounts(); }
  catch (e) { toast(e.message); }
}

/** Shown once, with no way to see it again — so it asks to be saved, and
 *  Escape does not dismiss it before that. */
document.addEventListener('DOMContentLoaded', () => {
  // Status, Bulk actions, Settings and New live in the header (Chris, 2026-09-26).
  const acts = $('v2HubActions'), acct = document.querySelector('#v2Header .v2acct');
  if (acts && acct) acct.parentNode.insertBefore(acts, acct);
  $('recoveryDlg')?.addEventListener('cancel', (e) => { e.preventDefault(); if ($('recoverySaved').checked) closeRecoveryCode(); });
  // Esc is stopped at the key as well: a browser lets a second Esc past a refused 'cancel'. On the document, first,
  // so an Esc whose target is outside the dialog (the page behind, the body) is stopped too.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if ($('sfDlg').open || ($('recoveryDlg').open && !$('recoverySaved').checked) || ($('backupDlg').open && !$('backupSaved').checked)) e.preventDefault();
  }, true);
  // Gone from the page when the dialog closes: a one-time code must not sit in the DOM for the next person at the keyboard.
  // (Not when it is open again by then: the event comes a task after the close, and a code put away can be back.)
  $('recoveryDlg')?.addEventListener('close', recoveryCodeClosed);
  // Backup codes, the same way: not before "I've saved them". After it, a click outside or Esc is Done, so they
  // leave the page and what waits on them goes on (a bare close left both, and a passkey's setup waiting for ever).
  $('backupDlg')?.addEventListener('cancel', (e) => { e.preventDefault(); if ($('backupSaved').checked) closeBackupCodes(); });
  // The second-factor prompt goes only by its own buttons: closed any other way, its request waited for ever, and so did every later prompt.
  $('sfDlg')?.addEventListener('cancel', (e) => e.preventDefault());
  // Closed anyway (a browser that lets a second Esc through) while its request still waits: shown again.
  $('sfDlg')?.addEventListener('close', () => { if (sfPending && !$('sfDlg').open) $('sfDlg').showModal(); });
});
function closeRecoveryCode() { $('recoveryDlg').close(); recoveryCodeClosed(); }
function recoveryCodeClosed() {
  if ($('recoveryDlg').open) return;
  $('recoveryCode').textContent = '';
  const done = recoveryResolve; recoveryResolve = null;
  done?.();
  pageReloadWhenQuiet(); // one waiting for it (HB-0491)
}
/**
 * Shows the code once; resolves when it is closed. `lede`: the words over it, as text or html`…` (none: the dialog's own
 * words, RECOVERY_LEDE; an earlier code's stayed, such as "You are back in", HB-1636).
 * `ownerId`: whose it is, when the server said (pageSecretShown).
 * `here`: for whoever is at this page now, whatever the page last read or could not read: what their own sign-in brought,
 * or the shared password's owner becoming an account.
 */
let recoveryResolve = null;
/** The recovery dialog's own words (web/index.html, #recoveryLede): plain text, put back for a code shown with none of its own. */
const RECOVERY_LEDE = $('recoveryLede').textContent;
function showRecoveryCode(code, lede, ownerId, { here = false, conversion, issued = pageCodesIssued('recovery', ownerId), away } = {}) {
  if ($('loginDlg').open || (pageSignedOut && !here)) return pageSecretLater(ownerId, () => showRecoveryCode(code, lede, ownerId, { issued, away }), 'recovery', issued, away);
  if (!conversion?.ok() && pageSecretNotHere(ownerId, 'recovery')) return Promise.resolve();
  if (!issued.ok()) return pageCodesDisplaced(issued);
  const over = pageSecretOver($('recoveryDlg'));
  $('recoveryCode').textContent = code;
  $('recoveryLede').innerHTML = html`${lede || RECOVERY_LEDE}`;
  $('recoverySaved').checked = false;
  $('recoveryDone').disabled = true;
  if (!$('recoveryDlg').open) $('recoveryDlg').showModal();
  pageSecretShown($('recoveryDlg'), ownerId, issued, away);
  return new Promise((res) => { recoveryResolve = over(res); });
}
function downloadRecoveryCode() {
  const who = ($('recUser').value || $('setupUser').value || '').trim();
  const text = `Hatchabot recovery code${who ? ` for ${who}` : ''}\n${location.origin}\n\n${$('recoveryCode').textContent}\n\n` +
    'Use it on the sign-in screen: "Use a recovery code". It works once.\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = 'hatchabot-recovery-code.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
async function newRecoveryCode(btn) {
  const request = openingRequest($('aiDlg')), current = $('recCurPw').value;
  await request.busy(btn, async () => {
    const end = await pageCodesTurn('recovery'); // after any code asked for before, shown first (pageCodesTurn)
    try {
      const r = await pageHold(() => api('/v1/local-accounts/me/recovery-code', { requestSession: request, method: 'POST', body: { current } }));
      if (!request.ok()) {
        // Cut short, but made: the old code no longer works, so this one goes to its person once a read says they are
        // still the one here, or is said lost (HB-0523), as sfKeepIssuedCodes does for backup codes.
        const issued = pageCodesIssued('recovery', r.ownerId);
        await pageSecretLater(r.ownerId || '', () => showRecoveryCode(r.recoveryCode, '', r.ownerId, { issued }), 'recovery', issued);
        return;
      }
      $('recCurPw').value = '';
      renderRecoveryStatus(new Date().toISOString());
      await showRecoveryCode(r.recoveryCode, '', r.ownerId);
    } catch (e) { if (request.ok()) toast(e.message); }
    finally { end(); }
  });
}
function renderRecoveryStatus(createdAt) {
  const el = $('recoveryStatus');
  if (!el) return;
  el.innerHTML = createdAt
    ? html`You have one, made ${new Date(createdAt).toLocaleDateString()}. If you have lost it, make a new one.`
    : '<b style="color:var(--warn)">You have none.</b> Without one, a forgotten password needs Telegram or a terminal on this machine. Make one and keep it somewhere safe.';
}
function showRecoverForm() {
  $('recUser').value = ($('loginUser').value || '').trim();
  $('acctLogin').style.display = 'none';
  $('acctRecover').style.display = '';
  $('loginErr').textContent = '';
  ($('recUser').value ? $('recCode') : $('recUser')).focus();
}
function hideRecoverForm() {
  $('acctRecover').style.display = 'none';
  $('acctLogin').style.display = '';
  $('loginErr').textContent = '';
}
async function acctRecoverSubmit() {
  const signIn = latest.now('sessionEnd');
  // Signing in through to the end of pageSignedIn: a reload for another account waits (HB-0491).
  await pageSigningIn(() => withBusy($('recBtn'), async () => {
    const password = $('recPw').value; // as sent, also saved (HB-1133)
    try {
      const r = await api('/v1/local-accounts/recover-with-code', { method: 'POST', body: { username: $('recUser').value.trim(), code: $('recCode').value, password } });
      // The new code is the newest from its answer on: an older one kept for this person is not given back over it while
      // the sign-in reads the fleet, but done with at once (pageCodesIssued, HB-1971).
      const issued = pageCodesIssued('recovery', r.ownerId);
      await rememberPassword(r.username, password);
      $('loginDlg').close(); $('recPw').value = ''; $('recCode').value = ''; hideRecoverForm();
      await loadConfig();
      await pageSignedIn(() => showRecoveryCode(r.recoveryCode, html`<b>You are back in.</b> Your old code is used up — this is your new one. Save it somewhere safe, away from this computer.`, r.ownerId, { here: signIn.ok(), issued }));
    } catch (e) { $('loginErr').textContent = e.message; }
  }));
}

async function changeMyPassword(btn) {
  await withBusy(btn, async () => {
    try {
      await api('/v1/local-accounts/me/password', { method: 'POST', body: { current: $('acctCurPw').value, password: $('acctNewSelfPw').value } });
      $('acctCurPw').value = ''; $('acctNewSelfPw').value = '';
      toast('Password changed');
    } catch (e) { toast(e.message); }
  });
}

async function doLogin() {
  // Signing in through to the end of pageSignedIn: a reload for another account waits (HB-0491).
  await pageSigningIn(() => withBusy($('loginBtn'), async () => {
    try {
      await api('/v1/login', { method: 'POST', body: { password: $('loginPw').value } });
      $('loginDlg').close(); $('loginPw').value = '';
      await pageSignedIn();
    } catch (e) { $('loginErr').textContent = e.message === 'auth required' ? 'Wrong password' : e.message; }
  }));
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !$('loginDlg').open) return;
  // Forms handle Enter themselves; only the Google panel needs this.
  if (e.target instanceof HTMLElement && e.target.closest('form')) return;
  if (appConfig.authMode === 'identity') idSignIn();
});
// dialogs shouldn't be escapable into a broken page when auth is required
$('loginDlg')?.addEventListener('cancel', (e) => e.preventDefault());
$('loginDlg')?.addEventListener('keydown', (e) => { if (e.key === 'Escape') e.preventDefault(); });

// The caller's own account (email + linked Telegram). Drives the "That's me"
// button on pairing cards and the Telegram line under Settings → You.
let myAccount = {};
/**
 * What only the machine's owner can use, hidden from anyone else: every save
 * there would be refused (HB-0443). Only on a known "no": a failed read of the
 * account leaves them showing, and the server guards them either way.
 */
function paintMachineOwnerOnly() {
  for (const id of ['extraKeysHead', 'mediaKeyDrawer', 'searchKeyDrawer', 'addRunnerBlock', 'botInvDrawer']) $(id).hidden = myAccount.hostOwner === false;
}
/**
 * Who this page is for. Sign out reloads, but a session that ends by a 401 and a
 * sign-in do not, so the page itself outlives the person (HB-0446). When the session
 * ends the chat leaves the page at once; what it held waits, out of sight, until the
 * next account is read. The same account gets it back. Another finds nothing of the
 * last one's, here or in what the page held for them. Read again on each meta refresh,
 * which also catches another tab having signed in as someone else.
 */
let pagePerson = null, pagePersonAway = false, pageCleared = false, pageSignedOut = false;
function pageSessionEnded() {
  latest('sessionEnd');
  clearSecurityNotice();
  latest('pageSession');
  setRequestOwner(null);
  sfDrop(); // a request waiting on a prompt for this session is not sent under the next one
  runPageHooks('accountLeaving', false);
  runPageHooks('accountDialogsClosing', false);
  pageSignedOut = true;
  pagePersonAway = true; pageCleared = false;
  window.__sfEnrolShown = false; // whoever comes next is taken to add a factor if they need one
  latest('account'); // a read begun in that session does not say who comes next
  pageSecretsPutAway();
  runPageHooks('sessionEnded');
}
function pagePersonIs(ownerId, readingFleet = false) {
  if (!ownerId) return;
  const another = pagePerson ? pagePerson !== ownerId : pagePersonAway;
  const changed = !!pagePerson && pagePerson !== ownerId; // this page showed someone else (not: it never knew who)
  const first = !pagePerson, arriving = first || another || pagePersonAway;
  if (first) latest('firstPageIdentity');
  if (another || pagePersonAway) latest('pageSession');
  pagePerson = ownerId; pagePersonAway = false; pageSignedOut = false; // a read that works: signed in (here, or in another tab)
  setRequestOwner(ownerId);
  if (first || pageCleared) {
    for (const [dlg, whose] of pageSecretOwner) {
      if (dlg.open && whose && whose !== ownerId) {
        if (dlg === $('backupDlg')) closeBackupCodes(); else closeRecoveryCode();
      }
    }
  }
  if (sfPending && (!sfPending.ok() || (sfPending.for && sfPending.for !== ownerId))) sfDrop(); // raised for someone else
  const cleared = pageCleared; pageCleared = false;
  if (another) {
    if (changed && !cleared) { window.__sfEnrolShown = false; $('sfBlock').hidden = true; }
    if (!cleared) pageClearLast(ownerId);
    else clearSecurityNotice();
    runPageHooks('accountChanged', changed && !readingFleet);
  }
  pageSecretsBack(ownerId);
  if (arriving) runPageHooks('accountIdentified');
  if (changed) { pageReloadWanted = true; pageReloadWhenQuiet(); }
}
/**
 * Another account than the one this page showed: the page loads again, so nothing of the last person's is left in
 * it, in a field or in what the page held for them (HB-0491). pageClearLast has already taken off what it knows of,
 * which covers the wait. Not while a second-factor step is under way, which a reload would lose: a sign-in still
 * finishing (and the recovery code it shows), the second-factor prompt (a passkey's included) and the request it was
 * asked for, an authenticator app being added, a passkey being made, a request for new codes, backup codes or a
 * recovery code on the screen or waiting for their person, a notice of codes not shown here (pageSecretLost). Each of those
 * asks again when it ends.
 */
let pageReloadWanted = false, pageReloadTimer = 0, pageSignIns = 0, pageHolds = 0;
/** location.reload(), on its own: the click-through check cannot follow a reload, so it puts a counter here. */
function pageReload() { location.reload(); }
/** A sign-in form at work, from its first request to the end of pageSignedIn (with what it shows); the sign-in screen itself is loginDlg.open. */
function pageSignInEnded() { pageSignIns--; pageReloadWhenQuiet(); }
async function pageSigningIn(fn) { pageSignIns++; try { return await fn(); } finally { pageSignInEnded(); } }
/** A request whose answer must be seen (new codes, a setup, a passkey being made, what a prompt was for): held until it settles. */
async function pageHold(fn) { pageHolds++; try { return await fn(); } finally { pageHolds--; pageReloadWhenQuiet(); } }
function pageSecondFactorBusy() {
  return pageSignIns > 0 || pageHolds > 0 || $('loginDlg').open || $('sfDlg').open || ($('aiDlg').open && !$('sfTotpBox').hidden)
    || $('backupDlg').open || $('recoveryDlg').open || pageSecretsAway.length > 0;
}
function pageReloadWhenQuiet() {
  if (!pageReloadWanted || pageReloadTimer) return;
  // A task later: what the same task goes on to open (backup codes, once an app is confirmed) is under way by then.
  pageReloadTimer = setTimeout(() => {
    pageReloadTimer = 0;
    if (!pageReloadWanted || pageSecondFactorBusy()) return;
    pageReloadWanted = false;
    pageReload();
  }, 0);
}
// Settings closed (an app's setup left open there is let go), or a dialog shut by Escape.
document.addEventListener('DOMContentLoaded', () => {
  for (const id of ['sfDlg', 'aiDlg']) $(id)?.addEventListener('close', () => pageReloadWhenQuiet());
});
/**
 * A one-time secret on the screen, backup codes or a recovery code, is its person's to read until they say they have
 * saved it (HB-0500). When the session ends it leaves the page, so it is not left under the sign-in for whoever is at the
 * keyboard, and waits with whose it is. A read that names that person shows it again; a read that names anyone else, and
 * it is gone, and what waited on it goes on. Whose: what the server said, and only that. One shown without an owner is
 * nobody's: it is not given back to anyone (a read never claims it for whoever happens to be signed in by then).
 */
const pageSecretOwner = new Map(), pageSecretShownAs = new Map();
let pageSecretsAway = [];
/**
 * Which of a person's one-time codes of a kind (backup codes, a recovery code) these are (HB-1971): a turn of latest(),
 * taken as the answer that brought them came, per person and kind. The server made them in that order (one request of
 * a kind at a time, pageCodesTurn) and each replaced the one before, so only the newest is good: its turn is ok(). An
 * older one is not shown, kept or given back, and what waits on it goes on with the newest (pageCodesDisplaced).
 */
function pageCodesIssued(kind, ownerId) {
  const key = `codes ${kind} ${ownerId || ''}`;
  return { key, ...latest(key) };
}
/**
 * Codes that are not the newest of their person's kind: settled (the promise it gives resolves) when the newest still
 * waiting to be read is done with, closed, put away for good or let go, or at once when none is (HB-1971). A caller
 * that waits on them (a request's turn, a step that goes on once they are read) goes on then, never left waiting.
 */
function pageCodesDisplaced(issued) {
  return new Promise((done) => {
    for (const dlg of [$('backupDlg'), $('recoveryDlg')]) {
      const shown = pageSecretShownAs.get(dlg)?.issued;
      if (!dlg.open || shown?.key !== issued.key || !shown.ok()) continue;
      const was = pageSecretWaiter(dlg);
      pageSecretWaiter(dlg, () => { was?.(); done(); });
      return;
    }
    const newest = pageSecretsAway.find((s) => s.issued?.key === issued.key && s.issued.ok());
    if (!newest) { done(); return; }
    const { back, drop } = newest;
    newest.back = () => back().finally(done);
    newest.drop = () => { drop(); done(); };
  });
}
/** What waits on the codes a dialog shows (backupResolve, recoveryResolve); `set`: another in its place. */
function pageSecretWaiter(dlg, set) {
  const backup = dlg === $('backupDlg'), was = backup ? backupResolve : recoveryResolve;
  if (set !== undefined) { if (backup) backupResolve = set; else recoveryResolve = set; }
  return was;
}
/** Newer codes shown in a dialog that shows older ones: what waited on those goes on with these, when they are closed (HB-1971). */
function pageSecretOver(dlg) {
  const was = dlg.open ? pageSecretWaiter(dlg, null) : null;
  return (res) => (was ? () => { res(); was(); } : res);
}
/**
 * A secret that answered after this page was read to be someone else's (a request in flight while another tab signed in
 * as another account): not shown to them, and said (pageSecretLost). `kind`: 'backup' or 'recovery'.
 */
function pageSecretNotHere(ownerId, kind) {
  if (!ownerId || !pagePerson || pagePersonAway || ownerId === pagePerson) return false;
  pageSecretLost(kind, true);
  return true;
}
/**
 * One-time codes not shown, because they are not for the account this page is for now (HB-0523). They are kept nowhere,
 * and the account they were for has no other copy, so whoever is here is told which they were and how to make new ones.
 * Said in a notice the reload for another account waits for (pageHold), so it is read before the page loads again.
 * `known`: whose they were is known (another account than this one); not known, the page could not tell (pageSecretShown).
 */
function pageSecretLost(kind, known) {
  const [what, [are, were], make] = kind === 'recovery'
    ? ['A recovery code was', ['it is', 'it was'], 'a new one: Settings → You → Recovery code. The new one replaces it.']
    : ['Backup codes were', ['they are', 'they were'], 'new ones: Settings → You → Second factor → New backup codes. The new ones replace them.'];
  void pageHold(() => askNotice(known
    ? `${what} made for the account signed in here before, not this one, so ${are} not shown here. If ${were} not saved, sign in as that account and make ${make}`
    : `${what} made for an account this page could not tell, so ${are} not shown again. If ${were} not saved, whoever ${were} for can make ${make}`));
}
/**
 * Answered after the session ended, before a read names who is here now: not shown, but waiting for its person, as one open then does.
 * `issued`: which of their codes (pageCodesIssued). `passes`: an account a read may name without them being let go: they
 * wait on for their own person (the shared password's owner who turned on family accounts, HB-1972); `lost`: what to say
 * instead of pageSecretLost when a read names someone else.
 */
function pageSecretLater(whose, show, kind, issued, { passes, lost } = {}) {
  if (!issued.ok()) return pageCodesDisplaced(issued);
  const waiting = new Promise((res) => { pageSecretAway({ whose: whose || '', passes, kind, issued, lost, back: () => show().then(res), drop: () => res() }); });
  // Signed in, but not read yet (a first factor added at the public address): read now, so they come back at once.
  if (!$('loginDlg').open && !pageSignIns) loadMyAccount().catch(() => {});
  return waiting;
}
/** Kept for its person (pageSecretsBack), the only codes of their kind kept (HB-1971): older ones go on with them, newer ones keep it from being kept. */
function pageSecretAway(s) {
  if (!s.issued.ok()) { void pageCodesDisplaced(s.issued).then(s.drop); return; }
  const older = pageSecretsAway.filter((x) => x.issued.key === s.issued.key);
  pageSecretsAway = pageSecretsAway.filter((x) => !older.includes(x));
  pageSecretsAway.push(s);
  for (const x of older) void pageCodesDisplaced(x.issued).then(x.drop);
}
async function copyPageCode(dialogId, codeId, fallback) {
  const dialog = $(dialogId);
  if (!dialog.open) return;
  const request = openingRequest(dialog);
  const copied = await request.copy($(codeId).textContent);
  if (request.ok()) toast(copied ? 'Copied' : fallback);
}
function pageSecretShown(dlg, ownerId, issued, away) {
  renewDialogOpening(dlg);
  pageSecretOwner.set(dlg, ownerId || '');
  pageSecretShownAs.set(dlg, { issued, away });
}
function pageSecretsPutAway() {
  if ($('backupDlg').open) {
    const codes = $('backupCodes').textContent.split('\n'), whose = pageSecretOwner.get($('backupDlg')), issued = pageSecretShownAs.get($('backupDlg'))?.issued ?? pageCodesIssued('backup', whose), done = backupResolve;
    backupResolve = null;
    $('backupCodes').textContent = ''; $('backupDlg').close();
    pageSecretAway({ whose, kind: 'backup', issued, back: () => showBackupCodes(codes, whose, issued).then(done), drop: () => done?.() });
  }
  if ($('recoveryDlg').open) {
    // raw: the dialog's own words, read back from the page as it drew them, to draw them again when it is back.
    const shownAs = pageSecretShownAs.get($('recoveryDlg')), away = shownAs?.away;
    const code = $('recoveryCode').textContent, lede = raw($('recoveryLede').innerHTML), whose = pageSecretOwner.get($('recoveryDlg')), issued = shownAs?.issued ?? pageCodesIssued('recovery', whose), done = recoveryResolve;
    recoveryResolve = null;
    $('recoveryCode').textContent = ''; $('recoveryDlg').close();
    pageSecretAway({ whose, kind: 'recovery', issued, ...away, back: () => showRecoveryCode(code, lede, whose, { issued, away }).then(done), drop: () => done?.() });
  }
}
/** `ownerId`: who a read named, whose secrets come back; the rest are let go, and said (HB-0523). None: every one let go, unsaid. */
function pageSecretsBack(ownerId) {
  const away = pageSecretsAway, lost = new Set(), said = new Set();
  pageSecretsAway = [];
  for (const s of away) {
    if (s.whose && s.whose === ownerId) { s.back(); continue; }
    if (ownerId && s.passes === ownerId) { pageSecretsAway.push(s); continue; } // not theirs, and not someone else: it waits on
    s.drop();
    if (ownerId && s.lost) said.add(s.lost);
    else if (ownerId) lost.add(`${s.kind}:${!!s.whose}`);
  }
  for (const k of lost) { const [kind, known] = k.split(':'); pageSecretLost(kind, known === 'true'); }
  for (const text of said) void pageHold(() => askNotice(text));
}
/**
 * A read that names the person this page already shows (the fleet's cheap poll) serves what waits for them, as a read
 * of a person does (pageSecretsBack): codes kept when the one read made for them failed are shown at the next that
 * works, and what waits on them goes on (HB-1971).
 */
function pageSecretsServe(ownerId) {
  if (pageSecretsAway.length) pageSecretsBack(ownerId);
}
/** `next`: who has just been read, whose own one-time secret on the screen stays. */
function pageClearLast(next = '') {
  clearSecurityNotice();
  runPageHooks('accountLeaving', true);
  runPageHooks('accountDialogsClosing', true);
  const theirs = (dlg) => !!next && dlg.open && pageSecretOwner.get(dlg) === next;
  if ($('backupDlg').open && !theirs($('backupDlg'))) closeBackupCodes(); // off the page too, and what waits on them goes on
  sfCloseTotp(); $('sfCurPw').value = ''; // Access is drawn again for whoever comes next: not a setup or a password of the last person's
  const keep = [$('backupDlg'), $('recoveryDlg')].filter(theirs).map((d) => `:not(#${d.id})`).join('');
  document.querySelectorAll(`dialog[open]:not(#loginDlg):not(#sfDlg)${keep}`).forEach((d) => d.close());
  recoveryCodeClosed(); // its code off the page, and what waits on it goes on, now (unless it is theirs, and open)
  // What the last person typed and did not save: every password box (keys, tokens, client secrets, current passwords),
  // every free-text box and form, back to what the page drew. Not the sign-in or the prompt, which are this person's (HB-0498, HB-0491).
  for (const el of document.querySelectorAll('input, textarea')) {
    if (el.closest('#loginDlg, #sfDlg') || /^(checkbox|radio|hidden|button|submit|reset|file|range|color)$/i.test(el.type)) continue;
    el.value = el.type === 'password' ? '' : el.defaultValue;
  }
  runPageHooks('accountFormsCleared');
}
/**
 * A sign-in landed. Who it is comes first, so nothing of another account's is drawn for them, and what the path shows next is not closed.
 * `show`: what this sign-in brought to be read once (a recovery code), shown here so a reload for another account waits for it (HB-0491).
 */
async function pageSignedIn(show) {
  try {
    await loadMyAccount(undefined, true);
    // Not told who: no second factor yet (Access is open for them to add one), or the read failed. What was open for the last person goes now,
    // because the read that later succeeds must not close what this one has opened by then: their backup codes, a recovery code. Drafts wait for that read.
    if (pagePersonAway && !pageCleared) {
      pageClearLast();
      pageCleared = true;
      runPageHooks('fleetDrawing', false); // The old tiles leave even if the next fleet read also fails.
      if (window.__sfEnrolShown && !$('aiDlg').open) void openAiDlg('access'); // drawn for them, not what the last person left
    }
    await refresh(true);
  } finally {
    show?.(); // before the sign-in ends (pageSignInEnded): a reload waits for it
  }
}
async function loadMyAccount(current = () => true, readingFleet = false, listSession) {
  const read = latest('account'), session = pageRequest(() => read.ok() && current());
  try {
    const account = await api('/v1/account', { requestSession: session });
    if (!session.ok()) {
      // A later cheap poll can own the account display without reading either metadata list.
      // Its predecessor's answer still verifies its lists if this is the same session.
      if (listSession?.ok() && account.ownerId === pagePerson && !pagePersonAway) return account;
      return;
    }
    myAccount = account;
    pagePersonIs(myAccount.ownerId, readingFleet);
  } catch { if (!session.ok()) return; myAccount = {}; }
  paintMachineOwnerOnly();
  loadRebuildPolicy(); // the cards' wording depends on it
  const el = $('tgLinkStatus');
  if (el) el.innerHTML = myAccount.telegramUserId
    ? html`✓ Linked (Telegram id <code class="pii">${myAccount.telegramUserId}</code>) — agents you create admit you automatically.
       <button class="hbtn" ${onAction('click', 'unlinkTelegram')}>Unlink</button>`
    : `Not linked — message one of your agents on Telegram and choose <b>That's me — link</b> on the request card.
       Linked, every agent you create admits your Telegram without pairing again.`;
  const dc = $('dcLinkStatus');
  if (dc) dc.innerHTML = myAccount.discordUserId
    ? html`✓ Linked (Discord id <code class="pii">${myAccount.discordUserId}</code>) — every Discord bot you attach admits you from its first build.
       <button class="hbtn" ${onAction('click', 'unlinkDiscord')}>Unlink</button>`
    : `Not linked — send one of your agents a direct message on Discord and choose <b>That's me</b> on the request card.
       Linked, every Discord bot you attach admits you without pairing again.`;
  if (el && !myAccount.telegramUserId && myAccount.telegramRecoveryId) {
    el.innerHTML = html`Your linked seat uses Telegram ID <code class="pii">${myAccount.telegramRecoveryId}</code> for password resets.
      <button class="hbtn" ${onAction('click', 'unlinkTelegram')}>Unlink</button>`;
  }
  for (const d of myAccount.pendingRecovery || []) {
    const label = d.kind === 'telegram' ? 'Telegram' : 'Discord';
    const status = d.kind === 'telegram' ? el : dc;
    if (status) status.innerHTML = html`Your chats still work. Confirm ${label} ID <code class="pii">${d.id}</code> to receive password reset links here.
      <button class="hbtn" ${onAction('click', 'confirmRecoveryDestination', [myAccount.ownerId, d.kind, d.id])}>This is my ${label}</button>
      <button class="hbtn" ${d.kind === 'telegram' ? onAction('click', 'unlinkTelegram') : onAction('click', 'unlinkDiscord')}>Unlink</button>`;
  }
  return myAccount;
}

async function confirmRecoveryDestination(owner, kind, id) {
  try {
    await api('/v1/account/recovery-destination', { method: 'PATCH', body: { owner, kind, id } });
    toast('Recovery destination confirmed.');
  } catch (e) { toast(e.message); }
  await loadMyAccount();
}

async function unlinkDiscord() {
  if (!await askConfirm('Unlink your Discord from this login?\n\nYour agents forget your Discord identity: each asks again ("That\'s me") the next time you message it, and stops admitting it at its next rebuild.', { yes: 'Unlink', danger: true })) return;
  try {
    await api('/v1/account/discord', { method: 'DELETE' });
    toast('Unlinked.');
    loadMyAccount();
  } catch (e) { toast(e.message); }
}

async function unlinkTelegram() {
  if (!await askConfirm('Unlink your Telegram from this login?\n\nExisting agents keep working — only agents created afterwards stop admitting this Telegram automatically.', { yes: 'Unlink', danger: true })) return;
  try {
    await api('/v1/account/telegram', { method: 'DELETE' });
    toast('Unlinked.');
    loadMyAccount();
  } catch (e) { toast(e.message); }
}

registerPageHooks('signin', {
  beforeWrite: bindAccountWrite, apiFailure: signInFailure,
  fleetMetaRefresh() { void loadSecurityNotices(); },
  accountIdentified() { void claimWhileSignedIn(); },
});

registerActions({
  copyPageCode,
  acctBootstrap, acctClaimSubmit, acctRecoverSubmit, acctSignIn, addAccount, changeMyPassword,
  closeBackupCodes, closeRecoveryCode, confirmRecoveryDestination, copyAccountInvite,
  dismissSecurityNotice, doLogin, downloadBackupCodes, downloadRecoveryCode, forgotPassword,
  hideRecoverForm, idResendVerification, idSignIn, idSignUp, loadReach, newRecoveryCode, reachSetGuests,
  reachSetInvitedOnly, reachSignOut, reachToggleLog, reachTurnOff, reachTurnOn, removeAccount,
  sendResetLink, sfAddPasskey, sfCancel, sfConfirmTotp, sfLink, sfNewBackupCodes, sfOpen, sfRemove,
  sfStartTotp, sfSubmitCode, sfUsePasskey, showRecoverForm, signOut, signOutEverywhere,
  turnOnFamilyAccounts, unlinkDiscord, unlinkTelegram,
});
