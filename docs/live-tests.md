# Live tests

The unit suite, the click-through and CI fake Docker, OpenClaw, Telegram
and the machines. The live tests do not: they run against a real install,
real containers and real machines, so they find what fakes cannot (a runner
that had lost its image, a copy too slow for its time limit, 2026-10-08).

They run **before a release reaches anyone else**:

1. Release as usual. The main machine deploys every tag (it follows
   `latest`), so the live install now runs the new release.
2. `node scripts/live.mjs due` lists the live tests due for what the install
   runs, and why.
3. Run them all: `node scripts/live.mjs run-due --ai-source "<name>" [--args runner-scenarios="--old-image <image>"]`
   (or one: `node scripts/live.mjs run <name> [-- its own arguments]`). Each
   result is added to [live-test-runs.md](live-test-runs.md); commit it.
   The batch selects its release once and passes it to every child. An
   install-based child checks the serving version before starting and again
   before recording a pass. A deploy during the batch can make the batch fail.
4. Promote. `scripts/promote.sh` refuses while any test is due for the tag,
   except one marked `notGating` in `scripts/live.mjs` (`telegram`), which
   `due` still lists and `run-due` still runs. `HATCHABOT_PROMOTE_IGNORE_LIVE=1`
   overrides the gate, as `HATCHABOT_PROMOTE_IGNORE_CI=1` does for CI; a
   rollback is not held to it.
   An override or a rollback needs `HATCHABOT_PROMOTE_REASON='<why>'`: it is
   printed and kept in the promote commit's message (`git log -- channels.json`).

A test is **due** for a release when it has never passed on that release or
an earlier one, when a file in its area changed since the release it last
passed on, or when a run since it last passed, on that release or one
between, failed (the pass before it does not clear it, and a later release
that changes nothing in its area does not forget it). One that runs an agent
on the install is due too while its passes were on an older OpenClaw than the
release ships (below, "A release that ships a new OpenClaw"). A run that skipped
(nothing to test with, or a part it could not run) does not count either
way, and a run that tested nothing fails. The gate
stops if Git cannot read the history or file contents needed to compare releases. It
counts only runs that are committed: `due` says when some are not yet.
`node scripts/live.mjs list` shows each test's last result. When the newest
`core-features` pass skipped C1, `due` and `gate` warn with the reason,
the last release with verified search, and any intervening C1 failure.
A confirmed refusal alone leaves promotion open.

Run from dev main, even after main moves past the deployed release. Use `run <name> --tag vX.Y.Z` to select a release explicitly. Source checks (upgrade-check and smoke-adopt) use a temporary detached worktree at that tag. They install its locked dependencies with `npm ci --prefer-offline`, reusing the npm cache and omitting development dependencies when the tag includes tsx in its runtime dependencies. The runner removes the worktree and writes the ledger on main. The Google and core scenarios run the current harness and load their product inputs from the installed release tag with its locked npm dependencies. These inputs use the offline npm cache with lifecycle scripts disabled. A cache miss stops the scenario before creation. Browser and console sign-in use the reference signer from that tag.

After publication, all three clean installs install the selected tag on a fresh
VM and verify the version reported by its doctor. Ubuntu 24.04 also starts a
separate VM on stable and upgrades its existing owner to that tag. The ledger
names the paths completed. A wrong or missing final version records a failure,
as does any non-zero exit.
When a VM stops by itself or never gets ready, the run says it is the VM's or
the machine's failure, not the install's, with the load average and LXD's log;
it still fails, so run it again on a quieter machine.

