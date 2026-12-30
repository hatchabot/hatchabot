# Troubleshooting: Scheduled tasks

Covers: an agent's scheduled tasks: their schedules, runs and results, and tasks brought over from OpenClaw.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Scheduled tasks

### No note on your phone when a scheduled task has run
- **Check:** on the agent's Schedule tab, check the destination selected for that task. An existing **Tell me on Telegram when it runs** subscription uses Telegram. **Tell me on Slack** appears when your manager can DM your linked Slack account, or when the task already uses Slack. The agent's activity log says "told you on your phone that "…" ran" or "could not tell you on your phone …" for each run it looked at.
- **Cause:** the note comes through the manager on the selected app. A missing or unlinked bot on that app prevents delivery. Runs are looked at every 5 minutes while the agent is running, so a run made just before it went to sleep is told when it next runs, saying how long ago. A skipped run is not told. At most 10 notes an hour reach you; the tenth says it is the last for the hour. The run is read from OpenClaw's task store, which needs OpenClaw 2026.9 or later in the agent.
- **Fix:** give the Hatchabot agent a Telegram bot (its Telegram tab, **Connect**) and send it a message, then choose Telegram for each task you want to hear about. To send a task note to Slack, choose **Tell me on Slack** on that task and check that the confirmation names Slack. The note holds the task's name, the agent's and a link that opens the agent's console; the result stays in Hatchabot.
- **Fixed in:** `v2.177.0` (new: before it, only an agent's own bot brought a task's result to a phone)
- **Code:** `src/orchestrator/schedules/taskNotes.ts` — `dueTaskNotes`, `taskNoteText`, `TASK_NOTES_PER_HOUR`; `src/orchestrator/schedules/crons.ts` — `readCronStore`, `cronStoreReadShell`; `src/orchestrator/schedules/sweeps.ts` — `noteFinishedTasks`, `quickCronRetarget`; `src/orchestrator/ops/ownerNotes.ts` — `ownerNoteReach`, `taskNotePush`; `src/store/cronMarkStore.ts` — `cronNotes`, `setCronNote`, `markCronNoted`; `web/app/panels.js` — `cronNoteBox`, `setCronNote`, `cronNoteHint`

### "Tell me on Telegram when it runs", ticked on a one-time reminder, never tells
- **Symptom:** the box is ticked on a task that runs once ("remind me tomorrow at nine"). The reminder comes in the web chat, but no note reaches the phone, and the agent's activity log has no line for it. A daily task with the box ticked does tell.
- **Check:** the task was "once at …" in the Schedule tab, and is no longer listed. In the agent, `openclaw cron runs --id <task>` shows its run.
- **Cause:** OpenClaw deletes a one-time task once it has run well. Hatchabot looks every 5 minutes, found no such task, and forgot the box.
- **Fix:** upgrade: when such a task is gone, its run history is read, and a run is told once, also one started with **Run now** and one that ran while Hatchabot was not running. OpenClaw 2026.9 keeps that history for 7 days: an agent asleep or stopped for longer has none to tell. A task that someone deleted before it ran is not told. If the history cannot be read, it is asked for again for a day; the server's log then says `cron.note_run_unknown`. Before upgrading: ask for the reminder in an agent that has a chat app.
- **Fixed in:** `v2.213.0` (HB-2120).
- **Code:** `src/orchestrator/schedules/taskNotes.ts` — `usedUpRun`, `onceName`, `ONCE_HISTORY_MS`; `src/orchestrator/schedules/sweeps.ts` — `onceRuns`, `noteFinishedTasks`; `src/store/cronMarkStore.ts` — `setCronNoteOnce`, `markCronNoteGone`

### A scheduled task runs "ok" every day but its result reaches nobody
- **Check:** the agent runs OpenClaw 2026.9; the task's delivery names no chat or recipient ("Refusing implicit isolated cron delivery" in the gateway log).
- **Cause:** 2026.9 refuses to deliver a result that names no chat.
- **Fix:** upgrade: new tasks name the owner's chat, and older ones are pointed at it after each start.
- **Fixed in:** `v2.109.0`
- **Code:** `src/orchestrator/schedules/crons.ts` — `implicitDelivery`

### After Change bot, a daily task you asked for in the chat stops arriving
- **Symptom:** the agent has another Telegram bot than before (**Change bot**, an Unarchive that came back on another bot, a copy, or a workspace adopted from your own OpenClaw). A task you asked for in its Telegram chat still runs, and nothing arrives. One made on the **Schedule** tab does arrive.
- **Check:** in the agent, `openclaw cron list --json` shows the task's `delivery.accountId` with the name of the old bot, and its runs say `Telegram bot token missing for account "…"`.
- **Cause:** a task asked for in a chat remembers the bot it was asked on. OpenClaw sends nothing through a bot the agent no longer has.
- **Fix:** upgrade: a task that names a bot the agent no longer has is put on the agent's own bot within about five minutes, and still goes to whom it went before. Before upgrading: ask the agent to make the task again.
- **Fixed in:** `v2.212.0` (HB-2141).
- **Code:** `src/orchestrator/schedules/crons.ts` — `namesOldBot`, `retargetImplicitCrons`; `src/orchestrator/schedules/sweeps.ts` — `attachedApps`, `quickCronRetarget`; `test/tasksAfterBotChange.test.ts`

### Every run of a task on an agent with no chat app fails: "Channel is required (no configured channels detected)"
- **Check:** the agent has no Telegram, Discord or Slack.
- **Cause:** the task did its work, then tried to deliver to a channel that does not exist.
- **Fix:** upgrade and re-create the task (older tasks keep their old setting). Read results with `hatchabot tasks <agent> runs`; on OpenClaw 2026.9 they also land in the agent's console conversation.
- **Fixed in:** `v2.33.1`
- **Code:** `src/orchestrator/schedules/crons.ts` — `--no-deliver`

