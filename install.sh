#!/usr/bin/env bash
# Hatchabot one-line installer.
#
#   curl -fsSL https://hatchabot.com/install.sh | bash
#
# One prerequisite: a container runtime (Docker), which it offers to install.
# On Ubuntu/Debian (x64 or arm64, glibc 2.35 or newer) and Apple-silicon Macs it
# downloads the release's prebuilt bundle — Hatchabot with its own Node and
# database driver inside — so git, Node and a compiler are not needed
# (docs/install-bundle.md). Anywhere else, or when a release has no bundle, the
# bundle is not the one the release's manifest (release-manifest.json) names, or
# it fails its self-check, it falls back to the native install: git clone, Node 22
# and build tools. HATCHABOT_NATIVE=1 forces that. Then scripts/setup-host.sh
# writes .env, pulls the agent runtime image, installs the background service,
# links the `hatchabot` command, and prints the link (and a QR code) to open.
# Re-running is safe: it upgrades along the same channel, or finishes a first
# setup that stopped part-way. HATCHABOT_DIR installs elsewhere (default
# ~/hatchabot).
set -euo pipefail
# Everything is inside main(), called on the last line: run as `curl … | bash`,
# bash reads this script from the pipe as it goes, and the `exec </dev/tty`
# below (so questions reach the terminal) then made it read the REST OF THE
# SCRIPT from the terminal — it sat waiting, silently (over ssh, 2026-10-06).
# A function is read whole before any of it runs.
main() {
DIR="${HATCHABOT_DIR:-$HOME/hatchabot}"
# With no slash at its end: "$DIR.partial" was otherwise a file inside a folder
# not made yet, which failed the install and read as no room on the disk (HB-0429).
while [ "$DIR" != / ] && [ "$DIR" != "${DIR%/}" ]; do DIR="${DIR%/}"; done
# Which release to install — a channel, or an exact version:
#   stable  (the default) what new users get; moved deliberately, after a soak
#   beta    the next stable, for people willing to try it first
#   latest  the newest tagged release, whatever it is
#   v2.30.3 exactly that release
# Set it with --channel beta or --version v2.30.3, with HATCHABOT_CHANNEL=beta,
# or as the first argument. An install
# remembers its channel, so re-running this upgrades along the same one: in
# its own data/channel from v2.169.0 (HB-0235; one ~/.config/hatchabot/channel
# for every install of the user's before, still read when there is no other).
CHANNEL_FILE="$DIR/data/channel"; USER_CHANNEL_FILE="$HOME/.config/hatchabot/channel"
local first="" named="" opt val
while [ $# -gt 0 ]; do
  case "$1" in
    --channel|--version) opt="$1"; [ $# -ge 2 ] || { echo "$opt needs a value: nothing was done." >&2; exit 1; }; val="$2"; shift 2 ;;
    --channel=*|--version=*) opt="${1%%=*}"; val="${1#*=}"; shift ;;
    -*) echo "The installer has no option $1: nothing was done. It takes --channel stable|beta|latest or --version vX.Y.Z." >&2; exit 1 ;;
    *) [ -n "$first" ] || first="$1"; shift; continue ;;
  esac
  case "$opt $val" in
    '--channel stable'|'--channel beta'|'--channel latest'|'--version v'[0-9]*) ;;
    *) echo "$opt takes $([ "$opt" = --channel ] && echo 'stable, beta or latest' || echo 'a release, as v2.30.3'), not '$val': nothing was done." >&2; exit 1 ;;
  esac
  [ -z "$named" ] || [ "$named" = "$val" ] || { echo "Name one release to install: --channel or --version, not both. Nothing was done." >&2; exit 1; }
  named="$val"
