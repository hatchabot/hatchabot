# Troubleshooting: The web app

Covers: the web app itself: the home screen, Alerts, dialogs and settings, icons, and what it shows across agents.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## The web app

### Reordering an agent changes the position controls in another agent's settings
- **Check:** move an agent earlier or later, then open a different agent's Overview before the move finishes. The second agent's position and enabled buttons must remain its own.
- **Cause:** the completion handler updated shared element IDs without verifying which agent's sheet was now displayed.
- **Fix:** refresh the fleet normally, but update and focus position controls only when the original agent's Overview is still open.
- **Fixed in:** `v2.188.1`
- **Code:** `web/app/home.js` — `v2MoveInGroup`

### Reopening the icon picker leaves Ideas disabled or displays old suggestions
- **Check:** ask for icon ideas, close and reopen the picker for the same agent, and change the requested direction before the earlier response arrives.
- **Cause:** the request was scoped only to the agent ID, not the dialog opening, and opening the picker did not reset its Ideas button.
- **Fix:** scope suggestions, errors and button cleanup to their opening and signed-in person; the reopened picker can make its own explicit request.
- **Fixed in:** `v2.188.1`
- **Code:** `web/app/start.js` — `openV2Icon`, `v2IconAskIdeas`

### Completed manager suggestions cover an in-progress second-factor dialog
- **Check:** ask the manager for suggestions, then begin a sign-in or recovery-code step before it answers. Its console opens over that dialog.
- **Cause:** the delayed completion opened the console without rechecking the current account or authentication dialog.
- **Fix:** keep the sign-in dialog visible and explain where the completed suggestions are available. Ignore completion UI belonging to an earlier account session.
- **Fixed in:** `v2.188.1`
- **Code:** `web/app/home.js` — `askOpsSuggest`; `web/app/signin.js` — `pageSecondFactorBusy`; `scripts/ui/access.js` — `suggestionsDoNotCoverSecondFactor`

### The home screen says "Loading your agents…" for ever in one browser
- **Check:** the same sign-in works in another browser or window; the stuck one is a private window, or has cookies and site data blocked for the site, and the console (F12) shows a `SecurityError` on `localStorage`.
- **Cause:** the page read the remembered sign-in email from browser storage while drawing the home screen, with no guard; a browser that refuses storage threw, and the grid was never drawn.
- **Fix:** upgrade. Every storage read and write is guarded; the page draws without storage (it only forgets per-device conveniences such as the console tabs).
- **Fixed in:** `v2.165.0`
- **Code:** `web/app/home.js` — `v2RenderWho`, `renderV2`

