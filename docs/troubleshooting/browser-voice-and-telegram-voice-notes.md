# Troubleshooting: Browser voice and Telegram voice notes

Covers: talking to an agent by voice in the browser, and Telegram voice notes.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Browser voice and Telegram voice notes

### Talk remains unconfigured across agents, or checks the wrong internal agent
- **Check:** Advanced → Voice says Talk is not linked to the agent, or OpenClaw's Talk settings have no Talk Agent or name an older internal agent. Check whether Google/OpenAI voice credentials actually exist; an Anthropic text subscription alone does not provide them.
- **Cause:** the earlier Voice card only checked readiness and linked to settings. It neither assigned the Talk owner nor explained missing credentials separately. A volume with an older internal main agent could make the catalog ambiguous or select that agent's credentials.
- **Fix:** press Set up Talk. It binds the agent shown on the card with revision protection and preserves provider, model, voice and transport choices. If credentials are missing, use Voice key settings; rebuild existing agents after saving a shared Gemini key, then recheck. Compatible new/rebuilt agents receive an absent Talk owner by default. No setup action starts audio or proves a working call.
- **Fixed in:** `v2.189.0` (HB-0797).
- **Code:** `src/orchestrator/voice/voice.ts` — `configureVoice`, `readVoiceStatus`; `src/openclaw/configWriter.ts` — `buildConfigCommands`; `web/app/channels.js` — `v2SetupVoice`, `v2VoiceKeySettings`; `docs/voice.md`

### The manager has voice credentials but its voice provider cannot connect
- **Check:** the manager's voice provider differs from its text provider, or OpenAI browser OAuth needs its ChatGPT broker; its proxy refuses that destination. The updated Voice card requests network permission instead of calling this ready.
- **Cause:** the manager's network allowed its text provider and attached chat apps only. Credential readiness did not account for voice-provider endpoints.
- **Fix:** Set up Talk explicitly authorizes the detected Google or OpenAI provider's fixed voice destinations. No caller-supplied hostname is accepted. The grant is tied to owner, runtime, machine and source; recheck and set up again after those change. Other voice providers require their own supported network integration. Test a real call after setup.
- **Fixed in:** `v2.189.0` (HB-0798).
- **Code:** `src/orchestrator/voice/voiceNetwork.ts` — `voiceNetworkReady`, `grantVoiceNetwork`, `voiceNetworkHosts`; `src/api/ops/mgmtChat.ts` — `opsAllowedHosts`; `src/store/store.ts` — `getVoiceNetworkGrant`, `setVoiceNetworkGrant`

### A voice readiness result belongs to an earlier configuration or account
- **Check:** Talk settings, runtime, ownership or sign-in change during a delayed readiness check or setup request. An older result must not make the current card ready or authorize a different manager's network access.
- **Cause:** the earlier catalog read did not verify a stable, applied Talk-owner configuration or watch the initiating browser session throughout the request.
- **Fix:** reads verify the agent binding and configuration revision; setup uses guarded writes, lifecycle exclusion and session checks around every awaited operation. Obsolete results are discarded. A pending reload remains unavailable until it can be checked again.
- **Fixed in:** `v2.189.0` (HB-0799).
- **Code:** `src/orchestrator/voice/voice.ts` — `readVoiceStatus`, `configureVoice`; `src/orchestrator/voice/agentVoice.ts` — `voiceContext`, `voiceWaiting`; `web/app/channels.js` — `v2LoadVoice`, `v2SetupVoice`

### A saved Gemini key says voice is ready, but an agent cannot transcribe a voice note
- **Check:** inspect Settings → Connections → Voice & media, then check whether the affected agent was rebuilt after the key was saved or removed. Check whether its Google AI source supplies its own key. A saved shared key alone is not a transcription test.
- **Cause:** the shared key is injected when a runtime is built; existing containers retain their previous environment. A Google AI source's own key takes precedence. Earlier UI copy treated storage as proof of working voice.
- **Fix:** rebuild the affected agent after changing the shared key, then try a short Telegram voice note. Check provider access and quota if transcription still fails. Browser Talk is configured separately under the agent's Advanced → Voice card; saving the shared key does not test that path.
- **Fixed in:** `v2.186.0` (HB-0715); existing agents still require Rebuild.
- **Code:** `web/app/keys.js` — `saveMediaKey`; `web/app/images.js` — `loadRuntimeCaps`; `src/orchestrator/settings/fleetKeys.ts` — `MEDIA_KEY_REF`; `src/orchestrator/provisioning/runtimeSpec.ts` — `buildRuntimeSpec`

