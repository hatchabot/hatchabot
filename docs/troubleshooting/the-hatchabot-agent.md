# Troubleshooting: The Hatchabot agent

Covers: the Hatchabot agent (the manager): its tools, search_source and check_known_problem, and Report a problem.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## The Hatchabot agent

### The Hatchabot agent shows 🔒 "its safety settings were changed (its whole tools block was removed)"
- **Check:** its card or Alerts says so, and its OpenClaw config (`openclaw.json` in its volume) has no `tools` section.
- **Cause:** someone removed the management agent's whole `tools` section, which holds every restriction on what it may run. Before the fix this went unflagged: the config read fell back to OpenClaw's CLI, which fails on a missing section, and a failed read is taken as a passing glitch (HB-0242). Its access to Hatchabot is paused until it is rebuilt.
- **Fix:** Rebuild the Hatchabot agent: the rebuild writes its restrictions back and clears the flag.
- **Fixed in:** `v2.175.0`
- **Code:** `src/ops/opsDrift.ts` — `LOCKDOWN_READ`, `lockdownProblem`, `checkOpsDrift`

### The Hatchabot agent reports "LLM request failed: network connection error" right after it starts
- **Check:** the server log shows `ops.peer_refused` for its own doorman; common on Docker Desktop (Mac).
- **Cause:** its tools and AI pass through its doorman, and the door refused the doorman's address (Docker Desktop forwards from another address; a rebuilt doorman got a new one).
- **Fix:** upgrade, then rebuild the Hatchabot agent.
- **Fixed in:** `v2.21.0`
- **Code:** `src/ops/opsServer.ts` — `ops.peer_refused`; `src/providers/doorman.ts` — `doormanRoutes`

### The server log shows `ops.peer_unread`
- **Check:** look at the `peer` and the time on each line. The door looks for its doormen when an unsigned connection reaches it and no recent look named that address. That happens for the first such connection after a start (which can come long after the start), again once an address was last confirmed more than 15 s ago (it then waits for the look as long as Docker may take to answer, 6 s at most, and is told to try again only when the look could not read every manager), and for an address no look has named. One or two lines for an address, then its connections working within a few seconds (no more lines for it, no `ops.peer_refused`), is a single retry. Lines that keep coming for the same address, with `ops.doorman_lookup_failed` (its `why` says what failed) or `ops.doorman_refresh_failed` beside them, mean the look keeps failing.
- **Cause:** the door judges an unsigned connection by its address only on a look for the doormen that has ended and is recent. While the look under way has not ended (a connection from an address no look named waits for it at most a second; one the last look named, at most 6 s), or while a manager's doormen cannot be read and no look named the address, the connection is answered "try again" (503, `Retry-After: 1`) before any key is looked at (HB-1641). A doorman that signs its connections (every manager built since v2.88.0) is never judged by its address.
- **Fix:** a single retry needs nothing. When it persists, the `why` on `ops.doorman_lookup_failed` says where: `host` (the database could not read the machine's row) or `read` (Docker did not answer the doorman's read, or said it could not: before the fix such a doorman was refused, `ops.peer_refused`, while Docker was down): check that Docker and the disk are well (`hatchabot doctor`); `runtime`: the runner the manager is on does not answer; `time`: Docker took longer than 5 s to answer. `ops.doorman_refresh_failed`: the list of managers could not be read (a full disk, or a second Hatchabot on the same data folder). Rebuilding a manager built before v2.88.0 makes its doorman sign its connections, so it no longer depends on the look.
- **Fixed in:** `v2.211.0` (HB-1641; a doorman named before waits for a slow look, and a doorman read Docker could not make is unread rather than empty, HB-1980).
- **Code:** `src/orchestrator/ops/doormen.ts` — `createDoormen`, `readManager`, `DOORMEN_KNOWN_WAIT_MS`; `src/providers/dockerOpsJails.ts` — `doormanAddresses`; `src/ops/opsServer.ts` — `OpsPeerUnread`, `ops.peer_unread`

