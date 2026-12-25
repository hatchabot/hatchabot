# Setting up a runner

A **runner** is any machine this cluster runs agents on besides the control
plane itself — a laptop, a spare box, a cloud VM. The control plane drives its
Docker daemon remotely (usually over SSH); the runner needs **no Hatchabot
install** of its own.

The web app walks you through this (⚙ Settings → Hosts → Add a runner).
This page is the same flow with the reasoning and the troubleshooting.

## What a runner needs

1. **Docker** installed and running.
2. **SSH** reachable from the control plane (macOS: System Settings →
   Sharing → Remote Login; Linux: `sshd`). A tailnet address works great.
3. The control plane's **runner key authorized** — step 2 below.
4. The **runtime image** (`hatchabot-runtime`) present on its daemon — the
   app's *Install image* button copies it over if missing.

## The three steps

### 1. Prepare the runner

Install Docker, enable SSH. That's the only inherently manual part.

### 2. Authorize this control plane

In ⚙ Settings → Hosts, tap **"show the command"** and paste the snippet
into a terminal *on the runner*. It does three idempotent things:

- appends the control plane's **dedicated public key** to
  `~/.ssh/authorized_keys` (the key is generated server-side on first use —
  `~/.ssh/agentclaw_runner` — passphrase-less, used only for runners);
- adds Docker's usual directories to `PATH` for **non-interactive** shells
  (`~/.zshenv`, `~/.bashrc`) — on macOS, `docker -H ssh://…` otherwise fails
  with *"command not found"* because sshd's default PATH is `/usr/bin:/bin`.
  The line goes at the top of each file: most Linux `~/.bashrc` files stop
  early for non-interactive shells, and a line below that never runs. A
  `~/.bashrc` that has the line already is never rewritten: when it is not
  the one pair at the top (a snippet before v2.171.0 appended it), the paste
  prints a `NOTE:` saying what to move by hand;
- self-checks that `docker` answers.

### 3. Add the address

Enter a name and `ssh://user@host` (or `tcp://host:2376` if you've set up a
TLS-guarded TCP socket yourself). A `tcp://` runner is always spoken to over
verified TLS (`docker --tlsverify`) with this machine's client certificate:
`ca.pem`, `cert.pem` and `key.pem` in `$DOCKER_CERT_PATH`, else `~/.docker`.
Without them the address is refused; plain, unencrypted `tcp://` is not
supported. On add, the control plane automatically:

- pins its dedicated key for that hostname in `~/.ssh/config`
  (`IdentitiesOnly yes`) — this is what makes the **headless service** work:
  without it, ssh offers your personal keys first, and a passphrase-protected
  default key exhausts the server's auth attempts with *"Too many
  authentication failures"* the moment no ssh-agent is around;
- sets `StrictHostKeyChecking accept-new` for that host, so the first
  connection doesn't stall on a host-key prompt nobody can answer;
- puts that block at the top of `~/.ssh/config`, followed by `Host *` so
  everything you had there still applies to every host as before: ssh keeps
  the first value it reads, so a `Host *` of yours above it would win. The
  block names no user or port; those come from the address each time, so two
  addresses for one machine on different ports each reach their own. A
  block already there is left as it is. One that is not at the top, ended
  by a `Host *` (a release before v2.171.0 appended it lower down) is said
  on the runner's row, on Add and on **Check**, whether or not Docker
  answers, with what to move by hand; nothing is moved for you. A user or
  port line in it is yours to keep or drop: it is not said.
  (`HATCHABOT_SSH_DIR`, a setting for tests, writes the key and the block
  elsewhere; ssh reads only `~/.ssh/config`, so leave it unset.);
- pings the daemon and checks for the runtime image.

If the row says **runtime image missing**, tap **Install image** — the control
plane streams its local image over (`docker save | docker -H … load`). It's a
multi-GB copy; expect minutes on a tailnet.

When the runner's image is older than this machine's, **Check** names both
OpenClaw versions and offers **Update image** (the same copy). Agents there
move to it on their next rebuild.

The copy is compressed and runs in the background; the row shows how far it
has come. Over a Tailscale link that relays instead of connecting directly
(`tailscale ping` says "via DERP") it can take 15 minutes or more.

To check that moves to and from a runner work on your machines, run
`node scripts/runner-scenarios.mjs --runner "<name>"`. It takes 20–40
minutes, uses no AI turns, and deletes its test agents at the end. On a
runner already on the current image, add
`--old-image ghcr.io/hatchabot/runtime:2026.7.1-2` (or any image older than
2026.8 that is on the runner) to run the old-image cases too.

### Memory search on a runner

Each runner runs its own memory search service, so its agents keep memory
search when the main machine is off, and their memories never leave the
runner. The row's **Memory search** line shows its state. It starts by itself
with the first agent built there, or with **Start**
(`hatchabot embedder start --host <runner>`). The first start copies the
model over (about 330 MB) and pulls the engine's image on the runner. It
then takes up to 2 GB of the runner's memory under load and a few hundred
MB idle. On Docker Desktop it listens on the runner's loopback only.

## What runs on a runner

- Agents using an **API-key** AI source, or a **Claude Max setup-token**
  source. The machine-login Max source stays on the control plane machine —
  its `~/.claude` mount can't cross daemons (see
  [ai-profiles.md](ai-profiles.md)).
- **Host-folder data sources don't follow**: a folder path names the control
  plane's disk, so remote agents skip those mounts. Git-repo data sources
  work anywhere (they live on the agent's own volume).
- The agent's console publishes on the *runner's* loopback; since v2.34.6 the
  app reaches it through the runner's SSH connection. Everything else — Telegram,
  health checks, logs, Move — works normally (health and logs go over the
  Docker connection, and the Telegram gateway polls outbound).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `Connection refused` on add | SSH isn't enabled on the runner, or a firewall blocks 22. |
| `Permission denied` / `Too many authentication failures` | The step-2 snippet wasn't run (key not authorized), or an old hand-made config block shadows the managed one. Re-run step 2 (it also repairs a key an older snippet stuck onto the end of another line); check `~/.ssh/config` on the control plane for a `Host <runner>` block with `IdentitiesOnly yes`. An address in IPv6 form cannot be used: use a hostname or an IPv4 address. |
| `command not found: docker` | The runner's non-interactive PATH misses Docker (classic on macOS). Re-run the step-2 snippet; confirm with `ssh user@runner 'docker version'` — from a plain shell, *not* a terminal where an ssh-agent may paper over it. |
| Reachable in your terminal, unreachable in the app | Your shell has an ssh-agent the service doesn't. The managed config block avoids agents entirely — verify with `env -i HOME=$HOME docker -H ssh://user@runner version`. |
| Provision fails with "workspace failed" | Runtime image missing or stale on the runner — use **Install image**, then Retry. |

## Removing a runner

**Drain** it (stops every agent), **Move** the agents you're keeping to
another runner, then **Remove**. The managed `~/.ssh/config` block and the
runner-side authorized key are left in place (harmless); delete them by hand
if you want a clean break.
