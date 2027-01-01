# Releasing Hatchabot

## Versioning

- **Semantic versioning.** `MAJOR.MINOR.PATCH`: a feature bumps MINOR, a fix
  bumps PATCH, a change that needs operator action (env, units, data layout)
  bumps MAJOR. The CHANGELOG is the contract; "Upgrading" notes go at the top
  of the entry that needs them.
- **A tag is a release.** `vX.Y.Z` tags on `main` are the only things a user
  should install. They are made in the private dev repo and reach the public
  repo only through the publisher (below, "How a release reaches the public
  repo"). `package.json` must carry the same version (the web app shows it
  at the bottom; the server stamps it at boot).
- **CHANGELOG.md is written with the change**, not at release time — every
  user-visible commit adds a line under the version it ships in.

## Work a release needs at upgrade time

Put idempotent host changes in `scripts/upgrade-step.sh`. Both bundle and Git upgrades run the target tree’s `scripts/restart.sh` after installing its files and dependencies. It calls the step before restarting. Add new work before the service refresh so it finishes before a macOS bootstrap starts the job. Keep the doctor check read-only. The production deploy calls the same step in the checked-out tree before its systemd restart. A health probe does neither.

The step changes only a recognised older start command in the installed user service. It keeps the owner’s other settings and the file mode, replaces the file from a checked snapshot and reloads the manager. On macOS a successful bootstrap starts the job. A refusal prints a warning and the driver proceeds to its ordinary restart and health check. Doctor also reports user drop-ins that set `ExecStart`.

A deploy driven by a copy of `deploy-release.sh` from before the hook skips the step even when the target release includes it. Doctor reports the older launcher. From the target checkout run `./scripts/upgrade-step.sh && systemctl --user restart hatchabot`.

Rollback and interrupted repair run the restored release’s step when it exists. An older step leaves an unknown newer launcher in place and warns. **A release introducing a launcher that older steps cannot recognise must say in its Upgrading notes that rollback requires reinstalling the restored release’s unit.** Doctor’s unknown-launcher advice also explains this rollback requirement. A target from before the hook uses its historical restart behavior. Use its service installer with the saved service PATH when its launcher needs restoring.

## Branches

- Work happens in the private dev repo `cksci/hatchabot-dev` (every clone's
  `origin`). The public repo `hatchabot/hatchabot` is the remote `public`,
  read only (push `DISABLED`): it changes only through the publisher.
- `main` is the stable trunk: every commit on it is tested (CI runs typecheck,
  unit tests and the e2e suite) and deployable.
- Every change lands by pull request (`house land`), so CI has run
  before it reaches `main`: it waits for every check, among them those
  `house.toml` names (test, ui, secrets, upgrade, kit-checks, doctor), and merges
  with a rebase. GitHub refuses any other way in: the ruleset
  `kit-dev-main` on the dev repo's `main` (the publish kit's `kit protect`,
  since 2026-12-29) takes pull requests only, merged by rebase, with the
  first five of those passed (`house land` waits for doctor too), and
  nobody may bypass it. A job renamed in a workflow is renamed in that
  rule and in `house.toml` too. `house` is the
  maintainer's command for all their repositories, installed on their
  machine and not part of Hatchabot: `house.toml` is what it reads here, and
  `house land --help` has its options.
- `house land` merges a pull request itself, by rebase, once every check of
  the commit it pushed has passed, those in `house.toml` among them. One of
  those that was skipped, or that its workflow ended without, is a failure.
  When a check fails, or `main` moves on meanwhile, it closes the pull request
  and deletes its branch: the commits stay on local `main`, to fix and land
  again. It exits 0 when landed, 1 when that failed, 2 when it refused before
  pushing anything, 3 when it stopped waiting (60 minutes, or `--timeout`;
  the pull request is still open then) and 4 when it landed but local `main`
  could not be brought to it. `--no-wait` opens the pull request and exits 0,
  and nothing merges it by itself.
- **A change to the checks themselves** (a workflow, `house.toml`, the land
  hook, the kit checks or gitleaks' settings) is judged by its own version of
  them. `scripts/land-hook.sh` names those files when it lands one, and does
  not refuse it (decided 2026-12-29).
- What reaches users is gated after `main` too: `release.sh` asks CI on the
  commit's push to `main` and tags nothing it did not pass (below, "How CI
  gates a release").

## The house check (`house doctor`)

`house.toml` names the release of the maintainer's house standards this repo
follows, and `house doctor` compares the two; since v0.7.0 that includes that
the files and functions named in `docs/troubleshooting.md` and
`docs/architecture-map.md` exist. Since v0.8.0 it also warns, and never fails,
when the newest run of the nightly mutation check on `main` failed or is a week
old (`[nightly]`); a runner has no login to ask, so run it here to see that.
It runs on every pull request
as the `doctor` job (`.github/workflows/house.yml`, dev repo only: the
published copy never runs, as the action it uses is private). The gate itself
stays in `ci.yml`'s jobs, so this is `house doctor` and not `house check`.
To follow a newer release, run `house follow`: it changes `standard` in
`house.toml` and the commit and release of the action in `house.yml` together
(`test/scriptsLandHook.test.ts` holds the release names to each other), then
runs `house doctor`. Read what changed in the rules too: doctor does not prove
every one.

## The kit checks (known vulnerable pins, unsafe code patterns)

The publish kit's dependency and code checks (publish-kit SPEC.md section
14) run on every pull request as the `kit-checks` job
(`.github/workflows/kit-checks.yml`, dev repo only) and in `kit preflight`
before a tag: `osv-scanner` over `package-lock.json`, and `opengrep` with the
kit's security rules over the tree. Every hit blocks. Locally:

```sh
python3 -I scripts/kit_checks.py      # fetches the pinned tools once into ~/.cache/publish-kit/checks
```

`scripts/kit_checks.py` is an unchanged copy of the kit's
`checks/kit_checks.py` (`kit doctor` compares the two; a new kit release
means copying it again). Fix a hit rather than except it; an exception in
`kit-checks.toml` names one advisory id and lock file, or one rule and path,
with a reason and an expiry date, and is published with the file, so its
reason carries no private values. `nosemgrep` comments and `.semgrepignore`
files are not honoured.

The scan's summary says how many files it "parsed in part": its bash parser
stops at a few forms bash takes, and reads none of a file it stops at on
line 1. Seven scripts are written without those forms and scanned whole:
the three every upgrade and deploy runs (`scripts/upgrade.sh`,
`scripts/deploy-release.sh`, `scripts/upgrade-helpers.sh`) and the four
that keep copies of their helpers (`scripts/restart.sh`,
`scripts/setup-host.sh`, `scripts/first-run-link.sh`,
`scripts/ensure-deps.sh`). `test/scriptsCodeScan.test.ts` holds those seven
to it and names the forms (HB-1482). The other scripts are not held to it,
and some are still parsed in part, or not at all: among them
`scripts/uninstall.sh`, `scripts/backup-volumes.sh`,
`scripts/restore-drill.sh`, `scripts/follow-latest.sh`,
`scripts/follow-channel.sh` and `scripts/install-service.sh`.

## How a release reaches the public repo

The publish kit (`cksci/publish-kit`) runs it, from the private
`cksci/publisher` repo:

1. `scripts/release.sh X.Y.Z` tags the version commit in the dev repo (an
   annotated `vX.Y.Z`, pushed by name).
2. The publisher picks the tag up on its next run (scheduled runs come
   hours apart; `gh workflow run publish.yml -R cksci/publisher`, or Actions
   → publish → Run workflow in the browser, starts one). Its gate scans
   everything that would become public — every file, the text inside binary
   files, the release notes — against keyed fingerprints of this
   household's private values (from `scripts/private-values`, below),
   generic personal-data patterns and gitleaks.
