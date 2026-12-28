# Agent runtime environment — tools, libraries, and data

`adopt` (§5.4-ish) brings an agent's **workspace** — its files and memory. It
does **not** bring the runtime environment a hand-built agent accreted on the
host: the interpreters and libraries its scripts need, the data directories it
read, and its scheduled jobs. This doc is how to reconstruct that on a managed
agent, and the shape a future declarative version will take.

## The runtime image is lean on purpose

`docker/Dockerfile.runtime` ships the base every agent shares: Node + OpenClaw,
the Claude Code CLI, **Python 3 + pip**, **git**, and **openssh-client**. It
ships **no** third-party Python packages. One image, patched and upgraded once,
serves the whole fleet — so it must not carry any single agent's app-specific
stack.

Per-agent tools go on the agent's **volume**, not in the image.

## Upgrading OpenClaw (the runtime image)

The OpenClaw version is pinned in `docker/Dockerfile.runtime`
(`ARG OPENCLAW_VERSION`) and baked into `hatchabot-runtime:latest`. Every agent
runs from that one image, so **the version is fleet-wide** — but adoption is
per-agent: an agent keeps its current image until you **Rebuild** it. (The catch:
once `:latest` moves, *any* Rebuild carries the new version — you can't rebuild an
agent onto the old one.)

Check where you stand — **⚙ Settings → Advanced → Runtime images**, or:

```
hatchabot runtime         # image's OpenClaw version vs the latest stable on npm
```

OpenClaw's stable is the npm `latest` dist-tag (there's also a conservative
`extended-stable` track). Upgrade the image from the host:

```
hatchabot upgrade-image                       # build + promote :latest to npm latest
hatchabot upgrade-image --version <X> --candidate   # build without promoting, to smoke-test
```

`--candidate` builds `hatchabot-runtime:<X>` but leaves `:latest` untouched, so
you can `HATCHABOT_IMAGE=hatchabot-runtime:<X> npm run e2e:docker` before
`docker tag …:<X> …:latest`. Because OpenClaw's `openclaw.json` schema moves
between releases, prefer the candidate path for a real version bump. After
promoting, each agent shows "update available"; **Rebuild** it to adopt the new
version, memory kept. With `HATCHABOT_IMAGE` pinned to a version tag or a
digest, that tag is the fleet default and Promote is off: `docker tag` would
move only `:latest`. Set `HATCHABOT_IMAGE` in `.env` to the candidate's tag
and restart Hatchabot instead (HB-1256).

There is no form for this in the app: it's a slow, host-side, fleet-wide docker
build. The Hatchabot agent can propose a candidate build (you confirm it), and
⚙ Settings → Advanced → Runtime images promotes or discards the result; the CLI does the rest.

## Python libraries — per agent, on the volume

An agent that needs libraries installs them into a dir on its own volume:

```
pip install --target /home/node/.openclaw/pylibs <packages...>
```

Python finds them by itself, in the agent's own commands and in its scheduled
tasks, with no venv activation: each build writes the folder's path to
`hatchabot-pylibs.pth` in the user folder of the image's Python
(`~/.local/lib/python3.x/site-packages`, `src/openclaw/seedScript.ts`), which
Python reads at every start. Because the volume is durable, the libraries
survive rebuilds; because they're not in the image, they don't bloat every
other agent.

The entrypoint (`docker/entrypoint.sh`) also puts the folder on `PYTHONPATH`
when it is there as the container starts. That reaches the gateway and its
scheduled shell-command tasks, and not the commands the agent runs: OpenClaw
takes `PYTHONPATH` out of their environment. Until HB-2201 it was the only way
the folder was found. A virtual environment does not read that user folder:
install into it instead.

## Secrets & environment variables — per agent

An agent's own tools often need a credential of their own — a market-data API
key, a webhook secret. Set these per agent in its **⚙ Settings → Advanced** tab
(or `POST /v1/agents/:id/env` with `{name, value}`):

- **Values are secrets.** They're stored encrypted in the SecretStore, **never**
  returned by the API, and write-only from the app — the list shows only names.
  To change one, remove it and add it again.
- **Injected at provision**, so they apply on the next **Rebuild**, like every
  other config.
- **Reserved names are refused by shape, not a fixed list.** This is a security
  boundary because an agent can run on a profile another account **shared**: the
  API rejects model-provider/credential families (`ANTHROPIC_*`, `OPENAI_*`,
  `AWS_*`, …), endpoint/proxy redirects (`ANTHROPIC_BASE_URL`, `*_PROXY`), and
  loader/TLS knobs (`LD_*`, `NODE_*`, `SSL_*`) — otherwise a borrower could point
  the shared credential at their own server and steal it. The managed AI env is
  also merged last, so it can never be shadowed.
