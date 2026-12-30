# Troubleshooting: Telegram, Discord and Slack (part 1 of 2)

Covers: agents' Telegram bots and the bot pool, Discord and Slack, who can reach an agent there (invitations, knocks, members), and changing or detaching a bot.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file. This area is in 2 parts: part 1, [part 2](telegram-discord-and-slack-2.md).

## Telegram, Discord and Slack

### Two Invite questions produce two invitations when only the last link is shown

- **Check:** If Invite was opened twice before the first handle question was answered, check whether the browser sent two invitation requests.
- **Cause:** Answering the earlier question could create an invitation after another opening had taken its place. Only the newer opening could display its link.
- **Fix:** Cancel the older question. With the fix, ending an invitation dismisses its handle question, including a request to correct an invalid handle.
- **Fixed in:** `v2.205.0` (HB-1672)
- **Code:** `web/app/panels.js` — `invite`, `inviteCurrent`

### Invite loses the handle question or link when a pairing arrives

- **Check:** Open Invite in Sharing. Check whether a new pairing appeared for the same agent while you were entering the handle or waiting for the link.
- **Cause:** A poll rebuilt the Sharing pane and cancelled work that belonged to the open sheet.
- **Fix:** With the fix, continue entering the handle or waiting for the link. Closing the sheet, switching agents or losing ownership cancels the pending invitation.
- **Fixed in:** `v2.205.0` (HB-1672)
- **Code:** `web/app/sheet.js` — `v2RenderSheet`, `leaveSheet`. `web/app/panels.js` — `invite`, `askHandle`

### An invitation appears over another agent’s settings, or completing a second factor creates an earlier invitation

- **Check:** Check whether you changed agents while the invitation request was pending, or opened Invite again before completing the second factor. Compare the agent and recipient on the link with the settings you have open.
- **Cause:** The pending result could outlive its originating sheet. A request waiting for the second factor could also retry after a newer invitation replaced it.
- **Fix:** Open Invite on the intended agent and check the recipient before sharing. With the fix, a superseded opening drops its pending result and cancels its retry.
- **Fixed in:** `v2.205.0` (HB-1672)
- **Code:** `web/app/panels.js` — `invite`, `endInviteOpening`, `inviteCurrent`

### A new agent has no Telegram bot, and no Telegram link to tap
- **Check:** the agent was made in the app (New agent, a clone, a template, an app from a repo) or drafted by the Hatchabot agent, on v2.176.0 or later, and **Use Telegram** was not ticked; its Telegram tab offers **Connect** and its tile has no Telegram mark. Its results, a scheduled task's among them, arrive in its console conversation (the blue dot on its icon).
- **Cause:** a setting, not a fault. Telegram is off unless it is asked for: the web console is how most agents are talked to, and a new agent no longer takes a bot from the pool unless you tick it; one the Hatchabot agent drafts for you starts without one too. The command line keeps its old default (`hatchabot create` takes a bot; `--no-telegram` goes without), and so does the API when a request does not say. The Hatchabot agent was always made without a bot; its own Telegram (for alerts on your phone) is still attached from its Telegram tab.
- **Fix:** on the agent's Telegram tab, **Connect** (instant from a spare bot in Settings → Messaging, or paste a BotFather token). For the next agent, tick **Use Telegram** in the New agent form.
- **Fixed in:** `v2.176.0`
- **Code:** `web/app/create.js` — `agentTelegramChanged`, `createAgent`; `web/app/templates.js` — `cloneAgent`, `importAgentFile`; `web/app/sheet.js` — `appGo`; `src/mgmt/broker.ts` — `create_agent` (sends `telegram: false`)

### Settings has no Telegram, Discord or Slack tab
- **Check:** ⚙ Settings shows a **Messaging** tab between Classes and Connections, and no tab named Telegram, Discord or Slack.
- **Cause:** on a release after v2.175.0 the three are one tab, Messaging, with every control as it was. From v2.176.0 to v2.178.1 it stacks Telegram's spare bots, then Slack's apps, then Discord's bots, each under its heading. Since v2.178.2 it shows one of them at a time, picked from the **Show** list at its top. Older notes and messages that say Settings → Telegram (or Discord, Slack) mean that part of it.
- **Fix:** open Settings → Messaging and pick the app in **Show** (before v2.178.2, scroll to it). A link to the old tab opens Messaging on that app.
- **Fixed in:** `v2.176.0` (one tab), `v2.178.2` (one app at a time)
- **Code:** `web/app/settings.js` — `V2_SETTINGS`, `v2SettingsShown`, `showTab`

### Discord or Slack ended up connected to a different agent than the one the sheet named
- **Check:** the agent named in the Connect sheet has no Discord or Slack row, while another agent you had just clicked does; Activity shows the connect on that other agent.
- **Cause:** opening Connect for one agent, then for another before the first had loaded, could paint the first agent's sheet while Connect sent the tokens to the second.
- **Fix:** upgrade; on the wrong agent, remove the channel (the bot is parked) and connect the right agent using the parked bot.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/channels.js` — `openChanSetup`; `web/app/core.js` — `latest`

### Bring in from OpenClaw: "couldn't confirm OpenClaw stopped using this bot (Telegram didn't answer)"
- **Check:** the row of that agent in Add → From OpenClaw says it; `curl -sS https://api.telegram.org` from this machine fails or hangs.
- **Cause:** after OpenClaw's gateway restarts with the bot turned off, Hatchabot asks Telegram whether anything still polls the bot. When Telegram does not answer, nothing is known, and taking the bot over could leave two programs answering it. Before v2.160.0 no answer counted as "stopped".
- **Fix:** get this machine back on the network to Telegram, then bring the agent in again. The bot is already turned off in OpenClaw's config.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/openclawImport.ts` — `quiesceOpenclawBots`, `botQuiet`; `web/app/create.js` — `bringInSelected`

### The agent welcomes its owner, then every later message is dropped without a word
- **Check:** the agent's config has `dmPolicy` "allowlist" with no `allowFrom` entries; the gateway log shows no turn for those messages.
- **Cause:** closing the door switched the policy to allowlist before the list held anyone.
- **Fix:** upgrade, then rebuild the agent: the policy and its list are now written together.
- **Fixed in:** `v2.21.1`
- **Code:** `src/orchestrator/provisioning/runtimeSpec.ts` — `doorFor`

### On OpenClaw 2026.9, someone who messages the bot gets only a pairing code; no request appears in the app
- **Check:** the agent runs OpenClaw 2026.8 or newer; no knock card under the agent's chat-app card.
- **Cause:** 2026.8+ keeps pairing requests in its state database; the old credentials files Hatchabot read are absent there.
- **Fix:** upgrade: requests, approvals and removals now use the database when the files are gone.
- **Fixed in:** `v2.69.0`
- **Code:** `src/orchestrator/members/pairingRequests.ts` — `pairingListShell`, `PAIRING_DB`

### An agent upgraded from OpenClaw 2026.7 shows no knock card, or someone let in is still not admitted
- **Check:** the agent runs 2026.9; `credentials/telegram-pairing.json` (or a `-allowFrom.json`) is still on its volume next to `state/openclaw.sqlite` (Files, or `docker run --rm -v <volume>:/v alpine ls /v/.openclaw/credentials`).
- **Cause:** OpenClaw's 2026.9 migration moves those files into its database and removes them, but leaves one it cannot read or place. Hatchabot read and wrote that file in preference to the database, so the database's requests were hidden and an approval went where 2026.9 does not look.
- **Fix:** upgrade: requests are read from both stores (the database first), and a deny or a grant writes both. The left-over file can be deleted by hand once it is empty.
- **Fixed in:** `v2.169.0`
- **Code:** `src/orchestrator/members/pairingRequests.ts` — `pairingListShell`; `src/orchestrator/members/members.ts` — `denyPairing`, `grantChannelAccess`

### `hatchabot pairing` stops with "Not found" and lists no requests, although someone is waiting
- **Check:** `hatchabot pairing <agent>` for the agent with the knock lists it; the fleet has a running agent with no chat app (web chat only) or one shared with you as a member.
- **Cause:** the bare command asked every running agent, and an agent without a chat app (or not yours) has no pairing requests to read: its "Not found" stopped the whole command.
- **Fix:** upgrade; the command asks only running agents of yours on a chat app. Until then, name the agent: `hatchabot pairing <agent>`.
- **Fixed in:** `v2.168.0`
- **Code:** `src/cli.ts` — `pairingTargets`; `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/pairing'`

### Two agents answer on one bot, or messages to a bot go missing
- **Check:** two running containers carry the same bot token (the bot was moved, swapped, or is also used by a hand-built OpenClaw).
- **Cause:** two pollers on one Telegram bot take each other's messages, silently. Before v2.68.0 a bot removed from an agent stayed in its config on the volume.
- **Fix:** upgrade and rebuild the agent that should no longer have the bot. When reusing a bot from another OpenClaw, disable it there first.
- **Fixed in:** `v2.68.0`
- **Code:** `src/openclaw/configWriter.ts` — `channels.telegram.enabled`

### The Bot pool lists a bot as spare though an agent runs on it, and Remove deleted that agent's token
- **Check:** the bot is the one a just-archived (or deleted) agent had pasted; another agent was created at the same moment and now uses it; after Remove, that agent fails its next rebuild with a missing secret.
- **Cause:** a pasted bot is parked in the pool before it is released; a create could lease it in between, and the release then cleared that new lease.
- **Fix:** upgrade: a release for a departing agent leaves another agent's lease alone (`pool.release_skipped` in the log). For an agent already affected, change its bot (Messaging → Change bot).
- **Fixed in:** `v2.168.0`
- **Code:** `src/channels/telegramPool.ts` — `release`

### An archived agent still has its Discord or Slack bot, and Archive again says it is already archived
- **Check:** Hatchabot restarted while the agent was being archived; its Discord or Slack tab still shows the bot, and the bot is not in the pool.
- **Cause:** parking the Discord and Slack bots was the archive route's own last step, so the archive's finish after the restart did not do it.
- **Fix:** upgrade: the archive's finish parks them, a restart's included. For an agent already affected, unarchive it and archive it again.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/lifecycle/archive.ts` — `finishArchive`, `parkOtherChannels`; `src/orchestrator/channels/botChanges.ts` — `parkArchivedChannels`

### An agent falls silent on Telegram after `/compact` or a very long turn; its tile says "Stuck: Telegram message retried N times since HH:MM"
- **Check:** the alert on the agent's tile (🔁); the gateway log shows "applying retry policy (handler-timeout)" for one event id again and again.
- **Cause:** OpenClaw gives a Telegram message 5 minutes, then retries it (up to 8 tries and 24 hours), burning tokens while nothing appears in the chat.
- **Fix:** upgrade (30 minutes by default, `HATCHABOT_CHANNEL_HANDLER_TIMEOUT_MS`) and rebuild; or set `OPENCLAW_TELEGRAM_SPOOLED_HANDLER_TIMEOUT_MS=1800000` in the agent's Environment and rebuild. The Hatchabot agent's `compact_agent` card compacts it. Do not edit OpenClaw's queue by hand.
- **Fixed in:** `v2.120.0`
- **Code:** `src/orchestrator/channels/channelTimeout.ts` — `CHANNEL_HANDLER_TIMEOUT_DEFAULT_MS`; `src/orchestrator/usage/tokenHealth.ts` — `Stuck: `; `src/domain/loopLines.ts` — `applying retry policy`

### A file the agent sent is missing on Slack or Discord
- **Check:** the file was over 5 MB; the agent's Slack/Discord card shows the file limit.
- **Cause:** OpenClaw capped outgoing media at 5 MB on every app and dropped bigger files silently.
- **Fix:** upgrade and rebuild: each app gets its own ceiling (Telegram 50 MB, Discord 10 MB, Slack 100 MB).
- **Fixed in:** `v2.88.5`
- **Code:** `src/openclaw/compatibility.ts` — `mediaMaxMb`; `src/openclaw/configWriter.ts` — `buildConfigCommands`

### Connecting Discord or Slack keeps saying "Couldn't reach the server for the setup steps — try again", until the page is reloaded
- **Check:** the first try came while the app was restarting or the connection dropped; every try after it says the same at once.
- **Cause:** the failed fetch of the setup steps was kept as "no steps", so trying again never asked the server again.
- **Fix:** upgrade: a failed fetch is not kept, and the next try asks again. On an older version, reload the page.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/channels.js` — `openChanSetup`, `chanFields`

### A new agent sits on "Waiting on you"
- **Check:** the agent's sheet asks for a Telegram bot token; Settings → Messaging → Telegram shows no spare bot.
- **Cause:** the agent needs a bot and none is available in the pool. Only a new agent made with Telegram on asks this (the create form ticks "No Telegram" by itself when the pool is empty); an unarchived, cloned or imported one goes on web-only (next entry).
- **Fix:** paste a token from @BotFather, or choose **Continue without Telegram** (`hatchabot skip-telegram <agent>`); a bot can be attached later.
- **Fixed in:** `v2.44.1`
- **Code:** `src/cli.ts` — `skip-telegram`

