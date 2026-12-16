// web/app/keys.js: Settings → AI: the fleet's media and web search keys, and testing its search.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: loadMediaKey, loadSearchKey */

// ---- the fleet's media and web search keys (Settings → AI sources) ----------------------
async function loadMediaKey() {
  if (myAccount.hostOwner === false) return; // hidden from them: paintMachineOwnerOnly
  try {
    const r = await api('/v1/media-key');
    const el = $('mediaKeyStatus');
    if (r.set) {
      el.style.color = 'var(--dim)';
      el.innerHTML = html`<b>Shared Gemini key saved</b> — not tested. Existing agents pick up changes on their next Rebuild; a Gemini AI source's own key takes precedence. <button class="hbtn" ${onAction('click', 'revealFleetKey', ['media', { $: 'el' }])}>Show</button> <code id="fleetkey-media" style="display:none;user-select:all;word-break:break-all"></code> <span class="sub">Paste a new one to replace it.</span>`;
      $('mediaKey').placeholder = 'Replace key…';
    } else {
      el.style.color = 'var(--dim)';
      el.innerHTML = 'No shared Gemini key saved. An agent may use its Gemini AI source\'s own key, or still hold a previous shared key until its next Rebuild.';
      $('mediaKey').placeholder = 'Gemini API key';
    }
    $('mediaKeyDelBtn').style.display = r.set ? '' : 'none';
    if (r.set) $('mediaKeyDrawer')?.setAttribute('open', ''); // don't hide a saved key
  } catch {
    $('mediaKeyStatus').style.color = 'var(--warn)';
    $('mediaKeyStatus').textContent = 'Could not check whether a shared Gemini key is saved. Reopen Settings to try again.';
  }
}
/** Show a fleet key, then copy it — the same two presses as a bot token. Machine owner only; each reveal is logged. */
async function revealFleetKey(kind, btn) {
  const out = $('fleetkey-' + kind);
  const request = openingRequest($('aiDlg'), out);
  if (out.style.display !== 'none' && out.textContent) {
    const copied = await request.copy(out.textContent);
    if (request.ok()) toast(copied ? 'Copied.' : 'Select it and copy by hand.');
    return;
  }
  await request.busy(btn, async () => {
    try {
      const r = await api(kind === 'media' ? '/v1/media-key/reveal' : '/v1/search-key/reveal', { requestSession: request, identifyOwner: true });
      if (!request.ok() || !out.isConnected) return;
      request.secret(out, () => {
        out.textContent = '';
        out.style.display = 'none';
        btn.textContent = 'Show';
      });
      out.textContent = r.key; out.style.display = '';
      btn.textContent = 'Copy';
    } catch (e) { if (request.ok()) toast(e.message, 10000); }
  });
}
async function saveMediaKey() {
  const key = $('mediaKey').value.trim();
  if (!key) return toast('Paste a Gemini API key first.');
  try {
    await api('/v1/media-key', { method: 'PUT', body: { key } });
    $('mediaKey').value = '';
    toast('Shared Gemini key saved, not tested. Rebuild existing agents to pick it up; a Gemini AI source\'s own key takes precedence. Browser Talk is configured separately.', 14000);
    loadMediaKey();
  } catch (e) { toast(e.message, 10000); }
}
async function removeMediaKey() {
  if (!await askConfirm('Remove the shared Gemini key? Agents holding it keep it until their next Rebuild. A Gemini AI source\'s own key is unchanged. Browser Talk is configured separately.', { yes: 'Remove', danger: true })) return;
  try { await api('/v1/media-key', { method: 'DELETE' }); loadMediaKey(); }
  catch (e) { toast(e.message, 10000); }
}

