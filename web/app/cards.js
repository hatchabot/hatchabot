// web/app/cards.js: the cards your Hatchabot agent files (its proposals), the people knocking on your agents (renderV2Joins, approve, denyPair), and refresh() with its polling.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: agents, agentsLoaded, archivedAgents, liveAgents, loadProposals, knockAdmission, pairings, refresh, renderV2Joins,
   requestPairingRefresh */

// ---- the cards your Hatchabot agent files ----------------------------------
// It can only propose; each change arrives here with its full content and
// executes on Confirm, with the auth of whoever pressed it.

/** A confirmation card: summary + the FULL spec (expandable) + Confirm/Cancel.
 *  Built with createElement/textContent — file bodies never touch innerHTML. */
function mgmtProposalCard(p, into) {
  const log = into;
  const card = document.createElement('div');
  card.style.cssText = 'align-self:stretch;border:1px solid var(--warn);border-radius:10px;padding:10px 12px;font-size:14px';
  // Who prepared it and how much care it deserves — then Hatchabot's own
  // description of the change. The agent's reason comes last, marked as its words.
  if (p.source === 'agent' || p.source === 'guard' || (p.risk && p.risk !== 'routine')) {
    const meta = document.createElement('div');
    meta.className = 'prop-meta';
    const risk = { disruptive: ['Restarts or interrupts something', 'warn'], careful: ['Read carefully', 'bad'] }[p.risk];
    if (risk) { const b = document.createElement('span'); b.className = `v2pill ${risk[1]}`; b.textContent = risk[0]; meta.appendChild(b); }
    if (p.source === 'agent') { const w = document.createElement('span'); w.textContent = 'Prepared by your Hatchabot agent'; meta.appendChild(w); }
    if (p.source === 'guard') { const w = document.createElement('span'); w.textContent = "Prepared by Hatchabot's quality guard"; meta.appendChild(w); }
    card.appendChild(meta);
  }
  const head = document.createElement('div');
  head.style.cssText = 'white-space:pre-wrap;font-family:inherit';
  // A model change carries the scorecard's evidence and a downgrade's risks
  // (Right-size): the headline, then the evidence, then each risk, marked.
  head.textContent = p.check ? String(p.summary).split('\n')[0] : p.summary;
  card.appendChild(head);
  // Filed again after a restart (HB-1053): its words, evidence and warnings
  // are its first filing's, and it says when that was.
  if (p.firstFiledAtMs) {
    const was = document.createElement('div');
    was.className = 'sub prop-refiled';
    was.style.cssText = 'margin-top:4px';
    was.textContent = `Filed again after a restart: first filed ${new Date(p.firstFiledAtMs).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}, so what it says is as of then.`;
    card.appendChild(was);
  }
  if (p.check) {
    if (p.check.evidence) {
      const ev = document.createElement('div');
      ev.className = 'sub prop-evidence';
      ev.style.cssText = 'margin-top:4px;white-space:pre-wrap';
      ev.textContent = p.check.evidence;
      card.appendChild(ev);
    }
    if (Array.isArray(p.check.warnings) && p.check.warnings.length) {
      const box = document.createElement('div');
      box.className = 'prop-risks';
      box.style.cssText = 'margin-top:6px;padding:6px 10px;border-radius:8px;background:color-mix(in srgb, var(--warn) 12%, transparent)';
      for (const w of p.check.warnings) {
        const line = document.createElement('div');
        line.textContent = `⚠ ${w}`;
        box.appendChild(line);
      }
      card.appendChild(box);
    }
  }
  if (p.note) {
    const note = document.createElement('div');
    note.className = 'prop-note';
    note.textContent = `Its reason: “${p.note}”`;
    card.appendChild(note);
  }
  // Where to see (or double-check) the thing this card changes.
  const place = mgmtCardPlace(p);
  if (place) {
    const a = document.createElement('a');
    a.href = '#'; a.className = 'mgmt-open'; a.textContent = `${place.label} →`;
    a.addEventListener('click', (e) => { e.preventDefault(); place.go(); });
    card.appendChild(a);
  }
  const full = [['Persona', p.spec?.persona], ['SOUL.md', p.spec?.soul], ['AGENTS.md', p.spec?.agentsMd], ['Dockerfile lines', p.spec?.dockerfile]]
    .filter(([, t]) => typeof t === 'string' && t.length);
  for (const [label, text] of full) {
    const det = document.createElement('details');
    const sum = document.createElement('summary');
    sum.style.cssText = 'cursor:pointer;margin-top:8px';
    sum.textContent = `📄 ${label} — full content (${text.split('\n').length} lines)`;
    const pre = document.createElement('pre');
    pre.style.cssText = 'max-height:260px;overflow:auto;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px;font-size:12px;white-space:pre-wrap;word-break:break-word;margin:6px 0 0';
    pre.textContent = text;
    det.appendChild(sum); det.appendChild(pre); card.appendChild(det);
  }
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:10px';
  const said = document.createElement('div');
  said.style.cssText = 'margin-top:8px;white-space:pre-wrap';
  const act = async (verb) => {
    try {
      await withBusy([...row.children], async () => {
        const r = await api(`/v1/proposals/${encodeURIComponent(p.confirmId)}/${verb}`, { method: 'POST', body: {} });
        card.style.borderColor = verb === 'confirm' ? 'var(--ok)' : 'var(--line)';
        said.textContent = r.text; row.replaceWith(said);
        setTimeout(loadProposals, 2500); void refresh(false);
      }, { on: 'failed' });
      // Not known to be answered: why, over its buttons, which work again. While the server lists it as waiting this card is
      // not drawn anew, so without them it could be neither confirmed nor cancelled until a reload (HB-2154). One that was
      // answered after all (its reply lost on the way) goes with the next look, and the server takes one answer a card.
    } catch (e) { said.textContent = `⚠ ${e.message}`; row.before(said); }
  };
  const cancel = document.createElement('button');
  cancel.textContent = '✖ Cancel';
  cancel.addEventListener('click', () => act('cancel'));
  const ok = document.createElement('button');
  ok.className = 'primary';
  ok.textContent = '✅ Confirm';
  ok.addEventListener('click', () => act('confirm'));
  row.appendChild(cancel); row.appendChild(ok); card.appendChild(row);
  log.appendChild(card);
  log.scrollTop = log.scrollHeight;
}

