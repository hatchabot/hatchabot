#!/usr/bin/env bash
# The selected release's upgrade-time work, after installation and before restart.
# --check prints doctor advice. Apply warns on stderr and prints "bootstrapped"
# only when launchd has started the job. The caller owns restart and health.
set -euo pipefail
CDPATH= cd -- "$(dirname -- "$0")/.."
mode="${1:-apply}"
case "$mode" in apply|--check) ;; *) exit 2 ;; esac
os="$(uname -s)"
label=com.hatchabot.control-plane
case "$os" in
  Linux) unit="$HOME/.config/systemd/user/hatchabot.service"; installer='./scripts/install-service.sh with the service’s Node and Docker on PATH'
    repair='./scripts/upgrade-step.sh && systemctl --user restart hatchabot' ;;
  Darwin) unit="$HOME/Library/LaunchAgents/$label.plist"; installer='./scripts/setup-host.sh'
    repair='if [ "$(./scripts/upgrade-step.sh)" != bootstrapped ]; then plist="$HOME/Library/LaunchAgents/com.hatchabot.control-plane.plist"; launchctl unload -w "$plist"; launchctl load -w "$plist"; fi' ;;
  *) echo "Unsupported service manager on $os" >&2; exit 0 ;;
esac

report() {
  if [ "$mode" = --check ]; then printf '%s\n' "$*"; else printf '%s\n' "$*" >&2; fi
}
stop() { report "$unit $*"; exit 0; }
foreign() { stop "$1. Check the install directory before running $installer."; }
custom() { stop "has an unknown or custom launcher. $1 Keep the other settings. On rollback from a newer launcher, reinstall this release’s unit as directed in its Upgrading notes."; }
check_parent() {
  local parent="${unit%/*}"
  [ ! -L "$HOME" ] || stop 'is in a linked home directory. Inspect the link before changing the service.'
  while [ "$parent" != "$HOME" ]; do
    [ ! -L "$parent" ] || stop 'is in a linked directory. Inspect the link and its target before changing the service.'
    [ ! -d "$parent" ] || [ -O "$parent" ] || foreign 'is in a directory owned by another user'
    parent="${parent%/*}"
  done
}
check_file() {
  check_parent
  [ ! -L "$unit" ] || stop 'is linked. Inspect the link and its target before changing the service.'
  [ -e "$unit" ] || foreign 'is missing'
  [ -f "$unit" ] || foreign 'is not a regular file'
  [ -r "$unit" ] || foreign 'is unreadable'
  [ -O "$unit" ] || foreign 'is owned by another user'
}
if [ "$os" = Linux ] && [ "$mode" = --check ]; then
  check_parent
  for drop in "$unit.d/"*.conf; do
    if [ -f "$drop" ] && grep -Eq '^[[:space:]]*ExecStart[[:space:]]*=' "$drop"; then
      report "$drop sets ExecStart. Inspect the drop-in and update its launcher by hand."
    fi
  done
fi
check_file

