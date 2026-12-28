# Troubleshooting: Telegram, Discord and Slack (part 2 of 2)

Covers: agents' Telegram bots and the bot pool, Discord and Slack, who can reach an agent there (invitations, knocks, members), and changing or detaching a bot.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file. This area is in 2 parts: [part 1](telegram-discord-and-slack-1.md), part 2.

### Someone you removed can still message the agent, though Members no longer lists them
- **Symptom:** you removed a member (or unlinked your Discord account), Members no longer lists them, but the agent still answers their direct messages on that chat app until its next rebuild; open the agent → Sharing → Access → **Verify now** and it says `removed, but the agent still lets them in`.
- **Check:** the agent's `openclaw.json` has their chat id under `channels.<app>.accounts.<account>.allowFrom`, and its log has, within seconds of `member.revoked` (or of the time you unlinked: a Discord unlink that works logs nothing), a door write (`channel.dm_policy` with `set`: the five-minute sweep, or another window closing) or a room grant (`member.room_granted`).
- **Cause:** a removal takes the person's id out of the agent's allowlists on its volume, then marks them removed. Other writes of the same files ran at the same time, each reading the file, changing it and writing it all back: the door put back to rest read the person as still a member and wrote their id back once the scrub was done, and a write that had read the file before the scrub and landed after it (the door opened for an invite, a room grant for someone else, a restore's clean-up) wrote back the copy it had read, with them in it.
- **Fix:** before upgrading, rebuild the agent: its build writes `openclaw.json` from the members again, and leaves them out; then **Verify now**. Removing them again does nothing once they are listed as removed. On OpenClaw 2026.7 their id can also have been written back into the approvals file (`credentials/<app>-<account>-allowFrom.json`), which a rebuild keeps: add them again (an invite, or **Add** beside their name under Members, for someone who uses another of your agents) and remove them again. After upgrading, a removal and Hatchabot's writes of who may reach the agent on its volume (its door, grants, removals and scrubs, a file size limit, a restore's clean-up) run one at a time, in the order asked for, the door is written with who the members are at that moment, and a grant for someone being removed, or whose chat id was unlinked meanwhile, writes nothing.
- **Fixed in:** `v2.193.0` (HB-1554).
- **Code:** `src/orchestrator/members/members.ts` — `inChannelConfigTurn`, `writeDmPolicy`, `revokeMember`; `src/orchestrator/channels/knocks.ts` — `restDoor`; `src/orchestrator/members/members.ts` — `settleAccessInTurn`

### After Archive and Unarchive a Discord or Slack bot answers people the app does not list
- **Symptom:** an agent that was archived and brought back answers the people it knew on Discord or Slack, but its card says nobody is linked. You can't choose a server or channel for it ("Link yourself first"), writing to the bot brings no request to approve, and someone you remove is still answered. On Telegram: someone you removed is answered again after the agent went back to a bot it had before (Change bot, or Unarchive), with **Anyone can knock** on.
- **Check:** the agent's activity has `agent.archived`, then `channel.attached` with `restored: true` (on Telegram, `channel.swapped` back to the earlier bot), and no rebuild on a fixed version since.
- **Cause:** OpenClaw keeps its own list of the people it approved, on the agent's files, and a bot open to requests lets them in as well as the ones Hatchabot lists. The archive forgot who was linked but left that list, and a removal cleared it only for the bot the agent had at the time.
- **Fix:** upgrade, then **Rebuild** the agent. Every build now forgets OpenClaw's list, so only the people Members lists are let in, and an archive keeps who is linked. An agent archived by an older version comes back with nobody linked on Discord or Slack, and one whose Slack app did not come back with it with nobody linked on Slack (a Slack id belongs to one workspace, and the next app may be in another): write to its bot and choose **That's me**, then let the others in as they write (turn **Anyone can knock** on until they have). Before upgrading: remove Discord or Slack from the agent, connect the same bot again and link everyone anew.
- **Fixed in:** `v2.212.0` (HB-2138).
- **Code:** `src/openclaw/configWriter.ts` — `FORGET_APPROVALS`; `src/orchestrator/channels/botChanges.ts` — `parkArchivedChannels`; `test/archivedAgentAccess.test.ts`

### A Telegram agent ignores you in a group, or answers everyone in its one group
- **Symptom:** one of two. An agent answers you in its own Telegram chat but not when you @mention it in a group, though its Telegram tab says **Any group — people you admitted**; often the first agent of a household, or one set to **Anyone can knock**. Or an agent set to **One group** answers everybody in that group, after you removed the last person linked to it on Telegram.
- **Check:** the group works after a **Rebuild** (or the strangers get no answer any more), with nothing else changed. If it still ignores you after one, check the two @BotFather settings in the quick help under **Group chats**.
- **Cause:** which groups an agent answers in was written only when it was built, from who was linked at that moment. The first person linked after the build got no group; and with the last person removed, the one group stayed open with nobody on the list, which OpenClaw reads as everyone in it.
- **Fix:** upgrade. The groups now open and close with the list itself, and a running agent an older version left wrong is put right within a few minutes. Before upgrading, or to have it at once: **Rebuild** the agent.
- **Fixed in:** `v2.212.0` (HB-2140).
- **Code:** `src/openclaw/configWriter.ts` — `telegramGroups`; `src/orchestrator/members/members.ts` — `GROUPS_FOLLOW_JS`, `writeDmPolicy`, `allowlistScrubScript`; `src/orchestrator/channels/knocks.ts` — `restDoor`; `test/telegramGroups.test.ts`

