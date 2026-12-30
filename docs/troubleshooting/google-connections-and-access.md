# Troubleshooting: Google connections and access

Covers: Google accounts connected to agents, the Google OAuth client, and Access: who can reach an agent, and with what.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Google connections and access

### A detached or deleted Google account still works in an agent
- **Check:** in the agent, `gog auth list --json` still names the account after it was detached, or after its connection was deleted under ⚙ Settings → Connections; the trail may show `connection.remove_failed`.
- **Cause:** before v2.153.0, removing an account from an agent was fire-and-forget: a failed `gog auth remove` was logged as removed and its pending record cleared, and a detach while the agent was stopped saved no record, so deleting the connection afterwards lost the only note of the email. A connection sync running during a detach could also import the account again from a list read before it.
- **Fix:** upgrade. Removals are now recorded before anything is deleted and retried at every start, wake or rebuild until gog confirms the account is gone. On an older version, run `~/.local/bin/gog auth remove --force -- "<email>"` in the agent's shell; to cut access everywhere, also revoke the app at myaccount.google.com → Security → Third-party access.
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/google/googleConnections.ts` — `dematerializeConnection`, `removeQueuedNow`, `syncConnections`

### An agent can still use a Google account right after it was attached and detached
- **Check:** `gog auth list --json` in the agent still lists the account, but the agent's page shows no attachment and nothing is pending; an attach and a detach (or a delete) were done within a few seconds of each other.
- **Cause:** the detach or delete ran while the attach was still importing the account: the removal ran first and cleared its record, then the import put the credential back.
- **Fix:** upgrade. Then attach the account and detach it again, or rebuild the agent.
- **Fixed in:** `v2.153.1`
- **Code:** `src/orchestrator/google/googleConnections.ts` — `withConnectionLock`, `offAgainIfDetached`

### Alerts says "It can still reach what it should not: <account>: still there"
- **Check:** open the agent → Sharing → Access → Verify now; the ⚠ line names the account, bot, folder, variable or person, and when it was found.
- **Cause:** the last look inside the running agent found something Hatchabot no longer gives it — a Google account detached while the removal failed, a bot it was moved off still in its OpenClaw settings, a variable or folder removed but the agent not rebuilt yet.
- **Fix:** rebuild the agent (it writes its settings again and takes detached accounts off), then Verify now. For a Google account, detach it again while the agent runs.
- **Fixed in:** `v2.157.0`
- **Code:** `src/orchestrator/google/accessOverview.ts` — `verifyAgentAccess`

### Access lists Google accounts the agent never had as "removed — verified gone"
- **Check:** Sharing → Access on an agent with no Google account attached lists each of your Google connections, every one "removed — verified gone", after Verify now or a start, wake or rebuild.
- **Cause:** each look records every connection of yours as held or not, and the overview showed any not held as a removal for a week, whether or not the agent ever had it.
- **Fix:** upgrade. Only an account the agent had (found there before, or removed from it) shows as removed, for a week from when it went. Nothing was ever given to the agent: the rows were a display fault.
- **Fixed in:** `v2.170.0`
- **Code:** `src/orchestrator/google/googleConnections.ts` — `recordGoogleSeen`, `goneDetail`; `src/orchestrator/google/accessOverview.ts` — `accessOverview`

### Access shows "removal pending over a day" for a Google account
- **Check:** Sharing → Access shows the account with ⚠ and "removal pending since …"; is the agent stopped, asleep, or on a runner that is off?
- **Cause:** a removal runs only inside a running agent: it waits for the next start, wake or rebuild — or gog's remove kept failing.
- **Fix:** start or wake the agent (the removal runs then), then Verify now; if it stays, rebuild it.
- **Fixed in:** `v2.157.0`
- **Code:** `src/orchestrator/google/googleConnections.ts` — `syncConnections`

### Access shows "a different token is running" on the Telegram bot
- **Check:** Sharing → Access → Verify now; the Telegram line has ⚠ "a different token is running".
- **Cause:** the bot token in the agent's `openclaw.json` is not the one Hatchabot holds for its channel (a hand edit, or a restore from an older backup).
- **Fix:** rebuild the agent: Hatchabot writes its bot settings again.
- **Fixed in:** `v2.157.0`
- **Code:** `src/orchestrator/google/accessOverview.ts` — `accessProbeScript`

### The "a different token is running" warning went away after a Verify now, though nothing was rebuilt
- **Check:** the agent's chat-app line said ⚠ "a different token is running", then a later Verify now showed it ✓ with no rebuild or change of bot in between; the service log shows a failed read of a stored secret around then.
- **Cause:** when Hatchabot's own copy of the bot's token could not be read, nothing was compared, and the check was recorded as the right bot.
- **Fix:** upgrade; such a check keeps the difference found before (and its time) and lists the bot under what it skipped. Rebuild the agent to put the right bot back.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/google/accessOverview.ts` — `verifyAgentAccess`

