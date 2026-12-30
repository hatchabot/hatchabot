/**
 * What the live scenario scripts share (scripts/live.mjs runs them): the
 * install's API, agents settling, docker on the right machine, memory notes
 * found by meaning, and the scenario report. Made-up content only.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function loadEnv() {
  const f = join(homedir(), '.config', 'hatchabot', 'env');
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}
loadEnv();
export const BASE = (process.env.HATCHABOT_URL || 'http://localhost:8080').replace(/\/$/, '');
const TOKEN = process.env.HATCHABOT_TOKEN || '';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

export async function api(path, { method = 'GET', body, raw, headers: extra, timeoutMs = 30 * 60_000, signal } = {}) {
  const headers = { authorization: `Bearer ${TOKEN}`, ...extra };
  let payload;
  if (raw) { headers['content-type'] = 'application/octet-stream'; payload = raw; }
  else if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  // A read whose kept-alive connection the server closed as it was reused
  // ("other side closed") is asked once more: it changed nothing. A change is
  // never repeated (it may have been done).
  const once = () => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return fetch(`${BASE}${path}`, { method, headers, body: payload, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  };
  const res = await once().catch((e) => {
    if (method === 'GET' && /UND_ERR_SOCKET|other side closed|ECONNRESET/.test(`${e?.cause?.code} ${e?.cause?.message} ${e?.message}`)) return once();
    throw e;
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { text }; }
  return { status: res.status, json };
}

/**
 * Live tests never use a Telegram bot: bots are scarce (about 20 per Telegram
 * account) and a test agent holding one keeps it from a real agent. A test
 * agent found with one is deleted at once — which hands the bot back to the
 * pool — and the test fails (a clone on a release without web-only clones
 * took the last free pool bot, 2026-10-08).
 */
async function refuseBot(agent) {
  if (!agent?.deepLink && !agent?.botUsername) return;
  await api(`/v1/agents/${agent.id}`, { method: 'DELETE' }).catch(() => {});
  throw new Error(`"${agent.name}" was given a Telegram bot — deleted it at once to hand the bot back. Live tests must stay web-only.`);
}

/** Refuse to run against a Hatchabot older than `min` (a test that needs what it added). */
export async function requireVersion(min) {
  const v = String((await api('/v1/diagnostics')).json.version ?? '').replace(/^v/, '');
  const n = (x) => x.split('.').map(Number);
  const [a, b] = [n(v), n(min.replace(/^v/, ''))];
  const older = a.length !== 3 || a.some(Number.isNaN) || a[0] < b[0] || (a[0] === b[0] && (a[1] < b[1] || (a[1] === b[1] && a[2] < b[2])));
  if (older) throw new Error(`This test needs Hatchabot ${min} or newer on the install (it runs v${v || '?'}).`);
}

/**
 * Room for `n` more agents under the caller's account, member and server limits, or stop
 * before anything is made. Without it a test ran into the limit half-way and
 * its later checks failed for that reason only (2026-10-09).
 */
export async function requireRoom(n, requestOptions) {
  const { status, json } = await api('/v1/security/posture', requestOptions);
  const { remainingAgents, agentCap, liveAgents } = json?.report?.limits ?? {};
  let remaining = remainingAgents;
  if (status === 200 && remaining === undefined && Number.isFinite(agentCap) && agentCap >= 0 && Number.isSafeInteger(liveAgents) && liveAgents >= 0) {
    // Through 2.209.0 posture reported only the effective account cap (zero for an exempt owner).
    const diagnostics = await api('/v1/diagnostics', requestOptions);
    const version = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(diagnostics.json?.version);
    if (diagnostics.status === 200 && version) {
      const [major, minor, patch] = version.slice(1).map(Number);
      if (major < 2 || (major === 2 && (minor < 209 || (minor === 209 && patch === 0)))) {
        remaining = agentCap ? Math.max(0, Math.floor(agentCap - liveAgents)) : null;
      }
    }
  }
  if (status !== 200 || (remaining !== null && (!Number.isInteger(remaining) || remaining < 0))) {
    throw new Error(`Could not check room for ${n} agent(s): security posture returned HTTP ${status} or incomplete limits.`);
  }
  if (remaining !== null && remaining < n) {
    throw new Error(`This test needs room for ${n} more agent(s). Current limits allow ${remaining}. Free at least ${n - remaining} more slot(s) or ask the host owner to raise the limit.`);
  }
}

