#!/usr/bin/env bash
# Removes a Hatchabot install — the reverse of scripts/setup-host.sh.
#
#   ./scripts/uninstall.sh              # stop it: service, units, CLI link; agents stopped
#   ./scripts/uninstall.sh --purge      # …and the data: volumes, database, images, network
#   ./scripts/uninstall.sh --purge --backups --yes
#   ./scripts/uninstall.sh --installed  # the install the service runs, from another clone
#   ./scripts/uninstall.sh --purge --forget-runners  # …though agents on a runner keep running there
#   ./scripts/uninstall.sh --purge-anyway  # --purge, though Docker has none of the agents its database names
#
# Without --purge NOTHING you would miss is deleted: agent volumes (memory,
# files, members), the database, the backups and the runtime image all stay,
# so re-running setup-host.sh brings the same fleet back. --purge is the clean
# slate, and it asks you to type the word first.
#
# The clone you are standing in is never deleted — the last line tells you how.
# It acts on the install it lives in; when the service runs from another one,
# it refuses unless --installed says to act on that one instead.
set -uo pipefail
CDPATH="" cd "$(dirname "$0")/.." || exit 2
REPO="$PWD"
case "$REPO" in *$'\n'*) echo "The checkout path contains a newline. Nothing was removed." >&2; exit 2 ;; esac
readonly HERE="$REPO"  # this script's own clone, where its helpers are (REPO can become the service's install, below)

PURGE=0; BACKUPS=0; ASSUME_YES=0; INSTALLED=0; FORGET_RUNNERS=0; PURGE_ANYWAY=0
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    --purge-anyway) PURGE=1; PURGE_ANYWAY=1 ;;
    --backups) BACKUPS=1 ;;
    --installed) INSTALLED=1 ;;
    -y|--yes) ASSUME_YES=1 ;;
    --forget-runners) FORGET_RUNNERS=1 ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)"; exit 2 ;;
  esac
done

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }
# shell_word VALUE: VALUE as one word of a shell command line, in single
# quotes. Each command this prints with a path in it gives the path so: in
# double quotes, a $, a backtick or a quote in it was read as something else
# when pasted (HB-1986). Printed by printf with a format of its own, never
# echo: with bash's xpg_echo on, echo read a \t in a path as a tab (review,
# point 14).
SHELL_WORD_SED="s/'/'\\\\''/g"
shell_word() { printf "'%s'" "$(printf '%s' "$1" | sed "$SHELL_WORD_SED")"; }
NL=$'\n'
# dir_state DIR: 0 when there is anything in it, 1 when it is empty or not
# there, 2 when that cannot be told (not a folder, or one it cannot read).
dir_state() {
  local e
  { [ -e "$1" ] || [ -L "$1" ]; } || return 1
  [ -d "$1" ] && [ -r "$1" ] && [ -x "$1" ] || return 2
  for e in "$1"/* "$1"/.[!.]* "$1"/..?*; do { [ -e "$e" ] || [ -L "$e" ]; } && return 0; done
  return 1
}
# env_value VALUE: VALUE as a line of .env holds it so that systemd's
# EnvironmentFile and the launchd job's bash read it the same: in double
# quotes, with \ " $ and ` escaped (review, point 11). Each
# line this prints for .env gives its value so: unquoted, a space or a $ in a
# path broke the line when the service read .env (release review of wave 6).
ENV_VALUE_SED='s/[\\"$`]/\\&/g'
env_value() { printf '"%s"' "$(printf '%s' "$1" | sed "$ENV_VALUE_SED")"; }

# With sudo this is root, and Hatchabot is a service of the user the checkout
# belongs to. Root's home folder has none of its units, so each was passed
# over, a purge took the data from under the running service, and the last
# line said Hatchabot was gone (HB-2225). On a Mac sudo keeps the home folder,
# but root's launchd does not list the user's jobs, so each read as stopped.
# Refused while that user has a unit of it: with none, root may run it itself.
# The checkout's owner by what is in it ("/."), as root may reach it by a link.
user_home() { # user_home NAME: by the machine's list of users, not this shell's HOME
  if have getent; then getent passwd "$1" 2>/dev/null | cut -d: -f6
  elif have dscl; then dscl . -read "/Users/$1" NFSHomeDirectory 2>/dev/null | sed -n 's/^NFSHomeDirectory: *//p'; fi
}
if [ "$(id -u)" = 0 ]; then
  read -r _ _ CHECKOUT_OWNER _ <<<"$(ls -ld "$REPO/." 2>/dev/null)"
  OWNER_HOME="$(user_home "${CHECKOUT_OWNER:-root}")"
  if [ "${CHECKOUT_OWNER:-root}" != root ] && [ -n "$OWNER_HOME" ]; then
    for file in "$OWNER_HOME"/.config/systemd/user/hatchabot*.service "$OWNER_HOME"/.config/systemd/user/hatchabot*.timer "$OWNER_HOME"/.config/systemd/user/agentclaw*.service \
                "$OWNER_HOME"/Library/LaunchAgents/com.hatchabot.*.plist "$OWNER_HOME"/Library/LaunchAgents/com.agentclaw.*.plist; do
      { [ -e "$file" ] || [ -L "$file" ]; } || continue
      echo "✗ This is root, and Hatchabot runs as $CHECKOUT_OWNER, whose checkout this is ($file): from here it cannot see or stop the service. Nothing was stopped or removed. Log in as $CHECKOUT_OWNER and run it again without sudo." >&2
      exit 2
    done
  fi
fi

# HATCHABOT_ENV_FILE is for tests only (HB-1906): this script reads the .env in
# the install folder. Set in this shell, it may name another install's
# settings, and a purge of the wrong database cannot be undone.
if [ "$PURGE" = 1 ] && [ -n "${HATCHABOT_ENV_FILE+set}" ]; then
  echo "✗ HATCHABOT_ENV_FILE is set in this shell, and it is for tests only: a purge reads the .env in the install folder and would not follow it. Nothing was removed. Unset it (unset HATCHABOT_ENV_FILE), then try again." >&2
  exit 1
fi

# Which install? The one this script lives in. The unit names the one the
# service runs, and until 2026-10-09 that one was believed: run from a dev or
# test clone, this purged PRODUCTION's containers, volumes, data and .env.
# Now a clone that is not the service's own refuses, naming both, unless
# --installed says to act on the service's install from here.
# plutil parses XML and binary plists. -n omits its own newline; the sentinel
# keeps trailing newlines in the actual string until the caller can refuse it.
plist_string() { plutil -extract "ProgramArguments.$2" raw -expect string -n -o - "$1" 2>/dev/null; }
service_plist_dir() {
  local cmd dir
  [ "$(plist_string "$1" 0 && printf .)" = /bin/bash. ] &&
    [ "$(plist_string "$1" 1 && printf .)" = -c. ] || return 1
  cmd="$(plist_string "$1" 2 && printf .)" || return 1
  case "${cmd##* && exec }" in
    'node --import ./node_modules/tsx/dist/loader.mjs src/index.ts.'|'./node_modules/.bin/tsx src/index.ts.'|'./scripts/backup-volumes.sh.') ;;
    *) return 1 ;;
  esac
  cmd="${cmd% && exec *}"
  case "$cmd" in 'cd "'*'" && set -a && . ./.env && set +a') ;; *) return 1 ;; esac
  dir="${cmd#'cd "'}"; dir="${dir%'" && set -a && . ./.env && set +a'}"
  if [ "$dir" = "\$1" ]; then
    [ "$(plist_string "$1" 3 && printf .)" = hatchabot. ] || return 1
    plist_string "$1" 4
  else
    # The pre-v2.162 writer embedded this directory directly in shell code.
    # Only a literal absolute directory identifies an install without evaluation.
    case "$dir" in *\"*|*\$*|*\`*|*\\*) return 1 ;; /*) printf '%s' "$dir" ;; *) return 1 ;; esac
  fi
}
UNIT="$HOME/.config/systemd/user/hatchabot.service"
INSTALLED_DIR=""
if [ "$(uname -s)" = Darwin ]; then
  for p in com.hatchabot.control-plane com.agentclaw.control-plane com.hatchabot.backup com.agentclaw.backup; do
    PL="$HOME/Library/LaunchAgents/$p.plist"
    [ -e "$PL" ] || [ -L "$PL" ] || continue
    if ! PL_DIR="$(service_plist_dir "$PL" && printf .)"; then PL_DIR=""; fi
    PL_DIR="${PL_DIR%.}"
    # A job whose checkout is gone runs nothing: as the systemd unit's, it
    # leaves the choice to this clone (a stale plist must not block uninstall).
    if [[ "$PL_DIR" = /* && "$PL_DIR" != *$'\n'* ]] && [ ! -e "$PL_DIR" ] && [ ! -L "$PL_DIR" ]; then
      echo "  $PL names $PL_DIR, which is not there: it is not counted as the service's install."
      continue
    fi
    if [[ "$PL_DIR" != /* || "$PL_DIR" = *$'\n'* ]] || [ ! -d "$PL_DIR" ] ||
       { [ -n "$INSTALLED_DIR" ] && [ ! "$PL_DIR" -ef "$INSTALLED_DIR" ]; }; then
      echo "Cannot identify a single existing checkout without a newline for $PL. Nothing was removed." >&2
      printf '  If no install uses that job any more, unload and remove it (launchctl unload %s; rm %s), then run this again.\n' "$(shell_word "$PL")" "$(shell_word "$PL")" >&2
      exit 2
    fi
    INSTALLED_DIR="$PL_DIR"
  done
elif [ -f "$UNIT" ]; then
  INSTALLED_DIR="$(sed -n 's/^WorkingDirectory=//p' "$UNIT" | sed -n 1p)"
  INSTALLED_DIR="${INSTALLED_DIR/#\%h/$HOME}"
  # install-service.sh doubles a % in the folder for systemd (audit, 2026-10-29).
  INSTALLED_DIR="${INSTALLED_DIR//%%/%}"
fi
case "$INSTALLED_DIR" in *$'\n'*) echo "The service install path contains a newline. Nothing was removed." >&2; exit 2 ;; esac
# Compared as real paths: a symlinked home or a trailing slash is the same place.
if [ -n "$INSTALLED_DIR" ] && [ -d "$INSTALLED_DIR" ] && [ ! "$INSTALLED_DIR" -ef . ]; then
  if [ "$INSTALLED" != 1 ]; then
    echo "The service runs from $INSTALLED_DIR, but this script is in $REPO."
    echo "Refusing: removing the service here would take the other install's service and agents with it."
    printf '  To remove the install the service runs:  %s   (or add --installed here)\n' "$(shell_word "$INSTALLED_DIR/scripts/uninstall.sh")"
    # Not while the clone keeps a .env of its own (a key to a database, here
    # or elsewhere) or a database at its default path, as the closing line
    # gives none then (CLONE_KEEPS): it advised rm -rf all the same (HB-2009).
    # Nor while anything is in its data folder, or there is a backups folder
    # or what looks like a backup set anywhere in it (a relative backup folder
    # of another name): a purge before may have removed .env, which named it,
    # and kept them; nor when it cannot tell (review of S79, point 12).
    CLONE_OWN=""
    if [ -e "$REPO/.env" ] || [ -L "$REPO/.env" ]; then CLONE_OWN="$REPO/.env"; fi
    for f in "$REPO/data/hatchabot.sqlite" "$REPO/data/agentclaw.sqlite"; do
      [ ! -f "$f" ] || CLONE_OWN="${CLONE_OWN:+$CLONE_OWN and }$f"
    done
    if [ -z "$CLONE_OWN" ]; then
      dir_state "$REPO/data"
      case $? in 0) CLONE_OWN="$REPO/data, which is not empty" ;; 2) CLONE_OWN="$REPO/data, which cannot be read" ;; esac
      if [ -e "$REPO/backups" ] || [ -L "$REPO/backups" ]; then CLONE_OWN="${CLONE_OWN:+$CLONE_OWN and }$REPO/backups"; fi
      if [ -n "$CLONE_OWN" ]; then :
      elif SETLIKE="$(find "$REPO" \( -name node_modules -o -name .git \) -prune -o -type d \( -name '20??-??-??' -o -name 'restore-safety*' -o -name drills \) -print 2>/dev/null)"; then
        [ -z "$SETLIKE" ] || CLONE_OWN="${SETLIKE%%"$NL"*}, which looks like backups"
      else CLONE_OWN="folders in it this could not look through"; fi
    fi
    if [ -z "$CLONE_OWN" ]; then
      printf '  To remove only this clone:                rm -rf %s   (it has no service of its own)\n' "$(shell_word "$REPO")"
    else
      echo "  This clone keeps $CLONE_OWN, which may be the key to a database, a database itself, or backups: look before you remove it (it has no service of its own)."
    fi
    exit 2
  fi
  printf '\033[1mNote:\033[0m acting on the install the service runs from, %s (--installed), not this clone.\n' "$INSTALLED_DIR"
  cd "$INSTALLED_DIR" || exit 2
  REPO="$PWD"
fi
readonly REPO
readonly ENV_DIR="$REPO"
# A .env that is there but leads to no file (a link that leads nowhere, or
# round in a loop; a folder) holds settings and a key this cannot read: a
# purge went by the defaults then, and could take a database the settings
# did not name, and keep no key while the database stayed (HB-2010).
if [ "$PURGE" = 1 ] && { [ -e "$ENV_DIR/.env" ] || [ -L "$ENV_DIR/.env" ]; } && [ ! -f "$ENV_DIR/.env" ]; then
  echo "✗ $ENV_DIR/.env is there, but it cannot be followed to a file (a link that leads nowhere or round in a loop, or not a file): the settings that say which database and backup folder are this install's, and the database key, cannot be read. Nothing was removed." >&2
  printf '  If it leads to a disk that is not mounted, mount it, then run this again. If the file it led to is gone for good, remove it (rm %s), then run this again.\n' "$(shell_word "$ENV_DIR/.env")" >&2
  exit 2
fi
# Pin the executable before the service can set PATH. A native service may
# still need the invoking bundle's Node to read its own database.
if [ -x "$REPO/.node/bin/node" ]; then CLI_NODE="$REPO/.node/bin/node"
elif [ -x "$HERE/.node/bin/node" ]; then CLI_NODE="$HERE/.node/bin/node"
else
  CLI_NODE="$(type -P node || true)"
  case "$CLI_NODE" in /*|'') ;; *) CLI_NODE="$PWD/$CLI_NODE" ;; esac
fi
readonly CLI_NODE
if [ -n "$CLI_NODE" ]; then node() { "$CLI_NODE" "$@"; }; fi
# shellcheck source=scripts/cli-launcher.sh
if [ -r "$HERE/scripts/cli-launcher.sh" ]; then . "$HERE/scripts/cli-launcher.sh"; fi

# Where the data lives, read as the service and its nightly backup read it.
# Sourced on Linux, a passphrase key with a $ or a quote read as something else
# than they read it, so --backups took this install's own sets for another's and
# kept them (HB-0376), and a $(...) in .env ran. Through Node's parser instead, a
# # in a value was cut where systemd keeps it, and on a Mac nothing was expanded
# where launchd's job expands it: --purge then found no database at a $HOME path
# and deleted the key beside it. So, by what runs the service:
#  - Linux: systemd's EnvironmentFile, whose rules the reader below follows. No
#    expansion, nothing runs, and a # inside a value is part of it.
#  - a Mac: the launchd job sources .env (launchd-plist.sh), so it is sourced
#    here too. That runs nothing the service does not run at every start.
# A backup run by hand read .env with Node's parser (backup-volumes.sh, until
# HB-1065 made it read .env as this does), so an older set may carry that
# reading's key: kept as ENV_ALT_*, and also tried for a path not found the
# other way. With no node (the service cannot have run on this
# either) it is sourced, for the folders; the key has no use then.
# Every setting is .env's or its default, never the shell's: the service gets
# its settings from .env alone (neither the unit nor the launchd job sets one).
# What this goes by to delete or keep (the key, HATCHABOT_DB,
# HATCHABOT_BACKUP_DIR, the prefix, image and network) was taken from the
# shell that ran it whenever .env had no line for it: another install's key
# marked that install's backup sets as this one's, and --backups deleted them
# (HB-1066 review), and another install's HATCHABOT_DB was the database
# --purge deleted, its agents with it (HB-1052's harm). So every HATCHABOT_*
# and AGENTCLAW_* name is cleared first, and the ones it would have gone by
# are named.
IGNORED=""
# The database the shell names, kept to be asked about below (HB-1236).
SHELL_DB=""; SHELL_DB_NAME=""
for v in $(compgen -A variable HATCHABOT_ 2>/dev/null) $(compgen -A variable AGENTCLAW_ 2>/dev/null); do
  case "${v#*_}" in SECRET_KEY|DB|BACKUP_DIR|PREFIX|IMAGE|AGENT_NETWORK) IGNORED="$IGNORED $v" ;; esac
  case "$v" in HATCHABOT_DB|AGENTCLAW_DB) [ -n "$SHELL_DB" ] || { SHELL_DB="${!v}"; SHELL_DB_NAME="$v"; } ;; esac
  unset "$v"
done
# And the shell's daemon: the service has the one .env names (or the context
# its start pinned, below), never this shell's. A DOCKER_CONTEXT exported
# here beat the service's record, and --purge asked a Docker the agents are
# not on (HB-1728 review), as `hatchabot upgrade-image` once built on one (HB-1354).
# DOCKER_TLS with them: it turns TLS on, as upgrade.sh has it (HB-1973).
for v in DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_CONFIG; do
  [ -n "${!v+x}" ] || continue
  IGNORED="$IGNORED $v"
  unset "$v"
done
[ -z "$IGNORED" ] || printf 'Note: not using%s from this shell — %s and its defaults decide, as they do for the service.\n' "$IGNORED" "$ENV_DIR/.env"
# systemd_major and SYSTEMD_ENV_JS, the reader of systemd's rules:
# scripts/service-env.sh, the one copy (HB-1634).
if ! { [ -r "$HERE/scripts/service-env.sh" ] && . "$HERE/scripts/service-env.sh" && declare -F service_env_end >/dev/null; }; then
  echo "✗ $HERE/scripts/service-env.sh could not be read, so .env cannot be read as the service reads it: nothing was removed. Put this release's scripts/ folder back whole, then try again." >&2
  exit 1
fi
# A .env that is there but cannot be read (its mode, an ACL, a disk that
# fails): Node's reader failed, and the shell's went on as though it had read
# it, by the defaults, so a purge took the default database and its agents
# for this install's while .env named another (review of S79, point 2).
if [ -f "$ENV_DIR/.env" ] && ! cat -- "$ENV_DIR/.env" >/dev/null 2>&1; then
  echo "✗ $ENV_DIR/.env is there, but it cannot be read: which database, backup folder and Docker are this install's, and its database key, cannot be told. Nothing was stopped or removed. Make it readable to you (ls -l shows whose it is), then run this again." >&2
  exit 2
fi
ENV_READ=0; ENV_ALT_KEY=""; ENV_ALT_DB=""; ENV_ALT_BACKUP_DIR=""
ENV_HOW=systemd; [ "$(uname -s)" = "Darwin" ] && ENV_HOW=shell
if [ -f "$ENV_DIR/.env" ] && command -v node >/dev/null 2>&1; then
  ENV_KV="$(mktemp)"
  [ "$ENV_HOW" != systemd ] || systemd_major "$ENV_DIR/.env"
  if ENV_FILE="$ENV_DIR/.env" ENV_HOW="$ENV_HOW" node -e "$SYSTEMD_ENV_JS"'
    const { parseEnv } = require("node:util");
    const text = require("node:fs").readFileSync(process.env.ENV_FILE, "utf8");
    const say = (k, v) => { if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) process.stdout.write(k + "=" + v + "\0"); };
    if (process.env.ENV_HOW === "systemd") {
      for (const [k, v] of Object.entries(systemd(text, process.argv[1]))) {
        if (/^(HATCHABOT_|AGENTCLAW_|DOCKER_)/.test(k)) say(k, v);
      }
    }
    const parsed = parseEnv(text);
    for (const n of ["KEY:SECRET_KEY", "DB:DB", "BACKUP_DIR:BACKUP_DIR"]) {
      const [as, name] = n.split(":");
      const v = parsed["HATCHABOT_" + name] ?? parsed["AGENTCLAW_" + name];
      if (v !== undefined) say("ENV_ALT_" + as, v);
    }' "${SYSTEMD_MAJOR:-}" > "$ENV_KV" 2>/dev/null; then
    while IFS= read -r -d '' kv; do export "${kv?}"; done < "$ENV_KV"
    ENV_READ=1
  fi
  rm -f "$ENV_KV"
fi
# Source settings in a separate shell, as launchd does. Service variables can
# refer to one another (e.g. HATCHABOT_DB="$HERE/db") without changing the
# uninstaller's checkout, executable, options or home. Only the resulting
# Hatchabot and Docker settings are needed in this shell.
if { [ "$ENV_READ" = 0 ] || [ "$ENV_HOW" = shell ]; } && [ -f "$ENV_DIR/.env" ]; then
  ENV_READ=0
  while IFS= read -r -d '' kv; do
    case "$kv" in
      .) ENV_READ=1 ;;
      HATCHABOT_*=*|AGENTCLAW_*=*|DOCKER_*=*) export "${kv?}" ;;
    esac
  done < <(/bin/bash -c '{ : < "$1"; } 2>/dev/null || exit 1
    set -a; . "$1" >/dev/null 2>&1; set +a
    for k in "${!HATCHABOT_@}" "${!AGENTCLAW_@}" "${!DOCKER_@}"; do
      printf "%s=%s\0" "$k" "${!k}"
    done
    printf ".\0"' service-settings "$ENV_DIR/.env" </dev/null)
  if [ "$ENV_READ" = 0 ]; then
    echo "Could not read the service settings in $ENV_DIR/.env. Nothing was removed." >&2
    exit 2
  fi
fi
# A pre-rename .env says AGENTCLAW_*: the server takes each for its HATCHABOT_*
# name unless that is set (src/envCompat.ts), and so does this. Without it an
# AGENTCLAW_DB went unread, and --purge left that database and its agents
# behind but deleted the .env that named them (audit #026).
for v in $(compgen -A variable AGENTCLAW_ 2>/dev/null); do n="HATCHABOT_${v#AGENTCLAW_}"; [ -n "${!n+x}" ] || export "$n=${!v}"; done
BACKUP_DIR="${HATCHABOT_BACKUP_DIR:-$HOME/hatchabot-backups}"
[ -d "$BACKUP_DIR" ] || [ -n "${HATCHABOT_BACKUP_DIR:-}" ] || { [ -d "$HOME/agentclaw-backups" ] && BACKUP_DIR="$HOME/agentclaw-backups"; }   # pre-rename hosts (defaultBackupsDir)
DB_PATH="${HATCHABOT_DB:-$ENV_DIR/data/hatchabot.sqlite}"
[ -f "$DB_PATH" ] || [ -n "${HATCHABOT_DB:-}" ] || { [ -f "$ENV_DIR/data/agentclaw.sqlite" ] && DB_PATH="$ENV_DIR/data/agentclaw.sqlite"; }   # pre-rename default (defaultDbPath)
# Both relative to the install, as the server (run from it) reads them — not
# to wherever this was started: with --installed a relative backup folder was
# the invoking clone's, and --backups deleted that clone's sets (audit #028).
case "$DB_PATH" in /*) ;; *) DB_PATH="$ENV_DIR/$DB_PATH" ;; esac
case "$BACKUP_DIR" in /*) ;; *) BACKUP_DIR="$ENV_DIR/$BACKUP_DIR" ;; esac
# With no setting, the pre-rename name is the database only while the new
# one is not there (defaultDbPath), and the same for the backup folder
# (defaultBackupsDir). With both there, a purge cut off once it had removed
# the one it took would, run again, take the other, which the first kept as
# another database or another install's sets (review of S79, point 3). So
# both there is refused before anything is stopped, until .env names one.
if [ "$PURGE" = 1 ] && [ -z "${HATCHABOT_DB:-}" ] \
  && { [ -e "$ENV_DIR/data/hatchabot.sqlite" ] || [ -L "$ENV_DIR/data/hatchabot.sqlite" ]; } \
  && { [ -e "$ENV_DIR/data/agentclaw.sqlite" ] || [ -L "$ENV_DIR/data/agentclaw.sqlite" ]; }; then
  echo "Both $ENV_DIR/data/hatchabot.sqlite and $ENV_DIR/data/agentclaw.sqlite are there, and $ENV_DIR/.env names neither (HATCHABOT_DB). The service opens hatchabot.sqlite, but a purge cut off once it had removed it would, run again, take agentclaw.sqlite, which it kept as another database, and its agents."
  echo "Refusing: nothing was stopped or removed."
  echo "  Name this install's database in $ENV_DIR/.env (the line HATCHABOT_DB=data/hatchabot.sqlite, or data/agentclaw.sqlite if that is the one), then run this again."
  exit 2
fi
if [ "$PURGE" = 1 ] && [ "$BACKUPS" = 1 ] && [ -z "${HATCHABOT_BACKUP_DIR:-}" ] \
  && [ -d "$HOME/hatchabot-backups" ] && [ -d "$HOME/agentclaw-backups" ]; then
  echo "Both $HOME/hatchabot-backups and $HOME/agentclaw-backups are there, and $ENV_DIR/.env names neither (HATCHABOT_BACKUP_DIR). The backups are in hatchabot-backups, but a purge with --backups cut off once it had emptied that folder would, run again, take the sets in agentclaw-backups."
  echo "Refusing: nothing was stopped or removed."
  echo "  Name this install's backup folder in $ENV_DIR/.env (HATCHABOT_BACKUP_DIR=…), then run this again; or run it without --backups, which keeps both."
  exit 2
fi
# Not there as the service reads it: the other reading, before calling it absent.
in_install() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s' "$ENV_DIR/$1" ;; esac; }
db_entry_absent() (
  # ENOENT is meaningful only for the last component in a directory we reached.
  cd -P -- "$(dirname "$1")" || return 1
  local name="./${1##*/}"
  if [ -n "$CLI_NODE" ]; then
    node -e 'try { require("fs").lstatSync(process.argv[1]) } catch (e) {
      if (e.code === "ENOENT") process.exit(0); throw e
    } process.exit(1)' "$name"
  else
    python3 -I -c 'import os, sys
