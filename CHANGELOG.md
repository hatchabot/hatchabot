# Changelog

All notable changes to Hatchabot are recorded here. Dates are ISO (YYYY-MM-DD).

## [2.214.0] — 2027-01-01

### Upgrading

- **Do not look at this upgrade with `hatchabot upgrade --dry-run`: on v2.213.0 and older that upgrades.** From this release on it only says what it would do.
- No database steps and no new settings, and agents run on without a rebuild. A rollback to v2.213.0 needs nothing.
- For scripts: `hatchabot upgrade`, `channels` and `versions` refuse an option that belongs to another command, and do nothing. Before, it was dropped without a word.

### Added

- **`hatchabot upgrade --dry-run`** says which release the upgrade would go to, whether it would be refused, and whether the machine would follow another channel from then on. It changes nothing.
- **`hatchabot --version`** prints the release installed here; `hatchabot versions` also says in which folder.
- **`hatchabot channels` works on every install.** It shows where stable, beta and latest point, what this machine runs and which channel it follows; `hatchabot channels all` lists every published release with its date. `channels` and `versions` take `--json`.
- **The installer takes `--channel stable|beta|latest` or `--version vX.Y.Z`**, and refuses an option it does not know before it does anything. A channel or version as its first word, and `HATCHABOT_CHANNEL`, work as before. The installer at hatchabot.com has this once stable names this release.

### Fixed

- **`hatchabot upgrade --dry-run` upgraded**, and `hatchabot upgrade --version vX.Y.Z` went to the newest release of the machine's channel instead of the one named. The second is refused now: the version goes without an option, as in `hatchabot upgrade vX.Y.Z`.

## [2.213.0] — 2026-12-30

### Upgrading

- **With sign-in off, Hatchabot answers only under a name of this machine.** If yours has sign-in off, sits behind a proxy with a login of its own and is opened at a domain of your own, put that address in `HATCHABOT_PUBLIC_URL` **before** you upgrade: every page there answers 403 without it. Addresses, names with no dot, home and Tailscale names and the machine's own name go on working, and with sign-in on nothing changes.
- **The nightly backup runs at 04:05, no longer 03:30.** The upgrade moves a timer that still has 03:30; an hour you chose yourself stays. A runner has to be awake at 04:05 for its agents to be in the backup.
- Three database steps (163 to 165) add columns, and there is one new table. They are additive, so a rollback to v2.212.0 runs on the database as it is.
- No new settings, and agents run on without a rebuild. A tab left open asks you to **Reload**.
- A repo you stopped sharing before this upgrade still comes back when a backup from before then is restored. One you stop sharing from now on does not.

### Added

- **Find a conversation.** **🔎 Find** on the home screen looks for words in what was said to every agent, for when you remember the subject but not the agent. It reads stopped, sleeping and archived agents too, without waking them, and shows the likeliest agent first with the lines that match. No AI is asked, and nothing is kept.
- The Hatchabot agent can do it as well: ask *"Remind me which agent I was talking to about real estate"*. It tries other words for the subject too. The lines it finds go to the AI it runs on.
- **An agent on a machine that is gone for good can be deleted**, and the machine then removed: Delete says what stays there and goes on once you confirm the machine by name. On the command line it is `hatchabot delete <agent> --machine-gone "<machine>"`.

### Changed

- **"Tell me on Telegram when it runs" works for a one-time reminder too.** Ticked on one, it never told you.
- **A shared folder that is not there is left out of the agent's build, and said**, on its Data tab, in Alerts and to the agent. Before, Docker made an empty folder in its place and every check called it fine. Once the folder is back, the next Rebuild shares it again. Start, or a message to a sleeping agent, rebuilds one whose folder has gone.
- **A Download copy, and a move to another Hatchabot, carry the agent's key files**, less its chat bots' tokens, and name what they leave out.
- After a restore from a copy or a move, the app names the Google accounts the agent came with. One you have connected there is attached again after a move, or when the copy holds the same sign-in; the others wait for you to attach them.
- After **Use for links**, sign-in links to the new address work at once, and those to the old one until the restart.

### Fixed

Security and public access:

- **A web page opened on the machine Hatchabot runs on could act as its owner while sign-in was off**, or make the first account before you did.
- One visitor sending very many requests no longer shuts everyone out of the public address.
- Files opened from an agent's console can no longer fill the machine's memory: one agent's may take 256 MB at a time.
- **Restoring a backup no longer gives an agent back a repo you stopped sharing**, or its deploy key.
- A password that was just reset signs its person in, also after ten wrong guesses. A sign-in field that is not text is a wrong answer, not a server error.
- A Funnel forward to another machine is no longer taken for Hatchabot's own, **Use this address for links** takes an address with a port, and a start that has to ask Tailscale first waits up to 20 seconds for it.

Agents, Apps and repos:

- A shared repo that takes long to download is on the agent whole, or its card says it is not. It could say "synced" over an empty folder.
- After a backup is restored, an App shows the release that came back with it, and Hatchabot says so when one you had stopped runs again. An App you stop and run again keeps its settings.
- A Google account attached or disconnected while a build was ending reaches the agent.
- A move to another Hatchabot is no longer refused because the agent is at work.
- After **A copy to run elsewhere**, Detach and Change bot leave the bot to that copy instead of giving it to your next agent.
- The first agent on a machine that did not have the runtime image yet is set up for the OpenClaw that image has. It used to fail.

## [2.212.0] — 2026-12-28

### Upgrading

- **"No send" on a Google account now holds. Look through those accounts' Sent folders.** Since v1.0.0 the box was ticked by default and the app said the agent could not send mail, but the switch was never put in place, so an agent with such an account could send. After the upgrade it is put in place by itself: in a running agent within a few minutes, in a stopped or sleeping one seconds after its next start. The agent's Data tab says so until it is. An agent that sent from such an account on purpose stops: allow sending for that account there. It is a switch in the agent's mail tool, not a Google permission: calendar invitations and share notices are not stopped by it.
- One database step (162) adds a column. It is additive, so a rollback to v2.211.1 runs on the database as it is; the switches put in place stay in the agents, and an account attached while rolled back is not held until the upgrade back.
- No new settings are needed. Agents run on without a rebuild, but an agent's own scripts find the Python libraries it installed only from its next rebuild on. **An agent built before the household's time zone was set now says "rebuild recommended"**, as its scheduled tasks still run on the old clock; with automatic rebuilds on, it is rebuilt in the quiet hours. A tab left open asks you to **Reload**, and the Hatchabot agent restarts once.
- **The quiet hours of automatic rebuilds are in the household's time zone** (`HATCHABOT_TIMEZONE`), no longer the machine's. If you set `HATCHABOT_REBUILD_QUIET_HOURS` to the machine's hours to get round that, write the household's hours again.
- **If your backups folder is reached through a link**, the first complete backup after the upgrade removes at once every set older than the keep days that had piled up there. Each agent's newest copy stays, and so do your own files. To keep more, raise `HATCHABOT_BACKUP_KEEP_DAYS` or move those sets away first.
- An agent on Discord or Slack that was archived by an older release comes back with nobody linked, and people who were approved outside Hatchabot have to ask again.
- **If your home folder is reached through a link** (`/home` on another disk, say), a folder of keys such as `~/.ssh`, or the whole home folder, could be given to an agent. It is refused now, so such an agent's next rebuild stops until the folder is taken off it on its Data tab. If an agent had your keys, make new ones.
- **Turn on public access** is refused while another program is served at the same Tailscale port, and neither it nor **Turn on HTTPS** takes an address another program has. An old entry of Hatchabot's own, from before one of its ports was changed, looks the same; the refusal gives the command for it.
- If a stray file blocks your upgrades of a git install today, move it out by hand once: this upgrade is still run by the old script. `hatchabot doctor` names the file.
- An agent's AGENTS.md over 512 KB is no longer kept up to date with Hatchabot's sections. The agent's timeline says so once.
- For scripts: `hatchabot health` exits 1 for an agent that does not answer; `retry` and `unarchive` wait with `--wait`, and exit 1 when the agent failed or waits for you; `hatchabot data` is `folders` again; the command line shows times by this machine's clock, not in UTC. `uninstall.sh` stops with exit 1 when it cannot reach the user's own systemd (from cron or `su -`), and with exit 2 under `sudo` on another user's install. Setup stops when the database holds credentials and there is no key; `HATCHABOT_SETUP_NEW_KEY=1` goes on without them. `HATCHABOT_MGMT_ANTHROPIC_KEY`, which nothing read since v2.0.0, is out of the list of settings.

### Added

- **Not answering.** An agent whose container runs but which has stopped answering no longer says Ready: its tile says "Not answering since …", Alerts says what to do, and `hatchabot list` and the Hatchabot agent say it too. It goes by itself once the agent answers.
- **Docker not running.** While Docker on a machine does not answer, every tile there says so, and one alert says to start it. Nothing offers a rebuild meanwhile.
- **Connect again** beside each Google account under Settings → Connections asks Google for the services that account has. When an account comes back with fewer than it had, the page names the ones it lost.
- The app and `hatchabot env` say when OpenClaw keeps a saved variable (`DATABASE_URL`, `REDIS_URL` and others) from the commands an agent runs.
- `hatchabot doctor` warns when the agents' Docker network lets agents reach each other, and says how to have it made again.
- Settings → Messaging → Telegram lists a pool bot left by a deleted agent, with **Delete**.

### Changed

