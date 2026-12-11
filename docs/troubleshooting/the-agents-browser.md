# Troubleshooting: The agent's browser

Covers: the browser an agent uses, the Sign in to a site panel, and Keep its logins.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## The agent's browser

### Browser sign-in text loses emoji or the end of a long paste
- **Check:** send text containing an emoji at a 4,000-unit boundary, type a supplementary Unicode character directly, or paste more than 4,000 units with the browser picture focused.
- **Cause:** text chunks could split a surrogate pair, direct typing assumed one UTF-16 unit per character, and clipboard input was sliced to its first chunk.
- **Fix:** preserve complete code points and send every bounded piece in order for both the text box and clipboard.
- **Fixed in:** `v2.188.1`
- **Code:** `web/app/channels.js` — `bpText`, `bpTypeSend`

### The browser sign-in address box refuses a hostname with a port
- **Check:** entering example.org:8443/sign-in is rejected while its explicit HTTPS form is accepted.
- **Cause:** the address parser mistook a hostname followed by a port for a URL scheme.
- **Fix:** recognize hostname-and-port addresses before checking schemes, then apply the normal HTTPS default and address validation.
- **Fixed in:** `v2.188.1`
- **Code:** `src/orchestrator/console/browserPanel.ts` — `panelAddress`

### Rapid scrolling makes browser sign-in input fail on a slow connection
- **Check:** queue several scroll events while an earlier browser input request is pending. Each transmitted scroll must remain within the server's allowed delta range, and text behind it must still be accepted.
- **Cause:** merging consecutive scroll events could exceed the per-operation limit, causing rejection of the whole batch.
- **Fix:** merge only while both deltas remain within the limit; otherwise retain another scroll operation in order.
- **Fixed in:** `v2.188.1`
- **Code:** `web/app/channels.js` — `bpSend`, `bpFlush`

### A large browser text entry fails although every piece is within its character limit
- **Check:** send a large Unicode or heavily escaped text entry through the browser panel while input is queued. A transmitted JSON request exceeds the server's one-MiB byte limit despite containing at most 200 valid operations.
- **Cause:** the client bounded the operation count but not the encoded request size.
- **Fix:** split queued requests by encoded JSON bytes as well as operation count, preserving every text piece and its order.
- **Fixed in:** `v2.188.1`
- **Code:** `web/app/channels.js` — `bpFlush`

### Closing browser sign-in leaves its relay waiting indefinitely for DevTools
- **Check:** the DevTools create-tab request, WebSocket handshake or tab-close request stops answering. Closing the panel must still terminate the relay within its bounded cleanup deadline.
- **Cause:** shutdown listeners and deadlines were installed after asynchronous startup or cleanup completed, so a stalled request could prevent cleanup indefinitely.
- **Fix:** register shutdown before startup, bound and abort startup requests and handshakes, and arm the process-exit deadline before tab cleanup. Synthetic tests execute the generated relay program with stalled DevTools fixtures.
- **Fixed in:** `v2.188.1`
- **Code:** `src/providers/browserPanelRelay.ts` — `PANEL_RELAY_SOURCE`

### `hatchabot browser <agent> on` said "rebuilding now", but the agent got no browser
- **Check:** `hatchabot browser <agent>` says "on, not running yet" long after; the agent was already rebuilding (or busy with another change) when the command ran, was archived, failed or still being made, or it already had the setting asked for.
- **Cause:** the command printed "rebuilding now" whatever the server answered. The server rebuilds only a built agent that is running or stopped; otherwise it saves the switch for the agent's next build, and when a rebuild was already under way it said so, but the CLI dropped that message.
- **Fix:** upgrade; the CLI prints the server's message, or "saved. No rebuild was started", when no rebuild of its own was started, and "nothing to change" when the agent already had that setting. On an older version, rebuild the agent once the other rebuild ends (or once it is running again): `hatchabot rebuild <agent> --wait`.
- **Fixed in:** `v2.171.0`
- **Code:** `src/cli.ts` — `browserPending`; `src/orchestrator/lifecycle/agentEdits.ts` — `browser.rebuild_pending`