try: os.lstat(sys.argv[1])
except FileNotFoundError: sys.exit(0)
sys.exit(1)' "$name"
  fi
)
if [ ! -f "$DB_PATH" ]; then
  if [ "$PURGE" = 1 ] && ! db_entry_absent "$DB_PATH"; then
    echo "Cannot confirm that the service's database at $DB_PATH is absent. Nothing was removed. Kept $ENV_DIR/.env for its key. Check the path and restore access to its folder before retrying --purge."
    [ -n "$ENV_ALT_DB" ] && [ -f "$(in_install "$ENV_ALT_DB")" ] && exit 2
    exit 1
  fi
  if [ -n "$ENV_ALT_DB" ] && [ -f "$(in_install "$ENV_ALT_DB")" ]; then DB_PATH="$(in_install "$ENV_ALT_DB")"; fi
fi
if [ ! -d "$BACKUP_DIR" ] && [ -n "$ENV_ALT_BACKUP_DIR" ] && [ -d "$(in_install "$ENV_ALT_BACKUP_DIR")" ]; then BACKUP_DIR="$(in_install "$ENV_ALT_BACKUP_DIR")"; fi
DATA_DIR="$(dirname "$DB_PATH")"
# The shell's HATCHABOT_DB is not the service's, and is not gone by (above).
# But an install run by hand as `HATCHABOT_DB=/x npm start`, with no such line
# in .env, has its database there and its key in .env: a purge found no
# database at .env's path, deleted .env, and left that database and the
# agents' volumes behind, unreadable for good (HB-1236). So when .env's
# reading finds no database and the shell's names one that is there, --purge
# refuses, and says how to go on either way.
if [ "$PURGE" = 1 ] && [ ! -f "$DB_PATH" ] && [ -n "$SHELL_DB" ] && [ -f "$(in_install "$SHELL_DB")" ]; then
  if [ -f "$ENV_DIR/.env" ]; then
    echo "This shell sets $SHELL_DB_NAME=$SHELL_DB, a database that is there, but $ENV_DIR/.env names none and there is none at $DB_PATH."
    echo "If this install was started with that setting, that is its database, and $ENV_DIR/.env holds its key. Kept both. Refusing to remove the service while its database is uncertain."
    printf '  It is this install'"'"'s:     add the line HATCHABOT_DB=%s to %s, then run this again.\n' "$(env_value "$SHELL_DB")" "$ENV_DIR/.env"
  else
    # No .env at all: its key came from the shell too, and is no file's here.
    echo "This shell sets $SHELL_DB_NAME=$SHELL_DB, a database that is there, but there is no $ENV_DIR/.env and no database at $DB_PATH."
    # With no database read it knows none of its agents and removes none; while
    # their containers are there it takes them for another install's, and
    # keeps the network and images too (other_installs).
    echo "If this install was started with that setting, that is its database, and --purge would not read it: it would remove the service but none of its agents. Their containers and volumes would stay (and, while those containers are there, the network and images they run on), and so would the database. Refusing."
    # What it would remove all the same, there now (HB-1383). The data folder
    # stays while a database is in it (other_databases): the shell's, when it
    # is there, keeps it, and is not said to go (review of HB-1383).
    GOES=""
    if [ -d "$ENV_DIR/data" ]; then
      SD="$(cd "$(dirname "$SHELL_DB")" 2>/dev/null && pwd -P)" || SD=""
      case "$SD/" in "$(cd "$ENV_DIR/data" && pwd -P)/"*) ;; *) GOES="$GOES, $ENV_DIR/data (unless a database is in it)" ;; esac
    fi
    [ ! -f "$HOME/.config/hatchabot/env" ] || GOES="$GOES, ~/.config/hatchabot/env (the hatchabot command's sign-in)"
    [ ! -f "$HOME/.config/hatchabot/channel" ] || GOES="$GOES, the channel pin"
    [ -z "$GOES" ] || echo "  It would still remove${GOES#,}."
    printf '  It is this install'"'"'s:     put the line HATCHABOT_DB=%s in %s, with the key it was started with (HATCHABOT_SECRET_KEY), then run this again.\n' "$(env_value "$SHELL_DB")" "$ENV_DIR/.env"
  fi
  echo "  It is another install's:  run this again from a shell without it (unset HATCHABOT_DB AGENTCLAW_DB)."
  exit 2
fi

# Keep the preflight file open. Its link count after rm tells whether the
# database we actually identified still has a name, even across a remount.
DB_REMOVED=0; DB_FOUND=0; DB_ID=""; DB_LED_TO=""; DB_NAME="${DB_PATH##*/}"
STOPPED_FILES=(); RESTART_FILES=(); UNSURE_FILES=(); CLEANUP_STARTED=0
db_identity() {
  node -e '
    const fs = require("node:fs"), opts = { bigint: true };
    const id = s => s.dev + ":" + s.ino;
    const dir = fs.statSync(".", opts), entry = fs.lstatSync(process.argv[1], opts);
    const file = fs.statSync(process.argv[1], opts);
    if (!file.isFile() || id(file) !== id(fs.fstatSync(8, opts))) process.exit(1);
    console.log([id(dir), id(entry), id(file), entry.isSymbolicLink() ? "link" : "file"].join(" "));
  ' "./$DB_NAME"
}
# The command that starts again each unit or job this run stopped, a line
# each: a refusal after the stops leaves them stopped, still installed and
# enabled (HB-1964). Only those systemd or launchd said were running before
# the stop (RESTART_FILES): a timer's service that was not (the backup, a
# release follower) is its timer's to start, and started by hand it would
# run at once (a follower would deploy); a job unloaded before this run was
# stopped on purpose. One whose state could not be told is named apart
# (UNSURE_FILES, unsure_commands), never as one that ran (review of HB-1964).
start_lines() {
  local file
  for file in "$@"; do
    case "$file" in *.plist) printf 'launchctl load %q\n' "$file" ;;
      *) printf 'systemctl --user start %q\n' "${file##*/}" ;; esac
  done
}
restart_commands() { start_lines ${RESTART_FILES[@]+"${RESTART_FILES[@]}"}; }
unsure_commands() { start_lines ${UNSURE_FILES[@]+"${UNSURE_FILES[@]}"}; }
db_changed() {
  echo "The database at $DB_PATH or its original folder is unavailable or changed. Kept $ENV_DIR/.env for its database key. Remount the original volume before retrying --purge."
  if [ "$CLEANUP_STARTED" = 1 ]; then
    echo "Service, CLI and Docker cleanup already ran. See the removals listed above. Restore the original path, then retry --purge (use --purge-anyway if the listed volumes were removed)."
  else
    restart_commands | sed 's/^/  To resume after remount: /'
    unsure_commands | sed 's/^/  Only if it was running before (this run could not tell), to resume after remount: /'
  fi
  exit 1
}
check_database() {
  [ "$PURGE" = 1 ] || return 0
  if [ "$DB_FOUND" = 0 ]; then db_entry_absent "$DB_PATH" || db_changed
  else [ "$(cd -P -- "$DATA_DIR" && db_identity)" = "$DB_ID" ] || db_changed; fi
}
if [ -f "$DB_PATH" ]; then
  DB_FOUND=1
  if [ "$PURGE" = 1 ]; then
    exec 8<"$DB_PATH" || db_changed
    if ! DB_ID="$(cd -P -- "$DATA_DIR" && db_identity)" || [ -z "$DB_ID" ]; then
      echo "Cannot read the database identity at $DB_PATH. Nothing was removed. Kept $ENV_DIR/.env for its database key. Restore access and check that Node works before retrying --purge."
      exit 2
    fi
    # Every byte of it (holds_db walks its folders): a $( ) drops the line
    # breaks a name ends with.
    case "$DB_ID" in *" link") DB_LED_TO="$(node -e 'process.stdout.write(require("fs").realpathSync(process.argv[1]))' "$DB_PATH" && printf x)" || db_changed; DB_LED_TO="${DB_LED_TO%x}" ;; esac
  fi
fi
# A file of the hatchabot command's (cli_unlink, below: its env, its channel
# pin, this install's channel) that is the database by another name: the file
# a link at the database's path leads to, or a second hard link of it. The
# CLI clean-up kept it as the database and the data step removed only the
# database's own name, so the database stayed under the command's name, and
# a run after it, finding no database, removed it as the command's file
# (review of S79, point 5). Refused before anything is stopped. The database's
# own entry (HATCHABOT_DB=data/channel) is no second name: it goes with the data.
if [ "$PURGE" = 1 ] && [ "$DB_FOUND" = 1 ]; then
  for f in "$HOME/.config/hatchabot/env" "$HOME/.config/hatchabot/channel" "$REPO/data/channel"; do
    [ -f "$f" ] && [ ! -L "$f" ] && [ "$f" -ef "$DB_PATH" ] || continue
    if [ ! -L "$DB_PATH" ] && [ "${f%/*}/" -ef "${DB_PATH%/*}/" ] && [ "${f##*/}" = "${DB_PATH##*/}" ]; then continue; fi
    echo "$f, a file the hatchabot command keeps, is this install's database ($DB_PATH) by another name: a link at the database's path leads to it, or it is a second name of the same file. A purge removes the database's own name and keeps the other, so the database would stay under the command's name, and a purge after it would take it for the command's file."
    echo "Refusing: nothing was stopped or removed."
    echo "  Move the database to a file of its own, name it in $ENV_DIR/.env (HATCHABOT_DB=…), then run this again."
    exit 2
  done
fi

