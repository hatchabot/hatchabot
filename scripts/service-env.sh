# How the service is told its settings, read as it reads them, for the
# scripts that start it, ask it, back it up or take it away: .env by the
# rules of whatever runs the service (systemd_major, SYSTEMD_ENV_JS,
# env_named), the port it listens on (service_port), the note a rollback
# leaves beside its database (rolled_back_note, mark_rolled_back), whether
# a start is busy with its database (schema_work_live, schema_work_going,
# schema_work_wait), and the docker context its start pinned
# (service_docker_context).
# Definitions only, never run on its own: one copy, where restart.sh,
# setup-host.sh, first-run-link.sh, upgrade-helpers.sh, backup-volumes.sh,
# restore-drill.sh and uninstall.sh each kept their own and tests held them
# equal, so a fix to how .env is read was made seven times (HB-1634).
#
# How each script reads it:
#  - upgrade.sh and deploy-release.sh, by its git blob id (SERVICE_ENV_BLOB,
#    beside HELPERS_BLOB, and for the same reasons: they run while the
#    release under them changes; test/upgradeHelpers.test.ts holds both ids
#    to their files, and says what to write when they are not).
#  - restart.sh, setup-host.sh, first-run-link.sh, backup-volumes.sh,
#    restore-drill.sh and uninstall.sh, from beside them (scripts/ of their
#    own tree), as they read backup-owner.sh: each runs from a whole release,
#    after its checkout or bundle swap, never during one. Not found, each
#    stops before it does anything that needs it and says so; the drill,
#    which the app runs with the service's settings already in its
#    environment, goes on without .env and says so.
#  - with-docker.sh, from beside it, in a subshell, for its probe of Docker
#    only (service_docker_context): not found, the probe asks the current
#    context, as before.
# The scripts of releases before this file keep their own copies, and never
# read it.

