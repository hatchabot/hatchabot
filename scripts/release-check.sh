#!/usr/bin/env bash
# May this commit be released as this version? scripts/release.sh runs it
# in the private dev repo before tagging, and the public repo's release
# workflow runs it (--tagged) on the tag the publisher pushed
# (.github/workflows/release.yml; docs/releasing.md):
#
#   scripts/release-check.sh <X.Y.Z> [--commit <sha>] [--repo owner/name] [--notes <file>] [--wait-ci] [--public <remote>]
#   scripts/release-check.sh <X.Y.Z> --tagged [--repo owner/name] [--notes <file>] [--wait-ci]
#
# Before tagging, it refuses unless:
#   - the commit is origin/main's head, or (with --commit) a commit on main;
#   - package.json at that commit says X.Y.Z, and CHANGELOG.md there has a
#     `## [X.Y.Z]` section with something in it (--notes writes the section);
#   - no "Fixed in" of the playbook there added or changed since the last
#     release tag still says a fix is unreleased (scripts/fixed-in.mjs X.Y.Z
#     fills them in the version commit; HB-1925), unless the commit is from
#     before that rule (it has no scripts/fixed-in.mjs) or X.Y.Z is a pre-release;
#   - the CI run for the push to main of that commit (ci.yml, event push,
#     branch main) concluded success — a pull request's run does not count;
#     one still running is waited for with --wait-ci, refused without;
#   - the tag vX.Y.Z does not exist on origin, nor (with --public) on that
#     remote: the public repo, where a tag name is used once for good;
#   - (with --public) channels.json at that commit names no channel an
#     older release than the public repo's main or origin's main does: the
#     publisher publishes the tag's whole tree, so it would move the channel
#     (and the image :stable) back.
# With --tagged (the public repo's release workflow), the tag vX.Y.Z must
# exist on origin and name a commit on main, and that commit is the one
# checked. CI is asked only with --wait-ci, which then checks and waits: the
# run for the commit's push to main in --repo (the public repo, where the
# publisher pushed the release commit to main and ci.yml ran on it; the dev
# repo is private and another owner's, so the workflow's token cannot read
# its runs). It fails closed then: no gh, no answer, no run, or a run that
# did not pass is a refusal. Without --wait-ci, CI is not asked. The release
# workflow runs it with --wait-ci since the public CI passed on v2.207.0
# (HB-1640; docs/releasing.md, "How CI gates a release").
# On success it prints version=, tag=, commit= and prerelease= for $GITHUB_OUTPUT.
# The publish job decides latest using the releases published at that point.
# Messages go to stderr. Exit 0 ok, 1 refused, 2 usage.
set -euo pipefail
die() { echo "✗ $1" >&2; exit "${2:-1}"; }
say() { echo "$*" >&2; }

VERSION=""; COMMIT=""; REPO=""; NOTES=""; WAIT=0; TAGGED=0; PUBLIC=""
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) COMMIT="${2:-}"; shift 2 ;;
    --tagged) TAGGED=1; shift ;;
    --public) PUBLIC="${2:-}"; shift 2 ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --notes) NOTES="${2:-}"; shift 2 ;;
    --wait-ci) WAIT=1; shift ;;
    -*) die "unknown option $1" 2 ;;
    *) [ -z "$VERSION" ] || die "one version only" 2; VERSION="${1#v}"; shift ;;
  esac
done
[ -n "$VERSION" ] || die "usage: release-check.sh <X.Y.Z> [--commit <sha>] [--repo owner/name] [--notes <file>] [--wait-ci] [--public <remote>] | <X.Y.Z> --tagged [--repo owner/name] [--notes <file>] [--wait-ci]" 2
[ "$TAGGED" = 0 ] || [ -z "$COMMIT$PUBLIC" ] || die "--tagged checks the tag's own commit: no --commit or --public with it" 2
echo "$VERSION" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$' || die "\"$VERSION\" is not a version (X.Y.Z, or X.Y.Z-rc.N)." 2
TAG="v$VERSION"
if [ -z "$REPO" ]; then
  REPO="$(git remote get-url origin 2>/dev/null | sed -E 's#^(git@github\.com:|https://github\.com/)##; s#\.git$##')"
  echo "$REPO" | grep -qE '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || REPO="${HATCHABOT_SLUG:-hatchabot/hatchabot}"
