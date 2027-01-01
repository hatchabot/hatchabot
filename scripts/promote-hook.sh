#!/usr/bin/env bash
# The `promote` hook of house.toml: `house promote stable|beta vX.Y.Z`
# (docs/releasing.md, "Channels") runs it from the repo's root once its own
# checks have passed and before it changes anything, and promotes nothing when
# this fails. house has made sure of the clone (on main, as GitHub has it,
# nothing uncommitted), that the release is a tag of main and is on the
# public repo, and that a move back was asked for (--back). Asked here is
# what only this repository needs:
#   - the release's page is published, with its release-manifest.json;
#   - publish.toml is as the publisher's copy has it (scripts/publisher-copy.sh);
#   - forward only: no live test is due for the release, and CI passed on it.
# Run through bash, so a lost executable bit does not skip it. It changes
# nothing outside this clone, and here only fetches tags, so it can be run by
# hand. `house promote --dry-run` does not run it:
#   HOUSE_PROMOTE_CHANNEL=stable HOUSE_PROMOTE_VERSION=v2.31.0 HOUSE_PROMOTE_BACK= \
#     HOUSE_PROMOTE_TRAILERS= bash scripts/promote-hook.sh
#
# A check is skipped only by a trailer that says why. house ends the promote
# commit's message with the trailers it is given, so what was not checked is
# on main, beside the move (HB-1630, HB-2126):
#   --trailer 'Rollback-Reason: <why>'          a move back, which must say why: it asks neither the live tests nor CI
#   --trailer 'Skip-CI: <why>'                  CI is not asked, here or on the public repo
#   --trailer 'Skip-Live-Tests: <why>'          the live tests are not asked
#   --trailer 'Publisher-Copy-Matches: <why>'   publish.toml changed since the last release, and the owner has changed the copy to match
#
# house runs it too when the channel is on main already and only its tag is
# to be made (again): nothing lands then, so only the release's page and
# publish.toml are asked about, the latter as it is at the commit house tags.
# Why it moved is in that commit already; a trailer given then is kept nowhere.
#
# Exit: 0 go on; 1 refused; 4 refused for publish.toml. house exits 2 for each.
set -euo pipefail
unset CDPATH   # one of the caller's could take the next line to another checkout
cd "$(dirname "$0")/.."
die() { echo "✗ $*" >&2; exit 1; }
for v in HOUSE_PROMOTE_CHANNEL HOUSE_PROMOTE_VERSION; do
  [ -n "${!v:-}" ] || die "$v is not set. house promote runs this (house.toml) and says there what it promotes: run that."
done
for v in HOUSE_PROMOTE_BACK HOUSE_PROMOTE_TRAILERS; do
  [ -n "${!v+set}" ] || die "$v is not set, not even empty. house promote runs this (house.toml) and says there what it promotes: run that."
done
CH="$HOUSE_PROMOTE_CHANNEL"; TAG="$HOUSE_PROMOTE_VERSION"
case "$CH" in stable|beta) ;; *) die "The channel must be stable or beta, not \"$CH\"." ;; esac
. scripts/publisher-copy.sh || die "No scripts/publisher-copy.sh beside this one: run it from a whole checkout."
PUBLIC="${HATCHABOT_PUBLIC_REMOTE:-public}"   # the remote, read only, for publisher-copy.sh: which releases still wait, when it can be read

# why KEY: the words of the trailer `KEY: <words>`, or nothing. Only in the form git keeps
# whole, and not the "<why>" of a command shown below, run as it is.
why() { awk -v k="$1: " 'index($0, k) == 1 { s = substr($0, length(k) + 1); gsub(/^[[:space:]]+|[[:space:]]+$/, "", s); if (s != "" && s != "<why>") { print s; exit } }' <<<"$HOUSE_PROMOTE_TRAILERS"; }
# older A B: release A is below release B.
older() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | sed -n 1p)" = "$1" ]; }

