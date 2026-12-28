# Troubleshooting: Moves, copies and adopts

Covers: moving an agent to another machine or Hatchabot, exports and imports, clones and new children, templates, and adopting an agent from OpenClaw.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Moves, copies and adopts

### An imported, moved or restored agent comes back without its folders

- **Symptom:** after a full copy is imported (Import, `hatchabot restore` or `hatchabot import`), moved in from another Hatchabot, or a backup is restored on the machine it was made on, the agent has none of the folders of this machine it had before. Its Data tab lists them under "Its copy asked for these folders of this machine", its import's row in Activity ends "Its copy asked for … given to it only once you add them", and its Setup log has a line "its copy asked for the folder …: it was not given" for each. On the machine a move left, its outcome ends "N of its folders wait on <server>: add them on its Data tab there", and names any that server does not have. Before upgrading, they came back by themselves, with the access the copy asked for (write included), wherever the same path was on this machine, and a move whose folder the other server lacked was refused.
- **Check:** open the agent's Data tab: each folder its copy asked for is listed with the access it asked for, its legacy read-only folders too. A folder this machine does not have, or may not share, or whose name another of its sources already has, is not listed; the Setup log says "imported without N folder(s) this machine does not have" for those, as before. The list offers only what Add takes: nothing while the agent runs on a runner, and not a folder gone since. It is read from the agent's timeline, which keeps its newest 200 lines: an agent left a long time with much going on (rebuilds, starts, other operations) loses the list, and Activity's row of the import with it.
- **Cause:** a copy's file is not signed. One made by another household's Hatchabot, or passed around, could ask for a household folder by its usual path, with write access, and the import gave the agent that folder. An import now gives it none (its repos still come back), and lists to the machine's owner the folders that pass the add route's own checks. A folder asked for and not added yet travels on with the agent's next Download or move, in a list of its own, so a machine on this release asks again; a Hatchabot from before (v2.210.0 and older) does not see that list at all, and neither lists nor mounts those folders.
- **Fix:** on its Data tab, press **Add read-only** beside each folder it should have; **Add writable** is there only where the copy asked to write, and asks again first. From the command line, `hatchabot import` and `hatchabot restore` print a line for each, `hatchabot folders '<agent id>' add '<path>'`, to add it read-only; add `--rw` to let it write. One the copy had at its own path is added on the Data tab, which keeps that path. Then Rebuild the agent to mount them. Only the machine's owner can add a folder, as always. If the list is gone (the 200 lines above), add the folders by hand on its Data tab (the folder path, Read-only or Writable, **Add**): the Setup log or the import's outcome named them, if those lines are still there.
- **Fixed in:** `v2.211.0` (HB-1999)
- **Code:** `src/orchestrator/apps/folderShare.ts` — `folderShare`, `foldersStillAsked`, `foldersToOffer`, `FolderAsked`, `FOLDER_TO_CONFIRM`, `import.folder_to_confirm`. `src/orchestrator/transfer/transfer.ts` — `foldersAskedWords`, `exportAgent`. `src/orchestrator/transfer/migrate.ts` — `foldersWords`, `missingFolders`. `src/orchestrator/lifecycle/agentView.ts` — `foldersAskedFor`. `web/app/connections.js` — `renderDataList`, `addAskedFolder`. `src/cli.ts` — `foldersAskedLines`.

### Bringing in an OpenClaw agent offered my whole home folder, said it was shared, and the agent cannot read its folders
- **Check:** the agent's notes (its workspace's `.md`, `.txt` and `.json` files) name a file kept straight in your home folder, such as `~/shopping-list.txt`. After "Bring in selected", the question lists your home folder only, and the agent's Data tab stays without folders.
- **Cause:** for a file, the folder it is in is offered. That was the home folder, which may not be shared, and it took the place of every folder in it that the notes name. The refusal was on the screen for a moment, then replaced by "Shared 1 folder(s)".
- **Fix:** open the agent → Data and add each folder it reads. From this release on, only folders that can be shared are offered, at most as many as one agent can hold, and a message to close says which were not shared, and why. A file straight in the home folder is still not offered: move it into a folder of its own and share that.
- **Fixed in:** `v2.212.0` (HB-2152).
- **Code:** `src/orchestrator/transfer/dataPaths.ts` — `scanWorkspacePaths`; `src/orchestrator/apps/folderShare.ts` — `folderShare`; `web/app/create.js` — `offerFolders`

### After a power cut, an agent just moved to another machine has no memory on either

- **Symptom:** the machine Hatchabot runs on lost power (or its kernel crashed, or its virtual machine was reset) within about half a minute of a move's end. Started again, the agent's page says "The move to <machine> was interrupted by a restart and undone", the agent is on the machine it left, and its memory is gone. A restore from a backup cut off the same way says that nothing was changed, and the agent runs on half-written files.
- **Check:** that outcome in Activity, just after the power came back, and no volume for the agent on either machine: `docker volume ls | grep hatchabot-<name>` here, and with `docker -H <runner>` there. A restart, an upgrade or a crash of Hatchabot alone does not do this.
- **Cause:** the last half minute of what Hatchabot wrote down was not on the disk yet, and the power cut took it back. Hatchabot found a move still under way and undid it: it deleted the new copy to go back to the old one, which the finished move had already deleted.
- **Fix:** upgrade. Each step of an operation is on the disk before the next one begins, and undoing a move deletes nothing unless the machine it goes back to still has the agent. An agent already lost comes back from its newest backup: choose **Rebuild here, empty…** on its page (**Rebuild** when it is on a runner), then restore the backup from Settings → Backups or with `hatchabot backups restore "<agent>" <YYYY-MM-DD> --yes`.
- **Fixed in:** `v2.212.0` (HB-2189).
- **Code:** `src/store/journalSync.ts` — `JournalSync`; `src/store/store.ts` — `insertOperation`, `updateOperation`; `src/orchestrator/transfer/moveHost.ts` — `putBack`, `hasVolume`, `endNotPutBack`, `resumeMoveHost`

### A move says "it cannot go back" or "it cannot be undone", and "Nothing was deleted"

- **Symptom:** a move to another machine failed, or was cut off, and its outcome says that the machine the agent left "has no copy of it any more" or "isn't answering". Put it back, or Remove the copy, answers "It can't go back to <machine>".
- **Check:** `docker volume ls | grep hatchabot-<name>` on both machines says which one has the agent's files.
- **Cause:** the machine the move would go back to no longer has the agent's volume, or cannot be asked, so the copy on the other one may be the only one. Hatchabot keeps it; before, undoing the move deleted it.
- **Fix:** "It stays on <machine>": press Start on its page once that machine answers. "It may be unfinished": the copy was cut off part way; go on from a backup as in the entry above. A held move: choose Try again once both machines answer; if the other machine is gone for good, "I removed the copy on <machine>", then go on from a backup.
- **Fixed in:** `v2.212.0` (HB-2189).
- **Code:** `src/orchestrator/transfer/moveHost.ts` — `putBack`, `hasVolume`, `endNotPutBack`, `notPutBackError`; `src/orchestrator/health/eventLabels.ts` — `move.not_undone`

### A large agent copy exhausts memory in the command line

- **Check:** Check whether Download, Restore or Import fails on the CLI machine with an out-of-memory or file-size error when handling a large copy.
- **Cause:** The CLI collected the entire download or read the entire upload file before sending it.
- **Fix:** Use a destination folder where the CLI can create and rename a file. Download stages the complete response before replacing a backup or writing to a pipe. With `--out /dev/stdout`, status goes to stderr. For Restore and Import, allow room in the CLI’s temporary folder for one private copy of the input. The setup preview and every image-choice attempt read that same copy, even for a FIFO.
- **Fixed in:** `v2.210.0` (HB-1926)
- **Code:** `src/cli.ts` — `saveTarget`, `uploadAgentFile`, `templateSetupFields`.

### Download copy says healthy pairing data could not be read

- **Check:** Check whether the archive helper’s temporary filesystem has space for the pairing database and the working copy SQLite creates during its rebuild.
- **Cause:** The helper reported every failure while staging pairing data as a read error, including a full temporary disk.
- **Fix:** Free space or increase the quota on the temporary filesystem named in the error, then retry. The helper uses that disk for the staged configuration and pairing data.
- **Fixed in:** `v2.210.0` (HB-1927)
- **Code:** `src/providers/portableArchive.cjs` — `stagePairing`, `archive`. `src/providers/portableConfig.ts` — `portableArchiveProblem`.

### A Download copy or a move says the agent's OpenClaw settings file differs from what Hatchabot set, or that its image chooses its own

