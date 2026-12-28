# Troubleshooting: AI sources and Claude login

Covers: AI sources and their models, Claude logins and tokens, local model sources, classes, and moving an agent to another source.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## AI sources and Claude login

### Deleting a class takes time to return “Not found”

- **Check:** Check which account sent the delete. On affected versions, a request for another account's class could wait until that account finished editing it, then return HTTP 404.
- **Cause:** Delete joined the class queue before checking ownership.
- **Fix:** Use the account that owns the class to delete it. After upgrading, a foreign or missing class id returns 404 immediately. An owner’s delete checks ownership again when its turn starts.
- **Fixed in:** `v2.205.0` (HB-1832).
- **Code:** `src/api/agents/classRoutes.ts` — `registerClassRoutes`. `src/store/classMembership.ts` — `ownedAgentClass`.

### Deleting an unused AI source briefly says an agent is switching to it

- **Check:** Look for a Set class request that answered “No such class” while the owner deleted the class's AI source. Confirm that no agent was being assigned to that source by its owner.
- **Cause:** A refused assignment could hold the destination class's AI source and enter its class queue before checking ownership. The source owner could see a temporary refusal, and class deletion could wait for the assignment.
- **Fix:** Retry the deletion. After upgrading, Set class checks ownership before taking the hold or entering the queue.
- **Fixed in:** `v2.205.0` (HB-1829).
- **Code:** `src/api/agents/classRoutes.ts` — `registerClassRoutes`. `src/store/classMembership.ts` — `ownedAgentClass`. `src/orchestrator/lifecycle/sourceHolds.ts` — `createSourceHolds`.

### An unused encrypted key remains after adding or deleting an AI source

- **Check:** on a read-only connection to the installation database, this query counts stored AI source keys that no source references. It reads no credential values.

  ```sql
  SELECT count(*) FROM secrets
  WHERE ref GLOB 'ai-profile/*'
    AND NOT EXISTS (SELECT 1 FROM ai_profiles WHERE secret_ref = secrets.ref);
  ```

- **Cause:** Add stored the key before inserting the source. Delete could finish removing the source even when deleting its key failed. The startup sweep overlooked both cases.
- **Fix:** upgrade and restart Hatchabot. The count should drop to zero. The sweep keeps every key still referenced by a source. If the startup log reports `AI source key sweep failed`, check the accompanying SQLite error, correct the storage problem and restart to retry. New local credentials commit with the profile, so a concurrent sweep cannot remove a key during Add.
- **Fixed in:** `v2.204.0` (HB-1711).
- **Code:** `src/store/aiSourceStore.ts` — `sweepOrphanKeys`. `src/orchestrator/sources/sourceChanges.ts` — `createSourceChanges`.

### Applying a default model changes an agent on another source or loses a menu edit

- **Check:** reopen the source's model list and the affected agent's AI settings. Look for an agent that switched sources, or a model added to or removed from the menu, while Apply was running.
- **Cause:** Apply decided which pins and menu to write before locking the database. Another connection could commit a change between that decision and the writes.
- **Fix:** restore the affected pin or menu entry. After upgrading, Apply reads current membership, pins and the menu under the writer lock. An agent that moved keeps its pin. If its runtime changed during the check, Apply holds its model. Check the replacement runtime before applying again. For a menu edited before Save, reopen the dialog to pick up the latest list.
- **Fixed in:** `v2.204.0` (HB-1711).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`.

### A bulk switch overwrites a newer source choice or the agent cannot use the new source

- **Check:** compare the source owner with the agent owner in AI settings and check whether the source is shared. Check whether the agent moved to another source or machine during the switch. For a stopped agent, check whether Start reused its container after an interrupted switch.
- **Cause:** the target could become private while the bulk switch was checking an agent's runtime. The assignment could also use an earlier model or runtime check, overwrite a newer choice, or commit just before a stopped agent's rebuild marker.
- **Fix:** select a source owned by the agent's account or shared with it, then rebuild. After upgrading, a switch skips agents whose owner, source or checked runtime changed. A stopped agent switched with Rebuild selected takes the new source at its next Start, including after a restart.
- **Fixed in:** `v2.204.0` (HB-1711).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `switchAgentToSource`.

### A newly created management agent points to a missing or unusable source

- **Check:** compare the management agent's selected source with the current list in AI settings. Check whether someone deleted or unshared that source during creation, or restored an older shared Claude source that uses another account’s machine login.
- **Cause:** deleting an unused source and creating the agent could both succeed between the final source lookup and the agent insert. An older shared flag could also make a foreign machine login appear available.
- **Fix:** select your own machine login or an available cloud source with its own credential, then retry setup. After upgrading, creation reports a conflict if deletion finishes first. When creation finishes first, Delete reports that the source is in use.
- **Fixed in:** `v2.204.0` (HB-1711).
- **Code:** `src/orchestrator/ops/hatchabotAgent.ts` — `createHatchabotAgent`. `src/orchestrator/sources/sourceChanges.ts` — `createSourceChanges`.

### A source disappears just after an installation handover

- **Check:** confirm that the previous owner requested deletion before the handover finished and the source is missing from the new owner's list.
- **Cause:** Delete used the previous ownership check when it removed the row and credential.
- **Fix:** add the missing source and credential again. After upgrading, a pending deletion checks the owner under the writer lock and leaves a transferred source intact.
- **Fixed in:** `v2.204.0` (HB-1711).
- **Code:** `src/orchestrator/sources/sourceChanges.ts` — `createSourceChanges`.

### Deleting an AI source while an agent switches can leave the agent without its source
- **Check:** refresh AI sources and the agent's AI tab. Check both the selected source and the source its runtime still uses pending a rebuild.
- **Cause:** a second database connection could assign the source after Delete counted its agents and before it removed the source and key.
- **Fix:** if the source was already deleted, select a working source and rebuild the agent. After upgrading, Delete rechecks usage under the SQLite writer lock. If the source is now in use, move its agents and finish their rebuilds before retrying.
- **Fixed in:** `v2.204.0` (HB-1660).
- **Code:** `src/orchestrator/sources/sourceChanges.ts` — `createSourceChanges`. `src/orchestrator/sources/aiSources.ts` — `usesSource`.

### Saving a source fails but changes its sharing or default model, or an overlapping apply skips an agent
- **Check:** reopen the source after a failed save. Check sharing, the default, the menu and the affected agents' pins. The server log may say `model.changed` even though the model stayed the same. A save that overlaps an Activity write may report `SQLITE_BUSY_SNAPSHOT`.
- **Cause:** after a ledger error rolled back the edit, PATCH could continue and commit the sharing flag by itself. It also read followers before taking the writer lock and dispatched model notifications before commit. An early default write or a model generation advanced during a failed apply could leave the menu or pins inconsistent.
- **Fix:** turn sharing back off if the source should be private, restore the intended model settings and reapply them to the affected agents. After upgrading, PATCH locks before reading followers and a ledger failure rolls back the edit. The log entry, context-cap sync, runtime menu update and model generations follow commit.
- **Fixed in:** `v2.204.0` (HB-1660).
- **Code:** `src/orchestrator/sources/sourceChanges.ts` — `createSourceChanges`. `src/store/store.ts` — `setAgentModel`, `modelGeneration`.

### A model pin was saved even though the edit reported an error
- **Check:** reopen the agent's model picker before retrying. If the new pin is present, the database committed the edit. Check the server log for an error from work that followed the commit.
- **Cause:** one callback could throw after commit, making the request fail and skipping the callback that advances the pin's generation.
- **Fix:** after upgrading, the edit returns its committed result and the remaining callbacks run. The server logs the failed callback as `[store] post-commit effect failed` with its error.
- **Fixed in:** `v2.204.0` (HB-1660).
- **Code:** `src/store/commitEffects.ts` — `CommitEffects`. `src/store/store.ts` — `setAgentModel`, `modelGeneration`.

### Joining a class reports that the agent changed while a budget switched it to a cheaper model
- **Check:** look for an edit of the agent's old class followed by a budget switch while the join was waiting. The join returns 409 although the owner made no change to the agent.
- **Cause:** the class edit cached the new model with its previous generation. The join then mistook the budget's switch for an owner edit.
- **Fix:** retry the join. After upgrading, the class records the generation when its edit commits, so the waiting join can recheck and proceed.
- **Fixed in:** `v2.204.0` (HB-1660).
- **Code:** `src/orchestrator/lifecycle/classChanges.ts` — `applyClassToAgent`, `asItsClassWroteIt`.

### Turning off the old source clears a newer household or management selection
- **Check:** reopen AI sources after two editors change the same selection. The newly selected source has lost its flag after the other editor turned off the old one.
- **Cause:** deselection cleared the current pick using a stale copy of the old profile.
- **Fix:** select the intended source again. After upgrading, turning a flag off checks which profile still holds it and, for the management assistant, who owns it.
- **Fixed in:** `v2.204.0` (HB-1660).
- **Code:** `src/store/aiSourceStore.ts` — `setAIProfileDefault`, `setAIProfileMgmtLlm`.

### Moving a source up one place sends it past several neighbours
- **Check:** compare the list before and after a single arrow click. On affected installations several sources have the same stored sort order.
- **Cause:** separating two equal sort keys could move a source past every other profile sharing the key.
- **Fix:** upgrade and use the arrows to restore the intended order. A move now puts tied keys in display order before swapping the two visible neighbours.
- **Fixed in:** `v2.204.0` (HB-1660).
- **Code:** `src/store/aiSourceStore.ts` — `moveAIProfile`.

### Choosing a model while the agent is stopped drops an apostrophe from its ID
- **Check:** select a model whose ID contains an apostrophe while the agent is stopped. After starting the agent, compare its primary model in OpenClaw with the ID on its AI source.
- **Cause:** the command that staged the selection on the stopped volume stripped apostrophes from the model reference.
- **Fix:** select the model again while the agent is running, or upgrade to the fixed version and select it again while stopped.
- **Fixed in:** `v2.204.0` (HB-1667)
- **Code:** `src/orchestrator/lifecycle/modelRuntime.ts` — `applyModelNow`

### An agent answers "Your model provider needs a new login" or "Not logged in · Please run /login", while the same source works for other agents
- **Check:** the agent's Setup log has `runtime.pins_cleared` after the fix, or, inside the container, `openclaw gateway call sessions.list` shows its sessions pinned to the `claude-cli` runtime.
- **Cause:** OpenClaw pins a runtime per conversation. Agents that once ran through the Claude Code CLI kept that pin after switching to a setup token, and the CLI has no login in the container.
- **Fix:** upgrade, then start or rebuild the agent: pins to runtimes its settings no longer name are cleared at rebuild, start, wake and boot. Do not replace tokens first.
- **Fixed in:** `v2.86.1`
- **Code:** `src/orchestrator/sources/runtimePins.ts` — `clearStaleRuntimePins`; `src/orchestrator/health/eventLabels.ts` — `runtime.pins_cleared`

### Right after an import (a downloaded copy, or a move from another Hatchabot), the agent answers "Not logged in · Please run /login"
- **Check:** the copy came from a machine where its source rode the Claude Code CLI (a machine login), and here its source is a setup token or an API key; its Setup log has no `runtime.pins_cleared` since the import; a Stop and Start makes it answer.
- **Cause:** its conversations kept the runtime they were pinned to there (`claude-cli`), which has no login in this container, and the import, unlike a start or a rebuild, did not clear pins its new settings no longer name.
- **Fix:** upgrade; an import clears them once the agent is up. On an older version, stop and start the agent (or rebuild it).
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/transfer/transfer.ts` — `importAgent`; `src/orchestrator/sources/runtimePins.ts` — `clearStaleRuntimePins`