### After editing a task in the app, its results go to the owner's chat instead of a member's chat or a group
- **Check:** the task was edited with ✏️ Edit in the agent's Schedule tab; its delivery (`openclaw cron list --json` in the agent) now names the owner, and its id changed.
- **Cause:** the app's edit deleted the task and added a new one, and a new task is always sent to the owner's chat (or the console conversation), so wherever the old one posted was lost.
- **Fix:** upgrade: an edit now changes the task in place and sends only the changed name, message or schedule, so where it posts, whether it is quiet or paused, and its run history stay. A task already moved has to be pointed back by asking the agent.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/schedules/crons.ts` — `editCron`; `web/app/panels.js` — `addCronJob`

### An agent made from a template posts the results of a task that was quiet in the original
- **Check:** in the original agent the task is quiet (its runs are only read in the app); in the copy (imported, accepted from a share, or cloned) the same task posts into the chat.
- **Cause:** a template carried each task's name, schedule and message, but not that it was quiet, and the copy made every task announce.
- **Fix:** upgrade, then export the template again (a template exported before the fix does not say which tasks were quiet, so its tasks still announce). In a copy already made, ask the agent to make the task quiet.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `exportTemplate`; `src/orchestrator/schedules/templateTasks.ts` — `getPendingSchedules`

### A copy made from a template has two of OpenClaw's own upkeep tasks (memory dreaming, the weekly skill review)
- **Check:** the copy's Scheduled tasks list shows one of OpenClaw's tasks twice: once marked as OpenClaw's, once as an ordinary task.
- **Cause:** before v2.160.0 an export carried OpenClaw's own tasks as ordinary ones, and every copy also gets its own from OpenClaw.
- **Fix:** upgrade and export again; in a copy already made, delete the ordinary duplicate.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `exportTemplate`; `src/orchestrator/schedules/crons.ts` — `normalizeCron`

### A copy made from a template is missing one of the template's scheduled tasks, and a rebuild does not bring it back
- **Check:** the template (or the original) has the task, the copy's Scheduled tasks list does not, and the copy's Setup log has `schedule.apply_failed` (or `schedule.list_failed`) from its first setup.
- **Cause:** a task the gateway refused while the copy was being set up stays parked to be tried again, but before v2.168.0 only a setup tried again, and the copy was already running; a rebuild never did.
- **Fix:** upgrade. From v2.170.0 the copy's Schedule tab lists the task as "waiting to be added" with the reason it was refused; **Try adding it now** adds it, and a Start, a wake or a rebuild tries again too (each once; one already there by name is not added again). On v2.168.0 and v2.169.0, Rebuild the copy. On an older version, add the task by hand on the copy's Schedule tab.
- **Fixed in:** `v2.168.0` (a rebuild); `v2.170.0` (shown, Try again, Start and wake)
- **Code:** `src/orchestrator/schedules/templateTasks.ts` — `applyPendingSchedules`, `retryPendingSchedules`, `retryPendingSchedulesWhenUp`; `src/orchestrator/provisioning/rebuild.ts` — `rebuildAgent`; `src/orchestrator/schedules/tasks.ts` — `waitingTasks`; `src/orchestrator/lifecycle/afterStart.ts` — `clearPinsWhenUp`; `src/api/data/scheduleRoutes.ts` — `'/v1/agents/:id/crons/waiting'`; `web/app/panels.js` — `cronWaitingRows`, `retryWaitingCrons`

### Share, Clone or New child: "Couldn't read its scheduled tasks, so the copy would have none — nothing was exported"
- **Check:** the agent's Scheduled tasks list does not load either, or `openclaw cron list --json` inside the agent fails.
- **Cause:** the agent's gateway did not answer for its task list (still starting, or unwell). Before v2.160.0 the copy was made anyway, with no tasks, and nothing said so.
- **Fix:** wait until the task list loads (restart the agent if it does not), then try again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `exportTemplate`; `src/orchestrator/schedules/crons.ts` — `listCrons`

### Share, Clone or New child: "It has N scheduled tasks switched on; a template carries at most 12"
- **Check:** the agent's Scheduled tasks list has more than 12 tasks that run a message and are switched on.
- **Cause:** a template holds at most 12 tasks (older Hatchabot releases refuse a file with more). Before v2.160.0 the rest were left out without a word.
- **Fix:** switch off or remove the tasks a copy does not need (switched-off tasks are not copied), then share again; add them to the copy afterwards if it needs them.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/template.ts` — `exportTemplate`, `MAX_TEMPLATE_SCHEDULES`

### A task added while the agent was being moved or exported is missing from the moved copy
- **Check:** the task was added (the Schedule tab, `hatchabot tasks`, or the Hatchabot agent) while a move, export or rebuild of that agent was under way; the agent's timeline has `cron.created` during the operation.
- **Cause:** adding a task did not wait for the agent's other operations, unlike enabling, editing or deleting one, so it could land in the runtime that was going away.
- **Fix:** upgrade: adding a task now says "Another operation is already running on this agent" until the operation ends. Add the task again on the copy that carries on.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/data/scheduleRoutes.ts` — `'/v1/agents/:id/crons'`

### A one-time task shows just "at" with no time
- **Check:** `openclaw cron list --json` in the agent gives the task's `schedule.at` as a date string, not a number; often a task brought in from another OpenClaw.
- **Cause:** only a time in milliseconds was read; a date string was dropped.
- **Fix:** upgrade: both are read, and the task shows "once at" its time.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/schedules/crons.ts` — `atMsOf`

### `hatchabot tasks … runs` says a task "has not run yet", though the list shows a last run
- **Check:** the agent's gateway was slow or restarting at the time; `openclaw cron runs --id <task>` in the agent fails or prints no JSON.
- **Cause:** a history that could not be read was answered as an empty one.
- **Fix:** upgrade: it now says "Couldn't read that task's runs just now — try again in a moment." Try again once the agent answers.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/schedules/crons.ts` — `listCronRuns`

### A task the agent made before you linked your chat never posts to you, even after linking
- **Check:** the task is quiet (`openclaw cron list --json` in the agent shows `delivery.mode` `none`); it was made while Hatchabot did not yet know your id on the agent's chat app; the timeline has `cron.retargeted` from then.
- **Cause:** with no one to post to, the daily repair made such a task quiet; once quiet it no longer looked like one to repair, so linking your chat later did not bring it back.
- **Fix:** upgrade: a task made quiet this way is remembered and pointed at your chat on the next pass after you are linked (after a start, or daily). A task made quiet before the upgrade is not known to have been: ask the agent to post its results to you.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/schedules/crons.ts` — `retargetImplicitCrons`; `src/store/cronMarkStore.ts` — `quietedCrons`

### A web-chat-only agent says it needs Telegram for a scheduled task, or the task fails with "no configured channels detected"
- **Check:** the agent is in no chat app (no Telegram, Discord or Slack) and runs OpenClaw 2026.9; you asked it in its web chat for something on a schedule ("a market summary every morning"). In the agent's console, `openclaw cron list --json` shows the task it made with `sessionTarget` `isolated` and a `delivery` that names no `channel` or `to`; its runs (`openclaw cron runs --id <id>`) end with "Channel is required (no configured channels detected)". The agent may also say it "isn't the Gateway's default agent", after OpenClaw refused `sessionTarget "main"` for it.
- **Cause:** results of an agent in no chat app go into its web-chat conversation (the one its console opens on), and Hatchabot points tasks with no recipient there. But it did so only a few minutes after a start and then once a day, so a task made in chat in the evening ran the next morning before it was re-pointed; and nothing told the agent that its web chat receives scheduled results, so it fell back on an isolated task and blamed the missing Telegram.
- **Fix:** upgrade, then rebuild the agent (or wait for its next rebuild). Its AGENTS.md gets a "Scheduled results" section saying where results go and how to make such a task (sessionTarget "current", announce with no channel), and Hatchabot checks every running agent's tasks every 5 minutes, re-pointing a new one at the web chat within minutes. A task made before the upgrade is re-pointed on the first check. To fix one by hand: `openclaw cron edit <id> --session current --session-key agent:<slug>:main --announce --best-effort-deliver` in the agent's console.
- **Fixed in:** `v2.163.0`
- **Code:** `src/orchestrator/schedules/crons.ts` — `pendingRetarget`, `cronStoreReadShell`, `CRON_QUICK_CHECK_MS`; `src/orchestrator/schedules/sweeps.ts` — `quickCronRetarget`; `src/openclaw/workspace.ts` — `scheduledResultsSection`; `src/orchestrator/files/agentsMd.ts` — `syncDataSourceDocs`

