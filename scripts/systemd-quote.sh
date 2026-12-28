# How a value goes into a systemd unit, as systemd reads it back. Sourced by
# every script that writes a unit (install-service.sh, follow-channel.sh,
# follow-latest.sh, privacy-sync.sh), never run on its own: one copy, so a fix
# here reaches them all (review of HB-0546: privacy-sync.sh still wrote its
# folder unquoted after the others were fixed). And how the timers three of
# them install are stopped again (stop_user_timer, last).
#
# Inside a quoted word (Environment="NAME=…", or ExecStart="…"): a backslash or
# a quote escaped, and % doubled (systemd reads %h and the like there). Not
# quoted, a space in the value split it (audit #044, HB-0546).
systemd_quoted() { printf '%s' "$1" | sed -e 's/[\\"]/\\&/g' -e 's/%/%%/g'; }
# The same for one of ExecStart's arguments (not the program, which is taken as
# written): a $ doubled too, since systemd expands ${NAME} there (audit,
# 2026-10-29: a folder named install-%q, or with a $ in it).
systemd_arg() { systemd_quoted "$1" | sed -e 's/\$/$$/g'; }
# A path setting that is not quoted (WorkingDirectory=, EnvironmentFile=): % doubled.
systemd_path() { printf '%s' "$1" | sed -e 's/%/%%/g'; }

# Escape a value for the replacement side of s|…|…|.
sed_replacement() { printf '%s' "$1" | sed -e 's/[&|\\]/\\&/g'; }
render_systemd_unit() {
  local dir exe arg path
  dir="$(sed_replacement "$(systemd_path "$2")")"
  exe="$(sed_replacement "$(systemd_quoted "$2")")"
  arg="$(sed_replacement "$(systemd_arg "$2")")"
  path="$(sed_replacement "$3")"
  sed -e "/^ExecStart=/s|__HATCHABOT_DIR__|$exe|" -e "/^ExecStart=/s|__HATCHABOT_DIR__|$arg|g" \
    -e "s|__HATCHABOT_DIR__|$dir|g" -e "s|__HATCHABOT_PATH__|$path|g" "$1"
}

# stop_user_timer NAME: stop and disable the user's NAME.timer, before its
# files go. 1, with what to do, while it may still run: in a shell that cannot
# reach the user's systemd (su -, sudo -iu: no user bus) every call fails, and
# the timer ran on, its files gone, after "Stopped following" (HB-2174). One
# never installed is stopped; so is any where systemd does not run the machine
# (no systemctl, or it says offline: another program is PID 1).
stop_user_timer() {
  local state
  systemctl --user disable --now "$1.timer" 2>/dev/null && return 0
  # With its file gone already, disable fails before it stops anything.
  systemctl --user stop "$1.timer" 2>/dev/null && return 0
  state="$(systemctl --user is-active "$1.timer" 2>/dev/null)" || true
  case "$state" in inactive|failed) return 0 ;; esac
  if [ -n "$state" ]; then
    echo "Could not stop $1.timer (systemd says $state), so nothing was removed. See why with: systemctl --user status $1.timer" >&2
    return 1
  fi
  command -v systemctl >/dev/null 2>&1 || return 0
  [ "$(systemctl is-system-running 2>/dev/null)" != offline ] || return 0
  echo "Could not stop $1.timer, so nothing was removed, and it may still run: systemd gave no answer. This shell cannot reach the user's own systemd (no user bus), as after su or sudo -u. Log in as the user the timer runs as and run this again, or run this first, here:" >&2
  echo '  export XDG_RUNTIME_DIR=/run/user/$(id -u)' >&2
  return 1
}
