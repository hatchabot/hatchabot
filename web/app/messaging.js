// web/app/messaging.js: Settings → Messaging: Telegram bots (the inventory and the bot pool), spare Discord bots and Slack apps.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: loadPool, loadPoolPane, POOL_UI */

// ---- Telegram bots: the inventory and the bot pool (Settings → Messaging, Telegram) -------
let botInvLast = null; // the last live census, for the BotFather comparison

/**
 * Reconcile BotFather's list against this server's. Telegram offers no way to
 * enumerate an account's bots, so the owner pastes /mybots and we diff it here
 * — a bot at BotFather that no token here matches is a stray occupying a slot.
 */
function matchBotFather() {
  const out = $('botMatchOut');
  if (!botInvLast) { out.innerHTML = '<div class="sub">Run the live check first, so there is something to compare against.</div>'; return; }
  // Anything that looks like a bot handle, however it was pasted.
  const listed = [...new Set((($('botMatchIn').value || '').match(/@?[A-Za-z0-9_]{4,32}[Bb][Oo][Tt]\b/g) ?? [])
    .map(x => x.replace(/^@/, '').toLowerCase()))];
  if (!listed.length) { out.innerHTML = '<div class="sub">No bot handles found in that text. They end in <code>bot</code> — paste the list from @BotFather.</div>'; return; }
  const here = new Map(botInvLast.map(b => [String(b.username).toLowerCase(), b]));
  const strays = listed.filter(u => !here.has(u));
  const missing = [...here.keys()].filter(u => !listed.includes(u) && u !== '(mgmt bot)');
  const matched = listed.filter(u => here.has(u));
  const dead = matched.filter(u => here.get(u).alive === false);
  const group = (title, colour, items, note) => items.length
    ? html`<div style="margin-top:10px"><b style="color:${colour}">${title} (${items.length})</b>
        <div class="sub">${note}</div>
        <div style="margin-top:4px">${items.map(u => html`<code class="pii" style="display:inline-block;margin:2px 6px 2px 0">@${u}</code>`)}</div></div>`
    : '';
  out.innerHTML = html`<div class="sub">${listed.length} handle${listed.length === 1 ? '' : 's'} pasted · ${here.size} known here · <b>${matched.length}</b> matched.</div>${
    group('Strays at BotFather', 'var(--warn)', strays,
      html`At BotFather, unknown to this server. Each one occupies a slot. Check it is not serving another Hatchabot server or another app, then <code>/deletebot</code> it.`)}${
    group('Known here but not in what you pasted', 'var(--info)', missing,
      'This server holds a token for these. Either the paste was partial, or they were minted by a different Telegram account — that account is where they can be deleted.')}${
    group('Matched but dead', 'var(--bad)', dead,
      'Both lists have them, but Telegram rejects the token here. Delete at BotFather to free the slot, and remove the row above.')}${
    !strays.length && !missing.length ? html`<div class="sub" style="margin-top:10px;color:var(--ok)">✓ The two lists agree — nothing is orphaned.</div>` : ''}`;
}

