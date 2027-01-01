# Troubleshooting: Install and upgrade (part 3 of 3)

Covers: installing, upgrading and rolling back Hatchabot, `hatchabot doctor`, the service and its `.env`, the setup guide, and uninstalling.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file. This area is in 3 parts: [part 1](install-and-upgrade-1.md), [part 2](install-and-upgrade-2.md), part 3.

### Two installs share one data folder
- **Symptom:** the service log at start says "data.folder_shared: Another Hatchabot install's database is in this install's data folder <folder>: <database>, which its install marked at its start with <database>.uses-this-folder. …", or `hatchabot doctor` fails with the same words; since `v2.193.0` they go on "Memory search's keys are among them: they flip between the two installs as each starts or builds an agent, so memory search fails for one install's agents or the other's until one of the databases is moved out". Before that, an agent's memory search may stop working after the other install starts, because its key was overwritten.
- **Check:** list the folder: there are two or more `<name>.uses-this-folder` files, each beside its database `<name>`. A database that is there only as a copy (copied in, not moved) counts too, until it or its mark is deleted. Only an install of v2.192.0 or later leaves a mark, once it has started.
- **Cause:** an install keeps its other files beside its database, named for the folder, not for the database: `embed/` and `embed-hosts/` (the memory search service's keys), `models/`, `derived-builds/`, `release-manifests/`, `app-sources/`, `mgmt-cli-home/` and `limits-check.json`. Two installs whose `HATCHABOT_DB` is in one folder write the same files, and each overwrites the other's. Memory search is where it shows: each install writes its own server key and its own agents' keys into the one `embed/` at each start and build, and the engine and its door read whichever was written last, so one install's agents or the other's are refused. With the same `HATCHABOT_PREFIX` on one Docker (`.env.example`: change it to run two installs on one machine) they also share the engine's containers (`<prefix>-embedder`, `<prefix>-embed-door`), and each start replaces the engine with one on its own key. Moving a database out does not end that: give one install a prefix of its own too. The doctor does not check for it.
- **Fix:** (1) stop the install the message came from (its start log and its `hatchabot doctor` name its own database); (2) move that database, keeping its name, to a folder of its own, with the files named after it (`<name>-wal`, `<name>-shm`, `<name>-journal`, `<name>.lock`, `<name>.rolled-back`, `<name>.rolled-back.prev` and `<name>.uses-this-folder`, whichever are there) and its folder `move-copies-<hash>` if there is one (the message gives its exact name; a move that was cut off left it, with an agent's tokens in it), and set `HATCHABOT_DB` in its `.env` to the new path; (3) copy into the new folder whichever of these the old one holds: `embed`, `embed-hosts`, `models`, `derived-builds`, `release-manifests`, `app-sources`, `mgmt-cli-home` and `limits-check.json`; (4) start it, and restart each install left in the old folder (each install's memory search keys are rebuilt from its own database at its next start); (5) Rebuild any agent whose memory search still fails. If no install uses the other database any more (a copy left behind, say), delete that database, or its `.uses-this-folder` mark, instead, and the warning stops.
- **Fixed in:** `v2.192.0` (HB-1151): the start and the doctor say so; `v2.193.0` (HB-1471): they say memory search fails for one install or the other. Nothing is moved for you, the start is not refused, and the memory search files are not kept apart per database.
- **Code:** `src/store/folderMark.ts` — `markFolder`, `otherInstallsHere`, `sharedFolderWords`, `sharedFolderFix`, `moveCopyFolder`, `BESIDE_DATABASE`; `src/index.ts`; `src/doctor.ts` — `dbSharedWith`; `scripts/uninstall.sh` — `rm_db`

### An upgrade or a deploy stops at once with "needs scripts/upgrade-helpers.sh as its own release has it"
- **Symptom:** `hatchabot upgrade`, the follow timers, or a deploy by hand ends at once (exit 2) with "This upgrade.sh needs scripts/upgrade-helpers.sh as its own release has it, and found it neither in … git nor beside it, so nothing was changed.", or the same words for `This deploy-release.sh`.
- **Check:** `git -C <install> cat-file -e $(grep -m1 '^HELPERS_BLOB=' <install>/scripts/upgrade.sh | cut -d= -f2)` fails (for a deploy, in the production checkout), and `scripts/upgrade-helpers.sh` beside the script is missing or was edited.
- **Cause:** since 2.192.0 the two scripts' common steps are in that one file, named by its git id, and a script reads it from git or from beside it only when the bytes are that file; the scripts folder is incomplete or edited by hand, or the production checkout has not fetched the release.
- **Fix:** put the release's scripts folder back whole (`git -C <install> checkout <tag> -- scripts/`, or install the bundle again); for a deploy, `git -C <prod> fetch --tags origin`. Then run it again.
- **Fixed in:** `v2.192.0` (HB-0636): the message is new, and nothing is changed when it shows.
- **Code:** `scripts/upgrade.sh` — `HELPERS_BLOB`, `no_helpers`; `scripts/deploy-release.sh` — `HELPERS_BLOB`; `scripts/upgrade-helpers.sh` — `upgrade_helpers_end`

### Running scripts/upgrade.sh from its own folder says "Could not make a temporary copy of this script (a full disk?)"
- **Symptom:** `bash upgrade.sh` in the install's scripts folder (or any relative path from outside the install) ends at once (exit 5) with "Could not make a temporary copy of this script (a full disk?): nothing was changed.", though the disk has room.
- **Check:** `df -h /tmp` shows free space, and the script was started by a relative path from a folder other than the install.
- **Cause:** before 2.192.0 the script moved to the install folder before it copied itself by the path it was started with, which from there named nothing.
- **Fix:** before upgrading, run it from the install folder (`cd <install> && scripts/upgrade.sh`) or by its full path, or use `hatchabot upgrade`. After upgrading, any path works.
- **Fixed in:** `v2.192.0` (HB-0636 review)
- **Code:** `scripts/upgrade.sh` — `HERE`, `COPY_SHORT`

### The hatchabot command cannot reach Hatchabot after it was set to serve HTTPS or to listen on one address
- **Symptom:** you added HATCHABOT_TLS_CERT (or HATCHABOT_BIND) to .env and ran setup again. The web app works, but the hatchabot command's calls to the service fail to connect, or get a plain-HTTP error from an HTTPS listener, unless you pass --url.
- **Check:** `grep HATCHABOT_URL ~/.config/hatchabot/env` shows the address an older setup saved, such as http://127.0.0.1:8443, on the port the install still uses but with the old scheme or address.
- **Cause:** setup saves the command the address the service listens at, but only when no address is saved yet. One an older setup saved stayed, even though it named this install's listener as it no longer is.
- **Fix:** before upgrading, set HATCHABOT_URL in ~/.config/hatchabot/env to the listener: https://localhost:PORT with TLS, or http://BIND-ADDRESS:PORT. After upgrading, setup corrects such an address and says so: one on loopback (any of its names) or the bind address, on this install's port. An address on another host, port or path is kept: another install's, or one you set by hand.
- **Fixed in:** `v2.193.0` (HB-1430).
- **Code:** `scripts/setup-host.sh` — `own_listener`, `CLI_URL`

### An upgrade fetches the default runtime image on an install whose .env still uses the AGENTCLAW_ names
- **Symptom:** on an install from before the rename, whose .env sets AGENTCLAW_IMAGE (or AGENTCLAW_IMAGE_REGISTRY), hatchabot upgrade and setup check and fetch hatchabot-runtime:latest, while the agents run on the image AGENTCLAW_IMAGE names, which never gets updated. With AGENTCLAW_TLS_CERT or AGENTCLAW_BIND, setup saves the hatchabot command an address the service does not listen at.
- **Check:** `grep -E '^(HATCHABOT|AGENTCLAW)_' .env` shows the AGENTCLAW_ line, with no HATCHABOT_ line of the same name.
- **Cause:** the service uses an AGENTCLAW_ setting when its HATCHABOT_ one is not set. The way the upgrade and setup read .env took only the new names.
- **Fix:** rename each AGENTCLAW_ line that has no HATCHABOT_ line of its own to the HATCHABOT_ name, then ./scripts/restart.sh. After upgrading, the upgrade reads the old names of the image and mirror settings as the service does, and setup reads them for the image, the mirror, the TLS certificate and the bind address. So do the restart's and the deploy's health checks and the installer's first-run link (AGENTCLAW_TLS_CERT, AGENTCLAW_BIND), which before read only the new names and asked plain http on this machine.
- **Fixed in:** `v2.193.0` (HB-1379, HB-1529).
- **Code:** `scripts/upgrade-helpers.sh` — `env_named`, `service_port`; `scripts/setup-host.sh` — `env_named`; `scripts/upgrade.sh` — `HATCHABOT_IMAGE_REGISTRY`; `scripts/restart.sh` — `LISTENER`; `scripts/deploy-release.sh` — `serving_wait`; `scripts/first-run-link.sh` — `env_named`; `src/config/legacyEnv.ts` — `applyLegacyEnv`

### hatchabot doctor says .env has no HATCHABOT_SECRET_KEY though it has one, because the file was saved with Windows line endings
- **Symptom:** hatchabot doctor fails with ".env has no HATCHABOT_SECRET_KEY", or reports default settings, though .env has those lines. On a Mac, the service may not start, or listens somewhere other than you set. The file was edited on Windows, or copied with a tool that wrote Windows line endings.
- **Check:** `grep -c $'\r' .env` prints more than 0 (or `file .env` says "with CRLF line terminators").
- **Cause:** each reader of .env treats a carriage return its own way. systemd (the service on Linux) ends the value there. A shell (the Mac's launchd job) keeps it as part of the value. Hatchabot's own reading of the file, doctor's included, skipped the line.
- **Fix:** `perl -pi -e 's/\r//g' .env`, then ./scripts/restart.sh. After upgrading, doctor and the app's own checks read such a file as systemd does, and doctor warns about it and gives that command (the Mac's service still keeps the carriage return in the value).
- **Fixed in:** `v2.193.0` (HB-1379, HB-1530).
- **Code:** `src/doctor.ts` — `carriageReturnLines`, `doctorReport`; `src/config/envFile.ts` — `activeValues`, `assignedIn`

### On a Mac, an upgrade, setup or a backup run by hand uses other settings than the service, for a .env line that names a variable
- **Symptom:** on a Mac, .env has a line that uses a variable set in your shell's profile (HATCHABOT_IMAGE=$MY_IMAGE, or a path under a variable of your own). Run from your shell, hatchabot upgrade or setup checks or fetches another runtime image than the agents use. A backup run by hand saves a key the service does not have, so its credentials do not decrypt after a restore, or looks in another backups folder. All the while, the launchd service reads that variable as empty.
- **Check:** the variable the line uses is set in your shell's profile (~/.zprofile, ~/.zshrc, ~/.bash_profile) and not in .env itself.
- **Cause:** these scripts source .env, as the launchd job does, but in a subshell of the shell that ran them, with its whole environment and its input. The launchd job has only HOME, PATH, USER, LOGNAME, SHELL and TMPDIR.
- **Fix:** before upgrading, set the variable in .env itself, above the line that uses it, or write the value out in full. After upgrading, they source .env with launchd's few settings, with this shell's PATH, and nothing on their input, as the job does. A .env line that uses PATH still reads this shell's PATH, not the one the job is given.
- **Fixed in:** `v2.193.0` (HB-1233, HB-1381).
- **Code:** `scripts/backup-volumes.sh` — `LAUNCHD_ENV`; `scripts/upgrade-helpers.sh` — `env_named`; `scripts/setup-host.sh` — `env_named`; `scripts/restart.sh` — `env_named`; `scripts/launchd-plist.sh`

### uninstall --purge takes minutes before it removes anything
- **Symptom:** ./scripts/uninstall.sh --purge sits for minutes before removing anything, on an install whose data folder holds many files (an import, photos kept there).
- **Check:** during the wait, `ps -ef` shows many short-lived head and tr processes under uninstall.sh.
- **Cause:** before removing the data folder, the purge looks there for another install's database. It read the first bytes of each file with two processes of their own.
- **Fix:** before upgrading, wait: it finishes, and decides the same either way. After upgrading, the shell itself reads each header, with no extra process per file.
- **Fixed in:** `v2.193.0` (HB-1153).
- **Code:** `scripts/uninstall.sh` — `is_database`, `other_databases`

### uninstall --purge says it will delete agent volumes and the database on an install that has no database
- **Symptom:** ./scripts/uninstall.sh --purge, on an install with no database (one never started, or a database moved elsewhere), says "MODE: --purge — agent volumes, the database … will be DELETED". It then finds no agent and removes no agent's volume. A purge refused because the database is named only in your shell did not say what it would still remove.
- **Check:** there is no database at the path the uninstall names.
- **Cause:** the warning was the same whether a database was found or not.
- **Fix:** nothing to do. After upgrading, the warning says there is no database, so no agent's volumes will be removed. It says the runtime images and the docker network are kept while containers of another install are on the machine (with no database, this install's own agents count as another's), and deleted when there are none; a purge with a database says the same of them. The refusal names what a purge would still remove: the data folder unless a database is in it, the hatchabot command's sign-in and the channel pin.
- **Fixed in:** `v2.193.0` (HB-1383).
- **Code:** `scripts/uninstall.sh` — `DB_FOUND`, `OTHERS_N`, `other_installs`, `GOES`

### An upgrade ends with "Then run hatchabot upgrade" right after "Rolling back to …", with nothing saying the rollback failed
- **Symptom:** hatchabot upgrade (or a deploy) prints "Rolling back to vX…", then an error, then "Then run hatchabot upgrade: it puts vX back first, from its record.", and exits 1, as if the rollback had worked.
- **Check:** the lines above name the step that failed: the checkout back, the dependencies' lock held by another install for half an hour, or, in a deploy, systemctl restarting the old release.
- **Cause:** when the rollback itself failed, the upgrade said only what to run next.
- **Fix:** run what it says, hatchabot upgrade: it puts the previous release back first, from its record. After upgrading, it first says that the rollback did not finish, and a deploy whose systemctl did not restart the old release says so.
- **Fixed in:** `v2.193.0` (HB-1383).
- **Code:** `scripts/upgrade.sh` — `rollback_or_redo`; `scripts/deploy-release.sh` — `rollback_or_redo`, `rollback()`

### After a host migration stopped part-way, ~/agentclaw-backups is gone and running it again does not put the link back
- **Symptom:** the migration to the new name stopped (Ctrl-C, a failure) while it moved the backups. ~/hatchabot-backups holds them, there is no ~/agentclaw-backups, and running the migration again does not make the link. AgentClaw, started again to roll back, makes an empty backups folder there.
- **Check:** `ls -ld ~/agentclaw-backups ~/hatchabot-backups` shows only the second.
- **Cause:** that step moved the folder, then made a link at the old path. Run again, it looked only for the old folder, which was gone.
- **Fix:** before upgrading, `ln -s ~/hatchabot-backups ~/agentclaw-backups`. After upgrading, the link is made first, beside the old path, and renamed into place once the backups have moved. A run again finishes it, and a run that stops in between says how to finish by hand.
- **Fixed in:** `v2.193.0` (HB-1350).
- **Code:** `scripts/migrate-rename-host.sh` — `BACKUPS_LINK`, `on_exit`

### Right after install, Docker refuses Hatchabot though you are in the docker group
- **Symptom:** on Linux, right after the installer added you to the docker group (before you logged out and back in), the service starts but every call to Docker fails with `permission denied while trying to connect to the Docker daemon socket`, and agents cannot be made or started.
- **Check:** `getent group docker | cut -d: -f4 | wc -c` prints a few thousand or more (a docker group with many members), and `id -nG` in a new shell does not list `docker` yet.
- **Cause:** the service's start (scripts/with-docker.sh) looks for you in the group's member list to start through `sg docker`. It piped the list to `grep -q`, which stops at its match. With a list over a few KB, the command still writing it died, and the check read as "not a member", so the service started without the group.
- **Fix:** before upgrading, log out and back in (or reboot), then `./scripts/restart.sh`. After upgrading, the start finds you in the list however long it is.
- **Fixed in:** `v2.193.0` (HB-1216).
- **Code:** `scripts/with-docker.sh` — `MEMBERS`

### A restart waits ten minutes "for another install of the dependencies" that names no pid, or two installs ran at once through a linked folder
- **Symptom:** `./scripts/restart.sh` (or the service's start) prints `Waiting for another install of the dependencies in <folder> to finish…` with no `(pid N)`, and goes on only after about ten minutes. Or, with the install folder reached through a symlink, an upgrade and a restart ran npm at once and the service then crashed with `Cannot find module …`.
- **Check:** for the wait, `ls ~/.local/state/hatchabot/deps-*.lock.d/` shows a lock folder with no `owner` file in it. For the link, `readlink -f` on the folder the service runs from differs from the path the upgrade or the timer was given.
- **Cause:** a run killed between making the lock and writing its holder left a lock with no holder, which others waited on for ten minutes. And the lock was keyed on the folder's path as given, so two paths to one folder took two locks.
- **Fix:** before upgrading, when no npm runs in the folder, remove the lock folder (`rm -r ~/.local/state/hatchabot/deps-<n>.lock.d`), then `./scripts/ensure-deps.sh` and `./scripts/restart.sh`. After upgrading, a lock with no holder counts as left over after a minute, and the lock is the folder's however it is reached (a folder with no link keeps the same lock). A run reached through a link also waits for, and takes, the lock a release before `v2.193.0` keys on the path as given, so an upgrade from such a release, or its timer, and a run of this one never install at once. A wait for that lock that runs out names it, and the command that removes it when no npm runs there.
- **Fixed in:** `v2.193.0` (HB-1377).
- **Code:** `scripts/ensure-deps.sh` — `DEPS_LOCK`, `DEPS_LOCK_OLD`, `holder_gone`, `take_deps_lock`; `scripts/upgrade-helpers.sh` — `deps_holder_gone`, `deps_take`, `deps_lock`; `scripts/upgrade.sh` — `DEPS_LOCK`, `DEPS_LOCK_OLD`; `scripts/deploy-release.sh` — `DEPS_LOCK`, `DEPS_LOCK_OLD`

### The hatchabot command fails with "Invalid URL" when Hatchabot listens on a link-local IPv6 address
- **Symptom:** with HATCHABOT_BIND set to a link-local IPv6 address and its zone (such as `fe80::1%eth0`), every `hatchabot` command fails with `Invalid URL`, and `hatchabot doctor` cannot check the listener.
- **Check:** `grep HATCHABOT_URL ~/.config/hatchabot/env` shows an address with a `%` in its brackets, such as `http://[fe80::1%eth0]:8080`.
- **Cause:** setup saved the bind address in the URL as it is. A URL writes a zone's `%` as `%25` (RFC 6874). Node's URL parser takes a zone in neither form, so the command cannot reach a listener that has one.
- **Fix:** listen on an address the command can reach as well: leave HATCHABOT_BIND unset, or set it to an address with no zone, then `./scripts/restart.sh`. Set `HATCHABOT_URL` in ~/.config/hatchabot/env to `http://127.0.0.1:<port>` (https with TLS), or remove the line and run setup again. After upgrading, the restart's, the deploy's and the installer's checks reach such a listener (they write the zone as `%25`, which curl takes), and doctor checks it by its address and port, which Node can ask though its URLs cannot carry a zone. The `hatchabot` command reaches such a listener too, by its address and port (its own certificate there with TLS), when `HATCHABOT_URL` names it with its zone, written `%25` or `%`: setup saves it so (`http://[fe80::1%25eth0]:8080`), keeps one saved that names the bind address (a bare `%` there written `%25`: after a bare one, a zone that starts with 25 is misread) or another port, and points one on this install's port at the listener once HATCHABOT_BIND has no zone. Doctor takes a saved one with this machine's address for this install, as any other, and asks the listener the .env describes, on its port now (HB-1539).
- **Fixed in:** `v2.193.0` (HB-1378, and the command's own requests HB-1539).
- **Code:** `scripts/setup-host.sh` — `CLI_ZONED`, `CLI_URL`, `zoned_url`, `own_listener`, `spelt_bare`; `scripts/restart.sh` — `PROBE_HOST`; `scripts/deploy-release.sh` — `serving_wait`; `scripts/first-run-link.sh` — `PROBE_HOST`; `src/doctor.ts` — `serviceUrl`, `probeControlPlane`, `doctorTarget`; `src/config/installTls.ts` — `zonedTarget`, `pinnedFetch`, `installFetch`; `src/cli.ts` — `installRequest`

### An upgrade or deploy went ahead while another was running in another time zone
- **Symptom:** two upgrades or deploys of one install ran at once (the timer's and one run by hand), and the second said it took the upgrade lock as left over; the install was then left part-way.
- **Check:** one of the two runs was of a release before `v2.191.0` (an install still on one, or the timer's repair of a cut-off deploy, which runs the deploy script of the release it puts back), and the two were started with different time zones (a shell with `TZ` set, the timer with none).
- **Cause:** a release before `v2.191.0` compares a run's start time as its own time zone writes it, so a holder started in another zone reads as one that is gone. `v2.191.0` and later also write the holder's start in UTC and read it so, but an older release's check cannot be changed.
- **Fix:** run the upgrade by hand with the timer's time zone (`env -u TZ`), or wait for the timer's run to end first. Once both sides run `v2.191.0` or later, nothing is needed. If the install was left part-way, run `hatchabot upgrade` (or `scripts/deploy-release.sh <tag>`) again: it puts the previous release back first, from its record.
- **Fixed in:** `v2.191.0` when both runs are that release or later (HB-1067). A run of an earlier release is not fixed (HB-1217).
- **Code:** `scripts/upgrade-helpers.sh` — `lock_left_over`, `proc_start_utc`, `started_as`

### After a restart the script names the wrong address, or says to set HATCHABOT_PUBLIC_URL when it is set
- **Symptom:** `scripts/restart.sh` (and an upgrade) ends with "Hatchabot is up on http://localhost:8080" and "Tip: set HATCHABOT_PUBLIC_URL …", though invitations show your `https://` address; or it names that address cut short.
- **Check:** .env sets the address under its name from before the rename (`AGENTCLAW_PUBLIC_URL`), or it has a `#` in it.
- **Cause:** only the printed line is wrong: the script read that one setting by a rule of its own, not as the service reads it.
- **Fix:** nothing is needed; upgrade to have the address the service uses.
- **Fixed in:** `v2.212.0` (HB-1542).
- **Code:** `scripts/restart.sh`; `scripts/service-env.sh` — `env_named`; `test/restartProbe.test.ts`

### Hatchabot listens on a port at random, or does not start, when PORT in .env is empty, 0 or has a note after it
- **Symptom:** on Linux, after editing .env, the web app is not at its port (`http://<this machine>:8080` by default), and `hatchabot doctor` asks port 8080 and finds nothing there. Or the service does not start, and `journalctl --user -u hatchabot` shows `ERR_SOCKET_BAD_PORT` and `Received type number (NaN)`.
- **Check:** `grep -n '^[[:space:]]*PORT[[:space:]]*=' .env` shows the last such line as `PORT=`, `PORT=0`, or a port with a note after it (`PORT=9137 # moved`), which systemd keeps as part of the value. For the port at random, `journalctl --user -u hatchabot | grep -i 'listening'` names a port other than 8080.
- **Cause:** the service read PORT as a number with 8080 only when the line was missing: an empty PORT or 0 asked the system for any free port, and a value with a note in it was no number, which the server refused. doctor takes 8080 for all three (and this release's scripts do too), so it asked another port than the one in use. Agents were also given 0, or the value with its note, as the port in the address they reach Hatchabot at, and `hatchabot accounts create` (with no public address set) gave a claim link of `http://localhost:/?claim=…`, or one with the note in it.
- **Fix:** before upgrading, write the port alone (`PORT=9137`), with any note on a line of its own above it, or remove the line for 8080, then `./scripts/restart.sh`. After upgrading, the service listens on 8080 for a PORT that is empty, 0 or no number, as doctor and the scripts ask, and agents are given 8080 too (rebuild an agent to give it the new address), as is the claim link.
- **Fixed in:** `v2.193.0` (HB-1529).
- **Code:** `src/config/envCatalog.ts` — `appPort`; `src/index.ts` — `appPort`; `src/api/routes.ts` — `createReach`; `src/orchestrator/provisioning/runtimeSpec.ts` — `HATCHABOT_INTERNAL_URL`; `src/cli.ts` — `serviceUrl`. `src/doctor.ts` — `servicePort`.

### The follow-latest or channel timer set a good release aside after a cut-off deploy's repair kept failing
- **Symptom:** the follow-latest timer's log says `Deploying vX.Y.Z did not complete 8 times in a row. It will not be retried; the next tag will be.` (the channel timer: `Upgrading to vX.Y.Z did not complete 8 times in a row.`), and each of those tries stopped at the repair of a deploy or upgrade cut off before, never at the release itself; once the repair went through, the release stayed aside.
- **Check:** the same ticks show `A deploy of … was cut off part-way — putting vA.B.C back first.` (or `An upgrade of … was cut off part-way`), then `index.lock is in the way`, `Could not check out …` or `Another install of the dependencies … has held … for half an hour`; `cat ~/.local/state/hatchabot/follow-latest-failed` (or `follow-channel-failed-<n>`) names the release.
- **Cause:** a deploy or upgrade whose repair of one cut off failed before the release was touched exited 3, which the timers count as a failed try of the release.
- **Fix:** before upgrading, clear what the repair stops at (the lock the message names, once no git or npm runs there), then deploy the release by hand (`scripts/deploy-release.sh vX.Y.Z`, or `hatchabot upgrade <channel>`) or remove the set-aside file above. After upgrading, such a repair says `The repair did not go through (above), and vX.Y.Z was not touched: it is tried again later, less and less often (an hour apart at most). This does not count against vX.Y.Z.` The repair waits on a clock of its own (5, 15, 35, then 55 minutes) and never sets the release aside; the release is deployed on the first tick the repair goes through.
- **Fixed in:** `v2.193.0` (HB-1431).
- **Code:** `scripts/upgrade-helpers.sh` — `repair_failed`; `scripts/deploy-release.sh` — `finish`; `scripts/upgrade.sh` — `finish`; `scripts/follow-tries.sh` — `repair_open`, `repair_waiting`, `note_repair`, `forget_repair`; `scripts/follow-latest.sh` — `repair_ended`, `repair_cut`; `scripts/follow-channel.sh` — `repair_clock`, `repair_ended`

### `uninstall.sh --purge` said it removed the database, but it is still there
- **Symptom:** after `./scripts/uninstall.sh --purge`, which said "removed the database in <folder>" (or, when the folder is Hatchabot's own and went whole, "removed <folder>") and "Its agents, volumes and database are gone." (or, with a volume it could not remove or an agent left on a runner, "Its agents and database are gone, but…" or "…their volumes and the database are gone."), the database file is still on disk, with its `-wal`, `-shm` and `.lock` beside it. Since v2.193.0 the purge says "removed the link to the database in <folder>" (or "removed <folder>"), "kept <file>, the database <path> was a link to, and whichever of its -wal, -shm and .lock are beside it: only the link was removed", and that the link to its database is gone and "the database it led to is kept, at <file>".
- **Check:** `HATCHABOT_DB` in the install's `.env` (or the install's `data/hatchabot.sqlite`) was a link (`ls -l` showed `->`), and the file still there is the one it pointed at.
- **Cause:** SQLite follows a link to its database, and makes its `-wal` and `-shm`, and the server its lock, beside the file the link leads to. The purge removes the files at the path the install names, which is the link.
- **Fix:** if no other install uses that database, delete it, with the files beside it named for it (`<name>-wal`, `<name>-shm`, `<name>-journal`, `<name>.lock`). Its agents' volumes were removed by the purge.
- **Fixed in:** `v2.193.0` (said; the database the link led to is kept)
- **Code:** `scripts/uninstall.sh` — `rm_db`, `DB_KEPT`

### An operation or usage pass is cut off during a service restart

- **Symptom:** Activity shows an interrupted runner image copy after a normal restart, the last usage sample is missing, a merged proposal appears pending again, or setup finishes but the owner's first chat message goes unclaimed.
- **Check:** compare the service stop time with the operation in Activity or the sample in the service log. For a proposal, look for its lesson in the master's playbook and in the pending list. On a release with the fix, a drain that used all ten seconds logs `shutdown deadline reached` under the service name `drain`.
- **Cause:** earlier releases closed SQLite as soon as they received the stop signal. An image copy or usage pass could still be writing its result. Shutdown could also reopen a merge during its playbook write or interrupt setup before it saved the first-contact watch.
- **Fix:** on an older release, let the operation finish before restarting. With the fix, the service stops admitting requests and gives tracked work up to ten seconds to settle. Admitted ordinary HTTP requests can finish on the main, proxy and public listeners during that time. If the client disconnects while its handler is running, the response hooks can still finish their writes during the drain. During the drain, a large write stays in the WAL until the checkpoint helper runs. At the deadline the service closes the remaining sockets and skips or ends the optional WAL checkpoint. The serving lock is released even if a response is stalled or an open iterator prevents SQLite from closing. Work from the stopped service cannot issue a late database write or compaction command. A host that supplied the SQLite handle can continue using it. A staged settings change and the startup tidy’s backup for an abandoned change are discarded. The replacement reads committed changes from the WAL. After a deadline, check the operation in Activity when the service starts again.
- **Fixed in:** `v2.204.0` (HB-1695).
- **Code:** `src/util/appShutdown.ts` — `AppShutdown`, `trackedWork`; `src/api/appShutdown.ts` — `installAppShutdown`; `test/appShutdown.test.ts`

### The service exits 143 on stop or upgrade

- **Symptom:** a stop or upgrade ends the service with status 143. Its log ends without evidence of an orderly shutdown. If a rollback note was waiting, its timestamp can stay at the time the note was written.
- **Check:** on Linux, check the stop time and status in `journalctl --user -u hatchabot`, then look for `node_modules/.bin/tsx` in the start command shown by `systemctl --user cat hatchabot`. On macOS, check the job's last exit status with `launchctl list com.hatchabot.control-plane` and look for the same command in `~/Library/LaunchAgents/com.hatchabot.control-plane.plist`. When a rollback note was due for a new timestamp, an orderly stop logs `holds.rollback_note_restamped`.
- **Cause:** the tsx command runs the service as a child. If its event loop stays busy through two 30 ms waits, tsx can kill the child before its shutdown handler finishes and exit 143.
- **Fix:** upgrade to a release containing HB-1681. It changes only the recognised older launcher. An older `deploy-release.sh` driving a deploy skips the step even if the new tree includes it. Run `hatchabot doctor` in the target checkout. For an older launcher on Linux run `./scripts/upgrade-step.sh && systemctl --user restart hatchabot`. On macOS run the launchctl repair command printed by doctor. For a custom launcher, edit the start command by hand, keeping the other settings. On rollback across an unknown newer launcher, follow the release’s Upgrading notes to reinstall the restored unit.
- On releases with the corrected launcher that predate HB-1681, reinstall the definition by hand. On macOS, run `./scripts/setup-host.sh`. On Linux with an installer-written unit, run the following in Bash from the install folder. It reads the service’s quoted or legacy unquoted PATH so the installer uses the Node that loads the installed SQLite binary.

  ```bash
  (
    set -o pipefail
    # A marker after each match makes an empty or duplicate assignment visible.
    unit_path="$(systemctl --user cat hatchabot.service |
      sed -n -e 's/^Environment="PATH=\(.*\)"$/\1./p' \
             -e 's/^Environment=PATH=\([^[:space:]"\\]*\)$/\1./p' |
      sed -e 's/%%/%/g' -e 's/\\\(["\\]\)/\1/g')" || exit 1
    unit_path="${unit_path%.}"
    if [[ -z "$unit_path" || "$unit_path" = *$'\n'* ]]; then
      echo 'No single installer PATH found. Check the service PATH before reinstalling.' >&2
      exit 1
    fi
    PATH="$unit_path" ./scripts/install-service.sh
  )
  ```

- If the file is missing, unreadable or belongs to another checkout, verify which checkout should run the service. Restore read access or use that checkout’s installer from a shell with its Node and Docker on PATH.
- **Fixed in:** `v2.204.0` (launcher); automatic service updates in `v2.208.0` (HB-1681, HB-1710).
- **Code:** `deploy/hatchabot.service`, `scripts/launchd-plist.sh`, `scripts/upgrade-step.sh`, `src/store/rollbackMark.ts` — `restampRollbackMark`, `test/startService.test.ts`, `test/upgradeStep.test.ts`

### Hatchabot keeps running after stopping npm, or never starts in dev mode

- **Symptom:** after sending SIGTERM to the `npm start` PID, Hatchabot still serves requests and holds the database lock. On Node 22.0.0, `npm run dev` can wait for file changes without starting Hatchabot.
- **Check:** run `npm pkg get scripts.start scripts.dev` in the install folder. A start command beginning with `node` can leave a shell between npm and Node. In the affected dev command, `--watch` comes immediately before `--import`.
- **Cause:** npm forwards TERM to its script shell. When that shell has a separate Node child, the child can miss TERM. The Node 22.0.0 watcher also drops the argument following `--watch`, which removes the preload flag in the affected command.
- **Fix:** if a service is still running, identify the Hatchabot Node child for that install and send it SIGTERM before restarting. Upgrade to the corrected scripts. Both use `exec node`, and dev places `--watch` after the preload path.
- **Fixed in:** `v2.204.0` (HB-1710).
- **Code:** `package.json`, `test/startService.test.ts`

### An embedded start rejects the providers option

- **Check:** Look for `The providers option was retired. Pass createProviders to start().` and check the options object the embedding code passes to startup.
- **Cause:** The old option supplied a prebuilt provider map. Docker providers now need the install's warning callback when they are constructed. Ignoring the old option could run boot cleanup against the default Docker daemon.
- **Fix:** Replace the providers option with a createProviders function that returns the intended map. For a mock, return the map containing that mock. For a Docker provider, pass the function's first argument as volumeEvent when constructing the provider. Startup refuses the retired option before acquiring the install, opening SQLite or contacting Docker.
- **Fixed in:** — (the option is refused since `v2.204.0`, HB-1654)
- **Code:** `src/index.ts` — `StartDeps`, `start`; `test/start.test.ts`

### A new-agent budget with a limit action disappears after restarting on macOS

- **Check:** Look at the saved new-agent budget. An older writer could leave a line such as `HATCHABOT_NEW_AGENT_BUDGET=12 pause`. The service log may say `pause: command not found`.
- **Cause:** The launchd launcher sources the settings file with Bash. An unquoted space ends the assignment.
- **Fix:** Quote the value, for example `HATCHABOT_NEW_AGENT_BUDGET='12 pause'`, or save the budget again with the fixed release. Both launchd and systemd can load the saved value.
- **Fixed in:** `v2.204.0` (HB-1650).
- **Code:** `src/orchestrator/settings/defaults.ts` — `createDefaults`, `scripts/service-env.sh` — `env_named`.

### Saving a machine setting changes a line inside a multiline value

- **Check:** In the settings file, check whether an apparent assignment lies between the opening and closing quotes of a different value, or follows a continued line.
- **Cause:** The settings writer used to match individual lines inside a multiline assignment. CRLF endings could hide the opening quote. Trimming a single-line value could also make its final escaped space look like a continuation.
- **Fix:** Restore the original multiline value from a known-good copy if needed. The fixed writer leaves a multiline file intact and accepts a single-line value ending in an escaped space. To use the settings control, first put the value named in its error on one line if the setting supports that representation.
- **Fixed in:** `v2.204.0` (HB-1650).
- **Code:** `src/config/envFile.ts` — `multilineSetting`, `src/ops/tailnet.ts` — `writeEnvVar`, `unsetEnvVar`.

### A line changed by hand in the settings file is back after a start

- **Symptom:** A line of the settings file (`.env`) changed by hand, or by another Hatchabot command, in the first moments after a start, has its old value again: for example `HATCHABOT_PUBLIC_ACCESS=funnel` back after it was emptied by hand, so the next restart opens public access. Rarely, a `.env.tmp-…` file is left beside the settings file after a stop.
- **Check:** A `.env.bak-<date>` copy beside the file, made at that start, holds the old value, and the log of that start says `env.synced`. A `.env.tmp-<pid>-…` file beside `.env` is a copy a stop cut off.
- **Cause:** At each start Hatchabot puts the settings file in order (every setting listed, in groups) in the background: it reads the file, writes its tidied copy beside it and renames the copy over the file. A change made between the read and the rename was written over, and a stop did not wait for the tidy, so a stop in the middle of it could leave the copy behind.
- **Fix:** Upgrade. The tidy now looks at the file again once its copy is written and puts the copy in place only if the file is still as it read it; otherwise it removes the dated copy it made of that read, starts again from what is there, and after three tries leaves the file as it is (`env.sync_refused`: "… kept changing while it was being put in order: left as it is"). A stop waits for the tidy. On an older release, make the change again once the start is done, and remove a leftover `.env.tmp-…` file (the settings file itself is whole: the copy is only put in place by a rename).
- **Fixed in:** `v2.205.0` (HB-1753).
- **Code:** `src/config/envFile.ts` — `syncEnvFile`, `replaceEnvFile`, `TIDY_TRIES`; `src/index.ts` — `syncEnvFile` (the start's tidy, in the drain).

### A line changed by hand in the settings file is back after a setting was saved in the app

- **Symptom:** A line of the settings file (`.env`) changed by hand, or by another Hatchabot command, has its old value again after a setting was saved from the app at about the same time: the public-access switch or its guest and invited-only switches, Settings → Hosts → Defaults or Automatic rebuilds, the restore drill, memory search's default, the tailnet address. For example `HATCHABOT_PUBLIC_ACCESS=funnel` is back after it was emptied by hand while the guest switch was saved, so the next restart opens public access.
- **Check:** The saved setting's line is in the file with its new value, and the line changed by hand has the value it had before that save. A save that refused answers "The settings file kept changing while this was being saved: left as it is. Try again." (`EAGAIN`).
- **Cause:** Each save read the file, wrote its changed copy beside it and renamed the copy over the file. The lock it takes orders only this process's saves; a change by hand or by another process takes none, and one made between the read and the rename was written over with the file as the save had read it.
- **Fix:** Upgrade. A save now looks at the file again once its copy is written and puts the copy in place only if the file is still as it read it; otherwise it reads the file again and makes its change on what is there, by the same rules (a value somebody chose is still not written over), and after three tries leaves the file as it is and says so. On an older release, make the hand change again after the save. An independent editor can still save between the final read and the rename. If both saves overlapped, reopen the file after the app answers and reapply any missing line.
- **Fixed in:** `v2.205.0` (HB-1758).
- **Code:** `src/ops/tailnet.ts` — `writeEnvVar`, `unsetEnvVar`, `editSettings`, `setLine`, `EDIT_TRIES`; `src/config/envFile.ts` — `replaceEnvFile`.

### An empty HATCHABOT_PREFIX or HATCHABOT_IMAGE in .env names nothing docker accepts

- **Symptom:** With `HATCHABOT_PREFIX=` or `HATCHABOT_IMAGE=` written empty in `.env`, a runner's agents fail to be made (docker refuses a name that starts with `-`, or an empty image), `hatchabot doctor` counts no containers and inspects no image, and a backup names archives `-vol-….tgz`, while other parts of Hatchabot took the empty value as `hatchabot`.
- **Check:** `grep -E '^(HATCHABOT_PREFIX|HATCHABOT_IMAGE)=$' .env`.
- **Cause:** Some readers took an empty value as written and others as the default.
- **Fix:** Upgrade: empty is the default everywhere, as the scripts' `${HATCHABOT_PREFIX:-hatchabot}` reads it, so the start, its local provider, the doctor and the backup name the same containers and volumes. On an older release, take the empty line out of `.env` (or comment it), or set it to the default, and restart.
- **Fixed in:** `v2.205.0` (HB-1731).
- **Code:** `src/config/envCatalog.ts` — `envSettings`, `nameOrDefault`; `src/index.ts` — `createInstallProviders`, `agentVolumes`.

### What’s new shows an older release or keeps the New marker after reading

- **Check:** compare the version in the footer with the version and date at the top of the installed CHANGELOG.md. Check whether the release has a suffix such as `-rc.2`, the tab stayed open through a rollback, or the browser has run out of storage.
- **Cause:** the panel skipped prerelease headings. The footer could keep the version from the original page or read an old marker after a storage write failed. Opening the panel during the first account lookup could also leave it loading.
- **Fix:** reload the page after an upgrade or rollback. With the fix, the footer becomes available once the account is known. It shows the running version returned with the notes, orders numbered prereleases like the upgrade script, and remembers a successful read in this tab even when storage is full.
- **Fixed in:** `v2.206.0` (HB-1851).
- **Code:** `src/api/machine/releaseNotesRoutes.ts` — `registerReleaseNotesRoutes`. `web/app/release-notes.js` — `renderReleaseVersion`, `openReleaseNotes`.

### On a Mac, doctor probes port 8080 even though Hatchabot answers on the configured port

- **Check:** Compare the listener in `hatchabot doctor` with the last `PORT` assignment in the service settings. On affected installs the port is set with an `export PORT=…` line.
- **Cause:** The launchd wrapper sources the file in Bash. Older versions of doctor skipped exported assignments when choosing the listener.
- **Fix:** If doctor reports an unresolved setting, check the line number in the message. Write each assignment on its own line and use a literal value, such as `PORT=9137`. Run doctor again.
- **Fixed in:** `v2.207.0` (HB-1892)
- **Code:** `src/doctor.ts` — `envMap`, `serviceUrl`. `src/config/envFile.ts` — `launchdValues`. `scripts/service-env.sh` — `env_named`.

### An installer preview offers to install or start Docker

- **Check:** The installer was run with HATCHABOT_DRY_RUN=1 on a machine where Docker is missing, stopped or inaccessible to the current user.
- **Cause:** Earlier installers ran Docker setup before checking for a dry run. Accepting an offer, including through HATCHABOT_YES=1, could change the machine.
- **Fix:** Use the updated installer for a preview. It checks for the Docker client and, on systemd hosts, the service state without contacting the daemon. It reports the prerequisite, selected release and install mode before exiting.
- **Fixed in:** `v2.207.0` (HB-1890).
- **Code:** `install.sh` — `HATCHABOT_DRY_RUN`

### A native rollback could not put the saved dependencies back

- **Symptom:** An upgrade or deploy reports `Could not remove node_modules` or `Could not move node_modules.prev to node_modules` and prints the repair record path.
- **Check:** In the affected checkout, look for `node_modules.prev` and read the filesystem error immediately before the message.
- **Cause:** The rollback could not remove the partial installation or rename the saved dependencies. Earlier versions could clear the record after either operation failed.
- **Fix:** Correct the filesystem error, keep the saved dependencies and record in place, then rerun the upgrade or deploy for that checkout. If repair still fails, the timer retries without counting a failure against the requested release.
- **Fixed in:** `v2.207.0` (HB-1887).
- **Code:** `scripts/upgrade-helpers.sh` — `restore_deps`; `scripts/upgrade.sh` and `scripts/deploy-release.sh` — `rollback`

### A purge stopped because it could not confirm removal of the database

- **Symptom:** `uninstall.sh --purge` exits 1 with `Could not confirm removal of` followed by the database path, or names the database a removed link led to and the settings file kept for its key.
- **Check:** Check the named path and any filesystem error above it. Look for missing search or write permission on its parent, a read-only filesystem, or an unavailable mount.
- **Cause:** The main database entry survived removal, or the purge could not establish that it was absent. Previously the purge could delete the key and recovery files while the database still needed them.
- **Fix:** Keep the named settings file and all database files together while correcting the filesystem problem. To recover data, preserve the WAL and journal with the database. If the main file is gone and only a schema copy remains, the purge names the leftover file.
- **Fixed in:** `v2.207.0` (HB-1888).
- **Code:** `scripts/uninstall.sh` — `remove_main_db`, `rm_db`

### The upgrade restarted the service, but the page still shows the old version

- **Symptom:** A recorded restart reports `Service was restarted but did not confirm version` and the upgrade attempts rollback.
- **Check:** At the listener printed by the restart, check `/healthz` and compare the page's `HATCHABOT_VERSION` with the top-level `version` in the started checkout's `package.json`. A recorded restart can read it with Python 3 when Node is off PATH. The one-shot recovery probe still needs Node to confirm it.
- **Cause:** An old process can answer the health check while the new one is starting or has failed to take the port. Earlier releases could accept that health response and discard the rollback copy.
- **Fix:** Check the service log for a startup or bind error and identify which process owns the listener. Correct the startup problem before retrying the upgrade. The restart waits through a temporary mismatch during startup.
- **Fixed in:** `v2.207.0` (HB-1889). Applies when the tree being started contains the fix.
- **Code:** `scripts/restart.sh` — `serves_version`

### On a Mac, Hatchabot changes port after a restart

- **Check:** Compare the order of the port assignments in the settings file with the backup the startup tidy made. A quoted export such as `export "PORT=9137"` above `PORT=8123` should leave 8123 in force.
- **Cause:** The tidy used to move the quoted export below the plain assignment. Bash then applied 9137 last on the next start.
- **Fix:** Restore the intended port with one plain `PORT=8123` assignment, using your port number, and restart. With the fix, the tidy leaves the file alone when it cannot interpret a raw shell line.
- **Fixed in:** `v2.210.0` (HB-1907).
- **Code:** `src/config/envFile.ts` — `syncEnvText`, `sourcedValues`.

### On a Mac, the service stops starting or opens a different database after a settings tidy

- **Check:** Compare the settings file with its latest tidy backup. Look for a failing command substitution moved to the end, or a database path starting with `~/` moved above the assignment to `HOME`.
- **Cause:** launchd starts Hatchabot only if Bash finishes sourcing the file successfully. The last assignment can take its status from a command substitution. Bash also expands a leading tilde using the home directory in force on that line.
- **Fix:** Restore the previous line order from the backup and restart. After upgrading, a tidy that encounters these expansions leaves the settings file in place.
- **Fixed in:** `v2.210.0` (HB-1907).
- **Code:** `src/config/envFile.ts` — `syncEnvText`, `shellExpansion`.

### On a Mac, the sign-in mode or the address used for invite links reverts after restart

- **Check:** Look for a commented example above an active `export HATCHABOT_AUTH=password` or an exported `HATCHABOT_PUBLIC_URL` in the service settings. Bash uses the last active assignment for each name. If the mode already ends on `accounts` and Hatchabot still shows shared-password sign-in, the switch is waiting for a restart.
- **Cause:** The save could change the example or an earlier plain assignment. The later export then restored the previous value at startup.
- **Fix:** Restart to finish a saved switch. A retry on the fixed release preserves the owner and issued recovery code. For a pending save, upgrade and try again. An unrelated literal such as `two\ words` is accepted. If Hatchabot reports an unresolved line, put the setting on that line in plain assignment form with a literal value.
- **Fixed in:** `v2.210.0` (HB-1908).
- **Code:** `src/ops/tailnet.ts` — `setLine`, `writePublicUrl`. `src/config/envFile.ts` — `launchdValues`. `src/orchestrator/accounts/familyAccounts.ts` — `createFamilyAccounts`.

### Saving a tailnet link overwrites a chosen public address

- **Check:** Look at the last active `HATCHABOT_PUBLIC_URL` in the previous settings. On Linux, check its line ending. On either platform, check the hostname after any URL user information.
- **Cause:** The Linux writer could overlook an assignment ending in CRLF. The loopback check could also mistake a username of `localhost` for the destination host.
- **Fix:** Restore the chosen address on its active line and restart. After upgrading, the save recognises Linux CRLF assignments and checks the parsed hostname before replacing an HTTP or HTTPS loopback URL.
- **Fixed in:** `v2.210.0` (HB-1908).
- **Code:** `src/ops/tailnet.ts` — `setLine`, `writePublicUrl`.

### A purge stops: HATCHABOT_ENV_FILE is set in this shell

- **Symptom:** `uninstall.sh --purge` stops with `HATCHABOT_ENV_FILE is set in this shell` and removes nothing.
- **Check:** `echo "${HATCHABOT_ENV_FILE-unset}"` in the shell that ran the uninstall; look for it in the service's environment too (the systemd unit or its drop-ins, the launchd job).
- **Cause:** The setting is for tests. It points the service at a settings file other than the `.env` in its install folder, but the command line, `hatchabot doctor`, backups and uninstall always read the install folder's `.env`. With it set, a purge could not be sure which database it was removing.
- **Fix:** `unset HATCHABOT_ENV_FILE`, then run the uninstall again. If the service's environment sets it too, move those settings into the install folder's `.env` and take it out, so every part of Hatchabot reads the same file.
- **Fixed in:** `v2.210.0` (HB-1906).
- **Code:** `scripts/uninstall.sh`; `src/config/envFile.ts` — `envFilePath`

### Docker is unusually busy just after Hatchabot restarts

- **Check:** Check the agents' Activity around the restart for more than six overlapping recoveries. For example, six already-running agents can have work due when a manager’s tools restart is skipped and its waiting app install begins. This can happen even if startup marked no agents running.
- **Cause:** Startup allowed six recoveries from each group at once. A skipped tools restart or a snapshot restore finishing could also send work to Docker while all six slots were busy.
- **Fix:** Let the current recovery finish. After upgrading, ready agents in the same boot pass share six slots. An unfinished operation leaves the slots available to others. A completed restore and a skipped manager’s waiting install use the same slots through completion.
- **Fixed in:** `v2.210.0` (HB-1869).
- **Code:** `src/orchestrator/lifecycle/bootRecovery.ts` — `resumeBootOperations`. `src/orchestrator/lifecycle/afterStart.ts` — `afterItsOperation`. `src/util/queues.ts` — `semaphore`.

### Retrying an embedded start adds shutdown listeners

- **Check:** In a process that calls Hatchabot’s start function, compare the SIGTERM and SIGINT listener counts before the call and after provider construction fails. On affected versions each failed attempt leaves another listener on each signal. If the emitter refuses SIGINT during registration, check for an extra SIGTERM listener alone.
- **Cause:** The failure closed the database and released its lock, but skipped the shutdown step that removes the listeners.
- **Fix:** Restart the embedding process to clear accumulated listeners. Upgrade so future failed starts remove their own listeners before returning the error.
- **Fixed in:** `v2.210.0` (HB-1870).
- **Code:** `src/index.ts` — `startInstall`, `startOnDatabase`. `src/api/bootSchedules.ts` — `registerBootSchedules`.

### Purge cannot confirm that the service's database is absent

- **Check:** Look up the full database path printed by uninstall, including any literal `#`. Check that its parent folders are searchable, mounted and reachable without a symlink loop.
- **Cause:** When two settings readers interpreted the database path differently, an older purge could select the alternate file even after a lookup error at the service's path.
- **Fix:** Restore access to the service's database folder and verify which database the service uses before retrying. Purge checks the final entry inside the reachable parent folder. A missing parent or dangling link stops it before shutdown, even when there is no alternate database.
- **Fixed in:** `v2.210.0` (HB-1913).
- **Code:** `scripts/uninstall.sh` — `db_entry_absent`

### Purge keeps the settings file for the database key

- **Check:** Read the database and settings paths in the output. Check whether the original volume is mounted, whether the configured database is a symlink, and which units, CLI files and Docker resources the run reported removing.
- **Cause:** An empty mountpoint can conceal the original database. A different file can also appear at the same name during shutdown. Removing a symlink leaves its target intact.
- **Fix:** Keep the named `.env` with the original database. Purge records the file and directory before reading agents, checks again before and after stopping services, and removes the key only after verifying removal of that same database. An absent database (including on a retry), a link-only removal, or an unverified unlink keeps the key. Remount and verify the original path before retrying. To resume service after a stop, run the restart commands printed for your jobs. If Docker cleanup already removed the listed volumes, retry with `--purge-anyway` after checking the path.
- **Fixed in:** `v2.210.0` (HB-1914).
- **Code:** `scripts/uninstall.sh` — `db_identity`, `check_database`, `remove_main_db`

### An installer dry run shows a newer release than setup finishes

- **Check:** Compare the tag in the install folder's `BUNDLE.json` with the release in the preview. Setup may already have written its settings file without installing the service.
- **Cause:** The preview used the channel release before checking which bundle was already unpacked.
- **Fix:** Rerun the installer to finish the unpacked release. Run `hatchabot upgrade` afterward for the channel release. The dry run shows both when they differ. If another folder owns the service, use that install. If setup cannot determine the unpacked tag, restore the matching bundle metadata and retry.
- **Fixed in:** `v2.210.0` (HB-1911).
- **Code:** `install.sh` — `set_up`

### A purge refuses because the data folder is a link

- **Symptom:** `uninstall.sh --purge` ends at once, exit 2: "The data folder <folder> is a link to <target>. … Refusing: nothing was stopped or removed." Before the fix the same install went through the whole purge (its units, CLI and agents' containers and volumes removed) and only then ended "Could not confirm removal of <database>" and "Purge incomplete", the database and `.env` still there. With no database under the link (the disk it is on not mounted), it says "There is no database at <database> now (is the disk the link leads to not mounted?)"; before the fix that purge removed the link, so mounting the disk again no longer brought the install's database back.
- **Check:** `ls -ld <install>/data` (or the folder `HATCHABOT_DB` in `.env` names, such as a `hatchabot-data`) shows `->`; `readlink -f` on it prints the folder the database is really in.
- **Cause:** a purge removes Hatchabot's own data folder (the install's `data/`, or a folder named `hatchabot-data`) whole when nothing else is in it, and a removal through a link takes only the link: the database stayed, and so did `.env`, whose key goes only with the database the purge identified and removed. Until the fix this was found only at the data step, the last one.
- **Fix:** put the line the refusal prints, `HATCHABOT_DB="<path>"`, in the install's `.env` (the same database, named where it really is: where the link leads, or, when the database file is a link too, the file it leads to; quoted so that systemd and the Mac's launchd job read a path with a space or a `$` alike), then run the purge again. It removes the database there with its `-wal`, `-shm` and the files Hatchabot keeps beside it (and the folder, when it is named `hatchabot-data` or `agentclaw-data` and holds nothing else), the service, the CLI, the agents and their volumes, and `.env`; then remove the link yourself (the `rm '<link>'` it prints). With no database there: mount the disk it is on and run the purge again, or, if it is gone for good, remove the link yourself first. A linked data folder that also holds another database or another install's move copies, or a backup folder the purge keeps (without `--backups`, or with it when another install's sets or files of yours stay there), is purged through the link as before. After an older release's purge stopped late, the database and `.env` are intact: do the same, adding `--purge-anyway` if it says the agents' volumes are gone.
- **Fixed in:** `v2.211.0` (HB-1957).
- **Code:** `scripts/uninstall.sh` — `data_folder_plan`, `backups_go_whole`, `env_value`, the linked data folder's check before the stop

### A purge removed the file `.env` is a link to, and with it the database key

- **Symptom:** the install's `.env` is a link to a file in the data folder (such as `data/service.env`), and the database is a link to another disk. After `uninstall.sh --purge`, which ended "Purge incomplete. Kept <install>/.env for the database key.", `.env` leads nowhere: the database on the other disk is there, and its key is gone with the data folder.
- **Check:** `ls -l <install>/.env` shows `->` to a file under the data folder; `ls -l <data folder>/hatchabot.sqlite` shows `->` too.
- **Cause:** the purge removed the data folder's entries one by one (`rm -rf`) before its key rule, which keeps `.env` while the database is not removed, had decided. `.env` itself was kept, but not the file it is.
- **Fix:** after the fix, the purge finds the file `.env` is (every link followed) before it removes anything, and keeps that file, and any folder that holds it, until the database it opens is gone; it says "kept <path> for now: it is or holds <file>…". With the database kept, they stay with `.env`. Before the fix the key comes back only from a backup set (each holds `secret-key.env`) or a copy of the file of your own.
- **Fixed in:** `v2.211.0` (review of HB-1957).
- **Code:** `scripts/uninstall.sh` — `followed_path`, `holds_key`, `rm_tree`

### A purge that stopped part way removed `~/.config/hatchabot/env`, the file `.env` is a link to

- **Symptom:** the install keeps one settings file for the `hatchabot` command and the service: its `.env` is a link to `~/.config/hatchabot/env` (or to the channel pin, `~/.config/hatchabot/channel`, or `data/channel`). `uninstall.sh --purge` stopped after its "Unlinking the hatchabot CLI…" step (for example "Docker stopped answering part-way… Kept the database (…) and <install>/.env"), and now `.env` leads nowhere: the database is there, its key is gone.
- **Check:** `ls -l <install>/.env` shows `-> …/.config/hatchabot/env`, and `ls -l ~/.config/hatchabot/env` says there is no such file (or, when that was itself a link to a file of yours, no such link).
- **Cause:** the purge's CLI clean-up removed its three files directly, before the database step, past the rule that keeps the file `.env` is until the database is gone.
- **Fix:** after the fix, the CLI clean-up removes its three files by unlink only, never a folder (one found at one of those names is said, "it is a folder, not the file the hatchabot command keeps there", and not entered), and by that rule: the file `.env` is, or a link `.env` leads through to it, is kept ("kept ~/.config/hatchabot/env for now: it is …" or "it leads to …") and unlinked only once the database has gone, from the folder it was kept in (a folder found there by then is said and left, exit 1). What else was kept for the key (a backup set, an entry of the data folder) goes then too, from the folder it was kept in, every byte of its name: a folder whose name ends in a line break was read as the folder beside it, whose entry of that name went instead; one whose folder is no longer the one its path leads to is said and kept, exit 1. A purge that stops part way leaves both, and the next run finishes. A run that finds no database (one cut off just after the database went, or a disk not mounted) keeps the key and what was kept for it, says "Kept the database key, <file> …", and ends with exit 1: delete them by hand once no database needs that key. A link of the CLI's that leads nowhere is unlinked too. After an older release removed the key: put it back from a backup set (each holds `secret-key.env`) or your own copy, at `~/.config/hatchabot/env`, then run the purge again.
- **Fixed in:** `v2.211.0` (HB-1983).
- **Code:** `scripts/uninstall.sh` — `cli_unlink`, `release_unlinks`, `rm_tree`, `release_held`, `real_dir`, `holds_key`, the CLI clean-up

### A purge that stopped part way left `.env` leading nowhere, though the key had another name, a link or folder on the way went, or the database was at `data/channel`

- **Symptom:** `uninstall.sh --purge` stopped part way ("Docker stopped answering part-way… Kept the database (…) and <install>/.env") or kept the database a link led to ("Purge incomplete. Kept <install>/.env for the database key."), and now `.env` leads nowhere, or the database it said it kept is gone. One of: on a Mac, `.env` is a link to `~/.config/hatchabot/ENV`, the hatchabot command's `env` by a name in another case; `.env` leads through a link in the data folder (`data/config/env` → `~/.config/hatchabot/env`, or `data/config` a link to a folder); the file `.env` is has the name of a schema copy beside a database that is a link (`<database>.from-…`); `.env` leads through a folder a `..` then leaves (`data/pivot/../key.env`), and that folder went; or `.env` says `HATCHABOT_DB=data/channel`, and the "Unlinking the hatchabot CLI…" step said "removed this install's channel". Or a run after such a purge removed the database, kept under the name of one of the hatchabot command's files (the database a link at its path led to `~/.config/hatchabot/channel`, or a second hard link of it there), as that file. Or a link beside the database to the folder the key is in stayed after the purge, which ended 1 ("kept …: a folder is there now, not the file that was kept").
- **Check:** `ls -l <install>/.env`, then `ls -l` each link it leads through (`readlink` each), and `ls -l <install>/data`; `ls -li ~/.config/hatchabot` and the database (one inode number for two names is one file).
- **Cause:** the purge's key rule, which keeps the file `.env` is until the database it opens is gone, compared that file by its name, and kept only the folder holding it, not one holding a link on the way; the single files it removes beside the database went past the rule; and the CLI clean-up, before the Docker step, removed `data/channel` as the channel pin whatever it was.
- **Fix:** after the fix, each file is compared by what it is (its device and inode), every link on the way from `.env` to the key, and each folder holding one, is kept with it ("kept <path> for now: it is or holds …"), the files beside the database go by the same rule, and the database the run identified is never removed as one of the hatchabot command's files ("kept this install's channel (…): it is this install's database …"; it goes with the data). Each folder the way goes into is kept too, one a `..` leaves among them, and no `rmdir` takes one; a link kept beside the database goes once the database has, only while it is still that link. A `.env` that is there but cannot be followed to a file (a link that leads nowhere or round in a loop, or a link on its way `readlink` cannot read) stops the purge before anything is stopped: "<install>/.env is there, but it cannot be followed to a file", or "Cannot follow <install>/.env to the file it is, every link on the way". Mount the disk it leads to, or, if that file is gone for good, remove the link and run the purge again. A file of the hatchabot command's that is the database by another name stops it too: "<file>, a file the hatchabot command keeps, is this install's database (…) by another name"; move the database to a file of its own, name it in `.env` (`HATCHABOT_DB=…`), and run it again. A database at one of the command's paths with none at the install's is kept: "kept the channel pin (…): it is an SQLite database, not the file the hatchabot command keeps there". After an older release removed the key: put it back from a backup set (each holds `secret-key.env`) or your own copy, where `.env` leads, then run the purge again.
- **Fixed in:** `v2.211.0` (HB-2010).
- **Code:** `scripts/uninstall.sh` — `env_way`, `holds_key`, `unlink_held`, `release_unlinks`, `cli_unlink`, `rm_db`, the check of the CLI's files against the database

### A purge refuses before anything is stopped: "There is no <install>/.env…", "<install>/.env is there, but it cannot be read", or "Both … are there, and <install>/.env names neither"

- **Symptom:** `uninstall.sh --purge` ends at once, exit 2, with one of: "There is no <install>/.env, so this run cannot tell which database and which backup folder are this install's … Going by the default paths, this run could take:", a list, then "Refusing: nothing was stopped or removed."; "✗ <install>/.env is there, but it cannot be read" (or "Could not read the service settings in <install>/.env"); "Both <install>/data/hatchabot.sqlite and <install>/data/agentclaw.sqlite are there, and <install>/.env names neither (HATCHABOT_DB)"; or, with `--backups`, "Both ~/hatchabot-backups and ~/agentclaw-backups are there, and <install>/.env names neither (HATCHABOT_BACKUP_DIR)". Before the fix, a purge run again after one that had removed `.env` went by the default paths: it removed the backup sets the first had kept inside the data folder (a set with no copy of the database in it), or took a database at `data/hatchabot.sqlite`, which the first, told of a database elsewhere, had kept as another's, with its agents' volumes; with `--backups`, it removed the sets in `~/hatchabot-backups` that say nothing of whose they are; or it removed what the first had kept in the data folder under the default database's name (another database's move copies, a recovery copy `hatchabot.sqlite.from-…`) or the backup folder `.env` had named there with a renamed set or a loose archive in it. A `.env` that could not be read was taken as one naming nothing, and the default database and its agents went while `.env` named another. With no database named and both default databases there (or, with `--backups`, both default backup folders), a purge cut off once it had removed the first would, run again, take the second.
- **Check:** `ls -la <install>` shows no `.env`, and the paths it lists are there; or `cat <install>/.env` fails; or `ls <install>/data` shows both `hatchabot.sqlite` and `agentclaw.sqlite` (`ls -d ~/hatchabot-backups ~/agentclaw-backups`, both).
- **Cause:** a purge works out which database and backup folder are this install's from `.env` (or their defaults, when it names none), and it removes `.env`. Run again with none, nothing said which they had been, and the data folder holds no mark of why a purge before kept what is in it. The shell's reader of `.env` went on as though it had read a file it could not. And the pre-rename names are the defaults only while the new ones are not there.
- **Fix:** with no `.env`: if what it lists is this install's, put back in `.env` the lines that named its database and backup folder (`HATCHABOT_DB=…`, `HATCHABOT_BACKUP_DIR=…`; an empty `.env` if it used the default paths), then run the purge again, or delete them by hand. If they are not (another install's database, backups you keep), move them out of the way first. A purge with no `.env`, an empty data folder (or none) and, with `--backups`, no unmarked set in the default backup folder goes on as before. A `.env` that cannot be read: make it readable to you (`ls -l` shows whose it is). Both defaults there: name this install's in `.env` (`HATCHABOT_DB=data/hatchabot.sqlite`, or `HATCHABOT_BACKUP_DIR=…`), or run without `--backups`, which keeps both backup folders.
- **Fixed in:** `v2.211.0` (HB-2011).
- **Code:** `scripts/uninstall.sh` — `no_env_finds`, the purge's check for a missing `.env`, the check that `.env` can be read, the check of both default databases and backup folders

### A purge ended 0 with a file left, called its own copies another's, or removed the images or the network after Docker stopped answering

- **Symptom:** one of: `uninstall.sh --purge` said "could NOT remove <database>.from-…" (or another file beside the database) and still ended with exit 0; it said "kept <data folder>/move-copies-…: its move copies cannot be attributed to this database" of this install's own move copies, which it could not remove, or "kept <backup folder>/restore-safety-<mark>: a restore's safety copies, which may be another install's" of this install's own, kept without `--backups`; after "Docker stopped answering part-way" (at the volume list, at a volume's removal, or while it said which containers are on it), the agents' network (`hatchabot-agents`) and the runtime images had been removed all the same; a unit file, a launcher or an entry of the data folder rm failed at went unsaid; or, run from a clone the service does not run, its refusal gave "To remove only this clone: rm -rf …" for a clone with a `.env` of its own, a `backups` folder, or something in its data folder.
- **Check:** the purge's output and exit status (`echo $?`); `docker network ls`; `ls -la <clone>/.env <clone>/data <clone>/backups`.
- **Cause:** a single file it failed to delete was said but not counted in the exit status, and an `rm` that ended 2 was read as one kept for the key; its own copies were named after a partial removal by the rule for another install's; a Docker gone at a volume's removal read as a refusal, an answer it did not give about which containers are on it read as none, and the images and networks were removed; the refusal did not look at what the clone keeps.
- **Fix:** after the fix, a delete that fails is said and the run ends 1 ("But some of its files could not be removed (…): delete them by hand"); this install's move copies it could not remove are "could NOT remove all of …, the copy a move of this install's that was cut off left", and its restore safety copies "this install's restore safety copies"; what is left of its move copies keeps the data folder; once Docker stops answering, it says "kept the runtime images and the networks: Docker stopped answering part-way (above)" and removes neither, and a list it did not finish removes no volume ("could NOT ask Docker for them all, so none was removed"); when it does not say which containers are on it, "kept the runtime images: Docker did not say which containers are on it, or what each uses" (and the same of the network), ending 1; the refusal names what a clone keeps ("This clone keeps <clone>/.env …", "<clone>/backups", "<clone>/data, which is not empty", or a folder that looks like a backup set) instead of offering its removal. Delete by hand what it could not, or start Docker and run the purge again.
- **Fixed in:** `v2.211.0` (HB-2009).
- **Code:** `scripts/uninstall.sh` — `rm_db`, `unlink_held`, `rm_tree`, `DELETE_FAILED`, `data_folder_plan`, `other_installs`, `images`, `DOCKER_KEPT`, the Docker step, `dir_state`, the refusal from another clone

### A purge removed the database it said it kept, the backups it said it kept, or the key, in a layout of links and moved files

- **Symptom:** after `uninstall.sh --purge`, one of: the database a link led to is gone though the purge said "kept <file>, the database <path> was a link to" (the link led to a file named like a copy a start saves, `<database>.from-…`, or into a folder the purge empties); the backup sets are gone though `--backups` was not given (the backup folder was inside this database's move copies, `data/move-copies-<id>/…`, or `HATCHABOT_BACKUP_DIR` is a link to a folder in the data folder whose name ends in a line break); `.env` leads nowhere after a purge that stopped part way, and the global `hatchabot` npm link, a unit file or a launcher it led through is gone; the key file is gone because it was moved (and `.env` repointed) while the purge stopped the service; or a folder put at the name of a file kept for the key (by a settings sync, or on a Mac `data/channel` and `data/Channel`, one entry) was removed with the release of that file.
- **Check:** `ls -l <data folder>` and `readlink` the database's path; `grep BACKUP_DIR <install>/.env`, then `ls -la` that folder and the folder it leads to (`ls -b` shows a line break as `\n`); `ls -l <install>/.env` and `readlink` each link on its way (`npm root -g` gives the npm folder).
- **Cause:** the purge decided by name, or by what it saw at the start, while later steps had changed the layout: the database's side files and the data folder's entries were matched by name, not against the file the link led to; the move copies went before the backup folder inside them was looked for; the backup folder was located by `pwd -P`'s text, which drops a trailing line break; the key's way was recorded at the start and not looked at again; the unit files, launchers and npm link went past the key rule; and a file kept for the key was released by `rm -rf` of its name.
- **Fix:** after the fix, the database a link led to (by its inode, the file the purge opened), what SQLite keeps beside it under its name, and a folder holding it are never removed: "kept <path>: it is <file>, the database <path> led to, which stays: only the link to it goes" (of a side file, "it is <file>-wal, what SQLite keeps beside <file>, …"). The move copies stay while the backup folder is in them, or where it is cannot be told: "could NOT remove <data folder>/move-copies-<id> …: the backup folder <folder> is in it", exit 1; move the backups you keep out, then delete the folder. The backup folder is found inside the data folder by what it is, a name ending in a line break included, and kept. Once the service is stopped, `.env`'s way to the key and the key file are checked again: if either changed since the start, "✗ <install>/.env, or the way it leads to the file with the database key, has changed since this run started", nothing more is removed, the command to start the service again is given, exit 1; run the purge again once the settings stay where they are. The key file is compared by what it is, which Node reads: when it cannot, the purge stops at the start ("✗ Cannot hold <key file> … and compare it later", exit 2, nothing stopped) or after the stop ("✗ This run could not tell whether <key file> … is still the file it was at the start"); make the file readable and check that Node works. A unit file, launcher or the global npm link on the way to the key is kept ("kept … for now") until the database is gone, then removed (a unit file disabled first, and systemd reloaded); an npm link that by then leads to another install is kept ("it no longer leads to this install, so it was not unlinked"), exit 1. A file kept for the key goes by unlink only, while it is still that file: a folder there by then is said, "a folder is there now, not the file that was kept, and it was not entered", and left, exit 1. After an older release removed a key: put it back from a backup set (each holds `secret-key.env`) or your own copy, where `.env` leads.
- **Fixed in:** `v2.211.0` (HB-2030).
- **Code:** `scripts/uninstall.sh` — `holds_db`, `db_kept`, `rm_tree`, `unlink_held`, `holds_backups`, `data_folder_plan`, the move-copy removal, `key_way`, `key_same`, `key_unmoved`, `key_moved`, the unit file and launcher removal, `release_unlinks`, `release_npm`

### A command uninstall.sh printed did something else when pasted

- **Symptom:** a command `uninstall.sh` printed with a path in it, such as the last line's `rm -rf "<clone>"`, the refusal's "To remove only this clone" and "To remove the install the service runs" lines, the Mac's `launchctl unload "<job>"; rm "<job>"`, or the `rm` of a data folder that is a link, named another path when pasted (or the `HATCHABOT_DB=` line a refusal gives for `.env`, about a database named only in the shell, broke the line when the service read it), or ran part of the path, because the path had a `$`, a backtick, a quote or a backslash in it. Or the last line offered `rm -rf <clone>` while the clone still held `.env`, the only key to a database the run kept, or the backup folder a purge without `--backups` kept inside it (`data/backups`, or a relative `HATCHABOT_BACKUP_DIR`).
- **Check:** the path in the printed line has a `$`, a backtick, a `"` or a `\` in it, and is shown in double quotes or none (a `\t` in it shown as a tab when the shell had `shopt -s xpg_echo`).
- **Cause:** those lines put the path in double quotes, where the shell still expands `$` and backticks, or in none, and printed it with `echo`. The last line gave the command whatever the run had kept.
- **Fix:** after the fix each such path is printed by `printf` as one single-quoted shell word (`'…'`, a `'` in it written `'\''`, a line break kept inside the quotes), which a shell reads as the path and nothing else; a `HATCHABOT_DB=` line for `.env` gives the path in double quotes with `\` `"` `$` and `` ` `` escaped (`env_value`), as `.env` holds it. The last line says what the clone still keeps: after a purge that removed the database and `.env` (and with none in the clone), it gives `rm -rf '<clone>'`; when the run kept `.env` (an uninstall without `--purge`, which keeps everything on purpose; a database kept through a link; no database found) or the database is in the clone, or the clone holds the backup folder (HB-2021), a set an outside backup folder links to, or anything else in its data folder (another database the run kept), it gives no command and names what the clone keeps: keep the clone while that may be needed; where it cannot tell where one of these is, it gives none either ("This run could not tell …: look before you remove it"). A checkout whose path has a line break is refused before anything is done. With an older release, type the path yourself in single quotes instead of pasting the line.
- **Fixed in:** `v2.211.0` (HB-1986; the backup folder in the clone, HB-2021; what else it may keep, HB-2009).
- **Code:** `scripts/uninstall.sh` — `shell_word`, `env_value`, `CLONE_KEEPS`, the closing message

### The upgrade says it could not fetch the runtime image, when its Docker was not running

- **Symptom:** an upgrade (or the channel timer's) printed "The runtime image here carries OpenClaw nothing; this release's default is … — fetching it", then "⚠ Could not fetch the … image now — run ./scripts/build-runtime-image.sh later …", while the real trouble was that the Docker Hatchabot runs its agents on (the `DOCKER_HOST` or `DOCKER_CONTEXT` in `.env`, such as a tenant's rootless daemon on a shared host, or the context its start wrote down) was not running. Since the fix it says "⚠ The Docker daemon the service runs its agents on (…) did not answer: <docker's own words>. The runtime image was neither checked nor fetched (this release's default is OpenClaw …)." The upgrade itself is not affected either way.
- **Check:** as Hatchabot's user, with the `DOCKER_HOST` or `DOCKER_CONTEXT` line from `.env` set, `docker info` fails ("Cannot connect to the Docker daemon at …").
- **Cause:** the image step took a look at the image that failed for "no image here" and went on to fetch, on a daemon that was not there to answer, so the only words were the fetch's.
- **Fix:** start that Docker, or correct `DOCKER_HOST` or `DOCKER_CONTEXT` in `.env`; then `./scripts/build-runtime-image.sh` in the install folder. Since the fix the image step asks the daemon (`docker info`) whenever its look at the image fails, and fetches only when it answers with its version; the look and that question each have 20 seconds, with `timeout` or `gtimeout` or, on a Mac with neither, without them ("no answer in 20 seconds"). They ask with the service's Docker settings from `.env`, `DOCKER_TLS` among them, never this shell's; when `.env` cannot be read as the service reads it, the image is neither checked nor fetched, and the upgrade says so.
- **Fixed in:** `v2.211.0` (HB-0472).
- **Code:** `scripts/upgrade.sh` — the runtime image step (`LOOK_RC`, `deadline`, `DAEMON_SETTINGS`)

### A hatchabot command says the install's certificate, or its settings, cannot be used

- **Symptom:** a `hatchabot` command on the machine itself fails with "error: the install's certificate, HATCHABOT_TLS_CERT=<file>, cannot be used: there is no such file" (or "this user may not read it", "it is a folder", "there is no PEM certificate in it"), or with "error: the install's settings, <install folder>/.env, cannot be read: this user may not read it" (or "it is a folder", or, on a Mac, "it holds what only a shell can read (Unresolved … on line N …)" when not even the scripts' own reader, `scripts/service-env.sh`, could read it), each ending "… so nothing was sent". `hatchabot login --email` says the same, where before it said the server used a shared password. An adoption whose hand-over got no answer and then hit this says the agent "was kept, and nothing was adopted" and that whether it has its bot is not known; it removes nothing. Before the fix such a command went out as a plain fetch: it failed with `fetch failed` for a self-signed or mkcert certificate, or, with `NODE_TLS_REJECT_UNAUTHORIZED=0` in the shell, was sent with no certificate check at all.
- **Check:** the CLI's URL (`HATCHABOT_URL`, or the one saved in `~/.config/hatchabot/env`) is https at `localhost` (`localhost.` or a name under `localhost` too), `127.x`, `::1` or the `HATCHABOT_BIND` address (in any spelling: a final dot, an IPv4-mapped address), at the install's `PORT` (8080 when unset); as the CLI's user, `cat <install folder>/.env > /dev/null` fails, or `openssl x509 -in <file> -noout -subject` fails on the file the message names.
- **Cause:** at its install's own https address the CLI pins the certificate the service serves. Before the fix a certificate file, or a settings file, it could not read was taken for none and the request sent as a plain fetch; the settings were read by systemd's rules on a Mac too, so `export HATCHABOT_TLS_CERT=…` set nothing and a `… # note` after the path was read as part of it; a relative `HATCHABOT_TLS_CERT` was read from the folder the command ran in, its `..` taken before the links on the way; an address the CLI wrote another way than fetch reads it (a space before it, `127.1`, a long IPv6 bind address) was no install address to it; and a redirect from a plain address to the install's own was followed with no pin. A pinned request also took Node's process-wide `NODE_TLS_REJECT_UNAUTHORIZED`, and let through another certificate an authority it trusts signed for the address.
- **Fix:** run the command as a user who can read the install's `.env` and the certificate (the install's own user), or let the CLI's user read them; point `HATCHABOT_TLS_CERT` at the certificate the service serves (a relative path is from the install's folder, where the service reads it), and restart the service if that changes the certificate it serves. On a Mac a line only a shell can read (`~/…`, `$HOME/…`, `$(…)`) is read as the launchd job reads it, by `scripts/service-env.sh`, which must be in the install's `scripts/` folder (it is, in a checkout); one literal assignment a line always works. Leave `NODE_TLS_REJECT_UNAUTHORIZED` unset: since the fix it does not change a request to the install's own address.
- **Fixed in:** `v2.211.0` (HB-1974).
- **Code:** `src/config/installTls.ts` — `installTlsSettings`, `ownTls`, `UnusablePinError`, `pinnedFetch`, `installFetch`; `src/config/envFile.ts` — `serviceManagerValues`; `src/config/serviceEnvNamed.ts` — `serviceEnvNamed`; `src/cli.ts` — `installRequest`, `serverConfig`

### A hatchabot command at `localhost.`, a name under `localhost`, or its bind address spelled another way fails with fetch failed, or goes unchecked

- **Symptom:** the CLI's URL (`HATCHABOT_URL`, or the one saved in `~/.config/hatchabot/env`) is https at `localhost.` (with its final dot), a name under `localhost` (`app.localhost`), or the install's `HATCHABOT_BIND` address written another way than `.env` writes it: a name with or without its final dot (`box.example.org.`), an IPv4 address as an IPv4-mapped IPv6 one (`[::ffff:192.0.2.7]`) or the other way round. On an install that serves HTTPS itself, every command failed with `fetch failed` for a self-signed or mkcert certificate, or, with `NODE_TLS_REJECT_UNAUTHORIZED=0` in the shell, was sent with no certificate check; and with the install's `.env` unreadable to the CLI's user, a URL at `localhost.` or a name under `localhost` went out as a plain fetch. Since the fix such a request is pinned to the install's certificate, or refused as at `localhost` (see the entry above).
- **Check:** `HATCHABOT_TLS_CERT` is set in the install's `.env`; the URL's port is the install's `PORT` (8080 when unset), and its host is one of those spellings.
- **Cause:** the CLI compared the URL's host with `localhost` and the bind address as written, so the same address in another spelling was no install address to it.
- **Fix:** upgrade. Before it, point the CLI at `https://localhost:<PORT>` (`HATCHABOT_URL` in `~/.config/hatchabot/env`), or write the bind address as `.env` writes it. Still not the install's own after the fix: the machine's LAN or tailnet address or its host name when the install binds every address, and a name that only resolves to the bind address (HB-1992 stays open for those); a request there is a plain fetch.
- **Fixed in:** `v2.211.0` (HB-1992, in part).
- **Code:** `src/config/installTls.ts` — `ownSpelling`, `loopback`, `ownAddress`, `ownTls`, `installFetch`

### Setup, the candidate gate or another script cannot reach a Docker that `.env` turns TLS on for with `DOCKER_TLS`

- **Symptom:** `.env` names a Docker daemon over TCP with `DOCKER_HOST=tcp://…:2376` and turns TLS on for it with `DOCKER_TLS=1` (not `DOCKER_TLS_VERIFY`). The service and upgrades reach it, but `scripts/setup-host.sh` run again says "The Docker daemon .env names (DOCKER_HOST=…) is not reachable", and `scripts/candidate-gate.sh`, `scripts/migrate-rename-host.sh`'s image retag, the start wrapper's probe run by hand (`scripts/with-docker.sh`) or `hatchabot upgrade-image` fail on that daemon in docker's words, such as "Client sent an HTTP request to an HTTPS server". Or the other way round: `DOCKER_TLS=1` set only in the shell made `scripts/uninstall.sh`, setup, the rename migration or `hatchabot upgrade-image` ask the service's daemon with TLS that the service does not use. Also: a first install whose `HATCHABOT_SETUP_ENV` names a TLS daemon is checked without its `DOCKER_TLS`, or with the shell's `DOCKER_CONTEXT` or certificates; the migration, when the old `.env` sets `DOCKER_TLS` twice, takes the first, or goes on with no images tagged when that Docker cannot list them; `hatchabot upgrade-image` turns TLS on for a `DOCKER_TLS=1` line inside another setting's quoted value; the candidate gate and the probe run by hand turn it on when the shell has `DOCKER_TLS` exported empty; and the probe, on a Mac with neither `timeout` nor `gtimeout`, asks the shell's Docker and not `.env`'s.
- **Check:** `grep -n '^DOCKER_TLS=' .env` in the install folder, and `echo "${DOCKER_TLS-unset}"` in the shell that ran the command.
- **Cause:** each of those carries the service's daemon settings from `.env` (and drops the shell's) by a list of their names, and only `scripts/upgrade.sh`'s list had `DOCKER_TLS`. Setup's first install read only `DOCKER_HOST` from `HATCHABOT_SETUP_ENV`; the migration read the old `.env` with `sed` (the first assignment, where systemd takes the last) and read a failed image list as an empty one; `hatchabot upgrade-image` read `.env` a line at a time; the gate and the probe took an empty setting in the shell as none; and the probe read `.env` only when a timeout tool was there.
- **Fix:** after the fix every such list has it, as `scripts/upgrade.sh`'s does (`test/driftGuards.test.ts` holds every list of them, and every `env_named` call that names one, to that one): `.env`'s `DOCKER_TLS` goes with `DOCKER_HOST`, and the shell's is dropped where the shell's other daemon settings are (the candidate gate and the wrapper's probe keep a setting the shell gives, even one exported empty, as they do for the others). A first install takes all of them from `HATCHABOT_SETUP_ENV` and none from the shell; the migration and `hatchabot upgrade-image` read `.env` as the service does (`env_named`, `scripts/service-env.sh`), and the migration stops at step 1, nothing changed, when it cannot, or when the Docker cannot list its images (start it, or correct the `DOCKER_*` lines in the old `.env`, and run it again); the probe reads `.env` with or without a timeout tool. Before the fix: export `DOCKER_TLS=1` in the shell that runs setup, the gate, the migration or `hatchabot upgrade-image`, or use `DOCKER_TLS_VERIFY=1` (with `DOCKER_CERT_PATH`) in `.env`, which they all carried; and unset `DOCKER_TLS` before `scripts/uninstall.sh` when `.env` does not set it.
- **Fixed in:** `v2.211.0` (HB-1973).
- **Code:** `scripts/setup-host.sh`, `scripts/candidate-gate.sh`, `scripts/migrate-rename-host.sh`, `scripts/with-docker.sh` (`DAEMON_SETTINGS`); `scripts/uninstall.sh` (the shell's daemon settings dropped); `src/cli.ts` (`upgrade-image`, its `daemon` list), `src/config/serviceEnvNamed.ts` (`serviceEnvNamed`)

### `hatchabot upgrade latest` says it could not learn which release is published latest, or refuses latest

- **Symptom:** `hatchabot upgrade latest` (or `beta`, when `channels.json` names no beta), or the channel timer's log (`journalctl --user -u hatchabot-follow-channel`), says "Could not learn which release of OWNER/REPO is published latest: …" (the upgrade ends 3, and tries again later), or refuses (the upgrade ends 2, the timer's unit fails with "Could not follow latest: …") with "latest asks GitHub which release is published, and origin's URL … is not one of the GitHub forms", "origin has 2 URLs", "HATCHABOT_SLUG names …, but origin is …", or "GitHub shows no published release of OWNER/REPO to a request without a token". A refused `hatchabot upgrade latest` leaves the channel the install follows as it was, and says so ("This install still follows stable, as before"); one that could not learn keeps latest as named, says so, and is tried again (by the timer, or the next upgrade) once the release can be looked up. Before the fix, a checkout install's latest was its highest tag, also one whose public CI failed and that was never published (no release, or a draft), and the upgrade installed it.
- **Check:** `git -C <install> config --get-all remote.origin.url` prints one URL, in one of the forms the message lists; `curl -q -sS https://api.github.com/repos/OWNER/REPO/releases/latest` answers with a `tag_name` and `"draft": false`, `"prerelease": false`; `cat ~/.local/state/hatchabot/github-api-wait` (an epoch, while GitHub's limit for asking without a token lasts); `git -C <install> ls-remote origin refs/tags/<tag>` (origin has the tag GitHub names).
- **Cause:** latest is the release GitHub says is published latest, for the repository origin's URL names (a bundle install: `HATCHABOT_SLUG`, else hatchabot/hatchabot), asked without a token and as nothing else (`curl -q`, which reads no `~/.curlrc`). It could not learn it: no network, or a proxy set only in `~/.curlrc`; GitHub's limit for asking without a token (60 an hour from one address), whose wait is kept and no request made until it ends (an hour at most); an answer that is not a published plain vX.Y.Z (a captive portal's page, a draft); or origin has not got that tag yet. It refuses when it cannot know which repository is meant (origin's URL is not GitHub's, or there are several; `HATCHABOT_SLUG` in the environment names another repository), or when GitHub shows no published release of that repository without a token: a fork with no releases of its own, or a private repository (asked without a token, GitHub answers 404 for one). The channel timer on a checkout asks GitHub only when `git fetch` brought a tag above the release it runs, once on that tick; an up-to-date tick asks nothing. A bundle install's timer asks on every tick, as before.
- **Fix:** for no network behind a proxy, set `https_proxy` (and `HTTPS_PROXY`) in the environment the upgrade or the timer runs in; for GitHub's limit, wait until the time it says, or name the release (`hatchabot upgrade vX.Y.Z`); for an answer not taken or a tag origin has not got, try again later. For a refusal: `git -C <install> remote set-url origin https://github.com/OWNER/REPO.git` (one URL, a GitHub form), or unset `HATCHABOT_SLUG`, or follow stable (`hatchabot upgrade stable`), or name a version; a private repository's checkout cannot follow latest (it is asked without a token), so follow stable or name a version there. A timer left on latest by an older release's refused upgrade: `hatchabot upgrade stable`. The release named is checked out by its tag, never by a branch of the same name.
- **Fixed in:** `v2.211.0` (HB-1958).
- **Code:** `scripts/release-latest.sh` — `origin_slug`, `github_get`, `published_latest`, `fetch_release`, `none_above`, `rl_waiting`, `rl_keep_wait`, `rl_check`; `scripts/release-target.sh` — `newest`, `latest_of`, `reader`, `HATCHABOT_RELEASE_CHECKOUT`, `ABOVE`; `scripts/follow-channel.sh` — `RT_WORDS`, `RUNNING`; `scripts/upgrade.sh` — `unname`; `scripts/upgrade-helpers.sh` — `checkout_recorded`, `release_ref`

### `hatchabot upgrade --dry-run` upgraded, or `hatchabot upgrade --version vX.Y.Z` went to another release

- **Symptom:** `hatchabot upgrade` with an option, such as `--dry-run`, `--check` or `--version vX.Y.Z`, upgraded to the newest release on the machine's channel, with no word about the option. Since the fix `--dry-run` says what the upgrade would do and changes nothing, and any other is refused: "hatchabot upgrade has no option --version: nothing was done".
- **Check:** `hatchabot --help` lists what `upgrade` takes: a channel or a version, and, once the fix is there, `--dry-run`.
- **Cause:** the command line knew these options from other commands, and passed only the channel or version on to `scripts/upgrade.sh`.
- **Fix:** name the release with no option: `hatchabot upgrade vX.Y.Z`, which is also how to go back to the one you had. Before the fix, do not use `--dry-run` with it.
- **Fixed in:** `v2.214.0` (HB-2258)
- **Code:** `src/cli.ts` — `SCRIPT_COMMANDS`, `parseArgs`; `scripts/upgrade.sh` — `DRY`
