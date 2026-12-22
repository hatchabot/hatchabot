/** Browser live-test probes. Importing this file never reads the install or runs a test. */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { releaseModules } from './live.mjs';

// Read the processes themselves, not the user Docker chooses for an exec.
// /proc and shell builtins also work in the browser image without procps.
export const CHROMIUM_PROCESS_PROBE = `set -e
for status in "\${1:-/proc}"/[0-9]*/status; do
  name= uids=
  # A child can exit between globbing /proc and opening its status. Ignore
  # only vanished entries; an existing process we could not read fails.
  if ! {
    while read -r key a b c d rest; do
      case "$key" in
        Name:) name=$a ;;
        Uid:) uids="$a $b $c $d" ;;
      esac
    done < "$status"
  } 2>/dev/null; then
    [ ! -e "$status" ] && continue
    exit 1
  fi
  [ -e "$status" ] || continue
  [ -n "$name" ] && [ -n "$uids" ] || exit 1
  case "$name" in
    chromium|chromium-*|chrome|chrome_*) printf '%s %s\\n' "$name" "$uids" ;;
  esac
done`;

/** Every Chromium process must have dropped all four uid fields, and one must exist. */
export function chromiumProcessCheck({ code, out }) {
  const rows = out.trim().split('\n').filter(Boolean);
  const uids = rows.map((row) => row.trim().split(/\s+/).slice(1));
  const ok = code === 0 && rows.length > 0 && rows.every((row) => /^(chromium(?:-\S+)?|chrome(?:_\S+)?)\s/.test(row))
    && uids.every((fields) => fields.length === 4 && fields.every((uid) => uid === '1001'));
  return { ok, detail: code !== 0 ? `process probe exited ${code}` : rows.join('; ').slice(0, 400) || 'no Chromium processes found' };
}

/**
 * Right after a start the agent's OpenClaw gateway may not be listening yet: its own CLI then says it
 * could not reach it, which is not what the browser shows. The caller tries again (B3b failed on this
 * once the sign-in panel checks ran at all, HB-1594).
 */
export const gatewayComingUp = (out) => /GatewayTransportError|Gateway not reachable|ECONNREFUSED/.test(String(out ?? ''));

/** A real owner session, like the console test; absent key is the only skip. */
export async function browserSession({ argv = process.argv.slice(2), home = homedir(), publicUrl = process.env.HATCHABOT_PUBLIC_URL, fetchImpl = fetch, sign } = {}) {
  const at = argv.indexOf('--signin-key');
  const defaultKey = join(home, '.config', 'hatchabot', 'signin-live-test.key');
  const key = at >= 0 ? argv[at + 1] : existsSync(defaultKey) ? defaultKey : undefined;
  if (at >= 0 && (!key || key.startsWith('--'))) throw new Error('--signin-key needs a private-key file.');
  if (!key) return undefined;
  let address;
  try { address = new URL(publicUrl); } catch { /* checked below */ }
  if (!address || address.protocol !== 'https:' || address.username || address.password) {
    throw new Error('HATCHABOT_PUBLIC_URL must be the HTTPS address other devices use for the browser sign-in panel.');
  }
  const origin = address.origin;
  let link;
  const signer = sign ?? (await releaseModules('scripts/signin-link.mjs'))[0].signinLink;
  try { link = signer({ privateKey: readFileSync(key), url: origin, owner: true, ttl: 300 }); }
  catch { throw new Error('Could not read or use the browser live-test sign-in key.'); }
  let signedIn;
  try { signedIn = await fetchImpl(link, { redirect: 'manual', signal: AbortSignal.timeout(30_000) }); }
  catch { throw new Error('Could not redeem the browser live-test sign-in link.'); }
  // A Node fetch has no browser cookie jar. Keep every returned cookie (the
  // public listener also hands out its pass), including subsequent refreshes.
  const cookies = Object.create(null);
  const remember = (response) => {
    for (const line of response.headers.getSetCookie()) {
      const pair = /^([^=;\s]+)=([^;]*)/.exec(line);
      if (!pair) continue;
      if (!pair[2] || /;\s*max-age=0(?:;|$)/i.test(line)) delete cookies[pair[1]];
      else cookies[pair[1]] = pair[2];
    }
  };
  remember(signedIn);
  await signedIn.body?.cancel();
  if (signedIn.status !== 303 || signedIn.headers.get('location') !== '/'
    || !(cookies['__Host-hatchabot_session'] || cookies.hatchabot_session)) {
    throw new Error(`Browser live-test sign-in did not create a session (HTTP ${signedIn.status}).`);
  }
  const request = async (path, { method = 'GET', body, signal } = {}) => {
    const url = new URL(path, origin);
    if (url.origin !== origin || url.username || url.password) throw new Error('A browser session request must stay at the signed-in origin.');
    const headers = { cookie: Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join('; '), origin, 'sec-fetch-site': 'same-origin' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(url.href, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual', signal: signal ?? AbortSignal.timeout(30_000) });
    } catch { throw new Error('The browser session request failed.'); }
    remember(response);
    return response;
  };
  return {
    fetch: request,
    api: async (path, options) => {
      const response = await request(path, options);
      const text = await response.text();
      let json; try { json = JSON.parse(text); } catch { json = { text }; }
      return { status: response.status, json };
    },
  };
}

/** A setup/cleanup exception must fail even if earlier scenarios all passed. */
export async function runBrowserScenarios({ main, cleanup, results, log, summary }) {
  const failed = (name, error) => { results.push({ name, ok: false, secs: 0 }); log(`✗ ${error.message || error}`); };
  try { await main(); } catch (error) { failed('run', error); }
  try { await cleanup(); } catch (error) { failed('cleanup', error); }
  return summary() ? 0 : 1;
}