### After the machine's clock was set back, a manager built before v2.88.0 loses its AI for as long as the clock went back
- **Symptom:** the server log shows `ops.peer_refused` for a manager's doorman, and that manager gets no answers from its AI, after the machine's clock was set back (a time server's correction, a clock put right by hand) and its doorman came back on another address (Docker restarted it). It works again once the clock has caught up with where it was. Rarely, the other way: after the machine woke from sleep, another container that Docker gave the doorman's old address was let in at the door for a moment.
- **Check:** the system log shows the clock stepped back (a `systemd-timesyncd` or `chronyd` line, say) shortly before the first `ops.peer_refused`, and the manager was built before v2.88.0 and never rebuilt (only such a doorman knocks without signing, and is judged by its address).
- **Cause:** the door timed its looks for the doormen by the wall clock: set back, the last look stayed "recent" and no new one was started until the clock caught up, so the doorman's new address was never looked at. A monotonic clock alone would not do either: on Linux it stops while the machine sleeps, so a look from before a suspend would still seem recent after it.
- **Fix:** rebuild the manager: its doorman then signs its connections and is never judged by its address. After upgrading a look is recent only while both the monotonic clock and the wall clock say so, counted from when the look started; a wall clock set back past a look makes it old.
- **Fixed in:** `v2.211.0` (HB-1980).
- **Code:** `src/orchestrator/ops/doormen.ts` — `createDoormen`; `test/doormen.test.ts`

### Hatchabot restarted when its database was busy while a management agent was connected
- **Check:** the service log shows an uncaught error raised in `src/ops/opsServer.ts` (a doorman's key or a manager's proxy key being checked) just before the restart, at a time the database was locked or the disk full.
- **Cause:** the management agents' door checked a key against the store inside a socket's callback, so a store that threw ended the process for the whole household (HB-1641 review).
- **Fix:** upgrade. The door now refuses only that connection: a doorman's is closed and it dials again, and a tunnel is answered 503 with `Retry-After: 1` and logged as `ops.key_check_failed`; the next connection is served once the store answers.
- **Fixed in:** `v2.211.0` (HB-1641).
- **Code:** `src/ops/opsServer.ts` — `withDoormanPreamble`, `authorizeAndOpen`, `ops.key_check_failed`

### "Your Hatchabot agent did not answer: …"
- **Check:** the reason after the colon: it is mid-turn already, the AI source is rate-limited, or the turn ran long.
- **Cause:** the agent's own turn failed or is busy.
- **Fix:** wait for its current turn; if the source is limited, see "Several agents on one AI source stop answering".
- **Fixed in:** `v2.15.3`
- **Code:** `src/api/ops/opsAgentRoutes.ts` — `Your Hatchabot agent did not answer`

### "The Hatchabot agent can't use a local model"
- **Check:** the source chosen for it is a local model.
- **Cause:** by design: its locked-down network reaches only internet AI services.
- **Fix:** pick a Claude, OpenAI or Gemini source for it.
- **Fixed in:** —
- **Code:** `src/orchestrator/ops/hatchabotAgent.ts` — `OPS_NO_LOCAL`; `src/orchestrator/lifecycle/agentEdits.ts` — `OPS_NO_LOCAL`

### The Hatchabot agent says ✅ for a rebuild or an archive that did not happen
- **Check:** the confirmed card in its chat shows ✅, but the agent's page (or `hbt ops`) shows that operation failed or rolled back, or the rebuild was still running when ✅ appeared.
- **Cause:** a confirmed rebuild was reported done as soon as it was accepted, and a long change (archive, move, restore) that ended failed was shown as ✅ with the failure text under it.
- **Fix:** upgrade. Since v2.160.0 the card follows the operation to its end and says "⚠ Failed — …" with the reason when it did not happen; check the agent's page and retry from there.
- **Fixed in:** `v2.160.0`
- **Code:** `src/mgmt/broker.ts` — `followOperation`, `#rebuild`

### The Hatchabot agent's class card named one model (or source, image, memory cap), and the agent got another
- **Check:** the confirmed "🏷 Put … in the class …" card and its ✅ name the class's settings from when the card was made; the agent now runs on different ones, and the class was edited (in another tab, or by someone else) between the card and the Confirm.
- **Cause:** before v2.168.0 the card showed the class's settings but sent only the class's id, so Confirm applied whatever the class said by then.
- **Fix:** upgrade: the card sends the settings it showed, and a class changed since is refused ("The class … changed after this was shown: it now has …. Nothing was changed"); ask the Hatchabot agent again for a card with the class as it is. On an older version, check the class before confirming, or assign it on the agent's page.
- **Fixed in:** `v2.168.0`
- **Code:** `src/mgmt/restTools.ts` — `set_class`; `src/api/agents/classRoutes.ts` — `'/v1/agents/:id/class'`

### The Hatchabot agent answers from only part of a log, a list or a file, or a change it proposed took the end off an agent's AGENTS.md
- **Check:** ask it for 200 lines of a busy agent's log and for the newest line: it names an older one than the agent's own Logs show. A file that lost its end is whole in the agent's newest `pre-edit` snapshot, taken as the change was confirmed.
- **Cause:** each answer of its tools was cut after 12,000 characters, and nothing said so: a log lost its newest lines, a list its last rows, and a file of over about 11,000 characters its end. A change of SOUL.md or AGENTS.md replaces the whole file, so one written from such an answer took that end out of it.
- **Fix:** upgrade. Then, if a file lost its end, restore that snapshot (it puts MEMORY.md back too) and ask for the change again. An answer too long to give whole now keeps a log's newest lines, or whole rows from the start, and says how much of it is there. SOUL.md and AGENTS.md are given whole up to 24,000 characters; a longer one is not replaced from there but in the app, in the agent's settings under Personality.
- **Fixed in:** `v2.212.0` (HB-2144).
- **Code:** `src/mgmt/answer.ts` — `answerText`, `DEFINITION_CHARS`; `src/mgmt/broker.ts` — `'update_definition'`

### After confirming a change of an agent's instructions, an earlier change of them is gone
- **Check:** the agent's timeline has two saves of SOUL.md or AGENTS.md, the second from a card of the Hatchabot agent's that was filed before the first was made. The file as it was is in the `pre-edit` snapshot taken as the card was confirmed.
- **Cause:** such a card replaces the whole file, and it replaced whatever was there when it was confirmed: of two cards confirmed one after the other only the second's change was left, and an edit made in the app (or by the agent itself) while a card waited was undone.
- **Fix:** upgrade, restore that snapshot (it puts MEMORY.md back too) and ask for the later change again. A card whose file has changed since now says so and changes nothing: ask the Hatchabot agent for it again. A section Hatchabot keeps itself (its peers, its Google accounts, its memory budget) that changed meanwhile does not stop a card, and stays as Hatchabot wrote it, unless the card changes that section too: text added at the end of AGENTS.md stands in the last of them. Such a card is not made for an agent that is stopped, as its file cannot be read: start the agent first.
- **Fixed in:** `v2.212.0` (HB-2145).
- **Code:** `src/mgmt/definitionCard.ts` — `filedFrom`, `filesToWrite`; `src/mgmt/broker.ts` — `'update_definition'`

### A card of the Hatchabot agent's deleted, stopped or ran a scheduled task other than the one it spoke of
- **Check:** the card named the task by its id only, and the words under it are the agent's own ("why"). The same went for the snapshot a card puts back and the member it removes.
- **Cause:** the card gave the id alone, so nobody could tell a wrong one from the card.
- **Fix:** upgrade: a card now has the task's name and when it runs, the snapshot's date and label, the member's name, all three from Hatchabot itself; one that is not there gets no card. A deleted task has to be made again; its words are in the agent's conversation or an earlier backup. A card to run a one-time task also says that it will not come at its time any more: OpenClaw takes that run for its one run.
- **Fixed in:** `v2.212.0` (HB-2146).
- **Code:** `src/mgmt/restTools.ts` — `taskFor`, `'restore_snapshot'`; `src/mgmt/broker.ts` — `'remove_member'`

### The Hatchabot agent's search_source finds nothing for a pattern like "a|b"
- **Check:** the search used a regular expression without `regex: true`.
- **Cause:** since v2.158.3 search_source looks for plain text by default.
- **Fix:** ask again with `regex: true`, or search for plain text.
- **Fixed in:** `v2.158.3`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `searchSource`

### search_source answers "The search took longer than 3 s and was stopped"
- **Check:** the query is a regular expression with nested repeats.
- **Cause:** expression searches run in a worker stopped at the time limit, so the app stays responsive.
- **Fix:** search for plain text, or use a simpler expression.
- **Fixed in:** `v2.158.3`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `searchSource`, `SEARCH_LIMITS`

### search_source answers "Other searches are running: try again in a few seconds." when nothing else is searching
- **Check:** the Hatchabot agent searched again straight after a search had answered, on a busy machine. A search stopped at its time limit, still running, is the other cause, which this fix leaves as it was.
- **Cause:** a search kept its place among the six (two for each caller) until its worker thread had exited, a little after it had answered.
- **Fix:** ask again a few seconds later. Upgrading fixes it: a search gives its place back when it answers.
- **Fixed in:** `v2.191.0`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `searchSource`, `searchesRunning`

### read_source or search_source says "Outside the source." for a path that exists
- **Check:** `ls -l` on the path in the install folder shows a link.
- **Cause:** a link is judged by where it leads; a target outside the readable set, or a dangling link, is refused.
- **Fix:** none needed if it points outside the shipped source; otherwise replace the link with the file.
- **Fixed in:** `v2.158.3`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `sourcePath`, `realInside`

### A problem report shows `<name>` where an agent's or person's name was, even after editing it back
- **Check:** the masked word is one of your agents' names or slugs, a member's name, or a machine's name.
- **Cause:** since v2.158.3 reports mask every private name the app knows, edits included, because the issue is public.
- **Fix:** describe the agent another way ("my recipe agent").
- **Fixed in:** `v2.158.3`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `redactForPublic`

### Report a problem fails with "URI malformed" when the report holds emoji
- **Check:** the title is long or the report is long enough to be cut for the link, and it has emoji or other characters outside the basic plane near the cut.
- **Cause:** the report was cut in the middle of such a character, and the half left behind cannot go in a link.
- **Fix:** upgrade: cuts now fall between characters. On an older version, shorten the title or remove the emoji near its end.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `buildReport`, `issueUrl`

### Report a problem shows a different draft from the one you clicked
- **Check:** you clicked one draft, then another before the first had opened.
- **Cause:** whichever draft's load came back last was shown, even when it was the first one clicked; Open on GitHub and Discard then acted on it.
- **Fix:** upgrade: only the draft clicked last is shown. Check the title before filing.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/start.js` — `reportShow`; `web/app/core.js` — `latest`

### A discarded report draft comes back in the Drafts list
- **Check:** the draft reappears when Report a problem is opened again.
- **Cause:** a discard the server did not carry out (it was busy, or the connection dropped) was shown as done.
- **Fix:** upgrade: a failed discard says "The draft was not discarded" and keeps it open. Press Discard again.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/start.js` — `reportDiscard`

### A problem report draft still shows a credential, or the start of one
- **Check:** the value is in the draft's Recent failures, Agent log or your own words, and it is one of an agent's settings, its bot token or AI key.
- **Cause:** a report not about one agent knew only this server's own credential settings, though its Recent failures come from every agent you can see. And a setting written `password=$…` (a value starting with `$`) or `password = …` (spaces, no quotes) was not recognised as a credential, in reports and in failure messages alike. The start of one: long text was cut to fit before it was masked, and a known value cut in two no longer matched.
- **Fix:** upgrade: every agent whose failures a report carries has its credentials masked, and both forms are masked (`$NAME`, `${name}` and `${{ … }}` stay: they are references); text is masked whole, then cut. Before that, delete the value from the draft before filing.
- **Fixed in:** `v2.162.0`
- **Code:** `src/orchestrator/diagnostics/problemReports.ts` — `reportRedaction`, `reportAgents`; `src/domain/redact.ts` — `redactCredentialFields`, `isReference`, `isCode`; `src/orchestrator/diagnostics/problemReport.ts` — `buildReport`, `boundInput`

### A problem report shows a private IPv6 address (`fd…`, `fe80::…`)
- **Check:** the draft shows an address starting `fc`, `fd` or `fe80`, or `::ffff:` with a private IPv4 address, where a private IPv4 address would show `<private-ip>`.
- **Cause:** reports masked private IPv4 addresses only; a runner reached over IPv6 (a tailnet's `fd7a:…`, say) kept its address.
- **Fix:** upgrade: private, link-local, loopback and mapped private IPv6 addresses show `<private-ip>`. Before that, delete the address from the draft before filing.
- **Fixed in:** `v2.162.0`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `redactForPublic`, `isPrivateV6`

### On a Claude subscription, the Hatchabot agent says it will do something, then nothing happens (no card)
- **Check:** the reply ends with a long JSON object (`{"tool": …}`), shown as text, and no confirmation card appears; the AI source behind the Hatchabot agent is a setup-token or machine login (Settings → AI).
- **Cause:** on a subscription the model is reached through the Claude CLI, which answers in text; a tool call after a sentence was looked for among only the last 20 opening braces, so a call with many nested objects (a schedule, a list of rows) was never found and was shown as prose.
- **Fix:** upgrade. The call is found by matching its braces, however deep it nests.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/ops/cliChatModel.ts` — `parseToolAfterProse`, `closingBrace`

### On a Claude subscription, the Hatchabot agent acts as if it had said what you asked
- **Check:** the AI source behind the Hatchabot agent is a setup-token or machine login, and it replies to your request as its own earlier words ("as I said…"), or repeats an action it thinks it proposed.
- **Cause:** when the conversation was turned into the CLI's text prompt, a message of yours stored as content blocks was labelled "You:", the model's own voice.
- **Fix:** upgrade. Each message is labelled by who sent it, in whatever form it is stored.
- **Fixed in:** `v2.160.0`
- **Code:** `src/api/ops/cliChatModel.ts` — `renderConversation`

### The Hatchabot agent quotes a web page that is not the search result it named
- **Check:** after many searches in one session (more than 60 results in all), the agent opens result N and reports a page about something else.
- **Cause:** only the latest 60 results are kept, and dropping the oldest renumbered the rest, so a number given out earlier pointed at a different page.
- **Fix:** upgrade. A result keeps its number for good; once it is too old to open, `read_result` says "Result N has expired … Search again."
- **Fixed in:** `v2.160.0`
- **Code:** `src/ops/opsWeb.ts` — `makeOpsWeb`

### A change waited for confirmation, but no Telegram message came
- **Check:** the service log has `ops.push` with `ok: false` and an error like "message is too long", for a change with a long summary.
- **Cause:** the headline and the detail were each cut at 3,500 characters, so together (with the link) they could pass Telegram's 4,096-character limit and the message was refused.
- **Fix:** upgrade. The whole message is kept under the limit: the link to confirm is never cut, the detail is shortened first.
- **Fixed in:** `v2.160.0`
- **Code:** `src/ops/push.ts` — `pushText`

### The Hatchabot agent never said how a change or build ended after it moved or was rebuilt
- **Check:** the change shows as done on the home screen, but the agent's conversation has no "[Hatchabot note …]" for it; the service log has `ops.note` with `ok: false` for that time, and the agent had just moved, been rebuilt or been made again.
- **Cause:** a note waiting behind another was sent to the agent as it was when the note was queued, on its old machine or container.
- **Fix:** upgrade. Each note looks up the Hatchabot agent when its turn comes; if it is not running then, the note is dropped (`ops.note_dropped`) and the outcome stays on the home screen.
- **Fixed in:** `v2.160.0`
- **Code:** `src/ops/notify.ts` — `createOpsNotifier`

### Asking the Hatchabot agent to "end the image trial" for itself moved it onto the fleet image
- **Check:** the Hatchabot agent's image (its agent page, Image row) is the fleet default after an `end_base_trial` confirm card that named it; Activity shows its image change and rebuild.
- **Cause:** the manager's own image pin is deliberate, and the chat tool refuses to end it — but the web chat and Telegram manager read agents through a client that dropped the "this is the Hatchabot agent" flag, so the refusal never fired.
- **Fix:** upgrade; pin the Hatchabot agent's image back on its agent page if it should stay where it was.
- **Fixed in:** `v2.160.0`
- **Code:** `src/mgmt/apiClient.ts` — `listAgents`; `src/mgmt/broker.ts` — `end_base_trial`

### Asking the Hatchabot agent to switch an agent's AI source by name moved it to a different source of the same name
- **Check:** two of your AI sources (or one of yours and a shared one) have the same name in Settings → AI, and the agent's page shows the other one after the confirmed `set_source` card.
- **Cause:** the tool took the first source with that name, and its card showed only the name, so the two could not be told apart.
- **Fix:** upgrade: a name that more than one source has is refused with their ids, and a card for one of them shows its id. Rename one of the sources, or name it by id. Switch the agent back on its page if it moved.
- **Fixed in:** `v2.168.0`
- **Code:** `src/mgmt/restTools.ts` — `pick`, `cardName`, `set_source`, `set_class`

### The Hatchabot agent said ✅ for a model change, but the agent still answers on its old model
- **Check:** the confirmed `set_model` card shows ✅, the agent's page shows the new model as waiting (not yet on the runtime), and its Setup log has `model.live_set_failed`.
- **Cause:** the tool did not read the answer of the model change, which says whether it reached the running agent, was written to a stopped one, waits for a rebuild, or was refused.
- **Fix:** upgrade: a refused change now reads "⚠ Failed — its runtime did not take …", and the others say how it applies. The change is recorded either way: confirm a `rebuild_agent` card, or ask for the model again when the agent answers. Since `v2.178.0` the receipt also says when its class is still applying a change (whether it leaves the class is decided after), and the memory limits its container kept, a refusal included.
- **Fixed in:** `v2.168.0`
- **Code:** `src/mgmt/apiClient.ts` — `setModel`; `src/api/agents/modelRoutes.ts` — `'/v1/agents/:id/model'`

### The Hatchabot agent said ✅ for saving a conversation to memory, but nothing was saved
- **Check:** the confirmed `checkpoint_memory` card shows ✅, but the agent's memory files did not change, and its AI source was failing then (out of credits, expired, or unreachable); or an archive through the Hatchabot agent says ✅ while the app showed "Archived, but couldn't save the conversation to memory first".
- **Cause:** the save answers "not saved" (or "could not be checked") as a normal answer, and the tool did not read it, nor an archive's warning.
- **Fix:** upgrade: a save that did not happen reads "⚠ Failed — Couldn't save to memory …", one that cannot be vouched for says so, and an archive passes on its warning. Fix the AI source and save again before a reset or an archive.
- **Fixed in:** `v2.168.0`
- **Code:** `src/mgmt/restTools.ts` — `checkpoint_memory`, `archive_agent`; `src/api/chat/memoryRoutes.ts` — `'/v1/agents/:id/checkpoint'`; `src/orchestrator/memory/memoryTurns.ts` — `checkpoint`

### The Hatchabot agent said ✅ for "try again" on a held move, but the agent is still waiting
- **Check:** a confirmed `recover_operation` card shows ✅ with only the choice it made, while the agent's page (or Alerts) still shows the operation held ("… isn't answering") with its choices.
- **Cause:** the recovery answers with the operation as it is now. The tool only followed one still under way, so a recovery that was held again (the other machine still not answering) or that ended failed was dropped and shown as done.
- **Fix:** upgrade: the card now gives the outcome and, when it is held again, the choices waiting for you; one that failed reads "⚠ Failed — …". Choose again when the other machine answers, or put the agent back where it was.
- **Fixed in:** `v2.168.0`
- **Code:** `src/mgmt/broker.ts` — `followOperation`; `src/mgmt/restTools.ts` — `recover_operation`; `src/api/agents/lifecycleRoutes.ts` — `'/v1/operations/:id/recover'`

### A change the Hatchabot agent proposed is gone from Alerts before you answered it
- **Check:** the card was proposed less than a day ago (a card waits that long), more than about fifty other cards were confirmed or cancelled since, and Alerts (or `list_proposals`) no longer shows it; the Hatchabot agent may also have proposed more than its limit of open cards.
- **Cause:** the list held the newest fifty cards of the last day, waiting and answered together, so a busy day's answered cards pushed an older waiting one out, and it no longer counted as open.
- **Fix:** upgrade: every waiting card is listed, and the answered ones are limited on their own. Until then, ask the Hatchabot agent to propose the change again.
- **Fixed in:** `v2.168.0`
- **Code:** `src/store/mgmtCardStore.ts` — `listMgmtProposals`; `src/api/ops/mgmtChat.ts` — `'/v1/proposals'`; `src/orchestrator/ops/mgmtCards.ts` — `OPEN_CARDS_CAP`

### The Hatchabot agent said an agent started, but it was being rebuilt, or the rebuild failed
- **Check:** you confirmed start_agent for a stopped agent that had a change waiting for its start (or needed a rebuild), and it said ✅ at once, while the agent's page showed it rebuilding or failed.
- **Cause:** such a start answers "accepted" and rebuilds in the background; the manager did not follow it, as it does for rebuild_agent.
- **Fix:** upgrade. The manager now follows that rebuild and says how it ended, or why it failed.
- **Fixed in:** `v2.178.0`
- **Code:** `src/mgmt/broker.ts` — `start_agent`, `followOperation`; `src/mgmt/apiClient.ts` — `startAgent`

### The Hatchabot agent said a backup started, but none ran
- **Check:** you confirmed run_backup and it said ✅, but list_backups shows no run and Activity shows the backup failed at once (no backup script, or it could not be started).
- **Cause:** the manager took any answer as started, without reading the run's status.
- **Fix:** upgrade, then look at why it could not start (`hatchabot doctor`). The manager now says "⚠ Failed" with the reason, and for a run under way that list_backups shows when it ends.
- **Fixed in:** `v2.178.0`
- **Code:** `src/mgmt/restTools.ts` — `run_backup`

### A clone made through the Hatchabot agent is missing credentials, data sources or daily notes
- **Check:** you cloned an agent with clone_agent and it said ✅ "Set up and running", but the copy lacks some of the original's Extra credentials, Data sources, or memory files.
- **Cause:** the manager followed the copy's setup and dropped the rest of the answer, which named what was not copied.
- **Fix:** add them to the copy (Data, Advanced → Extra credentials). Since the fix, the manager names each one, as the page does.
- **Fixed in:** `v2.178.0`
- **Code:** `src/mgmt/restTools.ts` — `clone_agent`; `src/mgmt/broker.ts` — `#execMutate`

### The Hatchabot agent prepares a model change that fails on Confirm: "isn't one of this source's models"
- **Check:** the model is not in the agent's AI source's switchable list (Settings → AI), though the vendor offers it; or it is in the list but the agent's card was refused with "isn't offered by this agent's source".
- **Cause:** the manager checked the model against the vendor's catalogue, while Confirm checks the source's own list and the agent's runtime.
- **Fix:** upgrade: the manager checks the change as Confirm will, and says the source's models when it is refused. To use a model the vendor offers, add it to the source's switchable list first.
- **Fixed in:** `v2.178.0`
- **Code:** `src/mgmt/broker.ts` — `set_model`; `src/api/agents/modelRoutes.ts` — `'/v1/agents/:id/model-check'`; `src/orchestrator/lifecycle/modelRuntime.ts` — `modelChoiceProblem`

### A set_class card said ✅, but the agent still answers on its old model, or took a swap allowance the card did not show
- **Check:** the class's model is shown as waiting on the agent's page, or its container has the class's swap allowance (`docker inspect -f '{{.HostConfig.MemorySwap}}' <container>`), after a "Put … in the class" card from the Hatchabot agent was confirmed.
- **Cause:** the receipt left out what the class change said had not taken (a model the runtime refused, memory limits the container kept, a rebuild still owed). The card also did not show the class's swap allowance, so a swap allowance changed after the card was shown still applied.
- **Fix:** upgrade: the receipt says what did not take, the card shows the swap allowance, and a class whose swap allowance changed after the card was shown is refused. For an agent on its old model, Rebuild it or put it in the class again.
- **Fixed in:** `v2.178.0`
- **Code:** `src/mgmt/restTools.ts` — `set_class`; `src/api/agents/classRoutes.ts` — `'/v1/agents/:id/class'`

### A delayed problem-report request replaces a newer report or erases its text
- **Check:** begin opening or creating a report, then open another before the first request finishes. The newer selection and typed form must remain, and a save started under another account must not continue to Copy or export.
- **Cause:** only the draft-detail read had an opening guard; delayed list, opening and creation callbacks could still alter newer state, and a saved result could cross an account change.
- **Fix:** guard each report opening and list read, preserve the newer form, clear old draft listings, and refuse to export a delayed save after the signed-in person changes.
- **Fixed in:** `v2.188.1`
- **Code:** `web/app/start.js` — `openReport`, `reportLoadDrafts`, `reportCreate`, `reportSaveEdits`

### Report a problem: a draft shows a short password inside quoted JSON
- **Symptom:** a failure in the draft reads `\"password\":\"…\"`, `{"DB_PASS":"…"}` or `'password' => '…'` with the value still there.
- **Check:** read the draft before sending it. Values of 40 characters or more and known token shapes were always masked. This was short or plain values in these shapes.
- **Cause:** the rules for settings named like a password looked for an unescaped quote or a name right before `=` or `:`, so a field inside a string, a quoted `pass` or `_KEY` name, and a hash's `=>` got past them.
- **Fix:** upgrade, and change any password already in a filed report. These forms are masked now, and failure details in the report go through the same rule. docs/field-reports.md says what can still stay, so read the draft before sending it.
- **Fixed in:** `v2.173.0`
- **Code:** `src/domain/redact.ts` — `redactCredentialFields`; `src/orchestrator/diagnostics/problemReport.ts` — `maskCredentialForms`

### A public report draft shows part of a quoted curl password
- **Check:** the draft still shows the words after a space inside the curl user option.
- **Cause:** masking stopped at the space inside the quoted argument.
- **Fix:** remove the whole value before filing. Upgrade for whole-argument masking, including an empty user name and quoted spaces. The same release masks PuTTY comments with literal backslashes in JSON-escaped blocks. Check the remaining draft as described in docs/field-reports.md.
- **Fixed in:** `v2.208.0` (HB-0507).
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `maskCredentialForms`

### Report a problem: the draft shows the install's own web address or backup folder
- **Check:** the draft's "hatchabot doctor" section has "Public URL https://<your domain>" or "No backup set in /mnt/…".
- **Cause:** the masking knew agent, member and machine names and tailnet addresses, but not `HATCHABOT_PUBLIC_URL`'s domain, the public access address, or a backup folder outside your home folder.
- **Fix:** upgrade; these are now shown as `<host>` and `<path>`. Before upgrading: edit those lines out of the draft before you submit it.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/diagnostics/problemReports.ts` — `reportRedaction`; `src/orchestrator/diagnostics/problemReport.ts` — `redactForPublic`

### A problem report draft shows a private address written in hex after ::ffff:
- **Check:** the draft from Report a problem has `::ffff:` followed by two hex groups (not a dotted address).
- **Cause:** a private IPv4 address mapped into IPv6 was masked only in its dotted form (`::ffff:` and four numbers), not in hex (`::ffff:` and two hex groups).
- **Fix:** delete the address from the draft before sending (you review every line). Since the fix it is masked as `<private-ip>`.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/diagnostics/problemReport.ts` — `redactForPublic`

### A problem report draft showed another draft's text after a save
- **Check:** in Report a problem, you pressed Copy, Save as a file or Open on GitHub on one draft, then opened another draft before it finished; the second draft's title or text changed to the first's.
- **Cause:** the save's answer replaced the draft the page showed, whichever it was by then.
- **Fix:** open the draft again from the list. Since the fix, the save carries on with its own draft and leaves the one shown as it is.
- **Fixed in:** `v2.164.2`
- **Code:** `web/app/start.js` — `reportSaveEdits`

### Manager cards cannot be confirmed or cancelled after switching to accounts
- **Check:** a pending card was created in shared-password mode and appears after the first account signs in, but Confirm and Cancel say it is missing.
- **Cause:** first-account adoption moved the database owner while the card's saved JSON still named the old owner.
- **Fix:** use a build with this fix. Reads use the database owner, so existing pending cards work for the account that adopted them without recreating the cards.
- **Fixed in:** `v2.185.1` (HB-0685).
- **Code:** `src/store/mgmtCardStore.ts` — `getMgmtProposal`, `listMgmtProposals`; `src/store/store.ts` — `adoptLocalOwnerData`

### Text typed in the operator profile disappears when it saves
- **Symptom:** in the box of Settings → You that every agent is told, text typed after pressing Save disappears when "Saved — applying to N running agents…" appears, with no error.
- **Check:** the lost text was typed between Save and that message, or the tab was opened again while it saved.
- **Cause:** the save put the server's copy back over the box without checking it had changed.
- **Fix:** before upgrading, wait for the message, then type again; after upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-0898).
- **Code:** `web/app/settings.js` — `saveOperator`, `loadOperator`

### Right after a rebuild, the management agent's Hatchabot tools are refused
- **Symptom:** right after a rebuild, the management agent says its Hatchabot tools are refused or unauthorized, and the page shows lockdown drift.
- **Check:** the journal has `ops.lockdown_drift` within seconds of the rebuild ending.
- **Cause:** a lockdown check that started before the rebuild revoked the new key.
- **Fix:** upgrade, then rebuild the manager once more.
- **Fixed in:** `v2.191.0` (HB-0915).
- **Code:** `src/ops/opsDrift.ts` — `checkOpsDrift`; `src/store/store.ts` — `deleteOpsTokenIf`

### A confirmed management card says "Interrupted"
- **Symptom:** a card reads `⚠ Interrupted — …: Hatchabot restarted while it was carrying this out, so it may not have happened, or only in part. Check, and ask again if it is not done.` (since 2.192.0: `… Check, and if it is not done, File it again.`)
- **Check:** look at the agent, setting or backup the card names.
- **Cause:** Hatchabot restarted in the middle of the change.
- **Fix:** if it did not happen, press **File it again** on the card (since 2.192.0), then Confirm the new card, under Alerts or, for a cost or model change, under Usage → Recommended; before 2.192.0, ask the management agent to file it again.
- **Fixed in:** `v2.191.0` (HB-1053); File it again in `v2.192.0`.
- **Code:** `src/orchestrator/ops/mgmtCards.ts` — `markInterruptedConfirms`, `refile`, `tellInterruptedConfirms`; `src/api/ops/mgmtChat.ts` — `cardPlace`, `'/v1/proposals/:id/again'`; `web/app/cards.js` — `mgmtFailedCard`

### A change card says "⚠ …" and has no Confirm or Cancel any more
- **Symptom:** you pressed Confirm or Cancel on a change card and it says `⚠ …`: the connection failed, Hatchabot was restarting, or you closed the second-factor prompt ("The second factor was not given"). Its buttons are gone, and the card stays.
- **Check:** reload the page: the same card has its buttons again.
- **Cause:** the page took the buttons away whatever the answer was, and does not draw a card anew while it still waits.
- **Fix:** reload the page. A card that is still there was not carried out, and can be confirmed or cancelled. Since the fix the buttons stay, under the reason.
- **Fixed in:** `v2.212.0` (HB-2154).
- **Code:** `web/app/cards.js` — `mgmtProposalCard`

### Cancel on a management card keeps spinning for minutes
- **Symptom:** Cancel on a card keeps spinning for minutes before the card goes.
- **Check:** another card was confirmed just before, and its change (a rebuild, say) was still running.
- **Cause:** a cancel waited in the confirm queue behind that change.
- **Fix:** wait for the other change to end, or upgrade.
- **Fixed in:** `v2.191.0` (HB-0940).
- **Code:** `src/api/ops/mgmtChat.ts` — `resolveProposal`

### The management agent says it filed a card, but no card shows
- **Symptom:** the management agent says it filed a card, but none is on the home screen and Usage → Recommended does not show it either.
- **Check:** the suggestion the card is for was put off with Not now.
- **Cause:** the card list hid every card Recommended could show, though Recommended hid the put-off one.
- **Fix:** upgrade, or ask the agent to cancel it and file it again after Not now ends.
- **Fixed in:** `v2.191.0` (HB-1269).
- **Code:** `src/api/ops/mgmtChat.ts` — `enrich`; `src/orchestrator/usage/recommendations.ts` — `inRecommended`, `buildRecommendations`

### The management agent's calls fail with ops.proxy_busy while nothing runs
- **Symptom:** the management agent's AI or Telegram calls fail, and the log shows `ops.proxy_busy`.
- **Check:** no long-running work is using tunnels, and it clears within about 10 minutes.
- **Cause:** connections that hung up while their door was being checked still dialled and held tunnel slots.
- **Fix:** before upgrading, restart Hatchabot or wait out HATCHABOT_OPS_TUNNEL_IDLE_MS. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-0941).
- **Code:** `src/ops/opsServer.ts` — `createOpsServer`, `authorizeAndOpen`