fi

git fetch -q --no-tags origin +refs/heads/main:refs/remotes/origin/main || die "Could not fetch main from origin."
MAIN="$(git rev-parse refs/remotes/origin/main)"
if [ "$TAGGED" = 1 ]; then
  git fetch -q --no-tags origin "+refs/tags/$TAG:refs/tags/$TAG" 2>/dev/null || die "The tag $TAG is not on origin."
  SHA="$(git rev-parse -q --verify "refs/tags/$TAG^{commit}")" || die "The tag $TAG names no commit."
  git merge-base --is-ancestor "$SHA" "$MAIN" || die "The tag $TAG names ${SHA:0:9}, which is not on main."
elif [ -z "$COMMIT" ]; then
  SHA="$MAIN"
else
  echo "$COMMIT" | grep -qE '^[0-9a-f]{7,40}$' || die "--commit must be a commit sha."
  SHA="$(git rev-parse -q --verify "$COMMIT^{commit}" 2>/dev/null)" || die "No commit $COMMIT here (is it on main?)."
  git merge-base --is-ancestor "$SHA" "$MAIN" || die "$COMMIT is not on main — a release is made only from a commit on main."
fi

# Each file read whole into a temp file first: a reader that stops early
# (awk's exit, grep -q, sed -n 1p) left git show writing into a closed pipe,
# and with pipefail its SIGPIPE ended this script without a word on a real
# CHANGELOG, too big for the pipe buffer (the first dry run, 2026-10-10).
AT="$(mktemp -d)"; trap 'rm -rf "$AT"' EXIT
git show "$SHA:package.json" > "$AT/package.json" 2>/dev/null || die "No package.json at ${SHA:0:9}."
git show "$SHA:CHANGELOG.md" > "$AT/CHANGELOG.md" 2>/dev/null || die "No CHANGELOG.md at ${SHA:0:9}."
HAS="$(sed -nE 's/^  "version": "([^"]+)".*/\1/p' "$AT/package.json" | sed -n 1p)"
[ "$HAS" = "$VERSION" ] || die "package.json at ${SHA:0:9} says ${HAS:-nothing}, not $VERSION — commit the version bump and land it first."
SECTION="$(awk -v v="$VERSION" '
  index($0, "## [" v "]") == 1 { f = 1; next }
  f && /^## / { exit }
  f { print }' "$AT/CHANGELOG.md")"
grep -qF "## [$VERSION]" "$AT/CHANGELOG.md" || die "CHANGELOG.md at ${SHA:0:9} has no \"## [$VERSION]\" section."
[ -n "$(printf '%s' "$SECTION" | tr -d '[:space:]')" ] || die "The CHANGELOG section for $VERSION is empty."
if [ -n "$NOTES" ]; then printf '%s\n' "$SECTION" | sed -e '/./,$!d' > "$NOTES"; fi

# The agents' browser (docker/Dockerfile.browser): a machine builds its image
# once, with the Chromium of that day, and builds again only when the file
# changes. So the file's CHROMIUM_REFRESH date is moved now and then, and a
# release whose date is over 14 days old is refused: machines would keep a
# Chromium with known holes for reading pages anyone wrote (HB-0677).
# Not for a tag already made (--tagged): that one is checked, not chosen.
# A tree without the file or the line has no browser image to refresh.
# The playbook's "Fixed in" (HB-1925): a fix written up as unreleased
# (`— (unreleased, HB-NNNN)`) since the last release tag is in this commit, so
# this release ships it, and the version commit names the release in its
# place: scripts/fixed-in.mjs X.Y.Z fills them when it is made
# (docs/releasing.md, "Cutting a release"). Markers the last tag already had
# are older than the rule and are not judged here. A commit from before the
# rule (no scripts/fixed-in.mjs in its tree: v2.210.0's, say, picked with
# --commit from a newer checkout) is tagged as it was made, and so is a
# pre-release (X.Y.Z-rc.N): the release it leads to names them. A tag already made
# (--tagged) is checked, not chosen. Messages to stderr: stdout is the
# workflow's outputs.
if [ "$TAGGED" = 0 ]; then
  FILLER="$(dirname "$0")/fixed-in.mjs"
  IS_PRE=0; case "$VERSION" in *-*) IS_PRE=1 ;; esac
  if [ "$IS_PRE" = 1 ]; then
    echo "· $TAG is a pre-release: the playbook's \"Fixed in\" lines are named by the release it leads to, not judged here." >&2
  elif ! git cat-file -e "$SHA:scripts/fixed-in.mjs" 2>/dev/null; then
    echo "· ${SHA:0:9} is from before the playbook's release markers (it has no scripts/fixed-in.mjs): its \"Fixed in\" lines are not judged." >&2
  else
    [ -f "$FILLER" ] || die "No scripts/fixed-in.mjs beside release-check.sh: run it from a whole checkout."
    MARKS_RC=0; node "$FILLER" --check --new-only --rev "$SHA" --version "$VERSION" >&2 || MARKS_RC=$?
    case "$MARKS_RC" in
      0) ;;
      1) die "The playbook at ${SHA:0:9} still says the fixes added since the last release (above) are unreleased, and $TAG would ship them: run node scripts/fixed-in.mjs $VERSION, land it, and release that." ;;
      *) die "Could not judge the playbook's \"Fixed in\" lines at ${SHA:0:9} (above)." ;;
    esac
  fi
