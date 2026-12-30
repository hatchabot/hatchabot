// web/app/backups.js: Settings → Backups: the nightly sets, Back up now, deleting and restoring a set, and recovery readiness (the per-agent table, the restore drills, and the agent sheet's Recovery row).
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: loadBackups, v2Readiness, v2RecoveryOf */

let bkPollTimer = null;

async function loadBackups() {
  const el = $('bkList');
  // Back up now, the drills and the sets are the machine owner's: the server
  // answers anyone else 403, and leaves the last drill out of what they read.
  // A member sees the per-agent table and a line saying who runs the rest (audit, 2026-10-20).
  // Not read yet, or the read failed ({}): ask again. Still unknown, the owner's
  // view, which the server guards with its 403: hiding it on a failed read took
  // Back up now and the sets from the machine owner (regression audit, 2026-10-22).
  if (typeof myAccount.hostOwner !== 'boolean') await loadMyAccount();
  const owner = myAccount.hostOwner !== false;
  for (const id of ['bkRunRow', 'bkDrillRow', 'bkDrill', 'bkSetsHead', 'bkList']) $(id).hidden = !owner;
  $('bkOwnerOnly').hidden = owner;
  void loadReadiness(); // the per-agent table above the sets (recovery readiness)
  if (!owner) { $('bkRun').hidden = true; return; }
  try {
    const r = await api('/v1/backups');
    $('bkDir').textContent = r.dir;
    $('bkKeep').textContent = r.keepDays;
    renderBackupRun(r.run);
    const unreadable = r.unreadable?.length
      ? html`<div class="sub" style="color:var(--warn)">Could not read backup folders: ${r.unreadable.join(', ')}. Check their permissions.</div>` : '';
    if (!r.backups.length) {
      el.innerHTML = html`${unreadable || html`<div class="sub">No backups yet. The nightly job runs at about 4 in the morning, or use <b>Back up now</b>.</div>`}`;
      return;
    }
    // Agents the newest set does not hold (one on a runner is never in it), and
    // a set whose run did not finish, said rather than shown green (review, 2026-09-29).
    const missing = (r.missing ?? []).length
      ? html`<div class="sub" style="color:var(--warn);padding:4px 0 8px">⚠ Not in the newest backup: ${r.missing.map(m => `${m.name}${m.host ? ` (${m.host})` : ''}`).join(', ')}.
          Nightly backups cover the agents on this machine only; use <b>Download copy</b> for an agent that lives elsewhere.</div>` : '';
    el.innerHTML = html`${unreadable}${missing}${r.backups.map(b => {
      // Left out while their files were replaced (a restore, an import, a move) is no failure: the next backup
      // takes them (HB-1205). Such a volume is in failedVolumes too, for a reader from before the list.
      const replacing = b.replacing ?? [];
      // Nor is one with a damaged database in it gone: its archive is in the set, and can be restored (HB-2134).
      const damaged = b.damaged ?? [];
      const failedN = (b.failedVolumes ?? []).filter(v => !replacing.includes(v) && !damaged.includes(v)).length, skippedN = (b.skipped ?? []).length;
      // Why it is incomplete, as its record says: "the run did not finish" was said of every set with no failed
      // volume, one whose run ended refusing (the saved key reads none of the secrets, every runner asleep) among
      // them (HB-1451). A run with no end written was cut off.
      const why = failedN || damaged.length || replacing.length
        ? [failedN ? `${failedN} agent${failedN === 1 ? '' : 's'} failed` : '', damaged.length ? `${damaged.length} with a damaged database` : '', replacing.length ? `${replacing.length} left out while their files were replaced` : ''].filter(Boolean).join(', ')
        : skippedN ? `${skippedN} left out: ${skippedN === 1 ? 'its runner' : 'their runners'} did not answer`
        : b.finishedAt ? 'the run ended with a problem' : 'the run did not finish';
      const registry = b.hasDb === false ? html`<span style="color:var(--warn)"> · ⚠ no registry</span>` : '';
      const warn = b.complete === false ? html`<span style="color:var(--warn)"> · ⚠ incomplete (${why})</span>`
        : !b.hasKey ? html`<span style="color:var(--warn)"> · ⚠ no key (can't decrypt)</span>`
        : b.running ? html`<span class="sub"> · still running</span>` : '';
      // Made by another install, or under an earlier key: listed, never deleted from here; a restore asks first.
      const other = b.foreign ? html`<div class="sub" style="margin-top:2px">Made by another install, or under an earlier key — the nightly clean-up and Delete leave it alone; a restore from it asks first.</div>` : '';
      const orphans = (b.orphans ?? []).length
        ? html`<div class="sub" style="margin-top:4px">Left out: ${b.orphans.join(', ')} — no agent uses ${b.orphans.length === 1 ? 'this volume' : 'these volumes'}; remove by hand once you have looked (docker volume rm).</div>` : '';
      // Each agent in the set gets a Restore, but only when it maps to an agent
      // that still exists (the server attaches agentId then). Others are shown
      // greyed — there's no live agent to restore into.
      const rows = b.volumes.map(v => {
        const btn = v.agentId
          ? html`<button class="hbtn" ${onAction('click', 'restoreFromBackup', [`${v.agentId ?? ''}`, `${b.date ?? ''}`, `${v.name ?? ''}`])}>Restore</button>`
          : html`<span class="sub" title="No current agent matches this backup">deleted</span>`;
        return html`<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:3px 0">
          <span${v.agentId ? '' : html` style="color:var(--dim)"`}>${v.name} <span class="sub">· ${fmtBytes(v.sizeBytes)}</span></span>
          ${btn}
        </div>`;
      });
      return html`<div style="padding:8px 0;border-top:1px solid var(--line)">
        <div class="phone-wrap" style="display:flex;align-items:baseline;justify-content:space-between;gap:10px">
          <div><b>${b.date}</b> · ${fmtBytes(b.sizeBytes)} · ${b.volumes.length} agent${b.volumes.length === 1 ? '' : 's'}${registry}${warn}</div>
          ${b.foreign ? '' : html`<button class="hbtn" ${onAction('click', 'pruneBackup', [`${b.date ?? ''}`])}>Delete set</button>`}
        </div>
        ${other}
        ${rows.length ? html`<div style="margin-top:6px">${rows}</div>` : ''}
        ${orphans}
      </div>`;
    })}`;
  } catch (e) { el.innerHTML = html`<div class="sub">${e.message}</div>`; }
}

function renderBackupRun(run) {
  const el = $('bkRun');
  const btn = $('bkRunBtn');
  if (bkPollTimer) { clearTimeout(bkPollTimer); bkPollTimer = null; }
  if (!run || run.status === 'idle') { el.hidden = true; btn.disabled = false; btn.textContent = 'Back up now'; return; }
  el.hidden = false;
  if (run.status === 'running') {
    btn.disabled = true; btn.textContent = 'Backing up…';
    el.style.color = 'var(--dim)';
    el.textContent = 'Backing up… this can take a few minutes on large agents.';
    // Only keep polling while the Backups tab is the visible one.
    bkPollTimer = setTimeout(() => { if (!$('paneBackups').hidden) loadBackups(); }, 3000);
  } else {
    btn.disabled = false; btn.textContent = 'Back up now';
    el.style.color = run.status === 'ok' ? 'var(--ok)' : 'var(--warn)';
    el.textContent = (run.status === 'ok' ? '✓ ' : '✗ ') + (run.summary || '').split('\n').slice(-1)[0];
  }
}

async function runBackupNow() {
  try {
    const r = await api('/v1/backups/run', { method: 'POST' });
    renderBackupRun(r.run);
  } catch (e) { toast(e.message, 20000); }
}

async function pruneBackup(date) {
  if (!await askConfirm(`Delete the backup from ${date}? This can't be undone.`, { yes: 'Delete', danger: true })) return;
  try {
    await api(`/v1/backups/${date}`, { method: 'DELETE' });
    toast(`Deleted backup ${date}`);
    await loadBackups();
  } catch (e) { toast(e.message, 20000); }
}