### After removing a chat app, scheduled tasks stop arriving, though their runs show ok
- **Check:** the agent had Telegram, Discord or Slack and you removed it (or removed one of several). The task's line in the Schedule tab shows "not delivered". In the agent's console, `openclaw cron list --json` shows `delivery.channel` still naming the removed app.
- **Cause:** a task made in the app names its channel and recipient, and Hatchabot re-pointed only tasks with no recipient. The task kept aiming at an app the agent no longer has; best-effort delivery counted each run as ok, and the result reached nobody.
- **Fix:** upgrade. Hatchabot checks every running agent's tasks every 5 minutes: one aimed at an app it has left goes to the app that remains, or to the conversation its console opens on if it is in none. If the owner's id on the remaining app is not known yet, the task stays quiet until it is. A task aimed at a route Hatchabot does not manage (WhatsApp, say) is left alone.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/schedules/crons.ts` — `retargetImplicitCrons`, `tasksToRetarget`, `retargetCron`; `src/orchestrator/schedules/sweeps.ts` — `quickCronRetarget`

### A budget or "Tell me every $X" never fires on an agent using an OpenAI or Google key; it shows $0.00
- **Check:** the agent's AI source is an OpenAI or Google API key (Settings, AI sources). Its row in Budgets read $0.00 this month and $0.00 "a month now", though the key is being billed. Models on the price list (the Model prices drawer) are Anthropic's only.
- **Cause:** Hatchabot has no prices for those models, and the budget's daily figures counted a model with no price as $0, so the limit, the step alarm and the machine's total never saw that spend.
- **Fix:** upgrade: the row says "no price known", and a limit or step on such an agent says it cannot be enforced. There is no dollar figure to enforce, so watch the spend at your provider, and set a limit there. Spend on Anthropic models still counts as before. A model with no known price is left out of the machine's total, which says how many agents that leaves out. While an agent waited to be switched between a local source and a paid one, its days were judged by the source chosen and not the one it still ran, so "no price known" was said of a local model, or not of a paid one (HB-1579).
- **Fixed in:** `v2.173.0`; the switch: `v2.212.0` (HB-1579).
- **Code:** `src/orchestrator/usage/budgets.ts` — `dailyCosts`, `priceGapNote`, `monthUnpriced`; `src/store/usageStore.ts` — `unpricedBetween`; `web/app/spend.js` — `bgCost`

### No budget, spending or loop message ever arrives, on Discord, Slack or with no chat app
- **Check:** your Hatchabot agent is on Discord or Slack, or in no chat app, and you have no Telegram id linked. You set "Tell me every $X" or a budget; the spend passed it (its tile's tooltip or the Budgets page shows it), and no message came. The Recommended spike item said "not sent".
- **Cause:** these messages went only by Telegram, so an owner elsewhere never heard them, while the page showed the alarm as armed.
- **Fix:** upgrade: they now also go as a direct message from your Hatchabot agent's Discord or Slack bot (or the busy agent's own), once you are linked on it. Discord needs you to share a server with the bot. With no chat at all, Budgets says beside the alarm that no message will come: give your Hatchabot agent a chat app and link yourself, or read the Alerts line and the tile's tooltip.
- **Fixed in:** `v2.173.0`
- **Code:** `src/channels/notify.ts` — `tellOwner`, `ownerChatRoutes`; `src/orchestrator/ops/ownerNotes.ts` — `tellUsageSpike`; `src/orchestrator/usage/monthlyBudgets.ts` — `chatNoteOf`

### Every message fails with "request format rejected, HTTP 400" after a budget moved the agent, or after a source switch
- **Check:** the agent is on a Claude subscription and runs OpenClaw below 2026.9.7 (a pinned runtime image), and its model is now `claude-opus-5-5`. Its timeline shows `budget.downgraded`, or you just switched its AI source with that model pinned.
- **Cause:** Opus 5.5 refuses a Claude subscription through those versions. Choosing that model by hand is refused for this reason, but the budget's cheaper-model step and a source switch did not ask.
- **Fix:** upgrade, then pick a model that answers (or a newer runtime image). The budget now takes the next cheapest model the runtime can use, or says there is nothing cheaper it can run. A source switch drops such a pin and uses the source's default; if that default cannot run either, the switch is refused with the reason (skipped, in a bulk switch).
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/sources/aiSources.ts` — `switchAgentToSource`; `src/orchestrator/lifecycle/modelRuntime.ts` — `subscriptionRuntimeProblem`, `sourceSwitchRuntime`; `src/openclaw/modelCompatibility.ts` — `SUBSCRIPTION_MIN_OPENCLAW`

### An app still uses the old Telegram bot after the agent's bot changed; Update says "Already running the newest commit"
- **Check:** the app's `hatchabot.json` has a field with `"from": "agent.telegramAccount"` (or `owner.telegram`, and you linked it after installing). Its `config.json` in the agent names the old value, and its messages through that account fail.
- **Cause:** Hatchabot fills those fields only at an install. Changing the bot left the app's copy behind, and Update stopped early when the commit was the same.
- **Fix:** upgrade, then press **Update** on the app. On the same commit it now rewrites the fields that have moved on, runs the app's tests, and says which it changed. A required field with nothing left to fill it is refused with the reason, and the app stays as it was. Nothing prompts you to do this after a bot change.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `staleFilledFields`, `mergeConfig`

### Google tools stop refreshing after you deleted an old OAuth client secret, though Connections showed a check mark
- **Check:** you saved a new secret for the same client ID in ⚙ Settings → Connections, then deleted the old one at Google. The agents' Google tools fail to refresh, and they have not been started, woken or rebuilt since the save.
- **Cause:** a client secret reaches an agent only when an account is imported into it, and saving a new one imported nothing; the check mark looked only at the token.
- **Fix:** upgrade: saving a new secret now sends it to running agents at once, and marks the others "still has the old client secret" until their next start or rebuild. Keep the old secret at Google until no agent is marked. An agent left broken before the upgrade mends at its next start or rebuild.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/google/clientSecretDelivery.ts` — `pushClientSecret`; `src/orchestrator/google/googleConnections.ts` — `materializeConnection`, `syncConnections`; `src/store/connectionStore.ts` — `markClientSecretChanged`

### An agent stays marked "still has the old client secret" after you saved a new Google client secret
- **Check:** ⚙ Settings → Connections still marks a running agent after the save, and that agent was busy (a rebuild, a backup, a move) when you saved, or its import of the account failed then.
- **Cause:** the save sent the secret only to the agents running and free at that moment, once. Nothing asked the others again until their next start or rebuild, and saving the same secret again sent nothing.
- **Fix:** upgrade. Every 10 minutes, running agents still owed it are asked again, one account at a time (a restart loses nothing: who is owed is on record). One whose import keeps failing is asked less often, from 10 minutes doubling up to once a day; its Setup log says why. An account it never held before goes into its AGENTS.md too, as after an attach. Saving the client again, changed or not, asks every one at once. A stopped one gets it at its next start. An account made with another client is not marked: only connecting it again mends it. A connection detached or deleted while it was being imported is taken off the agent again. An agent owed several accounts gets them in one go (one exec with a minute for each account, ten at most; each account with its own result, back-off and error, from what gog printed on stderr or else on stdout; an import whose output ends without a newline still counts as done), and its AGENTS.md is written once. A failed account is asked again at the first pass 10 minutes after the one that tried it.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/google/clientSecretDelivery.ts` — `pushClientSecret`, `deliverClientSecret`, `deliverSecretTo`, `clientSecretSweep`; `src/api/data/googleRoutes.ts` — `'/v1/connections'`; `src/orchestrator/google/connectionVault.ts` — `secretPending`; `src/store/connectionStore.ts` — `connectionsOwedClientSecret`, `connectionOwedClientSecret`; `src/orchestrator/google/googleConnections.ts` — `materializeConnections`