# What moves, as house works it out: stable past beta takes beta along. HEAD
# is main as GitHub has it. Neither moves: the channel is on main already.
STABLE=""; BETA=""
if git cat-file -e HEAD:channels.json 2>/dev/null; then
  SAYS="$(git show HEAD:channels.json)" || die "Could not read channels.json."
  chan() { sed -nE "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"(v[^\"]+)\".*/\1/p" <<<"$SAYS" | sed -n 1p; }
  STABLE="$(chan stable)"; BETA="$(chan beta)"
  [ -n "$STABLE" ] && [ -n "$BETA" ] || die "channels.json on main does not name both channels."
fi
NEW_STABLE="$STABLE"; NEW_BETA="$BETA"
if [ -z "$STABLE" ]; then NEW_STABLE="$TAG"; NEW_BETA="$TAG"
elif [ "$CH" = beta ]; then NEW_BETA="$TAG"
else NEW_STABLE="$TAG"; if older "$BETA" "$TAG"; then NEW_BETA="$TAG"; fi
fi
MOVES=""; FORWARD=""; BACK=""
move() {   # CHANNEL FROM TO
  [ "$2" != "$3" ] || return 0
  MOVES="${MOVES:+$MOVES and }$1"
  if [ -n "$2" ] && older "$3" "$2"; then BACK="${BACK:+$BACK and }$1 from $2"; else FORWARD="${FORWARD:+$FORWARD and }$1"; fi
}
move stable "$STABLE" "$NEW_STABLE"; move beta "$BETA" "$NEW_BETA"
# The command as it was given, for what a refusal says to run: the reasons it
# has already stay in it, or following one refusal led back to the one before.
# AFRESH leaves out what was said of the publisher's copy, for a commit that is not made yet.
CMD="house promote $CH $TAG"
[ -z "$BACK$HOUSE_PROMOTE_BACK" ] || CMD="$CMD --back"
AFRESH="$CMD"; Q="'"
while IFS= read -r t; do
  case "$t" in ""|*": <why>") continue ;; esac
  CMD="$CMD --trailer '${t//$Q/$Q\\$Q$Q}'"
  case "$t" in "Publisher-Copy-Matches: "*) ;; *) AFRESH="$AFRESH --trailer '${t//$Q/$Q\\$Q$Q}'" ;; esac
done <<<"$HOUSE_PROMOTE_TRAILERS"

# The reasons, before anything is asked: a promote without one costs no wait.
if [ -n "$BACK" ]; then
  R="$(why Rollback-Reason)"
  [ -n "$R" ] || die "This moves $BACK back to $TAG. Say why, and it is kept in the promote commit's message: $CMD --trailer 'Rollback-Reason: <why>'"
  echo "• Moves $BACK back to $TAG. Why: $R"
fi
NO_CI=""; NO_LIVE=""
if [ -n "$FORWARD" ]; then
  NO_LIVE="$(why Skip-Live-Tests)"; NO_CI="$(why Skip-CI)"
  [ -z "$NO_LIVE" ] || echo "⚠ $FORWARD → $TAG: the live tests are not checked. Why: $NO_LIVE"
  [ -z "$NO_CI" ] || echo "⚠ $FORWARD → $TAG: CI is not checked. Why: $NO_CI"
fi

# The public repo's name, from publish.toml, as house reads it.
PUB_SLUG="$(sed -nE 's/^public[[:space:]]*=[[:space:]]*"([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)".*/\1/p' publish.toml 2>/dev/null | sed -n 1p)" || true
[ -n "$PUB_SLUG" ] || die "publish.toml names no public repo, so $TAG's release cannot be looked at."
command -v gh >/dev/null 2>&1 || die "Can't check $TAG's release: the gh command is not installed."
# The tags as GitHub has them: live.mjs compares releases by them, and a clone need not have them all.
git fetch -q --no-prune --force origin 'refs/tags/*:refs/tags/*' || die "Could not fetch the tags from origin."

# A tag on the public repo is not a release yet: release.yml builds and
# publishes it after the tag arrives, and can fail or still be running. A
# channel naming a tag with no release sent every new install on it to a 404
# (audit, 2026-10-20), and promote-images.yml needs the manifest.
REL="$(gh release view "$TAG" --repo "$PUB_SLUG" --json isDraft,assets -q '"\(.isDraft) \([.assets[].name] | index("release-manifest.json") != null)"' 2>/dev/null)" \
  || die "$TAG has no GitHub release on $PUB_SLUG yet (or GitHub did not answer): release.yml builds it after the tag arrives. Promote once it is published (https://github.com/$PUB_SLUG/actions/workflows/release.yml)."
case "$REL" in
  "false true") ;;
  "true "*) die "$TAG's release on $PUB_SLUG is still a draft: promote once release.yml has published it." ;;
  "false false") die "$TAG's release on $PUB_SLUG has no release-manifest.json, which every release from v2.159.0 on has: its release workflow did not finish." ;;
  *) die "Could not read $TAG's release on $PUB_SLUG (gh answered: $REL)." ;;
