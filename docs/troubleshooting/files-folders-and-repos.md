# Troubleshooting: Files, folders and repos

Covers: an agent's files and core files (SOUL.md, AGENTS.md), uploads and downloads, shared folders, setup values, snapshots, and repos as data sources.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Files, folders and repos

### A workspace file save succeeds but reopening the file shows the old contents

- **Check:** Reopen the file at its workspace path after saving. Check whether its folder or the file being staged changed during the save.
- **Cause:** The writer reopened its staging name and trusted the rename result without verifying the file at the requested path.
- **Fix:** Retry after the folder has stopped changing. The writer now holds its staging file open through publication and checks the destination, byte count and digest before reporting success. Conditional writes also check the published contents.
- **Fixed in:** `v2.210.0` (HB-1937)
- **Code:** `src/orchestrator/files/snapshots.ts` — `writeFileInAgent`.

### Something the agent wrote in its MEMORY.md is gone after you saved the file

- **Check:** The file was open in the agent's settings (Personality → File) while the agent, or Hatchabot, wrote to it, and **Save file** was pressed afterwards. The snapshot taken just before the save (Personality → Snapshots) has the missing lines.
- **Cause:** The editor put the text it had opened, with your changes, over whatever the file held by then.
- **Fix:** Copy the lines back from that snapshot, or restore it. Since the fix, a save over a file that changed after it was opened is not made: the page says so, keeps what you typed, and offers **Open the newer one** or **Save over it** (a snapshot is taken first, as before any save, unless SOUL.md, AGENTS.md or MEMORY.md is over 256 KB). The Hatchabot agent, and a page opened before the upgrade, still replace the file.
- **Fixed in:** `v2.212.0` (HB-2111).
- **Code:** `web/app/connections.js` — `saveEditFile`, `openNewerFile`; `src/orchestrator/files/coreFiles.ts` — `save`; `src/orchestrator/files/snapshots.ts` — `readCoreFile`, `writeFileInAgent`

### A new setup value is "applied", but SOUL.md still has the old one; children get the master's value

- **Check:** The agent has setup fields (Personality → Setup values), and its SOUL.md, AGENTS.md or description was edited in the app since. Apply values with a new answer: the file keeps the old one. For a master: after **Push to children**, or in a new child, the text has the master's own answer where the child has another in its Setup values.
- **Cause:** The editor shows the file with the values filled in. Saving it made that the text everything later is made from, with the value where the field's `{{key}}` had been. Apply values then had nothing to fill in, and a push or a new child carried the master's value.
- **Fix:** In the agent (for children, in the master), put `{{key}}` back where the value stands, save, then press **Apply values**; for children, push again: each has kept its own answer. A field that is meant to go is taken out under **Setup fields**. Since the fix, a save (or an upload over the file, or a new description) names the fields it left out; Apply values says which ones are in no file; and "Nothing was pushed" or "Not made" means the master's text still lacks a field its children have, or were asked for.
- **Fixed in:** `v2.212.0` (HB-2110).
- **Code:** `src/domain/templateParams.ts` — `fieldsLeftOut`, `leftOutNote`; `src/orchestrator/files/coreFiles.ts` — `save`; `src/orchestrator/files/agentHome.ts` — `upload`; `src/orchestrator/definition/setupValues.ts` — `prepare`; `src/orchestrator/definition/definitionPush.ts` — `push`; `src/orchestrator/transfer/copies.ts` — `derive`

### A restored snapshot leaves a placeholder without an editable field

- **Check:** Compare the key inside the placeholder with the current environment and data-source field keys.
- **Cause:** Restore kept the current definition when a saved file field used the same key.
- **Fix:** Rename the current setup field to a distinct key and retry Restore. Restore and recovery identify the key before applying the snapshot. A parameter edit that arrives during restore waits for the files and setup layer to finish.
- **Fixed in:** `v2.210.0` (HB-1916)
- **Code:** `src/orchestrator/files/snapshots.ts` — `snapshotFieldConflict`, `restoreSnapshot`, `restoreParamLayer`

