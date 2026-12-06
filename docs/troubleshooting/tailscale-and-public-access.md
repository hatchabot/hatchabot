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
- **Fix:** run the command the warning gives: `tailscale funnel --https=<its port> off`, with the port the status shows. Hatchabot tries again each time the page reads the status. Upgrade to see the warning.
- **Fixed in:** `v2.173.0`
- **Code:** `web/app/signin.js` — `reachTurnOn`, `reachRender`; `src/api/machine/reachRoutes.ts` — `funnelLeft`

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
