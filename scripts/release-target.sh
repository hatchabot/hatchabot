#!/usr/bin/env bash
# Print the release a channel names now (the installer, upgrade.sh and
# follow-channel.sh resolve channels the same way):
#
#   scripts/release-target.sh stable|beta|latest|vX.Y.Z [--above vX.Y.Z]
#
# stable and beta are named in channels.json on main; latest is the newest
# published release, as GitHub names it; a version is itself. A git checkout
# reads its own clone (fetching first); a bundle install has no clone and
# asks GitHub instead. HATCHABOT_RELEASE_CHECKOUT=DIR reads and fetches the
# checkout DIR in place of this one (for asking about production's).
#
# latest asks GitHub's API which release is published latest
# (scripts/release-latest.sh, read from beside this file), for a checkout
# the repository its origin's URL names and nothing else, and fetches that
# tag from origin by its exact name. Until HB-1958 a checkout's latest was
# its highest tag, a tag whose public CI failed (no release, or a draft)
# too. It never falls back to the highest tag. beta with none named takes
# the same path. --above RELEASE (the channel timer, with the release this
# checkout runs): when origin has no tag above RELEASE, GitHub is not asked
# and RELEASE is the answer, since no release above it can be published
# latest; only a new tag makes a request (S102 review 1).
#
# Exit 1: refused, said: no such channel or release (asked wrongly), or a
# latest that cannot be asked about (origin's URL is not a GitHub
# repository's, HATCHABOT_SLUG names another one, the repository has no
# published release). Exit 3: it could not find out, said: no network,
# GitHub's limit, an answer that is not a channels file or a release (a
# captive portal's page), the tag not on origin yet, the reader missing.
# Until 2026-10-09 a failed fetch ended this with git's or curl's own code,
# and a portal's page read as "stable is not named" and gave the NEWEST
# release instead.
set -euo pipefail
# A bundle install's own Node (install.sh), which reads GitHub's answer.
[ -x "$(dirname "$0")/../.node/bin/node" ] && PATH="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)/.node/bin:$PATH" && export PATH
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
CHANNEL="${1:?usage: release-target.sh stable|beta|latest|vX.Y.Z [--above vX.Y.Z]}"
ABOVE=""; [ "${2:-}" != --above ] || ABOVE="${3:-}"
SLUG="${HATCHABOT_SLUG:-hatchabot/hatchabot}"
from_channels() { sed -nE "s/.*\"$CHANNEL\"[[:space:]]*:[[:space:]]*\"(v[^\"]+)\".*/\1/p" | sed -n 1p; }
# A channels file is a JSON object; a portal's or proxy's page is not.
is_channels() { printf '%s' "$1" | tr -d '[:space:]' | grep -E '^\{.*"(stable|beta)":.*\}$' >/dev/null; }
cant() { echo "$*" >&2; exit 3; }
refuse() { echo "$*" >&2; exit 1; }
if [ -n "${HATCHABOT_RELEASE_CHECKOUT:-}" ]; then
  { CDPATH= cd -- "$HATCHABOT_RELEASE_CHECKOUT" 2>/dev/null && [ -d .git ]; } || refuse "HATCHABOT_RELEASE_CHECKOUT names $HATCHABOT_RELEASE_CHECKOUT, which is not a git checkout."
else
  cd "$(dirname "$0")/.."
fi
# The reader of the published release, from beside this file, only when a
# lookup needs it: a checkout cut off part-way may have this file without
# it, and stable and a version need none.
reader() {
  { [ -r "$HERE/release-latest.sh" ] && . "$HERE/release-latest.sh" && declare -F origin_slug published_latest fetch_release github_get none_above >/dev/null; } 2>/dev/null \
    || cant "Could not read $HERE/release-latest.sh, which asks GitHub which release is published latest (this scripts folder is not whole?): put it back, or name the release (vX.Y.Z)."
  trap 'rm -rf "${RL_TMP:-}"' EXIT
}
# latest_of SLUG: its published latest release (LATEST_TAG), or the words and
# exit 1 (refused) or 3 (could not learn).
latest_of() {
  local rc=0
  published_latest "$1" || rc=$?
  [ "$rc" != 1 ] || refuse "$WHY"
  [ "$rc" = 0 ] || cant "Could not learn which release of $1 is published latest: $WHY Try again later, or name the release (vX.Y.Z)."
}
# The channel's release from a channels file. Not named: beta falls back to
# the newest release; stable never does — it is what strangers install.
named() {
  local json="$1" t
  is_channels "$json" || cant "The answer for channels.json is not a channels file (a captive portal or proxy?) — try again later."
  t="$(printf '%s\n' "$json" | from_channels)"
  if [ -n "$t" ]; then echo "$t"; return 0; fi
  [ "$CHANNEL" = stable ] && cant "channels.json names no stable release — try again later."
  newest
}
if [ -d .git ]; then
  git fetch --tags --force --quiet origin || cant "Could not fetch the releases from origin (no network?)."
  # GitHub's published latest for origin's repository, fetched from origin by
  # its exact name: never the highest tag here, a local-only one, or one of
  # another repository.
  newest() {
    reader
    origin_slug "$PWD" origin || refuse "$WHY"
    if [ -n "$ABOVE" ] && none_above "$PWD" "$ABOVE"; then echo "$ABOVE"; return 0; fi
    latest_of "$ORIGIN_SLUG"
    fetch_release "$PWD" "$LATEST_TAG" || cant "$WHY Try again later, or name the release (vX.Y.Z)."
    echo "$LATEST_TAG"
  }
  case "$CHANNEL" in
    latest) newest ;;
    stable|beta) named "$(git show origin/main:channels.json 2>/dev/null || true)" ;;
    v[0-9]*) git rev-parse -q --verify "refs/tags/$CHANNEL" >/dev/null || { echo "There is no release $CHANNEL." >&2; exit 1; }; echo "$CHANNEL" ;;
    *) echo "Unknown channel '$CHANNEL' — use stable, beta, latest, or a version like v2.31.3." >&2; exit 1 ;;
  esac
else
  newest() {
    reader
    latest_of "$SLUG"
    echo "$LATEST_TAG"
  }
  case "$CHANNEL" in
    latest) newest ;;
    stable|beta)
      FETCH_RC=0
      J="$(curl -fsSL --connect-timeout 10 --max-time 60 "https://raw.githubusercontent.com/$SLUG/main/channels.json" 2>/dev/null)" || FETCH_RC=$?
      [ "$FETCH_RC" != 28 ] || cant "Timed out fetching channels.json from GitHub (60 seconds) — try again later."
      [ "$FETCH_RC" = 0 ] || cant "Could not fetch channels.json from GitHub (no network?)."
      named "$J" ;;
    v[0-9]*) echo "$CHANNEL" ;;
    *) echo "Unknown channel '$CHANNEL' — use stable, beta, latest, or a version like v2.31.3." >&2; exit 1 ;;
  esac
fi