async function loadBotInventory() {
  $('botInvStatus').textContent = 'asking Telegram about each bot…';
  await withBusy($('botInvBtn'), async () => {
    try {
      const { bots } = await api('/v1/bot-inventory');
      botInvLast = bots;
      const WHERE = {
        'agent': b => html`serving <b>${b.agentName}</b>${b.agentState !== 'RUNNING' ? ` (${b.agentState})` : ''}`,
        'pool-leased': () => 'pool (leased)',
        'pool-free': () => 'pool — free stock',
        'orphan-token': () => '⚠ orphaned token — nothing references it',
      };
      // What ❌ actually means, and the one thing to do about it. A dead row used
      // to be a red cross with no explanation (2026-09-19).
      const DEAD = {
        'pool-free': 'Telegram rejects this token, so this spare can never be leased. Remove it here; if the bot still exists at @BotFather, /deletebot frees the slot.',
        'pool-leased': 'Telegram rejects this token, so the agent holding it cannot talk. Give that agent a different bot.',
        'agent': 'Telegram rejects this token — this agent cannot send or receive. Replace its bot in its ⚙ Settings → Messaging.',
        'orphan-token': 'A stored token nothing uses, and Telegram no longer accepts it. Harmless; it disappears when the record is cleaned up.',
      };
      // No token here at all (HB-1384): Telegram was never asked, so nothing is said of the bot, only how to put the token back.
      const MISSING = {
        'pool-free': 'This server no longer has this spare\'s token, so it can never be leased. Remove it here, then add it again with its token from @BotFather (/token) if you still want it.',
        'pool-leased': 'This server no longer has this bot\'s token, so it cannot be given to the agent holding it again (at a rebuild or a move). Give that agent a different bot.',
        'agent': 'This server no longer has this bot\'s token, so it cannot be given to the agent again (at a rebuild or a move). Detach… it on the agent\'s card, then add it again with its token from @BotFather (/token).',
        'orphan-token': 'A record of a token this server no longer has, which nothing uses. Harmless.',
      };
      $('botInvList').innerHTML = bots.length ? html`${bots.map(b => html`
      <div class="pair" style="gap:8px;align-items:baseline;flex-wrap:wrap">
        <span class="grow"><code class="pii">@${b.username}</code>
          <span class="sub">${b.displayName ? html`<span class="pii">“${b.displayName}”</span> · ` : ''}${WHERE[b.where] ? WHERE[b.where](b) : b.where}</span>
          ${b.alive === false ? html`<div class="sub" style="color:var(--warn);flex-basis:100%">${DEAD[b.where] ?? 'Telegram rejects this token.'}</div>` : ''}
          ${b.tokenMissing ? html`<div class="sub" style="color:var(--warn);flex-basis:100%">${MISSING[b.where] ?? 'This server no longer has this bot\'s token.'}</div>` : ''}
          ${b.tokenUnreadable ? html`<div class="sub" style="color:var(--warn);flex-basis:100%">This server could not read this bot's token, so Telegram was not asked. Look again in a moment; if this lasts, this install's secret key may have changed.</div>` : ''}</span>
        ${(b.alive === false || b.tokenMissing) && b.where === 'pool-free' ? html`<button class="hbtn" ${onAction('click', 'removePoolBotAndList', [`${b.username ?? ''}`])}>Remove</button>` : ''}
        ${b.tokenMissing || b.tokenUnreadable ? '' : html`<button class="hbtn" ${onAction('click', 'revealInvToken', [{ $: 'el' }, `${b.username ?? ''}`])} title="Show this bot's token — for moving it to another machine">🔑 Show</button>`}
        <span title="${b.alive === true ? 'token works' : b.alive === false ? 'token revoked/dead — the bot may still exist at BotFather' : b.tokenMissing ? 'no token here — Telegram was not asked' : b.tokenUnreadable ? 'its token could not be read — Telegram was not asked' : 'Telegram unreachable — unknown'}">
          ${b.alive === true ? '✅' : b.alive === false ? '❌' : b.tokenMissing || b.tokenUnreadable ? '⚠' : '❓'}</span>
        <code class="invtok" hidden style="flex-basis:100%;word-break:break-all;font-size:11.5px"></code>
      </div>`)}` : '<div class="sub">No bots known to this server.</div>';
      const n = (f) => bots.filter(f).length;
      // Text only: the counts that are not none.
      const tally = `${n(b => b.alive === false) ? ` · ❌ ${n(b => b.alive === false)} dead` : ''}`
        + `${n(b => b.tokenMissing) ? ` · ⚠ ${n(b => b.tokenMissing)} with no token here` : ''}`
        + `${n(b => b.tokenUnreadable) ? ` · ⚠ ${n(b => b.tokenUnreadable)} whose token could not be read` : ''}`
        + `${n(b => b.alive === undefined && !b.tokenMissing && !b.tokenUnreadable) ? ` · ❓ ${n(b => b.alive === undefined && !b.tokenMissing && !b.tokenUnreadable)} unknown` : ''}`;
      $('botInvStatus').innerHTML = html`<b>${bots.length}</b> bots — ✅ ${n(b => b.alive === true)} working${tally} <span class="sub">(${n(b => b.where === 'agent')} on agents · ${n(b => b.where.startsWith('pool'))} pool · ${n(b => b.where === 'orphan-token')} orphan${n(b => b.where === 'orphan-token') ? ` · ⚠ ${n(b => b.where === 'orphan-token')} orphaned` : ''})</span>`;
    } catch (e) { $('botInvStatus').textContent = e.message; }
  });
}

