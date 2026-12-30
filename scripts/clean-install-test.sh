#!/usr/bin/env bash
# Install Hatchabot on a brand-new Linux machine, the way a stranger would, and
# check that everything a new owner does first works. Run it before promoting a
# release to stable, and now and then — it is the only test that starts from
# nothing (it found five first-run bugs the day it was written).
#
#   scripts/clean-install-test.sh                      # stable, then upgrade to latest
#   scripts/clean-install-test.sh --target vX.Y.Z      # fresh target; also upgrade from stable on Ubuntu 24.04
#   scripts/clean-install-test.sh --ai-source "Claude Max Setup Token"
#                                                      # …plus the full agent regression
#   scripts/clean-install-test.sh --channel latest --no-upgrade --keep
#   scripts/clean-install-test.sh --image ubuntu:22.04 --installer-url http://<this box>:8077/install.sh \
#       --bundle-base http://<this box>:8077 --channel v2.132.0-test --no-upgrade
#                                                      # a bundle built from a branch, served from here
#
# What it does, in a fresh Ubuntu 24.04 VM (LXD, on this machine):
#   1. the public one-liner from hatchabot.com on --channel (default stable),
#      answering its questions as a person would — including the log-out and
#      back in after Docker is installed;
#   2. `hatchabot doctor`; the first account, its recovery code, recovery with
#      it, and the sign-in page;
#   3. `hbt upgrade latest` (unless --no-upgrade) — the path every user updates by;
#   4. with --ai-source: that source's credential is copied into the VM (never
#      printed), and scripts/regress-autonomous.sh runs there — about eight
#      model turns on that source;
#   5. deletes the VM; --keep keeps it STOPPED (its qemu process exits),
#      --keep-running leaves it up. Logs stay in ~/hatchabot-clean-install/<time>/.
#
# Needs LXD (sudo snap install lxd && sudo lxd init --auto && sudo usermod -aG lxd $USER).
# On a machine that also runs Docker, the VM has no internet until Docker's
# firewall lets LXD's bridge through; when the VM has none, the script looks for
# why and says how to fix what it found.
set -uo pipefail
TARGET=""; ACCOUNT_ONLY=0; CHANNEL=stable; UPGRADE=1; KEEP=0; AI_SOURCE=""; IMAGE=ubuntu:24.04; BUNDLE_BASE=""; UPGRADE_TO=latest
INSTALLER_URL="https://hatchabot.com/install.sh"
while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="$2"; shift 2 ;;
    --upgrade-account-only) ACCOUNT_ONLY=1; shift ;;
    --channel) CHANNEL="$2"; shift 2 ;;
    --no-upgrade) UPGRADE=0; shift ;;
    --keep) KEEP=1; shift ;;
    --keep-running) KEEP=1; KEEP_RUNNING=1; shift ;;   # leave the VM up afterwards (stop it by hand when done)
    --ai-source) AI_SOURCE="$2"; shift 2 ;;
    --installer-url) INSTALLER_URL="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;               # e.g. ubuntu:22.04 (glibc 2.35: the oldest the bundle supports)
    --bundle-base) BUNDLE_BASE="$2"; shift 2 ;;   # where the installer takes bundles from (HATCHABOT_BUNDLE_BASE)
    --upgrade-to) UPGRADE_TO="$2"; shift 2 ;;     # what `hbt upgrade` is asked for (default latest)
    -h|--help) sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option $1 (see --help)"; exit 2 ;;
  esac
done

PATHS=""
if [ -n "$TARGET" ]; then
  [[ "$TARGET" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.+-][0-9A-Za-z.-]+)?$ ]] || { echo "Expected a release tag"; exit 2; }
  [ "${KEEP_RUNNING:-0}" != 1 ] || { echo "A target run must verify VM cleanup"; exit 2; }
  PATHS="fresh $TARGET on $IMAGE"
  if [ "$IMAGE" = ubuntu:24.04 ]; then
    # Finish and remove the upgrade VM before starting the fresh-target VM.
    bash "$0" --channel stable --upgrade-to "$TARGET" --upgrade-account-only --image "$IMAGE" \
      --installer-url "$INSTALLER_URL" --bundle-base "$BUNDLE_BASE" || exit 1
    PATHS="$PATHS, stable to $TARGET on $IMAGE"
  fi
  INSTALLER_URL="https://raw.githubusercontent.com/hatchabot/hatchabot/$TARGET/install.sh"
  CHANNEL="$TARGET"; UPGRADE=0
