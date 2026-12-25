# Troubleshooting: Keys and web search

Covers: API keys, and agents' web search: Brave, DuckDuckGo and Gemini.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Keys and web search

### "DuckDuckGo turns this machine away" or "Agents have no working web search" (was: DuckDuckGo "answered with no results")
- **Check:** Settings → AI → Fleet search key → **Test search** shows the line. From the machine, `curl -s -o /dev/null -w '%{http_code}\n' -A 'Mozilla/5.0 (Hatchabot)' 'https://html.duckduckgo.com/html/?q=weather%20forecast'` prints `202`, and the page it sends asks you to "complete the following challenge". The manager's web search says the same instead of "No results."
- **Cause:** DuckDuckGo answers some machines' addresses with a challenge page meant for a person, not search results. Hatchabot does not pose as a browser to get past it, because that would be working around DuckDuckGo's own block. So this machine has no free search, and agents with no working Brave key cannot search. Before `v2.174.0` the page said only that DuckDuckGo "answered with no results", and the manager said "No results."
- **Fix:** paste a Brave Search API key under Settings → AI → Fleet search key, with quota left. If one is set and has run out or been refused, the message says so: replace it, or wait for its quota. If it works but **Use** says "DuckDuckGo only", choose "Brave, and DuckDuckGo when it runs out". While DuckDuckGo turns the machine away (or does not answer with results), agents stay on a Brave key that is nearly out, and move off it only once it has run out or is refused; the page warns that there is then nothing to fall back on. Being turned away is said once, and again only after DuckDuckGo has worked at two checks running. The block can lift later: **Test search** checks again.
- **Fixed in:** `v2.174.0` (the plain message; the block is DuckDuckGo's)
- **Code:** `src/orchestrator/settings/webSearch.ts` — `probeDuckDuckGo`, `createSearchWatch`; `src/domain/searchAdvice.ts` — `duckDuckGoTurnedAway`, `DDG_TURNED_AWAY`, `braveAdvice`; `src/ops/opsWeb.ts` — `makeOpsWeb`; `web/app/keys.js` — `renderSearchHealth`

### An agent's Test web search says "The search failed for a reason this test does not recognise", while Settings says DuckDuckGo turns this machine away
- **Symptom:** an agent on DuckDuckGo cannot search, and its **Test web search** (Advanced tab) gave no reason, or a reason that did not mention DuckDuckGo's challenge page, or said DuckDuckGo "refused this agent's key", while Settings → AI → Fleet search key said "DuckDuckGo turns this machine away".
- **Check:** Settings → AI → Fleet search key → **Test search** says DuckDuckGo turns this machine away, and the agent's test names DuckDuckGo (the fleet is on it, or the agent has no Brave key). On an upgraded install the agent's test says the same line, or says DuckDuckGo refused the search (HTTP 403) or gave no reason, with "Hatchabot's own check of DuckDuckGo from this machine, at … UTC, found: …" after it when that check is recent.
- **Cause:** the agent's test reads OpenClaw's output, and knew only quota, key, no-provider and network failures. OpenClaw's DuckDuckGo plugin (`@openclaw/duckduckgo-plugin` 2026.9.8, the one the pinned OpenClaw loads; 2026.6.11's built-in client says the same) says "DuckDuckGo returned a bot-detection challenge." for a challenge page, or "DuckDuckGo search error (<status>): <the page>" for any other status, and a 403 read as a refused key, though DuckDuckGo takes none. OpenClaw 2026.9.8's running gateway does not pass the provider's words on at all: it answers "Search failed", so the test cannot tell from the agent alone. A provider's own failure that `openclaw infer web search --json` gives as a string was not read either.
- **Fix:** upgrade. The test judges DuckDuckGo's failure only from OpenClaw's diagnostic as a whole, and only when the provider OpenClaw names is DuckDuckGo or none: a page a search found, or another provider quoting those words, never says the machine was turned away. A quoted page is a challenge only when it is DuckDuckGo's challenge form with no result in it; any other status is said as DuckDuckGo refusing the search (4xx) or failing (5xx), never as a key. When the reason is missing or a status, Hatchabot's own last check of DuckDuckGo is said after it, if that check found the machine turned away, was made within its interval (6 hours), and the agent runs on this machine (not on a runner, whose connection can differ). The fix for the block itself is the entry above: a working Brave key.
- **Fixed in:** `v2.211.0` (HB-0506).
- **Code:** `src/orchestrator/settings/webSearch.ts` — `readAgentSearchTest`, `readGatewaySearchTest`, `duckDuckGoFailure`; `src/domain/searchAdvice.ts` — `duckDuckGoDiagnostic`, `DDG_TURNED_AWAY`; `src/orchestrator/settings/fleetSearch.ts` — `createFleetSearch`, `ownCheckFor`

