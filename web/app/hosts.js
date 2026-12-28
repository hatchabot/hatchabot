// web/app/hosts.js: Settings → Hosts: the machine's defaults, runners (Cluster mode) and copying the runtime image to one, the memory search service, and the rebuild policy.
// One of the page's classic scripts (HB-0811). web/index.html loads them in
// order and they share one global scope; code that runs at load may reach only
// what this file and the ones before it declare (scripts/check-web.mjs).
/* offers: loadEmbedder, loadEmbedFleet, loadHosts, loadRebuildPolicy, loadRebuildSection, rebuildPolicyNow */

// ---- hosts (Cluster mode) ---------------------------------------------------

/** Settings → Hosts: the defaults an owner tunes, written to .env by the app and applied at once. */
async function loadMachineDefaults(request) {
  const box = $('machineDefaults'); if (!box) return;
  let r;
  try { r = await api('/v1/machine-defaults', { requestSession: request }); }
  catch { if (request.ok()) box.hidden = true; return; }
  if (!request.ok()) return;
  box.hidden = false;
  box.innerHTML = html`<div><b>⚙️ Defaults for this machine</b></div>
    <div class="sub" style="margin:2px 0 8px">What every agent here gets unless it says otherwise. Saved to this machine's <code>.env</code>, so they survive a restart; each applies as it says, without a rebuild.</div>${
    r.defaults.map(d => html`<div class="pair" style="align-items:flex-start;padding:6px 0;border-top:1px solid var(--line);flex-wrap:wrap;gap:6px">
      <label for="md-${d.key}" class="grow" style="margin:0;min-width:220px"><b>${d.label}</b>
        <div class="sub">${d.help}</div><div class="sub">Applies ${d.applies}.${d.set ? '' : ` Default: ${d.fallback}.`}</div>${d.note ? html`<div class="sub" id="md-note-${d.key}">${d.note}</div>` : ''}</label>
      <span style="display:flex;gap:6px;align-items:center"><input id="md-${d.key}" value="${d.value}" style="width:7em" autocomplete="off" spellcheck="false"
        ${onAction('keydown', 'saveMachineDefault', [`${d.key}`, { $: 'el' }], 'key=Enter')}><button class="hbtn" ${onAction('click', 'saveMachineDefaultOf', [`${d.key}`])}>Save</button></span></div>`)}`;
}
async function saveMachineDefault(key, input) {
  try {
    const r = await api('/v1/machine-defaults', { method: 'PUT', body: { key, value: input.value } });
    input.value = r.default.value;
    const gone = r.volumeGone?.length ? ` Not on ${r.volumeGone.join(', ')}: its stored files are not on its machine (the volume is gone).` : '';
    // Saved but not yet in effect, and why (HB-0937: a failed restart of the memory search service).
    const later = r.notApplied ? ` ${r.notApplied}` : '';
    toast(`Saved${r.applied ? ` — applied to ${r.applied} ${key === 'engineMemory' ? 'service' : `agent${r.applied === 1 ? '' : 's'}`}` : ''}.${gone}${later}`, gone ? 8000 : undefined);
  } catch (e) { toast(e.message, 6000); }
}
registerPageHooks('host rows', {
  accountLeaving() {
    $('hostList').textContent = 'Loading hosts…';
    $('machineDefaults').hidden = true;
    $('machineDefaults').textContent = '';
  },
});
async function loadHosts() {
  const el = $('hostList'), request = pageRequest(latest('hostPane').ok);
  void loadMachineDefaults(request);
  try {
    const rows = await readHosts();
    if (!rows || rows !== hosts || !request.ok()) return;
    el.innerHTML = html`${rows.map(h => {
      const local = h.kind === 'local';
      const where = local ? 'this machine · Claude Max or API key'
        : `${h.settings?.dockerHost || ''} · API key or Max setup-token`;
      const check = local ? '' : html`<button class="hbtn" ${onAction('click', 'pingHost', [`${h.id ?? ''}`])}>Check</button>`;
      const drain = !local && h.agentCount ? html`<button class="hbtn" ${onAction('click', 'drainHost', [`${h.id ?? ''}`, `${h.name ?? ''}`])}>Drain</button>` : '';
      const del = local || h.agentCount ? '' : html`<button class="hbtn" ${onAction('click', 'deleteHost', [`${h.id ?? ''}`, `${h.name ?? ''}`])}>Remove</button>`;
      return html`<div class="pair" style="align-items:flex-start;padding:6px 0;border-top:1px solid var(--line)">
        <span class="grow">${local ? '🖥️' : '☁️'} <b>${h.name}</b>
          <span class="sub">· ${h.agentCount ?? 0} agent${h.agentCount === 1 ? '' : 's'}</span>
          <div class="sub">${where}</div>
          ${local ? '' : html`<div class="sub hostembed">Memory search <span id="hostembed-${h.id}">…</span> <span id="hostembedacts-${h.id}" style="display:inline-flex;gap:6px"></span></div>`}
          <div class="sub" id="hostping-${h.id}"></div>
          ${local ? '' : html`<div class="sub" id="hostsetup-${h.id}" style="color:var(--warn);overflow-wrap:anywhere" hidden></div>`}</span>
        <span style="display:flex;gap:6px">${check}${drain}${del}</span>
      </div>`;
    })}`;
    for (const h of rows) if (h.kind !== 'local') loadHostEmbedder(h.id);
  } catch (e) { if (request.ok()) el.innerHTML = html`<div class="sub">${e.message}</div>`; }
}

