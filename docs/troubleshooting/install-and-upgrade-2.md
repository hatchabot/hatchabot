# Troubleshooting: Install and upgrade (part 2 of 3)

Covers: installing, upgrading and rolling back Hatchabot, `hatchabot doctor`, the service and its `.env`, the setup guide, and uninstalling.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file. This area is in 3 parts: [part 1](install-and-upgrade-1.md), part 2, [part 3](install-and-upgrade-3.md).

### On a full disk the channel timer runs a failing release again every ten minutes, and never sets it aside
- **Check:** `journalctl --user -u hatchabot-follow-channel` (or `-u hatchabot-follow-latest`): a tick ends right after "failed and was rolled back" (or "did not complete 8 times in a row" is never reached) with a shell error naming `follow-channel-failed-<n>` (or `follow-latest-failed`): "No space left on device" or "Permission denied"; `df -h ~/.local/state`.
- **Cause:** before v2.178.0 the timer wrote the release it sets aside with a bare `>`. On a full disk, or a state folder it cannot write, that failed, and under `set -e` it ended the tick before the try was counted: the next tick ran the release again at once (one that did not start was rolled back again each time, the service restarted with it), and a write cut short could leave the record empty. Now the record is written whole (a temporary file, then a rename) and a failure is said: "Could not write … to set vX aside (a full disk?): this try is counted instead, so the next ones wait." The try is counted (in the user's runtime folder when the state folder cannot take it), so the next ticks wait as after any failure, and the first tick that can write sets the release aside. The follow-latest timer's own temporary files (the copy of itself it runs from, the new release's deploy script, GitHub's answer about the release) are the same: one it cannot write is said ("Could not write … (a full disk?), so this tick stops before changing anything."), counted as a try the disk failed, and the next ticks wait (fourteenth review: under `set -e` the tick ended there with no word, and every tick tried again). Its repair of a deploy cut off part-way is the same: one the disk stops (the deploy script says 5) is counted as a try the disk failed and said ("Putting vX back could not go ahead on this machine's disk"), and with a cut-off deploy to repair the next ticks wait on the disk's tries (an hour at most), never on the tag's own (fifteenth review: it was not counted, and a cut-off deploy passed over every wait, so the repair, or the deploy that repairs, ran every ten minutes while the disk stayed full). When git cannot copy the new tag's deploy script, its words are read with the steps' list (`disk_words`: "No space left on device", a disk quota, EDQUOT, ENOSPC) and a write that came up short, where its own list missed EDQUOT and a bare ENOSPC and said "Trying again next time" with no wait.
- **Fix:** free some space, or give the user back its state folder (`~/.local/state/hatchabot`); then upgrade.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/follow-channel.sh` — `set_aside`; `scripts/follow-latest.sh` — `set_aside`, `FAILED`, `disk_stop`, `NO_COPY`, `repair_cut`, `disk_waiting`, `disk_words`; `scripts/follow-tries.sh` — `note_try`, `HELD`

### The channel timer says "Another upgrade … is running" while `hatchabot upgrade` is only looking for the release
- **Check:** a hand-run `hatchabot upgrade` (or `hatchabot upgrade beta`) sits before its `Upgrading vA → vB` line, as it does with no network or a slow one, and `journalctl --user -u hatchabot-follow-channel` shows "Another upgrade of … is running" for the same minutes.
- **Cause:** before v2.178.0 the upgrade took the lock first and then asked which release the channel names, which with the network down can take minutes; all that while the timer's tick found the lock held and did nothing. Now the release is looked for before the lock is taken (only an upgrade that has to put back `scripts/` first looks under the lock). The channel it looked for, when it was read from the install's own file (no channel named on the command line), is read again once the lock is held: if another upgrade named another channel or pinned a release meanwhile, it changes nothing, says "While this looked for the release … another upgrade set this machine to follow …" and exits 4. The channel timer's run, and one with a channel named, read it again too (below).
- **Fix:** upgrade. Until then it is harmless: the tick that found the lock held runs again ten minutes later. For the message above, run `hatchabot upgrade` again.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/upgrade.sh` — `find_target`, `LOOKED`

### One of two installs under the same user stays on an old release, and its channel timer does nothing
- **Check:** Open a shell in the affected install root, using the same checkout path and XDG_STATE_HOME as its timer. Look in `${XDG_STATE_HOME:-$HOME/.local/state}/hatchabot`. If the unnumbered `follow-channel-failed` exists, check whether it names the current channel release. If it is absent, calculate the key below and check whether `follow-channel-failed-$key` names that release.
- **Cause:** Before v2.168.0 the installs shared one failure record. A newer timer can adopt that unnumbered record on its next tick.
- **Fix:** If the unnumbered marker exists, run `./scripts/upgrade.sh stable` from this checkout (substitute its configured channel). After success the next tick sees the channel release already installed. Leave the shared record for the other installs. If only the affected checkout’s numbered marker names the release, allow its timer to retry:

  ```sh
  key="$(printf %s "$PWD" | cksum | cut -d' ' -f1)"
  rm -f "${XDG_STATE_HOME:-$HOME/.local/state}/hatchabot/follow-channel-failed-$key"
  ```

- **Fixed in:** `v2.168.0`
- **Code:** `scripts/follow-channel.sh` — `KEY`

### Hatchabot does not start: "This database was written by a newer Hatchabot … Hatchabot is not starting, and has changed nothing in the database"
- **Check:** the service log repeats that line every few seconds (`journalctl --user -u hatchabot -n 20`, or `data/server.log` on a Mac), and `hatchabot doctor` prints "✗ Database schema … is newer than this release's … Hatchabot does not start on it". It follows going back to an older release: an upgrade that rolled back (its output then shows this line among the last lines of the service log), or an older version named by hand (`hatchabot upgrade vX.Y.Z`, `scripts/deploy-release.sh`). A line that starts the same and goes on "only add to it, so this release runs" is a warning (doctor: "⚠ Database schema … is newer"): the app is running, and this is not the problem.
- **Cause:** the database keeps a schema number, and each release brings it up by numbered steps, recording each with whether it only adds to the database. A newer release ran a step that does not (a column renamed or removed, stored values that now mean something else), so this older release cannot read the database correctly and refuses to start on it. Going back to an older release never changes the database back: a rollback puts back the code and its dependencies only. The first start of a release that makes such a change saves a copy of the database beside it first (`<database>.from-<release>.<time>`), and going back can start from that copy. The check includes future steps in the ledger even when the header still matches this release. When the message says "nothing in it records what schema steps … did", the number is past this release's but the record of those steps is missing, and it refuses for the same reason.
- **Fix:** install the release the message names, or a newer one: `hatchabot upgrade vX.Y.Z` (then `hatchabot upgrade stable` to follow a channel again); on a checkout deployed by tag, `scripts/deploy-release.sh vX.Y.Z`. The refused start changed nothing, so there is nothing to repair. If that newer release is the one that did not come up, read why in the upgrade's output first: the older release cannot stand in for it. To stay on the older release, the database must be one from before the upgrade: the copy that upgrade's first start saved beside it, when there is one (`ls data/hatchabot.sqlite.from-*`; see "Going back past an upgrade that changed the database's form"), which loses only what was written since that start; otherwise stop the service and restore `hatchabot.sqlite` from a backup set made before it (`README.md`, "Restoring from backup"), which loses every change since that set.
- **Fixed in:** `v2.191.0` (releases up to `v2.190.0` do not check, and start on such a database; every schema change up to then only added columns)
- **Code:** `src/store/schemaVersion.ts` — `checkSchemaVersion`, `schemaNewerMessage`, `SchemaTooNewError`, `schemaStanding`, `SCHEMA_STEPS`; `src/index.ts` — `SchemaTooNewError`; `src/doctor.ts` — `schemaLine`, `schemaFacts`; `scripts/restart.sh` — `data/server.log`; `src/store/schemaCopy.ts` — `copyBeforeSchemaSteps`, `schemaCopyName`

### Restart says "Service was restarted but isn't answering on port …" while the app works, and the upgrade rolls back
- **Check:** `.env` sets `HATCHABOT_TLS_CERT` (the service serves HTTPS itself) or `HATCHABOT_BIND` to one address; `curl -k https://localhost:<PORT>/healthz` (or `http://<bind address>:<PORT>/healthz`) answers.
- **Cause:** before v2.162.0, `scripts/restart.sh` always asked `http://localhost:<PORT>/healthz`, which a native-TLS listener or one bound to another address never answers; the upgrade took that as a failed release and rolled it back.
- **Fix:** upgrade (the upgrade restarts with the new release's script, so this upgrade is not rolled back). The probe now uses https when TLS is set and the bind address when it is one host.
- **Fixed in:** `v2.162.0`
- **Code:** `scripts/restart.sh` — `LISTENER`


### A restart, upgrade or deploy waits for good after the restart, and "Another upgrade … is running" stays
- **Check:** `ps -ef | grep curl` shows a `curl` started by `scripts/restart.sh` or `scripts/deploy-release.sh` that has run for minutes; the service took the connection but does not answer (`curl -v http://localhost:<PORT>/healthz` connects and then waits).
- **Cause:** before v2.178.0 the health check's `curl` had no time limit. A listener that took the connection and never answered (a hung service, a stuck proxy) held it for good, so the check never ended, the rollback never came, and the upgrade lock stayed held. Now each request has a connect and a total limit, and the wait a total one.
- **Fix:** upgrade. Until then, kill that `curl`: the check goes on, and rolls back if the service still does not answer.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/restart.sh` — `DEADLINE`; `scripts/deploy-release.sh` — `DEADLINE`

### The follow-latest timer says "Not deploying vX.Y.Z" for a new tag
- **Check:** `journalctl --user -u hatchabot-follow-latest` gives the reason; `curl -s https://api.github.com/repos/hatchabot/hatchabot/releases/tags/vX.Y.Z` shows the release (`"immutable": true`, a `release-manifest.json` asset), and `git -C ~/hatchabot-prod rev-parse vX.Y.Z^{commit}` is the manifest's `commit`.
- **Cause:** from v2.160.0 the timer deploys a v2.159.0-or-later tag only when it is a published, immutable release whose manifest is for that tag and names its commit. "Not a published release yet" is normal for a few minutes after tagging, while the release workflow runs. A manifest for another commit, a release that is not immutable, or one with no manifest means the tag did not come from the release workflow.
- **Fix:** for "not published yet", wait, or see why the release workflow stopped (`gh run list -w release.yml`). For a refused tag, do not deploy it by hand: find out who made it. After fixing, `rm ~/.local/state/hatchabot/follow-latest-failed` to let the timer look again.
- **Fixed in:** `v2.160.0` (#37)
- **Code:** `scripts/follow-latest.sh` — `verify_release`

### The follow-latest timer set a tag aside ("failed and was rolled back") though its deploy never started
- **Check:** `journalctl --user -u hatchabot-follow-latest` shows a git error such as `cannot lock ref 'refs/remotes/origin/main'` and no "Deploying vX.Y.Z to …" line; `cat ~/.local/state/hatchabot/follow-latest-failed` names the tag.
- **Cause:** before v2.168.0 `scripts/deploy-release.sh` exited 1, "this tag does not start", when its first `git fetch` failed (another fetch held the ref lock, or the network dropped), so the timer never tried that tag again. Now that is exit 3, tried again later.
- **Fix:** `rm ~/.local/state/hatchabot/follow-latest-failed`; the next tick deploys it (or deploy by hand: `scripts/deploy-release.sh vX.Y.Z`).
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/deploy-release.sh` — `finish`


### The follow-latest timer never deploys when the production folder has a space in its name
- **Check:** `grep HATCHABOT_PROD_DIR ~/.config/systemd/user/hatchabot-follow-latest.service` shows the folder without quotes; `journalctl --user -u hatchabot-follow-latest` says "No production checkout at" a shorter path, or systemd logs "Invalid environment assignment".
- **Cause:** before v2.178.0 `follow-latest.sh --install` wrote `Environment=HATCHABOT_PROD_DIR=<folder>` bare, and systemd cut it at the first space. `privacy-sync.sh --install` wrote its folder into `ExecStart` unescaped the same way, so a folder with a quote, `%` or `$` in its name ran another path. Now every unit writer quotes through one helper, as systemd reads it: a backslash or quote escaped, `%` doubled, and `$` doubled in `ExecStart`'s arguments.
- **Fix:** upgrade, then run `scripts/follow-latest.sh --install` (and `scripts/privacy-sync.sh --install`, where it is used) again to write the unit anew.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/systemd-quote.sh` — `systemd_quoted`, `systemd_arg`; `scripts/follow-latest.sh`; `scripts/privacy-sync.sh`

### `deploy-release.sh` says "Service restarted but is not serving X.Y.Z" and rolls back a release that was serving
- **Check:** production's `.env` sets `HATCHABOT_BIND` to one address, or sets `PORT` (or `HATCHABOT_TLS_CERT`) on more than one line; `curl -s http://<bind address>:<last PORT>/ | grep HATCHABOT_VERSION` shows the new version.
- **Cause:** before v2.168.0 the deploy always asked `127.0.0.1` and took the first `PORT` line, while the service listens at its bind address and uses the last line. A healthy release failed the check, was rolled back, and follow-latest set it aside.
- **Fix:** upgrade (deploy the next release by hand: `scripts/deploy-release.sh vX.Y.Z`), then `rm ~/.local/state/hatchabot/follow-latest-failed`. Keeping one line per setting in `.env` avoids the second cause.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/deploy-release.sh` — `serving_wait`, `PROBE_HOST`; `scripts/restart.sh` — `LISTENER`

### A restart (or a deploy) says the service "isn't answering at http://localhost:8080", though `.env` sets another port with spaces around the =
- **Check:** `.env` has a line such as `PORT = 9137` (spaces around the `=`, or before the name); `curl -s http://localhost:9137/healthz` answers.
- **Cause:** systemd reads `PORT = 9137` as `PORT=9137`, but the restart, deploy, setup and first-run-link scripts looked only for `PORT=` at the start of a line. They probed the default port, waited a minute, and reported the service down; a deploy rolled back a healthy release.
- **Fix:** upgrade, or write the line as `PORT=9137`. On Linux the scripts now read spaces around the `=`, as systemd does. On a Mac the service's launchd job reads `.env` with bash, where only `PORT=9137` sets the port (`PORT = 9137` is a command and sets nothing, so the service listens on 8080): the scripts read it that way there, and the line must be `PORT=9137` for the port to change.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/restart.sh` — `env_named`, `LISTENER`; `scripts/deploy-release.sh` — `serving_wait`; `scripts/first-run-link.sh` — `env_named`; `scripts/setup-host.sh` — `env_named`, `service_port`

### After an upgrade or deploy was cut off, the next one failed and left no `node_modules` at all ("Cannot find module …")
- **Check:** `ls` in the install shows neither `node_modules` nor `node_modules.prev`; the log of the run before says it rolled back after a failed install.
- **Cause:** a run killed (or a power cut) right after it moved `node_modules` aside leaves `node_modules.prev` as the only working copy. Before v2.168.0 the next `scripts/upgrade.sh` or `scripts/deploy-release.sh` deleted it as a leftover, so when its own install failed there was nothing to roll back to. Now it is put back first.
- **Fix:** `./scripts/ensure-deps.sh` in the install (it needs the network), then `./scripts/restart.sh`. With a `node_modules.prev` still there and no `node_modules`, `mv node_modules.prev node_modules` brings the old ones back at once.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/upgrade-helpers.sh` — `restore_deps`; `scripts/upgrade.sh` — `rollback`; `scripts/deploy-release.sh` — `rollback`

### A bundle install is broken after an upgrade was cut off, and every upgrade since says "Already on vX.Y.Z"
- **Check:** the install has `BUNDLE.json` and no `.git`, and a `.prev-release` folder; some top-level folders (`scripts`, `.node`, `node_modules`, …) are missing or from the older release (`cat VERSION` against `BUNDLE.json`'s `tag`).
- **Cause:** a bundle upgrade swaps the new release in one top-level name at a time. Killed part-way (a power cut, SIGKILL), it left the tree half old, half new; before v2.169.0 it kept no record of that, `BUNDLE.json` was often the new one already, and every later run read it and stopped. From v2.169.0 the swap writes `.swapping` first and names each file in it before moving it in, swaps `scripts/` first, and the next run (or channel timer tick) puts the previous release back before it upgrades again.
- **Fix:** upgrade from a release with the fix: `hatchabot upgrade` repairs, then upgrades. On a tree cut off by an older release: in the install folder, for each name in `.prev-release`, `rm -rf ./<name>` then `mv .prev-release/<name> .`, then `hatchabot upgrade`. `.env` and `data/` are never part of the swap.
- **Fixed in:** `v2.169.0`
- **Code:** `scripts/upgrade.sh` — `restore_prev`, `SWAPPING`, `not_ours`; `scripts/follow-channel.sh` — `.swapping`

### A bundle install is missing top-level files (`VERSION`, `BUNDLE.json`, `scripts`, …) after an upgrade's rollback was cut off
- **Check:** the install has no `.git`; `ls -A` lacks a name the release has (compare its `.bundle-files`), and `.swapping` names it with an `in ` line. The upgrade before had failed to start the new release and was rolling back when it was stopped (a power cut, SIGKILL).
- **Cause:** a resumed rollback removed every name the new bundle brought in, including the ones its first attempt had already put back from `.prev-release`: those were the old release's files, lost for good. A swap cut off between writing a name down and moving the old file aside lost that file the same way. Now each file's `in` line is struck from `.swapping` before the file goes back, so a resumed rollback never removes it again, whichever release's `upgrade.sh` resumes it; the old file goes aside before its name is written down, and `scripts/` goes back first. A name still in the unpacked bundle (its `stage` line in `.swapping`) never moved in, so the file here is the old one and is kept: that covers a swap by an `upgrade.sh` from before the fix, which wrote the name down first.
- **Fix:** upgrade to a release with the fix before the next upgrade. To repair an install that lost files: download the old release's bundle (`hatchabot-vX.Y.Z-<platform>.tar.gz` from its release page), unpack it, copy the missing top-level names into the install folder, then `hatchabot upgrade`. `.env` and `data/` are never part of the swap.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/upgrade.sh` — `restore_prev`, `rollback_bundle`


### A bundle install has no `scripts/upgrade.sh` after an upgrade's rollback failed, and the channel timer does nothing
- **Check:** the install has no `.git`; `scripts/` (or `scripts/upgrade.sh`) is missing while `.prev-release/scripts` is there; the upgrade's log says "Rolling back to vX.Y.Z" and then that the previous release could not be put back.
- **Cause:** before v2.178.0 the rollback removed each name before moving the previous release's copy back. When that move failed (a folder this user cannot write, a file system error), `scripts/` was gone, so neither the timer nor `hatchabot upgrade` had an `upgrade.sh` to run. Now the new release's copy goes aside first and comes back if the move fails. Nothing moves onto a name that is still there: a `.rollback-aside` a failed `rm` left is reported and the rollback stops, where it took the next copy inside itself and a put-back nested `scripts/scripts/`.
- **Fix:** fix what stopped the move (the log names it), then in the install folder `mv .prev-release/scripts .` and run `./scripts/upgrade.sh`: it puts the rest of the previous release back first.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/upgrade.sh` — `restore_prev`

### A bundle install has no `scripts/` but a `.rollback-scripts` and a `.rollback-aside` folder
- **Check:** the install has no `.git` and no `scripts/`; `ls -a` shows `.rollback-scripts` (the previous release's scripts) and `.rollback-aside` (the new release's), and `.swapping`.
- **Cause:** a rollback puts the previous release's `scripts/` back through a name beside it (`.rollback-scripts`) and then two renames back to back: the new one aside, the old one in. Before v2.178.0 more ran between those two (the `.swapping` record was rewritten), and a cut there (a power cut, SIGKILL) left no `scripts/`, so neither the timer nor `hatchabot upgrade` could run the repair. Now a cut anywhere else leaves a `scripts/` whose `upgrade.sh` finishes the job at its next start. Only a cut in the instant between the two renames leaves none: no portable rename swaps two folders at once. A `.rollback-scripts` left beside a `scripts/` (nothing under way: a cut-off swap is put back first) is removed when the next swap starts, under the lock, as `.rollback-aside` is: kept, a swap that then failed could not tell it from the old `scripts/` in `.prev-release`, said "… are both there", and left the install part-way (eighth review).
- **Fix:** in the install folder, `bash .rollback-aside/upgrade.sh`: once it holds the upgrade lock (a lock still held is left to its holder: exit 4, try again), it moves `.rollback-scripts` back to `scripts/` before it reads anything there, then puts the rest of the previous release back.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/upgrade.sh` — `restore_prev`, `not_ours`

### A git install is on the new release with half its dependencies after an upgrade was stopped, and every upgrade since says "Already on vX.Y.Z"
- **Check:** the install has a `.git` folder and a `node_modules.prev` folder; `git describe --tags` names the new release; `node_modules` lacks `.hatchabot-lock-stamp`. The upgrade was stopped while it installed dependencies (Ctrl-C, a closed terminal, `systemctl stop`, a power cut).
- **Cause:** stopped by a signal, `scripts/upgrade.sh` ended without putting the old release back, and it kept no record of being part-way: the next run read the new release as installed and stopped there. The service went on running the old release until its next restart, which then had to install the dependencies itself.
- **Fix:** upgrade from a release with the fix: a stopped upgrade now puts the old release back at once (from v2.170.0 this could still be cut short by a second stop: see the next entry), and one killed outright (a power cut) is put back by the next `hatchabot upgrade` before it upgrades again. The channel timer runs that repair too from v2.171.0; before it, the timer took the new release as installed, so run `hatchabot upgrade` by hand. On an older release, in the install folder: `git checkout <the old tag>`, `rm -rf node_modules && mv node_modules.prev node_modules`, then `hatchabot upgrade`.
- **Fixed in:** `v2.170.0`
- **Code:** `scripts/upgrade.sh` — `FROM_FILE`, `rollback`, `finish`; `scripts/follow-channel.sh` — `KEY`

### An upgrade said "The upgrade stopped part-way — putting vX back", and the install is half on each release all the same
- **Symptom:** the terminal an upgrade ran in was closed, or Ctrl-C was pressed twice, while the new release's files or dependencies went in. The app goes on running the old release until its next restart, on files of both.
- **Check:** a git install: `git describe --tags` names the new release or `git status` lists changes, and a `node_modules.prev` folder is there. A bundle install: a `.swapping` file and a `.prev-release` folder are there.
- **Cause:** a stop often comes twice: a closing terminal hangs up what runs in it twice, milliseconds apart. The first made the script put the old release back; the second ended it before that was done. The same for a deploy (`scripts/deploy-release.sh`), and for one stop while a release that failed by itself was being rolled back.
- **Fix:** run `hatchabot upgrade` again: it puts the old release back whole first, from its record, then upgrades (the channel timer does so on its next tick). From a release with the fix, a rollback that has begun goes on to its end whatever is pressed, and says "it cannot be stopped now"; one that has the old release to restart waits for it to answer, a minute or more.
- **Fixed in:** `v2.212.0` (HB-2176).
- **Code:** `scripts/upgrade.sh` — `hold_signals`, `finish`, `rollback`, `rollback_bundle`; `scripts/deploy-release.sh` — `hold_signals`

### Production is on the new tag with half its dependencies after a deploy was stopped
- **Check:** the production checkout (`~/hatchabot-prod`) has a `node_modules.prev` folder; `git -C ~/hatchabot-prod describe --tags` names the new tag; the deploy was stopped while it installed dependencies (`systemctl --user stop hatchabot-follow-latest`, a Ctrl-C, a closed terminal, a power cut).
- **Cause:** stopped by a signal, `scripts/deploy-release.sh` ended without putting the old release back, as `scripts/upgrade.sh` did before v2.170.0. It kept no record of being part-way, and its next run moved the half-installed `node_modules` aside and deleted the working one in `node_modules.prev`.
- **Fix:** upgrade: a stopped deploy now puts the old release back at once (every tracked file, even when the stop came during the checkout; a second stop could still cut that short, see the entry above), and one killed outright is put back by the next deploy before it starts, which the follow-latest timer runs on its next tick though production is on the newest tag already. A deploy stopped only once the new release was serving says so and exits 0. On an older release, in the production checkout: `git checkout <the old tag>`, `rm -rf node_modules && mv node_modules.prev node_modules`, `systemctl --user restart hatchabot`, then deploy again.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/deploy-release.sh` — `FROM_FILE`, `rollback`, `back_to_cur`, `finish`; `scripts/follow-latest.sh` — `CUT`

### `hatchabot upgrade beta` is undone: the channel file says stable again
- **Check:** `cat <install>/data/channel` (before v2.169.0, `~/.config/hatchabot/channel`) against `systemctl --user cat hatchabot-follow-channel` (its ExecStart channel).
- **Cause:** the timer's own upgrade saved its channel over the one chosen by hand.
- **Fix:** upgrade, then run `hatchabot upgrade beta` again (or reinstall the timer with `follow-channel.sh --install beta`). Before v2.168.0 the timer also went on following the channel it was installed with; see the next entry.
- **Fixed in:** `v2.153.0`
- **Code:** `scripts/upgrade.sh` — `HATCHABOT_UPGRADE_BY_TIMER`

### After `hatchabot upgrade beta`, the channel timer still upgrades along stable
- **Check:** `cat <install>/data/channel` (before v2.169.0, `~/.config/hatchabot/channel`) says `beta`, but `journalctl --user -u hatchabot-follow-channel` shows a new beta release never installed, or `newer than stable`; `systemctl --user cat hatchabot-follow-channel` names `stable` in its ExecStart.
- **Cause:** the timer resolved the channel named in its own unit on every tick and read the remembered channel only for a version pin, so switching channels changed what `hatchabot upgrade` follows but not what the timer follows.
- **Fix:** upgrade. From v2.168.0 each tick follows the channel chosen last (from v2.169.0 the install's `data/channel`, before it `~/.config/hatchabot/channel`; written by `hatchabot upgrade <channel>`, the installer and `follow-channel.sh --install`), and the unit's channel only when none is remembered. On an older release, reinstall the timer: `./scripts/follow-channel.sh --install beta`. Public access counts the channel the same way, so a switch away from stable turns its safeguard off.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/follow-channel.sh` — `REMEMBERED`; `src/ops/autoUpgrade.ts` — `autoUpgradeStatus`

### Choosing a channel in one install (`hatchabot upgrade beta`) moved another install of the same user onto it
- **Check:** two installs under one user (a test clone beside the one the service runs, say); `cat ~/.config/hatchabot/channel` names the channel chosen in the other one, and `journalctl --user -u hatchabot-follow-channel` shows the timer following it.
- **Cause:** before v2.169.0 the channel chosen last was one file for every install of the user's, `~/.config/hatchabot/channel`, so choosing a channel (or pinning a version) in one install changed what every other install's `hatchabot upgrade` and channel timer followed. From v2.169.0 each install keeps its own in its `data/channel`; the user's file is read only by an install with none of its own yet, and written only for a pin to a release from before v2.169.0, which reads nothing else.
- **Fix:** upgrade, then in each install name its channel once: `hatchabot upgrade stable` (or `beta`, or a version) from that install's folder.
- **Fixed in:** `v2.169.0`
- **Code:** `scripts/upgrade.sh` — `remember_channel`, `remembered_channel`; `scripts/follow-channel.sh` — `REMEMBERED`; `install.sh` — `remember_channel`; `src/ops/autoUpgrade.ts` — `autoUpgradeStatus`

### The channel timer keeps retrying a release that failed, and sets aside one it never tried
- **Check:** `cat ~/.local/state/hatchabot/follow-channel-failed` names a release older than the one in the timer's log line `Upgrading vA → vB` that failed, right after the channel was promoted.
- **Cause:** the timer resolved the channel, then upgrade.sh resolved it a second time. When the channel moved in between, upgrade.sh tried the newer release while the timer recorded the one it had resolved, so the release that failed was tried again on the next tick and the service restarted twice for nothing.
- **Fix:** upgrade. The timer now hands upgrade.sh the release it resolved, so the release tried is the one recorded. To let a set-aside release be tried again: `rm ~/.local/state/hatchabot/follow-channel-failed`.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/follow-channel.sh` — `HATCHABOT_UPGRADE_TARGET`; `scripts/upgrade.sh` — `HATCHABOT_UPGRADE_TARGET`

### The installer stops with no message, or installs a newer release than stable
- **Check:** run it again with `HATCHABOT_DRY_RUN=1`. Check `getconf GNU_LIBC_VERSION` (fails on musl/Alpine) and `curl -fsSL https://raw.githubusercontent.com/hatchabot/hatchabot/main/channels.json` (an HTML page means a captive portal).
- **Cause:** under pipefail, a failed fetch or getconf ended it silently, and a portal's page was read as "stable is not named", which gave the newest release.
- **Fix:** sign in to the network, or name a version (`… | bash -s -- vX.Y.Z`). From v2.153.0 it says what is wrong.
- **Fixed in:** `v2.153.0`
- **Code:** `install.sh` — `OFFLINE`; `scripts/release-target.sh` — `is_channels`

### Service setup stops right after writing the units (rootless Docker / Podman)
- **Check:** `getent group docker` prints nothing, or `echo $USER` is empty.
- **Cause:** `getent` found no docker group (or `$USER` was unset) and set -e/pipefail ended `install-service.sh`, so the CLI was never linked.
- **Fix:** upgrade, then re-run `scripts/install-service.sh`. On older releases, run `groupadd docker` or export USER.
- **Fixed in:** `v2.153.0`
- **Code:** `scripts/install-service.sh` — `DOCKER_GID`

### The installer says "Docker's install script could not be checked" or "Node 22 could not be installed from NodeSource"
- **Check:** the line above it says `… is not the file this installer was checked with (its sha256 differs)` or `could not download …`.
- **Cause:** the installer runs Docker's install script only at the commit it pins, and adds NodeSource's apt repo only with the signing key it pins, each checked by its sha256 before anything runs as root. A download that failed, or a file that is not the pinned one (a changed key, a proxy rewriting the download), is refused. Before v2.169.0 it piped get.docker.com and NodeSource's setup script into a root shell unchecked, the second with `sudo -E`.
- **Fix:** install Docker (https://docs.docker.com/engine/install/) or Node 22+ (https://nodejs.org) by hand, then re-run the installer; it skips what is already there. A refused file that keeps being refused is worth a **Report a problem**: the pin may need moving.
- **Fixed in:** `v2.169.0`
- **Code:** `install.sh` — `fetch_pinned`, `nodesource_repo`, `DOCKER_INSTALL_COMMIT`

### The installer says "Could not download release vX.Y.Z's bundle, or what checks it, just now"
- **Check:** the line above it says `could not download hatchabot-…tar.gz: curl <n>, HTTP <code>` or `could not fetch the release's manifest`; `curl -sI https://github.com` from the same machine.
- **Cause:** the network (or GitHub) did not answer while the installer fetched the release's bundle or its manifest. Before v2.169.0 that silently became a native install instead (git, Node 22 and a compiler installed, then a clone), which the machine could run the bundle without.
- **Fix:** re-run the installer once the connection is back; nothing was installed. `HATCHABOT_NATIVE=1` installs from source on purpose.
- **Fixed in:** `v2.169.0`
- **Code:** `install.sh` — `install_bundle`

### The service never starts after setup, and its log says "Invalid environment assignment, ignoring" (Node in a folder with a space in its name)
- **Check:** `journalctl --user -u hatchabot` shows `Invalid environment assignment, ignoring: …` and then `env: 'bash': No such file or directory`; `systemctl --user cat hatchabot` has an `Environment=PATH=` line whose first folder has a space (Node installed there, or a bundle install in such a folder).
- **Cause:** the units' PATH line was written unquoted. systemd splits an unquoted assignment at a space, keeps the part before it as the whole PATH, and drops the rest (`/usr/bin:/bin` too), so the service cannot find `bash`. The channel timer's unit had the same line.
- **Fix:** upgrade, then run `./scripts/install-service.sh` in the install folder (and `./scripts/follow-channel.sh --install <channel>` if the timer is installed): the units are rewritten with the PATH quoted whole. Or by hand: change the line to `Environment="PATH=…"` in `~/.config/systemd/user/hatchabot.service` and `hatchabot-backup.service`, then `systemctl --user daemon-reload && systemctl --user restart hatchabot`.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/systemd-quote.sh` — `systemd_quoted`; `scripts/install-service.sh`; `deploy/hatchabot.service`; `scripts/follow-channel.sh` — `UNIT_PATH`

### The channel timer will not install: "node not found on PATH" or "docker not found on PATH"
- **Check:** `./scripts/follow-channel.sh --install <channel>` (or `follow-latest.sh --install`) stops with that line and writes no unit; `command -v node` or `command -v docker` prints nothing in the same shell.
- **Cause:** the timer's unit is given the folders of the `node` and `docker` this shell finds. Before v2.170.0 a missing one was guessed (`/usr/bin/docker`, or the current folder for node), and the unit then failed at every tick, out of sight in the journal.
- **Fix:** run it from a shell where `node --version` and `docker version` work (a bundle install finds its own Node). A timer installed by an older release with a wrong PATH: install it again the same way.
- **Fixed in:** `v2.170.0`
- **Code:** `scripts/follow-channel.sh` — `NODE_BIN`, `DOCKER_BIN`, `UNIT_PATH`; `scripts/follow-latest.sh` — `NODE_BIN`, `DOCKER_BIN`

### After a bundle install, an older native install's hatchabot command is broken, or the new command stops working once the old checkout is removed
- **Check:** `ls -l ~/.local/bin/hatchabot ~/.local/bin/hbt` shows links (`->`) into another checkout's `bin/hatchabot.mjs`, and `head -3 <that checkout>/bin/hatchabot.mjs` starts `#!/usr/bin/env bash` and `# Hatchabot (hatchabot) — written by scripts/link-cli.sh`.
- **Cause:** a native install's `npm link` had left those links. The bundle's link step wrote its launcher with a plain redirect, which follows a link: it overwrote the old checkout's CLI with the launcher, and the commands stayed links into the old checkout.
- **Fix:** upgrade, then `./scripts/link-cli.sh` in the bundle install: from v2.168.0 a link there is replaced by the launcher file. Then repair the old checkout's file if you keep it: `git -C <old checkout> checkout -- bin/hatchabot.mjs`.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/link-cli.sh` — `rm -f "$BIN/$name"`

### The hatchabot command says "No such file or directory" with a different folder than the install's (the install folder's name has `$`, a backtick or a quote in it)
- **Check:** `cat ~/.local/bin/hatchabot` shows the install folder inside double quotes with a `$`, `` ` `` or `"` in it, unescaped; running it names a folder where the `$NAME` part was replaced.
- **Cause:** the bundle's launchers put the folder inside double quotes as it was, so running the command expanded a `$` (or a backtick) in it a second time, and a quote ended the string early. The link step itself succeeded.
- **Fix:** upgrade, then `./scripts/link-cli.sh` in the install folder: the folder is written with those characters escaped (uninstall finds the launchers by the same text). On an older release, move the install to a folder whose name has none of them.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/link-cli.sh` — `HERE`; `scripts/uninstall.sh` — `owns_cli_command`

### Re-running the installer on a clone install left it on a release it cannot run
- **Check:** `git -C ~/hatchabot describe --tags` shows the new tag, but the service fails on import, or `node_modules` is missing.
- **Cause:** the installer checked out and installed in place, with no lock and no rollback.
- **Fix:** `hatchabot upgrade <previous tag>`. From v2.153.0 re-running the installer goes through `upgrade.sh`.
- **Fixed in:** `v2.153.0`
- **Code:** `install.sh` — `native-existing`

### The first install stopped during setup (a runtime image pull that failed, say), and re-running the installer says "Already on vX.Y.Z" but nothing is set up
- **Check:** `systemctl --user cat hatchabot` (on a Mac, `ls ~/Library/LaunchAgents/com.hatchabot.control-plane.plist`) finds no service, and `ls ~/hatchabot/.env` may be missing too; `~/hatchabot/BUNDLE.json` (or a `.git` folder) is there.
- **Cause:** the installer took any unpacked bundle, and any clone with a `.env`, for a finished install and only upgraded it. Already on the release, the upgrade did nothing, so the setup (the `.env`, the runtime image, the service, the CLI) was never finished.
- **Fix:** run `./scripts/setup-host.sh` in the install folder (it keeps a `.env` already written). From v2.168.0 the installer counts an install as set up only when it has its `.env` and the service runs from it; otherwise re-running it finishes the setup (on the release unpacked then, for a bundle; `hatchabot upgrade` afterwards).
- **Fixed in:** `v2.168.0`
- **Code:** `install.sh` — `set_up`, `bundle-existing`

### After Node was upgraded to a new major version, the service will not start: "was compiled against a different Node.js version … NODE_MODULE_VERSION"
- **Check:** `journalctl --user -u hatchabot` (or `data/server.log` on a Mac) shows `NODE_MODULE_VERSION` for `better_sqlite3.node`; `node --version` is a newer major than when Hatchabot was installed; `./scripts/ensure-deps.sh` says "Dependencies are up to date."
- **Cause:** a native (clone) install whose database driver was compiled on the machine (an older C library, `scripts/sqlite-driver.sh`) keeps that build for the Node it was made with. ensure-deps.sh judged the dependencies by the lockfile alone, so a restart or setup after a Node upgrade never rebuilt the driver.
- **Fix:** `./scripts/sqlite-driver.sh` in the install folder (it compiles the driver for this Node), then `./scripts/restart.sh`. From v2.168.0 ensure-deps.sh records the Node the driver was checked under and checks it again (compiling it if it must) whenever Node changes.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/ensure-deps.sh` — `ABI_STAMP`; `scripts/sqlite-driver.sh` — `loads`

### Privacy check: "✗ incomplete: the database … is not there" (exit 3) and the push or release stops
- **Check:** `node scripts/privacy-check.mjs --text CHANGELOG.md` prints `✗ incomplete:` lines.
- **Cause:** an env file was found but the database (`HATCHABOT_DB`) wasn't, or it has no agents/accounts table, or a `--env` file is missing; before, this passed on partial values.
- **Fix:** point `HATCHABOT_DB` (or `--db`) at the install's database and pass only `--env` files that exist.
- **Fixed in:** `v2.158.3`
- **Code:** `scripts/privacy-check.mjs` — `load`, `privateValues`

### The `privacy` live test fails with "release notes: GitHub did not answer" or "no gh command here"
- **Check:** `gh auth status`; the output has `✗ incomplete:` lines.
- **Cause:** `--public` can't read release notes or issues; this used to print SKIP and pass, now it fails.
- **Fix:** install `gh` and `gh auth login`, then `node scripts/live.mjs run privacy`.
- **Fixed in:** `v2.158.3`
- **Code:** `scripts/privacy-check.mjs` — `publicScan`

### The `privacy` live test fails with "✗ pre-push hook: …"
- **Check:** `node scripts/privacy-check.mjs --check-hook`.
- **Cause:** this checkout's pre-push doesn't run the privacy check: not installed, a `core.hooksPath` folder whose pre-push doesn't hand on to the repo's hook, or hooks off.
- **Fix:** `node scripts/privacy-check.mjs --install-hook`; with a machine-wide hooks folder, its pre-push must run `$(git rev-parse --git-common-dir)/hooks/pre-push`.
- **Fixed in:** `v2.158.3`
- **Code:** `scripts/privacy-check.mjs` — `hookStatus`

### The privacy check finds a person's name "Gu…(5)" in dozens of old code files, and the push or the `privacy` live test fails
- **Check:** every hit is `[person name] 'Gu…(5)'`, in files such as `src/orchestrator/members/invite.ts`; the install has a member who joined without giving a name.
- **Cause:** Hatchabot names such a member "Guest", and the check read that member's name as a private one. The word is all over Hatchabot's own code.
- **Fix:** "Guest" is in `scripts/privacy-ignore.txt`, so the check never counts it as private; update the checkout (`git pull`), then push or rerun `node scripts/live.mjs run privacy`. The check runs from the checkout, so no release is needed. Before any `kit values sync`, the checkout must have it too, or the publisher's gate would block the next release on it.
- **Fixed in:** —
- **Code:** `scripts/privacy-ignore.txt`; `src/orchestrator/members/invite.ts` — `'Guest'`; `scripts/privacy-check.mjs` — `matchers`

### A clean-install live test says "Not a pass: this run ended on vX, and the release under test is vY"
- **Check:** the last line of its run, `── N passed, 0 failed · vX · logs: … ──`, against `package.json`'s version; `docs/live-test-runs.md` has a `skip` row with "ended on vX" in its note.
- **Cause:** the clean installs take the public stable and upgrade to the public latest, not this checkout. The release under test is not public yet, or failed to publish, or `latest` has moved past it. These runs used to be recorded as passes on the checkout's version, so the gate cleared on older code.
- **Fix:** publish the release and run it again. If it is published but not the latest: `node scripts/live.mjs run clean-install -- --upgrade-to vY`.
- **Fixed in:** `v2.172.0`
- **Code:** `scripts/live.mjs` — `endedOn`, `resultOf`

### A clean-install live test says "the VM stopped by itself" or "the VM was not ready after 60 tries"
- **Check:** the run prints the machine's load average and points to `journalctl -u snap.lxd.daemon | grep 'Instance stopped'`; the run's `vm-stopped.log` under `~/hatchabot-clean-install/` holds what could be read for that VM.
- **Cause:** the failure is the VM's or the machine's, before or apart from anything Hatchabot did. Why VMs stop by themselves is not known: it was seen on Ubuntu 22.04 VMs at a load average of 36–39, and once (2026-12-17) at a load average of about 2, so load is not the cause, or not the only one. LXD logs only `reason=disconnect`, and the machine's own log shows no crash or out-of-memory kill.
- **Fix:** run it again (`node scripts/live.mjs run <name> -- <its arguments>`); a rerun has passed each time so far. If it stops again on the rerun, keep both runs' `vm-stopped.log`.
- **Fixed in:** `v2.172.0`
- **Code:** `scripts/clean-install-test.sh` — `vm_failed`, `vm_stopped`, `save_vm_log`

### A clean-install live test says "the VM has no internet"
- **Check:** the lines under it say what was found: no default route, no answer from LXD's bridge, this machine offline too, or Docker's firewall. "LXD did not answer" means nothing was found out about the VM's network: the machine was too busy to say. Only that last one prints the two `iptables` commands. If it could not read the firewall without a password, look with `sudo iptables -S DOCKER-USER` and `sudo iptables -S FORWARD`.
- **Cause:** the VM's 24 pings failed after it was ready (two minutes at the least, longer when pings are dropped; the message says how long it was). The message used to blame Docker's firewall for any failed ping, and the ping could run before cloud-init was done.
- **Fix:** whichever the lines name. For Docker's firewall, the two commands it prints, once per boot.
- **Fixed in:** `v2.172.0`
- **Code:** `scripts/clean-install-test.sh` — `net_why`

### CI's `privacy` job names a value at `file (commit <sha>)` that the change no longer has, or says "✗ incomplete: … git could not read it"
- **Check:** the job's log; `git show <sha>` shows the value added in that commit and taken out by a later one.
- **Cause:** the job read only the change's end result, so a value added in one commit and removed in the next passed while staying public in the history; and a git command that failed read as an empty, clean change (a branch's first commit always did).
- **Fix:** for a hit, rewrite the branch so no commit carries the value (squash or amend it out), then push again. For incomplete, re-run the job; a range of more than 1,000 commits is split into smaller pull requests.
- **Fixed in:** `v2.162.0`
- **Code:** `scripts/privacy-ci.mjs` — `scanRange`, `numstatFiles`

### `Privacy watch` fails on an old release's notes
- **Check:** the hit says `release v… body`, for a release published long before the watch's two days.
- **Cause:** release notes were judged by the date the release was published, so an edit to an old release's notes was never read; GitHub keeps no date a release was last edited, so now every release note is read each day.
- **Fix:** edit that release's notes on GitHub to use a made-up value, then run the watch again by hand.
- **Fixed in:** `v2.162.0`
- **Code:** `scripts/privacy-ci.mjs` — `watchMain`

### The installer or an upgrade says the bundle does not match the release's manifest
- **Check:** `scripts/release-manifest.sh asset vX.Y.Z <downloaded bundle> hatchabot-vX.Y.Z-<platform>.tar.gz` says it does not match; compare `wc -c` and `sha256sum` of the download with the manifest's entry. The installer says "the bundle does not match the release's manifest — not using it"; an upgrade says "the release's manifest does not vouch for it" and exits 3.
- **Cause:** the downloaded bundle is not the one the release vouched for: a truncated or altered download, or a proxy rewriting it.
- **Fix:** run the installer or `hatchabot upgrade` again, from another network if it repeats. If it still differs, report it; do not bypass the check. The installer has already fallen back to the native install.
- **Fixed in:** `v2.159.0` (#38)
- **Code:** `install.sh` — `install_bundle`, `mf_matches`; `scripts/release-manifest.sh` — `asset`

### The release's manifest is "not a readable manifest" and is refused
- **Check:** `curl -sSL https://github.com/hatchabot/hatchabot/releases/download/vX.Y.Z/release-manifest.json | head` shows a sign-in page, a proxy's page, or a different `"tag"`.
- **Cause:** what came back was not that release's manifest (a captive portal, a proxy, or the wrong file). Hatchabot refuses it rather than fall back to the weaker `.sha256` check.
- **Fix:** sign in to the network or go around the proxy, then run it again.
- **Fixed in:** `v2.159.0` (#38)
- **Code:** `scripts/release-manifest.sh` — `load`, `mf_valid`

### "has no release-manifest.json, though every release from v2.159.0 on has one"
- **Check:** `scripts/release-manifest.sh get vX.Y.Z` prints that line and exits 2; `curl -sSI https://github.com/hatchabot/hatchabot/releases/download/vX.Y.Z/release-manifest.json` answers 404. The installer says "release vX.Y.Z has no manifest … not using the bundle"; an upgrade stops with exit 3; Settings → Advanced → Runtime images or **Install image** says the release has no release manifest.
- **Cause:** a release from v2.159.0 on always carries its manifest, so a 404 means it is missing from where it was fetched: a release still being published, a mirror (`HATCHABOT_BUNDLE_BASE`) without it, or a release that was tampered with. Before v2.160.0 any 404 was taken as an old release, and the `.sha256` beside the bundle or the image's moveable tag was trusted instead.
- **Fix:** wait a few minutes and run it again (a release being published); with a mirror, copy the release's `release-manifest.json` to it. If GitHub's release page has no manifest, report it; do not work around the check. `BUILD_LOCAL=1 ./scripts/build-runtime-image.sh` builds the runtime image here without trusting anything published.
- **Fixed in:** `v2.160.0`
- **Code:** `scripts/release-manifest.sh` — `mf_required`, `load`; `install.sh` — `install_bundle`; `src/providers/releaseManifest.ts` — `manifestRequired`, `releaseManifest`

### "Could not fetch the release's manifest" during an install, upgrade or image pull
- **Check:** `curl -sSI` of the manifest's address fails, or answers something other than 200 or 404.
- **Cause:** no network to GitHub, or a server error. Only a 404 means "this release has no manifest", and only for a release from before manifests (before v2.159.0); anything else is refused, never skipped.
- **Fix:** try again later; an upgrade retries on its own (exit 3). An image pull for a release whose manifest was kept on this machine works offline.
- **Fixed in:** `v2.159.0` (#38)
- **Code:** `scripts/release-manifest.sh` — `mf_fetch`; `src/providers/releaseManifest.ts` — `releaseManifest`

### The published runtime image is refused: its OpenClaw version is not the manifest's
- **Check:** `scripts/release-manifest.sh image vX.Y.Z`, then `docker inspect <that reference> --format '{{ index .Config.Labels "org.agentclaw.openclaw-version" }}'`.
- **Cause:** the image at the manifest's digest does not carry the OpenClaw version the manifest names, or the manifest itself was refused. Either way Hatchabot will not use the published image.
- **Fix:** `BUILD_LOCAL=1 ./scripts/build-runtime-image.sh` builds it from source; report the release.
- **Fixed in:** `v2.159.0` (#47)
- **Code:** `scripts/build-runtime-image.sh` — `use_pulled`; `src/providers/releaseManifest.ts` — `publishedRuntimeImage`

### Install image on a runner says there is no published image of this version to pull
- **Check:** this machine's `hatchabot-runtime:latest` carries a different OpenClaw version than the release's manifest names (a candidate OpenClaw).
- **Cause:** a runner with another CPU can only take the published image the release vouches for, and a candidate OpenClaw has none.
- **Fix:** build the image on the runner itself, or use the release's own OpenClaw version on that runner.
- **Fixed in:** `v2.159.0` (#47)
- **Code:** `src/orchestrator/machines/runnerSetup.ts` — `installRuntimeImage`

### A setting saved in the app is gone again, although the save said it worked
- **Check:** two settings were saved close together (Settings → Hosts → Defaults, rebuild policy, backup drills, public access); `grep HATCHABOT_<NAME> .env` lacks one of them. A leftover `.env.tmp` beside `.env` is a sign of the same race.
- **Cause:** each save read the whole `.env`, changed its line and renamed a shared `.env.tmp` over the file; two saves at once each wrote their own snapshot, so the later one put back the other's old value (or renamed the other's half-written copy).
- **Fix:** upgrade, then save the missing setting again. Saves to one `.env` now run one at a time, each through its own staging file; a stale `.env.tmp` can be deleted.
- **Fixed in:** `v2.160.0` (#160)
- **Code:** `src/config/envFile.ts` — `withEnvFileLock`, `replaceEnvFile`; `src/ops/tailnet.ts` — `writeEnvVar`, `unsetEnvVar`

### The log says `env.sync_refused` "… has a value on more than one line"
- **Check:** `.env` has a value in quotes that continues on the next line (`NAME="first` / `second"`) or a line ending in `\`.
- **Cause:** at each start Hatchabot puts `.env` in order line by line. Before v2.160.0 it moved the continuation line under "Other settings", which changed that value while the tidy reported it safe.
- **Fix:** nothing is lost: the file is now left exactly as it is. To have it tidied, put the value on one line. If an older release already split one, put its lines back together from the newest `.env.bak-*` copy.
- **Fixed in:** `v2.160.0` (#79)
- **Code:** `src/config/envFile.ts` — `multilineSetting`, `syncEnvText`

### On a Mac, a setting in `.env` went back to an older value after a start (the log may say `env.sync_refused` "would change …")
- **Check:** `.env` sets the same name twice, once as `export NAME=…` and once as plain `NAME=…`, the plain one lower down.
- **Cause:** at each start Hatchabot puts `.env` in order and moves lines it does not understand, such as `export …`, under "Other settings" at the end. The macOS launcher reads the file as a shell does, where the last line wins, so the old `export` line took over again.
- **Fix:** upgrade: such a file is now left as it is, with `env.sync_refused` naming the setting. Remove the `export` line you no longer want (or the word `export`). If an older release already reordered it, the newest `.env.bak-*` copy has the order as you wrote it.
- **Fixed in:** `v2.162.0`
- **Code:** `src/config/envFile.ts` — `sourcedValues`, `syncEnvText`

### On a Mac, a `.env` value changed after a start: it named a lowercase variable, used `$((…))`, or had a quote after other text
- **Check:** `.env` has a line such as `PORT=$my_port` with `my_port=…` above it, `PORT=$((BASE_PORT+1))`, or a value like `NAME=text"first` that closes its quote on the next line; the newest `.env.bak-*` copy has the old order.
- **Cause:** at each start Hatchabot puts `.env` in order. It checked only for `$NAME` with an upper-case name, and for a quote at the start of a value, so it moved a lowercase line or an arithmetic one below the setting that used it, and split a value whose quote opened part-way through. The macOS launcher reads the file as a shell does, and got another value (or none).
- **Fix:** upgrade: such a file is now left as it is, with `env.sync_refused` naming the setting. If an older release already reordered it, put the lines back from the newest `.env.bak-*` copy, or write each value out in full. The log line "… has a quote part-way through its value that is not closed on its line" also comes on Linux, where systemd reads that quote as a plain character (`NAME=the family's house` is one line to the service): there it is only a warning that the file is not tidied. Write the value in double quotes (`NAME="the family's house"`) to let the tidy run.
- **Fixed in:** `v2.171.0`
- **Code:** `src/config/envFile.ts` — `multilineSetting`, `syncEnvText`, `assignments`

### On Linux the service does not start when Hatchabot is installed in a folder with a % in its name
- **Check:** the install's path has a `%` (or a `$`) in it; `systemctl --user status hatchabot` says the program "is not executable: No such file or directory", naming another folder; `grep -E '^(WorkingDirectory|ExecStart)' ~/.config/systemd/user/hatchabot.service` shows a single `%`.
- **Cause:** systemd reads `%q`, `%h` and the like in a unit as specifiers, and `${NAME}` in a program's arguments as a variable. The installer wrote the folder into the units as it is, so systemd looked in another folder.
- **Fix:** upgrade and run `./scripts/install-service.sh` again (and `./scripts/follow-channel.sh --install <channel>` if you use it), or move the install to a folder without `%`. The units now carry the folder with `%` doubled, and `$` doubled in a program's arguments.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/systemd-quote.sh` — `systemd_quoted`, `systemd_arg`; `scripts/install-service.sh`; `scripts/follow-channel.sh`; read back by `install.sh`, `scripts/uninstall.sh` and `src/ops/autoUpgrade.ts` — `autoUpgradeStatus`

### A new terminal says "hatchabot: command not found" after installing, when the home folder's name has a $ or a backtick in it
- **Check:** `tail -n 3 ~/.bashrc` (or `~/.zshrc`) shows the `# hatchabot CLI` line with an unescaped `$`, backtick or quote in the path; `echo "$PATH"` in a new terminal lacks your `~/.local/bin`.
- **Cause:** `link-cli.sh` wrote the folder inside the line's double quotes as it is, so every new shell expanded the `$…` (or ran the backticks) and put another folder on the PATH.
- **Fix:** upgrade and run `./scripts/link-cli.sh` again, then delete the old `# hatchabot CLI` line from the profile. The line now escapes `$`, backticks, quotes and backslashes, as the launchers do.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/link-cli.sh`

### Releasing: a tag made with `scripts/release.sh` has not reached the public repo
- **Check:** `./scripts/channels.sh` marks it `not-published`; the publisher's issues (`cksci/publisher`) have a digest issue `hatchabot vX.Y.Z publishes at <time>`, or an issue saying it was blocked or could not be gated.
- **Cause:** a release reaches the public repo only through the publisher: it gates the tag on its next run, waits an hour, and publishes on the first run after that. GitHub starts its scheduled runs hours apart. A gate hit stops the release for good; a `reject` label or the `HOLD` variable keeps it back.
- **Fix:** none needed for a release still waiting; to go sooner, start a run: `gh workflow run publish.yml -R cksci/publisher` (or Actions → publish → Run workflow in the browser). Blocked: fix what the issue names (rule, path, line; never the value) and release the next patch version. Held: clear `HOLD`.
- **Fixed in:** —
- **Code:** `scripts/release.sh` — `refs/tags/$TAG`; `docs/releasing.md` — `How a release reaches the public repo`

### Releasing: the publisher's issue "hatchabot: vX.Y.Z: the gate could not finish" says "the candidate's publish.toml differs from the publisher's copy (exclude)"
- **Check:** the issue in `cksci/publisher` names `publish.toml` and the keys that differ (`exclude`, `wait_hours`, …); in the dev clone, `git diff <the last release that published> vX.Y.Z -- publish.toml` shows a change since. `kit preflight hatchabot --tag vX.Y.Z` (the owner runs it: it reads the publisher's copy) says the same before a tag. A fast-lane tag says it as `channels-…: fast lane could not finish`.
- **Cause:** the publisher keeps its own copy of `publish.toml` (`projects/hatchabot.toml` in `cksci/publisher`), and its gate requires the tagged commit's `publish.toml` to equal it, compared as parsed TOML. A change landed in the dev repo alone (for v2.191.0, a path added to `exclude`) never reaches the copy, so the tag stays incomplete on every run until the owner changes it. Nothing before the tag said so: neither this machine nor the dev repo's token can read the copy, and `scripts/release.sh` compared nothing.
- **Fix:** the owner sets `projects/hatchabot.toml` on `cksci/publisher`'s `main` to the tag's `publish.toml` (`git show vX.Y.Z:publish.toml`), then waits for the next publisher run or starts one (`gh workflow run publish.yml -R cksci/publisher`): the gate finishes and the release's wait starts. Before changing the copy, let any older release still waiting publish: a changed copy strands every candidate gated under the old one (publish kit backlog B-010) until a newer release publishes and supersedes it. Since the fix, `scripts/release.sh` stops before tagging, with exit 4 and `✗ publish.toml at <sha> has changed since vA.B.C, the last release tag`, and prints the file to set the copy to and the releases and fast-lane tags still waiting; once the copy matches, run `scripts/release.sh X.Y.Z --publisher-copy-matches`. `scripts/promote.sh` stops the same way before a fast-lane tag (`HATCHABOT_PROMOTE_PUBLISHER_COPY_MATCHES=1` goes on). docs/releasing.md, "A change to `publish.toml`", has the order.
- **Fixed in:** `v2.192.0`
- **Code:** `scripts/publisher-copy.sh` — `publisher_copy_check`, `PUBLISHER_COPY_MATCHES`, `publisher_copy_clear`; `scripts/release.sh` — `--publisher-copy-matches`; `scripts/promote.sh` — `copy_check`, `HATCHABOT_PROMOTE_PUBLISHER_COPY_MATCHES`

### Releasing: the publisher blocked a release for a fingerprint hit across two lines (`path:N-N+1`)
- **Check:** the publisher's issue for the release names a fingerprint hit at two lines in a row, such as `docs/features.md:9-10`, and the release passed `scripts/release.sh`'s own privacy check.
- **Cause:** a private name was wrapped onto the next line, in a paragraph or a comment. The publisher's gate reads each line break, but the privacy check here read a line at a time, so the name went through the pre-push hook and CI's `privacy` job.
- **Fix:** reword each place it names, describing the agent or person by kind, and release the next patch version. Don't put the name in the CHANGELOG, the release notes or a commit message. To find others before tagging, run `git ls-files -z | xargs -0 node scripts/privacy-check.mjs --text`. It prints each hit masked; the owner's own address in `scripts/privacy-identity.txt` is expected there.
- **Fixed in:** `v2.164.3`
- **Code:** `scripts/privacy-check.mjs` — `scan`; `scripts/privacy-ci.mjs` — `scanAcross`, `scanText`, `scanRange`

### Releasing: the publisher blocked a release for a `[fingerprint] M` (machine) hit that the local check passed
- **Check:** the publisher's issue names `[fingerprint] M` lines, and `node scripts/privacy-check.mjs --text <file>` on those files says they name nothing private. Its `not covered:` line says `machine names seen before (no record yet …)`, or the result is `✗ incomplete: the record of machine names seen before … could not be read` (exit 3).
- **Cause:** the local check read machine names only from the peers `tailscale status` listed at that moment. The publisher gates with the names from its last `kit values sync`, so a machine that has left the tailnet since was still in its set, and the hit showed up only an hour after the tag.
- **Fix:** reword each line it names, using a made-up host such as `Sams-Notebook`, and release the next patch version. The check now keeps every machine and tailnet name it has seen in `~/.config/hatchabot/privacy-machines.json` (mode 600, never in a repo) and checks those too. The record starts the first time it runs on a machine, so a machine that left before then is not in it: add its name to the file's `machine` list by hand. An unreadable record stops the check (exit 3) until it is moved aside; docs/releasing.md, "The privacy check", says how to forget a machine.
- **Fixed in:** `v2.174.0`
- **Code:** `scripts/privacy-check.mjs` — `tailnetValues`, `seenMachinesFile`

### `scripts/promote.sh`: "vX.Y.Z is not published yet (the public repo has no such tag)"
- **Check:** `git ls-remote --tags public refs/tags/vX.Y.Z` prints nothing.
- **Cause:** only a published release can be moved to a channel, and the publisher has not pushed it yet (above). The publisher's fast lane would refuse a `channels.json` naming it.
- **Fix:** wait until it is published (`./scripts/channels.sh` no longer marks it `not-published`), then promote it.
- **Fixed in:** `v2.164.0`
- **Code:** `scripts/promote.sh` — `PUB_TAG`

### `scripts/promote.sh`: "CI failed on vX.Y.Z" right after "CI for vX.Y.Z is still running — waiting for it…", though the run passes
- **Check:** `gh run list --repo cksci/hatchabot-dev --workflow ci.yml --limit 3` shows the run in progress or passed; `gh run watch <id>` fails with "Resource not accessible by personal access token"; `gh auth status` shows a `github_pat_` token.
- **Cause:** promote waited with `gh run watch`, which reads the check-run annotations that a fine-grained token cannot read (HTTP 403); its failure was taken for a failed run. `scripts/release-check.sh` had the same wait and was fixed in v2.166.1.
- **Fix:** upgrade the checkout: promote now polls the run listing until the run finishes (up to `HATCHABOT_CI_WAIT_SECS`, 45 minutes), as release-check does. On an older checkout, wait until the run has passed, then promote again.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/promote.sh` — `ci_gate`, `HATCHABOT_CI_WAIT_SECS`

### `scripts/release.sh` or `scripts/promote.sh`: "No remote 'public' for the public repo"
- **Check:** `git remote -v` lists no `public`.
- **Cause:** a clone made before the dev repo, or a fresh clone of the dev repo: the scripts read the public repo (tags, `channels.json`) through a read-only remote.
- **Fix:** `git remote add --no-tags public https://github.com/hatchabot/hatchabot.git && git remote set-url --push public DISABLED`.
- **Fixed in:** `v2.164.0`
- **Code:** `scripts/release.sh` — `HATCHABOT_PUBLIC_REMOTE`; `scripts/promote.sh` — `HATCHABOT_PUBLIC_REMOTE`

### `scripts/land.sh` waits until its timeout though the pull request's checks passed
- **Check:** `gh pr checks <number> --repo cksci/hatchabot-dev` says "Resource not accessible by personal access token"; `gh auth status` shows a `github_pat_` token.
- **Cause:** `gh pr checks` reads the check-runs API, which needs a permission ("Checks") that fine-grained personal tokens cannot have; the machine's everyday token is one (publish kit D8). Before this fix, `land.sh` saw no checks and kept waiting.
- **Fix:** upgrade the checkout: `land.sh` reads the jobs of the commit's Actions runs on its branch, and the commit's statuses (the token's Actions and Commit statuses read access). To land a pull request already waiting: `gh pr merge <url> --rebase --delete-branch` once its CI run passed, then `git pull --rebase`.
- **Fixed in:** `v2.164.2`
- **Code:** `scripts/land.sh` — `checks`

### `scripts/land.sh` said a failed pull request "is closed and its branch deleted", but it is still open (and may merge)
- **Check:** `gh pr list --repo cksci/hatchabot-dev --state open` still lists the `land/…` pull request, with auto-merge on; `git ls-remote --heads origin 'land/*'` still has its branch.
- **Cause:** on a failed check land.sh turned auto-merge off and closed the pull request, ignoring whether either request worked, and then said it was closed. When GitHub refused both (an outage, a token without the right), the pull request stayed open with auto-merge on, and a failed check that is not a required one does not stop GitHub merging it.
- **Fix:** close it: `gh pr close <url> --repo cksci/hatchabot-dev --delete-branch`. From v2.168.0 land.sh asks GitHub afterwards: closed is said only when GitHub says so; otherwise it names the pull request, says whether auto-merge is still on, gives the command to close it, and exits 3 (promote.sh then says the promote's pull request is still open).
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/land.sh` — `fail`

### After `scripts/promote.sh`, the channel moved but the runtime image's `:stable` (or `:beta`) did not (before v2.164.0: "Moving the image :stable failed")
- **Check:** the public repo's Actions → Promote images: a run for the `Update channels` push failed, or none ran yet because the publisher has not copied `channels.json` (the public `channels.json` still names the old release).
- **Cause:** the image alias moves on the public repo, when the publisher's fast lane pushes `channels.json`; a release made before `release-manifest.json` has no image to move by digest. A move fails on a registry error, a missing attestation, or a `:vX.Y.Z` that names another digest (the run says which).
- **Fix:** wait for the fast lane (start a publisher run to go sooner). A failed move: Actions → Promote images → Run workflow, with the version and the alias (and "allow backwards" for a rollback).
- **Fixed in:** `v2.164.0`
- **Code:** `.github/workflows/promote-images.yml` — `plan`, `allow_backwards`

### Going back past an upgrade that changed the database's form: the copy its first start saved ("a copy of it as it was (vX.Y.Z's form) is in …"), or "Could not save a copy of … Hatchabot is not starting"
- **Check:** the service log after the upgrade (`journalctl --user -u hatchabot -n 50`, or `data/server.log` on a Mac) has "Saving a copy of <database> … before schema step N", then "Schema step N changes the database in a way a release before this one cannot read, so a copy of it as it was (vA.B.C's form) is in <database>.from-vA.B.C.<time>"; when a CLI command (`hatchabot accounts …`) was the first to open the new release, those lines were in its output instead. `ls -l data/hatchabot.sqlite.from-*` (`data/agentclaw.sqlite.from-*` on an install from before the rename, or beside the database `HATCHABOT_DB` names) lists the copies. While that start is still at it, `cat data/hatchabot.sqlite.schema-work.*` shows its pid and what it is doing, and an upgrade or a deploy said "Hatchabot's start is copying its database before a change to its form, or making that change …: waiting for it". A start that fails there and is restarted again and again (a crash loop): the log repeats "Saving a copy of …" every few seconds, `ls -l data/hatchabot.sqlite.from-*` shows copies made seconds apart, and the upgrade or the deploy said "Hatchabot's start restarted while changing its database …: not waiting longer for it" before it put the release before back. Or the upgrade rolled back, the service log lines it printed say "Could not save a copy of <database> before schema step N … Hatchabot is not starting, and has changed nothing in the database", and the install is still on the release before (the version in its `package.json`).
- **Cause:** a release can change the database in a way an older one cannot read (a schema step marked `additive: false`; the older release then refuses to start on it, "This database was written by a newer Hatchabot"). The first start of such a release, before it changes anything, copies the database beside it, readable by its user only, named for the release that gave the database the form the copy has (the one recorded for its newest step; `schema-<n>` when none is): the release the install was on is that one or a later one. It does this however the release got there: an upgrade from any release, the channel timer, a deploy, or by hand. That start takes longer by the copy's time (about a second per few hundred MB on an SSD, much longer on an SD card or a hard disk) and the steps'. From before the copy until the steps are done, or the start failed, each process at it keeps a marker of its own beside the database, `<database>.schema-work.<pid>` (its pid, since when, and what it is doing; a `hatchabot` command run meanwhile has its own); a marker whose process is gone, or that was written before the machine last started, is passed over, and the next start removes it. What waits for it: an upgrade (`hatchabot upgrade`, the channel timer) restarts through the new release's `scripts/restart.sh`, whose health check waits 60 s, and while a start it saw busy is still alive, 60 s again from each probe, but never past 30 minutes from the start of its wait (`HATCHABOT_RESTART_COPY_WAIT_SECS`), nor less than the 60 s; a deploy (`scripts/deploy-release.sh`) waits the same way, 90 s and up to 30 minutes. A first start that fails, after its copy or in its steps, ends its marker, and the wait then gives it the usual 60 s (90 s for a deploy) before the release before is put back, so that rollback comes that much later. A start restarted while it changes the database (systemd starts a failed one again every few seconds, and each try copies again) is not waited for: the wait says so and ends the usual time after the first start was last busy. One rare case looks the same: when a `hatchabot` command of the new release opens the database in the seconds after the restart, before the service has written its own marker, and that command ends without finishing the steps, the service's own copy is then taken for a restart and not waited for; on a slow disk the upgrade or deploy then rolls back. Upgrade again with no `hatchabot` command running. The timer that follows the newest release runs the deploy script of the release it deploys, and `hatchabot deploy` (the development machine's) the development checkout's, so a deploy waits once the script that runs has this. A start nothing waits for (a reboot, systemd's or launchd's own restart, `systemctl --user restart` by hand) just answers later. It copies only when the folder has room for the copy and some to spare (a tenth of its size, and at least 64 MB); otherwise it says so before it writes anything. A Mac's purgeable space is not counted as free. A folder whose file system cannot say how much room it has (some network or FUSE ones) is copied to, and a copy that runs out of room, or past a disk quota, is said as a full disk. The newest three copies are kept, and `scripts/uninstall.sh --purge` removes them with the database. Each start that runs such a step and then fails makes another copy at its next try, of the database as it then was, so a release that kept failing can have left several. When the copy cannot be made, the start runs no step and ends with that message; the upgrade's (or the deploy's) health check finds the release did not come up and puts the release before back, on the database as it was.
- **Fix:** to go back after such an upgrade: stop the service (`systemctl --user stop hatchabot`, or `launchctl unload ~/Library/LaunchAgents/com.hatchabot.control-plane.plist` on a Mac); set the database as it is now aside, outside `data/` (`mv data/hatchabot.sqlite ~/hatchabot.sqlite.newer`, and its `-wal` and `-shm` files with it), so that `uninstall --purge` never takes it for another install's database; copy the saved one into its place (`cp data/hatchabot.sqlite.from-vA.B.C.<time> data/hatchabot.sqlite`); then `hatchabot upgrade` to the release you were on (vA.B.C, or one after it and before the release that changed the form), which starts the service again. What the service wrote after that start is not in the copy. When the copy could not be made: a full disk names the room needed in the database's folder, so free it (the copies kept there from earlier upgrades, `hatchabot.sqlite.from-*`, can go, oldest first); otherwise fix what the message names (`hatchabot doctor`); then upgrade again.
- **Fixed in:** —
- **Code:** `src/store/schemaCopy.ts` — `copyBeforeSchemaSteps`, `beginSchemaWork`, `writerRunning`, `pruneSchemaCopies`, `schemaCopyName`, `SchemaCopyError`, `SCHEMA_COPIES_KEPT`, `COPY_SPARE`, `SCHEMA_WORK_SUFFIX`; `src/store/store.ts` — `prepareSchema`; `src/index.ts` — `SchemaCopyError`; `src/store/schemaVersion.ts` — `SCHEMA_STEPS`; `scripts/service-env.sh` — `schema_work_live`, `schema_work_going`, `schema_work_wait`, `boot_secs`; `scripts/restart.sh` — `schema_work_wait`, `data/server.log`; `scripts/deploy-release.sh` — `serving_wait`; `scripts/uninstall.sh` — `rm_db`, `other_databases`

### The installer's "Open Hatchabot" link reads http://…:"8123" and does not open
- **Check:** `.env` has the port in quotes (`PORT="8123"` or `PORT='8123'`) or with a comment after it; the link (and `hbt` without `--url`) uses the port with its quotes.
- **Cause:** `first-run-link.sh` and `setup-host.sh` took everything after `PORT=` as the port, quotes and comment included. The service itself reads the quoted value fine.
- **Fix:** open `http://<this machine>:8123` by hand, or write the line as `PORT=8123`. Since the fix, both scripts drop the quotes. Since `v2.193.0` they read the port as the service does: on Linux a comment after the value is part of it, as systemd keeps it, so the service listens on 8080 and the link says so (see "A setting differs between the Linux service and restart.sh"); on a Mac the comment is dropped, as there.
- **Fixed in:** `v2.164.2`
- **Code:** `scripts/first-run-link.sh`, `scripts/setup-host.sh`

### The installer's "Open Hatchabot" link is http:// with no setup code, though Hatchabot serves HTTPS itself or listens on one address
- **Check:** `.env` sets `HATCHABOT_TLS_CERT`, or `HATCHABOT_BIND` to one address; the installer said "did not answer on port … yet", or printed a link without `#setup=`; `https://<bind address>:<PORT>` opens.
- **Cause:** `first-run-link.sh` always asked `http://127.0.0.1` and printed `http://` links, so it never reached a native-TLS listener or one bound to a LAN address, and could not tell that the first account needed its setup code.
- **Fix:** open `https://<this machine or bind address>:<PORT>` by hand; the setup code is in `journalctl --user -u hatchabot | grep 'first-run setup code'`. Since the fix, the link asks the listener as `restart.sh` does: https when it serves TLS, at the bind address when it is one host, and a loopback-only listener gets no LAN link.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/first-run-link.sh` — `env_named`, `PROBE_HOST`

### The service log says ".env … would be read in another order — left as it was" or "has a value on more than one line"
- **Check:** `journalctl --user -u hatchabot | grep -i 'left as it was'`; the `.env` has a value with `$` outside single quotes (`PORT=$MY_PORT`), or an `export NAME="…` value that runs over several lines.
- **Cause:** the start-up tidy reorders lines. With a `$` in force, a shell that sources the file (the macOS launcher) reads another value once the lines move; an exported value over several lines was read line by line, as if its lines were settings of their own. Before the fix the tidy went ahead and changed the value.
- **Fix:** nothing breaks: the file is left as written and Hatchabot runs on it. To let the tidy run again, write each value out in full (KEY=VALUE on one line, no `$VAR`; the file's header says so). If a value already changed on an older version, put it back by hand.
- **Fixed in:** `v2.164.2`
- **Code:** `src/config/envFile.ts` — `syncEnvText`, `multilineSetting`

### A deploy or upgrade fails every time on ".git/index.lock: File exists" after it was killed
- **Check:** `ls <install>/.git/index.lock` finds it, and `~/.local/state/hatchabot/upgrade-*.from` is there beside the lock: a deploy or upgrade was killed (SIGKILL, a power cut) in its `git checkout`. The output says "index.lock is in the way" or "index.lock is held, so nothing was changed".
- **Cause:** a killed git leaves its lock, every later checkout fails on it, and a plain checkout back kept the files it had rewritten, so later runs refused them as local changes.
- **Fix:** upgrade, then run it again. A deploy or upgrade now writes in its record which git it started, and removes the lock only when that git is gone, no other git is running in the checkout (a `git commit` waiting in its editor holds it for as long as the person takes), the lock is no older than the record and a couple of minutes old; it then puts every tracked file back (`.env` and `data/` are not touched). A tracked file that matches neither release, such as a hand edit made since the kill, is copied first and named: the copy is in `~/.local/state/hatchabot/upgrade-*.kept-<time>/`. A lock it cannot show is its own stays and is named: check no git is running there (`pgrep -a git`), then `rm <install>/.git/index.lock`. One left by a kill under an older release is that case. When only git was killed, the run puts the dependencies back at once and a later run clears the lock.
- **Fixed in:** `v2.172.0`
- **Code:** `scripts/upgrade-helpers.sh` — `git_running_here`, `clear_own_index_lock`, `save_other_edits`, `repair_tree`, `checkout_recorded`; `scripts/deploy-release.sh` and `scripts/upgrade.sh` call them

### An install pinned to a version stays half upgraded although its channel timer runs
- **Check:** `data/channel` holds a version (`v2.31.3`), a `hatchabot upgrade vX.Y.Z` was killed part-way, and `.swapping` in the install or `~/.local/state/hatchabot/upgrade-*.from` is there; `journalctl --user -u hatchabot-follow-channel` shows the timer doing nothing.
- **Cause:** the timer left a pinned install alone before it looked for an upgrade to repair, so only the next `hatchabot upgrade` by hand repaired it.
- **Fix:** upgrade, or run `hatchabot upgrade` once by hand. The next tick now puts the earlier release back and finishes the upgrade to the release pinned; after that the timer leaves the pin alone again. From `v2.173.0`, if it cannot finish, the pin comes off (see `hatchabot upgrade vX.Y.Z` failed, above).
- **Fixed in:** `v2.172.0`
- **Code:** `scripts/follow-channel.sh` — `PINNED`

### The follow-latest timer fails every tick with "Not deploying" after a hand deploy was killed
- **Check:** `~/.local/state/hatchabot/upgrade-*.from` is there, and either `journalctl --user -u hatchabot-follow-latest` repeats "Not deploying vX.Y.Z", or the deploy killed was of a tag newer than the newest followed one (an rc) and the timer says nothing at all.
- **Cause:** the timer asked whether the newest tag may be deployed before it repaired anything, and passed over a checkout ahead of the newest tag, so the repair in `deploy-release.sh` never ran.
- **Fix:** upgrade, or `scripts/deploy-release.sh <the release it was on>` by hand. The timer now puts the release the killed deploy came from back with that release's own deploy script, running none of the refused tag's code, and does not take a checkout backwards to reach the newest tag. That reinstalls and restarts the release once.
- **Fixed in:** `v2.172.0`
- **Code:** `scripts/follow-latest.sh` — `repair_cut`, `CUT_FROM`

### An upgrade stops with "Could not move <install>/<folder> aside." on a bundle install
- **Check:** `findmnt <install>/<folder>` (on a Mac, `mount | grep <install>`) shows that folder is a mount point, one the release replaces, such as `node_modules` on its own disk. `mv` says "Device or resource busy".
- **Cause:** a bundle upgrade moves each of its folders aside, and a mount point cannot be moved. The upgrade stops, the earlier release goes back and nothing on the mount is touched, but every later try stops the same way.
- **Fix:** nothing to repair: unmount that folder, or point the mount somewhere the release does not own (`data/` and `.env` are never replaced), then `hatchabot upgrade`. A mounted folder inside the install cannot be upgraded in place, so this stays a refusal.
- **Fixed in:** —
- **Code:** `scripts/upgrade.sh` — `restore_prev`, `not_ours`

### After `uninstall.sh --purge`, a `restore-safety` folder is left in the backup folder, with an agent's whole volume in it
- **Check:** `ls <backup folder>` shows `restore-safety` or `restore-safety-<16 hex>` holding a `.tgz`, and the purge printed `kept <that folder>: a restore's safety copies`.
- **Cause:** a restore held, or one that could not be undone, keeps a copy that may be an agent's only good state. It is unencrypted and holds the agent's tokens. A purge without `--backups` keeps it. Even with `--backups`, a purge can only recognise this install's folder by its key: not a folder from before folders were per install, one made under an old key, or a second purge after the first removed `.env`.
- **Fix:** if you may still need the agent, restore from that copy first. Otherwise delete the folder, after checking it is not another install's, and rotate the tokens that agent held if the disk may have been read.
- **Fixed in:** —
- **Code:** `scripts/uninstall.sh` — `OWNER`; `scripts/backup-owner.sh` — `key_owner`; `src/orchestrator/backups/backupFiles.ts` — `restoreSafetyDir`

### After `uninstall.sh --purge`, a `move-copies` folder is left behind, with an agent's whole volume in it
- **Check:** `ls <data folder>` shows a `move-copies` folder holding a `.tgz` or `.tgz.part`, and the data folder stayed because it is not Hatchabot's own or is also the backup folder. The service was killed during a move (uninstall stopping it is one way).
- **Cause:** that copy is unencrypted and holds the agent's tokens. The only cleanups were in the running process and at its next boot, and after a purge there is no next boot. A purge that kept the data folder removed only the database.
- **Fix:** `v2.188.1` and later remove only this database's `move-copies-<database mark>` folder during `--purge`, with or without `--backups`. Legacy unmarked folders and other databases' copies are retained because their ownership is unknown. Delete a retained folder by hand only after confirming it is yours and no move is running; rotate the tokens that agent held if the disk may have been read. Earlier releases removed the unmarked folder automatically.
- **Fixed in:** `v2.172.0`
- **Code:** `scripts/uninstall.sh`; `src/orchestrator/backups/backupFiles.ts` — `newMoveCopy`, `sweepMoveCopies`

### An interrupted deploy stays broken while the latest-release timer cannot reach the repository
- **Check:** the latest-release timer reports a failed fetch and an interrupted deploy record remains beside the upgrade lock; the previous release and saved dependencies are still local.
- **Cause:** the timer fetched tags before checking whether the checkout needed local repair. A failed fetch prevented that repair.
- **Fix:** use a build with this fix: the timer can run the previous release's local rollback even when fetching fails or no stable tag exists. It does not deploy a cached newer release while offline.
- **Fixed in:** `v2.185.1` (HB-0686).
- **Code:** `scripts/follow-latest.sh` — `FETCHED`, `CUT_FROM`, `repair_cut`

### Release downloads or rename health checks wait indefinitely
- **Check:** GitHub or a health endpoint accepts a connection but stops sending, and release resolution, bundle upgrade or rename health probing never finishes.
- **Cause:** these curl calls lacked a total deadline, including metadata fetched through the release-manifest helper.
- **Fix:** use a build with this fix. Metadata and checksum requests allow 60 seconds per attempt; bundle downloads allow 900 seconds; rename health probes allow 5 seconds. Connect and retry limits are bounded too. Timeout messages identify the failed request, partial health bodies are rejected, and failed downloads leave the installed release untouched.
- **Fixed in:** `v2.185.1` (HB-0623).
- **Code:** `scripts/release-target.sh`, `scripts/release-manifest.sh` — `mf_fetch`; `scripts/upgrade.sh`; `scripts/migrate-rename-host.sh`; `install.sh`

### `uninstall.sh --purge` deleted another install's database that shared its folder
- **Symptom:** after one install was purged, another install on the machine starts as a fresh one, with no agents, members or settings.
- **Check:** the two installs' `.env` files set `HATCHABOT_DB` to different databases in one folder named `hatchabot-data` or `agentclaw-data`, or one points into the other's `data/`.
- **Cause:** uninstall took a folder with Hatchabot's name as wholly its own and removed it, with any other database in it.
- **Fix:** upgrade before purging an install whose database shares a folder. The purge now looks for another database there (by name, by its `-wal`, `-shm` or `-journal`, or by SQLite's header, in the folder and below), removes only its own database files, keeps the folder and says what it kept. A database already deleted comes back only from a backup set. After such a purge, delete the leftover `embed/`, `models/`, `derived-builds/` and the rest only when no other install keeps its database there.
- **Fixed in:** `v2.191.0` (HB-1052).
- **Code:** `scripts/uninstall.sh` — `other_databases`, `say_other_databases`, `rm_db`, `say_beside`

### Setup says docker is not usable on an install whose Docker is named in .env
- **Symptom:** re-running ./scripts/setup-host.sh (or the installer) on a working install prints `docker is installed but not usable by this user (try: sudo usermod -aG docker $USER, then re-login).`
- **Check:** `grep '^DOCKER_HOST=' .env` names a daemon; `DOCKER_HOST=<that value> docker info` works while plain `docker info` fails.
- **Cause:** setup checked the shell's default daemon before reading .env.
- **Fix:** before upgrading, run `DOCKER_HOST=<the value from .env> ./scripts/setup-host.sh`; after upgrading, re-run as usual.
- **Fixed in:** `v2.191.0` (HB-1059).
- **Code:** `scripts/setup-host.sh` — `NAMED_IN`, `ENVSET_DOCKER_HOST`

### After a start or reboot the web app never answers, with docker info hanging
- **Symptom:** after a start or reboot the web app never answers; `systemctl --user status hatchabot` is active with only with-docker.sh and docker info under it.
- **Check:** `ps -o pid,etime,args --ppid <MainPID>` shows docker info running for minutes, and `timeout 10 docker info` doesn't return.
- **Cause:** the launcher waited on docker info with no deadline.
- **Fix:** before upgrading, restart the stalled Docker daemon, then `systemctl --user restart hatchabot`. After upgrading the app starts about 5 seconds into a stalled check.
- **Fixed in:** `v2.191.0` (HB-1060).
- **Code:** `scripts/with-docker.sh`

### A folder named <install>.partial was deleted by an install
- **Symptom:** after a fresh bundle install, a folder beside it named `<install>.partial` (for example ~/hatchabot.partial) is gone.
- **Check:** it existed before, and the install printed `unpacked: Hatchabot with its own Node`.
- **Cause:** the installer removed that fixed name without checking whose it was.
- **Fix:** restore it from your own backup; installs from this release stage in a folder of their own and leave it.
- **Fixed in:** `v2.191.0` (HB-1075).
- **Code:** `install.sh` — `install_bundle`

### hbt runs Hatchabot instead of another tool you had
- **Symptom:** after installing, `hbt` runs Hatchabot instead of another tool you had at ~/.local/bin/hbt.
- **Check:** `head -2 ~/.local/bin/hbt` shows `# Hatchabot (hbt) — written by scripts/link-cli.sh`.
- **Cause:** the linker took the path for its own.
- **Fix:** reinstall the other tool; after upgrading, relinking keeps it and you use the full command, hatchabot. A host renamed from AgentClaw still has its old ~/.local/bin/hatchabot launcher replaced as Hatchabot's own.
- **Fixed in:** `v2.191.0` (HB-1077).
- **Code:** `scripts/link-cli.sh` — `hatchabot_command`, `renamed_launcher`

### Relinking refuses a migrated launcher or replaces another tool's wrapper

- **Check:** Read the whole launcher, including anything after the line that runs the CLI. For a migrated checkout or a native CLI symlink, check the top-level package name in the checkout's manifest.
- **Cause:** Older linkers accepted a marker anywhere in a wrapper, a CLI filename, or a package name elsewhere in the manifest. They also treated a missing migration directory as evidence of ownership and could misread a directory containing shell escapes.
- **Fix:** Upgrade and run `./scripts/link-cli.sh` from the intended bundle. A missing migration checkout is recognized only at its original destination, `$HOME/hatchabot-prod`. If a launcher is kept, identify its owner before moving it aside. A surviving native package directory must still identify itself even if its executable is missing. Restore any previously overwritten custom wrapper from its backup.
- **Fixed in:** `v2.205.0` (HB-1808)
- **Code:** `scripts/link-cli.sh` — `hatchabot_command`, `renamed_launcher`; `scripts/cli-launcher.sh` — `bundle_launcher`

### Uninstall leaves a short CLI link or removes another install's launcher

- **Check:** Inspect both commands in `~/.local/bin` and the result of `command -v hbt`. Follow symlinks and compare the entire launcher, including the paths of Node and the CLI, with the install being removed.
- **Cause:** Older uninstallers found short symlinks only through PATH. They recognized a substring in the target. A comment, overlapping checkout names or shell escapes could change that decision.
- **Fix:** Upgrade before uninstalling. Uninstall checks the local commands and the on-PATH short link while their targets still exist. It follows the launcher's recorded checkout and compares directory identity, including through a symlink. On a migrated host it checks the old agentclaw link before removing its target. It reports ambiguous files and dangling links so their owner can inspect them. Restore a foreign launcher removed by an older release from its backup.
- **Fixed in:** `v2.205.0` (HB-1808)
- **Code:** `scripts/uninstall.sh` — `owns_cli_command`, `same_cli_target`

### The linked CLI runs by full path but its directory contains a colon

- **Check:** Run `"$HOME/.local/bin/hatchabot" version` on a bundle install and look for a colon in the paths printed by `./scripts/link-cli.sh --no-doctor`. If uninstall reports that it cannot read the database, check whether the selected bundle's own Node runs by full path.
- **Cause:** Shells split PATH entries at each colon, including colons inside a quoted assignment. An older uninstaller could lose the bundle's Node this way.
- **Fix:** Run the linked commands by full path. If an older linker added this directory to a shell profile, remove that Hatchabot PATH line and open a new terminal. Upgrade before uninstalling so the database reader uses the selected bundle's Node directly. When `--installed` selects a native checkout, uninstall can use the invoking bundle's Node to read it.
- **Fixed in:** `v2.205.0` (HB-1808)
- **Code:** `scripts/link-cli.sh` — `add_cli_to_path`; `scripts/uninstall.sh` — `agent_names`

### Linking or uninstalling stops because the checkout path contains a newline

- **Check:** From the checkout, run `printf '%q\n' "$PWD"` in Bash and look for a newline escape in the printed path.
- **Cause:** Shell command substitution dropped trailing newlines. A checkout whose name ended in a newline could select a sibling's helpers or write a launcher for that sibling.
- **Fix:** Use a checkout path without a newline. Verify the service's install directory before retrying uninstall.
- **Fixed in:** `v2.205.0` (HB-1808). Both scripts refuse a newline in their invoking checkout path before changing files. Uninstall also checks the selected service directory. On macOS, it reads the arguments from each service and backup plist. An unreadable job, or jobs pointing to different checkouts, stop uninstall before it unloads anything; inspect the files in `~/Library/LaunchAgents` with `plutil -p`, and unload and remove a job no install uses any more before retrying. A job whose checkout is gone is not counted as the service's install (as with a systemd unit): uninstall says so and goes on with the clone it is in.
- **Code:** `scripts/link-cli.sh`, `scripts/uninstall.sh`

### An upgrade fetched OpenClaw, but agents still rebuild on the old one
- **Symptom:** an upgrade printed `The runtime image here carries OpenClaw X; this release's default is Y — fetching it…`, but agents still rebuild on the old OpenClaw, or a custom image went back a version.
- **Check:** `grep -E '^[[:space:]]*HATCHABOT_IMAGE(_REGISTRY)?[[:space:]]*=' .env` names an image or mirror, and its openclaw-version label shows the old version.
- **Cause:** the upgrade ignored those settings and fetched the default image.
- **Fix:** before upgrading, run `HATCHABOT_IMAGE=<image> HATCHABOT_IMAGE_REGISTRY=<mirror> ./scripts/build-runtime-image.sh` in the install folder. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-0984).
- **Code:** `scripts/upgrade.sh` — `HATCHABOT_UPGRADE_IMAGE`; `scripts/upgrade-helpers.sh` — `env_named`

### After a restart and a setup ran together, the service can't find a module
- **Symptom:** after a restart and a setup ran together, the service crashes with `Cannot find module …`, or npm ci failed with ENOTEMPTY or EEXIST.
- **Check:** two npm ci ran in one folder at once, or node_modules/.hatchabot-lock-stamp differs from `cksum package-lock.json | cut -d' ' -f1`.
- **Cause:** no lock covered the check and the install.
- **Fix:** before upgrading, run `./scripts/ensure-deps.sh` alone, then `./scripts/restart.sh`. After upgrading a second run prints `Waiting for another install of the dependencies in <folder> (pid N) to finish…`; if it says another run `has held … for half an hour` and no npm runs there, remove the lock folder it names.
- **Fixed in:** `v2.191.0` (HB-1067).
- **Code:** `scripts/ensure-deps.sh` — `holder_gone`, `release_lock`, `DEPS_LOCK`; `scripts/upgrade-helpers.sh` — `lock_left_over`, `proc_start_utc`

### A CLI wait runs long past its --timeout, printing nothing
- **Symptom:** `hatchabot rebuild --wait --timeout 5` (or move, create, `tasks run --wait`) is still running long after 5 minutes, printing nothing.
- **Check:** the server or a proxy in front of it is slow or hung (`curl -m 10 <url>/v1/agents` hangs).
- **Cause:** each look at the server had no time limit of its own.
- **Fix:** before upgrading, Ctrl-C, then check `hatchabot ops` or `hatchabot list`. After upgrading the wait ends on time.
- **Fixed in:** `v2.191.0` (HB-1068).
- **Code:** `src/cli.ts` — `pollJson`, `followOperation`, `pollAgent`, `LOOK_MAX_MS`

### A script goes on though the agent is not up: `retry --wait`, `unarchive --wait` or `health` ended without an error
- **Symptom:** `hatchabot retry <agent> --wait` or `hatchabot unarchive <agent> --wait` comes back at once, and the agent turns Failed later; or `hatchabot health <agent>` prints "not answering", and the script goes on as if it had answered.
- **Check:** `hatchabot list` shows the agent PROVISIONING or FAILED; `hatchabot health <agent>; echo $?` prints 0 under "not answering".
- **Cause:** those two commands took `--wait` and did nothing with it, and `health` ended the same way whatever it found.
- **Fix:** upgrade: both wait until the agent runs, and exit 1 when it failed or waits for you; `health` exits 1 for an agent that does not answer. Before that, have the script ask `hatchabot list --json` for the agent's `state` until it is RUNNING.
- **Fixed in:** `v2.212.0` (HB-2149).
- **Code:** `src/cli.ts` — `waitFor`, `fmtHealth`

### The AgentClaw migration stops at the old service
- **Symptom:** the migration says `systemd could not be asked whether agentclaw.service is running (systemctl --user show failed or said nothing) — nothing was changed.`, or `A backup of AgentClaw is running (…) — nothing was changed: it reads the database this would move.`, or `agentclaw.service is still active after the stop — nothing was moved and the new service was not started.`
- **Check:** `systemctl --user status agentclaw.service agentclaw-backup.service`, run as the user the service runs as, in their own login session.
- **Cause:** it was run through su or sudo -u (no session bus), a backup was running, or the stop failed or timed out.
- **Fix:** run it in that user's own session; let a backup finish; stop the service, then run the migration again. A run that fails after the stop prints how to start AgentClaw again (`systemctl --user start agentclaw.service agentclaw-backup.timer`).
- **Fixed in:** `v2.191.0` (HB-1072).
- **Code:** `scripts/migrate-rename-host.sh` — `on_exit`, `rewrite_env`

### The AgentClaw migration says another Hatchabot install is where it would go
- **Symptom:** the migration refuses with `…/hatchabot-prod/.env belongs to another Hatchabot install: its HATCHABOT_SECRET_KEY is not this AgentClaw install's — nothing was changed.` (or that it is not what this migration writes); before the fix it wrote over that install's settings and key.
- **Check:** `~/hatchabot-prod` or `~/hatchabot-data` already holds another install.
- **Cause:** the migration took the place for empty.
- **Fix:** move the other install aside, or migrate by hand. If it is this install's own earlier .env, move it aside (`mv ~/hatchabot-prod/.env ~/hatchabot-prod/.env.before`) and run it again. Before upgrading, put back the other install's .env from a backup's secret-key.env.
- **Fixed in:** `v2.191.0` (HB-1073).
- **Code:** `scripts/migrate-rename-host.sh` — `taken`, `ours_env`

### A password stops working after .env is tidied, and its lines were reordered
- **Symptom:** after an upgrade or a settings change, the sign-in password (or another value built from $OTHER) stops working, and .env's lines have been reordered.
- **Check:** a value like `"…'$NAME'…"` appears above the line that sets NAME.
- **Cause:** the tidy did not see the reference inside the quotes, so it moved NAME's line below the value that uses it.
- **Fix:** upgrade, then move NAME's line back above the value that uses it.
- **Fixed in:** `v2.191.0` (HB-1054).
- **Code:** `src/config/envFile.ts` — `shellExpansion`

### Public access says the channel timer upgrades another install
- **Symptom:** Public access refuses On with `The channel timer upgrades another install.` Older releases included both install paths in this message.
- **Check:** `systemctl --user cat hatchabot-follow-channel.service`, and compare ExecStart's folder with this install's.
- **Cause:** the timer belongs to another install of the same user, which before this fix was counted for this one.
- **Fix:** set up the channel timer for this install (run the channel follow in this install).
- **Fixed in:** `v2.191.0` (HB-0919).
- **Code:** `src/ops/autoUpgrade.ts` — `autoUpgradeStatus`

### A token pasted into the setup guide vanishes within seconds
- **Symptom:** a setup token or bot token being pasted into the setup guide vanishes, or "Paste a token…" disappears, within seconds.
- **Check:** the dashboard is open on the setup guide.
- **Cause:** every poll redrew the guide.
- **Fix:** before upgrading, paste and save in one go. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1140).
- **Code:** `web/app/setup.js` — `setupPaint`, `setupRedraw`, `renderSetup`

### The AgentClaw migration stopped part way and says whether to start AgentClaw again
- **Symptom:** `migrate-rename-host.sh` failed after "6. systemd units" and printed "…To run AgentClaw until this is sorted out: systemctl --user start agentclaw.service agentclaw-backup.timer" while hatchabot.service was running. After upgrading it says "Do not start AgentClaw again: hatchabot.service is active, on the moved database, …" or "Do not start AgentClaw again yet: hatchabot.service is activating and may be starting on the moved database, …", or "AgentClaw's database is at … now, and its old path does not lead there yet."
- **Check:** `systemctl --user status hatchabot.service`.
- **Cause:** the exit message never looked at the new service, so it could put two control planes on the same agents.
- **Fix:** follow the printed line: fix what failed and run the migration again, or go back with `systemctl --user disable --now hatchabot.service hatchabot-backup.timer`, then `systemctl --user start agentclaw.service agentclaw-backup.timer`. If you started AgentClaw beside the new service already, stop it first. For the link message, run the printed `ln -s` line first.
- **Fixed in:** `v2.191.0` (HB-1237).
- **Code:** `scripts/migrate-rename-host.sh` — `on_exit`, `unit_state`, `NEW_STARTING`

### doctor says the control plane is answering while the app cannot be reached
- **Symptom:** the app cannot be reached, but `hatchabot doctor` said "✓ Control plane answering at <url>" with no version. After upgrading: "✗ Something other than Hatchabot answers at <url>: its page does not name a Hatchabot version", "Something answers 404 at <url>, …", or "Control plane answers 500 at <url> (vX)".
- **Check:** `curl -si <url>/ | head` and `curl -s <url>/ | grep HATCHABOT_VERSION`; `ss -ltnp | grep :<PORT>` shows which process holds the port.
- **Cause:** any 2xx counted as healthy, and other answers read as not answering.
- **Fix:** free the port or change PORT in .env, or fix the proxy route, then restart Hatchabot. For a 5xx from Hatchabot itself, `journalctl --user -u hatchabot -n 50`.
- **Fixed in:** `v2.191.0` (HB-1111).
- **Code:** `src/doctor.ts` — `probeControlPlane`, `answered`, `metaVersion`, `doctorReport`

### The AgentClaw migration refuses because hatchabot-backups is there already
- **Symptom:** `migrate-rename-host.sh` stops with "~/hatchabot-backups is there already, and ~/agentclaw-backups would have been moved into it — nothing was changed".
- **Check:** `ls -l ~/hatchabot-backups`: a folder of another install, or a link that leads nowhere.
- **Cause:** moving the backups into an existing folder would nest them; a dangling link made the move fail half way.
- **Fix:** move that folder aside, or remove the stale link (`rm ~/hatchabot-backups`), then run the migration again.
- **Fixed in:** `v2.191.0` (HB-1116).
- **Code:** `scripts/migrate-rename-host.sh`

### A purge left the memory search keys and other files beside my own database folder
- **Symptom:** after `uninstall --purge` with HATCHABOT_DB in a folder of your own, embed/, models/ and others are still there and nothing mentioned them.
- **Check:** the database's folder is not a Hatchabot-named one.
- **Cause:** that case of the purge said nothing about what it left.
- **Fix:** delete by hand those that are Hatchabot's (embed/ holds the memory search service's keys). After upgrading the purge lists them.
- **Fixed in:** `v2.191.0` (HB-1152).
- **Code:** `scripts/uninstall.sh` — `say_beside`

### The purge refuses because the shell names a database .env does not
- **Symptom:** `uninstall --purge` says "This shell sets HATCHABOT_DB=…, a database that is there, but …" and "… Refusing.", exit 2. Before the fix: after a purge, a database was left that nothing can read.
- **Check:** the shell has HATCHABOT_DB set while .env names none (or there is no .env).
- **Cause:** the purge ignored the shell's setting and deleted .env, and with it the key that database needs.
- **Fix:** do what the message says: add HATCHABOT_DB=<path> to .env (and keep a copy of .env) before purging, or unset it in the shell if that database is not this install's.
- **Fixed in:** `v2.191.0` (HB-1236).
- **Code:** `scripts/uninstall.sh` — `SHELL_DB`, `DB_FOUND`

### After an upgrade that overlapped a restart, the service cannot find a module
- **Symptom:** after an upgrade that overlapped a restart, the service fails with "Cannot find module …" while the dependencies are reported up to date, or a rollback put back a partial node_modules. After upgrading: "Waiting for an install of the dependencies in … to finish before moving them…"; after 30 minutes "Another install of the dependencies in … has held … for half an hour, so nothing was moved. If no npm is running there, remove it (rm -r "…"), then try again.", or in a rollback "…so <old>'s were left in node_modules.prev, not put back…" (a bundle: "…<old>'s files were left in <dir>/.prev-release…") followed by "Then run <command>: it puts <old> back first, from its record."
- **Check:** `cat <lock>/owner`, then `ps -p <pid>`.
- **Cause:** the upgrade moved node_modules while a restart's ensure-deps was still installing into it.
- **Fix:** before upgrading, `rm -rf node_modules && ./scripts/ensure-deps.sh`, then restart. After upgrading, wait for the other install, or remove the lock if no npm is running, then run the command it names (`hatchabot upgrade`, or `scripts/deploy-release.sh vX.Y.Z` for a deploy).
- **Fixed in:** `v2.191.0` (HB-1212).
- **Code:** `scripts/upgrade.sh` — `rollback_bundle`, `rollback_or_redo`; `scripts/ensure-deps.sh` — `DEPS_LOCK`; `scripts/upgrade-helpers.sh` — `restore_deps`, `deps_lock`, `deps_unlock`

### Right after setup every hatchabot command fails with fetch failed
- **Symptom:** right after setup, every `hatchabot` command fails with "fetch failed" (ECONNREFUSED or a socket error), on an install with HATCHABOT_TLS_CERT or HATCHABOT_BIND.
- **Check:** `grep HATCHABOT_URL ~/.config/hatchabot/env` shows http://127.0.0.1:<port>.
- **Cause:** setup saved the CLI the loopback http address whatever the service listens on.
- **Fix:** edit that line to the right URL, or `hatchabot login --url <url>`; a line already saved is kept by later setups.
- **Fixed in:** `v2.191.0` (HB-1109).
- **Code:** `scripts/setup-host.sh` — `CLI_URL`

### After tidying .env a setting built from another reads empty
- **Symptom:** on the macOS launcher, after a tidy of `.env`, a setting whose value names another setting reads empty.
- **Check:** the value has a setting in quotes nested inside `${…}`, `$(…)` or backticks within double quotes, such as `"${…"'$X'"…}"`.
- **Cause:** the tidy's quote walk lost step with bash and moved the line above the setting it names.
- **Fix:** before upgrading, put the line back below the setting it names. After upgrading the tidy leaves such a file as it was and says `<NAME> uses shell expansion — left as it was`.
- **Fixed in:** `v2.191.0` (HB-1241).
- **Code:** `src/config/envFile.ts` — `shellExpansion`

### A setting differs between the Linux service and restart.sh
- **Symptom:** a setting behaves differently as the Linux service than on the Mac or under restart.sh, or doctor probes another port than the one in use. After upgrading, doctor says `.env has a # comment after the value of <NAME>: systemd (the service on Linux) reads it as part of the value, and so does restart.sh there, while the Mac's service drops it, so on Linux the setting is not the value it looks like` (before `v2.193.0`: `… while the Mac's service and restart.sh drop it, so they use different settings`).
- **Check:** an active line in `.env` with ` #` after an unquoted value, such as `PORT=9137 # note`.
- **Cause:** systemd keeps an inline comment in the value; a shell drops it. Before `v2.193.0`, restart.sh and the other scripts that ask where the service listens read `.env` as a shell does on Linux too, so they asked port 9137 while the service, with no port in `9137 # note`, did not start at all.
- **Fix:** put the comment on its own line above the setting (or quote the value whole if the # belongs to it), then `./scripts/restart.sh`.
- **Fixed in:** `v2.191.0`, the warning (HB-0634); `v2.193.0`, the scripts on Linux read `.env` as systemd does, and the service, the scripts and doctor all take 8080 for a `PORT` that is empty, 0 or no number (HB-1529).
- **Code:** `src/config/envFile.ts` — `inlineComments`, `renderEnv`; `src/doctor.ts` — `gatherFacts`, `doctorReport`; `scripts/restart.sh` — `env_named`, `service_port`

### A machine following the latest release gives up on a new one
- **Symptom:** about 80 minutes after a tag, the follow-latest log says `Not deploying <tag>: it is not a published release on GitHub, 8 times in a row. It will not be looked at again; the next tag will be.`, or a published tag is deployed on every tick.
- **Check:** the same ticks show "Putting <previous> back …" lines: a cut-off deploy being repaired.
- **Cause:** with a cut-off deploy on record, the tag's own wait was skipped and every tick counted or deployed.
- **Fix:** before upgrading, deploy the tag by hand once it is published, or wait for the next tag. After upgrading the tag keeps its wait, and a tick it is not due on only repairs ("<tag> is tried again later. This tick repairs the deploy that was cut off, and only that.").
- **Fixed in:** `v2.191.0` (HB-0637).
- **Code:** `scripts/follow-tries.sh` — `note_try`; `scripts/follow-latest.sh` — `repair_cut`, `set_aside`, `disk_waiting`; `scripts/follow-channel.sh`

### Every hatchabot command fails with fetch failed on the machine itself
- **Symptom:** every `hatchabot` command fails with `fetch failed` on the machine itself.
- **Check:** `HATCHABOT_TLS_CERT` in `.env` is a self-signed or locally made (mkcert) certificate, or one naming the machine's real name, and the CLI's saved URL (`~/.config/hatchabot/env`) is `https://localhost:<port>` or the bind address.
- **Cause:** a plain fetch trusts only Node's bundled authorities and checks the name.
- **Fix:** before upgrading, run with `NODE_EXTRA_CA_CERTS=<cert file>` and `--url https://<the name the certificate has>:<port>`. After upgrading nothing is needed: the CLI trusts that certificate at the install's own address.
- **Fixed in:** `v2.191.0` (HB-1375).
- **Code:** `src/config/installTls.ts` — `ownTls`, `pinnedFetch`, `installFetch`; `src/cli.ts` — `installRequest`

### Hatchabot will not start: another server is running on this database
- **Symptom:** the server does not start, and its log says `Another Hatchabot server is already running on this database (<path>), so this one did not start: two at once undo each other's work.`, or `Hatchabot cannot write its lock file (<path>.lock), so this one did not start`. Before `v2.193.0`, a data folder the lock file could not be made in crashed the start with `SqliteError: unable to open database file` and a stack, every few seconds, and a link to the database that leads into a folder not there with `TypeError: Cannot open database because the directory does not exist`.
- **Check:** `fuser -v <database>.lock` (Linux) or `lsof <database>.lock` (macOS) names the process that holds it; `ls -l <database>.lock` shows whose the file is. With `(SQLITE_CANTOPEN)` in the message, `ls -ld <data folder>`: the folder is another user's, or on a read-only disk. With `The folder it goes in (<folder>) is not there`, `ls -l <database>` shows the link and where it leads. With `Hatchabot cannot look in <folder>`, `ls -ld` each folder on the way to it: one has no `x` for the service's user.
- **Cause:** two server processes on one HATCHABOT_DB (one started by hand beside the service), or a lock file left by a server run with sudo, or a data folder the service's user cannot write in. Under systemd the service tries again about every 13 seconds and starts once the other stops; meanwhile `./scripts/restart.sh` fails, and an upgrade rolls back. Since `v2.193.0` the lock is also judged by its own handle (`(SQLITE_READONLY)` in the message: SQLite opened the file read only, whatever its permissions say, as on some network or FUSE mounts), and a database reached through a link to a file not made yet finds the lock beside where the link leads (a relative link read from the folder it is really in, as the system reads it).
- **Fix:** stop the other server, or give the second one a database of its own (`HATCHABOT_DB`); for a lock file of another user's, `sudo chown $(id -un) <database>.lock`, or remove it once no server runs; for a folder, make it yours (`sudo chown $(id -un) <data folder>`) or put the database on a disk it can write; for a folder not there, make it (the database moved there?) or set `HATCHABOT_DB` to where the database is; for a folder it cannot look in, give the service's user `x` on each folder on the way (`chmod u+x <folder>` for your own).
- **Fixed in:** `v2.191.0` (HB-1436).
- **Code:** `src/store/instanceLock.ts` — `holdInstanceLock`, `realPlace`; `src/index.ts`

### A tab left open across an upgrade half works
- **Symptom:** after an upgrade, a tab that was already open half works: a button does nothing or a panel fails until the page is reloaded. From 2.192.0 such a tab shows a bar at the top: "Hatchabot was just upgraded. Reload to finish."
- **Check:** a reload fixes it; in the browser's network tab, an `/app/<name>.js?v=…` with an old digest was answered with the current file (before 2.192.0).
- **Cause:** the page names its scripts by their digest; the server held only the new release's scripts and answered an old digest with the new file, so one page ran two releases' code.
- **Fix:** before upgrading, reload every open tab after an upgrade (the installed app: close and reopen it); after upgrading, press Reload on the bar.
- **Fixed in:** `v2.192.0` (HB-0894).
- **Code:** `src/api/machine/pageRoutes.ts` — `registerPageRoutes`, `pageScripts`, `upgraded`; `web/upgraded.js`

### The "Hatchabot was just upgraded" bar comes back after every Reload
- **Symptom:** the bar "Hatchabot was just upgraded. Reload to finish." shows again after each Reload, long after the upgrade.
- **Check:** in the browser's network tab, the `/` request's `x-hatchabot-version` header against the version the machine runs (`hatchabot doctor`, or `curl -sI http://localhost:<port>/` on the machine): a different version, an `Age:` header or a CDN cache HIT means a cache in between serves an old page; if `/` is current, an `/app/<name>.js?v=<current digest>` answered with the bar's script means the cache ignores the query string.
- **Cause:** a proxy or CDN between the browser and Hatchabot keeps what Hatchabot marks not to keep: `/` is sent no-cache with an ETag, the bar's script no-store, and each script is kept only under its own `?v=` digest.
- **Fix:** purge the proxy's or CDN's cache, and make it respect the origin's headers, or bypass it for `/` and `/app/*`; never let it ignore the query string (in Cloudflare: caching level Standard, no "Cache Everything" rule on the app's address).
- **Fixed in:** `v2.192.0` (HB-0894).
- **Code:** `src/api/machine/pageRoutes.ts` — `registerPageRoutes`, `pageScripts`, `upgraded`; `web/upgraded.js`

### Hatchabot does not start: upgraded.js is missing
- **Symptom:** the service does not start, and its log says `…/web/upgraded.js is missing: this release's web folder is incomplete. Install the release again.`; an upgrade to such a copy rolls back.
- **Check:** the file is missing from the install's `web/`.
- **Cause:** a partial copy or checkout of the release.
- **Fix:** put the release back whole (`hatchabot upgrade` to the release, or `hbt deploy vX.Y.Z` again). Before 2.192.0 such a copy started and answered each old page's scripts with an error.
- **Fixed in:** `v2.192.0` (HB-0894).
- **Code:** `src/api/machine/pageRoutes.ts` — `pageScripts`

### Background service timers survive a failed embedded start
- **Symptom:** a host application catches a Hatchabot startup error, then sees background jobs from that failed start fire during a later run.
- **Check:** in an isolated embedding test, enable service timers and give `start` a web folder missing `upgraded.js`. After the rejection, check for the 15-minute backup drill interval.
- **Cause:** an error during construction could leave the backup drill scheduled or leave memory search subscribed to the store. A stop during the last route hook could also let startup schedule fresh work.
- **Fix:** restart the embedding process to clear outstanding timers and correct the original startup error before retrying. Upgrade to a release containing HB-1651's cleanup fix.
- **Fixed in:** `v2.204.0` (HB-1651).
- **Code:** `src/api/routes.ts` — `buildRouteServices`, `startRoutes`; `src/orchestrator/backups/backups.ts` — `createBackups`; `src/orchestrator/memorySearch/memorySearch.ts` — `onEmbedKeyRetired`; `test/start.test.ts`

### A Fastify plugin times out while registering Hatchabot after a startup error

- **Symptom:** the host reports that its plugin did not start in time. Its own routes can stop answering.
- **Check:** in an isolated host, await route registration inside a plugin with a web folder missing `upgraded.js`. The plugin should receive the missing-file error promptly, and a sibling host route should still answer.
- **Cause:** failed registration waited for the host to close while Fastify was waiting for the plugin to finish.
- **Fix:** restore the missing web asset and restart the host. Upgrade to the release containing HB-1651's standalone cleanup fix so a failed registration drains its own services.
- **Fixed in:** `v2.204.0` (HB-1651).
- **Code:** `src/api/appShutdown.ts` — `withRouteShutdown`; `test/start.test.ts`

### An embedded host loses runner consoles after a failed mount

- **Symptom:** an existing runner console disconnects when a second route registration reports a startup error.
- **Check:** in a fixture, give the registration a populated runner-provider cache and a web directory missing `upgraded.js`. After the error, the original cache entry should still be present and its provider should have received zero disposal calls.
- **Cause:** the failed registration cleared the host's shared provider cache and disposed providers that belonged to the host.
- **Fix:** correct the startup error and reopen the console. Upgrade to a build that takes ownership of supplied providers only after registration succeeds.
- **Fixed in:** `v2.204.0` (HB-1651).
- **Code:** `src/orchestrator/machines/hostProviders.ts` — `createRouteHostProviders`; `src/api/routes.ts` — `startRoutes`; `test/start.test.ts`.

### The installed app opened offline after an upgrade does nothing
- **Symptom:** the installed app, opened offline or on a flaky connection after an upgrade, shows a page where nothing works.
- **Check:** in DevTools → Application → Cache Storage, `hatchabot-shell-v4` holds `/` but not every `/app/*.js?v=…` that page names.
- **Cause:** the worker kept the page at install, but its scripts only once each was fetched; and two tabs on two releases each removed the other's scripts.
- **Fix:** before upgrading, open the app once while online and reload; after upgrading nothing: the worker keeps the page and its scripts together, one change at a time.
- **Fixed in:** `v2.192.0` (HB-0909).
- **Code:** `web/sw.js` — `install`, `keepShell`, `oneAtATime`

### After a rollback and an upgrade again, a change made just before the rollback is not on the agent
- **Symptom:** after a rollback and an upgrade again, a model chosen on an agent's page just before the rollback is not on the agent (it shows as waiting until a rebuild), or an agent that drifted from its class during a class edit is still in the class; the service log has `holds.dropped_after_rollback`, or `holds.rollback_drop_failed`, or a `noteKept` field.
- **Check:** `journalctl --user -u hatchabot | grep -E 'holds.(dropped_after_rollback|rollback_drop_failed)'` lists the kinds (model-apply, class-detach, budget-pause) and the agents; with `rollback_drop_failed`, `df -h` and the database folder's permissions.
- **Cause:** by design, a change the release left had still to make to an agent is let go at the next start rather than made days late. A `rollback_drop_failed` start went on without acting on them and lets go of them at the next start; a `noteKept` means holds of a newer release's kinds are still there, and the note waits for that release.
- **Fix:** make it again: set the model again or Rebuild, or take the agent out of its class on its page. For `noteKept`, nothing.
- **Fixed in:** `v2.192.0` (HB-0840).
- **Code:** `src/store/rollbackMark.ts` — `takeRollbackMark`, `restampRollbackMark`, `HOLDS_AFTER_ROLLBACK`; `src/store/store.ts` — `dropAgentHoldsBefore`, `hideAgentHoldsBefore`, `agentHoldKindsBefore`; `scripts/restart.sh` — `onto_upgrade_target`; `scripts/upgrade-helpers.sh` — `mark_rolled_back`, `left_ran`

### A backup by hand, the restore drill or uninstall misses a setting after a comment that ends in a backslash
- **Symptom:** a backup by hand says `✗ No usable HATCHABOT_SECRET_KEY — this run cannot identify this install, so it leaves the existing backup set … unchanged.`, or the restore drill says `✗ No backups directory at … (HATCHABOT_BACKUP_DIR)`, or `uninstall --purge` removes `data/hatchabot.sqlite` instead of the database the service opens; the service itself works.
- **Check:** `systemctl --version | head -1` shows 254 or later, and `grep -n '\\$' .env` shows a comment line ending in `\` just above the setting missed.
- **Cause:** the scripts read `.env` by systemd 253's rule, so the next line became part of the comment; systemd 254 and newer read it as a setting.
- **Fix:** before upgrading, remove the trailing backslash from the comment; after upgrading, nothing.
- **Fixed in:** `v2.192.0` (HB-1457).
- **Code:** `scripts/service-env.sh` — `env_named`, `systemd_major`, `SYSTEMD_ENV_JS` (one copy since HB-1634, read by `scripts/restart.sh`, `scripts/backup-volumes.sh`, `scripts/restore-drill.sh`, `scripts/uninstall.sh`, `scripts/setup-host.sh`, `scripts/first-run-link.sh`, `scripts/upgrade.sh` and `scripts/deploy-release.sh`)

### After an upgrade or deploy that rolled back, Hatchabot is down and nothing restarts it
- **Symptom:** an upgrade or deploy rolled back (or the repair of one that was cut off ran), and afterwards the service does not answer; later timer ticks change nothing.
- **Check:** the upgrade's output (or `journalctl --user -u hatchabot-follow-channel`, `-u hatchabot-follow-latest`) ended with `Service was restarted but isn't answering …` or, for a deploy, `Rolling back to vX…` and no health message; and there is no record left (`ls ~/.local/state/hatchabot/upgrade-*.from`, or no `.swapping` in a bundle install).
- **Cause:** before 2.192.0 the restart back onto the release put back was not waited for (deploy-release.sh), or its record was removed when it did not come up (upgrade.sh), so nothing tried it again.
- **Fix:** restart it: `scripts/restart.sh` in the install folder (production: `systemctl --user restart hatchabot`), and check `hatchabot doctor`. Then upgrade. From 2.192.0 the record stays (the entry "A release put back after an upgrade or deploy did not come up, and its record stays").
- **Fixed in:** `v2.192.0` (HB-1456), when the release put back is v2.192.0 or later: an older release's own repair restarts it once and removes its record, as before.
- **Code:** `scripts/upgrade.sh` — `restart_back`, `kept_check`, `back_down`, `stop_or_go`, `went_on`, `kept_end`; `scripts/deploy-release.sh` — `serving_wait`, `restarted_back`, `kept_check`; `scripts/restart.sh` — `HATCHABOT_RESTART_PROBE`

### A release put back after an upgrade or deploy did not come up, and its record stays
- **Symptom:** an upgrade, a deploy or a timer tick prints "… is back in …, but it did not come up (above). … stays: the next upgrade restarts it again if it is still not serving (1 of 3)." (a deploy: "… is back in …, but it is not serving … — check: journalctl … stays: the next deploy restarts it again if it is still not serving (1 of 3)."); later runs start with "… was put back in … by an earlier run, whose restart of it did not come up or was cut off."; after the third, "… has not come up after 3 tries to restart it, so upgrades stop restarting it (a rollback to it from another release still does). Once what stops it is fixed (hatchabot doctor), remove the record and restart it: rm "…"; …/scripts/restart.sh" (a deploy: "… so deploys stop restarting it …"). The timers say "This tick looks again at vX, which was not up, and only that." (channel) or "vX is back in … but was not serving; its deploy script looks again." (latest); the timer unit shows failed, and a run with nothing more to do ends with exit 6.
- **Check:** the record named is there (`~/.local/state/hatchabot/upgrade-<n>.from` for a git install or a production checkout, `<install>/.swapping` for a bundle install) and holds `back` and `tries N` lines; the service does not answer (`hatchabot doctor`, `journalctl --user -u hatchabot -n 50`, on a Mac `data/server.log`).
- **Cause:** the release put back cannot start where it is: a database a later release changed in a way it cannot run on (a step marked `additive: false`), a full disk, a broken `.env`, missing dependencies. The record is kept so the restart is not forgotten. Each later run asks once whether it serves, by the version its page names ("… is back in … and serving now, so … is removed."); if not, it tries to restart it and counts the try, and after three it stops. An upgrade or deploy to another release goes on ("Going on to vX, which may come up where vY does not: this upgrade's own record has taken the place of …"), so a newer release that can run is still tried; a run with nothing more to do counts no try against a release, and a pin stays. Naming the release put back by hand (`hatchabot upgrade vY`) pins it, ending 6.
- **Fix:** find why it does not start (`hatchabot doctor`, the service log) and fix that, or move to a newer release that runs (`hatchabot upgrade vX.Y.Z`, or `scripts/deploy-release.sh vX.Y.Z`). Then restart it: `scripts/restart.sh` (production: `systemctl --user restart hatchabot`). The next run sees it serving and removes the record, or remove it yourself with the `rm` the message gives.
- **Fixed in:** `v2.192.0` (HB-1456)
- **Code:** `scripts/upgrade.sh` — `kept_check`, `back_down`, `kept_stop`, `stop_or_go`, `kept_end`, `went_on`; `scripts/deploy-release.sh` — `kept_check`, `back_down`, `kept_stop`, `went_on`; `scripts/restart.sh` — `HATCHABOT_RESTART_PROBE`; `scripts/follow-channel.sh` — `kept_record`; `scripts/follow-latest.sh` — `repair_cut`, `not_repaired`

### A re-upgrade made a change from before an earlier rollback after naming an older release
- **Symptom:** after naming an older release that then did not start (`hatchabot upgrade vX` ending "did not come up"), a later upgrade put on an agent a model, class change or budget pause from before an earlier rollback.
- **Check:** earlier start logs have `holds.dropped_after_rollback` with `noteKept`, and `<database>.rolled-back` is gone.
- **Cause:** the earlier rollback's note was overwritten when the older release was named, then deleted when it did not start.
- **Fix:** before upgrading, write the earlier rollback's time back by hand: `printf '%s\n' <time> > <database>.rolled-back`; after upgrading, nothing.
- **Fixed in:** `v2.192.0` (HB-1455).
- **Code:** `scripts/upgrade-helpers.sh` (for `scripts/upgrade.sh` and `scripts/deploy-release.sh`) — `mark_rolled_back`, `unmark_rolled_back`; `scripts/restart.sh` — `mark_rolled_back`, `onto_upgrade_target`

### The CLI cannot change to the install directory after an AgentClaw migration

- **Check:** Run the migrated CLI from another directory and compare the path in its Bash `cd` error with the install directory. Look for literal dollar signs in the home directory.
- **Cause:** The installed launcher expanded shell syntax in the directory name each time it started.
- **Fix:** Regenerate the launcher with the corrected migration script. It writes the install directory as a literal Bash word and forwards the CLI arguments.
- **Fixed in:** `v2.205.0` (HB-1804)
- **Code:** `scripts/migrate-rename-host.sh`
