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

/**
 * The provider an agent's search should use: the one its config names, else
 * Brave when it was built with a key, else the keyless DuckDuckGo.
 */
export function expectedSearchProvider({ named, hasKey }) {
  const n = String(named ?? '').trim().toLowerCase();
  return n || (hasKey ? 'brave' : 'duckduckgo');
}

/**
 * What a `web_search` through the running gateway shows.
 *   pass  the expected provider answered with results;
 *   fail  the gateway has no search to run, another provider was used, or the
 *         keyed provider refused or found nothing;
 *   warn  only for DuckDuckGo: it is keyless and turns machines away at times
 *         (a challenge page), which says nothing about the agent or the image.
 */
export function judgeSearch(out, expected) {
  if (!out) return { verdict: 'fail', detail: 'the gateway could not be asked (no answer to read)' };
  if (!out.ok) return { verdict: 'fail', detail: `the gateway did not run web_search (HTTP ${out.status}${out.error ? `: ${clean(out.error)}` : ''})` };
  const d = out.data && typeof out.data === 'object' ? out.data : {};
  const provider = typeof d.provider === 'string' ? d.provider.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) : '';
  const count = Number.isFinite(d.count) ? d.count : Array.isArray(d.results) ? d.results.length : 0;
  const err = d.error && typeof d.error === 'object' ? [d.error.code, d.error.message, d.error.status].filter(Boolean).join(' ') : (d.error || (out.isError ? d.message || out.text || 'the tool reported an error' : ''));
  if (provider && provider !== expected) {
    return { verdict: 'fail', detail: `it searched with ${provider}, not ${expected}${err ? ` (${clean(err)})` : ''}: the ${expected} plugin is not loaded in its gateway` };
  }
  const soft = expected === 'duckduckgo' ? 'warn' : 'fail';
  if (err) return { verdict: soft, detail: `${provider || expected} refused the search: ${clean(err)}` };
  if (!provider) return { verdict: 'fail', detail: `the answer names no provider (${clean(out.text) || 'empty'})` };
  if (!count) return { verdict: soft, detail: `${provider} answered with no results` };
  return { verdict: 'pass', detail: `${provider} answered with ${count} result${count === 1 ? '' : 's'}` };
}

/** The plugins of `openclaw plugins list --json`, by id. */
export function pluginsById(listed) {
  const a = Array.isArray(listed) ? listed : Array.isArray(listed?.plugins) ? listed.plugins : [];
  return new Map(a.filter((p) => p && typeof p.id === 'string').map((p) => [p.id, p]));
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
export function judgePlugins(listed, relied, opts = {}) {
  const have = pluginsById(listed);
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
  if (what === 'search') {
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
