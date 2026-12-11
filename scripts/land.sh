#!/usr/bin/env bash
# Land this clone's new commits on main through a pull request, in the
# private dev repo (origin; docs/releasing.md): every change passes CI —
# test, ui, secrets, upgrade, and the publish kit's kit-checks (known
# vulnerable pins, unsafe code patterns) — whoever or whatever made it. This
# pushes the commits as a branch, opens the pull request, and has it
# rebase-merged at the checked head SHA. It then brings local main to what
# landed. Work not yet committed is left as it was. Before it pushes, it
# runs CI's gitleaks scans when gitleaks is installed, and a hit refuses.
#
# --no-wait opens the pull request and leaves local main in place. With a
# required-check rule it inspects checks once. A failed check closes the
# pull request and deletes its branch if the head still matches (exit 1).
# An open PR exits 3. Merge queues are unsupported.
#
#   scripts/land.sh [--no-wait] [--timeout <minutes>] [--footer <text>]
#
# Exit: 0 landed or nothing to land; 1 a confirmed closure or push / merge
# failure; 2 refused before pushing; 3 waiting ended or closure failed.
# HATCHABOT_LAND_DIRECT=1 pushes straight to main instead — only for a
# remote with no such rule (the script tests' throwaway remote).
set -euo pipefail
cd "$(dirname "$0")/.."
die() { echo "✗ $1" >&2; exit "${2:-2}"; }
WAIT=1; TIMEOUT=45; FOOTER=""
while [ $# -gt 0 ]; do
  case "$1" in
    --help) sed -n '/^# --no-wait /,/^# Exit:/ { /^# Exit:/!s/^# *//p; }' scripts/land.sh; exit 0 ;;
    --no-wait) WAIT=0; shift ;;
    --timeout) TIMEOUT="$2"; shift 2 ;;
    --footer) FOOTER="$2"; shift 2 ;;
    *) die "unknown option $1 (scripts/land.sh [--no-wait] [--timeout <minutes>] [--footer <text>])" ;;
  esac
done

