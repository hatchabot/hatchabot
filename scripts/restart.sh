#!/usr/bin/env bash
# Restart the Hatchabot control plane, whichever service manager runs it.
# Put release-specific upgrade work in scripts/upgrade-step.sh in the target tree.
#   ./scripts/restart.sh
set -euo pipefail
[ -x "$(dirname "$0")/../.node/bin/node" ] && PATH="$(cd "$(dirname "$0")/.." && pwd)/.node/bin:$PATH" && export PATH  # a bundle install's own Node (install.sh)
cd "$(dirname "$0")/.."
# How the service reads .env, its port, and the note a rollback leaves it:
# scripts/service-env.sh, the one copy (HB-1634), beside this one as this
# tree's release has it, read before anything is restarted.
if [ -r scripts/service-env.sh ] && . scripts/service-env.sh && declare -F service_env_end >/dev/null; then :
else
  echo "✗ $PWD/scripts/service-env.sh could not be read, so nothing was restarted. Put this release's scripts/ folder back whole, then try again." >&2
  exit 1
fi

# npm may live off the non-interactive PATH (macOS launchd/ssh quirk).
command -v npm >/dev/null 2>&1 || PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

# HATCHABOT_RESTART_PROBE=1: restarts nothing, and asks once whether the
# service serves the release in this tree (0) or not (1): its page names the
# version in package.json, as the deploy's serving_wait asks. upgrade.sh asks
# it before restarting again a release put back whose restart back did not
# come up: one slow to start that came up since is left serving (kept_check,
# HB-1456).
PROBE_ONLY=0; [ -z "${HATCHABOT_RESTART_PROBE:-}" ] || PROBE_ONLY=1

if [ "$PROBE_ONLY" = 0 ]; then
# Self-heal "pulled but never installed": a dependency added upstream crashes
# the service on import with nothing on screen but a dead port (the Mac peer
# sat broken exactly this way, 2026-09-05).
./scripts/ensure-deps.sh --quiet

