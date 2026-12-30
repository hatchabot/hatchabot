# Troubleshooting: Agents, builds and rebuilds (part 1 of 2)

Covers: making, starting, stopping, sleeping and rebuilding an agent, its health and Checks, its core files, and its tile on the home screen.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file. This area is in 2 parts: part 1, [part 2](agents-builds-and-rebuilds-2.md).

## Agents, builds and rebuilds

### An agent’s heavy job is slower than before
- **Symptom:** after a rebuild, a CPU-heavy task takes longer even when the host has idle cores.
- **Check:** on the Docker host running the agent, run `docker inspect --format '{{.HostConfig.NanoCpus}}' <container>`. Divide by one billion to get its CPU ceiling. Zero means unlimited. Compare with `docker info --format '{{.NCPU}}'` on that same host.
- **Cause:** by default each new or rebuilt agent can use half that daemon’s CPUs, with a minimum of one. A six-CPU runner gets a ceiling of three. A one-CPU daemon gets one. If Docker cannot report its count or enforce quotas, Hatchabot omits the limit and logs the reason under `runtime.cpu_limit`. A requested ceiling above the host count is clamped and logged there.
- **Fix:** set `HATCHABOT_AGENT_CPUS` in the Hatchabot installation settings to a larger CPU count (for example, `4.5` on the six-CPU runner), or `0` to remove the limit. Restart Hatchabot and rebuild the affected agent when ready. Other agents take the setting at their next rebuild.
- **Fixed in:** — (a setting; the CPU share is new in `v2.208.0`, HB-0081).
- **Code:** `src/providers/localDockerProvider.ts` — `provision`, `agentCpuLimit`.

### Ping reports “Operation not permitted” when launched in a rebuilt agent
- **Check:** on the agent’s Docker host, inspect its image with `docker image inspect --format '{{ index .Config.Labels "org.hatchabot.caps-free" }}' <image>`. An older image has no label. Check whether `docker exec <container> ping -c1 127.0.0.1` exits 126.
- **Cause:** an older runtime ships ping with a file capability. The kernel refuses to execute that file when Docker drops the capability from the container’s bounding set.
- **Fix:** upgrade Hatchabot and rebuild the agent. Older and pinned images get the bounding-set entry needed to execute ping. To drop every capability, rebuild or update the runtime image on the agent’s host, select the updated image if the agent is pinned, then rebuild the agent.
- **Fixed in:** `v2.208.0` (HB-0081).
- **Code:** `docker/Dockerfile.runtime`; `src/providers/localDockerProvider.ts` — `provision`.

