#!/usr/bin/env bash
# Put the `hatchabot` and `hbt` commands on your PATH, and check the install.
#
#   ./scripts/link-cli.sh              # …and run `hatchabot doctor` at the end
#   ./scripts/link-cli.sh --no-doctor  # (setup-host.sh, which checks on its own)
#
# For a machine where the checkout exists but the command does not — after
# moving to a new laptop with Migration Assistant, a fresh shell profile, or an
# `npm link` that failed during setup. Safe to re-run.
set -euo pipefail
CDPATH="" cd "$(dirname "$0")/.."
case "$PWD" in *$'\n'*) echo "The checkout path contains a newline. Nothing was linked." >&2; exit 2 ;; esac
# shellcheck source=scripts/cli-launcher.sh
. scripts/cli-launcher.sh
if [ -x .node/bin/node ] && [[ "$PWD" != *:* ]]; then
  export PATH="$PWD/.node/bin:$PATH"
fi

# Add a directory a new shell can use as a single PATH entry. Colons
# separate entries even inside a quoted shell assignment.
add_cli_to_path() {
  local bin_q line rc
  case "$BIN" in
    *:*) echo "A PATH entry cannot contain a colon. Please run the linked commands by their full paths."; return ;;
  esac
  case ":$PATH:" in *":$BIN:"*) return ;; esac
  bin_q="$(escape_for_quotes "$BIN")"
  line="export PATH=\"$bin_q:\$PATH\""
  for rc in "$HOME/.zshrc" "$HOME/.bashrc"; do
    [ -f "$rc" ] || [ "$rc" = "$HOME/.$(basename "${SHELL:-bash}")rc" ] || continue
    grep -qF "$bin_q" "$rc" 2>/dev/null || { printf '\n# hatchabot CLI\n%s\n' "$line" >> "$rc"; echo "added to $rc: $line"; }
  done
  if [ "${1:-}" = native ]; then export PATH="$BIN:$PATH"; fi
  echo "Open a new terminal (or run: $line) for the change to take effect there."
}