- **OpenClaw keeps some names from the commands the agent runs**, without a
  word: `DATABASE_URL`, `REDIS_URL`, `MONGODB_URI`, `GITLAB_TOKEN`,
  `NPM_TOKEN`, `PIP_INDEX_URL` and others, and at times `GITHUB_TOKEN` and
  `GH_TOKEN`. A scheduled shell-command task gets them. Hatchabot saves such a
  name and, for the ones people save, says so, at the save and beside it in
  the list: give it another one (`MY_DATABASE_URL`) and have the agent's
  scripts read that (`hiddenEnvNote` in `src/openclaw/compatibility.ts`,
  HB-2202).
- A value with a line break (a PEM, a pretty-printed JSON key) goes in the
  same 0600 env file as the rest, base64-encoded under
  `HATCHABOT_ENV_B64_<NAME>`, and the container turns it back into `NAME`
  before its gateway starts, so the gateway and everything it runs have it
  whole; a process started with `docker exec` has only the encoded copy
  (HB-1729, `src/providers/envLines.ts`). Names starting with
  `HATCHABOT_ENV_B64` are Hatchabot's and refused. Until HB-1729 such a value
  went through the docker client's own environment, so it is still refused
  under a name the client side reads: `DOCKER_*`, the Go runtime's own (GODEBUG, GOMAXPROCS, GOGC, GOMEMLIMIT, GOTRACEBACK),
  `SSH_*`, `LOCALDOMAIN`, `RES_OPTIONS`, `HOSTALIASES`, `GLIBC_TUNABLES` and
  `DISPLAY` (`CLIENT_READ_ENV` in `src/domain/envPolicy.ts`). On one line any
  of them is ordinary (`DOCKER_PASSWORD` for the agent's registry tools). Such
  a value an older release stored is left out of the build, and of an import,
  and the agent's activity says so (HB-1727).
- **Deleting the agent scrubs them** from the SecretStore along with its other
  credentials.

A Download (and a Rehost) carries env vars with their values, since v0.94.0 —
the file is a private backup, handled like a password. A Share template carries
names only.

## Data — three patterns, chosen per folder

**1. Read-only reference data** — broker exports, tax reports, anything the
agent only reads. Use an agent folder (its **Data** tab, or `hatchabot folders`):
it mounts the host dir read-only at `/data/<name>`. Read-only is enforced by the
kernel, and the refused-paths list still applies (see `ai-profiles.md`).

**2. Read-write versioned data the agent maintains** — a git repo the agent
edits and commits (e.g. holding-definition `.toml`s). Do **not** mount the host
working copy read-write: a container running with permissions disabled, reachable
by anyone who can message the bot, would write straight into your host
filesystem and its git working copy. Instead the agent works from its **own clone
on the volume** and pushes to the remote — host untouched, every change a
reviewable commit, blast radius contained to the one repo. This is now a
first-class **git data source**: the app generates the repo-scoped deploy key,
clones onto the volume, and wires up the SSH command for you — no manual
`ssh-keygen`/`git clone`. Add one on its **Data** tab (or
`POST /v1/agents/:id/data-sources`); see [docs/data-sources.md](data-sources.md).

**3. Local mutable data with no git** — a writable mount, only as an explicit,
owner-gated, loudly-warned opt-in. Prefer pattern 2 whenever the data is (or can
be) a git repo.

## Declarative environments — shipped and planned

**Data sources are already first-class config.** Read-only mounts, writable
folders, and git repos (URL + generated deploy key, cloned on provision) are
managed declaratively per agent — see [docs/data-sources.md](data-sources.md).

**Scheduled tasks are visible and manageable.** An agent's OpenClaw crons live in
its own gateway store on the durable volume (they survive rebuilds like MEMORY.md).
The agent's **Schedule** tab lists them and lets you
**add** (name + cron expression + timezone + the message fired at the agent,
v0.97.0), enable, disable, **run one now to test**, or delete — driven through
the in-container `openclaw cron` CLI, never the store directly.

**Crons are carried on adopt.** Scheduled tasks come across from the old
gateway's store with host paths rewritten to their in-container equivalents,
arriving **disabled** so you review them on its Schedule tab before they fire.

Still manual, and the intended next step for a fully declarative environment
carried by `adopt`/`migrate`: a per-agent **tool/lib manifest**
(`requirements.txt`/`setup.sh`) run on provision and rebuild, so the volume
libs (above) are reproducible and portable.

Until then, reconstruct the libraries by hand as above; the Stock Watcher
migration is the worked example.