fi

REPO="$(cd "$(dirname "$0")/.." && pwd)"
# Several run side by side (one per image, started in the same second by
# `live.mjs run-due`): the process id keeps their VMs and their logs apart.
# A shared log folder let one read another's upgrade.log mid-write (2026-10-27).
VM="hb-clean-$(date +%m%d%H%M%S)-$$"
OUT="$HOME/hatchabot-clean-install/$(date +%Y-%m-%d-%H%M%S)-$$"
mkdir -p "$OUT"; chmod 700 "$OUT"
STARTED="$(date '+%Y-%m-%d %H:%M:%S')"
PASS=0; FAIL=0; RESULTS=(); VM_STARTED=0; VM_LOG_SAVED=0
ok()  { PASS=$((PASS + 1)); RESULTS+=("✓ $1"); echo "✓ $1"; }
# Whatever just failed, a VM that has stopped is the failure, not that step (HB-0381).
bad() {
  vm_stopped && vm_failed "the VM stopped by itself"
  FAIL=$((FAIL + 1)); RESULTS+=("✗ $1"); echo "✗ $1"
}

# lxc, whether or not this shell already has the lxd group.
# Quoted for any sh: sg gives its command to /bin/sh, which reads bash's own $'…'
# (what printf %q makes of a word of several lines) as something else (HB-2252).
L() { if id -nG | grep -qw lxd; then lxc "$@"; else local w c=lxc q="'"; for w; do c+=" '${w//$q/$q\\$q$q}'"; done; sg lxd -c "$c"; fi; }
vm() { L exec "$VM" -- su - ubuntu -c "$1"; }       # as the new user, a fresh login each time
vmi() { vm "bash -ic $(printf '%q' "$1") 2>&1" | grep -vE '^bash: (cannot set terminal|no job control)'; }  # …with ~/.bashrc
# lxc with a time limit and no input: under load a client can sit for minutes.
Lt() { local t="$1"; shift; timeout "$t" bash -c "$(declare -f L); L $(printf '%q ' "$@")" </dev/null; }

# Has the VM stopped? Only when LXD says so: an LXD too busy to answer is not a stopped VM.
vm_stopped() {
  [ "$VM_STARTED" = 1 ] || return 1
  local s; s="$(Lt 30 info "$VM" 2>/dev/null)" || return 1
  grep -qiE '^Status: *(STOPPED|ERROR)' <<<"$s"
}
machine_load() { echo "this machine's load average now: $(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null || echo unknown), on $(nproc 2>/dev/null || echo '?') CPUs"; }
# LXD's record of the VM, while the VM is still there to ask about.
save_vm_log() {
  VM_LOG_SAVED=1
  { Lt 30 info "$VM" --show-log; echo "--- LXD's own log, lines naming $VM"; timeout 30 journalctl -u snap.lxd.daemon --since "$STARTED" --no-pager 2>/dev/null | grep -F "$VM"; } >"$OUT/vm-stopped.log" 2>&1
}
# The VM or the machine let this run down, not the install: say so and end it.
# Why VMs stop by themselves is not known yet (HB-0381), so this gives what there
# is to go on and names no cause.
vm_failed() {
  FAIL=$((FAIL + 1)); RESULTS+=("✗ $1"); echo "✗ $1 — a failure of the VM or this machine, not of the install"
  echo "  $(machine_load)"
  save_vm_log
  echo "  LXD's log: journalctl -u snap.lxd.daemon | grep 'Instance stopped' (what could be read of it for this VM: $OUT/vm-stopped.log)"
  exit 1
}
no_answer() {
  echo "  LXD did not answer when asked about the VM's network, so nothing was found out about it: the VM or this machine, not the install."
  echo "  $(machine_load)"
}
# Why the VM has no internet, from what can be found. Docker's firewall only when
# that is what was found: this message used to blame it for any failed ping.
net_why() {
  local route gw fw chain asked
  # Each question to the VM says it got there: an LXD too busy to answer, or a
  # time limit, gives nothing, and that is no finding about the VM's network.
  if ! route="$(Lt 20 exec "$VM" -- sh -c 'echo asked; ip route show default 2>/dev/null' 2>/dev/null)" || ! grep -qx asked <<<"$route"; then
    no_answer; return
  fi
  route="$(grep -m1 '^default' <<<"$route" || true)"
  if [ -z "$route" ]; then
    echo "  It has no default route: its network did not come up. That is the VM or this machine, not the install."
    echo "  $(machine_load)"; return
  fi
  gw="$(sed -n 's/^default via \([^ ]*\).*/\1/p' <<<"$route")"
  if [ -n "$gw" ]; then
    asked="$(Lt 20 exec "$VM" -- sh -c "echo asked; timeout 8 ping -c1 -W5 $gw >/dev/null 2>&1 || echo no-reply" 2>/dev/null)" || asked=""
    grep -qx asked <<<"$asked" || { no_answer; return; }
    if grep -qx no-reply <<<"$asked"; then
      echo "  It cannot reach LXD's bridge ($gw): the VM's network or LXD, not the install."
      echo "  $(machine_load)"; return
    fi
  fi
  if ! timeout 8 ping -c1 -W5 1.1.1.1 >/dev/null 2>&1; then
    echo "  This machine cannot reach the internet either: the machine's connection, not the VM's."; return
  fi
  # The firewall is root's to read, and sudo -n never asks.
  if ! fw="$(sudo -n iptables -S FORWARD 2>/dev/null)"; then
    echo "  It reaches LXD's bridge and this machine is online, so something between them drops it."
    echo "  This machine's firewall could not be read without a password. On a machine that runs Docker, look with:"
    echo "    sudo iptables -S DOCKER-USER; sudo iptables -S FORWARD    (Docker's firewall: FORWARD's policy is DROP and neither names lxdbr0)"
    return
  fi
  if chain="$(sudo -n iptables -S DOCKER-USER 2>/dev/null)" && grep -q '^-P FORWARD DROP' <<<"$fw" && ! grep -q lxdbr0 <<<"$fw$chain"; then
    echo "  Docker's firewall is dropping LXD's bridge (FORWARD's policy is DROP and no rule names lxdbr0). Once per boot:"
    echo "    sudo iptables -I DOCKER-USER -i lxdbr0 -j ACCEPT"
    echo "    sudo iptables -I DOCKER-USER -o lxdbr0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT"
    return
  fi
  echo "  It reaches LXD's bridge and this machine is online, and Docker's firewall is not what drops it (sudo iptables -S shows the rules)."
}