### An agent I had stopped, or one asleep, came back up after I moved it to another source or changed a setting
- **Check:** its Setup log shows `rebuild` steps right after the change, and the agent was stopped or asleep (💤) before it. The changes that did this: Bulk actions → Move to source, Settings → AI → Switch & rebuild, Migrate all (other accounts' agents too), its browser, connecting or removing a chat app, swapping a bot, and where a Discord or Slack bot answers.
- **Cause:** those paths rebuilt a stopped agent to apply the change, and a rebuild ends with the agent running: answering on its chat apps and able to spend on its source. Nothing warned about it.
- **Fix:** upgrade, and press Stop if it came up. A stopped or sleeping agent now stays down through such a change: its card says "A change is waiting", and its next Start or wake is a rebuild with the change in it, whatever the Automatic rebuilds policy says. A Rebuild pressed by name still starts it, and says so first. One exception: a sleeping agent given a Discord or Slack bot comes up, since nothing wakes it for those. While a move, an import, a restore or an archive is under way or waiting for your choice, these changes are refused with that operation's line: it stopped the agent, not you, and it decides what runs next. Settle it, then make the change.
- **Fixed in:** `v2.173.0`
- **Code:** `src/api/agentChecks.ts` — `operationRefuses`; `src/orchestrator/sources/aiSources.ts` — `switchAgentToSource`; `src/orchestrator/lifecycle/hibernate.ts` — `wakeAgent`, `rebuildOnWake`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `rebuildOrOwe`, `oweRebuild`; `src/orchestrator/lifecycle/power.ts` — `startStopped`

### After a failed setup, the bot told everyone "This agent has been removed", but it is only FAILED
- **Check:** the agent still exists, FAILED with a Retry button; the message arrived around the time its first boot or restore failed.
- **Cause:** undoing a failed setup gave the bot back to the pool with the same call Delete uses, and that call says goodbye.
- **Fix:** upgrade: a failed setup now says nothing to members. On an older version, tell them the notice was wrong and press Retry; the notice cannot be taken back.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/provisioning/setup.ts` — `runProvisionSteps`; `src/channels/telegramPool.ts` — `#farewell`, `setup-failed`

### An agent waiting for a bot token turns FAILED with "The agent runtime is missing", again and again, and the pasted token is gone
- **Check:** the agent's first boot failed once; its trail shows `reconcile.runtime_missing` within a couple of minutes of each Retry, while it showed the token prompt.
- **Cause:** undoing the failed setup removed the container but left its name on the record, and deleted the pasted token. Retry then parked it on the token prompt, and the next health sweep read the missing container as damage. Every other rule of that sweep leaves an agent waiting on its owner alone.
- **Fix:** upgrade: it stays waiting, and a pasted token is kept for the Retry (until a restart: it waits in memory, as a freshly pasted one does). On an older version, press Retry and paste the token before the next sweep, or skip Telegram.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/lifecycle/reconcile.ts` — `applyReconcileRule`; `src/channels/telegramManual.ts` — `setup-failed`

### After a failed restore, clone or import, Retry stops on a BotFather token prompt
- **Check:** it was restored, cloned, derived or imported; its first attempt failed; the pool has no free bot now. The Restore dialog says it comes back without Telegram when no bot is free.
- **Cause:** that promise was passed to the first attempt only, so a Retry asked for a token like a brand-new agent.
- **Fix:** upgrade: the choice is kept on the agent until it runs, and a Retry goes on web-only. On an older version, press **Continue without Telegram** on the prompt.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/lifecycle/rebuildQueue.ts` — `kickProvision`, `setAgentWebOnlyIfNoBot`

### A stopped agent turned FAILED with "Something went wrong setting up your agent", from pressing Start or Rebuild
- **Check:** its container is still there and stopped (`docker ps -a`), and its Setup log has `rebuild.failed` with a reason such as a missing key. It had been switched to a source whose key is missing or no longer shared.
- **Cause:** the check that catches a refused rebuild before anything is touched ran only for a running agent. On a stopped one the refusal landed in the step that marks a rebuild failed, and a FAILED agent cannot be started. Start could do this too, when a required rebuild was due.
- **Fix:** upgrade. The agent now stays stopped with its container untouched, and the rebuild's operation fails with the reason ("Not rebuilt: … It stays stopped as it was."). Fix the source, then press Start. With nothing owed but a required rebuild, the next Start brings up the container as it is. On an older version, fix the source and press Retry.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/provisioning/rebuild.ts` — `rebuildAgentInner`, `renderedEarly`; `src/orchestrator/lifecycle/power.ts` — `startStopped`, `renderRefusedRecently`

### I pinned a stopped agent to an image, pressed Start, and it still runs the old image
- **Check:** the Pinned view names the new image, but `hatchabot list` or the tooltip of the agent's icon shows the old OpenClaw version; the note under Image said a stopped agent "moves when it starts".
- **Cause:** a plain Start boots the existing container, and a pinned agent was never counted as behind, so nothing rebuilt it.
- **Fix:** upgrade: Start or a wake now rebuilds an agent onto its pin when the container runs another image. On an older version, press Rebuild.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/lifecycle/power.ts` — `pinNotRunYet`, `startStopped`

### Asked to install a tool, an agent tries `sudo` or `apt-get`, or says it cannot install anything
- **Check:** the agent runs OpenClaw 2026.9 (its icon's tooltip says), and its `TOOLS.md` (the agent's files) holds "Installing tools (managed by Hatchabot)" while its `AGENTS.md` does not. Typing `/context` in its console lists the files put in every turn: on 2026.9 `TOOLS.md` is not among them.
- **Cause:** Hatchabot wrote the rules for installing tools (into HOME: `~/.local/bin`, `npm install -g`, `pip install --target ~/.openclaw/pylibs`, `on-rebuild.sh`) into `TOOLS.md`. OpenClaw 2026.9 no longer puts `TOOLS.md` in the prompt (its doctor merges the file into `AGENTS.md` instead), so the agent only knew them if it thought to open the file.
- **Fix:** upgrade, then rebuild the agent (or wait for its next rebuild). The section is now kept in `AGENTS.md`, which every OpenClaw version reads, once; Hatchabot's copy leaves `TOOLS.md`, and a `TOOLS.md` with nothing else in it is removed. Your own notes in either file stay, including ones the doctor already moved into `AGENTS.md`; OpenClaw's unedited `TOOLS.md` template, if the doctor moved that too, is taken out. On an older version, tell the agent in chat to read its `TOOLS.md` before installing anything.
- **Fixed in:** `v2.174.0`
- **Code:** `src/openclaw/workspace.ts` — `withInstallSection`, `toolsMdWithoutInstallSection`, `installConventionsSection`; `src/orchestrator/files/agentsMd.ts` — `syncDataSourceDocs`, `syncInstallDocs`

### An agent installs a Python library, and its script says "No module named …"
- **Symptom:** the agent ran `pip install --target ~/.openclaw/pylibs …`, as its AGENTS.md tells it to, and the library is in that folder, but its own scripts do not find it. A scheduled shell-command task may, once the agent has restarted.
- **Check:** ask the agent to run `ls ~/.local/lib/python3*/site-packages/hatchabot-pylibs.pth`: no such file. Its script works with `PYTHONPATH=~/.openclaw/pylibs` in front of the command.
- **Cause:** the folder was only on `PYTHONPATH`, which OpenClaw takes out of the environment of every command an agent runs, and only once a container had started with the folder there (HB-2201).
- **Fix:** upgrade, then rebuild the agent: the build tells the image's Python of the folder, whatever image the agent runs, and libraries already installed are found. Until then, put `PYTHONPATH=~/.openclaw/pylibs` in front of the command. A virtual environment does not get them this way: install into it. After a new image, a PDF tool that says `cannot import name …` has met libraries made for the Python before: empty `~/.openclaw/pylibs` and install them again.
- **Fixed in:** `v2.212.0` (HB-2201).
- **Code:** `src/openclaw/seedScript.ts` — `renderSeedScript`; `src/openclaw/workspace.ts` — `installConventionsSection`; `docker/entrypoint.sh`

### A rebuild stops with "A shared folder is no longer safe to mount", for a folder brought in from OpenClaw
- **Check:** the agent's Data lists a folder shared at its own path (brought in with "Bring in from OpenClaw"); the message names it, and says it is a symlink, is or holds a folder that may not be shared, or "would cover" a path such as `/usr`, `/opt` or `/home/node`.
- **Cause:** every shared folder is checked again at each build, and a folder shared at its own path lands at that same path inside the agent, which may not be on or over the agent's home or the image's system folders. Before v2.169.0 those folders were left out of the check.
- **Fix:** remove the folder from the agent's Data and share it again at `/data` (without "at its own path"), or share a folder that is safe; then rebuild.
- **Fixed in:** `v2.169.0`
- **Code:** `src/domain/sharePaths.ts` — `hostPathTargetProblem`, `sharePathProblem`; `src/orchestrator/provisioning/runtimeSpec.ts` — `buildRuntimeSpec`

### A rebuild or setup fails with `seed failed at "<step>": …`
- **Check:** the agent's Setup log (`rebuild.failed` / `provision.failed`) names the step, then the tail of stderr and stdout.
- **Cause:** one step of the workspace seed failed; the step named is the cause (older releases printed the last output of an earlier, optional step instead, such as "Plugin llama-cpp is not associated with a tracked package install").
- **Fix:** read the named step's output; Retry/Rebuild after fixing its cause. A first Discord attach on OpenClaw 2026.9 failed this way before v2.72.3: upgrade.
- **Fixed in:** `v2.72.3`
- **Code:** `src/domain/seedOutput.ts` — `SEED_STEP_MARK`. `src/providers/localDockerProvider.ts` — `seedFailure`

### An agent stays on "Deleting" and does not go away
- **Check:** its tile or page says it is being deleted long after Delete was pressed; Hatchabot restarted (or was stopped) while the delete ran. `hatchabot ls` shows it DELETING.
- **Cause:** a delete the process was stopped in leaves the agent DELETING, and nothing finishes it on its own. Before v2.171.0 the agent's page offered no Delete in that state, so only `hatchabot delete <agent>` finished it.
- **Fix:** open the agent and press Delete… at the foot of its Overview: it finishes the delete. While a delete is still running, a second one is turned away ("It is being deleted already").
- **Fixed in:** `v2.171.0`
- **Code:** `web/app/sheet.js` — `renderV2Pane`; `src/api/agents/lifecycleRoutes.ts` — `deleteAgent`; `src/orchestrator/lifecycle/agentRecords.ts` — `deletesRunning`, `whileDeleting`

### A new agent's first setup failed, and after Delete its volume is still on the disk
- **Check:** `docker volume ls` lists a `hatchabot-<name>-<id>-vol` for an agent that no longer exists; its setup had failed at the seed or at creating its container (a missing image, a Docker error) before it was deleted.
- **Cause:** the volume is made before the step that failed, but the agent was given no runtime until that step succeeded, so the rollback had nothing to remove and Delete found nothing to remove either.
- **Fix:** upgrade; a failed first setup removes the volume it made, or, when it cannot, keeps its name on the agent so Delete removes it. Remove an orphan left by an older version with `docker volume rm <name>` once you are sure no agent uses it.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/provisioning/setup.ts` — `runProvisionSteps`; `src/providers/localDockerProvider.ts` — `runtimeRefFor`

### Archive seems to do nothing: the tile stays "Ready" for about 20 seconds
- **Check:** the archive dialog had "save the conversation to memory first" ticked, and the Setup log shows "conversation written to memory" (or "could not be written") and then "archived" some seconds after the click.
- **Cause:** that save is a whole agent turn, run before the state changes; before 2.142.0 nothing marked the agent meanwhile, so the click looked lost.
- **Fix:** wait: it archives, and says so if the save failed ("Archived, but couldn't save the conversation…"). Upgrade: from 2.142.0 the tile spins with "Archiving — saving its conversation to memory" from the click, `hatchabot list` says ARCHIVING, and a second tap is refused.
- **Fixed in:** `v2.142.0`
- **Code:** `web/app/templates.js` — `archivingHere`, `confirmArchive`; `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id/archive'`; `src/orchestrator/lifecycle/agentRecords.ts` — `archiving`, `progressOf`

### A working agent was left STOPPED and FAILED after a rebuild that could not start
- **Check:** the Setup log says the rebuild was refused at render time (an engine-free image with the memory service off, an un-shared source, a missing secret).
- **Cause:** before v2.91.0 the old container was stopped before the refusal.
- **Fix:** upgrade: a refused rebuild keeps the agent running and says why; fix the named cause, then rebuild.
- **Fixed in:** `v2.91.0`
- **Code:** `src/orchestrator/coordination/renderRefusals.ts` — `renderRefused`

### A rebuild says "Rebuilt", but the agent still runs as before (a new AI source or setting did not take)
- **Check:** the agent's Setup log has `rebuild.failed` with `keptRunning: true` at that time, and the rebuild's entry under its operations said "Rebuilt.".
- **Cause:** the new configuration could not be rendered (a missing credential, an un-shared source, an engine-free image with the memory service off), so the rebuild kept the old container running, and its operation was counted a success because the agent was still RUNNING.
- **Fix:** upgrade: the operation now fails with "Not rebuilt: … It keeps running as it was." Fix the cause it names, then rebuild.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/coordination/renderRefusals.ts` — `renderRefusalOf`; `src/orchestrator/provisioning/rebuild.ts` — `rebuildAgent`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `kickRebuild`

### The agent's card says a model or source change landed, but the agent still answers with the old one
- **Check:** the source's default model (or the agent's source) was changed while the agent was rebuilding or being set up; `openclaw models status` in the container names the old model while the card names the new one.
- **Cause:** the build recorded as applied what the record said when the container was accepted, not what the container had been seeded with, so a change saved during a slow build was stamped as applied.
- **Fix:** upgrade, then rebuild the agent once: from v2.168.0 the record keeps the model the container was built with, and the change shows as still to apply.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/provisioning/runtimeSpec.ts` — `recordApplied`, `renderedFrom`, `buildRuntimeSpec`

### An agent you stopped started again by itself, rebuilt
- **Check:** its Setup log shows `rebuild.auto` a moment after your Stop, then a rebuild; the machine's rebuild policy is not `manual`.
- **Cause:** the automatic rebuild sweep chose the agent while it was running, then read its activity; a Stop in those seconds was not seen, and the rebuild (which starts the agent) went ahead.
- **Fix:** upgrade: the sweep checks the agent is still running, on the same machine, before it queues the rebuild. Stop it again meanwhile.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/lifecycle/rebuildQueue.ts` — `kickRebuild`; `src/orchestrator/lifecycle/autoRebuilds.ts` — `rebuildSweep`

### The Setup log says the rebuild hook ran, but the tools it installs are missing
- **Check:** `rebuild_hook.ran` in the Setup log, and the hook's output shows an error; `docker exec <container> bash ~/.openclaw/on-rebuild.sh; echo $?` exits non-zero.
- **Cause:** the hook's output went through `tail`, whose zero exit status hid the hook's own, so a failed hook (or one stopped by the 5-minute timeout) was logged as having run, and one that failed silently was not logged at all.
- **Fix:** upgrade: a failed hook is logged as `rebuild_hook.failed` with its exit code. Fix the hook (`~/.openclaw/on-rebuild.sh`), then rebuild.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/provisioning/readiness.ts` — `runRebuildHook`

### After a restart during setup, a new agent runs but its repo data source never cloned
- **Check:** the agent was being set up when Hatchabot restarted; its setup operation says it was "marked running"; the repo source shows no last sync and no error, and parked scheduled tasks are missing.
- **Cause:** a setup cut off after the agent's gateway answered was marked running on health alone; the steps after it (git sources, connections, the rebuild hook, scheduled tasks) never ran.
- **Fix:** upgrade: such a setup's steps run again after the restart, as Retry runs them, keeping the volume. For an agent already affected, rebuild it.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/lifecycle/operationsResume.ts` — `resumeBackground`; `src/orchestrator/provisioning/setup.ts` — `runProvisionSteps`

### An agent stays "Setting up" or "Rebuilding" for good after a restart
- **Check:** `docker inspect -f '{{.State.Status}}' <container>` says `dead`, `restarting` (its gateway keeps quitting) or another state that is neither running nor stopped, and the agent's operation failed with "was interrupted by a restart".
- **Cause:** reconcile handled a runtime error only for a RUNNING agent; one cut off in setup or a rebuild was left in its busy state, and every sweep judged nothing. One that keeps quitting was judged only when a sweep happened to find it up.
- **Fix:** upgrade: it is marked FAILED "… was interrupted and its runtime reported an error — tap Retry" (`restarting`: stopped after a few minutes, and "… was interrupted — tap Retry"). Then tap Retry (or `docker rm -f` the dead container first if Docker keeps it).
- **Fixed in:** `v2.168.0`; `restarting` — `v2.212.0` (HB-2095).
- **Code:** `src/orchestrator/lifecycle/reconcile.ts` — `applyReconcileRule`

### A rebuild hook stops after about one minute

- **Check:** The hook normally takes between one and five minutes. Look in the agent’s Setup log for a hook error reporting that the runtime lost the outcome.
- **Cause:** The Docker client stopped waiting after 60 seconds. The hook’s own deadline was five minutes.
- **Fix:** Upgrade so the client waits for the hook’s result. If Docker confirms the hook never started, the tracked rebuild retries once the runner is reachable. If it loses the result of an attempt, recovery skips that hook and records the interruption in Activity. Check which changes the hook made before requesting another rebuild.
- **Fixed in:** `v2.205.0` (HB-1838).
- **Code:** `src/orchestrator/provisioning/readiness.ts` — `runRebuildHook`. `src/orchestrator/provisioning/rebuild.ts` — `finishRebuild`.

### A rebuild hook’s outcome is unknown after losing a runner connection or restarting Hatchabot

- **Check:** Activity records a hook interruption or a budget stop warning that the hook may have taken effect. A completed hook that exits 255 appears as a failure with that exit code.
- **Cause:** The runner connection or service stopped before Hatchabot saved the result. The hook may already have changed the agent’s files.
- **Fix:** Inspect the changes the hook normally makes before asking for another rebuild. A hook owed after moving a stopped agent is recorded against its verified container before it runs. On restart, Hatchabot reports the interruption and skips that attempt. If Activity could not be written, the periodic recovery pass retries the warning once storage is writable. If Docker refuses exec because the container is stopped or restarting, the next Start retries it, including a Start already waiting on that reply. A running move claims its destination hook before dispatch. A later rebuild can replace the container while the reply is in transit. Activity records a confirmed reply against the original attempt. If a budget pause stopped the replacement and the operation says the next Start rebuilds it, inspect the files before that Start. The five-minute deadline includes the output pipe, even when a helper keeps it open. Activity and the journal omit the unfinished last line at the deadline and mask completed lines. Processes that ignore TERM get ten more seconds before KILL.
- **Fixed in:** `v2.206.0` (HB-1848).
- **Code:** `src/orchestrator/provisioning/readiness.ts` — `runOwedRebuildHook`, `recoverOwedHookAttempts`. `src/orchestrator/provisioning/rebuild.ts` — `deferBudgetRebuild`.

### A rebuild finishes, then a restart asks for another rebuild or reports a budget stop

- **Check:** Open the agent’s **Alerts**. A held result write shows its outcome and **Try again**. The service journal shows the operation’s result-write error. A runtime.rebuilt event in the setup log says the runtime steps finished.
- **Cause:** Recovery could queue the same rebuild again after the healthy state was saved. A late runtime reply could describe a later Stop as a budget pause. A rebuild could also clear work owed for a change accepted during its render.
- **Fix:** For a held rebuild, resolve the reported write problem and choose **Try again**. Hatchabot keeps a recorded hook completion even if the final result write failed. If the hook's reply was lost, its client was signalled or its completion could not be saved, recovery skips the attempted hook. The agent's Activity records the unknown outcome. Check the hook’s effects before choosing **Rebuild** to run it again. A reinstated budget pause stops the replacement and leaves a rebuild owed for its next Start. If the container matches neither the predecessor nor the replacement, Activity records a failed rebuild. **Try again** rebuilds the agent on its saved volume. A release with this fix keeps the verified result, preserves a later Stop and applies settings accepted after the render on the next Start. For an agent built on an older release that missed a setting, use **Rebuild** when you want it running.
- **Fixed in:** `v2.205.0` (HB-1665).
- **Code:** `src/orchestrator/lifecycle/operationsResume.ts` — `resumeBackground`. `src/orchestrator/provisioning/rebuild.ts` — `markRebuilt`. `src/orchestrator/provisioning/runtimeSpec.ts` — `recordApplied`.

### Rebuild does nothing for an agent whose gateway keeps quitting: "The current container could not be identified"
- **Symptom:** an agent does not answer because its gateway quits as it starts, and Rebuild, the button for that, changes nothing: the agent stays Running and its rebuild failed with "The current container could not be identified. Try again when the runtime answers." Trying again says the same.
- **Check:** `docker inspect -f '{{.State.Status}}' <container>` says `restarting` (or `paused` or `dead`).
- **Cause:** Docker starts such a container again and again, so it is neither running nor stopped for most of the time, and Hatchabot read which container it is only for one that is.
- **Fix:** upgrade: Rebuild replaces the agent's container whatever it is doing. On an older version, press Stop, then Rebuild. A machine that does not answer still stops a rebuild before anything is changed.
- **Fixed in:** `v2.212.0` (HB-2095).
- **Code:** `src/providers/provider.ts` — `containerIn`; `src/providers/localDockerProvider.ts` — `status`; `src/orchestrator/provisioning/rebuild.ts` — `rebuildAgentInner`

### Try again on a failed rebuild says "The container at this name could not be identified" every time
- **Check:** the agent is FAILED with those words, and the `rebuild.failed` line in its Setup log names another reason (a full disk, an image that is not there).
- **Cause:** a rebuild tried again compared the agent's container with one it had not noted, so whatever had failed was told as a container it did not know.
- **Fix:** upgrade: the card says why the rebuild failed, and the container is stopped. On an older version, go by the `rebuild.failed` line.
- **Fixed in:** `v2.212.0` (HB-2096).
- **Code:** `src/orchestrator/provisioning/rebuild.ts` — `rebuildAgentInner`

### A rebuild failed with "We stopped it so it will not keep billing", but its container goes on restarting
- **Check:** the agent is FAILED with those words, and `docker ps` shows its container as "Restarting".
- **Cause:** a rebuild that failed stopped its new container only when it saw it running or stopped. One whose gateway kept quitting was in between, and Docker went on starting it, each time with the agent's bot and AI source.
- **Fix:** upgrade: it is stopped as the message says. On an older version, `docker stop <container>`. Then see why its gateway quits (`docker logs --tail 50 <container>`: often a setting or an image it cannot run) and press Retry.
- **Fixed in:** `v2.212.0` (HB-2096).
- **Code:** `src/orchestrator/provisioning/rebuild.ts` — `rebuildAgentInner`; `src/orchestrator/provisioning/readiness.ts` — `waitForHealthy`

### A rebuild failed with "The container at this name could not be identified", but the agent is up and answers
- **Check:** the agent is FAILED with those words, its Setup log ends with `runtime.rebuilt`, and `docker ps` shows its container up, made at that time.
- **Cause:** a rebuild's last look at the new container was one question to its gateway. One too busy to answer at that moment, or one that had quit during the last steps (out of memory while its memory was indexed, or in the rebuild hook) and was starting again, failed the rebuild, and the container ran on under a FAILED card.
- **Fix:** upgrade: the gateway is waited for, for as long as after its start (a few minutes). One that stays away is stopped, and the card says so: "It was rebuilt, but its gateway stopped answering before the rebuild was finished. We stopped it." See then why it quits (`docker logs --tail 50 <container>`) and choose Try again. One that Docker does not stop leaves the rebuild held, with Try again on the agent's page. On an older version, Try again is the way out too: it rebuilds the agent on its saved volume.
- **Fixed in:** `v2.212.0` (HB-2098).
- **Code:** `src/orchestrator/provisioning/rebuild.ts` — `markRebuilt`, `unidentifiedRebuild`

### An agent restarts on its own: "its OpenClaw process quit on its own — killed for memory (exit 137)"
- **Check:** the ↻ note on the agent and `runtime.self_restarted` in its Setup log; Resources shows cap hits for its container.
- **Cause:** the container reached its memory cap. An OpenClaw 2026.9 gateway idles near 1 GB and peaks well above.
- **Fix:** give the agent more memory (its Advanced tab → Memory cap, applied at once, or `hatchabot memory <agent> <cap>`), or the machine default (`HATCHABOT_AGENT_MEMORY`, 3g).
- **Fixed in:** —
- **Code:** `src/orchestrator/health/eventLabels.ts` — `runtime.self_restarted`; `src/config/envCatalog.ts` — `HATCHABOT_AGENT_MEMORY`

### An agent's tooltip says "Restarted by itself once … (last: a memory fault)" (before v2.178.1: "last exit 135: a memory fault")
- **Check:** the tile's tooltip (its runtime part) and `runtime.self_restarted` with `exitCode: 135` in its Setup log; the container log stops with no error just before.
- **Cause:** OpenClaw's process got SIGBUS. Seen once each on two new agents within 15 minutes of their first start (OpenClaw 2026.9.6), during first-day database maintenance; Docker starts it again and nothing is lost. A chat turn in progress is restarted, and may end without a reply.
- **Fix:** none needed if it doesn't recur; resend a message that got no answer. If it keeps happening, note what ran just before (a scheduled command, a model call) and rebuild the agent.
- **Fixed in:** —
- **Code:** `web/app/home.js` — `v2RuntimeLines`; `src/orchestrator/lifecycle/selfRestarts.ts` — `lastExitCode`

### A new agent ignores what you wrote in "What is it for?"; its SOUL.md is OpenClaw's generic "SOUL.md - Who You Are"
- **Check:** open the agent's SOUL.md in Files.
- **Cause:** on OpenClaw 2026.9 the first build let OpenClaw's own scaffold files win over Hatchabot's.
- **Fix:** upgrade; for an agent already made, paste the description into SOUL.md (or recreate it).
- **Fixed in:** `v2.112.1`
- **Code:** `src/orchestrator/provisioning/runtimeSpec.ts` — `replaceScaffold`

### The Definition editor shows an empty SOUL.md (or AGENTS.md, MEMORY.md), and Save wiped the real one
- **Check:** the agent is on a runner that was asleep, or Docker was not answering, when the editor opened; the file came up empty with Save enabled (before v2.166.0). After a Save the agent's file is empty; the `pre-edit` snapshot (Snapshots on the agent's page) has what it held. The same read serves **Push definition**: a master whose files could not be read pushed nothing for that file in silence, and a SOUL.md the owner had emptied on purpose was left as it was on every child while the push said it succeeded.
- **Cause:** the read ran `head … || true` and used its output without looking at whether the command had worked, so a failed read and an empty file both came back as '' with status 200. The push built its layer from the same read and dropped a file that read as '', the only way it had to leave out a file it could not read.
- **Fix:** upgrade. The editor's read is the snapshot read now: a failed read is an error in words (502) and nothing loads, so there is nothing to save; a file that is not there is told apart from one that is there and empty (`missing: true`). The push refuses when the master's files cannot be read, and an emptied file is pushed as empty. On an older version, restore the `pre-edit` snapshot to get the file back, and open the editor only while the agent's machine is awake.
- **Fixed in:** `v2.166.0`
- **Code:** `src/api/data/fileRoutes.ts` — `/v1/agents/:id/files/:name`; `src/orchestrator/files/coreFiles.ts` — `read`; `src/orchestrator/definition/definitionPush.ts` — `readCapped`; `src/orchestrator/files/snapshots.ts` — `readCoreFile`, `EMPTY_FILE_MARK`