### "The Brave key has 0 queries left", though the key works and Brave's dashboard shows nothing wrong
- **Check:** Settings → AI → Fleet search key says this and the fleet is on DuckDuckGo, and the Brave key is on a metered (credit) plan, so its monthly limit is reported as 0.
- **Cause:** before v2.172.2, Brave's "0 = no monthly cap" was read as an empty key. Hatchabot moved agents to DuckDuckGo and kept them there, since every check got the same answer. If DuckDuckGo turns this machine's address away too, agents have no working search.
- **Fix:** upgrade, then press **Test search** to move the fleet back to Brave at once. Otherwise it goes back at the next check, within a day. There is no way to force Brave on an older version.
- **Fixed in:** `v2.172.2`
- **Code:** `src/orchestrator/settings/webSearch.ts` — `probeBrave`

### Brave searches this month shows fewer searches, or a different cost, than Brave's dashboard
- **Check:** Settings → AI → Fleet search key → **Brave searches this month**, against Brave's dashboard for the same days. The panel's month is the UTC calendar month, or, on a plan with a monthly cap, the month that ends at the reset Brave gave the last check.
- **Cause:** the panel counts what Hatchabot sees: each agent's searches as its transcripts record them (read about once an hour, so the last hour may be missing), the Hatchabot agent's own and Hatchabot's checks. It cannot see searches made with the same key outside Hatchabot, and an agent stopped since its last read adds its searches only once it runs again. The cost is an estimate from the price set under **Price**, less the monthly credit; Brave bills by its own account and month.
- **Fix:** nothing is wrong when the gap is searches made elsewhere or the last hour. Set **Price** to your plan's numbers. A key used outside Hatchabot is better replaced by one of its own, so the quota and the panel agree.
- **Fixed in:** `v2.176.0` (the panel is new)
- **Code:** `src/orchestrator/settings/searchUsage.ts` — `searchUsageReport`, `searchPeriod`, `readSearchPrice`; `src/orchestrator/usage/usage.ts` — `USAGE_READER_SCRIPT`; `src/orchestrator/usage/sourceUsage.ts` — `sampleAgentUsage`; `web/app/keys.js` — `searchUsageHTML`

### An agent says Brave's quota is used up, or web search does not work
- **Check:** Settings → AI → Fleet search key → **Test search** says what Brave and DuckDuckGo answer from this machine, and which is in use. An agent's **Test web search** (Advanced tab) runs a real search in it and names who answered.
- **Cause:** OpenClaw falls back only to providers that hold a key, so never to DuckDuckGo, and it auto-detects only those too, so an agent with no key had no search unless one was named. An empty Brave key failed every agent's search until someone changed it.
- **Fix:** upgrade. Agents now move to DuckDuckGo with no rebuild when the fleet key runs out, and back when its quota returns; Hatchabot messages you. It checks every 6 hours, hourly near the limit, so **Test search** moves them at once if you see this first. An agent with a search key of its own (such as `BRAVE_API_KEY` in its Environment) is not moved: replace that key or remove it and rebuild. A fleet key you replace reaches agents at their next rebuild, and they use DuckDuckGo until then, even if the old key still works; Settings says how many. An agent with no key gets DuckDuckGo at its next rebuild, or within minutes while it runs. A provider other than DuckDuckGo set by hand in `tools.web.search.provider` is left alone. If both fail from this machine, DuckDuckGo may be turning its address away for now.
- **Fixed in:** `v2.172.0`
- **Code:** `src/orchestrator/settings/webSearch.ts` — `createSearchWatch`, `probeBrave`; `src/openclaw/applySearch.ts` — `applySearchScript`; `src/openclaw/configWriter.ts` — `buildConfigCommands`; `src/ops/opsWeb.ts` — `makeOpsWeb`