done
CHANNEL="${named:-${HATCHABOT_CHANNEL:-$first}}"
if [ -z "$CHANNEL" ] && [ -f "$CHANNEL_FILE" ]; then CHANNEL="$(tr -d '[:space:]' < "$CHANNEL_FILE")"
elif [ -z "$CHANNEL" ] && [ -f "$USER_CHANNEL_FILE" ]; then CHANNEL="$(tr -d '[:space:]' < "$USER_CHANNEL_FILE")"; fi
CHANNEL="${CHANNEL:-stable}"
# remember_channel RELEASE: $CHANNEL for this install, which runs RELEASE. A
# release from before v2.169.0 reads only the user's file, so it goes there
# (as upgrade.sh's remember_channel does).
remember_channel() {
  local v="${1#v}" a b old=0
  v="${v%%[-+]*}"; a="${v%%.*}"; v="${v#*.}"; b="${v%%.*}"
  case "$a.$b" in *[!0-9.]*|.*|*.) ;; *) { [ "$a" -lt 2 ] || { [ "$a" -eq 2 ] && [ "$b" -lt 169 ]; }; } && old=1 ;; esac
  if [ "$old" = 1 ]; then mkdir -p "$(dirname "$USER_CHANNEL_FILE")"; printf '%s\n' "$CHANNEL" > "$USER_CHANNEL_FILE"; rm -f "$CHANNEL_FILE"
  else mkdir -p "$DIR/data"; printf '%s\n' "$CHANNEL" > "$CHANNEL_FILE"; fi
}
SLUG="${HATCHABOT_SLUG:-hatchabot/hatchabot}"
REPO="${HATCHABOT_REPO:-https://github.com/$SLUG.git}"
RAW="https://raw.githubusercontent.com/$SLUG"
# Where the bundles are (the release's assets); a test bed may serve its own.
BUNDLES="${HATCHABOT_BUNDLE_BASE:-https://github.com/$SLUG/releases/download}"
OS="$(uname -s)"
ME="${USER:-$(id -un)}"
say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die() { printf '\n\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
sha256() { if have sha256sum; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
# The setup script asks for a password: give it a terminal even when this
# script arrived through a pipe.
[ -t 0 ] || { [ -r /dev/tty ] && exec </dev/tty; } || true
# The question goes to the terminal explicitly. It used to be `read -p … 2>/dev/null`:
# read -p writes its prompt to stderr, so the question was thrown away and a
# fresh Linux machine sat silently at "2/4 Docker" waiting for an answer nobody
# could see (found by a clean-VM install, 2026-09-23). No terminal: "no".
ask() {
  local a=n
  # Unattended (a provisioner installing for a tenant, a test bed): HATCHABOT_YES=1 says yes to every offer.
  if [ "${HATCHABOT_YES:-}" = 1 ]; then return 0; fi
  if { : >/dev/tty; } 2>/dev/null; then
    printf '%s [y/N] ' "$1" >/dev/tty
    read -r a </dev/tty || a=n
  fi
  [ "$(printf %s "$a" | tr "[:upper:]" "[:lower:]")" = y ]
}
in_docker_group() { getent group docker 2>/dev/null | cut -d: -f4 | tr ',' '\n' | grep -qx "$ME"; }

say "Hatchabot installer — $OS $(uname -m)"
[ "$(id -u)" != 0 ] || die "Run this as your own user, not root (no sudo): Hatchabot installs as a user service."
[ "$OS" = Linux ] || [ "$OS" = Darwin ] || die "Linux or macOS only (found $OS). On Windows, use WSL2 with Docker Desktop."

# Docker's and NodeSource's setup run as root, so they are pinned (HB-0035):
# get.docker.com and NodeSource's setup_22.x serve whatever is current that
# day. Docker's script is taken at one commit of docker/docker-install and run
# only when its sha256 matches; NodeSource needs no script at all, only its apt
# repo and that repo's signing key, checked by its sha256. Either still installs
# the newest Docker Engine or Node 22 from the vendor's signed packages. To move
# a pin: fetch the file at the new commit, read it, put its sha256 here.
DOCKER_INSTALL_COMMIT=ada7a567e59b3935bd601bb21e422da50e80e376
DOCKER_INSTALL_SHA256=2b102d809152ea157a59f171319f489d971273b2d26dd7e9a6d1d737ce89289d
NODESOURCE_GPG_SHA256=b42e0321dabdc24e892115da705cf061167eac12a317f23d329862d0aa0a271d
# fetch_pinned URL SHA256 FILE: FILE holds URL's content, and it is the file this installer was checked with.
fetch_pinned() {
  curl -fsSL --retry 3 -o "$3" "$1" || { echo "   could not download $1" >&2; return 1; }
  [ "$(sha256 "$3")" = "$2" ] || { echo "   $1 is not the file this installer was checked with (its sha256 differs) — not running it." >&2; return 1; }
}
# NodeSource's Node 22 apt repo, as its setup script would add it, with only
# the key checked here trusted for it. Nothing of the caller's environment
# reaches root (that script ran under `sudo -E`).
nodesource_repo() {
  local key arch
  arch="$(dpkg --print-architecture)"
  case "$arch" in amd64|arm64) ;; *) echo "   NodeSource has no Node 22 for $arch." >&2; return 1 ;; esac
  key="$(mktemp)"
  fetch_pinned https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key "$NODESOURCE_GPG_SHA256" "$key" || { rm -f "$key"; return 1; }
  sudo install -D -m 644 "$key" /etc/apt/keyrings/nodesource.asc || { rm -f "$key"; return 1; }
  rm -f "$key"
  # The repo as NodeSource's own script writes it, in place of any it wrote before.
  sudo rm -f /etc/apt/sources.list.d/nodesource.list
  printf 'Types: deb\nURIs: https://deb.nodesource.com/node_22.x\nSuites: nodistro\nComponents: main\nArchitectures: %s\nSigned-By: /etc/apt/keyrings/nodesource.asc\n' "$arch" \
    | sudo tee /etc/apt/sources.list.d/nodesource.sources >/dev/null
  printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' | sudo tee /etc/apt/preferences.d/nodejs >/dev/null
  sudo apt-get update
}

# ---- 1/3 Docker: the one prerequisite -------------------------------------------
say "1/3 Docker"
# Docker works for this user only through `sg docker` (just added to the group;
# no log-out needed: scripts/with-docker.sh does the same for the service).
VIA_SG=0
dk() { if [ "$VIA_SG" = 1 ]; then sg docker -c "docker $(printf '%q ' "$@")"; else docker "$@"; fi; }
if [ "${HATCHABOT_DRY_RUN:-0}" = 1 ]; then
  if ! have docker; then echo "   Docker must be installed before setup."
  else
    echo "   Docker must be running and accessible to this user before setup."
    if [ "$OS" = Linux ] && have systemctl && ! systemctl is-active --quiet docker.service; then
      echo "   The system Docker service is inactive or unavailable. If setup uses it, start it first."
    fi
  fi