### Saving a core file reports success but leaves a directory at the file path
- **Check:** the intended core file path is a directory or a symlink to a directory, and saving leaves a temporary file inside it instead of replacing the requested file.
- **Cause:** ordinary move semantics treated the target directory as a container for the temporary file.
- **Fix:** atomic replacements explicitly treat the destination as a file. Actual directories are refused; a destination symlink is replaced rather than followed into its directory.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/files/snapshots.ts` — `writeFileInAgent`

### A folder download passes its size check despite a failed measurement
- **Check:** the requested folder is a regular file, or measuring it fails after printing a partial total. The preflight must fail instead of accepting that total.
- **Cause:** the shell pipeline returned the output formatter's success, hiding the measurement failure, and did not check that the target was a directory.
- **Fix:** require a directory and a successful complete measurement before returning a size.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/files/agentFiles.ts` — `duShell`

### Saving one core file changes a different file through a leftover temporary link
- **Check:** an old temporary path beside the destination is a symlink or hardlink to another core file. A save must leave that other file and the old link untouched.
- **Cause:** unconditional saves reused a fixed temporary suffix or a container PID, and shell redirection followed an existing link before the final rename.
- **Fix:** reserve an unpredictable staging path exclusively, then clean up only that owned path on failure. Small and streamed writes both preserve the destination until the replacement is ready.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/files/snapshots.ts` — `writeFileInAgent`

### A filename ending in a newline opens or overwrites its differently named sibling
- **Check:** Files contains distinct entries whose names differ only by trailing newlines. Reading, uploading or archiving the selected entry must use that exact path.
- **Cause:** shell command substitution stripped trailing newlines from resolved paths and archive path components; a folder-size formatter could also misread newline-containing output.
- **Fix:** preserve resolved path bytes with a sentinel, split archive paths without command substitution, and return only the size field from a successful folder measurement.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/files/agentFiles.ts` — `guard`, `duShell`, `tarArgv`

### An agent on a runner says it has a folder it cannot see
- **Check:** the agent runs on a runner (its tile says so); its Data tab lists a folder; Test on it answers "runs on another machine … not mounted there"; the agent answers from nothing when asked about the folder.
- **Cause:** a folder is a bind mount of this machine's disk, which a runner's docker cannot see. The mount was skipped there in silence while the agent's AGENTS.md said it had the data.
- **Fix:** remove the folder from its Data tab (or move the agent to this machine). Since the fix a folder cannot be added to an agent on a runner, and an agent with folders cannot be moved to one (the move says which folders). The older shared-folders setting (`sharedPaths`, set through the API or CLI) still took one until v2.171.0.
- **Fixed in:** `v2.165.0`; `v2.171.0` for `sharedPaths`
- **Code:** `src/api/data/appRoutes.ts` — `'/v1/agents/:id/data-sources'`; `src/orchestrator/apps/dataSources.ts` — `runs on another machine`; `src/orchestrator/transfer/moves.ts` — `folders_stay_here`; `src/orchestrator/lifecycle/agentEdits.ts` — `folder-runner`; `src/api/agents/lifecycleRoutes.ts` — the `'/v1/agents/:id'` patch route; `src/providers/localDockerProvider.ts` — the `hostMounts` skip for a remote daemon