### A digit or # keycap emoji (1️⃣, #️⃣) is refused as an agent's icon
- **Check:** setting the icon to a keycap does nothing, or the API answers that the icon is not one emoji.
- **Cause:** the icon check refused anything with an ASCII character, and a keycap starts with one (`1` + U+FE0F + U+20E3).
- **Fix:** upgrade.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/homeScreen/agentIcons.ts` — `validIcon`

### An agent's Logs or Setup log showed another agent's lines
- **Check:** you opened one agent's Logs (or Setup log), then another's before the first had loaded, on a slow machine or a runner far away. The lines that showed belong to the first agent.
- **Cause:** the panel painted whichever read answered last, so a slow answer for the agent opened first wrote over the one opened since.
- **Fix:** open the logs again. Since the fix, only the newest read paints.
- **Fixed in:** `v2.164.2`
- **Code:** `web/app/connections.js` — `loadLogs`, `loadSetupLog`

### Setup log opens with the previous agent’s events under the new heading

- **Check:** let one agent’s Setup log finish loading. Close it and open another agent’s log. The heading changes immediately, but the previous rows stay visible until the second read finishes.
- **Cause:** the dialog reused its event list when the selected agent changed.
- **Fix:** wait for the selected log to load. With the fix, switching agents shows **Loading…** until the selected agent’s events or read error arrive.
- **Fixed in:** `v2.207.0` (HB-1885).
- **Code:** `web/app/connections.js` — `openSetupLog`, `loadSetupLog`.

### Asking for image help closes a security or recovery dialog
- **Check:** trigger image help while entering a second factor, setting one up, displaying recovery codes or completing sign-in. The active dialog closes and its unfinished flow is lost.
- **Cause:** the helper closed every open dialog before navigating to the management agent.
- **Fix:** use a build with this fix. Image help waits for the security flow to finish and closes only its own AI-source dialog during normal navigation.
- **Fixed in:** `v2.185.1` (HB-0524).
- **Code:** `web/app/images.js` — `askMgmtForImage`; `web/app/signin.js` — `pageSecondFactorBusy`

### Reopened Sharing screens display obsolete people or access
- **Check:** Switch accounts, reopen the same agent sheet, or start a newer sharing read before an older one finishes.
- **Cause:** Reads were guarded by agent ID alone; some member/access caches survived session changes.
- **Fix:** Bind reads to the account, session, sheet opening, element and request order; clear sensitive displays and caches when the session ends.
- **Fixed in:** `v2.186.0` (HB-0728); live voice/browser acceptance remains required where applicable.
- **Code:** `web/index.html`

### A runner's "not answering" or a late-backup alert comes and goes
- **Symptom:** "Runner … not answering" or a late-backup alert appears and disappears on the machine line and in Alerts.
- **Check:** the browser's console shows `/v1/hosts` or `/v1/backups` failing at those times.
- **Cause:** a failed read replaced the last good reading.
- **Fix:** wait for the next good read, or upgrade.
- **Fixed in:** `v2.191.0` (HB-1043).
- **Code:** `web/app/spend.js` — `v2LoadMachine`

### An agent's Use this for a model is refused, or its buttons stay greyed, just after another agent's settings were open
- **Symptom:** in an agent's settings, Use this for a model is refused with `"<model>" isn’t one of this source’s models. Add it to the source’s switchable list first.`; or a button (Rename, Save, Add, Use this, Take snapshot, Add task) stays greyed out right after switching from another agent's settings, then comes on while this agent's own save is still running.
- **Check:** it happens just after opening this agent while another agent's save was still running; for the model case, the AI source menu shows a source whose Use this was not pressed.
- **Cause:** the settings' buttons are shared by every agent's forms, and before 2.192.0 a save gave its button back when it ended, whichever agent was shown by then.
- **Fix:** before upgrading, apply the source change first, then pick the model, and let a save finish before opening another agent's settings. After upgrading nothing is needed.
- **Fixed in:** `v2.192.0` (HB-1484)
- **Code:** `web/app/connections.js` — `prepareEdit`, `switchModel`; `web/app/sheetstate.js` — `sheetSave`, `sheetPress`, `sheetButton`, `SHEET_BUTTONS`; `web/app/panels.js` — `addCronJob`, `prepareCrons`

### The Alerts count says a card is there, but the card is not listed
- **Symptom:** the home screen's Alerts heading counts a card from your Hatchabot agent (a model or cost proposal), but no card is listed under it; it appears only after some other card comes or goes.
- **Check:** the card was a Usage → Recommended item until a moment ago: its agent was archived, or it was told Not now there.
- **Cause:** the page redrew the cards only when their ids changed, and a card that leaves Usage → Recommended keeps its id.
- **Fix:** upgrade: the card is listed under Alerts as soon as it leaves Usage → Recommended. Before upgrading, reload the page.
- **Fixed in:** `v2.193.0` (HB-1458).
- **Code:** `web/app/cards.js` — `loadProposals`

### The home screen is slow to show a new or renamed agent
- **Symptom:** an agent renamed, added or stopped elsewhere (another tab, the phone, the CLI) takes several seconds more than usual to show on the home screen or in an open sheet, now and then.
- **Check:** several agents run with a chat app, and the slow updates come every third poll (about every 25 s): the server's `/v1/pending` read is slow while it asks each agent's container who is knocking.
- **Cause:** that poll waited for the knocks to be read before it drew anything.
- **Fix:** upgrade: the list is drawn at once, and the knocks when their read lands.
- **Fixed in:** `v2.193.0` (HB-1303).
- **Code:** `web/app/cards.js` — `refreshNow`

### With no Hatchabot agent, a proxy on the app's port or a failed restore drill is said nowhere on the home screen
- **Symptom:** no Hatchabot (management) agent is set up, and the home screen never shows "a proxy on this machine sends visitors to port …" or "the last restore drill (…) failed — its backups may not bring every agent back".
- **Check:** there is no Hatchabot agent's tile on the home screen; the log says a proxy was seen in front of port 8080, or Settings → Backups shows the last restore drill failed.
- **Cause:** before v2.193.0 the machine's alerts were carried only by the Hatchabot agent's tile, so with none they showed nowhere.
- **Fix:** before upgrading, check Settings → Backups and the log (or set up a Hatchabot agent). After upgrading, with no Hatchabot agent they are on the machine line at the foot of the home screen.
- **Fixed in:** `v2.193.0`
- **Code:** `web/app/spend.js` — `v2PaintMachine`, `v2MachineAlerts`; `web/app/home.js` — `renderV2`

### Switching inspector files on a phone makes the file jump down
- **Symptom:** when another archived-agent file is selected, the visible file area moves down while Loading appears, and can stay displaced after the next file arrives.
- **Check:** open a long file in the inspector on a phone, scroll so its start is visible beneath the file list, then select another file. A slow response makes the loading jump easier to see.
- **Cause:** replacing the long file with the short loading message shrank the dialog's content and clamped its scroll position before visibility was measured (HB-1593).
- **Fix:** the updated inspector preserves the file area's height while loading and measures visibility before replacing its contents. Only the current request releases that temporary height; reopening the inspector resets it. On an older release, scroll the file back into view after loading.
- **Fixed in:** `v2.197.0` (HB-1593).
- **Code:** `web/app/templates.js` — `openInspect`, `loadInspectFile`; `scripts/ui/phone.js` — `phoneInspectorShowsTheFile`

### Automatic icon suggestions finish after an agent was deleted or handed over
- **Symptom:** an automatic icon request reports a pick for an agent deleted while its AI request was pending, or changes an agent now owned by someone else.
- **Check:** hold an automatic icon suggestion pending while deleting or handing over its target, then let the suggestion finish.
- **Cause:** the returned pick was saved without rechecking the agent's current lifecycle and owner (HB-1395).
- **Fix:** upgrade to the fix. Delayed automatic picks skip deleted, deleting and ownership-changed agents.
- **Fixed in:** `v2.200.0`.
- **Code:** `src/orchestrator/homeScreen/homeIcons.ts` — `auto`; `test/homeScreenService.test.ts`

### Creating an agent says "N of -1 agents used — at the limit", and the create goes through anyway
- **Symptom:** the new-agent dialog says the account is at its limit with a negative cap (`2 of -1 agents used`), while creating an agent is not refused.
- **Check:** inspect `HATCHABOT_MAX_AGENTS_PER_ACCOUNT` in the install settings. A negative value used to reach the dialog as a negative cap.
- **Cause:** the page interpreted the setting differently from the create route (HB-1730).
- **Fix:** upgrade. The dialog uses the same setting as the server. With HB-0081, a blank or malformed value uses the default of 10 for members. Set 0 to disable this cap.
- **Fixed in:** — (unreleased, HB-1730 and HB-0081).
- **Code:** `src/orchestrator/reach/appConfig.ts` — `createAppConfig`; `src/config/envCatalog.ts` — `maxAgentsPerAccount`; `src/orchestrator/lifecycle/capacity.ts` — `createCapacity`; `web/app/create.js`

### I can’t create more agents
- **Symptom:** creating or importing an agent says “You've reached the limit of 10 agents on this server. Delete one first.” The number can differ.
- **Check:** compare your live agents with the limit in the refusal message. For a move to another install, check the destination account. Stopped agents count. Archived agents and agents someone else shared with you do not count.
- **Cause:** each member gets 10 live agents by default. If a lower limit takes effect, existing agents keep running and the server refuses another until there is room. A move to another installation checks available space before the source stops and checks again at import. The machine owner is exempt from this cap.
- **Fix:** archive agents until your count is below the limit, or ask the machine owner to raise `HATCHABOT_MAX_AGENTS_PER_ACCOUNT` and restart Hatchabot. Setting it to 0 removes the per-account limit. Separate member and server-wide limits still apply if configured.
- **Fixed in:** — (unreleased, HB-0081).
- **Code:** `src/orchestrator/lifecycle/capacity.ts` — `createCapacity`; `src/config/envCatalog.ts` — `maxAgentsPerAccount`.

### On a phone, a message at the foot of the screen runs off its right edge
- **Symptom:** a short message at the foot of the screen (a toast), such as `"…" is in the form below — change it and Save.` after pressing Edit on a scheduled task, runs past the right edge of a phone's screen, and its end cannot be read.
- **Check:** the message names something typed as one long word with no spaces (a task, file or agent name). Messages with spaces wrap.
- **Cause:** the toast's box was held to the screen's width, but a word longer than the box was not broken, so it overflowed the box.
- **Fix:** upgrade: a toast breaks a long word to stay inside the screen. Until then, rotate the phone or read the name in the list.
- **Fixed in:** `v2.205.0` (found by HB-1671's phone check).
- **Code:** `web/index.html` (the `.toast` style); `web/app/panels.js` — `editCronJob`

### Pressing Personality leaves the agent on Overview

- **Symptom:** just after reloading the home screen, opening an agent and pressing Personality can leave Overview on screen.
- **Check:** Overview is still selected and the browser's Network panel shows no request for `SOUL.md`. Press Personality again and check that the editor opens.
- **Cause:** a fleet refresh could replace the tab buttons between pressing and releasing the pointer. The replacement lost the click that opens the editor.
- **Fix:** press the tab again, or upgrade to a version that keeps the buttons in place when the tab row stays the same.
- **Fixed in:** `v2.205.0` (HB-1827).
- **Code:** `web/app/sheet.js` — `v2RenderSheet`, `v2RefreshSheet`; `web/app/connections.js` — `prepareEdit`, `loadEditFile`.

### Install as an app or Report a problem does nothing during page load

- **Check:** this happens on a fresh page while the last page script is still downloading. Opening the menu again after the download finishes works.
- **Cause:** the menu and report footer accepted clicks before their actions had registered.
- **Fix:** wait for the page to finish loading and click again. The fixed page enables the report footer once its action registers and enables the account button once its menu actions register.
- **Fixed in:** — (unreleased, HB-1672).
- **Code:** `web/app/start.js` — `v2ToggleAccount`, `openReport`. `web/app/pwa.js` — `installApp`.

### Pressing Close leaves the agent's settings open

- **Check:** press and hold Close through a fleet refresh, then release. The sheet stays open. A second click closes it.
- **Cause:** the refresh replaced the pressed header button before the browser delivered its click.
- **Fix:** click Close again. After upgrading, Close stays in place for the current opening, even when a poll updates the elapsed time of an active operation.
- **Fixed in:** `v2.205.0` (HB-1833).
- **Code:** `web/app/sheet.js` — `v2RenderSheetBar`.

### The fleet shows another account's agents or reverts to an older source or host list

- **Check:** the account name stayed the same during a failed account read, but the agent list changed after a sign-in in another tab. For sources and hosts, a newer list briefly appeared before an earlier Settings read finished.
- **Cause:** a poll accepted its agents even when its companion identity read failed. Settings and fleet refreshes also used different rules to decide which source or host reply could replace the list.
- **Fix:** reload the page under the intended account. The fixed poll keeps the last verified agent list through a failed identity check and reads the fleet again when it discovers an account change. The previous account's tiles, runner rows and machine summary retire immediately. Hosts shows a loading message until the new account's runner list is verified. A full read can finish updating the sources and hosts after a newer poll has updated just the agents. Replacement and standalone reads verify their account alongside their lists. A fresh invitation uses its verified owner for **Share my AI source** even while the home page is still reading the account. If an invitation's source read fails or a newer read overtakes it, the invitation leaves existing source sharing in place.
- **Fixed in:** — (unreleased, HB-1841).
- **Code:** `web/app/cards.js` — `fleetIdentity`, `refreshNow`. `web/app/core.js` — `verifyListIdentity`, `readProfiles`, `readHosts`, `readFleetMeta`.

### The previous agent tiles stay on screen after signing back in

- **Check:** the sign-in completes, the account read fails, and selecting a tile leaves the chat closed.
- **Cause:** the page cleared its fleet in memory and waited for another successful poll to redraw the tiles.
- **Fix:** let the next successful poll restore the fleet, then open the chat. The updated page clears the tiles as soon as the account lookup fails after sign-in. A returning account gets its draft back when its agent is visible again.
- **Fixed in:** — (unreleased, HB-1841).
- **Code:** `web/app/signin.js` — `pageSignedIn`. `web/app/sheet.js` — `openWebChatPanel`.

### A bookmarked console opens the home screen after sign-in

- **Check:** the bookmark ends in `#console=` followed by the agent's slug or ID. The agent appears in the fleet and opens from its tile after sign-in.
- **Cause:** the account change checked the bookmark against an empty fleet before the agent list arrived.
- **Fix:** reopen the bookmark after the agents appear. The fixed page keeps the bookmark through sign-in and opens it when the verified list arrives.
- **Fixed in:** — (unreleased, HB-1841).
- **Code:** `web/app/console.js` — `consoleFromHash`. `web/app/cards.js` — `refreshNow`.