# The file .env is, every link followed (ENV_KEY_FILE): the database key.
# It goes only by the key rule at the end, once the database it opens is
# gone. With .env a link to a file in the data folder (data/service.env), the
# data step's rm -rf took it first: a database the data folder only linked
# to, on another disk, was kept, and said to be kept with its key, which was
# gone (review of HB-1957, point 1). So every removal of a folder or a whole
# entry goes through rm_tree, which keeps what is or holds that file.
# real_dir DIR: sets REAL_DIR to DIR's physical path, every byte of it: a
# $( ) drops the line breaks a name ends with, and a folder so named was
# taken for the one beside it without them, whose entry of the same name the
# key rule then removed (review of HB-1983, point 1). 1 when it cannot be read.
real_dir() {
  REAL_DIR="$(cd -P -- "$1" 2>/dev/null && pwd -P && printf x)" || return 1
  REAL_DIR="${REAL_DIR%x}"; REAL_DIR="${REAL_DIR%"$NL"}"
}
# followed_path PATH: PATH with every link followed and its folder by its
# physical path, every byte kept; 1 when that cannot be found.
followed_path() {
  local p="$1" l n=0
  while [ -L "$p" ]; do
    n=$((n + 1)); [ "$n" -le 40 ] || return 1
    l="$(readlink "$p" && printf x)" || return 1
    l="${l%x}"; l="${l%"$NL"}"
    case "$l" in /*) p="$l" ;; *) p="${p%/*}/$l" ;; esac
  done
  real_dir "${p%/*}/" || return 1
  printf '%s/%s' "${REAL_DIR%/}" "${p##*/}"
}
# env_way: sets ENV_WAY to each link the way from .env to the file it is
# passes, a link to a folder on the way too, each by where it is (the
# physical path of the folder it is in, every byte), as the system follows
# them; 1 when the way cannot be followed to a file. Only the folder holding
# the final file was kept, so .env → data/config/env → ~/.config/hatchabot/env
# lost data/config/env with the data folder, and a database that stayed had
# no key (HB-2010). ENV_PASSED: each folder the way goes into, by its
# physical path, a folder a .. then leaves too: .env → data/pivot/../key.env
# needs data/pivot to be there whenever it is read, and the data step took
# it, the key kept beside it (review of S79, point 9).
ENV_WAY=(); ENV_PASSED=()
env_way() {
  local cur rest c l n=0
  ENV_WAY=(); ENV_PASSED=()
  real_dir "$ENV_DIR/" || return 1
  cur="${REAL_DIR%/}"; rest=.env
  while [ -n "$rest" ]; do
    c="${rest%%/*}"
    if [ "$c" = "$rest" ]; then rest=""; else rest="${rest#*/}"; fi
    if [ -z "$c" ] || [ "$c" = . ]; then continue; fi
    if [ "$c" = .. ]; then cur="${cur%/*}"; continue; fi
    if [ -L "$cur/$c" ]; then
      n=$((n + 1)); [ "$n" -le 40 ] || return 1
      ENV_WAY+=("$cur/$c")
      l="$(readlink "$cur/$c" && printf x)" || return 1
      l="${l%x}"; l="${l%"$NL"}"
      [ -n "$l" ] || return 1
      if [ "${l#/}" != "$l" ]; then cur=""; fi
      rest="$l${rest:+/$rest}"
    else
      cur="$cur/$c"
      ENV_PASSED+=("$cur")
    fi
  done
  [ -f "$cur" ] && [ "$cur" -ef "$ENV_KEY_FILE" ]
}
# key_way: the file .env is and the way to it, as one line to compare.
key_way() { printf '%q ' "$ENV_KEY_FILE" ${ENV_WAY[@]+"${ENV_WAY[@]}"}; printf '| '; printf '%q ' ${ENV_PASSED[@]+"${ENV_PASSED[@]}"}; }
# key_same: 0 when the file open on fd 7 is the one at ENV_KEY_FILE now, by
# its device and inode, as Node reads them (db_identity does so for fd 8);
# 1 when it is not, or none is there; else it could not be told. Without
# Node (a purge that finds no database runs without it, HB-1888), as the
# shell's -ef reads /dev/fd/7: asked at the start, where it must hold, so a
# system where it cannot tell refuses there.
key_same() {
  if [ -z "$CLI_NODE" ]; then [ "$ENV_KEY_FILE" -ef /dev/fd/7 ]; return; fi
  node -e 'const fs = require("node:fs"), o = { bigint: true };
    let a, b;
    try { a = fs.fstatSync(7, o); } catch { process.exit(2); }
    try { b = fs.statSync(process.argv[1], o); } catch { process.exit(1); }
    process.exit(a.dev === b.dev && a.ino === b.ino ? 0 : 1);' "$ENV_KEY_FILE" 2>/dev/null
  case $? in 0) return 0 ;; 1) return 1 ;; *) return 2 ;; esac
}
ENV_KEY_FILE=""; KEY_WAY=""
if [ "$PURGE" = 1 ] && [ -f "$ENV_DIR/.env" ]; then
  if ENV_KEY_FILE="$(followed_path "$ENV_DIR/.env" && printf x)"; then ENV_KEY_FILE="${ENV_KEY_FILE%x}"; else ENV_KEY_FILE=""; fi
  # One it cannot follow keeps no key: it stops here, before anything is stopped (HB-2010).
  if [ -z "$ENV_KEY_FILE" ] || ! env_way; then
    echo "✗ Cannot follow $ENV_DIR/.env to the file it is, every link on the way, so the purge could not keep the database key until the database is gone. Nothing was removed. Check the links on its way (ls -l), then run this again." >&2
    exit 2
  fi
  KEY_WAY="$(key_way)"
  # Held open on fd 7 until key_unmoved has asked, to tell then whether the
  # file at that path is still this one (key_same). One it cannot hold, or
  # compare, stops the purge here, said: a check that turned itself off let
  # a key moved during the stop go as the CLI's file (review of S88).
  if ! { exec 7<"$ENV_KEY_FILE"; } 2>/dev/null || ! key_same; then
    echo "✗ Cannot hold $ENV_KEY_FILE, the file $ENV_DIR/.env is, and compare it later by what it is (Node reads that, else the shell, by /dev/fd), so the purge could not tell whether it is still the database key once the service is stopped. Nothing was removed. Make the file readable to you, and check that Node works (it reads the database too), then run this again." >&2
    exit 2
  fi
fi
# key_unmoved: 0 when .env leads now to the file it led to at the start, by
# its path (ENV_KEY_FILE) and by what it is (the file open on fd 7,
# key_same), the same way (ENV_WAY, ENV_PASSED); or there was no .env and
# there is none. 1 when any of that changed; 2 when it could not be told.
# What the key rule keeps (holds_key) was worked out at the start, and -ef
# opens the key by that name again: with the key moved to
# ~/.config/hatchabot/env and .env repointed to it while the service
# stopped, the CLI clean-up took it as its own, the only key (review of
# S79, point 8). Asked once the service is stopped, before anything is
# removed (key_moved); fd 7 is closed then.
key_unmoved() {
  local now
  [ "$PURGE" = 1 ] || return 0
  if [ -z "$ENV_KEY_FILE" ]; then [ ! -e "$ENV_DIR/.env" ] && [ ! -L "$ENV_DIR/.env" ]; return; fi
  [ -f "$ENV_DIR/.env" ] || return 1
  now="$(followed_path "$ENV_DIR/.env" && printf x)" || return 1
  [ "${now%x}" = "$ENV_KEY_FILE" ] && env_way && [ "$(key_way)" = "$KEY_WAY" ] || return 1
  key_same
}
# key_moved RC: the purge stops, as key_unmoved found (RC), with nothing
# more removed.
key_moved() {
  if [ "$1" = 2 ]; then
    echo "✗ This run could not tell whether $ENV_KEY_FILE, the file $ENV_DIR/.env leads to with the database key, is still the file it was at the start (Node could not compare them, check that it works): what this run keeps until the database is gone may no longer be the key."
  else
    echo "✗ $ENV_DIR/.env, or the way it leads to the file with the database key, has changed since this run started (it led to ${ENV_KEY_FILE:-no file}): what this run keeps until the database is gone may no longer be the key, and a step after this could take the key for a file of its own."
  fi
  echo "Nothing was removed: the service is stopped, and still installed."
  restart_commands | sed 's/^/  To start it again: /'
  unsure_commands | sed 's/^/  Only if it was running before (this run could not tell), to start it again: /'
  echo "  Once the settings stay where they are, run this again."
  exit 1
}
# holds_key PATH: 0 when rm -rf PATH would take ENV_KEY_FILE, or the way
# .env leads to it: PATH is that file, a folder it is in or a link on the
# way is in, a folder the way goes into (ENV_PASSED), a link to that file,
# or a link on the way. rm -rf takes a link
# alone, but with .env a link to ~/.config/hatchabot/env and that file a link
# in turn, .env was left leading nowhere (HB-1983). Each by what it is (-ef:
# its device and inode), not its name: on a Mac's volume, which ignores case,
# .env → ~/.config/hatchabot/ENV is the CLI's env, and went as that (HB-2010).
holds_key() {
  local w a
  [ -n "$ENV_KEY_FILE" ] && [ -e "$1" ] || return 1
  if [ -d "$1" ] && [ ! -L "$1" ]; then
    for w in "$ENV_KEY_FILE" ${ENV_WAY[@]+"${ENV_WAY[@]}"}; do
      a="$w"
      while [ "${a%/*}" != "$a" ]; do
        a="${a%/*}"; [ -n "$a" ] || break
        [ ! "$a/" -ef "$1/" ] || return 0
      done
    done
    for w in ${ENV_PASSED[@]+"${ENV_PASSED[@]}"}; do [ ! "$w/" -ef "$1/" ] || return 0; done
    return 1
  fi
  [ ! "$1" -ef "$ENV_KEY_FILE" ] || return 0
  [ -L "$1" ] || return 1
  # A link to a folder on the way (both followed, the same folder).
  for w in ${ENV_WAY[@]+"${ENV_WAY[@]}"}; do [ ! "$1" -ef "$w" ] || return 0; done
  return 1
}
# holds_db PATH: 0 when removing PATH would take the database this run
# opened, while only its link goes (DB_LED_TO): the file itself, by what it
# is (the file open on fd 8, or the one the link led to), what SQLite and
# the server keep beside it under its own name (-wal, -shm, -journal,
# .lock), or a folder (not a link) it is in. With shared/one.sqlite a link
# to shared/one.sqlite.from-good, the link went, and then the database
# itself, as a copy a start saved of it, while the summary said it was kept
# (review of S79, point 6). rm takes a link alone, so a link is never it.
# DB_HOLD: which of those, for db_kept to say.
DB_HOLD=""
holds_db() {
  local a s
  [ -n "$DB_LED_TO" ] && [ -e "$1" ] && [ ! -L "$1" ] || return 1
  if [ -d "$1" ]; then
    a="$DB_LED_TO"
    while [ "${a%/*}" != "$a" ]; do
      a="${a%/*}"; [ -n "$a" ] || break
      if [ "$a/" -ef "$1/" ]; then DB_HOLD=folder; return 0; fi
    done
    return 1
  fi
  if [ "$1" -ef /dev/fd/8 ]; then DB_HOLD=""; return 0; fi
  for s in "" -wal -shm -journal .lock; do
    if [ "$1" -ef "$DB_LED_TO$s" ]; then DB_HOLD="$s"; return 0; fi
  done
  return 1
}
# db_kept PATH SHOWN: says that PATH (said as SHOWN) stays, as holds_db
# found (DB_HOLD): a file beside the database is not said to be it.
db_kept() {
  case "$DB_HOLD" in
    "") echo "  kept $2: it is $DB_LED_TO, the database $DB_PATH led to, which stays: only the link to it goes" ;;
    folder) echo "  kept $2: it holds $DB_LED_TO, the database $DB_PATH led to, which stays: only the link to it goes" ;;
    *) echo "  kept $2: it is $DB_LED_TO$DB_HOLD, what SQLite keeps beside $DB_LED_TO, the database $DB_PATH led to, which stays: only the link to it goes" ;;
  esac
}
# rm_tree PATH [SHOWN]: rm -rf PATH, unless it is or holds the key file (or
# is a link to it): then it is kept, said (by SHOWN, else PATH), and noted,
# a folder in KEY_HELD, which release_held removes once the database is
# gone, and anything else in KEY_UNLINK, which release_unlinks unlinks then.
# Nor ever the database a link led to (holds_db), kept for good. 2 when
# kept; else rm's own. A PATH not from / is in the data folder, where the
# purge removes from (cd -P -- "$DATA_DIR").
KEY_HELD=(); DATA_HELD=0; SWEEP_LEFT=0
rm_tree() {
  local asked="$1" rec="" how="is or holds" kind=f t
  # Never the database a link led to, which stays (holds_db): kept, and
  # never released.
  if holds_db "$1"; then db_kept "$1" "${2:-$1}"; return 2; fi
  if holds_key "$1"; then
    [ ! -L "$1" ] || how="leads to"
    echo "  kept ${2:-$1} for now: it $how $ENV_KEY_FILE, the file $ENV_DIR/.env is, with the database key, which goes only once the database is gone"
    # Noted as asked and by its folder's real path, every byte (real_dir): a
    # $( ) dropped the line break a folder's name ends with, and the rm -rf
    # took the entry of that name in the folder beside it (release review of
    # wave 6). A folder that cannot be read is noted with none, and stays.
    case "$asked" in /*) ;; *) asked="$DATA_DIR/${asked#./}" ;; esac
    if real_dir "${1%/*}/"; then rec="${REAL_DIR%/}/${1##*/}"; fi
    if [ -d "$1" ] && [ ! -L "$1" ]; then KEY_HELD+=("$asked" "$rec")
    else
      # Not a folder: noted as the CLI's files are, to go by unlink only and
      # only while it is still what it was (release_unlinks). Released by
      # rm -rf of its name, a folder a sync put there by then went with it;
      # and on a Mac's volume, which ignores case, the CLI clean-up's
      # data/channel was the sweep's data/Channel, which unlink_only, going
      # by the name, did not know (review of S79, point 11).
      if [ -L "$1" ]; then
        if t="$(readlink "$1" && printf x)"; then t="${t%x}"; kind="l:${t%"$NL"}"; else kind=""; fi
      fi
      KEY_UNLINK+=("${2:-$1}" "$asked" "$rec" "$kind")
    fi
    HELD_N=$((HELD_N + 1))
    return 2
  fi
  # 1 for any failure: rm's own 2 read as kept (review of S79, point 17).
  rm -rf "$1" || return 1
}
# release_held: once the database is gone, each folder rm_tree kept goes, by
# rm -rf of the path it was kept at, but for the CLI's files (unlink_only).
# One whose folder is not the one its path is in now (or could not be read)
# is said and stays (KEY_LEFT), as release_unlinks does.
release_held() {
  local asked rec
  set -- ${KEY_HELD[@]+"${KEY_HELD[@]}"}
  while [ "$#" -ge 2 ]; do
    asked="$1"; rec="$2"; shift 2
    if [ -n "$rec" ] && unlink_only "$rec"; then continue; fi
    if [ -z "$rec" ] || [ ! "${rec%/*}/" -ef "${asked%/*}/" ]; then
      echo "  kept $asked: the folder it was kept in is not the one it is in now, or could not be read, so it was not removed"
      KEY_LEFT=1; continue
    fi
    if rm -rf "$rec"; then echo "  removed $rec, kept until the database was gone"
    else echo "  could NOT remove all of $rec"; KEY_LEFT=1; fi
  done
}
HELD_N=0; KEY_LEFT=0
# A single file the purge could not delete: said where it failed, and the
# run ends 1, as for what was kept for the key (HB-2009). It went unsaid in
# the exit status, the database's side files among them, exit 0.
DELETE_FAILED=0
# cli_unlink PATH SHOWN: the CLI clean-up's removal of one of its files
# (~/.config/hatchabot/env, the channel pin, data/channel), by unlink only,
# never rm -r, now or once held: a folder at that name is said and never
# entered (review of HB-1983, point 2). A link that leads nowhere is one of
# its entries too (point 10). The file .env is, or a link to it, is kept by
# the key rule until the database is gone (HB-1983): noted in KEY_UNLINK as
# SHOWN, PATH, the path its folder really has (real_dir), and what it was:
# "f" a file, "l:<what it says>" a link (none when it could not be read),
# which release_unlinks checks before the unlink.
KEY_UNLINK=(); HELD_UNITS=()   # HELD_UNITS: the systemd unit files of those (release_unlinks)
# Nor is it ever the database this run identified: HATCHABOT_DB=data/channel
# is a path a database may have, and the CLI clean-up, before the Docker
# step, removed it as the channel pin (HB-2010). That goes with the data.
cli_unlink() {
  local rc=0
  { [ -e "$1" ] || [ -L "$1" ]; } || return 0
  if [ -d "$1" ]; then echo "  kept $1: it is a folder, not the file the hatchabot command keeps there, and it was not entered"; return 0; fi
  if [ "$DB_FOUND" = 1 ] && [ "$1" -ef "$DB_PATH" ]; then
    echo "  kept $2 ($1): it is this install's database, $DB_PATH (or leads to it), which goes only with the data, never as one of the hatchabot command's files"
    return 0
  fi
  # A database at the command's path, with none found at this install's:
  # one a purge before kept there, the database by another name (point 5,
  # above, refuses that now, but not for a purge of an older release's). Not
  # the command's file: kept. One that cannot be read may be one.
  if [ ! -L "$1" ]; then
    is_database "$1"
    case $? in
      0) echo "  kept $2 ($1): it is an SQLite database, not the file the hatchabot command keeps there (a purge before this one may have kept a database under that name). Look at it before you delete it"; return 0 ;;
      2) echo "  kept $2 ($1): it cannot be read, so it may be a database, not the file the hatchabot command keeps there. Look at it before you delete it"; return 0 ;;
    esac
  fi
  unlink_held "$1" "$2" || rc=$?
  case "$rc" in
    0) echo "  removed $2" ;;
    1) echo "  could NOT remove $2 ($1)"; DELETE_FAILED=1 ;;
  esac
  return 0
}
# unlink_held PATH SHOWN: rm -f PATH, unless the key rule keeps it
# (holds_key): then it is said by SHOWN, noted in KEY_UNLINK for
# release_unlinks, and 2. 1 when the unlink fails, whatever rm's own status:
# an rm that ended 2, or was killed, read as kept (review of S79, point 17). A PATH not from / is in
# the data folder (cd -P -- "$DATA_DIR"), and noted by that folder's path.
# The CLI's files (cli_unlink) and the single files beside the database
# (rm_db) both: rm_db's went past the rule, and with the database a link to
# a file elsewhere, which stays, a key file named like a schema copy of it
# went with them (HB-2010).
unlink_held() {
  local how=is rec="" asked="$1" kind=f t
  if holds_db "$1"; then db_kept "$1" "$2"; return 2; fi
  if holds_key "$1"; then
    if [ -L "$1" ]; then
      how="leads to"
      if t="$(readlink "$1" && printf x)"; then t="${t%x}"; kind="l:${t%"$NL"}"; else kind=""; fi
    fi
    echo "  kept $2 for now: it $how $ENV_KEY_FILE, the file $ENV_DIR/.env is, with the database key, which goes only once the database is gone"
    case "$asked" in /*) ;; *) asked="$DATA_DIR/${asked#./}" ;; esac
    if real_dir "${1%/*}/"; then rec="${REAL_DIR%/}/${1##*/}"; fi
    KEY_UNLINK+=("$2" "$asked" "$rec" "$kind"); HELD_N=$((HELD_N + 1))
    return 2
  fi
  rm -f -- "$1" 2>/dev/null || return 1
}
# release_unlinks: once the database is gone, each file cli_unlink kept goes,
# by unlink only, from the folder it was kept in. One whose folder is not the
# one its path leads to now (or could not be read), or with a folder at its
# name now, is said and stays (KEY_LEFT).
# A link kept goes only while it is still that link, saying what it said:
# -d follows a link, so a kept link to the folder the key is in was taken for
# a folder put in its place, and stayed (review of S79, point 16); a folder,
# a file or another link in its place now is said and stays.
release_unlinks() {
  local shown asked rec kind t u reload=0
  set -- ${KEY_UNLINK[@]+"${KEY_UNLINK[@]}"}
  while [ "$#" -ge 4 ]; do
    shown="$1"; asked="$2"; rec="$3"; kind="$4"; shift 4
    if [ -z "$rec" ] || [ ! "${rec%/*}/" -ef "${asked%/*}/" ]; then
      echo "  kept $shown: the folder it was kept in is not the one $asked is in now, or could not be read, so it was not removed"
      KEY_LEFT=1; continue
    fi
    { [ -e "$rec" ] || [ -L "$rec" ]; } || continue
    if [ "$kind" != f ]; then
      t=""
      if [ -L "$rec" ] && t="$(readlink "$rec" && printf x)"; then t="l:${t%x}"; t="${t%"$NL"}"; fi
      if [ -z "$kind" ] || [ "$t" != "$kind" ]; then
        echo "  kept $rec: it is not the link that was kept (what it says could not be read, or something else is there now), so it was not removed"
        KEY_LEFT=1; continue
      fi
    elif [ -L "$rec" ]; then
      echo "  kept $rec: a link is there now, not the file that was kept, so it was not removed"
      KEY_LEFT=1; continue
    elif [ -d "$rec" ]; then
      echo "  kept $rec: a folder is there now, not the file that was kept, and it was not entered"
      KEY_LEFT=1; continue
    fi
    # A systemd unit file kept is disabled first, as the unit step does, and
    # systemd reloaded after: removed alone, its *.wants link was left, and
    # the unit stayed loaded (review of S88, point 7).
    for u in ${HELD_UNITS[@]+"${HELD_UNITS[@]}"}; do
      [ "$u" = "$asked" ] || continue
      systemctl --user disable "${u##*/}" >/dev/null 2>&1 || :
      reload=1
    done
    if rm -f -- "$rec"; then echo "  removed $rec, kept until the database was gone"
    else echo "  could NOT remove $rec"; KEY_LEFT=1; fi
  done
  [ "$reload" = 0 ] || systemctl --user daemon-reload >/dev/null 2>&1 || :
}
# unlink_only PATH: 0 when PATH is a file cli_unlink kept, which only
# release_unlinks removes (never the rm -rf of KEY_HELD).
unlink_only() {
  local want="$1"
  set -- ${KEY_UNLINK[@]+"${KEY_UNLINK[@]}"}
  while [ "$#" -ge 4 ]; do
    [ "$3" != "$want" ] || return 0
    shift 4
  done
  return 1
}

