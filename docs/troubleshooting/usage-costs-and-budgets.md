# Troubleshooting: Usage, costs and budgets

Covers: Usage and its token figures, spending, budgets and their pauses, loops under Alerts, and the quality guard.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Usage, costs and budgets

### Refreshing or reopening Usage briefly shows fresh totals, then older figures or an error

- **Check:** In the agent menu’s Usage dialog, refresh while the first read is still loading, or close it and immediately reopen the same agent. Check whether the newest totals appear before the earlier request finishes.
- **Cause:** The dialog accepted replies by agent ID. Two reads of the same agent could finish in reverse order. A pending spend chart could also draw after another refresh started or the dialog closed.
- **Fix:** Refresh once and let that read finish. With the fix, only the most recent read of the open dialog updates its totals and chart.
- **Fixed in:** `v2.205.0` (HB-1672)
- **Code:** `web/app/spend.js` — `openUsage`, `loadUsage`, `loadSpendChart`

### Usage shows small, flat token numbers for an agent that is busy all day
- **Check:** a release before v2.100.0.
- **Cause:** OpenClaw's `totalTokens` is the size of the last call's context, not a running total.
- **Fix:** upgrade: tokens are summed call by call from each agent's transcripts; the last 8 days are filled in at the first reading.
- **Fixed in:** `v2.100.0`
- **Code:** `src/orchestrator/usage/usage.ts` — `USAGE_READER_SCRIPT`

### Telegram: "⚠️ Hatchabot: "<agent>" used N tokens in the last 24 hours"
- **Check:** the agent's Usage tab by the hour; `get_token_health` for its context size and scheduled tasks.
- **Cause:** a spike warning: the last 24 hours against its usual day. The usual causes are a frequent scheduled task, a very large conversation, or two agents consulting each other.
- **Fix:** slow or pause the task, compact the conversation (or set a context cap), or set a budget. Clear the warning in Usage.
- **Fixed in:** —
- **Code:** `src/orchestrator/usage/usageAlerts.ts` — `usageSpikeText`

