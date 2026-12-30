# Moving an agent between machines

An agent is portable as a single `.hatchabot` file: its memory and workspace
files, its members (including revoked ones), its Telegram bot identity, and
hints about the AI it ran on. Import re-provisions it against the *target*
machine's own AI source and host — so an agent can move from a subscription
laptop to an API-key server and keep its mind.

## Adopting an agent you built by hand

If you already run OpenClaw agents outside Hatchabot, you can bring one in
without retyping anything. In the web app, open **New agent → "Already built one
in OpenClaw? Bring it in →"**, point it at the workspace folder, and it shows a
preview (what will copy, what's skipped, the bot it already owns) before you
confirm. Or from the command line:

```sh
hatchabot adopt ~/.openclaw/workspace-garden-advisor "Garden Advisor"
```

Either way it shows what it found, creates a managed agent (asking for a
BotFather token if the pool is empty), and copies the **entire** workspace — not
just SOUL/AGENTS/MEMORY, but IDENTITY.md, USER.md, TOOLS.md and whatever domain
files the agent has accumulated, because that is usually where its real
knowledge lives.

Excluded on purpose:

- session databases (`openclaw-agent.sqlite*`) and credential files
  (`auth-profiles.json`, `auth-state.json`) — the new agent gets its own;
- build artifacts (`node_modules`, `venv`, `__pycache__`, and friends) —
  they are compiled for the host they were built on, with absolute paths
  baked in, so copying them into a container gives you broken binaries
  rather than a working agent. Adopt names what it skipped.

The size guard exists because of that last point: one real workspace here
was over a gigabyte across 20,000 files, nearly all of it a Python `venv`
sitting next to 800 KB of actual notes. If what remains after skipping
artifacts is still over the limit (750 MB or 20,000 files), adopt refuses
and points you at folder sharing — bulk data
belongs in a folder the agent *reads*, not in a copy the agent *owns*:

```sh
hatchabot folders "Garden Advisor" add ~/condo-documents
```

### Without Telegram

An agent doesn't need a Telegram bot: its web console is a full chat.

```sh
hatchabot adopt ~/.openclaw/workspace-garden-advisor "Garden Advisor" --no-telegram
```

brings it in web-only. You talk to it from its icon in the web app, it costs
no bot slot, and a bot can be attached later. In the web adopt flow this is
**"No Telegram for now"**. It is ticked by default when the workspace has no
bot of its own, and an agent without a bot can be ticked in the list of
agents found on the machine.

### Reuse the bot it already has

Telegram caps one account at about **20 bots**, which is the real limit on how
many agents you can run — not CPU or memory. A workspace you are adopting
almost always already owns a bot, so:

```sh
hatchabot adopt ~/.openclaw/workspace-meal-planner "Meal Planner" --reuse-bot
```

takes that bot over. It costs no new slot, and everyone who already messages
`@MealPlannerBot` keeps the same conversation instead of being handed a stranger.
The people on its allowlist come across as members too, so nobody — including
you — has to pair with an agent they were already talking to. (In the web
adopt flow this is the **"Take over its bot, Telegram account “…”"** checkbox, on by
default: the account as OpenClaw's config names it, which need not be the bot's @name.)

Because a Telegram bot may only be polled by one process, adopt refuses while
the old instance still has that bot switched on, and tells you how to hand it
over:

```sh
openclaw config set channels.telegram.accounts.MealPlannerBot.enabled false
systemctl --user restart openclaw-gateway   # on Linux
openclaw gateway restart                    # on a Mac
```

The restart line is the gateway restart Hatchabot itself uses when it hands a
bot over: on Linux, OpenClaw's systemd user unit (`openclaw-gateway`, or the
one `HATCHABOT_OPENCLAW_GATEWAY_UNIT` names); on a Mac, OpenClaw's own
command, since launchd runs its gateway there.

It checks the old instance's own config for this, not Telegram: a poller
resting between long-polls is indistinguishable from no poller at all, so
asking Telegram can confirm a conflict but can never rule one out.

**The original is only ever read.** It keeps working until you retire it, so
you can compare the two. One rule: do not point both at the same Telegram
bot, or they will fight over every message — Hatchabot refuses to wire a bot
that already belongs to another agent, at the API and again at provisioning
time, because two pollers on one token is unrecoverable confusion rather
than a clean error.

