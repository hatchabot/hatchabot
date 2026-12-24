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
      echo "  If no install uses that job any more, unload and remove it (launchctl unload \"$PL\"; rm \"$PL\"), then run this again." >&2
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
    echo "  To remove the install the service runs:  $INSTALLED_DIR/scripts/uninstall.sh   (or add --installed here)"
    echo "  To remove only this clone:                rm -rf \"$REPO\"   (it has no service of its own)"
    exit 2
  fi
  printf '\033[1mNote:\033[0m acting on the install the service runs from, %s (--installed), not this clone.\n' "$INSTALLED_DIR"
  cd "$INSTALLED_DIR" || exit 2
  REPO="$PWD"
fi
readonly REPO
readonly ENV_DIR="$REPO"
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
for v in DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_CONFIG; do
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
  done < <(/bin/bash -c 'set -a; . "$1" >/dev/null 2>&1; set +a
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
    echo "  It is this install's:     add the line HATCHABOT_DB=$SHELL_DB to $ENV_DIR/.env, then run this again."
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
    echo "  It is this install's:     put the line HATCHABOT_DB=$SHELL_DB in $ENV_DIR/.env, with the key it was started with (HATCHABOT_SECRET_KEY), then run this again."
  fi
  echo "  It is another install's:  run this again from a shell without it (unset HATCHABOT_DB AGENTCLAW_DB)."
  exit 2
fi

# Keep the preflight file open. Its link count after rm tells whether the
# database we actually identified still has a name, even across a remount.
DB_REMOVED=0; DB_FOUND=0; DB_ID=""; DB_LED_TO=""; DB_NAME="${DB_PATH##*/}"
STOPPED_FILES=(); CLEANUP_STARTED=0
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
db_changed() {
  echo "The database at $DB_PATH or its original folder is unavailable or changed. Kept $ENV_DIR/.env for its database key. Remount the original volume before retrying --purge."
  if [ "$CLEANUP_STARTED" = 1 ]; then
    echo "Service, CLI and Docker cleanup already ran. See the removals listed above. Restore the original path, then retry --purge (use --purge-anyway if the listed volumes were removed)."
  else
    local file
    for file in ${STOPPED_FILES[@]+"${STOPPED_FILES[@]}"}; do
      case "$file" in *.plist) printf '  To resume after remount: launchctl load %q\n' "$file" ;;
        *) printf '  To resume after remount: systemctl --user start %q\n' "${file##*/}" ;; esac
    done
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
    case "$DB_ID" in *" link") DB_LED_TO="$(node -e 'process.stdout.write(require("fs").realpathSync(process.argv[1]))' "$DB_PATH")" || db_changed ;; esac
  fi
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
DOCKER_OK=0; DOCKER_LOST=0; AGENTS_UP=""; AGENTS_UP_HOW=""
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
service_containers() {
  for id in $AGENT_IDS; do docker ps -aq --filter "label=hatchabot.role=doorman" --filter "label=hatchabot.agent=$id" 2>/dev/null; done
  local n
  for n in $NAMES; do docker ps -aq --filter "label=hatchabot.role=browser" --filter "label=hatchabot.browser-of=$n" 2>/dev/null; done
  docker ps -aq --filter "name=^/$PREFIX-embedder$" --filter "name=^/$PREFIX-embed-door$" 2>/dev/null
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
# the same tags and on the same network (review, 2026-10-09).
other_installs() {
  local mine; mine="$( { containers; service_containers; } 2>/dev/null | sort -u)"
  { docker ps -aq --filter "label=hatchabot.gen"
    docker ps -aq --filter "label=hatchabot.role"
    docker ps -aq --filter "name=^/hatchabot-"
    docker ps -aq --filter "name=^/agentclaw-"
    [ "$PREFIX" = hatchabot ] || docker ps -aq --filter "name=^/$PREFIX-"; } 2>/dev/null | sort -u | while read -r id; do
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
images() {
  local others; others="$(other_installs | wc -l | tr -d ' ')"
  if [ "$others" != 0 ]; then
    echo "  keeping the runtime images — $others containers of another Hatchabot install on this machine may need them" >&2
    return 0
  fi
  local ids inuse=""
  ids="$(docker ps -aq 2>/dev/null)"
  # shellcheck disable=SC2086
  [ -n "$ids" ] && inuse="$(docker inspect --format '{{.Image}}' $ids 2>/dev/null | sort -u)"
  { printf '%s\n' "${HATCHABOT_IMAGE:-hatchabot-runtime:latest}"; [ -n "$NAMED_IMAGES" ] && printf '%s\n' "$NAMED_IMAGES"; } \
    | grep -E '^hatchabot-runtime:' | sort -u | while read -r img; do
      [ -n "$img" ] || continue
      id="$(docker image inspect --format '{{.Id}}' "$img" 2>/dev/null)"
      [ -n "$id" ] || continue   # not on this machine: nothing to delete
      grep -qxF "$id" <<<"$inuse" && { echo "  keeping $img — another container on this machine still uses it" >&2; continue; }
      echo "$img"
    done
}

# The sets in the backup folder, by the test the removal uses: the folder also
# holds drills/ and restore-safety folders, which are not sets (HB-0440).
is_set() { [ -d "$1" ] && { [ -f "$1/backup-status.json" ] || [ -f "$1/hatchabot.sqlite" ]; }; }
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
STILL_RUNNING=""
if [ "$(uname -s)" = "Darwin" ]; then
  # Both spellings: a host set up before the 2026-09 rename still runs
  # com.agentclaw.* jobs, and looking only for the new names uninstalled
  # nothing at all on it.
  found=0
  for p in com.hatchabot.control-plane com.hatchabot.backup com.agentclaw.control-plane com.agentclaw.backup; do
    PLIST="$HOME/Library/LaunchAgents/$p.plist"
    [ -f "$PLIST" ] || continue
    found=1
    launchctl unload "$PLIST" 2>/dev/null || true
    # The job's label is its file's name; launchd still lists a loaded one.
    if launchctl list "$p" >/dev/null 2>&1; then
      echo "  could NOT stop $p (launchctl still lists it) — kept"
      STILL_RUNNING="$STILL_RUNNING $p"; continue
    fi
    STOPPED_FILES+=("$PLIST")
  done
  [ "$found" = 1 ] || echo "  no launchd jobs found (nothing was installed, or it runs under a different user)"
else
  for unit in hatchabot.service hatchabot-backup.timer hatchabot-backup.service hatchabot-mgmt-bot.service \
              hatchabot-follow-channel.timer hatchabot-follow-channel.service hatchabot-follow-latest.timer hatchabot-follow-latest.service \
              hatchabot-privacy-sync.timer hatchabot-privacy-sync.service \
              agentclaw.service agentclaw-backup.timer agentclaw-backup.service; do
    if systemctl --user list-unit-files "$unit" >/dev/null 2>&1 && [ -f "$HOME/.config/systemd/user/$unit" ]; then
      if ! systemctl --user stop "$unit" >/dev/null 2>&1; then
        # Stopped after all, or not: only inactive
        # or failed counts, not a systemd that could not be asked.
        state="$(systemctl --user is-active "$unit" 2>/dev/null)"
        case "$state" in inactive|failed) ;; *)
          echo "  could NOT stop $unit (systemd says ${state:-nothing}) — kept"
          STILL_RUNNING="$STILL_RUNNING $unit"; continue ;;
        esac
      fi
      STOPPED_FILES+=("$HOME/.config/systemd/user/$unit")
    fi
  done