- **A page left open no longer undoes what was changed on another page.** Saving a file on the Personality tab, or "About you", is refused when it changed since you opened it (an agent writes to its own MEMORY.md); what you typed stays, with **Open the newer one** or **Save over it**. Budgets, setup values, setup fields and skills send only what you changed, and an App's **Roll back** does what its button says or nothing.
- **Leaving an agent's settings with something unsaved asks first** and names the tabs. Selecting text and letting go outside the panel no longer closes them.
- **An invitation or reset link opened where someone is signed in** says whom it is for and asks whether to sign out and use it.
- **A Google account connected again reaches the agents that use it by itself**: a running agent at once, a busy one within about ten minutes, a stopped one at its next start.
- **An agent may be called what no other agent of yours is, in any alphabet** or in emoji only. Cloning, making a child, importing and accepting a share now refuse a name one of your agents already has, as creating does.
- Saving a text that no longer uses one of its setup fields names the field and how to keep it, and **Push to children** does not go out when it would replace a child's own value with the master's.
- An agent's **Restore…** offers every night that was kept, not only the newest 14.
- When Tailscale refuses Funnel, the page, `hatchabot reach on` and the log say why.
- The Hatchabot agent's cards name the task, snapshot or member they are about, say when they restart an agent, and change nothing when an agent's instructions changed while the card waited. It is told when an answer it reads is not whole.
- Messages, docs and the playbook name the tabs and buttons the app has now; a playbook entry lists the old names. **Merge + Push to children** says which child it left out, and why.

### Fixed

Keeping Hatchabot answering:

- **An agent could stop Hatchabot answering everyone** with text it writes: in its console, the home screen's Recent lines, its log, its health check, its AGENTS.md, or an impossible time in its session list. Each is now read at once or held to a size.
- With the disk full, people with family accounts or Google sign-in can still sign in and free some room, an image build that fills the disk no longer takes Hatchabot down, and on a Mac the service goes on and can be stopped.
- A backup folder on a NAS or an external disk that is slow to answer no longer stops every page, and neither do many agents on several AI sources. With the internet down, the home screen opens at once.

Agents, rebuilds and moves:

- **Rebuild** works on an agent whose gateway keeps quitting, or whose container is paused or dead. One that fails that way is stopped, and one whose gateway is away for a moment as the rebuild ends is waited for.
- After a power cut, a move that had just ended is no longer undone, which could delete the only copy of the agent. Undoing a move never deletes a copy it cannot replace.
- **An agent's databases are whole in a backup taken while it writes.** Before, a copy could be damaged in a set that said it was complete. The restore drill checks the databases too.
- A shared Telegram bot that stays behind after a move or a copy goes back to the household's bots instead of being thrown away. A spare bot that is dead is not given to an agent.
- "Runs here again" works when the bot went with the agent. An agent's own copy brought back here keeps its web chat people, and an OpenClaw agent whose list holds ids as numbers can be brought in. Bringing in an agent offers only folders that can be shared.
- A default image pinned by its digest can run agents, and a runner with this machine's image is no longer "behind" for ever.
- An agent with very many conversations keeps its red dot, and is still rebuilt by itself.
- Copies of the OpenClaw console from images that are gone (about 60 MB each) are removed.
- A clone of an agent with a long name gets a name that fits, and leaves out a hard link. A MEMORY.md that is a pipe no longer holds up a rebuild.

People and messages:

- After an Unarchive or a change of bot, only the people the app lists are answered, on Telegram, Discord and Slack. A Telegram agent's groups follow who is let in with no Rebuild.
- A daily task still arrives after the agent's bot has changed. A restore no longer shuts out a person who was removed and let back in.
- The chat history of an agent that is stopped, asleep or archived can be read again. In it, and in what Recover context gives an agent, a line typed in a chat can no longer read as the agent's own.
- An App install no longer takes "no send" off a Google account.

Usage, times and Alerts:

- A conversation OpenClaw writes again counts once, and shows once: tokens and cost no longer double, so a budget no longer stops an agent at about half. An agent that came from a copy counts from when it came.
- A budget judges an agent's day by the source the agent ran on, and Usage's spend chart no longer shows a deleted agent's $0.00 as "All agents".
- The Hatchabot agent's morning check, chat histories, restore drills and next runs show the household's day and hour, and `HATCHABOT_TIMEZONE` works in any capitals.
- An agent cleared from Alerts is back there when it needs a rebuild again, or when its repo stops syncing again.

Setup, upgrades and the doctor:

- **The doctor no longer advises `docker system prune` when the disk fills up**: it removed the containers of stopped and sleeping agents.
- With the secret key missing and the database still there, the doctor, the service and setup name the backup set that has the key and print the command that puts it back, instead of saying how to make a new one, which loses every stored token and sign-in.
- `uninstall.sh` never says Hatchabot is gone when it could not stop it. An upgrade that is stopped twice still puts the old release back whole. A `.DS_Store` or an editor's `~` copy no longer blocks an upgrade.
- The doctor reaches an install whose certificate a local authority signed, and names a Mac's own logs and commands.
- A local model server added without `/v1` answers its agents, from each agent's next build. Practice waits for a slow runtime instead of calling it unsupported.

The web app and reports:

- A group's name is no longer cut off while you type it, one failed read no longer empties the Planned group, the Files tab opens the home folder when its last folder is gone, and a change card whose Confirm failed can still be confirmed or cancelled.
- A report holds the newest lines of an agent's log and Docker's own reason. It masks a key written after "API key:" and a Telegram bot's token inside its web address.

### For developers

- A live test counts for a release only on the OpenClaw that release ships, or a newer one; `due` and `gate` say which. A runner test that left only Install image out is a pass.
- The privacy check knows bots whose token was pasted into an agent, and finds a name with an accent in a file's name. The public history up to v2.211.1 is accepted as it is (docs/releasing.md, "Retained history").
- A candidate gate that is stopped leaves no agent behind and exits 130, 143 or 129. A promote that went on past a waiting release says so in its commit.

## [2.211.1] — 2026-12-27

### Upgrading

- The agents' browser image is built again on each machine, on Debian's current base and with the Chromium Debian has today (a minute or two, the next time a browser starts), and running browsers are replaced with it. No new settings or database steps, and agents need no rebuild.

### Fixed

- **An agent could stop Hatchabot answering everyone while its console was open.** A malformed `Content-Type` header of about 60 characters from the agent's gateway kept the server busy for seconds or longer, and every person, agent and console waited. No OpenClaw gateway sends such a header by itself; something in the agent's container would have to write it. Any header is now read at once.

### For developers

- A nightly job in the dev repo changes operators in the rules and reports the changes no test notices (`scripts/nightly-mutants.mjs`); on Sundays it runs every public-access mutant. It gates nothing.
- The workflows use `actions/setup-node` 7.2.0 and `docker/login-action` 4.8.0.

## [2.211.0] — 2026-12-24

### Upgrading

- Six database steps (156 to 161) add columns and a trigger, for practice runs' long-prompt and one-hour cache parts and the machine each derived image was built on. All are additive, so a rollback to v2.210.0 runs on the database as it is. Practice runs recorded while rolled back are priced at the base rate, and a derived image record the older release changed names no machine after the upgrade back (here it is judged as before; on a runner an image of its name counts only as a copy).
- No new settings, and agents need no rebuild. A tab left open asks you to **Reload**. **If `HATCHABOT_IMAGE` names the default image by its digest**, Install image no longer copies it to a runner and says why: the runner pulls it from its registry when an agent there is made, or by hand with `docker pull`.
- **An imported, moved or restored agent comes back without its folders of this machine.** An import (Import, `hatchabot restore`, `hatchabot import`), a move in from another Hatchabot and a backup restored where it was made no longer mount any folder the copy names. The agent's Data tab lists those this machine has and may share, under "Its copy asked for these folders of this machine", with **Add read-only** (and **Add writable** where the copy asked to write); add them, then Rebuild. A move whose folders the other server lacks now goes ahead and names them. Folders not added yet travel with the next Download or move in a list v2.210.0 and older do not read, so there they are neither listed nor mounted.
- **A Download, or a move to another Hatchabot, checks the agent's OpenClaw settings file first.** Either is refused, before the agent stops, unless the file its gateway reads is the one Hatchabot set and is on the agent's volume. The message names the fix: most often **Rebuild**, then try again; for an image that sets its own `OPENCLAW_CONFIG_PATH`, take that out of the image.
- **Configured agents set up before this release share their saved instructions only after a look.** A Download, `hatchabot export` or `share`, and Send leave out the SOUL.md or AGENTS.md that setup saved, and say so, until the agent's owner looks at them on the Personality tab and confirms them (see Added). The same goes for an agent accepted from a share sent before the upgrade. Your own Clone, Derive and push to children still carry them. An original with no record from setup (set up on v2.203.0 or earlier) or edited since setup is now named as left out, with why.
- **The `hatchabot` command trusts only its install's certificate at the install's own https address.** A request to its loopback or `HATCHABOT_BIND` address, in any spelling (`localhost.` and names under `localhost` included), passes only the certificate `HATCHABOT_TLS_CERT` names, whatever `NODE_TLS_REJECT_UNAUTHORIZED` says. When that certificate cannot be used, or the CLI's user cannot read it or `.env`, the command sends nothing and names the file: run it as the install's user, or let that user read them. `hatchabot doctor` says the same.
- **On an install from a git checkout, `latest` is the release GitHub has published as latest**, not the highest tag, so a tag whose public CI failed is never installed; the channel timer asks GitHub only when `git fetch` brought a newer tag. A checkout of a private repository cannot follow `latest` (GitHub is asked without a token): follow `stable` or name a version. A refused `hatchabot upgrade latest` leaves the channel as it was.
- **Consoles of agents on ssh runners need OpenSSH 6.7 or later on the machine Hatchabot runs on** (not on the runner). An older client is named as too old, rather than the runner as not answering; `ssh -V` gives the version.
- **`uninstall.sh --purge` refuses in more cases before anything is stopped** (exit 2, nothing changed): when the data folder is a link it would remove whole (it prints the `HATCHABOT_DB=` line to put in `.env`), when `.env` cannot be read or followed, when both default databases (or, with `--backups`, both default backup folders) are there and `.env` names neither, and, with no `.env`, when anything is left in the data folder. A delete that fails is now said and ends the purge with exit 1.
- **An agent whose AGENTS.md or TOOLS.md is a link no longer has Hatchabot's sections written into it.** The sync leaves anything but a plain file of the agent's own as it is, instead of turning it into a plain copy, and says so once on the agent's timeline. To get the sections again, upload a file of that name with replace in its Files tab's **Workspace**, then Rebuild.
- Costs and budgets can step up after the upgrade: Haiku 5.5 calls with long prompts and writes to the one-hour cache are priced at their own rates (see Changed), and the first reading prices Haiku 5.5's last 30 days again from the transcripts.