# What marks this install's files in the backup folder, and what of it the
# --backups cleanup removes: here, before anything is stopped, as the purge
# of a linked data folder works out ahead whether that cleanup empties a
# backup folder inside it (review of HB-1957, point 10).
# The sets in the backup folder, by the test the removal uses: the folder also
# holds drills/ and restore-safety folders, which are not sets (HB-0440).
is_set() { [ -d "$1" ] && { [ -f "$1/backup-status.json" ] || [ -f "$1/hatchabot.sqlite" ]; }; }
OWNER=""; ALT_OWNER=""
if [ "$PURGE" = 1 ]; then
  # The fingerprint of its key, by either reading of it (above), made by
  # key_owner (scripts/backup-owner.sh, the one copy backup-volumes.sh uses
  # too). With an argument, the key a set saved there.
  # Without it nothing could be told apart, and every set would read as this one's.
  . "$HERE/scripts/backup-owner.sh" || { echo "✗ $HERE/scripts/backup-owner.sh could not be read, so this install's backups cannot be told from another's: nothing was stopped or removed."; exit 1; }
  OWNER="$(key_owner)"; ALT_OWNER="$(HATCHABOT_SECRET_KEY="$ENV_ALT_KEY" key_owner)"
fi
is_mine() { [ -n "$1" ] && { [ "$1" = "$OWNER" ] || [ "$1" = "$ALT_OWNER" ]; }; }
# The restore drill records name agents' volumes, so they go, but only what can
# be told to be this install's (HB-0440): this folder may be a NAS other machines
# back up into, and a `drills` in it may be theirs or anyone's. A record says whose
# it is, or an older one names a set that says so: its mark or the key it saved.
# A set that is gone or carries neither says nothing, and with no key here nothing
# can be told at all.
drill_is_mine() {
  local by sd
  grep -q '^{"version":1,"set":".*"startedAt":.*"volumes":\[.*"isolation":' "$1" 2>/dev/null || return 1
  by="$(sed -n 's/^.*"owner":"\([0-9a-f]*\)".*$/\1/p' "$1" | sed -n 1p)"
  if [ -n "$by" ]; then is_mine "$by"; return; fi
  sd="$(sed -n 's/^{"version":1,"set":"\([^"]*\)".*$/\1/p' "$1" | sed -n 1p)"
  case "$sd" in 20[0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;; *) return 1 ;; esac
  is_set "$BACKUP_DIR/$sd" || return 1
  is_mine "$(set_owner "$BACKUP_DIR/$sd" "$OWNER$ALT_OWNER")"
}
# drill_lock_free DRILLS: no running drill holds its lock, so the cleanup takes it.
drill_lock_free() {
  local holder
  holder="$(cat "$1/.lock/pid" 2>/dev/null || true)"
  [ -z "$holder" ] || ! ps -p "$holder" >/dev/null 2>&1
}
# drills_go DRILLS: the cleanup empties the drill folder, and so removes it:
# not a link, only this install's records, and a lock no drill holds.
drills_go() {
  local f lock=0 takeover=0
  [ ! -L "$1" ] && [ -d "$1" ] && [ -r "$1" ] && [ -x "$1" ] || return 1
  for f in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    { [ -e "$f" ] || [ -L "$f" ]; } || continue
    case "${f##*/}" in
      .lock) lock=1 ;;
      .lock.takeover) takeover=1 ;;
      20??-??-??T??-??-??Z.json) [ -f "$f" ] && [ ! -L "$f" ] && drill_is_mine "$f" || return 1 ;;
      *) return 1 ;;
    esac
  done
  [ "$takeover" = 0 ] || [ "$lock" = 1 ] || return 1
  [ "$lock" = 0 ] || drill_lock_free "$1"
}
# backups_go_whole: the --backups cleanup (in the data step) leaves the backup
# folder empty, and so removes it: every entry one it removes, by its own
# rules (this install's restore safety copies, drill folder and sets, and
# sets that say nothing of whose they are). Anything it keeps, or that cannot
# be read, keeps the folder.
backups_go_whole() {
  local e n so
  [ -d "$BACKUP_DIR" ] && [ -r "$BACKUP_DIR" ] && [ -x "$BACKUP_DIR" ] || return 1
  for e in "$BACKUP_DIR"/* "$BACKUP_DIR"/.[!.]* "$BACKUP_DIR"/..?*; do
    { [ -e "$e" ] || [ -L "$e" ]; } || continue
    n="${e##*/}"
    case "$n" in
      restore-safety-*) [ -d "$e" ] && is_mine "${n#restore-safety-}" || return 1 ;;
      drills) drills_go "$e" || return 1 ;;
      20??-??-??) is_set "$e" || return 1; so="$(set_owner "$e")"; [ -z "$so" ] || is_mine "$so" || return 1 ;;
      *) return 1 ;;
    esac
  done
  return 0
}

# A purge with no .env (HB-2011). The database and the backup folder are the
# ones .env names, or the defaults when it names none; and a purge removes
# .env. Run again after one that ended (or stopped) once .env was gone, a
# purge went by the defaults: a backup folder the first was told was inside
# the data folder, which it kept, went with that folder (a set with no copy
# of the database in it, only backup-status.json, is no database to keep it),
# and a database at the default path, which the first kept as another's, was
# taken as this install's, its agents' volumes with it. With no .env nothing
# says which of these is this install's, so the purge refuses, before
# anything is stopped, while its defaults would take any of them: a database
# at the default path; anything at all in the data folder, as what a purge
# before kept there has no mark of why (another database's move copies or a
# recovery copy of it, which by the default name look like this one's; the
# backup folder .env named, with a renamed set or a loose archive in it;
# what the app keeps beside a database), and the folder goes whole once no
# database is in it (review of S79, point 4); or with --backups a set in the
# default backup folder that says nothing of whose it is (with no key, the
# only ones it takes). An empty data folder, or none, is a fresh install's,
# and the purge goes on. Each entry by the shell's own listing, no find
# whose failure could pass for nothing found (point 15): a folder it cannot
# open or read is itself a finding. What else a purge takes goes by no
# setting of .env's.
# no_env_finds: what of that is there, a line each.
no_env_finds() {
  local f
  [ ! -f "$DB_PATH" ] || printf '%s (a database)\n' "$DB_PATH"
  if [ -e "$DATA_DIR" ] || [ -L "$DATA_DIR" ]; then
    ( cd -P -- "$DATA_DIR" 2>/dev/null && [ -r . ] && [ -x . ] || exit 1
      for f in ./* ./.[!.]* ./..?*; do
        { [ -e "$f" ] || [ -L "$f" ]; } || continue
        [ "$DATA_DIR/${f#./}" = "$DB_PATH" ] && [ -f "$DB_PATH" ] && continue   # said above
        printf '%s\n' "$DATA_DIR/${f#./}"
      done ) || printf '%s (it cannot be opened and read, so what is in it cannot be told)\n' "$DATA_DIR"
  fi
  if [ "$BACKUPS" = 1 ] && [ -d "$BACKUP_DIR" ]; then
    for f in "$BACKUP_DIR"/20??-??-??; do
      if is_set "$f" && [ -z "$(set_owner "$f")" ]; then printf '%s\n' "$f"; fi
    done
  fi
}
if [ "$PURGE" = 1 ] && [ ! -e "$ENV_DIR/.env" ] && [ ! -L "$ENV_DIR/.env" ]; then
  NO_ENV_FOUND="$(no_env_finds)"
  if [ -n "$NO_ENV_FOUND" ]; then
    echo "There is no $ENV_DIR/.env, so this run cannot tell which database and which backup folder are this install's: a purge removes .env, and one before this run may have removed it, with the settings that named them, and kept these (another install's database or its copies, or the backups it was told to keep). Going by the default paths, this run could take:"
    printf '%s\n' "$NO_ENV_FOUND" | sed -n '1,6s/^/  · /p'
    NO_ENV_MORE=$(( $(printf '%s\n' "$NO_ENV_FOUND" | wc -l) - 6 ))
    [ "$NO_ENV_MORE" -le 0 ] || echo "  …and $NO_ENV_MORE more"
    echo "Refusing: nothing was stopped or removed."
    echo "  If they are this install's: put back in $ENV_DIR/.env the lines that named its database and backup folder (HATCHABOT_DB=…, HATCHABOT_BACKUP_DIR=…; an empty .env if it used the default paths), with its key if you have it (HATCHABOT_SECRET_KEY), then run this again. Or delete them by hand."
    echo "  If they are not: move them out of the way, then run this again."
    exit 2
  fi
fi

# What a purge's data step may take from the data folder: worked out there,
# from inside it, and before anything is stopped for a data folder that is a
# link (HB-1957, below).
# Never another database with it (HB-1052). Installs may keep their databases
# side by side in one folder (why a move's copies are kept per database,
# MOVE_COPY_ID below), and the folder's name alone said all of it was this
# one's: purging one install took the other's database, and its members,
# settings and keys with it.
# A database is a file by a database's name (*.sqlite, *.sqlite3, *.db), what
# SQLite keeps beside one (-wal, -shm, -journal), or a file that begins as an
# SQLite file does, under any name, here or in a folder below. Not looked in:
# the backups (their sets hold copies of this database, and they stay anyway)
# and what the app keeps beside its database (BESIDE_DB, from src/: images'
# build logs, release manifests, the memory search service, its model, app
# sources, the management chat's CLI home, the limits check).
BESIDE_DB="app-sources derived-builds embed embed-hosts limits-check.json mgmt-cli-home models release-manifests"
# 0: a database; 1: not one; 2: it cannot be read, so it may be one.
is_database() {
  case "${1##*/}" in *.sqlite|*.sqlite3|*.db|*-wal|*-shm|*-journal) return 0 ;; esac
  [ -f "$1" ] || return 1
  [ -r "$1" ] || return 2
  # Its first 15 bytes, read by the shell itself: a head and a tr for each
  # file made a big tree in the folder slow to check (HB-1153). Up to a NUL
  # (-d ''), which the header has only after those 15, so none reaches the
  # value; byte by byte in the C locale other_databases runs in.
  local h=""
  IFS= read -r -d '' -n 15 h 2>/dev/null < "$1"
  [ "$h" = "SQLite format 3" ]
}
# A line for each: "=<path>" a database, "?<path>" a file or folder that
# cannot be read, so may be or hold one.
found_db() {
  is_database "$1"
  case $? in 0) printf '=%s\n' "$DATA_DIR/${1#./}" ;; 2) printf '?%s\n' "$DATA_DIR/${1#./}" ;; esac
}
readable_dir() { [ -r "$1" ] && [ -x "$1" ]; }
other_databases() {
  # The C locale: is_database reads bytes, and a file that is not UTF-8 is
  # read as one too.
  local e n f LC_ALL=C
  readable_dir . || { printf '?%s\n' "$DATA_DIR"; return 0; }
  for e in ./* ./.[!.]* ./..?*; do
    { [ -e "$e" ] || [ -L "$e" ]; } || continue
    n="${e##*/}"
    case "$n" in "$DB_NAME"|"$DB_NAME-wal"|"$DB_NAME-shm"|"$DB_NAME-journal"|"$DB_NAME.lock"|"$DB_NAME.rolled-back"|"$DB_NAME.rolled-back.prev"|"$DB_NAME.rolled-back.tmp"|"$DB_NAME.uses-this-folder"|"$DB_NAME".uses-this-folder.*.tmp|"$DB_NAME".from-*|"$DB_NAME".schema-work.*|"$DB_NAME.docker-context"|"$DB_NAME".docker-context.*.tmp) continue ;; esac
    [ "$n" = "$KEEP_TOP" ] && continue
    # This run's own move copies go before the data step looks
    # (MOVE_COPY_ID), so what is in them is not another's. Looked in here, an
    # unreadable file there read as part of the folder that may be another
    # install's, and a linked folder that then went whole was refused at the
    # end (review of HB-1957, point 2). Nor is what is left of them after the
    # data step, when it could not remove them all (HB-2009).
    [ -n "$MOVE_COPY_ID" ] && [ "$n" = "move-copies-$MOVE_COPY_ID" ] && continue
    case " $BESIDE_DB " in *" $n "*) continue ;; esac
    if [ -L "$e" ]; then continue   # removing the folder takes the link, not what it leads to
    elif [ -d "$e" ]; then
      # A folder below that cannot be read was passed over in silence, and
      # rm -rf then took what it could around it, keys and all. Each folder
      # find names is tested (a Mac's find has no -readable).
      while IFS= read -r -d '' f; do readable_dir "$f" || printf '?%s\n' "$DATA_DIR/${f#./}"; done < <(find "$e" -type d -print0 2>/dev/null)
      while IFS= read -r -d '' f; do found_db "$f"; done < <(find "$e" -type f -print0 2>/dev/null)
    else found_db "$e"; fi
  done
}
# The folder of this database's own move copies, by the database's name, as
# backups.ts names it: the name separates installs sharing the folder and
# stays the same across a release's data/ link. Empty when it cannot be told.
MOVE_COPY_ID=""
if [ "$PURGE" = 1 ]; then
  MOVE_COPY_ID="$(node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(require("node:path").basename(process.argv[1])).digest("hex").slice(0,16))' "$DB_PATH" 2>/dev/null)" || MOVE_COPY_ID=""
  [[ "$MOVE_COPY_ID" =~ ^[a-f0-9]{16}$ ]] || MOVE_COPY_ID=""
fi
# data_folder_plan: run inside the data folder (cd -P there). Sets
# DB_ONLY=1 when only this database's own files may go from it, and
# KEEP_DATA_WHY to why the folder stays; KEEP_TOP, the entry in it that holds
# the backup folder; OTHER_COPIES, the move copies no database here can be
# told to own; OTHER_DBS, what other_databases finds (only in Hatchabot's own
# folder, the one that may go whole). "before": this run has not yet removed
# its own move copies (the data step does first), so they do not keep the
# folder. After, what is left of them does: they are this install's, and are
# said as that (HB-2009), but other_databases does not look in them, nor in
# the folders the app keeps beside a database (models/ and the rest), so a
# sweep of the folder could take another's database there (review of S79).
PLAN_BEFORE=""
# holds_backups DIR: 0 when the folder DIR (not a link: rm takes a link
# alone) is the backup folder or holds it, by what each is (-ef), from every
# byte of the backup folder's physical path (followed_path: the links at its
# name followed, and its parent's real path, never a cd into it, which a
# folder this user cannot enter refused); 2 when where the backup folder is
# cannot be told; else 1. The data step's own move copies went
# before anything looked, and a backup folder in them went too, --backups
# or not (review of S79, point 7); and by the text of pwd -P's paths, a
# backup folder whose name ends in a line break was taken for the one
# beside it without, and the sweep of the data folder took its sets
# (point 13).
holds_backups() {
  local a
  [ -d "$1" ] && [ ! -L "$1" ] && [ -d "$BACKUP_DIR" ] || return 1
  a="$(followed_path "${BACKUP_DIR%/}" && printf x)" || return 2
  a="${a%x}"
  case "${a##*/}" in .) a="${a%/*}" ;; ..) a="${a%/*}"; a="${a%/*}" ;; esac   # its parent's path is physical: no link to step back over
  while :; do
    [ ! "$a/" -ef "$1/" ] || return 0
    [ -n "$a" ] || return 1
    a="${a%/*}"
  done
}
data_folder_plan() {
  local d
  PLAN_BEFORE="${1:-}"
  DB_ONLY=0; KEEP_TOP=""; KEEP_DATA_WHY="it is the backup folder too, so the folder stays"; OTHER_COPIES=(); OTHER_DBS=""
  # A backup folder inside the data folder is not part of the data: removing
  # the data folder whole took the backups with it, --backups or not. Each
  # by what it is (-ef, holds_backups), never by the text of a path pwd -P
  # gave, which drops the line breaks a name ends with (review of S79,
  # point 13); KEEP_TOP is the entry's own name, as the folder lists it.
  if [ -d "$BACKUP_DIR" ] && [ -d "$DATA_DIR" ]; then
    if real_dir ./; then
      d="${REAL_DIR%/}"
      while :; do                                                      # the data folder IS the backup folder, or inside it
        if [ "$d/" -ef "$BACKUP_DIR/" ]; then DB_ONLY=1; break; fi
        [ -n "$d" ] || break
        d="${d%/*}"
      done
    else DB_ONLY=1; KEEP_DATA_WHY="where it is cannot be told, so the folder stays"; fi
    for d in ./* ./.[!.]* ./..?*; do                                   # the backups are inside the data folder: the entry that holds them
      holds_backups "$d"
      case $? in
        0) KEEP_TOP="${d#./}"; break ;;
        2) DB_ONLY=1; KEEP_DATA_WHY="where the backup folder $BACKUP_DIR is cannot be told, so the folder stays"; break ;;
      esac
    done
  fi
  # Neither an unmarked legacy copy nor another database's namespace is ours
  # to remove. Keep them even when the parent has Hatchabot's usual name.
  for d in ./move-copies ./move-copies-*; do
    [ -d "$d" ] || continue
    # This database's own (MOVE_COPY_ID) are this install's: never "cannot
    # be attributed" (HB-2009). Before the data step they go; after it, the
    # ones it could not remove, or the key rule kept, keep the folder.
    if [ -n "$MOVE_COPY_ID" ] && [ "$d" = "./move-copies-$MOVE_COPY_ID" ]; then
      [ "$PLAN_BEFORE" = before ] && continue
      DB_ONLY=1; KEEP_DATA_WHY="this install's move copies, $DATA_DIR/${d#./}, are still in it (above), so the folder stays"
      continue
    fi
    DB_ONLY=1; KEEP_DATA_WHY="it holds move copies from another install or an older version"
    OTHER_COPIES+=("$d")
  done
  case "$DATA_DIR" in
    "$ENV_DIR/data"|*/hatchabot-data|*/agentclaw-data)
      [ "$DB_ONLY" = 1 ] || OTHER_DBS="$(other_databases)"
      if [ -n "$OTHER_DBS" ]; then
        DB_ONLY=1
        if grep -q '^=' <<<"$OTHER_DBS"; then KEEP_DATA_WHY="another database shares the folder, so the folder stays"
        else KEEP_DATA_WHY="part of it cannot be read, and may be another install's, so the folder stays"; fi
      fi ;;
  esac
  return 0
}
# A data folder that is a link (HB-1957). Hatchabot's own data folder goes
# whole when nothing else is in it (the data step, below), and a removal
# through a link takes only the link: the database stayed, and so did .env
# with its key, and the purge said "Could not confirm removal" only after the
# service, the CLI and the agents were gone. So that layout is worked out
# here, as the data step will (data_folder_plan), and refused before anything
# is stopped. With --backups, a backup folder inside it that the cleanup
# empties (backups_go_whole) leaves the data folder to go whole: that counts
# as whole too; one it keeps (another install's sets, a file of the owner's)
# keeps the folder, and the purge goes on through the link (review of
# HB-1957, point 10). A linked folder where only the database's own files go
# (another database, move copies or the backups beside it) is purged through
# the link, as before. With no database there (a disk not mounted under the
# link), going whole took the link: the install's path to its database, once
# that disk was back, went with the service (review, point 3).
if [ "$PURGE" = 1 ] && [ -L "$DATA_DIR" ]; then
  case "$DATA_DIR" in
    "$ENV_DIR/data"|*/hatchabot-data|*/agentclaw-data)
      LINKED_PLAN="$(cd -P -- "$DATA_DIR" 2>/dev/null && data_folder_plan before >/dev/null 2>&1 && {
        if [ "$DB_ONLY" = 1 ]; then echo part
        elif [ -n "$KEEP_TOP" ] && { [ "$BACKUPS" != 1 ] || ! backups_go_whole; }; then echo part
        else echo whole; fi; })" || LINKED_PLAN=""
      if [ "$LINKED_PLAN" != part ]; then
        LINKED_TO="$(cd -P -- "$DATA_DIR" 2>/dev/null && pwd -P)" || LINKED_TO=""
        echo "The data folder $DATA_DIR is a link to ${LINKED_TO:-a folder that cannot be reached}."
        if [ "$DB_FOUND" = 1 ]; then
          echo "--purge removes Hatchabot's data folder whole, and through a link that takes only the link: the database ($DB_PATH) would stay, and $ENV_DIR/.env with its key, after the service, the CLI and the agents were gone. Refusing: nothing was stopped or removed."
          # The database where it is: its own file when it is a link too
          # (DB_LED_TO), never a second link the next run would only unlink.
          TARGET_DB="$DB_LED_TO"
          [ -n "$TARGET_DB" ] || [ -z "$LINKED_TO" ] || TARGET_DB="$LINKED_TO/$DB_NAME"
          case "$TARGET_DB" in
            "") ;;
            *$'\n'*) echo "  Its path has a line break in it, which a line of .env cannot hold: move the database to a path without one, and name it in $ENV_DIR/.env (HATCHABOT_DB=…), then run this again." ;;
            *)
              TARGET_IN="$(dirname "$TARGET_DB")"
              case "$TARGET_IN" in
                */hatchabot-data|*/agentclaw-data) GOES="the database there with what SQLite and Hatchabot keep beside it, and, as it is named as Hatchabot's own, the folder $TARGET_IN with everything in it unless another database is in it" ;;
                *) GOES="the database there with what SQLite and Hatchabot keep beside it (the folder $TARGET_IN stays: it is not named as Hatchabot's own)" ;;
              esac
              echo "  To purge it, name the database where it is: put this line in $ENV_DIR/.env (the same database, which the service then reads there):"
              printf '    HATCHABOT_DB=%s\n' "$(env_value "$TARGET_DB")"
              echo "  Then run this again. It removes $GOES, the service, the CLI, this install's agents and their volumes, and .env with the key."
              printf '  The link stays, for you to remove after: rm %s\n' "$(shell_word "$DATA_DIR")" ;;
          esac
        else
          echo "There is no database at $DB_PATH now (is the disk the link leads to not mounted?). --purge removes Hatchabot's data folder whole, and through a link that takes only the link: once the link is gone, mounting that disk again no longer brings this install's database back. Refusing: nothing was stopped or removed."
          echo "  If the database is on a disk that is not mounted now, mount it, then run this again."
          printf '  If it is gone for good, remove the link yourself (rm %s), then run this again.\n' "$(shell_word "$DATA_DIR")"
        fi
        exit 2
      fi ;;
  esac