### Some agents still describe the old operator profile
- **Symptom:** after saving the operator profile, some agents still describe the old "who you serve".
- **Check:** a restart (or reboot) came soon after the save, and the agent's AGENTS.md managed section still has the old text. If the agent was already busy when the profile was saved, see "A profile saved while an agent is busy never reaches that agent" below (HB-1408).
- **Cause:** the push ran in memory, one agent after another, and a sync that failed or met a busy agent was not kept.
- **Fix:** before upgrading, save the profile again, or rebuild the agent. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-0834).
- **Code:** `src/orchestrator/ops/hatchabotAgent.ts` — `setOperatorProfile`; `src/orchestrator/files/docsSync.ts` — `syncDocsHeld`, `resumeOwed`; `src/orchestrator/lifecycle/bootRecovery.ts` — `resumeBootOperations`

### The manager stays stopped after Hatchabot restarts while refreshing its tools
- **Symptom:** after an upgrade or service restart, the manager is stopped without its owner having pressed Stop.
- **Check:** the service log shows `ops.restart_for_tools_failed`, or the restart interrupted the manager's stop/start for a changed tool list. Distinguish this from an intentional Stop or host drain.
- **Cause:** the tool refresh kept its restart obligation only in memory; the next boot reconciled the container as stopped and skipped it (HB-1478).
- **Fix:** press Start after resolving any runtime availability problem. The fix records the intended restart before stopping and resumes it at the next boot, only for the same host and container. Explicit Stop and host drain cancel the obligation before acting; rollback discards stale obligations.
- **Fixed in:** `v2.196.0` (HB-1478).
- **Code:** `src/orchestrator/ops/opsToolsRefresh.ts` — `refreshOpsAgentTools`; `src/orchestrator/coordination/operations.ts` — `settleStartsOwedOn`; `src/orchestrator/lifecycle/power.ts` — `stopRunning`; `test/opsToolsRecovery.test.ts`