// A runner's own memory search service (2.147): its agents use it on their own machine.
async function loadHostEmbedder(hostId) {
  const st = $(`hostembed-${hostId}`), acts = $(`hostembedacts-${hostId}`);
  if (!st) return;
  try {
    const r = await api(`/v1/embedder?host=${encodeURIComponent(hostId)}`);
    const up = r.embedder === 'running' && r.door === 'running';
    st.textContent = !r.enabled && r.embedder === 'absent' ? '· off — starts with the first agent built there'
      : up ? '· running' : `· ${r.enabled ? 'restarting' : 'stopped'}`;
    st.style.color = up ? 'var(--ok)' : '';
    // Runners are listed only to their owner; the check is the server's too.
    const h = (hosts || []).find(x => x.id === hostId);
    const mine = !h?.ownerId || h.ownerId === myAccount.ownerId;
    acts.innerHTML = !mine ? '' : up
      ? html`<button class="hbtn" ${onAction('click', 'embedderAction', ["restart", `${hostId ?? ''}`])}>Restart</button><button class="hbtn" ${onAction('click', 'embedderAction', ["stop", `${hostId ?? ''}`])}>Stop</button>`
      : html`<button class="hbtn" ${onAction('click', 'embedderAction', ["start", `${hostId ?? ''}`])}>Start</button>`;
  } catch (e) { st.textContent = `· ${e.message}`; acts.innerHTML = ''; }
}

// The embedding service (Settings → Hosts): on/off is the machine owner's.
async function loadEmbedder() {
  const st = $('embedStatus'), acts = $('embedActions');
  if (!st) return;
  try {
    const r = await api('/v1/embedder');
    const up = r.embedder === 'running' && r.door === 'running';
    st.textContent = r.external ? `· external server ${r.external}`
      : !r.enabled && r.embedder === 'absent' ? '· off'
      : up ? `· running${r.doorAddress ? ` at ${r.doorAddress}` : ''}` : `· ${r.enabled ? 'restarting' : 'stopped'} (engine ${r.embedder ?? 'absent'}, door ${r.door ?? 'absent'})`;
    st.style.color = up ? 'var(--ok)' : '';
    acts.innerHTML = !myAccount.hostOwner || r.external ? '' : up
      ? html`<button class="hbtn" ${onAction('click', 'embedderAction', ["restart"])}>Restart</button><button class="hbtn" ${onAction('click', 'embedderAction', ["stop"])}>Stop</button>`
      : html`<button class="primary" ${onAction('click', 'embedderAction', ["start"])}>Start</button>`;
  } catch (e) { st.textContent = `· ${e.message}`; }
}
async function embedderAction(action, hostId) {
  if (action === 'stop' && !await askConfirm(`Stop the memory search service${hostId ? ' on that machine' : ''}?\n\nEvery agent that uses it loses memory search until it is started again, and their rebuilds wait for it. It stays stopped — for everyone — until you start it.`, { yes: 'Stop', danger: true })) return;
  const st = hostId ? $(`hostembed-${hostId}`) : $('embedStatus');
  if (st) st.textContent = action === 'stop' ? '· stopping…' : hostId ? '· starting (the first start copies the model over, a minute or two)…' : '· starting (the first start fetches the model)…';
  const acts = hostId ? $(`hostembedacts-${hostId}`) : $('embedActions');
  if (acts) acts.innerHTML = '';
  try { await api(`/v1/embedder/${action}`, { method: 'POST', body: hostId ? { host: hostId } : {} }); toast(action === 'stop' ? 'Memory search stopped' : 'Memory search running'); }
  catch (e) { toast(e.message, 15000); }
  if (hostId) loadHostEmbedder(hostId); else loadEmbedder();
}

