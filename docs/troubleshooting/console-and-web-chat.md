# Troubleshooting: Console and web chat

Covers: the console (OpenClaw's own chat page), its pairing and device approval, web chat for guests, and how chats show on a phone.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Console and web chat

### Hatchabot stops responding for everyone while an agent's chat or console is open

- **Check:** the whole app — the home screen, every console, sign-in — stopped answering, and it came back once the agent whose chat or console was open was stopped. It is one agent, not the machine running out of memory or disk (Status → Resources is fine). Agents run code their AI writes and read what outsiders send them (docs/public-access.md, "Who Hatchabot trusts"), so one that misbehaves can answer the console with text shaped to jam it.
- **Cause:** Hatchabot hides console identities from a gateway's answers before showing them. On older versions the search for text to hide could slow to a crawl on an answer shaped to jam it — one the gateway never finished (its cost rose as the square of the length), or a flood of tiny escape sequences each paid for on its own — so one such answer held the single process for minutes or longer; nothing else could be served meanwhile.
- **Fix:** upgrade Hatchabot. The search is now quick on any answer, finished or not, so one agent can no longer hold up the rest. Existing agents need no rebuild. To free a stuck older version you cannot drive the app itself while it is jammed: restart Hatchabot from the machine (restart the service, or stop its Docker). The freeze clears and returns only if that agent's chat or console is opened again, so leave it closed until you have upgraded.
- **Fixed in:** `v2.212.0` (HB-2092).
- **Code:** `src/domain/consoleIdentityShape.ts` — `redactConsoleJsonText`. `src/api/console/consoleRelay.ts` — `consoleRelayBody`. `src/api/console/consoleProxy.ts` — `ownerDisplayMessage`.

### Hatchabot or its agents restart when a file is opened in an agent's console

- **Check:** a picture, audio note, PDF or other download was being opened in an agent's console or web chat, the machine ran out of memory around then (**Resources** showed it at its limit), and it stopped once that agent was stopped.
- **Cause:** a file from an agent's gateway is held whole in Hatchabot's memory before it goes on to the browser, and older versions held one of any size. An agent is not trusted (docs/public-access.md, "Who Hatchabot trusts"): one under someone else's control could answer with a file that never ends, or in pieces of one byte, which take far more memory than the file. The system then ends the agents' containers first, and Hatchabot after them.
- **Fix:** upgrade Hatchabot. One file, and all the files opened from one agent at the same moment, may take 256 MiB. Past that the gateway's answer is cut off: a picture shows as broken, a download fails, and a file opened by itself says "This file, or all that is being opened from this agent at once, exceeds the 256 MiB size limit." Agents need no rebuild. For a larger file, copy it off the machine from the agent's folder. On an older version, stop that agent (on the machine itself, or restart Hatchabot, when the app does not answer) and do not open that file again until you have upgraded.
- **Fixed in:** `v2.213.0` (HB-2094).
- **Code:** `src/api/console/consoleRelay.ts` — `readConsoleGateway`.

### A console identity appears in logs, Activity or the browser

- **Check:** Look at the installed version and an existing Hatchabot log excerpt. An affected gateway connection line shows an owner or guest address ending in `@hatchabot.invalid`. On a fixed version, the same line shows `<redacted>`. Keep original log text private.
- **Cause:** OpenClaw prints the authenticated identity on connection and can include it in profiles, presence and refusals. Older Hatchabot versions passed those values to browsers and showed them in stored diagnostic details.
- **Fix:** Upgrade Hatchabot and reopen the console. Hatchabot masks old and new runtime lines and stored event details when it opens Activity or collects diagnostics. If a Docker capture stops partway through a line, the log view keeps the complete lines. In hello snapshots and live events, owners see the full roster with identities masked. Guests see the gateway and can find their own named row by its browser instance ID. The owner administers the gateway and can see its members’ derived identities in the config editor. Successful owner RPC results preserve the exact values so saving an unrelated edit keeps the admission list and admin scopes intact. A refused WebSocket upgrade or close with a code uses fixed text. A pairing reply still shows the steps for trying again. Existing agents need no rebuild. Docker's own log files and previously saved copies can still contain the original text. If someone saw an admitted identity, follow the gateway-secret replacement instructions in the membership sync entry below.
- **Fixed in:** `v2.205.0` (HB-1839).
- **Code:** `src/domain/consoleIdentityShape.ts` — `redactConsoleIdentities`. `src/api/machine/healthRoutes.ts` — `registerHealthRoutes`. `src/api/console/consoleProxy.ts` — `scrubPresence`, `ownerGatewayFrames`, `spliceGuest`. `src/api/console/consoleRoutes.ts` — `registerConsoleRoutes`.

### A failed restore, an old Activity entry or a console bookmark shows part of a console identity

- **Check:** Inspect the affected operation or its timeline. The text may end inside an owner or guest address, or start with the end of the address after a restore error. An old console bookmark can also include the address in its destination.
- **Cause:** Moves, imports, restores and app rollbacks shortened some labels and diagnostics before masking them. The volume copy, a rejected snapshot write and a refused stop could also put the address in a failure report. Older events, snapshot labels and inbox rows kept separate copies. The console also copied some paths, gateway handshake headers and RPC errors to the browser or journal.
- **Fix:** Upgrade Hatchabot and reopen the console. Failed operations keep their explanations with the identity masked. Activity checks historical operation events, restart errors and inbox entries as it reads them. The snapshot list and completed restore history mask old labels. New 64-character labels keep their spelling. If a restore fails, its message names the safety snapshot it actually kept, including a reused copy. Finish and Revert report a file failure while the restore stays held. A backup restore that put the agent back shows which setting failed. A refused move masks the source name on the destination and keeps the retry choice. A bookmark containing an identity opens the console root. A gateway that answers with an invalid handshake is disconnected before its headers reach the browser. Successful owner configuration replies keep the values needed by the editor. Previously saved journal files may still contain the old text.
- **Fixed in:** `v2.207.0` (HB-1850). Existing agents pick up the change without a rebuild.
- **Code:** `src/domain/consoleIdentityShape.ts` — `redactOperationOutcome`, `identityInUrl`. `src/api/console/consoleHandshake.ts` — `validConsoleHandshake`. `src/api/operationReplies.ts` — `createOperationReplies`.

### An operation, health diagnostic or console download shows a gateway identity

- **Check:** Look in an existing operation outcome, the agent’s Health view, or the console’s settings or response headers for an owner or guest address ending in `@hatchabot.invalid`. Keep the original private.
- **Cause:** Older releases shortened operation errors and forwarded some gateway text, bootstrap settings, filenames and redirect targets before checking them for console identities. A partial text response could contain just part of an address.
- **Fix:** Upgrade Hatchabot and reopen the console. New operation journal entries mask identities before shortening the message. The API checks older outcomes for clipped addresses. New outcomes preserve complete hostnames at the old clipping boundary. Health reports, avatar errors and UTF-16 diagnostics keep the surrounding explanation. A download may use a browser-chosen filename, and a redirect containing an identity has no destination. For HTTP 416 on a text range, request the complete file. The console scans up to 32 MiB of text, including after decompression. A full download gets a short explanation when the text is oversized, its encoding conflicts with the bytes, or its markup would display an encoded identity. Checked text keeps its original compression when the content is unchanged and the compressed stream has no unchecked bytes or optional gzip fields for a filename, comment or extra data. Otherwise the relay sends the checked text decompressed. CSV attachments retain their character set. A single binary range keeps its original bytes and offsets, including for media with a list of codecs. For multipart ranges, even all-binary ones, the console returns HTTP 416. Request one binary range at a time. A complete download with a recognizable binary signature also works when the gateway omits its media type. Existing agents can use the fix immediately. If someone saw an admitted identity in an older journal or saved copy, follow the gateway-secret replacement steps below.
- **Fixed in:** `v2.206.0` (HB-1846).
- **Code:** `src/orchestrator/coordination/operations.ts` — `publicOperation`. `src/domain/consoleIdentityShape.ts` — `boundedOperationOutcome`. `src/orchestrator/health/healthChecks.ts` — `createHealthChecks`. `src/api/console/consoleRelay.ts` — `consoleRelayBody`, `setConsoleRelayHeaders`, `consoleRedirect`, `decodeConsoleSettings`.

### Console membership sync exposes owner and guest identities in process arguments

- **Check:** In the installed source, find the membership write in `ConsoleAccess`. A direct `config set --batch-json` call there passes the allowed identities on the command line.
- **Cause:** The sync put the whole list in an argument to both Docker and OpenClaw. The gateway accepts those identities from its trusted proxy.
- **Fix:** Upgrade Hatchabot. The next sync sends the batch over stdin to the container shell. The writer removes the temporary file's name before adding identities. OpenClaw reads it through an open descriptor. This protects identities on the host and runner. Processes running as `node` inside the agent can already read the same names in the gateway configuration. Existing agents pick up the fix on their next sync. Failed rebuilds also mask identities quoted from the previous gateway configuration before shortening the seed diagnostic.
- **If disclosure is suspected:** Stop the affected agent. An admitted identity seen before the upgrade stays valid while that agent keeps the same gateway secret. An ordinary rebuild preserves the secret. Keep the old gateway stopped until its secret is replaced and the gateway is configured with the new identities. On a release without gateway-secret rotation, provision a replacement agent with a fresh secret and grant access there.
- **Fixed in:** `v2.205.0` (HB-1830).
- **Code:** `src/orchestrator/console/consoleAccess.ts` — `ConsoleAccess`, `consoleSyncBatch`. `src/openclaw/configWriter.ts` — `privateConfigBatch`.

### A guest stays on the gateway list after web chat is switched off during a grant

- **Check:** The grant was still writing the gateway settings when web chat was revoked. The removal then reported ready while the gateway still listed the guest.
- **Cause:** The removal reused the owner-only list cached before the grant wrote. A failed write could also have reached the gateway before the runner reported an error.
- **Fix:** Upgrade Hatchabot. After any attempted membership write, the queued removal reads the gateway's current list and removes the revoked guest.
- **Fixed in:** `v2.205.0` (HB-1830).
- **Code:** `src/orchestrator/console/consoleAccess.ts` — `ConsoleAccess`.

### Equations show dollar signs and LaTeX commands instead of formatted math
- **Check:** a completed assistant reply in Hatchabot's embedded console contains a valid formula such as `$$s=\sqrt{x}$$`, and its commands remain visible. A response still streaming, code example, user message, or direct OpenClaw page is outside this enhancement.
- **Cause:** pinned OpenClaw 2026.9.8's Markdown pipeline does not typeset math. Markdown can also consume escapes and underscores, so rendering its visible text directly would change some formulas.
- **Fix:** upgrade Hatchabot, then reload or close and reopen console tabs. The local renderer uses the original assistant message and runs after streaming ends; agents need no rebuild. Inline dollar/parenthesis and display double-dollar/bracket delimiters are supported. Invalid, ambiguous or unsupported formulas stay readable source. If every valid formula remains raw after reopening, check the console's local math JavaScript, CSS and font requests for load errors; they need the same signed-in console access as the page.
- **Fixed in:** `v2.188.0`
- **Code:** `src/api/console/controlUiMath.ts` — `withControlUiMath`, `readControlUiMathAsset`; `web/control-ui-math-source.js` — `mathExpressions`; `web/control-ui-math.js` — `enhance`, `textRuns`

### On a phone, the keyboard covers the box you are typing in (a panel, the web chat, the console)
- **Check:** the page is open on a phone; tapping a text box in a panel, the web chat or the console brings up the keyboard over it, and the box cannot be scrolled into sight.
- **Cause:** the keyboard covers the bottom of the screen without making the page shorter, and before v2.169.0 panels and dialogs kept their full height under it.
- **Fix:** upgrade: while the keyboard is up, panels, dialogs, the console and the web chat fit the part of the screen above it, and the box being typed in is scrolled into view. On an older version, turn the phone sideways or close the keyboard to read what is under it.
- **Fixed in:** `v2.169.0`
- **Code:** `web/app/core.js` — `fitVisualViewport`

### The console says "Control UI did not start"
- **Check:** the agent runs OpenClaw 2026.9; the page's script links start with `/assets/`.
- **Cause:** 2026.9 serves its page with root-absolute links, which pointed at Hatchabot's own root through the console proxy.
- **Fix:** upgrade; no rebuild needed.
- **Fixed in:** `v2.60.3`
- **Code:** `src/api/console/controlUiRebase.ts` — `data-openclaw-control-ui-base-path`

### The console sits on OpenClaw's "Approve this browser" screen
- **Check:** the agent runs OpenClaw 2026.8 or newer.
- **Cause:** those versions keep browser pairing requests in a database, not in `devices/pending.json`, and a missing file was read as "nobody waiting".
- **Fix:** upgrade.
- **Fixed in:** `v2.60.4`
- **Code:** `src/orchestrator/console/pairing.ts` — `device_pairing_pending`

### "OpenClaw's console needs a secure context — this tab is on plain http."
- **Check:** the app is open at `http://<address>:8080` from another device.
- **Cause:** the console's device identity uses WebCrypto, which browsers allow only over https or on localhost.
- **Fix:** open Hatchabot at its https address (with Tailscale: the setup guide's **Turn on HTTPS**), or at `http://localhost` on the machine itself.
- **Fixed in:** —
- **Code:** `web/app/channels.js` — `isSecureContext`; `web/app/console.js` — `openGateway`

### Opening an agent's console: "The agent's gateway did not answer."
- **Check:** is the agent asleep, or on a runner?
- **Cause:** a sleeping agent's gateway is stopped (before v2.83.1 the console did not wake it); before v2.34.6 a runner agent's console was looked for on this machine.
- **Fix:** upgrade; the console now wakes a sleeper ("Waking it up — about a minute…") and reaches runner agents through the runner's SSH connection.
- **Fixed in:** `v2.83.1`
- **Code:** `src/api/console/consoleRoutes.ts` — `The agent's gateway did not answer.`; `web/app/console.js` — `Waking it up`

### Adopting an OpenClaw agent stops at "This agent needs a bot", or the agent is greyed out in the list
- **Check:** the workspace has no Telegram bot of its own, and the bot pool is empty (or you would rather not use a bot slot).
- **Cause:** before v2.149.0 adopting always gave the agent a Telegram bot: its own, one from the pool, or a pasted token. The web console was not offered as the way to talk to it.
- **Fix:** upgrade, then adopt without Telegram: `hatchabot adopt <workspace> "<name>" --no-telegram`, or tick **No Telegram for now** in the web adopt flow. Talk to it from its icon; a bot can be attached later.
- **Fixed in:** `v2.149.0`
- **Code:** `src/cli.ts` — `--no-telegram`; `web/app/create.js` — `adoptWebChanged`

### An adopted agent has files or links its adopt preview never listed, or a link that leads nowhere
- **Check:** the workspace holds symbolic links (`find <workspace> -type l`); the adopted agent's Files show them, though the preview's file count did not include them.
- **Cause:** the preview counted only plain files, but the copy archived the whole folder, links included. A link means something else inside the agent (its target is a path on your machine), so it led nowhere or somewhere unexpected.
- **Fix:** upgrade: the copy is exactly the files the preview lists, and the preview names each link it leaves out ("Not copied — a link: …"). Copy what a link points at into the workspace if the agent needs it, then adopt again. In an agent already adopted, delete the stray links from Files.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/adopt.ts` — `inspectWorkspace`, `packWorkspace`

### Adopting a folder with tens of thousands of files in one place fails late, with an unreadable error
- **Check:** `find <workspace> -maxdepth 1 -type f | wc -l` is over 20,000.
- **Cause:** the 20,000-file limit was checked only on entering a folder, so one flat folder of more files got past the preview and failed while being copied.
- **Fix:** upgrade: the preview now refuses it with "holds over 20000 files". Move the bulk data out and share that folder with the agent instead (`hatchabot folders`).
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/transfer/adopt.ts` — `inspectWorkspace`

### Adopt lists an OpenClaw agent as "workspace folder is missing", with a path inside the Hatchabot folder
- **Check:** `~/.openclaw/openclaw.json` gives the agent's `workspace` (or `agentDir`) as `~/…`, and the path the adopt list shows ends in `/~/…`.
- **Cause:** the path was resolved against the server's own folder instead of reading `~` as your home folder, as OpenClaw does.
- **Fix:** upgrade, or write the full path (`/home/<you>/…`) in the OpenClaw config and look again.
- **Fixed in:** `v2.160.0` (#175)
- **Code:** `src/openclaw/configWriter.ts` — `openclawUserPath`; `src/orchestrator/transfer/openclawImport.ts` — `discoverOpenclawAgents`

### An adopted agent's tasks or notes point at a folder that does not exist (`/home/node/.openclaw/…-two/…`)
- **Check:** the adopted workspace had a sibling folder whose name starts with the same text (`…/agent` and `…/agent-two`), and the broken path is the sibling's with only its first part rewritten.
- **Cause:** adoption repointed the old workspace path at the container by plain text replacement, which also caught any longer path that started the same way.
- **Fix:** upgrade; only whole paths (or paths inside them) are repointed now. For an agent already adopted, fix the task text (its Schedule tab, ✏️ Edit) and the note, giving the sibling's original path back.
- **Fixed in:** `v2.160.0` (#80)
- **Code:** `src/orchestrator/transfer/cronImport.ts` — `pathPattern`, `applyReplacements`, `rewriteWorkspaceFiles`

### A build fails: "The memory search service's port … is taken", or "embed door failed … port is already allocated"
- **Check:** `docker ps --format '{{.Names}} {{.Ports}}' | grep 8093` shows another Hatchabot's `…-embed-door` holding the port.
- **Cause:** two Hatchabots on one Docker (a second install, a test server) each start a memory search service on the same port, 8093 by default. From OpenClaw 2026.8 every agent needs that service.
- **Fix:** give the second one its own port: `HATCHABOT_EMBED_PORT=<another port>` in its `.env`, then restart it. Before v2.149.0 the message only said the door could not start.
- **Fixed in:** `v2.149.0`
- **Code:** `src/providers/localDockerProvider.ts` — `port is already allocated`

### Web chat: Send stays greyed out after switching to another agent
- **Check:** one agent's reply is still "…thinking", and in the other agent's chat Send is disabled.
- **Cause:** a single sending lock was shared by every agent.
- **Fix:** upgrade, or wait for the first reply. A reply that arrived after you switched is in that agent's chat when you reopen it.
- **Fixed in:** `v2.153.0`
- **Code:** `web/app/sheet.js` — `webChatSend`, `openWebChatPanel`

### Web chat: reopening the chat shows less than was said (a picture, an earlier conversation, a repeated notice)
- **Check:** the agent's reply was only a picture, the conversation was reset (`/reset`, or a long quiet spell), or the agent sent the same notice on different days; after closing and reopening 💬 Chat, those messages are missing.
- **Cause:** the history reader kept only text (a picture-only reply had none), merged any two same-text replies in a row as OpenClaw's mirrored copy whatever their time, and on OpenClaw 2026.7 read only the session that is current now.
- **Fix:** upgrade. A picture shows as "[image]", only copies written at the same moment are merged, and on 2026.7 the conversations before a reset are read too when OpenClaw kept the session's trace file (`<id>.trajectory.jsonl`), the one place that names whose conversation it was. 2026.9 keeps every window already.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/conversation/webChat.ts` — `HISTORY_SCRIPT`

### Web chat: the conversation is empty after an upgrade or a crash, on OpenClaw 2026.7
- **Check:** after the upgrade the panel says "Couldn't read your conversation just now — try again", and the service log has "web chat history read failed … history read failed: sessions.json".
- **Cause:** a session index (`sessions/sessions.json`) that could not be read or parsed was taken as no conversation, so the panel showed an empty chat instead of a read that failed.
- **Fix:** upgrade. Try again in a moment (OpenClaw may have been writing it); if it stays, the agent's session index is damaged: restart the agent, which rewrites it.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/conversation/webChat.ts` — `HISTORY_SCRIPT`

### An agent's Setup log is full of "a web chat guest was refused part of the console"
- **Check:** the agent's Setup log or Activity shows `console.guest_opened` and `console.guest_refused` lines every few minutes, for a member with web chat.
- **Cause:** OpenClaw's console app asks for a few owner-only things each time a guest opens the chat; each was recorded, and the 200-line history filled with them.
- **Fix:** upgrade to v2.158.3 (the startup refusals go to the service log; a visit is recorded at most once an hour, with its device). If you don't recognise the visits, the note on each says the browser and address; remove that member's web chat on the agent's Sharing tab, or sign that account out everywhere.
- **Fixed in:** `v2.158.3`
- **Code:** `src/api/console/guestConsoleLog.ts` — `GuestConsoleLog`

### A web chat guest's page says "… was not sent: too many requests are waiting for an answer" (or "it has no id", "its id is too long", "got no answer: the agent took too long to answer")
- **Check:** the guest's browser has many requests open on one connection (a stuck tab, a script), or the agent is not answering (its status, `hatchabot doctor`). The message names `health` or `agents.list`. Before `v2.178.0` it could also say "its id is already in use", and name any request sent under an id still waiting.
- **Cause:** a guest's health and agent-list replies are rewritten to leave other people out, so each must be matched to its request. Before `v2.168.0` a request the proxy could not follow (past 1,000 waiting, with no id, or under an id still waiting) went through, and its reply reached the guest unrewritten. Before `v2.178.0` the match was by the guest's own id, so another reply under that id (a request sent under it, or the second answer to an `agent` request) could take the health reply's place, and the health reply then passed unrewritten. Now a health or agent-list request goes to the agent under an id the proxy makes, and its reply gets the guest's id back; a reply under such an id that nothing waits for is dropped, the reply keeps the agent's other fields but a refusal loses any payload it carried, and a reply in a form a guest's copy cannot be made from (or that Hatchabot fails to rewrite: `console.guest_scrub_failed` in the service log) is answered with an error. A message from the agent that is not a JSON object (not JSON, binary, an array or a bare value) is never passed on as it came: it is logged the same way and the guest's chat is closed with "Hatchabot could not read the agent's answer", as a request it may have answered would otherwise wait for ever. This is deliberate: OpenClaw sends only JSON objects in text frames, so anything else is refused rather than passed on unscrubbed. Such a request is refused (and not sent) past 1,000 waiting, with no id, or with an id longer than 256 characters; one not answered within 2 minutes is answered here ("took too long"), and a later answer to it is dropped. The 2 minutes are timed by a clock that only goes forward, so setting the machine's clock does not cut them short or stretch them. Other requests are not counted.
- **Fix:** reload the page; the console's requests always have short ids.
- **Fixed in:** `v2.168.0`; `v2.178.0` for a reply taken for another's under the same id
- **Code:** `src/api/console/consoleProxy.ts` — `spliceGuest`, `guestUntracked`, `guestError`, `MAX_GUEST_PENDING`, `MAX_GUEST_ID_LENGTH`, `GUEST_REPLY_WAIT_MS`, `GuestReplies`, `onScrubError`

### An agent's icon shows unread after a Telegram chat, with nothing new in its console
- **Check:** the conversation's record (the agent's session records) names Telegram only as its `origin.provider`, with no `lastChannel` or `lastTo`.
- **Cause:** the unread check gave up on the record before reading its origin, and counted it as the console's.
- **Fix:** upgrade: such a conversation counts as Telegram's, which shows its own unread mark.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/conversation/unread.ts` — `consoleActivity`

### A console's link (…/#console=<name>) opened right after closing a console does nothing
- **Check:** the console had just been closed; the address bar lost the `#console=` part and no console opened. Opening the link again works.
- **Cause:** the browser sends a dialog's close event a moment after it closes (Chrome, with its next frame). When that came after the new address but before the page read it, the event took the address out as if it were the closed console's.
- **Fix:** upgrade, or open the link again. The close event now clears only an address the closed console put there.
- **Fixed in:** `v2.162.0`
- **Code:** `web/app/console.js` — `consoleUnmark`, `consoleFromHash`

### "Could not store the previous draft in browser storage. It remains available in this tab." on every pause in typing, in every agent's console
- **Check:** the line is OpenClaw's console's, and comes back on each pause in typing, in every agent's console you open, not only after attaching a file. In the browser's console (F12) each pause adds an IndexedDB error, and `sw.js?v=…` throws `Uncaught (in promise) QuotaExceededError: Quota exceeded.` DevTools → Application → Storage shows the site's usage at its quota, most of it Cache Storage (`openclaw-control-…`). chrome://settings/content/all shows the Hatchabot address holding gigabytes.
- **Cause:** every agent's console lives under its own path on one site address, so each one registered OpenClaw's service worker, which caches the console's files (55 MB a build) for offline use and keeps three builds — one copy per agent. A household of agents filled the browser's storage quota for the site, and the draft store (IndexedDB) shares that quota: its write fails after every change, 200 ms later, and the console says so. A private window, or site data blocked for the site, shows the same line for the same reason (no storage at all).
- **Fix:** upgrade: the proxy answers each console's `sw.js` with a stand-in worker that keeps nothing, deletes the `openclaw-control-*` caches and unregisters itself; a browser cleans up on its next visit to any console. Before the upgrade, or to clear it at once: in Chrome, chrome://settings/content/all → the Hatchabot address → Delete data (or DevTools → Application → Storage → Clear site data); it signs you out and the home screen forgets its console tabs, nothing else. A computer whose disk is nearly full gets a smaller quota from Chrome; make room.
- **Fixed in:** `v2.166.0`
- **Code:** `src/api/console/consoleWorkerStub.ts` — `CONSOLE_WORKER_STUB`; `src/api/console/consoleRoutes.ts` — the `'/v1/agents/:id/console-ui/*'` route answers the worker itself

### The home screen's sort buttons run off the edge of a phone's screen
- **Check:** on a phone (390 px wide), under the View by pills, the sort buttons (Age, Name, Activity, My order; Cost under View by → Cost) run past the right edge and the last cannot be tapped.
- **Cause:** the sort buttons' box did not wrap below 620 px; the view pills beside it did.
- **Fix:** upgrade; they wrap. The click-through gate (`npm run test:ui`) opens the page a second time at a phone's width and checks every sort button is inside the screen.
- **Fixed in:** `v2.166.0`
- **Code:** `web/index.html` — `.v2binsort`; `scripts/ui/phone.js` — `phoneSortButtonsReachable`

### On an iPhone, the View by pills under the header can't be seen, even at the top of the page
- **Check:** Hatchabot added to an iPhone's home screen (no browser bar): the first row of View by pills (Groups, Alerts, Machine …), or the Setup line when it shows, is hidden behind the header, and scrolling up does not bring it out. In Safari with its address bar it is fine.
- **Cause:** as a home-screen app the page draws under the iPhone's status bar (about 59 px), and the header was pinned that far down, so at the top of the page it sat over the first ~59 px below it.
- **Fix:** upgrade: the header is pinned at the very top with the status bar inside its own padding, so everything after it starts below it. The click-through gate's phone run sets a 59 px status bar and checks it.
- **Fixed in:** `v2.167.0`
- **Code:** `web/index.html` — `.v2top`, `--safe-top`; `scripts/ui/phone.js` — `phoneChipsBelowTheStatusBar`

### On a phone, the header cuts off the account button, or never shows the version
- **Check:** on a phone about 400 to 460 px wide the round account button at the top right is cut off and the page scrolls sideways a little; on a narrower one (390 px) the header shows the egg but no version, so you cannot tell which build the phone runs.
- **Cause:** the header buttons were meant to shrink to 34 px on a phone, but a later rule set them back to 38 px, so six of them, the account button and the wordmark did not fit at 420 px. Below 400 px the wordmark was hidden to make room, and the version went with it.
- **Fix:** upgrade: the buttons shrink as meant, and below 440 px the wordmark gives way to the version, small and dim, under the egg. Until then the version is at the foot of the account menu.
- **Fixed in:** `v2.176.0`
- **Code:** `web/index.html` — `.v2top`, `.v2word`, `#v2AppVer`; `scripts/ui/phone.js` — `phoneHeaderShowsTheVersion`

### On a phone, an agent's page covers the whole screen, and getting back home is awkward
- **Check:** on a phone, an agent's page (its settings sheet) fills the screen; the only way back is the ✕ at the top right.
- **Cause:** the sheet was drawn as on a desktop, the full height of the screen.
- **Fix:** upgrade: on a phone (640 px wide or less) the sheet stops short of the top, so a strip of the home screen shows above it and a tap there goes back, and ‹ Back sits at the sheet's top left, where every other panel has it, staying there while the tab scrolls. Esc still closes it; a desktop keeps its ✕.
- **Fixed in:** `v2.176.0`
- **Code:** `web/app/sheet.js` — `v2RenderSheetBar`; `web/index.html` — `.v2sback`, `.v2sheet`; `scripts/ui/phone.js` — `phoneSheetHasAWayBack`

### On a phone, the Schedule tab runs off the right of the screen
- **Check:** on a phone, an agent's Schedule tab is wider than the screen: each task's words wrap one to a line, and **Delete**, the right of the New task form and **Add task** are cut off.
- **Cause:** a task's four buttons sat in one line beside its words, so the tab could not be narrower than about 400 px.
- **Fix:** upgrade: on a phone (640 px wide or less) the buttons go under the task's words, and the tab fits the screen.
- **Fixed in:** `v2.177.0`
- **Code:** `web/app/panels.js` — `renderCrons`; `web/index.html` — `cronList`; `scripts/ui/phone.js` — `phoneTasksFit`

### On a phone, a screen runs off the right edge, squeezes its words into a narrow column, or cuts a dropdown's choice short
- **Check:** on a phone (most Android phones are 360 px wide, an iPhone about 390), one of these: with an agent waiting in your Inbox, the round account button at the top right is cut off and every screen scrolls sideways a little; an agent's Data tab is wider than the screen; the Audit log's count and Refresh are off to the right; a member's name (Sharing), a share in the Inbox, a draft in Report a problem or a file in an archived agent's inspector runs a few words a line beside its buttons; a dropdown shows only the start of its choice ("No cap o" for Memory cap, "— model: leav" in Settings → Classes); a long image name in the Setup log is cut off; the tables in Usage (Context now, Saved by cheaper models) and in Settings → AI (Budgets, Model prices) show only their first columns; the cost chart's labels are too small to read (in Usage, or an AI source's Costs); a long file name in Files runs five lines; in Settings → Advanced a capability's name runs into its version.
- **Cause:** rows laid out for a desktop: buttons kept on the line beside their words, a dropdown kept beside its buttons and shrunk instead of given a line of its own, rows that did not wrap, wide tables scrolling sideways inside their box with nothing to say so, and a chart drawn 640 px wide and scaled down to the phone.
- **Fix:** upgrade: on a phone (640 px wide or less) the header's buttons narrow a little so all of them fit with Inbox showing (below 360 px, Resources moves to the account menu only); buttons go under the words they belong to; a dropdown with buttons beside it, a folder's path and the Audit log's filters wrap onto lines of their own, and the longest choices are shorter; long words break; each wide table becomes a card per row, every value named after its column; Files puts a name across the width with its size and age under it; a capability's name and version wrap rather than overlap; a file tapped in the inspector is brought into view when it starts out of sight; the cost chart is drawn at the width of its box, and again when that changes (the phone turned, or a Settings tab shown), its range buttons wrapping as a row. A computer draws the chart the same way, at its box's width up to 640 px: in a usual window its boxes are wider than that (an agent's Usage panel gives it about 750 px), so it looks as before, and in a window narrow enough to make a box narrower its words stay full size instead of shrinking. Nothing else on a desktop changed. Until then, turn the phone sideways or use a computer for those screens.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/core.js` — `phoneQuery`, `isPhone`; `web/app/spend.js` — `mpRow`, `spendChartWidth`, `spendChartSVG`, `spendChartFit`, `spendChartResized`, `spendChartsRefit`; `web/index.html` — `.v2hubactions`, `#v2ResBtn`, `.pair`, `.phone-stack`, `.phone-wrap`, `.phone-flow`, `.reportdraft`, `#inspFileList`, `#setupLogBody`, `.cap-table`; `web/app/templates.js` — `loadInspectFile`; `scripts/ui/phone.js` — `phoneEveryScreenFits`, `phoneInspectorShowsTheFile`

### The fleet image name is cut off in an agent’s Advanced tab on a phone
- **Check:** open Advanced on a 360 or 390 px wide phone. The image selector shows only the beginning of the fleet default beside the Pin & rebuild button.
- **Cause:** the button shares a line with the selector and takes the space needed for the image name.
- **Fix:** turn the phone sideways. With the fix, the selector uses the full line and the button wraps below it.
- **Fixed in:** `v2.205.0`.
- **Code:** `web/index.html` — `editImage`; `scripts/ui/phone.js` — `phoneEveryScreenFits`

### An agent’s messaging settings scroll sideways on a phone
- **Check:** open an agent’s Telegram, Discord or Slack tab on a 360 or 390 px wide phone with that app connected. The Group chats control extends past the right edge. On Telegram the bot details share the same wide column.
- **Cause:** the longest group-chat option sets the minimum width of the whole column, even when a shorter option is selected.
- **Fix:** turn the phone sideways on an affected release. With the fix, the selector fits the card and its controls wrap onto another line when needed.
- **Fixed in:** `v2.205.0`.
- **Code:** `web/app/channels.js` — `v2LoadChans`, `web/index.html`, `scripts/ui/phone.js` — `phoneEveryScreenFits`

### A file opened from Files on a phone has no way back
- **Check:** the app was opened from the phone's home screen (installed), a sound, video or PDF file was tapped in an agent's Files tab, and it filled the screen with no Back: the installed app has no browser bar.
- **Cause:** text and images opened in the tab since v2.165.0, with ← Back; sound, video and PDF still opened in a new browser tab.
- **Fix:** upgrade; they open in the tab, in the browser's own player or reader, with ← Back, Open in a tab and ⬇. Until then, close the file's tab from the phone's app switcher, or use the ⬇ next to the name instead.
- **Fixed in:** `v2.166.0`
- **Code:** `web/app/sheet.js` — `v2OpenFile`, `v2ShownHere`

### Opening a runner agent's console took the whole service down (the log ends with `spawn ssh ENOENT`)
- **Check:** the agent runs on a runner reached over `ssh://`; the moment its console was opened, the app stopped answering for everyone and the service restarted; `journalctl -u hatchabot` (or the service log) ends with `Error: spawn ssh ENOENT` from an unhandled `error` event. On the machine, `systemctl show hatchabot -p Environment` (or the launchd plist) gives the service a PATH without the folder `ssh` is in, or `ssh` is not installed.
- **Cause:** the console of a runner agent is reached through an SSH port forward the service opens itself. The child process that `ssh` spawn made had a listener for its exit but none for its error, so a spawn that failed (no `ssh` on the service's PATH, or one that cannot run) raised an unhandled event and ended the process.
- **Fix:** upgrade: a failed spawn is "the console is unavailable" for that agent and nothing more. Then give the service a PATH with `ssh` in it (or install openssh-client); the runner's docker connection needs it too.
- **Fixed in:** `v2.166.0`
- **Code:** `src/providers/localDockerProvider.ts` — `gatewayEndpoint`, the tunnel's `child.once('error'`

### A web-chat invite link let someone into a different agent than the one it was made for
- **Check:** you pressed Make link in one agent's Invite, closed it and opened another agent's Invite before the link appeared; the link shown under the second agent's name opens the first agent's web chat.
- **Cause:** the first agent's link, made late, was put into the invite open at that moment, which also hid that agent's own Make link.
- **Fix:** in the first agent's Sharing → Access, remove whoever came in by mistake, then make a new link from the right agent. Since v2.168.0 a link is shown only in the invite it was made for.
- **Fixed in:** `v2.168.0`
- **Code:** `web/app/panels.js` — `makeWebChatInvite`, `invite`

### A quiet scheduled task's result never puts the unread mark on an agent that has a Telegram bot
- **Check:** the agent has a bot (Telegram, Discord or Slack); the task is quiet (`delivery.mode` is `none` in `openclaw cron list --json`); it ran after you last opened the console, and its result is in the console, but the agent's icon has no unread mark.
- **Cause:** every scheduled run of an agent with a bot was taken as delivered to the bot, so a quiet task's result, which goes nowhere but the console, was never counted.
- **Fix:** upgrade: the runs of the agent's quiet tasks count toward its unread mark; a task that announces to the chat still does not, since the chat shows its own, and neither does OpenClaw's own upkeep (a declared job such as the weekly skill review). The agent's tasks are read only after one of them has run since the last read, or ten minutes on (one quick read of OpenClaw's task store, 2026.9 and later).
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/conversation/unread.ts` — `consoleActivity`, `quietTaskIds`, `cronRunsSignature`, `markQuietTasks`; `src/orchestrator/conversation/conversations.ts` — `readSessions`

### Web chat: a message stayed as sent with an error under it, and its text was gone from the box
- **Check:** the error says the agent is busy or not running, or "messages this hour". Close and reopen the chat: the message is not in the conversation.
- **Cause:** the box was emptied and the message shown before the request. Only the needs-a-rebuild refusal put it back, though every refusal happens before the agent sees the message.
- **Fix:** upgrade: a refused message goes back in its agent's box and leaves the log, so it can be sent again, ahead of anything typed since. That covers a session that ended, a second factor not given, and an agent that could not be woken. "No answer within…", "The turn did not complete" and a lost connection leave it as sent, because it may have got through; reopen the chat to see. If it is not in the conversation it comes back to the box with a note, and is not sent until you send it. On an older release, copy it from the log before you close the chat.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/sheet.js` — `webChatSend`, `webChatGiveBack`, `webChatOfferUnsure`; `src/api/chat/webChat.ts`

### Web chat: the box holds what someone else typed, or their chat is still open, after a sign-in
- **Check:** one person's session ended on a shared browser (the sign-in screen appeared by itself), and the next person signed in without the page being reloaded. Their box for that agent held the first person's draft, or the first person's chat and log stayed open, where Enter would send the draft as the new person.
- **Cause:** Sign out reloads the page, but a session that lapses and a sign-in do not, and nothing cleared what the page held for the person.
- **Fix:** upgrade: when a session ends the chat closes and its text leaves the screen. If the same account signs back in, its drafts are back in their boxes. If another account does, they are dropped, with other dialogs, unsaved source edits and report text. On an older release, reload the page before handing it over.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/signin.js` — `showLogin`, `pageSessionEnded`, `pagePersonIs`, `pageSignedIn`; `web/app/sheet.js` — `webChatPutAway`, `webChatForget`

### Web chat: text from one agent's chat is in another agent's box, or a message disappeared after switching
- **Check:** you sent a message and switched agent, or closed the chat, before it was answered; or a message was refused and you then opened another agent's chat. Enter there would send it to that agent.
- **Cause:** one text box served every agent, and a refusal after you moved on only showed a toast.
- **Fix:** upgrade: each agent keeps its own draft while the page is open. A refused message waits in its own agent's box, and the toast says so. On an older release, check the name at the top of the chat before pressing Enter.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/sheet.js` — `webChatShowDraft`, `webChatGiveBack`, `openWebChatPanel`

### Web chat: a refusal removed a message that had been delivered
- **Check:** you closed and reopened a chat while a message was waiting, it was then refused ("messages this hour", say), and an earlier message of yours left the log until the chat was opened again.
- **Cause:** the refusal removed the last of your messages on screen. After a reopen the waiting one is not there, so that was a delivered one. Only the view changed, not the conversation.
- **Fix:** upgrade: a refusal removes only that send's own bubble. On an older release, reopen the chat.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/sheet.js` — `webChatSend`

### Web chat put a message that had arrived back in the box, saying it may not have been delivered
- **Check:** a message you sent got no answer in time (or a 502). When you reopened the chat, it came back in the box with "may not have been delivered", although the conversation shows it. It happens when the same words (an "ok", a "thanks") appear earlier in a long conversation.
- **Cause:** the page counted the same words across the whole log. The log holds only the last 100 messages, so when an older copy dropped off the top the count stayed the same, and the new message looked missing.
- **Fix:** clear the box rather than send it again. Since the fix, the page counts only the messages after the conversation it last read, by their times, against every message sent since that read, answered or not. A message sent before the conversation has loaded (Send does not wait for it), or after a read that failed, is counted only against copies the conversation times after it was sent, in the server's time when the page has had an answer saying what that is (so a browser clock that is off does not matter); with no times, it comes back. The same words sent again after the conversation loads are counted with it, by time, so one answered before the load is not counted twice. Its bubble and answer stay when the conversation loads. A message the log gives no time is counted by its words, against those that had no time when the page read the log. One still waiting for its answer when the chat is opened again is counted, with those sent after the same read, at the next open after its answer. An answered message with nothing in doubt beside it is not kept: the next message of the same words counts it from its bubble. When the conversation cannot be read (rebuilt, moved or busy), a message that may not have arrived waits for the next open that can read it.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/sheet.js` — `webChatSend`, `webChatOfferUnsure`, `webChatAnswered`, `webChatCanSend`, `openWebChatPanel`; `web/app/core.js` — `serverAheadMs`; `src/orchestrator/conversation/webChat.ts`

### A web chat guest's console disconnects with "took nothing it was sent for 60 s", "stopped sending", "took over 10 minutes to send one message", "too much waiting to be sent", "too many answers waiting to be sent", "message in too many frames", "a control frame over 125 bytes", "a control frame in fragments", "your open chats hold too much at once", "opened in another tab", "you have 8 chats open; close one", "Hatchabot could not prepare this chat" or "Hatchabot could not read the agent's answer", or Hatchabot's memory grows while a guest's chat is open
- **Check:** the guest's browser console shows the WebSocket closed with one of those reasons. A reason that starts `gateway:` (code 1011) is the agent's side: its container was busy, stopped or unreachable (`hatchabot doctor`, the agent's status); one that starts `refused:` (code 1008) is the browser's: it stopped reading or sending, or sent what no console sends. "opened in another tab" (code 1001) is not a fault: the guest opened one chat more than they may have, and their least recently used one was closed to make room (`console.guest_oldest_closed` in the service log). A new chat that does not open, or closes with "you have 8 chats open; close one", met the same limit with none of the 8 unused for 2 minutes, or with one already closed to make room in the last 10 and none unused for 10, or (rarely, code 1008 just after it opens) the one set aside for it was used again while it connected (`console.guest_too_many`). "Hatchabot could not prepare this chat" (code 1011) is Hatchabot's own failure to make a guest's copy of the agent's first reply; "Hatchabot could not read the agent's answer" (code 1011) is the agent sending something that is not a JSON object (both `console.guest_scrub_failed` in the service log, with what was sent and its size). "a control frame over 125 bytes" or "a control frame in fragments" (code 1002) is a ping, pong or close that RFC 6455 forbids, from the side the reason names; it is not passed on. A chat closed while a message to the browser was part sent ends with no close frame there (code 1006, no reason): the rest of that message could not be read. Before `v2.178.0`: the Hatchabot service's memory climbed while a guest's tab sat open on a slow or stalled connection.
- **Cause:** a guest's console connection goes through Hatchabot's filter, which used to write to a side that was not reading while it kept reading the other, so the unsent bytes piled up in Hatchabot's memory without limit; and a message's size was capped but not the number of frames it came in, so a client could leave any number of empty ones waiting. Now the agent is not read while more than 64 KB waits for the browser. The browser is still read then: its pings and pongs reach the agent at once, and so does a stop (`chat.abort`, `sessions.abort`) unless requests are kept ahead of it, while its other requests are kept and sent, in order, once it catches up, so a guest who is not taking replies sends nothing new to the agent meanwhile; once 64 KB of them are kept, the browser is not read until it catches up. Its close goes at once, what is kept is dropped, and nothing it sends after its close is passed on. The browser is not read while more than 64 KB waits for the agent either. The refusals waiting for the browser may not pass 256 KB. What waits for a side is handed over 16 KB at a time; a side that takes nothing for 60 seconds closes the connection, so does more than the largest message and 4 MB waiting for one side. When the agent closes the chat, its close is answered at once, and what waits for the browser still goes first, then the agent's own close code and reason; the browser has 30 seconds to take it, after which the connection is ended; meanwhile it is read again, if it was held back, so its leaving is seen, and what it sends is dropped. Until the browser's connection ends, the chat still counts toward the guest's limits and is closed like any other (access removed, sign-out, the idle limit, one chat more), and what it holds counts down as the browser takes it. When the browser closes it, what waits for the browser is dropped (but for the rest of a message part sent), its close goes to the agent once (if the chat ends before the agent has taken it, it is written then), and the agent's answer comes back to it next. A message may come in at most 1,024 frames, and must keep coming: a side that sends part of one and then none of it for 60 seconds while it is read (counted from when it is read again, if Hatchabot held it back; pings and pongs do not count) closes the connection ("stopped sending"), and so does one not whole within 10 minutes of its first bytes, however they come ("took over 10 minutes to send one message": a 32 MB attachment needs about 55 KB/s). Only time the side is read counts toward those 10 minutes: an agent held back while a phone slowly downloads a long history does not use them up. So a message never finished is not held for ever. A frame's header is read once, however many pieces it comes in, and its bytes are copied once, when it is whole; a message in several frames is held as it came and unmasked once, when it is whole. Each piece Hatchabot holds counts for 64 bytes more than its size, so many tiny ones count as more. A guest's open chats together may hold at most 160 MB (messages begun and not finished, and what waits to be sent): more than one chat can hold on its own, so the chat whose bytes push past it is closed ("your open chats hold too much at once") only when others hold some too. A guest may have 8 chats open at once (all agents together). Chats still connecting count too. One more is let in only if one of theirs that is connected has gone unused for 2 minutes (timed by a clock that only goes forward, so a wall clock set forward makes none idle) and is not being answered (a reply or the agent's work for a run that chat started streaming to it in the last 2 minutes, or a message sent from it, by the chat or the `agent` request, whose run has not ended: the agent saying it started or accepted the run is not its end, the run's last reply or result is; for up to 10 minutes from the last of these; another chat of theirs on the same conversation does not keep it from being idle): as it is let in, the one they used least recently is set aside for it and counted as gone, so two opened at once cannot both take the same place, and once it connects, that one is closed ("opened in another tab"). If it fails to connect, or the guest leaves first, nothing is closed. One unused for 10 minutes or more (a tab whose phone slept without closing its connection) can always be closed this way, so those never lock them out; one unused for less, only once in 10 minutes, so idle tabs that reconnect cannot close each other in turn. Otherwise one more is refused at the door ("you have 8 chats open; close one"), so tabs in use cannot close each other either. At most 8 of a guest's chats may be connecting at once (one more is not let in: `console.guest_too_many_connecting`); one the agent has not accepted within 30 seconds is closed (`console.guest_connect_timeout` in the service log) and stops counting. A reply the chat waits for that Hatchabot fails to make a guest's copy of (the agent's first reply) closes it ("Hatchabot could not prepare this chat"), and so does anything from the agent that is not a JSON object ("Hatchabot could not read the agent's answer"): passed on as it came, either could show other people's sessions. At the public address, a guest's console stays active (the idle limit) only by what the guest sends: each message, each piece of an upload (a message of 16 KB or more still arriving; once whole, one that does not count, refused or a poll, puts back what its pieces marked, but not a message of theirs the agent took meanwhile), and a message waiting for the agent each time the agent takes some of it (any frame of it); not pings or pongs, the console's own `health` and `agents.list` polls, requests refused here, or the agent streaming to a slow browser.
- **Fix:** reload the page. "opened in another tab" needs nothing: use the newer tab, and close tabs the guest no longer uses. For "you have 8 chats open; close one", close a chat tab first. For "your open chats hold too much at once", close the guest's other chat tabs first. "Hatchabot could not prepare this chat" or "Hatchabot could not read the agent's answer" that keeps happening is worth a report, with the `console.guest_scrub_failed` line. For a `gateway:` reason, check that the agent is running and not overloaded, then reload. A browser on a slow connection is not closed while it keeps taking what it is sent. A `refused:` close that keeps happening with a normal browser is worth a report; one from something that is not a normal browser can be ended by removing that member's web chat on the agent's Sharing tab.
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/console/consoleProxy.ts` — `spliceGuest`, `Outbox`, `BEHIND`, `GUEST_KEEP_LIMIT`, `GUEST_CANCELS`, `GUEST_QUEUE_SLACK`, `GUEST_REFUSAL_BUDGET`, `GUEST_STALL_MS`, `MESSAGE_DEADLINE_MS`, `GUEST_HELD_LIMIT`, `GUEST_DRAIN_MS`, `ProtocolFault`, `GuestActivity`, `MAX_MESSAGE_FRAMES`, `CONSOLE_POLLS`, `MAX_GUEST_CONSOLES`, `GUEST_IDLE_TO_CLOSE_MS`, `GUEST_ROOM_EVERY_MS`, `GUEST_CONNECT_TIMEOUT_MS`, `FrameReader`, `WsFrame`; `src/api/console/consoleRoutes.ts` — `onActive`, `console.guest_oldest_closed`, `console.guest_too_many`, `console.guest_too_many_connecting`, `console.guest_connect_timeout`; `src/orchestrator/console/consoleAccess.ts` — `trackGuest`, `promiseRoom`, `RoomPromise`, `addGuestHeld`

### The installed iPhone app hides the console header, especially while typing
- **Check:** open Chat from the installed iPhone app, then open agent settings using the gear. The older console starts above the settings sheet, under the status bar; showing the keyboard can move it back under the status bar.
- **Cause:** the console used a centered viewport height without the device safe insets, and its keyboard rule used an eight-pixel top margin.
- **Fix:** the console now shares the settings sheet's top gap on phones, leaves room for the home indicator, and keeps its header below the status bar while fitting above the keyboard. Browser regressions simulate both narrow phone widths and device insets; physical-device acceptance remains separate.
- **Fixed in:** `v2.188.1`
- **Code:** `web/app/core.js` — `fitVisualViewport`; `web/index.html` — `console-dlg`; `scripts/ui/phone.js` — `phoneConsoleSafeArea`

### The console will not open after its remembered tab list becomes malformed
- **Check:** the browser error reports a map or iterable failure while opening a console or the Consoles shortcut; its saved tab value is valid JSON but is not a list of agent IDs.
- **Cause:** both opening paths trusted the parsed value's shape. Duplicate IDs also produced duplicate tabs.
- **Fix:** validate and deduplicate saved IDs before restoring tabs. Invalid values become an empty list; a successful open saves the repaired list.
- **Fixed in:** `v2.188.1`
- **Code:** `web/app/console.js` — `consoleSavedTabIds`, `consoleTabFor`, `openConsoleHome`

### A valid formula with repeated tilde spacing stays as raw text
- **Check:** the original assistant formula contains repeated tildes, while Markdown has converted part of the visible formula into strikethrough.
- **Cause:** the formula matcher accounted for Markdown emphasis but did not account for strikethrough markers removed from the visible text.
- **Fix:** normalize those markers only when matching the visible text. KaTeX still receives the original formula, and surrounding strikethrough remains unchanged.
- **Fixed in:** `v2.188.1`
- **Code:** `web/control-ui-math-source.js` — `visibleMathText`; `scripts/ui/pages-chat-skills-console.js` — `consoleMathRawTexAndLitOwnership`

### Math rendering does not load in an alternate runtime's console HTML
- **Check:** the console HTML includes script-looking text in a comment, template or raw-text element before its real scripts, or only a commented math marker. The math asset elements must be active document elements.
- **Cause:** regular-expression insertion could place the assets inside inert HTML or mistake a commented marker for an installed adapter.
- **Fix:** locate actual document tags while preserving upstream bytes, quoted attributes and the initial doctype. This is covered with valid alternate HTML fixtures, not a failure observed in the pinned runtime page.
- **Fixed in:** `v2.188.1`
- **Code:** `src/api/console/controlUiMath.ts` — `withControlUiMath`; `src/api/console/controlUiHtml.ts` — `controlUiScriptInsertionPoint`

### The console's agent switcher hides its last choices above the phone keyboard
- **Check:** open the console switcher with the phone keyboard showing and enough agents to require scrolling. The last choice or arrow-key selection must remain reachable inside the console.
- **Cause:** the menu used half the full viewport for its list even when the keyboard had reduced the console's height; changing the selected row also reset the list without revealing it.
- **Fix:** constrain the menu to the console's available height and scroll the selected row into view.
- **Fixed in:** `v2.188.1`
- **Code:** `web/index.html` — `cswitch`; `web/app/console.js` — `renderConsoleSwitcher`

### An alternate console's inline script fails its content-security hash after proxying
- **Check:** an inline script contains text resembling an absolute src or href attribute; compare its bytes before and after console proxy rebasing.
- **Cause:** global attribute replacement also rewrote JavaScript string literals, comments and lookalike attribute names.
- **Fix:** rebase only actual HTML attributes using their source offsets. Inline scripts remain byte-for-byte intact, including CSP-protected scripts.
- **Fixed in:** `v2.188.1`
- **Code:** `src/api/console/controlUiRebase.ts` — `rebaseControlUi`; `src/api/console/controlUiHtml.ts` — `controlUiHtmlTags`, `controlUiHtmlAttributes`

### Checking console access overwrites a file through a predictable temporary link
- **Check:** the runtime's old console-state probe path is a link to an agent file. Checking console access must not write through that path.
- **Cause:** the read-only probe was first written with shell redirection to a predictable temporary filename.
- **Fix:** pass the fixed probe program through stdin instead, avoiding temporary writes and collisions between concurrent checks.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/console/consoleAccess.ts` — `CONSOLE_STATE_SCRIPT`

### A guest sees other agents when its permitted agent is missing from the gateway roster
- **Check:** the gateway returns a roster that does not contain the guest's allowed agent. The guest should receive an empty roster with its own scoped defaults, not other agents' entries.
- **Cause:** roster filtering was conditional on first finding the permitted agent, so a mismatched or stale roster bypassed filtering.
- **Fix:** always apply the guest's scope, even when no matching entry exists, and retain only the guest's own default session identifiers.
- **Fixed in:** `v2.188.1`
- **Code:** `src/api/console/consoleProxy.ts` — `guestAgentsList`

### Console readiness succeeds despite failing to remove an old owner's role
- **Check:** owner-role synchronization receives an unsuccessful or incomplete result while demoting a previous owner. It must not grant another role or report the console ready.
- **Cause:** the demotion result was ignored before granting or accepting the current owner's role.
- **Fix:** require confirmed successful demotion before proceeding; otherwise readiness fails and can be retried after the gateway responds normally.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/console/consoleAccess.ts` — `ConsoleAccess`

### A malformed gateway reply or failed WebSocket send causes an unhandled rejection
- **Check:** a console gateway call receives a null, scalar or array frame, or its WebSocket send throws during the handshake. Only that operation should fail.
- **Cause:** the asynchronous message handler neither validated the frame's shape nor contained its rejected promise.
- **Fix:** reject malformed frames and contain handler failures by closing and rejecting the affected operation.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/console/consoleAccess.ts` — `gatewayCallAs`

### A multiline formula inside a Markdown quote stays as raw text
- **Check:** a quoted assistant reply contains a display formula spanning several lines, with Markdown quote markers on those lines. Comparison operators inside the formula must remain part of the TeX.
- **Cause:** source matching included the quote-container markers that Markdown removed from the rendered message.
- **Fix:** remove only the opener's quote-container prefixes from subsequent formula lines, preserving real comparison operators, source positions and the surrounding quote.
- **Fixed in:** `v2.188.1`
- **Code:** `web/control-ui-math-source.js` — `mathExpressions`; `web/control-ui-math.js` — `enhance`

### An indented multiline equation is mistaken for an indented code block
- **Check:** a display equation continues an existing Markdown paragraph with four-space-indented TeX lines. Actual fenced or standalone indented code must remain untouched.
- **Cause:** source scanning classified every four-space line as code, even where Markdown treats it as paragraph continuation.
- **Fix:** track paragraph boundaries when excluding indented code, retaining TeX indentation and row separators inside a continuing formula.
- **Fixed in:** `v2.188.1`
- **Code:** `web/control-ui-math-source.js` — `mathExpressions`

### A slow console synchronization restores access that was revoked while it waited
- **Check:** revoke a guest, change the owner or replace the agent's runtime while its console state or profile lookup is pending. The old synchronization must stop before another configuration or role write.
- **Cause:** synchronization retained identities and runtime/provider context captured before asynchronous reads, and its cache did not fully distinguish host/provider changes.
- **Fix:** revalidate lifecycle, owner, provider and removed identities across waits and before subsequent mutations. Additive changes may complete a safe older pass and queue the newer synchronization.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/console/consoleAccess.ts` — `ConsoleAccess`

### Attaching a file in an agent's console fails at once (415)
- **Check:** the browser's network tab shows a `POST …/console-ui/api/chat/media/outgoing` answered `415 Unsupported Media Type` by Hatchabot (not by the agent's gateway).
- **Cause:** the body was `multipart/form-data`, which Hatchabot's server refused before the console proxy saw it.
- **Fix:** upgrade. The proxy takes any body type; every other route keeps its 415.
- **Fixed in:** `v2.165.0`
- **Code:** `src/api/httpPolicy.ts` — the `'*'` content type parser for the console's `/v1/agents/:id/console-ui/` routes; `src/api/console/consoleRoutes.ts` — the `/v1/agents/:id/console-ui/*` route

### A web-chat guest could open owner-only parts of an agent's console (session history, downloads, metrics)
- **Check:** the service log has `console.guest_refused` lines for paths with `\`, `%5c` or a leading `//` after the upgrade; before it, the same requests answered 200. A guest's ordinary chat is unaffected.
- **Cause:** the console proxy judged a guest's path split on `/`, but the agent's gateway reads it with `new URL()`, which takes `\` (or `%5c`) for `/`, drops tabs and newlines, resolves `..`, and reads a leading `//` as a host name. A path like `/assets/x\..\..\sessions/…/history` passed as a static file and reached an operator-only endpoint with the guest's read + write scopes.
- **Fix:** upgrade. The proxy refuses any guest path the gateway would read differently from how it was judged, and forwards only the judged path.
- **Fixed in:** `v2.164.2`
- **Code:** `src/api/console/consoleProxy.ts` — `guestHttpPath`, `guestHttpAllowed`; `src/api/console/consoleRoutes.ts` — the `/v1/agents/:id/console-ui/*` route

### An agent's timeline is full of "guest refused" lines with odd method names
- **Check:** the agent's timeline has many `console.guest_refused` entries from one guest, each naming a different method, and older setup lines are gone.
- **Cause:** each refused method name was recorded once a day, and the guest chooses the names, so made-up names could push the 200-line history out.
- **Fix:** upgrade. Each guest now gets ten names a day per agent, and anything past that is one "(other methods)" line. If someone is doing this on purpose, take away that person's web chat.
- **Fixed in:** `v2.164.2`
- **Code:** `src/api/console/guestConsoleLog.ts` — `GuestConsoleLog`, `refusal`

### A guest whose web chat was turned off got one more answer
- **Check:** web chat was turned off for a guest (or they were removed) while the agent was asleep and their message was waking it; that message was still answered.
- **Cause:** web chat was checked before the wake, which takes seconds, and not again before the message was sent.
- **Fix:** none needed; later messages are refused. Since the fix, it is checked again after the wake, and the message is refused (403).
- **Fixed in:** `v2.164.2`
- **Code:** `src/api/chat/webChat.ts` — `/v1/agents/:id/chat`

### A delivered web-chat message is offered for resend when a runner's clock differs
- **Check:** a send times out or loses its reply, then reopening the chat says the message may not have arrived even though the runner recorded it. The runner's clock differs from the browser or server, or the message is older than the displayed history.
- **Cause:** delivery inference compared text counts and timestamps across machines and only the visible history.
- **Fix:** use a build with this fix. New messages carry a unique receipt marker and use it for gateway idempotency. History checks pending markers before trimming the display; an incomplete read can prove receipt but cannot prove absence. Legacy messages retain the older fallback.
- **Fixed in:** `v2.185.1` (HB-0643).
- **Code:** `web/app/sheet.js` — `webChatMessageId`, `webChatOfferUnsure`, `openWebChatPanel`; `src/orchestrator/conversation/webChat.ts` — `webChatPrefix`, `historyScript`, `webChatHistory`; `src/api/chat/webChat.ts` — `registerWebChatRoutes`

### A closed console reopens, or a late approval reloads another agent
- **Check:** Press Escape while a console is opening, or switch consoles while a manual or automatic approval is waiting.
- **Cause:** Pending opens ignored native close while opening; approval completions used the current global frame instead of their originating frame.
- **Fix:** Cancel pending opens on native close and bind approvals to their original agent, frame, request and session.
- **Fixed in:** `v2.186.0` (HB-0732); live voice/browser acceptance remains required where applicable.
- **Code:** `web/index.html`

### A revoked or replaced console receives a delayed connection or private reply
- **Check:** Remove guest access, change ownership/runtime, sign out or cancel a voice offer while the proxy is waiting.
- **Cause:** HTTP and socket handshakes retained earlier permissions across readiness and gateway waits; private stateless logout did not retire all pending access, and client cancellation did not cancel the upstream offer.
- **Fix:** Revalidate permissions and runtime before forwarding and delivery, track pending browser sessions through logout, close obsolete sockets, propagate cancellation and handle truncated upstream responses.
- **Fixed in:** `v2.186.0` (HB-0734); live voice/browser acceptance remains required where applicable.
- **Code:** `src/api/console/consoleRoutes.ts` — `consoleSessionWatch`; `src/orchestrator/console/consoleGate.ts` — `consoleStillCurrent`, `pendingSession`, `signedOut`, `revalidateConsoleSockets`; `src/orchestrator/console/consoleSockets.ts`

### Browser device approval runs after its owner or runtime changes
- **Check:** Approve a new console browser while its pending-device read is delayed, then change the agent owner, runtime or lifecycle.
- **Cause:** The approval loop kept the original owner/runtime snapshot after waiting.
- **Fix:** Recheck ownership, runtime, session and lifecycle before approving devices and before reporting success.
- **Fixed in:** `v2.186.0` (HB-0735); live voice/browser acceptance remains required where applicable.
- **Code:** `src/api/routes.ts`

### A long web chat is slow, or fails with "history read failed"
- **Symptom:** opening a long web chat is slow or fails, the log says "web chat history read failed"; or Export or Recover context fails with "Couldn't recover the history"; the agent's container hits its memory limit.
- **Check:** the history is long (many tool calls), and the container's memory peaks when it is opened.
- **Cause:** the whole history was loaded into memory at once to show the last messages.
- **Fix:** upgrade.
- **Fixed in:** `v2.191.0` (HB-0897, HB-0969).
- **Code:** `src/orchestrator/conversation/webChat.ts` — `HISTORY_SCRIPT`; `src/orchestrator/memory/transcript.ts` — `RENDER_SCRIPT`

### A guest's Chat opens the wrong agent
- **Symptom:** a guest presses Chat on one agent, then another, and the first agent's chat opens; a message typed there goes to the wrong agent.
- **Check:** two Chat presses in quick succession, the first agent slower to answer.
- **Cause:** each press opened its chat when its access read came back, with no check it was still the latest.
- **Fix:** close the chat and press Chat again; after upgrading the last pick opens.
- **Fixed in:** `v2.191.0` (HB-0991).
- **Code:** `web/app/sheet.js` — `openWebChat`

### The console shows "Approve this browser", but there is nothing to approve
- **Symptom:** the console shows "Approve this browser", but there is nothing to approve.
- **Check:** the agent's volume has both `~/.openclaw/devices/pending.json` (often `{}`) and `~/.openclaw/state/openclaw.sqlite`.
- **Cause:** the old file from OpenClaw 2026.7 hid the database's requests.
- **Fix:** upgrade; deleting the leftover pending.json also works.
- **Fixed in:** `v2.191.0` (HB-0935).
- **Code:** `src/orchestrator/console/pairing.ts` — `pendingPairingShell`

### The console shows "pairing required" with no Approve button
- **Symptom:** OpenClaw's pairing screen in an agent's console, with no Approve button.
- **Check:** it is the first open in this browser, and the console was slow to connect.
- **Cause:** the console asked to pair after the approval watch had ended.
- **Fix:** before upgrading, close the console and open it again. After upgrading, press Approve.
- **Fixed in:** `v2.191.0` (HB-1135).
- **Code:** `web/app/console.js` — `autoApproveConsole`

### One of two pictures the agent sent in a row is missing from the web chat
- **Symptom:** after reopening 💬 Chat, one of two pictures the agent sent seconds apart is gone.
- **Check:** the two picture-only replies are less than a minute apart.
- **Cause:** both read as "[image]", and the same text within a minute was taken as OpenClaw's delivery copy.
- **Fix:** upgrade.
- **Fixed in:** `v2.191.0` (HB-0912).
- **Code:** `src/orchestrator/conversation/webChat.ts` — `HISTORY_SCRIPT`

### A long web chat is slow to open, or its history download runs out of memory
- **Symptom:** 💬 Chat is slow to open on a long conversation, or says "Couldn't read your conversation just now — try again." (the service log says "web chat history read failed", sometimes "JavaScript heap out of memory"); Download history or Recover context on a long history is slow or fails with "chat history unreadable …".
- **Check:** the conversation, or the agent's whole history, is months long.
- **Cause:** the reader went through all of the history to show the newest 100, and the export held all of the chat's text before cutting it.
- **Fix:** upgrade; before that, try again while the agent is idle.
- **Fixed in:** `v2.191.0` (HB-1172).
- **Code:** `src/orchestrator/conversation/webChat.ts` — `HISTORY_SCRIPT`; `src/orchestrator/memory/transcript.ts` — `RENDER_SCRIPT`

### The console stays on OpenClaw's pairing screen after Hatchabot approved it
- **Symptom:** the console stays on OpenClaw's "pairing required" screen after Hatchabot approved it, or reloads after "Approved — reconnecting." and stays there with no Approve button; with the console open in two tabs, one says it failed though it works. After upgrading it may say "OpenClaw did not approve this browser. Try again in a moment; if it keeps failing, rebuild the agent (its timeline has what OpenClaw said).", "Could not read which browsers are waiting for approval: OpenClaw did not answer. Try again in a moment; if it keeps failing, rebuild the agent.", or "Approved one of the 2 browsers waiting — if this one still asks, press Approve again."
- **Check:** the agent's timeline reads "a console device could not be approved: <OpenClaw's error>", "N console devices could not be approved: …" or "console device approved; N more could not be approved: …".
- **Cause:** `openclaw devices approve` failed for this browser's request (perhaps while another was approved), another approval took it first, or the waiting requests could not be read; the page took any approval, or an unreadable list, for this browser's.
- **Fix:** before upgrading, close and reopen the console and press Approve; if it keeps failing, rebuild the agent. After upgrading the failure is said, and the button comes back on its own while this browser is still unpaired.
- **Fixed in:** `v2.191.0` (HB-1134); `v2.205.0` (HB-1840) also covers a thrown device-list error. Both the look for waiting browsers and the Approve button say the list could not be read. Activity and the service journal mask credentials from the agent’s vault before recording the last line. An incomplete reply or an unavailable vault gives a fixed diagnostic.
- **Code:** `src/api/console/consoleRoutes.ts` — `'/v1/agents/:id/console/approve'`, `pendingConsoleRequests`; `web/app/console.js` — `autoApproveConsole`, `approveConsoleBrowser`, `consolePairingWatch`, `consoleNothingWaiting`

### A console opens on "pairing required" with no Approve button
- **Symptom:** an agent's console opens on OpenClaw's "pairing required" screen, with no Approve button and no "Connecting this browser…".
- **Check:** the browser's site storage has `hb-console-ok:<agent id>` = 1.
- **Cause:** the browser was remembered as approved after about 3 s whether or not anything was approved (a slow first load).
- **Fix:** before upgrading, clear that key (or the site's data) and open the console again. After upgrading it is remembered only once approved or connected.
- **Fixed in:** `v2.191.0` (HB-1278).
- **Code:** `web/app/console.js` — `autoApproveConsole`, `consoleConnected`

### Web chat: one or two of the newest messages are missing, though the agent's console has them
- **Symptom:** 💬 Chat (yours, or a guest's) leaves out a recent message or two: a question and its answer that the agent's console shows, between messages the chat does show.
- **Check:** in the agent's transcript, just after the missing messages, comes an event stamped over an hour earlier than those around it: a tool's output, or a message recorded again with the time it first had. The machine's clock may also have stepped back a little there.
- **Cause:** the web chat reads each conversation newest first and stops once nothing older can show. The first event over an hour older than the oldest of the newest 100 ended the read, whatever it was, so the newer messages behind it were never read.
- **Fix:** nothing is lost: the console has them. After upgrading, only messages with a time say where a conversation ends, and only three of them in a row: tool output stamped far back, and one or two messages far out of place, are read past. Three cases still end the read before a message that should show, as they did before: a clock that stepped back by over an hour, with three messages or more in the hour after the step; a message stamped far ahead of those around it, deep in the conversation; and a message recorded again with a later time whose first copy is further back than the read goes.
- **Fixed in:** `v2.193.0` (HB-1358).
- **Code:** `src/orchestrator/conversation/webChat.ts` — `HISTORY_SCRIPT` (`take`, `BEHIND`)

### Web chat: "Couldn't read your conversation just now — try again." every time, and the log says "Invalid time value"
- **Symptom:** on OpenClaw 2026.7, 💬 Chat never opens a conversation: it says "Couldn't read your conversation just now — try again." however often you try, and the service log has "web chat history read failed" with "Invalid time value". On 2026.9 the chat opens, but a message can be missing (in an archived part of the conversation, the messages before it there too) and a delivery is never confirmed.
- **Check:** a line of the conversation's file has a `timestamp` that is a number too large (or too far below zero) to be a date.
- **Cause:** the reader turned a number into a time without checking it was one, and that threw: on 2026.7 the whole read failed; on 2026.9 the message was left out (in an archive, the rest of that archive with it), and the read counted as incomplete.
- **Fix:** before upgrading, the agent's console still shows the conversation. After upgrading, the chat opens. Such a message has no time: it is put first, as the oldest, so in a chat of over 100 messages it is not among the newest 100 the chat shows.
- **Fixed in:** `v2.193.0` (HB-1367).
- **Code:** `src/orchestrator/conversation/webChat.ts` — `HISTORY_SCRIPT` (`take`)

### Web chat: slow to open, or "Couldn't read your conversation just now", for an agent that posts scheduled notices
- **Symptom:** 💬 Chat with an agent that sends notices on a schedule (a reminder, a digest) is slow to open, or says "Couldn't read your conversation just now — try again." (the service log has "web chat history read failed"), though the chat is not long by what it shows.
- **Check:** the newest messages in the agent's console are all the agent's own, and your last message to it is far back (weeks, or many notices ago).
- **Cause:** the agent's replies are held as a run until the reply before them is read, to drop a delivered copy, and while a run was held the reader did not stop: it went back through every notice to your last message, though none of them could show.
- **Fix:** before upgrading, sending the agent a message puts your last message at the end, and the next opens are quick again. After upgrading, a run is decided at a gap of two minutes, so the read stops an hour past the newest it shows, as for any other chat. Replies in the same words less than two minutes apart are still one run, and are read back to where they began.
- **Fixed in:** `v2.193.0` (HB-1359).
- **Code:** `src/orchestrator/conversation/webChat.ts` — `HISTORY_SCRIPT` (`take`, `settle`)

### The console says “Hatchabot cannot show this console”

- **Symptom:** Opening the full console shows this message, including when the agent is running on a runner.
- **Check:** Reopen the console. If the message persists, have the machine owner check that the exact runtime image is available on the agent's machine and that a runner is online. On the Hatchabot machine, check existing writable shares against the configured database directory, the directory containing the resolved SQLite file, and the console image cache. Include shares above or inside those directories.
- **Cause:** Hatchabot could not verify the console files for that image, or found a writable agent mount over its data or console folder.
- **Fix:** Remove any such share and rebuild the agent that mounted it. Restore the exact runtime image on the agent’s machine, or rebuild the agent with a supported image that includes the console and its asset manifest. If the saved copy is damaged, stop Hatchabot and remove that image's directory under `console-images` beside the database. Start Hatchabot and reopen the console to create a fresh copy.
- **Fixed in:** — (the message is new in `v2.204.0`, HB-0007).
- **Code:** `src/api/console/consoleRoutes.ts` — `registerConsoleRoutes`; `src/orchestrator/console/controlUiCopies.ts` — `ControlUiCopies`.

### After upgrading, the browser shows the previous console or asks you to reopen Hatchabot

- **Check:** Open the console from the Hatchabot home screen. An old bookmark might still show a cached page. Hatchabot may ask you to close all its tabs and app windows.
- **Cause:** The browser kept an older console page or service worker.
- **Fix:** Close every tab and installed app window for this Hatchabot address. Open the Hatchabot home address in a fresh tab, launch the console there and update the bookmark. If the home page itself still shows old content, use the browser's developer tools for that site. Under **Application → Service Workers**, unregister entries whose script address is under an agent’s old `/ui/` path. Under **Cache Storage**, delete old `openclaw-control-…` caches. Close all Hatchabot tabs and app windows again before reopening the home address. If you cannot identify the worker, clear site data for that address in browser settings. Clearing site data signs you out and removes local drafts and preferences.
- **Fixed in:** — (manual recovery for the upgrade to `v2.204.0`, HB-0007).
- **Code:** `web/app/console-workers.js` — `consoleWorkerProblem`; `web/app/console.js` — `openGateway`, `openGuestConsole`.

### A guest's pinned conversations disappear from the sidebar after upgrading

- **Check:** Open the conversation list in the guest chat. Previously pinned conversations still appear there.
- **Cause:** The browser stores sidebar pins under the console address, which changed in this upgrade.
- **Fix:** Open each conversation you want to keep in the sidebar and use its pin action again on this browser.
- **Fixed in:** — (manual recovery for the upgrade to `v2.204.0`, HB-0007). Re-pin once per browser and console.
- **Code:** `src/api/console/consoleProxy.ts` — `GUEST_VIEW_SCRIPT`.

### Reloading a plugin’s settings opens a plain or unavailable page

- **Check:** Open the plugin’s settings in the owner console and reload. The address ends in the plugin name with an encoded dot.
- **Cause:** Hatchabot previously read the last part of a dotted plugin name as a file extension.
- **Fix:** Upgrade Hatchabot and reopen the plugin’s settings.
- **Fixed in:** `v2.204.0` (HB-0007).
- **Code:** `src/api/console/controlUiDocument.ts` — `consoleImageFile`.

### The console says “Hatchabot could not read the console settings”

- **Symptom:** The message appears when opening the full console.
- **Check:** Reopen the console after a few seconds. Check that the agent and its machine are running if the message persists.
- **Cause:** Hatchabot could not read valid settings from the agent in time.
- **Fix:** Wait for the gateway to finish starting, then reopen the console. If it keeps happening, have the owner check the gateway status and logs on the agent’s machine.
- **Fixed in:** — (the message is new in `v2.204.0`, HB-0007).
- **Code:** `src/api/console/consoleRelay.ts` — `readConsoleSettings`; `src/api/console/consoleRoutes.ts` — `registerConsoleRoutes`.

### After an agent was imported again from its own copy, the people who chatted with it on the web no longer can

- **Symptom:** an agent was deleted and its download (or kept copy) imported on the same Hatchabot. Sharing → Members lists everyone, but those who chatted with it on the web are listed without **web chat**, and the agent on their home screen has no **Chat** button.
- **Check:** the import was on the Hatchabot the copy was made on, and the people sign in there.
- **Cause:** the copy says who has web chat; the import did not read it.
- **Fix:** give each of them web chat again (Sharing → Members, **Allow web chat…**). After upgrading, an import on the Hatchabot the copy was made on gives it back to those who had it, older copies included. On another Hatchabot nobody gets it by an import: web chat goes with an account there, so share the agent with them there.
- **Fixed in:** `v2.212.0` (HB-2186).
- **Code:** `src/orchestrator/transfer/transfer.ts` — `importAgent`

### A web chat invite was used, but the member still cannot chat

- **Symptom:** the join page reported success, but the person's seat has web chat turned off or is no longer active.
- **Check:** check the seat in Sharing → Members and confirm that an independent SQLite writer revoked it while the person was redeeming the invite.
- **Cause:** redemption read the seat before taking SQLite's write lock. Another process could revoke it between that read and the web chat update, leaving the invite spent without granting access.
- **Fix:** if the person should still have access, give them a fresh web chat invite. The fix puts the seat check, invite claim and seat update in the same write transaction.
- **Fixed in:** `v2.204.0` (HB-1660).
- **Code:** `src/orchestrator/members/invite.ts` — `redeemInvite`

### Console asset requests or CLI requests take unusually long to process

- **Symptom:** Hatchabot briefly slows down while handling a request with an unusually long header.
- **Check:** In a CPU profile from the slow request, look for time spent matching a regular expression in either parser listed below. For CLI requests, use header lengths when diagnosing the issue and keep credential values private.
- **Cause:** The encoding and bearer parsers could repeatedly scan the same whitespace.
- **Fix:** Upgrade to a release containing HB-1857. It reads each header in linear time.
- **Fixed in:** `v2.207.0` (HB-1857).
- **Code:** `src/api/console/controlUiAsset.ts` — `consoleAssetRepresentation`, `src/api/principal.ts` — `cliTokenFromHeader`.

### Activity shows part of a console identity after a downgrade
- **Check:** Check an import or app rollback recorded while an older release was running.
- **Cause:** Older releases could mark clipped outcomes as safe or replace an outcome while keeping its previous marker.
- **Fix:** Upgrade. Activity and operation details mask historical fragments on read, including rows written after an earlier upgrade.
- **Fixed in:** `v2.209.0` (HB-1858).
- **Code:** `src/store/store.ts` — `operationFromRow`; `src/domain/consoleIdentityShape.ts` — `redactStoredEventDetail`

### The console closes when the gateway selects the window size the client offered

- **Check:** Compare the `Sec-WebSocket-Extensions` headers. For example, the client offers `server_max_window_bits="1\2"` and the gateway selects `server_max_window_bits=12`.
- **Cause:** The console checked the digits before decoding the quoted value, so it refused a matching selection.
- **Fix:** Use plain digits in the client offer, or upgrade to the release containing HB-1859. The fixed parser accepts escaped digits in either offered window limit. Use only spaces or tabs around parameters and plain digits in the gateway selection.
- **Fixed in:** `v2.210.0` (HB-1859).
- **Code:** `src/api/console/consoleHandshake.ts` — `deflateParameters`, `validConsoleHandshake`.

### A console opened as Hatchabot stopped connected, then closed, and the stop took its whole ten seconds

- **Symptom:** an OpenClaw console or a guest's chat opened just as Hatchabot restarted connects for a moment and then closes; the service log shows `shutdown deadline reached` (service `drain`) for that stop. Or a console page, its settings or a voice offer asked at that moment reached the agent's gateway after the stop had begun.
- **Check:** the console was opened during the stop, while its agent was waking or its gateway getting ready.
- **Cause:** a stop closed the consoles open, but not one still being let in. When its wait ended it went on: it brought the gateway's list of people in step (a write in the container) and opened its gateway connection, and a guest's started its time to connect and the guests' sweep again, after the stop had ended them; its socket then held the stop to its deadline. A console request over HTTP in the same wait asked the gateway after the stop too.
- **Fix:** upgrade. The stop now ends the consoles still being let in with those open, the browser's side and the request to the gateway both; getting the gateway ready stops at its next step, writing nothing; a console request still being prepared is answered 503 "Hatchabot is stopping. Try again in a moment." without asking the gateway, and one the gateway is already answering finishes. The browser opens the console again once Hatchabot is back. The same clean-up now closes the request to the gateway when the browser leaves while the gateway has not answered (HB-1995). On an older release, nothing is lost: open the console again after the restart.
- **Fixed in:** `v2.211.0` (HB-1698).
- **Code:** `src/orchestrator/console/consoleGate.ts` — `pendingSession`, `createConsoleGate`; `src/orchestrator/console/consoleAccess.ts` — `ensureReady`; `src/api/console/consoleRoutes.ts` — `consoleSessionWatch`, `registerConsoleRoutes`.

### Hatchabot stops answering everyone while one agent's console is open

- **Symptom:** the whole app stops answering, for every person and agent, for seconds or for good, from the moment a page of one agent's console is opened; Hatchabot's own process uses a full CPU core.
- **Check:** the version is v2.211.0 or older; stopping that agent does not end it, restarting Hatchabot does, until its console is opened again.
- **Cause:** the console relay checked the gateway's `Content-Type` with a pattern whose time doubled with each empty parameter (`; ; ;`). No OpenClaw gateway sends such a header by itself: something in the agent's container wrote it.
- **Fix:** upgrade. Until then leave that agent stopped, and look at what it installed or was told to run.
- **Fixed in:** `v2.211.1` (HB-2090).
- **Code:** `src/api/console/consoleRelay.ts` — `parseType`, `consoleRelayType`.

### The chat in the app shows a stretch of the conversation twice (and so does what "Recover context" saves)

- **Symptom:** the same questions and answers appear a second time, all with one time of day.
- **Check:** the agent's log says `[session-recovery] stripped thinking blocks after provider rejected replay: repaired=…` at that time.
- **Cause:** OpenClaw 2026.9 wrote the conversation again, a copy of every entry under a new id, because the source refused the agent's earlier thinking. The app knew a message by its entry's id only.
- **Fix:** upgrade: each message is shown once, at the time it was said. Nothing in the conversation itself was lost or doubled for the agent. A file "Recover context" saved before the upgrade keeps its repeats: recover again.
- **Fixed in:** `v2.212.0` (HB-2171).
- **Code:** `src/openclaw/messageKey.ts` — `messageKey`; `src/orchestrator/conversation/webChat.ts` — `HISTORY_SCRIPT`; `src/orchestrator/memory/transcript.ts` — `RENDER_SCRIPT`