### An agent finds a shared folder empty, though the files are on the machine
- **Symptom:** after a Rebuild (or a Start) an agent says a folder shared with it is empty. The folder had been renamed or moved, or is on a drive that was not plugged in. Its Test said "The folder is there and readable".
- **Check:** `ls -ld <the folder's path>` on the machine: empty, and owned by root. Since the fix, Test says so itself, and a folder that was not there at the last build is named on the agent's Data tab and under Alerts.
- **Cause:** Docker makes a shared folder that is missing when a container starts, empty and owned by root, and the agent was given that one.
- **Fix:** put the files back at that path: plug the drive in, or remove the empty folder (`sudo rmdir <path>`, which removes nothing that holds files) and move yours back. Then Rebuild. Since the fix a folder that is not there is left out of the build, nothing is made on the machine, and the next Rebuild after it is back mounts it again. An empty folder owned by root that you made yourself looks the same as Docker's: Test names it, and it is mounted all the same. With rootless Docker, or on a Mac, Docker's own folder belongs to you and looks like any empty one: Test says "It is empty now". After a reboot Docker starts the agents by itself, and still makes a folder that is missing then: Rebuild once the drive is in. A Start, or a message to a sleeping agent, whose folder has gone since is such a rebuild too: the agent's activity says it was rebuilt. Under the `manual` rebuild policy that one is on the image the agent runs, not on a newer one.
- **Fixed in:** `v2.213.0` (HB-2118).
- **Code:** `src/orchestrator/coordination/foldersAtBuild.ts` — `folderNow`, `judgeFolders`, `folderGoneSinceBuild`; `src/orchestrator/provisioning/runtimeSpec.ts` — `buildRuntimeSpec`; `src/orchestrator/provisioning/rebuild.ts` — `keepImage`; `src/orchestrator/lifecycle/hibernation.ts` — `rebuildOnWake`; `src/orchestrator/apps/dataSources.ts` — `empty-root`

### After Revert on a snapshot, the editor still shows the old text, and Save puts it back
- **Check:** an agent's Personality tab; Revert on a snapshot; the file shown is unchanged, and after Save the revert is gone (the snapshot list has a new "pre-edit" entry holding the reverted text). If the browser reported a network error, check Activity for a restore that continued on the machine.
- **Cause:** since `v2.156.0` the revert runs in the background and answers before it has written anything; the page read the file straight away and never read it again, so Save wrote the old text back. A later version followed the operation on receipt of its acknowledgement. Losing that response left Save enabled while the server could still be restoring the file.
- **Fix:** upgrade. Until then, wait for Activity to show that the restore has finished, then reopen the agent before editing; to undo an accidental Save, revert to the newest "pre-edit" snapshot.
- **Fixed in:** `v2.164.2` for an acknowledged restore; `v2.205.0` (HB-1671) also locks Save before dispatch and checks the current operation after a lost acknowledgement.
- **Code:** `web/app/connections.js` — `revertSnapshot`; `web/app/operations.js` — `v2FollowOp`, `v2OpEnded`

### Sharing a folder that holds a custom backup folder was allowed
- **Check:** `HATCHABOT_BACKUP_DIR` is set (to a NAS, for example), and an agent's Data or Shared folders list that folder or one above it.
- **Cause:** the share check refused only the default backup folder. A backup set holds the database and `secret-key.env`, which together unlock every credential in the install.
- **Fix:** upgrade. Such a share is now refused, and an existing one fails at the agent's next rebuild with "A shared folder is no longer safe to mount". Remove it from the agent's Data, then rebuild.
- **Fixed in:** `v2.164.2`
- **Code:** `src/domain/sharePaths.ts` — `sharePathProblem`

### An agent could be given `~/.ssh`, or the whole home folder, where the home folder is reached through a link
- **Symptom:** on a machine where `/home` (or your home folder) is a link to another disk, an agent's Data accepts `~/.ssh`, `~/.config` or the whole home folder, and **Bring in an agent** offers them. Elsewhere they are refused.
- **Check:** `realpath ~` prints another path than `echo ~`. Then look at each agent's Data tab for a folder in your home that holds keys or credentials, or the home folder itself.
- **Cause:** a folder is judged by where it really is, and the home folder's rules were compared by its name, so with a link between them they never matched. The same went for a folder of keys that is itself a link (`~/.ssh` to a folder of dotfiles, say): the place it leads to could be shared.
- **Fix:** upgrade: both are judged by their real place. A folder already shared so stops that agent's next rebuild with "A shared folder is no longer safe to mount": remove it from the agent's Data, then rebuild. If an agent had `~/.ssh` or a credentials folder, make new keys: it could read them.
- **Fixed in:** `v2.212.0` (HB-2224).
- **Code:** `src/domain/sharePaths.ts` — `sharePathProblem`, `realPlace`

