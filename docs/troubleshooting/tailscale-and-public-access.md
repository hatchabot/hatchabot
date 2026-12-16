# Troubleshooting: Tailscale and public access

Covers: reaching Hatchabot from elsewhere: Tailscale, the public address, the links and QR codes that name an address, and sign-in limits there.

Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.

## Tailscale and public access

### The console live test reports no script policy on the LAN or tailnet app page
- **Symptom:** the console live test's C0 check fails with "no policy header", while the console opens and carries messages.
- **Check:** inspect the app page's Content-Security-Policy response header at the address used by the test. Before the fix, the public-access listener sent it but the main listener, including LAN and tailnet requests, did not.
- **Cause:** the response hook returned before setting the app's script policy on non-public requests (HB-1585).
- **Fix:** install the fix, then rerun the console live test. The app policy now applies on every listener, while pages with their own policy and the proxied OpenClaw console keep their policies. Public transport headers stay public-only.
- **Fixed in:** `v2.195.0` (HB-1585).
- **Code:** `src/api/publicAccess.ts` — `registerPublicAccess`, `publicCsp`; `test/appCsp.test.ts`; `scripts/console-scenarios.mjs`

### At the public address the page loads but stays blank or half-drawn, and the browser's console says "Refused to execute inline script"
- **Check:** at the private address the same page works. In the browser's console (F12) at the public address, a line "Refused to execute inline script because it violates the following Content Security Policy directive: "script-src 'self'…"" names what was refused. `curl -sI <public address>/ | grep -i content-security-policy` shows the policy Hatchabot sent.
- **Cause:** at the public address the page's policy runs no inline script (since v2.191.0, HB-0812): the app's own code is all in files. Something between the browser and Hatchabot that adds an inline script to the page (a proxy's or CDN's script rewriting, such as a "rocket loader", an injected banner, analytics or e-mail obfuscation) is refused, and a rewriting that wraps the page's own script tags stops the app from starting. Where the refused script is the app's own, the release is missing a file (see "The page shows, but nothing on it works").
- **Fix:** turn that rewriting or injection off for the Hatchabot address; the page needs nothing between it and the browser. A browser extension that writes scripts into pages is refused the same way, and is harmless to the app.
- **Fixed in:** —
- **Code:** `src/api/publicAccess.ts` — `publicCsp`; `src/api/machine/pageRoutes.ts` — `versionMarkup`; `scripts/check-web.mjs` — `checkHandlers`

### The https address the setup guide gave does not open
- **Check:** `curl <the https address>/healthz`; Tailscale admin console → DNS → HTTPS certificates.
- **Cause:** HTTPS certificates were never enabled for the tailnet, a certificate is still being issued, or the Mac App Store build of Tailscale is in use.
- **Fix:** enable HTTPS certificates in the Tailscale admin console, wait a minute, run **Turn on HTTPS** again. Newer releases check the address answers before saying so.
- **Fixed in:** `v2.26.0`
- **Code:** `src/ops/tailnet.ts` — `healthz`, `tailnetInfo`