### An agent's tile: "Paused — its monthly budget is used up"
- **Check:** the agent's Usage tab → Monthly budget, or Settings → AI → Budgets.
- **Cause:** its budget (or the machine's) was set to pause at the limit.
- **Fix:** raise the budget, or start the agent by hand (it then runs until the 1st). It starts again on its own on the 1st.
- **Fixed in:** —
- **Code:** `src/orchestrator/usage/budgets.ts` — `WARN_AT`; `web/app/home.js` — `monthly budget is used up`

### A spike warning never arrived on Telegram, but Usage shows the spike
- **Check:** Usage's spike line says "told with its loop", or the agent had an open loop (🔁) told that day.
- **Cause:** one cause, one message a day: the loop's message already covered the spike.
- **Fix:** none needed; the loop's item under Usage → Recommended carries the spike.
- **Fixed in:** `v2.158.0`
- **Code:** `src/orchestrator/usage/usageAlerts.ts` — `runUsageAlerts`; `src/orchestrator/usage/tokenWatch.ts` — `loopCovering`

### A budget at 80% or a "tell me every $X" step no longer shows under Alerts
- **Check:** the agent's Usage tab → Recommended, and the tile's tooltip.
- **Cause:** since v2.158.0, Alerts keeps only a live loop, a budget at 100% and today's spike; an 80% budget before mid-month is a Recommended item; steps are still messaged and shown on the tile.
- **Fix:** none needed; look under Usage → Recommended. The help under Settings → AI → 💵 Budgets still promised a line under Alerts for each step and at 80%; it now says what each does.
- **Fixed in:** `v2.158.0`; the Budgets help — `v2.211.0` (HB-0460)
- **Code:** `src/orchestrator/usage/recommendations.ts` — `buildRecommendations`; `web/app/spend.js` — `renderBudgets`

### "Compact it now" seems to do nothing, and a second click says "Already compacted"
- **Check:** the agent's chat has "🗜 Hatchabot: Compacted …" and then "Compaction of … failed: Already compacted"; the Usage advice still showed the old size after the first one.
- **Cause:** a summarising compaction runs in the background for minutes, and the advice read the conversation's size at its last turn, from before the compaction, so the button stayed. A second click found nothing new to compact, and OpenClaw's "Already compacted" was reported as a failure.
- **Fix:** upgrade. The card now says "is being compacted" while it runs (with no second button), takes the size the compaction left once it is done, and "Already compacted" counts as done. The size is measured again at the agent's next turn.
- **Fixed in:** `v2.159.1`
- **Code:** `src/orchestrator/usage/tokenHealth.ts` — `tokenHealthRow`; `src/orchestrator/memory/compaction.ts` — `parseCompactResult`; `src/orchestrator/usage/recommendations.ts` — `conversationItems`

### The token ledger shows a compaction "running" that ended long ago
- **Check:** the manager's `get_token_health` or the ledger lists a compaction with outcome `running` from hours or days ago, while a new compaction of the same agent starts normally.
- **Cause:** when the compaction command could not even be started (the exec threw instead of answering), the in-memory lock was let go but the ledger row was never closed.
- **Fix:** upgrade. Every way out of a compaction now records it, a run that threw as `failed` with the reason. A row left from before stays as it is; it does no harm.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/memory/compaction.ts` — `compactAgent`

### The machine's budget is used up and set to pause, but an agent keeps running (it was on a cheaper model)
- **Check:** Settings → AI → Budgets shows the machine's budget past 100% with "pausing at the limit"; the agent still running has its own budget set to "cheaper" and was moved to a cheaper model this month.
- **Cause:** before v2.160.0 an agent a budget had moved to a cheaper model counted as "already acted on", so the machine's pause skipped it and it went on spending past the hard limit.
- **Fix:** upgrade. A pause now wins over a cheaper model: the agent is paused, its own model is put back so it starts on it, and when the pause ends a budget still reached moves it to the cheaper model again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`

### After a budget pause ends, the agent stays on the cheaper model for good
- **Check:** in one pass, one budget moved the agent to a cheaper model and another paused it (the 80%/100% messages arrive together); after the 1st, or a raised budget, it runs on the cheaper model.
- **Cause:** before `v2.168.0` the pause judged the agent as the pass first read it, missed the cheaper model just set, and its record replaced the one that remembered the agent's own model.
- **Fix:** upgrade, and set the agent's model again on its page (AI). Now the agent's own model is put back before the pause.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`

### The budget message says the agent "was already on the cheapest model", but it still runs on its expensive one
- **Check:** the agent's Setup log has `budget.downgrade_failed`; its model is unchanged.
- **Cause:** before v2.160.0 a switch that failed was read as "nothing cheaper on its source": the 100% message went out, once, saying so.
- **Fix:** upgrade. A failed switch is tried again on the next budget pass (every 10 minutes), and the 100% message waits until it worked.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/budgets.ts` — `budget.downgrade_failed`

### A budget's 80% or 100% message, or a "tell me every $X" step, never reached the chat
- **Check:** the Setup log's `budget.told` or `budget.step_told` line says `told: false`; or the machine's budget passed 80% before there was a Hatchabot agent to tell it on.
- **Cause:** before v2.160.0 a mark counted as told when the message was attempted, so one that failed (or had no Hatchabot agent to go through) was never sent again.
- **Fix:** upgrade. A mark is told only once the message got through; until then each budget pass tries again, including after the Hatchabot agent is made. Link your chat (message the Hatchabot agent once) so there is somewhere to send it.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/budgets.ts` — `budgetMark`; `src/store/budgetStore.ts` — `budgetMark`

### The 1st came, or the budget was raised, and an agent paused by its budget is still stopped
- **Check:** the agent's card says "A change is waiting", and its Activity list has a failed rebuild, "Not rebuilt: …", from about that time. The budget still shows it paused.
- **Cause:** a change saved while it was paused made its next start a rebuild, and that rebuild was refused (a source with a missing key, say). The agent stays stopped as it was. On an older version the pause was closed all the same, as if it had started.
- **Fix:** fix what the refusal names, then press Start. Left alone, a pause is tried again about every six hours, and closes once the agent is up.
- **Fixed in:** `v2.173.0`
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`; `src/orchestrator/usage/monthlyBudgets.ts` — `runBudgetPass`; `src/orchestrator/lifecycle/power.ts` — `startStopped`

### 100 messages wait for an agent paused by its budget, and whoever writes after them gets no paused reply
- **Check:** the agent's Activity says "100 messages wait for it on Telegram: whoever writes after them gets no paused reply until it is back" (from v2.178.0).
- **Cause:** a limit of Telegram. One look at a bot's waiting messages shows the first 100, and the only way to see more is to confirm those, which takes them from the agent for good. Hatchabot never confirms them, so the agent reads them all when it is back; whoever wrote after the first 100 gets no paused reply.
- **Fix:** raise the budget or Start the agent, and it answers everyone in turn. A group chat or a busy chat can fill the 100 alone.
- **Fixed in:** — (a limit; from `v2.178.0` the agent's Activity says when it is reached)
- **Code:** `src/orchestrator/usage/budgets.ts` — `pausedReplySweep`

### A budget raised, removed or set to warn while agents were being paused, and the rest were paused anyway
- **Check:** the machine's budget (or an agent's) was changed while a budget check was stopping agents or moving them to a cheaper model; agents after the change were still stopped or moved, and the 100% message came for the old budget. With the fix the service log shows `budget.revised_during_pass`.
- **Cause:** a budget check read the budgets once and acted on that reading for every agent, though each stop can take a while.
- **Fix:** upgrade, then Start the agents that were stopped (or raise the budget, and the next check starts them). Now the budget is read again before each stop and each switch; a budget that changed is left to the check its change starts. An agent whose own model was being put back for the pause when the budget changed says "back on its own model: its budget was changed". A pause that fails after an agent's own model was put back for it puts the cheaper model back, logged in its model history as the budget's switch (or, if its runtime does not take it, ends the switch the same way), so the next check does not take its own model for the owner's choice and leave it there until the 1st.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`, `putCheaperBackOrClose`; `src/orchestrator/usage/monthlyBudgets.ts` — `reapplyCheaper`

### You pressed Stop on an agent whose budget pause had just ended, and the next budget check started it
- **Check:** its Activity shows a rebuild that brought it up, your Stop, then within about 10 minutes "started again: its budget was raised" (or "a new month"), on a release before the fix. With the fix it shows `budget.pause_disowned` at the Stop and then `budget.pause_closed`, and it stays stopped.
- **Cause:** a pause on an agent that owed a rebuild stays open until a budget check finds the agent up. Stopped before that check, it read as stopped by the budget, so the end of the pause started it. Draining its machine did the same, and putting it to sleep woke it.
- **Fix:** stop it again after upgrading. A Stop, a drain or a sleep now takes the pause over: it closes with no start, and Start still works as usual.
- **Fixed in:** `v2.173.0`
- **Code:** `src/store/budgetStore.ts` — `disownBudgetPause`; `src/orchestrator/usage/monthlyBudgets.ts` — `disownPauseOnStop`; `src/orchestrator/usage/budgets.ts` — `runBudgets`

### Someone who wrote to an agent paused by its budget got no reply
- **Check:** the agent is paused by its budget; Telegram was unreachable for a moment around their message.
- **Cause:** before v2.160.0 the message was marked answered before the reply was sent, so a reply that failed was never sent again.
- **Fix:** upgrade. A message counts as answered only once the reply went out; the next sweep (each minute) tries again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/budgets.ts` — `pausedReplySweep`

### "Set a $… budget" or "Raise it to $…" fails: "usd: a number from 1 to 100000"
- **Check:** the button's figure is over $100,000 (an agent that costs more than about $80,000 a month at API prices).
- **Cause:** before v2.160.0 the suggested budget had no upper bound, while the budget route accepts at most $100,000.
- **Fix:** upgrade: suggestions stop at $100,000. Set a lower budget by hand, or make the agent cheaper.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/budgets.ts` — `suggestBudget`

### The Hatchabot agent's budget card said "it keeps working past it", but at the limit the agent paused or changed model
- **Check:** the card had no pausing or cheaper wording; the agent's budget was already set to pause or cheaper before the card.
- **Cause:** before v2.160.0 a `set_budget` card without an action described a warn-only budget, while the change kept the budget's existing pause or cheaper action.
- **Fix:** upgrade. The card reads the budget's current action when it is written and the change carries exactly that; to change the action, ask for it by name.
- **Fixed in:** `v2.160.0`
- **Code:** `src/mgmt/restTools.ts` — `set_budget`

### Clearing one spike warning in Usage cleared all of them
- **Check:** a request to `/v1/usage/alerts/dismiss` with an agent and time that were not text (a script or an older client).
- **Cause:** before v2.160.0 an agent or time of the wrong type was read as "neither", which clears every warning.
- **Fix:** upgrade: such a request is refused (400) and clears nothing.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/usage/usageRoutes.ts` — `/v1/usage/alerts/dismiss`

### A Recommended item's button does something other than what the item says (for example "Raise it" removes the budget)
- **Check:** the item is marked as the Hatchabot agent's proposal, and the card it confirms (on the agent's chat) differs from the item's title.
- **Cause:** before v2.160.0 a pending card was merged into an item for the same agent whatever it did, so a card that removed a budget took the place of "Raise it to $…".
- **Fix:** upgrade. A card is merged only when it makes exactly the item's change; any other card is listed as its own item, in its own words.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/recommendations.ts` — `matchCard`

### A set_model card warns of more failed turns than the agent had
- **Check:** `get_model_scorecard` (or the agent's Usage) shows the same model twice, once with a vendor prefix (`anthropic/…`); the card's count is about double.
- **Cause:** before v2.160.0 the check summed each spelling of a model together with its other spellings, so failures were counted once per spelling.
- **Fix:** upgrade: each model is counted once, whatever its spellings.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/modelLedger.ts` — `assessModelChange`

### The scorecard says "ok" evidence for a model the agent has only just moved to (a model Hatchabot has no price for)
- **Check:** the agent's model and its earlier one are both outside Hatchabot's model list (a local or other vendor's model); "turns on its model" counts the earlier model's turns.
- **Cause:** before v2.160.0 two models outside the list looked the same (neither had a catalog id), so one's history counted as experience on the other.
- **Fix:** upgrade: models outside the list are compared by name.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/modelScorecard.ts` — `scoreAgent`

### The weekly token review still runs although `HATCHABOT_MODEL_REVIEW=off`
- **Check:** the Hatchabot agent's scheduled tasks list "Weekly token review" (or "Weekly model review"); the agent was imported or restored from a copy made while the review was on.
- **Cause:** before v2.160.0 turning it off removed the task only when this install had a record of making it; a task that came with the agent's volume was kept.
- **Fix:** upgrade and rebuild the Hatchabot agent: with the setting off, a build looks for the task by name and removes it. Or delete the task by hand.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/modelReview.ts` — `syncModelReviewCron`

### Two agents keep consulting each other, but no loop shows under Alerts
- **Check:** the agents' consult log has a fresh back-and-forth, and an older, longer one earlier the same day.
- **Cause:** before v2.160.0 the watcher kept the longest run of consults, so an older long run (already over) hid a shorter one happening now.
- **Fix:** upgrade: the latest qualifying run is the one judged and reported.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/tokenHealth.ts` — `loopSignals`

### A new agent's first tokens are missing from Usage and from its AI source's figures
- **Check:** the agent's first reading (zero) is just before the window shown; its first rise inside the window is missing.
- **Cause:** before v2.160.0 a window started from the last reading above zero before it, and a new agent had none, so its first rise had no starting point and was dropped.
- **Fix:** upgrade: with no earlier reading above zero, a new agent's first zero is the starting point.
- **Fixed in:** `v2.160.0`
- **Code:** `src/store/usageStore.ts` — `BASELINE_AT`

### Telegram: "used N tokens in the last 24 hours — after a quiet week" for an agent that is always this busy
- **Check:** the agent is older than its first token reading (it was added from another install, or measuring started late); Usage shows no readings for it before today.
- **Cause:** before v2.160.0 how long an agent had been measured came from the oldest reading of any agent, so an agent first measured today was compared with a week of zeros it was never measured for.
- **Fix:** upgrade: each agent's own first reading decides; until it has three measured days it is judged on size alone.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/usageAlerts.ts` — `findUsageSpikes`

### An AI source's failed or rate-limited calls are counted twice, missing, or on the wrong source
- **Check:** after a rebuild (whose sample overlapped the timer's), the failed calls are about double; or calls logged in the same millisecond are missing; or after a source switch not yet rebuilt, the old source's calls show under the new one.
- **Cause:** before v2.160.0 two samples of one agent could run at once and both count the same lines; the read cursor kept milliseconds, so a later line in that millisecond was skipped; and calls were filed under the saved source rather than the one the container runs.
- **Fix:** upgrade. Samples of one agent run one at a time, the cursor keeps docker's nanoseconds, and calls are filed under the running source until the rebuild.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `sampleAgentUsage`; `src/domain/modelCallLines.ts` — `logKey`

### An AI source shows fewer refused (rate-limited) calls than its agents' logs, or a refusal no model call made
- **Check:** `docker logs --timestamps <container> | grep 'model-fetch] response.*status=429'` shows two refusals in the same millisecond, or the line counted has the `[model-fetch] response` marker quoted inside another line (a message or a tool's output) rather than at its start.
- **Cause:** refusals were keyed by agent and millisecond, so the second of two in one millisecond was dropped; a marker anywhere in a line counted as a call; and the log's stdout and stderr shared one line buffer, so a half line of each could be joined and the call lost.
- **Fix:** upgrade; nothing to do by hand. Each refusal is kept by its log line's own stamp, only OpenClaw's own lines count, and each stream is read on its own.
- **Fixed in:** `v2.169.0`
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `parseModelCalls`; `src/store/usageStore.ts` — `addLimitHit`; `src/providers/localDockerProvider.ts` — `modelCallLog`

### After a rebuild that switched an agent's AI source, its last hour of calls shows under both sources
- **Check:** Usage for the old and the new source both show the same calls in the hour before the rebuild (the agent's requests are about doubled across the two).
- **Cause:** before v2.162.0 each sample rewrites the last hour of successful calls from the transcripts, and filed all of it under the source running now, while the old source still had those calls.
- **Fix:** upgrade. A rebuild that changes the source records when it did; calls before that time stay with the old source and only later ones go to the new source. Counts from before the upgrade are not corrected.
- **Fixed in:** `v2.162.0`
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `sampleAgentUsage`; `src/store/store.ts` — `setAgentApplied`

### After two AI-source switches within an hour, the first source's calls also show under the second
- **Check:** the agent was rebuilt onto one source and then another within about an hour (a fallback while rate-limited, say); Usage shows the second source with the first one's calls added, so the three sources together count more requests than the agent made.
- **Cause:** only the latest switch was remembered, so each reading filed every call before it under the source it switched from, including calls the first source had made.
- **Fix:** upgrade; every switch is kept for the week the usage history covers, and each call stays with the source that made it. Counts recorded before the upgrade are not corrected.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `sampleAgentUsage`; `src/store/store.ts` — `setAgentApplied`, `appliedSourceChanges`

### The Cost view's figures stay on the old window after pressing another (1 hr, 1 day …)
- **Check:** the pill is on the new window but the chips still show the old one's suffix (for example `/wk`), until the next poll five minutes later.
- **Cause:** before v2.160.0 a pill pressed while the previous figures were still loading was dropped, and the discarded answer still counted as fresh.
- **Fix:** upgrade: the new window's figures are read as soon as the earlier answer is back. Reloading the page also shows them.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/home.js` — `v2LoadCosts`

### Usage → Spend over time shows another range than the one picked, or everyone's total under one agent's name
- **Check:** you pressed a range (1 day after 1 wk) or ticked agents in the picker while the chart was loading; the pill says one range and the bars show another, or the picker names one agent while the total is all of them.
- **Cause:** each press started another read of the same chart, and an earlier, slower answer was drawn over the latest.
- **Fix:** press the range again. Since v2.168.0 only the chart's latest read is drawn.
- **Fixed in:** `v2.168.0`
- **Code:** `web/app/spend.js` — `loadSpendChart`; `web/app/core.js` — `latest`

### Usage → Spend over time says "All agents" and $0.00 while the agents are working

- **Check:** An agent was once ticked in the chart's list of agents (the button that says "All agents"), and has been deleted since, or moved to a local model. In another browser the chart is right.
- **Cause:** The browser remembers the agents ticked. The chart was still drawn for the one ticked, which was gone or cost nothing, under the words "All agents". With only one agent left there is no list to change the choice in.
- **Fix:** In the chart's list, press "All agents". With one agent left there is no list: clear the site's data in that browser. Since the fix, a deleted agent no longer counts as ticked, and one on a local model is named over its own $0.00.
- **Fixed in:** `v2.212.0` (HB-2112).
- **Code:** `src/orchestrator/usage/agentCosts.ts` — `spendSeries`; `web/app/spend.js` — `loadSpendChart`, `spendChartHTML`

### Usage → Spend over time says $0.00 (or too little) for a model that costs money
- **Check:** the agent runs a cloud model Hatchabot has no price for (Settings → AI → Model prices lists it under "No price known"); the chart counts its tokens, but the pies say $0.00, or less than the agent spends.
- **Cause:** tokens on a model with no known price were counted at no cost, and the chart did not say so.
- **Fix:** read that model's cost from the provider's own console. Since v2.168.0 the chart says "No price" when nothing in the range has a price, adds "+" when part of it has none, and names the models and tokens left out.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/usage/agentCosts.ts` — `spendSeries`, `unpriced`; `web/app/spend.js` — `spendChartHTML`

### The app stops answering everyone after a Usage chart request with an odd range
- **Check:** the service log's last request before it stopped is `GET /v1/usage/spend?range=constructor` (or `__proto__`, `toString`); the process is up, busy on a full CPU core, and answers nothing until it is restarted.
- **Cause:** the range was checked with `in`, which also accepts names every JavaScript object has, and the chart's slice loop then never ended. `GET /v1/costs?period=` had the same check and answered nonsense instead.
- **Fix:** restart the service. Since v2.168.0 only the chart's own range names (and View by → Cost's own windows) are accepted, anything else is a 400, and the slice loop is bounded.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/usage/agentCosts.ts` — `isSpendRange`, `isCostPeriod`, `sliceStarts`; `src/api/usage/usageRoutes.ts` — `'/v1/usage/spend'`, `'/v1/costs'`

### A context cap removed or moved, but a hand edit of the provider vanished, or the old model still compacts early
- **Check:** in the agent's console, `openclaw config get models.providers.<provider>`: a `baseUrl` or model row you added is gone after taking a context cap off, or after a source switch the old provider still has a row with `contextTokens`; the event log has `token.context_cap_failed`.
- **Cause:** taking the last cap off ran `config unset` on the whole provider entry without checking it was still what Hatchabot had read; and after a source switch a failed removal of the old provider's cap was forgotten once the new cap was written.
- **Fix:** upgrade; put back the hand edit, or take the stale `contextTokens` row off by hand. Since v2.160.0 the entry is read again just before the unset and left alone if it changed, and the old cap stays on record until it is off, so the next rebuild or change retries it.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/memory/compaction.ts` — `syncContextCap`, `writeEntry`

### On the 1st, or after a budget was raised, agents you had stopped by hand started again
- **Check:** the agents were stopped by you, not by a budget, when a "pause" budget (theirs or the machine's) reached 100%; each one's timeline shows `budget.paused` with `alreadyStopped: true`, then `budget.resumed` with `new-month` or `budget-raised`, and the agent is RUNNING.
- **Cause:** v2.165.0 began recording a pause for an agent that was already stopped (so Start could be the owner's take-over it promised), but recorded it like any pause, and the pass that ends pauses started every open one. A machine budget's pool is every agent, so each hand-stopped agent started on the 1st and began spending.
- **Fix:** upgrade, and stop the agents again. The record now remembers that the budget stopped nothing: it closes on the 1st or a raise with no start (`budget.pause_closed`), and the 100% message says "it was already stopped, so it stays stopped" (or how many "already stopped stay so").
- **Fixed in:** `v2.166.0`; `v2.169.0` for a pause v2.165.0 had already recorded before the upgrade (still read as the budget's own; it is now marked from its `budget.paused` event)
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`, `alreadyStopped`, `budgetMessage`; `src/store/budgetStore.ts` — `addBudgetPause`, `already_stopped`; `src/store/store.ts` — `2026-10-26-budget-pause-already-stopped`

### Usage → Spend over time: the day you deleted your last agent shows less than it spent
- **Check:** every agent of yours was deleted (or the last one was) after it had been working that day; the day's bar in Spend over time is lower than the Usage tab showed before the delete, and it stays so the next day, while a day on which some agent of yours survived is right.
- **Cause:** the daily point was made for the owners of active agents only. Once your last agent was gone, your days were never finished, so the readings its last hours had added were never counted, though deleted agents' use is meant to stay (v2.164.2).
- **Fix:** upgrade: owners with a deleted agent are finished too, and the next daily pass takes the readings in. Nothing to do by hand.
- **Fixed in:** `v2.166.0`
- **Code:** `src/orchestrator/usage/fleetUsage.ts` — `snapshotDailyUsage`; `src/store/store.ts` — `deletedAgentOwners`

### A context cap changed while the agent was stopped, or taken off just after it was set, did not take effect
- **Check:** in the agent's console, `openclaw config get models.providers.<provider>` shows the old `contextTokens` (or one at all, after the cap was taken off); Usage shows the new cap, or none.
- **Cause:** the background pass that writes a waiting cap compared only the model it was written for, so a new size on the same model looked done. And a removal answered while the first write of the cap was still running; that write then put the cap in with no record left to take it out.
- **Fix:** upgrade, then set the cap again (or take it off again). Since the fix a cap saved after it was last written is written at the next pass, and cap writes for one agent run one at a time, each reading the cap as it is when its turn comes.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/usage/usageSampler.ts` — `runTokenSteward`; `src/orchestrator/memory/compaction.ts` — `syncContextCap`; `src/store/store.ts` — `markContextCapApplied`

### A budget's switch to a cheaper model fails, and the model you chose meanwhile is lost
- **Check:** a newer model or source choice disappears during a failed stop followed by cheaper-model reapply, or during a failed reapply itself (even an explicit choice of the same cheaper model). Alternatively, the agent's monthly budget is set to "switch to a cheaper model", its Setup log has `model.live_set_failed` for the cheaper model, and a model you chose about then said it applied live, yet the agent's page shows its earlier model (or its source's default).
- **Cause:** when the runtime refused the cheaper model, the budget put back the model it had read before, over the one chosen while it waited. That choice was then applied as the old model.
- **Fix:** upgrade to `v2.185.1` or later for the reapply fix: recovery tracks the restoration generation and source across the stop, checks them before reapplying, and rolls back only its own later write. For the original downgrade, upgrade: the budget puts back only its own change, so a model chosen meanwhile stands and goes on, even the same cheaper model, as does a source switched meanwhile. A source's new default that held the agent on the cheaper model meanwhile is not a choice: the budget's change goes back then too, and an agent that followed the old default is held on it. A class's model written while the switch applied (the switch's pause is open from the start) is the one put back. Until then, choose the model again.
- **Fixed in:** `v2.178.0` for the original downgrade; failed-stop/reapply residuals are fixed in `v2.185.1` (HB-0581).
- **Code:** `src/orchestrator/usage/monthlyBudgets.ts` — `runBudgetPass`, `reapplyCheaper`; `src/orchestrator/lifecycle/classChanges.ts` — `driftedFrom`; `src/orchestrator/lifecycle/modelRuntime.ts` — `applyModelToRuntime`; `src/orchestrator/usage/budgets.ts` — `runBudgets`; `src/store/store.ts` — `modelGeneration`, `setAgentModel`, `openCheaperPause`; `src/store/budgetStore.ts` — `dropCheaperPause`

### Brave searches this month leaves out the first days, on a plan that resets on the 29th, 30th or 31st
- **Check:** Settings → AI → Fleet search key → Brave searches this month says the month runs from the 1st to the 3rd (say "3 March to 31 March") when Brave's plan resets on the 31st, and the days before it are missing from the bars.
- **Cause:** the month before the reset was found by taking one off the month and keeping the day. A day the month before does not have (31 February) ran on into the next month.
- **Fix:** upgrade. The month starts on the same day of the month before, or on its last day when it is shorter (28 February for a reset on 31 March).
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/settings/searchUsage.ts` — `monthBefore`, `searchPeriod`

### Brave searches this month counts an agent's own Brave key against the fleet's free credit
- **Check:** the agent has `BRAVE_API_KEY` under Advanced → Environment, and its searches show in the Brave column, the credit used and the estimated cost, though its key is billed on its own.
- **Cause:** searches were stored by the provider that answered, without which key made them, so every Brave search counted as the fleet key's.
- **Fix:** upgrade. Searches an agent makes with its own key are stored apart from when they are counted, and listed as its other searches. The split starts at the upgrade: searches counted before it stay in the Brave column, against the fleet's credit, so the month of the upgrade still shows some of an agent's own-key searches there. The key that counts is the one its container was built with: a key saved or taken off under Advanced → Environment counts from the agent's next rebuild, when it reaches the agent. Until an agent's first rebuild after the upgrade, its saved key is used, and one equal to the fleet's key counts as the fleet's, as the build does. Searches already counted keep the key they were counted under: in an hour a rebuild changed the key in, only the searches after it go under the new key.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `attributeBrave`, `storeSearchHours`; `src/orchestrator/settings/searchUsage.ts` — `OWN_BRAVE`, `ownSearchKey`, `searchUsageReport`; `src/orchestrator/provisioning/runtimeSpec.ts` — `recordApplied`

### Brave searches this month misses the 1st of a 31-day month, just after upgrading
- **Check:** search counting was new (an upgrade to v2.177.0, or an agent counted for the first time) on the 31st; the bar for the 1st is empty though the agent searched that day.
- **Cause:** the first reading went back 30 days. On the 31st that does not reach the start of the month, and nothing before it was stored.
- **Fix:** upgrade. The reading goes back 32 days, so a month of any length is covered. No reading lowers a stored hour: each hour keeps the larger of its stored count and the reading's, so searches counted before a session was reset, deleted or pruned stay counted.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/usage/usage.ts` — `USAGE_READER_SCRIPT` (`SW`, `srch`, `seenFrom`); `src/orchestrator/usage/sourceUsage.ts` — `storeSearchHours`

### Token health says AGENTS.md is cut off, or its instructions are too big, for an agent that writes in Chinese, Japanese or another script
- **Check:** the agent's instruction files hold text outside plain English letters; the Hatchabot agent's token review (or `GET /v1/token-health`) gives sizes up to three times what the file holds, and says a file is over 20,000 characters when it is not. Or `TOOLS.md` is counted in every turn on OpenClaw 2026.9.6 or later, which does not load it.
- **Cause:** the reader measured each file in bytes, while OpenClaw's limits count characters, and it counted `TOOLS.md` on every OpenClaw version.
- **Fix:** upgrade. Files are measured in characters, and `TOOLS.md` is left out on an OpenClaw that does not put it in the prompt. The next usage pass (every 10 minutes) puts the figures right. Each count is kept by the file's size and time in `/home/node/.openclaw/tmp/hatchabot-instruction-sizes.json` inside the agent (left out of snapshots), so a file is read again only once it changes; removing that file only makes the next pass read them all.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/usage/usage.ts` — `USAGE_READER_SCRIPT` (`files`, `knownSizes`, `ocv`); `src/orchestrator/usage/tokenHealth.ts` — `promptFiles`, `injectedSize`

### The Costs chart under an AI source stayed the same while Settings was open
- **Check:** Settings → AI stayed open while agents worked. The Costs chart under a source did not change, though Usage showed new spend. Closing and opening Settings updated it.
- **Cause:** the regular poll updated each source's status line only. The chart was read only when the list was drawn.
- **Fix:** close and open Settings. Since the fix, the poll reads a chart again at most once a minute while its Costs drawer is open and on screen. If that read fails, the chart stays as drawn with a short note under it.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/sources.js` — `loadSourceUsage`; `web/app/spend.js` — `loadSpendChart`

### Fable 5.2 has "no price known", or Sonnet 5.5's cache reads cost twice what Anthropic charges
- **Check:** Settings → AI → Model prices has no Fable 5.2 row, or lists Sonnet 5.5's cache reads at $0.20 per million tokens.
- **Cause:** the price list was last read from Anthropic's pricing page on 2026-10-03, before Fable 5.2, and gave Sonnet 5.5 the usual tenth for a cache read where Anthropic charges a twentieth.
- **Fix:** upgrade. Fable 5.2 is priced at $8 in and $40 out per million tokens, cache reads at $0.20; Sonnet 5.5's cache reads at $0.10. Within ten minutes, costs and budget spend for the last 30 days are worked out again at these prices (from the hourly token counts); older days keep what they were counted at.
- **Fixed in:** `v2.179.1`
- **Code:** `src/orchestrator/usage/pricing.ts` — `MODEL_PRICES`, `CACHE_READ_SHARE`; `src/domain/modelOptions.ts` — `MODEL_CATALOG`

### A "pause" budget said the agent is paused, Start ran it, and it was stopped again minutes later in silence
- **Check:** the agent was already stopped by hand when the budget reached 100%; the message said "start it in the app (it then runs on until the 1st)"; after Start, the next budget pass stopped it with no message; Settings → AI → Budgets shows no pause for the month before the fix.
- **Cause:** with nothing running to pause, the pass recorded no pause, so Start had nothing to mark as the owner's take-over.
- **Fix:** upgrade, then Start it again (the pass records the pause for a stopped agent now; Start is the take-over). Or raise the budget.
- **Fixed in:** `v2.165.0`
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets` (the stopped-agent branch under `atLimit === 'pause'`)

### A "cheaper model" budget said the agent moved, but it still runs on its own model
- **Check:** the budget message named the cheaper model; the agent's AI tab shows its own model; its timeline has `model.apply_deferred` or a source switch waiting for a rebuild around the time of the message.
- **Cause:** the switch was counted as made when the runtime was busy, mid-move, failed, or waiting for a rebuild after a source switch; nothing reached the runtime.
- **Fix:** upgrade; the next pass switches it (and says so) once the runtime takes it. A rebuild lands the model too.
- **Fixed in:** `v2.165.0`
- **Code:** `src/orchestrator/usage/monthlyBudgets.ts` — the budget `downgrade` dependency; `src/orchestrator/lifecycle/modelRuntime.ts` — `applyModelToRuntime`

### Usage jumped by an agent's whole history after a quiet period
- **Check:** the agent's token chart shows a step the size of its lifetime use; the service log has `usage.sample_partial` for it just before (since the fix), or the agent's transcript database has rows that do not decode.
- **Cause:** a read that skipped rows it could not decode was stored as a counter reading, smaller than the truth; the next whole read counted the skipped rows as fresh use.
- **Fix:** upgrade. A partial read writes no lifetime token total; the first whole read after it continues from the last good total. The later HB-0708 fix also preserves complete accounting profiles and successful-call history.
- **Fixed in:** `v2.165.0`
- **Code:** `src/orchestrator/usage/usage.ts` — `partial`; `src/orchestrator/usage/sourceUsage.ts` — `usage.sample_partial`

### A "pause" budget is over 100% but the agent keeps running, and no "paused" message came
- **Check:** the agent's Usage tab → Monthly budget shows more than 100% while its tile is still running; its log shows model calls every few minutes (a scheduled task, a retry loop, a busy chat).
- **Cause:** a pause waited for three minutes without a model call, and an agent in a loop never has three. The wait had no end, so it was never paused, and the 100% message waited for the pause.
- **Fix:** upgrade. A pause now waits at most 20 minutes after the limit is reached, and while it waits you get the 80% message saying it pauses shortly. Before upgrading: press Stop on the agent.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`, `PAUSE_WAIT_MS`

### An agent stays on the cheaper model after the 1st (its budget said "cheaper model")
- **Check:** the agent's model is still the cheap one in the new month, its budget is not over, and the model ledger shows the budget's switch but no switch back. Usually the agent was stopped and started, or archived, while it was switched.
- **Cause:** Start closed the budget's record whatever its kind, and archiving closed it as "gone". Only an open record gets its model put back on the 1st.
- **Fix:** upgrade. Start now leaves a cheaper-model record open, and archiving puts the agent's own model back on its record. An agent already stuck this way is repaired once at the upgrade: while it still runs on the budget's cheaper model, its record is reopened, so its own model comes back on the 1st or as soon as the budget is raised (an archived agent's at once). An agent whose model you changed since is left as it is. Before upgrading: set the model back by hand in the agent's settings.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`; `src/store/store.ts` — `runOnce`; `src/api/agents/lifecycleRoutes.ts` — `/v1/agents/:id/start`

### Usage → Spend over time → 1 mo: each day's bar holds part of the next day (west of UTC)
- **Check:** spend made in the evening shows under the next day's bar, and a day's bar does not match the budget's figure for that day.
- **Cause:** day (and 3-hour) slices were cut at UTC midnight and labelled in the browser's time.
- **Fix:** upgrade. The page sends its time zone, and slices start at its midnight.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/agentCosts.ts` — `spendSeries`, `zoneOffset`

### A budget said it moved an agent to a cheaper model, but it kept spending on its own
- **Check:** the agent's budget is set to "cheaper model" and is over 100%. Its timeline has `model.live_set_failed` around the time the budget was reached, and Usage still shows the expensive model.
- **Cause:** when the runtime refused the switch (`openclaw models set` failed, for example while the gateway restarted), Hatchabot still counted it as made, so it never tried again.
- **Fix:** upgrade. A refused switch is now undone and tried again on the next usage pass. Meanwhile you get the 80% message saying it moves to a cheaper model shortly. If the switch still hasn't worked 20 minutes after the limit, the 100% message says it did not take and that the agent still runs on its own model; after that it is tried hourly, and once it takes you get one more message saying it now runs on the cheaper model. The refusal goes on the agent's timeline once a day. Before upgrading, set the cheaper model by hand in the agent's settings.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`

### Usage shows "no price known" for a model Hatchabot prices
- **Check:** the model name has its vendor in front (`anthropic/claude-opus-4-8`) or a date after it (`claude-opus-4-8-20261001`), and the bare name is listed in Settings → AI → Model prices.
- **Cause:** the cost estimate looked up the name exactly as written, so those spellings had no price.
- **Fix:** upgrade. Every spelling of a known model now gets the same price.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/pricing.ts` — `priceOf`, `estimateCost`

### The weekly token review arrives at the wrong hour
- **Check:** `HATCHABOT_TIMEZONE` is set to a zone different from the machine's; the Hatchabot agent's "Weekly token review" task shows `0 9 * * 1` with the machine's zone, not the one set.
- **Cause:** the task was made in the machine's zone, while every other agent clock follows `HATCHABOT_TIMEZONE`.
- **Fix:** edit the task's zone in the Tasks page, or delete it and rebuild the Hatchabot agent (the build makes it again). Since the fix, a new review task uses the agents' zone.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/modelReview.ts` — `syncModelReviewCron`; `src/orchestrator/schedules/timezone.ts` — `agentTimeZone`

### A model change says "0 turns since the switch" although the agent was busy
- **Check:** the model ledger shows two changes for the agent within the same hour; the first one's verdict is "not enough data" with "0 turns on … since the switch".
- **Cause:** the ledger counts turns per hour, and a period shorter than one hour bucket has no whole hour of its own, so it summed nothing. The verdict was right (too little to judge); the reason was not.
- **Fix:** nothing to do. Since the fix, the reason says the model was changed again within the hour, too soon to tell its turns apart.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/modelLedger.ts` — `evaluateModelChanges`, `afterFigures`

### The quality guard said a model did worse, but no switch-back card came
- **Check:** the model ledger shows a change judged "worse"; Alerts has no "Switch … back" card for it; the service log has a database error (often a full disk) from around then.
- **Cause:** the guard marked the change as having its card before writing the card. When the write failed, the mark stayed, and no later pass filed it.
- **Fix:** free some disk space. Since the fix, a card that can't be written gives its mark back (`model.guard_failed` in the log), and the next pass files it. Since `v2.191.0` the mark and its card are one write (a transaction in `fileGuardProposals`): a card that can't be written undoes the mark with it, and so does a process that ends between the two.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/modelLedger.ts` — `fileGuardProposals`; `src/store/modelLedgerStore.ts` — `claimModelChangeGuard`; `src/store/store.ts` — `transact`

### The weekly review still runs after `HATCHABOT_MODEL_REVIEW=off` (under its old name)
- **Check:** the Hatchabot agent's tasks list both "Weekly token review" and "Weekly model review", or one of them after the review was turned off; the agent was imported or restored.
- **Cause:** with the review off, a build removed only the first task it found under either name.
- **Fix:** delete the remaining one in the Tasks page. Since the fix, turning it off removes every task under either name.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/modelReview.ts` — `syncModelReviewCron`

### An agent paused by its budget started again although the machine's budget was still used up
- **Check:** the agent's timeline shows "started again: its budget was raised" while Settings → AI → Budgets shows the machine's budget (set to pause) at or over 100%. It is paused again at the next budget pass, a few minutes later.
- **Cause:** when its own budget was raised, the budget pass checked only the budget that had paused it, not the machine's, so it started an agent another budget still held.
- **Fix:** upgrade. Since the fix, an agent stays paused while any pause budget that covers it (its own or the machine's) is still reached.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`

### A token-use warning never arrived, and no other came that day
- **Check:** Usage shows the spike warning, but the owner had no Telegram message for it; the manager's chat app was down or unreachable when it was first sent.
- **Cause:** a warning that failed to send was recorded all the same, and that record counted as "already told" for 24 hours.
- **Fix:** upgrade. Since the fix, a warning that did not reach its owner is tried again every hour until it does.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/usageAlerts.ts` — `runUsageAlerts`; `src/store/usageStore.ts` — `markUsageAlertTold`

### On a busy machine, some agents' token use and rate limits are never counted
- **Check:** the service log shows `usage.sample_incomplete` most passes, and the same agents show no recent use under Usage while they are clearly busy.
- **Cause:** each usage pass sampled agents in the same order and stopped after five minutes, so slow agents at the front used up the time and the same agents at the back were never reached.
- **Fix:** upgrade. Since the fix, each pass starts with the agents sampled longest ago.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `sampleSourceUsage`

### Alerts does not show a loop that is still going
- **Check:** `GET /v1/token-incidents` lists more than 100 incidents cleared in the last week, and an older incident is still open (Recommended still shows its fix).
- **Cause:** the list read the newest 100 incidents and then split them into open and cleared, so 100 newer cleared ones pushed an older open one out.
- **Fix:** upgrade. Since the fix, open incidents are read on their own.
- **Fixed in:** `v2.164.2`
- **Code:** `src/api/usage/usageRoutes.ts` — the `/v1/token-incidents` route

### A day's cost on the Usage trend went down after an agent was deleted
- **Check:** the trend's cost for today or yesterday dropped right after an API-keyed agent was deleted.
- **Cause:** each pass re-summed the day's cost over the agents still there and wrote it over the recorded one, so a deleted agent's spending dropped out.
- **Fix:** upgrade. Since the fix, a deleted agent's use still counts on the days it spent.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/fleetUsage.ts` — `snapshotDailyUsage`; `src/store/store.ts` — `listDeletedAgents`

### The cost estimate is too high for an agent moved between two API keys
- **Check:** under Usage, the agent's tokens in the window were spent on two API sources with different models (say Opus, then Haiku), and the estimate prices all of them at the dearer model.
- **Cause:** with no measured rate for the agent, all its API tokens were priced at one model, that of the source that carried the most.
- **Fix:** upgrade. Since the fix, each source's tokens are priced at its own model.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/fleetUsage.ts` — `computeUsagePeriod`

### The Usage trend has a gap for the day Hatchabot was down at midnight
- **Check:** the trend has no point for a day Hatchabot was stopped or restarting across midnight, though the agents' readings for that day exist.
- **Cause:** the pass after midnight finished yesterday's row only if one was already there, and made only today's.
- **Fix:** upgrade. Since the fix, a missing row for yesterday is made from the readings as they stood at midnight.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/fleetUsage.ts` — `snapshotDailyUsage`; `src/store/usageStore.ts` — `addUsageSnapshotIfMissing`, `latestTokenTotalBefore`

### Raising an agent's "cheaper model" budget switched it back, then the next pass switched it down again
- **Check:** the agent's own budget and the machine's are both set to "cheaper model". You raised the agent's own while the machine's was still over 100%, and its model ledger shows the budget's switch back to its own model and, minutes later, to the cheap one again.
- **Cause:** its own model came back as soon as the budget that had moved it was no longer reached, even though another cheaper-model budget that covers it, the machine's, still was. A pause already waited for every pause budget that covers the agent.
- **Fix:** upgrade. The agent stays on the cheaper model until every cheaper-model budget that covers it is under its limit, or until the 1st. To have it back on its own model now, raise the machine's budget too.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`

### A machine budget remembers an agent's old model after it changes during the pass
- **Check:** while a machine budget switches one agent, change the model of a later agent. Its budget restoration record then remembers the earlier model; agents archived or deleted during the wait can also be selected for a switch.
- **Cause:** the pass refreshed all candidate agents before its first asynchronous action, leaving later candidates stale. Restoration also ran during deletion.
- **Fix:** use a build with this fix. Each action rereads and checks its agent immediately before use. Model restoration waits for deletion to settle and retains the original model if deletion fails.
- **Fixed in:** `v2.185.1` (HB-0706).
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`, `switchable`, `pausable`

### A partial usage read lowers spending and releases a budget pause
- **Check:** the service log records `usage.sample_partial`, then measured spending or successful-call counts drop; an agent paused at its limit may start again without a budget change.
- **Cause:** incomplete reads were excluded from the lifetime token counter but still replaced the accounting profile and successful-call history with smaller values.
- **Fix:** use a build with this fix. Incomplete reads preserve the last complete profile, call counts and cost rate. The next complete read advances them normally. Repair unreadable transcripts to obtain fresh complete measurements.
- **Fixed in:** `v2.185.1` (HB-0708).
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `sampleOnce`, `usage.sample_partial`; `src/orchestrator/usage/usage.ts` — `partial`; `src/orchestrator/usage/budgets.ts` — `recordCostDays`

### A budget says paused while the runtime still runs
- **Check:** a stop request returns without stopping the runtime, its status is unknown, or an asleep label lags a running container. The budget nevertheless shows a completed pause. Conversely, a lost successful-stop reply can leave it unrecorded.
- **Cause:** the budget trusted the stop response or asleep label rather than confirming the runtime's state.
- **Fix:** use a build with this fix. Under the lifecycle lock, a budget records its pause only after stopped or absent is confirmed. Uncertain stops remain due for retry; a confirmed stop counts even if its original reply was lost.
- **Fixed in:** `v2.185.1` (HB-0711).
- **Code:** `src/orchestrator/usage/monthlyBudgets.ts` — `runBudgetPass`; `src/orchestrator/coordination/quiesce.ts` — `stopAndConfirm`

### A deleted plan's past usage shows as API cost
- **Symptom:** after deleting a Claude plan source, its past tokens show as billed API cost on the Usage page.
- **Check:** the source was deleted.
- **Cause:** usage looked the deleted source up by id and found nothing, so it counted as API.
- **Fix:** upgrade; a source deleted before the upgrade still shows as API.
- **Fixed in:** `v2.191.0` (HB-0931).
- **Code:** `src/store/aiSourceStore.ts` — `deleteAIProfile`. `src/store/store.ts` — `formerAIProfile`. `src/orchestrator/usage/fleetUsage.ts` — `billingOfProfile`

### The cost chart drops an agent's past cost after it moves to a local model
- **Symptom:** the Usage chart no longer shows an agent's earlier cost once it moves to a local model (Ollama), while its badge and budget still count it.
- **Check:** the agent's AI source is a local model now, and it had paid use before the switch.
- **Cause:** the chart left out agents on a local source altogether.
- **Fix:** upgrade.
- **Fixed in:** `v2.191.0` (HB-0955).
- **Code:** `src/orchestrator/usage/agentCosts.ts` — `windowPricing`, `spendSeries`

### A loop item's "keep the last 200 lines" button runs a summary instead
- **Symptom:** in Recommended, a stuck agent's item says "Compact it now (keep the last 200 lines)", but its button confirms the Hatchabot agent's summarising card.
- **Check:** the card the button opens is the Hatchabot agent's proposal to summarise, not a line trim.
- **Cause:** any compaction card was merged into the item.
- **Fix:** cancel that card, then use the item's button; upgrading prevents it.
- **Fixed in:** `v2.191.0` (HB-1055).
- **Code:** `src/orchestrator/usage/recommendations.ts` — `matchCard`

### Practising a skill costs money, but the agent's budget and Usage don't change
- **Symptom:** after a skill's Practice on a paid source, the agent's budget, its Usage total, the spike warnings and the source's 5-hour and 7-day tokens are as they were; or, after upgrading, Practice answers `This agent is paused by its budget for <Month>, and Practice spends from the same budget. It can practise again once the budget is raised or the pause ends on <Next month> 1.` (from v2.193.0 `This agent has reached its budget for <Month>, …` or `This Hatchabot has reached its budget for <Month>, …`)
- **Check:** the agent's Usage "in all" is the same before and after a practice and the next usage pass; after upgrading it shows "N practice runs" and a practice row.
- **Cause:** Practice runs in a temporary state folder that is removed when it returns, and the usage pass reads only the agent's own transcripts.
- **Fix:** upgrade; practice before the upgrade can't be counted. For the refusal, raise the budget or wait for the 1st.
- **Fixed in:** `v2.191.0` (HB-0933).
- **Code:** `src/orchestrator/skills/skillTrials.ts` — `skillTrialScript`, `spentOf`, `runSkillTrial`; `src/orchestrator/usage/practiceUsage.ts` — `recordPracticeUsage`, `practiceSummary`, `foldPractice`, `practicePausedLine`; `src/orchestrator/usage/budgets.ts` — `pauseDue`; `src/store/usageStore.ts` — `addPracticeUsage`, `costBetween`, `tokenDeltas`; `src/api/usage/usageRoutes.ts` — `'/v1/agents/:id/usage'`; `web/app/spend.js` — `usageHTML`

### Alerts stops opening or clearing token loops
- **Symptom:** Alerts no longer opens or clears loops, and the log has `token.watch_failed` with `UNIQUE constraint failed: token_incidents.id`.
- **Check:** `journalctl` for the service shows `token.watch_failed` on each pass.
- **Cause:** a loop came back on an agent after more than 50 newer incidents, and the watcher tried to make its incident again.
- **Fix:** before upgrading, nothing reliable short of waiting for the old incidents to be pruned (14 days). After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1004).
- **Code:** `src/orchestrator/usage/tokenWatch.ts` — `runTokenWatch`; `src/store/usageStore.ts` — `getTokenIncident`

### A cost card counts as waiting but can't be found
- **Symptom:** a cost suggestion is counted as waiting, but it is neither in the cards list nor under Recommended.
- **Check:** the card's agent is archived.
- **Cause:** the card was hidden from the list as if Recommended showed it, though Recommended leaves archived agents out.
- **Fix:** before upgrading, unarchive the agent or let the card expire. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1095).
- **Code:** `src/orchestrator/usage/recommendations.ts` — `inRecommended`; `src/api/ops/mgmtChat.ts`

### A model change judged worse gets no switch-back card
- **Symptom:** a model change the quality guard judged worse never gets a card offering to switch back.
- **Check:** the source offers the old model under another spelling (with or without its vendor prefix).
- **Cause:** the guard compared the names as written.
- **Fix:** before upgrading, switch back by hand. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1000).
- **Code:** `src/orchestrator/usage/modelLedger.ts` — `fileGuardProposals`

### Practice spend is missing from the cost badges and the fleet's usage
- **Symptom:** a skill's Practice spend shows on the agent's own Usage page, but not in its cost badges, the fleet's usage, the At API prices chart or Recommended's costs.
- **Check:** the agent's Usage page shows practice runs.
- **Cause:** those views read only the agent's own transcripts, and Practice runs in a folder of its own.
- **Fix:** upgrade.
- **Fixed in:** `v2.191.0` (HB-1246).
- **Code:** `src/orchestrator/usage/practiceUsage.ts` — `practiceMixes`; `src/orchestrator/usage/agentCosts.ts` — `agentCost`, `windowPricing`, `spendSeries`; `src/orchestrator/usage/usageReadings.ts` — `computeFleetUsage`; `src/orchestrator/usage/fleetUsage.ts` — `computeUsagePeriod`

### Yesterday's cost on the usage trend changes, or today is missing
- **Symptom:** on the usage trend, a past day's cost changes after an agent moves to a dearer model, or today is missing after the last agent was deleted.
- **Check:** the day's tokens are unchanged while its cost moved, or the owner has no active agents.
- **Cause:** each day was priced at the agent's lifetime rate, and today's row was made only from an active agent.
- **Fix:** upgrade.
- **Fixed in:** `v2.191.0` (HB-1094, HB-1097).
- **Code:** `src/orchestrator/usage/fleetUsage.ts` — `snapshotDailyUsage`, `dayRates`

### A budget box shows its old amount right after Save
- **Symptom:** in Settings → AI → Budgets, a box shows its old amount right after Save, when another row was saved just before.
- **Check:** close and reopen Budgets: the saved amount shows.
- **Cause:** each save reads the list again, and the older read was drawn last.
- **Fix:** before upgrading, reopen Budgets. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1051).
- **Code:** `web/app/spend.js` — `loadBudgets`, `drawBudgets`, `bgDrafts`

### An agent stays stopped after the 1st, when a budget paused it the month before
- **Symptom:** an agent a budget paused last month is stopped after the 1st with no reason given. After upgrading its tile says "Paused — its budget's pause has ended, but it could not be started yet", with what it spent that month (a member who is not the machine's owner sees their own agent's spend, not the machine's).
- **Check:** an open row in `budget_pauses` for last month, and the start on the 1st failed (its runner was down, for example).
- **Cause:** only this month's pauses were read, so last month's still-open pause was not shown, and Start did not end it.
- **Fix:** start the agent, or upgrade.
- **Fixed in:** `v2.191.0` (HB-1011).
- **Code:** `src/orchestrator/usage/budgets.ts` — `endedPauseOwed`, `endedPauseLine`, `budgetView`; `src/orchestrator/lifecycle/agentList.ts`; `src/api/agents/lifecycleRoutes.ts`

### A context cap is offered and then refused while an agent waits to switch source
- **Symptom:** after saving a switch of AI source without a rebuild, "Cap it at 150K" or the Cap menu is offered, then refused with "It runs a local model until its rebuild onto its new source, and a local model costs nothing per token: set a cap after the rebuild." Or the Cap cell shows "—" for an agent still running a cloud model, or setting a cap says "A local model costs nothing per token: no cap is needed." though the cloud model still runs.
- **Check:** the agent's page says it switches source on rebuild.
- **Cause:** the page judged by the source chosen, the cap route by another reading.
- **Fix:** before upgrading, rebuild the agent. After upgrading, the menu, the recommendation and the route all go by the source it still runs.
- **Fixed in:** `v2.191.0` (HB-1170).
- **Code:** `src/orchestrator/usage/tokenHealth.ts` — `runningModelOf`, `tokenHealthRow`; `src/orchestrator/memory/compaction.ts` — `cappedModelOf`; `src/orchestrator/memory/tokenSteward.ts` — `setContextCap`; `src/orchestrator/usage/recommendations.ts` — `conversationItems`

### An agent the budget paused stays stopped into the new month
- **Symptom:** an agent stays stopped into the new month, and Recommendations says it "is stopped, and has used its budget" rather than "is paused by its budget".
- **Check:** Hatchabot restarted close to when the agent's budget ran out.
- **Cause:** the budget's stop and its record of the pause were two steps, and a restart between them left a stop that read as by hand.
- **Fix:** before upgrading, start it by hand. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-0835).
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`, `recordCutOffPauses`; `src/orchestrator/usage/monthlyBudgets.ts` — `disownPauseOnStop`

### An operation starts an over-budget agent after pause recovery was interrupted

- **Symptom:** After Hatchabot restarts, an agent is running again even though its monthly budget stopped it.
- **Check:** In Usage, confirm that the same month's budget is still over its limit and set to pause. In Activity, look for an adopt, restore or interrupted download that owed the agent a start. The server may have logged “cut-off budget pauses could not be recorded”. A rebuild followed by a second budget stop can leave an earlier pause visible.
- **Cause:** Boot could run an owed start after recovery failed to cancel it. Recovery also skipped cancellation when the pause was already recorded. An agent already asleep could also lose its hold at boot. If a mail check was still waiting when recovery recorded the pause, the reply could trigger an owed rebuild and start the agent. On earlier builds, a failed Activity insert could roll back the cancellation.
- **Fix:** Use Stop if the agent is running and you want it stopped now. On a release containing the fix, automatic starts wait while pause recovery is pending. For a sleeping agent, recovery waits for the runtime to confirm the stop, then clears the sleep marker and records the pause together. A mail wake checks that the same sleep is still in effect and that no budget stop is pending before it requests a rebuild. Recovery cancels the outstanding starts even when the pause already exists. A failed Activity insert is logged as `budget.pause_activity_failed` and recovery still records the stop.
- **Fixed in:** `v2.204.0` (HB-1705).
- **Code:** `src/orchestrator/usage/budgets.ts` — `recordCutOffPauses`; `src/orchestrator/lifecycle/power.ts` — `startStopped`; `src/orchestrator/coordination/operations.ts` — `settleStartsOwedOn`; `src/orchestrator/lifecycle/hibernate.ts` — `wakeAgent`

### Start reports a failure but its rebuild starts the budget-paused agent

- **Symptom:** You press Start on a paused agent with a rebuild due. Start reports an error, then the agent starts and its pause still shows as open.
- **Check:** Look for a rebuild in Activity and check whether Start recorded that you ended the pause. The server log may show a failure settling an outstanding start.
- **Cause:** Start scheduled the rebuild worker before SQLite finished saving the operation and the owner's budget override. A failed write could leave the worker running.
- **Fix:** Stop the agent if you want it paused. After upgrading, Start dispatches the worker only once SQLite has committed both records.
- **Fixed in:** `v2.204.0` (HB-1705).
- **Code:** `src/orchestrator/lifecycle/power.ts` — `startStopped`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `kickRebuild`.

### A rebuild queued before restart still shows as waiting after a budget stop settles

- **Symptom:** An agent had a rebuild queued when Hatchabot restarted. Its host is reachable again, but the rebuild still shows as queued or interrupted. Raising the budget may leave the agent stopped.
- **Check:** In Activity, look for a rebuild requested before the restart. In Usage, check whether the agent still has an open pause.
- **Cause:** Boot deferred the rebuild while the budget stop was unresolved. Later operation retries skipped queued work from the previous boot. A recovered rebuild that met another pending budget stop at its queue slot could be marked interrupted before doing any work. Reconciliation then skipped the agent, so the stop stayed unconfirmed.
- **Fix:** On a release containing the fix, keep the host reachable for reconciliation and the next budget and operation passes. A rebuild deferred at its slot stays queued. Once Hatchabot confirms the pause, it saves the rebuild for the next Start, including a start after you raise the budget.
- **Fixed in:** `v2.204.0` (HB-1705).
- **Code:** `src/orchestrator/lifecycle/operationsResume.ts` — `retryHeldOperations`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `kickRebuild`.

### A provisioning agent shows a cheaper-model switch before it has a runtime

- **Symptom:** Usage shows that the machine budget moved a new agent to its cheaper model while setup was still creating the runtime.
- **Check:** Compare the recorded budget switch time with the agent's setup history. The switch was recorded before the agent had a runtime to receive the model.
- **Cause:** A budget pass could save the cheaper pin and switch even though there was no runtime to apply them. The open switch then prevented another attempt.
- **Fix:** A release containing the fix waits for a runtime before opening the switch. Once setup finishes, the next budget pass can apply the cheaper model if the limit still holds.
- **Fixed in:** `v2.204.0` (HB-1705).
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`; `src/orchestrator/usage/monthlyBudgets.ts` — `createMonthlyBudgets`.

### An agent keeps its expensive model after its machine failed to confirm a budget stop

- **Symptom:** The agent runs on its own model even though its cheaper-model limit still applies.
- **Check:** The machine also reached a pause limit. Its host stopped answering during the stop, then reported the agent running after the machine limit was raised.
- **Cause:** The pause had put the agent's original model back. A later budget pass mistook that restoration for an owner edit.
- **Fix:** On a release containing the fix, leave the host reachable for the next budget pass. Hatchabot checks the outstanding stop and reapplies the cheaper model if its limit still applies.
- **Fixed in:** `v2.204.0` (HB-1705).
- **Code:** `src/orchestrator/usage/budgets.ts` — `recordCutOffPauses`, `runBudgets`; `src/orchestrator/usage/monthlyBudgets.ts` — `createMonthlyBudgets`.

### An agent you started by hand over its budget pause is stopped again by its budget

- **Symptom:** You press Start on an agent its budget paused. It starts, and within about ten minutes its budget stops it again, though a Start after a budget pause should leave it running until the 1st.
- **Check:** Either Hatchabot restarted (or crashed) while that Start was under way, or the agent was on a cheaper model another budget had chosen when a pause budget stopped it (its Usage shows both a cheaper-model limit and a pause limit reached). In Activity, no "started by hand" record follows your Start.
- **Cause:** The Start was recorded only after the container started, so a restart in between left a running agent whose pause the next pass enforced. And while a pause budget's stop of an agent on a cheaper model was still being settled, the month's record was the cheaper-model switch, so your Start's takeover was not recorded.
- **Fix:** Start it again once the budget pass has stopped it. On a release containing the fix, Start is kept before the container starts and the next budget pass settles it against the runtime (`budget.started_by_hand` with `afterRestart`); a takeover over a cheaper-model switch is recorded as the month's pause ended by you. While such a Start is unsettled (the machine not answering), no budget stops the agent. A Start that failed, of an agent rebuilt or moved since, is let go without ending the pause.
- **Fixed in:** `v2.204.0` (HB-1709).
- **Code:** `src/orchestrator/lifecycle/power.ts` — `startStopped`; `src/orchestrator/usage/budgets.ts` — `recordOwnerStart`, `settleOwnerStarts`, `startedOverCutOffPause`, `runBudgets`

### An agent its budget paused starts after the budget was lowered again

- **Symptom:** You raise a budget that had paused an agent, then lower it (or another budget pauses it) a moment later. The agent starts anyway and runs over its budget until the next pass stops it.
- **Check:** In Activity, the budget's resume follows your second change; the start took a while (limits put on its container, an image check, or a rebuild it owed).
- **Cause:** The budget's resume asked Start, and Start checked only for a budget stop under way, not whether the pause it was ending was still the one in force.
- **Fix:** Stop the agent if it should stay stopped; the next budget pass pauses it again anyway. On a release containing the fix, Start checks the resume against the pause and the budgets as they are, under the write lock, right before it starts the runtime or queues its rebuild.
- **Fixed in:** `v2.204.0` (HB-1709).
- **Code:** `src/orchestrator/usage/budgets.ts` — `resumeStillAuthorized`, `runBudgets`; `src/orchestrator/lifecycle/power.ts` — `startStopped`

### An agent its budget paused runs though its budget was lowered while it was starting

- **Symptom:** You raise a budget that had paused an agent, and lower it again (or another budget pauses it) while the agent is still starting. The agent runs, over its budget, until the next budget pass stops it, about a minute and a half later.
- **Check:** In Activity, the budget's resume comes before your second change, and the agent's start took a few seconds or more (a runner, limits put on its container, an image check).
- **Cause:** The budget's resume was checked against the pause and the budgets right before the container was asked to start, not once it had started; a change in between was not seen until the next pass.
- **Fix:** Stop the agent if it should stay stopped; the next pass pauses it again anyway. On a release containing the fix, the start is checked again under the write lock once the container is up: a resume no longer in force stops the container again (`budget.resume_called_off`), and the pause stays. A container that will not stop is left running and marked so, for the next pass to stop.
- **Fixed in:** `v2.205.0` (HB-1717).
- **Code:** `src/orchestrator/lifecycle/power.ts` — `startStopped`; `src/orchestrator/usage/budgets.ts` — `resumeStillAuthorized`

### A rebuild a budget's resume queued runs though the budget was lowered before its turn

- **Symptom:** A budget's resume of an agent that owed a rebuild queues the rebuild; you lower the budget (or another pauses the agent) while the rebuild waits for a free slot. The rebuilt agent starts and runs until the next budget pass stops it.
- **Check:** In Activity, the rebuild ran after your change; other rebuilds were running, so it waited its turn.
- **Cause:** The resume was checked when the rebuild was queued; at its turn, the queue looked only for a budget stop under way.
- **Fix:** Stop the agent if it should stay stopped. On a release containing the fix, the queue checks the resume again under the write lock when the rebuild's turn comes: one no longer in force is skipped (`rebuild.skipped`, "its budget pause is in force again"), the agent stays stopped, and the rebuild it owes waits for its next start. A budget lowered during the rebuild itself is the next entry.
- **Fixed in:** `v2.205.0` (HB-1717).
- **Code:** `src/orchestrator/lifecycle/rebuildQueue.ts` — `createRebuildQueue`; `src/orchestrator/lifecycle/power.ts` — `startStopped`

### A rebuild a budget's resume queued runs though the budget was lowered while it rebuilt

- **Symptom:** A budget's resume of an agent that owed a rebuild queues the rebuild, and its turn comes. You lower the budget (or another budget pauses the agent) while the rebuild runs, which takes about a minute. The rebuilt agent runs, over its budget, until the next budget pass stops it.
- **Check:** In Activity, your change falls between the rebuild's start and its end, and the agent is running after it.
- **Cause:** The resume was checked when the rebuild was queued and again when its turn came. Nothing checked it once the rebuild was under way, so the rebuild's end set the agent running.
- **Fix:** Stop the agent if it should stay stopped; the next budget pass pauses it again anyway. On a release containing the fix, the rebuild's end checks the resume again, in the same write that would mark it running. If the resume is no longer in force, the new container is stopped again: Activity shows `budget.resume_called_off` ("as its rebuild ended"), the rebuild's operation says "Rebuilt, and stopped again", and the pause stays. A container that will not stop is left running and marked so, for the next pass to stop. A restart during the rebuild is judged at the boot, for a rebuild a budget's resume asked for (an owner's Rebuild of a paused agent ends running, as it would have without the restart, and the next budget pass pauses it again). If the new container was answering, the rest of the rebuild runs again, and the agent is stopped again when a pause of it is open and its budget is reached. If its container was already stopped (the restart came while it was being stopped again), it stays stopped, with the pause open, and is rebuilt at its next start; before, it was marked failed ("tap Retry"). Not covered: a restart before the new container's gateway answered still leaves it failed ("tap Retry"), as any rebuild cut off then; a Retry runs it until the next budget pass stops it.
- **Fixed in:** `v2.205.0` (HB-1763).
- **Code:** `src/orchestrator/provisioning/rebuild.ts` — `rebuildAgentInner`, `finishInterruptedRebuild`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `createRebuildQueue`; `src/orchestrator/lifecycle/operationsResume.ts` — `resumeBackground`; `src/orchestrator/usage/budgets.ts` — `resumeStillAuthorized`, `pausedOverRebuild`

### For a minute and a half after a restart, no budget stops an agent whose Start the restart cut off

- **Symptom:** Hatchabot restarted while you were starting an agent its budget had paused. Until the first budget pass after the restart (about 90 seconds), no budget stops that agent, even if the Start never got its container up.
- **Check:** In Activity, `budget.started_by_hand` with `afterRestart` (or the Start let go) comes with the first budget pass, not at the restart.
- **Cause:** The Start kept across the restart (the `owner-start` hold) was settled only by the first budget pass, and it holds off every budget's stop of that agent while it is unsettled.
- **Fix:** Wait for the first pass. On a release containing the fix, the restart settles it after its first look at the containers and before it takes up the operations it cut off, waiting a few seconds at most on each machine's answer; one whose machine does not answer by then is kept for the passes, as before. A Start it finds took has what follows a start run, once.
- **Fixed in:** `v2.205.0` (HB-1717).
- **Code:** `src/orchestrator/lifecycle/bootRecovery.ts` — `resumeBootOperations`; `src/orchestrator/usage/budgets.ts` — `settleOwnerStarts`; `src/orchestrator/usage/monthlyBudgets.ts` — `createMonthlyBudgets`

### A model you chose goes back to the budget's cheaper model, or the budget's switch puts back an older model over your choice

- **Symptom:** You choose a model for an agent whose budget had it on a cheaper model, and the budget later switches it again, or a raise or the 1st puts back the model the budget had replaced instead of the one you chose. It happens most when the model you chose is the same as the one it already had (the budget's cheaper model, or its own model the budget had just put back for a pause).
- **Check:** In Activity, your model change comes between a budget's model change and a budget pass; on the Usage tab, the cheaper-model switch is still open after your choice.
- **Cause:** Hatchabot counted model choices in memory, per process, and compared model names: a choice of the same model, or one saved through another connection, looked like no choice at all. Choosing the switch's own cheaper model by hand left the switch open with its old original.
- **Fix:** Choose the model again after the budget pass. On a release containing the fix, a model chosen by hand (on its page, or through the model route) closes the budget's open switch as yours in the same write, the same model included, and every model write carries a revision kept in the database (`agents.model_revision`), which the budget's reapply checks first. A model written while the budget's stop was under way that is not yours (a class's model, even the same one, or a pin dropped by a source change) is judged again by the next pass, as before.
- **Fixed in:** `v2.204.0` (HB-1709).
- **Code:** `src/store/store.ts` — `modelGeneration`, `setAgentModel`; `src/orchestrator/usage/budgets.ts` — `ownCheaperSwitches`, `recordCutOffPauses`; `src/orchestrator/usage/monthlyBudgets.ts` — `reapplyCheaper`; `src/api/agents/modelRoutes.ts`; `src/orchestrator/lifecycle/agentEdits.ts`

### Saving a budget's amount puts its action back to an older one

- **Symptom:** You change only the amount of an agent's (or this Hatchabot's) monthly budget, and its action (Warn, Pause, Cheaper model) goes back to what it was a moment before, though you or someone else had just changed it.
- **Check:** Two saves of the same budget landed within a moment of each other (two tabs, the app and the manager, or a proposal accepted).
- **Cause:** The amount-only save read the stored action before it wrote, outside the write, so an action saved in between was written over.
- **Fix:** Set the action again. On a release containing the fix, the save reads the stored action, checks it and writes the budget with its record among the token actions (`tokenActions`) under one write lock.
- **Fixed in:** `v2.204.0` (HB-1709).
- **Code:** `src/orchestrator/usage/monthlyBudgets.ts` — `setAgentBudget`, `setMachineBudget`; `src/api/usage/usageRoutes.ts`

### A budget goes back to its old amount, and may stop the agent, after "At the limit" was changed on another page

- **Check:** The budget was raised (or lowered) on one page, a phone for example, while the budgets were open on another one. On that other page only what happens at the limit was changed afterwards, and saved. The answer named the older amount; an agent that had already used more than it was paused, or moved to a cheaper model, at once.
- **Cause:** Save sent the whole row, so the amount went along as it was when the row was drawn. "Raise it" and "Set it to warn" under Recommended sent both in the same way.
- **Fix:** Upgrade: only what was changed is sent, and the rest stays as it is now. Two changes add up: an amount lowered on one page and "pause it" chosen on another give the lower amount with the pause, as the answer says, and an agent already past it is paused at once. Until then, set the amount again, and close and open the budgets on the other page before changing them there.
- **Fixed in:** `v2.212.0` (HB-2206).
- **Code:** `web/app/spend.js` — `saveBudget`, `bgChanged`; `src/orchestrator/usage/monthlyBudgets.ts` — `setAgentBudget`, `setMachineBudget`; `src/orchestrator/usage/recommendations.ts` — `budgetItems`

### A running agent shows as paused by this Hatchabot's budget
- **Symptom:** a running agent's Alerts say it is "paused by this Hatchabot's monthly budget — it starts again on the 1st".
- **Check:** the machine budget's at-limit action is "move to a cheaper model", and the agent is running.
- **Cause:** the tile counted every machine-budget row of the month as a pause.
- **Fix:** nothing is needed: the agent is running, on the cheaper model. After upgrading the tile no longer says paused.
- **Fixed in:** `v2.191.0` (HB-1315).
- **Code:** `src/orchestrator/lifecycle/agentList.ts` — `createAgentList`

### A budget's cheaper model stays after a restart, but the agent runs its own
- **Symptom:** after a restart, the agent's page shows the budget's cheaper model while the agent still runs its own, and the budget does not try again that month.
- **Check:** the agent's timeline shows `model.after_restart` refused or failed, and the agent's model is the open budget pause's cheaper model.
- **Cause:** the restart's write of the cheaper model was refused, and the switch stayed on the record.
- **Fix:** before upgrading, set the agent's model by hand; after upgrading the switch is undone, the timeline says `the runtime did not take <model> when Hatchabot restarted`, and the budget's next pass tries again.
- **Fixed in:** `v2.191.0` (HB-1404).
- **Code:** `src/orchestrator/usage/monthlyBudgets.ts` — `cheaperRefused`; `src/orchestrator/lifecycle/modelRuntime.ts` — `serveOwed`

### Practice ran though this Hatchabot's budget was used up, just before its agents were paused
- **Symptom:** with this Hatchabot's budget set to pause, a skill's Practice still ran, and spent, in the minutes between the budget reaching 100% and its agents being paused; from v2.193.0 Practice answers `This Hatchabot has reached its budget for <Month>, and Practice spends from the same budget. It can practise again once the budget is raised or the pause ends on <Next month> 1.`
- **Check:** Usage → Budgets: this Hatchabot's budget is at 100% and set to pause, and the agent is not shown as paused yet (a pause waits up to 20 minutes for a quiet moment).
- **Cause:** Practice was refused while a pause was open, or once the agent's own pause budget was reached; the machine's budget counted only once its pause was made.
- **Fix:** upgrade. Then raise the budget or wait for the 1st; an agent started by hand after its pause runs on, and may practise, until the 1st.
- **Fixed in:** `v2.193.0` (HB-1248).
- **Code:** `src/orchestrator/usage/budgets.ts` — `pauseDue`; `src/orchestrator/usage/practiceUsage.ts` — `practicePausedLine`

### The quality guard's card names a model as `anthropic/…` but switches to it without the prefix
- **Symptom:** a "↩ Switch "<agent>" back to anthropic/claude-…" card in Alerts, or its message on the chat, while confirming it sets the model as `claude-…`.
- **Check:** the source's model menu (Settings → AI) lists the model without the `anthropic/` prefix, and the agent's model history records the old one with it.
- **Cause:** the card named the old model as the history recorded it, while its action used the spelling the source offers; the two are one model.
- **Fix:** nothing to do: confirming it switches to the right model. From v2.193.0 the card and its message use the source's spelling.
- **Fixed in:** `v2.193.0` (HB-1273).
- **Code:** `src/orchestrator/usage/modelLedger.ts` — `guardCardText`, `fileGuardProposals`

### A model change judged worse never got its switch-back card
- **Symptom:** the model ledger (GET `/v1/model-changes`, or ask your Hatchabot agent for the agent's model changes) shows a change with the verdict "worse" in the last week, but no "↩ Switch … back to …" card ever came under Alerts or on the chat.
- **Check:** the agent still runs the model it was moved to, its source still offers the old one, and no other model card waits for it; the change's verdict is less than a week old.
- **Cause:** before v2.191.0 the quality guard marked the change as handled and then wrote its card in a second write; Hatchabot stopping between the two left it marked with no card, and no later pass filed one.
- **Fix:** upgrade: at its next start Hatchabot lets go of such a mark where the card cannot have been cleared away (a verdict under a week old), and the next usage pass files the card. An older one can't be told from a card answered and cleared after its week: switch the model back by hand if you want it.
- **Fixed in:** `v2.193.0` (HB-1178).
- **Code:** `src/store/modelLedgerStore.ts` — `claimModelChangeGuard`; `src/orchestrator/usage/modelLedger.ts` — `fileGuardProposals`

### A switch-back card came though another model card was waiting or the agent had moved on, a verdict changed by itself, or a card's switch is in the ledger twice
- **Symptom:** with a second Hatchabot process on the same data (or a script writing to its database), one of: the quality guard's "↩ Switch … back to …" card arrived beside another model card for the same agent, or for an agent already moved to another model; a change's verdict in the model ledger (GET `/v1/model-changes`) changed from one pass to the next with nothing new; a confirmed set_model card's switch shows twice, once `via: proposal` and once `via: backfill`.
- **Check:** two processes ran at the moment (two services on one data folder, or a start while another was running); with one Hatchabot process every one of these steps runs with nothing between its look and its write, so with one process this is not the problem.
- **Cause:** each was a look and then a write: the guard looked at the agent's model and the cards waiting before its claim's transaction; an evaluation wrote its verdict whatever another evaluator had written since its read; the start-up backfill's "already recorded" look came before its insert (HB-1715).
- **Fix:** upgrade. Cancel the extra card; the verdict now stands as the first evaluator wrote it. Since the fix the guard's looks run in its claim's transaction under the writer lock, a verdict is written only while the change is as it was read (its verdict, and the agent's next change), and the backfill looks for a recording of the card in its insert's own statement. A duplicate row already written stays; it is pruned with the rest after about 13 months.
- **Fixed in:** `v2.205.0` (HB-1715)
- **Code:** `src/orchestrator/usage/modelLedger.ts` — `fileGuardProposals`, `evaluateModelChanges`, `backfillModelLedger`; `src/store/modelLedgerStore.ts` — `setModelChangeOutcome`, `addModelChange`

### The usage trend's total tokens jump on the days Usage was opened
- **Symptom:** the usage trend's day points (GET `/v1/usage/history`, `totalTokens`) are higher on the days someone opened Usage than on the days between, by about what the agents' skill Practice runs ever spent; each day's own use (`delta`) is right.
- **Check:** an agent with practice runs (its Usage page says "N practice runs"); the jumps are on the days the fleet's Usage was read.
- **Cause:** since v2.191.0 the fleet's reading counts practice, and it wrote that total into the day's point, while the usage pass writes the agents' counters alone; the day keeps the larger of the two.
- **Fix:** nothing to do: each day's own use is right. From v2.193.0 the day's point keeps the counters' total; points already written stay as they are.
- **Fixed in:** `v2.193.0` (HB-1271).
- **Code:** `src/orchestrator/usage/usageReadings.ts` — `computeFleetUsage`; `src/orchestrator/usage/fleetUsage.ts` — `snapshotDailyUsage`

### A context cap set while a source switch waits names no model
- **Symptom:** an agent saved onto a new AI source, not rebuilt yet, whose old source was deleted since: setting its context cap is accepted, but the token ledger's entry names no model, its Conversations row shows its model as `(unknown)`, and the cap is never written; from v2.193.0, when nothing of the old source is kept, the cap is refused: `Hatchabot can't tell which model its container runs (the AI source it was built with is gone): set a cap after its next rebuild.`
- **Check:** the agent's page says its new source waits for a rebuild, and the source it ran on is no longer in Settings → AI.
- **Cause:** the cap is judged by the source the container runs while a switch waits (HB-1170), and a deleted source was no longer found.
- **Fix:** rebuild the agent onto its new source, then set the cap. From v2.193.0 the cap is judged by the deleted source's record (its vendor and the model the container was built with).
- **Fixed in:** `v2.193.0` (HB-1344).
- **Code:** `src/orchestrator/usage/tokenHealth.ts` — `runningModelOf`; `src/orchestrator/memory/tokenSteward.ts` — `setContextCap`; `src/orchestrator/memory/compaction.ts` — `cappedModelOf`

### Mid-switch, the model scorecard and Recommended bill an agent by the source it is moving to
- **Symptom:** an agent saved onto a new AI source and not rebuilt yet: the model scorecard (GET `/v1/model-scorecard`, what your Hatchabot agent reads to choose models) names the new source, its billing and its default model over figures the old one ran, and Recommended may offer "… could use a cheaper model" priced that way; the Conversations row (token health) names the old one.
- **Check:** the agent's page says its new source waits for a rebuild.
- **Cause:** the token health row and the context cap judge by the source the container runs (HB-1170); the scorecard still went by the source chosen.
- **Fix:** rebuild the agent onto its new source, or ignore that item until then. From v2.193.0 the scorecard row is the source and model the container runs, and Recommended offers no cheaper model until the rebuild.
- **Fixed in:** `v2.193.0` (HB-1343).
- **Code:** `src/orchestrator/usage/modelScorecard.ts` — `buildScorecard`; `src/orchestrator/usage/recommendations.ts` — `cheaperItems`; `src/orchestrator/usage/tokenHealth.ts` — `runningModelOf`

### After a move off a Claude plan, the agent's earlier plan use counts as API spend
- **Symptom:** an agent moved from a Claude plan to an API key or a local model: Usage's "At API prices" puts what it used on the plan before the move under API spend, and its spend chart's "* Claude plan use priced at API rates" note or plan share is gone or smaller than it was.
- **Check:** the agent's source changed within the chart's window, and the hours before the change are the ones counted as API.
- **Cause:** the window's billing and the chart's plan share took each agent's spend as its current source's, whatever source it ran on at the time.
- **Fix:** nothing to do: the dollar figures were right, only plan against API was not. From v2.193.0 each hour is billed by the source it ran on, and the changes of source are kept 31 days, as long as a month's chart covers.
- **Fixed in:** `v2.193.0` (HB-1180).
- **Code:** `src/orchestrator/usage/agentCosts.ts` — `sourceTimeline`, `windowPricing`, `spendSeries`; `src/store/usageStore.ts` — `pruneSourceUsage`

### Settings → AI counts fewer requests than Usage for an agent that practises
- **Symptom:** an agent that runs skill Practice: its source's request counts in Settings → AI (the hour, 5 hours, day and week, and its top agents) are lower than its Usage periods' request counts, while the tokens beside them agree; the model scorecard's calls and month leave its practice out.
- **Check:** the agent's Usage page says "N practice runs"; the gap is about the practice calls.
- **Cause:** those counts were read from the agent's log alone, which does not hold a practice run's calls (their tokens were counted from Hatchabot's own record of the run).
- **Fix:** nothing to do. From v2.193.0 practice calls are in those counts and in the scorecard's calls, tokens and month. A practice call is not taken as a sign the source answered, and the calls its source refused are counted as refused requests (never as the source being rate-limited); the scorecard keeps them apart from its own turns.
- **Fixed in:** `v2.193.0` (HB-1270).
- **Code:** `src/orchestrator/usage/sourceUsage.ts` — `summarizeSourceUsage`; `src/orchestrator/usage/modelScorecard.ts` — `buildScorecard`, `scoreAgent`

### A budget-paused agent is said to be "stopped by hand", or "Hatchabot tries again", while a new month's budget holds it
- **Symptom:** an agent a budget paused last month, still not started, is shown in the new month as "stopped by hand: it stays stopped until you start it", and its own budget's line says "Its budget's pause ended on … Hatchabot tries again each pass", while this Hatchabot's budget for the new month is already used up (the message said "it was already stopped, so it stays stopped"). Or: an agent's own budget was removed after it paused the agent (that month or later), the start Hatchabot then owed it failed, and its tile gives no reason at all for being stopped.
- **Check:** the agent's Usage → Budgets shows the earlier month's pause still open, and this Hatchabot's (or its own) budget is at 100% this month; or the agent has no budget now, is stopped, and its events show the budget's stop and no start since.
- **Cause:** the new month's pause took the agent's stopped state for its owner's doing, and the ended pause's line did not know another budget held it; a removed budget's tile had no line for its pause at all.
- **Fix:** nothing is lost: Hatchabot starts it once the budget that holds it allows (the 1st, a raise, or the budget removed), or start it yourself. From v2.193.0 the new month's pause is recorded as the budget's and its tile says this Hatchabot's budget holds it, and a pause whose own budget was removed says so on the tile: `Its budget was removed, which ended its pause, but it could not be started yet: …` (or, for one from an earlier month, `Its budget's pause ended on <Month> 1, …`). Still not shown: an earlier month's move to a cheaper model whose own model could not be put back; and a budget raised (not removed) in the month it paused the agent, whose start then failed, still reads "its monthly budget is used up".
- **Fixed in:** `v2.193.0` (HB-1316).
- **Code:** `src/orchestrator/usage/budgets.ts` — `endedPauseOwed`, `endedPauseLine`, `runBudgets`; `src/orchestrator/lifecycle/agentList.ts`

### An agent you started right after Hatchabot restarted is stopped again by its budget
- **Symptom:** an agent its budget stopped moments before Hatchabot restarted; you start it, and within about ten minutes the budget stops it again, though Start after a budget pause should leave it running until the 1st.
- **Check:** the agent's events show its budget's stop just before a restart, and no "paused by its budget" record until after your Start.
- **Cause:** the restart came between the budget's stop and its record of the pause; your Start found no pause to take over, so the next pass made one.
- **Fix:** start it again: the pause is recorded then, and a Start over it holds until the 1st. From v2.193.0 a Start over such a stop is recorded as taking over its pause.
- **Fixed in:** `v2.193.0` (HB-1406).
- **Code:** `src/orchestrator/usage/budgets.ts` — `startedOverCutOffPause`, `recordOwnerStart` (in `src/orchestrator/lifecycle/power.ts` until HB-1709)

### A budget pause cut off by a restart reads as a stop by hand when the agent's machine was not answering
- **Symptom:** an agent its budget stopped just before Hatchabot restarted, on a machine that did not answer for a while after: it stays stopped on the 1st, or after the budget is raised, as if stopped by hand.
- **Check:** Hatchabot restarted close to when the agent's budget ran out, and its machine (a runner) was down or asleep after the restart.
- **Cause:** the next budget pass tried its own stop, which failed on the silent machine, and in failing let go of the earlier stop's mark; the stop found later had nothing saying it was the budget's.
- **Fix:** start it by hand. From v2.193.0 the pass keeps the earlier stop's mark when its own stop fails.
- **Fixed in:** `v2.193.0` (HB-1416).
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`, `recordCutOffPauses`

### After a restart, an agent's monthly budget says it is on a cheaper model, but it runs its own; or a model you chose went back
- **Symptom:** an agent's tile says "Over its $X budget for <month>: on <cheaper model> until <date> — raise the budget to switch back now", while it still runs (and spends on) its own model; its page shows the cheaper model as waiting. Or, just after Hatchabot started, a model you chose for an agent on its page went back to what it was.
- **Check:** Hatchabot restarted while a budget pass was moving the agent to or back to a cheaper model, and the agent's runtime then refused that model, or a source switch made before the budget's was waiting for its rebuild: its timeline shows `model.after_restart` with `refused`, `failed` or `rebuild` at the start. (A source you switched it to after the budget's switch, which offers the cheaper model, is not this: the model and the budget's switch stand, and its rebuild puts the model on.) For a choice that went back: several agents had a budget's model change waiting at the restart, and you chose the model while the start was still working through them.
- **Cause:** the next start undoes a budget's switch its runtime refused, but not the cheaper model put back after a pause that did not happen, nor one answered "rebuild" on the source the budget's switch was made on; it read whether a model had been chosen since only when that agent's turn came, so a choice made before that was undone; and the undoing could drop a switch another budget had made that month.
- **Fix:** before upgrading, choose the agent's model on its page (or raise the budget, then lower it again). After upgrading, these are undone as a budget pass undoes them, a model chosen after Hatchabot started is kept, and only the budget's own switch is dropped.
- **Fixed in:** `v2.193.0` (HB-1444).
- **Code:** `src/orchestrator/lifecycle/modelRuntime.ts` — `applyOwed`, `serveOwed`; `src/orchestrator/usage/monthlyBudgets.ts` — `cheaperRefused`, `reapplyCheaper`, `downgrade`; `src/orchestrator/usage/budgets.ts` — `runBudgets`; `src/store/budgetStore.ts` — `dropCheaperPause`

### A refused cheaper-model switch overwrites a newer model during recovery

- **Symptom:** A model you chose just after a restart goes back to its old value. This can happen even when you chose the same cheaper model as the budget.
- **Check:** Look for a refused model change in Activity around the restart. Compare its time with the model change you saved and check which model the agent now shows. An open switch from another budget can also show a different model from the one on the agent.
- **Cause:** Recovery could act on the old switch after a newer request finished applying. Once both requests had been cleared, the model name alone could not identify whose choice had been refused.
- **Fix:** If the model has already reverted, select the intended model again. A release containing the fix keeps the budget request until it settles the refusal. Recovery checks its identity before restoring a model or removing the switch.
- **Fixed in:** `v2.204.0` (HB-1705).
- **Code:** `src/orchestrator/lifecycle/modelRuntime.ts` — `serveOwed`; `src/orchestrator/usage/monthlyBudgets.ts` — `settleRefused`, `cheaperRefused`; `src/store/budgetStore.ts` — `dropCheaperPause`

### An agent's budget limit box goes back to its old value after a save
- **Symptom:** on an agent's Usage tab, saving its alert step and then its monthly limit quickly, the limit box shows the old limit again, though the save said it worked.
- **Check:** close and open the agent's sheet: the limit shown then is the one saved.
- **Cause:** each save reads the budgets again, and the reads were not numbered: the first one, landing last, drew the old limit over the new.
- **Fix:** upgrade: only the newest read is drawn, and every box saved shows what the server keeps. Before upgrading, open the sheet again to see the limit saved.
- **Fixed in:** `v2.193.0` (HB-1308).
- **Code:** `web/app/spend.js` — `v2LoadBudgetRow`

### A class moved an agent to another AI source while its budget had it on a cheaper model, and it ran over its budget on the new source until the 1st
- **Symptom:** an agent whose budget is set to *cheaper model* at the limit runs on its class's model, past 100% of its budget, and its Usage says "(you took over after its budget acted: left alone until the 1st)" though nobody changed its model by hand.
- **Check:** this month the agent's budget moved it to a cheaper model, and then an edit of its class moved it to another AI source and off the cheaper model (to the class's own model, or to a source without the cheaper one); Settings → AI → Budgets shows the agent's budget past 100%, set to *cheaper model* at the limit.
- **Cause:** the class wrote the new source's model over the cheaper one, and the next budget check took that model for one its owner chose: it ended the switch as the owner's taking over and left the agent alone until the 1st. A class with only a source also dropped the model the owner had chosen for the source's default, for good.
- **Fix:** before upgrading, set the agent's model to the new source's cheapest model by hand, or raise its budget. After upgrading, a class that moves the agent to another source ends the switch as the class's doing, and its Usage says "its class moved it to another AI source, which ended its budget's cheaper model: its budget's first check after it is rebuilt there moves it to that source's cheapest model, if one costs less". After the rebuild, the next budget check (within 10 minutes) moves it down, or says "it is already on the cheapest model it can run there". The class's model (with a class of only a source, the model you chose, if that source offers it and can run it) comes back on the 1st or when the budget is raised. A model set by hand after the class's move wins for the rest of the month. A class whose model is the cheaper one keeps it, and its line says only that it is over, on its class's model. The second switch, after the rebuild, is not told by message: its Usage line says it, and so do the Alerts unless you cleared the budget's earlier line.
- **Fixed in:** `v2.193.0`
- **Code:** `src/orchestrator/lifecycle/classChanges.ts` — `applyClassToAgent`, `checkClassFor`; `src/orchestrator/usage/budgets.ts` — `runBudgets`, `budgetLine`, `CLASS_SOURCE`, `CLASS_SOURCE_CHEAPEST`, `ownModelOverClass`

### An agent runs on a cheaper model and its tile does not say why
- **Symptom:** an agent answers on a cheaper model (for example claude-haiku-4-5) though its own budget is not reached and nobody changed its model; nothing under Alerts on its tile says so.
- **Check:** Settings → AI → Budgets shows this Hatchabot's monthly budget (the whole machine's) past 100%, set to *cheaper model* at the limit.
- **Cause:** before v2.193.0 a move by the machine's budget was said only by that budget's line on the Hatchabot agent's tile; the agent's own tile said nothing, and its owner, if not the machine's owner, saw it nowhere.
- **Fix:** before upgrading, look in Settings → AI → Budgets; the machine's owner raises that budget to switch the agent back now, or it switches back on the 1st. After upgrading, the agent's tile says so under Alerts, to its owner: "On claude-haiku-4-5 until December 1: this Hatchabot's monthly budget moved it — raise that budget to switch back now" ("ask the machine's owner" to an owner who is not the machine's).
- **Fixed in:** `v2.193.0`
- **Code:** `src/orchestrator/lifecycle/agentList.ts` — `view` (`budgetCheaper`); `web/app/operations.js` — `agentAttention`

### Every agent paused for this Hatchabot's budget, and most of it is one agent's

- **Symptom:** the whole machine's budget paused every agent but the Hatchabot agent (or moved them to a cheaper model), and the month's spend is far above the household's usual month. One agent holds most of it.
- **Check:** the 100% message, and the machine's line on the Hatchabot agent's tile (Alerts) and its card in Usage → Recommended, which only the machine's owner sees. With the fix the message says "Most of it ($… of $…) is one agent's: "<agent>"" and the line "Most of it ($…) is one agent's: "<agent>"", with "(owned by <account>)" when it is another account's. Without the fix, compare by account: each account's 💵 Budgets (`GET /v1/budgets`) lists only that account's own agents, not deleted or archived ones, so each owner looks at theirs, or at their Usage page. The agent's owner then looks at it on the Usage page and in its Activity, where a skill practice run is `skills.practiced` with its `tokens`.
- **Cause:** Hatchabot reads every figure it prices from the agent's own container: its transcripts, and what a skill practice run reports. The agent can write there, so a web page or a message it read can get it to write a false figure, and a bug can too. The machine's budget judges the household's plain total, so one agent's figures can reach it. This is an accepted risk until Hatchabot can see spend outside the agent's container. The message is how you find it.
- **Fix:** set the machine's budget to warn, or raise it (Settings → AI → 💵 Budgets, the row for the whole machine, or the Recommended card's "Set it to warn"). The pass that runs when you save starts every agent only this budget paused, and puts back every model only it moved, whoever owns the agent. An agent whose own budget also holds it stays as that budget says. A start that does not take is tried again each pass, every ten minutes. Then the agent's owner looks at it (only they can open its Usage and Activity, or stop or rebuild it), and stops or rebuilds it if something it read made it write the figures; when it is another account's, the message says to ask that account. Its figures stay in this month's total until the 1st, even if it is deleted or archived. Warn stays until you set it back (nothing does on the 1st, and a "cheaper model" setting it replaced is not kept), so on the 1st set it back to pause, or to cheaper model if that is what it was; the message, the line and the card say which.
  - **With the fix:** the 100% message, the Hatchabot agent's tile and the Recommended card name an agent with more than half of the month's spend, its account when it is not the reader's, and one deleted or archived since, and say how to undo the pause, and to set warn back on the 1st. The machine's card says that, left as it is, the agents it paused stay paused until the 1st (or run on a cheaper model), where it said it keeps working. The 80% message is unchanged. The agents' Activity says "started again: its budget was raised, or no longer pauses it".
  - **Practice's figures:** a practice run that reported only its total (its transcript held no call) is booked with no call count, so a count of one it claims never prices it as one long call, nor counts as a request (HB-2015). Two rows a run gives for one model are booked as one, so the tokens Practice counts and the run it stores agree (HB-2027), at no more than the rows cost alone: rows that add up to one call over the long-prompt line, none long alone, are booked at the base rate.
- **Fixed in:** `v2.211.0` (HB-2025)
- **Code:** `src/orchestrator/usage/budgets.ts` — `machineMostly`, `mostlyWords`, `budgetMessage`, `budgetLine`, `runBudgets`; `src/orchestrator/usage/monthlyBudgets.ts` — `machineBudgetView`; `src/orchestrator/usage/recommendations.ts` — `budgetItems`; `src/orchestrator/health/eventLabels.ts` — `budget.resumed`; `src/orchestrator/skills/skillTrials.ts` — `spentOf`, `oneRowAModel`; `src/store/usageStore.ts` — `longTokens`

### An agent moved or restored on another machine runs on its dearer model, though its budget here had it on a cheaper one
- **Symptom:** after a move to another Hatchabot, or a download restored elsewhere, the agent runs on the model you chose (for example claude-opus-4-8), not the cheaper one its monthly budget here had switched it to, and spends past what its budget here allowed.
- **Check:** before the move or download, its budget here (its own or this Hatchabot's) was past 100%, set to *cheaper model* at the limit; the other machine has no budget for it.
- **Cause:** budgets do not travel: the file carries the model you chose, never the budget's cheaper one (since v2.191.0), and nothing on the other machine holds it to a budget until one is set there. Until v2.193.0 nothing said so.
- **Fix:** set a budget for it on the other machine (its Usage tab → Spending), or set its model there by hand. Since v2.193.0 the download's and the move's confirmation, and `hatchabot download` and `hatchabot rehost`, say "Its budget had switched it to …; on the other machine it runs on your own model (…) if the AI source there offers it, else its default, until you set a budget on that machine." (with no model of its own: "… it runs on the default model of its AI source there until you set a budget on that machine").
- **Fixed in:** `v2.193.0` (said; the switch itself still does not travel)
- **Code:** `src/orchestrator/lifecycle/agentList.ts` — `view` (`budgetSwitch`); `web/app/moves.js` — `budgetSwitchLostOnExport`, `rehostAgent`; `web/app/templates.js` — `downloadAgent`; `src/cli.ts` — `budgetSwitchNote`

### `hatchabot usage` shows an agent's lifetime cost as included (or local) though it ran on an API key before, or the other way round
- **Symptom:** the lifetime table of `hatchabot usage` (or the "in all" of an agent's Usage) bills all of an agent's tokens to the source it runs now: "incl." or "local" for an agent that spent on an API key before its switch, or an API cost for one that was on a plan.
- **Check:** the agent's AI source was changed at some point, here or on another Hatchabot before it was moved or restored here; since v2.193.0 its row is marked `*` when the change was here ("its total includes time on an earlier AI source"), and its Usage line says "by the source it runs now, though its total includes time on an earlier AI source".
- **Cause:** lifetime totals are read from the agent's transcripts, which do not say which source each call ran on, and are billed by the source its container runs now; the history to split them is not kept.
- **Fix:** read the lifetime figures as the current source's estimate. For what each source took, use Usage's day, week and month views, which file each reading under the source it was taken on. Since v2.193.0 the lifetime figures say they are billed by the source each agent runs now, and mark those that include time on an earlier one here (an agent moved or restored from another Hatchabot is not marked for its time there).
- **Fixed in:** `v2.193.0` (said and marked; the numbers are unchanged)
- **Code:** `src/orchestrator/usage/usageReadings.ts` — `computeFleetUsage`, `ranOnAnEarlierSource`; `src/api/usage/usageRoutes.ts` — `'/v1/agents/:id/usage'`; `src/cli.ts` — `fmtFleetUsage`; `web/app/spend.js` — `billingLine`, `billedNow`

### A model set by hand early in the month is switched to a cheaper one by its budget
- **Symptom:** in the first days of a month, a model you chose by hand for an agent whose cheaper-model budget is already reached is moved to the cheapest model by the next budget check, though a choice made by hand is meant to stand until the 1st.
- **Check:** last month the budget had moved it to a cheaper model, and its class then moved it to another AI source, which ended that switch this month; you chose its model after that.
- **Cause:** the retag that marks such a switch as overruled by its owner read only this month's record, and the switch it should have marked was last month's.
- **Fix:** choose its model again after upgrading. From v2.193.0 a model chosen by hand then stands for the rest of the month.
- **Fixed in:** `v2.193.0` (HB-1552).
- **Code:** `src/orchestrator/usage/budgets.ts` — `ownModelOverClass`, `runBudgets`

### After the 1st, an agent still runs on its budget's cheaper model and nothing says why
- **Symptom:** a new month has begun, the agent still runs on the cheaper model its monthly budget moved it to, and neither its tile, Alerts nor Usage → Budgets says so (before v2.193.0).
- **Check:** in its Setup log or timeline, Hatchabot tried to put its own model back on the 1st and its runtime refused (the agent was asleep, its machine was off, or its gateway was restarting).
- **Cause:** each pass tries again, but every view read only this month's switch, and the switch was last month's.
- **Fix:** choose its model now, or wait for a pass to put it back. From v2.193.0 its tile and Alerts say "Its budget's cheaper model ended on <Month> 1, but its own model could not be put back yet: Hatchabot tries again each pass, or choose its model now" (for this Hatchabot's budget: "This Hatchabot's budget's cheaper model ended…"), and its budget's row no longer says "until" the next 1st.
- **Fixed in:** `v2.193.0` (HB-1496).
- **Code:** `src/orchestrator/usage/budgets.ts` — `endedSwitchOwed`, `endedSwitchLine`, `cheaperDue`, `budgetView`, `budgetLine`; `src/orchestrator/lifecycle/agentList.ts`; `web/app/spend.js` — `bgState`; `web/app/operations.js`

### "Paused — its monthly budget is used up" after the budget was raised
- **Symptom:** you raised an agent's budget past what it spent this month (or set it to warn or to a cheaper model) and it stays stopped, its tile still reading "Paused — its monthly budget is used up" (or "Paused — this Hatchabot's monthly budget is used up").
- **Check:** the start the budget change owed it failed (its machine did not answer, or it was busy); Usage → Budgets shows its spend under the new amount.
- **Cause:** only a removed budget was taken as ending this month's pause; a raised or changed one was still shown as pausing it, though each pass tries to start it.
- **Fix:** start it by hand, or wait for the next pass. From v2.193.0 its tile says "Paused — its budget's pause has ended, but it could not be started yet", and Alerts "Its budget was raised, which ended its pause, but it could not be started yet: Hatchabot tries again each pass, or start it now" ("…no longer pauses it…" when it was set to warn or a cheaper model); Recommended no longer offers a raise that it says starts it.
- **Fixed in:** `v2.193.0` (HB-1496).
- **Code:** `src/orchestrator/usage/budgets.ts` — `endedPauseOwed`, `pauseEndedNow`, `endedPauseLine`, `budgetView`; `src/orchestrator/lifecycle/agentList.ts`; `src/orchestrator/usage/recommendations.ts`

### A model suggestion's evidence, or a cost badge, names the new source while the agent still runs on the old one
- **Symptom:** an agent saved onto another AI source but not rebuilt yet: a set_model card's evidence says "now <the new source's default>" with few or no turns, or "(a Claude plan: room in the plan, not money)" for spend on an API key; its cost badge's tooltip says "Counts against your Claude plan", or "Runs on a local model: no API cost", while it is still billed; Usage's chart leaves its refused calls out.
- **Check:** its tile says a rebuild is needed for the change of source; the figures match the source it was built with.
- **Cause:** those figures went by the source chosen; the model scorecard already went by the one its container runs (HB-1343).
- **Fix:** rebuild it to finish the switch, after which both agree. From v2.193.0 they go by the source its container runs until then.
- **Fixed in:** `v2.193.0` (HB-1498).
- **Code:** `src/orchestrator/usage/modelLedger.ts` — `assessModelChange`; `src/orchestrator/usage/agentCosts.ts` — `costsFor`, `spendSeries`

### A moved or restored agent's lifetime total has no `*` though it ran on another source
- **Symptom:** an agent moved here from another Hatchabot, or restored from a download, has lifetime totals (`hatchabot usage`, the "in all" of its Usage page) billed by the source it runs here, with no `*` or "includes time on an earlier AI source", though its history was on the other machine's source.
- **Check:** the agent came by Move to another Hatchabot, or Download copy and import.
- **Cause:** the mark is kept in the agent's record here, and an import started a new record with none.
- **Fix:** nothing to do: the totals were always counted; only the mark was missing. From v2.193.0 a download names the source it ran on (and an earlier one), and the import marks the totals when it lands on another source. A download made before v2.193.0 carries no such mark.
- **Fixed in:** `v2.193.0` (HB-1551).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `exportAgent`, `importAgent`; `src/store/store.ts` — `markRanOnAnotherSource`; `src/orchestrator/usage/usageReadings.ts` — `ranOnAnEarlierSource`

### Calls refused during skill Practice are in no count
- **Symptom:** an agent's source refused calls (rate limits) while it ran skill Practice, and Settings → AI's request and refused counts, Usage's periods and the model scorecard show none of them.
- **Check:** the agent's Usage page says "N practice runs" in that window, and a practice run there ended with a rate limit.
- **Cause:** a practice run's record counted only calls that spent tokens, and a refused call spends none.
- **Fix:** nothing to do. From v2.193.0 a practice run keeps the calls its source refused, and they are counted as refused requests; a run whose every call was refused is counted as a practice run. They are not taken as the source being rate-limited, which its own refusals still tell, and the scorecard keeps them apart from the agent's own turns.
- **Fixed in:** `v2.193.0` (HB-1497).
- **Code:** `src/orchestrator/skills/skillTrials.ts` — `skillTrialScript` (`tally`), `runSkillTrial`; `src/orchestrator/usage/practiceUsage.ts` — `recordPracticeUsage`; `src/orchestrator/usage/sourceUsage.ts` — `summarizeSourceUsage`; `src/orchestrator/usage/fleetUsage.ts` — `computeUsagePeriod`; `src/orchestrator/usage/modelScorecard.ts` — `scoreAgent`, `buildScorecard`

### Waiting cards appear in the app but never reach the owner on Slack

- **Check:** the owner uses Slack as their only chat with the Hatchabot agent. A waiting proposal appears in Alerts.
- **Cause:** the waiting-card push had routes for Telegram and Discord only.
- **Fix:** on a manager that already has Slack attached, link the owner's Slack account. A waiting card can reach that DM after Telegram or Discord refuses delivery. All routes share the same hourly allowance. A pending knock can also be announced on a later sweep after the owner links the account. Open Alerts to respond.
- **Fixed in:** `v2.208.0` (HB-0461).
- **Code:** `src/ops/push.ts` — `createOpsPush`; `src/orchestrator/ops/ownerNotes.ts` — `createOwnerNotes`.

### The same failed spending alert appears on every usage pass

- **Check:** successive `budget.step_told` entries show the same spend step and `told: false`.
- **Cause:** the step stayed due, but Hatchabot recorded only successful deliveries.
- **Fix:** restore a chat route to the owner. After upgrading, the first failure for each step is logged once. Later passes retry, and a successful delivery gets its own entry. During an upgrade, delivery of an earlier step keeps the later failed step on record.
- **Fixed in:** `v2.208.0` (HB-0461).
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`; `src/store/budgetStore.ts` — `spendAlertState`, `setSpendAlertState`.

### Haiku 5.5 or Mythos 5.1 and 5.2 usage shows no price

- **Check:** the model has tokens and the usage view says its price is unknown.
- **Cause:** these models were missing from the price list.
- **Fix:** upgrade for estimates on all three models. Up to the release with HB-1922, Haiku 5.5 estimates use the base rate, low for calls over 100,000 prompt tokens (see "Haiku 5.5 costs look too low for long conversations").
- **Fixed in:** `v2.208.0` (HB-0672).
- **Code:** `src/domain/modelOptions.ts` — `priceMix`; `src/orchestrator/usage/pricing.ts` — `estimateCost`

### Haiku 5.5 costs look too low for long conversations

- **Check:** the agent runs Haiku 5.5 and its conversations are long (Usage's context figures, or token health, show calls carrying over 100,000 tokens, cache included). Its costs on Usage, the home screen's badges, budgets or Right-size come to about a fifth of what Anthropic bills for those calls.
- **Cause:** Haiku 5.5 costs five times as much for a call whose prompt (input, cache reads and cache writes) is over 100,000 tokens: $0.50 in and $2.50 out per million, the whole call. Hatchabot priced every call at the base rate, because it summed the calls before pricing them.
- **Fix:** upgrade. Each reading then counts the long calls apart, call by call, and every cost prices them at the long rate: the badges, budgets, Usage and its history, Right-size and its what-ifs of moving another model's calls to Haiku 5.5, and the saving the Recommended card for a big conversation names. The next reading after the upgrade reads the transcripts again, so lifetime totals and the last 30 days, budgets' days among them, are right at once. What was written before it and is not read again is priced at the long rate only where it is of one call (an hour or a practice run of one call is long or not by its own prompt); of more calls, the base rate, an estimate low on long calls: budget days older than those 30, the usage history's earlier days, and practice runs. A practice run whose transcript could not be read (it reported only its total) is priced at the base rate too, an estimate either way. Settings → AI → Model prices shows the long rate under the table, and an agent's Usage line names it beside the base rate.
- **Fixed in:** `v2.211.0` (HB-1922).
- **Code:** `src/domain/modelOptions.ts` — `priceMix`, `priceParts`, `longPart`, `LONG_PROMPT_TOKENS`; `src/orchestrator/usage/usage.ts` — `USAGE_READER_SCRIPT`, `hourMix`; `src/orchestrator/usage/pricing.ts` — `estimateCost`, `priceList`; `src/orchestrator/usage/fleetUsage.ts` — `snapshotDailyUsage`, `dayRates`; `src/orchestrator/usage/recommendations.ts` — `buildRecommendations`; `src/orchestrator/skills/skillTrials.ts` — `spentOf`; `web/app/spend.js` — `modelRateText`

### Costs look low next to Anthropic's bill for an agent on the one-hour cache

- **Symptom:** an agent's costs on Usage, its home-screen badge, budgets or Right-size come to less than Anthropic bills its key for the same days, and the gap is in cache writes.
- **Check:** the agent's OpenClaw asks for Anthropic's one-hour prompt cache: `cacheRetention: "long"` in its model's params in `openclaw.json` (OpenClaw 2026.9.8 asks for the five-minute cache unless told otherwise, and then this is not the cause). Anthropic's usage page for the key shows one-hour cache writes.
- **Cause:** Anthropic prices a write to the five-minute cache at 1.25 times the input price and one to the one-hour cache at 2 times (on Haiku 5.5, a call over 100,000 prompt tokens: $0.625 and $1 a million). Hatchabot priced every cache write at the five-minute rate.
- **Fix:** upgrade. OpenClaw (2026.9.8) records in the transcript how many of a call's cache writes went to the one-hour cache (`cacheWrite1h`, from Anthropic's `cache_creation`); each reading now counts them apart (a whole number of tokens, no more than the call's writes; anything else is read as none), and every cost prices them at 2 times input: Usage, the badges, budgets, Right-size and its what-ifs, the model ledger and token health. A skill's practice runs count them apart too, from the run's transcript (or from what the run reported, when its transcript held no call), and keep them with the run, so the run's cost and every figure it is added to price them so (HB-1984). Settings → AI → Model prices names both rates, and how long each cache holds a conversation.
  - **What the first usage pass after the upgrade corrects:** it reads each awake agent's transcripts again, so that agent's lifetime totals, its last 30 days and its budget's month are priced by cache at once.
  - **What it does not:** the usage history's days are rewritten for today and yesterday only, so the history's points older than yesterday keep the five-minute price (they are not backfilled: Hatchabot keeps no record of those days' calls to price them again from). An agent asleep or stopped keeps its last reading, at the five-minute price, until it is read again awake. A write whose transcript does not say which cache stays at the five-minute rate, and so do the practice runs recorded before the upgrade (their split was not kept).
  - **A budget can act on that pass:** the budget pass runs right after it, so a budget whose month comes out higher can reach its limit then, and pause the agent or move it to a cheaper model, as its setting says. To avoid that, raise the budget before upgrading.
- **Fixed in:** `v2.211.0` (HB-1978; practice runs, HB-1984).
- **Code:** `src/domain/modelOptions.ts` — `priceMix`, `priceParts`, `oneHourWrites`, `countOf`, `CACHE_WRITE_1H`; `src/orchestrator/skills/skillTrials.ts` — `skillTrialScript`, `spentOf`; `src/orchestrator/usage/practiceUsage.ts` — `recordPracticeUsage`, `practiceMixes`; `src/store/usageStore.ts` — `addPracticeUsage`, `practiceUsageFor`; `src/orchestrator/usage/usage.ts` — `USAGE_READER_SCRIPT`, `hourMix`, `hourCounts`, `longParts`; `src/orchestrator/usage/pricing.ts` — `estimateCost`, `priceList`, `CACHE_WRITE_1H_MULTIPLIER`; `src/orchestrator/usage/modelLedger.ts` — `sumHours`; `src/orchestrator/usage/fleetUsage.ts` — `snapshotDailyUsage`; `src/orchestrator/usage/tokenHealth.ts` — `tokenHealthRow`; `web/app/spend.js` — `renderModelPrices`

### An agent's usage pass takes a minute and ends with no figures

- **Symptom:** one agent's Usage stays at its last figures, and opening it waits about a minute before it says it could not read the agent.
- **Check:** a FIFO or another special file, or a folder, where the usage reader reads, in the agent's container: `cd /home/node/.openclaw && { find -L openclaw.json state/openclaw.sqlite agents/*/agent/openclaw-agent.sqlite agents/*/agent/*.md agents/*/agent/openclaw-workspace-state.json agents/*/agent/.openclaw/workspace-state.json -maxdepth 0 ! -type f; find -L tmp agents/*/sessions -mindepth 1 -maxdepth 1 ! -type f \( -name 'hatchabot-instruction-sizes*' -o -name '*.jsonl*' -o -name sessions.json \); } 2>/dev/null` lists each path the reader opens that is not a regular file, or a link to one that is not: a FIFO, a device, a socket or a folder in place of one of its session files, `sessions.json`, `openclaw-agent.sqlite`, an instruction file, `openclaw.json`, `state/openclaw.sqlite`, either workspace state or the kept sizes in `tmp`. Since the fix, the service log has `usage.sample_partial` for the agent at each pass while a skipped transcript or session index is there.
- **Cause:** the reader opened those files and waited on them: a FIFO held its open, or the kept sizes' write, until the 60-second limit, and the agent's whole pass failed.
- **Fix:** upgrade. Hatchabot's reader then opens each file without waiting, and reads it only when it is a regular file; one that is not is skipped and the rest of the pass is read. A skipped session file, session index or agent database makes the reading partial: the pass keeps the agent's last complete totals, so its usage history has no new sample until it is gone (a transcript cut short while it was read counts the same way). A skipped instruction file counts as one that could not be measured, so its last size and its Alert stay. A skipped settings file, state database or workspace state is read as unreadable, as before. Remove the FIFO (or the folder) to have it read again. Still open: a FIFO as the agent database's `-journal` holds the pass, and a link out of the volume is still followed (HB-1987).
- **Fixed in:** `v2.211.0` (HB-2012)
- **Code:** `src/orchestrator/usage/usage.ts` — `USAGE_READER_SCRIPT`, `openOwn`, `readOwn`, `ownDb`; `src/orchestrator/usage/sourceUsage.ts` — `sampleAgentUsage`, `usage.sample_partial`

### An agent's token counter dropped below zero, or showed a spike that never happened

- **Symptom:** an agent's usage history (its token chart) shows a fall then a jump of about the same size, a total below zero, or one that is not a number of tokens, after one reading; or Token Health fails for the agent.
- **Check:** the agent's stored samples, oldest first: `sqlite3 data/hatchabot.sqlite "SELECT at, total FROM token_samples WHERE agent_id = '<agent id>' ORDER BY at"` (or the database `HATCHABOT_DB` names) has a total below zero (often the first rows, from its first reading), one lower than the row before it, or one that is text.
- **Cause:** Hatchabot kept the usage reader's figures before it checked them: a negative count became a negative stored counter, and the next good reading looked like a spike; a count that was text was joined to the others as text; a first reading whose last 8 days held more than its total opened the counter below zero; and token health with a part missing was stored and failed Token Health.
- **Fix:** upgrade. Hatchabot then checks the reader's whole output before it keeps any of it: every count a count, each part (the 5-minute slots, the last day, the long calls, the one-hour writes, an hour's buckets) no more than the whole it is part of, the 30 days' models with every field and hours inside the 30 days, token health and the Purposes as the reader writes them. A reading that is not is refused whole: the pass keeps the last good counter, model profile and token health, logs `usage.sample_refused` with the agent and the first field that failed (`slots`, `window.models`, `health.conv` and so on), and Usage says it could not read the agent. Rows stored before the upgrade stay as they are.
- **Fixed in:** `v2.211.0` (HB-2016)
- **Code:** `src/orchestrator/usage/usage.ts` — `usageFromReader`, `readerOutputProblem`, `healthProblem`, `hourHolds`, `ReadingRefused`, `agentUsage`; `src/orchestrator/usage/sourceUsage.ts` — `sampleAgentUsage`, `usage.sample_refused`

### Hatchabot stops answering everyone for seconds, again about every ten minutes

- **Symptom:** the whole app stops answering, for every person and agent, for a second to half a minute, and does so again about every ten minutes; Hatchabot's own process uses a full CPU core meanwhile. Opening Usage and reading it now does the same.
- **Check:** the version is `v2.211.1` or older, and one agent's log holds a very long line: `docker logs --since 24h <container> 2>&1 | awk 'length > 2000' | cut -c1-200` prints one with `[model-fetch] response`, `spooled update`, `stalled for event` or `compaction-diag]` in it. With that agent stopped it does not happen.
- **Cause:** the usage pass reads what each running agent has logged since the last one, for its model calls, its stuck messages and its failed compactions. It looked for them with patterns whose time grew with the square of a line's length, or faster: a line of 20 KB took more than a second, one of 120 KB about fifteen, and nobody else was answered meanwhile. OpenClaw's own lines are a few hundred characters; anything running in the agent's container can write a longer one.
- **Fix:** upgrade. Hatchabot then reads each line once, by its first 16,384 characters, so the length no longer matters. Until then leave that agent stopped, or rebuild it (its new container starts with an empty log), and look at what it installed or was told to run.
- **Fixed in:** `v2.212.0` (HB-2160).
- **Code:** `src/domain/loopLines.ts` — `inOrder`, `parseLoopLines`; `src/domain/modelCallLines.ts` — `readCallLine`; `src/providers/localDockerProvider.ts` — `modelCallLog`.

### An agent's tokens and cost jump to about twice what it used, on a day it did little, and its budget stops it early

- **Symptom:** Usage, the budget, "tell me every $X" or a spike warning show far more than the agent did that day: about as much again as everything in its conversation since it was last compacted. Its number of calls is about twice the replies it gave.
- **Check:** the agent's log says `[session-recovery] stripped thinking blocks after provider rejected replay: repaired=…` (or, after a conversation grew too long, `[tool-result-truncation] Truncated … tool result(s) in session`) at about that time.
- **Cause:** OpenClaw 2026.9 sends an agent's earlier thinking back with each message. When the source refuses it (the agent's instructions, memory, tools or model changed since), OpenClaw asks once more without it and writes the conversation again: a copy of every entry, under a new id and at the time of the repair, beside the ones it had. Hatchabot knew an entry by its id only, so it counted each copy as a new call, web search and turn.
- **Fix:** upgrade: a message is then also known by itself (its own time, its source's response id and its tokens, or its words). The next reading, within ten minutes, corrects the last 30 days' cost and the month's budget; nothing is told for it. An agent the wrong figure had stopped is not read while it is stopped, so it would stay stopped until the 1st: raise the budget that stopped it (its own, or this Hatchabot's), and set it back once Usage shows the right figure. Not Start: every budget leaves an agent alone that was started by hand, until the 1st or until the figure is right. The token charts of the last 8 days and the web search counts keep what they were given until they age out.
- **Fixed in:** `v2.212.0` (HB-2170).
- **Code:** `src/openclaw/messageKey.ts` — `MESSAGE_KEY_SCRIPT`, `messageKey`; `src/orchestrator/usage/usage.ts` — `USAGE_READER_SCRIPT`, `readBefore`

### A budget's message says an agent is paused until the 1st, and the agent goes on working

- **Symptom:** the message at 100% says "it is paused until November 1" (or "its agents are paused"; with the cheaper model, "its source offers nothing cheaper it can run"), and the agent answers as before.
- **Check:** earlier in the month the budget paused the agent (or moved it to a cheaper model), and someone pressed Start (or gave it another model). Then the budget was raised, and reached again.
- **Cause:** a budget leaves an agent alone until the 1st once it was taken over by hand, as its first message says. The second one did not.
- **Fix:** upgrade: the message then says that the agent is left as it is. Press Stop to stop it.
- **Fixed in:** `v2.212.0` (HB-2170).
- **Code:** `src/orchestrator/usage/budgets.ts` — `runBudgets`, `budgetMessage`

### After restoring or importing an agent, this Hatchabot's month jumps by what that agent had spent, and the budget stops every agent

- **Symptom:** an agent was deleted and restored from its downloaded copy, imported, or moved here from another Hatchabot. Within minutes the month's total (Settings → AI → Budgets) is higher by all it had spent in the last 30 days, though nobody has used it since. With "pause at the limit" every agent can stop; "tell me every $X" and the web search count go up in the same way.
- **Check:** the restored agent's own month shows what the deleted one had spent, on days before it was restored.
- **Cause:** the copy brings the agent's conversations, and the agent gets a new id. Hatchabot counted the calls in them under the new id as well, while the deleted agent's days stay in the month (or the other Hatchabot has counted them).
- **Fix:** upgrade: an agent that came from a copy counts from when it came, at the next whole hour. What was counted twice goes at the first usage pass after the upgrade, within ten minutes, and the agents the budget had stopped for it start again by themselves. Before the upgrade: raise this Hatchabot's budget, or set it to warn. A restored agent that has been deleted again keeps its doubled days until they age out (100 days).
- **Fixed in:** `v2.212.0` (HB-2169).
- **Code:** `src/store/usageStore.ts` — `importedAt`, `dropUseBefore`; `src/orchestrator/usage/budgets.ts` — `recordCostDays`, `dailyCosts`, `firstOwnHour`; `src/orchestrator/usage/fleetUsage.ts` — `snapshotDailyUsage`; `src/orchestrator/usage/sourceUsage.ts` — `sampleAgentUsage`