### An agent's browser opens no site: "strict browser SSRF policy requires an IP-literal URL"
- **Check:** in the agent, `openclaw config get browser` shows an `ssrfPolicy` block; `openclaw browser open https://…` answers "Navigation blocked: strict browser SSRF policy requires an IP-literal URL because browser DNS rebinding protections are unavailable for hostname-based navigation".
- **Cause:** `browser.ssrfPolicy` was set by hand (in the console, or with `openclaw config set`). With it written at all, even as `dangerouslyAllowPrivateNetwork: false`, OpenClaw 2026.9.8 refuses every address that is a name. Hatchabot never writes it: left unset, OpenClaw already refuses private addresses (the LAN, this machine, the browser's own control port).
- **Fix:** in the agent, `openclaw config unset browser.ssrfPolicy`, then restart the agent.
- **Fixed in:** not a Hatchabot bug; documented with `v2.180.0`
- **Code:** `src/openclaw/configWriter.ts` — `browser.evaluateEnabled` (the comment beside it)

### An agent says it cannot run a script in a page: "act:evaluate is disabled by config (browser.evaluateEnabled=false)"
- **Check:** the agent has its browser on and was rebuilt on `v2.180.0` or later; the gateway log or the agent's answer carries that line.
- **Cause:** on purpose since `v2.180.0`. OpenClaw's default let the model run any JavaScript in a page, including what the page itself told it to run. The agent still reads pages, clicks, types and fills in forms.
- **Fix:** none needed; ask the agent to do the step by clicking and typing. To allow scripts for one agent anyway: in it, `openclaw config set browser.evaluateEnabled true` and restart it; the next rebuild switches it off again.
- **Fixed in:** `v2.180.0` (the setting)
- **Code:** `src/openclaw/configWriter.ts` — `browser.evaluateEnabled`

### An agent's browser keeps disappearing, or a test install removed it
- **Check:** another Hatchabot (a second install, or a smoke test with its own `HATCHABOT_PREFIX`) uses the same Docker, and the Setup log shows "its browser removed".
- **Cause:** each install's sweep listed every browser on the daemon and removed those it didn't know.
- **Fix:** upgrade both installs; the sweep starts the browser again within a minute.
- **Fixed in:** `v2.153.0`
- **Code:** `src/providers/localDockerProvider.ts` — `listBrowsers`

### "Sign in to a site" says it opens only over an encrypted connection
- **Check:** the app is open at an `http://` address of the machine on your network (its LAN address and port 8080), not its `https://` address, `localhost` on the machine itself, or its tailnet address.
- **Cause:** on purpose: what you type in the panel is a password, and over plain http it would cross your network unencrypted. A device talking to the machine's tailnet address directly is encrypted by the tailnet and allowed; so is a proxy that says the request came over https (`X-Forwarded-Proto: https`).
- **Fix:** open Hatchabot at its https address (the setup guide's "Turn on HTTPS" step gives it one on your tailnet), or on the machine itself, and open the panel there.
- **Fixed in:** `v2.184.0` (the panel, and this rule)
- **Code:** `src/orchestrator/console/browserPanel.ts` — `panelTransportOk`; `src/api/console/browserRoutes.ts` — `'/v1/agents/:id/browser/panel'`

### "Sign in to a site" says its browser is not running yet, or the panel closes saying the browser closed
- **Check:** `hatchabot browser "<agent>"` says whether its browser runs; the agent's timeline shows `browser.panel_closed` with why.
- **Cause:** the browser starts within a minute of the agent, and goes with it: a restart, a sleep, a rebuild or a stop ends the panel and every sign-in in it (the profile lives in memory). Switching **Keep its logins** on or off, or **Forget logins**, starts the browser again too ("Its browser started again, to keep or forget its logins").
- **Fix:** wait a minute after the agent starts, then open the panel again and sign in again. To keep sign-ins past a restart, switch on **Keep its logins** (docs/browser.md).
- **Fixed in:** `v2.184.0` (the panel)
- **Code:** `src/orchestrator/console/browserPanel.ts` — `BrowserPanels`; `src/providers/browserPanelRelay.ts` — `channelFromChild`; `src/providers/localDockerProvider.ts` — `openBrowserPanel`

### A site turns away the agent's browser in the sign-in panel, or asks for a passkey
- **Check:** the page in the panel says the browser is not supported or not secure, or offers only a passkey or security key.
- **Cause:** the agent's browser is a headless Chromium and tells every site so (`HeadlessChrome`); some sign-in providers refuse it. It has no authenticator, so passkeys and security keys cannot work.
- **Fix:** choose another way to sign in that the site offers (a password and a code), or give the agent an account of its own on that site that it can use with a password. Hatchabot does not disguise the browser.
- **Fixed in:** not a Hatchabot bug; documented with `v2.184.0`
- **Code:** `src/orchestrator/console/browser.ts` — `browserImage` (the image, `docker/Dockerfile.browser`)

### Its browser does not start after Keep its logins went on: "Could not ready the place its browser keeps its logins"
- **Check:** the timeline has `browser.start_failed` with `browser logins prep failed`, `browser logins unlock failed`, `browser logins volume` or `is not a browser profile of this install`.
- **Cause:** a kept profile is a Docker volume of its own. A new one is made the browser's user's by a short-lived container that may change owners and nothing else; then, before each start, another removes the lock a browser removed without closing leaves. A Docker that refuses the capability (some rootless or hosted setups), a full disk, or a volume of the same name that is not labelled as this agent's profile stops the browser rather than start it on a profile it cannot use.
- **Fix:** fix what the error names (disk space; on a rootless Docker, check that `docker run --rm --cap-add CHOWN --user 0:0 alpine chown 1001 /tmp` works). For a name clash, look at the volume (`docker volume inspect <name>`) and remove it if it is not Hatchabot's. Or switch Keep its logins off: the browser then starts with its profile in memory, as before.
- **Fixed in:** —
- **Code:** `src/providers/localDockerProvider.ts` — `ensureBrowser`; `src/providers/browserContainer.ts` — `BROWSER_PROFILE_PREP`, `BROWSER_PROFILE_UNLOCK`, `browserLoginsVolume`

### "its browser did not start" every minute for every agent
- **Check:** the Setup log repeats "browser image build failed".
- **Cause:** every sweep tried the build again for every agent, and slow builds overlapped.
- **Fix:** upgrade (one sweep per machine, with back-off), then fix what the build error names, such as disk space or network.
- **Fixed in:** `v2.153.0`
- **Code:** `src/orchestrator/console/browser.ts` — `browserSweep`

### An agent's browser does not start: "browser fence failed"
- **Check:** the Setup log says "its browser did not start" with `browser fence failed:` and an iptables error, such as `can't initialize iptables table` or `Permission denied`.
- **Cause:** since v2.182.0, before an agent's browser starts, Hatchabot sets a firewall rule that keeps the browser off private addresses (your LAN, this machine, the tailnet), in the network the browser shares with its agent. The updated startup does this inside the browser container itself, temporarily using `NET_ADMIN` plus the capabilities needed to drop privileges. It then verifies user/group 1001, empty capability sets and no-new-privileges before starting Chromium. Where that can't be done (a kernel without nftables or connection tracking, or a Docker that refuses the capability), the browser is not started rather than started without the rule. A page could otherwise send it to a private address on its own, after the agent has finished with the page (HB-0679).
- **Fix:** on that machine, `docker run --rm --cap-add NET_ADMIN --user 0:0 --entrypoint iptables <the hatchabot-browser image> -S` should list rules, not an error; fix what the error names (load the kernel's `nf_tables` and `nf_conntrack` modules, or allow the capability). Until then, switch the browser off for agents on that machine. Hatchabot tries again after a minute, then after twice as long each time, up to an hour.
- **Fixed in:** —
- **Code:** `src/providers/browserContainer.ts` — `BROWSER_FENCE_SCRIPT`; `src/orchestrator/console/browser.ts` — `browserSweep`; `src/providers/localDockerProvider.ts` — `ensureBrowser`

### An older agent's browser never starts: "its browser did not start: agent container … is not running" while the agent runs
- **Check:** the name in that line is a bare id (no `hatchabot-` or `agentclaw-` in front), and `docker ps --format '{{.Names}}'` shows the agent's container as `agentclaw-` and that id's first 12 characters.
- **Cause:** the browser sweep took the ref's text as the container's name. Agents from before slug names have their container under the old naming rule, so the sweep looked for a container that does not exist.
- **Fix:** upgrade; the sweep and the browser's status ask the machine's provider for the container's name.
- **Fixed in:** `v2.171.0`
- **Code:** `src/orchestrator/console/browser.ts` — `containerOf`, `browserSweep`; `src/providers/localDockerProvider.ts` — `containerName`

### A changed `HATCHABOT_BROWSER_MEMORY` does not reach an agent's running browser
- **Check:** `docker inspect -f '{{.HostConfig.Memory}}' <agent container>-browser` still shows the old limit in bytes after the setting changed and Hatchabot restarted.
- **Cause:** the sweep kept a running browser while it shared the agent's network and image, without looking at its memory limit.
- **Fix:** upgrade; within a minute the sweep replaces a browser whose limit is not the one set (its in-memory profile starts again, as after an agent restart). On older versions, restart the agent.
- **Fixed in:** `v2.171.0`
- **Code:** `src/providers/localDockerProvider.ts` — `ensureBrowser`, `dockerMemoryBytes`

### The site sign-in panel stays visible behind the login screen or remains busy after closing
- **Check:** let the Hatchabot session expire while the site sign-in panel is open, or press Escape while the panel is still opening. A screenshot or unsent text stays visible, or a late response opens a hidden stream.
- **Cause:** panel cleanup depended on receiving its server id; session changes and the dialog's native close did not consistently invalidate and clear it.
- **Fix:** use a build with this fix. Closing or ending the session clears the picture and unsent text, stops the stream, and releases a panel whose opening response arrives late. Each new panel starts with typing hidden. Best-effort panel cleanup stays silent, so a delayed authentication refusal cannot reopen sign-in or a second-factor prompt.
- **Fixed in:** `v2.185.1` (HB-0697).
- **Code:** `web/app/channels.js` — `bpClose`, `bpClearView`, `bpOpen`; `web/app/signin.js` — `pageSessionEnded`

### An agent's Browser row lists the previous agent's sites
- **Check:** quickly move between agents while the first agent's browser status request is slow; the second agent's Advanced tab shows the first one's sites.
- **Cause:** a late response used the current page's sites element together with an earlier agent's status.
- **Fix:** use a build with this fix. A browser status response is discarded when its original status element is no longer on the page.
- **Fixed in:** `v2.185.1` (HB-0698).
- **Code:** `web/app/channels.js` — `v2LoadBrowser`

### The agent's browser can reach a local service through Docker's resolver address
- **Check:** in an isolated test, a page reaches a wildcard local listener through the Docker resolver alias on a non-DNS port even though ordinary loopback access is refused.
- **Cause:** the browser fence exempted every port on the resolver address. The browser shares the agent's network namespace, so that address also reached wildcard services there.
- **Fix:** use a build with this fix. The exception permits only original TCP/UDP DNS requests, including Docker's translated resolver ports, and the fence also refuses the IPv6 unspecified address. The sweep replaces browsers with an older fence automatically, closing kept profiles gracefully first.
- **Fixed in:** `v2.185.1` (HB-0679 resolver-alias follow-up).
- **Code:** `src/providers/browserContainer.ts` — `BROWSER_FENCE_SCRIPT`, `BROWSER_FENCE_VERSION`, `BROWSER_FENCED_V6`; `src/providers/localDockerProvider.ts` — `ensureBrowser`

### A site sign-in panel keeps showing pictures after sign-out or an ownership change
- **Check:** an already-open panel's screenshot stream continues after signing out, revoking sessions, transferring the agent or replacing its browser. A slow panel-open request may also finish after its original access has changed.
- **Cause:** authorization was checked only when the HTTP request began, and the panel-open handler reused the agent snapshot from before a runner lookup.
- **Fix:** use a build with this fix. The panel requires a signed-in browser session and checks that session, public access and the current agent/browser before further frames or input. Mutations and periodic checks close obsolete panels, and opening rechecks after waiting for the runner.
- **Fixed in:** `v2.185.1` (HB-0700).
- **Code:** `src/orchestrator/console/signInPanels.ts` — `panelSessionValid`, `panelAccessValid`, `revalidatePanels`, `signedOut`; `src/api/console/browserRoutes.ts` — `openPanel`

### A sign-in panel opens while Hatchabot is shutting down

- **Symptom:** a panel request already in progress returns a new panel after shutdown has closed the other panels. Its relay can survive in an embedding process.
- **Check:** in an isolated host, hold an admitted open request before its handler, start shutdown, then release the request. The fixed service answers 503 and opens zero relays.
- **Cause:** cleanup revoked opens already known to the panel service. The held request reached the panel service after cleanup.
- **Fix:** restart the affected browser to end its relay. A build containing the fix refuses new panel opens as soon as shutdown stops the panel service.
- **Fixed in:** — unreleased (HB-1651).
- **Code:** `src/orchestrator/console/signInPanels.ts` — `pendingPanelOpen`; `src/api/console/browserRoutes.ts` — `registerBrowserRoutes`; `test/browserPanel.test.ts`.

### Browser replacement continues after Docker refuses to remove the old browser
- **Check:** A changed browser image, profile or memory limit needs replacement, but Docker refuses removal.
- **Cause:** The provider ignored removal failures, and treated an unreadable browser inspection as absence, then continued into profile unlock and replacement setup.
- **Fix:** Require a trustworthy inspection and successful removal or confirmed absence before proceeding; report uncertainty and leave the old profile alone.
- **Fixed in:** `v2.186.0` (HB-0723); live voice/browser acceptance remains required where applicable.
- **Code:** `src/providers/localDockerProvider.ts`

### An agent restart separates Chromium from its network fence
- **Check:** The agent restarts between the separate firewall setup and Chromium container starts.
- **Cause:** The two Docker commands could join different network namespaces even though they used the same agent container name.
- **Fix:** Set the fence inside the browser startup namespace, then drop to user/group 1001 with no capabilities and no new privileges before Chromium. Verify the drop and readiness marker; disable root healthchecks and use explicit unprivileged diagnostics.
- **Fixed in:** `v2.186.0` (HB-0724); live voice/browser acceptance remains required where applicable.
- **Code:** `src/orchestrator/console/browser.ts`; `src/providers/localDockerProvider.ts`; `docker/Dockerfile.browser`

### Keep its logins asks or changes an agent after leaving its screen
- **Check:** Start changing Keep its logins while the list of people who can steer the browser is slow, then leave or switch agents.
- **Cause:** The delayed read prompted and wrote using an obsolete view; overlapping submissions were also possible.
- **Fix:** Check the originating view before confirmation and mutation, and disable overlapping changes while one is pending.
- **Fixed in:** `v2.186.0` (HB-0730); live voice/browser acceptance remains required where applicable.
- **Code:** `web/index.html`

### Browser metadata returns old private sites after an ownership change
- **Check:** Open browser details while a slow runner listing or profile-size read waits, then transfer the agent or replace its browser/profile.
- **Cause:** The metadata route returned its original agent snapshot without another ownership or runtime check.
- **Fix:** Discard obsolete metadata, return no old site history after access loss, and read current site history when the browser context is unchanged.
- **Fixed in:** `v2.186.0` (HB-0736); live voice/browser acceptance remains required where applicable.
- **Code:** `src/api/routes.ts`

### A delayed browser sweep starts obsolete settings or removes a current login profile
- **Check:** Change browser settings, kept profile or runtime while a runner image/start/profile listing is delayed.
- **Cause:** The sweep used an earlier agent/profile snapshot through slow provider operations and cleanup.
- **Fix:** Re-read current agent and host context around waits, cancel obsolete starts, and judge every kept profile against current state immediately before removal.
- **Fixed in:** `v2.186.0` (HB-0725); live browser acceptance remains required where applicable.
- **Code:** `src/orchestrator/console/browser.ts`; `src/providers/localDockerProvider.ts`

### A browser mounts or removes a profile it does not own
- **Check:** A same-named Docker volume has another install/agent's labels, or inspecting the profile fails.
- **Cause:** Profile setup treated inspection failures as missing and trusted too few ownership fields; deletion trusted the name shape.
- **Fix:** Fail closed on unreadable inspection, validate ownership labels and expected names, re-inspect after creation, and verify ownership before deletion.
- **Fixed in:** `v2.186.0` (HB-0726); live browser acceptance remains required where applicable.
- **Code:** `src/providers/localDockerProvider.ts`

### With Keep its logins on, the browser never keeps a sign-in
- **Symptom:** with Keep its logins on, the browser forgets every sign-in, or Chromium can't use its profile, on every start.
- **Check:** `docker run --rm -v <the agent's browser-logins volume>:/p alpine ls -lna /p` shows owner 0 and no `Default/Preferences`.
- **Cause:** the very first start stopped between making the volume and preparing it, and later starts never prepared it.
- **Fix:** upgrade (the next start prepares it); before that, Forget its logins.
- **Fixed in:** `v2.191.0` (HB-0975).
- **Code:** `src/providers/localDockerProvider.ts` — `#loginsVolume`; `src/providers/browserContainer.ts` — `BROWSER_PROFILE_UNLOCK`

### An agent's browser waits for another machine's browser build
- **Symptom:** an agent's browser (or applying its browser logins) takes long or is reported deferred while another runner builds its browser image.
- **Check:** another machine listed before it is mid-sweep.
- **Cause:** the targeted sweep walked every machine in order and waited on each one's lock.
- **Fix:** upgrade.
- **Fixed in:** `v2.191.0` (HB-0949).
- **Code:** `src/orchestrator/console/browser.ts` — `browserSweep`

### Browsers on later machines are not started or cleaned up after a sweep fails
- **Symptom:** browser containers on some runners remain missing or unused containers linger, while the service reports a browser sweep failure.
- **Check:** look for "browser sweep failed" in the service log and a provider lookup or store-read failure on an earlier machine. A controlled failing-provider test can confirm that later machines are still swept.
- **Cause:** a failure outside the individual browser calls aborted the entire pass (HB-1474).
- **Fix:** upgrade to the fix. Each machine is attempted, failures are reported together, and the failed machine is retried on the next pass. On an older version, resolve the failing machine's connection or store error first.
- **Fixed in:** `v2.200.0`.
- **Code:** `src/orchestrator/console/browser.ts` — `browserSweep`; `test/browser.test.ts`