fi

PREFIX="${HATCHABOT_PREFIX:-hatchabot}"
# Containers and volumes belong to Hatchabot by name: agentclaw- is the old
# prefix, still worn by agents made before the rename.
# THIS install's agents — the names its database holds — never every
# hatchabot-* container on the machine: a test install beside production used
# to stop (or, with --purge, destroy) production's agents (26th audit). With
# no readable database there is nothing to scope by, and docker is left alone.
# One line per agent, "<container> <volume>", by the provider's own rule
# (src/domain/dockerNames.ts, kept the same by test/dockerNames.test.ts):
# a legacy pre-slug ref (docker://<short id>) is agentclaw-<short> and
# agentclaw-vol-<short>. The bare id was looked up, found nothing, and such
# agents were "none running" while they ran, and orphaned by a purge (HB-0282).
# `agent_names local`: only the agents that should be on this machine's
# Docker, not deleted (the app removed their runtime first) and not on a
# runner (HB-1728 review 2).
agent_names() {
  [ -f "$DB_PATH" ] && [ -d "$REPO/node_modules/better-sqlite3" ] || return 0
  (cd "$REPO" && node -e '
    const db = require("better-sqlite3")(process.argv[1], { readonly: true });
    const P = process.argv[2];
    let rows = db.prepare("SELECT * FROM agents WHERE runtime_ref IS NOT NULL").all();
    if (process.argv[3] === "local") {
      const has = (t, c) => !!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(t, c);
      const hosts = new Map(has("agents", "host_id") && has("hosts", "settings") ? db.prepare("SELECT id, settings FROM hosts").all().map((h) => [h.id, h.settings]) : []);
      rows = rows.filter((r) => {
        if (r.state === "DELETED") return false;
        let s = {}; try { s = JSON.parse(hosts.get(r.host_id)) || {}; } catch {}
        return !(typeof s.dockerHost === "string" && s.dockerHost.trim());
      });
    }
    for (const r of rows) {
      const s = String(r.runtime_ref);
      const n = s.replace(/^\w+:\/\//, "");
      if (!s.startsWith("docker://") || n.startsWith(P + "-") || n.startsWith("agentclaw-")) { console.log(n + " " + n + "-vol"); continue; }
      const p = P === "hatchabot" ? "agentclaw" : P;
      console.log(p + "-" + n.slice(0, 12) + " " + p + "-vol-" + n.slice(0, 12));
    }' "$DB_PATH" "$PREFIX" "${1:-}" 2>/dev/null)
}
# Its exit status counts too: a database the module cannot open (a Node major
# upgrade breaks the native build) printed nothing, which read as "no agents"
# — "none running" with agents still up, or a purge that orphaned every
# volume (night review, 2026-09-28).
if AGENT_REFS="$(agent_names)"; then DB_READ=1; else DB_READ=0; AGENT_REFS=""; fi
# This machine's live agents, each "<container> <volume>": the ones a purge
# must find on the Docker it asks (HB-1728 review 2). Not read: every agent.
LOCAL_REFS="$(agent_names local)" || LOCAL_REFS="$AGENT_REFS"
LOCAL_N="$(printf '%s\n' "$LOCAL_REFS" | grep -c .)" || LOCAL_N=0
NAMES="$(printf '%s\n' "$AGENT_REFS" | cut -s -d' ' -f1)"
VOL_NAMES="$(printf '%s\n' "$AGENT_REFS" | cut -s -d' ' -f2)"
if [ "$DB_READ" = 0 ]; then
  check_database
  echo "Cannot read the database at $DB_PATH (node could not open it — after a Node upgrade, run npm rebuild in $REPO), so this install's agents are unknown. Refusing rather than guess."; exit 2
fi
# A database that is there but cannot be read (no node_modules yet) names no
# agents: a purge would then delete the only map from agents to volumes and
# leave every container nameless (30th audit). Refuse, rather than guess.
if [ "$PURGE" = 1 ] && [ -f "$DB_PATH" ] && [ ! -d "$REPO/node_modules/better-sqlite3" ]; then
  echo "Cannot read the database at $DB_PATH (dependencies are not installed: run npm ci in $REPO first), so --purge would orphan every agent's volume. Refusing."; exit 2
fi
# Agents on a runner (a host with a Docker endpoint of its own, its
# settings.dockerHost) live on another machine's daemon, and every docker
# command here asks this one: --purge deleted the only record of them and the
# key to their data, said they were gone, and left them running there (audit
# #037). They are named; --purge refuses while there are any, unless
# --forget-runners says to leave them where they are. Not a DELETED one: the
# app removed its runtime before it said so, and its row is history kept for
# the slug. Counted, a runner's last deleted agent blocked every purge, with
# "Delete them in the app first" for agents already deleted (HB-0345).
runner_agents() {
  [ -f "$DB_PATH" ] && [ -d "$REPO/node_modules/better-sqlite3" ] || return 0
  (cd "$REPO" && node -e '
    const db = require("better-sqlite3")(process.argv[1], { readonly: true });
    const has = (t, c) => !!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(t, c);
    if (!has("agents", "host_id") || !has("hosts", "settings")) process.exit(0);
    const live = has("agents", "state") ? " WHERE a.state IS NOT \x27DELETED\x27" : "";
    for (const r of db.prepare("SELECT a.name AS agent, h.name AS host, h.settings AS settings FROM agents a JOIN hosts h ON h.id = a.host_id" + live).all()) {
      let s = {}; try { s = JSON.parse(r.settings) || {}; } catch {}
      const at = typeof s.dockerHost === "string" ? s.dockerHost.trim() : "";
      if (at) console.log(`${r.agent} (on ${r.host}: ${at})`);
    }' "$DB_PATH" 2>/dev/null)
}
if RUNNERS="$(runner_agents)"; then :; else
  RUNNERS=""
  check_database
  if [ "$PURGE" = 1 ]; then echo "Cannot read which machines this install's agents run on ($DB_PATH), so --purge could forget agents running on another machine. Refusing."; exit 2; fi
fi
if [ -n "$RUNNERS" ] && [ "$PURGE" = 1 ] && [ "$FORGET_RUNNERS" != 1 ]; then
  echo "These agents run on another machine (a runner), which this script does not reach:"
  printf '%s\n' "$RUNNERS" | sed 's/^/  · /'
  echo "--purge would delete the only record of them, and the key to their data, and leave them running there."
  echo "  Delete them in the app first (or move them to this machine), then purge again."
  echo "  To purge anyway and leave them running where they are: add --forget-runners."
  exit 2
fi
# This install's docker calls go to the Docker its service runs its agents
# on, as its start wrote it down beside the database (a start that finds
# the record's context missing for now keeps it, and a first start on a
# Docker with none of its agents writes none: service_docker_context,
# scripts/service-env.sh; HB-1732, HB-1733, HB-1734), unless .env sets
# DOCKER_HOST or DOCKER_CONTEXT: after Docker Desktop opened on Linux and made
# its context current, the docker CLI's has none of its agents, and a --purge
# removed none of them but deleted the database that named them (HB-1728).
# A record this client cannot use (run as another user, whose docker config
# lacks that context; a context removed since) says the agents are on a
# Docker this run cannot reach: a --purge of agents refuses, as for a Docker
# that does not answer, unless --purge-anyway (HB-1728 review).
CONTEXT_STOPS=""
if [ "$PURGE" = 1 ] && [ "$PURGE_ANYWAY" != 1 ] && [ "$LOCAL_N" -gt 0 ]; then CONTEXT_STOPS="so --purge stops here (below)."; fi
if ! service_docker_context "$DB_PATH" "$CONTEXT_STOPS" && [ -n "$CONTEXT_STOPS" ]; then
  echo "The docker context Hatchabot's service runs its agents on, as its start wrote it down in $DB_PATH.docker-context, is not one the docker client here can use (above)."
  echo "--purge would ask another Docker, find none of this install's $LOCAL_N agent$([ "$LOCAL_N" = 1 ] || echo s) on this machine there, and delete the database and .env, the only record of them and the key to their data. Refusing."
  echo "  Run this as the user Hatchabot runs as (its docker client has that context), or name the Docker its agents are on in $ENV_DIR/.env (DOCKER_CONTEXT=<a context of this client> or DOCKER_HOST=…), then run this again."
  echo "  If its agents are gone from this machine for good: --purge-anyway."
  exit 2
fi
# Docker must answer before anything is taken away. A daemon that was down (or
# a docker group this session does not have yet) answered every lookup with
# nothing, read as "no agents, no volumes": --purge then deleted the database
# and .env — the only map from the agents to their containers and volumes, and
# the key — said they were all gone, and left them running (audit #024).
DOCKER_OK=0; DOCKER_LOST=0; DOCKER_KEPT=0; AGENTS_UP=""; AGENTS_UP_HOW=""
have docker && docker info >/dev/null 2>&1 && DOCKER_OK=1
if [ "$PURGE" = 1 ] && [ -n "$NAMES" ] && [ "$DOCKER_OK" != 1 ]; then
  if have docker; then echo "Docker is not answering (is it running, and is $(id -un) in the docker group?), so this install's"
  else echo "There is no docker command here, so this install's"; fi
  echo "$(wc -w <<<"$NAMES" | tr -d ' ') agents can be neither stopped nor removed. Refusing to --purge: the database and .env"
  echo "are the only record of which containers and volumes are theirs. Start Docker and run this again."
  echo "(If Docker and its volumes are gone from this machine for good, delete $DB_PATH and $ENV_DIR/.env by hand.)"
  exit 2
fi
agent_ids() {
  [ -f "$DB_PATH" ] && [ -d "$REPO/node_modules/better-sqlite3" ] || return 0
  (cd "$REPO" && node -e '
    const db = require("better-sqlite3")(process.argv[1], { readonly: true });
    for (const r of db.prepare("SELECT id FROM agents").all()) console.log(r.id);' "$DB_PATH" 2>/dev/null)
}
AGENT_IDS="$(agent_ids)"
# A lookup that fails is not "none": it returns 1, and the caller says so.
containers() {
  [ -n "$NAMES" ] || return 0
  local n
  for n in $NAMES; do docker ps -aq --filter "name=^/$n$" 2>/dev/null || return 1; done
}
# The service containers of THIS install: its agents' doormen (by the agent
# label), their browsers (by the agent container they belong to), and the
# memory search service pair under this install's prefix. Left behind, a
# doorman kept its console port and an embedder its old key, and a reinstall
# failed on both (a MacBook, 2026-09-25). A browser went on running in the
# stopped agent's network, after "no longer running" (HB-0344).
# Every question is asked and what answered is listed, as before; 1 at the
# end when any went unanswered (other_installs, review of S79, point 14). It
# returned at the first: the stop then removed none of the service
# containers after it (release review of S79).
service_containers() {
  local n failed=0
  for id in $AGENT_IDS; do docker ps -aq --filter "label=hatchabot.role=doorman" --filter "label=hatchabot.agent=$id" 2>/dev/null || failed=1; done
  for n in $NAMES; do docker ps -aq --filter "label=hatchabot.role=browser" --filter "label=hatchabot.browser-of=$n" 2>/dev/null || failed=1; done
  docker ps -aq --filter "name=^/$PREFIX-embedder$" --filter "name=^/$PREFIX-embed-door$" 2>/dev/null || failed=1
  return "$failed"
}
service_networks() {
  for id in $AGENT_IDS; do docker network ls -q --filter "name=^$PREFIX-ops-$(echo "$id" | tr -cd 'A-Za-z0-9' | cut -c1-12)$" 2>/dev/null; done
  docker network ls -q --filter "name=^$PREFIX-embed$" 2>/dev/null
}
volumes() {
  [ -n "$VOL_NAMES" ] || return 0
  local v n
  for v in $VOL_NAMES; do docker volume ls -q --filter "name=^$v$" 2>/dev/null || return 1; done
  # The logins their browsers kept (Keep its logins), by the agent container they belong to.
  for n in $NAMES; do docker volume ls -q --filter "label=hatchabot.role=browser-logins" --filter "label=hatchabot.browser-of=$n" 2>/dev/null || return 1; done
}
# Which of this install's agents still run (a container name a line); one
# Docker could not be asked about counts as running.
running_agents() {
  local n r
  for n in $NAMES; do r="$(docker ps -q --filter "name=^/$n$" 2>/dev/null)" || r=unknown; [ -z "$r" ] || echo "$n"; done
}
# Containers on this daemon that belong to ANOTHER Hatchabot install: an
# agent (hatchabot.gen), a service container (hatchabot.role) or the name
# prefix, and not one of this install's own. While any is there, the images
# and the agents' network stay — the other install makes its next agents from
# the same tags and on the same network (review, 2026-10-09). 1 when Docker
# did not answer every question: an answer of nothing read as none, and the
# images and the network another install used went (review of S79, point 14).
other_installs() {
  local mine all
  mine="$( { containers && service_containers; } 2>/dev/null)" || return 1
  all="$( { docker ps -aq --filter "label=hatchabot.gen" &&
    docker ps -aq --filter "label=hatchabot.role" &&
    docker ps -aq --filter "name=^/hatchabot-" &&
    docker ps -aq --filter "name=^/agentclaw-" &&
    { [ "$PREFIX" = hatchabot ] || docker ps -aq --filter "name=^/$PREFIX-"; }; } 2>/dev/null)" || return 1
  sort -u <<<"$all" | while read -r id; do
    [ -n "$id" ] && ! grep -qxF "$id" <<<"$mine" && echo "$id"
  done
  return 0
}
# The runtime images to delete with --purge: the ones this install's agents and
# classes name, plus the default tag — but never one that ANY container still
# on the daemon uses (a production checkout beside a test one shares
# hatchabot-runtime:latest; purging the test used to untag production's, 30th
# audit). Run after this install's containers are gone. "Uses" is by image ID:
# a container shows the tag it was made from only while the tag still points
# there (a moved tag shows an ID), and one image can wear several tags.
NAMED_IMAGES="$( [ -f "$DB_PATH" ] && [ -d "$REPO/node_modules/better-sqlite3" ] && (cd "$REPO" && node -e '
    const db = require("better-sqlite3")(process.argv[1], { readonly: true });
    const out = new Set();
    for (const t of ["agents", "agent_classes"]) { try { for (const r of db.prepare(`SELECT DISTINCT image FROM ${t} WHERE image IS NOT NULL`).all()) out.add(r.image); } catch {} }
    console.log([...out].join("\n"));' "$DB_PATH" 2>/dev/null) )"
# 1, and none, when Docker did not say which containers there are, or what
# image each uses (review of S79, point 14).
images() {
  local others; others="$(other_installs)" || return 1
  others="$(printf '%s' "$others" | grep -c . | tr -d ' ')"
  if [ "$others" != 0 ]; then
    echo "  keeping the runtime images — $others containers of another Hatchabot install on this machine may need them" >&2
    return 0
  fi
  local ids inuse=""
  ids="$(docker ps -aq 2>/dev/null)" || return 1
  # shellcheck disable=SC2086
  if [ -n "$ids" ]; then inuse="$(docker inspect --format '{{.Image}}' $ids 2>/dev/null)" || return 1; inuse="$(sort -u <<<"$inuse")"; fi
  { printf '%s\n' "${HATCHABOT_IMAGE:-hatchabot-runtime:latest}"; [ -n "$NAMED_IMAGES" ] && printf '%s\n' "$NAMED_IMAGES"; } \
    | grep -E '^hatchabot-runtime:' | sort -u | while read -r img; do
      [ -n "$img" ] || continue
      id="$(docker image inspect --format '{{.Id}}' "$img" 2>/dev/null)"
      [ -n "$id" ] || continue   # not on this machine: nothing to delete
      grep -qxF "$id" <<<"$inuse" && { echo "  keeping $img — another container on this machine still uses it" >&2; continue; }
      echo "$img"
    done
  return 0   # the list's own status (pipefail: no NAMED_IMAGES) is no failure to ask Docker
}

# The sets in the backup folder (is_set, above).
backup_sets() {
  local d n=0
  for d in "$BACKUP_DIR"/20??-??-??; do
    if is_set "$d"; then n=$((n + 1)); fi
  done
  echo "$n"
}

# The Docker asked: by .env's DOCKER_HOST or DOCKER_CONTEXT, the service's
# record, or the docker CLI's current context.
asked_docker() {
  if [ -n "${DOCKER_HOST:-}" ]; then printf 'DOCKER_HOST=%s' "$DOCKER_HOST"; return 0; fi
  local c="${DOCKER_CONTEXT:-}"
  [ -n "$c" ] || c="$(docker context inspect --format '{{.Name}}' 2>/dev/null)" || c=""
  printf 'the docker context "%s"' "${c:-?}"
}
# A Docker that answers and lacks any of this install's agents on this
# machine (neither its container nor its volume is there) is not where they
# all are: Docker Engine and Docker Desktop on one machine, another context,
# another user's docker config. A --purge read that as "nothing to remove"
# and deleted the database and .env, the only record of them and the key to
# their data (HB-1728 review). One agent found was not enough: an empty
# volume made under its name on the other Docker (a Retry after Hatchabot
# moved there) let the purge through for the rest (review 2). So each agent
# is looked for, and the purge refuses, naming the missing ones and the
# Docker it asked, unless --purge-anyway. A lookup that fails is left to the
# purge's own (it keeps the database then); a Docker that does not answer at
# all is refused above (audit #024).
if [ "$PURGE" = 1 ] && [ "$PURGE_ANYWAY" != 1 ] && [ "$LOCAL_N" -gt 0 ] && [ "$DOCKER_OK" = 1 ]; then
  MISSING=""
  while read -r c v; do
    [ -n "$c" ] || continue
    fc="$(docker ps -aq --filter "name=^/$c$" 2>/dev/null </dev/null)" || continue
    fv="$(docker volume ls -q --filter "name=^$v$" 2>/dev/null </dev/null)" || continue
    [ -n "$fc$fv" ] || MISSING="$MISSING $c"
  done <<<"$LOCAL_REFS"
  if [ -n "$MISSING" ]; then
    echo "Docker answered on $(asked_docker), and $(wc -w <<<"$MISSING" | tr -d ' ') of this install's $LOCAL_N agent$([ "$LOCAL_N" = 1 ] || echo s) on this machine have neither a container nor a volume there:"
    for c in $MISSING; do echo "  · $c"; done
    echo "They may be on another Docker (Docker Engine and Docker Desktop each have their own: docker context ls), and --purge would delete the database and .env, the only record of them and the key to their data. Refusing."
    echo "  If they are on another Docker: name it in $ENV_DIR/.env (DOCKER_CONTEXT=… or DOCKER_HOST=…), then run this again."
    echo "  If they are gone from this machine for good (or never started): --purge-anyway."
    exit 2
  fi
fi

say "This install"
echo "  repo:      $REPO"
echo "  data:      $DATA_DIR $([ -f "$DB_PATH" ] && echo "(database present)" || echo "(no database)")"
echo "  backups:   $BACKUP_DIR $([ -d "$BACKUP_DIR" ] && echo "($(backup_sets) sets)" || echo "(none)")"
if have docker; then
  echo "  agents:    $(containers | wc -l | tr -d ' ') containers, $(volumes | wc -l | tr -d ' ') volumes"
  echo "  images:    $(images | wc -l | tr -d ' ') runtime images"
fi
[ -z "$RUNNERS" ] || echo "  runners:   $(printf '%s\n' "$RUNNERS" | wc -l | tr -d ' ') agents on other machines — not reached from here, they keep running there"
echo
# The images and the agents' network stay while another install's containers
# are here (other_installs), as images() and the network step below keep
# them; with no database, this install's own agents count as another's. The
# banner said they would be DELETED all the same (review of HB-1383).
OTHERS_N=0
if [ "$PURGE" = 1 ] && have docker; then OTHERS_N="$(other_installs | wc -l | tr -d ' ')"; fi
KEPT_SAID="        The runtime images and the docker network are KEPT: $OTHERS_N container$([ "$OTHERS_N" = 1 ] || echo s) of another Hatchabot install on this machine may use them"
if [ "$PURGE" = 1 ] && [ "$DB_FOUND" = 1 ] && [ "$OTHERS_N" = 0 ]; then
  echo "  MODE: --purge — agent volumes, the database$([ "$BACKUPS" = 1 ] && echo ", the backups"), the runtime images"
  echo "        and the docker network will be DELETED. Agents cannot be recovered$([ "$BACKUPS" = 1 ] && echo " (not even from a backup)")."
elif [ "$PURGE" = 1 ] && [ "$DB_FOUND" = 1 ]; then
  echo "  MODE: --purge — agent volumes and the database$([ "$BACKUPS" = 1 ] && echo " and the backups") will be DELETED. Agents cannot be recovered$([ "$BACKUPS" = 1 ] && echo " (not even from a backup)")."
  echo "$KEPT_SAID."
elif [ "$PURGE" = 1 ]; then
  # No database to read: it said the agents' volumes and the database would
  # go, and there were none of either it could find (HB-1383).
  echo "  MODE: --purge — there is no database at $DB_PATH, so no agent of this install's is known, and"
  if [ "$OTHERS_N" = 0 ]; then
    echo "        none of their volumes will be removed. $([ "$BACKUPS" = 1 ] && echo "The backups, the" || echo "The") runtime images and the docker network will be DELETED."
  else
    echo "        none of their volumes will be removed.$([ "$BACKUPS" = 1 ] && echo " The backups will be DELETED.")"
    echo "$KEPT_SAID (with no database, this install's own agents count as another's)."
  fi
else
  echo "  MODE: service only — agents are STOPPED, not deleted, and their"
  echo "        volumes, the database, the backups and the images are KEPT."
  echo "        Re-run scripts/setup-host.sh and start them again."
fi

if [ "$ASSUME_YES" != 1 ]; then
  if [ "$PURGE" = 1 ]; then
    printf '\nType "purge" to confirm: '; read -r ans
    [ "$ans" = "purge" ] || { echo "Nothing done."; exit 1; }
  else
    printf '\nUninstall the service? [y/N] '; read -r ans
    case "$ans" in y|Y|yes|YES) ;; *) echo "Nothing done."; exit 1 ;; esac
  fi
