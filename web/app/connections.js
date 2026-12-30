// web/app/connections.js: an agent's notices and its Telegram token, starting and stopping it (act), the edit dialog (openEdit) and its panes: core files and logs, peers, connections, snapshots, the model and source, git and data sources, environment values; platform connections (Settings → Connections). The forms' handles and the buttons a save holds are web/app/sheetstate.js's.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: pickPeer, reconcileAiPicker, onEditProfileChange, onRepoPublic, act, agentNotices, botOf, loadConnections, loadEditFile,
   prepareEdit, renderEnvList,
   rebuildEmptyHere, sourceAsSaved, TEMPLATE_WHY, templateUnfilled, tokenForm */

// ---- an agent's notices -----------------------------------------------------

/**
 * The Telegram bot's display name, when it isn't simply correct.
 *
 * Two states worth showing. PENDING: Telegram is refusing the rename — its
 * quota runs to hours — so say what the bot will be called and how long the
 * wait is, since "wrong name, no explanation" is what sent someone looking for
 * a bug. LANDED: a wait that lasted hours deserves a confirmation; a warning
 * that merely disappears reads like it was never real. The confirmation ages
 * out on its own.
 */
function botNameNote(a) {
  if (a.botNamePending) {
    const at = a.botNamePending.retryAt ? Date.parse(a.botNamePending.retryAt) : 0;
    const mins = at ? Math.round((at - Date.now()) / 60000) : 0;
    const when = mins > 90 ? `in about ${Math.round(mins / 60)} hours`
      : mins > 1 ? `in about ${mins} minutes`
      : 'shortly';
    const clock = at > Date.now()
      ? ` (around ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`
      : '';
    return html`<div class="pair">🏷 <span class="grow">Telegram still shows this bot under its old name.
      It becomes <b>${a.botNamePending.name}</b> ${when}${clock} — Telegram limits how often a bot
      may be renamed. Nothing else about the agent is affected.</span></div>`;
  }
  // Recent success only: after this it's just the bot's name, not news.
  if (a.botNamedAt && Date.now() - Date.parse(a.botNamedAt) < 30 * 60000) {
    return html`<div class="pair">✅ <span class="grow">Telegram bot renamed to <b>${a.name}</b> ${ago(a.botNamedAt)}.</span></div>`;
  }
  return '';
}

/** A template agent whose description still has {{placeholders}}: its Setup values were never filled in. */
const templateUnfilled = (a) => !!a.persona && /\{\{\s*[a-z][a-z0-9_]*\s*\}\}/.test(a.persona);
const TEMPLATE_WHY = 'template setup values not filled in';
/** The notice's button: its Personality tab, scrolled to the Setup values once they have loaded. */
function goSetupValues(id, name) {
  openEdit(id, name, 'def');
  const row = sheetSession?.field('setupValuesRow');
  if (!row || row.hidden) return;
  row.scrollIntoView({ block: 'center' });
  row.querySelector('input, select, textarea')?.focus();
}
/**
 * Everything on an agent that tells you something or waits on you — rebuild
 * prompts, sync errors, a bot token to paste, people asking to be let in, the
 * members list — shown above its settings in the agent's sheet. opts:
 * skipFailure / skipTokenForm (the sheet shows those itself), setupValues (the
 * "fill its Setup values" notice), texts (untrustedTexts the caller fills once
 * the notices are placed: a failure's reason and a sync error go in as text, HB-1623;
 * without it they are put in the markup, escaped).
 */
function agentNotices(a, opts = {}) {
  const pending = a.pendingAction?.type === 'bot_token';
  const pairs = pairings[a.id] ?? [];
  return html`
      ${opNotice(a)}
      ${recheckNote(a)}
      ${opts.setupValues && templateUnfilled(a) ? html`<div class="pair">⚙ <span class="grow">Template not configured — fill its Setup values to complete the description.</span>
        <button type="button" ${onAction('click', 'goSetupValues', [`${a.id ?? ''}`, `${a.name ?? ''}`])}>Fill its Setup values</button></div>` : ''}
      ${a.contextReset ? html`<div class="pair" style="align-items:flex-start">🧠 <span class="grow"><b>Its chat started fresh ${ago(a.contextReset.resetAt)}</b> — ${a.contextReset.lostMessages} earlier message${a.contextReset.lostMessages === 1 ? '' : 's'} are no longer in its context. Its saved memory is untouched; <b>Recover context</b> has it read the old conversation and keep what matters.</span>
        <button class="primary" ${onAction('click', 'recoverContext', [`${a.id}`, `${a.name ?? ''}`, `${a.contextReset.resetAt ?? ''}`])}>📥 Recover context</button>
        <button ${onAction('click', 'dismissContextReset', [`${a.id}`, `${a.contextReset.resetAt ?? ''}`])} title="Stop offering this">Dismiss</button></div>` : ''}
      ${a.updateAvailable && !isRechecking(a) ? html`<div class="pair">⬆ <span class="grow">${updateBlurb(a)}</span>
        <button class="primary" ${onAction('click', 'rebuild', [`${a.id}`, { $: 'el' }])}>Update</button></div>` : ''}
      ${rebuildOtherReasons(a).length && !isRechecking(a) ? html`<div class="pair">${a.rebuild.level === 'required' ? '⚠' : '🛠'} <span class="grow">Needs a rebuild: ${rebuildOtherReasons(a).join('; ')}. ${a.rebuild.level === 'required' && rebuildPolicyNow !== 'manual' ? 'This machine does it on its own once the agent is idle — or now:' : 'Memory is kept.'}</span>
        <button class="primary" ${onAction('click', 'rebuild', [`${a.id}`, { $: 'el' }])}>Rebuild</button></div>` : ''}
      ${a.migratedTo ? html`<div class="pair">📦 <span class="grow">Moved to <b>${a.migratedTo}</b>. This copy is a leftover — starting it would make two agents ${a.botStayed ? 'of one, each learning on its own' : 'fight over the same Telegram bot'}.</span>
        <button ${onAction('click', 'runsHere', [`${a.id}`, `${a.name ?? ''}`])}>Runs here again</button></div>` : ''}
      ${a.peersPending && !isRechecking(a) ? html`<div class="pair">🔗 <span class="grow">Peer changes apply on the next rebuild — that's what installs its consult tool.</span>
        <button class="primary" ${onAction('click', 'rebuild', [`${a.id}`, { $: 'el' }])}>Rebuild</button></div>` : ''}
      ${a.pendingModel && a.pendingModel !== a.model && !isRechecking(a) ? html`<div class="pair">🔄 <span class="grow">Will switch to <b>${a.pendingModel}</b> on the next rebuild — still running ${a.model ?? ''}.</span>
        <button class="primary" ${onAction('click', 'rebuild', [`${a.id}`, { $: 'el' }])}>Rebuild</button></div>` : ''}
      ${a.rebuildOnStart && a.state === 'STOPPED' ? html`<div class="pair" id="rebuildOnStartNote-${a.id}">🕓 <span class="grow">A change is waiting: it comes up with it the next time it ${a.hibernatedAt ? 'wakes' : 'is started'} (a rebuild, memory kept).</span></div>` : ''}
      ${(a.state === 'FAILED' || a.state === 'STOPPED') && a.stateReason && !opts.skipFailure ? (opts.texts ? html`<div class="reason" ${opts.texts.slot(a.stateReason)}></div>` : html`<div class="reason">${a.stateReason}</div>`) : ''}
      ${a.dockerHold && !a.dockerHold.emptyHere && v2Mine(a) && a.dockerHold.copying?.length ? html`<div class="pair" id="dockerHold-${a.id}">🐳 <span class="grow">${dockerCopyWords(a.dockerHold)}</span></div>` : ''}
      ${a.dockerHold && !a.dockerHold.emptyHere && v2Mine(a) && !a.dockerHold.copying?.length ? html`<div class="pair" id="dockerHold-${a.id}">🐳 <span class="grow">${a.dockerHold.alone ? "Its volume is not on Hatchabot's Docker, so a Retry here would start it empty. Held until its volume is there. If it is on another Docker that has the other agents' volumes too, set DOCKER_CONTEXT in .env to that context, then restart Hatchabot. If only its volume is there, copy it here with Hatchabot stopped and its container on the other Docker stopped, as Hatchabot's troubleshooting entry for this hold says (docs/troubleshooting/docker-disk-and-memory.md). Otherwise rebuild it here, empty, then restore its newest backup:" : "Held until Hatchabot's Docker has its volume: set DOCKER_CONTEXT in .env to the context that has it, then restart Hatchabot. Only if its data is gone on purpose:"}</span>
        <button ${onAction('click', 'rebuildEmptyHere', [`${a.id}`, `${a.name ?? ''}`])} title="Set it up again on this Docker with a new, empty volume">Rebuild here, empty…</button></div>` : ''}
      ${botNameNote(a)}
      ${attentionFingerprint(a) && v2Mine(a) ? (attentionCleared(a)
        ? html`<div class="pair sub">🔕 <span class="grow">Cleared from Alerts — it comes back if something new happens.</span><button ${onAction('click', 'clearAttention', [`${a.id}`, false])}>Show again</button></div>`
        : html`<div class="pair sub"><span class="grow"></span><button ${onAction('click', 'clearAttention', [`${a.id}`])} title="Take it out of Alerts until something new happens">🔕 Clear from Alerts</button></div>`) : ''}
      ${a.state === 'ARCHIVED' ? html`<div class="pair">📥 <span class="grow">Archived — everything is kept.${a.webOnly ? '' : html` ${a.exportedAt && !a.botStayed ? '' : 'Its Telegram bot went back in the pool for another agent. '}Restore gives it a <b>new</b> bot; members will need the new link.`}</span></div>` : ''}
      ${(isRechecking(a) ? [] : (a.dataSources ?? []).filter(d => d.syncError)).map(d => html`
        <div class="pair">
          <span class="grow">⚠ <b>${d.mountName}</b> didn't sync — ${opts.texts ? html`<span class="sub" ${opts.texts.slot(d.syncError)}></span>` : html`<span class="sub">${d.syncError}</span>`}</span>
          ${d.pubKey ? html`<button ${onAction('click', 'openEdit showDeployKey', [[`${a.id}`, `${a.name ?? ''}`, "data"], [`${d.id ?? ''}`]])} title="Show the deploy key to add to this repo">🔑 Deploy key</button>` : ''}
        </div>`)}
      ${foldersNotThere(a).length ? html`<div class="pair">⚠ <span class="grow">${folderGoneWords(a)}</span>
        <button class="primary" ${onAction('click', 'rebuild', [`${a.id}`, { $: 'el' }])}>Rebuild</button></div>` : ''}
      ${pending && !opts.skipTokenForm ? tokenForm(a) : ''}
      ${pairs.map(p => {
        const kind = p.kind || 'telegram', tg = kind === 'telegram';
        // Slack and Discord have no account-level link, so "That's me" is always offered there.
        const selfBtn = !tg || !myAccount.telegramUserId;
        const admission = knockAdmission(a, p, !selfBtn);
        return html`
        <div class="pair">
          <span class="grow">🔑 <b class="pii">${p.meta?.firstName || p.meta?.username || p.id}</b> wants to talk to this agent${tg ? '' : ` on ${V2_CHAN_LABEL[kind] || kind}`}${admission.prompt}</span>
          <button ${onAction('click', 'denyPair', [`${a.id}`, `${p.code ?? ''}`, `${(p.meta?.firstName || p.meta?.username || p.id) ?? ''}`, `${kind}`])}
                  title="Turn this request away. They can ask again by messaging the bot.">Not now</button>
          ${selfBtn ? html`<button class="primary" ${onAction('click', 'approve', [`${a.id}`, `${p.code ?? ''}`, true, `${kind}`, `${(p.meta?.firstName || p.meta?.username || p.id) ?? ''}`])}
                  title="${tg ? 'This is your own Telegram: bind it to your login so every agent you make admits you automatically — no more pairing with yourself.' : `This is you on ${V2_CHAN_LABEL[kind] || kind}: link it to you on this agent.`}">That's me — link</button>` : ''}
          ${admission.buttons}
        </div>`;
      })}
      ${(members[a.id] ?? []).length > 1 ? html`
        <div class="members">👥 ${(members[a.id] ?? []).map(m => {
          const label = m.role === 'owner' && (DEMO || !m.displayName) ? 'You' : html`<span class="pii">${m.displayName || m.userId.slice(0, 8)}</span>`;
          const x = m.role === 'owner' ? '' :
            html`<button type="button" class="kick" title="Remove this member" aria-label="Remove this member" ${onAction('click', 'kick', [`${a.id}`, `${m.userId ?? ''}`, `${(m.displayName || (m.role === 'owner' ? 'You' : m.userId.slice(0, 8))) ?? ''}`])}>×</button>`;
          return html`<span class="member ${m.channelUserId ? 'linked' : ''}" title="${m.channelUserId ? 'Linked to Telegram' : 'Not linked to Telegram yet'}">${label}${m.role === 'owner' ? ' ★' : ''}${x}</span>`;
        })}
        </div>` : ''}`;
}

