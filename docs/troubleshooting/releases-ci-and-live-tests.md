# Troubleshooting: Releases, CI and live tests

Covers: for whoever works on Hatchabot: releasing, CI and the gates, and the live tests.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Releases, CI and live tests

### A deploy interrupts a live-test batch

- **Check:** Compare the tag printed by `run-due` with the requested release in the child log or the “serving release changed or unavailable” note in the ledger.
- **Cause:** The serving release changed after the batch selected its tag. Older harnesses let each child select its own tag.
- **Fix:** Run the due tests for the release you intend to promote while it is deployed. A child starting on another version refuses to run. A version mismatch at the final check records a failure against the selected tag.
- **Fixed in:** `v2.209.0` (HB-1920).
- **Code:** `scripts/live.mjs`. `test/liveTests.test.ts`.

### Runner scenarios recorded a pass after skipping a phase

- **Check:** Compare the ledger row with the run log. Look for `SKIP phase A` or `SKIP phase B` before a long stretch of output.
- **Cause:** The runner omitted skipped phases from its summary. A later phase could push the original skip message out of the output retained by the ledger.
- **Fix:** Run the updated harness with the required runner images and commit the new result. Its summary repeats each skipped phase and the ledger names it. A failed check or a missing final confirmation of both phases records a failure.
- **Fixed in:** `v2.210.0` (HB-1895).
- **Code:** `scripts/runner-scenarios.mjs` — `skipPhase`. `scripts/live.mjs` — `resultOf`.

### The `runner-scenarios` live test is recorded as a skip though phases A and B passed

- **Symptom:** the run's summary has only `PASS` lines and ends with `Runner phases A and B passed`, but its row in `docs/live-test-runs.md` says `skip`, with `Install image not run: …` in the note, and the release stays due for it.
- **Check:** the run's output has a line `SKIP I: …`: the runner's image is another build of this OpenClaw, or this machine's default image is named by its digest.
- **Cause:** a live test that says `SKIP` is recorded as one that had nothing to test, and the runner test said it of the one part it had left out, Install image.
- **Fix:** upgrade the checkout and run the test again: that line is now `Skipped I: …`, and the run is a pass whose row says why Install image did not run. Before the upgrade, `--no-image` leaves the same part out and the run is a pass.
- **Fixed in:** `v2.212.0` (HB-2124).
- **Code:** `scripts/runner-scenarios.mjs` — `installNotes`, `skipPhase`; `scripts/live.mjs` — `saysSkip`

### A forward promotion reports that scripts/live.mjs is missing or differs from HEAD

- **Check:** Run `git diff HEAD -- scripts/live.mjs` in the promotion checkout and check whether the file exists.
- **Cause:** The checkout is incomplete. The file may be missing, truncated or locally modified. Older promotion scripts could accept a missing or empty checker.
- **Fix:** Restore the checker from the checkout's commit and retry the promotion. `house promote` refuses any uncommitted change to a tracked file, this one included, before it runs `scripts/promote-hook.sh`.
- **Fixed in:** `v2.210.0` (HB-1894).
- **Code:** `scripts/promote-hook.sh` — `live_gate`; `scripts/live.mjs`.

### The live gate reports “Cannot check live-test history”

- **Check:** Run the Git comparison named in the error from the promotion checkout. Check that both release tags and the objects they reference can be read.
- **Cause:** A missing tree or blob, or another failed Git read, leaves the test's changes unknown. Older checkers could reuse a previous pass after a failed diff.
- **Fix:** Fetch the release tags and restore any missing objects from a complete checkout, then rerun the gate.
- **Fixed in:** `v2.210.0` (HB-1894).
- **Code:** `scripts/live.mjs` — `dueFor`, `touches`.

### The page/server UI gate refuses the container engine or its loopback

- **Check:** The pilot reports that it requires a local Unix socket or must share the fixture loopback network namespace. Check the selected Docker context with `docker context inspect --format '{{.Endpoints.docker.Host}}'` and check whether `DOCKER_HOST` overrides it.
- **Cause:** The test server listens on the runner’s loopback. A remote daemon or a separate network namespace gives Chromium a different loopback.
- **Fix:** Run the gate on Linux with a local Docker socket and host networking that shares the runner’s namespace, or use local Podman with `CONTAINER_CLI=podman`.
- **Fixed in:** `v2.205.0` (HB-1697).
- **Code:** `scripts/ui-chrome-pipe.mjs` — `openChrome`, `listenerInode`.

### The secrets job says a generated test fixture was not reported

- **Check:** the failing step names `scripts/gitleaks-regression.sh` and prints `✗ not reported` for one of its three generated assignments. Check which base commit CI used for the regression script in the same job's log.
- **Cause:** the old generator sampled characters with replacement. Enough repeats could put a fixture below the scanner's entropy threshold.
- **Fix:** the corrected generator takes effect on a run whose selected base commit contains the fix. It shuffles sixteen distinct letters and pairs them with eight digits used twice each. Rerunning the same workflow event is a workaround. It keeps the same base and draws fresh values, so the old generator can fail again. If the updated script fails, check the scanner version and configuration.
- **Fixed in:** `v2.205.0` (HB-1828).
- **Code:** `scripts/gitleaks-regression.sh` — `rnd`, `WANT_FOUND`; `test/gitleaksConfig.test.ts`.