/** Until the agent settles in `want` (not busy); FAILED or the deadline throws. */
export async function settle(id, want = 'RUNNING', minutes = 20) {
  const deadline = Date.now() + minutes * 60_000;
  let last;
  while (Date.now() < deadline) {
    const r = await api(`/v1/agents/${id}`);
    last = r.json;
    await refuseBot(last);
    if (last.state === want && !last.busy) return last;
    if (last.state === 'FAILED') throw new Error(`FAILED: ${last.stateReason ?? 'no reason'}`);
    await sleep(5000);
  }
  throw new Error(`still ${last?.state}${last?.busy ? ' (busy)' : ''} after ${minutes} min`);
}

/** The agent by name (the newest), or undefined. */
export async function byName(name) {
  const all = (await api('/v1/agents')).json;
  return Array.isArray(all) ? all.filter((a) => a.name === name).at(-1) : undefined;
}

/** A web-only agent on the default AI source, settled RUNNING. */
const createdIds = new Set();
export async function createAgent(name, hostId, owned = createdIds) {
  const profiles = (await api('/v1/ai-profiles')).json;
  const profile = profiles.find((p) => p.defaultSource) ?? profiles[0];
  hosts ??= (await api('/v1/hosts')).json;
  const host = hostId ?? hosts.find((h) => h.kind === 'local')?.id;
  const r = await api('/v1/agents', { method: 'POST', body: { name, aiProfileId: profile.id, hostId: host, telegram: false } });
  if (r.status >= 300) throw new Error(`create ${name}: ${r.status} ${JSON.stringify(r.json)}`);
  owned.add(r.json.id);
  return settle(r.json.id, 'RUNNING', 25);
}