command -v lxc >/dev/null || { echo "LXD is not installed. sudo snap install lxd && sudo lxd init --auto && sudo usermod -aG lxd \$USER"; exit 2; }
cleanup() {
  [ "$VM_STARTED" = 1 ] || return 0
  if [ "${KEEP_RUNNING:-0}" = 1 ]; then echo "kept RUNNING: $VM"; return 0; fi
  if [ "$VM_LOG_SAVED" = 0 ] && vm_stopped; then save_vm_log; echo "the VM had stopped by itself: $OUT/vm-stopped.log"; fi
  local listing
  if [ "$KEEP" = 0 ] && Lt 120 delete "$VM" --force &&
     listing=$(Lt 30 list "$VM" --format csv -c n) && ! grep -Fxq "$VM" <<<"$listing"; then
    echo "deleted $VM"
  elif Lt 120 stop "$VM" --force || vm_stopped; then
    if ! Lt 30 info "$VM" | grep -qiE '^Status: *STOPPED$'; then echo "Cannot confirm $VM stopped" >&2; return 1; fi
    echo "kept, stopped: $VM"
  else
    echo "Cannot delete or confirm a stop for $VM" >&2
    return 1
  fi
  VM_STARTED=0
}
trap 'rc=$?; cleanup || rc=1; exit "$rc"' EXIT

echo "Clean install test — $VM, channel $CHANNEL, logs in $OUT"
echo
# No input and a time limit: run from a background job, the lxc client once sat
# for 15 minutes after the VM was already up.
# images:<distro>/<release>[/<variant>] without an architecture: LXD may pick
# one this machine cannot run ("Requested architecture isn't supported",
# Debian 12 on an arm64 host, 2026-10-08) — name this machine's.
case "$IMAGE" in images:*)
  if ! printf '%s' "$IMAGE" | grep -qE '/(amd64|arm64)$'; then
    case "$(uname -m)" in aarch64|arm64) IMAGE="$IMAGE/arm64" ;; x86_64) IMAGE="$IMAGE/amd64" ;; esac
  fi ;;
esac
# The Debian 12 image is made here once from Debian's own (LXD's server has
# none for arm64): say how when it is missing.
case "$IMAGE" in hb-debian-*)
  L image info "$IMAGE" >/dev/null 2>&1 </dev/null || { bad "no local image $IMAGE — make it once with scripts/make-debian-test-image.sh"; exit 1; } ;;
