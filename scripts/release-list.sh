#!/usr/bin/env bash
# Print every published release, newest first, a line each: vX.Y.Z YYYY-MM-DD.
#
#   scripts/release-list.sh
#
# As GitHub lists them, not by this clone's tags: a tag whose public CI failed
# is no release (scripts/release-latest.sh, which this asks through, says why).
# A checkout asks about the repository its origin's URL names, a bundle install
# about HATCHABOT_SLUG or hatchabot/hatchabot. Drafts, prereleases and names
# that are no vX.Y.Z are left out.
#
# Exit 1: refused, said (the repository is not clear, or shows no release).
# Exit 3: it could not find out, said (no network, GitHub's limit, an answer
# that is no list). Never a part of the list: what was read before a page
# failed is not printed.
set -euo pipefail
[ -x "$(dirname "$0")/../.node/bin/node" ] && PATH="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)/.node/bin:$PATH" && export PATH
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$HERE/.."
. "$HERE/release-latest.sh"
RL_TMP=""; trap 'rm -rf "${RL_TMP:-}"' EXIT
cant() { echo "Could not list the releases: $*" >&2; exit 3; }
if [ -d .git ]; then origin_slug "$PWD" origin || { echo "$WHY" >&2; exit 1; }
else ORIGIN_SLUG="${HATCHABOT_SLUG:-hatchabot/hatchabot}"; fi
command -v node >/dev/null 2>&1 || cant "Node is not on PATH here, and it is what reads GitHub's answer."
RL_TMP="$(mktemp -d 2>/dev/null)" || cant "no temporary folder could be made (a full disk?)."
PAGE=1
while :; do
  github_get "https://api.github.com/repos/$ORIGIN_SLUG/releases?per_page=100&page=$PAGE" "$RL_TMP/page" || cant "$WHY"
  if [ "$GH_CODE" = 404 ]; then echo "GitHub shows no repository $ORIGIN_SLUG to a request without a token." >&2; exit 1; fi
  [ "$GH_CODE" = 200 ] || cant "GitHub answered $GH_CODE."
  # Its first line is how many the page had: fewer than a hundred is the last.
  node - "$RL_TMP/page" > "$RL_TMP/read" <<'JS' || cant "GitHub's answer is not a list of releases (a captive portal or a proxy page?)."
let j;
try { j = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8')); } catch { process.exit(1); }
if (!Array.isArray(j)) process.exit(1);
console.log(j.length);
for (const r of j) {
  if (r?.draft !== false || r.prerelease !== false || !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(r.tag_name)) continue;
  const day = String(r.published_at ?? '').slice(0, 10);
  console.log(`${r.tag_name} ${/^\d{4}-\d\d-\d\d$/.test(day) ? day : '-'}`);
}
JS
  sed 1d "$RL_TMP/read" >> "$RL_TMP/all"
  [ "$(sed -n 1p "$RL_TMP/read")" -ge 100 ] || break
  PAGE=$((PAGE + 1)); [ "$PAGE" -le 50 ] || cant "there are more than 5,000."
done
[ -s "$RL_TMP/all" ] || { echo "GitHub shows no published release of $ORIGIN_SLUG." >&2; exit 1; }
sort -ruV "$RL_TMP/all"
