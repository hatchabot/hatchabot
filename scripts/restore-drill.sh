#!/usr/bin/env bash
# Prove a backup restores — without touching the live system.
#
# An untested backup is a hope, not a backup. This drill takes a dated backup
# directory (newest complete by default) and verifies every part of it:
#
#   1. The database copy passes SQLite's integrity check and still holds the
#      registry (agents, profiles, channels, secrets are countable).
#   2. The saved HATCHABOT_SECRET_KEY actually decrypts a secret from that
#      database — the one failure you cannot recover from later. (In memory,
#      never printed or used: the one credential the drill touches, and it is
#      the backup's own copy, not the live .env.)
#   3. Every agent's archive is read whole and holds the tree OpenClaw boots
#      from, and each is restored into a throwaway volume, one at a time.
#
# Each restore is isolated (docs/recovery-readiness-design.md): a container
# with no network, 1 GB of memory, one CPU, no new privileges and bash as its
# entrypoint (nothing of OpenClaw starts: no bot polls, no AI call), with only
# that one archive mounted read-only (never the database or the key), into a
# fresh labelled volume removed after it. Each restore has 15 minutes, all of
# them an hour; what the hour did not reach is checked by reading only.
#
# Every run writes a record, <backups>/drills/<UTC time>.json (the newest 30
# kept): the set, each volume checked and how, pass or fail, time, duration.
# The app reads them (Settings → Backups, each agent's Recovery row).
#
#   ./scripts/restore-drill.sh                 # newest complete backup
#   ./scripts/restore-drill.sh <backup-dir>    # a specific one
set -euo pipefail
[ -x "$(dirname "$0")/../.node/bin/node" ] && PATH="$(cd "$(dirname "$0")/.." && pwd)/.node/bin:$PATH" && export PATH  # a bundle install's own Node (install.sh)
cd "$(dirname "$0")/.."
# `timeout`, kept in this run's process group. GNU's puts what it runs in a
# group of its own, which the app's time limit (it stops the run's group:
# drills.ts, scriptDeadline) never reached: the step outlived the
# kill, and the run was killed before its EXIT trap could clean up (review
# of HB-0924). --foreground keeps it in ours; a timeout without that option
# (busybox) never leaves the group. On a Mac, Homebrew's coreutils names it
# gtimeout (timeout only with its gnubin on PATH): looked for under that name
# too (HB-1208, as backup-volumes.sh). None at all: the app's time limit is
# the only one, and `hatchabot doctor` says so.
TO=""
for t in timeout gtimeout; do
  command -v "$t" >/dev/null 2>&1 || continue
  if "$t" --foreground 5 true >/dev/null 2>&1; then TO="$t --foreground"; else TO="$t"; fi
  break
done

# A run by hand (./scripts/restore-drill.sh, as the README has it) gets the
# settings the app runs with, as scripts/backup-volumes.sh does: .env. Without
# it a backups folder set only there was not found, and the drill looked in
# ~/hatchabot-backups instead (HB-0324). What the environment already has
# wins. Read as the service reads it on this machine, by the backup's own
# rules (HB-1065): Node's dotenv parser read a # in a value (Linux) or a
# $VAR in it (a Mac) as something else, so the drill looked for another
# folder, or another key's sets, than the backup wrote (HB-1231).
#  - Linux: systemd's EnvironmentFile rules (the reader is
#    scripts/service-env.sh's, as backup-volumes.sh's is). Nothing runs.
#  - a Mac: the launchd job sources .env (launchd-plist.sh), so it is sourced
#    here too, in a subshell. That runs nothing the service does not run at
#    every start.
# systemd_major and SYSTEMD_ENV_JS, the reader of systemd's rules:
# scripts/service-env.sh, the one copy (HB-1634). Unreadable on Linux with a
# .env to read: the app's run (HATCHABOT_DRILL_TRIGGER, drills.ts) has the
# service's settings in its environment already, so it goes on, and says so;
# a run by hand (and the restore-drill live test) stops, since with the
# default folder and key it could drill, and pass, another install's sets.
SERVICE_ENV=1
if ! { [ -r scripts/service-env.sh ] && . scripts/service-env.sh && declare -F service_env_end >/dev/null; }; then
  SERVICE_ENV=0
  if [ "$(uname -s)" != Darwin ] && [ -f .env ]; then
    if [ -z "${HATCHABOT_DRILL_TRIGGER:-}" ]; then
      echo "✗ Could not read $PWD/scripts/service-env.sh, so .env cannot be read as the service reads it, and this drill would go by the default backups folder and key: nothing was drilled. Put the file back (hatchabot upgrade, or git checkout -- scripts/service-env.sh), then run it again." >&2
      exit 1
    fi
    echo "  ⚠ Could not read $PWD/scripts/service-env.sh: .env is not read, so this drill goes by the settings the app gave it." >&2
  fi
fi
if [ -f .env ]; then
  if [ "$(uname -s)" = Darwin ]; then
    NODE_BIN="$(command -v node || true)"
    while IFS= read -r -d '' kv; do k="${kv%%=*}"; [ -n "${!k+x}" ] || export "$kv"; done < <(
      set +eu; set -a; . ./.env >/dev/null 2>&1; set +a
      "$NODE_BIN" -e 'for (const [k, v] of Object.entries(process.env)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) process.stdout.write(k + "=" + v + "\0");')
  elif [ "$SERVICE_ENV" = 1 ]; then
    systemd_major .env
    while IFS= read -r -d '' kv; do export "$kv"; done < <(node -e "$SYSTEMD_ENV_JS"'
    for (const [k, v] of Object.entries(systemd(require("node:fs").readFileSync(".env", "utf8"), process.argv[1])))
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && process.env[k] === undefined) process.stdout.write(k + "=" + v + "\0");' "${SYSTEMD_MAJOR:-}")
  fi