### An agent on a machine-login Claude source starts answering through its setup token, or loses its CLI conversation routing, after a slow start
- **Check:** its Setup log has `runtime.pins_cleared` naming `claude-cli`, although its source rides the Claude Code CLI (`openclaw config get agents.defaults.models --json` in its console names `claude-cli`).
- **Cause:** when the agent's config could not be read at that moment (a gateway timeout), it was taken to name no runtime but OpenClaw's own, so valid `claude-cli` pins were cleared as stale.
- **Fix:** upgrade; the next turn on that conversation picks its runtime again from the config. Since v2.160.0 an unreadable config clears nothing (`runtime.pin_check_skipped`) and the next start or rebuild looks again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/sources/runtimePins.ts` — `configuredRuntimes`, `clearStaleRuntimePins`

### Every message fails with "LLM request failed (request format rejected, HTTP 400)" after switching to a newer Claude model (claude-opus-5-5)
- **Check:** the agent's gateway log (`docker logs <container>`) has `claude_code_version_too_old` and "Claude Code 2.1.278 does not support this model; version 2.1.280 or newer is required"; the agent runs on a Claude subscription source.
- **Cause:** on a subscription, OpenClaw presents itself to Anthropic as a fixed Claude Code version, and the newest models refuse an old one. OpenClaw 2026.9.6 says 2.1.278; 2026.9.7 and later say 2.1.280. Measured on 2026.9.6: Opus 5.5 is refused; Sonnet 5.5, Fable 5.1 and Sonnet 5 answer. An API-key source is not affected.
- **Fix:** switch the conversation back to a model the source accepts (Sonnet 5 or Opus 4.8) in the chat's model menu, or set the agent's model in Hatchabot. To use the newer model: an agent on OpenClaw 2026.9.7 or later (Settings → Advanced → Runtime images: try a newer image on that agent), or an API-key source. Since v2.137.0 Hatchabot refuses that model for such an agent and says why; a choice in OpenClaw's own chat menu still fails this way.
- **Fixed in:** —
- **Code:** `docker/Dockerfile.runtime` — `OPENCLAW_VERSION`; `src/openclaw/modelCompatibility.ts` — `SUBSCRIPTION_MIN_OPENCLAW`, `subscriptionModelProblem`

### An AI source shows "rate-limited" hours after the plan's limit reset
- **Check:** Settings → AI shows the source limited with no refused call since.
- **Cause:** a refusal counted as current until some agent called again.
- **Fix:** upgrade: a refusal now counts only within the limit's own window (5 hours for a Claude plan, 15 minutes for an API key).
- **Fixed in:** `v2.80.4`
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `stillCounts`

### Several agents on one AI source stop answering at about the same time
- **Check:** Usage's line "⛔ Last 24 hours: … refused (rate limits)", the source's status in Settings → AI, and which agents made the most calls in the last 5 hours.
- **Cause:** usually the plan's limit was reached, often because one agent loops (a frequent scheduled task, two agents consulting each other, a huge conversation). A setup token can also expire.
- **Fix:** find and calm the heaviest agent (pause its task, compact its conversation, move it to another source). An expired token: run `claude setup-token` again and paste it into the source. The exact plan percentage is only shown in the Claude app: setup tokens cannot read it.
- **Fixed in:** —
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `sampleAgentUsage`, `limitedSince`

### An AI source cannot be deleted: it says agents still use it
- **Check:** the source's row counts your agents and other accounts' agents on it.
- **Cause:** an agent still points at it or its container still runs on it (a switch without a rebuild). Before v2.89.2 an archived agent also counted forever.
- **Fix:** move the agents (or, as the machine owner, "↪ Migrate all off…"), rebuild switched agents, then delete.
- **Fixed in:** `v2.89.2`
- **Code:** `src/orchestrator/lifecycle/agentView.ts` — `appliedProfileId`; `web/app/sources.js` — `openMigrate`

### A local model source: "points at this machine's loopback, which an agent container cannot reach" or "Couldn't reach a model server"
- **Check:** the message when saving the source; `curl http://<docker bridge address>:11434/api/tags` from the machine (`docker network inspect bridge` shows the address).
- **Cause:** inside a container "localhost" is the container itself, and Ollama listens on loopback only by default.
- **Fix:** set the source's address to the docker bridge (the address the error message suggests, port 11434, path `/v1`) and make Ollama listen beyond loopback (`OLLAMA_HOST=0.0.0.0:11434`).
- **Fixed in:** —
- **Code:** `src/orchestrator/sources/aiSources.ts` — `checkLocalServer`, `OLLAMA_HOST`

### Agents on a local model server never answer, though the source was added without a complaint
- **Symptom:** the source (Ollama or a server like it) was accepted when it was added, and an agent on it is created and runs, but it never answers.
- **Check:** the address the source was added with ends at the port (`http://<address>:11434`), with no `/v1` after it: `sqlite3 data/hatchabot.sqlite "SELECT name, base_url FROM ai_profiles WHERE vendor = 'local'"` (or the database `HATCHABOT_DB` names).
- **Cause:** Ollama prints its address without `/v1` and answers a chat only under it. Hatchabot checked the server at its own address, found the model, and gave the agents the address as it was typed.
- **Fix:** upgrade, then Rebuild the agents on that source: an address with no path of its own gets `/v1`. Before the upgrade: add the source again with `/v1` at the end and move the agents to it.
- **Fixed in:** `v2.212.0` (HB-2172).
- **Code:** `src/domain/sourceRules.ts` — `localModelUrl`; `src/orchestrator/sources/aiSources.ts` — `checkLocalServer`

### On a shared AI source, my agent's chosen model changed when the source's owner changed its default
- **Check:** the agent's AI tab still names the model you picked, but it answers as the source's new default; ⚙ Settings → AI shows that model is no longer on the source's list.
- **Cause:** changing a shared source's default (the "apply default model" step) kept your choice stored but left it off the source's model list, and an agent's choice only counts while it is on that list.
- **Fix:** upgrade; the owner's next default change keeps every other member's current choice on the list. Until then, ask the source's owner to add the model back to the list, or pick another one.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/usage/aiSourceRoutes.ts` — `apply-default-model`; `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`; `src/domain/modelRefs.ts` — `effectiveModel`

### An agent left unticked when a source's default changed ran on another model after its next rebuild
- **Check:** the source's default had been changed once before without applying it to that agent (it still ran its old model), then changed again with that agent left unticked; its AI tab now names the earlier, never-applied default as its own model.
- **Cause:** before v2.168.0 "stay on the model they run today" pinned a follower to the source's current default, even when that default had never been applied to it, so the "held" agent moved to it at its next rebuild.
- **Fix:** upgrade: an unticked follower is pinned to the model it was last built with on that source. For an agent already pinned wrongly, pick its model again on its AI tab.
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/usage/aiSourceRoutes.ts` — `apply-default-model`; `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`

### After switching an agent's AI source, it still uses the old one and no rebuild is offered
- **Check:** the agent's page shows the new source, but its replies (or `openclaw models status` in its console) use the old source, and there is no "rebuild to apply" mark; the model was changed around the same time as the source.
- **Cause:** a model change applied live (`models set`) while the source switch was being saved recorded the new source as applied, although only the old runtime's model had changed.
- **Fix:** rebuild the agent. Since v2.160.0 a live model change records only the settings it applied, so the switch keeps asking for its rebuild.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/lifecycle/modelRuntime.ts` — `applyModelToRuntime`

### Right after switching an agent's AI source, the new source shows "ok" although it refuses the agent
- **Check:** Settings → AI shows the new source as working, and the agent's page as answering, while its event log or Usage shows 429 refusals on that source since the switch.
- **Cause:** an agent's last successful call was kept per agent, not per source, so its success on the old source counted as one on the new source and hid the new source's refusals.
- **Fix:** upgrade. Since v2.160.0 a success counts only for the source it was on; the status corrects itself at the next usage reading.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `summarizeSourceUsage`; `src/store/usageStore.ts` — `lastOkOn`

### Changing an agent's AI source (or its image, or its peers) rebuilt a different agent
- **Check:** you pressed Use this (or saved an image pin or a peers list) for one agent, closed its sheet and opened another agent's before "Saved. Rebuild now?" appeared; the first agent shows the new setting but was not rebuilt, and the agent whose sheet was open restarted (its timeline has a rebuild you did not ask for there).
- **Cause:** the rebuild that follows the save went to whichever agent's sheet was open when the save answered, with that sheet's "save the conversation first" box.
- **Fix:** rebuild the first agent. Since v2.168.0 the rebuild goes to the agent that was saved, with the box as it was when you pressed the button, and the question names the agent.
- **Fixed in:** `v2.168.0`
- **Code:** `web/app/connections.js` — `switchProfile`, `savePeers`; `web/app/operations.js` — `saveImagePin`

