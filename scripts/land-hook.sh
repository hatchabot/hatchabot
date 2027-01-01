#!/usr/bin/env bash
# The `land` hook of house.toml: `house land` (docs/releasing.md, "Branches")
# runs it from the repo's root before it pushes anything, and pushes nothing
# when it fails. It asks here what would otherwise be found out after the
# commits have left this machine:
#   - CI's two gitleaks scans, when gitleaks is installed (CI runs them anyway);
#   - the privacy check, on the commits and the branch's name.
# It also names what of this change its own checks are made of (HB-0115).
# Run through bash, so a lost executable bit does not skip it.
#
# house says in the environment what it is about to push: HOUSE_LAND_BASE
# (main on GitHub), HOUSE_LAND_HEAD (the newest commit) and
# HOUSE_LAND_BRANCH (the branch it makes). Without one of them it is not
# known what to look at, so that is refused.
#
# Exit: 0 nothing found; 1 refused.
set -euo pipefail
unset CDPATH   # one of the caller's could take the next line to another checkout
cd "$(dirname "$0")/.."
die() { echo "✗ $1" >&2; exit 1; }
for v in HOUSE_LAND_BASE HOUSE_LAND_HEAD HOUSE_LAND_BRANCH; do
  [ -n "${!v:-}" ] || die "$v is not set. house land runs this (house.toml) and says there what it pushes: run that."
done
BASE="$HOUSE_LAND_BASE"; HEAD="$HOUSE_LAND_HEAD"

# CI's secrets job scans with gitleaks; its two scans run here first (HB-0852):
# a hit there cost a CI round, and the commits above the one it was in had to
# be made again. As the job runs them: the new commits, with the config from
# main (a change cannot loosen what it is judged by; with none there, this
# change's); then the tree as plain files in a folder with no config or ignore
# list, gitleaks' default rules, as the publisher's gate sees a release.
# Without gitleaks it is said and skipped: nothing merges before that job passes.
if command -v gitleaks >/dev/null; then
  SCAN="$(mktemp -d)"; trap 'rm -rf "$SCAN"' EXIT
  # The version CI's job pins (the V= of its step), read from the workflow so
  # the two cannot drift. Another one is said, not refused: the default rules
  # the tree scan uses change between versions, so this scan may not be CI's.
  GL_PIN="$({ git show "$HEAD:.github/workflows/ci.yml" 2>/dev/null || true; } | awk '/name: gitleaks on the new commits/ { on = 1 } on && match($0, /V=[0-9][0-9.]*/) { print substr($0, RSTART + 2, RLENGTH - 2); exit }')"
  GL_HAVE="$({ gitleaks version 2>/dev/null || true; } | awk 'NR == 1 { gsub(/[[:space:]]/, ""); print }')"; GL_HAVE="${GL_HAVE#v}"
  if [ -z "$GL_PIN" ]; then
    echo "• CI's gitleaks version was not found in .github/workflows/ci.yml (the V= of its step \"gitleaks on the new commits\"), so this gitleaks (${GL_HAVE:-its version unknown}) was not checked against it."
  elif [ "$GL_HAVE" != "$GL_PIN" ]; then
    echo "• gitleaks here is ${GL_HAVE:-of a version it does not say}, but CI's secrets job runs $GL_PIN (.github/workflows/ci.yml): their default rules can differ, so the tree may pass here and not there, or the other way. Install gitleaks $GL_PIN to scan as CI does."
  fi
  printf '%s\n' '{{- range . }}{{ .File }}:{{ .StartLine }}: {{ .RuleID }}{{ if .Commit }} (commit {{ printf "%.12s" .Commit }}){{ end }}' '{{ end -}}' > "$SCAN/found.tmpl"
  CFG=()
  if git show "$BASE:.gitleaks.toml" > "$SCAN/gitleaks.toml" 2>/dev/null || git show "$HEAD:.gitleaks.toml" > "$SCAN/gitleaks.toml" 2>/dev/null; then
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
  env -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML gitleaks git --log-opts="$BASE..$HEAD" ${CFG[@]+"${CFG[@]}"} --redact --no-banner --exit-code 3 \
    --report-format template --report-template "$SCAN/found.tmpl" --report-path "$SCAN/commits.txt" >"$SCAN/commits.log" 2>&1 || RC=$?
  scanned "the new commits" "$RC" "$SCAN/commits.log" "$SCAN/commits.txt"
  mkdir -p "$SCAN/dir/tree"
  git archive "$HEAD" | tar -x -C "$SCAN/dir/tree"
  RC=0
  (cd "$SCAN/dir" && env -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML gitleaks dir . --redact --no-banner --exit-code 3 \
    --report-format template --report-template "$SCAN/found.tmpl" --report-path "$SCAN/tree.txt") >"$SCAN/tree.log" 2>&1 || RC=$?
  scanned "the tree (gitleaks' default rules)" "$RC" "$SCAN/tree.log" "$SCAN/tree.txt"
  echo "✓ gitleaks: nothing in the new commits or the tree, as CI's secrets job scans them"
else
  echo "• gitleaks is not installed, so the secrets scan CI runs was skipped here (CI still runs it)."
fi

# The privacy check, told what git would tell a pre-push hook of this push: a
# new branch at the newest commit. Asked here whether or not this clone has
# the hook (`--install-hook`); where it has, git runs it again on the push.
[ -f scripts/privacy-check.mjs ] || die "scripts/privacy-check.mjs is missing from this checkout, so the privacy check cannot run and nothing was pushed."
command -v node >/dev/null || die "node is not on PATH, so the privacy check cannot run and nothing was pushed."
RC=0
printf 'refs/heads/main %s refs/heads/%s %s\n' "$HEAD" "$HOUSE_LAND_BRANCH" 0000000000000000000000000000000000000000 \
  | node scripts/privacy-check.mjs --pre-push origin "$(git remote get-url origin)" || RC=$?
case "$RC" in
  0) ;;
  1) die "The privacy check found a private value (above), so nothing was pushed. Take it out of the commit that added it, and land again." ;;
  3) die "The privacy check could not read everything it needs (above), so nothing was pushed. Fix that, and land again." ;;
  *) die "The privacy check stopped (exit $RC): its reason is above. Nothing was pushed." ;;
esac

# A pull request is judged by its own version of the checks, so one that drops or
# loosens a check passes it. Said, not refused (the owner, 2026-12-29).
JUDGES="$(git diff --name-only "$BASE" "$HEAD" -- .github/workflows house.toml scripts/land-hook.sh scripts/kit_checks.py kit-checks.toml .gitleaks.toml)"
if [ -n "$JUDGES" ]; then
  echo "• This change is judged by its own version of these, so read what it does to them:"
  sed 's/^/    /' <<<"$JUDGES"
fi