async function loadPool() {
  const el = $('poolList');
  try {
    // Donating a bot to the house is the machine owner's call; parking your own
    // is not. Show only what this account can actually do.
    const sharedRow = $('poolSharedRow');
    if (sharedRow) sharedRow.style.display = myAccount.hostOwner ? '' : 'none';
    if ($('poolOwnOnly')) $('poolOwnOnly').checked = !!myAccount.prefs?.ownBotsOnly;
    const p = await api('/v1/pool');
    const bots = p.bots ?? [];
    // The at-a-glance answer to "can I make an agent instantly?"
    const ready = p.availableBots ?? bots.filter(b => !b.leasedTo).length;
    const inUse = bots.filter(b => b.leasedTo && !b.agentDeleted).length;
    $('poolStatus').innerHTML = html`<span class="pool-dot"${ready > 0 ? '' : html` style="color:var(--off)"`}>●</span>
      <b>${ready}</b> instant bot${ready === 1 ? '' : 's'} ready${inUse ? html` <span class="sub">· ${inUse} in use by agents</span>` : ''}
      ${ready ? '' : html`<span class="sub">· a new agent will ask for a BotFather token, or can go without Telegram</span>`}`;
    // Four answers to four different questions — "can I make an agent right
    // now?", "what is this bot doing?", "what has the house lent me?" — rather
    // than one flat list you have to read every line of. Empty groups are not
    // drawn at all.
    const GROUPS = [
      ['Free — yours', b => b.mine && !b.leasedTo, 'Ready for your next agent.'],
      ['In use — yours', b => b.mine && b.leasedTo && !b.agentDeleted, ''],
      ['Free — shared with you', b => !b.mine && !b.leasedTo, myAccount.prefs?.ownBotsOnly ? 'Parked by someone else on this server. Not for your agents: you chose your own bots only.' : 'Parked by someone else on this server; your next agent can take one.'],
      ['In use — someone else’s', b => !b.mine && b.leasedTo && !b.agentDeleted, ''],
      ['Left by a deleted agent', b => b.agentDeleted, 'No agent uses these and none is given them, since a copy of the deleted agent may still answer there. Delete one here to have its place back; to use it again, park it again with its token from @BotFather.'],
    ];
    const row = (b) => html`<div class="pair" style="align-items:center;padding:6px 0;border-top:1px solid var(--line)">
        <span class="grow">🤖 <b class="pii">@${b.username}</b>${b.shared ? html` <span class="chip">shared</span>` : ''}
          ${b.leasedTo ? html`<span class="sub">· ${b.leasedToName || 'an agent'}${b.agentDeleted ? ', deleted' : ''}</span>` : ''}</span>
        ${b.leasedTo && !b.agentDeleted
          ? html`<span class="sub" title="Its agent would lose the bot it answers on. Delete or archive the agent instead — that parks the bot back here.">in use</span>`
          : html`<span style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end">${b.agentDeleted ? '' : html`<button ${onAction('click', 'recheckPoolBot', [`${b.username ?? ''}`, { $: 'el' }])} title="Ask Telegram again: does the token still work, and what is the bot called">↻ Re-check</button>`}
             ${b.mine || myAccount.hostOwner ? html`<button class="hbtn danger" ${onAction('click', 'removePoolBot', [`${b.username ?? ''}`])} title="Discard the stored token. The bot itself still exists at @BotFather.">🗑 Delete</button>` : ''}</span>`}
      </div>`;
    el.innerHTML = bots.length
      ? html`${GROUPS.map(([label, pick, hint]) => {
          const mine = bots.filter(pick);
          if (!mine.length) return '';
          return html`<div style="margin:10px 0 0"><b style="font-size:13px">${label}</b> <span class="sub">· ${mine.length}</span>
            ${hint ? html`<div class="sub" style="margin:2px 0 0">${hint}</div>` : ''}</div>${mine.map(row)}`;
        })}`
      : '<div class="sub">Empty — add a spare bot above, or park one when deleting an agent.</div>';
  } catch (e) { el.innerHTML = html`<div class="sub">${e.message}</div>`; }
}