### The model button is greyed out ("Apply the source change first (Use this, above), then pick a model") on an agent whose source you did not change
- **Check:** in an earlier agent's AI tab you picked another source and closed the sheet without Use this; reloading the page makes the button work again.
- **Cause:** opening another agent's sheet showed its own source again, but kept the button off from the earlier, unapplied choice.
- **Fix:** reload the page, or pick the agent's own source in the menu again. Since v2.168.0 each sheet opens with the button on.
- **Fixed in:** `v2.168.0`
- **Code:** `web/app/connections.js` — `prepareEdit`, `onEditProfileChange`

### An agent does not answer, but its Checks name its new AI source and show no refusal (the switch is not rebuilt yet)
- **Check:** the agent's page still offers a rebuild for its source switch; its Usage or event log shows 429 refusals (or failed calls) on the old source; its Checks name the new source.
- **Cause:** until a rebuild, the container still calls the source it was built with, but the Checks' AI-source line read the newly saved one, which it has never called.
- **Fix:** upgrade; the line now reads the source the container runs. Rebuild the agent to apply the switch.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/health/health.ts` — `aiSourceHealth`

### An AI source shows "rate-limited" again right after one of its agents was moved to another source
- **Check:** Settings → AI shows the old source limited since a refusal that was followed by a successful call on that same source (its Usage chart has answered calls after the refusal); the agent was switched to another source after that.
- **Cause:** the source's status compared every refusal it had with successes only from agents still on it, so moving the agent away took its later success with it.
- **Fix:** upgrade; a source keeps the successes made on it, whichever source the agent is on now. Otherwise the warning ends by itself when the limit's window passes (5 hours for a Claude plan, 15 minutes for an API key).
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `summarizeSourceUsage`; `src/store/usageStore.ts` — `lastOkOn`

### `hatchabot switch-source --agents "$LIST"` switched every agent when the list was empty
- **Check:** the command said "switched N agent(s)" for all of yours, and the `--agents` value it was given was empty or only commas and spaces (a script's selection that matched nothing).
- **Cause:** an empty list was sent as "no list", which the server reads as every agent of yours.
- **Fix:** upgrade; an `--agents` that names nobody is refused before anything changes. Leave `--agents` out to mean all. Switch the agents that should not have moved back with `hatchabot switch-source --to <their source> --agents …`.
- **Fixed in:** `v2.168.0`
- **Code:** `src/cli.ts` — `agentsFilter`; `src/api/usage/aiSourceRoutes.ts` — `'/v1/ai-profiles/:id/adopt-agents'`

### `hatchabot adopt` put the new agent on a source other than your ⭐ default
- **Check:** ⚙ Settings → AI has the ⭐ default below another source; the adopted agent's AI tab names the source at the top of the list; no `--profile` was given.
- **Cause:** adopt took the first source in the list, not the default, unlike `hatchabot create`.
- **Fix:** upgrade; adopt picks the ⭐ default as create does (`--profile` still chooses). Move an agent adopted onto the wrong source on its AI tab, then rebuild it.
- **Fixed in:** `v2.168.0`
- **Code:** `src/cli.ts` — `pickProfile`

### `hatchabot create --profile <name>` or `switch-source --to <name>` used another account's source, or another model, with the same name
- **Check:** `hatchabot sources` lists two sources with that name (a shared one, for example); the agent's AI tab names the other one. After `switch-source` with no `--agents`, every agent of yours moved onto it.
- **Cause:** `--profile` and `--to` took the first source with the name. `switch-source --agents` likewise took the first agent whose name matched, even when another agent's whole id was given.
- **Fix:** upgrade; a name two sources (or two agents) share is refused with nothing changed, and an id picks one. Move an agent that landed on the wrong source on its AI tab (or `hatchabot switch-source --to <id> --agents <agent>`), then rebuild it.
- **Fixed in:** `v2.171.0`
- **Code:** `src/cli.ts` — `pickProfile`, `matchAgent`, `'switch-source'`

### A save was refused, but part of it changed anyway (an AI source's model, the manager's file limit)
- **Check:** the save answered with an error (for example "Only an Anthropic source can back the management assistant", "can't be shared", "Only the server owner sets the default AI source", or "The manager has no browser"), yet the AI source's default model, or the manager's file-size limit sent with it, changed.
- **Cause:** those checks ran after the first fields of the request had been saved.
- **Fix:** upgrade: a refused save changes nothing. Put the field back by hand if it changed, then save the parts that are allowed on their own.
- **Fixed in:** `v2.160.0` (#56, #57)
- **Code:** `src/api/usage/aiSourceRoutes.ts` — `'/v1/ai-profiles/:id'`; `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id'` (PATCH); `src/orchestrator/lifecycle/agentEdits.ts` — `createAgentEdits`

### A class change said "applied", but an agent in it still answers on its old model
- **Check:** the agent's page shows the class's model as waiting (not yet on the runtime), and its Setup log has `model.live_set_failed` at the time of the class change or of putting it in the class.
- **Cause:** a class passes its model to each running member live (`openclaw models set`). When the runtime refused it (its gateway was not answering, for example), the class change still counted that agent as applied, and putting an agent in a class said "model applied".
- **Fix:** upgrade: the class change now lists such agents as still on the old model, and putting one in a class says so. Change the class's model again when the agent answers, or Rebuild the agent, which writes the model from its record.
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/agents/classRoutes.ts` — `'/v1/agent-classes/:id'`, `'/v1/agents/:id/class'`; `src/orchestrator/lifecycle/classChanges.ts` — `applyClassToAgent`; `src/orchestrator/lifecycle/modelRuntime.ts` — `applyModelToRuntime`

### An agent put in a class fails every message with "request format rejected, HTTP 400" (a class with claude-opus-5-5 on a Claude subscription)
- **Check:** the agent's class sets claude-opus-5-5, its AI source is a Claude subscription, and its OpenClaw is older than 2026.9.7 (Settings → Advanced → Runtime images); its gateway log has `claude_code_version_too_old`.
- **Cause:** choosing that model for the agent itself is refused on such a runtime, but a class gave it without the same check.
- **Fix:** upgrade: a class whose model the agent's OpenClaw cannot run on a subscription is refused for that agent (it shows under the class change's skipped agents). For one already on it, set its model back in Hatchabot, or move it to a newer runtime image.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/lifecycle/classChanges.ts` — `applyClassToAgent`; `src/orchestrator/lifecycle/modelRuntime.ts` — `subscriptionRuntimeProblem`; `src/openclaw/modelCompatibility.ts` — `SUBSCRIPTION_MIN_OPENCLAW`