esac

# publish.toml at the commit house tags. The publisher's gate holds the tag to
# its own copy of the file, and one that differs waits there on every run
# (HB-1492). A new promote goes on top of HEAD. One on main already is
# tagged at the commit that changed channels.json last, which may be from
# before a change of publish.toml: once the copy has that change, no tag on
# that commit ever passes.
PUBLISHER_COPY_MATCHES=0; R="$(why Publisher-Copy-Matches)"
[ -z "$R" ] || { PUBLISHER_COPY_MATCHES=1; echo "• The publisher's copy of publish.toml is said to match. Why: $R"; }
REV="$(git rev-parse HEAD)"; NOTE="Nothing landed: channels.json on main is as it was."
if [ -z "$MOVES" ]; then
  REV="$(git log -1 --format=%H HEAD -- channels.json)"
  NOTE="$CH → $TAG is on main already: only its tag for the publisher is held."
  [ -z "$HOUSE_PROMOTE_BACK" ] || echo "• This moves a channel of $PUB_SLUG back to what main says. Why is with the commit that moved it here: git log --format='%h %s%n%(trailers:only)' -- channels.json"
  LAST="$(git ls-remote --tags origin 'refs/tags/v*' | sed -nE 's#.*refs/tags/(v[0-9]+\.[0-9]+\.[0-9]+)$#\1#p' | sort -V | tail -1)" || die "Could not list origin's tags."
  toml() { git rev-parse -q --verify "$1:publish.toml" 2>/dev/null || true; }
  IS="$(toml "$REV")"
  if [ "$IS" != "$(toml HEAD)" ]; then
    # What is said of the copy is said of main's file, which this commit does not have.
    if [ "$IS" != "$(toml "refs/tags/$LAST^{commit}")" ] || [ "$PUBLISHER_COPY_MATCHES" = 1 ]; then
      die "$CH → $TAG is on main already, in ${REV:0:9}, whose publish.toml is not main's any more. The publisher's gate holds a tag there to its own copy, so once the copy has main's file this one never passes. Do not change the copy back. Land a change of spacing in channels.json, and house tags that commit: $AFRESH. (If the promote moved a channel back, run it a second time with --back: only then does the tag state it, and the publisher refuses the first.)"
    fi
    echo "⚠ ${REV:0:9}, which house tags, has $LAST's publish.toml, and main's has changed since. The publisher takes the tag only while its copy is still $LAST's. If the copy has been changed already, land a change of spacing in channels.json and run this again."
  fi
fi
publisher_copy_check "$REV" "the promotion's tag" "$CMD --trailer 'Publisher-Copy-Matches: <why>'. Or release first (scripts/release.sh stops the same way) and promote after: its publish.toml is then the last release tag's" "--rev ${REV:0:12}" "$NOTE"

