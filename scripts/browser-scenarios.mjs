#!/usr/bin/env node
/**
 * An agent's own browser, end to end on a live install (scripts/live.mjs runs
 * it; docs/browser.md). A web-only test agent gets its browser switched on;
 * OpenClaw's browser tool then opens and reads a real page through it. Its
 * isolation is checked (none of the agent's files, its memory limit,
 * listening on the agent's loopback only, out of a neighbour's reach), its
 * settings hold it to the least (no scripts, no private addresses), a
 * page that sends itself to a private address later does not reach it (the
 * fence, HB-0679; the page's script is sent over the DevTools port), it
 * follows an agent restart, and switching it off removes it. The sign-in
 * panel (HB-0680) signs it in to a public demo login page through the app's
 * own routes, and the agent's own tool then sees the signed-in page. No AI turns:
 * the browser is driven with `openclaw browser`.
 *
 *   node scripts/browser-scenarios.mjs [--keep] [--signin-key <file>.key]
 *
 * The sign-in panel requires a browser session. B2d and B3b use a one-time
 * owner link at HATCHABOT_PUBLIC_URL, with --signin-key or the default
 * ~/.config/hatchabot/signin-live-test.key (docs/signin-links.md). Without a
 * key they say SKIP, so a partial run is never recorded as a pass.
 *
 * The agent is "zz browser test …" and is deleted at the end unless --keep.
 * (example.org does not resolve on every network; a real page is used.)
 */
import { spawnSync } from 'node:child_process';
import { api, cleanupAgents, createAgent, hbt, inAgent, log, requireRoom, results, scenario, settle, sleep, summary } from './live-lib.mjs';
import { browserSession, CHROMIUM_PROCESS_PROBE, chromiumProcessCheck, gatewayComingUp, runBrowserScenarios } from './browser-live-helpers.mjs';