// Memory search across the fleet (Settings → Hosts, under the service): what new agents get, and moving the rest.
async function loadEmbedFleet() {
  const row = $('embedFleetRow'), el = $('embedFleetBody');
  if (!row || !myAccount.hostOwner) return;
  try {
    const r = await api('/v1/embed-default');
    row.hidden = false;
    const rest = r.total - r.shared;
    el.innerHTML = html`<span>${r.shared} of ${r.total} agent${r.total === 1 ? '' : 's'} on the shared service${r.pending ? html` <span class="sub">· ${r.pending} waiting for a rebuild</span>` : ''}</span>
      <label style="margin:0;display:inline-flex;align-items:center;gap:6px">New agents use
        <select style="width:auto" ${onAction('change', 'setEmbedDefault', [{ $: 'value' }])}><option value="baked"${r.default === 'baked' ? html` selected` : ''}>their own engine</option><option value="shared"${r.default === 'shared' ? html` selected` : ''}>the shared service</option></select></label>
      ${rest ? html`<button ${onAction('click', 'embedMoveAll', ["shared", "now"])}>Move the rest now (idle ones)</button><button ${onAction('click', 'embedMoveAll', ["shared", "quiet"])}>Move the rest overnight</button>` : ''}
      ${r.shared ? html`<button ${onAction('click', 'embedMoveAll', ["baked", "quiet"])}>Move all back to their own engine</button>` : ''}
      <span class="sub">A move applies as a rebuild — memory kept, the index rebuilt — never while an agent is mid-conversation. Overnight means the quiet hours of the rebuild policy.</span>`;
  } catch (e) { row.hidden = true; }
}
async function setEmbedDefault(mode) {
  try { await api('/v1/embed-default', { method: 'PUT', body: { default: mode } }); toast(mode === 'shared' ? 'New agents will use the shared service' : 'New agents will use their own engine'); }
  catch (e) { toast(e.message, 12000); }
  loadEmbedFleet();
}
async function embedMoveAll(mode, when) {
  const what = mode === 'shared' ? 'the shared memory search service' : 'their own engine';
  if (!await askConfirm(`Move every agent on this machine to ${what}?\n\n${when === 'now' ? 'Idle ones rebuild now, as many at once as Rebuild-at-once allows; any mid-conversation wait for the quiet hours.' : 'They rebuild in the quiet hours, never mid-conversation.'} Memory is kept; each re-indexes its memory search afterwards.`)) return;
  try {
    const r = await api('/v1/embed/move-all', { method: 'POST', body: { mode, when } });
    toast(`${r.switched} switched — ${r.queued} rebuilding now, ${r.deferred} in the quiet hours.`
      + (r.engineFree > 0 ? ` ${r.engineFree} left on the shared service: their image has no engine of its own.` : ''), 12000);
  } catch (e) { toast(e.message, 12000); }
  loadEmbedFleet();
}

/** What this machine's ssh setup for a runner needs changed by hand (HB-0371): on its row, apart from
 *  whether Docker answered (an old block's port can reach another, healthy daemon); none clears it. */
function showRunnerSetupWarning(id, text) {
  const el = $(`hostsetup-${id}`);
  if (!el) return;
  el.textContent = text ? `⚠ ${text}` : '';
  el.hidden = !text;
}