esac
timeout 600 bash -c "$(declare -f L); L launch $IMAGE $VM --vm -c limits.cpu=4 -c limits.memory=8GiB -d root,size=40GiB" </dev/null >"$OUT/launch.log" 2>&1 \
  || { bad "launch a fresh $IMAGE VM ($(tail -1 "$OUT/launch.log"))"; exit 1; }
VM_STARTED=1
machine_load >"$OUT/load.log"
# Wait for cloud-init where the image has it (Ubuntu's, debian/12/cloud); a
# plain image has none and is ready once it answers. One command asks both: a
# failed "has it cloud-init?" could mean the VM's agent was not up yet, and the
# next answer then ended the wait with cloud-init still at work (HB-0381).
READY=0; ANSWERED=0; WAITING="its agent never answered"
WAIT_FROM=$SECONDS
# How long it really took: a busy machine's lxc can take its whole time limit on every try.
waited() { local s=$((SECONDS - WAIT_FROM)); if [ "$s" -lt 120 ]; then echo "$s seconds"; else echo "$((s / 60)) minutes"; fi; }
for _ in $(seq 1 60); do
  P="$(Lt 30 exec "$VM" -- sh -c 'if command -v cloud-init >/dev/null 2>&1; then echo "cloud-init $(cloud-init status 2>/dev/null)"; else echo "no cloud-init"; fi' 2>/dev/null)"
  case "$P" in
    "no cloud-init"|"cloud-init "*done*|"cloud-init "*disabled*) READY=1; break ;;
    # It has finished and will not change. Whether the VM is usable, the next steps show.
    "cloud-init "*error*) READY=1; echo "  $P: going on"; break ;;
    "cloud-init "*) ANSWERED=1; WAITING="$P" ;;
    *) [ "$ANSWERED" = 0 ] || WAITING="its agent stopped answering"; vm_stopped && vm_failed "the VM stopped by itself" ;;
  esac
  sleep 5
done
[ "$READY" = 1 ] || vm_failed "the VM was not ready after 60 tries, $(waited) ($WAITING)"
ok "fresh $IMAGE VM ($(L exec "$VM" -- uname -m), $(L exec "$VM" -- getconf GNU_LIBC_VERSION))"

# A network can come up a little after boot, more so on a busy machine: 24 tries
# before calling it absent, two minutes at the least and longer when pings are dropped.
ONLINE=0; WAIT_FROM=$SECONDS
for _ in $(seq 1 24); do
  Lt 20 exec "$VM" -- sh -c 'timeout 8 ping -c1 -W5 1.1.1.1 >/dev/null 2>&1' 2>/dev/null && { ONLINE=1; break; }
  vm_stopped && vm_failed "the VM stopped by itself"
  sleep 5
done
if [ "$ONLINE" = 0 ]; then
  bad "the VM has no internet (24 pings, $(waited))"
  net_why
  exit 1
fi
# What the image already has (Ubuntu's cloud image ships git), so "gained" means gained.
BEFORE="$(L exec "$VM" -- sh -c 'for t in node git gcc; do command -v $t >/dev/null && echo $t; done' 2>/dev/null | tr '\n' ' ')"
L exec "$VM" -- sh -c 'DEBIAN_FRONTEND=noninteractive apt-get -qq update && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y expect curl sudo' >"$OUT/expect.log" 2>&1
# The person installing: Ubuntu's image has an "ubuntu" user with sudo; Debian's
# has none, so make the same one (--image images:debian/12, 2026-10-08).
L exec "$VM" -- sh -c 'id ubuntu >/dev/null 2>&1 || { useradd -m -s /bin/bash -G sudo ubuntu && echo "ubuntu ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-ubuntu && chmod 440 /etc/sudoers.d/90-ubuntu; }' >>"$OUT/expect.log" 2>&1