const PREFIX = 'zz browser test';
const keep = process.argv.includes('--keep');
const PAGE = 'https://www.iana.org/help/example-domains';
const docker = (...a) => { const r = spawnSync('docker', a, { encoding: 'utf8', timeout: 120_000 }); return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` }; };
const containerOf = (a) => String(a.runtimeRef || '').replace(/^docker:\/\//, '');
let panelSession;

/** Wait until its browser runs (the sweep starts it within a minute of the agent). */
async function browserUp(agent, secs = 150) {
  for (let i = 0; i < secs / 5; i++) {
    const b = (await api(`/v1/agents/${agent.id}/browser`)).json;
    if (b.running) return true;
    await sleep(5000);
  }
  return false;
}
/** OpenClaw's browser tool, through the agent: open the page and read it back. */
async function reads(agent) {
  // Right after a start its OpenClaw may still be coming up: a few tries.
  let last = '';
  for (let i = 0; i < 4; i++) {
    await inAgent(agent, ['openclaw', 'browser', 'open', PAGE], 120_000);
    await sleep(3000);
    const snap = await inAgent(agent, ['openclaw', 'browser', 'snapshot'], 120_000);
    if (/Example Domains/i.test(snap.out)) return { ok: true, out: '' };
    last = snap.out.slice(-300);
    await sleep(10_000);
  }
  return { ok: false, out: last };
}
/** OpenClaw's browser tool is off: its status says so, or refuses with "browser.enabled=false". */
const toolOff = (out) => /"enabled":\s*false|browser\.enabled=false/.test(out);
/** Switch it, and wait for the rebuild that applies it. */
async function setBrowser(agent, on) {
  const r = await api(`/v1/agents/${agent.id}`, { method: 'PATCH', body: { browser: on } });
  if (r.status >= 300) throw new Error(`switch: ${r.status} ${JSON.stringify(r.json)}`);
  await sleep(8000);
  return settle(agent.id, 'RUNNING', 15);
}

/**
 * The person's eyes on the panel's tab: where a field is, what the page says.
 * Read off the DevTools port in the agent's network, outside the panel (the
 * panel has no command that reads a page), as a person reads the screen.
 */
async function eyes(agent, match, expr) {
  const js = `const t = (await (await fetch('http://127.0.0.1:9222/json')).json()).find((x) => x.type === 'page' && x.url.includes(${JSON.stringify(match)}));
if (!t) { console.log('NO TAB'); process.exit(0); }
const ws = new WebSocket(t.webSocketDebuggerUrl);
ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: ${JSON.stringify(expr)}, returnByValue: true } }));
ws.onmessage = (m) => { const r = JSON.parse(m.data); if (r.id !== 1) return; console.log(JSON.stringify(r.result?.result?.value ?? null)); process.exit(0); };`;
  const r = await inAgent(agent, ['node', '--input-type=module', '-e', js], 60_000);
  try { return JSON.parse(r.out.trim().split('\n').at(-1)); } catch { return r.out.trim(); }
}
const pageTabs = async (agent) => (await inAgent(agent, ['node', '-e', "fetch('http://127.0.0.1:9222/json').then((r) => r.json()).then((j) => console.log(j.filter((x) => x.type === 'page').length))"], 60_000)).out.trim();
/** The panel's stream, as the app's page reads it: its events, as they come. */
function panelStream(agent, panel, session) {
  const seen = { frames: 0, urls: [], notes: [], closed: [] };
  const ctl = new AbortController();
  const done = (async () => {
    const res = await session.fetch(`/v1/agents/${agent.id}/browser/panel/${panel}/stream`, { signal: ctl.signal });
    seen.status = res.status;
    if (res.status !== 200 || !res.headers.get('content-type')?.startsWith('text/event-stream')) {
      await res.body?.cancel();
      throw new Error(`The panel stream was refused (HTTP ${res.status}).`);
    }
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (!line.startsWith('data: ')) continue;
        const ev = JSON.parse(line.slice(6));
        if (ev.t === 'frame') seen.frames++;
        else if (ev.t === 'url') seen.urls.push(ev.url);
        else if (ev.t === 'note') seen.notes.push(ev.text);
        else if (ev.t === 'closed') seen.closed.push(ev.why);
      }
    }
  })().catch((e) => { seen.error = String(e?.message || e); });
  return { seen, done, stop: () => ctl.abort() };
}

/**
 * A sign-in through the panel, as the app's page sends it, on a public demo
 * site with published test credentials (the-internet.herokuapp.com):
 * nobody's account. Clicks, text and Enter only.
 */
const DEMO = 'https://the-internet.herokuapp.com';
async function panelSignIn(agent, session) {
  const open = await session.api(`/v1/agents/${agent.id}/browser/panel`, { method: 'POST', body: { w: 1000, h: 700, url: `${DEMO}/login` } });
  const panel = open.json.panel;
  const stream = panel ? panelStream(agent, panel, session) : undefined;
  const sent = [];
  const input = async (ops) => { const r = await session.api(`/v1/agents/${agent.id}/browser/panel/${panel}/input`, { method: 'POST', body: { ops } }); sent.push(r.status); return r; };
  const until = async (f, secs = 30) => { for (let i = 0; i < secs * 2; i++) { if (f()) return true; await sleep(500); } return false; };
  const loaded = stream ? await until(() => stream.seen.frames > 0 && stream.seen.urls.some((u) => u.endsWith('/login'))) : false;
  const click = async (sel) => {
    const p = await eyes(agent, 'the-internet', `(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
    return input([{ k: 'mouse', type: 'move', ...p }, { k: 'mouse', type: 'down', ...p }, { k: 'mouse', type: 'up', ...p }]);
  };
  // The form itself, as a person waits to see it: a first frame and the address come before the
  // page is built, and a click aimed at a field that is not there yet goes nowhere (HB-1692).
  let form = false;
  for (let i = 0; loaded && !form && i < 40; i++) {
    form = (await eyes(agent, 'the-internet', 'document.readyState === "complete" && !!document.querySelector("#username") && !!document.querySelector("#password")')) === true;
    if (!form) await sleep(500);
  }
  if (form) {
    await click('#username'); await input([{ k: 'text', text: 'tomsmith' }]);
    await click('#password'); await input([{ k: 'text', text: 'SuperSecretPassword!' }, { k: 'key', key: 'Enter' }]);
  }
  const signedIn = form && await until(() => stream.seen.urls.at(-1)?.endsWith('/secure'));
  const says = signedIn ? String(await eyes(agent, 'the-internet', 'document.querySelector("#flash")?.innerText || ""')) : '';
  // Not signed in: what was sent and what the page holds, so a lost click or text shows as one.
  const why = signedIn ? '' : `form ${form}; inputs answered ${sent.join(',') || 'none'}; page ${JSON.stringify(await eyes(agent, 'the-internet', '({ flash: (document.querySelector("#flash")?.innerText || "").trim().slice(0, 60), name: document.querySelector("#username")?.value.length ?? -1, password: document.querySelector("#password")?.value.length ?? -1, focus: document.activeElement?.id || document.activeElement?.tagName })'))}`;
  const close = async () => {
    const r = panel ? await session.api(`/v1/agents/${agent.id}/browser/panel/${panel}`, { method: 'DELETE' }) : { status: 0 };
    if (stream) { await Promise.race([stream.done, sleep(10_000)]); stream.stop(); }
    return r;
  };
  return { open, panel, stream, input, loaded, signedIn, says, why, close };
}
/** What the agent's own browser tool sees on the demo's members-only page, in a tab of its own. */
async function agentSeesSecure(agent) {
  // Right after a start its OpenClaw may still be coming up (as `reads` allows for): a few tries.
  let out = '';
  for (let i = 0; i < 6; i++) {
    const opened = await inAgent(agent, ['openclaw', 'browser', 'open', `${DEMO}/secure`], 120_000);
    await sleep(3000);
    out = (await inAgent(agent, ['openclaw', 'browser', 'snapshot'], 120_000)).out;
    // An answer is one that shows the page, signed in or not: right after a start the tool has
    // also answered with nothing at all, which read as "signed out" (v2.201.0's run, HB-1692).
    if (!gatewayComingUp(opened.out) && !gatewayComingUp(out) && /Secure Area|You must login|Login Page/.test(out)) return out;
    await sleep(10_000);
  }
  return out;
}
/** This agent's kept browser profiles on this machine (Keep its logins), by their labels. */
const keptProfiles = (agent) => docker('volume', 'ls', '-q', '--filter', 'label=hatchabot.role=browser-logins', '--filter', `label=hatchabot.browser-of=${containerOf(agent)}`).out.trim().split('\n').filter(Boolean);