### Opening the sign-in page logs a 401 for the bot pool or proposals

- **Check:** in the browser's Network panel, compare the failed GET with the successful login POST. If the GET started first and the same route succeeds after a reload with the session cookie, the failure came from opening the signed-out page.
- **Cause:** the page requested proposals during setup and started the pool read before it knew whether the browser had a session.
- **Fix:** sign in normally. The updated page uses the startup configuration to show the sign-in form when the browser has no credentials. It reads the pool after verifying the account and proposals with the accepted fleet.
- **Fixed in:** — (unreleased, HB-1841).
- **Code:** `src/api/machine/configRoutes.ts` — `registerConfigRoutes`. `web/app/signin.js` — `startPageSession`. `web/app/cards.js` — `refreshNow`, `loadProposals`.

### New agent omits the account limit at the public address

- **Check:** Sign in as a member, open **New agent** and compare the count with your own non-archived agents. Stopped agents count. Shared and archived agents use no slot.
- **Cause:** The public config omitted the cap after sign-in. The private dialog also missed tighter member and server limits.
- **Fix:** Upgrade and reopen **New agent**. The dialog reads your current usage and remaining slots, including reservations, on either address. At zero slots it shows which limit prevents creation. Reopening the dialog also discards any late response from its previous opening.
- **Fixed in:** — (unreleased, HB-1930).
- **Code:** `src/api/machine/configRoutes.ts`, `src/orchestrator/reach/appConfig.ts` — `publicConfigView`. `web/app/create.js` — `openCreateDialog`.

### Switching agents in the settings header opens a copy that was moved away

- **Symptom:** with an unsaved edit, you choose another agent in the settings header and answer **Discard changes**. The sheet then opens an agent that was moved to another machine, archived or deleted while the question was open.
- **Check:** the sheet's own menu is no help here: it always lists the agent it shows. Open the settings of another agent and look at its header's menu. If the agent you chose is not listed there, it was moved, archived or deleted. A deleted agent has no tile on the home screen either.
- **Cause:** the switcher checked the chosen agent before asking about the unsaved edit, and not again after the answer. A list refresh while the question was open went unseen.
- **Fix:** if an edit of yours is still on screen, save it, or copy it, before you close the sheet. Then open the agent you want from the home screen. After upgrading, the chosen agent is checked again after **Discard changes**. If it was moved, archived or deleted, the sheet stays on the agent it was on, with your edit kept, and a line under its header says why.
- **Fixed in:** `v2.211.0` (HB-2017).
- **Code:** `web/app/sheet.js` — `v2SwitchAgent`, `v2Switchable`, `v2SwitchRefusal`, `v2SheetSay`; `web/index.html` — `v2SheetNote`.