The clean installs are due again when anything an install or an upgrade
runs changes: the installer and setup, the upgrade and its helpers, the
restart, the timers that start an upgrade, the main machine's deploy, and
the uninstall. The default image exercises `hbt upgrade`.
`test/liveTests.test.ts` fails when a script the install or an upgrade runs
is in no test's area. The installer’s CLI launcher, environment sync, systemd units,
service startup and first-account sign-in also make all three clean installs due. Shared CLI and route files trigger the installs on changes to the commands and wiring they exercise.
The register accounts for tracked source and deployment files. Files outside
the current live scenarios have an explicit reason in `test/fixtures/no-live-test.txt`.
Mac launchd jobs are checked by hand (below, "Not automated").

The candidate gate and the restore drill read the settings of the folder
they run from: its `.env`, its database and the docker context written down
beside it. So `run` runs the live install's own copy of each, from the
install's folder, as its service runs there: `HATCHABOT_PROD_DIR` (in this
shell or in `~/.config/hatchabot/env`), else `~/hatchabot-prod`, where
`scripts/deploy-release.sh` puts each release. A folder without the script,
or holding another release than the one the install answers, runs nothing:
set `HATCHABOT_PROD_DIR` to the folder the install runs from. Run from this
checkout, they asked the checkout's Docker and data, not the install's
(HB-1759).