async function main() {
  panelSession = await browserSession();
  const existing = (await api('/v1/agents')).json.filter((a) => a.name?.startsWith(PREFIX));
  if (existing.length) throw new Error(`An existing agent uses this scenario’s name prefix: ${existing.map((a) => a.name).join(', ')}. Check its identity before running this scenario.`);
  await requireRoom(1); // it makes 1 agent at once — say so before making any
  let agent = await createAgent(`${PREFIX} agent`);
  await scenario('B0 off by default: no browser, and the tool is off', async () => {
    const st = await inAgent(agent, ['openclaw', 'browser', 'status', '--json'], 120_000);
    const b = (await api(`/v1/agents/${agent.id}/browser`)).json;
    return [['the agent has no browser', !b.on && !b.running], ['OpenClaw\'s browser tool is off', toolOff(st.out), st.out.slice(0, 200)]];
  });
  await scenario('B1 switched on: its browser starts, and the agent opens and reads a real page with it', async () => {
    agent = await setBrowser(agent, true);
    const up = await browserUp(agent);
    const r = up ? await reads(agent) : { ok: false, out: '' };
    return [['its browser is running', up], ['it opened and read the page', r.ok, r.out]];
  });
  await scenario('B2 isolated: none of the agent\'s files, its own memory limit, listening on the agent\'s loopback only, unreachable from a neighbour', async () => {
    const name = `${containerOf(agent)}-browser`;
    const files = docker('exec', name, 'ls', '/home/node/.openclaw');
    const mem = docker('inspect', name, '--format', '{{.HostConfig.Memory}}').out.trim();
    const net = docker('inspect', name, '--format', '{{.HostConfig.NetworkMode}}').out.trim();
    const agentId = docker('inspect', containerOf(agent), '--format', '{{.Id}}').out.trim();
    // The machine's own 127.0.0.1:9222 is not the agent's (it lives in the
    // agent's network namespace), so curling it proved nothing (review,
    // 2026-10-09). Two real checks instead: what the namespace listens on
    // for 9222 (0x2406) — loopback only — and a neighbour on the agent's
    // docker network, as another agent is, trying the agent's address.
    const listen = docker('exec', name, 'cat', '/proc/net/tcp', '/proc/net/tcp6').out.split('\n')
      .map((l) => l.trim().split(/\s+/)).filter((f) => /:2406$/.test(f[1] ?? '') && f[3] === '0A').map((f) => f[1].split(':')[0]);
    const loopbackOnly = listen.length > 0 && listen.every((a) => a === '0100007F' || a === '00000000000000000000000001000000');
    const [agentNet, agentIp] = docker('inspect', containerOf(agent), '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{$v.IPAddress}}{{"\\n"}}{{end}}').out.trim().split('\n')[0]?.split(' ') ?? [];
    const image = docker('inspect', containerOf(agent), '--format', '{{.Config.Image}}').out.trim();
    const probe = agentNet && agentIp
      ? docker('run', '--rm', '--network', agentNet, '--entrypoint', 'node', image, '-e',
        `fetch('http://${agentIp}:9222/json/version', { signal: AbortSignal.timeout(4000) }).then((r) => r.text()).then((t) => console.log('ANSWERED ' + t.slice(0, 200)), (e) => console.log('NO ANSWER ' + (e.cause?.code || e.name)))`)
      : { code: -1, out: 'the agent has no network address' };
    return [
      ['the agent\'s files are not in it', files.code !== 0],
      [`its memory limit (${mem} bytes)`, Number(mem) === 1024 ** 3],
      ['it lives in the agent\'s network', net === `container:${containerOf(agent)}` || net === `container:${agentId}`, net],
      [`it listens on the agent's loopback only (${listen.join(', ') || 'nothing on 9222'})`, loopbackOnly],
      [`a neighbour on ${agentNet || '?'} cannot reach it at ${agentIp || '?'}:9222`, probe.code === 0 && /NO ANSWER/.test(probe.out) && !/webSocketDebuggerUrl/.test(probe.out), probe.out.slice(-300)],
    ];
  });
  await scenario('B2b held to the least: no script evaluation, no private addresses, idle tabs closed', async () => {
    // What configWriter writes with the browser on (HB-0674), as OpenClaw holds and enforces it;
    // private addresses are OpenClaw's own rule with browser.ssrfPolicy unset.
    const cfg = await inAgent(agent, ['openclaw', 'config', 'get', 'browser'], 120_000);
    const evalTry = await inAgent(agent, ['openclaw', 'browser', 'evaluate', '--fn', '() => 1 + 1'], 120_000);
    // Twice at most: a gateway that is reloading its settings answers with a banner, not a refusal.
    const refused = async (url) => {
      let r = await inAgent(agent, ['openclaw', 'browser', 'open', url], 120_000);
      if (!/blocked by policy/i.test(r.out)) { await sleep(15_000); r = await inAgent(agent, ['openclaw', 'browser', 'open', url], 120_000); }
      return r;
    };
    const lan = await refused('http://192.168.0.1/');
    const own = await refused('http://127.0.0.1:9222/json/version');
    return [
      ['script evaluation is off in its settings', /"evaluateEnabled":\s*false/.test(cfg.out), cfg.out.slice(0, 300)],
      ['a script is refused', /evaluate is disabled|"ok":\s*false/.test(evalTry.out) && !/^\s*2\s*$/m.test(evalTry.out), evalTry.out.slice(-200)],
      ['idle tabs are closed (its setting)', /"tabCleanup":\s*\{\s*"enabled":\s*true/.test(cfg.out)],
      ['browser.ssrfPolicy is left unset (written, no site with a name opens)', !/"ssrfPolicy"/.test(cfg.out)],
      ['a LAN address is refused', /blocked by policy/i.test(lan.out), lan.out.slice(-200)],
      ['its own control port is refused as a page', /blocked by policy/i.test(own.out), own.out.slice(-200)],
    ];
  });
  await scenario('B2c fenced: a page that sends itself to a private address later does not reach it; the agent itself still does (HB-0679)', async () => {
    // OpenClaw guards page loads only while an action runs: a page's timer
    // sent the tab to a LAN address afterwards, and the request went out
    // (2026-11-12). The fence holds the browser's own user off private
    // addresses. A listener in the agent's namespace, as the agent's user
    // (the agents' network lets no neighbour in), stands in for a device: on
    // loopback (the agent's own ports) and on the agent's private address.
    const c = containerOf(agent);
    const chromium = chromiumProcessCheck(docker('exec', '--user', '1001:1001', `${c}-browser`, 'sh', '-c', CHROMIUM_PROCESS_PROBE));
    const [, ip] = docker('inspect', c, '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{$v.IPAddress}}{{"\\n"}}{{end}}').out.trim().split('\n')[0]?.split(' ') ?? [];
    const port = 39000 + Math.floor(Math.random() * 900);
    docker('exec', '-d', c, 'node', '-e', `const h = []; require('node:http').createServer((q, s) => {
      if (q.url === '/hits') return s.end(JSON.stringify(h));
      h.push(q.url); s.setHeader('content-type', 'text/html'); s.end('<h1>a private device</h1>');
    }).listen(${port}, '0.0.0.0');`);
    await sleep(2000);
    const targets = { loopback: `http://127.0.0.1:${port}`, 'own address': `http://${ip}:${port}`, 'resolver alias': `http://127.0.0.11:${port}` };
    const fetchAll = (paths) => inAgent(agent, ['node', '--input-type=module', '-e',
      `for (const u of ${JSON.stringify(paths)}) console.log(u, await fetch(u).then((r) => r.status, (e) => 'failed ' + (e.cause?.code || e.name)));`], 60_000);
    const agentItself = await fetchAll(Object.values(targets).map((t) => `${t}/agent-itself`));
    // What the page's own script does (it is not the agent's: evaluate is off), sent over the DevTools port.
    const inject = (id, url) => inAgent(agent, ['node', '--input-type=module', '-e', `
      const t = (await (await fetch('http://127.0.0.1:9222/json')).json()).find((x) => x.type === 'page' && x.id === ${JSON.stringify(id)});
      if (!t) { console.log('no tab'); process.exit(1); }
      const ws = new WebSocket(t.webSocketDebuggerUrl);
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: ${JSON.stringify(`setTimeout(() => { location.href = ${JSON.stringify(url)}; }, 2000); 'set'`)} } }));
      ws.onmessage = (m) => { if (JSON.parse(m.data).id === 1) { console.log('set'); ws.close(); } };`], 60_000);
    const injected = [];
    for (const t of Object.values(targets)) {
      // The tab it opens: `open` prints its DevTools id.
      const opened = await inAgent(agent, ['openclaw', 'browser', 'open', PAGE], 120_000);
      const id = /^id:\s*([0-9A-F]{16,})\s*$/m.exec(opened.out)?.[1] ?? '';
      await sleep(3000);
      injected.push((await inject(id, `${t}/late-navigation`)).out.trim());
      await sleep(6000);
    }
    const hits = (await inAgent(agent, ['node', '-e', `fetch('${targets.loopback}/hits').then((r) => r.text()).then(console.log)`], 60_000)).out;
    return [
      ['every Chromium process runs as its own user (1001), with none as root', chromium.ok, chromium.detail],
      ['the agent itself reaches all three (so the listener was there to reach)', (agentItself.out.match(/agent-itself 200/g) ?? []).length === 3 && (hits.match(/agent-itself/g) ?? []).length === 3, `${agentItself.out} ${hits}`.slice(-300)],
      ['the page\'s late navigations were sent', injected.every((o) => /^set$/m.test(o)), injected.join(' | ').slice(-300)],
      ['none reached it: loopback, the agent\'s private address, nor Docker\'s resolver alias on a non-DNS port', /agent-itself/.test(hits) && !/late-navigation/.test(hits), hits.slice(-300)],
    ];
  });
  if (panelSession) await scenario('B2d sign in to a site yourself: the panel signs it in on a demo login page, and the agent carries on signed in (HB-0680)', async () => {
    const before = await pageTabs(agent);
    const s = await panelSignIn(agent, panelSession);
    const refused = s.panel ? await s.input([{ k: 'go', url: 'javascript:alert(1)' }]) : { status: 0 };
    // The agent's own tool, in a tab of its own, on the members-only page.
    const agentSees = s.signedIn ? await agentSeesSecure(agent) : '';
    const closed = await s.close();
    await sleep(2000);
    const after = await pageTabs(agent);
    return [
      ['opened through the app as a signed-in owner', s.open.status === 201 && !!s.panel, JSON.stringify(s.open.json).slice(0, 200)],
      ['its stream shows the page: frames and the address', s.loaded, JSON.stringify(s.stream?.seen ?? {}).slice(0, 300)],
      ['signed in with clicks, text and Enter alone', s.signedIn && /secure area/i.test(s.says), `${s.stream?.seen.urls.at(-1)} ${s.says} ${s.why}`.slice(0, 400)],
      ['an address that is not http(s) is refused', refused.status === 400, String(refused.status)],
      ['the agent\'s own browser tool then sees the members-only page', /Secure Area/.test(agentSees) && !/You must login/.test(agentSees), agentSees.slice(-300)],
      ['closed: its stream says so, and its tab is gone', closed.status === 204 && s.stream?.seen.closed.at(-1) === 'Closed.' && Number(after) <= Number(before) + 1, `closed ${JSON.stringify(s.stream?.seen.closed)}; page tabs ${before} → ${after} (the agent's own tab may stay)`],
    ];
  });
  else log('SKIP B2d — the sign-in panel needs a browser session; give --signin-key <file>.key. docs/live-tests.md');
  await scenario('B3 the agent restarts: its browser follows, and still works', async () => {
    const before = docker('inspect', `${containerOf(agent)}-browser`, '--format', '{{.Id}}').out.trim();
    const s = hbt(['stop', agent.name, '--wait']), t = hbt(['start', agent.name, '--wait']);
    agent = await settle(agent.id, 'RUNNING', 10);
    const up = await browserUp(agent);
    const after = docker('inspect', `${containerOf(agent)}-browser`, '--format', '{{.Id}}').out.trim();
    const r = up ? await reads(agent) : { ok: false, out: '' };
    return [
      ['stopped and started', s.code === 0 && t.code === 0, `${s.out} ${t.out}`.slice(-200)],
      ['a new browser, in its new network', up && !!after && after !== before],
      ['it still opens and reads the page', r.ok, r.out],
    ];
  });
  if (panelSession) await scenario('B3b keep its logins: a sign-in outlives a restart, and is gone after Forget logins (HB-0680)', async () => {
    const on = await api(`/v1/agents/${agent.id}/browser/logins`, { method: 'PUT', body: { keep: true } });
    const up1 = await browserUp(agent);
    const kept1 = keptProfiles(agent);
    const s = up1 ? await panelSignIn(agent, panelSession) : { signedIn: false, close: async () => ({}) };
    await s.close();
    // Then the agent stops and starts: Hatchabot closes its browser first, so it writes the profile.
    await sleep(5000);
    const st = hbt(['stop', agent.name, '--wait']), go = hbt(['start', agent.name, '--wait']);
    agent = await settle(agent.id, 'RUNNING', 10);
    const up2 = await browserUp(agent);
    const afterRestart = up2 ? await agentSeesSecure(agent) : '';
    const info = await api(`/v1/agents/${agent.id}/browser`);
    // Forgotten: a new, empty profile; the old one deleted from the machine.
    const forgot = await api(`/v1/agents/${agent.id}/browser/logins`, { method: 'DELETE' });
    const up3 = await browserUp(agent);
    const afterForget = up3 ? await agentSeesSecure(agent) : '';
    const kept2 = keptProfiles(agent);
    return [
      ['switched on through the app', on.status === 200 && on.json?.keepsLogins === true, JSON.stringify(on.json).slice(0, 200)],
      ['its browser runs on a kept profile of its own', up1 && kept1.length === 1, kept1.join(' ')],
      ['signed in through the panel', s.signedIn, s.why ?? ''],
      ['stopped and started', st.code === 0 && go.code === 0, `${st.out} ${go.out}`.slice(-200)],
      ['after the restart the agent is still signed in', /Secure Area/.test(afterRestart) && !/You must login/.test(afterRestart), afterRestart.slice(-300)],
      ['the app says it keeps them, and lists the site', info.json?.keepsLogins === true && (info.json?.sites ?? []).some((x) => x.site === 'the-internet.herokuapp.com'), JSON.stringify(info.json).slice(0, 300)],
      ['forgotten through the app', forgot.status === 200 && /^Forgotten/.test(forgot.json?.message ?? ''), JSON.stringify(forgot.json).slice(0, 200)],
      ['after Forget it is signed in nowhere', up3 && /You must login|Login Page/.test(afterForget), afterForget.slice(-300)],
      ['the old profile is deleted, a new one in its place', kept2.length === 1 && kept2[0] !== kept1[0], `${kept1.join(' ')} → ${kept2.join(' ')}`],
    ];
  });
  else log('SKIP B3b — kept-login checks need a browser session; give --signin-key <file>.key. docs/live-tests.md');
  await scenario('B4 switched off: its browser is gone and the tool is off', async () => {
    agent = await setBrowser(agent, false);
    let gone = false;
    for (let i = 0; i < 30 && !gone; i++) { gone = docker('inspect', `${containerOf(agent)}-browser`).code !== 0 && keptProfiles(agent).length === 0; if (!gone) await sleep(5000); }
    const st = await inAgent(agent, ['openclaw', 'browser', 'status', '--json'], 120_000);
    return [['its browser container is gone, and the logins it kept', gone, keptProfiles(agent).join(' ')], ['OpenClaw\'s browser tool is off', toolOff(st.out), st.out.slice(0, 200)]];
  });
}

process.exitCode = await runBrowserScenarios({
  main, results, log, summary,
  cleanup: async () => {
    try { if (!keep) await cleanupAgents(); }
    finally {
      if (panelSession) {
        const ended = await panelSession.api('/v1/logout', { method: 'POST' });
        if (ended.status >= 300) throw new Error(`Could not sign out the browser live-test session (HTTP ${ended.status}).`);
      }
    }
  },
});