### The Hatchabot agent offers its old tools after an upgrade

- **Symptom:** The agent answers, but still describes its previous tool list or says it cannot use a tool the upgraded release provides.
- **Check:** Look at the agent's Activity and the service log around the upgrade. Hatchabot restarted during a Start of that agent, or an app install was running when the log reported `ops.door_wait_ended` with `opened: true`. On an affected release there is no subsequent `ops.restarted_for_tools` for that agent. A refused restart can also appear as `ops.restart_for_tools_failed` with “Another operation is already running on this agent.”
- **Cause:** The agent asks for its tools when its gateway starts. Recovery could still be checking an interrupted Start when the refresh read the agent as stopped. A door that opened late could also try its restart while an app install held the agent and then skip the later check.
- **Fix:** On an affected release, let the install finish, then use Stop and Start on the Hatchabot agent's page while the door is open. After upgrading to a release with the fix, Hatchabot waits for the interrupted Start to settle. If Docker stayed stopped, a surviving tools restart can start the manager. If the owner Start took and the closed-door restart was skipped, the open-door refresh waits for that manager’s boot handoff before stopping its container. A refresh held by the install can retry once when the reservation ends. When the listener opens during a start or a rebuild, a fresh tools/list confirms the gateway reached it. If the order is uncertain, Hatchabot keeps one open-door retry due. A subsequent ordinary boot with the same tools leaves a refreshed manager running.
- **Fixed in:** `v2.205.0` (HB-1790); the open-door refresh waits for the hand-off of a Start that was cut off: `v2.210.0`.
- **Code:** `src/api/bootManagement.ts` — `refreshTools`, `whileClosed`, `toolsRefreshOver`. `src/orchestrator/lifecycle/bootRecovery.ts` — `resumeBootOperations`. `src/orchestrator/ops/opsToolsRefresh.ts` — `refreshOpsAgentTools`, `refreshAfterDoorWait`, `lookForManagersThatAskedWithNoDoor`. `test/start.test.ts`