A big file most releases touch (`src/api/routes.ts`, `src/cli.ts`,
`src/store/store.ts`) is in an area as `{ path, near }`: a change there makes
the test due only when a changed line, or the route or command it sits in,
matches `near` (the test's own routes and commands). A test this machine
cannot run (an `arch` it is not) is listed by `due` and `gate` as one to run
on a machine that can; it does not hold the gate here.

### A release that ships a new OpenClaw

`hbt upgrade` onto a release moves an install's agents to the OpenClaw the
release ships (`ARG OPENCLAW_VERSION` in `docker/Dockerfile.runtime`). The main
machine's deploy moves no image, so the live tests there run on the OpenClaw
that install was already on, and a pass on an older one says nothing about the
one everyone else gets (HB-2121). So a test that runs an agent on the install
(`agentOnInstall` in `scripts/live.mjs`) is held to more:

- its pass counts when its row names the OpenClaw the release ships, or a newer
  one. `due` and `gate` say when it was a newer one;
- a pass on an older one, or a row that names none, leaves it due, whatever
  changed in its area, and `due` and `gate` say why.

Before you run what is due for such a release, make its OpenClaw the install's
default image ([Trying a newer OpenClaw](releasing.md#trying-a-newer-openclaw)):
the tests' agents are built on that. (`capabilities` makes none, it reads one
that is there: rebuild that one onto it too.) `run` and `run-due` warn first
when the install is on an older one.

The clean installs are not held to it: their agents run in a VM, on the image
the release brings. Nor are the tests that run no agent: `privacy`,
`restore-drill` and `upgrade-check`. `smoke-adopt` is held to it by the image
it builds its agent on, which is not the install's: `hatchabot-runtime:latest`,
or the one `HATCHABOT_IMAGE` names in the shell you run it from. Its row names
that image's OpenClaw.

| Test | Proves | Needs | Time | AI turns |
|---|---|---|---|---|
| `privacy` | Nothing GitHub serves names this household's private values (agents, people, bots, machines, `.env` secrets): main's files and their names, every commit (authors, messages) and tag since the 2026-10-09 scrub, ref names, release notes, issues; no tag is from before 1.0 or off `main`; this checkout's pre-push runs the check. Anything it cannot read fails it (exit 3) ([privacy check](releasing.md#the-privacy-check)). Due on every release | This machine's install, `gh` signed in, and the pre-push hook (`node scripts/privacy-check.mjs --install-hook`) | 1–3 min | none |
| `capabilities` | The production health probe reads the configured search, memory, plugins, chat routes and added commands on one existing agent. On OpenClaw 2026.9.8 it reports search activation as unobservable when the selected provider is installed and gateway health omits it. Other unknown required readings fail the run. | A running agent you own. The owner-only health preview derives its requirements from the same settings as the sweep, including peer commands. It prefers an agent with chat, skips ambiguous search choices, and reports any confirmed missing piece it encounters. Use `-- --agent <id>` to select one. | 1 min | none |
| `runner-scenarios` | Moves and rebuilds between this machine and a runner, across OpenClaw versions; each machine's memory search; Install image ([runner-test-runs.md](runner-test-runs.md)) | A runner: `-- --runner "<name>"`, plus `--old-image <a pre-2026.8 image on it>` once it is current (without it the summary and ledger record phase A as skipped, even when phase B passes). A run that completes A but skips B records phase B. The ledger requires the final confirmation that both phases passed. `--old-image` points the runner's default image at the old one until A1 is done (back on Ctrl-C too): run it when nobody is creating or rebuilding agents there. **Install image changes what the runner's agents are rebuilt onto.** A runner that is behind gets this machine's image (scenario I) in every run but `--no-image`, as phase B needs; run it when that is wanted. Install image is checked in every run (HB-2032), on the name Install publishes: this machine's default as the install answers it (`GET /v1/runtime/images`, what `HATCHABOT_IMAGE` names), not `hatchabot-runtime:latest` unless that is the setting. I0, in every run, `--no-image` too, changes no name an agent uses: this machine's image under that name is named by its id under a scratch name (`hatchabot-runtime-check:<uuid>`), copied to the runner as Install copies it, read there and removed from both (on Ctrl-C too); the copy must be the image read here, with the same id when both machines have Docker's classic image store (printed, not asserted, with the containerd snapshotter on either side). On a current runner, I, Install through the app, runs only when the runner's image under that very name is this machine's image by id, or the same build by its labels (OpenClaw, extra packages, build inputs, user; on another CPU, the published image of that OpenClaw with the same extra packages, run as node); it says which. Otherwise it prints `Skipped I` with both images and installs nothing; the run can still pass, and its row says why Install image did not run. I checks the runner's image under that name is the image read here, built for the CPU its Docker runs (`docker version`), and that no stage (`<repo>-check:<uuid>`) is left. What the gate proves: the copy by id and its read-back on real Docker, between this machine's image store and the runner's (the row names both and whether the ids were the same), in every run; Install itself (its inspect, stage, `stagedThere` and `publishTag`) only when I ran, which the row says ("Install image of <name> (…) copied", or why it did not run). A pass needs the summary's `Install image check:` line. Run it with this machine and the runner on each kind of store you have (the side that saves and the side that loads both count) | 20–40 min (the copy check and Install add the copy's minutes) | none |
| `transfer` | Clone, a template shared with its memory and imported, and download → delete → restore: each copy runs web-only and still finds its notes by meaning. After a large download, Start brings the source back with its payload intact. The test frees the slug and imports under a new agent ID with the same checksum. The release ledger requires the checksum reported by this framed round trip. Import and restore follow interrupted receipts for up to 20 minutes. A timeout fails the check and reports the operation ID for cleanup | Room for 3 agents overall (2 reserved for the large check); Hatchabot 2.208.0+. Run at the local systemd listener, using the service’s pinned Docker daemon and a running agent with a standard local volume. At 200 MiB the preflight budgets 824 MiB for the volume, download, server stage, importer scratch copy and archive overhead, plus a 1 GiB reserve. Set `-- --large-mib N` to test a larger payload and allow the copy size in the upload limit | 15–30 min | none |
| `apps` | An app installs into an agent (its tests run there), its scheduled command runs by itself, an update keeps its config, a release with failing tests is refused, rollback and stop work | Room for 1 agent | 10–15 min | none |
| `console` | The app's own page at the public HTTPS address runs whole under its policy, which runs no inline script: its scripts, the version it names, Google's sign-in in identity mode, nothing refused, signed out and signed in (C0, HB-0812). A real browser opens an agent's console there: a secure context and its app starts; with a sign-in key, also that its live connection opens and carries messages | Local tag for the installed release; `HATCHABOT_PUBLIC_URL`; room for 1 agent; a sign-in key for the live connection (it admits a signed-in browser only): `-- --signin-key <file>.key`, or `~/.config/hatchabot/signin-live-test.key` with its `.pub` as `HATCHABOT_SIGNIN_KEY_FILE` (docs/signin-links.md); without one the run is a SKIP | 2–5 min | none |
| `browser` | An agent's own browser: off by default; switched on it opens and reads a real page; none of the agent's files in it; scripts and private addresses refused, and a page that sends itself to one later does not reach it (the agent itself still does); the sign-in panel signs it in to a public demo login page through the app's routes, and the agent's own tool then sees the signed-in page; with Keep its logins on, that sign-in outlives an agent restart, and is gone after Forget logins (its old profile deleted from the machine); it follows an agent restart; switched off it is gone, its kept profile too | Local tag for the installed release; room for 1 agent; internet from the agents; HTTPS `HATCHABOT_PUBLIC_URL` and a sign-in key for the panel and kept-logins checks: `-- --signin-key <file>.key`, or `~/.config/hatchabot/signin-live-test.key` with its `.pub` as `HATCHABOT_SIGNIN_KEY_FILE` (docs/signin-links.md); without a key those checks and the run are a SKIP | 11–16 min | none |
| `google-plain-request` | Under Code Mode, an agent told of an attached account runs `gog` for a plain request that names no command, and answers from the result. A stand-in `gog` over a made-up mailbox: it does not show that a real mailbox answers. Before the stand-in is put there, the image's own `gog` is given a made-up account with "no send" by the release's own code, and refuses to send from it | Local tag for the installed release; room for 1 agent; no Google account | 3–5 min | one |
| `skills` | Selection reaches the runtime; customized instructions survive disable/re-enable and explicit replacement/rollback; a plain Code Mode request invokes its skill fixture; isolated practice observes skill and sample reads, and its tokens are in the agent's usage exactly once | Room for 1 web-only agent on the local machine and a configured AI source; no Google account or external browser service | 10–18 min | two |
| `core-features` | A new agent, with each core feature used through its running gateway as a conversation uses it: its web search is answered by the fleet’s active provider (Brave requires its fleet key), with the agent’s configuration checked against the same selection, it reads a web page, its memory search tool finds a note by meaning, every plugin Hatchabot relies on is on it (`RELIED_PLUGINS`), and one model turn reads and writes a file with its tools. On OpenClaw 2026.9.7 or newer, resetting that conversation must produce a new dated workspace memory excerpt identifying the outgoing session and containing the turn. The reset must leave call and token totals unchanged. An older stable version with a patch number can skip the reset check and the ledger names the reason. An unknown or patchless version fails the check. A confirmed quota, rate limit or automated-traffic refusal from the expected provider skips C1. When OpenClaw hides why DuckDuckGo's search failed ("provider_error: Search failed"), the test asks DuckDuckGo from the agent, and only its HTTP 202 counts as a refusal. The row records the reason. The remaining checks still gate the release. The web fetch must return the title of RFC 2606 from the RFC Editor. Due on every release | Local tag for the installed release; machine-owner token to read fleet search settings; room for 1 agent; internet from the agents; one search query | 4–8 min | one |
| `telegram` | Telegram on a real agent, with a throwaway bot: an agent given the bot rebuilds with it, its gateway reports the channel configured, running and connected, its chats are routed to this agent (and to no bot that is gone), and its gateway sends a message to the owner's own Telegram. With `-- --inbound`: a message the owner sends the bot from their phone reaches the agent (a pairing request, if one comes, is approved as the owner's own) and is answered. A bot cannot be sent a message by another bot, so that part needs a person: without `--inbound` it is not run and the run is a SKIP. It gates no release (the owner's choice: Telegram is in daily use on the main machine), so it is due until a run with `--inbound` passes, and holds nothing back meanwhile. The app parks a pasted bot among the spare bots when its agent is deleted; the test takes it out of the pool again, before and after | Room for 1 agent; a bot made with @BotFather for this test alone, its token in `~/.config/hatchabot/telegram-live-test.token` (mode 600; without it the run is a SKIP); the owner must have pressed Start on the bot once (the `--inbound` run does that) | 4–8 min | none (one with `--inbound`) |
| `candidate-gate` | An agent on an image builds, answers, and keeps its memory search and tools; every plugin Hatchabot relies on is still on the agent (bundled by that OpenClaw or installed from the image) and one web search through its running gateway is answered by the provider it was built for (DuckDuckGo not answering is only a warning); and whether one practice turn on its OpenClaw keeps its transcript in its own state folder, where Practice reads it, and not in the agent's own, so it is counted once: if so, Practice may move to that release (HB-1418; only a warning when not) | Machine-owner token for fleet search settings. The image (default: this machine's default) | 5–10 min | two |
| `regress-autonomous` | An agent made from the CLI answers, remembers, runs a task on demand and on its schedule, pauses, and keeps both across a restart | The live install | 10–15 min | about eight |
| `restore-drill` | The newest complete nightly backup restores, every agent's archive into its own throwaway volume (no network, no secrets mounted), without touching the live system; writes its record under `<backups>/drills` | A backup set | 10–60 min | none |
| `upgrade-check` | Databases made by older releases open with this one | Nothing (temporary databases) | 2–5 min | none |
| `smoke-adopt` | Switching to Hatchabot: an OpenClaw agent is found and adopted web-only on a throwaway control plane; its workspace and tasks arrive, its console answers, its data folder mounts, a live model change appears in the ledger, and Inspect reads the workspace after archive | An agent image on the OpenClaw the release ships: `hatchabot-runtime:latest`, or the one `HATCHABOT_IMAGE` names (its own ports); `-- --with-telegram` takes over a bot from the exported `HATCHABOT_SMOKE_BOT_TOKEN` | 2–5 min | none |
| `clean-install` | On Ubuntu 24.04, upgrade a stable install and sign in and recover with its existing owner. On a separate fresh VM, run the target tag’s published installer, verify its listener version and run the installed backup unit to produce a fresh registry backup, create and recover its first owner, and run the agent regression | LXD here; `-- --ai-source "<name>"` (without it the agent step does not run, and the run is a skip); stop the VM after | 30–60 min | about eight |
| `clean-install-ubuntu-2204` | The fresh-target path on Ubuntu 22.04, the oldest glibc the bundle supports (a glibc bug broke stable there once) | As `clean-install` | 20–40 min | about eight |
| `clean-install-debian-12` | The fresh-target path on Debian 12 | As `clean-install`, plus the local LXD image `hb-debian-12`, made once with `scripts/make-debian-test-image.sh` from Debian's own cloud image (LXD's image server has no arm64 Debian VM image). It runs on either CPU | 5–40 min | about eight |
| `shared-host` | Two tenants on one machine cannot reach each other | Test VMs. On hold with Hatchabot Cloud: never due | 30+ min | none |