/** The panel a proposal card is about, for its "Open …" link (v2). */
function mgmtCardPlace(p) {
  const t = p.tool || '';
  if (/^(build_base_candidate|delete_base_image)$/.test(t)) return { label: 'Open Images', go: () => openAiDlg('images') };
  if (/^(build_image|rebuild_image|remove_image)$/.test(t)) return { label: 'Open Images', go: () => openAiDlg('images') };
  if (!p.agentId) return null;
  const tab = /cron/.test(t) ? 'schedule'
    : /peers/.test(t) ? 'sharing'
    : /telegram|invite|member/.test(t) ? 'messaging'
    : /source|model|class/.test(t) ? 'ai'
    : /definition|snapshot|checkpoint/.test(t) ? 'personality'
    : /image|base_candidate|base_trial/.test(t) ? 'advanced'
    : 'overview';
  // The chat can load before the agent list does; the link still works.
  return { label: `Open ${v2Find(p.agentId)?.name ?? 'this agent'}`, go: () => openV2Agent(p.agentId, tab) };
}

/** Changes the assistant prepared, waiting for Confirm. Survives reloads and
 *  restarts; whatever prepared them (today the chat, later an agent). */
let v2PropSig = '';
async function loadProposals() {
  let r; try { r = await api('/v1/proposals'); } catch { return; }
  if (!Array.isArray(r?.pending)) r = { pending: [] }; // an older server mid-deploy
  // A change that failed when you confirmed it used to vanish with its card,
  // taking the reason with it (2026-09-19). Keep recent failures on screen.
  const failed = (Array.isArray(r.recent) ? r.recent : [])
    .filter(x => x.status === 'confirmed' && /^⚠/.test(String(x.outcome ?? '')))
    .filter(x => Date.now() - (x.resolvedAtMs ?? 0) < 60 * 60_000)
    .filter(x => !v2PropDismissed.has(x.confirmId))
    .slice(0, 3);
  // Cost and model cards (recommended: true) are Usage → Recommended items now, marked as the agent's (v2.158.0); the console still shows every card.
  const cards = r.pending.filter(p => !p.recommended);
  // A card filed again elsewhere (another tab, the phone) changes no id, but loses File it again: in the signature too.
  // So does a card that leaves Usage → Recommended (its agent archived, Not now): its id stays, and it was added to
  // Alerts only when something else changed, while its count said it was there (HB-1458).
  const sig = [...r.pending.map(p => `${p.confirmId}${p.recommended ? ':rec' : ''}`), ...failed.map(f => `f:${f.confirmId}${f.refiled ? ':refiled' : ''}`)].join(',');
  $('v2Proposals').hidden = !(cards.length || failed.length || renderV2Joins());
  $('v2PropCount').textContent = cards.length || '';
  // While you talk to your management agent, what it prepares shows right
  // above the conversation — in Hatchabot's frame, which the agent can't draw in.
  const inConsole = $('consoleDlg').open && v2Find(consoleAgentId)?.ops;
  const cp = $('consoleProps');
  cp.hidden = !(inConsole && r.pending.length);
  if (sig === v2PropSig && cp.__sig === (inConsole ? sig : '')) return; // don't rebuild under a finger
  v2PropSig = sig; cp.__sig = inConsole ? sig : '';
  const list = $('v2PropList');
  list.innerHTML = ''; cp.innerHTML = '';
  for (const p of r.pending) { if (!p.recommended) mgmtProposalCard(p, list); if (inConsole) mgmtProposalCard(p, cp); }
  for (const f of failed) { mgmtFailedCard(f, list); if (inConsole) mgmtFailedCard(f, cp); }
}