fi
if [ -n "$STILL_RUNNING" ]; then
  echo
  echo "Stopping$STILL_RUNNING failed, so nothing else was touched: the CLI, the agents, the database and .env are as they were."
  echo "See why (journalctl --user -u <unit>; on a Mac, the job's log), stop it, and run this again."
  exit 1
fi
check_database
CLEANUP_STARTED=1
for file in ${STOPPED_FILES[@]+"${STOPPED_FILES[@]}"}; do
  unit="${file##*/}"
  case "$file" in *.plist) ;; *) systemctl --user disable "$unit" >/dev/null 2>&1 ;; esac
  rm -f "$file" && echo "  removed ${unit%.plist}"
done
if [ "$(uname -s)" != "Darwin" ]; then
  systemctl --user daemon-reload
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
for L in ${OWNED_CLI[@]+"${OWNED_CLI[@]}"}; do
  rm -f "$L" && echo "  removed ${L##*/} ($L)"
done
# The global `hatchabot` npm link: npm link made it a link to the install
# folder, so it is this one's only when it leads here.
G="$(npm root -g 2>/dev/null || true)"
if [ -n "$G" ] && [ -L "$G/hatchabot" ]; then
  if same_cli_target "$G/hatchabot" "$REPO"; then
    npm unlink -g hatchabot >/dev/null 2>&1 && echo "  unlinked" || echo "  could not unlink it: run  npm unlink -g hatchabot"
  else
    echo "  kept the global hatchabot command: it runs another install ($(readlink -f "$G/hatchabot"))"
  fi