### Every message fails with "request format rejected, HTTP 400" after clearing an agent's model, giving it a class with only a source, or pinning it to an older image
- **Check:** the agent is on a Claude subscription source whose default is claude-opus-5-5 (or it is pinned to that model), it now runs OpenClaw older than 2026.9.7 (Settings → Advanced → Runtime images), and its gateway log has `claude_code_version_too_old`. Just before, its model was cleared (back to the source's default), it was given a class that sets only an AI source, or its image was pinned without changing its model.
- **Cause:** each way of changing an agent checked only the part it changed. Choosing the model itself was refused on such a runtime, but clearing a pin did not check the default it fell back to, a class with only a source skipped the check a source switch makes, and an image pin did not check the model the agent runs.
- **Fix:** upgrade: every change checks what the agent will run once it is stored (its source, model and image together) and refuses with the reason; a class with only a source drops a pin the new runtime cannot use, as a source switch does. For an agent already failing, pick a model its runtime accepts on its AI tab, or give it a newer runtime image.
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id'` (PATCH); `src/orchestrator/lifecycle/agentEdits.ts` — `finalModelCheck`; `src/api/agents/modelRoutes.ts` — `'/v1/agents/:id/model'`; `src/orchestrator/lifecycle/classChanges.ts` — `applyClassToAgent`; `src/orchestrator/lifecycle/modelRuntime.ts` — `finalModelCheck`, `modelChoiceProblem`

### "Switch these agents" dropped a model you had just chosen for one of them
- **Check:** you chose a model for an agent while "Switch these agents" (or "Migrate all") was moving several agents to another source, the new source offers that model, and after the switch the agent follows the new source's default; its model ledger shows your choice and then the switch clearing it.
- **Cause:** the switch decided whether to drop each agent's pin from the agent as it read it before the batch began, so a pin set while earlier agents switched was dropped as the old one would have been.
- **Fix:** upgrade: the pin is read when the agent's switch is written, and one the new source offers stands. Until then, choose the model again after the switch.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/sources/aiSources.ts` — `switchAgentToSource`; `src/orchestrator/lifecycle/modelRuntime.ts` — `sourceSwitchRuntime`

### A class change said every agent took its model, but one that was busy still answers on its old model
- **Check:** the class change answered with nothing pending, yet the agent's page shows the class's model as waiting, and at that time the agent was busy (a backup, a snapshot, a move). Its Setup log has `model.apply_deferred`.
- **Cause:** a busy agent's model is only stored, to be applied later, and the class change counted that as applied.
- **Fix:** upgrade: such an agent is listed as still on its old model. Change the class again once the agent is free, or Rebuild it, which writes the model from its record. One that was being rebuilt is counted as applied: the rebuild, or a model change right after it, puts the class's model on. If neither does (the rebuild failed), its timeline says so and its class's row counts it as still on an old model. One whose model waits for a rebuild it is owed (a source switch, a rebuild due at its next start, or the new image its class's model needs) is counted apart, as "waiting for a rebuild".
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/lifecycle/agentView.ts` — `publicAgent`; `src/orchestrator/lifecycle/classChanges.ts` — `applyClassToAgent`, `modelWaitingForImage`; `src/orchestrator/lifecycle/modelRuntime.ts` — `applyModelToRuntime`; `web/app/classes.js` — `renderClassList`

### After Hatchabot restarted, an agent is still in a class it no longer follows, and the class's next change undid a model set by hand
- **Check:** the agent's model, source or image was changed by hand while a change of its class was being applied (that answer said `classDetached: "pending"`), and Hatchabot restarted before the class change answered. Afterwards the agent still shows the class, and runs something the class does not set. Its timeline has no `class.detached`.
- **Cause:** an agent that drifts from its class while the class is being changed leaves the class once that change is done. That decision was held in memory, and the class change ended with the process too, so after the restart nothing took the agent out. The next change of the class then wrote the class's model over the owner's choice.
- **Fix:** upgrade: the decision is kept in the database with the write that drifted the agent, and the next start attempts it before serving requests. If the agent still differs, it leaves and its timeline records the detach. An agent that matches stays. A refused write leads to the [busy response below](#saving-a-class-says-this-class-is-busy-while-hatchabot-recovers-a-pending-detach). On an older release, take the class off the agent by hand and set its model again.
- **Fixed in:** `v2.191.0`
- **Code:** `src/orchestrator/lifecycle/classChanges.ts` — `detachClassIfDrifted`, `decideDetach`, `limitsAfterRestart`; `src/store/store.ts` — `setAgentHold`, `agentHolds`

### Saving a class says “This class is busy while Hatchabot recovers a pending detach”

- **Check:** Look in the service log for `class.detach_failed` after the class edit or at startup. Its `why` field gives the storage error.
- **Cause:** The owner changed an agent’s settings during a class edit. The database refused the write that settles [the interrupted class change](#after-hatchabot-restarted-an-agent-is-still-in-a-class-it-no-longer-follows-and-the-classs-next-change-undid-a-model-set-by-hand). The agent may still match the class. Until the decision commits, editing or deleting the class or changing its membership could overwrite the owner’s choice. Restoring, downloading or moving that member could also carry forward the wrong memory limits.
- **Fix:** If the error persists, resolve the reported storage problem, such as a full disk or a read-only database. Hatchabot checks every ten seconds while recovery is pending. Once the write succeeds, an agent whose settings differ leaves the class and one that matches stays in it. Retry the operation after recovery. A held restore keeps its volume and both choices available while you wait.
- **Fixed in:** `v2.205.0` (HB-1819)
- **Code:** `src/orchestrator/lifecycle/classChanges.ts` — `decidePendingDetaches`, `decideDetach`, `classEditRefusal`, `limitsAfterRestart`

### After Hatchabot restarted, an agent shows a model as waiting though it was changed live
- **Check:** the agent's page shows a model "waiting" (`pendingModel`) after a restart of Hatchabot. The model was set on its page (not in Edit), by a class change, or by its budget, moments before the restart, and no rebuild is owed. On a release with the fix its timeline has `model.after_restart`.
- **Cause:** a model set that way is stored and then written to the agent's runtime. A restart between the two left it stored only: nothing recorded that it had been meant to go on at once, so it waited for the next rebuild. A class change that reached many agents left the rest of them like this.
- **Fix:** upgrade: the request to write it is stored with the model, and the next start writes every model the last process had still to write, unless its runtime would refuse it or it waits for a new image. A machine that does not answer then (a runner asleep) gets it at a later start. A model saved in Edit (which says it applies at the next rebuild) is left as it was. On an older release, set the model again on the agent's page, or Rebuild it.
- **Fixed in:** `v2.191.0`
- **Code:** `src/orchestrator/lifecycle/modelRuntime.ts` — `applyModelToRuntime`, `applyAsked`, `applyOwed`; `src/store/store.ts` — `setAgentModel`; `src/orchestrator/lifecycle/agentSettings.ts` — `resume`

### After a restart the class list says an agent is still on an old model, though its model only waits for the rebuild its new image needs
- **Check:** a class sets a model that needs a newer OpenClaw and an image that brings one, and an agent in it has not been rebuilt yet. Before the restart its class's row counted it as waiting for a rebuild; after, as still on an old model (in `GET /v1/agents`, `rebuildWaits` went from true to false).
- **Cause:** that the model waits for the image was held in memory only.
- **Fix:** upgrade: it is kept in the database with the class's write, until the next class written to the agent or the rebuild that makes its new container. On an older release nothing is wrong with the agent: Rebuild it and it runs the class's model.
- **Fixed in:** `v2.191.0`
- **Code:** `src/orchestrator/lifecycle/classChanges.ts` — `applyClassToAgent`, `modelWaitingForImage`; `src/orchestrator/lifecycle/agentView.ts` — `publicAgent`; `src/orchestrator/provisioning/runtimeSpec.ts` — `recordApplied`

### A class shows one model and some of its agents another after Hatchabot was killed during a class change
- **Check:** the service was killed (not stopped) while a class change was being saved: a power cut, an out-of-memory kill. The class's row says the new model, source or image; some agents in it have it and some do not, and none of them left the class.
- **Cause:** the class's row and each agent's record were written one after another, each on its own. A process killed between two left the rest unwritten. A normal stop or restart could not land there.
- **Fix:** upgrade: they are written together, all or none. On an older release, save the class again: it writes every agent in it.
- **Fixed in:** `v2.191.0`
- **Code:** `src/orchestrator/lifecycle/classChanges.ts` — `writeClassEdit`, `writeEditRecords`

### After a restart an agent still sizes its jobs to its old memory cap
- **Check:** the agent's memory cap changed (its own, its class's, or it joined or left a class) just before Hatchabot restarted, while the agent was busy or being rebuilt. Its container has the new limit (`docker inspect`), and the "Memory budget" section of its AGENTS.md still names the old one. Its timeline has no `memory.budget_told` after the change.
- **Cause:** the agent is told its new budget once it is free, and that wait was held in memory. After a restart it was told only at its next start, wake, rebuild or change of cap.
- **Fix:** upgrade: each start of Hatchabot tells every running agent its budget once; an AGENTS.md that already says the cap is left as it is. On an older release, set the cap again, or stop and start the agent.
- **Fixed in:** `v2.191.0`
- **Code:** `src/orchestrator/lifecycle/memoryLimits.ts` — `tellMemoryBudget`, `tellRunning`; `src/orchestrator/files/agentsMd.ts` — `syncMemoryBudget`

### Two class changes close together leave some of its agents on the earlier settings
- **Check:** the class shows what you saved last, but an agent in it runs the model from the change before (its page and `openclaw models status` agree on the older one). Or an agent put in the class just as the class was changed has the class's earlier model. The changes were saved moments apart (the page saves each field as it is picked), and the first set a memory cap, which takes a moment per agent.
- **Cause:** a class change applies to its agents one at a time, and two changes applied at once. The earlier change, still waiting on a memory update, went on to write its own model over the later change's. An agent joining the class meanwhile was not yet one of its agents, so the later change passed it by.
- **Fix:** upgrade, then save the class again. Changes to one class (an edit, its deletion, an agent joining or leaving) now run one after another: each starts once the one before has written every agent's record, reads the class as that one left it, and says everything it did. The checks that ask an agent's machine (an image pin, the runtime a model needs) are made before that, never while the change holds the class, and are used only while the class and the agent are still as they were checked (checked again otherwise; after three tries the change is refused with nothing written: "The class or its members kept changing while this applied"); the class and its agents' records are written together, so another change never reads the class before its agents have it; the containers (a model, memory limits) are changed after it, six agents at a time, each agent's in its own turn, which puts on what is stored when it comes. An agent slow to answer or to take a model, or on a runner asleep, no longer holds up another change of the class (a join answers meanwhile), and the last change saved is the one its container ends up with. An agent whose own model, source or image was changed while an edit was applying keeps that change: the edit lists it ("keeps that change"), and when it no longer runs what the class now sets it leaves the class there and then ("it left the class"; `class.detached` in its timeline) rather than stay in it on the class's old settings. A model Hatchabot wrote on its own (a budget's switch to a cheaper model and back, a source's new default holding what an agent runs) is not the agent's change: the edit applies to it as to the rest, and an agent on a budget's cheaper model stays on it, keeps its class meanwhile (a later change of its image does not take it out), and gets the class's new model back when the budget's switch ends, a class change made while that switch was being applied included. Leaving a class with no memory limits of its own does not touch the container's limits, so a model change on a runner asleep answers at once. The change answers at once and says so (`classDetached: 'pending'`; "may leave a class" after "Switch these agents"): whether it leaves is decided once the edits of its class under way (checking or writing its agents) are done, and only those; another agent joining or leaving the class does not make it wait. One whose own model was set while an edit moving its class's source or image checked it leaves the class the same way ("its own model was set while this was checked"). A change made then that looks like leaving the class only because the edit has not reached the agent yet (a source's new default) waits for the edit, and the agent stays in. One taken out of the class meanwhile is no longer one of its agents, and the change leaves it alone. One changed while it joined a class keeps the change too, and the join is refused ("changed while this applied"); a join that waited while its old class was deleted goes ahead, and so does one whose old class's edit wrote the agent meanwhile (checked again). A class's memory limits go only on agents still in it, and a member on a machine that is gone is named ("its machine is not known here") while the others still get them.
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/agents/classRoutes.ts` — `classStep`, `'/v1/agent-classes/:id'`, `'/v1/agents/:id/class'`; `src/orchestrator/lifecycle/classChanges.ts` — `inClassQueue`, `checkClassFor`, `writeClassEdit`, `applyClassToAgent`, `classModelOn`, `changedSince`, `classWrote`, `classChangedThrice`, `classEditsUnderWay`, `detachClassIfDrifted`; `src/orchestrator/lifecycle/memoryLimits.ts` — `applyCurrentLimits`; `src/store/store.ts` — `setAgentClassIf`, `setAgentModel`, `setCheaperPauseFrom`; `web/app/classes.js` — `updateClass`

### Clearing a class's model from a script or the API answers 500
- **Check:** `PUT /v1/agent-classes/<id>` with `"model": null` (or `"name": null`) answers HTTP 500 and changes nothing.
- **Cause:** null was let through as "clear it", then read as text.
- **Fix:** upgrade: `"model": null` clears the class's model, and `"name": null` is refused with "A class needs a name." Until then, send `"model": ""` to clear it.
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/agents/classRoutes.ts` — `'/v1/agent-classes/:id'`

### Switching an agent's AI source while its move or rebuild waits for you lets the operation go on with the new source
- **Check:** the agent has a held or interrupted operation (its page and Alerts say "Choose what to do"), and its AI source was changed afterwards on its AI tab or by giving it a class with a source.
- **Cause:** "Switch these agents" refused such an agent, but a switch of one agent or a class only checked whether it was busy, not for an operation waiting on disk.
- **Fix:** upgrade: the switch is refused until the operation is settled on its page. If it already happened, settle the operation, then set the source you want and rebuild the agent.
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/agentChecks.ts` — `operationRefuses`; `src/orchestrator/lifecycle/agentEdits.ts` — `refusedOnDisk`; `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id'` (PATCH); `src/orchestrator/lifecycle/classChanges.ts` — `applyClassToAgent`


### After changing a Claude plan source's default model and switching agents to it, some of them fail every message with "request format rejected, HTTP 400"
- **Check:** the new default is claude-opus-5-5, the source is a Claude subscription, and the failing agents run OpenClaw older than 2026.9.7 (Settings → Advanced → Runtime images); their gateway logs have `claude_code_version_too_old`.
- **Cause:** "Change the default, and switch these agents" moved every ticked agent without the runtime check a class model or a single agent's model gets.
- **Fix:** upgrade: a ticked agent whose runtime is too old keeps the model it runs, and the message says which ones were not switched and why. For one already moved, set its model back in Hatchabot, or give it a newer runtime image first.
- **Fixed in:** `v2.169.0`
- **Code:** `src/api/usage/aiSourceRoutes.ts` — `'/v1/ai-profiles/:id/apply-default-model'`; `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`; `src/orchestrator/lifecycle/modelRuntime.ts` — `subscriptionRuntimeProblem`

### On a shared Claude plan source, my agent fails every message with "request format rejected, HTTP 400" after the source's owner changed its default
- **Check:** your agent follows the shared source's default (no model of its own on its AI tab), the source is a Claude subscription, the new default is claude-opus-5-5, and your agent runs OpenClaw older than 2026.9.7; its gateway log has `claude_code_version_too_old`.
- **Cause:** v2.169.0 held back the source owner's own agents whose runtime was too old for the new default, but another account's agents that follow the default moved with it unchecked.
- **Fix:** upgrade: such an agent is kept on the model it runs (pinned to it), and the source's owner is told how many other accounts' agents were kept, without their names. For one already moved, pick its earlier model on its AI tab, or give it a newer runtime image.
- **Fixed in:** `v2.170.0`
- **Code:** `src/api/usage/aiSourceRoutes.ts` — `'/v1/ai-profiles/:id/apply-default-model'`; `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`; `src/orchestrator/lifecycle/modelRuntime.ts` — `subscriptionRuntimeProblem`; `web/app/sources.js` — `applyModelToSelected`

### A Claude source's model menu leaves out models the newer agents on it can run
- **Check:** the source's agents run different runtime images (one on a runner, or one pinned to an older image); `openclaw models list --provider anthropic --all` in the console of the agent on the newest image lists the missing model.
- **Cause:** the menu came from the first running agent found on the source; one on an older image has a smaller catalog, and its list pruned the menu (and flagged the missing models as stale) for every agent on the source.
- **Fix:** upgrade: the agent on the newest OpenClaw is asked, and the answer says which version it came from. On an older version, stop or update the agent on the old image while you pick the model.
- **Fixed in:** `v2.169.0`
- **Code:** `src/api/usage/aiSourceRoutes.ts` — `'/v1/ai-profiles/:id/available-models'`; `src/orchestrator/sources/aiSources.ts` — `availableModels`; `src/orchestrator/sources/runtimeModels.ts` — `runtimeModels`

### A Claude source with more than twelve running agents still leaves models out of its menu
- **Check:** more than twelve running agents use the source, and the one on the newest runtime image is not among the first twelve on the home screen; the source's model list names an older OpenClaw version than that agent runs.
- **Cause:** only the first twelve running agents were looked at before the newest was picked.
- **Fix:** upgrade: every running agent's version is read (one listing of each machine's containers, kept for 20 seconds and listed again once when it lacks one started since, that second listing kept as long, so a container that has exited is not listed again on every look; or, where that listing fails, the first twelve agents inspected; an agent on a machine not known here is left out rather than failing the menu), and the newest is asked for its models.
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/usage/aiSourceRoutes.ts` — `'/v1/ai-profiles/:id/available-models'`; `src/orchestrator/sources/aiSources.ts` — `availableModels`; `src/providers/localDockerProvider.ts` — `openclawVersions`


### A class saved without complaint, but giving it to an agent fails: the model "isn't one of this source's models"
- **Check:** the class has an AI source of its own and a model that source's menu does not list (or the source is a local model server).
- **Cause:** a class's model was only checked against its source when the class was given to an agent, not when it was saved.
- **Fix:** upgrade: the class is refused when it is saved, with the reason. For one saved before, edit the class's model (or add the model to the source's switchable list).
- **Fixed in:** `v2.169.0`
- **Code:** `src/api/agents/classRoutes.ts` — `'/v1/agent-classes'`; `src/domain/sourceRules.ts` — `modelOverrideProblem`

### An agent answers on a model you picked earlier, not the one you picked last
- **Check:** the agent's page shows the model you picked last, but `openclaw models status` in its console names the one before; both changes said they applied live.
- **Cause:** two live model changes ran side by side, and the older one's `models set` finished after the newer one's.
- **Fix:** pick the model again. Since the fix live model changes for one agent run one at a time, each applying the model stored when its turn comes.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/lifecycle/modelRuntime.ts` — `applyModelToRuntime`, `applyModelNow`

### Settings → AI: a default model chosen but not saved goes back by itself, then Save says "Saved"
- **Check:** open a source, pick another default model or add a switchable one, and wait about half a minute without pressing Save: on an older release the row snaps back to the saved values, open drawers close and a revealed credential hides.
- **Cause:** the poll's usage figures redrew every row from the stored source, so Save then sent the old values and reported success.
- **Fix:** upgrade: the poll updates only the usage line, and any other redraw keeps an unsaved edit. Closing Settings without Save still drops it. On an older release, press Save right after choosing, and check the value after.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/sources.js` — `loadSourceUsage`, `renderAiList`, `aiRowEdits`

### Settings → AI: ⟳ Sync said "added" a model, and Save dropped it again
- **Check:** you removed a switchable model without saving, then pressed **⟳ Sync models** (or opened Settings as the list of models arrived). The toast names a model added or cleaned, but the row does not show that, and after Save the source lacks it, or has the cleaned one back.
- **Cause:** an unsaved edit to the list was kept as the whole list, so it replaced what the server had just changed.
- **Fix:** upgrade: the edit is what you added and what you removed, put on the server's list as it is now. On an older release, press Save before Sync.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/sources.js` — `aiRowEdits`, `renderAiList`, `syncModels`

### After inviting someone, a second AI source is shared with every account
- **Check:** Settings → AI shows **Shared** on a source you never ticked, and the time matches an invitation made with **Share my AI source with them** ticked while another source of yours was already shared.
- **Cause:** the invitation shared your first source that was not yet shared, without asking whether one already was, so each later invitation could open up one more. A refused share, or having only a machine login, said nothing.
- **Fix:** upgrade, then untick **Shared** on the source you did not mean to share (agents on other accounts keep it until switched). An invitation now shares nothing when a source the new account can use is already shared, names the source when it does share one, and says so under the link when none could be. A machine login shared under an older release does not count: it never runs another account's agent.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/signin.js` — `addAccount`, `shareSourceForInvite`

### Settings → AI: the Shared box goes back, Save does nothing, or New token does nothing, with no message
- **Check:** open **Add another AI source**: on an older release the reason is in the red line at the foot of that drawer. Machine-login sources, for one, are refused for sharing by accounts that do not own the machine.
- **Cause:** these controls wrote their errors into that drawer, closed and, for New token, on another tab.
- **Fix:** upgrade: the error shows on the source's own row with a toast, and New token has its own line on the Security tab.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/sources.js` — `aiRowSay`, `shareAiProfile`, `saveAiProfile`; `web/app/security.js` — `newCliToken`

### Move agents here: some agents did not move, and the reason flashed past
- **Check:** after **Move agents here…**, an agent you ticked still shows its old source under Settings → AI or on its AI tab.
- **Cause:** the summary and each skipped agent were separate toasts, each replacing the last, and the dialog closed at the same moment.
- **Fix:** upgrade: when any agent is skipped the dialog stays open, with the summary, each skipped agent and its reason, and only the agents still to move, and it keeps your choices for a retry. If you pressed Cancel meanwhile it stays closed, and a toast says what was skipped. If you reopened it, for this source or another, the move answers in a toast and the open list drops what moved, keeping your ticks. On an older release, move the agent alone to read its reason.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/sources.js` — `moveAgentsToSource`, `moveAgentsApply`, `moveSourceRedraw`

### An agent's AI source is gone: switched to a source while it was being deleted
- **Check:** the agent's page names no AI source, or a rebuild fails because its source cannot be found, and the source it was switched to was deleted at about the same time.
- **Cause:** deleting a source checked that no agent used it, then deleted its key, and only then the source. An agent switched to it during the key's deletion kept a source that no longer existed. The other way round, a switch (an agent's AI source, Move agents here, a class that brings its source) or an import (Restore, a move from another Hatchabot) that was checking the agent's runtime, applying its memory limit or reading the file when the source went also went ahead.
- **Fix:** switch the agent to another source. Since the fix, the source is gone the moment it is found unused, and a switch to it is refused ("That AI source was deleted meanwhile") with nothing changed. A switch (an agent's AI source, Move agents here, a class) holds the source until the switch is stored, even if the page that asked was closed; from then on the agent is on it, and a delete says it is in use. While it does, however long the switch takes (until `v2.193.0`, ten minutes at most), deleting the source is refused with "An agent is switching to it; try again in a moment.", or "Still in use by …" when an agent already uses it. An agent's settings saved with a source switch are stored all at once: when the switch is refused or the save fails, none of them is kept, nothing follows from them or is logged for them, and a memory limit already given to its container is put back as stored. An import is not held, since a large one takes minutes: one whose source is gone by the time its agent is written is refused (409, "That AI source was deleted meanwhile") with no agent made, and so is a template. An agent deleted during its switch is said to be deleted ("It was deleted."), not its source, and one deleted while any of its settings were being saved has none of them stored. A source switch, a class or Move agents here judges each agent as it is when it writes it: one busy by then is skipped as busy, and one moved to a runner meanwhile is not put on this machine's login (an agent's own switch is refused, as it would have been up front).
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/usage/aiSourceRoutes.ts` — `'/v1/ai-profiles/:id'` (DELETE); `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id'` (PATCH); `src/orchestrator/lifecycle/agentEdits.ts` — `withSourceHold`; `src/api/data/transferRoutes.ts` — `'/v1/agents/restore'`, `'/v1/agents/import'`; `src/orchestrator/sources/aiSources.ts` — `switchAgentToSource`; `src/orchestrator/lifecycle/classChanges.ts` — `applyClassToAgent`; `src/orchestrator/lifecycle/memoryLimits.ts` — `applyCurrentLimits`; `src/orchestrator/lifecycle/sourceHolds.ts` — `withSourceHold`; `src/store/store.ts` — `setAgentAIProfile`, `insertAgentOnSource`, `SourceGoneError`; `src/orchestrator/transfer/transfer.ts` — `importAgent`; `src/orchestrator/transfer/template.ts` — `importTemplate`; `src/api/data/transferRoutes.ts` — `'/v1/agents/restore'`

### On OpenClaw 2026.9 an agent can't select some of its source's models (Fable, Opus 5.5 or Sonnet 5.5 missing from /model)
- **Check:** the agent runs OpenClaw 2026.9.x. In its console, `openclaw models list` shows fewer models than its AI source lists, and `openclaw config get agents.defaults.modelPolicy --json` has an `allow` list without the missing ones. A rebuild does not change it.
- **Cause:** from 2026.9, OpenClaw offers an agent only the models on `agents.defaults.modelPolicy.allow`. Its upgrade of an older volume filled that list once, from the models the agent had then. Hatchabot wrote only `agents.defaults.models`, so models added to the source later were never allowed. A model change from the app set the model anyway, so the agent could run a model its own picker did not show.
- **Fix:** upgrade, then rebuild the agent, change its model in the app, or save its source's model list (each writes the allowlist from the source). Before the fix, set it by hand in the agent's console to the source's models, each with `anthropic/` in front: `openclaw config set agents.defaults.modelPolicy.allow '["anthropic/claude-sonnet-5","anthropic/claude-opus-5-5"]' --replace`, listing every model you want, then check with `openclaw models list`. Older OpenClaw (2026.7 and earlier) has no allowlist and refuses the key; nothing is written there.
- **Fixed in:** `v2.179.1`
- **Code:** `src/openclaw/configWriter.ts` — `switchableModelCommands`, `buildConfigCommands`; `src/openclaw/compatibility.ts` — `supportsModelPolicy`; `src/orchestrator/lifecycle/modelRuntime.ts` — `switchableModelsFor`, `applyModelNow`, `applyModelToRuntime`

### A model added to an AI source does not show in a running agent's model picker until it is rebuilt
- **Check:** the source's list in Settings → AI has the model; the agent's `/model` menu, or `openclaw config get agents.defaults.models --json` in its console, does not.
- **Cause:** saving a source's list only stored it. The agent's own list was written when it was built.
- **Fix:** upgrade. A saved list is now written to each of the source's agents at once, running or stopped, one agent after another. An agent whose model is about to change (its pin was dropped from the list, or a source switch waits) gets the list with the rebuild that change waits for, which its page shows. Its Setup log shows `model.list_set`, or `model.list_set_failed` when the write failed; then it gets the list at its next rebuild.
- **Fixed in:** `v2.179.1`
- **Code:** `src/api/usage/aiSourceRoutes.ts` — `'/v1/ai-profiles/:id'` (PATCH); `src/orchestrator/lifecycle/modelRuntime.ts` — `pushModelList`, `applyModelListNow`, `runtimeVersionOf`

### A Claude source's "Add a model" menu offers the same model twice (`claude-haiku-4-5` and `claude-haiku-4-5-20251001`), or ⟳ Sync fails on a long list
- **Check:** the menu shows ids that end in a date beside the same model without one. A source's list holds at most 16 models, its default among them; a Sync that would pass 16 was refused.
- **Cause:** the menu listed every id the agent's runtime catalogues, and some models are catalogued twice, with and without a date. Each took a place on the list. The editor did not say when the list was full, and Sync added every model it found.
- **Fix:** upgrade. The menu offers each model once (the undated id where there is one), says when the list is full, and Sync adds what fits and names the rest. A dated id already on a list stays until you remove it; remove the duplicate by hand to free its place.
- **Fixed in:** `v2.179.1`
- **Code:** `src/domain/modelOptions.ts` — `foldDatedIds`; `src/api/usage/aiSourceRoutes.ts` — `'/v1/ai-profiles/:id/available-models'`; `src/orchestrator/sources/aiSources.ts` — `availableModels`; `web/app/sources.js` — `renderExtras`, `syncModels`, `MAX_SOURCE_MODELS`

### "Not logged in · Please run /login" keeps coming back on an older conversation of an agent with many conversations
- **Check:** the agent has more than 500 conversations (`openclaw gateway call sessions.list`), and the one that fails is not among the newest 500.
- **Cause:** the stale runtime pin cleanup read only the first 500 conversations, so a pin to the old runtime on any later one was never cleared.
- **Fix:** upgrade and restart the agent. Since the fix, the cleanup reads every page of conversations.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/sources/runtimePins.ts` — `listRuntimePins`, `clearStaleRuntimePins`

### A big agent keeps answering "Not logged in" in some conversations after a source switch
- **Symptom:** some conversations of an agent with many conversations keep answering "Not logged in · Please run /login" after a switch to a setup token.
- **Check:** the agent's log shows `runtime.pin_failed` with a connection or parse error and no `runtime.pins_cleared`.
- **Cause:** reading a later batch of its conversations failed, and the pins already found were not cleared.
- **Fix:** before upgrading, start or rebuild the agent again. After upgrading, the pins found are cleared at each start.
- **Fixed in:** `v2.191.0` (HB-1010).
- **Code:** `src/orchestrator/sources/runtimePins.ts` — `listRuntimePins`

### A Gemini model is missing from a Google source's model list
- **Symptom:** a Gemini model the key can use is missing from a source's model pick-list, or ⟳ Sync took it off "Also switchable".
- **Check:** the key's list of models at Google has more than 50 models.
- **Cause:** only the first page of Google's list was read.
- **Fix:** upgrade, then Sync again. If it says the list "could be read only in part", try again.
- **Fixed in:** `v2.191.0` (HB-1129).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `availableModels`

### A local AI source on a fresh Ollama never answers
- **Symptom:** a local source was added on a fresh Ollama, but its agents never answer. From 2.191.0 on, adding it says "That server has no models yet, so it cannot run …".
- **Check:** `curl http://<server>:11434/api/tags` shows `"models":[]`.
- **Cause:** no model was pulled on the server, and the add accepted it.
- **Fix:** run `ollama pull <model>` on that server, then add the source (or rebuild its agents).
- **Fixed in:** `v2.191.0` (HB-1130).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `checkLocalServer`

### Saving an AI source says its list of models is too long
- **Symptom:** saving a source in Settings → AI fails because the list of models holds more than 16, though you added nothing, usually after a new default was applied with some agents left on their own models. From 2.191.0 on the apply itself is refused with what to do, for example "This source's list would hold 17 models: the new default, 15 you chose and 1 kept for an agent that stays on its. A source holds 16: remove 1 from Also switchable, then save again."
- **Check:** the source's stored list (`GET /v1/ai-profiles`, its `models`) holds 17 or more.
- **Cause:** applying a new default adds the models held agents still run, so their pins stay valid; before 2.191.0 nothing limited the result.
- **Fix:** before upgrading, remove models from Also switchable until the list holds 16 with the default (not one a held agent stays on), or tick that agent to follow the default. After upgrading, do what the refusal says; models other accounts' agents keep are named apart.
- **Fixed in:** `v2.191.0` (HB-0907).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`, `menuFullError`, `SOURCE_MODELS_MAX`, `ModelHolders`; `src/api/usage/aiSourceRoutes.ts` — `'/v1/ai-profiles/:id/apply-default-model'`

### A local model server is refused for a model it has
- **Symptom:** adding a local model server (Ollama) says `That server has no model "llama3". It offers: llama3:latest, …`.
- **Check:** the server's list has the name with `:latest`.
- **Cause:** the check wanted the exact name, though Ollama serves a name with no tag as its `:latest`.
- **Fix:** before upgrading, enter the name with its tag (`llama3:latest`). After upgrading the plain name works.
- **Fixed in:** `v2.191.0` (HB-1339).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `checkLocalServer`; `src/orchestrator/sources/warmModels.ts` — `localModelListed`

### A source's new default did not reach every ticked agent after a restart
- **Symptom:** after a restart, an agent ticked when its source's default model changed still shows the new default as waiting until it is rebuilt; or a bulk switch with "recover after" did not recover the conversation.
- **Check:** the agent's page shows the default model waiting, or the switched agents were rebuilt with no recovery on their timeline.
- **Cause:** the ask for each ticked agent, and the recovery, were kept only in memory.
- **Fix:** before upgrading, rebuild the agent, or tap Recover context; after upgrading the next start asks for each ticked agent, and the recovery follows the resumed rebuild.
- **Fixed in:** `v2.191.0` (HB-0832).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`; `src/orchestrator/lifecycle/operationsResume.ts` — `requeueRebuild`

### A switch to an AI source fails with "That AI source was deleted meanwhile" after the source was deleted while the switch was slow
- **Symptom:** an agent's switch to another AI source (alone or with a memory limit change) takes more than ten minutes, usually because Docker was slow to apply the memory limit, and then fails with "That AI source was deleted meanwhile. Pick another one and try again." Someone had deleted that source in Settings → AI during the switch, and the delete was allowed.
- **Check:** the source's delete is in the activity after the switch began and before it ended, more than ten minutes after it began. A delete within the first ten minutes is refused with "An agent is switching to it; try again in a moment."
- **Cause:** a switch holds the source it goes to until it ends, and the source cannot be deleted while it is held. The hold still lapsed after ten minutes, whether or not the switch was still at work.
- **Fix:** before upgrading, add the source again (or pick another) and switch the agent again. After upgrading, the source cannot be deleted until the switch ends, however long it takes.
- **Fixed in:** `v2.193.0` (HB-1413).
- **Code:** `src/orchestrator/lifecycle/sourceHolds.ts` — `createSourceHolds`, `withSourceHold`, `sourceHeld`; `src/api/usage/aiSourceRoutes.ts` — `'/v1/ai-profiles/:id'` (DELETE)

### A local source's default model is listed twice, with and without :latest
- **Symptom:** Settings → AI, a local (Ollama) source's default model list shows `llama3` and `llama3:latest` as two models.
- **Check:** the source's model is set with no tag, and Ollama lists it as `:latest`.
- **Cause:** Ollama takes a name with no tag as its `:latest`, and the list took them as two names.
- **Fix:** upgrade: the model is listed once, as the source has it set. Before upgrading, either one is the same model.
- **Fixed in:** `v2.193.0` (HB-1423).
- **Code:** `web/app/sources.js` — `defaultModelControl`, `sameOllamaModel`

### A local source offers its default model's :latest twin under Add a model
- **Symptom:** a local (Ollama) source whose default model is `llama3` offers `llama3:latest` under Add a model, and adding it shows the same model twice.
- **Check:** the source's default has no tag, and Ollama lists it as `:latest`.
- **Cause:** the add list told models apart by their spelling, and Ollama takes a name with no tag as its `:latest`.
- **Fix:** remove the extra pill (×). After upgrading, the twin is not offered.
- **Fixed in:** `v2.193.0` (HB-1526).
- **Code:** `web/app/sources.js` — `renderExtras`, `ollamaTagged`

### A model added to a source's list is gone again after a new default was applied
- **Symptom:** in Settings → AI, a model added to a source's "Also switchable" list (or its list edited another way) while that source's new default was being applied to its agents is missing once the apply ends; the apply's list is the one from before the edit.
- **Check:** the edit and the apply overlapped: the apply was still checking its agents' runtimes (a few seconds per agent on a runner) when the edit was saved.
- **Cause:** the apply wrote the list the app sent when Save was pressed, read before its runtime checks waited, over whatever was saved in the meantime.
- **Fix:** add the model again (or take it off again). From v2.193.0 a model added to the source's list, or taken off it, while the apply checked stays added or taken off (one taken off stays on the list while an agent is kept on it); the rest of the list is the one the apply was saved with.
- **Fixed in:** `v2.193.0` (HB-1340).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`

### A model another window added to a source's list is gone after a new default was applied

- **Symptom:** In Settings → AI, you change a source's default and the Apply dialog opens. Meanwhile, in another window or tab, a model is added to the source's "Also switchable" list (or taken off it). Once the first dialog is sent, that addition is gone (or the model is back).
- **Check:** The other window's edit was saved after the Apply dialog opened and before its button was pressed.
- **Cause:** The apply merged the list from the source as the server read it when the dialog was sent, which already had the other window's edit; the dialog's older list then wrote over it.
- **Fix:** Add the model again (or take it off again). On a release containing the fix, the dialog sends the list it was opened on (`modelsWas`), and the merge starts from that: what another window added or took off since stays so.
- **Fixed in:** `v2.205.0` (HB-1713).
- **Code:** `web/app/sources.js` — `openApplyModel`, `applyModelToSelected`; `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`; `src/api/usage/aiSourceRoutes.ts` — `/v1/ai-profiles/:id/apply-default-model`

### On a Claude plan, an agent takes a model the OpenClaw it ends up on cannot run, after a rebuild or an image change during a switch or an Apply

- **Symptom:** An agent is switched to a Claude plan source, or follows a plan source's new default, and its messages then fail with a model error ("request format rejected", HTTP 400). The model is one that needs a newer OpenClaw on a plan (today Claude Opus 5.5).
- **Check:** For an Apply: in Activity, the agent's rebuild began, or was still running, while the apply checked it; the agent has no image of its own (Settings shows it on the default). For a switch: the machine's default OpenClaw image was changed (rolled back, say) while the switch checked it.
- **Cause:** The check of such a model reads what the agent will run on: an Apply reads the running container, and a switch reads the image its rebuild will use. The write that followed compared only the agent's machine, image and runtime name to tell whether that had changed. A rebuild in place keeps all three when the agent has no image of its own, and a moved default image changes none of them.
- **Fix:** Set its model by hand to one its runtime can use, or switch again. On a release containing the fix, an Apply holds an agent whose container was remade, or was being remade, since its check began (a rebuild, a move, a copy) on what it runs ("its runtime changed while the new model was being checked"); a snapshot restore or an app install does not count. A check that read an image reads it again just before the write, and one whose tag now names another image is skipped (the switch: "its model or runtime changed during the check") or held (an Apply of an agent with no container yet). A model with no OpenClaw minimum is checked against no runtime, so a rebuild queued or under way holds nothing. The default image changing after the switch is written and before its rebuild runs is the next entry; the apply's words for a runtime changed during its check are the one after.
- **Fixed in:** `v2.205.0` (HB-1713).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `sameRuntime`, `applyDefaultModel`, `switchAgentToSource`; `src/orchestrator/lifecycle/modelRuntime.ts` — `subscriptionRuntimeCheck`, `sourceSwitchRuntime`; `src/orchestrator/coordination/operations.ts` — `runtimeRemadeSince`, `REMAKES_RUNTIME`

### On a Claude plan, a switched agent is rebuilt onto a default image changed while its rebuild waited, and fails with a model error

- **Symptom:** An agent with no image of its own is switched to a Claude plan source, with a model that needs a newer OpenClaw on a plan (today Claude Opus 5.5). Its rebuild waits its turn (other rebuilds are running, or Hatchabot restarted). Meanwhile the machine's default OpenClaw image is changed, rolled back say. Once rebuilt, its messages fail with a model error ("request format rejected", HTTP 400).
- **Check:** In Activity, the default image changed between the switch and its rebuild's start. Settings → Advanced → Runtime images shows the default now on an OpenClaw older than the model needs.
- **Cause:** The switch checked the image its rebuild would use, and then the rebuild used whatever the default named when it ran.
- **Fix:** Set the agent's model by hand to one its runtime can use, or give it a newer image and rebuild it. On a release containing the fix, the switch keeps the image it checked with its rebuild, a restart included. If the image has moved by the time the rebuild runs, the new one is checked first. One that cannot run the agent's model refuses the rebuild with nothing changed: the agent keeps running as it was built, with its old source's settings, until a rebuild onto an image that can run its model, and the rebuild's operation says "The runtime image it would be rebuilt on changed after its source switch was checked". Activity shows `rebuild.failed` with `imageMoved`. An image that can run the model is rebuilt onto as before. A switch made from the agent's own settings or by a class, a switch of a stopped agent, and a Rebuild pressed later are the next entry.
- **Fixed in:** `v2.205.0` (HB-1763).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `switchAgentToSource`; `src/orchestrator/provisioning/rebuild.ts` — `imageNotJudged`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `createRebuildQueue`; `src/orchestrator/lifecycle/operationsResume.ts` — `requeueRebuild`

### On a Claude plan, an agent switched from its own settings, by a class, or while stopped is rebuilt onto a default image changed since, and fails with a model error

- **Symptom:** An agent with no image of its own is switched to a Claude plan source, with a model that needs a newer OpenClaw on a plan (today Claude Opus 5.5): from its own settings (Use this, then Rebuild), by putting it in a class with that source or changing its class's source, or while it is stopped (it is rebuilt at its next start). Meanwhile the machine's default OpenClaw image is changed, rolled back say. After the rebuild (the one the page offers, the one the class says it needs, a later Rebuild, or the start), its messages fail with a model error ("request format rejected", HTTP 400).
- **Check:** In Activity, the default image changed after the switch and before its rebuild. Settings → Advanced → Runtime images shows the default now on an OpenClaw older than the model needs.
- **Cause:** Only the switch from Settings → AI (Move agents here) read the image again before writing the switch and handed it to its rebuild. These switches write the source alone and leave the rebuild for later (a separate request, or the next start), which used whatever the default named then. A switch from the agent's settings or a class did not read the image again before its write either.
- **Fix:** Set the agent's model by hand to one its runtime can use, or give it a newer image and rebuild it. On a release containing the fix, every source switch reads the image it checked again just before it is written: one whose tag now names another image is refused with nothing changed (from the agent's settings, 409 "The runtime image it would be rebuilt on changed during the check. Nothing was changed; try again."; a class says "the runtime image it would be rebuilt on changed during the check; try again" for that agent, which keeps its source, a join answering 409). An agent moved to another machine, or given or cleared an image of its own, while its switch was checked is refused too: 409 "It was moved to another machine, or its image was changed, during the check. Nothing was changed; try again." Asking again checks it as it is then. Once written, the image checked is kept on the agent for its rebuild, however it comes, a restart included. That rebuild checks the image it would land on against the model the agent runs then, and refuses one that cannot run it, nothing changed, as in the entry above (a stopped agent stays stopped with its rebuild still owed). On the image checked, that refusal says "Its model changed after its source switch was checked", with `imageMoved: false` in Activity: a model chosen after the switch, before its rebuild, that this image cannot run. A rebuild that made its container lets go of the image; so does a switch to a source or model that needs no particular OpenClaw.
- **Fixed in:** `v2.205.0` (HB-1772).
- **Code:** `src/orchestrator/coordination/judgedImage.ts` — `keepJudgedImage`, `judgedImageHeld`, `imageMoved`, `imageMovedOn`; `src/orchestrator/lifecycle/agentEdits.ts` — `SWITCH_IMAGE_MOVED`, `SWITCH_RUNTIME_MOVED`; `src/orchestrator/lifecycle/classChanges.ts` — `imageReadAgain`, `applyClassToAgent`; `src/orchestrator/sources/aiSources.ts` — `switchAgentToSource`; `src/orchestrator/provisioning/rebuild.ts` — `imageNotJudged`

### On a Claude plan, a model chosen while an agent's rebuild waits is taken, and the rebuild then fails with a model error

- **Symptom:** An agent is switched to a Claude plan source whose default needs no particular OpenClaw (a Sonnet model, say), or it is stopped with a change saved that its next start rebuilds it for. Before that rebuild, it is given a model that needs a newer OpenClaw on a plan (today Claude Opus 5.5): from its own settings, by applying the source's new default to it, or by its class's model. The model is taken. After the rebuild (the one the page offers, a later Rebuild, or the start), its messages fail with a model error ("request format rejected", HTTP 400).
- **Check:** When the model was chosen, the agent's switch was still waiting for its Rebuild (or it was stopped with its rebuild owed at its next start). Settings → Advanced → Runtime images shows the image it was rebuilt on (its own, or the default) on an OpenClaw older than the model needs, while the container it ran before was newer.
- **Cause:** The model was checked against the container the agent was running, which was new enough. While a source switch waits for its rebuild, a model chosen lands only with that rebuild, on the agent's own image or the default; so does one chosen for a stopped agent whose next start rebuilds it.
- **Fix:** Set its model by hand to one that image can run, or give the agent a newer image, then rebuild. On a release containing the fix, while a rebuild waits, a model is checked against the image that rebuild lands on. One that image cannot run is refused with nothing changed ("claude-opus-5-5 needs OpenClaw 2026.9.7 or newer on a Claude subscription, and the rebuild its source switch waits for lands on the fleet default image, which runs 2026.9.6: …"; for a stopped agent, "the rebuild its next start makes"); an Apply holds such an agent on what it runs, with that reason; a class refuses it (a join) or skips it (an edit). A model the image can run is taken, and the image checked is kept for the rebuild: if by then the image has moved to one that cannot run the model, the rebuild is refused with nothing changed, its operation saying "The runtime image it would be rebuilt on changed after its model was checked". An agent with no rebuild waiting is checked against its running container, as before.
- A running agent can owe a rebuild after saving curated skills. When its current container cannot apply the saved model, the picker explains why it needs a rebuild. That rebuild stays owed even if another setting finishes applying live. An incompatible rebuild leaves the current container, its memory settings and the manager’s door token intact. The same image check protects combined model and image edits and an automatic budget downgrade from Fable to Opus 5.5, including a retry after a failed pause. A rebuild waiting for a slot checks the effective model when its turn comes. On a runner with only the pre-rename runtime tag, the check reads that image.
- **Fixed in:** `v2.205.0` (HB-1787).
- **Code:** `src/domain/modelOptions.ts` — `modelLandsOn`; `src/orchestrator/lifecycle/modelRuntime.ts` — `modelChoiceCheck`, `keepModelJudged`; `src/orchestrator/coordination/judgedImage.ts` — `keepModelJudgedImage`; `src/api/agents/modelRoutes.ts` — `/v1/agents/:id/model`; `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`; `src/orchestrator/lifecycle/classChanges.ts` — `checkClassFor`; `src/orchestrator/lifecycle/agentEdits.ts` — `createAgentEdits`; `src/orchestrator/provisioning/rebuild.ts` — `imageNotJudged`

### Switching a source or choosing a model fails for an agent whose runner disappeared

- **Symptom:** On affected releases the app reports a generic server error (500). A source switch or Apply may stop part-way. On an API-key source, or for a model with no minimum OpenClaw version, the model may already have been saved.
- **Check:** Look for `No such host` in the Hatchabot server log at the time of the request. Check whether the agent’s runner still appears under Settings → Hosts. A registered runner that is offline will still have a record there.
- **Cause:** The agent still points to a removed runner record. Some older model checks first looked up the runner after storing the new model.
- **Fix:** Recover the original runner record from a Hatchabot backup, or restore an agent backup onto a registered machine. Check the agent’s current source and model before retrying. On releases with the fix, the affected agent gets “its machine is no longer known” and the batch continues with the next agent. For a registered runner that could not report its image version, bring it online and retry the rebuild. Hatchabot checks the image again before provisioning.
- **Fixed in:** `v2.205.0` (HB-1788, HB-1792).
- **Code:** `src/orchestrator/lifecycle/modelRuntime.ts` — `subscriptionRuntime`, `modelChoiceCheck`; `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`; `src/orchestrator/provisioning/rebuild.ts` — `imageNotJudged`

### Applying a source's new default says an agent's runtime is too old, though its runtime is new enough

- **Symptom:** In Settings → AI, you apply a Claude plan source's new default. The message says an agent was "not switched" because its runtime is too old for the model, or counts other accounts' agents as too old. The agent's runtime can run the model, and applying again switches it.
- **Check:** The agent was rebuilt, moved or copied, or the machine's default image changed, while the apply checked its runtime.
- **Cause:** The apply holds an agent whose runtime changed while it checked it, since the check no longer says anything about what the agent runs. The message filed that reason under runtimes too old.
- **Fix:** Apply the default again. On a release containing the fix, the message names such an agent apart: "its runtime changed while the model was being checked — apply it again to check it anew". It counts other accounts' agents held so apart too, and their own timeline line says so.
- **Fixed in:** `v2.205.0` (HB-1763).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`; `web/app/sources.js` — `applyModelToSelected`; `src/orchestrator/health/eventLabels.ts`

### A model another window added to a source's list is gone after Save, Sync models or opening Settings → AI

- **Symptom:** In Settings → AI, you add a model to a source's "Also switchable" list, or take one off, and press Save (or press ⟳ Sync models, or open Settings → AI, which takes off models the source's runtime no longer serves). Meanwhile, in another window or tab, a model was added to the same list (or taken off). Afterwards the other window's addition is gone (or the model it took off is back).
- **Check:** The other window saved after your page drew the source's row and before you pressed Save or Sync models. The page redraws the list only after its own actions.
- **Cause:** Save, Sync models and the clean-up each sent the whole list as the page had it, and the server wrote it over the list as it was.
- **Fix:** Add the model again (or take it off again). On a release containing the fix, each sends the list it was worked out from, as the Apply dialog does. The server merges from it under the write lock, so what another window added or took off since stays so, and the default Save sends stays in the list. A merge that would hold more than 16 models is refused, with nothing saved, and says so. The list is read again and drawn with the other window's models (and, after Save, your edit), so you can take some off and try again; a second Sync works from that list. A default another window applied meanwhile is the next entry.
- **Fixed in:** `v2.205.0` (HB-1763).
- **Code:** `web/app/sources.js` — `saveAiProfile`, `syncModels`; `web/app/settings.js`; `src/orchestrator/sources/sourceChanges.ts` — `createSourceChanges`, `SourceListFull`; `src/orchestrator/sources/aiSources.ts` — `mergeModelEdit`; `src/api/usage/aiSourceRoutes.ts` — `/v1/ai-profiles/:id`