# The live tests (docs/live-tests.md): the unit suite and CI fake Docker,
# OpenClaw and the machines; these do not. Asked before CI, which may have to be waited for.
live_gate() {
  local rc=0
  command -v node >/dev/null 2>&1 || die "Can't check the live tests: node is not on PATH. Nothing changed."
  node scripts/live.mjs gate "$TAG" || rc=$?
  case "$rc" in
    0) ;;   # it has said so
    1) die "Live tests are due for $TAG (above): run them (node scripts/live.mjs run <name>), land docs/live-test-runs.md, then promote. To go on without them: $CMD --trailer 'Skip-Live-Tests: <why>'. Nothing changed." ;;
    *) die "Could not tell whether a live test is due for $TAG (node scripts/live.mjs gate $TAG, above: exit $rc). To go on without them: $CMD --trailer 'Skip-Live-Tests: <why>'. Nothing changed." ;;
  esac
}
# CI must have passed on the commit the tag names. It failed for eight days
# unseen (2026-09-28 → 10-06: tests that passed here broke on GitHub's
# runner), and a promote is where a release reaches strangers. It is the run
# for the push to main: a pull request's run on the same commit tests it
# merged into whatever its base was then (review, 2026-10-09). Still running:
# waited for, through the same listing and not `gh run watch`, which reads
# annotations a fine-grained token cannot (HTTP 403, audit #036).
ci_runs() { gh run list --repo "$1" --workflow ci.yml --commit "$2" --event push --branch main --limit 1 --json databaseId,status,conclusion -q '.[] | "\(.databaseId) \(.status) \(.conclusion)"'; }
ci_gate() {
  local how="Run it again, or go on without this check: $CMD --trailer 'Skip-CI: <why>'. Nothing changed." slug sha runs id st end
  slug="$(git remote get-url origin | sed -E 's#^(git@github\.com:|https://github\.com/)##; s#\.git$##')"
  grep -qE '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' <<<"$slug" || slug="${HATCHABOT_DEV_SLUG:-cksci/hatchabot-dev}"
  sha="$(git rev-parse -q --verify "refs/tags/$TAG^{commit}")" || die "No tag $TAG here after fetching origin's."
  end=$(( $(date +%s) + ${HATCHABOT_CI_WAIT_SECS:-2700} )); id=""
  while :; do
    # Once a run has been seen, one read that fails does not end the wait.
    runs="$(ci_runs "$slug" "$sha")" || { [ -n "$id" ] || die "Could not ask GitHub about CI for $TAG. $how"; runs="$id unread "; }
    [ -n "$runs" ] || die "${id:+CI run $id is no longer listed. }No CI run for $TAG (${sha:0:9}): was it pushed to main? $how"
    [ -n "$id" ] || case "$runs" in *" completed "*) ;; *) echo "CI for $TAG is still running: waiting for it…" ;; esac
    id="${runs%% *}"; st="${runs#* }"
    [ "${st%% *}" != completed ] || break
    [ "$(date +%s)" -lt "$end" ] || die "CI for $TAG is still running after $(( ${HATCHABOT_CI_WAIT_SECS:-2700} / 60 )) min: https://github.com/$slug/actions/runs/$id. Promote once it has passed. Nothing changed."
    sleep "${HATCHABOT_DISPATCH_POLL:-20}"
  done
  [ "$st" = "completed success" ] || die "CI failed on $TAG (${st#completed }): https://github.com/$slug/actions/runs/$id. $how"
  echo "✓ CI passed on $TAG"
}
# The public repo's CI on the release: on GitHub's runners, not the dev repo's,
# on a commit of its own. It failed there on every release for days with the
# dev repo's green and nothing looking (HB-0379). A run that failed stops the
# promote as the dev repo's does (owner, 2026-11-02: HB-0389). One still
# running, or that cannot be read, is only said: the release is out already.
public_ci() {
  local sha runs st
  # Asked of GitHub (commits/tags/<tag> it does not take), not of the remote "public", which a clone need not have.
  sha="$(gh api "repos/$PUB_SLUG/commits/$TAG" --jq .sha 2>/dev/null)" || sha=""
  grep -qE '^[0-9a-f]{40}$' <<<"$sha" || { echo "⚠ Could not read $TAG on $PUB_SLUG, so its CI was not looked at."; return 0; }
  runs="$(ci_runs "$PUB_SLUG" "$sha" 2>/dev/null)" || { echo "⚠ Could not read CI on $PUB_SLUG for $TAG."; return 0; }
  st="${runs#* }"
  case "$st" in
    "") echo "⚠ No CI run on $PUB_SLUG for $TAG (${sha:0:9}) to read." ;;
    "completed success") echo "✓ CI passed on $PUB_SLUG too" ;;
    completed*) die "CI failed on $PUB_SLUG for $TAG (${st#completed }): https://github.com/$PUB_SLUG/actions/runs/${runs%% *}. A test that fails only on GitHub's runners shows there and nowhere else. If the run was at fault and not the release, run it again there. To go on without this check: $CMD --trailer 'Skip-CI: <why>'. Nothing changed." ;;
    *) echo "⚠ CI is still running on $PUB_SLUG for $TAG: https://github.com/$PUB_SLUG/actions/runs/${runs%% *}" ;;
  esac
}
if [ -n "$FORWARD" ]; then
  [ -n "$NO_LIVE" ] || live_gate
  [ -n "$NO_CI" ] || { ci_gate; public_ci; }
fi
echo "• Once house has tagged it, the publisher copies channels.json to $PUB_SLUG on its next run, and promote-images.yml there moves the runtime image. Its runs come hours apart; to go sooner: gh workflow run publish.yml -R cksci/publisher"