### A task's schedule reads "every 0m", or a slightly wrong number of minutes
- **Check:** the task runs on an interval that is not whole minutes (`openclaw cron list --json` in the agent: `schedule.everyMs` such as 15000 or 90000).
- **Cause:** the Schedule tab rounded intervals to whole minutes; the task itself ran on its real interval.
- **Fix:** upgrade: intervals show to the second ("every 15s", "every 1m 30s").
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/panels.js` — `cronScheduleLabel`

### Editing a task on one agent while a save on another was still going lost the edit
- **Check:** a task was saved in one agent's Schedule tab, and another agent's tab was opened and a task there loaded with ✏️ Edit before the first save finished; the form emptied and went back to "Add task".
- **Cause:** when the first save finished, it emptied the form and left edit mode on whatever agent was open by then. Before the in-place edit of v2.160.0 it could also delete the task loaded on the second agent.
- **Fix:** upgrade: a save goes to the agent it was made on and only empties the form while that agent and that edit are still open.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/panels.js` — `addCronJob`

### A task the agent made in its web chat stops working once the agent joins Telegram: its runs fail, or reach nobody
- **Check:** the task was made by asking the agent in its console or web chat (`openclaw cron list --json` in the agent shows `sessionTarget: "current"` with a `sessionKey` such as `agent:<slug>:web:…`); the agent was then given Telegram and the task's delivery names the owner's chat; its runs fail, or nothing arrives, once that web conversation is gone (deleted, reset, or compacted away).
- **Cause:** pointing the task at the chat changed only its delivery. `cron edit` changes where a task runs only when told to (`--session`, `--clear-session-key`), so the task stayed bound to the web conversation, and a run there fails before the message to Telegram is sent.
- **Fix:** upgrade: a bound task is unbound as it is pointed at the chat (`--session isolated --clear-session-key`; OpenClaw 2026.9.6 and 2026.9.8 both have the flags). A task pointed at the chat before the fix is not looked at again, since its delivery already names the chat: in the agent run `openclaw cron edit <id> --session isolated --clear-session-key`, or delete it and ask the agent for it again.
- **Fixed in:** `v2.166.0`
- **Code:** `src/orchestrator/schedules/crons.ts` — `retargetCron`, `deliveryArgs`, `unbind`

### Bring in from OpenClaw: a one-time task (or a daily one) is missing, though the import counted it as carried
- **Check:** the source OpenClaw had a one-time task with the same name as one the agent already has, but for another day (two "Reminder"s), or a recurring task with the same name and schedule but another prompt or time zone. The import's result counted it as carried; the agent's Schedule tab has only the one it had before, and the log says `cron.migrate_already_present` for it.
- **Cause:** a task was taken as "brought over before" by its name and schedule kind alone (and the expression or interval for a recurring one): the one-time task's date, the prompt and the time zone were not compared. The guard against adding a task twice on a second adopt (v2.164.2) took an unrelated task for the earlier copy.
- **Fix:** upgrade, then run the import again: a task differing in its time, prompt or zone is added, and one brought over before is still not added twice. Or add the missing task by hand in the Schedule tab.
- **Fixed in:** `v2.166.0`
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `migrateCrons`, `sameTime`

### A reminder (a main-session task) shows no message in the Schedule tab, and editing it fails or turns it into an agent turn
- **Check:** in the agent, `openclaw cron list --json` shows the task with `sessionTarget: "main"` and `payload: { kind: "systemEvent", text: … }`; the Schedule tab shows no message for it, and ✏️ Edit loads an empty Message box.
- **Cause:** the app read a task's words only from `payload.message` (an agent turn's) and `payload.command`, never a system event's `text`; an edit then sent the new words as `--message`, which asks OpenClaw to make the reminder an agent turn, and a main-session task cannot be one.
- **Fix:** upgrade: the reminder's text shows, and an edit sends it as `--system-event`, so it stays a reminder. Meanwhile, edit it in the agent with `openclaw cron edit <id> --system-event "<text>"`.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/schedules/crons.ts` — `normalizeCron`, `editCron`

### Clearing a task's Timezone box in the Schedule tab keeps its old zone, or a zone-only change says "Nothing to change."
- **Check:** the task has a zone of its own (`schedule.tz` in `openclaw cron list --json`); you emptied the Timezone box and saved, and the task still runs in the old zone; or a `PATCH …/crons/<id>` with `{"tz": ""}` answered 502 "Nothing to change.".
- **Cause:** a blank zone was dropped as "no change", and `cron edit` cannot remove a zone: it reads `--tz ''` as no zone given, and a new `--cron` keeps the old one.
- **Fix:** upgrade. Emptying the box sets your own zone ("yours if blank", as for a new task); a blank `tz` in the API clears the task's zone, so it runs in the gateway's. The schedule is then sent without a zone through the gateway's `cron.update`.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/schedules/crons.ts` — `editCron`; `src/api/data/scheduleRoutes.ts` — `/v1/agents/:id/crons/:jobId`; `web/app/panels.js` — `addCronJob`

### Bring in from OpenClaw: a task for another recipient is missing, though the import counted it as carried
- **Check:** the source OpenClaw had a task with the same name, schedule and prompt as one the agent already has, but sent to another chat (`delivery.to` in `openclaw cron list --json`); the import counted it as carried, the agent has only the one it had before, and the log says `cron.migrate_already_present` for it.
- **Cause:** a task was taken as "brought over before" without looking at who it goes to (or whether it is a reminder or an agent turn), so the same briefing for two people was one task.
- **Fix:** upgrade, then run the import again: a task naming another recipient is added; one brought over before is still not added twice. Or add it by hand in the Schedule tab.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `migrateCrons`, `sameRecipient`

### Bring in from OpenClaw: a task the agent made in a conversation came over unbound, or the import counted one as failed (`cron.migrate_unmappable_session`)
- **Check:** in the source, the task has `sessionTarget: "current"` with a `sessionKey` (what an agent makes when asked in a chat or its console); in the adopted agent it has `current` but no `sessionKey`. Or the log says `cron.migrate_unmappable_session` for a task.
- **Cause:** the import carried where the task runs but not the conversation it was bound to, so its result had no conversation to go to.
- **Fix:** upgrade, then run the import again: the task is bound to the same conversation of the adopted agent (`agent:<slug>:…`), which is made if it does not exist yet. A task bound to another agent's conversation is not brought over (counted as failed, logged as `cron.migrate_unmappable_session`): ask the adopted agent for it again.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `remapSession`, `remapSessionKey`, `cronAddArgs`, `migrateCrons`