// Hard gate: restoring overwrites the agent's ENTIRE memory with the backup and
// discards everything since. Make the owner type the name to mean it.
async function restoreFromBackup(agentId, date, name, opening = $('aiDlg')) {
  const request = openingRequest(opening);
  const typed = await request.text(
    `Restore “${name}” from the ${date} backup?\n\n` +
    `This REPLACES the agent's entire memory with that night's copy and ` +
    `DISCARDS everything it has learned since. The agent is stopped for the ` +
    `swap and restarted after.\n\n` +
    `Type the agent's name to confirm:`,
  );
  if (!request.ok() || typed === null) return;
  if (typed.trim() !== name) { toast('Name did not match — restore cancelled.', 8000); return; }
  try {
    let r;
    try { r = await api('/v1/backups/restore', { signal: request.signal, requestSession: request, method: 'POST', body: { agentId, date } }); }
    catch (e) { if (!request.ok()) return;
      // A set made by another install or under an earlier key: the server says why, and goes ahead on a yes.
      if (e.code !== 'other_key') throw e;
      if (!await request.confirm(`${e.message}\n\nRestore “${name}” from it anyway?`)) { if (request.ok()) toast('Not restored.', 6000); return; }
      if (!request.ok()) return;
      r = await api('/v1/backups/restore', { signal: request.signal, requestSession: request, method: 'POST', body: { agentId, date, otherKey: true } });
    }
    if (!request.ok()) return;
    // Since v2.156.0 it goes on on the server (202); how it ended — and what
    // putting its current bot and members back undid — comes as a toast.
    if (r?.operation?.status === 'held') {
      toast(r.operation.kind ? 'Restore is held. Choose how to recover it in Alerts.'
        : 'Restore is held. The agent’s owner must choose how to recover it in Alerts.', 20000);
      await refresh(true);
      return false;
    }
    if (r?.operation?.id && !r.operation.kind) {
      // Another account's restore acknowledges the start with only the operation ID and status.
      toast(`Restore started for “${name}” from ${date}.`, 8000);
    } else if (r?.operation?.id) {
      v2FollowOp(r.operation);
      toast(`Restoring “${name}” from ${date} — its tile shows each step.`, 8000);
    } else {
      // Memory and files come back; who may use it and its bot stay as they are now, and it says what that undid.
      toast(`Restored “${name}” from ${date}${r.running ? ' — restarting' : ''}.${(r.undone || []).map(u => ' ' + u).join('')}`, (r.undone || []).length ? 20000 : 12000);
    }
    await refresh(true);
    return request.ok(); // under way (the Recovery row closes its choices)
  } catch (e) { if (!request.ok()) return; toast(e.message, 30000); }
}