### Access says a removed person is still let in, though only a turned-off bot account approved them
- **Check:** Verify now marks the person "removed, but the agent still lets them in"; their only approval is under a bot account that is switched off in the agent's settings (an old bot replaced by a new one), in OpenClaw's pairing store (2026.8 or newer).
- **Cause:** the approvals read from the pairing store were counted whatever account they were kept under, while those in an `allowFrom` file of a turned-off account were already left out.
- **Fix:** upgrade, then Verify now again: approvals under a turned-off account are not counted. Nothing could reach the agent through that account; the warning was wrong.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/google/accessOverview.ts` — `accessProbeScript`, `PAIRING_DB`

### An agent still holds a Google account after its connection was deleted
- **Check:** the agent's Sharing → Access (or `gog auth list --json` in the agent) still lists the deleted connection's email, but the connection is gone from Connections and the agent has no pending removal for it; usually the agent was rebuilt, started or woken around the delete, and the same Google account is connected under another person's account (so the grant was not revoked).
- **Cause:** the delete took the account off each agent but left the agent attached until the end; a sync in that gap imported it again after its removal record was cleared.
- **Fix:** upgrade; then remove the account inside the agent (`gog auth remove --force -- <email>`) or attach and delete again.
- **Fixed in:** `v2.158.1`
- **Code:** `src/orchestrator/google/googleConnections.ts` — `materializeConnection`

### Every Google account stopped working after a new OAuth client was saved
- **Check:** ⚙ Settings → Connections marks accounts "made with an earlier OAuth client"; the agents' Google tools fail to refresh their token; the trail shows `google.client_replaced`. Before v2.160.0 nothing was marked: the client had been removed and a different one saved, or saved over the old one.
- **Cause:** a refresh token works only with the OAuth client that issued it. Saving a client with a different client ID paired every stored token with the new client.
- **Fix:** put the original client back if you still have it, or press **Connect again** beside each marked account and pick it (each person, from their own login; on a page without that button, tick every service the account has, then Connect). From v2.160.0 saving a different client ID asks first, naming how many accounts will need connecting again; a new secret for the same client ID does not.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/data/googleRoutes.ts` — `/v1/google-oauth/client`; `src/orchestrator/google/googleClient.ts` — `save`, `countConnectionsFromOtherClient`; `src/orchestrator/google/googleConnections.ts` — `materializeConnection`

### Removing the Google OAuth client said it was gone, but Connections still shows it configured
- **Check:** after Remove, ⚙ Settings → Connections still shows the client; from v2.160.0 Remove says "could not be removed from the secret store".
- **Cause:** a failed delete in the secret store was swallowed and the answer said the client was removed.
- **Fix:** upgrade and press Remove again; if it keeps failing, the server log names the secret-store error (`google.client_remove_failed`).
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/data/googleRoutes.ts` — `/v1/google-oauth/client`; `src/orchestrator/google/googleClient.ts` — `remove`

### A Google account came back after Disconnect in the agent's Connections
- **Check:** the account was attached under ⚙ Settings → Connections and disconnected from the agent's own Connections list; after its next start, wake or rebuild `gog auth list --json` in the agent names it again, and the account still shows attached to the agent under ⚙ Settings → Connections.
- **Cause:** that Disconnect only removed the account from gog inside the agent and left the attachment, so the next sync imported it again. The page detached it first, but fell back to the plain remove when it could not read the connection list.
- **Fix:** upgrade, then Detach it (or Disconnect again). From v2.160.0 the server detaches an attached account and records the removal, whatever the page sends.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/data/googleRoutes.ts` — `/v1/agents/:id/connections/:email`; `src/orchestrator/google/connectionVault.ts` — `disconnect`; `web/app/connections.js` — `disconnectAccount`

