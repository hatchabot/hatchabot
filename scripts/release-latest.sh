# scripts/release-latest.sh: which release GitHub says is published latest,
# read one way by every script that asks (HB-1958). Definitions only, sourced:
# release-target.sh reads it from beside itself, never from the checkout it
# asks about (a production checkout on an older release has none, or that
# release's copy).
#
# A tag alone is no release. The release workflow publishes one only once its
# public CI passed, and makes the newest published plain vX.Y.Z GitHub's
# latest (.github/workflows/release.yml); a tag whose CI failed has no
# release, or a draft. Until HB-1958 a checkout install's "latest" was its
# highest tag, so it took such a tag all the same. Now latest is GitHub's
# answer for the checkout's own repository (origin's URL, nothing else), and
# the tag it names is fetched from origin exactly and checked out by its full
# name (checkout_recorded, scripts/upgrade-helpers.sh).
#
#   origin_slug DIR REMOTE  ORIGIN_SLUG, owner/repo of REMOTE's URL as DIR's
#                           git config has it. 0, or 1 refused.
#   github_get URL OUT      GH_CODE, the final HTTP status, the body in OUT
#                           and the headers beside it. 0 answered, 3 not.
#   published_latest SLUG   LATEST_TAG, the tag of SLUG's published latest
#                           release. 0; 1 refused (it has none); 3 could not
#                           learn it.
#   fetch_release DIR TAG   RELEASE_COMMIT, the commit of origin's TAG,
#                           fetched exactly. 0, or 3.
# Each says why in WHY when it is not 0. RL_TMP names the folder of a lookup
# in progress, for a caller's trap.
#
# GitHub is asked without a token, and as nothing else: curl -q first, so no
# .curlrc header, token or agent is sent (and a proxy set only there is not
# used: https_proxy is). Its limit for that is per address; a wait it asks
# for is kept in the state folder (github-api-wait, one epoch), shared by
# every caller of the user's, and no request is made until it ends.

RL_WAIT_MAX=3600
RL_FORMS="https://github.com/OWNER/REPO.git, git@github.com:OWNER/REPO.git, ssh://git@github.com/OWNER/REPO.git or ssh://git@ssh.github.com:443/OWNER/REPO.git"

rl_lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
# rl_name WORD: an owner or a repository name as GitHub has them.
rl_name() {
  case "$1" in
    ''|.|..|*[!A-Za-z0-9_.-]*) return 1 ;;
  esac
  return 0
}
# rl_digits WORD: a whole number of at most 11 digits (an epoch, or seconds).
rl_digits() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "${#1}" -le 11 ]
}
# rl_dec DIGITS: DIGITS with no leading zero, for bash's arithmetic, which
# reads 09 as a bad octal number.
rl_dec() { local v; v="$(printf '%s' "$1" | sed 's/^0*//')"; printf '%s' "${v:-0}"; }
# rl_tag WORD: a plain release version, vX.Y.Z (RL_TAG_RE, also grep -E's).
RL_TAG_RE='^v(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)$'
rl_tag() { [[ "$1" =~ $RL_TAG_RE ]]; }
# rl_shown URL: the URL as it may be said: no user or token before an @.
rl_shown() { printf '%s' "$1" | sed -E 's#^([A-Za-z][A-Za-z0-9+.-]*://)[^/@]*@#\1#' | tr -d '\000-\037\177'; }
# rl_first FILE: ": " and its first line, cut short, when it has one.
rl_first() {
  local l
  l="$(sed -n 1p "$1" 2>/dev/null | tr -d '\000-\037\177' | cut -c1-200)" || l=""
  [ -z "$l" ] || printf ': %s' "$l"
}
# rl_when EPOCH: that time, this machine's.
rl_when() {
  if date --version >/dev/null 2>&1; then date -d "@$1" '+%Y-%m-%d %H:%M' 2>/dev/null && return 0
  else date -r "$1" '+%Y-%m-%d %H:%M' 2>/dev/null && return 0; fi
  printf 'epoch %s' "$1"
}