fi

check_database
say "Stopping the service…"
# A stop that failed is not a stop. It was ignored: the unit went, the
# database and .env were deleted under the running service, and the last line
# said Hatchabot was no longer running (audit #027). Now a unit or job that
# cannot be seen stopped stays, and nothing else is touched.
STILL_RUNNING=""; NO_BUS=0; NO_SYSTEMD=0
if [ "$(uname -s)" = "Darwin" ]; then
  # Both spellings: a host set up before the 2026-09 rename still runs
  # com.agentclaw.* jobs, and looking only for the new names uninstalled
  # nothing at all on it.
  UNITS_FOUND=0
  for p in com.hatchabot.control-plane com.hatchabot.backup com.agentclaw.control-plane com.agentclaw.backup; do
    PLIST="$HOME/Library/LaunchAgents/$p.plist"
    [ -f "$PLIST" ] || continue
    UNITS_FOUND=1
    # Loaded before this run, by launchd's own word: only that one is named
    # to load again. Not found is not loaded (a job unloaded on purpose);
    # any other answer is one it could not tell (review of HB-1964).
    lrc=0; lerr="$(launchctl list "$p" 2>&1 >/dev/null)" || lrc=$?
    if [ "$lrc" = 0 ]; then was=loaded
    elif [ "$lrc" = 113 ]; then was=absent
    else
      case "$lerr" in *"Could not find service"*) was=absent ;; *) was=unknown ;; esac
    fi
    launchctl unload "$PLIST" 2>/dev/null || true
    # The job's label is its file's name; launchd still lists a loaded one.
    if launchctl list "$p" >/dev/null 2>&1; then
      echo "  could NOT stop $p (launchctl still lists it) — kept"
      STILL_RUNNING="$STILL_RUNNING $p"; continue
    fi
    # A job in LaunchAgents is loaded at each login: loading it again is
    # what it was before (it runs at once only if it does at a login).
    STOPPED_FILES+=("$PLIST")
    case "$was" in loaded) RESTART_FILES+=("$PLIST") ;; unknown) UNSURE_FILES+=("$PLIST") ;; esac
  done
  [ "$UNITS_FOUND" = 1 ] || echo "  no launchd jobs found (nothing was installed, or it runs under a different user)"
else
  # Where systemd does not run the machine (WSL without it, a container: no
  # systemctl, or it says "offline", its word for another program as PID 1)
  # no unit can be running, and refusing until one is seen stopped would
  # never let Hatchabot be uninstalled: the unit files go, and what cannot be
  # known from here, a server started by hand, is said.
  no_systemd() { ! have systemctl || [ "$(systemctl is-system-running 2>/dev/null)" = offline ]; }
  UNITS_FOUND=0
  for unit in hatchabot.service hatchabot-backup.timer hatchabot-backup.service hatchabot-mgmt-bot.service \
              hatchabot-follow-channel.timer hatchabot-follow-channel.service hatchabot-follow-latest.timer hatchabot-follow-latest.service \
              hatchabot-privacy-sync.timer hatchabot-privacy-sync.service \
              agentclaw.service agentclaw-backup.timer agentclaw-backup.service; do
    # By its file alone. systemd was asked for it first, and in a shell that
    # cannot reach the user's systemd (su -, sudo -iu: no user bus) that
    # fails as every call does: each unit was passed over, the data went
    # under the running service, and the last line said it was gone (HB-2174).
    if [ -f "$HOME/.config/systemd/user/$unit" ]; then
      UNITS_FOUND=1
      # What it was before the stop: only one systemd said ran is named to
      # start again (restart_commands); one it gave no state for is named
      # apart (unsure_commands), never as one that ran (review of HB-1964).
      was="$(systemctl --user is-active "$unit" 2>/dev/null)"
      if ! systemctl --user stop "$unit" >/dev/null 2>&1; then
        # Stopped after all, or not: only inactive
        # or failed counts, not a systemd that could not be asked.
        # One it never loaded is inactive too.
        state="$(systemctl --user is-active "$unit" 2>/dev/null)"
        if [ -n "$state" ]; then :
        elif [ "$NO_SYSTEMD" = 1 ] || no_systemd; then NO_SYSTEMD=1; was=inactive; state=inactive
        else NO_BUS=1; fi
        case "$state" in inactive|failed) ;; *)
          echo "  could NOT stop $unit (systemd says ${state:-nothing}) — kept"
          STILL_RUNNING="$STILL_RUNNING $unit"; continue ;;
        esac
      fi
      STOPPED_FILES+=("$HOME/.config/systemd/user/$unit")
      case "$was" in
        active|activating|reloading|refreshing|deactivating) RESTART_FILES+=("$HOME/.config/systemd/user/$unit") ;;
        inactive|failed) ;;
        *) UNSURE_FILES+=("$HOME/.config/systemd/user/$unit") ;;
      esac
    fi
  done
  [ "$UNITS_FOUND" = 1 ] || echo "  no systemd units found (nothing was installed, or it runs under a different user)"
fi
# The units stopped before the one that would not stay stopped, stopped
# still: "nothing else was touched" said, and no word of how to start them
# again, the service among them (HB-1964).
if [ -n "$STILL_RUNNING" ]; then
  echo
  echo "Stopping$STILL_RUNNING failed, so this went no further: every unit is still installed, and the CLI, the agents, the database and .env are as they were."
  RESTART="$(restart_commands)"; UNSURE="$(unsure_commands)"
  if [ -n "$RESTART" ]; then
    echo "It had already stopped these, and left them stopped. To start each again:"
    printf '%s\n' "$RESTART" | sed 's/^/  /'
  fi
  if [ -n "$UNSURE" ]; then
    echo "It also stopped these, which it could not tell were running before (systemd or launchd gave no state). Start each only if it was:"
    printf '%s\n' "$UNSURE" | sed 's/^/  /'
  fi
  if [ "$NO_BUS" = 1 ]; then
    echo "systemd gave no answer: this shell cannot reach the user's own systemd (no user bus), as after su or sudo -u, and Hatchabot may be running there. Log in as the user Hatchabot runs as and run this again, or run this first, here:"
    echo '  export XDG_RUNTIME_DIR=/run/user/$(id -u)'
  else
    echo "See why (journalctl --user -u <unit>; on a Mac, the job's log), stop it, and run this again."
  fi
  exit 1
fi
[ "$NO_SYSTEMD" = 0 ] || echo "  systemd does not run on this machine, so it runs none of Hatchabot's units: only their files are removed"
check_database
KRC=0; key_unmoved || KRC=$?
[ "$KRC" = 0 ] || key_moved "$KRC"
exec 7<&-   # nothing reads it after this: held open, a delete on a network volume leaves a hidden file
CLEANUP_STARTED=1
for file in ${STOPPED_FILES[@]+"${STOPPED_FILES[@]}"}; do
  unit="${file##*/}"
  # Nor one on the way from .env to the database key (holds_key): it stays,
  # not disabled (that takes a linked unit's own link), until the database
  # is gone, then is disabled and goes (unlink_held, release_unlinks). It
  # went, and a step after it that failed left the database with a .env
  # that led nowhere (review of S79, point 10).
  if holds_key "$file"; then
    case "$file" in *.plist) ;; *) HELD_UNITS+=("$file") ;; esac
    unlink_held "$file" "the unit file $file" || :; continue
  fi
  case "$file" in *.plist) ;; *) systemctl --user disable "$unit" >/dev/null 2>&1 ;; esac
  # A unit file it could not remove is said, and the run ends 1: it went
  # unsaid (review of S79, point 17).
  if rm -f "$file"; then echo "  removed ${unit%.plist}"
  else echo "  could NOT remove the unit file $file (stopped, but still installed)"; DELETE_FAILED=1; fi
done
if [ "$(uname -s)" != "Darwin" ]; then
  [ "$NO_SYSTEMD" = 1 ] || systemctl --user daemon-reload
  [ -n "$(ls -1 "$HOME/.config/systemd/user" 2>/dev/null | grep -E '^(hatchabot|agentclaw)')" ] \
    && echo "  note: other units remain: $(ls -1 "$HOME/.config/systemd/user" | grep -E '^(hatchabot|agentclaw)' | tr '\n' ' ')"
fi

say "Unlinking the hatchabot CLI…"
# Only THIS install's commands. Any link to a hatchabot CLI used to count as
# ours, and uninstalling a test clone took the production install's hbt with
# it (audit #029).
# Preserve the final newline of a path in the comparison. A missing target
# or a failed path resolution is never evidence that we own a link.
same_cli_target() {
  local first second
  [ -e "$1" ] && [ -e "$2" ] || return 1
  first="$(readlink -f "$1" && printf .)" && second="$(readlink -f "$2" && printf .)" && [ "$first" = "$second" ]
}
owns_cli_command() {
  local dir
  [ -f "$1" ] || return 1
  if [ -L "$1" ] && same_cli_target "$1" "$REPO/bin/hatchabot.mjs"; then return 0; fi
  declare -F recorded_launcher_dir >/dev/null || return 1
  if ! dir="$(recorded_launcher_dir bundle "$1" "$REPO")"; then
    [ "$1" = "$HOME/.local/bin/hatchabot" ] && [ ! -L "$1" ] || return 1
    dir="$(recorded_launcher_dir migration "$1" "$HOME/hatchabot-prod")" || return 1
  fi
  [ "$dir" -ef "$REPO" ]
}
# Classify both short links while their targets still exist. The local
# directory may be off PATH, or a distinct on-PATH link may lead through it.
CLI_PATHS=("$HOME/.local/bin/hbt" "$HOME/.local/bin/hatchabot")
HBT="$(command -v hbt 2>/dev/null || true)"
if [ -L "$HBT" ] && [ "$HBT" != "${CLI_PATHS[0]}" ]; then CLI_PATHS+=("$HBT"); fi
OWNED_CLI=()
# The rename created this exact absolute symlink. Its target can now be a
# bundle wrapper after relinking, so classify it before either name is removed.
OLD_CLI="$HOME/.local/bin/agentclaw"
if [ -e "$OLD_CLI" ] || [ -L "$OLD_CLI" ]; then
  if [ -L "$OLD_CLI" ] && [ "$(readlink "$OLD_CLI" && printf .)" = "${CLI_PATHS[1]}"$'\n.' ] &&
     owns_cli_command "${CLI_PATHS[1]}"; then OWNED_CLI+=("$OLD_CLI")
  else echo "  kept $OLD_CLI: could not confirm it belongs to this install"
  fi
fi
for L in "${CLI_PATHS[@]}"; do
  [ -e "$L" ] || [ -L "$L" ] || continue
  if owns_cli_command "$L"; then OWNED_CLI+=("$L")
  else echo "  kept $L: could not confirm it belongs to this install"
  fi
done
# Each by the key rule too (unlink_held), as the unit files above.
for L in ${OWNED_CLI[@]+"${OWNED_CLI[@]}"}; do
  lrc=0; unlink_held "$L" "${L##*/} ($L)" || lrc=$?
  case "$lrc" in
    0) echo "  removed ${L##*/} ($L)" ;;
    1) echo "  could NOT remove ${L##*/} ($L)"; DELETE_FAILED=1 ;;
  esac
done
# The global `hatchabot` npm link: npm link made it a link to the install
# folder, so it is this one's only when it leads here. Nor while .env leads
# through it to the database key (holds_key): it is unlinked once the
# database is gone (release_npm), as the unit files are (point 10, above).
G="$(npm root -g 2>/dev/null || true)"
NPM_HELD=0
if [ -n "$G" ] && [ -L "$G/hatchabot" ]; then
  if same_cli_target "$G/hatchabot" "$REPO" && holds_key "$G/hatchabot"; then
    echo "  kept the global hatchabot command for now: $G/hatchabot is on the way from $ENV_DIR/.env to $ENV_KEY_FILE, the file with the database key, which goes only once the database is gone"
    NPM_HELD=1; HELD_N=$((HELD_N + 1))
  elif same_cli_target "$G/hatchabot" "$REPO"; then
    npm unlink -g hatchabot >/dev/null 2>&1 && echo "  unlinked" || echo "  could not unlink it: run  npm unlink -g hatchabot"
  else
    echo "  kept the global hatchabot command: it runs another install ($(readlink -f "$G/hatchabot"))"
  fi
else
  echo "  (was not linked)"
fi
# release_npm: once the database is gone, the global link kept for the key
# is unlinked, while it still leads to this install; else said, and it stays.
release_npm() {
  [ "$NPM_HELD" = 1 ] && [ -L "$G/hatchabot" ] || return 0
  if ! same_cli_target "$G/hatchabot" "$REPO"; then echo "  kept $G/hatchabot: it no longer leads to this install, so it was not unlinked"; KEY_LEFT=1
  elif npm unlink -g hatchabot >/dev/null 2>&1; then echo "  unlinked the global hatchabot command, kept until the database was gone"
  else echo "  could not unlink the global hatchabot command: run  npm unlink -g hatchabot"; KEY_LEFT=1; fi
}
# The CLI's token, and the channel file installs before v2.169.0 kept, belong
# to the USER, not this install (a production checkout beside a test one
# shares them): only --purge takes them. This install's own channel
# (data/channel, HB-0235) goes with a purge too. Each by unlink only, and
# by the key rule (cli_unlink): with .env a link to ~/.config/hatchabot/env,
# one file for the CLI's settings and the service's, that file is the
# database key. It went here, before the database: a step after this that
# failed (Docker stopping part way) kept the database and left .env leading
# nowhere (HB-1983).
if [ "$PURGE" = 1 ]; then
  # shellcheck disable=SC2088  # the name it is said by, not a path
  cli_unlink "$HOME/.config/hatchabot/env" "~/.config/hatchabot/env"
  cli_unlink "$HOME/.config/hatchabot/channel" "the channel pin"
  cli_unlink "$REPO/data/channel" "this install's channel"