### A file whose name ends in ".constructor" (or another of JavaScript's own names) fails to open in Files
- **Check:** opening the file in the browser from Files gives an error; other files open.
- **Cause:** the table of file types was looked up with inherited names too, so `.constructor` gave a function instead of a type.
- **Fix:** upgrade, or download the file instead of opening it.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/files/agentFiles.ts` — `inlineType`

### An upload with a very long file name fails, or leaves a `.part` file in the folder
- **Check:** the file's name is longer than about 230 bytes (a non-Latin name reaches that sooner; each character can be 2–4 bytes), and the upload failed with a "File name too long" error. Or the folder in Files holds a `<name>.part-…` file after an upload that failed partway (a full disk, the agent stopped meanwhile).
- **Cause:** the file was written beside its target as the target's name plus a `.part-…` suffix, which made a 255-byte name too long to write. A write that failed left that file behind.
- **Fix:** upgrade, then upload again. Delete a leftover `.part-…` file in Files. Since the fix, the file is written under a short name of its own (`.hatchabot-upload-….part`, hidden), which is removed when the write fails.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/files/agentFiles.ts` — `putArgv`

### An upload replaced a file that appeared while it was being sent, though "overwrite" was not asked for
- **Check:** the agent (or another upload) wrote a file under the same name in the seconds the upload was streaming; the file now holds the upload, and no "already exists" message came.
- **Cause:** the name was checked before the bytes streamed and the finished file was moved into place with `mv -f`, which replaced whatever had appeared meanwhile.
- **Fix:** restore the file from a backup or a snapshot if it mattered. Since the fix, an upload without overwrite goes into place with `ln -T`, which refuses a name that appeared meanwhile and answers "already exists".
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/files/agentFiles.ts` — `putArgv`

### A restore was interrupted and now says "That snapshot no longer exists"
- **Check:** the agent had 20 automatic snapshots (Files → Snapshots); a restore of the oldest one was interrupted (a restart part-way), and Alerts offers to finish it, but finishing fails because the snapshot is gone.
- **Cause:** the restore first takes a safety snapshot of the current files. At the 20-snapshot limit, taking it pruned the oldest automatic one, which was the snapshot being restored.
- **Fix:** choose "revert" in Alerts: the safety snapshot ("before restoring …") still holds the files as they were. Since the fix, pruning never removes a snapshot the agent's unfinished operation names.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/files/snapshots.ts` — `captureSnapshot`, `restoreSnapshot`; `src/store/store.ts` — `pruneAutoSnapshots`

### The file editor closed by itself, and what you were typing was lost
- **Check:** you saved a file, then opened another agent's (or another) file in the editor before the save finished; the editor closed while you typed.
- **Cause:** the first save's answer closed whatever the editor showed when it came back.
- **Fix:** open the file again and redo the edit. Since the fix, a save closes the editor only if it is still showing the file it saved. If the editor has moved on, the save is reported in a toast.
- **Fixed in:** `v2.164.2`
- **Code:** `web/app/connections.js` — `saveEditFile`, `loadEditFile`

### An uploaded core file reverts on Apply values or produces an inconsistent snapshot
- **Check:** upload SOUL.md or AGENTS.md through Files, then apply setup values. The uploaded text disappears, or a snapshot taken during the upload combines old and new files.
- **Cause:** raw uploads bypassed the core-file queue and the saved template layer. Budget and documentation writers also used a separate queue.
- **Fix:** use a build with this fix. Uploads, core edits, snapshots and AGENTS.md commits share one queue. A successful upload into the resolved workspace updates its template layer, including through a folder alias. Failed writes leave that layer unchanged; core uploads enforce the text and size limits.
- **Fixed in:** `v2.185.1` (HB-0631).
- **Code:** `src/orchestrator/files/coreFileTurns.ts` — `withCoreFilesTurn`, `withAgentsMdTurn`; `src/api/data/fileRoutes.ts` — `'/v1/agents/:id/fs/file'`; `src/orchestrator/files/agentHome.ts` — `upload`; `src/orchestrator/files/agentFiles.ts` — `putArgv`