### A failed Google removal was cleared although the account was still in the agent
- **Check:** the trail shows `connection.remove_failed` and then `connection.removed_from_agent` with `alreadyGone`, yet `gog auth list --json` in the agent still names the account.
- **Cause:** when the remove failed, an account list without an `accounts` array (for example `{}`) was read as "holds nothing", which confirmed the removal and cleared its retry.
- **Fix:** upgrade, then detach the account again (or rebuild the agent). From v2.160.0 only a real list confirms a removal; anything else keeps the retry.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/google/googleConnections.ts` — `gogAccounts`, `dematerializeConnection`

### A Google account shows Drive (or Calendar, …) as connected, but the agent gets permission errors there
- **Check:** in the agent, `gog auth list --json` lists the account with the service, yet every call to it fails with "insufficient permission" / 403; at Google, myaccount.google.com → Security → Third-party connections shows the Hatchabot app without that access.
- **Cause:** Google's consent screen lets you untick a service. The connection recorded every service asked for, not the ones Google granted.
- **Fix:** upgrade, tick every service the account should have, press Connect, pick the account and leave them all ticked at Google. The connection now lists only what was granted, and the page after consent names any service that was not.
- **Fixed in:** `v2.160.0` (#174)
- **Code:** `src/orchestrator/google/googleConnections.ts` — `grantedServices`, `exchangeGoogleCode`, `isGoogleService`

### After connecting a Google account again, its agents can no longer use Sheets, Docs or Contacts

- **Check:** ⚙ Settings → Connections lists fewer services under the account than before (often only gmail, calendar, drive), and its last consent is the day the trouble began; the agents get "insufficient permission" on the others.
- **Cause:** A new sign-in has the services ticked beside **Connect** and takes the old one's place. After every page load those are Gmail, Calendar and Drive, whatever the account had, and nothing said that the others went.
- **Fix:** Tick every service the account should have, press **Connect Google account…**, pick the account and leave them all ticked at Google; then attach it to its agents again if the page asks for it. Since the fix, **Connect again** beside an account asks for the services it has, and the page after Google's names any it had and no longer has.
- **Fixed in:** `v2.212.0` (HB-2113).
- **Code:** `web/app/connections.js` — `startGoogleConnect`; `src/orchestrator/google/googleClient.ts` — `link`, `dropped`; `src/api/data/googleRoutes.ts` — `'/v1/connections/google/callback'`

### An agent says it cannot read Gmail, and you need to know why
- **Check:** the agent's Connections → **Test Gmail** beside the account, with the agent running. It checks the sign-in, then asks Gmail for the inbox's counts, and says which failed: the sign-in expired or was revoked, the OAuth client, an administrator's block, the Gmail API off in your Google Cloud project, Gmail unticked at consent, no mailbox, Google limiting or down, or no way out to Google.
- **Cause:** one of those; the test names it. Before it there was no way to tell them apart short of asking the agent. `gog` also keeps using an access token for up to an hour after the sign-in behind it was revoked, so a call that works does not prove the sign-in is good, which is why the test checks that first.
- **Fix:** the one the test gives. Most often: press **Connect again** beside the account under ⚙ Settings → Connections, then attach it to the agent again. A pass does not cover sending, which the test does not try.
- **Fixed in:** `v2.172.0`
- **Code:** `src/orchestrator/google/googleConnections.ts` — `testGmail`, `gmailFailure`; `web/app/connections.js` — `testAgentGmail`

### "Cannot send mail" is gone from an agent's Google account after an App was installed in it
- **Symptom:** a Google account was attached to an agent with **no send** ticked. Later an App that uses the same account was installed in that agent (its Overview → **Run an app from a repo…**), and since then "cannot send mail" is gone from the account on the agent's **Access**, and nothing keeps the agent from sending mail from it.
- **Check:** the agent has an App whose settings name that account, and the account's line on **Access** says nothing about sending, though it was attached with "no send".
- **Cause:** the App's install attached the account again without a word about "no send", and that was read as "may send".
- **Fix:** upgrade: an install keeps the choice the account is attached with, and its dialog says beside the account whether the app can send mail from it. A choice already lost is not put back: on the agent's **Data** tab, Connections, disconnect the account and attach it again with **no send** ticked. (Before the upgrade "no send" does not keep an agent from sending at all: see "An agent could send mail from a Google account attached with "no send"" below.)
- **Fixed in:** `v2.212.0` (HB-2205).
- **Code:** `src/orchestrator/google/connectionVault.ts` — `attach`; `src/api/data/googleRoutes.ts`; `web/app/sheet.js` — `appConnPicked`

### An agent says it has no Google account, no Gmail or Drive tool and no shell, although one is attached
- **Check:** the agent's Connections → **Test Gmail** passes, or `gog auth list --json` inside the agent names the account, while the agent denies having it and may offer to set up OAuth or install a Google plugin. Hatchabot shows the account attached, and the agent's Setup log has `connection.materialized`. The agent's model is on OpenClaw's preferred list for Code Mode (`docs/tools/code-mode/configuration.md` in the OpenClaw package, for example `claude-sonnet-5`), and `tools.codeMode` is not set.
- **Cause:** OpenClaw's Code Mode, on by default for those models. The model sees an `exec` tool that takes JavaScript and is told it is not a shell, and searching its tool catalog for `gog` or `gmail` finds nothing, because `gog` is a shell command. Before this fix nothing told the agent an account was attached, and its `openclaw` tool reported none, because accounts are not in OpenClaw's config. The agent may then have saved "no Google account" to its `MEMORY.md`. The sign-in itself is fine.
- **Fix:** upgrade, then rebuild the agent, or stop and start it. Its `AGENTS.md` then has a **Google accounts** section naming the account and saying how to run `gog`, and telling it that a saved claim to the contrary is out of date. Then type `/new` in its chat and ask in plain words. If it still denies having the account, take the claim out of its `MEMORY.md` and try `/new` again. The plugin it offers is third-party and is not needed. An older agent keeps its old gog skill, because a build never overwrites a skill, and the section is what corrects it.
- **Fixed in:** `v2.172.1`
- **Code:** `src/openclaw/workspace.ts` — `googleAccountsSection`; `src/orchestrator/google/googleConnections.ts` — `attachedGoogleAccounts`; `src/orchestrator/files/agentsMd.ts` — `syncDataSourceDocs`; `src/openclaw/skills.ts` — `GOG_SKILL_MD`

### After connecting a Google account again, a running agent still fails with the old sign-in
- **Symptom:** an account's sign-in at Google ran out (`invalid_grant`; after 7 days while your OAuth app is in Testing), you pressed **Connect** again and signed in, and the agent's Gmail, Calendar or Drive still fail. Settings → Connections said "stale — reconnect this account, then re-attach this agent to pull the new token" beside it.
- **Check:** the agent has been running since before you connected the account again, and its Setup log has no `connection.materialized` after that. Now the same row says "still has the sign-in from before this account was connected again" while the new one is on its way.
- **Cause:** an agent was given an account's sign-in when it was started, rebuilt or attached to it, and not when the account was connected again: one that kept running kept the one Google had ended.
- **Fix:** upgrade: a running agent is given the new sign-in at once, a busy one within about ten minutes, and any other at its next start; the first pass after the upgrade also mends agents that are behind now. Until then, stop and start the agent. If the row stays, its Setup log says why the import failed (`connection.materialize_failed`), and Hatchabot tries again, less often each time. Signing in as another Google account adds that one to the list and changes nothing for the agents: attach it to them yourself. To end the 7 days, press **Publish app** on Google's consent screen.
- **Fixed in:** `v2.212.0` (HB-1574).
- **Code:** `src/orchestrator/google/clientSecretDelivery.ts` — `deliverSignIn`, `clientSecretSweep`; `src/orchestrator/google/googleClient.ts` — `link`; `src/store/connectionStore.ts` — `connectionsOwedClientSecret`, `OWED_SIGN_IN`; `test/reconnectedGoogleAccount.test.ts`

### After connecting a Google account again, an agent still fails with the old sign-in, while Connections says every agent is up to date
- **Check:** Settings → Connections shows the account with no agent marked as behind, yet the agent's Google calls fail as before the reconnect (an expired or revoked sign-in); its Setup log has `connection.materialized` for that account a little before the reconnect finished.
- **Cause:** the agent was importing the account's old sign-in (a rebuild, a wake or an attach) when it was connected again. The import was recorded as done when it ended, after the new consent, so it counted as current although it carried the old token.
- **Fix:** upgrade: the import is now dated by when it read the token, so the agent counts as behind and is given the new sign-in (the entry above; before that fix it was shown as stale). Until then, detach the account from the agent and attach it again (or rebuild the agent).
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/google/googleConnections.ts` — `materializeConnection`; `src/store/connectionStore.ts` — `markConnectionMaterialized`; `src/api/data/googleRoutes.ts` — `'/v1/connections'`; `src/orchestrator/google/connectionVault.ts` — `stale`