# A bundle install has its own Node and no npm: the commands are two small
# launchers in ~/.local/bin that run this install's CLI with its Node.
if [ -f BUNDLE.json ] && [ -x .node/bin/node ]; then
  BIN="$HOME/.local/bin"
  mkdir -p "$BIN"
  # The folder goes inside the launcher's double quotes: a $, `, " or \ in it
  # escaped, or running the command expanded it a second time (a folder named
  # bundle$HOME, audit #039). uninstall.sh finds the launchers by the same text.
  HERE="$(escape_for_quotes "$PWD")"
  hatchabot_package() {
    [ -f "$1/package.json" ] && .node/bin/node -e '
      const pkg = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      process.exitCode = pkg?.name === "hatchabot" ? 0 : 1;
    ' "$1/package.json" 2>/dev/null
  }
  # migrate-rename-host.sh wrote only hatchabot, pointing to $HOME/hatchabot-prod.
  # A moved checkout can still identify itself with its top-level package name.
  renamed_launcher() {
    local dir
    [ ! -L "$1" ] || return 1
    dir="$(recorded_launcher_dir migration "$1" "$HOME/hatchabot-prod")" || return 1
    if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
      [ "$dir" = "$HOME/hatchabot-prod" ]
      return
    fi
    hatchabot_package "$dir"
  }
  hatchabot_command() { # PATH NAME
    local t
    if [ -L "$1" ]; then
      # Repair a removed native install. If its package directory survives,
      # its manifest can still identify the owner of a missing executable.
      if [ ! -e "$1" ]; then
        t="$(readlink "$1" && printf .)" || return 1
        t="${t%$'\n.'}"
        case "$t" in /*) ;; *) t="${1%/*}/$t" ;; esac
        case "$t" in */bin/hatchabot.mjs) ;; *) return 1 ;; esac
        t="${t%/bin/hatchabot.mjs}"
        if [ -e "$t" ] || [ -L "$t" ]; then hatchabot_package "$t"; return; fi
        return 0
      fi
      [ -f "$1" ] || return 1
      t="$(readlink -f "$1" && printf .)" || return 1
      t="${t%$'\n.'}"
      case "$t" in */bin/hatchabot.mjs) hatchabot_package "${t%/bin/hatchabot.mjs}"; return ;; esac
    fi
    recorded_launcher_dir bundle "$1" "$PWD" >/dev/null || { [ "$2" = hatchabot ] && renamed_launcher "$1"; }
  }
  LINKED=""; UNLINKED=0
  for name in hatchabot hbt; do
    if [ "$name" = hbt ] && OTHER="$(command -v hbt 2>/dev/null)" && [ "$OTHER" != "$BIN/hbt" ]; then
      echo "note: another program here is already called hbt ($OTHER), so use the full name: hatchabot."; continue
    fi
    if { [ -e "$BIN/$name" ] || [ -L "$BIN/$name" ]; } && ! hatchabot_command "$BIN/$name" "$name"; then
      if [ "$name" = hbt ]; then echo "note: another program here is already called hbt ($BIN/hbt), so use the full name: hatchabot."; continue; fi
      echo "$BIN/hatchabot is another program, not Hatchabot's, so it was left as it is and the hatchabot command was not linked. Move it aside, then run ./scripts/link-cli.sh again."
      UNLINKED=1; continue
    fi
    # A link there (an npm-linked native install's) is replaced, not written
    # through: the redirect followed it and overwrote that install's CLI with
    # this launcher (audit #038).
    rm -f "$BIN/$name"
    bundle_launcher "$name" "$HERE" > "$BIN/$name"
    chmod 755 "$BIN/$name"
    LINKED="${LINKED:+$LINKED, }$BIN/$name"
  done
  [ -z "$LINKED" ] || echo "linked: $LINKED"
  add_cli_to_path
  [ "$UNLINKED" = 0 ] || exit 1
  [ "${1:-}" = --no-doctor ] && exit 0
  echo; "$BIN/hatchabot" doctor || true
  exit 0
fi
command -v npm >/dev/null 2>&1 || PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
command -v npm >/dev/null 2>&1 || { echo "npm is not installed — install Node 22 first (https://nodejs.org), then re-run."; exit 1; }
[ -d node_modules ] || { echo "Installing dependencies…"; npm ci --silent; }

BIN="$(npm prefix -g)/bin"
LINK_OUT="$(npm link 2>&1)" || {
  # A system-wide Node makes the global folder root-owned: give npm one of ours.
  # Only for that failure — any other (a broken package, no network) must not
  # quietly rewrite ~/.npmrc for every node on the machine.
  case "$LINK_OUT" in *EACCES*|*"permission denied"*|*"Permission denied"*) ;; *) printf '%s\n' "$LINK_OUT"; exit 1 ;; esac
  npm config set prefix "$HOME/.npm-global"
  BIN="$HOME/.npm-global/bin"
  npm link >/dev/null
}
# `hbt` is the short name — only where nothing else already answers to it.
# (Not a package.json bin: npm link fails outright on a name another package
# owns, and would take `hatchabot` down with it.)
OTHER="$(PATH="${PATH//$BIN:/}" command -v hbt 2>/dev/null || true)"
if [ -n "$OTHER" ] && [ "$(readlink -f "$OTHER")" != "$(readlink -f "$BIN/hatchabot")" ]; then
  echo "note: another program here is already called hbt ($OTHER), so use the full name: hatchabot."
else
  [ -e "$BIN/hbt" ] || ln -s "$BIN/hatchabot" "$BIN/hbt" 2>/dev/null || true
fi
echo "linked: $BIN/hatchabot$([ -L "$BIN/hbt" ] && echo ", $BIN/hbt")"

add_cli_to_path native
[ "${1:-}" = --no-doctor ] && exit 0
echo
"$BIN/hatchabot" doctor || true