else
  echo "  (was not linked)"
fi
# The CLI's token, and the channel file installs before v2.169.0 kept, belong
# to the USER, not this install (a production checkout beside a test one
# shares them): only --purge takes them. This install's own channel
# (data/channel, HB-0235) goes with a purge too.
if [ "$PURGE" = 1 ]; then
  [ -f "$HOME/.config/hatchabot/env" ] && rm -f "$HOME/.config/hatchabot/env" && echo "  removed ~/.config/hatchabot/env"
  [ -f "$HOME/.config/hatchabot/channel" ] && rm -f "$HOME/.config/hatchabot/channel" && echo "  removed the channel pin"
  [ -f "$REPO/data/channel" ] && rm -f "$REPO/data/channel" && echo "  removed this install's channel"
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
    VOLS="$(volumes)" || { DOCKER_LOST=1; echo "  could NOT ask Docker for them"; }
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
        fi
      done
      echo "  removed $VOLS_GONE volumes"
    else
      echo "  none"
    fi
    say "Deleting runtime images…"
    IMGS="$(images)"
    if [ -n "$IMGS" ]; then
      # shellcheck disable=SC2086
      docker rmi -f $IMGS && echo "  removed $(echo "$IMGS" | wc -l | tr -d ' ') images"
    else
      echo "  none"
    fi
    # The agents' network by the name this install used (its .env may name
    # another), and never while another install's agents may be on it.
    NET="${HATCHABOT_AGENT_NETWORK:-hatchabot-agents}"
    case "$NET" in bridge|host|none|"") ;; *)
      if [ -n "$(other_installs)" ]; then echo "  kept the $NET network — another Hatchabot install on this machine uses it"
      else docker network rm "$NET" >/dev/null 2>&1 && echo "  removed the $NET network"; fi ;;
    esac
    NIDS="$(service_networks | sort -u)"
    # shellcheck disable=SC2086
    [ -n "$NIDS" ] && docker network rm $NIDS && echo "  removed $(echo "$NIDS" | wc -l | tr -d ' ') service networks"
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
  # What marks this install's files in the backup folder: the fingerprint of
  # its key, by either reading of it (above), made by key_owner
  # (scripts/backup-owner.sh, the one copy backup-volumes.sh uses too). With
  # an argument, the key a set saved there.
  # Without it nothing could be told apart, and every set would read as this one's.
  . "$HERE/scripts/backup-owner.sh" || { echo "✗ $HERE/scripts/backup-owner.sh could not be read, so this install's backups cannot be told from another's: stopping here."; exit 1; }
  OWNER="$(key_owner)"; ALT_OWNER="$(HATCHABOT_SECRET_KEY="$ENV_ALT_KEY" key_owner)"
  # Recursive removal of a linked data directory has its own policy below.
  if [ "$DATA_LINK" = 0 ]; then remove_main_db; fi
  # A move killed part-way leaves its copy of the volume, tokens and all, in the
  # data folder. No later boot sweeps it now, and it is no backup, so it goes
  # with or without --backups, even when the data folder itself stays below.
  # Match backups.ts: the database's basename separates installs sharing this
  # directory and stays stable across a release's data/ symlink.
  MOVE_COPY_ID="$(node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(require("node:path").basename(process.argv[1])).digest("hex").slice(0,16))' "$DB_PATH" 2>/dev/null)" || MOVE_COPY_ID=""
  if [[ "$MOVE_COPY_ID" =~ ^[a-f0-9]{16}$ ]] && [ -d "./move-copies-$MOVE_COPY_ID" ]; then
    rm -rf "./move-copies-$MOVE_COPY_ID" && echo "  removed the copy a move that was cut off left in $DATA_DIR"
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
      rm -rf "$BACKUP_DIR/restore-safety-$o" && echo "  removed the safety copies restores left in $BACKUP_DIR"
    done
    # The restore drill records name agents' volumes, so they go, but only what can
    # be told to be this install's (HB-0440): this folder may be a NAS other machines
    # back up into, and a `drills` in it may be theirs or anyone's. A record says whose
    # it is, or an older one names a set that says so: its mark or the key it saved.
    # A set that is gone or carries neither says nothing, and with no key here nothing
    # can be told at all. What stays is said.
    is_mine() { [ -n "$1" ] && { [ "$1" = "$OWNER" ] || [ "$1" = "$ALT_OWNER" ]; }; }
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
    DRILLS="$BACKUP_DIR/drills"
    if [ -L "$DRILLS" ]; then echo "  kept $DRILLS: it is a link to another folder, and its records may not be this install's"
    elif [ -d "$DRILLS" ]; then
      DRILLS_GONE=0
      for f in "$DRILLS"/20??-??-??T??-??-??Z.json; do
        if [ -f "$f" ] && [ ! -L "$f" ] && drill_is_mine "$f"; then rm -f "$f" && DRILLS_GONE=$((DRILLS_GONE + 1)); fi
      done
      # Its lock goes with them, unless a drill is running: another install's, if any.
      case "$(ls -A "$DRILLS" 2>/dev/null | tr '\n' ' ')" in
        ".lock "|".lock .lock.takeover ")
          holder="$(cat "$DRILLS/.lock/pid" 2>/dev/null || true)"
          if [ -z "$holder" ] || ! ps -p "$holder" >/dev/null 2>&1; then rm -rf "$DRILLS/.lock" "$DRILLS/.lock.takeover"; fi ;;
      esac
      if rmdir "$DRILLS" 2>/dev/null; then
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
      rm -rf "$d" && SETS=$((SETS + 1))
    done
    echo "  removed $SETS backup sets from $BACKUP_DIR"
    [ "$THEIRS" = 0 ] || echo "  kept $THEIRS sets another Hatchabot install made there"
    [ "$UNTOLD" = 0 ] || echo "  kept $UNTOLD sets that say which install made them: with no HATCHABOT_SECRET_KEY in $ENV_DIR/.env, this one cannot tell whether that is itself. Delete those that are yours by hand"
    if rmdir "$BACKUP_DIR" 2>/dev/null; then echo "  removed $BACKUP_DIR (empty now)"
    else echo "  kept $BACKUP_DIR itself: it still holds $(ls -A "$BACKUP_DIR" 2>/dev/null | sed -n '1,6p' | tr '\n' ' ')"; fi
  fi
  # What stays: without --backups, this install's; otherwise one made before folders
  # were per install, under an old key, or another install's. Nothing says whose.
  for d in "$BACKUP_DIR"/restore-safety "$BACKUP_DIR"/restore-safety-*; do
    [ -d "$d" ] && echo "  kept $d: a restore's safety copies, which may be another install's. They hold agents' tokens, unencrypted: delete the folder if it is yours"
  done
  # A backup folder inside the data folder is not part of the data: removing
  # the data folder whole took the backups with it, --backups or not.
  DB_ONLY=0; KEEP_TOP=""; KEEP_DATA_WHY="it is the backup folder too, so the folder stays"
  if [ -d "$BACKUP_DIR" ] && [ -d "$DATA_DIR" ]; then
    B="$(cd "$BACKUP_DIR" && pwd -P)"; D="$(pwd -P)"
    case "$D/" in "$B/"*) DB_ONLY=1 ;; esac                               # the data folder IS the backup folder, or inside it
    case "$B" in "$D/"*) KEEP_TOP="${B#"$D/"}"; KEEP_TOP="${KEEP_TOP%%/*}" ;; esac   # the backups are inside the data folder
  fi
  # Neither an unmarked legacy copy nor another database's namespace is ours
  # to remove. Keep them even when the parent has Hatchabot's usual name.
  for d in ./move-copies ./move-copies-*; do
    if [ -d "$d" ]; then
      DB_ONLY=1; KEEP_DATA_WHY="it holds move copies from another install or an older version"
      echo "  kept $DATA_DIR/${d#./}: its move copies cannot be attributed to this database. They hold agents' tokens, unencrypted: delete the folder if it is yours"
    fi
  done
  # Nor another database (HB-1052). Installs may keep their databases side by
  # side in one folder (why a move's copies are kept per database, above), and
  # the folder's name alone said all of it was this one's: purging one install
  # took the other's database, and its members, settings and keys with it.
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
    local f mid had="$DB_FOUND" left=""
    for f in "./$DB_NAME-wal" "./$DB_NAME-shm" "./$DB_NAME-journal" "./$DB_NAME".from-*; do
      { [ -e "$f" ] || [ -L "$f" ]; } || continue
      had=1; rm -f "$f" 2>/dev/null || left="$left $DATA_DIR/${f#./}"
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
      rm -f "$f" 2>/dev/null || left="$left $DATA_DIR/${f#./}"
    done
    if [ -n "$left" ]; then echo "  could NOT remove$left"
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
      OTHER_DBS=""
      [ "$DB_ONLY" = 1 ] || OTHER_DBS="$(other_databases)"
      if [ -n "$OTHER_DBS" ]; then
        DB_ONLY=1
        if grep -q '^=' <<<"$OTHER_DBS"; then KEEP_DATA_WHY="another database shares the folder, so the folder stays"
        else KEEP_DATA_WHY="part of it cannot be read, and may be another install's, so the folder stays"; fi
        say_other_databases "$OTHER_DBS"
      fi
      if [ "$DB_ONLY" = 1 ]; then
        rm_db "$KEEP_DATA_WHY"; say_beside
      elif [ "$DATA_LINK" = 1 ] && [ -z "$KEEP_TOP" ]; then
        # Recursive rm only takes a linked folder's link. Keep the database through it.
        db_entry_absent "./$DB_NAME" || purge_incomplete
        [ . -ef "$DATA_DIR" ] || db_changed
        rm -f "$DATA_DIR" && echo "  removed $DATA_DIR"
      else
        if [ "$DATA_LINK" = 1 ]; then remove_main_db; fi
        for e in ./* ./.[!.]* ./..?*; do
          { [ -e "$e" ] || [ -L "$e" ]; } || continue
          [ "$e" != "./$DB_NAME" ] || db_changed
          [ "$e" = "./$KEEP_TOP" ] || rm -rf "$e"
        done
        [ . -ef "$DATA_DIR" ] || db_changed
        if [ -n "$KEEP_TOP" ]; then echo "  removed $DATA_DIR, except $KEEP_TOP/ — it holds the backups ($BACKUP_DIR)"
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
    rm -f "$ENV_DIR/.env" && echo "  removed $ENV_DIR/.env"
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
else
  echo "Hatchabot is no longer running or installed on this machine."
fi
[ "$DOCKER_LOST" = 0 ] || echo "But Docker did not answer, so this install's agents were not stopped: see docker ps."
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
echo "The clone itself is untouched. To remove it:  rm -rf \"$REPO\""
echo "Telegram bots are not deletable from here: @BotFather → /mybots → /deletebot."
# A purge that left volumes behind did not finish its job, nor did a stop
# Docker did not answer or refused: say so to a caller too.
[ -z "${DB_KEPT:-}" ] && [ -z "${VOLS_LEFT:-}" ] && [ "$DOCKER_LOST" = 0 ] && [ -z "$AGENTS_UP" ] || exit 1