### A template's task that was waiting is gone, and the agent has only an older task with the same name
- **Check:** the agent's Schedule tab once showed the template's task as waiting; after a rebuild, start or Try again it is no longer waiting, but the only task of that name is another one (another schedule or prompt), and the log says `schedule.already_present` for it.
- **Cause:** a waiting task was taken as added whenever any task had its name, so it was dropped without being added.
- **Fix:** upgrade: it is taken as added only when the task of that name has its schedule and prompt. Otherwise it stays waiting with "another task already has this name": rename or remove that task, then Try again. A task dropped this way before the upgrade is not waiting any more: add it by hand in the Schedule tab.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/schedules/templateTasks.ts` — `applyPendingSchedules`, `sameSchedule`

### Turning a task's phone note on or off took although the edit with it was refused
- **Check:** a task's "tell me on my phone" changed, although the edit sent with it was refused (a blank name, a task that no longer exists) or failed.
- **Cause:** the note was saved before the rest of the request was checked or done.
- **Fix:** set the note again. Since the fix, it is saved only once the rest of the request took, and with an edit that took even when turning the task on or off then failed.
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/data/scheduleRoutes.ts` — `'/v1/agents/:id/crons/:jobId'` (PATCH); `src/orchestrator/schedules/tasks.ts` — `edit`

### A task made elsewhere that runs more often than every 15 seconds could not be renamed
- **Check:** a scheduled task made by the agent (or with `openclaw cron add`) runs every few seconds. On the Schedule tab, Edit then Save changes says an interval of 0.25 min or more is needed, whatever you changed.
- **Cause:** the page held every save to its 0.25-minute floor, including an interval the task already had.
- **Fix:** ask the agent to change it. Since the fix, a task keeps its own interval through a new name or message while the interval box still shows the number Edit put in it (1.670 for 1.67 is the same). Any other number, an emptied box included, is an interval set on the page and must be 0.25 minutes or more.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/panels.js` — `editCronJob`, `addCronJob`

### A delayed scheduled-task notification goes to an earlier owner
- **Check:** ownership, runtime or runner changes while the task-store read or notification credential lookup is waiting; the completed read belongs to the earlier context.
- **Cause:** background task reads retained the old owner and runtime across asynchronous work, including later maintenance writes and notifications.
- **Fix:** recheck owner, runtime and provider after reads, before each maintenance write, and immediately before handing a notification to its transport. Obsolete results are discarded.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/schedules/sweeps.ts` — `cronReadContext`, `noteFinishedTasks`; `src/ops/push.ts` — `createOpsPush`

### A scheduled task shows an old run or sends a notification for an old result
- **Check:** the gateway's task row has current run state in its separate state column but an older embedded state in its imported job definition.
- **Cause:** the reader preferred embedded state over the authoritative state column.
- **Fix:** use the separate state column when present. Invalid authoritative state remains unavailable instead of falling back to an old result.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/schedules/crons.ts` — `cronStoreReadShell`; `test/taskNotes.test.ts`

### A scheduled task never posts, though you have since linked your chat (it was made before)
- **Check:** the task shows as quiet (no delivery) in the agent's Tasks. It was created (from a template, the Tasks page or the manager) before you had messaged the agent's bot, and no `cron.retargeted` event mentions it.
- **Cause:** a task meant to announce, made while there was no one to post to, was made quiet but not remembered as waiting. So the repair pass that points such tasks at you once you are linked never picked it up. The v2.160.0 fix covered only tasks that a repair pass had quieted itself.
- **Fix:** upgrade. Tasks made after the upgrade are remembered and point at you once you have messaged the bot. For a task that is already quiet, ask the agent to announce it to you, or delete it and add it again in Tasks.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/schedules/crons.ts` — `addCron`; `src/store/cronMarkStore.ts` — `addQuietedCron`

### Adopting an agent from OpenClaw 2026.9 brought none of its scheduled tasks
- **Check:** the adopt message says nothing about tasks (or "0 carried") although the OpenClaw agent had some, and the source install is OpenClaw 2026.9 or later.
- **Cause:** adopt read only the older task store, with one column per field. 2026.9 keeps one `job_json` per task, so the read failed, and the failure was taken as "no tasks".
- **Fix:** upgrade and adopt again; the copy's tasks come in disabled, for you to review. Since the fix, the adopt message says when it can't read a task store.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `readOpenclawCronStore`, `migrateCrons`

### Adopted reminders (main-session tasks) were not carried, or came in as agent turns
- **Check:** the source agent had reminders that run in its main conversation. After adopt they are missing from Tasks, or they run as a separate agent turn.
- **Cause:** adopt wrote every non-command task as `--message` (an agent turn). OpenClaw refuses that for a main-session job, which needs `--system-event`.
- **Fix:** upgrade and adopt again.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `cronAddArgs`

### Agents keep the machine's time zone although HATCHABOT_TIMEZONE names one like EST5EDT
- **Check:** `.env` has `HATCHABOT_TIMEZONE=` set to a zone whose first part has digits (`EST5EDT`, `CST6CDT`, `PST8PDT`); agents' times follow the machine's zone instead.
- **Cause:** a check run before the runtime's own list allowed letters only in the first part of the name, so these zones counted as unknown and the machine's zone was used.
- **Fix:** upgrade and rebuild the agents. Meanwhile, use the region name (`America/New_York`).
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/schedules/timezone.ts` — `validTimeZone`

### A workspace adopted into a stopped agent said its tasks were "deferred", and they never came
- **Check:** the adopt's API answer had `crons.deferred` (into a stopped agent; or, since 2.192.0, when its re-point was refused because the agent was busy or another change to its files was running: `adopt.repoint_busy` in its log; before 2.192.0 that case answered `crons` with all zeros); the agent has none of the old install's scheduled tasks, and its files still name the old paths. The web app and `hatchabot adopt` do not show `deferred`.
- **Cause:** nothing kept the deferred work: the paths and tasks were re-pointed only during the adopt itself, and only when the agent was running and free.
- **Fix:** upgrade, then start the agent: within 5 minutes the adopt finishes (`adopt.deferred_done` on its timeline), with the tasks carried disabled. If its gateway does not answer yet, it is looked at again within the hour (`adopt.deferred_waiting`), for up to a day of the agent running; while the agent stays busy it is tried at each 5-minute pass (`adopt.repoint_busy`, said once), and a re-point that failed (`adopt.repoint_failed`, with its error) is tried again within the hour; tasks that still could not be brought over are told to you (`adopt.deferred_failed`): add them in its Tasks page. An adopt from before the upgrade was not remembered; adopt it again.
- If the re-point itself keeps throwing, for example because its runner was removed, upgrade. After a day of running, the timeline identifies the missing tasks by name when the source is readable and the hourly retries end. A long list gives the number of additional tasks. Restarting Hatchabot starts the running-day count again. Restore access and adopt again, or add the missing tasks by hand.
- **Fixed in:** `v2.164.2` for the original fix, `v2.209.0` for persistent errors (HB-1504); in `v2.192.0` (HB-1466) an adopt whose re-point was refused says its tasks were put off, and is tried again at the next 5-minute pass, not an hour on.
- **Code:** `src/orchestrator/transfer/adopts.ts` — `repointAdopted`, `repoint`, `finishDeferredAdopts`; `src/store/store.ts` — `setAdoptPending`, `listAdoptPending`

### A copy from a template ran a shortened scheduled task
- **Check:** the original task's message is longer than 4,000 characters (the app caps the tasks it makes at that; ones the agent made, or adopted from another install, can be longer). In the copy, the same task's message stops part way.
- **Cause:** the export cut each task's message to the 4,000 characters a template carries, without saying so.
- **Fix:** shorten the task (or switch it off) and export again. Since the fix, the export is refused and names the tasks that are too long.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/template.ts` — `exportTemplate`, `MAX_TEMPLATE_TASK_MESSAGE`

