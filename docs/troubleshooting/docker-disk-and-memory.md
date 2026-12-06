# Troubleshooting: Docker, disk and memory

Covers: Docker, free disk space, the machine's memory and swap, agents' memory caps, and Status → Resources.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Docker, disk and memory

### `hatchabot doctor`: "Only N GB free — each agent volume grows; the image is ~2 GB"
- **Check:** `df -h` on the disk holding Docker and the backups.
- **Cause:** agent volumes, runtime images and nightly backup sets fill the disk.
- **Fix:** `docker system prune`; remove old backup sets; move backups to a NAS (`HATCHABOT_BACKUP_DIR`).
- **Fixed in:** —
- **Code:** `src/doctor.ts` — `diskFreeGb`

### `hatchabot doctor`: "Limits check …: N agents' swap limits had drifted (systemd reload) and were restored"
- **Check:** the doctor line; if it says "could NOT be restored", `hatchabot events <agent>` shows `runtime.swap_reassert_failed`.
- **Cause:** a systemd reload (a snap refresh, a package upgrade) resets a container's swap limit behind Docker's back.
- **Fix:** nothing when restored: the app checks every ten minutes. When it could not be restored, rebuild that agent.
- **Fixed in:** —
- **Code:** `src/doctor.ts` — `limitsCheckLine`

### After `enable-compressed-swap.sh --undo`, the machine's own zram swap is gone
- **Check:** `swapon --show` lists no `/dev/zram0`, though the machine had one before Hatchabot's compressed swap was set up (a distribution's zram-generator or zram-tools); `sudo blkid -p /dev/zram0` (once it is back) shows a label other than `hatchabot-zram`.
- **Cause:** before v2.171.0 `--undo` switched off and reset any `/dev/zram0` in use, not only the one its helper made, though zswap had been set up in front of the machine's own. Now it switches off only the one labelled `hatchabot-zram`, or, where the label cannot be read, one in zram mode that was not in use when the script first ran (`PREV_ZRAM0` in `/etc/hatchabot/compressed-swap.state`).
- **Fix:** start the machine's zram again: reboot, or restart its service (`sudo systemctl restart systemd-zram-setup@zram0` for zram-generator, `sudo systemctl restart zramswap` for zram-tools).
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/enable-compressed-swap.sh` — `ours_zram`, `undo`, `PREV_ZRAM0`

### The control plane stops by itself while an agent is stopped, restarting, or on a machine that is down
- **Check:** the service log ends with an uncaught stack overflow; it restarts and runs again.
- **Cause:** a call to a gateway that could not connect closed its socket in a loop until the stack ran out.
- **Fix:** upgrade.
- **Fixed in:** `v2.132.3`
- **Code:** `src/orchestrator/console/consoleAccess.ts` — `gatewayCallAs`, `settled`

### The service stops and restarts every few seconds while the docker command is missing ("docker unavailable" in its log)
- **Check:** `command -v docker` in the service's environment finds nothing (Docker was removed, or the service's PATH lost it), and the service log ends in an unhandled `docker unavailable: … ENOENT` error.
- **Cause:** the cached container lookup behind the home screen's poll kept a side chain with no failure handler. The poll caught its own error, but the side chain's copy went unhandled, and Node ends the process on that.
- **Fix:** upgrade; the failure is forgotten and reported to the caller only. Then reinstall Docker or put it back on the service's PATH (`hatchabot doctor` says which).
- **Fixed in:** `v2.171.0`
- **Code:** `src/providers/localDockerProvider.ts` — `info`

### The service restarts when an agent's sessions file holds something other than a list ("Cannot use 'in' operator" in its log)
- **Check:** the service log ends in an unhandled `TypeError: Cannot use 'in' operator to search for … in …`, it happens each time the home screen polls, and that agent's `sessions.json` (an agent with no SQLite session store) holds a bare number, string or `true`, not `{…}`.
- **Cause:** the Recent list's capture is started in the background, and it looked a conversation up in whatever the file held. Its failure had no handler, and Node ends the process on that. A few other background chains had the same gap: tidying `.env`, the check after an agent starts, re-checking a manager's doorman, telling members about a rename and clearing a derived image's build folder.
- **Fix:** upgrade; such a file is ignored, the agent's saved previews stay, and the others log the failure or try again next time. Then rebuild or restore that agent if its sessions file is damaged.
- **Fixed in:** `v2.172.0`
- **Code:** `src/orchestrator/conversation/recent.ts` — `RecentTracker`; `src/index.ts` — `syncEnvFile`

### The service restarts on a full disk, with "SQLITE_FULL" or "database or disk is full" at the end of its log
- **Check:** `df` shows the disk holding the database full, and the service log ends in an unhandled error from a database call, around an app install that failed or a timer (the paused-agent replies, the cron or manager checks).
- **Cause:** those background jobs read or wrote the database outside their `try`, or in the `catch` that recorded a failure. A database error then had no handler, and Node ends the process on that.
- **Fix:** upgrade, and free some space. Those jobs now log the failure (`app.pending_run_failed`, `cron.sweep_failed`, `ops.drift_check_failed`) and try again next time.
- **Fixed in:** `v2.172.0`
- **Code:** `src/orchestrator/apps/agentApps.ts` — `runPendingApp`; `src/orchestrator/usage/monthlyBudgets.ts` — `runPausedReplies`; `src/orchestrator/schedules/sweeps.ts` — `retargetCronSweep`, `quickCronRetarget`; `src/ops/opsDrift.ts` — `checkOpsDrift`

### Archive says "Couldn't confirm its runtime stopped" while its machine answers
- **Check:** `docker inspect -f '{{.State.Status}}' <container>` says `paused`.
- **Cause:** a paused container (paused by hand or by another tool) is frozen, not stopped: `docker stop` refuses it, and once unpaused it polls its bot again. Before v2.168.0 it counted as stopped, so an archive gave its bot to the pool while it could still answer.
- **Fix:** `docker unpause <container>`, then archive (or stop) the agent again.
- **Fixed in:** `v2.168.0`
- **Code:** `src/providers/localDockerProvider.ts` — `status`; `src/orchestrator/coordination/quiesce.ts` — `stopAndConfirm`

### A multi-line credential (a PEM key, pretty-printed JSON) shows in `ps` while an agent is built
- **Check:** during a build, `ps -ef | grep 'docker create'` shows `-e NAME=` followed by the value of an agent environment setting that spans several lines.
- **Cause:** an env file cannot hold a line break, so such values went on the docker command line, which every user of the machine can read.
- **Fix:** upgrade; such a value now goes as a bare `-e NAME` and the docker client reads it from its own environment. If the machine has other users, rotate a credential that was exposed this way.
- **Fixed in:** `v2.162.0` (#203)
- **Code:** `src/providers/localDockerProvider.ts` — `#withEnvFile`

