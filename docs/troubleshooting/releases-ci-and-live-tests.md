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
- **Fixed in:** — pending release (HB-1895).
- **Code:** `scripts/runner-scenarios.mjs` — `skipPhase`. `scripts/live.mjs` — `resultOf`.

### A forward promotion reports that scripts/live.mjs is missing or differs from HEAD

- **Check:** Run `git diff HEAD -- scripts/live.mjs` in the promotion checkout and check whether the file exists.
- **Cause:** The checkout is incomplete. The file may be missing, truncated or locally modified. Older promotion scripts could accept a missing or empty checker.
- **Fix:** Restore the checker from the checkout's commit and retry the promotion.
- **Fixed in:** — pending release (HB-1894).
- **Code:** `scripts/promote.sh` — `live_gate`.

### The live gate reports “Cannot check live-test history”

- **Check:** Run the Git comparison named in the error from the promotion checkout. Check that both release tags and the objects they reference can be read.
- **Cause:** A missing tree or blob, or another failed Git read, leaves the test's changes unknown. Older checkers could reuse a previous pass after a failed diff.
- **Fix:** Fetch the release tags and restore any missing objects from a complete checkout, then rerun the gate.
- **Fixed in:** — pending release (HB-1894).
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
- **Fixed in:** the release after `v2.164.1` (the failure names the token it used).
- **Code:** `scripts/privacy-check.mjs` (`secretsTokenEnv`, `syncCi`)

### The `stable` channel (and the image `:stable`) went back to an older release after a promote
- **Check:** `gh api 'repos/hatchabot/hatchabot/commits?path=channels.json' --jq '.[0:3][] | .commit.message'` shows a `Release vX.Y.Z` commit after the `Update channels` one, and `channels.json` on the public main names the older release; the Promote images run for that push says "(a rollback)".
- **Cause:** a release tagged before the promote went out after it, with its own tree and so its own older `channels.json`; promote-images.yml took the change for a rollback and moved `:stable` back.
- **Fix:** upgrade the checkout, then run `scripts/promote.sh <tag> stable` again: it sees the public repo lost the file and asks the publisher once more. Since the fix, promote.sh refuses while such a release is waiting to publish, release.sh refuses to tag a commit whose `channels.json` is behind, and promote-images.yml refuses a backwards move that is not a fast-lane commit. The publisher itself still carries the tag's `channels.json` in a release (a publish-kit bug, reported to the kit).
- **Fixed in:** `v2.164.2`
- **Code:** `scripts/promote.sh` — `pending_gate`, `fast_lane`; `scripts/release-check.sh`; `.github/workflows/promote-images.yml` — `plan`

### The pull request looks green but landing reports "no successful job"
- **Check:** Check the PR number and head SHA on each Actions run. Open the newest run of each workflow for that PR and SHA. Look for successful `test`, `ui`, `secrets` and `upgrade` jobs in CI, and `kit-checks` in its own workflow. A skipped `privacy` job is expected in the private repo.
- **Cause:** A workflow or job can be absent even when every visible check is green. A skipped or neutral result also leaves a required job without a pass.
- **Fix:** If the job is queued, let it finish. If it never started, check that the workflow is enabled for pull requests and the job's condition includes this repo. Correct the trigger or condition and land the corrected commit.
- **Fixed in:** `v2.204.0` (HB-1683).
- **Code:** `scripts/land.sh` — `checks`, `WAITING`

### Landing stops because the PR head or base changed
- **Check:** Inspect the PR's head commit, base branch and merge state. For a merged PR, fetch `origin/main` and check whether it contains the merge commit GitHub reports.
- **Cause:** A push or a change of base during landing can leave green checks for an earlier head or a merge on a different branch.
- **Fix:** Review the newer commits and run the checks for the intended PR against `main`. If GitHub reports a merge onto a different base, open the intended PR against `main`. Cleanup preserves a branch that has moved beyond the checked commit.
- **Fixed in:** `v2.204.0` (HB-1683).
- **Code:** `scripts/land.sh` — `require_main_head`, `delete_checked_branch`

### The release check stops with “Could not read origin's tags”