**No live test uses a Telegram bot.** Bots are scarce (about 20 per Telegram
account), so every test agent is web-only. One found with a bot is deleted at
once, which hands the bot back to the pool, and its test fails.

Tests that make agents on the live install run **one at a time**: an account
near its agent limit (`HATCHABOT_MAX_AGENTS_PER_ACCOUNT`) has room for few,
they share its Docker, and the runner test points the runner's default image
at an old one while it runs. Tests flagged `parallel` in the register touch
no agent — `privacy` (reads GitHub) and `upgrade-check` (temporary
databases) — and `run-due` runs them alongside the others, each test's output
in its own log file. The three clean installs make no agent on the live
install, but they also run one at a time: a VM started alongside the others
kept stopping by itself (HB-0381). Give them a source with
`run-due --ai-source "<name>"`.

**Curated skills acceptance:** after deploying the release, run
`node scripts/live.mjs run skills` from a live-install session. It creates one
uniquely named web-only agent, checks selection through rebuild and next start,
and verifies that customizing, disabling and re-enabling Writing preserves the
exact file contents. It also refuses an ordinary update of customized instructions,
then explicitly replaces and rolls back the file to its exact original bytes.
One ordinary-language request under forced Code Mode must
invoke a local fixture described only in the skill and use the fresh receipt it
returns. A second AI run exercises the isolated practice API and must report both
skill and sample reads. Its tokens must then be in the agent's usage exactly once
(HB-0933): Practice recorded it as one run, with its calls, from its transcript
in the practice's own folder, which the usage sampler never reads (a record of
only what the run reported holds no calls, and fails); the agent's total is its
own models' tokens plus its practice's, once; and on each model the practice ran
on, the agent's own calls rose by fewer than the practice made there, as a copy
of the run in its own transcripts would bring all of them. Each part is read
apart in the usage answer, so a call of the agent's own meanwhile (a heartbeat,
say) on another model, or fewer calls on the practice's model than it made
there, is told from a copy whatever its tokens (HB-1249). As many calls of its
own on that model as the practice made (one heartbeat beside a one-call
practice) read as a copy: the failure says so and asks for another run.
The runner
checks actual invocation evidence and removes only its own agent, including on
failure. Requests, commands and cleanup have time limits.
This proves a real model uses the fixture; it does not exercise Google, web
research or browser services. Do not run it from a coding session.

