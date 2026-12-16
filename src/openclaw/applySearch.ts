import { searchKeyNames } from '../config/containerEnvironment.cjs';
import { searchSelection } from './searchSelection.cjs';

/**
 * The script that puts one running agent right; prints what it did. `own`: the
 * agent's own search keys, which it uses once they reach its container.
 * `fleetKey`: the hash of the fleet's key. `fleetOn`: the fleet is on Brave, so
 * the agent may use it, if that key is the one it holds. Everything put in is a
 * fixed name or hex.
 */
export function applySearchScript(a: { own?: string[]; fleetKey?: string; fleetOn?: boolean }): string {
  const own = (a.own ?? []).filter((n) => searchKeyNames.includes(n));
  const fleet = (a.fleetKey ?? '').replace(/[^a-f0-9]/g, '');
  const policy = { own, fleetKey: fleet, fleetOn: !!a.fleetOn };
  // Only fixed action words cross from the reader to the shell. Both inputs
  // below are restricted to catalogue names and hex above.
  return [
    `decision=$(node - <<'HB_SEARCH_DECISION'`,
    searchSelection.toString(),
    `const policy = ${JSON.stringify(policy)};`,
    `const env = process.env;`,
    `const held = require("crypto").createHash("sha256").update(env.BRAVE_API_KEY || "").digest("hex");`,
    `let c; try { c = JSON.parse(require("fs").readFileSync("/home/node/.openclaw/openclaw.json","utf8")); } catch { c = {}; }`,
    `const current = c.tools?.web?.search?.provider || "";`,
    `const { mode, rebuild } = searchSelection(policy, current, policy.own.filter(key => env[key]), held);`,
    `const same = current === (mode === "auto" ? "" : mode);`,
    `console.log(mode === "custom" ? "custom" : (same ? "same" : mode) + (rebuild ? " needs-rebuild" : ""));`,
    'HB_SEARCH_DECISION',
    ') || exit 1',
    'case "$decision" in custom|same*) echo "$decision";; auto) openclaw config unset tools.web.search.provider >/dev/null && echo changed;;',
    'duckduckgo*) openclaw config set tools.web.search.provider duckduckgo >/dev/null && echo "changed${decision#duckduckgo}";; *) exit 1;; esac',
  ].join('\n');
}
