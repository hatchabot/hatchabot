# Troubleshooting: Agents, builds and rebuilds (part 2 of 2)

Covers: making, starting, stopping, sleeping and rebuilding an agent, its health and Checks, its core files, and its tile on the home screen.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file. This area is in 2 parts: [part 1](agents-builds-and-rebuilds-1.md), part 2.

### Security → Agent exposure says an agent can "send email as" an account that has only Calendar
- **Check:** the agent's Google account was connected without Gmail (Settings → Connections lists its services); the Security tab still lists "send email as …" under "can", and counts it as a powerful capability.
- **Cause:** the check looked only at the "block sending" switch, not at whether the connection holds Gmail.
- **Fix:** upgrade. Sending mail is listed only for a connection with Gmail and sending not blocked.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/health/posture.ts` — `computePosture`

### A removed repo source still pulls or pushes
- **Check:** after removing a repo source, the agent still has `~/.openclaw/.ssh/<repo>_deploy`, or the trail shows `datasource.key_left`.
- **Cause:** the source's record was deleted first; if taking the key off the volume (or out of the secret store) then failed, nothing retried it.
- **Fix:** upgrade; the removal is recorded and retried at the agent's next start, wake or rebuild until the key is gone. Also delete the deploy key on the repo's host (its settings → Deploy keys): a copy outside Hatchabot stays trusted until then.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/gitDataSources.ts` — `scrubRemovedDataSources`; `src/api/data/appRoutes.ts` — `/v1/agents/:id/data-sources/:dsId`; `src/orchestrator/apps/dataSources.ts` — `addDataSourceRemoval`

### A repo never clones: "The repo rejected this agent's deploy key", though the key is on the repo and Test passes
- **Check:** the source's card keeps the message after every rebuild, its trail shows `datasource.git_sync_failed` with "Permission denied (publickey)", yet **Test** on the row says the repo answered. In the agent's console: `ssh-keygen -y -f ~/.openclaw/.ssh/<repo>_deploy | ssh-keygen -lf -` and `ssh-keygen -lf ~/.openclaw/.ssh/<repo>_deploy.pub` give different fingerprints (`ssh-keygen -lf` on the key itself reads the .pub, so it shows the wrong one).
- **Cause:** a `<repo>_deploy.pub` (or `-cert.pub`) left beside the key, from a key made there before. ssh offers the key in the .pub file, not the one given with `-i`, so the host never sees the stored key. Test passes because it writes the key to a fresh folder.
- **Fix:** upgrade and rebuild: each sync removes the .pub and -cert.pub beside the key. Before upgrading: in the agent's console, `mv ~/.openclaw/.ssh/<repo>_deploy.pub ~/<repo>_deploy.pub.old`, then rebuild.
- **Fixed in:** `v2.167.0`
- **Code:** `src/orchestrator/apps/gitSource.ts` — `buildGitSyncScript`, `probeGitSource`; `src/orchestrator/apps/gitDataSources.ts` — `syncGitDataSources`

### Deleting an agent fails: "Couldn't remove all of the agent's stored keys"
- **Check:** the agent shows FAILED with "Delete could not remove all of its stored keys — tap Delete again"; the server log says `secret delete failed during delete`.
- **Cause:** the secret store refused a delete (often a busy or locked database). Before v2.160.0 the failure was ignored, the agent was marked deleted, and its env values, deploy keys or call token stayed stored with nothing naming them.
- **Fix:** press Delete again. Keys an older version left behind are deleted at the next start of Hatchabot (`deleted orphaned agent secrets` in the log).
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/agents/lifecycleRoutes.ts` — `/v1/agents/:id`; `src/store/store.ts` — `sweepOrphanAgentSecrets`

### An agent's Health shows a new "core/doctor/security" finding after an upgrade
- **Check:** **❤️ Check health** (the agent's Overview, under Checks) lists a `core/doctor/security` finding at Config lint that mentions `gateway.auth.token` or `botToken`; `openclaw doctor --lint --json` in the agent's console shows it with its severity.
- **Cause:** before v2.160.0, Config lint hid every security finding that merely mentioned a token or "plaintext", whatever it said and however severe — only OpenClaw's by-design warning about tokens kept in openclaw.json was meant to be hidden (it is still counted as "known").
- **Fix:** read the finding and act on it: it is a real one (a token readable by others, sent over plain HTTP, and so on). Errors are never hidden.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/health/health.ts` — `MUTED`, `isMuted`, `doctorLint`

### Check all flags nearly every agent: "Gateway is only bound to loopback. Set gateway.publicOrigin …" and "Gateway bound to "auto" (0.0.0.0) (network-accessible)"
- **Check:** the alert says "Health check: N settings to fix" with these two lines, on every agent that has a console (agents without one bind loopback and do not get the second); Overview → Check health lists them as warnings from `core/doctor/node-hosting-preconditions` and `core/doctor/security`.
- **Cause:** OpenClaw's `doctor --lint` reports how Hatchabot runs every agent. The gateway binds "auto" inside the container, behind the agent's password or the console proxy's sign-in, and the machine publishes its port to itself only. The loopback line is OpenClaw's device pairing, which Hatchabot does not use (it says "loopback" even for "auto"). Before v2.167.0 Check all listed both; they are now counted as known, like the plaintext-config warning.
- **Fix:** nothing to change on the agents; do not follow OpenClaw's advice here (`gateway.bind=lan` or `loopback` breaks the console). Upgrade and run Check all again; until then, read past these two and look at what else Check health lists (the "…" is the rest). An error, an unauthenticated bind, or any other bind still shows.
- **Fixed in:** `v2.167.0`
- **Code:** `src/orchestrator/health/health.ts` — `isMuted`, `doctorLint`; `src/openclaw/configWriter.ts` — `buildConfigCommands`

### Check all, or one agent's health check, stops Hatchabot for everyone

- **Symptom:** **Check all**, or Check health on one agent, does not come to an end, and nobody else gets an answer from Hatchabot meanwhile, for seconds or for many minutes; its own process uses a full CPU core.
- **Check:** the version is `v2.160.0` to `v2.211.1`, and `openclaw doctor --lint --json` in that agent's container prints a `core/doctor/security` finding of thousands of characters that starts `Migrate them to SecretRefs with`.
- **Cause:** Hatchabot leaves out a warning every agent has. It compared each finding with that warning by a pattern whose time grew with the fourth power of the finding's length: 12,000 characters held the server for four seconds. OpenClaw's own text is about 140 characters; something in the agent's container answered in its place.
- **Fix:** upgrade: the comparison looks no further than the warning's own length and a little more, and any other finding is listed. Until then stop that agent before you use **Check all**, and look at what it installed or was told to run.
- **Fixed in:** `v2.212.0` (HB-2161).
- **Code:** `src/orchestrator/health/health.ts` — `doctorLint`, `isMuted`.

### An agent lost its conversations or its login after a file was uploaded into its folder
- **Check:** in Files, `.openclaw/agents/<agent>/agent` shows `openclaw-agent.sqlite` (or its `-wal`, `-shm`, `-journal`), `auth-profiles.json` or `auth-state.json` changed at the time someone uploaded a file of that name, just before the trouble began.
- **Cause:** uploads into the agent's own folder were allowed, and that folder also holds OpenClaw's live session database and its logins, so an upload under one of those names replaced them.
- **Fix:** upgrade: an upload under those names is refused there, even through a link that leads there. An agent already hit: restore its conversations from a backup (Backups → Restore), and sign its AI source in again if it says it needs a login.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/files/agentFiles.ts` — `RUNTIME_STATE_FILES`, `uploadAllowed`, `putArgv`

### After a restart, an agent shows "Setup was interrupted — tap Retry" although its container is running
- **Check:** `docker ps` lists its container, but the agent does not answer (its page → Overview → **Check health** says so); the event log has `reconcile.interrupted` with `unhealthy: true`.
- **Cause:** Hatchabot restarted during the agent's setup or rebuild, after its container started but before its gateway answered. Before v2.160.0 such an agent was marked running, with the rest of its setup never done.
- **Fix:** tap **Retry** (or Rebuild): it reuses the agent's volume and runs the setup again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/lifecycle/reconcile.ts` — `applyReconcileRule`

### After a restart, an agent shows "Setup was interrupted — tap Retry" (or "The rebuild was interrupted") although its container is running
- **Check:** `docker ps` lists its container, up or "Restarting"; the event log has `reconcile.interrupted` with `unhealthy: true`. The agent may even answer on its bot again by now.
- **Cause:** Hatchabot restarted during the agent's setup or rebuild, after its container started but while its gateway did not answer. It was judged on one look after the restart, and its container was left as it was. Before v2.160.0 such an agent was marked running, with the rest of its setup never done.
- **Fix:** upgrade: its gateway is waited for after the restart, a few minutes at most, and the setup or rebuild goes on once it answers. One that stays away is stopped, with the same words on its card. Then, or on an older version, tap **Retry** (or Rebuild): it reuses the agent's volume and runs the setup again.
- **Fixed in:** `v2.160.0`; the wait and the stop — `v2.212.0` (HB-2098).
- **Code:** `src/orchestrator/lifecycle/operationsResume.ts` — `resumeBackground`; `src/orchestrator/lifecycle/reconcile.ts` — `applyReconcileRule`

### An agent was rebuilt on its own in the middle of a reply
- **Check:** the event log has `rebuild.auto` for the agent while it was answering; its runner was slow or restarting around then (a session read failed).
- **Cause:** the automatic rebuild sweep took a failed read of the agent's conversations as "no recent activity", so an agent it could not read counted as idle.
- **Fix:** upgrade. Since v2.160.0 an unattended rebuild needs its conversations read and quiet for 10 minutes; one that cannot be read waits for a later sweep. `HATCHABOT_REBUILD_POLICY=manual` turns automatic rebuilds off.
- **Fixed in:** `v2.160.0`
- **Code:** `src/domain/rebuildPolicy.ts` — `pickAutoRebuilds`; `src/orchestrator/conversation/conversations.ts` — `activityEvidence`

### An agent answers nobody, and its tile says Ready
- **Symptom:** nobody gets an answer from an agent, in any chat app or its console, for hours; its tile says Ready and nothing is under Alerts.
- **Check:** `docker ps` shows its container up; its page → Overview → **Check health** says it didn't answer, and its Setup log has "its gateway is not answering".
- **Cause:** OpenClaw in the container hangs. Hatchabot looks every two minutes and found it, and wrote it in the Setup log only.
- **Fix:** Stop the agent, then Start it (its page → Overview → Checks); if that does not help, Rebuild it. Its Logs may say why. After upgrading, three looks in a row without an answer (about five minutes) are said: "Not answering since …" on its tile, a line under Alerts with what to do, and in what the Hatchabot agent reads for its morning check. It goes by itself once the agent answers.
- **Fixed in:** `v2.212.0` (HB-2147).
- **Code:** `src/orchestrator/lifecycle/reconcile.ts` — `noteGateway`, `notAnsweringSince`; `web/app/home.js` — `v2Status`; `web/app/operations.js` — `agentAttention`

### Idle agents are rebuilt in the evening, though the quiet hours are 3-5
- **Check:** `rebuild.auto` in an agent's event log at an hour when people use it; `HATCHABOT_TIMEZONE` is set, and is not the machine's own zone (`timedatectl`).
- **Cause:** the quiet hours were read by the machine's clock. On a server left on UTC, "3-5" is 22:00 to midnight in Toronto.
- **Fix:** upgrade: they are by the clocks of the agents' time zone, and Settings → Hosts → Automatic rebuilds names it. If you had set `HATCHABOT_REBUILD_QUIET_HOURS` to the machine's hours to get round this, write the household's again.
- **Fixed in:** `v2.212.0` (HB-2223).
- **Code:** `src/domain/rebuildPolicy.ts` — `inQuietHours`, `firstQuietAt`; `src/orchestrator/lifecycle/autoRebuilds.ts` — `rebuildSweep`

### An agent shows "healthy" but does not answer
- **Check:** in its console, `openclaw health --json` prints `{}` (or a bare `{"ts":…}`) with no `ok`, `eventLoop` or `channels`.
- **Cause:** a health answer with no report in it was counted as healthy, because nothing in it said otherwise.
- **Fix:** upgrade, then rebuild the agent if it still shows degraded. Since v2.160.0 healthy needs the gateway's own verdict or a report on its event loop or channels; an empty answer shows degraded, and one that is not an object shows unreachable.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/health/health.ts` — `agentHealth`

### An agent in a class will not start after a rebuild: its data was migrated for a newer OpenClaw than the class's image
- **Check:** the agent's rebuild fails on a 2026.7 image although it ran 2026.8 or newer before; its Overview shows a class with an image, and `docker inspect` of its old container names the newer image.
- **Cause:** assigning a class, or changing a class's image, pinned members without the check a direct image pin makes: 2026.7 cannot read a volume already migrated to 2026.8+. Clearing a class image also unpinned members before the rest of the edit was checked, so a member the edit then skipped lost its pin anyway.
- **Fix:** upgrade; pin the agent back to the image it ran (Overview → Runtime), or restore the copy downloaded before the move. Since v2.160.0 the class is refused for that agent ("cannot read it"), and a skipped member keeps its pin.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/lifecycle/classChanges.ts` — `applyClassToAgent`; `src/orchestrator/lifecycle/modelRuntime.ts` — `imagePinCheck`

### Bulk actions → Class gave the agents different classes, or cleared some
- **Check:** you applied a class to several agents and changed the class menu (or opened Bulk actions again) before it finished; agents later in the list have the other class, or none.
- **Cause:** the class was read from the menu again for each agent, and the menu stayed usable while Apply worked.
- **Fix:** apply the class again to the agents that got the wrong one. Since v2.168.0 the class is read once, when Apply is pressed, as the model and image already were.
- **Fixed in:** `v2.168.0`
- **Code:** `web/app/bulk.js` — `faApply`

### A class's memory cap says applied, but the container still has the old limit
- **Check:** `docker inspect -f '{{.HostConfig.Memory}}' <container>` differs from the agent's Overview memory cap, after setting, clearing or deleting a class with a memory cap (often while its runner was asleep).
- **Cause:** assigning a class swallowed a failed `docker update`, and deleting a class changed no container at all, so members kept the deleted class's cap and swap.
- **Fix:** rebuild the agent (or set its cap again). Since v2.160.0 assigning says the container kept its old limits, and deleting applies the limits that now hold and names any member it could not change.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/agents/classRoutes.ts` — `/v1/agents/:id/class`, `/v1/agent-classes/:id`