The separate isolated protocol check needs no model, install, credentials or
network. Given the full official OpenClaw 2026.9.8 source tree, run
`node --import tsx scripts/skills-contract.ts /path/to/openclaw-2026.9.8`.
It verifies hashes of the pinned source modules before executing them with
temporary workspace files, a temporary HOME and command shims. Nine scripted
scenarios cover all seven skill reads, browser and research tool calls, Google
and app commands, delayed peer-command polling, Jira browser reads, image-provider
discovery and generation fixtures, and missing-tool boundaries.
This validates the Code Mode protocol, not a model's skill choice or full
workspace discovery. Ordinary-model acceptance still requires the live test.

Not automated (check by hand before a release that touches them): Telegram
end to end (only a person can message a bot), including a pool bot handed
to a new agent (send a message to a free pool bot, make a test agent that
takes it, and see that the agent never gets that message; the
`pool.updates_dropped` log line says the lease cleared it), Google connections
(`node scripts/connection-health.mjs` reads yours; Test Gmail on the agent's
Connections, then a plain request for mail in a fresh chat on an agent with an
account attached), a runner going to sleep
mid-move, an install on a Mac.

For **console math**, also check the deployed console after reopening its tab:
use a disposable conversation to request population and sample standard-deviation
equations with LaTeX fractions, sums and square roots. Confirm the finished reply
typesets both equations, copying the reply preserves its source, subsequent
streaming messages still complete normally, and wide equations scroll inside the
message on a phone. Check a shared-agent console too. Assets must load from that
console's own authenticated path with no CDN request or CSP error. The automated
browser fixtures cover the renderer and pinned message markup; this live check
verifies the real runtime still presents that markup. Record it alongside the
console run before promotion; do not claim it from a coding-session fixture.

Each test's area (the files that make it due) is in `scripts/live.mjs`
(`LIVE_TESTS`), with its command. The tests that make agents use names that
say so and delete them at the end, pass or fail; the ones that make VMs say
how to stop them.

## Adding a live test

Add it to `LIVE_TESTS` in `scripts/live.mjs` (name, command, what the
release under test is, area, needs, time, AI turns) and a row to the table
above; `test/liveTests.test.ts` fails until both name it. A test that can
have nothing to test (no token, no runner) prints `SKIP` and exits 0, which
is recorded as a skip, not a pass.