# upgrade.sh (including older drivers) runs this tree's restart on the way
# forward and back. Probes above bypass the step and all service-manager calls.
STEP="$(./scripts/upgrade-step.sh)" || { echo "Upgrade step failed. Trying the ordinary restart." >&2; STEP=""; }
if [ "$(uname -s)" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/com.hatchabot.control-plane.plist"
  if [ "$STEP" != bootstrapped ]; then
    launchctl unload -w "$PLIST" 2>/dev/null || true
    launchctl load -w "$PLIST"
  fi
else
  systemctl --user restart hatchabot
fi
fi

# Under an upgrade, its record (HATCHABOT_RESTART_RECORD, named by an
# upgrade.sh from v2.192.0 on) is told that the service manager has restarted
# the service: `started` onto the new release, or `back` onto the release gone
# back to (HATCHABOT_RESTART_BACK=1). A restart.sh that stopped before here
# (ensure-deps) says neither: the release it was to leave never stopped, so
# going back to it is no rollback to write down (left_ran in upgrade.sh, HB-0840).
said_restarted() {
  local rec="${HATCHABOT_RESTART_RECORD:-}" line=started
  [ -n "$rec" ] && [ -f "$rec" ] || return 0
  [ -z "${HATCHABOT_RESTART_BACK:-}" ] || line=back
  printf '%s\n' "$line" >> "$rec" 2>/dev/null || echo "Could not write \"$line\" in $rec (a full disk?), so a rollback from here may not be written down for the next start."
  return 0
}
[ "$PROBE_ONLY" = 1 ] || said_restarted


# onto_upgrade_target: whether this tree is the release the upgrade under way
# is going to, by its record, as an upgrade.sh of v2.178.0 to v2.191.0 writes
# it: `to <tag>` in .swapping in a bundle install, against BUNDLE.json's tag
# (its repair puts the previous release's back before it restarts), and in
# the record beside the upgrade's lock in a git one, against the tags on the
# commit checked out. No record, or none that says, is no restart onto it.
# A git install's record from an upgrade.sh of v2.171.0 and older says only
# `from <release>`: the tree is the one it goes to when it is not that release
# (only that upgrade's restart onto the new one runs this restart.sh), and a
# slow first start after upgrading straight from one wrote no note (HB-1455).
onto_upgrade_target() {
  local rec to from dir="${HATCHABOT_UPGRADE_DIR:-$PWD}"
  if [ -f BUNDLE.json ]; then rec=.swapping
  else rec="${XDG_STATE_HOME:-$HOME/.local/state}/hatchabot/upgrade-$(printf %s "$dir" | cksum | cut -d' ' -f1).from"; fi
  [ -f "$rec" ] || return 1
  to="$(sed -n 's/^to //p' "$rec" 2>/dev/null | sed -n 1p)"
  if [ -z "$to" ] && [ ! -f BUNDLE.json ]; then
    from="$(sed -n 's/^from //p' "$rec" 2>/dev/null | sed -n 1p)"
    [ -n "$from" ] && from="$(git rev-parse -q --verify "$from^{commit}" 2>/dev/null)" || return 1
    [ "$(git rev-parse -q --verify HEAD 2>/dev/null)" != "$from" ]; return
  fi
  [ -n "$to" ] || return 1
  if [ -f BUNDLE.json ]; then [ "$(sed -nE 's/.*"tag":"([^"]+)".*/\1/p' BUNDLE.json | sed -n 1p)" = "$to" ]
  else git tag --points-at HEAD 2>/dev/null | grep -qxF -- "$to"; fi
}

# Wait for it to answer, so "restarted" means "actually serving".
# .env (the unit's EnvironmentFile) is what the service runs with, read as
# the service reads it (env_named, above): by systemd's rules on Linux, where
# spaces around the = count (PORT = 9137, read only as PORT=, was probed on
# 8080 for a minute and reported down; audit, 2026-10-29) and a " # ..."
# after a value is part of it; sourced by bash on a Mac (launchd-plist.sh),
# where only NAME=value sets it; a name from before the rename too. Read by
# sed, a listener set under the AGENTCLAW_ names was asked over plain http on
# localhost (HB-1529).
env_named PORT HATCHABOT_TLS_CERT HATCHABOT_BIND HATCHABOT_PUBLIC_URL
[ -n "$ENV_READ" ] || [ ! -e .env ] || echo "⚠ Could not read .env as the service reads it (on Linux, with no node on this PATH, only plain NAME=value lines can be), so the service is asked for where it listens with none of its settings: http, port 8080, this machine."
PORT="$(service_port "$ENV_PORT")"
# The probe asks the listener itself, as the service is configured: https
# when it serves TLS natively (HATCHABOT_TLS_CERT), at its HATCHABOT_BIND
# address when that is one host. Probing plain http://localhost failed a
# healthy native-TLS or LAN-bound listener, and an upgrade rolled back for it.
# -k: this asks whether it is serving, not whether the certificate names
# 127.0.0.1 (it names the machine's real address; doctor checks that one).
SCHEME=http; [ -z "$ENV_HATCHABOT_TLS_CERT" ] || SCHEME=https
BIND="$ENV_HATCHABOT_BIND"
case "$BIND" in
  ""|0.0.0.0|::|"[::]"|localhost|127.0.0.1) PROBE_HOST=localhost ;;
  \[*) PROBE_HOST="$BIND" ;;
  *:*) PROBE_HOST="[${BIND//[%]/%25}]" ;;   # an IPv6 address goes in brackets in a URL, a zone's % as %25 (RFC 6874; HB-1378)
  *) PROBE_HOST="$BIND" ;;
esac
LISTENER="${SCHEME}://${PROBE_HOST}:${PORT}"
# TLS usually terminates in front (e.g. tailscale serve), so the listener is
# not the front door: report the PUBLIC https URL when configured, the
# service's own (a sed here cut it at a # and missed its name from before the
# rename; HB-1542), or else the one in the hatchabot command's settings.
PUBLIC_URL="$ENV_HATCHABOT_PUBLIC_URL"
[ -n "$PUBLIC_URL" ] || PUBLIC_URL="$(sed -n 's/^HATCHABOT_PUBLIC_URL=//p' "$HOME/.config/hatchabot/env" 2>/dev/null \
  | sed -e 's/[[:space:]]*#.*$//' -e 's/[[:space:]]*$//' -e 's/^["'\'']//' -e 's/["'\'']$//' | tail -n1 || true)"
# 60s, not 30: the DGX control plane takes ~40s to serve, and the old cap
# printed a scary failure for a boot that was going fine.
# Each request has its own deadline, and the wait a total one: a listener that
# took the connection and never answered held one curl, and the upgrade
# waiting on this restart, with no end (HB-0553).
# A healthy listener can still be the previous release. Read the version once
# from this tree, including when only the service itself has Node on its PATH.
if [ "$PROBE_ONLY" = 1 ] || [ -n "${HATCHABOT_RESTART_RECORD:-}" ]; then
  WANT="$(node -p 'const v = require("./package.json").version; typeof v === "string" ? v : ""' 2>/dev/null)" || WANT=""
  if [ -z "$WANT" ] && [ "$PROBE_ONLY" = 0 ]; then
    WANT="$(python3 -I -c 'import json, sys
v = json.load(sys.stdin).get("version")
if isinstance(v, str): print(v)' 2>/dev/null < package.json)" || WANT=""
  fi
fi
# Neither node nor python3 could read package.json: a recorded restart then
# goes by /healthz alone, as before HB-1889, rather than roll back a release
# that may be serving well.
if [ "$PROBE_ONLY" = 0 ] && [ -n "${HATCHABOT_RESTART_RECORD:-}" ] && [ -z "$WANT" ]; then
  echo "Could not read this release's version from package.json (no node or python3 here), so only /healthz is checked."