3. A clean gate opens a digest issue in `cksci/publisher`
   (`hatchabot vX.Y.Z publishes at <time>`: the notes, the changed public
   text). Skim it. To stop this release, add the label `reject`; to stop
   everything, set the publisher's `HOLD` variable.
4. After 1 hour, the gate runs again with a fresh set, then the publisher
   pushes one commit (`Release vX.Y.Z`: the tag's files, the maintainer's
   name with the GitHub noreply address) and the annotated tag to the
   public repo. Only its deploy key may (the `kit-main` and `kit-tags`
   rulesets).
5. The tag push starts the public repo's `release.yml` (below), which
   builds, attests and publishes the GitHub release. Then it is `latest`.

A gate hit opens an issue in `cksci/publisher` (rule, path, line and
fingerprint id; never the value). A blocked tag is final: fix it and
release the next patch version. A moved dev tag cancels its release.

Never published (`publish.toml` `exclude`): `publish.toml`,
`.github/dependabot.yml` (Dependabot runs in the dev repo), `backlog.md`
(the open bugs and tasks) and `backlog-archive.md` (its closed entries,
moved there by `scripts/docs-archive.mjs`), `docs/architecture-spec.md`
(the architecture review; its specification is public in
`docs/architecture.md`) and the provider `scripts/private-values`.

### A change to `publish.toml`

The publisher keeps its own copy of `publish.toml`
(`projects/hatchabot.toml` in `cksci/publisher`), and its gate holds every
tag to it, a release's and the fast lane's: the tagged commit's
`publish.toml` must equal that copy, compared as parsed TOML. A change made
in the dev repo alone (a path added to `exclude`, a shorter wait) leaves the
tag incomplete on every run, with the issue `hatchabot: vX.Y.Z: the gate
could not finish` (`the candidate's publish.toml differs from the
publisher's copy (exclude)`), until the copy matches. v2.191.0 waited so,
as a release had before it when `backlog.md` was excluded. So:

1. Land the change in the dev repo as usual.
2. Let every release tagged but not published yet publish first. A changed
   copy strands each candidate gated under the old one: it is gated again
   at the end of its wait, against the copy as it is then, and stays
   incomplete on every run while the copy differs from its own file
   (publish kit backlog B-010), until a newer release publishes and
   supersedes it.