fi

# Pre-rename .env files: alias AGENTCLAW_* → HATCHABOT_* (existing HATCHABOT_* wins).
for v in $(compgen -A variable AGENTCLAW_ 2>/dev/null); do n="HATCHABOT_${v#AGENTCLAW_}"; [ -n "${!n+x}" ] || export "$n=${!v}"; done
# The Docker the service runs its agents on, as the nightly backup finds it
# (HB-1728, HB-1732): the context its start wrote down beside its database
# (service_docker_context, scripts/service-env.sh), unless DOCKER_HOST or
# DOCKER_CONTEXT is set (the app's run has the service's pin in its
# environment already). A run by hand followed the docker CLI's current
# context: after Docker Desktop opened on Linux it restored into throwaway
# volumes on a Docker that holds none of the agents, with an image that may
# not be there. A record it cannot use is said, and the drill goes on with
# the current context. Without scripts/service-env.sh (said above): as before.
if [ "$SERVICE_ENV" = 1 ]; then
  SERVICE_DB="${HATCHABOT_DB:-data/hatchabot.sqlite}"
  [ -f "$SERVICE_DB" ] || [ -n "${HATCHABOT_DB:-}" ] || { [ -f data/agentclaw.sqlite ] && SERVICE_DB=data/agentclaw.sqlite; }   # pre-rename default
  case "$SERVICE_DB" in /*) ;; *) SERVICE_DB="$PWD/$SERVICE_DB" ;; esac   # named in full when said
  service_docker_context "$SERVICE_DB" || true
fi
# Whose record this is: the mark this install's backup sets carry, a fingerprint
# and never the key (key_owner, scripts/backup-owner.sh: the one copy).
# uninstall.sh goes by it, as two installs or machines can share the folder (HB-0440).
# Missing or unreadable (a checkout cut off part-way, a permission), sourcing it
# ended the drill under set -e before its trap: no record, and no word in the
# app (thirteenth review). As the channel timers do with follow-tries.sh:
# stand-ins, and said. Whose a set is cannot be told then, so the drill takes
# the newest complete set, as an install with no key does, and its record
# names no install.
if ! { [ -r scripts/backup-owner.sh ] && . scripts/backup-owner.sh && declare -F key_owner set_owner holds_set >/dev/null; }; then
  echo "  ⚠ Could not read $PWD/scripts/backup-owner.sh: this drill cannot tell whose sets are whose, so it takes the newest complete set and its record names no install." >&2
  key_owner() { :; }
  set_owner() { :; }
  holds_set() { :; }
fi
DRILL_BY="$(key_owner)"
# The record's owner: this install's mark; the drilled set's own when it is
# another's, or when this install has no key (below).
RECORD_OWNER="$DRILL_BY"
BASE="${HATCHABOT_BACKUP_DIR:-$HOME/hatchabot-backups}"
[ -d "$BASE" ] || [ -n "${HATCHABOT_BACKUP_DIR:-}" ] || { [ -d "$HOME/agentclaw-backups" ] && BASE="$HOME/agentclaw-backups"; }
IMAGE="${HATCHABOT_IMAGE:-hatchabot-runtime:latest}"
# Who started it, for the record: the app's "Run a drill now" (app), its
# schedule (scheduled), or a person or the live test at a shell (command).
TRIGGER="${HATCHABOT_DRILL_TRIGGER:-command}"
case "$TRIGGER" in app|scheduled|command) ;; *) TRIGGER=command ;; esac
# The limits each throwaway restore runs under (the record repeats them).
LIM_MEMORY=1g
LIM_CPUS=1
PER_RESTORE_SEC=900
ALL_RESTORES_SEC=3600
umask 077

# A set's own record (backup-status.json, written by backup-volumes.sh) says
# whether its run finished with every volume in. A set from before the record
# has none and is taken as it is.
set_state() {
  node -e '
    const fs = require("node:fs");
    const file = process.argv[1];
    try {
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) process.exit(0);
      if (!fs.statSync(file).isFile()) throw Error();
      const { state } = JSON.parse(fs.readFileSync(file, "utf8"));
      console.log(["complete", "incomplete", "running"].includes(state) ? state : "invalid");
    } catch { console.log("unreadable"); }
  ' "$1/backup-status.json" || echo unreadable
}
# Whose set it is: set_owner (scripts/backup-owner.sh), as backup-volumes.sh's
# retention reads it. Another install's set (two installs share the folder) is
# not this one's to prove: a drill of it said this install could recover from
# the other's data (HB-0540).
# Whether a set whose owner is $1 is another's. Only when this install's own
# mark is known, as the app reads it (foreignSet): with no key, every marked set
# was passed over here while the app took them all as this one's (review of HB-0540).
foreign_owner() { [ -n "$DRILL_BY" ] && [ -n "$1" ] && [ "$1" != "$DRILL_BY" ]; }

RECORD_DIR=""
SET_OWNER=""
SET_DATE=""
SET_STATE=""
REASON=""
started="$(date -u +%FT%TZ)"
db_result=missing
key_result=missing
fail=0
LOCK=""
SCRATCH=""
DRILL_VOL=""
DRILL_CT=""
# Per archive, parallel arrays (bash 3.2 on macOS has no associative ones):
# name, path, size, readable/layout/restored (1, 0, or "" for not tried), note.
VOL_NAMES=(); VOL_TGZ=(); VOL_BYTES=(); VOL_READ=(); VOL_LAYOUT=(); VOL_REST=(); VOL_NOTE=()

tri() { case "$1" in 1) printf true ;; 0) printf false ;; *) printf null ;; esac; }
write_record() {
  [ -n "$RECORD_DIR" ] && [ -n "$LOCK" ] || return 0
  local vols="" i=0 r result
  while [ "$i" -lt "${#VOL_NAMES[@]}" ]; do
    r=passed
    if [ "${VOL_READ[$i]}" != 1 ] || [ "${VOL_LAYOUT[$i]}" != 1 ] || [ "${VOL_REST[$i]}" = 0 ]; then r=failed; fi
    vols="$vols${vols:+,}$(printf '{"volume":"%s","readable":%s,"layout":%s,"restored":%s,"note":"%s","result":"%s"}' \
      "${VOL_NAMES[$i]}" "$(tri "${VOL_READ[$i]}")" "$(tri "${VOL_LAYOUT[$i]}")" "$(tri "${VOL_REST[$i]}")" "${VOL_NOTE[$i]}" "$r")"
    i=$((i + 1))
  done
  result=passed; [ "$fail" -eq 0 ] || result=failed
  local file
  file="$RECORD_DIR/$(date -u +%Y-%m-%dT%H-%M-%SZ).json"
  printf '{"version":1,"set":"%s","setState":"%s","startedAt":"%s","finishedAt":"%s","durationSec":%d,"trigger":"%s","result":"%s","reason":"%s","database":"%s","key":"%s","owner":"%s","volumes":[%s],"isolation":{"network":"none","memory":"%s","cpus":"%s"}}\n' \
    "$SET_DATE" "$SET_STATE" "$started" "$(date -u +%FT%TZ)" "$SECONDS" "$TRIGGER" "$result" "$REASON" "$db_result" "$key_result" "$RECORD_OWNER" "$vols" "$LIM_MEMORY" "$LIM_CPUS" \
    > "$file.tmp" && mv -f "$file.tmp" "$file" || true
}
# The newest 30 of this install's own (its mark, DRILL_BY) are kept, with those
# that name none, from before records said whose: across every install sharing
# the folder, another's drills pushed this one's out (second review of
# HB-0540). Another owner's are left to its own drills, even when this run
# drilled one of its sets and wrote its record as that install's: pruned by
# the record's owner, a drill of another install's set from here removed that
# install's older records (ninth review). With no key of its own, the owner
# it wrote (the set's) is the best it knows of itself.
# Every record's owner in one pass (a record is one line): a sed for each
# one forked hundreds of times in a folder two installs share (third review).
# Only records this user can read, and nothing here can fail: one it could not
# (another install's, mode 600) failed the pipeline, and under set -e that
# ended the EXIT trap before the drill's container, volume, scratch folder and
# lock were cleaned up (fourth review of HB-0540).
prune_records() {
  [ -n "$RECORD_DIR" ] && [ -n "$LOCK" ] || return 0
  local kept=0 old by f
  find "$RECORD_DIR" -maxdepth 1 -type f -name '20*.json' 2>/dev/null | while IFS= read -r f; do
      if [ -r "$f" ]; then printf '%s\0' "$f"; fi
    done | xargs -0 awk 'FNR == 1 {
      by = ""; if (match($0, /"owner":"[0-9a-f]*"/)) by = substr($0, RSTART + 9, RLENGTH - 10)
      print FILENAME "\t" by }' 2>/dev/null | sort -r | while IFS=$'\t' read -r old by; do
    [ -z "$by" ] || [ "$by" = "${DRILL_BY:-$RECORD_OWNER}" ] || continue
    kept=$((kept + 1))
    [ "$kept" -le 30 ] || rm -f "$old" 2>/dev/null || true
  done || true
}
# Bounded: run from the EXIT trap, often after the app's time limit sent the
# TERM, against a daemon that may be what hung. Unbounded, these kept the
# drill "running" for good (HB-0924). Under two minutes together, inside the
# three the app gives the trap before it kills what is left (drills.ts).
cleanup() {
  local t="${TO:+$TO -k 5 45}"
  [ -n "$DRILL_CT" ] && ${t:+$t} docker rm -f "$DRILL_CT" >/dev/null 2>&1 || true
  [ -n "$DRILL_VOL" ] && ${t:+$t} docker volume rm -f "$DRILL_VOL" >/dev/null 2>&1 || true
  [ -n "$SCRATCH" ] && rm -rf "$SCRATCH"
}
finish() {
  local rc=$?
  # Nothing here may end the trap part-way: under set -e one failed step left
  # the container, the volume, the scratch folder and the lock behind (fourth
  # review of HB-0540). The record, the cleanup, and only then what is optional.
  set +e
  [ "$rc" -eq 0 ] || fail=1
  write_record
  cleanup
  prune_records
  # Only this drill's own lock: one that names another drill is that drill's.
  [ -n "$LOCK" ] && [ "$(cat "$LOCK/pid" 2>/dev/null)" = "$$" ] && rm -rf "$LOCK"
  exit "$rc"
}
# One drill at a time: the schedule and "Run a drill now" (or the live test)
# would restore into docker side by side. The backup script's lock: mkdir is
# atomic everywhere, the lock holds the pid, a dead holder's lock is taken over
# — one drill at a time, decided again inside: two drills that both read the
# same dead pid each wrote their own and both went on (HB-0347). A takeover a
# SIGKILL cut short is cleared when old; the drill that clears it stops.
take_lock() {
  mkdir -m 700 -p "$RECORD_DIR" 2>/dev/null || { RECORD_DIR=""; return 0; }
  chmod 700 "$RECORD_DIR" 2>/dev/null || true
  local lock="$RECORD_DIR/.lock"
  if ! mkdir "$lock" 2>/dev/null; then
    lock_busy "$lock" && drill_locked_out
    if ! mkdir "$lock.takeover" 2>/dev/null; then
      find "$lock.takeover" -maxdepth 0 -mmin +1 -exec rmdir {} \; 2>/dev/null || true
      holder=""; drill_locked_out
    fi
    if lock_busy "$lock"; then rmdir "$lock.takeover"; drill_locked_out; fi
    rm -rf "$lock"
    # A drill that came in by the front door meanwhile has it now.
    if ! mkdir "$lock" 2>/dev/null; then rmdir "$lock.takeover"; holder=""; drill_locked_out; fi
    echo "$$" > "$lock/pid"
    rmdir "$lock.takeover"
    echo "  • an earlier drill that was killed left its lock — taken over" >&2
  fi
  echo "$$" > "$lock/pid"
  # When it started, beside the pid (pid alone is what uninstall.sh and older
  # drills read): a pid given since to another process is not the holder.
  proc_start "$$" > "$lock/started" 2>/dev/null || true
  LOCK="$lock"
}
holder=""
# Whether pid $1 is running: another user's process answers kill -0 with "not
# permitted", and is alive (scripts/backup-volumes.sh, pid_alive).
pid_alive() {
  local e
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
  e="$(LC_ALL=C kill -0 "$1" 2>&1)" && return 0
  case "$e" in *"No such process"*) return 1 ;; esac
  return 0
}
# When pid $1 started, as ps says it in UTC (the same in every reader's time
# zone, as ensure-deps.sh writes its holder); nothing when ps cannot tell.
proc_start() { LC_ALL=C TZ=UTC0 ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' | sed 's/^ //;s/ $//' || true; }
# Whether lock $1 is held: its pid lives, or it has no pid yet and is new.
# A pid that lives and started when the holder did (the lock's "started") is
# the holder, however old the lock. Any other pid that lives is a drill only
# for as long as one runs: the app stops its drill at 90 minutes
# (src/orchestrator/backups/drills.ts, DRILL_KILL_MS). A killed drill's pid
# that the system gave since to a long-lived process of this same user kept
# every drill out for as long as that process ran, with no age bound
# (HB-1033), as one a reboot gave to another user's daemon did. A start that
# differs is that bound too, not a lock free at once: ps works the start out
# from the boot time, which moves when the clock is stepped, and a step
# during a drill made its own pid read as another's, and two drills restored
# side by side (review of HB-1033). With no start to go by (a lock an older
# drill made, or a ps that cannot see the process: another user's), the same.
lock_busy() {
  local started now
  holder="$(cat "$1/pid" 2>/dev/null || true)"
  if [ -n "$holder" ]; then
    pid_alive "$holder" || return 1
    started="$(cat "$1/started" 2>/dev/null || true)"
    if [ -n "$started" ]; then
      now="$(proc_start "$holder")"
      [ "$now" != "$started" ] || return 0
    fi
    [ -z "$(find "$1" -maxdepth 0 -mmin +180 2>/dev/null)" ]
    return
  fi
  [ -d "$1" ] && [ -z "$(find "$1" -maxdepth 0 -mmin +1 2>/dev/null)" ]
}
# Whether a drill's container or volume ($1, hatchabot-restore-drill-<pid>-<n>)
# is a drill's whose process is gone. Judged as the lock is (lock_busy), by
# the labels a drill puts on what it makes: when its process started ($2,
# hatchabot.restore-drill.started) and when it began making them ($3,
# seconds, hatchabot.restore-drill.at: once, as its restores begin, so the
# same on all it makes). By the pid alone, a killed drill's container
# and volume were kept for as long as the system gave its pid to another
# program (HB-1373). A pid that lives and started when the drill did is the
# drill, however old; any other that lives is one only for as long as a
# drill runs. With no time to go by (made by an older drill), by the pid.
drill_gone() {
  local p
  case "$1" in hatchabot-restore-drill-*) ;; *) return 1 ;; esac
  p="${1#hatchabot-restore-drill-}"; p="${p%%-*}"
  case "$p" in ''|*[!0-9]*) return 1 ;; esac
  pid_alive "$p" || return 0
  case "${3:-}" in ''|*[!0-9]*) return 1 ;; esac
  [ -z "${2:-}" ] || [ "$(proc_start "$p")" != "$2" ] || return 1
  [ $(( $(date +%s) - $3 )) -ge $((180 * 60)) ]
}
drill_locked_out() {
  echo "✗ Another restore drill${holder:+ (pid $holder)} is running — this one stops; that drill's record will say how it went." >&2
  exit 1
}
trap finish EXIT
# Stopped by a signal (the app's time limit, a restart), bash ran finish with
# the last command's 0, and a drill cut short was recorded passed (HB-0368).
trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP

if [ $# -ge 1 ]; then
  BACKUP="$1"
  [ -d "$BACKUP" ] || { echo "✗ No such backup directory: $BACKUP" >&2; exit 1; }
  BACKUP="$(cd "$BACKUP" && pwd)"
  RECORD_DIR="$(dirname "$BACKUP")/drills"
  take_lock
  st="$(set_state "$BACKUP")"
  if [ -n "$st" ] && [ "$st" != complete ]; then echo "  ⚠ $(basename "$BACKUP") is not a complete set (its run says \"$st\") — drilling it anyway, as asked." >&2; fi
  SET_OWNER="$(set_owner "$BACKUP")"
  if foreign_owner "$SET_OWNER"; then echo "  ⚠ $(basename "$BACKUP") is another Hatchabot install's set (its .backup-owner, or the key it saved, is not this install's) — drilling it anyway, as asked." >&2; fi
else
  # The base checked first: under pipefail a find on a missing directory
  # ended the script with find's own error and not this one (2026-10-09).
  [ -d "$BASE" ] || { echo "✗ No backups directory at $BASE (HATCHABOT_BACKUP_DIR) — no backup has run yet, or it writes elsewhere." >&2; exit 1; }
  RECORD_DIR="$(cd "$BASE" && pwd)/drills"
  take_lock
  # The newest set whose run finished: a partial or still-running one is not
  # what a restore would use, and drilling it proved nothing (2026-10-09).
  # Its run record first, its owner only for a set it would take, newest
  # first, and it stops at the first one kept: the owner of every set was read
  # before, a node for each one from before the owner file (second review).
  # -H: a backups folder that is a link is looked through; every drill of one
  # said there was no complete set (HB-2175). A folder there that holds no
  # backup is somebody's own (holds_set): with no record it read as a set.
  BACKUP=""
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    if ! holds_set "$d"; then echo "  • $(basename "$d") holds no backup — passing over it" >&2; continue; fi
    st="$(set_state "$d")"
    if [ -n "$st" ] && [ "$st" != complete ]; then echo "  • $(basename "$d") is not a complete set (its run says \"$st\") — passing over it" >&2; continue; fi
    so="$(set_owner "$d")"
    if foreign_owner "$so"; then echo "  • $(basename "$d") is another Hatchabot install's set — passing over it" >&2; continue; fi
    BACKUP="$(cd "$d" && pwd)"; SET_OWNER="$so"; break
  done < <(find -H "$BASE" -mindepth 1 -maxdepth 1 -type d -name '20??-??-??' | sort -r)
  [ -n "$BACKUP" ] || { REASON=no-complete-set; echo "✗ No complete backup set under $BASE" >&2; exit 1; }
fi
# What this drill's throwaway containers and volumes are labelled with: its
# backups folder, whose lock it holds (see the clean-up in step 4).
DRILL_OWNER=""
if [ -n "$LOCK" ]; then DRILL_OWNER="$(cd "$RECORD_DIR" && pwd -P | cksum | cut -d' ' -f1)" || DRILL_OWNER=""; fi
[ -n "$DRILL_OWNER" ] || DRILL_OWNER=none
SET_DATE="$(basename "$BACKUP")"
SET_STATE="$(set_state "$BACKUP")"
# With no key of its own, the record names the install whose set it proved,
# so that install's readiness (drills.ts, listDrills) and uninstall.sh find it.
# Another install's set, drilled as asked, is recorded as that install's: it
# proves nothing of this one's (second review of HB-0540).
if [ -z "$DRILL_BY" ] || foreign_owner "$SET_OWNER"; then
  RECORD_OWNER="$SET_OWNER"
  case "$RECORD_OWNER" in *[!0-9a-f]*) RECORD_OWNER="" ;; esac   # a mark is hex; anything else is not written into the record
fi
echo "Drilling restore from: $BACKUP"

SCRATCH="$(mktemp -d)"
chmod 700 "$SCRATCH"

# --- 1. The database ---------------------------------------------------------
DBFILE="$BACKUP/hatchabot.sqlite"; [ -f "$DBFILE" ] || DBFILE="$BACKUP/agentclaw.sqlite"   # pre-rename backups
if [ ! -f "$DBFILE" ]; then
  # The archives are still checked: each agent's own verdict stands apart.
  echo "✗ Backup has no hatchabot.sqlite — the registry was not captured." >&2
  fail=1
else
  cp "$DBFILE" "$SCRATCH/db.sqlite"
  if node -e '
    const Database = require("better-sqlite3");
    const db = new Database(process.argv[1], { readonly: true });
    const ok = db.pragma("integrity_check", { simple: true });
    if (ok !== "ok") { console.error("integrity_check: " + ok); process.exit(1); }
    const n = (sql) => db.prepare(sql).get().c;
    console.log(`  ✓ database intact: ${n("SELECT COUNT(*) c FROM agents WHERE state != \x27DELETED\x27")} agents, ` +
      `${n("SELECT COUNT(*) c FROM ai_profiles")} AI profiles, ` +
      `${n("SELECT COUNT(*) c FROM channels")} channels, ` +
      `${n("SELECT COUNT(*) c FROM secrets")} secrets`);
  ' "$SCRATCH/db.sqlite"; then db_result=ok; else db_result=failed; echo "✗ Database failed verification" >&2; fail=1; fi
fi

# --- 2. The secret key -------------------------------------------------------
# Decrypt a real secret from the backed-up DB with the backed-up key: any one
# of them, as backup-volumes.sh checks it. If this step ever fails, the backup
# contains bot tokens nobody can read back — the exact disaster the key copy
# exists to prevent.
if [ ! -f "$BACKUP/secret-key.env" ]; then
  echo "✗ Backup has no secret-key.env — its secrets are unrecoverable without the live .env." >&2
  fail=1
elif [ "$db_result" != ok ]; then
  key_result=failed
  echo "✗ The key could not be tried: the database copy did not pass" >&2
  fail=1
else
  # The key file is read as a .env is (Node's parseEnv), the way a recovered
  # install will read the line copied from it: stripping one quote pair by
  # hand read a line parseEnv cuts short as the whole key, so a copy that
  # could not decrypt anything passed (audit #022). Pre-rename sets use the
  # old name. Passed by file, never on a command line or through a shell.
  if HATCHABOT_DRILL_DB="$SCRATCH/db.sqlite" HATCHABOT_REPO="$(pwd)" \
    HATCHABOT_DRILL_KEYFILE="$BACKUP/secret-key.env" \
    ./node_modules/.bin/tsx -e '
      import Database from "better-sqlite3";
      import { readFileSync } from "node:fs";
      import { parseEnv } from "node:util";
      async function main() {
        // Absolute dynamic import: tsx -e cannot resolve repo-relative paths.
        const { LocalSecretStore } = await import(`${process.env.HATCHABOT_REPO}/src/secrets/localSecretStore.js`);
        const saved = parseEnv(readFileSync(process.env.HATCHABOT_DRILL_KEYFILE!, "utf8"));
        const key = LocalSecretStore.keyFromEnv({ HATCHABOT_SECRET_KEY: saved.HATCHABOT_SECRET_KEY ?? saved.AGENTCLAW_SECRET_KEY });
        const db = new Database(process.env.HATCHABOT_DRILL_DB!, { readonly: true });
        const rows = db.prepare("SELECT ref FROM secrets").all() as { ref: string }[];
        if (!rows.length) { console.log("  ✓ key parses (no secrets in store to decrypt)"); return; }
        const store = new LocalSecretStore(db, key);
        // Any row it decrypts will do, as backup-volumes.sh checks it (HB-1228):
        // a secret left from an older key beside the current ones is not
        // this, and the first row alone failed a set the service reads.
        for (const row of rows) {
          const value = await store.get(row.ref).catch(() => undefined);
          if (value) { console.log(`  ✓ backed-up key decrypts ${row.ref} (${value.length} chars — not shown)`); return; }
        }
        throw new Error(`the backed-up key decrypts none of the ${rows.length} secrets`);
      }
      main().catch((e) => { console.error(String(e)); process.exit(1); });
    '; then key_result=ok; else key_result=failed; echo "✗ The backed-up key could NOT decrypt the backed-up secrets" >&2; fail=1; fi
fi

# --- 3. The archives: each read whole, its layout looked for ------------------
# Portable file size: GNU `stat -c %s`, BSD/macOS `stat -f %z` (the drill runs
# on macOS hosts too, where the old GNU-only form aborted the whole script).
filesize() { stat -c %s "$1" 2>/dev/null || stat -f %z "$1"; }

seen_tgz=" "
# Match both modern (…-slug-<id>-vol.tgz) and legacy (…-vol-<short>.tgz) names.
# The two globs can overlap (a slug containing "vol-"), so dedup by path.
for tgz in "$BACKUP"/*-vol.tgz "$BACKUP"/*-vol-*.tgz; do
  [ -e "$tgz" ] || continue
  case "$seen_tgz" in *" $tgz "*) continue ;; esac
  seen_tgz="$seen_tgz$tgz "
  name="$(basename "$tgz" .tgz | tr -d '"\\')"   # it goes into the JSON record as it is
  readable=0; layout=0; note=""
  # The whole gzip stream and tar listing: a torn or truncated archive fails here.
  if tar tzf "$tgz" > "$SCRATCH/listing" 2>/dev/null; then
    readable=1
    # The tree OpenClaw boots from: files (not only directories) under
    # agents/, in $HOME/.openclaw (new layout) or /data/agents (old).
    if grep -qE '^(\./)?(\.openclaw/)?agents/.*[^/]$' "$SCRATCH/listing"; then layout=1; else note=layout; fi
  else
    note=unreadable
  fi
  VOL_NAMES+=("$name"); VOL_TGZ+=("$tgz"); VOL_BYTES+=("$(filesize "$tgz")")
  VOL_READ+=("$readable"); VOL_LAYOUT+=("$layout"); VOL_REST+=(""); VOL_NOTE+=("$note")
  if [ "$readable" = 1 ] && [ "$layout" = 1 ]; then
    echo "  ✓ $name: archive reads whole, OpenClaw layout inside"
  elif [ "$readable" = 1 ]; then
    echo "  ✗ $name: archive reads, but holds no files under agents/ — not a usable restore" >&2; fail=1
  else
    echo "  ✗ $name: unreadable archive" >&2; fail=1
  fi
done
rm -f "$SCRATCH/listing"

# A backup with NO volume tarballs is not a passing backup — it is the exact
# silent-empty case this drill exists to catch. (The DB alone restores the
# registry but no agent remembers anything.)
if [ "${#VOL_NAMES[@]}" -eq 0 ]; then
  echo "  ✗ No volume archives in this backup — agent state was not captured." >&2
  fail=1
fi

# Every volume the set's run says it captured whole must have its archive
# here. Only the archives found were checked, so one gone from the set (or
# never written under its name) was left out of the drill, which passed and
# said the backup would bring the system back (HB-0276). Each is named, with
# the note "missing", and fails the drill. A set from before the record has
# no list to hold it to.
while IFS= read -r v; do
  [ -n "$v" ] || continue
  [ -f "$BACKUP/$v.tgz" ] && continue
  echo "  ✗ $v: the set's record says it was captured, but its archive is not in the set" >&2
  VOL_NAMES+=("$v"); VOL_TGZ+=(""); VOL_BYTES+=(0)
  VOL_READ+=(""); VOL_LAYOUT+=(""); VOL_REST+=(""); VOL_NOTE+=(missing)
  fail=1
done < <(node -e '
  let r = {};
  try { r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); } catch {}
  for (const v of Array.isArray(r.captured) ? r.captured : [])
    if (typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(v)) console.log(v);' "$BACKUP/backup-status.json" 2>/dev/null || true)

# --- 4. Each archive restored into a throwaway volume --------------------------
# Largest first (the old drill's one restore, so a short hour still proves it),
# then by name. Only archives that read whole with the layout are tried.
order=""
largest=-1; largest_bytes=-1
i=0
while [ "$i" -lt "${#VOL_NAMES[@]}" ]; do
  if [ "${VOL_READ[$i]}" = 1 ] && [ "${VOL_LAYOUT[$i]}" = 1 ] && [ "${VOL_BYTES[$i]}" -gt "$largest_bytes" ]; then largest=$i; largest_bytes=${VOL_BYTES[$i]}; fi
  i=$((i + 1))
done
if [ "$largest" -ge 0 ]; then
  order="$largest"
  i=0
  while [ "$i" -lt "${#VOL_NAMES[@]}" ]; do
    if [ "$i" -ne "$largest" ] && [ "${VOL_READ[$i]}" = 1 ] && [ "${VOL_LAYOUT[$i]}" = 1 ]; then order="$order $i"; fi
    i=$((i + 1))
  done
fi

if [ -n "$order" ]; then
  # Every docker call here has a time limit, as the restore and the trap's
  # clean-up have: a daemon that took one of these and never answered held
  # the drill there, past the restores' hour (HB-1374). A minute each, as
  # the backup's own short calls have, and two for a volume list, as the
  # backup gives its own; -k: a client that ignores the TERM is killed. Its
  # 124, or 137 when it had to be killed, reads as docker not answering.
  TL="${TO:+$TO -k 10}"
  DOCKER_CALL_SEC=60
  dk() { ${TL:+$TL $DOCKER_CALL_SEC} docker "$@"; }
  dk_ls() { ${TL:+$TL 120} docker "$@"; }
  unanswered() { [ "$1" = 124 ] || [ "$1" = 137 ]; }
  dv=0; dk version >/dev/null 2>&1 || dv=$?
  # The image to restore with: one docker did not say it has is replaced by
  # debian:stable-slim, but not one it did not answer about. That is docker
  # not answering, said; the other image may have to be pulled from a
  # daemon that is not answering.
  ii=0; [ "$dv" != 0 ] || dk image inspect "$IMAGE" >/dev/null 2>&1 || ii=$?
  if [ "$dv" != 0 ]; then
    echo "  ✗ docker is not answering — the archives were read, but none could be restored into a throwaway volume." >&2
    for i in $order; do VOL_NOTE[$i]=nodocker; done
    fail=1
  elif unanswered "$ii"; then
    echo "  ✗ docker did not answer within $DOCKER_CALL_SEC seconds when asked about the image $IMAGE — the archives were read, but none could be restored into a throwaway volume." >&2
    for i in $order; do VOL_NOTE[$i]=nodocker; done
    fail=1
  else
    [ "$ii" = 0 ] || IMAGE="debian:stable-slim"
    # What a killed drill left behind (its container, its volume) goes first:
    # this backups folder's, which this drill's lock says no drill is using,
    # and any other whose drill's process is gone. Every drill's was removed,
    # another install's running drill on the same Docker among them (HB-0327).
    # The label names the folder (a checksum of its path); "1" is from before.
    mine_ct=""; mine_vol=""
    if [ -n "$LOCK" ]; then
      mine_ct="$(dk ps -a --filter "label=hatchabot.restore-drill=$DRILL_OWNER" --format '{{.Names}}' 2>/dev/null || true)"
      mine_vol="$(dk_ls volume ls -q --filter "label=hatchabot.restore-drill=$DRILL_OWNER" 2>/dev/null || true)"
    fi
    # Each with when its drill started and made it (drill_gone).
    WHEN='|{{.Label "hatchabot.restore-drill.started"}}|{{.Label "hatchabot.restore-drill.at"}}'
    while IFS='|' read -r c st at; do
      [ -n "$c" ] || continue
      if grep -qxF -- "$c" <<<"$mine_ct" || drill_gone "$c" "$st" "$at"; then dk rm -f "$c" </dev/null >/dev/null 2>&1 || true; fi
    done <<<"$(dk ps -a --filter label=hatchabot.restore-drill --format "{{.Names}}$WHEN" 2>/dev/null || true)"
    while IFS='|' read -r v st at; do
      [ -n "$v" ] || continue
      if grep -qxF -- "$v" <<<"$mine_vol" || drill_gone "$v" "$st" "$at"; then dk volume rm -f "$v" </dev/null >/dev/null 2>&1 || true; fi
    done <<<"$(dk_ls volume ls --filter label=hatchabot.restore-drill --format "{{.Name}}$WHEN" 2>/dev/null || true)"
    for v in $(dk_ls volume ls -q 2>/dev/null | grep '^acl-restore-drill-' || true); do dk volume rm -f "$v" >/dev/null 2>&1 || true; done
    # -k: a docker client that passes the TERM on to the container and waits is killed.
    T="${TO:+$TO -k 10}"
    restore_start=$SECONDS
    # On what this drill makes, for a later drill to judge it by (drill_gone):
    # its start, and the time its restores begin, taken once here, not as
    # each is made (a drill's 180 minutes count from this).
    MADE_LABELS=(--label "hatchabot.restore-drill.started=$(proc_start "$$")" --label "hatchabot.restore-drill.at=$(date +%s)")
    # Its databases are checked where they were restored, by the runtime
    # image's Node (scripts/volume-databases.cjs, HB-2134): one can be damaged
    # in an archive that reads whole. An image without it checks none. The
    # set's record names the volumes whose copy may be what damaged one
    # (UNSURE): in any other the agent's own file is damaged, and the copy is
    # as it should be. A record from before that says neither: all may be.
    DATABASES="$(cat scripts/volume-databases.cjs 2>/dev/null || true)"; export DATABASES
    UNSURE="$(sed -n 's/.*"liveDatabases":\[\([^]]*\)\],"damaged":\[\([^]]*\)\].*/ \1 \2 /p' "$BACKUP/backup-status.json" 2>/dev/null | tr '",' '  ' || true)"
    n=0
    for i in $order; do
      name="${VOL_NAMES[$i]}"
      if [ $((SECONDS - restore_start)) -ge "$ALL_RESTORES_SEC" ]; then
        VOL_NOTE[$i]=budget
        echo "  • $name: not restored this time — the drill's hour for restores is used up (its archive was read whole)"
        continue
      fi
      n=$((n + 1))
      DRILL_VOL="hatchabot-restore-drill-$$-$n"
      DRILL_CT="hatchabot-restore-drill-$$-$n"
      rc=0; made=0
      dk volume create --label "hatchabot.restore-drill=$DRILL_OWNER" "${MADE_LABELS[@]}" "$DRILL_VOL" >/dev/null || made=$?
      files=""; bad=""
      if [ "$made" -eq 0 ]; then
        # As root, then chown — the same rules as the provider's importState:
        # a FRESH volume is root-owned, so extracting as the image's uid-1000
        # user fails on the first mkdir (the new-machine case). The layout
        # check counts files under agents/ in the restored volume.
        # --sig-proxy=false: a TERM (the time limit's, or the app's) ends the
        # client; passed on, the container's shell (PID 1) ignored it, and a
        # restore over its time read as a failed one (exit 137). The
        # container is removed just below, or by the trap.
        files="$(${T:+$T $PER_RESTORE_SEC} docker run --rm --name "$DRILL_CT" --label "hatchabot.restore-drill=$DRILL_OWNER" "${MADE_LABELS[@]}" --sig-proxy=false \
          --network none --memory "$LIM_MEMORY" --memory-swap "$LIM_MEMORY" --cpus "$LIM_CPUS" --pids-limit 256 \
          --security-opt no-new-privileges --user root --entrypoint bash \
          -v "$DRILL_VOL:/data" -v "${VOL_TGZ[$i]}:/in/vol.tgz:ro" -e DATABASES "$IMAGE" \
          -c 'cd /data && tar xzf /in/vol.tgz --no-same-owner && chown -R 1000:1000 /data && { find /data/.openclaw/agents /data/agents -type f 2>/dev/null | wc -l; } && { [ -z "$DATABASES" ] || node --no-warnings -e "$DATABASES" check /data 2>&1 || true; }' \
          </dev/null)" || rc=$?
      else rc="$made"
      fi
      dk rm -f "$DRILL_CT" >/dev/null 2>&1 || true
      dk volume rm -f "$DRILL_VOL" >/dev/null 2>&1 || true
      DRILL_CT=""; DRILL_VOL=""
      bad="$(awk '/^@db damaged / && n++ < 3 { print substr($0, 13) }' <<<"$files")"
      files="$(sed 1q <<<"$files" | tr -dc '0-9')"
      # Its throwaway volume not made in its minute (124, or 137 when the
      # client had to be killed): docker's, not the restore's 15 minutes,
      # nor the archive's.
      if unanswered "$made"; then
        VOL_REST[$i]=0; VOL_NOTE[$i]=nodocker; fail=1
        echo "  ✗ $name: docker did not answer within $DOCKER_CALL_SEC seconds when asked for a throwaway volume — not restored" >&2
      elif [ "$rc" -eq 124 ]; then
        VOL_REST[$i]=0; VOL_NOTE[$i]=timeout; fail=1
        echo "  ✗ $name: restoring it took longer than $((PER_RESTORE_SEC / 60)) minutes — stopped" >&2
      elif [ "$rc" -ne 0 ]; then
        VOL_REST[$i]=0; VOL_NOTE[$i]=extract; fail=1
        echo "  ✗ $name: failed to extract into a fresh volume (exit $rc)" >&2
      elif [ -z "$files" ] || [ "$files" -eq 0 ]; then
        VOL_REST[$i]=0; VOL_NOTE[$i]=layout; fail=1
        echo "  ✗ $name: restored, but the OpenClaw layout is missing" >&2
      elif [ -n "$bad" ] && { [ -z "$UNSURE" ] || [[ "$UNSURE" == *" $name "* ]]; }; then
        VOL_REST[$i]=0; VOL_NOTE[$i]=database; fail=1
        echo "  ✗ $name: restored, but a database in it is damaged: ${bad//$'\n'/; }" >&2
      else
        VOL_REST[$i]=1
        echo "  ✓ $name restores: $files files under agents/"
        [ -z "$bad" ] || echo "    ⚠ a database in it is damaged, as it is in the agent itself: ${bad//$'\n'/; }"
      fi
    done
  fi
fi

echo
if [ "$fail" -eq 0 ]; then
  echo "✅ Restore drill passed — this backup would bring the system back."
else
  echo "❌ Restore drill FAILED — fix this before you need the backup." >&2
  exit 1
fi