fi

if [ "$TAGGED" = 0 ] && git show "$SHA:docker/Dockerfile.browser" > "$AT/Dockerfile.browser" 2>/dev/null; then
  REFRESH="$(sed -nE 's/^ARG CHROMIUM_REFRESH=([0-9]{4}-[0-9]{2}-[0-9]{2})[[:space:]]*$/\1/p' "$AT/Dockerfile.browser" | sed -n 1p)"
  if [ -n "$REFRESH" ]; then
    # GNU date, then BSD's (macOS); HATCHABOT_RELEASE_TODAY is the tests' clock.
    TODAY="${HATCHABOT_RELEASE_TODAY:-$(date -u +%Y-%m-%d)}"
    LIMIT="$(date -u -d "$TODAY 14 days ago" +%Y-%m-%d 2>/dev/null || date -u -j -v-14d -f %Y-%m-%d "$TODAY" +%Y-%m-%d)"
    if [ "$REFRESH" \< "$LIMIT" ]; then
      die "The agents' browser was last refreshed on $REFRESH, over 14 days ago: set CHROMIUM_REFRESH in docker/Dockerfile.browser to today, land it, and release that."
    fi
  fi
fi

# ci_passed: the CI run for the push to main of $SHA in $REPO concluded
# success. Waited for (to appear, then to finish) with --wait-ci; refused
# otherwise, and whenever GitHub cannot tell. With --tagged it runs only
# with --wait-ci (above).
ci_passed() {
  # The run for the push to main, as promote-hook.sh reads it: a pull request's run
  # on the same commit tested it merged onto whatever its base was then.
  command -v gh >/dev/null 2>&1 || die "Can't check CI: the gh command is not installed."
  local RUN ID ST CONCLUSION APPEAR_END WAIT_END appear=${HATCHABOT_CI_APPEAR_SECS:-180}
  APPEAR_END=$(( $(date +%s) + appear ))
  read_ci() {
    local deadline="$1" left head rc=0
    left=$(( deadline - $(date +%s) ))
    [ "$left" -gt 0 ] || return 1
    # Node is available on both release hosts. Bound the whole gh command,
    # including its network requests, even on machines without GNU timeout.
    RUN="$(node -e '
      const {spawnSync} = require("node:child_process");
      const [seconds, ...args] = process.argv.slice(1);
      const run = spawnSync("gh", args, {stdio: "inherit", timeout: Number(seconds) * 1000, killSignal: "SIGKILL"});
      process.exit(run.error?.code === "ETIMEDOUT" ? 124 : (run.status ?? 1));
    ' "$left" run list --repo "$REPO" --workflow ci.yml --commit "$SHA" --event push --branch main --limit 1 \
      --json databaseId,headSha,status,conclusion --jq 'if length == 0 then "missing" else .[0] | "\(.databaseId) \(.headSha) \(.status) \(.conclusion // "")" end')" || rc=$?
    [ "$rc" != 124 ] && [ "$(date +%s)" -le "$deadline" ] || return 1
    [ "$rc" = 0 ] || die "Could not ask GitHub about CI for ${SHA:0:9}."
    [ "$RUN" != missing ] || return 0
    read -r ID head ST CONCLUSION <<< "$RUN"
    # A missing run is an empty list. An empty or unusable answer cannot
    # vouch for this commit, including when it arrives on a later poll.
    if [[ ! "$ID" =~ ^[0-9]+$ || "$head" != "$SHA" ]]; then
      die "Could not verify GitHub's CI answer for ${SHA:0:9}."
    fi
    case "$ST" in
      queued|in_progress|pending|waiting|requested) ;;
      completed) [ -n "$CONCLUSION" ] || die "GitHub returned no CI conclusion for ${SHA:0:9}." ;;
      *) die "Could not verify GitHub's CI answer for ${SHA:0:9} (unknown status)." ;;
    esac
  }
  # Both waits have a deadline. The last sleep may be shorter than a
  # normal poll, and the API request itself can take the answer past it.
  poll_ci() {
    local deadline="$1" interval="$2" remaining
    remaining=$(( deadline - $(date +%s) ))
    [ "$remaining" -gt 0 ] || return 1
    sleep "$(awk -v poll="$interval" -v left="$remaining" 'BEGIN { print (poll < left ? poll : left) }')" || die "Could not wait for CI."
    read_ci "$deadline"
  }
  appearance_timeout() { die "No CI run for the push to main of ${SHA:0:9} was confirmed within $appear seconds."; }
  read_ci "$APPEAR_END" || appearance_timeout
  # Right after a pull request merges, GitHub takes a few seconds to list the
  # push's run (the first v2.159.1 release stopped here, 2026-10-10): with
  # --wait-ci, give it up to HATCHABOT_CI_APPEAR_SECS (180) to appear.
  if [ "$RUN" = missing ] && [ "$WAIT" = 1 ]; then
    say "No CI run listed yet for ${SHA:0:9} — waiting for it to appear…"
    while [ "$RUN" = missing ]; do
      poll_ci "$APPEAR_END" "${HATCHABOT_DISPATCH_POLL:-10}" || appearance_timeout
    done
  fi
  [ "$RUN" != missing ] || die "No CI run for the push to main of ${SHA:0:9} — has it landed on main?"
  if [ "$ST" != completed ]; then
    [ "$WAIT" = 1 ] || die "CI for ${SHA:0:9} is still running: https://github.com/$REPO/actions/runs/$ID — release once it has passed."
    say "CI for ${SHA:0:9} is still running — waiting for it…"
    # Polled through the same listing, not `gh run watch`: that reads the
    # check-run annotations, which a fine-grained token cannot (HTTP 403), so
    # it exited 1 and every run still going read as "CI failed" (v2.166.0 and
    # v2.166.1, 2026-10-23/24).
    WAIT_END=$(( $(date +%s) + ${HATCHABOT_CI_WAIT_SECS:-2700} ))
    while [ "$ST" != completed ]; do
      poll_ci "$WAIT_END" "${HATCHABOT_DISPATCH_POLL:-20}" \
        || die "No CI completion for ${SHA:0:9} was confirmed within ${HATCHABOT_CI_WAIT_SECS:-2700} seconds: https://github.com/$REPO/actions/runs/$ID — release once it has passed."
      [ "$RUN" != missing ] || die "CI run $ID for ${SHA:0:9} is no longer listed: https://github.com/$REPO/actions/runs/$ID"
    done
  fi
  [ "$CONCLUSION" = success ] || die "CI failed on ${SHA:0:9} ($CONCLUSION): https://github.com/$REPO/actions/runs/$ID"
}

