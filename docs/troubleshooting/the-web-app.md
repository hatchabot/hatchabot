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
- **Code:** `web/app/start.js` — `v2RenderWho`; `web/app/home.js` — `renderV2`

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