- **Check:** Run `git ls-remote --tags origin refs/tags/vX.Y.Z` with the intended tag and check its exit status.
- **Cause:** Git could fetch main but could not confirm whether the tag already exists. An empty response from a failed lookup used to pass the standalone check.
- **Fix:** Restore access to origin and retry the release check.
- **Fixed in:** — pending release (HB-1924).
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
- **Fixed in:** — pending release (HB-1924).
- **Code:** `.github/workflows/release.yml` (`prepare` and `publish`).

### A release published successfully but latest still points to an older version

- **Check:** Compare the public Releases list with the tags. Look for a higher tag whose **Release** workflow stopped at public CI and whose release never published.
- **Cause:** The old workflow ranked all git tags when deciding whether to mark the passing release latest and move the image alias.
- **Fix:** For a run using the corrected workflow, check the **publish** job's decision and the **latest** job. Preparation consumes the tag's artifacts before queueing. Under the shared queue the workflow compares all pages of published full releases, checks public CI once more and publishes.
- **Fixed in:** — pending release (HB-1924).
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

### `scripts/land.sh` says "Still waiting" though every check passed, and the waiting list names "unreadable"
- **Check:** `gh api repos/cksci/hatchabot-dev/commits/<sha>/status` or `gh api 'repos/cksci/hatchabot-dev/actions/runs?head_sha=<sha>'` fails with the token `land.sh` uses (403, or no network).
- **Cause:** since this fix, a failed read of the Actions runs or the commit statuses counts as a pending check. Before, `land.sh` took it as "nothing there", so a green result from the other source alone could merge the pull request. The dev repo has no branch rules, so `land.sh` is its only gate.
- **Fix:** give the token read access to Actions and Commit statuses (or wait out the GitHub outage), then run `scripts/land.sh` again. For a PR left open, verify that each expected job passed for that PR and head SHA, then use the SHA-matched merge command printed by the script.
- **Fixed in:** `v2.164.2`
- **Code:** `scripts/land.sh` — `checks`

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
- **Fixed in:** — (HB-1864, unreleased).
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
- **Fixed in:** — (HB-1759, pending release)
- **Code:** `scripts/live.mjs` — `installFolder`, `installFolderProblem`, `fromInstall`; `test/liveTests.test.ts`

### The candidate gate or autonomous regression cannot run the CLI or clean up its test agent

- **Check:** Look at the path in `HATCHABOT_CLI`. If it contains a space, run `"$HATCHABOT_CLI" --help` in the same shell. On an affected checkout the gate tries to run only the part before the space, or exits without printing its cleanup confirmation.
- **Cause:** The gate split the configured executable path into words when invoking the CLI, including during cleanup.
- **Fix:** Set `HATCHABOT_CLI` to one executable. For a command that needs arguments, point it at a wrapper that passes `"$@"` to the CLI. The corrected scripts also accept a path containing spaces.
- **Fixed in:** — (unreleased)
- **Code:** `scripts/candidate-gate.sh`, `scripts/regress-autonomous.sh` — `cleanup`

### A candidate gate reports a missing image and deletes another gate’s agent

- **Check:** Look for a cleanup confirmation after the image inspection failed, before the log reached “create a web-only agent”.
- **Cause:** Two runs in the same second chose the same name. An early exit attempted deletion by that name before creation. Looking up the name after creation could also select a replacement if the first agent had been renamed.
- **Fix:** Use the corrected gate. It reads the ID directly from the CLI’s create response before waiting for readiness. It uses that ID through cleanup. If the final delete fails, the gate exits 1 and prints the ID of the agent left behind. Use that ID to retry the delete.
- **Fixed in:** — (HB-1803, unreleased)
- **Code:** `scripts/candidate-gate.sh` — `cleanup`

### A Docker client change leaves the browser live test off the due list

- **Symptom:** a release changes how browser commands reach Docker, but the browser scenario is missing from the due list.
- **Check:** compare the release with the browser scenario’s last passing tag. A change confined to `src/providers/dockerClient.ts` should make the scenario due.
- **Cause:** the provider split moved process execution out of the file the browser scenario watched.
- **Fix:** use the updated register and run the browser scenario before promotion.
- **Fixed in:** — (HB-1666 pilot, unreleased).
- **Code:** `scripts/live.mjs` — `dueFor`, `LIVE_TESTS`; `test/liveTests.test.ts`