/** A change you confirmed that did not go through, with the reason and a way
 *  to put it out of sight. */
function mgmtFailedCard(f, into) {
  const card = document.createElement('div');
  card.style.cssText = 'align-self:stretch;border:1px solid var(--bad);border-radius:10px;padding:10px 12px;font-size:14px';
  const head = document.createElement('div');
  head.style.cssText = 'white-space:pre-wrap';
  head.textContent = String(f.outcome || `⚠ Failed — ${f.summary}`);
  card.appendChild(head);
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;margin-top:8px;justify-content:flex-end';
  // One a restart cut off (HB-1053): the same change as a new card, for you to
  // confirm once you have checked it did not happen. Nothing retries it by itself.
  if (f.interrupted && !f.refiled) {
    const again = document.createElement('button');
    again.textContent = 'File it again';
    again.title = 'A new card with the same change, waiting for your Confirm. Check first that it did not happen.';
    again.addEventListener('click', async () => {
      try {
        await withBusy(again, async () => {
          const r = await api(`/v1/proposals/${encodeURIComponent(f.confirmId)}/again`, { method: 'POST', body: {} });
          v2DismissProp(f.confirmId);
          // Where the new card is, by the cards list's rule: a cost or model card is a Usage → Recommended item.
          toast(`Filed again: its card is ${r?.where === 'recommended' ? 'under Usage → Recommended' : 'under Alerts'}. Confirm it there once you are sure it did not happen.`, 6000);
          v2PropSig = '';
          await loadProposals();
        }, { on: 'failed' });
      } catch (e) { toast(e.message, 9000); }
    });
    row.appendChild(again);
  }
  const hide = document.createElement('button');
  hide.textContent = 'Dismiss';
  hide.addEventListener('click', () => { card.remove(); v2DismissProp(f.confirmId); });
  row.appendChild(hide); card.appendChild(row);
  into.appendChild(card);
}
/** Dismissed failure cards, remembered across reloads — Dismiss used to last
 *  until the page was refreshed, and the card came straight back (2026-09-19).
 *  A failure is only shown for an hour, so a short list is plenty. */