async function pingHost(id) {
  const el = $(`hostping-${id}`);
  if (el) { el.textContent = 'checking…'; el.style.color = 'var(--dim)'; }
  try {
    const r = await api(`/v1/hosts/${id}/ping`);
    showRunnerSetupWarning(id, r.setupWarning);
    // A copy under way (started from another page, or before a reload): follow it instead.
    const copy = await api(`/v1/hosts/${id}/install-image`).catch(() => null);
    if (imageCopyUnderWay(copy)) { followImageCopy(id); return; }
    if (el) {
      el.style.color = r.reachable ? 'var(--ok)' : 'var(--warn)';
      if (!r.reachable) { el.textContent = `⚠ unreachable — ${r.error || 'no response'}`; return; }
      // Reachable but missing the runtime image = provision will fail — offer
      // the fix right here instead of letting the first create explain it.
      el.innerHTML = html`✓ reachable · Docker ${r.serverVersion || ''}${
        r.hasImage === false
          ? html` · <span style="color:var(--warn)">runtime image missing</span> <button class="hbtn" ${onAction('click', 'installImage', [`${id ?? ''}`])}>Install image</button>`
          : r.imageVersion && r.currentVersion && r.imageVersion !== r.currentVersion
          ? html` · <span style="color:var(--warn)">OpenClaw ${r.imageVersion} (this machine: ${r.currentVersion})</span> <button class="hbtn" ${onAction('click', 'installImage', [`${id ?? ''}`])}>Update image</button>`
          : r.imageVersion ? ` · OpenClaw ${r.imageVersion}` : ''}${
        r.swap ? html` · swap: ${r.swap.compressed ? r.swap.summary || r.swap.kind : html`<span class="sub">${r.swap.kind === 'unknown' ? 'could not be read (agents there get none)' : 'not compressed (agents there get none)'}</span>`}` : ''}`;
    }
  } catch (e) { if (el) { el.style.color = 'var(--warn)'; el.textContent = e.message; } }
}

/** Copy this server's runtime image to the runner. It runs on the server in
 *  the background (a relayed link takes 15 minutes or more); the row follows
 *  its progress, and a page opened meanwhile picks it up (pingHost). */
async function installImage(id) {
  const h = hosts.find(x => x.id === id);
  if (!await askConfirm(`Copy the runtime image to "${h?.name ?? 'this runner'}"?\n\nIt's large (often over a gigabyte), so this can take several minutes depending on the connection. Agents there move to it on their next rebuild.`)) return;
  try { await api(`/v1/hosts/${id}/install-image`, { method: 'POST', body: {} }); }
  catch (e) { toast(`Image install failed: ${e.message}`, 20000); return; }
  toast(`Copying the runtime image to ${h?.name ?? 'the runner'}… its row shows how far it has come.`, 8000);
  followImageCopy(id);
}
const imageCopyFollowing = new Set();
/**
 * An answer that says a copy is under way: `done: false`, as the server sends while it copies. Anything else, an
 * answer of another shape among them, was followed every 3 s for the page's life (HB-1307).
 */
const imageCopyUnderWay = (j) => !!j && typeof j === 'object' && j.done === false && !j.idle;
async function followImageCopy(id) {
  if (imageCopyFollowing.has(id)) return;
  imageCopyFollowing.add(id);
  const h = hosts.find(x => x.id === id);
  const gb = (b) => (b / 1e9).toFixed(1);
  try {
    // Read every 3 s while it copies; each read that says it ended, or that no copy is under way, ends it.
    await poll(async () => {
      const j = await api(`/v1/hosts/${id}/install-image`).catch(() => null);
      const el = $(`hostping-${id}`);
      if (!j || j.idle) return true;
      if (j.done === true) {
        // Installed on the published image of another CPU, not built as this machine's (HB-1189).
        if (j.ok && j.differs) toast(`⚠ Runtime image installed on ${h?.name ?? 'the runner'}. ${j.differs}`, 20000);
        else if (j.ok) toast(`✅ Runtime image installed on ${h?.name ?? 'the runner'}.`, 10000);
        else toast(j.error || 'Image install failed.', 20000);
        pingHost(id);
        return true;
      }
      if (!imageCopyUnderWay(j)) return true;
      if (el) {
        el.style.color = 'var(--dim)';
        el.textContent = `copying the runtime image… ${gb(j.bytes)}${j.total ? ` of ${gb(j.total)}` : ''} GB`;
      }
      return false;
    }, { every: 3000 }).ended;
  } finally { imageCopyFollowing.delete(id); }
}