### The Definition editor put back older text after you went to another file and back, and Save wrote it
- **Check:** on a slow machine (or with a large file) you picked SOUL.md, then another file, then SOUL.md again and started typing; the text changed under you to an older version, or emptied with an error.
- **Cause:** a read was matched to the editor by agent and file name only, so the first SOUL.md read, answering last, matched again and replaced the newer one.
- **Fix:** revert to the snapshot taken automatically before the save (its History list, under the editor), or put the text back by hand. Since v2.168.0 only the latest read fills the editor.
- **Fixed in:** `v2.168.0`
- **Code:** `web/app/connections.js` — `loadEditFile`; `web/app/core.js` — `latest`

### "SOUL.md is a link, which the editor does not open", or a snapshot named "… — SOUL.md was a link, not kept"
- **Check:** in the agent's Files tab, open **Workspace**: the file named (SOUL.md, AGENTS.md or MEMORY.md) shows with 🔗, a link to another file (the agent, a tool it ran or someone by hand made it), or it is a second name of another file (a hard link), a folder, or a link to a folder. The editor says "SOUL.md is a link, which the editor does not open" ("a hard link (a second name of another file)", "a folder", "a link to a folder"); a snapshot, a manual one or one taken before a save, setup values, a definition push, a rebuild or a restore, keeps the other files and ends its name with "— SOUL.md was a link, not kept"; a restore ends "SOUL.md was a link; the copy taken before leaves it out, so reverting to it removes SOUL.md"; a merge of a child's proposal says "The master's AGENTS.md is a link, which a merge does not write into". A folder of that name, a fifo or a socket is left out of a snapshot the same way, its name ending "— SOUL.md was a folder, not kept" ("was not a plain file, not kept"); before HB-2062 a snapshot by hand was refused ("SOUL.md is a folder, which a snapshot does not read — ask the agent to move it aside") and an automatic one was skipped (a restore moves a folder aside, see "A folder named like a core file stopped Restore, Finish and Revert" below). Before the fix the editor showed the text of whatever the link led to (another file of the agent's home, its settings among them), without the second factor the Files tab asks for at the public address, and a snapshot stored that text, which a restore, a revert to the copy taken before one, a merge or Apply values putting a file back then wrote as the agent's own file.
- **Cause:** the editor, snapshots, the merge and Apply values read the core files with `head`, which follows a link. They now open the file without following one and refuse a link, a hard link, a folder or anything but a plain file, so what it leads to is never read. A snapshot leaves a linked file out rather than store its text; a restore writes each file by replacing what is there (a link included, never writing through it) and removes a file the snapshot lacks, a link it left out included.
- **Fix:** upgrade. To edit the file, put a file of its own in its place: in the Files tab's **Workspace**, upload a file with that name and choose to replace it (the link is replaced; what it led to is left as it is; a fifo or a socket, "not a plain file", is replaced the same way), or ask the agent to replace the link with the text it should hold; or restore a snapshot that holds the file, which replaces the link in one step. A folder of that name is not replaced by an upload ("Not that kind of path."): ask the agent to move it aside, or restore a snapshot, which moves it aside, then try again. A snapshot that left a file out restores without it: that file is removed, so "Revert to the copy taken before" a restore made while a file was a link removes that file, never putting the link or its text back. A snapshot taken before the upgrade while a core file was a link may hold that link's text, and restores as it did: delete such a snapshot (its name gives the time), or check that file's text after restoring it. If Apply values says a file "could not be put back; no snapshot could be taken before the change", the agent's events say why (a file over the size limit, say; a folder named like a core file did too before HB-2062): put that file back by hand.
- **Fixed in:** `v2.211.0` (HB-2033 and HB-2041).
- **Code:** `src/orchestrator/files/coreFiles.ts` — `read`; `src/orchestrator/files/snapshots.ts` — `readCoreFile`, `checkedCoreRead`, `CoreFileLinkError`, `putFileInPlace`, `leftOutNote`, `readCoreFiles`, `captureSnapshot`, `restoreSnapshot`, `sharedCoreRead`; `src/orchestrator/memory/proposals.ts` — `merge`; `src/orchestrator/definition/setupValues.ts`

### "AGENTS.md is a link, which a push does not read", or "…, which Apply values does not read"
- **Check:** **⬇ Push to children** skips a child with "AGENTS.md is a link, which a push does not read — upload a file named AGENTS.md into the agent's workspace from its Files tab to put one in its place, then push again" ("a hard link (a second name of another file)", or "a folder … ask the agent to move it aside"); **Setup values → Apply** answers "AGENTS.md is a link, which Apply values does not read — …, then apply the values again. Nothing was changed." In that agent's Files tab, open **Workspace**: AGENTS.md shows with 🔗, or is a folder. Before the fix both read the file the link led to: its sections Hatchabot keeps ("Data sources" and the others) were written into the new AGENTS.md, and after a write that failed part way, a child's SOUL.md that was a link was put back holding the linked file's text, as its own file.
- **Cause:** the push's reads of a child's files and Apply values' read of the live AGENTS.md used `head`, which follows a link. They now read as the editor does, never through a link (HB-2033's rule). A child's AGENTS.md is read for the sections it keeps, which a link hides, so that child is not pushed (nothing of it is changed: no snapshot, no write), as a child whose code fences leave a section unsure is not; Apply values needs the live sections too, so it refuses before anything changes. A child's SOUL.md that is a link is replaced by the push's write (the link goes; what it led to is left as it is) and, if a later write fails, is not put back.
- **Fix:** upgrade. Put a file of its own in its place: in the Files tab's **Workspace**, upload a file named AGENTS.md and choose to replace it (for a folder, ask the agent to move it aside, or restore a snapshot, which moves it aside), then push or apply again. If a push says "SOUL.md could not be put back: restore the pre-params snapshot" for a child whose SOUL.md was a link, that snapshot left SOUL.md out (its name ends "— SOUL.md was a link, not kept"), so restoring it removes SOUL.md: put SOUL.md back by hand, or restore an older snapshot that holds it.
- **Fixed in:** `v2.211.0` (HB-2051).
- **Code:** `src/orchestrator/definition/definitionPush.ts` — `readCapped`, `push`; `src/orchestrator/definition/setupValues.ts` — `prepare`; `src/orchestrator/files/snapshots.ts` — `readCoreFile`, `CoreFileLinkError`, `putFileInPlace`