fi

if have docker; then
  # STOPPED, not removed. The control plane only mends states — it never
  # re-creates a runtime on its own — so removing containers would leave every
  # agent needing a Rebuild after a reinstall, which is not "nothing you would
  # miss is deleted". --purge removes them below.
  say "Stopping agents…"
  # The doormen, the browsers and the memory search service hold nothing of
  # the agents' (a rebuild or the next start makes them afresh), so they go
  # even without --purge: a reinstall must not meet them on its ports. First:
  # a browser lives in its agent's network.
  SIDS="$(service_containers | sort -u)"
  if [ -n "$SIDS" ]; then
    # shellcheck disable=SC2086
    docker rm -f $SIDS && echo "  removed $(echo "$SIDS" | wc -l | tr -d ' ') service containers (doormen, browsers, memory search)"
  fi
  if ! CIDS="$(containers)"; then
    DOCKER_LOST=1
    echo "  could NOT ask Docker for this install's agents, so none was stopped (docker ps -a lists them)"
  elif [ -n "$CIDS" ]; then
    # A stop Docker refused is not a stop: it was ignored, and the last line
    # said Hatchabot was no longer running, exit 0, with the agent up (HB-0343).
    # shellcheck disable=SC2086
    if ERR="$(docker stop $CIDS 2>&1 >/dev/null)"; then
      echo "  stopped $(echo "$CIDS" | wc -l | tr -d ' ') containers (kept, with their volumes)"
    else
      AGENTS_UP="$(running_agents)"
      if [ -n "$AGENTS_UP" ]; then
        echo "  could NOT stop $(echo "$AGENTS_UP" | wc -l | tr -d ' ') of $(echo "$CIDS" | wc -l | tr -d ' ') containers: ${ERR:-docker refused}"
        AGENTS_UP_HOW="Docker would not stop them"
      else
        echo "  stopped $(echo "$CIDS" | wc -l | tr -d ' ') containers (kept, with their volumes)"
      fi
    fi
  else
    echo "  none running"
  fi
fi