### A checkout-based live test passed on a promotion tag and is still due

- **Check:** Compare the release in the ledger row with the release under test. Older runners could record a `channels-…` tag, which the gate cannot count.
- **Cause:** The runner accepted any tag at the checkout and could also infer a release from the package version between tags.
- **Fix:** From dev main, fetch the release tags, run the due checks and commit the ledger there. Source checks use a clean temporary worktree for the deployed release, or the release named with `--tag`. A clean install records the release it installed. If that differs from the target, the target stays due until it passes. An upgrade check with no older tags prints `SKIP`.
- **Fixed in:** — (HB-1896, unreleased)
- **Code:** `scripts/live.mjs` — `inReleaseWorktree`, `readRuns`

### Core-features passed or skipped search with a different provider from the fleet

- **Check:** Compare the active provider and key status in the machine’s web search settings with the provider in the C1 output. A fleet that has switched to DuckDuckGo after exhausting Brave quota still shows a Brave key.
- **Cause:** C1 used the agent’s generated setting to decide which gateway reply to accept.
- **Fix:** Run core-features with a machine-owner token. C1 requires automatic Brave (unset provider and a container key) or explicit DuckDuckGo. It retries if the fleet changes selection during provisioning or C1. The candidate gate also checks the gateway reply against the fleet.
- **Fixed in:** — (HB-1910, unreleased)
- **Code:** `scripts/core-scenarios.mjs` — `coreWebScenarios`, `scripts/core-live-helpers.mjs` — `expectedSearchProvider`

### The candidate gate reports a failed doctor command or no valid findings report

- **Check:** Read the doctor step in the candidate gate output. It names the lint or post-upgrade command that failed or returned unreadable output.
- **Cause:** Older gates treated a command failure, invalid JSON (including NUL-padded output) or a missing findings list as a clean check.
- **Fix:** Run the named doctor command with its JSON option inside the candidate agent. Resolve any reported findings or restore a working doctor command that returns a findings array, then rerun the gate.
- **Fixed in:** — (HB-1878, unreleased)
- **Code:** `scripts/candidate-gate.sh` — `doctor_findings`

### A release changes service startup or an installed unit but clean-install is still marked current

- **Check:** Compare the target release with the last passing clean install. A change confined to the service entry point, account store, runtime pin reader, account bootstrap, an installed systemd unit or the CLI launcher should make all three Linux install tests due.
- **Cause:** The register followed installer shell scripts but omitted files the installer deploys and the service runs.
- **Fix:** Use the corrected register to check what is due, then run and record the listed install tests for the target release.
- **Fixed in:** — (HB-1682, unreleased)
- **Code:** `scripts/live.mjs` — `dueFor`, `LIVE_TESTS`; `test/liveTests.test.ts`

### A household agent disappears after a live scenario fails before creating its test agent

- **Check:** Compare the missing agent's name with the name prefix in the scenario's cleanup log. A failed preflight followed by a deletion identifies the older cleanup behavior.
- **Cause:** Older scenario scripts treated a shared name prefix as proof that an agent belonged to the test.
- **Fix:** Use the updated live harness. It records agent IDs before waiting for provisioning, follows transfer operation receipts, and deletes only IDs created by the run. To recover a deleted agent, restore its saved backup.
- **Fixed in:** — updated live harness (HB-1919, pending integration).
- **Code:** `scripts/live-lib.mjs` — `createAgent`, `cleanupAgents`; `scripts/transfer-scenarios.mjs` — `largeRoundTrip`

### Transfer refuses the large payload before writing it

- **Check:** The transfer preflight reports insufficient space or identifies a disk it could not measure. The default 200 MiB payload requires room for four simultaneous copies and a 1 GiB reserve.
- **Cause:** The server stage, downloaded file, import helper's scratch archive and restored volume can share one disk. The agent count limit measures slots only.
- **Fix:** Run at the local systemd listener with a running local agent on a standard Docker volume. Free space on the Docker, server staging and download filesystems or reduce the requested size to its reported limit. A framed transfer requires more than 192 MiB.
- **Fixed in:** — updated live harness (HB-0066, pending integration).
- **Code:** `scripts/transfer-space.mjs` — `checkTransferSpace`; `scripts/transfer-scenarios.mjs` — `largeRoundTrip`