# ---- 1. the installer, answered like a person ----------------------------------
cat >"$OUT/install.exp" <<EOF
# yes to each offer, Enter for the default sign-in
set timeout 1800
spawn bash -lc {HATCHABOT_CHANNEL=$CHANNEL ${BUNDLE_BASE:+HATCHABOT_BUNDLE_BASE=$BUNDLE_BASE} bash -c "\$(curl -fsSL $INSTALLER_URL)"}
expect {
  -re {\[y/N\] \$}      { send "y\r"; exp_continue }
  -re {Choose \[1\]: \$} { send "\r"; exp_continue }
  eof
}
catch wait result
exit [lindex \$result 3]
EOF
L file push "$OUT/install.exp" "$VM/home/ubuntu/install.exp" --uid 1000 --gid 1000 >/dev/null
INSTALLED=0
# A person re-runs after "log out and back in"; each run here is a fresh login.
for run in 1 2 3; do
  if vm 'expect ~/install.exp' >"$OUT/install-$run.log" 2>&1 && vm 'systemctl --user is-active hatchabot' 2>/dev/null | grep -q '^active'; then INSTALLED=$run; break; fi
  grep -q "Log out and back in" "$OUT/install-$run.log" || break
done
if [ "$INSTALLED" = 0 ]; then
  bad "install from $INSTALLER_URL — see $OUT/install-*.log"
  sed 's/\r//g' "$OUT"/install-*.log | grep -E '✗|ERR!|error' | tail -5 | sed 's/^/    /'
  exit 1
fi
ok "installed from $INSTALLER_URL ($INSTALLED run$([ "$INSTALLED" = 1 ] || echo s), the questions answered as a person would)"
# One prerequisite: a bundle install brings its own Node — none from the system.
if vm 'test -f ~/hatchabot/BUNDLE.json'; then
  ok "bundle install: $(vm 'cat ~/hatchabot/BUNDLE.json' | grep -oE '"platform":"[^"]+"|"node":"[^"]+"' | tr '\n' ' ')"
  # Docker's own packages recommend git, so on an image without it (Debian's)
  # the Docker step brings it: count only what came in another apt run
  # (/var/log/apt/history.log names each run's command, 2026-10-09).
  FROM_DOCKER="$(L exec "$VM" -- sh -c "awk '/^Commandline:/{d=/docker-ce/} /^Install:/&&d' /var/log/apt/history.log 2>/dev/null" </dev/null)"
  GAINED=""; for t in node git gcc; do case " $BEFORE " in *" $t "*) ;; *) vm "command -v $t" >/dev/null 2>&1 && ! printf '%s' "$FROM_DOCKER" | grep -qE "[ ,]$t:" && GAINED="$GAINED $t" ;; esac; done
  [ -z "$GAINED" ] && ok "the system gained no Node, git or compiler (had: ${BEFORE:-none})" || bad "the system gained:$GAINED"
fi
grep -q "Open Hatchabot:" "$OUT/install-$INSTALLED.log" && ok "it ends with the link: $(sed 's/\r//g' "$OUT/install-$INSTALLED.log" | grep -oE 'Open Hatchabot: +[^ ]+' | sed -n 1p | sed 's/#setup=.*/#setup=…/')" || bad "no link at the end of the install"
QS=$(sed 's/\r//g' "$OUT"/install-*.log | grep -c '\[y/N\] y')
[ "$QS" -ge 1 ] && ok "its questions were visible ($QS answered)" || bad "no question was visible to answer"