else
  if ! have docker; then
    if [ "$OS" = Darwin ]; then
      if have brew && ask "Docker is missing. Install Docker Desktop with Homebrew (brew install --cask docker)?"; then
        brew install --cask docker || die "Homebrew could not install Docker Desktop — install it from https://docs.docker.com/desktop/setup/install/mac-install/, then re-run."
      else
        die "Install Docker Desktop for Mac (https://docs.docker.com/desktop/setup/install/mac-install/), start it, then re-run."
      fi
    elif ask "Docker is missing. Install Docker Engine with Docker's official install script?"; then
      # Docker's script has been seen to end non-zero after installing Docker
      # fine; under pipefail that ended this installer with no word (clean VM,
      # 2026-10-06). What counts is whether docker is there afterwards.
      get_docker="$(mktemp)"
      fetch_pinned "https://raw.githubusercontent.com/docker/docker-install/$DOCKER_INSTALL_COMMIT/install.sh" "$DOCKER_INSTALL_SHA256" "$get_docker" \
        || { rm -f "$get_docker"; die "Docker's install script could not be checked — install Docker (https://docs.docker.com/engine/install/), then re-run."; }
      LOAD_SCRIPT_COMMIT_SHA="$DOCKER_INSTALL_COMMIT" sh "$get_docker" || have docker || { rm -f "$get_docker"; die "Docker's installer failed (see above) — install Docker (https://docs.docker.com/engine/install/), then re-run."; }
      rm -f "$get_docker"
      sudo systemctl enable --now docker >/dev/null 2>&1 || true
      sudo usermod -aG docker "$ME" || true
    else die "Install Docker (https://docs.docker.com/engine/install/), then re-run."; fi
  fi
  if ! docker info >/dev/null 2>&1 && [ "$OS" = Darwin ]; then
    # Installed but not running is the usual state after a reboot: start it
    # rather than send the user off to do it. The first launch after install
    # can stop at Docker's terms screen, which only the user can accept.
    open -a Docker 2>/dev/null || die "Docker Desktop isn't running, and it could not be started. Start it, then re-run."
    printf '   starting Docker Desktop'
    for _ in $(seq 1 90); do docker info >/dev/null 2>&1 && break; printf .; sleep 2; done; echo
    docker info >/dev/null 2>&1 || die "Docker Desktop did not finish starting. If it is showing a window (terms, sign-in), answer it, wait for the whale in the menu bar to stop moving, then re-run."
  fi
  if [ "$OS" = Linux ] && ! docker info >/dev/null 2>&1; then
    if ! in_docker_group; then
      ask "Your user isn't in the docker group. Add it now?" && sudo usermod -aG docker "$ME" \
        || die "Run: sudo usermod -aG docker $ME — then re-run this installer."
    fi
    # In the group (just now, or since this login): no log-out — sg gives it now.
    if have sg && sg docker -c "docker info" >/dev/null 2>&1; then VIA_SG=1
    else die "Docker isn't reachable. Is the daemon running? (sudo systemctl start docker)"; fi
  fi
  echo "   docker $(dk version --format '{{.Server.Version}}' 2>/dev/null) ($(dk version --format '{{.Server.Arch}}' 2>/dev/null))"
fi

# ---- which release ---------------------------------------------------------------
# Named releases live in channels.json on main, so promoting one is a one-line
# commit and never a new tag.
# A fetch that fails says so: under pipefail it used to end the installer
# with no word at all. And an answer that is not a channels file (a captive
# portal's sign-in page) is not "no stable release is named" — that read as
# one and installed the NEWEST release instead (review, 2026-10-09).
OFFLINE="Could not reach github.com to find which release to install — check the network, then re-run."
newest_release() { curl -fsSL "https://api.github.com/repos/$SLUG/releases/latest" 2>/dev/null | sed -nE 's/.*"tag_name"[[:space:]]*:[[:space:]]*"(v[^"]+)".*/\1/p' | sed -n 1p; }
case "$CHANNEL" in
  v[0-9]*) TAG="$CHANNEL" ;;
  latest) TAG="$(newest_release)" || die "$OFFLINE" ;;
  stable|beta)
    CHANNELS_JSON="$(curl -fsSL "$RAW/main/channels.json" 2>/dev/null)" || die "$OFFLINE"
    printf '%s' "$CHANNELS_JSON" | tr -d '[:space:]' | grep -E '^\{.*"(stable|beta)":.*\}$' >/dev/null \
      || die "The answer from github.com was not Hatchabot's channels file (a captive portal or a proxy?) — sign in to the network, then re-run."
    TAG="$(printf '%s\n' "$CHANNELS_JSON" | sed -nE "s/.*\"$CHANNEL\"[[:space:]]*:[[:space:]]*\"(v[^\"]+)\".*/\1/p" | sed -n 1p)"
    if [ -z "$TAG" ]; then
      # stable is what strangers install: never the newest by default.
      [ "$CHANNEL" = beta ] || die "No stable release is named right now — try again later, or name a version: … | bash -s -- v2.30.3"
      echo "   (no $CHANNEL release is named yet — using the newest)"; TAG="$(newest_release)" || die "$OFFLINE"
    fi ;;
  *) die "Unknown channel '$CHANNEL' — use stable, beta, latest, or a version like v2.30.3." ;;
