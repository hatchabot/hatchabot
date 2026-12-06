# Architecture map: Curated skills per agent

Part of the architecture map: [docs/architecture-map.md](../architecture-map.md) says how to read it and lists every section's file.

## Curated skills per agent

The library saves instruction choices; normal provisioning applies them.
Legacy agents keep the Google Workspace seed without changing their manual
OpenClaw switches until their owner saves a selection. Rebuilds preserve edited
files; explicit previewed updates and rollback manage their versions.

- `src/openclaw/skills.ts` — `CURATED_SKILLS`, `CuratedSkillSelectionSchema`, `selectedCuratedSkills`, `SKILL_TOOL_GUIDANCE`: the reviewed catalog, fixed IDs, validation, legacy default and shared Code Mode guidance.
- `src/store/store.ts` — `setAgentCuratedSkills`, `setAgentCuratedSkillsApplied`: desired selection and the selection configured by the last successful provider build.
- `src/openclaw/workspace.ts` — `buildWorkspaceSeed`, `installConventionsSection`: selected files, created only when absent by the provider; common tool guidance in the existing managed install section so customized skill files stay intact.
- `src/openclaw/configWriter.ts` — `buildConfigCommands`: enable/disable leaves for catalog IDs only, preserving unrelated skills and entry credentials.
- `src/orchestrator/provisioning/runtimeSpec.ts` — `buildRuntimeSpec`, `recordApplied`: render the selection and record what the provider applied.
- `src/orchestrator/skills/skills.ts` — `createSkills`, `Skills`, `skillsView`, `skillsEditable`, `save`: the skills service (HB-0808), built once in `registerRoutes` and on the route context as `ctx.skills`; catalog and saved choices, lifecycle refusals and the next-start rebuild obligation. `src/api/data/skillRoutes.ts` — `registerSkillRoutes`, `'/v1/agents/:id/skills'`, `SaveSkills`: its routes (owner only, never the manager), registered where they stood in `registerRoutes`.
- `src/orchestrator/skills/skillsStatus.ts` — `readSkillsStatus`: bounded, read-only inventory for the agent's slug; fixed status/reason counts and separate Google-account presence, browser-enabled and image-provider checks, with no raw runtime details.
- `src/orchestrator/skills/imageGenerationStatus.ts` — `IMAGE_AVAILABILITY_SCRIPT`, `imageAvailabilityShell`: a bounded, list-only call to the running gateway inside its container; only present/missing/unchecked leaves it, never credentials or provider identities. Configuration with generate mode is presence, not proof of billing or a generated image (HB-1618). `test/imageGenerationStatus.test.ts` executes the script with a fake local gateway.
- `src/api/data/skillRoutes.ts` — `'/v1/agents/:id/skills/status'`; `src/orchestrator/skills/skills.ts` — `status`, `skillStatusReads`: explicit owner-only inspection, coalesced identical in-flight reads, and session/ownership/lifecycle/context checks after waiting.
- `src/orchestrator/transfer/template.ts` — `exportTemplate`, `importTemplate`: reviewed selections in templates and clones, without custom skill files.
- `src/orchestrator/transfer/transfer.ts` — `exportAgent`, `importAgent`: selections in full transfers.
- `src/orchestrator/transfer/moveHost.ts` — `MoveParams`; `src/store/store.ts` — `restoreAgentApplied`: a failed host move restores the source runtime's applied selection.
- `src/orchestrator/backups/backupFiles.ts` — `restoreAgentFromBackup`, `resumeBackupRestore`, `recoverBackupRestore`: replacement volumes have unknown applied selection until current configuration succeeds; a safety-copy rollback restores the earlier selection.
- `web/app/channels.js` — `v2SkillsOpen`, `v2SkillsSave`, `v2SkillsCurrent`, `v2SkillsCheck`, `v2SkillsClearAvailability`, `v2SkillsSetup`: the Advanced library, saved/applied states, on-demand runtime inspection, setup links and delayed-response guards.
- `test/skillsRoutes.test.ts`, `test/curatedSkills.test.ts`: access, lifecycle, catalog and selection regression coverage.
- `test/skillsStatus.test.ts`, `test/skillsStatusRoutes.test.ts`: strict runtime projection, bounded checks and permission/context changes during reads.
- `scripts/skills-contract.ts` — `loadPinnedContract`, `PINNED_CONTRACT_FILES`: scripted execution against hash-verified pinned Code Mode modules, in an isolated fixture environment; not model-choice or full-workspace-discovery evidence.
- `scripts/skills-scenarios.mjs` — `runSkillsScenarios`: live acceptance on one disposable web-only agent; selection, custom-file preservation and a plain-language Code Mode fixture request, with bounded cleanup. Registered in `scripts/live.mjs` as `skills`.
- `test/skillsScenarios.test.ts`: injected acceptance boundaries and sandboxed helper checks, including failure evidence, deadlines and cleanup identity.
- `src/orchestrator/skills/skillFiles.ts` — `readSkillFile`, `mutateSkillFile`, `skillFileScript`: instruction previews, version/hash checks, guarded file writes and five-copy rollback history on the agent volume.
- `src/orchestrator/skills/skillTrials.ts` — `describeSkillTrial`, `runSkillTrial`, `skillTrialScript`: bounded practice runs with installed instructions, local fixtures and observed-read evidence; before its folder goes, the script finds what the run spent (HB-0933): `stateSpent` reads its own folder's transcript, where 2026.9.8 (the one version it runs on) keeps it and the usage sampler never looks (`spentFrom` `state`), else the usage the run reported (`reported`); `spentOf` checks it. `PRACTICE_OPENCLAW` is that version; refused on another, `practiceReleaseWords` names both (HB-1253). `scripts/practice-check.ts` is the candidate gate's practice turn (`scripts/candidate-gate.sh`, HB-1418): `skillTrialScript` with the candidate's release let in (its `check`), then the run's `spentFrom` and `spentIds` and the agent's own usage (`USAGE_READER_SCRIPT` with `--ids`: the event ids of the calls it counts) before and after, to say whether `PRACTICE_OPENCLAW` may move to it (by hand, in a release): none of the run's calls among the agent's own, and no rise there.
- `src/api/data/skillRoutes.ts` — `'/v1/agents/:id/skills/:skill/file'`, `'/v1/agents/:id/skills/:skill/try'`, `SkillFileAction`, `PracticeSkill`; `src/orchestrator/skills/skills.ts` — `readFile`, `changeFile`, `practice`, `skillFileContext`, `skillTrialNext`: owner/session/context fences, file serialization in the agent's core-files turn (`withCoreFilesTurn`) and practice cooldown (ended by the service's `stop()`).
- `src/store/store.ts` — `touchAgentSkills`: invalidates displayed readings after file changes.
- `web/app/channels.js` — `v2SkillOpen`, `v2SkillChange`, `v2SkillTry`, `v2SkillDiff`: instruction comparison, explicit replacement/rollback and opt-in practice results.
- `test/skillFiles.test.ts`, `test/skillFileRoutes.test.ts`, `test/skillTrials.test.ts`, `test/skillVersionSeed.test.ts`: file isolation, rollback, API authorization, practice boundaries and seed-version tracking.