# ---- 2. what a new owner does first ----------------------------------------------
vmi 'hatchabot doctor' >"$OUT/doctor.log"
grep -q "^All good" "$OUT/doctor.log" && ok "hatchabot doctor: $(grep '^All good' "$OUT/doctor.log")" || bad "hatchabot doctor — $(grep '^✗' "$OUT/doctor.log" | sed -n 1,2p | tr '\n' ' ')"
vmi 'hbt help | sed -n 1p' | grep -q 'hbt is the same command' && ok "hatchabot and hbt are on the PATH" || bad "hbt is not on the PATH"
# The release doctor says is running: "Release vX", "Running vX, but the stable
# channel names vY", or, once a version was named (`hbt upgrade vY`, --channel vY),
# "Pinned to vY: …" or "Pinned to vY (running vX): …" (HB-0404). With a pin, the one
# running when it names one: a pin on vY while vX runs is not a run on vY. The whole
# tag: cut at the suffix, a run of v2.132.0-test read as a pass on v2.132.0.
ver() {
  sed -nE -e 's/.*Pinned to [^ ]+ \(running (v[0-9][0-9A-Za-z.+-]*)\).*/\1/p' \
    -e 's/.*Pinned to (v[0-9][0-9A-Za-z.+-]*):.*/\1/p' \
    -e 's/.*(Release|Running) (v[0-9][0-9A-Za-z.+-]*).*/\2/p' | sed -n 1p
}
REL=$(ver <"$OUT/doctor.log")
# Stable is a published three-component release. At equal core versions a
# stable release cannot upgrade to its own prerelease or build metadata.
older_stable() {
  [[ "$1" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  local core=${2%%[-+]*}
  [ "$1" != "$core" ] && [ "$(printf '%s\n' "$1" "$core" | sort -V | sed -n 1p)" = "$1" ]
}
if [ "$ACCOUNT_ONLY" = 1 ] && ! older_stable "$REL" "$UPGRADE_TO"; then
  bad "stable reports ${REL:-no version}; cannot verify a version change to $UPGRADE_TO"
  exit 1
fi
if [ -n "$TARGET" ] && [ "$REL" != "$TARGET" ]; then bad "expected fresh $TARGET, doctor reports ${REL:-unknown}"; exit 1; fi
serving() {
  [ -n "$1" ] && [ "$(sed -nE 's/^✓ Control plane answering at [^ ]+ \((v[^ )]+)\)$/\1/p' "$2")" = "$1" ]
}
serving "$REL" "$OUT/doctor.log" || { bad "listener does not report installed release ${REL:-unknown}"; exit 1; }

installed_units() {
  vm 'set -e
    for unit in hatchabot.service hatchabot-backup.timer; do
      systemctl --user is-enabled --quiet "$unit"
      systemctl --user is-active --quiet "$unit"
    done
    mark=$(mktemp)
    trap "rm -f $mark" EXIT
    systemctl --user start hatchabot-backup.service
    test "$(systemctl --user show hatchabot-backup.service -p Result --value)" = success
    setdir="$HOME/hatchabot-backups/$(date +%F)"
    test -s "$setdir/hatchabot.sqlite" && test "$setdir/hatchabot.sqlite" -nt "$mark" &&
      test "$setdir/backup-status.json" -nt "$mark" && grep -Eq "\"state\"[[:space:]]*:[[:space:]]*\"complete\"" "$setdir/backup-status.json"' &&
    ok "installed service and timer active, backup unit produced a fresh complete registry backup" ||
    bad "installed units or their backup output failed"
}
installed_units

cat >"$OUT/firstrun.sh" <<'EOF'
#!/usr/bin/env bash
B=http://localhost:8080
# A bundle install has no system Node: use its own.
command -v node >/dev/null || PATH="$HOME/hatchabot/.node/bin:$PATH"
j() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const v=JSON.parse(s);console.log(String(($1)(v)??''))}catch(e){console.log('')}})"; }
# The owner's session cookie: in the home folder, readable by no one else (HB-0042).
umask 077; CK="$HOME/.hb-cookies"
t() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1"; exit 1; fi; }
owner_session() {
  local who
  who=$(curl -fsS -b "$CK" "$B/v1/local-accounts/me" | j 'v=>v.hostOwner===true && v.id') || exit 1
  t "the session belongs to the original host owner" "$who" "$OWNER"
}
login() {
  rm -f "$CK"
  curl -s -c "$CK" -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -d "{\"username\":\"owner\",\"password\":\"$1\"}" "$B/v1/login"
}
if [ "$1" = after-upgrade ]; then
  CODE=$(cat "$HOME/.hb-recovery") || exit 1
  rm -f "$HOME/.hb-recovery"
  OWNER=$(cat "$HOME/.hb-owner") && [ -n "$OWNER" ] || exit 1
  t "the stable owner can sign in after upgrading" "$(login first-password-here)" "200"
  owner_session
  echo 'DONE migrated-login'

else
  t "sign-in defaults to per-person accounts, first account not made yet" "$(curl -s $B/v1/config | j 'v=>v.authMode+"/"+v.needsSetup')" "accounts/true"
  R=$(curl -s -c "$CK" -H 'content-type: application/json' -d '{"username":"owner","password":"first-password-here"}' $B/v1/local-accounts/bootstrap)
  CODE=$(echo "$R" | j 'v=>v.recoveryCode')
  t "the first account is the host owner" "$(echo "$R" | j 'v=>v.hostOwner')" "true"
  t "and comes with a recovery code" "$(echo "$CODE" | grep -cE '^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$')" "1"
  t "a second first-account is refused" "$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -d '{"username":"x","password":"another-password"}' $B/v1/local-accounts/bootstrap)" "403"
  OWNER=$(echo "$R" | j 'v=>v.id')
  [ -n "$OWNER" ] || exit 1
  owner_session
  printf '%s' "$OWNER" > "$HOME/.hb-owner"
  echo 'DONE bootstrap'
  if [ "$1" = before-upgrade ]; then printf '%s' "$CODE" > "$HOME/.hb-recovery"; exit $?; fi