### Browser Talk is configured, but no microphone input or spoken reply works
- **Check:** open the agent's Advanced → Voice card as its owner and Recheck. Distinguish Configured from unavailable, unsupported, busy or not running. Use HTTPS or localhost, check microphone permission and input device, then explicitly start the microphone through Try voice. Follow the short real-device checks in docs/voice.md.
- **Cause:** configuration readiness is a read-only runtime check, not a completed provider call. Browser permissions, network access, provider quota and audio output can still fail. An unavailable runtime is not proof of missing credentials, and guests do not receive Talk permission.
- **Fix:** start the agent or wait for its operation, then recheck. Set up Talk binds the intended agent; Voice settings opens its OpenClaw provider controls. Resolve missing credentials or manager network permission, recheck and try the microphone from its conversation. Use a supported runtime if Talk is unsupported. End the call before changing agents; closing a console tab releases its frame. A provider may answer directly, so the same agent session does not guarantee every spoken answer goes through the text model.
- **Fixed in:** `v2.186.0` for owner setup and readiness controls (HB-0716); real microphone, provider and playback acceptance is still required.
- **Code:** `src/orchestrator/voice/voice.ts` — `readVoiceStatus`; `src/api/console/voiceRoutes.ts` — `'/v1/agents/:id/voice'`; `web/app/channels.js` — `v2LoadVoice`, `v2VoiceOpen`, `voiceBrowserNote`; `web/app/console.js` — `openGateway`; `web/app/signin.js` — `pageSessionEnded`; `docs/voice.md`


### OpenAI browser Talk fails its audio handshake through the embedded console
- **Check:** browser developer tools show a failed POST to the root path /plugins/openai/realtime/calls after starting a brokered OpenAI voice session. The request should stay under the selected agent's console proxy. This case concerns brokered OpenAI offers, not direct provider connections.
- **Cause:** OpenClaw 2026.9.8 resolves its brokered SDP offer against the gateway origin, dropping Hatchabot's per-agent console prefix. A cached document can also retain the pre-fix console page if the proxy forwards gateway validators for rewritten HTML.
- **Fix:** use the updated console and reopen its tab. A small owner-console script rewrites only that same-origin POST to the current agent's authenticated proxy, preserving its reservation header, SDP body and cancellation signal. Rewritten documents do not reuse gateway validators. Guests remain unable to use this owner-only path; external provider URLs are unchanged. Complete the manual audio checks in docs/voice.md before treating a real call as verified.
- **Fixed in:** `v2.186.0` (HB-0717).
- **Code:** `src/api/console/controlUiRebase.ts` — `TALK_PROXY_SCRIPT`, `withTalkProxy`; `src/api/console/consoleRoutes.ts` — `'/v1/agents/:id/ui/*'`; `test/controlUiRebase.test.ts`; `test/consoleGuests.test.ts`

### Talk keeps recording or playing after switching console tabs
- **Check:** Start or begin starting a voice call, then switch to a different agent's console.
- **Cause:** Cached console frames stayed loaded while their voice controls became hidden.
- **Fix:** Retire active or starting Talk through the pinned runtime controller before hiding the frame. Unload that frame if retirement is unavailable or fails; retain ordinary text-chat tabs.
- **Fixed in:** `v2.186.0` (HB-0731); live voice/browser acceptance remains required where applicable.
- **Code:** `web/index.html`; `src/api/console/controlUiRebase.ts`

### Talk asks for network permission again after choosing the manager's source as the default
- **Symptom:** Talk says "The manager's voice provider needs network permission…" after its AI source was chosen as the default for new agents, or for the helper calls.
- **Check:** the manager's source is now marked as the default, or for helper calls.
- **Cause:** the grant was bound to those flags too, so changing them ended it.
- **Fix:** upgrade, or press Set up Talk again.
- **Fixed in:** `v2.191.0` (HB-1105).
- **Code:** `src/orchestrator/voice/voiceNetwork.ts` — `sourceContext`

### Opening Voice fails while the agent is reserved
- **Check:** the agent is already changing and the Voice status request reports a server error reading operations. A reserved agent should report busy immediately.
- **Cause:** Voice queried the operations table before checking the agent’s reservation.
- **Fix:** wait for the change to finish and reopen Voice. Upgrade to the release containing HB-1663 to restore the busy response during a reservation.
- **Fixed in:** — (pending release, S13 review).
- **Code:** `src/orchestrator/voice/agentVoice.ts` — `voiceWaiting`; `src/orchestrator/coordination/agentWork.ts` — `agentWorkRefusal`
