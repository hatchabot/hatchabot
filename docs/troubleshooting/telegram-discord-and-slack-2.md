# Troubleshooting: Telegram, Discord and Slack (part 2 of 2)

Covers: agents' Telegram bots and the bot pool, Discord and Slack, who can reach an agent there (invitations, knocks, members), and changing or detaching a bot.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file. This area is in 2 parts: [part 1](telegram-discord-and-slack-1.md), part 2.

### Someone you removed can still message the agent, though Members no longer lists them
- **Symptom:** you removed a member (or unlinked your Discord account), Members no longer lists them, but the agent still answers their direct messages on that chat app until its next rebuild; open the agent → Sharing → Access → **Verify now** and it says `removed, but the agent still lets them in`.
- **Check:** the agent's `openclaw.json` has their chat id under `channels.<app>.accounts.<account>.allowFrom`, and its log has, within seconds of `member.revoked` (or of the time you unlinked: a Discord unlink that works logs nothing), a door write (`channel.dm_policy` with `set`: the five-minute sweep, or another window closing) or a room grant (`member.room_granted`).
- **Cause:** a removal takes the person's id out of the agent's allowlists on its volume, then marks them removed. Other writes of the same files ran at the same time, each reading the file, changing it and writing it all back: the door put back to rest read the person as still a member and wrote their id back once the scrub was done, and a write that had read the file before the scrub and landed after it (the door opened for an invite, a room grant for someone else, a restore's clean-up) wrote back the copy it had read, with them in it.
- **Fix:** before upgrading, rebuild the agent: its build writes `openclaw.json` from the members again, and leaves them out; then **Verify now**. Removing them again does nothing once they are listed as removed. On OpenClaw 2026.7 their id can also have been written back into the approvals file (`credentials/<app>-<account>-allowFrom.json`), which a rebuild keeps: add them again (an invite, or **Add** beside their name under Members, for someone who uses another of your agents) and remove them again. After upgrading, a removal and Hatchabot's writes of who may reach the agent on its volume (its door, grants, removals and scrubs, a file size limit, a restore's clean-up) run one at a time, in the order asked for, the door is written with who the members are at that moment, and a grant for someone being removed, or whose chat id was unlinked meanwhile, writes nothing.
- **Fixed in:** `v2.193.0` (HB-1554).
- **Code:** `src/orchestrator/members/members.ts` — `inChannelConfigTurn`, `writeDmPolicy`, `revokeMember`; `src/orchestrator/channels/knocks.ts` — `restDoor`; `src/orchestrator/members/claim.ts` — `scrubApproval`

### Anyone can knock reports enabled but returns to invite only after overlapping changes
- **Symptom:** two enable requests overlap; one fails and the other reports success, but the saved setting is off.
- **Check:** refresh the agent's Sharing page after both requests finish; compare the setting with the successful response.
- **Cause:** a failed older request restored its captured value over the newer setting. An overlapping request could also capture an optimistic value that had never successfully applied (HB-1584).
- **Fix:** refresh and set the intended value once. The fix lets only the latest request roll back, using the settled baseline for overlapping requests. A superseded request returns a conflict with the current setting instead of overwriting it.
- **Fixed in:** `v2.195.0` (HB-1584).
- **Code:** `src/orchestrator/channels/pairingChanges.ts` — `knockChanges`, `setAllowKnocks`; `test/knockChanges.test.ts`