esac
[ -n "${TAG:-}" ] || die "Could not find which release to install (no network to github.com?)."

# Which bundle fits this machine: Ubuntu/Debian-like Linux with glibc 2.35+, or an Apple-silicon Mac.
PLATFORM=""
case "$OS-$(uname -m)" in
  Linux-x86_64) PLATFORM=linux-x64 ;;
  Linux-aarch64|Linux-arm64) PLATFORM=linux-arm64 ;;
  Darwin-arm64) PLATFORM=darwin-arm64 ;;
esac
if [ "$OS" = Linux ] && [ -n "$PLATFORM" ]; then
  # musl (Alpine) has no GNU_LIBC_VERSION; older glibc cannot load the bundle's driver.
  # `|| true`: getconf fails on musl, and under pipefail that ended the installer silently.
  GLIBC="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}' || true)"
  if [ -z "$GLIBC" ] || [ "$(printf '%s\n2.35\n' "$GLIBC" | sort -V | sed -n 1p)" != 2.35 ]; then PLATFORM=""; fi
fi
MODE=native
if [ -d "$DIR/.git" ]; then MODE=native-existing
# Or a bundle upgrade that was cut off (.swapping, as upgrade.sh reads it), which
# may have BUNDLE.json aside: it read as a foreign folder, and the advice to move
# it aside left .env and data/ behind a new empty install (HB-0430).
elif [ -f "$DIR/BUNDLE.json" ] || [ -f "$DIR/.swapping" ]; then MODE=bundle-existing
elif [ "${HATCHABOT_NATIVE:-0}" != 1 ] && [ -n "$PLATFORM" ]; then MODE=bundle
fi

