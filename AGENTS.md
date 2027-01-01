# Hatchabot: notes for AI assistants

Hatchabot runs a household's AI agents (OpenClaw in Docker) from one web app
on a machine you own. It is Node 22 and TypeScript (`src/`), with a web app
with no build step (`web/index.html` for markup and styles, its scripts in
`web/app/`) and shell scripts for install, upgrade and backups
(`install.sh`, `scripts/`).

Codex, Claude Code, Gemini CLI, Cursor and Copilot read this file.

## Helping someone with an install

Use this when someone's Hatchabot misbehaves, or they ask how something
works. The knowledge pack in `docs/` was written for exactly this, so start
there before reading code:

1. **`docs/troubleshooting.md`: known problems.** It is the index: a link
   per area to its file in `docs/troubleshooting/`, with what the area
   covers. Search those files for the symptom,
   using the exact error text when there is one. Each entry gives:
   - how to **check** that it is this problem;
   - the **cause** and the **fix**;
   - the release it was **fixed in**. A "Fixed in" newer than their version
     means the fix starts with upgrading.

   Confirm with the entry's Check before you rely on it.
2. **`docs/architecture-map.md`: where each feature's code is.** It is the
   index: a link per part of Hatchabot to its section's file in
   `docs/architecture-map/`.
   Each feature's routes are a file in a folder of `src/api/` and its rules a service
   in `src/orchestrator/` (`src/api/routes.ts` only builds them), and the
   web app's code is spread over `web/app/`, so search for the route
   strings and function names the map gives.
3. **Settings** are explained in `README.md`, `docs/features.md` (the tour),
   the other files in `docs/`, and `.env.example`.
4. **Their version** is in `package.json`. On their machine,
   `hatchabot doctor` checks the install and prints a fix for each problem.
5. **Reporting a bug in Hatchabot:** in the app, **Report a problem** (the
   link at the foot of the home screen) files a GitHub issue with the
   details masked. See `docs/field-reports.md`.

Most problems are a setting or the machine (a runner asleep, a full disk, a
key that expired), not a bug. Say which it is.

## Gate

```sh
npm run -s typecheck
npm run -s check:format
npm run -s check:web
npm run -s test:ui
npm test
```

A change is not done until all five pass. Chain them (`&&`), so one failure
stops the rest, after `set -o pipefail` when the output goes through a pipe,
which hides a failure otherwise. In a fresh clone, `npm ci` first.

`check:format` names each line that ends in a space or is indented with a
tab, and the like (`scripts/check-format.mjs`). Code is laid out by hand: write
as the file around it does, and run no formatter over it.

`test:ui` runs the broad click-through with its stubbed API and four Chrome
flows against an isolated server with the mock provider. To run just those
four, use `npm run -s test:ui -- --server-only`. A UI change
gets a scenario in a file of `scripts/ui/`, run in the order
`scripts/ui-clickthrough.mjs` lists them (`UI_FILES`).
`npm run -s test:ui -- --only <name>` runs that scenario alone (several:
commas or `--only` again; `name*` is every name that starts so), and
`-- --check` only checks the files, with no Chrome.
Add `--shuffle` to shuffle each window's suite. Replay the printed
`--shuffle=<seed>` with the same selection. The PR gate uses the listed order.
The page's scripts share one global scope: each `web/app/` file opens
with `/* offers: … */`, the names other files may use of it, and
`check:web` fails a use of another file's name it does not offer.

## Changing the code