### Invite links and the install QR code point at `localhost`
- **Check:** `hatchabot doctor` prints "HATCHABOT_PUBLIC_URL not set — invite links and OAuth redirects use localhost".
- **Cause:** no public address is set and none could be found on a tailnet.
- **Fix:** set `HATCHABOT_PUBLIC_URL` to the address others use (with Tailscale: the machine's https tailnet address), or the setup guide's **Use this address for links**, then restart.
- **Fixed in:** `v2.27.0`
- **Code:** `src/doctor.ts` — `HATCHABOT_PUBLIC_URL`

### `hatchabot doctor`: "Tailscale Funnel publishes the PRIVATE port to the internet"
- **Check:** `tailscale funnel status`.
- **Cause:** someone ran `tailscale funnel` on the app's own port, putting it on the internet with none of the public safeguards.
- **Fix:** `tailscale funnel reset`; for a public address use `hatchabot reach on`, which serves a separate, guarded listener.
- **Fixed in:** —
- **Code:** `src/doctor.ts` — `funnel reset`

### `hatchabot doctor`: "Public access is ON …, but N safeguards are off: the public address answers 503"
- **Check:** the doctor lists each safeguard with ✓/✗ under that line.
- **Cause:** public access refuses to serve until every safeguard holds (second factor for admins, automatic upgrades, invited-only, and the rest).
- **Fix:** fix each ✗ line as it says, or `hatchabot reach off`.
- **Fixed in:** —
- **Code:** `src/doctor.ts` — `publicAccessLines`; `src/api/safeguards.ts` — `evaluateSafeguards`

### At the public address, one visitor's wrong passwords lock everyone out ("Too many failed attempts")
- **Check:** the service log has `public.no_client_address` (from `v2.169.0`): public requests are arriving without `X-Forwarded-For`.
- **Cause:** the public address counts sign-in failures and requests per visitor, by the address in `X-Forwarded-For`, which Tailscale Funnel sets. Something else in front of the public port (another proxy, or a connection straight to it) does not send it, so every visitor is the one visitor "unknown".
- **Fix:** serve the public address through `hatchabot reach on` (Tailscale Funnel) only, or make the proxy in front set `X-Forwarded-For`; wait out the 15-minute lockout.
- **Fixed in:** `v2.169.0` (the log line; the counting is unchanged)
- **Code:** `src/api/trust.ts` — `publicClientAddress`; `src/api/publicAccess.ts` — `public.no_client_address`, `overCeiling`

### At the public address, Download / Import / Share a copy / Upload fails with "second factor required"
- **Check:** the page is opened at the public address, and the toast or upload note says "second factor required" (an HTTP 401 with `secondFactor: "step-up"`).
- **Cause:** these file transfers used plain `fetch()`, which skipped the second-factor prompt that every other action shows.
- **Fix:** upgrade. Until then, do these from the private address, or do any other sensitive action first (it asks for the factor, which then counts for 10 minutes).
- **Fixed in:** `v2.153.0`
- **Code:** `web/app/signin.js` — `sfFetch`, `sfLink`

### At the public address, "Your account has no second factor, so its password cannot be changed at this address"
- **Check:** the page is opened at the public address, the account signs in with a password and has no second factor (Settings → You → Second factor says "You have none"), and Settings → You shows these words where the password form was.
- **Cause:** deliberate since `v2.174.0`. Before it, whoever held only a member's password could change it from the internet, and the real person was locked out until the owner sent a reset link. The new password gave no more access, but the lockout was real.
- **Fix:** change the password at the private address (at home), or ask whoever runs this Hatchabot for a reset link, which works at either address. Adding a second factor at the private address lets you change it at the public one too.
- **Fixed in:** `v2.174.0`
- **Code:** `src/api/publicRoutes.ts` — `PASSWORD_NEEDS_FACTOR`; `src/api/publicAccess.ts` — `noFactor`; `src/api/signIn/secondFactor.ts` — `passwordRefused`; `web/app/signin.js` — `loadSecondFactor`

### `hatchabot reach on --invited-only` fails with "unknown option --invited-only"
- **Check:** the command stops before asking anything, with that error.
- **Cause:** the help text documented the flag, but the CLI's list of known flags left it out.
- **Fix:** upgrade. Until then, turn on "only invited people" in the app (Settings → You → Reach it from anywhere), then run `hatchabot reach on`.
- **Fixed in:** `v2.160.0` (#84)
- **Code:** `src/cli.ts` — `parseArgs`

### Turning on public access failed, and `tailscale funnel status` still lists an entry
- **Check:** `tailscale funnel status` lists this Hatchabot's port, while Settings → You → Reach it from anywhere says Off. Nothing answers there: Hatchabot's listener is closed.
- **Cause:** turning on took itself back, but Tailscale refused to remove its entry. The server's warning and the command to remove it were dropped by the page, and so was the same warning from a status read.
- **Fix:** run the displayed command. When the remaining HTTPS port cannot be confirmed, use `hatchabot reach off`. Hatchabot tries again each time the page reads the status. Upgrade to see the warning.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/signin.js` — `reachTurnOn`, `reachRender`; `src/api/machine/reachRoutes.ts` — `createPublicSwitch`

### At the public address, pictures, sound, video and PDFs in Files showed broken
- **Check:** at the public address, with a second factor on the account, a picture in Files showed broken, or a player or reader stayed empty. Text files worked, and Open in a tab asked for the second factor.
- **Cause:** a file there needs a fresh second factor, and a picture, player or reader cannot ask for one: its request was refused, which broke it.
- **Fix:** press Open in a tab, give the second factor, then go back. Since the fix, a picture, sound or video whose load fails there asks the server whether the file may be read (a check that reads nothing of the file), which asks for the second factor when it has lapsed, and then loads once more. A PDF, and Open in a tab, are checked the same way first, and then the reader or the tab loads it from the server as before. The check asks what a download checks first: a file gone, or one over the size limit (`HATCHABOT_FILE_MAX_MB`), is said there, not shown as an empty reader. Its folder is not read, and the file is not downloaded twice. If it still cannot load, the page says so: open it in a tab or download it.
- **Fixed in:** `v2.178.0`
- **Code:** `web/app/sheet.js` — `v2OpenFile`; `web/app/signin.js` — `sfOpen`; `src/api/data/fileRoutes.ts` — `req.query.check`, `fsReadable`; `src/orchestrator/files/agentHome.ts` — `readable`

### At the public address, a file's ⬇ or its name in Files gives `{"error":"second factor required"}`
- **Check:** the page is opened at the public address, Files was open for more than 10 minutes (`HATCHABOT_PUBLIC_STEPUP_MINUTES`), and the download saves a small JSON file, or the new tab shows that JSON; the folder's ⬇ .tar.gz works.
- **Cause:** the `v2.153.0` fix moved file transfers to `sfFetch`/`sfLink` but missed a single file's ⬇ and the open-in-a-tab link, which stayed plain links that cannot ask for the second factor.
- **Fix:** upgrade. Until then, reopen the Files tab (it asks for the factor, which counts for 10 more minutes), or download from the private address.
- **Fixed in:** `v2.164.2`
- **Code:** `web/app/signin.js` — `sfLink`, `sfOpen`; `web/app/sheet.js` — `v2LoadFiles`

### At the public address, Sign out says it was not saved
- **Symptom:** at the public address, Sign out answers `Not signed out: Hatchabot could not save the sign-out, so a copy of this sign-in could still be used. Try again in a moment. This browser is still signed in. Try Sign out again.`, or every public sign-in is refused at start.
- **Check:** the journal has `public.pass_revoke_failed` or `public.pass_revocations_unread`; the database's disk may be full or read-only.
- **Cause:** the table of signed-out passes could not be written or read.
- **Fix:** free disk space or repair the database, then sign out again; Hatchabot also tries again by itself and logs `public.pass_revoke_saved` once it is written.
- **Fixed in:** `v2.191.0` (HB-0957).
- **Code:** `src/api/publicAccess.ts` — `sessionCleared`, `readRevocations`, `unsaved`; `src/api/signIn/sessionCookie.ts` — `clearSessionCookies`, `SIGN_OUT_NOT_SAVED`

### At the public address, a second factor is asked for again right after it was given
- **Symptom:** at the public address, right after entering a second-factor code, the next sensitive action asks for it again ("second factor required").
- **Check:** it happens only while a slow page was still loading.
- **Cause:** the slow request wrote the older pass, without the factor, back over the new one.
- **Fix:** upgrade.
- **Fixed in:** `v2.191.0` (HB-0934).
- **Code:** `src/api/publicAccess.ts` — `setFactor`, `factorCookieOf`, `factorAt`

### Invitations and reset links name the old address after "Use for links"
- **Symptom:** "Use for links" answered with the tailnet address and no restart needed, but invitations and reset links still name the old address.
- **Check:** the .env's HATCHABOT_PUBLIC_URL is now the tailnet address, a loopback one or gone, while the service started with another (the .env was edited since it started).
- **Cause:** the address the server started with won over the one written until a restart.
- **Fix:** upgrade, or restart the service. If Use for links refuses with ".env already sets HATCHABOT_PUBLIC_URL=… — change it there if you meant to.", change or remove that line, then use it again. After upgrading, the page, invitations, reset links, the allowed origins and the cookie's Secure flag change at once (and, with no public-access address set, the passkey and the public door's origins). Only sign-in links (with HATCHABOT_SIGNIN_KEY_FILE set) keep the address the service started with, or answer 503 when it started with none, until a restart; Use for links answers `restartNeeded: true` then (HB-1314).
- **Fixed in:** `v2.191.0` (HB-1008).
- **Code:** `src/orchestrator/reach/appAddress.ts` — `createAppAddress`; `src/orchestrator/reach/tailscaleSetup.ts` — `useForLinks`; `src/api/signIn/signinLink.ts` — `signinLinkAudience`

### Right after changing my password at the public address I am asked to sign in again
- **Symptom:** just after changing the password at the public address, the next click shows the public sign-in screen ({"error":"auth required","publicSignIn":true}).
- **Check:** a slow request (an export, a long list) was still open during the change.
- **Cause:** its answer put the old pass back.
- **Fix:** sign in again, or upgrade.
- **Fixed in:** `v2.191.0` (HB-1245).
- **Code:** `src/api/publicAccess.ts` — `refreshPass`, `writeRefresh`, `afterSignIn`

### hatchabot doctor: "Tailscale serve still sends your tailnet to port 8080, not to port 8094, the one for it"
- **Symptom:** after upgrading to 2.192.0, doctor warns with that text, or the setup guide's HTTPS step reads "One step left" with **Move it to port 8094**. Until it is moved, one person's wrong passwords over the tailnet lock everyone on it out of signing in for a while.
- **Check:** `tailscale serve status` shows `proxy http://localhost:8080` (or 127.0.0.1:8080), not `http://127.0.0.1:8094`; the service log says why it was left, usually Tailscale's `Access denied: serve config denied` (the service's user is not Tailscale's operator).
- **Cause:** before 2.192.0 serve was pointed at the app's own port; since then the visitor's address is read only on the listener for serve (127.0.0.1:8094). Hatchabot moves serve at each start once that listener is open, unless Tailscale refuses or a `tailscale serve` running in a terminal holds the entry.
- **Fix:** run the command doctor prints, such as `tailscale serve --bg http://127.0.0.1:8094` (with `sudo` if access is denied), or press **Move it to port 8094** in the setup guide, or run `sudo tailscale set --operator=$USER` once and restart Hatchabot. A serve running in a terminal: stop it (Ctrl+C), then run the command. On a Mac moving it is still right, but every device shares one sign-in limit at either port for now.
- **Fixed in:** `v2.192.0` (HB-1239)
- **Code:** `src/ops/tailnet.ts` — `repointServe`, `serveLeftOnMainPort`, `tailnetInfo`, `serveCommand`; `src/doctor.ts`; `src/orchestrator/reach/tailscaleSetup.ts` — `serve`; `web/app/setup.js` — `tailnetStepBody`, `turnOnServe`

### "Tailscale serve was left as it is: Hatchabot's listener for it … is not open"
- **Symptom:** the service log says it at start; the setup guide's HTTPS step says "Not yet. Hatchabot's listener for Tailscale serve, 127.0.0.1:8094, is not open"; doctor says "Hatchabot's listener for tailscale serve, 127.0.0.1:8094, is not open"; or the tailnet address stops answering.
- **Check:** the log line's reason, and `ss -ltnp | grep 8094` for another program on the port.
- **Cause:** another program has the port, or `HATCHABOT_PROXY_PORT` is the same as another of Hatchabot's ports (the management door's or memory search's). Hatchabot never moves serve onto a listener that did not open.
- **Fix:** set `HATCHABOT_PROXY_PORT` to a free port in `.env`, then restart Hatchabot; `hatchabot doctor` checks it.
- **Fixed in:** `v2.192.0` (HB-1239)
- **Code:** `src/api/proxyListener.ts` — `openProxyListener`; `src/ops/tailnet.ts` — `listenerDownWords`, `proxyPort`; `src/doctor.ts`

### Everyone behind a reverse proxy on this machine is locked out together
- **Symptom:** after upgrading, one person's (or a stranger's) wrong passwords lock out everyone who comes through Caddy or nginx.
- **Check:** Alerts show "a proxy on this machine sends visitors to port 8080…" (while it was seen in the last hour), or the log has "A proxy on this machine sends visitors to port 8080 with X-Forwarded-For" (once a start); the proxy's config has `reverse_proxy 127.0.0.1:8080`. It is raised only for a proxy the listener would believe, and only once that start's move of tailscale serve left nothing on 8080, so a missing alert does not prove the config is right: check it.
- **Cause:** X-Forwarded-For is believed only on 127.0.0.1:8094, so at 8080 every visitor counts as the machine itself. A proxy that runs as Hatchabot's own user is not believed at either port.
- **Fix:** point the proxy at 127.0.0.1:8094 and reload it; run it as a user of its own. The alert goes about an hour after the last request through 8080.
- **Fixed in:** `v2.192.0` (HB-1239)
- **Code:** `src/api/proxyListener.ts` — `watchForwardedOnAppPort`, `forwardedOnAppPort`, `serveOffAppPort`; `src/api/signIn/auth.ts` — `throttleKeys`; `web/app/spend.js` — `v2MachineAlerts`

### hatchabot doctor: "Tailscale (tailscaled) runs as your own user"
- **Symptom:** doctor says "Tailscale (<name>) runs as your own user (uid <uid>), so Hatchabot does not believe the address serve adds for each device", or the log has "A connection to the listener for tailscale serve came from Hatchabot's own user"; every tailnet device shares one sign-in limit.
- **Check:** `ps -o user= -C tailscaled` names Hatchabot's user.
- **Cause:** the address serve adds is believed only from a program of another user; a tailscaled started by hand in userspace networking runs as you.
- **Fix:** run tailscaled as root (its system service), or set `HATCHABOT_PROXY_TRUST_UIDS=<uid>` in `.env` and restart Hatchabot, knowing that every program of your user, an agent's container under rootless Docker included, can then choose its sign-in limit there.
- **Fixed in:** `v2.192.0` (HB-1239)
- **Code:** `src/ops/peerUser.ts` — `believePeer`, `procNetLookup`; `src/doctor.ts` — `hatchabotUid`

### Every tailnet device shares one sign-in limit on a Mac
- **Symptom:** on a Mac with tailscale serve, one tailnet device's wrong passwords lock the others out for a while; doctor says "On a Mac, Hatchabot cannot yet tell which user made a connection to its listener for tailscale serve when it is not your own", or its old-port line and the setup guide say "On a Mac every device on your tailnet shares one sign-in limit at either port for now".
- **Check:** `hatchabot doctor`.
- **Cause:** lsof, run as Hatchabot's user, sees only that user's programs, one after another, so a root Tailscale is never found, and Hatchabot asks it only when your uid is listed in `HATCHABOT_PROXY_TRUST_UIDS`.
- **Fix:** none yet. Listing your uid in `HATCHABOT_PROXY_TRUST_UIDS` would believe the App Store app (which runs as you), but also every other program of yours, an agent's container under Docker Desktop included.
- **Fixed in:** not yet; said since `v2.192.0` (HB-1460)
- **Code:** `src/ops/peerUser.ts` — `uidFromLsof`, `machineLookup`; `src/doctor.ts`

### hatchabot doctor: "Tailscale runs without a TUN device (userspace networking)"
- **Symptom:** doctor warns with that text; nothing else shows, but lockouts do not reach the devices they should.
- **Check:** `tailscale status --json` shows `"TUN": false`.
- **Cause:** without a TUN device tailscaled dials 127.0.0.1 for any tailnet connection to this machine's own address, so a device that opens port 8094 at that address reaches the listener itself, and with a root tailscaled its own X-Forwarded-For is believed. Doctor checks it only while serve is set up.
- **Fix:** run tailscaled with a TUN device: the system service's default; in the Tailscale container, `TS_USERSPACE=false` with `/dev/net/tun`.
- **Fixed in:** `v2.192.0` (HB-1239, the warning)
- **Code:** `src/ops/tailnet.ts` — `tailnetInfo`; `src/doctor.ts`

### A public console stays open after the owner resets a Google member’s last factor

- **Symptom:** The reset succeeds, but the member’s existing public console stays connected.
- **Check:** Check the security record for the member’s factor reset and whether the same console connection stayed open across it. This affected hosts using the unreleased two-phase route registration.
- **Cause:** The host had to supply the public-console close callback separately. Without it the ordinary socket check could still admit a Google member after the last factor was removed.
- **Fix:** Use the corrected route composition. The public gate supplies the factor-change subscription whenever a host registers the console routes with that gate.
- **Fixed in:** — (HB-1654, unreleased)
- **Code:** `src/api/signIn/secondFactor.ts` — `registerSecondFactorRoutes`. `src/api/console/consoleRoutes.ts` — `registerConsoleRoutes`.

### A public bot-token lockout has no entry in the security record

- **Symptom:** Bot-token checks start answering 429 after repeated refusals, but the public security record has no matching failure burst.
- **Check:** Compare the time and account of the refused bot-pool or agent setup request with the failure bursts in Settings → Reach it from anywhere → Record.
- **Cause:** In the unreleased two-phase registration, both routes counted the failure directly and missed the public recorder.
- **Fix:** Use the corrected route composition. It passes the configured sign-in throttle to both token checks.
- **Fixed in:** — (HB-1654, unreleased)
- **Code:** `src/api/chat/channelRoutes.ts` — `registerChannelRoutes`. `src/api/agents/agentSecretRoutes.ts` — `registerAgentSecretRoutes`.

### Public access briefly opens during recovery from an interrupted switch

- **Symptom:** At restart the public listener opens while Hatchabot is rolling back an unfinished change to public access.
- **Check:** In the security record, look for `public.recovered` with `when` set to `status` during startup. Compare its time with the startup log for the public listener.
- **Cause:** An owner's private status request could start rollback before startup read the saved setting. Startup could then use the old setting while Funnel was still being removed.
- **Fix:** Upgrade to the build with the startup ordering fix. With a pending switch, Hatchabot binds the private port and answers connections accepted during rollback with 503 starting, including HTTP and WebSocket upgrades on either localhost binding. A disconnected upgrade can be retried on a fresh private connection while recovery continues. If recovery throws, the private address stays available and the public listener stays closed.
- **Fixed in:** — (HB-1654, unreleased)
- **Code:** `src/index.ts` — `start`. `src/api/bootListeners.ts` — `listenerPhase`. `src/api/machine/reachRoutes.ts` — `createPublicSwitch`.

### Public cleanup is incomplete and the public listener is closed

- **Symptom:** The private address works. Settings or `hatchabot reach status` reports incomplete public cleanup, and the owner may have a security notice after restart.
- **Check:** Run `hatchabot doctor`. A pending-switch read error such as `EACCES` indicates a permission problem. `ELOOP` indicates a symbolic link. `EINVAL` can indicate a FIFO, directory or invalid target in the note. Off can also report a settings readback or Funnel removal failure.
- **Cause:** An interrupted switch may have used different ports from today's settings. Hatchabot records each target before removal and retains failed targets across further port changes.
- **Fix:** From the private address, check the contents and service account permissions of the note beside the settings file. Restore a readable regular file and preserve its recorded ports. Restore the service account's access and run `hatchabot reach off`. If settings verification failed, check the saved public setting and URL, including pre-rename names. On a Mac, `ENOTSUP` means the verifier found shell logic or a name outside the service settings it accepts. It can check comments and literal assignments to `PORT`, `HATCHABOT_*` and `AGENTCLAW_*`. Check the other lines before retrying Off. If Funnel removal failed, run the displayed command. When the remaining forwards need different commands or their HTTPS port is uncertain, run `hatchabot reach off`. Settings keeps the warning and **Retry cleanup** when a status refresh cannot confirm cleanup. Status can finish rollback once the note is readable, or you can retry Off after fixing the reported problem.
- **Fixed in:** — (HB-1702, unreleased)
- **Code:** `src/ops/publicIntent.ts` — `readPublicIntent`. `src/api/machine/reachRoutes.ts` — `createPublicSwitch`. `src/index.ts` — `start`. `src/doctor.ts` — `publicAccessFacts`.

### Public access came back after a restart, although it was turned off

- **Symptom:** Off answered that public cleanup is incomplete (`Clear public settings (EACCES)` or `Write switch note`), and after the next restart the public address answered again.
- **Check:** Can the service account write the folder that holds its settings file, and does the file exist? Is `HATCHABOT_PUBLIC_ACCESS=funnel` still active there? On a release with the fix, `hatchabot doctor` says "Turning public access off has not finished", and the owner has a `public.recover_failed` notice after each start.
- **Cause:** With the settings folder read-only, Off could neither write its switch note nor clear the saved setting. It closed the listener and answered 409, but the next start saw the saved setting and no note, and opened the public listener again. If removing Funnel's entry had failed too, public access resumed.
- **Fix:** Upgrade. An Off the settings folder cannot keep is then held in the database beside the data: each start and each look at Settings → Reach it from anywhere tries the cleanup again and keeps the public listener closed, and On is refused, until it finishes. Once Hatchabot's own Funnel entry is verified gone, those retries turn off only what lands on the public listener, so another service published on that HTTPS port meanwhile stays.
  - Give the service account write access to its settings folder, then run `hatchabot reach off` (or restart). Its answer names the step that still fails.
  - If the settings file is missing, create an empty one where `HATCHABOT_ENV_FILE` points (`.env` in the install folder by default), then run `hatchabot reach off`.
  - If Off's answer ends "Nothing could keep this decision", neither the note nor the database could be written (usually a full disk): see the next entry.
- **Fixed in:** — (HB-1707, unreleased)
- **Code:** `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `readRecord`. `src/ops/publicIntent.ts` — `readCleanupRecord`, `keepCleanupRecord`, `releaseCleanupRecord`. `src/store/publicCleanupStore.ts` — `PublicCleanupStore`. `src/doctor.ts` — `publicAccessFacts`, `offHeld`.

### Public access came back after a restart that followed an Off on a full disk

- **Symptom:** Off answered "… Nothing could keep this decision: until hatchabot reach off succeeds, a restart can turn public access back on." Space was freed, Hatchabot was restarted, and the public address answered again.
- **Check:** Is `HATCHABOT_PUBLIC_ACCESS=funnel` still active in the settings file, with no switch note beside it and no row in the database's `public_cleanup` table? On a release with the fix, the log of the stop before that restart says `public.off_unkept` when the stop could keep nothing either. While the running Hatchabot holds such an Off, `hatchabot doctor` says "Turning public access off is held only in the memory of the running Hatchabot (process N)", and after a stop that kept nothing, "Hatchabot (process N) stopped while it held an Off of public access that nothing could keep" (HB-1726; see the next entry). Before HB-1726 it could not see it: it read the saved setting and said "Public access is ON", or "Public access is on, but Tailscale Funnel is not pointed at the public listener", whose fix was "hatchabot reach on; or, if Off answered "Nothing could keep this decision", free space and run hatchabot reach off": take the second, as On is refused meanwhile.
- **Cause:** On a full disk Off could write neither its switch note nor the database row, nor clear the saved setting. Nothing of the decision outlived the process, so the next start read the setting and opened the public listener again; if removing Funnel's entry had failed too, public access resumed.
- **Fix:** Upgrade. The running Hatchabot then holds such an Off itself and refuses On meanwhile: each status look (Settings → Reach it from anywhere, `hatchabot reach status`) runs Off again, and its stop writes the decision to the database, or else clears the saved setting, whichever has room. The next start then keeps the public listener closed and finishes the cleanup. Whether a restart could reopen is the settings readback's to say, a failed write or not: an Off whose saved settings already say off holds nothing, and its answer says nothing of a restart. Once space is freed, the switch note, beside the settings, usually takes the decision first; like the database row, it keeps every target while it holds the decision, those verified gone marked, so later retries leave another service published at that HTTPS port. Free space first, then look at Settings or run `hatchabot reach off`, and only then restart. If the stop's log says `public.off_unkept`, nothing had room, and a start that reads the saved setting opens the public listener again: free space, comment out `HATCHABOT_PUBLIC_ACCESS` and `HATCHABOT_PUBLIC_ACCESS_URL` in the settings file (a `#` before each), start Hatchabot (it then reads public access off and removes a Funnel entry left on the public listener), and run `hatchabot reach off` to finish. The stop gives the settings write half its time at most, and their readback, once begun, all it has left but what it keeps for the database's checkpoint and close: a quarter of its time, or half of what is left once another step of the stop (a slow call to a runner far away, say) took more than half. When the write and the readback run out of even that, on a loaded machine or after such a step on an idle one, `public.off_unkept` is said though the settings may read off: the Check above (the settings file) tells which. Before HB-1750's fix the readback had five seconds at most (the reader itself four), so a stop on a very loaded machine could have said it of settings that read off: a possible race, which no install or test was seen to hit.
- **Fixed in:** — (HB-1722, unreleased); the stop's readback let finish: — (HB-1750, unreleased)
- **Code:** `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `unkept`, `settingsCleared`, `inTime`, `stopReserveMs`, `unkeptOff`, `marked`. `src/ops/publicSettings.ts` — `verifyPublicSettingsOff`. `src/ops/publicIntent.ts` — `switchTargets`, `markedTarget`. `src/doctor.ts` — `publicAccessLines`.

### `hatchabot doctor` says public access is on and advises `hatchabot reach on`, which Hatchabot refuses

- **Symptom:** Off answered "… Nothing could keep this decision: until hatchabot reach off succeeds, a restart can turn public access back on." Since, `hatchabot doctor` says "Public access is ON", or "Public access is on, but Tailscale Funnel is not pointed at the public listener", with `hatchabot reach on` for its fix; On is refused with "Public cleanup is incomplete. Run hatchabot reach off."
- **Check:** beside the database (`data/hatchabot.sqlite` unless `HATCHABOT_DB` says otherwise) is there a file `hatchabot.sqlite.public-off-unkept.<process id>`? `ps -p <process id>` says whether that Hatchabot still runs. On a release with the fix, the doctor's line says it: "Turning public access off is held only in the memory of the running Hatchabot (process N)", or "Hatchabot (process N) stopped while it held an Off of public access that nothing could keep".
- **Cause:** such an Off is held only in the running service's memory (HB-1722): neither the switch note beside the settings file nor the database could take it, and the saved setting still says on. The doctor reads the settings, the database and Tailscale, so it took public access for on (HB-1726).
- **Fix:** upgrade: the service now leaves an empty mark beside the database while it holds such an Off, named for its process, and removes it once the Off is kept; the doctor reads it. A file, because the service has no door the doctor may ask (the ops door is the management agent's), and beside the database because the note beside the settings file is what could not be written. When even the mark cannot be written, the doctor says what it said before. Then: free space, run `hatchabot reach off` (or open Settings → Reach it from anywhere) until its answer no longer says "Nothing could keep this decision", and only then restart. If the doctor says the process stopped, its Off went with it, and a start that reads the saved setting opens the public listener again: free space, then comment out `HATCHABOT_PUBLIC_ACCESS` and `HATCHABOT_PUBLIC_ACCESS_URL` in the settings file (a `#` before each) before Hatchabot starts. The start then reads public access off, keeps the listener closed and removes a Funnel entry left on it; run `hatchabot reach off` to finish. The next start removes the mark and logs `public.off_unkept_lost`. The doctor reads a mark only while the saved setting says on (a mark beside settings that read off holds nothing), and takes one written before the machine last started for a stopped process's, whatever has its id since. Before review 1 of the fix it advised starting Hatchabot and running `hatchabot reach off` at once, which left the public address answering until that Off finished, and it judged the process by its id alone.
- **Fixed in:** — (unreleased, HB-1726).
- **Code:** `src/ops/publicOffMark.ts` — `markUnkeptOff`, `unkeptOffMarks`, `unkeptOffHolders`, `clearUnkeptOffMarks`, `OFF_MARK`; `src/domain/processAlive.ts` — `writerAlive`; `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `syncMark`; `src/store/publicCleanupStore.ts` — `file`; `src/doctor.ts` — `publicAccessFacts`, `publicAccessLines`, `offUnkept`.

### Each status look turns off another service's Funnel entry, after an Off whose settings could not be cleared

- **Symptom:** Off answered that public cleanup is incomplete because of the settings (`Clear public settings` or `Verify public settings`), although removing Hatchabot's Funnel entry had worked. Since then, something else published with Tailscale Funnel on the same HTTPS port as Hatchabot's public address (8443 unless set otherwise) stops answering after each look at Settings → Reach it from anywhere, `hatchabot reach status` or a restart.
- **Check:** `tailscale funnel status` no longer lists the other service's entry after a look. The switch note beside the settings file (`.env.public-access-pending` beside `.env` by default) lists that HTTPS port, and on a release before the fix, without `"verified":true`. The security record has `public.recovered` after each look.
- **Cause:** The switch note kept only the ports of each target, and was rewritten only while some target was still published, keeping just those. A target whose removal had been verified was turned off in full again at every retry (`tailscale funnel --https=<port> off`), which takes whatever Funnel publishes at that HTTPS port. The database record had the mark already (HB-1707); the note did not.
- **Fix:** Upgrade: while the note holds the decision it now keeps every target, as the database record does, those still published unmarked and those verified gone marked (today's included, which each retry adds again), so later retries turn off only what lands on the public listener at a marked one. A note written before the fix reads as never verified; the first retry after the upgrade still turns that HTTPS port off in full once, then marks it. Fix the settings as "Public cleanup is incomplete and the public listener is closed" says, run `hatchabot reach off`, and publish the other service again with its own `tailscale funnel` command. Give Hatchabot's public address an HTTPS port of its own (`HATCHABOT_PUBLIC_FUNNEL_PORT`).
- **Fixed in:** — (HB-1722, unreleased; the case is older than HB-1722, and its review found it)
- **Code:** `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `undo`, `marked`, `journaled`. `src/ops/publicIntent.ts` — `switchTargets`, `markedTarget`, `portPairs`, `verified`.

### On is refused with "Read cleanup record (EINVAL)"

- **Symptom:** Turning public access on answers "Public cleanup is incomplete. Read cleanup record (EINVAL)". `hatchabot reach off` answers the same and never clears it, and the public listener stays closed.
- **Check:** `hatchabot doctor` says "Turning public access off has not finished, and its record in the database cannot be read". `sqlite3 data/hatchabot.sqlite "SELECT targets FROM public_cleanup"` (or the database `HATCHABOT_DB` names) shows a row whose ports this release does not accept.
- **Cause:** The record of an unfinished Off (see the entry above) was damaged, or written by another release with other ports. Hatchabot cannot tell what that Off was meant to remove, so it keeps public access off and leaves the record for the owner.
- **Fix:** Run `tailscale funnel status` and turn off every entry that lands on the public port (`HATCHABOT_PUBLIC_PORT`, 8092 unless set): `tailscale funnel --https=<its port> off`. Then stop Hatchabot, delete the record with `sqlite3 data/hatchabot.sqlite "DELETE FROM public_cleanup"` (or the database `HATCHABOT_DB` names), and start it again.
- **Fixed in:** — (HB-1707, unreleased; the way out, not a code fix)
- **Code:** `src/ops/publicIntent.ts` — `readCleanupRecord`. `src/api/machine/reachRoutes.ts` — `readRecord`. `src/doctor.ts` — `publicAccessLines`, `offHeld`.

### Another service's Funnel entry disappeared after turning public access on failed

- **Symptom:** Something else this machine published with Tailscale Funnel on the same HTTPS port as Hatchabot's public address (8443 unless set otherwise) stopped answering. Just before, `hatchabot reach on` failed: the public listener's port was in use, or Funnel already published a private port.
- **Check:** `tailscale funnel status` no longer lists the other service's entry. The security record has `public.recovered` after the failed attempt, or the attempt's answer named `EADDRINUSE`, or a Funnel refusal about a private port.
- **Cause:** A failed On, or the status look that retried its cleanup, removed whatever Funnel published on the configured HTTPS port, although that attempt had never asked Funnel for anything.
- **Fix:** Upgrade: the switch note now says when an attempt has not reached its Funnel command, and its cleanup then removes only what lands on the public listener, never another service's entry at that HTTPS port. Publish the other service again with its own `tailscale funnel` command, and give Hatchabot's public address an HTTPS port of its own (`HATCHABOT_PUBLIC_FUNNEL_PORT`).
- **Fixed in:** — (HB-1707, unreleased)
- **Code:** `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `registerReachRoutes`. `src/ops/tailnet.ts` — `funnelOn`, `beforeChange`, `funnelOff`, `onlyTargeting`. `src/ops/publicIntent.ts` — `beforeFunnel`.

### Another service's Funnel entry disappeared after a status look or `hatchabot doctor` removed a leftover

- **Symptom:** Something else this machine published with Tailscale Funnel on the same HTTPS port as Hatchabot's public address (8443 unless set otherwise) stopped answering while public access was off. Just before, Settings → Reach it from anywhere or `hatchabot reach status` found a leftover Funnel entry and removed it, or `hatchabot doctor` said the entry "has been removed".
- **Check:** `tailscale funnel status` no longer lists the other service's entry. The security record has `public.funnel_leftover` with `removed: true`, or the doctor printed "Tailscale Funnel pointed at the public listener's port … the entry has been removed".
- **Cause:** A forward to the public listener had been left on another HTTPS port (an Off that Tailscale refused, an entry made by hand). Removing it, the start, the status look and the doctor also turned off whatever Funnel published at Hatchabot's own HTTPS port, whatever that entry pointed at.
- **Fix:** Upgrade: the leftover check and the doctor now remove only the entries that land on the public listener, on whichever HTTPS port, and leave everything else Funnel publishes. Publish the other service again with its own `tailscale funnel` command, and give Hatchabot's public address an HTTPS port of its own (`HATCHABOT_PUBLIC_FUNNEL_PORT`).
- **Fixed in:** — (HB-1723, unreleased)
- **Code:** `src/api/machine/reachRoutes.ts` — `createPublicSwitch`, `removeFunnel`. `src/doctor.ts` — `publicAccessFacts`, `onlyTargeting`. `src/ops/tailnet.ts` — `funnelOff`, `onlyTargeting`.

### Starting a second install removes the running install's public address

- **Symptom:** The running install loses its public address when a second install on the same host fails to start.
- **Check:** Look in the second install's log for `public.funnel_leftover` followed by `EADDRINUSE`. Check whether both installs use the same private and public ports.
- **Cause:** An unreleased startup change let the second install check for leftovers before binding its private port. With public access off, it could remove the running install's Funnel entry.
- **Fix:** Stop the competing install. From the running install's private address, turn public access off and back on to recreate its Funnel entry. Use the corrected build before starting a second install and give each install its own ports.
- **Fixed in:** — (HB-1654, unreleased)
- **Code:** `src/index.ts` — `start`. `src/api/machine/reachRoutes.ts` — `createPublicSwitch`.

### The guest password exception comes back after switching it off

- **Check:** At the private address, check the guest switch after a restart. Look for an active `AGENTCLAW_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR=1` in the service settings file. The invited-only switch has the same symptom with `AGENTCLAW_PUBLIC_INVITED_ONLY=1`. An embedded service can also show an old switch after stopping and starting in the same process.
- **Cause:** Off used to leave the pre-rename spelling in the file. Startup restored it. In an embedding, a write that finished after the shutdown deadline could put the old guest exception back into the replacement service.
- **Fix:** On a release with the fix, turn the affected switch off again. Off clears both spellings together. Each service start owns a fresh set of live overrides. A chat-only password guest then needs a second factor at the public address.
- **Fixed in:** — (unreleased, HB-1650).
- **Code:** `src/api/machine/reachRoutes.ts`, `src/ops/tailnet.ts` — `unsetEnvVar`, `src/config/liveSettings.ts` — `withServiceSettings`.

### A public switch refuses to save because of the settings file layout

- **Check:** The switch reports a bare carriage return or multiple assignments on an export line. Check the line endings in the service settings file and look for the switch's current or pre-rename name in an export with another setting.
- **Cause:** systemd treats a bare carriage return as a line ending. Bash accepts several assignments on one export line. A line-based edit could leave the switch enabled or remove a different setting.
- **Fix:** Replace bare carriage returns with ordinary line endings. Give each exported assignment its own export line, preserving each value. Save the switch again.
- **Fixed in:** — (unreleased, HB-1650).
- **Code:** `src/ops/tailnet.ts` — `settingsEditError`, `unsetEnvVar`, `writeEnvVar`. `src/api/machine/reachRoutes.ts` — `registerReachRoutes`.