# Is Hatchabot already installed, from somewhere else? Setting up here would
# point the service at THIS directory — replacing a working install with one
# that runs from a different place. That is how a production box ends up
# serving a development tree. Checked BEFORE anything below moves.
# The install dir a launchd plist runs from: the job's argument since v2.162.0
# (launchd-plist.sh, XML-escaped), before that baked in as `cd "<dir>"`.
plist_dir() {
  local d
  d="$(sed -n 's/.*<string>hatchabot<\/string><string>\(.*\)<\/string>.*/\1/p' "$1" | sed -n 1p \
    | sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&apos;/'/g" -e 's/&amp;/\&/g')"
  [ -n "$d" ] || d="$(sed -n 's/.*cd &quot;\([^&]*\)&quot;.*/\1/p;s/.*cd "\([^"]*\)".*/\1/p' "$1" | sed -n 1p)"
  printf '%s' "$d"
}
UNIT="$HOME/.config/systemd/user/hatchabot.service"
INSTALLED=""
if [ -f "$UNIT" ]; then
  INSTALLED="$(sed -n 's/^WorkingDirectory=//p' "$UNIT" | sed -n 1p)"
  INSTALLED="${INSTALLED/#\%h/$HOME}"
  # install-service.sh doubles a % in the folder for systemd (audit, 2026-10-29).
  INSTALLED="$(printf '%s' "$INSTALLED" | sed 's/%%/%/g')"
elif [ "$OS" = Darwin ]; then
  # launchd has no WorkingDirectory: the job names its install dir (plist_dir,
  # read back the same way uninstall.sh does). Linux-only, this
  # guard let a Mac's one-line install repoint a working install at a fresh
  # clone with an empty database (night review, 2026-09-28).
  for p in com.hatchabot.control-plane com.agentclaw.control-plane; do
    PL="$HOME/Library/LaunchAgents/$p.plist"
    [ -f "$PL" ] || continue
    INSTALLED="$(plist_dir "$PL")"
    [ -n "$INSTALLED" ] && break
  done
fi
# Set up already: it has its .env, and the service runs from here (INSTALLED,
# read above). A first install whose setup stopped part-way (a runtime image
# pull that failed) has no service yet, and re-running the installer, as it
# says to, only upgraded it: "Already on", and the setup was never finished
# (audit #041). Such an install goes on to the setup below instead.
set_up() { [ -f "$DIR/.env" ] && [ "$INSTALLED" = "$DIR" ]; }
if [ -n "$INSTALLED" ] && [ "$INSTALLED" != "$DIR" ]; then
  die "Hatchabot is already installed here, running from:
    $INSTALLED
Installing into $DIR would repoint the service at it and leave the other one dark.

  Upgrade the existing install:   hatchabot upgrade
  Try a release on a clean machine: scripts/clean-install-test.sh (a throwaway VM)
  Remove the existing one first:  cd $INSTALLED && ./scripts/uninstall.sh"
fi

# ---- release manifest reader (the same text is in install.sh; test/releaseManifest.test.ts keeps them equal) ----
# Read with awk, not node or python: the installer has neither when it checks a
# bundle (the bundle's own Node is not run until the bundle is checked), and
# awk is in every base system (mawk, gawk, BusyBox, macOS).
# mf_fetch URL FILE: 0 fetched; 1 the release has none (a 404, or no such file
# on a file:// test bed); 2 could not fetch (no network, a server error).
mf_fetch() {
  local code rc=0
  code="$(curl -sSL --retry 3 --connect-timeout 10 --max-time 60 --retry-max-time 120 --max-filesize 65536 -o "$2" -w '%{http_code}' "$1" 2>/dev/null)" || rc=$?
  [ "$rc" != 28 ] || echo "Timed out fetching the release manifest (60 seconds per attempt) — try again later." >&2
  case "$rc:$code" in
    0:200|0:000) [ -s "$2" ] && return 0 ;;
    0:404|37:*) rm -f "$2"; return 1 ;;
  esac
  rm -f "$2"; return 2
}
# mf_required TAG: 0 when release TAG must have a manifest — v2.159.0, the
# first with one, or later. Its manifest missing (a 404) is then refused, never
# taken as an old release whose .sha256 or image tag may be trusted instead.
mf_required() {
  local v="${1#v}" a b
  v="${v%%[-+]*}"; a="${v%%.*}"; v="${v#*.}"; b="${v%%.*}"
  case "$a.$b" in *[!0-9.]*|.*|*.) return 0 ;; esac
  [ "$a" -gt 2 ] || { [ "$a" -eq 2 ] && [ "$b" -ge 159 ]; }
}
# mf_paths FILE: the manifest as "path<TAB>value" lines (schema, assets.0.name,
# image.index, …); fails on anything that is not one well-formed JSON object.
mf_paths() {
  awk '
function bad() { exit 2 }
function ws() { while (p <= n && index(" \t\r\n", substr(s, p, 1)) > 0) p++ }
function str(   c, out) {
  p++; out = ""
  while (p <= n) {
    c = substr(s, p, 1)
    if (c == "\"") { p++; return out }
    if (c == "\t" || c == "\n" || c == "\r") bad()
    if (c == "\\") { p++; c = substr(s, p, 1); if (c == "" || index("\"\\/", c) == 0) bad() }
    out = out c; p++
  }
  bad()
}
function val(path,   c, k, i, start) {
  ws(); if (++depth > 8) bad()
  c = substr(s, p, 1)
  if (c == "{") {
    p++; ws()
    if (substr(s, p, 1) == "}") { p++; depth--; return }
    while (1) {
      ws(); if (substr(s, p, 1) != "\"") bad()
      k = str(); ws()
      if (substr(s, p, 1) != ":") bad()
      p++; val(path == "" ? k : path "." k); ws()
      c = substr(s, p, 1); p++
      if (c == "}") { depth--; return }
      if (c != ",") bad()
    }
  }
  if (c == "[") {
    p++; ws(); i = 0
    if (substr(s, p, 1) == "]") { p++; depth--; return }
    while (1) {
      val(path "." i); i++; ws()
      c = substr(s, p, 1); p++
      if (c == "]") { depth--; return }
      if (c != ",") bad()
    }
  }
  if (c == "\"") { k = str(); print path "\t" k; depth--; return }
  start = p
  while (p <= n && index("0123456789+-.eE", substr(s, p, 1)) > 0) p++
  if (p == start) {
    if (substr(s, p, 4) == "true" || substr(s, p, 4) == "null") p += 4
    else if (substr(s, p, 5) == "false") p += 5
    else bad()
  }
  print path "\t" substr(s, start, p - start); depth--
}
{ s = s $0 "\n" }
END { n = length(s); p = 1; depth = 0; ws(); if (substr(s, p, 1) != "{") bad(); val(""); ws(); if (p <= n) bad() }
' "$1"
}
# mf_value PATHS KEY: the one value at KEY (missing, or there twice, fails).
mf_value() { printf '%s\n' "$1" | awk -v k="$2" 'BEGIN { FS = "\t" } $1 == k { v = $2; c++ } END { if (c != 1) exit 1; print v }'; }
# mf_valid PATHS TAG: a manifest this reader knows (schema 1), for release TAG.
mf_valid() { [ "$(mf_value "$1" schema 2>/dev/null)" = 1 ] && [ "$(mf_value "$1" tag 2>/dev/null)" = "$2" ]; }
# mf_asset PATHS NAME: "size sha256" of the asset called NAME (listed exactly once).
mf_asset() {
  printf '%s\n' "$1" | awk -v want="$2" 'BEGIN { FS = "\t" }
    { v[$1] = $2; seen[$1]++ }
    $1 ~ /^assets\.[0-9]+\.name$/ && $2 == want { at = substr($1, 1, length($1) - 4); c++ }
    END { if (c != 1 || seen[at "size"] != 1 || seen[at "sha256"] != 1) exit 1; print v[at "size"] " " v[at "sha256"] }'
}
mf_sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
# mf_matches PATHS NAME FILE: FILE is the asset NAME, by its size and sha256.
mf_matches() {
  local want size sum
  want="$(mf_asset "$1" "$2")" || return 1
  size="${want%% *}"; sum="${want#* }"
  printf '%s\n' "$size" | grep -Eq '^[0-9]+$' && printf '%s\n' "$sum" | grep -Eq '^[0-9a-f]{64}$' || return 1
  [ "$(wc -c < "$3" | tr -d ' ')" = "$size" ] && [ "$(mf_sha256 "$3")" = "$sum" ]
}
# ---- end of the release manifest reader ----
FINISH_BUNDLE=0
if [ "$MODE" = bundle-existing ] && [ ! -f "$DIR/.swapping" ] && ! set_up; then
  FINISH_BUNDLE=1
  if ! fields="$(mf_paths "$DIR/BUNDLE.json")" || ! BTAG="$(mf_value "$fields" tag)" || ! [[ "$BTAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-+][A-Za-z0-9.-]+)?$ ]]; then
    die "Cannot determine the unpacked release from $DIR/BUNDLE.json. Restore that bundle's metadata before finishing setup."
  fi
  if [ "$BTAG" != "$TAG" ]; then
    echo "   (on $BTAG, the release unpacked then; once it is set up, hatchabot upgrade takes it to $TAG)"
    TAG="$BTAG"
  fi
fi
if [ "${HATCHABOT_DRY_RUN:-0}" = "1" ]; then
  PREVIEW="channel $CHANNEL → release $TAG"
  if [ "$FINISH_BUNDLE" = 1 ]; then PREVIEW="finish setup of release $TAG"; fi
  echo "   $PREVIEW · ${PLATFORM:-no bundle for this machine} · $MODE  (dry run: nothing installed)"
  exit 0
fi

# ---- 2/3 Hatchabot ----------------------------------------------------------------
say "2/3 Hatchabot $TAG → $DIR"
# The prebuilt bundle: download, check its hash, unpack, and run its own
# self-check (its Node opens a database with its driver) before it goes in.
# Returns 1 when there is no bundle to use (the native install takes over),
# 2 when it could not be downloaded or checked for now (no network, a server
# error): a blip used to turn into a native install, git, Node and a compiler
# included, that nobody asked for (HB-0071). 3 when this machine could not hold
# it (a full disk, no permission): a heavier install on the same disk is no
# answer (HB-0438), and nothing is left behind for a re-run to trip on (HB-0429).
install_bundle() {
  local name="hatchabot-$TAG-$PLATFORM.tar.gz" tmp want mrc mf code rc=0 err partial
  tmp="$(mktemp -d)"
  echo "   downloading ${name}…"
  code="$(curl -sSL --retry 3 -o "$tmp/$name" -w '%{http_code}' "$BUNDLES/$TAG/$name" 2>/dev/null)" || rc=$?
  case "$rc:$code" in
    0:200|0:000) ;;   # 000: a file:// test bed
    0:404|37:*) echo "   (no bundle for $TAG on $PLATFORM)"; rm -rf "$tmp"; return 1 ;;
    23:*) echo "   (could not write ${name}: curl 23)"; NO_ROOM_AT="$tmp"; bundle_room; rm -rf "$tmp"; return 3 ;;
    *) echo "   (could not download ${name}: curl ${rc}, HTTP ${code:-none})"; rm -rf "$tmp"; return 2 ;;
  esac
  # What the release vouches for (#38): its release-manifest.json names the
  # bundle's size and sha256, and a manifest that is there but unreadable, or
  # for another release, is refused — never passed over for the weaker check.
  # A release made before manifests (before v2.159.0) has none: the .sha256
  # beside the bundle, as before (legacy); a later one without it is refused.
  # Refused, the native install takes over.
  mrc=0; mf_fetch "$BUNDLES/$TAG/release-manifest.json" "$tmp/release-manifest.json" || mrc=$?
  if [ "$mrc" = 0 ]; then
    mf="$(mf_paths "$tmp/release-manifest.json")" && mf_valid "$mf" "$TAG" \
      || { echo "   (the release's manifest is not a readable manifest for $TAG — not using the bundle)"; rm -rf "$tmp"; return 1; }
    mf_matches "$mf" "$name" "$tmp/$name" || { echo "   (the bundle does not match the release's manifest — not using it)"; rm -rf "$tmp"; return 1; }
  elif [ "$mrc" = 1 ] && mf_required "$TAG"; then
    echo "   (release $TAG has no manifest, though every release from v2.159.0 on has one — not using the bundle)"; rm -rf "$tmp"; return 1
  elif [ "$mrc" = 1 ]; then
    want="$(curl -fsSL --retry 3 "$BUNDLES/$TAG/$name.sha256" 2>/dev/null | cut -d' ' -f1)"
    [ -n "$want" ] && [ "$want" = "$(sha256 "$tmp/$name")" ] || { echo "   (the bundle's checksum does not match — not using it)"; rm -rf "$tmp"; return 1; }
  else
    echo "   (could not fetch the release's manifest to check the bundle — not using it)"; rm -rf "$tmp"; return 2
  fi
  # In English: its message is matched below, and read in any other language a
  # full disk fell through to the native install on the same disk (HB-0438).
  err="$(LC_ALL=C tar -xzf "$tmp/$name" -C "$tmp" 2>&1)" || {
    printf '%s\n' "$err" | tail -n 3 | sed 's/^/   /'
    case "$err" in
      *"No space left"*|*"Disk quota"*) NO_ROOM_AT="$tmp"; bundle_room; rm -rf "$tmp"; return 3 ;;
    esac
    rm -rf "$tmp"; return 1
  }
  ( cd "$tmp/hatchabot" && ./.node/bin/node -e 'new (require("better-sqlite3"))(":memory:").exec("SELECT 1")' ) >/dev/null 2>&1 \
    || { echo "   (the bundle does not run on this machine — falling back)"; rm -rf "$tmp"; return 1; }
  # Beside its place first, then a rename: across filesystems an mv is a copy
  # that can stop part-way, and a partial $DIR read as a foreign folder or as an
  # install to finish on the next run (HB-0429). In a folder of this run's own
  # (mktemp): the one name every run used, $DIR.partial, was removed first
  # whatever it held, another installer's copy under way or someone's files
  # (HB-1075). Only that folder is removed, and only by this run: however the
  # run ends while it has it, a Ctrl-C or a kill in the copy too, which left
  # it beside the install for good (review of HB-1075). Not once the rename
  # is done.
  partial=""; BUNDLE_STAGING=""
  trap '[ -z "$BUNDLE_STAGING" ] || rm -rf "$BUNDLE_STAGING"' EXIT
  trap 'exit 130' INT; trap 'exit 143' TERM; trap 'exit 129' HUP
  if ! { mkdir -p "$(dirname "$DIR")" && partial="$(mktemp -d "$DIR.partial.XXXXXX")" && BUNDLE_STAGING="$partial" && mv "$tmp/hatchabot" "$partial/hatchabot" && mv "$partial/hatchabot" "$DIR"; }; then
    NO_ROOM_AT="$(dirname "$DIR")"; bundle_room
    [ -z "$partial" ] || rm -rf "$partial"
    trap - EXIT INT TERM HUP; BUNDLE_STAGING=""
    rm -rf "$tmp"
    return 3
  fi
  # Removed before the traps go, so a kill between the two leaves nothing.
  rmdir "$partial" 2>/dev/null || true
  trap - EXIT INT TERM HUP; BUNDLE_STAGING=""
  # Kept where the app and scripts/release-manifest.sh look (the data
  # directory, data/ on a new install), so the runtime image step below need
  # not fetch it again.
  if [ "$mrc" = 0 ]; then mkdir -p "$DIR/data/release-manifests" && cp "$tmp/release-manifest.json" "$DIR/data/release-manifests/$TAG.json" || true; fi
  rm -rf "$tmp"
  echo "   unpacked: Hatchabot with its own Node $("$DIR/.node/bin/node" --version) — nothing to compile"
}
# What the machine has where the bundle would not fit, in a line.
NO_ROOM_AT=""; ROOM=""
bundle_room() { ROOM="$(df -Pk "$NO_ROOM_AT" 2>/dev/null | awk 'END { if (NF >= 4) printf "%d MB free", $4 / 1024 }' || true)"; }
# The native install: git, Node 22+ and build tools; a clone at the release.
install_native() {
  if ! have git; then
    if [ "$OS" = Darwin ]; then echo "Installing the Xcode command-line tools (provides git)…"; xcode-select --install 2>/dev/null || true; die "Re-run this installer once the tools have finished installing."; fi
    have apt-get && ask "git is missing. Install it with apt?" && sudo apt-get install -y git || die "Install git, then re-run."
  fi
  node_ok() { have node && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ]; }
  if ! node_ok; then
    if [ "$OS" = Darwin ] && have brew; then ask "Node 22+ is missing. Install it with Homebrew?" && brew install node@22 && brew link --overwrite node@22 || die "Install Node 22+ (https://nodejs.org), then re-run."
    elif have apt-get && ask "Node 22+ is missing. Install Node 22 from NodeSource (apt)?"; then
      { nodesource_repo && sudo apt-get install -y nodejs; } || die "Node 22 could not be installed from NodeSource (see above) — install Node 22+ (https://nodejs.org), then re-run."
    else die "Install Node 22+ (https://nodejs.org or https://github.com/Schniz/fnm), then re-run."; fi
    node_ok || die "Node is still not 22+ on PATH. Open a new shell and re-run."
  fi
  echo "   node $(node --version)"
  # The database driver may need compiling here (scripts/sqlite-driver.sh), so
  # make, a C++ compiler and Python — a fresh Ubuntu has none of them (found by
  # a clean-VM install, 2026-09-23). A Mac has them with the Xcode tools.
  if [ "$OS" = Linux ] && ! { have make && { have g++ || have c++; } && have python3; }; then
    if have apt-get && ask "Build tools are missing (make, a C++ compiler, Python) — Hatchabot's database driver may be compiled when it installs. Install them with apt (build-essential)?"; then
      sudo apt-get install -y build-essential python3
    else
      die "Install make, g++ and python3, then re-run. (Debian/Ubuntu: sudo apt-get install -y build-essential python3 · Fedora: sudo dnf install -y make gcc-c++ python3)"
    fi
  fi
  if [ -d "$DIR/.git" ]; then git -C "$DIR" fetch --tags --force --quiet origin
  else git clone --quiet "$REPO" "$DIR"; fi
  git -C "$DIR" rev-parse -q --verify "refs/tags/$TAG" >/dev/null || die "There is no release $TAG."
  local cur; cur="$(git -C "$DIR" describe --tags --exact-match 2>/dev/null || echo none)"
  if [ "$cur" != "$TAG" ]; then
    if [ -n "$(git -C "$DIR" status --porcelain)" ]; then
      echo; echo "   These files differ from the release:"; git -C "$DIR" status --porcelain | sed 's/^/     /'; echo
      die "$DIR has local changes, so it is still on $cur and will NOT be upgraded to $TAG.
  ?? is a file that is not the release's. Move it out:  mv -i $DIR/<file> ~/
  Any other is a file of the release that was edited.
    Keep the edits:     cd $DIR && git stash
    Discard the edits:  cd $DIR && git checkout -- .