fi
t "the recovery code sets a new password" "$(curl -s -H 'content-type: application/json' -d "{\"username\":\"owner\",\"code\":\"$CODE\",\"password\":\"second-password-here\"}" $B/v1/local-accounts/recover-with-code | j 'v=>v.ok&&!!v.recoveryCode')" "true"
t "the old password stops working" "$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -d '{"username":"owner","password":"first-password-here"}' $B/v1/login)" "401"
t "the new one works" "$(login second-password-here)" "200"
owner_session
t "a used code is spent" "$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -d "{\"username\":\"owner\",\"code\":\"$CODE\",\"password\":\"third-password-here\"}" $B/v1/local-accounts/recover-with-code)" "401"
t "the sign-in page offers the recovery code" "$(curl -s $B/ | grep -q 'Use a recovery code' && echo yes)" "yes"
echo 'DONE recovery'
EOF
L file push "$OUT/firstrun.sh" "$VM/home/ubuntu/firstrun.sh" --uid 1000 --gid 1000 --mode 0755 >/dev/null
owner_checks() {
  local report line
  local rc=0 phases
  report=$(vm "./firstrun.sh $1") || rc=$?
  case "$1" in fresh) phases="bootstrap recovery" ;; before-upgrade) phases=bootstrap ;; after-upgrade) phases="migrated-login recovery" ;; esac
  for phase in $phases; do
    grep -Fxq "DONE $phase" <<<"$report" || bad "missing first-owner phase $phase ($1)"
  done
  [ "$rc" = 0 ] || bad "could not complete first-owner checks ($1)"
  if ! grep -qE '^(PASS|FAIL) ' <<<"$report"; then bad "no first-owner results ($1)"; return; fi
  while IFS= read -r line; do
    case "$line" in PASS*) ok "${line#PASS }" ;; FAIL*) bad "${line#FAIL }" ;; esac
  done <<<"$report"
}
if [ "$UPGRADE" = 1 ]; then owner_checks before-upgrade; else owner_checks fresh; fi

# ---- 3. the upgrade every user will run -----------------------------------------
if [ "$UPGRADE" = 1 ]; then
  vmi "${BUNDLE_BASE:+HATCHABOT_BUNDLE_BASE=$BUNDLE_BASE }hbt upgrade $UPGRADE_TO" >"$OUT/upgrade.log"
  # The service restarts at the end of the upgrade: asked at once it can still
  # be "activating" (Debian 12, the v2.160.3 run). Give it a minute.
  STATE=""
  for _ in $(seq 1 30); do STATE="$(vm 'systemctl --user is-active hatchabot' | tr -d '\r')"; [ "$STATE" = active ] && break; sleep 2; done
  vmi 'hatchabot doctor' >"$OUT/upgraded-doctor.log"
  NOW=$(ver <"$OUT/upgraded-doctor.log")
  if ! serving "$NOW" "$OUT/upgraded-doctor.log"; then bad "listener does not report upgraded release ${NOW:-unknown}"; exit 1; fi
  if grep -qE "Now on|Already on" "$OUT/upgrade.log" && [ "$STATE" = active ]; then
    ok "hbt upgrade $UPGRADE_TO: $REL → $NOW"; REL="$NOW"
    if [[ "$UPGRADE_TO" == v* ]] && [ "$REL" != "$UPGRADE_TO" ]; then bad "expected upgraded $UPGRADE_TO, doctor reports ${REL:-unknown}"; exit 1; fi
    installed_units
    owner_checks after-upgrade
  else
    bad "hbt upgrade $UPGRADE_TO — service ${STATE:-not answering}; $(grep -v '^\s*$' "$OUT/upgrade.log" | tail -2 | tr '\n' ' ')"
  fi
fi