3. The owner sets `projects/hatchabot.toml` on `cksci/publisher`'s `main` to
   the new `publish.toml`. `kit preflight hatchabot --tag vX.Y.Z` (the owner
   runs it, in the dev clone: it reads the publisher's copy, which this
   machine's token cannot) shows a mismatch before tagging.
4. Tag: `scripts/release.sh X.Y.Z --publisher-copy-matches`.

A change made on the publisher's side alone (an edit of the copy, `kit
adopt … --apply`, a kit release that changes the file's form) is not seen
by the check below and stalls the next tag just the same: mirror it in the
dev repo's `publish.toml` in the same breath, and land that before the
next tag (`kit adopt` writes the dev clone's file too, to be committed).

`scripts/release.sh` stops before tagging (exit 4) when the commit's
`publish.toml` is not the newest release tag's, and when there is no
release tag to compare with (a first release): it prints what changed, the
whole file to set the copy to, and the releases and fast-lane tags still
waiting to publish (a blocked one is listed too; one waiting only because
its `publish.toml` is already the new file is rescued by the change, not
stranded). It compares the files byte for byte, where the gate compares
them parsed: two equal files surely pass the gate, and a comment or
spacing changed alone, which only stops it needlessly, is gone past with
`--publisher-copy-matches` (the copy then needs no change). The newest
release tag is the baseline whether it is published or not, so when it is
not and its `publish.toml` is not the newest published release's, the
check passes with a warning (`⚠ … is not published yet and its
publish.toml is not vA.B.C's …`): a `--publisher-copy-matches` given before
the copy was changed would otherwise hide the mismatch from every later
release. Check the publisher's issue for that release then.
A promotion stops the same way, before anything lands (below, "Moving a
channel").

## Channels — releasing fast without moving new users

A tag is a release, and **releasing makes it `latest` — nothing more**
(the newest release also moves the runtime image's `:latest`). `latest` is
the release GitHub says is published latest: the release workflow publishes
a tag only once its public CI passes, so a tag whose CI failed (no release,
or a draft) is never `latest`. Bundle and checkout installs ask GitHub alike
(`scripts/release-latest.sh`, read by `scripts/release-target.sh`; a checkout
asks about the repository its origin names), and a checkout installs that
tag by its exact name from origin. Before HB-1958 a checkout's `latest` was
its highest tag. The channel timer on a checkout asks GitHub only when
`git fetch` brought a tag above the release it runs, so an up-to-date tick
makes no request. Not yet everywhere: the main machine's follower
(`scripts/follow-latest.sh`) and `hbt deploy` with no version still take
the highest tag until HB-1958's next parts land; the follower deploys only a
release that is published (`verify_release`).
New installs take **`stable`**, which names a release in `channels.json` on
`main` and moves only when you say so:

```sh
house promote beta v2.32.0                # beta   → v2.32.0
house promote stable v2.32.0              # stable → v2.32.0
house promote stable v2.32.0 --dry-run    # what would move, and no more
./scripts/channels.sh                     # where every channel points, and the releases
```

**Decided (2026-12-04): `latest` takes every release before its live tests
run.** The live tests run on the main machine, which follows `latest`
(`follow-latest.sh`, `deploy-release.sh`): a release has to be there to be
tested, so holding `latest` back for them would hold back the tests
themselves. `latest` is the channel of what was released (`release.sh`
tagged it once CI passed), not yet what passed the live tests; the gate on those is the move of `beta` and
`stable`, which is refused while a live test is due or failed on
the release (docs/live-tests.md; the `telegram` test gates nothing). When the
release ships a new OpenClaw, the tests that run an agent on the main machine
are due until they have passed on that OpenClaw or a newer one: a deploy does
not move the main machine to it, and an upgrade moves everyone else (HB-2121,
docs/live-tests.md, "A release that ships a new OpenClaw"). An install that chose `latest` takes a
release as soon as it is out, as the main machine does.

### Moving a channel

`house promote` is the maintainer's shared command (above, "Branches"). Since
2026-12-31 it moves this repo's channels, in place of a script of its own
(HB-2249). Run it in the development checkout. It makes its own checks, then
runs this repo's: `scripts/promote-hook.sh`, the `promote` hook in
`house.toml`. Nothing has changed anywhere when either refuses.

What `house promote` checks:

- **The checkout.** It is on `main`, exactly as GitHub has it, with no
  uncommitted change to any file git tracks.
- **The release.** `vX.Y.Z` is an annotated tag on a commit of `main`, and
  the public repo has it. The tags of v2.163.0 and older are lightweight, so
  no channel can go back that far; nor can one name a pre-release tag.
- **The order.** `stable` is never ahead of `beta`. Moving `stable` past
  `beta` takes `beta` along (accepted by the owner on 2026-12-29), and `beta`
  cannot go below `stable`: move `stable` back first.
- **A move back** needs `--back`. No question is asked.

What the hook checks:

- **The release's page.** The release is published on the public repo, not a
  draft, with its `release-manifest.json`. A tag whose release workflow
  failed or is still running is refused: installs and the image move need
  what it builds.
- **`publish.toml`.** On `main` it is as the newest release tag has it (above,
  "A change to `publish.toml`"): the publisher's gate holds the promotion's
  tag to its copy of the file, as it does a release. Release first, or have
  the owner change the copy and say so (`Publisher-Copy-Matches`, below).
- **The live tests**, going forward only: none is due for the release
  ([live-tests.md](live-tests.md)).
- **CI**, going forward only: the dev repo's run for the push to `main`
  passed on the release's commit. It waits up to 45 minutes for one still
  running. The public repo's run on the release must not have failed either
  (the owner's decision of 2026-11-02, HB-0389); one still running, or that
  cannot be read, is only said.

`--dry-run` makes the first set of checks and shows what would move. It does
not run the hook. To ask the hook alone, which changes nothing but the tags
it fetches:

```sh
HOUSE_PROMOTE_CHANNEL=stable HOUSE_PROMOTE_VERSION=v2.32.0 HOUSE_PROMOTE_BACK= \
  HOUSE_PROMOTE_TRAILERS= bash scripts/promote-hook.sh
```

**Going past a check takes a reason.** There is no environment variable for
it: each is a trailer, `--trailer '<name>: <why>'`, and without words after
the colon it does not count.

| Trailer | What it does |
|---|---|
| `Rollback-Reason` | Needed for every move back. A move back asks neither the live tests nor CI |
| `Skip-CI` | CI is not asked, here or on the public repo |
| `Skip-Live-Tests` | The live tests are not asked |
| `Publisher-Copy-Matches` | `publish.toml` has changed since the last release, and the owner has changed the publisher's copy to match |

```sh
house promote stable v2.31.0 --back --trailer 'Rollback-Reason: v2.32.0 loses replies'
house promote beta v2.33.0 --trailer 'Skip-Live-Tests: the runner is away until Friday'
```

They end the promote commit's message, so `main` holds the record of every
check that was not made, and why (HB-1630, HB-2126). A run that only tags a
promotion again makes no commit, so its trailers are not kept.

```sh
git log --format='%h %s%n%(trailers:only)' -- channels.json
```

A promote from before 2026-12-31 has it in the message's own words instead
(`Not checked: … Why: …`): `git log -- channels.json`.

When nothing refuses, `house promote` commits `channels.json` alone, lands that
commit as `house land` does, and tags the commit it landed as with
`channels-<UTC time>`.

### After a promotion: the public repo and the images

The tag asks the publisher for the fast lane. On its next run the publisher
gates the tag, checks that every release `channels.json` names is published,
and copies that one file to the public repo (`Update channels`; no wait, no
digest). Its scheduled runs come hours apart; to go sooner: `gh workflow run
publish.yml -R cksci/publisher`. Installs that follow the channel move then.

That push starts the public repo's `.github/workflows/promote-images.yml`,
which moves the runtime image's `:stable` or `:beta` to that release's image,
by the digest in its `release-manifest.json`, one alias at a time. The tag's
message states each channel moved back (`rollback <channel> <from> → <to>`):
the publisher's gate requires it, and the image then moves back too. Any
other push that moves a channel back fails and moves nothing, as does a
channel naming a tag with no published release. A failed move can be made by
hand: Actions → Promote images → Run workflow.

A release that was tagged before the promotion and is published after it does
not put the channel back: the publish kit keeps the public repo's
`channels.json` when it publishes a release (kit-v15, 2026-12-06).

### How a promotion ends, and what to do then

| Exit | Meaning | What to do |
|---|---|---|
| 0 | Promoted and tagged, or there already | Nothing |
| 1 | It failed on the way: a check of its pull request, the landing or the tag | Read the last lines, then run the same command again. If the promotion did not land, its commit is off local `main` again: first close its pull request, if that is still open. If it landed, `git pull --rebase` first |
| 2 | Refused, by `house` or by a hook, and nothing was pushed | Read what it says; for the hook that is the `✗` line above |
| 3 | Its pull request is still open: it waited 60 minutes (or `--timeout <minutes>`), or was stopped with Ctrl-C | Below |
| 4 | It landed, but this clone could not follow, and nothing is tagged | `git pull --rebase`, then the same command again |

**After exit 3 the promote commit stays on local `main`.** Do not run `house
land`: that would open a second pull request for it. Wait until the first one
has merged (once its checks pass, `gh pr merge <it> --rebase --delete-branch`
merges it), then `git pull --rebase` and run the same `house promote` again.
It finds the channel on `main` and only makes the tag. Until then the public
repo has not changed, and `house promote` run too early says `Local main has 1
commit(s) that have not landed. Land them.`: wait all the same.

If a check of that pull request failed instead, it never merges, and that
message stays. Close it and take the commit off local `main`, then promote
again:

```sh
gh pr close <it> --delete-branch
git fetch origin && git log --oneline origin/main..main   # the promote commit, and nothing else
git reset --keep origin/main
```

**When the public repo still names the old release** after a publisher run,
run the same command again. `house promote` compares with the public file, and
tags the promotion once more when that is behind. This puts right a tag that
was lost, or whose lines about moving back did not fit the public file, and
does no harm when the first tag only waits: the second then changes nothing.
For any other reason the publisher's issue gives, put that right first.
It asks for
`--back` when the public file names a newer release than the promotion does. The
publisher's issue (`channels-…: fast lane blocked`, or `… could not finish`)
says why a tag was not taken.

Two promotions close together need no wait between them: each tag states its
moves back as they are when the tags are taken in turn. When an earlier one
was not taken, the later one may not be either, and the same command again
puts it right.

`release.sh` does wait: a commit that already has a rollback in it, but
whose fast lane has not reached the public repo yet, is refused until it has.

### The release verbs of the CLI

On the development machine the CLI has the release verbs too — set
`HATCHABOT_DEV_DIR=<your checkout>` in `~/.config/hatchabot/env` once:

```sh
hbt release 2.32.0   # tag it in the dev repo; the publisher publishes it (scripts/release.sh)
hbt deploy           # this machine: the newest published tag, now   (hbt deploy v2.31.3 for a specific one)
hbt promote          # stable ← what this machine runs     (hbt promote v2.32.0 beta)
hbt promote v2.31.0 stable --back --reason 'v2.32.0 loses replies'
hbt channels         # where everything points
```

`hbt promote` runs `house promote` in that checkout, with `--dry-run` too;
`--reason` becomes the `Rollback-Reason` trailer. For the other trailers run
`house promote` itself.

Once the release runs on the development machine, run its live tests, which
CI cannot ([live-tests.md](live-tests.md)), before a promotion forward:

```sh
node scripts/live.mjs due                         # what is due, and why
node scripts/live.mjs run runner-scenarios -- --runner "<name>"
node scripts/live.mjs run clean-install -- --ai-source "<an AI source name>"   # from nothing, on a fresh Linux VM (LXD)
git add docs/live-test-runs.md && git commit -m "Live tests: …" && house land
```

### Following a channel

The machine you develop on can run every release first, automatically:

```sh
./scripts/follow-latest.sh --install   # deploy the newest release within 10 minutes of its publishing
./scripts/follow-latest.sh --uninstall # back to deploying by hand
```

It deploys through `deploy-release.sh` (health check, automatic rollback). A tag
that fails is not retried; the next tag is. Before any of a tag's code runs
(v2.159.0 and later), the tag must be a published, immutable GitHub release
whose `release-manifest.json` is for that tag and names the tag's commit
(read without a token from `api.github.com`). A mismatch sets the tag aside;
one not published yet is looked at again, less and less often, then set aside. It never moves `stable` — so the
rhythm becomes: tag → it runs here → promote when it has held up.

Any other install can follow a channel on its own — a hosted tenant on
`stable`, a canary on `beta`:

```sh
./scripts/follow-channel.sh --install stable   # checks every 10 minutes (systemd --user)
./scripts/follow-channel.sh stable             # once, now
./scripts/follow-channel.sh --uninstall
```

Each tick follows the channel chosen last for that install (its
`data/channel`: `hatchabot upgrade beta` switches it, and `--install` writes
it), so the channel in the unit is only the default. Before v2.169.0 it was
one `~/.config/hatchabot/channel` for every install of the user's, still read
by an install with no channel of its own, and still written for a pin to a
release that old (the only file it reads). It upgrades through `upgrade.sh`
(forward only; the previous release restored if the new one does not start),
handing it the release it resolved, so a release set aside is the one tried. A release that failed is not retried until the
channel names a newer one. One whose install keeps failing (no network, a
lockfile npm refuses) is retried less and less often — 10 minutes, 20, 40 … —
and set aside after eight failures in a row; the service is never restarted
for an install that failed. An upgrade cut off part-way is repaired first;
a repair that fails before the release is touched (a git lock in the way) is
no failure of the release: it is tried again less and less often, an hour
apart at most, and never sets the release aside. So promoting is the rollout: every follower of that
channel moves within about ten minutes.

So the rhythm is: tag and deploy to your own machines as often as you like;
promote to `beta` when a release is worth testers' time; promote to `stable`
once it has run for a while without surprises. Rolling `stable` back is the
same command with an older tag, `--back` and a `Rollback-Reason` (above,
"Moving a channel"). `beta` stays where it is: to move it back too, do that
second. CI checks that every tag
`channels.json` names exists. The installer remembers each install's channel
(its `data/channel`), so re-running it upgrades along that channel.

The installer script is on that schedule too: hatchabot.com's `install.sh`
fetches it from the release `stable` names, not from `main`. A change to
`install.sh` reaches new users when you promote the release that carries it.

## Trying a newer OpenClaw

Build the candidate (ask the Hatchabot agent, `hatchabot upgrade-image --candidate
--version X`, or `OPENCLAW_VERSION=X NO_LATEST=1 ./scripts/build-runtime-image.sh`
— 2026.8 and later come out engine-free and need the shared memory search
service running), then run the gate on the host:

```sh
scripts/candidate-gate.sh hatchabot-runtime:X      # or: npm run gate:candidate -- hatchabot-runtime:X
```

It makes a throwaway web-only agent, pins it to the candidate, and checks
everything Hatchabot reads or writes of OpenClaw's own formats (config accepted
by `openclaw doctor`, memory index + semantic search, the CLI JSON shapes, the
files it reads, the console address — and the console loaded through
Hatchabot's proxy the way a browser loads it, since 2026.9.6 answered the
address and still showed "Control UI did not start" — one real model turn),
then deletes the agent. `hatchabot console <agent> --check` runs that last
check on any agent. Only a candidate that passes is tried on one real agent
(`hatchabot image try "<agent>" hatchabot-runtime:X`), then promoted. The
management agent stays pinned and moves last.

Its last two steps are for what a new OpenClaw takes away without a word.
OpenClaw has moved plugins out of its own bundle twice, and 2026.9 stopped
installing the Brave plugin by itself: the gate passed it, because it checked
that the plugin's files were in the image, and new agents with a Brave key
then searched through a provider that refused them. So the gate now holds the
agent's own plugin list to `RELIED_PLUGINS` in `src/openclaw/configWriter.ts`
(every plugin an agent's working depends on, and whether OpenClaw bundles it
or the image carries it), and runs one web search through the agent's running
gateway (`scripts/gateway-tool.cjs`), which must be answered by Brave when the
fleet has a key (one query). Without a key it is DuckDuckGo's, and DuckDuckGo
not answering is a warning only. A plugin added to what the config writer
sets goes in that list; `test/coreLiveHelpers.test.ts` says when one is not.

One such thing the gate does not check, so do it by hand: compare `HIDDEN_ENV`
in `src/openclaw/compatibility.ts`, the names OpenClaw keeps from the commands
an agent runs, with the candidate's `dist/host-env-security-*` (the comment
there says how to list them), and change it where they differ (HB-2202).

The gate also runs **one practice turn** (a second model turn,
`scripts/practice-check.ts`). Practice runs on one OpenClaw release only,
`PRACTICE_OPENCLAW` in `src/openclaw/releaseLabel.mjs`: the one where
it was checked that a run keeps its transcript in its own state folder, where
Practice reads what it spent, and not in the agent's own transcripts, which the
usage sampler reads (counted once). The practice turn checks both on the
candidate's release. When they hold on a release other than
`PRACTICE_OPENCLAW`, the gate's last lines say so ("Practice may move to
OpenClaw X: … A Hatchabot release may now move PRACTICE_OPENCLAW … from Y to
X"); moving it is a change made by hand, in a release, never by the gate.
Practice then runs on that release alone: agents still on the old one are
told to rebuild onto an image with it. When either does not hold, or it could
not be checked, the step is a warning (⚠), never a failure: the gate judges
whether the image is ready for agents, and on a release it does not run on
Practice refuses itself in words of its own. The last lines then say
"Practice stays on OpenClaw Y: …" and why. Counted once means none of the
run's calls is among the agent's own by their event ids (by its totals, with
the heartbeat off, when a release gives them none or the agent has more calls
than the usage reader lists by id; an id the agent's own calls already had
before the run is told by its totals too) and that usage did not
rise meanwhile, nor in the 8 s after the run ended, when it is read once
more (a copy written there a moment later); only a run that finished is judged, and only once the usage
reader is seen to read the agent's turns on that release, the gate's ask
among them. Anything else is "could not check".

## Cutting a release

With `scripts/release.sh`. The shared `house release` command is not used here
yet, as it cannot tag an earlier commit of `main` (`--commit`, HB-2248): its
hook in `house.toml` refuses, and names the script. A channel is moved with
`house promote` (above, "Moving a channel").

1. `npm test && npm run typecheck && npm run test:ui` green on `main` (the last one drives the real page in headless Chrome, in docker: scripts/ui-clickthrough.mjs), and
   **`./scripts/upgrade-check.sh`** — it builds a database with each of a few
   past releases' own code and opens it with this build, which is the only way
   to catch a column added to an existing table with no schema step
   (`SCHEMA_STEPS` in `src/store/schemaVersion.ts`; every unit test starts
   from a fresh database, where `CREATE TABLE` runs in full). CI
   runs it too. `npx tsx scripts/schema-drift.ts` does the same against a live
   install's database.
2. Bump `version` in `package.json` and finish the CHANGELOG section
   (`## [X.Y.Z] — YYYY-MM-DD`).
   **Name the release in the playbook:** `node scripts/fixed-in.mjs X.Y.Z`.
   A playbook entry written with its fix says `- **Fixed in:** —
   (unreleased, HB-NNNN)` until a release ships it; this turns each marker
   added or changed since the previous release tag into `` `vX.Y.Z` ``:
   the version commit is made from `main`'s head, so this release ships
   them. Markers the previous tag already had are older than the rule and
   are left as they are (which release shipped those is not read from
   history). A field that kept an older pending clause and gained a new one
   is left and said (exit 1), as is one in words it cannot place: write
   `vX.Y.Z` for the new part by hand. It reads the playbook by entry,
   fence-aware (an example in a code block is never a marker). It stops
   before writing when `origin` has a release tag newer than the previous
   one that this clone lacks (`git fetch --tags origin`), and refuses a
   version not newer than the newest tag. `--dry-run` says what it would
   fill. `scripts/release.sh` refuses a version commit that still has a
   marker added since the previous tag (`node scripts/fixed-in.mjs --check
   --rev <sha> --version X.Y.Z` lists them, and the older ones); a commit
   from before this rule, with no `scripts/fixed-in.mjs` in its tree, is
   not judged.
   **Does it change how containers are made** (docker run flags, mounts,
   network, what the seed writes) so that existing agents should be remade?
   Append one entry to `SETUP_CHANGES` in `src/domain/rebuildPolicy.ts`:
   the next `gen`, this version, a level and a reason ("its mounts were
   tightened"). `required` means every install rebuilds its agents on its
   own, once each is idle (unless its owner chose manual); `recommended`
   badges them, and rebuilds them overnight on installs set to `auto`;
   `optional` only rides along with the next rebuild. Never edit or remove
   an entry: containers carry the number. A new runtime image needs no entry;
   agents behind the default image are already `recommended`.
   **Does it carry a schema step marked `additive: false`**
   (`src/store/schemaVersion.ts`)? Then no older release starts on a
   database this one has opened, and an upgrade that rolls back leaves the
   install down until this release, or a newer one, is installed: the
   rollback puts back the code, never the database. Say so in the
   CHANGELOG's Upgrading section.
3. Commit and land the version commit:
   ```sh
   git commit -am "Release vX.Y.Z"
   house land                             # a pull request; merges when its checks pass
   ```
   `house land` opens the pull request in the dev repo, waits for its checks
   (above, "Branches"), merges it with a rebase, and brings local `main` to
   what landed. Before it pushes, it runs `scripts/land-hook.sh`, and pushes
   nothing when that refuses:
   - the `secrets` job's two gitleaks scans, when gitleaks is installed (the
     new commits with `main`'s `.gitleaks.toml`, then the tree with the
     default rules). A hit names the file and line; without gitleaks it says
     the scan was skipped. A gitleaks other than the version the job pins
     (the `V=` of its step in `.github/workflows/ci.yml`) is said, not
     refused: the default rules change between versions;
   - the privacy check (below) on the commits and the branch's name, whether
     or not this clone has the pre-push hook.
4. Tag it — the publisher publishes it, and GitHub builds the release;
   nothing is built or uploaded from this machine:
   ```sh
   scripts/release.sh X.Y.Z               # or: hbt release X.Y.Z
   ```
   It refuses unless local `main` is `origin/main` and the version commit is
   on it (`package.json` says X.Y.Z, CHANGELOG has `## [X.Y.Z]`), no
   playbook "Fixed in" there still says a fix is unreleased (step 2), CI passed
   on that commit's push to `main` (it waits for a run still going), and the
   tag `vX.Y.Z` exists neither in the dev repo nor on the public repo (a
   name the public repo ever had is used for good), and the commit's
   `channels.json` names no channel an older release than the dev repo's
   or the public repo's `main` does. It checks the release
   notes (the CHANGELOG section) with `privacy-check.mjs --text`, brings the
   public repo's privacy fingerprints up to date (`--sync-ci`), then makes
   the annotated tag and pushes it, by name, to the dev repo.
   `--commit <sha>` tags an earlier commit on `main` instead of its head.
   Before the privacy steps it stops (exit 4, nothing changed) when the
   commit's `publish.toml` is not the newest release tag's: `✗ publish.toml
   at <sha> has changed since vA.B.C, the last release tag. The publisher's
   gate holds vX.Y.Z to its own copy of the file (projects/hatchabot.toml in
   cksci/publisher) …`, then what changed, the file to set the copy to and
   the releases still waiting (`✗ No release tag on origin to compare
   publish.toml with (a first release).` when there is none). Once the
   owner has changed the copy to match (above, "A change to
   `publish.toml`"), `--publisher-copy-matches` (`hbt release X.Y.Z
   --publisher-copy-matches`) goes on, saying so. A commit with no
   `publish.toml` is refused (exit 1).
   Then the publisher (above, "How a release reaches the public repo"):
   skim the digest issue; the release is public an hour or more later.
5. Deploy it once it is published (below), then promote it when it has held
   up (above).

### How CI gates a release

Before tagging, `scripts/release.sh` runs `release-check.sh --wait-ci` on
the dev repo. It waits for CI to pass on the version commit's push to
`main` (step 4 above). A hand-made dev tag bypasses this check. The publisher
does not yet verify the tagged dev commit's CI before copying it. To check
such a tag before it is published, run this in a dev checkout:

```sh
scripts/release-check.sh X.Y.Z --tagged --wait-ci --repo cksci/hatchabot-dev
```

It asks the dev repo about the CI of the tag's own commit, and refuses one
that did not pass. Name the repo: with no `--repo` the check reads it from
origin's address, and one it cannot read (an `ssh://` address, a host
alias) falls back to the public repo, which has no CI for a dev tag. To stop
that release, label its digest issue in `cksci/publisher` `reject` (above,
"How a release reaches the public repo").

The public repo builds a separate release commit. Its **check** job runs
`release-check.sh "${TAG#v}" --tagged --wait-ci` before building. The
**prepare** job checks the same public SHA before it writes the versioned
image or draft. The queued **publish** job reads CI again immediately before
making the draft public. Each retry repeats its job's check. Both jobs query
`ci.yml` with `gh`, using `actions: read` to confirm a successful push to
`main` for that SHA. A failure, a pending rerun or an unreadable answer stops
the job.

The run has up to 180 seconds to appear (`HATCHABOT_CI_APPEAR_SECS`) and
a pending run has up to 45 minutes to finish (`HATCHABOT_CI_WAIT_SECS`).
The first lookup counts toward the appearance deadline. Each request gets
only the time left. If GitHub cannot confirm a pass, the job stops.

The public gate was enabled after v2.207.0's four public test shards
passed on GitHub's runners (HB-1640). A tag runs the workflow stored at
its own commit. A tag on a commit from before the gate runs without it,
even if pushed by hand today. Make tags with `release.sh`.

To look up CI, set `TAG` to the release tag. Read its full **public commit
SHA** from the publisher's annotated tag, then use it in the run lookup:

```sh
sha=$(git ls-remote public "refs/tags/$TAG^{}" | cut -f1)
gh run list -R hatchabot/hatchabot --workflow ci.yml --commit "${sha:?public tag commit missing}" --event push --branch main --limit 1
```

- **No run.** CI runs on the tip of each push to public `main`. If the
  tagged commit was inside a push, it has no run of its own. Release a new
  version, or leave the refs alone and ask the repository owner.
- **Still pending after 45 minutes.** Wait for CI on that SHA to turn green,
  then rerun the **Release** run for the tag.
- **Failed or cancelled.** Inspect the CI run. For a transient failure or
  cancellation, rerun that CI run and wait for it to pass, then rerun the
  **Release** run. For a reproducible failure, fix it in the dev repo and
  release a new version.

### What the release workflow does

The publisher's push of `vX.Y.Z` starts the public repo's
`.github/workflows/release.yml` at the tagged commit. Each tag has its own run.

1. **check** runs `scripts/release-check.sh --tagged --wait-ci` read-only.
   The tag must name a commit on `main`, its `package.json` and CHANGELOG
   must say the version, and public CI must pass for that commit.
   `privacy-ci.mjs --text` checks the notes against the privacy fingerprints.
   Missing fingerprints stop the job.
2. **bundles** and **image** (read-only, nothing pushed): the three bundles
   with their `.sha256` (`bundles.yml`), and the multi-arch runtime image as
   OCI archives with its index made in advance (`runtime-image-build.yml`,
   `scripts/oci-index.mjs`), its labels checked (the Dockerfile's OpenClaw,
   this release).
3. **manifest** (read-only): `release-manifest.json`
   (`scripts/release-manifest.mjs`) — version, commit, each asset's name,
   size and sha256, the image's index and per-arch digests, the OpenClaw
   version (the released commit's `ARG OPENCLAW_VERSION`) and base image.
4. **attest**: a GitHub build-provenance attestation over the bundles, their
   `.sha256` files and the manifest, then `gh attestation verify` on each.
   Anyone can check a download the same way:
   `gh attestation verify <file> --repo hatchabot/hatchabot`.
5. **prepare** runs independently for each tag. After rechecking CI, it
   downloads the artifacts, pushes the image by index digest and tags it
   `:vX.Y.Z`. An existing version tag must name that digest. It creates a
   draft release with the notes, bundles, checksums and manifest, verifies
   the uploaded asset names, sizes and available digests, and passes the
   draft ID and a fingerprint of the verified asset list to **publish**.
6. **publish** shares one queue across tags. It verifies that the draft is
   still a draft for this tag, its uploaded assets match the verified list,
   and the tag still names the checked commit.
   It compares the candidate with every page of published full releases,
   then rechecks public CI immediately before publishing. The newest eligible
   full release becomes GitHub's latest. A higher tag with failed CI, a draft
   or a prerelease cannot block it.
7. **latest** uses the successful publication's decision to move the runtime
   image's `:latest` alias through `promote-images.yml`. The separate
   `:beta` and `:stable` aliases follow channel promotions.

A failure during **prepare** can leave a versioned image or a draft. Retrying
preparation checks the digest and rebuilds the draft. If **publish** stops
before making the draft public, **Re-run failed jobs** retries the final
checks with the prepared draft ID, even if the build artifacts have since
expired.
A defect in tagged code requires a new patch version.

There is no dry run of the release workflow: it runs only on the public
repo, once the tag is published. `bundles.yml` can be started by hand in
the dev repo to build the bundles (artifacts only, nothing published).

### Emergencies

- **Stop a release:** add the label `reject` to its digest issue in
  `cksci/publisher`, or set the publisher's `HOLD` variable (`all`, or
  `hatchabot`) to stop everything until it is cleared.
- **A broken `main` that blocks every pull request:** fix it in a pull
  request whose checks pass; the dev repo has no rule to turn off.
- **GitHub Actions is down:** wait. A release is made only by the publisher
  and the workflow; `scripts/release.sh` has no local path.
- **A bad release:** release a new patch version. `house promote` with an
  older tag, `--back` and a `Rollback-Reason` rolls a channel (and its image
  alias) back. A bad release is not edited.
- **Something private leaked into a release:** set the publisher's `HOLD`
  first, so nothing more goes out.
  - *In the release notes:* edit them. An immutable release's title and notes
    stay editable; only its files and tag are locked.
  - *In code that shipped:* delete the release (an immutable release can be
    deleted, and its bundles go with it), turn the "release tags: never moved
    or deleted" rule off, delete the tag, rewrite the public history with the
    kit's rulesets off as for any history scrub (rulesets backed up first),
    turn them back on, `kit accept-public hatchabot <sha>` the new `main`,
    and release the next patch version. That version number is gone for
    good: GitHub never lets an immutable release's tag name be used again.
    Cached copies of the old commits are removed by GitHub Support, as
    before. Then add the value to what `scripts/private-values` reads, so
    the gate finds it next time.

### The repositories' settings

The public repo `hatchabot/hatchabot`:
- `kit-main` and `kit-tags` (the publish kit's rulesets): only the
  publisher's deploy key may update `main` or create `v*` tags;
- `main`: no force-push or deletion; `v*` tags: never moved or deleted;
  `v0.*` never created;
- immutable releases on (since 2026-10-10); secret scanning and push
  protection on; one deploy key, the publisher's;
- the `release` environment (used by **prepare** and **publish**): deployable from release
  tags (`v*.*.*`) only;
- one Actions secret, `PRIVACY_FINGERPRINTS` (CI's `privacy` job and the
  privacy watch).

`kit doctor hatchabot` (in the publish kit) checks all of these. The dev
repo `cksci/hatchabot-dev` is private, with one rule, on `main` (`house land`
lands every change), and its own CI runners on the main machine: every
job runs there, `ui` too, with rootless podman for its Chrome container
(the publish kit's `runner/containers.sh`), so dev CI spends no Actions
minutes. The public repo's CI runs on GitHub's runners, where the `test` job is
four jobs, `test (1/4)` to `test (4/4)`, each a quarter of the suite (`vitest
run --shard`): a runner there has four vCPUs, and the whole suite did not fit
in one job (HB-1640). `scripts/promote-hook.sh` reads
its result on the release, and a run that failed there stops a promotion
(`public_ci`).

## The privacy check

The repository is public. `scripts/privacy-check.mjs` keeps this household's
private values out of it: every agent's name and slug, people's names, ids and
emails, bot usernames (the pool's, and those given to an agent by their token),
machine, tailnet and IP names, and the secret values in `.env`. A new column
that may hold a name is read too, or listed with why not
(`test/privacyNames.test.ts`). It reads them from the live install each time it runs (the script and
`scripts/privacy-ignore.txt` hold nothing private) and prints a hit masked.
A pattern scanner cannot do this: a real agent's name is just words.

Machine and tailnet names come from `tailscale status`, which lists only the
peers on the tailnet now. The publisher gates with the values of its last
`kit values sync`, which can still hold a machine that has left since. v2.173.0
was stopped that way an hour after its tag, by a name the local check no longer
had (HB-0504). So the check also keeps every machine name, tailnet DNS name and
tailnet suffix it has seen in `~/.config/hatchabot/privacy-machines.json`
(mode 600, in a folder it makes the owner's alone, outside every repo, never
printed), and checks those on every later run.

- **Who writes it:** every run that reads this machine's values (the pre-push
  hook, `--text`, `--public`, `--sync-ci`) adds what tailscale lists now.
  `--export-values` reads it and never writes it: the publish kit's provider
  writes nothing to disk (publish-kit SPEC.md section 6). The names it holds
  still go into that output, so `kit values sync` and `kit preflight` check
  them too.
- **When it is missing:** the record starts the first time the check runs on
  a machine, and until then the `not covered` line says so. A machine that
  left before that first run is not in it; add its name to the `machine` list
  by hand if the publisher's set still has it.
- **When it cannot be read** (not the JSON the check writes: an object with
  the lists `machine` and `tailnet`, both there, nothing else, each of
  strings; or no permission): the result is incomplete (exit 3) until you
  move it aside (`mv ~/.config/hatchabot/privacy-machines.json{,.bad}`). The
  check never replaces it by itself, so its names are not lost in silence.
  It is opened without following a link at its name or waiting on a FIFO,
  and taken only as a regular file of this account's that no other account
  may read or write: a link or anything but a file is moved aside the same
  way, and one others may read is incomplete too until
  `chmod 600 ~/.config/hatchabot/privacy-machines.json`, the command the
  message gives (HB-2028). When it is a folder that keeps it out of reach (a
  `~/.config` this account cannot search, a `~/.config/hatchabot` of another
  account's), the message names that folder and the command that fixes it
  instead (HB-0528).
- **When it cannot be saved:** the `not covered` line says `not saved`, with
  why and, when it is the folder (another account's, a link to a shared
  folder, writable by others with its `chmod 700` refused), the command that
  fixes it. That run still checked every name it had. Nothing is made,
  changed or written through a link: a `~/.config/hatchabot` or `~/.config`
  that is a link, one inside a Git working tree (a repository at `~`, a
  dotfiles checkout at `~/.config`; looked for as git looks, stopping at
  `GIT_CEILING_DIRECTORIES` and at another file system), or a `~/.config` of
  another account's, is never saved into, so the machine list cannot be
  committed by mistake (HB-2028).
- **Two runs at once** (the pre-push hook and the daily sync): each saves
  under a lock, `~/.config/hatchabot/privacy-machines.json.lock`, reading the
  record again under it and adding its names to what it holds then, so
  neither drops the other's machines. The lock holds its run's pid, host and
  time, and a run lets go only of its own. A run holds it for milliseconds;
  another waits two seconds for it, then says `not saved`. One whose run has
  ended (this host, no such process) is taken over at once, and any whose
  written time is more than 30 seconds from this clock too; `rm` it by hand
  to clear it at once.
- **Forgetting a machine:** the record only grows, and each name is a
  fingerprint in the 48 KB secrets (`--sync-ci` refuses a set over GitHub's
  limit, and so does `kit values sync`). The `not covered` line says when it
  holds over 200 names. To forget a machine that is gone for good, remove its
  `machine` entries (its name and its `….ts.net` name) from the file, keeping
  it valid JSON. To forget them all, delete the file. Either can shrink the
  publisher's machine category by more than 20%: `kit values sync` then warns,
  and the publisher stops the project until `kit values accept-shrink
  hatchabot`.

- **Every push** from a clone with the hook (`node scripts/privacy-check.mjs
  --install-hook`, once per clone; `--check-hook` says whether this clone's
  pre-push runs it, including through a machine-wide `core.hooksPath` that
  hands on to the repo's own hook) checks the lines, file names, branch and
  tag names, authors, committers, taggers and messages being published, and
  refuses a `v0.*` tag or a tag off `main`. On a machine with no install at
  all it warns and lets the push through; an install it can only partly read
  (an env file but no database, say) blocks the push.
- **Every release note**, with `--text` (step 4 above).
- **Every release, before it is public**: the publisher's gate, twice
  (above, "How a release reaches the public repo"), with keyed fingerprints
  of the same values from `scripts/private-values`: `node
  scripts/privacy-check.mjs --export-values` (only into a pipe) and the
  machine's `~/.config/pii-scan/private.json`, less what is public by
  decision. `kit values sync hatchabot` uploads them to the publisher.
- **Every push to the public repo's `main`, on GitHub**: CI's `privacy` job
  (below), after the fact: the dev repo holds no fingerprint set, so the job
  runs on the public repo only.
- **Every day, on GitHub**: the `Privacy watch` workflow reads what is
  published beside the code (below).
- **Every promote**: the `privacy` live test (`--public --check-hook`) reads
  everything GitHub serves, so a push from another machine, a web edit or a
  merged pull request is caught before `stable` moves; it also fails when the
  checkout it runs from has no hook.

Each run ends in one of three results, and says which:

| Exit | Result | Meaning |
|---|---|---|
| 0 | clean | nothing it checked names a private value |
| 1 | found | a private value (printed masked), or a refused tag |
| 3 | incomplete | something it needed could not be read: the database, an env file, a note file, the record of machines seen before, or GitHub's release notes and issues (`gh` missing, signed out, refused). Never a pass: the live test records it as a fail and `--text … &&` stops the release |

Every result also says what is **not covered**: pictures and compressed data
inside binary files (no OCR, no unpacking), and, with `--no-machine` or no `tailscale` command, this machine's
names (with no `tailscale` command, the names seen before are still checked), and the machines seen
before while there is no record of them yet. The text inside a file git treats as binary (a name in a PDF's or a
photo's metadata, a SQLite file) is read, as UTF-8 and UTF-16, since
2026-10-10, and by the GitHub-side `privacy` job too since v2.162.0: each
run of text is split into words like a line and looked up the same way.
From v2.169.0 both read each line decoded as well: percent-encoding (`%20`,
`+`), HTML character references (`&#39;`, `&amp;`) and base64 runs of 8
characters or more that decode to text, and a hit found that way says so
(`[agent name, base64]`). Other encodings, and one inside another, are not
covered. A typographic apostrophe (O’Neil) counts as a plain one.
`--public` always prints how many accepted historical commits it left
out (below). The clone's own git identity (`user.name`, `user.email`) and
the identities in `scripts/privacy-identity.txt` (the maintainer's author
name and addresses, already public on every commit) are not findings as an
author or committer or in a `Co-authored-by`/`Signed-off-by` trailer — a
squash merge on GitHub adds one — but the same value in a file or anywhere
else in a message is. A line of that file counts only while a commit on
`main` already carries that exact identity, so adding a line cannot allow a
private name.

### On GitHub: keyed fingerprints

GitHub never gets the private values. What it holds, in the repository
secret `PRIVACY_FINGERPRINTS`, is a **keyed fingerprint** of each:
HMAC-SHA256 over the value's words, with a key made once on this machine
(`~/.config/hatchabot/privacy-ci.key`, 0600), plus that key, each
fingerprint's kind (agent name, email, …) and the word counts to try. A
fingerprint cannot be turned back into a name, but anyone with the whole
secret can test guesses against it, so it is kept as a secret.

The key is made and read by the record of machines' rules (above), with
the same code (HB-2034). It is made only in a `~/.config/hatchabot` that is
a folder of this account's, not a link, under a `~/.config` that is not a
link, outside every Git working tree, and made the owner's alone. It is
written whole under a name of its own, then given its name with a hard
link, which never follows a link there: another run never finds it empty
or half written, and two first runs at once end with one key. Where it
cannot be made, `--sync-ci`, `--export-digests` and so `scripts/release.sh`
make no fingerprints (exit 3) and say why, with the command that fixes the
folder when there is one. A key already there is read as the record is,
without following a link at its name. One others may read is made 0600 on
the file opened, as before, and that is said (`… was 0640, made 0600`);
only where its mode does not change (a file system that keeps no modes) is
it refused. A link at its name, anything but a regular file, one of another
account's or a garbled one is refused (exit 3) with what to do, and never
replaced by the check, since GitHub's secret is synced from it. For a link,
the command it gives puts the key the link leads to in its place, so the
key stays the same. A key already in a folder where a new one would not be
made (a link, a Git working tree) is still used, and each run says so on
stderr.

- **`node scripts/privacy-check.mjs --sync-ci`** makes the set from this
  install and sets the secret with `gh secret set` (the value on stdin,
  never in a command line; it prints counts only) on the public repo (the
  remote `public`). It uses the token in `~/.config/hatchabot/secrets.token`
  when there is one (a fine-grained token that can only write the public
  repos' Actions and Dependabot secrets; the everyday token cannot), else
  gh's own login. It refuses, exit 3, an install it cannot fully read — the
  same rule as the hook.
  `--export-digests --out <file>` writes the same set to a 0600 file;
  without `--out` it writes only into a pipe (`| <reader>`), never to a
  terminal or a file stdout was sent to (exit 2), and says what it did not
  read, and a record it could not save, on stderr.
- **Daily**: `scripts/privacy-sync.sh --install` (Linux, a systemd user
  timer) runs it once a day, so a new agent's name is covered within a day;
  `scripts/privacy-sync.sh --uninstall` stops it. `--install --also
  owner/name` (repeatable) syncs another repository too: the project's
  website runs the same check on GitHub (its own `privacy` workflow, the
  scanner fetched from a release tag and checked by sha256) and a pre-push
  hook that calls this clone's script. On a Mac there is no
  timer: run the command after adding an agent or a person, and before each
  release (step 1 above).
- **CI's `privacy` job** (`.github/workflows/ci.yml`, `scripts/privacy-ci.mjs`)
  splits into words — letters and digits, with `. @ - _` kept inside a word,
  and each joined word's parts tried as well (so a slug inside a file name
  is found) — every added line of a pull request (`base...head`) or a push
  to `main` (`before..after`), the text inside every changed binary file
  (runs of six or more characters, as UTF-8 and UTF-16) and every changed
  file's path — in the end result and in each commit on its own, since a
  value added and taken out again is still public in the history (`file
  (commit <sha>):line`; at most 1,000 commits, more is exit 3) — each
  commit's message, author and committer, and the pull request's title, body and
  branch name; it fingerprints every run of words of a length some value has
  and fails on a match. A hit prints the kind, a masked hint (`'Ma…(16)'`)
  and where — `file:line`, `commit message <sha>`, `PR body` — never the
  value. Names keep their case as here; slugs, emails, machine names and ids
  match in any case. The scanner is taken from the base commit, so a change
  cannot loosen the check it is judged by.
- **`Privacy watch`** (`.github/workflows/privacy-watch.yml`, daily and by
  hand) reads the last two days of issues, pull request titles and bodies,
  issue comments and review comments, and every release note (GitHub gives
  a release no date it was last edited, so notes edited on an old release
  are read too), with a read-only token, and fails on a match; GitHub then
  emails the owner.
- **No secret is a failure**, never a pass (exit 3): a pull request from a
  fork gets no secrets, so its `privacy` check fails until the maintainer
  re-makes it on a branch here. A garbled secret, a range that is not in
  the checkout, or a git command that fails, is exit 3 too.

What it cannot catch: a private value the install has no record of (a
person mentioned only in conversation, say); a paraphrase or a misspelling;
a name broken across more than one line break (a name wrapped onto the
next line is found, as the publisher's gate finds it); pictures
and compressed data inside binary files (no OCR, no unpacking); review summaries, discussions and the wiki; an issue,
pull request or comment the watch's two days have passed. The rule in `AGENTS.md` — examples come from
the invented household — stays the first line of defence.

A hit: replace the value with a made-up one — examples come from the invented
household in `docs/deck/shot-data.mjs`. A generic word that is only by chance
an agent's name ("Test") goes in `scripts/privacy-ignore.txt`.

### Retained history

The history published up to the 2026-10-09 scrub (commit `4dfbb0f`) still
names real agents and other household values. Keeping it, not rewriting it, is
the maintainer's deliberate decision (2026-10-09, issue #40), not an
oversight. On 2026-10-27 the maintainer extended it to commit `9673997`
(2026-10-12) and five pull request branches of that time (#36, #186, #187,
#188, #229; `ACCEPTED_HISTORY` and `ACCEPTED_PULL_HEADS` in
`scripts/privacy-check.mjs`): their files name agents split across two lines,
which the check could not see before v2.164.3. On 2026-12-28 the maintainer
extended it to commit `9a8682c` (v2.211.1) and the branches of pull requests #196
and #197, whose older files hold a value the check did not know before v2.212.0. `--public`
checks main's files as they are now and everything after that commit, and
reports the commits before it separately ("N accepted historical commits not
checked (retained by decision, docs/releasing.md)") instead of calling the
whole repository clean. Removing that history would need an explicit,
authorized plan first — an inventory of every branch, tag, release, pull
request ref and cache that holds it, then a destructive rewrite — and even
then it cannot reach copies outside this repository, such as the existing
fork or anyone's clone.

GitHub's side: secret scanning and push protection are on; rulesets refuse
force-pushes and deletion of `main`, `v0.*` tags, and moving or deleting a
release tag; CI runs gitleaks on every push and pull request, then over the
whole tree as the publisher's gate does: default rules, no config. The gate
ignores `.gitleaks.toml`, so it allows nothing either: an exception there
would pass CI and block the release, as sample values in the tests blocked
v2.164.0. A test or page that needs a credential-shaped sample builds it at
run time (`test/support/fixtures.ts`). `scripts/gitleaks-regression.sh` (run
by the same CI job) checks that ordinary values are reported whatever they
are called (an old word-list allowlist hid them, #42), and the old samples
wherever they are.

## Updating pinned actions and images

Every `uses:` in `.github/workflows/` names a full commit SHA with its
release as a comment (`actions/checkout@<sha> # v7.0.1`), and the base
images name a digest (`node:24-slim@sha256:…`). A tag can be moved by
whoever controls it; a SHA or digest cannot. The jobs that build run with a
read-only token; only the small jobs that attest, push or upload (`attest`,
`prepare` and `publish` in release.yml, `publish` in runtime-image.yml, `move` in
promote-images.yml) can write, and they check out no code.
`test/workflowPins.test.ts` fails CI when a `uses:` is not a SHA, a checkout
keeps its git credentials, a job that installs or builds can write, or an
image pin is missing.

- **The reviewed path:** Dependabot (`.github/dependabot.yml`, in the dev
  repo only: the file is never published) opens a weekly pull request for
  actions and for the `FROM` lines in `docker/`. Read the upstream release
  notes, let CI pass, merge.
- **What Dependabot does not see:** `ARG NODE_IMAGE=` in
  `docker/Dockerfile.runtime` and `CHROME_IMAGE` in
  `scripts/ui-clickthrough.mjs` (with the matching `pull` in `ci.yml`). Bump those by hand, as below.
- **The agents' browser:** `ARG CHROMIUM_REFRESH=` in
  `docker/Dockerfile.browser` is a date, not a pin. Its image installs the
  Chromium Debian has on the day a machine builds it, and a machine builds
  it once, so moving the date is what gets every machine a current
  Chromium (each builds again, a minute or two, and replaces its running
  browsers). `scripts/release.sh` refuses a release whose date is over 14
  days old: set it to today, land that, release. An exact version cannot be
  pinned: Debian removes a Chromium version when the next one arrives.
- **By hand (and the emergency path, when an action or image must move
  today):** check the upstream release (its notes, and that the tag belongs
  to the project's own repository), then resolve it yourself:
  ```sh
  gh api repos/<owner>/<action>/git/ref/tags/<tag>   # type "tag"? then:
  gh api repos/<owner>/<action>/git/tags/<sha>       # .object.sha is the commit
  docker buildx imagetools inspect <image>:<tag>     # the index "Digest:", not one platform's
  ```
  Replace the SHA (and its comment) or digest, run the gates, and release as
  usual. A new runtime base image is a new image: build a candidate first
  (Trying a newer OpenClaw, above).

## Deploying — run releases, not the working tree

A production Hatchabot should run from a **checkout pinned to a tag**, not
from the directory you develop in. The server reads `web/index.html` and its
scripts in `web/app/` from disk again whenever one changes and runs TypeScript straight from `src/` via `tsx`, so an
edit — or a half-finished `git pull` — in a live checkout changes what users see
*immediately*. Keep them apart:

```
~/hatchabot        # development: branches, uncommitted work, tests
~/hatchabot-prod   # production: always at a tag; nothing edited by hand; pulls from the public repo (push DISABLED)
~/hatchabot-data   # state: SQLite (which also holds the encrypted secrets), backups
```

Point the service at the production checkout and the data directory:

```ini
# ~/.config/systemd/user/hatchabot.service
WorkingDirectory=%h/hatchabot-prod
EnvironmentFile=%h/hatchabot-prod/.env
Type=simple
ExecStart="%h/hatchabot-prod/scripts/with-docker.sh" node --import ./node_modules/tsx/dist/loader.mjs src/index.ts
```
and in `.env`: `HATCHABOT_DB=/home/<you>/hatchabot-data/hatchabot.sqlite`.
Backups already default to `~/hatchabot-backups` (`HATCHABOT_BACKUP_DIR`), outside
any checkout; core-file snapshots are stored in the database.

Then a deploy is one command — `scripts/deploy-release.sh vX.Y.Z` — which
fetches tags, checks the tag out in the production directory, runs `npm ci`,
restarts the service and waits for the new version to be served. Rolling back
is the same command with the previous tag.

## Before going public — one-time hygiene

- Rewrite history if it ever contained personal data (see the audit notes);
  scan with `git log --all -S '<string>'` before the first public push.
- Confirm `.env`, `data/` and `*.sqlite` are ignored (they are) and that no
  fixture in `test/` or `docs/` names real people or real identifiers.
- Fill in the contact address in SECURITY.md.

## Renamed install (AgentClaw → Hatchabot, pre-1.0 hosts)

- **Linux / systemd:** `scripts/migrate-rename-host.sh vX.Y.Z --yes [--old <dir>]`
  from the new checkout (see the script header). Re-runnable; nothing deleted.
- **macOS / launchd:** there is no script. Do it by hand, in this order:
  `launchctl unload ~/Library/LaunchAgents/com.agentclaw.*.plist`; clone the
  Hatchabot repo beside the old checkout and `npm ci`; copy `.env`/`.env.mgmt`
  across, renaming `AGENTCLAW_*` keys to `HATCHABOT_*` (values unchanged);
  set `HATCHABOT_DB` to where your `agentclaw.sqlite` lives (or move it and
  point at the new place); `docker tag agentclaw-runtime:latest
  hatchabot-runtime:latest`; install the new plists from `deploy/` and load
  them. The old checkout can stay until you're happy.
- **In-place `git pull` (no script):** works — `AGENTCLAW_*` env is aliased,
  the old DB/backup paths are found when the new ones don't exist, and old
  containers, tokens and export files are recognised. You keep the old unit
  and directory names until you migrate.