# origin_slug DIR REMOTE: the GitHub repository REMOTE is, read from its URL
# as configured (git config, before any insteadOf: an alias there is the
# owner's own). Several URLs are refused (git fetch uses the first, a plain
# read the last), and so is anything not in a GitHub form; there is no
# default and no fallback. HATCHABOT_SLUG naming another repository is
# refused as unclear; otherwise it plays no part here.
origin_slug() {
  local dir="$1" remote="$2" urls n url host owner repo port slug
  local re_https='^https://([^/@]*@)?([^/@:]+)/([^/]+)/([^/]+)/?$'
  local re_scp='^git@([^/:@]+):([^/]+)/([^/]+)$'
  local re_ssh='^ssh://git@([^/:@]+)(:[0-9]+)?/([^/]+)/([^/]+)$'
  ORIGIN_SLUG=""; WHY=""
  urls="$(git -C "$dir" config --get-all "remote.$remote.url" 2>/dev/null)" || urls=""
  if [ -z "$urls" ]; then
    WHY="latest asks GitHub which release is published, and $remote has no URL in $dir's git config to ask about: set one with git remote add $remote https://github.com/OWNER/REPO.git, follow stable, or name a version."
    return 1
  fi
  n="$(printf '%s\n' "$urls" | wc -l | tr -d ' ')"
  if [ "$n" != 1 ]; then
    WHY="latest asks GitHub which release is published, and $remote has $n URLs in $dir's git config (git fetch uses the first, other readers the last), so which repository is not clear: keep one with git remote set-url $remote https://github.com/OWNER/REPO.git, follow stable, or name a version."
    return 1
  fi
  url="$urls"; host=""; owner=""; repo=""; port=""
  if [[ "$url" =~ $re_https ]]; then host="${BASH_REMATCH[2]}"; owner="${BASH_REMATCH[3]}"; repo="${BASH_REMATCH[4]}"
  elif [[ "$url" =~ $re_scp ]]; then host="${BASH_REMATCH[1]}"; owner="${BASH_REMATCH[2]}"; repo="${BASH_REMATCH[3]}"
  elif [[ "$url" =~ $re_ssh ]]; then host="${BASH_REMATCH[1]}"; port="${BASH_REMATCH[2]:-:22}"; owner="${BASH_REMATCH[3]}"; repo="${BASH_REMATCH[4]}"
  fi
  # GitHub, as each form reaches it: its host, or for ssh its host and port
  # (22, or GitHub's ssh over 443).
  host="$(rl_lower "$host")$port"
  case "$host" in
    github.com|github.com:22|ssh.github.com:443) ;;
    *) host="" ;;
  esac
  repo="${repo%.git}"
  if [ -z "$host" ] || ! rl_name "$owner" || ! rl_name "$repo"; then
    WHY="latest asks GitHub which release is published, and $remote's URL $(rl_shown "$url") is not one of the GitHub forms ($RL_FORMS): set it with git remote set-url $remote https://github.com/OWNER/REPO.git, follow stable, or name a version."
    return 1
  fi
  slug="$owner/$repo"
  if [ -n "${HATCHABOT_SLUG:-}" ] && [ "$(rl_lower "$HATCHABOT_SLUG")" != "$(rl_lower "$slug")" ]; then
    WHY="HATCHABOT_SLUG names $(rl_shown "$HATCHABOT_SLUG"), but $remote is $slug, so which repository's latest release is meant is not clear: unset HATCHABOT_SLUG (a checkout asks about its own $remote), or point $remote at the repository meant."
    return 1
  fi
  ORIGIN_SLUG="$slug"
}

# The wait GitHub asked for: rl_wait_file names it; rl_waiting is 0 while it
# lasts (its end in RL_UNTIL). One that is not a number, has ended, or ends
# more than an hour ahead (written while the clock ran ahead) is removed.
rl_wait_file() { printf '%s/hatchabot/github-api-wait' "${XDG_STATE_HOME:-$HOME/.local/state}"; }
rl_waiting() {
  local f now v=""
  RL_UNTIL=""
  f="$(rl_wait_file)"
  [ -e "$f" ] || [ -L "$f" ] || return 1
  if [ -f "$f" ] && [ ! -L "$f" ]; then v="$(head -c 32 "$f" 2>/dev/null | tr -d '[:space:]')" || v=""; fi
  now="$(date +%s)"
  if ! rl_digits "$v" || [ "$v" -le "$now" ] || [ "$v" -gt $((now + RL_WAIT_MAX)) ]; then
    rm -f "$f" 2>/dev/null || true
    return 1
  fi
  RL_UNTIL="$v"
}
# rl_keep_wait EPOCH: written whole under a name of its own, then given the
# file's name (a link there is replaced, never written through).
rl_keep_wait() {
  local f tmp
  f="$(rl_wait_file)"
  mkdir -p "$(dirname "$f")" 2>/dev/null || return 0
  if [ -d "$f" ] && [ ! -L "$f" ]; then return 0; fi
  tmp="$f.tmp.$$"
  rm -f "$tmp" 2>/dev/null || true
  if ( set -C; printf '%s\n' "$1" > "$tmp" ) 2>/dev/null; then
    if [ -L "$f" ]; then rm -f "$f" 2>/dev/null || true; fi
    mv -f "$tmp" "$f" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
  else
    rm -f "$tmp" 2>/dev/null || true
  fi
}
# rl_header FILE NAME: NAME's value in the last block of headers in FILE
# (with -L, curl writes every hop's), the name matched in any case.
rl_header() {
  awk -v want="$2" '{ sub(/\r$/, "") } /^HTTP\// { v = ""; next } { i = index($0, ":"); if (i > 1 && tolower(substr($0, 1, i - 1)) == want) { v = substr($0, i + 1); sub(/^[ \t]+/, "", v); sub(/[ \t]+$/, "", v) } } END { print v }' "$1" 2>/dev/null || true
}