if [ "$TAGGED" = 1 ]; then
  if [ "$WAIT" = 1 ]; then
    ci_passed
    say "✓ $TAG: ${SHA:0:9} is on main, package.json and CHANGELOG say $VERSION, CI passed on $REPO"
  else
    say "✓ $TAG: ${SHA:0:9} is on main, package.json and CHANGELOG say $VERSION (CI not asked: --wait-ci asks it)"
  fi
else
  ORIGIN_TAG="$(git ls-remote --tags origin "refs/tags/$TAG")" || die "Could not read origin's tags."
  [ -z "$ORIGIN_TAG" ] || die "The tag $TAG already exists — a version is released once. Make a new patch version."
  if [ -n "$PUBLIC" ]; then
    P="$(git ls-remote --tags "$PUBLIC" "refs/tags/$TAG")" || die "Could not read the public repo's tags ($PUBLIC)."
    [ -z "$P" ] || die "The tag $TAG already exists on the public repo — a version is released once. Make a new patch version."
    # The release commit is the tag's whole tree, channels.json and all: a
    # commit from before a promote put the channel back an hour later
    # (audit, 2026-10-20). Against origin's main too: a promote landed
    # there may not have reached the public repo yet.
    git fetch -q --no-tags "$PUBLIC" +refs/heads/main:refs/hatchabot-check/public-main 2>/dev/null \
      || die "Could not fetch main from the public repo ($PUBLIC)."
    if git show "$SHA:channels.json" > "$AT/channels.json" 2>/dev/null; then
      chan() { sed -nE "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"v([^\"]+)\".*/\1/p" "$2" | sed -n 1p; }
      for REF in refs/hatchabot-check/public-main "$MAIN"; do
        git show "$REF:channels.json" > "$AT/there.json" 2>/dev/null || continue
        WHERE="origin's main"; [ "$REF" = "$MAIN" ] || WHERE="the public repo's main"
        for CH in stable beta; do
          A="$(chan "$CH" "$AT/channels.json")"; B="$(chan "$CH" "$AT/there.json")"
          [ -n "$A" ] && [ -n "$B" ] && [ "$A" != "$B" ] || continue
          [ "$(printf '%s\n%s\n' "$A" "$B" | sed 's/-/~/' | sort -V | tail -1 | sed 's/~/-/')" != "$A" ] || continue
          # The commit has the promote (a rollback, as origin's main has it):
          # only the publisher's fast lane has not carried it yet.
          if [ "$REF" != "$MAIN" ] && git show "$MAIN:channels.json" 2>/dev/null | cmp -s - "$AT/channels.json"; then
            die "channels.json at ${SHA:0:9} says $CH → v$A, as origin's main does, but the public repo's main still says v$B: that promote is waiting for the publisher's fast lane, and this release would get there first. Release once the public repo says v$A (to go sooner: gh workflow run publish.yml -R cksci/publisher)."
          fi
          die "channels.json at ${SHA:0:9} says $CH → v$A, but $WHERE says v$B: publishing it would move $CH back. Release a commit that has the promote in it."
        done
      done
    fi
    git update-ref -d refs/hatchabot-check/public-main 2>/dev/null || true
  fi

  ci_passed
  say "✓ $TAG: ${SHA:0:9} is on main, package.json and CHANGELOG say $VERSION, CI passed, the tag is free"
fi

PRE=false; case "$VERSION" in *-*) PRE=true ;; esac
printf 'version=%s\ntag=%s\ncommit=%s\nprerelease=%s\n' "$VERSION" "$TAG" "$SHA" "$PRE"