### Anyone can knock reports enabled but returns to invite only after overlapping changes
- **Symptom:** two enable requests overlap; one fails and the other reports success, but the saved setting is off.
- **Check:** refresh the agent's Sharing page after both requests finish; compare the setting with the successful response.
- **Cause:** a failed older request restored its captured value over the newer setting. An overlapping request could also capture an optimistic value that had never successfully applied (HB-1584).
- **Fix:** refresh and set the intended value once. The fix lets only the latest request roll back, using the settled baseline for overlapping requests. A superseded request returns a conflict with the current setting instead of overwriting it.
- **Fixed in:** `v2.195.0` (HB-1584).
- **Code:** `src/orchestrator/channels/pairingChanges.ts` — `knockChanges`, `setAllowKnocks`; `test/knockChanges.test.ts`

### One person's Telegram is let in on two people's agents at once, as a different person on each
- **Symptom:** two people's agents on this machine were each waiting for a first Telegram message from anyone (an owner not linked yet, or an invite that named nobody), and one person messaged both bots within seconds. Both let them in: one Telegram account is the owner or a member on both agents, as a different person on each, and on the agent that should not have taken them, the person it was waiting for is not let in.
- **Check:** Hatchabot's log has `claim.bound` for both agents with the same `channelUserId`, a few seconds apart (each agent's activity: "its owner linked from the first message").
- **Cause:** a claim checked whether that Telegram id was anyone's on the machine before it asked OpenClaw to approve it, and after the approval bound it checking only its own agent. A claim on the other agent that approved the same id meanwhile found it nobody's too.
- **Fix:** upgrade. The claim now checks again after the approval, in the same write as its binding: the one that comes second binds nothing, takes back the approval it gave and keeps waiting for its person (`claim.approve_failed`; its activity says "letting someone in failed: that chat account was linked on this machine at the same moment"). An id bound meanwhile to the very seat the window was for (its person's own "That's me") is theirs: bound, and greeted. For a member seat already taken this way, remove them under Members and invite the right person again. Members cannot remove an agent's owner: for an owner seat, use **Report a problem**.
- **Fixed in:** `v2.204.0` (HB-1708).
- **Code:** `src/orchestrator/members/claim.ts` — `claimFirstContact`; `src/orchestrator/members/members.ts` — `settleAccessInTurn`; `test/memberRaces.test.ts`

### Someone the app never let in can talk to an agent after a full disk or a busy moment; Members does not list them
- **Symptom:** a bot was waiting for a first message (a new agent's owner, or an invite), or its owner pressed "That's me" or let someone in from their knock and got an error, at a moment the database could not be written (a full disk, or another write holding it past its wait). The person who wrote is answered by the agent, but Members does not list them and the agent's owner seat or invite is still waiting.
- **Check:** Hatchabot's log has the claim's, "That's me"'s or the admission's failure with `database or disk is full`, `SQLITE_FULL` or `database is locked`, and no `claim.bound`, `member.telegram_linked`, `member.admitted` or `member.invitee_linked` for that id after it.
- **Cause:** each asks OpenClaw to approve the person first and then writes who they are. The approval was taken back when that write answered no (the id someone else's, the window gone), but not when the write itself failed: it stayed in the agent's approvals with no member row to remove it by.
- **Fix:** upgrade, and free the disk. A deciding write that fails now takes the approval back (unless a member of that agent has the id), and the failure is reported as before. For someone let in this way before the upgrade, Members has nothing to remove: use **Report a problem**.
- **Fixed in:** `v2.204.0` (HB-1708 review).
- **Code:** `src/orchestrator/members/claim.ts` — `claimFirstContact`; `src/orchestrator/members/members.ts` — `admitMember`, `settleAccessInTurn`; `test/memberRaces.test.ts`

### Connecting Discord or Slack with a pasted token says "That bot is already parked."
- **Symptom:** an agent's Discord or Slack Set up…, with the bot's token (or the Slack app's tokens) pasted, answers `That bot is already parked.`, and nothing is connected.
- **Check:** Settings → Messaging → Discord (or Slack) lists the bot under "Free — shared with you" or "Kept for an archived agent" (a house bot), or someone else parked it as their own spare (the machine owner's list shows every account's). A house Discord bot is listed to you by its id, a long number, not its name: compare it with the bot's Application ID (Discord's developer portal → the app → General Information); for Slack, the app's name. The bot is not yours, and you did not set up this machine.
- **Cause:** a pasted token used to connect a parked bot whoever had parked it: its place in the pool was deleted, and when it came off the agent (Remove, a swap, an archive or a delete) it was parked as the paster's own, gone from everyone else's list and theirs to delete. A token in hand no longer makes a parked bot yours, as for Telegram's pool; one parked by someone else at the very moment it was pasted is refused too (HB-1751).
- **Fix:** a house bot: pick it under **Use a parked bot** in the same dialog, with nothing pasted; it goes back to the house when it comes off the agent. Another person's spare: ask them, or the machine owner (who may delete any spare), to take it out of the pool (🗑 Delete); then paste it again. Your own spare pasted is taken as before.
- **Fixed in:** `v2.204.0` (HB-1747).
- **Code:** `src/orchestrator/channels/botChanges.ts` — `connectApp`; `test/channelChanges.test.ts`

### A Discord or Slack spare just parked is gone from its list, or turns up as someone else's
- **Symptom:** a Discord bot or Slack app parked (Settings → Messaging → Discord or Slack → **Add to pool**) is answered as parked, then is not in the list, or is listed later as another account's spare; or **Use a parked bot** with it answers `That Discord app is already connected to another agent on this machine.`
- **Check:** the machine owner (who set this machine up) holds the same bot's token and pasted it into their own agent's Set up…: that agent now wears the bot (their list shows it under "In use"), and a connect by the machine owner takes out any spare of that bot without telling its parker. Or, on a version without the fix for HB-1752, the bot was on an agent whose **Change bot** was running when the token was pasted (the farewell messages to the agent's people take a few seconds).
- **Cause:** a pasted token connects a bot the machine owner holds even when someone else parked it; the clean-up after the connect takes out that spare, token and all, and the parker's list loses it (their Remove then parks it as the machine owner's). The other cause, on older versions, was the Change bot window: the old bot was neither worn nor parked while its farewell messages went out, so a pasted token of it moved it. Now Change bot parks the old bot as the agent moves to the new one and sends the farewell after, so that paste is refused with `That bot is already parked.` (HB-1752). A park and a connect at the very same moment can race too, but only with a secret store whose writes wait; the one Hatchabot ships writes at once, so this is not what you will see. A park now asks again just before it writes, and is refused (`That bot is connected to …` or `That bot is already parked.`); a connect asks again just before its row is written; and its clean-up takes out only the caller's own spare (any, for the machine owner), leaving anyone else's with a line on the agent's timeline.
- **Fix:** park it again once the agent that wears it lets it go (Remove parks it itself, as its wearer's); or ask that agent's owner.
- **Fixed in:** `v2.204.0` (HB-1751) for a park and a connect at the same moment; `v2.205.0` (HB-1752) for a paste while Change bot runs.
- **Code:** `src/orchestrator/channels/spareBots.ts` — `park`; `src/orchestrator/channels/botChanges.ts` — `connectApp`, `swapApp`; `src/orchestrator/channels/discordPool.ts` — `stageDiscordPark`; `src/orchestrator/health/eventLabels.ts` — `channel.spare_left`; `test/channelChanges.test.ts`

### A shared Discord bot is listed by a long number, not its name, and a shared Telegram bot's Re-check names nobody
- **Symptom:** Settings → Messaging → Discord, or an agent's Set up… → **Use a parked bot**, shows a shared (house) Discord bot by its id, a long number, where the machine owner sees a name, and the servers it is in (a shared Slack app's channels too) by their ids; ↻ **Re-check** on a free shared Telegram bot says `@name answers.` with no "as …".
- **Check:** you are not the account that set up this machine. A house bot kept for an archived agent (under "Kept for an archived agent") shows its name to that agent's owner and its members too, who may see that agent, and its servers' names to that agent's owner only (a member sees a live agent's connector names nowhere, HB-1696). Slack apps keep their names.
- **Cause:** taking a bot from the pool renames it for the agent that takes it (a Discord bot at once and for good; a Telegram bot until its idle name is given, 15 minutes or more after it is let go), so a house bot's name was the name of the last agent that wore it, perhaps another person's, shown to every account with the id of an archived agent it was kept for; and the servers (Slack: channels) its wearers had put it in were listed by name. The pool keeps no name from before a lease, so a house bot's name, and its servers' names, are now told only to the machine owner and to whom may see the archived agent it is kept for (its owner and its members, as Telegram's roster names the agent that wears a bot), except the servers' names, which go to that agent's owner and the machine owner only; anyone else is told it is kept for an agent, and no more, and its servers by their ids.
- **Fix:** nothing to do: the bot works the same. Its servers are listed by their ids (in Discord, with Developer Mode on, right-click a server → Copy Server ID to compare). The machine owner can tell you which bot it is.
- **Fixed in:** `v2.204.0` (HB-1748, HB-1749).
- **Code:** `src/orchestrator/channels/discordPool.ts` — `publicDiscordBot`; `src/orchestrator/channels/spareBots.ts` — `recheckTelegram`, `viewerOf`; `src/domain/botWearer.ts` — `mayNameWearer`, `wearerViewer`

### A spare Discord or Slack bot says "kept for an archived agent" after that agent was deleted, and is never offered
- **Symptom:** you archived an agent with a Discord or Slack bot (the bot was parked for it), then deleted the archived agent. The bot stays in your spare bots as `(kept for an archived agent)` (`hatchabot discord bots` or `hatchabot slack apps`), it is not counted as free, and a new agent never gets it.
- **Check:** `hatchabot discord bots` (or `slack apps`) marks the bot `(kept for an archived agent)`, and no archived agent of yours is left that it could be for.
- **Cause:** archiving parks the bot for the agent, so it comes back with it; deleting the archived agent left the bot parked for it, and nothing let it go.
- **Fix:** upgrade. Deleting the archived agent then offers every bot kept for it to the next agent, even with `hatchabot delete … --no-recycle` (where a kept bot came from is not recorded, and one from your own spare bots could not be got back): remove it from the spare bots if you want it gone. If a downloaded copy of the agent, or its other Docker, may answer on the bot, the bot is the copy's: the delete forgets it here, its token too, unless you ask (`?recycleBot=1`). Each start after the upgrade offers a bot an earlier delete left, unless that agent was downloaded. Before upgrading: in ⚙ Settings → Messaging, delete the bot from Discord's (or Slack's) spare bots and add it again. Deleting it discards its stored token, so have the token first: for Discord, the Developer Portal → your application → Bot → Reset Token; for Slack, the app's settings at api.slack.com/apps (OAuth & Permissions for the bot token, Basic Information → App-Level Tokens for the app token).
- **Fixed in:** `v2.205.0` (HB-1661).
- **Code:** `src/orchestrator/lifecycle/agentRecords.ts` — `discordBotsArchivedFor`, `copyElsewhere`, `botMayAnswerElsewhere`; `src/store/agentCleanup.ts` — `AGENT_CLEANUP`, `forgetAgentRows`; `test/channelRoutes.test.ts`; `test/agentCleanup.test.ts`

### Two agents answer on one Discord bot or Slack app after you archived an agent whose downloaded copy runs elsewhere
- **Symptom:** an agent was downloaded (or moved by file) while it stood stopped and imported on another Hatchabot, or Hatchabot held it while its Docker had none of this machine's agents; then the original here was archived. Its Discord bot or Slack app is kept for it, and another of your agents here was put on that bot by picking it by name in **Set up… → Use a parked bot** (or in a swap) or by pasting its token there, or the archived agent was restored here while the copy still ran. Both answer in the same server or workspace, or the copy stops getting messages. Its people were also told the agent no longer answered there, though the copy did. A kept bot is never offered on its own: only a pick by name, a pasted token of it or a Restore puts it on an agent.
- **Check:** `hatchabot discord bots` (or `slack apps`) lists the bot as `(kept for an archived agent)`, or as in use by the other agent; the archived agent's page says a copy was downloaded, or its trail has the 🐳 hold.
- **Cause:** an archive kept the agent's Discord bot and Slack app for its Unarchive and told its people it no longer answered there, with no look at a downloaded copy or its other Docker; and any of the owner's agents could take a kept bot by name ("another agent may take it first") or by its pasted token.
- **Fix:** upgrade. From this release such an archive still keeps both for the agent's restore, token and all, but tells nobody; Settings → Messaging lists them under *Kept for an archived agent's restore alone*, Set up… does not offer them, and a pick of one by name, or a pasted token of one, is refused ("only that agent takes it back, when it is restored"). Its trail says `bot.kept_for_restore`. Its Unarchive wears them again (refused while the hold stands); its delete forgets them with their tokens. Already doubled: give the other agent another bot (Remove Discord or Slack from it, then Set up… with a new one), or stop the copy elsewhere before you restore the original here.
- **Fixed in:** `v2.205.0` (HB-1766).
- **Code:** `src/orchestrator/channels/botChanges.ts` — `parkArchivedChannels`, `KEPT_FOR_RESTORE`; `src/orchestrator/channels/discordPool.ts` — `restoreOnly`; `src/orchestrator/channels/chatBots.ts` — `parkedBotToTake`; `src/orchestrator/lifecycle/archive.ts` — `archiveAgent`, `OthersElsewhere`; `test/channelRoutes.test.ts`; `test/archive.test.ts`

### A pool bot stays leased to an agent you deleted, so the pool has one free bot fewer
- **Symptom:** the Bot pool (Settings → Messaging → Telegram) counts one free bot fewer than you expect, and a bot in it is never given to a new agent. The journal says `pool.deleted_leases_kept` at each start.
- **Check:** `hatchabot bots` lists the bot against an agent that is not on your home screen any more (you deleted it), and no agent of yours uses that bot; the journal's `pool.deleted_leases_kept` line names it (`some`) and counts them all.
- **Cause:** the delete meant to take the bot out of the pool, because a downloaded copy, a move or the agent's container on its other Docker may answer on it, and that retire failed (the database refused it at that moment: the trail says `bot.retire_failed`). The lease stayed on the deleted agent; an older release could leave one too. Nothing looked at it again.
- **Fix:** upgrade, then restart Hatchabot. At each start, a lease on a deleted agent that had a copy downloaded or moved to another Hatchabot is retired as the delete meant: taken out of the pool with its token (`pool.deleted_lease_settled`), or left and said (`pool.deleted_lease_left`) when another live agent's channel names it. So is a lease its archive or delete marked as left to a copy or to its other Docker (from the release that fixes HB-1781): a restored agent that then ran, or one held for its other Docker whose hold went with the delete, no longer leaves it kept. Any other lease on a deleted agent (one an older release left on an agent with no copy on record) is kept as it is and counted (`pool.deleted_leases_kept`), never freed: Hatchabot cannot tell that nothing answers on it. It costs one place in the pool: Settings → Messaging → Telegram lists it under **Left by a deleted agent**, and **Delete** there takes it out, with its token. It is not given to another agent; to use the bot again, add it to the pool again with its token from @BotFather. Until the release with HB-1546 the app showed it in use and refused to remove it ("is leased to an agent — delete that agent first."), and one a person had added to the pool themselves stopped the machine's owner deleting that person's account ("… still has 1 spare bot. Remove that first.").
- **Fixed in:** `v2.205.0` (HB-1767, HB-1781); **Delete**: `v2.212.0` (HB-1546).
- **Code:** `src/channels/telegramPool.ts` — `settleDeletedLeases`, `removeFromPool`, `markLeftToCopy`; `src/orchestrator/lifecycle/archive.ts` — `leaveBotToCopy`; `src/index.ts`; `src/store/store.ts` — `accountLeftovers`; `test/agentCleanup.test.ts`; `test/archive.test.ts`; `test/start.test.ts`

### A restored agent answers on the same Telegram bot as the copy you downloaded, or as its other Docker
- **Symptom:** you archived an agent whose Telegram bot came from the pool, after downloading a copy of it to run elsewhere (or while it is held on its other Docker), and later restored it. The restored agent answers on the same Telegram bot as the copy, so a message to that bot reaches one or the other.
- **Check:** the agent's trail at the archive says `bot.retire_failed`; `hatchabot bots` lists the bot as leased to the restored agent; the copy (or its other Docker) runs with the same bot.
- **Cause:** the archive meant to take the bot out of the pool, because the copy may answer on it, and that retire failed (the database refused it at that moment). The lease stayed on the agent, and the restore's setup, asking the pool for a bot for the agent, was given back the one the agent already held.
- **Fix:** upgrade, then restart Hatchabot before you restore the agent. Archive and Delete mark a failed retirement when the channel detaches. Each start also marks the lease an archive left on an archived agent, its bot the one that archive recorded, or every lease of an agent archived by a release from before archives were recorded (`pool.archived_leases_marked`, with how many), which covers one an older release left. A restore never wears a marked lease. It retires it then (the journal says `pool.left_lease_retired`) or, refused again, keeps it out of use (`pool.left_lease_kept`), and leases another free bot from the pool. With none free, the agent comes back on the web app only, and its Setup log says no Telegram bot was free, so it carried on without one: attach a bot from its settings. If a restored agent already shows the copy’s bot on its Telegram card, stop the copy or use **Change bot…** to move the local agent onto a spare. When a handoff is recorded, Hatchabot retires the copy’s bot after the replacement commits. On an older install with no handoff record, check Settings → Messaging → Telegram after the change and remove the old bot if it appears as a spare. The machine’s owner can remove a shared house bot.
- **Fixed in:** `v2.205.0` (HB-1781).
- **Code:** `src/orchestrator/lifecycle/archive.ts` — `leaveBotToCopy`; `src/channels/telegramPool.ts` — `markLeftToCopy`, `provision`, `settleDeletedLeases`, `removeFromPool`; `src/orchestrator/lifecycle/agentRecords.ts` — `restore`; `test/archive.test.ts`; `test/poolFlows.test.ts`

### Bulk detach removed one chat app but another is still connected

- **Symptom:** after **Bulk actions → Detach chat app → All chat apps**, an agent still answers on one app, or a detached bot is missing from the spares.
- **Check:** read the reason beside the agent's name in Bulk actions. A partial result lists what detached and what remains. If the result says unconfirmed, open the agent’s sheet once the connection returns to check which apps remain. Check Settings → Messaging for the bot. A pool bot returns to its own pool, which may be the household’s shared pool. Discord bots and Slack apps go to the spare list with their servers or channels.
- **Cause:** each app has its own detach request. One can succeed before another is refused, for example when the agent's machine cannot confirm that its runtime stopped. Running agents stop work to rebuild after each detach. A long rebuild can hold up the next app. Stopped and sleeping agents apply the change at their next start. A pasted Telegram token is forgotten if saving it fails. If parking a Discord bot or Slack app fails, the result says it could not be saved as a spare. Goodbyes are best effort. Detaching Telegram, alone or under All, expires every outstanding invite for that agent, including web-chat invites.
- **Fix:** follow the reason shown. Let an active rebuild finish, or bring the machine back online if it could not confirm the stop. Select the affected agent and the remaining app, then apply Detach again. For a moved copy, see the recovery steps below. If the token could not be saved, add the bot again with its credentials. Send a fresh invite to anyone who still needs one.
- **Fixed in:** `v2.205.0` (HB-1802).
- **Code:** `web/app/bulk.js` — `faDetachApps`, `faApply`. `src/orchestrator/channels/botChanges.ts` — `removeTelegram`, `removeApp`.

### Detach says the agent was moved to another machine

- **Symptom:** the source machine skips the agent in Bulk actions or refuses Detach on its sheet.
- **Check:** compare the destination in the result with the machine now running the agent.
- **Cause:** the source still has a stopped copy. Detaching there used to release the source copy’s bots, even when its Telegram bot still served the destination.
- **Fix:** A personal Telegram bot travels with the agent. A shared house bot travels only when the machine owner makes the copy. Detach it on the named destination. Discord and Slack stay on the source copy. Detach one on the destination only if you connected it there separately. To use it there, press **Set up…** on its Discord or Slack tab on the destination. Use **Runs here again** on the source only if the move was undone.
- **Fixed in:** `v2.205.0` (HB-1805).
- **Code:** `src/api/chat/channelRoutes.ts`; `src/api/agentChecks.ts` — `movedAway`; `web/app/bulk.js` — `faDetachApps`.

### The household's shared Telegram bot is gone after somebody moved, archived or deleted an agent that had it

- **Symptom:** a shared (house) bot is no longer under Settings → Messaging → Telegram for anybody. The agent that wore it belongs to an account that did not set up this machine, and was moved to another Hatchabot, or had **Download copy** → **A copy to run elsewhere** taken before its Archive or Delete. The app may have said "was left to the downloaded copy".
- **Check:** the agent on the other machine has no Telegram bot, or the download named Telegram under "Left out of this file": the bot did not go along. The agent's timeline here has `bot.not_parked` or `migrate.done`.
- **Cause:** only the account that set up the machine can take a house bot along. Archive, Delete and the end of a move did not ask whether the bot had gone, and took it out of the pool with its token, as they must for one that had.
- **Fix:** get the bot's token from @BotFather (the account that made the bot: `/mybots` → the bot → API Token) and add it again under Settings → Messaging → Telegram. After upgrading, a house bot that stayed goes back to the pool: the move does that as it ends and says so, and Archive or Delete do it after a copy. If the move says the bot is still with the copy left here (its machine did not answer), delete that copy. A copy or a move made before upgrading did not note whether it took the bot, and still counts as having it, so that two agents never answer on one bot.
- **Fixed in:** `v2.212.0` (HB-2132).
- **Code:** `src/orchestrator/coordination/dockerHold.ts` — `noteCopy`, `botStayed`; `src/orchestrator/transfer/migrate.ts` — `giveBotBack`; `src/orchestrator/lifecycle/archive.ts` — `archiveAgent`; `src/orchestrator/lifecycle/agentRecords.ts` — `remove`.

### "Runs here again" says to detach Telegram first, and Detach says to press "Runs here again" first

- **Symptom:** an agent was moved to another Hatchabot, and that move was undone or the other server is gone. On the copy left here, **Runs here again** answers `Its Telegram bot went with it to the other Hatchabot … Detach Telegram first`, and Detach answers `was moved to … clear it first`.
- **Check:** its bot came from the pool here (Settings → Messaging), so its token went with it. A pasted bot's token stays, and is not refused.
- **Cause:** each of the two refused until the other was done.
- **Fix:** upgrade, then press **Runs here again**: the agent runs here without that bot, keeps everything it knows, and says so. Give it another bot under Telegram; for the same one, get its token from @BotFather and paste it, once nothing on the other server uses it. Invites sent before no longer work: send new ones.
- **Fixed in:** `v2.212.0` (HB-2192).
- **Code:** `src/orchestrator/lifecycle/agentEdits.ts` — `botGone`, `botLeft`; `web/app/moves.js` — `runsHere`

### A detached Telegram bot is missing from the pool

- **Symptom:** Telegram is detached but the bot is missing from Settings → Messaging. Older versions said it was back in the pool.
- **Check:** read the detach result and check the bot's own pool, including the household's shared pool. A failed save of a pasted token records `channel.recycle_failed` on the agent's timeline.
- **Cause:** detaching the bot and saving a pasted token are separate outcomes. If the save fails, Hatchabot can forget its local token and still accept the detach.
- **Fix:** resolve the storage error shown on the timeline. Use the bot's token from @BotFather to add it to the pool again. Detaching Telegram also expires every outstanding invite for the agent, including web-chat invites. Send a new invite to anyone waiting to join.
- **Fixed in:** `v2.205.0` (HB-1806).
- **Code:** `src/orchestrator/channels/botChanges.ts` — `removeTelegram`; `web/app/sheet.js` — `v2RemoveTelegram`; `web/app/bulk.js` — `faDetachApps`.

### A spare bot or app could not be saved

- **Symptom:** Detach finishes but says the bot or app could not be saved as a spare, or adding a checked bot directly in Settings fails.
- **Check:** look for the bot in Settings → Messaging. For a detach, check the agent’s timeline for `channel.park_failed` (Discord or Slack) or `channel.recycle_failed` (Telegram).
- **Cause:** the spare row could not be written. Earlier versions could leave a credential under the spare key until the next start swept it. Archive could also say it parked the app after reporting a failed save.
- **Fix:** address the storage error shown in the log. After upgrading, a refused save preserves the previous spare and a concurrent Remove takes effect. If Settings says another account already parked the bot, that account keeps its spare. Settings and the pool CLI also refuse to re-stock a Telegram bot while Add is connecting it. Let Add finish and check the agent’s Telegram card. A failed Discord or Slack park can leave an older spare holding its original token. If a copy or the other Docker may still answer, Archive reserves that spare for Restore. Default Delete removes it. If the reservation fails, the channel stays attached and the owner can retry the action after fixing the storage error. If a spare is missing, add it again in Settings with its credentials. SQLite commits the spare and its credential together.
- **Fixed in:** `v2.205.0` (HB-1807, HB-1809).
- **Code:** `src/store/chatSecrets.ts` — `withSpareSecret`, `retireChatSecrets`. `src/secrets/localSecretStore.ts` — `putWithRow`. `src/orchestrator/channels/discordPool.ts` — `parkDiscordBot`. `src/channels/telegramPool.ts` — `addToPool`.

### Initial setup reports a missing Telegram credential or says the bot is already in the pool

- **Symptom:** Setup fails after the owner pasted a bot token. The error says the bot is in the pool, or an older install reports a missing secret when starting the agent.
- **Check:** Look for the handle in Settings → Messaging → Telegram. Telegram treats upper- and lower-case spellings as the same bot. For a missing secret, check whether another agent tried to add that handle while setup was running.
- **Cause:** Stocking won the claim before setup attached the bot. Earlier releases could delete the credential setup had just written or let setup attach a bot the pool could still give to someone else. Setup and Add also wrote the same key. A refused Add could delete the credential setup needed.
- **Fix:** If the pool won, its owner can remove the available spare, then the agent’s owner can press Retry. Hatchabot keeps the pasted token for that retry. If an older release already lost the credential, upgrade and paste the bot token again.
- **Fixed in:** `v2.205.0` (HB-1807, HB-1811).
- **Code:** `src/channels/telegramSpare.ts` — `parkTelegramSpare`, `telegramPoolAllowsSetup`. `src/orchestrator/provisioning/setup.ts` — `runProvisionSteps`.

### Telegram shows a bot in use after Add or Change bot was interrupted

- **Symptom:** after a restart, the pool lists a bot against an agent whose Telegram card shows another bot or no bot. Members who received a Change bot message may open the announced handle and get no answer from this agent. Once reassigned, that handle could reach a different agent.
- **Check:** compare the Telegram card on the agent with Settings → Messaging → Telegram. After recovery, the journal entry `pool.unused_leases_returned` counts the unused leases returned on that start.
- **Cause:** Add or Change bot acquired a pool bot before saving the channel row. Change bot sends the new handle to members before stopping the old bot, so a restart can leave those members with an outdated link.
- **Fix:** upgrade and restart Hatchabot. Recovery keeps bots that a live channel, copy, move, Docker hold or unfinished archive may still use. Any earlier export keeps the lease reserved, even if the export was web-only and the bot was added later. Agents already on the machine when this protection was installed also keep their leases because earlier releases could erase export history. As the owner, check which handle the agent’s Telegram card shows. Start the agent if it is stopped. Use Add or Change bot again if needed, verify the agent replies on the handle shown, and send that link to the members who received the earlier message. Recovery sends no farewell or correction from the unused bot.
- **Restore:** if the journal shows `pool.archived_leases_unmarked`, correct the database problem and restart Hatchabot. An archived agent with a pool lease waits for the startup check before Restore can proceed. If an older Restore already put the agent back on a copy’s bot and Change bot says the agent would not stop, the Telegram card and its credential still work. Retry when its machine answers.
- **During Add:** if Archive is saving the conversation, wait for Archive to finish. Once Add holds the agent, Delete, Archive and detaching an attached chat app report it busy. A moved source names the destination where the owner can add the bot.
- **Fixed in:** `v2.205.0` (HB-1791).
- **Code:** `src/channels/telegramPool.ts` — `settleDeletedLeases`, `#returnUnusedLeases`, `returnUnused`. `src/orchestrator/channels/botChanges.ts` — `addTelegram`, `swapTelegram`. `test/telegramPoolRaces.test.ts`.

### A moved agent or a retired house bot refuses a token reveal

- **Symptom:** the old agent card refuses to show a Telegram token after a move, or a former borrower cannot reveal a retired house bot’s token.
- **Check:** check the move destination on the agent card. For a house bot, sign in as the account that set up this machine and check the bot inventory.
- **Cause:** the source agent has moved away. The account that owns the machine retains ownership of a shared credential after the spare row goes.
- **Fix:** use the destination agent for a moved personal bot. For a house credential still held here, use the machine owner’s bot inventory. A borrower’s Download or Move copy lists Telegram as omitted. Connect a bot on the destination to use Telegram there.
- **Fixed in:** `v2.205.0` (HB-1811).
- **Code:** `src/api/chat/channelRoutes.ts`, `src/orchestrator/channels/chatBots.ts` — `botSecretRefs`; `src/channels/telegramSpare.ts` — `telegramCredentialOwner`.

### A refused Telegram attachment or settings edit points to a different operation
- **Check:** the owner saw a refusal while attaching Telegram or editing agent settings. The operation in Alerts changed as the request ran, and the refusal identified a different operation or omitted its ID.
- **Cause:** the service read the active operation once for the explanation and again for its ID.
- **Fix:** refresh Alerts to see the current operation. Upgrade to the release containing HB-1663 so both fields come from the same record.
- **Fixed in:** `v2.205.0` (S13 review).
- **Code:** `src/orchestrator/channels/botChanges.ts` — `refuseAgentWork`; `src/orchestrator/lifecycle/agentEdits.ts` — `refusedOnDisk`

### A Start, source switch or pasted bot request finishes after the first account takes ownership

- **Check:** the request began before the first account adopted the agent. Compare the time of the handover with the Start card, settings change or Telegram attachment. The former owner may have seen recovery details or connected a bot after the handover.
- **Cause:** the request used the ownership it checked before waiting for Telegram or the runtime.
- **Fix:** sign in as the current owner, check Alerts and the agent’s Telegram bot, and retry the intended change. Upgrade to the release containing HB-1663. The shared check reads the current owner with the operation, and attachment checks ownership again before connecting the bot.
- **Fixed in:** `v2.205.0` (HB-1663).
- **Code:** `src/orchestrator/coordination/agentWork.ts` — `agentWorkRefusal`; `src/orchestrator/channels/botChanges.ts` — `addTelegram`; `src/orchestrator/lifecycle/power.ts` — `startStopped`; `src/orchestrator/lifecycle/agentEdits.ts` — `refusedOnDisk`

### New agent shows an old count of ready Telegram bots

- **Symptom:** a bot was parked or taken, and New agent briefly shows the previous number ready.
- **Check:** compare the count in New agent with Settings → Messaging → Telegram. In the browser's network panel, check whether an earlier pool request finished after a later one.
- **Cause:** overlapping refreshes each saved their result when it arrived. A slow reply could put the old count back. Discarding every reply with a newer request pending could also leave the count stuck.
- **Fix:** refresh the page and reopen New agent. With the fix, each successful read updates the count until a newer answer arrives. An open New agent form updates its count, pool choice and empty-stock message. Setup reads stock again after a park even if a refresh replaced the card. Closing Setup cancels a pending second-factor retry for its token.
- **Fixed in:** `v2.205.0` (HB-1672).
- **Code:** `web/app/setup.js` — `refreshPoolCount`, `wizardAddBot`; `scripts/ui/held-reads.js` — `poolCountKeepsNewestReply`, `poolCountKeepsParkedBot`.

### A named Telegram invite shows only “Let them in” on the home card

- **Check:** one named invite is waiting for its member to link Telegram. The agent’s pairing response identifies that member for this request, but the home card only offers generic admission.
- **Cause:** the fleet response and the home refresh both dropped the invitee’s name and member ID.
- **Fix:** use a build containing HB-1883 and refresh Home. If you recognize the sender, choose **Yes, it's …** to link them to the existing seat. **Someone else** admits a separate member.
- **Fixed in:** `v2.207.0` (HB-1883).
- **Code:** `src/api/chat/channelRoutes.ts` — `knockInvitee`; `web/app/cards.js` — `refreshNow`, `renderV2Joins`.

### Overview or the Telegram panel admits an invited person as a second member

- **Check:** the same knock offers **Yes, it's …** on Home and only **Let them in** on the agent's page.
- **Cause:** the agent's two views omitted the invited seat when submitting the approval.
- **Fix:** use the named button on Home. After upgrading, Home, Overview and the Telegram panel all offer it. Choose **Someone else** when the request is from a different person.
- **Fixed in:** `v2.208.0` (HB-1905).
- **Code:** `web/app/cards.js` — `knockAdmission`, `approve`.

### Home offers the invited seat to a returning Telegram sender

- **Check:** the sender already has a Telegram seat on the agent, or uses the owner's linked Telegram. Another person's named invitation is waiting. On an affected version, confirming the name restores the sender's existing access and the invitation stays open.
- **Cause:** the card checked the waiting seat without checking who already held the sender's Telegram identity.
- **Fix:** refresh Home. A fixed version offers the named action only for an unbound sender. If the sender was linked after the card appeared, the server asks you to refresh and preserves the invitation.
- **Fixed in:** `v2.207.0` (HB-1883).
- **Code:** `src/orchestrator/members/members.ts` — `waitingInvitees`, `admitMember`.

### A named invitation remains visible at sign-in or in a demo screenshot

- **Check:** let the session end with a named join request on Home, or open Home with `?demo` and check the confirmation button and toast.
- **Cause:** a session ending left the last join list and its pending read alive. The button and toast also repeated the invitee's name outside the question's screenshot mask.
- **Fix:** on an affected version, reload the page before sharing the screen. The fix clears the list at session end, reads it again after sign-in, blurs the button name in demo mode and confirms admission without repeating the name.
- **Fixed in:** `v2.207.0` (HB-1883).
- **Code:** `web/app/cards.js` — `pairingsDrop`, `renderV2Joins`, `approve`.

### Discord setup says it could not describe the application, then limits token checks

- **Check:** either Discord credential lookup reports HTTP 429 or 5xx, or Discord returns success but its response cannot be read.
- **Cause:** Hatchabot counted a temporary lookup failure or an incomplete response as a refused token.
- **Fix:** retry after Discord recovers. On an older release, a spent token-check allowance must also expire.
- **Fixed in:** `v2.208.0` (HB-1879).
- **Code:** `src/channels/discord.ts` — `discordConnector`.

### A member's access is still being settled

- **Symptom:** Moving an agent or downloading its full backup reports “A member's access is still being settled.”
- **Check:** Look for an interrupted join, pairing approval or Discord unlink for that agent. Check that its runner can reach the agent's stored files.
- **Cause:** Hatchabot recorded a change to chat access before writing the agent's files. Copying those files while cleanup is pending could carry an unfinished approval to the copy.
- **Fix:** Let an active approval finish. If the runner was offline, bring it back and start or wake the agent, then retry the move or download. Hatchabot also retries cleanup when it starts. After a failed join, use a fresh invitation if prompted. A member who already has web chat can use it or ask the owner to open **Sharing → Members → Let them in again**.
- An upgrade after rollback also preserves a seat re-opened on the older release while removing the previous admission’s grant.
- **Fixed in:** `v2.209.0` (HB-1921, HB-1934, HB-1935, HB-1936).
- **Code:** `src/orchestrator/members/members.ts` — `applyAccess`, `recoverMemberAccess`; `src/orchestrator/transfer/transfer.ts` — `requireSettledMemberAccess`.

### The join page accepted an invitation, but the bot did not let the person in

- **Check:** Look in the agent’s timeline for “The invitation could not finish approving a chat account.” The owner also gets the instructions through their linked manager bot when available.
- **Cause:** The app accepted the invitation before the chat service finished approving the first message or adding room access.
- **Fix:** Hatchabot retries a request that still matches the invitation after cleanup. If the timeline asks for a new invitation, send one and ask the person to message the bot again. For an independently active seat, use **Sharing → Members → Let them in again**. If cleanup is still pending, bring the runner online and start the agent first.
- A bot status refresh can interrupt manual approval or Add known on affected builds. Retry after refreshing the page. In v2.209.0 both actions recheck the bot identity independently of its last status check.
- On upgrade, a timeline notice names the affected members when an old first-message window has to close. Open Sharing → Members → Let them in again.
- **Fixed in:** `v2.209.0` (HB-1934, HB-1936).
- **Code:** `src/orchestrator/members/claim.ts` — `claimFirstContact`. `src/orchestrator/members/invitations.ts` — `watchJoin`.

### Discord unlink reports that an agent still knows the account

- **Symptom:** Unlink Discord names one or more agents and says the unlink is incomplete.
- **Check:** Read the reason beside each agent. A busy agent may be finishing an admission. A runner may be offline, or its stored volume may be missing.
- **Cause:** Unlink must remove the saved approvals from every affected agent, including an agent that was still granting access when unlink began.
- **Fix:** Let any active operation finish and bring the named runner back online. If the volume is missing, restore access to the agent's files. Choose **Unlink Discord** again. Hatchabot keeps the unfinished work across restarts. Once unlink succeeds, a new explicit pairing can link the account again. For an Add known alias copied before this upgrade, unlink Discord from the account that received the alias. Older bindings did not record who supplied it.
- **Fixed in:** `v2.209.0` (HB-1933).
- **Code:** `src/orchestrator/members/roster.ts` — `forgetDiscord`; `src/store/memberStore.ts` — `beginUnlink`, `finishUnlink`.

### Bot-name sync renames Telegram after a channel typo

- **Check:** Inspect the `kind` sent to bot-name sync. It accepts `telegram`, `discord` and `slack`. Omitting it selects Telegram.
- **Cause:** Older builds treated unknown kinds as Telegram.
- **Fix:** Correct the spelling and sync the intended bot. Upgrade to get a 400 response before any rename when the kind is unknown.
- **Fixed in:** `v2.210.0` (HB-1875).
- **Code:** `src/api/chat/channelRoutes.ts`, `src/orchestrator/channels/knocks.ts` — `pairingKind`.

### Re-check drops Slack rooms in a large workspace

- **Check:** Open the Slack card and choose **Re-check**. The warning says whether Slack had more rooms after page 20, stopped answering partway through discovery, or refused permission to list rooms. For a permission warning, add the named scope under **OAuth & Permissions**, reinstall the Slack app and re-check.
- **Cause:** Earlier builds saved the first 20 pages as the complete list. A rebuild then applied that shortened list.
- **Fix:** Upgrade before re-checking. On first connection the picker offers the rooms found. Re-check keeps previously saved rooms until a check returns a complete list.
- **Fixed in:** `v2.210.0` (HB-1880).
- **Code:** `src/channels/slack.ts` — `slackConnector`. `src/orchestrator/channels/botChanges.ts` — `recheck`.