### A profile saved while an agent is busy never reaches that agent
- **Symptom:** the operator profile is saved, but an agent still has the old "who you serve" section after its current operation finishes.
- **Check:** the agent was running and busy when the profile was saved, for example while copying its files. Its managed AGENTS.md section remains older than the saved operator profile even after it becomes free.
- **Cause:** busy agents were excluded before the save recorded which agents still needed a docs sync (HB-1408). A backup or file operation does not rewrite the profile as a rebuild does.
- **Fix:** on an older release, save the profile again after the agent is free. The fix records the profile and pending syncs for every running target together, then waits for busy agents. The sync reads the latest saved profile; failed writes remain pending across a restart. Agents already stopped at the save keep the existing setup/rebuild behavior.
- **Fixed in:** `v2.197.0` (HB-1408).
- **Code:** `src/orchestrator/ops/hatchabotAgent.ts` — `setOperatorProfile`; `src/orchestrator/files/docsSync.ts` — `syncDocsFor`, `docsWhenFree`, `resumeOwed`; `src/orchestrator/lifecycle/bootRecovery.ts` — `resumeBootOperations`; `test/operatorProfileRecovery.test.ts`

### A management agent has no tools or AI until Hatchabot restarts
- **Symptom:** on Linux with Docker run as root (not Docker Desktop, not rootless), a Hatchabot agent has no tools or AI: its Hatchabot tools and its AI calls fail with a connection error, so it does not answer. It is the first one made since Hatchabot last started, or any of them after Hatchabot started before Docker answered (Docker started late or was restarting), or one made or rebuilt while Docker restarted. A restart of Hatchabot fixes it; rebuilding the agent does not. On a release with the fix, the same can happen on Linux while the service cannot run the docker client at all (see "Making a Hatchabot agent says "Hatchabot's service cannot find the docker command""); and an agent that answers but says it has none of its Hatchabot tools asked for them before the door opened and was not started again (since HB-1721 it is, about five minutes after the door opened).
- **Check:** the door listens on loopback rather than on the docker bridge's gateway: `ss -ltn 'sport = :8091'` (the port is `HATCHABOT_OPS_PORT` when that is set) shows `127.0.0.1:8091`, while `docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'` names another address, which is where the agent's doorman dials. `HATCHABOT_OPS_BIND` is not set. Then which: Hatchabot's last start had no management agent (HB-1716), or the service log around that start, or around the agent's making or build, shows Docker not answering ("Cannot connect to the Docker daemon", "failed to connect to the docker API") (HB-1718). On a fixed release, while Docker does not answer, nothing listens on the port and the service log has `ops.door_waiting`; `ops.door_wait_ended` says when the door opened, followed by `ops.restarted_for_tools` for each running agent. `ops.door_waiting` with "docker unavailable" is the service unable to run the docker client at all (not on the service's PATH, or not executable): there is no door until it can. An agent that answers without its tools: the service log has `ops.restarted_for_tools` with `askedBeforeDoor` once it was started again for that (HB-1721); `ops.tools_restart_left` when it was at work at every look and is left to the next start; `ops.tools_unheard` when it was started again for that before and the door has not heard it ask since.
- **Cause:** the door opens once per run of Hatchabot, and every later build reuses it, so where its first opener put it is where it stays. Making the agent opened it with no addresses, so it took loopback (HB-1716). And a bridge gateway Docker did not answer for was read as "nothing to bind", the answer of Docker Desktop and rootless Docker, where loopback is right, so the first opener after it took loopback too (HB-1718). Either way the doorman, which reaches this machine at the bridge's gateway, found nothing listening. A start with a management agent and Docker answering opens the door on the gateway, which is why a restart helped. An agent reads its tool list once, when it starts, and Docker starts it with itself, so one that asked before the door opened has none until it starts again.
- **Fix:** upgrade, or restart Hatchabot once `docker info` answers. After the fix, the door reads where to listen from the machine itself, whoever opens it (making the agent, its build or the start), and a read Docker did not answer settles nothing: making or rebuilding the agent meanwhile is refused with "Hatchabot could not open the management agent’s door on this machine. Docker did not answer. Try again once it is running." (since HB-1732, on the docker context its start pinned: "… Docker did not answer on the docker context "…", the one Hatchabot runs its agents on. Start that Docker; or, to move Hatchabot to another, set DOCKER_CONTEXT=<its context> in .env and restart Hatchabot …"), and the start keeps trying, 1 s and then up to 10 s apart, until Docker answers or Hatchabot stops. A door that opened only after that wait has each running agent restarted once, so it asks for its tools again. A door that opened at once can still have opened after Docker started an agent (a reboot where Docker came up first): since HB-1721 the door writes down each time an agent asks for its tools, and five minutes after it opened, each running agent whose container started before the door and that has not asked since its start is restarted once (an agent the door never saw ask, from before this release, is taken to have its tools; one that started at or after the door asked it, whatever its tool fingerprint says, and is left; Docker giving no start time, nothing is done). One at work is not restarted: a conversation in the last five minutes (on Telegram, in its console or anywhere else), conversations that could not be read, an owner's ask or a consult from the app, a Recover context, a setup waiting, a guests' web chat, or an operation on it. It is looked at again a minute later, ten looks in all, then left to the next start (`ops.tools_restart_left`). A stop of Hatchabot during the look leaves it alone. One this restart did not help (it still does not ask: its doorman cannot reach the door, or the door refuses its key, as after restoring a database older than its last build) is confirmed so five minutes after the restart, by the same run of Hatchabot with its door open, and is not restarted again until the door hears it ask; that run and each start after warn `ops.tools_unheard`: rebuild it from its page, and look at its doorman container (`docker ps -a --filter name=doorman`). A restart Hatchabot itself stopped or restarted before confirming gets one more restart at the next start. Docker Desktop and rootless Docker get loopback at once whenever Docker answered or the setting says which (macOS and Windows count as Docker Desktop before Docker answers). For "docker unavailable": make the docker client runnable for the service (run `scripts/install-service.sh` again, which writes the service's PATH, then restart Hatchabot), or on rootless Docker or Docker Desktop set `HATCHABOT_DOCKER_ROOTLESS=1` or `HATCHABOT_DOCKER_DESKTOP=1`, which put the door on loopback without asking Docker. An agent that still has no tools: Stop it, then Start it.
- **Fixed in:** `v2.204.0` (HB-1716, HB-1718); an agent Docker started before a door that opened at once: `v2.205.0` (HB-1721).
- **Code:** `src/ops/opsServer.ts` — `opsDoorCandidates`, `OpsDoorUnread`, `openWhenReadable`, `createOpsListener`; `src/providers/localDockerProvider.ts` — `hostGatewayAddress`, `DAEMON_UNREACHED`; `src/orchestrator/ops/opsToolsRefresh.ts` — `refreshOpsAgentTools`, `noteToolsListed`, `restartIfAskedWithNoDoor`, `lookForManagersThatAskedWithNoDoor`, `confirmUnheard`; `src/api/ops/mgmtChat.ts` — `opsMcp`; `src/orchestrator/ops/hatchabotAgent.ts` — `create`; `src/api/bootManagement.ts` — `openWhenReadable`, `refreshTools`; `test/opsListener.test.ts`, `test/start.test.ts`, `test/localDockerProvider.test.ts`, `test/opsToolsRecovery.test.ts`

### Making a Hatchabot agent says "Hatchabot's service cannot find the docker command", or the start waits with "the docker client could not be run"
- **Symptom:** making or rebuilding a Hatchabot agent is refused with "Hatchabot could not open the management agent’s door on this machine. Hatchabot's service cannot find the docker command ("docker"), so it cannot reach Docker at all. Run scripts/install-service.sh again, which writes the service's PATH, then restart Hatchabot." (or "is not allowed to run the docker command"; on a Mac, "Run scripts/setup-host.sh again, in a Terminal where docker works, which writes the launchd job's PATH and starts Hatchabot again."); the agents' pages say the same of Docker; the service log has `ops.door_waiting` with "docker unavailable" and `signin.loopback_waiting` with "the docker client could not be run, so Docker was not asked whether it is rootless or Docker Desktop"; with sign-in off, Hatchabot does not open its port. Seen most on rootless Docker or Docker Desktop on Linux, whose `docker` is often in a folder the service's PATH lacks (`~/bin`, `~/.docker/bin`), and with a hand-written unit.
- **Check:** as Hatchabot's user, `systemctl --user show hatchabot -p Environment` (macOS: the plist's `PATH`) names no folder with `docker` in it, or the `docker` found there is not executable for that user, while `docker info` in your own shell answers: Docker runs, and only the service cannot reach it.
- **Cause:** every call Hatchabot makes to Docker runs the docker client, so a client it cannot run is not a Docker that has not answered: no wait ends it, and starting Docker changes nothing. Before HB-1721 the words said "Docker did not answer. Try again once it is running." or "Docker is not available on this host.", which sent people to a Docker that was running. Since HB-1718 the door is not opened while where to listen cannot be read, and since HB-1720 loopback is not this machine until Docker has said what it is, so both wait, and with sign-in off the start holds; both go on by themselves within ten seconds once the service can run a client (one put into its PATH while it waits). Guessing rootless or Docker Desktop from a socket's path would open the door, but nothing else can run without the client, so Hatchabot does not guess.
- **Fix:** on Linux, run `scripts/install-service.sh` again (it writes the service's PATH from the shell you run it in, so run it where `docker info` answers), then restart Hatchabot (`./scripts/restart.sh`). On a Mac, run `scripts/setup-host.sh` again in a Terminal where `docker info` answers: it writes the launchd job's PATH from there and loads the job again (install-service.sh is for systemd and does nothing for launchd). The words name the one for the machine (since HB-1721's review). Or put the docker client in a folder the service's PATH has, or make it executable for Hatchabot's user. `HATCHABOT_DOCKER_ROOTLESS=1` or `HATCHABOT_DOCKER_DESKTOP=1` in `.env` opens the door on loopback without asking Docker, but the agents still need the client.
- **Fixed in:** `v2.205.0` (HB-1721: the words; the waits are HB-1718's and HB-1720's, in `v2.204.0`)
- **Code:** `src/providers/dockerClient.ts` — `clientUnrunWords`; `src/providers/localDockerProvider.ts` — `loopbackPeers`, `hostGatewayAddress`; `src/ops/opsServer.ts` — `OpsDoorUnread`; `src/api/signIn/signInGuards.ts` — `loopbackTrust`; `scripts/install-service.sh`; `scripts/setup-host.sh`

### A management card shows twice, more than twenty wait, or a cut-off confirm is marked only at the next restart
- **Symptom:** one of: a card shows under Alerts and under Recent at once; Alerts holds 21 or more cards the management agent filed, though it is held to 20; after a restart, a card you had confirmed shows neither a result nor "⚠ Interrupted" until Hatchabot restarts again, and the service log has `mgmt.interrupted_confirms_unmarked`; or a card that said "⚠ Interrupted" later shows a result.
- **Check:** each needs two writers on one database at the same instant: a second Hatchabot process on the same data folder, or the start's mark meeting another write (the log line's error says `database is locked`).
- **Cause:** the list read the waiting and the answered cards in two statements; the open limit was counted, then the card written; the start's mark read the cards before it took the writer's lock; and a card's outcome was written whatever its state (HB-1762).
- **Fix:** upgrade. Until then: refresh the page (a card shown twice is one card); confirm or cancel cards to come back under the limit; a cut-off confirm is marked at the next restart. Since the fix the list is one read, the limit is counted in the card's own insert (the management agent is told "There are already 20 proposals waiting for the owner…", and File it again answers "There are already 20 changes waiting for you…"), the start's mark waits for the lock, and an outcome is written only over the answer it was decided from: a confirm whose card another process's start marked Interrupted while it ran keeps the mark, and the service log has `proposals.outcome_kept` with the card's id (its real result is in the `mgmt.confirmed` or `mgmt.failed` line beside it).
- **Fixed in:** `v2.205.0` (HB-1762)
- **Code:** `src/store/mgmtCardStore.ts` — `listMgmtProposals`, `fileMgmtProposal`, `markInterruptedMgmtProposals`, `setMgmtProposalOutcome`; `src/orchestrator/ops/mgmtCards.ts` — `OPEN_CARDS_CAP`, `recordOutcome`, `refile`; `src/mgmt/broker.ts` — `handleTool`, `BrokerOptions`; `src/api/ops/mgmtChat.ts` — `'/v1/proposals/:id/again'`, `resolveProposal`

### File it again handled by two Hatchabot processes on one data folder at once: one of them answers "Internal Server Error"
- **Symptom:** File it again, pressed on an Interrupted card and handled by two Hatchabot processes on one data folder at about the same moment: one gets the new card, the other an error, "Internal Server Error" (a 500). Two tabs on one Hatchabot cannot do this: the second is told it was filed again already.
- **Check:** the card was filed again: it says so under Recent, and the new card waits under Alerts. Only the second press failed.
- **Cause:** both presses found the card not yet filed again before either wrote. The second's own write then found it filed and refused, with an error the route did not expect, so it answered 500 (HB-1765).
- **Fix:** nothing to undo: the second press wrote nothing, and the first press's card is the one to confirm. Upgrade to have the second press told "It was filed again already: its card is under Alerts." (a 409), as a press after the first one finished is.
- **Fixed in:** `v2.205.0` (HB-1765)
- **Code:** `src/orchestrator/ops/mgmtCards.ts` — `refile`, `RefiledMeanwhile`; `src/api/ops/mgmtChat.ts` — `'/v1/proposals/:id/again'`, `refiledAlready`; `src/store/mgmtCardStore.ts` — `setMgmtProposalRefiled`

### A line of "About you" saved on another page is gone after a later save
- **Symptom:** a line was added to **Settings → You → About you** on one page, a phone for example, while it was open on another one. A save on that other page put back the text without the line, and every running agent was told the older text.
- **Check:** Settings → You → About you has no trace of the line, and neither has the "About the operator" part of an agent's AGENTS.md.
- **Cause:** Save replaced the whole text, whatever had been saved since it was read.
- **Fix:** upgrade: a save goes only over the text it was written from. Changed since, nothing is saved, what was typed stays, and the page offers **Open the newer one** (asks before what was typed is lost) or **Save over it**. Until then, add the line again.
- **Fixed in:** `v2.212.0` (HB-2208).
- **Code:** `src/orchestrator/ops/hatchabotAgent.ts` — `setOperatorProfile`, `profileRevision`; `src/api/ops/opsAgentRoutes.ts` — `'/v1/operator-profile'`; `web/app/settings.js` — `loadOperator`, `saveOperator`, `openNewerOperator`

### Save is disabled for an older About you draft

- **Check:** in Settings → You, save two different edits while the first save is still pending. Reopen About you and compare the stored text with the last successful save. Also check whether an older profile read changes the box or shows an error after reopening You.
- **Cause:** overlapping writes could commit or reply out of order. An older read could also restore a stale baseline.
- **Fix:** copy any draft you want to keep, reopen About you, then reapply the draft. With the fix, the page sends saves in press order, keeps the last successful save if the next fails, and ignores superseded reads.
- **Fixed in:** `v2.207.0` (HB-1884).
- **Code:** `web/app/settings.js` — `loadOperator`, `saveOperator`, `syncOperatorBtn`.

### Creating another agent hits the cap during manager setup

- **Check:** Count your own non-archived agents, including the new manager. If another agent fits, retry after the manager finishes setup.
- **Cause:** The committed manager and its request both occupied a slot during image lookup.
- **Fix:** Upgrade. The row takes over the request’s slot as soon as it commits.
- **Fixed in:** `v2.210.0` (HB-1929).
- **Code:** `src/api/ops/opsAgentRoutes.ts`, `src/orchestrator/ops/hatchabotAgent.ts`, `src/api/requestHolds.ts` — `capRowMade`.

### The Hatchabot agent's card for trying a candidate image (or ending the trial) said it rebuilds the agent, but the agent stayed stopped

- **Check:** the agent was stopped or asleep when the `try_base_candidate` or `end_base_trial` card was confirmed; its Image row shows the new pin (or the fleet default), and the answer to the confirm said it applies when the agent next starts.
- **Cause:** the cards promised a rebuild whatever the agent's state, while the confirm, like the page's Pin & rebuild and ✕, rebuilds only a running agent: a stopped or sleeping one stays so and takes the image at its next start.
- **Fix:** nothing is wrong: start the agent when you want it on the image. After upgrading, the card says both cases, as the page does, judged when you confirm: if the agent is running then, it rebuilds; if it is stopped or asleep, it moves onto the image when it next starts. The answer to the confirm says which happened. Neither tool is offered for a failed, provisioning or rebuilding agent, whose rebuild would be refused after its pin had changed: wait until it is running or stopped, as the page's try picker does. A failed, provisioning or rebuilding agent is refused when the card is made and again when it is confirmed, with nothing changed.
- **Fixed in:** `v2.211.0` (HB-0515).
- **Code:** `src/mgmt/broker.ts` — `summarize`, `resolveMutate`, `execMutate`.

### `HATCHABOT_MGMT_ANTHROPIC_KEY` is set, and the Hatchabot agent does not use it
- **Check:** the install's settings file has the line; the Hatchabot agent runs on the AI source its own page shows.
- **Cause:** the setting was for the Telegram management bot, which went in v2.0.0. Nothing has read it since, and it still stood in the list of settings.
- **Fix:** choose the Hatchabot agent's AI source on its page, as for any agent, and take the line out. After upgrading the setting is out of the list; a line you wrote stays in the file, under "Other settings", and does nothing.
- **Fixed in:** `v2.212.0` (HB-2150).
- **Code:** `src/config/envCatalog.ts` — `ENV_SETTINGS`