If you recycle a bot from a retired agent, its Telegram display name stays
whatever BotFather knows. Send `/setname` to @BotFather to rename it, or the
new agent shows up under the old one's name.

## What happens to shared folders when an agent moves

Folder shares are *host paths*, and a path on one machine rarely exists on
another. They are therefore carried in the archive as a **declaration**, never
auto-applied, and since HB-1999 the agent arrives with none of them. Those the
destination has, and may share, wait on the agent's Data tab there for its
owner to add (read-only first); those it does not have are left out. The
move's outcome on the machine it left says both: how many wait on the other
server's Data tab, and which are not there. A missing folder no longer stops
the move (an older destination still refuses it). The agent never silently
reads a same-named folder that happens to hold something else.

The list of folders waiting is read from the agent's timeline, which keeps its
newest 200 lines: an agent left a long time with much going on loses it. Then
add its folders by hand on its Data tab. A folder still waiting travels on
with the agent's next move or Download in a list of its own, never as a folder
the agent has, so a machine on this release lists it again. A Hatchabot from
before HB-1999 (v2.210.0 and older) does not see that list at all: it neither
lists nor mounts those folders.

## One-step move between servers

If both machines run Hatchabot, register the destination once and move agents
with a single action — no files to shuttle.

On the **destination**: ⚙ Settings → Security → **Token for moving agents here**, and copy it. That token can move agents in and do nothing else — safer to keep on another server than a full **New token**.

On the **source**: ⚙ Settings → Advanced → Other Hatchabot servers → add its name, URL and that token.
Hatchabot checks the token works before saving it.

Then use **Move to another Hatchabot** in the agent's Advanced tab (under *Between servers*), or:

```sh
hatchabot servers                      # list registered servers
hatchabot rehost "Kitchen Helper" Desktop
```

What happens, in order:

1. **Preflight** — the destination is asked whether it *would* accept: is the
   agent id free, is that bot already wired to something there, does it have a
   host and an AI source. Nothing has changed yet, so a refusal costs nothing.
2. **Package & stop** — the agent is snapshotted and **stopped** here. From this
   moment nothing is polling its bot.
3. **Provision** — the destination brings it up and starts it. It is now the only
   copy running.
4. **Verify** — if it did not come up there, the move is undone.

After a successful move, the source copy stays **stopped**. Once you have
confirmed the agent works on the other machine, you can delete the source copy.

If the transfer times out, Hatchabot asks the destination about that move.
The destination records an arriving import before it appears in the agent
list. Before export the destination gives this move a one-use id. If the
agent is absent and the first delivery has not claimed that id, the source
can ask the destination to cancel it for this account. The destination records the cancellation before it replies
and refuses a late delivery with the same move id for 90 days. The source
checks that the receipt names this move and the account it asked at preflight.
If the destination has already expired the move history, the source stays
stopped. The agent may have moved onward even when the destination is empty.

If the destination cannot confirm the outcome, the source stays **stopped**.
This also applies when an older server can only show an empty agent list.
After a source restart, a failure under an older, reusable move id can refer
to a later delivery. Check the destination and any onward moves in Alerts.
Hatchabot asks again every ten minutes. Check the destination for the agent
and for an import in progress before choosing a recovery action in Alerts.
Choosing **It is not on … — keep it here** asks the destination to cancel the move.
If you find the agent on the destination or on a server it moved to, keep
that copy and choose **It is running on …**. If you cannot establish where
it went, leave the source stopped.

To block a queued delivery, disconnect the destination from the network and
restart Hatchabot there. Before reconnecting it, revoke the move token in
Settings → Security. Check Activity for unfinished imports and follow any
later moves. Confirm **I blocked delivery** only when you have checked that
there is no other copy. An inconclusive retry keeps this choice available.

## Moving by file instead

On the target machine (once):

```sh
git clone https://github.com/hatchabot/hatchabot.git hatchabot
cd hatchabot && ./scripts/setup-host.sh
# then open http://localhost:8080 and connect an AI source (⚙ Settings → AI)
```

Then, from anywhere:

```sh
# on the source (or remotely, with --url):
hatchabot download kitchen-helper --run-elsewhere -o kitchen.hatchabot

# copy the file over (scp, tailscale file cp, USB stick — it's just a file)

# on the target:
hatchabot restore kitchen.hatchabot
```