### A template's scheduled task appears twice on a new agent
- **Check:** the agent was made from a template with scheduled tasks; its Tasks page lists one of them twice with the same name and schedule; its log has `schedule.applied` for that name on two builds.
- **Cause:** before adding a template's tasks, a build reads the tasks already there and skips those. When that read failed, it was taken as "none there", and a task whose first add had landed (its answer lost) was added again.
- **Fix:** delete the extra copy in the Tasks page. Since the fix, a failed read keeps the template's tasks waiting for the next rebuild (`schedule.list_failed` in the log) instead of adding them blind.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/provisioning/setup.ts` — `runProvisionSteps`; `src/orchestrator/schedules/crons.ts` — `listCrons`

### An agent's tasks are there twice after "Adopt" was run again
- **Check:** the adopted agent's Tasks page lists the old install's tasks twice, all disabled; Adopt was run again for the same agent, or retried after some tasks failed.
- **Cause:** each adopt added every task from the old install again; the tasks already brought over were not looked for.
- **Fix:** delete the extra copies. Since the fix, a task already there with the same name and schedule is counted as brought over and not added again (`cron.migrate_already_present`).
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `migrateCrons`

### An adopted task with an interval like 1.5 seconds was not brought over
- **Check:** the adopt summary counts a task as not brought over; the log has `cron.migrate_unmappable` with kind `every`; in the old install the task's `everyMs` is not a whole number of seconds.
- **Cause:** it used to be rounded to the nearest second (1500 ms became 2 s, a third less often). Since the fix, an interval that can't be written exactly is reported instead of changed.
- **Fix:** make the task again in the Tasks page with an interval of whole seconds.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `cronAddArgs`

### Adopt brought over none of the scheduled tasks made with `openclaw cron add` (no --agent)
- **Check:** the old install's tasks were made without `--agent`; in its state database, `sqlite3 ~/.openclaw/state.sqlite "select count(*) from cron_jobs where agent_id is null"` is above 0, and the adopted agent was the old install's default (the entry marked `default`, else the first).
- **Cause:** OpenClaw stores such a task with no agent and runs it as the default agent, but adopt read only the tasks stored under the agent's own id.
- **Fix:** upgrade, then adopt again: tasks with no agent come with the default agent (an adopt run again skips those already there).
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `readOpenclawCronStore`, `openclawDefaultAgentId`

### Event-triggered tasks keep their old permission after the switch changes
- **Check:** change the Event-triggered tasks switch while the agent is stopped, or when its runtime refuses a configuration command; the saved switch changes but the agent still uses the old permission.
- **Cause:** only a running runtime was updated, and an unsuccessful write neither queued a rebuild nor told the caller it had failed to apply.
- **Fix:** use a build with this fix. An unapplied change is saved for the next start or wake, and the page says when it remains pending. For a running agent with a pending change, rebuild it to apply the saved permission.
- **Fixed in:** `v2.185.1` (HB-0690).
- **Code:** `src/orchestrator/schedules/triggers.ts` — `applyCronTriggers`; `src/orchestrator/lifecycle/agentEdits.ts` — `cronTriggersPending`; `web/app/panels.js` — `saveCronTriggers`

### Typing in a scheduled task disappears when an earlier Save finishes
- **Check:** change a task's text while Add or Save is waiting; the successful response clears the newer text. Reverting a field during the wait may also be omitted from the next Save.
- **Cause:** completion checked the agent and task id, but did not compare the visible draft with the one submitted.
- **Fix:** use a build with this fix. Only the submitted draft is cleared. Later typing stays, and the next Save compares it with the successfully submitted values.
- **Fixed in:** `v2.185.1` (HB-0704).
- **Code:** `web/app/panels.js` — `addCronJob`. The draft and baseline belong to `web/app/sheetstate.js` — `AgentSheetSession`

### An old schedule response replaces a newer list or changes another agent's trigger checkbox
- **Check:** reload or reopen Schedule while a prior read waits, or change agents while saving the event-trigger permission. The older response replaces the latest list or reverses the new panel's checkbox after failing.
- **Cause:** schedule reads and trigger error cleanup did not distinguish successive requests or successive openings of the same agent.
- **Fix:** use a build with this fix. Each opening accepts only its current list read or trigger change.
- **Fixed in:** `v2.185.1` (HB-0705).
- **Code:** `web/app/panels.js` — `prepareCrons`, `loadCrons`, `saveCronTriggers`; `web/app/sheetstate.js` — `AgentSheetSession`

### An adopted agent has none of its scheduled tasks
- **Symptom:** an adopted agent has no tasks, or an alert says the scheduled tasks of the OpenClaw agent adopted into it "could not be read".
- **Check:** the alert, or `adopt.deferred_waiting` / `adopt.deferred_failed` events with an `error` on the agent's timeline.
- **Cause:** the old OpenClaw task store would not open (locked or damaged). Before v2.191.0 that was taken as no tasks, silently.
- **Fix:** add the tasks again in the Tasks page.
- **Fixed in:** `v2.191.0` (HB-0979).
- **Code:** `src/orchestrator/transfer/adopts.ts` — the deferred adoption

### A template task waits for good: "another task already has this name"
- **Symptom:** a task from a template stays waiting with "another task already has this name (with another schedule or message), so it was not added: rename or remove that one, then Try again", and the other task came from the same template.
- **Check:** the template has two tasks of that name.
- **Cause:** the import took its own first task of the name for a clash.
- **Fix:** upgrade, then Try again; before that, rename one of them in the template, or add it by hand.
- **Fixed in:** `v2.191.0` (HB-0962).
- **Code:** `src/orchestrator/schedules/templateTasks.ts` — `applyPendingSchedules`

### A task's results never reach the owner after their first message
- **Symptom:** a scheduled task that had nobody to report to stays quiet after the owner first writes to the agent.
- **Check:** the task has no delivery target, and the owner's first message came while a sweep was quieting it.
- **Cause:** the sweep quieted it before recording it, so a pass cut off then forgot it.
- **Fix:** edit the task's delivery to the chat; upgrading prevents it.
- **Fixed in:** `v2.191.0` (HB-1086).
- **Code:** `src/orchestrator/schedules/crons.ts` — `retargetImplicitCrons`; `src/orchestrator/schedules/sweeps.ts`