### After clearing the peaks (or changing a memory cap) and a rebuild, an agent shows no cap hits although it is short of memory
- **Check:** Status → Resources shows 0 cap hits for the agent, while `docker exec <container> cat /sys/fs/cgroup/memory.events` shows a `max` count above 0; the peaks were cleared, or its cap changed, before a rebuild, start or wake.
- **Cause:** clearing kept the old container's count as the starting point, and the new container's count starts again from zero, so its hits were subtracted away until it passed the old one's total. v2.168.0 caught a count below the starting point; a new container that had already passed the old total when it was first read still showed only the hits beyond it.
- **Fix:** upgrade; the starting point remembers when its container started, and a count from a container that started later is shown whole. On older versions, clear the peaks again after the rebuild.
- **Fixed in:** `v2.168.0` (a count below the starting point), `v2.169.0` (any later container, by its start time)
- **Code:** `src/orchestrator/machines/resources.ts` — `capHitsSince`; `src/api/machine/machineRoutes.ts` — `'/v1/resources'`; `src/store/store.ts` — `rebaseMemoryCapHits`, `clearMemoryPeaks`; `src/providers/localDockerProvider.ts` — `stats`

### A mixed zram and disk-swap host grants compressed-swap allowances
- **Check:** the host has active zram and a plain swap file or partition while zswap is disabled.
- **Cause:** detecting any zram device qualified the whole host despite its uncompressed fallback.
- **Fix:** upgrade; the allowance is withheld and existing memory limits are reconciled. Disable plain disk swap or enable zswap if a compressed allowance is wanted.
- **Fixed in:** `v2.158.2` (#34)
- **Code:** `src/domain/swap.ts` — `parseSwapProbe`, `limitsDrift`

### Agents lost their swap allowance after an upgrade: "zswap's shrinker is on"
- **Check:** the agent's sheet or `hatchabot doctor` says "zswap's shrinker is on: it writes agents' cold memory on to … early", and `cat /sys/module/zswap/parameters/shrinker_enabled` prints `Y`.
- **Cause:** with the shrinker on, zswap writes cold compressed pages, such as an idle agent's memory with its keys, to the disk swap early. That makes it disk swap with a delay. Hatchabot used to count any zswap in front of a swap device as compressed swap.
- **Fix:** run `sudo scripts/enable-compressed-swap.sh`, which turns the shrinker off now and at every boot. Agents get their allowance back within ten minutes. For nothing on disk at all, use `--zram`.
- **Fixed in:** `v2.164.2`
- **Code:** `src/domain/swap.ts` — `parseSwapProbe`, `SWAP_PROBE_SCRIPT`; `scripts/enable-compressed-swap.sh`

### An old agent is missing from Status → Resources
- **Symptom:** an agent made before the rename is missing from Status → Resources and its machine's totals, and its cap hits stay after Clear.
- **Check:** its container is named agentclaw-<12 characters>.
- **Cause:** Resources read the container's name straight from the agent's runtime reference.
- **Fix:** upgrade; a rebuild does not rename the container.
- **Fixed in:** `v2.191.0` (HB-1117).
- **Code:** `src/orchestrator/machines/resources.ts` — `containerOf`, `fleet`, `clearPeaksOf`

### The doctor's limits check says none drifted while a runner is down
- **Symptom:** `hatchabot doctor` says "Limits check …: N agents checked, none drifted" while a runner is down. After upgrading it warns "…; the limits of N agents could not be read, so they were not checked" for agents that should have answered, and says "not checked now: N agents on a machine that is not answering (asleep or offline), N stopped agents with no container yet (made when it starts)" without a warning.
- **Check:** is the runner up, and does its Docker answer? "Could not be read" even when all of them are stopped means the machine answered but its Docker did not: try `docker info` there.
- **Cause:** agents whose limits could not be read were counted as checked.
- **Fix:** start the runner, or Docker on it; the app reads the limits again every ten minutes.
- **Fixed in:** `v2.191.0` (HB-1106).
- **Code:** `src/doctor.ts` — `limitsCheckLine`; `src/orchestrator/health/healthChecks.ts` — `createHealthChecks`; `src/providers/localDockerProvider.ts` — `memoryLimitsLive`

### enable-compressed-swap.sh --zram is refused, or ends with compressed swap not on
- **Symptom:** `Nothing changed: --zram needs every disk swap off, and /swapfile is on.`, or a run that ends `Compressed swap is not on (the line above says why), so there is nothing to set in Hatchabot yet: agents get no swap here.` with exit 1. Before 2.192.0, `--zram` beside a disk swap turned zswap off and Hatchabot gave agents no swap.
- **Check:** `cat /proc/swaps` lists a swap that is not `/dev/zram*`; `sudo scripts/enable-compressed-swap.sh --status`.
- **Cause:** zram turns zswap off, so a disk swap beside it is uncompressed, and Hatchabot gives agents no swap there.
- **Fix:** run it without `--zram` (zswap compresses in front of the disk swap), or `sudo swapoff <swap>`, take its line out of `/etc/fstab`, and run it again with `--zram`; for the second message, fix what the line above it says, or `sudo scripts/enable-compressed-swap.sh --undo`.
- **Fixed in:** `v2.192.0` (HB-1070).
- **Code:** `scripts/enable-compressed-swap.sh` — `enable`, `status`

### enable-compressed-swap.sh could not make zram0 again at a new size
- **Symptom:** `/dev/zram0 could not be switched off to make it again at <size> (above: it needs as much free memory as it holds), so nothing was changed.`, or `Error: /dev/zram0 is off: it was switched off to be made again at <size>, but it could not be reset …` or `… and that stopped part-way (above).`
- **Check:** `free -h` against `zramctl`; `cat /proc/swaps` (no /dev/zram0) and `cat /sys/block/zram0/disksize`.
- **Cause:** switching zram off reads every page it holds back into memory, and zram refuses a reset while something holds the device.
- **Fix:** for the first, stop an agent or two and run it again; for the others, `sudo swapon -p 100 /dev/zram0` puts it back as it was, or run the script again in a minute.
- **Fixed in:** `v2.192.0` (HB-1112).
- **Code:** `scripts/enable-compressed-swap.sh` — `enable`, `zram_reset`, `zram_left_off`

### --zram-size is refused, or zram0 is 4 KiB
- **Symptom:** `--zram-size takes a size such as 8G, 512M or 1.5G (K, M, G or T, counted in 1024s), or a number of bytes: "<size>" is not one, so nothing was changed.`; before 2.192.0, `zramctl` showed a 4K zram0 after `--zram-size 1.5G`, or every run at `8GiB` made zram0 again.
- **Check:** `zramctl` shows the device's size.
- **Cause:** the kernel reads a size such as `1.5G` as one byte; the script passed the size on as typed.
- **Fix:** upgrade, then run it again with the size; before upgrading, give a whole size (`2G`) or bytes.
- **Fixed in:** `v2.192.0` (HB-1112).
- **Code:** `scripts/enable-compressed-swap.sh` — `zram_bytes`

### enable-compressed-swap.sh --undo stopped part-way: zram0 could not be switched off or reset
- **Symptom:** `Error: --undo stopped part-way: the boot unit hatchabot-compressed-swap.service is gone, but /dev/zram0 could not be switched off …` or `… is off, but it could not be reset (above: something still holds it). …`
- **Check:** `cat /proc/swaps`; `cat /sys/block/zram0/disksize`.
- **Cause:** switching zram0 off needs as much free memory as it holds, and zram refuses a reset while something holds the device.
- **Fix:** free some memory (stop an agent or two), or wait a minute, then run `sudo scripts/enable-compressed-swap.sh --undo` again: it finishes a zram0 it made that is off but was never reset.
- **Fixed in:** `v2.192.0` (HB-1112).
- **Code:** `scripts/enable-compressed-swap.sh` — `undo`, `undo_left`, `ours_zram_off`, `zram_reset`

### After enable-compressed-swap.sh --undo the swap file a later run made is still there
- **Symptom:** after `--undo`, the `/swapfile` the script made, and its `/etc/fstab` line, are still there.
- **Check:** `grep swapfile /etc/fstab`.
- **Cause:** the state record kept only the first run's facts, so a swap file a later run made was not recorded.
- **Fix:** upgrade first; on a machine already undone, `sudo swapoff /swapfile`, take its line out of `/etc/fstab`, then `sudo rm /swapfile`.
- **Fixed in:** `v2.192.0` (HB-1113).
- **Code:** `scripts/enable-compressed-swap.sh` — `enable`, `undo`

### Resources counts an agent on a machine it moved off
- **Symptom:** Resources lists an agent under its previous machine as well as its own, that machine's totals include it, or the agent's peak memory and cap hits are higher than anything it did on its own machine.
- **Check:** on the previous machine, `docker ps -a` lists a container of the agent's name (a copy a move left there).
- **Cause:** Resources matched docker stats rows to agents by container name on every machine, so the copy on the old machine was read as the agent.
- **Fix:** upgrade: only the container on the agent's own machine is the agent. Before upgrading, once the agent runs on its new machine, remove the leftover container on the old one (`docker rm -f <name>` there) and clear the agent's peak and cap hits (the × by its peak in Resources).
- **Fixed in:** `v2.193.0` (HB-1259).
- **Code:** `src/orchestrator/machines/resources.ts` — `createResources`, `fleet`

### In zram mode, zswap is off after a reboot though a disk swap came back beside zram
- **Symptom:** on a machine set up with `sudo scripts/enable-compressed-swap.sh --zram`, after a reboot `swapon --show` lists a disk swap (a partition or a swap file) beside `/dev/zram0`, and `cat /sys/module/zswap/parameters/enabled` says `N`: what goes to that disk is not compressed.
- **Check:** `cat /proc/swaps` lists a swap that is not `/dev/zram…`, and `/etc/fstab` has its line; `journalctl -u hatchabot-compressed-swap` says nothing about it.
- **Cause:** in zram mode the boot helper turned zswap off every time, even when a disk swap came back through `/etc/fstab`: the state `--zram` itself refuses to set up.
- **Fix:** turn that swap off (`sudo swapoff <device>`) and take its line out of `/etc/fstab`, or put zswap in front of it instead: `sudo scripts/enable-compressed-swap.sh`, without `--zram`. Upgrading alone does not change the boot helper a setup made before 2.193.0 wrote: after upgrading, `scripts/enable-compressed-swap.sh --status` says `boot helper: … was written by another release of this script …` and gives the command that writes it again with the same settings. `sudo scripts/enable-compressed-swap.sh --zram` (with the `--zram-size` it gives), refused while the disk swap is on, still says `The boot helper is brought up to date; nothing else changed: …`. From then on the boot leaves zswap as it is when a disk swap is on beside zram, and says so in the journal: `zram: a disk swap is on beside zram (<device>), so zswap is left as it is …`, with the script's path in the fix (on a kernel with no zswap: `… and this kernel has no zswap to compress in front of it …`, and the one fix, turning that swap off).
- **Fixed in:** `v2.193.0` (HB-1459).
- **Code:** `scripts/enable-compressed-swap.sh` — `HELPER_BODY`, `SELF`, `SELF_Q`, `helper_state`, `again`, `status`
