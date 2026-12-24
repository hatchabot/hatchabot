// web/app/security.js: Settings → Security: what each agent can reach (and the agent sheet's Access row, its Verify now), the security posture, and the command-line tokens.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: loadAccessMap, loadCliTokens, loadPosture, members, rememberMembers, sharingPage, sharingRead */

// ---- What each agent can reach (docs/access-overview-design.md) ----------------------
// The agent's Sharing tab (its Access row) and Settings → Security → What your agents can
// reach. Hatchabot's intent against the last look inside the running agent, pending
// removals, and what it cannot see — said in words.
const ACCESS_MISMATCH_WORDS = { extra: 'should not be there', differs: 'a different token is running', 'stale-removal': 'removal pending over a day', missing: 'not found' };
/** ✓ found as intended (or verified gone), ⚠ a mismatch, ? not checked / not Hatchabot's. */
function accessMark(r) {
  if (r.mismatch) return html`<span class="warn" title="${ACCESS_MISMATCH_WORDS[r.mismatch] || r.mismatch}">⚠</span>`;
  if (r.verified.status === 'enforced') return html`<span title="Checked by Hatchabot on every call">✓</span>`;
  if (r.verified.status === 'present' && r.intended && r.managed) return html`<span title="Found in the running agent">✓</span>`;
  if (r.verified.status === 'absent' && !r.intended) return html`<span title="Verified gone">✓</span>`;
  if (r.pendingRemoval) return html`<span title="Removal pending">…</span>`;
  return html`<span class="sub" title="${r.managed ? 'Not checked yet' : 'Not managed by Hatchabot'}">?</span>`;
}
function accessRowsHTML(ov) {
  if (!ov.groups.length) return html`<div class="sub">Nothing: no accounts, bots, folders, variables or people beyond you.</div>`;
  return html`${ov.groups.map(g => html`<div class="v2accgroup"><b>${g.title}</b>${g.rows.map(r => html`
      <div class="v2accrow" data-kind="${r.kind}" data-mismatch="${r.mismatch || ''}">
        ${accessMark(r)}
        <span>${r.label}${r.managed ? '' : html` <span class="sub">· not managed</span>`}${r.mismatch ? html` <span class="warn">— ${ACCESS_MISMATCH_WORDS[r.mismatch] || r.mismatch}</span>` : ''}${r.pendingRemoval ? html`<span class="sub"> · removal pending${r.pendingRemoval.since ? ` since ${ago(r.pendingRemoval.since)}` : ''}</span>` : ''}${r.note ? html`<span class="sub"> · ${r.note}</span>` : ''}</span>
        <span class="sub">${r.verified.at ? ago(r.verified.at) : ''}</span>
      </div>`)}</div>`)}`;
}
/** Text: when the running agent was last looked inside. */
function accessCheckedLine(ov) {
  return ov.checkedAt ? `Last looked inside: ${ago(ov.checkedAt)}.` : 'Not looked inside yet.';
}
// The sheet redraws on every refresh; a reading is reused for 30 s (Verify now reloads it).
let v2AccessCache = null;
// Signing out invalidates page-wide reads; switching panes disposes the sheet's read handle.
const sharingReads = new WeakMap();
/** A list accepts only the latest read for its element, person and opening. */
function sharingRead(el, id = null) {
  const read = {}, epoch = latest.now('sharing'), person = pagePerson;
  const opening = id && forAgent(id);
  sharingReads.set(el, read);
  return () => epoch.ok() && person === pagePerson && !pagePersonAway && !pageSignedOut
    && sharingReads.get(el) === read && el.isConnected
    && (!id || (opening.mine() && !!v2Find(id) && v2Mine(v2Find(id)))); // the sheet's forms still its agent's (HB-0644)
}
/**
 * The page still the person's it was for at the press, signed in, and its sharing not put away since (sharingForget):
 * a sharing answer that comes back late is said only then, with its agent's name (HB-1486), never under the next person.
 */