### A template's task, the manager's weekly review or a task Tasks said failed to add never posts, though you have since messaged the bot
- **Symptom:** the task runs, but its results reach no one, and messaging the agent's bot does not bring them; it was added (by a template at setup, as the manager's weekly model review, or in Tasks, which said it failed) before you had messaged the bot.
- **Check:** the task is quiet (no delivery) in Tasks; the agent's log has `schedule.apply_failed` with "exec failed" or a timeout, `schedule.model_review_failed`, or a Tasks add that failed with a timeout, and later `schedule.already_present` or the model review found again; no `cron.retargeted` event mentions the task.
- **Cause:** the add timed out but landed, made quiet because there was no one to post to yet. Found again later (the template's retry found it already there, the model review found it present), it was not remembered as waiting for you, and the repair pass leaves a quiet task alone unless it is.
- **Fix:** upgrade: an add sent quiet that timed out is looked for (a template's task at its next try, the weekly review and a Tasks add at once), and if it is there, remembered and pointed at you on the next pass once you have messaged the bot. A look that fails, or a task from before the upgrade, stays quiet: ask the agent to announce it to you, or delete it and add it again in Tasks.
- **Fixed in:** `v2.204.0` (HB-1660).
- **Code:** `src/orchestrator/schedules/crons.ts` — `addCron`, `markFoundQuiet`, `markCutOffQuietAdd`, `sameSchedule`; `src/orchestrator/schedules/templateTasks.ts` — `applyPendingSchedules`; `src/orchestrator/usage/modelReview.ts` — `syncModelReviewCron`; `src/orchestrator/schedules/tasks.ts` — `createScheduledTasks`

### After adopting, a scheduled task is missing, or appears twice
- **Symptom:** after adopting an OpenClaw agent, a task is missing from Tasks and the timeline says a task was already brought over, so it was not added again; or after adopting again (or a retry) the same task is there twice, both disabled.
- **Check:** the missing task has the same name, schedule and prompt as one already there, but another chat, conversation or bot; or the twin is a copy the earlier adopt made, since pointed at the owner's chat or console.
- **Cause:** the adopt judged a task carried by what its copy looked like now.
- **Fix:** upgrade. On an agent from before the upgrade the old match still applies to tasks carried before it: add the missing task, or delete the twin, in Tasks. If the copy originally sent to a chat app the agent lacks, upgrade before the sweep changes its recipient. The next adopt can then recognize the original task by a fingerprint taken before the sweep, even if its copy was edited later (HB-1169, next release).
- **Fixed in:** `v2.191.0` (HB-0985).
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `migrateCrons`, `readOpenclawCronStore`, `looksLike`; `src/store/store.ts` — `carriedTasks`, `recordCarriedTask`, `mayHoldUnrecordedCarriedTasks`, `markUnrecordedCarriedTasks`

### A template, clone or copy is refused for one of its scheduled tasks
- **Symptom:** "That template can't be used: its scheduled task "<name>" has no schedule …" (or "has a cron expression that can't run …", "names a time zone that isn't one …"), or "Can't copy <agent>: its scheduled task …".
- **Check:** the named task in the agent's Schedule, or in the template file, has no cron expression or interval, or one OpenClaw's gateway would not run.
- **Cause:** a task the gateway can't run was taken in and left parked for good.
- **Fix:** give the task a schedule the gateway runs (or remove it) in the source agent, then copy or export it again.
- **Fixed in:** `v2.191.0` (HB-1018).
- **Code:** `src/orchestrator/transfer/template.ts` — `checkedTemplate`; `src/orchestrator/schedules/crons.ts` — `cronShapeOk`; `src/orchestrator/schedules/timezone.ts` — `zoneIntlTakes`

### An alert or task note never reaches the phone though few were sent this hour
- **Symptom:** an alert or task note never reaches the phone, and the log says `ops.push` "hourly push limit; more is waiting in the app", though fewer than six messages arrived that hour.
- **Check:** task notes are on, and a task's setting changed or its runs were already told within the hour.
- **Cause:** notes called off at their last check kept their slots of the hour.
- **Fix:** before upgrading, wait for the hour to turn. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-0938).
- **Code:** `src/ops/push.ts` — `PushBudget`, `createOpsPush`

### Tasks adopted from an OpenClaw agent never arrive, for every agent adopted after one whose machine Hatchabot no longer knows
- **Symptom:** an OpenClaw workspace was adopted into an agent that was stopped (or busy then), and its scheduled tasks never appear in the agent's Tasks page after it runs. Its timeline never says "the adopted workspace's paths and tasks were brought over once it was running". Other adopts made later wait the same way. Related: the same folder adopted again waits up to an hour before its tasks are tried, and the agent's activity fills with "workspace re-point failed: …; it is tried again within the hour", one an hour.
- **Check:** an agent adopted into earlier still waits for its tasks, and its machine cannot be reached by name: what is done to that agent fails with `No such host: <id>` (its host's record is gone) or `No provider registered for "<kind>"` (its host names a kind of machine this install does not have), in the app or the service's log. The pass that brings tasks over says nothing itself. A runner cannot be removed while an agent is on it, so this follows a database put back by hand, or a change of the install's machine kinds.
- **Cause:** that pass looked at each waiting agent's gateway through its machine, and a machine this server cannot resolve threw out of the whole pass, every pass, before the adopts after it ran. A folder adopted again kept the older adopt's last try and its day, and each failed re-point was written to the timeline.
- **Fix:** before upgrading, make that agent's machine known again (its host's record, or the kind of machine it names), or take the agent off it. The other adopts then run at the next pass, within five minutes. After upgrading, nothing to do for the others: such an agent waits without holding up the rest, a folder adopted again is tried at once, and a run of failed re-points is said once.
- **Fixed in:** `v2.193.0` (HB-1476).
- **Code:** `src/orchestrator/transfer/adopts.ts` — `finishDeferredAdopts`, `repoint`; `src/api/routes.ts` — `providerFor`; `src/providers/resolveProvider.ts` — `resolveProvider`

### Adopting a folder again did not bring a task edited in the old OpenClaw install
- **Symptom:** a task edited in the old install (its prompt, schedule, name or description) after its folder was adopted is still the old version in the agent's Tasks page after adopting the folder again, and before v2.193.0 nothing said so. Since v2.193.0 the adopt says "N tasks changed in the old workspace since they were carried — not brought" (the page's message, the row in Bring in selected, and `hatchabot adopt` after "adopted N files"); an adopt into an agent that was not running says it on its timeline line "the adopted workspace's paths and tasks were brought over once it was running (… ; N changed in the old workspace since they were carried — not brought)".
- **Check:** the agent's copy of the task is there (on or off) and differs from the old install's; its timeline has "a task was already brought over and has changed in the old workspace since, so it was not brought again".
- **Cause:** an adopt knows each task it carried by its id in the old install's task store, and a task whose copy is still there counts as carried, however it looks now, so the copy you reviewed and switched on is never replaced or doubled. Only an edit to its name, description, schedule or prompt counts; who it goes to and where it runs (which Hatchabot re-points on the copy itself), and what OpenClaw records of its runs, do not.
- **Fix:** to bring the task as the old install has it now, delete the copy in the agent's Tasks page and adopt the folder again: a task whose copy is gone is brought over afresh, and counted from then. Editing the copy to match does not clear the message: what is compared is the old install's task now and as it was when carried, which stays as it was while the copy is there. A task carried before v2.193.0 is never counted as changed (its record holds nothing to compare with): delete its copy and adopt again once, and later edits are counted.
- **Fixed in:** `v2.193.0` (said; the copy is kept, as before)
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `migrateCrons`, `sourceTaskFingerprint`; `src/store/store.ts` — `recordCarriedTask`, `carriedTasks`; `web/app/create.js` — `adoptTasksChanged`