### The manager's web search shows titles and links but no descriptions
- **Check:** no Brave key is set, so `web_search` uses DuckDuckGo, and every result's third line is empty.
- **Cause:** the DuckDuckGo parser's lazy match ended right after each link, so the optional snippet never matched.
- **Fix:** upgrade, or add a Brave Search key.
- **Fixed in:** `v2.164.2`
- **Code:** `src/ops/opsWeb.ts` — `makeOpsWeb`

### Removing the shared Gemini or search key says it couldn't
- **Symptom:** "Couldn't remove the shared Gemini key (…). It is still set: try again." or "Couldn't remove the fleet search key (…). It is still set: try again." Before v2.191.0, Remove looked done and the key came back as set after a reload.
- **Check:** the log has `media.key_not_removed` or `search.key_not_removed`; the secret store is read-only, locked, or its disk is full.
- **Cause:** the secret store refused the delete.
- **Fix:** make the secret store writable, then Remove again.
- **Fixed in:** `v2.191.0` (HB-0918).
- **Code:** `src/orchestrator/settings/fleetKeys.ts` — `remove`; `src/api/machine/machineSettingsRoutes.ts`

### A new agent's web search fails, or goes through Gemini or DuckDuckGo, though a Brave key is set
- **Symptom:** an agent made in the last weeks cannot search, or says its search provider refused (often Gemini with HTTP 402), while older agents search with Brave on the same key. Its tile may say "its web search is failing".
- **Check:** its settings → Advanced → **Test web search**. From `v2.197.0` the test asks the agent's running gateway and says "This agent has a Brave key, but its running gateway is not searching with Brave". On the machine, `docker exec <its container> ls /home/node/.openclaw/npm/projects/` shows no `openclaw-brave-plugin-*` folder, while `docker exec <its container> printenv BRAVE_API_KEY` is set (do not print the value anywhere you share).
- **Cause:** Hatchabot moved an existing Brave plugin to the image's version but never installed one on a volume that had none; on OpenClaw 2026.9 nothing else installs it (the setup step runs with no network and without the agent's environment, and the gateway installs nothing). So only agents made before the fleet moved to 2026.9 had it, and a newer one searched through whatever other provider OpenClaw picked (HB-1597).
- **Fix:** upgrade, then **Rebuild** the agent: its setup installs the Brave plugin from the image's own cache when the agent has a Brave key (the fleet's or its own). Before upgrading, on an idle agent: `openclaw plugins install @openclaw/brave-plugin@<version> --force --accept-capabilities --acknowledge-install-policy-warning --pin` inside its container, with the version from `/opt/hatchabot/plugins/brave/node_modules/@openclaw/brave-plugin/package.json` there; it can take minutes, so do not time it out and run it again. A restart alone does not install a missing plugin. Do not set `tools.web.search.provider` to brave by hand: Hatchabot then leaves that agent's provider alone, fallback included.
- **Fixed in:** `v2.197.0` (HB-1597).
- **Code:** `src/openclaw/configWriter.ts` — `buildConfigCommands`; `src/orchestrator/settings/fleetKeys.ts` — `SEARCH_KEY_REF`; `test/configWriter.test.ts`