### An agent's Connections says "None yet" for Google accounts it has
- **Check:** the agent is running and was signed into the account (it uses it, or Access lists it), and opening its Connections again a little later lists it.
- **Cause:** when reading the agent's list of accounts failed (the container was busy, or the read printed something else), the list was shown as empty instead of as unread, with no Disconnect buttons.
- **Fix:** upgrade: a failed read now says "Couldn't read which Google accounts it is signed into just now". Open the agent's Connections again in a moment.
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/data/googleRoutes.ts` — `'/v1/agents/:id/connections'`; `src/orchestrator/google/connectionVault.ts` — `accountsIn`; `src/orchestrator/google/googleConnections.ts` — `gogAccounts`

### A removed member's "still lets them in" warning disappeared after Verify now, or Verify now says "people on telegram (pairing store: …)" was skipped
- **Check:** Sharing → Access → Verify now; from v2.158.1 the skipped list names the unread source, e.g. `pairing store: EACCES`, `pairing store: ERR_SQLITE_ERROR`, `allowFrom file: not valid JSON`.
- **Cause:** a source OpenClaw uses to admit chat users (`~/.openclaw/openclaw.json`, `credentials/*-allowFrom.json`, `state/openclaw.sqlite`) could not be read inside the agent — permissions, a node without `node:sqlite`, a schema change. Older releases took that to mean nobody was admitted.
- **Fix:** upgrade so the warning is kept; then fix the named source (file permissions, or rebuild the agent on a current image) and Verify again — the person is shown as gone only after a complete read.
- **Fixed in:** `v2.158.1`
- **Code:** `src/orchestrator/google/accessOverview.ts` — `accessProbeScript`, `verifyAgentAccess`

### Access says nobody else is admitted, but someone not in the members can still message the agent
- **Check:** in the agent's `~/.openclaw/openclaw.json`, `channels.<app>.allowFrom` or `channels.<app>.groupAllowFrom` (not under `accounts`), or an account's `groupAllowFrom`, lists their id.
- **Cause:** the access check read only each bot account's `allowFrom`; a list set for the whole chat app, or for its groups, admits people too and was missed.
- **Fix:** upgrade and Verify now: those lists are read, and a person they admit who is not a member shows as ⚠. Take the id out of that list (Hatchabot does not write it), then Verify again.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/google/accessOverview.ts` — `accessProbeScript`

### Verify access shows a removed person as gone, but they still talk to the agent in a Slack channel or Discord server
- **Check:** the person was removed and Access → Verify lists nobody for that chat app, yet the agent still answers them in a channel or server.
- **Cause:** the check read the DM lists and the pairing store, but not the channel and server `users` lists that Hatchabot also writes.
- **Fix:** upgrade, then run Verify again. Anyone left in a room's list now shows up, and removing them again clears it. A rebuild rewrites the room lists from the member list.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/google/accessOverview.ts` — `accessProbeScript`

### A Google account was reported removed from an agent but was still there
- **Check:** the agent's activity has `connection.removed_from_agent` for the account, but `gog auth list` inside the agent still names it, or lists entries with no `email` field.
- **Cause:** the list of accounts gog printed was read leniently: an entry without an email was dropped, so a list that did name the account (in another shape) read as "not there", and a failed remove passed as done.
- **Fix:** detach the account again, or run Verify on the agent. Since the fix, a list with any entry Hatchabot cannot read is no answer, and the removal stays pending until a clean list shows it gone.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/google/googleConnections.ts` — `gogAccounts`, `dematerializeConnection`

### Verify did not notice a Discord or Slack bot running another token
- **Check:** the agent's Discord or Slack bot answers as a different bot than the one in Hatchabot, yet What it can reach shows the bot with no "a different bot token is running".
- **Cause:** only Telegram's token was compared with the one Hatchabot holds.
- **Fix:** run Verify again after upgrading; a mismatch shows as "a different bot token is running — rebuild it". Since the fix, every chat app's token is compared (Slack's bot token, which Hatchabot keeps with the app token).
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/google/accessOverview.ts` — `verifyNow`, `botTokenOf`

### What it can reach said someone could still talk to an agent on a chat app that is off
- **Check:** a person shows as still let in (an alert after removing them) but the chat app or the account they were on is turned off in the agent's OpenClaw settings (`enabled: false`).
- **Cause:** the check counted the allow lists of turned-off chat apps and accounts as access.
- **Fix:** run Verify again after upgrading. Since the fix, a turned-off chat app or account admits nobody in the check.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/google/accessOverview.ts` — `accessProbeScript`

### A removed member shows as removed in the access overview, but can still message the agent
- **Symptom:** the access overview shows a member as removed, yet they can still message the agent.
- **Check:** the agent's openclaw.json channel (or the account) has `dmPolicy` "open", or `allowFrom` ["*"].
- **Cause:** the check looked only for exact chat ids, so a door open to everybody was missed.
- **Fix:** before upgrading, close the door (pairing or an allowlist) and Verify now. After upgrading the member shows as still let in.
- **Fixed in:** `v2.191.0` (HB-0932).
- **Code:** `src/orchestrator/google/accessOverview.ts` — `accessProbeScript`, `verifyNow`

### Access results don't match the agent after a move or rebuild
- **Symptom:** the access overview shows results with a fresh "checked" time that don't match the agent as it is now, after a move or rebuild during Verify now.
- **Check:** the agent was moved, rebuilt or stopped while Verify now ran.
- **Cause:** findings from the old container were written after the change.
- **Fix:** Verify now again. After upgrading the toast says `Not checked: it was stopped, rebuilt or moved while it was being looked at, so what was found there is not kept — verify it again. The last results stay.`
- **Fixed in:** `v2.191.0` (HB-0967).
- **Code:** `src/orchestrator/google/accessOverview.ts` — `verifyAgentAccess`, `verifyNow`

### After deleting a Google connection, the account still lists this app under Third-party access
- **Symptom:** after a Delete, the Google account still lists this app under Google Account → Third-party access, and the trace says `keptForOtherAccount: true`.
- **Check:** another owner here has the same account connected, under a client id with a different number before its first dash (another Google Cloud project).
- **Cause:** the grant was kept for any other connection of the same address, though another project's client shares no grant.
- **Fix:** before upgrading, remove the app's access in the Google Account page by hand. After upgrading it is revoked.
- **Fixed in:** `v2.191.0` (HB-0968).
- **Code:** `src/orchestrator/google/connectionVault.ts` — `remove`; `src/orchestrator/google/googleConnections.ts` — `sameGoogleGrant`

### A Google account said "connected", then vanished from the list
- **Symptom:** an account said connected, then vanished from the list, or its agents' Google calls fail with a revoked token.
- **Check:** the trace shows `connection.linked` between a `connection.detached` and a `connection.unlinked` of the same address.
- **Cause:** connecting it again while it was being deleted let the delete revoke the new consent.
- **Fix:** connect it again. After upgrading the new consent stays, and the link waits for the delete to finish.
- **Fixed in:** `v2.191.0` (HB-0879).
- **Code:** `src/orchestrator/google/connectionVault.ts` — `remove`; `src/orchestrator/google/googleClient.ts` — `link`; `src/orchestrator/google/googleConnections.ts` — `withVaultTurn`

### After restoring an older backup, an agent can use a Google account that was deleted
- **Symptom:** after deleting a Google connection and restoring an older backup, the agent can still use that account, and the access overview lists it on the agent.
- **Check:** `gog auth list` inside the agent names it, and another owner here has the same account connected (so its token is still good).
- **Cause:** the backup held the account's files from before the delete, and nothing took them off again.
- **Fix:** the agent's Disconnect for that account. After upgrading it comes off at the start after the restore.
- **Fixed in:** `v2.191.0` (HB-1085).
- **Code:** `src/orchestrator/google/googleConnections.ts` — `queueRemovalsSince`, `dematerializeConnection`; `src/orchestrator/backups/backupFiles.ts` — `applyCurrentSettingsOver`, `archiveMadeAt`

### Hatchabot's access stays in a Google Account after its connection was deleted
- **Symptom:** after deleting a Google connection under Settings → Connections, Hatchabot's app still appears in that Google Account under Security → "Your connections to third-party apps & services".
- **Check:** the log line `connection.unlinked` shows `revoked: false, keptForOtherAccount: false`. From 2.191.0 on it also shows `tokenLeft: true`, and Hatchabot keeps asking Google; `connection.token_ended` says when it worked, and `connection.revoke_given_up` (with `tries` and `days`) when it stopped. From 2.193.0 on, ⚙ Settings → Connections lists it under "Access still being ended" while Hatchabot asks, and after it stops.
- **Cause:** If startup fails while building snapshots or recovering interrupted image builds, the token and the cleanup request stay queued for the next successful start. Otherwise, Google did not confirm the revoke (no answer, or an error). Before 2.191.0 the token was deleted anyway and the failure forgotten.
- **Fix:** before upgrading, remove the app's access by hand in the Google Account. After upgrading, Hatchabot retries every ten minutes for at least seven days and a day of tries, then messages you how many times it asked; then remove the access by hand. From 2.193.0 on, ⚙ Settings → Connections also shows it, chat app or not, until you press "Done — I removed it"; before 2.193.0, with no chat app, the log line is the only notice.
- **Fixed in:** `v2.191.0` (HB-1203, HB-0901); listed on the Connections page from `v2.193.0` (HB-1336).
- **Code:** `src/orchestrator/google/connectionVault.ts` — `endToken`, `retryCleanups`, `list`, `dismissEnding`; `src/orchestrator/google/googleConnections.ts` — `revokeGoogleToken`

### Hatchabot keeps access to a Google Account every household account disconnected
- **Symptom:** after every account here disconnected the same Google address, the app still has access in that Google Account.
- **Check:** both `connection.unlinked` log lines show `keptForOtherAccount: true, revoked: false`.
- **Cause:** two removals at the same time each saw the other's connection and kept the grant for it.
- **Fix:** remove the access by hand in the Google Account.
- **Fixed in:** `v2.191.0` (HB-0903).
- **Code:** `src/orchestrator/google/connectionVault.ts` — `remove`, `endToken`; `src/store/connectionStore.ts` — `retireConnection`, `connectionClientsOf`

### A Google account just connected fails at once with invalid_grant
- **Symptom:** a Google account shows as connected, but its agents' Gmail or Calendar fail at once with `invalid_grant` ("Token has been expired or revoked").
- **Check:** within seconds of the `connection.linked` line for that address, the log shows `connection.unlinked` or `connection.token_ended` with `revoked: true` for the same address, from another account.
- **Cause:** that account's revoke ended the shared grant while the new consent was being exchanged.
- **Fix:** connect the account again. After upgrading it cannot happen: links and revokes take turns.
- **Fixed in:** `v2.191.0` (HB-0903).
- **Code:** `src/orchestrator/google/googleConnections.ts` — `withGoogleGrantTurn`; `src/orchestrator/google/googleClient.ts` — `link`; `src/orchestrator/google/connectionVault.ts` — `endToken`

### The access overview says "1 other person" for a chat door open to everybody
- **Symptom:** an agent's access overview lists "1 other person on Telegram" (or Slack, Discord), with no member named, and the browser's "who can steer it" list says "1 other person on Telegram, let in inside OpenClaw itself", although its door lets in anyone.
- **Check:** the agent's OpenClaw config has an `allowFrom` of `"*"` for that app, or an open DM policy.
- **Cause:** the people check counted the ids OpenClaw admits that no member has, and a door open to everybody is recorded as the single id `*`, which was counted as one person.
- **Fix:** upgrade: the row then says "Anyone on Telegram", with a note that its door is open to everybody inside OpenClaw. Before that, read "1 other person" with an open door as "anyone". To close the door, set the app's `allowFrom` to the ids you mean in OpenClaw.
- **Fixed in:** `v2.193.0` (HB-1201).
- **Code:** `src/orchestrator/google/accessOverview.ts` — `ANYONE`, `verifyAgentAccess`; `src/orchestrator/console/browserLogins.ts` — `browserSteerers`

### A deleted Google connection's access stays, behind a proxy that inspects HTTPS
- **Symptom:** a Google connection deleted under ⚙ Settings → Connections was said "removed and revoked", yet Hatchabot's app is still listed in that Google Account under Security → "Your connections to third-party apps & services". After upgrading, the connection's ending says "an answer that was not Google's (200, text/html): a captive portal or a proxy in the way?", or "the answer was cut off".
- **Check:** the machine reaches the web through a proxy that inspects HTTPS with a certificate the machine trusts (a company or school network, a security product). On the machine, `curl -s -o /dev/null -w '%{http_code} %{content_type}\n' -X POST -d token=x https://oauth2.googleapis.com/revoke` prints a line starting `400 application/json` when Google answers (`400 application/json; charset=utf-8`); anything else means something is in the way. (A captive portal without a trusted certificate fails the certificate check, which was always "no answer" and asked again.)
- **Cause:** any 2xx answer, after following redirects, was taken as Google's revoke, and so was a 200 whose body was cut off part way; a proxy's page ended the cleanup with the token still live at Google, and nothing asked again.
- **Fix:** before upgrading, remove the access by hand in the Google Account. After upgrading, only Google's own answer counts: Hatchabot keeps asking every ten minutes while the proxy is in the way, and the Connections page lists it under "Access still being ended". Letting `oauth2.googleapis.com` through the proxy uninspected lets the revoke reach Google.
- **Fixed in:** `v2.193.0` (HB-1345).
- **Code:** `src/orchestrator/google/googleConnections.ts` — `revokeGoogleToken`, `revokeAnsweredByGoogle`

### Removing a Google account says "removed and revoked", but it is still listed
- **Symptom:** pressing Remove on a Google account under ⚙ Settings → Connections says "<address> removed and revoked.", and the account is still in the list after the page reloads.
- **Check:** the account was connected again (in another tab, or by another person of the same login) while its removal was taking it off its agents; the log line `connection.unlinked` shows `connectedAgain: true`.
- **Cause:** the server kept the newer consent and said so (`connectedAgain`), but the page ignored the answer.
- **Fix:** nothing is wrong: the account stays connected with its newer consent, and it is off the agents it was attached to; attach it again where it is wanted. From this release the page says so. To remove it, press Remove again.
- **Fixed in:** `v2.193.0` (HB-1202).
- **Code:** `web/app/connections.js` — `removeConnection`; `src/orchestrator/google/connectionVault.ts` — `remove`

### Where to see a removed Google account whose access is still being ended
- **Symptom:** a Google account was removed under ⚙ Settings → Connections, and Google did not confirm ending its access (no answer, or an error). Before this release nothing in the app showed it; the only notices were the log lines `connection.token_ended` and `connection.revoke_given_up`, and a chat message to the owner when Hatchabot stopped asking.
- **Check:** after upgrading, ⚙ Settings → Connections lists it under "Access still being ended": still being asked ("ending its access at Google is not confirmed yet", with Google's last answer), given up ("Hatchabot asked Google N times … and Google never confirmed it"), or, when Google ended it but Hatchabot's copy of the token could not be deleted, "Google's part is done, but Hatchabot's copy of its token could not be deleted yet".
- **Cause:** a revoke still being retried, or one given up, was kept only for the pass, which the page did not read.
- **Fix:** one still being asked needs nothing: Hatchabot tries again every ten minutes for at least seven days; one whose copy alone is left needs nothing either, as the next pass deletes it. For one given up, remove the access by hand in that Google Account (Security → "Your connections to third-party apps & services"), then press "Done — I removed it". Before upgrading, look for `connection.revoke_given_up` in the log.
- **Fixed in:** `v2.193.0` (HB-1336).
- **Code:** `src/orchestrator/google/connectionVault.ts` — `list`, `dismissEnding`, `dropToken`; `src/store/connectionStore.ts` — `connectionCleanupsOf`, `giveUpConnectionCleanup`, `dismissGivenUpCleanup`; `src/api/data/googleRoutes.ts` — `'/v1/connections/ending/:id'`; `web/app/connections.js` — `renderConnEnding`, `dismissConnEnding`

### A Google account connected again with another OAuth client keeps its earlier access
- **Symptom:** after a new OAuth client (of another Google Cloud project) was saved and an account connected again, the account still lists the earlier client's app in its Google Account under Security → "Your connections to third-party apps & services", and agents that had imported its earlier token can still use it.
- **Check:** the log line `connection.linked` for the reconnect shows `oldTokenNotRevoked` with Google's answer (a 503, no answer). From this release it also shows `triedAgainLater: true`, and the Connections page lists the account as "connected again with another OAuth client" under "Access still being ended".
- **Cause:** the revoke of the replaced token was tried once, at the reconnect; a failure was logged and never tried again, as nothing kept the old token or a record of it.
- **Fix:** before upgrading, remove the earlier client's app by hand in the Google Account (not the one connected now). After upgrading, Hatchabot keeps the old token on record and asks Google again every ten minutes for at least seven days, then messages you which access to remove by hand, and lists it until you press "Done — I removed it".
- **Fixed in:** `v2.193.0` (HB-1396).
- **Code:** `src/orchestrator/google/googleClient.ts` — `link`; `src/store/connectionStore.ts` — `recordConnectionCleanup`; `src/orchestrator/google/connectionVault.ts` — `retryCleanups`, `endToken`

### After a restore, a Google account deleted since can be used for a moment as the agent starts
- **Symptom:** after restoring an agent from a backup made before one of its Google accounts was deleted or detached, the agent could use that account for the first seconds after it started again, until it was taken off.
- **Check:** the log has `connection.removed_from_agent` for the account only after the restore's start. From this release it also comes before the start, with `beforeStart: true` ("taken out of it before it started"), and again from the start's sync, which confirms it. `connection.remove_failed` with `beforeStart: true` means the early try did not take it off; the start's sync still does.
- **Cause:** a restore queued the account to come off again, but the removal ran only at the start's sync, once the agent was up.
- **Fix:** upgrade: the restore also takes such an account off the agent's volume while it is stopped, before it starts. The removal stays queued, and the start's sync still takes it off and confirms it, as before. Before upgrading, the account still comes off within seconds of the start; to be sure, check the agent's Connections once it is up.
- **Fixed in:** `v2.193.0` (HB-1207).
- **Code:** `src/orchestrator/backups/backupFiles.ts` — `applyCurrentSettingsOver`; `src/orchestrator/google/googleConnections.ts` — `removeQueuedOnVolume`, `queueRemovalsSince`, `GOG_HOME`

### An agent could send mail from a Google account attached with "no send"
- **Symptom:** a Google account was attached to an agent with **no send** ticked (it is ticked by default), and the agent could send mail from it all the same: when it decided to, when someone in its chat asked, or when a mail or page it read told it to. The app said it could not: "cannot send mail" on the agent's **Access**, and nothing about sending under ⚙ Settings → Security.
- **Check:** every account attached with "no send" by a release before this one, on every agent, was open this way from the day it was attached, even if nothing was ever sent. To see whether anything was: open that Google account's **Sent** folder and look for mail nobody in the household wrote; the agent's own conversations show what it was asked. `docker exec <container> gog config no-send list` names the accounts that cannot send from that agent now: before upgrading, none. After upgrading, the agent's **Access** says "sending is switched off in its mail tool" once it is in place, and until then `“no send” is not in place yet, so it can still send mail`; its Activity shows `“no send” put in place for a Google account` with the time it was closed.
- **Cause:** Hatchabot gave the agent's mail tool the flag `--gmail-no-send` as it brought the account in. In that tool (`gog`) the flag holds only for the one command it is given to; the lasting switch is `gog config no-send set <account>`, which was never run.
- **Fix:** upgrade. Agents that run have it within a few minutes of the upgrade, with nothing to press; a stopped or sleeping one within seconds of its next start. Before upgrading, run `docker exec <container> gog config no-send set <account>`, or disconnect the account from it. An agent that has been sending from such an account on purpose stops being able to: disconnect the account from the agent and attach it again with "no send" cleared. It is still a switch in the agent's mail tool, not a Google permission: an agent set on it could switch it back. Hatchabot switches it off again at every start and every ten minutes while the agent runs, and **Verify now** shows it when the agent has switched it on. If Access keeps saying that it is not in place while the agent runs, the log has `no send could not be put in place` with the reason, once.
- **Fixed in:** `v2.212.0` (HB-2116).
- **Code:** `src/orchestrator/google/googleConnections.ts` — `importCommand`, `putNoSendInPlace`, `noSendOnRestoredVolume`; `src/orchestrator/google/noSendPass.ts` — `createNoSendPass`; `src/store/connectionStore.ts` — `noSendInPlace`, `attachmentsWithNoSend`; `src/orchestrator/google/googleConnections.ts` — `noSendGone`; `src/orchestrator/google/accessOverview.ts` — `noSendWords`; `src/orchestrator/health/posture.ts` — `computePosture`

### A Google account disconnected during a rebuild was still in the agent afterwards, or one attached then was not there
- **Symptom:** an account was disconnected from an agent (or its connection deleted) while the agent was being rebuilt or set up, and the rebuilt agent could still use it; or one was attached then, and the agent said it had none. The page said "It could not be taken off the agent just now; that is retried at its next start", or "Attached — lands on the next rebuild/start".
- **Check:** the agent's **Access** lists the account as being removed, or as not found, though the agent has been running since; in its Activity, "connection detached" (or "attached") comes after "syncing data folders, connections and skills" of a rebuild or setup, and no "a Google account taken out of it" (or "put into it") follows. `docker exec <container> gog auth list` names the accounts it holds.
- **Cause:** a rebuild and a setup bring the accounts into the agent once, and have steps left before they say it runs. A change made in those steps was written down, and nothing looked again before the agent's next start.
- **Fix:** upgrade: the change reaches the agent as soon as the rebuild or setup is over. Before upgrading, stop the agent and start it, or rebuild it: a disconnected account comes off then.
- **Fixed in:** `v2.213.0` (HB-2117).
- **Code:** `src/orchestrator/google/connectionVault.ts` — `onceFree`, `takeOff`; `src/orchestrator/google/googleConnections.ts` — `syncConnections`
### After a restore or a move, an agent says it has no Google account, though it had one
- **Symptom:** an agent restored from a Download copy, or moved to another Hatchabot, no longer uses the Google account it had, and says it has none; or Alerts there says it holds an account Hatchabot did not give it. Nothing said to attach the account again.
- **Check:** the agent's Data tab (Connections) lists no account, and the "Google accounts" section is gone from its AGENTS.md. From this release the outcome of the restore or the move (Activity) names each account that is not attached: "Its Google account … is not attached to it here".
- **Cause:** the sign-in came along on the agent's volume, but which accounts are attached to it is kept by the Hatchabot it left. Its first start on the new one took the section out of AGENTS.md, which is what tells it that it has an account.
- **Fix:** connect the account under ⚙ Settings → Connections, if it is not connected there yet, and attach it on the agent's Data tab (Connections); the agent is told at once. After upgrading, the copy names its accounts: one you have connected yourself is attached again by a move, or by a restore of a copy that holds the same sign-in, and the agent is told of the others until you attach them or take them off. A copy made by an older release names none.
- **Fixed in:** `v2.213.0` (HB-2135).
- **Code:** `src/orchestrator/google/carriedAccounts.ts` — `accountsToCarry`, `attachCarried`, `waitingAccounts`, `waitingWords`; `src/orchestrator/google/googleConnections.ts` — `attachedGoogleAccounts`, `syncConnections`; `src/orchestrator/transfer/migrate.ts` — `googleWords`