### Added

- **An Alert when an agent's instruction files near what OpenClaw reads of them.** OpenClaw puts at most 20,000 characters of each instruction file (AGENTS.md, SOUL.md, MEMORY.md and the others; 4,000 of USER.md from 2026.9.7) and 60,000 of all of them in every turn, and cuts the rest. An agent's Alerts, and once its trail, now say when a file reaches 85% of its limit, or all of them 85% of the total (or of the limits its `openclaw.json` sets). A finding stays until the file is under 80%, and a Clear holds while nothing gets worse. Hatchabot only reads the sizes; it never changes the files.
- **Saved instructions on the Personality tab.** For an agent whose setup saved its original SOUL.md and AGENTS.md, **Look at them** shows each as plain text with what a Download or Send makes of it (at the public address it asks for your second factor again), and **Confirm** marks one as the agent's own instructions, so it is shared again. Confirm refuses when the text changed after you looked. Only the agent's owner can do this; the management chat cannot.
- **Runner setup warnings.** **Add** and **Check** in Settings → Hosts say when the ssh block in `~/.ssh/config`, or the PATH line in `~/.bashrc`, that a release before v2.171.0 wrote is in the wrong place, and what to move by hand. The runner's row shows it, and the pasted setup prints a note; nothing rewrites your files.

### Changed

- **Hatchabot no longer reads or writes an agent's core files through a link.** The Files editor does not open a SOUL.md, AGENTS.md or other core file that is a link, a hard link or a folder, and says how to put a file of its own in its place (an upload of that name with replace). Snapshots leave such a file out and say so in their label, and a restore replaces the link with the snapshot's file. **Apply values** and a push to children refuse a linked file with what to do, changing nothing.
- **A restore or a move waits for the agent's rebuild.** While a rebuild is queued or running (one kept queued across a restart included), a backup restore, a snapshot restore, a move to another machine and a move to another Hatchabot are refused with "A rebuild of this agent is not over yet", and nothing is stopped; before, the rebuild's change could be lost.
- **Runtime images name the machine an image was built on.** Derived images and `hatchabot image list` say "built on <runner>", an import onto a runner asks "Build this image on <runner>?", and a runner's image copied here shows as a copy and can be deleted. An import or move onto another machine builds a copy there and leaves the record as it was. A Rebuild here of an image first built on a runner changes the record only when it succeeds; a failed one says "Nothing changed: the image is as it was."
- **Install image sends a runner exactly the image checked here.** It reads this machine's default once, by its id, copies only that image (never the repository's other tags) and checks the copy on the runner before naming it, so a Promote here during the copy changes nothing. A refusal for agents already on 2026.8 or newer names each agent under the machine it is on.
- **A machine's budget at its limit names the agent behind most of it.** When the whole machine's budget is reached, its message, the Hatchabot agent's tile and Usage → Recommended name any agent with more than half of the month's spend, with its account when it is another's, and offer **Set it to warn**, or raising the budget. Warn stays until you set it back: set it to pause (or to cheaper model) again on the 1st.
- **Haiku 5.5's long-prompt rate and the one-hour cache are priced.** A Haiku 5.5 call whose prompt, cached input included, is over 100,000 tokens is priced at the long-prompt rate for the whole call, wherever a cost is shown. Cache writes that an agent's transcripts say went to the one-hour cache (OpenClaw 2026.9.8) cost twice the input price instead of 1.25 times, practice runs included. **Settings → AI sources → Model prices** shows both. A practice run's rows for one model are booked as one call, never priced above what the rows cost alone.
- **Public access leaves another program's Tailscale Funnel entries alone.** Off, a failed On and a start remove a Funnel forward only when it is Hatchabot's own; another program's stays, and Settings → Reach it from anywhere, `hatchabot reach status` and `hatchabot doctor` name it with the command to remove it by hand. Hatchabot's own forward that now reaches another program is still removed, and the security record says so. **Turn on public access** refuses before it changes anything when something already listens on the public port.
- **`tailscale serve` beside another program.** With `HATCHABOT_BIND` set to an address on your network, a serve entry that does not reach Hatchabot's own listener is another program's: Hatchabot no longer moves it at a start or from the setup guide, and never shows its address as Hatchabot's (the QR code and invite links included). The setup guide and `hatchabot doctor` give the command that serves Hatchabot beside it on port 8444, which public access never touches. Only another program's entry at the tailnet address itself (443, `/`) stops **Turn on HTTPS**.
- **Hatchabot closes its tailnet address while Tailscale Funnel publishes it.** When Off, a failed On or a look at Reach finds a Funnel forward to the listener for `tailscale serve` that it cannot remove, that address answers every request with a page saying it is closed until the forward is gone; the message gives the command that removes it. Hatchabot's own port is never closed. `hatchabot doctor` gives the main listener and the serve listener a line each.
- **The invite page joins as the account it names.** A web-chat invite opened where another account is signed in, short of its second factor, offers **Sign in with another account**, which signs that session out first. At the public address, a Google sign-in on an invite page asks for that account's own second factor before the invitation is used, so the same link works once it is given.

### Fixed

- A new agent made from an App (**New agent → run an app from a repo**, or `hatchabot app create`) installs the commit the dialog read, even when the branch moves on before the agent is ready or Hatchabot restarts, so its SOUL.md and its code are one release; **Try again** repeats that commit, and **Update** follows the branch from there.
- An agent's **Test web search** (its Advanced tab) reads OpenClaw's own DuckDuckGo diagnostic: it says when DuckDuckGo turned the machine away, as Settings does, calls a refused search refused rather than a bad key, and adds Hatchabot's own recent check from this machine.
- **Report a problem** masks more before a report goes public: a credential whose value is a path or has spaces, sits under a YAML key or follows `--password` or `--token`; Docker mount and volume sources; network shares, file addresses in any case, and escaped or JSON-encoded paths; the later lines of a path setting; short Hugging Face tokens; and both parts of a name written "SURNAME, GIVEN" in a name field. An error message after a file name is kept. The newest of these rules run as a draft is shown, linked or saved to a file, so they cover drafts made before the upgrade too.
- Opening a report's draft whose text has a long run of dots or commas no longer takes a second or more.
- New backup codes or a new recovery code made as Settings closed, or as the session ended, are shown to their person once they are signed in here again, only the newest set of each kind, and the next request for codes no longer stays busy; if another account is signed in by then, a notice says where to make new ones. After **Turn on family accounts**, a recovery code that arrives once Settings has closed is shown when the new account signs in.
- `uninstall.sh --purge` keeps the database key until the database is gone in every layout of links and moved files (a `.env` linked to `~/.config/hatchabot/env`, a key in the data folder with the database on another disk, hard links, a name in another case on a Mac), never removes the file a database link leads to or backups it was not told to remove, and stops if the key or its way changes while it runs. Once Docker stops answering it keeps the runtime images and the network. A refusal after stopping lists only the units that were running, each with its start command, and every command it prints pastes safely.
- The upgrade's runtime image step asks the Docker the service uses (`DOCKER_HOST`, `DOCKER_CONTEXT` and `DOCKER_TLS` from `.env`) and, when it does not answer, says so instead of that the image could not be fetched; each Docker call has a time limit. Setup, `scripts/with-docker.sh`, `uninstall.sh`, `hatchabot upgrade-image` and the rename migration read `DOCKER_TLS` with the other Docker settings, as the service does.
- Importing a copy of an agent pinned to an image that is being built or deleted waits up to a minute for it, instead of refusing after the whole upload, and checks the image again before pinning it; a base image build takes the same turn.
- Install image, and a base build of an OpenClaw older than 2026.8 made the default, no longer go ahead when the OpenClaw version of an agent that would run it cannot be read: Install is refused, and the build is kept under its tag but not made the default, each naming the agent and what to do. An agent with no container and no volume does not hold them up.
- Building a base image no longer removes the image it just built when OpenClaw prints a line before its version, and `EXTRA_PACKAGES` names on several lines are each checked (a name ending in `-` on any line is refused) and built as one list.
- The Hatchabot agent's cards for trying a candidate image, or ending the trial, say whether the agent rebuilds now (running) or takes the image at its next start (stopped or asleep), and are not offered for a failed, provisioning or rebuilding agent.
- An agent's usage pass no longer waits a minute and gives up when something other than a regular file sits where it reads: the rest is read and the last complete figures are kept. A reading with impossible figures (a count below zero, a part larger than its whole) is refused whole and logged as `usage.sample_refused`, so token charts no longer dip below zero.
- The console of an agent on an ssh runner no longer opens another program now and then: ssh forwards through a private socket, Hatchabot holds the port it hands out for the tunnel's life, and each ssh ends with Hatchabot's service, whatever the ssh config says about shared connections.
- Stopping or upgrading Hatchabot right after an Unarchive, a Start or a Rebuild no longer cuts off what follows: an unarchived agent's setup runs at the next start instead of failing with "Setup was interrupted — tap Retry", and the stop waits for the work after a start within its ten seconds. Consoles being opened, and a backup or drill that ran out of time, no longer hold the stop to its deadline.
- Choosing another agent in the settings header and answering **Discard changes** checks that agent again: one moved, archived or deleted while the question was open is not opened, your edit stays, and a line under the header says why.
- A folder, FIFO or socket an agent puts at a core file's name no longer stops Restore, Finish or Revert, or every snapshot: the safety copy leaves it out and names it, a folder is moved aside under a dated name (never deleted), and the restore goes ahead.
- Adopting an agent whose AGENTS.md and CLAUDE.md are two names of one file, as a Mac keeps them, gives each a file of its own, so Hatchabot's sections of AGENTS.md are kept up to date.
- On an install without Tailscale (reached through Caddy or another proxy), `hatchabot reach off` finishes and the next start goes ahead; before, every start could be refused with "Cannot verify held-Off startup". Where Tailscale is there but its command is not found or does not answer, they say where Hatchabot looked.
- With `HATCHABOT_BIND=::`, or an IPv4-mapped address, turning public access off removes Hatchabot's own Funnel forward to `127.0.0.1` instead of answering 409.
- The management agents' door no longer restarts Hatchabot when the database is busy while it checks a key: only that connection is refused, and it dials again. A manager built before v2.88.0 keeps its AI after the machine's clock is set back, and may be asked to try again for a moment after a start (`ops.peer_unread` in the log); rebuilding such a manager avoids both.