### Typecheck reports TS7006 in the live-test register assertion
- **Check:** the errors name the filter and map callbacks in the parallel-test assertion.
- **Cause:** the assertion used the untyped JavaScript register rather than its typed view.
- **Fix:** upgrade the checkout; the assertion now uses the typed register.
- **Fixed in:** `v2.158.2` (#25)
- **Code:** `test/liveTests.test.ts`

### The use-case checker calls a named UI scenario a stale test reference
- **Check:** the documented UI script and scenario both exist, but the checker treats a comma-separated scenario name as a file.
- **Cause:** parsing dropped the script context after the first scenario.
- **Fix:** upgrade the checkout. Named references are now checked against their script, including each scenario.
- **Fixed in:** `v2.158.2` (#35)
- **Code:** `scripts/use-case-coverage.mjs`

### The daily privacy sync fails with "HTTP 403: Resource not accessible by personal access token"
- **Check:** `journalctl --user -u hatchabot-privacy-sync.service` shows `✗ privacy fingerprints: not sent to actions — gh secret set failed (… 403 …)`. The message ends with the token it used. `with gh's own login: there is no …/secrets.token` means the secrets-only token is missing, or was saved somewhere else.
- **Cause:** gh's everyday token cannot write the public repos' secrets. `--sync-ci` uses `~/.config/hatchabot/secrets.token` (or `HATCHABOT_SECRETS_TOKEN_FILE`) and, when that file is not there, falls back to gh's login. A token saved under any other name or folder is not used.
- **Fix:** save the fine-grained token (owner `hatchabot`, only `hatchabot/hatchabot` and `hatchabot/hatchabot.com`, Secrets and Dependabot secrets read and write) as `~/.config/hatchabot/secrets.token`, mode 600. Then run `systemctl --user start hatchabot-privacy-sync.service` and look for two `✓ PRIVACY_FINGERPRINTS set` lines. Until it is fixed, GitHub's privacy checks use the last fingerprints sent, so a value added since then is not covered there.
- **Fixed in:** `v2.164.2` (the failure names the token it used).
- **Code:** `scripts/privacy-check.mjs` (`secretsTokenEnv`, `syncCi`)

### `git log -- channels.json` does not say that a promote went on past a release or a fast-lane tag still waiting

- **Symptom:** a promote made with `HATCHABOT_PROMOTE_IGNORE_PENDING=1` or `HATCHABOT_PROMOTE_IGNORE_WAITING=1` is in that log as `Promote vX.Y.Z to stable` and no more, though docs/releasing.md calls it the record of every check skipped.
- **Check:** `git log --format=%B -- channels.json`: a promote that skipped CI or the live tests has a `Not checked: …` line, one that used only those two has none.
- **Cause:** the two overrides were printed on the screen and written down nowhere.
- **Fix:** upgrade the checkout: the promote commit's message names them too, and why when `HATCHABOT_PROMOTE_REASON` says it. What an earlier promote went past cannot be read back from the log. Neither override is left since `house promote` replaced the script (2026-12-31): it does not wait for either, and a check it goes past is a trailer with its reason in the commit's message (`git log --format='%h %s%n%(trailers:only)' -- channels.json`).
- **Fixed in:** `v2.212.0` (HB-2126).
- **Code:** `scripts/promote-hook.sh` — `why`, `HOUSE_PROMOTE_TRAILERS`; `docs/releasing.md` — `Going past a check takes a reason`

### The `stable` channel (and the image `:stable`) went back to an older release after a promote
- **Check:** `gh api 'repos/hatchabot/hatchabot/commits?path=channels.json' --jq '.[0:3][] | .commit.message'` shows a `Release vX.Y.Z` commit after the `Update channels` one, and `channels.json` on the public main names the older release; the Promote images run for that push says "(a rollback)". A promote run again says `⚠ The public repo had this channels.json once and has lost it since` and makes a fast-lane tag: `git ls-remote --tags origin 'refs/tags/channels-*'` lists a `channels-<UTC time>` tag from the time it ran. One that made the tag with no warning is HB-0502, or HB-2018 when the public main last had that file more than 500 changes of its `channels.json` ago (`git fetch public main && git log --oneline FETCH_HEAD -- channels.json | wc -l`). One that said `✓ stable → vX.Y.Z is waiting for the publisher (the fast-lane tag channels-… asks for this channels.json)` and made no tag, though the public main has that tag's `Update channels` commit (`git log --grep='^Update channels$' --format='%h %ad' FETCH_HEAD`) with more than 2000 commits after it, is HB-2018. One that stopped with `origin/main's channels.json does not say stable → vX.Y.Z` although `git show origin/main:channels.json` names it (and made no tag) is HB-0502.
- **Cause:** a release tagged before the promote went out after it, with its own tree and so its own older `channels.json`; promote-images.yml took the change for a rollback and moved `:stable` back. HB-0502: promote.sh piped text into `grep -q` under `pipefail`, and when grep found the line early and stopped reading, the command still writing could die of SIGPIPE, which read as no match. A promote run again then missed that the public repo had had the file and gave no warning (it still made the fast-lane tag), or misread `channels.json` on main and refused a promote that had landed, before making its fast-lane tag. HB-2018: it looked for that file only in the last 500 changes of the public repo's `channels.json`, so one older than that gave no warning either; and it looked for the publisher's `Update channels` commits only among the public main's newest 2000 commits, so with more than that since, a fast-lane tag long published read as still to come, and the promote said it was waiting for the publisher and asked nothing.
- **Fix:** upgrade the checkout, then run `house promote stable <tag>` again: it sees that the public repo's file is behind and asks the publisher once more. It does the same when no fast-lane tag was made: main already names the release, so it only makes the tag. A release can no longer put a channel back: since kit-v15 (2026-12-06) the publisher keeps the public repo's `channels.json` when it publishes one. release.sh also refuses to tag a commit whose `channels.json` is behind, and promote-images.yml refuses a backwards move that is not a fast-lane commit.
- **Fixed in:** `v2.164.2`; the missing warning and the refused fast-lane tag: `v2.211.0` (HB-0502); the file and the publisher's commits looked for in the whole history: `v2.211.0` (HB-2018).
- **Code:** `docs/releasing.md` — `After a promotion`; `scripts/promote-hook.sh` — `MOVES`; `scripts/release-check.sh` — `channels.json`; `.github/workflows/promote-images.yml` — `plan`

### The pull request looks green but `house land` says a check is "required, not there yet", "required, but skipped" or that its workflow "ended without it"
- **Check:** compare `checks` under `[land]` in `house.toml` with the jobs of the pull request's newest runs: `test`, `ui`, `secrets` and `upgrade` of `CI`, `kit-checks` in its own workflow, and `doctor` of `house`, each passed. A skipped `privacy` job is expected in the private repo.
- **Cause:** a workflow or job can be absent even when every visible check is green, and a skipped one has checked nothing. One not there yet is waited for; the other two close the pull request.
- **Fix:** if the job is queued, let it finish. If it never started, check that the workflow is enabled for pull requests and the job's condition includes this repo. A job renamed or removed on purpose changes in `house.toml` in the same commit (`test/scriptsLandHook.test.ts` holds the two together). Then land again.
- **Fixed in:** `v2.204.0` (HB-1683).
- **Code:** `house.toml` — `checks`; `test/scriptsLandHook.test.ts` — `privateJobs`

### A pull request's `house / doctor` job fails
- **Check:** open its log. "Unable to resolve action", "not found" or "Set up job" failing means the action could not be fetched. Otherwise it ends with `FAIL:` and the problems; `house doctor` in the checkout says the same.
- **Cause:** the action is in a private repository, whose owner has to let the workflows of their other private repositories use it; or this repo no longer matches the release `house.toml` names (a backlog entry in another form, a skipped rule whose entry is closed).
- **Fix:** not fetched: in the house standards repository on GitHub, Settings, Actions, General, Access, "Accessible from repositories owned by" the owner, then run the job again. `FAIL:`: fix what it names; a closed backlog entry moves with `node scripts/docs-archive.mjs backlog`.
- **Fixed in:** —
- **Code:** `.github/workflows/house.yml` — `doctor`; `house.toml` — `standard`

### `house land` says "main moved on while the checks ran", or "Every check passed, but the merge failed"
- **Check:** `git fetch origin && git log --oneline main..origin/main` lists what landed meanwhile; the pull request's page shows its head commit, its base branch and whether it is open.
- **Cause:** something else landed on `main`, or the pull request got another commit, while the checks ran. The checks passed for commits that would no longer be what is merged.
- **Fix:** the first closes the pull request: `git pull --rebase`, run the gate, and land again. After the second the pull request is still open: look at what is new in it, then merge it on GitHub or close it, and `git pull --rebase`.
- **Fixed in:** `v2.204.0` (HB-1683).
- **Code:** `house.toml` — `checks`; `docs/releasing.md`, "Branches"

### `house land` stops with "The land hook failed (bash scripts/land-hook.sh: exit 1). Nothing was pushed."
- **Check:** the line above it, which starts with ✗, says which look at the commits refused.
- **Cause:** gitleaks found what CI's `secrets` job would refuse; or the privacy check found a private value, or could not read all it needs. It asks before anything leaves the machine.
- **Fix:** a value found: change it in the commit that added it (`git commit --amend`, or `git rebase` for an older one), as every commit is looked at, then land again. "could not read everything it needs": fix what the check names above it. `HOUSE_LAND_… is not set`: the hook was run by hand; run `house land`.
- **Fixed in:** —
- **Code:** `scripts/land-hook.sh` — `scanned`, `HOUSE_LAND_BASE`

### The release check stops with “Could not read origin's tags”

- **Check:** Run `git ls-remote --tags origin refs/tags/vX.Y.Z` with the intended tag and check its exit status.
- **Cause:** Git could fetch main but could not confirm whether the tag already exists. An empty response from a failed lookup used to pass the standalone check.
- **Fix:** Restore access to origin and retry the release check.
- **Fixed in:** `v2.210.0` (HB-1924).
- **Code:** `scripts/release-check.sh`. `test/scriptsRelease.test.ts`.

### The release check cannot verify GitHub's CI answer
- **Check:** Run `gh run list --repo <owner/repo> --workflow ci.yml --commit <full-sha> --event push --branch main --limit 1 --json headSha,status,conclusion` for the release commit. Check the returned SHA, status and conclusion.
- **Cause:** A missing run, an unreadable answer, a pending run and a completed failure each stop the CI check. A pass for another commit also leaves this release unverified. A slow first lookup counts toward the appearance deadline, and a stalled poll can exhaust the time allowed for completion.
- **Fix:** For a missing run, check that the commit reached main and triggered CI. For a queued or running job, use `--wait-ci`. For a failed run, inspect its log and fix the failure. If the lookup is unavailable, restore access with the existing Actions read permission and retry.
- **Fixed in:** `v2.204.0` (HB-1683).
- **Code:** `scripts/release-check.sh` — `ci_passed`, `read_ci`

### The release workflow reports “the checked draft's assets changed before publication”

- **Check:** Compare the **prepare** job's checked asset list with the files on the draft for this tag. Replacing an asset also changes its GitHub asset ID.
- **Cause:** The draft changed after preparation, while waiting for publication or between attempts.
- **Fix:** Inspect the change. Once its cause is resolved, rerun all jobs for the tag so preparation can rebuild and verify the draft before it enters the publication queue again.
- **Fixed in:** `v2.210.0` (HB-1924).
- **Code:** `.github/workflows/release.yml` (`prepare` and `publish`).

### A release published successfully but latest still points to an older version

- **Check:** Compare the public Releases list with the tags. Look for a higher tag whose **Release** workflow stopped at public CI and whose release never published.
- **Cause:** The old workflow ranked all git tags when deciding whether to mark the passing release latest and move the image alias.
- **Fix:** For a run using the corrected workflow, check the **publish** job's decision and the **latest** job. Preparation consumes the tag's artifacts before queueing. Under the shared queue the workflow compares all pages of published full releases, checks public CI once more and publishes.
- **Fixed in:** `v2.210.0` (HB-1924).
- **Code:** `.github/workflows/release.yml`. `scripts/release-check.sh`.

### A tag reaches the public repo but its release is never published, and the Release run stops at public CI
- **Check:** Open the public repo's **Release** run for the tag and read the **check**, **prepare** or **publish** job. Set `TAG` to that tag and get the full public commit SHA with `sha=$(git ls-remote public "refs/tags/$TAG^{}" | cut -f1)`. Look up its run with `gh run list -R hatchabot/hatchabot --workflow ci.yml --commit "${sha:?public tag commit missing}" --event push --branch main --limit 1`.
- **Cause:** The workflow requires public CI to pass on the tagged commit before it builds, before preparing a draft, and immediately before making the draft public. CI in the dev repo ran on a different machine and commit.
- **Fix:** Use the message from the job to choose the next step.
  - `No CI run for the push to main`: if the tagged commit was not the tip of a push to public `main`, it has no run of its own. Release a new version, or push nothing and ask the repository owner.
  - `No CI completion`: the run was still pending after 45 minutes. Once CI on that SHA is green, rerun the **Release** run.
  - `does not read as passed now` (**prepare** or **publish**): the CI run for that commit was rerun since the check passed, and has failed or is still going. Once it is green, rerun the **Release** run; if it failed, treat it as `CI failed on`.
  - `CI failed on`: read that CI run's log. For a transient failure or cancellation, rerun that CI run, wait for green, then rerun the **Release** run. Otherwise fix the failure in the dev repo and release a new version.
- **Fixed in:** `v2.208.0` (HB-1640).
- **Code:** `.github/workflows/release.yml` (`check`, `prepare` and `publish`); `scripts/release-check.sh` — `ci_passed`

### `house land` says "Still waiting" though every check passed, and names something that "could not be read"
- **Check:** `gh api repos/cksci/hatchabot-dev/commits/<sha>/status` or `gh api 'repos/cksci/hatchabot-dev/actions/runs?head_sha=<sha>'` fails with the token `gh` uses (403, or no network).
- **Cause:** a read of the Actions runs or the commit statuses that fails counts as a check still running, never as nothing there: a green result from the other source alone could merge the pull request, and the dev repo has no branch rules to stop it. (`gh pr checks` is no test of this: it reads the check-runs API, which a fine-grained token cannot be allowed to.)
- **Fix:** give the token read access to Actions and Commit statuses (or wait out the GitHub outage). The pull request is still open: once each check in `house.toml` has passed on its newest commit, merge it with the command printed, then `git pull --rebase`.
- **Fixed in:** `v2.164.2`
- **Code:** `house.toml` — `checks`; `docs/releasing.md`, "Branches"

### `house land` says "GitHub refused to close the pull request, so it is still open"
- **Check:** `gh pr list --repo cksci/hatchabot-dev --state open` lists the `land/…` pull request.
- **Cause:** a check failed, and GitHub did not take the request to close it (an outage, a token without the right). Nothing merges it by itself.
- **Fix:** close it with the command in the message, then fix, commit and land again. For a promote, `house promote` has taken its commit back off local `main`: close the pull request before running it again, or two of them ask for the same change.
- **Fixed in:** `v2.168.0`
- **Code:** `docs/releasing.md` — `How a promotion ends, and what to do then`; `house.toml` — `checks`

### `scripts/promote.sh` says "The promote landed …, but this clone could not follow", or `house promote` says "The promotion landed. Bring local main to it, then run this again: it tags."
- **Check:** `git fetch origin && git show origin/main:channels.json` names the release for that channel; `git status` says where the clone stands.
- **Cause:** the pull request merged, and `git pull --rebase` afterwards failed here (no network at that moment, or a rebase stopped half-way). The fast-lane tag was not made, so the public repo has not changed.
- **Fix:** `git pull --rebase` (finish or abort a rebase `git status` names first), then the same `house promote` command again (`scripts/promote.sh` on a checkout that still has it): it finds the channel on `main` and only makes the tag.
- **Fixed in:** —
- **Code:** `docs/releasing.md` — `How a promotion ends, and what to do then`

### `house promote` says "The promote hook failed (bash scripts/promote-hook.sh: exit 1). Nothing was pushed.", or exit 4
- **Check:** the `✗` line above that message says which check refused. `git log -1` and `channels.json` are as they were.
- **Cause:** `house promote` runs this repository's own checks (`scripts/promote-hook.sh`) before it moves a channel, and one of them refused: the release has no published page on the public repo, or no `release-manifest.json`; a live test is due; CI failed on the release, here or on the public repo, or has no run for its commit; or a move back gives no reason. Exit 4 is `publish.toml`: it changed since the last release tag, and the publisher holds the promotion's tag to its own copy. `house promote` itself exits 2 for each. `--dry-run` does not run the hook, so it can pass where the promotion is refused.
- **Fix:** do what the `✗` line says: wait for the Release run, run and land the live tests (`node scripts/live.mjs due`), or fix CI and release again. To go past a check, say why in a trailer, which is kept in the commit's message: `--trailer 'Skip-Live-Tests: <why>'`, `--trailer 'Skip-CI: <why>'`; a move back needs `--back --trailer 'Rollback-Reason: <why>'`. A trailer with no words after the colon does not count. For exit 4, release first, or have the owner change the publisher's copy, then add `--trailer 'Publisher-Copy-Matches: <why>'`. The release's page has no trailer. The `HATCHABOT_PROMOTE_*` variables of the old script do nothing.
- **Fixed in:** — (these are its checks, not a fault)
- **Code:** `scripts/promote-hook.sh` — `Rollback-Reason`, `live_gate`, `ci_gate`; `scripts/publisher-copy.sh` — `publisher_copy_check`; `docs/releasing.md` — `Moving a channel`

### The `core-features` live test or the candidate gate says "it searched with gemini, not brave", or names a plugin that "is not installed on the agent" or "is no longer part of this OpenClaw"
- **Check:** the line names the plugin. For a search: the agent's **Test web search** (Advanced tab) says who answered. For a plugin: `openclaw plugins list --json` in the agent lists what it has, and the image's `org.hatchabot.plugins` and `org.hatchabot.channels` labels say what it carries.
- **Cause:** something the agent's working depends on is not on it, though its settings ask for it. "Searched with another provider" and "brave … is not installed on the agent" are an agent built with a Brave key and no Brave plugin (on a Hatchabot before `v2.197.0`, every agent created on OpenClaw 2026.9). "No longer part of this OpenClaw" is a plugin a new OpenClaw moved out of its bundle: Hatchabot configures it and installs nothing, so the feature would stop without an error.
- **Fix:** for Brave, upgrade to `v2.197.0` or later and Rebuild the agent. For a plugin a new OpenClaw dropped, do not move agents to that image: the runtime image has to bake the plugin and the config writer install it, as it does for DuckDuckGo, Brave, Slack and Discord. The candidate gate warns when DuckDuckGo refuses its query. The live run skips C1 for a confirmed quota, rate limit or automated-traffic refusal from the expected provider.
- **Fixed in:** `v2.197.0` (the Brave install); the checks came after it
- **Code:** `scripts/core-scenarios.mjs`; `scripts/core-live-helpers.mjs` — `judgeSearch`, `judgePlugins`; `scripts/gateway-tool.cjs`; `scripts/candidate-gate.sh`; `src/openclaw/configWriter.ts` — `RELIED_PLUGINS`, `buildConfigCommands`

### The core-features live test reports a refused search or fails fetching the example page

- **Check:** Read the C1 diagnostic for the provider and its reply. A challenge, quota error or rate limit from the expected provider means the search went unanswered. A bare `provider_error`, an unattributed error and rejected credentials fail the check. For a C2 failure on an older release, check whether the agent's resolver can resolve `example.com`.
- **Cause:** A search provider can decline a working gateway's request. Some home resolvers also return NXDOMAIN for the reserved example names used by the old C2 check.
- **Fix:** The live-run row records why C1 skipped. C2–C5 still gate the release. Both `due` and `gate` warn when the newest core-features pass skipped search and name its last verified release, if recorded. Run `core-features` again when the provider answers to verify search results. C2 now reads RFC 2606 from the RFC Editor and checks the title. If C2 fails, check the reported URL from the agent's network.
- **Fixed in:** `v2.207.0` (HB-1864).
- **Code:** `scripts/core-scenarios.mjs`; `scripts/core-live-helpers.mjs` — `coreSearchChecks`, `corePageChecks`; `scripts/live-lib.mjs` — `scenario`, `summary`; `scripts/live.mjs` — `coreSearchWarning`

### CI times out in importKeepsOpenSetup, then importAnswersInBody
- **Check:** The UI job reports both import scenarios timing out while the remaining scenarios finish; the first waits for the later import's peek, and the second finds a leftover setup dialog.
- **Cause:** Chrome advanced the test's virtual deadline before real Blob/gzip I/O completed. Cleanup did not join the later import, which opened its form during the next scenario.
- **Fix:** The overlap test now awaits the actual import or an observable form replacement, preserves its overlap assertions, and drains both pending operations before continuing.
- **Fixed in:** `v2.186.0` (HB-0737).
- **Code:** `scripts/ui/second-factor-and-import.js` `importKeepsOpenSetup`, `scripts/ui/machine-and-model-defaults.js` `importAnswersInBody`

### CI times out waiting for the second-factor dialog during file or media tests
- **Check:** The UI job fails in rawFetchSecondFactor waiting for the dialog to open, although the same test passes locally. Delaying a cloned response-body read reproduces the timeout before the upload prompt opens.
- **Cause:** The test's virtual-clock deadline could expire before native response/file I/O or a media event completed. Merely closing the dialog also left a pending prompt alive.
- **Fix:** The tests await observable dialog/media changes and operation completion, preserve retry and cancellation assertions, and cancel pending prompts while settling tracked operations during cleanup.
- **Fixed in:** `v2.186.0` (HB-0738).
- **Code:** `scripts/ui/second-factor-and-import.js` `rawFetchSecondFactor`; `scripts/ui/agent-files.js` `mediaAtThePublicAddressAsksWhenItFails`

### CI times out while checking every knowledge-pack entry
- **Check:** The knowledge-pack test exceeds its five-second limit in the troubleshooting-entry check, without reporting a missing path, symbol or release. A focused run passes but spends time repeatedly reading the same large source files.
- **Cause:** Each documentation reference independently read and inspected its source file, even when hundreds of earlier references named that file.
- **Fix:** The checker reuses file contents and metadata within the run. All documentation assertions remain in place; the test deadline is unchanged.
- **Fixed in:** `v2.186.0` (HB-0739).
- **Code:** `test/knowledgePack.test.ts` `checkRefs`

### Legacy-container or release-checksum integration tests exceed five seconds
- **Check:** A full test run reports a five-second timeout in the uninstall naming or legacy release-checksum case, while the same case passes unchanged in isolation and reports no behavioral assertion failure.
- **Cause:** These fixtures run complete sandboxed shell workflows with multiple real subprocesses, but inherited the default unit-test deadline. Machine scheduling and startup time could exceed it.
- **Fix:** The affected subprocess integration groups now have a bounded 30-second allowance. Pure unit tests, behavior assertions and child-process limits retain their previous settings.
- **Fixed in:** `v2.186.0` (HB-0741).
- **Code:** `test/dockerNames.test.ts`; `test/releaseManifestInstall.test.ts`

### The browser CI gate intermittently times out in accessPromises
- **Check:** the failure waits for the invitation knock-window POST after clicking Copy Telegram invite, while the same commit passes other runs. The native clipboard promise precedes that request.
- **Cause:** Chrome can advance the test's eight-second virtual deadline before native clipboard work finishes in real time. This does not establish a product invitation failure.
- **Fix:** the scenario supplies a controlled clipboard response and restores the browser property afterward. It still clicks the real button, exercises the real copy helper and invitation guards, and checks the exact message and single request.
- **Fixed in:** `v2.189.0` (HB-0480).
- **Code:** `scripts/ui/pages-chat-skills-console.js` — `accessPromises`; `web/app/core.js` — `copyText`; `web/app/panels.js` — `copyInviteTg`, `openInviteKnockWindow`

### The runner backup integration case exceeds five seconds in CI
- **Check:** the backup-completeness suite reports only a five-second timeout in the runner archive/sleeping-runner case; the same case passes unchanged alone without a behavior assertion failure.
- **Cause:** the run-status group executes complete sandboxed shell, SQLite and compression workflows, whose process startup and scheduling can exceed a unit-test deadline.
- **Fix:** that integration group has a bounded 30-second allowance, matching related shell suites. Pure unit groups, backup assertions and child-process limits are unchanged.
- **Fixed in:** `v2.189.0` (HB-0800); `v2.190.0` gives the whole file, and `test/privacyCheck.test.ts`, the same allowance after two more cases timed out (HB-0801).
- **Code:** `test/backupCompleteness.test.ts` — `scriptWorld`

### The candidate gate warns on its practice turn
- **Symptom:** the gate's results say ", 1 warned", with "⚠ one practice turn: its transcript is where Practice reads it, and it is counted once — Practice stays on OpenClaw 2026.9.8: …", and the closing line starts "Practice stays on OpenClaw".
- **Check:** the words name the case: "counted twice" or "not in its state folder" means the release is wrong for Practice; "could not check" means nothing was learned.
- **Cause:** the candidate's OpenClaw keeps a practice run's transcript somewhere other than its state folder, or also in the agent's own; or, for "could not check", the usage reader sees none of the agent's turns, another turn ran meanwhile, the run did not finish, the agent's own usage changed (rose or fell) in the seconds after the run ended, the agent has more calls than the usage reader lists by id (100000: a check run by hand on an old agent), the source runs under a CLI harness, `npm ci` was not run, or the practice check itself stopped. Before 2.193.0, a check that crashed gave Node's last line ("Node.js v22…") as the closing line, an id the agent's own calls already had read as "counted twice", and a container whose `date` prints seconds alone let a missed ask pass.
- **Fix:** nothing for the image, which still passes; Practice stays on PRACTICE_OPENCLAW and refuses itself on the candidate's release. For "could not check", do what the words say (`npm ci`, `--profile <a source OpenClaw runs itself>`, read the error the check stopped on, run it on a new agent as the gate does, or run the gate again); a reader that sees none of the agent's turns on a new release means the usage sampler may not read that release's transcripts: look at that before promoting.
- **Fixed in:** `v2.192.0` (HB-1418); its edges, `v2.193.0` (HB-1453).
- **Code:** `scripts/practice-check.ts`; `scripts/candidate-gate.sh`; `src/orchestrator/skills/skillTrials.ts` — `skillTrialScript`, `stateSpent`, `PRACTICE_OPENCLAW`; `src/orchestrator/usage/usage.ts` — `USAGE_READER_SCRIPT`

### The skills live test fails S3b with "in the agent's usage as …, twice or more"
- **Symptom:** `node scripts/live.mjs run skills` fails S3b with `The practice's <n> tokens are in the agent's usage as <m>, twice or more` (or `… twice`), though the practice was counted once; or it passed while the agent's own transcripts held a copy of the run that counted fewer tokens than Practice's record.
- **Check:** the disposable agent made a turn of its own while the practice ran, or the failure goes away on a second run.
- **Cause:** the check held the rise of the agent's whole usage total to under twice the practice's tokens, so a call of its own meanwhile pushed it over, and a copy counting fewer tokens than the record stayed under.
- **Fix:** before upgrading, run the test again. After upgrading it reads each part of the agent's usage apart and names a copy by its calls: `The practice's 2 calls on <model> are in the agent's own usage too: … unless another turn of the agent's ran on <model> meanwhile (run the test again)`. A call of the agent's own on another model, or fewer calls on the practice's model than it made there, passes; as many there (a heartbeat beside a one-call practice) still reads as a copy, so run it again. `The practice was recorded 2 times in the agent's usage, not once` and `The practice's record in the agent's usage holds no calls: Practice took what the run reported, not its transcript in its own state folder …` are real failures of Practice's record: see "A skill practice task is unsupported, times out, or cannot verify instruction use".
- **Fixed in:** `v2.193.0` (HB-1249).
- **Code:** `scripts/skills-scenarios.mjs` — `S3b`

### The browser live test says Chromium runs as root or the sign-in panel refuses its token
- **Symptom:** B2c reports user 0, or B2d/B3b receive a sign-in-required response before exercising the browser panel.
- **Check:** determine whether the test used Docker exec's default user rather than Chromium process identities, and whether panel requests used a CLI token rather than a browser session.
- **Cause:** the test had not followed the root-to-unprivileged browser startup change or the panel's browser-session requirement (HB-1586, HB-1587).
- **Fix:** use the updated test, which checks Chromium processes and signs in using the configured one-time-link key. A missing default key reports SKIP for panel-dependent scenarios; an explicitly supplied invalid key fails. Setup and cleanup exceptions also fail the run. Run it from the installation session as described in the live-test guide.
- **Fixed in:** `v2.195.0` (HB-1586, HB-1587): the test; its live run on that release is still to pass.
- **Code:** `scripts/browser-scenarios.mjs` — `panelSignIn`, `panelStream`; `scripts/browser-live-helpers.mjs` — `chromiumProcessCheck`, `browserSession`, `runBrowserScenarios`; `test/browserLiveHelpers.test.ts`

### The skills live test stops with only Agent command failed
- **Symptom:** S3 fails and later practice checks do not run, with only an exit code to explain it.
- **Check:** a report without the command label and redacted output tail came from the older harness. The failure alone does not identify a product defect.
- **Cause:** the test discarded the command's output when its exit code was nonzero; cleanup then removed the disposable agent (HB-1588). The original runtime cause remains unconfirmed.
- **Fix:** run the updated skills test through the live-test runner in an installation session. It reports the phase and command, bounded redacted failing output, and recent command results before cleanup. Use that evidence to identify the remaining failure; the diagnostic change alone does not establish that S3 passes.
- **Fixed in:** `v2.195.0` (HB-1588): the test says what failed; the failure itself is still to be found from that.
- **Code:** `scripts/skills-scenarios.mjs` — `runSkillsScenarios`, `skillsDiagnosticTail`; `test/skillsScenarios.test.ts`

### The mutation runner's worker-cap test fails on a busy machine
- **Symptom:** the full test suite fails the four-worker case in the mutation runner's own fixture tests, although it passes alone.
- **Check:** the failed assertion compares observed peak concurrency with four, and the fixture releases each child after a fixed 120 ms.
- **Cause:** process startup can take longer than that delay; an early child exits before a later one records its start (HB-1590).
- **Fix:** use the updated fixture, which waits at a bounded startup barrier until every worker has recorded its start. The exact concurrency and isolation assertions remain in place.
- **Fixed in:** `v2.196.0` (HB-1590).
- **Code:** `test/publicAccessMutants.test.ts` — `execute`

### The `candidate-gate` or `restore-drill` live test stops at once with "… has no scripts/candidate-gate.sh" or "… holds vX, but the live install answers vY"
- **Symptom:** `node scripts/live.mjs run candidate-gate` (or `restore-drill`) exits 2 before it runs anything and records no row: "the live install's folder (…) has no scripts/candidate-gate.sh, so it is not the folder the live install runs from. Set HATCHABOT_PROD_DIR=<that folder> in ~/.config/hatchabot/env (or this shell), then run it again.", or "… holds vX, but the live install answers vY …". Before the fix, the two ran the dev checkout's scripts, which read the checkout's `.env` and database (or none), so a pass could be a pass of another install or of no install at all.
- **Check:** `ls "${HATCHABOT_PROD_DIR:-$HOME/hatchabot-prod}/scripts/candidate-gate.sh"` and `node -p "require('${HATCHABOT_PROD_DIR:-$HOME/hatchabot-prod}/package.json').version"`; the live install's own version is what `/v1/diagnostics` answers (`live.mjs` reads `HATCHABOT_URL` from `~/.config/hatchabot/env`).
- **Cause:** the gate and the drill check the install itself (its runtime image, its backups, its database and the Docker it recorded), so since HB-1759 they run from the install's folder: `HATCHABOT_PROD_DIR` from this shell or `~/.config/hatchabot/env`, else `~/hatchabot-prod`, as `scripts/deploy-release.sh` uses. A folder without the script, or holding another version than the install answers (a deploy not finished, the wrong folder), would test something else, so it is refused. The other live tests still run from the checkout.
- **Fix:** set `HATCHABOT_PROD_DIR=<the folder the live install runs from>` in `~/.config/hatchabot/env`, or finish the deploy (`hbt deploy vX.Y.Z`) so the folder holds the version the install answers, then run the test again.
- **Fixed in:** `v2.205.0` (HB-1759)
- **Code:** `scripts/live.mjs` — `installFolder`, `installFolderProblem`, `fromInstall`; `test/liveTests.test.ts`

### The candidate gate or autonomous regression cannot run the CLI or clean up its test agent

- **Check:** Look at the path in `HATCHABOT_CLI`. If it contains a space, run `"$HATCHABOT_CLI" --help` in the same shell. On an affected checkout the gate tries to run only the part before the space, or exits without printing its cleanup confirmation.
- **Cause:** The gate split the configured executable path into words when invoking the CLI, including during cleanup.
- **Fix:** Set `HATCHABOT_CLI` to one executable. For a command that needs arguments, point it at a wrapper that passes `"$@"` to the CLI. The corrected scripts also accept a path containing spaces.
- **Fixed in:** `v2.205.0`
- **Code:** `scripts/candidate-gate.sh`, `scripts/regress-autonomous.sh` — `cleanup`

### A candidate gate reports a missing image and deletes another gate’s agent

- **Check:** Look for a cleanup confirmation after the image inspection failed, before the log reached “create a web-only agent”.
- **Cause:** Two runs in the same second chose the same name. An early exit attempted deletion by that name before creation. Looking up the name after creation could also select a replacement if the first agent had been renamed.
- **Fix:** Use the corrected gate. It reads the ID directly from the CLI’s create response before waiting for readiness. It uses that ID through cleanup. If the final delete fails, the gate exits 1 and prints the ID of the agent left behind. Use that ID to retry the delete.
- **Fixed in:** `v2.205.0` (HB-1803)
- **Code:** `scripts/candidate-gate.sh` — `cleanup`

### A Docker client change leaves the browser live test off the due list

- **Symptom:** a release changes how browser commands reach Docker, but the browser scenario is missing from the due list.
- **Check:** compare the release with the browser scenario’s last passing tag. A change confined to `src/providers/dockerClient.ts` should make the scenario due.
- **Cause:** the provider split moved process execution out of the file the browser scenario watched.
- **Fix:** use the updated register and run the browser scenario before promotion.
- **Fixed in:** `v2.205.0` (HB-1666 pilot).
- **Code:** `scripts/live.mjs` — `dueFor`, `LIVE_TESTS`; `test/liveTests.test.ts`

### A checkout-based live test passed on a promotion tag and is still due

- **Check:** Compare the release in the ledger row with the release under test. Older runners could record a `channels-…` tag, which the gate cannot count.
- **Cause:** The runner accepted any tag at the checkout and could also infer a release from the package version between tags.
- **Fix:** From dev main, fetch the release tags, run the due checks and commit the ledger there. Source checks use a clean temporary worktree for the deployed release, or the release named with `--tag`. A clean install records the release it installed. If that differs from the target, the target stays due until it passes. An upgrade check with no older tags prints `SKIP`.
- **Fixed in:** `v2.208.0` (HB-1896)
- **Code:** `scripts/live.mjs` — `inReleaseWorktree`, `readRuns`

### Core-features passed or skipped search with a different provider from the fleet

- **Check:** Compare the active provider and key status in the machine’s web search settings with the provider in the C1 output. A fleet that has switched to DuckDuckGo after exhausting Brave quota still shows a Brave key.
- **Cause:** C1 used the agent’s generated setting to decide which gateway reply to accept.
- **Fix:** Run core-features with a machine-owner token. C1 requires automatic Brave (unset provider and a container key) or explicit DuckDuckGo. It retries if the fleet changes selection during provisioning or C1. The candidate gate also checks the gateway reply against the fleet.
- **Fixed in:** `v2.208.0` (HB-1910)
- **Code:** `scripts/core-scenarios.mjs` — `coreWebScenarios`, `scripts/core-live-helpers.mjs` — `expectedSearchProvider`

### The candidate gate reports a failed doctor command or no valid findings report

- **Check:** Read the doctor step in the candidate gate output. It names the lint or post-upgrade command that failed or returned unreadable output.
- **Cause:** Older gates treated a command failure, invalid JSON (including NUL-padded output) or a missing findings list as a clean check.
- **Fix:** Run the named doctor command with its JSON option inside the candidate agent. Resolve any reported findings or restore a working doctor command that returns a findings array, then rerun the gate.
- **Fixed in:** `v2.208.0` (HB-1878)
- **Code:** `scripts/candidate-gate.sh` — `doctor_findings`

### A release changes service startup or an installed unit but clean-install is still marked current

- **Check:** Compare the target release with the last passing clean install. A change confined to the service entry point, account store, runtime pin reader, account bootstrap, an installed systemd unit or the CLI launcher should make all three Linux install tests due.
- **Cause:** The register followed installer shell scripts but omitted files the installer deploys and the service runs.
- **Fix:** Use the corrected register to check what is due, then run and record the listed install tests for the target release.
- **Fixed in:** `v2.208.0` (HB-1682)
- **Code:** `scripts/live.mjs` — `dueFor`, `LIVE_TESTS`; `test/liveTests.test.ts`

### A household agent disappears after a live scenario fails before creating its test agent

- **Check:** Compare the missing agent's name with the name prefix in the scenario's cleanup log. A failed preflight followed by a deletion identifies the older cleanup behavior.
- **Cause:** Older scenario scripts treated a shared name prefix as proof that an agent belonged to the test.
- **Fix:** Use the updated live harness. It records agent IDs before waiting for provisioning, follows transfer operation receipts, and deletes only IDs created by the run. To recover a deleted agent, restore its saved backup.
- **Fixed in:** `v2.209.0`, the updated live harness (HB-1919).
- **Code:** `scripts/live-lib.mjs` — `createAgent`, `cleanupAgents`; `scripts/transfer-scenarios.mjs` — `largeRoundTrip`

### Transfer refuses the large payload before writing it

- **Check:** The transfer preflight reports insufficient space or identifies a disk it could not measure. The default 200 MiB payload requires room for four simultaneous copies and a 1 GiB reserve.
- **Cause:** The server stage, downloaded file, import helper's scratch archive and restored volume can share one disk. The agent count limit measures slots only.
- **Fix:** Run at the local systemd listener with a running local agent on a standard Docker volume. Free space on the Docker, server staging and download filesystems or reduce the requested size to its reported limit. A framed transfer requires more than 192 MiB.
- **Fixed in:** `v2.209.0`, the updated live harness (HB-0066).
- **Code:** `scripts/transfer-space.mjs` — `checkTransferSpace`; `scripts/transfer-scenarios.mjs` — `largeRoundTrip`

### The playbook says a fix is unreleased, though the release that shipped it is out

- **Check:** an entry's **Fixed in** says `— (unreleased, HB-NNNN)`, "pending release" or "awaiting release", and `git tag --contains` on the commit that wrote that line names a release; `node scripts/fixed-in.mjs --check --rev vX.Y.Z` lists the ones a release's own tree still has.
- **Cause:** nothing in the release made the markers name the release that shipped them, so they stayed after it (about 250 by v2.210.0), and a reader of the playbook, or the Hatchabot agent, took a released fix for one still to come.
- **Fix:** from the release after the one with HB-1925, its version commit runs `node scripts/fixed-in.mjs X.Y.Z`, which names that release in each marker added since the release before it; `scripts/release.sh` refuses a version commit that still has one. Markers from before then are not filled by it: until they are, a marker on a line older than your version may name a fix you already have (`git tag --contains` on the commit that wrote it says which release). On an install, the release named is the one to upgrade to.
- **Fixed in:** `v2.211.0` (HB-1925).
- **Code:** `scripts/fixed-in.mjs` — `fillLine`, `plan`, `markersAt`; `scripts/release-check.sh`

### The privacy check lets a push through though a new file's name holds an agent's name with an accent in it

- **Symptom:** the pre-push hook passes a commit that adds a file named after an agent, a person or a bot when the name has an accent or any letter outside plain English in it, `Crème Larder.md` say. The same name without the accent is refused.
- **Check:** `git show --name-only --format= HEAD` prints that file's name in quotes, with numbers in it: `"Cr\303\250me Larder.md"`.
- **Cause:** git escapes such a name unless `core.quotePath` is off, and the check looked for the agent's name in the escaped one. The `privacy` job on GitHub turns it off and was not affected.
- **Fix:** upgrade the checkout. `node scripts/privacy-check.mjs --public` from the upgraded one finds a name that is public already.
- **Fixed in:** `v2.212.0` (HB-2125).
- **Code:** `scripts/privacy-check.mjs` — `git`, `prePush`, `publicScan`

### The privacy check says "machine names seen before (~/.config/hatchabot/privacy-machines.json not saved: …)" on every run, or "could not be read (EACCES)"

- **Check:** the `not covered:` line of `node scripts/privacy-check.mjs --text <file>` (or the pre-push hook's) says `not saved: its folder ~/.config/hatchabot is writable by others and could not be made the owner's alone` on every run while tailscale lists the same peers, or the check is incomplete (exit 3) with `privacy-machines.json, could not be read (EACCES): move it aside` although `ls -l ~/.config/hatchabot/privacy-machines.json` cannot even reach the file. `ls -ld ~/.config ~/.config/hatchabot` shows which folder: one of another account's, one others may write to, a link to a shared folder, or a `~/.config` this account cannot search.
- **Cause:** the check keeps the machine names it has seen only in a folder that is the owner's alone, so another account cannot change the record under it; where `~/.config/hatchabot` could not be made so, the record was not saved. The message said only that, or told to move aside a record that the folder above kept out of reach, and never what to change, so the same words came back every run.
- **Fix:** upgrade the checkout: the message then names the folder and why (`~/.config/hatchabot is another account's (uid …)`, `is a link to …`, `can be written by others (mode 0777), and chmod 700 was refused`, `~/.config cannot be searched by this account`) and ends `to fix it, run:` with the command, such as `sudo chown -R "$(id -un)" ~/.config/hatchabot && chmod 700 ~/.config/hatchabot` for another account's folder, or one that gives the record a folder of its own and copies what the shared one held. Run it, then the check again. The record is still kept in that one place, and while its names cannot be read the check stays incomplete (exit 3), as before.
- **Fixed in:** `v2.211.0` (HB-0528).
- **Code:** `scripts/privacy-check.mjs` — `folderTrouble`, `readSeen`, `writeSeen`

### The privacy check is incomplete with "privacy-machines.json, is a link", "is not a regular file", "can be read or written by others" or "is not the JSON this check writes", or says "not saved: … is inside a Git working tree" or "another run of the check is saving it"

- **Check:** the result of `node scripts/privacy-check.mjs --text <file>` (or the pre-push hook's) ends incomplete (exit 3) with one of the first four, naming `~/.config/hatchabot/privacy-machines.json`; or its `not covered:` line says `not saved:` with `~/.config/hatchabot is a link to …`, `~/.config is a link to …`, `is inside a Git working tree (a .git in ~)`, `~/.config is another account's (uid …)`, or `another run of the check is saving it (its lock … is N s old …)`. `ls -l ~/.config/hatchabot/privacy-machines.json` shows a link, a FIFO (`p`) or a mode other than `-rw-------`; `ls -ld ~/.config ~/.config/hatchabot` shows a link or another owner; `git -C ~/.config rev-parse --show-toplevel` names a repository.
- **Cause:** the record of machine names seen before was written for an ordinary private folder (HB-2028). It was saved through a linked `~/.config/hatchabot` (and a `chmod 700` made the shared folder it led to private), or into a Git working tree, where the plaintext machine list could be committed; a FIFO at its name held a pre-push check for good; a record others could read stayed so; one of another shape (`{"machine": "<a name>"}`) was read as no machines, so a machine was lost and the scan could come out clean; and two runs at once (the hook and the daily sync) each saved what they had read, the last dropping the other's machines.
- **Fix:** upgrade the checkout, then do what the message says. A record others may read: run the `chmod 600 …` it gives. A link, a FIFO or one of another shape: move it aside (`mv ~/.config/hatchabot/privacy-machines.json{,.bad}`), run the check again, and copy back by hand any `machine` names from the old one that tailscale no longer lists. A `~/.config/hatchabot` that is a link: run the command the message gives, which makes it a folder of its own. A `~/.config` that is a link, or a home folder inside a Git working tree: the record is not saved there at all, and each run still checks every name it read; the check is not blocked by it. A `~/.config` of another account's: run the `sudo chown` it gives. A lock: it clears by itself (a run holds it for milliseconds; one whose run has ended is taken over at once, and any written more than 30 seconds ago), or `rm ~/.config/hatchabot/privacy-machines.json.lock`. `--export-digests` without `--out` now writes only into a pipe; a redirect to a file is refused (exit 2): use `--out <file>`.
- **Fixed in:** `v2.211.0` (HB-2028).
- **Code:** `scripts/privacy-check.mjs` — `openRecord`, `recordNames`, `readSeen`, `gitAbove`, `folderTrouble`, `lockRecord`, `writeSeen`, `stdoutIsPipe`, `exportDigests`

### The privacy check's --sync-ci or --export-digests (or release.sh's sync step) says "✗ privacy fingerprints: not made — ~/.config/hatchabot/privacy-ci.key cannot be made: …", "is a link, which this check does not follow", "is not a regular file" or "could not be made 0600", or "privacy-ci.key is read where it is, but a new key would not be made there"

- **Check:** `--sync-ci`, `--export-digests` or the daily sync (`journalctl --user -u hatchabot-privacy-sync`) ends with exit 3 and the first line above, and `scripts/release.sh` stops at its fingerprint sync before the tag; or a run that succeeds says the last one on stderr. `ls -l ~/.config/hatchabot/privacy-ci.key` shows a link, a FIFO (`p`), another owner, or group or other bits that stay after a run (a file system that keeps no modes; a key that is only the owner's, `-rw-------` or `-r--------`, is taken). With no key yet, `ls -ld ~/.config ~/.config/hatchabot` shows a link or another owner, or `git -C ~ rev-parse --show-toplevel` (and, when `~/.config` is there, `git -C ~/.config rev-parse --show-toplevel`) names a repository.
- **Cause:** the key for GitHub's keyed fingerprints was made with calls that follow links (HB-2034). A linked `~/.config/hatchabot`, or one inside a Git working tree (a repository at `~`, a dotfiles checkout at `~/.config`), got the key written there, where it could be committed. A link at the key's name was written or `chmod`-ed through, and a FIFO there held the run for good. The key is now made and read by the rules the record of machines has (HB-2028), with the same code; a key others may read is still made 0600 by the run, as before.
- **Fix:** upgrade the checkout, then do what the message says. A `~/.config/hatchabot` that is a link: run the command the message gives, which makes it a folder of its own and copies in what the link led to, a key there included. A `~/.config` that is a link (stow or a dotfiles manager that links the whole folder): no key is made under it, whatever `~/.config/hatchabot` is, and the message gives no command; `~/.config` itself has to be a folder, with the manager linking the files or folders inside it instead. A home folder inside a Git working tree: no key is made there; either keep the repository's `.git` out of `~` (a bare repository with `--work-tree=$HOME` leaves none there), or make `~/.config/hatchabot` (`mkdir -p -m 700 ~/.config/hatchabot`), put `.config/hatchabot/` in that repository's `.gitignore`, and set `GIT_CEILING_DIRECTORIES` to the home folder in the shell's and the timer's environment (`systemctl --user edit hatchabot-privacy-sync.service`: `Environment=GIT_CEILING_DIRECTORIES=%h`); git itself then no longer finds that repository from below `~` either. A dotfiles checkout at `~/.config` is the same, with `GIT_CEILING_DIRECTORIES` naming `~/.config`. A key already in one of these places is still used, and each run says where it is. A key that is a link: the command given puts the key it leads to in its place (a copy only its owner can read), so the key, and the secret synced from it, stay the same; one that leads nowhere: remove it, and the next run makes a new key, which `--sync-ci` sends. A key whose group and other bits cannot be taken away: keep `~/.config/hatchabot` on a file system that keeps modes. One of another account's: the `sudo chown` the message gives. A FIFO, or anything but a file: move it aside (`mv ~/.config/hatchabot/privacy-ci.key{,.bad}`), and the next run makes a new key, which `--sync-ci` sends.
- **Fixed in:** `v2.211.0` (HB-2034).
- **Code:** `scripts/privacy-check.mjs` — `ciKey`, `readyFolder`, `openRecord`, `folderTrouble`, `gitAbove`

### On a Mac the candidate gate stops at "create a web-only agent" and leaves its agent behind

- **Check:** on a host whose `bash --version` is 3.2 (a Mac's own), the candidate gate (or the `candidate-gate` live test) ends right after `▸ create a web-only agent from the CLI …` with an `unbound variable` error, prints no `cleaned up:` line, and `hatchabot list` shows a `gate-…` agent.
- **Cause:** the gate read create's output from a process substitution and waited for it by the pid in `$!`, which bash sets for one only from 4.4. Under `set -u` bash 3.2 stopped the gate there, before it had read the agent's ID, so its clean-up had nothing to delete (HB-2029).
- **Fix:** upgrade the checkout: create runs as a background job writing to a file of its own, and the clean-up reads the ID from that file however the gate ends (and ends create, when the gate is stopped during its wait). Delete an agent left by an older run with `hatchabot delete <id> --yes`.
- **Fixed in:** `v2.211.0` (HB-2029).
- **Code:** `scripts/candidate-gate.sh` — `created_id`, `cleanup`

### The candidate gate was stopped, and a `gate-…` agent stayed

- **Symptom:** the candidate gate (or the `candidate-gate` live test) was stopped with Ctrl-C, or its terminal was closed, most often at `▸ create a web-only agent from the CLI …`. It ended without a `cleaned up:` line, and later a `gate-…` agent is in the app that nobody made by hand.
- **Check:** `hatchabot list` shows an agent whose name is the one on the gate's first line (`Candidate gate — image …, agent gate-…`).
- **Cause:** the server makes an agent it was asked for whether or not `create` is still there to be told its ID, and without the ID the gate had nothing to delete and said nothing. Stopped in the instant after it started `create`, it also left `create` itself running. And its clean-up could be ended too: by a second Ctrl-C, by the closing terminal, or because `live.mjs`, which reads what it writes, had died of the same Ctrl-C.
- **Fix:** `hatchabot delete <the gate-… agent> --yes`. After upgrading, the gate ends `create` whenever it is stopped, looks for its agent by its name, which no other agent has, and deletes it, and none of those ends that part-way. When it cannot find or delete it, it says the name and the command to delete it with.
- **Fixed in:** `v2.212.0` (HB-2123).
- **Code:** `scripts/candidate-gate.sh` — `cleanup`, `created_meanwhile`

### A live test that passed on this release is still due: "its pass on vX ran on OpenClaw A, and vX ships B"

- **Symptom:** `node scripts/live.mjs due`, or a promote, lists live tests that have a pass on the release in `docs/live-test-runs.md`, with `its pass on vX ran on OpenClaw A, and vX ships B` or `its pass on vX names no OpenClaw, and vX ships B`.
- **Check:** `git show vX:docker/Dockerfile.runtime | grep 'ARG OPENCLAW_VERSION'` is the one the release ships; the row's `OpenClaw …` is the one the install's agents ran on.
- **Cause:** the release moves other installs' agents to a newer OpenClaw than the main machine's were on when the test ran, as its deploy moves no image. Before, such a pass counted, and a release could be promoted with no live test on the OpenClaw it ships.
- **Fix:** make the release's OpenClaw the install's default image (docs/releasing.md, "Trying a newer OpenClaw"), then run the tests that are due again and commit the record.
- **Fixed in:** `v2.212.0` (HB-2121).
- **Code:** `scripts/live.mjs` — `dueAndNewer`, `shippedOpenclaw`, `openclawWarning`

### `house promote` says "Local main has 1 commit(s) that have not landed. Land them." and refuses every channel
- **Check:** `git log --oneline origin/main..main` shows one commit, `Promote vX.Y.Z to …`, and an earlier `house promote` ended with exit 3 (it stopped waiting for its pull request).
- **Cause:** that commit stays on local `main` until its pull request merges. When a check of the pull request failed, or it was closed, it never does.
- **Fix:** do not run `house land`: it would open a second pull request. If the pull request can still merge, wait for that, then `git pull --rebase` and the same `house promote` again. If not, `gh pr close <it> --delete-branch`, `git fetch origin`, make sure the commit above is the only one, `git reset --keep origin/main`, and promote again.
- **Fixed in:** — (the shared command works so; this is the way on)
- **Code:** `docs/releasing.md` — `How a promotion ends, and what to do then`