let hosts;
async function connFor(hostId, knownHost) {
  if (knownHost) {
    if (knownHost.id !== hostId) throw new Error('The agent moved away from the selected test machine');
    return knownHost.kind !== 'local' && knownHost.settings?.dockerHost ? ['-H', knownHost.settings.dockerHost] : [];
  }
  hosts ??= (await api('/v1/hosts')).json;
  const h = hosts.find((x) => x.id === hostId);
  return h && h.kind !== 'local' && h.settings?.dockerHost ? ['-H', h.settings.dockerHost] : [];
}
export async function inAgent(agent, argv, timeoutMs = 600_000, { host, signal, deadline } = {}) {
  signal?.throwIfAborted();
  const connection = await connFor(agent.hostId, host);
  signal?.throwIfAborted();
  const remaining = deadline === undefined ? timeoutMs : Math.min(timeoutMs, deadline - Date.now());
  if (remaining <= 0) throw new Error('The agent command deadline expired');
  const name = String(agent.runtimeRef || '').replace(/^docker:\/\//, '');
  const r = spawnSync('docker', [...connection, 'exec', name, ...argv], { encoding: 'utf8', timeout: remaining, maxBuffer: 32 * 1024 * 1024 });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}
/**
 * One call of a tool on the agent's RUNNING gateway, as a conversation makes
 * it (scripts/gateway-tool.cjs, fed to node in its container). Returns the
 * line it printed, parsed, or `{ status: 0, ok: false, error }` when it could
 * not ask. A new `openclaw` process is not this test (HB-1598).
 */
const GATEWAY_TOOL = readFileSync(new URL('./gateway-tool.cjs', import.meta.url), 'utf8');
export async function gatewayTool(agent, tool, args = {}, timeoutMs = 120_000) {
  const connection = await connFor(agent.hostId);
  const name = String(agent.runtimeRef || '').replace(/^docker:\/\//, '');
  const r = spawnSync('docker', [...connection, 'exec', '-i', name, 'node', '-', tool, JSON.stringify(args), agent.slug],
    { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, input: GATEWAY_TOOL });
  const line = String(r.stdout ?? '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).at(-1);
  try { const j = JSON.parse(line); if (j && typeof j.status === 'number') return j; } catch { /* said below */ }
  return { status: 0, ok: false, text: '', error: `could not ask the gateway (exit ${r.status ?? 'none'}): ${String(r.stderr ?? '').slice(0, 300) || 'no reason given'}` };
}
export const workspaceOf = (agent) => `/home/node/.openclaw/agents/${agent.slug}/agent`;

/** Upload a file into the agent (the app's own upload route). */
export async function putFile(agent, dir, name, body) {
  await inAgent(agent, ['mkdir', '-p', `/home/node/${dir}`], 60_000);
  const r = await api(`/v1/agents/${agent.id}/fs/file?path=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}&overwrite=1`, { method: 'PUT', raw: Buffer.from(body) });
  if (r.status !== 200) throw new Error(`upload ${name}: ${r.status} ${JSON.stringify(r.json)}`);
}

/** A note found by a query that shares no word with it: only working embeddings find it. */
export async function recalls(agent, file, query) {
  await inAgent(agent, ['openclaw', 'memory', 'index', '--agent', agent.slug]);
  const s = await inAgent(agent, ['openclaw', 'memory', 'search', '--agent', agent.slug, '--json', '--max-results', '5', '--query', query], 180_000);
  const st = await inAgent(agent, ['openclaw', 'memory', 'status', '--deep', '--agent', agent.slug], 180_000);
  const found = s.out.includes(file);
  const ready = /embeddings:\s*ready/i.test(st.out);
  return { ok: found && ready, detail: found && ready ? '' : `${s.out.slice(-300)} | ${st.out.slice(-200)}` };
}

/** The `hatchabot` CLI, as a person runs it. */
export function hbt(args, timeoutMs = 20 * 60_000) {
  const r = spawnSync(process.env.HATCHABOT_CLI || 'hbt', args, { encoding: 'utf8', timeout: timeoutMs, input: '' });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

// ---- the report ---------------------------------------------------------------
export const results = [];
export async function scenario(name, fn) {
  log(`▶ ${name}`);
  const t0 = Date.now();
  try {
    const checks = await fn();
    const secs = Math.round((Date.now() - t0) / 1000);
    if (checks.skipped) {
      results.push({ name, skipped: checks.skipped, secs });
      return;
    }
    const bad = checks.filter(([, ok]) => !ok);
    results.push({ name, ok: !bad.length, secs });
    for (const [what, ok, detail] of checks) log(`   ${ok ? '✓' : '✗'} ${what}${!ok && detail ? ` — ${String(detail).slice(0, 400)}` : ''}`);
  } catch (err) {
    results.push({ name, ok: false, secs: Math.round((Date.now() - t0) / 1000) });
    log(`   ✗ ${err.message || err}`);
  }
}
export function summary() {
  console.log('\nSummary');
  for (const r of results) {
    // live.mjs reserves uppercase SKIP for an entire run that must stay due.
    if (r.skipped) console.log(`  Skipped  ${r.name}  — ${r.skipped}`);
    else console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${r.secs}s)`);
  }
  return results.some(r => r.ok) && results.every(r => r.ok || r.skipped);
}
/** Created IDs are registered before waiting for provisioning or transfer. */
export async function cleanupAgents(ids = createdIds, ask = api, pause = sleep) {
  const errors = [];
  // A delete whose connection was lost is asked again: made twice, it is made once (404). Not asked
  // again, it left the agent running and failed a run whose every part had passed (HB-2253).
  const request = async (path, options) => {
    for (let i = 0; ; i++) {
      try { return await ask(path, options); } catch (err) {
        if (i >= 4) throw new Error([err.message, err.cause?.code ?? err.cause?.message].filter(Boolean).join(': '));
        await pause(2000);
      }
    }
  };
  for (const id of ids) {
    const path = '/v1/agents/' + encodeURIComponent(id);
    try {
      for (let i = 0; ; i++) {
        const r = await request(path, { method: 'DELETE' });
        if (r.status === 404 || r.status === 200 || r.status === 204) break;
        if (r.status === 202) {
          for (let j = 0; j < 120; j++) {
            const current = await request(path);
            if (current.status === 404 || (current.status === 200 && current.json.state === 'DELETED')) break;
            if (j === 119) throw new Error('still listed after deletion');
            await pause(2000);
          }
          break;
        }
        if (r.status !== 409 || i >= 119) throw new Error('HTTP ' + r.status);
        await pause(2000);
      }
      ids.delete(id);
    } catch (err) { errors.push(id + ': ' + err.message); }
  }
  if (errors.length) throw new Error('Could not delete test agents: ' + errors.join(', '));
}