/** The pool is empty and there is no spare token: finish the agent without a bot. */
async function skipTelegram(id, name, button) {
  const signal = button && sheetSession?.root.contains(button) ? sheetSession.lifetime.signal : undefined;
  if (!await askConfirm(`Finish "${name}" without Telegram?\n\nYou talk to it here in Hatchabot; a bot can be attached later from its Telegram tab.`, { signal }) || signal?.aborted) return;
  try {
    await api(`/v1/agents/${id}/channel-token`, { method: 'POST', body: { webOnly: true }, signal });
    if (!signal?.aborted) { toast(`${name} is finishing without Telegram`); await refresh(false); }
  } catch (e) { if (!signal?.aborted) toast(e.message, 12000); }
}
function tokenForm(a) {
  return html`
  <div class="token-form">
    <pre>${a.pendingAction.instructions}</pre>
    <div class="row">
      <input type="text" class="grow" id="tok-${a.id}" placeholder="123456789:AA...">
      <button class="primary" ${onAction('click', 'submitToken', [`${a.id}`, { $: 'el' }])}>Connect</button>
    </div>
    <div class="err" id="tokerr-${a.id}"></div>
    <div class="sub" style="margin-top:6px">No bot to give it? <button ${onAction('click', 'skipTelegram', [`${a.id}`, `${a.name ?? ''}`, { $: 'el' }])}>Continue without Telegram</button> — it becomes a web-only agent you talk to here (a bot can be attached later).</div>
  </div>`;
}

async function submitToken(id, button) {
  const form = button?.closest('.token-form');
  const err = form ? form.querySelector('.err') : $(`tokerr-${id}`);
  const signal = sheetSession?.root.contains(err) ? sheetSession.lifetime.signal : undefined;
  try {
    const box = form ? form.querySelector('input') : $(`tok-${id}`), token = box.value.trim();
    // No answer from Telegram, or none at all, is sent again as adopt sends it.
    const { username } = await handOverBot(id, { token }, (m) => { if (!signal?.aborted && err) err.textContent = m; }, signal);
    if (signal?.aborted) return;
    if (err) err.textContent = '';
    if (box.value.trim() === token) box.value = ''; // taken: no longer an unsaved edit, which held the redraw and was asked about on closing (HB-2151)
    toast(`${username ? `@${username}` : 'The bot'} connected — booting…`);
    await refresh(false);
  } catch (e) { if (!signal?.aborted && err) err.textContent = e.message; }
}

async function act(id, action) {
  try { await api(`/v1/agents/${id}/${action}`, { method: 'POST', body: {} }); await refresh(false); }
  catch (e) { toast(e.message); }
}

/**
 * The 🐳 notice of a held agent whose volume is on Hatchabot's Docker now,
 * while containers that are not Hatchabot's can still write into it (a copy
 * by hand, HB-1743): those containers, named, and the Docker they are on,
 * as its reason names them (src/orchestrator/coordination/dockerHold.ts
 * copyingWords). Its hold's own words said to set DOCKER_CONTEXT or copy
 * its volume, which its owner has just done, and offered "Rebuild here,
 * empty", which would set it up on the volume being copied (HB-1759).
 */
function dockerCopyWords(hold) {
  const names = hold.copying.map((n) => String(n).slice(0, 120)), one = names.length === 1, which = names.join(', ');
  const at = hold.copyingContext ? ` --context ${hold.copyingContext}` : '';
  const host = hold.copyingContext ? '' : ", with the DOCKER_HOST Hatchabot's .env sets, if it sets one";
  return `Its volume is on Hatchabot's Docker now, but ${one ? `a container that is not Hatchabot's (${which}) can` : `containers that are not Hatchabot's (${which}) can`} still write into it, so a copy into it may not have finished. `
    + `Held until ${one ? 'that container has' : 'they have'} stopped. If ${one ? 'it is' : 'they are'} no copy, stop ${one ? 'it' : 'them'}: docker${at} stop ${names.join(' ')}${host}.`;
}

/**
 * "Rebuild here, empty" (HB-1733): an agent held while Hatchabot's Docker has
 * none of this machine's agents, or by itself while its own volume is not
 * there (HB-1739), is set up again here with a new, empty volume, on its
 * owner's yes. Its data, if it is on another Docker, stays there; this agent
 * does not get it back.
 */
async function rebuildEmptyHere(id, name) {
  // Held by itself, the others' volumes here: the move fits only where those are too; else a copy of its volume (HB-1739 review 1 #3).
  const where = v2Find(id)?.dockerHold?.alone
    ? "Its volume is not on Hatchabot's Docker, so its memory is most likely on another Docker, or was removed. If it is on another Docker that has the other agents' volumes too, set DOCKER_CONTEXT in .env to that context and restart Hatchabot instead. If only its volume is there, copy it here instead, with Hatchabot stopped and its container on the other Docker stopped, as Hatchabot's troubleshooting entry for this hold says (docs/troubleshooting/docker-disk-and-memory.md)."
    : "Hatchabot's Docker has none of this machine's agents, so its memory is most likely on another Docker. If it is on another Docker, set DOCKER_CONTEXT in .env to the context that has it and restart Hatchabot instead.";
  const then = v2Find(id)?.dockerHold?.alone ? ' Its newest backup can then be restored onto it.' : '';
  if (!await askConfirm(`Rebuild "${name}" here, empty?\n\n${where}\n\nOnly if its data is gone on purpose: it is set up again here with a new, empty volume, and what it knew is not brought back.${then} If its container may still run on the other Docker, stop it there first (docker --context <it> stop <its container>), or both answer its bot.`, { yes: 'Rebuild here, empty', danger: true })) return;
  try {
    const r = await api(`/v1/agents/${id}/rebuild-empty`, { method: 'POST', body: { confirm: true } });
    // An archived one is set up when its owner restores it.
    toast(r?.state === 'ARCHIVED' ? `Restore "${name}" to set it up again here, empty.` : `"${name}" is being set up again here, empty.`);
    await refresh(false);
  } catch (e) { toast(e.message); }
}

const botOf = (a) => (a.deepLink ?? '').replace('https://t.me/', '');

// ---- workspace file editing + logs ----------------------------------------

let logsAgentId = null;

/**
 * Which agent and file the editor's text really is. Save stays off until the
 * current agent's current file has loaded: a failed load (a MEMORY.md over
 * the size limit) used to leave an empty editor whose Save wrote over the
 * file, and a slow answer for the agent opened before could land in the next
 * one's editor and be saved into it (night review, 2026-09-27).
 */
// Each read a turn (latest): SOUL.md, then MEMORY.md, then SOUL.md again matched the
// first read's agent and file once more, and its late answer replaced what was
// typed since — and Save wrote that older text (audit #048).
/**
 * Another file picked in the editor: an edit of the one shown that is not
 * saved yet is asked about first, and kept, with its file still chosen,
 * unless it is let go. Picking one went straight to loadEditFile, which put
 * the other file over it without a word (HB-0936).
 */
async function pickEditFile() {
  const session = sheetSession, sel = $('editFile'), box = $('editContent');
  const next = sel.value, drawn = session.baselines.get(box);
  const carried = session.restoring && Object.hasOwn(session.restoring, 'editContent');
  const shown = carried ? session.restoringFile : session.baselines.get(sel);
  if (shown && shown !== next && (carried || (drawn !== undefined && box.value !== drawn))) {
    // Keep its read current even if it finishes while the question is open.
    sel.value = shown;
    if (!await session.confirm(`Your changes to ${shown} are not saved. Open ${next} and lose them?`, { yes: 'Discard changes', danger: true })) return;
    sel.value = next;
  }
  if (!session.lifetime.signal.aborted) {
    if (session.restoringFile !== next && session.restoring) delete session.restoring.editContent;
    return loadEditFile();
  }
}
/** `keep`: what is in the editor stays until the file is read, and stays when it cannot be (openNewerFile). */
async function loadEditFile(keep = false) {
  const session = sheetSession;
  // For the agent the forms are filled for, the latest read, and of the file still chosen: no other fills the editor.
  const file = $('editFile').value;
  let turn;
  const r = sheetRead(() => turn.ok() && $('editFile').value === file);
  if (!r.id) return;
  turn = latest('editFile');
  if (editReverting.has(r.id)) editReverting.set(r.id, restored => reloadAfterRestore(session, restored));
  $('editErr').textContent = '';
  $('editChangedRow').hidden = true;
  $('editSaveBtn').disabled = true;
  if (!keep) {
    session.editLoaded = null;
    sheetFill(['editContent'], () => { $('editContent').value = 'Loading…'; }); // the page's, not typed
  }
  try {
    const got = await r.request(`/v1/agents/${r.id}/files/${file}`);
    r.fill(['editFile', 'editContent'], () => { // the file chosen, as it is on the agent: nothing unsaved
      $('editContent').value = got.content;
      if (editReverting.has(r.id)) {
        $('editErr').textContent = EDIT_REVERTING;
        return;
      }
      session.editLoaded = { agentId: r.id, file, revision: got.revision };
      sheetButton('editSaveBtn', r.id); // on, unless its own Save is still out (HB-1484)
    });
  } catch (e) {
    if (keep) r.draw(() => { // as it was: what was typed, and the two ways on
      $('editChangedRow').hidden = false;
      sheetButton('editSaveBtn', r.id);
      r.fail(e);
    });
    else r.fill(['editFile', 'editContent'], () => { // the file chosen stays, with nothing in it to save
      $('editContent').value = '';
      // Under the forms while they are in sight, else in a toast with its name: written in the shared error box out of
      // sight, nobody saw it (HB-1487).
      r.fail(new Error(`${e.message} — nothing to save until it loads.`));
    });
  }
}

/**
 * Save the file open in the editor. It is saved over the one that was opened: changed since (an
 * agent writes to its own MEMORY.md), nothing is saved, what was typed stays, and #editChangedRow
 * offers the newer file or this one over it (HB-2111). `over`: that second answer.
 */
async function saveEditFile(over = false) {
  const session = sheetSession;
  const file = $('editFile').value, f = sheetSave('editContent');
  if (!session.editLoaded || session.editLoaded.agentId !== f.id || session.editLoaded.file !== file) {
    $('editErr').textContent = 'This file has not loaded, so there is nothing to save.';
    return;
  }
  // The editor this save is for: closed, and another agent or file opened in
  // it while it saved, its answer is said in a toast and leaves the new one
  // (with whatever is typed there) as it is (review, 2026-10-22).
  const loaded = session.editLoaded; // loaded for the agent the forms are filled for (above)
  f.hold('editSaveBtn');
  $('editErr').textContent = '';
  $('editChangedRow').hidden = true;
  try {
    const saved = await f.request(`/v1/agents/${f.id}/files/${file}`, {
      method: 'PUT', body: { content: $('editContent').value, ...(!over && { expectedRevision: loaded.revision }) },
    });
    f.say(saved.warning ? `${file} saved, but ⚠ ${saved.warning}` : `${file} saved`, saved.warning ? 15000 : undefined);
    if (session.editLoaded === loaded) {
      loaded.revision = saved.revision; // the next save is over this one
      f.saved();
    }
  } catch (e) {
    if (session.editLoaded !== loaded) f.say(`${file} was not saved: ${e.message}`, 8000);
    else if (e.code === 'changed') f.draw(() => {
      $('editChangedText').textContent = `${e.message} What you typed is still here.`;
      $('editChangedRow').hidden = false;
    });
    else f.fail(e);
  }
  finally { f.done(); } // on again while a file of its agent's is loaded (SHEET_BUTTONS)
}
/** The file as it is now, in place of what was typed: asked first, as another file is (pickEditFile), and read before that goes. */
async function openNewerFile() {
  const session = sheetSession, loaded = session.editLoaded;
  if (!await session.confirm(`Your changes to ${loaded.file} are not saved. Open the newer one and lose them?`, { yes: 'Discard changes', danger: true })) return;
  if (session.editLoaded === loaded) return loadEditFile(true);
}