## [2.210.0] — 2026-12-22

### Upgrading

- No database steps and no new settings: a rollback to v2.209.0 runs on the database as it is.
- **`uninstall.sh --purge` keeps `.env` unless it removed the database itself.** The key file goes only once purge has removed the database it identified at the start. When it found no database, when the database was a link to a file elsewhere (only the link is removed), or when anything about the database changed during the purge, `.env` stays and purge says where and why. Delete it yourself once you are sure nothing needs that key.
- **`uninstall.sh --purge` refuses while `HATCHABOT_ENV_FILE` is set** in the shell, and removes nothing: that setting is for tests. `unset HATCHABOT_ENV_FILE` and run it again.
- A new agent reached only through web chat is no longer told, in its instructions, that it is reachable over Telegram. Existing agents' files are unchanged.

### Changed

- **The App dialog asks Hatchabot which agents already use the connection you picked** before **Install anyway?**, instead of judging from the page alone. It says at once which agents are attached, then which of them really share that app's settings. At the public address, picking an account asks for no second factor; the install still asks.
- **An agent's card says when its next automatic rebuild is due**: the first quiet hours after its image reaches the age limit. A stopped agent shows none.
- **Security warns when an agent with a wide audience can consult other agents**, whose answers its audience may then see.
- The **Shared** switch on an AI source says that you see how much the other accounts use it.
- **Purge checks the database before every step it cannot undo**: before stopping the services, before removing the units, the CLI and the Docker resources, and before deleting local files. A refusal before the services stop changes nothing; one after says what was stopped and how to start it again.
- **Startup runs at most six agent recoveries at once**, whichever path they come from: the work owed to running agents, agents marked to start, a restart handed back, a snapshot restore that finishes meanwhile, and a manager's waiting app install.
- **The management chat checks a proposed scheduled task with the same rules as the app** before it shows the card. The card shows the interval as it is installed (0.26 minutes reads "every 16s"), and the chat now takes intervals up to 30 days, as the app does.
- **`hatchabot download` writes the copy as it arrives** and replaces an earlier copy only with a complete one. Sent to a pipe or to standard output, the bytes go once the copy is complete, and messages go to standard error. `hatchabot restore` and `hatchabot import` read the file once, so the question about the image and every retry use the same bytes, and a named pipe works.

### Fixed

- Saving a file in an agent's workspace is reported only once the file holds what was saved; a save whose file was changed, cut short or never renamed into place says it failed.
- Restoring a snapshot, or finishing or reverting an interrupted restore, names a saved file field whose key a current environment or data-source field now uses, before anything is written. A change to the agent's fields waits for a restore under way.
- Staging a copy for pairing, inspection or export says the temporary disk is out of space or quota, instead of that the data cannot be read.
- A manager whose owner's Start was cut off by a restart gets that Start's hand-off before its tools refresh restarts it.
- An embedded start that fails lets go of its stop-signal listeners, so a retry in the same process does not add more.
- A console connection whose compression setting quotes an escaped window size is accepted when the gateway's choice is within it.
- A scheduled task with both a cron expression and an interval, or an interval out of range, is refused in the management chat before a card is shown; a proposal with an empty time zone uses the default zone.
- Purge falls back to the other reading of the database path only when the service's path is confirmed absent inside a folder it could reach.
- `hatchabot doctor`'s repair for a missing pinned image uses the install's own Docker settings, restores the exact image named, and checks it before saying it worked. An image that is there after all is left as it is. Hatchabot's default image is fetched as setup fetches it, at the OpenClaw version this release pins (not npm's newest), and a version tag as that version alone, even when an agent is pinned to it; other images are pulled.
- The installer's dry run on a folder holding an unpacked bundle previews finishing that release, after the same check of which folder the service belongs to; an unreadable release tag is reported first.
- `hatchabot folders` removes a shared folder by its path on this machine.
- On a Mac, saving the sign-in mode or the public address updates the line the service loads (an `export` line too) and keeps a commented example. The start's tidy leaves the settings file as it is when a value uses shell expansion or a line is not one plain assignment, and reads Windows line endings and backslash escapes as the service does.
- Stopping an agent for the night whose stop reply is lost keeps it asleep once the stop is confirmed, and the bedtime mark never passes a message that arrived after bedtime.
- An image import and a Delete of the same tag take turns. A recipe build interrupted after its temporary tag was made shows in **Runtime images** as interrupted and can be deleted.
- Re-pointing an adopted workspace names a folder it cannot read and carries on with the rest.
- Bot-name sync refuses an unknown chat kind. A Slack room listing cut short by its page limit or a missing scope keeps the saved rooms and says so.
- The room left for new agents is counted one way everywhere: admission, the Security report, the New agent dialog and the live tests' preflight.
- A release is marked latest on GitHub only among published releases, and the public CI is asked again just before it is published.
- The live tests that gate a release record a pass for the runner scenarios only when both phases ran and passed, and stop when git cannot compare the release history. Promoting refuses when the live-test checker is missing or has been changed.
- The README's manual restore works with both backup layouts.

## [2.209.0] — 2026-12-21

### Upgrading

- Six database steps (150 to 155) add columns and two triggers. All are additive, so a rollback to v2.208.0 still runs on the database. A SQL dump from v2.208.0 restores on this release.
- **A first-message window that is open when you upgrade closes**: an invitation still waiting for the person's first message, or your own first-contact window on a new bot. You are told which, and **Sharing → Members → Let them in again** opens it again.
- **Discord aliases copied with Add known before this release** do not record which account supplied them. To take such an alias's access away, unlink Discord from the account that **received** it; unlinking the account it came from leaves it in place.
- A chat approval cut short before this release left no record, so it is not taken back automatically. Removing the person in **Sharing → Members** still takes their access away.
- After a rollback to v2.208.0, the older release does not finish chat-access cleanup this release left outstanding; upgrading again finishes it at each agent's next start, and leaves alone a seat the older release opened again meanwhile.
- After a rollback to v2.208.0, sign-in names that match no account and were locked out by this release are open again.
- **Rebuilding an agent whose OpenClaw hook settings come from an included file** leaves those settings as they are and says, in the rebuild's notes, what to set for the chat checkpoint on `/new` and `/reset`.

### Changed

- **Moving an agent, downloading its full copy or moving it to another Hatchabot waits for its chat access to settle.** While a member's access to that agent is still being added or taken back (an approval cut short, a Discord unlink in progress), these are refused with a message to try again shortly. Such a change during a move between your own machines rolls the move back.
- **A runtime image is built or deleted one thing at a time.** Deleting an image while it is being built, and deriving or rebuilding an image while it is being deleted, are refused; try again once the other has finished.
- **Sharing an agent leaves out a file reached through a link** to anything outside what is shared. Send, Share, Derive, Clone and the CLI name each file left out and why.

### Fixed