- **Symptom:** **Download** (a copy to keep or to run elsewhere), or a move to another Hatchabot, is refused before the agent stops, with one of: "Its OpenClaw settings file differs from what Hatchabot set (a change waiting for a rebuild, or a choice made by its image). Rebuild it, then try again. If this stays, take OPENCLAW_CONFIG_PATH out of its image and keep its settings in openclaw.json."; "Its image chooses its own OpenClaw settings file (OPENCLAW_CONFIG_PATH), which a copy cannot carry. …"; "The selected OpenClaw configuration must be a file inside the agent home."; "The OpenClaw configuration must be a regular file."; "Docker did not say which image this agent runs on …" or "Docker did not answer when asked which image this agent runs on …". The agent keeps running and no file is made. On releases before this one, such an agent was copied with that settings file whole: the channels (Slack, Discord, other bots), owners and pairings a kept copy leaves out travelled in it.
- **Check:** the agent's Advanced tab → Environment shows Hatchabot's own `OPENCLAW_CONFIG_PATH`, if it has one. On the machine, print only that one setting, never the whole environment (it holds the agent's keys and tokens): `docker container inspect --format '{{range .Config.Env}}{{if eq (index (split . "=") 0) "OPENCLAW_CONFIG_PATH"}}{{println .}}{{end}}{{end}}' <the agent's container>` gives the one its gateway reads, and the same `--format` with `docker image inspect <its image>` the one its image sets. A setting added, changed or removed since the agent's last Rebuild is not in its container yet. Images Hatchabot builds set none.
- **Cause:** a copy filters the settings file it is told is the agent's, and restore puts that content in `openclaw.json`. Releases before this one learnt that file only from Hatchabot's own setting: a file the image chose travelled as an ordinary file, a setting not rebuilt yet named a file the gateway did not read, and on an agent from before the move of its home (a legacy mount) the setting was read one folder off, so a file of the same name below was taken for it. An agent whose image chooses its file cannot be copied right by filtering: the same image, restored, opens that file again, and Hatchabot's own settings changes miss it too. So a copy is now made only when the file the gateway reads is the one Hatchabot set (its setting, or `openclaw.json` with none) and is on the agent's volume, compared where each lands (the same file spelled with `~/` is fine).
- **Fix:** for each message:
  - "Differs from what Hatchabot set": **Rebuild** the agent, then try again. If it still says so, its image chooses the file (wherever it points, on the volume or not): take `OPENCLAW_CONFIG_PATH` out of the image (keep the settings in `openclaw.json`, or name the file under Advanced → Environment), rebuild it on that image, then copy.
  - "Its image chooses its own…": its image names a settings file of its own and the agent also has a Hatchabot setting (Advanced → Environment), whatever file that setting names: in the container the setting wins, so the copy cannot tell which file the image meant; fix the image as above.
  - "Must be a file inside the agent home": the file Hatchabot's setting names (Advanced → Environment), or the one a config names in its own `env`, is a relative path, under a folder that is not the agent's volume, or leaves it with `..`. Name a file in the agent's home by its full path, or `~/…`, then Rebuild if it was the setting.
  - "Must be a regular file": the file named is a folder or a link; name the settings file itself. "The OpenClaw directory is a symbolic link": make the agent's `.openclaw` a real folder.
  - "Did not say which image": start or rebuild the agent, so Docker can name its image. "Did not answer": try again once its machine (a runner, or this one's Docker) answers. A copy is never made with the default image in its place: only the agent's own image says which file it reads.
  - A setting whose value is gone gets its own words ("Env var "OPENCLAW_CONFIG_PATH" has no stored value …"): remove it under Advanced → Environment, Rebuild, then copy.
- **Fixed in:** `v2.211.0` (HB-1855)
- **Code:** `src/providers/gatewayConfigPath.ts` — `gatewayPaths`, `gatewayPathsOf`, `portableConfig`. `src/providers/portableArchive.cjs` — `imageChoosesConfig`, `archive`. `src/providers/portableConfig.ts` — `PORTABLE_CONFIG_DIFFERS`, `PORTABLE_IMAGE_CONFIG`, `PORTABLE_IMAGE_UNKNOWN`, `PORTABLE_IMAGE_UNANSWERED`, `portableArchiveProblem`. `src/providers/mockPortableState.ts` — `builtSetting`.

### Completing a second factor sends a copy from a draft you already closed

- **Check:** See whether the first Send request asked for a second factor and whether the same agent and recipient received another Send request after you opened a different draft.
- **Cause:** The first request could retry after verification even after its draft had closed.
- **Fix:** Cancel a pending verification for a draft you have closed. With the fix, closing or replacing the draft cancels its pending retry.
- **Fixed in:** `v2.205.0` (HB-1672)
- **Code:** `web/app/templates.js` — `openSendAgent`, `doSendAgent`, `endSendOpening`

### An inbox import continues after the session that opened the name prompt ends

- **Check:** Look for an import request sent when the name was confirmed after sign-out or a change of account. A shared copy with no setup fields goes straight from the name to the request.
- **Cause:** Import checked the sharing session before asking for a name and after collecting setup fields. It could send a name answered under another session.
- **Fix:** Cancel the old prompt and start Import from the intended account’s inbox. With the fix, leaving the sharing session discards the pending name.
- **Fixed in:** `v2.205.0` (HB-1672)
- **Code:** `web/app/templates.js` — `acceptShare`, `inboxSession`

### A move says “This move reservation expired” while the destination is reading the copy

- **Check:** The destination returned this message before it created an import operation. Check whether a restore reused a move id first reserved more than 90 days ago and another restore arrived during its file or image checks.
- **Cause:** Each incoming restore could expire receipts for every account. Until an import recorded its operation, expiry could delete its receipt and the lease it needed to finish.
- **Fix:** Keep the source copy and retry the move after upgrading the destination. Each account now expires only its own finished receipts. A delivery still reading its file keeps its lease.
- **Fixed in:** `v2.205.0` (HB-1831).
- **Code:** `src/store/moveReceiptStore.ts` — `insertMoveReceipt`, `endInterruptedMoveLeases`. `src/orchestrator/transfer/migrate.ts` — `receiveMove`.

### A refused restore still shows as running after the destination disk fills

- **Check:** Look for a restore that ended with a database-full error on the destination before it created an import operation. The move still polls as running after space is available again.
- **Cause:** SQLite rolled back the final write, including the release of the delivery's lease. Earlier versions waited for a destination restart to clear it.
- **Fix:** Free space on the destination. Its ten-minute recovery pass retries the final write for each refused delivery. If another writer holds the database lock through one timeout, the remaining writes wait for the next pass. A restore still reading its copy can finish normally.
- **Fixed in:** `v2.205.0` (HB-1831).
- **Code:** `src/store/moveReceiptStore.ts` — `finishMoveLease`, `maintainMoveReceipts`. `src/orchestrator/lifecycle/operationsResume.ts` — `retryHeldOperations`.

### The source starts a second time after an interrupted move was undone

- **Symptom:** Hatchabot restarted during a move and again while recording its rollback. The source ran its after-start work twice, or started again after its owner had stopped it.
- **Check:** In the source agent’s Activity, find the move that was interrupted. Check the source’s setup log for a start between the two service restarts. Check the destination’s move receipt if the source still asks whether the copy arrived.
- **Cause:** The rollback started the source it had stopped for export. When its final write was lost, the next pass repeated the start and its after-start work.
- **Fix:** Upgrade. Recovery waits for the destination to close the move before automatically starting the source. A terminal failed receipt or your explicit decision can confirm rollback across restarts. If Docker cannot say whether a start took effect, Hatchabot checks again and hands the verified start to the normal after-start service. A later Stop stays in force. If Alerts still asks whether the move arrived, check the destination before choosing an answer.
- **Fixed in:** `v2.205.0` (HB-1665).
- **Code:** `src/orchestrator/transfer/migrate.ts` — `undoSource`, `resumeMigrate`.

### A full agent export silently loses its configured private-repository access
- **Check:** the agent references a repository deploy key, but the referenced secret is missing or empty. A full export must refuse before stopping or copying the source.
- **Cause:** the export treated an unavailable configured key as though no key were configured, producing an incomplete copy.
- **Fix:** report the missing configured credential before exporting. Repair or remove that configuration explicitly, then retry.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `exportAgent`

### A failed import leaves a partial agent or an agent permanently marked busy
- **Check:** writing the initial import settings or operation row fails before provisioning begins; a partial provisioning record remains or later actions report the agent busy indefinitely.
- **Cause:** initial records and the in-memory busy flag were set before entering the protected import rollback path.
- **Fix:** create the initial agent, settings and operation in one database transaction, acquire the busy flag only after it commits, and run operation callbacks inside the protected rollback path.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `importAgent`, `rollbackImport`; `test/transfer.test.ts`

### A move to another Hatchabot is refused: `An agent with id "…" already lives here`, and you have no such agent there
- **Check:** on that server, another account has an agent with the same id (`hatchabot list --all`, as the host owner). Download a copy and restoring it there, under your account, works.
- **Cause:** the check before a move looked for that id across every account, while the import it protects only refuses one under the same account. Nothing would have collided: container names carry the agent's own unique id.
- **Fix:** upgrade the server you are moving to. On an older version, use Download a copy and restore it there.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/transfer/migrate.ts` — `preflight`; `src/orchestrator/transfer/transfer.ts` — `importAgent`

### A refused move said "Your agent is unchanged", and then Delete said its bot is "NOT parked" because of a copy
- **Check:** the agent was stopped or asleep when the move started, and nothing has started it since; the Delete dialog says "A copy of it was downloaded", though you downloaded nothing.
- **Cause:** a move makes its copy with the same step Download uses, which marks the agent as having a copy elsewhere. Undoing the move left the mark, so Archive and Delete treated the bot as the copy's: a pool bot left the pool, and a pasted bot's token was dropped.
- **Fix:** upgrade: an undone move puts the mark back as it was. On an older version, press Start once before Archive or Delete, which clears it. If the bot is already gone, add it again with its BotFather token.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/transfer/migrate.ts` — `undoSource`, `exportedBefore`; `src/orchestrator/lifecycle/archive.ts` — `copyElsewhere`

### A failed move said "Your agent is unchanged" or "rolled back", but the agent is STOPPED
- **Check:** the agent's trail has `migrate.restart_failed` or `move.source_restart_failed`; it was running before the move.
- **Cause:** a move stops the agent first. When the move failed and starting it again failed too, that second failure was dropped and the message was the one for a clean undo, with no alert.
- **Fix:** press Start, or Rebuild if the old container is the fault (a pruned image, a taken port). Since the fix both kinds of move say it did not start again and their operation shows as failed. The agent's tile reads "Stopped: it did not start again", the reason is on its page and in Alerts until it next runs, and the owner of a move a restart undid is told on their chat app. The agent stays on the machine it was on, stopped, and Start, Rebuild, Move, Archive and Delete all work: nothing waits for a choice. On an older version a restart's undo that could not start it was held on the agent's page with Try again, refusing all of those until it started; upgrading makes Try again end it either way.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/transfer/migrate.ts` — `undoSource`, `migrateSteps`; `src/orchestrator/transfer/moveHost.ts` — `putBack`, `NOT_STARTED`, `endPutBack`, `tellNotStarted`; `src/store/store.ts` — `markNotStarted`; `web/app/operations.js` — `agentAttention`; `web/app/home.js` — `v2Status`

### Move refused: "A rebuild of this agent is not over yet"
- **Check:** its tile reads "Waiting its turn to rebuild", or another rebuild in the fleet is holding the queue, or a rebuild queued before Hatchabot restarted is held back by a budget's pause (its row in `operations`, kind `rebuild`, still `queued`).
- **Cause:** a rebuild carries a change that only a new container picks up. Before the fix a move could begin under it, which called the rebuild off, and if the move was then undone the agent ran on without that change, with nothing saying one was still owed. A move to another Hatchabot undone that way started the old container again with the change still owed, not applied while it ran. A rebuild queued before a restart and held by a budget pause has no worker until the pause settles, only its record, and the check looked at the workers alone.
- **Fix:** wait for the rebuild, then move it. One held by a budget pause runs once the pause settles (the next budget pass).
- **Fixed in:** `v2.173.0` (a move to another machine); — `v2.211.0` (HB-0489) (a move to another Hatchabot, and a rebuild kept queued across a restart for both)
- **Code:** `src/orchestrator/transfer/moveHost.ts` — `moveInner`, `rebuildWaiting`; `src/orchestrator/transfer/migrate.ts` — `rebuildWaiting`; `src/orchestrator/transfer/moves.ts` — `rehost`, `rebuildPending`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `rebuildPending`, `kickRebuild`, `stoppedWhileQueued`

### Archive answered "Another operation is already running", and the agent ended up running on another machine
- **Check:** the agent's trail shows `agent.archiving` and then the move's steps within a few minutes of each other; **Save conversation to memory first** was ticked, and a move was pressed while that ran.
- **Cause:** an archive's memory turn runs before it takes the agent's lock, and only Rebuild knew to check for it. A move started in that window stopped the agent mid-turn, so the conversation was not saved and the archive was refused.
- **Fix:** upgrade: a move is refused while the turn runs. On an older version, archive the agent again where it now is; tick the same box, so it saves what the cut-off turn did not.
- **Fixed in:** `v2.173.0`
- **Code:** `src/api/agentChecks.ts` — `refuseAgentWork`; `src/api/data/transferRoutes.ts` — `'/v1/agents/:id/move-host'`, `'/v1/agents/:id/rehost'`

### A master's Proposals list shows another master's proposals, and Dismiss or Merge says it is not found
- **Check:** you opened one master's 📥 Proposals, then another's before the first list loaded; the list shows the first master's children's proposals under the second master's name.
- **Cause:** the first master's slow answer was drawn in the dialog of the master open since, and its buttons sent those proposals to the open master.
- **Fix:** close the master's Proposals and open it again. Since v2.168.0 an answer for a master no longer open is dropped.
- **Fixed in:** `v2.168.0`
- **Code:** `web/app/templates.js` — `loadMasterProposals`, `resolveProposal`

### Push definition changed a child whose restore was interrupted ("is being put right")
- **Check:** after a restart, a child's page says its restore or move was interrupted and is being put right (Alerts), yet a Push definition from its master reported it pushed; the child's files are then a mix of the restore's and the master's, and its setup values changed under the recovery. Only before v2.166.0.
- **Cause:** the push checked that each child was RUNNING and not busy in memory; after a restart the in-memory busy flag is empty, while the operation on disk still protects the half-written files. Every other file-writing action also asks the operation on disk.
- **Fix:** upgrade. A child under an unfinished operation is now refused in the operation's words and named in the push's result while the others are pushed; a master under one is refused up front. Let the operation finish (or choose on its page under Alerts), then push again. For a child already written into, restore its snapshot "before its setup values or definition changed" (one taken on v2.191.0 or older is listed as "manual snapshot", without "kept", before v2.193.0) once the operation is over.
- **Fixed in:** `v2.166.0`
- **Code:** `src/api/agentChecks.ts` — `refuseAgentWork`; `src/api/agents/definitionRoutes.ts` — `/v1/agents/:id/push-definition`; `src/orchestrator/coordination/operations.ts` — `operationRefusal`

### After Push definition, a child has the master's old SOUL.md with its new AGENTS.md
- **Check:** the master's files were saved while the push was reading them (two tabs, or the Definition editor while a push ran).
- **Cause:** the push read the master's two files one after the other without holding the master, so a save between the reads went into the push half done.
- **Fix:** upgrade and push again. Since this release a save during the push's reads is refused as "Another operation is already running"; save again once it is done.
- **Fixed in:** `v2.171.0`
- **Code:** `src/api/agents/definitionRoutes.ts` — `'/v1/agents/:id/push-definition'`

### Setup values: Apply says the write failed, and SOUL.md has the new values while AGENTS.md and the stored values have the old
- **Check:** the agent runs on a runner (or its machine's Docker stopped answering) at the moment of the Apply.
- **Cause:** a file whose write failed with an error was put back, but a write that broke off (the connection lost mid-call) skipped the putting back.
- **Fix:** upgrade, then Apply again, or restore the snapshot "before its setup values or definition changed" (one taken on v2.191.0 or older is listed as "manual snapshot", without "kept", before v2.193.0). Since this release both kinds of failure put back what was written, including a file that landed just before the connection was lost (in a Push definition to a child too); a file that cannot be put back is named, with the snapshot to restore.
- **Fixed in:** `v2.171.0`
- **Code:** `src/api/agents/definitionRoutes.ts` — `'/v1/agents/:id/params'`, `'/v1/agents/:id/push-definition'`

### Setup values: an optional choice cannot be cleared ("must be one of: …")
- **Check:** the field is a choice that is not required, and the value sent is blank.
- **Cause:** a blank choice was checked against the list of options before anything else, so clearing it was refused; the form also had no blank to pick.
- **Fix:** upgrade: a blank clears an optional choice, and the forms offer "(none)" for it. A new agent's form still starts such a choice on its default (matched to its option whatever the case) or else its first option; "(none)" picked there leaves the value blank.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `resolveParamValues`; `web/app/values.js` — `renderSetupValues`; `web/app/templates.js` — `collectParamValues`, `choiceStart`, `submitParamForm`

### `hbt import --no-telegram` brought the agent's bot back
- **Check:** the file was a full copy (a Download); the CLI said "restored".
- **Cause:** "no Telegram" applies only to templates and was silently ignored for full copies.
- **Fix:** a full copy always brings its bot. For a new agent with no bot, export a template and import that.
- **Fixed in:** `v2.153.0`
- **Code:** `src/api/data/transferRoutes.ts` — `'/v1/agents/import'`

### After importing a downloaded agent, your first message to its bot gets a pairing code
- **Check:** the agent came from a Download (a full copy) or a move; Members shows you as owner with no Telegram; a knock card (or `hatchabot pairing <agent>`) shows your request.
- **Cause:** an import drops the previous owner's Telegram from the owner's seat but started nothing to watch for yours, so your first message waited for approval by hand.
- **Fix:** upgrade: the owner's seat takes your Telegram when this machine already knows it, and otherwise your first message is claimed for half an hour after the import, as with a new agent (never the previous owner's). Until then, approve your own request from the knock card.
- **Fixed in:** `v2.169.0`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `watchOwner`; `src/orchestrator/transfer/copies.ts` — `watchImportedOwner`

### Clone failed, and cloning again says the name is taken
- **Check:** the first Clone answered with an error, and the agents list shows an agent with the clone's name that never built (Provisioning or failed), with no runtime.
- **Cause:** the clone was made first and its settings (environment variables) copied after; when a copy failed, the half-made clone and the secrets copied so far were left behind.
- **Fix:** upgrade: a failed clone is undone completely and says "Nothing was kept". Until then, delete the half-made clone, then clone again.
- **Fixed in:** `v2.160.0` (#165)
- **Code:** `src/api/data/transferRoutes.ts` — `'/v1/agents/:id/clone'`

### Cloning an agent with a long name: "Give the agent a name of 1 to 64 characters."
- **Check:** the agent's own name has 58 characters or more, and you took the name offered for the clone (or gave `hatchabot clone` none).
- **Cause:** the name offered was the agent's with " (copy)" after it, which went past the 64 characters a name holds.
- **Fix:** give the clone a shorter name. After upgrading, the name offered is cut to fit.
- **Fixed in:** `v2.212.0`.
- **Code:** `src/domain/copyName.ts` — `copyName`

### A clone is missing some of its source's daily notes, and the message did not say so
- **Check:** in the source agent's Files, a folder under `memory/` (or a note) cannot be opened by the agent (its permissions were changed by hand or by a tool).
- **Cause:** the memory reader passed over a folder it could not open without listing it, and a note it could not read stopped the whole copy of the daily notes.
- **Fix:** upgrade: such a folder or note is named in the clone's message with the reason it stayed behind. Fix its permissions in the source and copy the notes across, or clone again.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `readCloneMemory`; `web/app/templates.js` — `cloneAgent`

### An agent’s own download fails to import with “incompatible version (openclawVersion)”

- **Symptom:** Hatchabot saves the agent’s copy, then restore rejects its OpenClaw version before creating the agent.
- **Check:** look for `(openclawVersion)` in the error. Check the source image’s OpenClaw label in Settings → Advanced → Runtime images. Older importers had a 40-character limit.
- **Cause:** a supported release label with a long prerelease name can exceed the old archive field limit.
- **Fix:** upgrade the receiving Hatchabot and import the same download.
- **Fixed in:** `v2.205.0` (HB-1668).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `exportAgent`, `ManifestSchema`.

### A downloaded copy of an agent will not import: "That export is malformed … (agent.model)" or "(agent.persona)"
- **Check:** for agent.model, the agent was held on its model when its AI source's default changed, and that model's name is over 64 characters; for agent.persona, the agent was made from a template whose setup answers fill its description past 8,000 characters.
- **Cause:** a hold pins the model the agent runs as its own, and a copy read an agent's model only up to 64 characters. A template's description could be filled past the 8,000 characters a copy reads.
- **Fix:** upgrade: the model is read up to 256 characters (and dropped, not refused, where the destination's source does not offer it). For the description, shorten the agent's description, and download it again; since this release setup answers that fill it past 8,000 characters are refused ("the description would be over 8,000 characters").
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `importAgent`; `src/orchestrator/transfer/template.ts` — `renderPersona`, `MAX_PERSONA_CHARS`

### After a failed move ("couldn't import it: proxy timed out"), the agent runs on both machines
- **Check:** both servers list the agent RUNNING after a move that said "couldn't import it … Your agent is unchanged"; the error text is a proxy's timeout, not a Hatchabot reason; messages to the bot are answered twice, or the two copies alternate.
- **Cause:** the import's reply was a proxy's 408 or 499 timeout with a JSON `error` body. It was read as the other server refusing, so the source restarted without asking whether the import had finished.
- **Fix:** stop and delete one copy (usually the source). Upgrade so later moves ask the other server first.
- **Fixed in:** `v2.153.1`
- **Code:** `src/orchestrator/transfer/migrate.ts` — `isDefiniteRefusal`

### A move to another Hatchabot "could not be confirmed"; the agent stays stopped and Start is refused
- **Check:** `GET /v1/operations?agentId=<id>` shows `kind: "migrate"`, `status: "held"`.
- **Cause:** the import's answer was lost (a restart, a dropped connection, a proxy timeout) and the other server hasn't said whether the agent arrived; starting this copy could leave two copies polling one bot.
- **Fix:** wait (it asks again every 10 minutes), or check the other server and choose "It is running on … — keep this copy stopped" or "It is not on … — keep it here".
- **Fixed in:** `v2.154.0`
- **Code:** `src/orchestrator/transfer/migrate.ts` — `resumeMigrate`, `recoverMigrate`

### A move the other Hatchabot refused still says it "could not be confirmed", and asking again never settles it
- **Check:** the held `migrate` operation's peer is a Hatchabot of v2.154.0 or later, and on that server `/v1/moves/<move id>` answers `{"state":"failed"}` to its owner, while the service log there shows the 10-minute question as a `401` on `GET /v1/moves/…`.
- **Cause:** the source asks with the peer token that server gave it for moves, which opened only the import routes. The receipt route answered 401, which reads as "no answer", so a move the destination knew had failed stayed held. A second request under the same move id from another account could also write its outcome over the first one's receipt.
- **Fix:** upgrade the destination: the peer token may read its own move receipts (and nothing else), and a receipt is written only by requests of the account that made it. Until then, check the other server and choose "It is not on … — keep it here".
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/signIn/auth.ts` — `REHOST_MOVE_RECEIPT`, `cliBearer`; `src/orchestrator/transfer/migrate.ts` — `receiveMove`, `moveState`

### "Move to another Hatchabot" is refused: "This server's runtime image is OpenClaw X, older than the agent's Y", though the agent runs X
- **Check:** this machine's default image was upgraded and the agent has not been rebuilt since; its icon's tooltip names the older OpenClaw version.
- **Cause:** the preflight sent this machine's default image's version, not the version the agent's own container runs.
- **Fix:** upgrade: the preflight sends the agent's own version, as the move's file does. Meanwhile, upgrade the other server's image.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/transfer/migrate.ts` — `migrateSteps`

### A move to another Hatchabot said "the agent DID arrive and is running there", but nothing there uses its bot
- **Check:** the other server has an agent with the same short name (slug) that answers on a different bot, and its own import of this agent failed afterwards. Check who owns that agent and whether the restore returned 429 at the destination's capacity limit.
- **Cause:** when the import's answer was lost (a proxy timeout), a RUNNING agent with the same slug there was taken as proof of arrival, even while the move's own receipt said its import was still under way. A capacity refusal could also leave no receipt, and the list could include another owner's shared agent.
- **Fix:** upgrade: while the receipt says the import is under way, the move waits for it (and is held, asked again every 10 minutes, if it does not settle). The destination now records admission refusals against the move id. The mover accepts a list entry only when its owner matches the account identified by the destination at preflight and its bot matches the one being moved. For an agent already affected: check the other server; if it is not there, choose "Runs here again" on this copy, then start it.
- **Fixed in:** `v2.168.0` for an import still under way; admission refusals and list ownership: `v2.205.0`.
- **Code:** `src/orchestrator/transfer/migrate.ts` — `destinationHasAgent`, `moveState`

### After a restart, an agent you were importing is gone: "Import interrupted — import the file again"
- **Check:** the agent's operation is `kind: "import"`, `status: "rolled_back"`.
- **Cause:** the restart cut the import off before the agent was running; a half-imported agent is removed, never started.
- **Fix:** import the same file again.
- **Fixed in:** `v2.154.0`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `resumeImport`, `rollbackImport`

### After an interrupted import, a container or volume of the agent is left behind, or its repo's deploy key is still stored
- **Check:** the import's operation is `rolled_back`, yet `docker ps -a` or `docker volume ls` lists a runtime of the agent's slug that no agent owns; or the secrets table still holds a `git/…` key no data source names.
- **Cause:** before `v2.168.0` the restart's undo knew only the runtime whose name had been saved and only the agent's environment secrets. A restart inside the first provision left its new runtime unnamed in the registry, and the repos' imported deploy keys were not collected before their rows were deleted.
- **Fix:** upgrade: the undo works out the runtime's name as the import does, and deletes the repos' keys with their rows. A runtime left by an older release can be removed with `docker rm -f` and `docker volume rm` once no agent uses it.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `resumeImport`, `rollbackImport`

### Import says the Telegram bot is a spare in this machine's pool
- **Check:** look for the bot's username under Settings → Messaging → Telegram. It may have entered the pool while the file was importing.
- **Cause:** an import and an agent taking a spare would share the same Telegram identity. Earlier releases checked the pool before writing the channel secret and could miss a bot parked during that wait.
- **Fix:** to use that bot for the import, remove it from the pool and import again. To keep it as a spare, leave it in the pool. If the import claims the channel first, Settings and the pool-stocking CLI refuse to park the live bot. If the import loses, it rolls back. When Activity shows “Cleanup is waiting”, keep the source stopped, restore access to the runtime and secret store, then choose **Try again** on that operation.
- **Fixed in:** `v2.205.0` (HB-1794).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `checkImportPoolBot`, `importAgentInner`

### A restore arrives just after a long-delayed move was reported as failed

- **Check:** Compare the first restore attempt with the time the destination first reported failure. Was the original receipt already more than 90 days old when that reply arrived?
- **Cause:** Closing the receipt kept its original date. The next restore could expire it immediately and start the agent there after the source had restarted.
- **Fix:** If both copies are running, stop the source copy. Upgrade the destination. It now refuses deliveries under that move id for 90 days from the first confirmed failure. On upgrade, receipts already closed get a full window from the upgrade. If the receipt has expired, leave the source stopped and check the destination’s Activity for the import and any onward moves.
- **Fixed in:** `v2.205.0` (HB-1837).
- **Code:** `src/store/moveReceiptStore.ts` — `moveState`, `insertMoveReceipt`.

### After a failed move to another Hatchabot, the agent runs on both servers (two copies answer the same bot)
- **Check:** the source's move said "The transfer to … failed (it answered 504 …). Your agent is unchanged.", yet the other server shows the agent RUNNING; the source runs a version older than v2.158.1. A second cause needs two Hatchabot processes on the destination's one data folder: the source runs v2.158.1 or newer, and the destination's log shows the move's restore request twice (a proxy resent it), the second import failing and undone. A third cause needs only one destination process: its log shows the restore request twice, the resent one's import making its agent first and being undone while the first request was still unpacking its file, then the first request's import landing. A fourth cause needs only one destination process too: its log shows the restore request twice or more, the first one's import undone (or the request refused) while a resent one was still unpacking or checking its file, then the resent one's import landing; the destination goes on answering `failed` for that move. Also check for a 201 and a worded 400 under the same move id. The mover may have received only the refusal, or the stored receipt may say `failed` while its import operation says it succeeded.
- **Cause:** the source read the destination's empty agent list as "the import rolled back" — but the import makes its agent row only after looking at the image, so it was still on its way to RUNNING. The second cause: the resent request's import replaced the first request's on the move's receipt (its look found no import attached, the other process attached the first's, then its write replaced it), so when the resent import was undone the destination answered "failed" for a move whose first import landed (HB-1774). One Hatchabot process never does this: its look and its write run with nothing between. The third cause: the destination answered "failed" from the resent request's undone import while the request that reserved the move's id was still on its way, and that request's import then landed (HB-1775). The fourth: a resent request attached its import only while none was attached, so one that landed after another import was attached and undone was never followed, and the undone import answered `failed` for good; and only the request that reserved the move's id counted as still on its way (HB-1786). A 400 describes one restore. Older movers restarted immediately on that answer even if another delivery landed. A losing reserver could also overwrite a successful repeat’s stored outcome, exposed after its operation was pruned (HB-1798).
- **Check for a late delivery or a restart:** compare the times of the failed receipt poll and any later restore under that id. Look for a second destination process, a restart while a repeat was unpacking, or an import whose clean-up is still held.
- **Cause on earlier destinations:** each process counted only its own requests. A repeat could lose its link to the move at restart, and an id stayed open after the mover got a definitive failure. A callback more than 90 days old could also update a new reservation of its old id.
- **Fix:** if both agents are running, stop the source copy and keep the destination copy. Upgrade both servers. The destination now records each request and its operation on disk. A pending request, live import or held clean-up keeps failure provisional across processes and restarts. For a move that really failed, a later restore gets HTTP 409 with “This move ID cannot accept this delivery. Keep your copy on the source server.” That refusal creates no agent. Keep the source copy and start a new move to try again. A linked import that can still land or owes cleanup keeps its reservation past day 90. A successful import starts a fresh 90-day window, including after recovery. During that window the mover can still see the arrival after the agent moves onward or the destination downgrades to a release that reads only the primary operation. A receipt poll closes a failed reservation. When the first delivery is still on its way, the source can ask the destination to close the move before admitting it.
- **Fixed in:** `v2.158.1` for the empty-list case; duplicate delivery, restart recovery, definitive failure and receipt reuse: `v2.205.0` (HB-1774, HB-1775, HB-1785, HB-1786, HB-1793, HB-1795–HB-1798).
- **Code:** `src/orchestrator/transfer/migrate.ts` — `destinationHasAgent`, `receiveMove`, `moveState`; `src/store/moveReceiptStore.ts` — `insertMoveReceipt`, `linkMoveOperation`, `attachMoveOperation`, `setMoveOutcome`, `endInterruptedMoveLeases`

### Repeated move preflights fill the destination database or an older move id is refused

- **Check:** Look for repeated successful move preflights for one destination account. On an older destination its unused offers can accumulate for 90 days. On an updated destination a restore with an older id may answer “This move ID cannot accept this delivery.”
- **Cause:** Each successful preflight requesting a move id creates an offer. The destination now keeps up to 16 for each account when it issues an offer. It drops unusable offers first, then the oldest unused ones, so repeated preflights can still obtain usable ids.
- **Fix:** Upgrade the destination to bound new offers. If an older id was evicted, check Alerts on the source and settle that move before starting a fresh one. A restore already admitted keeps its receipt.
- **Fixed in:** `v2.206.0` (HB-1847).
- **Code:** `src/store/moveReceiptStore.ts` — `offerMove`, `insertMoveReceipt`.

### New move ids for one destination account keep getting refused

- **Check:** Look for repeated first deliveries or cancellations on that account. Each first delivery can leave a receipt even when the import was refused before it created an agent.
- **Cause:** The destination keeps up to 128 receipts and 128 cancellation proofs per account on new admissions. At the receipt limit it refuses a first delivery with HTTP 409. At the cancellation limit a new cancellation answers `unknown`. An upgrade preserves existing records, including accounts already over a limit.
- **Fix:** Settle the outstanding move in Alerts. Fresh admissions have room again as records expire after 90 days. An active delivery keeps its receipt until it finishes. Existing proofs remain available when an account is full.
- **Fixed in:** `v2.206.0` (HB-1847).
- **Code:** `src/store/moveReceiptStore.ts` — `insertMoveReceipt`, `moveStatus`.

### A move stops the source and waits indefinitely for the restore reply

- **Check:** Activity on the source still shows the move running after export. Alerts offers no settlement choices. Check the destination's Activity to see whether it is still importing.
- **Cause:** The destination could hold the connection open before sending headers or partway through its reply. The source waited indefinitely before checking whether the agent arrived.
- **Fix:** Upgrade the source. By default it allows five minutes for the restore plus upload time at 256 KiB per second of archive data. Each subsequent receipt check, agent search and cancellation has 20 seconds to answer, including the response body. The source stops reading any of these replies after 1 MiB. A timeout or an oversized restore reply sends it through the same checks. It asks for cancellation if the destination reports an unknown move and an empty search. If the outcome is still uncertain, the source stays stopped and Alerts offers the owner settlement choices.
- **Fixed in:** `v2.206.0` (HB-1844).
- **Code:** `src/orchestrator/transfer/migrate.ts` — `postRestore`, `destinationHasAgent`.

### Moves across a slow link repeatedly time out during upload

- **Check:** Compare the archive size in the source log's `migrate.exported` event with the link's sustained upload speed. For a 128 MiB archive at 128 KiB/s the upload alone takes 1,024 seconds. The default deadline for that archive is 812 seconds. Check the destination's Activity for an import before retrying.
- **Cause:** The source budgets upload time at 256 KiB/s by default. A healthy slower link can still be transmitting when the restore deadline expires.
- **Fix:** Settle the current move in Alerts. Before the next move, set `HATCHABOT_MOVE_UPLOAD_KIB_PER_SECOND=128` on the source for a 128 KiB/s link, or choose a lower value for more time. Restart Hatchabot after editing its settings file. At 128 KiB/s that archive gets 1,324 seconds for upload and import together.
- **Fixed in:** `v2.206.0` (HB-1844).
- **Code:** `src/orchestrator/transfer/migrate.ts` — `postRestore`. `src/config/envCatalog.ts` — `envSettings`.

### Alerts says Hatchabot could not record the move outcome

- **Check:** Look for a database write error on the source after the archive was sent. Check Activity on the destination for an import or a running copy.
- **Cause:** The source could not save the settlement. Earlier releases could mark the move failed and allow Start while the destination was still importing.
- **Fix:** Resolve the source database write error. Use **Check the destination again** in Alerts. Hatchabot also retries a held move every ten minutes. If the database also refused the fallback write, the move can still show as running. The next ten-minute pass checks it once its worker has released the agent and SQLite accepts writes. Leave the source stopped while waiting.
- **Fixed in:** `v2.206.0` (HB-1844 review).
- **Code:** `src/orchestrator/coordination/operations.ts` — `recordUnexpectedOperationError`. `src/orchestrator/transfer/migrate.ts` — `resumeMigrate`.

### A timed-out or refused move stays stopped while the destination looks empty

- **Check:** Open Alerts on the source agent. On the destination, check for the agent and for an import still in progress. A proxy or a paused server can deliver the file after the source has finished checking.
- **Cause:** Earlier movers could restart after two empty searches, or after a refusal from a server without receipts. A delayed delivery could then start a second copy.
- **Fix:** Upgrade both servers. The source asks the destination to cancel an unused move id for this account. A missing receipt whose history may have expired leaves the source stopped. An unfinished move with an older reusable id also stays stopped after a source restart if the destination can only confirm failure. Once the destination records that decision, late deliveries are refused and a previously running source can restart. While the destination is unreachable, choose **Ask again** when it comes back or let Hatchabot retry in ten minutes. Choosing **It is not on …** also requests cancellation. If the peer cannot confirm, leave the source stopped. If you find the agent on the destination or on a server it moved to, keep that copy and choose **It is running on …**. To block a queued delivery, disconnect the destination from the network, restart Hatchabot there and revoke the move token before reconnecting. Check Activity for unfinished imports and onward moves. Confirm in Alerts only after checking there is no other copy and delivery is blocked. An inconclusive retry keeps the confirmation available. If both copies already run, stop the source copy.
- **Fixed in:** `v2.205.0` (HB-1836).
- **Code:** `src/orchestrator/transfer/migrate.ts` — `destinationHasAgent`, `resumeMigrate`. `src/store/moveReceiptStore.ts` — `moveState`, `insertMoveReceipt`.

### A failed move keeps saying it is running after its restore was refused or rolled back
- **Check:** the destination received a repeat restore with the move id and `?async=1`. The background runner rejected it before starting the import. The earlier import was undone and its agent row is gone. On a first restore, check for a rolled-back import with a database lock error and an empty operation id on the receipt.
- **Cause:** the repeat held the move id while waiting for its import, and the runner's rejection skipped the callback that releases it. An attach that threw could also leave a first request recording its failure against an operation id the receipt never acquired.
- **Fix:** upgrade the destination. A rejected background request releases its hold as soon as admission fails. A restore retries a busy database write before answering, with the outcome and lease release in one transaction. A first request whose attach failed records its rollback while the receipt still has no operation.
- **Fixed in:** `v2.205.0` (S7 reviews 41 and 43)
- **Code:** `src/api/data/transferRoutes.ts` — `registerTransferRoutes`; `src/orchestrator/transfer/migrate.ts` — `receiveMove`, `moveState`

### Restoring a copy answers "Something went wrong on the server", and the log says `UNIQUE constraint failed: agents.owner_id, agents.slug`
- **Check:** the log has `SQLITE_CONSTRAINT_UNIQUE`, "UNIQUE constraint failed: agents.owner_id, agents.slug", for a restore or an import, and the same file was restored a moment before (twice from the app, or a move's restore that a proxy resent); an agent of that id is there now, or the other import was undone.
- **Cause:** an import checked the agent's id before it waited on its image and bot checks, and wrote its row only after them. Another import of the same file made its row meanwhile, or was undone and left its record holding the id, so the row was refused by the database rather than with words.
- **Fix:** upgrade: the id is looked at again where the row is written, holding the database's write lock. A live agent of it is refused with "An agent with slug "…" already lives here." (400), and an undone one's record makes way, so that import goes on. On an older version, the agent that landed is the one; import again only if none did. For a move, upgrade the source too. Older movers asked after a generic 500 but restarted on a worded 400 even when another delivery landed. The upgraded mover checks what became of the move before restarting.
- **Fixed in:** `v2.205.0` (HB-1784)
- **Code:** `src/orchestrator/transfer/transfer.ts` — `slugMakesWay`, `importAgent`

### Importing a downloaded copy says "This copy was saved by OpenClaw 2026.7…; this machine would run it on 2026.9…, which cannot read it"
- **Check:** the copy's OpenClaw version is older than 2026.8 and this machine's image is 2026.8 or newer (the message names both).
- **Cause:** the import's version check was inverted: it refused the normal upgrade and let a newer copy onto an older image.
- **Fix:** upgrade Hatchabot and import again.
- **Fixed in:** `v2.158.1`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `importAgentInner`

### A move is refused: "No matching AI source: … goes on the ⭐ Default source …, not …"
- **Check:** the destination has a ⭐ Default AI source of another vendor than the agent's, and also a source of the agent's vendor.
- **Cause:** an arriving agent goes on the destination's ⭐ Default source. Before `v2.168.0` the move's check named the matching source instead, so it approved a move that then ran (and billed) on the Default, a local agent included.
- **Fix:** the refusal offers that server's source of the agent's vendor: say yes to **Move onto …** (CLI: the `--profile <id>` it prints, `hatchabot rehost <agent> <server> --profile <id>`) and the agent lands on it. Or make the matching source the ⭐ Default there and move it again.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `importProfile`; `src/orchestrator/transfer/migrate.ts` — `preflight`, `migrateAgent`, `sourceChoiceFrom`; `web/app/moves.js` — `rehostAgent`

### Importing an agent's own download says "That export is malformed or from an incompatible version (ai.model)" or "(envVars)"
- **Check:** the agent's AI source names a model id longer than 64 characters (Settings → AI), or the agent has more than 64 environment variables (Advanced → Environment).
- **Cause:** the source machine accepted both, but the import read model ids up to 64 characters and at most 64 variables, so a valid agent's own copy was refused.
- **Fix:** upgrade the machine you import on; the same file then imports. The AI source's model is only a hint there, and an import takes up to 256 variables. From v2.160.0 an agent can have at most 64 variables set (an older one with more keeps them).
- **Fixed in:** `v2.160.0` (#162, #141)
- **Code:** `src/orchestrator/transfer/transfer.ts` — `ManifestSchema`; `src/domain/envPolicy.ts` — `MAX_AGENT_ENV_VARS`, `MAX_IMPORTED_ENV_VARS`

### A downloaded copy of a large agent will not import: "That file isn't a Hatchabot export (or is too large)", though the download worked
- **Check:** the agent's saved state is close to the limit (about 201 MB compressed) and it has large environment values (Advanced → Environment: many, or values of several KB).
- **Cause:** the export set aside 8 KB for everything but the state, but an agent may have 64 environment values of 8 KB each. Near the limit, the file came out over the 256 MB an import reads back. In v2.178.0 the export began measuring the settings, including environment values and any bot token, before stopping the agent. That release refused a state that would exceed the import limit.
- **Fix:** upgrade both installations to a build with the large-download fix (HB-0066) and download again. Larger copies now store the compressed volume separately from the settings. An older file that already exceeds the legacy import limit needs a fresh download. If the settings alone exceed 256 MiB, reduce the largest environment values and try again.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `stateAllowance`, `exportAgent`, `tooLarge`, `NO_ROOM_BYTES`

### After a move or an imported download, the agent has no setup fields, its app has no Update or Stop app, or its browser and event-triggered tasks are off
- **Check:** the copy was made by a release before `v2.168.0`; on the source the agent had setup fields (Setup), an app (Apps), or the browser or event-triggered tasks switched on.
- **Cause:** a full copy carried the volume but not the setup fields with their values and placeholder text, the app's record, or the per-agent switches (browser, event-triggered tasks, rich messages, group access, file limit). The import's second provision then wrote those switches off over the restored config.
- **Fix:** upgrade both servers, then move or download it again; a part that fails its own checks is left out and named in the log (`import.parts_dropped`). On an older copy, set the switches again, and install the app again from its repo.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `exportAgent`, `importAgent`, `ManifestSchema`

### A restored or moved agent has less memory than it had: its class gave it more
- **Check:** the agent was in a class with a memory cap or swap allowance, and had none of its own; after the import it runs on the machine's default (3 GB unless set).
- **Cause:** a downloaded copy carried only the agent's own memory cap and swap, and the class does not travel.
- **Fix:** upgrade on the machine that makes the copy. Until then, set the agent's own cap (its Advanced tab → Memory cap) after the import. Since this release the copy carries the class's budgets when the agent has none of its own, held to the destination's rules.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `exportAgent`, `importedLimits`

### After moving an agent to another machine, a git data source removed earlier still has its deploy key there
- **Check:** removing the repo said its key could not be taken off yet (the agent was restarting or its machine not answering), so `data_source_removals` in the store still lists it; the agent was then moved, and on the new machine `ls ~/.openclaw/.ssh/<mount>_deploy` in the agent still finds the key.
- **Cause:** a scrub left to do was retried at a start, a wake or a rebuild, and a move runs none of them: the key rode the copied volume and the moved agent could still use it.
- **Fix:** upgrade: a move scrubs what is left on the copied volume before the agent starts on the new machine, and records it done once the move is settled (a move undone leaves it recorded for the source's next start). For an agent moved before, Stop and Start it (the start retries the scrub), and delete the deploy key on the git host as the page says.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/transfer/moveHost.ts` — `completeOnTarget`, `scrubRemovedDataSources`

### Share, Clone or New child: "… is there but could not be read — nothing was exported"
- **Check:** inside the agent, `ls -l ~/.openclaw/agents/<slug>/agent/` shows the named file with odd permissions, or as a folder; or the agent is not running properly.
- **Cause:** its SOUL.md, AGENTS.md or MEMORY.md is there but could not be read. Before v2.160.0 the file went into the copy empty, so the copy had no persona or no instructions.
- **Fix:** make the file readable again (or remove the folder in its place), or restart the agent, then try again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `exportTemplate`; `src/orchestrator/files/snapshots.ts` — `readCoreFile`

### Share, Clone or New child: "Its files use N setup fields; a template carries at most 24"
- **Check:** count the `{{placeholders}}` in SOUL.md, AGENTS.md and the description, plus the declared Setup fields.
- **Cause:** a template holds at most 24 setup fields. Before v2.160.0 the rest were cut off: the copy never asked for them and kept their `{{placeholders}}` in its instructions.
- **Fix:** write the fixed text in place of some placeholders, or remove the ones no copy needs, then try again. The message names the ones past the limit.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `collectParameters`

### A child or a recipient of a configured agent keeps the author's setup values, whatever they answer
- **Check:** the agent the copy came from has Setup values filled in; the copy asks for the fields, but its SOUL.md or AGENTS.md has the author's answers where the copy's should be.
- **Cause:** before v2.160.0 an export read the agent's files as they are, with its own values filled in, so the copy got the field list but no `{{placeholders}}` to put its answers in.
- **Fix:** upgrade and share or make the child (New child) again: an agent with Setup fields now travels as its placeholder layer. In a copy already made, change the text by hand or with Setup values after adding the placeholders back.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `exportTemplate`

### A shared copy of an agent with Setup fields is missing a change the agent made to its own AGENTS.md
- **Check:** the agent has Setup fields; its live AGENTS.md (or SOUL.md) has text the copy lacks, and that text was written by the agent itself or in its console, not saved in the app's Files editor.
- **Cause:** an agent with Setup fields travels as its setup version, `{{placeholders}}` and all, so a copy can give its own answers. A Files editor save updates that version; a change made any other way does not, and before v2.169.0 the copy left it out without a word.
- **Fix:** upgrade: Share a copy and Send to someone name the files that changed this way before anything leaves. To include the change, open the file in the agent's Files and save it there, putting `{{field}}` back wherever a copy should give its own answer; then share again.
- **Fixed in:** `v2.169.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `exportTemplate`; `web/app/templates.js` — `editedNote`, `personalCheck`, `openSendAgent`

### Import or New child: "… must be yes or no (true/false)"
- **Check:** the answer given for a yes/no setup field (from the CLI, a script, or the field's declared default) is not one of yes, no, true, false, on, off, 1, 0.
- **Cause:** before v2.160.0 any other answer, such as a misspelt "tru", was taken as no and turned the option off without a word.
- **Fix:** give yes or no; if the template's own default is the misspelt one, fix it in the master's Setup fields and share again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `resolveParamValues`

### New child, Import or Accept: a setup answer you cleared came back as the template's default
- **Check:** the setup form showed a default (some text, or ticked options) and you emptied it before Continue; the new agent's SOUL.md or AGENTS.md (or its Setup values) has the default.
- **Cause:** an emptied optional field was left out of the answers, and the server fills a missing answer with the field's default.
- **Fix:** clear it in the new agent's Setup values, which sends an emptied answer as empty. Since v2.168.0 the setup form does too, for a default you cleared.
- **Fixed in:** `v2.168.0`
- **Code:** `web/app/templates.js` — `submitParamForm`; `web/app/values.js` — `collectSetupValues`; `src/orchestrator/transfer/template.ts` — `resolveParamValues`

### New child, Import or Accept: a yes/no setup field whose default is "yes" (or "on", "1") starts unticked, and the agent gets no
- **Check:** the template's default for the field is written yes, on, 1 or in capitals, not "true".
- **Cause:** the form ticked the box only for a default of exactly "true", then sent "false" for the unticked box, though the server reads all of these as yes.
- **Fix:** tick it in the new agent's Setup values. Since v2.168.0 the form and Setup values read a default the way the server does.
- **Fixed in:** `v2.168.0`
- **Code:** `web/app/templates.js` — `paramYes`, `collectParamValues`; `web/app/values.js` — `renderSetupValues`; `src/orchestrator/transfer/template.ts` — `resolveParamValues`

### A choice in a template's setup fields is never accepted, or a template with two fields of the same key imports wrongly
- **Check:** the field's options in the template have spaces before or after them (`" daily"`), or two of its setup fields share one key.
- **Cause:** answers were compared trimmed against options that were not, so such an option could never be picked; and two fields of one key overwrote each other's answer. Before v2.160.0 both were accepted when the template was made or imported.
- **Fix:** upgrade: options are trimmed where they are declared and compared trimmed, and a template whose keys repeat is refused as malformed. Fix the repeated key in the master and share again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/domain/templateParams.ts` — `TemplateParamSchema`; `src/orchestrator/transfer/template.ts` — `parseTemplate`, `resolveParamValues`

### Importing a template with long setup answers says only "Import failed" (or, from v2.166.0, "The setup answers are too long to send together")
- **Check:** the template asks several setup questions and the answers are long (about five full-length answers of 2,000 characters, fewer if they hold many spaces or punctuation). In DevTools → Network the `POST /v1/agents/import?values=…` request has a very long address and the answer is a `431` with no body; the server log shows nothing, because Node refused the request before the app saw it.
- **Cause:** the setup answers travelled in the request's address, and Node refuses a request whose address and headers together pass 16 KB. The page showed the empty answer as a bare "Import failed"; v2.166.0 only refused before sending, saying how many characters were over.
- **Fix:** upgrade: the page sends the answers in the request body, ahead of the file (`application/vnd.hatchabot.import`), so every answer a template allows goes through. On an older version, shorten some answers and finish the rest in the agent's Overview after the import (Setup values). A script that still sends `?values=` keeps working within the address's limit.
- **Fixed in:** `v2.170.0` (`v2.166.0` refused in words)
- **Code:** `web/app/templates.js` — `IMPORT_WITH_VALUES`, `importAgentFile`; `src/api/httpPolicy.ts` — `IMPORT_WITH_VALUES`, `registerHttpPolicy` (the body parser); `src/api/routeContext.ts` — `IMPORT_HEAD_MAX_BYTES`, `takesAFile` (how much of a body the import route reads); `src/api/data/transferRoutes.ts` — `'/v1/agents/import'`; `scripts/ui/machine-and-model-defaults.js` — `importAnswersInBody`

### An agent made from a template cannot be edited or snapshotted: "SOUL.md is over 256KB", though the template was small
- **Check:** the template imported fine, but editing the agent's SOUL.md or AGENTS.md in the app says it is over 256KB, snapshots and Download copy refuse it, and the template file itself is a few KB. Its files use a setup field many times, and the answer given was long.
- **Cause:** a template's files were held to the core-file limit as written, with their `{{placeholders}}`; the file as rendered with the answers was not. A 9 KB file with 1,000 placeholders and a 2,000-character answer became a 2 MB SOUL.md.
- **Fix:** upgrade: the import, a Setup values edit and a push to derived children refuse a rendering over the limit before anything is made or written, naming the file. For the agent already made, give a shorter answer under Setup values, which renders the file again within the limit; or trim the master's file and share again.
- **Fixed in:** `v2.166.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `renderedTooBig`, `importTemplate`; `src/api/agents/definitionRoutes.ts` — the `'/v1/agents/:id/params'` and `'/v1/agents/:id/push-definition'` routes

### Setup values failed with "Write failed", and now SOUL.md has the new answer while AGENTS.md and the values panel have the old one
- **Check:** the agent's Setup values edit answered "Write failed" (a full disk, a runner that went to sleep part way); its SOUL.md shows the new answer, its AGENTS.md (or the Setup values panel) the old one.
- **Cause:** before v2.168.0 Setup values wrote SOUL.md, then AGENTS.md, and stopped at the first that failed: what was already written stayed, while the stored values were not changed.
- **Fix:** upgrade: a file that cannot be written puts back the ones already written, and the error says "Nothing was changed" (or names a file it could not put back: restore the agent's snapshot "before its setup values or definition changed" (one taken on v2.191.0 or older is listed as "manual snapshot", without "kept", before v2.193.0)). On an older version, apply the values again once the disk or machine is fine, or restore that snapshot.
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/agents/definitionRoutes.ts` — `'/v1/agents/:id/params'`

### Setup values change AGENTS.md but never SOUL.md (or the other way round) on an agent whose fields were declared on it
- **Check:** the agent has no imported setup layer (its fields were declared on it, a master), the file still has its `{{placeholders}}` in the Definition editor, and applying a value changes only the other file. The first Setup values edit happened while the agent's machine was struggling.
- **Cause:** before v2.168.0 the first edit seeded the agent's placeholder layer with `cat … || true`, which read a file that could not be read as missing. The layer was stored without that file, and every later edit left it alone.
- **Fix:** upgrade: a file that cannot be read refuses the first edit ("… is there but could not be read. Nothing was changed."), and nothing is stored. On an agent already affected, save the file once in the Definition editor (the saved text becomes its layer), then apply the values again.
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/agents/definitionRoutes.ts` — `'/v1/agents/:id/params'`; `src/orchestrator/files/snapshots.ts` — `readCoreFile`

### After Push definition, a child's Setup values no longer change its AGENTS.md (or SOUL.md)
- **Check:** the master's setup layer has only one of SOUL.md and AGENTS.md (the other file is not there on the master), the child's file still has its own text, and since the push, applying a value on the child changes only the file the master has.
- **Cause:** before v2.168.0 a push stored the master's layer as the child's whole layer. The file the master has none of was rightly left alone on the child, but its placeholder layer was dropped, so later Setup values had nothing to render it from.
- **Fix:** upgrade: the child keeps its own layer for a file the master does not push. On a child already affected, save that file once in its Definition editor with its `{{placeholders}}` (the saved text becomes its layer), then apply the values again.
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/agents/definitionRoutes.ts` — `'/v1/agents/:id/push-definition'`

### After merging a child's proposal, the master's AGENTS.md holds only that proposal
- **Check:** the master's AGENTS.md is just a `<!-- distilled from <child>, <date> (proposal <id>) -->` block (no `(proposal …)` before v2.178.0) and the lesson under it; its Snapshots have no `pre-edit` from that merge, or one that is missing AGENTS.md. The master's machine was struggling (a runner asleep, Docker slow) at the time.
- **Cause:** before v2.168.0 the merge read AGENTS.md with `head … || true`, so a file that was there but could not be read was taken as empty, and the merge wrote the proposal alone over the playbook.
- **Fix:** upgrade: a read that fails refuses the merge ("Couldn't read the master's playbook: … Nothing was merged; the proposal is still waiting."). On an agent already affected, restore the newest snapshot that has the full AGENTS.md, merge the proposal again, and only then push to the children.
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/chat/memoryRoutes.ts` — `'/v1/agents/:id/proposals/:pid/resolve'`; `src/orchestrator/memory/proposals.ts` — `merge`; `src/orchestrator/files/snapshots.ts` — `readCoreFile`

### After merging a proposal, the master's AGENTS.md cannot be edited, snapshotted, shared or pushed: "over 256KB"
- **Check:** the merge said it worked, and since then the Definition editor, snapshots, Share and Push definition say AGENTS.md is over 256KB; it was just under the limit before the merge.
- **Cause:** before v2.168.0 a merge checked the size of the AGENTS.md it read, not of the file with the proposal added.
- **Fix:** upgrade: a merge whose result (or the master's setup layer with it) would pass the limit is refused, and the proposal stays waiting. For a master already over, trim its AGENTS.md through its chat or console until it is under 256KB.
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/chat/memoryRoutes.ts` — `'/v1/agents/:id/proposals/:pid/resolve'`; `src/orchestrator/memory/proposals.ts` — `merge`

### A move copies a live volume or leaves the source running
- **Check:** the source container runs while its record says stopped; export or host move previously skipped stopping it.
- **Cause:** these snapshot paths trusted the stored state instead of checking the runtime.
- **Fix:** upgrade; snapshots now stop and observe the source first, refusing running or unknown status. Keep the source down when a destination may already run.
- **Fixed in:** `v2.158.2` (#30)
- **Code:** `src/orchestrator/transfer/transfer.ts` — `exportAgent`; `src/orchestrator/transfer/moveHost.ts` — `moveAgentToHost`

### Import fails but a destination container keeps running
- **Check:** the import failed after creating a runtime, and removing that runtime failed too. The destination now shows a held cleanup operation.
- **Cause:** ordinary import rollback previously discarded the identity even when runtime removal failed, letting the mover restart its source.
- **Fix:** restore connectivity to the destination's runner and choose Try again on its operation. Keep the source stopped until the destination confirms cleanup.
- **Fixed in:** `v2.158.2` (#26)
- **Code:** `src/orchestrator/transfer/transfer.ts` — `rollbackImport`, `resumeImport`; `src/orchestrator/transfer/migrate.ts` — `moveState`

### A local IPv6 address is accepted as another server
- **Check:** registering an IPv6 loopback, mapped loopback, or link-local URL reached the peer probe.
- **Cause:** the IPv4-oriented hostname check did not handle bracketed or mapped IPv6 literals.
- **Fix:** upgrade. Use the other machine's LAN or tailnet address; unsuitable literals and probe redirects are refused.
- **Fixed in:** `v2.158.2` (#33)
- **Code:** `src/util/peerAddress.ts` — `allowedPeerAddress`

### Adding another server, a move or the bot census fails with "resolves to a local address" or "answered with a redirect"
- **Check:** the server's name resolves to a loopback or link-local address (`getent hosts <name>` on this machine), or its address answers `curl -sI http://<address>/v1/agents` with a 3xx.
- **Cause:** a peer's name was judged only as text, so a name that resolved to this machine's loopback (or a metadata address) was called; later calls followed redirects to any address. Every call to another server now checks the address it actually connects to and refuses redirects.
- **Fix:** register the other server at the address it really answers on (its tailnet or LAN name or IP, with `https://` if it serves HTTPS), not a name that points at this machine or one that redirects. Remove and add the peer again if its address changed.
- **Fixed in:** `v2.162.0` (#200, #201)
- **Code:** `src/util/peerAddress.ts` — `pinnedPeerFetch`, `allowedPeerIp`; `src/orchestrator/transfer/migrate.ts` — `peerFetch`

### A moved or restored agent lost its repos and folders
- **Check:** the agent came from Download copy / Restore or Move to another Hatchabot before v2.165.0; its Data tab is empty; its AGENTS.md says "Data sources: None"; a clone is still on its volume under `~/.openclaw/<repo>` (Files → .openclaw).
- **Cause:** the export carried only the legacy shared folders; the Data tab's repos and folders were not in the file, and the clone's deploy key stayed on the volume untracked.
- **Fix:** add the repo again (its Data tab → Git repos; a new deploy key: add it on the git host, press Test, Rebuild) and delete the old key on the git host. Since the fix the file carries repos with their keys and folders as declarations.
- **Fixed in:** `v2.165.0`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `ExportedDataSource`, `exportAgent`, `importAgent`; `src/orchestrator/transfer/migrate.ts` — the preflight's `sharedPaths`

### After keeping a backup, Archive or Delete left the Telegram bot to the copy

- **Check:** the source stayed stopped after Download copy. Archive or Delete said the bot was left to a downloaded copy, even though you kept the file only as a backup.
- **Cause:** older releases marked every portable download as a copy that might answer on the bot elsewhere.
- **Fix:** upgrade and choose **A copy to keep** for a backup. Restore starts web-only, even if the original bot has since gone to another agent. To add Telegram, choose a pool bot or paste a fresh token. A later archive or delete can return Telegram to the pool and make Discord and Slack available here. Choose **A copy to run elsewhere** when moving by file. It carries an eligible Telegram bot. Only the machine owner can export a shared house bot. The download names the channels left behind. Archive or Delete then leaves a Telegram bot the copy carries out of the pool, Archive keeps Discord and Slack for this agent's restore alone, and Delete forgets their tokens here. If the CLI says the server did not confirm the purpose, keep the source stopped while that file runs elsewhere. Upgrade the source server and download a fresh copy for a web-only backup. Files downloaded before upgrading can still contain the original credentials, and their sources keep their earlier mark. If the source still exists and you know no copy is using its bots, starting the source again clears that mark.
- **Fixed in:** `v2.206.0` (HB-1782)
- **Code:** `src/orchestrator/transfer/transfer.ts` — `exportAgent`; `src/orchestrator/coordination/dockerHold.ts` — `copyElsewhere`; `src/orchestrator/lifecycle/agentRecords.ts` — `remove`; `src/orchestrator/channels/botChanges.ts` — `parkArchivedChannels`

### A downloaded file still contained messaging credentials for a channel left behind

- **Check:** check which server version made the file and whether the source had Telegram, Slack or Discord configured. The download's channel list describes the intended connections. On older releases the volume could also carry their credentials in the OpenClaw configuration or its backups.
- **Cause:** the portable export included the original configuration files in the volume even when it omitted the channel from the manifest.
- **Fix:** make a new copy after upgrading the source. The exporter writes the selected configuration at the standard restore path and skips the raw configuration backups. It removes omitted channels and the environment variables they reference. If Download names a config include, inline its settings in the selected configuration before retrying. A custom state directory requires migration to the standard OpenClaw home before Download. An eligible Telegram bot keeps its proxy and matching token environment binding on a move. When the agent borrows a shared Telegram bot, only its workspace registration travels in the configuration. Existing downloads still have their original contents.
- **Fixed in:** `v2.206.0` (HB-1782)
- **Code:** `src/providers/portableConfig.ts` — `portableArchiveArgs`; `src/orchestrator/transfer/transfer.ts` — `exportAgent`

### A copy contained pairing codes or linked users for a channel left behind

- **Check:** Compare the channels listed by Download or Move with the pairing stores in the extracted volume. Look for `*-pairing.json` and `*-allowFrom.json` in OpenClaw's `credentials/` directory. In `state/openclaw.sqlite`, check the channel and account in `channel_pairing_requests` and `channel_pairing_allow_entries`. Both stores can be present after an OpenClaw upgrade. In the outer manifest, check membership links and labels and the names in `envVars`. In the selected configuration, check the channel tags in `commands.ownerAllowFrom` and the peers in `bindings`.
- **Cause:** Older exports could retain a channel ID as a member’s generated label, or carry it through a command owner, environment variable, peer binding, pairing file or SQLite planner sample. On a partially migrated volume, the migration marker could also hide the pairing store still used by the running container.
- **Fix:** Upgrade Hatchabot on the source and make a fresh copy. **A copy to keep** restores web-only and leaves all channel pairings on the source. **A copy to run elsewhere** and **Move** keep pairings for the eligible Telegram account and for custom channels that travel in the selected configuration. Household members keep their seats. A label generated from a linked ID becomes “Member” when its channel stays behind. Replace any earlier download you still use. If the export reports that it could not read pairing data, check that the source agent can read its pairing store before retrying. If preflight reports a nonstandard state directory, check the running container’s effective `OPENCLAW_STATE_DIR`, including defaults supplied by its image.
- **Fixed in:** `v2.207.0` (HB-1852)
- **Code:** `src/providers/portableArchive.cjs` — `stagePairing`, `filterPairingDatabase`

### After Download copy, the deleted source's bot answered for a new agent here
- **Check:** the agent was downloaded (or moved by file), the copy runs elsewhere, the stopped source was deleted here, and a new agent made here took the same @bot from the pool; messages flip-flop between the two.
- **Cause:** deleting the source parked its bot in this machine's pool by default, as any delete does; the copy was still talking on it.
- **Fix:** on the new agent here, its Telegram tab → Change bot; then remove the parked bot from the pool. Since the fix, deleting a stopped agent whose copy was downloaded to run elsewhere leaves the bot alone (`?recycleBot=1` on the delete parks it on purpose).
- **Fixed in:** `v2.165.0`
- **Code:** `src/api/agents/lifecycleRoutes.ts` — the `'/v1/agents/:id'` delete route; `src/store/store.ts` — `setAgentExportedAt`; `src/orchestrator/lifecycle/agentRecords.ts` — `bot.not_parked`

### An import failed and a volume named after it stays in `docker volume ls` and the backup sets
- **Check:** `docker volume ls` lists `<prefix>-<slug>-<id>-vol` for an agent that is not in the app; the import's operation shows it failed at its first build (seed or image).
- **Cause:** the provider makes the volume before the build can fail, and the rollback destroyed only a runtime whose ref it already knew.
- **Fix:** `docker volume rm <name>` for the leftover. Since the fix the rollback destroys the volume a failed first build made.
- **Fixed in:** `v2.165.0`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `rollbackImport`; `src/providers/provider.ts` — `runtimeRefFor`

### A stopped agent started by itself after a move was held, and two copies answer its bot
- **Check:** the agent's timeline shows a Rebuild (from Rebuild all, or an AI-source switch with rebuild) that started after "Move to another Hatchabot" or "Move to another machine" was held; Alerts still shows that move waiting for a choice.
- **Cause:** a rebuild that waited its turn in the queue checked for an unfinished operation only when it was queued, not when its turn came, so it started the copy the held move was keeping stopped.
- **Fix:** stop the copy here, then settle the held move from Alerts. Since the fix, a queued rebuild skips itself ("Not rebuilt: … is not over") when its turn comes.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/lifecycle/rebuildQueue.ts` — `staleRebuild`, `kickRebuild`

### A move to another Hatchabot was held again after you chose "keep it here", and the running agent refuses Stop and Rebuild
- **Check:** the operation shows rolled back, then held again a few minutes later; two or more moves were held at once while the other server was down.
- **Cause:** the 10-minute retry worked through a list of held moves read before you chose, and put the settled one back on hold.
- **Fix:** choose "It is not on … — keep it here" again. Since the fix, the retry skips an operation that has changed since it was read.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/lifecycle/operationsResume.ts` — `resumeOne`, `retryHeldOperations`

### A cloned agent runs on a different AI source (or machine) from the original
- **Check:** the clone's Settings show the household's default AI source while the original uses another one, or the clone is on this machine while the original is on a runner.
- **Cause:** Clone never passed the original's AI source and machine, so the copy took the defaults.
- **Fix:** upgrade. A clone now keeps both whenever you are allowed to use them. For an existing clone, switch its AI source in its settings.
- **Fixed in:** `v2.164.2`
- **Code:** `src/api/data/transferRoutes.ts` — `/v1/agents/:id/clone`

### After an adopt, the agent's notes and tasks still name the old folder (`/home/…/workspace`)
- **Check:** the adopted agent's files or scheduled tasks mention the hand-built install's absolute workspace path, not `/home/node/.openclaw/agents/<slug>/agent`; the old install's `openclaw.json` gives that workspace as `~/…`.
- **Cause:** the adopt rewrote only the path as `openclaw.json` wrote it (`~/workspace`), not its absolute form (`/home/you/workspace`), which is how the notes and tasks usually name it.
- **Fix:** adopt again after upgrading, or edit the paths by hand (Files, Tasks). Since the fix, both forms are rewritten.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `selfPathReplacements`

### An adopt rewrote a path to another folder whose name only starts the same (`/data/work+archive`)
- **Check:** after an adopt, a path such as `/data/work+archive/…`, `/data/work@old` or `/data/work=2` in the agent's files or tasks now starts with `/home/node/.openclaw/agents/<slug>/agent`, but that folder was never the workspace.
- **Cause:** the rewrite took `+`, `@`, `%` and `=` as the end of a path, so a sibling folder whose name went on with one of them was rewritten as if it were the workspace.
- **Fix:** put the path back by hand (Files, Tasks). Since the fix, those characters count as part of a name.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `pathPattern`

### An unreadable folder leaves old workspace paths in other files after an adopt

- **Check:** A readable note still mentions the old workspace after the adopt. In **Activity → See all**, select the agent and look for “adopt path rewrite failed” around the time of the adopt. Check its details for a folder the agent could not read, for example a “permission denied” error.
- **Cause:** The first directory the agent could not list stopped the rewrite before it could report the skipped paths.
- **Fix:** After upgrading, the rewrite continues through readable folders. Open the agent’s **Setup log** and look for “Workspace paths left unchanged in” followed by the skipped path and the reason. If the agent should be able to read that folder, restore its permission to open and list it. Then correct the old paths in the affected files or adopt the source again.
- **Fixed in:** `v2.210.0` (HB-1951).
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `REWRITE_SCRIPT`, `rewriteWorkspaceFiles`.

### After adopting a workspace whose path has an apostrophe, none of its paths were rewritten
- **Check:** the old workspace's path has a `'` in it (`/data/owner's workspace`); the adopted agent's files still name it; the agent's log has `adopt.path_rewrite_skipped` with `reason: quote in path`.
- **Cause:** the rewrite runs a shell command in the agent's container, and a path with a single quote was skipped rather than quoted, with no word to the owner.
- **Fix:** adopt again after upgrading, or edit the paths by hand. Since the fix, the paths are quoted for the shell and rewritten.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `rewriteWorkspaceFiles`

### A clone is missing notes from deep folders under memory/
- **Check:** the source agent keeps notes four or more folders deep (`memory/projects/2026/q3/note.md`); the clone has none of them, and its list of files not copied doesn't name them either.
- **Cause:** a clone read memory/ only three folders deep and left out what was below without saying so.
- **Fix:** upgrade and clone again, or copy those notes by hand. Since the fix, a clone reads eight folders deep, and lists a folder deeper than that among the files not copied.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/template.ts` — `readCloneMemory`

### An adopt fails: "… changed while it was being copied (a link or folder in its place)"
- **Check:** the old install was running while you adopted, and something in the workspace was replaced by a link (or a folder by a link) between the look and the copy.
- **Cause:** this is the guard working. The copy carries only the plain files the look found; one that became a link went in as the link, and a folder that became a link carried a file from outside the workspace under a listed name.
- **Fix:** stop the old install (or wait for it to settle), look at the folder again, and adopt it again. Nothing was copied.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/adopt.ts` — `packWorkspace`

### Importing a template failed with an error about `trim`, or put odd text in the copy's SOUL.md
- **Check:** the template has a setup field whose key is a built-in name such as `constructor` or `toString`, and the importer left it empty.
- **Cause:** an empty answer was looked up on the answers object and found JavaScript's own function of that name, which a yes/no field then tried to `trim`, and a text field wrote into the files.
- **Fix:** upgrade, or give that field an answer. Since the fix, only an answer actually given counts; otherwise the field's default does.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/template.ts` — `resolveParamValues`

### A required setup field accepted an answer of only spaces
- **Check:** a copy made from a template has a blank where the required answer should be in SOUL.md or AGENTS.md.
- **Cause:** the required-field check refused an empty answer but not one of spaces.
- **Fix:** fill the value in the copy's Setup values. Since the fix, an answer of only spaces counts as blank for a required field.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/template.ts` — `resolveParamValues`

### The template's personal-data warning missed an address in a task name or a setup field's label or options
- **Check:** the template file has an email address or phone number in `schedules[].name`, `parameters[].label` or `parameters[].options`, and the export said it found none.
- **Cause:** the scan read the task messages, the files and the setup fields' help and defaults, but not those three.
- **Fix:** read the template before you send it, and rename the task or field. Since the fix, the scan reads them too.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/template.ts` — `scanTemplate`

### A master's push left its children asking for setup fields the master no longer has
- **Check:** the master's Setup fields were all removed, then its definition was pushed; each child's Setup values still lists the old fields.
- **Cause:** the push copied the master's fields only when it had some, and no fields are stored the same as never declared, so "none now" never reached the children.
- **Fix:** push again after upgrading. Since the fix, a push gives each child the master's fields plus any `{{placeholder}}` the pushed text still uses, as derive does. The child keeps its own wording for one it already had.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/template.ts` — `pushedParameters`; `src/api/agents/definitionRoutes.ts` — the `/v1/agents/:id/push-definition` route

### A failed push left a child with the master's new SOUL.md and its old AGENTS.md
- **Check:** the push result names the child with "write failed", and the child's SOUL.md is the new text while AGENTS.md is the old.
- **Cause:** the push wrote the two files one after the other, and nothing undid the first when the second failed.
- **Fix:** push again, or restore the child's snapshot "before its setup values or definition changed" (one taken on v2.191.0 or older is listed as "manual snapshot", without "kept", before v2.193.0). Since the fix, a failed push puts back what it wrote. If that fails too, the result says to restore the snapshot.
- **Fixed in:** `v2.164.2`
- **Code:** `src/api/agents/definitionRoutes.ts` — the `/v1/agents/:id/push-definition` route

(B29/B30, the waiting app's secret values left in the store: encrypted, never read again, now swept at the next start. Not something a user sees, so no entry.)

### After adopting an agent, a folder it uses was not offered for sharing because its name has a space
- **Check:** the adopted agent's files name the folder in quotes or backticks (`"/home/you/My Documents"`), and the data-folder step after adopt does not list it.
- **Cause:** the scan read a path only up to its first space, so `/home/you/My` was looked for and not found.
- **Fix:** share the folder by hand from the agent's Data tab, or upgrade and scan again. Since the fix, a quoted path with spaces is found.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/dataPaths.ts` — `scanWorkspacePaths`

### An agent restored from a Download copy, or moved to another Hatchabot, runs out of memory where it did not before
- **Check:** the source agent had its own memory cap or swap allowance (its Advanced tab); the copy here shows the default.
- **Cause:** a Download copy did not carry the agent's own cap or swap allowance, so the copy got the receiving machine's defaults.
- **Fix:** set the cap again on its sheet (Advanced → Memory cap), or upgrade both ends and export again. Since the fix, the copy carries both, applied under the receiving machine's rules (a member's import is held to its per-agent maximum).
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `importedLimits`, `exportAgent`, `importAgent`

### A cloned agent's app could not log in: a credential was missing from the copy
- **Check:** the clone's Advanced → Extra credentials lacks a variable the original has; its activity says "cloned without the credentials that could not be read" (`agent.clone_env_skipped`).
- **Cause:** a credential whose stored value could not be read was skipped in silence; the clone was built without it.
- **Fix:** add the variable to the clone under Advanced → Extra credentials. Since the fix, the clone's message names each one left out.
- **Fixed in:** `v2.164.2`
- **Code:** `src/api/data/transferRoutes.ts` — the `/v1/agents/:id/clone` route; `src/orchestrator/transfer/copies.ts` — `clone`; `web/app/templates.js` — `cloneAgent`

### A move was cancelled with "Couldn't read the agent's state ... ENOENT ... .tgz.part"
- **Check:** the message or the log names a `.tgz.part` under `move-copies` or `restore-safety`, and another move or restore ended around that time, or, for `restore-safety`, another Hatchabot install shares this backup folder and started then. The source agent is untouched; a retry works.
- **Cause:** the private folder was removed when one operation's copy left it empty, while another had made it and not yet opened its file. Two installs sharing a backup folder also shared one such folder, and one owned by another user refused the operation altogether.
- **Fix:** upgrade: the folder stays while a copy is on its way. A move's copy goes in this install's data folder (`move-copies-<database mark>/`), and each install has its own `restore-safety-<mark>` folder, with the mark its backup sets carry in `.backup-owner`.
- **Fixed in:** `v2.172.0`
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `newMoveCopy`, `dropMoveCopy`, `dropSafetyCopy`, `sweepMoveCopies`

### Adopting a workspace replaces files while the agent is still running
- **Check:** the runtime remains running after a stop request, or the record says stopped while the container is running, and Adopt begins copying files.
- **Cause:** adoption trusted a successful stop reply or the stored stopped label without checking the runtime.
- **Fix:** use a build with this fix. Adoption confirms stopped or absent before importing anything, including for an agent already labelled stopped. An uncertain stop leaves the files untouched; a lost reply after a successful stop is reconciled.
- **Fixed in:** `v2.185.1` (HB-0703).
- **Code:** `src/orchestrator/transfer/adopt.ts` — `applyWorkspaceInner`; `src/orchestrator/coordination/quiesce.ts` — `stopAndConfirm`

### An imported data source targets runtime files or fails with an unsafe mount name
- **Check:** the imported source's folder name contains traversal, a slash or a colon; a repo uses a reserved runtime directory name; or a folder source names a regular file or covers a protected container path.
- **Cause:** import did not enforce the same destination rules as adding a source, and folder mount names were not checked before building the runtime.
- **Fix:** use a build with this fix. Import skips invalid sources before creating their records or deploy-key secrets. Builds and git scripts also validate persisted names. Removing an older repo source with a reserved name cleans up its deploy key while preserving the runtime directory. Remove an invalid source and add it under a plain, non-reserved name.
- **Fixed in:** `v2.185.1` (HB-0707).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `importAgentInner`; `src/orchestrator/apps/dataSourceLimits.ts` — `folderMountNameProblem`, `RESERVED_GIT_MOUNT_NAMES`; `src/orchestrator/apps/gitSource.ts` — `validGitMountName`; `src/orchestrator/provisioning/runtimeSpec.ts` — `buildRuntimeSpec`

### A move uses settings changed after its destination checks
- **Check:** change an agent's image, source or shared folders while Move is checking its destination; the move can proceed using settings those checks never approved.
- **Cause:** move preflight retained an old agent snapshot across asynchronous image and Docker daemon checks, while settings remained writable during the move.
- **Fix:** use a build with this fix. Move rechecks current ownership, runtime and configuration after preflight and daemon lookup, before stopping anything. Conflicting image and folder changes are refused while the move owns the agent.
- **Fixed in:** `v2.185.1` (HB-0709).
- **Code:** `src/api/data/transferRoutes.ts` — `'/v1/agents/:id/move-host'`; `src/orchestrator/transfer/moves.ts` — `preflightRefusal`; `src/orchestrator/transfer/moveHost.ts` — `moveAgentToHost`

### A later import replaces an already-open setup form
- **Check:** an import or copy setup is open with answers typed when another template finishes loading. Its form replaces the first, whose operation then remains waiting.
- **Cause:** the shared setup dialog replaced its fields and single completion callback while a previous caller was still waiting.
- **Fix:** use a build with this fix. An overlapping setup is declined with a message to finish or cancel the open one first; its answers and pending operation stay intact.
- **Fixed in:** `v2.185.1` (HB-0710).
- **Code:** `web/app/templates.js` — `collectParamValues`, `paramFormResolve`

### A move stays held after its destination machine is permanently lost
- **Check:** a move passed its host switch, recovery is held because the destination no longer answers, and Put it back cannot confirm that the destination copy stopped.
- **Cause:** this held state offered Retry and Put it back but omitted the explicit manual-cleanup recovery action available for an orphaned copy.
- **Fix:** use a build with this fix. After removing the destination copy so it cannot run again, choose **I removed the copy**. Recovery restores the retained source volume and original running or stopped state. A reachable destination that still runs is refused; ordinary Put it back still requires confirmation that the other copy is stopped.
- **Fixed in:** `v2.185.1` (HB-0481).
- **Code:** `src/orchestrator/transfer/moveHost.ts` — `moveHoldChoices`, `recoverMoveHost`, `settleOrphan`

### A shared template finishes after its source changes owners or runtimes
- **Check:** Share or clone an agent while a slow core-file or scheduled-task read waits, then transfer or replace the source.
- **Cause:** Export retained an earlier source snapshot across asynchronous reads.
- **Fix:** Reject exports whose owner, runtime, host or lifecycle changed after a read; keep downstream clone preparation tied to that same source.
- **Fixed in:** `v2.186.0` (HB-0720); live voice/browser acceptance remains required where applicable.
- **Code:** `src/orchestrator/transfer/template.ts`; `src/api/routes.ts`

### A delayed copy-sharing result overwrites another draft or restores signed-out inbox data
- **Check:** Reopen Send to person, change its draft, switch agents, or sign out while its privacy scan, send or inbox read waits.
- **Cause:** Those completions lacked a full view, draft and account lifetime check.
- **Fix:** Keep scans and sends attached to the original draft and opening; discard obsolete inbox reads and clear its cache on session end.
- **Fixed in:** `v2.186.0` (HB-0733); live browser acceptance remains required where applicable.
- **Code:** `web/index.html`

### A definition push modifies a child after it was transferred or detached
- **Check:** push a master's definition while a source/child read is delayed, then change ownership or the parent relationship. The obsolete child turn must be refused rather than reported as pushed.
- **Cause:** the child list was filtered before asynchronous work; the queued turn later checked only running state, allowing an earlier owner/parent decision to persist.
- **Fix:** revalidate the master after reads and the child's owner, parent, runtime, host, slug and lifecycle before reads, snapshots, writes and final metadata updates. Retry from the current master's page after the transfer is complete.
- **Fixed in:** `v2.186.0` (HB-0721).
- **Code:** `src/api/routes.ts`; `test/templateSharingRaces.test.ts`

### Bringing in an OpenClaw agent on its own bot fails: "seedMembers.0: Invalid input: expected string, received number"
- **Symptom:** in the web app (or with `hatchabot adopt --reuse-bot`), the new agent is refused with that line, each time you try. The old agent's bot may already be switched off in OpenClaw.
- **Check:** in `~/.openclaw/openclaw.json`, the bot's `allowFrom` has an id without quotes, such as `[10001]`.
- **Cause:** OpenClaw takes an id written as a number, and Hatchabot passed it on as one, where it wants text.
- **Fix:** upgrade; before that, put the ids in quotes (`["10001"]`) and try again.
- **Fixed in:** `v2.212.0` (HB-2142).
- **Code:** `src/orchestrator/transfer/openclawImport.ts` — `telegramIdsIn`, `discoverOpenclawAgents`; `src/orchestrator/transfer/adopt.ts` — `findExistingBot`

### Adopting on a Mac fails with a systemctl error, or the old bot keeps answering
- **Symptom:** adopting an agent on macOS fails with an error about `systemctl`, or the old OpenClaw bot keeps answering after the adopt.
- **Check:** the Hatchabot version, and whether `which openclaw` finds OpenClaw's command.
- **Cause:** before v2.191.0 Linux's systemctl was called on every platform.
- **Fix:** upgrade; then, if OpenClaw's command can't be found, put it on PATH. Until then, restart OpenClaw's gateway by hand.
- **Fixed in:** `v2.191.0` (HB-0981).
- **Code:** `src/orchestrator/transfer/openclawImport.ts`

### After a restart, a template import is gone or says it was interrupted
- **Symptom:** after a restart, an agent being made from a template or a share is gone, and its operation says "Import interrupted — import the file again.", "Import interrupted — it is back in your inbox: accept it again." or "Making the child of … was interrupted — make it again from …."
- **Check:** the operation on the agent's page.
- **Cause:** the restart came while its setup answers were being saved; the draft was undone whole, so it never builds without some of its settings.
- **Fix:** import, accept or make it again, as the message says.
- **Fixed in:** `v2.191.0` (HB-0927).
- **Code:** `src/orchestrator/transfer/transfer.ts` — the boot's resume of an `import` operation

### An adopt failed and the new agent and its bot are gone
- **Symptom:** adopting a workspace with its bot fails with a read or copy error (for example "Failed to fetch"); the new agent is gone and the bot answers no one.
- **Check:** the adopt got past "Taking over @…" or "Connecting the bot…", and the agent is no longer listed.
- **Cause:** any failure after the hand-over was cleaned up by deleting the agent.
- **Fix:** before upgrading, adopt again reusing the bot. After upgrading the agent is kept: `“<name>” has its bot, but its workspace could not be copied (<reason>), so it was kept with its bot. Remove it and adopt again.`
- **Fixed in:** `v2.191.0` (HB-1092).
- **Code:** `web/app/create.js` — `doAdopt`

### hatchabot move put an agent on the wrong machine of the same name
- **Symptom:** an agent moved with `hatchabot move <agent> <name>` landed on another machine of the same name. After upgrading: `"<name>" names 2 machines — use its id: <id> (<name>), …`.
- **Check:** Settings → Hosts lists two machines with that name.
- **Cause:** the CLI took the first name match.
- **Fix:** pass the machine's id; after upgrading the CLI refuses a shared name and lists the ids.
- **Fixed in:** `v2.191.0` (HB-1079).
- **Code:** `src/cli.ts` — `matchMachine`

### An agent stays stopped after a workspace adopt, and Start refuses it
- **Symptom:** after adopting a workspace into an agent, the agent is stopped and Start answers `Adopting the workspace from <folder> was interrupted by a restart while it was being copied in, so its files may be half-replaced. It stays stopped until you choose.` (or the adopt itself answered `Copying the workspace in failed part way (<reason>) — the agent is left stopped because its files may be half-replaced, and it is not started until you choose on its page.`).
- **Check:** the agent's page, or Alerts, shows a held Workspace adopt with Adopt again (and Start it as it is, or Keep it as it is, when the folder can't be copied from).
- **Cause:** Hatchabot restarted, or the copy failed, after the agent was stopped and while its workspace was being replaced. Before this release the agent started on a half-copied workspace as if it were whole.
- **Fix:** choose Adopt again: the folder is copied in again, whole, and the agent started if it was running. If the folder is gone or can't be copied from, put it back and Adopt again, or choose Start it as it is. Deleting the agent also ends it.
- **Fixed in:** `v2.191.0` (HB-0980).
- **Code:** `src/orchestrator/transfer/adopt.ts` — `copyIn`, `holdCutOff`, `resumeAdoptWorkspace`, `recoverAdoptWorkspace`, `cannotCopyFrom`; `src/orchestrator/coordination/operations.ts` — `FILES_REPLACED_BY`, `settleOwedStart`, `settleStartsOwedOn`; `src/orchestrator/lifecycle/operationsResume.ts` — `runKind`, `startAsStartDoes`, `startsStillOwed`

### An adopted agent and its bot vanish when it fails to start
- **Symptom:** after adopting with "Take over its bot" or a pasted token, "Could not start: …", and the new agent and its bot are gone.
- **Check:** the agent is missing from the home screen, and the old bot does not answer.
- **Cause:** the adopt removed an agent that failed after its bot was handed over.
- **Fix:** before upgrading, switch the bot on again in the old OpenClaw instance, then adopt again. After upgrading the agent is kept: press Retry on its card.
- **Fixed in:** `v2.191.0` (HB-1225).
- **Code:** `web/app/create.js` — `doAdopt`

### An adopted agent answers on a pool bot, not the pasted one
- **Symptom:** an agent adopted with a pasted BotFather token answers on a spare bot from the pool.
- **Check:** the agent's card names a different bot from the one whose token was pasted.
- **Cause:** the adopt did not skip the pool for a pasted token.
- **Fix:** before upgrading, paste the token on the agent's card, or adopt while the pool is empty. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1144).
- **Code:** `web/app/create.js` — `doAdopt`

### `command not found: systemctl` in the adopt hand-over steps on a Mac
- **Symptom:** `zsh: command not found: systemctl` when following the steps to hand a bot over to an adopted agent.
- **Check:** the machine is a Mac.
- **Cause:** the steps were written for Linux.
- **Fix:** run `openclaw gateway restart` instead.
- **Fixed in:** `v2.191.0` (HB-1163).
- **Code:** `web/app/create.js` — `gatewayRestartCmd`; `src/cli.ts` — `gatewayRestartCommand`

### A clone stays FAILED after a restart, and Retry builds it without some settings
- **Symptom:** a clone shows FAILED after Hatchabot restarted during it, and Retry builds it without some of its variables.
- **Check:** the clone's timeline has `agent.cloned` but no completed import operation.
- **Cause:** the clone's settings were copied only inside the request, so a restart cut them off.
- **Fix:** before upgrading, delete the clone and clone again. After upgrading it is undone for you, with "Cloning X was interrupted — clone it again."
- **Fixed in:** `v2.191.0` (HB-1164).
- **Code:** `src/orchestrator/transfer/copies.ts` — `clone`; `src/orchestrator/transfer/transfer.ts` — `resumeImport`

### A clone or a downloaded copy keeps its source's cheaper budget model
- **Symptom:** a clone of an agent, or a copy imported from its download, keeps running on the cheaper model its source's monthly budget switched it to, after the source is back on the model you chose.
- **Check:** the copy's model is the source's budget switch's cheaper model.
- **Cause:** the copy took the budget's switch as the owner's model.
- **Fix:** before upgrading, set the copy's model by hand. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1165).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `ownersModel`, `exportAgent`; `src/orchestrator/transfer/copies.ts` — `clone`

### "Take over" of OpenClaw bots spins forever on Linux
- **Symptom:** taking over a hand-built OpenClaw's bots never finishes on Linux.
- **Check:** `systemctl --user status openclaw-gateway` hangs, or the unit is stuck "deactivating".
- **Cause:** the gateway's restart had no time limit.
- **Fix:** before upgrading, run `systemctl --user restart openclaw-gateway` yourself, then try again. After upgrading, the error says the bots are already off and gives that command.
- **Fixed in:** `v2.191.0` (HB-1028).
- **Code:** `src/orchestrator/transfer/openclawImport.ts` — `gatewayRestart`, `quiesceOpenclawBots`

### Forgetting another Hatchabot says its token couldn't be removed
- **Symptom:** "Couldn't remove <name>'s token here (…). It is still listed: forget it again."
- **Check:** the other Hatchabot is still in the list after the message.
- **Cause:** its token could not be deleted from this machine's secret store; it stays listed so the token is not left behind.
- **Fix:** fix what the message names (a full disk, the database), then forget it again.
- **Fixed in:** `v2.191.0` (HB-1024).
- **Code:** `src/orchestrator/transfer/moves.ts`; `src/api/data/transferRoutes.ts`

### Taking over a bot is refused though Telegram is off in the hand-built OpenClaw
- **Symptom:** adopting with "Take over its bot" is refused with "Telegram is switched off in your hand-built instance's config, but its account "<key>" for "<agent>" is still on …".
- **Check:** in the hand-built OpenClaw's `openclaw.json`, `channels.telegram.enabled` is false but that account's `enabled` is not.
- **Cause:** switched back on there, Telegram would poll the bot in both copies.
- **Fix:** run the command the message gives (`openclaw config set channels.telegram.accounts.<key>.enabled false`), or set `"enabled": false` on that account by hand, then try again.
- **Fixed in:** `v2.191.0` (HB-1031).
- **Code:** `src/orchestrator/transfer/adopt.ts` — `findExistingBot`; `src/orchestrator/agentSecrets/botTokenStep.ts`

### After hatchabot adopt --reuse-bot the bot is silent and the agent is gone
- **Symptom:** `hatchabot adopt --reuse-bot` (or with a pasted token) ends with `@<bot> was not taken over: "<name>" could not start: …` and `was cleaned up`, and the bot no longer answers.
- **Check:** the agent is gone from the list, and the old instance's Telegram account is off.
- **Cause:** the adopt deleted the agent after the bot was handed over to it.
- **Fix:** before upgrading, switch the account back on in the old instance, or adopt again. After upgrading the agent is kept with its bot: remove it (`hatchabot delete <id> --yes`) and adopt again to finish. A Retry brings the bot back up on an agent with nothing copied; to adopt again after that, remove it with `hatchabot delete <id> --yes --no-recycle`. Removed without it, the bot is parked in the Bot pool; take it out under ⚙ Settings → Messaging → Telegram before adopting again.
- **Fixed in:** `v2.191.0` (HB-1276).
- **Code:** `src/cli.ts` — the adopt case, the delete case; `web/app/create.js` — `doAdopt`

### An adopt during a network hiccup removed the agent and its bot went silent
- **Symptom:** an adopt, on the page or with `hatchabot adopt`, ends with the agent removed and its bot silent, after "Trying again in 8 s…". Since `v2.191.0`, also when the last hand-over was still being checked by the server as the agent was read: it took the bot a moment later, and the agent was removed with it.
- **Check:** the hand-over of the bot got no answer four times (a proxy or network hiccup).
- **Cause:** an unanswered hand-over was taken as not done, though the server may have taken the bot. From `v2.191.0` the agent was read once after the last post: a post the server was still checking (a look at the bot of up to 5 s, then a token check with Telegram of up to 10 s) could take the bot after that read.
- **Fix:** before upgrading, adopt again. After upgrading the agent is read: adopted if it has the bot, removed if it surely does not, and kept with a message when that is not known: look at its card (or `hatchabot setup-log <id>`); if it still asks for a bot token, remove it and adopt again. Since `v2.193.0`, an agent still asking for its token at that read is read again once the server's bound on the last post (20 s from when it was sent) is out ("Waiting N s for the server to finish with the bot hand-over…"); against a server of v2.177 or before, `hatchabot` watches it for 30 s. The paste-a-token box waits the same.
- **Fixed in:** `v2.191.0` (HB-1277); `v2.193.0` (HB-1427): the step read again after the server's bound on a post.
- **Code:** `web/app/create.js` — `handOverBot`, `doAdopt`; `src/cli.ts` — `handOver`, `HANDOVER_POST_BOUND_MS`

### An agent stays stopped, with no file, after Hatchabot restarted during its download
- **Symptom:** **Download copy** was pressed on a running agent, Hatchabot restarted or was upgraded while the copy was being made, and the download failed in the browser (the app shows the browser's network error, such as "Failed to fetch"). The agent then stays **Stopped**.
- **Check:** the agent's timeline has no "exported" after the download began, and the service restarted at that time (an upgrade, a restart of the service, or the machine rebooting). From v2.193.0 the timeline says "started again: a restart cut off its download, and no file was made" once the next start has run.
- **Cause:** a download stops a running agent for its copy and starts it again only when the copy fails in the same process. A restart in the copy lost that.
- **Fix:** before upgrading, press **Start**, then download again. After upgrading, the next start starts it again by itself, unless its file was made (including by a successful retry before recovery), or its owner started or stopped it, or its runner was drained, since. One with a rebuild queued is left to the rebuild, which starts it ("its rebuild starts it"). If the timeline says it "could not be started again", press **Start**.
- **Fixed in:** `v2.193.0` (HB-1479).
- **Code:** `src/orchestrator/transfer/copies.ts` — `download`; `src/orchestrator/transfer/transfer.ts` — `startCutOffDownloads`; `src/orchestrator/lifecycle/operationsResume.ts` — `startResumeOperations`

### A copy to keep was cut short after the download began and the agent stayed stopped
- **Check:** The browser received a partial file, the agent was running before the download, and its card now says **Stopped**. Its timeline can already show an export because the server finished preparing the file.
- **Cause:** Preparing the file cleared the record of the start owed to the source before HTTP finished sending it.
- **Fix:** Discard the partial file, start the source and retry. On the fixed release a disconnect restarts the previously running source. If Hatchabot itself restarts during delivery, its startup recovers the owed start.
- **Fixed in:** `v2.208.0` (HB-0066).
- **Code:** `src/api/data/transferRoutes.ts` — `/v1/agents/:id/backup`; `src/orchestrator/transfer/transfer.ts` — `exportAgent`, `startCutOffDownloads`.

### Adopting an OpenClaw workspace again is refused with "is a spare bot in the pool" after the first adopt failed
- **Symptom:** an adopt (in the app or `hatchabot adopt`) handed its bot to the new agent, the agent could not start, and the message said to remove it and adopt again. You removed it, and the adopt again is refused: "@<bot> is a spare bot in the pool. …" (or, from the CLI with --reuse-bot, refused the bot).
- **Check:** the failed agent still showed its bot (@name on its tile) when you removed it, and the delete said the bot was parked in the Bot pool. That happens when the failed setup could not remove its container (Docker refused), which keeps the bot with it.
- **Cause:** a failed setup usually lets its bot go, so removing the agent parks nothing. One that could not remove its container keeps the bot, and a plain delete parks it in the pool, which an adopt then refuses.
- **Fix:** before and after upgrading: take the bot out of the pool (⚙ Settings → Messaging → Telegram), then adopt again. After upgrading, the CLI says to remove it with `hatchabot delete <agent> --yes --no-recycle`, which keeps the bot out of the pool, and the app says the bot will be parked and must be taken out of the pool first.
- **Fixed in:** `v2.193.0` (HB-1426).
- **Code:** `src/cli.ts` — the adopt case; `web/app/create.js` — `runAdopt`; `src/orchestrator/provisioning/setup.ts` — `rollback`

### An adopt says "@default is still live" or offers to take over "@default"
- **Symptom:** adopting a hand-built agent, the steps or refusals name its bot as `@default` (or another name that is not the bot's): `⚠ @default is still live for …`, `Take over its bot @default`, `@default was not taken over: …`, or `Something is still polling @default`.
- **Check:** in OpenClaw's `openclaw.json`, that name is the account's key under `channels.telegram.accounts`, not the bot's @name in Telegram.
- **Cause:** the account's key in OpenClaw's config was printed as if it were the bot's handle.
- **Fix:** nothing to do: it is the bot bound to that account. After upgrading, it is named `its bot (Telegram account "default")`, and the refusal for an account still on says where to switch it off for any key: under channels.telegram.accounts, set "enabled": false on the account.
- **Fixed in:** `v2.193.0` (HB-1300).
- **Code:** `web/app/create.js` — `adoptBotName`, `renderAdoptBot`; `src/cli.ts` — `adoptBotName`; `src/orchestrator/agentSecrets/botTokenStep.ts` — `createBotTokenStep`

### Two bot hand-overs restart the gateway at the same time
- **Symptom:** the gateway restarts twice during overlapping takeovers.
- **Check:** compare the times of both hand-overs with the gateway's restart log.
- **Cause:** each request restarted the gateway independently.
- **Fix:** upgrade, or finish one takeover before starting another. Each hand-over waits through the preceding quiet check before changing the config. It skips a restart when the last successful restart already loaded that revision with its bots disabled.
- **Fixed in:** `v2.209.0` (HB-1503).
- **Code:** `src/orchestrator/transfer/openclawImport.ts` — `quiesceOpenclawBots`

### The adopt's hand-over steps restart the wrong gateway unit
- **Symptom:** adopting a hand-built agent whose bot is still live, the steps say `systemctl --user restart openclaw-gateway`, but this machine's OpenClaw gateway runs under another unit (set in `HATCHABOT_OPENCLAW_GATEWAY_UNIT`), so the restart fails or restarts nothing; or `hatchabot adopt --url` to another machine printed this computer's command, not that machine's.
- **Check:** `HATCHABOT_OPENCLAW_GATEWAY_UNIT` is set in the server's `.env`, or the CLI was run against another machine.
- **Cause:** the web app and the CLI built the command themselves, from the default unit name and from the CLI's own shell and platform, though the server's own hand-over uses its setting and its machine.
- **Fix:** restart the unit the setting names (`systemctl --user restart <that unit>`). After upgrading, the inspect answer carries the command the server's hand-over runs, and both print it.
- A pasted command from an older server can also lose a backslash or split a custom unit at a space. Check the name printed by systemctl against the configured unit. Upgrade and copy the command again to keep the unit name intact. An updated CLI also quotes its local fallback when an older server omits the command.
- **Fixed in:** `v2.193.0` (HB-1282); with shell quoting in `v2.209.0` (HB-1537).
- **Code:** `src/orchestrator/transfer/openclawImport.ts` — `restartByHand`; `src/orchestrator/transfer/adopts.ts` — `inspect`; `web/app/create.js` — `gatewayRestartCmd`; `src/cli.ts` — `gatewayRestartCommand`

### An import's reason for rolling back ends in the middle of a word
- **Symptom:** an import is rolled back, and its reason in Activity starts `the image <tag> could not be built here: no image on this machine is built the way <tag>'s base is: …` and ends cut off, e.g. `…node:24-slim@sha256:eee… and plugi`.
- **Check:** the file's base was built with settings by hand (a Node image with a digest, plugins), which the reason names one by one.
- **Cause:** the advice named every setting by hand with its full value, a digest's 64 characters included; the rollback keeps 500 characters of its cause.
- **Fix:** read what to build from the start of the reason (the first difference, its lists counted as needed); build that image here with `scripts/build-runtime-image.sh` and the settings the file's base had, then import again, or import onto this machine's default image. After upgrading, the reason always fits and is cut at no word: digests are said short, what does not fit of each list (settings by hand, packages, plugins) is counted (`… and 2 more settings set by hand`, `jq and 19 more`, at last `2 packages`), packages the first difference names are not named again, and a refusal still too long ends at a word with `…`.
- **Fixed in:** `v2.193.0` (HB-1333).
- **Code:** `src/orchestrator/machines/buildInputs.ts` — `buildAdvice`, `inputsDiffer`, `fitWords`; `src/orchestrator/machines/imageRecipe.ts` — `buildRecipeOn`, `runsOtherwise`; `src/orchestrator/transfer/transfer.ts` — `buildPinned`

### After an adopt, a file outside the agent's workspace that a link in it points at had its paths rewritten
- **Symptom:** after adopting a workspace, a file outside the agent's own folder (a shared notes file, say) names `/home/node/.openclaw/agents/<agent>/agent/…` where it named the old install's folder; the agent's workspace has a link to that file.
- **Check:** in the agent's container, `readlink -f` on the link names a path outside `/home/node/.openclaw/agents/<agent>/agent`.
- **Cause:** the adopt's re-point of the workspace's own paths wrote through every link in the workspace to a file, wherever that file was. The adopt never copies a link, so the link was the agent's own, and the file outside was not the workspace's.
- **Fix:** put the file's old paths back by hand (or from its own backup). Since v2.193.0 a link is written through only when its real path is inside the workspace; one to a file outside it is left as it is. A hard link is still written in place, wherever the file's other names are: if a file in the workspace is a hard link to one outside it, make it a copy, or a link, before adopting.
- If the link changed during an adopt, upgrade before retrying. The rewrite now resolves the link once and replaces that checked file by rename. A target with several hard links is updated through a checked file descriptor so every name keeps the change. The rewrite first saves a recovery copy beside a hard-linked file. If restoring also fails, Activity names that copy. If the rewrite skips a file, Activity names it and gives the reason. Check the file there, correct the problem and adopt again.
- **Fixed in:** `v2.193.0` for stationary links, `v2.209.0` for links changed during the rewrite (HB-1467).
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `REWRITE_SCRIPT`, `rewriteWorkspaceFiles`

### Downloading a full copy fails while packing and leaves the source stopped
- **Symptom:** Download fails without returning a file, and an agent that was running stays stopped.
- **Check:** the failure occurs after the container was stopped, while copying, compressing or saving the export result. If restarting also fails, the answer names both failures and the agent's card says to press Start.
- **Cause:** packing and final record writes were outside export's failure-recovery handler (HB-1502).
- **Fix:** press Start if the source is still stopped and address the reported storage or runtime problem before retrying. The fix attempts to restart a previously running source after these failures and persists a recovery instruction if it cannot. An agent that was already stopped or asleep stays down; a successful export also leaves its source stopped.
- **Fixed in:** `v2.196.0` (HB-1502).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `exportAgent`, `packExport`, `TransferError`; `src/store/store.ts` — `markNotStarted`; `test/packExport.test.ts`

### A template imported from a file, accepted from the inbox or cloned initially shows the wrong setup
- **Check:** compare the creation reply with the agent's settings after reopening its page. A web-only copy can initially omit the web-only flag, and a template with setup fields can initially report that it has no saved template files.
- **Cause:** the import, inbox and clone replies used the draft from before the copy service saved the setup fields, parent and Telegram choice. An accepted inbox share could report no template files and omit its parent until the next read.
- **Fix:** reopen the agent to read its saved settings. After upgrading, its first reply includes the committed setup.
- **Fixed in:** `v2.204.0` (HB-1696)
- **Code:** `src/orchestrator/transfer/copies.ts` — `importTemplateFile`, `clone`; `src/orchestrator/transfer/inbox.ts` — `createInbox`; `src/api/data/transferRoutes.ts` — `registerTransferRoutes`

### A shared template includes a setup answer, or part of its training is missing

- **Check:** the description, SOUL.md and AGENTS.md in the shared copy. Check whether the sender applied answers, edited the training or removed the last setup field before sharing it.
- **Cause:** Earlier exports could use the live, filled-in text or an edited layer. A host-path mount could include parent directory names, and the list of data sources could include a repository URL entered during setup.
- **Fix:** Export a fresh template after upgrading. It carries verified original training with its placeholders. If the original cannot be verified, the description travels empty and the affected files are omitted. The recipient can supply replacement training in their own copy. Host-path mounts show a basename or a generic folder label. The recipient supplies their repository in the setup question. For an older configured agent, a repository whose origin is unknown is omitted.
- **Fixed in:** `v2.204.0` (HB-1696)
- **Code:** `src/orchestrator/transfer/template.ts` — `exportTemplate`, `importTemplate`

### A failed template import leaves a partial agent in the roster

- **Check:** whether the import reported a storage error and the agent already appears with the filled-in description.
- **Cause:** Earlier imports saved the agent before its seed and setup privacy state. A later write could fail and leave the draft visible.
- **Fix:** Resolve the storage error and retry after upgrading. The agent, seed, declarations and shared description now commit together. A failed write rolls back that import.
- **Fixed in:** `v2.204.0` (HB-1696)
- **Code:** `src/orchestrator/transfer/template.ts` — `importTemplate`

### A share sent during sign-in still waits for its recipient to be bound

- **Check:** The share appears when the recipient opens the inbox with their verified email. A later verified sign-in binds the pending share to their account.
- **Cause:** A send could read the recipient before a simultaneous sign-in recorded the account, then insert the share after sign-in had finished binding deliveries.
- **Fix:** Open the inbox using the same verified address. After upgrading, the sender holds the database write lock from the recipient lookup through insertion of the share.
- **Fixed in:** `v2.204.0` (HB-1660)
- **Code:** `src/orchestrator/transfer/inbox.ts` — `createInbox`; `src/store/inboxStore.ts` — `insertShare`; `src/store/store.ts` — `claimSharesForEmail`

### An inbox page shows a share while its badge says zero

- **Check:** Another session accepted or dismissed a share while the page loaded. Refreshing the inbox makes the rows and badge agree.
- **Cause:** A second database connection could settle a share between the reads for the page and its total.
- **Fix:** Refresh the inbox. After upgrading, each page reads its rows and total from one database snapshot.
- **Fixed in:** `v2.204.0` (HB-1660)
- **Code:** `src/orchestrator/transfer/inbox.ts` — `createInbox`; `src/store/inboxStore.ts` — `listInbox`, `countInbox`

### An inbox action uses a share that changed after the page opened

- **Symptom:** Dismiss reports success even though another session accepted the share. An older release could also accept or dismiss an email delivery that sign-in had just bound to a different account.
- **Check:** Refresh the inbox for the bound recipient. If another session accepted the share, check that recipient's agents for the copy.
- **Cause:** The route checked the recipient before the write. The write checked only the pending status, and Dismiss ignored whether the write succeeded.
- **Fix:** Refresh the inbox before retrying. After upgrading, Accept and Dismiss check the bound account or the unbound delivery's verified address in the update. For an unbound delivery, lookup and settlement both lowercase the addresses before comparing them, including accented letters. A request that loses the pending share reports a conflict.
- **Fixed in:** `v2.204.0` (HB-1660)
- **Code:** `src/store/inboxStore.ts` — `setShareStatus`; `src/orchestrator/transfer/inbox.ts` — `createInbox`; `src/api/data/transferRoutes.ts` — `registerTransferRoutes`

### A shared agent disappeared from the inbox after Accept, but no agent appeared

- **Symptom:** Accept failed or the server restarted, and the recipient can find neither the delivery nor the new agent.
- **Check:** Sign in as the recipient, refresh the inbox and look for the name chosen during Accept in the agent list. Check Activity for an interrupted import or a cleanup waiting for a retry.
- **Cause:** Earlier releases marked the delivery accepted before reading its file. A restart could leave the claim without a draft or an operation to recover. A later failure could also leave the draft and its credentials while returning the delivery to the inbox. Older imports lack the claim identifier that proves which acceptance to undo.
- **Fix:** If cleanup is waiting, resolve the reported storage problem and use **Try again** on the import operation. It works even if the machine chosen at Accept has since been removed. Accept the returned share once. For an interrupted import from an earlier release, check **Activity** for the resend instruction. If the delivery and copy are both missing, ask the sender to share it again. With claim tracking, restart returns the delivery after cleanup or resumes the saved setup. An empty bot pool still allows web-only setup.
- **Fixed in:** `v2.204.0` (HB-1712)
- **Code:** `src/orchestrator/transfer/inbox.ts` — `createInbox`. `src/orchestrator/transfer/copies.ts` — `materializeImportEffects`. `src/orchestrator/transfer/transfer.ts` — `resumeImport`, `resumeShareImport`, `undoShareImport`. `src/store/inboxStore.ts` — `reopenShare`, `legacyImportOutcomes`.

### After an upgrade, a shared agent accepted on an older release is in neither the inbox nor Activity, and nothing offers Try again

- **Symptom:** on an older release a share was accepted onto a runner that was then removed; its import was held ("Putting it right after a restart failed: the machine it was being imported onto is not known here any more") and its draft deleted. After the upgrade the recipient finds no delivery in the inbox, no agent, no resend instruction in Activity and no operation with **Try again**.
- **Check:** the recipient's operations list shows nothing for it (an operation shows only on an agent they still have); Hatchabot's log has `op.resume_failed` for the import with that text from before the upgrade.
- **Cause:** the import's **Try again** shows only on its draft, which was deleted, and its Activity row comes from the outcome its rollback records, which a held import does not have yet.
- **Fix:** upgrade. From this release Hatchabot's start, and its pass every ten minutes, run such an import again as **Try again** would: its restart rule needs no runner now, so the draft's credentials are removed and the import is undone. Activity then tells the recipient which copy it was, who sent it, and what to do: "Your accepted copy of Garden from <the sender's address> could not be set up after the machine it was going onto was removed, and was undone. Ask <the sender's address> to share it again." (with no address kept: "Ask the sender …"). The delivery does not come back to the inbox: an import from an older release cannot prove which acceptance to reopen, so the sender shares it again. If removing the credentials fails, it stays held and is tried again ten minutes later; Hatchabot's log says `op.resume_failed` when the reason changes, not at every try. A held import whose draft is still there (setting up, or archived) is left for the recipient's own **Try again** on that draft.
- **Fixed in:** `v2.205.0` (HB-1714).
- **Code:** `src/orchestrator/lifecycle/operationsResume.ts` — `heldShareImportsOutOfSight`, `startResumeOperations`, `retryHeldOperations`, `resumeOne`. `src/orchestrator/transfer/transfer.ts` — `resumeShareImport`, `undoShareImport`, `heldShareWords`. `src/store/inboxStore.ts` — `legacyImportOutcomes`, `shareOrigin`.

### A shared copy leaves out a linked instruction file or daily note
- **Check:** Look for the file name and reason in the Send dialog, Share confirmation, CLI export, or the message after creating a clone or child. Check whether its target was selected for this copy.
- **Cause:** A workspace link can point to a file or directory outside the selected instructions and notes. Earlier releases could follow that link when storing setup originals or making the copy.
- **Fix:** Upgrade before sharing. Use a regular file containing the text meant to travel, or link to a file included by the same copy.
- A configured agent can share its bounded original even when its regular live file has grown too large. The share reports that the live edit was left out.
- A SOUL.md or AGENTS.md that is a hard link (a second name of another file, which may be any file of the agent's home) is not read either, and is named as a link out of the share, "(link target is outside the shared files)" (HB-2062). A master's first **Apply** of its setup values, and a **Push to children** of a master that has never applied them, read its files the same way, and refuse while one is a hard link or a link out of the workspace (a link to another file of the workspace is still left out, as above), in the words they give any agent ("AGENTS.md is a hard link (a second name of another file), which Apply values does not read — upload …, then apply the values again. Nothing was changed."; "The master's AGENTS.md is …, which a push does not read — …"). Before, such a file was read as missing: Apply values stored a layer without AGENTS.md, and rendered SOUL.md only from then on, and a push left the file out, both saying nothing. Put a plain AGENTS.md in its place (upload one in the Files tab's **Workspace**, choosing to replace it), then apply again. A master whose first Apply already ran that way: restore the snapshot it took then ("before its setup values or definition changed"), which takes the layer away again, then put the plain AGENTS.md in place and apply.
- A clone of your own agent leaves out a USER.md or a file under memory/ that is a hard link, and names it: "(a hard link: its file has another name)". To copy it, replace it by a file of its own: `cp notes.md n && mv n notes.md` (HB-2069).
- **Fixed in:** `v2.211.0` (HB-1938; hard links and the master's refusal HB-2062); a clone's hard links: `v2.212.0` (HB-2069).
- **Code:** `src/orchestrator/files/snapshots.ts` — `sharedCoreRead`; `src/orchestrator/transfer/template.ts` — `exportTemplate`, `readCloneMemory`, `readTemplateOriginal`; `src/orchestrator/definition/definitionPush.ts` — `readCapped`; `src/orchestrator/definition/setupValues.ts`

### A Download or Send leaves out SOUL.md or AGENTS.md, "not looked at since it was saved"
- **Symptom:** a Download (Share to a file), `hatchabot share` or `hatchabot export`, or a Send leaves out SOUL.md, AGENTS.md or both, and its list of files not copied says "SOUL.md (not looked at since it was saved, and it may hold another file's text; its owner can look at it on its Personality tab, under Saved instructions, then share again)". It happens on every share of a configured agent set up before the upgrade, and of its clones and children. Or the list says "SOUL.md (no record of its original from setup; …)", "SOUL.md (changed since setup; no original to share)", or "MEMORY.md (links to SOUL.md, which was left out)".
- **Check:** the agent has setup fields, and its setup values were first applied, or it was imported, accepted, cloned or derived, on Hatchabot before this release; or it is a share sent on this Hatchabot before this upgrade, or while it was rolled back; or it was restored from a full copy made before this release; or it is the owner's own Clone or Derive of an agent whose SOUL.md or AGENTS.md was a link to a file that is not an instruction file (a note, MEMORY.md), made at any time. Its owner's own Clone, Derive and Push to children still carry the file: only Download, the CLI export and Send leave it out.
- **Cause:** before v2.209.0 the first Apply of setup values could read SOUL.md or AGENTS.md through a link, save what the link led to (another file of the agent's home: its settings, a private note) as the agent's original instructions, and replace the link with a plain file. Nothing recorded which originals were read that way, so none saved before can be told from a clean one. From this release an original carries a mark bound to its text once it is known not to have come through a link: setup values applied here, a template imported from a file, a share stamped by the Hatchabot that sent it, a push or own copy of a marked original, or its owner's look. An original edited since setup has no mark that matches it.
- **Fix:** open the agent's **Personality** tab and, under **Saved instructions** (there whenever setup saved originals, also when its Setup values are not shown: stopped, or its setup fields cleared), press **Look at them** (at the public address it asks for your second factor again). Each saved original is shown as plain text, with what a Download or Send makes of it. For one "not looked at since it was saved": if it is the agent's own instructions, press **Confirm**, then share again. If it is not (it may hold another file's contents: settings, a private note), do not confirm: make a new agent from the right text and set it up; an original edited or cleared on the same agent never becomes shareable again. One look on a master, then **Push to children**, marks every child; a child looked at on its own keeps its look through a push of that same text from a master not looked at, and loses it with other text. A Confirm says "SOUL.md changed since you looked at it: look at it again. Nothing was confirmed." when the text changed after it was shown (a file saved, a push from its master, a snapshot restored): press **Look at them** again. An original with "no record of its original from setup" or "changed since setup" is shown too, with those words and no **Confirm**: a look cannot make it shareable (below). The `hatchabot` command has no step for it, and the management chat cannot confirm: it is a person's look.
- "no record of its original from setup": setup kept no fingerprint of the original, so nothing can show it is the text setup saved, and a look cannot either. That is an agent set up on v2.203.0 or earlier, one set up again after a restore to a snapshot from before its setup, or one restored from a full copy made on v2.203.0 or earlier. To share it, set it up again on a new agent: import its template again, or make a new agent, upload the file in its Files tab and apply its setup values. A recipient can also upload the file into their own copy. It used to be left out without a word.
- "changed since setup" means the original was edited after its setup values were applied (HB-1696), so there is none to share; it used to be left out without a word too. "links to SOUL.md, which was left out": MEMORY.md is a link to a file this share left out for one of these reasons.
- **Fixed in:** `v2.211.0` (HB-1948)
- **Code:** `src/orchestrator/transfer/template.ts` — `exportTemplate`, `originalState`, `checkedFileHashes`, `importTemplate`, `NOT_CHECKED_REASON`, `NOT_RECORDED_REASON`; `src/orchestrator/transfer/inbox.ts` — `createInbox`; `src/orchestrator/definition/setupValues.ts`; `src/orchestrator/definition/definitionPush.ts` — `masterChecked`; `src/orchestrator/transfer/transfer.ts` — `importAgent`; the look: `src/orchestrator/definition/savedOriginals.ts` — `createSavedOriginals`; `src/store/originalsMark.ts` — `writeOriginalsChecked`; `src/api/agents/definitionRoutes.ts` — `registerDefinitionRoutes`; `web/app/values.js` — `lookAtSavedOriginals`, `confirmSavedOriginal`

### An import onto a runner asks about an image the runner has: "an image on <runner> already has the name …, and nothing here says it is this one"
- **Symptom:** a restore, a move from another Hatchabot or an import with `--host <runner>` of an agent on a derived image stops with that problem, even with `--build-image`, where an older release pinned the runner's image of that name. (Before this release's words named the runner, the problem said "an image here already has the name …" of a runner's image too, HB-1572.) Or a Download of an agent on a derived image whose record was deleted says "…'s record is gone, so its lines are not known" in place of a recipe.
- **Check:** Settings → Advanced → Derived images on this machine has no image of that name (it was deleted, or never made here), and `docker images` on the runner lists `hatchabot-runtime:derived-<name>`.
- **Cause:** with no record here, nothing says the runner's image of that name has the file's lines: older releases pinned it by its name, so an agent could run a leftover of other lines, and a Download of it carried a recipe without its lines.
- **Fix:** if the runner's image is a leftover, remove it there (`docker rmi hatchabot-runtime:derived-<name>`, once no container uses it) and import again with `--build-image` (or Build); or import onto this machine, which builds the image and its record here. A runner's copy stamped from the record's older lines is not pinned either: the import offers to build it again, which builds the record's lines there and leaves the record as it was. After a **rollback** to v2.210.0 and the upgrade back, a record that release changed names no machine: on this machine it is judged as before, and on a runner an image of its name is taken only as a copy of it.
- **Fixed in:** `v2.211.0` (HB-1572).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `settleImage`, `importImageVersion`; `src/orchestrator/machines/imageRecipe.ts` — `recipeFor`, `copyOfRecord`; `src/orchestrator/transfer/moves.ts` — `ensurePinnedImage`