/** Settings → Messaging → Telegram: my agents take only my own bots. Saved at once; the ready count follows. */
async function setPoolOwnOnly(on) {
  try {
    const r = await api('/v1/account/prefs', { method: 'PATCH', body: { ownBotsOnly: !!on } });
    myAccount.prefs = r.prefs;
    toast(on ? 'Your agents take only bots you parked yourself.' : 'Your agents may take a shared house bot again.', 6000);
    void loadPool();
  } catch (e) { toast(e.message, 8000); if ($('poolOwnOnly')) $('poolOwnOnly').checked = !!myAccount.prefs?.ownBotsOnly; }
}

async function recheckPoolBot(username, btn) {
  await withBusy(btn, async () => {
    try {
      const r = await api(`/v1/pool/${encodeURIComponent(username)}/recheck`, { method: 'POST', body: {} });
      toast(r.alive ? `@${username} answers${r.botName ? ` as “${r.botName}”` : ''}.${r.warnings?.length ? ` ⚠ ${r.warnings.join(' ')}` : ''}` : `⚠ ${r.warnings?.[0] || `@${username} does not answer.`}`, 9000);
    } catch (e) { toast(e.message, 8000); }
  });
}

/**
 * Reveal one bot's token from the inventory — the only place that can show a
 * spare's, an orphaned token's, or one whose agent is archived. One bot at a
 * time, on purpose; the second press copies it.
 */
async function revealInvToken(btn, username) {
  const out = btn.parentElement.querySelector('.invtok');
  const request = openingRequest($('aiDlg'), out);
  if (out && !out.hidden && out.textContent) {
    const copied = await request.copy(out.textContent);
    if (request.ok()) toast(copied ? 'Token copied' : 'Select it and copy');
    return;
  }
  await request.busy(btn, async () => {
    try {
      const r = await api(`/v1/bots/${encodeURIComponent(username)}/token`, { requestSession: request, identifyOwner: true });
      if (!request.ok() || !out.isConnected) return;
      request.secret(out, () => {
        out.textContent = '';
        out.hidden = true;
        btn.textContent = 'Show';
      });
      out.textContent = r.token;
      out.hidden = false;
      btn.textContent = 'Copy';
    } catch (e) { if (request.ok()) toast(e.message, 8000); }
  });
}

async function addPoolBot() {
  const token = $('poolToken').value.trim();
  $('poolErr').textContent = '';
  if (!token) { $('poolErr').textContent = 'Paste a bot token first.'; return; }
  await withBusy($('poolAddBtn'), async () => {
    try {
      const r = await api('/v1/pool', { method: 'POST', body: { token, shared: $('poolShared').checked } });
      $('poolToken').value = ''; $('poolShared').checked = false;
      toast(`@${r.username} added — ${r.availableBots} instant bot${r.availableBots === 1 ? '' : 's'} ready.`);
      await loadPool();
      refresh(true); // header "N instant bots ready"
    } catch (e) { $('poolErr').textContent = e.message; }
  });
}

async function removePoolBot(username) {
  if (!await askConfirm(`Delete @${username} from the pool?\n\nHatchabot discards its stored token and forgets the bot. The bot itself still exists — remove it for good at @BotFather → /mybots → /deletebot, which also frees one of your ~20 bot slots.`, { yes: 'Delete', danger: true })) return;
  try {
    await api(`/v1/pool/${encodeURIComponent(username)}`, { method: 'DELETE' });
    await loadPool();
    refresh(true);
  } catch (e) { toast(e.message, 10000); }
}