- `hatchabot image derive` and `hatchabot image rebuild` print all of a long build's output instead of stopping after 20,000 characters. They say how much they missed if they fell behind, keep following across a service restart within `--timeout`, and exit with their own build's outcome.
- A chat approval cut short by a restart is taken back at the next start (from the agent's credentials, pairing list, direct messages and rooms) unless the seat it was for was saved. A cleanup that could not reach the agent is tried again at its next start or wake, a stopped agent included.
- A Discord unlink finishes only once no agent is still granting that Discord user, and an approval, a join or Add known that would let them back in meanwhile is refused.
- A join that was delayed while the person was invited again no longer takes the newer invitation's seat. After a join that failed, the same account can join with a new code: the failed seat is removed, and web chat it had on its own stays.
- A first-message join that fails after the page said it worked is tried again while the request is still valid. Otherwise you are told, and the agent's door is put back as it was.
- Checking a bot's status no longer closes an invitation's first-message window or cancels an approval or Add known in progress. Replacing the bot does.
- The guests switch refuses a value that is not on or off, and changes nothing.
- A burst of identity sign-ins is counted before the provider's keys are fetched, so it is limited as other sign-ins are.
- A sign-in name that matches no account stays locked across a restart, as an account's does, for up to 5,000 names.
- Asking for a recovery link no longer replaces or shortens one the machine's owner made.
- Activity masks an operation's outcome that an older release wrote after a rollback.
- A pairing window that was open when you upgraded from an older release stays open.
- A restore that meets a Telegram outage says to try again, instead of calling the copy bad.
- Snapshot history gives the size of files with non-ASCII text in bytes.
- A configured agent whose live `SOUL.md` grew too large can be shared again: the copy carries its setup version and says the live edit was left out.
- After taking over an OpenClaw setup, the restart command shown for its gateway quotes the service's name. Two takeovers at once restart the gateway one after the other.
- Re-pointing adopted tasks that keeps failing stops after a day, and your timeline names the tasks that did not come. Adopting again no longer duplicates a task that names a chat app the agent does not have. The re-point writes a linked file at its real place, keeps hard links together without risking their contents, and names any file it skipped.
- A change saved on a stopped agent whose rebuild is queued says whether the rebuild starts it now, at its next start, or only if its budget allows, on the agent's page and in Runtime images.
- Two overlapping sleeps of one agent no longer mix up where it had read Telegram to, so a message sent meanwhile wakes it.
- A Delete during a recipe image's build no longer removes the image the build is checking.
- An agent with a Brave key that was stopped and started but never rebuilt is reported when it lacks the Brave plugin. A search check that could not run neither raises nor clears that finding, and a gateway that reports Brave loaded clears it.
- The live tests that gate a release count a check as passed only when it ran: a copy test without its large copy, an import that never finishes and an OpenClaw version they cannot compare no longer pass.

## [2.208.0] — 2026-12-20

### Upgrading

- **Rebuild your agents when convenient** (none is forced): a rebuild gives an agent the new container limits and the chat checkpoint on `/new` and `/reset` described below. A tab left open asks you to **Reload**.
- **The chat checkpoint** (OpenClaw 2026.9.7 or newer) saves up to 15 recent messages to the agent's workspace memory when a conversation is reset or rolls over, and memory search finds them, even with session search turned off. To keep an agent from saving them, set `hooks.internal.entries.session-memory.enabled` to `false` in its OpenClaw config **before** you rebuild it; a rebuild keeps that choice. Notes already saved stay on the volume after a rollback.
- **New setting `HATCHABOT_AGENT_CPUS`:** the CPUs each agent may use. By default half the CPUs of the machine whose Docker runs the agent; `0` means no limit.
- **`HATCHABOT_MAX_AGENTS_PER_ACCOUNT` now defaults to 10** and never counts the machine's owner. A member already over 10 keeps their agents; only creating more is refused. Set `0` for no cap. If you set it to limit your own agents, it no longer does: use `HATCHABOT_MAX_AGENTS_TOTAL` for that.
- **Runtime images:** an image built with this release drops all Linux capabilities from its agents (its `ping` works without one). Agents on an older image keep only the one `ping` needs until their image is rebuilt.
- **Upgrades put the service's start command in place.** When the installed service runs an older Hatchabot launcher, the upgrade replaces only that line of the unit (or launchd plist) and reloads it; your own settings in the file stay. When it cannot, it says why and the upgrade goes on as before. A deploy driven by an older `deploy-release.sh`, as the first deploy of this release is, skips this. If `hatchabot doctor` reports an older launcher afterwards, run `./scripts/upgrade-step.sh && systemctl --user restart hatchabot` from the install folder when the agents are idle.
- **A Download copy larger than the old limit** (about 192 MiB compressed) is written in a new format that only this release and later import, so v2.207.0 cannot import it after a rollback. Copies within the old limit keep the old format. Importing a copy is limited by `HATCHABOT_FILE_MAX_MB` (512 MB by default): raise it to cover the whole file before importing a larger one.
- Five database steps (145 to 149) add columns. All are additive, so a rollback to v2.207.0 still runs on the database.
- Hatchabot refuses a database that a newer release changed with a step it cannot run, even when the database's version number matches its own. A database changed only by additive steps still opens, as before.
- Notes for scheduled tasks you already follow keep going where they went (Telegram, else Discord). To get a task's notes on Slack, choose **Tell me on Slack** on that task. After a rollback to v2.207.0, a task set to Slack sends its notes to Telegram.
- A named invitation remembers its chat app (Telegram for invitations made before this release). If the person writes from another app, the invitation keeps waiting and the knock asks you.
- A chat account that an owner confirmed for someone's seat stays with that agent. Joining another agent, setting up their own Hatchabot agent, and recovery use only accounts the person linked themselves or holds on agents they own, so they may be asked to pair once more.
- The manual volume restore in the README changed. It extracts into a fresh volume first and keeps a rollback volume until you remove it.
- **Runtime images → Promote** no longer installs anything on runners. It makes the image the default on a runner only when that runner already holds the same image for its platform, and lists the others as behind.
- **Try again** on a waiting App in a page opened before the upgrade asks you to reload the row.

### Changed

- **`/new` and `/reset` keep a checkpoint.** On OpenClaw 2026.9.7 or newer, an agent saves the last 15 messages of a conversation to its memory when you reset it or it rolls over, with no model call, and a bare `/new` reads today's and yesterday's notes back. An agent gets it at its next rebuild; a hook setting you made yourself is left as it is.
- **The App row tells you when an App's instructions change.** After an **Update** or **Roll back** that changes what the agent should be told, the row says so and shows the new text to copy into the agent's instructions; nothing is written to the agent for you. **Update** on the release you already have shows the current text too.
- **Agents run with fewer privileges and a CPU share.** A rebuilt agent's container drops Linux capabilities and may use half the machine's CPUs by default (`HATCHABOT_AGENT_CPUS`). The disk is watched by the daily volume measurement, as before.
- **Upgrades fix the service's start command themselves**, as described under Upgrading, and `hatchabot doctor` says when the installed service needs it.

### Fixed

- **Settings → Backups** and `hatchabot doctor` show a dated backup set even when its registry is missing, and say that the registry is missing. Restoring one agent offers a set that holds only its volume archive.
- The restore drill picks its set from the run record, skips incomplete sets, runs after today's backup, and Settings says what it covers.
- A database restored from a SQL dump that lost its version number is checked against the schema it claims before Hatchabot repairs the number. A dump with a gap in its steps, from a newer release, or with a missing table or column is refused, with what to do.
- When an agent's volume goes missing, the nightly backup keeps its newest archive. Holding a failed agent keeps the reason it failed and puts it back when released.
- A snapshot taken without setup values stays readable by an older release after a rollback, and keeps its file fields.
- When you invited someone by name, the home card, Overview and the Telegram panel show the handle you invited and confirm exactly that invitation, on Telegram, Slack and Discord. When two invitations wait for the same handle, neither is offered: let the person in as someone new.
- Waiting proposals reach you on Slack when it is your only chat with the Hatchabot agent, and try your next chat app when one refuses. A spending alert that cannot be delivered is logged once and retried.
- Checking a Discord bot token survives Discord being busy or sending an unreadable answer, without using up the allowance for refused tokens.
- **Stop** cancels an App install that is still waiting, and a waiting replacement can be discarded while the installed App keeps running. The App row asks for **Update** when settings Hatchabot fills, such as the agent's bot, have changed. **Update** after a failed first install sends you back to **Install** with its source and settings.
- **Runtime images → Promote** checks the image's platform and OpenClaw version on each runner and says which runners are current, behind or unconfirmed. `hatchabot image tags` lists each runner.
- Usage shows prices for Haiku 5.5, Mythos 5.1 and Mythos 5.2. Haiku 5.5 is estimated at its base rate, so a call with more than 100,000 prompt tokens costs more than shown.
- **Report a problem** masks more forms of credentials in a draft (curl's user option, Docker's auths, credential defaults, escaped keys) and keeps diagnostic settings readable. The Hatchabot agent matches a reported problem to the release that fixed that exact case.
- **Download copy** works for agents of any size: it streams from a file instead of holding the agent in memory, so the refusal near 192 MiB is gone. A copy cut short, a full disk or a client that leaves cleans up after itself, and an import over the limit names `HATCHABOT_FILE_MAX_MB`.
- A release becomes public only after the public repository's own checks pass on its commit.

## [2.207.0] — 2026-12-19

### Upgrading

- Agents need no rebuild, and there are no new settings or database steps. A tab left open asks you to **Reload**.
- An upgrade or rollback now keeps a release only once that release is the one answering on Hatchabot’s port. If an older copy still holds the port, the upgrade rolls back and says it could not confirm the version. Find the process holding the port before you try again.
- On a Mac, `hatchabot doctor` and `hatchabot accounts create` read `.env` as the service’s shell does, `export` lines included. A line they cannot read exactly stops them with the setting and line number. Write one plain assignment per line.

### Fixed

- When someone you invited by name writes to the bot, the home card asks whether it is them and offers **Yes, it’s …**. It never offers that for someone who already has a seat or is you. The name is hidden in screenshot mode and cleared when you sign out.
- Saving your profile in **Settings → You** twice in a row keeps what the server stored. An older answer no longer marks the wrong text as saved.
- Switching agents clears the **Setup log** until the new agent’s events arrive. **Resources** shows only the newest reading.
- `hatchabot accounts create` builds the claim link from the service’s own address and scheme when `HATCHABOT_PUBLIC_URL` is not set, and says when the link opens only on this machine.
- `hatchabot doctor` names the runtime image your install actually uses when that image is missing.
- A dry run of the installer (`HATCHABOT_DRY_RUN=1`) changes nothing: it reports what setup needs without installing or starting Docker or changing groups.
- If a rollback cannot put the previous dependencies back, it keeps its repair record and says what failed. The next upgrade puts them back first.
- A purge (`uninstall.sh --purge`) deletes the database key only once the database is confirmed gone. When it cannot remove the database, or the database was reached through a link, it keeps `.env`, says what remains and ends with an error.
- Saving the Tailscale link or switching to family accounts writes to the settings file the service started with.

## [2.206.0] — 2026-12-16

### Upgrading

- The new database steps are additive. v2.205.0 can open the upgraded database. If you go back as far as v2.204.0, check Activity on both machines and settle any unfinished move in **Alerts** first.
- If your account took over agents from the shared household login, an agent’s home card or **Overview** may say its gateway key predates the change of owner. Choose **Rebuild** in Overview to replace the key. The notice clears once Hatchabot verifies the running gateway is using the new key. Then reopen the console from the agent’s page.
- If Hatchabot crashed while turning public access off and its Off mark survived, access stays off after restart. To open it again, use the private address and choose **Turn on public access** in **Settings → Reach it from anywhere**. Hatchabot checks the safeguards before opening. Reach and `hatchabot doctor` explain why access is off.
- Agents need no rebuild for this upgrade. One optional setting is new in `.env`: `HATCHABOT_MOVE_UPLOAD_KIB_PER_SECOND` (see **Fixed**). A tab left open asks you to **Reload**.
- **Download** now asks which copy you want. **A copy to keep** is the default. It restores with web chat only. Archive or Delete can return the original agent’s bots for reuse here unless an earlier copy still has a claim on them. Choose **A copy to run elsewhere** to take an eligible Telegram bot with you, and keep the source stopped while that copy runs. The CLI makes a copy to keep by default too. Add `--run-elsewhere` for the other choice. For a web-only backup, download a fresh copy after upgrading the source machine.

### Security

- Hatchabot masks private web chat identities in operation results and their log entries, console settings and health messages. It also checks the contents, filenames and redirects of console downloads. A partial text download that Hatchabot cannot check safely is refused. Binary downloads still support resuming.
- Closing the last sheet, dialog or console waiting for **Confirm it is you** dismisses the prompt, cancels any passkey request and clears an unused backup code. Switching to another agent or chat also ends the old one’s request.
- A new portable copy leaves out bot credentials and settings for channels the copy leaves behind. Download names the channels it left out.
- Each destination account has a limit on unused move offers and on new move receipts and cancellations. Repeated move checks drop the oldest unused offers. Records the destination needs to confirm a move or its cancellation remain available.

### Changed

- Click the version at the foot of the home screen or choose **What’s new** in the account menu to read the three most recent releases. Each opens with its upgrade notes. The **New** mark clears across tabs once you’ve read the running version’s notes in that browser.

### Fixed

- A move across machines now allows five minutes plus time for the upload. If the destination stops answering, Hatchabot checks whether the agent arrived. While the answer is uncertain, the source stays stopped and **Alerts** offers the next choices. If the source disk was full, Hatchabot retries saving the outcome. For a slow link, lower `HATCHABOT_MOVE_UPLOAD_KIB_PER_SECOND` on the source from its default of 256 and restart Hatchabot before the next move.
- If a runner disconnects, Hatchabot restarts or a budget pause interrupts a rebuild, Activity tells you when the rebuild hook may already have run. Check the files the hook changes before asking for another rebuild. Hatchabot skips an attempt whose result is unknown. If the container was stopped before the hook could start, the next Start retries it.
- When a failed agent’s runtime has disappeared and its volume is missing, the nightly backup names the missing volume and marks the set incomplete. It keeps the newest available copy of that volume while older backups expire as usual. Look for the volume on the agent’s machine or restore the newest copy that contains it.

## [2.205.0] — 2026-12-15

### Upgrading

- **Roll back to v2.204.0 only when no agent is moving between machines.** Every database change since v2.204.0 is additive, so that release can open the upgraded database. Before rolling back either machine, check the moving agent’s Activity for a finished move and the destination’s Activity for an unfinished import. Resolve any move still waiting in Alerts first. If you roll back during a move, v2.204.0 can accept a late restore for a move you already cancelled, leaving two copies running. Upgrade both machines to get the new move checks at both ends.
- Agents need no rebuild for this upgrade, and no setting in `.env` is new or renamed. A tab left open asks you to **Reload**. Reopen any open console to pick up its display changes.
- If the home screen says that access tokens from the shared-password account have ended, sign in to the CLI with `hatchabot login`. Replace any affected script’s token in **Settings → Security → Access tokens**.
- If an older rebuild hook printed a credential, remove it from the hook’s output and rotate the credential. Old logs and saved copies can still hold earlier values. If an interrupted setup left a staging folder, remove it once that setup has stopped. If someone may have seen a private web chat identity, stop the affected agent and follow the [console recovery instructions](docs/troubleshooting/console-and-web-chat.md#console-membership-sync-exposes-owner-and-guest-identities-in-process-arguments).

### Security

- When you switch from a shared password to the first account, Hatchabot lets work already under way finish before it transfers the agents. If it is still busy, ownership stays where it was and you can try again. Browser setup works with the service running. For `hatchabot accounts create --host-owner`, the CLI gives the steps to stop the service, create the account and start it again.
- The handover ends the shared password’s personal CLI tokens. Existing chats keep working. In **Settings → You**, confirm a carried-over Telegram or Discord account before it can receive password reset links or security alerts.
- When you switch accounts in a browser, a late reply from the previous account can no longer fill the new account’s agent list, finish a send or show its recovery code. One-time codes wait for the account that requested them. A signed-out console bookmark takes you through sign-in and back to the console.
- Private details in replies about a busy agent go only to its current owner, including when ownership changes while Start, a restore or a settings change is waiting. A class belonging to another account stays private when someone assigns or deletes a class.
- Hatchabot masks private web chat identities in presence updates, connection refusals, the runtime logs it shows, Activity and collected diagnostics. Display names stay readable. Removing a member’s web chat access takes effect even when a grant was still finishing.
- Rebuild, setup and browser-approval diagnostics mask agent credentials and private chat identities before picking a line to show. Setup streams its private settings straight into the temporary container on both local machines and runners. Interrupting it leaves no new setup script on the host.
- A moved-away agent no longer offers to show its bot token. Only the machine’s owner can include a shared house bot when copying or moving an agent.

### Changed

- The agents' browser image is built again on each machine with the Chromium Debian has today (a minute or two, the next time a browser starts), and running browsers are replaced with it.
- **Bulk actions → Detach chat app** disconnects Telegram, Discord, Slack or all three from selected agents. The result beside each agent says which apps detached, which are still connected and whether the bot was saved as a spare. Detaching Telegram also expires that agent’s outstanding invitations, including web chat invitations.
- **Alerts** now tells an owner when a running agent’s search, plugins, memory, chat connections or added tools differ from its settings. Hatchabot checks after builds and starts, at service startup and once a day. A confirmed difference names the affected feature and offers **Rebuild**. The check uses no model turn.
- After an interrupted move, the source restarts on its own only when the destination confirms it refused that move for that account. If the answer is uncertain, the source stays stopped. Use **Ask again** in Alerts once the destination is reachable. If you find the agent running there, choose **It is running on …** and keep that copy.

### Fixed

- A tracked rebuild gives its hook the full five minutes. If Hatchabot can confirm the hook never started, it can retry. If recovery finds an attempt with an unknown result, it skips the repeat and records the interruption in Activity. Check what the hook did before requesting another rebuild.
- After a restart interrupts a rebuild, Hatchabot checks that the replacement container belongs to that rebuild and respects a later Stop or settings change.
- An agent whose budget you lower while it is starting or rebuilding stays stopped if the new budget calls for a pause.
- Before a restore or rebuild writes to an agent’s volume, Hatchabot checks that the previous writer has stopped. If a runner drops out, reconnect it and retry. A hold names the container and Docker to check when another container can still write there.
- Moves and imports compare the OpenClaw release that wrote the agent’s data with the image that will read it, and refuse a known downgrade. Setup and upgrade also keep a newer installed runtime image when the default is older.
- A repeated move request follows the import already in progress. A refused restore leaves other accounts’ moves alone, and Hatchabot retries recording the outcome if the destination disk was full.
- If an older release lost the draft for a copy you accepted, Activity now names the copy and its sender and tells you to ask them to share it again.
- Changing an AI source, applying a model or rebuilding checks that the image the agent will use can run its model before stopping the agent or saving the change. If the image changes in the meantime, Hatchabot checks again.
- Saving a source, syncing models or applying a default keeps model-list edits made in another window. Saving just the list also keeps a default someone changed while your window was open.
- If an agent’s removal from a class could not be saved, Hatchabot retries it. Class edits, deletion and affected moves wait, so the class cannot overwrite the model or limits the owner chose.
- A waiting app install keeps its own settings and runs when the agent’s gateway answers, including after a wake, restore or move. If the gateway takes more than two minutes, or a direct install failed, the agent’s page offers **Try again**.
- Changing or parking a chat bot saves its token with its place in the spare list. A competing Telegram setup or change keeps the winning connection intact. If an older release lost a pasted token, paste it again after upgrading.
- An archived agent keeps its Discord bot or Slack app for Restore when another copy may still answer on it. Hatchabot returns a stranded Telegram bot to the pool at startup when it can confirm the agent was never copied. After **Rebuild here, empty**, Archive and Delete remind you to stop the old container before reusing its bot.
- An agent’s settings keep their drafts while the agent list refreshes. Switching agents or closing a panel keeps a late schedule edit, invitation or sent copy from acting on the next agent.
- Tabs and **Close** still respond when the agent list refreshes between pressing and releasing the button.
- On a narrow phone screen, the image picker, chat rooms, backup buttons and long notifications wrap within the screen.
- **Recover context** and **Dismiss** act on the conversation reset you saw. If a newer reset arrives while the panel is open, its offer stays available.
- Simultaneous decisions on a memory proposal or management card keep the first completed decision. Filing a card again reports when another request already handled it. A model-change verdict stays with the change it reviewed.
- Saving **Extra credentials** from two windows respects the name and count limits and reports a conflict.
- A gateway credential made entirely of digits keeps its exact value. If initial setup previously failed for that reason, choose **Retry**. For an existing affected agent, choose **Rebuild**.
- Saving settings in the app, or starting Hatchabot while you edit its settings file by hand, preserves the lines you changed.
- Leaving `HATCHABOT_IMAGE` or `HATCHABOT_PREFIX` empty selects its default.
- The new-agent page shows the same agent limit Hatchabot uses when you create one.
- `hatchabot doctor` recognises a request to turn off public access that the running service still needs to save, and gives the steps to finish it.
- The Hatchabot management agent refreshes its tools once the management service is ready and the agent is idle, including after a restart interrupted its start.
- More maintenance commands use the Docker recorded for the install, including `scripts/with-docker.sh`. Linking or uninstalling the CLI recognises this install’s own launchers and preserves other commands with the same name.

### For developers

- Feature stores share the database connection, startup checks its dependencies before recovery, and Docker providers send commands through one client. The dependency lock also updates `semver` to 7.8.6.
- The browser checks exercise sign-in, a settings edit and reload against an isolated server. The wider click-through can replay a shuffled order. Script and CLI tests use private tool paths.

## [2.204.0] — 2026-12-10

### Upgrading
- **No older release starts on a database this one has opened.** This release changes the database in a way older releases cannot read. Once this release has started, an older one refuses the database ("This database was written by a newer Hatchabot"). So a rollback after that, the upgrade's own or one by hand, leaves Hatchabot down until this release, or a newer one, is installed again: a rollback puts back the code, never the database. To go back on purpose, use the copy this release's first start saves beside the database before it changes anything, `hatchabot.sqlite.from-<release>.<time>`: stop Hatchabot, put the copy in the database's place and install the release you were on (docs/troubleshooting/install-and-upgrade-2.md, "Going back past an upgrade that changed the database's form"). What was written after that start is not in the copy. The first start takes longer by the copy's time. Without room for the copy, it changes nothing, says how much room it needs, and the upgrade puts the release before back.
- **On a machine with more than one Docker** (Docker Engine and Docker Desktop on Linux; Docker Desktop, Colima, OrbStack or Rancher Desktop on a Mac): from this release Hatchabot writes down the docker context it runs on and stays there across restarts (see Changed). Its first start takes the context that is current then. So before you upgrade, make the Docker your agents are on the current context (`docker context ls` stars it), or set `DOCKER_CONTEXT=<that context>` in `.env`. If you upgraded with another context current, the agents whose volumes are not there are held, with words that say so, instead of offered a Retry: set `DOCKER_CONTEXT=<the context that has them>` in `.env` (`default` for Docker Engine on Linux) and restart Hatchabot (`./scripts/restart.sh`). That start writes it down, so the line can come out of `.env` later. `hatchabot doctor` names the agents whose volumes it cannot find. With one Docker, nothing changes.
- **The service's start command, to stop it cleanly.** The service now runs under Node with the install's own tsx loader instead of the `tsx` command. A stop or an upgrade's restart then reaches it even while it is busy, and it shuts down in order instead of being killed (exit 143). An upgrade keeps the installed unit as it was, which runs as before. For the new command: on Linux, read the unit's PATH (`systemctl --user show hatchabot --property=Environment`) and run `PATH="<that PATH>" ./scripts/install-service.sh` from the install folder; on a Mac, run `./scripts/setup-host.sh` again (docs/troubleshooting/install-and-upgrade-3.md, "The service exits 143 on stop or upgrade").
- **The full console has a new address.** After the upgrade, close every Hatchabot tab and installed app window, then open the console from the home screen; a bookmark to an old console page needs updating. Hatchabot may ask you to close its other tabs first. A guest's pinned conversations in web chat need pinning again, once in each browser.
- A tab left open across the upgrade shows "Hatchabot was just upgraded. Reload to finish.": press Reload. Agents need no rebuild, and no setting in `.env` is new or renamed.

### Security
- The full console's page and files come from a checked copy of the agent's own runtime image. When the copy cannot be checked, the console says "Hatchabot cannot show this console"; when the agent's settings cannot be read in time, "Hatchabot could not read the console settings" (docs/troubleshooting/console-and-web-chat.md).
- After a restart that cut short turning public access on or off (Settings → Reach it from anywhere), Hatchabot waits until the switch is undone before it answers, and public access stays closed until then.
- Until Docker has answered at start, making the first account asks for the setup code, and with sign-in off Hatchabot waits for Docker before it serves anything. It asks Docker again until it answers. A machine that should not wait says what it is in `.env`: `HATCHABOT_DOCKER_ROOTLESS=0` and `HATCHABOT_DOCKER_DESKTOP=0` (or `1` for the one it is).
- Hatchabot keeps to the Docker it chose at start: opening Docker Desktop, or switching the docker CLI's context, while it runs no longer moves its agents to another Docker.
- An agent's Extra credential whose value has a line break is refused under a few reserved names (the refusal says which). Put the value on one line, or give it another name, then rebuild. An import takes the agent in without such a variable and names it; a build leaves out one an older release stored, and the agent's activity says so. A one-line value is the agent's alone under any name, as before.
- A parked bot is no longer yours because you hold its token. Parking a Telegram bot, or connecting a Discord bot or Slack app by its token, that someone else parked (the house's or another person's) is refused with "That bot is already parked.", unless the machine's owner asks. A park and a connect of the same Discord bot or Slack app at the same moment no longer lose the spare or leave it parked twice.
- Another account can no longer find out which Telegram bots the others keep: taking out or re-checking someone else's spare is answered as for a bot nobody parked. Which agent last wore a shared bot is told only to whoever may see that agent (its owner and its members) and to the machine's owner. Re-check on a free shared Telegram bot tells its name, which may still be the last agent's, only to the machine's owner. The spare Discord bots and Slack apps lists show anyone else a shared bot by its id, and the servers (Slack: channels) it was put in by their ids.
- Every answer about an agent is built from the fields its caller may see. A member sees a folder from this machine by its last part only, no Discord server or Slack workspace names, and the agent's description only as its template wrote it, with no setup answer in it ("Shared agent" otherwise). Only the owner sees the agent's machine and the choices of a held operation. A template shared with another account carries no setup answer, folder path or repository address.
- Turning off `HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR` (or `HATCHABOT_PUBLIC_INVITED_ONLY`) also clears its spelling from before the rename, so it stays off after a restart.

### Changed
- **Hatchabot keeps to one Docker, and holds an agent whose data is on another.** On a machine with more than one Docker, Hatchabot used to follow whichever docker context was current. Open Docker Desktop on Linux, and the next restart, the nightly backup, `hatchabot doctor` or an image build could land on a Docker that has none of the agents. The agents then said "runtime missing — tap Retry", and a Retry started each one again on an empty volume under its name, which the nightly backup then kept as its newest copy. Now the service writes down the context it runs on beside its database and keeps it across restarts, upgrades and reboots, and the nightly backup, the doctor, `hatchabot upgrade-image`, the upgrade's image step and `uninstall.sh` use the same one. When that Docker has none of this machine's agents, each says "Held: Hatchabot's Docker (the docker context "…") has none of this machine's agents…". When only some agents' volumes are missing, each of those says "Held: its volume is not on Hatchabot's Docker (…), so a Retry here would start it empty". While an agent is held, Retry, Start, Rebuild and wake wait, nothing is made under its name, and the nightly backup keeps the older sets. What to do: set `DOCKER_CONTEXT=<the context that has them>` in `.env` and restart Hatchabot; the holds go by themselves once the volumes are there. When only one agent's volume is on the other Docker, copy it over with Hatchabot stopped, as the playbook says. When an agent's data is gone on purpose, "Rebuild here, empty…" on its page (asked first) sets it up again with a new, empty volume; restore its newest backup after that to bring it back. `uninstall.sh --purge` refuses while the Docker it asks has none of this machine's agents (`--purge-anyway` goes on). See the two "Held:" entries in docs/troubleshooting/docker-disk-and-memory.md.
- Stopping or restarting Hatchabot lets work under way finish first. New requests are refused; requests already taken and work it tracks (an image copy, a usage pass) get up to ten seconds; the database closes last.
- Starting with `HATCHABOT_AUTH=accounts` on a database that a Google sign-in set up is refused, with how to go back, and Turn on family accounts refuses that switch before it changes anything. Before, the Google owner's agents ran on with nobody able to see, stop or delete them.
- Removing an account removes, in the same step, what was only that person's: their Report a problem drafts, preferences, dismissed tips, management proposals, usage trend, model-change and token notes, agent classes and to-dos. What another account or the machine needs stays.

### Fixed
- Public access: an Off that was cut short (a read-only settings folder, a full disk) is held until it finishes. Each start and each look at Settings → Reach it from anywhere tries the cleanup again, keeps public access closed and refuses On, and `hatchabot doctor` says Off has not finished. Off says it is done only once the setting is cleared and read back and Funnel is checked off; until then Settings says what is left and offers Retry cleanup. A switch note Hatchabot cannot read keeps public access off, and Settings says what to run.
- Removing a leftover public forward (at a start, a look at the status, or by `hatchabot doctor`) no longer turns off another service published with Funnel on the same HTTPS port.
- Budgets: after a crash during a budget pause, the agent stays stopped and the pause is recorded, until its owner or the month ends the pause; no automatic start, wake or rebuild brings it up meanwhile. A Start you press on a paused agent holds across a restart, so the next budget pass no longer stops it again. A model you choose by hand ends the budget's cheaper-model switch, so a raise or the 1st no longer puts an older model back over your choice. Changing only a budget's amount keeps its action.
- AI sources: an edit, a delete, Apply or a bulk switch made at the same moment from two windows, or cut off by a restart, no longer leaves an agent on a source that is gone, an unused key behind, or a pin, sharing or menu change from a save that failed. Moving a source up one place moves it past one neighbour.
- Members: one person's Telegram can no longer be let in on two people's agents at once. A let-in whose write fails (a full disk) is taken back. "Already uses another of your agents — add without an invite" lists a person only while their seat there is active. A web chat invite used while its seat was being turned off no longer reports success without giving the chat.
- The inbox: an Accept cut off by a restart or a failure leaves nothing behind. The share comes back to the inbox once, or its setup goes on after the restart, and Try again on its import works even when the runner chosen at Accept is gone. A share sent while its recipient signs in reaches them, an inbox page and its badge agree, and a Dismiss that another action beat says so.
- Scheduled tasks: a task added quiet because no one could be posted to yet, whose add timed out but landed, is now found and pointed at its owner once they can be reached. A "Tell me" ticked on a new task while the quick pass was reading is no longer lost.
- On rootful Linux, the first management agent made on a running install has its tools and AI at once, and a manager on an install that started before Docker answered gets them once Docker does, instead of after a restart.
- Try again on an app install with nothing waiting says "Nothing is waiting to install in it any more: it went in, or was stopped or replaced." instead of asking for a repo, and an install's own answer is no longer replaced by a database error.
- An agent's consults keep working after Hatchabot stopped while its peers were changing: a new call token replaces the old one in one step.
- Editing a Report a problem draft keeps a sent mark made meanwhile, and one deleted meanwhile answers Not found instead of an error.
- On a Mac, a new-agent budget with an action (`50 pause`) is kept after a restart. Saving a machine setting no longer changes a line inside another setting's value of several lines.
- Choosing a model while an agent is stopped keeps an apostrophe in its ID.

### For developers
- Internals reworked with no change to what Hatchabot does: feature stores on the one database connection, one test world, settings read through the typed catalogue, a tested start and stop, and no import cycles, each held by a ratchet. `scripts/land.sh` merges only the commit that passed every expected job, and `scripts/release.sh` refuses a CI state it cannot confirm for the exact commit.

## [2.203.0] — 2026-12-06

### Upgrading
- A tab left open across the upgrade shows "Hatchabot was just upgraded. Reload to finish.": press Reload. Agents need no rebuild, and nothing changes in the database or in `.env`.

### Security
- A request's body is read only as far as its route takes: a megabyte, unless the route takes a file (saving a file in Files, importing or restoring an agent, and the console's uploads, all behind sign-in). Before, the server read a body of up to hundreds of megabytes before the route could refuse it, also from someone not signed in at the private address.
- At the public address, five changes ask for the second factor again, as signing in there does: deleting an agent, sending an agent to someone here, pushing a master's definition, giving an agent a Google connection, and letting a person in (an invitation, adding someone already here, web chat for a member). Nothing changes while public access is off.

### Changed
- A question whose yes takes something away says what on its button, in red: Delete, Remove, Revoke, Disconnect, Sign out and the like, instead of OK. Cancel, Esc and Enter work as before.

### Fixed
- Who owns the machine has one answer everywhere. An owner account made with `hatchabot accounts create --host-owner` on a machine whose owner signs in with Google could manage the people here while every machine setting refused it; it now has both. With accounts, the first account is the machine's owner even when the machine's record still names the stand-in owner it replaced.
- Pushing a master's definition to an agent that is not yours answers "Not found", as every other change to it does, instead of saying to start the master.
- After Send a new invitation in Settings → People, the person's row says "invitation not accepted yet" at once. It could go on saying "invitation expired" while the browser was slow to copy the link, or never answered.

### For developers
- `test/fixtures/route-callers.txt` says who may call each route (its owner, a member, the machine's owner, any account), and `test/otherAccountSweep.test.ts` asks every route as another account, as a member and as the owner and holds each to its line; `test/fixtures/public-route-classes.txt` gives each route's class at the public address. A new route fails both until it has its lines.
- `src/store/machineOwner.ts` is the one answer to who owns the machine (`Store.machineOwners`, `isMachineOwner`, `ownsHost`); `test/machineOwner.test.ts` asks it in each sign-in mode.
- A test that sends console requests opens its own gateway on a free port, never one in the range the machine's agents use.

## [2.202.0] — 2026-12-05

### Upgrading
- A tab left open across the upgrade shows "Hatchabot was just upgraded. Reload to finish.": press Reload. Agents need no rebuild, and nothing changes in the database or in `.env`.

### Security
- The slashes at the end of a runner's address, and of a console page's prefix, are trimmed in one pass, and a local model's tag is read without a pattern. A long run of slashes inside an address (or of colons in a model's name) cost the server the square of their count to read. Only the machine's owner can add a runner or a local model server.

### Added
- **A copy of the database before a release changes its form.** When a release changes the database in a way the release before it cannot read, its first start saves a copy beside the database before it changes anything: `hatchabot.sqlite.from-<release>.<time>`, readable by its user only, with the newest three kept. The log says where it is. To go back to the older release, put that copy in the database's place and install that release (docs/troubleshooting/install-and-upgrade-2.md, "Going back past an upgrade that changed the database's form"); before, the only way back was a backup set. Without room for the copy in the database's folder, the start changes nothing and says how much room it needs, and an upgrade puts the release before back. `hatchabot upgrade`, the channel timer and `scripts/deploy-release.sh` wait for a start that is busy with the copy, for up to 30 minutes. `uninstall --purge` removes the copies with the database. No release so far changes the database this way, so nothing is copied on this upgrade.

### Changed
- Every question the app asks is in its own dialog, not the browser's box. 2.201.0 moved Settings' yes-or-no questions; this release moves the rest on every screen, and the questions that ask for a line of text (a name, a number, an @handle) too. The words are the same; Cancel or Esc says no, OK or Enter says yes. A double-click on a button that asks keeps its question open, and the text field neither capitalises nor corrects what is typed.
- The troubleshooting playbook is a folder: `docs/troubleshooting.md` is its index, a line for each area, and the entries are in the area files of `docs/troubleshooting/`. Where Hatchabot points at an entry it names the file: the "This may be a known problem" list of Report a problem, the Hatchabot agent's known-problem check, the git host key refusal and the refusal of two installs that share one data folder. Known problems that match equally well are listed newest fix first; the order of the file decided before. The architecture map is split the same way (`docs/architecture-map/`), and `CHANGELOG.md` keeps 2.150.0 onward, with the older versions in `docs/changelog/`.

### Fixed
- A new recovery code made in Settings → You no longer shows the words of an earlier code above it, such as "You are back in".
- The toast that says how a move, an import or a restore ended comes once. It could come twice when several operations were followed at once or the list was drawn again while the page was reading them.
- Settings → Advanced → Runtime images no longer says "Building an image…" after the base build has finished. An older read of the build that answered last put the line back.

### For developers
- The server's structure was reworked with no change to what it does. Docker is started only in `src/providers/` (a runner's image install, a derived image's build and the image probe moved there), and a provider's optional parts are ten named capabilities it has whole or not. `registerRoutes` writes nothing to the store: the sign-in's, the AI sources', the management cards', the classes', the images' and the transfers' changes are operations of their services, and the routes check and answer. What is under way (one run at a time, a read shared by those who ask meanwhile, a count of requests out) goes through the helpers of `src/util/queues.ts` (`underWay`, `rounds`, `cachedReads`, a coalescer), with eight pieces left by hand, each named with its reason. Ceilings in the tests hold each of these.
- The web app's Settings tabs, AI sources, classes, Bulk actions and the agent sheet's state each have their own script in `web/app/`. Every script opens with `/* offers: … */`, the names other scripts may use, and `check:web` fails a use of a name that is not offered, or of an element by a bare id. Late answers are turned away by `latest()` everywhere, busy buttons are kept by `withBusy` (four are left by hand), and the followed operations and the derived build are `poll`s.
- The click-through's scenarios are files in `scripts/ui/`, run in a listed order; `npm run -s test:ui -- --only <name>` runs one. The suite runs in a zone 14 hours ahead of UTC, keeps a JUnit report of each run in `test-results/`, and fails a run that leaves or rewrites a file in the checkout. Tests that slept a fixed time or held a wall-clock budget wait for the event itself (`until(what, ok)` fails naming what it waited for), and ceilings keep the sleeps from coming back. Test and scenario files are named after features, not after an audit or a date.
- `scripts/service-env.sh` is the one copy of how the scripts read `.env`, the service's port and a rollback's note. `upgrade.sh` and `deploy-release.sh` read it by its git blob id (`SERVICE_ENV_BLOB`), as they read the helpers, and a ceiling holds the copies of a shell function in `install.sh` and `scripts/`. `scripts/docs-archive.mjs` splits the playbook, the map and the changelog into their files, word for word, and writes their indexes again.
- `promote.sh` asks for `HATCHABOT_PROMOTE_REASON` when it moves a channel back or skips CI or the live tests, and keeps the reason in the promote commit. A change to the upgrade, restart, deploy, timer or uninstall scripts makes the clean-install live tests due. `release-check.sh` ends a release's notes at the next `## ` heading. On GitHub's runners CI's test job is four shards, and a failed run keeps its JUnit report. The `browser` live test waits for the login form before it clicks, and for a real answer after a restart.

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

## Older versions

Earlier releases are in `docs/changelog/`, a file per series, newest first:

- [2.100.0 to 2.149.x](docs/changelog/2.100-2.149.md)
- [2.50.0 to 2.99.x](docs/changelog/2.50-2.99.md)
- [2.0.0 to 2.49.x](docs/changelog/2.0-2.49.md)
- [1.x](docs/changelog/1.x.md)
- [0.x](docs/changelog/0.x.md)