### "AGENTS.md is a link, which Hatchabot does not read, so the sections it keeps there … were not brought up to date"
- **Check:** the agent's timeline (Activity) has that line ("a hard link (a second name of another file)", "a folder", "a link to a folder" or "not a plain file" in place of "a link"), after a rebuild or a change of its data sources, accounts, peers or operator profile; or "…, so its memory budget could not be checked or written there", which comes with the agent's first start or wake after each start of Hatchabot (and Hatchabot's own pass over the running agents when it starts), not only after a change of its memory cap. Each is said once while it stays so. Or a rebuild's timeline says "TOOLS.md is a link, which Hatchabot does not read, so any old install notes in it were left as they are". In the agent's Files tab, open **Workspace**: AGENTS.md (or TOOLS.md) shows with 🔗, or is a folder. An agent adopted before this release from an existing OpenClaw workspace where AGENTS.md and another file (CLAUDE.md, say) were two names of one file may have AGENTS.md a hard link, with nothing done by the agent: the adopt's copy kept the pair. Before this release the next sync read it (the agent's own text, as both names are one file) and wrote AGENTS.md back by replacing the name, which made it a file of its own: such an agent was not left broken. Since this release that sync refuses a hard link, so one still a pair stays so until it is replaced (Fix). Its "Data sources", "Memory budget", "Operator", "Google accounts" and "Peers" sections are not brought up to date while it is so. Before the fix the sync read the file the link led to (another file of the agent's home, its settings among them) and, on its next rebuild, start, or change of data sources, accounts, peers or operator profile, wrote that file's text back with the sections as the agent's own plain AGENTS.md, which the editor, snapshots and Apply values then took for its own (a fifo there held the sync until its call timed out, and every rebuild and setup waited a minute more on the install notes' read of it).
- **Cause:** the docs sync, the memory budget's own and the install notes' (which moves Hatchabot's old notes out of TOOLS.md) read AGENTS.md and TOOLS.md with `cat`, which follows a link. They now read them as the editor does, whole, never through a link (HB-2033's rule), and leave anything but a plain file of the agent's own as it is, writing nothing into it. The line is said once while it stays so (again after a restart of Hatchabot, or once it changes). The agent's peers' tool is still kept in step. An adopt now gives each name of such a pair a file of its own as it copies the files in, whatever the machine's `tar` (a Mac's keeps hard links in the copy): an ordinary AGENTS.md, a plain file of the agent's own, syncs as before.
- **Fix:** upgrade. Put a file of its own in its place: in the Files tab's **Workspace**, upload a file named AGENTS.md (or TOOLS.md) and choose to replace it (for a folder, ask the agent to move it aside), then rebuild the agent, which writes the sections into it. For an adopted hard-linked pair, download AGENTS.md's text first (the Files tab, or its other name, CLAUDE.md say, which keeps it), and upload it under AGENTS.md with replace: the upload renames a file of its own over the name, and the other name keeps what it held. An AGENTS.md that became a plain copy of another file before the upgrade stays so: open it in the editor and put back the text it should hold, or restore a snapshot taken before.
- **Fixed in:** `v2.211.0` (HB-2061).
- **Code:** `src/orchestrator/files/agentsMd.ts` — `syncDataSourceDocs`, `syncMemoryBudget`, `syncInstallDocs`, `sayOnce`; `src/orchestrator/files/snapshots.ts` — `readWholeCoreFile`, `checkedCoreWhole`, `notPlainWords`; `src/orchestrator/health/eventLabels.ts` — `agentsmd.sync_skipped`, `installdocs.skipped`; `src/providers/localDockerProvider.ts` — `workspaceExtractScript`, `importWorkspace`

### "AGENTS.md is larger than 512 KB, which Hatchabot does not read, so the sections it keeps there … were not brought up to date"

- **Symptom:** the agent's timeline (Activity) has that line after a rebuild, a start, or a change of its accounts, repos, peers or "About you"; its AGENTS.md goes on naming what it had before.
- **Check:** `docker exec <container> sh -c 'wc -c ~/.openclaw/agents/*/agent/AGENTS.md'` prints more than 524288.
- **Cause:** Hatchabot goes over the whole file for each section it keeps there, and answers nobody meanwhile, so it reads at most 512 KB. It leaves a larger file exactly as it is: it never writes back a part of one. Its own sections (about 5 KB) count too, so a file just under the limit can get them once and be too large after. Before this release it read up to 8 MB.
- **Fix:** ask the agent to shorten its AGENTS.md (what it seldom needs goes in a file of its own, which AGENTS.md names), then rebuild the agent, which writes the sections again.
- **Fixed in:** `v2.212.0` (HB-2162).
- **Code:** `src/orchestrator/files/snapshots.ts` — `readWholeCoreFile`, `notPlainWords`; `src/orchestrator/files/agentsMd.ts` — `syncDataSourceDocs`, `syncMemoryBudget`; `src/orchestrator/health/eventLabels.ts` — `agentsmd.sync_skipped`.

### Saving "About you", or rebuilding one agent, stops Hatchabot for everyone for seconds

- **Symptom:** after a save of "About you", a rebuild, or an account, repo or peer added to or taken from an agent, nobody gets an answer from Hatchabot for some seconds or longer; its own process uses a full CPU core.
- **Check:** the version is `v2.174.0` to `v2.211.1`, and one agent's AGENTS.md has a line of thousands of backticks or tildes: `docker exec <container> sh -c 'awk "length > 5000" ~/.openclaw/agents/*/agent/AGENTS.md | cut -c1-80'` shows it. Or that file has OpenClaw's TOOLS.md template in it many times (`grep -c "## Why Separate?"` counts them) under "Local notes (migrated from TOOLS.md)".
- **Cause:** Hatchabot looks for code fences in AGENTS.md before it writes its own sections there. For such a line with a line separator (a lone carriage return, U+2028 or U+2029) later on it, it tried every shorter run of backticks too, so the time grew with the square of the run: 20,000 of them held the server for eleven seconds. Each word-for-word copy of the template was cut out on its own as well, the whole file read again for each: 320 copies held it for 23 seconds.
- **Fix:** upgrade: a run is read once, whatever its length, and all the copies are cut in one read. Until then take that line, or the copies, out of the file (the agent's Files tab).
- **Fixed in:** `v2.212.0` (HB-2162, HB-2221).
- **Code:** `src/openclaw/workspace.ts` — `fenceMask`, `readFences`, `withInstallSection`, `removeInstallSections`.

### A folder (or a fifo) named like a core file stopped Restore, Finish and Revert ("cannot overwrite directory"), and every snapshot
- **Check:** in the agent's Files tab, **Workspace**, MEMORY.md (or SOUL.md, AGENTS.md) is a folder, or a fifo or a socket (the agent made it). Before the fix, **Restore** said "Its current files could not be snapshotted first (MEMORY.md is a folder, which a snapshot does not read) … nothing was changed" ("is not a plain file" for a fifo or a socket, with "Ask the agent to move it aside"), and with a folder a held restore's **Finish** or **Revert to the copy taken before** said "Couldn't write MEMORY.md: mv: cannot overwrite directory …" or "Couldn't remove MEMORY.md: … Is a directory", with no way in the app to clear the folder. Since the fix the restore goes ahead and its outcome ends "MEMORY.md was a folder: moved aside to MEMORY.md.aside-20261223-101500, not deleted" (for a fifo or a socket, "MEMORY.md was not a plain file; the copy taken before leaves it out, so reverting to it removes MEMORY.md"); the agent's timeline says "MEMORY.md was a folder: a restore moved it aside to …", and the copy taken before is named "… — MEMORY.md was a folder, not kept" ("was not a plain file, not kept"). A restore, Finish or Revert that moved a folder and then failed says the move in its answer too, and one cut off by a restart after moving a folder is held for Finish or Revert, naming where the folder went (not "nothing was changed"), the restart coming as the move answered included (HB-2062: the name is recorded before the move runs, once a look has found a folder there, and the move is taken as made only when a folder is at that name; when it cannot look, the hold says where the folder may be, "if it is not at MEMORY.md, it is there, not deleted", and Finish or Revert looks again, saying it either way). "MEMORY.md is a folder, and it could not be moved aside: …" gives mv's reason (another entry the agent made at that name in the same moment, say): try again.
- **Cause:** a restore replaces each core file by renaming a file of its own over it, and removes one the snapshot lacks with `rm -f`; neither works on a folder, and the Files tab can neither remove nor rename one. A restore, Finish and Revert now move such a folder aside, to the file's name with `.aside-` and the date and time (UTC) in the same folder (with a random end when that name is taken, by anything, a link that leads nowhere included), never deleting it, then write or remove the file. A link to a folder is replaced, as any link is. A fifo or a socket holds no text: the copy taken before leaves it out, and the write renames a file over it, as over a link.
- **Fix:** upgrade, then restore the snapshot (or choose Finish or Revert). The folder is kept whole at its new name: download it from the Files tab's Workspace, or ask the agent to use or remove it. Reverting to the copy taken before removes the restored file; it does not move the folder back. A fifo or a socket also gives way to an upload of a file of that name in the Files tab's **Workspace** (choose to replace it). Before HB-2062 a snapshot by hand was refused while such an entry was there ("MEMORY.md is a folder, which a snapshot does not read"), and one taken automatically (before an edit, Apply values, a push or a rebuild) was skipped, the timeline saying only "the snapshot … could not be taken"; now each is taken, leaves the entry out and names it ("— MEMORY.md was a folder, not kept"), and the timeline says "a snapshot left out what it could not read: …". Restoring such a snapshot later removes that file (moving a folder there aside), as for a file the snapshot lacks: its name says so. While a core file is left out, the newest snapshot that still holds its text is kept past the 20 automatic ones (they go on now, and would age it out), until a later snapshot holds that file again; restore it, or copy the text out of it, to get the file back.
- A MEMORY.md that is a fifo also held each rebuild that saves the memory first for a minute, twice, since the check whether anything was saved waited on it; it is left unread now (HB-2069).
- **Fixed in:** `v2.211.0` (HB-2058 and HB-2062); the wait: `v2.212.0` (HB-2069).
- **Code:** `src/orchestrator/files/snapshots.ts` — `restoreSnapshot`, `recoverSnapshotRestore`, `resumeSnapshotRestore`, `writeSnapshotFiles`, `putSnapshotFile`, `moveFolderAside`, `movedAsideOf`, `movingAsideOf`, `settleMovingAside`, `captureSnapshot`, `notKeptNote`, `readCoreFiles`, `putFileInPlace`; `src/store/store.ts` — `pruneAutoSnapshots`; `src/orchestrator/health/eventLabels.ts` — `snapshot.moved_aside`, `snapshot.left_out`

### `hatchabot doctor`: "N running agents are still on the shared network"
- **Check:** the doctor line.
- **Cause:** those agents were made before agents got their own isolated network, which applies at a rebuild.
- **Fix:** `hatchabot rebuild --outdated`, or wait: unless the rebuild policy is manual, the machine rebuilds each once it is idle.
- **Fixed in:** —
- **Code:** `src/doctor.ts` — `sharedNetwork`

### `hatchabot doctor`: "Agents can reach each other on their network, hatchabot-agents"
- **Check:** `docker network inspect hatchabot-agents --format '{{index .Options "com.docker.network.bridge.enable_icc"}}'` prints nothing, or `true`. It prints `false` for a network Hatchabot made. The doctor looks at this machine only: for a runner, ask its Docker (`docker -H ssh://<user>@<runner> network inspect …`).
- **Cause:** the network was made by hand. Two entries of this playbook said to run a plain `docker network create hatchabot-agents` after a prune, which leaves out the option that keeps agents apart, and Hatchabot uses a network that is there as it is. Each agent's gateway still asks for its own key; an app that an agent serves may ask for nothing.
- **Fix:** Docker cannot change this on a network that exists, so it is made again.
  1. Only on rootless Docker (`docker info` lists `rootless` under Security Options), first, as root: `modprobe br_netfilter && echo br_netfilter > /etc/modules-load.d/br_netfilter.conf`. Without that module it refuses the network Hatchabot makes, and with the old one gone no agent would start.
  2. Stop every running agent on that machine (⚡ Bulk actions → Stop, each account its own; or all at once, `docker stop $(docker ps -q --filter network=hatchabot-agents)`), and run `docker network rm hatchabot-agents`. If Docker says the network has active endpoints, it names a container that is still running on it.
  3. Start the agents again: Hatchabot makes the network itself, with them kept apart.

  If `HATCHABOT_AGENT_NETWORK` names a network that other containers use on purpose, leave that one: name another for the agents, which Hatchabot then makes, restart the service and Rebuild them.
- **Fixed in:** `v2.212.0` (HB-2131: the doctor says so, and the playbook no longer has you make the network).
- **Code:** `src/doctor.ts` — `openAgentNetwork`; `src/providers/localDockerProvider.ts` — `#agentNetworkArgs`

### `hatchabot rebuild --outdated` said "N rebuild(s) queued", but the agents were not rebuilt
- **Check:** the output has "not started: …" lines (an agent busy with another change, for example), and those agents still say they need a rebuild.
- **Cause:** a refused rebuild was printed but still counted as queued, and the command exited 0, so a script went on as if all were done.
- **Fix:** run it again once the agents are free. Since v2.168.0 it counts only the rebuilds the server took, says how many were not started, and exits 1 when any was refused.
- **Fixed in:** `v2.168.0`
- **Code:** `src/cli.ts` — `outdated`, `not started`

### `hatchabot rebuild <agent> --wait` says "is still RUNNING after N min", though the rebuild finished
- **Check:** `hatchabot ops <agent>` shows the rebuild as succeeded long before the command gave up, and the agent answers.
- **Cause:** `--wait` counted a rebuild as done only after it had seen the agent leave RUNNING; a quick rebuild that ended within its first two seconds was never seen leaving, so it waited out the timeout and exited 1.
- **Fix:** upgrade; `--wait` now follows the rebuild's operation to its end (step lines, then its outcome) and exits 1 only when the rebuild failed. On an older version, trust `hatchabot ops` over the timeout.
- **Fixed in:** `v2.171.0`
- **Code:** `src/cli.ts` — `followOperation`, `startedOperation`

### An archived agent is still running (or a pooled bot answers as two agents)
- **Check:** the agent shows Archived but `docker ps` still lists its container, or a new agent leased from the pool gets replies from two gateways; its trail has `agent.archived` just after a Start or a wake.
- **Cause:** Start, Stop and wake did not hold the agent's lifecycle lock, so an Archive pressed during a Start or wake stopped the container and gave the bot back, and then the start brought the container up again. Telegram detach had the same gap.
- **Fix:** upgrade. Then stop the leftover container (`docker stop` on the archived agent's container) and Rebuild any agent that now shares that bot. A clashing request now gets "Another operation is already running on this agent."
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/lifecycle/hibernate.ts` — `wakeAgent`; `src/orchestrator/lifecycle/power.ts` — `startStopped`, `startRefusal`

### An archive cut off by a restart is held: "its runtime could not be confirmed stopped"
- **Check:** Alerts shows a held "Archive" with this outcome; the trail has `archive.not_stopped`; the agent's runner is asleep, or `docker ps` there still lists its container.
- **Cause:** Hatchabot restarted after the agent's bot was given back but before the archive finished, and the agent's runtime could not be confirmed stopped afterwards. Before v2.160.0 the failed stop was ignored: the agent was marked archived while its container might still poll a bot that another agent could lease.
- **Fix:** wake the machine or bring Docker back, then choose **Try again** (`hatchabot ops recover <op-id> retry`). It stops the agent, checks it is down and finishes the archive. On an older version, run `docker stop` on the archived agent's container.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/lifecycle/archive.ts` — `resumeArchive`; `src/orchestrator/coordination/quiesce.ts` — `stopAndConfirm`

### An archive of a stopped agent whose copy was downloaded ended "left as it was", and its bot is gone
- **Check:** the agent was stopped with a downloaded copy (Detach or Archive warned about it); its archive operation says "interrupted by a restart before its bot was given back"; the agent still lists a Telegram bot that the pool no longer has.
- **Cause:** Hatchabot restarted after the bot was left to the copy (a pool bot taken out of the pool) but before that was recorded, and the restart undid the archive as if nothing had been given up.
- **Fix:** upgrade: such an archive is finished after a restart. On an older version, archive the agent again.
- **Fixed in:** `v2.169.0`
- **Code:** `src/orchestrator/lifecycle/archive.ts` — `resumeArchive`; `src/channels/leaveBot.ts` — `leaveBotToCopy`

### Agent-to-agent consults always fail with an unauthorized caller
- **Check:** the agent has peers, yet `/message` calls from it are refused; the stored `agent-call-token/<id>` secret does not match the live hash.
- **Cause:** the token's hash was saved before its secret; a failed write or two grants at once left them different, and nothing repaired it.
- **Fix:** upgrade, change the agent's peers once (that mints a fresh token), then rebuild it.
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/consult/peers.ts` — `ensureAgentCallToken`, `callTokenMints`

### An agent's consults are refused ("Agent call token required.") after Hatchabot stopped while its peers were changing
- **Check:** Hatchabot stopped or the machine lost power (or its disk filled) just as you changed the agent's peers, and since then every consult it makes is refused with HTTP 401 "Agent call token required.", even after a rebuild.
- **Cause:** a new call token was saved in two steps: the old one was removed, then the new one written. A stop between the two left the agent with no token at all, while the secret its container is given already held the new one.
- **Fix:** upgrade, change the agent's peers once (that mints a fresh token), then rebuild it. A new token now replaces the old one in one step, so a failure part-way leaves the old one working.
- **Fixed in:** `v2.204.0` (HB-1660)
- **Code:** `src/store/agentCallStore.ts` — `createAgentCallToken`; `src/orchestrator/consult/peers.ts` — `ensureAgentCallToken`

### An agent you disconnected from a peer still got a consult answered
- **Check:** the peer's timeline shows `a2a.consult` from that agent after you removed it from the peer's list; the peer was asleep when the consult came in.
- **Cause:** the consult's permission was checked before waking the sleeping peer, and not again once it was awake; a change made during the wake did not stop it.
- **Fix:** upgrade; the caller's permission and call token are checked again once the peer is awake.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/chat/consultRoutes.ts` — `'/v1/agents/:id/message'`; `src/orchestrator/consult/consults.ts` — `consult`; `src/orchestrator/lifecycle/hibernation.ts` — `ensureAwake`

### "Connect to each other" failed once, and after trying again the agents still cannot consult ("Agent call token required")
- **Check:** the agents list each other as peers, but a consult is refused with HTTP 401 "Agent call token required", and the first Connect returned an error.
- **Cause:** the connect saved the grants first and then made each agent's call token. When making a token failed, a second Connect found the grants already in place and skipped the token.
- **Fix:** upgrade, press Connect to each other again, then rebuild the agents it names. Connect now makes any missing token even when nothing else changes.
- **Fixed in:** `v2.160.0` (#167)
- **Code:** `src/api/chat/consultRoutes.ts` — `'/v1/agent-peers/mesh'`; `src/orchestrator/consult/peers.ts` — `mesh`, `ensureAgentCallToken`

### A script's peers update removed every peer an agent could consult
- **Check:** the agent's peers emptied right after a `PUT /v1/agents/<id>/peers` whose body had no `peerIds`, or not a list there.
- **Cause:** anything but a list was read as an empty list, which revokes every grant.
- **Fix:** upgrade: such a body is refused (HTTP 400) and changes nothing; send `{"peerIds": []}` to remove all. Grant the lost peers again (the agent's Sharing → Other agents it can ask).
- **Fixed in:** `v2.160.0` (#166)
- **Code:** `src/api/chat/consultRoutes.ts` — `'/v1/agents/:id/peers'`, `SetPeers`; `src/orchestrator/consult/peers.ts` — `set`

### An agent's "## Peers" section in AGENTS.md is cut short, or text from a peer's name reads as an instruction
- **Check:** one of the agent's peers has a name with a line break, a `#`, a run of backticks or `**` in it (an imported template's name can); in the agent's AGENTS.md, "## Peers" ends at a heading that came from that name, or the list's bold runs on.
- **Cause:** before v2.169.0 each peer's name went into the section as it was, as bold markdown, so a line break plus `## …` started a heading of its own in the agent's standing instructions.
- **Fix:** upgrade, then rebuild the agent (or change its peers): each name is written on one line in a code span. Renaming the peer to plain words also fixes it on older versions.
- **Fixed in:** `v2.169.0`
- **Code:** `src/openclaw/workspace.ts` — `peerToolsSection`, `peerOneLine`; `src/orchestrator/files/agentsMd.ts` — `syncDataSourceDocs`

### `scripts/release.sh` refuses: "The agents' browser was last refreshed on …, over 14 days ago"
- **Check:** `grep CHROMIUM_REFRESH docker/Dockerfile.browser` shows a date more than 14 days before today.
- **Cause:** on purpose. A machine builds the browser image once and keeps that day's Chromium until the image file changes. A release with an old date would leave every machine on a Chromium with known holes.
- **Fix:** set `ARG CHROMIUM_REFRESH=` to today's date, run the gates, land it with `house land` as part of the version commit (or as the next patch version), then release.
- **Fixed in:** `v2.181.0` (the check)
- **Code:** `scripts/release-check.sh`; `docker/Dockerfile.browser`; `src/orchestrator/console/browser.ts` — `browserRefreshDate`

### An agent that keeps its logins is signed out after a restart
- **Check:** `hatchabot browser "<agent>"` says "keeps its logins". Its timeline shows `browser.logins_forgotten` (forgotten, or switched off) or `browser.logins_removed` since the sign-in; or the machine lost power, or Docker or the machine restarted, within a minute of the sign-in.
- **Cause:** a kept profile is written when Hatchabot closes the browser before a stop, sleep or rebuild, and by Chromium itself about every 30 seconds. An end nobody chose (power lost, Docker restarted) loses what changed in its last half minute. The browser is also started again on a new, empty profile when its logins are switched on, switched off or forgotten, and they are deleted when the agent moves to another machine, is archived, or its browser is switched off. A site can also end a session itself (its own time limit, a password change, a sign-out elsewhere).
- **Fix:** sign it in again through **Sign in to a site**, and leave it a minute before anything restarts it. If it is signed out after every ordinary restart, check that the agent's machine is on Hatchabot 2.185.0 or later and that the timeline shows no `browser.start_failed` for it.
- **Fixed in:** — (Keep its logins is new in `v2.185.0`)
- **Code:** `src/providers/localDockerProvider.ts` — `ensureBrowser`, `stop`; `src/providers/browserContainer.ts` — `BROWSER_CLOSE_SOURCE`, `BROWSER_PROFILE_PREP`; `src/orchestrator/console/browser.ts` — `browserSweep`

### "New agent from a repo" says the name is taken after a failed first try
- **Check:** an agent with the app's name exists and is still being made or has failed, with no app installed (its App row is empty, or shows a pending install).
- **Cause:** the agent was created, a later step (model, account, install) failed, and the half-made agent kept the name.
- **Fix:** upgrade. Until then, delete the half-made agent and try again.
- **Fixed in:** `v2.153.0`
- **Code:** `web/app/sheet.js` — `appGo`

### A new agent is refused with "You already have an agent called …", naming an agent that is called something else

- **Symptom:** you make, import, clone or accept an agent called "Кухня" (or "庭", or only an emoji) and it is refused as the name of "Сад"; or "Kitchen" is refused as the name of "Cooking", which was called Kitchen before you renamed it.
- **Check:** the name you gave and the agent in the message are not the same.
- **Cause:** an agent's folders are filed under a short name of Latin letters and digits, made from the name it had first. A name wholly in another alphabet, or of emoji only, always came to the short name `agent`, so there could be one such agent; and a renamed agent keeps the short name it was made with, while the message gave its new name.
- **Fix:** upgrade. A name with letters or digits that the short name cannot hold gets one of its own (`agent-2`), so only the name itself must be free. "Kitchen" is still refused while "Cooking" has the short name `kitchen`, in words that say so: make the agent under another name, then rename it to Kitchen. In a command, or to the Hatchabot agent, `kitchen` then fits both agents and is refused with their two names: write the name as it is shown. On an older version, do the same for a name in another alphabet: make it with a Latin word in the name ("Кухня kitchen"), then rename it.
- **Fixed in:** `v2.212.0` (HB-2185).
- **Code:** `src/orchestrator/coordination/agentName.ts` — `newNameRefusal`, `slugForNew`; `src/domain/slug.ts` — `slugLosesPart`, `freeSlug`

### A git data source added again still holds the old repo, or a writable one cannot push ("PUSH-DISABLED-read-only-public-clone")
- **Check:** in the agent, `git -C ~/.openclaw/<mount> remote -v` shows another repo than the source's card, or a push URL of `PUSH-DISABLED-read-only-public-clone` for a source added with a deploy key.
- **Cause:** removing a git source kept its clone on the volume (until v2.167.0, which deletes it). A source added again at the same mount found that clone and skipped cloning, keeping its old address and, from a public source, its disabled push URL.
- **Fix:** upgrade and rebuild the agent. A clone of the same repo is repointed (and can push again with a deploy key); a clone of another repo is moved aside to `<mount>.replaced-<time>` (its files are kept) and the new repo cloned.
- **Fixed in:** `v2.160.0` (#88, #89)
- **Code:** `src/orchestrator/apps/gitSource.ts` — `retainedCloneCheck`, `buildGitSyncScript`, `buildPublicGitSyncScript`

### A shared repo's folder in the agent is empty, though its card shows no problem; or it "didn't sync — docker exec timed out"
- **Symptom:** the agent says the repo has no files. The card said "didn't sync" once and is clean since a Rebuild, or never said anything.
- **Check:** in the agent, `git -C ~/.openclaw/<repo> log -1` says "does not have any commits yet", and the repo at the git host has some.
- **Cause:** a download that took over a minute, or was going on when the agent was stopped or rebuilt, was cut short and left a half-made clone in the repo's folder. Every later sync found a clone there and left it as it was.
- **Fix:** upgrade and rebuild the agent. The repo is downloaded beside its folder and takes its place once it is whole; what the agent had put in the empty folder is kept beside it as `<repo>.replaced-<time>`. A clone with a commit in it is never replaced. A download may take 30 minutes now, and the agent counts as busy meanwhile; **Remove** ends it, and one that brings nothing for three minutes is given up. A repo added while another one downloads is left for the next Rebuild, and its card says "Not downloaded yet". For a repo that takes longer than that, ask the agent to `git clone` it into that folder itself: the sync takes it as it is. One with a deploy key needs that key for it: `GIT_SSH_COMMAND='ssh -i ~/.openclaw/.ssh/<repo>_deploy -o IdentitiesOnly=yes -o UserKnownHostsFile=~/.openclaw/.ssh/known_hosts' git clone <address> ~/.openclaw/<repo>`. Before the upgrade: remove the repo from the agent and add it again.
- **Fixed in:** `v2.213.0` (HB-2103).
- **Code:** `src/orchestrator/apps/gitSource.ts` — `cloneStep`, `gitSyncReason`; `src/orchestrator/apps/gitDataSources.ts` — `syncGitDataSources`, `endRepoDownload`

### A git data source stops syncing with "Couldn't verify the git host's SSH key" (git host key)
- **Check:** the source's error says it is not the key this agent trusted; in the agent, `ssh-keygen -F <host> -f ~/.openclaw/.ssh/known_hosts` prints the key it trusts, and `ssh-keyscan <host>` prints a different one.
- **Cause:** the agent trusts a git host's SSH key from its first sync and keeps it. Before this release every sync added whatever key answered for the host, so a swapped key was trusted silently; now a different key is refused.
- **Fix:** compare the new key's fingerprint (`ssh-keyscan <host> | ssh-keygen -lf -`) with the one the git host publishes. Only if they match, run `ssh-keygen -R <host> -f ~/.openclaw/.ssh/known_hosts` in the agent and rebuild it; the next sync trusts the new key. If they do not match, do not clear it: something else is answering for that host.
- **Fixed in:** `v2.162.0` (#202)
- **Code:** `src/orchestrator/apps/gitSource.ts` — `hostKeyTrustLine`, `gitSyncReason`

### Text at the end of an agent's AGENTS.md is gone after a rebuild, below a code example that quotes "## Data sources" (or another managed heading)
- **Check:** the agent's AGENTS.md has a code block that is never closed (a ```` ```bash ```` with no closing line), and later a ```` ```` ```` example that shows one of Hatchabot's headings (`## Data sources`, `## Peers`, `## Installing tools (managed by Hatchabot)`…). A snapshot (Files → Snapshots) or a backup from before may still have the text that went.
- **Cause:** code fences that do not balance are read two ways. Taken as closed, the quoted heading looked real, and Hatchabot rewrote "its" section from there to the next heading, which could be the end of the file.
- **Fix:** upgrade, then put the lost text back (from a snapshot or a backup) and close the code block. Now a heading the two readings disagree on leaves the file as it is, and a section ends at the first code fence after its heading too, so it never runs into the agent's code. Removing a section no longer changes blank lines anywhere else in the file. A ```` ``` ```` indented 4 spaces or more is read as text in an indented code block, not as a fence, as Markdown readers do. A template export (Share) still takes out every copy of Hatchabot's sections that either reading calls real, so the owner's details never travel because of the agent's fences.
- **Fixed in:** `v2.178.0`
- **Code:** `src/openclaw/workspace.ts` — `managedSection`, `fenceMask`, `FENCE_LINE`, `readFences`, `replaceSection`, `removeSection`, `removeSectionEverywhere`, `extractSection`, `withInstallSection`, `installBlocks`; `src/orchestrator/transfer/template.ts` — `stripManagedSections`

### An agent's AGENTS.md still lists a Google account, a peer or a folder that was taken away
- **Check:** the agent's activity says "AGENTS.md line N: some Markdown readers take it to close the code fence opened on line M and others do not, so … was left as it was", naming the section (once for each version of the file, not on every rebuild). Its AGENTS.md has a code block at line M that opens with one run of backticks and is closed at line N by a longer one, or never closed. Or it says "… left as it was, since a code fence above it does not close the way it opens", and a code block indented 4 spaces or a tab (in a numbered or bulleted list) quotes the section's heading at the start of a line.
- **Cause:** where the agent's code fences do not balance, Hatchabot cannot tell whether the section's heading is real or quoted in an example, so it leaves that section as it is rather than risk the agent's own text. Before the fix it did this without saying so.
- **Fix:** close the code block in AGENTS.md at the line it names (the same backticks it opened with, on a line of their own), or indent the quoted lines of an indented block as far as its fences, then rebuild the agent. The section is then brought up to date. A template export (Share) takes Hatchabot's sections out either way. Pushing a master's definition skips such a child, before any copy is taken, and reports "its AGENTS.md has a code fence that doesn't close above "Data sources"; fix it and push again" (or "Google accounts"): fix it the same way and push again. When it is the master's own AGENTS.md, a child with its own section of that name reports "<the master>'s AGENTS.md has a code fence that doesn't close above …; fix it there and push again"; one without gets the push with every copy of the master's Google accounts taken out.
- **Fixed in:** `v2.178.0`
- **Code:** `src/openclaw/workspace.ts` — `unsureSections`, `fenceDisagreement`, `readFences`, `fenceMask`, `readSection`, `managedSection`; `src/orchestrator/files/agentsMd.ts` — `syncDataSourceDocs`; `src/api/agents/definitionRoutes.ts` — `push-definition`

### An agent's AGENTS.md changes on the rebuild after a section was added, with only a blank line removed
- **Check:** after a section was added to the agent's AGENTS.md (say `## Peers`, when it got its first peer), the next sync wrote the file again, and the only change was the blank line before that section taken out.
- **Cause:** a section was appended with a blank line before it, and the next sync replaced the section above it together with that blank line.
- **Fix:** none needed; it happens once. Since the fix a section keeps the blank lines that ended it, so a second sync writes nothing.
- **Fixed in:** `v2.178.0`
- **Code:** `src/openclaw/workspace.ts` — `replaceSection`

### An AGENTS.md edit saved just after adding a public repo is gone, and no snapshot has it
- **Check:** a public repo was added to the running agent shortly before the save; the saved text is not in AGENTS.md, which has the text from before the save plus a "## Data sources" section naming the new repo, and no snapshot holds the saved version (the save's own `pre-edit` snapshot has the text from before it).
- **Cause:** before v2.168.0 adding a public repo cloned it and then rewrote AGENTS.md's data-sources section in the background without holding the agent, unlike every other change to its files. The rewrite read AGENTS.md, and a save made before it wrote back was written over with the older text.
- **Fix:** upgrade: the clone and the rewrite hold the agent, so a save in those seconds is refused with "Another operation is already running on this agent"; save again once it is over. On an older version, write the edit again, and wait for a public repo's clone to finish before editing AGENTS.md.
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/data/appRoutes.ts` — `'/v1/agents/:id/data-sources'`; `src/orchestrator/apps/dataSources.ts` — `syncDataSourceDocs`; `src/orchestrator/files/agentsMd.ts` — `syncDataSourceDocs`

### An AGENTS.md edit saved just after a memory cap, About you, Push definition or removing a repo is gone
- **Check:** shortly before the save, the agent's memory cap or the machine's agent memory default was changed, About you (the operator profile) was saved, its master pushed its definition, or a repo was removed from it; the saved text is not in AGENTS.md, which has the text from before the save with its "## Memory budget", "## About the operator" or "## Data sources" section updated.
- **Cause:** before v2.169.0 those changes rewrote AGENTS.md's managed sections in the background without holding the agent, as adding a public repo did before v2.168.0. The rewrite read AGENTS.md, and a save made before it wrote back was written over with the older text.
- **Fix:** upgrade: each rewrite holds the agent, so a save in those seconds is refused with "Another operation is already running on this agent"; save again once it is over. An agent busy with something else when the change is made gets its sections at its next start or rebuild. On an older version, write the edit again.
- **Fixed in:** `v2.169.0`
- **Code:** `src/orchestrator/files/docsSync.ts` — `syncDocsHeld`; `src/api/agents/definitionRoutes.ts` — `'/v1/agents/:id/push-definition'`; `src/api/machine/machineSettingsRoutes.ts` — `'/v1/machine-defaults'`; `src/orchestrator/settings/defaults.ts` — `createDefaults`; `src/api/ops/opsAgentRoutes.ts` — `'/v1/operator-profile'`; `src/orchestrator/ops/hatchabotAgent.ts` — `setOperatorProfile`; `src/orchestrator/files/agentsMd.ts` — `syncDataSourceDocs`

### An agent's template or downloaded copy will not import: "That template file is malformed or from an incompatible version" or "That export is malformed … (agent.dataSources)"
- **Check:** the agent has more than 32 data sources (its Data tab lists them).
- **Cause:** a template and a full copy carry at most 32 data sources, but adding a source had no limit, so an agent could hold more and its own export could not be read back.
- **Fix:** upgrade, then remove data sources until it has 32 or fewer and export again. Since this release adding a 33rd source is refused ("already has 32 data sources").
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/apps/dataSourceLimits.ts` — `MAX_DATA_SOURCES`; `src/orchestrator/transfer/template.ts` — `dataNeeds`; `src/orchestrator/transfer/transfer.ts` — `dataSources`; `src/api/data/appRoutes.ts` — `'/v1/agents/:id/data-sources'`; `src/orchestrator/apps/dataSources.ts` — `MAX_DATA_SOURCES`


### A template made here will not import ("That template file is malformed or from an incompatible version"), though the agent has 32 data sources or fewer
- **Check:** on the agent's Data tab, a folder or repo has a name over 128 characters; or Advanced → Extra credentials lists more than 64 variables.
- **Cause:** a template carries names of at most 128 characters and at most 64 variables. A folder or repo with a longer name was accepted, and two variables added at the same moment (two tabs) could each take the 64th place.
- **Fix:** upgrade, then remove the long-named source (rename the folder, or share it at its own path, and add it again) or the extra variables, and share again. Since this release a longer name is refused when added, and a variable past the 64th is refused even when two arrive together.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/apps/dataSourceLimits.ts` — `MAX_MOUNT_NAME`; `src/api/data/appRoutes.ts` — `'/v1/agents/:id/data-sources'`; `src/orchestrator/apps/dataSources.ts` — `MAX_MOUNT_NAME`; `src/api/agents/agentSecretRoutes.ts` — `'/v1/agents/:id/env'`; `src/orchestrator/transfer/template.ts` — `parseTemplate`

### Adding a variable under Advanced → Extra credentials fails with an error (a 500) instead of "is already set", or an agent has 65 variables
- **Symptom:** with a second writer on the same database (a second Hatchabot process on the data folder, or a script writing to it), adding a variable of a name the other writer had just added fails with an internal error, an agent ends with one variable over 64, or a Remove answers ok for a variable the other writer had already removed.
- **Check:** Advanced → Extra credentials lists 65 variables, or the server log shows `UNIQUE constraint failed: agent_env.agent_id, agent_env.name` for the add. One Hatchabot process alone never runs anything between the add's last look and its insert, so with one process this is not the problem.
- **Cause:** the add's last look at the name and the limit and its insert were two statements, and a Remove ignored what its delete found (HB-1754).
- **Fix:** upgrade. Remove the extra variable (its template cannot be imported with 65), and add again any that failed. Since the fix the look and the insert are one statement: a name another writer added first answers 409 "is already set", the 65th is refused, and a Remove of a variable already gone answers "No such variable."
- **Fixed in:** `v2.205.0` (HB-1754)
- **Code:** `src/orchestrator/agentSecrets/envValues.ts` — `createEnvValues`; `src/store/agentEnvStore.ts` — `addAgentEnv`, `deleteAgentEnv`

### Two private repos with the same name are both data sources of one agent, and each sync swaps which one it holds
- **Check:** the agent's Data tab lists two git sources with the same name (the last part of their addresses), and the agent's `~/.openclaw/<name>` holds whichever synced last.
- **Cause:** both were added at almost the same moment (two tabs): the name check ran before each saved its deploy key, and neither saw the other.
- **Fix:** upgrade, remove one of the two sources, and rebuild the agent so its clone is the one kept. Since this release a name being added is held until its source is saved, and the second add is refused.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/apps/dataSources.ts` — `addingSources`; `src/api/data/appRoutes.ts` — `'/v1/agents/:id/data-sources'`

### Sharing a folder "at its own path" says "… is already shared with this agent", but it is not
- **Check:** the agent already shares another folder at its host path whose path differs only in where the `/` and `-` fall (`/srv/recipes/family` and `/srv/recipes-family`).
- **Cause:** a host-path folder was told apart by a name flattened from its path, and the two paths flatten to the same name.
- **Fix:** upgrade: a host-path folder clashes only with the same folder, and its name gets a number when another has it.
- **Fixed in:** `v2.169.0`
- **Code:** `src/api/data/appRoutes.ts` — `'/v1/agents/:id/data-sources'`; `src/orchestrator/apps/dataSources.ts` — `is already shared with this agent`

### A deleted agent reappears for a few seconds on the home screen
- **Check:** right after deleting or archiving, the tile comes back and then goes away again.
- **Cause:** two overlapping refreshes, with the older answer arriving last.
- **Fix:** upgrade. Otherwise it corrects itself on the next refresh.
- **Fixed in:** `v2.153.0`
- **Code:** `web/app/cards.js` — `refresh`, `refreshNow`

### A removed AI source or machine, or an answered pairing knock, shows again for a few seconds
- **Check:** right after removing an AI source or machine, or approving someone who knocked in a chat app, the old entry (or "🔑 Knocking") comes back and goes away again by itself.
- **Cause:** the guard against overlapping refreshes covered the agent list only: an older refresh's sources, machines or knocks that arrived after a newer one's replaced them.
- **Fix:** upgrade. Otherwise it corrects itself on the next refresh.
- **Fixed in:** `v2.162.0`
- **Code:** `web/app/cards.js` — `refreshNow`; `web/app/core.js` — `latest`

### "I used the classic look — where is X?" (no card, no ⋯ menu, no jump legend)
- **Check:** the version is v2.155.0 or later, and the account menu has no "Classic look".
- **Cause:** v2.155.0 removed the classic card view; its controls moved into each agent's page.
- **Fix:** click the agent's icon. Settings → the page's tabs; Tasks → Schedule; Invite and members → Sharing; Clone, Share, Send, Proposals → Sharing → Copy or share; Sync name and Telegram Web → Telegram; Chat → Memory and Recover context → Personality → Memory; History → Data → History; Wake, Start, Retry, Restore → the bar at the top of the page; Rebuild, Group and order → Overview, with Archive and Delete at its foot; Stop, Health and Logs → Overview → Checks; Move and Download copy → Advanced. Header items: Health (all) → Bulk actions → ❤️ Check all; Sources and the Jump legend → View by; Import and Templates → New. The one-time map on the home screen shows the same list.
- **Fixed in:** `v2.155.0`
- **Code:** `web/app/core.js` — `takeClassicChoice`, `v2DismissClassicMap`

### "Restoring … was interrupted by a restart part-way through its files"
- **Check:** a held `restore-snapshot` operation on the agent.
- **Cause:** a restart while a snapshot's core files were being written; some are the snapshot's and some are not.
- **Fix:** **Finish**, or **Revert to the copy taken before**, running or stopped. Before v2.160.0 a stopped agent answered "Start the agent first", while Start was refused until the choice was made; upgrade, then choose again (its files are written on its volume).
- **Fixed in:** `v2.155.0`; a stopped agent: `v2.160.0`
- **Code:** `src/orchestrator/files/snapshots.ts` — `resumeSnapshotRestore`, `recoverSnapshotRestore`

### Alerts listed general alerts above failed agents, and people knocking near the bottom
- **Check:** View by → Alerts; the order of its sections.
- **Cause:** the view sorted its sections by label, so the emoji decided the order.
- **Fix:** upgrade; the sections sort most urgent first, with "Waiting for your choice" at the top.
- **Fixed in:** `v2.156.0`
- **Code:** `web/app/home.js` — `v2ViewKey`

### An agent fails to build after an environment variable was saved ("must be a string without null bytes")
- **Check:** the build error says an argument "must be a string without null bytes" (ERR_INVALID_ARG_VALUE); a variable's value was pasted from a file or a program.
- **Cause:** the value held a NUL character, which a program's environment cannot carry. The setting stored it; the next build could not hand it to Docker.
- **Fix:** upgrade: such a value is refused when it is set, and an archive carrying one is refused on import with the variable's name. Remove that variable (Advanced → Environment) and set it again without the NUL, then rebuild.
- **Fixed in:** `v2.160.0` (#142)
- **Code:** `src/domain/envPolicy.ts` — `envValueProblem`; `src/api/agents/agentSecretRoutes.ts` — `'/v1/agents/:id/env'`

### The rebuild hook printed a credential in the agent's timeline

- **Check:** look for a rebuild hook event at the time the hook printed its diagnostics. The same output went to the service log. Keep any exposed value private.
- **Cause:** Hatchabot recorded the tail of the hook's output verbatim.
- **Fix:** remove the credential dump from the hook and rotate the exposed credential. Upgrade to mask credentials in hook output and provider errors, including when an interrupted rebuild resumes. Long progress output can retain its final diagnostic. The service omits oversized records and hides older hook details in Activity.
- **Fixed in:** `v2.205.0` (HB-1834).
- **Code:** `src/orchestrator/provisioning/readiness.ts` — `runRebuildHook`; `src/orchestrator/provisioning/hookDiagnostics.ts` — `redactHookDetail`.

### A rebuild or browser approval exposed a console identity

- **Check:** On an older install, a hook that printed the gateway’s allow-list or a failed browser approval could put an owner or guest identity in Activity and the service journal. An interrupted setup could also leave a private `hatchabot-seed-*` directory containing `seed.sh` in the service account’s temporary directory.
- **Cause:** The diagnostics kept identity-shaped text, and the service staged the seed on disk before starting Docker. A service kill could prevent cleanup.
- **Fix:** Upgrade to mask identities and overlapping credential values before shortening new diagnostics and to stream the seed to the one-shot container. A device approval whose Docker output was cut short records “OpenClaw output was incomplete.” If the runner loses its connection during setup, a retry waits for Docker to confirm the earlier writer stopped. Restore the runner connection and retry. Once the old setup has stopped, remove its leftover staging directory. If someone could read an exposed identity, stop the affected agent and follow the [console identity disclosure steps](console-and-web-chat.md#console-membership-sync-exposes-owner-and-guest-identities-in-process-arguments). Existing journal entries and copies may still contain the old value.
- **Fixed in:** `v2.205.0` (HB-1840).
- **Code:** `src/orchestrator/provisioning/hookDiagnostics.ts` — `redactHookDetail`. `src/api/console/consoleRoutes.ts` — `registerConsoleRoutes`. `src/providers/localDockerProvider.ts` — `LocalDockerProvider`.

### The gateway refuses its credential after a build

- **Check:** on an agent using gateway token authentication, check the type of `gateway.auth.token` in its OpenClaw config without displaying the value. An affected config holds a JSON number. If initial setup failed before writing the config, look in the service log at the `error` field of `provision.failed` for the validator saying `gateway.auth.token` expected a string and received a number. The Setup log shows “Setting up the agent workspace failed.”
- **Cause:** batching parsed a digits-only token as a number. Long values could also lose digits to rounding.
- **Fix:** upgrade, then choose **Retry** in the agent’s settings if initial setup failed. For an existing agent, choose **Rebuild**. Both rerun the seed and write the credential as a string.
- **Fixed in:** `v2.205.0` (HB-1835).
- **Code:** `src/openclaw/configWriter.ts` — `buildConfigCommands`, `batchConfigCommands`.