function sharingPage() {
  const epoch = latest.now('sharing'), person = pagePerson;
  return () => epoch.ok() && person === pagePerson && !pagePersonAway && !pageSignedOut;
}
let members = {};
function rememberMembers(id, list) { members[id] = list; }
function sharingForget() {
  latest('sharing'); v2AccessCache = null; members = {};
  forgetAgentCopies();
  forgetInvite();
  for (const id of ['tgMemberList', 'tgKnownPeople', 'tgSharePerson', 'agentPeerList', 'peerPick', 'v2Access', 'accessMapOut']) { const el = $(id); if (el) el.textContent = ''; }
  if ($('tgShareRow')) $('tgShareRow').hidden = true;
}
async function v2LoadAccess(id, fresh = false, given = null) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  const el = $('v2Access'); if (!el) return;
  const current = sharingRead(el, id);
  let ov = given || (!fresh && v2AccessCache && v2AccessCache.id === id && Date.now() - v2AccessCache.at < 30_000 ? v2AccessCache.ov : null);
  if (!ov) {
    try { ov = await session.request(`/v1/agents/${id}/access`); }
    catch (e) { if (session.lifetime.signal.aborted) return; if (current()) el.innerHTML = html`<div class="sub">${e.message}</div>`; return; }
  }
  if (!current()) return;
  v2AccessCache = { id, at: Date.now(), ov };
  const s = ov.summary;
  const head = [s.mismatches ? html`<span class="warn">⚠ ${s.mismatches} it should not have</span>` : '', s.missing ? html`<span class="warn">${s.missing} not found</span>` : '', s.pending ? `${s.pending} removal${s.pending === 1 ? '' : 's'} pending` : ''].filter(Boolean)
    .map((part, i) => html`${i ? ' · ' : ''}${part}`);
  el.innerHTML = html`<div class="v2acchead">
      <span class="grow sub" id="v2AccessWhen">${accessCheckedLine(ov)}${head.length ? html` ${head}` : ''}</span>
      <button id="v2AccessVerify" ${onAction('click', 'v2VerifyAccess', [`${id ?? ''}`, { $: 'el' }])} title="Look inside the running agent now: its Google accounts, bot, folders, keys, variable names and who it lets in. Nothing is changed.">Verify now</button>
    </div>
    <div id="v2AccessRows">${accessRowsHTML(ov)}</div>
    <div class="sub" style="margin-top:10px">Not checked: ${ov.notChecked.join(' ')}</div>`;
}
async function v2VerifyAccess(id, btn) {
  const session = sheetSession;
  if (!session || session.id !== id) return;
  const current = sharingRead(btn || $('v2Access'), id);
  await withBusy(btn, async () => {
    try {
      const r = await session.request(`/v1/agents/${id}/access/verify`, { method: 'POST', body: {} });
      if (!current()) return;
      if (r.result?.status === 'not-checkable') toast(`Not checked: ${r.result.reason}. The last results stay.`, 7000);
      else toast(r.access?.summary?.mismatches ? `Checked — ${r.access.summary.mismatches} thing${r.access.summary.mismatches === 1 ? '' : 's'} it should not have.` : 'Checked — what it can reach matches what Hatchabot gave it.', 6000);
      if (r.access) await v2LoadAccess(id, true, r.access); else await v2LoadAccess(id, true);
      if (r.access?.summary?.mismatches) void refresh(false); // its Alerts line
    } catch (e) { if (session.lifetime.signal.aborted) return; if (current()) toast(e.message); }
  }, { busy: 'Checking…', done: 'Verify now', current });
}
/** Settings → Security: every agent, problems first, each opening to its rows. */
async function loadAccessMap() {
  const el = $('accessMapOut'); if (!el) return;
  const current = sharingRead(el);
  el.innerHTML = '<div class="sub">Loading…</div>';
  let r;
  try { r = await api('/v1/access'); } catch (e) { if (current()) el.innerHTML = html`<div class="sub">${e.message}</div>`; return; }
  if (!current()) return;
  if (!r.agents.length) { el.innerHTML = '<div class="sub">No agents yet.</div>'; return; }
  el.innerHTML = html`${r.agents.map(ov => {
    const s = ov.summary, bad = s.mismatches > 0;
    const counts = ov.groups.map(g => `${g.rows.length} × ${g.title.replace(/ \(names only\)$/, '').toLowerCase()}`).join(' · ');
    return html`<details class="v2accagent" data-agent="${ov.agentId}" style="border-top:1px solid var(--line);padding:6px 0"${bad ? html` open` : ''}>
      <summary><span class="${bad || s.missing ? 'warn' : ''}">${bad || s.missing ? '⚠' : '✓'}</span> <b>${ov.name}</b>
        <span class="sub">${bad ? `· ${s.mismatches} it should not have ` : ''}${s.missing ? `· ${s.missing} not found ` : ''}${s.pending ? `· ${s.pending} removal${s.pending === 1 ? '' : 's'} pending ` : ''}· ${ov.checkedAt ? `checked ${ago(ov.checkedAt)}` : 'not checked yet'}${ov.ownerId ? " · someone else's" : ''}</span></summary>
      <div class="sub" style="margin:2px 0 4px">${counts || 'nothing beyond its owner'}</div>
      ${accessRowsHTML(ov)}
      ${ov.ownerId ? '' : html`<div style="margin-top:4px"><button ${onAction('click', 'closeDialog openV2Agent', [["aiDlg"], [`${ov.agentId ?? ''}`, "sharing"]])}>Open its Sharing tab</button></div>`}
    </details>`;
  })}`;
}