let runnerSnippet = '';
async function showRunnerSetup() {
  try {
    const r = await api('/v1/runner-setup');
    runnerSnippet = r.snippet;
    const el = $('runnerSetupOut');
    el.textContent = r.snippet;
    el.style.display = 'block';
  } catch (e) { toast(e.message, 10000); }
}
function copyRunnerSetup() {
  copyText(runnerSnippet).then((ok) => toast(ok ? 'Copied — paste it in a terminal on the runner.' : 'Select the snippet and copy it manually.'));
}

async function addHost() {
  const name = $('hostName').value.trim();
  const dockerHost = $('hostEndpoint').value.trim();
  $('hostErr').textContent = '';
  if (!name || !dockerHost) { $('hostErr').textContent = 'Give it a name and an endpoint.'; return; }
  await withBusy($('hostAddBtn'), async () => {
    try {
      const h = await api('/v1/hosts', { method: 'POST', body: { name, dockerHost } });
      $('hostName').value = ''; $('hostEndpoint').value = '';
      await loadHosts();
      showRunnerSetupWarning(h.id, h.setupWarning);
      const setup = h.setupWarning ? " This machine's ssh settings for it need a change by hand: its row says which." : '';
      toast(h.reachable
        ? `Runner "${name}" added — Docker ${h.serverVersion} reachable${h.hasImage === false ? '. The runtime image is missing — use Install image on its row.' : '.'}${h.warning ? ` ${h.warning}` : ''}${setup}`
        : `Runner "${name}" added, but it didn't answer yet (${h.pingError || 'unreachable'}) — check step 2, then Check its row.${setup}`, 20000);
      if (h.reachable) pingHost(h.id);
    } catch (e) { $('hostErr').textContent = e.message; }
  });
}

async function drainHost(id, name) {
  if (!await askConfirm(`Drain "${name}"? Every running agent on it is stopped (take the runner out of service). You can delete or move them afterward.`, { yes: 'Drain', danger: true })) return;
  try {
    const r = await api(`/v1/hosts/${id}/drain`, { method: 'POST', body: {} });
    await loadHosts();
    const tail = r.skipped?.length ? ` — ${r.skipped.length} skipped (busy): ${r.skipped.join(', ')}` : '';
    toast(`Stopped ${r.stopped} agent${r.stopped === 1 ? '' : 's'} on "${name}"${tail}`, 15000);
    await refresh(false);
  } catch (e) { toast(e.message, 20000); }
}

async function deleteHost(id, name) {
  if (!await askConfirm(`Remove runner "${name}"? Agents can no longer be placed there.`, { yes: 'Remove', danger: true })) return;
  try {
    let r;
    try { r = await api(`/v1/hosts/${id}`, { method: 'DELETE' }); }
    catch (e) {
      // An image copy under way to it: Remove anyway stops it (HB-1254); waiting for it took up to hours.
      if (e.code !== 'image_copy') throw e;
      if (!await askConfirm(`${e.message}\n\nRemove anyway? That stops the copy to "${name}" where it is.`, { yes: 'Remove anyway', danger: true })) { toast('Not removed.', 6000); return; }
      r = await api(`/v1/hosts/${id}`, { method: 'DELETE', body: { stopImageCopy: true } });
    }
    await loadHosts();
    // What could not be removed on that machine (asleep, a docker refusal) is said, not dropped.
    if (r?.warning) toast(`Removed "${name}". ${r.warning}`, 20000);
    else toast(`Removed "${name}"`);
  } catch (e) { toast(e.message, 20000); }
}

