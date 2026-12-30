# Troubleshooting: Apps in agents

Covers: apps from a repo: installing, updating, rolling back and stopping them, their settings and tests, and the scheduled tasks they bring.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Apps in agents

### `hatchabot app install` or `update` stops: "Its tests failed, so … was not switched on"
- **Check:** the output printed with the error (the last lines of the app's own tests), and `app.test_failed` in the agent's Setup log.
- **Cause:** the app's `test` command (in its `hatchabot.json`) failed inside the agent on the new commit. The running version is untouched: nothing switches until the tests pass.
- **Fix:** fix the failing tests and commit the fix. Check `hatchabot app status <agent>`. If the first install failed and no app is installed, keep the original source and settings. Run `hatchabot app install <agent> <dir|url> --ref <fixed-ref> [key=value …]` and choose the branch, tag or commit containing the fix. For an installed app, retry `hatchabot app update <agent>`.
- **Fixed in:** —
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`

### An app's API key or password shows in plain text in the "tests failed" error or the agent's log
- **Check:** the app's settings include a secret field (its `hatchabot.json` marks it `"secret": true`), and its tests print the value they were given; the error from Install or Update, or the app's pending error, shows it.
- **Cause:** the last lines of the tests' output were put in the error, the event log and traces as they were.
- **Fix:** upgrade: every secret field's value is replaced by `••••••` in the tests' output before it is kept anywhere. A value shorter than four characters is not masked. Change a key that was already shown, and stop the app's tests printing it.
- **Fixed in:** `v2.169.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`, `secretValues`, `maskSecrets`

### A failed app update changed the running app's settings (mailbox, mode)
- **Check:** after an Update that failed (its tests failed, or "Could not switch to …"), `docker exec <agent> cat ~/.openclaw/apps/<app>/data/config.json` shows the values given to the failed update, while the App row still shows the old commit.
- **Cause:** before v2.152.0 the new configuration was written to the live `data/config.json` before the new release's tests ran, and was not put back when the update failed.
- **Fix:** upgrade. The new configuration is staged and the tests run against it; it replaces the live file only when the release switches on, and a failed switch restores the old file exactly. On an older version, edit `data/config.json` back by hand, or run Update again with the old values.
- **Fixed in:** `v2.152.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`

### An app's scheduled commands are missing or doubled after a failed update or rollback
- **Check:** after an Update or Roll back that failed with "Could not schedule <app>-<task>", `openclaw cron list --json` in the agent lacks some `<app>-…` jobs or has two of one, or `readlink ~/.openclaw/apps/<app>/current` names another commit than the App row.
- **Cause:** before v2.152.0 an install switched `current` first, then removed the app's old jobs before adding the new ones; a job that could not be added left the new code live, the old jobs gone, and the record describing the old release.
- **Fix:** upgrade. New jobs are added before old ones come off, and any failure takes the new ones off, re-adds the old ones from the previous release's `hatchabot.json` and points `current` back. On an older version, run Update again; if it keeps failing, Roll back, or Stop app and install again.
- **Fixed in:** `v2.152.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `syncTasks`

### An app's task fails every run, flagged as a loop: "OAuth client credentials missing"
- **Check:** the agent's Alerts ("Scheduled task \"<app>-tick\" failed 3 runs in a row") and the app's own status (`python3 -m <app> status` in the agent, or its page → App): the error names the missing login.
- **Cause:** the app needs a Google account and none is attached to this agent (made before 2.146.0, the dialog only said to attach one).
- **Fix:** first make sure no other agent runs the same app on that account (two copies both answer every email), then attach it: the agent's Data tab → Connections. From 2.146.0 the "run an app from a repo" dialog picks and attaches it.
- **Fixed in:** `v2.146.0`
- **Code:** `web/app/sheet.js` — `appConnPicked`, `appGo`

### Installing an app is refused: "… already runs … on the same account"
- **Check:** the message names the other agent; its page → App shows the app.
- **Cause:** the same app on one account (one mailbox) in two live agents would answer every email twice.
- **Fix:** stop the app on the other agent (its page → App → Stop app) or use another account; or confirm in the dialog (`allowShared`) if you really want both.
- **Fixed in:** —
- **Code:** `src/orchestrator/apps/agentApps.ts` — `sharedAppConflicts`

### Installing an app is refused "on the same account", though the other agent's app uses another mailbox
- **Check:** the agent the message names has the account attached (its Data tab → Connections), but its app's config (`config.json` under `~/.openclaw/apps/<app>/data` in that agent) names another address.
- **Cause:** before v2.170.0 the check counted every live agent with the account attached and the same app, not the account its app was configured with.
- **Fix:** upgrade: the check reads the other agent's app config and refuses only when it names that account. An agent that is not running, or whose config cannot be read, still counts. On an older version, confirm in the dialog (`allowShared`), or detach the account from the other agent.
- **Fixed in:** `v2.170.0`
- **Code:** `src/orchestrator/apps/agentApps.ts` — `sharedAppConflicts`, `appAccountsOf`

### The App dialog warns "… already runs … on this account" and asks "Install it here anyway?", though the other copy uses another mailbox
- **Check:** the agent the warning names has the account attached, but its app's config (`config.json` under `~/.openclaw/apps/<app>/data` in that agent) names another address; the install itself would go through without the confirmation.
- **Cause:** the dialog went by which agents had the account attached, while the install's check (since v2.170.0) reads the account the other copy is configured with.
- **Fix:** upgrade: the dialog asks the server (`POST /v1/apps/shared-check`), which reads the other copies as the install does, and warns only of a real clash. When the server cannot be asked, it warns by attachment as before. On an older version, answering Yes is safe in this case: the install still refuses a real clash unless confirmed.
- **Fixed in:** `v2.210.0` (HB-0268).
- **Code:** `src/orchestrator/apps/agentApps.ts` — `sharedAppCheck`, `clashesOn`; `web/app/sheet.js` — `appSharedClashes`, `appConnPicked`, `appSharedOk`

### An app was installed and said "installed and running", but it cannot use the Google account picked for it
- **Check:** the account shows attached on the agent's Data tab, under Connections, the app's commands fail to sign in to Google, and the agent's log has `connection.attached` from that install.
- **Cause:** before v2.170.0 "Run an app" went on with the install when attaching the account answered that it was attached but could not be set up in the agent.
- **Fix:** upgrade: the dialog stops, says what failed, and installs nothing. Press Install again; if it fails again, connect the account again in ⚙ Settings → Connections. On an older version, restart the agent (the account is set up as it starts) or detach it and attach it again.
- **Fixed in:** `v2.170.0`
- **Code:** `web/app/sheet.js` — `appGo`, `appAttachProblem`

### The App updated or rolled back, but the agent still suggests an old command

- **Check:** On the agent’s Overview, check the commit in the App row. Compare its instructions with the App notes in SOUL.md. **Update** reoffers the installed text only if the configured ref still resolves to that SHA. After a rollback it may reinstall the release you just left. To request the installed commit explicitly, run `hatchabot app update <agent> --ref <installed-sha>` and read the notice in **Overview → App**.
- **Cause:** Creating an agent seeds its persona from the App. A later release can change commands or the values filled into them while the agent keeps its original notes.
- **Fix:** At the public address, choose **Show instructions** and confirm your second factor if prompted. Use **Copy** in the App row and replace the old App notes in SOUL.md, keeping the rest of the file. If the release has no guidance and the row asks you to remove the old notes, delete just those notes. Choose **Dismiss** when finished.
- **Fixed in:** `v2.208.0` (HB-0269).
- **Code:** `src/orchestrator/apps/apps.ts` — `appChat`. `src/orchestrator/apps/appOperations.ts` — `guidanceAfterChange`. `web/app/sheet.js` — `v2LoadApp`.

### A new agent made from an app repo is on the wrong AI source
- **Check:** "New agent from a repo" was used without touching its AI source box, and the ⭐ default source is not first in ⚙ Settings → AI.
- **Cause:** before v2.170.0 the app form preselected nothing, so the first source in the list was used (perhaps a paid API key), where regular creation and the CLI use the ⭐ default.
- **Fix:** upgrade: the form preselects the ⭐ default. Move an agent made on the wrong one from its settings (its AI source).
- **Fixed in:** `v2.170.0`
- **Code:** `web/app/sheet.js` — `appRead`

### A new agent made from an app repo has "{app_dir}" or "{env}" in its instructions (SOUL.md)
- **Check:** the app's `hatchabot.json` has a `chat` with placeholders, and the agent's SOUL.md (its Files tab) shows them as written.
- **Cause:** before v2.170.0 the page and `hatchabot app create` copied `chat` into the new agent as it was; only the app's tests and tasks had their placeholders filled in.
- **Fix:** upgrade: a new agent's chat has `{app_dir}`, `{data_dir}`, `{agent}`, `{name}` and `{env}` filled in, as its tasks do. The text is written once, when the agent is made: an app update does not change it. For an agent made before, press **Update** on the current release to get the filled-in notes to copy into SOUL.md.
- **Fixed in:** `v2.170.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `appChat`, `appVars`; `src/cli.ts` — `app create`; `web/app/sheet.js` — `appGo`

### `hatchabot app create` asks for a setting whose default the app already gives
- **Check:** `hatchabot app inspect <dir|url>` lists the setting as required with a default, and `app create` stops with "… needs: key=…" before making the agent.
- **Cause:** before v2.170.0 the CLI asked for every required setting not typed, ignoring defaults; installing takes the default.
- **Fix:** upgrade: the CLI judges what is missing by the rule installing uses. On an older version, pass the default as `key=value`.
- **Fixed in:** `v2.170.0`
- **Code:** `src/cli.ts` — `app create`; `src/orchestrator/apps/apps.ts` — `mergeConfig`

### An app setting marked secret shows in an install error, or in the operation and event records
- **Check:** the app's `hatchabot.json` marks the field `"secret": true`, and a value of the wrong type (an email field given text that is not an address) was given; the error said "must be … (got …)" with the value.
- **Cause:** before v2.170.0 the check of a value's type quoted it in its error, secret or not, and the error was kept as the operation's outcome and in its event.
- **Fix:** upgrade: a secret field's value, or its default, is never quoted, and any secret value given is masked in an install's error before it is kept. Change a key or password already shown.
- **Fixed in:** `v2.170.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `mergeConfig`, `installRelease`, `maskSecrets`

### An app runs with an empty list for a required setting (no recipients)
- **Check:** the app's config (`config.json` under `~/.openclaw/apps/<app>/data` in the agent) has `[]` for a field its `hatchabot.json` marks required with `"type": "list"`, and the value before was text such as `, ,`.
- **Cause:** before v2.170.0 a kept value was checked for being blank before it was turned into a list, so text with only commas became `[]` and was accepted.
- **Fix:** upgrade: a kept value is checked after it is turned into its type, so the install or update asks for it. Give it with `key=value`, or in the dialog.
- **Fixed in:** `v2.170.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `mergeConfig`

### Two agents run the same app on one mailbox, and nothing warned you
- **Check:** each agent's page → App shows the app, and both agents' app config (`config.json` under `~/.openclaw/apps/<app>/data` in the agent) names the same address.
- **Cause:** the check looked only at the values typed in. A mailbox that came from the app's default or from the agent's existing config was not checked; an update, even one that changed the mailbox, was never checked; and two installs at the same moment could each miss the other.
- **Fix:** upgrade: installs, updates and new agents from a repo are judged on the config the app would actually run with, and one install of an app per account runs at a time. Then stop the app on one of the two agents (its page → App → Stop app).
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/agentApps.ts` — `sharedConfigCheck`, `oneAppAtATime`; `src/orchestrator/apps/apps.ts` — `checkConfig`

### "Run an app from a repo" shows an app password or key as you type it
- **Check:** the field is marked `"secret": true` in the app's `hatchabot.json`, and its box in the dialog shows the text.
- **Cause:** the dialog ignored `secret` and drew every field as a plain text box, filled with its default.
- **Fix:** upgrade: a secret field is a hidden box the browser does not autofill, never filled in; left blank, the app keeps the value it has (or its default).
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/sheet.js` — `appRead`, `appValues`

### A new agent's page says "Its app could not be installed"
- **Check:** the message under it on the agent's page (App), and `app.install_failed` in its Setup log.
- **Cause:** the app made for it from a repo failed to install once the agent was running: its tests failed, a value it needs was missing, or the repo could not be read.
- **Fix:** fix the cause (the message says which), then press **Try again** on the agent's page; or install it by hand with `hatchabot app install <agent> <dir|url>`, after which its App row offers that release's instructions to copy into SOUL.md. From the release that fixes HB-1939, **Try again** installs the same release again: the commit the page read when the agent was made, which its SOUL.md came from, not where the branch is now. So a cause in the repo (a missing value, the repo not readable) is fixed by fixing it and pressing **Try again**, but a cause in the app's code at that commit (its tests fail) fails again: to use a release the App's author has fixed since, make the agent again. When the branch has moved on, the message ends "Try again installs … again, the commit this agent's instructions were read from; … is at … now: to use that release, make the agent again."
- **Fixed in:** —
- **Code:** `src/orchestrator/apps/agentApps.ts` — `runPendingApp`, `runPendingOnce`, `commitHere`; `web/app/sheet.js` — `v2LoadApp`

### A new agent's waiting app still has its app password in plain text in the database
- **Check:** the agent's app has not gone in yet (its page shows it waiting, or "Its app could not be installed"), it was set up before v2.160.0, and `sqlite3 <db> "SELECT vals FROM agent_app_pending"` shows the value of a field the app's `hatchabot.json` marks `"secret": true`. After an upgrade, the service log names such agents under "waiting app installs whose manifest could not be read".
- **Cause:** before v2.160.0 a waiting install kept all its values in its row, secrets included, until it went in or the agent went. v2.160.0 kept new ones in the secret store but left the rows already written.
- **Fix:** upgrade. At start, before serving, the service moves those values to the secret store and leaves references, reading the app's manifest from its folder or the local mirror of its repo address (never fetched). A row whose manifest can't be read there (the folder moved, the mirror gone) is left as it is and tried again at the next start: put the folder back, press **Try again** on the agent's page, or archive or delete the agent.
- **Fixed in:** `v2.162.0`
- **Code:** `src/orchestrator/apps/appPending.ts` — `stashOldPendingSecrets`; `src/orchestrator/apps/apps.ts` — `manifestAt`, `mirrorDir`

### `hatchabot app install` says "Needs a value for: …"
- **Check:** `hatchabot app inspect <dir|url>` lists what the app asks for.
- **Cause:** a required setting in the app's manifest has no value yet (and none in its existing config).
- **Fix:** pass it as `key=value` after the source, e.g. `hatchabot app install <agent> ~/myapp mailbox=<its address>`.
- **Fixed in:** —
- **Code:** `src/orchestrator/apps/apps.ts` — `mergeConfig`

### `hatchabot app inspect`, `app install` or `app create` with a git address says "No folder at …/https:/…"
- **Check:** the address starts with `https://`, `ssh://` or `git@`, and the error names a folder made of the current directory and that address.
- **Cause:** the CLI took every source for a folder and made it absolute from where the command ran, so an address never reached the server as one.
- **Fix:** upgrade; a git address goes as typed. On an older CLI, clone the repo and give its folder, or use the app's "Run an app from a repo".
- **Fixed in:** `v2.168.0`
- **Code:** `src/cli.ts` — `appSourceArg`; `src/orchestrator/apps/apps.ts` — `parseSource`

### An app's scheduled task failed with missing files while its settings were being changed
- **Check:** an Update that gave new values on the commit already running (the App row's commit did not change), and the app's task failed at that moment with a file or module missing under `~/.openclaw/apps/<app>/releases/<commit>`.
- **Cause:** before v2.160.0 an install unpacked the release folder afresh even when it was the live one: the running code, and anything its tests had built in that folder, was deleted and replaced before the new values had even been tested.
- **Fix:** upgrade: the same commit keeps its live folder, and only the new configuration is staged and tested. The next run of the task works once the update has finished.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`

### An app update reset the app's settings (mode, filters) to its defaults
- **Check:** after an Update, `data/config.json` under `~/.openclaw/apps/<app>` in the agent has the manifest's defaults where you had set your own values, and nothing you typed asked for that.
- **Cause:** before v2.160.0 a config file that could not be read (permissions, a disk error) was taken for no config at all, so the update wrote the defaults over it.
- **Fix:** upgrade: a config that cannot be read stops the update ("Could not read … in the agent"), with nothing changed. Fix the file's permissions in the agent's console, then Update again. On an older version, set the values again (`hatchabot app update <agent> key=value …`).
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`

### After a failed app update the app runs no release at all
- **Check:** the update failed, and `~/.openclaw/apps/<app>/current` in the agent is gone (`readlink` prints nothing), while the App row still shows a commit.
- **Cause:** before v2.160.0 a `current` link that could not be read was taken for "nothing installed yet", so a later failure in the same update "put back" no release by removing the link.
- **Fix:** upgrade: a link that cannot be read stops the update before anything changes ("Could not tell which release of … is live"). To recover on an older version, run Update again, or Roll back.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `currentLink`

### Reading an app's repo says "two tasks are named …" or "two fields have the key …"
- **Check:** the app's `hatchabot.json` lists one name twice under `tasks`, or one key twice under `config.fields`. Before v2.160.0 the same manifest was accepted: `openclaw cron list --all` in the agent showed `<app>-<task>` twice (it ran twice), or a value you typed was replaced by a later field of the same key.
- **Cause:** the manifest check did not require task names and config keys to be unique.
- **Fix:** give each task its own name and each field its own key in `hatchabot.json`, commit, and install or Update again (the update takes off the doubled task).
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `manifestSchema`

### An app setting cannot be cleared: an empty value keeps the old one
- **Check:** `hatchabot app update <agent> filter=` (or an empty box in the dialog) and the app's `data/config.json` still has the old value.
- **Cause:** before v2.160.0 an empty value was treated as "not given", and a value not given keeps what the file has.
- **Fix:** upgrade: an empty value clears an optional field (`""`, `[]` for a list, `null` for a number or switch); a value left out is still kept. A required field cannot be cleared.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `mergeConfig`

### An app's number setting is `null` in its config, or an install says "Not a valid value: … must be a number"
- **Check:** the value typed for a `"type": "number"` (or `bool`, `list`, `email`) field in `hatchabot.json` does not fit it, e.g. `max_per_day=abc`.
- **Cause:** before v2.160.0 values were converted without a check, so `abc` became NaN and was written as `null` (and `maybe` for a switch as `false`).
- **Fix:** upgrade: a value that does not fit its type is refused with what was expected. Give it again as a number, `true`/`false`, a comma list or an email address.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `mergeConfig`, `coerce`

### Installing an app says "Hatchabot has nothing to fill … with"
- **Check:** the field it names is `"required": true` with `"from"` in `hatchabot.json` (e.g. `owner.telegram`), and the reason in brackets: the owner has not linked Telegram, the agent has no Telegram bot, or the account has no email address. Before v2.160.0 the install went ahead and wrote an empty value (an app sending notices then had no recipient).
- **Cause:** a field the app needs is filled from something Hatchabot does not have for this agent or its owner.
- **Fix:** set it up (Settings → You for Telegram; give the agent a bot), then install again or press Try again on the agent's page.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `mergeConfig`, `installRelease`

### An app's row stays on "Updating… (tests first)" with the button greyed out
- **Check:** Update, Roll back, Stop app or Try again answered (a toast said what happened), but the App row still shows the pressed button; closing and reopening the agent shows the app as it is.
- **Cause:** after the action the page reads the app again, and before v2.169.0 a failed read (the service restarting, a network blip) left the row as it was, button disabled.
- **Fix:** upgrade: the row then says it could not read the app, with **Read again**. On an older version, close and reopen the agent.
- **Fixed in:** `v2.169.0`
- **Code:** `web/app/sheet.js` — `v2LoadApp`, `v2AppUpdate`

### An app task you had turned off stays after Stop app, or runs twice after an Update
- **Check:** `openclaw cron list --all` in the agent's console shows an `<app>-<task>` job that is disabled (left after Stop app), or one disabled beside an enabled one of the same name after an Update.
- **Cause:** before v2.160.0 Hatchabot listed the app's tasks without `--all`, so a disabled one was invisible to Update, Roll back and Stop app.
- **Fix:** upgrade, then Update (or Stop app) again: disabled tasks are listed too and replaced or taken off. On an older version, remove the leftover with `openclaw cron rm <id>`.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `appJobs`

### An app task you had turned off runs again after an Update or Roll back
- **Check:** `openclaw cron list --all` in the agent shows the `<app>-<task>` job you had turned off as enabled, with a new id, after an Update or Roll back (a failed one may have said "Its tasks are as they were").
- **Cause:** before v2.168.0 an Update or Roll back replaced the app's tasks with new jobs made switched on, whatever the old ones were; after a failure its put-back did the same, and its check counted only names, so the message said nothing had changed.
- **Fix:** upgrade: a task that was off stays off through an Update or Roll back, and is put back off after a failure; if the agent re-adds it on anyway, the message says "switched on, though you had turned it off: …" instead of "as they were". On an older version, turn it off again on the agent's Schedule tab (or `openclaw cron disable <id>`).
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `syncTasks`

### After an app Update, another app's tasks run beside the old ones, and Stop app leaves the old ones running
- **Check:** `openclaw cron list --all` in the agent shows the tasks of two apps (`<old>-<task>` and `<new>-<task>`) while its App row names one, and the `"app"` in the source's `hatchabot.json` is not the one installed.
- **Cause:** before v2.168.0 Update installed whatever app its source now named. A renamed `"app"` scheduled the new app's tasks beside the old app's and recorded them under the old name, so Stop app took off only the new ones.
- **Fix:** upgrade: Update now refuses it ("… is another app (…), so it was not installed as an update") and changes nothing; to replace the app, install it again from the same source (the old app's tasks come off first). On an older version, remove the leftover jobs with `openclaw cron rm <id>`, then Stop app and install again.
- **Fixed in:** `v2.168.0`
- **Code:** `src/api/data/appRoutes.ts` — `/v1/agents/:id/app/update`; `src/orchestrator/apps/agentApps.ts` — `installFromSource`

### Every app install, update or Stop app says "The agent's scheduled task list is incomplete or malformed"
- **Check:** `openclaw cron list --all --json` in the agent's console has a job with no `name` (one of the agent's own, not the app's), and the message comes back on every try.
- **Cause:** before v2.160.0 every job of the agent had to have an id and a name, even ones that have nothing to do with the app.
- **Fix:** upgrade: only the app's own jobs (`<app>-…`) are checked. On an older version, give the unnamed job a name or remove it.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `appJobs`

### After Stop app, the app and its scheduled tasks came back at the next start
- **Check:** the agent was made "from a repo" and its app was then installed by hand (Run an app from a repo, or `hatchabot app install`); after Stop app and a restart of Hatchabot, the App row names the app again and its Setup log shows `app.installed` with no install of yours.
- **Cause:** before v2.170.0 the install that had waited for the new agent stayed recorded after a direct install replaced it, and Stop app did not remove it, so the start installed it again.
- **Fix:** press **Stop app** for an installed app or **Cancel install** for a waiting install. Cancelling a waiting replacement keeps the installed App. Both discard the waiting request and its saved secrets. After upgrading, a request saved before v2.170.0 stays paused until you choose **Try again** or **Cancel install**.
- **Fixed in:** `v2.170.0` for installed apps; cancelling only the waiting request, and pausing older requests, are in `v2.208.0` (HB-0270).
- **Code:** `src/api/data/appRoutes.ts` — `/v1/agents/:id/app`; `src/orchestrator/apps/agentApps.ts` — `installNow`, `runPendingApp`; `src/orchestrator/apps/appPending.ts` — `dropAppPending`

### Discarding a waiting install stopped the installed App after rollback
- **Check:** The App sheet was open during rollback to v2.207.0. After **Discard**, the installed App and its scheduled commands disappeared.
- **Cause:** The old server interpreted the cancellation as a request to remove the installed App.
- **Fix:** Reload the sheet after rollback. If the App was removed, reinstall it from its original source and settings. The fixed sheet uses a cancellation route the old server refuses.
- **Fixed in:** `v2.208.0` (HB-0270).
- **Code:** `web/app/sheet.js` — `v2AppRemove`; `src/api/data/appRoutes.ts` — `/v1/agents/:id/app/pending`.

### A new agent's app never goes in: its page keeps saying "Installing its app from … once it is running…"
- **Check:** the agent is running, its App row still says it is waiting, and its Setup log has no `app.installed` or `app.install_failed`; either setup finished while the app's repo was being read, or a second request to install was made while the first was still running.
- **Cause:** before v2.170.0 the request judged the agent by its state before reading the repo, so one whose setup finished meanwhile was never started; and a request that finished deleted a newer request saved while it ran (or put its error on it).
- **Fix:** upgrade. On an older version, restart Hatchabot, or make the request again from the agent's page once the first has finished.
- **Fixed in:** `v2.170.0`
- **Code:** `src/orchestrator/apps/agentApps.ts` — `runPendingApp`, `runPendingOnce`; `src/api/data/appRoutes.ts` — `/v1/agents/:id/app/pending`; `src/orchestrator/apps/appPending.ts` — `dropAppPending`, `onePendingChange`

### Try again on a waiting app install says "Give a repo: a folder on this machine (~/myapp) or a git address."
- **Symptom:** the agent's page says "Its app could not be installed" and offers Try again; pressing it answers "Give a repo: a folder on this machine (~/myapp) or a git address." and nothing is tried.
- **Check:** since the page was read, the app went in, Stop app was pressed, or another request replaced the one that failed; reloading the agent's page shows no install waiting.
- **Cause:** Try again with nothing waiting any more was taken for an install with no repo given.
- **Fix:** reload the agent's page. Nothing is waiting, so there is nothing to try again; if the app is not in, install it from its repo. From this release Try again says "Nothing is waiting to install in it any more: it went in, or was stopped or replaced." and the page reloads the App.
- **Fixed in:** `v2.204.0` (HB-1660).
- **Code:** `src/api/data/appRoutes.ts` — `'/v1/agents/:id/app/pending'`; `src/orchestrator/apps/agentApps.ts` — `retryPending`

### An app install answers a database error, or "Internal Server Error", in place of its own result
- **Symptom:** installing an App from the agent's page fails with a database error (such as `SQLITE_FULL` or `SQLITE_BUSY`) or a bare "Internal Server Error"; the page does not show the failed tests or the account clash, or the App turns out to be installed after all.
- **Check:** the service log at that time shows the database error (a full disk, or another process writing the database), and the agent's Setup log shows `app.installed` or `app.test_failed` for that install.
- **Cause:** after an install, Hatchabot looks for an install request saved while it ran; when that read of the database failed, its error replaced the install's own answer.
- **Fix:** free disk space (`docs/troubleshooting/docker-disk-and-memory.md`), then reload the agent's page to see where the App is. From this release the install's own answer stands and the failed look is logged as `app.pending_run_failed`; a request saved meanwhile goes in at the next start. The same holds when the install went in over a request that was waiting and forgetting that request fails (logged as `app.pending_drop_failed`): a request whose drop failed may go in again at the next start; Stop app removes it.
- **Fixed in:** `v2.204.0` (HB-1660).
- **Code:** `src/orchestrator/apps/agentApps.ts` — `installNow`; `src/api/data/appRoutes.ts` — `appFail`

### A waiting app install fails after Unarchive: a password or key it was given is missing
- **Check:** the agent was archived while a second install from a repo was being prepared for it (Install when ready), the second request said "It was deleted or archived meanwhile, so nothing was saved", and the install that was already waiting fails on a secret field once the agent is back.
- **Cause:** both requests keep a secret field at the same place. The refused one put its own value there and then deleted it, which took the waiting install's value with it.
- **Fix:** give the install its values again (Install when ready on the agent's page). Since the fix the waiting install's value stays as it was: from v2.178.0 a refused request put back what was there, and since HB-1735 each request keeps its secrets in a place of its own, so a refused one deletes only its own.
- **Fixed in:** `v2.178.0`
- **Code:** `src/api/data/appRoutes.ts` — `/v1/agents/:id/app/pending`; `src/orchestrator/apps/agentApps.ts` — `savePending`; `src/orchestrator/apps/appPending.ts` — `stashPendingSecrets`, `pendingSecretRefs`

### Installing an app is refused: "Its app changed meanwhile (another install or update finished)"
- **Check:** another install, update or Stop app of this agent's app finished while this install was still reading its repo.
- **Cause:** from v2.170.0 an install judges the agent's app as it was when it was asked, as an update does: the later change wins and the older request is refused rather than going in over it.
- **Fix:** look at the agent's App row, then install again if you still want this app.
- **Fixed in:** `v2.170.0`
- **Code:** `src/orchestrator/apps/agentApps.ts` — `installFromSource`, `appStillAsWas`

### A scheduled task you had turned off is on again after an app replacement failed ("unchanged")
- **Check:** installing another app in place of the agent's app failed (its tests, say) and said the running app was unchanged, and `openclaw cron list --all` in the agent shows the old app's task you had turned off as enabled, with a new id.
- **Cause:** before v2.170.0 the old app's tasks were put back from its manifest alone, switched on, whether the install failed or a restart cut it off.
- **Fix:** upgrade: the tasks that were off are recorded before they come off and go back on turned off, and the install says so when that cannot be confirmed. On an older version, turn the task off again on the agent's Schedule tab (or `openclaw cron disable <id>`).
- **Fixed in:** `v2.170.0`
- **Code:** `src/orchestrator/apps/agentApps.ts` — `installFromSource`; `src/orchestrator/apps/appOperations.ts` — `putTasksBack`; `src/orchestrator/apps/apps.ts` — `syncTasks`

### Roll back puts the App on the newer release again
- **Symptom:** an App was rolled back on one page, a phone for example. **Roll back** was pressed as well on another page that still showed the newer release, and the agent runs that newer release again. Its message, "Back on …", names the release that was to go.
- **Check:** the agent's Setup log has two `app.rolled_back`, the second one back to the release the first one left.
- **Cause:** Roll back goes to the release before the last change, and after a roll back that is the one just left. The page's button named the older release; the request named none.
- **Fix:** press Roll back again on a page that is up to date. After the upgrade the page sends the release it shows as running and the one its button names: when they are others by now, nothing is changed, it says which release runs, and the App row is read again.
- **Fixed in:** `v2.212.0` (HB-2209).
- **Code:** `src/api/data/appRoutes.ts` — `'/v1/agents/:id/app/rollback'`; `web/app/sheet.js` — `v2AppRollback`

### A failed app Roll back leaves the agent on the earlier release while its App row names the newer one
- **Check:** the Roll back answered an error, and the agent's `apps/<app>/current` link names the release it went back to while the App row (and its tasks' schedule) still name the newer one; its operation in Activity ended "failed" with nothing to choose.
- **Cause:** before v2.170.0 a switch whose reply was lost was taken as not made, and a failed point-back after the tasks could not be set ended the operation as failed instead of holding it.
- **Fix:** upgrade: a switch is judged from the link itself, and when the release and the record cannot be brought back together the operation waits for your choice (Use the release it went back to, or Stay on the newer). On an older version, run Roll back again, or Update.
- **Fixed in:** `v2.170.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `switchTo`; `src/orchestrator/apps/appOperations.ts` — `appChoices`

### A failed app install or update shows no test output
- **Check:** the error says the tests failed, but no output appears under it.
- **Cause:** `api()` dropped the server's `test.output`.
- **Fix:** upgrade, or run `hbt app status` / `hbt app update` on the machine to see the output.
- **Fixed in:** `v2.153.0`
- **Code:** `web/app/core.js` — `api`; `web/app/sheet.js` — `appGo`, `v2AppUpdate`

### An app update failed with "Its tasks are as they were", but its scheduled task no longer runs
- **Check:** in the agent's console, `openclaw cron list` shows no job named `<app>-<task>` for the app, though its release is the previous one, and the update error mentioned "Could not take off the old task …" (often a timeout).
- **Cause:** a removal of the old task took effect, but its reply was lost or timed out. The rollback trusted the reply, so it never re-added the task, and still reported the tasks as unchanged.
- **Fix:** upgrade, then run **Update** again (or **Roll back**) so the tasks are synced again. From v2.153.1 the rollback checks the agent's actual jobs; if it can't confirm them, the error says "Its scheduled tasks could not be confirmed" and names what to check.
- **Fixed in:** `v2.153.1`
- **Code:** `src/orchestrator/apps/apps.ts` — `syncTasks`

### An app update says "Could not read the hatchabot.json of the release running now"
- **Check:** in the agent, `~/.openclaw/apps/<app>/releases/<sha>/hatchabot.json` of the running release is missing or not valid JSON, and the app's record names another release.
- **Cause:** the running release's tasks come off by its own manifest. Before `v2.168.0` a manifest that could not be read counted as "no tasks": an update that renamed or dropped a task left the old job running beside the new release, and said it had succeeded. Now the record's copy stands in when it is that release, and with neither nothing is changed.
- **Fix:** **Stop app** (it takes the tasks off by the record), then install the app again.
- **Fixed in:** `v2.168.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`, `liveManifest`

### An app's page waits for a choice: "The … change to … was interrupted by a restart part-way through the switch"
- **Check:** a held `app-install`, `app-update` or `app-rollback` operation; the agent's `apps/<app>/current` differs from the app record.
- **Cause:** a restart during or after the switch, before Hatchabot recorded it.
- **Fix:** **Use the new release** or **Go back to the previous one**; either leaves the release, its config, its scheduled tasks and the record in agreement.
- **Fixed in:** `v2.155.0`
- **Code:** `src/orchestrator/apps/appOperations.ts` — `resumeAppOperation`, `recoverAppOperation`

### An app update cut off by a restart says it finished, but the app still runs with its old values
- **Check:** an Update that gave new values on the commit already running, a restart while it ran, and the operation then marked done; `data/config.json` under `~/.openclaw/apps/<app>` in the agent has the old values (or `openclaw cron list --all` shows one of its tasks twice).
- **Cause:** before v2.160.0 the restart compared only the record and the `current` link with the new commit. A change of values keeps the same commit, so they matched from the start, and the operation was called done while the new config was still staged, which was then deleted.
- **Fix:** upgrade: the staged config and the app's tasks are checked too. A change cut off before the switch is undone ("nothing changed"; run Update again), and one cut off after it waits for **Use the new release** or **Go back to the previous one**. On an older version, run Update again with the new values.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/appOperations.ts` — `resumeAppOperation`, `tasksAre`

### A failed app update said "the running version is unchanged", but the agent runs the new release
- **Check:** the update's message on the agent's page ends "Putting … back failed too", or says its scheduled tasks "could not be confirmed"; `readlink ~/.openclaw/apps/<app>/current` in the agent names the new commit, or the config has the new values, while the App row shows the old one.
- **Cause:** before v2.160.0 the page said "unchanged" after any failed update, and when putting the old release back failed too, the staging folder holding the config it replaced was deleted all the same and the operation marked failed.
- **Fix:** upgrade: the page says "unchanged" only when the server confirms it; when the put-back fails, the staging folder is kept and the operation waits on the agent's page for **Use the new release** or **Go back to the previous one**. On an older version, run Update again (or Roll back); if the old config is gone, set its values again with `hatchabot app update <agent> key=value …`.
- **Fixed in:** `v2.160.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`, `outcome`; `src/orchestrator/apps/agentApps.ts` — `appOpFailed`; `src/api/data/appRoutes.ts` — `appFail`; `web/app/sheet.js` — `v2AppUpdate`

### An app update said "its tests passed", but the app has no tests
- **Check:** the app's `hatchabot.json` has no `test`, and the update's message said "— its tests passed".
- **Cause:** before v2.160.0 the page said so after every successful update, whatever the server answered (`test: null` when there are none).
- **Fix:** upgrade: it says "(it has no tests to run)" instead. Add a `test` command to the manifest to have each release checked before it goes live.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/sheet.js` — `v2AppUpdate`

### "Run an app from a repo" installed the repo read before, not the one whose read failed
- **Check:** in the dialog you read one repo, then another whose read failed (an error under the box), then pressed Install, and the first repo went in.
- **Cause:** before v2.160.0 a failed read left the earlier one's form and its Install button in place.
- **Fix:** upgrade: each read forgets the one before, and Install stays off until a read succeeds. If the wrong app went in, Stop app on the agent's page and install the right one.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/sheet.js` — `appRead`

### An app's scheduled tasks are missing after an interrupted app install ("Put its scheduled tasks back")
- **Check:** the agent's app operation waits for you with this choice and names the missing jobs; `openclaw cron list` in the agent's console has no `<app>-…` jobs for the app on record.
- **Cause:** installing an app over another takes the old app's tasks off first; a restart before the switch puts them back, and re-adding them failed (the gateway refused the job, or the list could not be read). Before v2.158.1 this was reported as "nothing changed".
- **Fix:** once the agent's gateway is healthy, choose **Put its scheduled tasks back**; it stays held until every task is confirmed present.
- **Fixed in:** `v2.158.1`
- **Code:** `src/orchestrator/apps/appOperations.ts` — `resumeAppOperation`, `putTasksBack`, `tasksBackAgain`

### An app from a repo reads a different mailbox than the Google account it was given
- **Check:** the app's mailbox setting names one address, while the agent's Connections shows a different Google account attached.
- **Cause:** in "run an app from a repo", the mailbox field followed only the first account picked; picking another one after it left the first address.
- **Fix:** upgrade and change the app's mailbox setting (or reinstall it) so it names the attached account. From v2.160.0 every pick fills the field, and an install whose field and account differ is stopped.
- **Fixed in:** `v2.160.0`
- **Code:** `web/app/sheet.js` — `appConnPicked`, `appConnMismatch`

### An app from a repo went into a different agent, or with another repo's settings, than Install was pressed for
- **Check:** the app's page (App) on an agent shows an app you meant for another one, or the settings of a repo read later; it happened when the "Run an app" dialog was closed and opened again (on another agent, or with another repo read) while an install or a Read it was still under way.
- **Cause:** before v2.171.0 the dialog's Install read the agent, the repo and the form again after each step it waited on (attaching the Google account, its tests), and a repo read that answered late filled the dialog opened since; so a press finished on whatever the dialog showed by then.
- **Fix:** upgrade. Stop the app where it does not belong (its page → App → Stop app) and run it again on the agent it is for. Now a press acts on the agent, repo and values it was pressed for, a failure after the dialog closed is said in a toast, and a late read lands nowhere.
- **Fixed in:** `v2.171.0`
- **Code:** `web/app/sheet.js` — `appGo`, `appRead`; `web/app/core.js` — `latest`

### An app's on/off setting was switched on although its default is "false"
- **Check:** the app's manifest gives a `bool` field a default written as text ("false", "off", "no", "0"), and the "Run an app" form showed it ticked; the app's config holds `true` for it.
- **Cause:** before v2.171.0 the form ticked the box for any default that was not empty, and an untouched box was sent as on; the server reads those words as off.
- **Fix:** upgrade, and run the app again from its repo (its page → App → Run an app from a repo…) with the box as you want it.
- **Fixed in:** `v2.171.0`
- **Code:** `web/app/sheet.js` — `appRead`; `src/orchestrator/apps/apps.ts` — `coerce`

### An app reads a single address where its setup field should be a list, or an install says a field "is filled from …, which is not …"
- **Check:** the app's `hatchabot.json` has a field with `from` (filled by Hatchabot) and a `type`; in the agent, its config file holds that field as a plain string, e.g. `"recipients": "owner@…"` for a `list` field. Or an install or update stops with "is filled from …, which is not …".
- **Cause:** a value Hatchabot filled in was written as it was, not as its field's type, so a list filled from the owner's address was a string the app could not read as a list.
- **Fix:** upgrade and Update the app: the filled value is written as its field's type (a list of one address, a number for a `number` field filled from `owner.telegram`). A filled value that does not fit its field's type (an email field filled from the agent's name) stops the install or update with what to fix in the manifest.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `mergeConfig`, `coerce`

### Installing an app took off the owner's own scheduled task of the same name (`<app>-<task>`)
- **Check:** the owner had a task named exactly like one of the app's (`<app>-<task>`, e.g. a reminder they made by hand); after the app was installed, updated or stopped, that task is gone, and only the app's command task of that name is in `openclaw cron list --all --json`.
- **Cause:** an app's tasks were found by their name alone, so any task with that exact name was taken for the app's and replaced or removed with it.
- **Fix:** upgrade: only command tasks of the app's names are the app's; a reminder or agent turn with the name is left alone, beside the app's. A task taken off before is gone: add it again in the Schedule tab (another name avoids confusion).
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `appJobs`, `syncTasks`, `removeTasks`

### An app's required list was saved empty: given as blank items, it was not asked for
- **Check:** the app's config file holds a required `list` field as `["", " "]` (or with blank items among the real ones), and the app runs with no recipients; it was set from the API or CLI with blank items rather than as `a, b`.
- **Cause:** a list given as items was taken as it was, while the same list typed as text (`" , "`) was trimmed and found empty.
- **Fix:** upgrade: items are trimmed and blanks dropped, so a list of only blanks is asked for again; Update the app with the values.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `mergeConfig`, `coerce`

### An app recovery chooses the new release with the old settings
- **Check:** Go back failed while restoring scheduled tasks, then Use the new release succeeded with the previous configuration values.
- **Cause:** going back consumed the backup and overwrote the only candidate configuration before recovery had completed.
- **Fix:** upgrade; both configurations now survive a failed recovery choice. For a previously affected app, update it with the intended settings.
- **Fixed in:** `v2.158.2` (#27)
- **Code:** `src/orchestrator/apps/appOperations.ts` — `configState`, `goBack`, `useNew`

### A removed or replaced app still has scheduled jobs
- **Check:** jobs named for the old app remain after removal, or both app names appear after replacement.
- **Cause:** an unreadable task list or failed task removal was treated as success.
- **Fix:** upgrade. Removal now checks a fresh task list, keeps the app record if cleanup is uncertain, and supports retry; a replacement cannot proceed while old jobs remain. Check older orphan jobs in the agent console.
- **Fixed in:** `v2.158.2` (#28)
- **Code:** `src/orchestrator/apps/apps.ts` — `appJobs`, `removeTasks`

### A scheduled task disappeared when an app was installed, updated or stopped
- **Check:** the missing task's name started with the app's id and a dash (for example `news-digest` with app `news`), or it belonged to another app whose id starts the same way.
- **Cause:** the app treated every job named `<app>-…` as its own and removed it.
- **Fix:** re-create the task in the Tasks page. Since the fix, only the task names the app's manifest makes are treated as its own.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/apps/apps.ts` — `appTaskNames`, `appJobs`, `syncTasks`, `removeTasks`

### An app's settings file lost a required value, or kept a blank one the app now requires
- **Check:** the app's manifest has a required field keyed like a built-in name (`constructor`), which install never asked for and the config file doesn't have. Or a field that was optional is now required, and its config value is still `""`.
- **Cause:** a key named like a built-in was found on JavaScript's object, not in the file, so it counted as set. A value kept from before was never checked against the field's new rules.
- **Fix:** upgrade, then Update the app; it asks for the value. Since the fix, only the file's own values count, and a required field with a blank value is asked for again (or takes its default).
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/apps/apps.ts` — `mergeConfig`

### An app's config file got a default of the wrong type, such as text for a number
- **Check:** the app's `hatchabot.json` gives a field of type `number`, `bool`, `list` or `email` a `default` that is not of that type, and the config file has it as written.
- **Cause:** values given were held to their field's type, but defaults were written as they were.
- **Fix:** the app's author fixes the default. Since the fix, a default is converted like a value given (`"5"` is written as 5). One that can't be converted stops the install with "the app's default for … is not …"; give the value yourself to go on.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/apps/apps.ts` — `mergeConfig`

### Changing an app's settings on the same release left a failed test's changes in the running app
- **Check:** you changed an app's settings without changing its release, its tests failed, and the page said nothing had changed. But files in the app's live release folder are different from before.
- **Cause:** for a settings-only change, the tests ran in the live release folder, so whatever they wrote there stayed.
- **Fix:** Update the app (or reinstall the release) to put its code back. Since the fix, those tests run in a copy of the live folder (built files and all) that is removed afterwards.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`, `clearStaging`

### Update app says `No commit "HEAD" in the repo` after the repo's main branch was renamed
- **Check:** the app's git repo renamed its default branch (for example `main` to `trunk`) after the app was installed.
- **Cause:** Hatchabot's copy of the repo fetched the branches but kept pointing at the old default branch, which the fetch removed.
- **Fix:** upgrade, then Update again. Before it, install the app again from the new branch's name.
- **Fixed in:** `v2.164.2`
- **Code:** `src/orchestrator/apps/apps.ts` — `repoFor`

### Update says "Needs a value for: …" and the page gives nowhere to type it
- **Check:** the app's newest release has a required setup field the installed copy has no value for (a field made required, or one an older version left blank); Update on the agent's page fails with "Needs a value for".
- **Cause:** the page's Update sent no values, and the message asked for them as `key=value`, which only the CLI takes.
- **Fix:** upgrade: Update asks for the missing values under the app's row ("Update with these"). Meanwhile, `hatchabot app update <agent> key=value`. If the agent's page was on another tab, or another agent's page was open, when the answer came, a message names the agent and says to give the value on its Overview, under App, and press Update again (since `v2.178.0`).
- **Fixed in:** `v2.164.2`; the message when the App row is not on screen: `v2.178.0`
- **Code:** `src/orchestrator/apps/apps.ts` — `mergeConfig`, `installRelease`; `web/app/sheet.js` — `v2AppUpdate`, `v2AppAskValues`

### An app update briefly runs both the old and replacement scheduled task
- **Check:** an Update crosses a scheduled boundary while old and new jobs of the same app task are both enabled; the external action can run twice even when the update succeeds.
- **Cause:** replacement jobs were added enabled before old jobs were removed. The control-plane operation lock did not stop the agent's scheduler.
- **Fix:** use a build with this fix. A durable transition record preserves the original jobs and their enabled states. Replacements are staged disabled, originals are disabled and checked, then the intended replacements are enabled. Failures and restarts use the record to restore or complete the change without mistaking staging for the owner's choice to disable a task. An already-running command is not cancelled by a schedule change.
- **Fixed in:** `v2.185.1` (HB-0691).
- **Code:** `src/orchestrator/apps/apps.ts` — `syncTasks`, `readTaskTransition`, `restoreTaskTransition`, `taskTransitionPending`; `src/orchestrator/apps/appOperations.ts` — `tasksAre`, `putTasksBack`

### Retrying an interrupted app update restores task commands from the wrong release
- **Check:** scheduled tasks finished switching before Hatchabot stopped, but its App row still shows the previous release. A retry then fails and reports the tasks unchanged, while a restored task runs the older command.
- **Cause:** rollback reconstructed removed tasks from the app record's previous manifest, which could lag the scheduler's completed switch.
- **Fix:** use a build with this fix. Before clearing a successful transition, Hatchabot saves the manifest that created each current task, matched by its id and name. Retries and rollback use that information; a successful restoration records any recreated task ids before clearing its recovery record.
- **Fixed in:** `v2.185.1` (HB-0701).
- **Code:** `src/orchestrator/apps/apps.ts` — `readTaskOrigins`, `writeTaskOrigins`, `restoreTaskTransition`, `syncTasks`

### After a backup of the agent is restored, Update says "Already running the newest commit" but the app's old version runs; or an app you stopped runs again
- **Check:** in the agent, `readlink ~/.openclaw/apps/<app>/current` names another release than the App row shows. For an app you had stopped: its scheduled tasks are back on the Tasks page, and the App row offers "Run an app" as if there were none.
- **Cause:** a restore brings back that night's code and scheduled tasks, but Hatchabot's own record of the app was left as it was.
- **Fix:** upgrade. The restore now says what came back, and the App row follows it: **Update** puts the newest release on, and an app stopped since has its row again, with **Stop app**. One installed since the backup is not on the agent any more, and the restore says from where to install it again. An agent restored before the upgrade: press **Update**. An app that was stopped before the upgrade is not known: install it again on its App row, then press **Stop app**. Without upgrading, **Roll back** and then **Update** puts the newest release on.
- **Fixed in:** `v2.213.0` (HB-2102).
- **Code:** `src/orchestrator/apps/restoredApp.ts` — `followRestoredApp`, `changeAgentApp`; `src/orchestrator/apps/agentApps.ts` — `nothingNew`; `src/orchestrator/backups/backupFiles.ts` — `applyCurrentSettingsOver`

### An app stopped and then run again has the repo's default settings, not the ones it had
- **Check:** **Stop app**, then **Run an app from a repo…** with the same repo, and install without changing a box: `~/.openclaw/apps/<app>/data/config.json` in the agent has the defaults (or empty values) where its own were.
- **Cause:** the dialog shows the repo's defaults, and sent every box, changed or not. A value sent replaces the one the agent kept.
- **Fix:** upgrade: only the boxes you change are sent, and the dialog says the rest keep what the agent had. A setting already replaced is not brought back: run the app again and type it, or restore the file from a backup. `hatchabot app install <agent> <repo>` with no `key=value` always kept them.
- **Fixed in:** `v2.213.0` (HB-2106).
- **Code:** `web/app/sheet.js` — `appValues`, `appTouched`; `src/orchestrator/apps/apps.ts` — `mergeConfig`

### After a failed app replacement, some of the old app's scheduled tasks are gone
- **Symptom:** after replacing an app failed, the old app is still listed but some of its scheduled tasks are gone, and the operation failed with no recovery choice.
- **Check:** compare the app's tasks in the agent's Tasks page with its manifest.
- **Cause:** taking the old app's tasks off ran outside the put-back, so a failure part way left some off.
- **Fix:** upgrade: the old tasks are put back, or the agent's page offers Put its scheduled tasks back (only when nothing of the new app is left; while the new app is switched on it offers Use the new release or Go back). Before, stop and start the app, or install it again.
- **Fixed in:** `v2.191.0` (HB-1080).
- **Code:** `src/orchestrator/apps/agentApps.ts` — `installFromSource`, `appOpFailed`; `src/orchestrator/apps/appOperations.ts` — `putTasksBack`, `tasksAsLeft`, `tasksBackAgain`

### A failed app update shows a key in plain text
- **Symptom:** a failed app update's test output or error shows a secret value in plain text.
- **Check:** the key's field is missing from the new release's manifest.
- **Cause:** only the new manifest's secret fields were masked.
- **Fix:** upgrade; rotate that key and clear the operation.
- **Fixed in:** `v2.191.0` (HB-1081).
- **Code:** `src/orchestrator/apps/apps.ts` — `maskedValues`, `installRelease`

### An App's git address can't be read: "already exists" or "not a git repository"
- **Symptom:** "Could not fetch <url>: fatal: destination path '…' already exists and is not an empty directory.", or after a clone was cut off every Inspect or Install of that address fails "Could not fetch <url>: …not a git repository" (or the same in the machine's own language, such as "Kein Git-Repository"); in a dev checkout, inspecting an App deleted a local branch or moved `main`.
- **Check:** two App reads of a new address ran at once, or the first clone was interrupted; in a dev checkout (HATCHABOT_DB unset, the cache in `<checkout>/data/app-sources`), `git reflog` shows a fetch from the App's address.
- **Cause:** two clones went into one mirror folder, and a partial clone was taken for the mirror; git run in a folder that is not a repository acted on the repository around it; git's translated message was not recognised.
- **Fix:** before upgrading, delete that address's `<hash>.git` folder in the app cache beside the database, then try again; restore a moved branch from the reflog. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-0946).
- **Code:** `src/orchestrator/apps/apps.ts` — `repoFor`, `refreshMirror`, `inMirrorTurn`, `isHalfMadeMirror`, `cloneMirror`, `gitOnHost`

### An App's code is refused as "git archive failed: " with no reason, or only at Install
- **Symptom:** Inspect or Install fails with "git archive failed: " and nothing after it (or "git archive failed: SIGTERM"), or a repo Inspect let through is refused at Install: one just under 100 MB, or on a machine whose git turns line endings into CRLF.
- **Check:** `git archive --format=tar <commit> | wc -c` in the repo shows more than 104857600; or `git config --get core.autocrlf` prints `true`, or `~/.config/git/attributes` or `/etc/gitattributes` sets `eol=crlf`.
- **Cause:** over its output buffer (the limit plus 1 MB) git was stopped with no message, and the exit code was read before the size; Inspect's count left out tar headers and padding; releases were packed with this machine's git settings.
- **Fix:** before upgrading, make the repo smaller (move big files out, or mark them `export-ignore`) and unset those git settings for the user Hatchabot runs as. After upgrading, the refusal says the size and Inspect refuses first.
- **Fixed in:** `v2.191.0` (HB-1017).
- **Code:** `src/orchestrator/apps/apps.ts` — `releaseTar`, `codeSizeBound`, `checkCodeSize`, `gitOnHost`

### App Update says nothing is new while the App uses an old bot or owner value
- **Symptom:** Update on an App says there is nothing new, but the App still uses an old bot or owner value; or an install fails "The install did not finish: Cannot convert undefined or null to object", or a `[]` config comes back as the defaults. After upgrading: "Could not read …/config.json in the agent (…)", "…is not valid JSON; fix or remove it." or "…is not a JSON object of settings; fix or remove it."
- **Check:** read the App's `data/config.json` in the agent.
- **Cause:** a config that could not be read, or was not an object of settings, was taken for an up-to-date one, or crashed the install.
- **Fix:** On the running agent’s Overview, the App row shows **Update needed** when its saved settings differ from what Hatchabot fills now. Press Update to refresh them. If Hatchabot could not check the settings, Update gives the reason. Before upgrading, install the App again from its source. After upgrading, fix or remove the file, then Update.
- **Fixed in:** `v2.191.0` for checks during Update (HB-1016); the App row prompt is in `v2.208.0` (HB-0462).
- **Code:** `src/orchestrator/apps/apps.ts` — `staleFilledFields`, `configFileValues`, `installRelease`; `src/orchestrator/apps/agentApps.ts` — `update`

### An App install says it is running as before, but the new release's tasks run
- **Symptom:** before upgrading, an App install or update failed "…is running as before, with its configuration", yet the new release's scheduled tasks run. After upgrading: "<app> <sha> was switched on and its scheduled tasks went on (…), then recording that its tasks are on failed: …. Nothing was switched back, so it waits for your choice on its page".
- **Check:** `openclaw cron list --all` in the agent shows the new release's tasks while its page shows the old release.
- **Cause:** a step after the tasks went on failed, and only the link and config were put back. A clear-out of old releases that fails now only logs "app <name>: old releases could not be cleared (…)".
- **Fix:** before upgrading, Update again or roll back. After upgrading, choose Use the new release or Go back on its page.
- **Fixed in:** `v2.191.0` (HB-1192).
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`; `src/orchestrator/apps/agentApps.ts` — `installFromSource`

### Two Apps answer each email after Use the new release
- **Symptom:** after Use the new release on a held replacement, both Apps' tasks run (two answers to each email).
- **Check:** `openclaw cron list --all` in the agent shows jobs of both Apps.
- **Cause:** Use the new release did not take the old App's tasks off.
- **Fix:** before upgrading, `openclaw cron rm <id>` for the old App's jobs in the agent's console. After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1193).
- **Code:** `src/orchestrator/apps/appOperations.ts` — `useNew`

### An App stops right after a successful install: its release folder is gone
- **Symptom:** right after an App install or update succeeds, the App stops running: `current` points at a release folder that is gone, and its scheduled tasks fail with "No such file or directory".
- **Check:** in the agent's console, `ls -la ~/.openclaw/apps/<app>/` shows `releases/` missing or without the folder `current` names.
- **Cause:** a name in `releases/` with a blank line in it, made by the App's code or the agent, gave the clear-out an empty name, and it ran `rm -rf "releases/"`.
- **Fix:** before upgrading, remove the odd file from `releases/`, then install the App again (Update with nothing new will not do it). After upgrading nothing is needed.
- **Fixed in:** `v2.191.0` (HB-1301).
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`, `RELEASE_GLOB`

### An App's install or Update error quotes its config file
- **Symptom:** installing or updating an App fails with "Could not read <config file> in the agent (…), so its settings were left as they are." and the text in the brackets is part of the config file itself, values such as passwords or keys included.
- **Check:** the read of the config was cut off part way (a timeout, the agent stopping) or printed nothing on stderr; the error's brackets hold the file's lines, not an error message.
- **Cause:** the error quoted what the read printed on its output when it said nothing on stderr, and the install's masking of secret values was only worked out after the read.
- **Fix:** upgrade: the error then quotes only what the read said on stderr, or "it ended with code N, saying nothing", with the values masked. Before that, treat any secret the error showed as seen: change it, and save the App's settings again.
- **Fixed in:** `v2.193.0` (HB-1196).
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`, `readFailure`, `maskedValues`

### An App Update's test output hides harmless values as "••••••"
- **Symptom:** after an Update that drops a field from the App's settings, its tests' output and its error show "••••••" in place of plain values such as a timezone, a region or a number.
- **Check:** the value is in the App's settings under a key the new release no longer declares, and no release of it marked that field secret.
- **Cause:** every value of four characters or more under a key the new release does not declare was masked.
- **Fix:** upgrade: a key a known release declared is masked only when one of them had it secret. Before that, read the value from the App's settings page.
- **Fixed in:** `v2.193.0` (HB-1198).
- **Code:** `src/orchestrator/apps/apps.ts` — `maskedValues`, `installRelease`

### A refused App Update leaves its new release's code in the agent
- **Symptom:** an Update refused for its settings (a value missing, a mailbox another agent runs the App on) leaves a new folder under the App's `releases/` in the agent, up to 100 MB, until a later prune.
- **Check:** the App's `releases/` folder in the agent has a folder named for the refused release's commit, while the App still runs the one it had.
- **Cause:** the new code was unpacked before its settings were judged.
- **Fix:** upgrade: the settings are judged first, and a refused Update unpacks nothing. A folder already left stays until a later Update prunes it, once three newer releases are in (the App keeps its three newest release folders), or remove it by hand in the agent.
- **Fixed in:** `v2.193.0` (HB-1312).
- **Code:** `src/orchestrator/apps/apps.ts` — `installRelease`

### An App's roll back says "Still on" its release, but the tasks of the one it went back to are on
- **Symptom:** rolling an App back fails with an error ending "Still on <commit>.", the App's page says nothing changed, and yet the scheduled tasks of the release it went back to are on.
- **Check:** the error names a failure to write Hatchabot's own record (its database) just after the tasks were put on.
- **Cause:** a failure after the tasks were switched pointed the App back at the release it was leaving, with the other release's tasks left on, and said it was unchanged.
- **Fix:** upgrade: such a roll back then waits on the App's page with two choices, use the release it went back to, or stay on the one it had; either settles the tasks. Before that, install the App again on the release you want.
- **Fixed in:** `v2.193.0` (HB-1311).
- **Code:** `src/orchestrator/apps/apps.ts` — `switchTo`

### "Put its scheduled tasks back" stays held after the new App release's folder is gone
- **Symptom:** after an App's replacement whose old tasks would not go back on, "Put its scheduled tasks back" keeps holding with "The hatchabot.json of <app> <commit> cannot be read, so whether its scheduled tasks are off cannot be told, so it is not as it was before: use the new release, or go back to the previous one …", even though the new release's folder was removed from the agent.
- **Check:** the new release's folder under the App's `releases/` in the agent is gone, and none of its tasks are on.
- **Cause:** a release folder that is gone and a manifest that could not be read were taken as the same, so either held.
- **Fix:** choose "Go back" on the App's page: it takes the new release's tasks off and puts the old App's back. Upgrading does not settle an operation already held this way with "Use the new release" and "Go back"; "Go back" is its way out after upgrading too. From this release, a folder gone for good is told apart, and with none of the new release's tasks on, the old ones are put back and it settles by itself.
- **Fixed in:** `v2.193.0` (HB-1199).
- **Code:** `src/orchestrator/apps/appOperations.ts` — `tasksBackAgain`; `src/orchestrator/apps/apps.ts` — `releaseManifestState`, `settledAppJobs`

### An App's Update or roll back fails with "The install did not finish"
- **Symptom:** pressing Update, Roll back or Stop app on an App fails with "The install did not finish: …", although nothing was being installed.
- **Check:** the rest of the message names a failure outside the App's own rules: a database write, a machine that stopped answering.
- **Cause:** every App route worded such a failure as an install's.
- **Fix:** nothing more than the message says: read what follows "did not finish:" for what failed and where the App is now. From this release it starts "The update did not finish:", "The roll back did not finish:", "Stopping the app did not finish:", "Reading the app did not finish:" or "Saving it to install later did not finish:".
- **Fixed in:** `v2.193.0` (HB-1573).
- **Code:** `src/api/data/appRoutes.ts` — `appFail`

### An app change fails to save its final record and stays busy without recovery choices
- **Symptom:** an app install, update or rollback fails with a database write error after changing its files or tasks, and the operation remains running with no recovery buttons.
- **Check:** compare the operation's last recorded step with the app error; a final record write failed after the runtime steps finished. On an older release, restarting Hatchabot exposes the interrupted operation's recovery choices.
- **Cause:** the final app-record write ran outside the failure handler and after recovery staging could be discarded (HB-1575).
- **Fix:** resolve the database write problem and use the operation's recovery choices. The fix commits the app record and completed operation together before discarding staging; a failed final write enters recovery while the previous configuration is still available.
- **Fixed in:** `v2.196.0` (HB-1575).
- **Code:** `src/orchestrator/apps/agentApps.ts` — `recordAppChange`, `appOpFailed`; `src/orchestrator/apps/apps.ts` — `installRelease`, `switchTo`; `test/apps.test.ts`

### A waiting app install went in with a password or key given to another request, or says "The value for … is no longer stored"
- **Symptom:** an agent made "from a repo" (or given Install when ready) had a second request made for it while the first waited. The App that went in uses an app password or key typed for the other request, or the agent's page says "Its app could not be installed" with "The value for app_password is no longer stored; install it again and give it."
- **Check:** the second request did not save (it failed with a database error such as `SQLITE_FULL`, or Hatchabot restarted as it was saved), or a second Hatchabot process wrote the same database; the agent's Setup log shows `app.pending` for both requests.
- **Cause:** every waiting request of an agent kept a secret field in one place in the secret store (`app-pending/<agent>/<key>`). A save that stored its value and then failed to write its request left the request already waiting with that value; and with a second writer, forgetting a request deleted a newer one's value, the start's move of old plain-text values wrote an older password over it, and a run could read the newer one's in place of its own.
- **Fix:** upgrade, then give the install its values again: Install when ready on the agent's page, or `hatchabot app install <agent> <dir|url>`. Since HB-1735 each request keeps its secrets in a place of its own, written before its request and deleted only once its request is gone; what a save cut off stored is swept at the next start. Values an older release stored in the shared place are still read, and deleted with their request.
- **Fixed in:** `v2.205.0` (HB-1735).
- **Code:** `src/orchestrator/apps/appPending.ts` — `stashPendingSecrets`, `pendingSecretRef`, `pendingSecretRefs`, `dropAppPending`, `stashOldPendingSecrets`; `src/orchestrator/apps/agentApps.ts` — `savePending`, `runPendingOnce`; `src/store/store.ts` — `sweepOrphanAgentSecrets`

### After `hatchabot app install` failed, the agent's page still says "Installing its app from … once it is running…"
- **Symptom:** an agent made "from a repo" was running with its app still waiting; an App was then installed on it directly (`hatchabot app install`, or Run an app from a repo on a page read before the request was saved) and that install failed. The page goes on saying it will install its app once it is running, offers no Try again, and nothing installs it until Hatchabot restarts.
- **Check:** `hatchabot app status <agent>` shows no app, the agent's page shows the waiting install with no error, and its Setup log shows the direct install's failure (`app.test_failed`, or the install's error) with no `app.install_failed` after it.
- **Cause:** a direct install retires the request waiting when it began once it is in, and runs one saved while it ran; when it failed, the request it began over was left as it was, with no failure on it, so only the next start ran it.
- **Fix:** restart Hatchabot to have it tried, or install the app you want directly once the cause of the failure is fixed. From this release the waiting request is marked at once: its page says "Its app could not be installed" with "Not installed: while this waited, an install of … was started on it directly, and it failed: …", and **Try again** installs it. It is not run in the direct install's place, which was your choice over it, and it is settled before the direct install lets the agent go, so a run of it under way (reading its repo, or waiting for the agent) finds it failed once it holds the agent and ends there: it does not install it after (or over the app that just went in). A direct install that took the agent and then asked you to confirm a second copy on one account (its mailbox filled from a default) marks it too: "Not installed: while this waited, an install of … was asked for on it directly and waits for you to confirm a second copy on one account. Try again to install this one instead." A request that already failed keeps its own failure; a direct install refused before it took the agent (the agent busy, or a second copy on one account in the values you gave) leaves it as it was.
- **Fixed in:** `v2.205.0` (HB-1736).
- **Code:** `src/orchestrator/apps/agentApps.ts` — `installNow`, `failedOver`, `retryPending`; `web/app/sheet.js` — `v2LoadApp`

### A started, woken or rebuilt agent's app does not go in: its page keeps saying "Installing its app from … once it is running…"
- **Symptom:** an agent's app was asked for while it was stopped or asleep (a new agent "from a repo" stopped before its setup's end ran it, a request saved on a stopped agent, an Unarchive), or while it was busy with other work. The agent is started with **Start**, woken, or rebuilt, and runs, but its App row goes on saying it will install its app once it is running, with no Try again, until Hatchabot restarts.
- **Check:** the agent is running; its page shows the waiting install with no error; its Setup log has no `app.installed` or `app.install_failed` since the start; restarting Hatchabot installs it (the start's sweep runs it). From the release that fixes it, a gateway that did not answer in time logs `app.install_failed` with "Not installed: the agent's gateway did not answer within two minutes of its start", and the page offers Try again: that is not this problem, but the gateway (look at the agent's own log).
- **Cause:** only setup's end and Hatchabot's own start ran a waiting install. A plain Start, a wake, a restore and a rebuild did not, and a run that found the agent busy (with what a start runs beside it: its AGENTS.md sections, its template tasks) was skipped with nothing said.
- **Fix:** upgrade. On an older version, restart Hatchabot while the agent runs: its start's sweep runs the waiting install. From this release what follows a start, a wake or a restore runs it once the agent's gateway answers (its task list is read from the gateway, so an install at once failed while it was starting), and so does the end of a rebuild that leaves the agent running; one that failed before waits for **Try again**. The wait goes on while the gateway is still starting (a container Docker restarts while it boots); one that does not answer within two minutes of the start, the agent still running, fails the install: the page says "Not installed: the agent's gateway did not answer within two minutes of its start. Try again once it answers." with **Try again**, and the Setup log has `app.install_failed` with that text. A run that finds the agent busy (a restore still finishing, other work of the start) waits for that work and runs after it; if the agent is busy every time it is tried (five waits of up to 30 minutes), the page says "Not installed: the agent was busy with other work every time this was tried. Try again once it is free." with **Try again**. A Stop while it reads its repo leaves it waiting, not failed, for the next start.
- **Fixed in:** `v2.205.0` (HB-1737).
- **Code:** `src/orchestrator/lifecycle/afterStart.ts` — `clearPinsWhenUp`, `gatewayAnswers`, `failUnanswered`; `src/orchestrator/lifecycle/rebuildQueue.ts` — `kickRebuild`; `src/orchestrator/apps/agentApps.ts` — `runPendingApp`, `runPending`, `heldBack`, `runPendingOnce`

### A moved, imported, adopted or found-running agent's app does not go in: its page keeps saying "Installing its app from … once it is running…"
- **Symptom:** an agent with a waiting app install comes up by another way than Start, a wake, a restore or a rebuild: Hatchabot's check finds its container running while its record said stopped, setting up or rebuilding (at Hatchabot's own start too); a move to another machine finishes, or is undone and the agent started here again; a full copy is restored running; an adopt starts it again, or one a restart cut off finds it still running; a **Download** whose copy failed starts it again; an archive a restart cut off is undone and starts it again; the Hatchabot agent is restarted for a new tool list, or a while after Hatchabot's start because its container started before the door it asks for its tools; or an owner's Start a restart cut off is found to have taken (by the start or a budget pass). Or the Hatchabot agent's restart for its tools at Hatchabot's start does not happen (its runtime refused, or did not answer), whether or not anything else was owed it. It runs, but its App row goes on saying it will install its app once it is running, with no Try again, until the next Start or a restart of Hatchabot.
- **Check:** the agent is running; its page shows the waiting install with no error; its Setup log has no `app.installed` or `app.install_failed` since it came up; restarting Hatchabot installs it (the start's sweep runs it).
- **Cause:** HB-1737 gave what follows a start (its waiting install among it) to Start, a wake, a restore, the owed start and a rebuild's end. The check that finds a container running, a move, an import, an adopt, a failed download's restart, an undone archive, the Hatchabot agent's tool refresh and a cut-off Start's settle each mark the agent running themselves, without it. The check at Hatchabot's own start, before its pass over interrupted work began, left the agent to that pass, which ran only what its record owed (and the waiting install), not the rest of what follows a start (its memory limits, web chat guests, Google accounts, access overview).
- **Fix:** upgrade. On an older version, Stop and Start the agent, or restart Hatchabot while it runs. From this release each of those hands the agent to what follows a start, which runs the waiting install once the agent's gateway answers (or marks it with Try again if it does not answer within two minutes), as for a Start. An agent the check at Hatchabot's own start marks running, or whose owner's Start the start finds took, gets all of what follows a start once from the start's pass over interrupted work, its waiting install among it, once its own operations are settled. One that is brought up that way at the start and is owed what follows a start by its record as well (an archive a restart cut off, undone; the Hatchabot agent restarted for its tools) has it once, not twice. The Hatchabot agent restarted a while after the start (its tools asked for before the door opened) has it too, and one the start meant to restart for its tools but did not (its runtime refused or did not answer) has from the start's pass what that restart would have given it, or, owed nothing else, its waiting install once its gateway answers (a container that restart stopped and could not start again is not sent it: the install waits, unfailed, for the next start). Also from this release: when the database refuses that two-minute mark (locked or full), Hatchabot's journal warns `app.pending_mark_failed` and the request stays waiting, so a later Start or restart runs it; and when what follows a start cannot even begin (the database refuses its first reads), the journal warns `after_start.failed` and the move, import or adopt that brought the agent up is kept, not undone.
- **Fixed in:** `v2.205.0` (HB-1756, HB-1783).
- **Code:** `src/orchestrator/lifecycle/reconcile.ts` — `reconcileAgents`; `src/orchestrator/lifecycle/afterStart.ts` — `startHooksFor`, `failUnanswered`; `src/orchestrator/transfer/moveHost.ts` — `completeOnTarget`, `putBack`; `src/orchestrator/transfer/migrate.ts` — `undoSource`; `src/orchestrator/transfer/transfer.ts` — `importAgentInner`; `src/orchestrator/transfer/adopt.ts` — `copyIn`, `startAgain`; `src/orchestrator/transfer/transfer.ts` — `exportAgent`; `src/orchestrator/lifecycle/archive.ts` — `resumeArchive`; `src/orchestrator/ops/opsToolsRefresh.ts` — `refreshOpsAgentTools`, `toolsRestartOwed`, `lookForManagersThatAskedWithNoDoor`; `src/orchestrator/usage/budgets.ts` — `runBudgets`; `src/orchestrator/lifecycle/bootRecovery.ts` — `resumeBootOperations`; `src/api/bootManagement.ts` — `markedRunning`, `markedBeforePass`; `test/afterStartPaths.test.ts`

### A waiting app install went in as a second copy on one account without the question
- **Symptom:** an agent's waiting app install, run once the agent was running, put a second copy of an app on an account another agent's copy already uses, without asking to confirm a second copy on one account.
- **Check:** the request was saved through the API (`POST /v1/agents/:id/app/pending`) with a value named `__allowShared` among its values, not with `allowShared: true` beside them; the agent's Setup log has `app.pending` and then `app.installed`.
- **Cause:** a waiting request kept every value it was given, and its run read the owner's yes to a second copy from a value of the same name. Only the agent's owner who also owns the machine can save one, and that caller may say yes anyway, so nothing was reachable that was not already allowed.
- **Fix:** upgrade. From this release a waiting request keeps only the app's own values: one whose name starts with `__` is dropped as it is saved, and only `allowShared: true` given beside the values is the owner's yes. A request an older release saved this way still holds the value until it runs or is saved again: Install when ready on the agent's page saves it again without it.
- **Fixed in:** `v2.205.0` (HB-1755).
- **Code:** `src/orchestrator/apps/appPending.ts` — `appOwnValues`, `ALLOW_SHARED`; `src/orchestrator/apps/agentApps.ts` — `savePending`

### A new agent made from a repo has instructions in SOUL.md that do not match the App it runs
- **Symptom:** an agent made with **New agent → run an app from a repo**, or `hatchabot app create`, from a branch or `HEAD` runs commands its SOUL.md does not describe, or SOUL.md names commands the App does not have. Its App row offers no new instructions, and a later Update between two releases with the same text says nothing either.
- **Check:** compare the App's commit (the agent's page → App, or `hatchabot app status <agent>`) with the commit the branch pointed to when the agent was made: the branch moved on (a push, or a commit in the folder) between reading the repo and the first install, which waits for the agent's setup, and across a restart of Hatchabot.
- **Cause:** creation wrote SOUL.md from the repo as it was read, then asked for the install by source and ref; the install looked the ref up again when it ran, and installed where the branch had moved to.
- **Fix:** upgrade. On an older version, replace the App notes in SOUL.md with the `chat` of the `hatchabot.json` at the installed commit. From this release the page and `hatchabot app create` send the commit they read with the install, and that commit goes in (by the waiting request after a restart too) whatever the branch points to by then; the App keeps the branch for **Update**, which offers the new instructions when they change. **Try again** on a waiting install that failed installs that same commit again, not a newer one (see "A new agent's page says "Its app could not be installed""). The branch is still held to a ref's rules when the install is asked for: one that no longer names a commit (a deleted branch) is refused with `No commit "<ref>" in the repo.`, as before. If the commit read is no longer in the repository (its history rewritten and cleaned), nothing is installed. The CLI, the waiting install's failure, and the page when it saves the install say "Commit …, the one read when this install was asked for, is no longer in …"; the page says `No commit "<the commit's id>" in the repo.` instead when the app's instructions name `{app_dir}`, `{agent}` or the like, which it reads again at that commit before it makes the agent. **Try again** fails the same way: cancel the waiting install and use Run an app from a repo on the agent, or read the repo again and create the agent again. Not yet fixed on one path: when `hatchabot app create` finds the agent not running at the end of its setup (it waits for a Telegram bot, for example), it prints `install with: hatchabot app install "<name>" <dir|url>`; that install takes what the branch points to then, not the commit read, so compare the App's instructions with SOUL.md after it.
- **Fixed in:** `v2.211.0` (HB-1939).
- **Code:** `src/orchestrator/apps/apps.ts` — `resolveRequested`, `refCommit`; `src/orchestrator/apps/agentApps.ts` — `installFromSource`, `savePending`, `runPendingOnce`; `src/store/appPendingStore.ts` — `getAppPending`, `setAppPending`; `src/api/data/appRoutes.ts`; `web/app/sheet.js` — `appGo`; `src/cli.ts`

### The command `hatchabot app create` says to run installs another release of the App
- **Symptom:** `hatchabot app create "<name>" <repo> --ref v2 …` ends with "… is <state>; install with: hatchabot app install …" (its agent waits for a Telegram bot, say), and running that installs the App's newest code, or asks for settings you had given.
- **Check:** the command it printed has no `--ref`; `hatchabot app status <agent>` shows another commit than the ref you asked for.
- **Cause:** the printed command left out the ref and the settings of the one you ran.
- **Fix:** run it with the same `--ref` and settings; on an agent that has the App already, `hatchabot app update <agent> --ref <ref>`. After upgrading, the printed command has the ref, and each setting by its name (`key=…`, never the value).
- **Fixed in:** `v2.212.0` (HB-1939).
- **Code:** `src/cli.ts`; `test/cliCommands.test.ts`