# github_get URL OUT: one anonymous GET of a GitHub API URL, its body in OUT
# and its headers in OUT.headers. A redirect is followed (a renamed or moved
# repository), over https only. A 403 or 429 that says how long to wait keeps
# that wait (an hour at most, a minute at least), and nothing is asked until
# it ends; a 200 ends it.
github_get() {
  local url="$1" out="$2" code rc=0 now ra rem reset until=""
  GH_CODE=""; WHY=""
  if rl_waiting; then
    WHY="GitHub asked this machine to wait before asking again (its limit for asking without a token), until $(rl_when "$RL_UNTIL")."
    return 3
  fi
  if ! command -v curl >/dev/null 2>&1; then WHY="curl is not installed here, and it is how this asks GitHub."; return 3; fi
  code="$(curl -q -sS -L --proto =https --proto-redir =https --max-redirs 3 --connect-timeout 10 --max-time 30 \
    -H 'Accept: application/vnd.github+json' -D "$out.headers" -o "$out" -w '%{http_code}' "$url" 2>"$out.err")" || rc=$?
  if [ "$rc" != 0 ]; then
    if [ "$rc" = 47 ]; then WHY="GitHub's answer was redirected more than 3 times."; return 3; fi
    if [ "$rc" = 28 ]; then WHY="Timed out asking GitHub (30 seconds)."
    else WHY="Could not reach GitHub (curl exit $rc$(rl_first "$out.err"))."; fi
    WHY="$WHY No network? A proxy set only in ~/.curlrc is not used for this lookup: set https_proxy."
    return 3
  fi
  GH_CODE="$code"
  if [ "$code" = 200 ]; then rm -f "$(rl_wait_file)" 2>/dev/null || true; return 0; fi
  if [ "$code" != 403 ] && [ "$code" != 429 ]; then return 0; fi
  now="$(date +%s)"
  ra="$(rl_header "$out.headers" retry-after)"
  rem="$(rl_header "$out.headers" x-ratelimit-remaining)"
  reset="$(rl_header "$out.headers" x-ratelimit-reset)"
  # In base ten (rl_dec): a header's 09 read as octal ends the script, 1, a
  # refusal, and 0120 would be 80 seconds.
  if rl_digits "$ra"; then ra="$(rl_dec "$ra")"; until=$((now + ra))
  elif rl_digits "$rem" && [ "$(rl_dec "$rem")" = 0 ] && rl_digits "$reset"; then until="$(rl_dec "$reset")"; fi
  if [ -z "$until" ]; then WHY="GitHub refused the lookup ($code), and said no time to wait."; return 3; fi
  [ "$until" -ge $((now + 60)) ] || until=$((now + 60))
  [ "$until" -le $((now + RL_WAIT_MAX)) ] || until=$((now + RL_WAIT_MAX))
  rl_keep_wait "$until"
  WHY="GitHub's limit for asking without a token is reached ($code): no more lookups from this machine until $(rl_when "$until")."
  return 3
}