### A scheduled task confirmation finished after its agent’s sheet changed

- **Check:** a Run or Delete question was open while the sheet closed or changed agents. Check Schedule on both agents for the task and its last run.
- **Cause:** the confirmation handler looked up the agent after receiving the answer. A change of sheet could send the request to the newly selected agent.
- **Fix:** reopen Schedule for the intended agent and check the task before trying again. In the fixed build, leaving Schedule cancels its pending confirmation, and a late reply to a save cannot start another list read. A request already sent may still finish on the original agent. Run, Delete and file replacement now share one question at a time. Tapping outside a task question cancels it. Removing Schedule cancels both its active and waiting questions.
- **Fixed in:** `v2.205.0` (HB-1671).
- **Code:** `web/app/panels.js` — `runCron`, `deleteCron`, `addCronJob`. `web/app/sheetstate.js` — `AgentSheetSession`.

### A task’s Telegram notification checkbox changes back after Refresh

- **Check:** change the checkbox, then refresh Schedule before the change finishes. The replacement checkbox may accept another click while the save is pending, or revert when an earlier list request finishes after the save.
- **Cause:** the save disabled the checkbox in the original list row. Refresh drew a new row without the pending state and could apply a snapshot taken before the save.
- **Fix:** refresh to read the saved choice. The fixed build keeps the replacement checkbox disabled until the save finishes and preserves the confirmed choice when an earlier Refresh finishes.
- **Fixed in:** `v2.205.0` (HB-1671).
- **Code:** `web/app/panels.js` — `cronNoteBox`, `setCronNote`, `loadCrons`.

### Task notes stop reaching Discord after an upgrade

- **Check:** A task with notes enabled has finished, and the owner is linked to the manager on Discord only.
- **Cause:** The upgrade labelled existing subscriptions as Telegram and delivery skipped their Discord fallback.
- **Fix:** Upgrade to the fixed release. The next eligible run uses the manager’s Telegram bot first, then Discord. A Slack subscription sends only to Slack.
- **Fixed in:** `v2.208.0`.
- **Code:** `src/ops/push.ts` — `createOpsPush`; `src/orchestrator/ops/ownerNotes.ts` — `createOwnerNotes`.

### Confirming a scheduled task in management chat fails with “give exactly one of cron / everyMinutes”

- **Check:** The confirmation card showed a cron expression, but pressing Confirm returned this error.
- **Cause:** The proposal included both a cron expression and a repeat interval. The card showed only the expression, and Confirm sent both.
- **Fix:** Ask again with just the cron expression or just the interval. The fixed version checks the schedule before offering the card. A cron proposal can leave the zone blank or give a null zone to use the default.
- **Fixed in:** `v2.210.0` (HB-1881).
- **Code:** `src/mgmt/restTools.ts` — `taskFromChat`; `src/domain/newTask.ts` — `NewTask`.

### Management chat shows a different repeat interval or rules out tasks longer than a week apart

- **Check:** A proposal for 0.26 minutes shows that value on the card, then installs a 16-second interval. A client following the tool's declared maximum stops at 10,080 minutes.
- **Cause:** The card showed the input in minutes while the gateway takes whole seconds. The tool also advertised a shorter maximum than the create route enforced.
- **Fix:** Upgrade to the release containing HB-1881. The tool accepts intervals from 0.25 through 43,200 minutes (30 days), and the card shows the rounded duration sent to the gateway.
- **Fixed in:** `v2.210.0` (HB-1881).
- **Code:** `src/mgmt/restTools.ts` — `REST_TOOLS`; `src/domain/newTask.ts` — `NewTask`, `msToEvery`.

### The Hatchabot agent's morning check comes in the middle of the night
- **Check:** `HATCHABOT_TIMEZONE` is set to another zone than the machine's own (often UTC on a server), and the Hatchabot agent's "Morning fleet check" shows `0 8 * * *` with the machine's zone on its Schedule tab.
- **Cause:** the task was made for 8 in the machine's zone, while every agent's clock follows `HATCHABOT_TIMEZONE`.
- **Fix:** edit the task and type the household's zone (`America/Toronto`): a check that was made before keeps the zone it has, through an upgrade and a rebuild too. Since the fix, a new Hatchabot agent's check is made in the agents' zone.
- **Fixed in:** `v2.212.0` (HB-2194).
- **Code:** `src/orchestrator/ops/hatchabotAgent.ts` — `createHatchabotAgent`; `src/orchestrator/schedules/timezone.ts` — `agentTimeZone`

### A daily task still comes at the old hour after the household's time zone was set
- **Check:** the agent tells the right time, but `hatchabot tasks "<agent>"` shows the task's schedule with no zone after it (`0 8 * * *`, not `0 8 * * * America/Toronto`), and the agent was last built before `HATCHABOT_TIMEZONE` was set or the machine's zone was changed.
- **Cause:** a task with no zone of its own runs by its container's clock, which only a build sets. Nothing said the agent had to be rebuilt for it.
- **Fix:** rebuild the agent (its memory and tasks are kept), or edit the task and give it a zone. Since the fix the agent says it needs this rebuild ("its clock still runs on UTC, not America/Toronto"), one last built before 2.143.0 too, and a new task given no zone (`hatchabot tasks … add`, the Hatchabot agent) is made in the agents' zone and says which. A task that names a zone keeps it: edit it.
- **Fixed in:** `v2.212.0` (HB-2193).
- **Code:** `src/domain/rebuildPolicy.ts` — `rebuildNeed`; `src/orchestrator/schedules/timezone.ts` — `givenTimeZone`; `src/orchestrator/schedules/tasks.ts` — `createScheduledTasks`; `src/providers/localDockerProvider.ts` — `timeZone`

### `hatchabot tasks` lists a reminder for another hour, or for the next day
- **Check:** the app's Schedule tab shows the right time; the command line's is ahead or behind by your distance from UTC. `hatchabot tasks … runs`, `hatchabot events` and `hatchabot files` were off the same way.
- **Cause:** the command line printed these times in UTC and did not say so. The task itself runs when it should.
- **Fix:** nothing to mend: upgrade, and they are in this machine's own time, a task's with the zone's short name.
- **Fixed in:** `v2.212.0` (HB-2195).
- **Code:** `src/util/localTime.ts` — `localTime`

### The Schedule tab says "next Fri" for a task that is weeks away
- **Check:** the task runs once a month or once a year (`0 9 1 * *`).
- **Cause:** the next run was shown by its weekday and hour only.
- **Fix:** nothing to mend: upgrade. A time six days away or more is shown with its date.
- **Fixed in:** `v2.212.0` (HB-2196).
- **Code:** `web/app/core.js` — `clock`; `web/app/panels.js` — `cronRunLine`