// ---- the security posture and the CLI tokens (Settings → Security) ---------------------
const POSTURE_DOT = { ok: '🟢', info: '🔵', warn: '🟡', critical: '🔴' };
const EXPOSURE_DOT = { high: '🔴', medium: '🟡', low: '🟢' };
async function loadPosture() {
  const el = $('postureOut');
  el.textContent = 'Checking…';
  await withBusy($('postureRunBtn'), async () => {
    try {
      const { report, changes, comparedToPrior } = await api('/v1/security/posture');
      const chg = (changes.added?.length || changes.removed?.length)
        ? html`<div class="pair" style="border:1px solid var(--warn);border-radius:8px;padding:8px 10px;margin-bottom:10px;color:var(--warn)">
           ⚠ <span class="grow"><b>Changes since the last check:</b>
           ${changes.added.length ? html`<div>appeared: ${changes.added.join(', ')}</div>` : ''}
           ${changes.removed.length ? html`<div>resolved: ${changes.removed.join(', ')}</div>` : ''}</span></div>`
        : (comparedToPrior ? html`<div class="sub" style="margin-bottom:10px">No change since the last check.</div>` : '');

      const install = report.install.length
        ? report.install.map(c => html`<div class="pair" style="align-items:baseline;gap:6px${c.level === 'critical' || c.level === 'warn' ? ';color:var(--warn)' : ''}">
          <span>${POSTURE_DOT[c.level] ?? '•'}</span>
          <span class="grow"><b>${c.title}</b><span class="sub"> — ${c.detail}</span></span></div>`)
        : html`<div class="sub">(install-level checks are shown to the host owner)</div>`;

      // WHO can reach it, by name — a count never answered the question a
      // security review actually asks. Someone invited who has not messaged the
      // bot yet is shown as pending: they cannot reach it until they do.
      const audienceLine = (a) => {
        const who = a.audience ?? [];
        if (!who.length) return 'nobody but you can message it';
        return html`can message it: ${who.map((m, i) =>
          html`${i ? ', ' : ''}${m.name}${m.role === 'owner' ? ' (you)' : ''}${m.pending ? html` <i>— invited, not yet linked</i>`
            : m.channels.length > 1 ? html` <span class="sub">(${m.channels.join(', ')})</span>` : ''}`)}`;
      };

      // One row per agent: name and level on the first line, who can reach it
      // and what it can do below, each on its own line — the old single run-on
      // line was the hardest part of the tab to read.
      const agentRow = (a) => html`<div class="posture-row${a.exposure === 'high' ? ' posture-hot' : ''}">
        <div class="posture-head"><span>${EXPOSURE_DOT[a.exposure]}</span>
          <b class="grow">${a.name}</b><span class="posture-level">${a.exposure} exposure</span></div>
        ${a.reasons.length ? html`<div class="sub">${a.reasons.join(' · ')}</div>` : ''}
        <div class="sub">${audienceLine(a)}</div>
        ${a.capabilities.length ? html`<div class="sub">can: ${a.capabilities.join(', ')}</div>` : ''}
      </div>`;
      $('exposureOut').innerHTML = report.agents.length
        ? html`${report.agents.map(agentRow)}`
        : '<div class="sub">No live agents.</div>';

      const lim = report.limits;
      // Say when: the report runs on open as well, so without this the button
      // looked like it did nothing.
      const when = html`<div class="sub" style="margin-bottom:8px">Checked ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}.</div>`;
      el.innerHTML = html`${when}${chg}
      <div class="posture-group"><div class="posture-label">This machine</div>${install}</div>
      <div class="posture-group"><div class="posture-label">Limits</div>
        <div class="sub">Live agents: ${lim.liveAgents}${lim.agentCap ? ` / ${lim.agentCap} per account` : ''} · ${lim.remainingAgents === null ? 'No limit on additional agents' : `Room for ${lim.remainingAgents} more`}${lim.accountCapExempt ? ' · Machine owner exempt from the per-account cap' : ''} · Disk warning at ${lim.diskWarnGB} GB per agent (measured daily)</div>
        ${(lim.overDisk || []).map(d => html`<div class="sub" style="color:var(--warn)">⚠ <b>${d.name}</b> uses ${(d.bytes / 1e9).toFixed(1)} GB (measured ${new Date(d.measuredAt).toLocaleDateString()})</div>`)}</div>`;
    } catch (e) {
      el.textContent = e.message;
    }
  });
}

