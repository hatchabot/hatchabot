import { createRequire } from 'node:module';
/**
 * What the core-features live test (scripts/core-scenarios.mjs) and the
 * candidate gate (scripts/candidate-gate.sh) decide from what a running agent
 * said: no Docker, no network, so the gates can hold them (test/coreLiveHelpers.test.ts).
 *
 * From a shell, with the answer on stdin; prints `pass`, `fail` or `warn`, a
 * tab, and a sentence:
 *   node scripts/core-live-helpers.mjs search <expected provider>      < gateway-tool's line
 *   node scripts/core-live-helpers.mjs plugins <relied.json> [--brave-key] [--engine baked|none] [--baked a,b]  < `openclaw plugins list --json`
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);

/** The line scripts/gateway-tool.cjs printed, or undefined. */
export function parseToolLine(text) {
  const s = String(text ?? '');
  for (const line of s.split('\n').reverse()) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try { const j = JSON.parse(t); if (j && typeof j === 'object' && typeof j.status === 'number') return j; } catch { /* not it */ }
  }
  return undefined;
}

// A fresh test agent has no personal search key. The fleet's active selection
// already includes quota fallback, even while its exhausted Brave key is set.
export function expectedSearchProvider(fleet) {
  if (!['brave', 'duckduckgo'].includes(fleet?.active) || typeof fleet.keySet !== 'boolean') {
    throw new Error('Could not read the fleet search provider and key availability');
  }
  return fleet.keySet ? fleet.active : 'duckduckgo';
}

export async function fleetSearchProvider(api) {
  const r = await api('/v1/web-search');
  if (r.status !== 200) throw new Error(`Fleet search settings returned HTTP ${r.status}; use a machine-owner token.`);
  return expectedSearchProvider(r.json);
}

/** Only an attributed upstream refusal can excuse a live search. Keep its public ledger reason short. */
function searchRefusal(data, err, text, provider) {
  const statuses = [data.error?.status, data.error?.statusCode, data.error?.code, data.status, data.statusCode, data.error].map(Number);
  const message = [err, data.message, text].filter(Boolean).join(' ').replace(/[_-]/g, ' ');
  const http = code => statuses.includes(code) || new RegExp(`(?:^|\\b(?:HTTP|status)[: =]+)${code}\\b`, 'i').test(message);
  const credentials = /(?:invalid|missing|expired|revoked|rejected) (?:api )?(?:key|token|credential)|(?:key|credential|token) (?:is )?(?:invalid|expired|revoked)|unauthori[sz]ed|forbidden|authentication failed/i;
  if (http(401) || http(403) || credentials.test(message)) return;
  if (http(429) || String(err).replace(/[_-]/g, ' ').trim().toLowerCase() === 'rate limit' || /\b(?:rate limited|rate limit (?:exceeded|reached)|too many requests)\b/i.test(message)) return 'rate limit';
  if (http(402) || /\b(?:quota (?:exceeded|exhausted)|payment required)\b/i.test(message)) return 'quota exhausted';
  if (/\b(?:challenge page|captcha|automated (?:traffic|requests)|complete the following challenge|anomaly modal|bots use DuckDuckGo too)\b/i.test(message)
      || (provider === 'duckduckgo' && http(202))) return 'automated-traffic refusal';
}

/**
 * What a `web_search` through the running gateway shows.
 *   pass  the expected provider answered with results;
 *   fail  the gateway has no search to run, another provider was used, or the
 *         keyed provider refused or found nothing;
 *   warn  only for DuckDuckGo: it is keyless and turns machines away at times
 *         (a challenge page), which says nothing about the agent or the image.
 *   skip  the live suite can continue when the provider refused its query.
 */
export function judgeSearch(out, expected, { skipProviderRefusals = false } = {}) {
  if (!out) return { verdict: 'fail', detail: 'the gateway could not be asked (no answer to read)' };
  if (!out.ok || out.status >= 400) return { verdict: 'fail', detail: `the gateway did not run web_search (HTTP ${out.status}${out.error ? `: ${clean(out.error)}` : ''})` };
  const d = out.data && typeof out.data === 'object' ? out.data : {};
  const provider = typeof d.provider === 'string' ? d.provider.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) : '';
  const count = Array.isArray(d.results) ? d.results.length : d.count;
  const err = d.error && typeof d.error === 'object' ? [d.error.code, d.error.message, d.error.status].filter(Boolean).join(' ') : (d.error || (out.isError ? d.message || out.text || 'the tool reported an error' : ''));
  if (provider && provider !== expected) {
    return { verdict: 'fail', detail: `it searched with ${provider}, not ${expected}${err ? ` (${clean(err)})` : ''}: the ${expected} plugin is not loaded in its gateway` };
  }
  const soft = !skipProviderRefusals && expected === 'duckduckgo' ? 'warn' : 'fail';
  if (err || out.isError || d.error) {
    if (skipProviderRefusals) {
      if (!provider || d.provider.toLowerCase() !== expected) return { verdict: 'fail', detail: 'the tool error names no matching provider' };
      const refusal = searchRefusal(d, err, out.text, provider);
      if (refusal) return { verdict: 'skip', detail: `${provider} refused the search: ${refusal}` };
    }
    return { verdict: soft, detail: `${provider || expected} refused the search: ${clean(err) || 'the tool reported an error'}` };
  }
  if (!provider) return { verdict: 'fail', detail: `the answer names no provider (${clean(out.text) || 'empty'})` };
  if (!Number.isInteger(count) || count <= 0) return { verdict: soft, detail: `${provider} answered with no results` };
  return { verdict: 'pass', detail: `${provider} answered with ${count} result${count === 1 ? '' : 's'}` };
}