### Rebuild fails with "The Brave search plugin (…) could not be installed from this image's cache"
- **Symptom:** an agent with a Brave key fails its Rebuild or its first setup with that sentence.
- **Check:** the same Rebuild of another agent on that image; `docker run --rm --network none <image> ls /opt/hatchabot/npm-cache /opt/hatchabot/plugins/brave` shows whether the image carries the package and its cache.
- **Cause:** the setup installs the Brave plugin from the image, offline; the install did not leave the image's version on the agent's volume (a damaged or partial image, a full disk).
- **Fix:** Rebuild once more; if it fails the same way, build the runtime image again (Settings → Advanced → Runtime images), or free disk space. To get the agent up meanwhile, remove its own `BRAVE_API_KEY` or the fleet search key: without a key it is built without the plugin and searches with DuckDuckGo.
- **Fixed in:** not a defect: said since `v2.197.0` (HB-1597), where the failure was swallowed and the search failed later.
- **Code:** `src/openclaw/configWriter.ts` — `buildConfigCommands`; `src/providers/localDockerProvider.ts` — `seedFailure`

### "Test web search" says it works, but the agent cannot search in a conversation
- **Symptom:** the test under an agent's Advanced tab answers "Search works", and the agent's own searches in chat still fail or use another provider.
- **Check:** the version: before `v2.197.0` the test started a new `openclaw` process, which loads the plugins on the volume now; the running gateway keeps the ones it started with. Restart the agent and try a search in chat.
- **Cause:** a plugin installed after the gateway started (by a repair, or by OpenClaw's doctor) is seen by a new process and not by the gateway (HB-1598).
- **Fix:** restart or Rebuild the agent. From `v2.197.0` the test asks the running gateway's own `web_search`, reads the tool's result (a provider's refusal comes inside an HTTP 200), and says when an agent with a Brave key is searching through another provider.
- **Fixed in:** `v2.197.0` (HB-1598).
- **Code:** `src/orchestrator/settings/webSearch.ts` — `GATEWAY_SEARCH_SCRIPT`, `readGatewaySearchTest`, `readAgentSearchTest`; `src/orchestrator/settings/fleetSearch.ts` — `agentTest`

### An agent's tile says "its web search is failing"
- **Symptom:** an agent is under Alerts with "its web search is failing: N of its last M searches failed in the last day", or Settings → AI → the search panel says searches failed this period.
- **Check:** its settings → Advanced → **Test web search**, which says which provider refused and why (quota, key, no provider, its gateway not answering). The counts come from the agent's own conversations, read about once an hour; no search is spent on them.
- **Cause:** whatever the test says: most often a missing Brave plugin (above), a key that ran out or was revoked, or a provider that cannot be reached from that machine.
- **Fix:** as the test says; a Rebuild puts the agent's search provider back as Hatchabot sets it. The alert goes when its searches work again (a day without more failures than successes), or cleared, until the next day.
- **Fixed in:** not a defect: said since `v2.197.0` (HB-1599).
- **Code:** `src/orchestrator/settings/searchUsage.ts` — `searchTroubleOf`; `src/orchestrator/usage/usage.ts` — `USAGE_READER_SCRIPT`; `web/app/operations.js` — `agentAttention`

### Testing an agent's own search key spends a fleet Brave query after a refusal
- **Symptom:** Test web search on an agent with its own key also triggers a fleet search check; a refusal from another provider can do the same.
- **Check:** compare the provider named by the agent's failed test with the key ownership applied at its last build. A saved key change awaiting rebuild does not change the key already in the container.
- **Cause:** every quota or key refusal nudged the fleet Brave check, even when the fleet key was not involved (HB-1394).
- **Fix:** upgrade to the fix. Only a named Brave refusal using the fleet key requests a fleet recheck. Rebuild after changing an agent's key to apply the new ownership.
- **Fixed in:** `v2.200.0`.
- **Code:** `src/orchestrator/settings/fleetSearch.ts` — `agentTest`; `test/machineSettingsService.test.ts`

### Release errors or Brave checks keep unused response bodies open
- **Symptom:** repeated release-mirror errors or search checks retain HTTP connection resources until transport cleanup.
- **Check:** reproduce with a controlled streaming error response from a mirror, or a streamed Brave probe response; verify that its body is cancelled before the request finishes or retries.
- **Cause:** release responses other than HTTP 200 and header-only Brave probes were returned without consuming or cancelling their bodies (HB-1158, HB-1613).
- **Fix:** upgrade to the fix. Unused bodies are cancelled, including Brave's first HTTP 429 before retry. The original status is kept even if cancellation fails.
- **Fixed in:** `v2.200.0`.
- **Code:** `src/providers/releaseManifest.ts` — `defaultFetchText`; `src/orchestrator/settings/webSearch.ts` — `probeBrave`; `test/releaseManifestInstall.test.ts`; `test/webSearch.test.ts`

### “Brave search isn't loaded” or another feature is missing from a running agent

- **Symptom:** Alerts names the agent's search, memory, browser, chat app or command. Open its Overview to see the piece and its **Rebuild** button.
- **Check:** run **Check all**. The check runs as the agent’s own user (the image’s node user). The Setup log shows when the difference appeared or cleared. For search, Advanced → **Test web search** can separately confirm which provider answers an actual query.
- **Cause:** the gateway reported settings or plugins different from those this agent needs, a chat app was disconnected or routed elsewhere, or an added command could not be found on its PATH. After a fleet key rotation, an agent still holding the earlier key stays on DuckDuckGo until Rebuild. The search watcher preserves manual provider settings.
- **Fix:** press **Rebuild** beside the alert. For a chat connection that stays down, check its bot in Chat apps. For a command installed through chat, check the agent's install instructions and rebuild hook. Hatchabot clears the alert when a read confirms the difference is gone.
- **When an alert looks wrong:** an earlier finding stays visible until the gateway can answer again. An unreadable plugin list, config reply, route list or tool directory gives no new finding. A complete plugin list can establish that Brave is missing. Reinstalling it clears the installation alert as soon as the package is listed. A gateway-reported load error has a separate alert. OpenClaw 2026.9.8 omits search providers from its loaded list even when searches work, so activation stays unknown and an earlier load error can remain visible. Competing keys leave the automatic provider unknown. A partial tool inventory also keeps prior tool findings. This check spends no query. Memory compares the configured provider for this agent. It does not probe embedding readiness.
- **Fixed in:** `v2.205.0` (HB-1602).
- **Code:** `src/orchestrator/health/capabilities.ts` — `checkCapabilities`; `src/openclaw/capabilityProbe.cjs` — `observe`; `web/app/operations.js` — `agentAttention`.

### An older agent uses DuckDuckGo despite its Brave key

- **Check:** Check the agent’s search findings after Start. A saved Brave key requires the package even when the container predates the key. If the gateway reports Brave loaded, selecting DuckDuckGo alone produces no Brave load finding.
- **Cause:** Older containers had no applied-key record, so the capability check skipped search.
- **Fix:** Upgrade and start the agent, then rebuild it if the Brave package is missing.
- **Fixed in:** — (unreleased).
- **Code:** `src/orchestrator/health/capabilities.ts` (`capabilitySettings`), `src/orchestrator/lifecycle/afterStart.ts`.

### A Brave installation warning persists while DuckDuckGo is selected
- **Check:** The gateway reports Brave loaded or the plugin list contains Brave, but the agent still says Brave search isn't installed.
- **Cause:** The installation check depended on the plugin list even when gateway health had confirmed the plugin was loaded.
- **Fix:** Upgrade and let the agent's capability check run again.
- **Fixed in:** — unreleased (HB-1606).
- **Code:** `src/openclaw/capabilityProbe.cjs`, `src/orchestrator/health/capabilities.ts`.