// ---- spare Discord bots and Slack apps (Settings → Messaging) ------------------
const POOL_UI = {
  discord: { path: '/v1/discord-bots', pfx: 'dpool', label: 'Discord', room: 'server', rooms: 'servers', mark: 'discord', bg: '#5865f2' },
  slack: { path: '/v1/slack-apps', pfx: 'spool', label: 'Slack', room: 'channel', rooms: 'channels', mark: 'slack', bg: '#4a154b' },
};
async function loadPoolPane(kind) {
  const U = POOL_UI[kind]; if (!U) return;
  const el = $(`${U.pfx}List`); if (!el) return;
  const sharedRow = $(`${U.pfx}SharedRow`); if (sharedRow) sharedRow.style.display = myAccount.hostOwner ? '' : 'none';
  try {
    const r = await api(U.path);
    const pool = r.bots ?? [];
    const inUse = r.inUse ?? [];
    const spare = pool.filter(b => !b.archivedFor);
    const ready = Number(r.availableBots ?? spare.filter(b => b.mine || b.shared).length);
    const st = $(`${U.pfx}Status`);
    if (st) st.innerHTML = html`<span class="pool-dot"${ready > 0 ? '' : html` style="color:var(--off)"`}>●</span>
      <b>${ready}</b> spare ${kind === 'slack' ? 'app' : 'bot'}${ready === 1 ? '' : 's'} ready${inUse.length ? html` <span class="sub">· ${inUse.length} in use by agents</span>` : ''}
      ${ready ? '' : html`<span class="sub">· an agent’s Set up… will ask for ${kind === 'slack' ? 'the app’s tokens' : 'a bot token'}</span>`}`;
    // The same four questions Settings → Messaging → Telegram answers, in the same order.
    const rows = [
      ...spare.map(b => ({ ...b, free: true })),
      ...pool.filter(b => b.archivedFor).map(b => ({ ...b, free: true, kept: true })),
      ...inUse.map(b => ({ ...b, free: false })),
    ];
    const GROUPS = [
      ['Free — yours', b => b.free && b.mine && !b.kept, 'Ready for your next agent.'],
      ['Kept for an archived agent', b => b.free && b.kept && !b.restoreOnly, 'Its agent takes it back on restore; another agent may take it first.'],
      // A copy of its agent may answer on it (HB-1766): the server takes it for nothing else.
      ['Kept for an archived agent’s restore alone', b => b.free && b.kept && b.restoreOnly, 'It may still answer for that agent elsewhere (a downloaded copy, or its other Docker), so no other agent takes it: only its restore.'],
      ['In use — yours', b => !b.free && b.mine, ''],
      ['Free — shared with you', b => b.free && !b.mine && !b.kept, 'Parked by someone else on this server; your next agent can take one.'],
      ['In use — someone else’s', b => !b.free && !b.mine, ''],
    ];
    // V2_MARK_SVG: the page's own pictures (web/app/home.js), nothing from the server.
    const mark = html`<span class="v2chan-mark v2mk-${U.mark}" style="background:${U.bg};width:18px;height:18px;vertical-align:-4px">${raw(V2_MARK_SVG[U.mark])}</span>`;
    const row = (b) => html`<div class="pair" style="align-items:flex-start;padding:6px 0;border-top:1px solid var(--line)">
        <span class="grow">${mark} <b class="pii">${b.botName || b.applicationId}</b>${b.shared ? html` <span class="chip">shared</span>` : ''}${b.team ? html` <span class="sub">in ${b.team}</span>` : ''}
          ${!b.free ? html`<span class="sub">· ${b.agentName || 'an agent'}</span>` : ''}
          <div class="sub">${b.servers?.length ? `In ${b.servers.map(g => g.name || g.id).join(', ')}` : `Not in any ${U.room} yet`}${b.checkedAt ? ` · checked ${ago(b.checkedAt)}` : ''}</div>
          ${b.warnings?.length ? html`<ul class="v2chan-warn">${b.warnings.map(w => html`<li>${w}</li>`)}</ul>` : ''}</span>
        <span style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end">
          ${b.free
            ? html`${httpsUrl(b.addToServerUrl) ? html`<a class="btn" href="${b.addToServerUrl}" target="_blank" rel="noopener">Add to a server</a>` : ''}
               <button ${onAction('click', 'recheckPoolApp', [`${kind}`, `${b.applicationId ?? ''}`, { $: 'el' }])} title="Ask ${U.label} again: ${U.rooms}, and whether anything still needs fixing">↻ Re-check</button>
               ${b.mine || myAccount.hostOwner ? html`<button class="hbtn danger" ${onAction('click', 'removePoolApp', [`${kind}`, `${b.applicationId ?? ''}`, `${(b.botName || b.applicationId) ?? ''}`])} title="Discard the stored token${kind === 'slack' ? 's' : ''}. The ${kind === 'slack' ? 'app' : 'bot'} itself still exists at ${U.label}.">🗑 Delete</button>` : ''}`
            : html`<span class="sub" title="Its agent would lose the ${kind === 'slack' ? 'app' : 'bot'} it answers on. Remove ${U.label} from the agent (or delete or archive it) — that parks it back here.">in use</span>`}
        </span></div>`;
    el.innerHTML = rows.length
      ? html`${GROUPS.map(([label, pick, hint]) => {
          const mine = rows.filter(pick);
          if (!mine.length) return '';
          return html`<div style="margin:10px 0 0"><b style="font-size:13px">${label}</b> <span class="sub">· ${mine.length}</span>
            ${hint ? html`<div class="sub" style="margin:2px 0 0">${hint}</div>` : ''}</div>${mine.map(row)}`;
        })}`
      : html`<div class="sub">Empty — add a spare above, or park one when removing ${U.label} from an agent.</div>`;
  } catch (e) { el.innerHTML = html`<div class="sub">${e.message}</div>`; }
}
async function addChannelPoolBot(kind) {
  const U = POOL_UI[kind];
  const body = kind === 'slack'
    ? { botToken: $('spoolBot').value.trim(), appToken: $('spoolApp').value.trim(), shared: $('spoolShared').checked }
    : { token: $('dpoolToken').value.trim(), shared: $('dpoolShared').checked };
  $(`${U.pfx}Err`).textContent = '';
  if (kind === 'slack' ? !(body.botToken && body.appToken) : !body.token) { $(`${U.pfx}Err`).textContent = kind === 'slack' ? 'Paste both tokens first.' : 'Paste the bot token first.'; return; }
  await withBusy($(`${U.pfx}AddBtn`), async () => {
    try {
      const r = await api(U.path, { method: 'POST', body });
      if (kind === 'slack') { $('spoolBot').value = ''; $('spoolApp').value = ''; $('spoolShared').checked = false; }
      else { $('dpoolToken').value = ''; $('dpoolShared').checked = false; }
      toast(`${r.bot.botName || 'It'} is parked${r.bot.warnings?.length ? ` — ${r.bot.warnings.length} thing${r.bot.warnings.length === 1 ? '' : 's'} to fix` : ''}.`);
      await loadPoolPane(kind);
    } catch (e) { $(`${U.pfx}Err`).textContent = e.message; }
  });
}
async function recheckPoolApp(kind, id, btn) {
  try { await withBusy(btn, async () => { await api(`${POOL_UI[kind].path}/${encodeURIComponent(id)}/recheck`, { method: 'POST', body: {} }); await loadPoolPane(kind); }, { on: 'failed' }); }
  catch (e) { toast(e.message, 8000); }
}
async function removePoolApp(kind, id, name) {
  const U = POOL_UI[kind];
  if (!await askConfirm(`Delete ${name} from the pool?\n\nHatchabot discards its stored token${kind === 'slack' ? 's' : ''}. The ${kind === 'slack' ? 'app' : 'bot'} itself still exists — remove it for good at ${U.label}.`, { yes: 'Delete', danger: true })) return;
  try { await api(`${U.path}/${encodeURIComponent(id)}`, { method: 'DELETE' }); await loadPoolPane(kind); }
  catch (e) { toast(e.message, 10000); }
}

function removePoolBotAndList(username) { return removePoolBot(username).then(loadBotInventory); }

registerActions({
  addChannelPoolBot, addPoolBot, loadBotInventory, matchBotFather, recheckPoolApp, recheckPoolBot,
  removePoolApp, removePoolBot, removePoolBotAndList, revealInvToken, setPoolOwnOnly,
});