tmp="$(mktemp -d "${TMPDIR:-/tmp}/hatchabot-unit.XXXXXX")" || stop 'could not be checked (no temporary directory).'
snapshot="$tmp/original"; updated="$tmp/updated"; stage=""
trap 'rm -rf -- "$tmp"; if [ -n "$stage" ]; then rm -f -- "$stage"; fi' EXIT
cp -p "$unit" "$snapshot" || stop 'could not be read into a snapshot.'
run='node --import ./node_modules/tsx/dist/loader.mjs src/index.ts'
if [ "$os" = Linux ]; then
  . scripts/systemd-quote.sh
  # Count reset/duplicate directives too, including an empty last assignment.
  directive() {
    [ "$(grep -Ec "^[[:space:]]*$1[[:space:]]*=" "$snapshot")" = 1 ] &&
      sed -n "s/^$1=//p" "$snapshot"
  }
  directory="$(directive WorkingDirectory)" || foreign 'has no single working directory'
  case "$directory" in
    %h/*) prefix="$HOME"; suffix="${directory#%h}" ;;
    /*) prefix=""; suffix="$directory" ;;
    *) foreign 'belongs to an unidentified install' ;;
  esac
  path="${suffix//%%/%}"
  dir="$prefix$path"
  [ "$(systemd_path "$path")" = "$suffix" ] && [ "$dir" -ef . ] || foreign 'belongs to another install'
  start="$(directive ExecStart)" || start=""
  # The production unit uses %h, and installer units use absolute paths.
  for form in absolute home; do
    if [ "$form" = absolute ]; then
      exe="$(systemd_quoted "$dir")"; arg="$(systemd_arg "$dir")"
    else
      [[ "$dir" = "$HOME/"* ]] || continue
      exe="%h$(systemd_quoted "${dir#"$HOME"}")"; arg="%h$(systemd_arg "${dir#"$HOME"}")"
    fi
    wrapper="\"$exe/scripts/with-docker.sh\""
    wanted="$wrapper $run"
    case "$start" in
      "$wanted")
        pending="$(systemctl --user show hatchabot.service -p NeedDaemonReload --value)" || stop 'could not check whether systemd needs a reload.'
        if [ "$pending" = yes ]; then
          if [ "$mode" = --check ]; then report "Systemd needs a reload. Run $repair"
          else systemctl --user daemon-reload >&2 || stop 'is current but systemd refused daemon-reload.'; fi
        fi
        exit 0 ;;
      "$wrapper \"$arg/node_modules/.bin/tsx\" src/index.ts"|"\"$exe/node_modules/.bin/tsx\" src/index.ts"|"$exe/node_modules/.bin/tsx src/index.ts") break ;;
    esac
    wanted=""
  done
  [ -n "$wanted" ] || custom "Set ExecStart to \"$(systemd_quoted "$dir")/scripts/with-docker.sh\" $run."
else
  # -n plus a sentinel keeps trailing newlines in a string significant.
  value() { plutil -extract "$1" raw -expect string -n -o - "$snapshot" 2>/dev/null && printf .; }
  [ "$(value Label)" = "$label." ] || foreign 'has a different job label'
  mac_custom() { custom "Check that ProgramArguments starts with /bin/bash and -c and that Program does not override it. Keep the install folder and environment setup, and end ProgramArguments.2 with exec $run."; }
  [ "$(value ProgramArguments.0)" = /bin/bash. ] && [ "$(value ProgramArguments.1)" = -c. ] || mac_custom
  if plutil -extract Program raw -o - "$snapshot" >/dev/null 2>&1; then mac_custom; fi
  cmd="$(value ProgramArguments.2)" || mac_custom
  cmd="${cmd%.}"
  case "$(plutil -extract ProgramArguments raw -expect array -o - "$snapshot")" in
    5) dir="$(value ProgramArguments.4)" || foreign 'has no install directory'
       dir="${dir%.}"; [ "$(value ProgramArguments.3)" = hatchabot. ] || mac_custom
       prefix='cd "$1"' ;;
    3) dir="${cmd#'cd "'}"; dir="${dir%%'" && '*}"
       case "$dir" in /*) ;; *) mac_custom ;; esac
       case "$dir" in *\"*|*\$*|*\`*|*\\*) mac_custom ;; esac
       prefix="cd \"$dir\"" ;;
    *) mac_custom ;;
  esac
  [[ "$dir" = /* && "$dir" -ef . ]] || foreign 'belongs to another install'
  prefix="$prefix && set -a && . ./.env && set +a && exec "
  wanted="$prefix$run"
  case "$cmd" in "$wanted") exit 0 ;; "${prefix}./node_modules/.bin/tsx src/index.ts") ;; *) mac_custom ;; esac
fi
if [ "$mode" = --check ]; then stop "uses an older Hatchabot launcher. From the install folder run $repair"; fi

if [ "$os" = Linux ]; then
  sed "s|^ExecStart=.*|ExecStart=$(sed_replacement "$wanted")|" "$snapshot" > "$updated" || stop 'could not prepare the new launcher.'
else
  cp "$snapshot" "$updated" && chmod u+w "$updated" &&
    plutil -replace ProgramArguments.2 -string "$wanted" "$updated" || stop 'could not update the plist copy.'
fi

# Stage both replacements beside the unit for an atomic rename. Check the live
# bytes again on restoration too, in case the owner edited during the reload.
replace() {
  local from="$1" expected="$2" perms
  check_file
  stage="$(mktemp "$unit.XXXXXX")" || stop 'could not stage a replacement.'
  if [ "$os" = Linux ]; then perms="$(stat -c %a "$snapshot")"; else perms="$(stat -f %Lp "$snapshot")"; fi || stop 'could not read the original mode.'
  cp "$from" "$stage" && chmod "$perms" "$stage" || stop 'could not prepare the replacement with the installed mode.'
  check_file
  cmp -s "$unit" "$expected" || stop 'changed since the snapshot. Keeping the live file.'
  mv -f "$stage" "$unit" || stop 'could not be replaced.'
  stage=""
}
replace "$updated" "$snapshot"
if [ "$os" = Linux ]; then
  if ! systemctl --user daemon-reload >&2; then
    replace "$snapshot" "$updated"
    stop 'was restored after systemd refused daemon-reload.'
  fi
else
  domain="gui/$(id -u)"
  if launchctl print "$domain/$label" >/dev/null 2>&1 && ! launchctl bootout "$domain" "$unit" >&2; then
    replace "$snapshot" "$updated"
    stop 'was restored after launchctl bootout failed.'
  fi
  if ! launchctl bootstrap "$domain" "$unit" >&2; then
    replace "$snapshot" "$updated"
    report "$unit was restored after bootstrap failed. Trying the restored plist."
    launchctl bootstrap "$domain" "$unit" >&2 || stop 'could not bootstrap the restored plist.'
  fi
  echo bootstrapped
fi