// ---- Recovery readiness (docs/recovery-readiness-design.md) -------------------
// Per agent: the newest backup a restore could use, the sets that left it out,
// the last restore drill that checked it, one status. Read once a minute for
// the Alerts (an agent left out of a fresh night's set), the agent sheet's
// Recovery row and Settings → Backups.
let v2Readiness = null, v2ReadinessAt = 0, v2ReadinessP = null;
/** At most once a minute unless forced; a reading under way is shared, never doubled. */
function v2LoadReadiness(force = false) {
  if (v2ReadinessP) return v2ReadinessP;
  if (!force && Date.now() - v2ReadinessAt < 60_000) return Promise.resolve(v2Readiness);
  v2ReadinessP = (async () => {
    try {
      const r = await api('/v1/backups/readiness');
      v2Readiness = r && Array.isArray(r.agents) ? r : null;
    } catch { /* the last reading stays */ }
    finally { v2ReadinessAt = Date.now(); v2ReadinessP = null; }
    return v2Readiness;
  })();
  return v2ReadinessP;
}
const v2RecoveryOf = (id) => (v2Readiness?.agents || []).find(r => r.agentId === id);
const v2ReadinessSig = () => JSON.stringify([(v2Readiness?.agents || []).map(r => [r.agentId, r.status, r.alert?.key || '']), v2Readiness?.drill?.last?.at || '']);
/** The poll's reading: what changed is painted (the tiles' Alerts, an open Recovery row). */
async function v2LoadReadinessPaint(force = false) {
  const before = v2ReadinessSig();
  await v2LoadReadiness(force);
  if (v2ReadinessSig() !== before) renderV2();
  const row = $('v2RecoveryRow'); if (row) void v2PaintRecovery(row.dataset.agent);
}
const RECOVERY_BAD = ['stale', 'not covered', 'drill failed'];
/** How many nights the guided restore shows before "Show N older": with 90 kept, its button was a long scroll away on a phone. */
const RECOVERY_NIGHTS = 14;

/** The guided restore open in the agent's Recovery row: { id, date, sets, older } (sets: the ones a restore can use; older: those past RECOVERY_NIGHTS are shown too). */