In the source agent's Advanced tab, choose **Download copy** → **A copy to run elsewhere**.
On the target, choose **New** → *open a .hatchabot file* — it takes any `.hatchabot` file, restoring a full
backup as the same agent or standing a shared template up as a fresh one.

## Moves run in the background — where to watch one

Since v2.156.0 a move to another machine, a move to another Hatchabot, importing
a full copy, and a restore from a backup or a snapshot run **on the server, in
the background**. Hatchabot checks what it can first — the other machine is not
this one, the agent can move, the backup holds it, the other Hatchabot says yes
— and a refusal is said at once, as before. Once it has begun, the page, the
command line and the Hatchabot agent are told so straight away, and you can
close the page or the terminal: it goes on.

Where to watch it:

- **The agent's tile and its page.** The ring and the **Working on** line read
  the operation: *Moving to Laptop runner — step 4 of 10, made on the other
  machine · 2 min*. The page reads it every 2 seconds while it runs, and a
  message says how it ended (✅ moved, ⚠ failed or undone, ⏸ waiting for your
  choice).
- **Activity**, at the foot of the home screen: one line per operation —
  *Moved to Laptop runner · 3 min*, red if it failed or was undone, amber while
  it waits for you. Open the line (it is a button) to see its steps. Each step
  is also in the agent's **Setup log**.
- **The command line.** `hatchabot move`, `rehost`, `restore <file>`, `import`
  (a full copy), `revert` and `backups restore` print a line per step until it
  ends, and exit 1 if it failed, was undone or waits for a choice. `--no-wait`
  returns at once; `hatchabot ops [agent]` lists operations (kind, status,
  step n/m, outcome, age) and `hatchabot ops recover <op-id> <action>` makes a
  held one's choice.

```sh
hatchabot move "Kitchen Helper" "Laptop runner"     # this machine ⇄ a runner
hatchabot backups restore "Kitchen Helper" 2026-10-08 --yes
hatchabot ops                                       # what is under way, and the last day's
```

