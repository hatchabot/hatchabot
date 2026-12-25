# Architecture map: OpenClaw compatibility

Part of the architecture map. [The index](../architecture-map.md) lists every section.

## OpenClaw compatibility

- `src/openclaw/compatibility.ts` — `configKeys`, `channelMediaLimitKey` supply the OpenClaw paths for cron trigger permission, command owners, the agent time zone and each channel's media limit.
- `src/openclaw/releaseLabel.mjs` — `parseRelease`, `buildRelease`, `recordedRelease`, `isPublishedRelease`, `atLeast`, `memoryKeyPrefix`, `needsSharedEmbedder` read release labels for both the app and dependency-free Node build tools. `versionBehind` orders known releases for setup, upgrade and peer moves, including prereleases and numbered builds. `PRACTICE_OPENCLAW`, `isPracticeRelease` and `practiceVersionOutput` describe the Practice pin and the version printed by its CLI.
- `src/openclaw/compatibility.ts` — `moveCrossesDown` checks the memory migration for host moves, archive imports and peer preflight. `cliImageRelease` identifies CLI image tags. `supportsModelPolicy`, `supportsConsoleIdentity`, `supportsConversationDelivery`, `supportsTalkAgentDefault`, `omitsToolsFromPrompt` and `capsUserMd` (USER.md's own 4,000-character cap) apply the release precision each capability requires.
- `src/openclaw/modelCompatibility.ts` — `SUBSCRIPTION_MIN_OPENCLAW`, `openclawAtLeast`, `subscriptionModelProblem` and `checkModelImage` judge a model on the release of the image it will use.
- `src/orchestrator/machines/buildInputs.ts` — `imageVersionForMove` takes the release from the selected image’s label or its recorded build inputs for host moves, archive imports and peer preflight. `runningVersionForMove` resolves the source release from the container’s immutable image ID.
- `test/fixtures/openclawReleases.ts` — `releaseLabels` supplies the candidate route, builder, candidate gate, seed and move tests. `test/openclawCompatibility.test.ts` — `fixtures` records the capability boundaries.
- `test/helpers/openclawBoundary.ts` — `knowsOpenClaw`, `executableCopies` detect config paths and release decisions for the file ceiling and the executable-copy check in `test/openclawBoundary.test.ts`.