- **Where things are:** `origin` is the private dev repo; the public repo
  (the remote `public`, read only) changes only through the publisher, an
  hour or more after a release tag (docs/releasing.md, "How a release
  reaches the public repo"). Real data — the live install in
  `~/hatchabot-prod` and `~/hatchabot-data`, `.env` files — is looked at in
  a session started there, never from a coding session.
- **House standards:** `house.toml` says which release of the maintainer's
  shared rules this repo follows, and which rules it does not meet yet, each
  with its backlog entry. `house doctor` compares the two, on every pull
  request too (`.github/workflows/house.yml`); keep it at PASS.
- **The backlog:** `backlog.md` holds the open bugs, tasks and questions, in
  the house standards' form: `## HB-NNNN: Title`, then `Status:` with
  `open`, `needs owner: <question>`, `fixed in <release or #pull request>`
  or `dropped: <why>`, then a `- Kind:` line (kind; priority; area) and the
  rest. It is in the dev repo only, never published (`publish.toml`
  `exclude`), and is held to the privacy check like every other file. A
  report that comes in as a file is copied there first, item by item. The
  change that fixes an entry closes it: set its Status, naming the pull
  request by the number it will get, and run
  `node scripts/docs-archive.mjs backlog`, which moves it to
  `backlog-archive.md` (private and checked the same way; an id is in one
  file or the other). One with work left stays `open` and says what was
  done. `test/docsArchive.test.ts` holds both files to this.
- **Changes reach `main` only through a pull request** whose checks pass:
  `house land` (the maintainer's shared command) opens it, waits for the
  checks and merges it. Before it pushes, it runs `scripts/land-hook.sh`:
  CI's gitleaks scans and the privacy check.
- **The kit checks** run on every pull request (`kit-checks` job): known
  vulnerable pins in `package-lock.json` and unsafe code patterns. Locally,
  `python3 -I scripts/kit_checks.py`. Fix a hit rather than except it
  (docs/releasing.md, "The kit checks").
- **Who is trusted:** the accounts on one install are a household and trust
  each other, credentials included; outsiders (the public address, people who
  message a bot, what an agent reads) and agents themselves are not
  (docs/public-access.md, "Who Hatchabot trusts"). One household account
  learning about or using another's things is not a security bug: keep the
  separation between accounts that exists, and add no check whose only
  purpose is to keep household accounts from each other.
- **A change to a public-access guard** (the sign-in and its limits in
  `src/api/signIn/auth.ts`, `src/api/signIn/accountsAuth.ts` and `src/api/signIn/signInGuards.ts`,
  `src/api/publicAccess.ts`,
  `src/api/safeguards.ts`, `src/api/machine/reachRoutes.ts`, `src/api/publicRoutes.ts`,
  the second factor (`src/api/signIn/secondFactor.ts`, and its changes and
  passkey ceremonies in `src/orchestrator/accounts/secondFactors.ts`), the
  sign-in's other changes (`src/orchestrator/accounts/localAccounts.ts`,
  `src/orchestrator/accounts/security.ts`), the account storage checks
  (`src/store/accountStore.ts`), the invite and pairing storage checks
  (`src/store/memberStore.ts`), the inbox recipient checks
  (`src/store/inboxStore.ts`), the agents' call tokens and consult grants
  (`src/store/agentCallStore.ts`), or any file
  `scripts/public-access-mutants.mjs` names):
  run `node scripts/public-access-mutants.mjs --check` (each mutant's text
  is still there, once), then the whole run, `node
  scripts/public-access-mutants.mjs` (every mutant killed; about a minute
  per ten mutants). A new guard gets a mutant there.
- **What counts as a bug:** something a household can hit, shown by a failing test
  or a recorded run, before the fix. A finding from reading alone is a lead:
  reproduce it or drop it, and do not add it to the backlog. A security exposure
  is shown by the request or message that gets through.
- **The nightly mutation check** (`.github/workflows/nightly-mutation.yml`, the
  dev repo's own runner) changes operators in ordinary rules
  (`scripts/nightly-mutants.mjs`) and, on Sundays, runs every public-access
  mutant. Red: a rule written in the last two weeks that no test checks, or a
  guard nothing watches; or, but on Sundays, no list of what earlier nights
  reported, which is kept in GitHub's cache (start one by hand with `first`). It
  never changes a file that reaches the machine or the network; keep it that way.
- **Live tests, before promoting:** the gates and CI fake Docker, OpenClaw
  and the machines. After a release deploys to the main machine, run
  `node scripts/live.mjs due` and then `node scripts/live.mjs run <name>` for
  each test it lists; commit `docs/live-test-runs.md`. A channel does not move
  forward while any is due, but for one marked `notGating` (`telegram`). What
  each proves and needs: `docs/live-tests.md`.
- **Releasing:** `docs/releasing.md`. `scripts/release.sh X.Y.Z` tags the
  version commit in the dev repo; not `house release`, which refuses here
  (HB-2248). Once the release is published, `house promote stable|beta vX.Y.Z`
  moves a channel.
  - The CHANGELOG headings are `## [x.y.z] — YYYY-MM-DD`. It keeps the
    newest two series of 50 minor versions; older ones are in
    `docs/changelog/` (`node scripts/docs-archive.mjs changelog`, which
    `test/docsArchive.test.ts` asks for once a series is due).
  - Before a channel moves, `house promote` runs `scripts/promote-hook.sh`. It
    asks for the release's page and `publish.toml`, and, going forward, the live
    tests and CI. A move back needs `--back`. That, and going past a check,
    needs a trailer that says why (docs/releasing.md, "Moving a channel").
- **Lists a test enforces:**
  - a new API route is classified in `src/api/publicRoutes.ts` (and the table
    in `docs/public-access.md`), and has its line, with its class, in
    `test/fixtures/public-route-classes.txt`; and its line, with who may
    call it (its owner, a member, the machine's owner, any account), in
    `test/fixtures/route-callers.txt`: `test/otherAccountSweep.test.ts` asks
    every route as each of them, and a kind that is not the one meant is a
    handler missing its check;
  - a new route that changes something gets an entry in the manager's
    coverage ledger (`src/mgmt/coverage.ts`);
  - a new `HATCHABOT_*` setting goes in `src/config/envCatalog.ts` and
    `.env.example`;
  - a column added to a table that already exists is a step appended to
    `SCHEMA_STEPS` in `src/store/schemaVersion.ts`, and only there, not in
    the table's `CREATE TABLE`: a new database runs every step too, and
    `test/schemaVersion.test.ts` holds it to the schema an older one comes
    to. A new table is a `CREATE TABLE IF NOT EXISTS` in `Store`, needs no
    step, and is recorded with its first release's schema number in `TABLE_FIRST_STEP`. A step that is
    there is never edited, moved or removed: the test holds each one's
    fingerprint, and prints the line to add for a new one. Mark a step
    `additive: false` when an older release cannot run on a database that
    has had it;
  - a `void` call handles a rejection, or `test/floatingPromises.test.ts` lists
    why it cannot reject (Node ends the process on an unhandled one);
  - a change to `scripts/upgrade-helpers.sh` (the helpers `upgrade.sh` and
    `deploy-release.sh` share) sets its new git blob id as `HELPERS_BLOB` in
    both scripts: each reads only the file it was made with, by that id, and
    `test/upgradeHelpers.test.ts` prints the line to set (`scripts/service-env.sh`,
    how they read `.env`, the same way, as `SERVICE_ENV_BLOB`);
  - a Map or Set that outlives a request has a row in
    `docs/architecture.md` ("In-memory state, sorted"): a lock or a
    cache (`test/inMemoryState.test.ts`). What a restart may not lose is
    never one of those alone: it goes in the store (`agent_holds`,
    `Store.setAgentHold`) or the start makes up for it, with a test that
    restarts in the middle, as `test/holdsAcrossRestart.test.ts` does.
- **Tests that run real scripts stay in a sandbox:** a temp HOME, a PATH of
  shims, and git hooks off. A script under test must never reach the real
  machine. Nor a test through a port: one that sends console requests
  (`/v1/agents/:id/ui/…`) gives its agent a gateway it opens itself
  (`listen(0)`, the port set on the agent's row), never one from the store's
  range (`ensureGatewayAccess`, 19100 up), where this machine's real agents
  listen.
- **Test data is made up.** No real tokens, or anything shaped like one; no
  real names, addresses or ids.
- **Public files** (docs, CHANGELOG, this file) carry no personal data,
  including the names of anyone's agents. Examples and fixtures come from
  the invented household in `docs/deck/shot-data.mjs`. The privacy check
  (`scripts/privacy-check.mjs`, docs/releasing.md) enforces it on push, on
  release notes and before promoting; never `git push --tags`. The
  publisher's gate checks every release against the same values before it
  is public, and CI's `privacy` job checks the public repo after.
- **Keep the knowledge pack true.** A fix for a problem users can hit gets a
  playbook entry, in its area's file in `docs/troubleshooting/` (a new
  area is a new file there with a `Covers:` line under its title, then
  `node scripts/docs-archive.mjs playbook` lists it in the index,
  `docs/troubleshooting.md`; no file past 150 KB), and moved code updates
  its section's file in `docs/architecture-map/` (a new section is a new
  file there, then `node scripts/docs-archive.mjs map` links it from
  `docs/architecture-map.md`). `test/knowledgePack.test.ts` fails when either
  names a file or function that is gone.