Older scripts that expect the old answer can add `?wait=1` to the request: the
server then answers when it is over, in the old shape. The other Hatchabot's
side of a move between servers (`POST /v1/agents/restore`) still answers when
the agent is running there — the moving server reads the agent from that
answer — and runs in the background only when asked with `?async=1` (the
command line's `restore` does).

## Interrupted operations

A move takes minutes, and Hatchabot can restart in the middle of one: an
automatic upgrade, a crash, the machine rebooting. Since v2.154.0 every move
and every import writes down each step as it is done, and since v2.155.0 so do
restores, archives, rebuilds, app installs and a runner's image copy. Each step
is on this machine's disk before the next one begins, so a power cut here is
put right the same way. After a restart Hatchabot knows exactly where each one
stopped and puts it right on purpose:

| What was interrupted | What Hatchabot does after the restart |
|---|---|
| A move to another machine, while that machine was still getting the runtime image | Ends it as failed, with nothing changed: the agent was never stopped. Move it again |
| A move to another machine, before the agent was recorded there | Undoes it: removes the half-made copy there (if that machine answers), and starts the agent again where it was if it was running. If it will not start, the move ends as failed and says so: the agent stays there stopped, with Start and Rebuild open |
| A move to another machine, after it was recorded there | Finishes it: starts it there, settles its skills and memory index, then removes the old copy |
| A move to another machine that would be undone, when the machine it left no longer has the agent | Removes nothing. A copy known to be whole is used where it is; any other is left there, and the move ends as failed, naming both machines |
| An import (a file, or a move arriving from another Hatchabot) | Undoes it completely — a half-imported agent never starts. Import the file again |
| A move to another Hatchabot, after the agent was packed up | Keeps the source stopped after a confirmed arrival. Restarts a previously running source once the destination confirms closure for this move and account |
| A restore from a backup, before the copy of how it was had been saved | Undoes it: nothing was changed, and the agent is started again if it was running |
| A restore from a backup, after that copy was saved (to `restore-safety-<install's mark>/` beside the backups) | Its memory may be half-restored, so it stays **stopped** and waits for you: **Finish the restore** or **Put back the copy from before**. (If only the restart itself was left, it finishes by itself.) |
| A restore of a snapshot, part-way through its files | Waits for you: **Finish** or **Revert to the copy taken before** (the snapshot taken just before the restore). If none of its files had changed yet, or all had, it settles by itself |
| An archive, before its bot was given back | Undoes it: started again if it was running |
| An archive, after its bot was given back | Finishes it: archived, its container left stopped. Going back would need a new bot |
| A rebuild waiting its turn | Puts it back in the queue (unless the agent moved, stopped or was archived meanwhile) |
| A rebuild or a setup under way | Its container is up → its gateway is waited for, a few minutes at most, then the steps left run and it is running. The gateway stays away, or the container is stopped → stopped, **"The rebuild was interrupted — tap Retry"** (or "Setup was interrupted"). The outcome is on its record |
| An app install, update or roll back, before the switch | Nothing live changed: undone. Install or update again. (An install replacing another app had taken that app's scheduled tasks off; when they cannot be put back and confirmed, it waits for you: **Put its scheduled tasks back**) |
| An app install, update or roll back, during or after the switch | Compares the release the agent runs with Hatchabot's record: the same → done; different → waits for you: **Use the new release** or **Go back to the previous one** |
| Copying the runtime image to a runner | Marked failed: **Install image** again (Settings → Hosts says "interrupted", not idle) |

When Hatchabot cannot tell which way is right — the other machine or the other
server is not answering, or only you know which outcome you wanted — it does
not guess. The agent waits (stopped, except during a snapshot restore, where it
keeps running), shows under **Alerts**, and its page offers the choices, for example **Try again when
Laptop is back** or **Put it back on This machine**. A move to another Hatchabot
is asked about again every 10 minutes by itself. Until one of these is settled,
Start, Rebuild, Archive, Move and Delete say why they must wait, so two copies
can never answer the same bot.

A held operation comes **first under Alerts**, in its own *Waiting for your
choice* section, which cannot be cleared away. The Activity list shows each
operation as one line that opens to its steps, and the agent's Setup log shows
every step. A machine's own operations — copying the image to a runner, **Back
up now** — show in the Activity list too, to that machine's owner. The command
line and the Hatchabot agent can read them: `hatchabot ops`, `GET
/v1/operations?agentId=…`, and the agent's `list_operations` and
`recover_operation` tools.

## Rules of the road

- **The file is a credential.** A copy to run elsewhere can carry the agent's Telegram bot token
  (only the machine owner can include a shared house bot)
  and the agent's env var names **and values** — the whole point is
  that the agent arrives working, so the archive holds its secrets. Treat it
  like a password; delete it after a successful import. Import re-validates
  every env name against the reserved-name policy, so a tampered archive
  can't smuggle a proxy/credential/loader variable.
- **One poller per bot.** A download for a move leaves the source agent STOPPED. Keep it
  that way (or delete it) once the import is live — two copies polling the
  same bot flip-flop messages between them. Telegram needs no changes:
  bots connect outbound from wherever they run. Deleting the stopped source
  does **not** park its bot in this machine's pool (it would be leased to the
  next agent here while the copy talks on it); `?recycleBot=1` on the delete
  parks it anyway. Archive, Detach Telegram and Change bot leave the bot to the
  copy too. Starting the source again makes it an ordinary agent.
  A shared house bot that a copy or a move did not take is still this
  machine's: a move puts it back in the pool as it ends, and says so, and
  Archive, Delete and Detach do after a copy. If the source is started again after such
  a move, it is rebuilt first and comes up without Telegram.
- **Data sources travel.** Since v2.165.0 the file carries the agent's repos
  with their deploy keys, and its folders as declarations. The repos come
  back. A folder is never mounted by the import (HB-1999): the file is not
  signed, so a copy from another household, or one passed around, could ask
  for a household folder by its usual path, with write access. The folders
  that pass the checks of adding one (the importer is the machine's owner, the
  agent lands on this machine, the path is here and a folder, and may be
  shared) are listed to the owner with the access the copy asked for: on the
  agent's Data tab, each with **Add read-only** (and **Add writable** where the
  copy asked to write), in the import's answer when it is waited for, in its
  outcome (its row in Activity, and the page's toast at its end), and by
  `hatchabot restore` and `import`. Each is added through the ordinary add
  route and its checks, and mounted at the next Rebuild. The same holds for a
  backup restored on the machine it was made on: one press per folder. The
  others are listed in the import's log (`import.folders_not_here`), as
  before. The copy's legacy folders are listed read-only the same way. A move
  to another Hatchabot names, on the machine it left, how many folders wait
  on the other one and which are not there; a missing folder no longer stops
  it. The list lives in the agent's timeline, which keeps its newest 200 lines
  ("What happens to shared folders when an agent moves" above), and a folder
  not added yet travels on with the next move or Download, in a list of its
  own that an older release (v2.210.0 and before) does not read: there it is
  neither listed nor mounted.
- **Its Google accounts travel** with their sign-ins, which are on its volume,
  and the agent is still told that it has them. Whether they are attached to
  it on the new machine is another matter (HB-2135): the copy names each
  account, what it reaches and whether it may send mail, never its token. An
  account you have connected there yourself is attached again when it is a
  move, or when the copy holds the same sign-in (a Download restored where it
  was made). Otherwise the outcome names the accounts to connect
  (⚙ Settings → Connections) and attach (the agent's Data tab (Connections)): a file
  is not signed, so its word alone never gives an agent your mail. Until then
  it goes on with the sign-in it came with, which Hatchabot does not look
  after. A release before this one attaches none.
- **AI doesn't travel.** The import binds the agent to an AI profile on the
  target (vendor-matched by default, `--profile <id>` to choose). Model
  config is re-applied from the target's profile; memory is untouched.
  Budgets don't travel either: the file carries the model you chose, never
  the cheaper one a monthly budget switched it to, so the copy runs on your
  model (if the AI source there offers it, else that source's default; with
  no model of your own, that source's default) until you set a budget on
  that machine. Nor does what it spent: its month there starts when it
  arrives (at the next whole hour), and what it used before stays in the
  month of the agent it was. The same goes for an agent you delete and
  restore from its downloaded copy: the month of this Hatchabot counts its
  use once, and the restored agent's own month starts at the restore.
  The download's and the move's
  confirmation (and `hatchabot download` and `rehost`) say so when a budget
  has it on a cheaper model.
- **The owner seat transfers.** Whoever imports owns the copy. Other
  members ride along with their Telegram bindings intact.
  Those who chat with it on the web do so again when the copy is imported on
  the Hatchabot it was made on; on another one, share it with them there.
- Importing where a same-slug agent already *lives* is refused; a previously
  deleted agent's tombstone doesn't block a re-import.

## Share a trained copy — Share / Import (templates)

Download/Restore and Rehost move **the same agent** — same bot, same people, same
memory. To hand someone a copy of an agent you *built and trained*, use a
**template** instead (**Share** in the agent's Sharing tab, under Copy or share;
**New** → *open a .hatchabot file* takes it, or `hatchabot share` / `import`).

A template leaves out the agent's **identity** — but it is not safe to email
unread. Agents write names, addresses and phone numbers into their own
`AGENTS.md`, and those travel. Share counts the email addresses, phone numbers
and key-shaped strings the copy mentions and shows where, before the file is
saved or sent (`hatchabot share` prints the same list). Read it before you send it.

| Carried | Left out |
|---|---|
| the trained **`SOUL.md` + `AGENTS.md`** (minus the sections Hatchabot writes for this machine) | the **bot token** |
| its enabled **scheduled tasks** (name, schedule, message) | all **members** and their Telegram IDs |
| the agent's **`MEMORY.md`** (web: asked when you Share; CLI: only with `--include-memory`) | conversation history, its daily notes (`memory/`) and `USER.md` |
| the AI **vendor** preference | — |
| a checklist of **data sources & env-var names** it expects | — |

**Import stands up a fresh agent.** The importer owns it, gives it its **own**
bot (a pool bot or a pasted BotFather token — the normal create flow), binds
their **own** AI source, and invites their **own** people. The trained files
seed the new agent at first provision. Import then prints what the agent still
needs — any data sources or env vars the template declared — for the recipient
to wire up in **⚙ Settings**.

*Note on memory:* the web app asks when you Share — OK also includes
`MEMORY.md` (its summary notes), Cancel leaves it out; the CLI leaves it out unless you
pass `--include-memory`. If the memory holds personal facts (or, on a
shared-memory agent, `source:<telegram_id>` tags), share without it, or curate
`MEMORY.md` first.

Download/Restore = "the same agent, elsewhere." Share/Import = "a trained copy, for
someone else."