/**
 * `turnedAway`: asked only when DuckDuckGo's search failed with OpenClaw's own
 * words for a provider that threw ("provider_error: Search failed. …",
 * 2026.9.8), which hide whether it was refused. It asks DuckDuckGo from the
 * agent, and is true for the 202 its page for automated traffic comes with
 * (HB-2254). Anything else stays a failure.
 */
export async function coreSearchChecks(out, expected, turnedAway = async () => false) {
  const j = judgeSearch(out, expected, { skipProviderRefusals: true });
  if (j.verdict === 'skip') return { skipped: j.detail };
  const d = out?.data;
  if (j.verdict === 'fail' && out?.ok && expected === 'duckduckgo' && String(d?.provider).toLowerCase() === expected && d.error === 'provider_error'
      && /provider_error: Search failed\./.test(String(d.message ?? '')) && await turnedAway()) {
    return { skipped: 'duckduckgo refused the search: automated-traffic refusal (HTTP 202 to the agent, asked beside it)' };
  }
  return [[`the running gateway's web_search is answered by ${expected}, with results`, j.verdict === 'pass', j.detail]];
}

// The RFC Editor's permanent text for RFC 2606 has its title in the first page.
export const CORE_PAGE = 'https://www.rfc-editor.org/rfc/rfc2606.txt';
export function corePageChecks(out) {
  return [
    ['the running gateway ran web_fetch', out.ok === true && !out.isError, `${CORE_PAGE}: HTTP ${out.status} ${out.error ?? out.text}`],
    ['the page contains the title of RFC 2606', /Reserved Top Level DNS Names/i.test(`${out.text} ${JSON.stringify(out.data ?? '')}`), out.text.slice(0, 300)],
  ];
}

/** The plugins of `openclaw plugins list --json`, by id. */
export function pluginsById(listed, parse = createRequire(import.meta.url)('../src/openclaw/capabilityProbe.cjs').registryPlugins) {
  return parse(listed, false) ?? new Map();
}

/**
 * Every plugin Hatchabot relies on (RELIED_PLUGINS in src/openclaw/configWriter.ts)
 * against what an agent on the image lists. Returns the sentences of what is
 * wrong; none when the image carries them all.
 *   opts.braveKey  the agent was built with a Brave key
 *   opts.engine    'baked' or 'none' (the image's memory engine)
 *   opts.baked     ids the image says it bakes (its plugins and channels labels):
 *                  a baked plugin the image does not claim is not held against it,
 *                  unless this agent needs it
 */
export function judgePlugins(listed, relied, opts = {}, parse) {
  const have = pluginsById(listed, parse);
  const baked = new Set(opts.baked ?? []);
  const wrong = [];
  const working = (p) => p.enabled === true && !/^(error|failed|disabled|missing|incomplete)/i.test(String(p.status ?? ''));
  for (const r of relied) {
    if (r.from === 'engine' && opts.engine !== 'baked') continue;
    const must = r.loaded === 'always' || (r.loaded === 'key' && opts.braveKey);
    // An image that does not say it bakes a plugin is not held to it, unless the
    // agent needs it: an OpenClaw from before 2026.8 bundles DuckDuckGo itself,
    // and either way it has to be on the agent.
    if (r.from === 'baked' && !baked.has(r.id) && !must) continue;
    const p = have.get(r.id);
    if (!p) {
      // A plugin the image carries, installed only when asked for, is not listed until then.
      if (r.from !== 'bundled' && !must) continue;
      wrong.push(r.from === 'bundled'
        ? `${r.id} (${r.for}) is no longer part of this OpenClaw: Hatchabot configures it and installs nothing`
        : `${r.id} (${r.for}) is not installed on the agent`);
      continue;
    }
    if (must && !working(p)) wrong.push(`${r.id} (${r.for}) is there but not working on the agent: enabled ${String(p.enabled)}, status ${clean(p.status) || 'unknown'}${p.error ? `, ${clean(p.error)}` : ''}`);
  }
  return wrong;
}

function readStdin() { try { return readFileSync(0, 'utf8'); } catch { return ''; } }

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [what, ...rest] = process.argv.slice(2);
  const say = (verdict, detail) => { process.stdout.write(`${verdict}\t${detail}\n`); };
  if (what === 'fleet-provider') {
    const { api } = await import('./live-lib.mjs');
    try { console.log(await fleetSearchProvider(api)); } catch (err) { console.error(err.message); process.exitCode = 1; }
  } else if (what === 'search') {
    const r = judgeSearch(parseToolLine(readStdin()), rest[0] || 'duckduckgo');
    say(r.verdict, r.detail);
  } else if (what === 'plugins') {
    const opt = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
    let listed; let relied;
    try { const s = readStdin(); listed = JSON.parse(s.slice(s.search(/[[{]/))); } catch { listed = undefined; }
    try { relied = JSON.parse(readFileSync(rest[0], 'utf8')); } catch { relied = undefined; }
    if (!listed) say('fail', 'openclaw plugins list --json gave nothing to read');
    else if (!Array.isArray(relied)) say('fail', 'the list of relied-on plugins could not be read');
    else {
      const wrong = judgePlugins(listed, relied, { braveKey: rest.includes('--brave-key'), engine: opt('--engine'), baked: String(opt('--baked') ?? '').split(',').filter(Boolean) });
      say(wrong.length ? 'fail' : 'pass', wrong.length ? wrong.join(' · ') : `${relied.length} relied-on plugins checked`);
    }
  } else {
    process.stderr.write('usage: core-live-helpers.mjs search <provider> | plugins <relied.json> [--brave-key] [--engine baked|none] [--baked a,b]\n');
    process.exit(2);
  }
}
