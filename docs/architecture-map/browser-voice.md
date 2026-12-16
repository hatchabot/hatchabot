# Architecture map: Browser voice

Part of the architecture map: [docs/architecture-map.md](../architecture-map.md) says how to read it and lists every section's file.

## Browser voice

The owner's Advanced → Voice card verifies the running agent's Talk owner and
catalog, provides explicit setup, and opens its console for advanced settings
or a microphone trial. Configuration readiness does not prove a successful audio call. The
setup guide and manual audio acceptance checks are in docs/voice.md.

- `src/orchestrator/voice/voice.ts` — `readVoiceStatus`, `configureVoice`, `VoiceSetupError`, `VoiceStatus`: bounded configuration/catalog reads, revision-guarded Talk owner patches, verification of uncertain writes, strict readiness parsing and fixed provider labels; no raw credentials or runtime errors are exposed.
- `src/orchestrator/voice/agentVoice.ts` — `createAgentVoice`, `AgentVoice`, `status`, `setup`, `voiceWaiting`, `voiceContext`: the voice service (HB-0808), built once in `registerRoutes` and on the route context as `ctx.voice` (no state); lifecycle exclusion and session/ownership/runtime/source revalidation around each setup call. `src/api/console/voiceRoutes.ts` — `registerVoiceRoutes`, `'/v1/agents/:id/voice'`, `VoiceSetup`: owner-only GET readiness and POST setup.
- `web/app/channels.js` — `v2LoadVoice`, `v2SetupVoice`, `v2VoiceKeySettings`, `v2VoiceOpen`, `v2VoiceForget`, `voiceBrowserNote`; `web/app/console.js` — `openGateway`: the Voice card, setup and missing-key path, stale-response guards, browser prerequisites and explicit console destinations.
- `web/app/console.js` — `consoleMoveTab`, `renderConsoleTabs`, `consoleSaveTabs`: the console's tabs put in another order, by a drag (the `dragstart`, `dragover` and `drop` listeners on `consoleTabBar`; `consoleDragId` holds a redraw while one is in hand) or Alt+← / Alt+→ on a tab, kept with the open tabs (`hb-console-tabs`). Click-through: `scripts/ui/page-dialogs-and-sharing.js` — `consoleTabsMove`.
- `web/app/console.js` — `consoleResizeInit`, `consoleResizeRestore`, `consoleApplySize`, `renderConsoleChannels`: the console's drag handles (`.cgrip`), its remembered size (`hb-console-size`, applied through `--cw`/`--ch` on a computer only) and the icon-only chat-app links in its bar.
- `web/app/console.js` — `consoleStopTalk`: retires active or starting Talk before a cached console is hidden; unloads that frame if retirement fails. `src/api/console/controlUiRebase.ts` — `__hatchabotStopTalk`: the pinned runtime controller hook, which never toggles an idle conversation into recording.
- `src/orchestrator/voice/voiceNetwork.ts` — `voiceNetworkReady`, `grantVoiceNetwork`, `voiceNetworkHosts`: explicit manager voice-provider grants with fixed destinations and context binding; they take `VoiceNetworkStore` and `VoiceGrantStore` (the manager, its machine and sources, the grant), not the whole Store. `src/api/ops/mgmtChat.ts` — `opsAllowedHosts`: applies valid grants to the manager proxy. `src/store/store.ts` — `getVoiceNetworkGrant`, `setVoiceNetworkGrant`, `scrubAgentResidue`: private owner-scoped grant storage and cleanup.
- `src/openclaw/compatibility.ts` — `supportsTalkAgentDefault`. `src/openclaw/configWriter.ts` — `buildConfigCommands`: compatible runtimes receive an absent Talk owner without replacing authored choices. `src/domain/rebuildPolicy.ts` — `SETUP_CHANGES`: optional setup generation.
- `test/voice.test.ts`, `test/voiceRoutes.test.ts`, `test/voiceNetwork.test.ts`: catalog parsing, error redaction, ownership and delayed-read regression tests.
- `scripts/ui/pages-chat-skills-console.js` — `voiceCardReadiness`, `voiceConsoleDestinations`; `scripts/ui/settings.js` — `mediaKeySavedIsNotVoiceReadiness`: Voice card, console navigation and shared Gemini key wording scenarios.
- `scripts/live.mjs` — `LIVE_TESTS`: console smoke-test triggers. Real audio acceptance is described separately in docs/voice.md.