const v2PropDismissed = (() => {
  try { return new Set(JSON.parse(localStorage.getItem('hb-prop-dismissed') || '[]')); } catch { return new Set(); }
})();
function v2DismissProp(id) {
  v2PropDismissed.add(id);
  try { localStorage.setItem('hb-prop-dismissed', JSON.stringify([...v2PropDismissed].slice(-50))); } catch { /* private window */ }
}
setInterval(() => { if ($('consoleDlg').open && v2Find(consoleAgentId)?.ops) void loadProposals(); }, 4000);

/** The same seat choice everywhere the owner can answer a knock. */
function knockAdmission(a, p, primary = true) {
  if (a.ops) return { prompt: '', buttons: '' };
  const choices = p.invitees || (p.invitee?.userId ? [p.invitee] : []);
  const named = choices.length > 0;
  const kind = p.kind || 'telegram';
  return {
    prompt: choices.length > 1 ? ' — is this one of the people you invited?' : named ? html` — is this <b class="pii">${choices[0].name || 'the person you invited'}</b>, whom you invited?` : '',
    buttons: html`${choices.map(inv => html`<button class="primary" ${onAction('click', 'approve', [`${a.id ?? ''}`, `${p.code ?? ''}`, false, `${kind}`, '', `${inv.userId}`, `${inv.generation ?? ''}`])} title="Let them in as the person you invited: one row in Members, and the invite is done">Yes, it's <span class="pii">${inv.name || 'them'}${inv.handle ? ' (@' + inv.handle + ')' : ''}</span></button>`)}
      <button class="${!named && primary ? 'primary' : ''}" ${onAction('click', 'approve', [`${a.id ?? ''}`, `${p.code ?? ''}`, false, `${kind}`])}${named ? html` title="Let them in as a new member; the invite keeps waiting for its person"` : ''}>${named ? 'Someone else' : 'Let them in'}</button>`,
  };
}

/**
 * People knocking on your agents, on the home screen beside the changes waiting
 * for you. Admitting someone used to be the retired Telegram bot's job; without
 * this the only sign was a badge on that agent's icon (2026-09-19).
 */
function renderV2Joins() {
  const box = $('v2JoinList');
  if (!box) return 0;
  const rows = [];
  for (const a of agents ?? []) {
    if (!v2Mine(a)) continue;
    for (const p of pairings[a.id] ?? []) {
      const kind = p.kind || 'telegram';
      const who = p.meta?.firstName || p.meta?.username || p.id;
      const self = kind !== 'telegram' || !myAccount.telegramUserId;
      const admission = knockAdmission(a, p);
      rows.push(html`<div class="v2join">
        <span class="grow">🔑 <b class="pii">${who}</b> wants to talk to <b>${a.name}</b>${kind === 'telegram' ? '' : ` on ${V2_CHAN_LABEL[kind] || kind}`}${admission.prompt}</span>
        <button ${onAction('click', 'denyPair', [`${a.id ?? ''}`, `${p.code ?? ''}`, `${who ?? ''}`, `${kind}`])} title="Turn this request away — they can ask again by messaging the bot">Not now</button>
        ${self ? html`<button ${onAction('click', 'approve', [`${a.id ?? ''}`, `${p.code ?? ''}`, true, `${kind}`, `${(p.meta?.firstName || p.meta?.username || p.id) ?? ''}`])} title="This is you: admit and link this account to your login">That's me</button>` : ''}
        ${admission.buttons}
      </div>`);
    }
  }
  box.innerHTML = html`${rows}`;
  // The panel belongs to proposals; joins can open it too.
  if (rows.length) $('v2Proposals').hidden = false;
  return rows.length;
}

async function approve(id, code, asSelf, kind = 'telegram', who = '', asMember = '', generation = '') {
  // "That's me" is the one tap that grants an identity rather than a seat: it
  // binds that chat account to YOUR account, so every agent you make from then
  // on admits it at birth. A mis-tap on a stranger's card would hand them the
  // run of the fleet, and the name on that card is theirs to choose — so this
  // one asks, and says the name back.
  if (asSelf && !await askConfirm(`Link ${who || 'this account'} to you?\n\nOnly do this if that is YOUR OWN ${V2_CHAN_LABEL[kind] || kind} account. It becomes your identity everywhere: every agent you create will admit it without asking.\n\nIf it is somebody else, press Cancel and use "Let them in" instead.`)) return;
  try {
    const res = await api(`/v1/agents/${id}/pairing/approve`, { method: 'POST', body: { code, kind, ...(asSelf ? { asSelf: true } : {}), ...(!asSelf && asMember ? { asMember, generation } : {}) } });
    pairingsDrop(id, code, kind);
    if (asSelf && kind !== 'telegram') {
      toast(`Linked — that ${V2_CHAN_LABEL[kind] || kind} account is you on this agent.`, 6000);
    } else if (asSelf) {
      toast('Linked — this Telegram is you now. Every agent you make admits you automatically.', 8000);
      loadMyAccount(); // the card + Settings reflect the link immediately
    } else {
      toast(res.member?.linkedInvitee ? 'They’re in — as the person you invited'
        : res.member?.alreadyMember
        ? `${res.member.displayName} is already a member — access restored`
        : `${res.member?.displayName ?? 'Guest'} is in — now a member`);
    }
    requestPairingRefresh();
    await refresh(false);
  } catch (e) { toast(e.message); }
}

async function denyPair(id, code, who, kind = 'telegram') {
  // "Not now", not a ban — say so, so nobody assumes this blocks them for good.
  if (!await askConfirm(`Turn away ${who}'s request to talk to this agent?\n\nThey are not blocked — they can ask again by messaging the bot.`)) return;
  try {
    const r = await api(`/v1/agents/${id}/pairing/deny`, { method: 'POST', body: { code, kind } });
    pairingsDrop(id, code, kind); // turned away, or no longer there: either way not to be answered again
    toast(r.denied ? `${who}'s request was turned away` : 'That request is no longer pending');
    requestPairingRefresh();
    await refresh(false);
  } catch (e) { toast(e.message); }
}

let agents = [], pairings = {};
/** False until the first agent list arrives — the screen must not guess before then. */
let agentsLoaded = false;

/** The fleet you're actually running, and the ones parked. */
function liveAgents() { return agents.filter(a => a.state !== 'ARCHIVED'); }
function archivedAgents() { return agents.filter(a => a.state === 'ARCHIVED'); }

// ---- polling ------------------------------------------------------------------
let mgmtTick = 0; // counts polls, so the heavier meta reads run every 4th

let pollTimer, pairTick = 0, pollPaused = false;
// Refreshes overlap (a poll, and one after a change): an older answer that
// lands last would put back what the newer one no longer has, a deleted agent
// among it (review, 2026-10-09). Only the newest answer is used; an older call
// waits for the newer one, so whoever awaited it still sees fresh agents.
let refreshLatest = Promise.resolve();
// The sources and machines, and the pairing knocks, are read on some passes
// only, and the agent-list check above did not cover them: an older pass's
// answer landing after a newer one's put back what it no longer had (#228).
// Each is read in turns of its own (latest); the newest read of it is the one kept, and an
// older pass's read is still kept when no newer pass read it at all.
/**
 * A knock let in or turned away here leaves the page at once: the read after it can fail, and a failed read keeps the
 * knocks the last one found, so the handled one stayed with its buttons (HB-1142). A read begun before it does not
 * put it back. `code` of `kind` on agent `id`; with no agent, every knock (the last person's, on a change of person).
 */
function pairingsDrop(id, code, kind) {
  latest('pairings');
  if (id === undefined) { pairings = {}; return; }
  const left = (pairings[id] ?? []).filter(p => !(p.code === code && (p.kind || 'telegram') === kind));
  if (left.length) pairings[id] = left; else delete pairings[id];
}
function requestPairingRefresh() { pairTick = 0; }
function refresh(withMeta, replacement = false) {
  const turn = latest('refresh');
  return (refreshLatest = refreshNow(withMeta, turn, replacement));
}
/** The cheap poll reads full account details only when the session has changed.
 * Return the session that actually passed the check, including a switch this poll discovered. */
async function fleetIdentity(metaPass, request, turn) {
  let who;
  if (!metaPass) {
    who = await api('/v1/account', { requestSession: request });
    if (!turn.ok() || !request.ok() || !who?.ownerId || $('loginDlg').open) return;
    // The same person: codes still waiting for them are theirs now, though the read made for those failed (HB-1971).
    if (who.ownerId === pagePerson && !pagePersonAway) { pageSecretsServe(who.ownerId); return request; }
  }
  const account = await loadMyAccount(turn.ok, true, request);
  if (account?.ownerId && account.ownerId === pagePerson && !pagePersonAway && (!who || account.ownerId === who.ownerId)) return pageRequest();
}
async function refreshNow(withMeta, turn, replacement = false) {
  runPageHooks('refreshStarted');
  try {
    let metaPass = withMeta || !profiles.length || !hosts.length;
    // Only PATCHes confirmed during this list read take precedence over its trigger snapshot.
    let request = pageRequest();
    turn.confirmedTriggers = new Map();
    let identity = replacement ? verifyListIdentity() : fleetIdentity(metaPass, request, turn);
    // A fresh page first learns whose lists to ask for. An established page
    // overlaps the identity and list reads on every ordinary poll.
    let batch = pagePerson && !pagePersonAway ? readBatch(metaPass) : null;
    const verified = await identity;
    if (!turn.ok()) { await refreshLatest; return; }
    if (!verified?.ok()) throw new Error('Could not read who is signed in; the list waits for the next poll.');
    runPageHooks('fleetReadStarting');
    if (!batch || !request.ok()) {
      request = verified;
      turn.confirmedTriggers.clear();
      identity = verifyListIdentity();
      metaPass = true;
      batch = readBatch(metaPass);
    }
    const [list, , checked] = await batch;
    if (!turn.ok()) { await refreshLatest; return; }
    if (!request.ok() || !checked?.ok()) throw new Error('The account changed; the list waits for the next poll.');
    function readBatch(meta) {
      const rows = Promise.all([api('/v1/agents', { requestSession: request }), meta && readFleetMeta(identity), identity]);
      // A switch starts the replacement immediately. The abandoned requests can
      // finish or fail on their own, including before the identity GET settles.
      rows.catch(() => {});
      return rows;
    }
    if (turn.confirmedTriggers.size) {
      for (const row of list) {
        if (turn.confirmedTriggers.has(row.id)) row.cronTriggers = turn.confirmedTriggers.get(row.id);
      }
    }
    agents = list;
    markArchiving(agents); // an archive this page started, before the server's list shows it
    agentsLoaded = true;
    runPageHooks('fleetReceived', metaPass ? hosts : undefined);
    $('offlineBanner').hidden = true;
    if (withMeta || mgmtTick++ % 4 === 0) runPageHooks('fleetMetaRefresh', withMeta);
    // Pairing checks hit docker exec — do them on a slower cadence. Every knock on this account's running agents
    // in one read (/v1/pending: the server's half-minute cache, six agents at a time), kept by agent as the per-agent
    // read gave them. The page read each agent's at once, beside the bounded read that was there (HB-1142).
    // The list is drawn first, and the knocks when their read lands: on a cold cache that read is as slow as the
    // slowest agent of each six, and the whole page waited for it (HB-1303). The refresh still ends with it.
    let knocks = null;
    if (pairTick++ % 3 === 0) {
      // Only agents in a chat app can be knocked on: with none running, there is nothing to read.
      const pairMine = latest('pairings');
      knocks = (agents.some(a => a.state === 'RUNNING' && v2ChannelKinds(a).length) ? api('/v1/pending').catch(() => null) : Promise.resolve([]))
        .then((all) => {
          if (!pairMine.ok() || !Array.isArray(all)) return false; // a failed read keeps the knocks the last one found
          const was = JSON.stringify(pairings);
          pairings = {};
          for (const p of all) {
            (pairings[p.agentId] ??= []).push({ kind: p.kind, code: p.code, id: p.channelUserId ?? p.telegramId, invitee: p.invitee, invitees: p.invitees,
              meta: { username: p.username, firstName: p.firstName, lastName: p.lastName } });
          }
          return JSON.stringify(pairings) !== was;
        })
        // Handled where it is made: a draw below that throws leaves it unawaited, and a rejection then went unhandled.
        .catch(() => false);
      // Members are read when an agent's sheet opens (renderEditMembers).
    }
    runPageHooks('fleetDrawing', false);
    // The knocks drawn as they land, when they changed: on the home screen, their agents' tiles and an open sheet.
    if (knocks && await knocks) runPageHooks('fleetDrawing', true);
  } catch (e) {
    if (!turn.ok()) { await refreshLatest; return; }
    console.error(e);
    // A failed refresh with a stale shell showing is silent and misleading (the
    // old cached page has no way to know it's old). Say it, name the usual cause.
    if (/fetch|network|Failed to fetch|Load failed/i.test(String(e.message || e))) $('offlineBanner').hidden = false;
    // The first list never arrived: say so where the spinner is, rather than
    // spin forever over a 500 or a proxy page (27th audit).
    if (!agentsLoaded) for (const el of document.querySelectorAll('.hb-loading')) el.textContent = `Couldn't load your agents: ${e.message || e}. Retrying…`;
  } finally { delete turn.confirmedTriggers; }
  const busy = agents.some(a => a.busy || a.archiving || v2OpGoing(a) || a.state === 'PROVISIONING' || a.state === 'REBUILDING' || a.state === 'DELETING');
  clearTimeout(pollTimer);
  // A tab nobody is looking at does not poll: it catches up the moment it is
  // shown again (below). Each poll costs the server about a second.
  pollPaused = document.hidden;
  // The click-through checks (scripts/ui-clickthrough.mjs) refresh by hand: a
  // timed poll landing mid-check made them flaky on a loaded machine.
  if (!pollPaused && !window.__noAutoPoll) pollTimer = setTimeout(() => refresh(false), busy ? 2500 : 8000);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && pollPaused) { pollPaused = false; void refresh(false); }
  // Another tab may have signed in as someone else meanwhile: read who it is now, not at the next meta refresh (HB-0491).
  if (!document.hidden && pagePerson && !$('loginDlg').open) void loadMyAccount().catch(() => {});
});

registerPageHooks('cards', {
  fleetMetaRefresh() { void loadProposals(); },
  accountLeaving(changingAccount) {
    if (changingAccount) agents = [];
    pairingsDrop();
    renderV2Joins();
    requestPairingRefresh();
  },
  accountChanged(needsFleet) {
    runPageHooks('fleetDrawing', false);
    if (needsFleet) return refresh(true, true);
  },
});

registerActions({
  approve, denyPair,
});
