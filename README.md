# Hatchabot

**Run AI agents for your family on your own hardware, reachable from
Telegram, Discord, Slack or the app itself**.

Hatchabot turns a machine you already own into a home for persistent AI agents.
Each agent lives in its own container, remembers things across conversations,
and is reachable from anywhere over the messaging app you choose — so the
people using it never install anything or see a terminal. You keep the
hardware, the memory, and the credentials.

It's a control plane for [OpenClaw](https://docs.openclaw.ai) agent runtimes:
Hatchabot handles provisioning, messaging identity, memory safety, membership,
and lifecycle; OpenClaw runs the agent.

**It also runs itself.** Every installation can create a **Hatchabot agent** —
an ordinary agent, on whichever AI source you have, whose job is your fleet.
Ask it in plain words and it reads everything (health, logs, usage, files) and
*proposes* the change: a card you confirm in the app, executed with your
sign-in, never with anything the agent holds. It lives in a network jail with a
propose-only key, tells you what happened afterwards, and — given its own
Telegram bot — messages your phone when something is waiting. See
[docs/ops-agent-design.md](docs/ops-agent-design.md).

**And it supervises what the fleet spends on AI.** The same Hatchabot agent
keeps each agent on the least capable model that does its job well, in both
directions: a cheaper model for an agent that is overserved, a stronger one for
an agent that struggles. A weekly review reads a scorecard of evidence per agent
(what it is for, tool use, errors, and its cost on each model its source
offers); every model change is recorded, and if failed turns or tool errors rise
after a switch, a quality guard proposes switching back. You confirm every
change. The realised saving is shown ("Saved by cheaper models: ≈ $12.40 this month"), each
agent's tile carries its weekly cost ("$4/wk"), and a Cost view and the price
list behind every figure are in the app. Dollar figures are estimates: measured
tokens at Anthropic's list API prices (on a Claude plan, room in its limits
rather than money). It also watches how agents use tokens: an agent stuck in a
loop is flagged under Alerts with one Telegram message; a conversation grown
large gets a compaction or a per-agent conversation cap proposed as a card you
confirm; and the "Weekly token review" checks the prompt cache and what
scheduled tasks cost. Any agent, or the whole machine, can have a monthly
budget: a warning at 80% and 100%, and if you choose, a pause at the limit
until the 1st. See [Right-size](docs/features.md#right-size-the-model-steward),
[Token steward](docs/features.md#token-steward) and
[Budgets](docs/features.md#budgets).

**New here or catching up?** [docs/features.md](docs/features.md) is a
task-first tour of everything the app does today — creating, training, moving,
adopting, backing up, and operating a fleet of agents.

```
   You (web app / CLI)     Family (Telegram, Discord or Slack)
            │                          │
      ┌─────▼──────────────────────────▼─────┐
      │        Hatchabot control plane       │
      └─────┬──────────────────────────┬─────┘
       ┌────▼────┐                ┌────▼────┐
       │ agent A │  containers    │ agent B │   ← one volume each:
       │ OpenClaw│  on your box   │ OpenClaw│      memory, config, sessions
       └─────────┘                └─────────┘
```

## What you get

- **Agents that remember.** Each has its own `SOUL.md` (who it is), `AGENTS.md`
  (how it works), and `MEMORY.md` (what it knows) — editable from the app, with
  automatic snapshots before every change so a bad edit is always undoable.
- **A front door they already have.** Family members chat with an agent like
  any other contact on Telegram — no AI account, no app, no setup on their
  side (Discord and Slack too). An agent can also have no
  chat app at all and be talked to in the Hatchabot app.
- **Closed to strangers by default.** A stranger who finds an agent's bot gets
  silence: only people you invited, or who already use one of your agents, get
  through (while an invite window is open, a stranger gets a short pairing
  reply). Everyone who uses the web app signs in as themselves, and a
  forgotten password is a link you send them, one "Forgot password?" sends
  to their own Telegram, or the recovery code each person keeps.
- **A manager agent.** Your Hatchabot agent reads the fleet and proposes
  changes in plain words; every change is a card you confirm. It runs on
  whichever AI source you already have.
- **Invites with two tiers.** Send a link (or a QR code) for chat-only access,
  or have the invitee sign in so they can also log into Hatchabot and see the
  agents they belong to.
- **Adopt agents you already have.** Point Hatchabot at an existing OpenClaw
  workspace and it becomes a managed agent, whole workspace intact.
- **Give an agent your data.** Per-agent **data sources**: share a folder
  read-only (never system paths or credential directories), a writable folder,
  or a first-class **git repo** the agent clones onto its own volume and commits
  to — so every change is a reviewable commit, not a write into your disk. A public
  repo needs no key at all: tick **Public repo** and it is cloned read-only over https. Put
  the agent on a local model and your conversations never go to an AI company
  (the agent still uses the internet for search and tools, and chat apps carry
  messages through their own servers).
- **Organize your fleet.** Sort agents into named groups and arrange them: drag an
  icon onto another group, or into the empty strip to start a new group and name it
  in place; sort by age, name or activity, or by **My order** — the order you
  arrange by dragging within a group or with Move earlier / later on the agent's
  page. A **Planned** group keeps agents you mean to make, one click from New agent.
- **Manage scheduled tasks.** See an agent's cron jobs (its **Schedule** tab),
  enable or disable them, run one now to test, or delete one — no shelling into
  the container. Tasks live on the agent's durable volume and survive rebuilds.
- **Give an agent its own secrets.** Set per-agent environment variables (an API
  key a script needs) on its **Advanced** tab — stored encrypted, write-only,
  and injected on the next rebuild. Hatchabot's own AI credentials always take
  precedence.
- **See what each agent costs.** Tokens are summed call by call from each
  agent's own transcripts and priced at the model's list API price: a chip on
  every tile ("$4/wk"), **Usage** for all your agents or any you pick (what
  it went on, by model, spend over time with the tokens beside it), the same
  for each agent, and each AI source's costs by agent in Settings → AI. On a
  Claude plan the figure is room in the plan's limits, not a bill; a local
  model is $0. When a provider starts refusing calls, the chart shades those
  slices and a line names the source, so a quiet fleet has an explanation
  instead of a mystery.
- **Tell it what you are willing to spend.** A monthly budget per agent or for
  the whole machine (warned at 80% and 100%; at the limit, keep going, move
  to a cheaper model, or pause until the 1st), and "tell me every $X".
- **Many conversations, one window.** Each agent you open gets a tab in the
  console; ⌘K / Ctrl+K finds one by name, and every console has an address
  you can bookmark.
- **Know it's really answering.** **❤️ Check health** on an agent's page checks its
  gateway and chat connection, and when its AI source last answered — event
  loop, Telegram connection (with last error), plugin errors, and whether the
  AI source has refused or failed since its last answer — so you can tell a
  truly-running agent from one that's *listed* as running but has quietly
  stopped responding.
- **A running history.** The app shows what has actually happened — agents
  rebuilt, members admitted, snapshots taken, runtimes that stopped answering.
  **Activity**, at the foot of the home screen, shows it (**See all**: filterable by
  agent, with each event's recorded detail), and each agent's own **Setup log** is
  on its Overview. The Hatchabot agent can read the same timeline (`list_events`).
- **Shared memory, said out loud.** An agent has one memory (that is how
  OpenClaw works): it remembers what everyone who uses it tells it, and
  everyone it lets in is told so. For something private, give that person
  their own agent.
- **Portability.** **Move** an agent to another Hatchabot server in one step (`hatchabot rehost`) —
  it is preflight-checked, transferred with its memory, members, Telegram
  bot and secrets, verified on arrival, and rolled back if anything fails.
  Discord and Slack bots stay behind and are re-attached there. Or **Download** a copy
  to a single file and **Restore** it wherever you like.
- **Share a trained agent.** Built a good one? **Share** it as a template — a
  copy of its instructions and scheduled tasks (and MEMORY.md if you choose),
  *without* its bot, members or conversations — and send the file. Read it
  before you send it: an agent may have written names or addresses into its
  instructions, so Share tells you how many email addresses and phone numbers
  the copy mentions, and where. **Import** stands up a fresh copy the recipient
  runs with their *own* bot and their *own* people.
- **Bring your own AI — or none at all.** An Anthropic, OpenAI or Google
  Gemini API key (a Claude Max or Ultra plan's monthly API credits come as an
  Anthropic key), or a **local model server you run yourself** (Ollama). The
  local path needs no AI credential, and model calls never leave the machine.
  A Claude Pro/Max `claude setup-token` can be added too, but Anthropic's terms
  keep a plan's sign-in for ordinary use of its own apps: see
  [Why Hatchabot](docs/why-hatchabot.md) before relying on one.
- **Different agents can use different AIs — and different models.** The
  kitchen helper on a local model, the homework tutor on Claude — chosen per
  agent. Switch models within a source instantly; switching providers takes
  a rebuild and starts a fresh conversation, with memory kept. One Claude source can drive a cheap model for simple
  agents and a top model for the demanding ones; each agent picks from that
  source's model list, or follows its default.

## Requirements

- **Linux or macOS** with **Docker** (Docker Desktop is fine) — the installer offers to install it. On Ubuntu 22.04+/Debian 12+ (x64, arm64) and Apple-silicon Macs that is all: Hatchabot comes as a prebuilt bundle with its own Node. Elsewhere the installer also needs git and **Node.js 22+** (and offers them) — see [docs/install-bundle.md](docs/install-bundle.md).
- (optional) **A Telegram account** (to create bots via [@BotFather](https://t.me/botfather) —
  about 60 seconds per agent, or pre-stock a pool so it's zero). Slack, Discord
  and the app's own chat work too.
- **An AI**: an Anthropic, OpenAI or Google Gemini API key, a Claude Pro/Max
  subscription's `claude setup-token`, **or** a local model server (see below)
  — the local path needs no account or credential
- A machine that stays on, if you want the agents to stay reachable

## Quick start

> New here? **[docs/quickstart.md](docs/quickstart.md)** is the 15-minute path to a first agent (Telegram + Claude included). **[docs/why-hatchabot.md](docs/why-hatchabot.md)** explains the philosophy and how this differs from a chat app; **[docs/pitch.md](docs/pitch.md)** is the short pitch. **[docs/deck/hatchabot-deck.pdf](docs/deck/hatchabot-deck.pdf)** is the slide deck.

```sh
curl -fsSL https://hatchabot.com/install.sh | bash
```

(or by hand: `git clone https://github.com/hatchabot/hatchabot.git hatchabot && cd hatchabot && git checkout "$(git describe --tags "$(git rev-list --tags --max-count=1)")" && ./scripts/setup-host.sh`)

The script makes sure Docker is there (and adds you to its group without a log-out), downloads the release's prebuilt bundle where one fits — Hatchabot with its own Node and database driver, nothing to compile ([docs/install-bundle.md](docs/install-bundle.md)) — or else clones it and installs dependencies, generates a `.env`
(asking how people will sign in — an account for each person is the default, a single shared password the other choice), pulls the pre-built agent runtime image (or builds it if the pull fails),
installs a background service, links the `hatchabot` CLI (also `hbt`, when that name is free), and ends with the link to open — and a QR code for your phone. `hatchabot doctor` checks the result. It's safe to
re-run. To **upgrade** later: `hatchabot upgrade` (the newest release on your channel; `hatchabot upgrade v2.31.3` rolls back). When a release moves to a newer OpenClaw, the upgrade also fetches that runtime image and agents move to it on their next rebuild (`HATCHABOT_UPGRADE_IMAGE=0` to skip; `./scripts/build-runtime-image.sh` in the install folder fetches it later). A release that changes the database in a way the one before it cannot read saves a copy of the database beside it at its first start, before it changes anything (`hatchabot.sqlite.from-<release>.<time>`, the newest three kept), and its log says where; going back to the release before starts from that copy (docs/troubleshooting/install-and-upgrade-2.md, "Going back past an upgrade that changed the database's form").

**Release channels.** The installer takes the **`stable`** release unless told
otherwise, and remembers the channel so an upgrade stays on it:

| Channel | What it is |
|---|---|
| `stable` (default) | what new users get; moved deliberately, after a release has been in use for a while |
| `beta` | the next stable, for people willing to try it first |
| `latest` | the newest release GitHub has published (a tag whose public CI failed is never one) |
| `v2.30.3` | exactly that release, and stay there |

```sh
HATCHABOT_CHANNEL=beta bash -c "$(curl -fsSL https://hatchabot.com/install.sh)"
curl -fsSL https://hatchabot.com/install.sh | bash -s -- latest
```

`HATCHABOT_DRY_RUN=1` says which release it would install and stops. Releases
and their notes: [github.com/hatchabot/hatchabot/releases](https://github.com/hatchabot/hatchabot/releases).

**Uninstall** with `./scripts/uninstall.sh` — it reverses the install: stops and
removes the service (systemd units or launchd plists), unlinks the CLI, and
**stops** every agent, including the Hatchabot agent itself. Nothing you would
miss is deleted: the containers are stopped rather than removed, and the agent
volumes, the database, the backups and the runtime image all stay, so
re-running `setup-host.sh` brings the same fleet back and you start them
again. `--purge` is the clean slate
(volumes, database, images, the docker network, `.env`), `--backups` takes the
backup sets too (only Hatchabot's dated sets, and the restore drill records
it can tell are this install's — the folder itself stays if anything else is
in it, and what stays is said), and both ask you to type `purge` first. It acts on
the install it is run from; when the service runs from another checkout it
refuses and names both (`--installed` acts on the service's install instead).
Agents on a runner (another machine's Docker) are not reached from here:
`--purge` refuses while there are any, naming them, so delete or move them in
the app first (`--forget-runners` leaves them running there). Telegram bots can only
be deleted at @BotFather → `/mybots` → `/deletebot`.

Then open **http://localhost:8080** on that machine — with accounts you create your own there and become its owner; with a shared password you unlock with it — and:

1. **Connect an AI source** (the Welcome card, or ⚙ Settings → AI).
   For a Claude subscription, run `claude setup-token` (after logging in to
   the `claude` CLI once) and paste the token; it is stored encrypted and
   injected into each agent, and nothing is mounted (see
   [docs/ai-profiles.md](docs/ai-profiles.md)). Otherwise paste an API key —
   or pick **Local model server** and point it at your own Ollama.
2. **Tap +** to create an agent, and tick **Use Telegram** to reach it from your
   phone (it is off by default: without it you talk to the agent in the app).
   If the bot pool is empty you'll be asked for a BotFather token — the app
   walks you through it.
3. **Tap the Telegram link and say hi.** That first message claims the agent as
   yours. Then just chat. (Only your first-ever agent needs this claim — later
   agents recognize your Telegram account from birth and answer immediately.)

To let others in, use **Invite…** in the agent's Sharing tab — send the link, or have
them scan the QR, or (if they're not on your network) send the agent's Telegram
link and approve them when they message it.

## The CLI

`hatchabot` speaks the same API as the web app, for scripting and remote
management. It's linked by `setup-host.sh`; configure it with
`~/.config/hatchabot/env` (`HATCHABOT_URL`, `HATCHABOT_PASSWORD`) or flags.
Every value in that file also works as a plain environment variable —
including `HATCHABOT_TOKEN` and `HATCHABOT_REFRESH_TOKEN`, for scripts that
shouldn't touch your config file. Env vars beat the file; flags beat both.

With per-user accounts, mint a token in the app (**⚙ Settings → Security →
New token**) and run `hatchabot login` — that works with any sign-in method,
including Google, which has no password for a CLI to use.

```sh
hatchabot list                          # state, model, last activity
hatchabot create "Kitchen Helper"       # incl. the BotFather step if needed
hatchabot logs "Kitchen Helper" -n 100
hatchabot snapshot "Kitchen Helper" --label "before the big edit"
hatchabot revert "Kitchen Helper" <snapshot-id>

# rehost an agent to another Hatchabot server, in one step
hatchabot servers add Desktop http://desktop:8080 <token-from-that-server>
hatchabot rehost "Kitchen Helper" Desktop

# or move it by file
hatchabot download "Kitchen Helper" --run-elsewhere -o kitchen.hatchabot
hatchabot --url http://desktop:8080 restore kitchen.hatchabot

# to a runner of this Hatchabot; moves and restores run on the server
# and the command follows them step by step (--no-wait: return at once)
hatchabot move "Kitchen Helper" "Laptop runner"
hatchabot ops                           # what is under way, step n of m
```

`hatchabot help` lists every command. See
[docs/moving-agents.md](docs/moving-agents.md) for the migration rules.

## Configuration

All via `.env` in the repo root (generated by `setup-host.sh`, never committed):

| Variable | Purpose |
|---|---|
| `HATCHABOT_SECRET_KEY` | **Required.** Encrypts stored credentials. Losing it means re-entering every token, so never replace it. If it is gone, `hatchabot doctor` names the backup set that has it (`secret-key.env`). |
| `HATCHABOT_PASSWORD` | App password (password auth mode). |
| `PORT` | HTTP port, default `8080`. |
| `HATCHABOT_PROXY_PORT` | The port `tailscale serve` (or another proxy on this machine) is pointed at, default `8094`, on 127.0.0.1 only. Only there is `X-Forwarded-For` read, so each device has its own sign-in limit, and only from a program of a user other than Hatchabot's own (tailscaled as root, Caddy). |
| `HATCHABOT_PROXY_TRUST_UIDS` | Users (uids, comma-separated) whose connections to that port are believed too: a Tailscale that runs as Hatchabot's own user (the Mac App Store app, a userspace `tailscaled`). Listing Hatchabot's own uid lets every program of that user, its agents' containers under rootless Docker or Docker Desktop included, choose its sign-in limit there. On a Mac only that user's programs can be found, so only its own uid does anything there. Unset: none. |
| `HATCHABOT_PUBLIC_URL` | Canonical URL used in invite links, e.g. a Tailscale hostname. With sign-in off, also the one domain name of your own that Hatchabot answers at. |
| `HATCHABOT_AUTH` | `accounts` (what the installer writes), `password` (the fallback when unset) or `identity` — see below. |
| `HATCHABOT_DB` | SQLite path, default `data/hatchabot.sqlite`. The app keeps its other files in the same folder (the memory search service's keys among them), so each install needs a folder of its own: a start, and `hatchabot doctor`, say when the database of another install of this version or later, once it has started, is there (each start leaves `<database>.uses-this-folder` beside its database to say so). |
| `HATCHABOT_IMAGE` | Runtime image tag, default `hatchabot-runtime:latest`. |
| `HATCHABOT_PREFIX` | Docker name prefix. Change it to run **two installations on one host**. |
| `HATCHABOT_MANAGED_BY`, `HATCHABOT_SUPPORT_URL`, `HATCHABOT_NOTICE` | A hosted Hatchabot: who runs it (shown under Settings → You with the support link), and a notice banner for everyone. With `MANAGED_BY` set the app drops the HTTPS and backup setup steps and the OpenClaw upgrade nudges — the provider's chores. |
| `HATCHABOT_NEW_AGENT_ALERT_EVERY` | Tell the owner each time a new agent's spend this month passes another this many US dollars (at API prices), e.g. `25` → at $25, $50, $75 …; unset = none. Set in the app under Settings → Hosts → Defaults for this machine; each agent's own is in its Usage tab. |
| `HATCHABOT_NEW_AGENT_BUDGET` | A monthly budget every new agent starts with, in US dollars at API prices: `50` (warns at 80% and 100%), `50 pause` (pauses at the limit until the 1st) or `50 cheaper` (the cheapest model its source offers until the 1st); unset = none. Set in the app under Settings → Hosts → Defaults for this machine. The Hatchabot agent's only warns. |
| `HATCHABOT_HIBERNATE_AFTER` | Put an agent to sleep (stopped, volume kept) after this long without activity — `90m`, `6h`, `2d`; unset = never. A Telegram message, opening its console, or `hatchabot ask` wakes it; Discord/Slack agents and agents with scheduled tasks are never put to sleep. Per agent: `PATCH … {"hibernate":"never"}` or `hatchabot hibernate/wake`. |
| `HATCHABOT_CONTAINERS_ON_LOOPBACK` | `1` when agent containers reach this Hatchabot from 127.0.0.1 (a rootless Docker daemon): loopback is then not "this machine", and the first account needs the setup code (with sign-in off, Hatchabot refuses to start). Detected once Docker answers: until then loopback is not "this machine" either, and with sign-in off Hatchabot waits for Docker before it starts. Set it to be explicit. Docker Desktop (`HATCHABOT_DOCKER_DESKTOP`, detected; macOS and Windows count as Desktop) is treated the same way. A machine that should not wait for Docker sets both `HATCHABOT_DOCKER_ROOTLESS` and `HATCHABOT_DOCKER_DESKTOP` (`0` or `1`). One alone still waits for Docker to answer the other, except `HATCHABOT_DOCKER_ROOTLESS=1` (while this setting is unset or `1`; at anything else Docker is still asked whether it is Docker Desktop), `HATCHABOT_DOCKER_DESKTOP=1` or this setting at `1`: loopback is then never "this machine", and nothing waits (with sign-in off, Hatchabot refuses to start). |
| `HATCHABOT_HOST_ALIAS_IP`, `HATCHABOT_DOCKER_ROOTLESS` | Rootless Docker is detected (`docker info`) and handled: agents are probed on their published ports and reach this machine at `10.0.2.2` (slirp4netns, with host loopback on). These override the address and the detection. See docs/shared-host.md. |
| `HATCHABOT_YES`, `HATCHABOT_SETUP_SIGNIN`, `HATCHABOT_SETUP_PASSWORD`, `HATCHABOT_SETUP_PORT`, `HATCHABOT_SETUP_ENV` | Unattended install: `HATCHABOT_YES=1` answers the installer's offers, the `SETUP_*` values answer setup-host.sh (sign-in `accounts`/`password`, the port, extra .env lines). With a database already here and no `.env`, setup stops and says which backup set has its key; `HATCHABOT_SETUP_NEW_KEY=1` goes on with a new one, which loses every stored credential. |
| `HATCHABOT_GATEWAY_PORT_BASE` | First debug-UI port, default `19100`. Also for multi-install. |
| `HATCHABOT_BACKUP_DIR` | Nightly backups, default `~/hatchabot-backups`. |
| `HATCHABOT_BACKUP_KEEP_DAYS` | Backup retention, default `14`: a whole number of days above 0, anything else means 14; an agent's newest copy is kept however old. |
| `HATCHABOT_AGENT_MEMORY` | The fleet-default memory cap on an agent's container, default `3g` (was `2g` before OpenClaw 2026.9, whose gateway idles near 1 GB). A class or an agent can carry its own cap (the agent's Advanced tab → Memory cap; `hatchabot memory`), applied right away and kept across rebuilds. Resources shows each container's peak and how often it hit its cap. |
| `HATCHABOT_AGENT_MEMORY_MAX` | The most a member may give one of their agents, default `8g` (never below the default). The machine's owner is not bound by it. |
| `HATCHABOT_AGENT_SWAP` | Compressed swap each agent may use on top of its memory cap, default `off` (e.g. `2g`; docker is given cap + allowance as `--memory-swap`). Given only where the machine compresses swap — zswap or zram, turned on by `sudo scripts/enable-compressed-swap.sh` — never plain disk swap; never more than the agent's cap. A class or an agent can carry its own (`hatchabot swap <agent> 2g`). See docs/features.md → Compressed swap. |
| `HATCHABOT_REBUILD_CONCURRENCY` | How many rebuilds run at once (1–12), default `6`; also set from Settings → Hosts → Automatic rebuilds → Rebuild at once, or `hatchabot rebuild-policy --at-once N`. Beyond it, rebuilds wait their turn. |
| `HATCHABOT_FILE_MAX_MB` | Largest single download or upload through an agent's Files tab (a file, or a folder as `.tar.gz`), default `512`. |
| `HATCHABOT_REBUILD_POLICY` | What the machine rebuilds on its own: `required-only` (default), `auto` (recommended ones too, in `HATCHABOT_REBUILD_QUIET_HOURS`, default `3-5`, in the agents' time zone), or `manual` (nothing; but Start, or a message to a sleeping agent, rebuilds one whose shared folder is gone from the machine, on the image it runs). Settings → Hosts → Automatic rebuilds. |
| `HATCHABOT_REBUILD_MAX_AGE_DAYS` | Days after which an agent is rebuilt on its own, in the quiet hours, whatever else it needs; default `30`, `0` for never. Also Settings → Hosts → Automatic rebuilds → Rebuild every, or `hatchabot rebuild-policy --max-age <days>`. Not under the `manual` policy. |
| `HATCHABOT_IMPORT_MAX_GB` | How much an imported `.hatchabot` file may expand to on the volume, default `8`. |
| `HATCHABOT_EMBED_DEFAULT` | Which memory search engine new agents get: `baked` (their own, default) or `shared` (the machine's service). Settings → Hosts → Memory search service sets it. |
| `HATCHABOT_EMBED_PORT`, `HATCHABOT_EMBED_BIND`, `HATCHABOT_EMBED_PER_MIN`, `HATCHABOT_EMBED_MB_PER_MIN` | The machine's embedding service for agents' semantic memory search (Settings → Hosts): the door's port (`8093`), the address it is published on (the docker bridge gateway), calls a minute per agent (`600`) and text a minute per agent (`8` MB). `HATCHABOT_EMBED_URL` (with `HATCHABOT_EMBED_KEY`, `HATCHABOT_EMBED_MODEL`) points switched agents at a server you already run instead, and starts no container. `HATCHABOT_EMBEDDER_MEMORY` (`2g`), `HATCHABOT_EMBEDDER_IMAGE`, `HATCHABOT_EMBED_HEALTH_MS` (5 min) tune the service. |
| `HATCHABOT_ALLOW_MACHINE_LOGIN` | Set to `1` to allow new Claude sources that mount this machine's `~/.claude` into agents (off since v2.39.0; use `claude setup-token`). |
| `HATCHABOT_CHECKPOINT_CONCURRENCY` | How many rebuilds at once may first have the agent save its conversation to memory, default `2` — each is an AI call on the agent's own source. |
| `HATCHABOT_AGENT_PIDS` | Per-agent process limit, default `512`. |
| `HATCHABOT_OPS_PORT` | Port of the small server the management agent talks to (its tools and its filtered route to its AI provider), default `8091`. It listens on loopback or the docker bridge gateway (`HATCHABOT_OPS_BIND`), reached only through the agent's doorman container. |
| `HATCHABOT_OPS_DRIFT_MS` | How often the management agent's tool lockdown is checked, default 10 minutes. |
| `HATCHABOT_AGENT_NETWORK` | Docker network for agent containers, default `hatchabot-agents` (created on first use with inter-container traffic off, so agents can't reach each other's gateways). `bridge` keeps Docker's default network. Applies when an agent is created or rebuilt. |
| `HATCHABOT_DOCKER_TIMEOUT_MS` | Docker command timeout, default `60000`. |
| `HATCHABOT_RECONCILE_MS` | How often runtime state is re-checked, default `120000`. |
| `HATCHABOT_LOCAL_ACCOUNTS` | `1` runs local username/password accounts alongside Google sign-in (identity mode only). |
| `HATCHABOT_USAGE_SAMPLE_MS` | How often AI-source usage is measured, default `600000`. |
| `HATCHABOT_USAGE_CONCURRENCY` | Agents sampled at once, default `6`. |
| `HATCHABOT_USAGE_PASS_MS` | Budget for one whole sampling pass, default `300000`. |
| `HATCHABOT_A2A_TIMEOUT_MS` | How long a peer has to answer a consult, default `120000`. Raise it for tool-heavy work. |
| `HATCHABOT_BIND` | Listen address. Defaults to `0.0.0.0` whenever authentication is on, `127.0.0.1` when it is off (password mode with no password). |
| `HATCHABOT_TLS_CERT` / `HATCHABOT_TLS_KEY` | Paths to a PEM cert and private key. Set **both** to serve HTTPS directly (no reverse proxy); setting only one fails loudly. |
| `HATCHABOT_AGENT_CPUS` | CPU ceiling per agent on a Docker host that reports its CPU count and enforces quotas. Defaults to half that count (at least one). A decimal override is rounded to hundredths and capped at the host count. Zero, an unknown count, or unavailable quotas leave CPU unlimited. Existing agents take the setting at their next rebuild. |
| `HATCHABOT_MAX_AGENTS_PER_MEMBER` | Optional lower cap for accounts that are not the host owner. |
| `HATCHABOT_MAX_AGENTS_TOTAL` | Optional ceiling on live agents across every account — bounds what any number of sign-ups can do to the box. |
| `HATCHABOT_MAX_AGENTS_PER_ACCOUNT` | Live agents per member account, default `10`. The machine owner is exempt. Set `0` to disable this cap. Members already over the cap keep their agents. |

**Who can sign in.** Three modes:

- `accounts` (**the installer's default**) — several people, each with **their own username and password**,
  kept in this installation's database. No cloud project, nothing to register.
  You invite someone with a one-time link and they choose their own password;
  each account owns its own agents, and sharing an AI source is what lets them
  spend your plan. Forgotten passwords are reset by a link, never a typed-in
  password (see `docs/identity.md`).
- `password` — one shared password, one implicit user. Still offered by the
  installer for a machine where everything belongs to you; switch out of it any
  time from ⚙ Settings → You → **Turn on family accounts**. The switch ends personal CLI tokens issued under the shared password. Make a new one in **Settings → Security → Access tokens**. Open owner pairing windows close. Existing chats continue. Confirm your carried-over Telegram or Discord in **Settings → You** to receive reset links.
- `identity` — Google sign-in via GCP Identity Platform, needing
  `HATCHABOT_GCP_PROJECT`, `HATCHABOT_IDENTITY_API_KEY` and
  `HATCHABOT_GOOGLE_CLIENT_ID`. Add `HATCHABOT_LOCAL_ACCOUNTS=1` to run local
  accounts **alongside** Google, so the owner can keep a cloud project and
  nobody else needs one.

Moving forward (password → accounts or identity) is supported and adopts what
the install already owned; going back strands every per-account row. Setup and
rationale in [docs/identity.md](docs/identity.md).

**Off-network access.** Agents reach Telegram outbound from wherever they run,
so chatting works anywhere with no port forwarding. Only Hatchabot's own web
pages need reaching, for which [docs/tailscale.md](docs/tailscale.md) describes
a Tailscale setup that opens nothing to the internet.

## Running on your own hardware

Agents can run entirely on a local model, with no AI credential, and model
calls never leave the machine (the agent still uses the internet for search
and tools, and chat apps carry messages through their own servers). Three things have to line up:

```sh
# 1. The server must listen where CONTAINERS can reach it. The host's own
#    loopback is not reachable from inside a container.
sudo systemctl edit ollama      # Environment="OLLAMA_HOST=0.0.0.0:11434"

# 2. Keep the model resident, and only one at a time. Without this the model
#    unloads after 5 minutes and every message pays a ~10s reload.
#    Environment="OLLAMA_KEEP_ALIVE=-1"
#    Environment="OLLAMA_MAX_LOADED_MODELS=1"
sudo systemctl restart ollama

# 3. Pull a model. Prefer 8-bit: 4-bit quantization measurably degrades
#    structured output, which is exactly the tool-calling an agent depends on.
ollama pull qwen3.6:27b-q8_0
```

Then add the AI source in **⚙ Settings → AI** (pick **Local model
server**), using the docker bridge address (`http://172.17.0.1:11434/v1`) —
*not* `localhost`. Hatchabot
checks reachability and that the model exists before saving.

Expect a large model to occupy tens of GB of RAM while resident and to take
~10s to load the first time. Because only one fits at a time, agents on two
*different* local models will evict each other; the app warns you before you
set that up. A practical mix is most agents on a hosted model and one on
local. Details and tuning: [docs/ai-profiles.md](docs/ai-profiles.md).

## How it works

```
src/
  domain/       Agent, AIProfile, Membership + the state machine
  store/        SQLite persistence: store.ts, the schema's steps, and a file per
                family of records
  secrets/      SecretStore interface; local AES-256-GCM implementation
  providers/    RuntimeProvider interface + Mock and LocalDocker providers
  channels/     ChannelProvisioner: bot pool → paste-token composite
  openclaw/     Surgical openclaw.json patching + workspace seeding
  orchestrator/ Provisioning, claim, invites, members, snapshots, transfer
  api/          Fastify routes, auth modes, identity verification
  mgmt/         the tool broker every management surface shares (the web chat
                and the Hatchabot agent)
  cli.ts        The hatchabot command
web/            The app and the invitee join page (markup; their scripts in web/app/), no build step
```

Four interfaces are load-bearing and were written before anything needed them:
`RuntimeProvider` (so other hosts slot in without touching the control plane),
`ChannelProvisioner` (so other messengers do too), `SecretStore` (so a cloud
secret manager replaces the local one), and the auth-mode seam (so identity
providers swap without rewriting routes).

Design decisions worth knowing before you read the code:

- **Telegram bots are leased, not minted.** Telegram has no API to create bots,
  so a pool of pre-made bots is leased to agents (`scripts/pool-add.ts` stocks
  it) with a paste-your-own-token fallback.
- **`openclaw.json` is patched, never templated.** Its schema moves between
  releases; Hatchabot emits a handful of `openclaw config set` commands for
  only the paths it owns. See `src/openclaw/configWriter.ts`.
- **Containers are cattle, volumes are not.** All durable state lives on the
  agent's volume. Rebuild replaces the container and keeps memory; only Delete
  purges, and it makes you type the agent's name.
- **Credentials are encrypted and injected.** Bot tokens, API keys, Claude
  setup tokens and Google tokens are encrypted at rest and resolved only at
  boot; a Claude subscription reaches an agent as its setup
  token, never as a mount of your `~/.claude`.

## When something goes wrong

1. **`hatchabot doctor`** checks the install and prints a fix for each problem.
2. **Ask your Hatchabot agent.** It reads the install's own code and docs, can
   tell a setting from a bug, and helps you fix either.
3. **Or use the coding assistant you already have.** Open Claude Code, Codex,
   Gemini CLI or Cursor in your Hatchabot folder (`~/hatchabot`) and describe
   the problem. `AGENTS.md` points it at the playbook of known problems
   (`docs/troubleshooting.md`) and the map of the code
   (`docs/architecture-map.md`, the index of the sections in
   `docs/architecture-map/`).
4. **A bug in Hatchabot itself:** **Report a problem** (the link at the foot of
   the home screen) turns it into a GitHub issue, with your private details
   masked and nothing sent until you press Submit
   ([docs/field-reports.md](docs/field-reports.md)).

## Operations

```sh
./scripts/restart.sh                  # restart (systemd or launchd)
./scripts/backup-volumes.sh           # manual backup; also runs nightly
./scripts/build-runtime-image.sh      # rebuild the agent image
npm test                              # unit tests + web syntax check
```

Logs: `journalctl --user -u hatchabot -f` (Linux) or `tail -f data/server.log`
(macOS).

**Never `cp` a running database.** Hatchabot uses SQLite in WAL mode, so an
un-checkpointed `data/hatchabot.sqlite` copies as an *empty* file. Use
`./scripts/backup-volumes.sh` (which uses SQLite's online backup API) or stop
the service first — shutdown checkpoints the WAL.

**What a backup contains.** The nightly run (a systemd user timer on Linux, a
launchd daily job on macOS — both installed by `setup-host.sh`) writes a dated
directory under `HATCHABOT_BACKUP_DIR` holding the control-plane database
(agent registry, memberships, encrypted credentials, memory snapshots), a copy
of `HATCHABOT_SECRET_KEY` — without which those credentials can't be decrypted
— and one tarball per agent volume (the agent's memory and OpenClaw state).
Agents keep running meanwhile: each SQLite database in a volume goes in as
SQLite's own snapshot, made in Docker's temporary space first (for a 1 GB
database that is 1 GB for a while, and some seconds more). One that cannot be
snapshotted is copied as it is and checked, and the set's record names the
agent; if that copy is damaged twice, the set says incomplete.
The run tries the saved key on the copied credentials: if it reads none of
them back, the set says incomplete and no older set is removed.
Restoring the database alone brings back everything Hatchabot knows; restoring
a volume brings back what an agent knows. Backups are as sensitive as the
system itself: each dated set is a `0700` directory (a base directory that
already exists, such as a shared NAS folder, keeps its own mode). Sets older
than `HATCHABOT_BACKUP_KEEP_DAYS` are removed after a complete run, except one
that holds the newest copy of an agent's volume (an agent on a runner that
was asleep at backup time keeps its last copy), or of a volume no agent here
has had (another machine's sets, before its database is restored here): that
one stays until a restored database names it, or you delete the set, and
`hatchabot doctor` lists such sets with their size. A deleted agent's newest
copy goes by age like the rest. Each install needs its own
`HATCHABOT_BACKUP_DIR`: two installs under one user would write the same
dated sets.

**Restoring from backup.** Stop the service first: `systemctl --user stop
hatchabot` (Linux) or `launchctl unload
~/Library/LaunchAgents/com.hatchabot.control-plane.plist` (macOS).
`./scripts/restart.sh` starts it again afterwards; agent containers should be
stopped too. Then, from the dated backup directory you want:

1. Put `hatchabot.sqlite` in place of `data/hatchabot.sqlite` (or wherever
   `HATCHABOT_DB` points), removing the old write-ahead files first. Left
   there after a crash, a kill or a failed stop, SQLite replays them onto the
   restored file at the next start, and you silently get the state you were
   leaving, or a mix of the two:

   ```sh
   rm -f data/hatchabot.sqlite-wal data/hatchabot.sqlite-shm
   cp <backup-dir>/hatchabot.sqlite data/hatchabot.sqlite
   ```

2. Check that `.env` still has the `HATCHABOT_SECRET_KEY` line saved in the
   backup's `secret-key.env` — put it back if not. Without that exact key,
   every stored bot token and API key in the database is unrecoverable, and
   changing it also invalidates existing sessions (everyone signs in again).
3. Restore each agent volume with the agent and service stopped. Confirm its
   volume name and absolute backup directory. Allow room for the staged tree
   and a rollback archive of the current tree. Run these commands together:

   ```sh
   volume='<volume>'
   backup='<backup-dir>'
   rollback=$(docker volume create) &&
   echo "Keep rollback volume $rollback until the restored agent is checked." &&
   docker run --rm --user root --entrypoint bash -v "$volume:/data" -v "$backup:/in:ro" \
     -v /stage -v "$rollback:/rollback" hatchabot-runtime:latest -ec '
       gzip -t "/in/$1.tgz"
       tar tzf "/in/$1.tgz" >/dev/null
       # An archive from before the home layout (agents/ and openclaw.json at
       # its top) goes under .openclaw, with the mark the app writes (HB-1917).
       sub=.openclaw
       if tar tzf "/in/$1.tgz" | grep -qE "^(\./)?\.openclaw/"; then sub=; fi
       mkdir -p "/stage/$sub"
       tar xzf "/in/$1.tgz" --no-same-owner -C "/stage/$sub"
       [ -z "$sub" ] || touch /stage/.openclaw/.agentclaw-home-v2
       chown -R 1000:1000 /stage
       tar cf /rollback/original.tar -C /data .
       tar df /rollback/original.tar -C /data
       find /data -mindepth 1 -delete
       cp -a /stage/. /data/
     ' restore "$volume"
   ```

   If replacement fails after the rollback archive was verified, keep the
   service stopped. To put the previous tree back, use the printed rollback
   volume and the same target volume:

   ```sh
   docker run --rm --user root --entrypoint bash -v "$volume:/data" -v "$rollback:/rollback:ro" \
     hatchabot-runtime:latest -ec 'tar tf /rollback/original.tar >/dev/null &&
       find /data -mindepth 1 -delete && tar xpf /rollback/original.tar -C /data'
   ```

   Remove the rollback volume with `docker volume rm "$rollback"` once the
   agent’s files have been checked.

   Prove the whole procedure any time with `./scripts/restore-drill.sh` — it
   verifies the newest complete backup end to end (database integrity, the saved key
   decrypting a real secret, a volume restoring into a throwaway) without
   touching the live system.

4. Restart the service. If an agent comes up confused — wrong model, stale
   config — use **Rebuild**: the container is disposable, the volume you just
   restored is not.

**Can I get this agent back?** Open the agent, then **Advanced → Recovery**.
The row answers in one line:

- *Recoverable from 2026-10-08 · last drill 2026-10-05 passed*: the newest
  backup a restore could use, and the last restore drill that proved its copy
  comes back.
- *never drilled*: there is a usable copy, but no drill has checked it yet.
  Run one from **⚙ Settings → Backups → Run a drill now**.
- *Its newest backup is from … (5 days ago) — left out of the last 4
  backups: its machine was asleep or offline*: the nightly run could not
  reach it. Wake the runner (or keep it awake at 04:05), or use **Download
  copy** for now. The agent shows under **Alerts** once its newest copy is
  more than 2 days old while the rest of the machine is backed up; when the
  whole machine is late, the machine's own alert says so instead.
- *No backup holds it*: no set has a copy a restore could use.
- *Not backed up yet*: it was made after the last backup; tonight's run
  takes it.

**Restore…** on that row is the guided path (the machine's owner only): it
lists the backups that hold the agent, newest usable chosen, with each one's
size and whether a drill checked it, and says what will be undone (everything
it learned or changed since that night; its current Telegram bot, members and
model stay as they are now). You then type its name to confirm, as from
Settings → Backups. **Settings → Backups** shows the same for every agent in
one table (latest usable, left out of, last drill, status).

**Restore drills.** A drill restores each agent's archive from the newest
complete set into a throwaway volume, one at a time, in a container with no
network, 1 GB of memory and one CPU, with only that archive mounted (never
the database or the key), and removes it after. It also checks the database
copy and that the saved key decrypts it. Nothing live is touched, no bot is
started. Each run leaves a record under `HATCHABOT_BACKUP_DIR/drills/` and a
line in Activity. Automatic drills are off unless you turn them on
(**Restore drills: Weekly** or **Daily** in Settings → Backups, or
`HATCHABOT_DRILL_EVERY` in `.env`); they run between 05:00 and 07:00 after
that night's backup.

## Status and limitations

Working and used daily by its author, but young — expect rough edges.

- **SQLite, single node.** Fine for a household; Postgres is the intended path
  for anything larger.
- **Telegram, Discord and Slack.** All three are offered to everyone, with the same controls (a spare-bot pool, one card per app on the agent, the same doors); nothing else is
  implemented.
- **Cloud hosting isn't built.** Hatchabot runs on machines you own.
  [docs/identity.md](docs/identity.md) and the architecture are shaped for it,
  but the hosted path is deliberately deferred.
- **Not audited by a third party.** It has been reviewed for the obvious
  classes (authorization, injection, secret handling) and has tests for them,
  but it holds real credentials — run it on a network you trust.
- **Agents are powerful, and that is the design.** Each runs OpenClaw (with
  Claude Code inside) with permission prompts disabled, a shell, and
  unrestricted outbound internet. A setup-token or API-key source injects a
  token and mounts nothing. The older *machine login* source bind-mounted your
  `~/.claude` read-write into that owner's agents; new sources of that kind can
  no longer be made (v2.39.0) — use a setup token.
  A prompt injection — from a member, or from a page an agent fetches — is
  therefore a real risk to that credential. Give agents to people you trust,
  and prefer an API-key profile if that tradeoff bothers you.

## License

MIT — see [LICENSE](LICENSE).

### Additional environment variables (operator reference)

| Variable | Where | Purpose |
|---|---|---|
| `HATCHABOT_ALLOW_OWNER_HEADER` | server | **Test-only auth shim**: honor `x-hatchabot-owner`. Never set in production. |
| `HATCHABOT_CLAUDE_BIN` | server | Path to the `claude` CLI for the mgmt assistant (default `~/.local/bin/claude`). |
| `HATCHABOT_CLI_TIMEOUT_MS` | server | Mgmt CLI completion timeout (default 180000). |
| `HATCHABOT_READY_TIMEOUT_MS` / `HATCHABOT_READY_POLL_MS` | server | Agent health-wait tuning at provision. |
| `HATCHABOT_NAME_REPAIR_MS` / `HATCHABOT_IDLE_RENAME_MS` | server | Bot display-name repair/rename sweep cadence. |
| `HATCHABOT_SSH_DIR` | server | **Test-only**: where runner setup writes its key and config instead of `~/.ssh`. ssh and Docker read only `~/.ssh/config`, so runners set up with it are not reached unless that file has `Include <dir>/config` at its top. |
| `OPENCLAW_STATE_DB` | server | Override the adopted-OpenClaw state DB path (cron import). |
| `HATCHABOT_OPENCLAW_GATEWAY_UNIT` | server | systemd unit name quiesced during adopt. |