# ---- 4. the full agent regression, on a real AI source ---------------------------
if [ -n "$AI_SOURCE" ]; then
  TOK=$(sed -n 's/^HATCHABOT_TOKEN=//p' "$HOME/.config/hatchabot/env" 2>/dev/null | tail -1)
  URL=$(sed -n 's/^HATCHABOT_URL=//p' "$HOME/.config/hatchabot/env" 2>/dev/null | tail -1); URL="${URL:-http://127.0.0.1:8080}"
  CRED="$OUT/.cred"; umask 077
  PID=$(curl -s -H "authorization: Bearer $TOK" "$URL/v1/ai-profiles" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const r=JSON.parse(s);const p=r.find(p=>p.id==='$AI_SOURCE'||p.name==='$AI_SOURCE');console.log(p?p.id+' '+p.kind+' '+p.vendor+' '+p.model:'')})")
  if [ -z "$PID" ]; then bad "no AI source \"$AI_SOURCE\" on this machine (hbt sources)"; else
    set -- $PID
    curl -s -H "authorization: Bearer $TOK" "$URL/v1/ai-profiles/$1/credential" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const v=JSON.parse(s);if(v.credential)process.stdout.write(v.credential)})" >"$CRED"
    KIND=$2; VENDOR=$3; MODEL=$4
    L file push "$CRED" "$VM/home/ubuntu/.cred" --uid 1000 --gid 1000 --mode 0600 >/dev/null; rm -f "$CRED"
    cat >"$OUT/aisetup.sh" <<EOF
#!/usr/bin/env bash
B=http://localhost:8080
# The bundle install puts no Node on the system (step 1 checks it): Hatchabot's own.
NODE="\$HOME/hatchabot/.node/bin/node"; [ -x "\$NODE" ] || NODE=node
# The session cookie and the body holding the test credential: in the home
# folder, readable by no one else, never world-readable /tmp (HB-0042).
umask 077; CK="\$HOME/.hb-cookies"; BODY="\$HOME/.hb-source.json"
curl -s -c "\$CK" -o /dev/null -H 'content-type: application/json' -d '{"username":"owner","password":"second-password-here"}' \$B/v1/login
\$NODE -e 'const fs=require("fs");const c=fs.readFileSync(process.env.HOME+"/.cred","utf8").trim();const sub="$KIND"==="subscription";process.stdout.write(JSON.stringify(Object.assign({kind:sub?"subscription":"api_key",name:"Test source",vendor:"$VENDOR",model:"$MODEL"},sub?{oauthToken:c}:{apiKey:c})))' > "\$BODY"
curl -s -b "\$CK" -H 'content-type: application/json' --data @"\$BODY" \$B/v1/ai-profiles >/dev/null
rm -f "\$BODY" ~/.cred
T=\$(curl -s -b "\$CK" -H 'content-type: application/json' -d '{"label":"clean-install-test"}' \$B/v1/cli-tokens | \$NODE -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).token))")
rm -f "\$CK"
[ -n "\$T" ] || { echo "aisetup: no CLI token" >&2; exit 1; }
bash -ic "hatchabot login --token \$T" >/dev/null 2>&1
EOF
    L file push "$OUT/aisetup.sh" "$VM/home/ubuntu/aisetup.sh" --uid 1000 --gid 1000 --mode 0700 >/dev/null
    vm ./aisetup.sh >/dev/null 2>&1
    # The regression as it shipped in the release under test, not this checkout's copy.
    vmi 'HATCHABOT_CLI=hbt ~/hatchabot/scripts/regress-autonomous.sh' >"$OUT/regression.log"
    SUM=$(grep -E '^── [0-9]+ passed' "$OUT/regression.log")
    grep -qE '^── [0-9]+ passed, 0 failed' "$OUT/regression.log" && ok "autonomous-agent regression: ${SUM//─/}" \
      || { bad "autonomous-agent regression: ${SUM:-did not finish} — $(grep -E '^(✗|▸.*FAILED)' "$OUT/regression.log" | sed -n 1,2p | tr '\n' ' ')"
           vm 'journalctl --user -u hatchabot -n 200 --no-pager' >"$OUT/service.log" 2>&1; }
  fi
elif [ "$ACCOUNT_ONLY" = 0 ]; then
  # live.mjs records a run that says this as a skip: no agent answered on this machine.
  echo "SKIP: step 4 did not run (no --ai-source), so no agent was made on this install. Not a pass."
fi

# A step that prints nothing when the VM has gone counts nothing either.
vm_stopped && vm_failed "the VM stopped by itself"

trap - EXIT
cleanup || exit 1
# live.mjs reads this line: the version here is the one the run ended on (HB-0378).
echo
[ "$FAIL" != 0 ] || [ -z "$PATHS" ] || echo "Install paths: $PATHS"
machine_load >>"$OUT/load.log"; tail -1 "$OUT/load.log"
echo "── $PASS passed, $FAIL failed · ${REL:-release unknown} · logs: $OUT ──"
printf '%s\n' "${RESULTS[@]}" >"$OUT/summary.txt"
[ "$FAIL" = 0 ]