### A source's default model goes back to the one it had after a Save of only its list, and its agents with it

- **Symptom:** In Settings → AI, a source's new default is applied in another window or tab. Back in the first window, without reloading, you change only the source's "Also switchable" list and press Save. The source's default is the old one again, and the agents that follow it are moved back to it (the model ledger shows 'source-default' changes).
- **Check:** The other window applied the default after your page drew the source's row and before you pressed Save.
- **Cause:** Save always sent the default as the row was drawn, and the server wrote whatever default it was sent.
- **Fix:** Apply the new default again. On a release containing the fix, Save sends the default as the row was drawn with the one it wants (`modelWas`). When they are the same and the server's default has changed since, the server keeps its default and the agents on it, and the default kept stays on the list. A Save that changes the default from the one drawn writes it, as before.
- **Fixed in:** `v2.205.0` (HB-1776).
- **Code:** `web/app/sources.js` — `saveAiProfile`; `src/orchestrator/sources/sourceChanges.ts` — `edit`; `src/api/usage/aiSourceRoutes.ts` — `/v1/ai-profiles/:id`

### Applying a source's new default ends in an error when the source was deleted meanwhile
- **Symptom:** in Settings → AI, saving a source's new default for its agents ends in a server error (500), and the source is gone from the list.
- **Check:** the source was deleted, after its agents were moved to another, while the apply was still checking their runtimes.
- **Cause:** the apply wrote the new default and then read the source back to answer, and it was no longer there.
- **Fix:** nothing to do: the source is deleted, and its agents are on the source they were moved to. From v2.193.0 the apply says the source was deleted while it applied and changes nothing.
- **Fixed in:** `v2.193.0` (HB-1340).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`; `src/api/usage/aiSourceRoutes.ts` — `/v1/ai-profiles/:id/apply-default-model`

### An agent moved onto a source while its new default was applied follows it unchecked, or another account's is pinned
- **Symptom:** after a source's new default was applied to its agents, an agent moved onto that source while the apply ran is on the new default though its runtime is too old for it, so its messages fail; or another account's agent that moved onto it then stays pinned to the old default without a check; or the apply's message says an agent "is too old" though its model was changed while it applied.
- **Check:** the agent was moved onto the source (its AI source changed), or its model was changed, while the apply was still checking runtimes.
- **Cause:** the apply listed the agents on the source before its runtime checks waited. One of yours that joined meanwhile was neither checked nor held; another account's was held without a check. The app gave every agent it did not switch the same reason, a runtime too old.
- **Fix:** set its model by hand to one its runtime can use, or rebuild it onto a newer image. From v2.193.0 an agent that joins while the checks run is checked before it follows, unless it joined during the last round of checks; then it is kept on its model, named in the result if it is yours and counted if it is another account's. The message gives each agent's own reason: a runtime too old, its model changed meanwhile, or moved on too late to be checked.
- **Fixed in:** `v2.193.0` (HB-1342).
- **Code:** `src/orchestrator/sources/aiSources.ts` — `applyDefaultModel`, `JOIN_ROUNDS`