# rl_check FILE: the tag of the release FILE describes, when it is a JSON
# object naming a plain vX.Y.Z that is said to be neither a draft nor a
# prerelease; else why not, and 1.
rl_check() {
  node - "$1" <<'JS'
const no = (why) => { console.log(why); process.exit(1); };
let j;
try { j = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8')); } catch { no('it is not JSON (a captive portal or a proxy page?)'); }
if (!j || typeof j !== 'object' || Array.isArray(j)) no('it is not a JSON object');
const t = j.tag_name;
const said = JSON.stringify(t ?? null).slice(0, 80);
if (typeof t !== 'string' || !/^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(t)) no(`its tag_name ${said} is not a release version vX.Y.Z`);
for (const flag of ['draft', 'prerelease']) {
  if (j[flag] === true) no(`it says ${t} is a ${flag}`);
  if (j[flag] !== false) no(`it does not say whether ${t} is a ${flag} (${flag}: ${JSON.stringify(j[flag] ?? null).slice(0, 20)})`);
}
console.log(t);
JS
}

# published_latest SLUG: GitHub's latest release of SLUG (/releases/latest),
# taken only as rl_check reads it. 404: none published, refused (1). No
# answer, a redirect left, an answer refused, the wait, no Node: 3.
published_latest() {
  local slug="$1" rc=0 said=""
  LATEST_TAG=""; WHY=""
  if ! rl_name "${slug%%/*}" || ! rl_name "${slug#*/}" || [ "${slug#*/}" = "$slug" ] || [ "${slug#*/*/}" != "$slug" ]; then
    WHY="$(rl_shown "$slug") is not a GitHub repository (OWNER/REPO)."
    return 1
  fi
  RL_TMP="$(mktemp -d 2>/dev/null)" || { RL_TMP=""; WHY="Could not make a temporary folder for GitHub's answer (a full disk?)."; return 3; }
  github_get "https://api.github.com/repos/$slug/releases/latest" "$RL_TMP/latest.json" || rc=$?
  if [ "$rc" = 0 ]; then
    if [ "$GH_CODE" = 404 ]; then WHY="GitHub shows no published release of $slug to a request without a token (none is published, or the repository is private; latest follows GitHub's published releases): follow stable, or name a version."; rc=1
    elif [ "$GH_CODE" != 200 ]; then WHY="GitHub answered $GH_CODE about $slug's latest release."; rc=3
    elif ! command -v node >/dev/null 2>&1; then WHY="Node is not on PATH here, and it is what reads GitHub's answer."; rc=3
    elif said="$(rl_check "$RL_TMP/latest.json")"; then LATEST_TAG="$said"
    else WHY="GitHub's answer about $slug's latest release is not taken: $said."; rc=3; fi
  fi
  rm -rf "$RL_TMP" 2>/dev/null || true
  RL_TMP=""
  return "$rc"
}

# fetch_release DIR TAG: origin's TAG, fetched by its exact name into
# refs/tags/TAG (a local tag of that name is replaced; a tag origin has not
# got is no stand-in for it), and its commit.
fetch_release() {
  local dir="$1" tag="$2" err=""
  RELEASE_COMMIT=""; WHY=""
  if ! rl_tag "$tag"; then WHY="$(rl_shown "$tag") is not a release version vX.Y.Z."; return 3; fi
  if ! err="$(LC_ALL=C git -C "$dir" fetch --no-tags --force --quiet origin "+refs/tags/$tag:refs/tags/$tag" 2>&1)"; then
    case "$err" in
      *"couldn't find remote ref"*) WHY="GitHub names $tag as the published latest release, but origin has no $tag yet." ;;
      *) WHY="Could not fetch $tag from origin: $(printf '%s\n' "$err" | sed -n 1p | tr -d '\000-\037\177' | cut -c1-200)" ;;
    esac
    return 3
  fi
  RELEASE_COMMIT="$(git -C "$dir" rev-parse --verify --quiet "refs/tags/$tag^{commit}" 2>/dev/null)" || { RELEASE_COMMIT=""; WHY="origin's $tag names no commit."; return 3; }
}
# none_above DIR RELEASE: 0 when RELEASE is a plain vX.Y.Z and DIR has no
# plain release tag above it. Asked after origin's tags are fetched, that
# means no release above RELEASE can be GitHub's published latest (its tag
# would be on origin), so the channel timer need not ask GitHub: an
# up-to-date tick makes no request.
none_above() {
  local top=""
  rl_tag "$2" || return 1
  top="$( { git -C "$1" tag -l 'v[0-9]*' 2>/dev/null || true; printf '%s\n' "$2"; } | grep -E "$RL_TAG_RE" | sort -V | tail -n 1)" || return 1
  [ "$top" = "$2" ]
}

release_latest_end() { :; }