### Setting a class's memory cap again after "kept its old limits" says nothing was skipped, but the container still has the old limit
- **Check:** a class edit named a member under `skipped` (its machine did not answer); the same edit again lists no one, yet `docker inspect -f '{{.HostConfig.Memory}}' <container>` still shows the old cap.
- **Cause:** the class saved the new cap before applying it, so the repeat saw no change and did not touch the containers.
- **Fix:** upgrade, then set the cap again: a class edit that names the cap or swap applies it to every member that takes it from the class. The limits check also puts it right within its next pass.
- **Fixed in:** `v2.162.0`
- **Code:** `src/api/agents/classRoutes.ts` — `/v1/agent-classes/:id`


### After changing an agent's model, source or image, it keeps its old class's memory cap
- **Check:** the change said the agent left its class (`classDetached`), but `docker inspect -f '{{.HostConfig.Memory}}' <container>` still shows the class's cap, while its Overview shows the machine's default or its own.
- **Cause:** a change that drops the class by itself left the container on the class's memory cap and swap until a rebuild. Taking the class away by hand applied the new limits.
- **Fix:** upgrade: when the class it left sets a memory cap or a swap allowance, the limits that now apply (its own or the machine's default, whatever its old class says by then) go on the container at once (a class with neither leaves the container alone), or, when a rebuild is under way ("Switch these agents" with a rebuild), on the container it makes. A container that refuses them is said: the app names the agent after a model change, "Switch these agents", "Move agents here", "Migrate all" and a source's new default, and the manager's `set_model` receipt says it too (`memoryPending`), a refused model included; its timeline has `memory.limits_kept` with the container's own reason, the same from every class path (leaving, joining, a class edited or deleted). An agent with both a cap and a swap allowance of its own is left alone: its limits never came from the class, so there is nothing to put on and no warning. In "Switch these agents", "Migrate all" and a source's new default, each agent's limits go on in its own turn, all at once rather than one after another, so a runner asleep does not make a batch wait for each in turn. Setting the agent's own cap or swap goes through the same step: when its machine is gone or not answering (a runner asleep), the value is kept as its own and that is said the same way (the app: "kept for its next start"); when its machine answers but the value does not go on (docker refuses it, a cap below what it uses now, or any other error there), the change answers an error and nothing is stored, so no later rebuild puts it on. A save of both whose swap allowance is refused after the cap went on stores neither, and puts the container back on the limits it had: an agent's settings saved together are stored all at once (HB-0570). Until then, rebuild the agent or set its memory cap.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/sources/aiSources.ts` — `switchAgentToSource`, `limitsSaid`; `src/orchestrator/lifecycle/classChanges.ts` — `detachClassIfDrifted`; `src/orchestrator/lifecycle/memoryLimits.ts` — `limitsAfterDetach`, `applyCurrentLimits`, `setMemoryCap`, `setSwapAllowance`; `web/app/sources.js` — `leftClassKeptLimits`, `applyModelToSelected`; `web/app/operations.js` — `saveMemoryCap`, `saveSwapAllowance`; `src/mgmt/apiClient.ts` — `setModel`

### An agent sizes its jobs to its old memory cap after a class changed it
- **Check:** the agent's AGENTS.md "Memory budget" section names a cap other than the one on its Overview, after it was put in a class, taken out of one (by hand, or by a change of its model or source, one agent or many, or a source's new default), or its class's cap was changed or the class deleted.
- **Cause:** a class applied the new cap to the container but did not tell the agent; setting its own cap did.
- **Fix:** upgrade: a running agent whose cap a class moved has its Memory budget section rewritten, and nothing else, without holding up a Rebuild or a model change asked for meanwhile; a save of AGENTS.md made while it works is kept, and the budget is written into the saved file (staged beside it only in the turn a save takes, never left waiting there), every byte outside the section as it was, one that is not UTF-8 included. Written for a change of its cap while it runs, the section says the cap it has now, and that `HATCHABOT_MEMORY_CAP` in its environment keeps the value from its container's last start until a rebuild; a section that already says its cap, in either wording, is left as it is, by this and by other updates of AGENTS.md, and one that does not is written in those live words by any update made while it runs (only a fresh start or a rebuild writes "also in the environment"). One stopped or asleep when its cap changed is told once Start, or a wake, has it up. It is told only when the new limits went on its container, its own cap set by hand included: a cap stored while its container kept the old one (a runner asleep) is not told as its budget. Each agent is told on its own: one busy at the time (a backup, a move) once it is free, for up to 30 minutes (past that, `memory.budget_not_told` in its timeline, and the next change of its cap tells it; one asked while it waited is not dropped), one being rebuilt once the rebuild is done, one waiting to switch source now (the budget is its container's). One that could not be told (its machine gone) has `memory.budget_not_told` in its timeline, and the next change of its cap tells it. Until then, rebuild it, or set and clear its own cap.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/files/coreFileTurns.ts` — `withAgentsMdTurn`; `src/orchestrator/lifecycle/classChanges.ts` — `detachClassIfDrifted`; `src/orchestrator/lifecycle/memoryLimits.ts` — `tellMemoryBudget`, `limitsTold`, `capMovedFrom`; `src/orchestrator/coordination/busy.ts` — `busyDone`; `src/orchestrator/files/agentsMd.ts` — `syncMemoryBudget`, `syncDataSourceDocs`; `src/orchestrator/files/snapshots.ts` — `writeFileInAgent`; `src/domain/memoryCap.ts` — `memoryBudgetSection`; `src/orchestrator/lifecycle/power.ts` — `startStopped`


### A file or folder downloaded from Files is short, or its `.tar.gz` will not open ("unexpected end of file")
- **Check:** the download is smaller than the size Files lists, and the service log shows the agent's machine or Docker failing at that time.
- **Cause:** the copy out of the agent's volume could fail part-way (the machine went to sleep, Docker stopped, a read error), and the download still ended as if it were complete.
- **Fix:** upgrade: a copy that fails now breaks off the download, so the browser reports it as failed instead of saving a short file. Download it again once the machine answers.
- **Fixed in:** `v2.160.0`
- **Code:** `src/providers/localDockerProvider.ts` — `streamFromVolume`

### `hatchabot get <agent> .` fails instead of saving the agent's home folder
- **Check:** the path given was `.`, `/`, `./` or began with `./` (`./notes/`), and the error came from the file download ("That is a folder" or "No such file or folder").
- **Cause:** the CLI looked for an entry literally named "." in the folder listing, found none, and asked for a single file, where the server reads `.` as the home folder.
- **Fix:** upgrade; `.` and `/` download the whole home folder as `<agent>.tar.gz`, and `./` parts are dropped as the server drops them. On an older version, give the folder's name without `./`, or download the home folder from the agent's Files tab.
- **Fixed in:** `v2.171.0`
- **Code:** `src/cli.ts` — `'get'`; `src/orchestrator/files/agentFiles.ts` — `cleanRelPath`

### An earlier copy of a file was lost when `hatchabot get` or `hatchabot backup` failed part-way
- **Check:** the command ended with an error (a dropped connection, the agent's machine went to sleep, Ctrl-C), and the file named by `--out` that was there before is now short or empty.
- **Cause:** the download was written straight over the destination, which was emptied before the first byte arrived.
- **Fix:** upgrade; a download goes to a hidden `.<name>.<random>.part` file beside the destination and replaces it only once complete, so a failed one leaves the earlier copy as it was. Use a writable destination folder. Since HB-1926 the CLI refuses a folder where it cannot stage an atomic replacement before requesting the download. A pipe or device receives the archive after the CLI finishes staging it on its temporary disk. A `.part` file left by a killed command can be deleted.
- **Fixed in:** `v2.171.0`
- **Code:** `src/cli.ts` — `saveTarget`

### A download from Files never starts or never finishes, and the browser just waits
- **Check:** the download shows no progress for minutes; the agent's machine is a runner that went to sleep or lost its connection, or `docker ps` shows a `<prefix>-fs-…` container that stays up.
- **Cause:** a download had no deadline: a Docker daemon or runner that stopped sending, without ending the copy, held the download (and its container) for as long as the browser waited.
- **Fix:** upgrade: a download that receives nothing from Docker for two minutes is broken off, the browser reports it as failed, and its container is removed. A slow download that keeps moving, or a slow browser, is not cut off. Try again once the machine answers.
- **Fixed in:** `v2.162.0` (#217)
- **Code:** `src/providers/localDockerProvider.ts` — `streamFromVolume`, `STREAM_STALL_MS`

### An upload whose name starts or ends with a space replaced a different file
- **Check:** the file you uploaded was named with a leading or trailing space (` notes.md`), and the agent's `notes.md` now holds its content.
- **Cause:** the upload trimmed the spaces from the name, so it landed on the file without them.
- **Fix:** upgrade: the name is kept exactly as given. Restore the overwritten file from a backup if it mattered.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/files/agentFiles.ts` — `cleanFileName`


### A picture with a long file name opens as text in Files
- **Check:** the file's name is over 120 characters; a shorter copy of it opens as a picture.
- **Cause:** the name was cut to 120 characters before its type was read from it, so the `.png` (or `.jpg`, `.pdf`) was cut off and the file was sent as text.
- **Fix:** upgrade: the cut keeps the extension. Or rename the file shorter.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/files/agentFiles.ts` — `downloadName`, `inlineType`

### Files: a folder will not open ("Invalid time value"), though the ones around it do
- **Check:** in a terminal, `docker run --rm -v <agent volume>:/v alpine ls -la --time-style=+%s /v/<folder>` shows a file with a time far in the past or future.
- **Cause:** one file's modified time was outside what the app could show, and that failed the whole folder's listing.
- **Fix:** upgrade: that file is listed with no time. To clear it, `touch` the file inside the agent.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/files/agentFiles.ts` — `parseListing`

### Files shows a folder's contents under another folder's name
- **Check:** you clicked through folders quickly (or the agent's machine is slow to answer); the path at the top and the files listed do not belong together.
- **Cause:** a slow read of the folder you left came back after the one you opened and was drawn over it.
- **Fix:** upgrade: only the folder opened last is drawn. Click the folder again to redraw it.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/sheet.js` — `v2LoadFiles`

### Files offers no Upload in a folder such as `.openclaw-notes`
- **Check:** the folder's name starts with `.openclaw` but is not `.openclaw` itself.
- **Cause:** the page held back uploads in every folder whose name began `.openclaw`, though only OpenClaw's own `.openclaw` folder is off limits (the server allowed it).
- **Fix:** upgrade. On an older version, upload from the folder above and move the file in from the agent.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/sheet.js` — `v2LoadFiles`; `src/orchestrator/files/agentFiles.ts` — `uploadAllowed`

### An upload failed, but Files only says "N of M uploaded"
- **Check:** fewer files arrived than you chose, and no reason was shown.
- **Cause:** each failed file's reason was shown for a moment, then replaced by the count when the folder was drawn again.
- **Fix:** upgrade: the count and each failed file's reason stay under the folder. Common reasons: over the size limit (`HATCHABOT_FILE_MAX_MB`), a name that is OpenClaw's live state, or the machine not answering.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/sheet.js` — `v2UploadFiles`

### Looking inside an archived agent shows "No readable files", an empty MEMORY.md, or "No conversation found on the volume"
- **Check:** the agent's machine or Docker was not answering at the time (`hatchabot doctor`; a runner asleep), or the volume is damaged; after the upgrade the same view says "Couldn't read the agent's stored files…".
- **Cause:** a read of the volume that failed was shown as an agent with no files, an empty file or no chat history.
- **Fix:** upgrade, so a failed read says so; then try again once the machine answers. Nothing is lost: the files were never read, not gone.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/diagnostics/inspect.ts` — `InspectReadError`, `readInspectableFile`, `listInspectableFiles`

### Looking inside an archived agent whose volume is gone shows an agent with no files, and an empty volume appears
- **Check:** `docker volume inspect <agent's volume>` said "no such volume" before you looked, and an empty volume of that name exists after.
- **Cause:** the read-only look mounted the volume by name, and Docker makes a volume that is not there, empty. The view then showed no files instead of saying they were gone.
- **Fix:** upgrade; a read-only look asks for the volume first and says "This agent's stored files are not on its machine: its volume is gone." If you need its files, restore it from the archive, which makes a new, empty volume, then restore it from a backup set. Remove an empty volume made this way with `docker volume rm`.
- **Fixed in:** `v2.171.0`
- **Code:** `src/providers/localDockerProvider.ts` — `execShellOnVolume`; `src/orchestrator/diagnostics/inspect.ts` — `InspectReadError`

### Looking inside an archived agent: Chat history says "No conversation found on the volume", or shows a background task instead of the chat
- **Check:** the agent ran OpenClaw 2026.9 or newer (its chat is in `agents/<slug>/agent/openclaw-agent.sqlite` on the volume, and Data → History finds it); or its `sessions/sessions.json` names a main conversation other than the biggest `.jsonl` file there.
- **Cause:** the viewer read only the 2026.7 `.jsonl` files, took the biggest one (often a scheduled task's) rather than the main conversation, and showed a folder it could not read as no history.
- **Fix:** upgrade: the viewer reads the main conversation (`agent:<slug>:main`) from the agent's database, else the one `sessions.json` names, and says when the store cannot be read ("Couldn't read the agent's chat history:" with the part and the reason, such as a damaged database or `EACCES`). A main conversation that a reset emptied just before archiving is said to be empty ("Its main conversation is empty"), never shown as another one. Until then, Data → History downloads the whole chat.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/diagnostics/inspect.ts` — `readTranscript`, `TRANSCRIPT_TAIL_SCRIPT`

### A large file shown when looking inside an archived agent ends in "�"
- **Check:** the file is marked "truncated — too large to show in full" and holds accented letters, other scripts or emoji.
- **Cause:** the size cut fell inside a character, and its first bytes were shown as a replacement character.
- **Fix:** upgrade: the cut now ends before that character. The file on the volume was never changed.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/diagnostics/inspect.ts` — `utf8Prefix`

### A command run with `--force=false` went ahead without asking
- **Check:** the command line had `--force=false` (or another on/off flag with `=value`); a destructive command such as delete or kick skipped its y/N question.
- **Cause:** the CLI read `--force` as `--yes` before looking at its value, so any `--force=…` meant "don't ask".
- **Fix:** upgrade: on/off flags with a value are now refused ("--force takes no value"). To be asked, leave the flag out.
- **Fixed in:** `v2.160.0` (#85)
- **Code:** `src/cli.ts` — `parseArgs`

### An agent was put to sleep in the middle of a conversation
- **Check:** `HATCHABOT_HIBERNATE_AFTER` is set; the timeline has `agent.hibernated` shortly after a message; the agent's container was slow or restarting then.
- **Cause:** when its conversations could not be read, the idle check took the agent's record time instead, often days old, and judged it idle.
- **Fix:** upgrade: an agent whose activity cannot be read stays up until it can be.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `hibernateBlocker`; `src/orchestrator/conversation/unread.ts` — `sessionsReadShell`

### A sleeping agent did not wake for a Telegram message sent just as it went to sleep, or after many messages
- **Check:** the message is waiting (the agent answers it once started); it was sent in the seconds the agent was going to sleep (`agent.hibernated` on the timeline), or a hundred or more messages were waiting.
- **Cause:** the messages waiting right after the stop were all taken as ones the agent had already handled, including one sent after the stop. And Telegram hands back a hundred waiting messages at a time, oldest first: with that many left from bedtime, newer ones were never seen.
- **Fix:** upgrade: only messages sent before bedtime count as handled, and a full hundred waiting wakes the agent. Starting it, or sending another message, wakes it on older releases.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `hibernateAgent`, `telegramHasMail`

### A sleeping agent no longer wakes for messages after its bot token was replaced
- **Check:** the timeline has `hibernate.token_refused` from before the new token was saved; messages wait but the agent stays asleep until restarted.
- **Cause:** once Telegram refused the old token, the wake check left that bot alone until the service restarted, even with a new token in its place.
- **Fix:** upgrade: a new token is tried again at once. On older releases restart the service or start the agent.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `refusedTokens`

### "Put to sleep" put an agent to sleep though it has scheduled tasks
- **Check:** the agent's tasks are on (Schedule tab); it was put to sleep by hand (Bulk actions → Put to sleep) while its tasks could not be read.
- **Cause:** an unreadable task list was taken as "no tasks", so the tasks then missed their runs while it slept.
- **Fix:** upgrade: putting it to sleep is refused with "Couldn't read its scheduled tasks just now" until the list can be read. Wake the agent so its tasks run.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id/hibernate'`

### A task added just as the agent went to sleep never ran
- **Check:** the agent is asleep (its tile says so, or `hatchabot events <agent>` has `agent.hibernated`) and its Schedule tab has a task switched on that was added within a few seconds before that; the task's runs list is empty since.
- **Cause:** putting it to sleep (by hand or after its quiet period) read the task list before taking the agent's lock, so a task added during that read was accepted and the agent was stopped with the older, empty list.
- **Fix:** upgrade; the list is read again under the lock that adding a task takes, so the task is either refused ("Another operation is already running", try again) or keeps the agent awake. Wake the agent so its task runs.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `hibernateAgent`, `NoLongerSleepy`; `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id/hibernate'`

### A sleeping agent did not wake for the first message after the service restarted
- **Check:** the service restarted within seconds of `agent.hibernated` on the timeline; the first Telegram message sent after that waits unanswered until another message comes or the agent is started.
- **Cause:** a restart between the stop and the reading of what was already waiting left a placeholder mark. The next wake check took everything waiting then, including messages sent after bedtime, as already handled.
- **Fix:** upgrade: the mark is recovered by the time the agent went to sleep, so a message sent after it wakes the agent. On older releases send another message or start the agent.
- **Fixed in:** `v2.162.0`
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `telegramHasMail`, `markBefore`

### A sleeping agent answers on its old build after a change that needs a rebuild
- **Check:** the agent's tile shows a required rebuild, the machine's sleep time (`HATCHABOT_HIBERNATE_AFTER`) is 10 minutes or less, and the timeline shows `agent.hibernated` and wakes but no rebuild.
- **Cause:** a wake starts an agent as it is, and the machine's own rebuilds only rebuild running agents idle for 10 minutes; with a short sleep time the agent fell asleep again first, every time.
- **Fix:** upgrade: an agent waiting for a required rebuild is not put to sleep until the rebuild has run (unless rebuilds are set to manual, where nothing would rebuild it). Before that, press Rebuild on the agent.
- **Fixed in:** `v2.169.0`
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `idleBlocker`, `requiredRebuildDue`; `src/orchestrator/lifecycle/hibernation.ts` — `hibernateDeps`

### An agent set to "Never sleep" was put to sleep anyway
- **Check:** `agent.hibernated` on the timeline, by the idle sweep (`quiet for … min`), seconds after its sleep setting was changed to never.
- **Cause:** the idle sweep read the setting before it read the agent's activity and tasks, and stopped it without looking again. Until v2.171.0 the look again came before the stop's own last reads (its tasks, its activity), so a change saved during those still lost.
- **Fix:** upgrade: the setting is judged again in the same moment as the stop. Start the agent; it stays up.
- **Fixed in:** `v2.162.0`; `v2.171.0` for a change saved during the stop's last reads
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `hibernateAgent`, `settledBlocker`

### ✨ Ideas in the icon dialog never offers the icon you have in mind
- **Check:** the ideas are only 🤖, or nothing like what you want, or there are none on any agent, every time, even though the AI works elsewhere. The note under them says which: none of your sources can make ideas; the management AI didn't answer (the call failed: it was busy, out of its limit, or could not be reached); or the management AI answered but no ideas could be read from its answer. Before the fix, that last one also read "didn't answer". On the machine, `journalctl --user -u hatchabot --since "-1 day" | grep "icon ideas"` gives the AI's error, or for a reply with no ideas `"error":"its answer held no emoji"` and the reply's shape, never its text: `length`, `bracket` (it held a `[`), `entries` (how many could be read), `toolShaped`, `cutOff`, and `stopReason` where the source gives one. `grep "agent icons"` gives the same for the home screen's automatic picks, which fall back to the keyword table per agent.
- **Cause:** the ideas came from the AI's reading of the name alone, with no way to say what you wanted; when the AI didn't answer, the keyword table stood in, and it knew no seasonal or everyday words ("Holiday list" matched nothing). A reply that held usable ideas could also be lost: the parser read from the first `[` to the last `]` as one piece of JSON, so a stray bracket, a trailing comma or a cut-off reply gave nothing, and on a Claude plan's source (a setup token or the machine's login) the prompt also told the model about calling tools and replying in plain prose, which goes against "JSON only", and a reply shaped like a tool call came back empty.
- **Fix:** upgrade, then type what it should show ("a birthday cake") in **What should it show?** and press ✨ (or Enter); that box came in `v2.170.0`. Any emoji can also be pasted straight into the Emoji box. Since the fix the parser reads a reply's entries one by one, from any array in it, and a source with no tools gets no tool protocol. If the note still says no ideas could be read, the log line's shape says what came back: `cutOff` means the reply was too long for its limit (the source's own stop reason says so; with no stop reason, an array ran out at the end of the text); a short `length` with no `bracket` means something other than the ideas came back, so try another model for the source under ⚙ Settings → AI.
- **Fixed in:** `v2.172.0`
- **Code:** `src/orchestrator/homeScreen/agentIcons.ts` — `suggestIcons`, `pickIcons`, `parseIdeas`, `replyArrays`, `replyShape`, `keywordIcon`; `src/api/ops/cliChatModel.ts` — `completeViaCli`; `src/api/ops/mgmtLlm.ts` — `iconCompleterFor`; `web/app/start.js` — `v2IconAskIdeas`

### Two of your agents have the same name, and the command line says the name "matches more than one"
- **Check:** the app lists two agents of yours with one name (case aside); one was renamed to it, with a memory change in the same save, at about the time the other was renamed to it or made.
- **Cause:** the rename checked for the name before it waited on the memory change, and another rename, or a new agent, passed the same check during that wait.
- **Fix:** rename one of them. Since the fix a name being given to one agent is held until that save answers, and a second rename to it, or a new agent with it, is refused.
- **Fixed in:** `v2.171.0`
- **Code:** `src/api/agents/lifecycleRoutes.ts` — the `'/v1/agents/:id'` patch route, `holdOnce`; `src/orchestrator/lifecycle/agentEdits.ts` — `holdName`

### After a restart during a rebuild, the agent runs but its repo, rebuild hook or waiting scheduled tasks are missing
- **Check:** the rebuild's operation says "it was running again, so it is marked running"; the agent's Data tab shows a repo never synced, or Tasks lacks a task its template promised, and the timeline has no `runtime.rebuilt` for it.
- **Cause:** a rebuild cut off after its new container came up was marked done on the container's health alone, so the steps after health (repos, connections, docs, context cap, rebuild hook, memory index, waiting tasks) never ran.
- **Fix:** Rebuild the agent. Since the fix the recovery runs those steps first and then marks it running ("the rest of its rebuild ran again").
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/lifecycle/operationsResume.ts` — `resumeBackground`; `src/orchestrator/provisioning/rebuild.ts` — `finishRebuild`, `finishInterruptedRebuild`

### "Try again" on a held setup or rebuild always says "It is busy with this already"
- **Check:** Alerts shows the agent's setup or rebuild held with "Putting it right after a restart failed", its container is up and healthy (`docker ps`), and every Try again answers "It is busy with this already — wait a moment."
- **Cause:** Try again runs under the agent's busy flag, and the restart rule for a setup (and a rebuild) whose container is up took that flag a second time, so it refused itself.
- **Fix:** Retry the setup, or Rebuild the agent, from its page. Since the fix Try again settles it.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/lifecycle/operationsResume.ts` — `recoverOperation`, `resumeBackground`; `src/orchestrator/provisioning/setup.ts` — `runProvisionSteps`; `src/orchestrator/provisioning/rebuild.ts` — `finishInterruptedRebuild`

### A folder in the Data tab says "is a file, not a folder" when tested
- **Check:** **Test** on the folder (the agent's Data tab) answers "… is a file, not a folder"; the path it names is a single file.
- **Cause:** adding a folder checked only that the path existed, so a file's path was saved as a folder.
- **Fix:** remove it and add the folder the file is in. Since the fix a file's path is refused when it is added.
- **Fixed in:** `v2.171.0`
- **Code:** `src/api/data/appRoutes.ts` — `'/v1/agents/:id/data-sources'`

### A git data source removed while it was syncing still has its deploy key on the agent, though removing it said the key was taken off
- **Check:** the repo source was removed while its sync was running (just after it was added, a Rebuild or a start); removing it answered that the key was taken off, and `data_source_removals` in the store is empty, yet in the agent `ls ~/.openclaw/.ssh/<mount>_deploy` finds the key and the clone can still pull.
- **Cause:** the sync had read the deploy key before the removal and wrote it to the volume after the removal had scrubbed it, and nothing was left to retry the scrub.
- **Fix:** upgrade. A sync and a removal of one agent's repos now take turns, and a sync writes a key only for a source still there. For a key left by this, add the repo again and remove it once more (or in the agent, `rm -f ~/.openclaw/.ssh/<mount>_deploy*`), and delete the deploy key on the git host as the page says.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/apps/gitDataSources.ts` — `inGitAccessTurn`, `syncGitDataSources`, `scrubRemovedDataSources`

### An agent that fails again stays under Fine, or the Hatchabot agent's tile says Ready with its safety settings changed
- **Check:** the agent was earlier **Clear**ed from Alerts for the same kind of thing. Its page shows "Cleared from Alerts" with **Show again**, while the failure, the waiting step or the changed safety settings are new.
- **Cause:** the Clear was stored by kind (`failed`, `pending`, `opsDrift`, `restart:1`), and nothing removed it when the thing ended, so the next one of that kind counted as already cleared.
- **Fix:** upgrade: a Clear now ends with what it cleared. A failure ends when the agent leaves that state or fails anew, a waiting step when it is done, and restarts, memory hits and changed safety settings when a new container is made. On a release before this, or for a Clear left from one, press **Show again**.
- **Fixed in:** `v2.173.0`
- **Code:** `src/store/store.ts` — `dropAttentionAckKeys`; `src/orchestrator/provisioning/runtimeSpec.ts` — `recordApplied`; `web/app/operations.js` — `attentionCleared`, `attentionFingerprint`

### An agent needs a rebuild again, or its repo stopped syncing again, and it is not under Alerts
- **Check:** the agent was **Clear**ed from Alerts earlier for the same thing, which was over in between: it was rebuilt, or the repo synced. Its page says "Cleared from Alerts" with **Show again**, and names the rebuild or the repo that is new.
- **Cause:** as in the entry above, the Clear was stored by kind ("the fleet default image was rebuilt…", the repo's name), and neither a rebuild nor a sync that worked ended it.
- **Fix:** upgrade: a new container now ends the Clear of a rebuild, and a repo that syncs again, or begins to fail, ends the Clear of its trouble. A rebuild that did not cure what it was for shows it once more; Clear it again if you know about it. On a release before this, or for a Clear left from one, press **Show again** (for a rebuild, the agent's next rebuild ends it too).
- **Fixed in:** `v2.212.0` (HB-0473).
- **Code:** `src/orchestrator/provisioning/runtimeSpec.ts` — `recordApplied`; `src/store/store.ts` — `setDataSourceSync`, `dropAttentionAckKeys`; `web/app/operations.js` — `agentAttention`, `attentionCleared`

### Archive said "its bot is back in the pool", and the pool does not have it
- **Check:** the agent had a copy downloaded and stood stopped since (Settings → Messaging → Telegram → Bot pool does not list its bot). Or it never had a bot: it was web-only.
- **Cause:** the dialog and the message after were fixed words. A bot is left to a downloaded copy, which may be talking on it, instead of being parked.
- **Fix:** nothing to repair: the bot was not lost, it is the copy's. To use it here anyway, **Add to pool** with its token (Settings → Messaging → Telegram). Upgrade for words that say which happened.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/templates.js` — `archiveBotWords`, `confirmArchive`; `src/orchestrator/lifecycle/archive.ts` — `copyElsewhere`; `src/channels/leaveBot.ts` — `leaveBotToCopy`

### Report a problem about one agent stops Hatchabot for everyone

- **Symptom:** after **Report a problem** is sent on for one agent (or the Hatchabot agent is asked to look into it), the draft does not come, and nobody gets an answer from Hatchabot for seconds or longer; its own process uses a full CPU core.
- **Check:** the version is `v2.211.1` or older, and the last 60 lines of that agent's log hold very long ones: `docker logs --tail 60 <container> 2>&1 | awk '{ print length }' | sort -n | tail -3`.
- **Cause:** a report masks the agent's log before it shortens it, and three of the masks took time by the square of a line's length (a value of thousands of backticks, addresses whose bracket never closes, a line of escaped slashes): 60,000 characters took one to five seconds. Even an ordinary log of megabytes was masked whole.
- **Fix:** upgrade: each mask reads a line once, and only the newest 32,000 characters of the log, in whole lines, are masked at all. A line longer than that is left out, and the report says so: "(a line of 120000 characters left out)". Until then make the report without choosing the agent, and add the lines that matter by hand.
- **Fixed in:** `v2.212.0` (HB-2163, HB-2007).
- **Code:** `src/orchestrator/diagnostics/problemReports.ts` — `reportFacts`; `src/orchestrator/diagnostics/problemReport.ts` — `newestLines`, `maskPaths`; `src/domain/redact.ts` — `valueWrapping`.

### Report a problem: the newest lines of an agent's log, or why docker refused, are not in the draft

- **Symptom:** a report about an agent shows log lines from before the fault and ends in the middle of one; a line under "Recent failures" stops before the reason docker gave ("port is already allocated"); or the end of a long edit is gone, with nothing said.
- **Check:** the version is `v2.211.1` or older, and the "Agent log (last lines)" part ends with "…". The whole log: `docker logs --tail 60 <container>`.
- **Cause:** a report holds 6,000 characters of the log and kept the first ones, where the fault is mostly in the last; one long line pushed the rest out. Of a failure it kept the first 200 characters, a quarter of them the agent's own id. An edit is held to 60,000 characters, and its end went without a word.
- **Fix:** upgrade: the log's newest lines are kept, with "(12 older lines left out)" above them and a line past 1,000 characters shortened; a failure keeps its start and its end; failures past the newest fifteen are counted ("(3 more left out)"); an edit that is cut says so at its end. Until then paste the missing lines into the draft.
- **Fixed in:** `v2.212.0` (HB-2164).
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `buildReport`, `newestLines`; `src/orchestrator/diagnostics/problemReports.ts` — `reportFacts`, `edit`.

### Report a problem: a draft is gone from Drafts after pressing Open on GitHub
- **Check:** you pressed **Open on GitHub** and did not press Submit there (a closed tab, or not signed in to GitHub). The report is still on the server: the agent's link to it (`/#report=<id>`) opens it.
- **Cause:** opening the tab marked the report as sent, and the list showed only unsent ones. The page cannot see whether Submit was pressed.
- **Fix:** upgrade: an opened report stays in the list, marked "opened on GitHub", until you discard it.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/start.js` — `reportOpenIssue`, `reportLoadDrafts`

### Report a problem replaced text typed while it saved, or closed a draft opened meanwhile
- **Check:** in Report a problem, you kept typing while Copy, Save as a file or Open on GitHub was saving, and your last words disappeared. Or you pressed Discard and opened another draft before it finished, and that draft closed.
- **Cause:** when the save answered, its masked text replaced the fields as they were at that moment. The discard closed whichever draft was open when it finished.
- **Fix:** type the lost words again, or open the draft again from the list. Since the fix, a field typed in during the save keeps what you typed, and that is saved too (and masked) before Copy, the file or GitHub goes on. If you are still typing through that second save, nothing goes out, and a note asks you to press the button again. A discard closes the draft only if it is still the one shown; if you opened that same draft again while it was being discarded, it closes once it is gone, and is not drawn when its load comes.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/start.js` — `reportSaveEdits`, `reportDiscard`, `reportLoading`

### The Schedule tab still says "It is stopped — start it" after pressing Start
- **Check:** the bar shows the agent running; another tab and back shows the tasks.
- **Cause:** the agent page's tabs of edit sections (Personality, AI, Data, Telegram, Sharing, Schedule, Advanced) were drawn once for the state they opened in, and the poll repainted only the bar.
- **Fix:** upgrade: the tab redraws when the state changes. It waits while a field is in use, and while a control in the page's forms holds something other than what it held when it was filled or last saved, a setup field added or removed and a task being edited included, so an unsaved edit is not lost. Before `v2.178.0` a change that was saved (a Telegram token Connect used, or a setting that saves itself, such as the memory limit) held it too, until the page was closed; so did an edit left on another agent's page before this agent's Schedule tab was opened, a file in the Personality tab's editor that would not load, and a save answered after the page was closed and opened again. On an older release, change tab and back.
- **Fixed in:** `v2.173.0`; a saved change no longer holds it: `v2.178.0`
- **Code:** `web/app/sheet.js` — `v2RefreshSheet`, `v2SheetBaseline`, `v2SheetSaving`, `v2SheetUnsaved`, `v2RenderSheet`, `mountSheetForms`; `web/app/values.js` — `editParamsSaved`; `web/app/connections.js` — `loadEditFile`

### Planned: pressing Add clears the box and nothing appears
- **Check:** an agent you can see already has that name, in any capitalisation, including an archived one or one shared with you.
- **Cause:** a plan was deleted as "made" as soon as any visible agent carried its name, however old, and adding one never checked.
- **Fix:** upgrade: a name one of your own agents already uses, archived ones too, is refused with a message, and a plan goes only when your own agent of that name was made after it. On an older release, plan a different name.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/home.js` — `todoIsMade`, `addTodo`, `loadTodos`; `src/api/agents/homeScreenRoutes.ts` — `/v1/agent-todos`

### An archived agent dragged onto a group came back in its old group
- **Check:** you restored it by dragging it from Archived onto a group or the new-group strip, and it stands in the group it was in before, with no new group made.
- **Cause:** the drop restored it and stopped there, before the part that moves it.
- **Fix:** upgrade: it is restored, then moved to the group it was dropped on, and the strip makes the new group. On an older release, drag it once more now that it is back.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/templates.js` — `restoreAgent`; `web/app/home.js` — `v2DropTarget`

### Pin & rebuild or a bulk rebuild started an agent that had just stopped
- **Check:** the agent stopped or went to sleep moments before, and its Activity shows a rebuild right after, ending with it running. The page still showed it running when you pressed, or the question stayed open a while.
- **Cause:** the page checked its own last reading of the agent's state. The rebuild asked of the server was the kind that starts a stopped agent, as a Rebuild pressed by name does.
- **Fix:** upgrade: these rebuilds ask the server to leave a stopped agent down, and it takes the change at its next start. On an older release, stop it again; what it was to carry is already in place.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/operations.js` — `saveImagePin`; `web/app/bulk.js` — `faApply`; `web/app/panels.js` — `rebuildAll`; `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id/rebuild'`

### Apply values brought back an old description (persona) after a file was saved
- **Check:** the agent's description went back to an older one after Apply values, and you had changed the description while a SOUL.md or AGENTS.md save, a merge of a learning, a push of its master's definition, or Apply values itself was under way.
- **Cause:** each of those wrote the whole setup layer back as it had read it before its wait, which put the old description back into the layer; Apply values also rendered the description from the layer it read at the start. Apply values renders from the layer.
- **Fix:** set the description again. Since the fix, each writes only its own file into the layer, in one step, and Apply values renders the description from the layer as it is then. A description changed meanwhile that the new values would make too long is left as it is, and Apply values says so ("Values applied, but ⚠ …").
- **Fixed in:** `v2.178.0`
- **Code:** `src/store/store.ts` — `setAgentParamFile`; `src/api/data/fileRoutes.ts` — `'/v1/agents/:id/files/:name'` (PUT); `src/orchestrator/files/coreFiles.ts` — `save`; `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id'` (PATCH); `src/orchestrator/lifecycle/agentEdits.ts` — `setAgentParamFile`; `src/api/agents/definitionRoutes.ts` — `'/v1/agents/:id/params'`, `'/v1/agents/:id/push-definition'`; `src/api/chat/memoryRoutes.ts` — `'/v1/agents/:id/proposals/:pid/resolve'`; `src/orchestrator/memory/proposals.ts` — `merge`; `web/app/values.js` — `saveSetupValues`, `resetSetupValues`

### A snapshot holds a SOUL.md and an AGENTS.md that never went together
- **Check:** a named snapshot's files read as part old setup values and part new ones; it was taken while setup values were applied or a snapshot was restored.
- **Cause:** taking a snapshot reads the files one at a time and did not wait for an edit that writes several. Until 2.192.0 an adopt's re-point also rewrote SOUL.md, AGENTS.md and MEMORY.md one at a time, each in place, outside the agent's files turn, and the adopt's first snapshot was taken outside that turn too: a snapshot, template export or share during the re-point, or that first snapshot while setup values, a push or a restore wrote the files, could hold some files from before and some from after.
- **Fix:** take the snapshot again, and don't restore the mixed one. Since the fix, a snapshot taken by hand and a change that writes core files (setup values applied, a definition pushed to the agent, a snapshot restored, a file saved, a proposal merged into a master's playbook) take turns: each waits for the other to finish, and a snapshot after such a change holds its setup values and layer with its files. A snapshot that waited looks at the agent again: one archived, stopped or deleted meanwhile is refused in those words. The changes that waited do too: Apply values renders from the files, fields and values as they are when its turn comes (a SOUL.md saved meanwhile is kept, and a field a push added meanwhile keeps its value, a reset too: a reset puts back only the fields it showed), a pushed definition keeps the values a child was given meanwhile, and a restore of an agent moved meanwhile is refused ("It moved while this waited; restore again."). One that waits more than two minutes is refused ("Another change to its files is still running; try again when it ends.") and does not run later; a push works on four children at a time, waits for their turns until one deadline two minutes from its start, and reports a child it could not reach as not pushed; a child waiting for one of the four does not hold its files up meanwhile. A snapshot asked for during a change that replaces its files (a rebuild, a move, an archive, a restore, an app update or rollback), when they may be half replaced, is refused ("It is busy (a rebuild); take the snapshot when that ends.", or the change's own words) and takes nothing. Other work on the agent, such as a backup, a task switched on or an app install, does not hold a snapshot up. A change that replaces the files and begins while a snapshot taken by hand reads them (a Rebuild pressed then) goes ahead, and the snapshot is not stored ("A rebuild or restore started while the snapshot read its files; take it again."). One started again after a restart counts the same. A file saved while a snapshot reads waits for it, so the snapshot keeps each file with the layer it goes with.
- **Fixed in:** `v2.178.0`; the adopt's re-point and first snapshot in `v2.192.0` (HB-0629): they run in the agent's files turn, each file is replaced whole through a new file renamed over it, and an adopt whose snapshot can't get the turn in time is refused with nothing changed.
- **Code:** `src/orchestrator/files/coreFileTurns.ts` — `withCoreFilesTurn`, `freshRunning`; `src/api/data/fileRoutes.ts` — `'/v1/agents/:id/files/:name'` (PUT); `src/api/agents/definitionRoutes.ts` — `'/v1/agents/:id/params'`, `'/v1/agents/:id/push-definition'`; `src/api/chat/memoryRoutes.ts` — `'/v1/agents/:id/proposals/:pid/resolve'`; `src/orchestrator/memory/proposals.ts` — `merge`; `src/api/data/backupRoutes.ts` — `'/v1/agents/:id/snapshots'` (POST), `'/v1/agents/:id/snapshots/:snapId/restore'`; `src/orchestrator/backups/agentSnapshots.ts` — `take`, `restore`; `src/orchestrator/coordination/operations.ts` — `FILES_REPLACED_BY`, `noteFilesReplacing`, `filesReplacingCount`; `src/orchestrator/lifecycle/operationsResume.ts` — `runKind`; `src/orchestrator/files/snapshots.ts` — `captureSnapshot`; `src/orchestrator/transfer/adopts.ts` — `repointAdopted`, `snapshotBefore`

### A stopped agent connected to others still cannot consult them after Start
- **Check:** you connected agents to each other (the bulk Connect, or an agent's Sharing tab → Other agents it can ask, without its Rebuild), or deleted one it could consult, while it was stopped or asleep, and after you started it its icon still says it needs a rebuild for its peers.
- **Cause:** the page promised that a stopped agent picks the change up when it next starts, but nothing marked its next start as the rebuild that installs it.
- **Fix:** rebuild that agent. Since the fix, when you press Start it rebuilds any agent whose peers are not the ones it has installed, however they changed (connected or removed while it was stopped, a peer deleted, a change made during an operation); peers put back as they were mean a plain start. A sleeping agent is different, by design: it wakes for a message as it was, so the message is answered at once, and an agent a budget pause lets go of starts as it was too. It takes new peers at its next Start or Rebuild; until then its card says its peers changed, and the bulk Connect's answer names it as asleep. An agent deleted, or being deleted, while the bulk Connect works is not named at all.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/lifecycle/agentView.ts` — `peersNotInstalled`; `src/api/chat/consultRoutes.ts` — `'/v1/agent-peers/mesh'`, `'/v1/agents/:id/peers'`; `src/orchestrator/consult/peers.ts` — `mesh`; `src/store/store.ts` — `peersCsv`, `agentsWithPeersPending`; `src/orchestrator/lifecycle/power.ts` — `rebuildOwedAtStart`, `startStopped`

### A master's playbook has the same distilled learning twice
- **Check:** the master's AGENTS.md has two `<!-- distilled from … -->` blocks with the same text. The first merge failed with an error (its machine was slow, or its link dropped), and the merge was tried again.
- **Cause:** the write landed but its answer was lost, so the proposal went back to waiting, and the retry appended it again.
- **Fix:** delete the second block (Files, or ask the agent). Since the fix, each block carries its proposal's id, and a merge whose block is already there does not write it again.
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/chat/memoryRoutes.ts` — `'/v1/agents/:id/proposals/:pid/resolve'`; `src/orchestrator/memory/proposals.ts` — `merge`

### After "Merge + Push to children", a child still has the old playbook, or the message said "pushed to 0 child(ren)"
- **Check:** the child was stopped or asleep, or its files could not be written: **⬇ Push to children** on the master names it and says why.
- **Cause:** a push reaches running children only. The message after a merge gave the number of children it reached, and left out which ones it did not and why, or why none was tried (HB-2204).
- **Fix:** start the child, then press **⬇ Push to children** on the master: the merge itself is done. Since the fix the message after a merge names each child left out, with the reason, as that button does.
- **Fixed in:** `v2.212.0` (HB-2204).
- **Code:** `src/api/chat/memoryRoutes.ts` — `'/v1/agents/:id/proposals/:pid/resolve'`; `web/app/templates.js` — `resolveProposal`, `pushedTo`

### `hatchabot adopt` timed out or failed, and the agent it made is still there
- **Check:** `hatchabot list` shows the agent named in the failed adopt. The adopt ended with "still PROVISIONING after N min", or said the agent "was cleaned up".
- **Cause:** running out of `--timeout` ended the command before its clean-up, and a removal the server refused (the agent was still being set up, or the server was gone) was not checked: adopt said the agent was cleaned up anyway. Running adopt again then collided with it.
- **Fix:** upgrade: a timeout removes the half-made agent too, and a removal that fails is said, with the agent's id and `hatchabot delete <id> --yes`. On an older release, delete it yourself, then run adopt again.
- **Fixed in:** `v2.178.0`
- **Code:** `src/cli.ts` — `'adopt'`, `pollAgent`, `StillWaiting`

### `hatchabot archive` said "its bot is back in the pool", but the bot is not in the pool
- **Check:** the agent's bot was one you pasted, or a copy of the agent was downloaded while it was stopped; the pool (`hatchabot bots`, or Settings → Messaging → Telegram) does not list the bot.
- **Cause:** the CLI printed the same line after every archive, whatever happened to the bot: parking a pasted bot can fail, a bot can be left to a downloaded copy, and a web-only agent has none.
- **Fix:** upgrade the server and the CLI: the CLI prints what the server says happened ("its bot @… could not be put back in the pool; to use it again, paste its token into an agent"). Against an older server it still prints the old line.
- **Fixed in:** `v2.178.0`
- **Code:** `src/cli.ts` — `'archive'`, `archivedBotLine`

### Every new agent fails to start, and rebuilds fail too, after `HATCHABOT_GATEWAY_PORT_BASE` was set near 65535
- **Check:** `HATCHABOT_GATEWAY_PORT_BASE` in `.env` is close to 65535, or many agents have been made; `sqlite3 <database> "SELECT name, gateway_port FROM agents WHERE gateway_port > 65535"` lists agents.
- **Cause:** each agent's gateway port counted up from the highest one ever given, with no check against the top of the range, so a port past 65535 was saved, and kept even after the base was set lower.
- **Fix:** upgrade: ports stay from the base to 65535. Past the top, the first port from the base that no agent holds is taken (a deleted agent's is free again), and when none is left the error says so. A port past 65535 saved before is given again at the agent's next provision or rebuild. Set the base lower if the range is full.
- **Fixed in:** `v2.178.0`
- **Code:** `src/store/store.ts` — `ensureGatewayAccess`

### After Rebuild all, a stopped agent started on its old image
- **Check:** you pressed **Rebuild all** (Bulk actions) while an agent was stopped or asleep. Its note said it would be rebuilt when it next starts, but after Start it still ran the old image (Overview → Runtime) or the old OpenClaw version.
- **Cause:** Rebuild all sent rebuilds to running agents only. Nothing marked the stopped ones, so their next start reused the old container.
- **Fix:** press **Rebuild** on that agent (this starts it). Since the fix, Rebuild all, and Bulk actions → **Rebuild** the same way, asks the server to rebuild each stopped or sleeping agent that a rebuild would change when it next starts. That is the same rule as Bulk actions' **Needs rebuild** chip: the server's "Needs a rebuild" (an image older than the fleet default among its reasons), a model waiting for a rebuild, or peer changes waiting for one. The agent stays down until then, and the result counts these agents separately. One already current is left as it is; one pinned to an image it does not run yet is rebuilt by its start in any case. Rebuild all's result also counts a request that failed as failed, naming the first three agents with their reasons; only an agent busy or already being changed is counted as skipped. Bulk actions → **Rebuild** skips an agent never built (no container yet) or moved to another machine, as Rebuild all does, instead of sending it a rebuild, and counts one turned away as busy or already changing as skipped, as Rebuild all does.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/panels.js` — `rebuildAll`, `rebuildPlan`, `rebuildOrMark`, `rebuildChangesIt`, `reasonsSaid`; `web/app/bulk.js` — `faApply`; `src/api/agents/lifecycleRoutes.ts` — `stoppedWaits`

### Bulk actions said a model or class change was done, but the agent kept its old model
- **Check:** after Bulk actions → **Model** or **Class**, the result said "✓ N done", yet an agent's AI tab shows the old model, or it still answers on it.
- **Cause:** the result counted every saved change as done. The server's answer also says whether the running agent took the change. It may have refused it, left a model or memory limit pending, or need a rebuild for a source change. The page did not read that part.
- **Fix:** open the agent and choose the model again, or press **Rebuild**. Since the fix, the result counts what was applied, what waits for the next rebuild, and what was saved but not applied, naming every agent saved but not applied with its own reason; the failures' reasons, the first three, are above it. A class whose model applied while only the container's memory limits wait is counted as done, with a note that the limits come at the next rebuild.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/bulk.js` — `faApply`; `web/app/connections.js` — `switchModel`

### After switching agents, one showed another's image pin, folders, variables, model menu or update form, or an error was never shown
- **Check:** you started a change on agent A (its image list loading, a folder, repo or variable added or removed, a class set, its app updated, a rename, a web search test) and opened agent B before it finished. Then B's image menu showed A's pin, or B's folder or variable list showed A's, or B's model menu was redrawn for A, or B's page asked for a value for A's app, or B's settings header showed A's new name, or B's Test web search or a folder's Test showed A's result, or B's Telegram tab offered people to add who were A's. Or, back on A while B's image list loaded, A's image menu showed B's pin, and Pin & rebuild pinned it to A. Or a change on A failed while B's Overview, or no page, was open, and nothing said so.
- **Cause:** the answer for A was drawn into whichever agent's page was open when it came back. With A's folders in B's list, removing an old-style folder from B sent A's folder list to B. Opening B's Overview could leave A's model controls parked after a visit to A's Advanced tab. A late class reply used the parked controls to decide whether to redraw. An error was written under A's forms, which were out of sight.
- **Fix:** close the page and open the agent again. Check its folders (Knowledge), its variables (Advanced) and its image pin, and remove anything that is not its own; make again a change that may have failed. Version 2.178.0 showed late answers in a toast naming the agent. In the pane-per-opening sheet, leaving the pane cancels the pending request. Reopen the original pane to check whether the server had already saved the change.
- **Fixed in:** `v2.178.0` for the original cases; the class reply with parked controls is fixed in `v2.205.0`.
- **Code:** `web/app/connections.js` — `addDataSource`, `removeDataSource`, `removeEnvVar`, `checkDataSource`; `web/app/sheetstate.js` — `forAgent`, `agentPrefix`; `web/app/classes.js` — `assignClass`; `web/app/images.js` — `populateImagePicker`; `web/app/operations.js` — `saveImagePin`; `web/app/sheet.js` — `v2AppUpdate`; `web/app/panels.js` — `renameAgent`, `renderKnownPeople`, `addKnownPerson`; `web/app/keys.js` — `testAgentSearch`

### After saving setup fields or adding a variable, folder or repo, the agent's page kept saying something was unsaved
- **Check:** the agent's page held back its redraw after Start or Stop, as if an edit were unsaved, until you closed it. Before that, either you pressed Save fields on its Personality tab and closed and reopened the page before the save finished; or you typed a variable (Advanced), a folder or a repo address (Knowledge), closed and reopened the page, and then pressed Add.
- **Cause:** the setup fields' save marked the list it sent as saved, while the page showed the list the reopening filled in. An Add emptied its box, while the page still took the text kept from before the reopening as the box's filled value. Either way the page counted an edit that was not there.
- **Fix:** close the agent's page and open it again. Since the fix, a save answered after the forms were filled again leaves the new fill as the saved list, as every other save in the page does, and an Add takes its emptied box as filled.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/values.js` — `saveSetupFields`; `web/app/connections.js` — `prepareEdit`, `addEnvVar`, `addDataSource`, `addGitSource`; `web/app/sheet.js` — `v2SheetSaving`

### An image or memory setting chosen on Advanced was gone after looking at another tab
- **Check:** on an agent's Advanced tab you chose an image under Runtime and did not press Pin & rebuild, or chose a memory search engine, a memory cap or a swap allowance and did not press its Save. You opened another tab of the same agent and came back: the menu showed the saved value again, and leaving said nothing was unsaved.
- **Cause:** each time Advanced was drawn, the page filled these menus from the agent's saved values (and read the machine's images again).
- **Fix:** choose again and press Pin & rebuild, or Save. Switching tabs within the same agent keeps an unsaved choice. Returning to Advanced loads the available options and restores the choice. Opening another agent starts with its own saved settings.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/sheet.js` — `mountSheetForms`; `web/app/images.js` — `populateImagePicker`; `web/app/connections.js` — `prepareEdit`; `web/app/sheet.js` — `v2KeepsChoice`; `web/app/operations.js` — `fillMemoryCapRow`, `fillSwapRow`

### Saving an edited scheduled task after looking at another tab added it a second time
- **Check:** on an agent's Schedule tab you pressed **Edit** on a task, looked at another tab of the same agent (Overview, say), came back and pressed the button under the form: the list then held the old task and a new one with your change.
- **Cause:** drawing the Schedule tab again ended the edit, but left the task's details in the form, so the button was **Add task** again and made a new task from them.
- **Fix:** delete the extra task (or the old one). Since the fix, an edit under way stays one when the same agent's Schedule tab is drawn again, with its **Save changes** button and its "Editing" note, until you save or cancel it; opening another agent's Schedule tab, or closing the agent's page, ends it. Save sends only what you changed from what Edit put in the form, so a change made to the task elsewhere since (by the agent, or on another page) is not put back.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/panels.js` — `prepareCrons`, `cancelCronEdit`, `editCronJob`, `cronFormOf`, `fillCronForm`, `addCronJob`

### A Group chats choice on the Telegram tab was gone before pressing Save
- **Check:** on an agent's Telegram tab you changed **Group chats** (or picked a group or server under it) and had not pressed its **Save** yet. The agent started or stopped meanwhile, and the tab was drawn again with the saved choice.
- **Cause:** the page took every menu on that tab that acts on its own as one that saves itself, so a change in Group chats or the room picker did not count as unsaved, and the redraw after a state change went ahead over it.
- **Fix:** choose again and press Save. Since the fix, only a menu whose change saves it (Who can reach it, Rich messages, and the group, class, sleep, files limit and browser menus) is left out; a change in Group chats or the room picker counts as unsaved until Save, and the tab waits for it.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/sheet.js` — `v2SheetEdits`; `web/app/channels.js` — `v2LoadChans`; `web/index.html` — `data-saves`

### A value typed for one agent's environment variable, folder, repo or task was added to another
- **Check:** you typed a variable's name and value (or a folder path, a repo address, or a scheduled task) on one agent's page without pressing Add. Then you opened another agent and pressed Add there, and the value went to the second agent. Or a folder or repo was added to the second agent with write access, or as a public repo, chosen on the first agent's page. Or a setup field half-declared on the first agent (its key, label, type, default or options) was added to the second.
- **Cause:** those boxes, and the access and "public repo" choices beside them, kept what was set when the page switched agents.
- **Fix:** remove the variable, folder, repo, task or setup field from the second agent (Advanced → Environment, Data → Folders or Git repos, Schedule, or Personality → Setup fields), or set its access back to read-only there. Since the fix, those boxes are emptied, and the choices go back to read-only and not public, when another agent is opened.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/connections.js` — `prepareEdit`; `web/app/panels.js` — `prepareCrons`

### Runtime images still says "Building an image…" after the base build finished
- **Check:** Settings → Advanced → Runtime images says `Building an image for OpenClaw <version>…`, while Activity (or `GET /v1/runtime/build`) says that build has ended; the tab was drawn twice in a row while it ran (Settings opened on it, then again).
- **Cause:** each drawing of the tab reads the build again and stops the read before it, but a stopped read that answered last still wrote its line: an older "running" answer put "Building an image…" back over the newer one's "finished", and nothing read it again.
- **Fix:** close Settings and open it again: the tab reads the build afresh. Since the fix, a read answered once a newer one was asked draws nothing.
- **Fixed in:** —
- **Code:** `web/app/images.js` — `pollBaseBuild`; `web/app/core.js` — `poll`

### How a move, import or restore ended was said twice
- **Check:** the page was following one of your agents' operations (a move, an import, a restore, a revert, or a recovery's Try again), and the toast that says how it ended (`✅ <agent>: …`, or `⚠` or `⏸`) came, then came again a moment later; most often with several operations followed at once, on a slow machine or network, or when another operation was started or the list drawn again while the page was still reading them.
- **Cause:** the page reads each followed operation every 2 s, in rounds. A round cleared its timer as it began, so anything that asked for the next round while it was still reading (another operation started, the list drawn again) set a second timer: two rounds then ran at once, each read the same operations, and each said the same end.
- **Fix:** nothing to do: the operation ran once, and only its end was said twice. Since the fix, the followed operations are one poll whose next round starts 2 s after the last one ended, so each end is said once.
- **Fixed in:** —
- **Code:** `web/app/operations.js` — `v2FollowOp`, `v2WatchOps`, `v2OpTick`, `v2OpSchedule`, `v2OpPoll`; `web/app/core.js` — `poll`

### A secret-script execution corrupts otherwise valid Unicode output
- **Check:** the execution's stdout or stderr contains valid UTF-8 whose character bytes arrive in different chunks, but the returned text contains replacement characters.
- **Cause:** the Docker provider decoded each output chunk independently.
- **Fix:** use the stream's incremental UTF-8 decoder on stdout and stderr while preserving the existing execution timeout.
- **Fixed in:** `v2.188.1`
- **Code:** `src/providers/localDockerProvider.ts` — `execShell`. `src/providers/dockerClient.ts` — `DockerClient`, `run`.

### An earlier archived-agent read replaces the current inspector with an error
- **Check:** open one archived agent, then another before the first metadata request fails. The first error appears over the second agent's contents.
- **Cause:** the inspector guarded some successful reads but not late errors or a later opening of the same agent.
- **Fix:** bind metadata, file and conversation reads to the inspector opening that requested them; ignore obsolete results and errors.
- **Fixed in:** `v2.188.1`
- **Code:** `web/app/templates.js` — `openInspect`; `web/app/core.js` — `latest`

### An archived agent's old bot still answers, or two agents answer the same bot
- **Check:** the old runtime is running although its stored state said stopped when Archive was requested; its runner could not answer the stop request.
- **Cause:** Archive previously accepted an unknown runtime status for a stopped record and released its bot.
- **Fix:** upgrade and confirm the old runtime is down before reusing the bot. Archive now refuses unknown status and keeps the lease for retry.
- **Fixed in:** `v2.158.2` (#29)
- **Code:** `src/orchestrator/lifecycle/archive.ts` — `archiveAgent`; `src/orchestrator/coordination/quiesce.ts` — `stopAndConfirm`

### An agent with a long name on a runner with a long name never starts
- **Check:** the runner's `docker logs` for the container, or the agent's timeline, says the container could not start with an invalid or too-long hostname.
- **Cause:** the container's hostname is `<agent>.<host>`; two long names made it longer than Linux's 64 bytes.
- **Fix:** upgrade and Rebuild (the hostname is cut to 63 bytes, the agent's part first). Or rename the agent shorter.
- **Fixed in:** `v2.165.0`
- **Code:** `src/orchestrator/provisioning/runtimeSpec.ts` — `containerHostname`

### Health says healthy while the agent's Discord or Slack bot is offline
- **Check:** the bot shows as offline in Discord or Slack, but Check health says Responding.
- **Cause:** health checked only Telegram's connection.
- **Fix:** upgrade. A Discord or Slack bot that reports it is not connected now makes health degraded, with a "Discord connected — disconnected" row. Check the bot's token, then rebuild.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/health/health.ts` — `agentHealth`

### Health says "Config warnings: 20 findings" and lists only notes, though the check failed
- **Check:** Check health on the agent: `ok` is false and the warnings listed are all minor; `openclaw doctor --lint` in the agent lists more than 20 findings, an error among the later ones.
- **Cause:** only the first 20 findings were kept, in doctor's own order, so an error after 20 notes was dropped from the list and the count.
- **Fix:** upgrade. Errors are listed first, then warnings; the count is all of them, and "… and N more" says what isn't listed.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/health/health.ts` — `doctorLint`; `web/app/operations.js` — `v2HealthProblems`

### An agent went to sleep just after it answered
- **Check:** sleep (`HATCHABOT_HIBERNATE_AFTER`) is on. The agent's timeline shows `agent.hibernated` within seconds of a reply it sent, and its next message had to wake it.
- **Cause:** the idle sweep read the agent's activity, then its scheduled tasks; a conversation that finished in between was not seen, and under the lock only the settings were judged again.
- **Fix:** none needed; a message wakes it. Since the fix, its activity is read again just before the stop, and anything newer keeps it up.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `hibernateAgent`, `hibernateSweep`, `idleBlocker`

### An agent's volume went missing and it looked healthy with no memory, or a change "worked" on nothing
- **Check:** `docker volume inspect <container>-vol` says "no such volume", or was recreated recently with almost nothing in it. Since the fix, changing a stopped agent's model (or its class's), its file limit, adopting a workspace into it, admitting or removing someone, unlinking your Discord, or opening Files says "This agent's stored files are not on its machine: its volume is gone." (or the same in other words). Those changes used to say "try again, or Rebuild it", "Adopt again" or "is the machine it runs on awake?", none of which can work.
- **Cause:** `docker run -v` creates a volume that is not there. Writing to a stopped agent's volume, uploading, or downloading made an empty one, so the loss looked like an agent that had forgotten everything. Only read-only looks and copies asked first.
- **Fix:** upgrade, then find out why it went (a `docker volume prune`, a Docker reinstall, the agent recorded on the wrong machine). A rebuild makes a fresh, empty volume and seeds it. Removing a member, and unlinking your Discord from that agent, stays refused until the agent has its files back or is deleted, since another machine may still hold the allowlist. A restore from a backup is also refused while the volume is gone, because it has no way to go back; rebuild first, then restore.
- **Fixed in:** `v2.172.0`
- **Code:** `src/providers/localDockerProvider.ts` — `execShellOnVolume`, `writeToVolume`, `streamFromVolume`, `importWorkspace`; `src/orchestrator/members/members.ts` — `revokeMember`, `denyPairing`, `grantChannelAccess`; `src/orchestrator/transfer/adopt.ts` — `applyWorkspace`; `src/orchestrator/lifecycle/filesCap.ts` — `applyFilesCap`; `src/api/chat/channelRoutes.ts` — `'/v1/account/discord'`; `src/orchestrator/lifecycle/modelRuntime.ts` — `applyModelNow`

### A Files edit, a setting or an adopt fails with "an earlier copy is still writing to the agent's files"
- **Check:** `docker ps --filter label=hatchabot.oneshot --filter volume=<the agent's volume>` on its machine lists a one-shot still running, usually after a copy timed out, the service restarted mid-copy, or a runner's link dropped.
- **Cause:** a one-shot whose call had ended (a timeout, a restart) went on writing the agent's files. Before the fix, edits, config writes and an adopt's copy wrote alongside it, so the two could interleave; only a restore looked for one first.
- **Fix:** upgrade. A write now removes such a one-shot first. Only one Docker says writes there is removed: readers (the nightly backup, a copy being taken, a Download) are left alone, and so are this service's own writes under way. A one-shot Docker does not say how it mounts the volume is left alone too: when the look at the mounts fails or runs out of time, the write goes ahead as for a listing that failed (below, "how … mount its files could not be read"); when Docker answers without it, see "couldn't check what else is writing to its files" below. It looks the first time it writes to an agent after the service starts, and again only after a write there timed out, was cut off, or ended in an error with its one-shot still there (a dropped link to a runner exits 255), so most writes cost no extra docker call. When the one-shot cannot be removed, nothing is written and the message names it: wait a few minutes and try again, or remove it with `docker rm -f <name>`. When the list of containers cannot be read, the write goes ahead, the agent's activity says "the copies that might still be writing there could not be listed; written anyway", and writes there go ahead without asking for five minutes (or until a write there is given up), then ask again (said once until a listing works).
- **Fixed in:** `v2.178.0`
- **Code:** `src/providers/localDockerProvider.ts` — `#clearVolumeWriters`, `#everydayWrite`, `#runOneShot`, `#runStdin`, `#oneShotExit`, `#track`, `#gaveUpOn`, `#endedBadly`, `execShellOnVolume`, `writeToVolume`, `importWorkspace`, `#seed`; `src/orchestrator/machines/hostProviders.ts` — `createRuntimeEventLog`

### A volume writer warning is missing from Activity or appears on another agent
- **Check:** Find `volume.writers_unlisted` in the service journal. Compare its runtime ref and time with the first provision of the agent, or check whether two agents have that container name on different Docker hosts. For an embedded route mount, check whether the Files upload reused a runner provider built for another mount.
- **Cause:** The service looked for an active agent by container name alone. First provision checked for writers before saving the ref. A name used on two hosts could match the other agent first. A runner reused from another mount could send the warning to that mount’s journal and database.
- **Fix:** Upgrade to a release containing the fix. New provisioning warnings use the agent ID already known to setup. Later warnings use both the host and the runtime ref. If you supply a runner cache to a standalone mount, pass a factory as its remoteProviders option. Construct each cached Docker provider with the callback the factory receives for that host.
- **Fixed in:** `v2.204.0` (HB-1654)
- **Code:** `src/providers/localDockerProvider.ts` — `provision`, `#clearVolumeWriters`; `src/orchestrator/machines/hostProviders.ts` — `createRuntimeEventLog`

### A Files edit, a setting or an adopt fails with "a restore is running on this agent's files; try again when it ends"
- **Check:** the agent is being restored from a snapshot or a backup, or brought in by a move or an import, right now: its activity shows the restore under way.
- **Cause:** a restore empties the agent's files and unpacks the copy in their place. A write made meanwhile would land in the middle of that, or be wiped by it. So the agent's files are locked: each write holds the lock, shared with other writes, from its check for earlier copies until it has ended, and a restore takes it for itself. From the moment a restore asks for it until it ends, however long that takes, a new write is refused; writes already under way finish first, and the restore waits for them. A restore that failed with its copy still unpacking counts as running until that copy is removed.
- **Fix:** wait for the restore to finish, then try again. Nothing was written.
- **Fixed in:** `v2.178.0`
- **Code:** `src/providers/localDockerProvider.ts` — `#everydayWrite`, `shareVolume`, `holdVolume`, `stopVolumeWriters`, `importStateFromFile`, `#importVolume`, `#oneShotExit`

### A Files edit, a setting or an adopt fails with "couldn't check what else is writing to its files; try again"
- **Check:** on the agent's machine, `docker ps --filter label=hatchabot.oneshot --filter volume=<the agent's volume>` lists a one-shot whose name is not a reader's (`-bk-`, `-ex-`, `-fs-`, `-ro-`), and `docker container inspect <name>` answers without that volume among its mounts. It comes only when a write there was cut off or timed out earlier, or on the first write after the service started.
- **Cause:** before a write, Hatchabot removes any one-shot left writing that agent's files. Docker answered without saying whether this one writes there or only reads, so it was neither removed nor written beside. (One Docker says is gone by then, having ended since it was listed, does not count; and when the inspect itself fails or runs out of time, the write goes ahead, the agent's activity saying "written anyway: how … mount its files could not be read", and the look waits five minutes.) Before the fix it was taken for a writer and removed, and when it was the nightly backup's copy that night's set failed.
- **Fix:** try again in a minute. If it keeps happening, Docker on that machine is not answering: check it with `docker info`, or remove the one-shot named by `docker ps` with `docker rm -f <name>` once you know it is not a backup still running.
- **Fixed in:** `v2.178.0`
- **Code:** `src/providers/localDockerProvider.ts` — `#clearVolumeWriters`, `#reads`, `#everydayWrite`, `importWorkspace`

### Delete races with bringing an archived agent back
- **Check:** Restore is waiting to verify its parked Discord or Slack bot when another request deletes the agent. The restore then fails, or channel credentials reappear on the deleted record.
- **Cause:** restoring the parked bots awaited network calls without holding the agent's lifecycle lock.
- **Fix:** use a build with this fix. Restore holds the lock through bot reclamation and its provisioning state change. Delete reports busy until restoration finishes.
- **Fixed in:** `v2.185.1` (HB-0702).
- **Code:** `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id/restore'`; `src/orchestrator/lifecycle/agentRecords.ts` — `restore`, `markBusy`

### A memory limit changes back during a settings save
- **Check:** save an agent's cap or swap while a limits sweep, machine-default change or Start is applying limits. The database shows the saved limit but Docker briefly or persistently has the earlier one.
- **Cause:** these writers could apply a stale limit between a PATCH's runtime update and its database commit.
- **Fix:** use a build with this fix. All these writers take the same per-agent limits turn and reread settings there. Drift correction also rechecks the current runtime and effective limits before applying anything.
- **Fixed in:** `v2.185.1` (HB-0653).
- **Code:** `src/orchestrator/health/healthChecks.ts` — `limitsCheck`; `src/orchestrator/lifecycle/memoryLimits.ts` — `inLimitsTurn`, `applyCurrentLimits`; `src/orchestrator/lifecycle/power.ts` — `startStopped`

### "An earlier setup is still writing to its files" on a retry or rebuild
- **Symptom:** a retry or rebuild fails with "Couldn't set up the agent: an earlier setup is still writing to its files. Try again in a few minutes."
- **Check:** on that machine, `docker ps -a --filter volume=<agent's volume> --filter label=hatchabot.oneshot` shows a running `hatchabot-vx-…` container.
- **Cause:** a setup from an earlier try is still running on the agent's files and could not be removed (often: the runner is not answering).
- **Fix:** retry once the machine answers, or `docker rm -f <that container>` there, then retry.
- **Fixed in:** `v2.191.0` (HB-1071).
- **Code:** `src/providers/localDockerProvider.ts` — `provision`, `#everydayWrite`

### Delete fails with "Couldn't remove the agent's runtime"
- **Symptom:** Delete answers "Couldn't remove the agent's runtime — try Delete again in a moment." and the agent shows FAILED, "Delete could not remove the runtime — tap Delete again."
- **Check:** the log line "destroy failed during delete" says `docker could not remove` and names the browser container or a saved-logins volume (or says the volume is in use).
- **Cause:** Docker refused to remove the agent's browser or its saved logins. Before v2.191.0 that was ignored and the agent was reported deleted, leaving them behind.
- **Fix:** tap Delete again; if it keeps failing, `docker rm -f <the agent's browser container>` on that machine, then Delete. If that machine does not answer at all, see `runners.md`, "An agent on a machine that is gone for good cannot be deleted".
- **Fixed in:** `v2.191.0` (HB-1078).
- **Code:** `src/providers/localDockerProvider.ts` — `destroy`, `#removeBrowserProfile`

### After a wake, an agent runs with its old memory limit
- **Symptom:** after waking, the agent runs with its previous memory limit while its settings show the new one.
- **Check:** `docker inspect` the agent's container: its memory limit is not the saved cap.
- **Cause:** the wake wrote the limit it had read before the save.
- **Fix:** save the cap again, or Restart the agent; upgrading prevents it.
- **Fixed in:** `v2.191.0` (HB-0881).
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `wakeAgent`; `src/orchestrator/lifecycle/memoryLimits.ts` — `applyCurrentLimits`

### Joining a class answers "class source unavailable"
- **Symptom:** joining a class is refused with "class source unavailable".
- **Check:** the class's AI source belongs to another account and is no longer shared.
- **Cause:** its owner stopped sharing it.
- **Fix:** ask that owner to share it again, or give the class another source. Before v2.191.0 the join went through and the agent's rebuild failed: move such an agent to a source of its own.
- **Fixed in:** `v2.191.0` (HB-0970).
- **Code:** `src/orchestrator/lifecycle/classChanges.ts` — `applyClassToAgent`

### After a restart, an agent keeps its old model though the app shows the new one
- **Symptom:** a model change made before a restart never took: the agent answers on its old model, and the app shows the new one.
- **Check:** `model.live_set_failed` in its trail with no later apply, and its runner was asleep or unreachable after the restart.
- **Cause:** the replay at start took no answer for a refusal and forgot the change.
- **Fix:** once the runner answers, choose the model again or Rebuild; upgrading prevents it.
- **Fixed in:** `v2.191.0` (HB-1084).
- **Code:** `src/orchestrator/lifecycle/modelRuntime.ts` — `applyAsked`, `applyModelNow`

### Creating an agent is refused as over the limit while a clone runs
- **Symptom:** creating an agent is refused as over the agent limit while a clone or an import is under way, though one more agent fits.
- **Check:** the refusal goes away once the clone finishes.
- **Cause:** the copy under way counted twice: its row and its request's place.
- **Fix:** before upgrading, wait for the clone to finish. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1121).
- **Code:** `src/api/requestHolds.ts` — `capRowMade`, `capProblem`; `src/orchestrator/lifecycle/capacity.ts`

### The security check shows less storage than an agent's volume holds
- **Symptom:** the security check shows an agent using less storage than its volume holds, or a disk warning cleared while the volume is still full.
- **Check:** `hatchabot events <agent>` shows `security.disk_measure_failed` with du's words: a "Permission denied" or other read error, or a timeout. "No such file or directory" alone no longer fails it.
- **Cause:** du could not read a folder in the volume, and the sweep took its short total for the whole.
- **Fix:** upgrade. If it keeps happening, make that folder readable to the agent.
- **Fixed in:** `v2.191.0` (HB-0943).
- **Code:** `src/orchestrator/health/posture.ts` — `DISK_MEASURE_SCRIPT`, `measureAgentDisks`, `onlyVanished`

### An agent's health says "Config lint 0 checks clean"
- **Symptom:** an agent's health shows "● Config lint 0 checks clean". After upgrading: "Config lint — not checked: the settings check gave no usable answer. Try again; if it keeps happening, Rebuild it".
- **Check:** the agent's health answer has `doctor.checksRun` 0 or no `ok`.
- **Cause:** `openclaw doctor --lint` gave no usable answer, and it was shown as clean.
- **Fix:** check again; if it keeps happening, Rebuild the agent.
- **Fixed in:** `v2.191.0` (HB-1047).
- **Code:** `src/orchestrator/health/health.ts`; `web/app/operations.js` — `v2LintRead`; `web/app/panels.js` — `renderHealth`

### Activity is missing a move or a restore
- **Symptom:** Activity does not list a move or restore that happened.
- **Check:** many rebuilds came after it.
- **Cause:** the row limit was applied before rebuilds were left out, so they used it up.
- **Fix:** upgrade.
- **Fixed in:** `v2.191.0` (HB-1012).
- **Code:** `src/store/store.ts` — `listOperations`

### After Disconnect, one agent can still consult the other
- **Symptom:** after Disconnect, one agent can still consult the other, and the request failed with an error.
- **Check:** the secret store was failing at the time, and the agents had peers outside the selection.
- **Cause:** a call-token check after each member's grants threw and stopped the disconnect halfway.
- **Fix:** before upgrading, disconnect again once the secret store works. After upgrading it completes.
- **Fixed in:** `v2.191.0` (HB-1127).
- **Code:** `src/orchestrator/consult/peers.ts` — `createPeers`, `mesh`

### Every create or rebuild fails: network hatchabot-agents not found
- **Symptom:** every create or rebuild fails with "The agent runtime could not be created." and the detail "network hatchabot-agents not found".
- **Check:** `docker network ls` has no `hatchabot-agents`, after a `docker network prune` or `docker system prune`.
- **Cause:** the network was noted as made once per process and never looked for again.
- **Fix:** before upgrading, restart the service (`./scripts/restart.sh` in its install folder): the next create makes the network again. After upgrading nothing is needed. Do not make it by hand: on a network from a plain `docker network create hatchabot-agents` agents can reach each other, and Hatchabot uses one that is there as it is (["Agents can reach each other on their network"](agents-builds-and-rebuilds-1.md)).
- **Fixed in:** `v2.191.0` (HB-1029).
- **Code:** `src/providers/localDockerProvider.ts` — `provision`, `agentProxySource`

### "Is already being added" long after an add finished, or the same thing added twice
- **Symptom:** adding a runner, AI source or agent says it "is already being added" for up to ten minutes after an add whose tab was closed; or, after an add that took over ten minutes, there are two of the same.
- **Check:** the first add's row exists and the message still shows; or two rows of the same name were made close together.
- **Cause:** a request's hold was let go when its answer was written (never, for a closed tab) or after a ten-minute lapse.
- **Fix:** before upgrading, wait ten minutes, or delete the duplicate. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-0630).
- **Code:** `src/api/requestHolds.ts` — `holdOnce`, `release`; `src/api/routes.ts` — `registerRoutes`; `src/orchestrator/lifecycle/capacity.ts` — `claim`, `release`

### After a restart an agent answers on its old model for minutes
- **Symptom:** after a restart an agent answers on its old model for minutes, while its page shows the new one.
- **Check:** another agent had an operation the restart interrupted (a move to another Hatchabot, a restore) whose other side is slow or down.
- **Cause:** the start's pass waited for every agent's operations to be settled before putting on any owed model.
- **Fix:** before upgrading, wait, or rebuild the agent. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-0839).
- **Code:** `src/orchestrator/lifecycle/bootRecovery.ts` — `resumeBootOperations`; `src/orchestrator/lifecycle/operationsResume.ts` — `startResumeOperations`, `settledFor`; `src/orchestrator/lifecycle/agentSettings.ts` — `resume`

### An agent started just before a restart still has a removed account
- **Symptom:** an agent started just before a restart still uses a Google account or repo source removed while it was stopped, and Access overview says the removal has been pending for over a day.
- **Check:** the agent was started within a minute or so of a restart, and the removal is still listed for it.
- **Cause:** what follows a Start ran only in memory.
- **Fix:** before upgrading, stop and start the agent. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-0833).
- **Code:** `src/orchestrator/lifecycle/bootRecovery.ts` — `resumeBootOperations`; `src/orchestrator/lifecycle/afterStart.ts` — `owedAfterStart`, `clearPinsWhenUp`

### An agent will not start after a docker network prune
- **Symptom:** waking or starting an agent fails with "The agent could not start. Try again?", and the detail says "network <long id> not found", often after `docker network prune` or `docker system prune`; or a management agent will not start with "The management agent is on no network (its network was removed, a docker network prune?), and it could not be put back on its own. Rebuild it."
- **Check:** `docker inspect --format '{{len .NetworkSettings.Networks}} {{.HostConfig.NetworkMode}}' <container>` shows 0 networks, or a NetworkID that `docker network ls --no-trunc` does not list.
- **Cause:** a prune removes networks only stopped containers use, and the container keeps the old one.
- **Fix:** before upgrading, restart the service (`./scripts/restart.sh` in its install folder), then Rebuild the agent: that makes the network again when it is gone, with agents kept apart on it, as one made by hand is not. With the network there, `docker network disconnect -f hatchabot-agents <container> && docker network connect hatchabot-agents <container>` does it without a rebuild. After upgrading, nothing is needed, or Rebuild when it says so.
- **Fixed in:** `v2.191.0` (HB-1400).
- **Code:** `src/providers/localDockerProvider.ts` — `start`, `#rejoinAgentNetwork`, `#agentNetworkGone`, `#onSomeNetwork`

### Putting an agent to sleep by hand fails with "it is no longer running"
- **Symptom:** you press Sleep on an agent, and the app shows an error, "it is no longer running" (an HTTP 500), not a reason it cannot sleep. Sometimes the agent was already asleep by then, and the error still came. The service's log may also show `hibernate.failed` with the same words for the idle sweep.
- **Check:** the agent stopped (it crashed, or another Stop or the idle sweep reached it) in the moment between your press and the sleep itself: its timeline shows it stopped, or `agent.hibernated`, at that time.
- **Cause:** the sleep looks at the agent again just before it stops it. An agent no longer running at that second was an error, not a reason it may not sleep, and one put to sleep by the sweep in that moment was not taken as asleep.
- **Fix:** before upgrading, look at the agent: it is stopped or asleep already, and nothing else needs doing. After upgrading, the app says "It cannot sleep just now: it is no longer running." (409), an agent already asleep is answered as asleep, and the sweep logs nothing for it.
- **Fixed in:** `v2.193.0` (HB-1175).
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `hibernateAgent`, `NoLongerSleepy`; `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id/hibernate'`

### An agent you stopped starts again on the 1st, or when a budget is raised, after Hatchabot restarted during the Stop
- **Symptom:** you stopped an agent that a monthly budget had paused before (a rebuild had brought it back up), or drained the runner it was on (Settings → Hosts → Drain), Hatchabot restarted (an upgrade, a reboot) while the stop was under way, and later the agent started again by itself: on the 1st of the month, or when a budget was raised or removed. Its timeline shows `budget.resumed`.
- **Check:** the agent's timeline shows your Stop (or the drain), then Hatchabot starting, then the start at the budget's end, with no `budget.pause_disowned` after your Stop.
- **Cause:** your Stop, and a drain's stop of each agent, made the stop yours (so the end of the budget's pause starts nothing) only after Docker had stopped the container. A restart in that stop left the pause the budget's, and the next budget pass started what you had stopped.
- **Fix:** before upgrading, stop the agent again; with no restart during that stop, it stays stopped. After upgrading, the stop is yours before Docker is asked, so a restart in the middle changes nothing.
- **Fixed in:** `v2.193.0` (HB-1480; a runner's drain, HB-1517).
- **Code:** `src/orchestrator/lifecycle/power.ts` — `stopRunning`; `src/orchestrator/machines/hosts.ts` — `createHosts`, `drain`; `src/orchestrator/usage/monthlyBudgets.ts` — `disownPauseOnStop`; `src/store/budgetStore.ts` — `disownBudgetPause`

### An agent starts again by itself right after you stopped it, just after Hatchabot restarted, or its timeline says "Cannot start while RUNNING"
- **Symptom:** soon after Hatchabot started (an upgrade, a reboot), you pressed Start on an agent and then Stop, and a moment later it started again by itself. Or you pressed Start only, and its timeline shows a failed start just after your own, "Cannot start while RUNNING" or "Another operation is already running on this agent.", and the operation's outcome says it was not started though it is running.
- **Check:** the agent had an operation that finished before the restart and still owed it a start (a workspace adopt, a restore from a backup): its activity shows that operation, then Hatchabot starting, then your Start. Slower on a runner machine, which is asked whether a rebuild is needed first.
- **Cause:** at its start, Hatchabot makes the starts such operations still owe, as Start does. It looked whether the start was still owed only before its own checks, which ask the machine first; your Start and Stop in that time did not stop it from starting the agent afterwards. One whose checks ended, or that began, while your Start was still starting or rebuilding the agent was refused as busy, and that was written as a failed start.
- **Fix:** before upgrading, stop the agent again once Hatchabot has finished starting (a minute or two); a failed start on the timeline next to your own Start can be ignored. After upgrading, such a start is judged again once its checks are done and whenever it is refused, at once and again once your Start or Stop lets go of the agent; one you took over is not made, and says nothing.
- **Fixed in:** `v2.193.0` (HB-1252).
- **Code:** `src/orchestrator/lifecycle/operationsResume.ts` — `startAsStartDoes`, `startsStillOwed`; `src/orchestrator/lifecycle/power.ts` — `startStopped`, `stopRunning`; `src/api/routes.ts` — `startStopped`

### A snapshot taken by hand, or Verify now on access, says to try again though nothing changed the agent
- **Symptom:** taking a snapshot of an agent by hand fails with "A rebuild or restore started while the snapshot read its files; take it again.", or Verify now on its access says "it was stopped, rebuilt or moved while it was being looked at, so what was found there is not kept — verify it again", though no rebuild, setup or restore ran on it.
- **Check:** at that moment, a rebuild or a setup of that agent was asked for and refused because something else held it: its activity shows a rebuild or setup that failed at once with "Another operation is already running on this agent.", or a setup left to Hatchabot's next pass after a restart.
- **Cause:** a rebuild or setup counted as replacing the agent's files as it was asked for, before it took the agent, so one that was refused counted all the same, and the snapshot or the check threw away what it had read.
- **Fix:** before and after upgrading, take the snapshot or verify again. After upgrading, a refused rebuild or setup counts nothing.
- **Fixed in:** `v2.193.0` (HB-1491).
- **Code:** `src/orchestrator/coordination/operations.ts` — `noteFilesReplacing`, `beginOperation`, `handleFor`; `src/orchestrator/provisioning/setup.ts` — `runProvisionSteps`; `src/orchestrator/provisioning/rebuild.ts` — `rebuildAgent`, `finishInterruptedRebuild`; `src/orchestrator/lifecycle/operationsResume.ts` — `resumeBackground`; `src/orchestrator/backups/agentSnapshots.ts`

### Saved the agents one can ask, opened another agent, and it still cannot consult them
- **Symptom:** you ticked agents under an agent's Sharing → **Other agents it can ask**, pressed Save and opened another agent before it answered. Nothing was said and no rebuild was offered, and the first agent still says it cannot reach them. The same opening of another agent meant other answers were lost too: a **Test Gmail** result never appeared, **Share** for web chat and **Let them in again** said nothing, and a bot token's refusal, or a member removed, came with no agent's name.
- **Check:** open the first agent's Sharing tab. Its peers show as ticked, but the agent has not been rebuilt since you saved them.
- **Cause:** an answer was shown only while the sheet that sent it was still on screen. Once another agent's sheet opened, the page dropped the answer, so the rebuild the save needs was never offered.
- **Fix:** before upgrading, rebuild that agent (memory is kept), and press a test or share again on its own sheet. After upgrading, an answer that comes back after you open another agent is shown in a toast that starts with the agent's name (for example `<agent>: Saved — Rebuild this agent before it can consult them.`; since v2.194.0, where Apply saves one link, `<agent>: Saved: <other agent> answers <agent>'s questions, one way. Rebuild <agent> for it to take effect.`), and a peer save still offers that agent's rebuild (since v2.194.0, each agent's that needs one). In the pane-per-opening sheet, leaving Sharing cancels its pending requests and rebuild questions. Reopen the original agent to check its saved links and rebuild it if needed.
- **Fixed in:** `v2.193.0` (HB-1486).
- **Code:** `web/app/connections.js` — `savePeers`, `testAgentGmail`; `web/app/sheetstate.js` — `forAgent`; `web/app/panels.js` — `reopenDoor`, `shareWebChatWith`, `kick`, `showBotToken`; `web/app/security.js` — `sharingPage`

### A removed peer link returns after a bulk connect finishes
- **Symptom:** a link removed in Sharing, or by bulk Disconnect, reappears in one direction while an earlier bulk Connect finishes.
- **Check:** the two changes overlapped while Connect waited for token storage; inspect both agents' Sharing lists after both requests finish.
- **Cause:** the bulk connect wrote grants one member at a time, with asynchronous token work between members. Its later writes could undo the newer removal (HB-1583).
- **Fix:** remove the link again after Connect finishes. The fix commits the complete grant change in one transaction before token work, so an older request cannot restore a later revocation.
- **Fixed in:** `v2.195.0` (HB-1583).
- **Code:** `src/orchestrator/consult/peers.ts` — `mesh`; `test/consultService.test.ts`

### Changing permissions on an existing agent link is hard to find
- **Symptom:** Sharing lists linked agents with their permissions, but it is unclear how to change whether they may act or ask questions back.
- **Check:** select the linked agent in the picker: its existing permission ticks appear.
- **Cause:** the same picker served both adding and editing, while the list offered only removal.
- **Fix:** select the existing agent, change its ticks and save. The updated list also has an Edit button that selects the link and labels the action Save changes.
- **Fixed in:** `v2.195.0`.
- **Code:** `web/app/connections.js` — `editPeer`, `pickPeer`, `savePeers`; `scripts/ui/phone.js` — `phoneSharingEditExisting`

### A saved model stays pending after the agent's busy operation finishes
- **Symptom:** a model choice is saved, but the agent still runs its previous model after its other operation finishes. Saving a second choice while the first is pending can also leave the latest choice unapplied.
- **Check:** the timeline records `model.apply_deferred`, the agent is now free, and its applied model still differs from the saved choice. A source switch that explicitly requires a rebuild is a separate case.
- **Cause:** a live apply deferred by busy work had no background retry. The boot's recovery waiter also abandoned its request when a newer save replaced it, even if that newer request was deferred too (HB-1410).
- **Fix:** on an older release, choose the model again after the agent is free. The fix retries the latest outstanding request after busy work and recovers it after restart. Cancelled requests stay cancelled, older failures cannot undo newer choices, and a stopped agent is configured without being started. An unreachable runtime or failed final write keeps the request pending for a later apply or restart.
- **Fixed in:** `v2.197.0` (HB-1410).
- **Code:** `src/orchestrator/lifecycle/modelRuntime.ts` — `applyAsked`, `waitForModel`, `applyOwed`, `serveOwed`; `test/modelOwedRecovery.test.ts`; `test/modelBudgetDeferred.test.ts`; `test/settingsConverge.test.ts`

### Refused consults exhaust an agent's hourly allowance
- **Symptom:** a consult refused after waking its target still reduces the caller's hourly allowance, even though the peer answered nothing.
- **Check:** with a controlled target that cannot wake or becomes busy during wake, compare the caller's rate-hit count before and after the refusal. A dispatched turn that fails or times out still counts.
- **Cause:** the hourly hit was saved before waking the peer (HB-1173).
- **Fix:** upgrade to the fix. Pending consults reserve capacity to enforce the limit during concurrent wakes, but only dispatch saves a hit. Refusals give back their reservations. On an older version, wait for the hour's hits to expire.
- **Fixed in:** `v2.200.0`.
- **Code:** `src/orchestrator/consult/consults.ts` — `a2aRateOk`, `consultHeld`; `test/consultService.test.ts`

### A consult says the peer is answering another consult while Recover context runs
- **Symptom:** a consult is refused as already answering or waiting on a consult, although the peer is restoring its earlier conversations.
- **Check:** the peer's Recover context operation is running when the refusal appears.
- **Cause:** conversation recovery shared the generic busy-turn wording (HB-1174).
- **Fix:** wait for Recover context to finish. The fix names recovery in the refusal, including when it starts during a consult's wait.
- **Fixed in:** `v2.200.0`.
- **Code:** `src/orchestrator/consult/consults.ts` — `recoveryRefusal`; `test/consultService.test.ts`

### A consult reaches an old runtime after its peer moves or rebuilds
- **Symptom:** a consult waiting for wake or unread-state lookup tries the peer's old machine or container, or dispatches after the peer was stopped.
- **Check:** reproduce with a controlled move, rebuild or stop held across either wait; check which runtime receives the consult.
- **Cause:** the consult retained its original machine and slug, and did not validate the runtime again after the unread-state wait (HB-1614).
- **Fix:** upgrade to the fix. Consults use the current target after wake and refuse with a retry message when its runtime changes during a wait. Retry once the move or rebuild finishes.
- **Fixed in:** `v2.200.0`.
- **Code:** `src/orchestrator/consult/consults.ts` — `consultHeld`; `test/consultService.test.ts`

### Setup succeeds without mentioning an optional step that failed
- **Symptom:** setup appears successful even though an optional doctor, plugin, identity or token-cleanup command failed; a chat-app bind can also leave messages routed to the default agent.
- **Check:** after the fix, inspect Setup log or Activity for "Optional setup step failed" and the safe step name. A required chat-app route missing after setup now ends the rebuild with "The chat-app route was not saved".
- **Cause:** optional exit statuses were discarded. Several shell steps suppressed their own failures, and token cleanup could record success even after logout failed (HB-1603).
- **Fix:** upgrade and rebuild. Repair any named optional failure that persists; warnings contain step names without command values or raw output. Telegram, Slack and Discord bindings must be present before setup succeeds. Failed token cleanup remains eligible for retry.
- **Fixed in:** `v2.200.0`.
- **Code:** `src/providers/localDockerProvider.ts` — `SEED_OPTIONAL_MARK`; `src/openclaw/configWriter.ts` — `buildConfigCommands`; `src/orchestrator/provisioning/runtimeSpec.ts` — `buildRuntimeSpec`; `test/localDockerProvider.test.ts`; `test/configWriter.test.ts`; `test/provision.test.ts`

### A waiting consult still goes through after its access was withdrawn
- **Symptom:** a consult waiting on unread-state lookup reaches its peer after sharing was revoked, its token rotated or ownership changed; action permission withdrawn during the wait can also retain the old authorized-action instructions.
- **Check:** hold the unread-state lookup in a controlled test, withdraw access, then release it. The peer must receive no exec for revoked access, and current action permission must govern any allowed dispatch.
- **Cause:** access and action framing were captured before the final asynchronous lookup (HB-1616).
- **Fix:** upgrade to the fix. Access is rechecked just before dispatch and the instructions use current action permission. A refusal releases the pending hourly slot. A consult already dispatched cannot be recalled by this check.
- **Fixed in:** `v2.200.0`.
- **Code:** `src/orchestrator/consult/consults.ts` — `consultHeld`; `test/consultService.test.ts`; `scripts/public-access-mutants.mjs`

### An Extra credential with a line break is refused, an import leaves one out, or the agent's activity says "built without its variable …"
- **Check:** Advanced → Extra credentials refuses a value with "The value of "DOCKER_…" can't have a line break: under that name the docker client that builds the agent would take it as its own setting"; an import's answer lists the variable under `envNotImported`, the page's line after the import says "Its variables … were left out" (since HB-1729), and the agent's activity says "imported without its variable …"; or the agent's activity after a build says "built without its variable …". The names are those that start with `DOCKER_`, `GO` or `SSH_`, and `LOCALDOMAIN`, `RES_OPTIONS`, `HOSTALIASES`, `GLIBC_TUNABLES` and `DISPLAY` (in capitals, as the client reads them).
- **Cause:** a value with a line break (a PEM, a pretty-printed JSON key) could not go in the env file Docker hands the container, so it reached the agent through the docker client's own environment, which the client also reads (HB-1727); since HB-1729 it rides in the env file encoded and reaches no client, and the refusal is kept as it was. Under one of those names it would be a setting of the client that builds the agent (`DOCKER_HOST` choosing the Docker it is made on), not only the agent's. A one-line value goes in the env file, which only the container reads: under any name it is the agent's alone, `DOCKER_PASSWORD` included. A value an older release stored under such a name, or under one Hatchabot manages (`HOME`, `LD_PRELOAD`) or the service has already, is left out when the agent is built; an import (a Download, a Rehost) takes the agent in without it.
- **Fix:** put the value on one line (a JSON key compacted, a PEM base64-encoded), or give it a name that does not start with `DOCKER_`, `GO` or `SSH_` (and is not one of the names above), under Advanced → Extra credentials; then rebuild the agent. For an imported agent, add the variable again that way.
- **Fixed in:** `v2.204.0` (HB-1727); since `v2.205.0` (HB-1729) the value goes in the env file, encoded, and the page says what an import left out.
- **Code:** `src/domain/envPolicy.ts` — `CLIENT_READ_ENV`, `clientEnvProblem`, `keptFromClient`; `src/orchestrator/provisioning/runtimeSpec.ts` — `buildRuntimeSpec`; `src/orchestrator/transfer/transfer.ts` — `importAgent`; `src/providers/localDockerProvider.ts` — `#withEnvFile`; `web/app/templates.js` — `importAgentFile`

### An agent says a variable is not set, though Advanced → Extra credentials lists it and the agent was rebuilt

- **Symptom:** a key or address saved for the agent, such as `DATABASE_URL`, `REDIS_URL` or `GITLAB_TOKEN`, is empty in the scripts the agent runs. A scheduled shell-command task may have it.
- **Check:** the row under Advanced → Extra credentials says "OpenClaw keeps … from the commands the agent runs" (since the fix; `hatchabot env <agent>` prints it too). Or ask the agent to run `printenv DATABASE_URL`, then to do the same for a variable by a name of your own. The row says it for the names people save, not for every name OpenClaw keeps back: no note does not prove that a name gets through, the `printenv` check does.
- **Cause:** OpenClaw takes a fixed list of names out of the environment of every command an agent runs, and says nothing of it (seen in 2026.6.11 and 2026.9.8). `GITHUB_TOKEN` and `GH_TOKEN` get through some of the time. Hatchabot saved such a name as if it would arrive (HB-2202).
- **Fix:** add it again under another name, such as `MY_DATABASE_URL`, remove the old one, rebuild the agent, and tell it to have its scripts read the new name. Since the fix the app and the command line say so as you add one, and for a template's setup field that becomes one.
- **Fixed in:** `v2.212.0` (HB-2202).
- **Code:** `src/openclaw/compatibility.ts` — `hiddenEnvNote`; `src/orchestrator/lifecycle/agentView.ts` — `createAgentView`; `web/app/connections.js` — `renderEnvList`; `web/app/values.js` — `saveSetupFields`

### Telegram cannot wake an agent after its runner lost the reply to Sleep

- **Check:** Sleep reported a runner error. Once the runner is reachable, check whether the container stopped and the app shows the agent as stopped without a bedtime. Activity may show `reconcile.marked_stopped`.
- **Cause:** The runner stopped the container, but Hatchabot cleared the sleep record when the stop reply failed. The Telegram wake poll then skipped the agent.
- **Fix:** Choose **Start** to bring the agent back. After upgrading, Hatchabot waits for the runner before attempting a Telegram wake. If the container stopped, a message sent since the original bedtime wakes it. If the container is missing or reports an error, the app shows the failure reason and clears the bedtime.
- **Fixed in:** `v2.210.0`.
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` (`hibernateAgent`, `wakeSweep`).

### A Telegram message sent at bedtime waits unanswered after a button press

- **Check:** The agent was going to sleep when you sent a Telegram message and then pressed a bot button. Check whether the agent is still asleep and answers the waiting message when you wake it by hand.
- **Cause:** The button press had no timestamp. Hatchabot counted it as already handled at bedtime and skipped the message that came just before it.
- **Fix:** Choose **Wake** to process the waiting message. The fix ends the bedtime batch at the first update dated at or after bedtime, so that message can wake the agent. If the agent was already asleep with its mark past the missed message when you upgraded, it wakes on the next new message.
- **Fixed in:** `v2.210.0`.
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` (`markBefore`, `telegramHasMail`).

### A Telegram agent wakes after sleep with only an old message waiting

- **Check:** Activity shows a Telegram wake after a timeout contacting Telegram. The only queued message was sent before the recorded bedtime.
- **Cause:** A failed queue read set the bedtime mark to zero. The next poll then counted the gateway’s last handled message as new.
- **Fix:** Upgrade. Hatchabot retries the unread queue and uses the original bedtime to recognize old messages.
- **Fixed in:** `v2.210.0`.
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `telegramWaitingUpdates`, `hibernateAgent`, `telegramHasMail`.

### Telegram wakes an agent on the wrong message after two sleeps

- **Check:** Look for a wake and another sleep while Telegram was still answering the first sleep.
- **Cause:** When the clock repeated, a delayed read could complete or wake the next sleep. Moving the second bedtime forward could also hide a Telegram message at a second boundary.
- **Fix:** Wake the agent by hand if it missed a message. Upgrade to keep the mark with the sleep that requested it.
- **Fixed in:** `v2.209.0`.
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` (`hibernateAgent`), `src/store/hibernateMark.ts` (`finishHibernateMark`).

### A browser change promises the next start but the agent starts on its own

- **Check:** Check whether someone queued Rebuild while the agent was stopped.
- **Cause:** The setting ignored a rebuild waiting for a slot.
- **Fix:** A named Rebuild applies the saved setting and starts the agent. Image trials, peer changes and bulk actions name a queued budget resume in their results. A budget resume checks the budget again at its turn. If the pause is back, the agent stays stopped with the setting owed at its next start.
- **Fixed in:** `v2.209.0`.
- **Code:** `src/orchestrator/lifecycle/rebuildQueue.ts` (`rebuildOrOwe`), `src/orchestrator/lifecycle/agentEdits.ts`.

### The security check shows room for agents but creation hits a limit

- **Check:** Open the security check and compare the remaining slots with your member limit and the server-wide limit. The machine owner is exempt from the per-account cap and can still hit the server limit.
- **Cause:** Older reports showed only account usage. The live-test preflight used that figure even when a tighter limit applied.
- **Fix:** Upgrade. The security check shows how many more agents fit under all applicable limits, counting slots held by active creations. Live tests check this number before creating agents. Live preflight uses the account-only figures on releases through 2.209.0.
- **Fixed in:** `v2.210.0` (HB-1931).
- **Code:** `src/orchestrator/coordination/agentRoom.ts` — `agentRoom`. `src/orchestrator/health/posture.ts` — `computePosture`. `scripts/live-lib.mjs` — `requireRoom`.

### A web-only agent says people can reach it on Telegram

- **Check:** Confirm the agent has no Telegram bot attached. In its AGENTS.md, look under “Operating notes” for “You are reachable over Telegram.”
- **Cause:** The default notes included that sentence even when setup finished with web chat alone.
- **Fix:** For an existing agent, remove that sentence from its AGENTS.md. After upgrading, newly generated notes omit the claim. Existing files keep the owner’s edits.
- **Fixed in:** `v2.210.0` (HB-1882).
- **Code:** `src/openclaw/workspace.ts` — `buildWorkspaceSeed`. `src/orchestrator/provisioning/runtimeSpec.ts` — `buildRuntimeSpec`.

### An agent unarchived just before Hatchabot stopped shows "Setup was interrupted — tap Retry"

- **Symptom:** an agent was unarchived moments before Hatchabot was stopped or upgraded. Unarchive answered as usual, and after the start the agent is FAILED with "Setup was interrupted — tap Retry".
- **Check:** its Activity has no setup after the Unarchive. It had a Discord or Slack bot kept for it at its archive, which Unarchive checks with the platform first.
- **Cause:** the Unarchive asked for the agent's setup once the stop had begun, and the stopping queue dropped the request without a trace. The next start found an agent setting up with nothing running, and failed it as interrupted.
- **Fix:** tap Retry. After upgrading, Unarchive queues the setup on the record with the agent's state, in one step, and the next start runs it once the start's own clean-up of the agent lets go. If the setup cannot be queued, Unarchive changes nothing and says "Couldn't bring the agent back from the archive — try again in a moment."
- **Fixed in:** `v2.211.0` (HB-1698).
- **Code:** `src/orchestrator/lifecycle/agentRecords.ts` — `restore`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `kickProvision`, `inItsTurn`, `resumeAnsweredSteps`

### A stop right after a Start or a Rebuild cuts off what follows it

- **Symptom:** an agent was started, or rebuilt with its browser on, moments before Hatchabot was stopped or upgraded. The service log has errors from just after the stop began (a closed database), and the agent's browser, accounts or memory budget words were not brought up to date until its next start.
- **Check:** the Start's or the Rebuild's time against the service's stop in the service log.
- **Cause:** what follows a Start (its accounts, pins, browser and console guests, its memory budget's words) and a rebuilt agent's browser sweep ran unawaited, and were nobody's for the stop to wait for.
- **Fix:** start or rebuild the agent again. After upgrading, the stop waits for them, within its ten seconds. Their waits for the agent's gateway (its stale pins, its console guests), five seconds at a time, end as the stop begins, so a gateway that stays unhealthy no longer holds the stop to its deadline.
- **Fixed in:** `v2.211.0` (HB-1698).
- **Code:** `src/orchestrator/lifecycle/power.ts` — `startStopped`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `kickRebuild`; `src/orchestrator/lifecycle/afterStart.ts` — `clearPinsWhenUp`; `src/orchestrator/sources/runtimePins.ts` — `clearStaleRuntimePinsWhenUp`; `src/orchestrator/console/consoleAccess.ts` — `syncWhenUp`
