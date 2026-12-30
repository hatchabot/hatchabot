# Apps in agents: deploy a codebase into a Hatchabot agent

*Status: phase 1 (server + CLI) shipped in 2.144.0 and phase 2 (the web app) in 2.145.0, 2026-10-07. Phase 2: the web app's
"New agent → From a repo" and an agent's App section with Update. Phase 3:
sharing (a template that carries the manifest).*

Some agents are mostly a program: a loop that reads mail, keeps records and
sends replies, with a model only where judgement on free-form input is needed.
Calendar Helper is the first: rewritten from an AI agent that ran at about $1,700
a month at API prices (about $2,700 with its QA agent) into a Python program that costs cents, it runs
inside an ordinary Hatchabot agent as a scheduled command. This is how any such
codebase gets deployed, updated and rolled back from Hatchabot.

## The idea

- **The code is the app; the agent is its home.** The agent's container gives
  it a place to run, its owner's connections (Google), its AI source (so a
  Claude subscription works, no API key), Telegram for notices, and a chat that
  can run the app's commands for its owner.
- **Use the model as little as possible.** Decisions live in code. Where the app
  needs judgement on free-form input it calls
  `openclaw infer model run --agent <id> --local --model … --json --prompt …`
  inside the container: one call, none of the agent's instructions loaded,
  billed to the agent's AI source. Not a ban; a budget.
- **No AI turn in the loop.** The app's loop is an OpenClaw *command* task: a
  plain command on a schedule (`openclaw cron add --command-argv …`). Idle
  minutes cost nothing.

## The manifest: `hatchabot.json` at the repo root

```json
{
  "app": "calendarhelper",
  "name": "Calendar Helper",
  "description": "Schedules meetings and runs board votes by email.",
  "model": "claude-haiku-4-5",
  "chat": "You are the owner's control panel for {name}. Run `cd {app_dir} && {env} python3 -m msched status` …",
  "test": ["python3", "-m", "unittest", "discover", "-s", "tests"],
  "env": { "MSCHED_HOME": "{data_dir}" },
  "tasks": [
    { "name": "tick", "every": "1m", "command": ["python3", "-m", "msched", "tick"], "timeoutSeconds": 300 }
  ],
  "config": {
    "file": "config.json",
    "fields": [
      { "key": "mailbox", "label": "The app's email address", "type": "email", "required": true },
      { "key": "mode", "label": "off, shadow, pilot or live", "default": "shadow" },
      { "key": "openclaw_agent", "from": "agent.openclawId" },
      { "key": "telegram_account", "from": "agent.telegramAccount" },
      { "key": "owner_telegram", "from": "owner.telegram" },
      { "key": "timezone", "from": "host.timezone" }
    ]
  },
  "connections": [{ "kind": "google", "purpose": "the app's mailbox", "field": "mailbox" }]
}
```

- `app`: a short id (`[a-z0-9-]`), the folder name inside the agent.
- `test`: run inside the agent against the new release before it goes live,
  with `{data_dir}` set to a staging folder that holds only the new config
  (never the live data); a failure stops the install or update and leaves the
  running version and its config alone.
