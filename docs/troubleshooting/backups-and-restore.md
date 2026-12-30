# Troubleshooting: Backups and restore

Covers: nightly and on-demand backups, restoring an agent or the install, pruning, the restore drill, and recovery readiness.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Backups and restore

### “Delete set” wraps onto two lines on a phone
- **Check:** open Settings → Backups as the machine owner on a 360 px wide phone. Under Sets, the Delete set button shows one word per line beside a dated backup.
- **Cause:** the backup summary and button share a single flex row, which squeezes the button on a narrow screen.
- **Fix:** turn the phone sideways on an affected release. With the fix, the summary takes the first line and the button sits below it.
- **Fixed in:** `v2.205.0`.
- **Code:** `web/app/backups.js` — `loadBackups`; `scripts/ui/phone.js` — `phoneEveryScreenFits`

### `hatchabot backup --out <folder>` stopped the agent and saved nothing ("EISDIR")
- **Check:** the `--out` given was an existing folder (or a path this account cannot write); the agent is STOPPED and no `.hatchabot` file was made.
- **Cause:** only the folder around the destination was checked before the backup; the backup stops the agent to export it, and the destination itself failed only afterwards.
- **Fix:** upgrade; the destination is made ready before the server is asked, so a folder, a missing folder, one you cannot write into, or another account's file in a shared folder such as `/tmp` (one you could not replace) is refused while nothing has been stopped. Give a file name (`--out ~/backups/<agent>.hatchabot`). On an older version, start the agent again (`hatchabot start <agent>`) and rerun with a file name.
- **Fixed in:** `v2.171.0`
- **Code:** `src/cli.ts` — `saveTarget`, `renameRefused`, `'backup'`