Then re-run this installer. (Your .env, data/ and backups are untouched either way.)"
    fi
    git -C "$DIR" checkout --quiet "$TAG"
  fi
}

# Before an upgrade: a channel is remembered here; a version is upgrade.sh's to
# pin once that release is known to be there (HB-0428).
remember_named() { case "$CHANNEL" in v[0-9]*) ;; *) remember_channel "$TAG" ;; esac; }
case "$MODE" in
  bundle-existing)
    # A cut-off swap goes to upgrade.sh whatever else is true: it puts the previous
    # release back first. scripts/ goes first in a swap, so a cut just there has it
    # aside, and upgrade.sh is what must be run (HB-0430).
    if [ -f "$DIR/.swapping" ] && [ ! -e "$DIR/scripts" ] && [ -e "$DIR/.prev-release/scripts" ]; then
      { grep -vxF 'in scripts' "$DIR/.swapping" || [ $? = 1 ]; } > "$DIR/.swapping.tmp" && mv -f "$DIR/.swapping.tmp" "$DIR/.swapping"
      mv "$DIR/.prev-release/scripts" "$DIR/"
    fi
    if [ "$FINISH_BUNDLE" = 0 ]; then
      # A bundle install already here: an upgrade, with its own rollback.
      remember_named
      cd "$DIR"
      exec ./scripts/with-docker.sh ./scripts/upgrade.sh "$CHANNEL"
    fi
    echo "   the setup of the install in $DIR did not finish — finishing it now" ;;
  native-existing)
    # A clone that is already set up: an upgrade, with upgrade.sh's lock and
    # rollback. Checking out the release and installing in place had neither —
    # a failed npm ci left the install on a release it could not run (review,
    # 2026-10-09). A clone never set up, or whose setup did not finish, is a
    # first install (its .env is kept).
    if set_up; then
      remember_named
      cd "$DIR"
      [ -x scripts/with-docker.sh ] && exec ./scripts/with-docker.sh ./scripts/upgrade.sh "$CHANNEL"
      exec ./scripts/upgrade.sh "$CHANNEL"
    fi
    install_native ;;
  bundle)
    if [ -e "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then die "$DIR already exists and is not a Hatchabot install — move it aside (or set HATCHABOT_DIR), then re-run."; fi
    rmdir "$DIR" 2>/dev/null || true
    # Not `install_bundle || { …; install_native; }`: bash turns errexit off for
    # everything run inside a || list, so a failed checkout or apt install in
    # the fallback was ignored and setup went on with the wrong tree (audit, 2026-10-23).
    brc=0; install_bundle || brc=$?
    case "$brc" in
      0) ;;
      2) die "Could not download release $TAG's bundle, or what checks it, just now (no network?). Nothing was installed: re-run when the connection is back. (HATCHABOT_NATIVE=1 installs from source instead.)" ;;
      3) die "Could not put release $TAG's bundle on this machine: no room or no permission (above)${ROOM:+, with $ROOM at $NO_ROOM_AT}. Nothing was installed. Free about 1 GB there, or set HATCHABOT_DIR or TMPDIR to somewhere with room, then re-run." ;;
      *) MODE=native; echo "   using the native install instead"; install_native ;;
    esac ;;
  native) install_native ;;
esac
echo "   channel $CHANNEL → release $TAG ($( [ -f "$DIR/BUNDLE.json" ] && echo bundle || echo native ))"

# Remembered in data/, which git ignores: anywhere else in the install it
# would be an untracked change, and the next upgrade's "local changes?" check
# would refuse to move. A pinned version is remembered too — re-running stays
# pinned until told otherwise.
remember_channel "$TAG"

# ---- 3/3 set up ---------------------------------------------------------------------
say "3/3 Setting up"
cd "$DIR"
# A bundle carries its own Node: everything below (and the service) uses it.
[ -x .node/bin/node ] && export PATH="$DIR/.node/bin:$PATH"
# A release from before the docker-group wrapper has no with-docker.sh.
if [ -x scripts/with-docker.sh ]; then exec ./scripts/with-docker.sh ./scripts/setup-host.sh; fi
if [ "$VIA_SG" = 1 ]; then exec sg docker -c "PATH=$(printf '%q' "$PATH") ./scripts/setup-host.sh"; fi
exec ./scripts/setup-host.sh
}
main "$@"