if [ "$PURGE" = 1 ]; then
  if have docker; then
    say "Removing agent containers…"
    if ! CIDS="$(containers)"; then DOCKER_LOST=1; echo "  could NOT ask Docker for them"
    elif [ -z "$CIDS" ]; then AGENTS_UP=""
    else
      # shellcheck disable=SC2086
      if docker rm -f $CIDS; then
        echo "  removed $(echo "$CIDS" | wc -l | tr -d ' ') containers"; AGENTS_UP=""
      else
        AGENTS_UP="$(running_agents)"; AGENTS_UP_HOW="Docker would not remove them"
        [ -z "$AGENTS_UP" ] || echo "  could NOT remove $(echo "$AGENTS_UP" | wc -l | tr -d ' ') running containers"
      fi
    fi
    say "Deleting agent volumes…"
    # A list Docker did not finish is no list to delete from (review of S79,
    # point 14): it went on to remove what it had listed before it failed.
    VOLS="$(volumes)" || { DOCKER_LOST=1; VOLS=""; echo "  could NOT ask Docker for them all, so none was removed"; }
    if [ -n "$VOLS" ]; then
      VOLS_GONE=0
      for v in $VOLS; do
        # Docker refuses a volume any container references, even one that
        # never started: a volume one-shot whose client was killed stayed
        # 'created' (review, 2026-09-29). This install's agents are gone by
        # now, so what still holds one of their volumes is such a one-shot —
        # ours by label, or one that never ran or has finished.
        LEFT="$( { docker ps -aq --filter "volume=$v" --filter "label=hatchabot.oneshot=$PREFIX"
                   docker ps -aq --filter "volume=$v" --filter status=created --filter status=exited; } 2>/dev/null | sort -u)"
        # shellcheck disable=SC2086
        [ -n "$LEFT" ] && docker rm -f $LEFT
        # Said, not hidden: the database that maps agents to volumes goes
        # next, and a silent failure left their data behind unannounced.
        if ERR="$(docker volume rm "$v" 2>&1 >/dev/null)"; then
          echo "  removed volume $v"
          VOLS_GONE=$((VOLS_GONE + 1))
        else
          VOLS_LEFT="${VOLS_LEFT:-}${VOLS_LEFT:+ }$v"
          echo "  could NOT remove volume $v: ${ERR:-docker refused}"
          # Refused, or Docker gone? Gone, it is lost, as at the list, and
          # nothing more is asked of it: it read as refused, and the purge
          # went on to the images and networks (review of S79, point 14).
          if ! docker info >/dev/null 2>&1; then DOCKER_LOST=1; break; fi
        fi
      done
      echo "  removed $VOLS_GONE volumes"
    else
      echo "  none"
    fi
    say "Deleting runtime images…"
    # Nothing more once Docker stopped answering (DOCKER_LOST): which other
    # install's containers use the images and the networks it cannot tell
    # (other_installs could not be sure of its answer), and the agents'
    # network went before the purge stopped (HB-2009).
    if [ "$DOCKER_LOST" = 1 ]; then
      echo "  kept the runtime images and the networks: Docker stopped answering part-way (above)"
    else
    if ! IMGS="$(images)"; then
      IMGS=""; DOCKER_KEPT=1
      echo "  kept the runtime images: Docker did not say which containers are on it, or what each uses"
    elif [ -n "$IMGS" ]; then
      # shellcheck disable=SC2086
      docker rmi -f $IMGS && echo "  removed $(echo "$IMGS" | wc -l | tr -d ' ') images"
    else
      echo "  none"
    fi
    # The agents' network by the name this install used (its .env may name
    # another), and never while another install's agents may be on it.
    NET="${HATCHABOT_AGENT_NETWORK:-hatchabot-agents}"
    case "$NET" in bridge|host|none|"") ;; *)
      if ! OTHERS="$(other_installs)"; then DOCKER_KEPT=1; echo "  kept the $NET network: Docker did not say which containers are on it"
      elif [ -n "$OTHERS" ]; then echo "  kept the $NET network — another Hatchabot install on this machine uses it"
      else docker network rm "$NET" >/dev/null 2>&1 && echo "  removed the $NET network"; fi ;;
    esac
    NIDS="$(service_networks | sort -u)"
    # shellcheck disable=SC2086
    [ -n "$NIDS" ] && docker network rm $NIDS && echo "  removed $(echo "$NIDS" | wc -l | tr -d ' ') service networks"
    fi
  fi
  # Docker stopped answering part-way: what it did not list may still be
  # there, and the database and .env are the map to it (audit #024).
  if [ "$DOCKER_LOST" = 1 ]; then
    echo
    echo "Docker stopped answering part-way, so some of this install's containers or volumes may still be there."
    echo "Kept the database ($DB_PATH) and $ENV_DIR/.env: they are the map to them. Start Docker and run this again."
    # Their volumes went (each one listed was removed): the next run finds
    # none of them, and refuses but for --purge-anyway (HB-1728 review 2).
    if [ -n "${VOLS:-}" ] && [ -z "${VOLS_LEFT:-}" ]; then
      echo "This run removed every volume of theirs it listed, so the next run may find none of them on this Docker and refuse: run it as ./scripts/uninstall.sh --purge-anyway once Docker answers."
    fi
    exit 1
  fi
  # Nor while an agent still runs: they are its map and its key (HB-0343).
  if [ -n "$AGENTS_UP" ]; then
    echo
    echo "These agents of this install are still running ($AGENTS_UP_HOW):"
    for n in $AGENTS_UP; do echo "  · $n"; done
    echo "Kept the database ($DB_PATH) and $ENV_DIR/.env: they are the map to them. See why (docker inspect <name>), then run this again."
    exit 1
  fi
  check_database
  say "Deleting local state…"
  # Stay in the identified directory through unlink and sibling cleanup. A
  # new mount at its absolute path cannot redirect a relative removal.
  cd -P -- "$DATA_DIR" || db_changed
  DATA_LINK=0; [ ! -L "$DATA_DIR" ] || DATA_LINK=1
  if [ "$DATA_LINK" = 1 ]; then check_database; fi
  purge_incomplete() {
    echo "Could not confirm removal of $DB_PATH. Kept $ENV_DIR/.env for its database key and left its recovery files in place. Check the database and volume, then retry --purge-anyway."
    exit 1
  }
  remove_main_db() {
    if [ "$DB_FOUND" = 1 ]; then
      [ "$(db_identity)" = "$DB_ID" ] || db_changed
      rm -f "./$DB_NAME" || purge_incomplete
      if [ -z "$DB_LED_TO" ]; then
        node -e 'process.exit(require("fs").fstatSync(8).nlink === 0 ? 0 : 1)' || purge_incomplete
      fi
    fi
    db_entry_absent "./$DB_NAME" || purge_incomplete
    [ . -ef "$DATA_DIR" ] || db_changed
    if [ "$DB_FOUND" = 1 ] && [ -z "$DB_LED_TO" ]; then DB_REMOVED=1; fi
  }
  # What marks this install's files in the backup folder (OWNER, ALT_OWNER,
  # is_mine, drill_is_mine): read before anything was stopped (above).
  # Recursive removal of a linked data directory has its own policy below.
  if [ "$DATA_LINK" = 0 ]; then remove_main_db; fi
  # A move killed part-way leaves its copy of the volume, tokens and all, in the
  # data folder (MOVE_COPY_ID, above). No later boot sweeps it now, and it is
  # no backup, so it goes with or without --backups, even when the data folder
  # itself stays below.
  # One it could not remove whole is said as this install's, and the run
  # ends 1: data_folder_plan, after, named it "cannot be attributed" (HB-2009).
  # What is left of it keeps the data folder (data_folder_plan, below).
  # Nor while the backup folder is in it, or where that is cannot be told
  # (holds_backups): it went before data_folder_plan looked, and the backups
  # in it with it, --backups or not (review of S79, point 7).
  if [ -n "$MOVE_COPY_ID" ] && [ -d "./move-copies-$MOVE_COPY_ID" ]; then
    mrc=0; holds_backups "./move-copies-$MOVE_COPY_ID" || mrc=$?
    case "$mrc" in
      0) mrc=3; MOVE_WHY="the backup folder $BACKUP_DIR is in it" ;;
      2) mrc=3; MOVE_WHY="where the backup folder $BACKUP_DIR is cannot be told, and it may be in it" ;;
      *) mrc=0; rm_tree "./move-copies-$MOVE_COPY_ID" "$DATA_DIR/move-copies-$MOVE_COPY_ID" || mrc=$? ;;
    esac
    case "$mrc" in
      0) echo "  removed the copy a move that was cut off left in $DATA_DIR" ;;
      1) echo "  could NOT remove all of $DATA_DIR/move-copies-$MOVE_COPY_ID, the copy a move of this install's that was cut off left. It holds agents' tokens, unencrypted: delete the folder"
         DELETE_FAILED=1 ;;
      3) echo "  could NOT remove $DATA_DIR/move-copies-$MOVE_COPY_ID, the copy a move of this install's that was cut off left: $MOVE_WHY, and the move copies are never removed with backups in them (--backups takes only this install's sets, by their own rules). It holds agents' tokens, unencrypted: delete it by hand once no backups you keep are in it"
         DELETE_FAILED=1 ;;
    esac
  fi
  # Only Hatchabot's own sets: the folder may be a NAS
  # mount other machines back up into (backup-volumes.sh prunes only its dated
  # sets for that reason), and --backups used to rm -rf all of it (review,
  # 2026-10-09). The folder goes only when that leaves it empty.
  if [ "$BACKUPS" = 1 ] && [ -d "$BACKUP_DIR" ]; then
    # A restore's safety copy may be the only good state of an agent, so it goes
    # only when the backups were asked to. It holds tokens, unencrypted.
    for o in "$OWNER" "$ALT_OWNER"; do
      [ -n "$o" ] && [ -d "$BACKUP_DIR/restore-safety-$o" ] || continue
      src=0; rm_tree "$BACKUP_DIR/restore-safety-$o" || src=$?
      case "$src" in
        0) echo "  removed the safety copies restores left in $BACKUP_DIR" ;;
        1) echo "  could NOT remove all of $BACKUP_DIR/restore-safety-$o, this install's restore safety copies. They hold agents' tokens, unencrypted: delete the folder"
           DELETE_FAILED=1 ;;
      esac
    done
    # The restore drill records this install's (drill_is_mine, above). What stays is said.
    DRILLS="$BACKUP_DIR/drills"
    if [ -L "$DRILLS" ]; then echo "  kept $DRILLS: it is a link to another folder, and its records may not be this install's"
    elif [ -d "$DRILLS" ]; then
      DRILLS_GONE=0
      for f in "$DRILLS"/20??-??-??T??-??-??Z.json; do
        [ -f "$f" ] && [ ! -L "$f" ] && drill_is_mine "$f" || continue
        if rm -f "$f" 2>/dev/null; then DRILLS_GONE=$((DRILLS_GONE + 1))
        else echo "  could NOT remove $f, a restore drill record of this install's"; DELETE_FAILED=1; fi
      done
      # Its lock goes with them, unless a drill is running: another install's, if any.
      case "$(ls -A "$DRILLS" 2>/dev/null | tr '\n' ' ')" in
        ".lock "|".lock .lock.takeover ")
          if drill_lock_free "$DRILLS"; then rm_tree "$DRILLS/.lock"; [ ! -e "$DRILLS/.lock.takeover" ] || rm_tree "$DRILLS/.lock.takeover"; fi ;;
      esac
      if holds_key "$DRILLS"; then echo "  kept $DRILLS: $ENV_DIR/.env's way to the database key goes into it"
      elif rmdir "$DRILLS" 2>/dev/null; then
        [ "$DRILLS_GONE" = 0 ] || echo "  removed the restore drill records in $BACKUP_DIR"
      else
        [ "$DRILLS_GONE" = 0 ] || echo "  removed $DRILLS_GONE restore drill records from $DRILLS"
        echo "  kept what is left in $DRILLS: this install cannot tell it is its own, or a drill is running there. Records name agents' volumes: delete it if it is yours"
      fi
    fi
    # Nor another install's sets, when two share the folder: a set names the
    # install that made it (.backup-owner), or an older one the key it saved,
    # fingerprinted by key_owner (set_owner, scripts/backup-owner.sh; HB-0280).
    # A set that says whose it is goes only when that is this install, by
    # either reading of its key. With no key here nothing can match, so every
    # set that says whose it is stays: another install's mark was ignored
    # then, and its sets deleted (HB-1066). A set that says nothing goes, as
    # before.
    SETS=0; THEIRS=0; UNTOLD=0
    for d in "$BACKUP_DIR"/20??-??-??; do
      is_set "$d" || continue
      so="$(set_owner "$d")"
      if [ -n "$so" ] && ! is_mine "$so"; then
        if [ -n "$OWNER$ALT_OWNER" ]; then THEIRS=$((THEIRS + 1)); else UNTOLD=$((UNTOLD + 1)); fi
        continue
      fi
      src=0; rm_tree "$d" || src=$?
      case "$src" in
        0) SETS=$((SETS + 1)) ;;
        1) echo "  could NOT remove all of $d, a backup set of this install's"; DELETE_FAILED=1 ;;
      esac
    done
    echo "  removed $SETS backup sets from $BACKUP_DIR"
    [ "$THEIRS" = 0 ] || echo "  kept $THEIRS sets another Hatchabot install made there"
    [ "$UNTOLD" = 0 ] || echo "  kept $UNTOLD sets that say which install made them: with no HATCHABOT_SECRET_KEY in $ENV_DIR/.env, this one cannot tell whether that is itself. Delete those that are yours by hand"
    if holds_key "$BACKUP_DIR"; then echo "  kept $BACKUP_DIR: $ENV_DIR/.env's way to the database key goes into it"
    elif rmdir "$BACKUP_DIR" 2>/dev/null; then echo "  removed $BACKUP_DIR (empty now)"
    else echo "  kept $BACKUP_DIR itself: it still holds $(ls -A "$BACKUP_DIR" 2>/dev/null | sed -n '1,6p' | tr '\n' ' ')"; fi
  fi
  # What stays: without --backups, this install's, said as its own (they
  # were said to be "another install's", HB-2009), and with --backups its
  # own were said above; else one made before folders were per install,
  # under an old key, or another install's. Nothing says whose.
  for d in "$BACKUP_DIR"/restore-safety "$BACKUP_DIR"/restore-safety-*; do
    [ -d "$d" ] || continue
    if [ "${d##*/}" != restore-safety ] && is_mine "${d##*/restore-safety-}"; then
      [ "$BACKUPS" = 1 ] || echo "  kept $d: this install's restore safety copies, kept as its backups are (pass --backups to delete them too). They hold agents' tokens, unencrypted"
      continue
    fi
    echo "  kept $d: a restore's safety copies, which may be another install's. They hold agents' tokens, unencrypted: delete the folder if it is yours"
  done
  # What of the data folder may go, now that this run's own move copies and
  # (with --backups) its backups are gone (data_folder_plan, above).
  data_folder_plan
  for d in ${OTHER_COPIES[@]+"${OTHER_COPIES[@]}"}; do
    echo "  kept $DATA_DIR/${d#./}: its move copies cannot be attributed to this database. They hold agents' tokens, unencrypted: delete the folder if it is yours"
  done
  # What other_databases found ($1), each named once (a -wal beside its
  # database is not a second one), six at most. A function, not a $( ): bash
  # before 4.0 ends a $( ) at the ) of a case pattern (scriptsBash32.test.ts).
  say_other_databases() {
    local l shown=0 more=0
    while IFS= read -r l; do
      case "$l" in =*-wal|=*-shm|=*-journal) grep -qxF -- "${l%-*}" <<<"$1" && continue ;; esac
      if [ "$shown" -ge 6 ]; then more=$((more + 1)); continue; fi
      shown=$((shown + 1))
      case "$l" in
        "?"*) if [ -d "${l#?}" ]; then echo "  kept ${l#?}: it cannot be read, so it may hold another database"
              else echo "  kept ${l#?}: it cannot be read, so it may be another database"; fi ;;
        *) echo "  kept ${l#?}: another database, not this install's (another install's, or a copy of one)" ;;
      esac
    done <<<"$1"
    [ "$more" = 0 ] || echo "  …and $more more in $DATA_DIR"
  }
  # This install's own: its database, what SQLite keeps beside it, the
  # server's lock (an empty file: src/store/instanceLock.ts), a rollback's
  # note (src/store/rollbackMark.ts) with the one it stood in for (.prev,
  # mark_rolled_back in upgrade.sh) and one cut off as it was written (.tmp),
  # and the mark its start leaves on the folder (src/store/folderMark.ts),
  # with the mark's temporary files that a start ended between their write
  # and their rename left (<database>.uses-this-folder.<pid>.tmp), which are
  # no database: left alone by a server that ran or a rollback, they go unsaid.
  # And the copies of it a start saved before a release changed its form
  # (<database>.from-<release>.<time>, src/store/schemaCopy.ts, and one cut
  # off as it was written, .part; HB-1634): this install's database too,
  # never another's to keep, said with it. And the markers a start keeps
  # beside the database while it copies it and changes its form
  # (<database>.schema-work.<pid>, with its .tmp), left by one cut off. And
  # the docker context its start pinned (<database>.docker-context, with the
  # .<pid>.tmp of one cut off as it wrote it; HB-1728).
  rm_db() {
    if [ "$DATA_LINK" = 1 ]; then remove_main_db; fi
    local f mid had="$DB_FOUND" left="" urc
    for f in "./$DB_NAME-wal" "./$DB_NAME-shm" "./$DB_NAME-journal" "./$DB_NAME".from-*; do
      { [ -e "$f" ] || [ -L "$f" ]; } || continue
      had=1; urc=0; unlink_held "$f" "$DATA_DIR/${f#./}" || urc=$?
      [ "$urc" != 1 ] || left="$left $DATA_DIR/${f#./}"
    done
    for f in "./$DB_NAME.lock" "./$DB_NAME.rolled-back" "./$DB_NAME.rolled-back.prev" "./$DB_NAME.rolled-back.tmp" "./$DB_NAME.uses-this-folder" "./$DB_NAME".uses-this-folder.*.tmp "./$DB_NAME".schema-work.* "./$DB_NAME.docker-context" "./$DB_NAME".docker-context.*.tmp; do
      { [ -e "$f" ] || [ -L "$f" ]; } || continue
      case "$f" in
        "./$DB_NAME".uses-this-folder.*.tmp)
          mid="${f#"./$DB_NAME".uses-this-folder.}"; mid="${mid%.tmp}"
          case "$mid" in ''|*[!0-9]*) continue ;; esac ;;
        "./$DB_NAME".schema-work.*)
          mid="${f#"./$DB_NAME".schema-work.}"; mid="${mid%.tmp}"
          case "$mid" in ''|*[!0-9]*) continue ;; esac ;;
        "./$DB_NAME".docker-context.*.tmp)
          mid="${f#"./$DB_NAME".docker-context.}"; mid="${mid%.tmp}"
          case "$mid" in ''|*[!0-9]*) continue ;; esac ;;
      esac
      urc=0; unlink_held "$f" "$DATA_DIR/${f#./}" || urc=$?
      [ "$urc" != 1 ] || left="$left $DATA_DIR/${f#./}"
    done
    if [ -n "$left" ]; then echo "  could NOT remove$left"; DELETE_FAILED=1
    elif [ "$had" = 1 ] && [ -n "$DB_LED_TO" ]; then echo "  removed the link to the database in $DATA_DIR ($1)"
    elif [ "$had" = 1 ]; then echo "  removed the database in $DATA_DIR ($1)"
    else echo "  no database of this install's was left in $DATA_DIR ($1)"; fi
  }
  # What the app keeps beside its database says nothing of which install's it
  # is: where Hatchabot's own folder stays, it stays too, and is named, with
  # the keys in it. In a folder that is not Hatchabot's it is never removed (a
  # models/ there may be the household's), but named all the same: it went
  # unsaid, the memory search service's key with it (HB-1152). $1: why it
  # stays, when not that it names no install; $2: what to do about it.
  say_beside() {
    local n left="" keys="" verb=holds
    local why="nothing in them says which install's they are" todo="Delete them if no other install keeps its database there"
    [ -z "${1:-}" ] || why="$1"; [ -z "${2:-}" ] || todo="$2"
    for n in $BESIDE_DB; do
      { [ -e "$DATA_DIR/$n" ] || [ -L "$DATA_DIR/$n" ]; } || continue
      if [ -d "$DATA_DIR/$n" ] && [ ! -L "$DATA_DIR/$n" ]; then n="$n/"; fi
      left="$left $n"
      case "$n" in embed/|embed-hosts/) [ -z "$keys" ] || { keys="$keys and "; verb=hold; }; keys="$keys$n" ;; esac
    done
    [ -n "$left" ] || return 0
    [ -z "$keys" ] || keys=" $keys $verb the memory search service's keys."
    echo "  kept$left in $DATA_DIR: the app keeps them beside its database, and $why.$keys $todo"
  }
  # The whole directory only when it is Hatchabot's own (the install's data/
  # or a folder named hatchabot-data, as docs/releasing.md sets one up), and
  # no other database is in it; a database placed elsewhere (a home
  # directory, a NAS folder) loses only its own files (26th audit). By the
  # folder's own name, not anywhere in its path: a database in
  # .../hatchabot-data-old/shared/ took the whole shared folder with it
  # (audit #025).
  case "$DATA_DIR" in
    "$ENV_DIR/data"|*/hatchabot-data|*/agentclaw-data)
      [ -z "$OTHER_DBS" ] || say_other_databases "$OTHER_DBS"
      if [ "$DB_ONLY" = 1 ]; then
        rm_db "$KEEP_DATA_WHY"; say_beside
      elif [ "$DATA_LINK" = 1 ] && [ -z "$KEEP_TOP" ]; then
        # Recursive rm only takes a linked folder's link. Keep the database through it.
        db_entry_absent "./$DB_NAME" || purge_incomplete
        [ . -ef "$DATA_DIR" ] || db_changed
        # Nor the link while .env leads through it to the key (rm_tree).
        LINKED_HERE="$(pwd -P)"; LINK_KEPT=0
        case "$ENV_KEY_FILE" in "${LINKED_HERE%/}"/*) LINK_KEPT=1 ;; esac
        if holds_key "$DATA_DIR"; then LINK_KEPT=1; fi   # a link on .env's way (HB-2010)
        if [ "$LINK_KEPT" = 1 ]; then echo "  kept the link $DATA_DIR: $ENV_DIR/.env leads through it to $ENV_KEY_FILE, with the database key"
        elif rm -f "$DATA_DIR"; then echo "  removed $DATA_DIR"
        else echo "  could NOT remove the link $DATA_DIR"; DELETE_FAILED=1; fi
      else
        if [ "$DATA_LINK" = 1 ]; then remove_main_db; fi
        for e in ./* ./.[!.]* ./..?*; do
          { [ -e "$e" ] || [ -L "$e" ]; } || continue
          [ "$e" != "./$DB_NAME" ] || db_changed
          [ "$e" != "./$KEEP_TOP" ] || continue
          trc=0; rm_tree "$e" "$DATA_DIR/${e#./}" || trc=$?
          case "$trc" in
            2) DATA_HELD=1 ;;
            1) echo "  could NOT remove all of $DATA_DIR/${e#./}"; DELETE_FAILED=1; SWEEP_LEFT=1 ;;
          esac
        done
        [ . -ef "$DATA_DIR" ] || db_changed
        if [ -n "$KEEP_TOP" ]; then echo "  removed $DATA_DIR, except $KEEP_TOP/ — it holds the backups ($BACKUP_DIR)"
        elif [ "$DATA_HELD" = 1 ] || [ "$SWEEP_LEFT" = 1 ]; then echo "  removed the rest of $DATA_DIR"
        elif holds_key "$DATA_DIR"; then
          # Empty, but .env's way to the key goes into it (data/../settings.env):
          # kept with the key, and removed after it (review of S79, point 9).
          DATA_HELD=1; echo "  removed the rest of $DATA_DIR, and kept the folder for now: $ENV_DIR/.env's way to the database key goes into it"
        else rmdir "$DATA_DIR" && echo "  removed $DATA_DIR"; fi
      fi ;;
    *) rm_db "the folder is not Hatchabot's own, so it stays"
       say_beside "the folder is not Hatchabot's own, so they may be yours too" "Delete those that are Hatchabot's if no other install keeps its database there" ;;
  esac
  cd "$REPO" || exit 1
  DB_KEPT=""
  if [ -n "$DB_LED_TO" ]; then
    DB_KEPT="$DB_LED_TO"
    echo "  kept $DB_LED_TO, the database $DB_PATH was a link to, and whichever of its -wal, -shm and .lock are beside it: only the link was removed. Delete them if no install uses that database any more"
    echo "  Purge incomplete. Kept $ENV_DIR/.env for the database key."
  elif [ "$DB_FOUND" = 0 ]; then
    [ ! -f "$ENV_DIR/.env" ] || echo "  Kept $ENV_DIR/.env for the database key because no database was found at $DB_PATH."
  elif [ "$DB_REMOVED" != 1 ]; then purge_incomplete
  elif [ -f "$ENV_DIR/.env" ]; then
    if rm -f "$ENV_DIR/.env"; then echo "  removed $ENV_DIR/.env"
    else echo "  could NOT remove $ENV_DIR/.env"; DELETE_FAILED=1; fi
  fi
  # What was kept for the key alone (rm_tree, cli_unlink) goes now that the
  # database has, as the step it was in would have taken it (the CLI's files
  # by unlink only); else it stays, with .env, and that is said, exit 1: a
  # run that found no database (one cut off after the database went, or a
  # disk not mounted) cannot tell whether one still needs the key, and went
  # on to say nothing and exit 0 (review of HB-1983, point 10).
  if [ "$DB_REMOVED" = 1 ]; then
    release_unlinks
    release_held
    release_npm
    if [ "$DATA_HELD" = 1 ] && rmdir "$DATA_DIR" 2>/dev/null; then echo "  removed $DATA_DIR"; fi
  elif [ "$HELD_N" -gt 0 ]; then
    KEY_LEFT=1
    if [ "$DB_FOUND" = 0 ]; then WHY="no database was found at $DB_PATH, so whether one still needs it cannot be told"
    else WHY="the database it opens is kept"; fi
    printf '  Kept the database key, %s (the file %s is), and what was kept for it above: %s. Delete them by hand only once no database needs that key.\n' "$ENV_KEY_FILE" "$ENV_DIR/.env" "$WHY"
  fi
  if [ "$BACKUPS" != 1 ] && [ -d "$BACKUP_DIR" ]; then
    echo "  kept $BACKUP_DIR (pass --backups to delete its backup sets too)"
  fi
fi

say "Done."
if [ -n "$AGENTS_UP" ]; then
  echo "Hatchabot's service is removed, but these agents of this install are still running ($AGENTS_UP_HOW):"
  for n in $AGENTS_UP; do echo "  · $n"; done
  echo "See why (docker inspect <name>, and the Docker daemon's log), then: docker stop <name>"
elif [ "$NO_SYSTEMD" = 1 ]; then
  echo "Hatchabot is no longer installed on this machine. With no systemd here, this stopped no server: one started by hand runs until you stop it."
elif [ "$UNITS_FOUND" = 0 ]; then
  echo "This found no service of Hatchabot's to stop, so it stopped none: one that another user of this machine runs, or that was started by hand, is still running. If there is none, Hatchabot is no longer installed on this machine."
else
  echo "Hatchabot is no longer running or installed on this machine."
fi
[ "$DOCKER_LOST" = 0 ] || echo "But Docker did not answer, so this install's agents were not stopped: see docker ps."
[ "$DELETE_FAILED" = 0 ] || echo "But some of its files could not be removed (\"could NOT remove\", above): delete them by hand."
[ "$DOCKER_KEPT" = 0 ] || echo "But Docker did not say which containers are on it, so what another install may use was kept (above): see docker ps -a, then docker rmi or docker network rm."
# A database reached through a link is kept (HB-1443): only the link went,
# and no line below may say the database is gone (review).
if [ "$PURGE" = 1 ] && [ -n "${VOLS_LEFT:-}" ]; then
  if [ -n "${DB_KEPT:-}" ]; then
    echo "Its agents and the link to its database are gone (the database it led to is kept, at $DB_KEPT), but these agent volumes are NOT — their data is still on this machine:"
  else
    echo "Its agents and database are gone, but these agent volumes are NOT — their data is still on this machine:"
  fi
  for v in $VOLS_LEFT; do echo "  · $v"; done
  echo "See what holds one:  docker ps -a --filter volume=<name>   then:  docker volume rm <name>"
elif [ "$PURGE" = 1 ] && [ -n "$RUNNERS" ]; then
  if [ -n "${DB_KEPT:-}" ]; then
    echo "Its agents on this machine, their volumes and the link to its database are gone (the database it led to is kept, at $DB_KEPT). These still run on their runners (--forget-runners), no longer managed from anywhere:"
  else
    echo "Its agents on this machine, their volumes and the database are gone. These still run on their runners (--forget-runners), no longer managed from anywhere:"
  fi
  printf '%s\n' "$RUNNERS" | sed 's/^/  · /'
  echo "On each runner: docker ps -a, then docker rm -f <container> and docker volume rm <container>-vol."
elif [ "$PURGE" = 1 ] && [ "$DB_FOUND" = 0 ]; then
  echo "There was no database at $DB_PATH, so none of this install's agents were found, and none were removed. Any still here: docker ps -a, and docker volume ls."
  if [ "$BACKUPS" != 1 ] && [ -d "$BACKUP_DIR" ]; then echo "Backups remain in $BACKUP_DIR (--backups removes them)."; fi
elif [ "$PURGE" = 1 ] && [ -n "${DB_KEPT:-}" ]; then
  echo "Its agents and volumes are gone, and the link to its database; the database it led to is kept, at $DB_KEPT."
  if [ "$BACKUPS" != 1 ] && [ -d "$BACKUP_DIR" ]; then echo "Backups remain in $BACKUP_DIR (--backups removes them)."; fi
elif [ "$PURGE" = 1 ]; then
  echo "Its agents, volumes and database are gone."
  if [ "$BACKUPS" != 1 ] && [ -d "$BACKUP_DIR" ]; then echo "Backups remain in $BACKUP_DIR (--backups removes them)."; fi
else
  # "I uninstalled it and the agents came back" is the predictable surprise:
  # the default keeps everything on purpose. Say exactly what survived, with
  # counts, and the one command that does not.
  echo
  echo "KEPT ON PURPOSE — a reinstall picks all of this up again:"
  if have docker; then
    echo "  · $(containers | wc -l | tr -d " ") agent containers (stopped)"
    echo "  · $(volumes | wc -l | tr -d " ") agent volumes — their memory, files and members"
    echo "  · $(images | wc -l | tr -d " ") runtime images"
  fi
  [ -f "$DB_PATH" ] && echo "  · the database at $DB_PATH — every agent, member and setting"
  [ -d "$BACKUP_DIR" ] && echo "  · $(backup_sets) backup sets in $BACKUP_DIR"
  echo
  [ -z "$RUNNERS" ] || { echo "NOT STOPPED — these run on other machines (runners), which this script does not reach:"; printf '%s\n' "$RUNNERS" | sed 's/^/  · /'; echo; }
  echo "For a clean slate instead:  ./scripts/uninstall.sh --purge --backups"
fi
# No command to delete the clone while it keeps what this run kept: .env,
# the key to a database that stays (or one this run could not find), or the
# database itself. Pasted, it took the only key (review of HB-1986, point 9).
CLONE_KEEPS=""
if [ -e "$ENV_DIR/.env" ] || [ -L "$ENV_DIR/.env" ]; then CLONE_KEEPS="$ENV_DIR/.env"; fi
if [ -f "$DB_PATH" ] && real_dir "${DB_PATH%/*}/" && DB_IN="$REAL_DIR" && real_dir "$REPO/"; then
  case "$DB_IN/" in "${REAL_DIR%/}/"*) CLONE_KEEPS="${CLONE_KEEPS:+$CLONE_KEEPS and }$DB_PATH" ;; esac
fi
# Nor while it holds the backup folder: a purge without --backups keeps it,
# and with them one that still holds what it keeps stays too; inside the
# clone (data/backups, a relative HATCHABOT_BACKUP_DIR), rm -rf of the clone
# took the sets with it (HB-2021). Nor while a set in a backup folder outside
# leads into the clone, the data folder in it still holds anything (another
# database, what the app keeps beside one), or the database a link led to is
# in it; and none when where any of these is cannot be told (review of S79,
# point 12). in_clone PATH: 0 in the clone, 1 not, 2 cannot be told; a link
# by where it leads.
in_clone() {
  local at
  if [ -d "$1" ]; then real_dir "$1/" || return 2; else real_dir "${1%/*}/" || return 2; fi
  at="${REAL_DIR%/}/"
  real_dir "$REPO/" || return 2
  case "$at" in "${REAL_DIR%/}/"*) return 0 ;; esac
  return 1
}
CLONE_UNSURE=""
clone_keeps() { CLONE_KEEPS="${CLONE_KEEPS:+$CLONE_KEEPS and }$1"; }
clone_unsure() { CLONE_UNSURE="${CLONE_UNSURE:+$CLONE_UNSURE, }$1"; }
if [ -e "$BACKUP_DIR" ] || [ -L "$BACKUP_DIR" ]; then
  in_clone "$BACKUP_DIR"
  case $? in
    0) clone_keeps "$BACKUP_DIR (backups)" ;;
    2) clone_unsure "where the backup folder $BACKUP_DIR is" ;;
    *) if dir_state "$BACKUP_DIR"; [ $? = 2 ]; then clone_unsure "what is in the backup folder $BACKUP_DIR"
       else
         for f in "$BACKUP_DIR"/* "$BACKUP_DIR"/.[!.]* "$BACKUP_DIR"/..?*; do
           [ -L "$f" ] || continue
           in_clone "$f"
           case $? in 0) clone_keeps "$f (backups, through a link in $BACKUP_DIR)" ;; 2) clone_unsure "where $f leads" ;; esac
         done
       fi ;;
  esac
fi
# The data folder: anything in it but the database (named above) and the
# backup folder it holds (KEEP_TOP, named as the backups).
if { [ -e "$DATA_DIR" ] || [ -L "$DATA_DIR" ]; } && [ ! -f "$DB_PATH" ]; then
  in_clone "$DATA_DIR"
  case $? in
    0) if dir_state "$DATA_DIR"; [ $? = 2 ]; then clone_unsure "what is in $DATA_DIR"
       else
         for f in "$DATA_DIR"/* "$DATA_DIR"/.[!.]* "$DATA_DIR"/..?*; do
           { [ -e "$f" ] || [ -L "$f" ]; } || continue
           [ -z "$KEEP_TOP" ] || [ "${f##*/}" != "$KEEP_TOP" ] || continue
           clone_keeps "$DATA_DIR (what this run kept in it)"; break
         done
       fi ;;
    2) clone_unsure "where $DATA_DIR is" ;;
  esac
fi
if [ -n "${DB_KEPT:-}" ]; then
  in_clone "$DB_KEPT"
  case $? in 0) clone_keeps "$DB_KEPT (the database)" ;; 2) clone_unsure "where the database $DB_KEPT is" ;; esac
fi
if [ -z "$CLONE_KEEPS" ] && [ -z "$CLONE_UNSURE" ]; then
  printf 'The clone itself is untouched. To remove it:  rm -rf %s\n' "$(shell_word "$REPO")"
elif [ -z "$CLONE_KEEPS" ]; then
  printf 'The clone itself is untouched. This run could not tell %s, so it may keep what this run kept: look before you remove it.\n' "$CLONE_UNSURE"
else
  printf 'The clone itself is untouched, and keeps what this run kept: %s. Keep it while that may be needed.\n' "$CLONE_KEEPS"
  [ -z "$CLONE_UNSURE" ] || printf 'Nor could it tell %s.\n' "$CLONE_UNSURE"
fi
echo "Telegram bots are not deletable from here: @BotFather → /mybots → /deletebot."
# A purge that left volumes behind did not finish its job, nor did a stop
# Docker did not answer or refused, nor one that left the key and what was
# kept for it (KEY_LEFT), nor one a delete of which failed (DELETE_FAILED):
# say so to a caller too.
[ -z "${DB_KEPT:-}" ] && [ -z "${VOLS_LEFT:-}" ] && [ "$DOCKER_LOST" = 0 ] && [ -z "$AGENTS_UP" ] && [ "$KEY_LEFT" = 0 ] && [ "$DELETE_FAILED" = 0 ] && [ "$DOCKER_KEPT" = 0 ] || exit 1