# A rollback, written down for the next start (HB-0840). What Hatchabot keeps
# for each agent to take up after a restart (agent_holds, from v2.191.0) is
# neither served nor cleared by a release from before it, nor a kind of it by
# a release from before that kind, and the next upgrade took it up days or
# weeks on. So, just before the restart onto the release gone back to, the
# time goes in <database>.rolled-back, beside the database, and the first
# start of a release that knows the table lets go of every hold kept before
# it (src/store/rollbackMark.ts). The database is found as the service finds
# it: HATCHABOT_DB (or AGENTCLAW_DB) in .env, else data/hatchabot.sqlite.
# Never fails the rollback.
# mark_rolled_back DIR [RECORD]
# RECORD, the run's record: for a note the run may take away again (an older
# release named, which may never start: unmark_rolled_back). The note already
# there, if any, is kept whole in <note>.prev, to be put back then: written
# over and then removed, a note kept for a later release's holds, or after a
# drop the database refused, was lost (HB-1455). With none there, or no
# RECORD, a .prev an earlier run left goes, never to be put back over this
# note. Then the record says `noted <time>`, so that the repair of a run cut
# off before it could take the note away does it.
mark_rolled_back() {
  local note mark at
  systemd_major "$1/.env"   # here, so that it is asked once a run, not in each reading
  note="$(rolled_back_note "$1")"; mark="${note#*:}"
  [ -n "$mark" ] || return 0
  [ "${note%%:*}" != unread ] || echo "Could not read $1/.env to find the database (node failed, or with none to read it with, it has a line bash cannot read as systemd does), so this rollback is written down beside the one the service opens when .env names none, ${mark%.rolled-back}. If .env names another (HATCHABOT_DB), the next start may take up what the release left had still to do for its agents."
  if [ ! -d "$(dirname "$mark")" ]; then
    [ "${note%%:*}" != named ] || echo "The folder of the database .env names (${mark%.rolled-back}) is not there, so this rollback was not written down beside it: the next start may take up what the release left had still to do for its agents."
    return 0
  fi
  # The advice gives the rollback's own time: typed later, the time then let
  # go of what the release gone back to kept since (review of HB-0840).
  at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # A .prev left there once the release named comes up is harmless: it goes
  # back only over the note written with it (unmark_rolled_back), and goes
  # at the next note. Without RECORD too: a note for a release that ran stands
  # for every hold kept before it, the .prev's too, and a repair put one left
  # back over it (review of HB-1456).
  if [ -n "${2:-}" ] && [ -f "$mark" ]; then cp -p "$mark" "$mark.prev" 2>/dev/null || rm -f "$mark.prev" 2>/dev/null || true
  else rm -f "$mark.prev" 2>/dev/null || true; fi
  [ -z "${2:-}" ] || printf 'noted %s\n' "$at" >> "$2" 2>/dev/null || true
  { printf '%s\n' "$at" > "$mark.tmp" && mv -f "$mark.tmp" "$mark"; } 2>/dev/null || {
    rm -f "$mark.tmp" 2>/dev/null || true
    echo "Could not write $mark (a full disk?), so the next start may take up what the release left had still to do for its agents. Once there is room: printf '%s\n' $at > \"$mark\""
  }
  return 0
}
# systemd_major FILE: the first number of `systemctl --version`, in
# SYSTEMD_MAJOR, for the reader of systemd's rules (`systemd`, in node). From
# v254 a line after a comment that ends in a backslash is a line of its own;
# before, it went on the comment. Read always the old way, `# C:\data\` and
# then a HATCHABOT_DB line named the database to systemd 254 and nothing here
# (HB-1457). Asked once, and only of a FILE with a backslash at the end of a
# line, the one place the two differ. With no systemctl to ask, empty: read as
# v254 reads, as no systemd reads .env there (on Linux Hatchabot runs as a
# systemd unit; a Mac's launchd job sources .env with bash, which reads that
# line too), and that is the rule of every systemd since 2023 and of
# Hatchabot's own readers. Never taken from the environment: one a caller
# exported chose the rule, so it is unset here, before any reading.
unset SYSTEMD_MAJOR
systemd_major() {
  [ -z "${SYSTEMD_MAJOR+x}" ] || return 0
  LC_ALL=C grep -q -e '\\$' -e $'\\\\\r' "$1" 2>/dev/null || return 0
  SYSTEMD_MAJOR="$( { systemctl --version 2>/dev/null || true; } | sed -n '1s/^[^0-9]*\([0-9][0-9]*\).*/\1/p')"
}
# SYSTEMD_ENV_JS: systemd's EnvironmentFile rules, `systemd(text, ver)` in
# node (ver: SYSTEMD_MAJOR). env_named reads the names it is asked for by
# it; backup-volumes.sh, restore-drill.sh and uninstall.sh read a whole .env
# by it, each with lines of its own after it: node -e "$SYSTEMD_ENV_JS"'…'.
SYSTEMD_ENV_JS='
    // EnvironmentFile, state by state as systemd reads it (parse_env_file).
    const systemd = (t, ver) => {
      // ver: the first number of `systemctl --version` (systemd_major). Before v254 a comment ending in a
      // backslash went on over the next line; from v254, and with no systemctl to ask, that line is read.
      const joins = Number(ver) > 0 && Number(ver) < 254;
      const out = {}; let st = "prekey", k = "", v = "", lw = -1;
      // lw: where the run of spaces and tabs at the end of the value starts (last_value_whitespace in
      // systemd), the only part trimmed: an escaped space or tab is kept, as systemd keeps it.
      const done = () => { if (k) out[k] = lw >= 0 ? v.slice(0, lw) : v; k = ""; v = ""; lw = -1; st = "prekey"; };
      for (const c of t) {
        const nl = c === "\n" || c === "\r", ws = c === " " || c === "\t" || nl;
        if (st === "prekey") { if (c === "#" || c === ";") st = "comment"; else if (!ws) { k = c; st = "key"; } }
        else if (st === "comment") { if (c === "\\") st = "commentesc"; else if (nl) st = "prekey"; }
        else if (st === "commentesc") st = nl && !joins ? "prekey" : "comment";
        else if (st === "key") { if (nl) { k = ""; st = "prekey"; } else if (c === "=") { k = k.replace(/[ \t]+$/, ""); st = "prevalue"; } else k += c; }
        else if (st === "prevalue") { if (nl) done(); else if (c === "\x27") st = "single"; else if (c === "\"") st = "double"; else if (c === "\\") st = "esc"; else if (!ws) { v += c; st = "value"; } }
        else if (st === "value") { if (nl) done(); else if (c === "\\") { st = "esc"; lw = -1; } else { if (c !== " " && c !== "\t") lw = -1; else if (lw < 0) lw = v.length; v += c; } }
        else if (st === "esc") { st = "value"; if (!nl) v += c; }
        else if (st === "single") { if (c === "\x27") st = "prevalue"; else v += c; }
        else if (st === "double") { if (c === "\"") st = "prevalue"; else if (c === "\\") st = "doubleesc"; else v += c; }
        else if (st === "doubleesc") { st = "double"; if (c !== "\n") v += "\"\\`$".includes(c) ? c : "\\" + c; }
      }
      // The end of the file ends a value as a newline does, quoted or escaped as far as it went, as
      // systemd keeps it: a quote never closed, or a backslash last, lost its key here.
      if (["prevalue", "value", "esc", "single", "double", "doubleesc"].includes(st)) done();
      return out;
    };