[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || die "Run it on main (this is $(git rev-parse --abbrev-ref HEAD))."
git fetch -q origin main
AHEAD="$(git rev-list --count origin/main..HEAD)"
BEHIND="$(git rev-list --count HEAD..origin/main)"
[ "$AHEAD" -gt 0 ] || { echo "Nothing to land: main is origin/main."; exit 0; }
[ "$BEHIND" = 0 ] || die "main moved on by $BEHIND commit(s) — git pull --rebase first, then land."
# GitHub refuses to rebase-merge a pull request this long ("This branch can't
# be rebased"), and turns its auto-merge off: 106 commits failed, 53 landed
# (2026-10-10). Land the first part, then the rest.
[ "$AHEAD" -le 100 ] || die "$AHEAD commits are more than GitHub rebase-merges at once (100): land the first part (git reset to an earlier commit, land, then cherry-pick the rest)."

# CI's secrets job scans with gitleaks; its two scans run here first, before
# anything is pushed (HB-0852): a hit there cost a CI round, and the commits
# above the one it was in had to be made again. As the job runs them: the new
# commits, with the config from origin/main (a change cannot loosen what it is
# judged by; with none there, this change's); then the tree as plain files in
# a folder with no config or ignore list, gitleaks' default rules, as the
# publisher's gate sees a release. Without gitleaks it is said and skipped.
if command -v gitleaks >/dev/null; then
  SCAN="$(mktemp -d)"; trap 'rm -rf "$SCAN"' EXIT
  # The version CI's job pins (the V= of its step), read from the workflow so
  # the two cannot drift. Another one is said, not refused: the default rules
  # the tree scan uses change between versions, so this scan may not be CI's.
  GL_PIN="$({ git show HEAD:.github/workflows/ci.yml 2>/dev/null || true; } | awk '/name: gitleaks on the new commits/ { on = 1 } on && match($0, /V=[0-9][0-9.]*/) { print substr($0, RSTART + 2, RLENGTH - 2); exit }')"
  GL_HAVE="$({ gitleaks version 2>/dev/null || true; } | awk 'NR == 1 { gsub(/[[:space:]]/, ""); print }')"; GL_HAVE="${GL_HAVE#v}"
  if [ -z "$GL_PIN" ]; then
    echo "• CI's gitleaks version was not found in .github/workflows/ci.yml (the V= of its step \"gitleaks on the new commits\"), so this gitleaks (${GL_HAVE:-its version unknown}) was not checked against it."
  elif [ "$GL_HAVE" != "$GL_PIN" ]; then
    echo "• gitleaks here is ${GL_HAVE:-of a version it does not say}, but CI's secrets job runs $GL_PIN (.github/workflows/ci.yml): their default rules can differ, so the tree may pass here and not there, or the other way. Install gitleaks $GL_PIN to scan as CI does."
  fi
  printf '%s\n' '{{- range . }}{{ .File }}:{{ .StartLine }}: {{ .RuleID }}{{ if .Commit }} (commit {{ printf "%.12s" .Commit }}){{ end }}' '{{ end -}}' > "$SCAN/found.tmpl"
  CFG=()
  if git show origin/main:.gitleaks.toml > "$SCAN/gitleaks.toml" 2>/dev/null || git show HEAD:.gitleaks.toml > "$SCAN/gitleaks.toml" 2>/dev/null; then
    CFG=(--config "$SCAN/gitleaks.toml")
  fi
  scanned() {   # scanned WHAT EXIT LOG REPORT: 3 is a hit; any other failure is a scan that did not run
    [ "$2" = 0 ] && return 0
    [ "$2" = 3 ] || die "gitleaks could not scan $1, so nothing was pushed: $(tail -n 3 "$3" | sed $'s/\033\\[[0-9;]*m//g' | tr '\n' ' ')(update gitleaks, or uninstall it to land without the scan)."
    die "gitleaks found what CI's secrets job will refuse, in $1, so nothing was pushed:
$(sed 's#^tree/##; s/^/  /' "$4")
Change the value (a made-up one must not look like a key either), commit, and land again."
  }
  RC=0
  # Never a config of one's own from the environment: with neither main nor
  # this change holding one, the default rules, as for the tree.
  env -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML gitleaks git --log-opts="origin/main..HEAD" ${CFG[@]+"${CFG[@]}"} --redact --no-banner --exit-code 3 \
    --report-format template --report-template "$SCAN/found.tmpl" --report-path "$SCAN/commits.txt" >"$SCAN/commits.log" 2>&1 || RC=$?
  scanned "the new commits" "$RC" "$SCAN/commits.log" "$SCAN/commits.txt"
  mkdir -p "$SCAN/dir/tree"
  git archive HEAD | tar -x -C "$SCAN/dir/tree"
  RC=0
  (cd "$SCAN/dir" && env -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML gitleaks dir . --redact --no-banner --exit-code 3 \
    --report-format template --report-template "$SCAN/found.tmpl" --report-path "$SCAN/tree.txt") >"$SCAN/tree.log" 2>&1 || RC=$?
  scanned "the tree (gitleaks' default rules)" "$RC" "$SCAN/tree.log" "$SCAN/tree.txt"
  echo "✓ gitleaks: nothing in the new commits or the tree, as CI's secrets job scans them"
else
  echo "• gitleaks is not installed, so the secrets scan CI runs was skipped here (CI still runs it)."
fi

if [ "${HATCHABOT_LAND_DIRECT:-}" = 1 ]; then
  git push -q origin main || die "The push was refused." 1
  echo "✓ landed $AHEAD commit(s) on main (direct)"
  exit 0
fi

command -v gh >/dev/null || die "No gh command: install it and gh auth login."
SLUG="$(git remote get-url origin | sed -E 's#^(git@github\.com:|https://github\.com/)##; s#\.git$##')"
FIRST="$(git log -1 --format=%s "$(git rev-list --reverse origin/main..HEAD | sed -n 1p)")"
TITLE="$(git log -1 --format=%s)"
[ "$AHEAD" = 1 ] || TITLE="$FIRST (+$((AHEAD - 1)) more)"
BODY="$(git log --reverse --format='- %s' origin/main..HEAD)"
[ -z "$FOOTER" ] || BODY="$BODY

$FOOTER"
SHA="$(git rev-parse HEAD)"
BRANCH="land/$(date -u +%Y%m%d-%H%M%S)-$(git rev-parse --short HEAD)"

git push -q origin "$SHA:refs/heads/$BRANCH" || die "Could not push the branch $BRANCH." 1
URL="$(gh pr create --repo "$SLUG" --base main --head "$BRANCH" --title "$TITLE" --body "$BODY")" \
  || die "Could not open the pull request (the branch $BRANCH is pushed)." 1
URL="$(printf '%s\n' "$URL" | grep -oE 'https://[^ ]+/pull/[0-9]+' | tail -1)"
[ -n "$URL" ] || die "gh pr create gave no pull request address (the branch $BRANCH is pushed)." 1

PR_NUMBER="${URL##*/}"
# With no required checks (the dev repo), --no-wait just opens the PR.
if [ "$WAIT" = 0 ]; then
  REQUIRED="$(gh api "repos/$SLUG/rules/branches/main" --jq '[.[] | select(.type == "required_status_checks")] | length' 2>/dev/null || echo 0)"
  [ "${REQUIRED:-0}" != 0 ] || die "Nothing will merge $URL by itself. Once CI's test, ui, secrets, upgrade and kit-checks have passed: gh pr merge $URL --repo $SLUG --rebase --match-head-commit $SHA, then git pull --rebase." 3
else
  echo "→ $URL: merging it (rebase) here once every check has passed"
fi

# Read state and identity together, including the rebased commit once merged.
read_pr() {
  local view
  view="$(gh pr view "$URL" --repo "$SLUG" --json state,baseRefName,headRefOid,mergeCommit,autoMergeRequest \
    -q '[.state, .baseRefName, .headRefOid, (.mergeCommit.oid // "-"), (if .autoMergeRequest then "auto" else "noauto" end)] | join(" ")' 2>/dev/null)" || view=UNKNOWN
  read -r STATE BASE PR_HEAD MERGE_OID AUTO <<< "$view"
}
require_main_head() {
  [ "$BASE" = main ] || die "$URL targets ${BASE:-an unknown base}. Inspect the pull request before continuing." 3
  [ "$PR_HEAD" = "$SHA" ] || die "The head changed for $URL. Its branch was kept. Check the jobs on the new head." 3
}

# Git checks the lease on the server. Even a push made during cleanup survives.
delete_checked_branch() {
  local ref="refs/heads/$BRANCH" tip rc
  git push -q --force-with-lease="$ref:$SHA" origin ":$ref" 2>/dev/null && return 0
  tip="$(git ls-remote --exit-code origin "$ref")" || { rc=$?; [ "$rc" = 2 ]; return; }
  [ "${tip%%[[:space:]]*}" = "$SHA" ] || return 2
  return 1
}

fail() {
  local now closed_here=0 cleanup=0
  read_pr
  if [ "$STATE" = OPEN ]; then
    require_main_head
    gh pr close "$URL" --repo "$SLUG" >/dev/null 2>&1 && closed_here=1
    read_pr
  fi
  case "$STATE" in
    CLOSED)
      delete_checked_branch || cleanup=$?
      case "$cleanup" in
        0) die "$1 — the pull request is closed and its branch deleted; the commits stay on local main: fix, commit, and land again." 1 ;;
        2) # A push raced the close. Keep the new head available for review.
           if [ "$closed_here" = 1 ] && gh pr reopen "$URL" --repo "$SLUG" >/dev/null; then
             die "$1 — the head changed during closure. The PR was reopened and its branch kept." 3
           fi
           die "$1 — the head changed during closure. Inspect $URL to reopen it. Its branch was kept." 3 ;;
        *) die "$1 — the pull request is closed. Could not confirm cleanup of $BRANCH." 1 ;;
      esac ;;
    MERGED) die "$1 — but GitHub merged the pull request meanwhile ($URL): git pull --rebase, then fix it on main." 3 ;;
    OPEN) now="still open"; [ "$AUTO" != auto ] || now="$now, with auto-merge on: it can still merge by itself" ;;
    *) now="not confirmed closed (GitHub did not say)" ;;
  esac
  die "$1 — and closing the pull request failed: $URL is $now. Check its head before closing it: gh pr close $URL --repo $SLUG." 3
}
# Every check of the pushed commit: name, result, and (for a job) its workflow, tab-separated.
# The jobs of its Actions runs on this branch, and its commit statuses. Not `gh pr checks`: the
# check-runs API it reads needs a permission fine-grained personal tokens cannot have, and the
# everyday token is one (publish kit D8, 2026-10-17). A run not finished yet, or one whose jobs
# cannot be read, counts as pending; one that ended with no job is a failure (a broken workflow).
# A read that fails, and CI with no run yet, is a pending line, never nothing: with nothing from
# one source, the other's green alone passed the gate, and this script is the dev repo's only
# gate (review of an external audit, A01, 2026-10-22).
checks() {
  local id status workflow job jobs runs statuses
  runs="$(gh api "repos/$SLUG/actions/runs?branch=$BRANCH&head_sha=$SHA&per_page=100" \
      --jq '.workflow_runs | map(select(.event != "pull_request" or any(.pull_requests[]?; .number == '"$PR_NUMBER"'))) |
        group_by(if .event == "pull_request" then (.path | split("@")[0]) else .id end)[] |
        max_by(.run_number) |
        [(.id | tostring), .status, (if .event == "pull_request" then (.path | split("@")[0]) else ("other event: " + .name) end)] | @tsv' 2>/dev/null)" \
    || { printf 'Actions runs (unreadable)\tpending\n'; runs=""; }
  [ -n "$runs" ] || printf 'Actions runs (none yet)\tpending\n'
  printf '%s\n' "$runs" |
  while IFS="$(printf '\t')" read -r id status workflow; do
    [ -n "$id" ] || continue
    [ "$status" = completed ] || { printf '%s\tpending\n' "$workflow"; continue; }
    jobs="$(gh api "repos/$SLUG/actions/runs/$id/jobs?per_page=100" --jq '.jobs[] | [.name,
        (if .status != "completed" then "pending" elif .conclusion == "success" then "pass" elif .conclusion == "neutral" then "neutral"
         elif .conclusion == "skipped" then "skipping" elif .conclusion == "cancelled" then "cancel" else "fail" end)] | @tsv' 2>/dev/null)" \
      || { printf '%s\tpending\n' "$workflow"; continue; }
    if [ -n "$jobs" ]; then
      while IFS= read -r job; do printf '%s\t%s\n' "$job" "$workflow"; done <<< "$jobs"
    else
      printf '%s\tfail\n' "$workflow"
    fi
  done
  statuses="$(gh api "repos/$SLUG/commits/$SHA/status" --jq '.statuses[] | [.context,
      (if .state == "success" then "pass" elif .state == "pending" then "pending" else "fail" end)] | @tsv' 2>/dev/null)" \
    || { printf 'commit statuses (unreadable)\tpending\n'; return 0; }
  [ -z "$statuses" ] || printf '%s\n' "$statuses"
}
END=$(( $(date +%s) + TIMEOUT * 60 ))
MERGE_SENT=0
while :; do
  read_pr
  case "$STATE" in
    MERGED) break ;;
    OPEN) require_main_head ;;
    CLOSED) die "The pull request was closed without merging: $URL" 1 ;;
  esac
  if [ "$MERGE_SENT" = 1 ]; then
    [ "$(date +%s)" -lt "$END" ] || die "GitHub accepted the merge of $URL. Check its merge commit on origin/main before continuing." 3
    sleep "${HATCHABOT_LAND_POLL_SECS:-20}"
    continue
  fi
  CHECKS="$(checks)"
  FAILED="$(printf '%s\n' "$CHECKS" | awk -F'\t' '$2 == "fail" || $2 == "cancel" { printf "%s, ", $1 }')"
  [ -z "$FAILED" ] || fail "Check(s) failed: ${FAILED%, } ($URL)"
  # Only a successful PR job from its own workflow satisfies a required check.
  # The private repo skips CI's public-only privacy job. Other reported checks
  # still block on failure, cancellation or a pending/unreadable answer.
  WAITING="$(printf '%s\n' "$CHECKS" | awk -F'\t' '
    BEGIN {
      split("test ui secrets upgrade", ci, " ")
      for (i in ci) required[".github/workflows/ci.yml", ci[i]] = "CI / " ci[i]
      required[".github/workflows/kit-checks.yml", "kit-checks"] = "kit-checks"
    }
    $2 == "pass" { delete required[$3, $1]; next }
    $2 != "skipping" && $2 != "neutral" { print $1 " (" $2 ")" }
    END { for (key in required) print required[key] " (no successful job)" }
  ')"
  if [ -z "$WAITING" ] && [ "$STATE" = OPEN ]; then
    [ "$WAIT" = 1 ] || die "Nothing will merge $URL by itself. Its checks passed: gh pr merge $URL --repo $SLUG --rebase --match-head-commit $SHA, then git pull --rebase." 3
    # A rule can require only a subset of these jobs. Asking GitHub for a
    # deferred merge could let a different head land after a later approval.
    read_pr
    case "$STATE" in
      MERGED) break ;;
      OPEN) require_main_head ;;
      *) die "Could not confirm $URL is open against main. Check its state before retrying." 3 ;;
    esac
    if gh pr merge "$URL" --repo "$SLUG" --rebase --match-head-commit "$SHA" >/dev/null; then
      # Confirm immediately, even at the deadline. Never submit the merge twice.
      MERGE_SENT=1
      continue
    fi
    read_pr
    [ "$STATE" != MERGED ] || break
    die "Every check passed for ${SHA:0:9} but the merge failed: $URL. Check the head and outstanding approvals before retrying." 1
  fi
  if [ "$WAIT" = 0 ] || [ "$(date +%s)" -ge "$END" ]; then
    die "Still waiting for $URL:
${WAITING:-Waiting for GitHub to confirm the pull request state.}
Once every expected check has passed: gh pr merge $URL --repo $SLUG --rebase --match-head-commit $SHA, then git pull --rebase." 3
  fi
  sleep "${HATCHABOT_LAND_POLL_SECS:-20}"
done
# A rebase merge has a new commit ID, and main may already be ahead of it.
require_main_head
git fetch -q origin +refs/heads/main:refs/remotes/origin/main || die "Could not fetch origin/main to confirm the merge of $URL." 3
[[ "$MERGE_OID" =~ ^[0-9a-f]{40}$ ]] && git merge-base --is-ancestor "$MERGE_OID" origin/main \
  || die "Could not confirm the merge commit of $URL on origin/main. Inspect the merged PR and its base." 3
delete_checked_branch || echo "• Kept $BRANCH: its head changed or Git could not confirm cleanup." >&2
git rebase -q --autostash origin/main
echo "✓ landed $AHEAD commit(s): $URL"