async function newCliToken(scope) {
  const session = openingRequest($('aiDlg'), undefined, latest('output', $('cliTokenOut')));
  $('cliTokenErr').textContent = '';
  try {
    // scope 'rehost': for another server that will move agents here — that,
    // and nothing else. The old advice pasted a full token there.
    const t = await api('/v1/cli-tokens', { requestSession: session, method: 'POST', body: scope ? { label: 'Moving agents from another Hatchabot', scope } : { label: 'CLI' } });
    if (!session.ok()) return;
    const out = $('cliTokenOut');
    session.secret(out);
    out.style.display = '';
    out.textContent = t.token;
    toast('Copy it now — it is not shown again', 20000);
    const copied = await session.copy(t.token);
    if (!session.ok()) return;
    if (copied) toast(scope ? 'Token copied — paste it on the other server, under Settings → Advanced → Other Hatchabot servers' : 'Token copied — run: hatchabot login', 20000);
    void loadCliTokens(session);
  } catch (e) { if (session.ok()) $('cliTokenErr').textContent = e.message; } // its own line: #aiErr is in another tab (HB-0442)
}

/** The tokens this account has minted, so one can be taken back — a retired
 *  management bot leaves its own behind, and the app could only ever add. */
async function loadCliTokens(session = openingRequest($('aiDlg'))) {
  const el = $('cliTokenList');
  if (!el) return;
  try {
    const rows = await api('/v1/cli-tokens', { requestSession: session });
    if (!session.ok()) return;
    el.innerHTML = rows.length
      ? html`${rows.map(t => html`<div class="pair" style="align-items:baseline;padding:4px 0;border-top:1px solid var(--line)">
          <span class="grow"><b>${t.label || 'CLI'}</b>${t.scope === 'rehost' ? html` <span class="sub">(moving agents here only)</span>` : ''} <span class="sub">· made ${ago(t.createdAt)}${t.lastUsedAt ? ` · last used ${ago(t.lastUsedAt)}` : ' · never used'}</span></span>
          <button class="danger" ${onAction('click', 'revokeCliToken', [`${t.id ?? ''}`, `${(t.label || 'CLI') ?? ''}`])}>Revoke</button>
        </div>`)}`
      : 'No tokens.';
  } catch (e) { if (session.ok()) el.textContent = e.message; }
}

async function revokeCliToken(id, label) {
  if (!await askConfirm(`Revoke the "${label}" token?\n\nAnything signed in with it — a terminal, a cluster server — stops working immediately.`, { yes: 'Revoke', danger: true })) return;
  try { await api(`/v1/cli-tokens/${id}`, { method: 'DELETE' }); toast('Revoked.'); loadCliTokens(); }
  catch (e) { toast(e.message); }
}

registerPageHooks('security', {
  sheetDrawn(a) {
    if ($('v2Access')) void v2LoadAccess(a.id);
  },
  accountLeaving() {
    for (const id of ['cliTokenOut', 'cliTokenErr', 'cliTokenList']) $(id).textContent = '';
    $('cliTokenOut').style.display = 'none';
    sharingForget();
  },
});

registerActions({
  loadPosture, newCliToken, revokeCliToken, v2VerifyAccess,
});
