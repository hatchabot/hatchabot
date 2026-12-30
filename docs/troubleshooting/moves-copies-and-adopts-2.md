# Troubleshooting: Moves, copies and adopts (part 2 of 2)

Covers: moving an agent to another machine or Hatchabot, exports and imports, clones and new children, templates, and adopting an agent from OpenClaw.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file. This area is in 2 parts: [part 1](moves-copies-and-adopts.md), part 2.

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

### A move to another Hatchabot, or `hatchabot rehost`, stops with "Couldn't snapshot the agent's state." while the agent is at work
- **Symptom:** a move is refused with those words before anything was sent, most of the time or now and then, and works when tried while the agent is idle. The agent goes on running here.
- **Check:** the agent was answering, or running a task, as you pressed it, and its disk is not full.
- **Cause:** the move measures the agent's volume while the agent still runs, to refuse one too large for a move before stopping it. `tar` says so when a file changes as it is read, and the move took that for a copy that failed.
- **Fix:** upgrade, or try again while the agent is idle. The copy that is sent is made after the agent has stopped, as before.
- **Fixed in:** `v2.213.0` (HB-2136).
- **Code:** `src/providers/portableArchive.cjs` — `archive`