### Promoting a newer OpenClaw is refused: "… cannot read the data of agents already on 2026.8 or newer"
- **Check:** the agents it names run OpenClaw 2026.7 (`hatchabot list`), not 2026.8 or newer.
- **Cause:** before 2.146.1 the promote check was inverted: it refused moving the fleet UP across 2026.8 over agents still on 2026.7 (the normal path; their volume is healed on rebuild), instead of refusing a move DOWN below 2026.8 over agents already migrated.
- **Fix:** update to 2.146.1. `hatchabot image promote 2026.9.8` (a bare version now means that base image, not a derived image's name).
- **Fixed in:** `v2.146.1`
- **Code:** `src/api/machine/imageRoutes.ts` — `'/v1/runtime/images/promote'`; `src/openclaw/compatibility.ts` — `needsPortHeal`

### An agent's times are hours off (it thinks it is in UTC)
- **Check:** `openclaw config get agents.defaults.userTimezone` in the agent (unset before 2.143.0); `date` in its container says UTC.
- **Cause:** OpenClaw falls back to the process's zone, and containers run on UTC.
- **Fix:** update to 2.143.0: every agent gets this machine's zone (or `HATCHABOT_TIMEZONE`); running agents take it within a day, or a few minutes after a restart of Hatchabot. The container's `TZ` comes at the next rebuild, and with it the hour of its tasks that have no zone of their own (see "A daily task still comes at the old hour" in [Scheduled tasks](scheduled-tasks.md)).
- **Fixed in:** `v2.143.0`
- **Code:** `src/orchestrator/schedules/timezone.ts` — `agentTimeZone`; `src/orchestrator/schedules/sweeps.ts` — `retargetCronSweep`

### `HATCHABOT_TIMEZONE` is set, but the agents' shells and some tasks still run on UTC
- **Check:** the zone is typed in other capitals than its own name (`america/toronto`); `date` in the agent says UTC although it was rebuilt since.
- **Cause:** the setting was taken as typed. A container's `TZ` is the name of a file, where the capitals count, so its clock fell back to UTC.
- **Fix:** write the zone as it is spelled (`America/Toronto`), restart Hatchabot and rebuild the agents. Since the fix, any capitals do; the agents built before it still need the rebuild, and say so.
- **Fixed in:** `v2.212.0` (HB-2198).
- **Code:** `src/orchestrator/schedules/timezone.ts` — `agentTimeZone`; `src/domain/zoneName.ts` — `spelledZone`

### An agent I just archived came back ("restoring", or waiting for a bot token)
- **Check:** its Setup log: "archived", then minutes later a restore; Hatchabot's log shows `POST /v1/agents/<id>/restore` from a browser (nothing restores on its own).
- **Cause:** a Restore click. Before 2.142.0 an archived agent's page put 📤 Restore where 💬 Chat sits on a running one, and closing its console after archiving landed on that page.
- **Fix:** archive it again (if it is waiting for a bot token, `hatchabot skip-telegram <agent>` first, then archive). From 2.142.0 archiving closes its console and page, and Restore… is not the main button.
- **Fixed in:** `v2.142.0`
- **Code:** `web/app/templates.js` — `confirmArchive`, `restoreAgent`

### Archive said "its bot is back in the pool", but the bot is not in the pool
- **Check:** the agent's bot was one you pasted (not from the pool); its activity says "its bot could not go back to the pool; the token was discarded" (`archive.recycle_failed`) at the archive, and the pool (Settings → Messaging → Telegram) does not list the bot.
- **Cause:** the page wrote what should have happened, not what did: parking a pasted bot in the pool can fail (its token could not be read or stored), and the archive goes on without it.
- **Fix:** upgrade: the archive's answer says where the bot went, and the page says that ("its bot @… could not be put back in the pool"). To use the bot again, paste its token into an agent, or add it to the pool.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/lifecycle/archive.ts` — `archiveAgent`, `ArchiveOutcome`; `web/app/templates.js` — `confirmArchive`; `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents/:id/archive'`

### An unarchived agent hangs in PROVISIONING: "waiting for a bot token"
- **Check:** after Restore (`hatchabot unarchive`), the Setup log ends with "waiting for a bot token" and Settings → Messaging → Telegram shows no spare bot. From 2.142.0 the same situation shows instead as an Alerts line on a running agent: "No Telegram bot was free — it is running in the web app; attach a bot later".
- **Cause:** coming back means leasing a new bot, and none was free. Before 2.142.0 unarchive, clone, derive and template import then parked on the paste-a-token step, though nobody had been asked about Telegram.
- **Fix:** on an older install, `hatchabot skip-telegram <agent>` (or **Continue without Telegram** on its sheet) finishes it web-only, or paste a @BotFather token. From 2.142.0 it goes on web-only by itself; attach a bot when one is free on its Telegram tab (archive or detach another agent to free one, or paste a token).
- **Fixed in:** `v2.142.0`
- **Code:** `src/orchestrator/provisioning/setup.ts` — `provisionChannelOrGoWebOnly`, `webOnlyIfNoBot`; `src/store/store.ts` — `telegramSkippedForNoBot`; `src/orchestrator/agentSecrets/botTokenStep.ts` — `telegramSkippedByOwner`

### @BotFather will not create another bot
- **Check:** count the bots on that Telegram account (@BotFather `/mybots`; Settings → Messaging → Telegram lists the spares).
- **Cause:** Telegram allows about 20 bots per account, one per agent.
- **Fix:** reuse bots: Detach/Remove parks a bot in the pool for the next agent; `hatchabot adopt <dir> <name> --reuse-bot` keeps an existing OpenClaw bot. Or use a second Telegram account, or put the agent in no chat app.
- **Fixed in:** —
- **Code:** `src/orchestrator/channels/botChanges.ts` — `parkArchivedChannels`; `src/cli.ts` — `reuse-bot`

### A member could schedule tasks, restart the agent or change its settings over Telegram, and the owner could not
- **Check:** `commands.ownerAllowFrom` in the agent's openclaw.json does not hold the owner's chat id.
- **Cause:** with no owner named, OpenClaw makes the first person approved by pairing its command owner.
- **Fix:** upgrade: every build names the owner's chat ids, and a daily sweep sets it live on older agents.
- **Fixed in:** `v2.109.1`
- **Code:** `src/openclaw/compatibility.ts` — `commands.ownerAllowFrom`; `src/openclaw/configWriter.ts` — `buildConfigCommands`

### Two agents answer on one bot after you deleted or archived an agent whose downloaded copy runs elsewhere
- **Check:** the agent was downloaded (or moved by file) while it stood stopped and imported on another Hatchabot; then the stopped original here was deleted or archived, and a new agent here got the same bot (its Messaging row names the same @username as the copy's).
- **Cause:** delete left a pool bot's lease to go back to the pool, and archive parked even a pasted bot, although a copy elsewhere could be answering on it; the next new agent here leased it.
- **Fix:** upgrade; such a bot leaves this machine's pool (a pool bot) or is not parked (a pasted one), without a goodbye through it, unless you delete with "recycle the bot" (`?recycleBot=1`). Already doubled: give the agent here another bot (Change bot) and remove the shared one from the pool (Settings → Messaging → Telegram).
- **Fixed in:** `v2.168.0`
- **Code:** `src/channels/leaveBot.ts` — `leaveBotToCopy`; `src/orchestrator/lifecycle/archive.ts` — `copyElsewhere`, `archiveAgent`; `src/orchestrator/lifecycle/agentRecords.ts` — `bot.not_parked`

### Two agents answer on one Telegram bot after "Change bot", or the new agent's bot gets no messages
- **Check:** the agent's trail has `channel.stop_failed` near `channel.swapped`, or two agents' containers both poll the same `@bot` (Telegram 409 Conflict in the gateway log).
- **Cause:** the swap put a pasted bot back in the pool before the agent stopped, and swapped the row even when the stop failed; a Start could also boot the old container before its rebuild.
- **Fix:** upgrade. Then stop the agent still holding the old bot and rebuild it.
- **Fixed in:** `v2.153.0`
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/channel/swap'`; `src/orchestrator/channels/botChanges.ts` — `swapTelegram`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `rebuildAfterHandover`

### Discord or Slack: "It answers you now" on an agent that is stopped or rebuilding
- **Check:** the sheet after connecting said **It stays stopped** (or **It restarts now**), and a few seconds later **✓ Linked. It answers you on … now**, while the agent's tile shows it stopped or being rebuilt.
- **Cause:** the sheet watched only whether you were linked. You can be linked before the bot is live, since your identity is already known.
- **Fix:** upgrade: it says **once it is started** or **once it is back up**, and **now** only when the agent is up with no change waiting; a slow older check cannot take back a newer **now**. On an older release, go by the tile, and start the agent.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/channels.js` — `chanShowConnected`

### After "Change bot" the agent stays stopped
- **Check:** the trail shows `rebuild.skipped` with why "stopped by its owner" right after `channel.swapped`.
- **Cause:** a rebuild already queued skipped itself once the swap had stopped the agent, and no new one was started.
- **Fix:** upgrade, or press Rebuild.
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/lifecycle/rebuildQueue.ts` — `rebuildAfterHandover`

### A removed member can still message the agent
- **Check:** the member was removed while the agent was moving, rebuilding or being restored (the trail shows `member.revoked` inside that operation).
- **Cause:** the removal scrubbed a volume that the move had already copied, or that the rebuild or restore then rewrote.
- **Fix:** upgrade, then remove them again.
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/members/members.ts` — `revokeMember`

### A removed member can still message the agent, and Access says it still lets them in
- **Check:** Sharing → Access (or Verify now) still lists the removed person's chat id; `openclaw.json` on the agent has it under `channels.<app>.allowFrom`, `channels.<app>.groupAllowFrom` or the bot account's `groupAllowFrom`.
- **Cause:** removing a member took their id out of the bot account's `allowFrom` and the approval store only. OpenClaw also admits ids listed for the whole app and an account's group list, which a hand edit or an imported setup may have put there.
- **Fix:** upgrade, then remove them again: their id is taken out of those lists too (only theirs; the other entries stay).
- **Fixed in:** `v2.162.0`
- **Code:** `src/orchestrator/members/members.ts` — `allowlistScrubScript`, `revokeMember`

### A pool bot serving an agent is renamed "Hatchabot (unassigned)"
- **Check:** in Settings → Messaging → Telegram, the bot is leased but its pending name is "Hatchabot (unassigned)".
- **Cause:** the release parked the idle name after another agent had already leased the bot.
- **Fix:** upgrade, then Sync name on the agent.
- **Fixed in:** `v2.153.0`
- **Code:** `src/channels/telegramPool.ts` — `release`

### After unlinking your Telegram, new agents still admit it
- **Check:** Settings → You says "Not linked", yet a new agent's owner seat is bound to the old Telegram id from its first build, or its scheduled tasks message that id.
- **Cause:** unlinking cleared only the account's link. The fallback that infers your Telegram from your existing agents' owner seats found the same id again and seeded it into every new agent.
- **Fix:** upgrade, then unlink again. The ids an unlink lets go are now remembered and never inferred back; linking one again ("That's me") lifts that. Existing agents keep admitting it until you remove it from their members.
- **Fixed in:** `v2.160.0`
- **Code:** `src/store/store.ts` — `knownChannelUserId`, `setAccountTelegram`, `telegram_unlinks`

### After unlinking your Discord, an agent still admits it, and unlinking again does nothing
- **Check:** Settings → You said "Unlinked." (before v2.166.0), yet one agent still answers your Discord DMs without asking "That's me". The agent runs on a runner that was asleep, or Docker was down, at the time; the log has `channel.unlink_scrub_failed` for it. Unlink again and it says it has no Discord to unlink (`agents: 0`). Or: two agents knew you under two different Discord ids (you linked another account on one), and the second id still works on its agent.
- **Cause:** the unlink dropped every agent's binding first and then scrubbed the agents' allowlists on their volumes, where the pairing approval lives and survives a rebuild. A scrub that failed was only logged; the binding it needed to retry was gone. And it took one id (the newest binding) and scrubbed that from every agent, so an agent that knew you under another id kept it.
- **Fix:** upgrade, then unlink again. Each agent is now scrubbed of the id it knows, and its binding goes only once the scrub is done; when an agent cannot be reached the reply names it (`unlinked: false`, `failed`) and the rest are done, so unlinking again finishes it when the machine is awake. On an older version, or for an agent that lost its binding already: take your Discord id out of `credentials/discord-*-allowFrom.json` on its volume by hand, then rebuild it.
- **Fixed in:** `v2.166.0`
- **Code:** `src/api/chat/channelRoutes.ts` — `/v1/account/discord`; `src/orchestrator/members/roster.ts` — `forgetDiscord`; `src/orchestrator/members/members.ts` — `allowlistScrubScript`; `src/store/store.ts` — `unbindMemberIdentity`, `memberIdentities`

### Someone removed just as they first messaged the bot can still chat with it
- **Check:** they are not in the agent's members, yet the bot answers them; the trail shows their removal at the moment their invite's window let them in.
- **Cause:** the window approved their message with OpenClaw before binding it to their seat. A removal that landed in between left the approval with no member row to remove them by.
- **Fix:** upgrade. An approval that cannot be bound is now taken back and the window closes. On an older version, invite them again and remove them once they are in.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/members/claim.ts` — `claimFirstContact`; `src/orchestrator/members/members.ts` — `settleAccessInTurn`

### `hatchabot bots` lists a sleeping agent's bot as reclaimable
- **Check:** the bot's agent shows `[STOPPED]` in the list and is asleep (its tile says so; `HATCHABOT_HIBERNATE_AFTER` is set).
- **Cause:** every stopped agent's bot was counted as a slot doing nothing, though a sleeping agent is woken by a message on that bot.
- **Fix:** upgrade: a sleeping agent's bot is listed as in use, marked `[asleep]`. Don't delete it in @BotFather: the agent would never wake on a message again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/channels/bots.ts` — `auditBots`

### Reopen for a member (or Add Telegram again) did nothing: the door shut again before they messaged
- **Check:** **Reopen** was pressed (or Telegram attached again) while an earlier 30-minute window for the same person was still running; the agent's timeline shows `claim.window_closed` at the EARLIER window's end, and the agent's config has `dmPolicy` "allowlist" again while the app still showed the window open.
- **Cause:** the two watchers share one stored window per person and chat app. The older one kept its own deadline and, when it ran out, deleted the window and set the door back to allowlist, though the newer watcher was still waiting.
- **Fix:** upgrade. A watcher that finds its window renewed stops without touching it (`claim.window_superseded` in the timeline), and only the latest one closes the window when its own time is up. Until then: press Reopen again once the earlier window's time has passed.
- **Fixed in:** `v2.166.0`
- **Code:** `src/orchestrator/members/claim.ts` — `claimFirstContact`, `superseded`, `claim.window_superseded`

### “Add someone you know” offers a chat app after the person was removed

- **Check:** the person still has web chat on one agent, but their only seat linked to the offered Discord or Slack identity was removed on another agent.
- **Cause:** the known-person list combined an active seat with a chat identity retained on a removed seat.
- **Fix:** use a fresh invite for the intended chat app. If the person was already added to another agent in error, remove them there. After upgrading, the list uses each identity only while its own seat is active.
- **Fixed in:** `v2.204.0` (HB-1660).
- **Code:** `src/store/memberStore.ts` — `knownPeopleFor`; `src/orchestrator/members/roster.ts` — `addKnown`

### "Add someone you know" fails with "UNIQUE constraint failed: memberships.agent_id, memberships.user_id" for a person removed from this agent before
- **Check:** the person was removed from this agent earlier and is a member of another of your agents; pressing Add again fails the same way. Their messages may already be let in, although Members does not list them.
- **Cause:** adding a known person always made a new seat, after writing them into the agent's allowlist; the seat they had before was still there (removed), so the new one was refused.
- **Fix:** upgrade, then press Add again: their old seat is taken up again, linked to the chat app they are known on. Until then, send them an invite: redeeming one takes the old seat up again.
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/chat/memberRoutes.ts` — `'/v1/agents/:id/members/known'`; `src/orchestrator/members/roster.ts` — `addKnown`; `src/store/store.ts` — `reactivateMembership`

### Someone joined with an invite but has no way in: the join page said they were in, with no link, and the invite now says "already used"
- **Check:** the person chose Discord or Slack (or Telegram) on the invite page, and that app was removed from the agent between their opening the page and pressing Join; Members lists them, not linked on any app.
- **Cause:** the join spent the single-use invite and made the seat before it looked for the app they chose; with the app gone there was nothing to link them on.
- **Fix:** upgrade: such a join is refused ("… is no longer on Discord") and the invite stays good for an app the agent is on, after a reload. For someone already stranded: remove them and send a new invite. Until HB-1708 the app was looked for just before the redemption's write, not in it, so an app removed at that very moment still stranded them; and the app they chose was written after it, so a join that then failed (the page showed an error) left them in Members with the invite used. Now the app is checked again, the invite redeemed and the app recorded in one write: a failed join keeps nothing, and the same invite works again.
- **Fixed in:** `v2.168.0`; the same-moment and failed-write cases — `v2.204.0` (HB-1708).
- **Code:** `src/api/chat/memberRoutes.ts` — `'/v1/join'`; `src/orchestrator/members/invitations.ts` — `joinOnApp`; `src/orchestrator/members/invite.ts` — `redeemInvite`, `refuseOnRead`; `test/memberRaces.test.ts`

### A web-chat invite keeps asking for the password: the right one brings the same form back, with no message
- **Check:** the link is at the public address and the account has no second factor, owns an agent, or has a factor not yet given in this browser. In the browser's network tab `/v1/login` answers 200 and `/v1/join` answers 401.
- **Cause:** the public address needs a second factor before a sign-in counts. That refusal is right, but it looked the same as no sign-in at all, so the page showed the form again and said nothing.
- **Fix:** upgrade: the page says what is missing. With a factor: open Hatchabot, give it there, come back and press Join. With none: use a reset link from the owner and add one right after it, or add one at the private address, then open the invite again. The owner can instead let chat-only guests in without one (Settings → You → Reach it from anywhere), which works only for an account that owns nothing. Without upgrading, the same steps work: nothing but the message was missing.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/join.js` — `joinWebAccount`, `postJoin`; `src/api/chat/memberRoutes.ts` — `joinForWebChat`, `joiningAccount`; `src/api/publicAccess.ts` — `factorRefusal`, `refuseSession`

### A web-chat invite on a shared browser asks for someone else's second factor, with no way to use your own account
- **Check:** the invite is opened at the public address in a browser where another account is signed in here without its second factor given; the page says the address asks for a second factor, shows only **Join**, and has no "Not you?" link or username and password form.
- **Cause:** a session short of its second factor is not named to the page, so the page did not offer the switch it offers beside a named one ("Not you? Sign in with your own account"), and hid the form.
- **Fix:** upgrade: the page offers **Sign in with another account** beside the missing factor. It signs the session here out first, as Hatchabot's own **Sign out** does (if that cannot be saved, the page says "Not signed out" and nothing changes: press it again in a moment), then shows an empty form; the sign-in joins as whoever signs in. Their own second factor is still asked for, as for anyone at the public address. Without upgrading: open Hatchabot and sign out there (**Cancel** on its second-factor prompt does it too), then open the invite again.
- **Fixed in:** `v2.211.0` (HB-0457)
- **Code:** `web/app/join.js` — `initWebChat`, `setWebMode`, `signOutForAnother`, `joinWebAccount`

### The invite page says another account is signed in in this browser now, and does not join
- **Check:** the page shows "Another account is signed in in this browser now, not the one this page was joining as." Someone signed in to Hatchabot in another tab or window of the same browser while the invite page was open.
- **Cause:** the page joins as the account it signed in (or the one the invite named when it opened). The browser now carries another account's sign-in, so the join is refused rather than made for the wrong person. The invite is not used.
- **Fix:** open the invite again: it says who you would join as, and offers **Sign in with another account** if that is not you.
- **Fixed in:** `v2.211.0` (HB-0457)
- **Code:** `web/app/join.js` — `postJoin`, `joinWebAccount`, `join`; `src/api/chat/memberRoutes.ts` — `joinForWebChat`, `ANOTHER_ACCOUNT_NOW`

### After signing in with Google on an invite page, it asks for your second factor
- **Check:** the invite is opened at the public address, you sign in with Google on it, and the page says the address also asks for your second factor; you have a second factor on your Hatchabot account, or owner rights.
- **Cause:** at the public address every account gives its own second factor before it is let in anywhere, and the join page's own Google sign-in is held to that too. The invite is not used.
- **Fix:** open Hatchabot (the button under the message), sign in with Google there and give your second factor, then come back to the invite and sign in with Google again. At the private address no second factor is asked.
- **Fixed in:** `v2.211.0` (HB-0457)
- **Code:** `src/api/chat/memberRoutes.ts` — `googleFactorRefusal`, `joiningAccount`; `web/app/join.js` — `joinWeb`

### A web-chat invite only offers "Sign in with Google", and someone with a username and password cannot join
- **Check:** this Hatchabot uses Google sign-in with password accounts as well (`HATCHABOT_AUTH=identity` and `HATCHABOT_LOCAL_ACCOUNTS=1`), and the person signs in with a username and password; or they are signed in here already and the page still asks for Google.
- **Cause:** before v2.179.0 the join page chose its sign-in by the install's mode alone: on a Google install it offered only Google, though Hatchabot would have taken their password account or the session they already had.
- **Fix:** upgrade: the page offers the password form where password accounts sign in, and **Join as …** when the browser is signed in here already. Or skip the link: in the agent's **Sharing** → **Members**, pick them from **Share with someone on this Hatchabot…** and the agent is on their home screen at once. Without upgrading, give them a Google account to sign in with, or add them on a chat app first and then use **Allow web chat…** in Members.
- **Fixed in:** `v2.179.0`
- **Code:** `web/app/join.js` — `initWebChat`, `setWebMode`, `joinWebAccount`; `src/api/chat/memberRoutes.ts` — `'/v1/invites/:code'`, `joiningAccount`; `src/orchestrator/members/roster.ts` — `webChatPeople`

### People on Discord or Slack were told the agent "no longer answers" there, but it still does
- **Check:** removing Discord or Slack from the agent answered "Its runtime could not be confirmed stopped", "busy" or "changed meanwhile", and the bot is still listed on the agent.
- **Cause:** the goodbye DMs went out before the removal took the agent's lock and stopped it, so a removal that was then refused had already told everyone.
- **Fix:** upgrade: the goodbye goes out only once the agent holds still and is stopped, just before its bot is parked. Tell those people it is still there, or remove it again.
- **Fixed in:** `v2.169.0`
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/channels/:kind'`; `src/orchestrator/channels/botChanges.ts` — `removeApp`; `src/orchestrator/channels/chatBots.ts` — `dmChannelPeople`

### A new agent on a pool bot answers messages that were sent to the bot's previous agent
- **Check:** the agent was just created (or brought back) on a bot from the pool that served another agent within the last day; its first replies answer messages sent before it existed. The service log has no `pool.updates_dropped` line for that bot at the lease, or has `pool.updates_not_dropped`.
- **Cause:** Telegram keeps a bot's unconfirmed updates for up to 24 hours. A pool bot released by one agent and leased to another still held what people had sent the first, and the new agent's gateway read them as its own.
- **Fix:** upgrade. A lease now confirms every waiting update before the new agent starts. `pool.updates_not_dropped` with "Conflict" means the previous agent's gateway was still polling the bot: stop it, then Change bot on the new agent.
- **Fixed in:** `v2.169.0`
- **Code:** `src/channels/telegramPool.ts` — `provision`, `#dropWaitingUpdates`

### Some members never got the "archived" or "removed" goodbye from an agent's bot
- **Check:** the agent has many members; the service log's `pool.farewell` line for it shows `failed` above 0.
- **Cause:** the goodbyes were sent in a plain loop that ignored Telegram's "Too Many Requests" answer, so on a large membership the ones past the rate limit were dropped.
- **Fix:** upgrade. A goodbye refused for the rate limit is sent again after the wait Telegram asks for, up to 30 seconds in all; those it still cannot reach are counted in `pool.farewell`. Tell them the new link yourself.
- **Fixed in:** `v2.169.0`
- **Code:** `src/channels/telegramPool.ts` — `#farewell`, `FAREWELL_WAIT_MS`

### After Detach Telegram, two agents answer on one bot (the detached agent's tile said Stopped)
- **Check:** the agent the bot was taken from showed Stopped, but `docker ps` lists its container as running; the bot then went to another agent from the pool, and each one's log shows it polling Telegram.
- **Cause:** Detach stopped the container only when the record said RUNNING. A record that had drifted to STOPPED while the container ran was trusted, and the bot went back to the pool with its old agent still polling it.
- **Fix:** stop the old container (Stop on its tile, or `docker stop` it). Since the fix Detach stops the container whatever the record says and confirms it stopped before the bot goes back; when it cannot, the bot stays and Detach says "It did not stop".
- **Fixed in:** `v2.171.0`
- **Code:** `src/api/chat/channelRoutes.ts` — the `'/v1/agents/:id/telegram'` delete route; `src/orchestrator/channels/botChanges.ts` — `removeTelegram`, `stopAndConfirm`; `src/orchestrator/coordination/quiesce.ts` — `stopAndConfirm`

### The Bot pool lists a bot in use by an agent that was deleted while its Telegram was being added
- **Check:** Settings → Messaging → Telegram → Bot pool shows a bot leased to an agent that no longer exists; that agent was deleted while Add Telegram was still finding it a bot.
- **Cause:** the attach checked the agent before it went looking for a bot and not after, so it saved the bot (row and token) on the deleted agent.
- **Fix:** upgrade; remove the bot from the pool and park it again to free it. Since the fix an attach that finds its agent gone (or no longer running or stopped) connects nothing and sends the bot back, and says so.
- **Fixed in:** `v2.171.0`
- **Code:** `src/api/chat/channelRoutes.ts` — the `'/v1/agents/:id/telegram'` post route; `src/orchestrator/channels/botChanges.ts` — `addTelegram`, `attached`

### "Who can reach it" says Invite only, and strangers can still knock
- **Check:** reopen the agent's Telegram tab: on an older release a save that failed left the select on your choice, and the tab drawn afresh shows the saved one. A brief error toast came at the time.
- **Cause:** the failure was only said in a toast, and the select kept the value that was not saved. Rich messages did the same.
- **Fix:** set it again once the service answers. Upgrade: a failed save puts the select back on the saved value.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/channels.js` — `chanAllowKnocks`, `chanRichMessages`, `chanSelectBack`

### A parked Discord or Slack bot left the pool for an agent that was being deleted
- **Check:** you connected a Discord or Slack bot to an agent and deleted the agent before the connect answered. The bot is no longer parked under ⚙ Settings → Messaging → Discord (or Slack), and no agent has it.
- **Cause:** the connect asked whether the agent could take an app only before the platform checked the token. Deleted meanwhile, the deleted agent got the channel and its stored token, and a parked bot taken for it left the pool.
- **Fix:** park the bot again with its token under ⚙ Settings → Messaging → Discord or Slack. Since the fix, the connect asks again once it holds the agent and answers "It was deleted.", and a parked bot stays parked.
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/channels/:kind'` (POST); `src/orchestrator/channels/botChanges.ts` — `connectApp`, `agentGone`

### The Telegram card shows the old bot's name or group warnings after Re-check and Change bot
- **Check:** the agent's Telegram card shows the old bot's name, or group warnings that are not true of the new bot, and you pressed Re-check just before changing the bot.
- **Cause:** a re-check that was waiting for Telegram's answer about the old bot wrote it over the new bot's details.
- **Fix:** press Re-check again. Since the fix, a re-check whose bot was changed meanwhile writes nothing and says "Its Telegram bot changed meanwhile — look again."
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/channels/:kind/recheck'`; `src/orchestrator/channels/botChanges.ts` — `recheck`; `src/orchestrator/channels/chatBots.ts` — `channelRechecks`

### Security → Agent exposure says "low" or "medium" for an agent shared on Discord, Slack or web chat
- **Check:** ⚙ Settings → Security → Agent exposure names the people on Discord or Slack under "can message it", yet gives no "N people can message it" reason, and an agent that writes a shared folder reads "medium"; people given web chat are marked "invited, not yet linked".
- **Cause:** the count of who can reach an agent read Telegram only. Discord and Slack members and web chat guests were left out of it, so a powerful agent shared outside Telegram never reached "high".
- **Fix:** upgrade. The count takes everyone let in on any chat app or given web chat, and the list marks only people who have none of these as not linked yet.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/health/posture.ts` — `computePosture`

### `hatchabot adopt --reuse-bot` gave the agent a pool bot, and the old bot was not taken over
- **Check:** adopt printed "already has a bot: @…" (or the web app's adopt took over its bot), but the new agent's Telegram tab names another bot, and Settings → Messaging has one spare fewer.
- **Cause:** adopt did not ask to skip the pool. With a spare bot there, the agent came up on it, and the step that hands over the old bot never ran.
- **Fix:** upgrade: `--reuse-bot` skips the pool, hands over the old bot before the workspace is copied, and stops (removing the new agent) if the agent does not wait for that bot. After the hand-over it waits for setup to finish, however long it takes, and counts the bot as refused only when setup asks for a bot again. If the agent fails to start, before the hand-over or after it, adopt says it "could not start" and why, removes it and copies nothing. The web app's adopt with "Take over its bot" does the same, and waits as long as the CLI (15 minutes) for setup; an agent not yet running then (setting up, rebuilding or stopped) is left to finish once its bot was handed over, by the web app and the CLI alike, and they say so (the CLI names `hatchabot setup-log <id>` to watch), rather than removing it. One still setting up before anything was handed over (its old bot, or a pasted token) is removed, as the CLI removes it, and it says so (or that the delete was refused, and why). For an agent already adopted on a pool bot: delete it (its pool bot goes back to the pool), then adopt again with `--reuse-bot`.
- **Fixed in:** `v2.178.0`
- **Code:** `src/cli.ts` — `'adopt'` (`skipPool`), `pollAgent`; `src/api/agents/agentSecretRoutes.ts` — `'/v1/agents/:id/channel-token'`; `web/app/create.js` — `doAdopt`, `pollAgent`

### `hatchabot create` with a pasted bot token says "is RUNNING" while the agent is still being set up, or `hatchabot adopt` removes the agent it just made
- **Check:** `hatchabot list` shows the agent PROVISIONING right after create said it was running; or adopt with a pasted token (`HATCHABOT_BOT_TOKEN` or the prompt) failed and removed the agent; or adopt stopped on "Telegram did not answer" and removed the agent.
- **Cause:** the server took the token and answered while the agent still showed the "waiting for a bot token" step. The CLI's first look after that took the old step as the end: create printed RUNNING, and adopt went on to copy the workspace into an agent still being set up. A first fix waited 30 seconds for setup to take the token up, so a slower setup (a busy machine, a slow Telegram) still read as a refused token. And "Telegram did not answer" (503) was taken as a wrong token.
- **Fix:** upgrade: the server marks the step answered when the token comes in, and shows the agent as setting up; setup clears the step when it takes the token, and asks again only if it turns the token down. The CLI waits for the agent to run, fail or ask again, however long setup takes. The CLI tells such a server by what its `/v1/config` says (`handover: 2`), not by timing: there, and in the web app's adopt and paste-a-token box (which talk to their own server), a 409 to a post sent again makes it read the agent, and a step still open means the first post never landed, so that 409 is the refusal and the agent is removed; a step answered is watched on. Against a server of v2.177 or before, which shows the step until setup takes the token and does not tell a refusal apart, a step that stays 30 seconds after the hand-over stops the CLI with the agent left to finish (watch `hatchabot setup-log <id>`), not removed; so does a post sent again after no answer that such a server answers 409 (it took the first). When the agent runs on another bot than the one handed over (by the server's name for it, not the workspace's account key), create and adopt say which, and that the pasted bot was not used. "Telegram did not answer" (502, 503 or 504), or a connection refused, reset or dropped before an answer (another error, such as an invalid address, is not), is sent again on its own, with the same token, after 2, 4 and 8 seconds, by the CLI, by the web app's adopt and by its paste-a-token box; the CLI asks for the token again only when the token itself is refused (400 or 422, which includes a spare pool bot's token); a 409 about the agent (it is not waiting for a token, or another token came in already) stops with that message. A post the server took already (a proxy's 504 lost its answer) is answered 202 again when it brings the same token; another token gets 409. "Go on without a bot" sent again is answered 202 again only where the step was answered so; an agent made web-only, that never waited, gets 409. create says RUNNING only once it is, and otherwise says what state the agent is in. adopt copies the workspace only into a running agent: when setup turns the token down, it says the agent "is PROVISIONING and waiting on you", removes it and copies nothing. Check the token with @BotFather and run adopt again. On an older release, wait for `hatchabot list` to show RUNNING before using the agent.
- **Fixed in:** `v2.178.0`
- **Code:** `src/cli.ts` — `'create'`, `'adopt'`, `pollAgent`, `HANDOVER_SAYS`, `HANDOVER_RETRY_MS`, `STEP_GRACE_MS`, `tokenTurnedDown`, `noAnswer`, `otherBotLine`; `src/api/machine/configRoutes.ts` — `'/v1/config'`; `src/orchestrator/reach/appConfig.ts` — `handover`; `src/api/agents/agentSecretRoutes.ts` — `'/v1/agents/:id/channel-token'`; `src/orchestrator/agentSecrets/botTokenStep.ts` — `sameTokenAgain`; `src/store/store.ts` — `telegramSkippedByOwner`; `web/app/create.js` — `handOverBot`; `web/app/connections.js` — `submitToken`

### An agent shows "Setup was interrupted — tap Retry" right after its bot token was pasted
- **Check:** the token was pasted (in the app, `hatchabot create` or `hatchabot adopt`) and accepted, and the agent's Setup log then has `reconcile.interrupted`, with no `channel.provisioned` after its last `channel.setup_required`. Either a setup or rebuild of that agent was still running when the token came in (a Retry, or setup still ending after it asked for the token), or Hatchabot restarted between the paste and setup.
- **Cause:** the server cleared the "waiting for a bot token" step when the token came in, outside setup. With a setup still running, the new setup was not started; after a restart, the token was gone, as it was held only in memory. Either way the agent was left setting up, with no step and nothing running, and the health sweep failed it.
- **Fix:** upgrade: the token is held on disk with the agent until setup takes it, and the step stays, marked answered, until then. A token that comes in while a setup or rebuild runs is taken by a setup right after it; so is "go on without one", which then ends web-only. Two answers at once: the first is taken and the other is refused. When another change holds the agent (an import, a move), setup waits for it, up to 30 minutes, rather than failing. After a restart, setup runs again with the held token; an answer whose token never got stored asks again, and the restart's note in Activity says which happened (or that setup goes on without a bot). Deleting the agent, or going on without a bot, drops a held token; a delete that is refused leaves it to setup, and a token posted while the agent is being deleted is told "It is being deleted." Held tokens are kept in memory and read from the store once, at start, all at once; one let go or taken while that read runs is not brought back by it. Adding a bot whose token cannot be stored, or whose setup then fails, lets the pasted token go, from memory and disk, before it answers. A held token also goes once the agent gets a bot another way (attached from the pool, or setup ends with another bot), so it never wins over the pool later. Adding a bot to an agent checks a pasted token (with Telegram, against other agents' bots and the pool's spares) before it is held, so a refused one is never stored. A step asked again after it was answered shows in Alerts again, even if it was cleared before; one put back because the token could not be stored is not asked again, so a Clear stands. On an older release, tap Retry and paste the token again.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/lifecycle/bootRecovery.ts` — `resumeBootOperations`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `resumeAnsweredSteps`; `src/orchestrator/agentSecrets/botTokenStep.ts` — `sameTokenAgain`; `src/api/agents/agentSecretRoutes.ts` — `'/v1/agents/:id/channel-token'`; `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/telegram'`; `src/channels/telegramManual.ts` — `pendingRef`, `loadHeld`, `waitingFor`, `heldBot`, `sameToken`; `src/orchestrator/provisioning/setup.ts` — `runProvisionSteps`; `src/orchestrator/lifecycle/operationsResume.ts` — `resumeBackground`, `tokenKept`; `src/store/store.ts` — `setAgentPendingAction`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `provisionWhenFree`

### Adding a bot, pasting a bot token or importing an agent with a bot waits for minutes, or never answers
- **Check:** Telegram, or a proxy in the way, was slow or down at the time (`curl -m 10 https://api.telegram.org` from the machine).
- **Cause:** the token is checked with Telegram, and that check had no deadline: a Telegram that did not answer, or answered slowly, held the request.
- **Fix:** upgrade: the check gives up after 10 seconds with "Telegram did not answer, so the token could not be checked. Try again in a moment." The token may be fine: try again once Telegram answers.
- **Fixed in:** `v2.178.0`
- **Code:** `src/channels/telegramManual.ts` — `verifyBotToken`, `TelegramUnavailableError`

### "That token didn't work" or "Too many token checks" while Telegram was down, for a token that is fine
- **Check:** the same token works a few minutes later, or `curl -m 10 https://api.telegram.org` from the machine failed or showed a proxy's error page at the time.
- **Cause:** any answer to the token check that was not a good bot counted as a wrong token: a proxy's 502 page, Telegram's own 5xx or its 429 (too many requests). Adding a bot to the pool also counted a check Telegram never answered as a failed try, so a few tries during an outage locked the person out of token checks for a while. Importing an agent said "Telegram rejected the bot token".
- **Fix:** upgrade: only Telegram's own "no" (401 or 404) means a wrong token. Anything else answers 503 with "Telegram did not answer, so the token could not be checked. Try again in a moment.", does not count against the person, and an import says to try it again. On an older release, wait until Telegram answers, and wait out "Too many token checks" if it shows.
- **Fixed in:** `v2.178.0`
- **Code:** `src/channels/telegramManual.ts` — `verifyBotToken`; `src/api/errorHandler.ts` — `installErrorHandler`; `src/api/chat/channelRoutes.ts` — `/v1/pool`; `src/orchestrator/channels/spareBots.ts` — `parkTelegram`; `src/orchestrator/transfer/transfer.ts` — `importAgent`

### A new agent made without a pool bot took one after its setup was interrupted
- **Check:** the agent was created with "use a pool bot" unticked, its setup then failed as interrupted ("Setup was interrupted — tap Retry") because Hatchabot restarted moments after it was made, and after Retry it has a bot from the pool instead of asking for a token.
- **Cause:** that the pool was to be skipped was held in memory until the setup had parked the agent for its token. A restart before that left a Retry that knew nothing of it.
- **Fix:** upgrade: it is kept in the database with the agent's row until the agent is parked for its token or has its bot. On an older release, remove the pool bot from the agent, which returns it to the pool, and add the bot you made.
- **Fixed in:** `v2.191.0`
- **Code:** `src/orchestrator/provisioning/setup.ts` — `provisionChannelOrGoWebOnly`, `SKIP_POOL`; `src/api/agents/lifecycleRoutes.ts` — `'/v1/agents'`

### After a restart during a bot change, starting the agent brings it up on the bot it gave back
- **Check:** Hatchabot restarted while an agent's Telegram, Slack or Discord bot was being removed or swapped. The agent is stopped, its page shows no bot (or the new one), and no rebuild is queued. After Start, the old bot answers again, or two agents answer on one bot. `docker exec <its container> openclaw config get channels` still names the old bot.
- **Cause:** a bot handed on stops the agent, gives the bot back, and then asks for the rebuild that writes the change into a new container. Only that last step said a rebuild was owed. A restart between the bot going back and the rebuild being asked for left a stopped agent with nothing owed, and Start ran its old container, which still held the old bot's token.
- **Fix:** upgrade: the rebuild is owed on the agent's record from the moment it is stopped for the handover, so its next start is a rebuild whatever happens in between. On an older release, press Rebuild instead of Start; if it was started already, Rebuild it now and check the pool for the bot it gave back.
- **Fixed in:** `v2.191.0`
- **Code:** `src/orchestrator/channels/chatBots.ts` — `stopForBotHandover`, `owedAfterHandover`; `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/telegram'`, `'/v1/agents/:id/channels/:kind/swap'`; `src/orchestrator/channels/botChanges.ts` — `removeTelegram`, `swapApp`; `src/orchestrator/provisioning/runtimeSpec.ts` — `recordApplied`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `rebuildOrOwe`; `src/orchestrator/lifecycle/power.ts` — `startStopped`

### Connecting a chat app erases a newer agent's setup form
- **Check:** start connecting an app, then close its dialog and open setup for another agent before the first request completes. A delayed close event or response must not clear the new credentials or replace its form.
- **Cause:** connection completion and native close cleanup used shared dialog state without checking the opening that owned them.
- **Fix:** capture the original target and opening, ignore stale completion for the new form, cancel older polling, and let late close events leave an already reopened dialog alone. Closed setup clears both inputs and paste text.
- **Fixed in:** `v2.188.1`
- **Code:** `web/app/channels.js` — `openChanSetup`, `chanConnect`, `chanShown`

### Slack or Discord admission reports success after a room-access write fails
- **Check:** the room-access helper returns an unsuccessful result while admitting a new member. The member must not be created or receive a successful admission message.
- **Cause:** admission handled thrown errors but ignored the helper's explicit false result.
- **Fix:** treat the unsuccessful result as a failed grant and remove newly unbound direct-message approval, while preserving an existing member's access.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/members/members.ts` — `grantRoomAccess`

### A revoked channel member remains in the gateway's approval store
- **Check:** the SQLite approval store contains a channel-prefixed identity while revocation removed only its plain identity. Check the affected account, not another account's approvals.
- **Cause:** SQLite revocation did not handle the prefixed identity spelling accepted by older gateway stores.
- **Fix:** remove both supported identity spellings in the affected account for Telegram, Slack and Discord, while preserving approvals for other accounts.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/members/members.ts` — `revokeMember`; `test/memberRevocationSafety.test.ts`

### Changing channel access overwrites another workspace file through a staging link
- **Check:** an old predictable configuration staging path is a symbolic or hard link to another file; changing membership or pairing policy alters that other file.
- **Cause:** several membership writers reused a predictable staging filename without exclusive creation.
- **Fix:** all those writers share random, exclusively created staging files with private permissions, atomic replacement and cleanup after failure.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/members/members.ts` — `WRITE_JSON_ATOMIC_JS`; `test/memberConfigWritesSafety.test.ts`

### Pairing stays open after overlapping policy updates
- **Check:** an older pairing-policy write finishes after a newer allowlist write, or after a rebuild invalidates the remembered policy; the next sweep incorrectly skips applying the allowlist.
- **Cause:** the older completion repopulated the policy memo despite concurrent writes or invalidation, so the memo no longer described the file.
- **Fix:** remember a policy only when its write had no overlap or invalidation. Otherwise the next sweep reasserts the policy on disk.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/coordination/dmPolicyMemo.ts` — `beginDmPolicyAssertion`, `forgetDmPolicy`; `src/orchestrator/members/members.ts` — `setDmPolicy`

### Removing Slack or Discord says it succeeded, but the old bot still answers
- **Check:** the runtime stop failed and the channel record disappeared; retrying removal returned not found.
- **Cause:** a failed stop prevented parking the bot but still deleted its credentials and channel record.
- **Fix:** upgrade. Removal now retains the connection and returns an error until it can confirm the runtime is stopped; retry when the runner answers.
- **Fixed in:** `v2.158.2` (#32)
- **Code:** `src/orchestrator/channels/chatBots.ts` — `stopForBotHandover`; `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/channels/:kind'`; `src/orchestrator/channels/botChanges.ts` — `removeApp`

### Add Telegram answered "Something went wrong" (a 500) on a double click
- **Check:** the agent's timeline shows one `channel.attached`; the second request's reply was a server error; the agent has one bot and works.
- **Cause:** the Telegram attach route ran outside the agent's lifecycle lock; the second click passed the "already has a bot" check and its insert threw as a server error.
- **Fix:** upgrade; nothing to repair. The second attach is refused in words now, as the Discord and Slack attach is.
- **Fixed in:** `v2.165.0`
- **Code:** `src/api/chat/channelRoutes.ts` — the `/v1/agents/:id/telegram` route; `src/orchestrator/channels/botChanges.ts` — `addTelegram`, `whileBusy`

### A new agent fails with "@bot already belongs to …" after a token was pasted for an earlier one
- **Check:** the token pasted for the earlier agent (while it waited for a bot) was a spare bot's, listed under Settings → Messaging → Telegram → Bot pool; that bot now shows in use by the earlier agent, and the later agent failed to start on it.
- **Cause:** the create-flow token paste did not refuse a pool bot's token; the pool row stayed unleased, so the pool leased the same bot to the next agent.
- **Fix:** delete the failed agent (its lease goes back) and make it again; the earlier agent keeps the bot. Since the fix the paste is refused: "a spare bot in the pool".
- **Fixed in:** `v2.165.0`
- **Code:** `src/api/agents/agentSecretRoutes.ts` — the `/v1/agents/:id/channel-token` route

### An agent's Telegram reports "not configured: unknown accountId … in multi-bot setup", though its bot answers
- **Check:** in the agent, `openclaw health --json`: the telegram channel says `configured: false` and lists two accounts, the current bot (connected) and an old one (`tokenStatus: missing`). Its `openclaw.json` has one account under `channels.telegram.accounts` and two telegram entries for this agent under `bindings`.
- **Cause:** the agent's bot was replaced after its first build. The setup replaced the account and added a route to the new bot, and left the route to the old one. Chat through the current bot kept working; anything that reads the channel's own status saw a dead channel.
- **Fix:** upgrade and Rebuild the agent: the setup now removes this agent's Telegram routes to any bot but its current one (all of them when it has no bot).
- **Fixed in:** `v2.198.0`
- **Code:** `src/openclaw/configWriter.ts` — `buildConfigCommands`, `hasBinding`; `scripts/telegram-live-helpers.mjs` — `readBindings`, `telegramHealth`; `test/telegramLiveHelpers.test.ts`

### Strangers could still knock on an agent's Telegram bot after its owner linked
- **Check:** the owner's first Telegram message was claimed, but the agent's Telegram door stayed on `pairing` (its config's `dmPolicy`) while a Discord or Slack invite window was open on the same agent.
- **Cause:** when a claim window closed, any other open window on the agent kept the door open, even one for another chat app.
- **Fix:** it closes by itself when the other window ends. Since the fix, only the same chat app's windows hold its door open.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/members/claim.ts` — `claimFirstContact`, `restoreDoor`

### The owner's first message to a new bot was never claimed
- **Check:** the agent's activity shows "its pairing requests could not be read; trying again" (`claim.read_failed`), or (before the fix) the claim window stayed listed with nothing watching it. The person messaged the bot and was never let in.
- **Cause:** a read of the pairing requests that threw (a `docker exec` that failed) ended the watcher, and the window it was watching stayed stored.
- **Fix:** let them in from Alerts, or send a new invite. Since the fix, a failed read (or approve) is tried again on the next round, and said once.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/members/claim.ts` — `claimFirstContact`; `src/orchestrator/members/pairingRequests.ts` — `listPairingRequests`

### Telegram attached to a stopped agent: the owner's first message was not claimed, and a "That's me" card came instead
- **Check:** Telegram was attached (or a guest invited) while the agent was stopped, rebuilding or starting; its activity shows "the first-contact window closed" about 30 minutes later, before or soon after it started.
- **Cause:** the 30 minutes of the window ran from the attach, with the agent down, and nothing could be claimed until it ran.
- **Fix:** tap **That's me** on the card, or **Let them in again** under Members. Since the fix the window's time runs only while the agent is up: down, a window for a named guest waits for it (a week at most, then it ends with "the first-contact window was given up"). A window open to anyone (a new bot waiting for its owner's first message) waits at most an hour from when it opened, so a stranger writing days later never becomes the owner; it ends with "the first-contact window ended: the agent was down past the hour…", and the owner opens a new one once the agent is up. While it is down the stored window is kept open past the next look, so a rebuild that ends between two looks still opens the door; once it is up the door is opened again, and the stored window runs to the same end, so another guest's window closing does not shut the door early. A window closed by hand while the agent is down ends there ("the first-contact window was closed elsewhere"). A move while the window waits is waited out like a rebuild: a move that is undone leaves the window as it was. Once a move has finished and the agent is up on the new machine, the window ends there ("the agent moved to another machine") and the door on the new machine is put back to rest (members only): open a new window, which watches the new machine.
- **Fixed in:** `v2.178.0`
- **Code:** `src/orchestrator/members/claim.ts` — `claimFirstContact`, `followDeadline`, `restoreDoor`; `src/store/store.ts` — `activeOperationFor`

### The bot census called a rebuilding agent's bot reclaimable
- **Check:** `hatchabot bots` listed a bot as reclaimable while its agent was being built or rebuilt; with live checks, the census polled that bot.
- **Cause:** only a running or sleeping agent's bot counted as in use; a build in progress may still have its gateway polling.
- **Fix:** don't reclaim it; run the census again once the build is done. Since the fix, only an agent at rest (stopped by hand, archived, failed) leaves its bot reclaimable, and a bot in use is never polled.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/channels/bots.ts` — `auditBots`

### Correcting an invitation admits the previous person or removes the corrected window
- **Check:** reopen an unlinked member's invitation with a corrected handle while its earlier watcher is reading or approving a pairing request; the earlier person is linked or the new window disappears.
- **Cause:** the watcher checked for replacement only before asynchronous work, and identified windows by their deadlines, which could be equal.
- **Fix:** use a build with this fix. Each window has its own generation, checked after reads and approvals. An obsolete approval is removed unless a current member legitimately owns that identity; the replacement window is preserved.
- **Fixed in:** `v2.185.1` (HB-0692).
- **Code:** `src/orchestrator/members/claim.ts` — `claimFirstContact`; `src/orchestrator/members/members.ts` — `settleAccessInTurn`; `src/store/memberStore.ts` — `openPairingWindow`, `src/store/store.ts` — `pairingWindows`

### A channel identity changes owner while its admission is pending
- **Check:** Approve a pending Telegram identity as yourself while another account claims it, or while your owner seat becomes bound to another identity.
- **Cause:** Admission checked identity ownership only before waiting and could persist an account link after seat binding failed.
- **Fix:** Recheck identity and agent context after approval, commit account linking and seat binding together, and remove the just-granted channel access when admission fails. Until HB-1708 that recheck ran just before the linking transaction, not in it, so another account linking the same Telegram at that moment left two accounts with one recovery destination; it now runs under the database's write lock with the link.
- **Fixed in:** `v2.186.0` (HB-0718); the same-moment case — `v2.204.0` (HB-1708). Live voice/browser acceptance remains required where applicable.
- **Code:** `src/orchestrator/members/members.ts` — `admitMember`; `test/memberRaces.test.ts`

### Member admission races a stop, revoke or lifecycle operation
- **Check:** Approve a pairing, add a known member or accept a known-identity invite while a lifecycle action or revocation is pending.
- **Cause:** Those admission paths did not share the lifecycle exclusion used by revocation; failed partial grants could outlive the invite attempt.
- **Fix:** Serialize admission with lifecycle changes, recheck the destination after waits, and roll back partial channel grants without consuming a refused invite.
- **Fixed in:** `v2.186.0` (HB-0719); live voice/browser acceptance remains required where applicable.
- **Code:** `src/api/routes.ts`; `src/orchestrator/members/members.ts`

### Copying an invite opens the next invitation's knock window
- **Check:** Start copying or sharing one Telegram invite, then open another invite before the clipboard or native share operation finishes.
- **Cause:** The completion read the global current invitation instead of the one actually shared.
- **Fix:** Capture the invitation and its view lifetime; open a knock window only while that exact invitation is still current.
- **Fixed in:** `v2.186.0` (HB-0729); live voice/browser acceptance remains required where applicable.
- **Code:** `web/index.html`

### A queued invitation opening disappears after an earlier dialog closes
- **Check:** In a queued/programmatic reopen, hold the newer invitation API response and deliver the previous dialog's close event. The newer response is discarded, leaving no dialog or invitation to share. Separate ordinary user-click timing has not been established as a trigger.
- **Cause:** Close cleanup cleared the current request while the dialog was closed, without checking whether that request was the opening previously displayed.
- **Fix:** Cleanup now identifies the displayed opening. An older close event preserves a newer pending request; closing the displayed invitation still cancels that opening.
- **Fixed in:** `v2.186.0` (HB-0740).
- **Code:** `web/app/panels.js` `invite` `shareInviteTg`

### "Too many token checks" when parking a spare bot after Discord or Slack was busy
- **Symptom:** parking a spare Discord bot or Slack app answers "Too many token checks — wait a few minutes and try again.", right after a few "Discord is busy right now" answers.
- **Check:** the earlier attempts were busy answers from the platform, not refusals of the token.
- **Cause:** busy answers were counted as bad tokens.
- **Fix:** wait out the 15-minute window, or upgrade.
- **Fixed in:** `v2.191.0` (HB-0993).
- **Code:** `src/api/chat/channelRoutes.ts` — the park route; `src/orchestrator/channels/spareBots.ts` — `park`

### A removed spare bot comes back, or a bot is in neither the agent nor the spare list
- **Symptom:** a spare Discord bot or Slack app you removed reappears (then "That parked bot has lost its token"), "take a spare" fails on a bot in use, or after two quick bot changes a bot is in neither the agent nor the spare list.
- **Check:** the spare is listed but its pool secret is missing, or it is also some agent's channel; or a `channel.swapped` event's `from` is not the bot the previous change moved to.
- **Cause:** a re-check or a swap that answered late wrote over a newer change.
- **Fix:** delete the stale spare, or park the lost bot again from its token; or upgrade.
- **Fixed in:** `v2.191.0` (HB-0987, HB-0988).
- **Code:** `src/api/chat/channelRoutes.ts` — the pool re-check and swap routes; `src/orchestrator/channels/spareBots.ts` — `recheck`; `src/orchestrator/channels/botChanges.ts` — `swapApp`

### A Discord or Slack bot change said it worked, but the old bot is gone or still answers
- **Symptom:** a swap to a spare bot reported success while the agent's machine was unreachable; the old bot is gone from the spares, or still answers.
- **Check:** a `channel.park_failed` event that says "would not stop".
- **Cause:** the swap committed before it knew the agent had stopped.
- **Fix:** park the old bot again from its token, or upgrade.
- **Fixed in:** `v2.191.0` (HB-0997).
- **Code:** `src/api/chat/channelRoutes.ts` — the swap route; `src/orchestrator/channels/botChanges.ts` — `swapApp`

### After a bot change or a rename, the agent stops answering in its servers or rooms
- **Symptom:** after changing to a spare bot, the agent no longer answers in servers while "every server it is in" is selected; or rooms set to Off come back as "every server" after a rename or Sync name.
- **Check:** the card lists no servers and the swap's warning said they could not be read; or a `channel.renamed` event just after a rooms change.
- **Cause:** the swap dropped the rooms it could not list; a rename wrote its old copy of the settings.
- **Fix:** Re-check, then Rebuild; or set the rooms again. Upgrading prevents both.
- **Fixed in:** `v2.191.0` (HB-0998, HB-0890).
- **Code:** `src/api/chat/channelRoutes.ts` — the swap route; `src/orchestrator/channels/botChanges.ts` — `swapApp`; `src/orchestrator/channels/chatBots.ts` — the rename

### "Anyone can knock" is on, but new people get no knock card
- **Symptom:** the switch shows on, and messages from people not yet in are still dropped.
- **Check:** a `channel.dm_policy` event with `failed:<code>` after `agent.allow_knocks on:true`.
- **Cause:** the running bot's policy write failed and was ignored.
- **Fix:** Rebuild the agent; or upgrade and turn it on again, which now says when the bot did not take it.
- **Fixed in:** `v2.191.0` (HB-0995).
- **Code:** `src/api/chat/channelRoutes.ts` — the allow-knocks route; `src/orchestrator/channels/pairingChanges.ts` — `setAllowKnocks`; `src/orchestrator/members/members.ts` — `writeDmPolicy`

### After Unlink Discord, an agent that was moving still answers that account
- **Symptom:** an agent that was moving or rebuilding during Unlink Discord still answers your Discord account, and unlinking again finds nothing.
- **Check:** a move or rebuild event overlapping the unlink.
- **Cause:** the unlink scrubbed the copy being moved away from, not the one the move kept.
- **Fix:** remove the person from that agent's members, or upgrade.
- **Fixed in:** `v2.191.0` (HB-1090).
- **Code:** `src/api/chat/channelRoutes.ts` — the Discord unlink route; `src/orchestrator/members/roster.ts` — `forgetDiscord`

### Deleting or archiving an agent with many members takes minutes
- **Symptom:** delete, archive or taking Telegram off an agent takes minutes, and other changes to it say it is busy.
- **Check:** a `pool.farewell` line with a large `failed` count.
- **Cause:** the farewell to each member waited on a slow Telegram with no limit in all.
- **Fix:** wait, or upgrade.
- **Fixed in:** `v2.191.0` (HB-0989).
- **Code:** `src/channels/telegramPool.ts` — the farewell

### One agent's Telegram room shows another agent's group
- **Symptom:** after Find rooms on one agent and a switch to another, the second agent's Telegram room shows a group of the first; saved, it answers in the first agent's group.
- **Check:** the room id on the second agent is one of the first agent's groups.
- **Cause:** the answer was written into whatever room controls were on screen.
- **Fix:** set the right room back and save; after upgrading the answer goes only to the agent it was asked for.
- **Fixed in:** `v2.191.0` (HB-0990).
- **Code:** `web/app/channels.js` — `chanFindRooms`

### Someone joined by an invite, but the agent never answers their first message
- **Symptom:** someone joined by an invite link and saw "You're in 🎉", but the bot never answered their first message; their member row shows they never wrote, and the invite is used up.
- **Check:** the agent was stopped, asleep, being rebuilt or set up when they joined, and there is no pairing_windows row for that member.
- **Cause:** the first-message window was opened only for a running agent.
- **Fix:** before upgrading, start the agent, then Members → "Let them in again". After upgrading a sleeping agent is woken; a stopped one waits for its owner, and an invite that names nobody says `<agent> isn't running right now. Ask its owner to start it, then open this invite again: it is still good.`
- **Fixed in:** `v2.191.0` (HB-0992).
- **Code:** `src/orchestrator/members/invitations.ts` — `joinOnApp`, `waitsForItsOwner`, `knownOn`, `wakeForJoin`, `resumePendingJoins`; `src/orchestrator/members/claim.ts` — `claimFirstContact`, `windowRanOut`

### A pool bot that serves an agent is called "Hatchabot (unassigned)"
- **Symptom:** in Telegram, a pool bot that serves an agent is named "Hatchabot (unassigned)".
- **Check:** the agent's Telegram card names that bot, and the pool shows it leased to that agent.
- **Cause:** the sweep's idle-name write, waiting on Telegram, landed after the name the agent's lease had set.
- **Fix:** before upgrading, press Sync name on the agent's Telegram card. After upgrading it does not happen.
- **Fixed in:** `v2.191.0` (HB-1035).
- **Code:** `src/channels/telegramPool.ts` — `#applyDisplayName`, `#writeDisplayName`, `#stillQueued`, `retryPendingNames`

### A bot says it now serves an agent, then that it won't reply any more
- **Symptom:** in a pool bot's chat, "this bot is now …" is followed by "… so it will not reply here any more.", yet the bot answers for a new agent.
- **Check:** the bot's old agent was deleted or archived at about the time a new agent took it.
- **Cause:** the bot was let go before its goodbye had gone out, and another agent took it in between.
- **Fix:** nothing is broken: the new agent replies. Tell the members to ignore the goodbye. After upgrading it does not happen.
- **Fixed in:** `v2.191.0` (HB-1048).
- **Code:** `src/channels/telegramPool.ts` — `release`, `#farewell`

### The spare bot count is one short after an attach was refused
- **Symptom:** the pool's spare count is one short, and its roster shows a bot leased to an agent that has no Telegram card.
- **Check:** the agent's trace shows a Telegram attach refused because the agent was busy.
- **Cause:** the spare taken for the attach was kept leased when the attach was refused.
- **Fix:** before upgrading, add Telegram to that agent again (it takes the same bot), or remove the leased bot from the pool. After upgrading it does not happen.
- **Fixed in:** `v2.191.0` (HB-1131).
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/telegram'`; `src/orchestrator/channels/botChanges.ts` — `addTelegram`, `giveBack`; `src/channels/telegramPool.ts` — `returnUnused`

### A spare Discord bot taken for an agent shows no servers
- **Symptom:** after taking a spare Discord bot (or Slack app), its card shows no servers or rooms, though the bot is in them.
- **Check:** Discord or Slack listed no servers at the moment it was taken.
- **Cause:** an empty listing replaced the servers the spare was known to be in.
- **Fix:** before upgrading, press Re-check on the card, then Rebuild. After upgrading it does not happen.
- **Fixed in:** `v2.191.0` (HB-1154).
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/channels/:kind'`; `src/orchestrator/channels/botChanges.ts` — `connectApp`

### "Too many token checks" after Discord or Slack could not be reached
- **Symptom:** `Too many token checks — wait a few minutes and try again.` right after a few `Couldn't reach Discord. Check this machine's internet connection and try again.` (or Slack).
- **Check:** the machine was offline, or the platform unreachable, during those tries.
- **Cause:** each unreachable try was counted as a refused token.
- **Fix:** before upgrading, wait a few minutes once the connection is back. After upgrading it does not happen.
- **Fixed in:** `v2.191.0` (HB-1155).
- **Code:** `src/channels/connector.ts` — `callJson`

### "Anyone can knock" is on, but new people are turned away
- **Symptom:** "Anyone can knock" is on, but new people's messages are dropped and no join requests appear.
- **Check:** it was turned on while the agent was rebuilding (or starting, or moving).
- **Cause:** the door was opened only on an agent that was running when the setting changed.
- **Fix:** before upgrading, turn it off and on again while the agent runs, or Rebuild. After upgrading the door opens once the agent is free; if the timeline then says `anyone may knock, but its <app> did not take the change once the agent was free again …`, Rebuild it once its machine answers. Until `v2.193.0` a restart of Hatchabot during that wait lost it, and the door stayed shut until the next build; since then the next start opens it.
- **Fixed in:** `v2.191.0` when new people are turned away after enabling knocks during a rebuild (HB-1156); `v2.193.0` for a restart during the wait (HB-1264).
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/allow-knocks'`; `src/orchestrator/channels/pairingChanges.ts` — `setAllowKnocks`; `src/orchestrator/channels/knocks.ts` — `openDoor`, `openDoorWhenFree`, `resumeKnockDoors`

### Re-check says the Telegram token was refused, but the bot still answers
- **Symptom:** Re-check on an agent's Telegram card says `Telegram refused the bot token. Add the bot again with a fresh token from @BotFather.` while the bot still replies in Telegram.
- **Check:** Telegram was rate-limiting or down at the time.
- **Cause:** Re-check read any answer that was not ok as a refusal.
- **Fix:** before upgrading, wait and Re-check again; don't replace the token. After upgrading it says `Telegram did not answer properly just now (…), so the bot was not checked. Try again in a minute.`
- **Fixed in:** `v2.191.0` (HB-1038).
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/channels/:kind/recheck'`; `src/orchestrator/channels/botChanges.ts` — `recheck`; `src/channels/telegramManual.ts` — `telegramRefusedToken`

### "This invite was already used" on a second press of Join
- **Symptom:** "This invite was already used. Ask for a new one." on pressing Join again.
- **Check:** the person is already listed as a member.
- **Cause:** signing in right after the join failed, and the page hid the join that had gone through.
- **Fix:** open Hatchabot and sign in with Google.
- **Fixed in:** `v2.191.0` (HB-1148).
- **Code:** `web/app/join.js` — `joinWeb`

### A good invite link is called invalid
- **Symptom:** "This invite link isn't valid. Ask the person who sent it for a new one." on a link that works later.
- **Check:** reloading later works, or the service's log shows 429s for /v1/invites.
- **Cause:** a read that failed, or was refused for too many tries, was shown as an invalid invite.
- **Fix:** wait a minute and reload.
- **Fixed in:** `v2.191.0` (HB-1034).
- **Code:** `web/app/join.js` — `init`

### A Slack or Discord join says the agent isn't running
- **Symptom:** "The agent isn't running right now — ask the owner to start it, then message it." on a Slack or Discord join while the agent runs.
- **Check:** the agent's card shows it running.
- **Cause:** the app gave no link to open.
- **Fix:** look for the agent under Apps in the Slack workspace, or in the Discord server's member list.
- **Fixed in:** `v2.191.0` (HB-1218).
- **Code:** `web/app/join.js` — `join`

### A Discord or Slack member shows "hasn't messaged yet"
- **Symptom:** a member who joined on Discord or Slack is shown "hasn't messaged yet", and Let them in again is refused.
- **Check:** the member has a Discord or Slack id in `/v1/agents/:id/members` `identities`.
- **Cause:** only Telegram's id counted as linked.
- **Fix:** nothing to do: before upgrading, ignore it; after upgrading it shows the app.
- **Fixed in:** `v2.191.0` (HB-1045).
- **Code:** `web/app/panels.js` — `renderEditMembers`

### A join request comes back after "Not now", then goes after half a minute
- **Symptom:** after "Not now" the request card (or "Someone wants to join") comes back, then goes after about 30 s; pressing Not now again says "That request is no longer pending".
- **Check:** it is gone 30 s after the turn-away (the server reuses a knock answer for `HATCHABOT_KNOCK_CACHE_MS`, 30000 by default).
- **Cause:** the turn-away cleared the knock cache before turning the request away, so a read during it saw the request still there and was kept.
- **Fix:** before upgrading, wait half a minute. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1302).
- **Code:** `src/api/chat/channelRoutes.ts`; `src/orchestrator/channels/knocks.ts` — `forgetKnocks`, `cachedKnocks`

### The owner is told twice of one person knocking
- **Symptom:** the owner gets the same "someone is knocking" notice twice or more for one person.
- **Check:** the service log shows a failed or empty pairing read between the two notices.
- **Cause:** a failed read was taken as an empty list, so the knock already told was forgotten.
- **Fix:** upgrade.
- **Fixed in:** `v2.191.0` (HB-1050).
- **Code:** `src/orchestrator/members/pairingRequests.ts` — `listPairingRequests`; `src/orchestrator/channels/knocks.ts` — `pairingRequestsFor`, `pairingRequestsOn`, `sweepPendingPairings`

### Letting someone in says their request is no longer pending, though they just messaged
- **Symptom:** pressing Let in (or That's me) on a request says "That request is no longer pending. Ask them to message again." while their message is waiting; on an agent with two apps, approving from the manager or `hbt` without `--kind` said a Discord request was no longer pending. After upgrading it says "Couldn't read the requests waiting at the agent's door just now — try again in a moment."
- **Check:** the request still shows in the agent's requests a moment later; the agent is running; `hatchabot doctor` reports Docker on its machine.
- **Cause:** the requests were read loosely: a docker exec that failed, or a pairing store OpenClaw was writing or that could not be read, was taken as no requests at all, and the app a code belongs to was found by a loose read too.
- **Fix:** before upgrading, press again in a moment. After upgrading the message says the read failed; press again, and if it keeps failing run `hatchabot doctor` and check the agent's state.
- **Fixed in:** `v2.191.0` (HB-1050).
- **Code:** `src/orchestrator/members/members.ts` — `admitMember`, `pendingRequests`; `src/orchestrator/members/pairingRequests.ts` — `pairingListShell`, `listPairingRequests`, `pairingListAnswer`, `PAIRING_DB_JS`; `src/orchestrator/channels/knocks.ts` — `kindForCode`

### A copied Telegram invite said the door was open, but the first message never knocked
- **Symptom:** an invite was copied and said the door was open, but the person's first message never showed as a knock; or, after two quick presses, the window the second press reported open was gone. After upgrading: "Couldn't open the agent's door for their message just now — copy the invite again in a moment."
- **Check:** invite.knock_window_failed in the log (after upgrading), or a failed door write at copy time.
- **Cause:** the window was recorded even when writing the door policy into the container failed, and a press whose write failed put back the window it found over a later press's.
- **Fix:** upgrade and copy the invite again; on the 409 ("…has no Telegram set up…"), rebuild the agent.
- **Fixed in:** `v2.191.0` (HB-0953).
- **Code:** `src/orchestrator/members/claim.ts` — `holdDoorForKnocks`, `closeKnockWindow`; `src/orchestrator/members/invitations.ts` — `holdKnockWindow`

### Joining through a named invite takes a minute while Telegram is down
- **Symptom:** a known member's join through a named invite takes a minute or more while Telegram is down or slow.
- **Check:** the member is already in several other agents.
- **Cause:** each bot was asked in turn with its own 5 s timeout.
- **Fix:** upgrade (the look ends within 10 s, the bot tokens' reads included); before that, wait for Telegram.
- **Fixed in:** `v2.191.0` (HB-1146).
- **Code:** `src/orchestrator/members/invitations.ts` — `handleOf`

### A new agent, or one after Change bot, is set up on a spare bot that is dead
- **Symptom:** the agent runs and its Telegram bot never answers, while Settings → Messaging → Telegram shows another spare that works.
- **Check:** Settings → Messaging → Telegram says of the agent's bot "Telegram rejects this token" (it was deleted at @BotFather, or its token was reset there), or that this server no longer has its token.
- **Cause:** the next spare was given by name, with no look at whether Telegram still takes its token.
- **Fix:** on the agent, **Change bot**, and take the dead spare out (**Remove**). After upgrading a dead spare is passed over (the service log has `pool.dead_spare_skipped` with its name) and the next one is taken; with none that works, a new agent asks for a bot token, and Change bot says there is no spare that works. While Telegram does not answer, a spare is given as before.
- **Fixed in:** `v2.212.0` (HB-2139).
- **Code:** `src/channels/telegramPool.ts` — `TelegramPoolProvisioner`; `src/channels/telegramManual.ts` — `telegramRefusedToken`

### Re-check says to delete a spare Telegram bot that works
- **Symptom:** Re-check on a spare bot says "Telegram refused this token: the bot was deleted or its token reset at BotFather. Delete it here." for a bot that works.
- **Check:** Re-check again a few minutes later, or check the token at BotFather: a working bot means it was an outage or a rate limit.
- **Cause:** any getMe answer that was not a bot (a 429, a 5xx, an outage page) was read as a refused token.
- **Fix:** before upgrading, don't delete the bot; re-check later. After upgrading an outage reads "Telegram did not answer properly just now (…), so the bot was not checked. Try again in a minute."
- **Fixed in:** `v2.191.0` (HB-1260).
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/pool/:username/recheck'`; `src/orchestrator/channels/spareBots.ts` — `recheckTelegram`; `src/channels/telegramManual.ts` — `telegramRefusedToken`

### The bot inventory shows every bot dead at once
- **Symptom:** Settings' bot inventory shows every bot ❌ with "Telegram rejects this token." at once, and spares get a Remove button.
- **Check:** open the inventory again a few minutes later, or Re-check one bot.
- **Cause:** a 429 (the inventory asks about every bot in a burst) or an outage was read as a dead token.
- **Fix:** before upgrading, remove nothing and reload later. After upgrading those bots show ❓ unknown.
- **Fixed in:** `v2.191.0` (HB-1261).
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/bot-inventory'`; `src/channels/telegramManual.ts` — `telegramRefusedToken`

### A member given web chat cannot be let in again on their chat app
- **Symptom:** a member who joined by a Telegram (or Discord, Slack) invite and has not written yet shows as web chat only, with no "hasn't messaged yet" and no **Let them in again**; or Let them in again says "We do not know which app they joined with, so the door would open to whoever messages first. Give their @handle and only they are let in." though they joined on an app.
- **Check:** in `/v1/agents/:id/members` the member has `webChat: true`, no `channelUserId` and empty `identities`, and a web-chat invite was redeemed for them after the app one; since the fix the row has `joinedByAppInvite: true`.
- **Cause:** the newest invite they redeemed was taken as the one they joined by, and a web-chat invite opens no chat app; the page took anyone with web chat and no app id for web chat only.
- **Fix:** before upgrading, give their @handle when asked. After upgrading nothing is needed; someone removed and let back in for web chat alone is asked for their @handle: give it.
- **Fixed in:** `v2.191.0` (HB-1136).
- **Code:** `src/store/memberStore.ts` — `inviteJoinFor`; `src/orchestrator/members/invite.ts` — `redeemInvite`; `src/orchestrator/members/roster.ts` — `list`, `reopen`; `web/app/panels.js` — `renderEditMembers`

### My first message to a new agent's bot showed as a stranger's request
- **Symptom:** your own first message to a new agent's bot, or an invited person's, shows as a request to approve ("🔑 … wants to talk to …", with "That's me" or "Let them in" under Alerts).
- **Check:** Hatchabot restarted (a deploy or a reboot) within the half hour after the bot was set up or the invite was redeemed.
- **Cause:** the watch for that first message ran only in memory.
- **Fix:** before upgrading, press "That's me" (the owner) or "Let them in". After upgrading the watch goes on after a restart for the time it had left; when an invite's time ran out while Hatchabot was down, it is not opened again and you are told: let them in under Alerts if their message waits there, or press **Let them in again** and ask them to write again.
- **Fixed in:** `v2.191.0` (HB-0838).
- **Code:** `src/orchestrator/members/claim.ts` — `claimFirstContact`, `resumeFirstContacts`; `src/orchestrator/members/invitations.ts` — `joinOnApp`, `resumePendingJoins`; `src/orchestrator/lifecycle/bootRecovery.ts` — `resumeBootOperations`

### A good Slack token is refused, then token checks are refused for a while
- **Symptom:** adding a Slack bot says `Slack refused the bot token (503)` or `(ratelimited)` though the token is right, and later checks are refused for a while.
- **Check:** Slack's status page shows trouble, or the same token goes through minutes later.
- **Cause:** a rate limit or outage was read as a refused token and counted against the token-check allowance.
- **Fix:** before upgrading, wait out the allowance and try again. After upgrading it says `Slack did not answer properly just now (…), so the bot token was not checked. Try again in a minute.` and nothing is counted.
- **Fixed in:** `v2.191.0` (HB-1262).
- **Code:** `src/channels/slack.ts` — `slackConnector`, `slackUnanswered`

### "Anyone can knock" is on, but new people get no answer from the bot
- **Symptom:** an agent's chat apps show "Anyone can knock" on, and someone new who writes to its bot gets nothing: no code, no request under Alerts.
- **Check:** the setting was turned on while the agent was stopped (or a rebuild was under way and Hatchabot restarted). In the agent's `openclaw.json`, the bot's `dmPolicy` is still `allowlist`.
- **Cause:** the door is written on the running agent when the setting is pressed. A stopped agent had nothing to write to, and a Start runs the config it stopped with, so the door stayed shut until the agent's next rebuild.
- **Fix:** before upgrading, turn the setting off and on again while the agent runs, or rebuild it. After upgrading, the sweep that looks for knocks opens the door of every running agent that has the setting on, within a few minutes of its start, and says so on its timeline.
- **Fixed in:** `v2.199.0` (HB-1264).
- **Code:** `src/orchestrator/channels/knocks.ts` — `sweepPendingPairings`, `openDoor`

### An agent is stopped after its chat bot was changed or detached, and nothing says why
- **Symptom:** after a Detach or a Change bot, the agent stays stopped and does not come back. Hatchabot restarted (an upgrade, a reboot) around that time.
- **Check:** the agent's timeline has the bot change but no rebuild after it; since the fix it has "a change of its chat bot was cut off by a restart of Hatchabot", and Alerts shows the same.
- **Cause:** a bot is handed on only once the agent is stopped, and its rebuild starts it again at the end. A restart in between left only the owed rebuild on record, for its next Start.
- **Fix:** look at the agent's chat apps (its Telegram, Discord and Slack tabs), repeat the change if it did not go through, then press Start: it rebuilds onto the bot its record names.
- **Fixed in:** `v2.199.0` (HB-1481): the cut-off is said on the timeline and in Alerts.
- **Code:** `src/orchestrator/channels/chatBots.ts` — `stopForBotHandover`, `handoversCutOff`

### Someone you invited shows twice in Members, and you were told they never messaged
- **Symptom:** you invited a person by name, let them in under Alerts, and Members now lists them twice; half an hour later a note says they "never messaged".
- **Check:** one row is linked to the sender on the app where they knocked. The invited row still waits for that app.
- **Cause:** the invite's window takes only the handle it names. A let-in under Alerts made a new member of the person, and the seat the invite had made stayed unlinked.
- **Fix:** for existing duplicates, under **Sharing → Members**, ask the person which chat account they use and check which row has it. Keep any row used to sign in or for web chat. If the other row has no chat or account access, remove that empty duplicate. If the chat is on a separate chat-only row, agree a time with the person, remove that chat-only row, then use **Let them in again** on the retained seat and have them message from their verified handle. Check their chat access and web sign-in before considering it resolved. If either row has other linked apps, identify those with the person before removing it.
- **For a new knock:** compare the name and handle on the button with the invitation you sent. If two invitations expect the same handle, neither seat is offered, even when the display names differ. **Someone else** creates a separate member. If the window was reopened, refresh Alerts and confirm the current invitation.
- A handle entered in the Telegram invite dialog belongs to Telegram. Choosing another app leaves that link available. Use Telegram to redeem it or explicitly approve the person's knock on the other app after checking their identity.
- Confirming a guest on your agent links only that seat. For their own manager and account recovery, the person signs in and links their own chat account. If a manager was already set up using the wrong identity, disconnect that identity and pair the correct account before using it for private messages.
- **Fixed in:** `v2.199.0` for a single Telegram invite; Slack, Discord and overlapping named invitations are fixed in `v2.208.0` (HB-1519).
- **Code:** `src/orchestrator/members/members.ts` — `waitingInvitees`, `admitMember`; `web/app/cards.js` — `renderV2Joins`

### Someone invited to a sleeping agent was never let in
- **Symptom:** you are told `⏳ Someone opened your invite to "<agent>", but no message from them was let in.`, though the person says they wrote to the agent.
- **Check:** the agent was asleep when they joined, the invite named nobody, and they had sent the agent's Telegram bot a direct message before opening the invite.
- **Cause:** such a join's window passes over everyone who had direct messages waiting for the bot, as one of them might have got in first; you, and anyone already let in on the agent, are never among them.
- **Fix:** open the agent → Sharing → Members, press **Let them in again**, and ask them to write again; to be sure only they get in, give their @handle when it asks (from `v2.193.0`; before it, invite them by their @handle).
- **Fixed in:** `v2.191.0` (HB-1221).
- **Code:** `src/orchestrator/members/invitations.ts` — `wroteBeforeJoin`, `neverMessaged`; `src/orchestrator/channels/knocks.ts` — `expectedKnock`

### A person signed in here joined an agent by its chat app, but the agent is not on their home screen
- **Symptom:** someone who has an account on this Hatchabot opened a Telegram (or other chat-app) invitation and joined; the agent is not on their home screen, and web chat cannot be given to them.
- **Check:** they are signed in here, and the agent answers them in the chat app, but it has no tile on their home screen.
- **Cause:** before 2.192.0 a chat-app invitation bound the seat to an account only through a Google sign-in; since then the page offers **Join as <name>** to someone signed in, and binds only when that is pressed.
- **Fix:** upgrade, then ask the agent's owner for a new invitation, open it while signed in, and press **Join as <name>**.
- **Fixed in:** `v2.192.0` (HB-1149)
- **Code:** `src/api/chat/memberRoutes.ts`; `src/orchestrator/members/invite.ts`; `web/app/join.js` — `join`

### "You are already on this agent, so this invite was not used."
- **Symptom:** **Join as <name>** on an invitation answers with that text, or the join page says "You are already on <agent> as <name>: nothing to join."
- **Check:** the agent is on your home screen.
- **Cause:** the account signed in is already a member of that agent, so the invitation is kept for someone else.
- **Fix:** nothing: use the agent. If the invitation was meant for someone else on this device, choose **Join with <app> only**, or sign out first.
- **Fixed in:** `v2.192.0` (HB-1149)
- **Code:** `src/orchestrator/members/invite.ts` — `ALREADY_MEMBER`; `src/api/chat/memberRoutes.ts`; `web/app/join.js`

### After a move, people nobody invited are asked to pair with the agent for a few minutes after the invite's half hour
- **Symptom:** an agent was moved to another machine while an invite's half hour for a first message was open. For up to about five minutes after that half hour ended, someone nobody let in who messages its bot gets OpenClaw's "access not configured" reply with a pairing code, and the app shows "🔑 <name> wants to talk to <agent>".
- **Check:** the agent's timeline shows the move during the invite's window, and the knock came within about five minutes of the window's end. Knocks later than that are not this: the pairing sweep, every five minutes, puts the door back to rest on the machine the agent is on.
- **Cause:** the window's end put the door back to rest (`allowlist`) through the machine where the window was opened, not the one the agent had moved to, which stayed `pairing` until the next pairing sweep.
- **Fix:** nothing to do: the door rests within minutes, by the sweep. Press **Not now** on a knock that came meanwhile. After upgrading, the door rests at the window's end on the machine the agent is on then.
- **Fixed in:** `v2.193.0` (HB-0649).
- **Code:** `src/orchestrator/members/claim.ts` — `closeKnockWindow`; `src/orchestrator/members/invitations.ts` — `holdDoorForKnocks`; `src/orchestrator/channels/knocks.ts` — `restDoor`

### An unused invite's note sends you to the agent's Telegram tab, which has no Members
- **Symptom:** a push that an invite went unused sends you to the agent's Telegram tab, which has no Members: `⏳ Someone opened your invite to "<agent>" but never messaged it.` with `Open that agent → Telegram → Members and press "Let them in again" when they are ready.`, or `…, but no message from them was let in.` or `…, but its time to message it ran out while Hatchabot was restarting.`, whose advice says `open that agent → Telegram → Members, press "Let them in again" and ask them to write again`. The join may have been on Discord or Slack.
- **Check:** the agent's **Sharing** tab lists the person under **Members** with "hasn't messaged yet" and **Let them in again**.
- **Cause:** the note named the Telegram tab for every app; Members are under the agent's Sharing tab, whatever app the person joined with.
- **Fix:** open the agent → **Sharing** → **Members** and press **Let them in again**. After upgrading the note says so.
- **Fixed in:** `v2.193.0` (HB-1219).
- **Code:** `src/orchestrator/members/invitations.ts` — `neverMessaged`

### You are told someone never messaged an agent after you removed them
- **Symptom:** after you removed someone who had joined by an invite and not written yet, a push still says `⏳ Someone opened your invite to "<agent>" but never messaged it.`, about half an hour after they joined.
- **Check:** the person is no longer under the agent's Sharing → Members.
- **Cause:** the watch for their first message ran on to the end of its window and told you of it without asking whether they were still to come.
- **Fix:** nothing to do: ignore the note. After upgrading nothing is said for someone removed meanwhile.
- **Fixed in:** `v2.193.0` (HB-1223).
- **Code:** `src/orchestrator/members/invitations.ts` — `watchJoin`, `unlinkedMember`

### An invited person's first message shows as a stranger's request after a deploy and a later restart
- **Symptom:** someone who opened your invite writes to the agent's bot, and instead of being let in, their message shows under Alerts as `🔑 … wants to talk to …` (or is turned away, under Invite only); Hatchabot had been upgraded and restarted again since they joined.
- **Check:** the upgrade's new process started while the old one was still running (a deploy's overlap), within their window.
- **Cause:** in the overlap the new process took the join up with a window of its own; the old one, taken over, removed the kept join from the store, so the restart after that had nothing to watch.
- **Fix:** let them in under Alerts, or Sharing → Members → **Let them in again** and ask them to write again. The fix is in the old process, so it holds from the first deploy after `v2.193.0` is running: the deploy to `v2.193.0` itself can still drop such a join.
- **Fixed in:** `v2.193.0` (HB-1224).
- **Code:** `src/orchestrator/members/invitations.ts` — `letJoinGo`, `watchJoin`

### No word that an invite went unused when its agent moved or failed during a restart
- **Symptom:** someone opened your invite and never got in, and you were never told; or you were told `…, but its time to message it ran out while Hatchabot was restarting.` though Hatchabot had been stopped for days.
- **Check:** in the agent's log, `claim.window_abandoned` (the agent moved to another machine, or failed) just before Hatchabot restarted; or the agent failed while Hatchabot was down; or Hatchabot was down longer than a restart.
- **Cause:** the watch for their first message gives the window up first and tells you after; a restart in between left the join with its window closed, and the next start let it go in silence. An agent that failed while nothing watched (Hatchabot down) had its join let go in silence too, and its window kept until its time ran out. The "restarting" note was chosen by the window still being stored, whatever kept Hatchabot from watching it.
- **Fix:** Sharing → Members → **Let them in again**, and ask them to write again. After upgrading the next start tells you, once across restarts, closes a failed agent's window, the note says the time ran out `while Hatchabot was not watching for their message` (for an agent that failed meanwhile, `…, but it was not watched while the agent had failed, so it was closed unused.`), and a window that had passed someone over says `…, but no message from them was let in.` as the watch would have, not `…never messaged it.`
- **Fixed in:** `v2.193.0` (HB-1412, HB-1523).
- **Code:** `src/orchestrator/members/invitations.ts` — `resumePendingJoins`, `neverMessaged`

### An invite's door is shut though its 30 minutes are still running
- **Symptom:** you copied a Telegram invite again just as another window on the agent was closing (an earlier invite's, someone's first-message window, or the door being put back to rest by the five-minute sweep or by turning Allow knocks off), or turned on letting anyone ask (Allow knocks) just then; the dialog said the door is open, but the person's message never shows as wanting to join, and they get no pairing reply.
- **Check:** in the agent's log, a `channel.dm_policy` write to `allowlist` landed after the one to `pairing` of that press, with the window still open.
- **Cause:** each write of the door back to rest checked for windows, then wrote; the press (or the switch) landing during that write opened the door, and the rest, landing after it, shut it again. An agent open to anyone is left alone by the sweep that puts doors right. The other way round, a window that closed while the door was being opened again for it left the door open with no window until the next sweep.
- **Fix:** copy the invite again once its window has ended; for Allow knocks, turn it off and on again. After upgrading every write of the door to rest looks again once it lands and writes the door as the agent's windows and Allow knocks now say.
- **Fixed in:** `v2.193.0` (HB-1372, HB-1521).
- **Code:** `src/orchestrator/members/claim.ts` — `closeKnockWindow`, `doorAsItIs`; `src/orchestrator/channels/knocks.ts` — `restDoor`

### The same "wants to talk" push comes twice after an agent's start
- **Symptom:** a `🔑 … wants to talk to "<agent>".` push you already had comes again a few minutes later, just after the agent was started or upgraded.
- **Check:** the agent's OpenClaw was started (or migrated to a new version) between the two pushes, and nobody turned the request away meanwhile.
- **Cause:** a migration that commits its schema in steps leaves a moment with no pairing table; a sweep in that moment found no store at all, read it as nobody knocking, and forgot the knock it had told you of.
- **Fix:** nothing to do: let them in, or turn them away, under Alerts as usual. After upgrading a read that finds no store keeps what you were told.
- **Fixed in:** `v2.193.0` (HB-1369).
- **Code:** `src/orchestrator/members/pairingRequests.ts` — `pairingListShell`, `listPairingRequests`; `src/orchestrator/channels/knocks.ts` — `sweepPendingPairings`

### The join page says the agent isn't running when it has no Telegram bot
- **Symptom:** someone who joins with Telegram sees `You're in 🎉` with the step `Open … in Telegram below.`, no button below it, and `The agent isn't running right now — ask the owner to start it, then message the bot.`, though the agent is running. With Discord or Slack, a join whose app gave no link still says `Open … in Discord below` with no button there.
- **Check:** the agent has no Telegram bot (its Telegram tab shows none), or, for Discord or Slack, the notice says `gave no link to it, so there is no button here`.
- **Cause:** the join page took a missing bot name for a stopped agent, and its steps promised a button whether or not there was one.
- **Fix:** give the agent a Telegram bot (its Telegram tab), then the person messages it. After upgrading, the page says `… has no Telegram bot yet, so there is no button here. Ask the person who invited you to give it one, then message it.`, and with no link its step reads `Find … in Discord and send it a direct message`.
- **Fixed in:** `v2.193.0` (HB-1279).
- **Code:** `web/app/join.js` — `join`

### Someone invited by Telegram messages the bot and nothing shows under Alerts
- **Symptom:** the owner pressed Copy Telegram invite (or Share), sent it, and the person's message never showed as a request under Alerts. The toast after the press gave only a reason, such as `Telegram did not answer.`, not that the invite had been copied anyway.
- **Check:** the toast after the press was not `Telegram invite copied — paste it to them. For the next 30 minutes their message shows under Alerts…`.
- **Cause:** the invite is copied first (the press is what lets the page write the clipboard), then the 30-minute knock window is asked for; when that was refused, the invite was already out with the door shut.
- **Fix:** press Copy Telegram invite again once the machine answers (it opens the window), and ask them to message the bot again. After upgrading, the toast says `The invite is copied, but their message will not show under Alerts until this works: press Copy Telegram invite again in a moment.`
- **Fixed in:** `v2.193.0` (HB-1363).
- **Code:** `web/app/panels.js` — `openInviteKnockWindow`, `copyInviteTg`, `shareInviteTg`

### "No spare bots in the pool" just after another agent let go of its bot
- **Symptom:** adding Telegram to an agent answers "No spare bots in the pool. Create one with @BotFather and paste its token.", Change bot answers "No spare bot to move to. Add one under ⚙ Settings → Messaging → Telegram → Add a bot, then try again.", or a new agent comes up web-only. A moment later the pool shows a free spare.
- **Check:** another agent was deleted, archived or had its bot removed a few seconds (up to about a minute) before. Its bot is the spare that shows up afterwards, and the service log has a `pool.farewell` line for that agent (its `agentId`) just after the refusal.
- **Cause:** a pool bot whose goodbye to its old agent's people was still going out was left out of the spare count and refused to every lease, so the pool looked empty until the goodbye had gone out.
- **Fix:** before upgrading, try again once the goodbye is out (a minute at most). After upgrading, a bot that is saying goodbye counts as a spare, and a lease waits for its goodbye to go out and the old agent's link to it to go (70 s at most), then takes it, or takes a spare added meanwhile. The goodbye still comes before the new agent's "this bot is now …".
- **Fixed in:** `v2.193.0` (HB-1266).
- **Code:** `src/channels/telegramPool.ts` — `provision`, `#lease`, `availableCount`, `#holdForGoodbye`, `GOODBYE_WAIT_MS`

### People on an agent's Telegram got its goodbye twice
- **Symptom:** after an agent was deleted (or its Telegram bot removed), some or all of its people got "— end of this agent —" (or "— moved off Telegram —") twice.
- **Check:** Hatchabot restarted while the first Delete (or removal) was running, and the owner pressed it again after the restart. The service log has one `pool.farewell` line for the agent, from the second press (a goodbye a restart cut off writes none), or two when the restart came after the first goodbye had all gone out.
- **Cause:** the restart came after the bot was released but before the agent's channel row went, so the second press released the bot again and its goodbye went to everyone a second time.
- **Fix:** nothing is broken: tell the people to ignore the second goodbye. After upgrading, the pool remembers whom a release's goodbye has told, and a release run again for the same agent tells only those it had not (`alreadyTold` in its `pool.farewell` line).
- **Fixed in:** `v2.193.0` (HB-1267).
- **Code:** `src/channels/telegramPool.ts` — `release`, `#farewell`, `#noteTold`, `farewell_told`

### A spare Telegram bot stays "in use" by an agent that has another bot
- **Symptom:** the Bot pool lists a spare as in use by an agent whose Telegram card shows a different bot, and the ready count is one short; or an agent's Telegram bot is also listed as free in the pool, and adding Telegram to another agent answers `@… already belongs to "…"`.
- **Check:** two Telegram adds for that agent ran at about the same time (a double-click, the page and the CLI, or one from the pool and one with a pasted token); the second answered "It already has a Telegram bot." or was refused as busy.
- **Cause:** an add that found another bot already connected kept the spare it had leased; and an add refused as busy gave back the spare that the other add, which went on, then connected without a lease.
- **Fix:** before upgrading, for an agent holding a stray spare, Detach… its own bot on its card, then add Telegram from the pool: the pool hands it the spare it already holds (the stray one is no longer stray, and its own bot is a spare again). For an agent whose bot is also listed free, use Change bot on its card. After upgrading, the unused spare goes back, and an add whose spare went back meanwhile answers "@… went back to the pool while it was being connected; it was not connected. Try again."
- **Fixed in:** `v2.193.0` (HB-1263).
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/telegram'`; `src/orchestrator/channels/botChanges.ts` — `addTelegram`, `giveBack`; `src/channels/telegramPool.ts` — `returnUnused`

### The bot inventory says "Telegram rejects this token." for a bot that works
- **Symptom:** Settings → Messaging → Telegram → the live check marks a bot ❌ with "Telegram rejects this token." (or "Telegram rejects this token — this agent cannot send or receive."), though the bot answers on Telegram and is listed at @BotFather.
- **Check:** the bot's 🔑 Show fails, because this server has no stored token for it.
- **Cause:** a bot whose stored token was missing was marked dead, and the page read that as Telegram refusing it, though Telegram was never asked.
- **Fix:** put the token back: for a spare, Remove it in the inventory and add it again with its token from @BotFather (`/token`); for an agent's bot, Detach… it on the agent's card and add it again. After upgrading, such a bot is marked ⚠ with "This server no longer has this bot's token …" and these steps; one whose token could not be read is marked ⚠ "could not read … Look again in a moment; if this lasts, this install's secret key may have changed", with no Remove, and no 🔑 Show either, which answered "The stored token is missing." though it is there.
- **Fixed in:** `v2.193.0` (HB-1384); no Show: `v2.212.0` (HB-1547).
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/bot-inventory'`; `web/app/messaging.js` — `loadBotInventory`

### A Slack card says the app lacks users:read, though it has it
- **Symptom:** connecting or re-checking a Slack app warns "Slack would not say which app the bot token belongs to (the app lacks users:read), so Hatchabot could not check both tokens are from the same app. Make sure they are.", though the app has users:read.
- **Check:** Slack was rate-limiting or having trouble at the time (other Slack calls answered "too many requests" or a 5xx); a Re-check a minute later clears the warning.
- **Cause:** the check's bots.info call was limited or answered with an error page, and any answer without the app's id was taken for a missing users:read.
- **Fix:** press Re-check on the Slack card. After upgrading, Slack not answering says "Slack did not answer which app the bot token belongs to just now (…) … Re-check in a minute, or make sure they are."
- **Fixed in:** `v2.193.0` (HB-1420).
- **Code:** `src/channels/slack.ts` — `slackConnector`, `slackBusyWhy`

### A bot renamed after another agent, or "already belongs to", after a restart during a Detach
- **Symptom:** an agent's Telegram bot was renamed after another agent, and its people got "this bot is now "…"" when nothing had changed for them; or adding Telegram to an agent, or Change bot, answered `@… already belongs to "…"`, and the Change bot's own people could get "— end of this agent —"; or ⚙ Settings → Messaging → Telegram listed an agent's bot as free, and Delete there removed the token that agent runs on.
- **Check:** Hatchabot restarted while a Detach… or Delete of the agent whose bot it is was going on. That agent's card still shows the bot, while the Bot pool lists the same bot as free.
- **Cause:** the restart came after the pool let the bot go but before the agent's link to it was removed, so the pool offered a live agent's bot as a spare. A lease renamed it and announced the change before the "already belongs to" check refused it, kept the lease, and a Change bot that hit the check could say goodbye on it for its own agent.
- **Fix:** run that Detach… or Delete again, so the bot is really let go (an Archive cut off by a restart is finished at the next start); do not Delete it from the Bot pool. Sync its name on the agent's card if it was renamed. After upgrading, a bot an agent's link still names is never offered, counted as ready or removable in the pool, and is shown in use by that agent. An add, a Change bot or a new agent's setup that finds a bot already belongs to another agent gives its lease back without a goodbye. If an agent was left holding such a bot (the pool lists it in use by an agent with no Telegram bot on its card), after upgrading add Telegram to that agent once more, or, for a new agent whose setup failed, press Retry: it answers "already belongs to" and lets go of it. (Delete alone does not: it frees only the bot on the agent's card.)
- **Fixed in:** `v2.193.0` (HB-1545).
- **Code:** `src/channels/telegramPool.ts` — `#connectedTo`, `#spareState`, `#releasedFrom`, `availableCount`, `removeFromPool`, `returnUnused`; `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/channel/swap'`, `'/v1/agents/:id/telegram'`, `'/v1/pool'`; `src/orchestrator/channels/botChanges.ts` — `addTelegram`, `swapTelegram`; `src/orchestrator/provisioning/setup.ts` — `runProvisionSteps`

### The same "wants to talk" push again after an agent was stopped or rebuilt
- **Symptom:** your phone gets `🔑 <name> wants to talk to "<agent>".` a second time for a request you were already told of, after that agent, or your Hatchabot agent (the one that pushes to your phone), had been stopped, rebuilt or asleep for a few minutes.
- **Check:** the request under Alerts is the same one (the same person, nobody let in or turned away meanwhile), and the agent or your Hatchabot agent was not running for one sweep (five minutes) between the two pushes.
- **Cause:** the sweep that tells you of requests kept what it had told only for the agents it read that time, and only while it could push to you; an agent that was down for one sweep, or your Hatchabot agent down for one, lost that, and the waiting request was told again once it was back.
- **Fix:** nothing to do: let them in or turn them away under Alerts. After upgrading a request is told once while either is down; only a restart of Hatchabot tells a waiting request again.
- **Fixed in:** `v2.193.0` (HB-1370).
- **Code:** `src/orchestrator/channels/knocks.ts` — `sweepPendingPairings`

### Approving a code by hand says it is no longer pending, on an agent with two chat apps
- **Symptom:** you approve someone by their pairing code alone (the management chat, or the management tools), on an agent that is on Telegram and Discord (or Slack), and are told `That request is no longer pending. Ask them to message again.`, or `Couldn't read the requests waiting at the agent's door just now — try again in a moment.`, though they are still waiting.
- **Check:** the code is from someone the agent does not expect (not an invitee, not someone you know from another agent), and its request is on the app other than Telegram.
- **Cause:** the app a bare code belongs to was looked for among the requests the agent expects only; a stranger's code was found on neither app and sent to Telegram, or, with the other app unreadable, taken for a failed read.
- **Fix:** before upgrading, let them in from Alerts with the app named (the card does it), or ask them to write to the agent while you have an invite window open. After upgrading the code is found on its own app.
- **Fixed in:** `v2.193.0` (HB-1371).
- **Code:** `src/orchestrator/channels/knocks.ts` — `kindForCode`

### A request stays under Alerts for half a minute after letting it in failed
- **Symptom:** you press **Let them in**, are told an error such as `The agent changed while approving. Refresh and try again.`, and the request still shows as waiting; pressing again says `That request is no longer pending. Ask them to message again.`
- **Check:** the error came after the agent's runtime had taken the approval (the agent was stopped, rebuilt or moved at that moment).
- **Cause:** the list of requests is kept for 30 seconds (`HATCHABOT_KNOCK_CACHE_MS`), and a failed approve did not forget it, as a successful one and a turn-away do.
- **Fix:** wait half a minute and refresh; ask them to write again if their request has gone. After upgrading the list is read again after every approve, whatever its answer.
- **Fixed in:** `v2.193.0` (HB-1309).
- **Code:** `src/api/chat/channelRoutes.ts` — `'/v1/agents/:id/pairing/approve'`; `src/orchestrator/channels/pairingChanges.ts` — `approve`

### Strangers get pairing codes after you removed someone who had not written yet
- **Symptom:** right after you removed a member who had joined by an invite and not written yet (or whose Telegram invite you had copied again), people who message the agent's bot get a pairing code instead of silence, for up to half an hour, and nothing shows under Alerts.
- **Check:** in the agent's log, `member.revoked` for them, and no `claim.window_closed` or `claim.seat_gone` until up to 30 minutes later; the agent rests at Invite only (Allow knocks off).
- **Cause:** removing a member did not close the windows that waited for them (their first message, or a knock on an invite they had joined by), so the door stayed in pairing until they ran out; the sweep turned the strangers' requests away.
- **Fix:** before upgrading, nothing harms you: nobody is let in, and the door closes when the window ends. After upgrading removing a member closes their windows and puts the door back to rest at once (`member.windows_closed` in the log).
- **Fixed in:** `v2.193.0` (HB-1522).
- **Code:** `src/orchestrator/members/roster.ts` — `remove`, `closeWindowsFor`

### Someone you removed can still talk to the agent on another chat app
- **Symptom:** you removed a member, Members no longer lists them, but they still get answers from the agent on Discord or Slack (or on Telegram, when they had joined on another app).
- **Check:** they had a window open for their first message on that app when you removed them, or **Let them in again** was pressed during the removal, and the agent's log shows `claim.bound` for that app between your removal and `member.revoked`.
- **Cause:** removing someone scrubs the apps they are known on, read before the scrub, and then marks them removed. A window for them on another app, open during the scrub with their seat still active, let their first message there in and bound it meanwhile: on no scrub's list, it stayed let in, in the app's rooms too.
- **Fix:** delete the agent to be certain, or restore it from a backup (a restore removes again, on every app, everyone removed from it). After upgrading a removal closes their windows before its scrub, scrubs any app they were let in on during it before marking them removed, and takes them out of the rooms again if that came after; **Let them in again** answers `Another operation is already running on this agent.` while a removal runs.
- **Fixed in:** `v2.193.0` (HB-1553).
- **Code:** `src/orchestrator/members/roster.ts` — `remove`; `src/orchestrator/members/members.ts` — `revokeMember`

### Named someone by their Telegram link, and they were never let in
- **Symptom:** you made an invite for one person, or gave **Let them in again** their handle, by pasting their Telegram link (such as `https://t.me/<name>`) instead of their @handle. They opened the invite and wrote to the bot, but were never let in, and you were told the invite's window closed unused.
- **Check:** the invite or the door was for the link: the invite dialog said `Only @https://t.me/<name> can use this link.`, or the toast said `Door open for 30 minutes … for @https://t.me/<name> only`.
- **Cause:** the handle was kept and compared as it was typed, link and all, so it matched nobody's name.
- **Fix:** before upgrading, open the agent → Sharing → Members, press **Let them in again** and give their @handle (the name after `t.me/`), or invite them again by their @handle. After upgrading, a `t.me/` or `telegram.me/` link is read as the name after it, in an invite and in **Let them in again**, and an invite made earlier for such a link is read the same way. A handle that cannot be one (nothing after the @ or the link, or a name over 64 characters) is asked for again, in both, and refused if sent. Before, `@` alone made it anyone's, while the invite said it was for that handle alone; a bare link matched nobody. An invite made earlier for a bare link, with no name in it, can no longer be used: its page says it names nobody and to ask for a new one. For someone who joined by one, **Let them in again** asks for their @handle. The invite dialog now says whom the invite was kept for.
- **Fixed in:** `v2.193.0` (HB-1439 review).
- **Code:** `src/store/memberStore.ts` — `handleText`, `normalizeHandle`, `expectedHandle`, `NAMES_NOBODY`; `src/api/chat/memberRoutes.ts` — `typedHandle`, `NOT_A_HANDLE`; `src/orchestrator/members/invite.ts` — `checkInvite`, `NAMES_NOBODY_INVITE`; `src/orchestrator/members/roster.ts` — `reopen`; `web/app/panels.js` — `askHandle`, `invite`, `reopenDoor`

### An open pairing window disappears after upgrading an older install
- **Check:** Look for an invitation opened before the upgrade that should still be within its original time limit.
- **Cause:** The first startup tried to copy windows before adding the expected-handle column.
- **Fix:** Upgrade. Startup now carries the open seat and its expiry forward immediately. Reopen an invitation if it already expired.
- **Fixed in:** `v2.209.0` (HB-1872).
- **Code:** `src/store/store.ts` — `pairingWindows`