async function v2PaintRecovery(id) {
  const session = sheetSession;
  if (session?.id !== id) return;
  if (!v2Readiness) await v2LoadReadiness(true);
  if (session.lifetime.signal.aborted) return;
  const el = session.field('v2RecoveryRow'); if (!el || el.dataset.agent !== id) return;
  const r = v2RecoveryOf(id), a = v2Find(id);
  const pick = session.recoveryChoice?.id === id ? session.recoveryChoice : null;
  const signature = JSON.stringify([!!a, r?.line, r?.status, !!r?.latestUsable, v2Readiness?.canRestore, pick && a?.state, pick]);
  if (signature === session.recoverySignature) return;
  session.recoverySignature = signature;
  const focused = el.contains(document.activeElement) && document.activeElement;
  if (!r || !a) { el.innerHTML = '<span class="sub">Nothing is known about its backups yet.</span>'; return; }
  const can = !!v2Readiness.canRestore && !!r.latestUsable;
  const guided = pick ? (() => {
    const sets = pick.sets || [];
    if (!sets.length) return html`<div class="sub" style="flex-basis:100%">Loading the backups that hold it…</div>`;
    const s = sets.find(x => x.date === pick.date) || sets[0];
    const older = pick.older ? 0 : Math.max(0, sets.length - RECOVERY_NIGHTS);
    return html`<div id="v2RecoveryPick" style="flex-basis:100%;margin-top:6px">
      <fieldset style="border:0;padding:0;margin:0"><legend class="sub">Restore it from the backup of</legend>
      ${sets.slice(0, sets.length - older).map(x => html`<label style="display:block;margin:2px 0"><input type="radio" name="v2RecDate" value="${x.date}"${x.date === s.date ? html` checked` : ''} ${onAction('change', 'v2RecoveryChoose', [`${id ?? ''}`, { $: 'value' }])}>
        ${x.date} <span class="sub">· ${fmtBytes(x.sizeBytes)}${x.hasDb === false ? ' · no registry' : ''}${x.complete === false ? ' · a set that was not complete; its own copy is whole' : ''}${x.otherKey ? ' · made by another install, or under an earlier key' : ''}${x.drill ? ` · drill ${x.drill === 'passed' ? 'passed' : 'failed'}` : ''}</span></label>`)}
      ${older ? html`<button type="button" class="linkish" ${onAction('click', 'v2RecoveryOlder', [`${id ?? ''}`])}>Show ${older} older</button>` : ''}
      </fieldset>
      <div class="sub" style="margin:6px 0">What it holds: its whole memory, files and OpenClaw settings as they were that night.
        What is undone: everything it learned or changed since ${s.date}. Its current Telegram bot, the people who may use it and its model stay as they are now.
        It is stopped for the swap${a.state === 'RUNNING' ? ' and started again after' : ''}; you type its name to confirm.</div>
      <button type="button" class="primary" ${onAction('click', 'v2RecoveryGo', [`${id ?? ''}`])}>Restore from ${s.date}…</button>
      <button type="button" ${onAction('click', 'v2RecoveryToggle', [`${id ?? ''}`])}>Cancel</button>
    </div>`;
  })() : '';
  el.innerHTML = html`<span id="v2RecoveryLine"${RECOVERY_BAD.includes(r.status) ? html` class="warn"` : ''}>${r.line}</span>
    ${can ? html`<button type="button" id="v2RecoveryBtn" aria-expanded="${String(!!pick)}" ${onAction('click', 'v2RecoveryToggle', [`${id ?? ''}`])}>Restore…</button>` : ''}
    ${!v2Readiness.canRestore && r.latestUsable ? html`<span class="sub" style="flex-basis:100%">Only this machine's owner can restore it.</span>` : ''}
    ${guided}`;
  if (focused) {
    const same = [...el.querySelectorAll('button, input')].find(control => focused.id ? control.id === focused.id :
      control.tagName === focused.tagName && control.name === focused.name && control.value === focused.value && control.dataset.onClick === focused.dataset.onClick);
    (same || session.field('v2RecoveryBtn'))?.focus();
  }
}
/**
 * Restore… opens the guided restore with this install's own newest usable
 * backup chosen (and closes it again). Another install's set, newer or not, is
 * listed but chosen only when there is none of its own; restoring from it
 * asks first (restoreFromBackup).
 */
async function v2RecoveryToggle(id) {
  const session = sheetSession;
  if (session?.id !== id) return;
  if (session.recoveryChoice?.id === id) { session.recoveryChoice = null; void v2PaintRecovery(id); return; }
  const r = v2RecoveryOf(id);
  session.recoveryChoice = { id, date: (r?.ownLatest || r?.latestUsable)?.date, sets: [] };
  void v2PaintRecovery(id);
  try {
    const one = await session.request(`/v1/backups/readiness?agentId=${encodeURIComponent(id)}`);
    const sets = (one?.agents || []).find(x => x.agentId === id)?.restorable || [];
    if (session.recoveryChoice?.id !== id) return;
    session.recoveryChoice.sets = sets;
    if (!sets.some(x => x.date === session.recoveryChoice.date)) session.recoveryChoice.date = (sets.find(x => !x.otherKey) || sets[0])?.date;
    if (!sets.length) { session.recoveryChoice = null; toast('No backup that holds it could be found now.', 8000); }
  } catch (e) { if (session.lifetime.signal.aborted) return; session.recoveryChoice = null; toast(e.message, 8000); }
  void v2PaintRecovery(id);
}
async function v2RecoveryChoose(id, date) {
  const session = sheetSession;
  if (session?.id !== id) return;
  if (session.recoveryChoice?.id !== id) return;
  session.recoveryChoice.date = date;
  await v2PaintRecovery(id);
  [...session.root.querySelectorAll('#v2RecoveryPick input[name="v2RecDate"]')].find(i => i.value === date)?.focus(); // the keyboard stays on the choice
}
/** The nights past the first RECOVERY_NIGHTS, shown under them; the keyboard goes to the first of them. */
async function v2RecoveryOlder(id) {
  const session = sheetSession;
  if (session?.id !== id || session.recoveryChoice?.id !== id) return;
  session.recoveryChoice.older = true;
  await v2PaintRecovery(id);
  session.root.querySelectorAll('#v2RecoveryPick input[name="v2RecDate"]')[RECOVERY_NIGHTS]?.focus();
}
/** The chosen date into the existing restore (its typed-name confirm and /v1/backups/restore). */
async function v2RecoveryGo(id) {
  const session = sheetSession;
  if (session?.id !== id) return;
  const a = v2Find(id), date = session.recoveryChoice?.id === id ? session.recoveryChoice.date : null;
  if (!a || !date) return;
  // A wrong name or Cancel restores nothing: the choices stay open.
  if (!(await restoreFromBackup(id, date, a.name, session))) return;
  session.recoveryChoice = null;
  void v2PaintRecovery(id);
  void v2LoadReadinessPaint(true);
}

// Settings → Backups: the per-agent table, the drill setting and Run a drill now.
let bkDrillTimer = null;
async function loadReadiness() {
  const el = $('bkReady'); if (!el) return;
  const r = await v2LoadReadiness(true);
  if (!r) { el.innerHTML = '<div class="sub">Not known yet.</div>'; renderDrillRun(null); return; }
  $('bkDrillEvery').value = r.drill?.every || 'off';
  renderDrillRun(r.drill);
  if (!r.agents.length) { el.innerHTML = '<div class="sub">No agent has anything to back up yet.</div>'; return; }
  const lo = (x) => {
    const l = x.leftOut || {};
    if (!l.count) return '—';
    const why = [l.asleep ? 'machine asleep' : '', l.replacing ? 'files being replaced' : '', l.damaged ? 'a damaged database' : '', l.failed ? 'failed' : '', l.missing ? 'volume missing' : '', l.other ? 'not taken' : ''].filter(Boolean).join(', ');
    return html`${l.count} of ${l.of} <span class="sub">(${why})</span>`;
  };
  const cell = html`style="padding:4px 8px 4px 0;border-top:1px solid var(--line);vertical-align:top"`;
  // This install's own newest, as the Status reads it; another install's newer
  // copy is named beside it, so the date and the Status agree (ninth review).
  const latest = (x) => {
    const own = x.ownLatest || (x.latestUsable && !x.latestUsable.otherKey ? x.latestUsable : null);
    const other = x.latestUsable?.otherKey && (!own || x.latestUsable.date > own.date) ? x.latestUsable : null;
    return html`${own ? html`${own.date}${own.ageDays ? html` <span class="sub">(${own.ageDays}d ago)</span>` : ''}` : html`<span class="warn">none</span>`}${
      other ? html` <span class="sub">(a newer copy from another install: ${other.date})</span>` : ''}`;
  };
  el.innerHTML = html`<table id="bkReadyTable" style="width:100%;border-collapse:collapse;font-size:13px">
    <thead><tr class="sub" style="text-align:left"><th ${cell}>Agent</th><th ${cell}>Latest usable</th><th ${cell}>Left out of</th><th ${cell}>Last drill</th><th ${cell}>Status</th></tr></thead>
    <tbody>${r.agents.map(x => html`<tr data-agent="${x.agentId}">
      <td ${cell}>${x.name}${x.runner ? html` <span class="sub">(${x.runner.name}${x.runner.reachable === false ? ', not answering' : ''})</span>` : ''}</td>
      <td ${cell}>${latest(x)}</td>
      <td ${cell}>${lo(x)}</td>
      <td ${cell}>${x.drill ? html`${x.drill.day} ${x.drill.passed ? 'passed' : html`<span class="warn">failed</span>`}` : 'never'}</td>
      <td ${cell} title="${x.line}"${RECOVERY_BAD.includes(x.status) ? html` class="warn"` : ''}>${x.status}</td>
    </tr>`)}</tbody></table>`;
}
function renderDrillRun(d) {
  const el = $('bkDrill'), btn = $('bkDrillBtn'); if (!el || !btn) return;
  if (bkDrillTimer) { clearTimeout(bkDrillTimer); bkDrillTimer = null; }
  const run = d?.run, last = d?.last;
  if (run?.status === 'running') {
    btn.disabled = true; btn.textContent = 'Drilling…';
    el.style.color = 'var(--dim)';
    el.textContent = "A restore drill is running: each agent's copy is restored into a throwaway volume, one at a time. It can take a while; Activity shows how it ends.";
    bkDrillTimer = setTimeout(() => { if (!$('paneBackups').hidden) void loadReadiness(); }, 5000);
    return;
  }
  btn.disabled = false; btn.textContent = 'Run a drill now';
  const hh = (n) => String(n).padStart(2, '0') + ':00';
  const when = d?.every && d.every !== 'off'
    ? ` Automatic drills: ${d.every}, between ${hh(d.hours?.from ?? 5)} and ${hh(d.hours?.to ?? 7)} after that night's backup.`
    : ' Automatic drills are off.';
  // A run that failed without writing a record of its own (it could not
  // start, or stopped first) is newer than the last record: it is said first,
  // in the warning colour, not hidden behind an older pass (HB-0353). A run
  // whose record was written is that record.
  const tail = (run?.summary || '').split('\n').slice(-1)[0];
  const runFailed = run?.status === 'error' && (!last || !run.startedAt || !(Date.parse(last.at) >= run.startedAt - 5000));
  const failedRun = runFailed && !last ? ` ${tail}` : '';
  const words = (runFailed && last ? `The latest restore drill failed${tail ? `: ${tail}${/[.!?]$/.test(tail) ? '' : '.'}` : '.'} Before it: ` : '') + (last
    ? `Last drill${last.day ? ` ${last.day}` : ''}${last.set ? ` on the ${last.set} backup` : ''}: ${last.passed ? 'passed' : 'failed'} — ${last.checked} agent${last.checked === 1 ? '' : 's'} checked, ${last.restored} restored into a throwaway volume${last.failed ? `, ${last.failed} did not pass` : ''}${last.database !== 'ok' ? ', the database copy did not pass' : ''}${last.key !== 'ok' ? ', the saved key did not pass' : ''}.`
    : 'No restore drill has run yet.');
  el.style.color = runFailed || (last && !last.passed) ? 'var(--warn)' : '';
  el.textContent = words + when + failedRun;
}
async function runDrillNow() {
  try {
    const r = await api('/v1/backups/drill', { method: 'POST' });
    renderDrillRun({ ...(v2Readiness?.drill || {}), run: r.run });
    if (r.run?.status === 'error') toast(r.run.summary || 'The restore drill could not start.', 12000);
  } catch (e) { toast(e.message, 12000); }
}
async function setDrillEvery(every) {
  try {
    await api('/v1/backups/drill-schedule', { method: 'PUT', body: { every } });
    toast(every === 'off' ? 'Automatic restore drills are off.' : `A restore drill will run ${every}, early in the morning after that night's backup.`);
    await loadReadiness();
  } catch (e) { toast(e.message, 12000); $('bkDrillEvery').value = v2Readiness?.drill?.every || 'off'; }
}

registerPageHooks('backups', {
  sheetDrawn(a) {
    if ($('v2RecoveryRow')) void v2PaintRecovery(a.id);
  },
  fleetReceived() { void v2LoadReadinessPaint(); },
});

registerActions({
  pruneBackup, restoreFromBackup, runBackupNow, runDrillNow, setDrillEvery, v2RecoveryChoose,
  v2RecoveryGo, v2RecoveryOlder, v2RecoveryToggle,
});