'
env_named() {
  # ENV_READ: 1 once .env was read through (a node that failed reads nothing;
  # with no node on Linux, only what bash reads as systemd does, below).
  # A HATCHABOT_ name is read under its name from before the rename too
  # (AGENTCLAW_), which the service takes when the new one is not set
  # (applyLegacyEnv): a pre-rename AGENTCLAW_IMAGE was the service's image,
  # and the upgrade's and setup's was the default (HB-1379).
  local kv k
  local -a names=()
  for k in "$@"; do
    names+=("$k")
    case "$k" in
      HATCHABOT_*) names+=("AGENTCLAW_${k#HATCHABOT_}") ;;
    esac
  done
  ENV_READ=''
  systemd_major .env
  for k in "${names[@]}"; do printf -v "ENV_$k" '%s' ''; printf -v "ENVSET_$k" '%s' ''; done
  # The reading, in the < <( ... ) below, says what it is here: bash 3.2
  # finds where one ends by its quotes and parentheses, comments in it too
  # (review of HB-1529).
  # - On a Mac, as the launchd job sources it (launchd-plist.sh): by
  #   /bin/bash, with launchd's few settings and nothing on its input; the
  #   PATH is this shell's, not the job's own (the plist's). In a subshell of
  #   this one it had the caller's whole environment, its shell's variables
  #   and its input (HB-1381).
  # - With no node to ask (a restart from cron or a bare ssh, with an nvm
  #   node off its PATH): what bash reads as systemd does, NAME=value with
  #   spaces or tabs around the = (only those: systemd keeps a form feed or a
  #   vertical tab) and the value whole, or quoted whole, on its line. A file
  #   with a carriage return or a backslash at a line's end, or with a value
  #   on any line that opens a quote it does not close on that line (systemd
  #   reads on into the lines after it, and they are no settings of their
  #   own), is left unread, and so is a value asked for that is quoted any
  #   other way or has a backslash in it. Unread whenever node was not
  #   there, a restart asked plain http on port 8080, and failed a listener
  #   the sed it replaced had found (review of HB-1529).
  # - Otherwise by systemd's rules, in node.
  while IFS= read -r -d '' kv; do
    k="${kv%%=*}"
    [ "$k" != . ] || { ENV_READ=1; continue; }
    printf -v "ENV_$k" '%s' "${kv#*=}"; printf -v "ENVSET_$k" '%s' 1
  done < <(
    if [ "$(uname -s)" = Darwin ]; then
      set +eu
      lj=(HOME="$HOME" PATH="$PATH")
      for k in USER LOGNAME SHELL TMPDIR; do [ -z "${!k:-}" ] || lj+=("$k=${!k}"); done
      env -i "${lj[@]}" /bin/bash -c 'for k in "$@"; do unset "$k"; done; set -a; . ./.env >/dev/null 2>&1; set +a
        for k in "$@"; do [ -z "${!k+x}" ] || printf "%s=%s\0" "$k" "${!k}"; done; printf ".=\0"' launchd-job "${names[@]}" </dev/null
    elif ! command -v node >/dev/null 2>&1; then
      set +e
      sp=$' \t'
      [ -r .env ] || exit 0
      LC_ALL=C grep -q -e $'\r' -e '\\$' .env 2>/dev/null && exit 0
      while IFS= read -r kv || [ -n "$kv" ]; do
        kv="${kv#"${kv%%[!$sp]*}"}"
        [ -n "$kv" ] && [ "${kv:0:1}" != "#" ] && [ "${kv:0:1}" != ";" ] && [[ "${kv:1}" == *=* ]] || continue
        kv="${kv:1}"; kv="${kv#*=}"; kv="${kv#"${kv%%[!$sp]*}"}"; kv="${kv%"${kv##*[!$sp]}"}"
        [[ "$kv" == [\'\"]* ]] || continue
        [[ "$kv" == \'*\' && "${kv:1:${#kv}-2}" != *\'* ]] || [[ "$kv" == \"*\" && "${kv:1:${#kv}-2}" != *[\"\\]* ]] || exit 0
      done < .env
      for k in "${names[@]}"; do
        kv="$(LC_ALL=C grep -E "^[$sp]*$k[$sp]*=" .env 2>/dev/null | tail -n 1)"
        [ -n "$kv" ] || continue
        kv="${kv#*=}"; kv="${kv#"${kv%%[!$sp]*}"}"; kv="${kv%"${kv##*[!$sp]}"}"
        if [[ "$kv" == \'*\' && "${kv:1:${#kv}-2}" != *\'* ]]; then kv="${kv:1:${#kv}-2}"
        elif [[ "$kv" == \"*\" && "${kv:1:${#kv}-2}" != *[\"\\]* ]]; then kv="${kv:1:${#kv}-2}"
        elif [[ "$kv" == [\'\"]* || "$kv" == *\\* ]]; then exit 0
        fi
        printf '%s=%s\0' "$k" "$kv"
      done
      printf '.=\0'
    else
      node -e "$SYSTEMD_ENV_JS"'
    const out = systemd(require("node:fs").readFileSync(".env", "utf8"), process.argv[1]);
    for (const k of process.argv.slice(2)) if (Object.prototype.hasOwnProperty.call(out, k)) process.stdout.write(k + "=" + out[k] + "\0");
    process.stdout.write(".=\0");' "${SYSTEMD_MAJOR:-}" "${names[@]}" 2>/dev/null || true
    fi
  )
  for k in "$@"; do
    case "$k" in
      HATCHABOT_*) ;;
      *) continue ;;
    esac
    kv="ENVSET_$k"; [ -z "${!kv}" ] || continue
    kv="ENVSET_AGENTCLAW_${k#HATCHABOT_}"; [ -n "${!kv}" ] || continue
    kv="ENV_AGENTCLAW_${k#HATCHABOT_}"
    printf -v "ENV_$k" '%s' "${!kv}"; printf -v "ENVSET_$k" '%s' 1
  done
}
# service_port VALUE: the port the service listens on with VALUE as its PORT,
# read as the service reads it (Number(), as doctor's servicePort): 8080 when
# it is unset, empty or no number. On Linux a " # note" after the value is
# part of it, as systemd keeps it: the service then listens on 8080, as for
# no PORT (before 2.193.0 it did not start), and a URL with that value in it
# is none at all (HB-1529). With no node to ask, digits alone are a port,
# with the ASCII white space Number takes off around them taken off too (a
# form feed systemd keeps; review of HB-1529).
service_port() {
  local n ws=$' \t\n\v\f\r'
  node -e 'process.stdout.write(String(Number(process.argv[1]) || 8080))' -- "$1" 2>/dev/null && return 0
  n="${1#"${1%%[!$ws]*}"}"; n="${n%"${n##*[!$ws]}"}"
  case "$n" in
    ''|*[!0-9]*) echo 8080 ;;
    *)
      n="${n#"${n%%[!0]*}"}"   # the zeros it starts with dropped, as Number reads them
      echo "${n:-8080}" ;;
  esac
}
# rolled_back_note DIR: where mark_rolled_back writes, for the service in
# DIR: beside the database it opens, `named:<note>` when .env names it,
# `default:<note>` when it does not, `unread:<note>` (the default's) when a
# .env is there but could not be read (no node, or one that failed: said, not
# passed by), or `none:` when .env names none (an empty
# HATCHABOT_DB: a database the service makes anew at each start). .env is read
# as the service reads it (env_named: systemd's EnvironmentFile rules on
# Linux, where a quoted value or an escaped space is as systemd keeps it and a
# " # ..." after a value is part of it; the launchd job's bash on a Mac):
# HATCHABOT_DB, else AGENTCLAW_DB (the name before the rename), else
# data/hatchabot.sqlite, or data/agentclaw.sqlite when only that is there.
# Read with sed, a comment taken off, `My\ Data` named a folder that is not
# there, and a note written for systemd's value was not where the service
# looked (review of HB-0840).
rolled_back_note() {
  ( cd "$1" 2>/dev/null || exit 0
    env_named HATCHABOT_DB AGENTCLAW_DB
    local db how=named
    if [ -n "$ENVSET_HATCHABOT_DB" ]; then db="$ENV_HATCHABOT_DB"
    elif [ -n "$ENVSET_AGENTCLAW_DB" ]; then db="$ENV_AGENTCLAW_DB"
    else
      how=default; [ -n "$ENV_READ" ] || [ ! -e .env ] || how=unread
      db=data/hatchabot.sqlite
      [ -e "$db" ] || [ ! -e data/agentclaw.sqlite ] || db=data/agentclaw.sqlite
    fi
    [ -n "$db" ] || { printf 'none:\n'; exit 0; }
    case "$db" in
      /*) ;;
      *) db="$1/$db" ;;
    esac
    printf '%s:%s\n' "$how" "$db.rolled-back" )
}

# A start busy with its database (HB-1634). The first start of a release that
# changes the database in a way the release before cannot read copies it
# first, then runs the steps (src/store/schemaCopy.ts), and a big database on
# a slow disk (an SD card, a hard disk) can take longer than a health check's
# usual wait: every upgrade to that release rolled back, perhaps as the steps
# finished. While it works, each process at it keeps a marker of its own
# beside the database, <database>.schema-work.<its pid> (in it: its pid,
# since when, what it does): a CLI command that opens the release while the
# service copies has its own, and ends without touching the service's.
# boot_secs: when the machine started, in seconds since 1970 (btime in
# Linux's /proc/stat, a Mac's kern.boottime); nothing when it cannot say.
boot_secs() {
  local b=""
  b="$(sed -n 's/^btime \([0-9][0-9]*\)$/\1/p' /proc/stat 2>/dev/null)" || b=""
  [ -n "$b" ] || b="$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/^{ sec = \([0-9][0-9]*\),.*/\1/p')" || b=""
  printf '%s' "$b"
}
# schema_work_live DB: the pids of the processes busy with DB now, on one
# line: each <DB>.schema-work.<pid> whose process is alive (kill -0, or ps
# for another user's, which kill -0 cannot signal), and that was written
# since the machine started: one from before (a power cut mid-copy) names a
# pid that is another process's since. A marker passed over here is removed
# by the next start. Read so that nothing it reads can print.
schema_work_live() {
  local f pid at boot live=""
  boot="$(boot_secs)"
  for f in "$1".schema-work.*; do
    [ -f "$f" ] || continue
    pid="${f##*.schema-work.}"
    case "$pid" in
      ''|0*|*[!0-9]*) continue ;;
    esac
    if [ -n "$boot" ]; then
      at="$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null)" || at=""
      case "$at" in
        ''|*[!0-9]*) ;;
        *) [ "$at" -ge "$boot" ] || continue ;;
      esac
    fi
    if kill -0 "$pid" 2>/dev/null || ps -p "$pid" >/dev/null 2>&1; then live="$live $pid"; fi
  done
  printf '%s' "${live# }"
}
# schema_work_going DB: 0 while a process is busy with DB (schema_work_live),
# 1 otherwise.
schema_work_going() {
  [ -n "$(schema_work_live "$1")" ]
}
# schema_work_wait DIR: a health wait's question after each probe that
# failed, for the service in DIR (its database found as rolled_back_note
# finds it, once). The starts it waits for are those it first saw busy, and
# any that opened the database while one of them still was (a CLI command
# beside the service; WORK_PIDS). 0: one of them is still busy, and the wait began (WORK_START,
# its SECONDS) less than HATCHABOT_RESTART_COPY_WAIT_SECS ago (1800, 30
# minutes; WORK_END is then): the caller's usual wait counts again from now,
# so the rest of the start has its usual time once the work is done. 2:
# still busy at that bound: the caller waits no longer than its usual time
# from its start, nor past the bound. 3: none of them is busy, but another
# process is: the start was restarted while it changed the database (a start
# that fails there, restarted every few seconds by systemd, copies again each
# time and never gets done): from then on 3, and the caller's wait goes on
# from where it was, no longer. 1: not busy. Says once that it waits, once
# that the work is over (done, or the start ended: a start restarted is said
# when the next one is seen), once that the bound came, once that the start
# restarted. Its state is in WORK_*: a new wait sets WORK_START and unsets
# WORK_END.
schema_work_wait() {
  local note live p mine=""
  if [ -z "${WORK_END:-}" ]; then
    WORK_SECS="${HATCHABOT_RESTART_COPY_WAIT_SECS:-1800}"
    case "$WORK_SECS" in
      ''|*[!0-9]*) WORK_SECS=1800 ;;
    esac
    # In base 10, as service_port reads a port: the zeros it starts with
    # dropped (bash reads 090 as octal; 10# is a form the kit's scan stops at).
    WORK_SECS="${WORK_SECS#"${WORK_SECS%%[!0]*}"}"
    WORK_SECS=$((${WORK_SECS:-0}))
    WORK_END=$((${WORK_START:-$SECONDS} + WORK_SECS))
    WORK_SAID=""; WORK_PIDS=""
    if [ $((WORK_SECS % 60)) = 0 ]; then WORK_FOR="$((WORK_SECS / 60)) minutes"; else WORK_FOR="$WORK_SECS seconds"; fi
    note="$(rolled_back_note "$1")" || note=""
    case "${note%%:*}" in
      none|'') WORK_DB="" ;;
      *) WORK_DB="${note#*:}"; WORK_DB="${WORK_DB%.rolled-back}" ;;
    esac
  fi
  [ -n "$WORK_DB" ] || return 1
  [ "$WORK_SAID" != restarted ] || return 3
  live="$(schema_work_live "$WORK_DB")" || live=""
  [ -n "$WORK_PIDS" ] || [ -z "$live" ] || WORK_PIDS=" $live "
  for p in $live; do
    case "$WORK_PIDS" in
      *" $p "*) mine="$p" ;;
    esac
  done
  if [ -n "$mine" ]; then
    for p in $live; do
      case "$WORK_PIDS" in
        *" $p "*) ;;
        *) WORK_PIDS="$WORK_PIDS$p " ;;
      esac
    done
    if [ "$SECONDS" -lt "$WORK_END" ]; then
      [ -n "$WORK_SAID" ] || echo "Hatchabot's start is copying its database before a change to its form, or making that change ($WORK_DB.schema-work.$mine): waiting for it, up to $WORK_FOR, then for the rest of the start."
      WORK_SAID=waiting
      return 0
    fi
    [ "$WORK_SAID" = bound ] || echo "Hatchabot's start is still busy with its database after $WORK_FOR ($WORK_DB.schema-work.$mine): not waiting longer for it."
    WORK_SAID=bound
    return 2
  fi
  if [ -n "$live" ]; then
    echo "Hatchabot's start restarted while changing its database (a new start is at it: $WORK_DB.schema-work.${live%% *}): not waiting longer for it."
    WORK_SAID=restarted
    return 3
  fi
  if [ "$WORK_SAID" = waiting ]; then
    echo "Hatchabot's start is no longer busy with its database: waiting for the rest of the start."
    WORK_SAID=done
  fi
  return 1
}

# The docker context Hatchabot's service runs its agents on (HB-1724), for
# a script that runs docker on its behalf from a shell or a timer of its own
# (HB-1728): the start writes the name as the first line of
# <database>.docker-context, beside its database, and later starts stay on
# it (src/providers/dockerContext.ts, pinDockerContext; HB-1732). Exported
# as DOCKER_CONTEXT, so this script's docker calls go to the daemon the
# service runs its agents on, not to the context the docker CLI's config
# names now: Docker Desktop on Linux makes its own current when it opens,
# and the nightly backup then found none of the agents' volumes. Left alone
# when DOCKER_HOST or DOCKER_CONTEXT is set (in the environment, or from .env
# read before), as the service's pin is. The file a service now stopped left
# still names where its agents are. `docker context inspect` asks no daemon.
# The start's one rule (HB-1732 review): only the client's own word that it
# has no context by that name (CLI 23 on: `context "x": context not found`;
# `context "x" not found`; 20.10: `context "x" does not exist`) moves the run
# off it, to the current context, as a start of the service does while it is
# missing; any other failure to confirm it (killed at the time limit, a
# client that cannot run, another error) keeps it, said. A record it does
# not use (that word; not a regular file of at most 4096 bytes, as the app
# reads it: a FIFO would hold the read; no context name) is said, with $2
# after it (by default: what the run and the service do instead), and it
# returns 1, so a caller for whom that is not safe (uninstall.sh --purge)
# can stop. The ask has $3 seconds (10 by default; with-docker.sh gives its
# probe's 5, HB-1732 review 2), when timeout or gtimeout is there.
# service_docker_context DB_PATH [WHAT_FOLLOWS] [SECONDS]
service_docker_context() {
  local rec="$1.docker-context" name="" why="" t tmo size said rc host="${DOCKER_HOST:-}" ctx="${DOCKER_CONTEXT:-}"
  local follows="${2:-}" gone="" limit="${3:-10}"
  [ -z "${host//[[:space:]]/}" ] && [ -z "${ctx//[[:space:]]/}" ] || return 0
  [ -e "$rec" ] || [ -L "$rec" ] || return 0
  if [ -L "$rec" ] || [ ! -f "$rec" ]; then why="not a regular file"
  else
    size="$(wc -c < "$rec" | tr -d '[:space:]')"
    if [ "${size:-0}" -gt 4096 ]; then why="larger than 4096 bytes"
    else
      IFS= read -r name < "$rec" || true
      case "$name" in
        ''|[!A-Za-z0-9]*|*[!A-Za-z0-9_.+-]*) why="not a docker context name"; name="${name:0:120}" ;;
        *)
          t="$(command -v timeout 2>/dev/null || command -v gtimeout 2>/dev/null || true)"
          # The timeout is one word (an array), whatever its folder is named (HB-1777).
          tmo=(); [ -z "$t" ] || tmo=("$t" -k 2 "$limit")
          rc=0; said="$(${tmo[@]+"${tmo[@]}"} docker context inspect --format '{{.Name}}' "$name" 2>&1)" || rc=$?
          if [ "$rc" = 0 ] && [ "${said##*$'\n'}" = "$name" ]; then
            export DOCKER_CONTEXT="$name"
            return 0
          fi
          case "$rc" in
            124|137) why="docker context inspect did not answer in $limit s" ;;
            *) why="$(printf '%s' "$said" | tr '\n' ' ')"; why="${why% }"; [ "${#why}" -le 300 ] || why="${why: -300}" ;;
          esac
          case "$said" in
            *"context \"$name\": context not found"*|*"context \"$name\" not found"*|*"context \"$name\" does not exist"*) gone=1 ;;
            *)
              export DOCKER_CONTEXT="$name"
              echo "  ⚠ The docker client did not confirm the docker context \"$name\" Hatchabot's service runs its agents on ($rec) (${why:-it did not say why}): this run goes to it all the same, as the service does." >&2
              return 0 ;;
          esac ;;
      esac
    fi
  fi
  if [ -n "$gone" ]; then
    [ -n "$follows" ] || follows="this run goes to the docker CLI's current context instead, as a start of the service does while it is missing; the record is kept, for when it is back. If it is gone for good, set DOCKER_CONTEXT=<the context to use> in .env, then restart Hatchabot."
    echo "  ⚠ The docker context \"$name\" Hatchabot's service runs its agents on ($rec) is not in the docker client now ($why): $follows" >&2
    return 1
  fi
  [ -n "$follows" ] || follows="this run goes to the docker CLI's current context instead, as the service's next start does, which writes down the context it pins in its place. Or set DOCKER_CONTEXT in .env."
  if [ -n "$name" ]; then
    echo "  ⚠ The record of the docker context Hatchabot's service runs its agents on ($rec) names \"$name\", which is no docker context name: $follows" >&2
  else
    echo "  ⚠ The record of the docker context Hatchabot's service runs its agents on ($rec) cannot be read (${why}): $follows" >&2
  fi
  return 1
}

# ---- The last definition here ----
# A script that has it has every one above.
service_env_end() { :; }