// The machine's rebuild policy (Runtime tab; machine owner sets it).
let rebuildPolicyNow = 'required-only';
const REBUILD_POLICY_TEXT = {
  'required-only': 'Required rebuilds happen on their own, once an agent is idle. Others wait for you.',
  auto: 'Required rebuilds happen once an agent is idle; the rest overnight (quiet hours).',
  manual: 'Nothing happens on its own — the cards say what needs a rebuild.',
};
/** "3-5h, America/Toronto time": the quiet hours, and whose clocks they are by (HB-2223). */
const quietHoursText = (r) => `${r.quietHours}h${r.quietZone ? `, ${r.quietZone} time` : ''}`;
/** Automatic rebuilds, under Settings → Hosts since v2.157.0: the machine owner's. */
function loadRebuildSection() {
  $('rbSection').hidden = $('rbHead').hidden = !myAccount.hostOwner;
  if (myAccount.hostOwner) void loadRebuildPolicy();
}
async function loadRebuildPolicy() {
  void loadRebuildAtOnce();
  try {
    const r = await api('/v1/rebuild-policy');
    rebuildPolicyNow = r.policy;
    const sel = $('rbPolicy'); if (!sel) return;
    sel.value = r.policy;
    $('rbPolicyNote').textContent = REBUILD_POLICY_TEXT[r.policy] + (r.policy === 'auto' ? ` Quiet hours: ${quietHoursText(r)}.` : '');
    renderRebuildMaxAge(r);
  } catch { /* older server — leave the default */ }
}
/** How old a container gets before the machine rebuilds it on its own, in the quiet hours (HB-1611). */
function renderRebuildMaxAge(r) {
  const sel = $('rbMaxAge'), note = $('rbMaxAgeNote');
  if (!sel || !note) return;
  const known = typeof r.maxAgeDays === 'number';
  sel.closest('.pair').hidden = !known; // a server from before the limit
  if (!known) return;
  // The usual choices, and whatever .env says when it is none of them.
  const days = [...new Set([7, 14, 30, 60, 90, r.maxAgeDays].filter((d) => d > 0))].sort((a, b) => a - b);
  sel.innerHTML = html`${days.map((d) => html`<option value="${d}">${d} days</option>`)}<option value="0">Never</option>`;
  sel.value = String(r.maxAgeDays);
  note.textContent = r.policy === 'manual' ? 'Not while "Only when I press Rebuild" is chosen: nothing happens on its own.'
    : r.maxAgeDays > 0 ? `An agent whose last rebuild is ${r.maxAgeDays} days back is rebuilt in the quiet hours (${quietHoursText(r)}), once it is idle: it picks up the current image and setup. Never a stopped agent or the Hatchabot agent.`
    : 'No agent is rebuilt for its age alone.';
}
async function setRebuildMaxAge(days) {
  try {
    await api('/v1/rebuild-policy', { method: 'PUT', body: { maxAgeDays: Number(days) } });
    toast(Number(days) > 0 ? `Agents are rebuilt every ${days} days` : 'Agents are not rebuilt for their age');
  } catch (e) { toast(e.message, 12000); }
  loadRebuildPolicy();
}
async function loadRebuildAtOnce() {
  try {
    const r = await api('/v1/rebuild-concurrency');
    const sel = $('rbAtOnce'); if (!sel) return;
    sel.innerHTML = html`${Array.from({ length: r.max }, (_, i) => html`<option value="${i + 1}">${i + 1}</option>`)}`;
    sel.value = String(r.atOnce);
    if (appConfig) appConfig.rebuildConcurrency = r.atOnce;
  } catch { /* older server */ }
}
async function setRebuildAtOnce(n) {
  try { await api('/v1/rebuild-concurrency', { method: 'PUT', body: { atOnce: Number(n) } }); toast(`Rebuilds at once: ${n}`); if (appConfig) appConfig.rebuildConcurrency = Number(n); }
  catch (e) { toast(e.message, 12000); }
  loadRebuildAtOnce();
}
async function setRebuildPolicy(policy) {
  try {
    await api('/v1/rebuild-policy', { method: 'PUT', body: { policy } });
    toast('Rebuild policy saved');
  } catch (e) { toast(e.message, 12000); }
  loadRebuildPolicy();
}

function saveMachineDefaultOf(key) { return saveMachineDefault(key, $('md-' + key)); }

registerActions({
  addHost, copyRunnerSetup, deleteHost, drainHost, embedderAction, embedMoveAll, installImage, pingHost,
  saveMachineDefault, saveMachineDefaultOf, setEmbedDefault, setRebuildAtOnce, setRebuildMaxAge,
  setRebuildPolicy, showRunnerSetup,
});
