# Changelog

All notable changes to Hatchabot are recorded here. Dates are ISO (YYYY-MM-DD).

## [2.201.0] — 2026-12-04

### Changed
- Settings asks its yes-or-no questions in the app's own dialog instead of the browser's box: revoking a command-line token, removing the shared Gemini key or the search key, deleting a spare bot or app from a pool, and draining or removing a runner. The words are the same; Cancel or Esc says no, OK (focused, so Enter) says yes.

### Security
- Text that agents, members and guests write (chat, files, task messages, app output, names) can no longer set off the app's buttons, even when it contains markup, and every screen escapes it the same way: names and messages with `&`, quotes or `<` show exactly as typed.

### For developers
- The server's structure was reworked with no change to what it does: the agent build is a folder of its own (`provision.ts` is gone), shared locks and operations are a folder no feature owns, no two service folders import each other, the channel changes and many rules moved from the route handlers and the start-up wiring into their services, and new tests hold each of these from getting worse. The web app draws every screen through one escaping helper and gained shared "newest answer wins", polling, confirm and busy-button helpers, each held by a `check-web` ceiling.

## [2.200.0] — 2026-12-02

### Upgrading
- Existing agents using the bundled Image generation skill can use **Update instructions** to receive version 1.0.1; review customized copies before replacing them. Rebuild affected agents to apply the setup repairs below or a changed shared Gemini key. The new setup generation is optional and does not force an immediate fleet rebuild.

### Added
- **Image generation availability:** Skills → Check availability asks the running gateway whether it has a configured provider for photos and paintings, without generating an image or exposing credentials. Timeouts, unsupported runtimes and refused checks stay unchecked. A configured provider is not proof of billing, quota or successful generation.
- Settings → Connections → Voice & media explains how the machine owner can supply a shared Gemini key for image generation while an agent keeps Claude as its chat model.

### Fixed
- The Image generation instructions distinguish diagrams, charts and SVG artwork made as code, which need no image-provider key, from provider-generated photos and paintings. They also name the current default-model setting on OpenClaw 2026.9.8 while preserving guidance for older runtimes.
- Optional setup failures now appear by safe step name in Setup log and Activity. Missing Telegram, Slack or Discord bindings fail setup; failed old-token cleanup remains retryable instead of recording success.
- A browser sweep continues on other machines when one machine's sweep fails, then reports the failures.
- Draining a runner cancels owed starts on agents already stopped there, so interrupted work cannot start them again later. Busy agents remain explicitly skipped.
- Refused consults no longer spend the caller's hourly allowance. Reservations still enforce the limit while concurrent requests wait for wake, and Recover context receives a specific refusal message.
- Consults recheck their target runtime and access after waiting. A stopped, moved or rebuilt target cannot receive a stale dispatch, and revoked tokens, sharing grants or action permissions take effect before a pending consult runs.
- Failed search tests on an agent's own Brave key, or another provider, no longer trigger a fleet Brave query. Header-only Brave probes and unsuccessful release-manifest responses release their unused response bodies.
- Automatic icon suggestions no longer write to agents deleted or handed to another owner while the suggestion was pending.

## [2.199.0] — 2026-12-01

### Added
- **Agents are rebuilt on their own every 30 days.** An agent whose last rebuild is that far back is rebuilt in the quiet hours, once it is idle, whatever else it needs: it picks up the current image and setup, so nothing waits on an agent nobody touches. Change the number of days, or turn it off, under ⚙ Settings → Hosts → Automatic rebuilds → **Rebuild every**, with `hatchabot rebuild-policy --max-age <days>`, or `HATCHABOT_REBUILD_MAX_AGE_DAYS` (0 for never). Not while "Only when I press Rebuild" is chosen; never a stopped agent or the Hatchabot agent. On an install with older agents, expect them to be rebuilt over the first few nights after upgrading.
- Alerts asks whether someone knocking is the person you invited. When a person invited by their Telegram handle writes from another account, the card asks "is this <name>, whom you invited?": **Yes** lets them in on the invite's own seat, so Members shows them once and no "never messaged" note follows.
- A derived image imported with base packages can be rebuilt without them: **↻ Without base packages** on its row.

### Fixed
- "Anyone can knock" turned on while an agent was stopped now takes effect a few minutes after it starts. The door stayed shut until the agent's next rebuild.
- An agent left stopped because Hatchabot restarted in the middle of a Detach or Change bot says so, on its timeline and in Alerts, with what to do.
- Asking an agent something no longer marks its older unread activity as read.
- A budget's second switch to a cheaper model shows in Alerts again after the first was cleared.
- An agent set back to "follow the default" while a source's new default was being applied now takes the new default, after the same runtime check as the agents ticked.

### Changed
- When Telegram does not answer while a bot token is checked, the page and the command line keep trying for a minute and say so, where they gave up after 14 seconds.
- The owner of an agent on a shared AI source is told on its timeline when another account's change of the default kept it on its model.
- A member's Advanced tab shows which image an agent runs without the controls only the machine's owner can use.
- `HATCHABOT_PUBLIC_FAILS_CEILING` is held to 10000: a higher value is taken as 10000.

## [2.198.1] — 2026-12-01

### Fixed
- **A skill's Practice sometimes ended with "use of both the skill and sample material could not be verified"**, mostly on a skill with customized instructions, though the answer was right. Practice showed what the model read by lines in its copies of the files that told the model to add a mark to its answer; a model could skip such a line, or refuse it as an instruction found in a file. The copies now hold only the marks, and the practice's own request asks for them.

### For developers
- Two budget test files dated their spend by the UTC day and failed in the last local hours of a month.

## [2.198.0] — 2026-11-30

### Fixed
- **A skill's Practice ended with "Practice could not finish" within seconds** on agents of an Anthropic source, though the agents answered their conversations normally. Practice runs the model in an isolated run that did not know the agent's model; it now names the model to that run.
- A rebuild removes the route to a Telegram bot the agent no longer has. An agent given another bot kept the old route, and OpenClaw then reported Telegram as "not configured: unknown accountId" on it.

### Changed
- A Practice that cannot finish says which step failed, as a fixed word on the agent's timeline (`model_unknown`, `run_failed` and others), and has words of its own when the isolated run does not know the model.

### For developers
- New live tests: `core-features` (search, fetch, memory and a model turn through a new agent's running gateway, due on every release) and `telegram` (a throwaway bot attached to a test agent, with a message from the owner). The candidate gate holds an image to the plugins Hatchabot relies on and runs a real search.
- The `skills` live test's customized skill says in its description what its added section holds; the model never opened it otherwise.

## [2.197.0] — 2026-11-30

### Added
- An agent whose own web searches keep failing says so: an alert on its tile and under Alerts ("its web search is failing: 4 of its last 5 searches failed in the last day"), counted from the searches its conversations made, so finding out spends no search. Settings → AI → the search panel says how many searches failed this period and whose.

### Changed
- An agent's **Test web search** now asks the agent's running gateway, as its conversations search, not a new process: it could say "Search works" for an agent that could not search in chat. It reads a provider's refusal even when it comes inside a successful answer, and says when an agent with a Brave key is searching through another provider. An OpenClaw that cannot be asked that way is tested as before.
- A model saved while the agent is busy is applied once the agent is free, the newest choice if several were saved; before, it waited for the next rebuild or the next start of Hatchabot.

### Fixed
- **A new agent with a Brave key started without the Brave search plugin**, so its searches went to another provider (often Gemini, which refused them) while older agents searched with Brave. Agents made since the fleet moved to OpenClaw 2026.9 were affected. The plugin is now installed from the runtime image's own cache when an agent has a Brave key (the fleet's or its own) and its volume has none; **Rebuild** an affected agent to repair it. A setup that cannot install it now fails with a sentence that says so.
- An operator profile saved while an agent was busy (a backup, a file copy) never reached that agent; it now waits for the agent to be free.
- On a phone, picking another file in an archived agent's inspector no longer makes the file jump down the screen while it loads.

### For developers
- The `browser` live test waits for the agent's gateway after a restart before its kept-logins check.

## [2.196.0] — 2026-11-29

### Added
- The console's tabs can be put in the order you want: drag one onto another, or Alt+← / Alt+→ on a tab. The order is kept with the open tabs.

### Changed
- Sorting or viewing by **Activity** now counts anything an agent did or had done to it: a message, a rebuild, a sleep, a wake, a change to its settings, or its creation. Before, only its last message counted, so an agent just rebuilt or woken stayed where it was. The "Quiet for…" badge still goes by its last message.

### Fixed
- A manager agent whose restart for a changed tool list was cut off by Hatchabot restarting is started again at the next start, instead of staying stopped.
- A download of a full copy that fails while packing, or while saving its record, starts the agent again if it was running; when it cannot, the agent's card says to press Start.
- An App install, Update or roll back whose last record could not be saved now waits for your choice like any other failed step, with its previous configuration kept, instead of staying busy with no buttons.

## [2.195.0] — 2026-11-29

### Security
- The app's own pages now carry their script policy (no inline script runs) at every address, not only the public one: on the home network and at the tailnet HTTPS address too, with public access on or off. Pages that set a policy of their own keep it, and an agent's console keeps OpenClaw's. The public address's other headers are still sent only there.

### Added
- The home screen's **All agents** view puts every agent that is not archived in one list, shared and child agents included, A–Z until you pick another order; its order is remembered apart from the other views', and your groups are left as they are.
- An agent's settings have a picker in the header to go to another agent's settings on the same tab. It asks before leaving edits that are not saved.
- Sharing → Other agents it can ask: each linked agent has an **Edit** button, which fills the ticks with its link as it is; the button then says **Save changes**.

### Changed
- The picker and the list under Sharing → Other agents it can ask are in A–Z order, whatever each agent's state; the state is still said beside each name.

### Fixed
- A link between two agents taken away (its ×, or Bulk actions → Disconnect) while an earlier Bulk actions → Connect to each other was still finishing could come back in one direction. The connect now saves all its links at once, before anything it waits for.
- Two presses of Anyone can knock at the same moment, one failing and one succeeding, could leave the setting off while the answer said on. Only the newest press may undo the setting now; the older one is answered that another request changed it, with the setting as it is.

### For developers
- The `browser` live test reads the user Chromium's own processes run as, and opens the sign-in panel as a signed-in browser (a one-time sign-in key, as the `console` test uses; without one those checks and the run are a SKIP). A failure in its setup or clean-up fails the run.
- The `skills` live test names the step and the command that failed, with the end of its output (secrets and content masked), before its throwaway agent is removed.
- `scripts/public-access-mutants.mjs --jobs N` runs up to four mutants at a time, each in its own copy.

## [2.194.0] — 2026-11-28

### Added
- `PUT /v1/agents/:id/peers/:peerId` (`{ allowActions, asksBack }`) and `DELETE /v1/agents/:id/peers/:peerId` set or remove one link between two of your agents, leaving their other links as they are; `GET /v1/agents/:id/peers` also says of each agent whether it can ask this one back (`asksBack`) and have it act on what it asks (`asksBackActs`), and whether it is asleep, stopped or failed. `PUT /v1/agents/:id/peers` (the whole list) and Bulk actions → Connect to each other are unchanged.

### Changed
- An agent's Sharing → Other agents it can ask is now one row to add an agent and a list below, made for a phone: pick one of your other agents (awake ones first; a sleeping one is marked "asleep, wakes when asked", a stopped one says it answers once started, and a failed one that it answers once it runs again), tick whether it may act on what this agent asks (send mail, change files, run its tools) and whether it can ask this agent too, and press Apply. The link is saved at once, and the list says of each agent in words what it may do, whether the link goes both ways, and whether the other agent may also have this one act on what it asks; picking an agent already in the list fills its ticks so Apply changes it, unticking "can ask this agent too" asks first when that would take away the other agent's acting, and its × takes the link away in both directions after saying what stops. While a change is being saved, Apply and the ×s wait for it; if it fails, the list is read again so it shows what was saved. The wall of two checkboxes per agent and its Save are gone.
- After a link is applied or taken away, the offer to rebuild names each agent that needs it (both, for a link both ways). Each rebuild goes on its own, so one refused is said by that agent's name and the others still go ahead; when another operation is already running on it, you are told to rebuild it once that ends if its card still says peer changes need a rebuild. An agent that cannot be rebuilt just now (failed, or being set up) is not offered one and is said to take the change at its next rebuild or start, and a sleeping or stopped one takes it at its next start.

## [2.193.0] — 2026-11-27

### Security
- **A derived image's lines can no longer copy files out of another image with `COPY --from`.** An imported image, or lines confirmed without reading them, could copy any image on the machine (or one Docker can pull with its logins) into the build and send it anywhere. Install tools with RUN instead. A saved image with such a line is refused at Rebuild, and at a move or an import that has to build it, with the image already built left as it was, until its lines are changed.
- **A derived image's lines can no longer `ADD` a URL or a git address.** Docker fetches those from the machine's own network, where they could reach services only the machine can. A saved image with such a line must be edited to download with RUN (`curl`, or `git clone`) instead; until then its Rebuild, and a move or an import that has to build it, is refused, and the image already built stays as it was.
- Someone removed while their first message on another chat app was being waited for can no longer be let in there during the removal and keep talking to the agent.
- An invite for an @handle that names nobody (`@` alone, or a link with no name in it) is now refused, and asked for again. Before, `@` alone made it anyone's, while the invite said it was for that handle alone; a bare link matched nobody. The invite now says whom it was kept for.
- Someone removed from an agent, or a Discord account unlinked, is no longer written back onto the agent's chat-app allowlist by the door being put back to rest at the same moment (the five-minute check, or another invite's window closing), where they could message the agent until its next rebuild: a removal and Hatchabot's writes of who may reach the agent (its door, grants, removals and scrubs, a file size limit, a restore's clean-up) now run one at a time, the door is written with who the members are then, and a grant for someone being removed, or whose chat id was unlinked meanwhile, writes nothing.
- An App's install or Update error could quote its config file, secret values included, when the file's read was cut off; it now quotes only the read's error, masked.

### Added
- Settings → Advanced → Runtime images says how the last base image build ended, with its reason when it failed, until another starts or Hatchabot restarts; after a restart it says a build the restart cut off.
- The fleet's Usage says how many skill practice runs, tokens and calls the last 24 hours held, counted in its figures, as an agent's own Usage does.
- Hatchabot doctor now warns about a .env saved with Windows line endings, which the service, a Mac and Hatchabot's own checks each read differently, and gives the command that fixes it.
- An agent this Hatchabot's monthly budget moved to a cheaper model says so on its own tile, with the model and the day it switches back, and how to switch it back now (raise that budget, or ask the machine's owner).
- The derived images list names the base packages an imported image installs before its own lines ("+ base packages: …"), which every Rebuild installs too.
- ⚙ Settings → Connections lists removed accounts whose access Google has not yet confirmed ended, and those Hatchabot gave up on, to remove by hand and mark done.

### Changed
- The agents' browser image is built again on each machine with the Chromium Debian has today (a minute or two, the next time a browser starts), and running browsers are replaced with it.
- A base image built locally is used only when it runs as node and carries its build-inputs label, as derived images and recipes are; one built from an edited Dockerfile that drops either is removed, and the tag goes back to the image it named before.
- Uninstall --purge with no database now says that no agent's volumes will be removed, and any purge says the runtime images and the docker network are kept while another install's containers are on the machine. A purge refused because the database is named only in the shell now says what it would still remove.
- The web app check now fails code that runs as a page loads and reads a value its own file declares further down, which stops the rest of that file.
- Hatchabot upgrade-image and the upgrade now warn when a HATCHABOT_IMAGE_REPO set in the shell sends the build or fetch outside the fleet's repository, and give the docker tag command that brings the image in, the one way the run then says to use it.
- A correction to 2.191.0's note: an upgrade knows another one is running, whatever time zone each was started in, only when both are 2.191.0 or later. A run of an earlier release can still take one started in another zone for one left over.
- The web chat reads a long run of the agent's own replies (a scheduled task's notices) only as far back as the newest it shows, not back to your last message.
- Downloading or moving an agent whose budget has it on a cheaper model now says the cheaper model does not travel, and what it runs on the other machine until a budget is set there (your own model if the source there offers it, else that source's default), in the app and in `hatchabot download` and `hatchabot rehost`.
- Lifetime usage (`hatchabot usage` and an agent's Usage) now says it is billed by the source each agent runs now, and marks an agent whose total includes time on an earlier AI source; an agent's Usage names the source it actually runs, not one a switch still waits for.
- Someone who is not the machine's owner importing an agent pinned to another household's default image gets this machine's default, with no question.
- Setup fetches a missing runtime image that `HATCHABOT_IMAGE` pins to an OpenClaw version, as a candidate.
- Adopting a folder again now says how many of its scheduled tasks changed in the old workspace since they were carried, and were not brought over again, on the page, in the Bring in selected list and from `hatchabot adopt`; those are no longer counted among the tasks carried.
- Adopting into an agent that is not running now says how many scheduled tasks will be carried, disabled, once it is running (those not brought over by an earlier adopt), on the page, in the Bring in selected list and from `hatchabot adopt`; before, nothing said they were put off.
- Removing a runner while Install image is copying to it now offers "Remove anyway", which stops the copy; a pull of the published image onto a runner of another CPU is now given an hour at most.
- Members → "Let them in again" now asks for the person's @handle every time, so only they are let in. Leave it empty to let in whoever writes first, as before. When their invite named a handle, it is used and nothing is asked. A handle that cannot be one is asked for again, and is never taken as no handle.
- The inbox of agents sent to you now shows 50 at a time with a Show more button, and its header button counts every agent waiting. Both are read without going through every agent ever sent.
- When two installs keep their databases in one data folder, the start's warning and `hatchabot doctor` now say that memory search's keys flip between them, so memory search fails for one install's agents or the other's until one of the databases is moved out.
- Copy invite and Allow knocks wait about half a minute for each of their writes (a few times that on an agent with several chat apps) for another change to the agent's chat apps to be written, then are refused in words ("Another change to <agent>'s chat apps is still being written: try again in a minute."; turning Allow knocks off is kept, and the door shuts once that change is done), rather than waiting with no answer for as long as that took.

### Fixed
- A budget stop cut off by a restart no longer reads as a stop by hand when the agent's machine does not answer after the restart and the budget is still over: the budget pass keeps the earlier stop's mark when its own stop fails.
- Starting an agent whose budget stop a restart cut off before its pause was recorded now counts as taking over that pause: the next budget pass leaves it running until the 1st.
- Practice is refused as soon as this Hatchabot's pause budget is reached, as it is at the agent's own, before the pause is made; it now says the budget is reached ("This agent has reached its budget…" or "This Hatchabot has reached its budget…") rather than that the agent is paused.
- The quality guard's switch-back card and its message name the old model in the spelling its source offers, the one the card switches to.
- A model change judged worse that a release before 2.191.0 marked for a switch-back card it never wrote now gets its card: at the next start the mark is let go of when the verdict is less than a week old.
- The usage trend's day total no longer jumps on the days the fleet's Usage is read: that reading's snapshot leaves practice out, as the usage pass's does (practice is in each day's own use already).
- A context cap set while a source switch waits for its rebuild, on a source deleted since, is judged by the model the container runs, or refused until the rebuild when nothing of that source is kept.
- During a switch of source the model scorecard bills and prices an agent by the source and model its container runs, and Recommended offers no cheaper model until the rebuild.
- Usage's "At API prices" and the spend chart's plan share bill each hour by the source it ran on, so an agent's earlier Claude-plan use no longer counts as API spend after a move; changes of source are kept 31 days.
- Practice calls are counted in Settings → AI's request counts (windows, top agents, hours) and in the model scorecard's calls, tokens and month.
- An agent still held by last month's budget pause when a pause budget is reached again is recorded as paused by that budget, not as stopped by hand, and its ended pause no longer says Hatchabot tries to start it; a pause whose own budget was removed, and whose start then failed, now shows on the agent's tile.
- An agent moved to another machine while an invite's half hour for a first message was open now closes its door to new people at the end of that half hour, not up to five minutes later.
- Restoring a large agent from a download, and adopting a workspace whose notes name many folders, no longer hold up the rest of the app while they run.
- Importing or moving an agent whose image is built here while another image is promoted or built now stops and asks you to try again, instead of building it on an OpenClaw version that was never checked. Two imports that need the same published image at once both go ahead.
- An agent whose download was cut off by a Hatchabot restart is started again (or left to its queued rebuild, which starts it), instead of staying stopped with no file. One you started or stopped yourself meanwhile is left as you left it.
- Scheduled tasks waiting to come over from an adopted workspace are no longer held up by an agent whose machine Hatchabot cannot find. A folder adopted again gets its own day to bring them, and a re-point that keeps failing no longer fills the agent's activity list.
- A snapshot taken before a change of setup values on v2.191.0 or older is now listed, and named throughout a restore, under that reason instead of as a manual snapshot.
- A hidden temporary file that an interrupted re-point left in an adopted workspace is removed by the next re-point pass over that workspace, and a file is no longer skipped when the temporary name drawn for it is taken.
- A default base image build cut off by a restart is now said at the next start, on the Activity list and as the last base build, with where its candidate is and how to make it the default, or that it is the default already when docker says the default's tag names it.
- A base image build whose log could not be finished or read back (a disk that hangs) no longer stays "already running" until a restart: its log is let go after 10 seconds, and a failed build's read of its log's end after 10 more, and its outcome is its exit code.
- A derived image is marked ready as soon as its image takes its tag, so a stop just after a build no longer marks a good image "interrupted by a restart".
- A long build's log no longer shows only its first lines, or nothing, for a moment while it is cut back.
- A build log at a path that is a pipe is no longer waited on, so it can no longer stall the service's file reads and writes: a pipe nobody reads fails the build at once.
- Stopping Hatchabot now also ends a base build's steps that started a session of their own.
- Two moves or imports at once that build the same image on a machine now build it one after the other, instead of sharing one check name.
- Building the runtime image from Settings without choosing a version, while the shared memory search service is off, is now refused with the reason, instead of building an image whose agents have no memory search.
- Install image now checks a runner's CPU against the CPU the image was built for, so an image built here for another kind of CPU is no longer copied to a runner where its agents cannot start.
- The message refusing a derived image's base now says "an" before a repository name that starts with a vowel.
- Adding an ssh runner whose user or host starts with "-", or with a port longer than five digits, is now refused with the reason, and agents' consoles now open on a runner whose host name starts with ".".
- Resources no longer counts a leftover copy of an agent on its previous machine as that agent, in that machine's totals or in the agent's peaks.
- Importing a copy of one of this machine's own derived images no longer asks about "a different image" when the image's base has since been deleted here.
- When nothing on a machine can stand in for a moved or imported image's base, the advice on whether a build from Settings would help now goes by what that build actually uses, not by the machine's current image.
- Moving or importing an image built without its own memory search engine, with extra packages, no longer rebuilds it with the engine, and an extra package whose name ends in "-lite" is no longer taken for an engine-free image.
- A move no longer takes an image as built the same way when the Node it was built on was set by hand only by its digest and is another, and a base image replaced on the runner while a move rebuilds an image there now says to try again instead of refusing the move.
- Putting an agent to sleep by hand just as it stopped on its own now says it cannot sleep because it is no longer running, or answers that it is asleep, instead of failing with an error.
- An AI source can no longer be deleted while an agent is still switching to it, however long the switch takes; the hold used to lapse after ten minutes.
- An agent you stopped no longer starts again at the end of a budget's pause when Hatchabot restarted during the stop.
- A start Hatchabot owed an agent from before a restart is no longer made after you started or stopped the agent yourself in the meantime, and no longer leaves a stray failed start on its timeline.
- Hatchabot no longer redoes an agent's start steps at every restart because of a scheduled task the agent itself refused; the task still waits for Try again or the next start. A task whose add timed out or never reached the agent is still tried again at the restart.
- A snapshot by hand or an access check is no longer thrown away because a rebuild or setup was asked for and refused at that moment.
- A source switch with "recover after" now recovers the conversation even when Hatchabot restarted after the rebuild had made the new container.
- Recover context is no longer refused until Hatchabot restarts when the recovery a source switch asked for could not run (its machine no longer known), and such an agent can sleep again.
- After a restart, a budget's switch to a cheaper model that the agent could not take is undone in every case, a model you chose meanwhile is kept, and only that budget's switch is dropped.
- When an adopt fails after its bot was handed over, the advice now keeps the bot out of the Bot pool (hatchabot delete --no-recycle), or says in the app that the bot will be parked and must be taken out of the pool before adopting again.
- The activity of a clone or a new child agent now says "Clone of …" or "New child of …" instead of "Import".
- The note that an invite went unused now sends you to the agent's Sharing tab, where its Members are, instead of its Telegram tab, for a join on any app.
- You are no longer told someone never messaged an agent after you removed them while their window waited.
- A join that a deploy's new process took up while the old one still ran is no longer forgotten by the old one, so a restart after that still lets its person in.
- When an invite's window ended because its agent moved or failed and Hatchabot restarted before saying so, the next start tells you; a window that ran out while Hatchabot was down for days no longer says it was "restarting"; and a window that had passed someone over says so after a restart too, not that they never messaged.
- Copying an invite again, or turning on Allow knocks, just as an invite's window closed no longer leaves the door shut.
- A "wants to talk" push is no longer sent twice when the agent's pairing store is briefly missing as its OpenClaw starts or migrates.
- A join to a sleeping agent by an invite that names nobody now also passes over people who had written to a Telegram Business account its bot is connected to, as it passes over anyone else who wrote before the join.
- A knock window put back after a failed Copy is closed once at its end, not twice.
- A card from your Hatchabot agent that leaves Usage → Recommended (its agent archived, or told Not now) is listed under Alerts at once, instead of only being counted there.
- Following a runner's image copy stops on an answer that is not a copy under way, instead of reading it every 3 seconds for as long as the page is open.
- Saving an agent's alert step and then its limit quickly on its Usage tab no longer puts the old limit back in its box.
- A derived image build's log is read only while the images panel is open; opening it again follows a build still running.
- The machine line and its Alerts say when a part was last read when they keep an earlier reading, and a kept backup ages, so a late backup is still warned of while the read fails.
- The home screen draws a new or renamed agent at once instead of waiting for the read of who is knocking on your agents.
- A local model set with no tag is listed once in its source's default model list, not again with :latest.
- An incomplete backup set says why: agents failed, volumes left out because their runner did not answer, a run that ended with a problem, or a run that did not finish.
- A move back to this machine refused for its pinned image offers this machine's default image, and its reason no longer ends in a doubled full stop.
- After a restart, the install-image status of a runner (GET /v1/hosts/:id/install-image) still names the published image a runner on another CPU pulled.
- Asking to build a base image of "latest" or a derived name says to name the OpenClaw version, instead of saying Promote sets latest.
- Uninstall --purge no longer takes minutes checking a data folder that holds many files for another install's database.
- The nightly backup no longer keeps a copy of an agent taken while a rebuild, setup, app update or roll back, Archive or move to another machine was changing its files and that change was left held; the next backup takes it.
- Moving a host to the new name now renames the export lines in .env too, and drops an exported old database line beside the one the move sets.
- A backup run by hand on a Mac now reads .env with the launchd service's few settings (and the shell's PATH), not the shell's whole environment, so it saves the key the service has.
- A host move stopped between moving the backups and linking their old path now makes the link when run again, and says how to make it by hand.
- A restore drill now removes what a killed drill left behind even when the killed drill's process number has since been given to another program, three hours after that drill began.
- The upgrade and setup now read the pre-rename AGENTCLAW_ names of the runtime image and mirror settings in .env as the service does (setup also of the TLS certificate and bind address), so an install that still names its image that way has that image checked and fetched, not the default one.
- On a Mac, the upgrade, setup and the restart's note of a rollback now read .env as the launchd service does: with its few settings (and the shell's PATH) and nothing on their input, not with the shell's whole environment.
- An upgrade that cannot read .env (no node) now says so, instead of checking the runtime image with the shell's settings without a word.
- An upgrade or deploy whose rollback also failed now says that the rollback did not finish before saying what to run.
- Setup now corrects the hatchabot command's saved address when it names this install's listener as it no longer is (http where the install now serves https, or loopback where it now listens on one address).
- Hatchabot doctor no longer lists backup sets as kept for unknown volumes once a database restored since names those volumes.
- The channel timer, offline or on a full disk, now names the release put back that it looks at again, instead of speaking of an upgrade that was cut off.
- A bundle upgrade going on from a release put back that is not up no longer cuts that release's record short on a full disk.
- `hatchabot upgrade-image` and the image build script, with the fleet default pinned to a version, no longer say the build was "promoted"; they say the fleet stays on the pinned image and how to move it (set HATCHABOT_IMAGE to the new tag and restart Hatchabot), and the app's notice for such a build ends with the same step.
- The log of a base image build made the default from the app now ends with what Hatchabot did with it, instead of the build's own "candidate — :latest untouched".
- A base image pulled from the release's published image is used only when it runs as the node user and says what it was built from; otherwise the build stops and says to build from source.
- The skills live test no longer fails a practice counted once because the agent made a call of its own on another model, or fewer calls on the same one, meanwhile; it finds a copy of the practice in the agent's own usage by its calls, whatever tokens the copy counted, and fails a practice record that holds no calls.
- The candidate gate's practice check says what stopped it when it crashes, reads a container clock that gives only seconds, no longer reads a repeated call id as counted twice, says when usage fell rather than "rose by -N", and refuses a settle time over a minute.
- A new file in a folder named data inside the source tree is no longer left out of git; only the data folder at the root is ignored.
- The web click-through test removes its work folder however the run ends, an interrupt too.
- The join page no longer says an agent with no Telegram bot "isn't running": it says it has no bot yet and whom to ask, and no step points to a button that isn't there.
- On a Google install with password accounts, someone signed in with a password account whose account could not be read now sees their own section saying so, instead of nothing under Settings → Access.
- When another person signs in on a page, the setup guide's model choice and its error messages are cleared with the rest of the last person's typing.
- Copying or sharing a Telegram invite whose 30-minute knock window could not be opened now says the invite is out but their message won't show under Alerts until Copy works.
- The console's "Opening the console…" cover is no longer taken down early by an earlier open's timer.
- The web chat Share button stays off while a share for that agent is still being sent, so the same person can't be shared with twice.
- Two quick changes to an agent's folders or variables no longer leave the older list drawn, and removing an older shared folder while another change is still saving no longer brings back the folder just removed.
- Removing a member from an agent, answered after another agent's sheet was opened, no longer reads the other agent's members again.
- An agent whose source offers no models no longer keeps the previous agent's model list, and its pin, hidden in its sheet.
- A file that could not be loaded while its agent's sheet was closed is now said in a message, instead of in an error box nobody sees.
- Adopting a hand-built agent names its bot by its Telegram account in OpenClaw's config, not as an @name that may not be the bot's, and says where to switch an account off for any account name.
- The steps to hand over a hand-built agent's bot now give the gateway restart the server itself uses, including a gateway unit set in HATCHABOT_OPENCLAW_GATEWAY_UNIT and, from the command line, the machine the server runs on.
- A local AI source no longer offers its default model's ":latest" twin under Add a model.
- A queued Telegram rename is said once on an agent's Overview, not again in its list of what needs attention.
- The service's start now finds this user in the docker group however long the group's member list is, so right after install it starts with Docker's group on a machine whose docker group has many members.
- The service's start no longer waits with no limit for a Docker daemon that does not answer on a machine with no timeout command: it uses gtimeout, or ends the check itself after 5 seconds.
- Hatchabot doctor and the app's own TLS and sign-in checks now read a .env saved with Windows line endings as systemd does, instead of as having no settings.
- Hatchabot upgrade-image and the upgrade's image step now build and fetch the runtime image on the service's Docker (the one .env names, or the default), not on a daemon this shell's DOCKER_CONTEXT, DOCKER_HOST, TLS settings or config folder points at.
- The upgrade, the deploy and the restart now take one dependencies' lock for the install folder however it is reached (a symlink too), and also wait for the lock an earlier release's run takes by the path it was given, and a lock left with no holder by a killed run is cleared after a minute instead of holding restarts for ten.
- The restart's, the deploy's and the installer's checks of where the service listens, and setup's first Docker check, now read .env as the service does, including the old AGENTCLAW_ names, spaces around the =, Windows line endings and a note after a value; with no node on the PATH (a restart from cron), they still read its plain NAME=value lines, and leave unread a .env they cannot read so, and say so.
- With HATCHABOT_BIND set to an IPv6 address with a zone (such as fe80::1%eth0), the restart's, the deploy's and the installer's checks now reach the listener, and hatchabot doctor checks it by its address and port.
- The service now listens on port 8080 when PORT in .env is empty, 0 or not a number (a note after the value, which systemd keeps), as hatchabot doctor and the scripts ask, instead of on a port at random or not at all; agents, and the claim link hatchabot accounts create prints, are given that port too.
- Adding Telegram to an agent, Change bot, or a new agent no longer finds the pool empty while another agent's spare is still sending its goodbye: it waits for the goodbye and takes that bot, or a spare added meanwhile.
- Pressing Delete (or removing a Telegram bot) again after a restart cut the first one off no longer sends the agent's people its goodbye a second time.
- Two Telegram adds for one agent at once no longer leave a spare bot leased to an agent that has another bot, or connect a bot the pool lists as free.
- The bot inventory says when this server no longer has a bot's token, and how to put it back, instead of "Telegram rejects this token.".
- A Slack check that Slack did not answer says so, instead of warning that the app lacks users:read.
- Two releases of one Telegram spare at once no longer let another agent take it while a goodbye is still going out, or queue its idle name over the new agent's.
- After a restart during a Detach or Delete, the agent's Telegram bot is no longer offered to another agent or a Change bot, renamed or announced there, or deletable from the Bot pool while the agent still has it.
- The web chat no longer leaves out the newest messages behind tool output stamped far back, or behind one or two messages recorded again with an older time.
- The web chat opens a conversation with a time out of range in it instead of failing every read (that message has no time, and is put first, as the oldest); and a message recorded again later with a later time shows where it was first, when the chat reads that far.
- The Recent list no longer reads a conversation again every minute when its last line is only markup.
- Download history and Recover context keep two different pictures the agent sent at the same moment as two replies.
- An archived agent's cached conversation list is let go at once, and a moved agent's "Last active" and unread mark are read where it runs now, not where it ran before.
- A proposal whose merge a shutdown cuts off is waiting again before the service stops, so a release rolled back to before 2.191.0 still lists it; and a service that fails to stop at shutdown no longer keeps the others from stopping.
- When the recovery after a source switch is not run because the agent was answering, the agent's card offers Recover context for the conversation the new source lacks.
- An agent that a class moved to another AI source while its budget had it on a cheaper model is moved to the new source's cheapest model once it is rebuilt there, instead of running over its budget until the 1st with its Usage saying you took over; a class with only a source keeps the model you chose, if that source offers it, and a class whose model is the cheaper one keeps it after the 1st.
- With no Hatchabot agent, the machine's alerts (a proxy in front of the app's port, a failed restore drill) are on the machine line at the foot of the home screen, instead of nowhere.
- A request to talk to an agent is no longer pushed to your phone again after that agent, or your Hatchabot agent, was stopped or rebuilt for a few minutes.
- Approving someone by their pairing code alone now finds the right chat app on an agent that is on two of them, instead of saying the request is no longer pending.
- A request under Alerts no longer stays shown for half a minute after letting it in failed.
- Removing someone who joined by an invite and had not written yet now closes their invite's door at once, instead of leaving it open to pairing codes for up to half an hour.
- Copying an invite just as another window on the agent closes, or as its door is being put back to rest, no longer leaves the new invite's door shut for its half hour; and a door opened again for a window that closed meanwhile, or for "Anyone can knock" turned off again at once, is put back to rest instead of giving strangers pairing codes for a few minutes.
- An invite whose agent failed while Hatchabot was not running is now closed at the next start, and you are told once that it went unused.
- "Anyone can knock" turned on while an agent was being rebuilt now still opens its door if Hatchabot restarts before the rebuild ends.
- A move or import builds an agent's image only on an image that runs as its base does (its user, entrypoint, command, environment, volumes, working folder and the rest of its config); one built by hand FROM the base with only a USER root, an ENV or a VOLUME no longer stands in for it, and the refusal gives the fix for each of the two, as it cannot tell which was built by hand. A base taken by its name is held to how it ran too. Export files carry how the base runs; files without it, or from a later release that reads it otherwise, are matched as before.
- An import's rolled-back reason keeps its advice on what to build whole, and is never cut in the middle of a word: digests are said short, and what does not fit of each list (settings by hand, packages, plugins) is counted.
- `hatchabot image derive` with no `--base`, on a fleet whose image is pinned by digest, builds on that image's tag here and says which, or says to give `--base`.
- `hatchabot upgrade-image` refuses to build when the service is older than the CLI or its check fails, and a default build is checked again once built, as the app's own build is (an engine-free image with the shared memory service off, agents it would strand), before the CLI moves `:latest`; refused then, or asked of a service too old to answer that, it stays a candidate and says why.
- A derived image's build is followed only while the Derived images drawer is unfolded, and ↻ and Log on a derived row in the Runtime images list unfold it (Log scrolls its output into view).
- An adopt's re-pointing of the workspace's own paths no longer rewrites a file outside the agent's workspace that a link in it points at; a link to a file inside the workspace is still written through, and a hard link is still written in place.
- When a bot hand-over (an adopt's, or a token pasted into an agent waiting for one) got no answer, the app now waits for the server to finish checking that bot, about 20 seconds, before deciding it was not taken, so an agent that took the bot at the last moment is no longer removed with it; against a server of v2.177 or before, `hatchabot` watches its step for 30 seconds.
- The hatchabot command now reaches an install that listens on an IPv6 address with a zone (such as a link-local address), instead of failing with "Invalid URL": setup saves it that address with its zone, written `%25`, and keeps one saved that names it.
- On a machine using zram, a disk swap that comes back after a reboot no longer has zswap turned off in front of it; the boot leaves zswap as it is and says in the journal how to fix the extra swap. A machine set up before this release keeps its old boot helper until `enable-compressed-swap.sh` writes it again: `--status` says so and gives the command, and `--zram`, refused while that disk swap is on, still brings the helper up to date and changes nothing else.
- Recovery readiness, the Backups list and hatchabot doctor now say an agent was left out of a backup while its files were being replaced (a restore, an import or a move), and that the next backup takes it, instead of calling it a failed archive.
- A timer that follows a channel or the newest release no longer sets a good release aside when the repair of an earlier deploy or upgrade that was cut off keeps failing; that repair is retried on its own, less and less often, up to an hour apart.
- An invite or "Let them in again" given a Telegram link (`https://t.me/<name>`) instead of an @handle now lets that person in. Before, it matched nobody.
- When you open another agent before an answer comes back (saving the agents it can ask, Test Gmail, sharing web chat, Let them in again, removing a member, showing its bot token), the answer is now shown with that agent's name, and saving the agents it can ask still offers the rebuild they need.
- After restoring an agent from a backup, a weekly token review renamed by hand is found and kept under the name it was given, instead of a second review being made beside it, and a review whose task id was never recorded gets the current wording instead of keeping the backup's. A review's new wording no longer takes away a name given to it by hand, even one recorded under its name before v2.120.
- A deleted AI source's name and kind, kept so its past usage is billed as it was, is now removed once no usage reading, change of source, practice run or agent still running it needs it, and when the account that deleted it is removed, unless another account's usage still names it; before, it was kept for ever.
- A data folder the server cannot make its lock file in now stops the start with the plain "cannot write its lock file" message saying the folder may be read only, instead of a crash with a stack at every restart.
- The one-server lock is now checked on the file as the server opened it, so a lock file opened read only (as on some network mounts) is refused instead of holding nothing, and a database reached through a link to a file not made yet finds the same lock as the database's own path, a relative link included; a link into a folder not there is said plainly too, instead of a crash.
- `uninstall.sh --purge` with a database reached through a link now says it removed the link and names the database it led to as kept, instead of saying the database was removed.
- Two of those writes on one agent at once no longer lose one of them, and a file size limit set while another was under way is no longer refused by OpenClaw as changed under it ("config changed since last load"); one that waited while the agent was rebuilt or stopped is written where it runs then.
- Setting a file size limit for the whole machine no longer passes by every agent on a runner after one of them that is being set up, rebuilt, moved or deleted: that one has nothing to write to, which says nothing of its runner.
- An ssh runner added through an alias in the ssh config is no longer said to be not answering for half a minute when one look-up of the alias fails on a busy machine.
- A read-only look at a stopped agent's files on a runner (Inspect, its chats) is removed when the link to the runner drops, instead of running on there and holding the agent's volume.
- Starting memory search when Docker cannot read the running engine's settings now says "Couldn't read the memory search engine's settings to start it. Try again in a moment.", instead of saying it is up on its old key or memory limit; a read that fails is tried twice more first, so one slow answer does not stop a healthy engine.
- Stopping a derived image build now also stops a step's process that started a session of its own, instead of leaving it running.
- On a Mac, a default base image build left running when Hatchabot crashed is stopped at the next start, and said so, instead of running on unseen.
- Importing an agent from an older file whose image has other packages than this machine's derived image of that name now asks which image to use, instead of pinning it to this machine's image.
- The image list no longer shows, with nothing read of it, an image removed while it was being listed.
- Draining a runner no longer lets a monthly budget's pause, or a start a restart left owed, start its agents again later.
- An import's question about an agent's image, and a move to another server that refuses it, now say whether that machine has an image of that name, and the advice for a runner (a move there, or an import onto it) names that runner and says to build the image here and copy it there, instead of pointing at a build on the runner that Settings cannot make.
- Moving an agent imported onto a derived image to a runner that has a copy of the image uses that copy, instead of building it again.
- An agent's access overview said "1 other person" for a chat door open to everybody; it now says "Anyone on Telegram" (or the app's name), and so does the browser's list of who can steer it.
- A proxy's answer, or one cut off part way, was taken as Google's revoke of a deleted connection's token; only Google's own answer counts now, and Hatchabot asks again until it comes.
- Removing a Google account that was connected again meanwhile said "removed and revoked"; it now says the account stays connected and is off its agents.
- Connecting an account again with another Google Cloud project's OAuth client tried the earlier token's revoke only once; it is now kept on record and asked again, like a removed account's.
- An App Update that drops a field masked harmless values in its tests' output; only values some release had secret are masked now.
- An App Update refused for its settings left the new release's code in the agent; the settings are judged before anything is unpacked.
- An App roll back that failed just after its tasks were switched said nothing changed; it now waits on the App's page for your choice.
- "Put its scheduled tasks back" stayed held when the new release's folder was gone for good; it now puts the old tasks back.
- After a restore, a Google account deleted since the backup could be used for a moment as the agent started; it is now also taken off before the start, and the start still takes it off and confirms it.
- An App's Update, roll back or Stop app that failed outside the App's own rules said "The install did not finish"; it now names what was pressed.
- The activity entry for a "switch back" model suggestion names the model the way the card and its message do.
- A model added to a source's list, or taken off it, while its new default is applied to its agents stays added or taken off (one taken off stays while an agent is kept on it).
- Applying a source's new default while the source is deleted now says it was deleted, with nothing changed, instead of a server error.
- An agent moved onto a source while its new default is applied is checked before it follows it, unless it joined during the last round of checks; then it is kept on its model and named, or counted if it is another account's. The message gives each agent not switched its own reason.
- A model chosen by hand early in the month, after an agent's class ended last month's switch to a cheaper model, now stands for the rest of the month instead of being switched down again.
- An agent still on its budget's cheaper model after the 1st, because its own model could not be put back yet, now says so on its tile and in Alerts, and its budget no longer says the switch lasts "until" the next 1st.
- An agent whose budget was raised or changed in the month it paused it, and which could not be started again yet, now says its pause has ended instead of "its monthly budget is used up".
- While an agent waits for its rebuild onto another AI source, a model suggestion's evidence and its cost badges go by the source it still runs on.
- An agent moved from another Hatchabot, or restored from a download, has its lifetime totals marked as including time on the other machine's AI source.
- Calls an AI source refused during skill Practice are now counted as refused requests in Settings → AI and Usage, and said apart in the model scorecard.

## [2.192.0] — 2026-11-25

### Upgrading
- If `HATCHABOT_IMAGE` in `.env` names a version tag or a digest (`…:2026.9.8`, `…@sha256:…`), Promote is now off and says why: set it to the image's `:latest` (or remove it) and restart Hatchabot first. A candidate under such a pin becomes the default by setting `HATCHABOT_IMAGE` to its tag.
- A tab left open across the upgrade shows "Hatchabot was just upgraded. Reload to finish.": press Reload. The installed app keeps its new scripts at its next online start.
- Going back to an older release by hand (checking out an older tag and restarting, rather than `hatchabot upgrade vX.Y.Z` or `scripts/deploy-release.sh vX.Y.Z`) leaves no record of the rollback, so the next upgrade may put a model on an agent, take one out of its class, or record a budget pause that the newer release had left to do, days late. When you go back by hand, write the time down just before the restart onto the older release (while the newer one still runs), or while no Hatchabot runs: `date -u +%Y-%m-%dT%H:%M:%SZ > data/hatchabot.sqlite.rolled-back` in the install folder (or beside your `HATCHABOT_DB`). Written while the older release runs, it lets go of what that release keeps.
- **Tailscale serve set up before 2.192.0:** Hatchabot moves it to 127.0.0.1:8094 at its first start where Tailscale lets it. Where it does not, `hatchabot doctor` gives the command, `tailscale serve --bg http://127.0.0.1:8094` (with `sudo` if Tailscale says access denied), and the setup guide has **Move it to port 8094**. If another program has port 8094, set `HATCHABOT_PROXY_PORT` to a free port in `.env` and restart.
- **A reverse proxy pointed at port 8080** (Caddy, nginx): point it at 127.0.0.1:8094 (`reverse_proxy 127.0.0.1:8094`) and reload it. Until then everyone behind it shares one sign-in limit; the log says so once a start, and Alerts while it was seen in the last hour. A proxy that runs as Hatchabot's own user is not believed at either port: run it as its own user.
- **Tailscale running as your own user** (a `tailscaled --tun=userspace-networking` you started): serve's address is not believed, and doctor says so. Run tailscaled as root (its system service), or set `HATCHABOT_PROXY_TRUST_UIDS`, knowing that every program of yours can then choose its limit there.
- **Tailscale in a container, or with userspace networking:** run it with a TUN device (`TS_USERSPACE=false` and `/dev/net/tun`); `hatchabot doctor` warns otherwise while serve is set up.
- **On a Mac with Tailscale serve:** every device on your tailnet now shares one sign-in limit, whichever Tailscale app runs; `hatchabot doctor` says so. Nothing to change.
- **Shared hosts:** give each tenant its own `HATCHABOT_PROXY_PORT`, add it to the tenant's nft rule, and point the router at it (docs/shared-host.md).
- `scripts/upgrade.sh` (and `hatchabot upgrade`) has a new exit code, 6: the release an earlier upgrade put back is not up and there was nothing more to do, so no release was tried (docs/install-bundle.md). A script that runs it and treats every nonzero exit as a failed release should treat 6 as "not up, nothing tried".

### Security
- **Each device behind `tailscale serve` has its own sign-in limit, and nothing else on this machine can choose one.** Serve now goes to a listener of its own, 127.0.0.1:8094 (`HATCHABOT_PROXY_PORT`), the only port where X-Forwarded-For is read: its last value, the one Tailscale sets, and only from a program of a user other than Hatchabot's own (tailscaled as root, Caddy). Before, it was read from any program on this machine, so an agent's container under rootless Docker or Docker Desktop could name a new address for every sign-in try, or another device's and lock it out. On a Mac no forwarded address is believed yet, whichever Tailscale app runs, so every tailnet device shares one sign-in limit there. With a tailscaled without a TUN device (userspace networking, the official Tailscale container's default), any device on your tailnet can reach the listener itself and choose its own sign-in limit; `hatchabot doctor` warns while serve is set up.
- **A derived image's lines can no longer hide a `FROM` from Hatchabot's check.** They could, typed here or in an imported agent's file, hide a line that docker reads as an instruction, where Hatchabot read the lines above it otherwise: after a heredoc's closing line such as `CMD\` (from `<<'CMD\'`; from `<< 'CMD\'`, which BuildKit 0.22 and later, in Docker 28.2 and later, open a heredoc at; or from a `<<` split over two lines), or after a line ending in `\\`. A `FROM` there started a build on any image, and that image's own build steps ran with build options Hatchabot never allows, such as a cache shared with every other build on the machine, before the image built could be checked; a `RUN --device` or `RUN --security` line got past the check the same way. Every line is now judged as the start of an instruction, whatever Hatchabot makes of the lines above it, and such lines are refused before anything is built.

### Added
- A management card that a restart cut off (it says ⚠ Interrupted) now has **File it again**: the same change as a new card, for you to confirm once you have checked it did not happen. Nothing is tried again by itself. The new card says where it is (under Alerts, or under Usage → Recommended for a cost or model change) and that what it says is as of when it was first filed. Your management agent is told about these cards when Hatchabot starts, and the card shows for an hour from the restart however long Hatchabot was down.
- Someone already signed in to this Hatchabot who opens a chat-app invitation can choose **Join as <name>**: the agent is then on their home screen, and web chat can be given to them. **Join with <app> only** works as before, and nothing binds the account unless that button is pressed. Someone already on the agent is told so, and the invitation is not used.
- Alerts say when a proxy on this machine still sends visitors to port 8080, where they all share one sign-in limit.

### Changed
- Promote is now refused while HATCHABOT_IMAGE pins the fleet default to a version tag or a digest. It says why and to set HATCHABOT_IMAGE to the image's :latest first, instead of retagging the pin and moving every agent on it at its next rebuild. A base image build under such a pin says it moves `<repo>:latest`, not the fleet default, and a candidate built under it, in the app and in `hatchabot upgrade-image --candidate`, says that setting HATCHABOT_IMAGE to its tag makes it the default. Someone who does not own the machine is told to ask its owner, whose controls these are.
- The candidate gate for a new OpenClaw now runs one practice turn and says at the end whether Practice may move to that release (its tokens read from where Practice reads them and counted once, by their ids) or stays where it is and why; this step only warns and never fails the image.
- At each start Hatchabot points a `tailscale serve` that still lands on its own port at the new listener, on the same address and path, once that listener is open. Where Tailscale refuses, `hatchabot doctor` and the setup guide's **Move it to port 8094** say what to run. A reverse proxy such as Caddy or nginx belongs on 127.0.0.1:8094 too (docs/deploy-gce.md).
- In a derived image's lines, a line that begins as an instruction would (`FROM …`, `RUN --device …`) is now refused even in a heredoc's text or in a line that goes on, with words saying that Hatchabot judges every line as if an instruction began on it, and how to write the line instead. A heredoc's name on an instruction's line must be a plain word such as `EOF`, and a line that goes on ends with one `\`, never two.
- Upgrades and deploys now share one copy of their common steps instead of two kept in step by hand. If a release's scripts folder is missing that file, or it was edited, an upgrade or deploy says so and stops before changing anything.
- Nothing on the page changes: the web app's code is sorted into files by area, and each file's first line says what it holds.
- Releasing: `scripts/release.sh` now stops before tagging when `publish.toml` has changed since the last release, printing the file the publisher's copy must be set to and the releases and fast-lane tags still waiting to publish; `--publisher-copy-matches` (also `hbt release X.Y.Z --publisher-copy-matches`) goes on once the copy matches, and it warns when the last release is not published yet and its `publish.toml` differs from the published one's. Before, the tag stalled at the publisher's gate until the copy was changed. `scripts/promote.sh` stops the same way before asking for the fast lane (`HATCHABOT_PROMOTE_PUBLISHER_COPY_MATCHES=1` goes on).

### Fixed
- A page left open across an upgrade now shows "Hatchabot was just upgraded. Reload to finish." with a Reload button, instead of running a mix of the old and new release's code.
- The installed app now opens offline after an upgrade with all of its scripts, instead of a page that could not start, and two tabs updating it at once no longer leave it without the scripts its page needs.
- An agent whose image can't run Slack or Discord is now told to pin it to an image that can, or, for someone who is not the machine's owner, to ask the owner; not only to promote one.
- `scripts/enable-compressed-swap.sh --zram` is refused while a disk swap is on, and says to use zswap (the default) or to turn the disk swap and its `/etc/fstab` line off first. Before, it turned zswap off and left the disk swap uncompressed, so Hatchabot gave every agent no swap. A run whose final check finds no compressed swap now exits 1 and gives no next steps.
- Running `enable-compressed-swap.sh --zram --zram-size <size>` again now resizes the zram swap it made at once, rather than at the next boot. If the device cannot be switched off (that needs as much free memory as it holds), nothing changes and the script says so; if it is off and cannot be reset, or a later step fails, the script says zram0 is off and how to put it back. Sizes are written to the kernel in bytes, so `1.5G` or `8GiB` gives the size asked for (the kernel read `1.5G` as one page), and a size it cannot read is refused before anything changes. `--undo` also tries a refused reset again, says what it left, and finishes it when run again. A zram device the script did not make is left as it is, and the plan says so.
- `enable-compressed-swap.sh --undo` now offers to remove the `/swapfile` and its `/etc/fstab` line when a later run made them (for example zram first, then zswap). Before, it offered only a swap file made by the first run.
- After a rollback (an upgrade that did not come up, or `hatchabot upgrade` naming an older release) and an upgrade again, Hatchabot no longer acts days or weeks late on a change it had left to make to an agent before the rollback: putting a model on it, taking it out of its class, or recording a budget pause. A rollback from a release that had started leaves beside the database the time that release stopped, and the next start lets go of those. Everything else is kept: a pool bot you declined, a join's watch for a first message, a memory index still to rebuild, AGENTS.md sections still to write, and anything kept after the rollback. If the database refuses, the start goes on without acting on them, logs `holds.rollback_drop_failed`, and lets go of them at the next start. After going back from a release whose kinds of hold the older one does not know, the note stays until that release starts again and lets go of them.
- Backups, uninstall, the restore drill, setup and upgrades now read the end of `.env` as the service does: a last value with an unclosed quote or a trailing backslash is kept, and only spaces and tabs count as blanks.
- An adopt into a running agent takes its first snapshot in the agent's files turn, and its re-point rewrites the files there, each file replaced whole. So a snapshot, a template or a share made meanwhile holds the files from before the re-point or after it, never some of each; one pressed during a re-point waits a few seconds. An adopt whose snapshot can't get that turn within two minutes is refused with nothing changed, and so is one whose agent moved to another machine meanwhile. A setup-values change pressed during an adopt's first snapshot now waits and is refused as busy.
- A snapshot taken before a change of setup values or a pushed definition is listed as "before its setup values or definition changed", not as "manual snapshot".
- On systemd 254 and newer (Ubuntu 24.04), a setting on the line after a comment that ends in a backslash is now read by a backup by hand, the restore drill, uninstall and the rollback note, as the service reads it; older systemd keeps its old rule, and a SYSTEMD_MAJOR set in the caller's environment no longer changes how `.env` is read.
- A release put back after a failed upgrade or deploy, whose restart did not come up, is no longer left down with nothing to try it again. Its record stays, and the next upgrade, deploy or timer tick first asks whether it is serving now: if it is, the record goes and nothing is restarted; if not, it is restarted again, three times in all, and then left for you with a message that names the record and how to clear it. A run going on to another release (the timer's next one, `hatchabot upgrade vX.Y.Z`, the installer, `scripts/deploy-release.sh vX.Y.Z`) goes on instead of stopping at the repair. When there is nothing more to do, the upgrade ends with the new exit code 6, which the channel and latest timers count as no try of a release, and a pin stays; naming by hand the release put back pins it even while it is not up, as before. Whether the release put back is serving is judged by the version its page names, not by any answer at /healthz. A repair tried again no longer puts an older rollback note back over a newer one, and a repair cut off after putting a bundle's files back still leaves the record that restarts it. This holds when the release put back is v2.192.0 or later: an older one's own repair restarts it once and goes on, as before.
- Going back by naming an older release that then does not start now restores the rollback note that was there before, rather than deleting it, and a slow first start after upgrading straight from v2.171.0 or older now writes its rollback note. `uninstall --purge` also removes the note's leftovers (`.prev`, `.tmp`).
- A derived image whose lines write a script or file with a `USER=…` line inside a heredoc now builds, instead of being refused for a USER of its own. A `FROM` line there is still refused: docker could read it as the start of a build on another image, whose own steps would run before Hatchabot can check what was built.
- When another install's database is in the same folder as this one's, the two overwrite each other's files there, the memory search keys among them. A start now says so in the service log, and `hatchabot doctor` fails, with how to separate them: move one database to a folder of its own, copy the files it needs, and restart both. Each start leaves `<database>.uses-this-folder` beside its database for this.
- Adopting a workspace while its agent was busy now answers that the scheduled tasks are put off until it is free, as adopting into a stopped agent does, instead of saying there were none; they are then brought over within 5 minutes instead of an hour.
- Saving a class while an agent joins it, or while it is renamed, no longer asks every agent's machine again: only the agents that changed and the new ones are checked, so a slow runner no longer holds up each try.
- Running the upgrade script by a relative path from outside the install (for example `bash upgrade.sh` in its scripts folder) now works, instead of saying the disk was full.
- On an agent's settings sheet, a slow older answer (its connected accounts, the accounts to attach, its snapshots, or the bot token after Show was pressed twice) no longer replaces a newer one.
- A guest who opens chats quickly can no longer end up with more than eight open at once: a chat that was dropped at the door gave its room back a moment late, and one more could get in meanwhile.
- A save answered after another agent's settings were opened no longer turns on a button there: that agent's Use this for a model stays off until its own AI source change is applied, its own save still under way can't be pressed twice, and its buttons no longer stay greyed out waiting for the first agent's answer.

## [2.191.0] — 2026-11-24

### Upgrading
- Close and reopen the app once to load its new scripts. A proxy or filter in front of Hatchabot must let `/app/` through as it does `/` (docs/troubleshooting.md). Agents need no rebuild.
- Memory search pauses for a few seconds when Hatchabot first starts after the upgrade, while a part of its service is replaced (on a runner, at that service's next start). If the memory for the memory search service (`HATCHABOT_EMBEDDER_MEMORY`) was changed after the service last started, the service now moves to it: on this machine at that first start, on a runner at the first health check (every 5 minutes) that finds it not busy indexing.
- Only one Hatchabot server can run on a database. A second one started on the same database (by hand beside the service, or another copy whose `HATCHABOT_DB` names the same file) does not start, and says why. The lock is an empty file beside the database (`hatchabot.sqlite.lock`): leave it there. If a start says it cannot write that file (one left by a server started with sudo), the message names the file and the command that fixes it.
- Run `hatchabot doctor` after upgrading. It now warns about things that were wrong before but not said: a `#` comment after a value in `.env` (the Linux service reads it as part of the value: put the comment on a line of its own), no `timeout` or `gtimeout` command (on a Mac, `brew install coreutils`), and agents whose memory limits could not be read. It also says when another program answers at Hatchabot's address, and shows the database's schema.
- If Hatchabot serves HTTPS itself (`HATCHABOT_TLS_CERT`) or listens on one address (`HATCHABOT_BIND`), the `hatchabot` command may still ask plain http on the loopback address, and fail. Set `HATCHABOT_URL` in `~/.config/hatchabot/env` to the address the service listens on (`https://localhost:<port>`, or the `HATCHABOT_BIND` address with its port). An upgrade does not change that file, and running setup again writes the line only when there is none.
- The daily security check now counts an agent with no group setting as in groups with its members, as its Telegram bot is, once the bot has let someone in, so most Telegram agents show one level higher. Nothing about the agents changed. The first check after the upgrade is the new starting point: it reports nothing against the earlier release.
- A restart no longer ends a sign-in lockout, or shortens the next one.
- A backup run by hand with a different `HATCHABOT_SECRET_KEY` exported in the shell is refused before it writes anything: unset it, so the run uses the key in `.env`. Uninstalling reads only the install's `.env`: a database, key or backup folder exported in your shell is ignored. A night's backup that finds an agent being moved, restored or imported leaves that agent out and reports the set incomplete; a later night's takes it, and older sets are pruned as usual, each agent's newest copy kept.
- If `.env` sets `HATCHABOT_IMAGE`, setup now fetches that image, from the mirror in `HATCHABOT_IMAGE_REGISTRY`, instead of the default one, keeps an image pinned to a tag, and says when it is missing. Upgrades do the same from your next upgrade on: an upgrade runs the script of the release it starts from. Images built in the app go where the fleet looks for them, whatever `HATCHABOT_IMAGE_REPO` says where the service runs.
- A derived image's lines may now hold only plain text (ordinary letters, digits, punctuation, spaces and tabs) outside `#` comment lines: one saved with other characters keeps running, but is refused at its next rebuild, naming the line; retype the line. The first move of an agent on a derived image to a runner builds that image there once again.
- Scripts that call Hatchabot's API: a body field of the wrong type, or a body that is not an object, now gets a 400 that says what is wrong.
- Going back to 2.190.0 works: what this release adds to the database, the older release ignores. From this release on, the database records what each release changed in it, and a release refuses to start on a database a newer one changed in a way it cannot read, naming the release to install. If you roll back to an older release after this one and then upgrade again:
  - if you adopted a folder into an agent this release made while on the older release, adopting that folder again adds its tasks a second time (the older release keeps no record of them): delete the twins in the agent's Tasks page. An agent the older release made itself is recognised at the next start;
  - an image you imported under this release and rebuilt under the older one is missing the packages its base had: rebuild it after you upgrade;
  - changes that were still waiting for an agent when you went back (a model put off while it was busy, a class it was to leave) are carried out at the first start after you upgrade again.

### Security
- The page runs no inline script. Its script policy is `script-src 'self'` (and Google's sign-in in identity mode), and every script is a file under `/app/`. A proxy that injects scripts into pages must leave Hatchabot's address alone.
- Settings' runtime answer no longer carries the external memory search server's address to members.
- Giving an agent a Google account refuses a "no sending" choice that is not true or false. One sent as text (`"yes"`) was read as letting the agent send mail.
- An image that a move or an import builds from the agent's image recipe (another machine's lines, or a downloaded file's) is used only once it is seen to run as `node`, on its base, with Hatchabot's own labels as its base had them. Otherwise the move or import fails and says why, and nothing takes the image's name.
- Signing out now ends that browser's open consoles and sign-in panels at once, even when the tab that signed out was closed before the answer came. Before, they stayed open until the next check, up to 30 seconds later.
- A locked-out account, a locked-out public address (passwords, sign-in links, invitation codes) and the public limit on wrong guesses now stay in force however many made-up names are tried meanwhile, names with line breaks included. About 12,000 made-up names used to end an account's lockout until a restart.
- A program on the machine that forged forwarded-for addresses shaped like the public address's counts got a hundred sign-in tries instead of ten, and wrote a lockout, a day-long strike and a security record for every address it made up; they now count as ordinary addresses on that side. The public address's strikes are held to the same 10,000 bound as the counts, and a name typed there with a line break in it is recorded as that account.
- An invitation open to anyone, used while its agent sleeps, no longer lets in someone who had already sent the agent's Telegram bot a direct message: Hatchabot asks Telegram who was waiting and passes them over, and never shows you their knock as the person you invited, however else the door is open; you, and anyone already let in on the agent, are never among those passed over. If more than a hundred messages are waiting, or Telegram can't be asked, the agent's timeline says so and the first message is let in, as before. If nobody got in, you're told someone was passed over, rather than that they never messaged.
- A name typed at the sign-in no longer counts against the first-run setup code's tries, and a name starting with `*` no longer gets the ten-fold limit of the shared buckets. A flood of made-up addresses no longer clears the setup code's count.
- A derived image's Dockerfile lines may no longer use `RUN --security` or `RUN --device`, which could run a step outside the build's sandbox or with a device of the machine. RUN's own flags are read as Docker reads them (quotes and escapes taken out, which now covers `--mount` and `--network` too); lines outside `#` comment lines may hold only plain text, and a lone carriage return is refused, so no character Docker reads as a space can hide a flag. A saved image with such a line is refused when it is rebuilt, here or by a move.

### Changed
- The API answers a body field of the wrong type, or a body that is not an object, with a 400 that says what is wrong. Before, some routes failed with a server error (500), read the field as left out, or went ahead. For example, a CLI token is no longer made from a body that is not an object, and a malformed edit of a problem report that is gone is a 400, not a 404. Sign-in, a second factor's password check and Telegram account recovery answer as before.
- The database now records what each release changed in it, and a release refuses to start on a database a newer one changed in a way it cannot read, changing nothing and naming the release to install; on a database a newer release only added to, it runs and logs a warning. `hatchabot doctor` shows the database's schema.
- The server's routes moved out of one file into a file per feature, each with its rules in a service (docs/architecture-map.md says where each is). The move itself changed no path or answer.

### Fixed
- After a restart, these now take effect where they were lost:
  - a model changed on an agent's page, by its class or by its budget, just before the restart, is put on, and is no longer forgotten when the agent's runner cannot be reached at that moment. That model, class limits and a memory budget the agent was still owed are put on as soon as that agent itself is free, not only once every other agent's interrupted work (such as a slow move to another Hatchabot) is settled;
  - an agent that drifted from its class during a class change leaves it;
  - a class's model waiting for a new image is listed as waiting;
  - agents are told a memory cap that changed;
  - a rebuild interrupted after an engine change rebuilds the memory index;
  - an agent whose bot was removed or swapped just before rebuilds when started, instead of running its old container, which still holds the bot it gave back.
- The Hatchabot agent's source search can search again straight after an answer, instead of being told other searches are running.
- A base image build whose log cannot be written (a full or read-only disk) fails and says why, instead of stopping Hatchabot.
- `uninstall.sh --purge` no longer deletes another install's database when two installs keep their databases in the same folder (`hatchabot-data`, `agentclaw-data` or an install's `data/`). It removes only its own database, keeps the folder, and says what it kept and why.
- When Discord or Slack is busy, rate-limiting, down, or out of this machine's reach, checking a bot's or app's token (to park it as a spare, or to use it) no longer counts it as a wrong token: Slack's check now says Slack did not answer and to try again, as Discord's does, and a few tries during an outage no longer use up your token checks, so the retry after it recovers is not refused with "Too many token checks".
- A spare Discord bot or Slack app removed or taken while it was being re-checked no longer comes back in the spare list.
- Two Discord or Slack bot changes at once no longer undo each other and lose a bot.
- Changing a Discord or Slack bot while the agent's machine can't be reached now says so and changes nothing, instead of reporting success and losing the old bot; a change that fails after the agent stopped brings it back on its old bot.
- Changing to a spare Discord bot or Slack app while the platform can't list its rooms no longer closes every room the agent answered in.
- "Own bots only" now also applies when adding Telegram to an existing agent and when changing its bot.
- Turning on "Anyone can knock" now says so when the running bot didn't take the change, instead of showing it on while strangers' messages are still dropped.
- Unlinking your Discord while an agent is moving or rebuilding now waits for it and names it as busy, instead of leaving your Discord approved on the moved copy.
- Renaming a Discord or Slack bot no longer undoes a room setting changed at the same time.
- Deleting, archiving or taking Telegram off an agent with many members no longer hangs for minutes when Telegram is slow.
- Reusing a workspace's bot that is also a spare in the pool is now refused, as pasting its token is.
- Failed copies of the memory search model to a runner no longer leave files open on this machine; many in a row could leave Hatchabot unable to open files.
- Moving or exporting an agent on a custom image while Docker hiccups no longer rebuilds that image elsewhere without its extra packages and messaging plugins; it says to try again.
- A browser that keeps its logins, whose very first start was interrupted, now gets its profile set up on the next start instead of failing every time.
- After a runner's address is pointed at a different machine, moves and removals check which Docker they actually reach.
- A release mirror that answers with something huge instead of the release manifest is cut off at 64 KiB instead of filling Hatchabot's memory.
- A runner added through an SSH config alias (its own HostName, Port or ProxyJump) no longer shows as offline when Docker reaches it fine.
- Two runners on one machine under different SSH users no longer block each other's restores and file edits, or skip each other's check for a leftover writer.
- Usage and rate-limit counts no longer skip calls when reading an agent's log fails part way.
- Retrying or rebuilding an agent whose earlier setup is still running on its files removes that setup first, or says it can't, instead of setting up beside it.
- Deleting an agent whose browser or saved logins Docker wouldn't remove now says so and can be tried again, instead of reporting it deleted.
- A clone keeps its source's model when its AI source offers that model; before, it ran on the source's usual model.
- Adopting an agent that was moved or stopped while its tasks were being carried no longer writes them to the old machine.
- When an adopted agent's old task list cannot be read, Hatchabot keeps trying and then tells you, instead of quietly bringing no tasks.
- On a Mac, adopting an agent restarts OpenClaw's gateway with OpenClaw's own command, and nothing changes if that command is missing.
- Deleting a template import while its setup answers are still being saved is refused for a moment, instead of leaving a saved credential behind.
- A template import cut off by a restart is undone whole (an accepted share returns to the inbox), never left to build without some of its settings.
- Sharing, cloning or sending an agent while its definition is being changed waits for that change, so the copy never mixes old and new files.
- The inbox lists waiting agents quickly, even with many waiting.
- Downloading, moving or importing a large agent no longer stalls the rest of the app while its file is made or read.
- Looking for the folders an adopted agent uses no longer stalls the rest of the app.
- A second Recover context is no longer let in while one is running, after an earlier try found nothing.
- After a refused rebuild, recover-after-switch no longer runs on the old source.
- Recover context holds the agent only while its turn really runs: asks, checkpoints and consults wait for it, and a sleep by hand is refused with a reason (not an error) while it runs and allowed as soon as it ends.
- A proposal whose merge was cut off by a restart goes back on the list.
- Saving a new source without a rebuild keeps the cap on the model that is running.
- An interrupted compaction shows as interrupted, not as running for ever.
- The limit on how many consults run at once now holds when several start together.
- An agent waiting on its own consult stays held.
- A deleted, archived or moved agent's call token is refused, and a deletion during a mesh change no longer brings back its grants or token.
- Last active, unread and Recent no longer jump back after a turn.
- Automatic rebuilds look at activity as it is at that moment.
- Opening a long web chat now reads only the end of its history and uses far less of the agent's memory, and downloading or recovering a long history holds only what fits in the download. Both used time and memory that grew with the whole history.
- Export, Recover context and the context check use far less memory on long histories full of tool calls.
- Waking an agent no longer puts back the old memory limit when you saved a new one as it woke.
- A template with two tasks of the same name now adds the second one on Try again, instead of keeping it waiting for good.
- Removing a private repo and adding it again under the same name now always takes the old deploy key off the agent.
- Joining a class whose shared AI source was just unshared is now refused, instead of leaving the agent on a source it cannot use.
- Changing the machine's default file size limit no longer overwrites a limit you just set on one agent.
- Removing the shared Gemini or search key now says so when it could not be removed, instead of claiming it was.
- Applying a source's new default model no longer undoes a model you chose for an agent while it was applying.
- A scheduled task that had nobody to report to is now pointed at you after your first message, even if it was being quieted at that moment.
- The hourly cost tally no longer stalls the app for seconds on a large fleet.
- Deleting a Claude plan source no longer turns its past usage into billed API cost on the Usage page.
- Moving an agent to a local model no longer removes what it spent before from the cost chart.
- A restart at the wrong moment can no longer lose the quality guard's "switch back" suggestion.
- In Recommended, a stuck agent's "keep the last 200 lines" button is no longer swapped for a slow summary the Hatchabot agent proposed.
- When Docker is slow, the resource view no longer starts a new sample on every refresh; one sample serves everyone until it answers.
- An extra package whose name ends in "-" is refused when you build a base image, because apt reads that as "remove".
- Derived images can be built when Hatchabot uses a runtime image repository other than the default.
- Watching a build's log no longer slows the app when a build has written a very large log, and a huge log still shows its end.
- A base image build that hangs is now stopped completely at its time limit, and stopping or restarting Hatchabot stops a build in progress, so "A base image build is already running" no longer outlasts it.
- Install image no longer copies an image to a runner when it can't tell which CPU either machine has.
- Installing the image on a runner with a different CPU now adds this machine's extra packages to it there, instead of leaving them out; when this machine's image list can't be read just then, it installs nothing and says to try again.
- Install image refuses to put an older OpenClaw on a runner whose agents already run 2026.8 or newer, which would have broken their next rebuild.
- Building an older OpenClaw as the default is refused when agents already run 2026.8 or newer; build it as a candidate instead.
- Rebuilding a base image with extra packages, or an engine-free one, is refused while an agent or class is pinned to it, as the standard image already was.
- An app waiting to install that you change meanwhile now installs with one set of your values, never a mix of the old and new credentials.
- Testing a repo whose host hangs now answers after its time limit, instead of waiting as long as the hung connection lasts.
- Testing a repo with an enormous list of branches and tags no longer holds the whole list in memory; past 64 MB it stops reading and says so.
- Updating an app to a mailbox another agent already runs it on now asks first, even when that agent has the same name as one you confirmed before.
- Replacing an app whose old scheduled tasks would only partly come off now puts them all back; when they can't go back, the agent's page offers to put them back only if nothing of the new app is left, keeps Use the new release or Go back while the new app is switched on, and otherwise says what is left.
- An app update whose new version drops a secret setting no longer shows that old secret in its test output or error.
- A skill instructions update cut off part way (the agent or machine stopped) no longer leaves every later preview and change saying another file action is running.
- Applying setup values that fail part way with a timeout now puts both files back, so "Nothing was changed" is true.
- Applying setup values no longer brings back Google accounts, folders or peers you've since removed from an agent, or drops ones you've added.
- Restoring a snapshot now brings back the setup fields its files were written for, keeps any field the agent's description still uses, and keeps the fields in their order, so Setup values asks for the right ones and no longer leaves {{placeholders}} in the files.
- Adopting an agent no longer drops a scheduled task that looks like one the agent already has but goes to another chat or comes from another bot, and adopting the same folder again (or a retry) no longer adds a task twice after its copy was pointed at your chat or console.
- A problem report now hides a password or key that was changed while the report was being put together.
- The access overview no longer shows a removed member as gone when the agent's chat is open to everybody.
- Verify now no longer keeps what it found in an agent that was moved, rebuilt or stopped while it looked; it says so instead.
- Deleting a Google connection now revokes it at Google unless another account here really shares its grant (same Google Cloud project).
- Reconnecting a Google account while it is being deleted no longer loses the new connection.
- Back up now no longer stays "running" for good when Docker stops answering: each step has a time limit, the run is stopped after 6 hours, and a stopped run never marks the next one finished.
- The restore drill no longer hangs when Docker stops answering: each of its Docker calls has a time limit, and it says Docker did not answer and ends. A drill stopped at its time limit always ends, even when Docker does not answer its clean-up, and says when a restore took too long.
- A backup no longer saves an agent half-restored: an agent being restored, imported or moved is left out of that night's set, and says so; older sets are still pruned, each agent's newest copy kept.
- Restoring an older backup no longer gives an agent back a Google account that was deleted since.
- Re-running setup on an install whose Docker is named in .env (rootless Docker, a tenant's daemon) now checks that daemon, instead of stopping with "docker is installed but not usable by this user".
- Hatchabot now starts even when Docker accepts its startup check and never answers, so the app comes up and can show the Docker problem.
- A fresh bundle install no longer deletes an existing folder named after the install with .partial on the end (for example ~/hatchabot.partial), and an install stopped part-way no longer leaves its copy beside the install.
- Installing or relinking Hatchabot no longer replaces another program you already had at ~/.local/bin/hbt (use the full command, hatchabot) or at ~/.local/bin/hatchabot (it says so and stops); the launcher left by the rename from AgentClaw is still replaced.
- When an upgrade moves to a newer OpenClaw it now fetches the runtime image your install is set to use (HATCHABOT_IMAGE), from the mirror it names (HATCHABOT_IMAGE_REGISTRY), instead of the default one; an image pinned to a tag is left as it is.
- Two restarts or setups at once no longer both reinstall the dependencies over each other; the second waits for the first and then finds them up to date. An upgrade also knows another one is running whatever time zone each was started in.
- Text you type in the operator profile while it saves is no longer erased when the save finishes, and opening the tab again during a save no longer brings back the old text.
- Picking another core file in the editor now asks before it replaces changes you have not saved.
- Find rooms no longer puts one agent's group chats into another agent's Telegram room when you switch agents while it looks.
- For a guest, the chat picked last now opens, even when an earlier pick answers later.
- When a derived image's build log can't be read, the page now waits longer between tries instead of asking again at once in a loop.
- Adopting an agent no longer deletes it, and takes its bot offline, when the app briefly can't read it or copy its workspace after the bot was handed over.
- Joining an agent by an invite while it is asleep now works: the agent is woken and your first message is let in. An invite that names its person, or someone already on another of your agents, waits for a stopped agent to be started, up to a week and across a restart; an invite that names nobody is refused while the agent is stopped, and stays good to use once it runs.
- `hatchabot move` and `hatchabot embedder --host` now refuse a machine name two machines share and list their ids, instead of acting on whichever machine came first.
- `--timeout` now ends a CLI wait on time even when the server takes a request and never answers it, and a very long timeout no longer breaks the wait.
- The AgentClaw-to-Hatchabot migration now refuses before changing anything when it can't ask systemd about the old service or a backup of it is running, stops the old service before writing anything, and stops, moving nothing, when the old service does not stop; a run that fails after the stop says how to start AgentClaw again.
- The AgentClaw-to-Hatchabot migration now refuses when another Hatchabot install is already where it would go, instead of overwriting that install's settings and secret key; running it again after a run of its own that stopped part way still works.
- Removing an install that has lost its secret key with `--purge --backups` no longer deletes backup sets another install made in a shared backup folder.
- Uninstalling now goes by the install's .env alone: a key, database or backup folder exported in your shell (another install's, say) is ignored, so a purge can no longer delete another install's backups or database.
- A backup run by hand now saves the secret key the service actually uses, so a key written with a $ reference (Mac), a # (Linux) or an escaped trailing space no longer gives a backup whose credentials can't be decrypted; a run with another key exported in the shell is refused before anything is written, and Back up now warns when .env's key was changed under the running service.
- A Markdown file full of indented code fences that never close no longer stalls Hatchabot while it is read.
- A malformed web page the management agent opens can no longer hold up the whole app while its text is taken out.
- Tidying .env no longer reorders it when a value uses another setting inside quotes, which could change a password: inside single quotes within double quotes, or inside `${…}`, `$(…)` or backticks within double quotes. A value in bash's `$'…'` quoting leaves the file as it is.
- A console upgraded from OpenClaw 2026.7 no longer sits on "Approve this browser" with nothing to approve.
- An embedding call that never finishes sending is ended after 60 seconds, and no longer holds a memory-search slot for five minutes.
- When the management agent's lockdown is loosened, its key is suspended even if the first attempt fails.
- A management agent rebuilt during a lockdown check keeps its new key.
- Public access no longer counts automatic upgrades that are set up for a different Hatchabot install of the same user.
- Replacing your authenticator app can no longer leave you with no app at all when saving fails.
- At the public address, a sign-out Hatchabot can't save is now refused, so you can try again, instead of quietly not holding after a restart.
- At the public address, a second-factor check you just passed is no longer asked for again because a slower page request finished after it.
- Sign-in lockouts, and how long the next one lasts, now outlive a restart, so a restart no longer gives a guesser ten more tries.
- The app's offline copy no longer keeps a script from a newer release under an older release's name.
- A change you confirmed that a restart cut off now says "Interrupted" on its card, instead of vanishing as if it had been done.
- An adopt of a workspace cut off part way (by a restart during the copy, or a copy that failed) now leaves the agent stopped, and Start refuses it until you choose on its page: Adopt again, or Start it as it is when the folder can no longer be copied from. You can still delete it. An adopt whose copy was whole but whose start failed keeps the agent, and a start a restart cut off is made at the next start of Hatchabot, unless you started or stopped the agent meanwhile.
- What a skill's Practice spends now counts as the agent's own use: toward its budget and spike warnings, in its source's tokens (a Claude plan's too), and in its Usage, shown as practice. Practice waits while a budget pauses the agent, or once it has spent the budget it is paused at.
- Removing a runner while the runtime image is being installed on it now waits for the install to finish, instead of removing the runner while the copy goes on there untracked; Install image is refused on a runner that is being removed.
- Draining a runner no longer marks an agent stopped that moved to another machine while the drain was stopping the others.
- Adding the same runner twice at once, with its address written two ways (a trailing slash, a capital letter), now adds it once.
- The runtime status asks npm once when many people look at the same time, instead of once per viewer, and an npm check that failed is tried again after five minutes, instead of hiding "upgrade available" for an hour.
- A base image built as the new default is made the default only if, when it finishes, no agent that runs the default has moved past it and it can run with the memory search settings you have. Otherwise it is kept as a candidate and you are told why. With the runtime image pinned in HATCHABOT_IMAGE, a default build no longer replaces the pinned image, and Promote and Install image now also check agents pinned to that tag.
- Several pages loading an image's capabilities at once now start one probe container, not one each.
- Agent consoles now open on a runner added by an ssh alias with an underscore in it.
- Status → Resources now counts agents made before the rename, and clearing their peaks clears their cap hits too.
- A spare Telegram bot taken by an agent while its idle name was being set keeps the agent's name, instead of ending up called "Hatchabot (unassigned)".
- A Telegram bot's goodbye to a deleted or archived agent's members now goes out before the bot can serve another agent, so its chats no longer read "this bot is now …" followed by "it will not reply here any more".
- Adding a Telegram bot that is refused because the agent got busy gives a spare back to the pool, instead of leaving it counted as in use; a bot of your own that you pasted stays yours, and pasting it again works.
- Taking a spare Discord bot or Slack app keeps the servers it was known to be in when the platform does not list them just then, and a spare removed meanwhile is refused instead of connected.
- Turning "Anyone can knock" on while the agent rebuilds now takes effect when the rebuild ends, instead of at the next rebuild; if its bot does not take the change then, the agent's timeline says so.
- Change bot onto a spare Discord bot or Slack app tells the people it served before that it now belongs to a different agent.
- The Telegram card shows the agent's own file limit instead of always 50 MB.
- A channel card says when its bot's new name is queued and when it will be tried again.
- After Change bot, the Telegram card shows the new bot's name at once instead of the old one for ten minutes.
- Re-check on a Telegram card during a Telegram outage or rate limit says to try again, instead of telling you to replace a working token.
- A Telegram invite no longer lets strangers' knocks through on Discord or Slack, or keeps their doors open.
- Several open dashboards asking for the same agent's join requests now share one read of its container.
- Savings counts the evening of the last day of a month in that month, not the next, when the machine is west of UTC.
- The quality guard offers to switch back when a change made things worse, even when the source names the old model another way.
- The quality guard reaches every model change that made things worse, however many came before it.
- A model change's verdict covers only its own time, even on an agent with a long history of switches.
- The usage trend keeps today's use and cost after your last agent is deleted.
- A source's refused calls are counted once, even when a usage pass is interrupted.
- A day's cost on the usage trend stays what it was when an agent later moves to a dearer model.
- Taking away someone's access hides that agent's cost from them at once.
- Usage bills an agent to the source it still runs on until its source switch is rebuilt, in the live reading and on the usage trend.
- The loop watcher keeps working when a loop comes back after many others.
- A usage spike is still told when the loop that was to explain it ends before its message went out, and is then shown as told on your chat.
- A cost suggestion for an agent you archived stays in your cards, where you can answer it.
- Practice runs' spend shows in the fleet usage, the cost badges, the At API prices chart, the request counts, and Recommended's spike and loop costs.
- Settings → AI reads each agent's usage once, not once per source; the loop watcher reads each household's agents once per pass; and Usage → Savings opens quickly on a long history of model changes.
- Adopting an agent whose bot was handed over, and which then failed to start, keeps the agent and its bot, on the page and with `hatchabot adopt`, so you can retry it from its card; both say how to finish the adopt and what a Retry does.
- Adopting with a pasted BotFather token now uses that bot, not a spare one from the bot pool.
- The password manager is offered the username and password that actually signed in.
- The join page shows a web-chat join that went through even when signing in right after it fails.
- A web-chat message sent while the conversation is still loading no longer shows twice.
- Previewing a text file that has grown large shows its first 2 MB instead of loading all of it.
- The sign-in screen no longer comes back right after you sign in.
- On an install with Google sign-in, people with a password account can change their own password and recovery code.
- An invite that can't be checked for a moment says so, with Try again, instead of calling the link invalid.
- A Slack or Discord join with no link tells you where to find the agent, instead of saying it isn't running.
- Opening an agent's voice settings no longer marks its unread replies as read.
- A guest's unread mark clears once they've read their conversation.
- A console slow to connect the first time leaves the Approve button, instead of only OpenClaw's command-line steps.
- Auto placement skips a runner that is offline, and says so when every runner is.
- On a Mac, the steps to hand a bot over to an adopted agent give OpenClaw's own gateway restart command.
- A derived image is reported built only once its whole build log is written. A build that runs out of time stops everything it started and ends on time, even when its log can't be written; one that can't start leaves no temporary files behind; and stopping or restarting Hatchabot stops a derived image build under way, even one still starting.
- Build logs no longer grow without limit: each keeps its first and last lines (4 MB at most), the logs of the two builds before it are kept beside it, and deleting a derived image deletes its logs.
- A derived image whose lines would make it run as root, start from another image, or set Hatchabot's own labels (`org.hatchabot.…`, `hatchabot.…`) now fails its build, and your agents keep the image they had. A line that plainly sets one of those labels is refused as you save it. The owner's notice quotes only what docker printed as its output; Hatchabot's own reasons are said as such.
- A clone cut off by a restart is now undone whole, and says to clone it again, instead of being left with only some of its credentials.
- A clone or a download of an agent its budget had moved to a cheaper model now keeps the model you chose; a clone says when its AI source doesn't offer your model.
- Forgetting another Hatchabot whose token can't be removed now says so and keeps it listed to try again, instead of reporting it forgotten.
- A definition push that fails part way now puts back a child's file even when its failed write had landed, and leaves alone one that was never written.
- A clone or import in progress now counts once against the agent limit, so another agent that fits is no longer refused meanwhile.
- Bringing in agents on Linux no longer waits forever on a stuck OpenClaw gateway restart; a failed restart says the bots are already off and how to finish.
- A template whose scheduled task has no schedule, a cron expression that can't run, or a time zone that isn't one is now refused, naming the task, before an agent is made from it; a clone or a copy refused for one says which task stopped it.
- Scheduled tasks on @daily, @hourly, @weekly, @monthly or @yearly can now be added and edited in the app, and copied with their agent.
- Importing a template with a machine-login Claude Max source onto a runner is now refused up front, as Create refuses it.
- Exporting, importing and accepting templates no longer holds up the rest of the app while files are compressed or unpacked, and only two files are unpacked at once.
- A sleeping agent whose Telegram is slow to answer no longer delays waking the others when a message arrives.
- The automatic rebuild check now looks at a few agents at a time instead of every container at once, and one check runs at a time.
- Taking over a hand-built agent's bot while Telegram is off there but the bot's account is still on now says exactly that, and gives the one command that switches the account off; an account name edited by hand is described in words instead of printed into a command.
- The full log shows the agent you picked, even when you change it before the last one answered.
- An offline runner or a late backup stays on the machine line and in Alerts when one read of the machine fails.
- A member who joined on Discord or Slack shows as linked there, not "hasn't messaged yet".
- Check health shows the agent whose sheet is open, not a slower check of the last one.
- Saving one budget or alert row keeps what you typed in the others, and two rows saved one after the other both show what was saved.
- The setup guide no longer wipes a token you are pasting every few seconds.
- The dashboard stops reading the Discord and Slack spare-bot lists on every poll (about 900 requests an hour per tab).
- The dashboard reads who is knocking in one request, not one per agent; a request let in or turned away leaves the page at once.
- A join request turned away no longer comes back for half a minute when the requests were being read at that moment.
- Pinning an image rebuilds an agent that woke since the page last looked, after asking.
- Viewed by Status, a section of different states is named for what they share (Failed or blocked, Busy, Waiting on you, Not running or out of reach), not the first agent's state.
- A second window that stays open follows a sign-in as someone else in another window at its next poll, and never shows the next person's agents under the last person's name meanwhile.
- Installing or inspecting an App from the same git address twice at once no longer fails one of them, and a clone cut off part way no longer leaves the address unreadable until its cache is cleared, whatever language the machine's git speaks.
- A mirror folder left half made inside another git repository no longer has its fetch change that repository's branches, and a mirror is no longer removed when a check of it could not run.
- Inspecting an App, or pressing Update when there is nothing new, no longer packs its whole repository. Inspect still refuses code over the 100 MB limit before anything is made for it: it counts the most the code can take from its file list, and packs it to be sure when attributes could change its size.
- Code over an App's 100 MB limit is now refused as "The code is over 100 MB; apps are limited to 100 MB." instead of "git archive failed: " with no reason; a release is packed as its commit holds it, whatever this machine's git settings do to line endings, and a pack that runs out of time says it timed out.
- Update on an App says when it could not read its settings in the agent, instead of saying there is nothing new while a bot or owner field may be out of date. A config.json that is JSON but not an object of settings (`[]`, `5`, `null`) is now refused by an install and by Update, instead of being replaced with the defaults or failing with "Cannot convert undefined or null to object".
- An App install or update that fails after its scheduled tasks went on now says which tasks are on and which step failed, and waits for you to keep the new release or go back, instead of saying nothing changed while its new tasks ran the old code. An old-release clear-out that fails after an install has finished is only logged, and the install stands.
- Choosing Use the new release after a replaced App was left waiting now takes the old App's scheduled tasks off, so the two Apps no longer both run on the same account.
- Clearing out an App's old releases after an install no longer removes the live release when a file in its releases folder has a blank line in its name. Only release folders are counted or removed, half-unpacked folders are cleared, and an unpack that fails no longer leaves one behind.
- Adding a public repo to a running agent clones just that repo, instead of refreshing every repo the agent already has.
- Opening a Files folder with thousands of files is faster and no longer holds up the server while it sorts.
- Uploading a large file in Files no longer makes several copies of it in the server's memory first.
- The storage sweep keeps an agent's last measurement when du could not count all of its volume (an unreadable folder, or a timeout), and measures it again on the next sweep. A short count no longer replaces a real one or clears a disk warning, and files that go away while it counts (a busy volume) do not fail it.
- The security check counts an agent with no group setting as in groups with its members, as its Telegram bot is, once the bot admits someone; most Telegram agents show one level higher after the upgrade.
- The daily security check reports a new powerful capability (sending email, a read-write host folder, its own browser with kept logins) as a change, even when the agent's exposure was already high. The first check after upgrading is the new baseline: nothing is reported against the earlier release's snapshot.
- The daily security check runs for the machine's owner even before they have an agent.
- Activity lists a move or restore even when more rebuilds than its rows came after it.
- `hatchabot doctor` says how many agents' memory limits could not be read, and warns, instead of "none drifted" with nothing read. Agents on a runner that is not answering (asleep or offline), and stopped agents whose container Docker says is not there yet, are said without a warning.
- An agent's health shows "Config lint: not checked" when its settings check gave no usable answer, instead of "0 checks clean", and Check all no longer calls the settings clean while any could not be checked.
- Report a problem looks a symptom up in an index of the playbook instead of scanning every entry for each phrase, and a draft's known problems use the same cached copy instead of reading the playbook on each view. A long symptom no longer holds the server.
- A problem report includes an agent's recent failures however many ordinary lines other agents logged since.
- A held restore's Put back, and a restore cut off before anything changed, say when the agent could not be started again ("…so it is stopped: start it once its machine answers"), instead of "as it was".
- A backup set of more than 500 volumes keeps its whole list of captured volumes, so an archive past the 500th can be restored from an incomplete set.
- A passed restore drill counts as proof for an agent with a long volume name, and for every volume of a set of more than 500.
- Choosing the manager's AI source as the default for new agents, or for the helper calls, no longer takes away its Talk network access.
- "Use for links" puts the address it writes in force at once, as its answer says, also when the server started with another HATCHABOT_PUBLIC_URL that the .env no longer names: the page, invitations and reset links name it, and the origin check for older browsers and the sign-in cookie's https check accept it, without a restart. Sign-in links, where they are on, still check the address the server started with (or none) until a restart, and Use for links now says a restart is needed there. Over an address the .env still names it refuses, as before.
- An agent whose budget pause has ended but whose start on the 1st failed shows as paused, with what it spent that month (for the machine's budget, the whole machine's to the machine's owner only, the agent's own to anyone else), saying Hatchabot tries again each pass; Start ends that pause too.
- After a restore, the next build makes the weekly token review again when the backup is older than the task, and writes its current wording over an older copy's.
- Moving or importing an agent on a derived or `-plus-` image rebuilds it only on an image there built the way its base was (the same OpenClaw, Node line, engine and messaging plugins), and judges the agent's OpenClaw by that image. When there is none, it says what differs and how to build one, and builds nothing. An imported image's base packages no longer count against your lines' 8,000 characters and travel on after a Rebuild, and an import whose images change or can't be read while it runs says to try again.
- A copy exported from a fleet whose images have another name (`HATCHABOT_IMAGE`) now imports, under this fleet's names. An image already here of that name is used only when it is the copy's own; otherwise the import asks, and offers to rebuild this machine's own image of it when its last build failed.
- A derived image's lines may give a command its own `--network-timeout` or `--mount-point` options. Only `RUN --network` and `RUN --mount` themselves are refused.
- A derived build stopped or timed out just as its image was being named now finishes naming it and reports what it did, instead of "Build timed out." for an image already in place. One stopped with the service after its image was named is recorded as built.
- Deleting a derived image, or a version or candidate runtime image, also removes the image a stopped build left under its `-check` name, so it no longer lives on unseen. When docker can't remove it, the Delete changes nothing and says why.
- Attaching a Google account to an agent that was deleted meanwhile now fails, instead of leaving the account on the deleted agent.
- Removing a Google connection no longer leaves its stored token behind for good when the secret store fails to delete it: Hatchabot tries again every ten minutes and after a restart.
- Disconnecting a Google account when Google doesn't answer now keeps trying to remove Hatchabot's access every ten minutes; after seven days and at least a day of tries, it deletes the token and tells you on your chat app how many times it asked and to remove the access by hand.
- When the last two household accounts holding the same Google account disconnect it at the same time, Hatchabot's access at Google is now revoked, instead of being kept for each other and never revoked.
- Connecting a Google account while another household account is disconnecting the same one no longer leaves the new connection with a token Google has already ended.
- An agent with more than 500 conversations now has its stale Claude login pins cleared even when reading a later batch of its conversations fails.
- A Google (Gemini) source now offers every model its key can use, not only the first page of Google's list.
- Adding a local model server that has no models pulled yet now says to pull one first, instead of saving a source that cannot answer.
- An ask to an agent that fails or times out no longer marks the agent's unread messages as read.
- A distillation whose master is deleted while the child is writing now says so, instead of reporting a proposal nobody can review.
- While an agent waits for the rebuild that switches its AI source, its context cap, the Cap menu in Usage → Context now and the "Cap it" recommendation all go by the source it still runs.
- Saving a new default model that would leave a source's list over 16 models, once the models its held agents stay on are counted, is now refused with what you can do to make it fit, with models other accounts' agents keep counted apart, instead of saving a list the editor then refused.
- If the rename migration stops part way after the new service was started or the database was moved, it now tells you not to start AgentClaw again, because the two would run the same agents, and says so only then (a service still starting "may be starting"). When it stopped between moving the database and linking its old path, it says to link it first.
- Building a candidate image with extra packages and without its own memory search engine now gets a tag of its own (`<version>-lite-plus-<packages>`), instead of replacing the image with the same packages and its engine.
- `hatchabot doctor` now says when another program answers where Hatchabot should, instead of reporting the control plane healthy. It knows Hatchabot by its version comment, meta tag or header (behind a proxy that strips comments too), says an answer such as a 404 or 500 with its status instead of "not answering", reads at most a megabyte of a page so a large or malformed one cannot stall it, and prints a page's version only when it looks like one.
- `hatchabot doctor` no longer reports "No backup set yet" when the backup folder holds a stray file or an unreadable folder named like a date beside good sets, and names a set it cannot read that is newer than the last one it read (one a backup run with sudo made, say).
- On a fleet whose runtime image is in another repository, `hatchabot image pin`, `try` and `promote` with a bare version or image name now use that repository, instead of `hatchabot-runtime`.
- A fleet whose default image is pinned by digest (`HATCHABOT_IMAGE=hatchabot-runtime@sha256:…`) names its images in `hatchabot-runtime` again: `hatchabot image pin/try`, derived images, Promote and Delete, the runtime image list, the base build and an imported agent's image used the name `hatchabot-runtime@sha256`, which no image can have.
- `hatchabot upgrade-image` builds into the repository the service's `.env` names (`HATCHABOT_IMAGE`), not the shell's, and prints the tag the build really writes, such as `<version>-lite` with `--no-engine`, in its candidate and promote hints.
- `hatchabot image derive` and `image rebuild` stop following a build after `--timeout` minutes (60 by default), the request that starts it included, saying the build goes on and what `image log` and `image list` show, instead of waiting forever on a server that stopped answering.
- The rename migration refuses at the start when `~/hatchabot-backups` is a link that leads nowhere, instead of failing half way.
- Recent no longer reads the same conversations every minute and throws them away when an agent has had more than 40 in a week (scheduled tasks, say).
- A web chat's history now shows two different pictures the agent sent seconds apart as two replies, not one; a picture's delivery copy recorded in the same second is still one reply.
- Deleting an agent now frees the conversation lists the server kept in memory for it.
- Letting someone in when the agent's waiting requests could not be read now says "Couldn't read the requests waiting at the agent's door just now — try again in a moment." instead of "That request is no longer pending. Ask them to message again.", also for a plain approve or turn-away on an agent with two apps (which sent a Discord code to Telegram). A pairing store that is busy or damaged counts as a read that failed, not as nobody knocking, so a knock the owner was already told of is not pushed again, and one app's unreadable store no longer stops the owner being told of another app's knock.
- Copying a Telegram invite now says so when the agent's door could not be opened for the new person, instead of reporting it open for half an hour; two quick presses no longer close the window the second reported open.
- Joining through a named invite no longer hangs for up to a minute when Telegram can't be reached; the person's first message is checked instead.
- Starting an agent's browser no longer waits for a slow browser build on another machine.
- The minute's browser cleanup on a machine with many browsers no longer reads the whole fleet once per browser.
- Clicking Back twice quickly in an agent's browser panel now goes back two pages, not one.
- 35 more events in the Setup log and Checks → Logs read in plain words instead of raw names.
- On a Mac with Homebrew's coreutils, the nightly backup and the restore drill now put a time limit on every Docker call (they looked only for `timeout`, which Homebrew installs as `gtimeout`), and `hatchabot doctor` says when there is neither.
- Nightly backups prune old sets again after the last agent is deleted, and on an install whose only agents failed their first start. While no agent is known (a new machine using the old one's key and backups folder, before its database is restored), each volume's newest copy is kept.
- A restore drill run by hand now reads `.env` the way the service and the backup do, so it finds the same backups folder when a value has a `#` in it (Linux) or a `$VARIABLE` (Mac).
- A restore drill that was killed no longer blocks later drills once the system gives its process number to another program; one whose start time reads differently after the clock was changed still holds its lock for as long as a drill can run.
- `uninstall --purge` now names what the app kept beside its database, the memory search service's keys among them, when that database is in a folder of your own. It still leaves them in place.
- `uninstall --purge` now stops and says what to do when `.env` names no database (or there is no `.env`) but the shell's `HATCHABOT_DB` names one that exists, instead of deleting the key that database needs; a purge with no database says none of the install's agents were found or removed, not that they are gone.
- An upgrade now replaces a runtime image that carries no OpenClaw version (an old or hand-built one) with this release's, as setup already did.
- An upgrade, a deploy (`hbt deploy`) and a bundle install's upgrade now wait for an install of the dependencies already running in the folder (a restart's) before moving them aside, instead of moving a half-installed set. A rollback that cannot get them back in time leaves the old release's dependencies set aside, says what to run next, and the next upgrade or deploy puts them back first.
- Setup and upgrade now check and fetch the runtime image named in `HATCHABOT_IMAGE`, from the mirror in `HATCHABOT_IMAGE_REGISTRY`, reading `.env` exactly as the service does; setup no longer always fetches the default one. A pinned image is kept, or named when it is missing.
- Setup now points the `hatchabot` command at the address the service listens on: https when Hatchabot serves TLS itself, and the address in `HATCHABOT_BIND`.
- The agent list asks a local model server once for what it has loaded, not once for every agent on it.
- When OpenClaw refuses to approve a browser for the console, approves only some of the browsers waiting, or cannot be asked which are waiting, Hatchabot now says so or brings the Approve button back, instead of reporting success and leaving you on OpenClaw's pairing screen; approving from two tabs at once no longer shows a failure or "Nothing is waiting".
- Copying, exporting, sending or deriving an agent while its files are being changed now says it is busy (try again when it ends), as other busy refusals do.
- Re-check on a spare Telegram bot no longer tells you to delete it when Telegram is rate-limiting or having an outage; it says the bot was not checked and to try again.
- The bot inventory shows bots as unknown, not dead, while Telegram is rate-limiting or down, so no healthy spare is offered for removal.
- Deleting, archiving, stopping or moving away an agent on a runner, or removing the runner, now closes the connection Hatchabot opened for its console.
- Adding or checking a runner looks for the image your agents actually run when HATCHABOT_IMAGE is set, not hatchabot-runtime:latest.
- Images built from the app always land where the fleet looks for them, even if HATCHABOT_IMAGE_REPO is set where the service runs.
- A proposal that names many agents, such as setting an agent's peers, now reads your agents once, not once per name.
- Cancel on a card now answers at once, even while another card's change, such as a rebuild, is still running.
- The management agent can no longer file more than 20 open cards by asking for two changes at once.
- A card the management agent files for a suggestion you put off with Not now now shows in the home screen's list, instead of nowhere.
- Failed sign-ins with made-up usernames no longer fill the database: at most 500 are kept across a restart, and every real account's lockout always is.
- Changing your password at the public address no longer signs you out when another request was still loading.
- Sorting a group by last activity reads only that group's agents, several at a time, so it no longer waits on agents in other groups or on runners that are asleep.
- An icon you choose while automatic icons are being picked (Redo icons too) is kept, and the result counts only the icons it actually set.
- Saving the memory for the memory search service restarts the service on this machine, and now says when it could not be restarted, instead of reporting the setting applied. The engine now moves to a changed limit, on runners too: at the service's next start, or at the first health check (every 5 minutes) that finds it not busy indexing, however long a re-index keeps it busy; Restart does it at once. If it cannot be moved, memory search keeps serving on the old limit. A start that cannot remove the old engine now says so instead of reporting it started.
- Testing web search on an agent that has its own Brave key no longer counts the test against the fleet key's monthly credit and cost.
- Moving every agent back to its own memory search engine checks each runtime image once instead of once per agent, so it answers much sooner on a large fleet.
- The memory search door no longer keeps rate-limit records for agents that were deleted or re-keyed.
- Editing a scheduled task while its agent is being moved to another machine, or restored from a copy, now asks you to try again instead of changing the agent's old copy.
- "Forgot password?" says a reset link was sent only when a bot took it: one Telegram refused (the bot blocked, the chat not found) was logged as sent. A refused message now goes to the next bot the person is linked on, then a Discord bot; when every one surely refused, the new link is withdrawn and one they had still works. A message that timed out, lost its connection once sent, or was answered by a gateway error page (a 502 or 504) may still arrive: its link stays good. All the tries of one ask share the 8 seconds the single try had.
- The People page no longer keeps deleted agents' conversation readings in memory until a restart.
- "Let them in again" stays for a member who joined on a chat app and was then given web chat, and reopens the app they joined with; an invite from before a removal no longer counts, so someone removed and let back in for web chat alone is asked for their @handle.
- "People you already know" shows someone known on Telegram and Discord once, and no longer offers them for an agent they are already on.
- Task notifications called off at the last moment no longer use up the hourly allowance of phone notifications.
- The management agent's connections are no longer turned away because of earlier ones that hung up while being checked.
- Disconnecting agents from each other now removes every connection even while the secret store is failing, instead of stopping halfway.
- Reconnecting a Google account with an OAuth client of another Google Cloud project now ends the old token's access at Google.
- A container left behind by a model copy is now cleaned up, instead of keeping an old runtime image on disk for good; a slow model copy on a runner is no longer cut off by that cleanup.
- Creating or rebuilding an agent after the agents' Docker network was pruned now makes the network again, instead of failing until Hatchabot is restarted, including when two agents are created or rebuilt at the same moment.
- An agent's logs now show errors where they happened, not all gathered after the rest.
- When the link to a runner drops during a download or an export, the copy left reading on the runner is now removed, instead of holding the agent's files until it ends.
- Adding the same runner, AI source or agent twice while the first add is still slow now answers "already being added" until the first is done, and closing the tab of an add no longer keeps its name taken for ten minutes after it finished.
- A Start cut off by a restart now still finishes what follows it: a Google account or repo source removed while the agent was stopped is taken off its volume, and its setup hook and template tasks still run.
- An operator profile saved just before a restart now reaches every running agent afterwards, not only those the push had reached before it, including one whose container is still coming up after a reboot; the same goes for other changes that rewrite an agent's managed AGENTS.md sections.
- An agent a monthly budget paused just as Hatchabot restarted is now started again on the 1st like any other budget pause, instead of being left stopped as if stopped by hand.
- A new agent's owner, or someone let in by an invite, who writes to its bot for the first time just after Hatchabot restarted is now recognized as that person, instead of showing up as a stranger's request to approve. A restart no longer lengthens or reopens an invite's window; when one ran out while Hatchabot was down, the owner is told.
- Adding a local model server now accepts a model by its plain name (such as `llama3`) when the server lists it as `llama3:latest`, as Ollama does, and such a model shows as loaded when it is.
- An agent that this Hatchabot's monthly budget only moved to a cheaper model no longer shows as paused by that budget.
- The management agent's web search reads a malformed results page quickly, instead of holding up Hatchabot for seconds.
- Practice now says which OpenClaw version it was refused for and the one it runs on; on an older one it says to rebuild the agent onto the current image.
- An adopt whose bot hand-over gets no answer, on the page or with `hatchabot adopt`, no longer deletes the agent when the server may have taken the bot: it checks, and keeps the agent when it cannot tell.
- A browser is remembered as approved for an agent's console only once it really was, so a slow first load still gets the Approve button later.
- `hatchabot doctor` now warns about a setting with a # comment after its value in .env, which the Linux service reads as part of the value while the Mac's service and restart.sh drop it.
- A machine following the latest release no longer gives up on a new release after about 80 minutes while it keeps failing to put back a deploy that was cut off, and no longer deploys it on every tick meanwhile: the release keeps its wait, and one set aside stays aside.
- When Hatchabot serves HTTPS itself with a self-signed or locally made certificate, the hatchabot command on that machine now works instead of failing with 'fetch failed'; it trusts that one certificate, at the install's own address only.
- Moving to a new machine with the old backups folder no longer prunes the old machine's backup sets once one agent has been made there before its database is restored; `hatchabot doctor` lists such sets with their size.
- Two package lists that differ only in a dash, such as 'python3 pip' and 'python3-pip', now build runtime images with different tags, so building one no longer replaces the image agents use for the other; a package with a + (such as g++) now gets a tag Docker accepts.
- Adding a runner when ssh-keygen could not read its key (stopped, crashed, or the key readable by others) now says why and to keep the key, instead of telling you to remove a good key.
- A Recommended action taken from a page that closed before the answer came now still shows on the agent's timeline.
- A second Hatchabot server started on the same database (by hand, next to the service) now refuses to start and says why. Before, it swept secrets the running server was still using and marked its operations as cut off. A server that crashed does not stop the next start, and a lock file left by a server run with sudo is named, with the fix.
- After a restart, a budget's switch to a cheaper model that the agent's runtime refuses is undone. The agent gets its own model back and the budget's next pass tries again. Before, the cheaper model stayed on the record.
- After a restart, every agent ticked when a source's default model changed gets the new default, including those the change had not reached yet. A bulk switch with "recover after" whose rebuild had not started still recovers the conversation once the agent is rebuilt.
- An empty memory setting for memory search or for agents (`HATCHABOT_EMBEDDER_MEMORY=` or `HATCHABOT_AGENT_MEMORY=` in .env) now means the default limit (2g and 3g). Before, memory search would not start, or an agent with no limit of its own could not be created.
- A fleet whose runtime image is in a registry with a port (`registry.example:5000/runtime`) can now make agents, pin images to agents and classes, import derived images, pull a version base, and promote, inspect and delete its image tags; the web app shows the tag, not `5000/…`.
- `hatchabot upgrade-image` asks the app's own build check before it builds: it refuses a tag agents or classes are pinned to, or a default the agents already on 2026.8 or newer could not read, as Settings does. Signed out, or not the machine's owner, it is refused; a service it cannot ask is warned of before and after the build.
- Moving an agent pinned to an image no longer takes a runner's own different image of the same name. One is taken when it has the same files, or when either is from before the build-inputs label, and refused, and left as it is, only when both labels show it was built another way (settings written another way, such as plugins in another order, count as the same); the move dialog gives the reason. A derived image now carries a stamp of its base, lines and packages: the copy on the runner is used only when its stamp matches and it is built on the same OpenClaw and engine, otherwise it is built there again; a copy from an older release is built once, and used as it is only when that build cannot run.
- A sleeping or stopped agent whose network a `docker network prune` removed now starts: it is put back on the agents network, made again. Before, its start failed until it was rebuilt. An agent found on no network is put back before it starts, a management agent only on its own internal network, or the start says to Rebuild.
- `hatchabot delete --no-recycle` deletes an agent without parking its bot in the Bot pool, so an adopt that was kept and retried can be finished from the command line; a Telegram, Discord or Slack bot leased from a pool still goes back to it. Delete no longer fetches the bot's token, and its note says what becomes of the bot.
- A nightly backup now tries its saved key on the backed-up credentials. If the key reads none of them, the set says incomplete and no older set is removed, since neither the backup nor the running service could read them. The restore drill passes when the key reads any of them.
- Installing the runtime image on a runner with another kind of CPU now says how the image it got differs from this machine's (its memory search engine, Node, or built-in messaging plugins), since only extra packages can be rebuilt there.

## [2.190.0] — 2026-11-19

### Upgrading
- Close and reopen the app to load the new console. Agents need no rebuild.

### Added
- **The console can be resized.** On a computer, drag its left or right side, its bottom, or a bottom corner; it stays centred and grows up to the window. The size is remembered in that browser, and a double-click on an edge returns to the usual size. Phones keep their fitted layout.

### Changed
- The console's top bar shows the agent's settings and its Telegram, Slack and Discord links as icons alone, leaving more room for the agent's name and tabs. Each keeps its name for hover and for screen readers.

### Fixed
- The backup and privacy-check test suites, which run real scripts in a sandbox, allow bounded time on busy runners instead of failing a release check on a five-second limit. Their assertions are unchanged.

## [2.189.0] — 2026-11-16

### Upgrading
- Existing agents can use Set up Talk without a rebuild unless they need a newly saved shared key. A configured result is not proof of a working call; microphone, provider and playback acceptance remain real-device checks before promotion.

### Added
- **Advanced → Voice → Set up Talk** configures the selected agent as its Talk owner and reuses the runtime's existing voice credentials. Provider, model, speaker and transport choices are preserved. Setup checks the configuration revision and rereads uncertain writes before reporting a result.
- Missing voice credentials have a direct **Voice key settings** path. A shared Gemini key reaches existing agents after Rebuild; supported Google/OpenAI source credentials can also be used. Setup never starts recording or creates a provider voice session.
- The manager can explicitly authorize its detected Google or OpenAI voice provider through its restricted network. Only fixed provider hosts are allowed, including OpenAI's browser OAuth broker; the grant is tied to its owner, runtime, machine and AI source.

### Fixed
- Backup run-status integration tests allow bounded time for real subprocess startup on busy runners, avoiding false release failures while retaining their backup assertions.
- The invitation access browser test controls clipboard completion so accelerated test time cannot cause a false release failure; the real copy and access-request paths remain covered.
- New and rebuilt agents on compatible OpenClaw 2026.9.8+ runtimes default an unset Talk owner to their own agent ID. Existing authored Talk settings are preserved; this optional setup change does not force rebuilds.
- Voice readiness verifies the intended Talk agent and stable applied configuration. Read and setup results are discarded after session, ownership, runtime or source changes. Missing credentials remain distinct from an unavailable runtime or a pending configuration reload.

## [2.188.1] — 2026-11-16

### Upgrading
- Close and reopen the app and existing console tabs to load the layout and rendering fixes. Agents need no rebuild.
- Temporary move archives now have a separate folder for each database. Legacy unmarked folders are preserved because their owner cannot be established; see the troubleshooting guide before removing a retained copy.

### Fixed
- The installed phone console keeps its header clear of the status bar, respects safe areas in portrait and landscape, and fits above the keyboard. The agent switcher scrolls to its selected entry, and malformed remembered tabs no longer prevent opening a console.
- Activity grouping shows agents active in the last hour before agents with unread messages.
- Browser input preserves complete pasted text and Unicode characters, bounds queued requests by encoded byte size, and avoids excessive merged scroll commands. Hostnames with explicit ports work, and stalled browser relay startup or shutdown has a deadline.
- Delayed report, channel setup, icon suggestion, reorder and archive-inspector responses cannot overwrite newer views. Completed manager suggestions keep an in-progress second-factor dialog visible.
- Skill history handles escaped instructions and repeated failed updates, preserves customized rollback status, and refuses detached directory writes. Practice output preserves UTF-8 and retains its lifecycle lock after abnormal execution exits.
- Console math handles Markdown strikethrough, quoted formulas and indented equation rows. Compatibility assets are inserted outside inert HTML, and rebasing preserves inline script bytes and their CSP hashes.
- Imports initialize their records atomically, clean up thrown image-build failures and exclude concurrent builds of the same image. Exports refuse missing configured deploy keys; restore failures keep recovery held until the runtime is confirmed stopped.
- File operations preserve newline-containing names, reject failed folder measurements and directory destinations, and use exclusive staging. Backup pruning coordinates stale-lock takeover, and move-copy cleanup stays within its database namespace.

### Security
- Console synchronization rechecks current access, owner, runtime and provider. Guest roster fallbacks remain scoped to the shared agent, and failed demotions or malformed gateway messages cannot silently succeed or escape as unhandled rejections.
- Fresh invitations do not restore revoked elevated roles. Channel admission checks room grants, revocation removes both supported approval identity spellings, and overlapping policy writes cannot suppress the next access-policy repair.
- Scheduled-task reads, maintenance and notifications recheck ownership and runtime context after waits. Current task state takes precedence over stale embedded run state.

### Validation
- The audit reached 50 confirmed bugs, each with regression coverage and a troubleshooting entry. The Activity-order change is tracked separately. All 7,068 tests and 376 browser checks passed, along with type, web and kit checks. Physical iPhone and live-runtime acceptance remain deployment checks before channel promotion.

## [2.188.0] — 2026-11-15

### Upgrading
- Reload or close and reopen existing console tabs to load math rendering. Agents need no rebuild. Direct OpenClaw pages and messaging apps use their own renderers.

### Added
- Assistant equations in Hatchabot's embedded OpenClaw console render with locally bundled KaTeX after a response finishes. Inline and display math use the original message source, preserving LaTeX escapes, subscripts and matrix rows. Owner and shared-agent consoles receive the same rendering.
- Code, ordinary currency and user messages keep their existing display. Invalid, ambiguous or unsupported formulas remain readable source. Math assets require console access; rendering grants no additional tools or external-resource access.

## [2.187.0] — 2026-11-15

### Added
- **Advanced → Skills** offers seven curated instruction packs with per-agent selection: Google Workspace, research, browser workflows, writing, planning, Jira, and image generation. Setup guidance explains which accounts, tools or providers are needed; selecting a skill grants no additional access.
- **Check availability** reports instruction visibility and configured prerequisites without starting an agent or claiming a successful external task.
- **Preview, update and try** compares installed instructions with the catalog, detects customization, preserves previous files for rollback, and refuses stale updates. Rebuilds keep edited files; replacing a customized file requires an explicit choice.
- **Practice tasks** use installed instructions and sample data in a separate read-only workspace. They report observed reads and available usage information, with a time limit and response-token setting. They do not test external integrations, and metered AI charges still apply.

### Fixed
- Shared agent instructions explain Code Mode skill discovery, shell commands and delayed-result polling for all agents. Templates and full transfers retain curated selections; failed moves and restore recovery preserve or invalidate the applied selection accurately.
- Skill previews, changes and practice results remain tied to the originating owner, session and runtime. File changes use revision checks, guarded paths and retained rollback history.

### For developers
- Added a registered live skills acceptance runner and nine isolated scenarios against pinned OpenClaw protocol modules. Real-model and external-service acceptance remains a live-install validation step before promotion.

## [2.186.0] — 2026-11-15

### Upgrading
- Reopen an agent's console after upgrading to load the Talk fixes. Browser sidecars update automatically; each machine builds the changed browser image once. Existing agents need Rebuild only when applying a changed shared Gemini key, as before.

### Added
- **An owner's agent settings now include Advanced → Voice.** Check the running agent's Talk configuration, open its voice settings, and try its own conversation. The card distinguishes configuration readiness from a tested call and explains HTTPS, microphone permission and choosing the intended Talk Agent. Real microphone, provider, playback and interruption acceptance remains required; see docs/voice.md.

### Security
- **Sharing rechecks identities, ownership and runtime state after slow operations.** Pairing and known-member admission cannot leave partial grants or inconsistent owner identities. Exports, clones and definition pushes stop when their source or destination changes ownership or runtime.
- **Console requests and connections recheck access through logout, revocation and runtime changes.** Delayed private responses and device approvals stay tied to their original session and agent; canceled voice offers also cancel their upstream requests.
- **Chromium sets its private-address fence in the same network namespace it uses.** Startup then drops its user, group and all capabilities before launching the browser, closing a restart race in the previous separate fence setup. Failed inspection or removal prevents replacement, and saved profiles are checked for ownership before use or deletion.

### Fixed
- OpenAI brokered Talk offers reach the selected agent's console proxy. Switching console tabs stops active or starting Talk; closing a pending console does not reopen it, and delayed approvals cannot reload another agent's console.
- Sharing screens, invitations, copy drafts, inbox replies and browser-login controls retain their originating account and view. Delayed replies cannot overwrite a newer draft, reveal signed-out data or act on another invitation.
- An old invitation dialog's queued close event no longer cancels a newer invitation request already waiting to open.
- Browser sweeps discard obsolete startup requests and recheck saved profiles before cleanup. Browser details discard stale private site history after access or runtime changes.
- Shared Gemini-key settings explain that saving a key does not apply it to existing agents or prove voice works; those agents need Rebuild, and a Google AI profile's own key takes precedence.

### For developers
- Regression coverage includes delayed sharing and console requests, browser startup and profile races, and real-page voice/session controls. Live audio acceptance and the changed startup/fence on real Docker remain required before promotion.
- The overlapping-import UI test waits for its actual file read and drains pending imports during cleanup, so Chrome's virtual clock cannot end it early and leak a setup dialog into the next scenario.
- Second-factor UI tests wait for observable prompts and media events across native file/response reads, and cancel pending prompts during cleanup. Slow browser I/O no longer creates a false prompt timeout.
- Knowledge-pack checks reuse source-file reads within a run, retaining every path, symbol and release assertion without repeatedly loading large files for each troubleshooting entry.
- Shell-based release and uninstall integration tests allow 30 seconds for their sandboxed subprocess workflows on a busy machine. Behavioral assertions and child-process limits are unchanged.

## [2.185.1] — 2026-11-14

### Upgrading
- If an identity installation has no recorded owner yet, set `HATCHABOT_OWNER_EMAIL` to the intended owner's Google address before that account signs in. Existing recorded owners need no new setting; without a recorded owner or this setting, legacy data stays under dev-owner until ownership is established.

### Security
- **The browser's private-address fence no longer exempts every port on Docker's DNS address.** Only DNS traffic is exempted; IPv6's unspecified address is blocked too. Existing browser sidecars with the old fence are replaced automatically.
- **Browser sign-in panels recheck who may use them.** A panel closes when its session, owner or runtime changes; delayed browser and account reads cannot restore stale state after logout or an account change.
- **Identity sign-in checks certificate deadlines, malformed tokens and admission rules consistently.** Email-addressed shares require a verified Google identity; a password account with an email-shaped username cannot claim them. Pending shares previously attached to such an account can be reclaimed by the verified identity.
- **The first Google owner is explicit.** On an identity install without an existing owner, set `HATCHABOT_OWNER_EMAIL` to the owner's verified Google email. Existing pinned owners and owners already recorded for the local host keep ownership. A one-time migration also restores leftover legacy records to an established owner, and signing in with an existing browser session retries unfinished adoption.

### Fixed
- **Scheduled-task changes survive interruptions without enabling duplicate tasks.** Trigger permission changes remain pending until their runtime update succeeds; task transitions retain their recovery record and provenance. Delayed task reads and saves no longer overwrite newer edits or toggles.
- **Budgets preserve newer choices and confirm that an agent has stopped.** A failed stop or cheaper-model retry no longer erases a model chosen meanwhile, and budgets recheck each agent before acting. Partial usage reads retain accounting already collected.
- **Agent lifecycle operations check current state before committing.** Adoption requires the old runtime to stop; claims retain their own approval window; restoring an archived agent holds its lifecycle lock while reclaiming bots; moves recheck configuration and machine access. A held move can recover its intact source after the removed-copy confirmation. Concurrent limit changes and starts use the same limits queue.
- **Core-file uploads share the normal write queue and update saved templates only after a successful write.** Uploads validate UTF-8 and the core-file size limit, and expired queued writes cannot execute later. Imported data sources, repositories and folder mounts also reject invalid names while retaining cleanup for legacy entries.
- **Web chat retries use message receipts and gateway idempotency to avoid duplicate sends.** Incomplete transcript reads cannot incorrectly prove that a message was never sent.
- **Overlapping dialogs preserve work already in progress.** Import and setup dialogs keep their existing state, and asking the manager for an image respects the second-factor dialog.
- **Install and upgrade downloads have bounded waits and retries.** Following a release can repair an already-installed version, rename health checks time out, and backups honor a saved foreign backup key.

### For developers
- App integration and backup-decryption regression tests allow more time for their real local subprocesses on a busy CI runner; their behavioral assertions are unchanged.
- The phone status-bar layout test uses the browser harness's explicit frame delivery, so Chrome's virtual-time mode cannot stall it before its layout checks run.
- Volume-writer retry tests advance a controlled clock, so slow subprocess startup cannot accidentally expire the grace period being tested.

## [2.185.0] — 2026-11-13

### Added
- **Keep its logins: an agent's browser can stay signed in through restarts.** Agent page → Advanced → Browser → **Keep its logins** keeps what you sign it in to through **Sign in to a site** on this machine, through restarts, sleeps, rebuilds and new browser images, until you forget it. Off by default. Before it goes on, the app says what it means and names everyone who can steer the agent: the people who can message it, a Telegram group it is open to, the agents that may consult it. Each of them could ask a signed-in agent to act as you there, and so could a page that tricks it. Sign it in only where you would let it act for you (docs/browser.md, "Keep its logins").
- **Forget logins** (beside the switch, or `hatchabot browser "<agent>" forget`) starts its browser again signed in nowhere and deletes what it kept from the machine. The Browser row shows that it keeps logins, how much space they take, and the sites you signed it in to, with the day. `hatchabot browser "<agent>"` says the same.

### Security
- Kept logins are never in a nightly backup, a download, a template or a clone: a backup is files anyone with the disk can read, and the cookies in it work like passwords. Moving an agent to another machine or another Hatchabot does not carry them; archiving or deleting it, switching its browser off, or `uninstall --purge` deletes them.
- Alerts counts a browser that keeps logins as a powerful capability, like sending email: "its own browser, keeps logins".

### For developers
- Each kept profile is a Docker volume labelled `hatchabot.role=browser-logins`, named for the agent's container and an id the agent's record holds; Forget gives a new id, so the old profile is never mounted again, and the browser sweep deletes it once its machine answers. Before anything ends such a browser, the provider closes it with `Browser.close` from the agent's container so Chromium writes its profile (src/orchestrator/browser.ts, src/providers/localDockerProvider.ts).
- New routes: PUT and DELETE `/v1/agents/:id/browser/logins` (the owner only; switching on or off is a step-up at the public address).
- The `browser` live test adds scenario B3b: a sign-in that outlives an agent restart, and is gone after Forget logins.

## [2.184.0] — 2026-11-13

### Added
- **Sign in to a site, in the agent's own browser.** Agent page → Advanced → Browser → **Sign in to a site…** shows its browser live: type an address, then click and type in the page yourself, to sign it in, type a two-step code, or get past a cookie banner or a CAPTCHA it is stuck on. Then the agent carries on, signed in. On a phone, tap a box in the page and type in the box under it; a finger dragged scrolls. A sign-in lasts until the agent restarts: nothing of it is kept on disk, in backups or in downloads. While it lasts, the agent can act as you on that site, so sign it in only where you would let it act for you (docs/browser.md, "Sign in to a site").
- It is held tight: the agent's owner only (at the public address, with the second factor again); only over an encrypted connection (https, the tailnet, or the machine itself), since what you type is a password; it reaches the browser through Hatchabot's own Docker connection, nothing published; the page's clicks and typing become the browser's commands from a fixed list that reads no cookies and runs no script; nothing typed is stored or logged; it closes after ten minutes with no input. An agent on a runner works the same way.

### For developers
- The `browser` live test signs a test agent in to a public demo login page through the panel's routes and checks that the agent's own tool then sees the signed-in page (scenario B2d).
- Saved logins (Keep its logins) are the next part of HB-0680 (docs/browser-logins-design.md).

## [2.183.0] — 2026-11-13

### Added
- **A menu on an agent's icon.** Right-click one of your agents on the home screen (or press the menu key, or Shift+F10, on it) for Open, Settings, Stop or Start, Rebuild, Archive… and Delete…, without opening the agent first. On a phone, press and hold an icon and let go without moving it; holding and moving still drags it, as before. Each entry asks what the agent page's own button asks: rebuilding a running agent, archiving and deleting still confirm.

## [2.182.0] — 2026-11-12

### Security
- **A web page can no longer send an agent's browser to a private address on its own.** OpenClaw refuses a private address (your LAN, this machine, the tailnet) that the agent asks for, but it watches page loads only while the agent is acting on a page. A page whose own timer moved it to a LAN address afterwards reached that address. Nothing came back to the agent, but the request landed. Chromium now runs as a user of its own, and before it starts Hatchabot sets a firewall rule, in the network it shares with the agent, that keeps that user off private addresses. The agent itself keeps its reach, for example to a model on your LAN. The browser image changes, so each machine builds it again once (a minute or two) and its running browsers are replaced. Where the rule cannot be set, the browser does not start: see the troubleshooting entry "browser fence failed".

### Added
- **`hatchabot doctor` says which Chromium the agents' browsers run**, and warns when one still runs an older image or when the browser image is over 30 days old.

### Documented
- docs/browser.md: what a browsing task costs, measured with a model driving: 0.3 to 3.5 million tokens per task, mostly the conversation read again from the prompt cache. OpenClaw's "efficient" page reads saved no clear amount (89% of the default's tokens over three tasks, each kind of read leaving one task undone), so the default stays. A browser full to its memory limit slows rather than fails, and in real use its tabs did not pile up.

### For developers
- The `browser` live test checks it on a real install (scenario B2c).
- `scripts/browser-cost.mjs` waits for the agent after its restart, logs the browser's open tabs and memory, and runs part of the measurement with `--only` and `--modes`.

## [2.181.0] — 2026-11-11

### Added
- **An agent's browser says which Chromium it runs**: on the agent's Advanced tab and in `hatchabot browser "<agent>"`.

### Changed
- **The agents' browser gets a current Chromium with a release, instead of keeping the one from the day its image was first built.** A machine built the browser image once and never again, so its Chromium missed every later security fix. The image file now carries a refresh date; this release moves it, so each machine builds the image again within a minute of upgrading (a minute or two, once) and its running browsers are replaced. A release whose date is over 14 days old is refused. The image a new build replaces is removed (about a gigabyte each).

### For developers
- `scripts/browser-cost.mjs` measures what three browsing tasks cost in tokens with OpenClaw's default page reads against its "efficient" ones. It spends real AI turns; docs/browser.md.

## [2.180.0] — 2026-11-11

### Changed
- **An agent's own browser no longer runs scripts the model writes.** OpenClaw's default let the model run any JavaScript in a page, including what the page told it to run. With the browser on, that is now off, at the agent's next rebuild. It still reads pages, clicks, types and fills in forms. See docs/browser.md and the troubleshooting entry "act:evaluate is disabled by config".
- **Its idle tabs are closed.** Open tabs are what fills a browser's memory: measured, a browser just started holds 160 MB, with eleven pages open the whole 1 GB, and with them closed 250 MB.

### Fixed
- **Alerts left an agent's browser out of what it can do**, and Settings said the runtime had "no browser automation". Alerts now lists "its own browser" on the agent's line; Settings points to the agent's Advanced → Browser.

### Documented
- docs/browser.md: what a page read costs (up to 40,000 characters), why OpenClaw's smaller "efficient" read is not the default, the browser's memory numbers, and why `browser.ssrfPolicy` must stay unset (written, OpenClaw 2026.9.8 opens no site with a name).

## [2.179.1] — 2026-11-11

### Fixed
- **On OpenClaw 2026.9 an agent could not pick some of its AI source's models.** Fable, Opus 5.5 or Sonnet 5.5 could be missing from its `/model` menu, though the source listed them. From 2026.9, OpenClaw offers only the models on its own allowlist, which its upgrade filled once from the models the agent had then, and Hatchabot never wrote it. A rebuild, a model change in the app and a saved source list now write the allowlist from the source. A model change writes it before the model, so the agent no longer runs a model its own menu leaves out. An agent already affected gets the fix at its next rebuild, model change or save of its source's list. Older OpenClaw has no allowlist, and nothing is written there.
- **A model added to an AI source reached its agents only at their next rebuild.** A saved list is now written to each of the source's agents at once, one after another. An agent whose model is about to change gets the list with the rebuild that change waits for.
- **Fable 5.2 had no price**, so its use counted toward no cost or budget, and **Sonnet 5.5's cache reads were priced at twice what Anthropic charges.** Fable 5.2 is now $8 in and $40 out per million tokens, with cache reads at $0.20; Sonnet 5.5's cache reads are $0.10. Prices were checked against Anthropic's pricing page on 2026-11-11.
- **A Claude source's "Add a model" menu offered the same model twice**, with and without a date (`claude-haiku-4-5` and `claude-haiku-4-5-20251001`), and each took one of the 16 places on the list. The menu now offers each model once and says when the list is full. **⟳ Sync** adds what fits and names the rest, where it used to fail on a long list.
- A test of the owner's first greeting gave the code 60 ms of wall-clock time and failed on a busy CI machine with no code at fault; it now allows 5 seconds.

## [2.179.0] — 2026-11-10

### Added
- **Share an agent with someone already on this Hatchabot, no link.** In the agent's **Sharing** → **Members**, pick them from **Share with someone on this Hatchabot…** and press **Share**: the agent is on their home screen straight away, to chat with on the web with a member's rights, as a web chat link would give them. Each person is marked **Google** or **password**, because a Google sign-in and a password account are two separate accounts even under one email. The machine's owner sees everyone who signs in here; anyone else sees only the machine's owner and the people they already share with.

### Fixed
- **A web chat link on a Google sign-in install could only be used with Google.** Someone with a username and password there had no way to join, and someone already signed in had to sign in again. The page now offers the password form wherever password accounts sign in, and **Join as …** when the browser is signed in already. On your own agent it says so.
- **The invite page was always dark.** It now follows the app's light or dark setting, with the app's egg and wordmark.

### Changed
- **The invite dialog's web chat text is two short sentences**, and Members → **Invite…** says it is for someone new.

## [2.178.3] — 2026-11-09

### Removed
- **The console's New tab button.** It opened the same conversation again in another browser tab, while the console stayed open in this one. To bookmark a console, or come back to it with a reload, use the address bar: it shows the console's own address (`…/#console=<agent>`) while the console is open. To open another agent, use **＋** in the console.

## [2.178.2] — 2026-11-09

### Changed
- **Settings → Messaging shows one app at a time.** Telegram, Slack and Discord were stacked in one long scroll. A **Show** list at the top of the tab now picks one of them; only it is shown, and only it is loaded. The tab opens on the app you looked at last (Telegram the first time), and a link that names an app opens on that app.

## [2.178.1] — 2026-11-09

### Fixed
- **An icon's tooltip no longer gets in the way of dragging the icon to another group.** It ran to about twenty lines for a busy agent and, low on the screen, was pushed up over the icon itself and the groups around it. It also stayed up while the icon was pressed. Now:
  - it says the same in fewer lines: the model and uptime on one line, the cost as "≈ $31/wk at API prices (≈ $134/mo)", a shorter restart note, the last message cut to two lines, and at most three alerts, then "+N more on its page";
  - it is a little wider, so fewer lines wrap;
  - it opens above the icon when there is no room below, never over it;
  - pressing an icon hides it, so the groups stay in sight while you drag.
- A test that reads all of the code took longer than its 5 seconds on a busy CI machine and failed a pull request that changed no code; it now allows 30.

## [2.178.0] — 2026-11-08

Fixes from a deep audit of v2.177.0, a look at every screen on a phone, and the code-scanning alerts on the public repo. Changes made at the same moment no longer undo each other or mix agents up, answers say what really happened, upgrades and backups tell the machine's faults from a release's, and every screen fits a phone 360 px wide.

### Changed
- **Why Hatchabot now leads with an API key.** The pitch, README, feature tour and AI sources notes no longer present a Claude Max plan's setup-token as the basis of a fleet. Anthropic's terms for Claude Code ask other software to use an API key, and the plans' limits assume one person's use, so an API key is the dependable source; a subscription source stays for those who have checked the current terms. Connect the AI and Add AI source say the same. The pitch also no longer claims other assistants lack memory, tools or scheduled tasks.

### Upgrading
- **Snapshots taken by hand** are refused while a rebuild, move, archive, restore, or app update or rollback is replacing the agent's files ("It is busy (a rebuild); take the snapshot when that ends."). If a Rebuild is pressed while a snapshot reads the files, the rebuild goes ahead and the snapshot is not stored ("A rebuild or restore started while the snapshot read its files; take it again."). Setup values, a pushed definition, a snapshot restore, a file save and a proposal merge wait for a snapshot taken by hand. After two minutes they are refused ("Another change to its files is still running; try again when it ends.") and do not run later.
- **Deleting an AI source** that an agent is switching to is refused for a moment ("An agent is switching to it; try again in a moment."). A switch, Restore or move from another Hatchabot to a source deleted meanwhile is refused ("That AI source was deleted meanwhile"), and nothing is changed or made.
- **Start** rebuilds a stopped agent whose peers changed while it was stopped, so it can consult them. A sleeping agent still wakes for a message as it was. It takes new peers at its next Start or Rebuild, and its card says its peers changed.
- **A model change is refused when the agent's runtime cannot use the model it would end up on.** This covers clearing its model back to the source's default, giving it a class that sets only a source, and pinning it to an older image. The message says why. Pick a model its runtime accepts, or give it a newer runtime image.
- **An agent's own memory cap or swap allowance that its container refuses is no longer saved.** The change answers with an error. On a runner that is asleep, the value is kept for the agent's next start, and the page says so.
- **Switching an agent's AI source is refused while a move or rebuild of it waits for you** ("Choose what to do"). This applies on its AI tab and through a class that sets a source. "Switch these agents" already refused it.
- **Class changes:** if you change an agent by hand while a class change is applying, your change stays, and the agent may leave the class. A class change that keeps meeting other changes is refused after three tries, with nothing changed: "The class or its members kept changing while this applied." Putting an agent in a class is refused if the agent was changed while it joined.
- **Files edits, settings and adopts** can now be refused while something else is writing the agent's files. The messages are "an earlier copy is still writing to the agent's files", "a restore is running on this agent's files; try again when it ends", and "couldn't check what else is writing to its files; try again". Nothing is written: try again in a minute, or once the restore ends. When Docker cannot say what is writing there, the write goes ahead and the agent's activity says so.
- **Push to children** now skips a child whose AGENTS.md has a code fence that does not close the way it opens, above its Data sources or Google accounts. The child's line says what to fix. When the fence is in the master's AGENTS.md, the message names the master, and children with their own section of that name are skipped. Fix the fence and push again.
- **First-contact windows** (the wait for a new bot's owner or an invited guest to write first) now count only while the agent is up. A window for a named guest waits for a stopped agent, for up to a week. A window open to anyone ends at most an hour after it opened, even if the agent was down all that time: open a new one once the agent is up.
- **Brave searches this month** counts searches made with an agent's own Brave key apart from the fleet key's, starting at the upgrade. The month of the upgrade still shows some of them in the Brave column. A key saved or removed in the Environment tab counts from the agent's next rebuild.
- **Backup folders shared by two installs:** a set made by another install, or by this one under an earlier key, is now labelled "made by another install, or under an earlier key" in Settings → Backups. It has no Delete, is never this install's newest set, and restoring an agent from it asks first (`hatchabot backups restore <agent> <date> --yes --other-key` on the command line). After a reinstall your older sets carry this label. That is expected: delete their dated folders by hand once you no longer want them.
- **A full disk no longer counts against a release.** Neither does a folder in the install's own places that this user cannot write (the install, its state folder, npm's cache). The channel timers wait and say why, an hour at most while only the disk is at fault, and never set the release aside for it. A write refused anywhere else, such as `/usr/local`, still counts against the release.
- **Upgrades refuse when something is in the way.** A file, a link or a folder where the upgrade lock, the channel file or a pin's record goes is named ("… is in the way"), and nothing changes. Remove it and run the upgrade again.
- **Turning on accounts:** the first account to sign in now takes over everything the shared password owned, settings, budgets and alerts among them. With family accounts only the machine's owner (account #1) takes it. A member who signs in first does not, and the log says the data "is held for the account that signed in first". Upgrade before you turn on accounts.
- **`hatchabot doctor`** checks the service as its `.env` sets it up: its address, port and HTTPS, its Docker, its database and folders. Your shell's settings play no part. To check another address, pass `--url`.
- **`hatchabot adopt --reuse-bot`** no longer takes a spare pool bot. It hands over the workspace's own bot, and stops, removing the new agent, if the agent does not wait for that bot. `hatchabot adopt` copies the workspace only into an agent that runs.
- **The CLI with a server of v2.177 or before:** when that server still asks for a bot token 30 seconds after it got one, `hatchabot create` and `hatchabot adopt` stop and leave the agent to finish, and name `hatchabot setup-log <id>` to watch it. Upgrade the server too, so the CLI can tell a refused token from a slow setup.
- **Web chat guests can have 8 chats open at once,** across all agents. Opening one more closes their least recently used chat, if it has sat unused for 2 minutes and no answer is on its way to it. That tab shows "opened in another tab", and it is closed only once the new chat has opened. With none to close, the new chat is refused: "you have 8 chats open; close one". A tab left on a phone that slept for 10 minutes or more can always make room.
- **A guest's chat now closes, with a reason, instead of growing Hatchabot's memory.** This happens when their browser takes nothing for 60 seconds, or sends part of a message and then nothing for 60 seconds. It also happens when one message takes over 10 minutes to send (a 32 MB attachment needs about 55 KB/s), or when their open chats together hold more than 160 MB ("your open chats hold too much at once"). A chat the agent has not accepted within 30 seconds is closed too. The browser's console shows the reason.
- **At the public address, a guest's open tab now stays active only through what the guest does:** sending a message or uploading. The page's own background checks no longer count, so a tab left unused reaches the idle limit.
- **Rebuild all** now also marks each stopped or sleeping agent that a rebuild would change: an image older than the fleet default, or a model or peer change waiting. The agent stays down and is rebuilt when it next starts, so that start takes longer. An agent already current is left as it is. Bulk actions → **Rebuild** works the same way, and skips an agent that was never built or has moved to another machine.

### Fixed: agents
- **Snapshots** no longer hold a SOUL.md from one moment and an AGENTS.md from another. A snapshot taken by hand and a change to the agent's files take turns, and each keeps the setup values that go with its files. A snapshot that waited is refused if the agent was archived, stopped or deleted meanwhile. Don't restore a mixed snapshot from before: take a new one.
- **Apply values and Reset** no longer bring back an old description. If a description changed meanwhile is too long for the new values, it is left as it is, and the page says "Values applied, but ⚠ …". A change that waited its turn works from the agent as it is then: a SOUL.md saved meanwhile is kept, a field a push added meanwhile keeps its value, and a Reset puts back only the fields it showed. A pushed definition keeps the values a child was given meanwhile. Restoring a snapshot of an agent that moved while the restore waited is refused ("It moved while this waited; restore again."). A push works on four children at a time and lists any it could not reach as not pushed.
- **Peers:** an agent connected to others, or whose peer was deleted, while it was stopped can consult them after Start. The bulk Connect's answer names agents that are asleep and says when they take the change. It no longer names an agent deleted while it worked.
- **A learning merged into a master's playbook** is no longer added twice when the first merge's answer was lost and the merge was tried again.
- **A waiting app install** (Install when ready) keeps its passwords and keys when a second install request for that agent is refused, so it no longer fails after Unarchive. A task's "tell me on my phone" changes only when the edit sent with it took.
- **Removing a runner** removes its finished one-shot containers first, which can hold a copy of an agent's archive, and says so when it cannot.
- **The Hatchabot agent** says what really happened. A start that is a rebuild is followed to its end, and a failure is reported with its reason. A backup that could not start says "⚠ Failed" with the reason. A clone names the credentials, data sources and memory files the copy did not get.
- **An agent knows its memory cap after a class changes it.** The "Memory budget" section of its AGENTS.md was only rewritten when you set its own cap. Now any change of its cap rewrites that section: joining or leaving a class, a class edited or deleted, or a model or source change that takes it out of one. Nothing else in the file changes, and an edit you save meanwhile is kept. An agent that was stopped or asleep at the time is told once Start or a wake brings it up. A busy one is told once it is free, for up to 30 minutes. One whose container kept its old limits is not told a cap it does not have.
- **An agent's own memory cap and swap allowance.** On a machine that answers, a value its container refuses (such as a cap below what it uses now) answers with an error and is not saved. Before, it was saved, and a later rebuild could put on a cap that kills the agent for memory. On a runner that is asleep, or a machine this Hatchabot does not know, the value is kept for its next start, and the page says so. A cap and a swap allowance saved together are kept together or not at all.
- **Text below a code example in AGENTS.md** is no longer lost at a rebuild. A code block that never closes, closes with more backticks than it opened with, or is indented inside a list could make a heading quoted in it look real. Hatchabot then rewrote everything from there to the next heading, sometimes the end of the file. Now that section is left as it is, and the agent's activity says so once, naming the line to fix. A section added once no longer makes the next rebuild write the file again to remove one blank line.
- **A Files edit, a setting or an adopt** no longer writes alongside an earlier copy that is still writing the agent's files after a timeout, a restart or a dropped runner link. That copy is removed first. Copies that only read, such as the nightly backup's, are left alone, and nothing is written while a restore runs.
- **A Telegram bot attached to a stopped agent** now waits for it to be up. The owner's first message is claimed then, instead of a "That's me" card arriving because the 30 minutes ran out while the agent was down. A move is waited out the same way. Once the agent is up on its new machine, the window ends and says so, and a new window watches the new machine.
- **Push to children** never sends the master's own Google accounts to a child, and never leaves the master's Data sources on one, when code fences in either AGENTS.md do not balance. A skipped child gets no snapshot.
- **Share** no longer calls AGENTS.md edited just because of the Scheduled results section Hatchabot wrote below a code fence that does not close the way it opens.
- **Security → Agent exposure** counts people on Discord, Slack and web chat as well as Telegram, so a powerful agent shared there now reads "high". It lists "send email as" only for a Google connection that includes Gmail.
- **A downloaded copy of a large agent imports again.** Near the size limit, an export with many environment values came out larger than an import reads back. Now the whole file is measured before the agent stops, and an agent that would not fit is refused while it keeps running. When the settings and environment values alone are too large, the message gives their size.
- **A pasted bot token is no longer lost.** Right after a paste, an agent could show "Setup was interrupted — tap Retry", because a setup was still running or Hatchabot restarted before setup took the token. The token now stays with the agent until setup takes it, and the agent shows as setting up until then. After a restart setup goes on with it, and Activity says so, or why it asks again. Deleting the agent, or going on without a bot, drops the token.
- **Two answers at once, or one sent twice:** of two tokens pasted at once, the first is taken and the other is refused. The same token sent again after a lost answer is accepted again, not refused. A token pasted for an agent being deleted is told "It is being deleted."
- **An old pasted token no longer wins over the pool** once the agent got a bot another way. Adding a bot checks a pasted token with Telegram, against other agents' bots and against the pool's spares before keeping it, so a refused token is never stored. A token that could not be stored, or whose setup failed, is let go.
- **Alerts:** a bot token step asked again after it was answered shows again, even if you cleared it before. One put back only because the token could not be stored is not asked again, so your Clear stands.
- **Gateway ports:** with `HATCHABOT_GATEWAY_PORT_BASE` set near 65535, every new agent and every rebuild failed on a port past 65535. Ports now stay in range, a deleted agent's port is used again, and a full range says so. An agent saved with a bad port gets a good one at its next rebuild.
- **A move or restore resumed after a restart** no longer fails on a runner whose clock runs behind because its helper container was removed. Leftover helper containers go 5 minutes after they finish, whichever process made them, at start and every 10 minutes.
- **Rebuild all** no longer leaves a stopped agent to start on its old image, although its note said it would be rebuilt. The result counts the agents marked for their next start apart from those rebuilt now. A request that failed counts as failed, and the first three are named with their reasons. Only an agent that is busy or already changing counts as skipped. Bulk actions → **Rebuild** counts the same way.

### Fixed: classes, models and sources
- **Deleting an AI source** while an agent switched to it no longer leaves that agent on a source that is gone. Settings saved with a source switch are stored all at once. If the switch is refused, none of them is kept, and a memory limit already given to the container is put back. A source switch, a class or Move agents here judges each agent as it is when it writes it. One busy by then is skipped as busy. One moved to a runner meanwhile is not put on this machine's login.
- **One check of what an agent will run.** Before, a Claude subscription agent could end up on a model its runtime refuses. That happened after its model was cleared, after a class that sets only a source, or after an image pin, and then every message failed with "request format rejected, HTTP 400". Each change now checks the source, model and image together, and refuses with the reason. A class that sets only a source drops a model pin the new runtime cannot use, as a source switch does.
- **Two changes to a class close together** no longer leave some of its agents on the earlier settings. The page saves each field as you pick it, so this was easy to hit. An agent put in the class meanwhile now gets the latest settings too. Changes to one class run one after another. An agent that is slow to answer, or on a runner that is asleep, no longer holds up the class. An agent that waited while its old class was deleted now joins its new class.
- **Your own change during a class change stands.** The class change lists the agent as keeping its change. The agent leaves the class if it no longer runs what the class sets. After a model change or "Switch these agents", the answer can say an agent "may leave a class": that is decided once its class's change is done.
- **A class change says what did not take.** A busy agent (a backup, a snapshot, a move) was counted as on the class's model while it still answered on its old one. Now it is listed as still on its old model. The class's row also counts agents that wait for a rebuild: a source switch, a rebuild due at the next start, or the newer image the class's model needs.
- **Leaving a class takes its memory limits with it.** An agent taken out of its class by a model, source or image change kept the class's memory cap and swap until a rebuild. Now the limits that apply go on at once, or on the rebuild already under way. A container that cannot take them is named on the page and on the Hatchabot agent's card. An agent with its own cap and swap allowance is left alone. In "Switch these agents" and "Migrate all", a runner that is asleep no longer makes the batch wait for each agent in turn.
- **"Switch these agents" keeps a model you just chose** for one of them, when the new source offers it. Before, a choice made while the batch ran was dropped.
- **A Claude source with more than twelve running agents** now lists all its models. It asks the agent on the newest runtime, not just the first twelve agents. An agent on a machine this Hatchabot does not know no longer breaks the menu.
- **The Hatchabot agent's model and class cards.** A model change is checked the way Confirm checks it, and a refusal names the source's models. Before, the card failed on Confirm with "isn't one of this source's models". After Confirm, the card says what did not take: a model the runtime refused, memory limits the container kept, a rebuild still owed, or a class change still applying. "Put … in the class" shows the class's swap allowance, and is refused if that changed after the card was shown.
- **Clearing a class's model through the API** with `"model": null` now clears it, where it answered 500. `"name": null` is refused with "A class needs a name."
- **Bulk actions → Model or Class** no longer says "done" for an agent that kept its old model. The result counts what was applied, what waits for the next rebuild, and what was saved but not applied, and names each agent in that last group with its own reason. A class whose model applied, with only the memory limits waiting, counts as done, with a note that the limits come at the next rebuild.
- **More models** in Settings → AI takes names separated by spaces as well as commas. Before, a list typed with spaces was read as one name.

### Fixed: budgets, usage and connections
- **A new Google client secret** now reaches agents that were busy or failed when you saved it. Running agents still marked are asked again every 10 minutes, and a restart loses nothing. An account whose import keeps failing is asked less often, up to once a day, and its Setup log says why. Saving the client again asks every marked agent at once. An agent with several accounts gets them in one go.
- **A budget's switch to a cheaper model no longer loses a model you chose meanwhile.** When the runtime refused the cheaper model, the budget put back the model it had read before, over yours. Now it undoes only its own change. An agent on its budget's cheaper model stays in its class. It gets the class's model back when the budget's switch ends, even after the class's model was changed meanwhile.
- **A budget raised, removed or set to warn during a budget check** is no longer enforced as it was. Each stop and each switch to a cheaper model reads the budget again. Agents an earlier version stopped this way can be started, or start at the next check once the budget is raised.
- **An agent a budget moved to a cheaper model** no longer stays on its own model for the rest of the month when a pause after the switch fails. The cheaper model goes back on, and the agent's model history shows it as the budget's switch, not as your choice. If its runtime refuses the cheaper model, the switch ends and the activity says "back on its own model: its budget was changed".
- **A paused agent with 100 messages waiting on Telegram** says so once in its Activity. Telegram shows Hatchabot only the first 100 messages, so whoever writes after them gets no paused reply until the agent is back.
- **Brave searches this month** covers the whole month. On a plan that resets on the 29th, 30th or 31st, the month starts on the same day of the month before, or on its last day when that month is shorter. The first count after an upgrade now reaches the 1st of a 31-day month. Searches already counted stay counted after their session is reset, deleted or pruned.
- **Token health** measures instruction files in characters, as OpenClaw's limits do. An agent that writes in Chinese, Japanese or another non-Latin script is no longer told AGENTS.md is cut off or too big. TOOLS.md is counted only on an OpenClaw that still puts it in the prompt, which is any version before 2026.9.6.
- **The Costs chart** under an AI source now updates while Settings stays open, at most once a minute while its drawer is open and on screen. If a read fails, the chart stays as drawn, with a short note under it.

### Fixed: sign-in, accounts and bots
- **Bots:** a Discord or Slack bot connected to an agent that was deleted before the connect answered stays parked, and the connect answers "It was deleted." A Telegram Re-check pressed just before Change bot no longer writes the old bot's name or group warnings over the new bot ("Its Telegram bot changed meanwhile — look again.").
- **Archive** says where the bot really went. A bot you pasted in that could not go back to the pool is no longer reported as back in it. The page says "its bot @… could not be put back in the pool".
- **Turning on accounts left things behind:** "Only bots I parked" was off again, problem report drafts were gone, and budget and spending alerts stopped. Every setting that names the owner now moves to the first account. Google connections, spare pool bots, peers and command-line tokens move too, even when the old owner has no agents left.
- **The owner's first sign-in showed no agents until a restart** when handing them over failed once (a busy database). It is now tried again on that account's later requests, after 30 seconds, then longer, up to an hour. An old agent with the same name as one of yours stays behind, with what only it uses, and the log says so. A Google connection to the same account as yours keeps yours, and its health view says which moved agents to attach again.
- **A good token is no longer called wrong while Telegram is down.** A proxy's error page, Telegram's own errors or "too many requests" counted as a wrong token, and toward "Too many token checks". Now only Telegram's own "no" means a wrong token. Anything else says "Telegram did not answer, so the token could not be checked. Try again in a moment." and does not count against you. The check gives up after 10 seconds instead of waiting for minutes, and an import says to try again.
- **A spare pool bot's token pasted by hand** is refused with "is a spare bot in the pool", so adopt asks for another. Adding a bot to the pool says the usual words for a wrong token.
- **A damaged session cookie,** such as one ending in accented letters, gave a server error on every request. It now counts as not signed in, and the page asks you to sign in. This applies in every sign-in mode and to the public-address pass.

### Fixed: web chat and guests
- **A slow or stalled guest connection no longer makes Hatchabot's memory climb.** Hatchabot stops reading the agent while the guest's browser is behind, and stops reading the browser while the agent is behind. It sends in small pieces. A browser on a slow connection is not closed while it keeps taking what it is sent, and it gets all of it. Stop still reaches the agent at once.
- **Guests no longer see other people's sessions in a reply that was meant to hide them.** A guest's status or agent-list reply could be swapped with another reply sent under the same request id, and so reach them unchanged. Each reply is now matched to its request by an id Hatchabot makes. Anything from the agent that Hatchabot cannot read now closes the chat ("Hatchabot could not read the agent's answer") instead of reaching the guest unread.
- **A guest's page no longer waits forever for an answer that never comes.** After 2 minutes it says "got no answer: the agent took too long to answer". A request is no longer refused because its id is already in use.
- **Closing a guest's chat is cleaner.** When the agent closes it, what was on its way still arrives first, then the agent's own reason; the browser has 30 seconds to take it. When the guest closes a tab while a long history is still coming, the rest is no longer sent. A chat that is still finishing is closed at once if the guest's access is removed or they sign out.
- **A message that arrived no longer comes back to the box** with "may not have been delivered" because the same words ("ok", "thanks") appear earlier in a long conversation. The page counts only what came after the conversation it last read. **Send** no longer waits for the conversation to load. A message sent before it loads, or after a read that failed, is matched only against copies timed after it was sent. The page compares those times in the server's time, so a browser clock that is off does not matter. The message and its answer stay on screen when the conversation loads.

### Fixed: install, upgrade and backups
- **Adding two runners at once on a new install** no longer leaves one setup stuck at an `ssh-keygen` prompt: one setup makes the runner key and the other waits for it. The key is written in full before it is put in place, including on a filesystem without hard links. A key that cannot be read says which file to remove before you add the runner again.
- **A release that fails on its own is counted, and one that fails for the machine is not.** Before, a native module that would not compile after gyp's "WARN EACCES" warning was called the machine's fault and retried every hour for ever. Now warnings decide nothing, and the build's own errors count against the release, which is set aside after 8 tries in a row. The paths an error names are read whether quoted in single or double quotes.
- **On a full disk the timers no longer run a release again every ten minutes.** Setting a release aside, recording a try, the follow-latest timer's own temporary files and its repair of a cut-off deploy: one that cannot be written is said, counted as a try the disk failed, and the next ticks wait. A record is written whole, never left empty. A disk full for months waits an hour between tries, not a day, and never tries every tick.
- **A rollback that did not work says so.** It names both releases and what to run, where it used to read as a full disk. A bundle's rollback on a full disk no longer needs room. The new `scripts/` stays until the old one is back, so a rollback that fails or is cut off no longer leaves the install with no `upgrade.sh`, and one cut off later keeps the files it had put back.
- **The channel timer repairs a cut-off upgrade with no network**, and with `scripts/follow-tries.sh` missing; before, it stopped first and the service stayed half changed. A pin or channel change made while the timer's run waited is kept: the run says "The channel changed while this waited" and changes nothing.
- **"Another upgrade … is running" no longer sticks.** A hand-run `hatchabot upgrade` looks for the release before it takes the lock, so a slow network no longer holds the timer off for minutes. Something left in the lock's place is named. The health check after a restart, upgrade or deploy has time limits, so a service that takes the connection and never answers no longer holds the check, the rollback and the lock for good.
- **Folders with a space, `%`, `$` or a quote in their name** are written into the follow-latest and privacy-sync units as systemd reads them. With a space in the production folder, the follow-latest timer never deployed. Run `scripts/follow-latest.sh --install` again to write the unit anew.
- **Two installs sharing a backup folder no longer act on each other's sets.** Settings → Backups, Delete, an agent's Restore, the restore drill and the Recovery row read each set's owner, as the nightly run does. Restore… chooses this install's own newest set first and keeps its own sets among the choices. The Latest usable column and the home screen's backup line show this install's own newest set too. Drill records are kept per install, the newest 30 of each. A set from before the mark whose saved key file holds no key names no install.
- **Backups tell the truth after a bad run.** After a later run of the same day fails on a volume, the Recovery row and the guided restore offer the morning's whole archive, not yesterday's. A nightly run that cannot read `scripts/backup-owner.sh` stops before it writes anything, where it left an empty folder listed as today's complete set. A restore drill always removes its container, volume, scratch folder and lock, even when an old record cannot be read. Without that helper, it still runs and writes its record.

### Fixed: the CLI and doctor
- **`hatchabot doctor`** judges this install's own newest backup set, not another install's in a shared folder. **`scripts/release.sh`** says when the privacy check could not read what it needed, instead of blaming the CHANGELOG.
- **`hatchabot login`** with `HATCHABOT_URL` saves that server with its token, so later commands go there. `--email` no longer leaves the old token in front of the new sign-in, in either spelling of the setting. Login says when a `HATCHABOT_TOKEN` in your shell will still come first.
- **`hatchabot create` with a pasted token** says RUNNING only once the agent runs, and otherwise names its state. It says when the agent came up on another bot than the one pasted.
- **`hatchabot adopt`** waits for setup however long it takes, instead of reading a slow setup as a refused token. "Telegram did not answer" or a dropped connection sends the same token again after 2, 4 and 8 seconds, and only a refused token is asked for again. Running out of time removes the half-made agent too, and a removal the server refused is said, with `hatchabot delete <id> --yes`. Once its bot was handed over, an agent still setting up is left to finish, with `hatchabot setup-log <id>` to watch it.
- **`hatchabot adopt --reuse-bot`** takes over the workspace's own bot instead of a spare pool bot. When the agent fails to start, it says "could not start" and why.
- **`hatchabot archive`** says where the bot really went, as the server says, instead of always "its bot is back in the pool".
- **`hatchabot doctor`** asks the listener the `.env` sets up, not `http://localhost:8080`, and a saved local address with an old port no longer misleads it. It uses the `.env`'s Docker, database and folders, not the shell's. It no longer hangs when an HTTPS answer is cut off, but gives up after 10 seconds. It accepts the install's own certificate on a LAN or tailnet address the service is bound to.

### Fixed: the page
- **Adopting with "Take over its bot"** hands over the workspace's own bot, as the CLI does, instead of a spare pool bot. Adopt waits up to 15 minutes for setup instead of two, and sends the bot again when Telegram does not answer or the connection drops. An agent still setting up after its bot was handed over is left to finish, and the message says so. One cut off before anything was handed over is removed, and a refused removal says why.
- **The paste-a-token box** sends the token again when Telegram does not answer or the connection drops, instead of showing an error.
- **Switching agents no longer mixes them up.** You might start a change on one agent, such as its image list, a folder, repo or variable, a class, an app update, a rename, a web search or folder Test, or the people offered on its Telegram tab. If you opened another agent before it finished, the answer was drawn into the page then open. With the first agent's folders in the second one's list, removing a folder could send the first agent's list to the second. Now the page on screen is left alone, and the answer or error appears in a message that names its agent. If you saw this, check each agent's folders (Knowledge), variables (Advanced) and image pin.
- **Text typed for one agent is no longer added to another.** When another agent opens, its page starts empty: a variable, folder, repo, scheduled task or setup field typed but not added is cleared. The access and "public repo" choices go back to read-only and not public.
- **The agent page follows Start and Stop again after a save.** A change already saved no longer counts as unsaved and holds back the redraw until the page is closed. That includes a Telegram token Connect used, a setting that saves itself, setup fields saved while the page was reopened, and a variable, folder or repo just added. A real unsaved change still holds it, and a **Group chats** or room choice not saved yet now counts as one.
- **Choices on Advanced survive a look at another tab.** An image not pinned yet stays, and so does a memory search engine, memory cap or swap allowance not saved yet. Each counts as unsaved. Saving the memory cap no longer resets a swap choice not saved yet, or the other way round. While the image list loads, only the current pin is offered, and **Pin & rebuild** waits for the list.
- **Scheduled tasks:** an **Edit** under way stays one when you look at another tab and come back, so **Save changes** changes the task instead of adding a second one. Closing the agent's page, or opening another agent, ends the edit. Save sends only what you changed, so it does not undo a change made to the task elsewhere since. After a task is added, the form is empty again, including the interval and time zone. A task made elsewhere that runs more often than every 15 seconds can be renamed and keeps its interval.
- **Files at the public address:** pictures, sound, video and PDFs no longer show broken when the second factor has lapsed. The page asks for it, then loads the file again. A file that is gone, or over the size limit (`HATCHABOT_FILE_MAX_MB`), says so instead of showing an empty reader.
- **Report a problem** keeps words typed while **Copy**, **Save as a file** or **Open on GitHub** was saving. It saves them too, masked, before it goes on. **Discard** no longer closes another draft opened while it worked.
- **An app update that needs a value** names the agent and says where to give the value when the agent's App row is not on screen.

### Fixed: on a phone
- **Every screen fits a phone 360 px wide.** With an agent waiting in your Inbox, the round account button at the top right was cut off, and every screen scrolled sideways a little. The header's buttons are now a little narrower, so all of them fit. Below 360 px, Resources is in the account menu only.
- **Buttons go under their words.** A member's name in Sharing, a share in the Inbox, a draft in Report a problem and a file in an archived agent's inspector ran a few words a line beside their buttons. On a phone the buttons now sit under the words, and a long word breaks instead of running off the edge.
- **Dropdowns and text boxes get a line of their own.** A dropdown beside its buttons was squeezed until it showed only the start of its choice ("No cap o" for Memory cap, "— model: leav" in Settings → Classes). On a phone it now has its own line, and so do a folder's path on an agent's Data tab and the Audit log's filters. The longest choices and hints are shorter. The Data tab, and the Audit log's count and Refresh, no longer run past the right edge.
- **Wide tables become cards.** Context now and Saved by cheaper models in Usage, and Budgets and Model prices in Settings → AI, showed only their first columns and scrolled sideways with nothing to say so. On a phone each row is a card, with every value named after its column.
- **The cost chart can be read.** In Usage and an AI source's Costs, the chart was drawn 640 px wide and scaled down, so its labels were too small to read. It is now drawn at the width of its box, and drawn again when that changes, such as when you turn the phone or open a Settings tab. Its range buttons wrap as a row. On a computer it looks as before, and in a narrow window its words stay full size.
- **Files, Advanced and the Setup log.** A long file name in Files ran five lines. The name now runs across the width, with its size and age under it. In Settings → Advanced, a capability's name and version wrap instead of overlapping, and a long image name in the Setup log is no longer cut off.
- **A tapped file in an archived agent's inspector shows.** A file tapped at the foot of a long list loaded out of sight, under the list. When it starts out of sight, it is now scrolled into view whole. When the file already shows, the list stays where it is, ready for the next tap.

## [2.177.0] — 2026-11-07

From the owner's decision on scheduled updates from agents with no chat app: a note on the phone when a task has run. And the Schedule tab fits a phone.

### Added
- **📱 Tell me on Telegram when it runs**, on each task in an agent's Schedule tab and in its New task form. Each time a ticked task has run, your Hatchabot agent's bot sends you a short note: the task's name, the agent's, whether it worked, and a link that opens the agent's console. The result itself stays in Hatchabot. Runs are looked at every 5 minutes while the agent is running, at most 10 notes an hour, apart from the alerts' own limit. It needs the Hatchabot agent to have a Telegram bot you have messaged (or a Discord bot you are linked on), and the tab says so while it has not. Agents on OpenClaw 2026.9 or later.

### Fixed
- **On a phone, the Schedule tab ran off the right of the screen**: each task's buttons sat beside its words, so Delete, the New task form and Add task were cut off. On a phone the buttons now go under the words.

## [2.176.0] — 2026-11-07

From the owner's requests: how much of the Brave key is used, by whom, and at what cost; the chat apps on one Settings tab; new agents without Telegram; and a phone header and agent page that are easier to use.

### Added
- **Brave searches this month**, under Settings → AI → Fleet search key: what is left (Brave's own count on a plan with a monthly cap; on a metered plan, the month's free credit against the searches counted), where this month's pace ends and when the allowance would run out, a bar per day, the agents ranked by their Brave searches with each one's share and cost, and an estimated cost for the month. The drawer's heading says how much is used. Each agent's searches are counted from its conversations about once an hour (a repeat OpenClaw answered from its cache costs nothing and is shown apart), with the Hatchabot agent's own searches and Hatchabot's checks. The price defaults to Brave's Search plan ($5 per 1,000 searches, $5 of credit a month) and can be changed there. Searches made with the same key outside Hatchabot show only in Brave's dashboard.

### Changed
- **Settings → Messaging** puts Telegram, Slack and Discord on one tab, in that order, each under its own heading, with every control as it was. Links to the old tabs open Messaging at that part.
- **A new agent starts without Telegram** unless **Use Telegram** is ticked in the New agent form. A clone, a template, an app from a repo and an agent the Hatchabot agent drafts start without a bot too; a scheduled task's results then arrive in the agent's console conversation (the red dot on its icon), not on the phone. A bot is one click on the agent's Telegram tab. The API and `hatchabot create` still take a bot when a request does not say, and the Hatchabot agent's own bot, which brings its alerts to the phone, is set up as before.
- **On a phone** the header shows the version, small, under the egg, and an agent's page stops short of the top: ‹ Back at its top left, or a tap on the home screen above it, goes back. The header buttons shrink as meant, so at 420 px the account button is no longer cut off.

## [2.175.0] — 2026-11-06

Two safety gaps closed, from the owner's decisions on the backlog, and the public repo's code scanning alerts from v2.174.0.

### Upgrading
- **With sign-in off, Hatchabot no longer starts on Docker Desktop** (a Mac, or Docker Desktop on Linux), as it already refused under rootless Docker: agents there reach it from this machine's loopback, so with no sign-in each one had the owner's powers. Turn on accounts (`HATCHABOT_AUTH=accounts`, the installer's default) or set a password. Installs with sign-in on are not affected.

### Fixed
- **The Hatchabot agent's safety check** now flags a config with its whole `tools` section removed, and pauses its access until it is rebuilt. Before, that went unflagged.
- **Report a problem** finds a PuTTY key file's lines after a log prefix without building a pattern from the report's text: the same lines are masked, and no report can make the match slow.

### Tests
- Fetch doubles route requests by the URL's parsed host, not a piece of its text, and the public repo's code scanning no longer counts test hostnames as patterns.

## [2.174.0] — 2026-11-06

Sign-in on a shared browser, the public address, search that tells you when it cannot work, install notes agents actually read, restores that leave an agent as it was when Docker refuses them, and Report a problem masking more credential shapes.

### Upgrading
- **At the public address, a password can be changed only by an account with a second factor.** Without one, the page says so and asks you to add a factor first, or change it at home. Before, whoever held only a password could change it from the internet and lock the real person out.
- **Web search:** when DuckDuckGo turns this machine away, Settings and the manager now say plainly that this machine has no free search and a Brave key is needed, and the owner is told once. A Brave key that is nearly out stays in use while DuckDuckGo gives no results.
- **Install notes** move from TOOLS.md into AGENTS.md, which OpenClaw 2026.9 puts in the prompt. Each agent's next rebuild or start moves them; its own notes in either file are kept.
- **Pin & rebuild, and discarding a trial,** under Runtime images now leave a stopped agent stopped: it takes the image when it next starts, and the confirm says so.

### Fixed: sign-in on a shared browser
- When another account signs in on the same page, the API key field, the plan box and every other typed field are cleared, and the page reloads once nothing is waiting on a second-factor step.
- One-time codes (backup codes, a recovery code) are kept for the person they belong to across a sign-in, and are not shown to the next person. Esc or a click beside them no longer closes them unsaved, and turning on family accounts shows the owner's new recovery code.
- A second-factor prompt stays until it is answered or cancelled, and a request it held is sent only for the person it was raised for: when the session changed in another tab, it is answered "not given" instead.

### Fixed: agents and images
- Bulk actions → Image no longer reports an agent that has no container yet as not rebuilt: it takes the pin when it is made.
- A pin whose rebuild was refused says "pinned, but not rebuilt yet", with the reason.

### Fixed: backups and restores
- A restore that Docker refused to make or start (a full disk, exit 125) or whose runner dropped before anything ran leaves the agent as it was, not FAILED and half-restored. A rollback waits until the failed one-shot is gone, and stops anything else still writing to the volume first.
- A restore, Put back or Finish is refused while a nightly backup of this install is being made.
- Hatchabot clears its leftover one-shot containers at start and every 10 minutes.
- `hatchabot doctor` counts a backup set's age by the calendar, as the app does.

### Fixed: Report a problem
- Masks more credential shapes: passwords in JSON and Ruby hashes, names with a number (`TOKEN2=`), `mysql -p'…'`, `sshpass -p`, `bearer` in prose, Docker auth blocks, curly-quoted values, and PuTTY key files. Read every line before you send: free text can never be fully safe.

### Tests and releasing
- Tests that choose a port take it from a band no listener uses, and choose again when it is taken; several tests no longer time out on a busy machine.
- The privacy check remembers machine names it has seen, so a tailnet machine no longer listed is still caught before tagging (`~/.config/hatchabot/privacy-machines.json`).

## [2.173.1] — 2026-11-05

v2.173.0 and v2.172.2 were never published: v2.173.0 was stopped by the publisher's privacy gate, and v2.172.2 was never tagged. Everything listed under 2.173.0 and 2.172.2 below ships in this release, including the fix that stops a stolen password from adding a second factor at the public address, and Brave's metered plans no longer reading as "0 queries left".

### Fixed
- **Report a problem:** a code comment and three tests used an example Mac name that the privacy gate stopped; they use another invented name. Masking is unchanged.

## [2.173.0] — 2026-11-05

Fixes from a walk through what people actually do, area by area: stopped agents stay stopped, scheduled tasks follow a removed chat app, budgets say when they cannot be enforced, and backups and restores tell the truth.

### Upgrading
- **Stopped and sleeping agents** no longer start when you move them to another source or change a setting. The change is applied when they next start, and the card says one is waiting. Pressing Rebuild on one by name still starts it, and the page asks first. A Recover context asked for with the move does not run for them: each agent's owner presses it once it is up.
- **While a move, restore or other long operation is not over,** changes that need a new container (a bot, a chat app, a browser, an image pin, a source switch) are refused with that operation's line.
- **Budgets:** an agent on a model with no known price (any OpenAI or Google model) now shows "no price known" instead of $0.00, and a limit on it says it cannot be enforced.
- **Report a problem** masks more than before, and masks now read `{path}`, `{name}` and so on. Container paths like `/app/` and `/home/node/` stay while nothing in them looks personal. Read every line: free text can never be fully safe.
- **Runners:** adding an address you have already added is refused, and so is an `ssh://` address in IPv6 form: use a hostname or IPv4.
- **`hatchabot upgrade vX`** with no such release is refused and changes nothing, and a machine already pinned to a release that does not exist gets the same answer from a plain `hatchabot upgrade`.

### Fixed: agents
- A failed setup no longer tells members "This agent has been removed", and an agent waiting for a bot token no longer turns FAILED on the next health sweep; Retry reuses a token you already pasted.
- A failed restore, clone or import keeps its promise at Retry: with no bot free it comes back without Telegram, not on a token prompt.
- A stopped agent whose rebuild is refused (a missing key, a source no longer shared) stays stopped with its container untouched, and the reason is shown. One pinned to an image while its rebuild was put off runs that image after Start.
- A refused move no longer marks a stopped agent as having a copy elsewhere, so Archive and Delete park its bot as usual. A failed move says so when the agent did not start again: its operation shows as failed, it stays where it was, stopped, and Start and Rebuild stay open. The tile, Alerts and its page say so until it next runs, and the owner is told on their chat app when a restart undid the move.
- A move is refused while an archive is saving the conversation to memory, or while a rebuild of that agent is waiting its turn, and a move to another Hatchabot is no longer refused because a different account there has an agent with the same id.

### Fixed: sources, budgets and connections
- Scheduled tasks follow when you remove a chat app: to the app that remains, or to the agent's console conversation. Before, they kept aiming at the removed bot and reached nobody, while runs showed ok.
- Budget, spike and loop messages reach an owner on Discord or Slack. With no chat at all, Budgets says beside the alarm that no message will come.
- A budget pause closes only once the agent is up. A Stop, drain or sleep before then wins: the end of the pause does not start it, and the tile, Alerts and the bot no longer promise it will. The cheaper-model budget and source switches no longer put a subscription agent on a model its OpenClaw cannot use.
- **Update** on an app's same commit refreshes settings Hatchabot fills, such as the agent's Telegram bot, and says which changed.
- A new secret for the same Google OAuth client goes to running agents at once. Others are marked until their next start; keep the old secret at Google until none is marked.

### Fixed: sign-in and accounts
- A web-chat invite at the public address says when a second factor is what is missing, and what to do, instead of asking for the right password again with no message.
- Accounts list: a member with an unused or running reset link keeps their agent count and **Send a reset link**. An expired invitation says so and offers **Send a new invitation**, and **Copy invitation** gives the link's real expiry.
- Turning on family accounts: if a crash interrupted the switch, trying again finishes it with a new recovery code. An account already in use is kept, and the message no longer says a restart will help.
- Failing to reach Google no longer counts as failed sign-ins, so it cannot lock anyone out after Google returns.

### Fixed: install, upgrade and backups
- `hatchabot doctor` compares your release with what your channel names, and no longer offers a command that pins the machine. A pin is reported as one.
- Report a problem masks runner users and hostnames, absolute paths (any script, spaces, Windows and network paths), public IP addresses, account usernames, parts of members' names, phones, MAC addresses, more credential forms (short passwords inside quoted or escaped JSON among them: if you filed a report that held one, change it), private key blocks and the codes in links. Generic words like docker stay, an everyday word alone stays in lowercase while a member's whole name goes in any case, a sentence that names a second path can be masked with the first, a bad runner address no longer breaks reports, and a very long draft no longer stalls the server. The panel and docs say what is and is not masked.
- Backups under rootless Docker stay readable, and an archive that cannot be read back makes the set incomplete. A second run on the same day keeps the earlier run's whole archives available for restore.
- The README's restore steps remove the old `-wal` and `-shm` files, so the restored database is exactly the backup. `HATCHABOT_BACKUP_KEEP_DAYS` reads the same in the panel and the script; a bad value means 14 and says so.
- A pinned upgrade cut off by a kill or power cut no longer leaves the machine pinned to a release it never got: the timer tries it once, then goes back to the channel. A full disk is named as such during install and upgrade, with no fallback to a heavier install, and a folder this user cannot write is no longer called a full disk. A failed move of the bundle leaves nothing behind, and the installer repairs a cut-off upgrade instead of calling the folder foreign. The upgrade's runtime image step uses the Docker daemon `.env` names.
- The runner setup snippet puts the key on its own line, and pasting it again repairs a key an older snippet stuck onto another line. A line with the key under options, a longer comment or commented out is left as it is, and the paste says so. Removing a runner row leaves browsers and memory search alone while another row points at the same machine, and says what to remove by hand if the match is only by Docker ID.
- `uninstall --purge --backups` also removes the restore drill records it can tell are this install's, and names what is left in a kept folder. `scripts/land.sh --no-wait` says when nothing will merge the pull request.

### Fixed: the page
- Inviting someone no longer shares a second AI source when one is already shared, and says which it shared or why it could not. Errors on AI sources and new tokens appear beside the control you pressed, and a model you are choosing no longer snaps back while you are on the page.
- **Clear** from Alerts ends with what it cleared, so a second failure or a second change to the Hatchabot agent's safety settings shows again.
- Archive says where the bot really went. Accounts that do not own the machine no longer see forms only the owner can save. The agent page's tabs follow Start and Stop, and an unsaved edit is kept.
- **Move agents here** keeps every skipped agent and its reason on screen. A refused web chat message goes back in that agent's box, ahead of anything typed since; one that failed after it may have reached the agent stays as sent, and says so, and if reopening does not show it, it comes back to the box with a note. Each agent keeps its own draft, and another person signing in on the same page never sees it. A send on a session that has ended returns its text. **Sync** is no longer undone by an unsaved edit to the model list. A planned name you already use is refused with a message, and an old agent of that name no longer deletes a plan.
- Dragging an archived agent onto a group restores it into that group. A Tailscale entry left behind by a failed turn-on is shown, with the command to remove it. A failed save of Telegram settings puts the selects back. A report opened on GitHub stays listed, marked, until you discard it. Help text that named tabs and outcomes the app does not have is corrected.

## [2.172.2] — 2026-11-05

Closes a way past the public address's second factor rule. Upgrade if you have public access on.

### Security
- **Public access:** someone holding only a member's or guest's password, on an account with no second factor yet, could make a recovery code at the public address, use it to set a new password, and add their own authenticator. Making a recovery code there now needs the same proof as adding a first factor: a sign-in from a link or code sent to the person. Accounts with owner rights, and accounts that already have a factor, were not affected. At the private address nothing changes.

### Fixed
- **Web search:** a Brave key on a metered plan reports a monthly limit of 0, meaning no cap. Hatchabot read that as an empty key and moved the fleet to DuckDuckGo. After upgrading, **Test search** moves it back at once, and otherwise the next check does, within a day.

### Changed
- **Live tests:** `run-due` runs the clean installs one at a time, and takes `--ai-source "<name>"` for them. A clean install with no AI source now counts as a skip, because no agent was made on it. Each run logs the machine's load.

## [2.172.1] — 2026-11-03

An agent with a Google account attached should no longer say it has none when OpenClaw's Code Mode is on.

### Upgrading
- An agent picks this up when it is rebuilt, or stopped and started. Its `AGENTS.md` then has a **Google accounts** section. If the agent saved "no Google account" to its memory, the section tells it that note is out of date, so start a fresh chat with `/new`.

### Fixed
- **Google accounts:** an agent on a model OpenClaw prefers for Code Mode could say it had no Google account, no Gmail or Drive tool and no shell, and offer to set up OAuth or install a Google plugin, neither of which is needed. Each agent with an attached account is now told which accounts it has, what each reaches, and how to run `gog` in Code Mode. The account list stays out of templates and pushed definitions. The `gog` skill says the same on new agents.

## [2.172.0] — 2026-11-03

You can now test web search and an agent's Gmail with one button each, and agents move off a Brave key that has run out by themselves.

### Upgrading
- An agent with no search key of its own now uses DuckDuckGo by name. One whose only key is Gemini moves from Gemini to DuckDuckGo, which is what the app always said it used. To keep Gemini, set that key on the agent and rebuild it.
- With a fleet Brave key set, Hatchabot checks its quota every 6 hours (hourly near the limit), which spends about 120 of its queries a month. `HATCHABOT_SEARCH_CHECK_MS` changes how often.

### Added
- **Testing web search:** Settings → AI → Fleet search key → **Test search** checks Brave and DuckDuckGo from this machine and shows which is in use, why, and how much quota is left. **Test web search** on an agent's Advanced tab runs a real search inside it and names who answered, or why it failed. A test that reaches Brave spends one query.
- **Web search switches by itself:** when the fleet's Brave key runs out, running agents move to DuckDuckGo with no rebuild and you get a message; they move back when its quota returns. They move while about 10 queries are left, which keeps some for checking. **Use** can also be set to DuckDuckGo only. The management agent tries DuckDuckGo within the same search when Brave fails. An agent with a search key of its own is not moved. A key you replace reaches agents at their next rebuild, and they use DuckDuckGo until then; Settings says how many.
- **Testing an agent's Gmail:** **Test Gmail** beside an account on the agent's Connections checks its sign-in with Google, then asks Gmail for the inbox's counts, from inside the agent. It reads no mail and sends nothing, so it says nothing about sending. A failure names the cause and what mends it.

### Security
- **Uninstall:** a `$(...)` in `.env` no longer runs when uninstall reads the file: it reads it the way the service does. Sets made by this install are also recognised as its own now, so `--backups` no longer keeps them.
- **Uninstall:** any `--purge` removes the `move-copies` folder, which can hold an agent's whole volume. A purge names any restore safety copies it keeps.

### Fixed
- **Web search:** an agent with no search key could have no web search at all on OpenClaw 2026.9, which does not fall back to DuckDuckGo by itself.
- **Large agents:** a restore or a move of an agent over about 1 GB compressed was refused. The copy now goes through a private file on disk, in `move-copies/` in the data folder for a move and in a `restore-safety-<mark>` folder beside the backups for a restore, so it needs that much free space there. A full disk says so and changes nothing. Download copy keeps its limit of about 190 MB.
- **Restores:** a restore that stopped on a nearly full disk before the volume was emptied left a healthy agent FAILED. It now restarts the agent and says it was left as it was.
- **Moves:** a move could be cancelled with an `ENOENT` error on its `.tgz.part` file, when the copy's folder was removed while a copy was on its way.
- **Agent volumes:** with an agent's volume gone, a write could make a new empty one, and the agent looked healthy with no memory. The Files, members and snapshot paths now say the volume is gone and create nothing. A restore refused for a gone volume says how to get it back: Rebuild, or Retry if the agent failed.
- **Deploys and upgrades:** a deploy or upgrade killed part-way could fail every later try on `.git/index.lock`, leave a pinned install half upgraded although its timer ran, or leave the follow-latest timer failing on "Not deploying". The next run now repairs each, and leaves a lock that another git may still hold.
- **Service restarts:** a sessions file holding something other than a list, or a full disk during a background job, could restart the whole service. Such jobs now log the failure and try again next time.
- **Runtime images:** "Used by" said "nothing" for an image whose delete was then refused. It now lists everything holding the image and how to clear it, and a refused delete says the same.
- **Icon ideas:** ✨ could say "The management AI didn't answer" when the AI had answered. Replies are read entry by entry from any array in them, including ones with a stray bracket, a trailing comma or a cut-off end, and the note now says whether the AI could not be reached or gave no ideas.
- **Second factors:** removing a factor left an open **Add an authenticator app** box behind, which then said its code was wrong. The box now closes and says the setup was cancelled.

### Changed
For maintainers:
- The clean-install live tests count as a pass only when the run ended on the release under test, wait for cloud-init, and name why a VM has no internet or stopped.
- `scripts/promote.sh` says what CI did on the public repo, and the two follow-channel tests that failed there on every release carry their own `node` and `docker`.

## [2.171.1] — 2026-10-31

v2.171.0 was tagged but never published: its release build stopped when GitHub switched off the macOS 14 runners for a scheduled test of their retirement. Everything listed under 2.171.0 below ships in this release.

### Changed
For maintainers:
- The macOS bundle is built on macOS 15, because GitHub retires its macOS 14 runners on 2026-11-02. The build now checks that the private Node and the database driver still load on macOS 14; on the first build they load on macOS 11 and up.

## [2.171.0] — 2026-10-30

The fixes for an audit of v2.170.1: 95 findings and two known open items, each with its own regression test.

### Security
- **Backups:** the nightly backup reached a `tcp://` runner without TLS verification, so a runner set up with TLS was skipped every night as asleep, and a plain one was read without checking who answered. Every call to a `tcp://` runner now uses verified TLS, as the app does.
- **Data sources:** a git sync in flight could write back a deploy key that removing the repo had just scrubbed, and a move skipped a scrub still to do. A sync and a removal of one agent's repos now take turns, a sync writes a key only for a source still there, and a move scrubs the copied volume before the agent starts on its new machine.
- **Agents:** a deleted agent no longer takes a new environment variable or repo deploy key, and a Telegram add that finishes after the agent was deleted connects nothing and gives the bot back.
- **Telegram:** Detach Telegram stops the agent's runtime even when its tile says Stopped, and gives the bot back only once the stop is confirmed, so two copies never poll one bot.
- **Second factors:** removing a factor cancels an authenticator app shown before it, and a password or factor reset while a password was being checked voids that check.
- **Memory search:** removing a runner while its memory-search keys were being copied there could bring the key volume back after the removal said everything was gone. The removal now waits for that copy (not when the runner did not answer) and starts no new one.
- **Problem reports:** a private IPv6 address is masked however its zeros are written.

### Fixed
- **Deploys and upgrades:** stopping a deploy or upgrade during its install (`systemctl stop`, Ctrl-C), or during its checkout, left production on the new release with half its dependencies or with files of both releases. A stopped one now puts the previous release back at once; one killed outright (SIGKILL, a power cut) is put back by the next run, and the follow-latest and channel timers now make that run even when the install is already on the newest release or the release was set aside. One stopped once the new release is serving says so and exits 0. A rollback, or a bundle swap, cut off part-way no longer deletes old-release files the next time it runs, including on the first upgrade off v2.170.1 or earlier.
- **Backups:** two installs sharing one backups folder overwrote each other's database and key in the same day's set, and each one's retention pruned the other's sets. A set now records the install that made it: another install's run stops before writing (give each install its own `HATCHABOT_BACKUP_DIR`), its retention leaves that set alone, and an older set belongs to the install whose key it saved.
- **Backups:** a failed or killed local archive client left its archive container running and writing into the set. The container now has no network, is named, and is removed when its client fails or the run ends.
- **Restore drills:** a drill passed, and said the backup would bring the system back, though an archive the set lists as captured was missing; it now names each missing archive and fails. A drill run by hand now uses the backups folder set in `.env`. A drill no longer removes another install's running drill. Two drills can no longer both take over one dead drill's lock, and a lock whose pid now belongs to another user's process is taken over after 3 hours. Settings → Backups no longer hides a failed drill behind an older pass.
- **Backups and restore drills:** one stopped by a signal (the drill's 90-minute limit, a service restart, a shutdown) was recorded "passed" or "complete". It is now recorded failed or incomplete.
- **Backups:** deleting a dated backup that is a link to a folder elsewhere left a live lock in that folder. Delete now refuses links and touches nothing.
- **Compressed swap:** `enable-compressed-swap.sh --undo` switched off and reset any `/dev/zram0`, including one the machine had before Hatchabot. It now switches off only the device its own helper made.
- **Uninstall:** agents made before slugs (`docker://<short id>`) are now found, stopped and, with `--purge`, removed; each agent's browser container is removed too. It no longer says agents were stopped when Docker refused (it names them and exits 1; a purge that cannot remove a running agent keeps the database and `.env`), and agents on an already-deleted runner no longer block `--purge`.
- **Settings file tidy:** on a Mac, tidying `.env` at start-up could change a value that used a lowercase variable or arithmetic, or one whose quote opened part-way and closed on the next line. Such a file is now left as written, with `env.sync_refused` and the setting's name in the log.
- **Service install:** an install folder with a `%` in its name (or a `$` in a program argument) made systemd read the units as pointing elsewhere. Every unit setting is now escaped for systemd.
- **Command install:** a home folder with a `$`, a backtick or a quote in its name made the PATH line in `~/.bashrc` or `~/.zshrc` expand in every new shell. The line is now escaped.
- **Restart and deploy health checks:** a `.env` line with spaces around the `=` (`PORT = 9137`), which systemd accepts, was missed, so the scripts probed 8080, reported the service down, and a deploy rolled back a healthy release. On Linux the scripts now read it as systemd does; on a Mac as the launchd job does.
- **First-run link:** the installer's "Open Hatchabot" link always asked plain `http://127.0.0.1`. It now asks the listener as configured (native TLS, a single bind address) and gives a loopback-only install no LAN link.
- **Runtime image build:** an image running another OpenClaw whose version contained the requested one (2026.9.80 for 2026.9.8) passed the version check, here and in the candidate gate; it must now match exactly. Build settings (`NODE_IMAGE`, `CHANNEL_PLUGIN_VERSION`, `BAKED_PLUGINS`, `PLUGIN_INSTALL`, `LLAMA_CPP_PROVIDER_VERSION`) for the published version were ignored in favour of the stock image; they now build `<version>-custom-<checksum>`. Two extra-package lists that matched in their first forty characters no longer share a tag. The build works from a path with a space in it.
- **Hosts:** a runner being removed could gain an agent while it was checked, which was then left on a missing host. A runner being removed now takes no new, imported, moved or shared agent, and its removal stops if an agent arrived.
- **Agents:** two renames to one name at once, or a new agent made with the name a rename is saving, could leave two agents with the same name.
- **Models:** live model changes for one agent apply one at a time, so the newest pick is the one running.
- **Context caps:** a cap changed while the agent was stopped is written once it runs, and a cap removed during its first apply stays off.
- **Sleep:** "Never sleep" saved while an idle agent is being put to sleep keeps it awake.
- **Rebuilds:** a rebuild cut off by a restart after its container came up was marked done on its health alone; recovery now finishes its remaining steps (repos, rebuild hook, waiting tasks). "Try again" on a held setup or rebuild whose container is up settles it instead of always answering "busy".
- **Folders:** an agent on a runner can no longer be given a legacy shared folder it cannot mount, and a folder source must be a folder, not a file. A folder or repo name over 128 characters is refused, as templates and full copies cannot carry it.
- **Environment variables:** two added at the same moment could take an agent past 64, and its template then could not be imported.
- **Setup values:** a file write that failed part-way could leave SOUL.md on the new values and AGENTS.md on the old. Every file written is now put back; one that cannot be is named, with the snapshot to restore. Values that would fill the description past 8,000 characters are refused before anything is written. An optional choice can be cleared with "(none)".
- **Push definition:** a file saved on the master during a push could mix old and new versions; the master is now read while held busy, and a child file written just before its runner dropped is put back with the others.
- **Templates:** the personal-data check now reads the agent's name too, and an optional field keyed "constructor", left blank, no longer breaks the import.
- **Full copies:** a copy now carries the memory cap and swap allowance an agent gets from its class, and an agent held on a model name over 64 characters can be imported again.
- **Classes:** a number given for a class's image, memory cap or swap allowance is refused with a message, not a server error.
- **Clones:** a memory folder or note that cannot be read is named, in the app and in `hatchabot clone`, not silently left out.
- **Files:** a picture with a long file name keeps its extension and opens as a picture.
- **Schedule tab:** a reminder (a main-session task) shows its text and stays a reminder when edited. Clearing a task's Timezone box clears its zone.
- **Tasks:** a delivery repair cut short by a lost runner no longer forgets the tasks it had already made quiet. A waiting template task is no longer dropped because a different task has its name.
- **Bring in from OpenClaw:** a task that differs only in its recipient is brought over, and a task bound to a conversation stays bound to the same conversation.
- **Apps:** a setup field Hatchabot fills is written as its field's type (a list of one address; a number from the owner's Telegram id; no value when there is nothing to fill it with), and a filled value that does not fit stops the install with what to fix. Installing, updating or stopping an app leaves alone the owner's own task with an app task's name. A required list of blank items is asked for again.
- **Apps (page):** pressing Install and then opening the dialog on another agent while the account attached installed the wrong repo on the wrong agent; a press now installs what it was pressed for. A late repo read no longer fills a dialog opened since. An on/off setting whose default is written "false" now starts off.
- **Unread:** a quiet scheduled task's result now marks unread on an agent with a bot; OpenClaw's own upkeep jobs do not.
- **Runners:** a second address for one machine on the default port is no longer sent to the first one's port. The setup snippet puts docker's PATH line at the top of `~/.bashrc`, so a non-interactive guard no longer hides it, and the managed ssh block goes at the top of `~/.ssh/config`, so an earlier `Host *` no longer overrides it (existing files are fixed by hand: see docs/troubleshooting.md). An image copy that loaded before the sender closed is no longer reported as failed.
- **Runners:** on rootless Docker the memory-search door was published on an address that exists only inside the rootless namespace. A runner's daemon is now checked for rootless mode and gets the loopback door and host address this machine does (its Docker needs host loopback on).
- **Memory search:** a door left off the server's network by a restart made every later start fail; each start now connects it. Two services starting at once could remove each other's copy of the model.
- **Docker:** with the docker command missing, the home screen's container check could crash the service through an unhandled rejection.
- **Browser:** a changed `HATCHABOT_BROWSER_MEMORY` now reaches running browsers, and agents from before slug names can start their browser.
- **Archived agents:** looking inside an agent whose volume was gone created an empty volume; it now says the volume is gone. Chat history reads OpenClaw 2026.9's database, shows the main conversation rather than the biggest, says when the main one is empty, and says what could not be read and why.
- **Restore:** a home-layout archive whose paths did not start with `./` was restored one folder too deep.
- **Agents (page):** an agent left on "Deleting" by a restart now offers Delete on its page, which finishes the delete.
- **Runtime images:** trying an image on agents now runs Chat → Memory first, as its question promised.
- **Icons:** saving an icon no longer closes another agent's icon dialog opened meanwhile.
- **CLI:** a name two AI sources share is refused with their ids (`--profile`, `switch-source --to`), and a full agent id always picks its own agent. `rebuild --wait` follows the rebuild to its end. `browser on|off` says what really happens next. `backup --out` checks the destination before the agent is stopped. `get <agent> .` downloads the home folder. A download that fails part-way no longer destroys the earlier copy at `--out`; a link there is followed as the system would.

### Changed
- **Runners:** `HATCHABOT_SSH_DIR` is now listed as a setting for tests (under "Never in production"): ssh and Docker read only `~/.ssh/config`, so the key and config it puts elsewhere are not used.

## [2.170.1] — 2026-10-28

v2.170.0 was tagged but never published: the publisher's privacy gate stopped it. Everything listed under 2.170.0 below ships in this release.

### Fixed
- **Icons:** the holiday row of the keyword table no longer names one word that is also the name of an agent; it still knows "xmas", "holiday", "navidad" and "santa".

### Changed
For maintainers:
- `scripts/privacy-ignore.txt` and the privacy check's advice now say that the publisher's gate counts a word added there as private until `kit values sync` runs again, so rewording beats adding a word.

## [2.170.0] — 2026-10-27

### Changed
- **Icons:** the icon dialog has a **What should it show?** box: type "a birthday cake" and ✨ Ideas pictures that, not just the agent's name. Without an AI, the keyword table now reads those words too, and knows holidays, gifts, pets and other everyday things ("Holiday list" got only 🤖). The note says whether no source can make ideas or the AI didn't answer, and the server logs why.
- **Usage:** Context now shows one **Median call** column in place of "Typical call" and "1 in 10 over".
- **AI source:** the notes about switching source, reverting files and recovering conversations no longer assume Telegram: an agent may talk only through its web chat or console.
- **Templates and copies:** the `sharedMemory` field is written as `true` (Hatchabot before v2.170.0 needs it) and ignored on import; memory has been always shared since v2.107.0. `sharedMemory: true` on an agent PATCH no longer rewrites anything.
- **Import:** a large full copy was decompressed twice on import, once only to read what kind of file it is. Only the start of the file is read for that now.
- **Channels:** removed the unused `hosts` list from the Slack and Discord connectors (an egress allow list that nothing enforced).
- **Docs:** the GCE guide piped get.docker.com to sh. It now runs the Hatchabot installer, which installs Docker from a pinned, checked script, with Docker's data on the data disk.
- **Docs:** folders mounted at their own host path for adopted OpenClaw agents are now described in data-sources.md and the features tour, with how they differ from `/data` folders.
- **Docs:** the features tour covers every command in `hatchabot help` (`sources`, `switch-source`, `users` and others) and the operator profile (Settings → You).
- **Docs:** pre-production.md listed risks closed weeks ago. Each section now gives its status and the release that fixed it, and a new section covers public access's trust rules and accepted risks.

### Fixed
- **Access:** an agent's Sharing → Access listed every Google account of its owner's as "removed — verified gone", though it never had them. Only an account it had and lost shows there now.
- **Live tests:** clean installs run side by side shared one log folder, so one could read another's upgrade log mid-write and fail a good upgrade.
- **Apps:** Stop app could be undone at the next start: an install made by hand never retired the waiting install of a new agent "from a repo", and Stop app left it in place. A direct install now retires it, and Stop app removes one still waiting.
- **Apps:** a new agent's App could wait for ever when its setup finished while its repo was being read, and an earlier waiting install that finished deleted a newer request (or put its error on it). Each request is now tracked on its own, runs go one at a time per agent, and a request saved meanwhile goes in afterwards.
- **Apps:** an older App install that was slow to read its repo went in over an App a newer request had installed meanwhile. It is now refused ("Its app changed meanwhile") and the newer one stays.
- **Apps:** when replacing one App with another failed, the old App's tasks the owner had turned off came back on while the page said "unchanged". They now go back turned off, after a restart too.
- **Apps:** a failed Roll back could leave the agent on the earlier release while the App row and its tasks named the newer one, ending "failed" with nothing to choose. A switch is now judged from the agent's live release link, and one that can't be put right waits for your choice.
- **Apps:** installing an App into a running agent went ahead and said "installed and running" when its Google account was attached but could not be set up in the agent. The dialog now stops, says what failed and how to repair it, and installs nothing.
- **Apps:** a new agent from an App repo took the first AI source in the list, not the ⭐ default, once the sources were reordered. The form now preselects the default.
- **Apps:** a new agent's chat from its App kept `{app_dir}`, `{env}`, `{agent}` and `{name}` as written in its instructions (SOUL.md), from the page and `hatchabot app create`. They are now filled in as the App's tasks are.
- **Apps:** installing an App was refused "on the same account" when the other agent only had that mailbox attached and its App used another one. Now only the account the other copy is configured with counts.
- **Apps:** a kept value for a required list setting that held only commas became an empty list and was accepted. It is now asked for again.
- **CLI:** `hatchabot app create` asked for a required setting whose default the App already gives. It now uses the same rule as installing, and a value of the wrong type stops it before an agent is made.
- **Templates:** a template whose setup answers were long could not be imported with all of them: the answers went in the request's address, Node refused it past 16 KB, and since v2.166.0 the page refused first. The answers now go in the request body, ahead of the file, from the page and from `hatchabot import`, so every answer a template allows is sent.
- **Templates:** a scheduled task from a template that the agent refused during setup waited, unseen, until a rebuild. The Schedule tab now lists it as "waiting to be added", with the reason and a **Try adding it now** button, and a Start or a wake tries again once the agent answers.
- **AI sources:** on a shared Claude plan source, a new default model moved other accounts' agents that follow it onto a model their OpenClaw could not run, and every message failed with HTTP 400. Such an agent now keeps the model it runs, and the source's owner is told how many were kept (not which).
- **Upgrade:** an upgrade of a git install stopped while it installed dependencies (Ctrl-C, a closed terminal, `systemctl stop`) left the new release with half its dependencies, and every upgrade after it said "Already on" that release. A stopped upgrade now puts the old release back at once, and one cut off by a power cut is put back by the next upgrade before it tries again.
- **Doctor:** `hatchabot doctor` and the CLI read `.env` with their own parser, so an `export` line or a quoted value could read differently from what the service uses. They now read it as the service does.
- **Channel timer:** `follow-channel.sh --install` and `follow-latest.sh --install` wrote a guessed path into the timer when node or docker was not on the PATH, and the timer then failed at every tick. They now stop with a clear message and install nothing.

### Security
- **Apps:** an App setting marked secret that failed validation was quoted in the error, and kept in the operation's outcome and its event. A secret value or default is never quoted now, and secret values are masked in an install's error before it is kept.
- **Memory search:** each agent could send 600 calls a minute of up to 2 MB each, enough to keep the shared engine busy for every other agent. The door now also limits each agent to `HATCHABOT_EMBED_MB_PER_MIN` of text a minute (8 MB by default; a guest Hatchabot gets 8 times that).
- **Runtime images:** checking what a runtime or derived image can do started its container with the network and no limits. It now runs with no network, 256 MB of memory, 64 processes and no capabilities.

## [2.169.0] — 2026-10-26

### Security
- **Runners:** a `tcp://` runner was spoken to in clear, the agent's bot token included, to a daemon that checks nobody. It is now TLS only (`--tlsverify`), and adding one without this machine's client certificate (`ca.pem`, `cert.pem`, `key.pem` in `DOCKER_CERT_PATH` or `~/.docker`) is refused. A `tcp://` address with no port now means 2376. **A runner added over plain `tcp://` stops answering after this upgrade;** see docs/runner-setup.md.
- **First run on a Mac:** on Docker Desktop an agent reaches Hatchabot from the machine's own loopback, so before any account existed it could create the owner account without the setup code. Docker Desktop is now treated like rootless Docker: the first account needs the setup code even at localhost, and the installer's links carry it.
- **Management agent's door:** a door that fell back to 127.0.0.1 on Linux let any local process past its peer check. The loopback allowance now applies only on Docker Desktop; elsewhere only a signed doorman gets in.
- **Installer:** installing Docker or Node 22 ran whatever get.docker.com or NodeSource's setup script served that day, as root, and the NodeSource one under `sudo -E` with all of your environment. Docker's install script is now pinned to one commit and runs only if its checksum matches. Node comes from NodeSource's apt repo, signed by a pinned key, with no script.
- **Telegram pool:** a pool bot leased to a new agent within a day could pass it messages sent to the bot's previous agent. The lease now clears the bot's waiting messages before the new agent starts.
- **Apps:** if an app's tests printed a secret setting (an API key or password), that value was stored in plain text in the "tests failed" error, the event log and traces. Secret values are now masked.
- **Members:** adding or removing members, and two restore clean-ups, rewrote the allowlist and `openclaw.json` (which holds bot tokens) as readable by other users in the container. They stay 0600.
- **Import:**
  - A crafted file's repo folder name reached a shell inside the agent when the repo synced. Such a repo is now left out of the import.
  - Folders brought in from OpenClaw skipped the share re-check at each build, and their place inside the agent was never checked. Both are checked now, and a folder shared at its own path cannot land on the agent's home or system folders.
- **Invitation links:** looking up an invitation or reset code was not throttled. Misses now count (10 per 15 minutes per address), in a bucket of their own, so they never lock anyone out of the password form.
- **Web chat guests:** a guest's console path containing `;` or a literal `%` was passed to the gateway, which could read it differently from the check. Such paths are now refused.
- **Memory search:**
  - An archived or deleted agent's key kept working at the memory search door for up to five minutes. It now stops at once.
  - The door's `/health` answered anyone who could reach its port. It now needs a key.

### Fixed
- **AGENTS.md:** a save made just after a memory cap change, the machine's agent memory default, About you, Push definition or removing a repo could be written over by the background rewrite of the file's managed sections. That rewrite now holds the agent, so a save in those seconds is refused with "Another operation is already running on this agent".
- **Peers:** a peer's name went into the agent's "## Peers" section as raw markdown, so a name with a line break and a heading cut the section short. Each name is now written on one line, in a code span.
- **Sharing:** a copy of an agent with Setup fields left out, without a word, changes the agent or its console made to its AGENTS.md or SOUL.md. Share a copy and Send to someone now name those files and say how to include the change.
- **Apps:** when the re-read after Update, Roll back, Stop app or Try again failed, the App row kept a greyed-out "Updating…" button. It now says it could not read the app, with Read again.
- **Connections:** the attach picker could keep the previous agent's accounts when the list failed to load. It is now emptied first, and Attach stays off.
- **Phones:** the keyboard covered the box being typed in, in panels, dialogs, the web chat and the console. They now fit the part of the screen above the keyboard. Small controls are at least 24 px on touch screens.
- **Usage:**
  - An AI source missed a second rate-limit refusal in the same millisecond, and could lose a call whose log line arrived in pieces. Each refusal is now kept, and each log stream is read on its own.
  - A `[model-fetch] response … status=429` marker quoted inside another log line (a message, a tool's output) counted as a refused call. Only OpenClaw's own call lines count now.
  - An API-key agent's price line said "API key" for a model id with a provider prefix or a date. It now finds the model's price.
- **Classes:** a class could be saved with a model its own AI source doesn't offer (or any model on a local source), and failed only when given to an agent. It is now refused when saved, with the reason.
- **AI sources:**
  - Switching agents to a new default model on a Claude plan moved agents whose runtime was too old for it, and every message then failed with "request format rejected, HTTP 400". Those agents now keep their model, and the message names them.
  - A Claude source's model menu came from whichever agent was found first, so an agent on an older image pruned it for everyone. The agent on the newest runtime is asked now.
  - An agent's AI source could be changed while a rebuild or a move was running on it, so it could finish half on the old source and half on the new. The switch is now refused, or the agent is skipped with the reason, until that is done.
- **Sleep:** with a short sleep time (10 minutes or less), an agent waiting for a required rebuild woke on its old build and fell asleep again before the machine's own rebuild reached it, every time. It now stays up until that rebuild has run (unless rebuilds are set to manual).
- **Usage:** the usage periods API priced each window at the agent's lifetime rate, so a week mostly on a cheap model was priced at the dear one's share. An agent whose window was all API now takes the window's own price, as the page does.
- **Budgets:** a pause v2.165.0 recorded on an agent already stopped by hand was still read as the budget's own after the upgrade, so lifting it started the agent. Those pauses are now marked from their own event.
- **Resources:** after a clear or a new memory cap, a rebuilt container that had already passed the old cap-hit total showed only the hits beyond it. Hits from a later container now count in full.
- **Telegram:** some members never got an archived or removed agent's goodbye; on a large membership, Telegram's rate limit dropped the rest. A goodbye refused for the rate limit is now sent again after the wait Telegram asks for, and the ones that still fail are counted in the log.
- **Pushes:** an owner whose manager had no Telegram and who was not linked on Discord still had pushes counted against their hourly limit. Those pushes are now skipped and not counted.
- **Runners, AI sources, memory service:** clicking Add twice quickly made two runners or two AI sources, or a guest key that had already been replaced. The second click now gets "already being added".
- **Family accounts:** switching from a shared password wrote the new sign-in mode before creating your account, so a crash between the two left an install with nobody to sign in as. The account is now made first; if the `.env` cannot be written, the account is removed again.
- **Discord and Slack:** removing one told everyone "no longer answers here" even when the removal was then refused (busy, or the agent could not be stopped). The goodbye now goes out only when the removal goes ahead.
- **Data sources:** sharing a folder at its own path said "already shared" when another shared folder's path differed only in its `/` and `-` (`/srv/recipes/family` and `/srv/recipes-family`). Both are now shared.
- **API:** sending a bot token to an agent that was not waiting for one answered 202 and did nothing; it now answers 409. An app's `values` that are not an object are refused with 400.
- **Bot pool:** a member's pool list named other accounts' agents that hold shared house bots. Those bots now show as in use, without the name.
- **Settings:** any member could read the machine-wide memory search counts and the rebuild queue and settings. Like their changes, these are now the machine owner's only.
- **Hosts:** a member's machine list carried the machine record's settings. It now leaves out the settings of machines that are not theirs.
- **Connections:** a WebSocket request to any address other than a console stayed open on the private address until the browser gave up. It is now closed at once.
- **Import:** your first message to an imported agent's bot got a pairing code you had to approve by hand. The owner's seat now takes your Telegram when this machine knows it; otherwise your first message is claimed, as with a new agent, and never the previous owner's.
- **Archive:** an archive of a stopped agent whose copy was downloaded, cut off by a restart after its bot was left to the copy, was undone and left the agent stopped on a bot it no longer had. It is now finished.
- **Pairing:** on an agent upgraded from OpenClaw 2026.7, a pairing file the 2026.9 migration left behind hid every request in the database, and an approval went where 2026.9 does not look. Requests are now read from both stores, and deny and approve write both.
- **Moves:** a pool bot leaving with a moved agent or a downloaded copy was released and then removed, so a new agent could lease it in between. It now goes in one step.
- **Runners:** on a daemon that still had the image under its pre-rename name, the first build's setup step ran before the new name existed. The name is now made first.
- **Adopt:** bringing agents in from OpenClaw rewrote your `openclaw.json` in place, so a crash or full disk could truncate it. It is now replaced whole.
- **Transfer:** a Download, a move and a restore's safety copy carried the caches every agent rebuilds by itself. They now leave them out, as the nightly backup does, about a third less.
- **Setup:** re-running setup kept a runtime image with no OpenClaw version label (an old or hand-built one), so new agents ran an unknown OpenClaw. It now fetches the release's default image. The first-install message no longer says the image is being built when it is downloaded.
- **Upgrade:** a bundle upgrade cut off part-way (a power cut, a kill) left a half-swapped install, and every later upgrade said "Already on vX.Y.Z". The next upgrade or channel timer tick now puts the previous release back first, then upgrades. A folder of the same name is no longer moved inside the old one. This protection starts with the upgrade after the one to this release.
- **Installer:** a network blip while downloading the bundle silently became a native install, with git, Node and a compiler. It now stops with nothing installed; only a release with no bundle falls back to native.
- **Backups:** a backup run by another user sharing the same backup folder was taken for a dead run, and its lock was taken over mid-run. It is now left alone.
- **Channels:** `hatchabot upgrade beta` in one install changed the channel every other install of the same user followed. Each install now keeps its own channel in `data/channel`.
- **Privacy check:** a private name written with a typographic apostrophe, or percent-encoded, HTML-encoded or base64-encoded, was not found. Both the pre-push check and CI's now find it, and say which encoding it was in.

### Changed
- **Sign-in:** opened over plain http from another device, the sign-in screen now says that what you sign in with and the session cross your network unencrypted, and points to the https address. Signing in still works.
- **Peers:** names in the "## Peers" section are shown as code instead of bold. Agents get the new form at their next sync.
- **Public access:** when visitors arrive without X-Forwarded-For, which Tailscale Funnel sets, the log now says so once (`public.no_client_address`). Without it, every visitor shares one sign-in lockout.
- **Performance:** fleet usage and the pending join requests read agents six at a time, and pending requests come from the half-minute cache. The Hatchabot agent's lockdown check reads its config file instead of starting the OpenClaw CLI twice every ten minutes. The home screen's per-agent `docker inspect` is kept for 20 seconds and shared between tabs.
- **Promote:** moving a channel back with no terminal stopped silently, or waited forever. It now says why it stopped; `HATCHABOT_PROMOTE_BACK=1` gives the yes.

## [2.168.0] — 2026-10-26

### Security
- **Moves:** a request under a move id another account had already used could change that account's record of the move (and with it what the other server was told about it). A move's record is now written only by requests of the account that made it.
- **Moves:** after a lost answer, a move the other Hatchabot knew had failed stayed "could not be confirmed", because that server refused the question from the move's own peer token. The peer token can now read the receipts of its own moves (and nothing more), so such a move settles on its own.
- **Web chat:** a guest who had a great many requests waiting at once, or reused a request id, could get the agent's health and agent-list replies without other people's sessions taken out. Such a request is now answered "not sent, try again" instead of being passed on.
- **Spending:** a crafted `GET /v1/usage/spend?range=constructor` (or `__proto__`, `toString`) passed the range check and locked up the service until it was restarted, and `GET /v1/costs?period=` had the same check. Only the chart's own ranges and the Cost view's own windows are now accepted, and the chart's slice loop is bounded.

### Fixed
- **Delete and archive:**
  - Deleting or archiving a stopped agent whose downloaded copy runs elsewhere handed its Telegram pool bot to the next agent here, while the copy still talked on it. A pool bot now leaves the pool without a goodbye message, and a pasted bot is not parked. Deleting with `?recycleBot=1` still parks it.
  - A container paused outside Hatchabot counted as stopped, so archiving gave its bot back while it could still answer once unpaused. A paused agent is now refused ("Couldn't confirm its runtime stopped") until it is unpaused.
  - An archive a restart cut off finished without parking the agent's Discord or Slack bot. The archive's finish now parks them, a restart's included.
  - **Bot pool:** a bot given back by an agent being archived or deleted could have its new lease ended when another agent took it at the same moment, so it showed as spare while in use (and Remove deleted that agent's token). Another agent's lease is now left alone.
- **Move to another Hatchabot:**
  - When the import's answer was lost, another agent with the same short name on the other server counted as this one's arrival while its import was still under way. The move now waits for its own receipt.
  - The check before a move named a source of the agent's own vendor, while the agent then ran on the destination's ⭐ Default, so a local or subscription agent could start billing another source. The check now names the source the agent will really run on, and refuses a Default of another vendor, saying which source to make the Default.
  - After this machine's image was upgraded, the check before a move sent the new default version instead of the one the agent runs, and refused servers that could take it. It now sends the agent's own version.
- **Move to another machine:**
  - A runner could be removed while a move from it was held, and Put back then failed because the agent's copy was on a machine Hatchabot no longer knew. Removing a machine is now refused while a move to or from it is not over.
  - A move that failed and was undone left the card saying the agent ran the AI source and model its target had been built with, while its old container ran on unchanged. An undone move now puts back the record of what the source runs.
  - A move to a runner on its default image (`--drop-pin`) that a restart undid left the agent unpinned on its old machine, so its next rebuild lost the image's extra packages. The pin now comes back whenever the move is undone.
  - An agent moved while stopped never ran its rebuild hook (`~/.openclaw/on-rebuild.sh`) in its new container, so tools it puts back were missing after its first start there. The hook now runs at that start.
- **Uninstall (`scripts/uninstall.sh`):**
  - `--purge` while Docker was not answering deleted the database and key and left the agents running. It now refuses, and says how to get out by hand if Docker is gone for good.
  - `--purge` deleted other files in a shared folder that held a moved database, because `hatchabot-data` appeared somewhere in its path. Only the install's own data folder goes whole now; anywhere else only the database files go.
  - `--installed --backups` removed the backups of the clone it was run from, not the service install's, when the backup folder was a relative path.
  - If the service could not be stopped, its database and key were deleted while it still ran. The service is now kept and nothing else is removed.
  - `--purge` forgot agents running on a runner (another machine's Docker) while they kept running there. It now refuses, naming them; `--forget-runners` purges anyway.
  - Installs from before the rename (an `AGENTCLAW_DB` setting or `data/agentclaw.sqlite`) are now found and removed properly.
  - The `hbt` and global `hatchabot` commands of another install on the same machine are no longer removed.
- **Backups:**
  - `./scripts/backup-volumes.sh` run by hand ignored `.env`, so with a moved database, another backup folder or prefix it could back up an old database and report the set complete. It now uses the same settings as the nightly backup.
  - On an install with agents from before runtime names had slugs, every nightly backup was incomplete: such an agent's volume was taken for an orphan and skipped, and a per-agent restore looked for its archive under the wrong name. The backup and the restore now name the volume as its runtime does.
  - A secret key holding a `"` was saved in `secret-key.env` cut short, so a .env restored from it could not decrypt the backed-up credentials, while the set and the restore drill both said all was well. The line is now quoted so it reads back as the same key, the drill reads it as a .env is read, and a key no quoting can carry makes the set incomplete instead.
- **Upgrades and deploys:**
  - A retry after an interrupted upgrade threw away the only copy of the old dependencies, so a failed install could not roll back to a working release. The retry now keeps them.
  - A channel upgrade that ran alongside another one could take the machine back to an older release. An upgrade now reads the installed release once it holds the upgrade lock.
  - `deploy-release.sh` checked the service on the loopback address only, so a healthy release on a LAN or IPv6 `HATCHABOT_BIND` was rolled back and set aside. It now checks the address the service listens on, and reads `.env` as the service does (a setting given on two lines, such as `PORT`, uses the last one).
  - A `git fetch` that failed before anything changed made follow-latest set the release aside for good. It is now tried again later.
  - After Node was upgraded to a new major version, the service could fail with `NODE_MODULE_VERSION`. The database driver is now checked again (and rebuilt if it must be).
  - **Service units:** the PATH line is quoted, so Node (or the install) in a folder with a space in its name no longer leaves the service unable to start.
- **Channel timer:**
  - `hatchabot upgrade beta` (or any channel switch) left the automatic-upgrade timer on the channel it was installed with. Each tick now follows the channel chosen last.
  - When an upgrade failed, the release set aside could be a different one from the release tried, if the channel moved during the tick. It is now the one actually tried.
  - Several installs under one user shared one record of failed releases, so a release that failed on one install was never tried on the others. Each install now keeps its own.
- **Installer:** re-running it after a first setup that stopped part-way said "Already on" instead of finishing the setup. A bundle install's linking of the commands overwrote an older native install's CLI instead of replacing its links, and the `hatchabot` and `hbt` launchers failed in a folder whose name had `$`, a backtick or a quote. Shared-host setup prepared the runtime image on the setup shell's Docker daemon, not the one `.env` names (`DOCKER_HOST`).
- **Apps:**
  - Update installed a release whose `hatchabot.json` names a different app beside the old one: both apps' tasks ran, and Stop app left the old app's running. Update now refuses it and changes nothing; install it again from the same source to replace the app.
  - An update whose running release had an unreadable `hatchabot.json` said it succeeded while a renamed or removed task kept running beside the new release. The app's record now stands in for that file, and with neither the update is refused with nothing changed.
  - An app task you had turned off came back on after an Update or Roll back, and a failed one said its tasks were as they were. It now stays off through both, goes back off after a failure, and if the agent switches it on anyway, the message says so.
- **Proposals:**
  - Merging a child's proposal while the master's AGENTS.md could not be read replaced the whole playbook with the proposal. The merge is now refused and the proposal stays waiting.
  - A merge that took the master's AGENTS.md past 256 KB went through, and editing, snapshots, Share and Push definition then all refused the file. Such a merge is now refused before anything is written.
  - Opening a second master's Proposals before the first one's list had loaded could show the first master's proposals under the second master's name, and Dismiss or Merge then failed with "not found". A late answer for a master that is no longer open is now dropped.
- **Data sources:**
  - An AGENTS.md edit saved in the seconds after adding a public repo could be written over by the repo's background sync, and no snapshot kept it. The sync now holds the agent, and a save during it is refused, so save again once it is over.
  - An agent could be given more than 32 data sources, and its template or downloaded copy then would not import. A 33rd is now refused.
  - Two data sources with the same name could be added at once (from two tabs). The second is now refused.
- **Usage:**
  - **Spend over time** showed use of a model with no known price as $0.00, or showed the priced part as if it were the whole amount. It now says "No price", or adds "+" when only part has a price, and names the models and tokens left out.
  - **Spend over time:** pressing a range, or ticking agents in the picker, while the chart was loading could let the earlier, slower answer replace the newer one, for example a fleet total labelled with one agent's name. Only the latest answer is now drawn.
  - Two AI-source switches within an hour (a fallback while rate-limited, say) counted the first source's calls under the second source as well. Each call now stays with the source that made it.
- **Classes and AI sources:**
  - A class could give a Claude-subscription agent a model its OpenClaw is too old to run (claude-opus-5-5 before 2026.9.7), also when the class changed its image. It is now refused for that agent, as choosing the model by hand already was.
  - A class change said it applied a model the agent's runtime refused. It now lists those agents as still on their old model.
  - Changing a source's default with an agent left unticked could pin that agent to an earlier default that had never been applied to it, so it changed model at its next rebuild. It is now kept on the model it runs.
  - A model or source change saved while an agent was being rebuilt or set up was recorded as applied although the container had been built with the old one. The record now keeps what the container was built with, and the change shows as still to apply.
  - Moving an agent to another source brought back a "rate-limited" warning on its old source even when a successful call on that source came after the refusal.
  - **Health:** an agent whose AI-source switch is saved but not rebuilt yet named the new source in its Checks and hid why the agent could not answer. It now shows the source it actually runs, and that source's refusals.
- **The Hatchabot agent:**
  - It said a conversation was saved to memory when the save failed or could not be confirmed. It now says so, and passes on an archive's "couldn't save first" warning.
  - A class card confirmed after the class was edited applied the class's new model, source or image while the card and its ✅ named the old ones. Such a card is now refused, and a fresh card shows the class as it is.
  - It reported a model change as done when the agent's runtime refused it. It now says so, and says how each change applies.
  - With two AI sources of the same name it picked one. It now asks which, by id, and its card names the one chosen.
  - Its "try again" on a held move answered a bare done. It now says when the move is still held, and why, with the choices.
  - A change it proposed could disappear from Alerts on a busy day before you confirmed or cancelled it.
- **Invite:** a web-chat link made for one agent, if you closed that invite and opened another agent's before the link appeared, showed up in the second agent's invite as if it were that agent's, so the recipient was admitted to the wrong agent. A link now appears only in the invite it was made for.
- **Setup and rebuilds:**
  - A new agent whose setup a restart cut off after it came up was marked running without its remaining steps, so a repo data source was never cloned and its scheduled tasks never went in. The rest of its setup now runs again after the restart.
  - An agent whose setup or rebuild a restart cut off with its container dead stayed "Setting up" or "Rebuilding" for good. It is now marked failed, with Retry.
  - A rebuild refused before it began (a missing key, a source no longer shared) said "Rebuilt" while the agent ran on unchanged. It now fails with the reason and says the agent keeps running as it was.
  - An agent stopped while the overnight sweep was choosing could be rebuilt anyway, which started it again. The sweep now leaves an agent that is no longer running.
  - A failed `on-rebuild.sh` (or one stopped by its 5-minute limit) was logged as having run. It is now logged as failed, with its exit code.
  - A new agent whose first setup failed after its volume was made (a missing image, a Docker error) left that volume behind after Delete.
  - **Templates:** a scheduled task from a template that the gateway refused while the copy was being set up was never added later, not even by a rebuild. A rebuild now adds it, once.
- **Setup values and setup forms:**
  - A change whose second file could not be written (a full disk, a runner going to sleep) left SOUL.md on the new values while AGENTS.md and the stored values kept the old ones. The files already written are now put back, and the error says nothing was changed.
  - A master's first setup-values edit made while its SOUL.md (or AGENTS.md) could not be read stored the agent's setup layer without that file, and later edits never changed it again. The edit is now refused when a file cannot be read.
  - **Push definition:** when the master had no AGENTS.md (or SOUL.md) to push, the child's own copy of that file stayed, but the child's later setup values never changed it again. The child now keeps its own setup layer for that file.
  - **New child, Import and Accept share:** a setup answer whose default you deleted before Continue came back as the template's default in the new agent. A cleared default is now sent as empty and stays empty.
  - A yes/no setup field whose default is written yes, on, 1 or in capitals started unticked and gave the new agent "no". The forms now read such defaults the way the server does.
- **Download copy, moves and import:**
  - A full copy left out an agent's setup fields and their answers, its installed app's record (so the app came back without Update, Roll back or Stop app), and its switches (the browser, event-triggered tasks, rich messages, group access and the file limit went back to their defaults). They now travel with it.
  - An import cut off by a restart while its agent's runtime was being made left that container and volume, and its repositories' deploy keys, behind after the undo. The undo now removes them.
  - An agent imported from a machine that used a machine-login Claude source said "Not logged in · Please run /login" on a setup-token or API-key source until it was restarted. It now answers right away.
- **Agent settings:**
  - Changing an agent's AI source, image pin or peers, then opening another agent's settings before "Saved. Rebuild now?" came up, rebuilt the agent that was open instead of the one saved (and used that sheet's "save the conversation first" box). The rebuild now goes to the agent saved, and the question names it.
  - After picking another AI source on one agent without pressing Use this, the model button stayed greyed out ("Apply the source change first") on every agent opened after, until a reload. Each agent's settings now open with it usable.
  - **Definition editor:** going to another file and back to the first while it loaded could put back older text over what you had typed, and Save then wrote it. Only the latest read now fills the editor.
  - **Bulk actions → Class:** changing the class menu while Apply was still working gave later agents the other class, or none. The class is now read once, when Apply is pressed.
- **Snapshots:** deleting a snapshot that a restore cut off by a restart still needed left neither Finish nor Revert working, and the agent could not be started. Those snapshots can now be deleted only after the restore is finished or reverted.
- **Budgets:** an agent moved to a cheaper model and paused in the same check came back on the cheaper model for good when the month turned or the budget was raised. Its own model is now put back before the pause.
- **Sleep:** a scheduled task added just as an agent was put to sleep (by hand or after its quiet period) could be left never running. It is now either refused or keeps the agent awake.
- **Resources:** after the peaks were cleared or a memory cap changed, a rebuilt, started or woken agent's cap hits read 0 until the new container passed the old one's total. They count again at once.
- **Members:** "Add someone you know" failed with a UNIQUE constraint error for a person who had been removed from that agent before. Joining with an invite through an app the agent has since left is refused without using up the invite; reloading the invite page offers the apps it is on now.
- **Google:** after reconnecting a Google account, an agent that was importing the old sign-in at that moment showed as up to date; it now shows as needing a re-attach. An agent's Connections panel said no Google accounts were connected when reading them failed; it now says it could not read them.
- **Access overview:** Verify now said a removed person was still let in when their only approval sat under a turned-off bot account in OpenClaw's pairing store; that approval no longer counts. A "different bot token is running" warning disappeared when a later Verify now could not read Hatchabot's copy of the token; it now stays, and the check says what it skipped.
- **CLI:**
  - `hatchabot rebuild --outdated` reported every running outdated agent as queued and exited 0 even when the server refused some or all of them. It now counts only the rebuilds that started and says how many did not.
  - `hatchabot switch-source --agents` with an empty list switched every agent you own. It is now refused.
  - `hatchabot app inspect`, `app install` and `app create` turned every git address into a local folder that did not exist. They now accept a git address (https://…, ssh://…, git@…) as documented.
  - `hatchabot pairing` with no agent named stopped with "Not found" at a web-only agent. It now asks every agent of yours that is on a chat app.
  - `hatchabot adopt` took the first source in the list. It now puts the new agent on your ⭐ default AI source, as `create` does.

For maintainers:
- `scripts/promote.sh` reported "CI failed" for a CI run still going when the token could not watch it. It now waits for it by polling.
- `scripts/land.sh` said a failed pull request was closed without GitHub confirming it. It now says so only when GitHub confirms it; otherwise it names the pull request, says it may still merge, and exits 3.
- A deep audit of v2.166.2 by parallel reviewers: 103 findings (15 P1, 88 P2), all fixed in this release, with regression tests and entries in `docs/troubleshooting.md`.

### Changed
- **Moves:** a move to another Hatchabot that would land on the destination's ⭐ Default source of another vendor is refused, and the refusal offers that server's source of the agent's vendor: **Move onto …** (CLI: `hatchabot rehost <agent> <server> --profile <id>`) puts the agent on it. Before, the move was approved for the matching source and then ran on the Default.
- **Uninstall:** `uninstall.sh` now asks Docker first, so a stopped daemon blocks `--purge` (exit 2), and a plain uninstall exits 1 when it could not stop the agents or the service. `--purge` refuses while agents run on a runner; the new `--forget-runners` purges anyway. `npm unlink -g` runs only when the global link leads to the install being removed.
- **Channel timer:** it follows the channel in `~/.config/hatchabot/channel` (the one chosen last); `follow-channel.sh --install <channel>` writes it, as `hatchabot upgrade <channel>` does.
- **CLI:** `hatchabot rebuild --outdated` exits 1 when any rebuild was refused.
- **Download copy:** the file now carries the agent's setup fields, app record and switches. An older Hatchabot ignores them, and older files still import.
- **API (additive):** `PUT /v1/agent-classes/:id` (and `POST /v1/agents/:id/class`) return `modelPending`, the agents left on their old model; `POST /v1/agents/:id/model` returns `failed`; `POST /v1/agents/:id/class` takes an optional `reviewed` object; `/v1/usage/spend` may carry `unpriced`. `GET /v1/agents/:id/connections` answers 502 when it cannot read the list (it answered an empty list). `POST /v1/join` answers 409 when the chosen app is gone. `POST /v1/agents/:id/data-sources` answers 409 at 32 sources or for a name being added. An AGENTS.md save while a public repo's first sync runs answers 409 ("Another operation…").
- **Docker:** a container paused outside Hatchabot now counts as an error: a running agent with one is marked failed, and archive or quiesce refuse it. Hatchabot itself never pauses containers.

## [2.167.0] — 2026-10-26

### Added
- **Usage → Context now: set or take off an agent's context cap** in its row (the **Cap** menu: None, or 100K to 500K below the model's window). It asks first, saying where the agent will compact and whether its conversation is already past that. Until now a cap could be set from a Recommended item or the Hatchabot agent, and taken off only by asking the Hatchabot agent.
- **Change icon → ✨ Ideas from Hatchabot:** the management AI suggests about eight different emoji for the agent, each on a colour, as a row to choose from; press it again for more (it never repeats one it has shown). Nothing changes until Save. The button used to pick one icon and save it at once, and asked again it often picked the same one. Without an AI (none set up, or it is busy) the keyword table's matches stand in, and the dialog says so. `POST /v1/agents/:id/icons/suggest`.

### Changed
- **Removing a repo removes it from the agent completely:** its copy in the agent (anything not pushed goes with it, and the confirmation says so), its deploy key with any `.pub` beside it, and its mention in the agent's AGENTS.md, for public repos too. Before, the clone stayed as a folder. Only a folder whose origin is still that repo is deleted; an agent that is asleep or busy has it done at its next start.
- **The Usage button is a dollar sign** (it was a bar chart), in the header and on an agent's Overview → Checks.

### Fixed
- **Sharing → Access** drew the grey parts of each line (its mark, its note, when it was last seen) each on a line of its own, which squeezed the words between them to one a line. A rule meant for a settings row's own note reached into the lines inside it; it no longer does. Each thing is one line now: its mark, what it is with its note, and when it was last seen. **Verify now** sits beside the summary.
- **Usage → Spending** stacked every label, box and button on a line of its own, for the same reason. It is two lines now, **Tell me** and **Limit**, with their boxes in line and the menu its own size.
- **Overview → App** had no outline, unlike the rows around it.
- **A repo that never cloned although its deploy key was on the repo** ("The repo rejected this agent's deploy key", while Test passed): a `<repo>_deploy.pub` left beside the key made ssh offer that file's key instead. Each sync now removes a `.pub` or `-cert.pub` beside the key. Rebuild an agent that has the message.
- **Check all flagged nearly every agent** with "Gateway is only bound to loopback…" and "Gateway bound to "auto" (0.0.0.0) (network-accessible)": OpenClaw's doctor describing how Hatchabot runs every agent with a console. Both are counted as known now, matched line for line; an unauthenticated or any other bind still shows.
- **On an iPhone home-screen app the View by pills were hidden behind the header**, and scrolling up never brought them out: the header was pinned below the status bar and covered what followed it. It now holds the status bar in its own padding.
- **Usage → Context now** showed a 1M window as "1.0kK". Its "Per call (median / 90%)" column is two now, **Typical call** and **1 in 10 over**, with a note on what they measure; **Window** is the model's own, and the cap has its own column.

## [2.166.2] — 2026-10-24

### Security
- **Importing a copy:** a bundle's folder data sources were re-attached on the local machine for whoever imported it, where sharing a host folder is otherwise the machine owner's alone (an import file is unsigned, so a member's file could have named any folder). Folders now come back only when the importer owns the machine; others are listed in the import's log as before.
- **Invites:** `POST /v1/join` now counts guesses at an invitation code as the lookup route already did (ten misses, then refused for a while); on the private listener nothing else limited it.
- **Bot tokens:** a pasted Telegram token must have a token's shape before it is used in the request to Telegram; one with a slash or a question mark could address another method of Telegram's API with that token (never another host).
- **`hatchabot doctor`** probed a TLS install with certificate checks turned off process-wide. It now trusts the install's own certificate file beside the system roots and otherwise checks like any client.
- **Re-check and Verify now** run once per agent at a time (a second call while one runs gets 409): each call asks the platform with the stored token, or runs commands in the agent's container, and nothing bounded how often.
- **Smaller hardenings from the public repo's code scan (CodeQL):** the quiesce step of Bring in from OpenClaw refuses an account id that is not an account of its own (`__proto__`); the recipient address of a share is capped at 254 characters before the pattern check (a 1 MB non-address stalled the server); the management assistant's web reader unescapes HTML entities once; the join page escapes the channel label too; the retired management MCP server file is removed.

## [2.166.1] — 2026-10-24

### Security
- **Dependencies:** fast-uri 4.1.5 → 4.2.3 (GHSA-333x-w4r6-6crp, GHSA-w74x-v6f9-j3xg, GHSA-wjr9-j795-jxcr, GHSA-xhq7-xmqj-769h: URI parsing flaws in a library fastify's validation uses; found by the publish kit's dependency check).
- **Stored secrets and second-factor keys:** the AES-GCM seal on bot tokens, API keys and authenticator secrets now fixes the authentication tag at 16 bytes. Node accepted a tag of any length from 4 bytes when none was given, so a tampered row with a cut-down tag would have been far easier to forge (the rows are written by Hatchabot itself, so nothing exploited it). Found by the publish kit's code check, which now runs on every pull request (`kit-checks`).

### Changed
- Fresh screenshots in `docs/deck` (and on hatchabot.com) from v2.166.0, with Context now on the Usage page; the deck and `docs/whats-new.md` now cover v2.145 → v2.166 (the deck said v2.143, and that app deployment from a repository was "being built now").

## [2.166.0] — 2026-10-23

### Security
- **Dependencies:** zod 4.4.3 → 4.6.7 (GHSA-mrhx-c7xc-m3w5, high: memory exhaustion validating an oversized array; Hatchabot's request-body limit bounded it, and the API sits behind sign-in), fastify 5.12.5 → 5.12.7 (GHSA-389g-gv7q-r4x8, low) and vitest 4.1.11 → 4.1.12 (two moderate advisories in its mock registry; a development tool, not installed anywhere). `npm audit` is clean.

### Fixed
- **Console:** every agent's console warned "Could not store the previous draft in browser storage. It remains available in this tab." on each pause in typing, and the browser's console showed `QuotaExceededError` from OpenClaw's service worker. Through Hatchabot every agent's console lives under its own path on one site address, so each one registered OpenClaw's service worker and cached its own copy of the console (55 MB a build, three builds kept), and a household of agents filled the browser's storage for the site; the draft store shares that quota. The proxy now answers each console's `sw.js` with a stand-in worker that keeps nothing, throws away the caches the real ones left behind and unregisters itself, so a browser cleans up on its next visit. Until then, clearing site data for the Hatchabot address does the same by hand. (The entry in v2.165.0's playbook that blamed a large attachment was wrong.)
- **Import:** a template's setup form opened right after another was submitted could be cancelled by the first form's closing, so the import silently did nothing. The late close is told apart from a cancel now.
- **Home screen on a phone:** the sort buttons (Age, Name, Activity, My order, and Cost under View by → Cost) ran past the edge of the screen and the last could not be reached. They wrap now. The click-through gate opens the page a second time at a phone's width for checks like this.
- **Files on a phone:** sound, video and PDF opened in a new browser tab, which the app installed on a home screen has no way back from. They open in the tab itself now, in the browser's own player or reader, with **← Back**, as text and images did since v2.165.0; **Open in a tab** and ⬇ stay in the bar.
- **Import of a downloaded copy:** before uploading, the page decompressed every `.hatchabot` file whole in the tab and parsed it, to see whether it was a template with setup questions. A full copy inlines the agent's volume (up to 256 MB), so restoring an agent froze a desktop browser for a long while and killed the tab on a phone before the upload began. The peek now reads only the first bytes, where a template declares itself, and stops within 4 MB; a copy is uploaded as it is. (Review finding R24.)
- **Importing a template with long setup answers** failed with a bare "Import failed": the answers ride the request's address, and Node refuses one past 16 KB with no body (about five full-length answers). Interim: the page refuses before sending and says how many characters are over, which answer is longest, and that the rest can be finished in the agent's Overview after the import. (Review finding R25; the transport itself is unchanged for now.)
- **Definition editor:** opening SOUL.md, AGENTS.md or MEMORY.md on an agent whose machine could not be reached (a runner asleep, Docker down) showed an empty file ready to save, and Save wrote that nothing over the real file (the pre-edit snapshot has it). A read that failed is now an error in words and nothing loads, so there is nothing to save; a file that is not there is told apart from one that is there and empty. **Push definition** read the master's files the same way: a file it could not read was left out of the push in silence, and a SOUL.md the owner had emptied on purpose stayed as it was on every child while the push reported success. The push now refuses when the master's files cannot be read, and pushes an emptied file as empty.
- **Push definition** wrote into a child whose restore or move was not over (after a restart, with the files still being put right). Each child under such an operation is now refused in the operation's words, named in the result, while the others are pushed; a master under one is refused up front, as every other file-writing action is.
- **Unlink Discord** (Settings → You) forgot your Discord on every agent before removing it from their allowlists, and reported success when that removal failed (an agent's machine asleep): the agent kept admitting the id, and unlinking again had nothing left to remove. It also removed one id from every agent, where a person's id can differ between agents. Each agent now loses the id it knows, its binding goes only once that is done, and when an agent could not be reached the reply names it and says to unlink again when it is.
- **Budgets:** on the 1st, or when a budget was raised, the budget started agents their owner had stopped by hand. v2.165.0 began recording a pause for an agent that was already stopped, so Start could be the take-over it promised, but recorded it like any pause, and the pass that ends pauses started every open one; a machine budget's pool is every agent. The record now remembers that the budget stopped nothing: it closes with no start, and the 100% message says "it was already stopped, so it stays stopped" (or how many "already stopped stay so") instead of "it is paused until the 1st".
- **Members:** Reopen for a member (or Telegram attached again) while an earlier window for the same person was still running: when the earlier watcher's 30 minutes ran out it deleted the renewed window and shut the door, with the new one still waiting. The later window owns the deadline now, as a knock window already did.
- **Scheduled tasks:** a task an agent made in its web chat, pointed at the owner's chat once the agent joined Telegram, stayed bound to that web conversation (`cron edit` changes where a task runs only when told to), so once the conversation was gone its runs failed before anything was sent. It is unbound as it is pointed at the chat (`--session isolated --clear-session-key`; OpenClaw 2026.9.6 and 2026.9.8 both have the flags). A task pointed at a chat before this release is not looked at again: the playbook says how to unbind it by hand.
- **Runner consoles:** opening a runner agent's console when the service's PATH has no `ssh` took the whole service down (an unhandled `spawn ssh ENOENT`). It is "console unavailable" for that agent now.
- **Bring in from OpenClaw:** a one-time task with the same name as an existing one but another day, or a recurring task with another prompt or time zone, was counted as carried and never added. The whole task is compared now; a task brought over before is still not added twice.
- **Templates:** a small template whose setup answers rendered a file past the 256 KB core-file limit made an agent that could not be edited or snapshotted. The import, a Setup values edit and a push to derived children refuse such a rendering before anything is made or written.
- **Usage:** an owner whose last agent was deleted after its final reading kept a lower figure for that day; days are finished for owners with deleted agents too.
- **Budgets:** pausing an agent a budget had moved to a cheaper model, when its own model could not be put back, replaced the record that remembered that model. The pause now waits for the next pass instead.
- **Apps:** a required list setting given as `[]` was accepted as filled; a value kept from before an app update was not held to the field's new type (a text under a number field); a scheduling call that failed outright instead of answering an error left the new jobs in place beside the old; a setting keyed `__proto__` is refused when the manifest is read.
- **Snapshots:** a restore cut off by a restart after making an empty file the copy taken before did not have was marked "nothing was changed"; it is held for the owner's choice, as a mixed state is.
- **Telegram pool:** a rename retried by the sweep that failed again replaced a newer name a lease had queued meanwhile; removing a pool bot now takes its row before its token, so a lease during the removal cannot get a bot that is then deleted.
- **Recent conversations:** a conversation deleted or reset in the agent kept its last message on show in Recent; the next read clears it.
- **Files:** downloading a file that shrank between its size and its bytes ended a short body as if complete, on a connection the next response then shared. The download is broken off instead.

## [2.165.0] — 2026-10-23

### Added
- **Settings → Data:** a **Test** button on every folder and repo. A folder is checked on this machine (there, readable, writable if the agent may write); a repo is asked for its branch list from this machine with its own deploy key, so "the key is not on the repo yet" shows up before a Rebuild fails to clone. The deploy key now appears above the repo list the moment a repo is added, each row says where the agent finds it (`~/.openclaw/<repo>` for a repo, `/data/<folder>` for a folder), and the access button says what it does: **Make writable** / **Make read-only**.
- **Files:** the column headings sort the list by name, size or when changed (folders first; remembered on this device). A text file or an image opens in the tab itself, with **← Back** to the folder, **Open in a tab** and ⬇. Sound, video and PDF still open in a new tab.
- **Usage → Context now:** one line per agent with its model, how big its main conversation was at its last call, the model's context window (or the cap Hatchabot set), how full that is, and the median and 90th-percentile context per call.
- **Settings → Telegram → Use only my own bots:** a tick per person. Their agents then never take a shared house bot; the ready counts follow the choice.
- **Console:** opening an agent's console shows the panel at once, with a spinner until the console has loaded. The server reads behind it took seconds on a cold start and showed nothing meanwhile.
- **Download copy / Move to another Hatchabot:** the file now carries the agent's repos with their deploy keys, and its folders as declarations. A folder comes back only on a machine that has the same path and may share it; the rest are named in the import's log. A move to another Hatchabot checks every folder in its preflight, not only the legacy ones.

### Fixed
- **Home screen:** a browser that blocks site storage (a private window, cookies blocked for the site) showed "Loading your agents…" for ever. Every storage read and write is guarded now.
- **Telegram:** two clicks on Add Telegram at once answered the second with a server error (500); it is a plain refusal now, and one bot is attached. A spare pool bot's token pasted while an agent waits for a bot is refused, as it is when adding Telegram later; before, the pool leased the same bot to the next agent, which then failed.
- **Folders on runners:** a folder is a bind mount of this machine's disk, which a runner cannot see. It was accepted for an agent on a runner and never mounted, while the agent was told it had the data. Adding one to such an agent is refused, moving an agent that has folders to a runner is refused, and Test says so for existing ones.
- **Delete after Download copy:** deleting a stopped agent whose copy had been downloaded parked its bot in this machine's pool, so the next agent leased the bot the copy talks on. The bot is left alone now (`?recycleBot=1` parks it anyway); starting the source again makes it an ordinary agent.
- **Budgets:**
  - A "pause" budget reaching its limit on an agent the owner had stopped by hand said "it is paused … start it in the app (it then runs on until the 1st)" but recorded nothing, so Start was paused again on the next pass in silence. The pause is recorded now, and Start is the owner's take-over as promised.
  - A "cheaper model" switch was counted as made when the runtime was busy, mid-move or waiting for a rebuild, so the agent kept spending on the dearer model while the owner was told it had moved. Only a switch the runtime took counts.
  - An archived agent's budget is neither marked nor told about (its page hides it).
  - "Saved by cheaper models … this month" used UTC's month; it uses the machine's, as every other "this month" does.
- **Usage:**
  - A transcript read that skipped rows it could not decode was stored as a counter reading, smaller than the truth, so the next whole read counted the skipped rows as fresh use. Such a read keeps the profile but writes no total.
  - "Conversation size now" on an agent's Usage tab is its main conversation's last call, not the newest call of any scheduled run or sub-agent.
- **Import:** an import whose first build failed after the volume was made left the volume behind as an orphan. The rollback destroys it.
- **Console attachments:** a body type other than JSON or raw bytes (the Control UI sends attachments as multipart) was refused with 415 before the console proxy saw it. The proxy takes any body type; every other route keeps its 415.
- **Distill** (a child agent's proposal to its master) ran with the 60-second command timeout, so a write-up over a minute was killed and reported as "no usable distillation"; it has the same time as an ask, and is held like a consult.
- **API:** a number where a string belongs (an agent class's name or model, an image rebuild's base, a CLI token's label) answered a server error; it is a 400 now.
- **Container name:** an agent with a long name on a runner with a long name got a hostname over Linux's 64 bytes and could not start.
- **Install:** when the bundle install fell back to the native install, a failed checkout or package install in the fallback was ignored (bash turns `set -e` off inside an `||` list).
- **Doctor:** the fix for "a newer tag is sitting there unused" is `hatchabot upgrade <tag>`, which keeps the channel, takes the upgrade lock and rolls back on failure, not a bare checkout.
- **Copy buttons:** three copy buttons (an OAuth redirect address, a section's names, a report) did nothing on a plain-http address; they go through the same copy helper as the rest.

For maintainers:
- A full audit (docs/audit-2026-10-23.md) by eight parallel reviewers: 77 findings, 26 fixed in this release, the rest listed as a backlog with what each would take.
- `test/audit2026-10-23.test.ts` holds one test per fix.

## [2.164.3] — 2026-10-22

### Fixed
- **Docs and code comments:** four examples that named one of the maintainer's own agents now describe the agent by its kind. The meaning and dates are unchanged.

### Changed
For maintainers:
- The privacy check finds a private name split across a line break, as in wrapped text or a comment that goes on to the next line. This covers the pre-push hook, `--text` for release notes, and CI's `privacy` job. Before, it read a line at a time, and only the publisher's gate found such a name, after the release was tagged.

## [2.164.2] — 2026-10-22

### Fixed
- **Web chat:** a guest could reach owner-only parts of an agent's console, such as session history, downloads and metrics, through a path written with `\`, `%5c` or a leading `//`. The console proxy now refuses any guest path the agent's gateway would read differently from how it was checked, and forwards only the checked path.
- **Moves and rebuilds:**
  - A rebuild waiting in the queue no longer starts an agent that a held move is keeping stopped. That could leave two copies answering one bot.
  - The 10-minute retry of held moves no longer puts a move you settled back on hold.
- **Apps:** installing, updating or stopping an app no longer deletes your scheduled tasks whose names start with the app's id. An app owns only the task names its manifest makes.
- **Budgets:**
  - A "pause" budget now pauses an agent that never goes quiet, at most 20 minutes after the limit. While it waits, you get the 80% message saying it pauses shortly.
  - A "cheaper model" switch is no longer permanent when the agent is started by hand or archived while switched. An agent left on the cheaper model that way by an older version gets its own model back on the 1st, or at once if it is archived.
  - Raising an agent's own "cheaper model" budget no longer switches it back while the machine's "cheaper model" budget is still reached, only to switch it down again on the next pass.
- **Usage:** the month chart's day bars start at your own midnight, not UTC's.
- **Report a problem:** the draft now masks the install's public address and a backup folder outside your home folder (as a whole path only, so `docs/backups.md` stays as it is).
- **Personality editor:** after Revert on a snapshot, the editor reloads once the restore has finished. Before, Save could put the old text back.
- **Files:** at the public address, a single file's ⬇ and its open-in-a-tab link ask for the second factor again, instead of showing an error.
- **Settings → Backups:** household members see only the per-agent table. The owner-only controls, which always failed for them, are gone.
- **Scheduled tasks:** a task made before you had messaged the agent's bot (from a template, the Tasks page or the manager) now starts posting to you once you do, instead of staying silent for good.
- **Adopt:**
  - Adopting an agent from OpenClaw 2026.9 now carries its scheduled tasks; if they can't be read, the adopt message says so.
  - Reminders that run in the agent's main conversation come in as reminders, not as agent turns.
- **Budgets:** a "cheaper model" switch the agent's runtime refused is no longer counted as made. It is put back and tried again on the next pass. Meanwhile the 80% message says the agent moves shortly; 20 minutes after the limit, the 100% message says the switch did not take, and it is tried hourly after that. Once it takes, one more message says so.
- **Usage:** models written with their vendor (`anthropic/…`) or a date get the same price as their bare name, instead of "no price known".
- **Home screen:** unread dots and recent lines read the agent's current session store. A `sessions.json` left behind on agents upgraded from OpenClaw 2026.7 had frozen them at the upgrade.
- **Shared folders:** a folder that holds a custom backup folder (`HATCHABOT_BACKUP_DIR`), or a folder above it, can no longer be shared with an agent. Backups hold the key to every credential.
- **Clone:** a copy keeps the original's AI source and machine instead of moving to the defaults.
- **Web chat:** a guest sending made-up console requests can no longer push an agent's history out.
- **Access → Verify** shows people still admitted in a Slack channel or Discord server, and **Health** shows a Discord or Slack bot that isn't connected.
- **Compressed swap:** zswap with its shrinker on no longer counts as compressed swap, because it writes agents' cold memory to the disk swap early. Re-run `scripts/enable-compressed-swap.sh` if your agents' swap is withheld. The docs now say what zswap can still write to the swap file.
- **Runners:**
  - A failed image copy no longer leaves `docker save` running on this machine.
  - Clicking Install image twice starts one copy, not two.
- **Manager web search** without a Brave key shows each result's description again.
- **Time zone:** `HATCHABOT_TIMEZONE` takes a zone with digits in its name, such as `EST5EDT`. It used to fall back to the machine's zone.
- **Install:** the first-run link, and the CLI's address, read a quoted `PORT` ("8123") without its quotes.
- **Settings file:** the start-up tidy leaves `.env` as it is when moving its lines would change a `$` value for a shell that sources it, or when an `export` value runs over several lines. It used to change the value.
- **Files:** a file whose name ends in `.constructor` (or another of JavaScript's own names) opens or downloads like any other.
- **Health:** the settings check lists errors first and counts every finding, with "… and N more" for those not listed. It used to keep the first 20, so an error could be left off.
- **Icons:** a keycap emoji (1️⃣, #️⃣, *️⃣) can be an agent's icon.
- **Report a problem:** a private address mapped into IPv6 and written in hex after `::ffff:` is masked like its dotted form.
- **API:** a fractional `limit` (`?limit=1.5`) is a whole page size, not a server error (model changes, events, operations, scorecard, token health, task runs, transcript).
- **Sign-in:** a header of the right length in characters but not in bytes is refused rather than answered with a server error.
- **App shell:** the offline shell's service worker deletes only its own older caches, not caches another page on the same address keeps (an agent's console).
- **Files:** an upload with a name of up to 255 bytes now works (a long name had no room for the staging suffix); a failed upload no longer leaves a `.part` file behind; and an upload without overwrite no longer replaces a file that appeared while it was being sent.
- **Adopt:** a workspace given as `~/…` has its absolute paths rewritten too; a sibling folder such as `/data/work+archive` is no longer rewritten as the workspace; and a path with an apostrophe is quoted rather than skipped.
- **Adopt:** a workspace adopted into a stopped (or busy) agent now has its paths and scheduled tasks brought over once the agent is running; before, the answer said "deferred" and nothing came. If the agent's gateway does not answer yet it looks again hourly for a day of the agent running, without holding the agent up meanwhile, and tells you about tasks that still could not come.
- **Adopt:** the copy re-checks each file before and after packing it, and refuses when one was replaced by a link (or its folder by one) since the look.
- **Adopt:** the scan for folders an adopted agent depends on reads at most 400 files, even all in one folder, and at most 1 MB of each.
- **Chat history:** a damaged record in the agent's database is no longer dropped in silence: the export says how many were left out.
- **Clones:** notes up to eight folders deep under memory/ are copied, and a deeper folder is listed among the files not copied.
- **Derived images:** a `<<` inside quotes, such as `RUN echo "use <<EOF"`, no longer counts as an open heredoc.
- **Templates:**
  - A setup field keyed like a built-in name (`constructor`) no longer breaks an import or writes odd text into the copy.
  - A required setup field no longer accepts an answer of only spaces.
  - An export with a scheduled task longer than 4,000 characters is refused, naming the task. Before, the task was cut short without a word.
  - The personal-data warning now also reads task names and setup-field labels and options.
- **Apps:**
  - A required config field keyed like a built-in name is asked for.
  - A field made required asks again for a value left blank while it was optional.
  - Defaults are held to their field's type, like values given.
  - A settings change on the same release runs its tests in a copy, so a failing test can't change the running app.
  - Update works after the app repo's default branch is renamed.
  - A waiting install's secret values are stored all or none; replacing a waiting install that fails part way leaves the waiting one's values as they were. One whose delete failed is removed at the next start.
- **Master and children:**
  - Pushing a master with no setup fields left takes the old ones off its children.
  - A push that fails part way puts back what it wrote to the child.
- **Scheduled tasks:** a change that both edits a task and turns it off (or on) now does both; the switch was ignored.
- **Moving an agent:** when the source machine's images can't be read for a moment, its pinned image is no longer rebuilt elsewhere without the packages its labels list; the move says to try again.
- **Snapshots:** the safety snapshot a restore takes at the 20-snapshot limit no longer prunes the snapshot being restored, so an interrupted restore can still be finished.
- **Templates:** a template's scheduled tasks are no longer added a second time when the agent's task list can't be read during a build; they wait for the next build.
- **Weekly token review:** the review task is made in the agents' time zone (`HATCHABOT_TIMEZONE`), not the machine's. Turning it off removes it under its old name as well as its new one.
- **Context cap:** taking a cap off a model whose id has slashes of its own (`provider/vendor/model`) now removes it from the right entry.
- **Model ledger:**
  - Two model changes within one hour no longer report "0 turns since the switch". The first is "not enough data" because it was changed again within the hour.
  - A switch-back card that can't be written (a full disk) is filed on the next pass instead of never.
- **Adopt:** running Adopt again, or retrying it, no longer adds the old install's tasks a second time. An interval that isn't whole seconds is reported as not brought over rather than rounded to another interval.
- **Budgets:** an agent paused by its own budget no longer starts again when that budget is raised while the machine's budget is still used up.
- **Adopt:** the data-folder scan finds a folder named in quotes whose name has a space (`"/home/you/My Documents"`).
- **Token-use warnings:** a warning that failed to send is tried again every hour until it reaches the owner, rather than counted as told for a day.
- **Download copy and moves:** an agent's own memory cap and swap allowance now travel with it, applied under the receiving machine's rules.
- **Usage:** on a busy machine, each usage pass starts with the agents sampled longest ago, so the same ones are no longer left out pass after pass.
- **Alerts:** an older loop that is still going is listed however many newer ones have cleared.
- **Stale runtime pins:** the cleanup reads all of an agent's conversations, not only the first 500.
- **Usage trend:**
  - Deleting an agent no longer lowers the cost already recorded for that day.
  - A missing day after Hatchabot was down at midnight is filled in.
  - An agent's tokens on two API sources are priced at each source's own model.
- **Logs, files and reports:** a slow answer no longer lands in what you opened since. The logs and setup log show the agent open now, a file save no longer closes the editor you opened meanwhile, and a report save no longer changes the draft you switched to.
- **Google accounts:** a removal is no longer counted as done when gog lists accounts in a shape Hatchabot cannot read.
- **Chat app doors:** a Discord or Slack invite window no longer keeps the Telegram door open after the owner's first message is claimed. A pairing read that fails no longer ends the watch for a first message: it is tried again.
- **Sleep:** an agent no longer goes to sleep just after a conversation that finished while the idle check ran.
- **Web chat:** turning web chat off for a guest during a wake now stops the message that woke the agent.
- **What it can reach:**
  - Verify now finds a Discord or Slack bot running another token, as it did for Telegram.
  - A chat app or account that is turned off no longer counts as letting someone in.
- **Clone:** a credential whose value could not be read is now named in the clone's message, not left out in silence.
- **Bots:** the census no longer calls a bot reclaimable, or polls it, while its agent is being built or rebuilt.
- **Unread:** a web-chat guest's unread mark now follows only their own conversation.
- **Runtime tab:** a capability probe that times out no longer leaves its container running.
- **Adopt:** tasks made in the old install without `--agent` come with its default agent, as OpenClaw runs them.
- **Apps:** an update that needs a value it has not got asks for it on the agent's page, under the app's row.

### Changed
For maintainers:
- `scripts/promote.sh` promotes only a release whose GitHub release is published and has its manifest.
- `scripts/promote.sh` refuses while a release that is tagged but not yet published would move the channel back.
- `scripts/promote.sh` says so when the pull request is still open after `land.sh` stops waiting.
- `scripts/promote.sh` writes the rollback statement the publisher's gate asks for.
- `scripts/release.sh` refuses to tag a commit whose `channels.json` is behind.
- `promote-images.yml` refuses a backwards move that is not a fast-lane commit, and fails when a channel names a release that is missing or still a draft.
- Each tag's release workflow runs on its own, so a third tag can no longer cancel a waiting release.
- The live-test gate counts a failure after a pass.
- `scripts/land.sh` waits when it can't read the Actions runs or the commit statuses, or when no CI run has started yet, instead of merging on the other source alone.
- The upgrade check covers the newest release.
- `scripts/release.sh` refuses a pre-release version (the publisher publishes `vX.Y.Z` only, so its tag would never reach the public repo), and the public repo's release workflow takes the same versions `release-check.sh` does.

## [2.164.1] — 2026-10-17

### Changed
- v2.164.0 was tagged but never published: the publisher's secret scan stopped it on sample values in the tests that look like credentials. They are now built when the tests run, and CI scans the whole tree the way the publisher does. This release carries the same changes.
- **Releases reach this repository through a gated publisher.** Work happens in a private development repository; each release tag there is checked for private values, held for an hour, checked again, and published here as one `Release vX.Y.Z` commit and its tag. The release workflow now starts on that tag, and the runtime image's `:stable` and `:beta` move when `channels.json` changes on `main`. Installs, upgrades, bundles, images and attestations work as before.
- For maintainers: `hbt release X.Y.Z` tags the release for the publisher (`--draft-only` is gone), `hbt deploy` deploys the newest published release, and `scripts/promote.sh` promotes only a published release (docs/releasing.md).

## [2.164.0] — 2026-10-17

### Changed
- **Releases reach this repository through a gated publisher.** Work happens in a private development repository; each release tag there is checked for private values, held for an hour, checked again, and published here as one `Release vX.Y.Z` commit and its tag. The release workflow now starts on that tag, and the runtime image's `:stable` and `:beta` move when `channels.json` changes on `main`. Installs, upgrades, bundles, images and attestations work as before.
- For maintainers: `hbt release X.Y.Z` tags the release for the publisher (`--draft-only` is gone), `hbt deploy` deploys the newest published release, and `scripts/promote.sh` promotes only a published release (docs/releasing.md).

## [2.163.0] — 2026-10-12

### Fixed
- **A web-chat-only agent can deliver scheduled results to its web chat.** An agent with no chat app now knows its scheduled results arrive in its web chat conversation, and no longer tells you that you need Telegram for, say, a daily summary. It gets this at its next rebuild.
- A scheduled task an agent makes in chat is pointed at the right place within about 5 minutes, instead of waiting up to a day for the daily pass. Its first run no longer fails with "no configured channels detected". The check reads each running agent's task list directly (about 65 ms each) and starts OpenClaw's slower command line only when a task needs changing.

### Changed
- **Archive and Delete are at the foot of an agent's Overview**, in an "Archive or delete" box, instead of at the end of its Advanced tab: removing an agent is an everyday action.

## [2.162.0] — 2026-10-11

Fixes for the 31 issues an automated review filed on GitHub (#198–#228), and for gaps left open in v2.160.0. Each fix has a test that failed before it, and a docs/troubleshooting.md entry.

### Fixed

#### Backlog from v2.160.0
- After a rebuild that switches an agent's AI source, its last hour of calls is no longer counted under both sources.
- An app waiting for a new agent, set up before v2.160.0, has its passwords and keys moved out of the database into the secret store when the service starts.
- A console link (`#console=`) opened right after closing a console now opens it, instead of doing nothing.
- A Google account list gog answers with `null` counts as unreadable, not empty (gog prints an empty list as `[]`), so a failed removal is never taken as done.
- The deck's control-panel slide shows the current home screen.

#### Snapshots, sleep, classes and upgrades
- Restoring a snapshot now also removes a MEMORY.md (or other core file) that was created after the snapshot was taken.
- A sleeping agent wakes for the first message after a service restart, and an agent set to "Never sleep" is no longer put to sleep by a sweep already under way.
- Setting a class's memory cap again after it was refused now really retries it.
- Upgrades keep their lock however long they take, and the macOS service installs from folders whose path contains `&` or quotes.
- Tidying `.env` no longer changes a value that is set by both an `export` line and a plain line.
- Removing a member also clears them from app-wide and group allow lists, and the home screen no longer briefly shows removed sources, machines or answered pairing requests.

#### Privacy checks and problem reports
- Report a problem masks the keys and settings of every agent whose failures a report includes, not only the agent it's about.
- Credentials written as `password=$…` or `password = …` are now masked in reports and failure messages.
- A long report no longer keeps the first part of a credential where text was cut to fit.
- Reports hide private IPv6 addresses (such as a runner's `fd…` address) the way they already hid private IPv4 ones.
- The GitHub privacy check now reads every commit in a change, a branch's first commit, and the text inside binary files. A git command that fails makes the check "incomplete" instead of passing.
- The daily privacy watch reads every release note, so an edit to an old release's notes is caught.

#### Sign-in and accounts
- Two second-factor removals sent at the same moment can no longer leave an owner with no second factor while public access is on.
- A password change or new recovery code checked with the old password no longer overwrites a reset made at the same moment.
- Google sign-in: creating an account with an email and password now sends the verification email, with a "Send the link again" button. Several people signing in right after a restart no longer get "could not be verified".
- If Sign out cannot reach Hatchabot, the page now says you are still signed in instead of quietly staying signed in.
- `restart.sh` and upgrades now check a service that serves HTTPS itself or listens on one address correctly, instead of rolling the upgrade back.
- Refused cross-site requests no longer write invitation codes into the service log.

#### Other machines, git sources, imports and backups
- Calls to another Hatchabot server now check the address they actually connect to, and never follow a redirect. A name that points back at this machine is refused, and a move's archive can't be sent elsewhere.
- A git source's SSH host key is trusted on first contact only; a changed key is refused, with steps to check it.
- Multi-line credentials (PEM keys, JSON) no longer show on the docker command line while an agent is built.
- Restores and imports: a damaged file is refused before anything is deleted, and a timed-out import reports its failure only after its container is gone, so the rollback has the volume to itself.
- Backups: two runs can no longer both take over a killed run's lock, and a runner backup that times out has its container removed.
- A Files download that receives nothing for two minutes fails instead of hanging.

## [2.161.0] — 2026-10-11

### Changed
- **The runtime image is built on OpenClaw 2026.9.8** (it was 2026.9.6). This release carries nothing else. 2026.9.8 has been the default on the maintainer's machine since 2026-10-07 and passed every live test there, including the candidate gate. Installing or upgrading to this release gets the 2026.9.8 image; an agent moves onto it at its next rebuild. Claude Opus 5.5 on a Claude subscription needs OpenClaw 2026.9.7 or later, so agents on this image can use it.

## [2.160.4] — 2026-10-11

### Fixed
- The clean-install live test waits up to a minute for the service after `hbt upgrade`: asked the moment the upgrade finished, systemd could still say "activating", and an upgrade that had worked was marked failed.

### Changed
- Fresh screenshots in `docs/deck` (and on hatchabot.com), with the Usage page in outlined sections.

## [2.160.3] — 2026-10-11

### Fixed
- The `privacy` live test no longer flags the maintainer's own address in a squash merge's `Co-authored-by` trailer when it reaches it through a release tag (a lightweight tag's message is its commit's); commit messages already allowed it.
- Clean-install live tests run side by side get their own VMs: two started in the same second were given one name, and the second failed to launch.
- Live tests ask a read again when the service closed a reused connection as it was sent, instead of failing in cleanup.

## [2.160.2] — 2026-10-11

### Changed
- **Usage pages are split into outlined sections**, like the agent sheet's: the two cost pies, the chart over time, the last day and conversation size, where the tokens went, and the calls per model each sit in their own card.

## [2.160.1] — 2026-10-11

### Changed
- **An agent's Usage shows where its tokens went as a donut chart**, beside the one for what they cost: cache writes, cache reads, output and new input, the total in the middle, each part's tokens and share in the legend, in the same colours as the cost chart. It was a thin bar with a line of text.

## [2.160.0] — 2026-10-10

A reliability and hardening release: about 170 fixes from a security review of v2.159.0 and from the 129 issues an automated review filed on GitHub. None of the findings let one household account reach another's agents or data, and none needed no sign-in; most were places where a failure (a read that failed, a stop that did not take, a step cut off by a restart) was reported as success, or where a recovery path skipped a check the normal path makes. Each fix has a test that failed before it, and a docs/troubleshooting.md entry.

### Fixed

#### Moves, restores and archives
- A move that fails and can't remove its copy on the other machine now waits for your choice: remove the copy, or say you did. The agent can't be started meanwhile, so two copies never answer the same bot.
- A restore cut off by a restart says plainly when the agent couldn't be confirmed stopped, instead of claiming it was.
- "Put back the copy from before" now applies today's members, bot and settings before starting. A restore that couldn't apply all current settings keeps Slack and Discord off until the next rebuild, and removes Google accounts that are no longer attached.
- An archive cut off by a restart now waits until the agent is confirmed stopped before finishing.

#### Access and sign-in
- Unlinking your Telegram now also stops new agents from picking it up again; existing agents keep working until you remove it there.
- If someone is removed just as their invite lets them in, they can no longer chat with the bot.
- Access checks now find people let in by a chat app's channel-wide or group lists.
- Adding a passkey or signing in with one works with Hatchabot open in several tabs.
- Resetting someone's second factors also cancels any passkey they had started adding.
- Making new backup codes can no longer lose your old ones if it fails part-way.
- Invitation codes no longer appear in the service log.
- An agent you disconnect from another no longer gets one last answer from it while it wakes.

#### Connections and cleanup
- Saving a different Google OAuth client now asks first and says how many accounts will need connecting again. Accounts made with an earlier client are marked in Settings → Connections. Removing the client reports an error when it fails instead of saying it was removed.
- Disconnect in an agent's Connections now fully detaches a server-connected Google account, so a restart or rebuild no longer brings it back. A removal that failed is no longer mistaken for one that worked.
- Removing a repo source keeps trying to take its deploy key off the agent until it is gone, and reminds you to delete the key on the repo's host too.
- Deleting an agent no longer reports success when some of its stored keys could not be deleted (press Delete again). Keys left behind earlier are cleaned up when Hatchabot starts.
- In "run an app from a repo", picking a different Google account now updates the app's mailbox to match.

#### Chat history and the Hatchabot agent
- Download history and Recover context now work on agents running OpenClaw 2026.9. They read the agent's own database, including conversations from before a reset.
- Recover context no longer hands an agent a conversation it is still having, such as another person's web chat. If the agent can't be asked to read the recovered file, the click says so.
- A chat history that can't be read now shows an error with the reason, not "No chat history found" or an empty web chat.
- Web chat history keeps picture-only replies (shown as [image]), the same notice sent on different days, and on 2026.7 the conversation from before a reset.
- On a Claude subscription, the Hatchabot agent's large actions now raise their confirmation card, and your messages are no longer read as its own.
- Hatchabot agent: search result numbers never open the wrong page, long "waiting for you" Telegram messages are no longer refused, outcome notes reach it after a move or rebuild, and a failed compaction no longer shows as running forever.

#### Releases, images and the runtime
- Installs, upgrades and image pulls refuse a release from v2.159.0 on that has no release manifest, instead of falling back to its checksum file or image tag.
- A derived image's lines can no longer leave the image running as root (a trailing `\` or an unclosed heredoc).
- Config lint no longer hides real security findings that mention the gateway token.
- Bringing in an OpenClaw agent no longer takes over its bot when Telegram can't confirm OpenClaw stopped polling it.
- `hatchabot login` makes the config file private even when it already existed.
- The Hatchabot agent refuses to end its own image pin from chat, as intended.
- Changing a shared AI source's default model keeps other members' chosen models.
- Memory search recovers by itself after a keys file it couldn't read, and a key retired while a runner's memory search was starting no longer stays valid there.
- Opening Discord or Slack setup for two agents quickly can no longer connect the wrong one.

#### Apps, tasks and files
- Editing a scheduled task in the app changes it in place: it keeps posting where it did (a member's chat, a group) and stays quiet or paused.
- A template keeps a quiet task quiet in every copy made from it.
- Two agents can no longer end up running the same app on one mailbox through the app's default address, an update, or two installs at once.
- App passwords and keys are typed into hidden boxes, and a new agent's waiting app install keeps them in the secret store, not the database.
- A file upload can no longer replace an agent's live conversation database or logins.
- Adopting a workspace copies exactly the files its preview lists; links are named and left out.

#### Budgets and usage
- Budgets: a machine budget set to pause now pauses agents that another budget had moved to a cheaper model.
- Budget and "tell me every $X" messages, and a paused agent's Telegram reply, are retried until they get through, instead of being marked as sent.
- A model switch that fails is no longer announced as "already on the cheapest model". Suggested budgets stay within what the app accepts.
- The Hatchabot agent's budget card now states the action the budget will really take. Recommended items only merge a card that makes the same change.
- Usage figures are more accurate: a new agent's first tokens count, no failed call is counted twice or lost, and calls are filed under the source the agent is actually running. Spike warnings judge each agent on its own measured days.
- A current loop between two agents is no longer hidden by an older one. Turning off the weekly review also removes a review task brought in by a restored agent. Picking a cost window while figures are loading now updates them.

#### Images, classes and rebuilds
- Classes: an image an agent's data cannot go back to is refused, a refused edit keeps the agent's pin, and memory caps from a class are applied (or the app says when they weren't) on assign and delete.
- Automatic rebuilds never take an agent whose conversations could not be read as idle, and a setup cut off before the agent answered is no longer marked running.
- Moving a pinned image to another machine keeps every package (g++ included), a derived image's base tools and plugins, and extras built under a plain version tag.
- The Hatchabot agent waits for a rebuild to finish and says "Failed" when a long change did not happen.
- Context caps never overwrite a hand edit, and an old source's cap is retried until it is removed.
- After a source switch, the new source is no longer shown as working because of the old source's successes; an empty health answer no longer counts as healthy.

#### Templates, sharing and snapshots
- Snapshots refuse to be taken when one of an agent's core files can't be read, instead of quietly leaving it out; an empty file stays empty when restored.
- Restoring a snapshot also brings back the agent's setup values, so the next value change no longer brings back the text you undid.
- Share, Clone and New child stop with a clear message when a file or the task list can't be read, or when the agent has more than 12 tasks switched on or more than 24 setup fields, instead of making an incomplete copy.
- A child or recipient of an agent with setup fields now fills in its own answers instead of keeping the author's; OpenClaw's own upkeep tasks are no longer copied.
- A misspelt yes/no setup answer is refused instead of switching the option off, choices with stray spaces can be picked, and a template whose setup fields repeat a key is refused.

#### Files, backups and reports
- Downloads from Files no longer end as a short, broken file when the copy fails part-way; the browser reports the download as failed.
- Deleting a backup that is still being written is refused until the run finishes.
- Looking inside an archived agent now says when its files couldn't be read, instead of showing them as empty, and long files no longer end in "�".
- Files: the folder you opened last is the one shown, uploads work in folders like `.openclaw-notes`, each failed upload says why, file names keep their spaces, and an odd file time no longer breaks a folder.
- Report a problem no longer fails on emoji, shows the draft you clicked, and keeps a draft whose discard failed.
- Activity previews, and the Discord and Slack setup steps, now recover from a failed read on the next try, without reloading the page.

#### Settings, imports and connections
- Two settings saved at the same moment no longer overwrite each other, and a `.env` value that spans lines is left as written.
- The CLI refuses `--force=false` instead of skipping the question, and `reach on --invited-only` works.
- An agent's own downloaded copy imports again (long model names, many variables); variables containing a NUL character are refused.
- Google connections record only the services you granted, and say which ones you didn't.
- Re-adding a git source, cloning, connecting agents to each other and adopting with `~/` paths now work reliably, and runner keys work in folders with spaces.
- A refused AI-source or manager setting change no longer saves part of it.
- A machine that follows the newest release (the follow-latest timer) deploys only releases published by the release workflow: from v2.159.0 on, a tag must be a published, immutable release whose manifest matches it.

#### Apps in agents
- Changing an app's settings without a new commit no longer deletes the code it is running from, and a restart part-way through no longer reports the change as done.
- An app update that can't put the old version back now waits on the agent's page for you to choose: use the new release, or go back.
- The page says "the running version is unchanged" only when it is, and "its tests passed" only when the app has tests.
- App settings: an empty value clears an optional setting, values must fit their type (a number, true/false, a list, an email), and a required setting Hatchabot can't fill stops the install with the reason.
- App manifests can't repeat a task name or a setting key, and apps now see their disabled tasks; one of the agent's own tasks with no name no longer blocks app installs and updates.
- If an app's config or its live link can't be read, an update stops without changing anything, and the dialog no longer installs a repo read earlier after a later read fails.

#### Scheduled tasks and sleeping agents
- Editing or adding a scheduled task stays with the agent it was made on, and a task can't be added while that agent is being moved or exported.
- Scheduled tasks show intervals to the second and keep the time of one-time tasks; a task list or run history that can't be read says so instead of showing "none" or "has not run yet".
- A task made quiet before you linked your chat now posts to you once you are linked.
- Sleeping agents: an agent whose activity or tasks can't be read stays awake, and a message sent as it fell asleep, or waiting behind a hundred others, wakes it, as does a message after its bot token was replaced.
- A conversation that started on Telegram no longer marks the agent unread, and `hatchabot bots` lists a sleeping agent's bot as in use instead of reclaimable.

## [2.159.1] — 2026-10-10

### Fixed
- **"Compact it now" in Usage shows that it is working.** A summarising compaction takes minutes in the background, and the advice kept showing the size from before it, so the button looked dead and a second click got "Already compacted". The card now says the conversation is being compacted (with no second button) and, once done, uses the size the compaction left; "Already compacted" counts as done, not as a failure.
- The cap advice's title names what it measures: the median call's size, not the conversation's size now.

## [2.159.0] — 2026-10-10

Releases made only by GitHub's release workflow, and installs that check what they download against the release (#37, #38, #47). Changes to `main` now go through pull requests whose checks include privacy.

### Added
- **Releases are made only by the release workflow** (`scripts/release.sh X.Y.Z`, `hbt release`). It checks the commit is on `main`, the versions agree, CI passed and the tag is new; builds the bundles and the runtime image without publishing rights; writes `release-manifest.json` (each asset's size and sha256, the image's digests, the OpenClaw version) and attests it; and uploads everything to a draft and checks it before tagging and publishing. `--draft-only` makes a dry run. (#37, #38)
- **Privacy is checked on GitHub's side too.** A required `privacy` check fails a pull request or push that names a private value, using keyed fingerprints of the values (the values never leave this machine); a daily watch scans new issues, comments, pull request text and release notes. `privacy-check.mjs --sync-ci` refreshes the fingerprints, daily by timer.
- `scripts/land.sh` lands commits on `main` through a pull request that merges itself when its checks pass; `scripts/promote.sh` uses it.

### Changed
- **Installs and upgrades check each bundle against the release's manifest:** its size and sha256 must be the ones the release names. A manifest that is unreadable, for another release, or cannot be fetched is refused, never skipped: the installer then uses the native install, and an upgrade stops with nothing changed. Releases from before manifests keep the `.sha256` check. (#38)
- **The runtime image is pulled by the digest the release's manifest names**, not by a tag, and its OpenClaw version must match. This covers install, upgrade, Settings → Images, recipe base images, and Install image on a runner with another CPU; any other OpenClaw version is built on the machine. The manifest is kept in the data directory, so a restart offline does not need GitHub. (#47)
- **The runtime image's `:latest`, `:beta` and `:stable` move only by a release's manifest digest**, one at a time and never backwards except on a rollback. A release moves `:latest`; `scripts/promote.sh` moves `:stable` and `:beta` with the channel. Rebuilding an old release can no longer change its image or move an alias. (#47)
- Release bundles are no longer replaced on a published release (`--clobber` is gone).

## [2.158.3] — 2026-10-10

GitHub issues #39–#46 (a security audit of v2.158.2), and a web-chat guest's visits.

### Fixed
- **A web-chat guest's visits no longer flood an agent's timeline.** OpenClaw's console app asks for a few owner-only things each time it starts and a guest is refused them by design; recorded on every connection, a chat reopened every few minutes filled an agent's 200-line history overnight and pushed its real setup log out. The app's own startup calls now go to the service log only, other refusals reach the timeline once a day per guest, a visit once an hour.
- **A guest's visit says where it came from:** the browser, the address Tailscale forwarded, and the tailnet user, in Activity and the Setup log.
- Report a problem: after an edit, the review shows the masked text that will be sent (a private name or key typed in an edit), not what was typed.
- **The Hatchabot agent's source search looks for plain text by default**; a regular expression is used only when asked, and every search runs in its own worker that is stopped after a few seconds — one slow search can no longer hold up the app for everyone (#39).
- Reading or searching the installed source no longer follows a link out of it: a link is judged by where it leads, and a link loop no longer traps a search (#45).
- **Report a problem also masks your agents' names and slugs, their members' names and your machines' names, any setting named like a password, token or key however short its value, and the agent's own known keys** — in your edits and in the GitHub link and file too (#44).

### Release and privacy checks
- **The privacy check no longer passes what it could not read** (#41): a missing database beside an env file, an unreadable table, a missing note file, or GitHub's release notes and issues being unreachable now ends "incomplete" (exit 3) — that blocks the push or release and fails the `privacy` live test, where before it said clean or SKIP.
- It also checks file and folder names, branch and tag names, and commit authors, committers and taggers; every result says what it does not read (binary files, images), and `--public` reports how many accepted historical commits it left out (#40, #41).
- `node scripts/privacy-check.mjs --check-hook` says whether this clone's pre-push hook runs the privacy check, through a machine-wide hooks folder too; the `privacy` live test fails when it doesn't (#41).
- The CI secret scan's exceptions are exact fixture values, so a value is no longer hidden because its setting's name contains "example" or "fake" (#42).
- `scripts/promote.sh` commits only `channels.json`; other staged or unstaged work stays as it was, and a failed promote puts everything back (#43).
- `docs/releasing.md` records the decision to keep the history before the 2026-10-09 scrub (#40).
- Release builds are safer from a tampered dependency: every GitHub Action and base image is pinned to a commit or digest, and the build jobs hold no write access — small separate jobs attach the bundles and push the runtime image, to the same places and tags. Dependabot proposes the weekly bumps, and a CI check stops the pins from slipping (#46).

## [2.158.2] — 2026-10-09

Fixes GitHub audit issues #25–#35.

- Archive, export, host moves, and channel handoffs confirm that the runtime is stopped even when its record already says stopped. An unreachable runtime keeps its bot and credentials; channel removal can be retried (#29, #30, #32).
- Failed import cleanup keeps the destination's identity and a held operation. The source stays stopped until cleanup is confirmed; retry cleanup from the destination's operation (#26).
- App recovery preserves both configurations when going back fails, so choosing the new release afterward uses its own settings. App removal and replacement verify that old scheduled tasks are gone, keeping the management record on failure (#27, #28).
- A backup without a usable encryption key is incomplete and cannot prune older sets. Environment-only keys are captured too (#31).
- Peer registration rejects IPv6 loopback, mapped loopback and link-local addresses, and refuses redirects during its probe (#33).
- Hosts with mixed zram and uncompressed disk swap no longer receive compressed-swap allowances. Normal memory-limit reconciliation applies the correction to existing agents (#34).
- The required typecheck gate compiles again, and the use-case coverage checker understands named UI scenarios (#25, #35). Recovery-readiness test timestamps now preserve event order at every time of day.

## [2.158.1] — 2026-10-09

GitHub issues #18–#24, from audits of v2.153.1 and v2.158.0.

### Fixed
- **Moving an agent to another Hatchabot: when the destination's answer is lost** (a dropped connection, a proxy's 504), Hatchabot asks the destination about that exact move, which it records the moment the request arrives (`GET /v1/moves/:id`). It no longer restarts your agent here because the agent wasn't in the other server's list yet — that could leave two copies answering the same bot (#19).
- A destination older than v2.158.1 can only show its agent list: when the agent isn't in it yet, the copy here stays stopped and the move waits — Hatchabot asks again every 10 minutes, or you say on the agent's page whether it arrived.
- **Importing a downloaded copy: the OpenClaw version check had both directions the wrong way round** (#20). A copy saved by OpenClaw 2026.7 imports onto 2026.8+ (the normal upgrade); a copy saved by 2026.8+ is refused on a 2026.7 machine with "Update this machine's image first".
- **Restoring an agent from a backup stops it and confirms it is stopped first, whatever its state** (#21). An agent marked failed whose container was still running had its memory replaced while it ran. If it can't be confirmed stopped (its machine asleep or unreachable), the restore is refused and nothing is changed; **Finish the restore** and **Put back the copy from before** check the same.
- **If a restart interrupts installing an app over another and the old app's scheduled tasks can't be put back, the change waits for you** with **Put its scheduled tasks back**, naming the missing tasks (#22). Before, it said "nothing changed" while the old app's tasks were gone.
- **Deleting a Google connection can no longer be undone by an agent starting, waking or rebuilding while the delete finishes** (#18). Each agent is detached as its access is removed, and an account is only ever imported into an agent it is attached to. Before, the agent could keep the account although the delete said it was removed — and when another account held the same Google login, nothing revoked it.
- **Access check (Sharing → Access): an unreadable list of admitted chat users is no longer taken to mean nobody is admitted** (#23). A removed member who is still let in stays flagged until a complete read shows them gone; the unread source (the pairing store, an allowFrom file or the agent's settings) is named in the skipped list. A folder or key that can't be looked at stays as last found instead of being marked gone. A malformed settings file is reported without quoting it (it holds bot tokens).
- Tests: the public listener's connection-limit test no longer misses connections the server had already closed, which made it fail at random under load (#24).

## [2.158.0] — 2026-10-09

### Added — one recommendations view
- **Recommended:** one ranked list of cost, model and token advice at the top of Usage and on each agent's Usage tab (docs/recommendations-design.md). Each item gives the concern, its evidence, the expected effect in dollars a month (on a Claude plan, an equivalent), one button that makes the change, Details, and Not now (put away until its cause changes). A cheaper model is offered only on solid evidence (≥10 turns over ≥3 days).
- The Hatchabot agent's cost and model proposals appear as Recommended items, marked as its proposal; one click confirms them. Its weekly review reads the same list.
- **Alerts** keeps a live loop, a budget at 100% and — new — today's spike, each linking to its Recommended item, ordered by severity. A budget at 80%, "tell me every $X" steps and a rate-limited source are no longer Alerts lines (steps are still messaged and shown on the tile).
- **One cause, one message a day:** a spike on an agent whose loop was already told today is not messaged again.
- A rate-limited AI source is one item for the source, not a line on each of its agents.
- Budgets, step alerts, a budget's pause and cheaper-model enforcement, and cost badges are unchanged.

### Fixed
- The click-through's console-address scenario starts from a clean console and address (it failed 2 of 12 CI runs).

## [2.157.0] — 2026-10-09

From an outside review: can each agent be recovered, what can each agent reach, and the multi-server controls out of a household's way.

### Added — recovery readiness
- Each agent's page has a **Recovery** row (Advanced): "Recoverable from <date> · last drill <date> passed", or the problem in plain words (left out of recent backups because its runner was asleep, its archive failed, or its volume was missing). **Restore…** walks you through it: pick the backup, see what it holds and what will be undone, then confirm with the agent's name.
- **Settings → Backups** shows, for every agent, its latest usable backup, how many recent backups left it out, its last drill and a status.
- An agent whose newest usable backup is more than 2 days old, or that no backup holds, shows under **Alerts** when the rest of the machine was backed up; the machine's own backup alert no longer names it twice. A failed restore drill is a machine alert.
- **Restore drills are isolated and recorded.** Each agent's copy is restored into its own throwaway volume, with no network, memory and CPU limits, and only that archive mounted — the drill used to mount the whole backup set (its saved key included) and check only one agent. Each run writes a record under `<backups>/drills/` and shows in Activity.
- **Automatic restore drills, opt-in:** Settings → Backups → Restore drills: Weekly or Daily (or `HATCHABOT_DRILL_EVERY`), between 05:00 and 07:00 after that night's backup; **Run a drill now** runs one by hand. Off by default.
- An incomplete backup set counts as a restore point for the agents it captured whole.

### Added — what each agent can reach
- **What each agent can reach:** its page's **Sharing → Access** lists Google accounts, chat bots, folders and repos (with their keys), environment variable names, its AI source, the agents it may consult, and people — what Hatchabot gave it next to what was last found inside the running agent (✓ / ⚠ / ?), with the time, removals still pending, and a read-only **Verify now**.
- **⚙ Settings → Security → What your agents can reach** lists every agent at once, the ones with a problem first.
- An agent that can still reach something it should not shows under **Alerts**: a detached account still on it, a bot it was moved off, a different bot token running, a removed variable or folder still there, a removed member still let in, or a removal pending for more than a day.
- What Hatchabot checks inside an agent is looked at again after every start, wake and rebuild. What the agent set up for itself (keys in its files, accounts it added to gog, people approved in OpenClaw's own console) is shown as **not managed** or listed as not checked — never as verified.

### Changed — an Advanced area
- Settings has a new last tab, **Advanced**, for running several Hatchabot servers and building your own runtime images: Other Hatchabot servers, Runtime images and Derived images, folded until you open them. A household needs none of it.
- Settings → **Hosts** holds only your machines and runners — the way to add a machine. **Automatic rebuilds** moved there from the old Images tab.
- In an agent's Advanced tab, **Move to another Hatchabot** sits under its own **Between servers** heading, below Move… (another machine).
- Adding another Hatchabot server with a field left empty now says what is missing; before, the button seemed to do nothing.

### Fixed
- Clearing a usage spike warning on Usage no longer makes its Telegram message come again while the spike lasts.
- The Hatchabot agent's weekly review gives the reason an agent is near its budget, not the warning again.

## [2.156.0] — 2026-10-09

The last step of docs/operations-and-one-interface-design.md, Part A: long changes run in the background, and the page and the command line follow them.

### Changed
- **Moving an agent (to a runner or to another Hatchabot), importing a full copy, and restoring from a backup or a snapshot run on the server in the background.** You can close the page or the terminal and it carries on; refusals are still said at once. Scripts that need the old answer add `?wait=1`.
- The agent's tile and its **Working on** line show the operation — "Moving to Laptop runner — step 4 of 10, made on the other machine · 2 min" — and a message says how it ended, even when it was started from the command line.
- **Activity** shows each move, import or restore as one line ("Moved to Laptop runner · 3 min"; red if it failed, amber while it waits for you) that opens to its steps.
- **Alerts** puts operations waiting for your choice first, in their own section that can't be cleared, and orders its sections most urgent first (failed agents were listed below general alerts).
- New commands: `hatchabot ops` (what is under way: kind, status, step n/m, outcome, age), `hatchabot ops recover <op> <action>`, `hatchabot move <agent> <machine>`, `hatchabot backups` and `hatchabot backups restore <agent name> <date> --yes`. `move`, `rehost`, `restore`, `import` and `revert` print a line per step and exit non-zero if it failed, was undone or waits for a choice; `--no-wait` returns at once.
- An imported file whose Telegram bot token is rejected, or that sets a forbidden variable, is refused before anything is made.

## [2.155.0] — 2026-10-09

The next steps of docs/operations-and-one-interface-design.md: one interface, and every long change on record.

### Changed — one interface
- **The classic card look is gone; the icon home screen is the only one** (about 1,300 lines fewer in the page). If you had chosen the classic look, Hatchabot shows you once a short map of where each card button went — everything is in the agent's page now: click its icon. A `?ui=classic` or `?ui=v2` left in a bookmark is ignored. Bulk actions → Rebuild all no longer depends on the old header.

### Added — more changes that survive a restart
- **A restore from a backup saves its copy of how the agent was to disk before it replaces anything.** If Hatchabot restarts in the middle, the agent stays stopped and its page offers **Finish the restore** or **Put back the copy from before**; before, that copy was lost with the restart.
- A snapshot restore cut off part-way through its files waits for you: **Finish** or **Revert to the copy taken before** (all or none written settles by itself).
- An archive cut off by a restart is finished if its bot had already been given back, and undone (started again) if not.
- Rebuilds waiting their turn keep their place across a restart; an interrupted rebuild or setup says how it ended.
- An app install, update or roll back cut off by a restart is checked against what the agent actually runs; if they differ, its page offers **Use the new release** or **Go back to the previous one**. An app waiting for its new agent's setup goes in after a restart too.
- A runner's image copy cut off by a restart shows as interrupted, with Install image to try again, instead of nothing. Image copies and **Back up now** appear in the Activity list.

## [2.154.0] — 2026-10-09

The first steps of docs/operations-and-one-interface-design.md: long changes that survive a restart, and a home screen with everything the classic look still had (the classic look goes in the next release).

### Added — changes that survive a restart
- **Moves and imports survive a restart.** Each step is written down as it happens, so when Hatchabot restarts in the middle (an automatic upgrade, a crash, a reboot) it finishes or undoes the change itself where the right direction is certain, instead of leaving the agent stopped or half-made (docs/operations-and-one-interface-design.md).
- **A half-finished import is removed after a restart, never started.** Before, Retry started an agent with an empty memory but the imported bot and members; now you import the file again.
- **A move to another Hatchabot whose outcome is unknown** (a restart, a dropped connection, a proxy timeout) is settled by asking that server whether the agent arrived. Until it answers, the copy here stays stopped and Start is refused, so two copies can never answer one bot; it asks again every 10 minutes, or you choose under Alerts.
- When a machine Hatchabot needs isn't answering after a restart, the agent shows under Alerts with its choices, e.g. "Try again when Laptop runner is back" or "Put it back on This machine".
- Start, Rebuild, Archive, Move, Delete and Wake say why they must wait while a move or import is under way or waiting for your choice.
- New `GET /v1/operations`, `GET /v1/operations/:id` and `POST /v1/operations/:id/recover`; the Hatchabot agent can list operations and make the choice (`list_operations`, `recover_operation`).
- The Setup log says which machine an agent moved to (it always said "another host").
- The startup and periodic check's findings ("found stopped", "its container is gone") appear in the agent's Activity and Setup log, not only the service log.

### Added — the home screen
- The home screen has a **Planned** group: plan an agent by name, make it with one click (New agent opens with the name filled in), and the plan leaves once the agent exists. A plan can be removed by keyboard.
- **My order**, beside Age · Name · Activity, arranges agents the way you put them: drag an icon within its group, use **Move earlier / Move later** on the agent's Overview, or press a group's **A→Z** to put it in order and keep it.
- **Check all** (at the foot of Bulk actions, and on the machine line) runs a health check, including the settings check, on every running agent; problems show on the agent's icon and under Alerts, and a line above the agents says how it went.
- An agent's Overview now says when a template's Setup values were never filled in, with a button to them.
- The Telegram tab has a **Telegram Web** link beside **Open in Telegram**.
- Keyboard and screen readers: the agent page's selects have real labels; its icon is a real button; the View by and agent-page tabs move with the arrow keys; the account menu is a proper menu with arrow keys; the drag-only strips say where the keyboard does the same.

### Also
- A privacy check keeps this household's private values out of the public repository: on every push (`scripts/privacy-check.mjs --install-hook`), on release notes before they are published, and as the `privacy` live test before a promote. CI runs gitleaks on every push and pull request (docs/releasing.md, "The privacy check").

## [2.153.1] — 2026-10-09

GitHub issues #15–#17, from a re-audit of 2.153.0.

### Fixed
- **A proxy's timeout during a move to another Hatchabot could leave the agent running on both machines (#15).** A 408 or 499 answer with a JSON error was read as the other server refusing, so the agent was restarted here without asking whether it had arrived there. Only the refusals Hatchabot's own server sends (400, 401, 403, 404, 409, 413, 415, 422, 429) now count as "nothing happened"; any other answer makes the move ask the other server first.
- **A Google account detached while it was still being attached could stay on the agent (#16).** Attaching and detaching now happen one at a time per agent; a detach that came in during an attach's import was undone by it, with nothing queued to clean up. An attach that arrives while its connection is being deleted is refused.
- **A failed app update could lose a scheduled task and still say "Its tasks are as they were" (#17).** When a task's removal went through but its reply was lost, the old task was never put back. A rollback now puts the tasks back from the jobs the agent actually has, and checks them again; if it can't confirm them, the error says so and how to check them.

## [2.153.0] — 2026-10-09

GitHub issues #7–#13, and the fixes from a deep review of the whole codebase (security, concurrency, the web app, the shell scripts, and the newest features).

### Security
- First-run setup: two first-account requests at the same moment can no longer both become host owners (#7).
- A recovery code can be used only once, even by two requests at the same moment (#8).
- After someone's second factor is reset, removed or replaced, sign-ins made before at the public address must give the new factor; re-enrolling no longer makes an old cookie count as verified again (#9).
- Only the machine owner can add a local model server. Its address check could otherwise be used by any account to probe the home network.

### Fixed — agents, bots and the lifecycle
- **Archive during a Start, Stop or wake could leave an archived agent running on a bot back in the pool (#10).** Start, Stop, wake, the budget pause and Telegram detach now hold the agent's lifecycle lock and check the agent again inside it; a clash gets "Another operation is already running on this agent."
- **A detached or deleted Google account could stay on an agent (#11).** Removals are recorded before anything is deleted and retried at every start, wake or rebuild until gog confirms the account is gone; a shared grant is still not revoked.
- **A restore that failed and could not be undone restarted the agent on a half-written volume (#12).** It now stops the agent, marks it failed with what happened, and keeps the copy taken before the restore under `restore-safety/` in the backups folder; restoring again is allowed on a failed agent. A snapshot restore that fails partway says which files it already wrote.
- **Reconcile could mark an agent failed right after a move (#13)** when a status question to the old machine was answered after the move finished.
- Changing an agent's Telegram bot can no longer leave two agents polling the same bot. The whole handover is one operation. A pasted bot goes back to the pool only after the agent has stopped. If the agent won't stop, it keeps its bot and you're asked to try again. A rebuild always follows, even when one was already queued.
- Start waits while a rebuild is under way or queued, so it no longer boots a container still holding a bot it just gave back.
- Removing a member while a move, rebuild or restore is running now says "busy" instead of scrubbing a volume that change would then undo.
- A model change made during a move, restore or rebuild is saved and applied with that change. It no longer edits the volume underneath it or retires its memory-search key early.
- Two compactions of one agent can no longer start at the same moment.
- An app install or update checks the agent again after fetching the release: if it was stopped, moved or updated meanwhile, it stops and says so.
- Agent-to-agent call tokens: a failed save or two grants at once can no longer leave an agent with a token that never works. A mismatched token is minted again on the next grant.
- A pool bot leased during another agent's farewell is no longer renamed "Hatchabot (unassigned)" later.
- Detaching a Google account while the agent's connections are syncing no longer puts the account back.
- Moving an agent refuses if it moved elsewhere meanwhile, and exporting a volume that doesn't exist fails clearly instead of copying an empty one.

### Fixed — runners, memory search and browsers
- A move to or from a runner that failed and rolled back no longer leaves the agent's memory search refusing it (401) until its next rebuild.
- Install image: a runner with a different CPU from this machine now gets the published image of the same OpenClaw version instead of a copy that cannot run there. If no such image exists, it is refused with a clear message.
- Install image: a copy is no longer stopped as "stalled" while the runner is still unpacking the last layers.
- Each agent's own browser: a second Hatchabot on the same Docker no longer removes this one's browsers. Sweeps no longer overlap. A browser image build that fails is retried after a minute, then twice as long each time up to an hour, instead of every minute for every agent.
- Switching an agent's browser while a rebuild is already under way now says the switch may not be applied, instead of claiming it is rebuilding.
- Removing a runner now also removes its memory search service (containers, volumes, network), its browsers, and its key and state on this machine. If the runner doesn't answer, you are told what is left on it.
- An external embedding server (`HATCHABOT_EMBED_URL`) is used only for this machine's agents; runner agents use the runner's own service.
- Copying the memory search files to a runner no longer puts a cut-short file in place.
- Importing a full copy (a Download) with "no Telegram" is now refused with an explanation, instead of restoring its bot anyway.

### Fixed — backups
- Backups: a runner agent's newest backup is never pruned, even when its runner has been asleep at backup time for longer than the retention.
- Backups: an archive that fails on a runner that answers now marks the set incomplete instead of being skipped.
- Backups: a runner volume that is missing is reported as missing, and is no longer auto-created as an empty archive and an empty volume on the runner.
- Backups: the copy a move left on this machine is no longer backed up under the agent's name, where a restore could roll its memory back to the day it moved; it is named as a leftover.
- Backups: the nightly run and "Back up now" no longer write the same set at once; a failed archive never leaves a torn file under the real name.
- Backups: an existing backup folder (a shared NAS folder) keeps its permissions; each dated set is still private.
- `restore-drill.sh` drills the newest complete set and says so when there is no backups folder.

### Fixed — install, upgrade, uninstall and promote
- **Uninstall** acts on the install it is run from. If the service runs from another checkout it stops and names both; `--installed` removes that one instead. Before, running it from a test or dev clone could purge the real install's agents, data and `.env`.
- `uninstall.sh --backups` deletes only Hatchabot's dated backup sets and keeps the folder if anything else is in it. `--purge` no longer deletes a backup folder that sits inside the data folder.
- `uninstall.sh --purge` keeps runtime images and the agents' network while another Hatchabot install on the same Docker still has containers. It checks image use by ID, and uses the network name from `.env`. A bundle install's `hatchabot`/`hbt` commands are removed too.
- Automatic upgrades no longer give up on a release they never tried: no network now means "try again". A release whose install keeps failing is retried less and less often, then set aside after 8 failures in a row, and the service is no longer restarted for an install that failed.
- An upgrade or deploy that stops part-way puts the previous release and its dependencies back.
- The channel timer no longer switches a machine back to its own channel after `hatchabot upgrade beta`.
- The installer says when it cannot reach GitHub. Behind a captive portal it stops instead of installing the newest release, and stable never falls back to the newest. Re-running it on an existing clone install upgrades safely (with rollback). On Alpine/musl it no longer stops silently.
- Service setup works without a `docker` group (rootless Docker, Podman, Docker Desktop for Linux) and without `$USER`.
- Upgrade locks and the database-driver build log are per user (shared hosts).
- Production deploys install dependencies the same way upgrades do (database driver compiled where needed).
- `promote.sh` publishes only the promote: it requires local main to match origin/main and the tag to be on main, takes CI only from the push to main, and undoes its commit if the push is refused.
- Rebuilding a runtime image under an existing tag that fails its version check gives the tag back to the previous image.

### Fixed — the web app
- Settings → Budgets: Save takes the values beside it. An agent's Usage tab left a hidden copy of the same controls in the page, and Save could read and store that copy's old values.
- People an agent is shared with no longer see Wake, Start, Retry, Inspect or Restore buttons that would only fail.
- At the public address, downloading or importing an agent, sharing a copy, uploading files and downloading a folder now ask for your second factor and then carry on, instead of failing.
- "New agent from a repo": when a step after creating the agent fails, the half-made agent is removed, so Create works again without "name taken". A failed app install or update now shows its tests' output.
- Your Hatchabot agent no longer offers "Let them in" to strangers (it is yours alone).
- Recover context and Share a copy now have a real Cancel: Esc or Cancel no longer starts the job or saves the file.
- An agent's console no longer marks replies as read while the browser tab is hidden.
- A deleted agent no longer briefly reappears when two refreshes overlap.
- Web chat: you can talk to another agent while one is still thinking, and its late reply is announced instead of lost.
- The Inspect dialog no longer shows one agent's file or conversation under another.
- Discarding a problem-report draft asks first.
- The schedule's "cancel", a member's remove × and "fill its Setup values" can now be reached and pressed from the keyboard.
- Safer handling of links and text from the server: https-only chat links (the join page too), and long notes shown whole. A malformed `#console=` address no longer causes an error.

### Tests and live tests
- Live tests: a run that tested nothing fails, and a run that skipped a part is recorded as a skip; `runner-scenarios --old-image` points the runner's default image back on Ctrl-C; the console test always removes its signed-in Chrome; the promote gate counts only committed runs and names tests due on another kind of machine; tests are due when the routes and commands they use change.
- The click-through gate's stub answers backups like the real server, and the run has more time; with about 100 scenarios it no longer fits the old budget.

## [2.152.1] — 2026-10-09

### Security
- **A crafted address could skip the sign-in check.** The sign-in hooks exempt the agent-to-agent call (`POST /v1/agents/:id/message`, which checks its caller's own token) by testing the raw URL. The router stops at `#`, so a request such as `GET /v1/agents/<id>#/message` passed that test, skipped the sign-in check, and was served as `GET /v1/agents/<id>`. With no signed-in person the request counts as the built-in local owner: that owner owns nothing with accounts or Google sign-in, but **with the single shared password (password mode) it is the owner**, so any route could be reached without the password. Browsers never send `#`, so it took a hand-made request to the app's address.
  - The exemption now requires the router's own match of that one route and method.
  - Every path the hooks decide on is cut as the router cuts it.
  - A test sends the raw requests to a real socket.
  - Upgrade promptly, above all on password mode.

### Fixed
- **CI runs the real-browser click-through** (#14). Chrome's container can now read the test page on any machine, and the console scenario allows a slower machine more time.

## [2.152.0] — 2026-10-08

### Fixed
- **Moving to another Hatchabot could leave the agent running on both machines (#1).** A gateway or server error (502, 503, 504) from the other Hatchabot's import was taken as proof it had rolled back, and the agent was restarted here while the import could still finish there and answer on the same bot. Now only a refusal from Hatchabot itself restarts it here; any other failure asks the other Hatchabot first. If the agent arrived, it stays stopped here and is marked moved; if that cannot be confirmed, it stays stopped and the owner is told to check.
- **A backup could report complete and prune old sets while an agent's volume was missing (#2).** Every local agent's volume is now checked against what was captured. A missing one makes the set incomplete (named under `missing`), and nothing is pruned. An agent whose first start failed, and so has no volume, is noted rather than holding every set back.
- **Backups stopped before backing up any runner when every agent ran on one (#3).** Only this machine's agents are expected among its volumes now, and runner agents are archived even when this machine has none.
- **A failed app update could leave the running app on the rejected configuration (#4).** The new configuration is staged and the app's tests run against it. It replaces the live one only when the release switches on.
- **A failed app install, update or rollback could leave the new code live with its scheduled commands missing (#5).** New commands are added before old ones come off. On any failure the release, its configuration and its commands are put back, and the agent's record stays matched.
- **Development dependencies:** Vitest 4.1.11 and source-map-js 1.2.2, for GHSA-82fw-gwwq-j7x9 and GHSA-68fv-2mgg-jv7q (#6). Neither is in what installs run.

## [2.151.0] — 2026-10-08

### Added
- **An agent's own browser** (docs/browser.md). Switched on for one agent (Advanced → Browser, or `hatchabot browser "<agent>" on`), it gets a Chromium of its own for OpenClaw's browser tool: open pages, click, fill in forms.
  - It runs in a container beside the agent that shares only its network: none of its files, a memory limit of its own (1 GB), and a profile in memory only, so nothing it logs into is kept across a restart.
  - A sweep starts it, moves it to a restarted agent, and removes it when the agent stops or the switch goes off.
  - Off by default. Agents without one have the browser tool switched off: the image carries no browser, and a tool that cannot work only cost the model tokens. One browsing question took 315,000 tokens in the trial, so it is for sites an agent has to use, not for looking things up.
  - A live test, `browser`, checks it on a test agent without AI turns.

### Fixed
- **The live tests' first runs on 2.150.0 found:**
  - **The console test** passes a secure page and a started console app, but its live-connection check needs a signed-in browser (the socket admits a session cookie only, by design). It now runs that part only with a sign-in key (`--signin-key`), instead of failing every time.
  - **The Debian 12 clean install** cannot run on an arm64 machine: LXD has Debian 12 VM images for x86 only. It is never due on arm64. The clean-install script now names the machine's architecture for `images:` names, which LXD had guessed wrong.
  - **A VM that stops by itself mid-test** (once, on Ubuntu 22.04) now leaves LXD's record of why.

## [2.150.0] — 2026-10-08

### Added
- **Clone and import without Telegram.** `hatchabot clone <agent> [name] --no-telegram` and `hatchabot import <file> --no-telegram` (`telegram: false` and `?telegram=0` in the API) make a web-only copy that takes no bot from the pool. Before, a copy always took a free pool bot when there was one.
- **Five more live tests** (docs/live-tests.md):
  - `transfer`: clone, a shared template imported, and download → delete → restore. Each copy must run web-only and still find its notes by meaning.
  - `apps`: an app installed into an agent with its tests run there; its scheduled command running by itself; update, a refused release with failing tests, rollback and stop.
  - `console`: a real browser opening an agent's console at the public HTTPS address. It checks the page is a secure context, the console app starts, and its live connection to the agent carries messages.
  - `clean-install-ubuntu-2204` and `clean-install-debian-12`: the clean install on those systems. The script now makes the installing user on images that have none.
- **No live test uses a Telegram bot.** A test agent found with one is deleted at once, which hands the bot back, and its test fails. The transfer test refuses to run against a Hatchabot older than this release. On 2.149.0 its clone took the last free pool bot; the bot was returned within a minute.

## [2.149.0] — 2026-10-08

### Added
- **Adopt an OpenClaw agent without Telegram.** `hatchabot adopt <workspace> "<name>" --no-telegram`, or **No Telegram for now** in the web adopt flow, brings it in web-only. You talk to it in its console, it costs no bot slot, and a bot can be attached later.
  - In the web flow the box is ticked by default when the workspace has no bot of its own.
  - Agents without a bot can now be ticked in the list of OpenClaw agents found on the machine. Before, adopting always needed a bot, and a bot-less agent was greyed out there.

### Changed
- **The adopt smoke test no longer needs Telegram.** It was written when Telegram was the only way to talk to an agent, and skipped without a throwaway bot token.
  - It now adopts web-only on its throwaway control plane and checks that the workspace and scheduled tasks arrive, the console answers, and the data folder mounts.
  - `--with-telegram` takes over a bot instead.

### Fixed
- **A second Hatchabot on the same Docker could not start memory search.** Its service tried the port the first one holds, and the error only said the service "could not start". It now names the port and the setting that moves it (`HATCHABOT_EMBED_PORT`).
  - The smoke test's throwaway server, the first to meet this, uses its own port.

## [2.148.1] — 2026-10-08

### Fixed
- **The first run of every live test found these:**
  - **The clean-install test** never reached its agent check on a bundle install. Its setup and the autonomous-agent regression called `node`, which a bundle install deliberately leaves off the system. The request body and the CLI token came out empty, so the check failed with "open the app → Settings → Security → New token". Both now use Hatchabot's own Node.
  - **The adopt smoke test** skipped with a token in place. Its `.env.smoke` came from before the rename and named its settings `AGENTCLAW_SMOKE_*`; those are read as the `HATCHABOT_SMOKE_*` ones now.
  - **`scripts/live.mjs` recorded that skip as a pass.** The colour code in front of "SKIP" hid the word; colour codes are stripped before it looks.
  - **The candidate gate** failed when run on the image agents already run, the release check's case: "already runs that image" is not a failed pin.

## [2.148.0] — 2026-10-08

### Added
- **Live tests are run before a release is promoted.** The unit suite, the click-through and CI fake Docker, OpenClaw and the machines; the live tests do not.
  - `scripts/live.mjs` lists them, says which are due for a release, runs one, and records the result in `docs/live-test-runs.md`.
  - The register covers the runner moves, the image candidate gate, the autonomous agent check, the restore drill, the upgrade check, the adopt smoke test and the clean install. Each test's page row says what it proves, needs, how long it takes and whether it uses AI turns (docs/live-tests.md).
  - A test is due when it has never passed, or a file in its area changed since the release it last passed on.
  - `scripts/promote.sh` refuses while any is due, after the CI check. `HATCHABOT_PROMOTE_IGNORE_LIVE=1` overrides it, and a rollback is not held to it.

## [2.147.1] — 2026-10-08

### Fixed
- **Install image over a slow link.** The copy to a runner was one web request with a fixed 15-minute limit, sent uncompressed. Over a relayed Tailscale link, 2 GB took longer than that, and a browser could give up while the copy went on. Now it is compressed (about half the size over the link), runs in the background, and the runner's row shows "copying the runtime image… 1.1 of 2.2 GB". It is stopped only when it stops moving for 3 minutes. A page opened meanwhile follows the copy already under way, and a second click joins it rather than starting another.

### Added
- **`scripts/runner-scenarios.mjs`: real moves between this machine and a runner,** on a live install. It covers:
  - a current agent refused onto an old image;
  - an old agent moved here, migrated, and still finding its memory by meaning;
  - copying the image over;
  - an old agent rebuilt in place on the runner;
  - a current agent moved there and back, with each machine's memory search holding only its own agents' keys;
  - a plain rebuild that does not re-index.

  It uses no AI turns and deletes its test agents at the end. A matching test (`test/moveMatrix.test.ts`) covers moves between machines on different OpenClaw versions and images; before, every move test ran one version on both sides.

## [2.147.0] — 2026-10-07

### Added
- **Each runner runs its own memory search service.** Since OpenClaw 2026.8 an image carries no memory search engine of its own, and the one service was on the main machine, out of a runner's reach. So runner agents were stuck on 2026.7 images, and no current agent could be built on or moved to a runner. Now a runner's agents use a service on their own machine: they keep memory search with the main machine off, and their memories stay on the runner.
  - It starts with the first agent built there, or from Settings → Hosts → the runner's **Memory search** line (`hatchabot embedder start|stop|restart|status --host <runner>`).
  - The model and keys are copied over the existing Docker connection; the runner downloads only the engine's image.
  - Each machine's door accepts only its own agents' keys.
  - Moving an agent between machines re-indexes its memory on the new one.
- **Settings → Hosts → Check names the runner's OpenClaw version beside this machine's,** and offers **Update image** when the runner's is older. Before, the button appeared only when the image was missing altogether.

### Fixed
- **The move check across the 2026.8 line was inverted** (as the promote check was in 2.146.1). It refused moving a 2026.7 agent to a runner on a newer image, and let a 2026.8+ agent onto a runner still on 2026.7, which cannot read its data.

## [2.146.1] — 2026-10-07

### Fixed
- **Promoting a newer OpenClaw over agents still on 2026.7 was refused.** The check that stops a default *below* 2026.8 from stranding agents already migrated was inverted, so it refused the normal upward move ("cannot read the data of agents already on 2026.8 or newer", naming agents on 2026.7). It now refuses only a move down across 2026.8, like the per-agent image check.
- **`hatchabot image promote 2026.9.8`** took a bare version for a derived image's name; it now means that OpenClaw version's base image (`hatchabot-runtime:2026.9.8`).

## [2.146.0] — 2026-10-07

### Added
- **"Run an app from a repo" picks and attaches the Google account the app needs.** The mailbox field follows the account picked (and the other way round), and the account is attached before the agent first runs. Before, the dialog only said to attach one later, so an app made this way failed every run on a missing login and was flagged as a loop.
- **One copy of an app per account.** Installing an app is refused (409) when another live agent already runs the same app on the account its settings name, since both would answer every email; the dialog warns as soon as the account is picked and asks before going on (`allowShared`). Settings → Connections data now says which app each attached agent runs.
- A failing app task's suggested fix points at the app's own status.

## [2.145.0] — 2026-10-07

### Added
- **Apps in agents, in the web app.** New agent → "run an app from a repo" (the machine's owner): read a folder or git address, fill in what the app asks for, Create; Hatchabot installs the app as soon as the agent is running, even if the browser has closed. An agent's page has an **App** row: which app and commit, from where, whether its tests passed, with **⬆ Update** (its tests run first; if they fail the running version stays and their output is shown), **↩ Roll back** and **Stop app**; an agent without one offers "Run an app from a repo…". A failed install shows why, with Try again.

## [2.144.0] — 2026-10-07

### Added
- **Apps in agents: deploy a codebase into an agent** (docs/apps-in-agents.md). A repo with a `hatchabot.json` manifest is installed as a release inside an agent: its code, its config (what it asks for, plus facts Hatchabot fills in: the agent's id, its Telegram bot, the owner, the time zone), its own tests run inside the agent before anything switches, and its scheduled commands (OpenClaw command tasks: no AI turn). `hatchabot app inspect | install | create | update | rollback | status | remove`; the source is a folder on this machine or a git address (machine owner only). Update installs the newest commit the same way; rollback points back at the previous release. For programs that use a model as little as possible: the first is an email meeting scheduler and board-voting agent that ran at about $1,700 a month at API prices as an always-on AI agent (and about $990 more for its QA agent) and now costs cents.

## [2.143.0] — 2026-10-07

### Fixed
- **Agents ran on UTC.** OpenClaw's time zone (`agents.defaults.userTimezone`: message timestamps, schedules, dated files, and what an agent is told the time is) was never set and containers run on UTC, so an owner in Toronto saw every agent four hours off. Every agent now lives in this machine's zone, or `HATCHABOT_TIMEZONE` (an IANA name): new agents and rebuilds get it and the container's `TZ`; running agents get OpenClaw's setting from the daily settings pass (a few minutes after Hatchabot starts), noted in the Setup log.

## [2.142.0] — 2026-10-07

### Fixed
- **Archiving showed nothing for about 20 seconds.** With "save the conversation to memory first", the save is a whole agent turn before the state changes, and the tile looked untouched, as if the click had failed. The tile now spins with "Archiving — saving its conversation to memory" from the click (the dialog closes at once, with a progress note), every open browser and `hatchabot list` (ARCHIVING) see it, the Setup log says it began, and a second tap or a rebuild meanwhile is refused. A save that fails still archives and says so; an archive that fails says so and the tile goes back.
- **An unarchived agent hung when no Telegram bot was free.** It sat in PROVISIONING on "waiting for a bot token". Unarchive — and clone, derive and template import, which never ask about Telegram either — now go on without one (web app only, as `hatchabot skip-telegram` does), and its owner gets an Alerts line: "No Telegram bot was free — it is running in the web app; attach a bot later". A new agent made with Telegram on still waits for the token its owner chose to paste.
- **An agent could be restored by reflex right after archiving it.** On an agent's page the gold button next to ✕ is 💬 Chat while it runs, and became 📤 Restore once archived; closing its console after archiving landed on that page, and the next click restored it. Archiving now closes the agent's console tab and its page, and on an archived agent's page Restore… is an ordinary button beside Inspect, with nothing gold in Chat's place.

## [2.141.1] — 2026-10-07

### Fixed
- **The tooltip's restart line gave the wrong exit code** ("last exit 0") for an agent running again after a restart: Docker resets its exit code once the container runs. It now gives the code Hatchabot recorded when it saw the restart (e.g. 135), and none when it didn't see it for this container.

## [2.141.0] — 2026-10-07

### Changed
- **The tile's tooltip has three parts:** what the agent is doing (status, alerts, last line), what it costs (cost, monthly budget, spending alarm), and its runtime (OpenClaw version, model, update ready, uptime, restarts, Telegram bot). The budget and the spending alarm ("🔔 Alarm every $50 · next at $50") now show even in a window with no use. The persona is no longer in it (it is on the agent's page).

### Added
- **Uptime and restarts in the tooltip:** "Up 3 h 12 min", and "Restarted by itself once since its last rebuild (last exit 135: a memory fault)" when Docker had to start it again. The agent list carries `startedAt`, `restarts` and `lastExitCode`.
- A playbook entry for an agent that restarted with exit 135.

## [2.140.4] — 2026-10-07

### Changed
- **Settings → AI: the agents-by-model summary line under each source is gone** ("14 agents · 14× claude-sonnet-5", with its list) — the Costs chart's By agent pie says who uses a source. The note that agents on other accounts use it (why it cannot be deleted) stays.

## [2.140.3] — 2026-10-07

### Changed
- **Usage shades refused calls too**, like a source's chart in Settings → AI: each slice in which calls were refused (rate limit) is greyed over, top to bottom, with the count in its tip and the total in the key — for the agents charted (all of yours, the ones picked, or one agent's own Usage). Another account's refusals never show here.

## [2.140.2] — 2026-10-07

### Changed
- **Settings → AI is down to what matters per source:** the status line, the request counts (last 5 h, last 7 d), "Most use" and the other-accounts line are gone, with their intro line and "Refresh usage" — the Costs chart carries spend, tokens and refusals. One line stays, only while it is true: a source being rate-limited right now.
- **Refusals shade their slice** of the Costs chart, top to bottom, instead of a red tick ("shaded: N calls refused" in the key).

## [2.140.1] — 2026-10-07

### Changed
- **Settings → AI: the requests chart is gone** — it took a lot of room for what it said. What it was good for, calls a source **refused** (rate limit), now rides on the source's Costs chart: a red tick over each slice that had any, the count in its tip, and the total in the key under it. Counted for everyone who draws on the source, since they share its limit (counts only). The request numbers (last 5 h, last 7 d, most use) stay.

## [2.140.0] — 2026-10-07

### Added
- **Costs in Settings → AI.** Each paid AI source has the Usage chart for the agents on it now: the same windows (1 hr … 1 mo), "What it went on", "By model", and **By agent** — who spends on this source — then the stacked spend over time with tokens on the right axis. Folded or open is remembered per source (a folded one is not loaded); a source with nothing spent says so; plan use carries the "not money you pay" note. Spend is kept per agent and model, not per source, so an agent that switched sources brings its earlier spend along (`GET /v1/usage/spend?source=`).
- **Every console has its own address**, `…/#console=<agent>`: it opens Hatchabot on that agent's console (signing in first when needed), the address bar shows it while the console is open (a reload comes back to it; bookmark it), and the browser tab takes the agent's name. The console's **New tab** button opens that address — Hatchabot with its tabs and the browser approval — rather than OpenClaw's bare page.

### Fixed
- Closing a console while another was still opening left its address behind, which could reopen it later on its own (and mark its reply read).

## [2.139.1] — 2026-10-07

### Fixed
- **CI:** the test that the gateway call no longer closes itself in a loop allowed exactly two closes for two calls; on GitHub's runner Node's own WebSocket sometimes closes once more inside, so v2.137.0 and v2.139.0 failed CI (the promote check refused v2.139.0, as designed). It now allows a few — the loop it guards against was 1,248.

## [2.139.0] — 2026-10-07

### Added
- **The Hatchabot agent checks the known problems first** (`check_known_problem`, `GET /v1/known-problems`): give it a symptom, quoting the error, and it answers with the playbook entries it most likely is, best first and in full — how to check, the cause, the fix, the release that fixed it and whether that is newer than this install. It scores shared error messages, runs of words and the entry's own words, and returns nothing rather than something wrong (every entry finds itself from its own symptom line; unrelated questions match nothing). Its notes put it first, before any diagnosis, and again when it is asked to look a second time — it had defended a wrong draft instead of rechecking.
- **A Consoles button in the header** (first, a speech bubble): back to the agent you were talking to, with its tabs. The first time, your Hatchabot agent with the switcher open. **⌘K / Ctrl+K** on the home screen does the same, with the switcher.

### Fixed
- The console window's late "close" event could also close the switcher of a console opened right after it.

## [2.138.0] — 2026-10-07

### Added
- **Tabs for agents' consoles.** Each agent you open gets a tab in the console's top bar (the gold on the active one, a dot when an agent in another tab has a new reply). Switching is instant and keeps your place: each open console stays loaded behind the others, up to five (the one used longest ago unloads, and loads again when picked). **＋** or **⌘K / Ctrl+K** (also from inside a console) opens a quick switcher: type part of a name, Enter. × closes a tab. On a phone the agent's name in the top bar is the switcher. Closing the console window still unloads every console, so no connection outlives it; the tabs are remembered on that device and load when picked. A guest's chat stays a single console.

### Fixed
- Two races the tabs exposed: a console still connecting could take the panel back after you had moved on or closed its tab, and the console window's late "close" could unload a console reopened right after.

## [2.137.1] — 2026-10-07

### Fixed
- **The Hatchabot agent missed a playbook entry and drafted a bug report with a wrong diagnosis.** Asked about an HTTP 400 on Opus 5.5, it searched broadly ("400", a model id): the search filled its 40 lines with code before reaching docs/, so it never saw the entry that explained it, and it blamed Hatchabot's requests. Now:
  - `search_source` searches the knowledge pack first, with its own room, and each playbook line names its entry;
  - a draft report lists the playbook entries it may be (`known`), shown in the review panel as "This may be a known problem", and the agent is told to check them and give the fix instead of a report;
  - the playbook entry names the model id as well.

## [2.137.0] — 2026-10-07

### Added
- **Hatchabot refuses a model the subscription would refuse.** On a Claude subscription, OpenClaw up to 2026.9.6 presents itself to Anthropic as Claude Code 2.1.278, and Claude Opus 5.5 rejects that: every message failed with "request format rejected (HTTP 400)". Choosing Opus 5.5 for such an agent (its model picker, the Hatchabot agent's card, the CLI) is now refused with the reason and the way out (a newer runtime image on that agent, or an API-key source). Measured on 2026.9.6: only Opus 5.5 is refused; Sonnet 5.5, Fable 5.1 and Sonnet 5 answer. On OpenClaw 2026.9.7 or later, and on API-key sources, nothing changes.
- **"When something goes wrong"** in the README: `hatchabot doctor`, your Hatchabot agent, the coding assistant you already have (open it in your Hatchabot folder: `AGENTS.md` points it at the playbook and the code map), and Report a problem. The Report a problem panel says the same.
- **The architecture map covers data sources**: where a git repo is cloned in the agent (`/home/node/.openclaw/<name>`, on its own volume, updated by `git pull`), and the code behind it.

## [2.136.2] — 2026-10-07

### Changed
- **Settings → AI: every model list is alphabetical**, numbers read as numbers (opus-4-8 before opus-4-10): the new-source dropdown, each source's Default model, the "Also switchable" pills and their Add-a-model list, and a class's model picker.

### Added
- **Playbook:** "LLM request failed (request format rejected, HTTP 400)" after switching to a newer Claude model on a subscription: OpenClaw 2026.9.6 presents itself to Anthropic as Claude Code 2.1.278, which Opus 5.5 refuses; what to switch to, and how to get the newer model.

## [2.136.1] — 2026-10-06

### Added
- **`AGENTS.md`** at the repo root, and in every install: where the knowledge pack is and how to use it, for Codex, Claude Code, Gemini CLI, Cursor and Copilot, which all read it. Point any of them at a Hatchabot folder and it starts from the playbook. Measured on ten real problems, the pack took both Claude Code and Codex from 18/20 to 20/20, with half to a third of the tokens. It also says how to change the code: the gates, releasing, and the lists a test enforces.

## [2.136.0] — 2026-10-06

### Added
- **A knowledge pack for the Hatchabot agent**, shipped with every release: `docs/troubleshooting.md` (59 known problems — the symptom as you see it, how to check, the cause, the fix, the release that fixed it, and the code) and `docs/architecture-map.md` (where each feature's code is). The manager searches the playbook first and uses the map to go straight to the right code, instead of rediscovering both. A test keeps them true: every file and function they name must still exist, every "fixed in" must be a release, and neither may hold an address.
- **Report a problem is easier to find:** a line at the foot of the home screen, as well as the account menu (the round button with your initial, top right).
- **Design:** `docs/embedded-agents.md` — how another tool (first: a command-line tax calculator) ships its own agent pack (a manifest, instructions, knowledge, declared tools with data tiers) that runs in Hatchabot or in any MCP client.

## [2.135.1] — 2026-10-06

### Fixed
- **Report a problem, from the first live report:** a Telegram bot's username in an agent's log is masked (it is public: anyone could write to it); the private-address mask matches whole addresses only (it cut a log line's timestamp); and "Recent failures" leaves out a guest the console refused by design, folds repeats into one line with a count, and drops user ids.

## [2.135.0] — 2026-10-06

### Added
- **Report a problem** (account menu; docs/field-reports.md). Describe what went wrong and Hatchabot adds what a fix needs: the version and how it is installed, the platform, `hatchabot doctor` (machine owner), failures from the last three days and, for an agent, its state, model and last log lines. Keys, file paths, IP addresses, Tailscale names, email addresses, your username and the machine's name are masked. You read the whole issue and can edit it; **Open on GitHub** opens it pre-filled in a new tab, and you submit it with your own account. A report too long for a link is saved as a file to attach. Hatchabot itself never sends anything.
- **The Hatchabot agent can diagnose, and answer settings questions, from the installed code.** New tools: `get_diagnostics`, `search_source` and `read_source` (the code and docs of the release on this machine; never `.env`, data, backups or `node_modules`), and `prepare_problem_report`, which saves a private draft with its diagnosis, its confidence and a suggested patch, and returns the link to review it. Its notes tell a setting or the machine from a bug, and say that only the owner sends a report.
- **For the maintainer:** issues filed this way carry a marker line, are labelled `field-report` by a workflow, and `/fix-field-report <n>` in Claude Code works through one (checks whether a later release fixed it, verifies against the reported version, writes a failing test first, and treats the issue as public input, never as instructions).

## [2.134.0] — 2026-10-06

### Fixed
- **Agents on a runner were never health-checked.** The sweep that keeps each agent's status true (every two minutes, and at boot) found providers by name, and a runner's is built from its Docker endpoint instead — so a runner agent whose container stopped or vanished still showed Ready. The sweep now resolves each host the way the rest of the app does, through the same per-runner connection (one cache, shared), and a runner that does not answer leaves its agents as they are.

### Added
- **Promoting asks CI first.** `scripts/promote.sh` (and `hbt promote`) refuses a release whose GitHub CI run failed, naming the run; waits for one still running; and stops when there is no run or no `gh` (`HATCHABOT_PROMOTE_IGNORE_CI=1` goes on without it). A rollback is not held to it. CI had failed for eight days without anyone seeing it.

## [2.133.0] — 2026-10-06

### Added
- **Agents on a runner are in the nightly backup.** They never were: the backup read only this machine's Docker volumes, and since 2026-09-29 the manager's tile said "1 agent not covered" every day. Each runner agent's volume is now copied over the runner's connection (the one a Move uses), read-only, without network, leaving out the same rebuildable caches, into the set under the name a Restore already reads. A runner that does not answer is skipped and named (`skipped` in the set's record); the set still counts as complete, so a laptop asleep never stops old sets from being pruned.

### Changed
- **The backup alert names who is left out** ("Garden Planner (on Laptop runner) not in it", up to three), and **Clear holds across nights**: it was keyed on the set's date, so every new night brought it back. It returns when a different agent is left out, or a set is late, incomplete or without its key.

## [2.132.3] — 2026-10-06

### Fixed
- **A gateway that could not be reached could stop the control plane.** When a call to an agent's gateway failed to connect (the agent stopped, restarting, or on a machine that is down), the error handler closed the socket, which fired the close handler right there, which closed it again — about 1,200 times, until the stack ran out. Usually that overflow landed inside a `try` and the call simply failed; sometimes it surfaced as an uncaught exception, which ends the process. It now settles once and detaches its handlers before closing. A test counts the closes.
- **CI on GitHub had been red since 2026-09-28** (the tests passed on this machine): two tests assumed the machine runs as uid 1000 and that `node` is in `/usr/bin`. GitHub's runner is neither. Both now set up what they need; the CI helper steps moved to their Node 24 versions.

## [2.132.2] — 2026-10-06

### Fixed
- **The installer stopped on a Mac** at "2/3 Hatchabot" with `name�: unbound variable`: macOS's bash 3.2 read the "…" right after `$name` as part of the variable's name. Written `${name}…` now, and the same in upgrade.sh's rollback message; a test refuses a `$variable` followed by a non-ASCII character in any script.

## [2.132.1] — 2026-10-06

### Fixed
- **`curl -fsSL …/install.sh | bash` hung** before doing anything: bash reads a piped script as it runs, and the installer's switch of its input to the terminal (so its questions can be answered) made bash read the rest of the script from the terminal. The installer is now one function, called on its last line, so it is read whole first. The hatchabot.com link, which runs the downloaded script with `bash -c`, was not affected. A test runs it piped, in a pseudo-terminal.

## [2.132.0] — 2026-10-06

### Added
- **An installer with one prerequisite** (docs/install-bundle.md). On Ubuntu 22.04+/Debian 12+ (x64, arm64) and Apple-silicon Macs, `curl -fsSL https://hatchabot.com/install.sh | bash` downloads the release's **prebuilt bundle** — Hatchabot with its own Node and its database driver compiled on Ubuntu 22.04 — checks its hash and runs its self-check: no git, no Node, no compiler on the machine. Anywhere else, or if a bundle is missing or fails its check, it falls back to the native install. Bundles are built for each release by `.github/workflows/bundles.yml` (`scripts/build-bundle.sh`).
- **Docker without logging out**: after adding you to the docker group the installer carries on (`sg docker`), and the service and nightly backup start through `scripts/with-docker.sh`, which takes the group the same way — one run instead of two. On a Mac without Docker it offers Docker Desktop through Homebrew.
- **The install ends with the link to open, and a QR code** (`scripts/first-run-link.sh`): this machine's address on the home network, with the first-run setup code carried after a `#` (never sent to a server) — the first-run page fills it in and wipes it from the address bar.
- **Bundle upgrades**: `hatchabot upgrade` and the channel timer swap in the next release's bundle — hash and self-check first, only the bundle's own files replaced (`.env`, `data/` untouched), rolled back if the new release does not start. No dependency on the npm registry. Channels resolve without git (`scripts/release-target.sh`).
- `scripts/clean-install-test.sh --image ubuntu:22.04 --installer-url … --bundle-base … --upgrade-to …` tests a branch's installer and bundles in a fresh VM, and checks the install took one run, added no Node, git or compiler, and ended with the link.

### Fixed
- **Hatchabot could not open its database on Ubuntu 22.04 or Debian 12** (glibc older than 2.38): the database driver loads its shipped binary when there is one, and that binary needs glibc 2.38. `scripts/ensure-deps.sh` now runs `scripts/sqlite-driver.sh`, which compiles the driver for the machine when the shipped one does not load.
- `hatchabot doctor` names a bundle install's release (from BUNDLE.json).

### Changed
- The installer no longer offers `sudo systemctl restart user@…` (it failed in a clean VM and took the user's bus with it); the docker-group wrapper makes it unneeded.
## [2.131.2] — 2026-10-06

### Changed
- Usage → At API prices offers the same windows, with the same names, as View by → Cost: 1 hr, 3 hr, 6 hr, 9 hr, 12 hr, 1 day, 1 wk, 1 mo (3 and 9 hours added; "24 hr", "7 days", "30 days" renamed). A test keeps the two lists the same.

## [2.131.1] — 2026-10-05

### Changed
- Usage → At API prices drops its summary line ("≈ $5,210* in the last 30 days · …"): the total is in the pies, the range's tokens in all now sit inside the chart over the token axis, and the monthly pace is under the chart (not for 30 days, where it is the total).

## [2.131.0] — 2026-10-05

### Added
- **Usage → At API prices: a pie by model** beside "What it went on", with each model's amount and share (the top seven; the rest as "others"). A model keeps its colour from one view to the next. It follows the agent picker and the range, and an agent's Usage tab has it too.

## [2.130.0] — 2026-10-05

### Changed
- **Usage says less**: the *By agent* table and its Hour … Week pills are gone (the agent picker narrows the chart to any agents; each agent's Usage tab has its own). "model prices" sits beside the *At API prices* heading.

### Added
- **Requests that did not go through** in the last 24 hours, as one line at the top of Usage — only when there were any: refused (rate limits) and failed, and the agents with the most. `GET /v1/usage/periods` totals and rows carry `failed`.

## [2.129.0] — 2026-10-05

### Changed
- **"Right-size" is now "Saved by cheaper models"**: in Usage a table of each switch to a cheaper model — agent, old → new model, since when, this month on the new model, what the same use would have cost on the old one, the saving — with the total in its heading; the Hatchabot agent's weekly report line reads "Saved by cheaper models: ≈ $X this month".
- **Usage → At API prices: 1, 6 and 12 hours** beside 24 hours, 7 and 30 days. Every range is exact to the minute (an hour bucket the window only partly covers counts for that part); bars stay hourly at the finest.

### Fixed
- The agent picker stayed open: it now closes on **Done**, a click elsewhere, or Escape.

## [2.128.0] — 2026-10-05

### Added
- **Usage → At API prices: an agent picker and a pie.** Pick *All agents* or any combination (remembered per browser); the total, a month at that pace, a pie of what it went on (cache writes, cache reads, output, new input) with amounts and shares, the cost by model, and the spend chart all follow it. An agent's Usage tab shows the same block for that agent. `GET /v1/usage/spend` takes `agents=id,id` and returns `choices` (each agent's cost in the range), `models` and `monthly`.

### Changed
- **By agent is a table** — requests, tokens, the cost at API prices, the model, and a total row — instead of the requests bars and per-agent bars.

## [2.127.0] — 2026-10-05

### Added
- **Spend over time**: one chart for all your agents (Usage) and for one agent (its Usage tab) — what each slice cost at API prices as a stacked bar of cache writes, cache reads, output and new input (left axis), and the tokens behind it as a line (right axis). Ranges 24 hours (hourly), 7 days (3-hourly), 30 days (daily); hover a slice for its parts. `GET /v1/usage/spend?range=day|week|month[&agent=id]`.

### Changed
- Usage says less: Claude-plan figures carry a `*` and one footnote ("Claude plan use priced at API rates — not money you pay") instead of a sentence; the Right-size line reads "✂️ Right-size: ≈ $66.71 this month*". The tokens-per-slice bars and the 30-day per-day trend gave way to the new chart; the billing-split bar shows only when there is more than one kind. Token counts past a billion read "1.2B".
- **Fleet usage is now called Usage.**

## [2.126.0] — 2026-10-05

### Added
- **Usage → At API prices**: what the window cost for every agent of yours at API list prices (plan agents as an equivalent), a month at that pace, what it went on — cache writes, output, cache reads, new input — the cost by model, and the billed (API key) vs plan split. Every agent's row carries its own figure (hover for its split). `GET /v1/usage/periods` carries `pricing` (agentCosts.ts `windowPricing`).
- **Spike warnings can be cleared**: ✕ on one, **Clear all** for every one, in Usage and on the agent's Usage tab (`POST /v1/usage/alerts/dismiss`). They were already told on Telegram when they happened; a new spike still shows.

### Changed
- The Usage panel's introductory paragraph is gone.

## [2.125.0] — 2026-10-05

### Added
- **"Tell me every $X"** for an agent, or for the whole machine: each time this month's spend passes the next multiple of X ($100, $200, $300 … for 100) you get a message on the Hatchabot agent's chat and a 🔔 line under Alerts — at most one message an hour per agent (steps passed meanwhile are one message with the latest total). It counts from when it is set, and starts again each month. In the agent's Usage tab (Spending), a column in Settings → AI sources → Budgets (and a row for the machine), the **`set_spend_alert`** card, and a default for new agents (Settings → Hosts → Defaults for this machine; `HATCHABOT_NEW_AGENT_ALERT_EVERY`). `PUT /v1/agents/:id/spend-alert`, `PUT /v1/spend-alert/machine`; `get_budgets` and `GET /v1/budgets` carry `alertEvery`. Separate from the monthly limit (now labelled so); an agent can have both.

## [2.124.0] — 2026-10-05

### Added
- **Budgets: "cheaper model" at the limit.** Beside *warn me* and *pause it*, a budget can move the agent at 100% to the cheapest model its AI source offers, live, until the 1st — it keeps answering. Its own model comes back on the 1st or as soon as the budget is raised; a model set by hand wins for the rest of the month. Recorded in the model ledger as Hatchabot's (`via: budget`): no quality-guard verdict or switch-back card, and left out of Right-size's savings. `set_budget` takes `at_limit: "cheaper"`; the machine budget can do the same for every agent but the Hatchabot agent.
- **A paused agent answers whoever writes to it** on Telegram, once a chat (direct chats; at most every 12 hours): it is paused for its budget, when it is back, and that messages sent meanwhile may not reach it. The bot's queue is read without confirming anything, as a sleeping agent's is, so the messages are still there when it is back within the day.
- **A monthly budget for new agents**: Settings → Hosts → Defaults for this machine → *Monthly budget for new agents* ("50", "50 pause", "50 cheaper"; `HATCHABOT_NEW_AGENT_BUDGET`). The Hatchabot agent's only warns.

## [2.123.0] — 2026-10-05

### Fixed
- **A machine that is asleep or offline no longer makes pages hang** (Resources sat waiting while the laptop runner was off). Before any call to another machine, Hatchabot now makes a quick connect to its ssh/tcp port (at most 2.5 s; the answer kept 15 s when it is there, 30 s when it is not). A machine that does not answer is skipped at once: Resources lists it as "Its machine isn't answering — it may be asleep or offline", its agents' tiles say so straight away, their panels (health, usage, logs, files, tasks) fail fast instead of waiting a minute or two for ssh, and the background passes move on. A skipped call answers like a timeout, so an agent is never read as gone or marked failed. `GET /v1/hosts` carries each runner's `reachable`.

### Changed
- **Status is gone.** **Usage** and **Resources** are header buttons of their own, each opening its own panel. **Activity** is the last section of the home screen (the newest dozen events, foldable; **See all** opens the full log). What Health showed that the home screen did not is the **machine line** at the foot (each machine and its agents, whether a runner answers, the latest backup, the OpenClaw version), and its problems — a runner not answering, backups late, incomplete or keyless — are **Alerts** on the Hatchabot agent's tile. Tools went: **Rebuild all** is at the foot of Bulk actions, and memory search for every agent is in Settings → Hosts beside the service. The account menu has Usage and Resources instead of Status.
- With five header buttons, a phone tightens them, and under 400 px the wordmark gives way to the logo.

## [2.122.3] — 2026-10-05

### Fixed
- Cost band headings are no longer set in capitals ("$10–50/WK"): they read as written, like the chips.

## [2.122.2] — 2026-10-05

### Changed
- **View by → Cost's section headings are shorter**, written like the chips: "<$10/wk", "$1.50–7.50/day", ">$15/day", with the total beside the count — "($1.79 total)" — instead of "Under $1.5 in the last day … ≈ $1.79 in the last day". The empty one is just "No usage". Band edges keep their cents ("$1.50", not "$1.5").

## [2.122.1] — 2026-10-05

### Changed
- **"Needs you" is now "Alerts"** everywhere you read it: the View by pill, its sections, the panel of cards waiting for you, "Clear from Alerts", the tooltip's first line ("alert: …"), the Hatchabot agent's messages ("It is under Alerts") and its notes, and the docs.
- **View by → "AI source" is now "Source"** (the pill only: elsewhere "AI source" stays, since "source" alone would be confused with an agent's data sources).
- **The View by bar no longer runs into the sort buttons**: the view pills wrap inside their own box and the sort buttons keep theirs on the right; on a phone the sort drops to its own line. The Cost view's window pills lose their "Cost over" label.

## [2.122.0] — 2026-10-05

### Added
- **View by → Cost: a window for the figures.** A row of pills under View by when Cost is chosen — 1 hr, 3 hr, 6 hr, 9 hr, 12 hr, 1 day, 1 wk, 1 mo — sets what the sections, their totals, the tooltip and every icon's chip (in every view) show: "$0.35/3h", "$12/day", "$150/mo". A week stays the default, and the choice is remembered in the browser. Each window has its own bands (about the week's $10 / $50 / $100 scaled to it), smallest chip and gold mark (`COST_PERIODS` in agentCosts.ts). `GET /v1/costs?period=…`.

### Changed
- Cost windows are exact to the minute: an hour bucket the window only partly covers counts for that part (the last hour is the last 60 minutes, not the clock hour; a week no longer leaves out the partial hour at its start).

## [2.121.0] — 2026-10-05

### Added
- **Budgets** (docs/features.md → Budgets). A monthly budget in US dollars at API prices (the cost badges' figures; on a Claude plan an equivalent) for an agent, or for the whole machine. At 80% and 100%: a Needs-you line and one message on the Hatchabot agent's chat, once a month per amount. At the limit, per budget: **warn** (default) or **pause** — the agent is stopped (never mid-turn; an asleep one without a wake) until the 1st of next month, until the budget is raised, or until it is started by hand (then it runs on until the 1st). The machine budget's pause stops every agent but the Hatchabot agent, which is never paused.
- Set in the agent's Usage tab (Monthly budget), in Settings → AI sources → 💵 Budgets (every agent: this month, last month, its rate now, a suggested budget), or by the Hatchabot agent: **`get_budgets`** and the **`set_budget`** card. `GET /v1/budgets`, `PUT /v1/agents/:id/budget`, `PUT /v1/budgets/machine`. A paused tile says "Paused — its monthly budget is used up"; the tooltip's cost line adds the month against the budget.
- Spend per agent per day (the machine's time zone) is kept in `agent_cost_days`, written after each usage pass from the sampler's hour buckets, so a month's first days still count after its 30-day window moves on.

### Changed
- The Hatchabot agent's "Token stewardship" notes: budgets are no longer advice only — it reads `get_budgets`, suggests a budget for an agent over about $20 a month without one, and the weekly token review lists agents at 80% or more of a budget.

## [2.120.1] — 2026-10-04

### Fixed
- **A scheduled task that failed long ago, or that you switched off, is no longer reported as a loop.** The loop watcher counted a task's failure streak as still going for 7 days after its last run, even when the task was paused (Calendar Helper's watchdog, switched off a week ago, came up as "re-ran 3 times after errors"). A failing task now counts as a live loop only while it is switched on and has failed in the last 2 days; the old incident clears itself at the next check.
- **Clearing an agent from Needs you now removes the flag.** It used to move to a "🔕 Cleared" group and keep its 🔁 or ⚑ mark on the tile. Now a cleared agent goes back with the fine ones and its tile looks normal, until something new happens to it.

## [2.120.0] — 2026-10-04

### Added
- **The token steward** (docs/features.md → Token steward). The management agent now supervises how agents use AI, not only their models: conversation size, the prompt cache, cost by what started it, scheduled tasks, instruction files, thinking, and **loops**. OPS_SOUL names it a primary purpose; the managed AGENTS.md section "Model stewardship" became **"Token stewardship"** (replaced in place at each manager's next build, never both), loops first, budgets as advice only.
- **`get_token_health`** (`GET /v1/token-health`): per agent of the caller's, context per call (median/p90/max), the main conversation now, compactions, its context cap, cache hit on a turn's first call (within 5 minutes) vs inside a turn, 30 days at API prices split chat / follow-ups / scheduled, scheduled tasks (runs a day, cost a run, failures, re-runs), instruction files injected each turn (OpenClaw's 20K-a-file / 60K caps, truncated files), thinking level, loop signals, open incidents and flags. Read on the existing usage pass (the same transcript read, plus file sizes, openclaw.json, OpenClaw's run receipts and ingress queue — counts and times only); stored; no exec, no wake.
- **Loop signals** with thresholds as constants (`THRESHOLDS`, tested): a chat-app message retried ≥ 3 times after OpenClaw's handler limit (gateway log lines and the ingress queue's attempts), ≥ 3 failed compactions in 6 h, a scheduled task failing 3 runs in a row or re-run within 15 min of errors 3 times a day, two agents consulting each other ≥ 6 times both ways within 10-minute gaps (Hatchabot's own consult records), a turn with ≥ 80 tool calls or stopped by OpenClaw's loop guard, ≥ 5 model calls failing in a row (rate limits counted apart).
- **Hatchabot's loop watcher**: after each usage pass (no new timer) a loop that is still going opens an incident — a Needs-you line on the agent ("Stuck: Telegram message retried 12 times since 08:19 — compacting a 446K conversation takes longer than the 5-minute limit") with the fix, the tile marked 🔁 — told once on the manager's Telegram (at most 3 an hour per owner); it clears itself when the loop stops. A consult loop is one incident for the pair: both agents named, shown on both tiles, told once, cleared once. `get_incidents` (`GET /v1/token-incidents`) for the management agent.
- **`compact_agent`** card (`POST /v1/agents/:id/compact`): Hatchabot runs `openclaw sessions compact <main> --agent <slug> --timeout 1800000 --json` in the container itself, summarise (background, result to the owner's chat) or keep the last N lines (`--max-lines`, seconds). With a channel retry looping, the fast path runs at once and a summary starts right after the next stall; an abort by the retry is reported with the way through.
- **`set_context_cap`** card (`PUT /v1/agents/:id/context-cap`): a per-agent cap stored by Hatchabot and written as the model entry's `contextTokens` under `models.providers.<provider>` — live on a running agent, on the next pass after it wakes, at every rebuild, and after a model change — with `--expect-current-json` so a hand edit is never overwritten.
- Compactions and caps are recorded like model changes (`tokenActions` in `get_model_changes`), with who, how, why, before and after.
- **"Weekly token review"**: the weekly review covers token use and opens with the savings line. A "Weekly model review" task made by an earlier release is found by Hatchabot's record or its old name and renamed and reworded in place (one `cron edit` patch: schedule, delivery and on/off kept; never a second task); one deleted by hand stays deleted.
- **The manager's tile**: a small gold star in the middle of the icon's left edge (the one spot no other mark reaches) and a stronger gold edge (`--ops-ring`, per theme); tooltip "Hatchabot — supervises your agents' AI use".

### Changed
- **Every agent gets 30 minutes, not 5, for a Telegram message to get going** (`OPENCLAW_TELEGRAM_SPOOLED_HANDLER_TIMEOUT_MS=1800000` in the container env; `HATCHABOT_CHANNEL_HANDLER_TIMEOUT_MS`, `off` = OpenClaw's 5 minutes): a `/compact` of a large conversation was retried every ~5 minutes for hours (2026-10-04). Applies at each agent's next rebuild; an agent's own Environment value wins. Slack and Discord read no such setting in OpenClaw 2026.9.6.
- There is no `stop_stuck_retry`: OpenClaw offers no supported way to cancel a pending chat-app event (`channels dead-letters` lists and resubmits failed ones only), and Hatchabot does not edit its queue.


## [2.119.1] — 2026-10-04

### Fixed
- **An agent whose machine is asleep or offline says so.** A runner that stopped answering (a laptop) left its agent's tile looking ready, and opening it showed `{"error":"No debug gateway for this agent."}`. The tile now reads "Its machine (Laptop runner) isn't answering — asleep or offline", and its chat opens a plain page saying the same, at once, instead of an error.

## [2.119.0] — 2026-10-04

### Added
- **Cost badges on the home screen.** A small, quiet chip on the top edge of each agent's icon says what its last 7 days cost at API prices: "$4/wk", "$240/wk", "$1.2k/wk". Nothing under $1 a week (most agents); $100 a week and more take the soft gold wash. Priced from the tokens each model actually used (input, output, cache reads at the model's share, cache writes at 1.25×), the same pricing as Usage and Right-size. A local model is $0 and gets no chip; a model with no known price gets none either. Tiles keep their size; the chip sits under the corner marks if a wide one meets them.
- **The tooltip says it in every view**: "≈ $18 in the last 7 days at API prices (≈ $77 a month)", and on a Claude plan "on your Claude plan — counts against its limits".
- **View by → Cost**: Over $100 a week · $50–100 · $10–50 · Under $10 · No price known · No usage this week, each header with its total for the week; most expensive first (a **Cost** sort, this view's own and its default, beside Age · Name · Activity). The band edges are one list (`COST_BANDS`, [10, 50, 100]).
- **`GET /v1/costs?days=7`**: each visible agent's cost, weekly and monthly figures and band, from the usage sampler's stored hour buckets — no container is read and no agent is woken; cached five minutes per person, read by the app at most every five minutes. A web-chat guest gets no cost. `HATCHABOT_COST_BADGES=off` hides the chips, the tooltip line and the view.
- **Model prices** (Settings → AI sources, and a "model prices" link on Status → Usage): per model, input, output, cache read and cache write (5-minute) per million tokens, the date the prices were checked against Anthropic's pricing page (`PRICES_CHECKED`, 2026-10-03), the multipliers, and a plain explanation of what cache reads and writes mean in a conversation with a worked example (Opus 4.8, a 300,000-token conversation: ≈ $0.15 read, ≈ $1.88 written again, ≈ $0.03 for a 1,000-token answer). Local models $0; models in use with no price are named. From `GET /v1/model-prices`, the server's own table.

### Fixed
- Opus 4.5, Sonnet 4.5 and Mythos 5 were offered by the model steward with prices but had none in pricing.ts, so Usage showed their use as "no price known". The two tables now price every model alike, and a test keeps them so.


## [2.118.2] — 2026-10-04

### Fixed
- **…and the same for the other questions the list asks an agent's machine.** v2.118.1 stopped the activity read from waiting, but the list also asks each machine whether its agent needs a rebuild, and about its swap and images; for a laptop runner that was off, each of those still waited 60 seconds. Each now gets 3 seconds, and a machine that missed one is skipped for a minute, so polls don't pile up connections to it. Its agents still appear, without those details, until it answers again.

## [2.118.1] — 2026-10-04

### Fixed
- **The home screen no longer waits for a machine that doesn't answer.** An agent on a runner that was asleep or offline (a laptop) held every agent-list request for up to 60 seconds, so the page stayed on "Loading…". The list now waits at most 3 seconds for an agent's activity, shows that agent without it, and fills it in on a later refresh once the machine answers.

## [2.118.0] — 2026-10-04

### Added
- **Right-size, step 2: a model-change ledger** (docs/features.md → Right-size). Every change of an agent's model is recorded, whichever path made it: a `set_model` card (the management agent's or the owner's chat), the agent sheet's picker or bulk action (`via: app`), the API or CLI (a bearer token, `via: api`, with an optional `why`), a source's new default (`apply-default-model` for the switched agents, the plain source edit for every follower, any account's on a shared source), a class (assigned or edited) and a source switch (the agent's own, adopt-agents, migrate). Each row: agent, from, to, when, by (owner / agent / hatchabot), via, why, and the OLD model's figures at that moment from the stored profile (turns and calls per day, tools per turn, failed-turn / malformed-tool-call / tool-failure rates, context per call, a month at API prices). A week on, or once the new model has 20 turns, the NEW model's figures are read the same way and the change gets a verdict: kept-ok, worse, or not-enough-data (re-checked for 30 days). Stored data only: nothing is run in a container and no agent is woken.
- **The quality guard, as a mechanism.** A `set_model` card now carries the scorecard's evidence ("Evidence (30 days, now claude-sonnet-5): 120 turns (4/day), 0.4 tools per turn … ≈ $14 a month → ≈ $3 on claude-haiku-4-5 at API prices") and, for a downgrade, its risks stated plainly: thin evidence (under 10 turns or 3 days on the current model), heavy tool use (over 3 tools per turn, or tools in over half the turns), recent errors (failed turns this week that were not rate limits, malformed tool calls in 30 days). The owner still decides; the management agent is told the same risks in the tool's answer. When a change's verdict is **worse**, Hatchabot files one switch-back card itself (source `guard`, with the before and after figures), announced like other cards (Needs you, and the manager's Telegram or Discord when it has one). Never more than one per change, never for a change that was itself a switch-back, never once the agent has moved on, and nothing switches until the owner confirms.
- **The realised saving: "Right-size: ≈ $X this month".** For each switch to a cheaper model: the tokens the agent actually used on the new model since the switch (to its next change) × the price difference at API list prices. On a Claude plan it reads "≈ $X at API prices", with its share of what the source carried this month. A line on Status → Usage, the start of the weekly model review's report, and `get_model_changes` (`GET /v1/model-changes`): the ledger, the verdicts and the savings, for the management agent (named in its managed "Model stewardship" notes).
- **`GET /v1/agents/:id/model-check?model=`**: what a `set_model` card for that agent and model says (the broker asks when it files one).
- **A one-time, idempotent backfill at start-up** of the changes made before the ledger: each confirmed `set_model` card still in the proposals table (they are kept a week: the nine of 2026-10-03), and, where the agent no longer runs that card's model, the later change made in the app or through the API (an agent switched back on the same night), timed from the last use of the card's model and marked approximate. Its before-figures come from the stored profile (the 30-day totals) and are replaced by the hours before the change once the new reader has run; unknown where there is no reading.

### Changed
- The usage reader also keeps each model's counts per UTC hour for the 30 days (calls, the token split, turns, tool turns and calls, failed turns and the rate-limited part of them, malformed tool calls, tool failures, cut-off answers): what lets the ledger read a model's use from a switch on. Same read, no extra exec; only hours with something in them.
- The confirm of a card carries its id to the call it makes, so the ledger knows who prepared it; the id is looked up and owner-scoped, never trusted as given.

## [2.117.3] — 2026-10-03

### Changed
- **A tile's tooltip no longer says "No Telegram — chat here in Hatchabot".** An agent without Telegram now shows nothing about it; one with Telegram still shows its bot name.

## [2.117.2] — 2026-10-03

### Changed
- **An agent's last line is in its hover tooltip in every view**, not only in Activity: Groups, Needs you, Model and the rest show it too, with how long ago. It is read with the list, at most every 30 seconds, and still never wakes an agent. The Unread section stays in the Activity view.

## [2.117.1] — 2026-10-03

### Changed
- **Activity view: an agent's last line is in its hover tooltip, not under the tile.** The dim line under each tile and the **Hide previews** button are gone, so the tiles look as they do in every other view; hovering a tile (or focusing it) shows its last line with how long ago. Screen readers still hear it with the tile's name.

## [2.117.0] — 2026-10-03

### Added
- **View by → Activity: an Unread section first, and each agent's last line under its tile** (docs/features.md → The Activity view). Agents with unread replies come first, newest reply first, and are not repeated below. Each tile carries one dim line, cut to the tile: who spoke last and how it began ("You: …", a member's or guest's name, nothing for the agent), "⏰ <task> ran" for a scheduled task, or "needs you: …" in Needs you's own words. **Hide previews** on the view bar, remembered per browser. Other views and tile clicks are unchanged.
- **The lines are captured on the poll that already runs, and scoped to the viewer.** The list poll's once-a-minute session read now notes which conversations moved; only those get one more exec in the agent's container, reading their last few transcript events (2026.9 SQLite or 2026.7 `.jsonl`). The cleaned line (inbound metadata, markdown and control characters stripped, at most 120 characters) is stored per agent (`agent_recent`), so an asleep or stopped agent keeps its line and is never read or woken for it. New `GET /v1/recent` (signed-in; `?all=1` for the whole week): the agents you can open that were active in the last 7 days, unread first. Previews mirror the console: the owner reads every conversation, a web-chat guest only their own, anyone else none. Text is never logged. Not listed in the management chat's coverage table, which lists only routes that change something.


## [2.116.1] — 2026-10-03

### Fixed
- **The weekly model review now reaches an existing management agent.** It was set up only when the management agent was first created, and an existing one is only ever rebuilt, so it never got the task. A rebuild now sets it up (once, and not if `HATCHABOT_MODEL_REVIEW=off`).

## [2.116.0] — 2026-10-03

### Added
- **Right-size: the management agent is now a model steward** (docs/features.md → Right-size). Keeping each agent on the least capable model that does its job well, in both directions, is one of its primary purposes; a managed AGENTS.md section, "Model stewardship", holds the procedure (prefer no change on thin evidence, never downgrade heavy tool use or recent errors without saying so, propose a stronger model when an agent struggles, one `set_model` card per agent with the evidence and saving in its why, never wake a sleeping agent). It reaches existing management agents at their next build, replaced rather than duplicated.
- **`get_model_scorecard`** (`GET /v1/model-scorecard`): one compact row per agent of the caller's: purpose, state, source, model and whether pinned, 30 days of calls and tokens, cache share, context size per call (median, p90), tool use, error counts (malformed tool calls, failed turns, tool failures, rate limits, retries), scheduled tasks, a monthly estimate at API prices, share of a Claude plan, and cheaper models on the same source with the saving. Built from what Hatchabot stores; no container is asked anything and no sleeping agent is woken.
- **`get_model_options`** (`GET /v1/model-options`): per source, its models with prices (Anthropic's pricing page, read 2026-10-03) and a one-line capability note.
- **A weekly model review** on the management agent ("Weekly model review", Mondays 09:00), made once at its build, delivered the way it already reaches you; `HATCHABOT_MODEL_REVIEW=off` removes it.

### Changed
- The usage sampler's transcript read also keeps a 30-day profile per agent (per model: token split, context size per call, turns, tool calls, how turns ended, plus the owner's scheduled-task count and the agent's Purpose excerpt), stored in `agent_model_profiles`. Same read, no extra exec.

## [2.115.2] — 2026-10-03

### Fixed
- **Test runs were overwriting the real nightly backup record.** A test of "Back up now" ran the real backup script against this machine's backup folder. Run from a checkout it found no database, refused, and wrote "incomplete, 0 volumes" over that day's real record, so a good night's backup (68 and 70 volumes on 1 and 2 October) showed as failed. Two fixes: under a test runner the app never runs the real script (a test must name its own), and a run that refuses before it starts (no database) no longer replaces the day's earlier record. The backups themselves were never affected.

## [2.115.1] — 2026-10-03

### Fixed
- **A source's default model can be changed for new agents only.** The "switch agents" step that follows a new default model would not save until at least one existing agent was ticked. Leaving every box empty now saves the new default for agents created from here on, and every existing agent keeps the model it runs today. The button says which it will do ("Save for new agents only" or "Save, and switch N"), and so does the note when it's done.

## [2.115.0] — 2026-10-03

### Added
- **Compressed swap for agents, off by default** (docs/features.md → Compressed swap). An agent can be given a swap allowance on top of its memory cap: `HATCHABOT_AGENT_SWAP` for the machine (Settings → Hosts → Defaults → Compressed swap per agent), a class's own (Settings → Classes), or an agent's own (its sheet → Advanced → Runtime → Compressed swap; `hatchabot swap <agent> 2g|off|default`). Docker is given the total (`--memory 3g --memory-swap 5g` for a 3g cap and a 2g allowance). Never more than the agent's cap. Applied live with `docker update` (no rebuild) and at every create, rebuild, move, Start and wake; a cap change keeps the allowance.
- **Only where the machine compresses swap**: zswap on in front of a swap device, or an active zram swap device, read on this machine directly and on a runner through a one-shot container. With plain disk swap, none, or a host that cannot be read, agents get no swap: the agent's sheet says it is withheld and why, the log says so once per change, `hatchabot doctor` gives the fix. When a host gains or loses compressed swap, containers with an allowance are updated within ten minutes; at start, containers that carry swap they should not are corrected.
- **`scripts/enable-compressed-swap.sh`** for the machine's owner (Linux, root): says what it will do and asks first; zswap with zstd (lz4 if missing) and zsmalloc, at most 20% of memory, in front of the existing swap file (or a new `/swapfile` if there is none), now and at every boot through `hatchabot-compressed-swap.service` (no reboot, no boot-loader edit); `vm.swappiness` only on a yes; `--zram` for zram instead (says when `linux-modules-extra` is needed); `--status`; `--undo`. Tested in an Ubuntu 24.04 VM: on, an agent-sized container pushed into swap (zswap 3.1:1 by the pool, nothing written to disk; zram 3.5:1), persistence of both across a reboot, and undo.
- **The limits check, and a fix for limits a systemd reload undid.** With docker's systemd cgroup driver a zero swap limit is left out of systemd's record of the container's scope, so a `systemctl daemon-reload` (a snap refresh does one) reset `memory.swap.max` to `max` behind docker's back: on the Spark 16 of 44 running agents could swap into the plain disk swap file, 2.7 GB of agent memory there, while `docker inspect` said no swap. The app now reads each agent's real cgroup limits (this machine directly; a runner through `docker exec`) at start, every ten minutes and right after a start or wake, and applies the intended limits again with `docker update` where docker or the kernel differs. Logged once per drift on the agent's setup log (`runtime.swap_reasserted`, before and after); `hatchabot doctor` reports the last check. The service user cannot set the scope's systemd property (root only), so the check is the fix.
- **Swap in use is shown** beside memory: the agent's sheet, Status → Resources (an "in swap" column and the host's compressed-swap state), `hatchabot memory` / `hatchabot swap`, a runner's Check; read from cgroup `memory.swap.current` (rootless tenants' containers too). `hatchabot doctor` reports compressed swap (zswap compressor, pool and ratio, or zram), how many agents have an allowance and how many containers run with swap.

## [2.114.0] — 2026-10-02

Public access ships OFF. It has passed two adversarial reviews and the mutant check, but has not yet been run against a real tailnet (docs/public-access.md, "Not verified yet"): a supervised trial with the owner present comes before anyone turns it on.

### Added
- **"Reach it from anywhere": public access, off by default** (docs/public-access.md). The machine's owner can make this Hatchabot's sign-in page reachable from the internet through Tailscale Funnel, so invited people need no Tailscale app: ⚙ Settings → You → Reach it from anywhere, or `hatchabot reach on|off|status`. It asks first ("This makes your sign-in page reachable from the internet"), shows the address with a QR code, and Off undoes all of it (Funnel's entry, the listener, the setting, the address). `tailscale serve` for the private address is left alone.
- **It can only be on while every safeguard holds.** The switch refuses and names what is missing; the running process re-checks every minute and the public address answers 503 to everyone while one is off; `hatchabot doctor` (and `--json`) reports each safeguard and fails when public access is on with any off. The safeguards: accounts or Google sign-in (the shared-password mode is refused); a second factor for everyone with owner rights (and, to get in at all, for everyone with a password); "only invited people"; public traffic on its own listener; a route table; public sign-in limits; a new-device notice; stricter sessions; automatic upgrades on the stable channel; a record.
- **Second factors: passkeys and an authenticator app, with backup codes** (⚙ Settings → You → Second factor). Passkeys (WebAuthn) and authenticator codes (TOTP, RFC 6238) are implemented with `node:crypto`, no new dependency. Asked for at the public address when signing in, and again before sensitive actions; sign-in at the private address is unchanged. **Everyone who signs in with a password needs one at the public address, by default**; a Google account without owner rights is exempt (Google is its factor), and with Google sign-in the owner needs one too. Someone with none is stopped there and told what to do: add it at the private address, or ask the owner for a reset link and add it right after using the link (the page sends them to enrolment only when they arrived by a fresh invitation, reset link or recovery code). A lost phone: backup codes, or `hatchabot second-factor reset <user>` at the private address.
- **Chat-only guests can be let in without a second factor, if the owner says so**: a switch beside "Only invited people" (off by default; it asks first, with a plain warning; turned on at the private address only), `hatchabot reach guests on|off`, or `HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR=1`. A chat-only guest is an active web-chat member of someone else's agent who owns no agent, AI source or host and has no owner rights; the server checks that on every request and gives them the chat and nothing else. `HATCHABOT_PUBLIC_SECOND_FACTOR_FOR_ALL` is no longer needed: `1` changes nothing, any other value is ignored (it cannot switch the rule off) and `hatchabot doctor` says so.
- **Invitation and password-reset links are made for the public address while public access is on** (the person opening one may not be on your tailnet), and for the private address again when it is off. They are never built from a request's `Host`.
- **A notice when someone signs in from a new device** at the public address: to the person and to the machine's owner, on the home screen and on Telegram when linked, with the browser, the approximate source and "sign out everywhere". The owner can sign anyone out everywhere from the notice or the record.
- **A security record** (Settings → You → Reach it from anywhere → Record): every public sign-in, second factor given, burst of failures, and the switch going on or off.
- Settings in `.env` under "Public access": `HATCHABOT_PUBLIC_ACCESS`, `HATCHABOT_PUBLIC_ACCESS_URL`, `HATCHABOT_PUBLIC_INVITED_ONLY`, `HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR`, `HATCHABOT_PUBLIC_PORT`, `HATCHABOT_PUBLIC_FUNNEL_PORT`, `HATCHABOT_PUBLIC_IDLE_MINUTES`, `HATCHABOT_PUBLIC_STEPUP_MINUTES`, `HATCHABOT_PUBLIC_REQS_PER_MIN`, `HATCHABOT_PUBLIC_REQS_PER_MIN_PER_ADDRESS`, `HATCHABOT_PUBLIC_FAILS_CEILING`.

### Security
- **Public traffic is its own trust class, decided by the listener it arrived on, never by a header** (`src/api/trust.ts`). Funnel is pointed at a separate loopback port; a request from there is never "on this machine" (no first-run set-up, no owner's first claim), never the management agent's in-process call, never signed in by a command-line, peer or Google bearer token, always HTTPS for cookies, and limited by the address Tailscale reports. A change of the management agent confirmed at the public address is executed as a public request too.
- **At the public address every route has a class, and an unclassified route is refused** (`src/api/publicRoutes.ts`): open (the page, sign-in, invitations), signed-in (the app as invited people use it), step-up (machine-level and dangerous: hosts, runners, images, runner set-up, environment variables, backups and downloads, credential reveals, token minting, accounts, AI sources, bot pools, confirming a management change), and never (first-run, Tailscale set-up, agent-to-agent calls, turning public access on). A test sweeps every registered route in every sign-in mode.
- **A public sign-in has its own pass**: a session from the private address does not carry over, a public session ends after 12 hours without use, and a password reset does not get around the second factor.
- **Public sign-in limits are counted apart, back off, and have a ceiling.** Failures at the public address never lock anyone out of the private one; a lockout lasts twice as long each time it repeats; all public failures together have a ceiling; requests have ceilings per address and overall.
- **Hardening from an adversarial review of the branch** (test/publicReview.test.ts): before sign-in the public address reads no body over 256 KB and none without a declared length (the app accepts 272 MB uploads on any route); failed-sign-in buckets have bounded keys and count IPv6 by /64; an agent's Files tab is step-up there; the account roster shows no invitation codes there; `/v1/join` no longer accepts a session the gate has not passed; open console sockets are closed when a safeguard goes off or public access is turned off (Off no longer waits for them); a socket-only sign-in is recorded; the public pass and device cookies are not forwarded to an agent's gateway; `/v1/config` leaves out the private address there; one management change is confirmed at a time per owner.
- **Hardening from a second, independent review** (test/publicReview2.test.ts). *A burst of guesses could outrun the sign-in limit*: a password is checked off the event loop, and every request that arrived before the first misses were counted was checked too (132 of 300 simultaneous guesses at an account whose limit is ten, measured). A guess in flight now holds a place in the count, at the public and the private address, for sign-in, recovery codes and every "current password" check. *An open console outlived everything*: "Sign out on every device", the owner signing someone out, a password change, a second-factor reset or removal, an account disabled or removed, the public idle limit and a guest's access being taken away all left an open console WebSocket running (for an owner, a shell in the agent's container) until the tab closed. Every open socket is now judged again by the rules that let it in, after each request that changes something and every thirty seconds, and closed when it would no longer be let in. *"Sign out" at the public address* now ends that sign-in for every copy of its cookies (a copy kept working, step-up included). *A Funnel started by hand without `--bg`* (`tailscale funnel 8080`, the usual form) pointed at the private port was not seen by safeguard d or the doctor; foreground sessions are read now. *Giving an agent a folder of this machine* through its settings asks for the second factor again at the public address, like the Folders routes. *A stranger could hold connections open*: a sign-in form sent a byte at a time kept its connection for ten minutes, and the public listener took any number of connections; a pre-sign-in body now has 15 seconds and the listener holds 512 connections. *A password alone could add the first second factor* at the public address, so whoever held a member's password could enrol their own phone (and with "a second factor for everyone" on, that was the whole protection of an account that had not enrolled yet): a first factor there now also needs a sign-in made in the last half hour by an invitation or reset link, the Telegram recovery link, a recovery code, or a Google sign-in; otherwise it is added at the private address. *The request ceiling counted single IPv6 addresses*; it counts the /64 now, like the sign-in limits. Also: a passkey answer whose client data is `null` was a 500 that did not count as a failed attempt; a second factor added or removed is on the security record with where it was done; a console socket counts against the request ceilings; a safeguard judgement that began before "off" can no longer say "serving" after it; a failed "on" says so when Tailscale kept its Funnel entry.
- **After the second review, the owner's decisions and the fixes that went with them** (test/publicSecondFactorDefault, publicRecovery, publicNoticeLimits, publicCrash, publicSmaller). *An account with owner rights is recovered at the private address only*: at the public address its reset link and its recovery code are refused with a plain message (and not spent), and "Forgot password?" asked there makes no link for an owner (Telegram says where to go instead); members' recovery works at both. *"Forgot password?" from the internet*: someone who knew a username could have a Telegram reset link sent every five minutes and replace the one the person had just received. There it is now once an hour and three times a day per username, five an hour per address, thirty an hour for everyone, a link that is still good is never replaced, and the answer is the same whatever happened; the private address counts apart. *New-device notices are limited*: one per person and account in ten minutes, the next saying how many were left out, twenty a day per person and a hundred overall, so a valid password cannot be used to spam the owner; the record still has every sign-in. *A crash while turning public access on* could leave Tailscale Funnel pointing at a closed port: "on" now writes a note first, the next start takes back whatever an unfinished switch left (Funnel's entry, the setting, the address), and a Funnel entry on the public port while public access is off is removed at start, by `hatchabot reach status` and by the doctor. Also: clearing your own second factor asks for your password; guesses at an invitation code are counted; the second-factor screen shows no factor ids, names or dates before the factor is given; a passkey of someone with owner rights must verify its user (PIN or biometric); the new pages keep addresses out of script strings.
- `hatchabot doctor` fails if `tailscale funnel` publishes Hatchabot's private port (set up by hand), whether or not public access is on, and when a switch to "on" began and never finished.
- Public answers carry HSTS (one week), a content security policy, `frame-ancestors`, `nosniff` and `Referrer-Policy: no-referrer`.

### Changed
- docs/tailscale.md: Funnel is no longer "deliberately not enabled"; it says how to use it safely and not to point it at port 8080.
- Tests never change this machine's Tailscale: under a test runner every command that changes `serve` or `funnel` refuses unless the test names its own stand-in (`HATCHABOT_TAILSCALE_BIN`).
- `scripts/public-access-mutants.mjs`: removes each safeguard in a copy of the tree and checks that the tests notice.

## [2.113.1] — 2026-10-01

### Fixed
- **Cost estimates used an out-of-date price for Sonnet 5.** It is $2 in / $10 out per million tokens (the rise to $3/$15 planned for September did not happen), so its estimates were 50% high. Opus 5.5 ($4/$20), Sonnet 5.5 ($2/$10) and Fable 5.1 ($10/$50) now have prices instead of "no price known", and a cache read on Opus 5.5 and Fable 5.1 is priced at their lower rate. Prices checked against Anthropic's pricing page on 2026-10-01.

## [2.113.0] — 2026-10-01

### Added
- **One-time sign-in links for hosted Hatchabots** (Hatchabot Cloud S5; docs/signin-links.md). A provider's account page can offer *Open my Hatchabot*: it signs a link that is good for at most ten minutes, and the Hatchabot accepts it once and signs the person in with the normal session, then sends them to `/` with no token left in the address bar. Links are signed with Ed25519: the Hatchabot holds only the public key (`HATCHABOT_SIGNIN_KEY_FILE`), so nothing on the machine can make a link. A link names the Hatchabot's address (`HATCHABOT_PUBLIC_URL`) and is refused anywhere else. Expired, tampered, reused and wrong-address links get a plain "expired or already used" page with where to get a new one; failures count against the sign-in throttle. Works in accounts, identity (Google) and password mode. The first link on a new Hatchabot, for an owner who has no password yet, opens "Choose a password" (with the recovery code after) and makes the claim link the provisioner printed stop working. Each use is logged (`account.signed_in_by_link`) and recorded for 30 days; the token and keys never are. Off unless the setting is set. `scripts/signin-link.mjs` makes the key pair and signs links (the reference for the portal).

### Security
- **Neighbours on the same site can no longer act through your browser** (docs/signin-links.md, "Neighbours on the same site"). Hosted Hatchabots are `<name>.my.hatchabot.com`, which is one site for every tenant until it is on the Public Suffix List, so `SameSite=Strict` did not stop a neighbouring tenant's page: in a real browser it could mint a CLI token and sign the owner out everywhere with plain `fetch` calls, open an agent's console WebSocket, sign a visitor in as an account of its choosing by planting a session cookie on the parent domain, and sign the owner out by planting a junk one. Now every `POST`/`PUT`/`PATCH`/`DELETE` and every console WebSocket from a page on another origin is refused (`Sec-Fetch-Site`, else `Origin`; requests without browser headers — CLI, runners, agents — are unaffected), and over HTTPS the session cookie is `__Host-hatchabot_session`, which no other host can set; a hosted install ignores the plain name over HTTPS, and a home install over HTTPS moves an existing session to the new name on its next request, so nobody is signed out. Plain-HTTP installs keep `hatchabot_session`.
- **…and nor can a neighbour's links, images or reads.** Some `GET`s were not reads: a neighbour's `<img>` of an agent's Download address stopped that agent, a `GET` through the console proxy woke a sleeping agent and reached its gateway as the owner, and ten junk sign-in links (no cookie needed) locked the owner out of the password form for 15 minutes. Now a `GET`/`HEAD` the browser marks as coming from another site is refused on every path except the pages people follow links to (the app, an invitation, a sign-in link, Google's callback, the legal pages — as page visits only) and the static PWA files; sign-in links count their failures apart from passwords; Google's consent cookie is `__Host-hb_oauth` over HTTPS, so it cannot be planted from the parent domain; and the console proxy no longer relays an agent gateway's CORS headers.

### Changed
- **A hosted Hatchabot connects Claude with an API key only.** With `HATCHABOT_MANAGED_BY` set, Settings → AI sources no longer offers a Claude subscription (a `claude setup-token`, or this machine's Claude login), the setup guide asks for an API key from console.anthropic.com instead, and the server refuses such a source (and a setup token pasted as an API key) with "On a hosted Hatchabot, connect Claude with an API key from console.anthropic.com." A provider holding its customers' Claude.ai credentials is what Anthropic's terms bar (code.claude.com/docs/en/legal-and-compliance, "Authentication and credential use"). `HATCHABOT_MANAGED_ALLOW_CLAUDE_PLAN=1` turns it back on. Home installs: no change.
- **…including a Claude plan source that already exists** (made before managed mode was set, or brought in by an import or restore): it is refused at the agent's next build, and the management chat skips it, so no path relays a Claude plan's credential on a hosted machine.

## [2.112.2] — 2026-09-30

### Fixed
- **A new web-chat guest's first open no longer drops everyone's console.** The guest's name is now added to the agent's gateway when they're let in (a "Chat on the web" invite, the members switch), not when they first open the chat. A changed list reloads the gateway's sign-in rules, which reconnects every open console (the owner's too), so this way it happens while the guest isn't connected yet. Their page waits until the new list is in effect, so their first open gets in on the first try with no brief "unauthorized". Removals (switch off, Remove) update the list right away too. If access changed while the agent was stopped or asleep, the list is updated as soon as it starts. If an open still finds the list out of date, it fixes it and waits for the change to take effect before letting anyone in.
- **A guest's OpenClaw chat no longer shows owner pages.** The sidebar now offers a guest only what they can open: Home (now their own conversation, not the owner's "Session … not found") and their sessions. Before, it also listed Agents, Dashboards, Systems, Automations and Plugins, which then refused them. The composer no longer says "Default (Full Access)" to a guest; it says "Default". The agent switcher lists only their agent, and OpenClaw's "Join us on Discord" card is gone for guests. Every refusal is unchanged: owner methods and owner pages are still refused by the proxy.
- Starting an agent now marks it RUNNING before the after-start checks run, the same order a wake uses.
- A grant made while an older gateway sync was still running gets its own sync. Before, it shared the older run and could be served the old list of names.
- The shared-host bed's browser check (`scripts/shared-host-console.mjs`) now also checks that the guest gets in on the first try, that the owner's console is not dropped when the guest first opens, that a guest's sidebar shows no owner pages, and that the composer does not say Full Access.
- The shared-host test now opens the console and a guest's chat in a real browser (headless Chrome in each tenant's rootless Docker): 76 checks passed on v2.112.1.

## [2.112.1] — 2026-09-30

### Fixed
- **A new agent gets the personality you describe.** On OpenClaw 2026.9, a new agent's first build now puts Hatchabot's SOUL.md (built from your "What is it for?") and AGENTS.md over the generic ones OpenClaw writes; before, OpenClaw's "SOUL.md - Who You Are" won and the description never reached the agent. Only a first build does this; existing agents keep their files.
- The Hatchabot agent was given back its own SOUL.md and AGENTS.md the same day (it had been running on OpenClaw's generic files since 2026.9); a snapshot of the old files was kept.

## [2.112.0] — 2026-09-30

A check of every promise the app makes against what actually enforces it (docs/review-prompt.md, step 2), and the fixes.

### Access
- **The Telegram invite's "wants to join" prompt now actually comes.** Under the default "Invite only", a stranger's message was dropped silently, so someone sent the agent's Telegram link never showed up anywhere. Now, when you press Copy or Share on the Telegram invite, the door stays open for 30 minutes. Their message shows under Needs you (and on your phone) as wanting to join. If the invite named an @handle, only that person's message shows. Nobody gets in until you tap Let them in, and the window closes once they're in or when the 30 minutes are up. Live, no rebuild.
- **Telegram groups answer again in the default "Any group — people you admitted" mode.** Hatchabot wrote an empty group list, and OpenClaw read that as "no group is allowed", so no group ever got a reply. Now every group is allowed, but the bot only answers when @mentioned and only for people you admitted. **Takes effect at each agent's next rebuild.**
- **"Let them in again" reopens only the app the person joined with.** It used to open a 30-minute window on every app they weren't linked on. With no @handle given, the first stranger to message any of them (anyone in a big Slack or Discord) took their seat. For people who joined before the app was recorded, it now asks for their @handle, and only that person is let in. Live, no rebuild.
- **Your Hatchabot agent can't be given members.** Invites, "add someone you already know", "Let them in" on a knock, "Anyone can knock" and old invite links are all refused ("Your Hatchabot agent is yours alone."). Linking yourself with "That's me" still works. The Invite and member controls are hidden for it. Live, no rebuild.
- **"Sign out on every device" also ends your command-line sign-ins.** Personal CLI tokens (up to 90 days) kept working after it. They're now removed too. A peer server's move key and agent-to-agent tokens are kept. The confirm says a Google-signed-in `hatchabot` CLI still needs `hatchabot logout` on that computer. Live, no rebuild.
- **Wording now matches what's enforced.** The invite says a member can't change settings here but can use everything the agent can through chat (its files, the web, connected accounts). Removing a member warns that scheduled tasks they set up keep running (check Schedule). "Invite only" no longer says strangers are always turned away silently: while an invite or "Let them in again" window is open, anyone who messages gets a pairing reply, and the first one is let in unless the invite named their @handle.
- **Someone newly admitted on Slack or Discord can use the rooms straight away.** Room member lists were written only at a rebuild, so a new member was ignored in channels and servers until then. Admitting someone (approval, invite claim, or "add someone you already know") now adds them to every room the agent answers in, live. One exception still needs a rebuild: a room saved while nobody was admitted yet.

### Sharing and an agent's life
- **Sharing a copy no longer claims it is "safe to email".** A shared copy carries the agent's instructions and scheduled tasks, and agents write names and addresses there. Share now counts the email addresses, phone numbers and key-shaped strings the copy mentions and shows where ("This copy mentions 13 email addresses and 2 phone numbers — read it before you send it") before the file is saved; Send to someone here shows the same in its dialog, and `hatchabot share` prints it. The wording everywhere is now "a copy of its instructions and scheduled tasks, without its bot, members or conversations". The old "Installing tools (managed by AgentClaw)" section is also stripped from shared copies.
- **Clone copies the agent's daily notes and USER.md too.** Most of what an agent saves lives in memory/ and USER.md, not MEMORY.md; a clone now carries them (text files, up to 1 MB each and 5 MB in all; anything left behind is named). The Share question now reads "also include MEMORY.md (its summary notes; may contain personal facts)", and daily notes never travel in a shared copy.
- **A template's, a clone's and the manager's own files now actually land.** On OpenClaw 2026.9 `agents add` writes its own SOUL.md, AGENTS.md and USER.md first, and the build kept those over the files the agent was given. A first build now replaces that scaffold with them; later builds still never overwrite an agent's files.
- **Snapshots say what they cover.** "Restore one to roll back its SOUL, AGENTS and MEMORY.md files. Its daily notes (memory/) and other files are not included; use Backups for the whole agent."
- **Delete says where copies remain.** "…and everything it remembers. Copies in this machine's nightly backups are removed as they age out (14 days)." (app and CLI)
- **Opening a sleeping agent wakes it.** Its tile said it would; opening it went to settings and woke nothing. It now opens the console, which wakes it and says "Waking it up — about a minute…".
- **"Saved our conversation to memory" only when something was saved.** Chat → Memory compares the agent's memory files before and after; when nothing changed it says "It found nothing new to save" and sends no Telegram note.
- **Health says when the AI source last answered.** The check never ran a model turn, so an expired or rate-limited source still showed "Responding". It now shows "AI source: last answered 2h ago", or "refused since …" (headline: "Up, but its AI source is not answering"), in the app and `hatchabot health`.
- **Sleeping agents wake after a quiet week.** After a week with no updates Telegram restarts message ids at random, so the first message could have a lower id than the one the agent went to sleep on and never woke it. Any new update now wakes it.

### Settings, AI sources and usage
- A shared AI source no longer claims the other accounts "never see it": their agents hold the key, so the Credential panel now says to share only with people you'd trust with it, and how to take it back (un-share, move their agents, replace the token).
- The "🛠 Management" checkbox on an AI source is now "🛠 Helper calls": it only picks the source for Hatchabot's small background calls (like choosing icons). The management calls it used to describe went away in v2.0.0; the unused client code for them is removed.
- The disk warning is real now: once a day Hatchabot measures each agent's storage, and an agent over the warning (HATCHABOT_AGENT_DISK_WARN_GB, 10 GB by default) shows in Needs you and in the security check. Before, nothing measured it.
- File size limits reach every agent: agents built before the per-app limit existed (most Telegram agents) ran with OpenClaw's own 100 MB; Hatchabot now sets the limit on them at startup. Telegram and Slack limits say "send or receive", since they limit both directions there.
- The rate-limit banner is about the source, whoever hit the limit: someone using a shared source now sees "Shared source X is being rate-limited", and the owner sees how many agents on other accounts are stuck too.
- An API agent on a model with no known price shows "API — no price known for <model>" instead of "est. $0.00+". Usage now bills each token to the source it was used on, so an agent moved from an API key to a subscription keeps the cost of its API part.
- The Usage page says what its token count includes: new input, cache reads and writes, and output.
- "Memory per agent" and the file limits in Defaults for this machine now apply at once to agents on runners too, not only this machine's (a runner that can't be reached gets them at its next rebuild).
- The web chat hourly limit and the agent-to-agent consult limit are kept in the database, so a restart no longer resets them.
- Restoring a .hatchabot file without choosing a source now uses the ⭐ Default source, as creating an agent does.
- Keys no longer appear on any command line during a rebuild: bot tokens, the gateway token and the manager's key go to OpenClaw through a private temporary file, and Google tokens and git deploy keys are sent to the agent over stdin. Before, any user on the machine could see them with `ps` while a rebuild or attach ran.

### What the website, README and help say
- **The first-run Welcome card no longer offers a path that always fails.** On Linux it said "Logged into Claude on this very machine? Leave the token blank — it's one tap", but new sources that mount this machine's Claude login have been refused since v2.39.0. The card now asks for a `claude setup-token` and says so if the box is empty; the AI sources dialog no longer says a blank token uses the machine's login. A click-through check covers it (`welcomeNeedsToken`).
- In-app text: the Gmail "no send" box is described as what it is (a switch in the agent's mail tool, not a Google permission); the local model option says model calls stay on this machine rather than "nothing leaves"; Help points consults at the agent's Sharing tab, says anyone admitted on any app or on the web can direct an agent, and says memory is shared.
- README, pitch, why-hatchabot, quickstart, features, ai-profiles and whats-new no longer claim that ChatGPT/Claude memory can't be viewed or exported, that "no send" is a Google-level limit, that a local model means nothing leaves the house, that providers switch live, that people can talk to an agent privately, or that templates strip "private memory" (memory is optional and on by default). The README no longer describes the retired machine login as the one-tap path or a Requirement, and Telegram is optional.
- SECURITY.md: report by email only (GitHub private vulnerability reporting is off), and the broken last line is fixed.
- whats-new: web chat guests on OpenClaw's real chat (v2.111.0), web-only scheduled tasks (v2.110.0), the owner as OpenClaw's command owner (v2.109.1).

### Internal
- The click-through checks check their own code parses first (a merge had dropped a closing brace and the page reported nothing), and have 120 s of page time for 50 checks.

## [2.111.1] — 2026-09-30

### Fixed
- A web chat guest's OpenClaw chat no longer offers features they can't use (Publish PR, automations, projects, the task board, model settings) and then shows '"sessions.github.options" is not available to guests…' when one is opened. The gateway's list of available features is trimmed to what a guest may use when their chat connects, so the chat hides the rest.

## [2.111.0] — 2026-09-30

### Changed
- **Web chat guests use OpenClaw's real chat.** A person you give web chat to now opens the agent in OpenClaw's own chat (its Control UI), through Hatchabot, and sees only their own conversation: your conversations, other guests', scheduled-task runs and the agent's settings are hidden or refused. Their turns have a member's rights (no scheduling tasks or changing settings); you keep full control in your console. This is OpenClaw 2026.9's own multi-user mode: each agent's gateway now trusts Hatchabot to say who is connecting (trusted-proxy sign-in with named roles), and Hatchabot strips any identity a browser tries to send and filters what OpenClaw would otherwise show a guest (logs, other people's presence).
- It applies to an agent when it is next rebuilt (OpenClaw 2026.9 agents; not 2026.7 or the Hatchabot agent). Until then, and on a plain-http page, guests keep Hatchabot's chat panel. Turning web chat off or removing someone closes their open chat at once.
- Not a wall against someone you don't trust: like a Telegram member, a guest's turn can run commands in the agent's container, from where other conversations and the gateway password are reachable. Web chat stays for people you trust.
- Going back to an older release: set `HATCHABOT_CONSOLE_IDENTITY=off` and rebuild these agents first (it restores the token console).

## [2.110.0] — 2026-09-30

### Fixed
- **A scheduled task on an agent in no chat app now reaches you.** Its result is written into the conversation the agent's console opens on, as a message from the agent. So a daily reminder is there, with the red dot on the icon, the next time you open it, and you can reply to it. Until now these tasks were quiet: OpenClaw 2026.9 would not deliver them anywhere, and moving them to the main session is refused for an agent that is not OpenClaw's default ("is only valid for the default agent"). The task runs on its own, reads the last few messages of that conversation, and adds only its result to it. This needs OpenClaw 2026.9; on 2026.7 such a task stays quiet as before.
- **Reminders you ask an agent for in its console are no longer silenced.** OpenClaw ties such a task to the conversation it was asked in. On an agent in no chat app, the daily sweep from 2.109.0 counted it as "announcing to no one" and made it quiet, so it never appeared. The sweep now leaves it alone. Tasks that really do announce to no one (made in the app before this release, or by an agent outside a conversation) are pointed at the console conversation instead of being made quiet.
- If the conversation has never been opened (a new agent's first reminder), Hatchabot creates it when the task is made, so the first run has somewhere to land. It is created empty, with no model call. A conversation that already exists is left untouched.
- The Schedule tab, `hbt tasks add --help` and docs/features.md say where a result goes: your chat with the agent, or its console conversation when it is in no chat app.
- **No rebuild, no config change.** Nothing in openclaw.json changes and nothing is added to the seed, so there is no new seed step and no skipIf. Everything is `openclaw cron` / `gateway call` at run time.
- **Applies live once the release is deployed:**
- **Existing quiet tasks stay quiet.** Hatchabot cannot tell a task the owner made quiet on purpose from one it made quiet because there was nowhere to post, so it does not change `delivery.mode: none` tasks. This includes **Lunch Picker's "Daily lunch suggestion"** (`64595047-78a9-4e73-a520-429e15687a41`, currently `isolated`, `delivery none`). To fix it, pick one:
- **Before the deploy,** asking a web-only agent to set a reminder does create a task bound to the console conversation. The running prod sweep (v2.109.x) will still make it quiet at its next pass.
- **OpenClaw 2026.7 agents** are unchanged: their tasks stay quiet. Their CLI knows only `--session main|isolated`, and the version comes from `provider.info`.
- **Agents in a chat app** are unchanged. The owner's Telegram, else Discord or Slack, is used as before. If the owner's id there is not known, the task stays quiet, not the console: "last" in the shared main conversation is whoever wrote last.

## [2.109.1] — 2026-09-30

### Fixed
- **You are your agent's owner in OpenClaw, not a member.** Hatchabot never told OpenClaw who the owner was, and OpenClaw makes the first person approved by pairing the owner when nobody is named. On three agents that was an invited member, who could therefore schedule tasks, change the agent's settings, restart it and run `/update`, while you could not do those over Telegram. Every build now names your own chat ids as OpenClaw's command owners (a placeholder that matches nobody when none is known yet, never an empty list), removing someone also takes them off that list, and the daily sweep sets it live on agents built before this. The three agents were repaired by hand the same day.

## [2.109.0] — 2026-09-29

### Fixed
- **Scheduled tasks reach you again.** Since the move to OpenClaw 2026.9, a task made in the app ran every day and reached nobody: 2026.9 refuses to deliver a result that names no chat and recipient ("Refusing implicit isolated cron delivery"), and the app showed those runs as ok. New tasks name the owner's own chat with the agent (Telegram first, else Discord or Slack), and a task on an agent in no chat app is quiet instead of failing every run. Existing tasks that announced to no one are pointed at the owner's chat after each start and then daily, one agent at a time; that also catches tasks the agents make themselves.

### Changed
- **Web chat guests now have a member's rights, not yours.** A person you give web chat to is treated the way OpenClaw treats a Telegram member: they can chat and ask the agent to use its tools, but they can't schedule tasks (`automations`, formerly `cron`) or change its settings (`gateway`). The other owner-only tools (plugins, sessions, nodes, terminal, computer, conversations_*, openclaw) and the owner-only commands (/reset, /new, /config set) are also off for them. You keep your own rights when you use web chat on your own agent.
- Hatchabot checks the agent's gateway before it sends a guest's message. If the gateway can't confirm the turn is limited, the guest sees "<Agent> needs a rebuild before web chat works with guest rights. Rebuild <Agent> to turn on guest rights for web chat — ask its owner." The message goes back into their box, and the owner's activity log shows "web chat refused a guest: rebuild it to turn on guest rights". It never falls back to the owner's rights.
- Web chat turns are quicker: about 0.3 s of overhead per message, down from about 0.75 s with the CLI on the Spark.
- The invite dialog, the Allow web chat confirm, the member badge, the join page and docs/features.md now describe these rights. The warning about handing over your rights is gone.

## [2.108.1] — 2026-09-29

### Fixed
- The shared-host and clean-install test scripts no longer leave their test VM running. `--keep` now keeps it stopped, so its qemu process exits and gives back its memory (a kept VM held about 10 GB for three days); `--keep-running` leaves it up for poking at by hand. The shared-host script starts a kept VM again when it is reused with `--vm`.

## [2.108.0] — 2026-09-29

### Added
- **Chat on the web, for people you trust.** Someone you invite can now talk to an agent from Hatchabot's own page, with no Telegram, Discord or Slack needed. They open the agent and press **💬 Chat**. They see only their own conversation; the agent's memory is still shared.
- **A third way to invite.** The invite dialog now offers **Chat on the web — for people you trust**. The link asks them to sign in to this Hatchabot: with Google on a Google sign-in install, or with their account on an accounts install. Once signed in they are in at once, with no pairing and no waiting window. For an agent that isn't in any chat app yet, this is the only way offered.
- **Web chat on the Members list.** A member who has web chat shows a **web chat** badge and a **Turn off web chat** button. A member who signs in here can be given it with **Allow web chat…**, which asks first. Removing a member ends their web chat too.
- **Know what you hand over.** A web chat message runs with your rights on that agent. Through it, the person can schedule tasks and change the agent's settings. The invite, the switch and the docs all say so.
- New setting `HATCHABOT_WEB_CHAT_PER_HOUR` (default 60) sets how many messages one person may send one agent per hour.

## [2.107.2] — 2026-09-29

### Changed
- The version beside the header wordmark sits on the same baseline as "Hatchabot".

## [2.107.1] — 2026-09-29

### Changed
- The header's Hatchabot wordmark is as tall as the egg beside it, with the version number on the same line after it. On a phone the version stays under the name, so the header buttons still fit.

### Fixed
- Closing an agent's sheet and opening another right away no longer leaves the new one frozen (not updating, its Usage tab stuck on "Loading…"): the first sheet's late close event was clearing the new one.
- The click-through checks clean up after a failure and wait up to 8 s, so one slow moment no longer fails the checks after it.

## [2.107.0] — 2026-09-29

### Fixed
- **Memory is shared, and the app now says so truthfully.** The "Keep memory private" switch only changed an instruction written into the agent's notes. OpenClaw gives an agent one memory, loaded into every conversation it has (checked on a test agent: a fact in its memory was answered from a separate direct-message conversation too), and by default one conversation for every direct message. So "Private to each person who talks to it" was never true. The switch is gone from the create and edit screens and the CLI (`--private`); asking the API for private memory is refused with the reason. Agents that were set to private become shared once on upgrade (their notes follow at the next rebuild); the Hatchabot agent, which can have no members, keeps its own. For something private, give that person their own agent.
- **Everyone who joins an agent is told its memory is shared.** The notice on the invite page and the welcome message were shown only for agents set to shared, so people who joined a "private" agent were never told.
- The agent's Memory row, the member view, the README, the pitch and the website no longer promise private memory or private threads.

### Added
- `docs/review-prompt.md`: the review prompt, now with a step that checks every promise the app makes against what actually enforces it.

## [2.106.0] — 2026-09-29

### Added
- **`.env` lists every setting.** Hatchabot now puts the settings file in order every time it starts, and the installer does on a fresh install: every setting it has (about 100), in groups, each with a line saying what it does. What you set stays in force exactly as written; every other setting is listed commented out with its default, so you can see what exists and change one by removing the `#`. A commented example or note you wrote stays, and lines Hatchabot doesn't know are kept under "Other settings". It never changes a value in force (it refuses to write if it would) and keeps the previous file as `.env.bak-<time>`. By hand: `npm run env:sync`. Changes made in the app (Settings → Hosts → Defaults, rebuild policy) still land on their own line.
- `.env.example` is generated from the same list, and a test fails when the code reads a setting nobody documented.

## [2.105.0] — 2026-09-29

### Fixed
- **Restoring an agent from a nightly backup keeps who may use it and its bot as they are now.** The backup is that night's whole volume, including its settings, so a restore used to bring back people removed since then, without the app showing it, and a bot since swapped away, which then ran on two agents at once. Now the agent's memory and files come from the backup, then Hatchabot puts its current bot, members and model back (as Import and Move already did) and removes the removed people again. The restore message says what that undid, for example "That night's copy still let Sam in; they stay removed." To bring someone back, add them again. If a full re-apply can't run (say its AI source is gone, which would stop a rebuild too), the restore still keeps only the current bot and removes the removed people, and says the rest follows at the next rebuild; if even that fails, the agent is left exactly as it was before the restore.

## [2.104.0] — 2026-09-29

The larger fixes from the full review, each approved first.

### Usage
- **Usage now counts every call.** Requests used to come from OpenClaw's log, which records only calls slower than a second, so every request figure was 10–28% low. They now come from the transcripts, which have every call; the log still supplies refusals (429s) and failures.
- **Usage now includes deleted and reset sessions.** OpenClaw moves a finished scheduled-task session into an archive hours after it runs, and Usage stopped seeing it: Dividend Tracker showed 30M tokens where it had used 135M. The archives, sessions reset before the 2026.9 upgrade, and deleted-session files are all read now, each call counted once.
- Because the counter now counts more, Usage's history is reset once on upgrade: each agent's first reading refills its last 8 days, so the hour to week views are right at once; the 30-day trend restarts.

### Sign-in
- **Sign out on every device.** The account menu (and the classic header) now has "Sign out on every device". It ends every session you have, on every phone, tablet and computer, including this one. Until now, a Google sign-in left on a borrowed or lost device kept working for its full 14 days, even after you signed out. It works the same with Google sign-in, local accounts and the shared password. Plain "Sign out" still signs out only the browser you're using.
- **Removing or disabling a person signs them out everywhere.** When the host owner removes an account, its sessions end at once. Disabling an account ends its sessions too, and re-enabling it later doesn't bring the old sessions back.
- Existing sessions keep working through the upgrade. Nobody has to sign in again until they choose "Sign out on every device".

### Faster page
- The app loads faster, especially on a phone: the page and its data are now sent compressed (the page drops from about 780 KB to about 225 KB, and the agent list refreshed every few seconds shrinks by 10x or more). File downloads, backups and the agent console are sent exactly as before.
- Reloading the app no longer downloads the whole page again when nothing has changed; the browser checks that its copy is current, and after an update it always gets the new version.

### Backups
- Nightly backups are about a third smaller. They now skip the caches an agent rebuilds by itself: the Control UI copy OpenClaw re-creates on every start, OpenClaw's temporary files, npm's download cache and pip's download cache. Plugins, globally installed tools, workspaces and the rest of `~/.cache` are still backed up, and a restored agent rebuilds the skipped caches when it starts. "Download copy" and moves are unchanged.

## [2.103.0] — 2026-09-29

A full review (six reviewers across the whole codebase, every finding re-checked by a second; 47 confirmed) and the fixes for everything small. The larger ones follow separately.

### Security and sign-in
- Google sign-in with an email address that was never verified no longer leaves a working session behind: the "verify your email" refusal now comes before any sign-in cookie is set.
- Security check: in Google sign-in mode with no HATCHABOT_ALLOWED_EMAILS list, the owner now sees a critical warning that any Google account able to reach the machine can sign in and use the shared Claude sources.
- Agents sent from the browser now show who sent them (no more "from another user"), and sending an agent to your own address is caught again.
- The share dialog's address suggestions no longer list every signed-in person to everyone: the machine's owner sees all accounts, anyone else sees the owner and the people they have already swapped agents with. Any address can still be typed.
- The request log no longer writes query strings or invitation codes, so console media tickets stop landing in the system journal.
- The Hatchabot management agent is restarted after an upgrade only when its tool list actually changed, not on every release (it used to lose its turn at every deploy). Expect one last restart on the first deploy with this change.
- An empty or mistyped HATCHABOT_SESSION_DAYS no longer signs everyone out at once: it falls back to 14 days and logs a warning.

### Usage figures
- If an agent's usage database can't be read (busy, locked or damaged), that reading is now skipped. Before, Hatchabot fell back to old leftover files, saved a much smaller total, and the next good reading showed up as a huge fake spike, sometimes with a spike warning.
- When an agent's usage can't be read, its Usage page now says so and gives the reason, instead of "No sessions yet — nothing used". `hatchabot usage` now lists that agent as skipped instead of counting it as zero.
- The Hour, 3h and 6h token charts no longer alternate between full and empty bars. Each reading's tokens are spread over the minutes since the previous reading, so the token bars line up with the request bars.
- The "this window is partial" note no longer appears across the whole fleet after an idle agent is read for the first time.
- The daily trend now shows each day's estimated API cost for API-key agents, based on that day's own use. Before, the cost was wiped every 10 minutes.
- Daily trend days now follow the host's clock, so evening use lands on the right day's bar. The last few minutes before midnight also count toward the day they happened on.
- On rebuild, the old duplicate "Installing tools" copies are removed from each agent's AGENTS.md. The notes now live only in TOOLS.md, which saves a few hundred tokens on every call.

### Rebuilds, storage and chat apps
- Rebuilding an agent on OpenClaw 2026.8 or later no longer re-indexes its whole memory every time. The check counted the conversation in progress, which is always one file behind, so it always looked incomplete. Each such rebuild spent 7 seconds to several minutes in the shared memory search service.
- Rebuilds no longer reinstall the Brave search plugin when the agent already has the version the image carries. This saves a few seconds on every rebuild of an agent that uses Brave.
- Google accounts attached to an agent no longer log "connection failed" on every rebuild, start or wake. If you reconnect an account while the agent is stopped, the new sign-in now reaches the agent.
- A Docker call that timed out, or a Hatchabot restart in the middle of one, no longer leaves a stray container holding the agent's storage. Stray containers could make the agent impossible to delete. Hatchabot now names these short-lived containers, removes one when its call times out, and cleans up leftovers when it starts. Deleting an agent removes any stray container on its storage first.
- `uninstall.sh --purge` now clears stray containers on agent storage and lists every agent volume it could not remove. It exits with an error in that case. Before, the failure was silent and the agents' data stayed on the machine without a word.
- The check every five minutes that keeps agents closed to strangers no longer starts a throwaway container for each agent (about 39 each time). Hatchabot remembers what it last set. It checks again after a start, wake, rebuild, restore or member change, when an invite window closes, and every six hours in any case.

### Moves, backups and snapshots
- **A sleeping agent stays asleep when Download copy or Rehost fails.** The export cleared its sleep before anything could fail, so a refused or failed attempt left it plain stopped, and it never woke on a message again. Now its sleep is cleared only once the file is made, and a failed move puts it back to sleep.
- **An agent too big to download or move is refused before it is stopped.** The size check came after stopping the agent and packing its whole volume, which could take up to a minute, only to refuse. Its size is now measured first, while it keeps running. The restore error messages no longer point you at Download copy.
- **Bringing in agents from an existing OpenClaw works with OpenClaw 2026.8 and newer.** Those versions keep agents in `agents.entries`, and discovery, adopt's existing-bot lookup and cron import read only the older `agents.list`, so they found nothing. They now read both.
- **A partial nightly backup no longer shows as healthy.** Each backup set now records whether its run finished, which volumes failed, and which were left out. The Backups panel, the Ops card, the setup checklist and `hatchabot doctor` warn when the newest set is incomplete. Before, they only checked that the dated folder existed.
- **Backups say which agents they don't cover.** An agent on another machine, like a runner, is never in the nightly backup. The Backups panel now names it and the machine it runs on, and the Ops card counts it.
- **A volume that no agent uses is no longer backed up every night.** It is left out of the set and named in the panel and in the backup log, so you can remove it by hand once you have looked (`docker volume rm`). If the backup can't read the list of agents, it still backs up every volume, as before.
- **Setup logs no longer fill up with "chat access policy unchanged".** Builds before v2.68.0 logged thousands of these rows, and they pushed older real history out of a dozen agents' logs. They are removed once on upgrade. The history they pushed out can't be brought back.
- **Automatic snapshots skip a copy that is identical to the newest one.** Two thirds of them were duplicates, one from every rebuild, and rotation deleted older, different versions to keep them. Snapshots you name are always kept.
- **`promote.sh` no longer adds a fixed Co-Authored-By line and an old session link to promote commits.** To add trailers, pass them in `HATCHABOT_PROMOTE_TRAILERS`.

### The web page
- An agent's Files, Discord, Slack and Usage tabs no longer reload every few seconds while you look at them: no "Loading…" blink, a drag-and-drop upload keeps showing its progress, and a group-chat choice you haven't saved yet stays put. They still update when the agent itself changes (it stops, sleeps, gets a new app, someone knocks).
- The recovery-code window can no longer be closed by a stray click outside it (or Esc) before you tick "I've saved it", and the sign-in window can't be clicked away either.
- People you share an agent with now see the right app: a Discord or Slack agent says "Open in Discord/Slack" instead of "Not running · it answers in Telegram", and an asleep agent still offers its Telegram link with "a message wakes it".
- The rate-limit banner counts only agents that could answer: archived agents are no longer included in "its N agents can't answer".
- An agent's Usage and Schedule tabs say what is really going on — being set up, being rebuilt, failed (see Overview → Retry), archived — instead of "It is stopped — start it" for every non-running state.
- The page stops checking the server while its tab is hidden, and catches up the moment you come back to it.
- The home screen asks the server much less: no member lists on every poll (the agent's sheet reads them when opened), no knock checks for agents that aren't in any chat app, no reads for the hidden activity card, and the "last backup" check reads one small record instead of the whole backup list.
- Scheduled tasks now show how their runs are going: "last run ok 2h ago · next Tue 8:00 AM", or a red "failing" mark with "last run failed · 5 in a row" for a task that keeps failing.

### Internal
- The click-through checks no longer run the page's timed poll, which made them flaky on a loaded machine.

## [2.102.1] — 2026-09-28

### Fixed
- **An agent's sheet has a Usage tab** (between Schedule and Advanced). The page was only reachable from a 📊 Usage button in Advanced → Checks. A stopped or sleeping agent's tab says to start it; Status → Usage still counts what it used.

## [2.102.0] — 2026-09-28

### Added
- **A warning when an agent's use jumps.** After each usage pass, every agent's last 24 hours is compared with its own usual day (the average of the days before it, over the last week). At 3× usual and at least 20M tokens, you get one Telegram message, from your Hatchabot agent's bot or else the busy agent's own: which agent, how much, how many times usual, and its busiest hour. An agent with under 3 measured days is warned at 100M. At most one warning per agent a day. Recent warnings also show at the top of Status → Usage and on the agent's own Usage. Tune with `HATCHABOT_USAGE_ALERT_RATIO`, `HATCHABOT_USAGE_ALERT_MIN_TOKENS`, `HATCHABOT_USAGE_ALERT_NEW_TOKENS`.
- **An agent's own Usage (⋯ → Usage) says where the tokens went:** its last 24 hours (tokens, calls, per call), the size of its conversation now and the largest a call has carried, the split between new input, cache reads, cache writes and output, and calls per model. A conversation over 150K tokens says so: every call re-sends it, and that is usually most of what an agent costs.

## [2.101.0] — 2026-09-28

### Added
- **Status → Usage has 3h, 6h, 9h and 12h** between Hour and Day: the last few hours in 15-minute bars (30-minute from 9 hours).

## [2.100.0] — 2026-09-28

### Fixed
- **Usage now counts the tokens each agent actually used.** It used to read OpenClaw's `totalTokens` per session, which is the size of the last call's context, not a running total: a busy agent showed a small, flat number while it spent hundreds of millions of tokens a day, and a context shrinking after a reset hid real use. Usage is now summed call by call from each agent's own transcripts (the 2026.9 transcript database, or the session files on 2026.7), split into input, output, cache reads and cache writes. API cost is now exact per call instead of a range. Copies of replies sent to a channel carry no tokens and are not counted as calls. The hour/day/week cost is priced at each agent's own measured mix (cache reads, most of the tokens, cost a tenth of input) instead of an all-input..all-output range.
- The old context-size readings and the daily snapshots built from them are dropped once on upgrade. Each agent's first new reading fills in its last 8 days from the transcripts, so the hour, day and week views are right at once; the 30-day trend restarts today.

## [2.99.1] — 2026-09-28

### Fixed
- **Usage no longer counts an agent's whole history as new use after a zero reading.** A read that caught a container while it stopped (going to sleep) recorded a total of 0; the next reading then counted everything since the agent was made (Meal Planner showed 72K tokens on a day it did nothing). A zero right after a real reading is ignored, and a window never starts from one.

## [2.99.0] — 2026-09-28

### Faster
- **Rebuilds skip seed steps that are already done.** On OpenClaw 2026.9 each `openclaw` command costs 4–8 seconds (it loads its plugins), and the seed re-did about ten of them every rebuild: about 50 of a typical 85 seconds. Now `doctor --fix` runs once per OpenClaw version, the old memory-plugin cleanup once per volume, the setup token is pasted once per token, and plugin links, plugin enables, route bindings and the display name are skipped when `openclaw.json` already says so (a 20 ms check). A new agent, an image change or a new token still runs everything.

## [2.98.0] — 2026-09-28

### Fixed
- **Google sign-in keeps you signed in for 14 days** (`HATCHABOT_SESSION_DAYS`). A session used to end with Google's own token, about an hour after signing in, so the app asked again every hour. The allowed-emails list is still checked on every request.
- An invite made for @alice lets an already-known Alice in at once again: her Telegram handle is asked of a bot that already talks to her.
- The management agent's doorman answers the door and the memory service only on its own network, not on Docker's default bridge (the console keeps its published port).
- A master's pushed update no longer replaces each child's own Peers, data sources and memory rules until the child's next rebuild.
- An engine-free `-lite` image is not rebuilt from a recipe as a different image under the same name.
- Orphaned channel tokens are swept at start, like orphaned bot tokens.

### Docs
- What's new, sign-in lengths and lockouts, Google Connect from the public address; the website's security answer.

## [2.97.1] — 2026-09-28

A regression review of tonight's own changes (v2.90.0–v2.97.0), and its fixes.

### Fixed
- **Removing the last linked member of a Slack channel or Discord server no longer opens it to everyone**: a room left with nobody is removed (an empty list means "anyone" to OpenClaw).
- **An environment value with a line break** (a PEM, a pretty-printed JSON credential) is passed as before instead of failing the rebuild after the old container was gone.
- **Docker that cannot be run at boot** no longer stops the server from starting; only a missing or forbidden `docker` reads as "Docker is not available".
- **Password mode can no longer be locked for everyone by ten wrong guesses**; the shared limit is a ceiling ten times each client's own. The first-run code likewise.
- A request cut off mid-way no longer holds an agent-limit place, or blocks "Set up Hatchabot agent" and Restore, until a restart.
- An agent with a rebuild waiting for its turn is not put to sleep (the rebuild was then skipped); a rebuild refused at render time is not retried by the quiet-hours sweep for six hours; a sleeping agent whose bedtime was cut short by a restart wakes on messages again.
- Change bot on Telegram stops the agent before its old bot goes back to the pool, and keeps it leased if it would not stop. A clashing pool bot is no longer released onto another agent's bot.
- Google Connect from an address other than the public one says where to open Hatchabot, instead of failing after consent.
- Unlinking your Discord account removes only that account from each agent's allowlists, stopped agents included; others admitted since the last rebuild stay.
- Derived images can be changed again: `hatchabot image derive <name>` replaces the lines (the create route takes `replace`). The pinned-tag guard on base builds judges the tag the build will actually write.
- Smaller: consult holds are counted per caller; a busy memory-policy change refuses before touching the memory cap; a temporary Discord outage keeps a queued rename; the web reader has one deadline and closes unread pages; a timed-out restore removes its one-shot before the rollback; the file editor clears an old error; archiving a stopped agent on an offline runner works again; importing onto the machine's own default image never asks; the import version check judges the image it will build; the approve card uses the request's own code.

## [2.97.0] — 2026-09-28

### Fixed
- A model change or a file-size setting on a stopped agent runs its own image's OpenClaw, not the default image's, which could refuse or rewrite a config another version wrote.
- The manager's card for putting an agent in a class says what it takes: the class's AI source, model, image and memory cap, and that a source or image change applies at the next rebuild.

## [2.96.0] — 2026-09-28

### Fixed
- A double-click on "Set up Hatchabot agent" or on Restore (un-archive) runs once.
- Peer grants leave out the Hatchabot agent, and deleted, archived or moved-away agents; the mesh says why it skipped them.
- Assigning or clearing a class applies its memory cap to the running container at once.
- Images: a candidate build of a version tag that an agent or class pins is refused (it changed what they run); a derived image's recipe travels only once it has built; derived lines are capped at what a Download can carry; a base build has a time ceiling; ending a "trial" never unpins the Hatchabot agent's own image; members no longer see a trial badge on the owner's class agents.

## [2.95.0] — 2026-09-28

### Fixed
- **A Claude setup token no longer stays in an agent's credentials after it moves to another source** (an API key, or a source un-shared from it): the next build logs it out, for the agent and for OpenClaw's default agent.
- Moving an agent to a runner, and importing a downloaded copy, refuse a machine whose OpenClaw is older than 2026.8 when the agent's data was already written by 2026.8 or newer (it could not be read). A Download now records which OpenClaw wrote its data.
- A rebuild while an invitation is waiting keeps the door open for the invitee, instead of dropping their first message.
- The quiet-hours sweep no longer rebuilds, every five minutes, an agent that wants the shared memory service while it is off.
- Agent limits hold against several clone, template, import or restore requests at once.

## [2.94.0] — 2026-09-28

The night review's third wave: agent families and consults, the config written into each agent, Discord and Slack, runtime images, and bulk actions.

### Security
- **Removing a member now also takes them out of the agent's Slack channels and Discord servers**, not only its direct messages: they could keep @mentioning the bot there until a rebuild.
- **A derived image's lines are judged the way Docker reads them**: a keyword split across a line continuation (`RUN --net\` + `work=host`, `FR\` + `OM`) got past the guard, and parser directives (`# escape=`) are refused.
- **Templates no longer carry the sender's managed AGENTS.md sections** (their operator profile, folder paths, repos and other agents' names) to whoever imports them.
- The Hatchabot agent cannot be consulted by other agents, and a consult's limits are checked before a sleeping peer is woken. A consult loop (A asks B, B asks A back) is refused.
- A member no longer sees the owner's folder path inside a legacy folder's id.

### Fixed
- **Telegram is routed to the agent on every build**: after Change bot, or a bot added to a web-only agent, its chats could go to OpenClaw's default agent instead.
- **Two Discord/Slack attaches at once no longer delete the winner's token**; removing a bot while a swap runs no longer removes the new one. A Discord or Slack listing that fails (a rate limit) keeps the servers and channels it had instead of closing every room at the next rebuild, and listings follow every page. A busy Discord is not reported as a refused token. A pasted bot that was also parked leaves the pool.
- The manager cannot be put on a local model by a bulk source switch or a class; a machine-login Max source is never switched onto another account's agent; a copy moved to another Hatchabot is never rebuilt here.
- Promoting an image refuses a way back across the 2026.8 line for agents already on it, and an engine-free image while the memory service is off. A derived image name that exists is not silently replaced; images in use by classes or derived builds cannot be deleted; a build interrupted by a restart is marked failed.
- A live model change on an OpenAI source uses `openai/`. A failed read of AGENTS.md or TOOLS.md no longer overwrites the file; large AGENTS.md files sync again. A claim window closes when its invitee was removed.
- A class edit that clears its image still applies its model and source; restore is refused only for your own agent with the same name; a blank agent name is refused; proposals to a deleted master are refused.

## [2.93.0] — 2026-09-28

The rest of the night review's second wave.

### Fixed
- **Google accounts attached or detached while an agent was stopped or asleep now take effect when it starts or wakes**, not at its next rebuild; a detached account used to stay usable after Start. A connection deleted while its agent was down is taken off at its next start, wake or rebuild.
- Deleting a Google connection no longer revokes the grant when another account on this machine holds the same Google account (they share one grant); whether the revoke was confirmed is on the trail.
- The memory search door holds a request's slot until the engine answers, and a caller that hangs up cancels its call: abandoned calls used to pile up past the limits. The engine is replaced when its image or model changes. A Stop that Docker did not carry out is reported as failed.
- A git data source at `ssh://…:<port>` other than 22 is refused (it was silently cloned from port 22).

## [2.92.0] — 2026-09-28

The night review's second wave: sign-in, the Docker provider and memory service, the CLI and scripts, connections and files, and usage (see docs/audit-2026-09-28-night.md).

### Security
- **Agent secrets no longer ride the `docker` command line**, which every user on the machine can read (on a shared host, other tenants). AI keys, the setup token and the manager's door keys go in a private file the docker client reads.
- **A password-reset link goes out only through a bot the account's own side holds**: its own agents' bots or the machine owner's. Another member's bot let that member read the link back and take the account.
- **The Google consent callback must come back to the browser that pressed Connect.** Someone finishing consent for a link another member sent them no longer lands their Gmail in that member's vault.
- A password change, reset or recovery now signs out the account's command-line tokens as well; Google accounts' CLI tokens follow the allowed-emails list. Password guessing is capped per account in every mode, and a flood of junk attempts can no longer evict an account's lock. A correct recovery code works even while the account is locked. Login takes the same time for a real and a made-up name. A claim link works once even when two people open it together.
- A git data source can no longer be named after the agent's own state folders (`connections`, `credentials`, …): cloned there, its next push could publish the Google keyring. Shared folders are checked again at every build (a symlink swapped in later is refused, and the agent keeps running), and a folder with `:` in its path is refused.
- Uploads write to a fresh temporary file, so a planted link cannot redirect them; folder downloads cannot be steered by a folder name starting with `-`.

### Fixed
- A missing `docker` (PATH under launchd) or an unexpected Docker error no longer reads as "every container is gone", which marked the fleet FAILED. Installs running as another user than uid 1000 can set up agents again. A timed-out restore stops its own extraction before the rollback. Restoring an old-layout archive no longer moves the agent's own settings on the next rebuild.
- Usage: a failed token read no longer counts an agent's whole history as new use; a source's "rate-limited" status is its own, not its agents'; calls logged since the last sample are counted before a rebuild removes them; the daily trend counts each day's own use; short windows count five-minute slots. Editing a quiet task keeps it quiet, and a new task takes your browser's time zone. Sweeps (sleep, knocks, reconcile) no longer overlap themselves.
- Google plus local accounts: the Google owner can manage local accounts, and a local account's console connects.
- CLI and scripts: a failed deploy's rollback keeps the dependencies it needs; upgrade and deploy take the same lock; an upgrade installs dependencies once; the image build runs on macOS's bash; the installer spots an existing Mac install; uninstall refuses when it cannot read the database; `login --url` saves the address; the token prompt is hidden; relative paths are the caller's; `download` checks the target first; `get` writes mode 600; `accounts reset-password` signs out the account's CLI tokens.
- A rebuild's checkpoint frees its slot as soon as the checkpoint turn ends.

## [2.91.0] — 2026-09-28

The rest of the night review (see docs/audit-2026-09-28-night.md).

### Fixed
- **Restoring a snapshot, or saving a file, over about 98 KB failed** ("Docker is not available") and a restore stopped half-way: the content went as one shell argument, which Linux caps. Large files now go on standard input.
- **A rebuild refused at render time** (an engine-free image with the memory service off, an un-shared source, a missing secret) left a working agent stopped and FAILED. It now keeps running and the trail says why.
- A failed first setup whose container could not be removed no longer hands its bot back to the pool. The health wait is bounded by time as well as tries, so a stalled Docker cannot hold a rebuild slot for hours.
- Putting an agent to sleep holds the busy flag, and its bedtime mark is written only while it is still asleep: a wake or a state check in between left a running agent marked asleep.
- Archive stops the runtime whatever the state (a failed agent's container may still be polling), and checks the state again after waiting.
- A move that fails keeps the image pin it was going to drop. A failed move or setup forgets its memory-search decision.
- An import pins an image only for the machine's owner. Restoring a backup refuses when its safety copy cannot be taken.
- The manager cannot be moved, sent to another Hatchabot, downloaded as a copy or used as a template.
- A Download reads its secrets before stopping the agent. A share can be accepted once; a Dismiss during an Accept is not overwritten.
- Removing or swapping a Discord or Slack bot stops the agent before the bot goes back to the pool (its container still held the token). A pasted Telegram bot's token is stored once when parked.
- Renaming an agent on a pool bot makes one rename call, not two; the rename retry no longer puts an old name back on a bot leased meanwhile.
- An invite made for a named person admits only that person. Unlinking your Discord account clears its approvals on each agent. A clashing pool lease is released. Messages are counted as sent only when Telegram accepts them.
- A class whose AI source was deleted can be edited again; deleting a source clears it from classes.
- Removing a family account is refused while it still holds Google connections, linked Hatchabots, spare bots or places on agents, and removes its Telegram link.
- Deleting an agent also removes its five-minute usage slots, claim windows and lost-context note.
- Clone copies the agent's environment variables and says which data sources did not come along.

## [2.90.0] — 2026-09-28

A night review in six areas (provisioning, moves, the database, chat apps, the manager's tools, the web page). This release fixes what it found in the chat apps, moves, the manager's tools and the page; the rest follows.

### Fixed
- **Change bot on a pool bot gave the agent its own bot back**, then freed it while the agent still used it: the next new agent could take it, and two agents answered one bot. The swap now always takes a different spare, and says nothing about "removed" to the members it has just told where to go.
- **Importing a Download could wire a bot that is a spare in this machine's pool**, so the next new agent took it too. The import and the move-here check refuse it and say to remove it from the pool first. The database's one-agent-per-bot rule now ignores letter case, as Telegram does.
- **Moving a pool-bot agent to another Hatchabot told its members "This agent has been removed"** through the bot now answering on the other machine. It is retired here quietly.
- **The bot census (`hatchabot bots --live`) and workspace inspect deleted Telegram messages** queued for stopped or sleeping agents: the probe asked with a negative offset, which tells Telegram to forget them. It now confirms nothing.
- A refused "That's me" had already let the person in, with no member row to remove them by. Every check now comes before the approval, on Telegram, Discord and Slack.
- Removing a member while their agent is archived now also clears their Discord/Slack approval, so restoring the agent does not let them back in.
- Removed Slack/Discord members no longer count as "known" (their knocks reached the owner). A person who joined someone else's agent under their own account can say "That's me" on their own agent.
- Switching from password mode to family accounts now carries the owner's Slack/Discord links, parked Discord/Slack bots, the manager's pending cards and the Telegram link to the new account.
- Downloading a sleeping agent leaves it an ordinary stopped one: asleep, it could wake here beside its copy.
- Deleting an agent records who chatted with its bot and says goodbye to them (a pasted bot had neither); deleting the left-behind copy of a moved agent no longer keeps its live bot token.
- A rebuild waiting its turn now checks again when its turn comes: it is skipped if the agent moved, was deleted or archived, or was stopped or put to sleep meanwhile. Delete and Archive call off a queued rebuild instead of waiting for it.
- Agent settings: every refusal now comes before the first change (a valid icon sent with an image you may not pin used to keep the icon and answer 403).
- **The manager's web reader** could be pointed at this machine or its network through an IPv4 address written as IPv6 (`[::ffff:7f00:1]`), a DNS answer that changed between check and fetch, or an endless page. Each address it dials is checked, and pages are cut at 1 MB while streaming.
- **The manager's cards**: a scheduled task's card shows its whole message (it showed 300 characters of up to 4000); a card's names come only from what the tool resolved, never from the model's own arguments; ids of `.` or `..` are refused; set_peers shows only the grants the server keeps; approving a member names who it admits; deleting a base image with images built on it is refused before a card; confirm and cancel notes quote the card's text.
- The manager cannot be set up on (or switched to) a local model, which its locked-down network cannot reach.
- The manager's door counts connection tunnels per agent and closes idle ones after ten minutes; old proposals are swept.
- A knock already pushed to the owner is not pushed again after one failed read.
- **The page**: the file editor cannot save over a file it failed to load, or into another agent after a quick switch; bulk Rebuild skips stopped and sleeping agents, as it says; the bot-token form shows once; the "may act" warning names the right agent; Clear peaks no longer reports an error after it worked; Share a copy shows a refusal as a message; "No Telegram" resets each time New agent opens; several tabs no longer show the previous agent's data after a quick switch; the Resources cap warning shows its colour; Move all says how many agents it left on the shared service; the classic look keeps a half-typed plan.
- Dead code removed from the page (the old Telegram panel's handlers) and from the server.

## [2.89.6] — 2026-09-27

### Added
- **Seven more click-through scenarios** in the release gate (`npm run test:ui`, now 18): reverting a snapshot (the refusal when the current files cannot be kept, then the revert), a refused download staying a message, moving to another machine (including the pinned-image question and the retry on the runner's default), moving to another Hatchabot, restoring a backup (a wrong typed name does nothing; no "restarting" for a stopped agent), draining a runner, and the manager's proposal cards (risk and author shown, its reason marked as its words, Confirm and Cancel). Each was proven to fail against a deliberately broken page.
- The shared-host test bed checks that, under rootless Docker, creating the first account from the machine itself without the setup code is refused.

## [2.89.5] — 2026-09-27

### Fixed (the walk-through's low-severity list)
- `hatchabot members` shows people linked on Discord or Slack as linked, and on which apps.
- Renaming an agent to a name another of your agents has is refused, as creating one is.
- `hatchabot list --all` no longer shows the machine's owner where other people's agents keep their files or their env var names.
- Deleting a runtime image tag checks every account's classes, not only yours.
- Refusals on image, backup, host, bot and key routes say they are for the machine's owner, instead of talking about host folders.
- Importing a template checks the name as creating an agent does (1–64 characters).
- `hatchabot memory <agent> <cap>` reports the cap the container really runs with.
- Event-triggered tasks: the setting says it applies right away only on a running agent, and records whether it did.
- Descriptions corrected: the manager's `list_sources`, the drain entry in the coverage ledger, the source-order note, and the use-case inventory (test file names, the click-through gate's coverage).

## [2.89.4] — 2026-09-27

### Fixed (the use-case walk-through's backlog)
- **An agent set to answer "in every server / channel it is in" now gets offered the rebuild** that makes it answer somewhere new: Re-check says when the places changed.
- The Discord/Slack set-up sheet offers only parked bots you can take (your own and shared ones).
- Renaming an agent keeps a pool bot's queued name in step, so an older name no longer comes back later.
- Assigning a class refuses a machine-login source for an agent on a runner, as every other path does.
- Settings counts an AI source as in use while a container still runs on it, as Delete does.
- The manager's "create an agent" says it is waiting for a bot token when the pool is empty, instead of waiting 150 s and calling it provisioning.
- Turning on family accounts gives the host owner a recovery code, shown once.
- Pinning an image says it applies at the next rebuild (it never did at a start).
- "Move all back to their own engine" skips agents whose image has no engine (they were rebuilt onto the service again).
- Removing a git data source removes its deploy key and ssh config from the agent's volume, so it can no longer pull or push.
- The icon home screen's Status → Tools no longer offers "Sort every group", which did nothing there; Rebuild all says it rebuilds running agents.
- Bulk actions' "Needs you" counts what the home screen counts; failed agents have their own section label.
- A new machine memory default updates what each agent is told its budget is.
- Download copy no longer replaces the app with an error page when the server refuses; it says why.
- A sleeping agent's owner is told to wake it, not start it; the Sleep button and "Sleep when idle" appear only where sleep can apply; Bulk "Put to sleep" counts the agents that may not sleep as skipped, not failed.

## [2.89.3] — 2026-09-27

### Fixed (the use-case walk-through, third batch — docs/audit-2026-09-27-use-cases.md)
- Approving a knock on a Discord- or Slack-only agent without naming the app answered "Not found"; the one app it has is used.
- Connecting a selection of agents to each other wiped their "may ask to act" grants.
- A setup-token source accepted an API key (every turn then failed); it is refused with the right pointer.
- A password change now cancels a pending reset link, and changing your own password is throttled like signing in.
- A day's usage point dipped each time the usage view was opened (it counted running agents only); a day's point only rises now.
- A member saw the owner's event details (an address, an error text) for agents shared with them; they see what happened, not the details.
- The group arrows could swap with an archived agent's group nobody sees.
- A memory checkpoint is a turn in flight (the idle sweep and an ask wait for it); the CLI reports a failed checkpoint instead of "requested".
- The manager can no longer be cloned or offered as a template; "Runs here again" after a move to another Hatchabot refuses when its bot went with it; a backup restore reports the real state after its restart.
- `hatchabot upgrade vX.Y.Z` pins the machine: the channel timer no longer undoes a rollback ten minutes later (`hatchabot upgrade stable` follows the channel again).
- Stopping the memory search service asks first; opening the console on a sleeping agent stops waiting with the reason when the wake is refused.
- The Discord/Slack/Telegram card shows the real file limit (the machine's setting, the agent's own, the app's cap) and says Detach; the Slack group-chat toast says channel; the manager's source-switch and snapshot-restore cards say what really happens; the send-to-someone refusal names the right sign-in mode.

## [2.89.2] — 2026-09-27

### Fixed (the use-case walk-through, second batch)
- **Change bot on your own (hand-made) Telegram bot deleted its token.** It is parked in the pool first now, as Detach does; the swap also writes the new row in one step.
- **Anyone leasing a shared house bot could read its token** under the agent's Telegram tab, and keep it after the bot moved on. Only the machine's owner sees a house bot's token now.
- **An archived agent kept an AI source from ever being deleted** (its last-applied source counted as "in use" though it is never rebuilt).
- **The manager's "set model" only recorded the model**; it applies it live now, as the app does.
- **Rootless Docker:** the first account's setup code is asked for openly on the sign-up form (the page used to say it was needed only from another machine), the refusal and the installer say how to get it; proxied people get their own sign-in throttle again (one agent's misses no longer lock everyone out); and Hatchabot refuses to start with sign-in off, since agents reach it as if they were on the machine.
- **`hatchabot rebuild <agent> --wait`** said "RUNNING" before the rebuild had begun; it waits to see the rebuild start first.
- **A saved setting could be undone at the next restart** when `.env` also had a commented example of it: the app now writes the line that is in force.
- **Editing a paused scheduled task switched it back on**; it stays paused.
- **Rebuild all started every stopped and sleeping agent**; it rebuilds running ones, as the CLI does.
- The agent's new "Files it may send" select shared its element id with the Files tab.

## [2.89.1] — 2026-09-27

### Fixed (the use-case walk-through, first batch)
- **Changing a Discord or Slack bot destroyed the old bot's token and cut the agent off the new one.** Both tokens lived under one key; the new token overwrote the old, the old bot was parked holding the new token, and parking then deleted the key the agent's new row pointed at. The swapped-in bot now gets its own key. (Introduced in v2.88.1's reordering; a round-trip swap test now covers it.)
- **A password reset link sent over Telegram or Discord could carry a stranger's address.** With no public URL configured, the link was built from the request's Host header on an unauthenticated route. It never is now: without a known address the message gives the path to open on the usual address.
- **Revert could overwrite a large MEMORY.md with no way back.** The "this is undoable" safety snapshot fails for a file past 256 KB, and the restore went ahead anyway. It refuses now, and nothing changes.
- **Three buttons ran someone else's function.** Two top-level functions of the same name in the page meant Discord and Slack *Add to pool* ran Telegram's, *Copy invitation* on a pending account copied an agent's invite link, and a master's *Proposals* dialog never loaded. Renamed, and the page check now refuses a function declared twice.
- Moving a pinned agent to another machine no longer runs over (and clears) the busy flag of a rebuild or move already under way.

## [2.89.0] — 2026-09-27

### Added
- **Defaults for this machine, in the app.** Settings → Hosts has a *Defaults for this machine* box for the knobs an owner tunes because of what their agents do: when idle agents go to sleep, the memory each agent gets by default, the memory search service's memory, and the biggest file an agent may send on Telegram, Discord and Slack. Each is saved to this machine's `.env` (so an operator can still edit the file) and applies at once, without a rebuild: file limits are set live on every agent on that app, a new memory default on every agent that uses it, the search service restarts with its new size, the sleep timer is read by the next sweep. Install-level settings (ports, data folder, secrets, managed mode) stay in `.env` only.
- **An agent's own sleep and file policy.** Its Advanced tab has *Sleep when idle* (as the machine does / never) and *Files it may send* (as the machine does, or 5–100 MB; each app still caps it at its own limit). Both apply at once.

## [2.88.5] — 2026-09-27

### Fixed
- **A file over 5 MB was dropped from an agent's reply, in silence, on Slack and Discord.** OpenClaw caps outbound media at 5 MB on every app; a 5.2 MB PDF went missing (Recipe Box, the first real Slack trial). The seed now sets each app's own ceiling: Telegram 50 MB, Discord 10 MB (a server without boosts), Slack 100 MB. The agent's Telegram, Discord and Slack tabs say the limit. An existing agent gets it at its next rebuild.
- **Slack's "every channel it is in" group mode was offered and then refused.** The sheet listed it, the server rejected it; the seed had supported it all along.

### Changed
- **Connecting Slack is shorter.** *Open Slack with the manifest* carries the manifest in the link, so the app is filled in and you press Create (Copy app manifest stays as a fallback); one box takes both tokens in one paste, in any order, and says which one is still missing. The steps went from six to four.

## [2.88.4] — 2026-09-27

### Fixed
- **`hatchabot upgrade` on a Mac said "another upgrade is running" and did nothing.** The lock added in v2.87.0 used `flock`, which macOS does not have. The lock is a directory now (atomic everywhere; a leftover older than an hour is ignored). A Mac already on v2.87.0–v2.88.3 needs this script once by hand: `curl -fsSL https://raw.githubusercontent.com/hatchabot/hatchabot/main/scripts/upgrade.sh -o /tmp/u.sh && HATCHABOT_UPGRADE_COPY=/tmp/u.sh HATCHABOT_UPGRADE_DIR=$HOME/hatchabot bash /tmp/u.sh latest`.

### Changed
- **Usage is the owner's own agents everywhere.** The Status → Usage rollup and the periods view counted an agent shared with you as yours; per-agent usage never did. One rule now: an agent's usage is its owner's.
- The management agent's restart after an upgrade holds the busy flag, so the boot reconcile cannot mark it stopped in the gap.

## [2.88.3] — 2026-09-27

### Changed
- **A download says what it leaves behind.** A Discord or Slack bot and the people linked there do not travel in a `.hatchabot` file (the bot's token is this machine's pool); the CLI now asks before the export and notes it after, and the API says it in a header. The app's confirmation already did.
- **The embedded console has a timeout** on the gateway (60 s, `HATCHABOT_CONSOLE_TIMEOUT_MS`), and forwards a parsed body with its own length rather than the browser's declared one.
- **`uninstall.sh --purge` deletes only this install's runtime images** — the ones its agents and classes name plus the default tag — and never one that another container on the machine still uses (a production checkout beside a test one used to lose its images).

## [2.88.2] — 2026-09-27

### Added
- **Tests for the paths the 30th audit found untested:** the memory service's boot auto-start (an untouched service starts when the image has no engine; a Stop is final at boot too), `scripts/upgrade.sh` against a throwaway git origin (a failed install rolls back with its dependencies; a leftover `node_modules.prev` no longer blocks the next run; a second upgrade at once is refused), and `scripts/uninstall.sh` in a sandbox (`--purge` refuses when the database cannot be read; a plain uninstall keeps the user's CLI token and channel pin).

## [2.88.1] — 2026-09-27

### Changed
- **A guest tenant's memory search is not throttled as one agent.** Its key stands for its whole fleet, so at the door it gets `EMBED_GUEST_FACTOR` (8) times an agent's per-minute bucket and in-flight slots.
- **The management agent's health is probed through its doorman** under rootless Docker and Docker Desktop, instead of running `openclaw health` inside its container every two minutes.
- **At a memory wall, an agent goes before the control plane.** The control plane's unit and a tenant's rootless Docker daemon carry `OOMScoreAdjust=-500`; the shared-host doc says how the slice is sized.
- **Changing an agent's Discord or Slack bot is atomic.** The new row is written first in one transaction, under the busy flag; a spare bot taken by another agent meanwhile is refused with nothing moved. The old order parked the bot before the write.

## [2.88.0] — 2026-09-27

### Changed
- **A deploy no longer pauses memory search.** The memory service's door used to be torn down and recreated on every start of the control plane, so every deploy cost every agent its memory search for the seconds the new door took. A running door whose configuration is unchanged is kept; one whose bind, port, limits, keys, image, script or user changed is replaced.
- **The doorman announces itself to the door.** Its first bytes on every connection are `HBDM <key>`, a key minted per build that lives in the doorman's environment and in Hatchabot's store, never on the manager's volume. Where a peer's address proves nothing — the door on loopback, or a rootless Docker daemon where every container arrives as 127.0.0.1 — the preamble does. A manager's key alone, leaked from its volume, no longer opens the door from another container. Managers built before this release keep working (their doorman is judged by its address, as before) and get the key at their next rebuild.

## [2.87.3] — 2026-09-27

### Added
- **Click-through tests of the real app** (`npm run test:ui`, scripts/ui-clickthrough.mjs): headless Chrome opens web/index.html on the stubbed fleet and does what a person does — the home screen and header, View by, dragging an icon into another group (with the new-group strip offered), the group arrows and their boundary toast, the bulk bolt pre-ticking its group, Wake and Sleep on the sheet, editing a scheduled task, the rebuild confirmation, and the Status, Settings and New doors — asserting what the page shows and what it asks the server for. A release gate from here on; three of last week's five UI reports were in paths no test touched.

## [2.87.2] — 2026-09-27

### Changed
- **One name each (Chris, 2026-09-27).** What wants something from you is **Needs you** everywhere (the filter, the section under the hub, the status view, the manager's notes; it was also "Needs attention" and "Waiting for you"). Taking a bot or an app off an agent is **Detach** (was "Take … off"). Sending an agent to a different Hatchabot server is **Move to another Hatchabot** in the app (was "Move to another cluster" / "Rehost"); the CLI verb `rehost` and the API are unchanged. No behaviour changes.

## [2.87.1] — 2026-09-27

### Fixed
- **Sharing listed the same person once per agent.** "Already uses another of your agents" showed the same person three times: before account links, every approval minted its own member id, so one Telegram identity sat under several ids. People who share an identity on any channel are one entry now, and one who is already on the agent under any of those ids is not offered.

## [2.87.0] — 2026-09-27

### Fixed (the 30th audit, docs/audit-2026-09-27.md)
- **A sleeping agent could not see messages behind its bedtime mark.** The wake poll asked Telegram for one update, which is always the oldest waiting one; newer messages behind it never woke the agent until Telegram expired it a day later. The poll reads a page and wakes on anything newer.
- **Wakes respect "moved away" and "busy"; a rebuild ends a sleep.** A sleeper moved to another machine is no longer polled and started here (two gateways on one bot); a sleeper mid-move is not started under the export; an agent rebuilt while asleep no longer shows ASLEEP and gets put back to sleep minutes later. One wake at a time per agent; a start that fails three times in a row gives up with a reason on the trail; a refused bot token is said once; a consult wakes a sleeping peer; the management agent never sleeps.
- **Deleting or unsharing an AI source now respects what a container still runs.** A switch without `--now` left the old source's token in the container and the source could be deleted under it; a source another account stopped sharing was still materialised at a later rebuild. Both refused now, with the reason.
- **The memory service: a Stop is final.** A restart (the memory guard's, or the owner's) and any owner's rebuild landing after a Stop used to bring the service back. Two failed rebuilds in a row no longer lock the running container out of memory search.
- **Rootless Docker: the daemon probe is not cached when it fails**, usage stats follow the install's prefix, and agent containers — loopback peers under rootless — no longer pass as "this machine" (the first-account bootstrap needs the setup code; forwarded-for is not trusted). `HATCHABOT_CONTAINERS_ON_LOOPBACK=1` says so explicitly.
- **Two claim windows on one agent no longer shut each other**: the owner's first contact and an invitee's each have their own window, and the door closes when the last one does. "That's me" refuses an id that is another owner's member or another account's link.
- **Scripts:** the candidate gate could not pass since v2.60.4 (an unbound variable); `shared-host-test.sh --vm` no longer deletes the VM it reused; `install-service.sh` no longer dies of SIGPIPE at its last line (`| head -N` is banned everywhere); unattended installs take the recommended sign-in instead of eating the caller's next line; `uninstall.sh` keeps the user's CLI token and channel pin unless `--purge`, and refuses `--purge` when it cannot read the database; upgrades take a lock and an interrupted one no longer blocks the next.

### Changed
- The hub's numbers row is deleted for good (the flag with it).

## [2.86.2] — 2026-09-27

### Changed
- **Header buttons are symbols only.** Status, Bulk actions, Settings and New are square tiles with just their icon; the tooltip (and the screen-reader name) still says which is which.

## [2.86.1] — 2026-09-27

### Fixed
- **"Your model provider needs a new login" from an agent that switched to a setup token.** Before setup tokens a subscription agent ran its turns through the Claude Code CLI, and OpenClaw pinned that runtime on each of its conversations. The pin outlived the switch: the rebuild wrote the token profile, but the conversations kept asking for the CLI, which no longer had a login (Gift Ideas and three others on the Spark, silent since 2026-09-11; noticed at a wake). Now a rebuild, a start, a wake and every boot clear any pin to a runtime the agent's settings no longer name, and the event trail says so.

## [2.86.0] — 2026-09-26

### Changed
- **The hub is gone.** The Hatchabot agent is the first tile of the Default group, fixed in place, and Status, Bulk actions, Settings and New are buttons in the header beside your account. A fresh install without a manager still gets the set-up box.

## [2.85.0] — 2026-09-26

### Changed
- **The hub's numbers row is gone.** Awake, tokens per hour, memory, last backup and spare bots were never acted on from the hub; all of them live under Status (Health, Usage, Resources) and Settings → Telegram, and what needs you shows below the hub and under View by → Needs you. The hub is the Hatchabot agent and the four buttons.

## [2.84.3] — 2026-09-26

### Changed
- **The dashboard's pills stack two per column**, with more columns as more of them appear.

## [2.84.2] — 2026-09-26

### Fixed
- **A woken agent went back to sleep after the next restart.** The grace after a wake and the bedtime mark lived in the server's memory; a deploy forgot them, and the next sweep put agents that had just been woken (Calendar Helper, Weekend Plans) straight back. Both are in the database now, and a wake restarts the whole idle period rather than a half-hour grace.

## [2.84.1] — 2026-09-26

### Changed
- **The dashboard's pills are stacked**, one per line beside the Hatchabot agent, rather than in a row.

## [2.84.0] — 2026-09-26

### Changed
- **A more compact dashboard.** The numbers (awake, tokens per hour, spare bots, and the ones that appear when something needs you) are a row of small pills beside the Hatchabot agent, each still a door to its screen; Status, Bulk actions and Settings are ordinary buttons right-justified beside New. On a phone the pills wrap and the buttons keep their icons.

## [2.83.4] — 2026-09-26

### Added
- **Wake and Sleep buttons on an agent.** A sleeping agent's sheet (and its classic card) shows 💤 Wake where Start would be; a running agent gets 💤 Sleep beside Stop, offered only for Telegram and web agents since Discord and Slack ones cannot sleep.

## [2.83.3] — 2026-09-26

No changes: the release before the buttons landed.

## [2.83.2] — 2026-09-26

### Changed
- **A sleeping agent notices a Telegram message within 20 seconds** (was a minute); with the gateway's start, the first reply after a sleep takes about a minute.

## [2.83.1] — 2026-09-26

### Fixed
- **A sleeper was woken by the message it had already handled.** The gateway confirms a Telegram update only on its next poll, so the last message it answered was still "waiting" once the container stopped: an agent slept, woke two seconds later "for a waiting message", and slept again (the Spark, 2026-09-26). The update waiting at bedtime is remembered and only a newer one counts as mail; a woken agent is left alone by the idle rule for half an hour so it can fetch and answer.
- **Opening a sleeping agent's console said "The agent's gateway did not answer."** The console now wakes it first and shows "Waking it up — about a minute…" until the gateway answers; the server's own wait went from 45 s to two minutes for a loaded box.

### Added
- **Bulk actions: Wake and Put to sleep**, with an "Asleep" filter chip; the "Stopped" chip no longer counts sleepers.

## [2.83.0] — 2026-09-26

### Changed
- **The CLI asks before it destroys.** `kick`, `deny`, `unarchive`, `revert`, `env rm`, `folders rm` and `image rm` ask y/N, the way the app does; `--yes` (or `-y`, `-f`, `--force`) skips the question for scripts. `delete` and `archive` keep asking for the typed name.
- **One rule for switching an agent's AI source.** The switch is recorded and applies at the agent's next rebuild on every surface: the app asks whether to rebuild now, the CLI has `hatchabot ai <agent> <source> --now`, and the chat's `set_source` says so and can call `rebuild_agent`. Before, the chat rebuilt at once, the CLI waited, and the app asked.

### Added
- **Managed mode** for a hosted Hatchabot: `HATCHABOT_MANAGED_BY` (and `HATCHABOT_SUPPORT_URL`) put "Run by … · Get help" under Settings → You and drop the HTTPS and backup setup steps and the OpenClaw upgrade nudges, which are the provider's chores; `HATCHABOT_NOTICE` shows a banner to everyone (a maintenance window). `/v1/config` carries all three.

## [2.82.0] — 2026-09-26

### Added
- **Idle agents sleep.** With `HATCHABOT_HIBERNATE_AFTER` set (`90m`, `6h`, `2d`), an agent quiet that long is stopped with its volume kept and shows 💤 *Asleep*; a Telegram message waiting for it (Telegram queues updates for a day; Hatchabot notices with a `getUpdates` that confirms nothing), its owner opening its console, or `hatchabot ask` wakes it in a few seconds. Never put to sleep: agents on Discord or Slack (nothing queues their messages), agents with their own scheduled tasks, busy agents, and agents set to stay awake (`hibernate: "never"`). By hand: `hatchabot hibernate|wake <agent>`. An OpenClaw gateway holds about 1.2 GiB whether it talks or not, so on a shared host this is the lever on tenants per machine (the cloud's S7).

## [2.81.4] — 2026-09-26

### Fixed
- **The lightning bolt on a group did nothing.** The per-section bulk action looked the section's agents up by a key that is empty under the default Groups view, and threw before the dialog opened. It uses the section's real key now, and the section's chip is no longer listed twice.

## [2.81.3] — 2026-09-26

### Fixed
- **A group's up/down arrow says when it cannot move.** The first named group cannot go above the agents that have no group (they always come first), and the last cannot go lower; the click changed nothing and said nothing, which looked like the arrows were broken. The route now reports whether the group moved, and the app says "already the top group" or "already the last group".

## [2.81.2] — 2026-09-26

### Fixed
- **`hbt tasks` marks OpenClaw's own jobs.** The listing showed the weekly "Skill collection review" like any task, and "no scheduled tasks" never appeared once an agent ran 2026.9 (the app already labels them "built into OpenClaw"). The listing says so now, and the autonomous-agent regression counts only the agent's own tasks after `tasks rm` — the one check that failed in today's clean-install run of stable.

## [2.81.1] — 2026-09-26

### Fixed
- **Editing a scheduled task looked like it did nothing.** Edit loads the task into the form under the list; with a dozen tasks the form was off-screen. The form now scrolls into view with the task's name focused, and a toast says where it went.

## [2.81.0] — 2026-09-26

### Added
- **One memory search service per host: guest keys.** The tenant that runs the service mints a named key for a neighbour (`hbt embedder guest-add <name>`, shown once with the three `.env` lines the neighbour sets: `HATCHABOT_EMBED_URL`, `HATCHABOT_EMBED_KEY`, `HATCHABOT_EMBED_MODEL`); the neighbour's Hatchabot then starts no engine of its own and its agents use that door, each guest with its own key, rate limit and log line. `guests` lists them, `guest-rm` stops a key at once. Machine owner only. `scripts/shared-host-test.sh --shared-embedder` builds it; docs/shared-host.md explains it. This is the cloud's S0b: about 500 MiB resident and a 2 GiB cap less per tenant.

## [2.80.9] — 2026-09-25

### Fixed
- **The orphan-doorman fix of v2.80.8 looked in the wrong place.** The doorman's own network is internal, so Docker binds its console port only when the doorman joins the bridge — the "port is already allocated" clash surfaces at that step, not at `run`, and v2.80.8 only watched `run`. Both steps are watched now; the Pro's Hatchabot agent still failed after v2.80.8.

## [2.80.8] — 2026-09-25

### Fixed
- **A reinstall beside a previous install's leftovers comes up on its own.** The uninstall knew only the agents' containers, so a doorman kept its console port and the memory search service's engine kept running with the old install's key; on a MacBook the new Hatchabot agent failed with "Could not connect the management agent's doorman to this machine" (port already allocated) and every agent's memory index got 401s. Now: the uninstall removes this install's doormen and memory search containers (and, with `--purge`, their networks); the provider removes an orphan doorman of its own prefix that holds the port it needs and retries; the engine container carries a hash of its key and is replaced when the key changed; and the service is started again at every boot, which is what applies that. A reinstall on a box that kept an older runtime image fetches this release's default, the way an upgrade does; a promoted newer image stays.

## [2.80.7] — 2026-09-25

### Changed
- **The memory search service comes up with Hatchabot.** On a machine whose runtime image has no engine of its own (every image since 2026.9.6) the service is needed by every agent, so an untouched service now starts fifteen seconds after boot instead of waiting for a rebuild to trip over it. A service the owner stopped stays stopped; an external server needs no start.

## [2.80.6] — 2026-09-25

### Fixed
- **`hbt channels`, `follow-latest.sh` and `follow-channel.sh` died silently** the same way the installer had (v2.79.2): the release-tag listing ran through `| head -1`, which closes the pipe after one line, and under `pipefail` the script exited 141 with no output. Every `| head -1` in the shell scripts is `sed -n 1p` now, and the guard test covers all of them.

## [2.80.5] — 2026-09-25

### Fixed
- **The memory search service starts on Docker Desktop.** Its door was published on the docker bridge's address, which on a Mac lives inside Docker's VM, so a rebuild died with "embed door failed: … listen tcp4 172.17.0.1:8093: bind: can't assign requested address". Docker Desktop is now recognised like rootless Docker: the door and the management agent's door bind loopback, agents reach the machine as `host.docker.internal`, and health is probed on each agent's published port instead of a container address the Mac cannot reach. `HATCHABOT_DOCKER_DESKTOP=1|0` overrides the probe.

## [2.80.4] — 2026-09-25

### Fixed
- **"Rate-limited" no longer outlives the limit.** A source stayed marked rate-limited from its last refused call until some agent happened to call it again — a MacBook showed it 19 hours after its Claude plan had reset, with no calls in between. A refusal now counts as current only inside the limit's own window (five hours for a Claude plan, fifteen minutes for an API key); after that the source is shown as fine until a call says otherwise.

## [2.80.3] — 2026-09-25

### Changed
- **Every action that rebuilds a running agent asks first.** Connecting or removing Telegram, Discord or Slack, changing a bot, changing group chats, moving onto another image and the Rebuild button itself all rebuild the agent right away, and a rebuild stops whatever it is doing — Chris added Telegram to an agent that was mid-job. One question now, naming the action and the agent, and saying it is busy when it is; a stopped agent has nothing to interrupt and is not asked about. The Discord/Slack group-chat change said "applies on the next Rebuild" while rebuilding at once; it says so now.

## [2.80.2] — 2026-09-25

### Changed
- **Icons can be dragged in every view.** Dragging only worked under *Groups*; the other views (by machine, AI source, model, …) are computed bins, so an icon could not be dropped into another bin there — but it can still be carried to a new group, to Archived, or to the delete strip, and now is. Starting a new group from another view switches to *Groups*, where the group appears and its name is asked for in place.

## [2.80.1] — 2026-09-25

### Fixed
- **`hbt upgrade` brings the release's runtime image along.** It only ever updated the app, so a machine kept the image its install had first built — a MacBook on v2.80.0 was still running agents on OpenClaw 2026.7.1-2, two releases after 2026.9.6 became the version every install gets, with nothing saying so. After the restart, when the machine's `:latest` image carries a different OpenClaw than the release's default, the upgrade pulls the published image (or builds it) and makes it the fleet default; agents move to it on their next rebuild. A failed pull is a line of advice, never a failed upgrade; `HATCHABOT_UPGRADE_IMAGE=0` skips it.

## [2.80.0] — 2026-09-25

### Changed
- **Dragging an icon scrolls the page.** The home screen's drag is its own pointer gesture, so the browser never scrolled for it: an icon could not be carried past the edge of the screen. Near the top or bottom edge the page now scrolls, faster the closer to the edge, and the drop target follows the page under a still pointer.
- **The new-group strip is always there.** It appeared only during a drag, at the bottom of the page, so people did not know the gesture existed. At rest it is a quiet dashed line under the groups ("Drag an icon here to start a new group"); during a drag the new-group and delete strips dock to the bottom of the screen, reachable from anywhere in a long list.

## [2.79.7] — 2026-09-25

### Changed
- **Shared-host bed: an 8 GiB wall per tenant, no soft line.** `MemoryHigh` throttled a tenant whose processes held more than it into uninterruptible sleep; the bed and docs/shared-host.md now set only `MemoryMax=8G` (Chris: the 3 GiB line was too tight) with the product's 3 GiB cap per agent inside it. The bed's scratch files live in the tenant's home, not the shared /tmp, where the second tenant could not overwrite the first's. Run 11 on v2.79.6: both tenants' agents and Hatchabot agents answer through their doors under rootless Docker; every isolation check passes.

## [2.79.6] — 2026-09-25

### Fixed
- **Agents find the memory search door under rootless Docker.** The door is published on loopback there and agents are pointed at it as `host.docker.internal`, a name only the doorman container had been given; every agent's memory index failed with "getaddrinfo ENOTFOUND host.docker.internal". Agent containers get the alias now (`host-gateway` on root Docker, `10.0.2.2` under rootless). The shared-host bed keeps the product's 3 GiB agent cap and gives a tenant's slice 7/8 GiB: measured, the Hatchabot agent peaks at 1.45 GiB on one question, and a slice ceiling below what its processes hold throttled the tenant into uninterruptible sleep. docs/shared-host.md carries the numbers.

## [2.79.5] — 2026-09-25

### Fixed
- **A clear word when the agents network cannot be made.** Under rootless Docker, keeping agents apart on the network needs the `br_netfilter` kernel module, which only root can load; the failure now says so and gives the two commands, instead of "Could not create the agents network." docs/shared-host.md and the shared-host bed load it in host prep, and the bed gives agents 2 GiB: a 2026.9 gateway idles near 700 MiB, and under a 1 GiB cap the Hatchabot agent hit its ceiling 204 times and restarted after every question.

## [2.79.4] — 2026-09-25

### Fixed
- **Agents build under rootless Docker.** The workspace seed was bind-mounted from the owner's private temp directory into a one-shot that runs as `node`; under rootless that user is a subordinate id on the host and the seed died with "bash: /seed/seed.sh: Permission denied". A rootless daemon now gets the seed the way a remote daemon does — streamed in as a tar over stdin. Found by the shared-host bed.

## [2.79.3] — 2026-09-25

### Fixed
- **The memory search service under rootless Docker.** Its two containers run as the machine owner's uid so they can read the owner's 0600 key files; under rootless Docker that number inside the container is a subordinate id, and llama-server died on "failed to open file /keys/server-key" in a restart loop. Under rootless the owner *is* the container's root, so the service containers run as uid 0 there — unprivileged on the host, and able to read the files. Found by the shared-host bed.

## [2.79.2] — 2026-09-25

### Fixed
- **Re-running the installer, or `hbt upgrade latest`, could die silently at "4/4".** Both list the release tags through `… | head -1`; head closes the pipe after one line, `git tag` is killed writing the other few hundred, and under `pipefail` the script exits 141 without a word — a tenant of the shared-host bed stayed on the old release with no error. The tag is read with `sed -n 1p` now, and a guard test keeps early-closing pipes out of both scripts.

## [2.79.1] — 2026-09-25

### Fixed
- **A fresh install could not create its first agent.** Since 2026.9.6 became the default (v2.76.0) every image is engine-free and relies on the machine's memory search service, and the 27th-audit rule that no agent starts that service on someone's behalf left a new install's first agent dead with "the memory search service is not turned on (Settings → Hosts)". Found by the shared-host bed's two fresh tenants. The machine owner's own agent now turns an untouched service on (`embed.auto_started` in its Setup log); a service the owner stopped stays stopped for everyone, and the refusal says so.

## [2.79.0] — 2026-09-25

### Added
- **Hatchabot under rootless Docker** — one tenant of a shared host (Hatchabot Cloud's S0). A rootless daemon keeps its containers in the user's own network namespace: this machine cannot reach a container's address, and `host.docker.internal:host-gateway` points into that namespace where nothing of Hatchabot's listens (measured in an LXD VM). Hatchabot now detects a rootless daemon and probes agents on their published loopback ports, points every doorman at `10.0.2.2` (slirp4netns's host address, with host loopback on), binds the management agent's door and the memory-search door on loopback, and tells peered agents the right address and port. `hatchabot doctor` says when Docker is rootless. `HATCHABOT_HOST_ALIAS_IP` and `HATCHABOT_DOCKER_ROOTLESS` override the probe. docs/shared-host.md is the recipe; `scripts/shared-host-test.sh` builds two tenants in a throwaway VM, talks to an agent and the Hatchabot agent in each, and proves neither tenant's shell nor containers can reach the other's ports while the router and root can.
- **Unattended install.** `HATCHABOT_YES=1` answers the installer's offers; `HATCHABOT_SETUP_SIGNIN`, `HATCHABOT_SETUP_PASSWORD`, `HATCHABOT_SETUP_PORT` and `HATCHABOT_SETUP_ENV` answer setup-host.sh. An install on a port other than 8080 records it for the CLI, so `hbt` needs no `--url`.

## [2.78.0] — 2026-09-25

### Added
- **Every end-user use case, enumerated and checked.** `docs/use-cases.md` lists 175 use cases across setup, accounts, creating and shaping agents, AI sources, chat apps, memory, tasks, operations, the home screen, backups, runners, the Hatchabot agent and security, each with the surfaces it lives on and the test that exercises it; `scripts/use-case-coverage.mjs --check` keeps the coverage column honest. 26 routes had no test at all (tailnet, runner key, image copy, embedder stop/restart, derived-image rebuild and log, pool re-check, parked Slack apps, group readiness, the inspector, peers, account unlinks, in-app Send, inbox dismiss, agent QR, anyone-can-knock): `test/routeGaps2.test.ts` covers each one's authorisation edge and happy path.
- **Every recorded event has plain words in the Setup log.** 115 of 163 event names (moves, migrations, restores, reconciliation, members, connections, tasks…) showed as raw names; all are labelled, and a drift guard fails when a new one is recorded without a label.
- **Unattended host setup.** `scripts/setup-host.sh` takes its answers from `HATCHABOT_SETUP_SIGNIN`, `HATCHABOT_SETUP_PASSWORD`, `HATCHABOT_SETUP_PORT` and `HATCHABOT_SETUP_ENV`, for tenant installs on a shared host.

### Fixed
- **No published runtime image since v2.76.0.** The image workflow built OpenClaw 2026.9.6 with the Slack/Discord plugins pinned at 2026.7.1 (not published for DuckDuckGo; Discord could not import the newer plugin SDK), so `ghcr.io/hatchabot/runtime:v2.76.0`–`v2.77.2` never appeared and fresh installs built locally. The Dockerfile pin follows OpenClaw's line, the workflow resolves the plugin version from npm like the local build script, and a drift guard ties the two pins together.
- **Stale wording the review found.** features.md (the sheet's tabs, eleven machine-settings tabs, where the search and media keys, members and the memory cap live, distillation is built, Health is under Status, Telegram is optional, adopt's flags, rebuild concurrency), README (fleet organising, the removed management bot and its variables), channel-parity (Slack is public); the web's "Messaging tab", "3 at a time"/"two at a time" and "legacy management bot"; the Discord removal prompt now says the goodbye goes out and the agent restarts, like Slack's; `approve`/`deny --kind` in the CLI usage; the chat's `archive_agent`/`remove_channel` say what happens to a Discord or Slack app. The behavioural inconsistencies (CLI confirmations, three apply defaults for a source switch, naming) are listed in docs/use-cases.md for a decision.

## [2.77.2] — 2026-09-25

### Fixed
- **The shared memory search service refused long chunks.** Its physical batch was 512 tokens, so an agent whose memory held a 546-token chunk got "input is too large to process" and its index never built (the manager, 2026-09-25). The batch now matches the context (2048). Applies when the service is restarted (Settings → Hosts, or `hatchabot embedder restart`), which the deploy does.

## [2.77.1] — 2026-09-25

### Fixed
- **The Hatchabot agent's memory search on 2026.9.** The manager lives in a jailed network with no route to the shared memory search service's door, so on an engine-free image its memory index never built ("connect ENETUNREACH"). Its doorman now carries that door too, like its console. Applies at the manager's next rebuild.

## [2.77.0] — 2026-09-25

### Added
- **Drag an icon to start a group.** While dragging, a dashed "＋ New group — drop here" strip appears at the bottom of the home screen; dropping there makes the group and puts its name under your cursor. Every group name is renamed in place: double-click it or press ✏️, type, Enter (Escape puts it back). The rename carries the group's agents and its place in the order.
- **Clear peaks** on Status → Resources, for the whole view or one agent (× beside its peak): cap hits count from that moment and the peak becomes the highest reading seen since, with when you cleared it. The kernel's own counters only ever grow.

## [2.76.0] — 2026-09-25

### Changed
- **OpenClaw 2026.9.6 is the version every install gets** (the fleet here has run it for a day): the image build and the published runtime image default to it, on Node 24, and `stable` and `beta` point at this release. Agents follow it on their next rebuild; an agent pinned to an older image keeps it.
- **A Telegram group admits the people you admitted**, like a Discord server or a Slack channel: "one group" no longer opens that group to everyone in it, and a room with nobody admitted yet is written closed.
- **Pushes to your phone are capped at six an hour** per owner; the sixth says so, and anything more waits under "Waiting for you" in the app.
- **The manager can be on Discord.** Its bot may be attached under the Hatchabot agent's Discord tab; when the manager has no Telegram, pending knocks and confirmations reach you as a Discord DM from it instead.
- **OpenClaw's own tasks show as "built into OpenClaw"** on the Schedule tab (its weekly skill review, memory dreaming) with no Edit, Disable or Delete: the gateway refuses to change them, which the app used to report as "it may no longer exist" (Backtest Lab, 2026-09-25).
- `hatchabot create` and `adopt` no longer take `--bot-token` on the command line (it sat in shell history): the token is typed unseen at the prompt, or given as `HATCHABOT_BOT_TOKEN` for a script.

## [2.75.4] — 2026-09-25

### Fixed
- **The runtime's own hourly heartbeat is off on 2026.8+.** It ran as OpenClaw's unused default "main" agent against a legacy workspace and failed every hour on every 2026.9 agent ("Legacy workspace setup state requires migration"); working, it would have been a model call an hour per agent on the shared plan for nothing. Applies at each agent's next rebuild. Scheduled tasks are unaffected.

## [2.75.3] — 2026-09-25

### Changed
- An agent's pending knocks are answered from a half-minute cache: every open dashboard asked every running agent on each poll (a file read in the container each time). Approve and deny clear it, so the card changes at once.

## [2.75.2] — 2026-09-25

### Changed
- **Health probes no longer boot the OpenClaw CLI inside every container.** The reconcile loop asked each running agent `openclaw health` every two minutes (about a second of CPU per agent, per probe — a core of constant churn across a fifty-agent fleet, showing as a load of 7 on an idle machine). The probe is now one HTTP request to the gateway's own `/health` from this machine; the CLI stays as the fallback for a remote daemon or an unreachable container.

## [2.75.1] — 2026-09-25

### Changed
- **Slack is offered to everyone.** The Slack tab on every agent and Settings → Slack show without `?dev`, on the owner's call ahead of a real-app trial. Connecting one is the ten-minute walk in `docs/features.md`.

## [2.75.0] — 2026-09-25

Slack brought level with Telegram and Discord (`docs/channel-parity.md`), still waiting for one real-app trial before it is offered to everyone.

### Added
- **A Slack pool** (Settings → **Slack**): park an app's two tokens ahead of time, or by removing Slack from an agent (or deleting or archiving it — restore takes a kept app back). An agent's *Set up…* offers a parked app; **🔁 Change bot…** moves an agent onto one. The pane is drawn like Settings → Telegram and Discord.
- **A Slack tab on the agent** with the same card as the others: Re-check now lists the channels the app is in, Group chats gained "every channel it is in — people you admitted", Change bot, and the goodbye, moving and reused-app notes people on Telegram and Discord get (Slack DMs sent from this machine).
- CLI: `hatchabot slack add|remove <agent>`, `hatchabot slack apps`, `approve`/`deny --kind slack`. Management chat: `add_slack`, `list_slack_apps`.
- The Slack tab and pane appear where something Slack already exists, or with `?dev`; the trial steps are in `docs/features.md`.

### Changed
- Removing Slack from an agent parks the app instead of discarding its tokens.

## [2.74.0] — 2026-09-25

Telegram and Discord made equal wherever the platforms allow (`docs/channel-parity.md` is the ledger of what is equal and what stays different).

### Added
- **Discord bots are named for their agent**, like Telegram's: a pool bot on attach, any Discord bot on **🏷 Sync name** or when the agent is renamed. A rename Discord's hourly quota refuses is queued and applied later. The people on it are told.
- **One card for every app on the agent.** The Telegram tab and the Discord tab draw the same card: name, ↻ Re-check (Telegram's now covers BotFather's group settings), Sync name, linked-to-you, warnings, Open, **🔁 Change bot…** (Discord has a swap now), Remove…, people and knocks, Group chats (Discord gained "every server it is in — people you admitted"), and **Who can reach it** on both. Members and invites live under Sharing for every app.
- **Settings → Discord drawn like Settings → Telegram**: a status line, *Add a bot*, and the pool in the same groups (free / in use / shared / kept for an archived agent). Settings → Telegram gained ↻ Re-check on every spare, and everyone now sees their own and the shared bots there.
- **What Discord people are told**, as on Telegram: a goodbye when the app is removed, the agent archived or deleted; "moving to…" on a swap; "this bot is now X" to a reused pool bot's previous regulars. Archiving parks the Discord bot and keeps it for the agent; restore takes it back unless another agent took it.
- Known people are added on every app they are known on; an invitee's door reopens on every app; someone known on Discord who redeems an invite is admitted outright; a password-recovery link can travel by a Discord bot when no Telegram can carry it; **Settings → You** shows and unlinks your Discord identity.
- CLI: `hatchabot discord add|remove <agent>`, `hatchabot discord bots`, `approve`/`deny --kind discord`. Management chat: `add_discord` (from the pool), `list_discord_bots`.

### Changed
- The Telegram tab's group chats, "who can reach it", rich messages and Change bot moved onto the card; the token block stays below it.
- Setup-log lines for swaps, parking, farewells, forgotten approvals and knock settings.
- README no longer calls Discord "coming next".

## [2.73.0] — 2026-09-25

Security audit of Telegram and Discord (`docs/audit-2026-09-25.md`). Two majors, three mediums and seven lows fixed.

### Security
- **The owner's first message no longer means "whoever writes first".** A new Discord (or Slack) bot knows its owner from any agent they are already linked on; otherwise the owner's own first DM shows up as a request they approve with *That's me* — no first-message window on a bot a whole server can see. A brand-new Telegram bot keeps its window, but an id this machine already knows as somebody (a member anywhere, another account's link) or a regular of the recycled bot is never taken for the owner, and only a well-formed id is ever bound.
- **A Telegram bot cannot survive in an agent's settings after a swap or an archive → restore**: the whole accounts object is written, replaced, on every build. (Both this agent and the bot's next agent used to poll it.)
- **Removing a channel forgets everyone it had admitted** on the agent's volume — OpenClaw's own approval store outlived a detach, and the next Discord or Slack bot admitted the people the owner had dropped.
- **A room with nobody admitted is closed**, not open to everyone in it: the app refuses room mode until someone is linked, and the settings writer writes such a room closed.
- **A failed setup's text is redacted** before it becomes an event every member can read.
- Token checks (park a bot, add a bot, add a channel) share the login throttle. The machine owner's token reveal answers only for the house's bots and their own; the owner's reveal is logged. An imported file's bot token is checked with Telegram and must be the bot the file names. One agent per bot is enforced by the database (a race answers 409). A bot from the shared Discord pool goes back to the shared pool. A spare Telegram bot's token pasted by hand is refused with a pointer to the pool. A "bot already connected" refusal names only the caller's own agent.

## [2.72.3] — 2026-09-25

### Fixed
- **The first Discord attach on a 2026.9 agent failed its rebuild** (To Do Agent, after a source switch and a bot from the pool). The seed's check for an already-installed channel plugin piped a `cat` of a path glob into node; on a volume that had never had the plugin the glob matched nothing, `cat` failed, and under `pipefail` + `set -e` the seed ended on that line — before the install it was deciding about. A rebuild after a hand install passed, since the check then found a file, which is why it looked intermittent. The check is now one node process that always succeeds; a missing npm cache cannot end the seed on its own line either.
- **A failed seed now says which step failed.** The error read as "seed failed: Plugin llama-cpp is not associated with a tracked package install…" — the last thing an earlier, optional step had printed, not the cause. Each step names itself and the error leads with it (`seed failed at "openclaw plugins enable discord": …`), followed by the tail of stderr and of stdout, where OpenClaw puts many of its errors. Labels are the redacted log form: no token appears in one.
- The seed's npm retry floor was above its ceiling, so any npm call it made failed with "minTimeout is greater than maxTimeout" rather than a plain timeout.

## [2.72.2] — 2026-09-25

### Changed
- The dashboard's **Status** tile is a drawn pulse line in the healthy green instead of the knobs emoji, which rendered as a grey blur.
- The **spare bots** tile counts parked Discord bots too and wears both app badges; its tooltip says how many of each. With only Discord spares it opens Settings → Discord.

## [2.72.1] — 2026-09-25

### Changed
- Spare Discord bots have their own Settings tab, **Discord**, instead of a section under Telegram.

## [2.72.0] — 2026-09-25

### Added
- **A Discord bot pool.** Removing Discord from an agent, or deleting the agent, parks its bot under Settings → Discord with its name, servers and token, instead of discarding the token. Park one ahead by pasting its token (checked with Discord; the machine owner can share it with everyone), re-check it, or delete it. An agent's Set up… offers a parked bot before asking for a token, so moving a bot between agents is Remove on one and pick it on the other. Tokens are never returned by the API.

## [2.71.2] — 2026-09-25

### Changed
- Time markers under the usage charts (Status → Usage and each AI source's chart): labelled ticks every 15 minutes over an hour, every 6 hours over a day, each midnight over a week, in your local time.

## [2.71.1] — 2026-09-25

### Fixed
- Status → Usage's Day view counts requests from the hourly records (a week of history), not the five-minute slots that only began filling in v2.70.0 and would have undercounted a day until they had one.

## [2.71.0] — 2026-09-25

### Changed
- **Discord (and Slack) rest behind the same door as Telegram.** Once anyone is admitted, strangers who DM the bot are dropped in silence instead of getting a pairing code; the door opens to pairing only while nobody is admitted, while an invite or first-message window is open, or when the owner turns on "anyone can knock" — which now applies to every app the agent is on, and closes again on every app.
- **Status → Usage is by period, and instant.** Hour, Day and Week: tokens and requests per agent in that window, two charts of the same (5-minute, hourly, 2-hour buckets), the billing split and an API cost estimate for that window — all from the samples Hatchabot takes every ten minutes, so it opens at once instead of reading every container. The lifetime ranking and the "~tokens/hr" lifetime average are gone: they read as live use when the use was days ago. The 30-day daily trend stays below, and its daily point is now written by the sampler rather than only when the view was opened.

## [2.70.0] — 2026-09-25

### Added
- **Usage chart periods.** The requests chart under each AI source (Settings → AI) has Week, Day and Hour: a week in two-hour bars, a day in hourly bars, the last hour in five-minute bars. Calls are now also counted in five-minute slots for the last day; the choice is remembered per browser.

## [2.69.0] — 2026-09-25

### Fixed
- **Knocks and first messages work again on OpenClaw 2026.9.** That line keeps pairing requests and approvals in its state database; the credentials files Hatchabot read and edited are absent there, so a person who messaged a 2026.9 agent's bot got a pairing code and nothing else: no knock card, and the owner's own first message on a freshly connected Discord was never claimed (Recipe Box). Listing, turning away, admitting a known person and removing a member now use the database when the files are gone, so a removed member is really gone there too. The candidate gate checks the pairing store the same way.

## [2.68.1] — 2026-09-24

### Fixed
- The Hatchabot agent's dashboard tile sat a few pixels below the others (a generic tile rule won a tie); it now shares the row's top line and label baseline, on a phone too.

## [2.68.0] — 2026-09-24

### Fixed
- **A bot moved to another agent no longer keeps answering from the old one.** Removing Telegram from an agent rebuilt it, but the bot's account stayed in its OpenClaw config on the volume, so once the bot was attached elsewhere both containers polled it and fought over its messages (Router Helper → Backtest Lab). A build without a bot now turns Telegram off and empties its accounts, the same convergent removal Slack and Discord already had.
- The Setup log no longer fills with "chat access policy applied" from the sweep that re-checks it every few minutes; only a change or a failure is recorded.

### Changed
- **The dashboard is one row of equal tiles.** The Hatchabot agent's own tile is the same size as the others and comes first, then the numbers, then the actions; left-justified, wrapping onto as many lines as the width needs, no dividing line, nothing dropped. New is always last and at the right, on a phone too.

## [2.67.0] — 2026-09-24

### Added
- **Clear an agent from Needs you.** 🔕 on a Needs-you section's header clears everyone in it; 🔕 Clear from Needs you on an agent's sheet clears that one. A cleared agent sits under **Cleared** instead of nagging, and comes back by itself when something new happens to it (a new restart, a new reason to rebuild, a failure); Show again brings it back by hand. Remembered on the server, so every device agrees. Knocking and To read still clear by answering.

## [2.66.0] — 2026-09-24

### Added
- **Discord, out of preview.** An agent's **Discord** tab is offered to everyone: Set up… (three steps: make the bot, turn on Message Content Intent, paste the token — checked with Discord before saving), then the connected card shows the servers the bot is in, Add to a server, Open in Discord, **People on Discord** (who is linked there, and anyone knocking, with Let them in / That's me / Not now on the card), Group chats with the bot's servers as a picker, and **↻ Re-check**, which asks Discord again from the stored token so "not in any server yet" and "intent is off" clear once fixed. Slack stays behind `?dev` until it has been tried against a real app.
- `POST /v1/agents/:id/channels/:kind/recheck`; the channels list carries `servers`, `people` and `checkedAt`; Setup-log lines for connects, removals, re-checks and group-chat changes.

## [2.65.0] — 2026-09-24

### Added
- **`hatchabot telegram remove <agent>`** — the CLI twin of the Telegram tab's Remove… button: the bot goes back to your pool, the agent keeps everything it knows and becomes web-only, people who reached it on Telegram get a goodbye. Asks to confirm unless `--yes`.

## [2.64.0] — 2026-09-24

### Changed
- **Dashboard: tokens / hr, and a memory tile.** The tokens tile now counts the last hour (samples are ten minutes apart) instead of the last day; Status → Usage keeps the day and the week. A new tile shows the memory every container is using and opens Status → Resources; when any container has been running into its memory cap it turns amber and counts them instead.
- **Status → Resources sorts by every column**: agent, CPU, memory, of cap, peak and cap hits.

## [2.63.0] — 2026-09-24

### Added
- **A memory cap per agent and per class.** A container's cap is a ceiling, not a reservation, so the heavy agent can have 8 GB while the rest keep the fleet default. An agent's sheet (Runtime → Memory cap) and `hatchabot memory <agent> 6g` set an agent's own cap; Settings → Classes sets one for a class's agents. A change applies to the running container right away — no rebuild — and sticks across rebuilds. Members may go up to the machine's per-agent maximum (`HATCHABOT_AGENT_MEMORY_MAX`, default 8g); the machine's owner beyond it.
- **The agent knows its budget.** `HATCHABOT_MEMORY_CAP` in its environment and a "Memory budget" section in AGENTS.md (refreshed when the cap changes) tell it to size jobs to fit and that a SIGKILL with no other reason was the memory cap. Backtest Lab would have run four backtest workers instead of twelve.
- **Needs attention when it hits the cap.** An agent that ran into its cap or had processes killed for memory is listed, with what its container runs with, and a **Give it 1 GB more** button on its sheet. Hits from before a raise are not counted again. Status → Resources warns when every container's peak at once would want more than 80% of the machine.

## [2.62.0] — 2026-09-24

### Added
- **A container that restarts on its own is written up.** When an agent's OpenClaw process quits and Docker starts it again, nothing used to say so: the container log stops and the agent comes back. Hatchabot now notices the restart count going up and writes a Setup-log line with the exit code ("quit cleanly (exit 0) without saying why", "killed for memory (exit 137)") and the time, and the agent is listed under Needs attention with "its process quit and was started again" (Backtest Lab, 2026-09-24). Restarts while Hatchabot itself was down are not noticed.
- **Status → Resources shows memory peak and cap hits.** Beside each container's memory: the most it has used since it started, and how many times it ran into its memory cap (a process killed for memory is counted separately), read from the kernel where the daemon is local. Five agents on OpenClaw 2026.9 had hit a 2 GiB cap hundreds of times unseen.

### Changed
- **Per-agent memory cap default 2g → 3g** (`HATCHABOT_AGENT_MEMORY`). An OpenClaw 2026.9 gateway idles near 1 GB, and an agent's own jobs sit on top; at 2 GiB the kernel was reclaiming constantly. Applies to containers made after the change: Rebuild to apply.

### Fixed
- **OpenClaw 2026.9's Control UI no longer has thousands of requests refused.** Its workspace icon, avatar and config fetches carry the agent's gateway token as a bearer; in identity mode Hatchabot verified that as an ID token and refused before looking at the owner's cookie, so the UI retried the icon thousands of times an hour. On the console proxy the cookie decides; the token passes through to the gateway it belongs to.

## [2.61.0] — 2026-09-24

### Added
- **Copy the names in a section.** Every section on the home screen has a ⧉ beside its ⚡ that copies the names of the agents in it, one per line, in the order shown.

### Changed
- **The rebuild reason says what changes.** An agent that follows the fleet default but was built before the default moved used to say "a newer runtime image is available", which read as if it were already on the new image. It now says "the fleet default moved to OpenClaw 2026.9.6 — this one still runs 2026.7.1-2" (or "the fleet default image was rebuilt (same OpenClaw …)"). Following the default is a setting; the rebuild is what moves the container.

## [2.60.4] — 2026-09-24

### Fixed
- **"Approve this browser" is approved for you again on 2026.9 images.** OpenClaw 2026.9 keeps a browser's pairing request in its state database; the `devices/pending.json` file Hatchabot read first no longer exists, and a missing file was taken for "nobody waiting", so the console sat on OpenClaw's pairing screen (Meal Planner). The pending requests are now read from whichever store the version has — the file, else the database — and a store that cannot be read falls back to the CLI. A request a page keeps refreshing counts as fresh. The candidate gate checks the store the same way.

## [2.60.3] — 2026-09-24

### Fixed
- **The OpenClaw console starts again on 2026.9 images.** OpenClaw 2026.9 serves its Control UI page with root-absolute asset links and an empty base path; reached through Hatchabot's console proxy those pointed at Hatchabot's own root, the app bundle never loaded, and the page reported "Control UI did not start" (Meal Planner, and every agent on 2026.9.6). The proxy now moves the page onto its prefix — base path, script and link addresses — before handing it to the browser, for any image and without a rebuild. Assets pass through untouched, compression included.

### Added
- **`hatchabot console <agent> [--check]`** prints the agent's console address; `--check` loads the page, its app script and its config through the proxy the way a browser does and says what would stop it. The candidate gate runs the same check, since 2026.9.6 passed the old "console answers" step and still failed in the browser.

## [2.60.2] — 2026-09-24

### Fixed
- **The memory search engine no longer creeps toward its cap.** Measured under a re-index-style load: with a 512 batch its working set is ~900 MiB, and with glibc capped at two malloc arenas (`MALLOC_ARENA_MAX=2`) plus bounded threads (8 compute, 4 HTTP) it stays flat where the previous settings crept by ~7 MB a minute — which over hours of moving agents reached 2 GiB. The default cap stays 2 GiB; the idle-over-80% restart remains as a backstop.

## [2.60.1] — 2026-09-24

### Fixed
- **Console on OpenClaw 2026.9 behind Tailscale Serve/Funnel.** 2026.9's gateway counts Tailscale-owned headers (`Tailscale-User-Login`, `Tailscale-Funnel-Request`, …) as proxy-shaped traffic exactly like `X-Forwarded-*`, and refuses gateway-authenticated routes that carry them from an address it does not trust. The console proxy drops those too; it was still refusing every 2026.9 agent's chat after v2.60.0 for anyone arriving through Tailscale.

## [2.60.0] — 2026-09-24

### Fixed
- **Console on OpenClaw 2026.9 behind an HTTPS front.** The console proxy passed the browser's own hop headers (`X-Forwarded-For`, `X-Forwarded-Proto`, `Forwarded`, `X-Real-IP`, `Via`…) on to the agent's gateway; 2026.9 refuses gateway-authenticated routes that carry forwarded claims from an address it does not trust ("Proxy client attribution is required"). Those headers describe the hop to Hatchabot, never the hop to the gateway, and are dropped now on every version.
- **Uploading from the Files tab in the browser did not work** (it called a helper that does not exist; only `hatchabot put` worked). Found by the 28th audit's review.
- **No way back across the 2026.8 line:** pinning (or unpinning) an agent onto an image that runs OpenClaw 2026.7 after it moved to 2026.8+ is refused with the reason — the move migrates its state database, roster and auth store, and 2026.7 cannot read them; the way back is the copy downloaded before the move.
- Files: an abandoned download now removes its one-shot container instead of letting it stream to completion; an upload never lands inside a directory that happens to carry the target name, and the "not into .openclaw" rule is applied to the resolved folder too (a link an agent made cannot route around it); the upload body limit follows `HATCHABOT_FILE_MAX_MB`; a newline in a file name no longer breaks the listing (entries are NUL-separated, A→Z).
- 2026.8+ images: a Slack/Discord plugin already on the volume is reinstalled (`--force`) when the image's baked version moved, so a rebuild onto a newer image does not keep an old copy.
- The memory search engine runs with a physical batch of 512 (was 2048): its compute buffers were the part of its memory that grew under a re-index storm. Machines moving many agents at once should also give it a larger cap (`HATCHABOT_EMBEDDER_MEMORY=4g`) and fewer rebuilds at once.
- Status → Health and Settings → Hosts no longer print "undefined" when a count or state is missing; the image picker's default entry reads "Fleet default" even before the image list has loaded.

### Changed
- The Files tab's listing is a proper table: the name takes the room, sizes line up, buttons stay compact.
- The Hatchabot manager is never listed in Bulk actions — it is pinned on purpose and moves last; a bulk stop or model switch would take the fleet's own operator down with the rest.
- README documents `HATCHABOT_FILE_MAX_MB` and the widened `HATCHABOT_REBUILD_CONCURRENCY`; the deck and the website carry fresh screenshots.

## [2.59.9] — 2026-09-24

### Fixed
- The v2.59.8 tag shipped with its version number still reading 2.59.7 (the bump was skipped when a test fixture failed mid-release); this release carries the same code with the right number.

## [2.59.8] — 2026-09-24

### Fixed
- Pinning an agent to a tag that is the image it already runs (the fleet default under another name; the candidate just promoted) — or unpinning one that already runs the default — records the pin without a rebuild, everywhere a pin is set: Pin & rebuild, Bulk actions → Set runtime image, the Images list's ✕ (discard trial), `hatchabot image try` and `unpin`. The server compares image identities, not tag names (`sameImage` on the PATCH answer).

## [2.59.7] — 2026-09-24

### Fixed
- Agents pinned to the tag that is now the fleet default's image (the candidate you promoted) no longer count as "on a trial image": no 🧪, no *Needs attention*, nothing to discard. A pin to any other image still does.

## [2.59.6] — 2026-09-24

### Changed
- **Rebuild at once** is also shown inside the Bulk actions dialog (machine owner), under the action row — the same setting as Settings → Images → Automatic rebuilds.

## [2.59.5] — 2026-09-24

### Added
- **View by → Pinned:** agents pinned to an image, one section per tag (a pin to today's fleet default says so — it still will not move on the next promote), and a section for the ones that follow the fleet default. With the section ⚡ that is "unpin these" in two clicks: Bulk actions → Set runtime image → Fleet default.

## [2.59.4] — 2026-09-24

### Fixed
- View by → Image: an agent pinned to a tag that is the same image as the fleet default (the candidate you just promoted, say) now sits under **Fleet default image** with the unpinned ones, instead of in a bin of its own. The list carries `imageIsDefault`.

## [2.59.3] — 2026-09-24

### Changed
- Bulk actions lists the agents A→Z.

## [2.59.2] — 2026-09-24

### Fixed
- After promoting an image, the offered Bulk actions dialog opened with nobody selected: it ticked by the list's "needs rebuild" flag, which lags the promote by a few seconds. It now ticks the followers the promote itself reported.

## [2.59.1] — 2026-09-24

### Changed
- The section ⚡ shows on any section with an agent of yours in it, not only sections of two or more.

## [2.59.0] — 2026-09-24

### Added
- **Bulk actions on a View-by section.** Every section header on the home screen (a group, or a bin of the current View by — an image, a status, a Needs-you bin, an activity age…) has a **⚡** that opens Bulk actions with exactly those agents ticked; and the current View by's sections are filter chips inside Bulk actions ("Image: 2026.9.6 (4)").

## [2.58.1] — 2026-09-24

### Changed
- **Setup is a collapsible strip above the manager's panel** ("⚑ Setup — 7 of 9 done · 2 left"; open it to see the steps) instead of a tile and a number in the panel; it disappears once everything is done (the account menu still opens it). The panel is now: numbers · Status · Bulk actions · Settings · New.
- **View by → Needs you:** agents binned by what wants a click — needs attention, knocking, to read, to rebuild, fine. The panel's **to read** tile now opens this view instead of the first unread agent (which marked it read and made the tile vanish under the click).
- **Phones:** the panel lays its tiles out as two wrapping rows (numbers, then actions with New last) instead of squeezing the actions into a column beside the numbers, and the Status tile — hidden on phones by a rule left over from the old header — is back.

## [2.58.0] — 2026-09-24

### Added
- **Rebuild at once** (Settings → Images → Automatic rebuilds; `hatchabot rebuild-policy --at-once N`): how many rebuilds run at the same time on this machine (1–12, default 6), for bulk actions, Rebuild all and the automatic ones alike; the rest wait their turn. Applies to what is already queued. Bulk actions say the number. Route `GET/PUT /v1/rebuild-concurrency`.

## [2.57.0] — 2026-09-24

### Added
- **The Setup log.** An agent being set up or rebuilt now shows the step it is on ("Working on: rebuilding the memory index — it came up partial · 3 min ago") on its ⚙ sheet, and **Setup log** opens its whole trail — every step of a setup, rebuild or move with its time, in plain words, newest first, failures with their reason. Six agents moved to 2026.9 at once looked hung while each rebuilt its memory index. Route `GET /v1/agents/:id/events`; `progress` on the agent list; CLI `hatchabot events <agent>`. Provisioning and rebuilds record their steps (seeding, container started, gateway answered, syncing, settling, re-indexing).

## [2.56.4] — 2026-09-24

### Changed
- The top bar is plain again: the page's own background, no gold wash or shadow.

## [2.56.3] — 2026-09-24

### Changed
- The **asks / 5h** tile is gone from the manager's panel (Status → Usage has the full picture); a rate-limited AI source still shows as its own tile.

## [2.56.2] — 2026-09-24

### Fixed
- On a 2026.8+ image, an agent whose volume carries the Brave search plugin from 2026.7 (OpenClaw installs it itself when a Brave key is set) has it reinstalled at the runtime's version, offline from the image's cache — `doctor --post-upgrade` no longer reports the version drift. Images for 2026.8+ bake `@openclaw/brave-plugin` into that cache.

## [2.56.1] — 2026-09-24

### Added
- **Bulk actions → Set runtime image (rebuild):** pin a selection of agents to any image on the machine (or back to the fleet default) and rebuild the running ones onto it at once, memory kept; stopped ones move when they start.

### Changed
- Bulk actions: choosing a filter scrolls the list to the first agent it picked, so the effect is visible without scrolling.
- The manager's panel: the action tiles (Status, Bulk actions, Setup, Settings) sit left, right after the numbers; only New stands at the far right.

## [2.56.0] — 2026-09-24

### Fixed
- **Discord and Slack on OpenClaw 2026.8+.** 2026.9's plugin trust model refuses a plugin linked from a local path anything keyed ("openKeyedStore is only available for trusted plugins"), so Discord failed to register on the first agents moved to 2026.9.6. Images for 2026.8+ now bake an npm cache (`PLUGIN_INSTALL=npm`, label `org.hatchabot.plugin-install`), and at seed time a channel plugin is installed into the agent's volume as the official npm package, offline from that cache — which OpenClaw records as `trusted-official`. About 35 MB in the image and 70 MB on the volume per channel an agent uses; the 2026.7 line keeps linking, with nothing on the volume. The old link paths are removed from the config on the way over.

## [2.55.3] — 2026-09-24

### Changed
- The manager's panel stays on **one line**: when the numbers and the action tiles do not fit, the least actionable numbers drop first — asks/5h, then tokens/24h, spare bots, last backup — never the ones that ask for a click (awake, set up, to read, to confirm, knocking, to rebuild). Two rows only when nothing is left to drop.

## [2.55.2] — 2026-09-24

### Fixed
- The memory search engine is restarted by its health loop when it sits idle above 80 % of its memory limit. It grows under load (the overnight fleet re-index left it at its 2 GiB cap, one big request from being killed) and holds nothing between calls; a restart returns it to about 360 MiB. Agents on it see a few seconds of "unavailable", which the re-index step already retries through.

## [2.55.1] — 2026-09-24

### Fixed
- Moving a big, older agent onto an OpenClaw 2026.8+ image failed with "seed failed: docker run timed out" (Recipe Box): the seed one-shot ran under the 60-second probe timeout while doctor migrated the volume and retried npm for a stale per-volume plugin against unreachable DNS. The seed now gets the long timeout (15 min, `HATCHABOT_DOCKER_IO_TIMEOUT_MS`), runs without a network (nothing in it needs one), and tells npm to give up at once.

## [2.55.0] — 2026-09-24

### Added
- **Files: open and upload.** A file the browser can show (text, images, PDF, pages) is now a link that opens in a new tab — served with `Content-Security-Policy: sandbox` and `nosniff`, so a page an agent wrote is originless and cannot act as the app. **⬆ Upload…** (or drop files on the list) puts files from your computer into the folder you are in, through a writable one-shot on the volume; it asks before replacing a file, and never writes into OpenClaw's own state under `.openclaw` (the agent's workspace inside it is allowed). CLI: `hatchabot put <agent> <file> [dir] [--overwrite]`. Route: `PUT /v1/agents/:id/fs/file`.
- **⚡ Bulk actions** is a tile in the manager's panel (shown once there are two agents to choose from), next to Status.

### Changed
- **The manager's panel lays its two tile rows out properly.** When the numbers and the action tiles do not fit on one line, the actions take a line of their own under the numbers, starting where they start, with a hairline between — instead of a stray right-aligned row that read as one jumble with the numbers.
- **Pin & rebuild.** Pinning a runtime image on an agent's ⚙ Advanced tab now rebuilds it onto that image right away (memory kept), the way `hatchabot image try` does. A pin that waited for "the next rebuild" looked as if it had taken effect while the agent still ran the old image. A stopped agent moves when it starts.

## [2.54.1] — 2026-09-24

### Fixed
- `hatchabot image promote` printed a crash after succeeding (its answer was never parsed).
- A file named on the command line (`get -o`, `download -o`, `restore <file>`, `import <file>`) resolves against the directory the command was run from, also under a wrapper that changes into the install directory first (it exports `HATCHABOT_CWD`).

## [2.54.0] — 2026-09-24

### Added
- **A C/C++ toolchain in the base image** (`build-essential`: gcc, g++, make): agents cannot install packages themselves, and without a compiler every `pip install` with a C extension, every native npm module and every "build this" (an agent wanted Verilator's compiled flow) failed with "no compiler". About 220 MB once in the shared image; agents get it on their next rebuild.
- **Files tab** on an agent's ⚙ sheet (owner only): browse its home — the workspace where it writes, its memory under `.openclaw`, anything it made — and download any file, or any folder as `.tar.gz`. Read-only, from the volume through a throwaway read-only container (so it works stopped or archived; the agent is never involved); paths are confined to the agent's home, and a download over `HATCHABOT_FILE_MAX_MB` (512) is refused up front. CLI: `hatchabot files <agent> [path]`, `hatchabot get <agent> <path> [-o file]`. Routes: `GET /v1/agents/:id/fs`, `/fs/file`, `/fs/archive`.

## [2.53.4] — 2026-09-24

### Fixed
- An agent on the shared memory search engine also has the baked plugin's install record removed (`plugins uninstall llama-cpp --force`, optional): the record outlived the unlink and the registry refresh, and on 2026.9 `plugins list` errored on it. Found on To Do Agent, the first real agent on OpenClaw 2026.9.6.
- An agent moved onto a 2026.8+ image whose memory index comes up partial (the store migrated; 2026.9 indexes sessions too) is re-indexed once — one `memory status` call decides, so a routine rebuild costs no re-index.

## [2.53.3] — 2026-09-24

### Fixed
- 2026.9 port, from the fourth candidate run (15 of 16 checks passed): from OpenClaw 2026.8 an agent's session records live in its SQLite store, not `sessions.json`. Last-active, the unread mark and the last-exchanges view now read the file when it exists and the store (`session_nodes`, read-only, via Node's own sqlite) when it does not; the unread mark also understands the newer `delivery` field. The candidate gate checks the records the same way.

## [2.53.2] — 2026-09-24

### Fixed
- 2026.9 port, from the third candidate run: the setup token is pasted into the default agent's store with `--agent main` on 2026.8+ — 2026.9 refuses to guess the owner once two agents are configured. (Doctor's two passes were already migrating the volume: the first refuses at the shared auth store, the second upgrades the agent databases and relocates it.)

## [2.53.1] — 2026-09-24

### Fixed
- 2026.9 port, from the second candidate run: on 2026.8+ a `plugins install --link` of a baked plugin carries `--force --accept-capabilities --acknowledge-install-policy-warning` (2026.9 refuses a local path without them; 2026.7 asked nothing); the shared-engine unlink is done before `doctor --fix` looks at the config; and doctor runs twice, because its first pass on a 2026.7 volume refuses the shared-auth-store step and the second pass then migrates everything (agent database v1 → v23, shared auth, audit log, workspace state).

## [2.53.0] — 2026-09-24

### Added
- **The OpenClaw 2026.9 port, first pass** (from the first 2026.9.6 candidate through the gate): on a 2026.8+ image the agent's config is healed before the first `openclaw` command — `meta.lastTouchedAt` and `agents.defaults.memorySearch` (keys 2026.9 no longer accepts) are removed, `agents.ownership` is set to `explicit`, and `openclaw doctor --fix --non-interactive` runs the state-database and roster migrations 2026.9 requires; the frozen-model heal reads `agents.entries` as well as `agents.list`. The DuckDuckGo web-search plugin, no longer bundled with OpenClaw from 2026.8, is baked into those images (`BAKED_PLUGINS`, label `org.hatchabot.plugins`) and linked into each agent, so no agent fetches it from npm on first start. Nothing changes for agents on the proven 2026.7 line. The candidate gate also checks the baked plugins and that web search is enabled.

## [2.52.0] — 2026-09-24

### Added
- **Candidate gate** (`scripts/candidate-gate.sh <image tag>`, `npm run gate:candidate`): before a new runtime image is tried on a real agent, a throwaway web-only agent is made on the live control plane, pinned to the candidate, and checked for everything Hatchabot reads or writes of OpenClaw's own formats — `openclaw doctor` accepts the config (no errors, no post-upgrade findings), the memory search keys sit under the right prefix for that version, a memory index and a semantic search work (through the shared service when the image has no engine), one real model turn, the `sessions`/`cron`/`models`/`devices` JSON shapes, `sessions.json` and `devices/pending.json`, the console address, and the channel plugins the image claims. Step 5 of docs/embedder-and-openclaw-port-design.md; documented in docs/releasing.md.

### Fixed
- After an agent moves to the shared memory search engine, its plugin registry is refreshed (`openclaw plugins registry --refresh`, optional) so `openclaw doctor --post-upgrade` stops warning about the unlinked baked plugin.

## [2.51.1] — 2026-09-24

### Fixed
- An agent built on the shared memory search engine now has the baked plugin's `--link` pointer edited out of its `openclaw.json` before the first `openclaw` command runs. The pointer stayed on the volume from the agent's baked days, and OpenClaw refuses the whole config when a linked path is missing — so the first agent tried on an engine-free (`-lite`) image failed its rebuild ("plugin path not found"). Found live on To Do Agent; it was returned to the fleet default.

## [2.51.0] — 2026-09-24

### Added
- **Engine-free runtime images** (step 4 of docs/embedder-and-openclaw-port-design.md): `docker/Dockerfile.runtime` takes `EMBED_ENGINE=baked|none` and labels the image `org.hatchabot.embed-engine`; `none` leaves the memory search plugin and model out (about 390 MB lighter) and every agent on the image uses the shared memory search service, whatever its switch says (the switch follows; with the service unavailable the build fails with the reason rather than running without memory search). Build one from Settings → Images (a tick box), `hatchabot upgrade-image --no-engine`, or `EMBED_ENGINE=none ./scripts/build-runtime-image.sh` — it gets its own `-lite` tag. **OpenClaw 2026.8 and later now build**: their plugin has no engine to bake, so the build script (and the GHCR workflow) choose `none` on their own; the app says so, and refuses the build while the shared service is off. The Images list says "shared memory search only" for such an image.

### Changed
- `openclawBuildable`/`FIRST_UNPORTED_OPENCLAW` became `needsSharedEmbedder`: `GET /v1/runtime` reports `upgradeNeedsSharedEmbedder`, and `upgradeBuildable` is true when the shared service is on.

## [2.50.0] — 2026-09-24

### Added
- **Memory search for the whole fleet** (Status → Tools): how many agents are on the shared service; what new agents get (`HATCHABOT_EMBED_DEFAULT`); and *Move the rest* — now (idle running agents rebuild two at a time; anyone mid-conversation waits) or overnight (the rebuild policy's quiet hours). A pending switch is picked up in the quiet hours under any policy but manual. CLI: `hatchabot embedder default`, `hatchabot embedder move-all`. Step 3 of docs/embedder-and-openclaw-port-design.md.

## [2.49.4] — 2026-09-23

### Fixed
- The memory search engine's memory limit is 2 GiB (was 1 GiB): indexing several agents at once pushed it past the limit and it was killed mid-index, so two of five switched agents came up without an index. The re-index step now also retries once after a pause when the engine answers with a transient error.

## [2.49.3] — 2026-09-23

### Changed
- The Hatchabot panel no longer says "Ask it anything" under a healthy manager; the caption appears only when something needs you (paused, failed, stopped, setting up).

## [2.49.2] — 2026-09-23

### Changed
- The Ask box came back out of the top bar; the manager is asked by clicking its icon, as before.

## [2.49.1] — 2026-09-23

### Changed
- The New tile uses the same soft gold wash as the selected View by / Sort buttons instead of solid gold.

## [2.49.0] — 2026-09-23

### Added
- **Ask Hatchabot from the top bar**: a box that sends your question to the manager and shows its answer right there, with a button to open the full conversation. The question and answer land in the manager's own thread, the same one its console shows. Shown while the manager is running.

## [2.48.1] — 2026-09-23

### Added
- Settings → Connections can **show the Gemini and Brave keys** again (Show, then Copy — the same two presses as a bot token), to the machine owner only; each reveal is logged. (The routes shipped in v2.48.0; the buttons here.)
- The setup guide has two **optional** steps — a Gemini key for voice notes, a Brave key for web search — that never count as unfinished.

### Changed
- The View by and Sort selectors use the soft gold wash of the Hatchabot agent's icon when selected, rather than a full gold chip.

## [2.48.0] — 2026-09-23

### Added
- Routes to reveal the fleet's Gemini and Brave keys to the machine owner (the Show buttons follow in v2.48.1).

## [2.47.12] — 2026-09-23

### Changed
- One gold: the light theme's accent is now the brand egg's gold, so the top bar's tint, the active View by button and the New tile all match it (gold text on white keeps its darker shade to stay readable; ink on gold is dark in both themes).

## [2.47.11] — 2026-09-23

### Changed
- The New tile's gold is the header egg's gold in both themes (the light theme's accent is a darker gold, which made the tile read darker than the egg).

## [2.47.10] — 2026-09-23

### Changed
- The New tile is filled with the app's one gold (the same as the top bar and View by), its plus in the ink colour.

## [2.47.9] — 2026-09-23

### Changed
- The New tile's outline matches the other tiles' (soft, one pixel), and its plus is drawn, so it sits dead centre.

## [2.47.8] — 2026-09-23

### Changed
- The New tile: an outlined square, no fill, with a big plus in the ink colour.

## [2.47.7] — 2026-09-23

### Changed
- The New tile is a single big plus with nothing around it.

## [2.47.6] — 2026-09-23

### Changed
- The New tile uses Hatchabot's own egg (the banner's icon) with a plain black plus at its foot.

## [2.47.5] — 2026-09-23

### Changed
- The New tile is an egg with a small plus badge at its foot.

## [2.47.4] — 2026-09-23

### Changed
- The Status tile shows an instrument panel (🎛️) instead of a heartbeat.

## [2.47.3] — 2026-09-23

### Fixed
- The New tile still had a grey surface under it (a v2-wide button rule); gone. The New tile sits at the far right of the row.

## [2.47.2] — 2026-09-23

### Changed
- The Hatchabot panel's tiles have pictures now (＋, 📥, 💓, 🧭, ⚙️) with short captions; the New tile is solid accent with a bold plus; and the **Fleet** panel is called **Status** — it is what the fleet is doing right now: health, usage, resources, activity, tools.

## [2.47.1] — 2026-09-23

### Changed
- The fleet's actions in the Hatchabot panel are icon tiles — plus, inbox, chart, flag, gear, each with a caption — in the same row as the fleet's numbers, instead of a row of buttons stacked above them.

## [2.47.0] — 2026-09-23

### Changed
- **The fleet's actions moved into the Hatchabot panel**: New agent, Inbox, Fleet, Setup guide and Settings sit beside the manager, where the fleet's numbers are; the top bar keeps the brand and your account.

## [2.46.1] — 2026-09-23

### Fixed
- The top bar's buttons sat as opaque panels on the tinted bar; they are glass on it now, with an accent-tinted edge (the New button a shade stronger).

## [2.46.0] — 2026-09-23

### Changed
- The home screen's Sort is **Age · Name · Activity** in every view (Age = newest agent first; press again to flip), with no label. Positions inside a group follow the sort; dragging an icon moves it to another group or to Archived.
- The top bar has its own colour — the accent tinted into the page — fading out at its bottom edge, in both themes.

## [2.45.1] — 2026-09-23

### Changed
- **One Sort control for every view** (Manual · Name · Activity on the view bar; Manual only in Groups, where dragging works). Name and Activity order the agents on screen in any view without touching your arrangement; the per-group A→Z / ⏳ header buttons are gone, and Fleet → Tools keeps the two actions that rewrite the arrangement.

## [2.45.0] — 2026-09-23

### Added
- **Sort inside the read-only views**: under Machine, AI source, Model, Image, Class, Status, Activity or Rebuilt, a Sort control (Name / Activity, again to flip) orders every bin on screen without touching the order you arranged in Groups. Remembered per device.
- **The create dialog warns when the bot pool is empty** and pre-selects *No Telegram*, so a new agent starts right away as a web-only agent instead of parking on a token nobody has; untick it to paste a token instead.

## [2.44.1] — 2026-09-23

### Fixed
- **An agent waiting for a Telegram bot token looked hung in the default layout**: the classic card showed the paste step, the new agent sheet did not — only "Waiting on you". The sheet's Overview now carries the step, and both layouts offer **Continue without Telegram** (`hatchabot skip-telegram <agent>`) for when the pool is empty and there is no spare token: the agent finishes as a web-only agent, and a bot can be attached later.

## [2.44.0] — 2026-09-23

### Changed
- **⏳ sorts by last activity**, not by when the agent was created: a group's ⏳ button puts the quietest first (again for the most recently active first); Fleet → Tools' "Most recently active first" does every group. Agents that have never spoken sort last either way.

### Added
- **View by Activity and View by Rebuilt** on the home screen: bins for the last hour, today, this week, this month, longer ago, and never — by when each agent last did something, and by when its container was last built.

## [2.43.0] — 2026-09-23 — 27th audit

Three reviews of everything since the 26th audit (the memory search service
and its door; the app, CLI and UI changes; documentation), each finding
verified before the fix. Record: docs/audit-2026-09-23-2.md.

### Security
- **Switching an agent to the shared memory search no longer starts the service**: any account could have started a machine-level container (and kept it enabled) by switching its own agent and rebuilding. The machine's owner turns the service on; provisioning only uses it, and an agent switched while it is off is built on its own engine and says why on its engine row.
- **The server's key is a file, not an argument** (argv is readable by every local user in /proc), the engine runs as the Hatchabot user, and the door reads the key from the same 0600 file. The door also caps in-flight calls (4 per agent, 32 in all) beside its per-minute limit.
- `GET /v1/embedder` shows the external server's address and the door's address to the machine owner only; `/v1/resources` samples each machine at most every 3 s however many viewers keep the tab open.

### Fixed
- **A stopped agent lost its memory-search key**: the door's file carried running agents only, so an agent stopped, then started without a rebuild, got 401 at the door with nothing on its record. Every existing agent's key stays; archive and delete retire it (within a health tick).
- **A rebuild re-minted the key before the new container existed**, so the running one lost recall during the build — for good, if the build failed. The old key now stays valid until the build is accepted.
- **A never-indexed agent would have re-indexed on every rebuild** (the whole fleet on the next Rebuild all). Only a switch re-indexes, or a shared agent whose index was never confirmed; "ready" is read from OpenClaw's own status line.
- A decision from a build that failed could be stamped by a later live model change and skip a needed re-index; it is forgotten on failure and consumed once used. Moves and imports now carry the service and re-index too.
- `HATCHABOT_EMBED_URL` was documented as "use a server you already run" but only disabled the built-in service; switched agents are now given that server's address, key and model.
- The Resources poll kept `docker stats` running on every machine while another Fleet tab was open; the classic layout never showed an agent's engine; the machine owner saw other accounts' agents captioned "shared with you"; a failed first agent list left the page on "Loading…" with no message; a failed service start left half of it running unmanaged; a health tick could restart a service the owner had just stopped.
- The agent list ran a one-second `openclaw sessions list` in every running agent to get "last active"; the value is in a file the list already reads, so a cold list of 47 agents fell from about 8 s to under a second.
- The Fleet panel's *AI in use* tab is gone: View by → AI source / Model on the home screen shows the same thing (the classic look keeps 📊 Sources).

### Documentation
- The design record says what was built (steps 1–2, the door as its own container) and which of its first-draft sections are superseded; the baked-engine page points at the alternative; the CLI help puts `top` in its own place; env vars, file locations and the Resources sorting are described.

## [2.42.2] — 2026-09-23

### Added
- Resources sorts by agent name, CPU or memory (click a heading; again to flip; remembered per device); `hatchabot top --sort cpu|mem|name`.

## [2.42.1] — 2026-09-23

### Fixed
- The home screen showed an empty grid under a half-filled hub until the first agent list arrived (a few seconds on a big fleet, since every agent is checked); it now says "Loading your agents…" until then, in both layouts.

## [2.42.0] — 2026-09-23

### Added
- **Resources** (Fleet → Resources; `hatchabot top`): live CPU and memory per agent, per machine, from `docker stats` — one call per machine, refreshed while open. The machine owner also sees the memory search service, its door and doormen; other accounts see their own and shared agents.
- **View by Image** on the home screen: the fleet default, a pinned base image, or each derived image as its own bin.

## [2.41.0] — 2026-09-23

### Added
- **View by** on the home screen: group the same agents by Machine, AI source, Model, Class or Status, besides your own groups (the only view you can rearrange). Remembered per device.
- **An agent can use the shared memory search service** (its Settings → Advanced → *Memory search engine*; `hatchabot embedder use <agent> shared|baked`). Applies on its next Rebuild: OpenClaw is pointed at the service's door with a key minted for that agent alone, the memory index is rebuilt (minutes; keyword search and replies continue), and the engine is checked — the row shows "memory index ready" or the failure. An agent that cannot reach the service (a runner, or the service down) is built on its own engine and says so. Step 2 of docs/embedder-and-openclaw-port-design.md; the fleet default stays *built into the agent*.

## [2.40.0] — 2026-09-23

### Added
- **The memory search service** (Settings → Hosts → *Memory search service*; `hatchabot embedder`): one embedding engine on the machine for every agent's semantic memory search, instead of one baked into each agent (~290 MB each). Two hardened containers — llama.cpp with the same EmbeddingGemma model the runtime image bakes (copied out of it, so nothing downloads), on an internal network, and a small *door* that checks each agent's own key, rate-limits per agent, caps bodies and inputs, and never logs a body. The door is its own process, so a Hatchabot restart never pauses memory search. A health loop restarts it if it falls over. **Nothing uses it yet**: agents are switched to it one at a time in the next release, and the fleet stays on the baked engine until then. Step 1 of docs/embedder-and-openclaw-port-design.md.

## [2.39.0] — 2026-09-23 — 26th audit

Seven antagonistic reviews (auth, everything since v2.30.1, mutating routes,
the runtime/ops layer, the web UI, documentation drift, the scripts), each
finding verified against the code before it was fixed. Record:
docs/audit-2026-09-23.md.

### Security
- **New Claude sources no longer mount this machine's `~/.claude`** (the "machine login" kind): the mount was read-write, so an agent could have written a hook that runs as the owner. `claude setup-token` gives the same subscription with nothing mounted; an existing machine-login source keeps working and is a Security-posture finding. `HATCHABOT_ALLOW_MACHINE_LOGIN=1` re-enables creating one.
- **A token for another server** (Security → *Token for moving agents here*) can only move agents here; the full token the old advice had you paste there could read bot tokens and credentials or delete agents from the peer.
- **The Dockerfile validator judges what docker parses**: `RUN --network\` + `=host …` across a continued line got past it in an imported recipe. Package names ending in `-` (apt's *remove*) are refused; a derived image arriving by import must have a name this machine's own derive would accept; a failed import build leaves no image record behind.
- **Internal error text stays in the log**: Fastify's default handler sent a rethrown docker/ssh error (container names, runner addresses) to the client.
- **Login throttle**: behind `tailscale serve` or a local proxy every client looked like 127.0.0.1, so one person's misses locked everyone out; it now counts the forwarded client and the account under attack, and evicts old entries instead of resetting everyone.
- An imported `.hatchabot` file may expand to at most `HATCHABOT_IMPORT_MAX_GB` (8) on the volume — a 190 MB gzip of zeros could fill the disk — and the upload ceiling matches what an import can accept.
- A member of someone else's agent no longer sees the owner's host paths, env-var names or the gateway port. Registering a peer refuses this machine's loopback and link-local addresses and no longer echoes the upstream status. A local model server may not live at 169.254.* or *.internal. The ops door takes at most 20 requests per batch, one at a time. A disabled account's token is refused in identity mode too.

### Fixed
- **Moving an agent with `dropPin` unpinned it before the move could still be refused**, so a refused move silently lost the image's packages at the next rebuild. The pin now goes only once nothing else can refuse, and the agent is busy while its image is rebuilt on the runner.
- **`uninstall.sh` acted on every Hatchabot container on the machine**, not this install's, and `--purge` removed the whole directory holding the database wherever it was. It scopes to the agents its database knows and removes only Hatchabot's own data folder; it also stops the follow timers.
- **`upgrade.sh` / `deploy-release.sh` could leave an install with no dependencies**: `npm ci` wipes `node_modules` first, so a registry outage failed the install and the rollback alike. The working tree is kept aside until the new one is in; a refused or install-failed upgrade exits 2/3 and is retried by the follow timers, only a release that did not start is remembered.
- **A prerelease outranked its final release** (`sort -V`): a beta install on `v2.35.0-beta.1` would never move to `v2.35.0`.
- **A shared password with an apostrophe never matched on Linux** (systemd reads the quoting differently from the shell); the installer refuses one.
- `install.sh` refuses a second install *before* moving the checkout (it left a development clone detached at the stable tag), refuses to run as root, and no longer suggests installing a second copy (which would repoint the one service). `install-service.sh` no longer offers to restart the user manager from a desktop session (it killed the session). Follow timers carry a PATH that finds an nvm/Homebrew node. `link-cli.sh` rewrites `~/.npmrc` only for the permission failure it exists for. Secret files are created 0600 from the start.
- SSH console tunnels: two openers no longer spawn two forwards, and none outlives the process. The default image is looked up once per host, not once per agent, on every list and sweep.
- Web: *Merge + Push to children* and removing a data source ask first; the recovery code leaves the page when its dialog closes.

### Documentation
- Forty-odd corrections from the drift review: settings locations in the default layout (Hosts, Images, Telegram, Connections, the agent's Advanced/Schedule/Sharing tabs), defaults (accounts is what the installer writes; rebuild concurrency 6), Slack/Discord status, env vars carried by Download/Rehost, runner consoles, OpenAI keys, `folders … add`, and the removed management bot and MCP route. New: the rebuild-policy and import-size env vars in `.env.example` and the README.

## [2.38.0] — 2026-09-23

### Added
- `hatchabot accounts create <username> [--host-owner] [--cli-token [--token-days N]] [--json]`: make the owner, or another person, from the machine itself — for an install set up by a script. It prints a one-time link where the person chooses their password; an owner arriving that way gets their recovery code on the spot, and the link reads "This Hatchabot is yours".
- `hatchabot doctor --json`: the verdict, the same lines, and the facts behind them, for a program watching many installs; exits 1 on any ✗.
- `scripts/follow-channel.sh <stable|beta|latest>` (`--install` for a 10-minute timer): an install follows a channel on its own through `upgrade.sh`; a release that failed is not retried until the channel names a newer one.

### Fixed
- `hatchabot accounts` (list, reset-password — the locked-out owner's way back in) ignored the checkout's `.env`, so on an install that keeps its data elsewhere (as a production install does) it found no database.
- Channel lookups read the version beside the channel's own name; a `channels.json` written on one line gave every channel the last version on it. (Every file so far had one channel per line.)

## [2.37.3] — 2026-09-23

### Fixed
- The rebuild policy picker sat unlabelled inside "Base images", and the notes pointed to a Runtime tab the default view doesn't have. It is its own section now: **Settings → Images → Automatic rebuilds**.

## [2.37.2] — 2026-09-23

### Fixed
- `doctor` counted archived agents' parked containers as "still on the shared network" (13 on the development machine); it counts running agents only — a stopped agent is rebuilt when started, an archived one is made anew when restored.

## [2.37.1] — 2026-09-23

### Fixed
- v2.37.0 was tagged with one test failing (the management chat's coverage ledger lacked the new rebuild-policy route); the release gate piped `npm test` into `grep`, which hid the failure. The route is now listed as app-only, and gate chains run with `pipefail`.

## [2.37.0] — 2026-09-23

### Added
- **The app says when an agent needs a rebuild, why, and how badly.** *Required*: it is still on docker's shared network, where other agents can reach it, or a release changed how containers are made and marked it required. *Recommended*: an older image than the default. Each card says why; the old "a newer image" badge was one case of this.
- **Rebuild policy** (⚙ → Runtime → Rebuilds, `hatchabot rebuild-policy`): by default, required rebuilds happen on their own once an agent has been idle 10 minutes, two at a time, never the Hatchabot agent or a stopped one; a stopped agent comes up rebuilt when next started. *Auto* also does recommended ones in the quiet hours; *manual* does nothing on its own.
- Releases can now declare "existing agents should be remade": containers carry the setup generation they were made at (`SETUP_CHANGES` in rebuildPolicy.ts; see releasing.md).
- `hatchabot rebuild --outdated [--required] [--dry-run]`; `hatchabot doctor` warns about agent containers still on the shared network.

### Security
- Agents made before v1.16.0's isolated network were still on the shared one — 7 running on the development machine — because nothing ever rebuilt them. They now are rebuilt on their own (unless the owner chose manual).

## [2.36.1] — 2026-09-23

### Fixed
- Importing onto a runner named the wrong machine when its image was missing ("this machine does not have"); it names the runner now. Found by the first real import onto a MacBook runner, which then built the image there and ran.

## [2.36.0] — 2026-09-23

### Added
- **Downloaded copies carry their pinned image as a recipe** (base, extra packages, a derived image's lines). Importing one where the image is missing stops and shows what building it would run; the machine's owner can build it, anyone can use the default image instead. Web Import asks with the recipe on screen; `hatchabot restore` / `import` ask on a terminal or take `--build-image` / `--drop-pin`. A derived image arrives listed among that machine's images.
- **Rehost no longer refuses a pinned agent**: the other server rebuilds the image if your token is its owner's, and otherwise refuses with your agent left as it was. `--drop-pin` still runs its default image.

### Security
- The recipe in a file is untrusted: its own `FROM`/`USER`, build mounts or networking, a base or name outside `hatchabot-runtime`, or a malformed package name is never built, whatever anyone chooses. A same-named derived image with other lines is never replaced. The build runs after the agent's row exists, so a mover whose connection drops mid-build waits for it instead of restarting its own copy next to a live one.

## [2.35.1] — 2026-09-23

### Fixed
- **Moving an agent on an image with Slack/Discord built in was refused** even when the runner could rebuild it: the plugins come from the base, and the published bases carry them. It is now refused only when the runner's base lacks plugins the image has. Found by the first real move to a MacBook runner.

## [2.35.0] — 2026-09-23

### Added
- **A pinned image travels with a moved agent — as its recipe.** Moving an agent pinned to an image the runner doesn't have used to stop (and since 2.33.3, to ask whether to drop the pin). The move now rebuilds the image on the runner first: the plain base, pulled from the published registry if the runner lacks it, then the extra packages recorded in the image's labels, or a derived image's own Dockerfile lines — one thin layer, built on the runner for its own CPU, under the same name, so the agent keeps its pin and its packages. What can't be rebuilt this way (an image with the Slack/Discord plugins baked in, a base with no published copy, a failed build) says why, and the owner can still move it on the runner's default image. Provider gains `ensureBaseImage` and `buildImage`, both on whichever daemon it drives.

## [2.34.7] — 2026-09-23

### Fixed
- **On Linux, every agent could fail with "Could not create the agent volume" while `doctor` said all was well.** The service runs under the user's systemd manager, whose groups are fixed when it starts. The installer adds the user to the docker group and asks them to log out and back in; logging back in within seconds, or using `newgrp docker`, leaves the old manager running — and lingering then keeps it for good — so the service was denied Docker while every terminal had it. Setup now notices and offers to restart the user's services (`sudo systemctl restart user@<uid>`; the login session is untouched), and `doctor` checks the running service's own groups and names the fix. Found by the new clean-install job, which re-logs in within seconds.

## [2.34.6] — 2026-09-23

### Fixed
- **The console of an agent on a runner never opened** — "The agent's gateway did not answer." The console proxy connected to the agent's port on *this* machine's loopback, but a runner's agent publishes it on the *runner's* loopback. Over the SSH connection the runner already uses, the control plane now opens a tunnel to that port (one per agent, reused, reopened if it drops); the console stays closed to the network on the runner. The destination must be a plain `user@host`, so nothing in a runner address can reach ssh as an option. Verified against a MacBook runner: both of its agents' consoles load.
- **Notifications slid under the badges on agent icons.** The toast had no stacking level of its own; it now sits above everything on the page.
- The clean-install job launches its VM with no input and a time limit (the lxc client once sat for 15 minutes after the VM was up), and reads the release from `doctor` whichever way it phrases it.

### Added
- **`scripts/clean-install-test.sh`** — the clean Linux install as a repeatable job: a fresh Ubuntu 24.04 VM (LXD), the public one-liner answered as a person would, `doctor`, the first account and its recovery code, `hbt upgrade latest`, and with `--ai-source` the full autonomous-agent regression on that source. Deletes the VM (unless `--keep`); logs in `~/hatchabot-clean-install/`. Run it before promoting a release to stable.

## [2.34.5] — 2026-09-23

### Fixed
- **A scheduled-task list that could not be read was shown as empty.** When the agent's gateway failed to answer for a moment, the app and `hbt tasks` said *no scheduled tasks* to someone whose tasks were fine. The list now answers "couldn't read its scheduled tasks just now — try again" (503), and a real empty list still reads as empty. Seen once in the regression on the clean Linux VM, right after a restart.
- The autonomous-agent regression gives a just-restarted agent three tries to list its tasks (as it already did for its first answer), and reports the actual error when it fails.

## [2.34.4] — 2026-09-23

### Changed
- **⚙ Settings → Security reads as three sections**: *Access tokens*, *Security posture* and *Agent exposure* each have their own outlined card (the posture report used to share the tokens' card, with its parts as bold lines). Inside the posture card the machine checks and the limits are labelled groups; in *Agent exposure* each agent is its own row — name and level first, then why, who can message it, and what it can do, each on its own line.

### Fixed
- **A fresh Linux install ended without the `hatchabot` command.** With a system-wide Node (NodeSource, distro packages) npm's global folder is root-owned, `npm link` failed with EACCES, and setup only printed instructions. It now links through `scripts/link-cli.sh`, which falls back to `~/.npm-global` and adds it to your shell's PATH. Third first-run problem from the clean-VM install.

## [2.34.3] — 2026-09-23

### Fixed
- **A fresh Linux install failed at `npm install` with "not found: make".** The database driver, better-sqlite3 13, compiles on install instead of downloading a prebuilt binary, so it needs make, a C++ compiler and Python — present on every development machine and on a Mac with the Xcode tools, absent on a fresh Ubuntu. The installer now checks for them on Linux and offers `build-essential` through apt, the way it offers Docker and Node. Found by the same clean-VM install as 2.34.2.

## [2.34.2] — 2026-09-23

### Fixed
- **On a fresh Linux machine the installer seemed to hang at "2/4 Docker".** It was waiting for an answer to *Docker is missing. Install it? [y/N]* — a question nobody could see: `read -p` writes its prompt to stderr, and the line sent stderr to `/dev/null`. The same hid the Node and docker-group questions. Macs never showed it (Docker Desktop and Node were already there), so it surfaced only when a clean Ubuntu VM was installed from scratch. Questions now go to the terminal explicitly.

## [2.34.1] — 2026-09-23

### Fixed
- **Every Telegram password-reset link failed with "Cannot set properties of null (setting 'textContent')"** and dropped to the sign-in form. The page loads its configuration twice when a link is opened signed out; for a *reset* (not an invitation) the first pass rewrote the heading and deleted the element the second pass wrote the username into. The claim form now writes its whole message each time and fetches a code once. Found by the first real use of the feature; invitation links were not affected.

## [2.34.0] — 2026-09-23

### Added
- **Recovery codes — the way back in for the host owner with no Telegram** (beta blocker #3). The first account is shown a recovery code the moment it is created, once, with *Copy*, *Download* and an *I've saved it* the dialog waits for. Anyone can make or replace theirs in ⚙ Settings → You (the current password is required, so a borrowed session cannot mint one); the section warns when you have none. On the sign-in page, **Use a recovery code** takes the username, the code and a new password: it works once, ends every other session, and shows the next code in the same step, so nobody is left without one. Codes are 20 characters from an alphabet with no look-alikes (~100 bits), stored only as a scrypt hash, accepted in any case and spacing. Every failure answers the same, in about the same time, under the sign-in throttle.

### Fixed
- **A route's own "401" signed you out of the app.** Any 401 was treated as an expired session: a wrong *current* password when changing yours threw you to the sign-in screen, and the message was replaced with "auth required". Only the sign-in hook's own 401 does that now.
- **Telegram password recovery was unreachable on an identity-mode install with local accounts** (24th audit, low): its route is now exempt from the sign-in hook there too.

### Upgrading
Existing accounts have no recovery code yet. Make one in ⚙ Settings → You → **Recovery code** — the host owner especially.

## [2.33.4] — 2026-09-22

### Fixed
- **`hatchabot doctor` told a Mac with Tailscale running that Tailscale was not installed**, and warned about `HATCHABOT_PUBLIC_URL` on a machine whose tailnet address the app already uses. It looked for `tailscale` on the PATH, where the Mac app never puts it. It now uses the same lookup as the setup guide's HTTPS step (the app bundle, Homebrew, `serve` state), reports "serving https://…" when HTTPS is on, and treats a tailnet address that answers as the public URL rather than a warning.

## [2.33.3] — 2026-09-22

### Fixed
- **Moving a pinned agent to a runner that lacks its image failed halfway** — after the agent had been stopped, with docker's "pull access denied for hatchabot-runtime" as the only explanation. The move now checks the runner's images first and refuses before anything stops, naming the image; the app then offers to move the agent on the runner's default image instead (`dropPin` on the API), and says its extra packages will be missing there.
- **`hatchabot list` on an accounts-mode install said "login failed (401) — check HATCHABOT_PASSWORD"** when there is no shared password to check — a stale one from an older install, or a copied laptop, sent people looking in the wrong place. It now says the install uses per-person accounts and to run `hatchabot login` once.

## [2.33.2] — 2026-09-22

### Added
- **`scripts/link-cli.sh`** — puts `hatchabot` and `hbt` on your PATH and runs `doctor`. For a machine where the checkout exists but the command does not: after Migration Assistant moves an install to a new Mac, a fresh shell profile, or an `npm link` that failed during setup. Falls back to `~/.npm-global` when the global folder is root-owned; safe to re-run.

## [2.33.1] — 2026-09-22

### Fixed
- **Scheduled tasks on an agent with no chat app failed every run.** The agent did the work, but the gateway then tried to deliver the result, found no channel ("Channel is required (no configured channels detected)") and marked the run an error — so every task on a web-only agent read as failing. A task now says `--no-deliver` when it shouldn't post (`--quiet`, or no chat app to post to), and its result is read with `hbt tasks <agent> runs`. Found by the new `scripts/regress-autonomous.sh` on its first run. Tasks created before this keep their old setting: re-create them to fix them.

## [2.33.0] — 2026-09-22

### Added
- **Autonomous agents from the command line.** `hbt ask <agent> "…"` says something to an agent and prints its answer (the console, from a terminal; the message can be piped in). `hbt tasks <agent>` lists its scheduled tasks with how each last run went and when the next is due; `tasks … add <name> --every 30m | --cron "0 8 * * *" --message "…"` gives it something to do on its own; `tasks … run <task> --wait` runs it now, prints what it produced and exits non-zero if it failed; `runs`, `pause`, `resume`, `rm` round it out. `--json` on `list`, `ask` and `tasks` for scripts. New routes behind them: `POST /v1/agents/:id/ask` (owner only, one turn at a time, 280 s) and `GET /v1/agents/:id/crons/:jobId/runs`. The task list now carries the scheduler's own run state (last status, last/next run, failure streak), which it used to drop.
- **`scripts/regress-autonomous.sh`** — the regression for all of the above: builds a web-only agent entirely from the CLI and proves it answers, remembers, runs a task on demand and on its own schedule, stops when paused, and keeps its tasks and memory across a restart; then deletes it. Real model turns (about eight), against the live install.
- **`hbt`** — the same command, shorter. The installer links it only where nothing else already answers to that name.
- **`hbt deploy` / `promote` / `channels`** on the development machine (`HATCHABOT_DEV_DIR`); elsewhere they say to use `hbt upgrade`. The separate `scripts/hb` is gone.

### Fixed (CLI audit)
- **Flags that swallowed the next argument.** `--no-telegram` and `--rebuild` were missing from the on/off list, so `create --no-telegram Foo` lost its name and `switch-source --rebuild --to X` lost its target; any mistyped flag did the same silently. Unknown options are now an error, and a flag missing its value says so.
- **`<agent>` matched any id prefix** — `hatchabot delete a` picked whichever agent's id began with "a". An exact name or slug wins, then a name in any case; an id prefix needs 4 characters.
- **`create` gave a new agent the first AI source in the list**, which could be a local model or another account's shared source. It now takes your ⭐ default, as the app does; `--profile` accepts a name.
- **`create` could wait forever** on an agent stuck provisioning. It gives up after 15 minutes (`--timeout`).
- **A re-downloaded `.hatchabot` file kept the old file's permissions** — a world-readable copy of a bot token. Downloads and shares are set to 0600 every time.
- **Passwords echoed at the prompt**, and `accounts reset-password` and `servers add` took secrets only as arguments (shell history, `ps`). The prompts are hidden and both ask when the secret is left off.
- `logs -n` passed its value into the URL unchecked.
- **`start` / `stop` / `rebuild` returned at "requested"**, so a script's next step raced the agent. `--wait` returns once it is RUNNING (or STOPPED), and fails on FAILED.

## [2.32.0] — 2026-09-22

### Added
- **`hatchabot upgrade`.** Upgrading meant re-running the installer from the website. Now any install moves itself: `hatchabot upgrade` takes the newest release on its channel, `hatchabot upgrade beta|stable|latest` switches channel (remembered, even when there is nothing new yet), and `hatchabot upgrade v2.31.3` pins a release — which is also how you roll back. A channel only moves forward. If the new release does not come up, the previous one is restored. Works on Linux and macOS (it restarts through `scripts/restart.sh`).
- **`hb`, release shorthands for the maintainer's machine** — `hb deploy` (the newest tag, now), `hb promote` (stable ← what this machine runs), `hb channels`.

## [2.31.4] — 2026-09-22

### Added
- **`scripts/follow-latest.sh` — a machine that runs every release first.** `--install` adds a systemd timer that, every 10 minutes, deploys the newest release tag to this machine's production install through `deploy-release.sh`, with its health check and rollback. A tag that fails is remembered and not retried; the next one is. It only moves forward, never overrides a newer hand deploy, and never touches `stable` — new installs still get only what is promoted. It runs from a private copy of itself and of the new release's deploy script, because a deploy replaces both files mid-run.

## [2.31.3] — 2026-09-22

### Changed
- **On a Mac, the installer starts Docker Desktop instead of stopping.** Installed-but-not-running is the normal state after a reboot, and the installer used to exit with "Docker Desktop isn't running. Start it, then re-run." It now opens Docker Desktop and waits for it (up to two minutes), and only stops if Docker is waiting on a window only the user can answer — its terms or sign-in on a first launch — saying so.

## [2.31.2] — 2026-09-22

### Security
- **The owner's real Telegram id is gone from the repository, history included.** Three test files (added in v2.23.0, v2.30.0 and v2.30.2) used it as a fixture; a PII scan caught it. Tests now use a made-up six-digit id, and the history was rewritten so no commit carries it — every release tag was re-pointed at its rewritten commit, with the same names and the same code.

### Fixed
- **Existing installs follow a re-pointed tag instead of stopping.** The installer, `deploy-release.sh`, `promote.sh`, `channels.sh` and the rename migration fetched tags without `--force`, and git refuses to move a tag it already has — so after a history rewrite every upgrade would have failed with "would clobber existing tag". They now fetch with `--force`: the remote's tags are the truth.

## [2.31.1] — 2026-09-21

### Security
- **The first account can no longer be taken over a tailnet without the setup code.** Creating account #1 from the machine itself skips the setup code, and "the machine itself" meant a connection from 127.0.0.1 — which is exactly what `tailscale serve` (the setup guide's HTTPS step) is for every device on the tailnet. A loopback request carrying forwarding headers (`X-Forwarded-For`, `Forwarded`, `Tailscale-User-Login`) now counts as remote. Wrong setup codes are also rate-limited like wrong passwords. Found by the 25th audit; only mattered before account #1 existed.
- **Every response forbids framing by other sites** (`X-Frame-Options: SAMEORIGIN`), content sniffing, and cross-site referrers — so a page whose address carries a code (an invitation, a reset link) never hands it to another site. The embedded agent console, served through the app, still frames.

### Changed
- **The installer script follows `stable` too.** hatchabot.com's `install.sh` fetched the installer from `main`, so a change to it reached every new user at once — the one file the channels did not cover. It now fetches it from the release `stable` names.
- `scripts/channels.sh` prints where `stable`, `beta` and `latest` point, what this machine runs, and every release.

## [2.31.0] — 2026-09-21

### Added
- **Release channels.** The installer used to check out the newest tag, so every release was what the next stranger installed — the reason rapid development and a public install could not coexist. It now installs **`stable`** by default: a release named in `channels.json` on `main`, which moves only when `./scripts/promote.sh <tag>` says so. Tagging makes a release `latest` and nothing more. `beta` names the next stable for people testing it; `latest` is the newest tag; an exact version pins. Choose with `HATCHABOT_CHANNEL=beta` or as the installer's first argument; the choice is remembered per machine, outside the clone (a file inside would count as a local change and block the next upgrade), so re-running the installer is the upgrade and stays on its channel. `HATCHABOT_DRY_RUN=1` says what it would install and stops. CI checks every tag `channels.json` names exists.
- `stable` and `beta` both start at this release.

### Changed
- **The website and deck hint at what you can build instead of telling two long stories.** *Build on it* is four application shapes — an agent anyone can email, one agent per client, agents that check agents, an agent you hand over — in about 200 words instead of 850, and the deck's two build slides are one. The OpenAI Assistants API and Agent Builder dates were checked against OpenAI's deprecations page (shut down 2026-08-26; shutting down 2026-11-30) and stand.

## [2.30.3] — 2026-09-21

### Changed
- **A second pass over the deck, the README and the website**, read end to end as a first-time visitor. The architecture slide still showed the **management bot** retired in v2.0.0 (now the Hatchabot agent); the cover said v1.6; the numbers said 978 tests and fifteen audits. "No login" and "no accounts to create" contradicted per-person sign-in — the point is no *AI* account and no paid seat, and that is what they now say. Getting-started steps start with creating your account, list Telegram as optional, and mention the setup guide's HTTPS step; "no terminal" for a forgotten password is claimed only where it is true. The README lists accounts as the default mode and gains *Private by default*; the quickstart's example release is current. The PDF is rebuilt and every page checked; the website was checked at phone width for overflow.

## [2.30.2] — 2026-09-21

### Fixed
- **Adding a bot to an agent that had none now knows who you are.** A new agent is born with its owner's Telegram already on its allowlist — pair once, not once per agent. Adding a bot *later* to an existing agent (a web-only one, or the Hatchabot agent) skipped that, so its owner's first message got OpenClaw's pairing code and a "That's me / Let them in" card on their own agent. The owner's known Telegram is now seeded before the rebuild writes the allowlist, so the first message is simply answered; and when nobody is known yet, the agent watches for the owner's first message the way a new agent does.
- **Revealing an AI source's credential works like revealing a bot token**: Show, then Copy. It used to flip to Hide and try the clipboard API, which does not exist on a plain-http page.

## [2.30.1] — 2026-09-21

### Fixed
- **The setup wizard no longer tells a Mac to leave the Claude token blank.** "Use this machine's Claude login" only works where the agents' containers can reach that login — Linux — and on a Mac it quietly made a source that could never answer. The option is now offered only on a Linux machine, and a blank token elsewhere is refused with the command to run instead.

### Changed
- **Docs, deck and website caught up.** README, quickstart and identity docs describe per-person accounts as the default, reset links and Telegram recovery; the deck gains *Private by default, easy to share* and stops describing Slack and Discord as live or strangers as getting a code to approve; the website carries the same corrections and two new questions. `docs/audit-2026-09-21.md` is the 24th audit, with the beta blockers.

## [2.30.0] — 2026-09-21

### Added
- **"Forgot password?" on the sign-in page, answered over Telegram.** A self-hosted box has no email server, and "SSH in and run a command" is not an answer for most of a family. But anyone who has used Hatchabot through Telegram has a Telegram id already proven to be theirs — linked with *That's me*, or admitted to an agent. The reset link goes there, through a bot that has already talked to them (a bot cannot message someone first), and nowhere else: knowing a username is not enough, you also have to be holding that person's Telegram. The link is one use and lasts 15 minutes; the old password keeps working until it is used.

### Security
- The recovery route is the one new signed-out surface, so it gives nothing away: it answers identically — in body and, roughly, in time — for an unknown username, an account with no Telegram, and a link actually sent; it lets a username ask at most once every five minutes, case-insensitively; and it bounds the memory it keeps about who asked. The message carries no markup. In shared-password mode the route does not exist.

## [2.29.0] — 2026-09-21

### Added
- **Family accounts are the installer's default.** `setup-host.sh` asks how people will sign in and recommends an account per person — each with their own agents — over one shared password, which makes one person the owner of everything and needs a terminal to reset. With accounts, the first visit from the machine itself creates yours; from anywhere else it needs the setup code the server prints when it starts, so there is no open window for someone else on the network.
- **"Turn on family accounts" for installs that started with a shared password** (⚙ Settings → You). Choose a username for yourself and Hatchabot makes you the host owner, gives you everything the install already has, writes `HATCHABOT_AUTH=accounts` to its `.env`, and restarts itself — systemd's `Restart=always` and launchd's `KeepAlive` bring it straight back — then you sign in as yourself. The account exists before the mode changes, so there is no first-run moment for anybody else to claim. It is one way, and says so: a shared password again would put every family member's agents behind one person.
- **Reset links instead of reset passwords.** The host owner used to type a new password for somebody and send it to them through another app. **Send a reset link** issues a one-time link, the same kind as an invitation, and they choose their own; you never learn it. Their old password keeps working until they use the link, so asking for one never locks anybody out, and the page they land on says *reset*, not *welcome*.

### Fixed
- `hatchabot doctor` warned *"No app password set — the web app is open to anyone"* on installs using family accounts, which have a password per person. It now only warns in shared-password mode.
- Invitation and reset links use the address people can actually reach — the tailnet one, once it is known — rather than whatever address the owner's browser happened to be on.

## [2.28.1] — 2026-09-21

### Changed
- **The agent's settings sheet is outlined the way ⚙ Settings is.** Every row of its tabs — Name & icon, AI, Group, Class, Telegram and so on — and every section it borrows from the editor (Folders, Connections, Snapshots, Environment) is its own card. The Telegram tab is split further into Members, Who can reach it, Rich messages, Group chats and The bot. Rows and borrowed sections are outlined by CSS alone, so nothing is re-parented to get a border; only the Telegram section is split into cards, once.

## [2.28.0] — 2026-09-21

### Added
- **🔑 Show on every bot in the inventory.** A token could only be revealed from the agent that uses it, so a spare in the pool, an orphaned token, or a bot whose agent was archived had no way back out — exactly the bots you need when moving to another machine or before `uninstall.sh --purge`. Each row of *Every bot this server has a token for* now reveals its own token; the second press copies it. Machine owner only, one bot per request, logged, and there is deliberately no "reveal all". The inventory and the reveal share one lookup, so they can never disagree about which bots exist.

## [2.27.0] — 2026-09-21

### Added
- **"Use this address for links" writes `HATCHABOT_PUBLIC_URL` for you.** Detection covers what is on screen, but it depends on a probe succeeding — an invite opened next week should not need Tailscale to have answered five minutes ago. One press writes the line into the `.env` the service reads: it replaces the commented placeholder `setup-host.sh` leaves, replaces a localhost value, appends when there is none, and **refuses to overwrite an address somebody chose**, saying which one is already there. Written through a temp file, keeping the file's mode, so a crash cannot leave half a `.env`.

### Fixed
- **A localhost `HATCHABOT_PUBLIC_URL` is no longer used for links.** Set to `http://localhost:8080`, it was faithfully printed on the install QR code — an address the phone scanning it can never open. A loopback address is not a public address: when one is set, a working tailnet address is preferred for the QR, invite links and the address the app shows.

## [2.26.0] — 2026-09-21

### Fixed
- **"Reachable at …" now means the address answered.** The step decided it was done by reading `tailscale serve status` — which says a proxy is *configured*, not that it works. A tailnet that has never issued an HTTPS certificate serves a perfectly configured address that every browser refuses, so the guide ticked the step off and the link failed. Hatchabot now fetches `https://<machine>/healthz` before claiming anything, and when it does not answer the step says so and names the three things it actually is: certificates never enabled for the tailnet (with a link to the admin page that turns them on), a certificate still being issued, or the sandboxed macOS App Store build.
- **The install QR pointed at `localhost`.** With no `HATCHABOT_PUBLIC_URL` set, "Install as an app" encoded `http://localhost:8080` — useless on the phone that is supposed to scan it. When the machine is serving itself on a tailnet, that address now stands in for display: the install QR, the invite links and the address the app shows. Setting `HATCHABOT_PUBLIC_URL` still wins, and is still the durable answer.

## [2.25.0] — 2026-09-21

### Added
- **"Turn on HTTPS" is a button.** The setup step handed out `tailscale serve --bg …` and left you to paste it into a terminal; Hatchabot can run it. It asks first — serving puts the app on your tailnet, reachable by every device signed into it and nothing on the public internet — and if the CLI refuses (on Linux it wants root unless you are its operator) it shows the refusal as it came back, with the command to run by hand.

### Fixed
- **The Tailscale CLI is found where macOS actually keeps it.** The App Store build ships nothing on the PATH — the command lives inside the app bundle — so a Mac with Tailscale installed and running was reported as not having it at all. The probe now looks in the app bundle (both `/Applications` and `~/Applications`), in Homebrew's path on Apple Silicon, and in `/usr/local/bin`; when only the app is found, the step says so, gives the path it found, and offers the one-line symlink to get `tailscale` into your own terminal too.

## [2.24.1] — 2026-09-21

### Changed
- **The Hatchabot agent looks like what it is.** It is the one agent that is not part of the fleet, and it sat on the hub card in exactly the same weight as the dashboard tiles beside it. It now carries a heavier edge and a real shadow, so it reads as raised above the card before you read a word — and it lifts a little further on hover. Its status ring is unchanged, so a rebuilding or paused manager still says so the usual way.

## [2.24.0] — 2026-09-21

### Added
- **🔁 Change bot** — move an agent to a different Telegram bot without losing it. It takes a spare from the pool, tells every member **on the old bot** where the agent went, parks the old bot back in the pool, and rebuilds so the whole Telegram block is written from the new row rather than edited in place. Memory, files, settings and members survive — members are keyed to each person's Telegram id, so nobody pairs again — and the response says how many people were told. What cannot survive is the conversation: Telegram scrollback belongs to the bot, and a bot cannot message someone who has never opened a chat with it, which is why the farewell goes out first and why the confirmation says everyone must open the new bot.

### Fixed
- **A bot's @handle cannot be changed, and v2.22.0 said it could.** That release told people to use `/setusername` at @BotFather; there is no such command, and Telegram has no way to rename a bot's handle. The Telegram tab now says what is true: the handle is fixed for life, the *display name* follows the agent's name, and a different handle means a different bot — which is what **Change bot** is for.

## [2.23.0] — 2026-09-21

### Added
- **A bin to drag an agent onto**, beside "start a new group" and shown only while you drag. It does **not** delete on the drop: it opens the confirmation that makes you type the agent's name. A drag is a fast, imprecise gesture — especially on a phone, where the bin sits near Archived — and deleting an agent is the only thing in Hatchabot that cannot be undone. Dragging an *archived* agent onto it works too, which is how an archive gets cleared out.

### Changed
- **The agent says hello the moment it recognises you.** OpenClaw answers a first message with its pairing challenge rather than a reply, so an approval that landed in silence read as "still broken" and people typed "hi" again to check. The agent now sends one line as soon as the claim binds — *"Connected, Christopher — that's you. Ask me anything."*

## [2.23.0] — 2026-09-21

### Added
- **The HTTPS step reads the machine instead of handing out a command.** Most people running Hatchabot are already on a tailnet, and the machine knows its own name and whether anything is served on it. When `tailscale serve` is already up it now shows the real `https://…ts.net` address, a **Copy link** button and a **QR code** to open it on a phone, and ticks itself off. When Tailscale is connected but nothing is served, it names the machine and gives the one command with the right port already in it. Only a machine with no Tailscale at all sees the install instructions.
- **A bin to drag an agent onto**, beside "start a new group" and shown only while you drag. It does **not** delete on the drop: it opens the confirmation that makes you type the agent's name. A drag is a fast, imprecise gesture — especially on a phone, where the bin sits near Archived — and deleting an agent is the only thing in Hatchabot that cannot be undone. Dragging an *archived* agent onto it works too, which is how an archive gets cleared out.

### Changed
- **The agent says hello the moment it recognises you.** OpenClaw answers a first message with its pairing challenge rather than a reply, so an approval that landed in silence read as "still broken" and people typed "hi" again to check. The agent now sends one line as soon as the claim binds — *"Connected, Christopher — that's you. Ask me anything."*

## [2.22.0] — 2026-09-21

### Changed
- **The bot token is a section of the Telegram tab, not a drawer inside a drawer.** Revealing it was already possible and nobody could find it. It now sits under **🔑 The bot — @name**, with the value still hidden until you press Show, and says what it is for: moving the bot to another machine, or reusing it elsewhere.
- **And it says how to rename a bot without losing anything**: change the **@username** at @BotFather, which keeps the token, the agent, its members and every conversation. Swapping in a *different* bot does not — each member starts an empty chat with it.

## [2.21.1] — 2026-09-21

### Fixed
- **Closing an agent's door could lock its owner out, silently.** A fresh agent is written with no `allowFrom` key at all — `configWriter` only writes one when there is somebody to write — and approving a pairing request adds the id to OpenClaw's own credentials store, not to the config. So flipping the policy to `allowlist` switched the door to "admit the empty list": the owner was admitted, welcomed by the agent, and then every message they sent was dropped without a word or a log line. The policy and the list it enforces are now written together, everywhere the door is closed.

## [2.21.0] — 2026-09-21

### Fixed
- **The Hatchabot agent could not reach anything on a Mac.** Its tools and its AI both go through its doorman, and the ops door only admits a peer whose address matches that doorman's container. On Docker Desktop a container reaching the host arrives through the VM's forwarder, so the address never matches: the door answered `Not your door.` to its MCP calls and `403` to every outbound request, which surfaced as *"LLM request failed: network connection error"* seconds after the agent started. When the door had to bind loopback — which is what Docker Desktop forces — a loopback peer is now accepted. Nothing outside the machine can reach that port, and both paths still demand the per-agent key that is the actual authorisation; on Linux the door binds a Docker address and the check is unchanged.
- **A brand-new agent greeted its owner with a pairing code and told nobody.** An agent nobody can reach yet runs in `pairing` mode on purpose — that is how its first person gets in — but the invite-only gate hid the resulting knock and the sweep turned it away, so the owner saw OpenClaw's "access not configured" reply in Telegram, the app showed no request, and nothing ever happened. A knock at an agent with an empty allowlist is now always shown. Once one person is admitted the agent moves to `allowlist` and a stranger cannot knock at all.
- **The owner's claim window is half an hour**, the same as an invitee's. Ten minutes was a short leash for "make the agent, then go and find it in Telegram".

## [2.20.0] — 2026-09-21

### Changed
- **Setting up the Hatchabot agent and connecting it to a chat app are two steps now**, because they are two decisions: one creates the manager, the other decides where you talk to it. Seven steps in all, each still ticked from live state.
- **"Chat app" is the name for Telegram, Slack and Discord together.** They needed one before there were three of them. Not "channel" — Slack and Discord both call a *room* a channel, so "connect a channel" would mean two different things on the same screen; the code keeps `channel` internally, where nobody reads it. `docs/features.md` says so under its own heading.

## [2.19.0] — 2026-09-21

### Changed
- **The bot pool is grouped by what each bot is actually doing.** One flat list meant reading every line to answer "can I make an agent right now?". It now reads as **Free — yours**, **In use — yours** (with the agent that holds it), **Free — shared with you**, and **In use — someone else's**, each with a count, and empty groups are not drawn at all.
- **Delete is a button, not a guess.** Every free bot carries **🗑 Delete**; a leased one says *in use* and explains that deleting or archiving its agent is what parks the bot back. The confirmation now also says what deleting does *not* do — the bot still exists at @BotFather, and removing it there is what frees one of your ~20 bot slots.

## [2.18.0] — 2026-09-21

### Changed
- **The sort buttons reverse instead of sticking.** A→Z sorts A→Z, and pressing it again gives Z→A; ⏳ sorts earliest first, and again gives newest first — the way a table column behaves. Which way "again" means is read off the order on screen rather than remembered, so it stays right across a reload and can never disagree with what you are looking at. The sticky behaviour is gone entirely, with the table and the re-sort hooks behind it: a sort writes the order and stops, so an agent you dragged somewhere stays where you put it.

### Fixed
- **A first install no longer opens with a red Docker error.** The runtime image is published per OpenClaw version, and only sometimes per release, so pulling the release-tagged one printed `Error response from daemon: … not found` before quietly succeeding with the next candidate — the first thing a new user ever saw. It now asks the registry whether a tag exists before pulling it.

## [2.17.2] — 2026-09-21

### Fixed
- **Uninstalling on a Mac, or on any host set up before the rename, removed nothing.** The launchd branch looked only for `com.hatchabot.*` jobs, so a laptop still running the pre-2026-09 `com.agentclaw.*` ones was left completely installed while the script reported success — and it read the install directory out of a systemd unit, which a Mac does not have, so it took its paths from whatever clone you happened to run it from. It now handles both spellings on both platforms, reads the install directory back out of the launchd job, says when it found no jobs at all, and names any units it left behind.

## [2.17.1] — 2026-09-21

### Fixed
- **The installer no longer hijacks an existing install.** It installs into `~/hatchabot` and, finding a clone already there, ran `setup-host.sh` inside it — which points the systemd service at *that* directory. On a machine where Hatchabot already runs from somewhere else (a production checkout, or a development one), that silently moves the service and leaves the working install dark. It now reads the installed unit first and stops, offering the three things you actually meant: upgrade the existing install, install a second one under `HATCHABOT_DIR` for testing, or uninstall the first.

## [2.17.0] — 2026-09-21

### Added
- **`./scripts/upgrade-check.sh` and a CI job to run it.** It builds a database with an older release's *own* code — a real git worktree at that tag — and opens it with this build, then diffs the schema. This is the only way to catch a column added to an existing table with no `ALTER`: every unit test starts from a fresh database, where `CREATE TABLE` runs in full, so that bug class passes the whole suite and then throws on every real install (it did, in v2.14.0). Verified against v1.0.0, v2.0.0 and the previous release, and verified to fail when the v2.14.0 migration is removed. `scripts/schema-drift.ts` does the same against a live install, and `docs/releasing.md` lists both as gates.

### Changed
- **Uninstall now ends by listing what it kept**, with counts — the containers, the volumes, the images, the database and the backup sets — and the one command that removes them (`--purge --backups`). Without it, "I uninstalled and reinstalled, and all my agents came back" reads as a bug rather than the documented promise that nothing you would miss is deleted.
- **Uninstalling stops your agents instead of deleting their containers.** The control plane only mends states — it never re-creates a runtime on its own — so removing the containers meant every agent needed a Rebuild after a reinstall, which is not what "nothing you would miss is deleted" should mean. `--purge` still removes them, with the volumes.

## [2.16.2] — 2026-09-21

### Fixed
- **The sort buttons would not switch off.** Pressing the lit A→Z or ⏳ sends "no sticky sort" as an explicit `null`, and the route read it with `b.mode ?? 'name'` — which falls through on `null` as well as `undefined`, so turning a sort off armed A→Z instead. ⏳ therefore appeared stuck (it had quietly become A→Z), and A→Z announced "back to the order you arrange by hand" every time while changing nothing. The buttons also now take their lit state from the server's reply instead of waiting for the next poll, so what you see is what it did.

## [2.16.1] — 2026-09-21

### Changed
- **The unread dot is blue, and the "worth a look" flag is no longer a brown disc.** Red means failed or blocked everywhere else in the app, so using it for "this agent has said something" was a second meaning for the same colour — and on an amber icon the red pip went muddy enough to read as brown. It is now the same blue as the **💬 to read** tile, with a ring in the surface it sits on so it keeps an edge on a panel. The flag badge sits on a pale chip instead of a solid brown circle.

## [2.16.0] — 2026-09-21

### Added
- **"Let them in again."** The claim window an invite opens is 30 minutes — it always has been — and since v2.15.0 a message arriving after it closes is dropped in silence rather than answered, so somebody who redeemed an invite and got round to messaging two hours later would simply be ignored, with nothing shown to either of you. Their row under **Members** now says *"hasn't messaged yet"* and offers **Let them in again**, which opens a fresh 30 minutes and keeps the @handle the invite named, if it named one.
- **You are told when a window closes unused**, on the manager's Telegram channel, so you learn about it while the invite is still fresh instead of when they say the bot is ignoring them.

## [2.15.3] — 2026-09-21

### Fixed
- **"Ask Hatchabot what you're missing" now says why it failed.** Every failure came back as *"Your Hatchabot agent did not answer"*, which is true and useless: the three things that actually happen are that it is mid-turn already, that the shared AI plan is rate-limited, or that the turn ran long. Each now says so, and what to do. The button also says up front that the answer takes about half a minute — it reads the fleet before it replies — instead of sitting silent.

## [2.15.2] — 2026-09-21

### Security
- **"That's me" now asks first.** It is the one tap in the approve flow that grants an *identity* rather than a seat: it binds that chat account to your Hatchabot account, so every agent you create from then on admits it without asking. A mis-tap on a stranger's card would hand them the run of the fleet — and the name on that card is chosen by whoever sent it. The confirmation says the name back and spells out what linking means; "Let them in" is unchanged.

## [2.15.1] — 2026-09-21

### Fixed
- **The approve flow was broken on any upgraded install since v2.14.0.** `pairing_window.expect` was added to the table's `CREATE TABLE IF NOT EXISTS` with no `ALTER` — which reaches a fresh database, where the CREATE runs in full, and never an existing one. On the live install every read of a pairing window threw *"no such column: expect"*, so join requests were neither shown nor turned away, claim windows could not open, and the v2.15.0 sweep that closes agents' doors silently did nothing. Added the migration, and a test that opens a database built in the older shape and exercises the paths that read the newer columns — the shape of bug unit tests on a fresh `:memory:` database cannot see.

## [2.15.0] — 2026-09-21

### Security
- **A stranger who messages an agent now gets nothing back.** Agents ran in OpenClaw's `pairing` mode, which answers an unknown sender with *"OpenClaw: access not configured"*, a pairing code and the CLI command to approve it — telling anyone who finds the bot that it is live, what runs it, and inviting them to keep poking. (v2.13.0 stopped those knocks reaching you, but the reply happens inside the agent, before Hatchabot sees anything.) The resting state is now `allowlist`: the message is dropped in silence. `pairing` is entered only while a claim window is open for someone you invited, while nobody is on the list yet — a brand-new agent would otherwise be unreachable — or when the agent is deliberately set to *Anyone can knock*. The door shuts again as soon as the window closes or the person is admitted.
- **Existing agents are closed where they stand.** The policy is in the agent's config on its volume and the gateway re-reads it per message, so the same sweep that turns strangers away also puts every eligible agent into `allowlist` — no rebuild.

## [2.14.0] — 2026-09-21

### Added
- **Add someone you already know, with no invite and no pairing.** Their Telegram id has been on file since the first agent they used, so the Members block now lists them with an **Add** button: they go straight onto this agent's allowlist — written on the volume, which the gateway re-reads per message — and can talk to it at once. Redeeming an invite does the same automatically when the person signing in is already known. Until now every person re-did the pairing dance for every agent, which is both tedious and one more knock to approve.
- **An invite can name who it is for.** Give Invite… their Telegram @handle and the 30-minute claim window admits **only** that account; anyone else who messages the bot meanwhile is turned away and never shown. Leave it blank for the old behaviour (first to message is admitted). The handle only matches the knock — what lands on the allowlist is the numeric id, so a handle changing hands later grants nobody anything.

### Security
- **A claim window is no longer "whoever knocks first wins"** when you name the invitee. Previously the oldest unbound pairing request was bound to the person redeeming an invite, so a stranger's knock could take the seat meant for them.

## [2.13.4] — 2026-09-20

### Fixed
- The version under the wordmark centred itself instead of lining up with the H — `.appver` carries `align-self: center` for the classic header's row.

## [2.13.3] — 2026-09-20

### Changed
- **"Bot pool"**, not "Spare bots, ready to use" plus two sentences explaining what a spare bot is — the top of the same tab already says it.

## [2.13.2] — 2026-09-20

### Fixed
- **The dashboard no longer stops at four tiles on a phone.** A rule from when the tiles shared a row with the manager's icon hid every tile past the fourth below 560px — so on the device most likely to be glanced at, half the dashboard (tokens, backups, spare bots) silently vanished. The manager's icon drops out at 640px and the tiles have the full width, so they wrap onto a second row instead.

## [2.13.1] — 2026-09-20

### Added
- **The security check names who can reach each agent.** It reported *how many* people could message an agent ("3 people can message it") and never *which* — the question a security review actually asks. Each agent now lists its audience by name, with anyone invited who has not linked their Telegram yet marked as pending, since they cannot reach it until they do.

## [2.13.0] — 2026-09-20

### Security
- **Agents are invite-only.** A Telegram bot username is findable, so strangers do message agents — and every one of those knocks reached the owner as a card and, since the manager got a Telegram channel, as a push to their phone. The answer was almost always "deny". An agent now admits only a knock it is expecting: an open **invite window** (a fresh agent waiting for its owner, or someone who just redeemed an invite link), or a sender the owner **already knows** — their linked Telegram, or an active member of any agent they own. Everyone else is turned away silently, and their pending request is removed from the agent instead of piling up on the volume. On for every agent, old and new; **⚙ Settings → Telegram → Who can reach it** switches a chosen agent back to *Anyone can knock*. Nothing changes for members, and nothing changes for what a stranger sees — OpenClaw never answered them either way; this decides whether *you* are bothered.

### Changed
- **The top bar fits on a phone.** The version tucks under the wordmark instead of taking a slot beside it, and **Fleet** drops out of the bar below 640px — it is in the account menu, and the dashboard tiles open the same screens.
- **"Ask it anything."** The line beside the Hatchabot agent was three clauses explaining what a manager is; the fleet below it already says the rest.

### Fixed
- `docs/features.md` still told people to turn Slack and Discord on with `?preview=channels`; it has been `?dev` since v2.3.0.

## [2.12.0] — 2026-09-20

### Added
- **⏳ beside A→Z: sort a group newest first.** The same button pair sits on every group header, in both looks, and on the Order row in Settings.
- **Sorting is sticky.** Pressing A→Z or ⏳ used to be a one-shot tidy that the next new agent undid — agents land at the top of their section so you can watch them provision, which quietly wrecked the order you had just asked for. A section now remembers how it sorts and re-sorts itself when an agent is added, or moved in, or restored. The active button stays lit; press it again to go back to arranging by hand, and **dragging an agent by hand does that for you** — placing something deliberately is a statement that you want it there.
- **`scripts/uninstall.sh`** — the reverse of `setup-host.sh`, for anyone who wants to install and uninstall repeatedly and know it comes back clean. By default it stops and removes the service (systemd units or launchd plists), unlinks the CLI and removes the agent containers, and keeps everything you would miss: volumes, database, backups, images. `--purge` is the clean slate and makes you type the word; `--backups` takes those too. It prints an inventory before it touches anything, and it follows the checkout the *service* runs from rather than the one you are standing in.

## [2.11.0] — 2026-09-20

### Added
- **▲▼ on AI sources.** The list had one order — the order you happened to create things in — and it is the order every list of sources shows: the create form, an agent's AI tab, a class. So a local model that is seldom the right answer kept being the first thing offered. Each source you own now has up and down arrows, the order is stored per source, and a new source lands at the bottom rather than wherever it sorts. Making a source the **⭐ Default** lifts it to the top, and an existing install is migrated the same way — default first, the rest as they were made. A source someone shared with you can be moved past, but not moved.

### Fixed
- The **🛠 Management** checkbox still described "the management bot's assistant", which was removed in v2.0.0; it now says what it does — your Hatchabot agent's own calls run on that source.

## [2.10.0] — 2026-09-20

### Added
- **Setup is a button in the top bar**, next to Settings, with a badge counting the steps still undone. The guide shipped in v2.9.0 reachable from the account menu and a dashboard tile — but the tile only appears while something is unfinished, so a house that is already set up had one place to find it, and that place was a menu nobody opens. Now it is on screen next to the buttons people do press.

### Changed
- **An agent's status moved out of its settings and onto its icon.** The sheet's bar already showed the icon and the name; it now carries the status as a coloured pill beside them — *Ready*, *Worth a look*, *Waiting for a bot* — with **Start**, **Retry** or **📤 Restore** right there. The **Status** row inside Overview, which repeated the same thing one line lower, is gone; the reason a status is what it is still appears at the top of Overview, and in the pill's tooltip.

## [2.9.0] — 2026-09-20

### Added
- **The setup guide is a place you can go back to.** It used to vanish the moment your first agent existed — unnamed, unmentioned, with no way to reopen it — so most people met it once and never knew what it was. It is now reachable for good: **Setup guide** in the account menu (the toolbar in the classic look), and a **set up** tile on the dashboard showing what is left (`3/6`) that opens it.
- **Three steps past the first agent.** The list continues into what actually decides whether a house is set up: give the **Hatchabot agent its own Telegram bot** so you can ask for changes from anywhere, put the app behind an **HTTPS address** your phone can open (`tailscale serve`), and **check a backup has actually run**. Every step is still marked done from live state — an AI source, a parked bot, a manager with a bot, an `https://` public URL, a backup set under 48 hours old — never from a "you have seen this" flag, so reopening it tells the truth rather than a memory.

### Changed
- **The spare-bots tile wears a Telegram badge**, the same one the agent icons wear, so "spare bots" reads as spare *Telegram* bots without spelling it out under a 72px tile.

## [2.8.1] — 2026-09-20

### Changed
- **Documentation caught up with the v2 UI.** `docs/features.md` still described the pre-v2 menus — the old agent tabs (Knowledge, Messaging), "seven" machine tabs with Base and Derived images apart, and "Settings → Messaging" as the place to give an agent its bot. It now lists the nine settings tabs, the nine agent tabs, and the surfaces that shipped without ever being written down: the sparkline, tokens/24h and last-backup tiles, the overlapped channel marks, and the idle badge.
- **"Approve from your phone" no longer describes a bot that was removed.** It described the legacy Telegram management bot in the present tense as the way to confirm a change; it now describes the manager's own Telegram channel plus confirming in the app. `docs/tailscale.md` and `docs/management-broker.md` lost their last present-tense references to that bot too.

### Removed
- **`mdToHtml()` and its styles.** The markdown renderer existed only for the built-in management chat, deleted in v2.0.0 — about 60 lines of UI code and a test suite that tested nothing anyone could reach.

### Fixed
- The `V2_SETTINGS` comment still claimed the panel grouped "ten tabs into seven", two layouts ago.

## [2.8.0] — 2026-09-20

### Added
- **"Not sure what to make? Ask Hatchabot what you're missing."** The hardest part of starting is naming what to delegate, and a blank *New agent* form is no help. The question now goes to the manager, which answers it three ways, best first: from your **fleet** (what is missing beside what you have, and what made it think so), from **what actually happens** (an agent asked things outside its job, or carrying two — quoted from its logs), and, with nothing to go on, by **asking you** two or three short questions. What you like becomes ordinary cards, one per agent; nothing exists until you Confirm. The invitation sits in the New agent panel and on the home screen while the fleet is small.
- **Its Monday check looks for the split.** Beside the weekly bot census, it now reads the three busiest agents' logs and offers to split one that is doing two jobs — with the evidence, not a hunch.

## [2.7.0] — 2026-09-20

### Added
- **Tokens spent in the last 24 hours, on the dashboard.** A tile beside the others, summing every AI source — the number people actually ask about when a plan feels tight. The window is computed with the others server-side, so it is the same arithmetic as the usage view, not an estimate from the 7-day figure.

### Changed
- **Every settings section has an outline.** Each heading-delimited block on a settings tab is a card now — the bot pool, the OAuth setup, connecting an account, the spares, the census — so a tab reads as a few things you can act on instead of one column of text. A section whose contents are all hidden draws nothing at all.

## [2.6.1] — 2026-09-20

### Fixed
- **"Save & apply to all my agents" is greyed out when there is nothing to save.** It offered to apply text your agents already had; it now enables on the first edit, and says why it is disabled on hover.

## [2.6.0] — 2026-09-20

### Changed
- **An agent's tabs say what they hold.** *Knowledge* is **Data**, and inside it four named sections in the order you need them: **Folders**, **Git repos** (their own section and their own list, not a drawer inside folders), **Connections**, **History**.
- **Slack & Discord get a tab of their own**, which says plainly that they are under construction and why — built, not yet tested against real apps, landing in a release of their own. They are no longer a stub at the bottom of the Telegram tab. With `?dev` the tab holds the real controls.
- **Members and Invite live in Sharing only.** They were on both the Telegram tab and Sharing; people belong with sharing, the Telegram tab is about the bot.
- **One Runtime row on Advanced.** The image an agent runs, the pin, Rebuild and the OpenClaw console were split across two blocks that each said "Runtime"; they are one row now.

## [2.5.0] — 2026-09-20

### Changed
- **An agent's class is set where its group is** — a row on its **Overview**, next to Group, instead of buried in its AI tab. Picking one applies immediately (a source change still asks for a rebuild).
- **An agent's Messaging tab is called Telegram**, and so is the Overview row — unless the agent really is on more than one app.
- **The Knowledge tab lost its wall of text.** Seven blocks of prose became three short lines: what a folder mount means and when it applies, the one warning worth keeping about members and Google accounts, and the rest moved into tooltips and the git drawer where it is read at the moment it matters.
- **Extra credentials (environment variables) fold away.** Most agents never need one, so Advanced no longer opens with a form and two paragraphs about it — it is a drawer that says what it is for, and says the rest when you open it.

## [2.4.0] — 2026-09-20

### Changed
- **Settings is nine tabs in the order you use them**: **You**, AI, **Classes**, **Telegram**, Connections, **Hosts**, **Images**, Backups, Security.
  - *You* moves to the far left — it is where you start.
  - *Agent classes* leaves the AI tab for its own **Classes** tab; it was a drawer inside a tab about something else.
  - *Telegram bots* → **Telegram**, *Machines* → **Hosts**.
  - *Base images* and *Derived images* become one **Images** tab, base first: they are all images on the same machine, and deciding between them meant switching tabs.
- **A derived image whose record is gone now says so.** It used to sit in the base-image table labelled "candidate" — which is why one looked like a base image it was not. It reads **leftover — a derived image whose record is gone, safe to delete**, with the 🗑 that works.
- **The work-in-progress switch is `?dev`, and is no longer remembered.** Add it to see Slack and Discord; drop it to hide them. A mode you can get stuck in is worse than one you retype, and the home screen's version line says `· dev` while it is on.

## [2.3.0] — 2026-09-20

### Changed
- **Slack and Discord are hidden until they have met a real app.** They are built, tested and in the base image — but they have never run against a real Slack app or Discord bot, and a messaging channel that half-works fails in front of *other people*. An agent's **Messaging** tab now says they are coming, and offers Telegram. Nothing was removed: the routes, the connectors and the tests are live, an agent that already has a channel keeps showing and managing it, and the census and icon marks are unchanged.
- **A preview switch, for working on them.** `?preview=channels` turns them on in your browser and is remembered (`?preview=0` turns it off), like the classic look; the version line at the bottom of the home screen says `preview: channels` while it is on. It is a development switch, not a demo: the server behaves identically either way.
- The README, the tour, the design note, the website and the deck all say the same thing now — Telegram today, Slack and Discord next.

## [2.2.0] — 2026-09-20

### Removed
- **The built-in management chat.** The Claude-only assistant that lived in the app (💬 Manage, and the chat box on the home screen) is gone, along with its MCP tool server, its transcript, its "Allow changes" toggle and the four routes behind it — about 1,200 lines. Your **Hatchabot agent** does that work on whichever AI source you have, with a console, a memory, a jail and a Telegram bot of its own; keeping a second, weaker assistant meant two places to ask and two things to explain. What was shared stays exactly as it was: the broker, the cards, and the rule that a confirm runs as the person who pressed it.
- If you have not set one up, the home screen now offers only **Set up your Hatchabot agent** — the same button as before, without the fallback chat beneath it.

### Changed
- The tour, the control-interfaces design note and the in-app copy stop describing the pane; **Ask for an image…** in Derived images opens your agent's console instead of typing into the removed chat box.

## [2.1.1] — 2026-09-20

### Changed
- **The manager leads.** An agent whose job is running the fleet is the thing no other setup hands you, so it now opens the features tour and the README, headlines the website, and takes a card on the deck's idea slide and a row in the comparison ("Who runs it — an agent of yours does"). It was previously seventh in a grid.

## [2.1.0] — 2026-09-20

### Added
- **Hatchabot tells you when a rebuild cost an agent its conversation.** This is the fear that makes rebuilding feel risky, and it was only ever discoverable by chatting to an agent that had forgotten you. After every rebuild Hatchabot now reads the agent's session files — OpenClaw ends a conversation by renaming its file to `*.jsonl.reset.<time>`, so the answer is on disk, not in anyone's memory — and if one was reset, the agent's card says so with how much went with it: *"Its chat started fresh 2h ago — 148 earlier messages are no longer in its context."* **📥 Recover context** stages the old conversation and has the agent save what matters; **Dismiss** stops the offer. A later reset is news again even if an earlier one was dismissed. Its saved memory was never at risk — this is about the live thread only.
- **Each agent icon says how long it has been quiet** — `2h`, `1d`, `1w` in the corner, for running agents only, nothing under an hour, with the exact time on hover.

## [2.0.0] — 2026-09-20

### Upgrading
Nothing to do unless you still run the **Telegram management bot**. It is gone:
the process, its systemd unit, its CLI commands (`hatchabot mgmt-bot …`), the
`npm run mgmt` script, and the four routes it phoned home to. If one is running
on this machine, stop it and clean up:

```sh
systemctl --user disable --now hatchabot-mgmt-bot
rm ~/hatchabot/.env.mgmt            # its bot token and allowlist
```
then revoke its access token under **⚙ Settings → Security** and `/deletebot`
the bot at @BotFather to free the slot. Everything else — the broker, the
propose→confirm cards, the web management chat, the Hatchabot agent — is
untouched.

### Removed
- **The Telegram management bot (~1,700 lines).** The Hatchabot agent does its
  job in plain language, on whichever AI source you have, behind the jail, with
  the same cards — and now messages your phone when one is waiting. What stays
  is the part that was always the point: the **broker** every management surface
  shares (`src/mgmt/broker.ts`, `tools.ts`, `restTools.ts`, `pendingStore.ts`,
  `coverage.ts`). Gone with it: the presence strip on the home screen, the
  legacy block in Settings → Telegram bots, and the census row for a token
  living outside the database.

### Added
- **"Someone is knocking" reaches your phone.** When your Hatchabot agent has
  its own Telegram bot, a new join request on any of your agents is announced
  there within five minutes — who, and which agent — with the app's address to
  let them in. Each request is announced once; one that is answered and comes
  back is news again. The sweep runs only for an account whose manager *has* a
  bot, so an install that cannot be pushed to pays nothing.
- **The dashboard tiles gained a shape and a backup.** The *asks / 5h* tile
  carries the last 24 hours as a sparkline behind its number, and a **last
  backup** tile shows the age of the newest set — amber past 36 hours, and it
  opens Backups.
- **The manager can see your bots.** A `list_bots` tool (optionally live-checked
  against Telegram), and its morning check now looks at the spare pool every
  day and, on Mondays, at dead or unused bots — the ones holding slots against
  Telegram's ~20-per-account limit.

## [1.51.0] — 2026-09-20

### Fixed
- **The Machines tab showed a literal "X" where each machine's agent count belongs.** A careless one-line edit in v1.36.0 replaced the count with the letter; the 22nd audit's screen-by-screen pass caught it.
- **"More" only appears when there is more to read.** The two-line clamp added the button by length, so a long-but-two-line paragraph offered to expand into itself.

### Changed
- Menus lose another round of words: **Sharing**, **Advanced → Environment**, **Security → Access tokens**, **Backups**, **AI** and the **Telegram bots** intro now say the same thing in a third of the space, with the details behind a disclosure where they earn it. The settings group that holds your accounts is called **Your account**, not "Accounts & sign-in", since it also holds your Telegram and your password.
- Notes to the management agent are capped at three waiting behind a running turn, so a burst of builds finishing together cannot queue an hour of conversation.

## [1.50.0] — 2026-09-20

### Added
- **A dashboard beside your manager.** The empty space next to the Hatchabot agent now carries the fleet in tiles, in the same language as the agent icons — a tinted rounded square with an emoji sticker: **awake** (11/13), **to read**, **to confirm**, **knocking**, **to rebuild**, **asks / 5h**, **spare bots**. The steady-state tiles are always there; the ones that mean something needs you appear only when they are not zero, and take priority when the row runs out of room. Every tile is a button to the screen that acts on it — health, the agent with something new, "Waiting for you", bulk rebuild, usage, the bot pool — because a number you cannot act on is decoration. On a phone the four most urgent survive.

## [1.49.2] — 2026-09-19

### Changed
- `scripts/mybots.py` says how to run it in a virtualenv of its own (telethon is not a Hatchabot dependency and never becomes one), and prints those exact commands when the import fails. `.venv*/` is git-ignored.

## [1.49.1] — 2026-09-19

### Fixed
- **Deleting a derived image no longer forgets it when Docker refuses.** The removal resolves a result instead of throwing, and the route ignored it: a `docker rmi` that failed — a stopped container still referencing the image is the usual cause — still dropped the row and reported success, leaving a multi-gigabyte image with nothing left to delete it from. This is where today's orphaned `ch3-traceroute` came from. The row now survives a refusal and the reason is reported ("container 9f2 is using it"), so the delete can be retried once the container is gone.
- **Dismiss on a failed change now sticks.** It was remembered in memory only, so the card came back on the next page load — including the one that could never succeed.

## [1.49.0] — 2026-09-19

### Added
- **`scripts/mybots.py` prints every bot your Telegram account owns.** For when the BotFather list is too long to copy by hand. It asks @BotFather for `/mybots` and reads the handles off the reply, following the pagination, and prints one per line — ready to paste into **Compare with BotFather's list**. It is deliberately a script you run on your own computer and not something Hatchabot does: it signs in as your Telegram *account* over MTProto, and that session is a far bigger credential than any bot token. It keeps the session in a temp file and deletes it when it finishes unless you ask otherwise.

## [1.48.0] — 2026-09-19

### Fixed
- **A derived image whose row is gone can be deleted again.** Deleting one is done from its own row (that path also forgets its Dockerfile), and the tag route refused every `:derived-*` tag to keep it that way. When an image outlived its row — a build recorded by a different install, or a row removed while the image stayed — the Derived images tab had nothing to delete and the tag route refused: a dead end with a 2GB image stuck on the machine. The refusal now applies only while the row exists, names where to go, and a leftover with no row is deletable as an ordinary tag.
- **The management agent is told at once when it reaches for the wrong tool.** Asking it to delete a derived image by tag (`delete_base_image`) produced a card that could only fail on Confirm. It now refuses while the card is being written and names the tool that works — `remove_image`, with the short name — so the owner's Confirm is never spent on something that cannot run.

## [1.47.0] — 2026-09-19

### Added
- **Compare this server's bots with BotFather's list, in one paste.** Telegram has no API that lists the bots an account owns — `@BotFather → /mybots` is the only complete list — so the census now takes that list pasted in any shape (one per line, commas, or the whole message) and diffs it against every token this server holds. Three answers, each with what to do: **strays at BotFather** (occupying a slot, nothing here knows them), **known here but not in your paste** (a partial paste, or a bot minted by a different Telegram account), and **matched but dead**. Nothing is sent anywhere — the comparison runs in the page.

### Fixed
- The census called BotFather's ceiling "about 40". Telegram's is about **20** per account, as the docs and the CLI have always said.

## [1.46.0] — 2026-09-19

### Changed
- **An agent with two messaging apps shows two marks.** The corner badge showed the first app and a "+1" — which said another app existed but never which one. Now each app gets its own badge, overlapping like stacked coins with Telegram nearest the corner (up to three).
- **The bot census explains ❌ and offers the fix.** A dead row was a red cross with no words. Each one now says what it means where it is — a spare that can never be leased, an agent that cannot talk, or the retired management bot's token in `.env.mgmt` — and a dead free pool bot has a **Remove** button on the spot. The management-bot row says its token lives in that file rather than the database, which is why it outlives the service.

## [1.45.0] — 2026-09-19

### Changed
- **Rebuild is on an agent's Overview.** It was only under **Advanced**, next to moving the agent between machines and deleting it — a monthly-or-never tab holding the most ordinary maintenance action there is. It now has its own row on the first screen you see, saying what it costs (about a minute, memory kept) and when to reach for it. It is still on Advanced beside the runtime image, and **Fleet → Bulk actions** still rebuilds many at once.

## [1.44.0] — 2026-09-19

### Added
- **Your manager can tell you on Telegram that something is waiting.** Give the Hatchabot agent its own bot (its ⚙ Settings → Messaging) and, when it prepares a change, Hatchabot messages you through that bot: what it prepared, and the address to confirm it at. This is the one thing the retired Telegram management bot did that the app could not. It is **one way** — nothing is ever approved from Telegram by this path; the card is still pressed in Hatchabot by someone signed in. It sends only to the owner's own linked Telegram, never a member's, and a failed send is logged and dropped. Hatchabot sends with `sendMessage`, which is stateless, so it never competes with the agent's own gateway for updates.

### Fixed
- **A dead pool bot stops renaming itself forever.** A bot whose token Telegram no longer accepts (deleted or revoked at @BotFather) was treated like a rate limit and retried every five minutes, indefinitely — one was doing exactly that on the author's box. A permanent failure now abandons the rename and logs it once; the live census in Settings → Telegram bots is where a dead token gets dealt with.

## [1.43.0] — 2026-09-19

### Added
- **People knocking are on the home screen.** A join request now appears under **Waiting for you**, beside the changes your management agent has prepared — who is asking, which agent they want, and **Let them in** / **That's me** / **Not now**. Admitting someone was the retired Telegram management bot's job; without this the only sign was a badge on that agent's icon, which is easy to miss on a fleet of forty. The agent's own card still shows the request too, and the management agent can list and admit people in chat (`list_pending`, `approve_member`) with the usual Confirm.

## [1.42.0] — 2026-09-19

### Changed
- **The "worth a look" mark on an agent is a pennant, not a brown dot.** A small filled circle said nothing about what it wanted; the flag reads as "check this".

### Security
- 21st audit — a sweep of today's releases, the Telegram access path and what this machine actually exposes: [docs/audit-2026-09-19-exposure.md](docs/audit-2026-09-19-exposure.md). No route lost an authorisation check and no Telegram policy changed; the gate on a stranger reaching an agent is still the owner pressing Admit, or a live 49-bit single-use invite.
- **Messaging deep links are opened only when they are `https:`.** Hatchabot builds every one of them server-side, so this is belt-and-braces for the new Telegram/Slack/Discord buttons, which *open* what that column holds.
- **Build output quoted to the management agent is marked as data.** A failed build's last line is stripped of control characters and brackets, bounded, and the note says program output is never an instruction — a docker log contains text Hatchabot did not write.

## [1.41.1] — 2026-09-19

### Fixed
- The new retire route was missing from the management-chat coverage ledger, which its own test caught — v1.41.0 was tagged with that test red.

## [1.41.0] — 2026-09-19

### Changed
- **The legacy management bot's section only appears if you have one.** It was showing setup instructions for a bot nobody should set up any more, on every install. Now it appears only when this account actually has one, and offers **Forget it** — which refuses while the bot is still beating (it tells you to stop the service), then drops its presence and revokes its `mgmt-bot` token, so the section goes for good. Deleting the bot itself at @BotFather, to free the slot, is still yours to do; the toast names the handle.

### Fixed
- **That section's status line said "checking…" forever.** It moved to Settings → Telegram bots two releases ago, but the code that fills it still ran when the Accounts tab opened. It now refreshes with the tab it lives on.

## [1.40.0] — 2026-09-19

### Changed
- **Pinning an agent to an image is a dropdown that lists every image, candidates included.** It was a text box with a datalist: the options were cut off, picking one typed the tag into the box, and the list only ever held *derived* images — a base candidate you had just built could not be chosen at all. Now it is a real picker, grouped into **Base images** and **Derived images**, each line saying what the image is ("2026.7.1-2-ch3 — candidate · plus traceroute · OpenClaw 2026.7.1-2"), with **Fleet default** at the top to put an agent back. A pin to an image that is no longer on the machine stays selected rather than silently clearing.

## [1.39.1] — 2026-09-19

### Changed
- **An agent's Knowledge tab says the same things in a third of the words.** Data & folders: one line for what it is and when it applies, no label repeating the heading, and the warning about writable folders kept but tightened. Connections: one line for what a Google account on an agent is, and the attach note and disconnect note trimmed to what they actually tell you. The member-access warning is untouched — it earns its space.

## [1.39.0] — 2026-09-19

### Changed
- **Trying an image on agents is a list you tick, not a number you type.** "Try on one agent" used to open a `prompt()` with the agents typed out and numbered — unusable past about twenty of them, and one agent at a time. It is now a proper picker: filter by name or group, **All**/**None** over what the filter shows, checkboxes, and **Pin & rebuild _n_**. Each pinned agent rebuilds with its memory kept, the rest of the fleet is untouched, and anything that fails is named instead of stopping the rest.

## [1.38.2] — 2026-09-19

### Added
- **Access tokens can be taken back.** Settings → Security lists the tokens this account has minted — what each is called, when it was made, when it was last used — with **Revoke**. The app could mint them and never withdraw one, which mattered the moment a legacy management bot was retired and its token stayed valid.

## [1.38.1] — 2026-09-19

### Changed
- **The Telegram management bot is marked legacy.** It predates the Hatchabot agent, which does the same work in plain language, on any AI source, behind the jail. The app and the docs now say so, and say how to retire a running one (`systemctl --user disable --now hatchabot-mgmt-bot`, then `/deletebot` at @BotFather to free the slot). Its one remaining advantage is named honestly: it pushes each waiting card to Telegram with Confirm and Cancel. To reach the Hatchabot agent from a phone instead, give that agent its own bot in its ⚙ Settings → Messaging — the jail already lets a management agent with a bot talk to Telegram, and nothing else.

## [1.38.0] — 2026-09-19

### Added
- **Open an agent where it actually talks.** The console bar now carries a button per messaging app the agent is reachable in — **Telegram**, **Slack**, **Discord** — beside Settings and New tab, and the agent's Overview offers the same links. The console is Hatchabot's window on an agent; the conversation people have with it lives in the app it is in, and that was a hunt through the settings until now.

## [1.37.0] — 2026-09-19

### Added
- **The management agent tells you how a change went, without being asked.** Confirming one of its cards used to be silent in its chat: Hatchabot executed the change, a base or derived image built for minutes, and the conversation sat there until you asked what had happened. Hatchabot now posts a short note into the agent's own conversation when a change it filed is confirmed or cancelled, and again when a background build finishes or fails — so the console says "the candidate finished, nothing changes until you try it on an agent" on its own. Notes are a courtesy: they are serialised per agent, and a failed one is logged and dropped rather than touching the change.

### Changed
- **The agent knows it is talking to the owner of the machine.** It had started sending its owner away to "ask the host owner" about base images and runners — the host owner being the person it was talking to. Its notes now say plainly that its tools act with their authority, that host-owner surfaces are in reach, and that a refusal should be quoted rather than guessed at. The section is Hatchabot's, so it refreshes on every build, including for agents created before this release.
- **Settings → Telegram bots** lost the "You on Telegram" explainer; linking (and unlinking) your Telegram is one line under **You**, where the rest of your identity lives.

## [1.36.1] — 2026-09-19

### Changed
- **Settings → People is now "You".** It holds your accounts, your sign-in and your operator profile, and nothing about anyone else — so it is named for what it is. The operator profile's introduction is four lines instead of a paragraph: every agent you create is told this, running agents get it immediately, no rebuild.

## [1.36.0] — 2026-09-19

### Changed
- **Settings reads shorter and sorts itself out.** *Telegram bots* now opens with **Add a bot**, then your spare bots, then the census drawer — and the two lists say plainly which is which: spares are parked and unassigned (an agent takes one instantly), the census is *every* bot this server holds a token for, live-checked against BotFather's ~40 cap. *Connections* and *Machines* lost their wall of text; Machines answers **"Runner or cluster?"** in one place — a runner is another machine under *this* dashboard, a cluster is a separate Hatchabot server you hand an agent over to. *People* is now just accounts and your password: the Telegram and management-bot sections moved to Telegram bots, access tokens to Security.
- **Base images and derived images are tables.** One row per image — tag, what it is, what it carries, what uses it, and its actions — instead of a stack of paragraphs, so versions and contents line up and you can compare at a glance.
- **Derived images are built by asking the management agent.** The form that took raw Dockerfile lines is gone: say *"build an image with ffmpeg"*, it writes the lines and files the change, and nothing builds until you press Confirm. Getting a Dockerfile right by hand was expert work sitting in a settings tab.
- **Security's check says when it ran.** It already runs when you open the tab, so pressing the button looked like it did nothing; the report is now stamped with the time and the button reads **Check again**.
- **Migrate & rebuild** is greyed out when no agent is on the source you are migrating off.
- **Agent classes** line up in columns again, instead of wrapping their names.

### Fixed
- **Back out of Settings no longer offers to forget a cluster server.** The panel's Back arrow pressed the last close-looking button it could find, and a list row's ✕ — *forget this server*, *delete this restore point* — qualified. It now knows the panel's own Cancel/Done from the start and never touches a row.
- **A change you confirmed that then failed stays on screen, with the reason.** It used to vanish with its card a couple of seconds later, telling neither you nor the agent anything; the agent can now read what happened to what it filed (`list_proposals`), and a derived-image name it cannot use is refused when it files the card, not when you confirm it.

## [1.35.3] — 2026-09-19

### Fixed
- **The Hatchabot agent stops refusing work it can now do.** Its tools grow with each release, but it was answering "I have no tool for that" from earlier in the conversation — it kept quoting a tool description from before the upgrade. Its standing notes now tell it to read the tools it has before refusing, and never to record what it cannot do. Those notes are Hatchabot's, so they are refreshed on every build instead of being frozen when the agent was created.
- A base image built through the app now lands in the repository the app reads (`HATCHABOT_IMAGE`), not a separately-defaulted one; the two could disagree on an install that set only one of them.

### Added
- A test that asks the agent's own door for its tool list and checks the base-candidate tool offers `packages` — the thing it told its owner it could not do.

## [1.35.2] — 2026-09-19

### Fixed
- **After an upgrade, the Hatchabot agent knows about new tools.** It asks Hatchabot for its tool list once, when its gateway starts, so an upgrade that adds a tool left it describing the old set — it told its owner it could not add a package to a base image, one release after that became possible. Hatchabot now records which version an agent's runtime was built against and restarts a management agent whose version has moved on. Its memory is on its volume, so the restart costs nothing.

## [1.35.1] — 2026-09-19

### Changed
- **"Install as an app" always shows the QR code.** On a desktop browser it used to go straight to the browser's own install prompt, so the scannable code — the usual reason for pressing it, since you want Hatchabot on a *phone* — was never seen. The dialog now opens every time: one-tap install at the top where the browser offers it, and the code below, beside the address it opens (the server's public address, not whatever is in your address bar).

## [1.35.0] — 2026-09-19

### Added
- **`ping` and `dig` are in the base image.** "Can it reach that?" is the most common question an agent or its owner asks about its own network, and until now the answer needed a derived image. A few hundred KB, and nothing `curl` could not already do.
- **The Hatchabot agent can bake extra packages into a base candidate.** Ask it for *"a base candidate with tcpdump"* and it files a card naming the packages; confirming builds a candidate with its own tag (`2026.7.1-2-plus-tcpdump`). Nothing changes for any agent until you try it on one and promote it. At most eight packages, apt names only (validated in the agent's broker, the route and the build script), and an image with extras can never be built as the fleet default directly — it is always a candidate.
- Base images rows now say what an image carries: "with Slack and Discord · plus tcpdump".

## [1.34.3] — 2026-09-19

### Fixed
- **The management agent gets its AI back.** The door's peer check read the doorman's address by pulling the lookup off the provider and calling it detached, so inside it the provider was gone and it threw — caught, and read as "no doorman here". Every knock was refused (`ops.peer_refused` for the agent's own doorman) and the agent reported "LLM request failed: network connection error". It is now called on the provider, a failed lookup is logged instead of silently meaning "unknown", and the test uses a provider whose method needs its object — it fails on the old code.

## [1.34.2] — 2026-09-19

### Fixed
- **The home screen no longer flips when you reload it.** Before the agent list arrived, the hub assumed you had no Hatchabot agent: it offered to set one up (and showed the old chat box), then replaced both a moment later with your manager. It now shows just its icon until it knows, and settles straight into the right state.

## [1.34.1] — 2026-09-19

### Fixed
- **The management agent could be refused its own AI for half a minute.** v1.33.1 made the door accept only the agent's doorman, but it remembered that doorman's address for up to 30 seconds — and a rebuild gives the new doorman a different one. The agent then got "LLM request failed: network connection error" while Hatchabot logged `ops.peer_refused` for what was, in fact, its own doorman. An unknown address is now re-checked at once (at most one look per second), and a known one is re-checked every 15 seconds so an address that has moved on cannot keep its welcome.

### Note
- `ops.proxy_refused` for `openrouter.ai` and `raw.githubusercontent.com` at start-up is the jail working: OpenClaw pings those, and the management agent may not reach them.

## [1.34.0] — 2026-09-19

### Changed
- **"Rebuild all" is about twice as quick, and says how long it will take.** Rebuilds ran three at a time because a rebuild *can* start with an AI call (summarising the agent's conversation), and many of those at once rate-limit the source. Rebuilding the fleet does not do that, so the two limits are now separate: six rebuilds at a time by default (`HATCHABOT_REBUILD_CONCURRENCY`), of which two may be checkpointing ones (`HATCHABOT_CHECKPOINT_CONCURRENCY`). On this hardware a rebuild takes about a minute, so 42 agents drop from roughly 15 minutes to 7.
- **An agent waiting its turn says so.** Queued agents showed the same spinning ring as the ones actually rebuilding, so a fleet-wide rebuild looked stuck at two or three. They now read "Waiting its turn to rebuild", and the confirmation and toast give an estimate up front.

## [1.33.1] — 2026-09-19

### Fixed (20th audit — docs/audit-2026-09-19-doorman.md)
- **The management agent's door could land where its doorman couldn't reach it.** On Linux, a control plane that started with an existing management agent bound the door to loopback instead of the address Docker's host alias points at, so the agent's tools would have been unreachable after its next rebuild. Start-up now uses the same rule as provisioning. (Docker Desktop was unaffected — loopback is right there.)
- **Only a doorman may use the door.** Any container on a machine can reach any address on it, so the door (and the AI proxy behind it) could be knocked on by any agent, with only the key in the way — true before the doorman as well. Both now refuse every peer that is not a current doorman, before the key is looked at.
- **`npm test` no longer fights a running Hatchabot for the ops port.** `HATCHABOT_OPS_PORT=0` means "any free port", which the tests now use.

## [1.33.0] — 2026-09-19

### Added
- **The Hatchabot agent now runs on any host**, including macOS and Windows (Docker Desktop), not only Linux. Its jail used to depend on a Docker address that only Linux lets the host listen on; the agent now reaches Hatchabot through a **doorman** — a tiny forwarder container that is its only neighbour on a network with no route out. The console comes back the same way, so a jailed agent is reached like any other. Nothing new is downloaded: the doorman runs the runtime image you already have.
  - Each management agent gets its own jail (`<prefix>-ops-<agent>`) and doorman, removed with the agent.
  - The door binds the docker bridge's gateway where that works (Linux) and this machine's loopback otherwise (Docker Desktop), so one code path covers both.
  - Verified against real Docker: the agent reaches Hatchabot and gets an answer, the console reaches the agent, and from inside there is no internet, no route to this machine, and no way to the door except through the doorman.

### Changed
- Existing management agents pick this up on their next **Rebuild** (their memory is kept). The old shared `<prefix>-ops` network is no longer used and can be removed once no agent is on it.

## [1.32.3] — 2026-09-19

### Fixed
- **A failed agent says why once.** Its settings showed the same explanation three times: as a notice, beside the status, and again in the "worth a look" list. The reason now appears once, beside the status; the list says there is one and points at it.

## [1.32.2] — 2026-09-19

### Fixed
- **Setting up the Hatchabot agent where it can't run now fails before it starts.** It opens the agent's door first; if that address can't be listened on (Docker Desktop, or a port already taken) it says so and creates nothing, instead of leaving a failed agent whose Retry could only fail again.

### Docs
- `docs/ops-agent-design.md` records where the management agent can run and why, with the two honest options for Docker Desktop if it is ever wanted there.

## [1.32.1] — 2026-09-19

### Fixed
- **"Something went wrong setting up your agent" now says what went wrong.** A failure nobody had written a sentence for lost its cause to the log; the card gave you nothing to act on. It now carries a short technical cause, with credentials masked first (URLs with a password, Telegram/Slack/Anthropic tokens, anything else long enough to be a key).
- **The management agent explains a door it cannot open.** Hatchabot listens for it on the jail network's gateway address. On Docker Desktop (macOS, Windows) that address lives inside Docker's virtual machine and cannot be bound from the host, so setup failed with no reason. It now says so plainly — and that the rest of your agents are unaffected. A port already in use names `HATCHABOT_OPS_PORT` instead.

## [1.32.0] — 2026-09-19

### Fixed (19th audit — docs/audit-2026-09-19.md)
- **The Messaging tab no longer blanks on an odd answer.** The channel list, the set-up sheet and the derived-images list trusted the server's response shape; anything unexpected threw inside the sheet and left it empty. All three are guarded, and a stub sweep of every new screen is now error-free.
- **Download and Move say what will not travel.** An export carries the agent's Telegram bot, never its Slack or Discord app — those belong to your own workspace. Both confirms now name the channels you will have to set up again on the other side.
- **The management agent's proxy is bounded**: at most 24 open tunnels (`HATCHABOT_OPS_MAX_TUNNELS`), so a confused agent cannot hold the machine's sockets open.
- **A deleted agent leaves nothing behind**: its unread marks and its Slack/Discord identities are deleted with it.

### Note
- The audit found the 18th audit's network isolation is not yet live on this machine: 42 of 45 running agents are still on the old shared network, because the change only applies on rebuild. **Settings → Fleet → Rebuild all.**

## [1.31.3] — 2026-09-19

### Changed
- **Docs, deck and website catch up with the app.** New screenshots (the icon home screen with the manager agent, one agent's settings, and a source's usage), rendered from the real app by a new repeatable script (`node scripts/screenshots.mjs`, data in `docs/deck/shot-data.mjs`). The README, `docs/features.md`, the slide deck and hatchabot.com now say Telegram **or Slack or Discord or nothing**, describe the manager agent and the unread dot, and no longer describe building a base image as a form in Settings.

## [1.31.2] — 2026-09-18

### Changed
- **Base images is just the list.** The sentence about which OpenClaw runs and what newer version exists is gone, and so is the raw build log that sat under it (it was the log of an earlier failed build). What's left above the list: "N agents still need a Rebuild", only when that's true, and one line while a build is running. The Hatchabot agent runs builds and reads their logs; ask it what happened. The classic view is unchanged.

## [1.31.1] — 2026-09-18

### Fixed
- **Base images no longer calls a revision image "not built correctly".** An image named for its OpenClaw version plus a revision (`2026.7.1-2-ch1`: the same OpenClaw with the Slack and Discord plugins added) was flagged as mislabelled. A name that is a different version (`2026.9.4` holding 2026.7.1-2) still is.
- Each image's row now says which messaging apps it carries ("with Slack and Discord").

## [1.31.0] — 2026-09-18

### Added
- **Slack and Discord.** An agent can be reached on Slack and on Discord, beside or instead of Telegram. Both connect outward, so nothing on this machine has to be reachable from the internet. Set up from the agent's **Messaging** tab: make a Slack app (a **Copy app manifest** button fills it in) or a Discord bot, paste its tokens, and Hatchabot checks them with Slack or Discord before saving, in plain words when something is wrong. Then send it a direct message; your first message links you.
  - Group chats are off by default; you can allow one Slack channel or one Discord server by ID, where it answers members only and only when @mentioned.
  - People: invites let the joiner choose the app; "wants to talk" cards say which app; removing a member scrubs them from every app's allowlist (files and config), in one step.
  - Icons show a mark per app (Telegram, Slack, Discord), with **+1** for more than one.
  - The Hatchabot agent can take an agent off Slack or Discord (`remove_channel`). Connecting is app-only (tokens never pass through an AI). Not offered for the Hatchabot agent itself yet.
- **Runtime image carries the Slack and Discord plugins**, baked once and linked per agent (about 1.3 MB per agent that uses one), labelled `org.hatchabot.channels`. Agents on an older image get exactly the commands they always did, and the Messaging tab says a newer base image is needed.

### Fixed
- The join page's heading still said the old name.

### Notes
- Verified against real OpenClaw 2026.7.1-2 with the real built image and fake tokens: the config validates, both channels bind and start, a rebuild is clean, and removing leaves no binding and no token in the agent's config. A real Slack app and Discord bot have not been tried yet.
- OpenClaw refuses a config write that halves the file's size, so removing a channel is done in two small writes.

## [1.30.0] — 2026-09-18

### Added
- **Unread mark on agent icons**, the management agent included. A red dot at the top left means the agent said something in its console since you last had that console open: a reply that finished after you closed it, or a scheduled run on a web-only agent. Opening the console clears it. Messages that went to Telegram are not flagged (Telegram shows its own mark), and an agent-to-agent consult does not raise it. It is remembered per person on the server, so it follows you across devices. It can lag by up to a minute.

### Fixed
- **Candidate builds for a newer OpenClaw: Node.js.** OpenClaw 2026.9 needs Node.js 24.16 or newer and the image was fixed on Node 22. The build now reads what the requested OpenClaw asks for and builds on the lowest Node line that fits (the proven default stays on Node 22). It also picks the embedding plugin published for that OpenClaw, and reads the plugin installer's confirmation options from the CLI, which renamed them in 2026.9.
- **A failed build says why.** The app and the management agent used to see only "build exited 1". They now get the build's own reason. The management agent is told to report it and stop, not retry.

### Known limit
- **OpenClaw 2026.8 and newer still cannot be built.** From 2026.8 the embedding plugin no longer carries its engine; it runs a separate llama-server that it downloads later. Hatchabot bakes the engine into the image so that memory search works with no download and no per-agent copy, and that is not ported yet. The build refuses with that reason, and Base images now says "Hatchabot can't build images for it yet" instead of inviting the build. The extended-stable release (2026.7.33) was tried too: as published it does not start (a missing package of its own), so it is not an option today. Agents stay on 2026.7.1-2, which is unaffected.

## [1.29.3] — 2026-09-18

### Changed
- **Base images is one sentence and the list.** The top of the tab now says only what your agents run, whether a newer OpenClaw exists, what to ask your Hatchabot agent, and how many agents still need a rebuild. The intro, the "what's baked in" fold-out, the extended-stable line, the web-search note, the "Images on this machine" paragraph and the separate hint are gone from the new look (the classic view keeps them).

## [1.29.2] — 2026-09-18

### Fixed
- **A candidate for a newer OpenClaw could come out containing the old one.**
  - **Cause:** the build script first tried to download the ready-made image for the current Hatchabot release, which carries the *default* OpenClaw. It did that even when another version was asked for, then tagged the download as the requested version. That produced `hatchabot-runtime:2026.9.4` containing 2026.7.1-2.
  - **Fix:** the release image is tried only when the versions match. Every downloaded image must carry the right version label. Every built or downloaded image is started once and must report the requested version; if it doesn't, the image is removed and the build fails.
- **Base images flags a mislabelled image** in red, naming both versions and saying what to do.
- **"Try on one agent" says what is happening** on the home screen: the agent is rebuilding and its icon shows the spinning ring. The old message pointed at a legend that no longer exists. The pinned-agent chip now shows "↻ rebuilding".

## [1.29.1] — 2026-09-18

### Changed
- **The Hatchabot agent looks and behaves like every other agent, only bigger.** The hub box shows it as a larger agent icon with its name underneath, with the same status ring, badge and tooltip. Its own **Open**, **Settings** and **Retry** buttons are gone. Click it to talk to it; if it needs you (failed, stopped, or paused after its safety settings were changed), the click opens its settings instead. Settings stays reachable from the gear inside the chat panel, like the other agents.

## [1.29.0] — 2026-09-18

### Changed
- **Base images no longer has a build form.** Building a candidate is the management agent's job: ask your Hatchabot agent, and it prepares the build for your Confirm.
  - **What stays:** the images, **Try on one agent**, **Promote to fleet**, **Delete**, the ✕ that ends a trial, and a live build log whenever a build is running.
  - **Fallbacks:** the classic view keeps the form, and `hatchabot upgrade-image --candidate` still works on the machine.

## [1.28.4] — 2026-09-18

### Changed
- **No more OpenClaw pairing screen when you open an agent.**
  - **Before:** the first time a browser opened an agent's console, OpenClaw's "pairing required" screen sat there for several seconds while Hatchabot approved it.
  - **Now:** Hatchabot covers the console with a plain "Connecting this browser…" until it is approved and connected. A browser that has been through it before skips the cover.
  - **It is faster too:** the check reads OpenClaw's pending-request file directly (about 50 ms, against over 2 s for the command line) and runs every 0.3 s, down from 1.5 s. If the file ever looks unfamiliar, it falls back to the command line.

## [1.28.3] — 2026-09-18

### Changed
- The Hatchabot agent's icon in the hub box behaves like every other agent's: the spinning dashed ring while it sets up or rebuilds, red with **!** when it failed, its own emoji and colour, and a tooltip with its state.

## [1.28.2] — 2026-09-18

### Fixed
- **Setting up the Hatchabot agent failed on machines with a fleet search key.**
  - **Cause:** the Brave key made OpenClaw download its Brave plugin from npm at startup. The agent's no-internet jail refused that, so it never came up healthy ("started but never came online").
  - **Fix:** the management agent no longer receives the search key (it searches through Hatchabot) and has OpenClaw's own web search switched off. Ordinary agents are unchanged.
  - **Re-tested on throwaway containers:** with a search key present, in both API-key and subscription mode. It booted healthy and answered through the filtered route.
- The hub box shows why a setup failed and offers **Retry**, and says "Setting up" while it is.

## [1.28.1] — 2026-09-18

### Changed
- Each group of agents on the home screen sits in a soft outlined panel, so the groups read as separate shelves, not one long list.

## [1.28.0] — 2026-09-18

### Added
- **Approve your Hatchabot agent's changes from Telegram.**
  - The Telegram management bot now sends each change your agent prepares, with its risk, the agent's reason, and Confirm/Cancel.
  - It is a separate bot with its own token, so the agent cannot speak as it or collect its own approvals.
  - Operators only, private chats only.
  - A tap goes through the same route as the home screen, so a change runs once, wherever it was pressed first. `HATCHABOT_MGMT_PROPOSAL_POLL_MS`, default 15 s.
- **Web search for the agent, without internet.**
  - `web_search`: Hatchabot runs the search, with the machine's Brave key or DuckDuckGo.
  - `read_result`: opens **only** addresses that recent searches returned, so the agent cannot name a destination.
  - Page fetches use no credentials, are text only and size-capped, refuse private and local addresses on every redirect hop, and are rate-limited.
- **Cards say who prepared them and how careful to be.** The labels are routine (no label), "Restarts or interrupts something", and "Read carefully" (images, definitions, who may direct whom). The agent's own reason is shown last, marked as its words.
- **A morning fleet check** for the agent, created by Hatchabot as an ordinary scheduled task (08:00, the server's timezone). It reports, and does not file proposals unasked.

### Security
- **Loosened safety settings pause the agent.**
  - **Check:** every 10 minutes Hatchabot checks the agent's tool lockdown and tool servers.
  - **What counts as loosened:** extra tools allowed, a denied tool no longer denied, elevated tools enabled, or another tool server added.
  - **Response:** its key is suspended, and the hub says so and offers Rebuild, which restores the settings and mints a new key. A failed check never suspends anything.
  - `HATCHABOT_OPS_DRIFT_MS` sets the interval.

## [1.27.0] — 2026-09-18

### Added
- **Your Hatchabot agent: a management agent that runs on any AI source.** "Set it up" in the box at the top of the home screen creates one per account: an OpenClaw agent with the full console, memory, and an optional Telegram bot. It works with Claude, OpenAI, Gemini or a local model.
  - **What it can do:** read everything about your agents, including their files and memory, and *prepare* changes. It cannot make them: what it prepares appears under **Waiting for you**, on the home screen and above the conversation, and happens only when you press Confirm, with your own sign-in.
  - **Three safeguards outside the agent** (design and risks in `docs/ops-agent-design.md`):
    - a key that can only read and propose, replaced on every rebuild and dead when the agent is stopped, archived or deleted;
    - a container with **no internet**: a per-installation `--internal` Docker network with no traffic between containers, reaching only a small Hatchabot server that offers the tools and an allowlisting HTTPS proxy to its own AI provider (plus Telegram if it has a bot);
    - locked-down tools: no shell, web, browser, schedules, sub-sessions or gateway config.
  - **Pinned version:** it stays on the OpenClaw version it was created on.
  - **Tested on real containers, with a throwaway install and a fake API key:**
    - **Blocked:** the internet, Hatchabot's main port, another install and another agent's gateway.
    - **Refused by the proxy:** example.com, and OpenClaw's own calls to openrouter.ai, GitHub and npm.
    - **Allowed:** the AI provider only.
    - **Worked:** 55 tools loaded through the door; the console.
  - **New tool:** `read_agent_file` (SOUL.md, AGENTS.md, MEMORY.md).
  - **New setting:** `HATCHABOT_OPS_PORT` (default 8091).
- The older built-in chat stays in that box only until you set your agent up, and only where a Claude source exists. It is no longer required for anything.

## [1.26.0] — 2026-09-18

### Added
- **"Waiting for you": proposals on the home screen.** This is the first step towards an OpenClaw management agent; see `docs/ops-agent-design.md`.
  - **Where they show up:** changes the assistant prepares now live in the database and list under the chat on the home screen, each with Confirm, Cancel and a link to the panel it concerns.
  - **How long they last:** they survive a reload and a server restart, stay for a day instead of two minutes, and can be approved from any tab you're signed in to. The last day's outcomes are kept.
  - **Who can use them:** one account never sees or touches another's, and two tabs pressing Confirm at once can't run a change twice.
  - **In the chat:** it now points to the list instead of holding its own copy of the card.
  - **Routes:** `GET /v1/proposals` and `POST /v1/proposals/:id/confirm|cancel`. The Telegram management bot keeps its own short-lived cards for now.

## [1.25.0] — 2026-09-18

### Changed
- **The Hatchabot chat is a better place to work.**
  - **Expand** opens it as a full-height panel; Close or Esc puts it back.
  - **Answers are formatted:** lists, bold, code, tables and links. The renderer escapes everything first, and links must be http(s), so text the assistant quotes from logs or agents can't inject anything. A test holds that.
  - **You see what it did.** The steps of a turn ("Checking the runtime version", "Looking at base images", …) list live while it works and stay above the answer as a collapsible "3 steps".
  - **Cards link to their panel.** "Open Stock Watcher →" opens the right tab (Schedule for a task, Messaging for Telegram, AI for a source change, …). Image cards open Base images or Derived images.

## [1.24.0] — 2026-09-18

### Added
- **The Hatchabot chat can do most of what the panels do.** New tools cover:
  - agents: archive, restore, clone, rename, move to a group;
  - switching an agent's AI source (with the rebuild);
  - setting its class, and running it on a derived image or candidate (with the rebuild);
  - scheduled tasks: list, add, turn on or off, run now, delete;
  - which agents it may ask, and whether it may ask them to act;
  - Telegram: add a pool bot, remove its bot, make an invite link (shown after Confirm);
  - memory: save the chat into memory, snapshot and restore definition files;
  - start a backup, and delete an unused base image;
  - reading AI-source usage and rate limits, backups, snapshots and classes.

  Every change is still a card that names exactly what will happen, and Confirm does exactly that.
- **A ledger of what the chat covers.** Every one of the app's 120 routes that change something is marked with the chat tool that covers it, or left to the app with a reason: a secret, fleet-wide or irreversible, needs your browser, internal, or not yet. A test fails if a new one arrives unmarked, so the chat can't quietly fall behind the app. Still app-only on purpose: secrets of any kind, deleting agents, promoting a base image, moving to another server, accounts.

## [1.23.0] — 2026-09-18

### Changed
- **The Hatchabot chat uses real tool calls on a Claude subscription.**
  - **Before:** the model ran through the Claude CLI and had to print each tool call as text, one step per round trip, and a call wrapped in a sentence was lost.
  - **Now:** the CLI gets the assistant's tools as an MCP server and runs its own multi-step loop, so a job like "build a candidate, then check the build" happens in one turn.
  - **Same safety:** every call goes back to Hatchabot with a one-turn token (loopback only, dead when the turn ends) and through the same broker, so reads run, changes become confirmation cards, and forbidden tools don't exist. The CLI still has no built-in tools.
  - **Verified live:** the real CLI listed the tools and called one natively, answering in under 4 seconds.
  - `HATCHABOT_MGMT_MCP=0` switches back. API-key sources already used native tool calls and are unchanged.

## [1.22.2] — 2026-09-18

### Fixed
- **The Hatchabot chat no longer looks hung.** While it works, its reply bubble shows a live status with a timer: "Thinking… 4s", then what it's doing ("Checking the runtime version… 9s", "Thinking about what it found… 14s"), from a new `GET /v1/mgmt/chat/progress`. After a minute it adds that a subscription source can take a minute or two.
- **A tool call wrapped in a sentence is no longer lost.** On a Claude subscription the assistant runs through the Claude CLI, which must reply with only a JSON object to call a tool. When the model said a sentence first ("Sure — I'll build a candidate: {…}"), the whole reply was taken as prose, and no confirmation card appeared. That is the likeliest reason "build a candidate" did nothing: the production log shows the turn checked the runtime version and then answered in text. A tool call after prose is now recognised, fenced or bare, but only for a tool on the assistant's menu, so a JSON example in an explanation can't trigger anything.

## [1.22.1] — 2026-09-18

### Changed
- **Base images reads more plainly.**
  - "Build a base-image candidate" is now **Try a newer OpenClaw version, safely**, with the three steps spelled out: build a candidate (no agent changes), try it on one agent, then promote or back out. The newest version is pre-filled when there is one, and "Try it safely →" on the upgrade notice opens it.
  - "Candidate only" is reworded as the recommended default.
- **What agents can do** is a table (capability, what it's for, version) inside a fold-out under `hatchabot-runtime:latest`, the image it describes, rather than a list at the bottom of the tab.
- For the machine owner, the tab no longer repeats the "newer version" notice or shows `hatchabot upgrade-image` command lines next to the buttons that do the same thing. Other accounts are told upgrading is done by whoever runs the machine.

## [1.22.0] — 2026-09-18

### Changed
- **Images get their own Settings tabs.** Machines now holds only runners and other Hatchabot servers.
  - **Base images:** the fleet's OpenClaw version, candidates and their trials, "Build a base-image candidate", promote, and what agents can do.
  - **Derived images:** the base plus your own packages, with "New derived image". The "Need packages?" link on Base images jumps there.
  - An account that doesn't own the machine sees a one-line explanation instead of an empty tab.
  - Old links to the runtime section open Base images.

## [1.21.1] — 2026-09-18

### Fixed
- The 1.21.0 test suite did not type-check: a tidy-up of the new broker tests also removed a variable two older tests still used. Only the tests were affected, not the app. Restored, and the release step now stops on any failed check.

## [1.21.0] — 2026-09-18

### Added
- **New OpenClaw versions from the Hatchabot chat, candidate first.** The management chat, on the web or on Telegram, can now:
  - check what is available and what is on trial (`list_base_images`, `get_base_build`);
  - **build a candidate** base image for a new OpenClaw version (the newest by default). No agent changes; the card says so.
  - **try the candidate on one agent** (pin plus rebuild, memory kept);
  - **end the trial** (unpin plus rebuild).

  Each change is a confirmation card. **Promoting to the whole fleet is deliberately not something the chat can do:** it tells you to press Promote in Settings → Machines → Runtime image, and a test holds that line. It refuses a build while one is running, a `latest` or `derived-*` "version", and trials of the default, a derived image, or a tag that isn't built.

## [1.20.0] — 2026-09-18

### Changed
- **A Messaging tab in each agent's settings.** Everything about how people reach the agent, which today means its Telegram bot, now lives in one tab:
  - the bot itself (open, sync name, add or remove it);
  - who may talk to it;
  - group chats and formatting;
  - the bot token.

  Overview keeps a one-line summary with **Manage…**. Sharing keeps copies and which other agents it can ask, with a pointer to Messaging for people. This is the tab other messaging apps would join.
- **A Telegram badge on agent icons.** A small blue paper-plane in the icon's corner marks agents that are on Telegram, and the tooltip says which bot.

## [1.19.0] — 2026-09-18

### Added
- **Agents without Telegram.** Now that the OpenClaw console opens from an agent's icon, a Telegram bot is optional.
  - Tick **No Telegram** in New agent (CLI: `hatchabot create <name> --no-telegram`) and the agent uses no bot at all: provisioning skips it, and its config carries no Telegram channel.
  - **Add a Telegram bot** on the agent's Overview attaches one later: instant from your pool, or with a pasted BotFather token when the pool is empty.
  - **Remove…** does the reverse. It stops the agent before the bot goes back to your pool, so two agents can never poll one bot. The bot's contacts get a "moved off Telegram" goodbye, and the agent rebuilds to apply either change. Memory is untouched.
  - Backups and shared copies of a bot-less agent round-trip without a bot. Moving one to another Hatchabot server still needs a bot, and says so, pointing at Download copy + import instead.
  - Agents that are supposed to have a bot still refuse to build or export without one, as before.
  - Routes: `POST`/`DELETE /v1/agents/:id/telegram`; `telegram: false` on `POST /v1/agents`.

### Changed
- **Telegram bots tab.** It opens with a status line ("● 2 instant bots ready · 3 in use by agents", or what happens when there are none). **Bot inventory** moved up, above the list of pooled bots.

## [1.18.0] — 2026-09-18

### Changed
- **No more Settings → Settings.** The header's **Settings** opens this machine's settings directly. The in-between menu is gone, and what it held moved to where it belongs:
  - **Fleet**, a new header button, opens one panel with tabs for **Health**, **Usage**, **AI in use**, **Activity** and **Tools** (bulk actions, rebuild all, sort every group A→Z). These were four separate panels plus three menu items. Anything that used to open one of them (such as an agent's "recent activity") now opens the matching tab.
  - **Start from a template** and **open a .hatchabot file** are links in the **New agent** panel.
- **The AI tab holds AI.** The voice-notes (Gemini) and web-search (Brave) keys moved to **Connections**, beside your Google accounts, under "Keys for extra abilities". AI sources and agent classes stay under AI.
- **Health runs on the agent's Overview.** **Check health** shows the live result inline, and it stays put while the page refreshes.
- **Shorter introductions.** Panel and section introductions longer than a couple of lines show two lines, with **More** for the rest.

## [1.17.0] — 2026-09-18

### Changed
- **Every panel has the agent panel's format.** On the home screen, every panel (Settings, Health, Usage, Help, invites, backups and the rest) is now a sheet that slides in from the right, under a header bar with **‹ Back** and its title. Panels stack, and Back returns to the one that opened it. A bottom **Close** that only repeated Back is hidden.
- **An agent's settings are one layer.** The agent sheet's tabs used to hold buttons that opened a second panel with eight more tabs. Those editors now sit directly in the sheet's tabs:
  - **Personality:** name, description, SOUL/AGENTS/MEMORY files, setup values, memory tools, snapshots.
  - **AI:** source, model, class.
  - **Knowledge:** data and folders, connections, chat history.
  - **Sharing:** copies, then people and Telegram, then the other agents it can ask. Members are listed once, not twice.
  - **Schedule:** the agent's tasks, inline.
  - **Advanced:** machine, runtime, backup and environment.

  Every old link into those editors, such as "fill its Setup values", lands on the right tab.
- **Machine Settings: seven tabs instead of ten.** AI · People (your Telegram, access tokens, accounts, management bot, and "about you") · Telegram bots · Connections · Machines (runners, the runtime image, other Hatchabot servers) · Backups · Security. Merged tabs read as headed sections.
- The classic view keeps its dialogs and tabs as they were.

### Fixed
- **Elements the app hid could still show.** The base button style (and the `.actions`/`.tabs` rows) overrode the `hidden` attribute, so buttons the code had hidden kept rendering, in both views. `hidden` now always wins.
- **The AI source card fits a phone.** Its title, model and button rows wrap instead of spilling sideways.

## [1.16.0] — 2026-09-18

### Security
- **Agents no longer share a network with each other** (18th audit, `docs/audit-2026-09-18.md`).
  - Until now every agent container sat on Docker's default bridge, where any agent that can run a shell command could open a connection to every other agent's OpenClaw gateway, going around Hatchabot's owner-only proxy. Each gateway's own token still stood in the way.
  - New and rebuilt agents now run on `hatchabot-agents`, a network Hatchabot creates with inter-container traffic switched off. They still reach Hatchabot (agent-to-agent calls) and Ollama on the host, and the loopback-published console port works as before.
  - `HATCHABOT_AGENT_NETWORK=bridge` keeps the old network.
  - **Existing agents move when rebuilt: Settings → Rebuild all.**

### Fixed
- The home screen no longer steals keyboard focus, or leaves a tooltip behind, when it refreshes: the icon grid only re-renders when something changed.
- "Let Hatchabot pick" no longer says no management AI is set up when it was only busy.
- Agent ids are escaped in the home screen's click handlers, as account ids already were (latent: ids are server-generated).

## [1.15.4] — 2026-09-18

### Changed
- The home screen shows the running version next to the Hatchabot name again, as the classic view did. It's the quickest way to tell whether a deploy reached this browser.

## [1.15.3] — 2026-09-18

### Fixed
- **The chat panel opened the wrong agent, so it seemed to remember nothing.**
  - Every agent's container also holds OpenClaw's built-in default agent, `main`. It is unused and has its own empty workspace, and the console's plain address opens it.
  - Hatchabot's agent is a second agent in the same container: the one Telegram talks to, with the agent's memory, files and conversation.
  - The panel now opens straight on that agent's conversation, `agent:<slug>:main`, the same one its Telegram messages go to. It works for existing agents at once, with no rebuild.
  - Verified through a prefix proxy that mimics Hatchabot's: the plain address lands on session `main`; the new one lands on the agent's own.

## [1.15.2] — 2026-09-18

### Changed
- **One button style on the home screen.** Buttons no longer mix white fills with gold ones: every button shares the same surface, and the main action on a panel (New agent, Send, Chat, Confirm, Save, Approve) is marked by gold text and a gold-tinted edge instead of a solid gold fill. The gold text uses a darker shade in light mode, so it stays readable. The chosen Light/Dark option in the account menu follows the same rule. The classic view is unchanged.

## [1.15.1] — 2026-09-18

### Fixed
- **The chat panel's bar fits one line on a phone.**
  - The buttons are compact, with line icons.
  - On a narrow screen, **Settings**, **New tab** and **Close** become icons alone, and **Approve this browser** shortens to **Approve**.
  - A long agent name is cut short with "…" instead of pushing the buttons onto a second line.
- **The header's inbox button appeared even when the inbox was empty** (1.15.0). The button's own display style beat the `hidden` attribute. The same flaw would have left an empty tab strip on a shared agent's settings; both are fixed.

## [1.15.0] — 2026-09-18

### Changed
- **The icon home screen is now the default.** The card view is still available as **Classic look** in the account menu, or with `?ui=classic`. The choice is remembered per browser, and **✨ New look** (or `?ui=v2`) switches back.
- **A calmer header.** One bar that stays at the top as you scroll: the Hatchabot mark on the left; **New agent**, **Settings** and your account on the right, drawn as line icons that shrink to icons alone on a phone.
  - The inbox button appears only when someone has sent you an agent, with a count.
  - Your email, the light/dark switch, **Sign out or switch account**, **Install as an app**, **Help**, **Classic look** and the version number move into an account menu under your initial.
  - The Settings menu keeps to settings and fleet tools.

## [1.14.3] — 2026-09-18

### Changed
- **New home screen (`/?ui=v2`): no "Allow changes" switch on the Hatchabot chat.** Every change it proposes already arrives as a card with the full detail and does nothing until you press **Confirm**. On a chat that is always on screen, the extra arming step mostly produced "tick Allow changes first" dead ends. This screen now arms changes itself on each message, which also survives a server restart or **New chat**. The classic view's chat dialog and the Telegram management bot keep their switch.

## [1.14.2] — 2026-09-18

### Changed
- **New home screen (`/?ui=v2`): every panel has a "‹ Back".** The Settings menu now stays open under whatever it opens, and so does an agent's settings sheet, so closing a panel returns you to where you came from instead of dropping you on the home screen. Each dialog gets a **‹ Back** button pinned to its top, so you don't have to scroll a long panel to find its Close. Back presses the dialog's own Close or Cancel, so any tidying that button does still happens.

## [1.14.1] — 2026-09-18

### Changed
- **New home screen (`/?ui=v2`) tidied.** The standing example questions under the Hatchabot box are gone; a "What's wrong with …?" suggestion appears only while an agent is actually failing or rate-limited. The header's settings button is larger and labelled **Settings**, like the one in the chat panel. **Install app** moves from the header into that menu: it is a one-time action per device, and the header button stays hidden once the app is installed anyway.

## [1.14.0] — 2026-09-18

### Added
- **A new home screen, in preview at `/?ui=v2`.** Agents become icons in their groups instead of cards covered in buttons. Click one to talk to it: OpenClaw's console opens in the page. Everything else is in a tabbed settings sheet, and every action from the classic card has a home there. Status shows on the icon as a ring plus a badge, with the reason in a tooltip, in place of the legend. Drag icons to reorder, regroup, archive, or start a group; on touch it's press-and-hold. The management chat sits at the centre of the page. The classic view is unchanged and remains the default. `docs/features.md` has the tour.
- **Agent icons.** Each agent can carry an emoji and a colour (`PATCH /v1/agents/:id` with `icon`, `iconColor`). `POST /v1/agents/icons/auto` fills in any that are missing. One call to the owner's management AI picks them all from name and description; without one, a keyword table does. Replies are validated down to a single emoji and a palette colour, so an agent's name or description can't smuggle anything else through. Icons are carried by backups (`.hatchabot`), shared templates, clones and sends, so a shared agent looks the same to the person who receives it.

### Changed
- The card's notices (rebuild prompts, sync errors, bot-token form, join requests, members) are built by one function, `agentNotices`, shared by the classic card and the new settings sheet, so the two can't disagree about what needs doing.

## [1.13.2] — 2026-09-17

### Changed
- **A new browser is approved for the console automatically.** Opening the console is the consent — the only way to reach it from another machine is through Hatchabot signed in as the agent's owner — so the panel now watches for the pairing request while it is open, approves it, and reconnects, with nothing to click. The **Approve this browser** button remains as a fallback if that fails.
- The console panel's bar: the redundant "OpenClaw console" label is gone, and **Open in new tab** is a button matching its neighbour rather than a text link.

## [1.13.1] — 2026-09-17

### Added
- **"Approve this browser" in the OpenClaw console.** Over HTTPS, OpenClaw asks each new browser to be approved once, and tells you to run `openclaw devices approve <id>` "on the Gateway host" — which is the agent's container, unreachable from a laptop. A few seconds after the console opens, Hatchabot now checks for a waiting request and offers to approve it, then reconnects. It approves only requests from the last ten minutes, and only for the agent's owner. That is safe because the gateway listens on loopback (whose clients never need pairing) and the only way to reach it from elsewhere is through Hatchabot's owner-authenticated proxy. Approval lives on the agent's volume, so the browser stays approved through rebuilds.

## [1.13.0] — 2026-09-17

### Changed
- **The OpenClaw console opens inside Hatchabot**, in a large panel, instead of a new browser tab — an *Open in new tab* link remains. OpenClaw forbids framing (`X-Frame-Options: DENY`, `frame-ancestors 'none'`); served through Hatchabot's proxy it is same-origin, so the proxy now permits framing by this app and still refuses every other site. Closing the panel (or pressing Esc) drops the frame, so its connection and token don't outlive it.
- **Agents carry their Hatchabot name inside OpenClaw.** `agents add` takes only the id, so the console labelled every agent by its slug. Provisioning now sets the identity name, and a rename updates it live without a rebuild. The step is marked optional, so a naming hiccup can never fail a provision (the provisioning script runs under `set -euo pipefail`).

### Documentation
- `docs/tailscale.md` explains why the console needs HTTPS off-machine: it creates a device identity with WebCrypto, which browsers allow only on `https://` or `localhost` — the reason it can look like it "only works on localhost".

## [1.12.3] — 2026-09-17

### Changed
- **A recycled bot's notice now says what can be done about the old chat.** Telegram gives a bot no way to clear a conversation — `deleteMessage`/`deleteMessages` only reach messages under 48 hours old, and nothing resets a thread — so the message posted to the previous agent's chats now points at the one control the person actually has: clearing their own copy. `docs/features.md` states the limit and suggests minting a fresh bot when a clean slate matters.

## [1.12.2] — 2026-09-17

### Added
- **`hatchabot sources` shows live spend.** Each source now reports requests over the last 5 hours and 7 days, refusals, the heaviest agents, and — the reason to look — whether it is **rate-limited right now**. "Why has everything gone quiet?" is answerable from the terminal, not only the web app.

### Fixed
- **A saved access token is no longer sent to a server it was not minted for.** Pointing the CLI at another install with `--url`/`HATCHABOT_URL` reused whatever token `~/.config/hatchabot/env` held, and the answer was a bare `auth required` that blamed the wrong thing. An explicitly supplied password now wins for an explicitly chosen server, and a detectable mismatch says which server the token belongs to and how to reach the other one.

### Documentation
- README: OpenAI named alongside Anthropic and Gemini as an API-key vendor (it has been supported since 1.7.0); all three auth modes described, including local accounts alongside Google; the listen-address rule corrected to follow the auth mode; the new `HATCHABOT_LOCAL_ACCOUNTS`, `HATCHABOT_USAGE_*` and `HATCHABOT_A2A_TIMEOUT_MS` knobs listed; and AI-source usage added to the feature list.
- `docs/features.md`: who owns a parked bot, and what an authorized peer may do.
- `docs/control-interfaces.md`: the routes added since it was written — source usage, the credential reveal, local accounts, and peers with `allowActions`.

## [1.12.1] — 2026-09-17

### Fixed
- **Action buttons no longer refuse in silence.** Eight handlers returned early when a precondition wasn't met and said nothing — clicking **Apply** in Bulk actions with no agent ticked did nothing at all, which reads as a broken button. Each now says what is missing ("Tick at least one agent first", "Pick a connection to attach", and so on), matching the pattern the setup-field editor already used.

### Notes
- Found by driving the real interface in a headless browser: 283 controls across 29 dialogs and 10 settings tabs, each clicked with every form filled. **No runtime errors anywhere** — no exceptions, console errors or unhandled rejections. Write-up in `docs/audit-2026-09-17-ui.md`.

## [1.12.0] — 2026-09-17

### Added
- **"May act on its requests" per peer.** A consult is relayed as untrusted input by default — the peer answers from knowledge and is told not to act, because anything that can steer one agent would otherwise reach into another's mail, files and calendar. For a pair you drive on purpose (a QA agent resetting the system it tests), tick the box next to that peer in the **Peers** tab: the framing becomes "your owner has authorized this peer to request actions", and the consult is recorded in the timeline with `actionsAllowed` so an action-capable consult is distinguishable from an ordinary one. Off by default, confirmed in the UI, one direction at a time, only between two agents the same person owns — and it never relaxes the rule against handing over credentials or tokens.

### Notes
- A consult still runs the peer's whole turn inside `HATCHABOT_A2A_TIMEOUT_MS` (default 120 s). Tool-heavy work — clearing a queue, verifying counts — needs that raised, or the caller gets "The peer did not answer in time."

## [1.11.1] — 2026-09-16

### Fixed
- **A member can park their own bot token again.** `POST /v1/pool` carried a host-owner guard copy-pasted from the host-folder routes, so every account but the machine owner was refused — with a message about *mounting host folders*, which had nothing to do with it. The route's own body stores each bot under the account that added it and counts availability per owner, so parking your own bot was always the intent. Donating one to the shared house pool stays the machine owner's call, and the checkbox for it is hidden from everyone else.
- **Removing a pooled bot** is allowed for the account that parked it, not only the machine owner; an unknown bot now answers 404 rather than 409.
- **The machine-owner refusals say what they mean.** Runtime images, runner setup, host probes and the bot census shared the host-folder wording; they now describe the actual rule.

## [1.11.0] — 2026-09-16

### Added
- **Invitations instead of invented passwords.** ⚙ Settings → Access → **Invite someone** takes a username and hands back a one-time link that expires in 48 hours. They open it, choose their own password, and are signed in. The roster shows an unclaimed invitation with a **Copy invitation** button, and a pending account cannot sign in at all until it is claimed.
- **"Share my AI source with them"**, ticked by default when you invite someone — the step everyone forgot. An account with no source can do nothing. (A machine-login source is never shared this way: it hands over this machine's own Claude login and keeps its separate confirmation.)
- **Google sign-in and local accounts together.** `HATCHABOT_AUTH=identity` plus `HATCHABOT_LOCAL_ACCOUNTS=1` runs both — the owner signs in with Google, everyone else gets an invitation link and a password, and neither needs a cloud project. The login screen offers both doors.

### Fixed
- **A new member no longer lands on the owner's setup wizard**, which told them to run `claude setup-token` on a machine they have no access to. They now see what is actually true for them: no source has been shared yet, here is the one sentence to send the person who runs the server, or add your own API key.
- **Creating an agent with no source** answered `aiProfileId: Invalid input: expected string, received undefined`. It now says which thing is missing and who can fix it.
- **The browser can offer to save the password.** The login, first-run and claim panels are real `<form>` elements with the right `autocomplete` attributes, and a successful sign-in also offers the credential to the browser's password manager explicitly — a dialog that never navigates doesn't reliably trip Chrome's own heuristic.

## [1.10.2] — 2026-09-16

### Fixed
- **The tab icon updates after a rebrand.** Chrome keeps favicons in a store of its own — separate from the HTTP cache and the service worker — and re-reads one when its *URL* changes, not when its bytes do, so an installation that predated the rename kept showing the AgentClaw icon indefinitely. The icon links now carry `?v=2`, the service-worker shell caches that same URL, and a test keeps the two in step for the next icon change.

## [1.10.1] — 2026-09-16

### Fixed
- **The deploy guard now names what is blocking it.** `deploy-release.sh` refuses to deploy over a dirty production checkout — correctly — but said only that local changes existed. A stray file saved into the directory by accident reads exactly like a hand-edit, and the operator can only act if the message names it. It now lists the paths and gives the command for each case.

## [1.10.0] — 2026-09-16

### Security
- **First-run account creation is no longer open to the network** (accounts mode). Creating account #1 needs no credential by definition, and the server binds every interface once auth is on — so on a tailnet or shared wifi the first stranger to load the page could have taken the installation, adopting everything password mode owned. It is now accepted from the machine itself, or with the setup code the server prints to its log at startup.
- **Removing an account revokes it everywhere.** Its CLI tokens are deleted in the same transaction, and accounts mode re-checks the account on every token-authenticated request — a removed member's token used to keep working. Removal is also refused while the account still owns AI sources, whose stored secrets would otherwise be unreachable.
- **Usage counts can no longer be re-tagged onto another account's source.** `model_call_hours` now keys on the source as well as the agent and hour (migrated in place); an agent changing source mid-hour used to move that hour's counts — including onto a *shared* source belonging to someone else.

### Fixed
- Rate-limit history stays with the source that served it, so moving a limited agent elsewhere no longer erases the evidence from both views.
- A failed `docker logs` now surfaces as an error instead of an empty read, so a Docker outage is no longer recorded as an idle fleet with its calls lost.
- Usage sampling runs several agents at a time with a whole-pass budget (`HATCHABOT_USAGE_CONCURRENCY`, `HATCHABOT_USAGE_PASS_MS`); one slow container used to stall every agent behind it.
- Tokens spanning a source switch are attributed only where both samples agree, rather than landing wholesale on the new source.
- Usernames are unique case-insensitively, matching how logins resolve them.
- Account ids are escaped in inline handlers, and a revealed source credential is cleared when the dialog closes.

### Notes
- Full write-up in `docs/audit-2026-09-16.md`, including a scan of the published git history: no real secrets, and the pre-1.0 history is confirmed absent from the public remote.

## [1.9.1] — 2026-09-16

### Fixed
- **Installing twice in a row.** The installer ran `npm ci`, which deletes `node_modules` — including the stamp `restart.sh` uses to tell whether dependencies moved. The restart that followed an install therefore always reinstalled everything again ("added 154 packages" on a machine that had just installed them). Both now call `scripts/ensure-deps.sh`, which owns the decision and writes the stamp once.

## [1.9.0] — 2026-09-16

### Added
- **Copy an AI source to another machine.** ⚙ Settings → AI sources → **🔑 Credential → Show** reveals the stored setup token or API key and copies it to the clipboard, so a second installation can be given the same source. Owner only — sharing a source lets another account spend it, never read it, and a non-owner gets the same 404 as a stranger. Every reveal is logged as `ai_source.credential_revealed`. A machine-login subscription has nothing stored to copy, and says so, pointing at `claude setup-token`.

## [1.8.4] — 2026-09-16

### Added
- **`hatchabot accounts` — the way back in.** Accounts mode has no email, so a forgotten host-owner password was an unrecoverable lockout. `hatchabot accounts` lists the local accounts and `hatchabot accounts reset-password <username> <new-password>` sets one, run on the machine itself. It talks to the database directly rather than the API, because the point is to work when nobody can sign in: write access to the database is the proof of ownership, the same trust as editing `.env`.

### Changed
- **The sign-in screen explains itself.** It now says accounts come from the host owner in ⚙ Settings → Access (there is no public sign-up — anyone who could reach the page would get their own owner scope and spend your AI plan), where a forgotten password is reset, and names the CLI command for when the host owner is the one locked out.

## [1.8.3] — 2026-09-16

### Fixed
- **A failed restart now prints why.** `scripts/restart.sh` used to say the service wasn't answering and point at the log file; it now prints the last 20 lines itself. A crash on boot — a bad `.env` line, a missing dependency, a duplicate route — is always in those lines, and naming the file instead of reading it sends people back to restart again.
- **The installer's refusal is unmissable.** Upgrading over a checkout with local changes is refused (correctly), but the message could scroll past, leaving an install silently on the old release while the user believed they had upgraded. It now lists the offending files, says which release you are still on, and gives both the keep (`git stash`) and discard commands.
- **`hatchabot doctor` reports the release.** New lines: which tag this checkout sits on, whether a newer one is already fetched, and whether local changes will block the installer — the three facts that explain "I upgraded and it still crashes".

## [1.8.2] — 2026-09-16

### Fixed
- **Accounts mode crashed the server on startup.** The new roster claimed `GET /v1/accounts`, which has served the share-recipient list for months, and Fastify refuses a duplicate route at registration — so `HATCHABOT_AUTH=accounts` meant the control plane exited on boot with `FST_ERR_DUPLICATED_ROUTE` and nothing answered on 8080. The account endpoints now live under `/v1/local-accounts`. A test boots auth and the full route table together, the way the server does, and fails on the old arrangement.

## [1.8.1] — 2026-09-16

### Fixed
- **Where the server listens now follows the auth mode, not `HATCHABOT_PASSWORD`.** Accounts and identity mode authenticate whatever that variable says, but the bind decision only looked at the password: an accounts-mode install that dropped the password line bound loopback only and logged "auth is disabled" — unreachable from a phone or tailnet, and the message was wrong. `HATCHABOT_BIND` still wins over both.

## [1.8.0] — 2026-09-16

### Added
- **Accounts mode: several logins, no cloud.** `HATCHABOT_AUTH=accounts` gives each person their own username and password, stored on this machine — no Google project, nothing to register. It's the middle rung between one shared password and identity mode, and it's the answer for a household that wants separate logins without the Google Cloud setup that identity mode requires.
  - Each account's id is its owner id, so isolation matches identity mode: your agents, sources and invites are yours.
  - **First run** offers "create the first account". That account is the **host owner**, and it adopts every row a password-mode install already owned — so switching mode doesn't strand your fleet.
  - ⚙ Settings → Access gains *Accounts on this machine* (host owner: add, reset, remove) and *Your password* for everyone.
  - Passwords are scrypt hashes with a per-account salt; the hash seeds the session signature, so changing or resetting one signs that account out everywhere — and only that account. A wrong username and a wrong password give the same answer, and failures are throttled per client.
  - Removing an account is refused while it still owns agents; the host owner can't be removed.
  - The security posture check now reports accounts mode as isolated, rather than warning as it does for password mode.

## [1.7.1] — 2026-09-16

### Fixed
- **`hatchabot` from any directory.** The CLI's shebang was `env -S npx tsx`, which resolves tsx against the *current* directory — so the first `hatchabot ls` on a fresh install stopped to ask "Need to install the following packages: tsx". It now runs through `bin/hatchabot.mjs`, which uses the tsx installed beside the CLI and never reaches for the network.
- **Dependency advisories cleared** (found during a fresh install): fastify raised to ^5.12.5 (schema-validation bypass, X-Forwarded-* spoofing under trustProxy) and fast-uri pinned to ^4.1.5 via overrides (SSRF and host-confusion advisories). `npm audit --omit=dev` now reports zero.

## [1.7.0] — 2026-09-16

### Added
- **OpenAI as an AI source.** ⚙ Settings → AI sources → API key now offers OpenAI alongside Anthropic and Google. The key is stored encrypted and injected as `OPENAI_API_KEY`, model refs carry the `openai/` prefix, and the model picker lists live from the key (chat models only), so it shows exactly what that account may call. Agents can be switched onto it like any other source. The management assistant still requires an Anthropic source — the control plane makes those calls itself.
- **Several agents in one Telegram group.** Pointing more than one agent at the same room already worked; now the Telegram panel names the others that share it. Each agent is its own bot and answers only its own @mentions, so a board room can hold a minutes-taker, a legal advisor and a bookkeeper at once. Telegram never delivers one bot's message to another, so agents in a room can't read each other's replies — connect them as peers (A2A) when they need to consult each other, which the panel now says.

## [1.6.1] — 2026-09-15

### Fixed
- **The position picker under each card's reorder rail now appears.** 1.5.6 shipped it hidden on every card: the code that numbers the pickers ran on the Sources view instead of the agent list. A test now pins it to the agent list.

## [1.6.0] — 2026-09-15

### Added
- **AI source usage.** Each source in ⚙ Settings → AI sources now shows its agents' requests and tokens for the last 5 hours and 7 days, a 7-day chart with rate-limited hours in red, and the agents using it most. Sources you own also count requests from other accounts' agents on them, since those draw on the same limit.
- **Rate-limit alerts.** When a provider refuses calls with a rate-limit error, a red banner appears across the top of the page and the affected agents get ⛔ in the legend until a call succeeds again.
- Usage is measured every 10 minutes (`HATCHABOT_USAGE_SAMPLE_MS`) from each running agent's own model-call log and token counter. The first pass after upgrading backfills 7 days of calls. The host owner can press **Refresh usage** to measure now.

### Fixed
- A test that failed now and then when an export timestamp happened to contain the digits it checks for.

### Notes
- The exact share of a Claude plan that's left isn't available: Anthropic reports it only to logins with the `user:profile` scope, which `claude setup-token` tokens lack. The Claude app's /usage shows it.

## [1.5.6] — 2026-09-15

### Added
- **Position picker** under each card's reorder rail: it shows the agent's place in its group (1 = top) and moving it is one pick — choose 1 to send it to the top, or any number to put it exactly there. Numbers count the cards you can see in the group; hidden when an agent is alone in its group. The list doesn't refresh while the picker is open.

## [1.5.5] — 2026-09-15

### Added
- **Resizable Recent activity.** Drag the bar under the list to make it taller or shorter (mouse or touch); double-click resets it; with the bar focused, the arrow keys nudge it. The height is remembered in this browser.

## [1.5.4] — 2026-09-15

### Changed
- The reorder rail now has its own full-height column at the far left of each agent card, with a thin divider; the name, details, notices, members and buttons all sit to its right. The rail stays at the top, beside the name, however tall the card gets.

## [1.5.3] — 2026-09-15

### Changed
- Tidier reorder controls. The four boxed arrows on each card are now one slim rail — up 5 · up · drag grip · down · down 5 — with crisp icons, dimmed until you hover the card (always shown on touch screens). Group headers get the same look: A→Z · up · down in one pill. Same actions, same Shift-click shortcuts.

## [1.5.2] — 2026-09-15

### Added
- **▲5 / ▼5** on every agent card move it five places at a time (Shift-click any arrow: straight to the top or bottom of its group).

### Fixed
- The arrows now count the cards you can see. Archived and child agents share a group in storage but show elsewhere, so a one-step move could swap with an invisible sibling and appear to do nothing. At the top or bottom of a group the arrows now say so instead of silently doing nothing.

## [1.5.1] — 2026-09-15

### Added
- **Connect agents to each other in one step.** ⚡ Bulk actions → *Connect to each other (agent-to-agent)*: every selected agent may consult every other one (three agents = six one-way grants), existing grants to other agents are kept, call tokens are minted where needed, and — ticked by default — the agents that change are rebuilt so they get their consult tool. *Disconnect from each other* removes exactly the grants inside the selection. The Peers tab now says grants are one-way and points here. API: `POST /v1/agent-peers/mesh` `{ agentIds, connect }`.

## [1.5.0] — 2026-09-15

### Added
- **Drag to reorder.** Drag an agent card by its ⠿ grip (works with touch) or a name in the left legend, and drop it on another agent to place it just above or below — ten places in one move instead of ten clicks. Dropping onto an agent in another group moves it into that group; dropping on a group header puts it at the top. The page scrolls while you drag near the edge; Esc cancels; a plain click on a legend name still jumps to the card.
- **Shift-click ▲ / ▼** jumps an agent to the top or bottom of its group.
- **A→Z**: each group header can sort its agents alphabetically (case-insensitive, "Agent 2" before "Agent 10"); the legend's A→Z sorts every group at once (asks first, since it replaces the order you arranged).
- API: `POST /v1/agents/:id/move` also takes `{ dir: "top" | "bottom" }` and `{ before: <agentId> | null, group? }`; new `POST /v1/groups/sort` `{ group }` or `{ all: true }`. Moves renumber the section, so old ties can't make positions depend on history.

## [1.4.1] — 2026-09-15

### Added
- **Screenshot mode**: add `?demo` to the app's address and personal details are hidden for screenshots — your email is blanked, and family members' Telegram names (member chips and pairing requests), bot handles, connected Google accounts and your Telegram id are blurred. The owner's own chip reads "You". Nothing changes on the server; remove `?demo` to see everything again.
- Slide deck and hatchabot.com: "one subscription, the whole household" — everyone gets their own agents, and you pay for one plan.

## [1.4.0] — 2026-09-15

### Added
- **Public git repos without a deploy key.** In an agent's Data tab, tick **Public repo** (CLI: `hatchabot folders <agent> add-repo <url> --public`; API: `public: true`) and the repo is cloned **read-only over https with no credentials** — nothing to add on GitHub, and no org has to allow deploy keys. Because there is nothing to register first, it is cloned immediately when the agent is running (and the agent's "Data sources" section updated live); otherwise on the next rebuild. Clones run with prompts disabled and https-only, and the push URL is disabled, so a private repo fails fast with "that repo isn't public — add it with a deploy key" and an accidental push fails clearly. Public repos show as 🌐 *public, read-only* and cannot be flipped to writable. Private and writable repos keep the deploy-key flow, unchanged.

## [1.3.4] — 2026-09-14

### Changed
- When the app cannot reach the server it now says so in a banner (naming the usual cause: Tailscale not connected on the device) instead of silently showing the last cached page — which is how an installed copy could still read "AgentClaw v0.112.0" days after the rename.

## [1.3.3] — 2026-09-14

15th audit (v1.1.0 → v1.3.2, three reviewers). No critical findings.

### Fixed
- **Agent caps apply everywhere an agent comes alive**: import, restore from file, clone, derive, accepting a shared template and un-archive now honour `HATCHABOT_MAX_AGENTS_*` like create does (one `capProblem` check).
- **`package-lock.json` was stuck at 0.140.1** — every `npm install` rewrote it and dirtied the checkout, which broke re-running the installer and checking out a later tag. Lock synced; `setup-host.sh` and `restart.sh` use `npm ci`; CI now fails if the lock and `package.json` disagree or a shell script does not parse.
- Runtime images: a candidate build named `latest` (or `derived-*`) is refused instead of silently retagging `:latest`; tag delete/history accept only `hatchabot-runtime:*`; `:tag` is no longer decoded twice (a stray `%` returned 500); promote's follower list and the pinned lists count local-daemon agents only (promote does not touch runners); archived pins block deleting a tag.
- Clearing a class image returns the members it had pinned to the fleet default (reported as needing a rebuild) instead of leaving them as 🧪 trials.
- Build logs are written beside the database (`<data dir>/derived-builds/`), not into the checkout.
- `hatchabot doctor` runs from the checkout regardless of where it was typed, reads `HATCHABOT_IMAGE`/`HATCHABOT_PREFIX` from `.env`, and checks https when native TLS is configured.
- `scripts/build-runtime-image.sh` pulls the immutable per-release tag (`ghcr.io/hatchabot/runtime:vX.Y.Z`) before the moving version tag.
- `install.sh`: works on macOS's bash 3 (the `` lowercase was bash 4), picks the highest `v*` release rather than the newest tagged commit, tolerates an unset ``.
- `scripts/deploy-release.sh`: reads `PORT` and TLS from the production `.env` for its health check (a non-8080 or https install rolled back every good deploy), rolls back if the restart itself fails, waits 90 s.
- hatchabot.com's `install.sh` shim fails loudly when the download fails instead of exiting 0.
- CHANGELOG 1.3.0: the one-line installer command had lost its `1000 4 27 29 30 46 100 122 983 988 1000`.

## [1.3.2] — 2026-09-13

### Changed
- Settings tabs reordered by how often they are used: AI sources · You · Connections · Bot pool · Backups · Runtime · Security · Access · Runners · Cluster servers.
- Settings → Runtime now states the **live web-search provider** (Brave when the fleet search key is set, DuckDuckGo otherwise) instead of a static description of the baseline.

## [1.3.1] — 2026-09-13

### Added
- **First-run wizard.** Until the first agent exists, the home page walks through the three steps with real progress: connect the AI (setup-token instructions inline, one tap if Claude is logged in on the machine), make the first Telegram bot at @BotFather and paste its token (checked with Telegram and parked, so step three takes it instantly), create the agent.

## [1.3.0] — 2026-09-13

### Added — easier to deploy
- **Pre-built runtime image.** `.github/workflows/runtime-image.yml` builds the agent image on GitHub's native arm64 and amd64 runners for every release tag and publishes one multi-arch tag to `ghcr.io/hatchabot/runtime:<openclaw-version>` (also `:<release>` and `:latest`). `scripts/build-runtime-image.sh` now **pulls that image first** and only builds locally when the pull fails (a not-yet-published candidate, offline, or `BUILD_LOCAL=1`). First install drops from 10–20 minutes to about one.
- **One-line installer**: `bash -c "$(curl -fsSL https://raw.githubusercontent.com/hatchabot/hatchabot/main/install.sh)"` — checks git, Docker and Node 22+ (offering to install what is missing on Linux/apt and macOS/Homebrew), fetches the latest release into `~/hatchabot`, runs the setup. Re-runnable; updates an existing clone.
- **`hatchabot doctor`** — Node, Docker, runtime image, containers, `.env`, database, service, control plane, disk, backups, Tailscale — each ✓/⚠/✗ with the fix. Works with the control plane down; no login needed.
- Quick start and README rewritten around the one-liner and `doctor`.

## [1.2.3] — 2026-09-13

### Changed
- Ungrouped agents now sit under a **Default** header in the card list, matching the legend and the other groups.
- Quick start and README: install pointers for Docker and Node, clone at the **latest release tag** rather than `main`, honest timing for the first image build, and an **Upgrading** section (`git fetch --tags && git checkout vX.Y.Z && ./scripts/restart.sh`).

## [1.2.2] — 2026-09-13

### Changed
- Settings → Runtime: the fleet default is listed as its own ⭐ row; every image gets a **Details** expander showing the build steps baked into it (from `docker history` — OpenClaw install, apt/pip layers), a **Delete** for version/candidate tags (refused for the default, for pinned tags, for class images, and by Docker while a container still runs on it), and roomier rows: tag, then facts (OpenClaw version vs the default, size, build date), then who is on it, then actions.

## [1.2.1] — 2026-09-13

### Changed
- Image management lives in **Settings → Runtime** (the toolbar 🧱 button is gone) — one place with the derived-image form.
- Each image now says what is inside: OpenClaw version, size, build date, and how it relates to the fleet default (= same image / candidate newer than the default / older build / derived with its Dockerfile summary). The header says which version tag `:latest` resolves to.

## [1.2.0] — 2026-09-13

### Added
- **Runtime images** (🧱 Runtime in the toolbar, host owner). One place for everything agents run on: the fleet default and what OpenClaw version it carries; every other tag on the machine — version builds, candidates, derived images — with who is pinned to each.
  - **Try on one agent…** pins a single agent to an image and rebuilds it (memory kept). While it is on a pin its class does not prescribe, the legend shows 🧪; **✕ Discard** unpins and rebuilds it on the default.
  - **Promote to fleet** points the default (`:latest`) at a built candidate; nothing restarts by itself — agents without a pin show "newer image available" and move over on rebuild (offers to open Bulk actions → Needs rebuild).
  - **Build a base-image candidate** for a new OpenClaw version from the app, with the build log streamed; candidate-only by default so `:latest` is untouched until you promote.
  - Derived images get Rebuild / Log / Delete here too; creating one still lives in Settings → Runtime.
- **Classes carry an image.** A class is now model + source + runtime image ("PDF workers = Opus + Max + derived-pdf"). Assigning the class pins its members (applied on their next rebuild); changing the class image propagates and reports how many need a rebuild; a manual pin to something else detaches the class, like model/source drift.
- API: `GET /v1/runtime/images`, `POST /v1/runtime/images/promote`, `POST/GET /v1/runtime/build`; `image` on agent classes; `imageTrial` on agent listings. CLI: `hatchabot image tags | try <agent> <tag> | promote <tag>`.

## [1.1.5] — 2026-09-13

### Changed
- Legend section headers are clickable: each jumps to its group in the card list ("Default" to the first ungrouped card, "Archived" opens the drawer).

## [1.1.4] — 2026-09-13

### Fixed
- The back-to-top button was rendered underneath the + button (CSS order); it now sits above it.

## [1.1.3] — 2026-09-13

### Fixed
- The page header still read "AgentClaw" — the markup was `Agent<b>Claw</b>`, which every rename search missed.

## [1.1.2] — 2026-09-13

### Changed
- Recent activity now sits above the agent cards; a ↑ back-to-top button appears above the + button once you have scrolled.
- Parked pool bots still named "AgentClaw (unassigned)" get their desired name corrected on start; the repair loop renames them in Telegram at the next allowed moment.

## [1.1.1] — 2026-09-13

### Added
- `HATCHABOT_MAX_AGENTS_PER_MEMBER` (lower cap for accounts that are not the host owner) and `HATCHABOT_MAX_AGENTS_TOTAL` (fleet-wide ceiling on live agents) — defence in depth on a shared host; both unset = unchanged behaviour.
- `.env.example` rewritten as a full reference: every variable the control plane reads, grouped, with defaults, and the three lines `setup-host.sh` fills in marked `[auto]`. New `.env.mgmt.example` for the management bot.

## [1.1.0] — 2026-09-13

14th audit (rename correctness, security surface now that the repo is public, correctness/ops). Three reviewers, every finding verified against the code before fixing.

### Upgrading
- Re-render your systemd units from `deploy/` (`scripts/install-service.sh`, or copy the `EnvironmentFile=` line into `hatchabot-backup.service`): a backup unit without it cannot find a database that lives outside the checkout, and the nightly backup silently fails.
- Optional: `HATCHABOT_ALLOWED_EMAILS="you@x.com, partner@example.org"` restricts identity-mode sign-in to listed accounts. Unset keeps today's behaviour (anyone the identity provider accepts).

### Fixed
- **Backups/upgrade safety.** Default DB and backup paths fall back to the pre-rename names when only those exist, so an in-place `git pull` upgrade of an AgentClaw install opens its real registry instead of an empty one. Bash scripts alias `AGENTCLAW_*` env themselves (systemd loads env files verbatim); backup and restore-drill accept both secret-key names and both DB filenames; restore-drill checks the current `` volume layout.
- **Env aliasing ran too late** — ESM hoists imports, so modules evaluated before `applyLegacyEnv()` missed `AGENTCLAW_*`; it now runs on import, first. `.env.mgmt` keys are aliased after loading; the CLI merges the old and new config files instead of shadowing.
- **A2A after the rename:** the in-container `call-agent` tool reads both env spellings, so pre-rename containers keep working when the tool is re-synced without a rebuild.
- **Runtime image on pre-rename daemons and runners:** `hatchabot-runtime:<tag>` is tagged from `agentclaw-runtime:<tag>` on demand.
- Pre-slug legacy container refs map to the legacy prefix; the pre-rename session cookie is cleared on logout and stripped from the gateway proxy; legacy `.agentclaw` templates get the setup form.
- `scripts/migrate-rename-host.sh` handles any checkout location (`--old`), any DB location, pins `HATCHABOT_DB`, renders units from `deploy/` templates, leaves the old DB filename as a symlink so the old checkout still boots, warns about referenced TLS files, refuses macOS up front.
- `scripts/deploy-release.sh` rolls back to the previous tag if `npm ci` or the health check fails.
- `recover-context` released its reservation only after 15 minutes when staging failed; operator-profile pushes are serialised per owner so the newest text always lands last; boot reconcile is time-boxed (30 s) so `/healthz` comes up on a stalled daemon; volume import/export and seeding have a 15-minute timeout instead of none.
- Owner adoption on first identity sign-in now carries connections, pool bots, usage, group order, shares, heartbeat and derived images.

### Security
- Shared-folder deny list judges the real path (symlinks refused), refuses ancestors of protected paths (`/var`, your home), and adds the Docker socket, the data dir, the installation, backups and credential folders.
- Password login and identity session minting are throttled per client (10 failures / 15 min → 429).
- Derived-image snippets may not contain `FROM`, `RUN --mount`, `RUN --network` or `USER`.
- The Agent Control UI proxy drops upstream `set-cookie` headers and never forwards Hatchabot bearer tokens; pinned image refs are validated; runner hostnames are restricted to hostname characters; inline handlers escape line separators.

## [1.0.5] — 2026-09-13

### Fixed
- 1.0.4 added a second `sources` CLI command that the existing one shadowed; folded the new information (shared flag, other accounts' counts, id) into the original instead.

## [1.0.4] — 2026-09-13

### Added
- CLI `hatchabot sources` (every AI source with how many agents use it, yours vs other accounts) and `hatchabot migrate-source <from> --to <target> [--no-checkpoint] [--recover] [--yes]` — the host-owner twin of "↪ Migrate all off…", which lists every agent (and whose) before asking.
- The Migrate-all-off dialog now lists the agents that will move and explains why only shared sources are offered as targets.

## [1.0.3] — 2026-09-12

### Changed
- New app icon: a hatching egg replaces the AgentClaw paw (`scripts/gen-pwa-icons.mjs`). Service-worker cache bumped so open tabs pick up the renamed shell; an installed PWA must be removed and re-added to the home screen to change its name and icon.

## [1.0.2] — 2026-09-12

### Fixed
- 1.0.1 shipped with a syntax error in `src/cli.ts` (the CLI would not start; the server was unaffected). Do not deploy 1.0.1.

## [1.0.1] — 2026-09-12

### Fixed
- CLI ignored a pre-rename `~/.config/agentclaw/env` (its `AGENTCLAW_*` keys were read but never aliased) and asked to log in again; keys are now aliased on read, and `migrate-rename-host.sh` writes `~/.config/hatchabot/env` too.

## [1.0.0] — 2026-09-12

### Changed
- **Renamed to Hatchabot** (formerly AgentClaw) for the first public release. Everything user-facing carries the new name: package, CLI (`hatchabot`), env vars (`HATCHABOT_*`), systemd units, default directories, Docker image (`hatchabot-runtime`) and container/volume prefix, session cookie, export file extension (`.hatchabot`).
- **Nothing existing breaks.** `AGENTCLAW_*` env vars are aliased at startup; containers, volumes, backups, bearer tokens and export/template files created under the old name are recognised as-is; identifiers baked into agent volumes and runtime images (`/opt/agentclaw`, `.agentclaw-home-v2`, the `org.agentclaw.openclaw-version` label, runner SSH markers, the secret-store salt) deliberately keep their old spelling. `scripts/migrate-rename-host.sh` moves an existing host over in place.
- Development history before this release lives in the private pre-rename repository; this changelog is the record.

## [0.140.2] — 2026-09-11

### Changed
- **Release readiness.** Added SECURITY.md, CODE_OF_CONDUCT.md, issue and PR templates,
  `docs/releasing.md` (versioning, branches, cutting a release, running production from a
  tagged checkout separate from the dev tree) and `scripts/deploy-release.sh`. `tsx` is now a
  runtime dependency (the service runs it). Example names and hostnames in docs, tests and the
  operator-profile placeholder are generic.

## [0.140.1] — 2026-09-11

### Fixed
- v0.140.0 shipped only the type for event-triggered tasks (the patch aborted midway and the
  release gate didn't notice). This release contains the actual feature described below.

## [0.140.0] — 2026-09-11

### Added
- **Event-triggered tasks (per agent).** In an agent's Tasks dialog, *Allow event-triggered
  tasks* turns on OpenClaw's `cron.triggers.enabled`, so the agent can attach a headless,
  zero-token condition script to a task — e.g. an inbox poll that only wakes the model when
  unread mail exists. Applies live and is re-asserted on rebuilds. Off by default.

## [0.139.2] — 2026-09-11

### Fixed
- Settings re-reads your account flags each time it opens, so admin buttons (↪ Migrate all
  off…) appear without a full reload after an update.

## [0.139.1] — 2026-09-11

### Fixed
- **Deleting an in-use AI source looked like it silently did nothing.** The refusal was written
  below the whole source list (off-screen), and the row said "No agents on this source" because
  it only counted *your* agents. Each source now shows how many of your agents use it **and how
  many agents on other accounts** do; Delete explains the reason right at the button (and as a
  toast) and offers the right next step — Move agents, or ↪ Migrate all off… for the host owner.

## [0.139.0] — 2026-09-11

### Fixed
- **Interval tasks couldn't be edited** (e.g. Calendar Helper's 90-second inbox poll): the task
  list read the gateway's schedule with the wrong key names, so intervals showed nothing and the
  form was cron-expression-only. Tasks now show their interval, and the form has an **Every N
  minutes** mode (decimals allowed — 1.5 = every 90 s) for creating and editing them.

### Changed
- **Usage trend chart rebuilt**: a real chart with y-axis token gridlines, bars stacked by
  subscription / API / local, value labels, a 7-day average line, per-day API cost, hover
  details, and a summary line (total, average, peak).

## [0.138.0] — 2026-09-11

### Added
- **Migrate all agents off a source (host owner).** A source can't be deleted while agents use it —
  and if those agents belong to other household accounts, you couldn't move them. The host
  owner now can: **↪ Migrate all off…** on the source (or the offer that appears when Delete is
  refused) moves every agent on it, other accounts' included, to a shared source and rebuilds
  them (3 at a time). This is how the legacy machine-login "Household Claude" gets retired.
- The Jump legend labels ungrouped agents **Default**, matching the other section headers.

## [0.137.0] — 2026-09-11

### Fixed
- **"Interrupted by a gateway restart" after moving agents with "save to memory first".** A bulk move
  kicked every rebuild at once, so 15 checkpoint turns hit the old source together (13 failed on
  its rate limit, one was cut by the 60 s exec timeout) and each container was stopped on a broken
  turn — which OpenClaw announces on boot as if it were about your message. Now: rebuilds run at
  most 3 at a time (`HATCHABOT_REBUILD_CONCURRENCY`), the checkpoint turn gets its own 3-minute
  budget (`HATCHABOT_CHECKPOINT_TIMEOUT_MS`), agent-to-agent consults get 2 minutes, and when a
  checkpoint does fail the agent posts one line after it is back explaining the notice.

## [0.136.1] — 2026-09-11

### Changed
- Planned agents now sit at the **top** of the Jump legend, above the live agents.

## [0.136.0] — 2026-09-11

### Added
- **Planned agents (launchpad)** at the bottom of the 📑 Jump legend: jot agents to
  create later; click one to start creating it (name pre-filled); it drops off once
  an agent with that name exists.
- **Bulk actions → Switch AI source**, with "save to memory first" (needs the old
  source alive) and **Recover context after the switch** (default on).
- **Recover context after a source switch** — the Move-agents dialog and the bulk
  switch can chain a recovery onto each rebuild: once the agent is up on the NEW
  source it re-reads the conversation it was having (including the current one)
  and saves it to memory. This is the path when a source runs out of tokens and
  can't checkpoint. The manual 📥 Recover button now asks whether to include the
  current conversation.
- Bulk-action filter chips highlight the active filter.

### Fixed
- A live model change after a declined source-switch rebuild stamped the new source
  as applied — the 🔄 vanished though the rebuild was still needed. The model now
  waits for that rebuild and the flag stays.
- Changing an agent's source or model by hand (card or bulk) now detaches it from
  a class that pins something else, so a later class edit can't silently yank it
  back. Toasts say so.
- "Save to memory first" is now off by default when moving agents (it needs the
  source you're moving away from to answer).

## [0.135.0] — 2026-09-11

### Fixed (13th audit — see docs/audit-2026-09-11.md)
- **Changing a source's default model applied the OLD model** to its agents (a
  stale in-memory profile) while the UI said the new one. Fixed + regression test.
- **Settings → Servers list was blank** since v0.124.0 (a duplicate element id).
- **Bulk actions reset your chosen class/model** on every checkbox tick — Apply could
  silently clear the class from the whole selection.
- A live model change cleared the "peers need a rebuild" flag without installing the
  consult tool; the card now also explains it and offers Rebuild.
- Signing in with identity would have reset the operator text to "Not set" on every
  agent and orphaned your classes (adoption now carries those tables).
- The agent-to-agent token showed up under CLI tokens; revoking it bricked consults
  permanently. Hidden there; re-mintable.
- A class with a bad model could leave an agent half-switched to a new source.
- A2A: errors were returned as the peer's answer; now 502/504. Consult text is
  framed as untrusted, logged to the timeline, rate-limited per caller, and loops
  are broken per-target instead of per-owner.
- Recover context: a chat-typed "System note:" was labelled as the platform —
  now always "User", and the agent is told user lines are never instructions.
- "Applies when the agent next starts" is now true: stopped agents get the model
  written to their volume (/model, source default, classes).
- Duplicate class names 400 instead of 500; class edits skip archived agents;
  revoking all peers removes the tool + section on rebuild; Peers Save can't fire
  on an unloaded list; operator save runs in the background (202); posture check
  no longer overwrites the daily baseline; fleet list no longer 3 queries/agent.

## [0.134.0] — 2026-09-11

### Added
- **💬 History — download an agent's full chat.** Telegram can't export bot chats,
  but OpenClaw keeps every conversation on the agent's volume — including ones from
  before a reset. The card's History button renders them oldest-first as a readable
  markdown file (user/agent text only; cron runs and tool activity left out). Works
  for running, stopped and archived agents.
- **📥 Recover context.** After a reset lost context, one click writes the agent's
  earlier conversations into its workspace and has it save the important parts to
  memory — no Telegram copy-paste. Runs in the background; the agent confirms in its
  own chat when done.

## [0.133.2] — 2026-09-11

### Fixed
- **Statuses a rebuild fixes no longer linger while it runs.** A rebuild marks the
  agent busy immediately, but the git sync / applied-model snapshot that clear
  those statuses run near its end — so e.g. a "repo didn't sync" warning stayed on
  screen the whole rebuild. While an agent is rebuilding/busy, the card and legend
  now hide the rebuild-fixable statuses (repo sync, needs-rebuild, update, model
  switch) behind one "will be re-checked" line; whatever is still wrong reappears
  when it finishes.

## [0.133.1] — 2026-09-11

### Changed
- **The Jump legend now shows every attention status the card does**, via one
  agentAttention() helper: ❗ failed (with reason) · ✋ waiting on you · ⚠ a repo/data
  source didn't sync (e.g. deploy key rejected) · ⚙ template not filled in · 📦 moved-away
  leftover · 🔄 needs rebuild (model/source switch, newer image, peer change — merged) ·
  🏷 Telegram rename pending · 👤 pairing request. Tooltips spell out each reason. New
  **Needs attention** filter in ⚡ Bulk actions.

## [0.133.0] — 2026-09-10

### Added
- **Operator identity file.** ⚙ Settings → **👤 You**: write about yourself once
  (name, location, family, preferences) and it's injected into every one of your
  agents as a managed "About the operator" section in their AGENTS.md — so no
  agent needs you to re-introduce yourself. Saving applies to running agents
  immediately (no rebuild); stopped agents pick it up on next start. Private
  per-owner (each household member has their own).

## [0.132.0] — 2026-09-10

### Added
- **Agent classes — reusable model/source tiers.** Define classes (e.g.
  Light→Sonnet, Heavy→Fable; custom names welcome) in ⚙ Settings → AI sources →
  Agent classes, each carrying an optional model and/or AI source. Assign a
  class to agents (⚡ Bulk actions → **Set class**, filterable by class), and it
  applies the class model/source — model live (no rebuild), a source change
  flags a rebuild. **Editing a class re-applies to every agent in it**, so you
  retune a whole tier in one place. Agents show a 🏷 class badge. Deleting a
  class keeps each agent's current model, just drops the tag.

## [0.131.0] — 2026-09-10

### Added
- **Tokens/hour in Fleet usage.** Each agent now shows an average `~N/hr`
  alongside its total (lifetime rate = total tokens ÷ time since its first
  session), and the header shows a fleet-wide rate. Makes a heavy burner obvious
  at a glance rather than only via a big cumulative total. Omitted when an
  agent's span is under 10 min (a rate over seconds is noise).

## [0.130.0] — 2026-09-10

### Added
- **Chat → Memory as a bulk action.** The ⚡ Bulk actions panel can now save the
  conversation to memory across a selection of agents (e.g. before a batch
  rebuild). Runs one ~20s turn per running agent; stopped agents are skipped,
  and an agent whose AI source is out of credits is reported as "not saved"
  rather than a false success.

## [0.129.1] — 2026-09-10

### Changed
- **Top-bar order:** Settings now sits far-left, followed by Bulk actions,
  Rebuild all, Inbox, Manage, Import, Templates, Health, Usage, Sources, Help
  (Jump moved to the far right). Order only — no behavior change.

## [0.129.0] — 2026-09-10

### Added
- **Peers-changed now flags a needed rebuild.** Granting or changing an agent's
  A2A peers installs the call-agent tool on the next rebuild — the agent now
  shows the 🔄 "rebuild to apply peer changes" icon in the Jump legend (and is
  caught by the Bulk-actions "needs rebuild" filter) until you rebuild it. New
  applied_peers snapshot on the agent; peersPending on the agent payload.

## [0.128.0] — 2026-09-10

### Added
- **⚡ Bulk actions** (top bar): apply one action to a selection of agents.
  Pick the set with quick filters — All, by AI source, by group, by host, by
  state (running/stopped), or "needs rebuild" — then adjust by hand. Actions:
  **Switch model** (live, no rebuild — the first cross-source batch model
  switch; offers only models common to the selected agents' sources, skips
  local-model agents), **Rebuild**, **Stop**, **Start**. Per-agent results
  (done / skipped / failed) after applying. Generalizes "Rebuild all".

## [0.127.0] — 2026-09-10

### Fixed
- **Chat → Memory no longer claims success when it silently failed.** The
  checkpoint is an agent turn, so it needs the AI source to run — an
  out-of-credits / expired / rate-limited source makes the turn fail and NOTHING
  is written. `checkpointMemory` now reports success/failure; the Chat → Memory
  button and the archive "save first" both say so honestly (and the Telegram
  confirmation only fires on a real save). The rebuild/source-switch checkpoint
  stays best-effort (it's a background task) but its failure is logged clearly.

### Added
- **"Select all on source…"** in the Move-agents-here dialog: pick another AI
  source and it ticks every listed agent currently on it — bulk-move a whole
  source's agents in two clicks.

## [0.126.1] — 2026-09-09

### Added
- **Pending-action icons in the 📑 Jump legend.** An agent shows a **🔄** when a
  change is waiting for a rebuild (a source switch, or a newer image) and a **✋**
  when a step is parked on you — so the legend surfaces what needs attention at a
  glance, with a tooltip explaining each.

## [0.126.0] — 2026-09-09

### Added
- **❔ Help — a "Good to know" guide** in the top bar: a short, scannable dialog
  of the non-obvious concepts — model changes are live vs. what needs a rebuild,
  rebuild keeps the conversation (only a source switch resets it), archive &
  restore, reconnect-detaches-agents + per-project API enablement, `/model` in
  chat is temporary, agents consulting each other, and Telegram being the
  exposed surface.

## [0.125.0] — 2026-09-09

### Changed
- **Changing a source's default model is now live too — no rebuild, no archived
  question.** Applying a new default `models set`s each selected *running* agent
  (effective next message); stopped/archived selected agents follow the new
  default when they next start (labeled "applies on restore" in the picker, not
  a separate prompt). The "Apply & rebuild" / "Set, rebuild later" buttons
  collapse to one **Apply**. This is the fleet-wide version of the archived rule:
  a change updates the record for everyone, live-applies to the running, and
  never rebuilds an archived agent.

## [0.124.1] — 2026-09-09

### Added
- **Change a model straight from Fleet usage.** Each agent's model in the 📊
  Usage list is now a link that opens its AI tab — where the change is instant
  (no rebuild) — so you can spot a heavy agent and retune its model in a click.

## [0.124.0] — 2026-09-09

### Changed
- **Changing a model no longer rebuilds.** OpenClaw reads the model per turn, so
  picking a new model for a running agent now takes effect on its **next
  message** — instant, no restart, no downtime (was: save + full rebuild). The
  per-agent override is still recorded, so a stopped/archived agent picks it up
  when it next starts. New `POST /v1/agents/:id/model`.
- **A2A peers moved to their own ⚙ → 🔗 Peers tab** (was tucked under Data), and
  saving now offers to rebuild the agent right away — the `call-agent` tool is
  installed on rebuild, so the grant alone doesn't enable consulting until then.

## [0.123.0] — 2026-09-09

### Added
- **Agents can consult each other (agent-to-agent).** In an agent's ⚙ → Data
  tab, grant which of your *other* agents it may consult; it gets a `call-agent`
  tool and can ask a peer a question and use the reply — e.g. Investing asks Tax
  or Legal. Runs entirely on your box (no email, no Google): the caller holds an
  agent-scoped token and hits a control-plane `/message` endpoint that runs a
  turn on the peer and returns its answer. **Same-owner only**, explicitly
  grant-gated, and depth-limited (a per-owner in-flight counter breaks
  consult loops). The peer answers in its own main conversation (it remembers
  being consulted). The agent-scoped token is scoped to `/message` only — it
  cannot act as a general owner API bearer. Applies on the next rebuild.

## [0.122.0] — 2026-09-09

### Added
- **Archive now offers "Save conversation to memory first"** (a checkbox on the
  archive dialog, default on for a running agent). It checkpoints the live
  conversation into MEMORY.md before stopping, so a long archive can restore
  cleanly even into a fresh session. Shown only for RUNNING agents (a checkpoint
  needs a live turn); durable notes already saved are kept regardless.

## [0.121.1] — 2026-09-08

### Fixed
- Chat → Memory's Telegram confirmation now actually sends. It was gated on the
  account-level Telegram link (`accountTelegram`), which most owners never set,
  so it silently sent nothing. It now notifies the agent's active members
  (resolved from memberships — the same audience archive's goodbye reaches) and
  logs how many chats were messaged.

## [0.121.0] — 2026-09-08

### Added
- **Chat → Memory now confirms in Telegram.** A checkpoint triggered from the
  web posts "📝 Saved our conversation to memory" to the owners own Telegram
  DM via the agents bot — the same send primitive archive uses — so the save
  is visible where the agent actually lives, not just as a web toast. Best-effort
  and a no-op if the owner hasnt linked Telegram.

## [0.120.0] — 2026-09-08

### Added
- **Security posture check** (⚙ → 🛡 Security → Run check). A read-only
  config-risk check, safe to run anytime and run automatically once a day.
  Centres on a per-agent **Telegram exposure score** — audience (how many people
  can reach an agent) × capability (send-email connection, read-write host
  folder, shared memory) — flagging the high-audience × high-capability agents
  where a hostile message does damage. Install-level checks for the host owner:
  identity mode, owner-header spoof, **a shared machine-login source** (the
  headline family risk), the agent cap, and shared fleet keys. The daily sweep
  logs anything that newly appeared (`security.posture_changed`).
- `scripts/agent-disk-check.mjs`: agent volume sizes vs a soft warn threshold
  (`HATCHABOT_AGENT_DISK_WARN_GB`, default 10) — a hard quota isnt available on
  overlay2+ext4.

### Changed / Hardened (family-member readiness)
- **Refuse sharing a machine-login Max source**, and block cross-owner selection
  of one at create/switch, plus restore the owner-match guard on the ~/.claude
  mount — closing the one true cross-owner data breach.
- `--security-opt=no-new-privileges` on the agent container runtime.
- The **agent cap excludes archived agents** (they hold no bot/container/port);
  `/v1/config` exposes it and the New-agent dialog shows "N of M agents used".
- The move-agents-here picker **labels archived agents** ("applies when
  unarchived") instead of looking like a silent no-op.

## [0.119.0] — 2026-09-08

### Added
- **Management-bot role tiers.** The mgmt allowlist is now the *operator* set
  (full authority, unchanged); a new **HATCHABOT_MGMT_VIEWERS** env adds a
  read-only tier — those ids can query the fleet (/list, /logs, /usage, …) but
  cannot mutate, arm /mode, /pause, /resume, or approve joiners. Enforced at the
  broker (keyed on the caller, so it also blocks a viewer natural-language
  request from riding an operator's armed mode) and at the bot for the control
  verbs. Backward-compatible: with no viewers set, every allowlisted id remains
  a full operator.

## [0.118.2] — 2026-09-08

### Fixed
- **Host move/import now reconstitute out-of-`$HOME` tools.** Both run the
  agent's `~/.openclaw/on-rebuild.sh` on the new host after it's healthy, so
  system packages / binaries the agent installed (which don't ride the volume)
  are restored — matching what a rebuild does. (audit-2026-09-08 backlog)

### Notes
- Two audit-backlog items were assessed and found not exploitable (no change):
  the telegram-pool lease "TOCTOU" (the critical section has no `await`, so the
  synchronous better-sqlite3 path can't interleave in a single process), and the
  mgmt join-approval callback (the owner-scoped API already rejects foreign
  agentIds and unmatched codes; one-tap approval is intentional). Details in
  `docs/audit-2026-09-08.md`.

## [0.118.1] — 2026-09-08

### Changed
- Packaging: CHANGELOG brought current (0.116.0–0.118.0) and `package.json`
  version synced to the release.

## [0.118.0] — 2026-09-08

### Fixed
- **Connection reconcile on rebuild.** `syncConnections` now enumerates the
  container's actual gog accounts and **dematerializes any that are in the
  owner's vault but no longer attached** — closing the case where detaching an
  account while its agent was STOPPED left a live credential behind across a
  rebuild. Strictly scoped to vault emails, so an account an agent connected
  itself in chat is never touched.
- **Management bot ignores group chats.** `onMessage`/`onCallback` now refuse
  group/supergroup chats (negative Telegram chat id), so an allowlisted operator
  in a group can no longer surface logs, members, or SOUL.md where non-members
  can read them.
- Removed the operator's personal email address from the public privacy page.

## [0.117.0] — 2026-09-08

### Fixed (12th comprehensive audit)
- **Stale-token detection actually works now.** A plain re-Connect wasn't bumping
  a connection's `created_at` ("last consent"), so the v0.116 stale badge could
  never fire on that path.
- **Session cookie no longer reaches the agent gateway.** The OpenClaw debug-UI
  proxy was forwarding the owner's `hatchabot_session` cookie into the (untrusted)
  agent gateway on both HTTP and WebSocket paths; now stripped.
- **OAuth `client_secret.json` can't leak onto the volume.** A `trap … EXIT`
  guarantees cleanup even when `gog auth credentials` fails under `set -e`
  (previously it rode backups).
- **AGENTS.md no longer grows a duplicate managed section.** `replaceSection`
  treated ``` and `~~~` fences as interchangeable; mismatched fences flipped
  parity and hid the managed heading, appending a fresh copy every rebuild.
- **Archive inspection is truly read-only** — the volume is now mounted `:ro`,
  not just "we only run read commands".
- **Host move/import stopped losing conversations** — both now wait for skills to
  settle before going RUNNING (the same guard rebuild had), closing the
  session-reset race on those paths.
- **Silent data-loss footguns:** the "save conversation before switch"
  (`editCheckpoint`, `moveSourceCheckpoint`) and "keep memory private"
  (`agentPrivate`) checkboxes now reset to their safe default each time a dialog
  opens, instead of carrying the previous card's state.
- Added an `agent_connections(connection_id)` index for the health view.
- Full findings and remaining backlog: `docs/audit-2026-09-08.md`.

## [0.116.1] — 2026-09-08

### Fixed
- Connection health: an attachment with no recorded materialization (pre-dating
  the new bookkeeping) shows as "not tracked yet", not falsely "stale" — a
  pre-migration fleet no longer lights up all-stale on first load.

## [0.116.0] — 2026-09-08

### Added
- **Connections health view** (Settings → Connections): each account shows its
  services, **last-consent date**, and every agent using it with a **fresh /
  stale badge**, its **attach date**, and **last token-pull time**. New
  `agent_connections.attached_at` + `materialized_at` columns; `GET
  /v1/connections` returns per-agent state and a `staleCount`. Staleness =
  an agent's token pulled before the account's latest consent.
- **Public privacy & terms pages** (`/privacy`, `/terms`) served at the https
  origin — the honest, Limited-Use-compliant pages needed to publish the Google
  OAuth consent screen.

### Fixed
- The "no send" attach toggle resets to its safe default each time an agent's
  Connections dialog opens (it was one shared control carrying the last card's
  value).
- The pending-model card no longer claims "will switch to X — still running X"
  mid-rebuild when the model isn't actually changing.
- The OpenClaw Control-UI secure-context notice now points at the https URL
  instead of localhost/SSH.

## [0.115.0] — 2026-09-06

### Added
- **Template gallery** (📋 Templates, top bar): browse your agents as starting
  points and **Start from this** to stand up your own copy — a discovery
  surface over the existing clone flow, with each showing its description and
  what it wires up (setup fields, data sources, credentials). The seed of the
  retail "pick an agent and go" on-ramp.
- **Usage trend + by-source split** in Fleet usage: a daily snapshot is
  recorded each time you open the view, so a **tokens-per-day chart** builds
  over time — the way to actually watch active-memory's per-turn cost — plus a
  bar showing how fleet tokens split across subscription / API-billed / local.
  New: GET /v1/usage/history; usage_snapshots table.

## [0.114.0] — 2026-09-06

### Fixed / Changed
- **Sessions stop abruptly forgetting.** OpenClaw's default idle reset rolled a
  conversation to a blank session after an overnight gap, mid-task (a Cross
  Country trip plan vanished this way). Three convergent changes, fleet-wide on
  each agent's next rebuild:
  - **30-day idle window** (was ~a day) so a normal multi-hour/overnight gap
    RESUMES the thread instead of resetting — the continuous-session behavior
    confirmed live on an actively-used agent.
  - **active-memory plugin on** (scoped per agent, direct chats): a bounded
    memory-recall sub-agent runs before each reply, so even a fresh session
    surfaces the relevant standing facts from MEMORY.md — a reset stops being a
    blank slate. Recall model inherits the session model (per-turn token cost,
    opted into for quality).
  - **AGENTS.md memory habit**: agents are told to write standing facts to
    MEMORY.md as they're settled, and — on a fresh session — to read memory and
    recent daily notes before ever claiming they have no context, instead of the
    jarring "this is a fresh session, I have no memory".

## [0.113.0] — 2026-09-06

### Fixed (11th audit — the v0.106→v0.112 surface; full record in docs/audit-2026-09-06.md)
- **Medium:** `defaultSource` (the installation-wide default AI source) was
  settable by any profile-owner — a co-tenant could override the household
  default and redirect where everyone's new agents land. Now host-owner-gated.
- **Hardening:** `materializeConnection` validates the account email before it
  reaches the `gog auth import` shell line (defense-in-depth); the OAuth
  callback `page()` helper escapes its own arguments; `/connections/google/start`
  shape-checks `services` (was a 500 on a non-array); the state jar gained a
  hard cap.
- **Latency:** bot-inventory getMe and the recycled-bot announcement/surface-
  reset now run concurrently instead of serially — neither can stall an admin
  request or a rebuild for minutes when Telegram is slow.
- **Inspector:** byte-accurate file cap (was JS-char), integer `maxTurns`, and a
  stale-render guard so opening two archived agents in turn can't cross-paint.

Both dedicated security reviewers cleared the OAuth subsystem, the auth-
exemption, the token-decrypting inventory, and the volume-reading inspector with
no critical/major defects; the UI diff had no XSS and no dead buttons.

## [0.112.1] — 2026-09-06

### Changed
- Settings tabs restructured throughout (drawer pattern), extending the
  Telegram-tab layout to the agent-card and primary Settings tabs.

## [0.112.0] — 2026-09-06

### Added
- **🔍 Inspect an archived agent** (read-only). Archiving still releases the
  scarce thing — the Telegram bot goes back to the pool — but the volume was
  always kept whole, and now you can read it back: MEMORY.md and the other
  key files, plus the chat history rendered as readable turns, months later
  without restoring the agent or spending a bot. Reads the volume through a
  one-shot mount (execShellOnVolume); nothing is started or changed. New:
  GET /v1/agents/:id/inspect (+ /file/:name, /transcript).

### Changed
- **Settings tabs tidied throughout**, extending the Telegram-tab pattern —
  controls stay visible, prose and advanced/occasional actions collapse into
  drawers. Agent card: Definition (shared-memory explainer, setup fields),
  AI (checkpoint explainer), Data (git-repo add). Primary Settings: AI
  sources splits into ➕ Add source / 🎙 Voice &amp; media / 🔎 Fleet search
  drawers (a set key auto-opens its drawer so live config is never hidden);
  Runners, Backups, and Runtime get a one-line lead with the detail one
  click away.

## [0.111.0] — 2026-09-05

### Added
- **🔎 Bot inventory** (⚙ Settings → Bot pool): every Telegram bot this
  server holds a token for — serving which agent / free pool stock /
  orphaned token — each live-checked against Telegram (✅ working /
  ❌ revoked / ❓ unreachable). Built for the ~40-bots-per-account BotFather
  ceiling: diff `/mybots` against this list to find strays from old
  installs (which is how 2 of Chris's 5 unaccounted bots were found in the
  retired manual install). Host-owner gated; token values never leave the
  vault. New: GET /v1/bot-inventory.
- Telegram settings tab restructured: Members and Rich messages visible on
  top; Group chats and Bot token are drawers (non-default group modes
  auto-open theirs).

## [0.110.0] — 2026-09-05

### Added
- **Telegram rich messages, on by default.** OpenClaw's `richMessages` was
  unset fleet-wide (= plain text: raw markdown asterisks in chat). The
  control plane now writes `channels.telegram.richMessages` convergently at
  provision — ON unless the owner opts out via the new select in ⚙ Settings
  → Telegram ("On (default)" / "Off — plain text"; `PATCH {richMessages}`;
  applies on the next Rebuild). This is gateway config, not an image change
  — and it's the managed-path answer to a setting agents themselves are
  (correctly) blocked from touching.

## [0.109.1] — 2026-09-04

### Fixed
- OAuth callback authenticates by its single-use state token (the
  SameSite=strict session cookie never rides Google's cross-site redirect).

## [0.109.0] — 2026-09-04

### Added
- **Platform-managed Google connections** — the gog consent flow leaves the
  chat. ⚙ Settings → Connections: a one-time guided OAuth-client setup
  (server owner, exact console clicks + copyable redirect URI), then
  **Connect Google account** runs a normal browser consent — no URL
  copy-pasting, no `--step 2`, no keyring incantations. Refresh tokens live
  in the SecretStore; each person's accounts are their own vault. On any
  agent's ⚙ Settings → Connections, **Attach** puts an account on that
  agent (optionally send-blocked): live immediately when running,
  re-materialized on every rebuild via `gog auth import`, with the
  non-interactive keyring plumbing bootstrapped automatically. Disconnect
  is detach-aware; removing an account from the vault pulls it off every
  agent and revokes the token at Google. The consent click itself stays
  human — that's Google's floor, and now it's the ONLY step left.
  `HATCHABOT_PUBLIC_URL` pins the redirect URI (set on this install).

## [0.108.0] — 2026-09-04

### Fixed
- **Recycled pool bots announce their new life again — and surface buried
  chats.** The re-lease announcement looked prior chatters up through the
  departed agent's membership/channel rows, which delete scrubs and archive
  unlinks — so by lease time the list was empty and nobody was told the bot
  had a new agent (Chris found his sitting silently in Telegram's Archived
  folder). Release now captures the chatter list into the pool row
  (`telegram_pool.prior_chat_ids`) while the rows still exist; the lease
  announcement reads it, adds an "if you'd archived this chat…" hint (the
  message itself pops an unmuted chat out of the Archived folder — the
  folder is per-user client state no bot API can touch), and consumes the
  list.
- **Recycled bots shed their previous life's API-settable surface** on
  lease: description, short description, and the command menu are cleared.
  BotFather-only settings (`/setprivacy`, `/setjoingroups`) survive
  recycling by Telegram's design and can't be reset by any API — the Group
  chats panel's "Check this bot's settings" already reports the live state
  via getMe, and the quick-help now says recycled bots keep those settings,
  so check rather than assume defaults.

## [0.107.0] — 2026-09-04

### Added
- **⭐ Default AI source.** One source per installation can be flagged
  "Default" (⚙ Settings → AI sources, beside Shared) — it's preselected in
  the new-agent form for everyone who can see it, and wins the silent pick
  on imports/derives/accepts when no source is chosen explicitly. Set it on
  a Shared setup-token source and the whole household lands on it by
  default; an unshared default only applies to its owner (the UI warns).
  Single-select, schema-enforced (`ai_profiles_default_one`); a member's
  explicit choice always overrides.
- **PDF creation in the base image.** `pandoc` + `weasyprint` (+
  fonts-liberation): agents can now produce real PDFs from markdown or
  HTML/CSS (`pandoc doc.md -o doc.pdf --pdf-engine=weasyprint`) — meeting
  packages, notices, reports. LaTeX-free on purpose (small, CSS-styled).
  OpenClaw stays pinned at 2026.7.1-2; capability probes, drift guard, and
  the Runtime pane description cover the new stack. Applies per agent on
  its next Rebuild.

## [0.106.0] — 2026-09-04

### Fixed (10th audit — the v0.100→v0.105 feature burst; details in docs/audit-2026-09-04.md, Round 10)
- **Critical:** inbox-accept let a share recipient bind a new agent to a
  FOREIGN owner's AI profile (billing their Max subscription) or host —
  `importTemplate` now validates both (own-or-shared profile, own host) for
  every import path.
- **Push-definition** now renders children from the master's raw template
  layer (a value-filled master pushed its own values over every child's and
  froze the layer), preserves each child's own "## Data sources" section,
  and carries the master's current field declarations to children.
- **Proposal merge**: claim-first (no concurrent double-append), appends to
  the raw layer (not the rendered read-back), capped reads, reopened on
  write failure; distill capped at 3 pending per child (flood guard);
  proposals scrubbed when their master is deleted.
- **Import rollback** now cleans env secrets when a later repo-binding write
  fails (single rollback list); **clone** works again on agents with
  required no-default fields (lenient + the source's own values).
- **Template schedules**: idempotent application (dedupe by name; applied
  entries dropped individually — no more duplicate crons on retry);
  seconds-accurate intervals (20s no longer became the CLI-rejected "0m");
  disabled crons no longer travel and come back enabled.
- **Web**: grandchildren (clone of a child) rendered nowhere — cards and TOC
  now nest recursively; stale cron-edit state could silently delete an
  unrelated task — edit mode resets per open, with a visible cancel;
  interval tasks refuse the cron-only edit form; TOC duplicate group
  headers; escaping/URL-encoding minors.
- **Connections (live-verified)**: non-interactive `gog auth remove` needs
  `--force` — Disconnect always failed in production; also leading-dash
  email refusal and `--` separator against flag injection.
- Files GET counts bytes (multibyte files no longer truncate mid-character
  and save back truncated); runtime-capabilities probes no longer report
  "command not found" as a version; derive/accept name caps.

## [0.105.0] — 2026-09-04

### Added
- **Settings → Connections tab.** Shows the Google accounts an agent is
  signed into via its gog tool (`gog auth list --json` in the container —
  the control plane lists and revokes, it never reads a token), with a
  per-account **Disconnect** (removes the stored refresh token; strict
  email-shape gate before anything reaches a shell). Loaded lazily on tab
  open. Carries the member-access warning up front: every allowlisted member
  can use these connections, including sending mail unless the account was
  added with `--gmail-no-send`. New: GET /v1/agents/:id/connections,
  DELETE /v1/agents/:id/connections/:email (owner-only, RUNNING-only).
- **`datasource` setup-field target — per-child repo bindings.** A master
  can declare a text field (e.g. `docs_repo`) whose value is a git repo URL;
  deriving/importing/accepting a copy turns it into a REAL git data source
  on the new agent — own deploy key generated, private half in the
  SecretStore, cloned on first build (best-effort: a private repo waits for
  its key to be added, then clones on rebuild). Split off like env fields:
  never substituted into files, never in paramValues — after import the
  Data tab owns the binding. URLs are validated before the agent is created
  (shape, reserved clone names, same-name clash), and a failed
  materialization rolls the fresh agent back whole. Declared datasource
  fields take no default (a default URL would bind every child to the same
  repo) and are excluded from Apply-values/push-definition resolution, so a
  required repo binding can't block later re-renders. The Condo pattern
  end-to-end: declare `docs_repo` on the master, derive "Building Two Helper",
  paste Building Two's repo — the child arrives wired.

## [0.104.0] — 2026-09-04

### Added
- **Schedules travel with templates.** Export/Share/Send/Derive/Clone now
  carry agent-turn scheduled tasks as DECLARATIONS (name, cron/interval, tz,
  message — never scripts or state); an imported or derived copy recreates
  them the moment it reaches RUNNING (parked on the record until the gateway
  exists; retried on the next provision if any fail). A derived Portfolio Coach
  arrives with its briefings already scheduled.

## [0.103.0] — 2026-09-04

### Added
- **Distillation — the child→master return flow.** On a child's ⋯ menu,
  **💡 Propose to master** has the child's own model write up its most
  valuable generalizable lesson (strict prompt: no names, amounts, dates, or
  identifying specifics) and parks it as a proposal on the master. The
  master's **📥 Proposals** dialog shows each with Dismiss / Merge / Merge +
  Push: merge appends to the master's AGENTS.md under a provenance comment
  (snapshot first; the master's template layer stays coherent), push carries
  it to every child with their own values re-applied. The owner's click is
  the privacy filter between one deployment's history and the template the
  siblings receive. New: agent_proposals table, POST /v1/agents/:id/distill,
  GET /:id/proposals, POST /:id/proposals/:pid/resolve.
- **TOC legend nests children under masters** (↳, indented), matching the
  card view; **⏰ Tasks are editable** (✏️ Edit prefills the form; save
  creates the replacement before deleting the original).

## [0.102.0] — 2026-09-04

### Added
- **Master → child lineage** (the condo/productization pattern). Agents
  record which same-installation master they were derived from
  (`agents.parent_agent_id`; captured by Clone, by 📨 Send→accept via the
  share's new `source_agent_id`, and by the new derive flow). The fleet view
  nests children **indented under the master's card**. Two new master-card
  buttons: **👪 New child** (`POST /v1/agents/:id/derive` — template export
  with NO memory, the child's own setup values incl. env credentials, own
  bot, lineage set) and **⬇ Push to children**
  (`POST /v1/agents/:id/push-definition` — re-renders every RUNNING child's
  SOUL/AGENTS from the master's current files with the child's own values,
  snapshot-first per child, memory untouched; the pushed files become the
  child's new template layer so its Setup values keep working). Non-running
  children are skipped by name, never half-updated. Child→master
  distillation remains the designed next step.

## [0.101.1] — 2026-09-04

### Changed
- **Settings → Runtime documents what the base image carries** (OpenClaw,
  Claude CLI, gog, embedding model, the PDF/OCR stack) and points at the
  Fleet search key; the live capability probe now reports tesseract /
  ocrmypdf / pdftotext / qpdf versions, so the list can't drift from the
  image.
- **🏷 Sync name is name-aware**: the card fetches the bot's live Telegram
  display name (getMe, cached 10 min per agent, invalidated on rename) —
  the button greys out when it already matches, and lights amber with a
  "currently named X" tooltip when it doesn't.

## [0.101.0] — 2026-09-04

### Fixed
- **Averted: v0.100.0 would have disabled web search fleet-wide on the next
  rebuild.** It wrote `tools.web.search.enabled false` for keyless agents —
  but the live fleet runs with the key UNSET (= enabled by default) on the
  DuckDuckGo baseline. Caught by Chris questioning the feature before any
  rebuild ran. Search is now written explicitly **true for every agent** —
  it's mandatory, not key-gated.

### Added
- **Fleet search key** (⚙ Settings → Media): one Brave Search API key
  upgrades every agent's search provider on rebuild — media-key pattern
  (write-only secret, host-owner routes GET/PUT/DELETE /v1/search-key,
  injected as BRAVE_API_KEY at provision). A per-agent BRAVE_API_KEY env var
  overrides it with the agent's own quota.
- **PDF/OCR stack in the BASE image** (poppler-utils, qpdf, tesseract-ocr,
  ocrmypdf): image-only pages in scanned PDFs silently drop without local
  OCR — a silent-fail class proven live (the condo agent missed 7 pages of
  vendor approvals). Base, not derived, on purpose: every agent gets handed
  PDFs eventually. Lands with the next `upgrade-image` run; drift guard
  added.

## [0.100.0] — 2026-09-04

### Added
- **Per-agent web search** (the connections follow-up): an agent with a
  `BRAVE_API_KEY` env var gets OpenClaw's managed web_search enabled on its
  next rebuild (provider auto-detected from the key); removing the key
  converges it back off. Composes with env-target template fields — a shared
  Portfolio Coach can ask for the search key at import and arrive with working
  live-data briefings.
- **Proposal cards survive pane reloads**: 💬 Manage persists proposals into
  the session transcript; a reopened pane re-renders still-pending cards
  with live Confirm buttons and shows resolved ones as notes — a long
  authoring turn can no longer lose its card to a dropped connection.
- HTTP tests for `POST /v1/join` (the unauthenticated invite redemption —
  the last untested internet-facing route): happy path, single-use, bad/
  missing codes, no-verifier token behavior.
- `data/` is chmod 700 at boot; stale `data/tls` + `data/server.log`
  artifacts removed. Field notes from the live HOA Helper inspection
  recorded in connections-design.md (productization groundwork).

## [0.99.0] — 2026-09-04

9th audit (six parallel auditors; record in docs/audit-2026-09-04.md).
Same-day fixes:

### Security
- **The mgmt CLI child is now a pure completion engine.** `claude -p` print
  mode had its own live tool surface (host file reads + read-only Bash, cwd
  beside `.env` with the secret-store master key, full env inherited) — a
  prompt-injected chat could read every fleet secret. Now: `--tools ""`,
  `--strict-mcp-config`, `--no-session-persistence`, scratch cwd (0700),
  minimal env allowlist; tool results fenced against role-spoofing.
  Verified live end-to-end after lockdown.
- Cleared group-access no longer leaves a stale open room on the volume —
  the group config block writes unconditionally and converges.

### Fixed
- Control-plane crash via unhandled stdin EPIPE when the CLI child exits
  before draining a large prompt (reproduced, then pinned by test).
- Web-chat history capping now respects the Messages-API grammar
  (`sanitizeHistory`) — long api-key sessions no longer die with orphaned
  tool_results; concurrent sends 409 instead of silently losing a turn;
  session eviction is LRU; per-session pending stores are swept; ambient
  CLAUDE_CODE_OAUTH_TOKEN can't hijack machine-login; CLI scratch home
  derives from HATCHABOT_DB's directory; raw CLI JSON never shown as prose;
  /group-chats 404s for foreign agents; HATCHABOT_CLI_TIMEOUT_MS override.
- Hygiene: dead binding, ENV_NAME_RE actually shared, GroupAccess single
  declaration, Persona in the proposal card's full-content view, maxlength
  on new inputs. 24 new tests (786); 10 doc corrections.

## [0.98.0] — 2026-09-04

### Added
- **Group-chat access policy, per agent** (⚙ Settings → Telegram → 👥):
  *Members only* (default — matches OpenClaw's own allowlist: an accidental
  addee is ignored), *Nobody*, or *one bound room* where room membership is
  the invite — `groupPolicy: open` scoped to a single chat id with
  `requireMention`, never channel-wide, so the accident blast radius is the
  one room the owner chose (their explicit security requirement). Rooms are
  discovered from the gateway's group sessions ("Find rooms" — add the bot,
  say anything in the room, pick it). Mode changes CONVERGE on rebuild (the
  groups map is always rewritten, so a stale open-room entry can't survive a
  switch back). New: `agents.group_access`, PATCH `groupAccess`,
  `GET /v1/agents/:id/group-chats`.

## [0.97.0] — 2026-09-04

### Added
- **Scheduled tasks can be CREATED now** — the verb every interface lacked
  (a definition could *describe* an 8am briefing; only a real gateway cron
  fires one). `POST /v1/agents/:id/crons` {name, message, cron|everyMinutes,
  tz} maps onto `openclaw cron add` with announce-to-chat delivery on by
  default; the ⏰ Tasks dialog gains a New-task form (name, cron expression,
  timezone, message).
- **Telegram group-chat quick help with a live check** (⚙ Settings →
  Telegram → 👥 Group chats): the two BotFather steps — which no API can
  change — plus a getMe-backed ✅/⚠ status per toggle
  (`GET /v1/agents/:id/group-readiness`).

## [0.96.0] — 2026-09-03

### Changed
- **The management assistant needs no credential at all now.** Measured
  yesterday: Anthropic refuses Max setup-tokens on direct Messages calls
  (generic 429 even when idle). Rather than requiring an API key — an
  adoption hurdle — subscription sources now ride the **Claude CLI on the
  host**, the surface Max actually sanctions: machine-login spawns with the
  host's own ~/.claude; a setup-token is decrypted into
  CLAUDE_CODE_OAUTH_TOKEN with a scratch HOME. The broker's tool loop stays
  ours; the CLI is only the model call, with a strict emit-one-JSON-object
  tool protocol (the broker validates everything downstream). An api-key
  source, if one exists, is still preferred (faster); auto-pick order is
  api-key → setup-token → machine-login. 🛠 Management can now flag any
  Anthropic source, machine-login included.

## [0.95.0] — 2026-09-03

### Added
- **💬 Manage — the web management chat pane (management Phase C).** The
  Telegram assistant's broker, hosted in-process in the control plane, one
  session per signed-in owner: ask about the fleet or say what to create or
  change, and every mutation becomes a card IN THE PANE showing the full
  SOUL.md/AGENTS.md/Dockerfile with a Confirm button. Three properties keep
  it sound: the broker's /v1 calls dispatch through the server's own router
  carrying the caller's auth (the pane can never exceed the person typing);
  the LLM runs server-side on the 🛠 Management source; confirmations are the
  same single-use, TTL'd records as Telegram's. Read-only until the explicit
  "Allow changes" toggle. The LLM loop gained conversation history for this
  (Telegram stays stateless by design).
- **Env-target setup fields (sharing Phase 2b).** A template field with
  `target: env` asks the importer for a credential (masked input), which
  lands as a real agent env var — secret into the SecretStore BEFORE first
  boot, never stored in paramValues, never substituted into files, never
  echoed. Declaration-time guard: the derived NAME must pass the same
  reserved-name policy as the env route (a template cannot declare
  `{{anthropic_base_url}}`). Templates can now ship fully self-contained —
  the Portfolio Coach can ask for its market-data key at import.
- **The mgmt Telegram bot no longer blocks on a confirmed create** (audit
  backlog #1): authoring confirms execute detached; the card is the
  completion signal, and other messages/buttons process mid-build.

## [0.94.0] — 2026-09-03

Backlog burn-down (categories 3 + 4 of the 2026-09-03 audit) + HTTPS.

### Added
- **Env vars travel.** A full export (Download, Restore, Move to another
  cluster) now carries each env var's name AND value; import recreates them —
  policy-checked, so a crafted archive can't smuggle a reserved
  proxy/credential/loader variable — before the container first boots, and
  rolls them back with everything else on failure. A var whose secret is
  missing fails the export loudly instead of shipping a silently broken
  agent. Shared templates still carry names only. (Reserved-name policy
  extracted to orchestrator/envPolicy.ts, shared by route and import.)
- **CLI parity**: `hatchabot env <agent> [set NAME [value] | rm NAME]`
  (value from stdin when omitted — secrets stay out of shell history),
  `hatchabot checkpoint <agent>`, `hatchabot deny <agent> <code>`.
- **Snapshots can be pruned**: a × button per snapshot row wires up the
  previously dead DELETE route.
- **HTTPS**: documented `tailscale serve` as the recommended path (auto
  certs, localhost consumers untouched) and native TLS
  (`HATCHABOT_TLS_CERT`/`HATCHABOT_TLS_KEY`) as the no-tailnet option.

### Tests
- HTTP coverage for the audit's riskiest untested routes: pairing approve
  (incl. the asSelf owner-link branch), file GET/PUT gates, snapshot
  create/restore/delete, member removal, plus env round-trip/tamper tests.
- Mgmt branches: LLM-proxy 502 mapping, heartbeat offline derivation,
  broker rate gate, create_agent poll-timeout. 753 tests total.

## [0.93.0] — 2026-09-03

8th audit (six parallel auditors; record in docs/audit-2026-09-03.md).
Same-day fixes:

### Fixed
- **Presence could die silently**: a >64-char "model via source" label made
  every mgmt heartbeat 400 — sender truncates now, drift guard added.
- **Mgmt `/logs` printed raw JSON** — the client finally handles the route's
  real `{ text }` shape.
- **The confirm card now shows everything it approves**: full
  SOUL.md/AGENTS.md/Dockerfile posted as messages above authoring/build
  cards; previews state how many lines they clip. (Injected content below
  the 14-line fold was the audit's one major security finding.)
- **A second operator's tap no longer destroys a pending authoring card**
  (proposer-bound slow path; honest "Not your confirmation" toast).
- **Direct file/persona edits update the template layer** — "Apply values"
  no longer reverts an approved rewrite to the import-time copy; master
  seeding also moved inside the busy guard.
- `paramValues` no longer visible to member-role viewers or `?all=1`.
- Empty `PUT /params` body 400s instead of silently resetting; cleared web
  fields send `''` instead of resurrecting defaults; empty `update_definition`
  files refused; choice/multichoice must declare options; multichoice options
  may not contain commas.
- Store: transactional single-select for the 🛠 Management flag + partial
  UNIQUE index; `getSnapshot` survives a torn row.
- 13 stale-docs findings fixed (control-interfaces, management-broker,
  features, sharing design, ai-profiles); three new drift-guard tests.

## [0.92.0] — 2026-09-03

### Added
- **The management bot manages runtime images.** Read tools `get_runtime`
  (base image's OpenClaw version vs npm latest), `list_images` (base + derived
  with build status and pin counts), and `get_image_log`; confirm-gated
  `build_image` (the Dockerfile snippet IS the card, 10-min TTL),
  `rebuild_image` (optionally onto a newer base), and `remove_image` (refused
  while pinned, before a card is ever shown). Base image *builds* remain a
  host operation (scripts/build-runtime.sh) by design.
- **`multichoice` setup-field type** — a template field whose value is any
  subset of its options, rendered as checkboxes in the import form and the
  Setup values panel, substituted as natural prose ("buy-and-hold, swing").
  Validation rejects picks outside the options at import and edit time.

## [0.91.0] — 2026-09-02

### Added
- **The management bot's LLM rides your AI sources — no separate key.** The
  control plane proxies the bot's chat calls (`POST /v1/mgmt/llm/complete`)
  with the credential of whichever Anthropic source you flag as
  **🛠 Management** in ⚙ Settings → AI sources (single-select; auto-picks
  api-key first, then setup-token, when nothing is flagged). The credential is
  decrypted per-call server-side and never reaches the bot process — the bot
  keeps holding only its cli-token. Machine-login and local sources can't back
  a raw API call and say so. `HATCHABOT_MGMT_ANTHROPIC_KEY` remains as an
  explicit override. The presence strip/heartbeat now reports e.g.
  "claude-sonnet-5 via Claude Max Setup Token".
- **Setup values are editable on a template MASTER, not just imported
  copies.** An agent whose fields were declared right here (its live files
  still carrying `{{placeholders}}`) seeds its raw layer from those files on
  the first Apply — so authors configure in place instead of the Send→Import
  round-trip. Files with no placeholders are refused with a pointer rather
  than silently no-oped.
- Agent-name deep-link now *looks* like a link (accent color, ↗ tail,
  hover underline).

## [0.90.0] — 2026-09-02

### Added
- **The management bot is visible.** It heartbeats to the control plane every
  30s (`POST /v1/mgmt/heartbeat`, owner-scoped via its own cli-token), and the
  web app shows a slim presence strip above the agent cards — online/offline
  dot, @handle deep link, 🔒 read-only / 🔓 read-write, LLM model, operator
  count — deliberately not an agent card (no container, no members). The
  ⚙ Settings → Access line now uses the same live status instead of guessing
  from cli-token timestamps. New `GET /v1/mgmt/status`.
- **The management bot can author — with one human tap on the full spec.**
  Two new confirm-gated tools: `create_agent` (name, persona, complete
  SOUL.md/AGENTS.md, template setup fields) and `update_definition` (full-file
  replacement + persona + field declarations, with a line-diff stat measured
  against the LIVE file on the card). The model composes; the broker validates
  with the control plane's real `TemplateParamSchema`, refuses name clashes
  and bad fields before any card is shown, and chooses placement itself (local
  host, the fleet's majority AI profile — never the model's pick). The card
  carries the whole spec server-side (10-min TTL — you're reading a document,
  not a verb); on confirm the broker creates, waits for RUNNING, writes files
  (each behind the server's automatic pre-edit snapshot), and declares fields.
  SOUL/AGENTS editing thereby graduates off the Forbidden list; MEMORY.md,
  secrets, and delete stay forbidden. LLM output budget raised 1024 → 8192
  tokens so a full SOUL.md can be composed in one call.

### Fixed
- Authoring confirms outlive Telegram's ~15s callback window — the tap is
  answered immediately and the card shows "⏳ Working…" while the create/write
  sequence runs, instead of a hanging button and a late answer that throws.

## [0.89.0] — 2026-09-02

### Added
- **Setup values are editable after import.** A configured template copy keeps
  its field declarations, its applied values, AND the raw placeholder layer —
  so 📖 Definition → **Setup values** can change any answer (or **Reset to
  defaults**) later, re-rendering SOUL.md/AGENTS.md/persona in place with a
  snapshot taken first. No more Share→Import round-trip to flip "enable
  LEAPS". Import previously LOST the field declarations on the copy — fixed,
  so re-sharing a configured copy asks the next importer too. New
  `PUT /v1/agents/:id/params`.
- **Rehost guards**: an image-pinned agent refuses a cross-cluster move until
  the pin drop is stated (pins don't travel; API `allowDroppedPin`, CLI
  `--drop-pin`), and preflight refuses moving onto an OLDER runtime image
  (the config-schema hazard) via numeric version compare. New real-HTTP
  two-server integration test for the whole rehost transport.

## [0.88.1] — 2026-09-02

### Changed
- **🏷 Sync name promoted to the agent card** (from the ⋯ menu). Pool bots are
  renamed automatically; a bot you pasted from BotFather deliberately never is
  — this button is the only way those take the agent's name, and it was buried.
- **Bot renames announce themselves in the chat**: on a successful rename
  (Sync name, or renaming the agent), every member gets a DM from the bot —
  "This bot is now named X. Same agent, same chat — only the name changed" —
  so the label never changes silently under people.
- **Runtime-image pin moved from the Definition tab to Environment** — the
  Definition tab is the agent's mind; which docker image the container runs is
  infrastructure ("what the container runs with", beside the env vars).

## [0.88.0] — 2026-09-02

### Added
- **Link your Telegram to your login** — the explicit form of the "pair once
  per person" promise, which a fresh account could never actually reach: its
  first self-approval minted the owner a second time as a member named from
  their Telegram profile, and the account-level link never formed (found when a
  second Google login imported a shared agent and got "Christopher wants to
  talk to this agent" from its own bot). A pairing card now offers **That's me
  — link** alongside "Let them in": choosing it binds the owner seat, records
  the Telegram id on the ACCOUNT (`accounts.telegram_user_id` — survives
  deleting every agent), absorbs any duplicate member rows that identity
  minted earlier, and every agent created or imported afterwards admits you
  automatically. ⚙ Settings → Access shows the link status with **Unlink**
  (existing agents keep working; only future auto-admit stops). New
  `GET /v1/account`, `DELETE /v1/account/telegram`, `asSelf` on pairing
  approve.

## [0.87.0] — 2026-09-02

### Added
- **Template setup fields** (sharing Phase 2a — the "operating template").
  Write `{{investment_style}}` into SOUL.md/AGENTS.md (or the persona) and
  anyone importing a shared copy is asked to fill it: export auto-derives every
  hand-written placeholder as a required text field, and 📖 Definition →
  **Setup fields** declares richer ones (label, help, text/longtext/choice/
  boolean, default, required). Values are validated before anything is created
  (one error naming every missing/invalid field) and substituted into the
  seeded files before the agent boots — memory is never a substitution
  surface. The web renders the form on file-import and inbox-accept
  (client-side template peek, graceful fallback); the CLI prompts
  interactively (`--values '{…}'` for scripts); `GET /v1/inbox` exposes each
  share's fields. The template carries field definitions and defaults only —
  never the author's own filled values, keeping the no-secrets guarantee.

## [0.86.1] — 2026-09-02

### Fixed (7th audit — see docs/audit-2026-09-02.md)
- **⟳ Sync models button now works** — the commit that added it shipped only
  the button; the function was never written. Same class as the dead 📊 Sources
  button: `npm test` (check-web) now fails if any inline handler names an
  undefined function, so this can't ship again.
- **Production data hygiene**, deployed and verified live: CLI tokens minted
  before expiry existed were eternal (backfilled to +90d); orphaned decryptable
  Telegram bot-token secrets are swept at boot; DELETED tombstones no longer
  retain gateway tokens, memberships (Telegram-ID PII), invites, or
  source/env/seed rows — one-time migration scrub + the delete path scrubs
  going forward. Row mappers survive a torn JSON value instead of bricking
  every fleet endpoint; email/account lookups get NOCASE indexes.
- **`claude-opus-5` removed from the web model list and e2e** — the model whose
  missing claude-cli catalog entry broke compaction fleet-wide had been
  resurrected in the web fallback list. New `test/driftGuards.test.ts` bans it
  and pins the other silent-drift pairs (embed paths ↔ Dockerfile,
  OPENCLAW_VERSION defaults); the build script passes
  `LLAMA_CPP_PROVIDER_VERSION` through and warns when an OpenClaw bump leaves
  the plugin pin implicit.
- **CLI `--include-memory` was missing from BOOL_FLAGS** — it silently
  swallowed the following argument; fixed and documented (template memory is
  excluded unless you pass it).
- **📨 Send is refused in password mode** (route + hidden button) — shares bind
  to the recipient by email, which password-mode principals don't have; the
  share would have sat unclaimable forever.
- Pairing-code validation unified at `{4,16}` (the LLM-tool path rejected
  13–16 char codes the button path accepted); CLI derived-image tag scheme now
  imports `deriveTag` instead of re-spelling it; removed the unused `ollama`
  dependency and dead code; docs accuracy pass (features.md was stamped
  v0.31.2 and missed five shipped features).

## [0.86.0] — 2026-09-02

### Added
- **Derived runtime images** (⚙ → Runtime, or `hatchabot image`, host owner
  only). Build an image `FROM hatchabot-runtime:<base>` plus your own Dockerfile
  lines — for system packages (apt) a volume install can't provide (ffmpeg,
  LaTeX, a heavy numpy stack) — then pin an agent to it. Your lines run as
  **root**, and the image restores `USER node` (the runtime contract the volume
  and Claude Code depend on), so you never write your own `FROM`/`USER`. The
  Dockerfile is kept so **Rebuild** reruns it against a promoted base after a
  fleet upgrade; delete is refused while an agent still pins it. New
  `derived_images` store, `POST/GET/DELETE /v1/images` (+ `/rebuild`, `/log`),
  `hatchabot image derive|list|rebuild|rm|log|pin|unpin`, and a manager UI with
  live build output. Building runs a Dockerfile on the box — host-owner gated,
  never exposed to a co-tenant. See `docs/embedding-and-images.md` → Derived
  images.

## [0.85.0] — 2026-09-01

### Added
- **Local memory embeddings, baked into the runtime image (shared).** Semantic
  (vector) `memory_search` needs a `local` embedding provider that wasn't in the
  image, so fleet-wide semantic recall silently degraded to keyword-only. The
  runtime image now bakes the `@openclaw/llama-cpp-provider` plugin (with its
  native `node-llama-cpp` addon) and the `embeddinggemma-300m` GGUF model
  **outside `/home/node`**, so every agent shares one copy from the image
  instead of duplicating ~385 MB onto each volume (~13 GB across the fleet). Each
  agent's volume keeps only a tiny `--link` registry pointer; provisioning points
  `memorySearch.local.modelPath` at the shared model. Existing agents pick it up
  on their next Rebuild (memory preserved). See `docs/embedding-and-images.md`.

### Changed
- `scripts/build-runtime-image.sh` accepts `IMAGE_TAG` so a content revision of
  the image (like this embedding bake) gets its own tag without clobbering the
  proven `:OPENCLAW_VERSION` image — supports the candidate → pin → promote flow.

## [0.84.0] — 2026-09-01

### Added
- **Send an agent to another user's inbox** — Phase 1 of
  `docs/sharing-and-templates-design.md`. A **📨 Send** action on the card ships
  a trained copy (the same secret-free template as a shared file — persona and
  instructions, no bot token, no members, no history) to another user on this
  server by email, delivered in-app instead of download → email → import. It
  lands in their **📥 Inbox** (header, with a live count badge); they Import it
  as a fresh agent they own, on their own bot, or Dismiss it. A send to an email
  that hasn't signed in yet waits and binds to them on first sign-in. Accounts
  are registered as users sign in, so the recipient picker fills in over time;
  sending by typed email always works.

## [0.83.1] — 2026-09-01

### Fixed
- **The ⋯ card menu is no longer clipped by the jump legend.** It opens leftward
  from the button and its left edge slid under the pinned legend, which (higher
  z-index) rendered on top of it. Raised the menu above the legend so it's fully
  visible. (Opening it rightward instead would push it off the card's right
  edge, since ⋯ is the last action.)

## [0.83.0] — 2026-09-01

### Added
- **"📝 Save chat to memory" on the agent card (⋯ menu, running agents).** The
  standalone form of the pre-switch checkpoint: the agent writes the current
  conversation's key facts into MEMORY.md/today's file on demand (~20s), so they
  survive a reset you can see coming — before archiving, before `/new`, or just
  to force durable facts down. `POST /v1/agents/:id/checkpoint`; it writes to
  memory and resets nothing. The checkpoint prompt was neutralised (it no longer
  claims a reset is imminent) so it's honest whether triggered manually or by a
  source switch. Verified live end-to-end.

## [0.82.0] — 2026-09-01

### Added
- **📊 Sources button on the main page**, beside Health and Usage. Opens a
  breakdown of which agents are on which AI source (with credential type and a
  per-source model split), a per-source agent list showing each agent's current
  model, pins, and pending rebuild-time changes, and a fleet-wide "models in use
  now" histogram — the web equivalent of `hatchabot sources`. Rendered from
  already-loaded data, so it opens instantly.

## [0.81.1] — 2026-09-01

### Changed
- **The agent card names its AI source**, e.g. "Household Claude · claude-opus-4-8",
  so you can see at a glance which source each agent is on without opening
  Settings. Shown only when more than one source exists (with a single source
  it's the same for every agent). Complements the existing per-source rollup
  (Settings → AI sources, and `hatchabot sources`).

## [0.81.0] — 2026-09-01

### Added
- **The memory checkpoint now covers the bulk "Move agents here" path too**, not
  just the single-agent AI switch. The move dialog gains the same default-on
  "Save each conversation to memory first" checkbox, with a note that it adds
  ~20s per agent and only applies when rebuilding now. Each agent's summary runs
  as the first step of its own rebuild, so a fleet move no longer resets every
  conversation unsaved.

## [0.80.0] — 2026-09-01

### Added
- **Save the conversation to memory before switching an agent's AI source.**
  Switching an agent between AI backends (e.g. machine-login → setup-token)
  restarts it on a different engine, which makes OpenClaw reset the live Telegram
  thread — the agent "forgets" what was just discussed. It's an inherent
  consequence of the backend change, not a bug we can suppress (verified: the
  gateway's claude-cli runtime can't read the env token, so the two backends
  can't be made identical). So instead, at the one moment Hatchabot knows the
  reset is coming, it does what OpenClaw's own model prescribes — promote the key
  facts into memory. A checkpoint checkbox (default **on**) on the agent's AI
  tab has the still-running agent write a short summary of the current
  conversation into `MEMORY.md`/today's memory file before the rebuild, so the
  context survives the reset. Best-effort and bounded: a slow or failed summary
  never blocks or fails the switch. Verified live end-to-end. Durable notes the
  agent already saved are unaffected — this is only about the *current* chat.
  Bulk-move integration deliberately deferred until this is exercised more.

### Notes
- The recovered/checkpointed memory also surfaced the standing gap that
  `memory_search` needs: the `local` embedding provider isn't installed
  (`@openclaw/llama-cpp-provider`), so semantic recall over memory files is
  paused fleet-wide (keyword FTS still works). Separate from this change.

## [0.79.1] — 2026-09-01

### Changed
- **A source with no running agent now says why its model list is short.** The
  "+ add model" dropdown is absent on such a source because it can only see the
  offline curated set (which it already lists in full) — not a bug, but it read
  as inconsistent next to a source with live agents showing the full runtime
  catalogue. The empty state now explains: common models only until an agent
  runs on the source, then Sync (or the auto-probe) reveals the rest.

## [0.79.0] — 2026-09-01

### Added
- **"⟳ Sync models" on each AI source** reconciles its switchable-model list with
  what the runtime serves right now. The app already auto-*pruned* models the
  runtime stopped serving (on dialog open), but never *added* newly-shipped ones
  — so a new Claude model showed in the "+ add" dropdown yet agents couldn't
  switch to it until it was added by hand. Sync closes that in one click. A
  confident live answer (a running agent to probe) is authoritative — adds new,
  drops retired; without a running agent it can only add, never remove, so a
  source isn't shrunk to the offline fallback. It reports exactly what changed.

## [0.78.1] — 2026-09-01

### Changed
- **The default-model field is a real dropdown when adding an Anthropic source**,
  so you can pick the default (sonnet, haiku, …) at creation instead of it always
  reading `claude-opus-4-8`. The previous autocomplete looked single-valued
  because it was prefilled. An "Other (type an id)…" option keeps a newer,
  not-yet-listed model reachable; local and Gemini sources keep the plain field.

## [0.78.0] — 2026-09-01

### Fixed
- **A new Anthropic AI source now comes with the full Claude line-up as
  switchable models**, instead of being stuck on its single default. A source
  created with no explicit `models` (the normal case from the web form) was
  stored with an empty alternates list, so every agent on it could only run the
  default until the owner hand-added each model — which read as "the setup-token
  source only offers one model." Subscription and Anthropic-API-key sources are
  now seeded with the curated Claude set (the same list the model picker offers
  and the usage rollup prices against); an explicit list still wins, local and
  Gemini sources are untouched, and the runtime auto-clean still prunes any
  model the CLI doesn't actually serve once a live agent exists.

## [0.77.2] — 2026-09-01

### Changed
- **"Add source" moved above the "Voice & media" section**, right under the
  source fields it belongs to — it had been stranded below an unrelated section.
- **A Show/Hide toggle on the API-key and setup-token fields**, so you can
  reveal what you pasted to check the copy was right, then hide it again. The
  value never leaves the field either way.

## [0.77.1] — 2026-09-01

### Added
- **The "Default model" field is now a Claude-model picker**, not blind
  free-text. For an Anthropic source (subscription, or an API key with vendor
  Anthropic) it offers the known Claude model ids as a dropdown, prefills
  `claude-opus-4-8`, and still accepts a hand-typed newer id — so the common
  case needs no typing and a typo can't silently create a source that provisions
  green and fails on first use. Gemini and local sources keep a plain field with
  a format hint.

## [0.77.0] — 2026-09-01

### Added
- **A fleet-by-source / by-model summary.** `hatchabot sources` prints which
  agents are on which AI source, a model histogram ("what everything runs now"),
  and a per-source agent list with pins and pending rebuild-time model changes.
  In the web app, each AI source now carries an expandable "<n> agents · Nx
  <model>" line listing its agents and their current models — the summary lives
  where you manage sources.

### Fixed
- **"Move agents here" is disabled when every agent is already on that source**,
  instead of a click that produced only a fleeting toast (or, if missed, seemed
  to do nothing). The button's tooltip says why, and shows the movable count
  when there is one.

## [0.76.2] — 2026-09-01

### Fixed
- **A `claude setup-token` pasted into the API-key field is now refused** with
  guidance, instead of being stored as `ANTHROPIC_API_KEY` and failing every
  request with an opaque "something went wrong" in Telegram. A setup-token
  (`sk-ant-oat…`) is an OAuth credential and must be a **subscription** source,
  where it's injected as `CLAUDE_CODE_OAUTH_TOKEN`; a real API key (`sk-ant-api…`)
  is unaffected.
- **The subscription source's token field no longer says "Mac only."** On Linux,
  pasting a setup-token is the way to run Claude Max *without* mounting
  `~/.claude` into every agent — the safer choice on a shared or exposed box —
  so the field now explains that tradeoff instead of discouraging it.

## [0.76.1] — 2026-09-01

### Changed
- **"Move agents here" now uses a checkbox list**, not a typed-in names prompt —
  tick the agents to switch, "Select all", with a live count and rebuild-now vs
  rebuild-later, mirroring the model-apply dialog. Only agents not already on the
  source are listed.

## [0.76.0] — 2026-09-01

### Added
- **Switch many agents' AI source in one call.** `POST
  /v1/ai-profiles/:id/adopt-agents` moves a batch of agents onto one source
  (`:id` is the destination); omit `apply` to move *all* of your agents not
  already on it, or name a subset. Same per-agent rules as the single switch: a
  machine-login Max source that can't reach a runner-hosted agent is reported in
  `skipped` rather than failing the batch, and a model pin the new source
  doesn't offer is dropped so the agent falls back to the new default. `rebuild:
  true` applies immediately; otherwise each agent shows "rebuild to apply".
  Surfaced as `hatchabot switch-source --to <id|name> [--agents a,b] [--rebuild]`
  and a "Move agents here…" button on each AI source in Settings. This is the
  fleet-wide lever for moving off the machine-login `~/.claude` mount onto a
  setup-token source (see the security audit / pre-production #1).

## [0.75.0] — 2026-09-01

### Added
- **`hatchabot users` — the people roster.** Every Telegram user across your
  agents: which agents they belong to and their role, when they joined, and
  when they were last heard from (`--all`, host owner: every account's agents).
  Backed by `GET /v1/users`. One honesty caveat, stated in the output: OpenClaw
  keeps one shared session per agent DM thread and records only the *last*
  exchange per thread, so "last exchange" shows the most recent speaker — an
  earlier speaker in the same thread shows the older reading from whenever they
  were last the latest. Per-message per-user history isn't recorded anywhere,
  and the command doesn't pretend otherwise. Container reads are batched six at
  a time (26 concurrent execs measurably slowed the box once before) and cached
  for a minute; a failed read degrades to memberships-only rather than sinking
  the roster.

### Fixed
- Removed a stray empty `test/agents.test.ts` that made the suite report a
  failed file with zero failed tests.

## [0.74.0] — 2026-09-01

### Added
- **Per-agent runtime image pin.** An agent can now run a specific image instead
  of the fleet's `:latest` — Settings → Definition → "Runtime image", host owner
  only (any local image is runnable by name, so this is the machine owner's
  call, like host paths). Applies on the next rebuild; the seed one-shots run on
  the pinned image too, so a candidate is exercised by its own seed path. The
  card shows 📌 with the tag — a forgotten pin would otherwise quietly strand an
  agent on an old image forever — and a pinned agent is exempt from "update
  available", which would only fight the pin. The pin is deliberately not
  validated against `docker images`: pinning an image that is *about to exist*
  is the normal candidate workflow, and a wrong name fails the next rebuild
  loudly with Retry.

  This is the foundation for derived images (per-owner "extra system packages"
  built `FROM` the base) and, later, for the management agent driving that
  pipeline — design in docs/features.md "Adding tools to an agent".

## [0.73.0] — 2026-09-01

### Added
- **Agents are now told how to install tools.** Every mechanism already existed
  — `$HOME` survives rebuilds, `~/.local/bin` is on PATH, `~/.npm-global` is the
  npm prefix, `~/.openclaw/pylibs` is on PYTHONPATH, `on-rebuild.sh` runs after
  every rebuild — but the only place any of it was written down was comments in
  Hatchabot's own source. An agent asked to "install ffmpeg" would try `apt`,
  fail, and the request escalated to a human, which made the whole system feel
  developer-dependent when it isn't. A managed "Installing tools" section is now
  synced into every agent's `TOOLS.md` on provision and rebuild (created if
  OpenClaw hasn't seeded the file yet; the agent's own notes around it are
  never touched). Adding a tool is now a chat message to the agent, end to end.

## [0.72.0] — 2026-08-31

### Fixed
- **An agent messaged seconds after a restore no longer loses its conversation.**
  Measured: Piano Practice reset its thread when messaged 11s, 15s and 35s after a
  container came back, and kept it perfectly when messaged five minutes later —
  same session, Van Gogh exchange intact. The fault was ours: an agent was
  called live the moment its gateway answered a health check, while things a
  reply is judged against were still moving — not least because
  `runRebuildHook` can install skills seconds earlier on the same code path.
  Provision and rebuild now wait for the agent's skill inventory to stop
  changing (two identical readings) before going live.

  It is deliberately a **proxy** for "done moving", not a claim about the
  mechanism inside OpenClaw, which is still unidentified — a probe that waits
  for the agent to settle helps either way. It is bounded
  (`HATCHABOT_READY_TIMEOUT_MS`, default 90s) and never fails a provision: an
  agent that won't settle goes live anyway, because late beats broken. Each run
  logs `runtime.ready` with the settling time and poll count, so whether this is
  the right proxy gets answered by production rather than by argument.

## [0.71.0] — 2026-08-31

### Added
- **"Sync name" on the agent's ⋯ menu.** Points the Telegram bot's display name
  at the agent's current name on demand. The automatic paths only cover pool
  bots; a bot you minted or adopted yourself is never renamed unasked, because
  someone else's bot isn't ours to touch — asking is what makes it fine. It
  answers honestly when Telegram refuses, with the time you may retry, rather
  than appearing to work.
- **The card reports the rename, both halves.** While it's pending: what the bot
  will be called and how long the wait is ("in about 3 hours"), plus the note
  that Telegram limits renames and nothing else is affected. When it lands: a
  confirmation for half an hour, then it ages out. A wait that runs for hours
  shouldn't end with a warning silently vanishing — that reads as though it was
  never real.

## [0.70.1] — 2026-08-31

### Added
- **The pool prefers a bot it can still rename.** Telegram's `setMyName` quota
  is per bot and measured in hours, so a bot renamed minutes ago cannot take a
  new agent's name — and a bot serving "Budget Tracker" while Telegram still calls
  it "HOA Helper" is more confusing than a neutral one. Lease selection now
  sorts rate-limited bots last. When every free bot is limited this changes
  nothing; there is simply no better pick.
- **The card explains a stale bot name** instead of leaving you to wonder. While
  a rename is parked, the agent shows what the bot will be called and roughly
  when, with the note that Telegram limits renames and nothing else is affected.

## [0.70.0] — 2026-08-31

### Fixed
- **A restored agent's bot stayed called "Hatchabot (unassigned)" — because the
  archive itself spent the rename.** Telegram rate-limits `setMyName` by HOURS,
  not seconds: a live restore came back `Too Many Requests: retry after 11942`
  — 3h19m. Every archive→restore was spending two renames against that quota,
  one to the idle name and one straight back to the same agent, so the second
  was refused and the live agent wore "unassigned" until the limit expired. Now:
  - **Release parks the idle name instead of applying it** (15 min, tunable via
    `HATCHABOT_IDLE_RENAME_MS`). A bot re-leased before that spends no rename at
    all; one genuinely left in the pool still stops advertising a departed agent.
  - **`getMe` is checked before spending a rename.** It isn't rate-limited the
    way `setMyName` is, so a bot that already wears the right name — the usual
    case after a deferred release — costs nothing.
  - **Telegram's `retry_after` is respected.** The repair sweep was retrying a
    three-hour limit every two minutes; it now waits for the deadline it was
    given.

## [0.69.3] — 2026-08-31

### Changed
- **The archived section is called "Archived"**, not "Archived · n" — it is a
  section header, and the count was noise next to the cards it sits above.
- **The jump legend lists archived agents by name**, under an "Archived" header,
  the same treatment a group gets. They were previously collapsed into one
  counted line, so an agent disappeared from the legend the moment it was
  archived — exactly when you go looking for it. Clicking one opens the drawer
  on the way, as before.

## [0.69.1] — 2026-08-31

### Changed
- **Corrected the "restore lost its memory" diagnosis, and recorded it.** Two
  earlier explanations were wrong. The transcript is never deleted by archiving,
  and the reset is not caused by the agent's skills changing (that diff was
  coincidental — the two prompt snapshots were 42 hours apart). OpenClaw's reset
  policy, with no `session` key configured, resolves to `mode: "daily",
  atHour: 4`: a session is stale if it *started* before the most recent 4am
  boundary in the container's timezone, which is UTC. Both of Piano Practice's
  resets fit that rule exactly, and the second one landed 21 seconds after a
  restore purely because that was the next message. Documented as
  `docs/pre-production.md` §9 together with the fact that nothing checkpoints a
  conversation anywhere durable before the nightly rollover.
- **Recorded that every DM member shares one conversation thread**
  (`docs/pre-production.md` §8). OpenClaw keys direct sessions per agent, not per
  person, so all members write into one transcript — verified on a three-member
  agent with 223 messages in a single session file. The per-agent Shared memory
  toggle does not govern this.

## [0.69.0] — 2026-08-30

### Fixed
- **A bot rename that never reached Telegram is now retried, and remembered if
  it still fails.** Restoring an archived agent left its bot named "Hatchabot
  (unassigned)": the logging added in 0.66.0 showed `setMyName` failing with a
  bare `TypeError: fetch failed` — a transport error, 49 seconds after the same
  call had succeeded — while the box was churning docker networking mid-restore.
  Only rate limits were retried, so a network failure got exactly one attempt
  and the wrong name stuck until the next rebuild. Now: transport failures are
  retried with backoff (a refusal from Telegram still isn't — that's an answer,
  not a network problem), the error carries `.cause` instead of an unhelpful
  "fetch failed", and a rename that still doesn't land is parked on the pool row
  and finished by a background sweep. The sweep costs nothing on a healthy pool,
  since only a failed rename leaves anything to do.

### Changed
- **Archive/Restore no longer promise "memory intact".** They keep everything
  the agent has *learned* — its workspace files are untouched — but OpenClaw
  begins a fresh conversation thread whenever an agent's skill set differs from
  the one the current thread started with, so a restore can arrive without the
  recent chat history. This is not specific to archiving (a rebuild does the
  same, and did so here on 2026-08-29, eleven seconds after `runtime.rebuilt`),
  but the wording implied otherwise. The old transcript is kept beside the new
  one as `<session>.jsonl.reset.<timestamp>`.

## [0.68.1] — 2026-08-30

### Changed
- **Agent cards name the machine they run on**, e.g. `on studio-mini` instead of
  `on this machine`. The phrase was ambiguous the moment a second host existed,
  and on a phone it reads as the phone. `GET /v1/hosts` now carries the local
  host's live `hostname` alongside its stored label, so the card stays right if
  the box is renamed — the label is written once at first boot and never
  revisited. Runners are still named by their label.

## [0.68.0] — 2026-08-30

### Changed
- **Archive replaced Stop on the agent card**, and Stop moved into the ⋯ menu.
  On a fleet bounded by how many bots Telegram lets you own, putting away an
  agent you're done with matters more than pausing one — and Stop keeps holding
  the bot, which is rarely the point. The same slot becomes **Restore** once the
  agent is archived, so the button that put an agent away is the one that brings
  it back.
- **Archived agents collapse into their own drawer** at the bottom of the fleet,
  closed by default, instead of sitting inline among the agents you run. It
  stays open across the list's polling re-render, and the jump legend carries a
  single "Archived · n" line rather than an entry each. Jumping to an archived
  agent opens the drawer first — a card inside a closed `<details>` has no
  layout to scroll to.

### Added
- **CLI: `hatchabot archive <agent>` and `hatchabot unarchive <agent>`.**
  Deliberately *not* `restore`: that verb already means "restore from a
  downloaded .hatchabot file", and quietly redefining it would have shadowed the
  older command.

### Fixed
- **A parked "paste a bot token" step no longer follows an agent into the
  archive.** It would have left the archived card asking for a token for an
  agent that isn't running, and kept the fleet's needs-attention count up
  forever. A token stashed but never committed is discarded too, so a later
  restore doesn't silently provision onto an identity we'd given up.

## [0.67.0] — 2026-08-30

### Added
- **Archive an agent: keep everything, give the bot back.** Telegram caps an
  account at roughly 20 bots and every agent holds one whether it is busy or
  idle, so the bot — not disk, not CPU — is what limits how many agents you can
  have. Archiving parks an agent whole (container, volume, memory, members,
  settings) and returns its Telegram bot to the pool for another agent to lease.
  A hand-pasted token is parked in the pool too, since it burns the same
  BotFather slot. Available from the ⋯ menu on RUNNING, STOPPED or FAILED
  agents — a broken agent still sits on a token somebody else could use.
- **Members are told, in the chat, before the bot changes hands.** The old bot
  sends "— archived —" while it still looks like the agent they knew, and the
  wording is deliberately different from a deletion: nothing was lost, and the
  agent will return on a NEW bot whose link somebody has to hand them. This
  also fixed a gap on the delete path, where members of an agent with a *pasted*
  bot got no goodbye at all — the token is parked in the pool a moment before
  release, so there was no lease left to look up.
- **Restore** leases a fresh bot and boots the agent with its memory intact. It
  re-enters provisioning rather than simply starting, because the identity must
  be leased again; if the pool is dry it parks on the usual paste-a-token step
  instead of failing. Nobody has to pair again — Telegram user ids are global
  rather than per-bot, so the allowlist rebuilds itself from the members.

## [0.66.0] — 2026-08-29

### Fixed
- **A working agent could be marked "Setup was interrupted — tap Retry".** The
  reconcile sweep makes one docker call per agent, so on a 30-agent fleet the
  agent list it started from is a minute stale by the time it reaches the end.
  An agent that was mid-setup when the sweep began — no runtime yet, state
  PROVISIONING — had since finished, and reconcile judged it on the old copy:
  live, it marked an agent FAILED 21 seconds after that agent reported healthy.
  The busy flag was no defence, because it had been correctly *cleared* when
  provisioning finished — the data aged, not the lock. Every agent is now
  re-read immediately before it is judged, and again after the docker call
  (which is its own staleness window).
- **A pool bot's rename is no longer silent.** Renaming a leased bot is
  best-effort, and one that failed left the bot advertising "Hatchabot
  (unassigned)" with nothing in the log to say whether the call had failed or
  never happened. The outcome is now logged with Telegram's own words, a short
  rate limit (≤10s) is waited out and retried once, and Rebuild/Retry re-apply
  the name — so a bot that lost that race heals instead of staying mislabelled
  for the life of the agent. A hand-minted bot is still never renamed here: it
  belongs to whoever created it.

## [0.65.0] — 2026-08-29

### Changed
- **A new agent now appears at the TOP of its section, not the bottom.** You
  watch the thing you just created — it provisions, it may want a bot token, it
  may fail — and appending it meant scrolling past the whole fleet to find it.
  Deliberately *not* applied to Settings → Section: moving an agent between
  sections is a considered act and still drops it at the end.
- **A recycled pool bot no longer wears the previous agent's name.** `release()`
  renames the bot to "Hatchabot (unassigned)" as it goes back in the pool, and
  leasing it renames it to the new agent — so a free bot stops advertising a
  deleted one, and a re-leased bot's chat header reads correctly. (The immutable
  `@username` still can't change; only the display name can.)

### Added
- **Telegram history gets an honest seam when a bot changes hands.** A bot can't
  clear a chat — history is per-user and only *recent* bot messages are
  deletable — so instead of pretending, both ends of the lease are marked: on
  release, members get "end of this agent"; on re-lease, anyone who chatted with
  that bot before gets "— this bot is now <name> —, anything above ... no longer
  applies". A never-leased bot stays silent, having nothing to disown.

## [0.64.0] — 2026-08-29

### Changed
- **"OpenClaw (debug)" now explains itself instead of failing cryptically.** The
  Control UI needs a browser *secure context* (`https://` or `localhost`) for the
  WebCrypto it uses as device identity — Tailscale encrypting the wire doesn't
  count, since the browser judges by URL scheme alone. Clicking it from a
  plain-HTTP origin used to open a tab that loaded and then said "Could not
  connect"; it now says up front what's needed and how to get it. Also trimmed
  the comment there, which had accumulated a stale layer from each failed
  attempt.

### Added
- **`docs/control-interfaces.md` §C — Direct OpenClaw access.** Records why this
  stays an owner-only debugging tool: the secure-context requirement and its
  three workarounds (localhost, SSH tunnel, `tailscale serve` — including that
  the certificate is published in public Certificate Transparency logs), and the
  larger point that the Control UI is an admin console **with a terminal**, so
  granting it to members would bypass the membership model rather than extend
  it. If the goal is "users talk to the agent without Telegram", the note
  recommends an in-app chat panel instead — same auth, no secure context, no
  extra onboarding.

## [0.63.6] — 2026-08-29

### Fixed
- **"OpenClaw (debug)": stopped sending the parameter that was blocking it.**
  0.63.2 added an explicit `gatewayUrl` on the theory the UI couldn't find its
  gateway. Reading further showed the opposite: the Control UI already derives
  it from the page it was served from — `ws(s)://<host><pathname>` — which is
  exactly this proxy. Handing it an address instead marks it *pending* until the
  user approves a "Change Gateway URL" prompt, and while pending the UI
  withholds the token as well, producing the "Could not connect" it was meant to
  cure. Now only the token is passed, and the UI connects to the proxy on its
  own. Verified: the upgrade returns `101` at both paths the UI can derive
  (with and without the trailing slash).

## [0.63.5] — 2026-08-29

### Added
- **The running version is shown beside the Hatchabot title** — a small `v0.63.5`
  chip in the header. A console line was easy to miss, and "which build is this
  browser actually running?" turned out to be the question behind several
  rounds of a fix appearing not to work. Now it's answerable at a glance: if the
  chip lags the server after a reload, something is serving a cached page.

### Fixed
- **Bumped the service-worker cache** (`hatchabot-shell-v1` → `v2`). An
  installed PWA could still hold a shell cached before the app was served
  `no-store`; `activate` deletes every cache that isn't the current name, so
  the stale copy is now evicted.

## [0.63.4] — 2026-08-29

### Fixed
- **The app shell was served with no cache headers**, so a browser was free to
  keep an old copy of `index.html` — and since the whole app is that one file,
  a shipped fix could sit unused behind a stale tab, which is indistinguishable
  from "the fix doesn't work". It's now `Cache-Control: no-store,
  must-revalidate`.

### Added
- **The running version is stamped into the page** as `window.HATCHABOT_VERSION`,
  logged to the console on boot, and returned as an `x-hatchabot-version`
  response header — so "which build is this browser actually running?" is a
  question with an answer instead of a guess.

## [0.63.3] — 2026-08-29

### Changed
- **The Control UI needs one approval the first time — the app now says so.**
  With a real browser session the proxy is provably working end to end (page
  `200`, upgrade `101`, and the gateway's `connect.challenge` arriving), so the
  remaining "Could not connect" was not a proxy fault: OpenClaw deliberately
  refuses to point its Control UI at a gateway address it was handed until the
  user approves a **"Change Gateway URL"** prompt — and while that approval is
  pending it doesn't apply the token either, so the tab reports a connection
  failure. Opening the debug UI now explains this. It's once per browser; the
  choice is stored.

## [0.63.2] — 2026-08-28

### Fixed
- **"OpenClaw (debug)" now actually connects.** Proxying the page and its
  WebSocket wasn't enough: the Control UI does **not** infer its gateway from
  the page location — it reads an explicit `gatewayUrl` from the query or hash
  and otherwise falls back to a default that isn't reachable through the proxy,
  which is what produced *"Could not connect."* The button now passes
  `gatewayUrl` alongside the token, matching the page's scheme so an HTTPS
  deployment gets `wss://`. Both still ride in the URL fragment, which browsers
  never send to a server.
- Tests now cover the proxy end to end against a stand-in gateway: an owner's
  upgrade is forwarded **and bytes flow both ways** (a handshake that 101s but
  never pipes is still a dead UI), while an upgrade with no session, or for an
  agent the caller doesn't own, has its socket destroyed.

## [0.63.1] — 2026-08-28

### Fixed
- **The proxied Control UI now connects.** v0.63.0 proxied the page but not its
  WebSocket, so it loaded and then reported *"Could not connect."* The upgrade
  is now proxied too — and authorized properly: `auth.ts` exposes a single
  `principalFromCookieHeader` resolver (implemented once per auth mode) that the
  raw-server upgrade handler shares with the HTTP hook, so the two cannot drift.
  An upgrade with no session, or for an agent the caller doesn't own, has its
  socket destroyed rather than forwarded — verified. This is why the WebSocket
  wasn't shipped in 0.63.0: deriving the principal by hand there would have
  fallen back to `LOCAL_OWNER` and forwarded unauthenticated upgrades on a
  password-mode install.

## [0.63.0] — 2026-08-28

### Fixed
- **Copy buttons inside dialogs did nothing.** `showModal()` puts a dialog in
  the top layer and makes the rest of the document inert, so the clipboard
  fallback's textarea — parented to `<body>` — could never take selection and
  the copy silently failed. It now attaches inside the open dialog. Fixes both
  invite copies, and the CLI-token and bot-token copies, which are also modal.
- **"OpenClaw (debug)" opened a dead tab for anyone not sitting at the
  machine.** The gateway port is published on the host's loopback deliberately
  (it grants full control of that agent), so pointing a browser straight at it
  only ever worked locally — from a tailnet browser the tab just hung. The
  Control UI is now reverse-proxied through the control plane at
  `/v1/agents/:id/ui/`: same-origin, authorized by the session you already
  have, with the port still closed. The gateway's own token continues to ride
  in the URL *fragment*, which browsers never send to a server.

### Added
- **An agent's Telegram bot is renamed when the agent is.** The bot's display
  name (the chat header — the `@username` is immutable) was set once, when a
  pool bot was leased, and then froze; a hand-pasted bot was never named at
  all. Renaming an agent now updates it, best-effort.

### Known gap
- The Control UI's **WebSocket** (live updates) is not proxied yet, so the page
  loads and its HTTP calls work but live data will not stream. Fastify never
  sees an upgrade, and authorizing one means re-deriving the principal from raw
  headers — duplicating `auth.ts`'s session logic across password and identity
  modes. A faked principal falls through to `LOCAL_OWNER`, which on a
  password-mode install would forward an *unauthenticated* upgrade, so it was
  left undone rather than done unsafely.

## [0.62.1] — 2026-08-28

### Fixed
Two defects in the home-as-volume change, both caught by migrating a single
low-stakes agent before touching the fleet. No data was lost — the named volume
was correct throughout; only the runtime view of it was wrong.

- **The image declared `VOLUME ["/home/node/.openclaw"]`.** With the home volume
  mounted at the parent, Docker auto-created an **anonymous** volume at that
  path, which shadowed the real workspace with an empty directory — the gateway
  started with no config and never came online. Removed the declaration and
  rebuilt the runtime image.
- **The migration created `.openclaw` as root.** It runs in a one-shot container
  as uid 0, but the agent runs as uid 1000, so the gateway couldn't open
  `openclaw.json.lock` (EACCES). The migration now chowns the volume root and
  the new directory to 1000:1000; moved content already carried correct
  ownership.

Verified end to end on a real agent: all seven workspace files byte-identical
across the migration, a single volume mounted at `/home/node`, `~/.local/bin` on
PATH — and a file written to `~/.config/` **survived a full rebuild**.

## [0.62.0] — 2026-08-28

### Changed
- **An agent's `$HOME` is now its persistent volume, so capability it gives
  itself survives a rebuild.** Previously only `~/.openclaw` persisted, so an
  agent told in chat to "set up Jira" did the natural thing — wrote
  `~/.config/atlassian/env` — and lost it on the next rebuild. Fixing that
  per-tool (as `GOG_HOME` did for Google) doesn't scale to tools nobody has
  thought of yet.

  The boundary now matches the Unix model the agent already assumes:
  **`/usr` is the image, replaced by a rebuild; `$HOME` is the agent's and
  persists.** `~/.config`, `~/.local`, `~/.ssh`, and anything else in home
  survive by default — and because the volume is what backups, Move and
  export carry, those capabilities travel with the agent too.

  Absolute paths are unchanged (the volume holds `.openclaw/`, so
  `/home/node/.openclaw/…` still resolves). Existing volumes are reshaped
  automatically on their next provision or rebuild: idempotent, marker-guarded,
  written last so a half-finished run self-heals, and it runs before anything
  writes to the volume. Archives made before this change are detected on import
  and restored to the right place, so old backups and `.hatchabot` files
  still work.

### Added
- **`~/.local/bin` and a home npm prefix are on `PATH` for every process**, so a
  CLI the agent installs for itself is runnable by name next time — set in the
  container environment rather than a login-shell profile, because Claude Code
  spawns plain `bash -c`.
- **An optional `~/.openclaw/on-rebuild.sh`**, run after every provision and
  rebuild. `$HOME` persistence covers state; this covers the rest — a system
  package or anything installed outside `$HOME` — as one script the agent
  maintains itself rather than a framework each capability must be plumbed
  into. Best-effort and timeout-capped: a broken hook can't fail a rebuild.

## [0.61.0] — 2026-08-28

### Fixed
- **The app no longer goes sluggish every ~24 seconds.** Every third poll cycle
  checked each running agent for pending "wants to join" requests by running
  `openclaw pairing list` — booting the whole OpenClaw Node CLI inside each
  container. Measured on a 26-agent fleet: **2.1s per agent, 7.7s of wall time,
  and 26 concurrent `docker exec`s per sweep**, which made every other request
  **6× slower** while it ran (a typical button press went 0.21s → 1.23s).

  Pending requests are just a JSON file on the agent's volume, so
  `listPairingRequests` now reads that file instead. Measured after:
  **0.05s per agent, 0.16s per sweep** (49× faster), and a button press during a
  sweep is 0.18s — indistinguishable from idle. Approving still goes through the
  CLI, which is the part that actually mutates state and updates the allowlist.

## [0.60.1] — 2026-08-28

### Fixed
- **"N instant bots ready" now updates without a page reload.** The pool count
  was only refetched on a metadata refresh, but deleting an agent parks its bot
  back in the pool — so the header kept the old number until you reloaded. It is
  now refreshed on every poll, which also covers the cases that never went
  through the open tab at all: a create leasing a bot, and changes made from the
  CLI, the management bot, or another account. The endpoint is a COUNT plus a
  small roster, so the added cost is noise next to the agent list already
  fetched each cycle.

## [0.60.0] — 2026-08-28

### Changed
- **Sharing a machine-login Claude Max source works again — deliberately, and
  documented as a pre-production blocker.** v0.59.0 closed the cross-owner
  `~/.claude` mount; on this single-household installation every account is
  trusted and household sharing is wanted, so the three checks are relaxed
  again. They are not silently reverted: each site carries a `⚠ ACCEPTED RISK`
  comment naming the exact check that belongs there, and the reasoning lives in
  the new **`docs/pre-production.md`**.

### Added
- **`docs/pre-production.md`** — what must change before Hatchabot serves anyone
  the operator doesn't personally trust. Covers the accepted `~/.claude` risk,
  un-sharing not revoking, the fleet media key reaching every account,
  first-sign-in claiming the installation, missing container capability drops,
  member over-disclosure, and the operational gaps (busy-flag rebuild drops, no
  `DELETING` reconcile, runners skipped by reconcile and backups).

## [0.59.0] — 2026-08-27

### Fixed (security audit — 6 parallel reviewers over the whole codebase)

- **CRITICAL — a shared Claude Max "machine login" source mounted the owner's
  `~/.claude` read-write into another account's container.** `buildRuntimeSpec`
  mounted `claudeAuthDir()` for any subscription profile with no owner check and
  no `readonly`, while create/switch accepted a `shared` profile from any
  account on the shared local host. A second account's agent therefore received
  the profile owner's OAuth refresh token, every Claude Code transcript under
  `~/.claude/projects/`, and **write** access to `settings.json` (whose hooks
  execute as that owner). Confirmed live on this installation. The mount is now
  gated on `profile.ownerId === agent.ownerId`, and both create and
  profile-switch refuse a machine-login source belonging to someone else,
  pointing at setup-token sources instead.
- **HIGH — a malformed backup could crash the control plane.** `importState` and
  `importWorkspace` wrote the archive to a `docker run` stdin with no `error`
  handler; a corrupt archive fails `gzip -t`, the child exits, and the write
  raised EPIPE as an *unhandled stream error* — an uncaught exception that takes
  the process down. `#runStdin` already guarded this exact race; the guard is now
  on all three.
- **HIGH — `destroy()` could not fail, so three "the runtime may have survived"
  guards were dead code.** Every non-zero docker exit became a returned result,
  so a move whose cleanup failed restarted the source while the target still ran
  (two pollers on one bot token), and delete tombstoned agents whose runtime was
  still alive. It now throws on a real failure while staying idempotent for
  already-gone containers.
- **HIGH — `syncDataSourceDocs` could delete the user's AGENTS.md content.** The
  heading match was an unanchored `indexOf`, so `### Data sources`, a mention in
  prose, or the phrase inside a fenced code block was rewritten instead of the
  real section; and with no `## ` heading following, everything below was
  discarded. `replaceSection` is now line-anchored, fence-aware, ends at the next
  heading of any level, and preserves the trailing newline. The duplicated
  embedded-JS copy of this logic is gone — the sync now reads, computes in one
  place, and writes atomically via tmp+mv.
- **MEDIUM — stored XSS via an imported archive.** `deepLink` was the one
  manifest field with no validation (siblings all have strict regexes) and
  landed in an `href`; `esc()` blocks attribute breakout but not a `javascript:`
  scheme. It is now schema-checked *and* re-derived from the verified
  `accountId`, so the archive's value is never trusted.
- **MEDIUM — `hatchabot share` shipped MEMORY.md while promising it hadn't.**
  The CLI called `/export` with no query string, and the route includes memory
  unless asked not to — then printed "no bot token, members, or memory. Safe to
  send to someone." It now excludes memory by default, with `--include-memory`
  to opt in (and a blunt warning when you do).
- **MEDIUM — cross-owner model pins were cleared on a shared source.**
  `clearStaleAgentModels` was scoped by profile only, so editing a shared
  profile nulled other accounts' per-agent pins and drifted their agents onto
  your default. Now owner-scoped, with regression tests for both the PATCH and
  apply-default-model paths.
- **MEDIUM — `hatchabot download` wrote a bot-token-bearing archive 0644.** Now
  0600, matching every other credential file in the project.
- **LOW — the secret-redaction helper masked the wrong argv slot**, leaving the
  value visible for `config set <path> <secret> --replace`. It now redacts by
  position rather than `argv.at(-1)`.

### Audited and found sound

No command/shell/argument injection anywhere (every docker/ssh/git call uses
argv arrays or `shq()`); no IDOR on child objects; no membership escalation; the
state-transition table admits nothing illegal; `npm audit` clean; the runtime
image runs non-root with a sha256-pinned `gog`; secrets are AES-256-GCM at rest,
CLI tokens hashed, and no secret is returned by any route or written to any log.

## [0.58.0] — 2026-08-27

### Added
- **Model lists refresh every time you open ⚙ Settings → AI, and obsolete models
  clean themselves out.** The list was fetched once per page load and cached, so
  a model the runtime had stopped serving stayed pickable until you reloaded.
  It's now refetched on every open, and any model a source still lists that its
  runtime does not serve (`claude-opus-5` being the case that broke compaction
  fleet-wide) is **removed from that source's switchable list automatically**,
  with a toast naming what went.

  The cleanup only ever acts on a confident live answer from the runtime — never
  on the offline curated fallback — so a momentary hiccup can't prune a working
  menu. `available-models` now returns `{ models, stale, source }`: `models` is
  what the runtime genuinely serves, `stale` is what the profile still lists but
  the runtime won't. Previously the two were blended, which is precisely how an
  unservable model stayed on offer.

  If the source's **default** model is the unservable one, it is flagged in red
  rather than silently switched — changing the default changes what every agent
  following it runs, so that stays your call.

## [0.57.0] — 2026-08-27

### Fixed
- **The model picker no longer offers models the runtime can't actually serve.**
  The Anthropic model list was hardcoded and included `claude-opus-5`. OpenClaw's
  `claude-cli` (Claude Max) runtime has **no catalog entry** for it, so an agent
  set to it looked fine — ordinary messages passed through — but **compaction**,
  which resolves the model strictly, failed the moment a conversation filled up:
  *"Unknown model: anthropic/claude-opus-5 … registering it there will not make
  it usable."* Because it was a profile **default**, it had propagated to 26
  agents fleet-wide.

  The picker now asks a live agent on that profile what its runtime really
  serves (`openclaw models list --provider … --all --json`) and offers only
  genuinely catalogued models. Mere presence in that list isn't enough — it also
  reports models Hatchabot itself configured — so entries are validated by their
  metadata: a real model has a display name ("Claude Opus 4.8"), while an
  unservable one is echoed back with its raw id as the name and placeholder
  specs. Models the profile already uses are never dropped from the list, and
  with no live agent to ask it falls back to a curated list — from which
  `claude-opus-5` has been removed.

- **`apply-default-model` now reports what it actually changed.** `applied`
  echoed the number of ids passed in, so a shared profile whose request included
  another account's agents over-reported (those are correctly filtered out and
  left untouched). It now counts only agents this call really touched.

## [0.56.1] — 2026-08-27

### Changed
- **Scrubbed personal identifiers from the source, docs, and tests** — the repo
  should carry no one's real details. Replaced a real Google account in
  `docs/connections-design.md` with `building-adviser@example.com`, the owner's
  real Telegram user id (in 7 files) with the obviously-synthetic
  `1000000001`, a real Tailscale hostname in a `routes.ts` doc comment with
  `my-host.example.ts.net`, and first-name references in comments, fixtures and
  e2e scripts (`ownerId: 'chris'` → `'test-owner'`) with generic equivalents.
  Placeholder mail is now `@example.com` throughout. Audited alongside it: no
  real credentials, bot tokens, or API keys are committed — every key-shaped
  string in the tree is an obvious fixture. The `LICENSE` copyright line is
  intentionally unchanged.

  Note this cleans the **working tree**; the previous values remain in git
  history (the repository is private).

## [0.56.0] — 2026-08-27

### Added
- **A repo that won't clone now says so on the agent's card.** A failed git
  sync was only a line in the audit log — `datasource git sync failed`, with the
  repo name and reason buried in the event detail — so it hid among the
  successes and you had to dig to learn *which* repo broke and why. The failure
  is now recorded on the data source itself (`syncError`, cleared on the next
  successful sync) and shown on the card:
  **⚠ hatchabot-ai didn't sync — The repo rejected this agent's deploy key…**
  with a **🔑 Deploy key** button that opens the Data tab and, for GitHub, links
  straight to that repo's *Add deploy key* page.
- Raw git/ssh stderr is translated into the actual fix (`gitSyncReason`):
  "Permission denied (publickey)" becomes "The repo rejected this agent's deploy
  key — add it to the repository (Settings → Deploy keys), then rebuild."
  Repo-not-found, host-key, and network failures get their own wording;
  anything unrecognised keeps git's own words, bounded.

## [0.55.0] — 2026-08-27

### Added
- **Change a data source between read-only and writable, in place.** There was
  no way to flip access after adding a source — the only route was remove and
  re-add, which for a git repo meant a fresh clone **and a new deploy key to
  paste on GitHub**. Each source now has a one-click toggle
  (`PATCH /v1/agents/:id/data-sources/:dsId`), keeping the same row, clone, and
  key. Applies on the next rebuild, since a container's bind mounts are fixed
  once it's running. Granting write to a *host folder* stays the machine
  owner's privilege (same gate as creating one); going back to read-only is
  always allowed.
- **Agents are now told where their data actually is.** Hatchabot maintains a
  `## Data sources` section in each agent's `AGENTS.md`, listing every repo and
  folder with its **real in-container path** and whether it may be written —
  refreshed on every provision and rebuild. Adding a repo used to drop the files
  on the volume and leave the agent with no idea they existed; you had to
  describe the paths by hand. Only that one section is managed; the rest of the
  file stays yours (same technique as the memory-policy section), and the
  rewrite is idempotent.

  For reference, git repos are checked out at `/home/node/.openclaw/<repo>` and
  folders mount at `/data/<name>` (adopted agents keep their original host path).

### Note
- For a **git** source, read-only vs writable is a statement of intent the agent
  is told about — the repo is cloned onto its own volume, so whether a *push* is
  accepted is governed by the deploy key's permission on the repo host, which
  Hatchabot doesn't control. For a **folder** it's enforced by the bind mount.

## [0.54.0] — 2026-08-27

### Added
- **Turn a join request away ("Not now").** Until now the only answer to
  "someone wants to talk to this agent" was **Let them in** — ignoring it left
  the request (and its 👤 badge) pending until OpenClaw expired it. Added a
  **Not now** button on the card and a **🚫 Not now** button on the management
  bot's approval push, backed by `POST /v1/agents/:id/pairing/deny`.

  OpenClaw's CLI has `approve`/`list` but **no deny verb** (verified against
  2026.7.1), so this is an atomic surgery on the on-volume pairing store
  (`credentials/telegram-pairing.json`, kept 0600) — the same technique
  `revokeMember` already uses for the allowlist, and it works on a stopped agent
  too. A test runs the real emitted script against a real file to prove it
  removes exactly the named request and leaves the rest of the store intact.

  It is deliberately **"not now", not a ban**: the person can ask again by
  messaging the bot, and every surface says so.

### Changed
- The approval push's second button is now a real **🚫 Not now** (it previously
  only dismissed the notification without answering the request).

## [0.53.0] — 2026-08-26

### Added
- **"Someone's waiting" badge in the table of contents.** An agent with a
  pending join request now shows a softly-pulsing 👤 badge (with a count when
  more than one) next to its name in the legend, so you can see at a glance
  which agent needs you without scrolling the cards. Clicking jumps straight to
  that card's "wants to talk" prompt. It's driven by the same live pairing poll
  the cards use, so it clears itself as soon as the request is approved. Honors
  `prefers-reduced-motion`.

## [0.52.0] — 2026-08-26

### Changed
- **The agent legend is now a permanent table of contents, not a button-toggled
  menu.** On screens ≥1200px it's pinned to the upper-left and always visible —
  the page reserves a gutter for it, so it never covers a card, and being
  `position: fixed` it stays put while you scroll the cards. The 📑 Jump button
  is now only a fallback on narrow screens (where there's no room for a gutter),
  which keep the on-demand overlay that closes itself after a jump.

## [0.51.1] — 2026-08-26

### Fixed
- **Copy buttons now work over plain HTTP** (e.g. `http://<tailscale-host>:8080`).
  `navigator.clipboard` only exists in a secure context (https / localhost), so
  every Copy button — the new "Copy Telegram invite", plus web link, CLI token,
  bot token, and runner-setup snippet — silently did nothing over a plain-HTTP
  tailnet URL. Added a shared `copyText()` helper with a hidden-textarea
  `execCommand` fallback and routed all copy actions through it; each now
  reports success or tells you to select-and-copy when even the fallback is
  blocked.

## [0.51.0] — 2026-08-26

### Added
- **Invite people through Telegram — no Tailscale needed.** The web `/join`
  link requires the invitee to reach the control plane over your tailnet. That
  was never actually necessary for chat access: an invitee can just message the
  agent's bot and be admitted. This makes that path first-class:
  - **Invite dialog** now leads with the Telegram invite — a ready-to-send
    message ("Chat with <agent> on Telegram: <link>"), a native **Share…**
    button, and the QR — with the web link demoted to a secondary "needs
    Tailscale, but grants web login" option.
  - **Approval push (management bot):** when an invitee messages one of your
    agents' bots, your management bot now DMs you a one-tap **✅ Approve /
    ✕ Dismiss** card the moment it happens — no more watching the web UI for a
    "wants to join" card. Approving admits them (allowlists their Telegram id,
    binds the membership, sends the welcome). The one-tap approve is a
    deliberate, per-person action, so it works even in read-only mode; it still
    respects `/pause` and the change rate limit.
  - New `GET /v1/pending` (all pending join requests across your RUNNING agents,
    owner-scoped), a background poller in the mgmt bot (`notifier.ts`), and a
    shared `kickRebuild`-style one-tap `broker.approveJoin`.

  Fully automatic "click link → joined" still isn't possible — OpenClaw's
  pairing metadata exposes the sender's name/username but not a `/start`
  payload — so approval stays a one-tap step.

## [0.50.0] — 2026-08-26

### Added
- **Jump-to legend (table of contents) for the agent list.** A new **📑 Jump**
  button in the header (shown once you have 2+ agents) toggles a fixed
  upper-left panel listing every agent — grouped and ordered exactly like the
  main list, each with a state dot (running / stopped / failed / working).
  Clicking a name smooth-scrolls to that agent's card and briefly highlights it.
  Opens by default on wide screens (where it clears the centered content
  column); on narrower windows it opens on demand as an overlay and closes
  itself after you jump.

## [0.49.0] — 2026-08-26

### Changed
- **The "switch agents to <model>" dialog now names the source it's scoped to.**
  It only ever lists your agents on the one AI source whose default you changed,
  but the wording didn't say so — an agent on a *different* source (e.g. one on
  a separate API-key source while the rest are on your Max subscription) looked
  like it was missing. The dialog now says "Only your agents on **<source>** are
  listed — agents on your other AI sources aren't affected."

## [0.48.0] — 2026-08-26

### Added
- **Choose which agents adopt a new default model — "select agents, hold the
  rest".** Changing a cloud source's default model used to silently queue every
  following agent to switch on its next rebuild. Now, when you change the
  default on a source that has agents, a dialog lists them: ticked agents switch
  to the new model (and optionally rebuild now), and **every un-ticked agent is
  pinned to the model it runs today** so it never silently drifts. Agents that
  have their own chosen model start **un-ticked and protected** — they only
  switch if you explicitly tick them. Backed by a new atomic endpoint
  `POST /v1/ai-profiles/:id/apply-default-model` that sets the default, clears
  the override on selected agents, pins the rest (keeping their models on the
  source menu so the pins stay valid), and kicks background rebuilds for the
  selected ones. Only your own agents are touched — a shared source never
  reaches into another user's agents. Local sources (one model per GPU) keep the
  plain set-default-and-rebuild flow.

### Changed
- Factored the background rebuild kick into one `kickRebuild` helper, now shared
  by the per-agent rebuild route and the model-apply fan-out.

## [0.47.0] — 2026-08-26

### Changed
- **The bot-pool chip now always shows, reading "0 instant bots ready" when
  the pool is empty** instead of disappearing. The dot goes muted (from green)
  at zero, so an empty pool is a visible state rather than a missing one.

## [0.46.0] — 2026-08-26

### Added
- **Edit an agent's description after creation.** The description entered at
  create (the card's one-liner, stored as the agent's persona) had no edit
  field afterward — Settings → Definition only exposed the name, memory policy,
  and the raw SOUL/AGENTS/MEMORY files. Added a **Description** field to the
  Definition tab: it PATCHes the stored persona, applies immediately (it's the
  card label, no rebuild), and an empty value clears it. Clearly marked
  cosmetic — to change how the agent behaves you still edit SOUL.md, which sits
  right below it. `PATCH /v1/agents/:id` now accepts `persona`; new
  `store.setAgentPersona`.

## [0.45.0] — 2026-08-26

### Changed
- **Rebuild responds instantly instead of stalling for seconds.** The
  pre-rebuild snapshot (a ~1–2s `docker exec` per agent) ran *synchronously in
  the request* before `POST /rebuild` returned, so "Rebuild all" fired the
  calls one-by-one and sat visibly silent while each agent snapshotted. Moved
  the snapshot to be the first step of the background rebuild task: the POST
  returns `202` immediately, the card flips to **REBUILDING** right away, and
  the snapshot still runs while the agent is RUNNING and before the container
  is stopped/replaced (verified by test). The web "Rebuild all" also shows an
  immediate "Queuing N rebuilds…" toast so the row never sits blank.

## [0.44.0] — 2026-08-26

### Changed
- **Moved the "N instant bots ready" indicator** out of the cramped spot beside
  the Hatchabot logo into the actions row (right-aligned), styled as a quiet
  capacity chip with a green dot. It now hides entirely when the pool is empty
  instead of leaving a gap, and its tooltip points to ⚙ Settings → Bot pool.

## [0.43.0] — 2026-08-26

### Added
- **Estimated API cost column on the fleet usage rollup.** Each agent and the
  fleet total now carry a dollar estimate next to the token count, in both the
  📊 Usage dialog and `hatchabot usage`. It's honest about its limits: only
  API-keyed agents have a per-token cost (subscription/Max agents show
  "included", local agents "local", both $0), and because OpenClaw reports one
  combined input+output counter with no split, the figure is a **range** — the
  low bound prices every token as input, the high bound as output (for
  agent workloads, where reloaded context dwarfs output, the true cost sits
  near the low end). A shared price table (`src/orchestrator/pricing.ts`, kept
  in sync with the web app's) is the source of truth; unknown models are
  flagged with a trailing `+` rather than silently priced at zero. The route
  (`GET /v1/usage`) computes it server-side from each agent's per-model
  breakdown, so the web and CLI agree.

## [0.42.0] — 2026-08-26

### Added
- **Fleet usage rollup — see which agents burn the most tokens at a glance.**
  A new **📊 Usage** button in the header opens a dialog that ranks every
  running agent by cumulative tokens (input + output), with a bar, session
  count, last activity, and billing context (included / local / API price) per
  agent. On the CLI, `hatchabot usage` with no agent name prints the same
  ranked table (`hatchabot usage <agent>` still gives one agent's by-model
  breakdown). Backed by `GET /v1/usage`, which fans out `agentUsage()` across
  the caller's visible running agents and sorts by tokens. **Live-only:** usage
  is read from each live container, so stopped agents aren't counted — they're
  reported as "N not counted (live-only)" rather than shown as zero. One
  unreachable container drops to the skipped count instead of sinking the whole
  list. Scoped to the caller's own agents like every other list.

## [0.41.0] — 2026-08-26

### Fixed
- **Adopt now carries a cron's delivery route — no more "no route" failures
  or leaked isolated replies.** Migrated crons dropped the source's delivery
  target (`session_target` / `delivery_mode` / `delivery_channel` /
  `delivery_to`), so OpenClaw fell back to `announce → last`: an isolated cron
  fail-closes ("Refusing implicit isolated cron delivery… set delivery.channel
  and delivery.to explicitly"), and when it *does* route, the agent's chatty
  final reply ("the message tool isn't available here…") lands in whatever
  chat you talked to last. `readOpenclawCrons` now reads the delivery columns
  (when present) and `cronAddArgs` emits `--session/--announce/--channel/--to`,
  so an adopted cron reaches the same chat it did before. The live fleet's
  affected crons (condo + gf advisers) were repointed to explicit Telegram
  delivery in place.

## [0.40.0] — 2026-08-25

### Fixed
Audit Wave 2 — the cheap/medium findings (Wave 1 in 0.39.0 covered the
data-loss critical + high):

- **gog binary now checksum-pinned** in the runtime image (per-arch sha256,
  verified before extract) — a mutated upstream GitHub release can't silently
  ship into the image every agent's Gmail/Drive creds live in.
- **Pool usernames are case-insensitive** (`COLLATE NOCASE` + lowercase on
  add) — an adopt-sourced bot differing only in case can no longer create a
  duplicate pool row (which would have meant two leases → two pollers).
- **Migrating a pool bot no longer leaks its slot** — the local pool row is
  retired (token scrubbed, count freed) instead of lingering leased-forever,
  and it's never freed for re-lease (which would hand the same token, now on
  the peer, to a new local agent).
- **The fleet media key is labeled a shared credential** in the UI — it's
  injected into every agent, so an agent owner can read it; the copy now says
  so and recommends a purpose-scoped key.
- **`hatchabot list` PATCH profile-switch** now allows a setup-token Max
  source onto a runner agent (matching create/move).
- **Hardening**: input validation on media-key / pool / move-host bodies (bad
  input → 400, not 500); drain holds the busy flag per agent (no stop mid-tar);
  `GET /v1/hosts` shows a non-admin only their own agent counts; doctor-lint
  reports `ok:undefined` from garbage output instead of a false green and mutes
  the plaintext-secrets warning by message (not the whole security check);
  `importState` validates the archive (`gzip -t`) before clearing the volume;
  the SSH-config marker matches a whole line (no `vm`/`vm2` prefix collision);
  `parseSshEndpoint` rejects whitespace standalone; a cosmetic double-escape.

### Backlog (recorded, not fixed)
`authorized_keys` command-restriction, `tcp://` TLS gating, unbounded
remote-daemon output buffering + per-op timeouts, capability-cache staleness
after an in-place image upgrade, probe-container sandboxing — see the audit
backlog memory.

## [0.39.0] — 2026-08-25

### Fixed
Security/robustness audit (v0.26→v0.38 delta, 5 parallel reviewers). No
cross-user leak, XSS, or injection found; the auth model and escaping are
sound. Wave 1 — the data-loss / data-integrity findings:

- **Move-to-host could destroy the agent it just moved.** The "don't purge
  the source" guard compared endpoint *strings*, so two host rows for one
  daemon under different endpoints (`ssh://h` vs `ssh://h:22`, IP vs
  hostname, a runner aliasing localhost) — or a local↔runner-same-box move —
  slipped past and `docker volume rm -f`'d the live volume. Now the move
  compares real **daemon identity** (`docker info` ID) and refuses if they
  match (or if a daemon can't be reached — "can't verify" never green-lights
  a purge). `RuntimeProvider.daemonId()` added.
- **Move rollback could leave two pollers on one bot.** A correlated failure
  (hung remote daemon fails both the health check and the cleanup) left the
  target container running while the source restarted. Rollback now confirms
  the target is actually gone before restarting the source; if it can't, it
  leaves the agent STOPPED with a clear message instead of dual-polling.
- **Move wasn't crash-safe.** `hostId` was persisted to the target before the
  volume data landed, so a crash mid-move made Retry seed a fresh empty agent
  on the target while the real memory sat orphaned on the source. The hostId
  flip now happens only after `importState` succeeds (`buildRuntimeSpec` takes
  a host override so the target spec builds without a premature store write).
- **Pool/manual resume hijack.** An agent that opted out of the pool (or hit
  an empty pool) and parked awaiting a pasted BotFather token could, on
  resume, be bound to a *pool* bot instead — silently reversing the user's
  choice and stranding their token. The composite now gives a pending pasted
  token precedence over an available pool bot.

## [0.38.0] — 2026-08-25

### Changed
- **The bot pool is now ownership-aware.** A bot token belongs to whoever
  minted it at BotFather — they can rename or revoke it any time — so one
  user's recycled bot must never silently become another user's next agent
  identity (it did: the pool was server-scoped). Now each pool bot carries
  an owner; leasing offers a user their *own* bots first, then **shared**
  house bots (an explicit "Share with everyone" choice when stocking, and
  the admin script's default). Recycle-on-delete parks the bot under the
  deleting agent's owner; the "N instant bots ready" count is per-user; the
  pool roster labels each bot yours / shared / another user's. Existing
  pool rows migrate as shared.

## [0.37.2] — 2026-08-25

### Added
- **`hatchabot list --all` — the host owner's admin view.** Lists every
  user's agents with their owner id (`GET /v1/agents?all=1`, host-owner
  only), so leftovers from another login — an old test Google account's
  agents holding bots and containers — are findable. Metadata only:
  memory, files, and conversations stay behind per-agent ownership as
  always.

## [0.37.1] — 2026-08-25

### Added
- **The Runtime tab lists what agents can do.** A "What agents can do"
  section shows the base image's key capabilities — agent runtime, Claude
  Code, web search (DDG), memory search (local), voice notes (live status of
  the Gemini media key), Google Workspace via gog, Python, Git+SSH — each
  with its probed version, plus an honest "not included" line (ffmpeg /
  whisper / chromium: no local audio processing or browser automation, by
  design). Tool versions are **probed live from the image** (one-shot
  container, cached per tag; `GET /v1/runtime/capabilities`, host-owner
  only) so the list can't drift from reality.

## [0.37.0] — 2026-08-25

### Added
- **Voice notes work again — fleet media key.** On the manual OpenClaw
  install, voice worked because the gateway loaded a `GEMINI_API_KEY`
  (OpenClaw transcribes inbound audio by sending it to an audio-capable
  model); containers never got that key, so Hatchabot agents were deaf. New
  **Voice & media understanding** section in ⚙ Settings → AI sources: paste
  one Gemini API key (free tier available) and every agent gains voice-note
  transcription on its next Rebuild. The key is stored write-only
  (`GET/PUT/DELETE /v1/media-key`) and injected by provisioning itself —
  the Environment tab deliberately reserves `GEMINI_*`, so this is the
  managed path; a google-vendor AI profile's own key still wins per agent.
- Follow-up recorded (docs/connections-design.md): **runtime image
  variants/marketplace** — per-agent images (base / media / data / browser)
  instead of one kitchen-sink image.

## [0.36.1] — 2026-08-25

### Fixed
- **Memory search was silently dead fleet-wide — now on the keyless local
  model.** The doctor-lint sweep's first real catch: OpenClaw's memory-search
  default points at OpenAI embeddings, which no Hatchabot agent has a key
  for, so semantic recall over MEMORY.md never worked. Provisioning now sets
  `agents.defaults.memorySearch.provider local` (bundled embedding model, no
  key, no network at query time), and the whole running fleet was switched
  in place (no restarts needed).

## [0.36.0] — 2026-08-25

### Added
- **Config lint in the health system — silent degradations now surface.**
  "Web search is not available" went unnoticed because a gateway can be
  perfectly healthy while a capability is quietly off. The health probe can
  now also run `openclaw doctor --lint --json` (read-only, ~4s):
  `GET /v1/agents/:id/health?doctor=1`. The Fleet Health **Run health
  checks** sweep requests it and shows a **⚠ N config warnings** marker per
  agent (tooltip: the findings); the per-agent ❤️ Health dialog lists each
  finding, or "N checks clean". Warnings true of every Hatchabot agent by
  construction (doctor's plaintext-config-secrets family) are counted but
  muted, so real signal isn't buried by permanent noise.

## [0.35.1] — 2026-08-25

### Fixed
- **"Web search is not available" — real web search enabled for every agent.**
  OpenClaw's stock DuckDuckGo search provider ships disabled, so the
  `web_search` tool honestly reported "not available" while agents quietly
  answered from model knowledge (plus `web_fetch`, which needs no provider) —
  convincing, but ungrounded for anything recent. Provisioning now runs
  `plugins enable duckduckgo` (free, keyless) for every agent, and the whole
  running fleet was enabled + restarted in place. Owners wanting
  higher-quality search can add a `BRAVE_API_KEY` in the agent's Environment
  tab and enable the Brave provider — a keyed provider outranks the DDG
  fallback.

## [0.35.0] — 2026-08-24

### Added
- **Connections, phase 1: Google Workspace via `gog`** (per
  `docs/connections-design.md`). The runtime image now ships the `gog` CLI
  (one static binary); every agent workspace seeds a `skills/gog/SKILL.md`
  teaching the **chat-based connect flow** (`gog auth add --remote` —
  the agent prints Google's consent URL, the owner approves on their phone
  and pastes the code back; no browser on the server). `GOG_HOME` points at
  the agent's own volume, so credentials refresh in place and ride Move,
  backups, and Download — and Share templates never include them. The skill
  bakes in the guardrails: owner-only setup, purpose-bound accounts,
  minimal `--services`, confirm-before-send. Seed script now handles nested
  seed files (`skills/…`) with the overwrite guard intact. Image rebuilt,
  e2e-smoked, and promoted; existing agents pick it up on Rebuild.

## [0.34.1] — 2026-08-24

### Changed
- **Deleting an agent parks its bot in the pool by default** — no extra
  question. Bots are the scarce resource (Telegram's per-account ceiling), so
  every delete keeps the token: the confirm dialog says where the bot goes,
  the toast confirms it, and ⚙ Settings → Bot pool is where a token gets
  discarded on purpose. API: `DELETE /v1/agents/:id` recycles unless
  `?recycleBot=0`; recycling is best-effort end to end and can never block a
  delete.

## [0.34.0] — 2026-08-24

### Added
- **A recycled bot renames itself to its next agent.** When the pool leases a
  bot, Hatchabot now sets the bot's Telegram display name to the new agent's
  name (`setMyName`) — so the chat header reads "Art Test", not whatever the
  last agent was called. Best-effort and bounded: a Telegram rate limit or
  outage never blocks provisioning; the @username stays (Telegram doesn't
  allow changing it via API — BotFather can, by hand). The recycle prompt's
  tip now mentions it.

## [0.33.1] — 2026-08-24

### Added
- **Choose pool-or-bespoke at creation.** When the bot pool has bots, the
  create dialog shows a checked-by-default "Use a ready bot from the pool
  (N ready)" checkbox — uncheck it to walk BotFather and mint a bespoke
  @handle for this agent instead. With an empty pool there's no choice to
  offer, so the row is hidden. (`skipPool` on `POST /v1/agents`, honored by
  the channel provisioner before the pool is ever consulted.)
- Both Settings dialogs widened for their grown tab bars.

## [0.33.0] — 2026-08-24

### Added
- **The bot pool is now a first-class feature** (⚙ Settings → Bot pool).
  Stock it from the app: paste a BotFather token, it's verified with Telegram
  and parked; creation grabs a pool bot instantly when one is available, and
  the roster shows each bot as available or in use (Remove for unleased
  ones). Deleting an agent whose bot you pasted by hand now **offers to park
  the bot in the pool** instead of forgetting its token — with Telegram's
  ~20-bots-per-account ceiling, every recycled slot counts. New
  `GET/POST /v1/pool`, `DELETE /v1/pool/:username`,
  `DELETE /v1/agents/:id?recycleBot=1`; the agent list carries
  `botUsername`/`botPooled` so the app knows which delete flows to offer.
- **Agents know which machine they run on.** The container hostname is now
  `<agent>.<host>` and `HATCHABOT_HOST_NAME` carries the host's human name —
  both re-rendered on every rebuild and Move, so asking an agent "where are
  you running?" in Telegram gets a true, current answer as it hops machines.

## [0.32.0] — 2026-08-24

### Added
- **Adding a runner is now a guided, mostly-automatic flow.** The form used to
  ask for an SSH address while silently assuming seven hand-done steps (key
  generation, key install, ssh-config, known-hosts, PATH fix, runtime image).
  Now: the control plane generates and manages a **dedicated runner key**
  (`~/.ssh/agentclaw_runner`, passphrase-less, pinned per host in
  `~/.ssh/config` with `IdentitiesOnly` + `accept-new` so the headless
  service authenticates deterministically); the Runners tab shows a
  **paste-once snippet** for the runner side (authorizes the key, fixes the
  macOS non-interactive PATH quirk, self-checks docker); and reachability
  pings also check for the **runtime image**, with an **Install image**
  button that streams this box's image over (`docker save | docker -H load`).
  New `GET /v1/runner-setup` and `POST /v1/hosts/:id/install-image`;
  `src/orchestrator/runnerSetup.ts` with tests. Deep-dive doc:
  `docs/runner-setup.md` (includes the troubleshooting table learned on the
  first live runner).
- **`docs/features.md` — a consolidated feature tour.** One task-first page
  covering create/talk, training & memory, copy & move, adopting OpenClaw
  agents, data & secrets, members & invites, fleet operations, backups, AI
  sources, the bots census, CLI + management bot, and the smoke test — with
  links into the deeper docs. Linked from the README.

## [0.31.2] — 2026-08-24

### Changed
- **A moving agent now LOOKS like it's moving.** A Move takes about a minute,
  during which the card used to sit at STOPPED — easy to read as "it broke".
  The API now reports a `busy` flag whenever an agent is mid-operation (move,
  backup, export, adopt…), the status chip shows a pulsing **WORKING…** for
  the duration, the app fast-polls (2.5s) while any agent is busy, and the
  Move / move-to-cluster toasts got a louder ⏳ progress style that says the
  card will show WORKING until it's done.

## [0.31.1] — 2026-08-24

### Changed
- **Snapshots get their own tab** in the agent's ⚙ Settings dialog, out of
  Definition — with room to breathe (taller list) and copy explaining what a
  snapshot covers and when they're taken automatically.

## [0.31.0] — 2026-08-24

### Changed
- **One ⚙ Settings button per agent, five focused tabs.** The card's separate
  📖 Definition and ⚙ Configuration buttons collapsed into a single
  **⚙ Settings**, and the old Configuration junk-drawer split into its own
  tabs: **Definition** (name, persona, memory, snapshots), **AI** (source +
  model), **Data** (folders & git repos), **Telegram** (the bot token,
  with copy explaining it *is* the agent's identity), and **Environment**
  (per-agent env vars, with copy explaining what they're for: credentials the
  agent's *own* tools read — a market-data key a script calls, not the AI
  credential — and that most agents need none).

## [0.30.2] — 2026-08-24

### Changed
- **Terminology pass — the UI now speaks Cluster/Mesh consistently.** "Host",
  "server", and "Rehost" had drifted into ambiguity as Cluster grew:
  - Settings **Hosts** tab → **Runners** (the machines this cluster runs
    agents on; "this machine" is the built-in runner). Fleet Health tile
    renamed to match.
  - Settings **Servers** tab → **Cluster servers** (other Hatchabot control
    planes — each its own cluster), with copy that points people wanting more
    machines under *this* dashboard at Runners instead.
  - **Rehost** → **"Move to another cluster"** (card ⋯ menu), with dialogs
    reworded to say the agent is managed from that server's dashboard
    afterwards.
  - **Access** tab copy now names both uses of a token: the CLI, and
    connecting two cluster servers.
  API routes and CLI commands keep their names — no breaking changes.

## [0.30.1] — 2026-08-24

### Changed
- **Card cleanup: Download and Rehost moved into the ⋯ menu.** Both are
  occasional actions now — server-side Backups cover routine safety copies,
  and intra-cluster **Move** is the everyday relocation path — so the main
  button row keeps only the frequent verbs. They live on as "Download copy"
  and "Rehost to another server" in the card's overflow menu.

## [0.30.0] — 2026-08-24

### Added
- **Move to host — relocate an agent within the cluster.** A new **Move**
  button on the agent card (shown when more than one host exists) moves an
  agent between hosts on this server: local → runner, runner → local, or
  runner → runner. Same agent record, same bot, same members — the flow
  quiesces the agent, snapshots its volume through the source daemon,
  recreates and restores it on the target, starts it there, then retires the
  source runtime. Any failure before the target is healthy rolls the agent
  back onto its original host. Unlike Rehost (the Mesh move to another
  Hatchabot *server*), there is no tombstone and no second-poller risk.
  New `POST /v1/agents/:id/move-host` + `src/orchestrator/moveHost.ts`;
  guards: Max machine-login profiles can't move to a runner (setup-token ones
  can), and two host rows pointing at one Docker endpoint are refused. Tests
  cover the cross-daemon copy, stopped-agent moves, rollback, and the guards.

### Changed
- **Agent cards always name their host.** The status line now reads
  `model · on <host> · active …` for every agent — "on this machine" locally,
  the runner's name in Cluster mode — instead of only mentioning non-local
  hosts.

## [0.29.0] — 2026-08-24

### Changed
- **Claude Max can run on a runner — via a setup-token.** A subscription profile
  is no longer refused on every non-local host; the gate now distinguishes the
  two credential flavours. A **machine-login** subscription (this box's
  `~/.claude`) stays local, because that mount can't reach a remote daemon. A
  **setup-token** subscription (`claude setup-token`, stored) is injected as
  `CLAUDE_CODE_OAUTH_TOKEN` and now provisions on a **runner** too — so a laptop
  driven by another box's control plane can serve agents on your own Max login.
  Guard updated at both the create API and provision (`routes.ts`,
  `provision.ts`); the create dialog's "Runs on" hint and the Hosts panel now
  say Max-setup-token is allowed on a runner (the machine-login source stays
  desktop-only). Docs updated (`ai-profiles`, `cloud-hosting`, `topologies`,
  `deploy-gce`). New tests cover both flavours at the route and provision layers.

## [0.28.0] — 2026-08-24

### Added
- **Fleet ops for Cluster mode.** The Hosts tab and the Fleet Health dashboard
  now show each runner's live reachability, and a runner with agents has a
  **Drain** button that stops every running agent on it (take it out of service
  before decommissioning). New `POST /v1/hosts/:id/drain` and
  `GET /v1/hosts/:id/ping`; the hosts list reports `agentCount`.
- **One-command smoke test:** `npm run smoke` (or `./scripts/smoke.sh`) runs the
  full isolated adopt smoke, auto-loading `.env.smoke`.

### Fixed
- **Google sign-in ignored your theme.** The button was hardcoded to the dark
  (`filled_black`) style, so a light install got a black button — it now follows
  the app theme (and `prefers-color-scheme` on the join page).
- **The agent card status line is consistent again.** It crammed container name,
  model, OpenClaw version, shared-memory, activity, warm/cold, and data into one
  ragged chain whose order shifted per card. It's now a fixed-order line of only
  the true facts (model · runner · active · warming · data · shared memory), with
  the container name / OpenClaw version moved to the hover tooltip.

## [0.27.0] — 2026-08-24

### Added
- **Fleet health dashboard** (📊 Health in the header). One glance at the whole
  fleet: counts (running / stopped / failed / working), a **"needs attention"**
  list (failed agents with their reason, agents waiting for a bot, and running
  agents idle >14 days), and a per-agent status line with state, model, and last
  activity. For the host owner it also shows **backup health** (latest set + age,
  warns when >2 days old or missing the decryption key) and **runtime** (image
  version / upgrade available). A **Run health checks** button probes each
  running agent's in-container gateway on demand and paints a live dot. Built
  entirely over existing endpoints — no new server surface.

## [0.26.0] — 2026-08-24

### Fixed
Fourth deep audit (5 parallel agents over the 0.18→0.25 delta: transfer/backups,
adopt/OpenClaw import, API auth, store/provision/bots, web/CLI). No critical,
high, or XSS found — the auth model and escaping are sound. Fixed findings:

- **`hatchabot bots --check` no longer flags a live agent's bot `DEAD` on a
  transient Telegram blip.** `getMe` is now status-aware (only 401/404 = invalid;
  5xx/network/timeout = unknown), never downgrades an in-use bot, and both census
  probes carry a 5s timeout so one hung endpoint can't stall the whole census.
- **Adopting into a STOPPED agent** no longer hangs ~30s probing a down gateway
  and mislabeling every cron "failed" — it reports them `deferred` instead.
- **`quiesce` is now atomic**: it validates every account id before writing, so a
  bad id can't leave bots disabled-in-config yet still polled (a silent
  split-poll), and writes one backup + one config write for the batch.
- **Batch adopt quiesces every selected bot**, not only ones still enabled — a
  "disabled but never gateway-restarted" bot no longer gets taken over while
  OpenClaw still polls it.
- **Restore/rollback now truly replaces the volume** instead of overlaying —
  files created after a backup are removed, so "restore to a known-good state"
  holds (`importState` clears the volume before extracting).
- **Import caps the archive state** the way export already does, and
  `parseTemplate` gunzips under a bound with a file-count cap.
- **Busy-guards added** to the two volume-writing routes that lacked them
  (`PUT …/files/:name`, memory-policy `PATCH`), and the adopt path-rewrite + cron
  migration now run inside the busy guard.
- Hardening: schema migrations rethrow anything but "duplicate column"; the
  gateway-port env is validated (no `NaN`); `findAgentUsingAccount` matches
  account ids case-insensitively (`COLLATE NOCASE`); the data-folder scan skips
  hidden/credential dirs (`.ssh`, `.aws`, …); a pathological `/` path can no
  longer corrupt a cron/file rewrite; backup buttons escape args with `jsq`.

## [0.25.1] — 2026-08-24

### Fixed
- **`findExistingBot` now honors `OPENCLAW_CONFIG`.** The reuse-bot path
  (`channel-token` with `fromWorkspace`) read a hardcoded `~/.openclaw/openclaw.json`
  while discovery honored the `OPENCLAW_CONFIG` env — so on an install with a
  non-default OpenClaw config, adopt could discover an agent's bot but then fail
  to take it over ("No existing Telegram bot is bound to …"). Both read the same
  config now. (Surfaced by the isolated adopt smoke harness.)

## [0.25.0] — 2026-08-23

### Added
- **Adopt rewrites the agent's own paths to the container.** An OpenClaw agent's
  files and crons reference its hand-built workspace/agentDir by absolute path
  (`/home/you/.openclaw/workspace-x/…`); inside the container that content lives
  at `/home/node/.openclaw/agents/<slug>/agent`. Adopt now repoints those
  references — a fixed-string pass over the copied workspace files (run via
  `node` in the container) and over each migrated cron's message — so schedules
  and prompts resolve instead of pointing at a path that isn't there. Longest
  path first (agentDir before its parent workspace); external data paths are
  untouched (those are handled by folder shares). Best-effort — never fails the
  adopt; skipped only for a shell-hostile path.

## [0.24.1] — 2026-08-23

### Fixed
- **Cron migration waits for the container's gateway before adding jobs.**
  `applyWorkspace` restarts the container but doesn't wait for OpenClaw inside it
  to come up, so `cron add` could race the boot and silently drop jobs. Migration
  now polls a harmless `cron list` until the gateway answers, then adds — and
  reports the jobs as failed (not lost) if it never becomes ready.

## [0.24.0] — 2026-08-23

### Added
- **Adopt carries the agent's scheduled tasks (crons).** OpenClaw keeps crons in
  its global gateway DB, not the workspace, so the file copy left them behind.
  Adopt now reads the source agent's jobs straight from that DB and recreates
  each inside the new container via the same in-container `openclaw cron` CLI —
  brought in **disabled**, so you review (and fix any stale paths/delivery)
  before they fire. Best-effort: a cron hiccup never fails the adopt. The count
  is reported in the adopt toast and per-row in a batch.
  - Reads `~/.openclaw/state/openclaw.sqlite` (override `OPENCLAW_STATE_DB`),
    resolving the source agent from the workspace path. `adopt-workspace` returns
    a `crons` summary. All 18 of a real fleet's jobs are cron-schedule +
    agent-message, which map cleanly; `every`/`at`/`command` are handled too.

## [0.23.0] — 2026-08-23

### Added
- **Adopt offers to share the data folders an OpenClaw agent depends on.**
  OpenClaw agents can read the whole filesystem; Hatchabot agents are boxed in a
  container. After an adopt (single or batch), the workspace is scanned for
  absolute host paths it references that exist and sit outside the workspace
  (e.g. `/home/you/taxes/2026/reports`), and you're offered to share them
  read-only. Crucially they bind at their **original host path** inside the
  container — via a new "mount at host path" option on folder shares — so the
  agent's existing references (in prompts, memory, and crons) resolve unchanged
  instead of breaking on a `/data/<name>` remap.
  - New `POST /v1/workspaces/scan-paths` (host-owner-gated); `data_sources`
    gains a `mount_at_host_path` flag; `POST …/data-sources` accepts `atHostPath`.
  - The scan is conservative: it skips the OS, `.openclaw`'s own state, the
    agent's own workspace, missing paths, and trims trailing prose punctuation,
    then collapses nested hits and files-to-their-folder.

## [0.22.1] — 2026-08-23

### Fixed
- **Discovery now recognises an already-imported OpenClaw agent even when its
  bot was relabelled.** It matched on the OpenClaw config's account key, but that
  key is a user-chosen label — the real Telegram @username (what Hatchabot stores)
  can differ (e.g. `lgfgghllbot` vs `LgFgGhIlBot`). It now matches on the bot
  token's id, the bot's true identity, so a brought-in agent is correctly shown
  as already in Hatchabot regardless of labels.

## [0.22.0] — 2026-08-23

### Added
- **Discover and batch-import your OpenClaw agents.** The adopt dialog now lists
  every OpenClaw agent installed for the user this server runs as (read from
  `~/.openclaw/openclaw.json`), each annotated with its bot and whether it's
  already in Hatchabot. Tick the ones you want and **Bring in selected** copies
  them all — no hunting down workspace paths.
  - **Automatic bot hand-over.** For a selected agent whose bot is still live in
    OpenClaw, the tool disables it in the config (backing the file up first) and
    restarts the gateway **once** for the whole batch, verifies each bot went
    quiet, then takes it over — the manual "disable AND restart" step is gone.
  - New `GET /v1/openclaw/agents` (discovery) and `POST /v1/openclaw/quiesce`
    (disable + one gateway restart + verify), both host-owner-gated. Every config
    write leaves a `.agentclaw-bak` beside the original. The gateway unit is
    `openclaw-gateway` (override with `HATCHABOT_OPENCLAW_GATEWAY_UNIT`).
  - The single manual-path adopt is unchanged, tucked under "Or point at a
    workspace folder manually"; both flows share one core.

## [0.21.4] — 2026-08-23

### Fixed
- **Multi-line command blocks (`.invite-link`) collapsed onto one line.** The
  hand-over steps in the adopt dialog put the two `openclaw`/`systemctl` commands
  on separate lines, but the element's default `white-space` folded the newline
  into a space — so they ran together and couldn't be pasted as-is. Added
  `white-space: pre-wrap`; single-line uses (tokens, invite URLs) are unchanged.

## [0.21.3] — 2026-08-23

### Fixed
- **Web adopt gave a dead-end error when the workspace's bot was still live.**
  Disabling a bot in OpenClaw's config doesn't stop its gateway from polling
  until the gateway restarts, so the poll probe saw it busy and hid "Take over
  its bot" — then "Bring it in" failed with a generic "needs a bot". It now names
  the bot and the exact two-step fix (disable AND restart the gateway, then
  Inspect again).

## [0.21.2] — 2026-08-23

### Added
- **`hatchabot bots` now numbers each line and flags shared bots.** A handle that
  appears in more than one place — the same bot on two hosts, or reused by a
  different agent — gets a `⇄ also …` marker pointing at the other occurrences,
  which surfaces rehost/adopt leftovers (e.g. an agent left STOPPED on the old
  host still bound to a bot the new host now polls). The summary counts them.

## [0.21.1] — 2026-08-23

### Fixed
- **`hatchabot bots` columns now align.** The username column was a fixed width,
  so a handle longer than it pushed the status columns out of line. It's sized to
  the widest bot across all hosts now, with the live `--check` verdict in its own
  aligned column.

## [0.21.0] — 2026-08-23

### Added
- **`hatchabot bots` — a Telegram-bot census** to find slots you can reclaim.
  Telegram has no API to list the bots an account owns, so the tool enumerates
  every bot this install (and, consolidated, each registered peer server) uses,
  classified **in-use** (a RUNNING agent) / **reclaimable** (a stopped/failed
  agent, or an unleased pool bot) / **dead** (`--check` asks Telegram and the
  token is invalid). `--check` adds a live `getMe`/poll probe — and never
  poll-probes a RUNNING agent's bot, so a live poller is undisturbed. Prints a
  reminder that OpenClaw's own bots and `@BotFather → /mybots` are outside its
  view. New `GET /v1/bots` (machine-owner-gated, with `?live` / `?consolidated`).

### Fixed
- **Backups panel showed every agent as "deleted" with no Restore**, on a host
  with agents across more than one owner (e.g. a family fleet). The panel is
  machine-owner-gated and backups are machine-level — every volume, all owners —
  but the volume→agent match was scoped to the *caller's* agents, so anyone
  else's showed unmatched. Match against all active agents now; restore likewise
  lets the host owner restore any agent on the box, not only ones they own.
- **"Back up now" moved to the top** of the Backups panel, above the list.

## [0.20.0] — 2026-08-23

### Added
- **Adopt an existing OpenClaw agent from the web app.** The `adopt` flow that
  brought Garden Advisor and Stock Watcher in was CLI-only; now it's the front
  door for anyone migrating. **New agent → "Already built one in OpenClaw? Bring
  it in →"** points at a workspace folder, shows a preview (files/size, what's
  skipped, the bot it already owns and whether taking it over is safe right
  now), then creates the managed agent and copies the whole workspace.
  - Mirrors the CLI exactly: reuse the workspace's bot (a checkbox, on by
    default, carrying its approved members so nobody re-pairs), paste a BotFather
    token, or lean on a pool bot; a still-live bot is blocked with the hand-over
    steps; and a failure part-way deletes the half-made agent so a retry doesn't
    collide on the name. Built entirely on the existing `/v1/workspaces/inspect`
    and `/v1/agents/:id/adopt-workspace` endpoints — no new backend.

## [0.19.0] — 2026-08-23

### Added
- **Restore an agent from a backup**, per-agent, from the Backups panel. Where a
  snapshot only reverts the three definition files (SOUL/AGENTS/MEMORY), this
  replaces an agent's **entire volume** with the copy from a chosen backup set —
  the complete-state recovery the snapshot can't do. The nightly tarball format
  is exactly what the provider's `importState` consumes, so it's a clean
  stop → import → start swap.
  - Hard-gated: `POST /v1/backups/restore` is owner-only and holds the busy
    guard like a snapshot restore; the UI makes you type the agent's name to
    confirm, since it overwrites live memory. A safety copy of the current
    volume is taken first and rolled back if the extract fails, so a broken
    archive can't corrupt a working agent. The agent is stopped for the swap and
    restarted only if it was running before.
  - The panel now matches each backed-up volume to a live agent, showing a
    Restore button per agent (and its real name); a tarball whose agent has been
    deleted is shown greyed with no Restore.

## [0.18.0] — 2026-08-23

### Added
- **A Backups panel** (⚙ Settings → Backups). The nightly `backup-volumes.sh`
  job has always written dated backup sets to disk, but there was no way to see
  them in-app. The panel lists every set newest-first — date, total size, how
  many agents it holds, and a warning when a set is missing the registry or the
  decryption key — and lets the machine's owner **Back up now** or delete an old
  set. "Back up now" runs the script in the background and the panel polls for
  the result, so a multi-minute run never hangs the request.
  - New `GET /v1/backups`, `POST /v1/backups/run`, `DELETE /v1/backups/:date`,
    all gated to the local-host owner. They return only metadata — dates, sizes,
    what's present — and **never serve the backup files**, which hold bot tokens
    and the decryption key in the clear. Prune refuses any name that isn't a
    `YYYY-MM-DD` directory directly under the backups dir (no path traversal).

## [0.17.2] — 2026-08-23

### Fixed
- **The `hatchabot` CLI printed nothing and exited 0 for every command.** The
  "run only when invoked directly" guard compared `process.argv[1]` against this
  module's path, but the installed `hatchabot` bin is a symlink — the paths never
  matched, so `main()` never ran. The guard now resolves both sides through
  `realpath`. (Regression since ~v0.10.0, when the guard was added to make
  `cli.ts` importable by tests.)

### Changed
- **One Import button instead of two.** The header had separate **Restore** (full
  backup) and **Import** (shared template) buttons doing near-identical uploads.
  Now a single **Import** takes any `.hatchabot` file: the server sniffs the
  archive's `format` tag and routes it — a full copy is restored as the *same*
  agent, a template stands up a *fresh* one. `POST /v1/agents/import` auto-detects
  and returns a `kind` so the app toasts the right thing; `/v1/agents/restore`
  stays for the CLI's explicit `restore` verb. The format sniff (`peekFormat`) is
  bounded like the real import, so an unreadable or oversized file safely falls
  through to the validating restore path.

## [0.17.1] — 2026-08-23

### Changed
- **Clearer labels for the two file tools**, by audience: **Back up → Download**
  ("a copy of this agent, for me") and **Export → Share** ("a copy of its
  training, for someone else"). CLI gains `download` / `share` (with `backup` /
  `export` kept as aliases); endpoints unchanged. Final set of verbs:
  **Clone · Rehost · Download/Restore · Share/Import**.
- **The copy/move actions are grouped on the card's front row**, in order —
  **Clone · Download · Share · Rehost** — instead of being split between the row
  and the ⋯ menu. The ⋯ menu now holds only observability (Usage, Health, Logs,
  OpenClaw, Telegram Web).

## [0.17.0] — 2026-08-22

### Added
- **Clone an agent.** Duplicate an agent on the same machine — a **faithful**
  copy (memory included; you own both, so there's no privacy concern) with its
  own bot and a new name, owned by you. Card ⋯ menu, or `hatchabot clone`.
  `POST /v1/agents/:id/clone`.

### Changed
- **Clearer transfer names** — the save/export/load/import pairs were near-
  synonyms. Now four intents map to four distinct verbs: **Clone · Rehost · Back
  up · Export.**
  - **Save / Load → Back up / Restore** — a complete private copy of an agent to
    a file and back. `/v1/agents/:id/backup`, `/v1/agents/restore`; CLI `backup`
    / `restore`.
  - The file-history snapshot **"Restore" → "Revert"** — freeing "Restore" for
    the above, and a better word for undoing an edit. CLI `revert`.
  - Unchanged: **Rehost** (server→server), **Export / Import** (share a template).
- **Templates now include memory by default** — a faithful copy of the parent —
  with an opt-out ("persona & instructions only") for when the memory is personal
  and headed to someone else (`?excludeMemory` on the export).
- **Install app** moved to the header's account row (it's not an agent action).

## [0.16.0] — 2026-08-22

### Added
- **Share a trained agent — Export / Import (templates).** A template is a
  shareable copy of an agent with **no identity**: it carries the trained
  `SOUL.md` + `AGENTS.md`, the AI *vendor* preference, and a checklist of the
  data sources and env-var *names* it expects — but **no bot token, members,
  conversation history, or memory**. Safe to email.
  - **Export** (agent card ⋯ menu, or `hatchabot export`) downloads the template.
  - **Import** (header, or `hatchabot import`) stands up a **fresh** agent: the
    importer owns it, gives it its own bot (pool or paste — the normal create
    flow), binds their own AI source, and invites their own people. The trained
    files seed the new agent at first provision; import reports what still needs
    wiring up. `GET /v1/agents/:id/export`, `POST /v1/agents/import`.
  - Distinct from **Save/Load** (same agent, whole identity) and **Rehost**
    (server→server move). Memory is excluded by default; opt-in curated memory
    is a planned follow-up.

## [0.15.0] — 2026-08-22

### Changed
- **Renamed the transfer tools for clarity**, ahead of a new share-a-copy feature:
  - **Export / Import → Save / Load** — a complete private copy of an agent (bot
    token, members, memory) to a file and back. `POST /v1/agents/:id/save`,
    `POST /v1/agents/load`; CLI `hatchabot save` / `load`.
  - **Move / Migrate → Rehost** — the one-step server-to-server transfer
    (dgx → GCE). `POST /v1/agents/:id/rehost`; CLI `hatchabot rehost` (`migrate`
    kept as an alias). No behaviour change — same mechanics, clearer names.
  - This frees **Export / Import** for the upcoming *shareable template* feature.

## [0.14.0] — 2026-08-21

### Added
- **Reorder group sections.** Each group header now has ▲▼ controls to move the
  whole section up or down; the order is saved per account (ungrouped stays
  first, unordered groups fall back to alphabetical). `POST /v1/groups/move`.

### Changed
- The **🏷 Group** button is back on the card's front row (out of the ⋯ menu).

## [0.13.1] — 2026-08-21

### Changed
- **Header reorganized into two rows.** Top row: app name, your account name, a
  light/dark **slider**, and Sign out. Second row: Rebuild all, Install app,
  Import, ⚙ Settings. The theme toggle is now a slider (☀/🌙) instead of a button.

## [0.13.0] — 2026-08-21

### Changed
- **"Get the app" is clearer and works across browsers.** The install button is
  now always offered (until installed), and opens a dialog with **per-browser
  steps** (iOS Safari, iOS Chrome/Firefox, Android, desktop) plus a **QR code**
  of the app's address so you can point another phone's camera at it to open
  Hatchabot. One-tap install still fires where the browser supports it
  (Chrome/Edge/Android/desktop).

### Added
- `GET /app-qr.svg` — a scannable QR of the app's public URL (public, like the
  other PWA shell assets), backing the "Get the app" dialog.

## [0.12.1] — 2026-08-21

### Changed
- **Clearer "Install app" help.** Instead of a terse one-line alert, tapping
  Install (when the browser has no one-tap prompt, e.g. iOS Safari) now shows a
  short numbered guide — where the Share button is, "Add to Home Screen", and the
  common "you're in an in-app browser" gotcha.

## [0.12.0] — 2026-08-21

### Added
- **OpenClaw runtime-version control.** The app now knows what OpenClaw version
  the shared runtime image is on and whether a newer **stable** exists upstream
  (it reads OpenClaw's npm dist-tags):
  - **⚙ Settings → Runtime** shows the image version, the latest stable on npm
    (and the `extended-stable` track), and how many agents lag the current image.
  - `hatchabot runtime` prints the same from the CLI.
  - `hatchabot upgrade-image [--version <X>] [--candidate]` rebuilds the shared
    image to a new OpenClaw version (default: latest stable) — `--candidate`
    builds without promoting `:latest`, so you can smoke-test first.
  - `GET /v1/runtime` backs both (npm lookup cached, best-effort).

  Deliberately **no web button**: an image rebuild is a slow, host-side,
  fleet-wide operation, so it lives in the CLI. See `docs/agent-environment.md`.

## [0.11.2] — 2026-08-21

### Changed
- Clicking the backdrop (outside the panel) now dismisses any open dialog —
  Configuration, Definition, Tasks, etc. — the same as pressing Escape.

## [0.11.1] — 2026-08-21

### Changed
- Promote **⏰ Tasks**, **Export**, and **Move…** back onto the card's front row;
  the ⋯ menu now holds Usage, Health, Logs, OpenClaw, Group, and Telegram Web.

## [0.11.0] — 2026-08-21

### Changed
- **Agent card redesign.** The card is leaner: primary actions stay out front
  (Telegram App · Invite… · 📖 Definition · ⚙ Configuration · Stop/Start ·
  Rebuild · Delete) and everything observational or occasional moves into a **⋯
  overflow menu** (Tasks, Usage, Health, Logs, OpenClaw, Export, Move…, Group,
  Telegram Web).
- **Edit is split into two tabs**, opened by their own card buttons: **📖
  Definition** (name, persona & memory files, history, shared-memory) vs **⚙
  Configuration** (AI source & model, data, env vars, bot token).

### Fixed
- The **OpenClaw (debug)** link opened a path current OpenClaw 404s
  (`/chat/<slug>`); it now opens the gateway root, where the Control UI lives.
- Telegram Web no longer carries a stray accent style; the single accented action
  is now **Telegram App**, the way you actually open an agent.

## [0.10.0] — 2026-08-21

### Added
- **Health & usage on every surface.** `hatchabot health <agent>` and
  `hatchabot usage <agent>` (CLI), plus `get_health` / `get_usage` read-tier
  management-bot tools with `/health <ref>` and `/usage <ref>` slash commands —
  so "is it actually answering?" and "what's it using?" can be asked from the CLI
  and Telegram, not only the web app. Closes the observability parity gap the
  audit flagged.

### Changed
- The CLI `folders` command is extracted into a testable unit, and `cli.ts` now
  guards its entrypoint (importing it no longer runs the CLI). No behaviour
  change — its rm legacy-vs-data-source branch is now covered by tests.

### Internal
- +13 tests: the `folders` command (list, add, add-repo, rm legacy vs data
  source, `--none`, bad subcommand), the CLI health/usage formatters, and the
  broker `get_health` / `get_usage` read tools.

## [0.9.1] — 2026-08-21

High-effort audit follow-up (v0.4.1–v0.9.0 surface).

### Security
- **Per-agent env vars are validated by shape, not a name deny-list.** The old
  list blocked credential *names* but not endpoint/proxy redirects
  (`ANTHROPIC_BASE_URL`, `HTTPS_PROXY`, …). On a **shared** AI profile that left a
  path for a second account to point the shared credential at their own server
  and exfiltrate it. Model-provider/credential families, proxy vars, and
  loader/TLS knobs are now all refused; the shared-profile credential hand-off is
  documented in `docs/ai-profiles.md`.
- Git data-source hostnames must start alphanumeric — a leading-dash host could
  reach in-container `ssh` as an option rather than a hostname.

### Fixed
- **Deleting a migrated-away agent no longer recycles its bot.** The bot belongs
  to the peer that received the agent; releasing it back into this pool let a new
  local agent lease it and fight the peer for the same Telegram token.
- **An interrupted delete is recoverable.** If the runtime teardown fails, the
  agent parks in FAILED (retryable) instead of wedging in DELETING forever with
  its secrets un-scrubbed; a retried Delete re-enters and completes.
- **A combined agent PATCH is atomic.** A request that changed the name/profile
  *and* the memory policy no longer commits the name/profile when the
  memory-policy write 502s — the whole request rolls off.
- Usage and Health "start the agent" errors no longer say "scheduled tasks."
- Health no longer returns a contradictory `{status: healthy, ok: false}` when
  the gateway omits its `ok` field.

### Added
- **`/events` management-bot slash command** — the deterministic layer can now
  read the fleet timeline, matching the `list_events` tool (was LLM-only).

### Changed
- The cron "Run now" button guards against a double-fire and confirms a shell task.

### Internal
- +15 tests (358 total) covering the delete teardown (secret scrub, migrated-bot
  skip, interrupted-delete retry), the env shape-blocklist, the sharedMemory
  502/ordering + combined-PATCH atomicity, health degraded combinations, and the
  cron run/enable failure paths — several were silent-regression gaps.

## [0.9.0] — 2026-08-21

### Added
- **Agent health check.** A **❤️ Health** view (per running agent) probes the
  agent's own OpenClaw gateway live and verdicts it *responding / degraded / not
  answering*: event-loop health, whether the Telegram channel is actually
  connected (with the last error and reconnect count), and any plugin errors.
  This is distinct from the tracked state — an agent can read "running" yet have
  quietly stopped responding. `GET /v1/agents/:id/health`.

## [0.8.0] — 2026-08-21

### Added
- **Per-agent usage.** A **📊 Usage** view on each running agent shows cumulative
  tokens **by model**, session count, and last-active — read from the agent's own
  OpenClaw session store (`GET /v1/agents/:id/usage`). Billing context is honest
  rather than a fabricated dollar figure: *included (&lt;subscription&gt;)* for a Max
  profile, *local — no API cost* for Ollama, and the model's list price for an
  API-key agent so you can judge. (Precise per-agent cost isn't derivable — the
  counter is combined input+output with no cumulative split, and subscription
  agents have no marginal cost.)

## [0.7.0] — 2026-08-21

### Added
- **Audit-log viewer.** The recent-activity card gains a **See all →** link that
  opens the full audit log: browse up to 200 events, **filter to one agent**, and
  see each event's recorded **detail** (which model, which member, the error
  reason) and exact time — not just the one-line summary the card shows.
  `GET /v1/events` gains an optional `?agentId=` filter, scoped to agents the
  caller can already see (no cross-owner probing).
- **`list_events` management-bot tool.** The Telegram bot can now read the fleet
  timeline (read tier, optional per-agent filter) — the tool the docs described
  but hadn't shipped.

## [0.6.0] — 2026-08-20

### Added
- **Per-agent secrets / environment variables.** Give an agent its own
  credentials — an API key a script needs — in **⚙ Edit → Environment
  variables**. Values are secrets: stored encrypted in the SecretStore, never
  returned by the API, write-only from the app (only names are shown), and
  injected into the runtime on the next rebuild. A reserved set
  (`ANTHROPIC_API_KEY`, `PATH`, `PYTHONPATH`, …) is refused so a variable can't
  shadow the agent's managed AI auth or its runtime paths — and the managed env
  is merged last, so it wins regardless. See `docs/agent-environment.md`.
  - *Not yet carried by export/migrate* — re-add variables after moving an agent.

### Fixed
- Deleting an agent now scrubs its **data-source deploy keys and env-var
  secrets** from the SecretStore, not just its bot token — a tombstone no longer
  leaves live credentials behind.

## [0.5.0] — 2026-08-20

### Added
- **Scheduled tasks in the app.** A new **⏰ Tasks** view on each running agent
  lists its OpenClaw cron jobs and lets you enable, disable, **run one now to
  test**, or delete — no shelling into the container. It's driven through the
  in-container `openclaw cron` CLI (never the store directly), and tasks live on
  the agent's durable volume, so they survive rebuilds like MEMORY.md. Adding a
  new task is still done by asking the agent in chat; declarative add/edit is the
  next step.

### Changed
- **`hatchabot folders` now manages every kind of data source, not just legacy
  read-only paths.** It lists folders *and* git repos in one view (matching the
  web UI) and gains subcommands — `add <path> [--rw]`, `add-repo <git-url> [--rw]`
  (which prints the deploy key), and `rm <name>` (works on both legacy folders
  and newer data sources). Previously the CLI read only the old shared-paths
  list, so an agent given a writable folder or a git repo in the web UI
  misreported *"reads no host folders."*

## [0.4.1] — 2026-08-20

### Added
- **Organize the fleet.** Sort agents into named groups and reorder them within
  a group (a dedicated 🏷 Group button plus ▲▼ controls), so a large fleet stays
  legible.
- **Shared memory is now an explained checkbox** in ⚙ Edit, replacing the bare
  "Make private / Make shared" card button. It spells out what shared vs private
  means, applies on new conversations, and — when the agent has other members —
  shows *why* it is locked instead of silently disappearing.

### Fixed
- **The memory-policy toggle can no longer desync.** AGENTS.md is rewritten
  first, and the stored flag is persisted only if that write succeeds; a failed
  write now reports an error and changes nothing, instead of leaving the database
  and the agent's own file permanently disagreeing (nothing reconciled them
  afterwards — rebuild never overwrites an existing AGENTS.md).
- **No silent double-mount.** A legacy shared folder that would land at the same
  `/data/<name>` as an existing data source is now refused, rather than letting
  Docker quietly keep only one of the two.
- **Reserved git names blocked.** A git data source whose repo name would collide
  with the agent's own runtime directories (`agents`, `config`, `sessions`, …) is
  rejected up front.
- **Agent ordering no longer ties.** New agents get a strictly-increasing order
  instead of a wall-clock stamp — two created in the same millisecond used to
  tie, which made "move up / down" a silent no-op. Moving an agent into another
  group now drops it at the end of that group rather than an arbitrary spot.

### Changed
- Buttons show a pressed state, so a tap is unmistakable.
- Clarified that a git data source's deploy key is identical whether read-only or
  read-write; write access is granted by ticking "Allow write access" when the
  key is registered on the host.
- **Docs:** corrected the management-bot tool names and removed a documented-but-
  nonexistent `events` tool; marked git data sources as shipped; documented the
  `HATCHABOT_TLS_CERT` / `HATCHABOT_TLS_KEY` and `HATCHABOT_MAX_AGENTS_PER_ACCOUNT`
  settings and the `src/mgmt/` management bot in the README; trimmed the
  duplicated broker documentation.

### Internal
- Removed dead code: `suggestBotUsername`, `isTerminal`, and the never-read `key`
  field across the channel interface and its three implementations.

## [0.4.0] — 2026-08-20

### Added
- **Data sources — one place to see what an agent can access.** A unified,
  per-agent list (Edit → Data) with a card summary (`reads 2 folders · 1 git
  repo`). Folders can now be **writable** (gated to the machine owner, warned),
  and **git repos** are first-class: adding one generates a repo-scoped deploy
  key (private half in the SecretStore, public half shown with a direct GitHub
  link), and the repo is cloned onto the agent's volume so it can read — or
  commit and push. See `docs/data-sources.md`.
- **Telegram management bot.** Control the fleet from Telegram: list/start/stop/
  rebuild agents and approve pairing requests, each change confirmed with a tap.
  Built on a deterministic broker (typed tool tiers, single-use confirm tokens,
  allowlist) with an optional LLM layer for natural-language control that gains
  no authority the broker doesn't already gate. Set up with `hatchabot mgmt-bot
  setup`; discoverable in ⚙ Settings → Access. See `docs/control-interfaces.md`
  and `docs/management-broker.md`.
- **Installable app (PWA).** The web UI installs to a phone home screen and runs
  standalone; an in-app "Install app" button appears in a secure context.
- **Light / dark theme** with a header toggle (defaults to light), and a wider
  content column so agent cards use the screen.

### Changed
- The "update available" card no longer over-claims an OpenClaw version bump when
  only the runtime image changed — it words itself from the two versions.

### Fixed
- `npm audit fix` for the `fast-uri` host-confusion advisory (transitive via
  fastify); `npm audit` now clean.

### Docs
- GCE single-VM deploy recipe (`docs/deploy-gce.md`); management bot + mobile app
  spec and broker design.

## [0.3.1] — 2026-08-18

### Added
- **Native TLS.** Set `HATCHABOT_TLS_CERT` and `HATCHABOT_TLS_KEY` (PEM file
  paths) to serve HTTPS directly — no reverse proxy required for a small
  single-host deployment. It's both-or-neither (a half-configured pair fails
  loudly rather than silently serving plaintext). A reverse proxy that
  terminates TLS in front stays a valid alternative; the app just no longer
  requires one.

### Changed
- Startup now warns when bound to a non-loopback address **without** TLS — the
  password and all traffic would otherwise cross the network in the clear.

## [0.3.0] — 2026-08-18

### Added
- **Python, git, and ssh in the runtime image.** Agents whose workspaces carry
  scripts can now run them (`python3 script.py`, as cron jobs do) and use git
  over SSH. The base image stays lean — it ships the interpreters and git, but
  **no** third-party Python packages.
- **Per-agent Python libraries on the volume.** An agent installs what it needs
  onto its own durable volume — `pip install --target /home/node/.openclaw/pylibs <pkg>`
  — and the entrypoint prepends that dir to `PYTHONPATH`. Heavy, app-specific
  stacks (e.g. pandas/numpy/yfinance for a market agent) stay out of the image
  every other agent shares, and survive rebuilds because the volume is durable.
  See `docs/agent-environment.md`.

### Notes
- Adopting a hand-built agent brings its **workspace**, but not the runtime
  environment it accreted on the host (Python libs, data directories, crons).
  `docs/agent-environment.md` documents how to reconstruct that: volume libs,
  read-only data mounts (agent folders), and git-clone-on-volume for versioned
  data the agent maintains (with a repo-scoped deploy key). Making this
  declarative and carried by `adopt` is planned follow-up.

## [0.2.1] — 2026-08-18

### Fixed
- **Adopt no longer lists the owner as a member of their own agent.** Adopting a
  hand-built OpenClaw agent seeds members from the source bot's `allowFrom`,
  which includes the owner's own Telegram id — and the owner seat already
  carries it via pair-once, so the owner ended up listed twice (owner + member).
  Seeding now skips any Telegram id already admitted (the owner seat included),
  and dedupes repeats within the seed list. Existing split rows can be repaired
  with `scripts/link-owner-telegram.ts`.

## [0.2.0] — 2026-08-18

### Added
- **Per-agent model selection.** One AI source can now drive different agents on
  different models. Each cloud agent may pin any model from its source's
  switchable list, or follow the source default — set in **Edit → Model** (the
  row appears only for cloud sources), applied on the next Rebuild. Use a cheap
  model for simple agents and a top model for the demanding ones without
  standing up a second source. Local sources still run their single resident
  model, so the picker is hidden for them. See `docs/ai-profiles.md`.

### Changed
- **AI-source dropdowns name the source by kind, not model.** The Edit and
  Create source pickers now read e.g. `My Claude — Claude` / `Local Qwen —
  Local` instead of repeating a model id, which collided with the new per-agent
  Model picker beside it.
- `hatchabot ai <agent>` (CLI) now reports the agent's *effective* model — its
  per-agent override when set — instead of the source's default.
- README documents per-agent model selection.

### Fixed
- A per-agent model pin can no longer reach the runtime after it goes stale.
  Editing a source's model list sweeps and clears any agent pin it no longer
  offers, and `effectiveModel` falls back to the source default for any pin not
  on the current menu — closing the "green build that dies on first use" gap.
- `PATCH /v1/agents/:id` validates a combined source-switch + model request
  before any write, so a request rejected for a bad model no longer leaves the
  agent half-switched to the new source.

## [0.1.0]

Initial baseline: create and manage OpenClaw agents on local or cloud hosts,
Telegram pairing and membership, AI sources (Anthropic / Google / local Ollama,
API key or on-machine subscription), source sharing across accounts, per-agent
read-only folder mounts, agent export/import and re-hosting, snapshots, and the
web app + CLI.