- `tasks`: OpenClaw command tasks, named `<app>-<name>`, re-synced on every
  install, update and rollback. `every` (`1m`, `15m`, `1h`) or `cron`. Only
  the names the app's manifests make are its own: another task whose name
  merely starts with `<app>-` is left alone, and so is one of the exact name
  that is not a command task (a reminder of the owner's).
- `env`, `command`, `chat`: placeholders `{app_dir}` (the live release),
  `{data_dir}`, `{agent}` (the OpenClaw agent id), `{name}`, `{env}` (the env
  as `K=V …`). Creating an agent from an App fills in `chat` for its
  SOUL.md, using the description when expanded chat is empty. Installing an
  App on an existing agent offers these instructions on its App row. After **Update** or **Roll back**, the row shows the new
  instructions if the expanded text changed. Use **Copy** to replace the App
  notes in SOUL.md, or remove the old notes if the release has none. Choose
  **Dismiss** when finished. The notice survives later releases with the same
  text. At the public address, **Show instructions** asks for a fresh second
  factor when needed. **Update** reoffers the installed text only while the
  configured ref still points to the installed commit. After a rollback, the
  ref may point to the release you just left. To request the installed commit
  explicitly, run `hatchabot app update <agent> --ref <installed-sha>`, then
  read the notice in **Overview → App**. Hatchabot leaves edits to the agent’s
  instructions to you.
- `config.fields`: written to `{data_dir}/<file>` as JSON. A field is asked for
  (`required`, `default`) or filled by Hatchabot (`from`). Values already in the
  file are kept on update; new fields get their defaults. A value given as empty
  (`key=`) clears an optional field (`""`, `[]` for a list, `null` for a number or
  switch); left out, the value it has stays. A value must fit its `type`
  (`number`, `bool`, `list`, `email`), or the install is refused. A `required`
  field filled by Hatchabot stops the install when Hatchabot has nothing to
  fill it with (e.g. `owner.telegram` before the owner links Telegram). What
  Hatchabot fills is held to the field's `type` like a value given (a `list`
  gets one item, a `number` filled from `owner.telegram` the number); one
  that does not fit stops the install. The file keeps what was filled when it
  was installed: after the fact changes (the agent's bot, Telegram linked later),
  the running agent’s App row says **Update needed**. Press **Update**. On the same commit it rewrites those fields and says which. A
  `list` given as items has them trimmed and blanks dropped, as `a, b` is. `"secret": true`
  marks a password or key: the dialog asks for it in a hidden box, never
  filled in, and a new agent's install that waits for the agent to be ready
  keeps it in Hatchabot's secret store, not in the database, until it goes in.
- `connections`: what to attach before it runs; `field` names the config value
  that says which account (here the mailbox's Google login).

## Inside the agent

```
~/.openclaw/apps/<app>/
  releases/<sha>/     one folder per installed commit (the last 3 are kept)
  current -> releases/<sha>
  data/               config.json, the app's database: never touched by updates
  staging/<sha>/      the new config while its tests run (gone after)
```

## Install, update, roll back

1. Hatchabot reads the source **on the host** (only the machine's owner can do
   this; it uses the host's paths and git credentials): a local repo folder
   (`~/calendarhelper`) or a git URL (cloned into
   `~/hatchabot-data/app-sources/`). It resolves the ref (default `HEAD`) to a
   commit and reads `hatchabot.json` from that commit. The code is limited to
   100 MB (as a tarball): **Inspect** already refuses a commit over it, before
   the dialog makes an agent or attaches an account. It counts the most the
   tarball can be from the commit's file list, and packs it to be sure when
   that is over the limit or attributes can change it (a `.gitattributes` in
   the commit, or the repository's own `info/attributes`, which a linked
   worktree shares with its main one).
2. It copies `git archive <sha>` into `releases/<sha>` on the agent's volume,
   unpacked beside it and moved in whole (an unpack that fails leaves
   nothing). Only the repository's own attributes shape what is packed: this
   machine's git settings and attributes files (`core.autocrlf`, `core.eol`,
   `~/.config/git/attributes`, `/etc/gitattributes`) do not change it.
3. It stages the new config (asked + filled values, keeping existing ones) in
   `staging/<sha>/`; the live `data/config.json` is not touched yet.
4. It runs `test` in the new release, with the app's env and `{data_dir}` at
   the staging folder. Fails: stop here; nothing live has changed.
5. It switches: the staged config into `data/` (the old file kept aside), then
   `current` at the new release (atomically).
6. It re-syncs the tasks: the new ones are added first, then the old ones
   taken off.
7. It clears out older releases (it keeps the newest three, and always the
   live one and the one before it; only folders named as a release, by their
   commit's first 12 hex digits, are counted or removed, and unpacks left
   half done, `<release>.tmp`, go too), then records the
   app, source, commit and previous commit for the agent. A clear-out that
   fails is only logged (`app.prune_failed`): the install stands.

A failure in step 5, or in step 6 before the new tasks are on, puts
everything back: `current` at the previous
release, its config to the byte (or no config, on a first install), and its
tasks (new ones taken off, old ones already removed re-added from the previous
release's `hatchabot.json`). The tasks are put back by listing what the agent
has, not by what each add or removal answered (one can take effect and still
answer an error), and listed again to confirm. The record is only written in
step 7, after the clear-out, so the agent, its tasks and the record agree
either way; when the
tasks cannot be confirmed (the list cannot be read, or a job will not come off
or go back), the error says so and what to check (`openclaw cron list --all` in the
agent's console). When `current` or the config cannot be put back, the staging
folder (the config it replaced, and the new one) is kept and the operation
waits on the agent's page for **Use the new release** or **Go back to the
previous one**, as after a restart. The page says "the running version is
unchanged" only when the server says so (`unchanged` in the error).

Once the new tasks are on, nothing is put back: putting back only the
release and its config would leave the new tasks running the old code. A
failure from there (recording that the tasks are on) leaves the new release,
its config and its tasks as they went on, and the operation waits on the
agent's page for **Use the new release** or **Go back to the previous one**;
the error names the tasks that went on and the step that failed, and never
says the running version is unchanged. Going back puts back the previous
release, its config and its tasks.

**One copy per account.** An install is refused (409) when another live agent
already runs the same app on the account its values name (the mailbox): two
copies would both answer every email. What the other copy runs on is read
from its config in that agent; one not running, or whose config cannot be
read, counts. The dialog warns first; `allowShared`
(the dialog's confirmation) overrides it. It is judged on the config the app
would run with (the values given, the agent's existing file, the manifest's
defaults), for installs, updates and new agents from a repo alike; an update
is refused only for an account it adds, not one already confirmed. Installs of
one app on one account run one at a time. An install or update is judged on
the agent's app as it was when it was asked: when another install, update or
Stop app finished while it read its source, it is refused ("Its app changed
meanwhile"), and the later change stands.

Replacing an app with another takes the old app's tasks off first and, if the
new one fails, puts them back as they were (one you had turned off stays off;
the operation records which, so a restart puts them back the same way). Taking
them off is part of that too: when only some come off, they are all put back.
When they cannot all be put back and nothing of the new app was left, the
operation waits on the agent's page for **Put its scheduled tasks back**, as
after a restart; when the new app is still switched on as well (its own
switch back failed), it waits for **Use the new release** or **Go back to
the previous one**: going back puts the old app's tasks back too, and using
the new release takes them off again (they went back on when the new app
failed), so the two apps' tasks never run side by side. When the new app's
tasks went on before the failure, the old app's stay off and the error says
so; going back puts them back. When
the new app's own tasks could not be confirmed off, it fails, saying what is
left: check the agent's task list.

**Update** is the same from step 1 with a newer commit; **rollback** points
`current` back at the previous release and re-syncs its tasks (if they cannot
be scheduled, it stays on the release it had). A switch whose answer is lost
is judged from the link itself; when the release and the record cannot be
brought back together, the roll back waits for your choice on the agent's page.

## Commands

```
hatchabot app inspect <dir|url> [--ref <ref>]      the manifest and what it will ask
hatchabot app install <agent> <dir|url> [--ref <ref>] [key=value …]
hatchabot app create <name> <dir|url> [--profile <source>] [key=value …] [--no-telegram]
hatchabot app update <agent> [--ref <ref>]
hatchabot app rollback <agent>
hatchabot app status <agent>
```

`app create` installs the commit its inspection read, even if the ref has
moved on while the agent was set up, so the agent's SOUL.md and its code are
one release; the App keeps `--ref` (or `HEAD`) for `app update`. When the
agent is not running at the end of its setup (it waits for a Telegram bot,
for example), `app create` stops and prints an `app install` command instead:
that install takes what the ref points to then.

API: `POST /v1/apps/inspect`, `GET|POST|DELETE /v1/agents/:id/app`,
`POST /v1/agents/:id/app/update`, `POST /v1/agents/:id/app/rollback`, and
`POST /v1/apps/shared-check` (`{app, connectionId, agentId?}`: the agents whose
copy of the app runs on that account, as the install's own check reads them;
the install dialog asks it before "Install it here anyway?").
`…/app/rollback` takes an optional `from` and `to`, the release that runs and
the one before it as the caller knows them: when they are others by now it
changes nothing and answers 409.
`POST /v1/agents/:id/app` and `…/app/pending` take an optional `commit` (a
full commit id, as Inspect's `sha`): that commit is installed whatever the ref
points to by then, a waiting install's **Try again** included, and the ref is
kept for Update. The ref is held to its rules all the same (its form, and that
it names a commit now). A commit no longer in the repository installs nothing
and says so; left out, the ref is looked up when the install runs.

## In the web app

- **New agent → "run an app from a repo"** (the machine's owner): give the
  folder or git address, read it, pick the Google account it needs (the
  mailbox follows the account), fill in what it asks for, Create. The account
  is attached before the agent first runs; into a running agent, an account
  that cannot be set up in it stops the install. The dialog says whether the
  app can send mail from it: an account the agent has already keeps its "no
  send", one attached here for the first time may send. The agent
  is made with the app's name, chat and model (the ⭐ default AI source unless
  another is picked), and Hatchabot installs the app
  as soon as the agent is running (`POST /v1/agents/:id/app/pending`, run when
  provisioning finishes), so closing the browser does not lose it. It installs
  the commit the dialog read, even if the branch moves on before the agent is
  ready or Hatchabot restarts, so the agent's SOUL.md and its code are one
  release; **Update** follows the branch from there. A second
  request replaces a waiting one, and goes in after one already running. A
  direct install of an app retires a waiting one, and so does Stop app. Use
  **Cancel install** on a waiting install, even before setup finishes or while the agent
  is stopped. Cancelling a waiting replacement keeps the installed App. API
  clients use the row’s `pending.requestId` for **Try again** (POST it as
  `requestId` to `/app/pending`) or **Cancel install** (DELETE the App with
  `pendingOnly=true` and `requestId`). If the request changed, reload the row.
- **The agent's page → App**: which app, which commit, from where, and whether
  its tests passed, with **⬆ Update** (the newest commit; its tests run first
  and the running version stays if they fail, with their output shown),
  **↩ Roll back** and **Stop app**. An agent without one offers "Run an app
  from a repo…". An app stopped there keeps its settings and data in the
  agent: run again, it has them still, except those changed in the dialog. A
  failed install from a new agent shows why, with Try again. After a backup of
  the agent is restored, the row shows the release that came back with it, and
  the restore says so.

## Writing an app for this (what to tell Claude Code)

Give the codebase's Claude Code session this, adjusted:

> Make this codebase deployable as a Hatchabot app (see ~/hatchabot/docs/apps-in-agents.md):
> it runs headless inside the agent container (Debian, Python 3.11, Node 22),
> standard library or vendored dependencies; decisions in code, and the model
> only where judgement on free-form input is needed, through
> `openclaw infer model run --agent {agent} --local` with validated fixed-shape
> output; a CLI with a `tick`-style command run every minute by a command task,
> with a lock so runs never overlap; config and data in `$APP_DATA` (never the
> repo); owner notices through `openclaw message send`; modes off / shadow /
> pilot / live; unit tests with fakes, a prompt check against the real model,
> and a live end-to-end script for pilot mode; AGENTS.md and a knowledge pack;
> and a `hatchabot.json` manifest.