### An old deploy key stays on an agent after a repo is removed and added again
- **Symptom:** no error; after removing a private repo and adding it again under the same name, the old deploy key is still in the agent's `~/.openclaw/.ssh/<name>_deploy` until the new one first syncs.
- **Check:** the key file there is not the new source's key.
- **Cause:** the new row marked the old key's removal done before the new source's sync had run.
- **Fix:** Sync the new source; upgrading prevents it.
- **Fixed in:** `v2.191.0` (HB-0963).
- **Code:** `src/orchestrator/apps/gitDataSources.ts` — `scrubRemovedNow`; `src/orchestrator/apps/gitSource.ts` — `buildGitRemovalScript`

### A repo Test spins far past its time limit
- **Symptom:** **Test** on a repo (an agent's Data tab) spins far past 25 seconds, and a second Test says one is already running.
- **Check:** `ps` shows an ssh started by `git ls-remote` still running after the limit.
- **Cause:** only git was killed at the limit; the ssh it started kept the output open.
- **Fix:** upgrade. Before, kill that ssh by its PID.
- **Fixed in:** `v2.191.0` (HB-0930).
- **Code:** `src/orchestrator/apps/gitSource.ts` — `defaultRunner`, `probeGitSource`

### Setup values: "Write failed. Nothing was changed." but AGENTS.md has the new values
- **Symptom:** applying setup values says `Write failed. Nothing was changed.` while AGENTS.md has the new values and Setup values shows the old ones.
- **Check:** read AGENTS.md in Files: it has the values you just applied.
- **Cause:** a write that timed out after landing was taken as not landed, so it was not put back.
- **Fix:** upgrade. Before, restore the snapshot taken before the values were applied.
- **Fixed in:** `v2.191.0` (HB-1083).
- **Code:** `src/orchestrator/definition/setupValues.ts` — `prepare`

### A setup value goes back to its old one after another was applied on another page
- **Symptom:** a setup value (Chores day: Sunday) was applied on one page, a phone for example, while the agent's Personality tab was open on another one. There a different value was changed and applied, and the first one is back to what it was before (Saturday), in SOUL.md and AGENTS.md too.
- **Check:** the agent's Setup log has two `params.applied` close together. The snapshot the second one took first ("pre-params") has the value that was lost.
- **Cause:** Apply values sends every value of the form, and those not touched went along as they were when the form was drawn.
- **Fix:** upgrade: a value left as the form showed it keeps what it is now, one that was reset meanwhile too. The same value changed on both pages is as the later one says. Until then, apply the lost value again.
- **Fixed in:** `v2.212.0` (HB-2207).
- **Code:** `src/orchestrator/definition/setupValues.ts` — `leftAsStored`; `web/app/values.js` — `renderSetupValues`, `saveSetupValues`

### A setup field added on another page is gone after a later Save fields
- **Symptom:** a setup field was added (or changed, or taken off) on one page and saved, while the agent's Personality tab was open on another one. After a **Save fields** there, the list is without it, and shared copies no longer ask for it.
- **Check:** Personality → Setup fields does not list the field, though its save said "Saved … setup fields".
- **Cause:** Save fields sent the whole list, as it was when the page was drawn, with what was changed there.
- **Fix:** upgrade: the list goes with the one it was edited from, a field another page added, changed or took off since is as that page left it, and the page then shows the list as saved. Until then, add the field again.
- **Fixed in:** `v2.212.0` (HB-2210).
- **Code:** `src/orchestrator/lifecycle/agentEdits.ts` — `mergeSetupFields`; `web/app/values.js` — `fillSetupFields`, `saveSetupFields`

### After applying setup values, AGENTS.md lists an old mailbox, repo or peer
- **Symptom:** after Apply on Setup values, AGENTS.md lists a mailbox, repo or peer you removed, or lacks one you added, until the next rebuild. A new refusal reads `AGENTS.md has a code fence that doesn't close above "<section>"; fix it, then apply the values again.`
- **Check:** compare AGENTS.md's `## Google accounts` or `## Data sources` with the agent's settings.
- **Cause:** the stored setup layer was rendered whole over the file, with the sections Hatchabot keeps as they were when the layer was written.
- **Fix:** upgrade. Before, Rebuild the agent after applying values. For the refusal, close the code fence in AGENTS.md.
- **Fixed in:** `v2.191.0` (HB-0959).
- **Code:** `src/orchestrator/definition/setupValues.ts` — `withLiveSections`

### After a snapshot restore, Setup values asks for different fields than the files use
- **Symptom:** after restoring a snapshot, Setup values asks for different fields than the files use, and Apply leaves `{{town}}`-style text in them.
- **Check:** the restored files name a `{{field}}` that Setup values doesn't list.
- **Cause:** the setup fields were not restored with the layer.
- **Fix:** upgrade, then restore again. Snapshots taken before the upgrade don't carry their fields.
- **Fixed in:** `v2.191.0` (HB-0966).
- **Code:** `src/orchestrator/files/snapshots.ts` — `captureSnapshot`, `restoreParamLayer`

### Choosing another core file throws away what you typed
- **Symptom:** in an agent's core file editor, choosing another file replaces what you typed, without a word.
- **Check:** the edit was not saved before the switch.
- **Cause:** the picker loaded the other file straight away.
- **Fix:** before upgrading, save before switching; after upgrading, answer the question it asks.
- **Fixed in:** `v2.191.0` (HB-0936).
- **Code:** `web/app/connections.js` — `pickEditFile`, `loadEditFile`

### The app stops answering while an agent's AGENTS.md is saved or read
- **Symptom:** the whole app stops answering for many seconds while an agent's AGENTS.md (or another managed file) is saved or read.
- **Check:** the file has thousands of lines of four or more spaces then three backticks that never close.
- **Cause:** such fences were read in quadratic time.
- **Fix:** upgrade; before, close or remove those fences.
- **Fixed in:** `v2.191.0` (HB-0921).
- **Code:** `src/openclaw/workspace.ts` — `fenceMask`, `closersAfter`

### A folder removed from an agent comes back, or the Data tab shows an older list
- **Symptom:** two quick × presses on an agent's older shared folders (ones with no Make writable button), and the folder the first one removed is back; or after two quick changes on the Data or Advanced tab, the list shows one of them undone, until the sheet is opened again.
- **Check:** open the agent's sheet again: the list as the machine has it is drawn then.
- **Cause:** each change answers with the agent's whole list, and the answers were drawn as they came, an older one over a newer; and the older Data tab sent the whole list of legacy folders left, based on what the page last drew.
- **Fix:** press × again on the folder that came back, once nothing is being saved. After upgrading, the newest answer is the one drawn, and a legacy folder's × pressed while another change to its folders is out says `Wait for the last change to its folders to be saved, then press × again.`
- **Fixed in:** `v2.193.0` (HB-1485) for overlapping presses in one view; in `v2.205.0` (HB-1671), removal names one path and the server removes it from the current list inside the write transaction. A concurrent replacement that would grant a removed folder again returns a conflict. Read the current list before retrying.
- **Code:** `web/app/connections.js` — `removeDataSource`; `web/app/sheetstate.js` — `sheetSave`; `src/orchestrator/lifecycle/agentEdits.ts` — `createAgentEdits`

### Removing one legacy folder from the command line is refused because of another folder

- **Symptom:** `hatchabot folders <agent> rm <name>` of a legacy read-only folder fails with a refusal that names a different folder, one the agent keeps.
- **Check:** The agent has two or more legacy folders (made before data sources), and the one the refusal names no longer passes the share checks (moved, or now outside what may be shared).
- **Cause:** The command sent back the whole list of folders that stay, and every one of them was checked again; the page sends only the one removal.
- **Fix:** Upgrade: the command now asks to remove only the named folder. Before then, remove it from the agent's Data tab.
- **Fixed in:** `v2.210.0` (HB-0044).
- **Code:** `src/cli.ts` — `runFolders`

### An agent seems to forget part of its AGENTS.md (or MEMORY.md), with no warning
- **Symptom:** an agent ignores instructions near the middle or end of a long AGENTS.md, MEMORY.md or SOUL.md, though they are in the file. Nothing said the file was large.
- **Check:** the agent's Alerts (its Overview) say "its AGENTS.md has … characters, near the 20,000 of it OpenClaw puts in every turn" (or "past"), or that its instruction files "come to … characters with each cut to its own limit", and its trail has the same line. Files shows the file's size. Hatchabot reads the sizes on its usage pass, about every 10 minutes while the agent runs; an asleep agent keeps its last reading, and the first pass after the upgrade reads them anew.
- **Cause:** OpenClaw puts at most 20,000 characters of each instruction file in every turn (4,000 of USER.md, from OpenClaw 2026.9.7), and 60,000 of them all, each counted at most at its own limit; past that it cuts the file to fit, and the agent sees only part of it. `bootstrapMaxChars` and `bootstrapTotalMaxChars` in `openclaw.json` (the agent's entry, then `agents.defaults`) change those figures. BOOTSTRAP.md counts while the agent's first setup is pending, and HEARTBEAT.md and TOOLS.md on OpenClaw before 2026.9.6. Hatchabot's own sections of AGENTS.md (data sources, install notes, peers and the rest) count too. Nothing warned before: the token steward flagged only a file already past the limit, and only to the manager, and it counted trailing blank lines OpenClaw drops.
- **Fix:** upgrade: an agent whose file reaches 85% of what OpenClaw takes of it (17,000 characters of AGENTS.md; OpenClaw's own doctor calls that "near"), or whose files reach 85% of the total together (51,000), is under Alerts and once on its trail, keyed on which files and how far, so a cleared one comes back only when that changes. Once said, a file (or the whole) stays said until it is under 80% of its limit (16,000 characters of AGENTS.md; 48,000 in all), so an agent that keeps a file trimmed around 85% has one finding, not one raised and cleared at every pass (HB-1977); a Clear from Alerts holds while the finding names the same files (and the total), each no worse than when it was cleared: cleared while past the limit and trimmed to near, it stays; cleared while near and now past the limit, where OpenClaw cuts the file, it shows again, as it does when the finding ends or names other files (the rest of the Clear stands). A Clear made before this release says how far, and is read with what it says. A file the usage pass could not measure (refused, an I/O error; not one that is gone) changes nothing: the last complete measurement, its Alert and its Clear stand until a read is complete. Sizes are counted as OpenClaw counts them (characters, trailing blanks left out); a file over 1 MB is said as "over 1 MB". Shorten the file under Files, or ask the agent to move what it rarely needs into another file it reads when it needs it. Hatchabot only reads the sizes; it never changes the files.
- **Fixed in:** `v2.211.0` (HB-0518; the 80% hold, a Clear that holds while no worse, and a failed measurement kept apart: HB-1977).
- **Code:** `src/orchestrator/usage/tokenHealth.ts` — `instructionPressure`, `instructionAlertOf`, `instructionKeyNames`, `instructionClearHolds`, `instructionClearOf`, `promptLimits`, `fileLimit`; `src/orchestrator/usage/sourceUsage.ts` — `sampleAgentUsage`, `sayInstructionAlert`, `lastCompleteInstructions`; `src/orchestrator/usage/usage.ts` — `USAGE_READER_SCRIPT`; `src/orchestrator/lifecycle/agentList.ts` — `createAgentList`; `web/app/operations.js` — `agentAttention`, `attentionCleared`, `instructionClearHolds`
