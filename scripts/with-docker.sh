#!/usr/bin/env bash
# Run a command with access to Docker:
#
#   scripts/with-docker.sh <command> [args…]
#
# Right after the installer adds you to the docker group, nothing already
# running has that group yet — your shell, and the systemd user manager that
# starts Hatchabot — so Docker refused them until you logged out and back in,
# and the installer had to stop and be run a second time (2026-10-06: one run
# now). When Docker is not reachable but /etc/group lists you in `docker`, the
# command is started through `sg docker`, which takes the group from there.
# Once you have logged in again (or after a reboot) it simply runs the command.
set -euo pipefail
[ "$#" -gt 0 ] || { echo "usage: with-docker.sh <command> [args…]" >&2; exit 2; }
if [ "${HATCHABOT_IN_DOCKER_GROUP:-}" = 1 ] || ! command -v sg >/dev/null 2>&1; then exec "$@"; fi
# The probe has a deadline (HB-1060): a daemon that took the request and
# never answered (a stalled remote one, a daemon stuck at boot) held the
# service here, before Node started, with nothing serving to say why. A user
# Docker refuses is told at once (the socket will not let them in), so a probe
# still waiting after 5 s is one Docker let in: the command starts as it is.
# timeout ends it with 124 (137 when it had to kill it). It is coreutils',
# which a Linux may not have (busybox, a minimal image), or have only as
# gtimeout (Homebrew's coreutils); a Mac never gets this far, with no sg
# (above). With neither, the probe ran with no deadline at all (HB-1215): it
# runs in the background, and a watcher ends it after 5 s (TERM, 143), then
# 2 s on (KILL, 137). The watcher has no output of its own: one left sleeping
# holds no pipe open.
# The probe asks the Docker the service runs its agents on (HB-1732 review):
# the docker context its start wrote down beside its database
# (service_docker_context, scripts/service-env.sh), unless DOCKER_HOST or
# DOCKER_CONTEXT is set (the units' EnvironmentFile gives .env's). It asked
# the docker CLI's current context: after Docker Desktop opened on Linux,
# Desktop's socket (this user's own) let the probe in, the command started
# without the docker group, and every call to Docker Engine, where the
# service stays, was refused. Only the probe: the command is started with
# the environment as it was, and the service pins the context itself. The
# database is the one the environment names (the units read .env), else the
# install's own, as its service reads .env (rolled_back_note), from beside
# this script wherever it is run: from another folder, data/ under the
# working directory was another install's or none, and the probe asked the
# current context (HB-1734); its note is read with no case, which bash 3.2
# cannot parse inside a command substitution (HB-1052). The record's words
# are the service's to say, not the probe's.
# The ask has the probe's own 5 s, and with neither timeout nor gtimeout the
# record is not read: the ask would have no deadline, and could hold the
# service's start for good (HB-1732 review 2).
# With neither DOCKER_HOST nor DOCKER_CONTEXT in the environment (a run by
# hand: only the units load .env), the probe takes the Docker the install's
# .env names first, read as the service reads it (env_named), with the rest
# of the daemon settings it gets from there (DOCKER_TLS, DOCKER_TLS_VERIFY,
# DOCKER_CERT_PATH, DOCKER_CONFIG; HB-1973), each one the environment does
# not set (one it has empty is set: an empty DOCKER_TLS turns TLS off), and a
# DOCKER_HOST over a DOCKER_CONTEXT, as candidate-gate.sh takes them: a start
# that has DOCKER_HOST writes no record down, and the probe asked the current
# context (HB-1759). With or without timeout or gtimeout: reading .env asks
# no Docker, and the watcher below bounds the probe (review of HB-1973).
TIMEOUT="$(command -v timeout 2>/dev/null || command -v gtimeout 2>/dev/null || true)"
PROBE_CMD=(docker info)
if [ -r "$(dirname "$0")/service-env.sh" ]; then
  INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
  PROBE_ENV=()
  while IFS= read -r -d '' kv; do PROBE_ENV+=("$kv"); done < <( . "$(dirname "$0")/service-env.sh" >/dev/null 2>&1 && declare -F service_env_end >/dev/null || exit 0
    if [ -z "${DOCKER_HOST:-}${DOCKER_CONTEXT:-}" ]; then
      DAEMON_SETTINGS="DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_CONFIG"
      from="$PWD"
      { cd "$INSTALL_DIR" && env_named $DAEMON_SETTINGS; } >/dev/null 2>&1 || true
      cd "$from" || exit 0
      for v in $DAEMON_SETTINGS; do
        [ "$v" != DOCKER_CONTEXT ] || [ -z "${DOCKER_HOST:-}" ] || continue
        set_in="ENVSET_$v"; val="ENV_$v"
        if [ -z "${!v+x}" ] && [ -n "${!set_in:-}" ] && [ -n "${!val:-}" ]; then export "$v=${!val}"; printf '%s=%s\0' "$v" "${!val}"; fi
      done
    fi
    # The record only with a deadline for its ask, as said above.
    [ -n "$TIMEOUT" ] || exit 0
    if [ -n "${HATCHABOT_DB:-}${AGENTCLAW_DB:-}" ]; then db="${HATCHABOT_DB:-$AGENTCLAW_DB}"
    else
      db="$(rolled_back_note "$INSTALL_DIR")"
      [ -n "$db" ] && [ "${db#none:}" = "$db" ] || exit 0
      db="${db#*:}"; db="${db%.rolled-back}"
    fi
    before="${DOCKER_CONTEXT:-}"
    service_docker_context "$db" "" 5 2>/dev/null || true
    [ "${DOCKER_CONTEXT:-}" = "$before" ] || printf 'DOCKER_CONTEXT=%s\0' "$DOCKER_CONTEXT" )
  [ "${#PROBE_ENV[@]}" = 0 ] || PROBE_CMD=(env "${PROBE_ENV[@]}" docker info)
fi
RC=0
if [ -n "$TIMEOUT" ]; then "$TIMEOUT" -k 2 5 "${PROBE_CMD[@]}" >/dev/null 2>&1 || RC=$?
else
  "${PROBE_CMD[@]}" >/dev/null 2>&1 &
  PROBE=$!
  # Ended, it ends every sleep it started and is waited for: killed alone, it
  # left its sleep running, and itself a zombie under the command exec'd
  # below (review of HB-1215). Every job, not the one last named: a sleep
  # forked just before the end came, its pid not yet taken, was left too.
  ( trap 'kill $(jobs -p) 2>/dev/null || true; wait 2>/dev/null || true; exit 0' TERM
    sleep 5 & wait $!; kill -TERM "$PROBE"
    sleep 2 & wait $!; kill -KILL "$PROBE" ) >/dev/null 2>&1 &
  WATCH=$!
  wait "$PROBE" || RC=$?
  kill "$WATCH" 2>/dev/null || true
  wait "$WATCH" 2>/dev/null || true
  [ "$RC" != 143 ] || RC=124
fi
if [ "$RC" = 0 ] || [ "$RC" = 124 ] || [ "$RC" = 137 ]; then exec "$@"; fi
ME="$(id -un)"
# The members read whole, then matched: piped to `grep -q`, which stops at
# its match, tr was left writing a list over a few KB and died of SIGPIPE,
# and under pipefail this user read as no member (HB-1216).
MEMBERS="$(getent group docker 2>/dev/null | cut -d: -f4)" || MEMBERS=""
case ",$MEMBERS," in
  *",$ME,"*) exec sg docker -c "HATCHABOT_IN_DOCKER_GROUP=1 exec $(printf '%q ' "$@")" ;;
esac
exec "$@"
