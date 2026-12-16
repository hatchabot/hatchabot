#!/usr/bin/env bash
# Runs as the tenant on the disposable shared-host test VM.
set -eu -o pipefail
umask 077
saved="$HOME/.hb-owner-setup.json"
if [ ! -s "$saved" ]; then
  systemctl --user stop hatchabot
  # Keep both credentials before any restart or health probe can fail.
  if ! bash -ic 'hbt accounts create owner --host-owner --cli-token --json' > "$saved"; then
    rm -f "$saved"
    systemctl --user start hatchabot
    exit 1
  fi
fi
systemctl --user start hatchabot
curl --retry 20 --retry-connrefused --retry-delay 1 -fsS "$1/healthz" >/dev/null
cat "$saved"