### `hatchabot doctor`: "No backup set in … yet", "Last backup set is N days old", or "… is incomplete"
- **Check:** `journalctl --user -u hatchabot-backup -n 30` (macOS: the backup job's log); the set's own record names failed volumes.
- **Cause:** the nightly job did not run or failed. A known case: a backup unit without `EnvironmentFile=` looks for the database in the wrong place after the data directory moved.
- **Fix:** re-render the units with `./scripts/install-service.sh`, run `systemctl --user start hatchabot-backup` once, and check a new set appears. `scripts/restore-drill.sh` proves a set restores.
- **Fixed in:** —
- **Code:** `src/doctor.ts` — `readSetStatus`; `deploy/hatchabot-backup.service` — `EnvironmentFile`

### `hatchabot doctor` says "Last backup set is 3 days old" in the evening, while the app calls the same set 2 days old
- **Check:** the machine's time zone is west of UTC (the Americas), it is evening, and the set doctor names is the one the app shows as the newest; the next morning doctor and the app agree.
- **Cause:** doctor counted the set's date as midnight UTC and rounded down, so from late afternoon or evening local time it read a day older than the app, which counts by the calendar. It warns past 2 days, so it warned a day early.
- **Fix:** upgrade: doctor now counts the days the way the app does. Before that, the app's figure is the right one.
- **Fixed in:** `v2.174.0`
- **Code:** `src/doctor.ts` — `backupFacts`; `src/orchestrator/backups/recoveryReadiness.ts` — `setAgeDays`

### A backup run by hand says complete, but the set holds an old registry and says the agents' volumes are used by no agent
- **Check:** `.env` sets `HATCHABOT_DB` (or `HATCHABOT_BACKUP_DIR`, `HATCHABOT_PREFIX`); the set `./scripts/backup-volumes.sh` made lists your agents' volumes under `orphans` in its `backup-status.json`, or the run stops with "No database at data/hatchabot.sqlite".
- **Cause:** before v2.168.0 a run started from a shell did not read `.env` (only the nightly timer had it, through its unit's `EnvironmentFile`), so it backed up the default database and namespace, not the ones the service uses.
- **Fix:** upgrade. Before that, start the timer's job instead: `systemctl --user start hatchabot-backup`. A value set on the command line (`HATCHABOT_BACKUP_DIR=… ./scripts/backup-volumes.sh`) still wins over `.env`.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/backup-volumes.sh` — `parseEnv`

### The backup alert says an agent is "not in it", naming a runner
- **Check:** the backup set's record lists it under `skipped`.
- **Cause:** before v2.133.0 only this machine's volumes were backed up. Now a runner that does not answer is skipped and named.
- **Fix:** upgrade; keep the runner awake at backup time (04:05; 03:30 with a timer from before HB-2197) or accept the skip.
- **Fixed in:** `v2.133.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `agentsMissingFromSet`; `scripts/backup-volumes.sh` — `skipped_list`

### Every nightly backup is incomplete: an agent's volume is "missing" and an `agentclaw-vol-…` volume is an "orphan"
- **Check:** the set's `backup-status.json` lists `<12 hex characters>-vol` under `missing` and `agentclaw-vol-<the same characters>` under `orphans`, and `docker ps -a` shows that agent's container as `agentclaw-<the same characters>` (an agent made before runtime names had slugs).
- **Cause:** an agent made before runtime names had slugs keeps its old volume name, which the agent's runtime uses. Before `v2.168.0` the backup and the per-agent restore worked the name out by a rule of their own, so the real volume was taken for an orphan and skipped, and the set was never complete.
- **Fix:** upgrade, then run `systemctl --user start hatchabot-backup` (macOS: the backup job) and check the new set is complete.
- **Fixed in:** `v2.168.0`
- **Code:** `src/domain/dockerNames.ts` — `dockerNames`; `src/orchestrator/backups/backupFiles.ts` — `agentArchiveName`; `scripts/backup-volumes.sh` — `vol`

### The `secret-key.env` of a backup set does not decrypt the restored credentials, or the backup says "no .env line reads back as that key everywhere"
- **Check:** `HATCHABOT_SECRET_KEY` in `.env` has a `"` (or `\`, `$`, a backtick) in it; the set's `secret-key.env` wraps it in double quotes.
- **Cause:** before `v2.168.0` the key was written bare in double quotes, and a `"` inside cut it short when the line was read back; the restore drill took the quotes off by hand, so it passed. Now the line is quoted so it reads back whole, and a key holding both a `'` and one of `"` `\` `$` or a backtick is not saved at all and the set is incomplete.
- **Fix:** upgrade and run the backup again. For a key no quoting carries, choose a new passphrase only together with re-entering every stored credential, or keep your own copy of `.env`.
- **Fixed in:** `v2.168.0`
- **Code:** `scripts/backup-volumes.sh` — `parseEnv`; `scripts/restore-drill.sh` — `HATCHABOT_DRILL_KEYFILE`

### After restoring an agent from a nightly backup, removed people are back in, or its old bot runs on two agents
- **Check:** the restore restored the whole volume (a release before v2.105.0).
- **Cause:** the backup carries the agent's settings of that night.
- **Fix:** upgrade: a restore now takes memory and files from the backup and puts back the current bot, members and model. To bring someone back, add them again.
- **Fixed in:** `v2.105.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `restoreAgentFromBackup`, `revokedScrubTargets`

### After restoring an agent from an older backup, a removed-then-readmitted person loses access to it
- **Check:** someone who was taken off an agent and later added back can no longer reach it after a restore from a backup older than the removal; it affects only people who left and returned, not those still removed.
- **Cause:** a restore brings back the backup night's approvals, so Hatchabot removes again everyone taken off the agent since. Older versions worked from the person's old removed seat alone, and someone who came back on a fresh seat still had that old seat too, so the restore took their chat-app id off the agent even though an active seat now held it.
- **Fix:** upgrade Hatchabot. The restore now leaves alone any id an active seat holds — that person is back — and removes again only the ids that were taken off and not returned. Existing agents need no rebuild.
- **Fixed in:** `v2.212.0` (HB-2100).
- **Code:** `src/orchestrator/members/members.ts` — `revokedScrubTargets`. `src/orchestrator/backups/backupFiles.ts` — `applyCurrentSettingsOver`.
### After a backup is restored, the agent can use a repo you had removed from it; or a repo you added since is missing
- **Symptom:** the Data tab lists no such repo, but its folder is in the agent and it can fetch, or push, again. Or the other way round: the repo is on the Data tab with no warning, and the agent says its folder is not there.
- **Check:** in the agent, `ls ~/.openclaw/.ssh` shows a `<repo>_deploy` for a repo that is not on the Data tab. For a repo that is missing: it was added after the backup you restored was made.
- **Cause:** a backup holds the deploy keys and the repo folders of that night. A restore brought them back, and did not look at which repos were removed or added since.
- **Fix:** upgrade: a restore takes the key and the folder of a repo removed since off again before the agent starts, and says which repos were added since; their cards say so too, until a **Rebuild** puts them on. A repo removed before that upgrade is not known: after restoring a backup from before its removal, add the repo to the agent again and remove it. Either way, delete a removed repo's deploy key at the git host: a key that is gone there opens nothing, whatever a backup holds.
- **Fixed in:** `v2.213.0` (HB-2104).
- **Code:** `src/orchestrator/apps/gitDataSources.ts` — `removeReposAgain`, `markReposSharedSince`; `src/orchestrator/backups/backupFiles.ts` — `applyCurrentSettingsOver`

### A backup set says incomplete: an agent's volume is missing
- **Check:** the newest set's `backup-status.json` lists the volume under `missing` (and in `failedVolumes`), and the run's log says an agent on this machine uses it but Docker has no volume by that name; `docker volume ls` does not show it.
- **Cause:** an agent on this machine has no Docker volume under its expected name: removed by hand, or `HATCHABOT_PREFIX` differs from the one the volumes were made with. Before v2.152.0 such a run reported complete and pruned that agent's older backup sets.
- **Fix:** find the volume (`docker volume ls`) and correct `HATCHABOT_PREFIX` in `.env`; if it is gone, restore the agent from its newest backup set (the newest copy is kept) or delete the agent; then run `scripts/backup-volumes.sh` again. An agent whose first start failed (no volume) is noted, not counted.
- **Fixed in:** `v2.152.0`
- **Code:** `scripts/backup-volumes.sh` — `missing_list`

### The backup and doctor disagree about a failed agent’s missing volume

- **Check:** The agent is FAILED with “The agent runtime is missing — tap Retry to rebuild it.” For a local Docker endpoint, doctor counts its volume as missing. For a runner, check the backup report while that runner is reachable. On older releases the nightly backup could still report a complete set.
- **Cause:** The backup treated every failed agent without a volume as a failed first setup.
- **Fix:** Upgrade and run the backup again. Its report now names the missing volume and marks the set incomplete. Normal retention keeps the newest available archive for that volume. Locate the volume on its Docker or restore that archive. A first setup that purged its own volume still has nothing to back up. While the volume is missing, scheduled restore drills skip each new incomplete set and keep drilling the newest older complete set. If none remains, the drill reports `no-complete-set`. To check the archives a particular night captured, run `./scripts/restore-drill.sh /path/to/backups/YYYY-MM-DD` with that set’s directory.
- **Fixed in:** `v2.206.0` (HB-1740).
- **Code:** `scripts/backup-volumes.sh`, `src/doctor.ts` — `localAgentVolumes`.

### Backups stop with "no hatchabot-* volumes found" when every agent is on a runner
- **Check:** all agents live on runners, this machine has no `hatchabot-*` volumes, and the nightly run stops with "HATCHABOT_PREFIX mismatch? — refusing to prune"; no runner archives are in the set.
- **Cause:** before v2.152.0 the script counted every agent, runner agents included, when this machine had none of their volumes, and stopped before backing up the runners.
- **Fix:** upgrade: runner agents are archived over their connections; a runner that is asleep is skipped and named in `skipped`.
- **Fixed in:** `v2.152.0`
- **Code:** `scripts/backup-volumes.sh` — `registry`

### "Restore failed … and putting it back as it was failed too": agent marked failed after a backup restore
- **Check:** the agent shows failed with "A restore from the YYYY-MM-DD backup failed and could not be undone…"; the log shows `restore.left_failed`; a file `restore-safety-<mark>/<container>-vol-before-restore-<time>.tgz` (`restore-safety/` before this) exists in the backups folder.
- **Cause:** a restore overwrote the agent's volume, then failed, and putting back the copy taken just before also failed (usually a full disk). Before v2.153.0 the agent was restarted on the half-written volume and the message said "left as it was".
- **Fix:** free disk space (`df -h`, `docker system df`). Then restore a backup again from Settings → Backups (allowed on a failed agent), or put the kept copy back by hand while the agent is stopped: `docker run --rm -i -v <container>-vol:/vol alpine sh -c 'find /vol -mindepth 1 -delete && tar xz -C /vol && chown -R 1000:1000 /vol' < <kept file>`. Then tap Retry. Keep the `restore-safety` file until the agent works; Hatchabot does not delete it unless you run `uninstall.sh --purge --backups`.
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `restoreAgentFromBackup`, `restoreSafetyDir`

### A backup set says incomplete: a runner agent's volume failed or is missing
- **Check:** the set's `backup-status.json` lists the volume in `failedVolumes` (and in `missing` if the runner has no volume by that name); the run's log says "on <runner> failed (exit N)" or "that runner has no volume by that name".
- **Cause:** the runner answered but its archive failed (tar error, torn gzip, no `alpine` image), or the agent's volume is not on that runner. Before v2.153.0 the first was recorded as skipped and the set said complete; the second made an empty archive and an empty volume on the runner.
- **Fix:** check the runner (`docker -H <host> volume ls`, `docker -H <host> pull alpine`), then run `scripts/backup-volumes.sh` again. If the volume is gone, rebuild the agent, which makes a new, empty volume, then restore it from the newest set that holds its volume. An ordinary missing volume suspends pruning for the run. If runtime reconcile already marked the agent FAILED because its runtime disappeared and the runner confirms the volume is gone, the set still names it as missing. Normal retention continues when the rest of the run permits it and keeps the newest copy of that volume, even past its expiry.
- **Fixed in:** `v2.153.0` for runner archive failures; retention for a reconciled loss is in `v2.206.0` (HB-1740).
- **Code:** `scripts/backup-volumes.sh` — `failed_list`, `missing_list`

### An agent restored from a nightly backup says "database disk image is malformed", or its conversations stop part way

- **Symptom:** a restore from a set that said complete, and passed its drill, gives back an agent that errors in its conversations or has lost some; its log has "database disk image is malformed".
- **Check:** in the agent's volume, `PRAGMA quick_check` on `.openclaw/agents/<agent>/agent/openclaw-agent.sqlite` says more than "ok". `scripts/restore-drill.sh <set>` of a fixed release names a damaged database in a set, an older one too.
- **Cause:** the backup copied the volume with tar while the agent was running. When the agent wrote a few MB (photos, a long answer) during the seconds tar read its database, SQLite rewrote parts of the file, and the copy was part old and part new. Nothing looked at it: the set said complete and the drill counted files.
- **Fix:** upgrade, and **Back up now**. Each database now goes into the set as SQLite's own snapshot. For an agent restored damaged, restore an older set; or, with the agent stopped, `sqlite3 <file> .recover` gets back most of a damaged one.
- **Fixed in:** `v2.212.0` (HB-2134).
- **Code:** `scripts/volume-databases.cjs` — `snapshot`, `damage`; `scripts/backup-volumes.sh` — `another_way`, `not_whole`

### A backup set says incomplete: an agent "with a damaged database"

- **Check:** the run's output (`journalctl --user -u hatchabot-backup -n 40`) says "a database in it came out damaged twice, so this copy is not whole" and names the file; `damaged` in the set's `backup-status.json` names the volume. "copied as the agent had it open, not as a snapshot", with a reason, is only a note: that copy was checked (`liveDatabases` in the record).
- **Cause:** a program in the agent keeps that database locked, or its disk has too little room for a copy, so it was copied as it stood, half-way through a write, two times. The archive is in the set for all else it holds, and can still be restored from the set's list; the agent's newest whole copy is kept however old.
- **Fix:** **Back up now** again when the agent is not at work, or stop the agent first. For "too little room", free disk space: a snapshot needs the size of the database beside the archive. "this database is damaged in the agent itself" is about the agent's own file, not the copy: restore it from an older set, or let the agent recreate it.
- **Fixed in:** `v2.212.0` (HB-2134).
- **Code:** `scripts/backup-volumes.sh` — `not_whole`, `databases_said`; `web/app/backups.js` — `loadBackups`

### An old backup set is still there past the retention ("kept <date> past N days")
- **Check:** the run's log says "kept <date> past N days: the newest copy of <volume>"; that agent's runner was skipped (asleep) in the newer sets.
- **Cause:** since v2.153.0 a set is kept while it holds the newest copy of an active agent's volume. Before that, an agent on a runner that was always asleep at backup time lost every backup once the sets aged out.
- **Fix:** keep the runner awake at backup time (04:05) (or run a backup while it is up). The old set goes once a newer set holds that agent.
- **Fixed in:** `v2.153.0`
- **Code:** `scripts/backup-volumes.sh` — `newer_vols`

### Old backup sets are never removed, or every restore drill says "No complete backup set under …", with a backups folder that is a link
- **Symptom:** the disk that holds the backups fills up: sets far older than the keep days are all still there, though every night's run says it is complete. Every restore drill fails with "✗ No complete backup set under …", and Alerts says so. Settings → Backups lists the sets as usual.
- **Check:** `ls -ld ~/hatchabot-backups` (or the folder `HATCHABOT_BACKUP_DIR` names) starts with `l`: it is a link to a folder elsewhere, as after moving the backups to a bigger disk and leaving a link in their place.
- **Cause:** the nightly clean-up and the drill looked for the sets with a `find` that stops at a link it is given. The backup itself, and the app, go through it.
- **Fix:** on a disk that is full already, first delete the oldest sets by hand (Settings → Backups, **Delete set**) until a night's set fits: old sets are removed only after a complete backup, and with no room there is none. Delete set takes the whole folder of that day, so if you keep files of your own in it, move them out first. Then upgrade. The first complete backup after that removes at once every set that piled up past the keep days (`HATCHABOT_BACKUP_KEEP_DAYS`, 14 unless set), and says how many and from when; a set that holds the newest copy of an agent stays. Only what a backup wrote goes. A folder named like a day that holds no backup (photos filed by day in the same place, or what a run cut off at its very start left) is left alone, and the run names it; so are your own files in the folder of a set, and that folder. To keep more of them, set a higher number, or move those sets to another folder, before that night. Before upgrading, naming the folder itself in `.env` (`HATCHABOT_BACKUP_DIR=<where the link leads>`) and restarting Hatchabot does the same.
- **Fixed in:** `v2.212.0` (HB-2175).
- **Code:** `scripts/backup-volumes.sh` — `old_sets`, `newer_vols`, `remove_set`; `scripts/backup-owner.sh` — `holds_set`; `scripts/restore-drill.sh`

### A backup run stops with "Another backup run (pid N) is writing …"
- **Check:** `ps -p N`; `<backup dir>/<today>/.backup-lock/pid`.
- **Cause:** the nightly run and "Back up now" (or two installs sharing one backups folder) ran at once. Before v2.153.0 both wrote the same files.
- **Fix:** wait for the other run to finish; its record says how it went. A lock left by a killed run is taken over by the next run. Give each install its own `HATCHABOT_BACKUP_DIR`.
- **Fixed in:** `v2.153.0`
- **Code:** `scripts/backup-volumes.sh` — `release_lock`

### Deleting a backup says "The … backup is still being written"
- **Check:** Settings → Backups shows that day's set as running, or `<backup dir>/<date>/.backup-lock/pid` names a process that `ps -p` finds.
- **Cause:** a backup run is writing that set. Before v2.160.0 Delete removed it anyway, lock and all: the run went on writing into nothing, and another run could start on the same day.
- **Fix:** wait for the run to finish, then delete. A lock left by a killed run does not block the delete.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `pruneBackup`, `lockHeld`

### Others lost access to a shared backups folder (NAS) after a backup run
- **Check:** `ls -ld "$HATCHABOT_BACKUP_DIR"` shows `drwx------` on a folder others use.
- **Cause:** before v2.153.0 every run chmod'ed the base folder to 700.
- **Fix:** upgrade, then put the folder's mode back (e.g. `chmod 755`). Each dated set stays 700.
- **Fixed in:** `v2.153.0`
- **Code:** `scripts/backup-volumes.sh` — `BASE`

### A restore rolled an agent that lives on a runner back to the day it moved
- **Check:** this machine still has a `hatchabot-<agent>-vol` volume although the agent lives on a runner; backup sets from before v2.153.0 hold that copy under the agent's name.
- **Cause:** a move whose clean-up failed left the old volume here, and the nightly run archived it under the agent's name.
- **Fix:** upgrade; the run now names it as a leftover ("its agent lives on another machine now"). Remove it after a look (`docker volume rm <name>`); restore from a set taken on v2.153.0 or later.
- **Fixed in:** `v2.153.0`
- **Code:** `scripts/backup-volumes.sh` — `orphans`

### Settings → Backups lists a set from today as complete, but its folder is empty
- **Check:** `ls -la <backups>/<today's date>`: no `hatchabot.sqlite`, no archives, no `backup-status.json`; `journalctl -u hatchabot-backup` (or `--user`): the run ended with "scripts/backup-owner.sh: No such file or directory" or "key_owner: command not found"; `ls -l scripts/backup-owner.sh` in the install.
- **Cause:** the nightly run reads whose a set is through `scripts/backup-owner.sh`. Before v2.178.0 it read that file only after it had made the day's folder, and a missing or unreadable one (a checkout cut off part-way, a permission changed by hand) ended the run there under `set -e`: the empty dated folder, with no record, was listed as a complete set from today. Now the file is read before anything is written, and a run that cannot read it stops there: "✗ Could not read …/scripts/backup-owner.sh: without it this run cannot tell whose the sets in … are, so it stops before writing anything." It does not go on without it, as the restore drill does: the run writes into a set that may be another install's, and could not tell (fifteenth review).
- **Fix:** put it back: on a git install `git checkout -- scripts/backup-owner.sh`, on a bundle install `hatchabot upgrade`, or fix its permissions; remove the empty folder; then "Back up now".
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/backup-volumes.sh` — `key_owner`, `owner`, `OWNER_FILE`

### A restore drill stops at once with "scripts/backup-owner.sh: No such file or directory", and leaves no record
- **Check:** `ls -l scripts/backup-owner.sh` in the install: missing, or not readable by the user the service runs as; Activity shows the drill failed with that line, and no new record is in `<backups>/drills/`.
- **Cause:** the drill reads whose a backup set is through that file. Missing or unreadable (a checkout cut off part-way, a permission changed by hand), it ended the drill before its record could be written. Since v2.178.0 the drill says "Could not read …/scripts/backup-owner.sh: this drill cannot tell whose sets are whose, so it takes the newest complete set and its record names no install." and goes on as an install with no key does, with a record as always.
- **Fix:** put it back: on a git install `git checkout -- scripts/backup-owner.sh`, on a bundle install `hatchabot upgrade`, or fix its permissions; then drill again.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/restore-drill.sh` — `DRILL_BY`, `key_owner`, `set_owner`

### `restore-drill.sh` fails with only "find: … No such file or directory", or passes on a partial set
- **Check:** `ls "$HATCHABOT_BACKUP_DIR"`; the newest set's `backup-status.json` state.
- **Cause:** before v2.153.0 the drill ran find on a missing folder under pipefail, and drilled the newest set even when its run was incomplete.
- **Fix:** upgrade; it now says there is no backups folder, and drills the newest complete set, naming those it passes over.
- **Fixed in:** `v2.153.0`
- **Code:** `scripts/restore-drill.sh` — `set_state`

### Agent stopped after a restart: "The restore from the … backup was interrupted by a restart"
- **Check:** the agent's page or Alerts shows a held "Restore from a backup"; `GET /v1/operations?agentId=…` returns status `held`, kind `restore-backup`.
- **Cause:** Hatchabot restarted (an upgrade, a crash, a reboot) after the copy of how the agent was had been saved but before the restore finished, so its memory may be half-restored.
- **Fix:** choose **Finish the restore** (that night's copy, with today's members and bot) or **Put back the copy from before**. The copy stays in `restore-safety-<mark>/` beside the backups until you choose.
- **Fixed in:** `v2.155.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `resumeBackupRestore`, `recoverBackupRestore`

### An agent's Recovery row says "left out of the last N backups: its machine was asleep or offline"
- **Check:** Settings → Backups, the "Left out of" column; the machine line shows the runner "not answering"; `<set>/backup-status.json` lists the volume under `skipped`.
- **Cause:** the agent lives on a runner that did not answer at the nightly backup, so its volume was skipped (not failed); retention keeps its last copy.
- **Fix:** keep the runner awake at backup time, or run **Back up now** while it is; meanwhile **Download copy** keeps a copy by hand.
- **Fixed in:** `v2.157.0`
- **Code:** `src/orchestrator/backups/recoveryReadiness.ts` — `computeReadiness`

### The last restore drill failed (Alerts: "the last restore drill (<date>) failed")
- **Check:** the drill line in Settings → Backups; the newest `<backups>/drills/*.json`, whose `volumes[].note` is unreadable, layout, extract, database, timeout, nodocker or missing, and its `database` and `key` fields.
- **Cause:** an archive is torn or holds no OpenClaw files, did not extract into a fresh volume, has a damaged database in it (checked since the release after v2.211.1), took over 15 minutes, or Docker did not answer; or one the set's record says was captured is not in the set (missing); or the database copy or the saved key did not pass.
- **Fix:** for an archive, **Back up now** and drill again; for nodocker, start Docker; for the key, compare `secret-key.env` in the set with your `.env`.
- **Fixed in:** `v2.157.0`
- **Code:** `scripts/restore-drill.sh` — `write_record`

### Settings → Backups says the last restore drill passed, but the drill just run failed
- **Check:** Run a drill now (or a scheduled drill) ended with an error in Activity, while the drill line still reads "Last drill … passed"; no new record is in `<backups>/drills/`.
- **Cause:** a drill that fails before it writes its record (it could not start, or stopped first) is only in the server's run state. Before v2.171.0 the line showed that state only when no drill had ever passed, so the older pass hid the new failure.
- **Fix:** upgrade: the line now starts with "The latest restore drill failed: …" in the warning colour, followed by the last drill that finished. Its reason is the drill's last line of output; Activity has the same.
- **Fixed in:** `v2.171.0`
- **Code:** `web/app/backups.js` — `renderDrillRun`; `src/orchestrator/backups/drills.ts` — `startDrill`

### `restore-drill.sh` stops at once with "Another restore drill (pid N) is running"
- **Check:** `<backups>/drills/.lock/pid`, and whether that process is alive.
- **Cause:** one drill at a time — a scheduled drill, Run a drill now, or the live test is already running.
- **Fix:** wait for it; a lock left by a killed drill is taken over by the next one.
- **Fixed in:** `v2.157.0`
- **Code:** `scripts/restore-drill.sh` — `take_lock`

### A restore drill leaves its container, volume and scratch folder behind, and its lock, in a drills folder another user shares
- **Check:** `docker ps -a --filter label=hatchabot.restore-drill` and `docker volume ls --filter label=hatchabot.restore-drill` list drills that are over; `<backups>/drills/.lock` is there with no drill running; `ls -l <backups>/drills` shows a record this user cannot read (another user's install, mode 600).
- **Cause:** before v2.178.0 the drill's last step (the EXIT trap) kept the newest 30 records by reading every one, under `set -e`. A record it could not read failed that step and ended the trap before the cleanup: the container, the volume and the scratch folder stayed, and so did the lock until the next drill took it over. Now the trap cannot stop part-way: the record is written, then the cleanup runs, and only then the pruning, which reads only the records it can and cannot fail.
- **Fix:** upgrade; the next drill clears what a killed drill left. Give each install a `HATCHABOT_BACKUP_DIR` of its own.
- **Fixed in:** `v2.178.0`
- **Code:** `scripts/restore-drill.sh` — `finish`, `cleanup`, `prune_records`

### Restore from a backup: "Its runtime could not be confirmed stopped … nothing was changed"
- **Check:** the agent's operation says the restore was rolled back with this message; `docker inspect <agent container>` hangs or errors, or its runner is asleep or off.
- **Cause:** a restore replaces the whole volume, so Hatchabot first stops the runtime and confirms it is down; it refuses when the machine doesn't answer or the container is still running after the stop.
- **Fix:** wake the runner or bring Docker back, then restore again; for a held restore, choose Finish the restore or Put back the copy from before again.
- **Fixed in:** `v2.158.1`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `confirmStopped`, `recoverBackupRestore`

### A held restore says it "stays stopped", but the agent is still running
- **Check:** Alerts shows a held "Restore from a backup"; `docker ps` (on its runner, if it lives on one) lists the agent's container running; the trail has `restore.not_stopped`.
- **Cause:** after a restart cut a restore off, Hatchabot stopped the agent without checking the stop took. A machine that did not answer, or a stop that did nothing, was still recorded as stopped. Before v2.160.0 the outcome said "It stays stopped until you choose" either way.
- **Fix:** upgrade. The outcome now says when the runtime "could not be confirmed stopped", and the agent is not marked stopped. Wake the machine or bring Docker back, then choose Finish the restore or Put back the copy from before. Each choice stops the agent and checks it is down before touching its memory.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `resumeBackupRestore`, `confirmStopped`

### After "Put back the copy from before", a removed member or an old bot works again
- **Check:** the agent's held restore was settled with **Put back the copy from before**. Since the restore began, a member was removed, its bot changed, or a Google account was detached, and the agent still answers that member, polls the old bot, or `gog auth list --json` still names the account.
- **Cause:** the copy from before is how the agent was when the restore began, which may be days earlier. Before v2.160.0, putting it back started it with that copy's members and bots, without putting today's settings over it. A restore's restart also skipped what a Start runs, so Google accounts detached or queued for removal stayed until the next Start.
- **Fix:** upgrade, then Rebuild the agent to put its current settings back. Put back now writes today's members, bot and settings over the copy before it starts, and a restore's restart runs the same steps as Start. If that cannot be done, the restore stays held and the agent stays stopped.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `recoverBackupRestore`, `restartAfterRestore`; `src/orchestrator/lifecycle/afterStart.ts` — `startHooksFor`

### After a restore whose settings "couldn't all be put back", an old Slack, Discord or Google account works
- **Check:** the restore's outcome says its current settings couldn't all be put back (for example, its AI source is gone). The agent still answers on a Slack or Discord bot it no longer has in the app, or `gog auth list --json` names a Google account that is no longer attached.
- **Cause:** when the full re-apply fails, a restore falls back to the safety minimum. Before v2.160.0 that kept only the current Telegram bot and removed revoked members, so Slack and Discord tokens and Google accounts from the backup stayed and ran. The outcome said only "model, AI source" were left out.
- **Fix:** upgrade, then Rebuild the agent once its AI source works again. That writes its current Slack, Discord and Google accounts. The fallback now turns Slack and Discord off until the next build, and a restore's restart removes Google accounts that are not attached now. On an older version, Rebuild the agent, or detach and reattach its Slack or Discord.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `applyCurrentSettingsOver`; `src/orchestrator/members/members.ts` — `DROP_CHAT_ACCOUNTS_SCRIPT`

### After a restore or import that said "Docker did not respond in time", the agent's files are a mix of old and new
- **Check:** the restore, move or import failed with "Docker did not respond in time" (or the import's Docker client was killed), and the agent's memory or settings afterwards match neither the backup nor what it had before.
- **Cause:** the timeout killed the Docker client and reported the failure at once, while the import container was still being removed. The rollback then extracted into the volume the import container was still writing.
- **Fix:** upgrade; a failed import is reported only after its container is gone, so the rollback has the volume to itself. Restore the agent's last good backup to put a mixed volume right.
- **Fixed in:** `v2.162.0` (#205)
- **Code:** `src/providers/localDockerProvider.ts` — `#oneShotExit`, `importState`, `importWorkspace`, `#runStdin`

### Restoring or importing a damaged file emptied the agent before failing
- **Check:** a restore or import failed with "Couldn't restore the agent's state", and the server log shows `volume import failed` with a tar error ("invalid tar magic", "short read") after the file passed its gzip check.
- **Cause:** the import checked the compression, not the archive inside it. A listing that failed was read as an old-layout archive, so the volume was emptied before extraction found the damage; only the rollback put it back.
- **Fix:** upgrade; the whole archive is read before anything is deleted, and a file that is not a tar archive is refused with "not a valid agent archive" and the agent left as it was. Make a fresh download or backup if the file is damaged.
- **Fixed in:** `v2.162.0` (#213)
- **Code:** `src/providers/localDockerProvider.ts` — `importState`

### After restoring an archive made by hand (`tar czf … .openclaw`), the agent starts empty and its files are under `.openclaw/.openclaw`
- **Check:** `tar tzf <archive> | head` lists `.openclaw/…` with no `./` in front, and `docker run --rm -v <agent's volume>:/v alpine ls -a /v/.openclaw` shows a `.openclaw` folder inside.
- **Cause:** the import told the two archive layouts apart by `./.openclaw/` only. An archive of the home whose paths start `.openclaw/` was taken for the old layout (the contents of `.openclaw`) and unpacked one folder too deep.
- **Fix:** upgrade, then restore or import the archive again; both spellings now unpack into the agent's home.
- **Fixed in:** `v2.171.0`
- **Code:** `src/providers/localDockerProvider.ts` — `importState`

### An agent restored from a Download, or moved to another Hatchabot, has lost its keys, its MCP servers or a chat app
- **Symptom:** a script or a skill of the agent says a key is missing, after it came back from a copy or moved. Nothing said that something was left out.
- **Check:** the download's message (the page and the CLI), the outcome of the move, and `omitted` in the file name what stayed behind. A copy made before this fix names only its Slack and Discord bots.
- **Cause:** a copy leaves out what belongs to a chat app that stays. It also left out the two files where OpenClaw keeps extra keys (`~/.openclaw/.env` and `~/.env`), whole, and any variable with a chat app's name, and said so nowhere.
- **Fix:** upgrade and make the copy again. The key files go along, less each line with a chat app's token or name; what is left out is named. Set those again on the new agent (Advanced → Environment). A key file with a value over several lines, or that is not UTF-8 text, is left out whole: put it back by hand. An agent of a household member on the shared Telegram bot still leaves its OpenClaw settings (MCP servers, keys of its skills) behind, because the bot's token is in them; the copy says so.
- **Fixed in:** `v2.213.0` (HB-2133)
- **Code:** `src/providers/portableArchive.cjs` — `keyLines`; `src/orchestrator/transfer/transfer.ts` — `leftOutWords`

### A backup on the night the clocks went forward is missing
- **Symptom:** no nightly set on the last Sunday of March, in a country whose clocks go from 03:00 to 04:00 (Finland, Greece, Romania, the Baltics, Ukraine).
- **Check:** on Linux, `systemctl --user cat hatchabot-backup.timer` says `OnCalendar=*-*-* 03:30:00`. `hatchabot doctor` says it too.
- **Cause:** that night has no 03:30, and systemd passes over a time that does not exist.
- **Fix:** upgrade. The upgrade moves the job to 04:05, unless its owner chose another hour, has drop-ins for it, or a backup is running on a Mac at that moment (then the next upgrade does). By hand: `./scripts/upgrade-step.sh` in the install folder.
- **Fixed in:** `v2.213.0` (HB-2197)
- **Code:** `scripts/upgrade-step.sh` — `backup_hour`, `deploy/hatchabot-backup.timer`

### Import of a downloaded copy freezes the browser for a long while, or the tab dies on a phone, before anything is uploaded
- **Check:** the file is a full copy (a Download, hundreds of MB; a template is a few hundred KB at most). After choosing it, the page stops answering for seconds to minutes with no network traffic in DevTools, or a phone's browser shows "This page is not responding" / reloads the tab. The server log has no `import` line yet.
- **Cause:** before uploading, the page peeked inside every `.hatchabot` file to see whether it was a template that asks setup questions, by decompressing the whole file in the tab and parsing it as JSON. A full copy is a gzipped manifest with the agent's whole volume inlined (up to 256 MB), so the tab held up to about 340 MB of text plus the parsed copy before the upload began.
- **Fix:** upgrade; the peek reads only the first bytes of the file (a template declares itself at the start) and stops within 4 MB, so a copy is uploaded as it is and the server's own bounded peek sorts it out. Before the upgrade: import the copy from a desktop browser and wait, or with the CLI (`hatchabot import <file>`), which does not peek.
- **Fixed in:** `v2.166.0`
- **Code:** `web/app/templates.js` — `peekImportTemplate`, `IMPORT_PEEK_BYTES`, `importAgentFile`; `src/orchestrator/transfer/transfer.ts` — `peekFormat`; `scripts/ui/second-factor-and-import.js` — `importPeekBounded`

### Two backup runs wrote the same day's set after a killed run
- **Check:** the backup log shows two runs that each said "an earlier run that was killed left its lock … taking it over" for the same set, or the set's record does not match its files.
- **Cause:** a run that found a dead run's lock took it over without checking again; two runs reading the same dead pid both went on, and each one's exit removed the lock while the other was still writing.
- **Fix:** upgrade; taking over a lock is one run at a time and decided again inside, and a run removes only a lock that names it. Run "Back up now" once to rewrite the day's set. A `.backup-lock.takeover` folder older than a minute is cleared by the next run.
- **Fixed in:** `v2.162.0` (#215)
- **Code:** `scripts/backup-volumes.sh` — `lock_busy`, `release_lock`

### A runner's agent stays busy after a backup of it timed out
- **Check:** the backup says `✗ <volume> on <runner> failed (exit 124)`, and `docker -H <runner> ps` still shows an `alpine` container running `tar cz` with that volume mounted.
- **Cause:** the timeout killed only the local docker client; the archive container on the runner went on reading the volume.
- **Fix:** upgrade; the archive container is named and removed (and waited for) when its archive fails or the run ends early. On an older version, `docker -H <runner> rm -f <container>` by hand.
- **Fixed in:** `v2.162.0` (#216)
- **Code:** `scripts/backup-volumes.sh` — `reap_oneshot`

### The nightly backup says a tcp:// runner is "not answering (asleep or offline?)" though its agents run
- **Check:** the runner's address starts `tcp://`; `<set>/backup-status.json` lists its agents under `skipped`; `docker -H tcp://<runner>:2376 --tlsverify version` answers from the Hatchabot machine.
- **Cause:** before v2.171.0 the backup spoke to a runner without `--tlsverify`, though the app speaks to a `tcp://` runner over verified TLS only. A runner set up with TLS did not answer, so its agents were skipped every night; a plain one was read without checking who answered.
- **Fix:** upgrade, then run **Back up now**; the client certificates are the app's (`~/.docker`, or `DOCKER_CERT_PATH` in the service's environment).
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/backup-volumes.sh` — `tls_args`

### After a backup on this machine failed or was stopped, a `tar` container still reads an agent's volume
- **Check:** the run said `✗ <volume> failed (exit N)` with N above 1 (137: killed, 124: timed out); `docker ps --filter volume=<volume>` lists a container running `tar czf /out/<volume>.tgz.part`.
- **Cause:** before v2.171.0 the archive container on this machine had no name, so a docker client that failed or was killed left it running, still writing into the set.
- **Fix:** upgrade; the container is named `hatchabot-bk-…`, labelled and kept off every network as the app's one-shots are, and removed when its client fails or the run ends. On an older version, `docker rm -f <container>` by hand.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/backup-volumes.sh` — `reap_oneshot`

### A backup run stops with "… is another Hatchabot install's backup set (two installs share …)"
- **Check:** two installs (another `HATCHABOT_PREFIX`, or another machine on a NAS) have the same `HATCHABOT_BACKUP_DIR`; the day's set has a `.backup-owner` file, written by the install that made it.
- **Cause:** each dated set holds one install's registry and key. Before v2.171.0 the second install to run on a day replaced the first one's `hatchabot.sqlite` and `secret-key.env`, beside the first one's archives, so that set no longer restored the first install; and each install's retention pruned the other's old sets.
- **Fix:** give each install a `HATCHABOT_BACKUP_DIR` of its own (a subfolder each on the NAS), then run **Back up now**. Until then the install whose run comes second each day makes no backup at all: its run stops with this line every time, and Alerts soon shows its agents' backups as stale. Sets of another install, or of a former install of this machine with another key, are left for you to delete in Settings → Backups; a set from before v2.171.0 counts as the install's whose key its `secret-key.env` holds, so the second install's older sets are not pruned by the first.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/backup-volumes.sh` — `OWNER_FILE`; `scripts/backup-owner.sh` — `key_owner`


### Two installs that share a backup folder list, delete and restore from each other's sets
- **Check:** both installs have the same `HATCHABOT_BACKUP_DIR`; `cat <backups>/<date>/.backup-owner` differs between dates; Settings → Backups lists a date this install did not make, or its restore drill passed on one.
- **Cause:** each set is marked with its install in `.backup-owner`, and the nightly run leaves the other install's sets alone. Before v2.178.0 the Backups list, Delete, an agent's Restore, the restore drill and the Recovery row did not look at the mark: one install could delete the other's sets, restore an agent from the other's archive of the same name, and prove its readiness with the other's set or drill record. Now each reads the owner as the nightly run does (the mark, or for a set from before it, the key the set saved). Such a set is listed labelled "made by another install, or under an earlier key", never deleted from here, never this install's newest set (nor the one the home screen's backup line or `hatchabot doctor` judges), and restored only on a yes; drill records carry their install's mark, the folder keeps the newest 30 of each install's (each install prunes only its own: a drill of another install's set from here is recorded as that install's and never prunes its records), and the Recovery row reads this install's own. An agent's readiness (ready, stale, not covered, never drilled) comes from this install's sets only: another install's newer set holding an archive of the same name is offered in Restore…, labelled, and named in the row ("A newer copy made by another install, or under an earlier key, is from …"), but it no longer makes the agent ready or covered when this install's own newest set left it out. Settings → Backups' "Latest usable" column shows this install's own newest too, with another install's newer copy named beside it. Restore… chooses this install's own newest set (`ownLatest`) first, and another install's only when there is none of its own (restoring from it still asks). Its list of choices (14 at most) keeps this install's own sets first and fills the rest with the other install's newest: before the tenth review it was the 14 newest of all, and 15 newer sets of another install's left the own one out, so Restore… could not choose it. A drill asked for another install's set by path says so, goes on, and records it as that install's. A set from before the mark whose saved `secret-key.env` holds no key names no install, in the app as in the scripts (fifteenth review: the app took it for the running service's own key's).
- **Fix:** upgrade, and give each install a `HATCHABOT_BACKUP_DIR` of its own.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `foreignSet`, `setOwner`, `listBackups`, `pruneBackup`, `restoreAgentFromBackup`; `src/orchestrator/backups/recoveryReadiness.ts` — `computeReadiness`, `ownLatest`; `web/app/backups.js` — `v2RecoveryToggle`, `loadReadiness`; `src/orchestrator/backups/drills.ts` — `listDrills`; `src/doctor.ts` — `backupFacts`; `scripts/restore-drill.sh` — `foreign_owner`, `RECORD_OWNER`, `DRILL_BY`, `write_record`, `prune_records`; `scripts/backup-owner.sh` — `key_owner`, `set_owner`; `web/app/spend.js` — `v2LoadMachine`

### After a reinstall, Backups says the older sets were "made by another install, or under an earlier key"
- **Check:** the sets before the reinstall (or before `HATCHABOT_SECRET_KEY` was changed by hand) carry that label in Settings → Backups and have no Delete; an agent's Restore from one says why and asks first; `cat <backups>/<date>/.backup-owner` differs from a set made since.
- **Cause:** a set is marked with a fingerprint of the key it was made under, and nothing tells another install from this one under its earlier key. The label is expected: the nightly clean-up and Delete leave such a set alone, so another install's sets are never removed from here. For the same reason an agent backed up only before the reinstall shows "None of this install's backups holds it. A copy made by another install, or under an earlier key, is from …" (not covered) until the next nightly backup takes it; Restore… still offers that copy.
- **Fix:** nothing to fix. Restore an agent from one when asked to confirm (`hatchabot backups restore <agent> <date> --yes --other-key` from the command line): the agent's memory and files come back and its current bot, members and model go back over them, so the earlier key does not matter for it. A whole-install restore takes the set's own `secret-key.env` (README, "Restoring from backup"). Once you no longer want the old sets, delete their dated folders by hand.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `foreignSet`, `RESTORE_ASKS`, `NOT_DELETED_HERE`; `src/orchestrator/backups/recoveryReadiness.ts` — `computeReadiness`; `web/app/backups.js` — `restoreFromBackup`

### `restore-drill.sh` run by hand says "No backups directory at ~/hatchabot-backups" though backups run elsewhere
- **Check:** `HATCHABOT_BACKUP_DIR` is set in the install's `.env` but not in your shell; Settings → Backups lists sets.
- **Cause:** before v2.171.0 the drill read only the environment it was started with, not `.env` as the backup script and the app do.
- **Fix:** upgrade; until then run it as `HATCHABOT_BACKUP_DIR=<folder> ./scripts/restore-drill.sh`, or with **Run a drill now** in the app.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/restore-drill.sh` — `parseEnv`

### Two restore drills ran at once after a killed drill, both saying "an earlier drill that was killed left its lock"
- **Check:** the drill output (or the app's drill summaries) shows that line twice at about the same time; `<backups>/drills/` has two records started together.
- **Cause:** before v2.171.0 a drill that found a dead drill's lock took it over without checking again, so two drills that read the same dead pid both went on, and either one's exit removed the lock the other still used.
- **Fix:** upgrade; a takeover is one drill at a time and decided again inside, and a drill removes only a lock that names it. A `.lock.takeover` folder older than a minute is cleared by the next drill. A lock whose pid is another user's process (another install drilling the same folder) holds for 3 hours from when it was taken, then is taken over.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/restore-drill.sh` — `take_lock`, `lock_busy`, `pid_alive`

### A restore drill failed with "failed to extract into a fresh volume" while another install's drill started on the same Docker
- **Check:** two installs with different backups folders use one Docker; the failed drill's record has `note` extract; `docker ps -a --filter label=hatchabot.restore-drill` showed the other's `hatchabot-restore-drill-…` container then.
- **Cause:** before v2.171.0 a drill removed every drill's containers and volumes before its own, as if left by a killed drill, though the lock it held was only its own folder's.
- **Fix:** upgrade, then run the drill again. A drill's throwaways are labelled with its backups folder; a drill removes its own folder's leftovers, and another's only once that drill's process is gone.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/restore-drill.sh` — `DRILL_OWNER`, `drill_gone`

### A restore drill passed although an agent's archive was gone from the set
- **Check:** the set's `backup-status.json` lists the volume under `captured`, but `<set>/<volume>.tgz` is not there; the drill's record has no entry for that volume (before v2.171.0), or one with note `missing`.
- **Cause:** before v2.171.0 the drill checked only the archives it found in the set, so a captured archive that had been deleted or moved since was simply left out, and the drill said the backup would bring the system back.
- **Fix:** upgrade; the drill now fails and names each such volume. Run **Back up now** for a set that holds every agent, and look for what removed the file (a cleanup by hand, a sync tool on a NAS).
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/restore-drill.sh` — `missing`; `src/orchestrator/backups/recoveryReadiness.ts` — `drillChecks`

### Deleting a backup says "The … backup is a link to a folder elsewhere", or a moved set keeps a `.backup-lock` it should not
- **Check:** `ls -l <backup dir>` shows that date as a link (`->`) to another folder; a set reached through such a link may hold `.backup-lock/pid` naming the Hatchabot server's pid.
- **Cause:** before v2.171.0 Delete followed the link: it wrote its lock into the folder the link points at, removed only the link, and left that lock behind, so later runs and deletes in that folder saw it as busy.
- **Fix:** upgrade; Delete now refuses a link and touches nothing. Remove the link (or the folder it points at) by hand after a look; remove a leftover `.backup-lock` there with `rm -r`.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `pruneBackup`

### A restore drill says "passed", or a backup set "complete", though it was stopped part-way
- **Check:** the drill hit its 90-minute limit, or the service restarted (a deploy, an upgrade, `./scripts/restart.sh`) or the machine shut down during a drill or a backup; yet Settings → Backups shows that drill passed, or the set complete, and volumes after the stop were never read or captured.
- **Cause:** both scripts write their verdict in an EXIT trap. Stopped by a signal, bash ran that trap with the last finished command's status, 0, so the verdict was "passed" or "complete".
- **Fix:** since the fix a signal ends them through an exit of 130, 143 or 129, so a stopped drill is recorded failed and a stopped set incomplete. For a set recorded before, run Back up now; for a drill, run a drill again.
- **Fixed in:** `v2.171.0`
- **Code:** `scripts/backup-volumes.sh` — `finish`; `scripts/restore-drill.sh` — `finish`

### Backup recovery says the agent stays stopped before stopping has finished
- **Check:** Finish or Put back a held restore reaches reconfiguration, which starts the runtime and then fails. A delayed or failed stop must not be reported as already stopped.
- **Cause:** the recovery error handlers started a stop without awaiting it or confirming the runtime state.
- **Fix:** keep recovery busy until the stop check settles. If stopping cannot be confirmed, keep the operation held and report the unresolved runtime state so the machine can be brought back before retrying.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `recoverBackupRestore`, `confirmStopped`

### A failed restore offers ordinary Retry while its runtime may still be running
- **Check:** restore reconfiguration starts the runtime and fails, rollback cannot stop it, and the final stop also cannot be confirmed. The operation must stay held with its safety copy rather than report FAILED and stopped.
- **Cause:** the final failure path trusted the stop request and reopened ordinary retry despite an unresolved runtime state.
- **Fix:** verify the final stop. If it remains unconfirmed, retain the safety copy and the Finish or Put back recovery choices; resume once stopping can be confirmed.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `restoreSteps`, `confirmStopped`

### Starting one install deletes another install's unfinished move copy
- **Check:** two databases have different filenames in the same data folder; starting one removes a volume archive belonging to a move in the other.
- **Cause:** both installs used the same unmarked move-copy folder and each startup swept all its contents.
- **Fix:** each database uses a folder named with a hash of its database filename. Startup and uninstall clean only that namespace. Unmarked legacy folders are retained because their owner cannot be proved; remove one manually only after confirming its owner and that no move uses it.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `moveCopyDir`, `sweepMoveCopies`; `scripts/uninstall.sh` — `MOVE_COPY_ID`

### Pruning a backup races a backup process taking over a stale lock
- **Check:** the backup lock names a dead process and another backup starts taking it over while a prune request checks it; an active set can disappear.
- **Cause:** pruning cleared the stale lock independently of the backup script's takeover protocol.
- **Fix:** pruning acquires the same takeover mutex and rechecks the lock owner before removing a stale lock. A live owner or active takeover prevents pruning.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `pruneBackup`; `test/backupPruneRace.test.ts`

### A complete backup has no encryption key
- **Check:** the set has no usable `secret-key.env`, while its status says complete; the key was absent from the install's environment file.
- **Cause:** key capture was optional and ignored keys supplied only through the process environment; retention still ran.
- **Fix:** upgrade and run a fresh backup with the same key the server uses. A missing or empty key now makes the set incomplete and preserves older sets. Do not discard the original key or older keyed backups.
- **Fixed in:** `v2.158.2` (#31)
- **Code:** `scripts/backup-volumes.sh` — `finish`, `write_status`

### Settings → Backups: Back up now, Restore drills and Run a drill now fail for a household member
- **Check:** signed in as an account that is not the machine's owner; each button, or changing Restore drills, gives an error toast, the Sets list shows the error, and the drill line says "No restore drill has run yet" even when drills have run.
- **Cause:** the pane showed the owner's controls to every account; the server rightly refuses them to anyone but the owner, and leaves the last drill out of what others read.
- **Fix:** nothing to change: backups and drills are the owner's. Upgrade to see only the per-agent table and a line saying the owner runs them.
- **Fixed in:** `v2.164.2`
- **Code:** `web/app/backups.js` — `loadBackups`

### A restore or a move of a large agent was refused at about 1 GB compressed
- **Check:** the restore said "Its current state could not be copied first", or the move "Couldn't read the agent's state", and the log shows `maxBuffer` for that agent.
- **Cause:** the copy of its volume was held in one Buffer in the Hatchabot process, capped at 1 GB.
- **Fix:** upgrade. The copy now goes to a private file (`restore-safety-<install's mark>/` beside the backups for a restore, `move-copies-<database mark>/` in the data folder for a move, so a backup folder on a NAS plays no part in a move) and needs that much free disk there; a full disk says so and nothing is changed, whether it is the copy or the backup being staged that does not fit. For the historical Download copy limit, see the next entry. A copy past `HATCHABOT_DOCKER_IO_TIMEOUT_MS` (15 minutes) still fails, with nothing changed; raise it for a very large agent. A move also stays under `HATCHABOT_IMPORT_MAX_GB` on the machine it goes to.
- **Fixed in:** `v2.172.0`
- **Code:** `src/providers/localDockerProvider.ts` — `exportStateToFile`, `importStateFromFile`; `src/orchestrator/backups/backupFiles.ts` — `restoreAgentFromBackup`, `newMoveCopy`, `sweepMoveCopies`; `src/orchestrator/transfer/moveHost.ts` — `moveAgentToHost`

### Download copy refuses an agent near 192 MiB of compressed state
- **Check:** Download copy says the saved state is “too large to move as a single file”. Large settings could bring the cutoff below 192 MiB.
- **Cause:** older releases buffered the full volume and wrote its base64 inside a size-limited JSON file.
- **Fix:** upgrade the source and receiving installations, then download again. Hatchabot streams the copy from private temporary storage. When the volume outgrows the old format, the file carries the settings followed by the compressed volume. If the service reports a full disk, free space on the database’s filesystem and retry. The next startup removes abandoned stages from that database’s move-copy folder. A cleanup warning after Restore leaves its reported outcome intact. For a framed upload, a 413 means the complete request (including setup answers) must fit under the destination’s `HATCHABOT_FILE_MAX_MB` (512 MiB by default), and the settings header must fit in 4 MiB. Raise the file limit for a larger volume and restart. The provider separately checks the expanded volume against `HATCHABOT_IMPORT_MAX_GB`.
- **Fixed in:** `v2.208.0` (HB-0066).
- **Code:** `src/orchestrator/transfer/downloadFile.ts` — `downloadFile`, `readCopyUpload`; `src/providers/localDockerProvider.ts` — `exportStateToFile`, `importStateFromFile`

### A restore on a nearly full disk left a healthy agent FAILED, "its memory may be half-restored"
- **Check:** the agent's failure names a safety copy under `restore-safety-<install's mark>/` (`restore-safety/` before this), both failures in the message say `No space left on device`, and `df` shows the disk nearly full. Its volume is as it was before the restore.
- **Cause:** the backup failed to stage on the disk before the volume was emptied, and the rollback then staged the safety copy the same way, which failed too. The rollback did not ask whether the volume had been touched.
- **Fix:** upgrade: a restore that stops before the volume is emptied now restarts the agent and says "the agent was left as it was". Already in this state: free some space, then restore that backup again (or tap Retry once you have checked the volume with Files); the safety copy can go once it is back.
- **Fixed in:** `v2.172.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `restoreSteps`, `rollBack`; `src/providers/localDockerProvider.ts` — `importStateFromFile`; `src/providers/provider.ts` — `VolumeUntouchedError`

### A restore that Docker refused to make or start ("no space left on device", exit 125), or whose runner dropped first, left the agent FAILED and "half-restored"
- **Check:** the failure's two messages both say `volume import failed (125)` with `Error response from daemon` and `no space left on device` (at `mkdir /var/lib/docker/...` or `failed to create task`), or the runner "isn't answering", and the agent's volume, looked at with Files once there is room, is as it was before the restore. The safety copy named in the failure is there.
- **Cause:** Docker refused to make the one-shot that unpacks the backup, or made it and could not start it (it had no room, or could not reach the runner), so nothing touched the volume. Docker gives the same exit, 125, when it loses a one-shot that is already unpacking, so the restore could not tell them apart, went to put the safety copy back, failed the same way, and marked the agent FAILED. The 2.172 fix for a full disk covered only failures inside the one-shot.
- **Fix:** upgrade. The one-shot is no longer removed by Docker on exit (`--rm`): after a failure Hatchabot asks Docker whether it ever ran (its start time), then removes it itself. Docker also writes its id to a private file when it makes it, so a failure with no id is known to have made nothing, whatever it exited with (a daemon or runner it could not reach exits 1). Either way the restore starts the agent again if it was running and its record says "the agent was left as it was", with the reason. A runner that does not answer before the import is the same; if the agent then cannot be started, the record says it is stopped and to start it once its machine answers. A docker CLI that cannot write that file (a confined install: exit 126 or 127, "failed to create the container ID file") imports as before, without it. The one-shot deletes its staged copy of the archive when its script ends, and one left behind is swept at boot and every 10 minutes, on runners too. Not when Docker itself stops it (`docker stop`, the daemon shutting down, the runner powering off): its shell is killed after the grace period, and the staged archive, with the agent's credentials, stays in the exited container until the next sweep; removing a runner does not remove it, so remove `docker ps -a --filter label=hatchabot.oneshot` containers on a runner you retire. Already in this state: free some space (or wake the runner), then restore the backup again, or put the safety copy back; the copy can go once the agent is back.
- **Fixed in:** `v2.174.0`
- **Code:** `src/providers/localDockerProvider.ts` — `importStateFromFile`, `idFileFor`, `#settleOneShot`, `#inspectOneShot`; `src/orchestrator/backups/backupFiles.ts` — `restoreSteps`, `restartAfterRestore`; `src/providers/provider.ts` — `VolumeUntouchedError`

### A restore failed while its runner's link dropped, and the agent came back "left as it was" with odd or missing memory
- **Check:** the restore's failure says `volume import failed (125)` (often `error waiting for container`) or `timed out`, the runner's link dropped or it slept around then, and `docker ps -a --filter label=hatchabot.oneshot` on that machine showed a one-shot still running after the restore ended. Since the fix, the agent is instead left FAILED with "the container that was unpacking it (…) could not be confirmed gone, so putting it back did not begin", and the safety copy is kept; a later restore says "an earlier copy into its memory may still be running" until that container is gone. If Docker can list containers but cannot inspect their mounts after a lost reply, the restore names the containers it could not check. Restore the runner connection and retry so Docker can identify the writers.
- **Cause:** when the unpacking failed, its one-shot was removed with `docker rm -f`, but a failed removal was ignored. If the link came back just after (or a sleeping runner woke and its `tar` went on), the rollback or the next restore unpacked alongside the first one-shot, so the volume could hold a mix of the two, and the safety copy was then deleted.
- **Fix:** upgrade: a failed one-shot is now removed and confirmed gone, or seen finished, before anything else writes the volume; Docker is asked three times a few seconds apart, each time checking afresh that a runner answers. If it cannot be shown gone, the restore does not put the copy back: the agent stays stopped and FAILED and the copy is kept. Every later restore, Put back, Finish and import first looks for this install's one-shots still writing that volume and removes them, or does not begin and names the one left; read-only ones (the nightly backup, a Download) are left running. A restore, Put back or Finish also waits while a backup is being made: "A backup is being made right now … Try again once it finishes." Only a live run's lock on today's or yesterday's set of this install counts, and not one over 12 hours old. By hand: remove that container (`docker rm -f <name>`, as the failure says) before putting the copy back yourself.
- **Fixed in:** `v2.174.0`
- **Code:** `src/providers/localDockerProvider.ts` — `importStateFromFile`, `stopVolumeWriters`, `#clearVolumeWriters`, `#settleOneShot`, `sweepOneShots`; `src/orchestrator/backups/backupFiles.ts` — `rollBack`, `confirmStopped`, `backupRunning`; `src/providers/provider.ts` — `OneShotNotGoneError`; `src/index.ts` — `sweepOneShots`

### Uninstall --backups leaves the backup folder with a `drills` folder in it, and said it "holds more than Hatchabot's backup sets"
- **Check:** `ls <backups>/drills` shows dated `.json` records after `./scripts/uninstall.sh --purge --backups`. Its plan and "kept" note may also have counted more sets than there are dated folders.
- **Cause:** the removal took only dated sets and restore-safety folders, so a restore drill's records stayed, naming agents' volumes, and the count was every entry in the folder.
- **Fix:** delete `<backups>/drills` by hand if no other install shares that folder, then the folder itself. Now `--backups` removes the records it can tell are this install's: by the mark a record carries from `v2.173.0`, or for an older one by the set it names, if that set is still there and says so. Whatever it cannot tell stays (a `drills` folder may be another machine's on a NAS), with `kept what is left in <backups>/drills`, so an older record whose set was pruned may be left for you to delete. The counts are of sets.
- **Fixed in:** `v2.173.0`
- **Code:** `scripts/uninstall.sh` — `is_set`, `backup_sets`, `drill_is_mine`; `scripts/restore-drill.sh` — `write_record`

### Uninstall --backups keeps this install's own backup sets and says another install made them
- **Check:** `HATCHABOT_SECRET_KEY` in `.env` is a passphrase with a `$`, a quote or a `#` in it; `./scripts/uninstall.sh --purge --backups` says "kept N sets another Hatchabot install made there", and those sets (and their `secret-key.env`) are still on disk.
- **Cause:** uninstall read `.env` one way, and the nightly backup got it another, so such a key gave two different owner fingerprints. On Linux the backup gets `.env` from systemd (no expansion; a `#` inside a value is kept), on a Mac from the launchd job, which sources it (a `$` expands), and by hand from Node's dotenv parser (a `#` starts a comment). Generated keys are not affected. The same difference could hide a `HATCHABOT_DB` or `HATCHABOT_BACKUP_DIR`: a hand-edited Mac `.env` with `$HOME/...` read as no database, and `--purge` removed `.env` and said the agents were gone while they ran on.
- **Fix:** upgrade, then run it again; `.env` is now read the way the service reads it on that machine, and a set made under Node's reading by a backup run by hand also counts as this install's. Without upgrading, delete those dated sets by hand if you are sure they are this install's.
- **Fixed in:** `v2.172.0`
- **Code:** `scripts/uninstall.sh` — `OWNER`, `ALT_OWNER`, `ENV_READ`, `ENV_ALT_KEY`; `scripts/backup-owner.sh` — `key_owner`; `scripts/launchd-plist.sh`

### A backup run overwrites an existing set from another install or without the install's key
- **Check:** two installs share a backup directory and today's older set has a saved key but no owner marker, or a run without a usable secret key replaces an existing identified set's registry.
- **Cause:** the overwrite guard read only the explicit owner marker, and did not refuse an unidentified writer before changing an identified backup set.
- **Fix:** use a build with this fix. The guard also recognizes older sets by their saved key and refuses to change an identified set when the current install cannot be identified. Give separate installs separate backup directories and restore the correct install key before retrying.
- **Fixed in:** `v2.185.1` (HB-0696).
- **Code:** `scripts/backup-volumes.sh` — `dest_owner`; `scripts/backup-owner.sh` — `set_owner`

### Backups show "running" for hours, and Restore says a backup is being made
- **Symptom:** Backups shows a run going for hours, and Restore says `A backup is being made right now, and it would copy this agent half-restored, so nothing was changed.`
- **Check:** `docker info` hangs.
- **Cause:** the backup's docker calls had no time limit, and a stopped run could later mark the next one finished.
- **Fix:** restart Docker, then Hatchabot. After upgrading the run ends with `The backup took longer than 6 hours and was stopped: Docker may not be answering. Check it (docker info), then back up again.`, and a volume line `✗ <vol>: archiving it was still going at this run's six-hour limit — stopped (is Docker answering? docker info)`.
- **Fixed in:** `v2.191.0` (HB-0923).
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `startBackup`, `scriptDeadline`; `scripts/backup-volumes.sh`

### A restore drill stays "running" past 90 minutes
- **Symptom:** the drill stays running past 90 minutes, and Run a drill now does nothing new.
- **Check:** `docker info` hangs, and a `docker rm -f hatchabot-restore-drill-…` process is left.
- **Cause:** the drill's clean-up had no time limit, so a drill stopped at its limit never ended.
- **Fix:** restart Docker and Hatchabot. After upgrading it ends with `The drill took longer than 90 minutes and was stopped.` and, when its clean-up hangs too, `Its clean-up did not finish either, and was stopped: Docker may not be answering. Check it (docker info), then run a drill again.`
- **Fixed in:** `v2.191.0` (HB-0924).
- **Code:** `src/orchestrator/backups/drills.ts` — `startDrill`; `scripts/restore-drill.sh` — `cleanup`

### A restored backup gives an agent with mixed or partly old memory
- **Symptom:** restoring a night's backup gives an agent with mixed or partly old memory, and that night's backup ran during a restore, import or move of it.
- **Check:** the agent's Activity has such an operation overlapping the backup's time.
- **Cause:** the backup copied the volume while its files were being replaced.
- **Fix:** restore an earlier set. After upgrading the backup says `✗ <vol>: its agent is in the middle of <a restore…>, which replaces its files — not in this set (the next backup takes it)`, or `while it was being copied, … began on its agent, so this copy may be half replaced — not kept (the next backup takes it)`; older sets are still pruned, each agent's newest copy kept.
- **Fixed in:** `v2.191.0` (HB-0922).
- **Code:** `scripts/backup-volumes.sh` — `replacing`

### A purge deleted another install's backup sets from a shared folder
- **Symptom:** another install's dated sets are gone from a shared backup folder after `uninstall.sh --purge --backups` of a broken install. After upgrading: `kept N sets that say which install made them: with no HATCHABOT_SECRET_KEY in …/.env, this one cannot tell whether that is itself.`, and `Note: not using … from this shell — …/.env and its defaults decide, as they do for the service.`
- **Check:** the uninstalled install's .env had no key line, or the shell had another install's key, database or backup folder exported.
- **Cause:** the foreign-set check was skipped without a local key, and the shell's settings were taken for the install's.
- **Fix:** restore the lost sets from another copy; after upgrading, uninstall goes by .env alone.
- **Fixed in:** `v2.191.0` (HB-1066, HB-1227).
- **Code:** `scripts/uninstall.sh` — `IGNORED`; `scripts/backup-owner.sh` — `set_owner`

### A backup's saved key cannot decrypt its credentials
- **Symptom:** the restore drill on a set made by `./scripts/backup-volumes.sh` says `The backed-up key could NOT decrypt the backed-up secrets`, or a hand run refuses `This run's HATCHABOT_SECRET_KEY, from the shell that started it, is not the one in …/.env`, or Back up now warns `The HATCHABOT_SECRET_KEY in …/.env is not the one the service runs with.`
- **Check:** .env's HATCHABOT_SECRET_KEY has a $, quotes, an unquoted # or an escaped trailing space; another key is exported in the shell; or .env's key was edited while the service runs.
- **Cause:** the hand-run backup read .env with Node's parser, not the service's rules.
- **Fix:** unset the key in the shell and run it again; if .env's key was edited, put back the one the service runs with before its next restart. Take a new backup after upgrading.
- **Fixed in:** `v2.191.0` (HB-1065).
- **Code:** `scripts/backup-volumes.sh` — `file_key`, `HATCHABOT_BACKUP_BY_APP`; `src/orchestrator/backups/backupFiles.ts` — `startBackup`

### A restore says "Put back as it was" but the agent is stopped
- **Symptom:** "Put back as it was before the restore from the … backup.", but the agent is stopped. After upgrading: "…so it is stopped: start it once its machine answers".
- **Check:** `restore.restart_failed` in the agent's events.
- **Cause:** the put-back worked but the agent's start failed, and the message did not say so.
- **Fix:** start the agent once its machine answers.
- **Fixed in:** `v2.191.0` (HB-0944).
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `recoverBackupRestore`, `resumeBackupRestore`, `notStartedAgain`

### After a restore, the manager's weekly token review is missing or has old wording
- **Symptom:** after restoring an older backup, the manager's "Weekly token review" task is missing, or keeps the backup's wording, through every rebuild.
- **Check:** Tasks has no "Weekly token review" while `managed_crons` has a row for it.
- **Cause:** the restore left the record of the managed task as it was, so the next build took the task to be there and current.
- **Fix:** upgrade, then rebuild once.
- **Fixed in:** `v2.191.0` (HB-1123).
- **Code:** `src/store/store.ts` — `matchManagedCronsToCopy`; `src/orchestrator/backups/backupFiles.ts` — `applyCurrentSettingsOver`; `src/orchestrator/usage/modelReview.ts` — `syncModelReviewCron`

### doctor says there is no backup set yet though sets are there
- **Symptom:** `hatchabot doctor` says "No backup set in <dir> yet" though `ls <dir>` shows date folders with hatchabot.sqlite. After upgrading it may say "⚠ Backup set YYYY-MM-DD in <dir> could not be read: newer than the last set read (…)".
- **Check:** `ls -la <dir>` shows a regular file named YYYY-MM-DD, or a date folder you cannot read (made by root): `ls -ld <dir>/<set>`.
- **Cause:** one entry doctor could not read stopped it reading the others.
- **Fix:** remove or rename the stray entry, or `sudo chown -R $(id -un) <dir>/<set>`. After upgrading doctor passes over it and names a newer one it cannot read.
- **Fixed in:** `v2.191.0` (HB-1118).
- **Code:** `src/doctor.ts` — `backupFacts`, `doctorReport`

### On a Mac, a nightly backup or restore drill hangs on a Docker call
- **Symptom:** on a Mac, a nightly backup or restore drill hangs on a Docker call that never answers, and never prints "… was still going at this run's six-hour limit — stopped" (backup) or "… took longer than 15 minutes — stopped" (drill). After upgrading, `hatchabot doctor` may warn "No timeout command (timeout or gtimeout)…".
- **Check:** `command -v timeout gtimeout` finds nothing, or only gtimeout.
- **Cause:** the scripts looked only for `timeout`, which Homebrew's coreutils installs as `gtimeout`.
- **Fix:** `brew install coreutils`. Before upgrading, also link `timeout` to gtimeout on the launchd job's PATH; after, gtimeout is used.
- **Fixed in:** `v2.191.0` (HB-1208).
- **Code:** `scripts/backup-volumes.sh`; `scripts/restore-drill.sh`; `src/doctor.ts` — `doctorReport`, `gatherFacts`

### Backup sets pile up past the keep days after the last agent was deleted
- **Symptom:** the backup log says "No agents yet — database backed up, no volumes to capture." every night and dated sets pile up past HATCHABOT_BACKUP_KEEP_DAYS.
- **Check:** no agents in the app, and dated folders older than the keep days.
- **Cause:** the script ended before its retention step when it had no agents to capture.
- **Fix:** before upgrading, delete the old dated folders by hand (only those carrying this install's .backup-owner). After upgrading the next run prunes them, keeping each volume's newest copy while no agent is known.
- **Fixed in:** `v2.191.0` (HB-1110).
- **Code:** `scripts/backup-volumes.sh` — `NOTHING_TO_TAKE`

### The restore drill looks for backups in another folder than the backup writes
- **Symptom:** `./scripts/restore-drill.sh` says "✗ No backups directory at … (HATCHABOT_BACKUP_DIR) — no backup has run yet, or it writes elsewhere." or "No complete backup set under …", naming a folder other than the one the backup writes to.
- **Check:** the HATCHABOT_BACKUP_DIR line in .env has a `#` or a `$` in it.
- **Cause:** the drill read .env with Node's dotenv parser, not as the service does.
- **Fix:** before upgrading, run `HATCHABOT_BACKUP_DIR=/the/folder ./scripts/restore-drill.sh`; after, nothing.
- **Fixed in:** `v2.191.0` (HB-1231).
- **Code:** `scripts/restore-drill.sh`

### The restore drill says another drill is running while none is
- **Symptom:** "✗ Another restore drill (pid N) is running — this one stops; …" while no drill runs.
- **Check:** `ps -p N` shows some other program.
- **Cause:** the drill lock was judged by its pid alone, and the system gave that pid to another program.
- **Fix:** before upgrading, once sure no drill runs, `rm -r <backups>/drills/.lock`. After upgrading the lock is taken over by itself (within 3 hours if its start no longer matches).
- **Fixed in:** `v2.191.0` (HB-1033).
- **Code:** `scripts/restore-drill.sh` — `take_lock`, `proc_start`, `lock_busy`

### The restore drill never finishes
- **Symptom:** the restore drill never finishes and leaves no result.
- **Check:** `docker version` hangs, and a `docker` process is still running under `restore-drill.sh`.
- **Cause:** only the restores and the clean-up had a time limit.
- **Fix:** before upgrading, restart Docker and stop the stuck drill by its PID. After upgrading it ends with `docker is not answering — the archives were read, but none could be restored into a throwaway volume.` or `docker did not answer within 60 seconds when asked for a throwaway volume — not restored`.
- **Fixed in:** `v2.191.0` (HB-1374).
- **Code:** `scripts/restore-drill.sh` — `dk`

### On a new machine the old machine's backup sets were pruned
- **Symptom:** on a new machine, the old machine's dated backup sets disappear after `HATCHABOT_BACKUP_KEEP_DAYS` before its database was restored, so a restore finds no copies of its agents' volumes.
- **Check:** an agent was made on the new machine before the restore.
- **Cause:** once the registry knew one agent, only known agents' copies were held.
- **Fix:** before upgrading, restore the old database first, or copy the old sets aside. After upgrading such sets are kept, the run says `(no agent here has had <volume>: another machine's, or a database not restored yet; kept until a restored database names it, or you delete the set)`, and `hatchabot doctor` lists them with their size.
- **Fixed in:** `v2.191.0` (HB-1380).
- **Code:** `scripts/backup-volumes.sh` — the retention loop; `src/doctor.ts` — `keptUnlistedSets`

### Every night's backup set says incomplete: the saved key reads none of the secrets
- **Symptom:** every night's set says incomplete, and the run says "The saved HATCHABOT_SECRET_KEY decrypts none of the … secrets in the backed-up database".
- **Check:** `hatchabot doctor`, or the backup log.
- **Cause:** `.env`'s HATCHABOT_SECRET_KEY is not the key the credentials were stored with (replaced or retyped).
- **Fix:** put back the old key (an older set's secret-key.env may have it), or give the app its tokens and keys again, then back up. Older releases did not check, and pruned older sets.
- **Fixed in:** `v2.191.0` (HB-1228).
- **Code:** `scripts/backup-volumes.sh` — the key check after "secret-key.env"

### .env, or its HATCHABOT_SECRET_KEY line, is gone and the database is still there
- **Symptom:** Hatchabot does not start and says `HATCHABOT_SECRET_KEY is not set`, or `hatchabot doctor` says `.env is missing` or `.env has no HATCHABOT_SECRET_KEY`. After a new key was made, no agent's bot, AI source or sign-in works.
- **Check:** `data/hatchabot.sqlite` is there. Each backup set saved the key of its day, in `~/hatchabot-backups/<date>/secret-key.env`.
- **Cause:** the key in `.env` is the only thing that reads the credentials in the database. The doctor, the start's error, `setup-host.sh` and `install-service.sh` all led to a new key, without saying that it loses every one of them.
- **Fix:** do not make a new key. Put back the line of the newest set made before the key was lost (one made after a new key has the new one), in the install's folder: with a `.env`, `{ echo; cat ~/hatchabot-backups/<date>/secret-key.env; } >> .env && ./scripts/restart.sh`; with none, `HATCHABOT_SETUP_ENV="$(cat ~/hatchabot-backups/<date>/secret-key.env)" ./scripts/setup-host.sh`. This works after a new key was made too: the last line of a name wins. After upgrading, `hatchabot doctor` names the set whose key reads the database and prints the command, and the setup scripts stop before they write a new key. With no set that has it, the credentials have to be entered again; `HATCHABOT_SETUP_NEW_KEY=1 ./scripts/setup-host.sh` then makes a new key on purpose.
- **Fixed in:** `v2.212.0` (HB-2190).
- **Code:** `src/orchestrator/backups/lostKey.ts` — `lostKey`, `lostKeySteps`; `scripts/lost-key.ts`; `scripts/setup-host.sh`

### The machine line keeps saying a backup is a day old while backups are late
- **Symptom:** the home screen's machine line keeps saying `💾 Backup <date> (1d ago)`, with no late warning and no Alert, for days, though no backup has been made since.
- **Check:** the page cannot read the machine just now (Settings → Backups shows an error, or the server's log shows `/v1/backups` failing), and the date shown is older than the "ago" says.
- **Cause:** after a failed read the line keeps what the last good read said, and kept the backup's age and warning as they were then: they were never worked out again, and nothing said the reading was old.
- **Fix:** upgrade: a part kept from an earlier read says `from the last good read, <when>`, on the line and in its Alert, and a kept backup ages, so a late one is warned of. Then find why the read fails (`hatchabot doctor`). Before upgrading, reload the page: a line with nothing kept shows what is read now.
- **Fixed in:** `v2.193.0` (HB-1304).
- **Code:** `web/app/spend.js` — `v2LoadMachine`, `v2BackupOf`, `v2KeptSince`, `v2PaintMachine`, `v2MachineAlerts`

### A backup set says "incomplete (the run did not finish)" though it finished
- **Symptom:** Settings → Backups marks a set `⚠ incomplete (the run did not finish)` though the run ended, for example with `✗ … captured, but the saved key decrypts none of the backed-up secrets` or with every runner asleep.
- **Check:** the set's `backup-status.json` has a `finishedAt` and no `failedVolumes`.
- **Cause:** every incomplete set with no failed volume was said to be unfinished.
- **Fix:** upgrade: an incomplete set says why: agents failed, volumes left out because their runner did not answer, the run ended with a problem, or the run did not finish. For the reason of a run that ended with a problem, read the backup service's log, or press Back up now, which shows the run's last line.
- **Fixed in:** `v2.193.0` (HB-1451).
- **Code:** `web/app/backups.js` — `loadBackups`

### hatchabot doctor still lists backup sets "kept only for volumes no agent here has had" after the database was restored
- **Symptom:** after you restore a database by hand, hatchabot doctor still warns that backup sets are kept past HATCHABOT_BACKUP_KEEP_DAYS only for volumes no agent here has had. It names volumes of agents the restored database knows, and tells you to restore a database or remove the sets.
- **Check:** the agents those volumes belong to are in the restored database (in the app, or as deleted agents), and no nightly backup has run since the restore.
- **Cause:** doctor read that list from the record of the last nightly backup, which was written before the restore. Only the next run writes a new one.
- **Fix:** before upgrading, nothing needs doing: the next nightly backup (or Back up now) writes a new record, and the sets go by age as usual. After upgrading, doctor leaves out the sets, and the volumes, that the database names now. A record written by an older release has no such list at all, so doctor lists nothing until the next nightly run writes one.
- **Fixed in:** `v2.193.0` (HB-1433).
- **Code:** `src/doctor.ts` — `registryVolumes`, `keptUnlistedSets`, `backupFacts`

### A nightly backup keeps an agent's copy taken while a rebuild or an app update was changing its files
- **Symptom:** a restore from a nightly set brings back an agent whose files are a mix of before and after (workspace files missing or from two states), yet the set is complete. On the night of that set, a rebuild, setup, app update or roll back, Archive, or move to another machine of that agent started while the backup was copying it, and was left held for your choice (Hatchabot restarted during it, or it could not be put right after a restart).
- **Check:** the agent's timeline shows the change starting during that night's backup and held after it. The backup's log has a ✓ line for the agent's volume that night.
- **Cause:** after each archive, the backup asks whether a change that replaces the agent's files began or moved on during the copy. It always caught a held restore, snapshot restore, import or workspace adopt, whose hold leaves the files half replaced. It skipped every other held change, those whose hold leaves the files whole, even one that ran during the copy. Only a held move to another Hatchabot should be skipped: that move is asked about again every ten minutes.
- **Fix:** before upgrading, restore that agent from an older set, or from the next night's. After upgrading, such a copy is left out, and the next backup takes the volume. Only a held move to another Hatchabot is still not a reason to leave it out.
- **Fixed in:** `v2.193.0` (HB-1206).
- **Code:** `scripts/backup-volumes.sh` — `replacing`

### Restore drills leave a killed drill's container and volume behind for good
- **Symptom:** containers and volumes from a restore drill that was killed (a reboot, kill -9) days ago are still there, and later drills never remove them. On a machine shared by installs, they may be another install's.
- **Check:** `docker ps -a --filter label=hatchabot.restore-drill` and `docker volume ls --filter label=hatchabot.restore-drill` list them. The process number in their names (hatchabot-restore-drill-PID-N) is alive, but `ps -o lstart=,comm= -p PID` shows another program, started later.
- **Cause:** each drill first removes what a killed drill left behind, but it judged that drill only by whether its process number was alive. Once the system gave that number to another program, the leftovers were kept as if the drill still ran.
- **Fix:** before upgrading, remove them once no drill is running: `docker rm -f NAME`, then `docker volume rm NAME`. After upgrading, a drill labels what it makes with when it started, and a later drill removes what a killed one left: at once when its process number is free, and three hours after that drill began when another program has the number since. Leftovers from an older drill, without those labels, are still judged by the process number alone.
- **Fixed in:** `v2.193.0` (HB-1373).
- **Code:** `scripts/restore-drill.sh` — `drill_gone`, `proc_start`, `MADE_LABELS`

### Recovery readiness says "its archive failed" for an agent that was being restored, imported or moved during the backup
- **Symptom:** Settings → Backups → Recovery readiness says an agent was left out of recent backups because `its archive failed`, its table says `failed`, the Backups list marks the set `⚠ incomplete (1 agent failed)`, and `hatchabot doctor` says `Last backup set … is incomplete (1 volume failed)`, though nothing failed.
- **Check:** that backup's output (`journalctl --user -u hatchabot-backup`, or what "Back up now" printed) has `✗ <volume>: its agent is in the middle of <a restore, an import, a move…>, which replaces its files — not in this set (the next backup takes it)`.
- **Cause:** a volume left out on purpose while its files were being replaced was counted only among the failed volumes in the set's `backup-status.json`, so every reader called it a failed archive.
- **Fix:** nothing to repair: the next backup takes that agent. After upgrading, sets made from then on name such volumes apart (`replacing`, kept among the failed volumes too for older readers): readiness says `its files were being replaced (a restore, an import or a move): the next backup takes it`, its table `files being replaced`, the Backups list `(N left out while their files were replaced)`, and `hatchabot doctor` `Last backup set … is incomplete (N left out while their files were replaced)` with `Nothing to repair: the next backup takes it` when no volume failed; none is counted as failed. Sets made before still read as before.
- **Fixed in:** `v2.193.0` (HB-1205).
- **Code:** `scripts/backup-volumes.sh` — `replacing_list`, `write_status`; `src/orchestrator/backups/backupFiles.ts` — `readSetStatus`; `src/orchestrator/backups/recoveryReadiness.ts` — `LeftOut`; `web/app/backups.js` — `loadReadiness`; `src/doctor.ts` — `backupFacts`, `doctorReport`

### After a restore, the Hatchabot agent has two weekly token reviews
- **Symptom:** after restoring the Hatchabot agent from a backup (Restore, or Finish or Put back on a held restore), its Tasks page lists two weekly reviews: the one you renamed by hand, and a new "Weekly token review" made at its first build after the restore. Or the review's prompt is an older wording, from the backup, although a newer release has another.
- **Check:** the new "Weekly token review" was made at the first rebuild or start after the restore (its creation time in the Tasks page); the other one is the review you renamed, with the same Monday 09:00 schedule. For the wording: the task's prompt is not the one a fresh agent's review has.
- **Cause:** a restore marks the review's record by when it was made against when the backup was made. One recorded after the backup was dropped, and the next build looked for the task by its name only; a task can be recorded after the backup and still be in it (a build records a review it finds by its name), and one renamed since was not found, so a second one was made. A record with no task id, from before the backup, was only marked as up to date, so the backup's wording stayed.
- **Fix:** delete one of the two in the Tasks page (keep yours); nothing comes back. Since v2.193.0 the build after a restore looks for the review by its id first, then by its name, rewords it in place and keeps the name you gave it (only a task still under the name before v2.120, "Weekly model review", is renamed), and makes one only when neither is there. A task of your own named "Weekly token review" can be taken for Hatchabot's after a restore, and gets its prompt (it keeps its name): when the review's task id was never recorded, or when the review was recorded after the backup was made and its id is not in the backup. Give yours another name. Outside a restore, a review whose task id was never recorded is not looked for, and a new release's wording does not reach it (as before).
- **Fixed in:** `v2.193.0`
- **Code:** `src/store/store.ts` — `matchManagedCronsToCopy`, `managedCron`; `src/orchestrator/usage/modelReview.ts` — `syncModelReviewCron`

### Restoring another account's agent starts, then the CLI reports 404 or the page stops showing progress
- **Check:** the signed-in account owns the machine and another account owns the agent. The restore request returned 202, then reading the operation returned 404. The agent owner can check its progress on the agent's page. If the restore was refused before it started, check whether the agent has a runtime and whether it is running, stopped or failed.
- **Cause:** the CLI and page tried to follow an operation that only the agent owner can read. A refusal could quote the agent owner's held operation, and a completed restore could name former members.
- **Fix:** check the existing operation with the agent owner before retrying a restore. After upgrading, a running restore reports its start. If the restore is held, the agent owner must choose a recovery action in Alerts. The CLI exits unsuccessfully for a known hold. If a nightly backup is running, retry once it finishes. If the selected backup lacks the agent, choose a set that includes it. If the archive is unreadable, check that Hatchabot can read the archive or choose another set. This refusal happens before an operation starts. If the agent has no runtime yet, finish provisioning before retrying. For a state refusal, retry once the agent is running, stopped or failed. The agent owner receives progress, recovery choices and details of restored access.
- **Fixed in:** `v2.204.0` (HB-1696)
- **Code:** `src/api/data/backupRoutes.ts` — `registerBackupRoutes`; `src/api/agentChecks.ts` — `operationRefuses`; `web/app/backups.js` — `restoreFromBackup`; `src/cli.ts` — `startedOperation`

### A custom restore-drill script sees the previous schedule

- **Check:** Compare the schedule shown in Settings with the value of `HATCHABOT_DRILL_EVERY` the custom script receives after a schedule change.
- **Cause:** The schedule changed immediately in the running service. The child process inherited the value the service had started with.
- **Fix:** Update to the fixed release. Each new drill receives the service's current settings, including changes and clears made since startup.
- **Fixed in:** `v2.204.0` (HB-1650).
- **Code:** `src/orchestrator/backups/drills.ts` — `startDrill`, `src/config/liveSettings.ts` — `serviceEnvironment`.

### Download copy proceeds after switching agents during second-factor confirmation

- **Symptom:** the browser saves a copy of the agent previously shown in Advanced and that agent stops.
- **Check:** Download copy was confirmed for the first agent and the sheet changed before the second-factor question was answered.
- **Cause:** the earlier download could retry after the account's shared question completed.
- **Fix:** on affected versions, cancel the second-factor question before switching agents. If a copy finished, its filename identifies the downloaded agent. Keep the private copy secure.
- **Fixed in:** `v2.205.0` (HB-1671).
- **Code:** `web/app/templates.js` — `downloadAgent`; `web/app/signin.js` — `sfFetch`.

### A SQL restore marks an agent’s export history uncertain
- **Check:** On the restored database before its first start, compare `PRAGMA user_version` with the step numbers in `schema_steps`. A SQL dump can restore every step while the header reads zero.
- **Cause:** Startup used the header to decide which backfills to run again.
- **Fix:** Start the restored dump with the fixed release. If the schema contains later migration columns but the ledger is empty, startup refuses before replaying any backfill. For an empty ledger, a ledger gap or a structural mismatch, restore a complete dump or database backup. If the ledger extends past this release, startup leaves the header alone and opens the database only when every step past this release is recorded as additive. A required safety copy is taken before the header is repaired. If an earlier start already changed the rows, restore the original dump again first.
- **Fixed in:** `v2.208.0` (HB-1871).
- **Code:** `src/store/schemaVersion.ts` — `effectiveSchemaVersion`; `src/store/store.ts`

### A complete SQL dump is refused for a missing channels_kind_account_ci index
- **Check:** The error names `channels_kind_account_ci`. On the restored database, run `SELECT kind, account_id FROM channels GROUP BY kind, account_id COLLATE NOCASE HAVING count(*) > 1`.
- **Cause:** An older installation could skip this unique index when channel accounts differed only in case. Recovery expected the index from a fresh database.
- **Fix:** If the query finds a collision, start the complete dump with the fixed release. It preserves both channel records. If the query finds none, restore a complete backup.
- **Fixed in:** `v2.208.0` (HB-1871).
- **Code:** `src/store/schemaVersion.ts` — `effectiveSchemaVersion`.

### Files created after the backup survive a manual restore
- **Check:** Compare the archive listing with the restored volume, including hidden directories.
- **Cause:** The older manual procedure extracted over the existing tree.
- **Fix:** Stop the agent, stage the archive in a fresh volume, and keep the verified rollback volume until the restored files are checked. Follow step 3 of “Restoring from backup” in the README.
- **Fixed in:** `v2.208.0` (HB-1898).
- **Code:** `README.md`; `src/providers/localDockerProvider.ts` — `importState`

### A scheduled drill passes but an agent has no drilled backup
- **Check:** Check the set date and the volumes in the drill record. The agent may only appear in an older set.
- **Cause:** The scheduled drill chooses the newest set for this install marked complete or without a run record. It skips unreadable or invalid records. It checks the database, saved key and archives there, and attempts volume restores within its time limit.
- **Fix:** Run the drill against the dated set that contains the agent, or back up the agent again and drill that set.
- **Fixed in:** `v2.208.0` (HB-1899).
- **Code:** `scripts/restore-drill.sh`; `src/config/envCatalog.ts`

### Restoring a snapshot from before the first setup layer leaves later file fields
- **Check:** After restoring, compare the setup fields for SOUL.md and AGENTS.md with the ones present when you took the snapshot.
- **Cause:** Older snapshots with no setup layer omitted the file field list.
- **Fix:** Take new snapshots with the fixed release to preserve the field list, including an empty list. Earlier releases still read such snapshots as having no setup layer. For older snapshots, check the file fields manually. Environment and data-source fields retain their current definitions.
- **Fixed in:** `v2.208.0` (HB-1197).
- **Code:** `src/orchestrator/files/snapshots.ts` — `captureSnapshot`, `restoreParamLayer`

### A nightly backup says complete with a failed agent’s volume missing
- **Check:** Check whether Docker has the other local agents’ volumes. Compare the missing agent’s volume with the captured list in backup-status.json.
- **Cause:** An unrelated FAILED reason, such as an interrupted rebuild, used to exempt the missing volume from the individual hold. The backup then treated it as a failed first setup.
- **Fix:** Upgrade and allow reconciliation to run. Restore the missing volume from its original Docker or a known good backup, then run another backup. The backup can recognize the loss from the copied registry before the first sweep. An individual hold keeps the newest copy while ordinary pruning continues. Returning the volume restores the agent’s earlier failure reason.
- **Fixed in:** `v2.208.0` (HB-1743).
- **Code:** `src/orchestrator/coordination/dockerHold.ts` — `liveForHold`; `src/orchestrator/lifecycle/reconcile.ts` — `sweepDockerHolds`; `scripts/backup-volumes.sh`

### Doctor and Settings disagree on the newest backup
- **Check:** Inspect the dated folders. Look for hatchabot.sqlite or agentclaw.sqlite and check whether the service account can list each folder.
- **Cause:** The app used to count folders without a registry and silently skip unreadable ones. Doctor accepted unrelated SQLite files.
- **Fix:** Check the permissions on the dates named in Settings → Backups or by doctor. A registry, run record or volume archive identifies a set. A missing registry prevents a database restore, but the agent’s whole archive is still a restore choice.
- **Fixed in:** `v2.208.0` (HB-1351).
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `backupDirectories`; `src/doctor.ts` — `backupFacts`; `web/app/backups.js` — `loadBackups`

### Snapshot history shows too few bytes
- **Check:** Compare the listed size with the UTF-8 size of the saved file contents. Accented letters and emoji can show the difference.
- **Cause:** The history added JavaScript string lengths.
- **Fix:** Upgrade to see the corrected sizes for existing snapshots.
- **Fixed in:** `v2.209.0` (HB-1873).
- **Code:** `src/store/store.ts` — `listSnapshots`

### Restore asks to retry while checking a Telegram bot
- **Check:** Look at the restore response. “Telegram did not answer” indicates the token could not be checked.
- **Cause:** Older releases returned HTTP 400 for both an outage and a rejected token.
- **Fix:** Retry the same archive after Telegram recovers. Updated releases return 503 during the outage and 400 when Telegram rejects the token.
- **Fixed in:** `v2.209.0` (HB-1876).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `importAgent`; `src/api/data/transferRoutes.ts`

### A complete older SQL dump is refused for a missing table
- **Check:** The dump has a complete ledger through step 149, but startup asks for a member access or adopt route table introduced later.
- **Cause:** Recovery compared the dump with the current list of bootstrap tables.
- **Fix:** Start the original complete dump with the fixed release.
- **Fixed in:** `v2.209.0` (HB-1871).
- **Code:** `src/store/schemaVersion.ts` — `effectiveSchemaVersion`.

### An agent restored by hand from an old volume backup starts as if new

- **Symptom:** after README's manual volume restore ("Restoring from backup", step 3), the agent starts with no memory or settings, and its volume has `agents/` and `openclaw.json` at its top, beside `.openclaw`.
- **Check:** list the backup with `tar tzf <volume>.tgz | head`: an archive from before the home layout has `agents/` and `openclaw.json` at its top, not under `.openclaw/`.
- **Cause:** the manual steps extracted every archive at the volume's top. The app's own restore puts an old-layout archive under `.openclaw` and marks it moved; a current agent's start does not move it.
- **Fix:** restore it again with the current README steps, which detect the layout as the app does, or restore it from the app. By hand: move the archive's top entries into `.openclaw/` and create the empty file `.openclaw/.agentclaw-home-v2`, with the agent stopped.
- **Fixed in:** `v2.210.0` (HB-1917).
- **Code:** `README.md`; `src/providers/localDockerProvider.ts` — `.agentclaw-home-v2`

### Restore refused: "A rebuild of this agent is not over yet"

- **Symptom:** restoring an agent from a backup set answers "A rebuild of this agent is not over yet. Restore it once that is done." (code `rebuild_waiting`), or restoring a snapshot answers "A rebuild of this agent is not over yet. Restore the snapshot once that is done.", and nothing is stopped or changed.
- **Check:** its tile reads "Waiting its turn to rebuild", or another rebuild in the fleet is holding the queue, or the agent's Activity shows a rebuild queued before Hatchabot restarted that a budget's pause holds back (its row in `operations`, kind `rebuild`, still `queued`).
- **Cause:** a rebuild carries a change that only a new container picks up. Before the fix a restore could begin under it: the restore stopped the agent, the rebuild was called off at its turn and owed to the next start, the restore's re-apply of current settings cleared that, and a restore undone after that put back the volume from before with nothing owed, so the change was lost. A snapshot restore of a running agent made the rebuild call itself off with nothing owed at all. A rebuild queued before a restart and held by a budget pause has no worker until the pause settles, only its record, and the first check looked at the workers alone.
- **Fix:** wait for the rebuild, then restore it. One held by a budget pause runs once the pause settles (the next budget pass), or ask for it again from the agent's page. A rebuild asked for while a restore runs is refused as before.
- **Fixed in:** `v2.211.0` (HB-0489).
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `restoreAgentFromBackup`, `rebuildWaiting`; `src/orchestrator/backups/backupSets.ts` — `rebuildPending`; `src/orchestrator/backups/agentSnapshots.ts` — `restore`, `rebuildPending`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `rebuildPending`, `kickRebuild`, `stoppedWhileQueued`

### A stop after a backup or restore drill ran out of time waits its whole ten seconds

- **Symptom:** a backup or a restore drill was stopped at its time limit (its summary says it "took longer than" its limit "and was stopped"), and a later stop or upgrade of Hatchabot took ten seconds, with `shutdown deadline reached` under `drain` in the service log. Or Hatchabot was stopped during a backup or a drill, and the stop took ten seconds the same way.
- **Check:** `ps` shows a process from that run still alive, one its script started that keeps its output open (a `tar` or `docker` on a disk that hangs).
- **Cause:** a run ended at its hard limit was recorded, but kept its place in the stop's drain, and its stop, until its output closed, which a process still holding it open never let happen. A run the stop itself killed waited for its output to close to record how it ended, so the store closed with it still running.
- **Fix:** kill that process by its PID. After upgrading, a run ended at its hard limit lets go of both as it is recorded, and a run the stop killed is recorded as stopped before the store closes if its output has not closed by then.
- **Fixed in:** `v2.211.0` (HB-1698).
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `scriptDeadline`, `startBackup`; `src/orchestrator/backups/drills.ts` — `startDrill`

### A restore drill is dated the day before the backup it checked
- **Check:** the machine Hatchabot runs on keeps a zone east of UTC (Australia, Japan, India…), and Settings → Backups says "Last drill 2026-12-27 on the 2026-12-28 backup".
- **Cause:** the drill's date was UTC's, while a backup is named by that machine's day. The drill is right.
- **Fix:** nothing to mend: upgrade. A drill now has that machine's day too, wherever the page is open. The page's other dates that were cut the same way (an account's consent, an image's build) are the day where you are.
- **Fixed in:** `v2.212.0` (HB-2196).
- **Code:** `src/orchestrator/backups/drills.ts` — `drillDay`; `web/app/core.js` — `localDay`

### An agent's Restore… offers only 14 backups, though more nights are kept

- **Symptom:** an agent's settings → Advanced → Recovery → **Restore…** lists its 14 newest backups and says nothing of older ones, though `HATCHABOT_BACKUP_KEEP_DAYS` keeps more nights than that.
- **Check:** Settings → Backups lists more dates than the agent's **Restore…** does.
- **Cause:** the list was cut at 14 sets, however many were kept.
- **Fix:** upgrade: **Restore…** offers every night this install kept, the newest 14 first and the others under **Show N older**. Before that, restore from Settings → Backups, which lists every set with the agents in it. Sets made by another install, or under an earlier key, still only fill the list up to 14: Settings → Backups has them all.
- **Fixed in:** `v2.212.0` (HB-2214).
- **Code:** `src/orchestrator/backups/recoveryReadiness.ts` — `computeReadiness`; `web/app/backups.js` — `v2PaintRecovery`, `v2RecoveryOlder`

### All of Hatchabot hangs while the backup folder is on a NAS that is asleep or off

- **Symptom:** soon after somebody opens Hatchabot, every page, web chat and agent stops for as long as the NAS (or external disk) takes to wake; while it is off, Hatchabot may not answer at all, and a restart helps only until a page is opened again.
- **Check:** `HATCHABOT_BACKUP_DIR` in the service's `.env` is on a NAS or an external disk, and `time ls` of that folder on the machine takes as long, or does not come back.
- **Cause:** each open home screen looks at the backup folder once a minute, and Hatchabot read it with calls that let nothing else run until the folder answered.
- **Fix:** upgrade: only what is said of backups waits. When the folder has not answered for 15 seconds, Settings → Backups says so, and the home screen keeps the newest backup it knew of. Before that, wake or reconnect the NAS, or keep the backups in a folder on the machine. Still open: a restore from a set, **Delete set** and the end of a restore drill read the folder the old way.
- **Fixed in:** `v2.212.0` (HB-2215).
- **Code:** `src/orchestrator/backups/backupFolder.ts` — `backupFolder`, `BackupFolderSilentError`; `src/orchestrator/backups/backupFiles.ts` — `FolderReads`, `listBackups`; `src/orchestrator/backups/restoreDrills.ts` — `readiness`, `drillSweep`