async function loadSearchKey() {
  if (myAccount.hostOwner === false) return; // hidden from them: paintMachineOwnerOnly
  try {
    const r = await api('/v1/search-key');
    const el = $('searchKeyStatus');
    if (r.set) {
      el.style.color = 'var(--ok)';
      el.innerHTML = html`✓ <b>Fleet search key set</b> — agents holding it use Brave; others get it at their next Rebuild. <button class="hbtn" ${onAction('click', 'revealFleetKey', ['search', { $: 'el' }])}>Show</button> <code id="fleetkey-search" style="display:none;user-select:all;word-break:break-all"></code> <span class="sub">Paste a new one to replace.</span>`;
      $('searchKey').placeholder = 'Replace key…';
    } else {
      el.style.color = 'var(--dim)';
      el.innerHTML = 'No key — agents use DuckDuckGo, which needs none.';
      $('searchKey').placeholder = 'Brave Search API key';
    }
    $('searchKeyDelBtn').style.display = r.set ? '' : 'none';
    if (r.set) $('searchKeyDrawer')?.setAttribute('open', ''); // don't hide a live key
    loadSearchHealth();
    loadSearchUsage();
  } catch { /* not the host owner — leave inert */ }
}
let searchHealthTimer;
const SEARCH_NAMES = { brave: 'Brave', duckduckgo: 'DuckDuckGo' };
function renderSearchHealth(s) {
  const row = (p) => p ? html`<div>${p.status === 'ok' ? '✓' : '⚠'} ${p.detail}</div>` : '';
  const when = (t) => t ? new Date(t).toLocaleString() : '';
  // DuckDuckGo turning this machine away (HB-0455): there is no free search here, so say what that means for the fleet.
  const away = s.duckduckgo?.status === 'turned-away';
  const awayLine = !away ? ''
    : s.active === 'duckduckgo'
      ? html`<div id="searchTurnedAway" style="font-size:14px;color:var(--warn);margin-top:4px">⚠ <b>Agents have no working web search.</b> This machine gets no free search from DuckDuckGo, so a Brave key is needed${s.brave?.status === 'ok' ? ': yours works, so choose "Brave, and DuckDuckGo when it runs out" below.' : ', with quota left. Paste one above.'}</div>`
      : s.brave?.status === 'low'
        ? html`<div id="searchTurnedAway" style="font-size:14px;color:var(--warn);margin-top:4px">⚠ <b>The Brave key is nearly out</b>, and this machine gets no free search from DuckDuckGo: agents stay on Brave until it runs out, and then have no search. Replace the key above, or wait for its quota to return.</div>`
        : html`<div id="searchTurnedAway" style="margin-top:4px">⚠ This machine gets no free search from DuckDuckGo, so agents stay on Brave even when it runs low, and have no search once its key runs out.</div>`;
  $('searchHealth').innerHTML = html`<div style="font-size:14px">In use: <b>${SEARCH_NAMES[s.active] || s.active}</b>${s.why ? ` — ${s.why}` : ''}</div>${awayLine}
    <div class="sub">${row(s.brave)}${row(s.duckduckgo)}
    ${s.checkedAt ? html`<div>Checked ${when(s.checkedAt)}${s.brave?.resetsAt && s.active !== 'brave' ? `; Brave's quota returns about ${when(s.brave.resetsAt)}` : ''}.</div>` : html`<div>Not checked yet.</div>`}
    ${s.moving ? html`<div>Agents are moving now.</div>` : ''}
    ${s.applied?.rebuild ? html`<div>⚠ ${s.applied.rebuild} on DuckDuckGo until their next Rebuild, which gives them this key.</div>` : ''}
    ${s.applied?.failed?.length ? html`<div>⚠ Not moved yet, tried again soon: ${s.applied.failed.join(', ')}.</div>` : ''}</div>`;
  $('searchMode').value = s.mode || 'auto';
  // Agents move after the check answers: look again until they are done, while this is on screen.
  clearTimeout(searchHealthTimer);
  if (s.moving && !window.__noAutoPoll) searchHealthTimer = setTimeout(() => { if ($('searchHealth').offsetParent) loadSearchHealth(); }, 5000);
}
async function loadSearchHealth() {
  try { renderSearchHealth(await api('/v1/web-search')); } catch { /* not the host owner */ }
}
async function testFleetSearch() {
  await withBusy($('searchTestBtn'), async () => {
    try { renderSearchHealth(await api('/v1/web-search/check', { method: 'POST' })); loadSearchUsage(); }
    catch (e) { toast(e.message, 10000); }
  });
}
/** The month's Brave searches: what is left, a bar per day, who searches most, and the cost (HB-0532). */
async function loadSearchUsage() {
  if (!$('searchUsage')) return;
  try { renderSearchUsage(await api('/v1/web-search/usage')); } catch { /* not the host owner */ }
}
function renderSearchUsage(u) {
  $('searchUsage').innerHTML = html`${searchUsageHTML(u)}`;
  const a = u?.allowance;
  $('searchUsageSum').textContent = !u?.keySet || !u.period ? ''
    : a?.kind === 'credit' ? ` · ${a.used.toLocaleString()} of ${a.free.toLocaleString()} free searches used this month`
    : a?.kind === 'quota' ? ` · ${a.remaining.toLocaleString()} of ${a.limit.toLocaleString()} searches left`
    : u.brave ? ` · ${u.brave.toLocaleString()} Brave searches this month` : '';
}
function searchUsageHTML(u) {
  if (!u?.period || !Array.isArray(u.byDay) || !Array.isArray(u.byAgent)) return '';
  const n = (x) => Number(x || 0).toLocaleString();
  const day = (d) => new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const lastDay = new Date(Date.parse(u.period.end) - 1).toISOString().slice(0, 10);
  const total = u.brave + u.other;
  if (!u.keySet && !total) return '';
  const a = u.allowance, p = u.price;
  const head = html`<div class="sv-head"><b>Brave searches this month</b><span class="sub">${day(u.period.start)} – ${day(lastDay)}</span></div>`;
  // What is left: Brave's own count on a capped plan, else the month's free credit against the counted searches.
  let left = '';
  if (a) {
    const cap = a.kind === 'quota' ? a.limit : a.free;
    const used = a.used;
    const pct = (x) => Math.max(0, Math.min(100, cap ? (x / cap) * 100 : 0));
    const over = a.kind === 'credit' && a.used > a.free;
    const words = a.kind === 'quota'
      ? html`<b>${n(a.remaining)}</b> of ${n(a.limit)} searches left <span class="sub">— Brave's count${a.checkedAt ? ` at the last check, ${new Date(a.checkedAt).toLocaleString()}` : ''}${a.resetsAt ? `; it resets ${day(a.resetsAt)}` : ''}</span>`
      : over ? html`⚠ <b>Over the free credit</b> by ${n(a.used - a.free)} searches <span class="sub">— ${n(a.free)} free a month</span>`
      : html`<b>${n(a.left)}</b> of ${n(a.free)} free searches left <span class="sub">— ${v2Money(p.monthlyCredit)} of credit a month</span>`;
    const proj = u.projected > used ? html`<div class="sv-proj" style="left:${pct(u.projected).toFixed(1)}%" title="At this pace: about ${n(u.projected)} by ${day(lastDay)}"></div>` : '';
    left = html`<div class="sv-big">${words}</div>
      <div class="sv-meter" role="img" aria-label="${n(used)} of ${n(cap)} used"><div class="sv-used" style="width:${pct(used).toFixed(1)}%"></div>${proj}</div>`;
  }
  const pace = u.brave ? html`<div class="sub">At this pace: about ${n(u.projected)} Brave searches by ${day(lastDay)}${u.runsOut ? html` — ⚠ the ${a?.kind === 'quota' ? 'quota' : 'free credit'} runs out about <b>${day(u.runsOut)}</b>` : ''}.</div>` : '';
  const cost = u.keySet || u.brave ? html`<div style="font-size:14px;margin-top:6px">Estimated cost: <b>${v2Money(u.cost.net)}</b> so far${u.cost.gross > u.cost.net ? html` <span class="sub">(${v2Money(u.cost.gross)} of searches, less the ${v2Money(p.monthlyCredit)} credit)</span>` : ''}${u.brave ? html` · about <b>${v2Money(u.cost.projectedNet)}</b> by month end` : ''}</div>` : '';
  // A bar per day: Brave at the base, other providers above it; each bar's title says the numbers.
  const top = niceTop(Math.max(1, ...u.byDay.map((d) => d.brave + d.other)));
  const today = new Date().toISOString().slice(0, 10);
  const bars = u.byDay.map((d) => {
    const tip = `${day(d.day)}${d.day === today ? ' (today)' : ''}: ${n(d.brave)} Brave${d.other ? `, ${n(d.other)} other` : ''}`;
    const seg = (cls, x) => x ? html`<i class="${cls}" style="height:${((x / top) * 100).toFixed(2)}%"></i>` : '';
    return html`<div class="sv-day" title="${tip}" aria-label="${tip}">${seg('sv-o', d.other)}${seg('sv-b', d.brave)}</div>`;
  });
  const legend = u.other ? html`<div class="sub" style="margin-top:2px"><span class="sv-key"><i class="sv-b"></i>Brave</span><span class="sv-key"><i class="sv-o"></i>DuckDuckGo and others</span></div>` : '';
  const chart = total ? html`<div class="sv-sec">${u.other ? 'Searches per day' : 'Brave searches per day'} <span class="sub" style="font-weight:400">· up to ${n(top)} a day</span></div>
    <div class="sv-days">${bars}</div>
    <div class="su-cap"><span>${day(u.byDay[0]?.day || u.period.start)}</span><span>${day(lastDay)}</span></div>${legend}` : html`<div class="sub" style="margin-top:8px">No searches counted yet this month.</div>`;
  // Who searches most: Brave searches first, their share and cost.
  const rows = u.byAgent.filter((r) => r.brave || r.other);
  const shown = rows.slice(0, 12);
  const amax = Math.max(1, ...shown.map((r) => r.brave));
  const who = shown.length ? html`<div class="sv-sec">Who searches most</div><div class="sv-rows">${shown.map((r) => html`<div class="sv-row">
      <span class="sv-name" title="${r.name}">${r.name}</span>
      <span class="sv-bar" title="${n(r.brave)} Brave searches"><i style="width:${((r.brave / amax) * 100).toFixed(1)}%"></i></span>
      <span class="sv-num">${n(r.brave)}${u.brave && r.brave ? ` · ${Math.round((r.brave / u.brave) * 100)}%` : ''}${r.cost ? ` · ${v2Money(r.cost)}` : ''}${r.other ? html` <span class="sub">+${n(r.other)} other</span>` : ''}</span></div>`)}</div>
    ${rows.length > shown.length ? html`<div class="sub">and ${rows.length - shown.length} more</div>` : ''}` : '';
  const cached = u.cached ? html`<div class="sub" style="margin-top:4px">${n(u.cached)} more were answered from OpenClaw's cache, at no cost.</div>` : '';
  // Searches that failed (HB-1599): who they were, most first. A search that fails spends nothing, so it is in no count above.
  const failing = u.byAgent.filter((r) => r.failed).sort((x, y) => y.failed - x.failed);
  const failed = u.failed ? html`<div class="sub" style="margin-top:4px">⚠ ${n(u.failed)} ${u.failed === 1 ? 'search' : 'searches'} failed this period: ${failing.slice(0, 6).map((r) => `${r.name} (${n(r.failed)})`).join(', ')}${failing.length > 6 ? `, and ${failing.length - 6} more` : ''}. Test an agent's search in its settings (Advanced → Test web search) to see why.</div>` : '';
  const price = html`<details style="margin-top:10px"><summary class="sub">Price: ${v2Money(p.per1000)} per 1,000 searches, ${v2Money(p.monthlyCredit)} of free credit a month — change</summary>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px">
        <label class="sub">$ <input id="searchPricePer" type="number" min="0" max="1000" step="0.01" value="${String(p.per1000)}" style="width:6em"> per 1,000 searches</label>
        <label class="sub">$ <input id="searchPriceCredit" type="number" min="0" step="0.01" value="${String(p.monthlyCredit)}" style="width:6em"> of credit a month</label>
        <button class="hbtn" id="searchPriceSaveBtn" ${onAction('click', 'saveSearchPrice')}>Save</button>
      </div>
      <div class="sub" style="margin-top:4px">Brave's Search plan in November 2026: $5 per 1,000 searches, with $5 of credit each month. Yours is on <a href="https://api-dashboard.search.brave.com/" target="_blank" rel="noopener">Brave's dashboard</a>.</div></details>`;
  const note = html`<div class="sub" style="margin-top:6px">Counted from the agents' conversations about once an hour, with the Hatchabot agent's searches and Hatchabot's own checks. Searches made with this key outside Hatchabot show only in Brave's dashboard, which has the real bill.</div>`;
  return html`${head}${left}${pace}${cost}${chart}${who}${cached}${failed}${note}${price}`;
}
async function saveSearchPrice() {
  const per1000 = Number($('searchPricePer').value), monthlyCredit = Number($('searchPriceCredit').value);
  if (!(per1000 >= 0 && per1000 <= 1000) || !(monthlyCredit >= 0)) return toast('A price is dollars: 0 to 1,000 per 1,000 searches, and 0 or more of credit.', 8000);
  try { renderSearchUsage(await api('/v1/web-search', { method: 'PUT', body: { price: { per1000, monthlyCredit } } })); toast('Price saved.'); }
  catch (e) { toast(e.message, 10000); }
}
async function setSearchMode(mode) {
  try { renderSearchHealth(await api('/v1/web-search', { method: 'PUT', body: { mode } })); }
  catch (e) { toast(e.message, 10000); loadSearchHealth(); }
}
/** A real search in this agent, through its own settings and keys. */
async function testAgentSearch() {
  const out = $('agentSearchTestOut');
  // Whose test it is: another agent's forms opened while it ran (they empty this line) do not
  // get its answer under their button; it is said in a toast with its agent's name. The button
  // waits for its own agent's test only: another's may be running under it now (sheetPress).
  const f = sheetSave().hold('agentSearchTestBtn');
  out.textContent = 'Searching…';
  let said;
  try {
    const r = await f.request(`/v1/agents/${f.id}/search-test`, { method: 'POST' });
    said = `${r.ok ? '✓' : '⚠'} ${r.detail}`;
  } catch (e) { said = `⚠ ${e.message}`; }
  finally { f.done(); }
  f.draw(() => { out.textContent = said; });
  if (!f.shown()) f.say(said, 9000);
}
async function saveSearchKey() {
  const key = $('searchKey').value.trim();
  if (!key) return toast('Paste a Brave Search API key first.');
  try {
    await api('/v1/search-key', { method: 'PUT', body: { key } });
    $('searchKey').value = '';
    toast('Search key saved — agents use it from their next Rebuild, and DuckDuckGo until then.', 10000);
    loadSearchKey();
  } catch (e) { toast(e.message, 10000); }
}
async function removeSearchKey() {
  if (!await askConfirm('Remove the fleet search key? Agents move to DuckDuckGo within a few minutes.', { yes: 'Remove', danger: true })) return;
  try { await api('/v1/search-key', { method: 'DELETE' }); loadSearchKey(); }
  catch (e) { toast(e.message, 10000); }
}

registerActions({
  removeMediaKey, removeSearchKey, revealFleetKey, saveMediaKey, saveSearchKey, saveSearchPrice,
  setSearchMode, testAgentSearch, testFleetSearch,
});