fi
serves_version() {
  local got
  got="$(curl -sfk --connect-timeout 3 --max-time 5 "${LISTENER}/" 2>/dev/null | grep -oE 'HATCHABOT_VERSION="[^"]+"' | sed -n 1p | cut -d'"' -f2)" || return 1
  [ -n "$WANT" ] && [ "$got" = "$WANT" ]
}
if [ "$PROBE_ONLY" = 1 ]; then serves_version; exit $?; fi
# The first start of a release that changes the database's form copies it
# first and runs the steps (src/store/schemaCopy.ts, HB-1634), and a big
# database on a slow disk (an SD card, a hard disk) can take longer than the
# 60 s: every upgrade to that release rolled back, perhaps as the steps
# finished. So after each probe that failed, while the start says it is busy
# with the database (its <database>.schema-work.<pid>, schema_work_wait in
# scripts/service-env.sh), the 60 s count again from now; still busy at
# HATCHABOT_RESTART_COPY_WAIT_SECS (30 minutes) from the start of this wait,
# it waits no longer than the 60 s from its start, and never past that bound.
# A start restarted while it changes the database (a crash loop) is not
# waited for: the wait goes on from where it was, no longer.
DEADLINE=$((SECONDS + 60)); TRIES=60
BASE_END=$DEADLINE
WORK_START=$SECONDS; WORK_END=""
while :; do
  if curl -sfk --connect-timeout 3 --max-time 5 -o /dev/null "${LISTENER}/healthz" &&
     { [ -z "${HATCHABOT_RESTART_RECORD:-}" ] || [ -z "$WANT" ] || serves_version; }; then
    if [ -n "$PUBLIC_URL" ]; then
      echo "Hatchabot is up — ${PUBLIC_URL}  (listener: ${LISTENER})"
    else
      echo "Hatchabot is up on ${LISTENER}"
      echo "Tip: set HATCHABOT_PUBLIC_URL in ~/.config/hatchabot/env to your https address — invites and Google OAuth redirect URIs use it."
    fi
    exit 0
  fi
  TRIES=$((TRIES - 1))
  WORK=0; schema_work_wait "$PWD" || WORK=$?
  if [ "$WORK" = 0 ]; then
    DEADLINE=$((SECONDS + 60)); TRIES=60
  elif [ "$WORK" -ge 2 ]; then
    CAP=$BASE_END; [ "$WORK_END" -le "$CAP" ] || CAP=$WORK_END
    [ "$DEADLINE" -le "$CAP" ] || DEADLINE=$CAP
    [ "$WORK" != 2 ] || [ "$SECONDS" -lt "$BASE_END" ] || TRIES=0
  fi
  [ "$SECONDS" -lt "$DEADLINE" ] && [ "$TRIES" -gt 0 ] || break
  sleep 1
done
if [ -n "${HATCHABOT_RESTART_RECORD:-}" ]; then
  echo "Service was restarted but did not confirm version ${WANT:-from package.json} at ${LISTENER}."
else
  echo "Service was restarted but isn't answering at ${LISTENER}."
fi
# Under an upgrade, which now rolls back: written here too, since the
# upgrade.sh that runs is the release's being left, and one of v2.191.0 and
# older writes none (mark_rolled_back). One that does names its record
# (HATCHABOT_RESTART_RECORD) and writes its own; and a restart back onto the
# release gone back to (HATCHABOT_RESTART_BACK) leaves nothing (HB-0840).
# Only onto the release that upgrade is going to (onto_upgrade_target): an
# older upgrade.sh's repair of a cut-off run restarts the release it goes back
# to with this release's restart.sh too, and a note written while that release
# ran on, slow to answer, let go of its own holds (review of HB-0840).
if [ -n "${HATCHABOT_UPGRADE_COPY:-}" ] && [ -z "${HATCHABOT_RESTART_RECORD:-}" ] && [ -z "${HATCHABOT_RESTART_BACK:-}" ] && onto_upgrade_target; then mark_rolled_back "$PWD"; fi
# Print the reason rather than pointing at it: a crash-on-boot (a bad .env
# line, a duplicate route, a missing dependency) is ALWAYS in these lines, and
# "here are the logs" sends people to restart again instead of reading them.
echo
if [ -s data/server.log ]; then
  echo "Last lines of data/server.log:"
  echo "----------------------------------------------------------------"
  tail -n 20 data/server.log
  echo "----------------------------------------------------------------"
elif command -v journalctl >/dev/null 2>&1; then
  echo "Last lines from the service log:"
  echo "----------------------------------------------------------------"
  journalctl --user -u hatchabot -n 20 --no-pager 2>/dev/null || true
  echo "----------------------------------------------------------------"
fi
echo
echo "If that names a version already fixed upstream, check you are on the"
echo "latest release:  hatchabot doctor   (it reports the tag and any local"
echo "changes that stop the installer upgrading)."
exit 1