async function openLogs(id, name) {
  logsAgentId = id;
  $('logsAgent').textContent = name;
  $('logsDlg').showModal();
  await loadLogs();
}

let setupLogAgentId = null;
async function openSetupLog(id, name) {
  if (id !== setupLogAgentId) $('setupLogBody').textContent = 'Loading…';
  setupLogAgentId = id;
  $('setupLogAgent').textContent = name;
  $('setupLogDlg').showModal();
  await loadSetupLog();
}
// Each read a turn (latest): a slow answer for the agent opened before paints
// nothing over the one opened since (review, 2026-10-22).
async function loadSetupLog() {
  if (!setupLogAgentId) return;
  const gen = latest('setupLog');
  try {
    const r = await api(`/v1/agents/${setupLogAgentId}/events?limit=80`);
    if (!gen.ok()) return;
    const when = (iso) => { const d = new Date(iso); return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`; };
    $('setupLogBody').innerHTML = r.events.length ? html`${r.events.map(e => html`<div style="display:flex;gap:10px;padding:3px 0;border-bottom:1px solid var(--line)"><span class="sub" style="flex:none;font-variant-numeric:tabular-nums">${when(e.at)}</span><span>${e.label}${e.note ? html` <span class="sub">— ${String(e.note).slice(0, 200)}</span>` : ''}</span></div>`)}` : '<div class="sub">Nothing recorded yet.</div>';
  } catch (e) { if (gen.ok()) $('setupLogBody').textContent = e.message; }
}

async function loadLogs() {
  if (!logsAgentId) return;
  const gen = latest('logs');
  $('logsText').textContent = 'Loading…';
  try {
    const l = await api(`/v1/agents/${logsAgentId}/logs?lines=120`);
    if (!gen.ok()) return;
    $('logsText').textContent = l.text || '(no recent output)';
    $('logsText').scrollTop = $('logsText').scrollHeight;
  } catch (e) { if (gen.ok()) $('logsText').textContent = e.message; }
}

/**
 * Sharing → Other agents it can ask (HB-1582): one add row (a pick of the person's other agents, a tick for
 * acting on what this agent asks, one for asking it back, and Apply) and the list of the agents it can ask, each
 * with its ×. Each change is one link, saved at once (PUT or DELETE /v1/agents/:id/peers/:peerId), and the list is
 * drawn again from its answer. The list read, as everything here, is a sharing read (sheetRead of the list's
 * element): Apply and × act only on a list that is the one read for the agent whose forms these are.
 */
/** The add row's ticks in words, with both agents' names once one is picked. */
function peerTickWords(id, c) {
  const me = v2Find(id)?.name || 'this agent', it = c ? c.name : 'The agent picked';
  $('peerActsWords').textContent = `${it} may act on what ${me} asks — send mail, change files, run its tools — not only answer.`;
  // What the other agent's own sheet lets it have this one do, said: unticking takes it too (HB-1582 review).
  $('peerAsksBackWords').textContent = `${it} can ask ${me} too${c?.asksBackActs ? `, and have ${me} act on what it asks (set on ${c.name}'s own sheet)` : ''}.`;
}
/**
 * The section as `candidates` (a read's answer, or a change's) has it, for agent `id`: the pick (each agent once,
 * those in the list marked), its ticks off until a pick, and the list of the agents it can ask, each in words.
 * Only in a handle's fill, which refuses an answer for forms no longer its agent's.
 */
function drawPeers(id, candidates) {
  candidates = [...candidates].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.id.localeCompare(b.id));
  sheetSession.peerCandidates = candidates;
  const me = v2Find(id)?.name || 'this agent';
  const state = (c) => (c.asleep ? ' (asleep, wakes when asked)' : c.stopped ? ' (stopped: answers once started)'
    : c.failed ? ' (failed: answers once it runs again)' : '');
  $('peerPick').innerHTML = html`<option value="">${candidates.length ? 'Pick one of your agents…' : 'No other agents yet'}</option>${candidates
      .map(c => html`<option value="${c.id}">${c.name + state(c) + (c.granted ? ' — in the list' : '')}</option>`)}`;
  $('peerActs').checked = false; $('peerAsksBack').checked = false;
  // Nothing asks the Hatchabot agent: its own sheet has no tick for being asked back.
  $('peerAsksBackRow').hidden = !!v2Find(id)?.ops;
  peerTickWords(id, null);
  const mine = candidates.filter(c => c.granted);
  $('agentPeerList').innerHTML = mine.length ? html`${mine.map(c => html`<div class="pair"><span class="grow"><b>${c.name}</b><br><span class="sub">${
        `${c.allowActions ? `Acts on what ${me} asks` : 'Answers questions only'} · ${c.asksBack ? `both ways: it can ask ${me} too${c.asksBackActs ? `, and have ${me} act on what it asks` : ''}` : 'one way'}${c.asleep ? ' · asleep, wakes when asked' : c.stopped ? ' · stopped: answers once started' : c.failed ? ' · failed: answers once it runs again' : ''}`
      }</span></span><button class="peer-edit" aria-label="${`Edit the link with ${c.name}`}" ${onAction('click', 'editPeer', [`${c.id}`])}>Edit</button><button class="danger peer-x" aria-label="${`Remove the link with ${c.name}`}" title="Remove the link" ${onAction('click', 'removePeer', [`${c.id}`, `${c.name}`])}>×</button></div>`)}` : html`<span>${candidates.length ? 'None yet: pick one above and press Apply.' : 'No other agents to ask yet.'}</span>`;
  $('peerApplyBtn').textContent = 'Apply';
  peerButtons(id); // on, unless a change to its list is out (HB-1484)
}
/**
 * Apply as agent `id` has it (SHEET_BUTTONS, and its presses: Apply's and ×'s, peerSend), and every row's × with
 * it: while a change to its list is out, no second one is sent (HB-1582 review).
 */
function peerButtons(id) {
  sheetButton('peerApplyBtn', id);
  const off = $('peerApplyBtn').disabled;
  for (const x of $('agentPeerList').querySelectorAll('.peer-x, .peer-edit')) x.disabled = off;
}
async function loadPeers() {
  const session = sheetSession;
  const el = $('agentPeerList'), r = sheetRead(el);
  sheetFill(['paneEditPeers'], () => {
    el.innerHTML = 'Loading…'; $('peerPick').innerHTML = '<option value="">Loading…</option>';
    $('peerActs').checked = false; $('peerAsksBack').checked = false;
  });
  session.peersLoadedFor = null; session.peersCurrent = null; session.peerCandidates = []; sheetButton('peerApplyBtn', r.id);
  try {
    const { candidates } = await r.request(`/v1/agents/${r.id}/peers`);
    r.fill(['paneEditPeers'], () => { session.peersLoadedFor = r.id; session.peersCurrent = r.mine; drawPeers(r.id, candidates ?? []); });
  } catch (e) {
    r.fill(['paneEditPeers'], () => { el.innerHTML = html`${e.message}`; $('peerPick').innerHTML = '<option value="">Could not read your agents</option>'; });
  }
}
/** A pick in the add row: its ticks as its link is (both off for an agent not in the list), in words with both names. */
function editPeer(peerId) {
  if (sheetSession.peersLoadedFor !== sheetSession?.id || !sheetSession.peersCurrent?.() || $('peerApplyBtn').disabled) return;
  if (!sheetSession.peerCandidates.some(c => c.id === peerId && c.granted)) return;
  $('peerPick').value = peerId;
  pickPeer();
  $('peerPick').scrollIntoView({ block: 'nearest' });
  $('peerActs').focus();
}
function pickPeer() {
  const id = sheetSession.id, c = sheetSession.peersLoadedFor === id ? sheetSession.peerCandidates.find(x => x.id === $('peerPick').value) : undefined;
  // As filled, not an edit: the link as it is. Ticked "can ask this agent too" when it already can, in the list or not.
  sheetFill(['peerActs', 'peerAsksBack'], () => { $('peerActs').checked = !!c?.allowActions; $('peerAsksBack').checked = !!c?.asksBack; });
  sheetSession.opened = c?.granted ? { peerPick: c.id } : undefined; // a link that is there, shown to be edited: nothing to lose yet (v2UnsavedTabs)
  peerTickWords(id, c);
  $('peerApplyBtn').textContent = c?.granted ? 'Save changes' : 'Apply';
}
/**
 * Apply: the link to the agent picked, saved at once as its ticks say, and the list drawn again from the answer.
 * Saved however late: said, with its agent's name under another agent's sheet, and its rebuilds offered
 * (peerRebuilds), as on its own sheet (HB-1486); nothing once the page is another person's or signed out.
 */
async function savePeers() {
  const session = sheetSession;
  const f = sheetSave(); // the agent saved is the one rebuilt (audit #047); its answer draws the section again
  // Never from an unloaded or failed list: its ticks would not be the link as it is.
  if (session.peersLoadedFor !== f.id || !session.peersCurrent?.()) { toast('Peer list not loaded yet — reopen the tab.'); return; }
  if ($('peerApplyBtn').disabled) return; // or a change to its list still out (peerSend)
  const peer = session.peerCandidates.find(c => c.id === $('peerPick').value);
  if (!peer) { f.say('Pick one of your agents first.'); return; }
  const page = sharingPage(), me = v2Find(f.id)?.name || 'this agent';
  const allowActions = $('peerActs').checked, asksBack = !$('peerAsksBackRow').hidden && $('peerAsksBack').checked;
  if (allowActions && !await f.confirm(
    `"${me}" will be allowed to ask "${peer.name}" to ACT — send mail, change files, run its tools — not just answer ` +
    `questions.\n\nOnly do this for agents you drive on purpose. Anything that can steer "${me}" (an injected email, a ` +
    `message from someone in its chat) can then reach into "${peer.name}".\n\nContinue?`)) return;
  // Its asking back taken away takes the acting its own sheet gave it: said first (HB-1582 review).
  if (!asksBack && peer.asksBack && peer.asksBackActs && !await f.confirm(
    `"${peer.name}" will no longer ask "${me}", nor have it act on what it asks (set on ${peer.name}'s own sheet).\n\nContinue?`)) return;
  await peerSend(f, page, peer.id, { method: 'PUT', body: { allowActions, asksBack } },
    `Saved: ${peer.name} ${allowActions ? `acts on what ${me} asks` : `answers ${me}'s questions`}${asksBack ? `, and can ask ${me} too` : ', one way'}.`);
}
/** ×: the link with that agent taken away, both ways, after a confirm saying what stops; then as Apply. */
async function removePeer(peerId, name) {
  const session = sheetSession;
  const f = sheetSave();
  if (session.peersLoadedFor !== f.id || !session.peersCurrent?.()) { toast('Peer list not loaded yet — reopen the tab.'); return; }
  if ($('peerApplyBtn').disabled) return; // a change to its list still out: its ×s are off with Apply (peerSend)
  const c = session.peerCandidates.find(x => x.id === peerId), page = sharingPage(), me = v2Find(f.id)?.name || 'this agent';
  const stops = [`${me} stops asking ${name}${c?.allowActions ? ', and having it act' : ''}`].concat(c?.asksBack ? [`${name} stops asking ${me}${c.asksBackActs ? ', and having it act' : ''}`] : []);
  if (!await f.confirm(`Remove the link between "${me}" and "${name}"?\n\n${stops.join('; ')}.`, { yes: 'Remove', danger: true })) return;
  await peerSend(f, page, peerId, { method: 'DELETE' }, `Removed: ${stops.join('; ')}.`);
}
/**
 * Apply's and ×'s request, with the handle `f` and `page` they took at the press: the list held (Apply and every ×
 * off for its agent) while it is out, so no second change to it is sent meanwhile (HB-1582 review); the list drawn
 * again from its answer, or read again after a failure; and the rebuilds its answer names offered (peerRebuilds).
 */
async function peerSend(f, page, peerId, req, saved) {
  f.redraws('peers');
  f.hold('peerApplyBtn'); peerButtons(f.id);
  try {
    const r = await f.request(`/v1/agents/${f.id}/peers/${encodeURIComponent(peerId)}`, req);
    if (!page()) return;
    f.fill(['paneEditPeers'], () => drawPeers(f.id, r.candidates ?? []));
    await peerRebuilds(f, page, r, saved);
    await refresh(false);
  } catch (e) {
    if (!page()) return;
    f.fail(e);
    // A link can be saved and still fail after (its call token not made): its list read again, as it is now, while
    // the forms are still its agent's (HB-1582 review).
    await f.draw(() => loadPeers());
  } finally { f.done(); f.draw(() => peerButtons(f.id)); } // on again only while its list is the one read (SHEET_BUTTONS)
}
/**
 * After a link changed: each agent its answer says needs a rebuild for it (both, for a link both ways: the asking
 * side's call-agent tool and list of agents to ask are put in then) that is still listed as the person's own is
 * offered one, by name; one deleted meanwhile, or no longer theirs, is not theirs to rebuild (HB-1486 review). Only
 * a running or stopped one (asleep too) can be rebuilt, as the rebuild route has it: any other (failed, being set up)
 * is said to take the change at its next rebuild or start. A stopped or sleeping one stays so and takes it at its next
 * start. Each rebuild is its own: one refused (busy, no container) is said by its agent's name and the others are
 * still sent (HB-1582 review). Each change offers what its own answer names, at once. Said through the press's handle `f`; nothing said or sent once the page is another
 * person's or signed out (`page`).
 */
async function peerRebuilds(f, page, r, saved) {
  const mine = (r.needRebuild ?? []).filter(a => { const x = v2Find(a.id); return x && v2Mine(x); });
  const due = mine.filter(a => a.state === 'RUNNING' || a.state === 'STOPPED'), waits = mine.filter(a => !due.includes(a));
  const and = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);
  const words = { FAILED: 'failed', PROVISIONING: 'being set up', REBUILDING: 'being rebuilt' };
  const later = waits.length ? `${and(waits.map(a => `${a.name} (${words[a.state] ?? String(a.state).toLowerCase()})`))} ${
    waits.length > 1 ? 'take' : 'takes'} the change at ${waits.length > 1 ? 'their' : 'its'} next rebuild or start.` : '';
  const note = r.note ? ` ${r.note}` : '';
  if (!due.length) { f.say([saved, later, r.note].filter(Boolean).join(' '), note || later ? 12000 : undefined); return; }
  const names = due.map(a => a.name), list = and(names.map(n => `"${n}"`));
  const take = due.length > 1 ? 'both take' : 'it takes';
  if (!await f.confirm(`${saved}\n\nRebuild ${list} now so ${take} the change? The list of agents an agent can ask, and its call-agent tool, are put in at a rebuild (memory kept, briefly offline). Without one a new link can't be used yet; one taken away is refused already.${later ? `\n\n${later}` : ''}${r.note ? `\n\n${r.note}` : ''}`)) {
    f.say(`${saved} Rebuild ${and(names)} for it to take effect.${later ? ` ${later}` : ''}${note}`, 9000);
    return;
  }
  const now = [], asleep = [], conditional = [], refused = [];
  for (const a of due) {
    if (!page()) return; // the page another person's meanwhile: nothing more sent
    try {
      const b = await f.request(`/v1/agents/${a.id}/rebuild`, { method: 'POST', body: { stoppedWaits: true } });
      if (b?.conditionalStart) conditional.push(a.name + ': ' + conditionalRebuildMessage(b));
      else (b?.atNextStart ? asleep : now).push(a.name);
    } catch (e) {
      // Busy: a change on another agent's sheet may have started its rebuild just now (rare: a quick switch of sheets).
      // Its card says "peer changes need a rebuild" while its peers are not the ones put in (peersPending).
      refused.push(e.status === 409 && /another operation is already running/i.test(String(e.message))
        ? `${a.name} was not rebuilt now: another operation is already running on it. If its card still says peer changes need a rebuild once that ends, rebuild it.`
        : `${a.name} was not rebuilt: ${e.status === 404 ? 'it has no container to rebuild, so it takes the change at its next start' : String(e.message).replace(/\.$/, '')}.`);
    }
  }
  if (!page()) return; // the page another person's while it answered: nothing said, nothing closed
  f.say([now.length ? `Rebuilding ${and(now)}…` : '',
    asleep.length ? `${and(asleep)} ${asleep.length > 1 ? 'are' : 'is'} not running, so ${asleep.length > 1 ? 'they stay' : 'it stays'} that way and ${asleep.length > 1 ? 'take' : 'takes'} the change at ${asleep.length > 1 ? 'their' : 'its'} next start.` : '',
    ...conditional, ...refused, later]
    .filter(Boolean).join(' '), refused.length ? 15000 : 9000);
}

async function renderConnections() {
  // Two reads for the agent the forms are filled for: your accounts, for the picker, and the agent's own.
  const el = $('connList'), picker = sheetRead('connAttachPick'), r = sheetRead('connList');
  el.innerHTML = 'Checking the agent…';
  sheetFill(['connNoSend', 'connAttachPick'], () => {
    // Reset the attach-time "no send" toggle to its safe default every time the
    // dialog opens — it's one shared control, not per-agent state, so without
    // this it carries over whatever the previous agent card left it on.
    $('connNoSend').checked = true;
    // The attach picker: the caller's vault, minus accounts already on this agent.
    // Emptied first: a failed read left the previous agent's list selectable
    // (audit 2026-10-23, B20).
    $('connAttachPick').innerHTML = '<option value="">Loading your accounts…</option>';
    $('connAttachBtn').disabled = true;
  });
  picker.request('/v1/connections').then(({ connections }) => picker.fill(['connAttachPick'], () => {
    const open = connections.filter(c => !c.attachedTo.some(a => a.id === picker.id));
    $('connAttachPick').innerHTML = open.length ? html`${open.map(c => html`<option value="${c.id}">${DEMO ? 'account' : c.email}</option>`)}` : '<option value="">— no account left to attach —</option>';
    sheetButton('connAttachBtn', picker.id); // on with an account to attach, unless its own Attach is out (HB-1484)
  })).catch(() => picker.fill(['connAttachPick'], () => {
    $('connAttachPick').innerHTML = '<option value="">— could not read your accounts; reopen to try again —</option>';
  }));
  try {
    const { accounts } = await r.request(`/v1/agents/${r.id}/connections`);
    r.draw(() => {
      el.innerHTML = accounts.length ? html`${accounts.map((a, i) => html`<div class="pair"><span class="grow"><b class="pii">${a.email}</b>
            <span class="sub">${a.auth}${a.client && a.client !== 'default' ? ` · client: ${a.client}` : ''}</span>
            <span id="connGmailOut${i}" class="sub" role="status" style="display:block"></span></span>
            ${!a.services || a.services.includes('gmail') ? html`<button title="Checks the sign-in and asks Gmail for the inbox's counts, from inside the agent. Reads no mail and sends nothing." ${onAction('click', 'testAgentGmail', [{ $: 'el' }, `${a.email ?? ''}`, (i)])}>Test Gmail</button>` : ''}
            <button class="danger" title="Takes this agent's access away at once; the Google account itself is untouched" ${onAction('click', 'disconnectAccount', [`${a.email ?? ''}`])}>Disconnect</button></div>`)}` : 'None yet — attach one above, or ask the agent to connect its own.';
    });
  } catch (e) { r.draw(() => { el.innerHTML = html`${e.message}`; }); }
}

/** Real calls at Google from inside this agent, for one account. */
async function testAgentGmail(btn, email, i) {
  // Its answer goes under its row while the forms are still its agent's (another's list is drawn over the row); otherwise,
  // or out of sight, it is said in a toast with its agent's name, as the folder and search tests (HB-1486).
  // Nothing once the page is another person's, or signed out (HB-1486 review).
  const f = sheetSave(), out = $(`connGmailOut${i}`), page = sharingPage();
  out.textContent = 'Testing…';
  let said;
  await withBusy(btn, async () => {
    try {
      const r = await f.request(`/v1/agents/${f.id}/connections/${encodeURIComponent(email)}/test`, { method: 'POST' });
      said = `${r.ok ? '✓' : '⚠'} ${r.detail}`;
    } catch (e) { said = `⚠ ${e.message}`; }
  });
  if (!page()) return;
  const drawn = f.draw(() => { if (!out?.isConnected) return false; out.textContent = said; return true; });
  if (!drawn || !f.shown()) f.say(said, 9000);
}

async function attachConnection() {
  const id = $('connAttachPick').value;
  if (!id) { toast('Pick a connection to attach.'); return; }
  const f = sheetSave().hold('connAttachBtn'); // its success draws the picker and the box again: renderConnections notes them
  try {
    const r = await f.request(`/v1/agents/${f.id}/connections/attach`, {
      method: 'POST', body: { connectionId: id, gmailNoSend: $('connNoSend').checked },
    });
    f.say((r.live ? 'Attached — the agent can use it now.'
      : r.error ? `Attached, but not live yet: ${r.error}` : 'Attached — the agent gets it when its build is over, or at its next start.'), 8000);
    await f.draw(renderConnections);
  } catch (e) { f.fail(e, 10000); }
  finally { f.done(); } // on again with an account left to attach (SHEET_BUTTONS)
}

// ---- platform connections (main Settings → Connections) --------------------

const CONN_SERVICES = [
  ['gmail', 'Gmail', true], ['calendar', 'Calendar', true], ['drive', 'Drive', true],
  ['sheets', 'Sheets', false], ['docs', 'Docs', false], ['contacts', 'Contacts', false],
];
let platformConnections = [];

function renderConnServices() {
  const box = $('connServices');
  if (box.childElementCount) return; // static — render once
  box.innerHTML = html`${CONN_SERVICES.map(([key, label, on]) => html`
    <label style="display:flex;gap:5px;align-items:center;font-weight:400;margin:0;width:auto;cursor:pointer">
      <input type="checkbox" data-svc="${key}"${on ? ' checked' : ''} style="width:auto;flex:none"> ${label}</label>`)}`;
}

async function loadConnections() {
  renderConnServices();
  try {
    const cs = await api('/v1/google-oauth/client');
    $('connClientBox').innerHTML = cs.configured ? html`
      <div class="pair" style="flex-wrap:wrap;gap:6px">
        <span class="grow">🔑 OAuth client <code style="font-size:12px">${cs.clientId.slice(0, 24)}…</code>
          <span class="sub">the one-time Google Cloud setup is done for this server</span></span>
        <button ${onAction('click', 'removeOAuthClient')} class="danger">Remove</button>
      </div>` : html`
      <details style="border:1px solid var(--warn);border-radius:10px;padding:10px 12px" open>
        <summary style="cursor:pointer"><b>One-time setup (server owner):</b> create this server's Google OAuth client</summary>
        <div class="sub" style="margin-top:8px">
          Done once per installation — after this, everyone just clicks Connect.
          Use a personal account you'll keep (not a Workspace account — its
          domain rules would lock family gmail.com accounts out).
          <ol style="margin:6px 0 6px 18px;padding:0">
            <li><b>Create a project.</b> Open <b>console.cloud.google.com</b> (agree to
              the terms if it's your first visit) → click the <b>project picker</b> at
              the very top of the page (next to the "Google Cloud" logo — it shows a
              project name or "Select a project") → <b>NEW PROJECT</b> → name it e.g.
              <i>Hatchabot</i> → Create, then make sure the picker now shows it.</li>
            <li><b>Enable the APIs.</b> Left menu → <b>APIs &amp; Services → Library</b>:
              search and <b>Enable</b> <i>Gmail API</i>, <i>Google Calendar API</i>,
              <i>Google Drive API</i> (+ Sheets/Docs/People if you'll use them).</li>
            <li><b>Consent screen.</b> APIs &amp; Services → <b>OAuth consent screen</b> →
              user type <b>External</b> → fill the app name + your email (the two
              required fields) → under <b>Test users</b>, add every household email
              that will connect (including any Workspace addresses like a condo
              account). Later, press <b>Publish app</b> here — Testing mode expires
              everyone's tokens after 7 days.</li>
            <li><b>Create the client.</b> APIs &amp; Services → <b>Credentials → Create
              credentials → OAuth client ID</b> → application type <b>Web
              application</b> → under <b>Authorized redirect URIs</b>, add exactly:</li>
          </ol>
          <div style="display:flex;gap:8px;align-items:center;margin:4px 0">
            <code id="connRedirectUri" style="flex:1;padding:6px 8px;background:var(--panel-2);border-radius:6px;font-size:12px;word-break:break-all">${cs.redirectUri}</code>
            <button ${onAction('click', 'copyFromEl', ["connRedirectUri", "Copied", "Could not copy — select the address and copy it by hand", 3000, 8000])}>Copy</button>
          </div>
          <div class="sub" style="margin:2px 0 8px">5. Paste the client ID and secret it gives you:</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <input type="text" id="connClientId" placeholder="…apps.googleusercontent.com" style="flex:2;min-width:220px">
            <input type="password" id="connClientSecret" placeholder="Client secret" autocomplete="off" style="flex:1;min-width:160px">
            <button class="primary" ${onAction('click', 'saveOAuthClient')}>Save</button>
          </div>
          <div class="sub" style="margin-top:6px">⚠ While the consent screen is in <b>Testing</b> mode, Google expires tokens
            after 7 days unless you publish the app (unverified-publish works for a household — users click through one
            "unverified" warning at connect time, once).</div>
        </div>
      </details>`;
  } catch (e) { $('connClientBox').innerHTML = html`<div class="sub">${e.message}</div>`; }
  try {
    const { connections, ending } = await api('/v1/connections');
    platformConnections = connections;
    $('connVault').innerHTML = connections.length ? html`${connections.map(c => {
      const agents = c.attachedTo ?? [];
      const rows = agents.length ? agents.map(a => {
        const old = !c.needsReconnect && a.secretPending;
        const badge = a.stale || old ? '⚠' : (a.materializedAt ? '✓' : '·');
        const when = a.attachedAt ? `attached ${localDay(a.attachedAt)}` : 'attached before this was tracked';
        const pull = a.materializedAt ? `, token pulled ${ago(a.materializedAt)}` : ', token pull not tracked yet';
        const warn = a.stale && !c.needsReconnect ? html` · <b>still has the sign-in from before this account was connected again — it gets the new one within about ten minutes while it runs, or at its next start</b>`
          : old ? html` · <b>still has the old client secret — it gets the new one at its next start or rebuild; keep the old secret at Google until then</b>` : '';
        return html`
        <div class="sub" style="display:flex;gap:6px;align-items:baseline${a.stale || old ? ';color:var(--warn)' : ''}">
          <span>${badge}</span>
          <span class="grow"><b style="font-weight:600">${a.name}</b> — ${when}${pull}${warn}</span>
        </div>`;
      })
        : html`<div class="sub">not attached to any agent yet</div>`;
      return html`
      <div class="pair" style="flex-wrap:wrap;gap:6px;align-items:flex-start">
        <span class="grow"><b class="pii">${c.email}</b>${c.staleCount ? html` <span style="color:var(--warn);font-size:12px">· ${c.staleCount} waiting for the new sign-in</span>` : ''}${c.secretPendingCount ? html` <span style="color:var(--warn);font-size:12px">· ${c.secretPendingCount} waiting for the new secret</span>` : ''}${c.needsReconnect ? html` <span class="conn-reconnect" style="color:var(--warn);font-size:12px">· ⚠ made with an earlier OAuth client — press Connect and pick this account again</span>` : ''}
          <span class="sub">${((c.services ?? []).join(', ') || 'default services')} · last consent ${localDay(c.createdAt)}${c.createdAt ? ` (${ago(c.createdAt)})` : ''}</span>
          <div style="margin-top:4px;display:flex;flex-direction:column;gap:2px">${rows}</div></span>
        <button ${onAction('click', 'startGoogleConnect', [c.services ?? []])}>Connect again</button>
        <button class="danger" ${onAction('click', 'removeConnection', [`${c.id ?? ''}`, `${c.email ?? ''}`])}>Remove</button>
      </div>`;
    })}` : 'None yet — press Connect above. Each person connects their own accounts from their own login.';
    renderConnEnding(ending);
  } catch (e) { $('connVault').innerHTML = html`${e.message}`; }
}

/**
 * Removed accounts whose access is still being ended at Google, and those
 * Hatchabot gave up on, to remove by hand until marked done (HB-1336): they
 * were in the server log and a chat message only.
 */
function renderConnEnding(ending) {
  const el = $('connEnding');
  const rows = ending || [];
  el.hidden = !rows.length;
  if (!rows.length) { el.innerHTML = ''; return; }
  // A token a reconnect with another Google Cloud project's client replaced (HB-1396): the account stays connected.
  const what = (x) => x.replaced ? 'the access it gave the OAuth client used before it was connected again' : 'its access';
  // Not only removed accounts: a reconnected one's replaced token is listed too (HB-1396).
  el.innerHTML = html`<h4 style="margin:16px 0 4px">Access still being ended</h4>${rows.map(x => x.givenUpAt ? html`
    <div class="pair conn-given-up" style="flex-wrap:wrap;gap:6px;align-items:flex-start;color:var(--warn)">
      <span class="grow">⚠ <b class="pii">${x.email}</b> — Hatchabot asked Google ${String(x.tries)} times from ${localDay(x.since)} to end ${what(x)}, and Google never confirmed it. It stopped asking on ${localDay(x.givenUpAt)} and deleted its copy of the token.
        <span class="sub">Remove the access by hand: in that Google Account, Security → Your connections to third-party apps &amp; services${x.replaced ? ' (the app of that earlier client, not the one connected now)' : ''}.${x.lastAnswer ? ` Its last answer: ${x.lastAnswer}.` : ''}</span></span>
      <button data-id="${x.id}" ${onAction('click', 'dismissConnEnding', [{ $: 'el' }])}>Done — I removed it</button>
    </div>` : html`
    <div class="sub conn-ending" style="display:flex;gap:6px;align-items:baseline">
      <span>·</span>
      <span class="grow"><b class="pii" style="font-weight:600">${x.email}</b> — ${x.replaced ? `connected again with another OAuth client ${localDay(x.since)}` : `removed ${localDay(x.since)}`}${x.since ? ` (${ago(x.since)})` : ''}; ${x.copyLeft
        // Google's part is done; only the secret store kept Hatchabot's copy (HB-1336 review).
        ? `Google's part is done, but Hatchabot's copy of its token could not be deleted yet${x.lastAnswer ? ` (${x.lastAnswer}${x.lastTriedAt ? `, ${ago(x.lastTriedAt)}` : ''})` : ''}. Hatchabot tries again every ten minutes.`
        : `ending ${what(x)} at Google is not confirmed yet${x.lastAnswer ? ` (${x.lastAnswer}${x.lastTriedAt ? `, ${ago(x.lastTriedAt)}` : ''})` : ''}. Hatchabot tries again every ten minutes, for at least a week.`}</span>
    </div>`)}`;
}

async function dismissConnEnding(btn) {
  try { await api(`/v1/connections/ending/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' }); }
  catch (e) { toast(e.message, 10000); }
  await loadConnections();
}

async function saveOAuthClient() {
  const body = { clientId: $('connClientId').value.trim(), clientSecret: $('connClientSecret').value.trim() };
  try {
    let r;
    try {
      r = await api('/v1/google-oauth/client', { method: 'PUT', body });
    } catch (e) {
      // A different client breaks the connections the old one made: the
      // server names how many, and saves only when that is what's wanted.
      if (e.code !== 'google_client_change') throw e;
      if (!await askConfirm(`${e.message}\n\nSave this client anyway?`)) return;
      r = await api('/v1/google-oauth/client', { method: 'PUT', body: { ...body, confirm: true } });
    }
    toast(r?.reconnect
      ? `OAuth client saved. ${r.reconnect} connection${r.reconnect === 1 ? '' : 's'} must be connected again (marked below).`
      : r?.pushing || r?.waiting
        ? `OAuth client saved. ${r.pushing ? `The new secret is going to ${r.pushing} running agent${r.pushing === 1 ? '' : 's'}. ` : ''}${r.waiting ? `${r.waiting} other${r.waiting === 1 ? '' : 's'} get${r.waiting === 1 ? 's' : ''} it at the next start: keep the old secret at Google until then.` : ''}`
        : 'OAuth client saved — Connect now works for everyone on this server.', r?.reconnect || r?.waiting ? 10000 : undefined);
    await loadConnections();
  } catch (e) { toast(e.message, 10000); }
}

async function removeOAuthClient() {
  if (!await askConfirm('Remove the Google OAuth client?\n\nNew connects stop working until one is configured again. Put the same client back to keep the accounts already connected: a different one means each must be connected again.', { yes: 'Remove', danger: true })) return;
  try { await api('/v1/google-oauth/client', { method: 'DELETE' }); await loadConnections(); } catch (e) { toast(e.message, 10000); }
}

/** `again`: the services of an account connected again from its row, which the new sign-in is to keep (HB-2113); without it, those ticked. */
async function startGoogleConnect(again) {
  const request = openingRequest($('aiDlg'));
  const services = again ?? [...$('connServices').querySelectorAll('input:checked')].map(i => i.dataset.svc);
  try {
    const { url } = await api('/v1/connections/google/start', { requestSession: request, method: 'POST', body: { services } });
    if (!request.ok()) return;
    window.open(url, '_blank', 'noopener');
    toast('Finish the consent in the new tab, then press ⟳ here.', 10000);
  } catch (e) { if (request.ok()) toast(e.message, 10000); }
}

async function removeConnection(id, email) {
  if (!await askConfirm(`Remove ${email} from this server?\n\nEvery agent it's attached to loses access, and the token is revoked at Google.`, { yes: 'Remove', danger: true })) return;
  try {
    const r = await api(`/v1/connections/${id}`, { method: 'DELETE' });
    const later = r?.pendingOn ? ` ${r.pendingOn} agent${r.pendingOn === 1 ? '' : 's'} could not lose it just now: it goes when a build there is over, or at the next start.` : '';
    // Connected again while this ran (HB-1202): the newer consent stays, listed, and off its agents.
    toast(r?.connectedAgain
      ? `${email} was connected again while it was being removed, so the new connection stays (listed below). It is off the agents it was attached to: attach it again where it is wanted.${later}`
      : r?.stillEnding
        // Not confirmed by Google (HB-1336): listed below while Hatchabot asks again.
        ? `${email} removed, and off its agents. Ending its access at Google is not confirmed yet: Hatchabot tries again, and it is listed below until it is.${later}`
        : `${email} removed and revoked.${later}`, r?.connectedAgain || r?.stillEnding || later ? 10000 : undefined);
    await loadConnections();
  } catch (e) { toast(e.message, 10000); }
}

async function disconnectAccount(email) {
  const f = sheetSave(); // at the press: its question is answered later (the page's own dialog, HB-1626)
  if (!await f.confirm(`Disconnect ${email} from this agent?\n\nThe agent loses access immediately. The account itself stays connected to the server (⚙ Settings → Connections) for other agents.`, { yes: 'Disconnect', danger: true })) return;
  try {
    // The server tells the two apart: a platform-attached account is DETACHED
    // (removing only the container copy re-imported it on the next rebuild),
    // anything else is an agent-made connection and is removed from gog. The
    // page used to decide from /v1/connections, and when that read failed it
    // sent a platform account down the raw remove.
    const r = await f.request(`/v1/agents/${f.id}/connections/${encodeURIComponent(email)}`, { method: 'DELETE' });
    f.say(r.detached && r.removed === false
      ? `${email} detached. It could not be taken off the agent just now: that is tried again as soon as the agent is free, or at its next start.`
      : `${email} disconnected.`, r.removed === false ? 10000 : undefined);
    await f.draw(renderConnections);
  } catch (e) { f.fail(e, 10000); }
}

// ---- the agent sheet's edit sections: snapshots, its model and source, data, environment values ----
/** An agent's settings are one sheet; each tab mounts its own sections. */
function openEdit(id, name, tab = 'def') {
  return openV2Agent(id, V2_TAB_FOR_EDIT[tab] ?? 'personality');
}

/** Fill and read just the controls mounted for this opening. */
function prepareEdit(id, name, tab) {
  const cur = v2Find(id);
  sheetFill(V2_SHEET_FORMS, () => {
    if (tab === 'personality') {
      $('editName').value = name;
      $('editDesc').value = cur?.persona ?? '';
      sheetSession.editLoaded = null;
      fillSetupFields(sheetSession, cur);
      sheetSession.editParamsFills++;
      renderSetupValues(cur);
      onParamTypeChange();
      renderParamList();
      void loadEditFile();
      void loadSnapshots();
    } else if (tab === 'ai') {
      reconcileAiPicker(cur);
      $('editCheckpoint').checked = true;
    } else if (tab === 'knowledge') {
      onRepoPublic();
      renderDataList(cur?.dataSources, cur?.foldersAsked);
      void renderConnections();
    } else if (tab === 'sharing') {
      if ($('tgMembersBlock')) void renderEditMembers();
      void loadPeers();
    } else if (tab === 'messaging' && $('tgBotWho')) {
      renderBotWho(cur);
    } else if (tab === 'advanced') {
      if ($('editImage')) void populateImagePicker(cur.image ?? '');
      if ($('editEmbedMode')) {
        $('editEmbedMode').value = cur.embedMode || 'baked';
        $('embedModeStatus').textContent = embedModeText(cur);
      }
      if ($('editMemoryCap')) fillMemoryCapRow(cur);
      if ($('paneEditEnv')) {
        sheetSession.envSignature = JSON.stringify(cur.envVars ?? []);
        renderEnvList(cur.envVars);
      }
    }
    for (const button of Object.keys(SHEET_BUTTONS)) sheetButton(button, id);
  });
}

async function loadSnapshots() {
  const el = $('snapList');
  const r = sheetRead('snapshots'); // a slower answer for the agent opened before, or an older read, must not land here
  try {
    const snaps = await r.request(`/v1/agents/${r.id}/snapshots`);
    r.draw(() => {
      el.innerHTML = snaps.length ? html`${snaps.map(s => html`
          <div class="pair">
            <span class="grow">🕘 <b>${s.label}</b>
              <span style="color:var(--dim)">${ago(s.createdAt)} · ${s.files.length} files${s.reason === 'manual' ? ' · kept' : ''}</span>
            </span>
            <button ${onAction('click', 'revertSnapshot', [`${s.id}`, `${s.label ?? ''}`])}>Revert</button>
            <button class="danger" title="Delete this restore point" ${onAction('click', 'deleteSnapshot', [`${s.id}`, `${s.label ?? ''}`])}>×</button>
          </div>`)}` : '<div class="sub">No snapshots yet — one is taken automatically before your next edit.</div>';
    });
  } catch (e) { r.draw(() => { el.innerHTML = html`<div class="sub">${e.message}</div>`; }); }
}

async function takeSnapshot() {
  // Taken and held at the press, through its question (the page's own dialog, HB-1626): given back however it ends.
  const f = sheetSave().hold('snapBtn');
  try {
    const label = await f.prompt('Name this snapshot (optional):', { value: '' });
    if (label === null) return;
    await f.request(`/v1/agents/${f.id}/snapshots`, { method: 'POST', body: { label } });
    f.say('Snapshot saved');
    await f.draw(loadSnapshots);
  } catch (e) { f.fail(e); }
  finally { f.done(); }
}

async function deleteSnapshot(snapId, label) {
  const f = sheetSave(); // at the press: its question is answered later (the page's own dialog, HB-1626)
  if (!await f.confirm(`Delete snapshot "${label}"? This restore point is gone for good — the agent's live files are untouched.`, { yes: 'Delete', danger: true })) return;
  try {
    await f.request(`/v1/agents/${f.id}/snapshots/${snapId}`, { method: 'DELETE' });
    f.say('Snapshot deleted');
    await f.draw(loadSnapshots);
  } catch (e) { f.fail(e); }
}

// Agents whose revert is still running: their editor reads but cannot save
// (picking another file read it with Save on, and a Save then put back the
// text the revert was replacing — regression audit, 2026-10-22).
const editReverting = new Map();
const EDIT_REVERTING = 'Reverting… the editor reloads when it is done.';
function reloadAfterRestore(session, restored) {
  if (!session.active) return;
  // The snapshot replaces all three core files, removing any absent from it.
  if (!restored) return loadEditFile();
  if (session.restoring) delete session.restoring.editContent;
  return Promise.all([loadEditFile(), loadSnapshots()]);
}
async function revertSnapshot(snapId, label) {
  const session = sheetSession;
  const f = sheetSave(); // at the press: its question is answered later (the page's own dialog, HB-1626)
  if (!await f.confirm(`Revert to "${label}"? The agent's SOUL, AGENTS and MEMORY files go back to that point. Its current files are snapshotted first, so this is undoable. Applies to new conversations (send /new in its chat).`)) return;
  if (!f.mine() || editReverting.has(f.id)) return;
  const page = sharingPage();
  editReverting.set(f.id, restored => reloadAfterRestore(session, restored));
  f.draw(() => { session.editLoaded = null; $('editSaveBtn').disabled = true; $('editErr').textContent = EDIT_REVERTING; });
  const complete = (restored = true) => {
    const parked = session.drafts.personality;
    if (restored && parked) delete parked.fields.editContent;
    const reload = editReverting.get(f.id);
    editReverting.delete(f.id);
    return reload?.(restored);
  };
  try {
    // Once dispatched the server can restore files even after the initiating pane leaves.
    const res = await api(`/v1/agents/${f.id}/snapshots/${snapId}/restore`, { method: 'POST', body: {}, retrySignal: f.signal });
    if (res?.operation?.id) { v2FollowOp(res.operation, complete); return; }
    f.say(`Reverted ${res.restored.join(', ')}`);
  } catch (e) {
    if (e.status >= 400 && e.status < 500 && e.status !== 408) { await complete(false); f.fail(e); return; }
    // A lost response or gateway error can follow a committed restore. Read its
    // current operation before allowing another save. Retry a failed status read.
    await poll(async () => {
      if (!page()) { editReverting.delete(f.id); return true; }
      let agent;
      try { agent = await api(`/v1/agents/${f.id}`); }
      catch (readError) {
        if (readError.status !== 403 && readError.status !== 404) return false;
        editReverting.delete(f.id);
        return true;
      }
      if (!page()) { editReverting.delete(f.id); return true; }
      if (agent?.id !== f.id) return false;
      if (agent.operation?.kind === 'restore-snapshot' && agent.operation.id && v2OpGoing(agent)) {
        v2FollowOp(agent.operation, complete);
      } else {
        if (agent.busy && !agent.operation) return false;
        await complete();
        f.fail(e);
      }
      return true;
    }, { every: 2000 }).ended;
    return;
  }
  await complete();
}

/**
 * One local model fits in memory at a time. Two agents on two DIFFERENT
 * local models evict each other on every message — each reply then pays a
 * ~10s reload. Warn before the user builds that for themselves.
 */
function localClashWarning(chosen, exceptAgentId) {
  if (chosen?.vendor !== 'local') return '';
  const clash = agents.find(a => {
    if (a.id === exceptAgentId) return null;
    const p = profiles.find(x => x.id === a.aiProfileId);
    return p?.vendor === 'local' && p.model !== chosen.model;
  });
  if (!clash) return '';
  const other = profiles.find(x => x.id === clash.aiProfileId);
  return `\n\n⚠ "${clash.name}" already uses the local model ${other?.model}. ` +
    `This machine keeps ONE local model in memory, so the two agents would ` +
    `evict each other and every reply would stall ~10s while the model reloads.`;
}

/**
 * The per-agent model picker. Shown only for cloud sources (a local source
 * runs its one model, so there's nothing to choose). The first option follows
 * the source's default; the rest are the source's switchable models. The empty
 * value means "no override" — the PATCH sends null to clear it.
 */
function renderModelPicker(menu, def, override) {
  sheetFill(['editModel'], () => {
    const row = $('modelRow');
    // No menu (a local source): hidden, and with none of the last agent's models left in it (HB-1487): '' is no pin.
    if (!menu?.length) { row.style.display = 'none'; $('editModel').innerHTML = '<option value="" selected>Source default</option>'; return; }
    row.style.display = '';
    // A pin no longer on the menu (source edited under it) must not silently
    // read as "Source default" — surface it as an explicit, selected option so
    // the UI reports what the agent is actually still pinned to.
    const stale = override && !menu.includes(override);
    $('editModel').innerHTML =
      html`<option value=""${!override ? ' selected' : ''}>Source default (${def})</option>${menu.map(m =>
        html`<option value="${m}"${m === override ? ' selected' : ''}>${m}${m === def ? ' — default' : ''}</option>`
      )}${stale ? html`<option value="${override}" selected>${override} — no longer offered</option>` : ''}`;
  });
}

// The agent's own view (its saved profile + pin) vs a view of a source the
// user just selected in the dropdown but hasn't applied yet.
function reconcileAiPicker(agent) {
  const profile = $('editProfile'), model = $('editModel');
  const sourceDraft = v2KeepsChoice('editProfile', agent.aiProfileId) ? profile.value : null;
  const chosenSource = sourceDraft !== null && [...profile.options].find(o => o.value === sourceDraft);
  const modelDraft = v2KeepsChoice('editModel', agent.modelOverride || '') ? model.value : null;
  sheetFill(['editProfile'], () => {
    profile.innerHTML = html`${profiles.map(p => html`<option value="${p.id}"${p.id === agent.aiProfileId ? ' selected' : ''}>${sourceOptionLabel(p)}</option>`)}`;
  });
  if (sourceDraft !== null) {
    if (chosenSource && ![...profile.options].some(o => o.value === sourceDraft)) profile.add(chosenSource);
    profile.value = sourceDraft;
  }
  onEditProfileChange();
  if (modelDraft !== null) {
    if (![...model.options].some(o => o.value === modelDraft)) model.add(new Option(modelDraft + ' — no longer offered', modelDraft));
    model.value = modelDraft;
  }
}
function renderModelPickerForAgent(agent) {
  renderModelPicker(agent?.profileModels, agent?.profileDefaultModel, agent?.modelOverride);
}
function renderModelPickerForProfile(p) {
  if (!p || p.vendor === 'local') { renderModelPicker([], undefined, undefined); return; }
  const menu = [p.model, ...(p.models ?? [])].filter((m, i, a) => m && a.indexOf(m) === i);
  // Switching source drops any old pin — show the new source's default.
  renderModelPicker(menu, p.model, undefined);
}

/**
 * The source menu shows what agent `id` runs: its own source, or, when the menu does not list that
 * source (prepareEdit then shows the first), the first. Else a source is picked and not yet applied.
 */
function sourceAsSaved(id) {
  const menu = $('editProfile'), src = agents.find(x => x.id === id)?.aiProfileId;
  const listed = [...menu.options].map(o => o.value);
  return menu.value === (listed.includes(src) ? src : listed[0] ?? '');
}
// The source dropdown changed: reflect the newly-chosen source's models
// immediately (before "Use this" is pressed), so the picker never lists the
// previous source's models. But a model can't be PINNED until the source
// switch itself is applied (the server validates the pin against the agent's
// CURRENT source), so the model button's lock keeps it off, with a hint, until
// then (SHEET_BUTTONS: worked out from the menu and the agent, HB-1484).
function onEditProfileChange() {
  if (sourceAsSaved(sheetSession?.id)) renderModelPickerForAgent(agents.find(x => x.id === sheetSession?.id));
  else renderModelPickerForProfile(profiles.find(p => p.id === $('editProfile').value));
  sheetButton('modelBtn', sheetSession?.id);
}

async function switchModel() {
  const model = $('editModel').value || null; // '' → null clears the override
  // The agent whose model it is, as Use this was pressed: what comes back is said for it, and
  // the button is given back only to its forms (another's lock stays: HB-1484).
  const f = sheetSave('editModel').hold('modelBtn');
  try {
    // Live change: OpenClaw reads the model per turn, so a running agent picks
    // it up on the next message — no rebuild, no restart, no downtime.
    const r = await f.request(`/v1/agents/${f.id}/model`, { method: 'POST', body: { model } });
    f.saved();
    // failed: its runtime refused it, so it still answers on the old model (as Bulk actions say too, HB-0595).
    f.say((r.failed ? `Saved ${r.model}, but its runtime refused it: it answers on the old model until you try again or Rebuild.`
      : r.live
      ? `Now running ${r.model} — effective on the next message, no rebuild.`
      : r.staged ? `Set to ${r.model} — written to the stopped agent; applies when it next starts.`
      : r.rebuild ? `Saved. ${r.rebuildReason || 'The model applies on its next rebuild.'}`
      : `Set to ${r.model} — applies on its next rebuild.`), 8000);
    // 'pending': its class is still applying a change; whether it leaves is decided once that is done.
    if (r.classDetached === 'pending') f.say('Its class is applying a change: once that is done, it leaves the class if the class pins a different model.', 6000);
    else if (r.limitsKept) f.say(`${leftClassKeptLimits(r.limitsKept, 'It')} (The class pins a different model.)`, 12000);
    else if (r.classDetached) f.say('Detached from its class (the class pins a different model).', 6000);
    await refresh(false);
  } catch (e) { f.fail(e); }
  finally { f.done(); }
}

async function switchProfile() {
  const id = $('editProfile').value;
  // The agent and the checkpoint box as they were when Use this was pressed: with
  // the sheet closed and another agent's opened while it saved, the rebuild went
  // to that other agent, with its box (audit #047).
  const f = sheetSave('editProfile', 'editCheckpoint'), checkpoint = $('editCheckpoint').checked;
  const chosen = profiles.find(p => p.id === id);
  // Held at the press, through its question (the page's own dialog, HB-1626): given back however it ends.
  f.hold('profileBtn');
  try {
    if (!await f.confirm(`Use "${chosen?.name}" (${chosen?.model}) for this agent?\n\nApplies on the next Rebuild — its memory is kept.${localClashWarning(chosen, f.id)}`)) return;
    const saved = await f.request(`/v1/agents/${f.id}`, { method: 'PATCH', body: { aiProfileId: id } });
    f.saved();
    // The agent as saved, in the page's own record now: the poll below can fail, and the model
    // button's lock and menu (sourceAsSaved) waited on it, "Apply the source change first" over
    // the source just applied (HB-1484). Its answer is the agent; else what was sent.
    const a = agents.find(x => x.id === f.id);
    if (a && saved?.aiProfileId) for (const k of ['aiProfileId', 'profileModels', 'profileDefaultModel', 'modelOverride']) a[k] = saved[k];
    else if (a) a.aiProfileId = id;
    const name = a?.name || 'this agent';
    if (await f.confirm(`Saved. ${saved?.imageCheck ? saved.imageCheck + ' ' : ''}Rebuild "${name}" now to start using it?\n\nThe agent restarts (memory kept) and is briefly offline; one that is not running stays that way and uses it from its next start. Tip: send /new in its chat afterwards — a fresh conversation suits a new model.`)) {
      const r = await f.request(`/v1/agents/${f.id}/rebuild`, {
        method: 'POST', body: { checkpoint, stoppedWaits: true },
      });
      f.say(r?.rebuildMessage ?? (r?.atNextStart ? 'Saved. It is not running, so it stays that way: it starts on the new AI source next time.'
        : checkpoint ? 'Saving conversation to memory, then rebuilding…'
        : 'Rebuilding with the new AI source'));
    } else {
      f.say('Saved — Rebuild to apply it');
    }
    await refresh(false);
    // Dialog stayed open: the agent is now on the new source (and any stranded
    // pin was cleared server-side). Re-render the model picker from the fresh
    // agent so it lists the new source's models, not the old ones; or, with
    // another source picked while this one saved, that one's, its model button
    // still waiting on Use this (HB-1484).
    f.draw(onEditProfileChange);
  } catch (e) { f.fail(e); }
  finally { f.done(); }
}

// The unified data list: legacy read-only folders + richer data sources, each
// with a kind icon and an access badge, so it's obvious what the agent can see.
// `asked`: the folders of this machine its imported copy asked for and was not
// given (foldersAsked, HB-1999), each with an Add that goes through the add
// route: read-only first, writable only where the copy asked to write.
function renderDataList(sources, asked) {
  sheetSession.editData = sources ?? [];
  sheetSession.editAsked = asked ?? [];
  const badge = d => d.access === 'rw'
    ? html`<span style="color:var(--accent);font-weight:600">writable</span>`
    : html`<span style="color:var(--dim)">read-only</span>`;
  const isPublicRepo = d => d.kind === 'git' && /^https:\/\//.test(d.repoUrl || '');
  const icon = d => isPublicRepo(d) ? '🌐' : d.kind === 'git' ? '🔧' : (d.access === 'rw' ? '✏️' : '📁');
  // Where the agent finds it: a repo is cloned under its home (~/.openclaw/<repo>), a folder is mounted under /data.
  const where = d => isPublicRepo(d)
    ? `→ ~/.openclaw/${d.mountName} · public, read-only`
    : d.kind === 'git'
    ? html`→ ~/.openclaw/${d.mountName} · ${badge(d)}`
    // What its last build found of it (HB-2118): one that was not there is not mounted.
    : d.atBuild === 'gone' ? html`<span style="color:var(--warn)">⚠ not there when it was last built, so the agent does not have it. Put it back (or plug in its drive), then Rebuild</span> · ${badge(d)}`
    : d.atBuild === 'runner' ? html`<span style="color:var(--warn)">⚠ not mounted: the agent runs on another machine</span> · ${badge(d)}`
    : html`→ ${d.mountAtHostPath ? d.hostPath + ' (same path)' : '/data/' + d.mountName} · ${badge(d)}${d.atBuild === 'empty' ? ' · it was empty and owned by root when the agent was last built: press Test' : ''}`;
  // Legacy shared folders have no data-source row to update — they're managed
  // through sharedPaths, so they get no toggle. The button says what it DOES
  // ("Make writable"), not a state: "→ writable" read as already writable (Chris, 2026-10-23).
  const toggle = d => (d.legacy || isPublicRepo(d)) ? '' :
    html`<button ${onAction('click', 'setDataAccess', [`${d.id ?? ''}`, `${d.access === 'rw' ? 'ro' : 'rw'}`])}
             title="${d.access === 'rw' ? 'Take write access away' : 'Allow this agent to write here'} — applies on the next rebuild">
       ${d.access === 'rw' ? 'Make read-only' : 'Make writable'}</button>`;
  const line = (d) => html`<div class="pair" data-ds="${d.id || ''}"><span class="grow">${icon(d)} <code>${d.hostPath || d.repoUrl || d.mountName}</code>
        <span class="sub">${where(d)}</span><span class="sub ds-check" style="display:block"></span></span>
        ${toggle(d)}
        ${d.legacy ? '' : html`<button ${onAction('click', 'checkDataSource', [`${d.id ?? ''}`, { $: 'el' }])} title="${d.kind === 'git' ? 'Ask the git host from this machine: does the repo answer with this key?' : 'Is the folder there, and can the service read' + (d.access === 'rw' ? ' and write' : '') + ' it?'}">Test</button>`}
        ${d.kind === 'git' && d.pubKey ? html`<button ${onAction('click', 'showDeployKey', [`${d.id ?? ''}`])} title="Show the deploy key to add to the repo on GitHub">🔑 Deploy key</button>` : ''}
        <button class="danger" ${onAction('click', 'removeDataSource', [`${d.id ?? ''}`])}>×</button></div>`;
  // Folders and repos are different things with different rules; listing them
  // together made one section that answered neither question (2026-09-20).
  const folders = sheetSession.editData.filter(d => d.kind !== 'git');
  const repos = sheetSession.editData.filter(d => d.kind === 'git');
  const askedLine = (d, i) => html`<div class="pair" data-asked="${i}"><span class="grow">📁 <code>${d.path}</code>
        <span class="sub">asked for ${d.access === 'rw' ? 'read and write' : 'read-only'}${d.atHostPath ? ' · at its own path' : ''}</span></span>
        <button ${onAction('click', 'addAskedFolder', [i, 'ro', { $: 'el' }])} title="Give it this folder, read-only — applies on the next rebuild">Add read-only</button>
        ${d.access === 'rw' ? html`<button ${onAction('click', 'addAskedFolder', [i, 'rw', { $: 'el' }])} title="Give it this folder to change too — applies on the next rebuild">Add writable</button>` : ''}</div>`;
  const askedBlock = sheetSession.editAsked.length
    ? html`<div id="dataAsked" style="margin:8px 0"><div class="sub">Its copy asked for ${sheetSession.editAsked.length === 1 ? 'this folder' : 'these folders'} of this machine. An import gives it none: add each one it should have.</div>${sheetSession.editAsked.map(askedLine)}</div>`
    : '';
  $('dataList').innerHTML = folders.length ? html`${folders.map(line)}${askedBlock}`
    : html`<div class="sub">No folders — it sees only its own workspace.</div>${askedBlock}`;
  if ($('repoList')) $('repoList').innerHTML = repos.length ? html`${repos.map(line)}` : '<div class="sub">None yet.</div>';
}

function onRepoPublic() {
  // A public clone has no credential to push with: read-only is the only option.
  const pub = $('repoPublic').checked;
  if (pub) $('repoAccess').value = 'ro';
  $('repoAccess').disabled = pub;
  // The address it takes: a public one is cloned over https, a private one with its deploy key over ssh.
  $('repoUrl').placeholder = pub ? 'https://github.com/you/repo' : 'git@github.com:you/repo.git';
}

async function addGitSource() {
  const repoUrl = $('repoUrl').value.trim();
  if (!repoUrl) return;
  const isPublic = $('repoPublic').checked;
  const access = isPublic ? 'ro' : $('repoAccess').value;
  const f = sheetSave('repoAccess').hold('repoAddBtn').redraws('data');
  try {
    const updated = await f.request(`/v1/agents/${f.id}/data-sources`, { method: 'POST', body: { kind: 'git', access, repoUrl, public: isPublic } });
    f.draw(() => {
      sheetFill(['repoUrl'], () => { $('repoUrl').value = ''; }); f.saved(); // the box is empty again, and that is as filled; the access stays as chosen
      renderDataList(updated.dataSources, updated.foldersAsked);
      if (isPublic) sheetFill(['repoPublic', 'repoAccess'], () => { $('repoPublic').checked = false; onRepoPublic(); });
      // A private repo's deploy key, straight away: it must be added to the repo before a clone can work.
      else showDeployKeyForSource(updated.dataSources.filter(d => d.kind === 'git').slice(-1)[0]);
    });
    // Said the same whether its forms are on screen or not, with when it is cloned.
    f.say(isPublic
      ? (updated.state === 'RUNNING' ? 'Public repo added — no key needed. Its card shows a warning until it is downloaded.' : 'Public repo added — it is cloned on the next Rebuild.')
      : 'Repo added — add its deploy key (on its Data tab) to the repo, then Rebuild: it is cloned then.', 9000);
    await refresh(false);
  } catch (e) { f.fail(e); }
  finally { f.done(); }
}

function showDeployKey(id) { showDeployKeyForSource(sheetSession.editData.find(d => d.id === id)); }

function showDeployKeyForSource(src) {
  if (!src || !src.pubKey) return;
  const el = $('gitKeyOut');
  el.style.display = '';
  const write = src.access === 'rw';
  // Derive the "add deploy key" page from git@host:owner/repo.git — direct link
  // for GitHub; a plain instruction for other hosts.
  const m = /^git@([^:]+):(.+?)(?:\.git)?$/.exec(src.repoUrl || '');
  const link = m && m[1] === 'github.com'
    ? html`<a href="https://github.com/${m[2]}/settings/keys/new" target="_blank" rel="noopener" style="color:var(--accent);font-weight:600">Open ${m[2]} → Add deploy key ↗</a>`
    : `Add it at your git host: the repo → Settings → Deploy keys → Add`;
  const name = (src.repoUrl || src.mountName || '').replace(/^git@[^:]+:/, '').replace(/\.git$/, '');
  const head = html`<div style="margin-bottom:8px"><b>🔑 Deploy key for ${name}</b> <button type="button" class="hbtn" style="float:right" ${onAction('click', 'hideById', ["gitKeyOut"])} aria-label="Hide the deploy key">✕</button></div>`;
  const next = html`<div style="margin-bottom:8px">${link}${write ? html` <span class="sub">— then check “Allow write access”, paste the key below, press Test, and Rebuild.</span>` : html` <span class="sub">— paste the key below, press Test, then Rebuild.</span>`}</div>`;
  el.innerHTML = html`${head}${next}<div style="user-select:all;word-break:break-all">${src.pubKey}</div>`;
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/** The Test button on a folder or repo: one request, its answer under the row. */
async function checkDataSource(id, btn) {
  const row = $('dataList')?.querySelector(`[data-ds="${CSS.escape(id)}"]`) || $('repoList')?.querySelector(`[data-ds="${CSS.escape(id)}"]`);
  const out = row?.querySelector('.ds-check');
  // Whose folder or repo it is: the answer goes under its row only while the forms are still
  // that agent's (and the row with them); otherwise in a toast with its name, as the search test.
  const f = sheetSave();
  if (out) { out.style.color = ''; out.textContent = 'Checking…'; }
  let r, said, color;
  await withBusy(btn, async () => {
    try {
      r = await f.request(`/v1/agents/${f.id}/data-sources/${encodeURIComponent(id)}/check`, { method: 'POST', body: {} });
      said = `${r.ok ? '✅' : '⚠️'} ${r.message}`; color = r.ok ? '' : 'var(--warn)';
    } catch (e) { said = `⚠️ ${e.message}`; color = 'var(--bad)'; }
  });
  const drawn = f.draw(() => { if (!out?.isConnected) return false; out.textContent = said; out.style.color = color; return true; });
  if (!drawn || !f.shown()) f.say(said, 9000);
  // A key the host refused: show it again, right here, so the next step is in view.
  if (r && !r.ok && r.reason === 'key-not-added') f.draw(() => showDeployKey(id));
}

async function addDataSource() {
  const p = $('pathNew').value.trim();
  if (!p) return;
  const access = $('pathAccess').value;
  // Taken and held at the press, through its question (the page's own dialog, HB-1626): given back however it ends.
  const f = sheetSave('pathAccess').hold('pathAddBtn');
  try {
    if (access === 'rw' && !await f.confirm(`Give the agent WRITE access to ${p}?\n\nIt can change or delete files there, and anyone who can message it can trigger that. Only do this for data you're comfortable it editing.`)) return;
    f.redraws('data');
    const updated = await f.request(`/v1/agents/${f.id}/data-sources`, { method: 'POST', body: { kind: 'folder', access, path: p } });
    f.draw(() => {
      sheetFill(['pathNew'], () => { $('pathNew').value = ''; }); f.saved(); // the box is empty again, and that is as filled; the access stays as chosen
      renderDataList(updated.dataSources, updated.foldersAsked);
    });
    f.say('Folder added — Rebuild to apply it.', 9000);
    await refresh(false);
  } catch (e) { f.fail(e); }
  finally { f.done(); }
}

/**
 * Add a folder its imported copy asked for (HB-1999), as the box above adds one: the add route
 * and its checks (the machine's owner, a folder here that is safe to share), at its own path when
 * the copy had it there. Writable only when asked to, and asked again first.
 */
async function addAskedFolder(i, access, btn) {
  const d = sheetSession.editAsked?.[i];
  if (!d) return;
  const f = sheetSave();
  if (access === 'rw' && !await f.confirm(`Give the agent WRITE access to ${d.path}?\n\nIt can change or delete files there, and anyone who can message it can trigger that. Only do this for data you're comfortable it editing.`)) return;
  f.redraws('data');
  try {
    await withBusy(btn, async () => {
      const updated = await f.request(`/v1/agents/${f.id}/data-sources`, { method: 'POST', body: { kind: 'folder', access, path: d.path, ...(d.atHostPath ? { atHostPath: true } : {}) } });
      f.draw(() => renderDataList(updated.dataSources, updated.foldersAsked));
    }, { current: () => !!btn?.isConnected });
    f.say(`${d.path} added${access === 'rw' ? ', writable' : ', read-only'} — Rebuild to apply it.`, 9000);
    await refresh(false);
  } catch (e) { f.fail(e); }
  finally { f.done(); }
}

async function setDataAccess(id, access) {
  const session = sheetSession;
  const src = session.editData.find(d => d.id === id);
  if (!src) return;
  const f = sheetSave(); // at the press: its question is answered later (the page's own dialog, HB-1626)
  // Be straight about what each kind's flag actually controls.
  if (src.kind === 'git' && access === 'rw' &&
      !await f.confirm(`Mark "${src.mountName}" writable?\n\nThis tells the agent it may change and commit in that checkout. Whether a PUSH is accepted is set by the deploy key's permission on the repo host — grant the key write access there too.`)) return;
  if (src.kind === 'folder' && access === 'rw' &&
      !await f.confirm(`Let this agent WRITE to ${src.hostPath}?\n\nIt runs without permission prompts and is reachable by everyone in it, so one bad instruction could change or delete files here.`)) return;
  f.redraws('data');
  try {
    const updated = await f.request(`/v1/agents/${f.id}/data-sources/${id}`, { method: 'PATCH', body: { access } });
    f.draw(() => renderDataList(updated.dataSources, updated.foldersAsked));
    f.say(`${src.mountName} is now ${access === 'rw' ? 'writable' : 'read-only'} — Rebuild to apply it.`, 9000);
    await refresh(false);
  } catch (e) { f.fail(e); }
  finally { f.done(); }
}

async function removeDataSource(id) {
  const session = sheetSession;
  const src = session.editData.find(d => d.id === id);
  if (!src) return;
  // A repo goes from the agent completely (HB-0002): its clone too, so say what that loses.
  const repoNote = src.kind === 'git'
    ? ` Its copy in the agent (~/.openclaw/${src.mountName}) is deleted, with any changes not pushed${src.repoUrl && !/^https?:/.test(src.repoUrl) ? ', and so is its deploy key' : ''}.`
    : '';
  const f = sheetSave();
  // A second press within the same opening still waits for the displayed list to settle (HB-1485).
  if (src.legacy && f.busy('data')) { f.say('Wait for the last change to its folders to be saved, then press × again.', 9000); return; }
  if (!await f.confirm(`Remove ${src.kind === 'folder' ? 'the folder' : 'the repo'} “${src.mountName}” from this agent?${repoNote}`, { yes: 'Remove', danger: true })) return;
  f.redraws('data');
  try {
    let updated;
    if (src.legacy) {
      // The transaction removes only this path, even when the list shown is stale.
      updated = await f.request(`/v1/agents/${f.id}`, { method: 'PATCH', body: { removeSharedPath: src.hostPath } });
    } else {
      updated = await f.request(`/v1/agents/${f.id}/data-sources/${id}`, { method: 'DELETE' });
    }
    f.draw(() => renderDataList(updated.dataSources, updated.foldersAsked));
    // Hatchabot deletes its copies of a deploy key, but the repo's host still
    // trusts the key until it is deleted there too.
    const rk = updated.removedKey, rr = updated.removedRepo;
    const later = rr && !rr.scrubbed ? ' The agent could not be reached just now: its copy and key go at its next start (retried until done).' : '';
    f.say(rr
      ? `Removed, with its copy in the agent.${rk ? ' Also delete its deploy key on the repo’s host (the repo’s settings → Deploy keys).' : ''}${later}`
      : 'Removed — Rebuild to apply it', rk || later ? 15000 : undefined);
    await refresh(false);
  } catch (e) { f.fail(e); }
  finally { f.done(); }
}

function renderEnvList(vars) {
  const list = vars ?? [];
  $('envList').innerHTML = list.length ? html`${list.map(v => html`<div class="pair"><span class="grow">🔑 <code>${v.name}</code>
        <span class="sub">value hidden</span>${v.note ? html`<div class="sub" style="color:var(--warn)">⚠ ${v.note}</div>` : ''}</span>
        <button class="danger" ${onAction('click', 'removeEnvVar', [`${v.id ?? ''}`, `${v.name ?? ''}`])}>×</button></div>`)}` : '<div class="sub">None set.</div>';
}

async function addEnvVar() {
  const name = $('envName').value.trim();
  const value = $('envValue').value;
  if (!name || !value) { toast('Both a name and a value are needed.'); return; }
  $('editErr').textContent = '';
  const f = sheetSave().hold('envAddBtn').redraws('env'); // its list is drawn only in its own forms, as the Data tab's (HB-0584)
  try {
    const updated = await f.request(`/v1/agents/${f.id}/env`, { method: 'POST', body: { name, value } });
    // Emptied by the Add, as filled: a draft kept from before (and noted then) does not count as an edit.
    f.draw(() => {
      if ($('envName').value.trim() === name && $('envValue').value === value) {
        f.fill(['envName', 'envValue'], () => { $('envName').value = ''; $('envValue').value = ''; });
      }
      renderEnvList(updated.envVars);
    });
    const note = updated.envVars?.find(v => v.name === name)?.note; // a name the agent's commands do not get (HB-2202)
    f.say(`${name} added — Rebuild to apply it.${note ? ` ${note}` : ''}`, note ? 20000 : 9000);
    await refresh(false);
  } catch (e) { f.fail(e); }
  finally { f.done(); }
}

async function removeEnvVar(id, name) {
  const f = sheetSave(); // at the press: its question is answered later (the page's own dialog, HB-1626)
  if (!await f.confirm(`Remove ${name}? The agent loses this variable on its next rebuild.`, { yes: 'Remove', danger: true })) return;
  f.draw(() => { $('editErr').textContent = ''; });
  f.redraws('env'); // removed from the agent pressed for: its list only is drawn again
  try {
    const updated = await f.request(`/v1/agents/${f.id}/env/${encodeURIComponent(id)}`, { method: 'DELETE' });
    f.draw(() => renderEnvList(updated.envVars));
    f.say(`${name} removed — Rebuild to apply it.`, 9000);
    await refresh(false);
  } catch (e) { f.fail(e); }
  finally { f.done(); }
}

registerActions({
  act, addAskedFolder, addDataSource, addEnvVar, addGitSource, attachConnection, checkDataSource, deleteSnapshot,
  disconnectAccount, dismissConnEnding, editPeer, goSetupValues, loadConnections, loadLogs, loadSetupLog,
  onEditProfileChange, onRepoPublic, openEdit, openLogs, openNewerFile, openSetupLog, pickEditFile, pickPeer,
  rebuildEmptyHere, removeConnection, removeDataSource, removeEnvVar, removeOAuthClient, removePeer,
  revertSnapshot, saveEditFile, saveOAuthClient, savePeers, setDataAccess, showDeployKey, skipTelegram,
  startGoogleConnect, submitToken, switchModel, switchProfile, takeSnapshot, testAgentGmail,
});
